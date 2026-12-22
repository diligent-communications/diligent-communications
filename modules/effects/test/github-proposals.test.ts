import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/client/stdio';
import type { ActivityEntry } from '../../../contracts/activity.ts';
import type { Agent } from '../../../contracts/agent.ts';
import type { Matter } from '../../../contracts/matter.ts';
import { isAnswer } from '../../../contracts/operation.ts';
import type { Answer } from '../../../contracts/operation.ts';
import type { Caller } from '../../../contracts/who.ts';
import { briefMatterEnds, briefTables, briefWork, newMatterWrites } from '../../brief/src/brief.ts';
import { briefOperations } from '../../brief/src/operations.ts';
import { loadMadeUpBrief } from '../../brief/test/helpers/made-up.ts';
import { BRIDGE_COMMAND, run as runCli } from '../../cli/src/diligent.ts';
import { githubIssues } from '../../connections/src/github.ts';
import { PART_TABLES } from '../../host/src/parts.ts';
import { THIS_PC } from '../../host/src/addresses.ts';
import fake, { fictionalGitHubBindings } from '../../host/test/helpers/github-entry.ts';
import { madeUp, madeUpKey, newFolder, REPOSITORY, sendHere, startInstall, startInstallOnDisk } from '../../host/test/helpers/local-install.ts';
import type { Database } from '../../host/test/helpers/local-install.ts';
import { agentConnection, screen } from '../../host/test/helpers/ways.ts';
import { linksTables } from '../../links/src/links.ts';
import { openDoor, operationsTables } from '../../operations/src/door.ts';
import { findOperation } from '../../operations/src/list.ts';
import { storeTables } from '../../store/src/activity.ts';
import { openStore } from '../../store/src/store.ts';
import { effectsTables } from '../src/fence.ts';
import { githubIssueOperations, githubIssueProposalRefusalStep, githubIssueProposalStep, githubIssueWork } from '../src/github-issues.ts';

const BIN = path.join(REPOSITORY, 'modules/cli/src/bin.ts');
const GITHUB_ENTRY = 'modules/host/test/helpers/github-entry.ts';
const RESTART_ENTRY = 'modules/app/test/helpers/northbank-github-sync-entry.ts';
const PROVIDER_PATH = '/__test/github';
const REPO = fictionalGitHubBindings.GITHUB_ISSUE_REPOSITORY;
const REPO_ID = Number(fictionalGitHubBindings.GITHUB_ISSUE_REPOSITORY_ID);

type Observed = { created: number; requests: { operation: string; variables: unknown }[] };

function cliFor(home: string) {
  return {
    async call(args: string[], secrets: string[] = []): Promise<Answer> {
      const printed: string[] = [];
      const said: string[] = [];
      const waiting = [...secrets];
      const code = await runCli({
        args,
        home,
        ask: async () => waiting.shift() ?? '',
        print: (text) => void printed.push(text),
        say: (text) => void said.push(text),
        fetch: (async (url: string, init: RequestInit) => {
          if (!THIS_PC.includes(new URL(url).hostname)) throw new Error('A test sends nothing beyond this PC.');
          return sendHere(url, init);
        }) as typeof fetch,
      });
      assert.equal(code, 0, said.join(' '));
      const answer: unknown = JSON.parse(printed.at(-1)!);
      assert.ok(isAnswer(answer), `Not an answer: ${printed.at(-1)}`);
      return answer;
    },
    async keep(origin: string, token: string): Promise<void> {
      const said: string[] = [];
      const code = await runCli({
        args: ['--install', origin, 'mcp', '--token'],
        home,
        ask: async () => token,
        print: () => {},
        say: (text) => void said.push(text),
        fetch: sendHere,
      });
      assert.equal(code, 0, said.join(' '));
    },
    async forget(name: string): Promise<void> {
      const said: string[] = [];
      const code = await runCli({
        args: ['mcp', '--forget', name],
        home,
        ask: async () => '',
        print: () => {},
        say: (text) => void said.push(text),
        fetch: sendHere,
      });
      assert.equal(code, 0, said.join(' '));
    },
  };
}

function namedArgs(agent: string, operation: string, input: Record<string, unknown> = {}): string[] {
  return ['--agent', agent, operation, ...Object.entries(input).flatMap(([k, v]) => [`--${k}`, String(v)])];
}

async function startBridge(home: string, agent?: string) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [BIN, BRIDGE_COMMAND, ...(agent === undefined ? [] : ['--agent', agent])],
    env: { ...getDefaultEnvironment(), DILIGENT_HOME: home },
    stderr: 'pipe',
  });
  const client = new Client({ name: 'test-proposal-agent', version: '1' });
  await client.connect(transport);
  return {
    async call(operation: string, input: Record<string, unknown> = {}): Promise<Answer> {
      const args = findOperation(operation)?.request_id === true && input.request_id === undefined
        ? { ...input, request_id: crypto.randomUUID() }
        : input;
      const result = await client.callTool({ name: operation, arguments: args });
      assert.ok(isAnswer(result.structuredContent), `Not an answer: ${JSON.stringify(result)}`);
      return result.structuredContent;
    },
    close: () => client.close(),
  };
}

async function makeAgent(owner: ReturnType<typeof screen>, name: string, level: 'read' | 'prepare' | 'act') {
  const created = await owner.call('agent_create', { name, level: level === 'act' ? 'prepare' : level });
  assert.equal(created.result, 'created');
  const { id } = created.agent as Agent;
  if (level !== 'act') return { id, name, who: `agent:${id}`, token: String(created.token) };
  const granted = await owner.call('agent_set', { agent: id, level: 'act' });
  assert.equal(granted.result, 'act_granted');
  return { id, name, who: `agent:${id}`, token: String(granted.token) };
}

