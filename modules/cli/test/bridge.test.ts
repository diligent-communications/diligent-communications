// The local bridge, `diligent mcp`, against a test install on this PC. The
// bridge runs as its own program, started by a real client of the agent
// protocol, as an agent starts it. Nothing here reaches beyond this PC: the
// command line's own requests go through a way of sending that refuses any
// address but this PC's before anything is sent.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { access, chmod, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/client/stdio';
import { ANY_OPERATION_RESULTS, isAnswer } from '../../../contracts/operation.ts';
import type { Answer } from '../../../contracts/operation.ts';
import { isAgent } from '../../../contracts/agent.ts';
import type { Agent } from '../../../contracts/agent.ts';
import type { ActivityEntry } from '../../../contracts/activity.ts';
import type { HistoryLine, Matter } from '../../../contracts/matter.ts';
import { loadMadeUpBrief } from '../../brief/test/helpers/made-up.ts';
import { connect, returnFromGoogle } from '../../connections/test/helpers/connect.ts';
import { PRETEND_ACCOUNTS, pretendAllow, pretendSetup } from '../../connections/test/helpers/pretend-google.ts';
import { AGENT_CONNECTION_PATH } from '../../mcp/src/address.ts';
import { THIS_PC } from '../../host/src/addresses.ts';
import { REPOSITORY, madeUp, newFolder, sendHere, startInstall } from '../../host/test/helpers/local-install.ts';
import { agentConnection, commandLine, newerCall, screen } from '../../host/test/helpers/ways.ts';
import { toolList } from '../../mcp/src/tools.ts';
import { findOperation, operationList } from '../../operations/src/list.ts';
import { newAgent, sortAll } from '../../sorting/test/helpers/pretend-agent.ts';
import { startSortingInstall } from '../../sorting/test/helpers/sorting-install.ts';
import type { SortingInstall } from '../../sorting/test/helpers/sorting-install.ts';
import { wholeDatabase } from '../../sources/test/helpers/pretend-mailbox.ts';
import { MAILS } from '../../sources/test/helpers/pretend-mails.ts';
import { BRIDGE_FILE, CALL_WAIT_MS, NOT_AN_AGENT } from '../src/bridge.ts';
import { BRIDGE_COMMAND, run } from '../src/diligent.ts';
import type { Surroundings } from '../src/diligent.ts';
import { trialLines } from '../../host/test/try.ts';

const BIN = path.join(REPOSITORY, 'modules/cli/src/bin.ts');

let it: SortingInstall;

before(async () => {
  it = await startSortingInstall();
});

after(async () => {
  await it?.close();
});

type Sent = { url: string; headers: Record<string, string>; redirect: RequestInit['redirect'] };

// The command line with what it asks, says, prints and sends kept for the
// test. `answer` is what is typed when it asks. What it sends is refused,
// before anything is sent, unless it is for this PC's own address. Then it
// goes with redirects not followed, as every request a test sends does; the
// redirect rule the command line asked for is kept for the test to read.
function watched(home: string, answer: string): { said: string[]; printed: string[]; sent: Sent[]; asked: string[]; run(args: string[]): Promise<number> } {
  const said: string[] = [];
  const printed: string[] = [];
  const sent: Sent[] = [];
  const asked: string[] = [];
  const surroundings = (args: string[]): Surroundings => ({
    args,
    home,
    ask: async (question) => {
      asked.push(question);
      return answer;
    },
    print: (text) => void printed.push(text),
    say: (text) => void said.push(text),
    fetch: (async (url: string, init: RequestInit) => {
      sent.push({ url, headers: { ...(init.headers as Record<string, string>) }, redirect: init.redirect });
      if (!THIS_PC.includes(new URL(url).hostname)) {
        throw new Error('A test sends nothing beyond this PC.');
      }
      return sendHere(url, init);
    }) as typeof fetch,
  });
  return { said, printed, sent, asked, run: (args) => run(surroundings(args)) };
}

type KeptFile = { agents: { name: string; install: string; token: string }[] };

async function keptAgents(home: string): Promise<KeptFile> {
  return JSON.parse(await readFile(path.join(home, BRIDGE_FILE), 'utf8')) as KeptFile;
}

async function keptNames(home: string): Promise<string[]> {
  return (await keptAgents(home)).agents.map((one) => one.name).sort();
}

// Keeps an agent's token for the bridge in a home folder, as the person does
// with `diligent --install <address> mcp --token`.
async function homeWith(token: string, home = newFolder('bridge-home')): Promise<string> {
  const terminal = watched(home, token);
  assert.equal(await terminal.run(['--install', it.install.origin, 'mcp', '--token']), 0, terminal.said.join(' '));
  return home;
}

// A bridge file written straight, for a state the install would not give.
async function homeHolding(agents: KeptFile['agents']): Promise<string> {
  const home = newFolder('bridge-home');
  await writeFile(path.join(home, BRIDGE_FILE), JSON.stringify({ agents }));
  return home;
}

type Bridge = { call(operation: string, input?: Record<string, unknown>): Promise<Answer>; client: Client; stderr(): string; close(): Promise<void> };

function withRequestId(operation: string, input: Record<string, unknown>): Record<string, unknown> {
  return findOperation(operation)?.request_id === true && input.request_id === undefined ? { ...input, request_id: crypto.randomUUID() } : input;
}

// A real client of the agent protocol that starts the bridge as an agent
// does: the command and its arguments, with the bridge's folder in
// DILIGENT_HOME. What the bridge says on standard error is kept.
async function startBridge(home: string, args: string[] = []): Promise<Bridge> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [BIN, BRIDGE_COMMAND, ...args],
    env: { ...getDefaultEnvironment(), DILIGENT_HOME: home },
    stderr: 'pipe',
  });
  let said = '';
  transport.stderr?.on('data', (chunk) => (said += String(chunk)));
  const client = new Client({ name: 'test-agent', version: '1' });
  await client.connect(transport);
  return {
    client,
    async call(operation, input = {}) {
      const result = await client.callTool({ name: operation, arguments: withRequestId(operation, input) });
      assert.ok(isAnswer(result.structuredContent), `Not an answer: ${JSON.stringify(result)}`);
      // The words an agent reads are the same answer.
      assert.deepEqual(JSON.parse((result.content as { text: string }[])[0]!.text), result.structuredContent);
      return result.structuredContent;
    },
    stderr: () => said,
    close: () => client.close(),
  };
}

