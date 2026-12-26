// The ordinary command line, called as a named agent the bridge keeps. It is
// the same kept identity, the same operations and the same Host authorization
// as the bridge, and the person's own session is never read or sent.
import assert from 'node:assert/strict';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/client/stdio';
import type { ActivityEntry } from '../../../contracts/activity.ts';
import type { Agent } from '../../../contracts/agent.ts';
import type { HistoryLine, Matter } from '../../../contracts/matter.ts';
import type { Answer } from '../../../contracts/operation.ts';
import { isAnswer } from '../../../contracts/operation.ts';
import { loadMadeUpBrief } from '../../brief/test/helpers/made-up.ts';
import { THIS_PC } from '../../host/src/addresses.ts';
import { madeUp, newFolder, REPOSITORY, sendHere, startInstall } from '../../host/test/helpers/local-install.ts';
import type { Install } from '../../host/test/helpers/local-install.ts';
import { agentConnection, commandLine, post, screen } from '../../host/test/helpers/ways.ts';
import type { Screen } from '../../host/test/helpers/ways.ts';
import { BRIDGE_FILE } from '../src/bridge.ts';
import { BRIDGE_COMMAND, run } from '../src/diligent.ts';

const BIN = path.join(REPOSITORY, 'modules/cli/src/bin.ts');

let install: Install;
let person: Screen;
const password = madeUp('password');
// One known text, brought in by a made-up capture device, for the read both
// entry points compare.
const knownText = 'A known synthetic text for the named read.';

type Sent = { url: string; headers: Record<string, string>; redirect: RequestInit['redirect']; body: string };

type Watched = {
  asked: string[];
  said: string[];
  printed: string[];
  sent: Sent[];
  run(args: string[], secrets?: string[]): Promise<number>;
};

// The command line with what it asks, says, prints and sends kept for the
// test. `refuse` makes any send a failure, so a test can show nothing was
// sent. Every request it does send goes through sendHere, so it reaches only
// this PC.
function watched(home: string, refuse = false): Watched {
  const asked: string[] = [];
  const said: string[] = [];
  const printed: string[] = [];
  const sent: Sent[] = [];
  return {
    asked,
    said,
    printed,
    sent,
    run(args, secrets = []) {
      const waiting = [...secrets];
      return run({
        args,
        home,
        ask: async (question) => {
          asked.push(question);
          return waiting.shift() ?? '';
        },
        print: (text) => void printed.push(text),
        say: (text) => void said.push(text),
        fetch: (async (url: string, init: RequestInit) => {
          if (refuse) {
            throw new Error('nothing should be sent');
          }
          sent.push({ url, headers: { ...(init.headers as Record<string, string>) }, redirect: init.redirect, body: String(init.body ?? '') });
          if (!THIS_PC.includes(new URL(url).hostname)) {
            throw new Error('A test sends nothing beyond this PC.');
          }
          return sendHere(url, init);
        }) as typeof fetch,
      });
    },
  };
}

type KeptFile = { agents: { name: string; install: string; token: string }[] };

async function keptAgents(home: string): Promise<KeptFile> {
  return JSON.parse(await readFile(path.join(home, BRIDGE_FILE), 'utf8')) as KeptFile;
}

// Keeps an agent's token for the bridge, as the person does with
// `diligent --install <address> mcp --token`.
async function keepAgent(origin: string, home: string, token: string): Promise<void> {
  const terminal = watched(home);
  assert.equal(await terminal.run(['--install', origin, 'mcp', '--token'], [token]), 0, terminal.said.join(' '));
}

// Makes one agent the normal way, on the screen, and gives back its token.
// An Act agent is made at Prepare and then raised, which replaces its token.
async function makeAgent(name: string, level: 'read' | 'prepare' | 'act'): Promise<{ id: string; token: string }> {
  const created = await person.call('agent_create', { name, level: level === 'act' ? 'prepare' : level });
  assert.equal(created.result, 'created');
  const { id } = created.agent as Agent;
  if (level !== 'act') {
    return { id, token: String(created.token) };
  }
  const granted = await person.call('agent_set', { agent: id, level: 'act' });
  assert.equal(granted.result, 'act_granted');
  return { id, token: String(granted.token) };
}