function databaseFor(sqlite: DatabaseSync): D1Database {
  function prepare(sql: string, values: (number | string | null)[] = []) {
    return {
      bind: (...bound: typeof values) => prepare(sql, bound),
      all: () => ({ results: sqlite.prepare(sql).all(...values) }),
    };
  }
  return {
    prepare,
    batch(statements: ReturnType<typeof prepare>[]) {
      sqlite.exec('BEGIN');
      try {
        const results = statements.map((statement) => statement.all());
        sqlite.exec('COMMIT');
        return results;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
  } as unknown as D1Database;
}

test('named CLI and MCP proposal lifecycle, exact owner approval, stale refusal, denials and privacy', async (t) => {
  const install = await startInstall({ testEntry: GITHUB_ENTRY, vars: fictionalGitHubBindings });
  t.after(() => install.close());
  const owner = screen(install);
  assert.equal((await owner.call('password_set', { code: install.setupCode, password: madeUp('owner') })).result, 'set');
  const { matters } = await loadMadeUpBrief(await install.database(), 'you');
  const matter = matters.lumber!;
  const secondMatter = matters.water!;
  const thirdMatter = matters.deposit!;

  const privateNote = 'PRIVATE-NOTE-ORCHARD-904 do not share outside Comms';
  const originalSnippet = 'cedar decking delivered Tuesday';
  const noteEditId = madeUp('note-edit');
  const beforeDetail = (await owner.call('matter_get', { matter })).matter as Matter;
  assert.equal((await owner.call('matter_edit', {
    matter, version: beforeDetail.version, notes: privateNote, request_id: noteEditId,
  })).result, 'changed');
  const db = await install.database();
  const baselineMatter = await owner.call('matter_get', { matter });
  assert.ok(JSON.stringify(baselineMatter).includes(originalSnippet));

  const business = await makeAgent(owner, 'Business agent', 'act');
  const peer = await makeAgent(owner, 'Peer act agent', 'act');
  const reader = await makeAgent(owner, 'Read agent', 'read');
  const preparer = await makeAgent(owner, 'Prepare agent', 'prepare');

  const home = newFolder('proposal-cli-home');
  const cli = cliFor(home);
  await cli.keep(install.origin, business.token);
  await cli.keep(install.origin, reader.token);
  await cli.keep(install.origin, peer.token);
  const bridge = await startBridge(home, business.name);
  const directMcp = await agentConnection(install, business.token);
  const peerMcp = await agentConnection(install, peer.token);
  const readerMcp = await agentConnection(install, reader.token);
  const preparerMcp = await agentConnection(install, preparer.token);
  t.after(() => bridge.close());
  t.after(() => directMcp.close());
  t.after(() => peerMcp.close());
  t.after(() => readerMcp.close());
  t.after(() => preparerMcp.close());

  const observed = async () => (await install.fetch(PROVIDER_PATH)).json() as Promise<Observed>;
  const anonymous = screen(install);

  // Anonymous, Read and Prepare agents are denied proposal operations with zero provider calls.
  const draftInput = {
    matter,
    title: 'Confirm lumber invoice 2093 schedule',
    body: 'Follow up on delivery timing and confirm invoice variance.',
    request_id: madeUp('propose-req'),
  };
  assert.equal((await anonymous.call('github_issue_propose', draftInput)).result, 'not_signed_in');
  assert.equal((await anonymous.call('github_issue_proposal_list')).result, 'not_signed_in');
  for (const denied of [readerMcp, preparerMcp]) {
    assert.equal((await denied.call('github_issue_propose', draftInput)).result, 'not_allowed');
    assert.equal((await denied.call('github_issue_proposal_list')).result, 'not_allowed');
    assert.equal((await denied.call('github_issue_proposal_get', { proposal: '0'.repeat(32) })).result, 'not_allowed');
    assert.equal((await denied.call('github_issue_proposal_edit', { proposal: '0'.repeat(32), version: 1, title: 'x' })).result, 'not_allowed');
    assert.equal((await denied.call('github_issue_proposal_dismiss', { proposal: '0'.repeat(32) })).result, 'not_allowed');
    assert.equal((await denied.call('github_issue_proposal_approve', {
      proposal: '0'.repeat(32), version: 1, repository: REPO, repository_id: REPO_ID, confirm: true,
    })).result, 'not_allowed');
  }
  assert.equal((await cli.call(namedArgs(reader.name, 'github_issue_propose', draftInput))).result, 'not_allowed');
  assert.deepEqual(await observed(), { created: 0, requests: [] });

  // Business agent proposes through normal named CLI; MCP bridge replays the exact kept receipt.
  const proposed = await cli.call(namedArgs(business.name, 'github_issue_propose', draftInput));
  assert.equal(proposed.result, 'proposed');
  assert.equal(proposed.matter, matter);
  assert.equal(proposed.repository, REPO);
  assert.equal(proposed.repository_id, REPO_ID);
  assert.equal(proposed.version, 1);
  const proposal = String(proposed.proposal);
  assert.match(proposal, /^[0-9a-f]{32}$/);
  assert.deepEqual(await bridge.call('github_issue_propose', draftInput), proposed);
  assert.deepEqual(await directMcp.call('github_issue_propose', draftInput), proposed);
  assert.deepEqual(await observed(), { created: 0, requests: [] });

  // Named CLI and MCP read the same private proposal identically without calling GitHub.
  const cliList = await cli.call(namedArgs(business.name, 'github_issue_proposal_list', { matter }));
  assert.deepEqual(cliList, await bridge.call('github_issue_proposal_list', { matter }));
  assert.deepEqual(cliList.proposals, [proposal]);
  assert.deepEqual(cliList.waiting, [{
    proposal, matter, repository: REPO, repository_id: REPO_ID, version: 1, state: 'pending', by: business.who,
  }]);
  const cliGet = await cli.call(namedArgs(business.name, 'github_issue_proposal_get', { proposal }));
  assert.deepEqual(cliGet, await directMcp.call('github_issue_proposal_get', { proposal }));
  assert.equal(cliGet.result, 'proposal');
  assert.equal(cliGet.title, draftInput.title);
  assert.equal(cliGet.body, draftInput.body);
  assert.equal(cliGet.by, business.who);
  assert.equal(cliGet.state, 'pending');
  assert.equal(cliGet.configured, true);
  assert.equal(cliGet.can_create, true);
  assert.equal(cliGet.destination_current, true);
  assert.deepEqual(await observed(), { created: 0, requests: [] });

  // Proposal access is scoped strictly to the owner and proposing named agent.
  assert.deepEqual((await peerMcp.call('github_issue_proposal_list')).proposals, []);
  assert.deepEqual((await cli.call(namedArgs(peer.name, 'github_issue_proposal_list'))).proposals, []);
  assert.equal((await peerMcp.call('github_issue_proposal_get', { proposal })).result, 'not_allowed');
  assert.equal((await cli.call(namedArgs(peer.name, 'github_issue_proposal_get', { proposal }))).result, 'not_allowed');
  assert.equal((await peerMcp.call('github_issue_proposal_edit', { proposal, version: 1, title: 'Unauthorized peer edit' })).result, 'not_allowed');
  const duplicateByPeer = await peerMcp.call('github_issue_propose', { matter, title: 'Competing draft', body: 'Should not replace' });
  assert.equal(duplicateByPeer.result, 'already_proposed');
  assert.equal('proposal' in duplicateByPeer, false);

  // Agents can never publish or dismiss proposals through CLI or MCP.
  const agentApprove = { proposal, version: 1, repository: REPO, repository_id: REPO_ID, confirm: true };
  assert.equal((await cli.call(namedArgs(business.name, 'github_issue_proposal_approve', agentApprove))).result, 'not_allowed');
  assert.equal((await bridge.call('github_issue_proposal_approve', agentApprove)).result, 'not_allowed');
  assert.equal((await directMcp.call('github_issue_proposal_dismiss', { proposal })).result, 'not_allowed');
  assert.deepEqual(await observed(), { created: 0, requests: [] });

  // Named Act agent edits its own draft (v1 -> v2) without contacting GitHub.
  const agentEdited = await cli.call(namedArgs(business.name, 'github_issue_proposal_edit', {
    proposal, version: 1, title: 'Confirm lumber invoice 2093 delivery', body: 'Verify delivery slot and invoice amount.',
    request_id: madeUp('agent-edit'),
  }));
  assert.equal(agentEdited.result, 'edited');
  assert.equal(agentEdited.version, 2);
  assert.deepEqual(await observed(), { created: 0, requests: [] });

  // Revoking (switching off, demoting, or rotating token) immediately denies the agent.
  assert.equal((await owner.call('agent_set', { agent: business.id, on: false })).result, 'changed');
  assert.equal((await cli.call(namedArgs(business.name, 'github_issue_proposal_get', { proposal }))).result, 'switched_off');
  assert.equal((await bridge.call('github_issue_proposal_edit', { proposal, version: 2, title: 'While off' })).result, 'switched_off');
  assert.equal((await owner.call('agent_set', { agent: business.id, on: true, level: 'prepare' })).result, 'act_removed');
  assert.equal((await bridge.call('github_issue_proposal_get', { proposal })).result, 'not_allowed');
  assert.equal((await cli.call(namedArgs(business.name, 'github_issue_proposal_list'))).result, 'not_allowed');
  const regrant = await owner.call('agent_set', { agent: business.id, level: 'act' });
  assert.equal(regrant.result, 'act_granted');
  assert.equal((await bridge.call('github_issue_proposal_get', { proposal })).result, 'not_signed_in');
  const freshToken = String(regrant.token);
  await cli.forget(business.name);
  await cli.keep(install.origin, freshToken);
  const freshMcp = await agentConnection(install, freshToken);
  t.after(() => freshMcp.close());

  // Owner previews and edits the proposal (v2 -> v3) without contacting GitHub.
  const ownerPreview = await owner.call('github_issue_proposal_get', { proposal });
  assert.equal(ownerPreview.result, 'proposal');
  assert.equal(ownerPreview.version, 2);
  assert.equal(ownerPreview.title, 'Confirm lumber invoice 2093 delivery');
  assert.equal(ownerPreview.body, 'Verify delivery slot and invoice amount.');
  const ownerEdited = await owner.call('github_issue_proposal_edit', {
    proposal, version: 2, title: 'Approve lumber invoice 2093 follow-up', body: 'Shared task: verify delivery window and invoice total.',
  });
  assert.equal(ownerEdited.result, 'edited');
  assert.equal(ownerEdited.version, 3);
  assert.deepEqual(await observed(), { created: 0, requests: [] });

  // Deliberate stale approval (v1, v2), missing confirmation, and changed destination are refused before any provider call.
  for (const staleVersion of [1, 2]) {
    const stale = await owner.call('github_issue_proposal_approve', {
      proposal, version: staleVersion, repository: REPO, repository_id: REPO_ID, confirm: true,
    });
    assert.equal(stale.result, 'changed_since');
    assert.equal(stale.version, 3);
  }
  assert.equal((await owner.call('github_issue_proposal_approve', {
    proposal, version: 3, repository: REPO, repository_id: REPO_ID, confirm: false,
  })).result, 'invalid_input');
  assert.equal((await owner.call('github_issue_proposal_approve', {
    proposal, version: 3, repository: 'example-org/other-tasks', repository_id: REPO_ID, confirm: true,
  })).result, 'issue_destination_changed');
  assert.equal((await owner.call('github_issue_proposal_approve', {
    proposal, version: 3, repository: REPO, repository_id: REPO_ID + 1, confirm: true,
  })).result, 'issue_destination_changed');
  assert.deepEqual(await observed(), { created: 0, requests: [] });

  // Exact owner approval creates one issue and returns the durable link and source matter ID.
  const approveInput = {
    proposal, version: 3, repository: REPO, repository_id: REPO_ID, confirm: true, request_id: madeUp('approve-v3'),
  };
  const approved = await owner.call('github_issue_proposal_approve', approveInput);
  assert.equal(approved.result, 'issue_created');
  assert.equal(approved.proposal, proposal);
  assert.equal(approved.version, 3);
  assert.equal(approved.matter, matter);
  assert.equal(approved.repository, REPO);
  assert.equal(approved.repository_id, REPO_ID);
  assert.equal(approved.number, 1);
  assert.equal(approved.issue_id, 'I_synthetic_1');
  assert.equal(approved.url, `https://github.com/${REPO}/issues/1`);

  const afterApprove = await observed();
  assert.equal(afterApprove.created, 1);
  assert.deepEqual(afterApprove.requests.map(({ operation }) => operation), ['Destination', 'Preflight', 'Create']);
  const createCall = afterApprove.requests.find(({ operation }) => operation === 'Create')!;
  assert.deepEqual(createCall.variables, {
    input: {
      repositoryId: 'R_synthetic',
      title: 'Approve lumber invoice 2093 follow-up',
      body: 'Shared task: verify delivery window and invoice total.',
    },
  });
  // Remote payload and logs omit private notes, linked original content, matter ID, and provider secrets.
  const remoteJson = JSON.stringify(afterApprove);
  assert.doesNotMatch(remoteJson, new RegExp(`${privateNote}|${originalSnippet}|${matter}|${business.id}|synthetic-provider-secret`));
  assert.doesNotMatch(install.logs(), new RegExp(`${privateNote}|${originalSnippet}|synthetic-provider-secret`));

  // Exact replay and fresh-ID repeat return the same durable receipt with zero new provider requests; stale version still fails.
  assert.deepEqual(await owner.call('github_issue_proposal_approve', approveInput), approved);
  assert.deepEqual(await owner.call('github_issue_proposal_approve', { ...approveInput, request_id: madeUp('approve-v3-again') }), approved);
  assert.equal((await owner.call('github_issue_proposal_approve', { ...approveInput, version: 2, request_id: madeUp('approve-stale-after') })).result, 'changed_since');
  assert.equal((await owner.call('github_issue_proposal_edit', { proposal, version: 3, title: 'Too late' })).result, 'not_pending');
  assert.equal((await owner.call('github_issue_proposal_dismiss', { proposal })).result, 'not_pending');
  assert.deepEqual(await observed(), afterApprove);

  // Saved link, proposal status, Act link status (CLI + MCP), and original matter continuity.
  assert.deepEqual((await owner.call('github_issue_status', { matter })).issues, [
    { matter, repository: REPO, repository_id: REPO_ID, number: 1 },
  ]);
  const doneProposal = await owner.call('github_issue_proposal_get', { proposal });
  assert.equal(doneProposal.state, 'created');
  assert.deepEqual(doneProposal.issue, {
    matter, repository: REPO, repository_id: REPO_ID, number: 1, issue_id: 'I_synthetic_1', url: `https://github.com/${REPO}/issues/1`,
  });
  const linkByCli = await cli.call(namedArgs(business.name, 'github_issue_link_status', { matter }));
  assert.deepEqual(linkByCli, await freshMcp.call('github_issue_link_status', { matter }));
  assert.deepEqual(linkByCli, {
    result: 'issue_link_status',
    description: 'The saved issue link and its last verified state. GitHub was not contacted.',
    matter,
    url: `https://github.com/${REPO}/issues/1`,
    state: null,
    last_verified_at: null,
  });
  assert.deepEqual(await owner.call('matter_get', { matter }), baselineMatter);
  const keptRequests = await db.prepare('SELECT request_id, answer FROM operations_requests WHERE request_id <> ?').bind(noteEditId).all<{ request_id: string; answer: string }>();
  assert.doesNotMatch(JSON.stringify(keptRequests.results), /Approve lumber invoice 2093 follow-up|Shared task: verify delivery|PRIVATE-NOTE-ORCHARD-904|cedar decking delivered Tuesday/);
  const issueRows = await db.prepare('SELECT * FROM effects_github_issues').all();
  assert.doesNotMatch(JSON.stringify(issueRows.results), /Approve lumber invoice 2093 follow-up|Shared task: verify delivery|PRIVATE-NOTE-ORCHARD-904|cedar decking delivered Tuesday/);

  // Existing owner issue entry point and saved issue links are preserved; a different existing link refuses proposal approval.
  const secondProposed = await freshMcp.call('github_issue_propose', {
    matter: secondMatter, title: 'Water line proposal', body: 'Agent proposed task.',
  });
  assert.equal(secondProposed.result, 'proposed');
  const directCreated = await owner.call('github_issue_create', {
    matter: secondMatter, repository: REPO, repository_id: REPO_ID, title: 'Owner direct issue', body: 'Owner direct body.', confirm: true,
  });
  assert.equal(directCreated.result, 'issue_created');
  assert.equal(directCreated.number, 2);
  const beforeConflictApprove = await observed();
  const blockedApprove = await owner.call('github_issue_proposal_approve', {
    proposal: secondProposed.proposal, version: 1, repository: REPO, repository_id: REPO_ID, confirm: true,
  });
  assert.equal(blockedApprove.result, 'issue_already_attached');
  assert.equal(blockedApprove.number, 2);
  assert.deepEqual(await observed(), beforeConflictApprove);
  assert.equal((await freshMcp.call('github_issue_propose', { matter: secondMatter, title: 'Another', body: 'Blocked' })).result, 'issue_already_attached');
  assert.equal((await owner.call('github_issue_proposal_dismiss', { proposal: secondProposed.proposal })).result, 'dismissed');
  assert.equal((await owner.call('github_issue_proposal_get', { proposal: secondProposed.proposal })).result, 'unknown_proposal');

  // An attached existing issue on a matter also blocks proposal creation and approval.
  assert.equal((await install.fetch(PROVIDER_PATH, { method: 'POST', body: 'remote issue 50 Existing deposit task' })).status, 204);
  const thirdProposed = await freshMcp.call('github_issue_propose', {
    matter: thirdMatter, title: 'Deposit task', body: 'Agent proposal before attach.',
  });
  assert.equal(thirdProposed.result, 'proposed');
  const lookedUp = await owner.call('github_issue_lookup', { matter: thirdMatter, number: 50, repository_id: REPO_ID });
  assert.equal(lookedUp.result, 'issue_found');
  assert.equal((await owner.call('github_issue_attach', {
    matter: thirdMatter, number: 50, repository_id: REPO_ID, issue_id: lookedUp.issue_id, confirm: true,
  })).result, 'issue_attached');
  const beforeThirdApprove = await observed();
  assert.equal((await owner.call('github_issue_proposal_approve', {
    proposal: thirdProposed.proposal, version: 1, repository: REPO, repository_id: REPO_ID, confirm: true,
  })).result, 'issue_already_attached');
  assert.deepEqual(await observed(), beforeThirdApprove);
  assert.equal((await freshMcp.call('github_issue_propose', { matter: thirdMatter, title: 'Blocked', body: '' })).result, 'issue_already_attached');

  const activity = (await owner.call('activity_list', { limit: 100 })).entries as ActivityEntry[];
  assert.ok(activity.some((entry) => entry.who === business.who && entry.operation === 'github_issue_propose' && entry.result === 'proposed' && entry.on === `matter:${matter}`));
  assert.ok(activity.some((entry) => entry.who === 'you' && entry.operation === 'github_issue_proposal_approve' && entry.result === 'issue_created' && entry.on === `matter:${matter}`));
});

test('disabled, unconfigured and changed destination states are reported truthfully without contacting GitHub', async (t) => {
  const { GITHUB_ISSUE_CREATION_ENABLED: _disabled, ...disabledBindings } = fictionalGitHubBindings;
  const install = await startInstall({ testEntry: GITHUB_ENTRY, vars: disabledBindings });
  t.after(() => install.close());
  const owner = screen(install);
  assert.equal((await owner.call('password_set', { code: install.setupCode, password: madeUp('owner') })).result, 'set');
  const { matters } = await loadMadeUpBrief(await install.database(), 'you');
  const matter = matters.lumber!;
  const agent = await makeAgent(owner, 'Disabled-check agent', 'act');
  const mcp = await agentConnection(install, agent.token);
  t.after(() => mcp.close());
  const observed = async () => (await install.fetch(PROVIDER_PATH)).json() as Promise<Observed>;

  // Proposal drafts locally while creation is disabled; preview and approve report disabled state truthfully.
  const proposed = await mcp.call('github_issue_propose', { matter, title: 'Disabled test task', body: 'Draft while disabled.' });
  assert.equal(proposed.result, 'proposed');
  const preview = await owner.call('github_issue_proposal_get', { proposal: proposed.proposal });
  assert.equal(preview.configured, true);
  assert.equal(preview.can_create, false);
  assert.equal(preview.destination_current, true);
  assert.equal((await owner.call('github_issue_proposal_approve', {
    proposal: proposed.proposal, version: 1, repository: REPO, repository_id: REPO_ID, confirm: true,
  })).result, 'issue_creation_held');
  assert.deepEqual(await observed(), { created: 0, requests: [] });
  assert.deepEqual((await owner.call('github_issue_status', { matter })).issues, []);

  // Removing GitHub bindings reports unconfigured cleanly without contacting GitHub.
  await install.changeVars({});
  const unconfiguredPreview = await owner.call('github_issue_proposal_get', { proposal: proposed.proposal });
  assert.equal(unconfiguredPreview.configured, false);
  assert.equal(unconfiguredPreview.can_create, false);
  assert.equal(unconfiguredPreview.destination_current, false);
  assert.equal((await owner.call('github_issue_proposal_approve', {
    proposal: proposed.proposal, version: 1, repository: REPO, repository_id: REPO_ID, confirm: true,
  })).result, 'issue_unconfigured');
  assert.equal((await mcp.call('github_issue_propose', { matter: matters.water!, title: 'Unconfigured', body: '' })).result, 'issue_unconfigured');

  // Changing the configured destination ID makes the existing proposal refuse approval cleanly.
  await install.changeVars({ ...fictionalGitHubBindings, GITHUB_ISSUE_REPOSITORY_ID: '995' });
  const changedPreview = await owner.call('github_issue_proposal_get', { proposal: proposed.proposal });
  assert.equal(changedPreview.configured, true);
  assert.equal(changedPreview.can_create, true);
  assert.equal(changedPreview.destination_current, false);
  assert.equal((await owner.call('github_issue_proposal_approve', {
    proposal: proposed.proposal, version: 1, repository: REPO, repository_id: REPO_ID, confirm: true,
  })).result, 'issue_destination_changed');
  assert.deepEqual(await observed(), { created: 0, requests: [] });

  // Restoring the matching enabled destination allows the exact pending proposal to succeed once.
  await install.changeVars(fictionalGitHubBindings);
  const created = await owner.call('github_issue_proposal_approve', {
    proposal: proposed.proposal, version: 1, repository: REPO, repository_id: REPO_ID, confirm: true,
  });
  assert.equal(created.result, 'issue_created');
  assert.equal(created.number, 1);
  assert.equal((await observed()).created, 1);
});

test('duplicate proposals, concurrent approvals, cross-proposal request ID reuse and provider refusal release cleanly', async (t) => {
  const install = await startInstall({ testEntry: GITHUB_ENTRY, vars: fictionalGitHubBindings });
  t.after(() => install.close());
  const owner = screen(install);
  assert.equal((await owner.call('password_set', { code: install.setupCode, password: madeUp('owner') })).result, 'set');
  const { matters } = await loadMadeUpBrief(await install.database(), 'you');
  const agent = await makeAgent(owner, 'Concurrent agent', 'act');
  const mcp = await agentConnection(install, agent.token);
  t.after(() => mcp.close());
  const observed = async () => (await install.fetch(PROVIDER_PATH)).json() as Promise<Observed>;
  const mode = async (name: string) => assert.equal((await install.fetch(PROVIDER_PATH, { method: 'POST', body: name })).status, 204);

  // Concurrent proposals on the same matter leave exactly one waiting proposal.
  const matterA = matters.lumber!;
  const proposeRace = await Promise.all([
    mcp.call('github_issue_propose', { matter: matterA, title: 'Race A', body: 'First' }),
    mcp.call('github_issue_propose', { matter: matterA, title: 'Race B', body: 'Second' }),
  ]);
  assert.deepEqual(proposeRace.map(({ result }) => result).sort(), ['already_proposed', 'proposed']);
  const wonProposal = String(proposeRace.find(({ result }) => result === 'proposed')!.proposal);

  // Provider refusal releases the claim and persists refused_version on that exact version,
  // while binding the refused request ID and blocking unchanged repeat approvals with zero provider calls.
  await mode('refused');
  const refusedId = madeUp('refused-approve');
  const refused = await owner.call('github_issue_proposal_approve', {
    proposal: wonProposal, version: 1, repository: REPO, repository_id: REPO_ID, confirm: true, request_id: refusedId,
  });
  assert.equal(refused.result, 'issue_refused');
  assert.equal(refused.proposal, wonProposal);
  assert.equal(refused.version, 1);
  assert.equal(refused.refused_version, 1);
  const afterRefusalPreview = await owner.call('github_issue_proposal_get', { proposal: wonProposal });
  assert.equal(afterRefusalPreview.state, 'pending');
  assert.equal(afterRefusalPreview.version, 1);
  assert.equal(afterRefusalPreview.refused_version, 1);
  const agentRefusedPreview = await mcp.call('github_issue_proposal_get', { proposal: wonProposal });
  assert.equal(agentRefusedPreview.state, 'pending');
  assert.equal(agentRefusedPreview.version, 1);
  assert.equal(agentRefusedPreview.refused_version, 1);
  const waitingAfterRefusal = (await owner.call('github_issue_proposal_list', { matter: matterA })).waiting as Record<string, unknown>[];
  assert.equal(waitingAfterRefusal[0]?.refused_version, 1);
  assert.deepEqual((await owner.call('github_issue_status', { matter: matterA })).issues, []);

  // Even after the provider returns to normal, repeating approval of unchanged v1 (same or fresh request ID)
  // is refused locally with zero additional provider requests; agents stay denied.
  await mode('normal');
  const observedAfterRefusal = await observed();
  for (const repeatId of [refusedId, madeUp('refused-repeat-fresh')]) {
    const repeat = await owner.call('github_issue_proposal_approve', {
      proposal: wonProposal, version: 1, repository: REPO, repository_id: REPO_ID, confirm: true, request_id: repeatId,
    });
    assert.equal(repeat.result, 'issue_refused');
    assert.equal(repeat.version, 1);
    assert.equal(repeat.refused_version, 1);
  }
  assert.equal((await mcp.call('github_issue_proposal_approve', {
    proposal: wonProposal, version: 1, repository: REPO, repository_id: REPO_ID, confirm: true,
  })).result, 'not_allowed');
  assert.deepEqual(await observed(), observedAfterRefusal);

  // Saving an unchanged edit on a refused version is rejected; saving a changed version clears refused_version.
  assert.equal((await owner.call('github_issue_proposal_edit', {
    proposal: wonProposal, version: 1, title: String(afterRefusalPreview.title), body: String(afterRefusalPreview.body),
  })).result, 'invalid_input');
  assert.equal((await owner.call('github_issue_proposal_get', { proposal: wonProposal })).refused_version, 1);

  // Owner can edit the released proposal and retry with a fresh request ID; reusing refusedId with different inputs is rejected.
  assert.equal((await owner.call('github_issue_proposal_edit', { proposal: wonProposal, version: 1, title: 'Retried after refusal' })).version, 2);
  assert.equal((await owner.call('github_issue_proposal_get', { proposal: wonProposal })).refused_version, null);
  assert.equal((await owner.call('github_issue_proposal_approve', {
    proposal: wonProposal, version: 2, repository: REPO, repository_id: REPO_ID, confirm: true, request_id: refusedId,
  })).result, 'request_id_reused');

  // Overlapping approvals on the same proposal create only one issue.
  await mode('hold');
  const approveReq = madeUp('hold-approve');
  const first = owner.call('github_issue_proposal_approve', {
    proposal: wonProposal, version: 2, repository: REPO, repository_id: REPO_ID, confirm: true, request_id: approveReq,
  });
  try {
    const held = await install.fetch(`${PROVIDER_PATH}?wait`, { signal: AbortSignal.timeout(12_000) });
    assert.equal((await held.json() as { created: number }).created, 1);
    const overlap = await Promise.all([
      owner.call('github_issue_proposal_approve', {
        proposal: wonProposal, version: 2, repository: REPO, repository_id: REPO_ID, confirm: true, request_id: approveReq,
      }),
      owner.call('github_issue_proposal_approve', {
        proposal: wonProposal, version: 2, repository: REPO, repository_id: REPO_ID, confirm: true, request_id: madeUp('hold-other'),
      }),
    ]);
    assert.deepEqual(overlap.map(({ result }) => result), ['issue_unknown', 'issue_unknown']);
    assert.equal((await owner.call('github_issue_proposal_edit', { proposal: wonProposal, version: 2, title: 'During hold' })).result, 'not_pending');
    assert.equal((await owner.call('github_issue_proposal_dismiss', { proposal: wonProposal })).result, 'not_pending');
  } finally {
    await install.fetch(`${PROVIDER_PATH}?release`, { method: 'POST' });
  }
  const settled = await first;
  assert.equal(settled.result, 'issue_created');
  assert.equal(settled.number, 1);
  assert.equal((await observed()).created, 1);
  assert.deepEqual(await owner.call('github_issue_proposal_approve', {
    proposal: wonProposal, version: 2, repository: REPO, repository_id: REPO_ID, confirm: true, request_id: approveReq,
  }), settled);

  // Concurrent approvals sharing one request ID across two different proposals mutate at most one.
  const proposalB = String((await mcp.call('github_issue_propose', { matter: matters.water!, title: 'Water task', body: 'B' })).proposal);
  const proposalC = String((await mcp.call('github_issue_propose', { matter: matters.deposit!, title: 'Deposit task', body: 'C' })).proposal);
  await mode('race');
  const sharedId = madeUp('cross-proposal');
  const cross = await Promise.all([
    owner.call('github_issue_proposal_approve', {
      proposal: proposalB, version: 1, repository: REPO, repository_id: REPO_ID, confirm: true, request_id: sharedId,
    }),
    owner.call('github_issue_proposal_approve', {
      proposal: proposalC, version: 1, repository: REPO, repository_id: REPO_ID, confirm: true, request_id: sharedId,
    }),
  ]);
  assert.deepEqual(cross.map(({ result }) => result).sort(), ['issue_created', 'request_id_reused']);
  assert.equal((await observed()).created, 2);

  // Temporary unavailability (issue_destination_unverified) does not mark the version refused;
  // once GitHub is reachable again, the same unchanged version can be approved.
  const tempProposal = String((await mcp.call('github_issue_propose', {
    matter: matters.registration!, title: 'Registration reminder', body: 'Renew before due date.',
  })).proposal);
  await mode('unreadable_at_preflight');
  assert.equal((await owner.call('github_issue_proposal_approve', {
    proposal: tempProposal, version: 1, repository: REPO, repository_id: REPO_ID, confirm: true,
  })).result, 'issue_destination_unverified');
  const afterTemp = await owner.call('github_issue_proposal_get', { proposal: tempProposal });
  assert.equal(afterTemp.state, 'pending');
  assert.equal(afterTemp.version, 1);
  assert.equal(afterTemp.refused_version, null);
  await mode('normal');
  const approvedAfterTemp = await owner.call('github_issue_proposal_approve', {
    proposal: tempProposal, version: 1, repository: REPO, repository_id: REPO_ID, confirm: true,
  });
  assert.equal(approvedAfterTemp.result, 'issue_created');
  assert.equal(approvedAfterTemp.version, 1);
  assert.equal((await observed()).created, 3);
});

test('a lost provider response during proposal approval survives a real on-disk restart and recovers to one saved link', async (t) => {
  const provider = await startInstall({ testEntry: GITHUB_ENTRY, vars: fictionalGitHubBindings });
  t.after(() => provider.close());
  const folder = newFolder('proposal-restart');
  const setupCode = madeUp('setup-code');
  const password = madeUp('password');
  const signInKey = madeUpKey();

  let host: Awaited<ReturnType<typeof startInstallOnDisk>> | undefined;
  const stopHost = async () => {
    const running = host;
    host = undefined;
    await running?.close();
  };
  t.after(stopHost);

  async function startHost() {
    const running = await startInstallOnDisk(folder, setupCode, RESTART_ENTRY, signInKey);
    host = running;
    const wired = await running.fetch('/__test/northbank-github-provider', { method: 'POST', body: provider.origin });
    assert.equal(wired.status, 204);
    return running;
  }

  const observed = async () => (await provider.fetch(PROVIDER_PATH)).json() as Promise<Observed>;
  const mode = async (name: string) => assert.equal((await provider.fetch(PROVIDER_PATH, { method: 'POST', body: name })).status, 204);

  // First boot: set password, seed Brief matters on disk, create Act agent, propose, edit, and hit a lost provider reply.
  const first = await startHost();
  const owner1 = screen(first);
  assert.equal((await owner1.call('password_set', { code: setupCode, password })).result, 'set');
  const { getPlatformProxy } = await import('wrangler');
  const proxy = await getPlatformProxy<{ DB: Database }>({
    configPath: path.join(REPOSITORY, 'wrangler.jsonc'),
    envFiles: [path.join(newFolder('no-secrets'), '.env')],
    persist: { path: path.join(folder, 'v3') },
    remoteBindings: false,
  });
  let matter: string;
  let refusedMatter: string;
  try {
    const brief = await loadMadeUpBrief(proxy.env.DB, 'you');
    matter = brief.matters.lumber!;
    refusedMatter = brief.matters.registration!;
  } finally {
    await proxy.dispose();
  }
  const privateNote = 'PRIVATE-RESTART-NOTE-551 stays only in Comms';
  const beforeMatter = (await owner1.call('matter_get', { matter })).matter as Matter;
  assert.equal((await owner1.call('matter_edit', { matter, version: beforeMatter.version, notes: privateNote })).result, 'changed');
  const baseline = await owner1.call('matter_get', { matter });

  const agent = await makeAgent(owner1, 'Restart business agent', 'act');
  const home = newFolder('restart-cli-home');
  const cli = cliFor(home);
  await cli.keep(first.origin, agent.token);
  const bridge1 = await startBridge(home, agent.name);
  t.after(() => bridge1.close());

  const proposed = await cli.call(namedArgs(agent.name, 'github_issue_propose', {
    matter, title: 'Restart recovery task', body: 'Initial shared draft.', request_id: madeUp('restart-prop'),
  }));
  assert.equal(proposed.result, 'proposed');
  const proposal = String(proposed.proposal);
  assert.equal((await owner1.call('github_issue_proposal_edit', {
    proposal, version: 1, title: 'Restart recovery task (confirmed)', body: 'Confirmed shared description.',
  })).version, 2);

  await mode('lost');
  const approveId = madeUp('lost-approve');
  const lost = await owner1.call('github_issue_proposal_approve', {
    proposal, version: 2, repository: REPO, repository_id: REPO_ID, confirm: true, request_id: approveId,
  });
  assert.equal(lost.result, 'issue_unknown');
  assert.equal(lost.recoverable, true);
  assert.equal(lost.matter, matter);
  assert.equal(lost.proposal, proposal);
  assert.equal((await observed()).created, 1);
  assert.equal((await bridge1.call('github_issue_link_status', { matter })).result, 'issue_in_progress');
  assert.equal((await bridge1.call('github_issue_proposal_edit', { proposal, version: 2, title: 'Blocked' })).result, 'not_pending');
  assert.equal((await owner1.call('github_issue_proposal_dismiss', { proposal })).result, 'not_pending');

  // Also trigger a definitive provider refusal on a second proposal before stopping the Host.
  const refusedProposed = await cli.call(namedArgs(agent.name, 'github_issue_propose', {
    matter: refusedMatter, title: 'Restart refused task', body: 'Initial draft that GitHub refuses.', request_id: madeUp('restart-refused-prop'),
  }));
  assert.equal(refusedProposed.result, 'proposed');
  const refusedProposal = String(refusedProposed.proposal);
  await mode('refused');
  const boot1Refused = await owner1.call('github_issue_proposal_approve', {
    proposal: refusedProposal, version: 1, repository: REPO, repository_id: REPO_ID, confirm: true, request_id: madeUp('boot1-refused'),
  });
  assert.equal(boot1Refused.result, 'issue_refused');
  assert.equal(boot1Refused.refused_version, 1);
  await bridge1.close();
  await stopHost();

  // Second boot on the exact same database folder: recover without creating a second issue.
  await mode('normal');
  const second = await startHost();
  const owner2 = screen(second);
  assert.equal((await owner2.call('sign_in', { password })).result, 'signed_in');
  await cli.forget(agent.name);
  await cli.keep(second.origin, agent.token);
  const mcp2 = await agentConnection(second, agent.token);
  t.after(() => mcp2.close());

  const afterRestartProposal = await owner2.call('github_issue_proposal_get', { proposal });
  assert.equal(afterRestartProposal.result, 'proposal');
  assert.equal(afterRestartProposal.state, 'claimed');
  assert.deepEqual(afterRestartProposal.unresolved, {
    matter, repository: REPO, repository_id: REPO_ID, number: null, recoverable: true,
  });
  // Repeating approval before attachment reports the open claim and never creates a second issue.
  const beforeRetry = await observed();
  const stillOpen = await owner2.call('github_issue_proposal_approve', {
    proposal, version: 2, repository: REPO, repository_id: REPO_ID, confirm: true, request_id: approveId,
  });
  assert.equal(stillOpen.result, 'issue_unknown');
  assert.equal(stillOpen.recoverable, true);
  assert.deepEqual(await observed(), beforeRetry);

  // Existing lookup + attach recovery settles both the claim and the proposal in one landing.
  const found = await owner2.call('github_issue_lookup', { matter, number: 1 });
  assert.equal(found.result, 'issue_found');
  assert.equal(found.title, 'Restart recovery task (confirmed)');
  assert.equal(found.issue_id, 'I_synthetic_1');
  const attached = await owner2.call('github_issue_attach', {
    matter, number: 1, issue_id: found.issue_id, confirm: true,
  });
  assert.equal(attached.result, 'issue_attached');

  const settledProposal = await owner2.call('github_issue_proposal_get', { proposal });
  assert.equal(settledProposal.state, 'created');
  assert.deepEqual(settledProposal.issue, {
    matter, repository: REPO, repository_id: REPO_ID, number: 1, issue_id: 'I_synthetic_1', url: `https://github.com/${REPO}/issues/1`,
  });
  const settledApprove = await owner2.call('github_issue_proposal_approve', {
    proposal, version: 2, repository: REPO, repository_id: REPO_ID, confirm: true, request_id: approveId,
  });
  assert.equal(settledApprove.result, 'issue_created');
  assert.equal(settledApprove.matter, matter);
  assert.equal(settledApprove.url, `https://github.com/${REPO}/issues/1`);
  assert.equal(settledApprove.number, 1);

  const linkCli = await cli.call(namedArgs(agent.name, 'github_issue_link_status', { matter }));
  assert.deepEqual(linkCli, await mcp2.call('github_issue_link_status', { matter }));
  assert.equal(linkCli.url, `https://github.com/${REPO}/issues/1`);
  assert.deepEqual(await owner2.call('matter_get', { matter }), baseline);

  // Refused proposal version persists across the real on-disk Host restart and fresh owner session.
  const refusedAfterRestart = await owner2.call('github_issue_proposal_get', { proposal: refusedProposal });
  assert.equal(refusedAfterRestart.state, 'pending');
  assert.equal(refusedAfterRestart.version, 1);
  assert.equal(refusedAfterRestart.refused_version, 1);
  assert.equal((await cli.call(namedArgs(agent.name, 'github_issue_proposal_get', { proposal: refusedProposal }))).refused_version, 1);
  assert.equal((await mcp2.call('github_issue_proposal_get', { proposal: refusedProposal })).refused_version, 1);
  const beforeRefusedRetry = await observed();
  const blockedAfterRestart = await owner2.call('github_issue_proposal_approve', {
    proposal: refusedProposal, version: 1, repository: REPO, repository_id: REPO_ID, confirm: true, request_id: madeUp('boot2-refused-repeat'),
  });
  assert.equal(blockedAfterRestart.result, 'issue_refused');
  assert.equal(blockedAfterRestart.version, 1);
  assert.equal(blockedAfterRestart.refused_version, 1);
  assert.equal((await cli.call(namedArgs(agent.name, 'github_issue_proposal_approve', {
    proposal: refusedProposal, version: 1, repository: REPO, repository_id: REPO_ID, confirm: true,
  }))).result, 'not_allowed');
  assert.deepEqual(await observed(), beforeRefusedRetry);
  // Editing and saving a changed version clears refused_version and permits explicit approval after restart.
  assert.equal((await owner2.call('github_issue_proposal_edit', {
    proposal: refusedProposal, version: 1, title: 'Restart refused task (revised)', body: 'Revised after restart.',
  })).version, 2);
  assert.equal((await owner2.call('github_issue_proposal_get', { proposal: refusedProposal })).refused_version, null);
  const revisedApproved = await owner2.call('github_issue_proposal_approve', {
    proposal: refusedProposal, version: 2, repository: REPO, repository_id: REPO_ID, confirm: true, request_id: madeUp('boot2-revised-approve'),
  });
  assert.equal(revisedApproved.result, 'issue_created');
  assert.equal(revisedApproved.number, 2);

  const finalObserved = await observed();
  assert.equal(finalObserved.created, 2);
  assert.equal(finalObserved.requests.filter(({ operation }) => operation === 'Create').length, 3);
  assert.doesNotMatch(JSON.stringify(finalObserved), new RegExp(privateNote));
});

test('additive upgrade preserves representative existing issue rows and supports fresh proposals', async (t: TestContext) => {
  const endpoint = 'http://fixture.invalid/__test/github';
  const serve = (request: Request) => Promise.resolve(fake.fetch(request as Parameters<typeof fake.fetch>[0], {} as Env, {} as ExecutionContext));
  const github = githubIssues(fictionalGitHubBindings, (request) => serve(new Request(`${endpoint}/provider`, request)));
  assert.ok(github);
  assert.equal((await serve(new Request(endpoint, { method: 'POST', body: 'normal' }))).status, 204);

  const file = joinPath('upgrade-proposals', 'customer.sqlite');
  let sqlite: DatabaseSync | undefined;
  const close = () => { sqlite?.close(); sqlite = undefined; };
  t.after(close);

  const now = new Date('2026-12-22T12:00:00.000Z');
  const at = now.toISOString();
  const owner: Caller = { kind: 'you', session: 'upgrade-owner' };
  const agent: Caller = { kind: 'agent', id: 'upgradeagent01', name: 'Upgrade agent', level: 'act', on: true };
  const agentStanding = {
    holds: () => ({ sql: 'SELECT 1', values: [] }),
    again: async () => agent,
  };

  // Step 1: Open database at the exact schema before githubIssueProposalStep and populate representative existing rows.
  const proposalStepIndex = effectsTables.steps.indexOf(githubIssueProposalStep);
  assert.ok(proposalStepIndex > 0);
  const priorEffects = { ...effectsTables, steps: effectsTables.steps.slice(0, proposalStepIndex) };
  sqlite = new DatabaseSync(file);
  const priorStore = await openStore(databaseFor(sqlite), [storeTables, operationsTables, briefTables, linksTables, priorEffects]);
  const matterIds = ['legacyrow', 'syncedrow', 'attachedrow', 'openclaimrow', 'freshmatter'];
  assert.equal(await priorStore.land(matterIds.flatMap((id) => newMatterWrites({
    id, title: `Matter ${id}`, version: 1, kind: 'do', lane: 'work', next_action: '', owed_by: '',
    summary: '', latest_update: '', timing: '', state: 'open', snoozed_until: null, main_action: 'reply',
    notes: `Private note for ${id}`, due: null, set_by_you: [],
  }, 'you', now))), 'landed');

  assert.equal(await priorStore.land([
    // Representative legacy row (null repository_node, null issue_node).
    {
      sql: `INSERT INTO effects_github_issues (matter, repository, repository_id, attempt, number, claimed_at, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)`,
      values: ['legacyrow', REPO, REPO_ID, 'legacy-attempt', 11, at, at],
    },
    // Representative confirmed synced row with comment.
    {
      sql: `INSERT INTO effects_github_issues (matter, repository, repository_id, repository_node, attempt, number,
        issue_node, claimed_at, created_at, agreed_state, seen_state, seen_at, sync_state, synced_at, linked_existing)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', 'open', ?, 'agreed', ?, 0)`,
      values: ['syncedrow', REPO, REPO_ID, 'R_synthetic', 'synced-attempt', 12, 'I_synthetic_12', at, at, at, at],
    },
    {
      sql: `INSERT INTO effects_github_comments (matter, comment_id, body, direction, at) VALUES (?, ?, ?, 'out', ?)`,
      values: ['syncedrow', 'IC_existing_12', 'Existing shared comment', at],
    },
    // Representative attached existing issue row.
    {
      sql: `INSERT INTO effects_github_issues (matter, repository, repository_id, repository_node, attempt, number,
        issue_node, claimed_at, created_at, linked_existing)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
      values: ['attachedrow', REPO, REPO_ID, 'R_synthetic', 'attach-attempt', 13, 'I_synthetic_13', at, at],
    },
    // Representative unresolved open claim row.
    {
      sql: `INSERT INTO effects_github_issues (matter, repository, repository_id, repository_node, attempt,
        claimed_at, uncertain_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)`,
      values: ['openclaimrow', REPO, REPO_ID, 'R_synthetic', 'open-attempt', at, at],
    },
  ]), 'landed');

  const beforeIssues = sqlite.prepare('SELECT * FROM effects_github_issues ORDER BY matter').all();
  const beforeComments = sqlite.prepare('SELECT * FROM effects_github_comments ORDER BY matter, comment_id').all();
  const beforeUpgrades = sqlite.prepare("SELECT step, applied_at FROM store_upgrades WHERE part = 'effects' ORDER BY step").all();
  assert.equal(sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'effects_github_issue_proposals'").get(), undefined);
  close();

  // Step 2: Reopen with the full current schema (applying the additive proposal step once).
  sqlite = new DatabaseSync(file);
  const store = await openStore(databaseFor(sqlite), [storeTables, operationsTables, briefTables, linksTables, effectsTables]);
  assert.ok(sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'effects_github_issue_proposals'").get());
  assert.deepEqual(sqlite.prepare('SELECT * FROM effects_github_issues ORDER BY matter').all(), beforeIssues);
  assert.deepEqual(sqlite.prepare('SELECT * FROM effects_github_comments ORDER BY matter, comment_id').all(), beforeComments);
  const afterUpgrades = sqlite.prepare("SELECT step, applied_at FROM store_upgrades WHERE part = 'effects' ORDER BY step").all();
  assert.deepEqual(afterUpgrades.slice(0, beforeUpgrades.length), beforeUpgrades);
  assert.equal(afterUpgrades.length, beforeUpgrades.length + 2);

  const door = openDoor({
    store, now: () => now,
    operations: [...briefOperations, ...githubIssueOperations],
    work: { ...briefWork(store), ...githubIssueWork(store, briefMatterEnds(store), github) },
  });

  // Existing rows remain readable and protected from competing proposals.
  assert.equal((await door.run(agent, 'github_issue_link_status', { matter: 'syncedrow' }, [], agentStanding)).answer.url, `https://github.com/${REPO}/issues/12`);
  assert.equal((await door.run(agent, 'github_issue_link_status', { matter: 'attachedrow' }, [], agentStanding)).answer.url, `https://github.com/${REPO}/issues/13`);
  assert.equal((await door.run(agent, 'github_issue_link_status', { matter: 'openclaimrow' }, [], agentStanding)).answer.result, 'issue_in_progress');
  for (const linked of ['legacyrow', 'syncedrow', 'attachedrow']) {
    assert.equal((await door.run(agent, 'github_issue_propose', {
      matter: linked, title: 'Blocked', body: '', request_id: madeUp(`block-${linked}`),
    }, [], agentStanding)).answer.result, 'issue_already_attached');
  }
  assert.equal((await door.run(agent, 'github_issue_propose', {
    matter: 'openclaimrow', title: 'Blocked open', body: '', request_id: madeUp('block-open'),
  }, [], agentStanding)).answer.result, 'issue_in_progress');

  // Fresh matter works end-to-end on the upgraded store without disturbing existing rows.
  const proposed = (await door.run(agent, 'github_issue_propose', {
    matter: 'freshmatter', title: 'Upgraded store task', body: 'Created after additive upgrade.', request_id: madeUp('fresh-prop'),
  }, [], agentStanding)).answer;
  assert.equal(proposed.result, 'proposed');
  const approved = (await door.run(owner, 'github_issue_proposal_approve', {
    proposal: proposed.proposal, version: 1, repository: REPO, repository_id: REPO_ID, confirm: true, request_id: madeUp('fresh-approve'),
  })).answer;
  assert.equal(approved.result, 'issue_created');
  assert.equal(approved.matter, 'freshmatter');
  assert.match(String(approved.url), new RegExp(`^https://github\\.com/${REPO}/issues/\\d+$`));
  const afterIssues = sqlite.prepare('SELECT * FROM effects_github_issues WHERE matter <> ? ORDER BY matter').all('freshmatter');
  assert.deepEqual(afterIssues, beforeIssues);
  close();

  // Step 2b: Upgrade a store that already applied githubIssueProposalStep (with an existing pending proposal row)
  // to add githubIssueProposalRefusalStep without disturbing the existing proposal.
  const midFile = joinPath('mid-upgrade-proposals', 'mid.sqlite');
  const refusalStepIndex = effectsTables.steps.indexOf(githubIssueProposalRefusalStep);
  assert.equal(refusalStepIndex, proposalStepIndex + 1);
  const midEffects = { ...effectsTables, steps: effectsTables.steps.slice(0, refusalStepIndex) };
  let midSqlite: DatabaseSync | undefined = new DatabaseSync(midFile);
  t.after(() => midSqlite?.close());
  const midStore = await openStore(databaseFor(midSqlite), [storeTables, operationsTables, briefTables, linksTables, midEffects]);
  assert.equal(await midStore.land([
    ...newMatterWrites({
      id: 'existingprop', title: 'Existing proposal matter', version: 1, kind: 'do', lane: 'work', next_action: '', owed_by: '',
      summary: '', latest_update: '', timing: '', state: 'open', snoozed_until: null, main_action: 'reply',
      notes: 'Private note', due: null, set_by_you: [],
    }, 'you', now),
    {
      sql: `INSERT INTO effects_github_issue_proposals
        (id, matter, who, repository, repository_id, title, body, version, state, made_at, changed_at)
        VALUES (?, 'existingprop', ?, ?, ?, 'Pre-refusal proposal', 'Saved before refusal step.', 1, 'pending', ?, ?)`,
      values: ['a'.repeat(32), 'agent:upgradeagent01', REPO, REPO_ID, at, at],
    },
  ]), 'landed');
  const beforeMidUpgrades = midSqlite.prepare("SELECT step, applied_at FROM store_upgrades WHERE part = 'effects' ORDER BY step").all();
  midSqlite.close();
  midSqlite = new DatabaseSync(midFile);
  const upgradedMidStore = await openStore(databaseFor(midSqlite), [storeTables, operationsTables, briefTables, linksTables, effectsTables]);
  const afterMidUpgrades = midSqlite.prepare("SELECT step, applied_at FROM store_upgrades WHERE part = 'effects' ORDER BY step").all();
  assert.deepEqual(afterMidUpgrades.slice(0, beforeMidUpgrades.length), beforeMidUpgrades);
  assert.equal(afterMidUpgrades.length, beforeMidUpgrades.length + 1);
  const upgradedMidDoor = openDoor({
    store: upgradedMidStore, now: () => now,
    operations: [...briefOperations, ...githubIssueOperations],
    work: { ...briefWork(upgradedMidStore), ...githubIssueWork(upgradedMidStore, briefMatterEnds(upgradedMidStore), github) },
  });
  const preservedProp = (await upgradedMidDoor.run(owner, 'github_issue_proposal_get', { proposal: 'a'.repeat(32) })).answer;
  assert.equal(preservedProp.result, 'proposal');
  assert.equal(preservedProp.title, 'Pre-refusal proposal');
  assert.equal(preservedProp.version, 1);
  assert.equal(preservedProp.refused_version, null);
  midSqlite.close();
  midSqlite = undefined;

  // Step 3: Verify a completely fresh database applies all steps cleanly.
  const freshFile = joinPath('fresh-proposals', 'fresh.sqlite');
  const freshSqlite = new DatabaseSync(freshFile);
  t.after(() => freshSqlite.close());
  const freshStore = await openStore(databaseFor(freshSqlite), [storeTables, operationsTables, briefTables, linksTables, effectsTables]);
  assert.equal(await freshStore.land(newMatterWrites({
    id: 'brandnew', title: 'Brand new matter', version: 1, kind: 'do', lane: 'work', next_action: '', owed_by: '',
    summary: '', latest_update: '', timing: '', state: 'open', snoozed_until: null, main_action: 'reply',
    notes: 'Private fresh note', due: null, set_by_you: [],
  }, 'you', now)), 'landed');
  const freshDoor = openDoor({
    store: freshStore, now: () => now,
    operations: [...briefOperations, ...githubIssueOperations],
    work: { ...briefWork(freshStore), ...githubIssueWork(freshStore, briefMatterEnds(freshStore), github) },
  });
  const freshProp = (await freshDoor.run(agent, 'github_issue_propose', {
    matter: 'brandnew', title: 'Fresh DB task', body: 'Works on fresh DB.', request_id: madeUp('brandnew-prop'),
  }, [], agentStanding)).answer;
  assert.equal(freshProp.result, 'proposed');
  const freshApproved = (await freshDoor.run(owner, 'github_issue_proposal_approve', {
    proposal: freshProp.proposal, version: 1, repository: REPO, repository_id: REPO_ID, confirm: true, request_id: madeUp('brandnew-approve'),
  })).answer;
  assert.equal(freshApproved.result, 'issue_created');
  assert.equal(freshApproved.matter, 'brandnew');
  assert.ok(typeof freshApproved.url === 'string');
});

function joinPath(prefix: string, name: string): string {
  return path.join(newFolder(prefix), name);
}