test('Act reads the one saved issue link through CLI and MCP without contacting GitHub', async (t) => {
  const repository = 'example-org/private-tasks';
  const install = await startInstall({ testEntry: 'modules/host/test/helpers/github-entry.ts', vars: {
    GITHUB_ISSUE_REPOSITORY: repository, GITHUB_ISSUE_REPOSITORY_ID: '994',
    GITHUB_ISSUE_TOKEN: 'synthetic-provider-secret', GITHUB_ISSUE_CREATION_ENABLED: 'true',
  } });
  t.after(() => install.close());
  const owner = screen(install);
  assert.equal((await owner.call('password_set', { code: install.setupCode, password: madeUp('owner') })).result, 'set');
  const { matters: { lumber: matter, water: unlinked } } = await loadMadeUpBrief(await install.database(), 'you');
  const readLink = 'github_issue_link_status';
  for (const level of ['read', 'prepare'] as const) {
    const granted = await owner.call('agent_create', { name: `Fixture issue ${level}`, level });
    const lower = await agentConnection(install, String(granted.token));
    t.after(() => lower.close());
    assert.equal((await lower.call(readLink, { matter })).result, 'not_allowed');
  }

  const created = await owner.call('agent_create', { name: 'Fictional issue reader', level: 'prepare' });
  const { id: agent } = created.agent as Agent;
  const grant = await owner.call('agent_set', { agent, level: 'act' });
  assert.equal(grant.result, 'act_granted');
  const token = String(grant.token);
  const cli = commandLine(install);
  assert.equal(await cli.run(['--install', install.origin, 'mcp', '--token'], [token]), 0);
  const bridge = await startBridge(cli.home);
  const mcp = await agentConnection(install, token);
  t.after(() => bridge.close());
  t.after(() => mcp.close());

  const issue = await owner.call('github_issue_create', { matter, repository, repository_id: 994,
    title: 'Fictional delivery', body: 'The approved shared description.', confirm: true });
  assert.equal(issue.result, 'issue_created');
  const observed = async () => (await install.fetch('/__test/github')).json();
  const beforeRead = await observed();
  const saved = await bridge.call(readLink, { matter });
  assert.deepEqual(saved, {
    result: 'issue_link_status', description: 'The saved issue link and its last verified state. GitHub was not contacted.',
    matter, url: `https://github.com/${repository}/issues/1`, state: null, last_verified_at: null,
  });
  assert.deepEqual(await mcp.call(readLink, { matter }), saved);
  assert.equal((await mcp.call(readLink, { matter: unlinked })).result, 'issue_no_claim');
  assert.equal((await mcp.call(readLink, { matter: 'nosuchfixturematter' })).result, 'unknown_matter');
  assert.equal((await mcp.call('github_issue_read', { matter })).result, 'not_allowed');
  assert.deepEqual(await observed(), beforeRead);

  const current = await owner.call('github_issue_read', { matter });
  assert.equal(current.state, 'open');
  const afterRead = await observed();
  const known = { ...saved, state: 'open', last_verified_at: current.synced_at };
  assert.equal(typeof known.last_verified_at, 'string');
  assert.deepEqual(await bridge.call(readLink, { matter }), known);
  assert.deepEqual(await mcp.call(readLink, { matter }), known);
  assert.deepEqual(await observed(), afterRead);

  // A remote change is picked up only when the owner refreshes the issue.
  assert.equal((await install.fetch('/__test/github', { method: 'POST', body: 'remote closed 1 duplicate' })).status, 204);
  assert.deepEqual(await mcp.call(readLink, { matter }), known);
  assert.deepEqual(await observed(), afterRead);
  const refreshed = await owner.call('github_issue_read', { matter });
  const afterRefresh = await observed();
  assert.equal(refreshed.state, 'closed');
  assert.deepEqual(await bridge.call(readLink, { matter }), { ...known, state: 'closed', last_verified_at: refreshed.synced_at });
  assert.equal((await owner.call('agent_set', { agent, level: 'prepare' })).result, 'act_removed');
  assert.equal((await bridge.call(readLink, { matter })).result, 'not_allowed');
  assert.deepEqual(await observed(), afterRefresh);
});

test('an Act agent corrects a pending Calendar proposal and the owner adds only the current version', async (t) => {
  const install = await startInstall({ testEntry: 'modules/host/test/helpers/calendar-entry.ts', pretendGoogle: true });
  t.after(() => install.close());
  const owner = screen(install);
  assert.equal((await owner.call('password_set', { code: install.setupCode, password: madeUp('password') })).result, 'set');
  await connect(install, owner, { label: 'Fictional Calendar', ...pretendSetup('calendar') }, PRETEND_ACCOUNTS.work);
  const [{ id: account }] = (await owner.call('account_list')).accounts as [{ id: string }];
  const calendarGrant = await owner.call('account_connect_start', { grant: 'calendar', account });
  const returned = await returnFromGoogle(install, pretendAllow(String(calendarGrant.address), { as: PRETEND_ACCOUNTS.work }));
  assert.equal(returned.location, '/#/accounts?returned=connected');

  const { matters: { water: matter } } = await loadMadeUpBrief(await install.database(), 'you');
  const planned = await owner.call('event_propose', {
    matter, account, calendar: 'primary', title: 'Fictional site visit',
    start: '2027-03-10T09:00', end: '2027-03-10T10:00', time_zone: 'America/New_York',
  });
  assert.equal(planned.result, 'proposed');
  const proposal = String(planned.proposal);
  const edit = { proposal, version: 1, title: 'Fictional site visit moved', start: '2027-03-10T10:00',
    end: '2027-03-10T11:00', request_id: madeUp('calendar-edit') };
  for (const level of ['read', 'prepare'] as const) {
    const created = await owner.call('agent_create', { name: `Fixture calendar ${level}`, level });
    assert.equal(created.result, 'created');
    const client = await agentConnection(install, String(created.token));
    t.after(() => client.close());
    assert.equal((await client.call('event_edit', edit)).result, 'not_allowed');
  }

  const created = await owner.call('agent_create', { name: 'Fictional Calendar dispatcher', level: 'prepare' });
  const { id: agent } = created.agent as Agent;
  const grant = await owner.call('agent_set', { agent, level: 'act' });
  assert.equal(grant.result, 'act_granted');
  const token = String(grant.token);
  const cli = commandLine(install);
  assert.equal(await cli.run(['--install', install.origin, 'mcp', '--token'], [token]), 0);
  const bridge = await startBridge(cli.home);
  const client = await agentConnection(install, token);
  t.after(() => bridge.close());
  t.after(() => client.close());

  const revised = await bridge.call('event_edit', edit);
  assert.deepEqual([revised.result, revised.proposal, revised.version], ['edited', proposal, 2]);
  assert.deepEqual(await client.call('event_edit', edit), revised);
  assert.equal((await client.call('event_edit', { ...edit, request_id: madeUp('obsolete-calendar-edit') })).result, 'changed_since');
  assert.equal((await client.call('event_add', { proposal, version: 2 })).result, 'not_allowed');
  assert.equal((await owner.call('event_add', { proposal, version: 1 })).result, 'changed_since');

  const pending = await owner.call('event_get', { proposal });
  assert.deepEqual([pending.title, pending.start, pending.end, pending.version, pending.state], [edit.title, edit.start, edit.end, 2, 'pending']);
  async function calendarInserts(): Promise<{ event: Record<string, unknown>; options: { sendUpdates: string } }[]> {
    const result = await install.fetch('/__test/calendar');
    return ((await result.json()) as { inserts: { event: Record<string, unknown>; options: { sendUpdates: string } }[] }).inserts;
  }
  assert.deepEqual(await calendarInserts(), []);
  const activity = await owner.call('activity_list', { who: `agent:${agent}` });
  const writes = (activity.entries as ActivityEntry[]).filter((entry) => entry.operation === 'event_edit' && entry.result === 'edited');
  assert.deepEqual(writes.map(({ on, who }) => ({ on, who })), [{ on: `event:${proposal}`, who: `agent:${agent}` }]);
  assert.equal((await owner.call('agent_set', { agent, level: 'prepare' })).result, 'act_removed');
  assert.equal((await bridge.call('event_edit', edit)).result, 'not_allowed');

  const added = await owner.call('event_add', { proposal, version: 2 });
  assert.equal(added.result, 'added');
  const inserts = await calendarInserts();
  assert.equal(inserts.length, 1);
  assert.deepEqual(inserts[0]!.options, { sendUpdates: 'none' });
  assert.equal(inserts[0]!.event.summary, edit.title);
  const { result: _result, description: _description, ...receipt } = added;
  assert.deepEqual((await client.call('event_get', { proposal })).receipt, receipt);
});