type Bridge = { call(operation: string, input?: Record<string, unknown>): Promise<Answer>; close(): Promise<void> };

// The bridge as an agent's own client starts it, with the bridge's folder in
// DILIGENT_HOME.
async function startBridge(home: string, agent?: string): Promise<Bridge> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [BIN, BRIDGE_COMMAND, ...(agent === undefined ? [] : ['--agent', agent])],
    env: { ...getDefaultEnvironment(), DILIGENT_HOME: home },
    stderr: 'pipe',
  });
  const client = new Client({ name: 'test-agent', version: '1' });
  await client.connect(transport);
  return {
    async call(operation, input = {}) {
      const result = await client.callTool({ name: operation, arguments: input });
      assert.ok(isAnswer(result.structuredContent), `Not an answer: ${JSON.stringify(result)}`);
      return result.structuredContent;
    },
    close: () => client.close(),
  };
}

type Heard = { path: string; authorization: string | undefined; cookie: string | undefined; body: string };

// A made-up server on this PC's own address, for a test to see exactly what
// the command line sends somewhere. It is closed when the test ends.
async function listener(reply: (heard: Heard) => { status: number; headers?: Record<string, string>; body?: string }): Promise<{ origin: string; heard: Heard[]; close(): Promise<void> }> {
  const heard: Heard[] = [];
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => (body += String(chunk)));
    request.on('end', () => {
      const one = { path: request.url ?? '', authorization: request.headers.authorization, cookie: request.headers.cookie, body };
      heard.push(one);
      const { status, headers, body: text } = reply(one);
      response.writeHead(status, { 'content-type': 'application/json', ...headers });
      response.end(text ?? '');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('The made-up server has no port.');
  }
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

before(async () => {
  install = await startInstall();
  person = screen(install);
  assert.equal((await person.call('password_set', { code: install.setupCode, password })).result, 'set');
  // One made-up text, brought in by a made-up capture device on this PC.
  const pair = await person.call('capture_pair_start', { name: 'Fixture named phone', kind: 'phone' });
  const finished = (await post(install, 'capture_pair_finish', { code: pair.code })).answer;
  assert.equal(finished.result, 'paired');
  const added = await post(install, 'text_add', {
    line: pair.line, via: 'sms', provider_id: 'fixture-named-read', direction: 'in', with: 'Juniper Workshop',
    happened_at: new Date().toISOString(), words: knownText, attachments: 0, request_id: crypto.randomUUID(),
  }, { authorization: `Bearer ${String(finished.token)}` });
  assert.equal(added.answer.result, 'added');
});

after(async () => {
  await install?.close();
});

test('a named agent reads and acts through the ordinary command line exactly as through the bridge', async (t) => {
  const name = 'Fictional named caller';
  const agent = await makeAgent(name, 'act');
  const home = newFolder('named-home');
  await keepAgent(install.origin, home, agent.token);
  // The person's session sits in the same folder, and is never touched.
  const session = `dls_${'N'.repeat(43)}`;
  await writeFile(path.join(home, 'session.json'), JSON.stringify({ install: install.origin, session }));
  const sessionBefore = await readFile(path.join(home, 'session.json'), 'utf8');

  const { matters } = await loadMadeUpBrief(await install.database(), 'you');
  const matter = matters.registration!;
  const detail = await person.call('matter_get', { matter });
  const version = (detail.matter as Matter).version;

  const terminal = watched(home);
  const bridge = await startBridge(home, name);
  t.after(() => bridge.close());

  const named = async (operation: string, input: Record<string, unknown> = {}): Promise<Answer> => {
    const before = terminal.printed.length;
    const code = await terminal.run(['--agent', name, operation, ...Object.entries(input).flatMap(([field, value]) => [`--${field}`, String(value)])]);
    assert.equal(code, 0, terminal.said.join(' '));
    const answer: unknown = JSON.parse(terminal.printed[before]!);
    assert.ok(isAnswer(answer));
    return answer;
  };

  // The same identity, and the same read and text read, through both ways.
  for (const [operation, input] of [['whoami', {}], ['matter_get', { matter }], ['text_threads', {}]] as const) {
    assert.deepEqual(await named(operation, input), await bridge.call(operation, input), operation);
  }
  const who = await named('whoami');
  assert.deepEqual({ id: (who.agent as Agent).id, name: (who.agent as Agent).name }, { id: agent.id, name });
  // The text read carries the known text itself, not just an empty page.
  assert.equal(JSON.stringify(await named('text_threads')).includes(knownText), true);

  // One permitted Act operation, with the same request ID through both. The
  // second call is the kept answer, not a second change.
  const done = { matter, version, request_id: madeUp('done') };
  const receipt = await named('matter_done', done);
  assert.equal(receipt.result, 'changed');
  assert.equal(receipt.done_version, version + 1);
  assert.deepEqual(await bridge.call('matter_done', done), receipt);

  const changed = await person.call('matter_get', { matter });
  assert.equal((changed.matter as Matter).state, 'done');
  assert.equal((changed.history as HistoryLine[]).length, (detail.history as HistoryLine[]).length + 1);
  assert.equal((changed.history as HistoryLine[])[0]!.who, `agent:${agent.id}`);
  const activity = (await person.call('activity_list', { limit: 100 })).entries as ActivityEntry[];
  assert.deepEqual(
    activity.filter((entry) => entry.who === `agent:${agent.id}` && entry.operation === 'matter_done').map(({ result, on }) => ({ result, on })),
    [{ result: 'changed', on: `matter:${matter}` }],
  );

  // Every request carried the agent's token and never the person's session,
  // and a redirect was an error.
  assert.ok(terminal.sent.length > 0);
  for (const request of terminal.sent) {
    assert.equal(request.headers.authorization, `Bearer ${agent.token}`);
    assert.equal('cookie' in request.headers, false);
    assert.equal(request.redirect, 'error');
  }
  assert.equal(JSON.stringify(terminal.sent).includes(session), false);
  assert.equal(await readFile(path.join(home, 'session.json'), 'utf8'), sessionBefore);
  assert.equal([...terminal.said, ...terminal.printed].join('\n').includes(agent.token), false);
});

test('a named Act agent with Brief authority dismisses, restores, reopens and edits through the named command line and the bridge', async (t) => {
  const name = 'Fictional Brief agent';
  const agent = await makeAgent(name, 'act');
  const home = newFolder('named-home');
  await keepAgent(install.origin, home, agent.token);
  const { matters } = await loadMadeUpBrief(await install.database(), 'you');
  const matter = matters.registration!;
  const detail = async () => {
    const answer = await person.call('matter_get', { matter });
    assert.equal(answer.result, 'matter');
    return { matter: answer.matter as Matter, history: answer.history as HistoryLine[] };
  };

  // The owner gives this one agent Brief authority, on the revision it has: none.
  const given = await person.call('brief_authority_set', { agent: agent.id, allowed: true, revision: 0, request_id: madeUp('authority') });
  assert.equal(given.result, 'saved');
  assert.equal((given.authority as { revision: number }).revision, 1);

  const terminal = watched(home);
  const bridge = await startBridge(home, name);
  t.after(() => bridge.close());
  const direct = await agentConnection(install, agent.token);
  t.after(() => direct.close());
  const named = async (operation: string, input: Record<string, unknown> = {}): Promise<Answer> => {
    const before = terminal.printed.length;
    const code = await terminal.run(['--agent', name, operation, ...Object.entries(input).flatMap(([field, value]) => [`--${field}`, String(value)])]);
    assert.equal(code, 0, terminal.said.join(' '));
    const answer: unknown = JSON.parse(terminal.printed[before]!);
    assert.ok(isAnswer(answer));
    return answer;
  };

  // Dismiss through the ordinary named command line, then the bridge replays it.
  const before = await detail();
  const dismiss = { matter, to: 'dismissed', version: before.matter.version, request_id: madeUp('dismiss') };
  const dismissed = await named('matter_set_state', dismiss);
  assert.equal(dismissed.result, 'changed');
  assert.deepEqual(await bridge.call('matter_set_state', dismiss), dismissed);
  const afterDismiss = await detail();
  assert.equal(afterDismiss.matter.state, 'dismissed');
  assert.deepEqual(afterDismiss.history[0], { at: afterDismiss.history[0]!.at, who: `agent:${agent.id}`, what: 'Dismissed.' });
  assert.equal(afterDismiss.history.length, before.history.length + 1);

  // Restore and reopen are the one ordinary open, through the bridge.
  const reopened = await bridge.call('matter_set_state', { matter, to: 'open', version: afterDismiss.matter.version, request_id: madeUp('reopen') });
  assert.equal(reopened.result, 'changed');
  const afterReopen = await detail();
  assert.equal(afterReopen.matter.state, 'open');
  assert.deepEqual(afterReopen.history[0], { at: afterReopen.history[0]!.at, who: `agent:${agent.id}`, what: 'Reopened.' });

  // Edit covers the owner's five fields, clearing notes and due as the owner may.
  const edit = {
    matter, version: afterReopen.matter.version, title: 'A title the agent set', notes: '', due: '', kind: 'do', lane: 'agent-lane', request_id: madeUp('edit'),
  };
  const edited = await bridge.call('matter_edit', edit);
  assert.equal(edited.result, 'changed');
  // The agent connection itself replays the same kept edit.
  assert.deepEqual(await direct.call('matter_edit', edit), edited);
  const afterEdit = await detail();
  assert.equal(afterEdit.matter.title, 'A title the agent set');
  assert.equal(afterEdit.matter.notes, '');
  assert.equal(afterEdit.matter.due, null);
  assert.equal(afterEdit.matter.kind, 'do');
  assert.equal(afterEdit.matter.lane, 'agent-lane');

  // Waiting, snooze and Done are not the agent's here, the version is required,
  // and a stale one changes nothing.
  for (const to of ['waiting', 'done'] as const) {
    assert.equal((await bridge.call('matter_set_state', { matter, to, version: afterEdit.matter.version, request_id: madeUp(to) })).result, 'not_allowed');
  }
  assert.equal((await bridge.call('matter_set_state', { matter, to: 'dismissed', request_id: madeUp('no-version') })).result, 'invalid_input');
  assert.equal((await bridge.call('matter_edit', { matter, version: afterEdit.matter.version - 1, title: 'Stale', request_id: madeUp('stale') })).result, 'changed_since');
  assert.equal((await bridge.call('matter_set_state', { matter, to: 'dismissed', version: afterEdit.matter.version - 1, request_id: madeUp('stale-state') })).result, 'changed_since');
  assert.deepEqual(await detail(), afterEdit);

  // Another Act agent has no authority of its own.
  const peerName = 'Fictional Brief peer';
  const peer = await makeAgent(peerName, 'act');
  const peerHome = newFolder('named-home');
  await keepAgent(install.origin, peerHome, peer.token);
  const peerBridge = await startBridge(peerHome, peerName);
  t.after(() => peerBridge.close());
  assert.equal((await peerBridge.call('matter_set_state', { matter, to: 'dismissed', version: afterEdit.matter.version, request_id: madeUp('peer') })).result, 'not_allowed');

  // Taken away, the authority stops even a saved request.
  const revoked = await person.call('brief_authority_set', { agent: agent.id, allowed: false, revision: 1, request_id: madeUp('revoke') });
  assert.equal(revoked.result, 'saved');
  assert.equal((await bridge.call('matter_set_state', dismiss)).result, 'not_allowed');
  assert.equal((await direct.call('matter_set_state', dismiss)).result, 'not_allowed');
  assert.equal((await bridge.call('matter_edit', { matter, version: afterEdit.matter.version, title: 'After revocation', request_id: madeUp('after') })).result, 'not_allowed');
  // A stale version is refused too once the authority is gone.
  assert.equal((await bridge.call('matter_edit', { matter, version: afterEdit.matter.version - 1, title: 'Stale after revocation', request_id: madeUp('stale-after') })).result, 'not_allowed');
  assert.equal((await bridge.call('matter_set_state', { matter, to: 'dismissed', version: afterEdit.matter.version - 1, request_id: madeUp('stale-state-after') })).result, 'not_allowed');
  assert.deepEqual(await detail(), afterEdit);

  // Done and its exact Undo stay the Act operations they were, authority or not.
  const done = await named('matter_done', { matter, version: afterEdit.matter.version, request_id: madeUp('done') });
  assert.equal(done.result, 'changed');
  const undo = await named('matter_undo_done', { matter, done_version: done.done_version, request_id: madeUp('undo') });
  assert.equal(undo.result, 'changed');
  const afterUndo = await detail();
  assert.deepEqual(afterUndo.matter, { ...afterEdit.matter, version: afterEdit.matter.version + 2 });
  assert.deepEqual(afterUndo.history[0], { at: afterUndo.history[0]!.at, who: `agent:${agent.id}`, what: 'Undid Done. Reopened.' });
});

test('Read and Prepare agents are refused an Act operation through the named command line', async () => {
  const { matters } = await loadMadeUpBrief(await install.database(), 'you');
  const matter = matters.deposit!;
  const version = ((await person.call('matter_get', { matter })).matter as Matter).version;
  for (const level of ['read', 'prepare'] as const) {
    const name = `Fictional ${level} named caller`;
    const agent = await makeAgent(name, level);
    const home = newFolder('named-home');
    await keepAgent(install.origin, home, agent.token);
    const terminal = watched(home);
    const code = await terminal.run(['--agent', name, 'matter_done', '--matter', matter, '--version', String(version), '--request_id', madeUp('done')]);
    assert.equal(code, 0, terminal.said.join(' '));
    assert.equal((JSON.parse(terminal.printed[0]!) as Answer).result, 'not_allowed', level);
  }
  // Neither refusal changed the matter.
  assert.equal(((await person.call('matter_get', { matter })).matter as Matter).version, version);
});

test("the person's own operations are refused to a named agent, and no file is saved", async () => {
  const name = 'Fictional owner-only caller';
  const agent = await makeAgent(name, 'prepare');
  const home = newFolder('named-home');
  await keepAgent(install.origin, home, agent.token);
  const terminal = watched(home);

  // An operation at the person's level.
  assert.equal(await terminal.run(['--agent', name, 'capture_list']), 0);
  assert.equal((JSON.parse(terminal.printed.at(-1)!) as Answer).result, 'not_allowed');

  // A file is the person's: it is never handed to a named agent or saved.
  const saveTo = path.join(home, 'never.pdf');
  assert.equal(await terminal.run(['--agent', name, 'attachment_get', '--account', 'a1', '--message', 'm1', '--part', '1', '--save', saveTo]), 1);
  assert.match(terminal.said.at(-1)!, /named agent does not save/);
  await assert.rejects(stat(saveTo));

  // An operation that needs no sign-in asks a named agent for no secret.
  const asked = terminal.asked.length;
  assert.equal(await terminal.run(['--agent', name, 'sign_in']), 0);
  assert.equal((JSON.parse(terminal.printed.at(-1)!) as Answer).result, 'not_allowed');
  assert.equal(terminal.asked.length, asked);
});

test("a named command never falls back to the person's session, and a missing, unreadable, rotated or switched-off credential is refused", async () => {
  const name = 'Fictional fallback caller';
  const agent = await makeAgent(name, 'prepare');
  const home = newFolder('named-home');
  await keepAgent(install.origin, home, agent.token);
  const session = `dls_${'F'.repeat(43)}`;
  await writeFile(path.join(home, 'session.json'), JSON.stringify({ install: install.origin, session }));

  // A name the bridge does not keep: refused, and nothing is sent.
  const missing = watched(home, true);
  assert.equal(await missing.run(['--agent', 'no such agent', 'whoami']), 1);
  assert.deepEqual(missing.sent, []);
  assert.match(missing.said.at(-1)!, /keeps no agent of that name/);
  // With no value: refused, and it prints nothing back.
  assert.equal(await missing.run(['whoami', '--agent']), 1);
  assert.match(missing.said.at(-1)!, /needs the name of an agent/);

  // A file that cannot be read is never taken for an empty one.
  const broken = newFolder('named-home');
  await writeFile(path.join(broken, 'session.json'), JSON.stringify({ install: install.origin, session }));
  await writeFile(path.join(broken, BRIDGE_FILE), '{ not json');
  const unreadable = watched(broken, true);
  assert.equal(await unreadable.run(['--agent', name, 'whoami']), 1);
  assert.deepEqual(unreadable.sent, []);
  assert.match(unreadable.said.at(-1)!, /could not be read/);

  // A rotated token is no sign-in any more. Raising the agent to Act replaces
  // its token; the kept one is then unknown to the install.
  const rotatedName = 'Fictional rotated caller';
  const rotatedAgent = await makeAgent(rotatedName, 'prepare');
  const rotatedHome = newFolder('named-home');
  await keepAgent(install.origin, rotatedHome, rotatedAgent.token);
  const grant = await person.call('agent_set', { agent: rotatedAgent.id, level: 'act' });
  assert.equal(grant.result, 'act_granted');
  const stale = watched(rotatedHome);
  assert.equal(await stale.run(['--agent', rotatedName, 'whoami']), 0);
  assert.equal((JSON.parse(stale.printed[0]!) as Answer).result, 'not_signed_in');
  // It was sent with the kept token, and no cookie from any session.
  assert.equal(stale.sent[0]!.headers.authorization, `Bearer ${rotatedAgent.token}`);
  assert.equal('cookie' in stale.sent[0]!.headers, false);
  // An operation that needs no sign-in is not run for a token the install
  // does not know: the agent is checked first, as the bridge checks it.
  assert.equal(await stale.run(['--agent', rotatedName, 'sign_in']), 0);
  assert.equal((JSON.parse(stale.printed.at(-1)!) as Answer).result, 'not_signed_in');
  // Kept again with the token the install knows, it works.
  await keepAgent(install.origin, rotatedHome, String(grant.token));
  const fresh = watched(rotatedHome);
  assert.equal(await fresh.run(['--agent', rotatedName, 'whoami']), 0);
  assert.equal((JSON.parse(fresh.printed[0]!) as Answer).result, 'agent');

  // Switched off: the install's own refusal, and the token stays kept.
  const offName = 'Fictional switched-off caller';
  const offAgent = await makeAgent(offName, 'prepare');
  const offHome = newFolder('named-home');
  await keepAgent(install.origin, offHome, offAgent.token);
  assert.equal((await person.call('agent_set', { agent: offAgent.id, on: false })).result, 'changed');
  const off = watched(offHome);
  assert.equal(await off.run(['--agent', offName, 'whoami']), 0);
  assert.equal((JSON.parse(off.printed[0]!) as Answer).result, 'switched_off');
  assert.deepEqual((await keptAgents(offHome)).agents.map((one) => one.name), [offName]);
  assert.equal((await person.call('agent_set', { agent: offAgent.id, on: true })).result, 'changed');
});

test('a named agent sends its token only to the install it was kept with, and one name means one agent', async () => {
  const name = 'Fictional bound caller';
  const agent = await makeAgent(name, 'prepare');
  const home = newFolder('named-home');
  await keepAgent(install.origin, home, agent.token);

  // Another address, even one that answers, is not where the token goes.
  const elsewhere = await listener(() => ({ status: 200, body: JSON.stringify({ result: 'you', description: 'A made-up answer.' }) }));
  try {
    const mismatch = watched(home);
    assert.equal(await mismatch.run(['--install', elsewhere.origin, '--agent', name, 'whoami']), 1);
    assert.deepEqual(mismatch.sent, []);
    assert.deepEqual(elsewhere.heard, []);
    // The address it was kept with is accepted, and the call goes there.
    const same = watched(home);
    assert.equal(await same.run(['--install', install.origin, '--agent', name, 'whoami']), 0);
    assert.deepEqual(same.sent.map((one) => one.url), [`${install.origin}/api/whoami`]);

    // The person's remembered address decides nothing: the kept one does.
    await writeFile(path.join(home, 'session.json'), JSON.stringify({ install: elsewhere.origin, session: `dls_${'B'.repeat(43)}` }));
    const bound = watched(home);
    assert.equal(await bound.run(['--agent', name, 'whoami']), 0);
    assert.deepEqual(bound.sent.map((one) => one.url), [`${install.origin}/api/whoami`]);
    assert.equal('cookie' in bound.sent[0]!.headers, false);
    assert.deepEqual(elsewhere.heard, []);
  } finally {
    await elsewhere.close();
  }

  // A kept address the command line would not send a token to is refused before sending.
  const edited = newFolder('named-home');
  await writeFile(path.join(edited, BRIDGE_FILE), JSON.stringify({ agents: [{ name, install: 'http://diligent.example', token: agent.token }] }));
  const far = watched(edited);
  assert.equal(await far.run(['--agent', name, 'whoami']), 1);
  assert.deepEqual(far.sent, []);
  assert.match(far.said.at(-1)!, /not one the command line sends a token to/);

  // Two agents of one name: refused rather than choosing one of them.
  const twice = newFolder('named-home');
  await writeFile(path.join(twice, BRIDGE_FILE), JSON.stringify({ agents: [{ name, install: install.origin, token: agent.token }, { name, install: install.origin, token: agent.token }] }));
  const ambiguous = watched(twice);
  assert.equal(await ambiguous.run(['--agent', name, 'whoami']), 1);
  assert.deepEqual(ambiguous.sent, []);
  assert.match(ambiguous.said.at(-1)!, /more than one agent of that name/);
});

test('a named call follows no redirect, and no token reaches its output', async () => {
  const token = `dla_${'S'.repeat(43)}`;

  // A redirect is an error, never followed, so the token goes nowhere else.
  const elsewhere = await listener(() => ({ status: 200, body: JSON.stringify({ result: 'agent', description: 'x', agent: { id: 'a1', name: 'made-up', level: 'read' } }) }));
  const redirecting = await listener(() => ({ status: 307, headers: { location: `${elsewhere.origin}/api/whoami` } }));
  try {
    const home = newFolder('named-home');
    await writeFile(path.join(home, BRIDGE_FILE), JSON.stringify({ agents: [{ name: 'redirected', install: redirecting.origin, token }] }));
    const redirect = watched(home);
    assert.equal(await redirect.run(['--agent', 'redirected', 'whoami']), 1);
    assert.deepEqual(redirect.sent.map((one) => one.redirect), ['error']);
    assert.equal(redirecting.heard.length, 1);
    assert.deepEqual(elsewhere.heard, []);
    assert.equal([...redirect.said, ...redirect.printed].join('\n').includes(token), false);
  } finally {
    await redirecting.close();
    await elsewhere.close();
  }

  // An answer that repeats the token is no answer the command line can use.
  const echoing = await listener(() => ({ status: 200, body: JSON.stringify({ result: 'agent', description: `The caller holds ${token}.`, agent: { id: 'a1', name: 'made-up', level: 'read' } }) }));
  try {
    const home = newFolder('named-home');
    await writeFile(path.join(home, BRIDGE_FILE), JSON.stringify({ agents: [{ name: 'echoing', install: echoing.origin, token }] }));
    const echo = watched(home);
    assert.equal(await echo.run(['--agent', 'echoing', 'whoami']), 1);
    assert.equal([...echo.said, ...echo.printed].join('\n').includes(token), false);
  } finally {
    await echoing.close();
  }

  // A credential typed where a name goes is never said back.
  const fresh = watched(newFolder('named-home'), true);
  assert.equal(await fresh.run(['--agent', token, 'whoami']), 1);
  assert.equal(fresh.said.join('\n').includes(token), false);
});

test('the existing forms are kept: --agent is still agent_set\'s own input', async () => {
  const name = 'Fictional compatibility caller';
  const agent = await makeAgent(name, 'read');
  const terminal = commandLine(install);
  assert.equal((await terminal.call('sign_in', { password })).result, 'signed_in');
  assert.equal(await terminal.run(['agent_set', '--agent', agent.id, '--on', 'false']), 0, terminal.said.join(' '));
  assert.equal((JSON.parse(terminal.printed.at(-1)!) as Answer).result, 'changed');
});

test('a command with an agent operand honors the explicit caller and never uses the owner session', async () => {
  const name = 'Fictional explicit reader';
  const caller = await makeAgent(name, 'prepare');
  const target = await makeAgent('Fictional managed agent', 'read');
  const home = newFolder('named-home');
  await keepAgent(install.origin, home, caller.token);
  const terminal = watched(home);
  assert.equal(await terminal.run(['--install', install.origin, 'sign_in'], [password]), 0);
  assert.equal((JSON.parse(terminal.printed.at(-1)!) as Answer).result, 'signed_in');
  const sessionFile = path.join(home, 'session.json');
  const session = await readFile(sessionFile, 'utf8');
  const start = terminal.sent.length;

  const commands = [
    ['agent_set', '--agent', target.id, '--on', 'false'],
    ['attachment_allow', '--agent', target.id, '--account', 'fictional', '--message', 'fictional', '--part', '1'],
  ];
  for (const command of commands) {
    assert.equal(await terminal.run(['--agent', name, ...command]), 0, terminal.said.join(' '));
    assert.equal((JSON.parse(terminal.printed.at(-1)!) as Answer).result, 'not_allowed');
    const sent = terminal.sent.at(-1)!;
    assert.equal(sent.headers.authorization, `Bearer ${caller.token}`);
    assert.equal(sent.headers.cookie, undefined);
  }
  assert.equal(terminal.sent.length, start + commands.length);
  assert.equal(await readFile(sessionFile, 'utf8'), session);
  const listed = await person.call('agent_list');
  assert.equal((listed.agents as Agent[]).find(({ id }) => id === target.id)?.on, true);
});


test('the owner CLI uses one view proof for its fixed cookie and a late sign-out preserves the newer session', async () => {
  const home = newFolder('owner-view');
  const terminal = watched(home);
  const header = 'x-diligent-view-session';
  assert.equal(await terminal.run(['--install', install.origin, 'sign_in'], [password]), 0);
  assert.equal(await terminal.run(['text_send_status', '--intent', 'fictional-intent']), 0);
  const [bootstrap, status] = terminal.sent.slice(-2);
  assert.ok(bootstrap!.url.endsWith('/whoami'));
  assert.ok(status!.url.endsWith('/text_send_status'));
  assert.ok(status!.headers[header]);
  assert.equal(bootstrap!.headers.cookie, status!.headers.cookie);
  const file = path.join(home, 'session.json');
  let newer: string | undefined;
  const printed: string[] = [];
  assert.equal(await run({
    args: ['sign_out'], home, ask: async () => '', print: (line) => void printed.push(line), say: (line) => assert.fail(line),
    fetch: (async (url: string, init: RequestInit) => {
      assert.ok(url.endsWith('/sign_out'));
      assert.deepEqual(new Headers(init.headers).get(header), status!.headers[header]);
      const result = await sendHere(url, init);
      assert.deepEqual(result.headers.getSetCookie(), []);
      assert.equal(await terminal.run(['sign_in'], [password]), 0);
      newer = await readFile(file, 'utf8');
      return result;
    }) as typeof fetch,
  }), 0);
  assert.equal(JSON.parse(printed[0]!).result, 'signed_out');
  assert.ok(newer);
  assert.equal(await readFile(file, 'utf8'), newer);
  assert.equal(await terminal.run(['whoami']), 0);
  assert.equal(JSON.parse(terminal.printed.at(-1)!).result, 'you');
});