test('Read, Prepare and Act meet the same operation floors on each way in', async (t) => {
  const install = await startInstall({ vars: { HOSTED_SMS: 'on' } });
  t.after(() => install.close());
  const person = commandLine(install);
  assert.equal((await person.call('password_set', { code: install.setupCode, password: madeUp('password') })).result, 'set');
  for (const level of ['read', 'prepare', 'act'] as const) {
    const created = await person.call('agent_create', { name: `matrix-${level}`, level: level === 'act' ? 'prepare' : level });
    assert.equal(created.result, 'created');
    const { id } = created.agent as Agent;
    let token = String(created.token);
    if (level === 'act') {
      const originalHome = newFolder('bridge-home');
      const original = watched(originalHome, token);
      assert.equal(await original.run(['--install', install.origin, 'mcp', '--token']), 0);
      const originalBridge = await startBridge(originalHome);
      t.after(() => originalBridge.close());
      assert.equal(((await originalBridge.call('whoami')).agent as Agent).level, 'prepare');
      const request = { request_id: madeUp('request'), agent: id, level };
      const grant = await person.call('agent_set', request);
      assert.equal(grant.result, 'act_granted');
      assert.equal(typeof grant.token, 'string');
      assert.deepEqual(await originalBridge.call('whoami'), NOT_AN_AGENT);
      assert.equal('token' in await person.call('agent_set', request), false);
      token = String(grant.token);
    }
    await t.test(level, async (t) => {
      const older = await agentConnection(install, token);
      t.after(() => older.close());
      const newer = await agentConnection(install, token, 'newer');
      t.after(() => newer.close());
      const home = newFolder('bridge-home');
      const terminal = watched(home, token);
      assert.equal(await terminal.run(['--install', install.origin, 'mcp', '--token']), 0, terminal.said.join(' '));
      const bridge = await startBridge(home);
      t.after(() => bridge.close());
      const ways = { address: screen(install, token), older, newer, bridge };
      // Probe the two operations whose audit lines are counted across all
      // transports before the full catalog can use up the refusal budget.
      const audited = ['agent_set', 'password_set'];
      for (const [way, client] of Object.entries(ways)) {
        for (const name of audited) assert.equal((await client.call(name)).result, 'not_allowed', `${way} ${name}`);
      }
      for (const [way, client] of Object.entries(ways)) {
        assert.equal(((await client.call('whoami')).agent as Agent).level, level, way);
        for (const operation of operationList) {
          if (audited.includes(operation.name)) continue;
          // The door checks the floor before validating input. An empty
          // request exercises admission without supplying a change to make.
          const answer = await client.call(operation.name);
          const refused = operation.level === 'you' || operation.level === 'none' ||
            (operation.level === 'act' && level !== 'act') ||
            (operation.level === 'prepare' && level === 'read');
          assert.equal(answer.result === 'not_allowed', refused, `${way} ${operation.name}: ${answer.result}`);
          assert.notEqual(answer.result, 'unavailable', `${way} ${operation.name}`);
        }
      }
      if (level === 'act') {
        const db = await install.database();
        const refusals = await db.prepare("SELECT operation, count(*) AS lines FROM activity WHERE who = ? AND result = 'not_allowed' AND operation IN ('agent_set', 'password_set') GROUP BY operation ORDER BY operation")
          .bind(`agent:${id}`)
          .all();
        // The bridge refuses a no-level operation locally, after whoami.
        assert.deepEqual(refusals.results, [{ operation: 'agent_set', lines: 4 }, { operation: 'password_set', lines: 3 }]);
        assert.equal((await person.call('agent_set', { agent: id, level: 'prepare' })).result, 'act_removed');
        assert.equal(((await bridge.call('whoami')).agent as Agent).level, 'prepare');
      }
    });
  }
});

test('a named Act agent adds a confirmed person and phone through the CLI bridge and agent connection', async (t) => {
  const install = await startInstall();
  t.after(() => install.close());
  const owner = commandLine(install);
  assert.equal((await owner.call('password_set', { code: install.setupCode, password: madeUp('password') })).result, 'set');
  const created = await owner.call('agent_create', { name: 'Made-up Contact Agent', level: 'prepare' });
  assert.equal(created.result, 'created');
  const { id } = created.agent as Agent;
  const grant = await owner.call('agent_set', { agent: id, level: 'act' });
  assert.equal(grant.result, 'act_granted');
  const token = String(grant.token);

  const home = newFolder('bridge-home');
  assert.equal(await watched(home, token).run(['--install', install.origin, 'mcp', '--token']), 0);
  const bridge = await startBridge(home);
  t.after(() => bridge.close());
  const mcp = await agentConnection(install, token);
  t.after(() => mcp.close());

  const add = { name: 'Made-up Morgan Contact', request_id: madeUp('request') };
  const first = await bridge.call('person_add', add);
  assert.equal(first.result, 'added');
  const person = first.person as { id: string; confirmed: string };
  assert.equal(person.confirmed, 'yes');
  assert.deepEqual(await mcp.call('person_add', add), first);

  const reach = { person: person.id, value: '(360) 555-0158' };
  const added = await mcp.call('person_reach_add', reach);
  assert.equal(added.result, 'added');
  const repeated = await bridge.call('person_reach_add', { ...reach, value: '+1 360 555 0158' });
  assert.equal(repeated.result, 'already_have');
  assert.deepEqual(repeated.reach, added.reach);
  const listed = await owner.call('person_reach_list', { person: person.id });
  assert.deepEqual(listed.reach, [added.reach]);
  const other = await owner.call('person_add', { name: 'Made-up Other Contact' });
  const conflict = await bridge.call('person_reach_add', { ...reach, person: (other.person as { id: string }).id });
  assert.equal(conflict.result, 'number_taken');

  const actor = `agent:${id}`;
  const db = await install.database();
  const reachRows = await db.prepare('SELECT made_by FROM people_reach WHERE person = ?').bind(person.id).all<{ made_by: string }>();
  assert.deepEqual(reachRows.results, [{ made_by: actor }]);
  const log = (await owner.call('activity_list', { limit: 200 })).entries as ActivityEntry[];
  const changed = log.filter((entry) => entry.who === actor && entry.result === 'added');
  assert.deepEqual(changed.map(({ operation, on }) => [operation, on]).sort(), [
    ['person_add', `person:${person.id}`],
    ['person_reach_add', `person:${person.id}`],
  ]);
  assert.ok(!JSON.stringify(log).includes(reach.value), 'the number is absent from activity');

  assert.equal((await owner.call('agent_set', { agent: id, level: 'prepare' })).result, 'act_removed');
  assert.equal((await bridge.call('person_add', add)).result, 'not_allowed');
  assert.equal((await mcp.call('person_reach_add', reach)).result, 'not_allowed');
  assert.deepEqual((await owner.call('person_reach_list', { person: person.id })).reach, listed.reach);
});

test('a named Act agent sends the approved copy through the CLI bridge and direct MCP replays its receipt', async (t) => {
  const install = await startInstall({ pretendGoogle: true });
  t.after(() => install.close());
  const owner = screen(install);
  assert.equal((await owner.call('password_set', { code: install.setupCode, password: madeUp('copy-password') })).result, 'set');
  assert.equal((await connect(install, owner, { label: 'Fictional agency mailbox', ...pretendSetup(madeUp('agency-oauth')) }, PRETEND_ACCOUNTS.work)).location, '/#/accounts?returned=connected');
  const [{ id: account }] = (await owner.call('account_list')).accounts as { id: string }[];
  assert.equal((await owner.call('agent_mail_set', { account, mode: 'approved', name: 'Fictional Workshop', policy_revision: 0 })).result, 'mail_policy_saved');
  const saved = await owner.call('draft_save', { account, kind: 'new', to: 'customer@example.test', subject: 'Fictional quote',
    text: 'A sample quote.\n\nOn behalf of Fictional Workshop' });
  assert.equal(saved.result, 'saved');
  const request = { account, draft: saved.draft, version: saved.version, request_id: madeUp('copy-send') };
  assert.equal((await owner.call('agent_mail_approval', { account, draft: saved.draft, version: saved.version, approved: true, policy_revision: 1 })).result, 'mail_approved');
  const created = await owner.call('agent_create', { name: 'Fictional copy sender', level: 'prepare' });
  const granted = await owner.call('agent_set', { agent: (created.agent as Agent).id, level: 'act' });
  assert.equal(granted.result, 'act_granted');
  const token = String(granted.token);
  const home = newFolder('bridge-mail-home');
  assert.equal(await watched(home, token).run(['--install', install.origin, 'mcp', '--token']), 0);
  const bridge = await startBridge(home);
  t.after(() => bridge.close());
  const mcp = await agentConnection(install, token);
  t.after(() => mcp.close());
  const sent = await bridge.call('mail_send', request);
  assert.deepEqual([sent.result, sent.gmail_draft_kept], ['sent', true]);
  assert.deepEqual(await mcp.call('mail_send', request), sent);
  assert.deepEqual(await bridge.call('send_status', { account, draft: saved.draft }), sent);
  assert.equal(await (await install.fetch('/__test/gmail-send-count')).json(), 1);
  assert.equal((await owner.call('draft_get', { account, draft: saved.draft })).version, saved.version);
});

test('a named Act agent can mark Done and undo across the CLI bridge and MCP', async (t) => {
  const install = await startInstall();
  t.after(() => install.close());
  const person = screen(install);
  const password = madeUp('password');
  assert.equal((await person.call('password_set', { code: install.setupCode, password })).result, 'set');
  assert.equal((await person.call('sign_in', { password })).result, 'signed_in');
  const parts = await loadMadeUpBrief(await install.database(), 'you');
  const matter = parts.matters.registration!;
  const waiting = await person.call('matter_set_state', { matter, to: 'waiting' });
  assert.equal(waiting.result, 'changed');

  async function makeAgent(name: string, level: 'act' | 'read' | 'prepare') {
    const created = await person.call('agent_create', { name, level: level === 'act' ? 'prepare' : level });
    assert.equal(created.result, 'created');
    const agent = created.agent as Agent;
    const granted = level === 'act' ? await person.call('agent_set', { agent: agent.id, level }) : created;
    assert.equal(granted.result, level === 'act' ? 'act_granted' : 'created');
    const token = String(granted.token);
    const mcp = await agentConnection(install, token, 'newer');
    t.after(() => mcp.close());
    const identified = (await mcp.call('whoami')).agent as Agent;
    assert.deepEqual({ id: identified.id, name: identified.name, level: identified.level }, { id: agent.id, name, level });
    return { who: `agent:${agent.id}`, token, mcp };
  }

  const actor = await makeAgent('Fictional project agent', 'act');
  const peer = await makeAgent('Fictional peer agent', 'act');
  const reader = await makeAgent('Fictional reader', 'read');
  const preparer = await makeAgent('Fictional preparer', 'prepare');
  const cli = commandLine(install);
  assert.equal(await cli.run(['--install', install.origin, 'mcp', '--token'], [actor.token]), 0);
  const bridge = await startBridge(cli.home);
  t.after(() => bridge.close());
  assert.equal(`agent:${((await bridge.call('whoami')).agent as Agent).id}`, actor.who);

  const detail = async () => {
    const answer = await person.call('matter_get', { matter });
    assert.equal(answer.result, 'matter');
    return { matter: answer.matter as Matter, history: answer.history as HistoryLine[] };
  };
  const before = await detail();
  const done = { matter, version: before.matter.version, request_id: madeUp('done-request') };
  const undo = { matter, done_version: before.matter.version + 1, request_id: madeUp('undo-request') };
  for (const client of [reader.mcp, preparer.mcp]) {
    assert.equal((await client.call('matter_done', done)).result, 'not_allowed');
    assert.equal((await client.call('matter_undo_done', undo)).result, 'not_allowed');
  }
  assert.deepEqual(await detail(), before);
  assert.equal((await actor.mcp.call('matter_set_state', { matter, to: 'dismissed' })).result, 'not_allowed');

  // Drop the first transport response after the install has handled the call.
  const lost = newerCall(1, 'matter_done', done);
  const response = await install.fetch(AGENT_CONNECTION_PATH, {
    method: 'POST', body: lost.body,
    headers: { ...lost.headers, authorization: `Bearer ${actor.token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
  });
  await response.body?.cancel();
  const afterDone = await detail();
  assert.equal(afterDone.matter.state, 'done');
  assert.equal(afterDone.matter.version, undo.done_version);
  assert.deepEqual(afterDone.history.slice(1), before.history);
  assert.deepEqual(afterDone.history[0], { at: afterDone.history[0]!.at, who: actor.who, what: 'Marked done.' });

  const recovered = await bridge.call('matter_done', done);
  assert.equal(recovered.result, 'changed');
  assert.equal(recovered.done_version, undo.done_version);
  assert.deepEqual(await actor.mcp.call('matter_done', done), recovered);
  assert.equal((await actor.mcp.call('matter_done', { ...done, version: undo.done_version })).result, 'request_id_reused');
  const noop = await actor.mcp.call('matter_done', { matter, version: undo.done_version });
  assert.equal(noop.result, 'already_so');
  assert.equal(Object.hasOwn(noop, 'done_version'), false);
  assert.equal((await peer.mcp.call('matter_undo_done', { matter, done_version: undo.done_version })).result, 'not_own_done');
  assert.deepEqual(await detail(), afterDone);

  const restored = await actor.mcp.call('matter_undo_done', undo);
  assert.equal(restored.result, 'changed');
  assert.deepEqual(await bridge.call('matter_undo_done', undo), restored);
  const afterUndo = await detail();
  assert.deepEqual(restored.matter, { ...before.matter, version: undo.done_version + 1 });
  assert.deepEqual(afterUndo.matter, restored.matter);
  assert.deepEqual(afterUndo.history.slice(1), afterDone.history);
  assert.deepEqual(afterUndo.history[0], { at: afterUndo.history[0]!.at, who: actor.who, what: 'Undid Done. Marked waiting.' });

  const entries = (await person.call('activity_list', { limit: 100 })).entries as ActivityEntry[];
  const actions = entries.filter((entry) => entry.operation === 'matter_done' || entry.operation === 'matter_undo_done');
  for (const who of [reader.who, preparer.who]) {
    assert.deepEqual(actions.filter((entry) => entry.who === who).map(({ result, on }) => ({ result, on })), [
      { result: 'not_allowed', on: null }, { result: 'not_allowed', on: null },
    ]);
  }
  assert.deepEqual(actions.filter((entry) => entry.who === actor.who && entry.result === 'changed')
    .map(({ operation, on }) => ({ operation, on })).reverse(), [
    { operation: 'matter_done', on: `matter:${matter}` }, { operation: 'matter_undo_done', on: `matter:${matter}` },
  ]);
});

test('agent reads agree on the screen request path, command-line bridge and agent connection', async (t) => {
  const install = await startInstall({ pretendGoogle: true });
  t.after(() => install.close());
  const person = screen(install);
  const cli = commandLine(install);
  const password = madeUp('password');
  assert.equal((await person.call('password_set', { code: install.setupCode, password })).result, 'set');
  assert.equal((await cli.call('sign_in', { password })).result, 'signed_in');
  assert.equal((await person.call('sign_in', { password: madeUp('wrong password') })).result, 'wrong_password');
  const signedOut = screen(install);
  assert.equal((await signedOut.call('sign_in', { password })).result, 'signed_in');
  assert.equal((await signedOut.call('sign_out')).result, 'signed_out');
  const connected = await connect(install, person, { label: 'Test mailbox', ...pretendSetup(madeUp('secret')) }, PRETEND_ACCOUNTS.agentReads);
  assert.equal(connected.location, '/#/accounts?returned=connected');
  const [{ id: account }] = (await person.call('account_list')).accounts as [{ id: string }];
  assert.equal((await person.call('mail_check', { account })).result, 'checked');
  const database = await install.database();
  const { id: message } = (await database.prepare('SELECT id FROM sources_messages WHERE provider_id = ?')
    .bind('source-for-agent').all<{ id: string }>()).results[0]!;
  const draft = 'draft-with-bcc';
  const claimedAt = new Date().toISOString();
  await database.prepare("INSERT INTO effects_send_claims (account, draft, state, request_id, version, message_id, claimed_at) VALUES (?, ?, 'open', 'agent-read-claim', 'draft-version', ?, ?)")
    .bind(account, draft, '<agent-read-draft@mail.gmail.com>', claimedAt).run();
  const claims = () => database.prepare('SELECT * FROM effects_send_claims').all();
  const before = (await claims()).results;

  async function waysFor(level: 'read' | 'prepare') {
    const made = await person.call('agent_create', { name: `${level}@example.test`, level });
    assert.equal(made.result, 'created');
    const token = String(made.token);
    const bridgeCLI = commandLine(install);
    assert.equal(await bridgeCLI.run(['--install', install.origin, 'mcp', '--token'], [token]), 0);
    const bridge = await startBridge(bridgeCLI.home);
    t.after(() => bridge.close());
    const connection = await agentConnection(install, token);
    t.after(() => connection.close());
    // The screen request code uses the operation address, which also accepts a bearer.
    return { screen: screen(install, token), bridge, connection };
  }
  const readers = await waysFor('read');
  const preparers = await waysFor('prepare');

  const logs = () => (JSON.parse(install.logs()) as { message: string }[]).map(({ message }) => message);
  async function counted(way: { call: typeof cli.call }, operation: string, input: Record<string, unknown> = {}) {
    const prior = logs().length;
    const answer = await way.call(operation, input);
    const lines = logs().slice(prior).filter((line) => line.includes(`kind: '${operation}'`));
    assert.equal(lines.length, 1, operation);
    assert.match(lines[0]!, /overflow: 0/);
    assert.doesNotMatch(lines[0]!, /'draft_(?:send|delete|create|update)'/);
    const asks = [...lines[0]!.matchAll(/\[ '[^']+', '[^']+', '[^']+', \d+, (\d+) \]/g)];
    return { answer, requests: asks.reduce((total, row) => total + Number(row[1]), 0) };
  }

  async function checkLocalReads() {
    const activity = await person.call('activity_list');
    const entries = activity.entries as ActivityEntry[];
    assert.deepEqual(entries.filter(({ on }) => on?.startsWith('session:')).map(({ operation }) => operation),
      ['sign_out', 'sign_in', 'sign_in', 'password_set']);
    assert.ok(entries.some(({ operation, result }) => operation === 'sign_in' && result === 'wrong_password'));
    const shared = entries.filter(({ operation }) => !['password_set', 'sign_in', 'sign_out'].includes(operation));
    for (const way of Object.values(readers)) {
      const activity = await counted(way, 'activity_list');
      assert.deepEqual(activity, { answer: { result: 'listed', description: `The activity record, newest first: ${shared.length} of its lines.`, entries: shared }, requests: 0 });
      assert.deepEqual((await counted(way, 'activity_list', { limit: 1 })).answer.entries, shared.slice(0, 1));
      const { answer, requests } = await counted(way, 'agent_list');
      const expectedAgents = await person.call('agent_list');
      assert.ok(Array.isArray(expectedAgents.agents) && expectedAgents.agents.every(isAgent));
      assert.deepEqual(expectedAgents.agents.map(({ name }) => name).sort(), ['prepare@example.test', 'read@example.test']);
      assert.deepEqual(answer, { ...expectedAgents, agents: expectedAgents.agents.map(({ name: _name, ...metadata }) => metadata) });
      assert.equal(requests, 0);
    }
  }
  await checkLocalReads();

  const original = { message };
  const whichDraft = { account, draft };
  const opened = await person.call('source_open', original);
  assert.equal(opened.result, 'open_this');
  assert.match(String(opened.address), /#all\/source-for-agent$/);
  const status = await person.call('send_status', whichDraft);
  assert.equal(status.result, 'outcome_unknown');
  assert.deepEqual(Object.keys(status).sort(), ['description', 'draft', 'in_drafts', 'result']);
  const pending = await person.call('send_status', { account });
  assert.deepEqual(pending.claims, [{ draft, claimed_at: claimedAt }]);
  for (const way of Object.values(readers)) {
    const fromSource = await counted(way, 'source_open', original);
    assert.deepEqual(fromSource.answer, opened);
    assert.ok(fromSource.requests > 0);
    const fromStatus = await counted(way, 'send_status', whichDraft);
    assert.deepEqual(fromStatus.answer, status);
    assert.ok(fromStatus.requests > 0);
    assert.deepEqual(await counted(way, 'send_status', { account }), { answer: pending, requests: 0 });
    const deniedDraft = await counted(way, 'draft_get', whichDraft);
    assert.deepEqual([deniedDraft.answer.result, deniedDraft.requests], ['not_allowed', 0]);
  }

  await t.test('draft_get keeps Bcc addresses with the person', async () => {
    const ownerDraft = await person.call('draft_get', whichDraft);
    const { bcc, ...expected } = ownerDraft;
    assert.equal(ownerDraft.result, 'draft');
    assert.equal(ownerDraft.text, 'A draft body');
    assert.equal(ownerDraft.can_send, true);
    assert.equal(ownerDraft.can_edit, false);
    assert.equal(bcc, 'hidden-one@example.test, hidden-two@example.test');
    assert.deepEqual(await cli.call('draft_get', whichDraft), ownerDraft);
    const longDraft = { account, draft: 'draft-with-long-bcc' };
    assert.equal((await person.call('draft_get', longDraft)).result, 'too_long');
    for (const way of Object.values(preparers)) {
      const { answer, requests } = await counted(way, 'draft_get', whichDraft);
      assert.deepEqual(answer, { ...expected, has_bcc: true });
      assert.ok(requests > 0);
      const long = await counted(way, 'draft_get', longDraft);
      assert.deepEqual(long.answer, { ...answer, draft: longDraft.draft, version: 'long-draft-version', thread: 'tlong-draft-version' });
      assert.equal(long.requests, requests);
    }
    // The agent connection never accepts a session cookie as its sign-in.
    const cookie = [...person.cookies].map(([name, value]) => `${name}=${value}`).join('; ');
    const response = await install.fetch(AGENT_CONNECTION_PATH, { method: 'POST', headers: { cookie } });
    assert.equal(response.status, 401);
    assert.equal((await response.json() as Answer).result, 'not_signed_in');
  });

  assert.equal((await person.call('settings_set', { handover_level: 'reference' })).result, 'changed');
  await checkLocalReads();
  for (const [operation, input, expected, ways] of [
    ['source_open', original, opened, readers],
    ['draft_get', whichDraft, await person.call('draft_get', whichDraft), preparers],
    ['send_status', whichDraft, status, readers],
  ] as const) {
    await t.test(`${operation} at reference makes zero Google requests for an agent`, async () => {
      for (const way of Object.values(ways)) {
        const { answer, requests } = await counted(way, operation, input);
        assert.deepEqual([answer.result, requests], ['reference_level', 0]);
      }
      assert.deepEqual(await cli.call(operation, input), expected);
      assert.deepEqual(await person.call(operation, input), expected);
    });
  }
  assert.equal((await cli.call('draft_get', whichDraft)).bcc, 'hidden-one@example.test, hidden-two@example.test');
  assert.deepEqual(await counted(readers.bridge, 'send_status', { account }), { answer: pending, requests: 0 });
  assert.deepEqual((await claims()).results, before);

  const unsignedScreen = screen(install);
  const unsignedCLI = commandLine(install);
  for (const [operation, input] of [['activity_list', {}], ['agent_list', {}], ['source_open', original], ['send_status', whichDraft]] as const) {
    assert.equal((await unsignedScreen.call(operation, input)).result, 'not_signed_in');
    assert.equal((await unsignedCLI.call(operation, input)).result, 'not_signed_in');
  }
});

// A listener on this PC's own address, for a test to see what is sent to it.
async function listener(reply: (seen: number, url: string) => { status: number; headers?: Record<string, string>; body?: string }): Promise<{ origin: string; heard: string[]; close(): Promise<void> }> {
  const heard: string[] = [];
  const server = createServer((request, response) => {
    heard.push(`${request.method} ${request.url} ${request.headers.authorization ?? ''}`);
    request.resume();
    request.on('end', () => {
      const { status, headers, body } = reply(heard.length, request.url ?? '');
      response.writeHead(status, { 'content-type': 'application/json', ...headers });
      response.end(body ?? '');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  return {
    origin: `http://127.0.0.1:${address.port}`,
    heard,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

// An agent token the install never made, of a token's form.
function unknownToken(): string {
  return `dla_${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url')}`;
}

test('the bridge keeps an agent token only once the install answers that it is an agent, prints only the fields it allows, and never sends the person\'s session', async () => {
  const home = newFolder('bridge-home');
  // The person's command line keeps its session in the same folder.
  const session = `dls_${'B'.repeat(43)}`;
  await writeFile(path.join(home, 'session.json'), JSON.stringify({ install: it.install.origin, session }));

  const terminal = watched(home, it.tokens.sorter);
  assert.equal(await terminal.run(['--install', it.install.origin, 'mcp', '--token']), 0);
  assert.deepEqual(terminal.asked, ['token: ']);
  // It printed the agent, as whoami gave it, and nothing else.
  assert.deepEqual(terminal.printed.map((text) => JSON.parse(text) as unknown), [{ result: 'agent', agent: { id: (it.sorterAgent as Agent).id, name: 'sorter', level: 'prepare' } }]);
  // One request, to whoami, with the token, no cookie, and a redirect an error.
  assert.deepEqual(
    terminal.sent.map((one) => one.url),
    [`${it.install.origin}/api/whoami`],
  );
  assert.equal(terminal.sent[0]!.headers.authorization, `Bearer ${it.tokens.sorter}`);
  assert.equal('cookie' in terminal.sent[0]!.headers, false);
  assert.equal(terminal.sent[0]!.redirect, 'error');
  assert.equal(JSON.stringify(terminal.sent).includes(session), false);
  // Kept under the agent's own name, with the address it was checked at.
  assert.deepEqual(await keptAgents(home), { agents: [{ name: 'sorter', install: it.install.origin, token: it.tokens.sorter }] });
  if (process.platform !== 'win32') {
    assert.equal((await stat(path.join(home, BRIDGE_FILE))).mode & 0o077, 0);
  }
  // Nothing it printed or said holds the token.
  assert.equal([...terminal.printed, ...terminal.said].join('\n').includes(it.tokens.sorter), false);

  // A token the install does not know is not kept, and only the refusal's name is printed.
  const stranger = watched(home, unknownToken());
  assert.equal(await stranger.run(['--install', it.install.origin, 'mcp', '--token']), 1);
  assert.deepEqual(stranger.printed.map((text) => JSON.parse(text) as unknown), [{ result: 'not_signed_in' }]);
  assert.deepEqual(await keptNames(home), ['sorter']);

  // What is not an agent token is sent nowhere.
  const typo = watched(home, 'not a token at all');
  assert.equal(await typo.run(['--install', it.install.origin, 'mcp', '--token']), 1);
  assert.deepEqual(typo.sent, []);
  assert.equal(typo.said.join(' ').includes('not a token at all'), false);
});

test('a token is never an argument of the bridge, and keeping one needs the address given, never the one the command line remembers', async () => {
  const home = newFolder('bridge-home');
  for (const args of [
    ['--install', it.install.origin, 'mcp', '--token', it.tokens.sorter],
    ['--install', it.install.origin, 'mcp', `--token=${it.tokens.sorter}`],
  ]) {
    const terminal = watched(home, '');
    assert.equal(await terminal.run(args), 1);
    assert.deepEqual(terminal.sent, []);
    assert.deepEqual(terminal.asked, []);
    assert.equal(terminal.said.join(' ').includes(it.tokens.sorter), false);
  }
  assert.deepEqual(await readdir(home), []);

  // The command line remembers an install; keeping a token does not use it.
  await writeFile(path.join(home, 'session.json'), JSON.stringify({ install: it.install.origin }));
  const addressless = watched(home, it.tokens.sorter);
  assert.equal(await addressless.run(['mcp', '--token']), 1);
  assert.deepEqual(addressless.asked, []);
  assert.deepEqual(addressless.sent, []);
  assert.deepEqual(await readdir(home), ['session.json']);
});

test('the bridge sends a token only to the address it was kept with, and follows no redirect', async () => {
  // A plain http address that is not this PC's is refused before the token is asked for.
  const home = newFolder('bridge-home');
  const far = watched(home, it.tokens.sorter);
  assert.equal(await far.run(['--install', 'http://diligent.example', 'mcp', '--token']), 1);
  assert.deepEqual(far.asked, []);
  assert.deepEqual(far.sent, []);

  // Serving takes no address: the kept one is the only one.
  const kept = await homeWith(it.tokens.sorter);
  const other = watched(kept, '');
  assert.equal(await other.run(['--install', 'https://diligent.example', 'mcp']), 1);
  assert.deepEqual(other.sent, []);

  // A kept address that the bridge would not send a token to is refused.
  const edited = await homeHolding([{ name: 'sorter', install: 'http://diligent.example', token: it.tokens.sorter }]);
  const refused = watched(edited, '');
  assert.equal(await refused.run(['mcp']), 1);
  assert.deepEqual(refused.sent, []);

  // An install that answers with a redirect is never followed, when keeping or serving.
  const elsewhere = await listener(() => ({ status: 200, body: JSON.stringify({ result: 'agent', description: 'x', agent: { id: 'a1', name: 'sorter', level: 'read' } }) }));
  const redirecting = await listener(() => ({ status: 307, headers: { location: `${elsewhere.origin}/api/whoami` } }));
  try {
    const bridge = await startBridge(await homeHolding([{ name: 'sorter', install: redirecting.origin, token: it.tokens.sorter }]));
    try {
      assert.equal((await bridge.call('whoami')).result, 'unavailable');
    } finally {
      await bridge.close();
    }
    assert.equal(redirecting.heard.length, 1);
    assert.deepEqual(elsewhere.heard, []);
    const keeping = watched(newFolder('bridge-home'), it.tokens.sorter);
    assert.equal(await keeping.run(['--install', redirecting.origin, 'mcp', '--token']), 1);
    // The command line asked for a redirect to be an error.
    assert.deepEqual(keeping.sent.map((one) => one.redirect), ['error']);
    assert.deepEqual(elsewhere.heard, []);
  } finally {
    await elsewhere.close();
    await redirecting.close();
  }
});

// What the agent connection answers for a token in each state, sent to it
// directly. A token it knows connects with a real client of the agent
// protocol. One it refuses is refused before the protocol is read, so its
// answer is the body of that refusal.
async function directAnswer(token: string, known: boolean, operation: string, input: Record<string, unknown>): Promise<Answer> {
  if (known) {
    const connection = await agentConnection(it.install, token);
    try {
      return await connection.call(operation, input);
    } finally {
      await connection.close();
    }
  }
  const { body, headers } = newerCall(1, operation, withRequestId(operation, input));
  const response = await it.install.fetch(AGENT_CONNECTION_PATH, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}` },
    body,
  });
  const answer: unknown = await response.json();
  assert.ok(isAnswer(answer), JSON.stringify(answer));
  return answer;
}

test('an answer that holds the bridge\'s own token reaches neither the terminal nor the agent, and keeping trusts only a whole, good answer', async () => {
  const token = unknownToken();
  const agent = { id: 'a1b2c3', name: 'sorter', level: 'prepare' };
  const replies: Record<string, { status: number; body: unknown }> = {
    '/api/whoami': { status: 200, body: { result: 'agent', description: `The caller holds ${token}.`, agent } },
  };
  const install = await listener((_seen, url) => {
    const reply = replies[url] ?? { status: 404, body: {} };
    return { status: reply.status, body: JSON.stringify(reply.body) };
  });
  try {
    // An answer to keeping that repeats the token: not kept, and the token is shown nowhere.
    const home = newFolder('bridge-home');
    const echoed = watched(home, token);
    assert.equal(await echoed.run(['--install', install.origin, 'mcp', '--token']), 1);
    assert.equal([...echoed.printed, ...echoed.said].join('\n').includes(token), false);
    assert.deepEqual(await readdir(home), []);

    // An answer that is not a success, or carries fields beyond the agent's: only what is allowed.
    replies['/api/whoami'] = { status: 500, body: { result: 'agent', description: 'x', agent } };
    assert.equal(await watched(home, token).run(['--install', install.origin, 'mcp', '--token']), 1);
    assert.deepEqual(await readdir(home), []);
    replies['/api/whoami'] = { status: 200, body: { result: 'agent', description: 'x', agent: { ...agent, extra: 'not allowed' }, more: 'not allowed' } };
    const extra = watched(home, token);
    assert.equal(await extra.run(['--install', install.origin, 'mcp', '--token']), 0);
    assert.deepEqual(extra.printed.map((text) => JSON.parse(text) as unknown), [{ result: 'agent', agent }]);

    // A name that cannot be written into a command is not written into one.
    const otherHome = newFolder('bridge-home');
    replies['/api/whoami'] = { status: 200, body: { result: 'agent', description: 'x', agent: { ...agent, name: 'x; rm -rf ~' } } };
    const odd = watched(otherHome, token);
    assert.equal(await odd.run(['--install', install.origin, 'mcp', '--token']), 0);
    assert.equal(odd.said.join(' ').includes('rm -rf'), false);

    // Serving: a call whose answer repeats the token is unavailable, and the token reaches no agent.
    replies['/api/brief_list'] = { status: 200, body: { result: 'brief', description: `Here is ${token}.` } };
    const bridge = await startBridge(home);
    try {
      assert.equal((await bridge.call('brief_list')).result, 'unavailable');
      assert.equal(bridge.stderr().includes(token), false);
    } finally {
      await bridge.close();
    }
  } finally {
    await install.close();
  }
});

test('an agent client through the bridge is offered the agent connection\'s own tools and sorts through it', async () => {
  const bridge = await startBridge(await homeWith(it.tokens.second));
  try {
    const { tools } = await bridge.client.listTools();
    assert.deepEqual(
      tools.map(({ name, description, inputSchema, annotations }) => ({ name, description, inputSchema, annotations })),
      toolList().map(({ name, description, inputSchema, annotations }) => ({ name, description, inputSchema, annotations })),
    );
    const who = await bridge.call('whoami');
    assert.equal(who.result, 'agent');
    assert.equal((who.agent as Agent).name, 'second-sorter');

    // A sort run, through the bridge, from start to receipt.
    await it.notice(MAILS.slice(0, 4));
    const sorted = await sortAll(newAgent(), bridge);
    assert.equal(sorted.receipt?.complete, true);
    assert.equal(sorted.handed.length, 4);
    const history = await it.onScreen.call('activity_list', { limit: 20 });
    assert.ok((history.entries as { who: string }[]).some((entry) => entry.who === `agent:${(it.secondAgent as Agent).id}`));
    // While it served, the bridge said nothing of its own: no input, no answer, no token.
    assert.equal(bridge.stderr(), '');
  } finally {
    await bridge.close();
  }
});

test('the bridge keeps its tokens in a folder of this PC account\'s alone, and refuses one it would have to share', async () => {
  if (process.platform === 'win32') {
    // A folder outside this account's profile folder is refused before it is made.
    const outside = path.join(path.parse(os.homedir()).root, `diligent-bridge-${crypto.randomUUID()}`);
    const terminal = watched(outside, it.tokens.sorter);
    assert.equal(await terminal.run(['--install', it.install.origin, 'mcp', '--token']), 1);
    assert.deepEqual(terminal.asked, []);
    await assert.rejects(access(outside));
  } else {
    // A folder others may read is refused, before the token is asked for.
    const shared = newFolder('bridge-home');
    await chmod(shared, 0o755);
    const terminal = watched(shared, it.tokens.sorter);
    assert.equal(await terminal.run(['--install', it.install.origin, 'mcp', '--token']), 1);
    assert.deepEqual(terminal.asked, []);
    assert.deepEqual(await readdir(shared), []);
    // A new folder is made for this account alone.
    const fresh = path.join(newFolder('bridge-parent'), 'diligent');
    await homeWith(it.tokens.sorter, fresh);
    assert.equal((await stat(fresh)).mode & 0o077, 0);
    assert.equal((await stat(path.join(fresh, BRIDGE_FILE))).mode & 0o077, 0);
  }
});

test('keeping and forgetting at once lose nothing, a file that cannot be read is never written over, and every agent name is kept', async () => {
  const names = Array.from({ length: 8 }, (_, index) => `many-${index}`);
  const tokens: Record<string, string> = {};
  for (const name of names) {
    tokens[name] = String((await it.onScreen.call('agent_create', { name, level: 'read' })).token);
  }
  const home = newFolder('bridge-home');
  // All at once, each as its own command would.
  const codes = await Promise.all(names.map((name) => watched(home, tokens[name]!).run(['--install', it.install.origin, 'mcp', '--token'])));
  assert.deepEqual(codes, names.map(() => 0));
  assert.deepEqual(await keptNames(home), names);
  // Forgetting half while keeping the other half again, at once. Every
  // command's exit is held, and the records the wave keeps stay whole.
  const secondWave = await Promise.all(names.map((name, index) => (index % 2 === 0 ? watched(home, '').run(['mcp', '--forget', name]) : watched(home, tokens[name]!).run(['--install', it.install.origin, 'mcp', '--token']))));
  assert.deepEqual(secondWave, names.map(() => 0));
  const keptAfter = (await keptAgents(home)).agents;
  assert.deepEqual(keptAfter.map((one) => one.name).sort(), names.filter((_, index) => index % 2 === 1));
  for (const one of keptAfter) {
    assert.equal(one.install, it.install.origin);
    assert.equal(one.token, tokens[one.name]);
  }

  // An agent named as a property of every object is kept like any other.
  const odd = String((await it.onScreen.call('agent_create', { name: '__proto__', level: 'read' })).token);
  await homeWith(odd, home);
  assert.ok((await keptNames(home)).includes('__proto__'));
  assert.equal(await watched(home, '').run(['mcp', '--forget', '__proto__']), 0);
  assert.equal((await keptNames(home)).includes('__proto__'), false);

  // A file the bridge cannot read is left as it is, and nothing is kept on top of it.
  const broken = newFolder('bridge-home');
  await writeFile(path.join(broken, BRIDGE_FILE), '{ not json');
  assert.equal(await watched(broken, it.tokens.sorter).run(['--install', it.install.origin, 'mcp', '--token']), 1);
  assert.equal(await watched(broken, '').run(['mcp', '--forget', 'sorter']), 1);
  assert.equal(await readFile(path.join(broken, BRIDGE_FILE), 'utf8'), '{ not json');
});

test('an agent of the same name from another install is refused, and the one kept stays as it was', async () => {
  const home = await homeWith(it.tokens.sorter);
  const before = await readFile(path.join(home, BRIDGE_FILE), 'utf8');
  const other = await listener(() => ({ status: 200, body: JSON.stringify({ result: 'agent', description: 'x', agent: { id: 'f0f0f0', name: 'sorter', level: 'prepare' } }) }));
  try {
    const terminal = watched(home, unknownToken());
    assert.equal(await terminal.run(['--install', other.origin, 'mcp', '--token']), 1);
    assert.match(terminal.said.at(-1)!, /already keeps an agent named sorter for another install\. Nothing was kept/);
  } finally {
    await other.close();
  }
  assert.equal(await readFile(path.join(home, BRIDGE_FILE), 'utf8'), before);
  // The same agent kept again from its own install is kept again.
  const again = watched(home, it.tokens.sorter);
  assert.equal(await again.run(['--install', it.install.origin, 'mcp', '--token']), 0);
  assert.match(again.said.at(-1)!, /^Kept again for the bridge as sorter/);
});

test('a switched-off agent is answered switched_off through the bridge, and its token stays kept until it is forgotten', async () => {
  const home = await homeWith(it.tokens.reader);
  const id = (it.readerAgent as Agent).id;
  assert.equal((await it.onScreen.call('agent_set', { agent: id, on: false })).result, 'changed');
  try {
    const bridge = await startBridge(home, ['--agent', 'reader']);
    try {
      assert.equal((await bridge.call('whoami')).result, 'switched_off');
    } finally {
      await bridge.close();
    }
    assert.deepEqual(await keptNames(home), ['reader']);
    const terminal = watched(home, '');
    assert.equal(await terminal.run(['mcp', '--forget', 'reader']), 0);
    assert.deepEqual((await keptAgents(home)).agents, []);
    assert.equal(await terminal.run(['mcp']), 1);
    assert.match(terminal.said.at(-1)!, /keeps no agent yet/);
  } finally {
    await it.onScreen.call('agent_set', { agent: id, on: true });
  }
});

test('an install that does not answer is unavailable through the bridge, and nothing more', async () => {
  const silent = await listener(() => ({ status: 200, body: 'not json' }));
  const port = new URL(silent.origin).port;
  await silent.close();
  const bridge = await startBridge(await homeHolding([{ name: 'sorter', install: `http://127.0.0.1:${port}`, token: it.tokens.sorter }]));
  try {
    assert.deepEqual(await bridge.call('whoami'), { result: 'unavailable', description: ANY_OPERATION_RESULTS.unavailable });
    assert.equal(bridge.stderr(), '');
  } finally {
    await bridge.close();
  }
  assert.ok(CALL_WAIT_MS <= 30_000);
});

test('the bridge ends when standard input closes', async () => {
  const home = await homeWith(it.tokens.sorter);
  const child = spawn(process.execPath, [BIN, BRIDGE_COMMAND], { env: { ...getDefaultEnvironment(), DILIGENT_HOME: home } as unknown as NodeJS.ProcessEnv, stdio: ['pipe', 'pipe', 'pipe'] });
  try {
    let out = '';
    const answered = new Promise<void>((resolve) => {
      child.stdout.on('data', (chunk) => {
        out += String(chunk);
        if (out.includes('"id":2')) {
          resolve();
        }
      });
    });
    const ended = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)));
    // One call to the install first, as an agent makes, so a connection to the
    // install is open when its input closes. Three lines of the protocol, by hand.
    const lines = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test-agent', version: '1' } } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'whoami', arguments: {} } },
    ];
    child.stdin.write(lines.map((line) => `${JSON.stringify(line)}\n`).join(''));
    await Promise.race([answered, new Promise((resolve) => setTimeout(resolve, 10_000))]);
    assert.match(out, /"result":"agent"/);
    // It ends by itself, with nothing ending it from outside. How long it takes
    // is not held to the 300 ms Claude Code waits on Windows: see Open.
    const closedAt = Date.now();
    child.stdin.end();
    const code = await Promise.race([ended, new Promise<'still running'>((resolve) => setTimeout(() => resolve('still running'), 10_000))]);
    assert.equal(code, 0);
    assert.ok(Date.now() - closedAt < 2_000, `it took ${Date.now() - closedAt} ms`);
    // Standard output held the protocol and nothing else: every line is a message of it.
    for (const line of out.split('\n').filter((one) => one !== '')) {
      assert.equal((JSON.parse(line) as { jsonrpc: string }).jsonrpc, '2.0');
    }
    assert.equal(out.includes(it.tokens.sorter), false);
  } finally {
    // Whatever failed, the child does not outlive the test.
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
    }
  }
});

test('mcp is the one command that is not an operation, and no operation has its name', () => {
  assert.equal(BRIDGE_COMMAND, 'mcp');
  assert.equal(operationList.some((operation) => operation.name === BRIDGE_COMMAND), false);
});

// The words after `bin.ts` in each command a page gives, the path quoted or not.
function bridgeCommands(text: string): string[][] {
  return Array.from(text.matchAll(/<repo>\/modules\/cli\/src\/bin\.ts"?((?: [^\s"`]+)+)/g), ([, rest]) => rest!.trim().split(' '));
}

test('the bridge commands each recipe gives, run with the same words, keep, start and forget that recipe\'s own agent', async () => {
  for (const recipe of ['claude-code', 'codex', 'orca']) {
    const text = await readFile(path.join(REPOSITORY, 'guides', 'recipes', `${recipe}.md`), 'utf8');
    const commands = bridgeCommands(text);
    const named = commands.find((words) => words[0] === 'agent_create')!;
    const name = named[named.indexOf('--name') + 1]!;
    const made = await it.onScreen.call('agent_create', { name, level: named[named.indexOf('--level') + 1]! });
    assert.equal(made.result, 'created', recipe);

    const home = newFolder('bridge-home');
    // Keeping the token, as written, with the install's address in place of <address>.
    const keep = commands.find((words) => words.includes('--token'))!.map((word) => (word === '<address>' ? it.install.origin : word));
    const terminal = watched(home, String(made.token));
    assert.equal(await terminal.run(keep), 0, `${recipe}: ${terminal.said.join(' ')}`);

    // Starting the bridge with the words the agent's own command gives it.
    const serve = commands.find((words) => words[0] === BRIDGE_COMMAND && words[1] === '--agent')!;
    assert.equal(serve[2], name, `${recipe} starts the bridge as the agent it made`);
    const bridge = await startBridge(home, serve.slice(1));
    try {
      const who = await bridge.call('whoami');
      assert.equal(who.result, 'agent', recipe);
      assert.equal((who.agent as Agent).name, name, recipe);
    } finally {
      await bridge.close();
    }

    // Forgetting, as written.
    const forget = commands.find((words) => words[0] === BRIDGE_COMMAND && words[1] === '--forget')!;
    assert.equal(await watched(home, '').run(forget), 0, recipe);
    assert.deepEqual((await keptAgents(home)).agents, []);
  }
});

test('trying it from empty uses its own command-line folder, its own agent names and its own agent-client folders, and leaves the person\'s own as they were', async () => {
  // The person's own command line and bridge, as they are before the trial.
  const own = newFolder('own-home');
  await writeFile(path.join(own, 'session.json'), JSON.stringify({ install: 'https://diligent.example', session: `dls_${'C'.repeat(43)}` }));
  await writeFile(path.join(own, BRIDGE_FILE), JSON.stringify({ agents: [{ name: 'claude-code', install: 'https://diligent.example', token: `dla_${'D'.repeat(43)}` }] }));
  const ownBefore = [await readFile(path.join(own, 'session.json'), 'utf8'), await readFile(path.join(own, BRIDGE_FILE), 'utf8')];

  const trialHome = newFolder('trial-cli');
  const clientHome = newFolder('trial-clients');
  const lines = trialLines({ origin: it.install.origin, setupCode: madeUp('code'), setup: { client_id: 'id', client_secret: 'secret' }, cliHome: trialHome, clientHome, repository: REPOSITORY });
  const text = lines.join('\n');
  // Every command of the command line names the trial's install, and the trial's folder is set first.
  const commands = text.split('\n').filter((line) => line.includes('modules/cli/src/bin.ts') && !line.includes(' -- '));
  assert.ok(commands.length >= 3);
  for (const line of commands) {
    assert.ok(line.includes(`--install ${it.install.origin}`), line);
  }
  assert.ok(text.includes(`DILIGENT_HOME='${trialHome}'`));
  assert.ok(text.includes(`$env:DILIGENT_HOME = '${trialHome}'`));
  // The agent's tools are registered in folders of the trial's own, under the trial's own names.
  assert.ok(text.includes(`CLAUDE_CONFIG_DIR='${path.join(clientHome, 'claude')}'`));
  assert.ok(text.includes(`CODEX_HOME='${path.join(clientHome, 'codex')}'`));
  assert.ok(text.includes('diligent-try') && text.includes('--agent try-sorter') && !/ diligent --| --agent (claude-code|codex|orca-sorter)/.test(text));
  assert.ok(text.includes(`--env "DILIGENT_HOME=${trialHome}"`));
  // The browser, apart from any other install's sign-in.
  assert.match(text, /private window/);

  // The trial's steps, run with the trial's folder, leave the person's own as they were.
  const agent = await it.onScreen.call('agent_create', { name: 'try-sorter', level: 'prepare' });
  const keep = commands.find((line) => line.includes('mcp --token'))!;
  const words = keep.slice(keep.indexOf('bin.ts') + 'bin.ts'.length).replace(/^"/, '').trim().split(' ');
  assert.equal(await watched(trialHome, String(agent.token)).run(words), 0);
  assert.deepEqual(await keptNames(trialHome), ['try-sorter']);
  assert.deepEqual([await readFile(path.join(own, 'session.json'), 'utf8'), await readFile(path.join(own, BRIDGE_FILE), 'utf8')], ownBefore);
});

test('in every state of its token the bridge answers as the agent connection does, and a token the install does not know reaches nothing', async () => {
  // A switched-off agent of its own, so no other test's agent changes.
  const made = await it.onScreen.call('agent_create', { name: 'parity-off', level: 'prepare' });
  const offToken = String(made.token);
  assert.equal((await it.onScreen.call('agent_set', { agent: (made.agent as Agent).id, on: false })).result, 'changed');
  const stale = unknownToken();
  const freshCode = madeUp('setup-code');
  // A set-up code that is not used yet. Changing it makes the install's
  // database be reached anew, so this test runs last.
  await it.install.changeSetupCode(freshCode);
  const database = await it.install.database();

  const states = [
    { state: 'prepare', token: it.tokens.second, known: true },
    { state: 'read', token: it.tokens.reader, known: true },
    { state: 'switched off', token: offToken, known: false },
    { state: 'not known', token: stale, known: false },
  ];
  // Calls of every level, the person's own that need no sign-in among them,
  // and names that are no operation.
  const calls: [string, Record<string, unknown>][] = [
    ['sign_in', { password: madeUp('password') }],
    ['password_set', { code: freshCode, password: madeUp('new-password') }],
    ['account_connect_finish', { state: madeUp('state'), code: madeUp('code') }],
    ['whoami', {}],
    ['brief_list', {}],
    ['sort_status', {}],
    ['held_release', { message: 'no-such-message' }],
    ['matter_edit', { matter: 'm1', version: 1, title: 'x' }],
    ['agent_create', { name: 'never-made', level: 'read' }],
    ['settings_set', { mail_check_minutes: 30 }],
    ['no_such_operation', {}],
    ['../mcp', {}],
  ];
  const table: string[] = [];
  for (const { state, token, known } of states) {
    const home = await homeHolding([{ name: 'agent', install: it.install.origin, token }]);
    const bridge = await startBridge(home);
    try {
      for (const [operation, input] of calls) {
        // A token the install does not know: what the bridge does changes nothing at all.
        const before = state === 'not known' ? await wholeDatabase(database) : '';
        const through = await bridge.call(operation, input);
        if (state === 'not known') {
          assert.equal(await wholeDatabase(database), before, `${operation} with a token the install does not know changed the install`);
          assert.deepEqual(through, NOT_AN_AGENT, operation);
        }
        const direct = await directAnswer(token, known, operation, input);
        assert.deepEqual(through, direct, `${state}: ${operation}`);
        table.push(`${state} | ${operation} | ${through.result}`);
      }
    } finally {
      await bridge.close();
    }
  }
  process.stdout.write(`# parity\n${table.map((line) => `# ${line}`).join('\n')}\n`);
});
