import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/client/stdio';
import type { ActivityEntry } from '../../../contracts/activity.ts';
import type { Agent } from '../../../contracts/agent.ts';
import type { Matter } from '../../../contracts/matter.ts';
import { isAnswer } from '../../../contracts/operation.ts';
import type { Answer } from '../../../contracts/operation.ts';
import { loadMadeUpBrief } from '../../brief/test/helpers/made-up.ts';
import { BRIDGE_COMMAND, run as runCli } from '../../cli/src/diligent.ts';
import { canonicalWorkspaceOrigin, directGitHubIssueAgentIds } from '../../connections/src/github.ts';
import { THIS_PC } from '../../host/src/addresses.ts';
import { fictionalGitHubBindings } from '../../host/test/helpers/github-entry.ts';
import { madeUp, madeUpKey, newFolder, REPOSITORY, sendHere, startInstall, startInstallOnDisk } from '../../host/test/helpers/local-install.ts';
import type { Database } from '../../host/test/helpers/local-install.ts';
import { agentConnection, post, screen } from '../../host/test/helpers/ways.ts';
import type { Reachable, Screen } from '../../host/test/helpers/ways.ts';
import { openPage } from '../../app/test/helpers/stand-in-page.ts';

const PUBLIC_FOLDER = path.join(REPOSITORY, 'modules/app/public');
const BIN = path.join(REPOSITORY, 'modules/cli/src/bin.ts');
const GITHUB_ENTRY = 'modules/host/test/helpers/github-entry.ts';
const RESTART_ENTRY = 'modules/app/test/helpers/northbank-github-sync-entry.ts';
const PROVIDER_PATH = '/__test/github';
const REPO = fictionalGitHubBindings.GITHUB_ISSUE_REPOSITORY;
const REPO_ID = Number(fictionalGitHubBindings.GITHUB_ISSUE_REPOSITORY_ID);
const CANONICAL_ORIGIN = 'https://workspace.example.test';

type Observed = { created: number; requests: { operation: string; variables: { input?: Record<string, unknown> } }[] };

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
  };
}

function namedArgs(agent: string, operation: string, input: Record<string, unknown> = {}): string[] {
  return ['--agent', agent, operation, ...Object.entries(input).flatMap(([k, v]) => [`--${k}`, String(v)])];
}

async function startBridge(home: string, agent: string) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [BIN, BRIDGE_COMMAND, '--agent', agent],
    env: { ...getDefaultEnvironment(), DILIGENT_HOME: home },
    stderr: 'pipe',
  });
  const client = new Client({ name: 'test-direct-submit-agent', version: '1' });
  await client.connect(transport);
  return {
    async call(operation: string, input: Record<string, unknown> = {}): Promise<Answer> {
      const result = await client.callTool({ name: operation, arguments: input });
      assert.ok(isAnswer(result.structuredContent), `Not an answer: ${JSON.stringify(result)}`);
      return result.structuredContent;
    },
    close: () => client.close(),
  };
}

async function makeAgent(owner: Screen, name: string, level: 'read' | 'prepare' | 'act') {
  const created = await owner.call('agent_create', { name, level: level === 'act' ? 'prepare' : level });
  assert.equal(created.result, 'created');
  const { id } = created.agent as Agent;
  if (level !== 'act') return { id, name, who: `agent:${id}`, token: String(created.token) };
  const granted = await owner.call('agent_set', { agent: id, level: 'act' });
  assert.equal(granted.result, 'act_granted');
  return { id, name, who: `agent:${id}`, token: String(granted.token) };
}

async function mountScreen(install: Reachable, owner: Screen, width = 1440) {
  const shell = await install.fetch('/');
  assert.equal(shell.status, 200);
  const html = await shell.text();
  assert.equal(html, readFileSync(path.join(PUBLIC_FOLDER, 'index.html'), 'utf8'));
  const makeStorage = () => {
    const map = new Map<string, string>();
    return {
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => { map.set(String(key), String(value)); },
      removeItem: (key: string) => { map.delete(String(key)); },
      clear: () => { map.clear(); },
    };
  };
  return openPage({
    html,
    script: pathToFileURL(path.join(PUBLIC_FOLDER, 'app.js')),
    hash: '#/',
    origin: install.origin,
    media: (query) => {
      const breakpoint = /\((min|max)-width:\s*(\d+)px\)/.exec(query);
      return breakpoint !== null && (breakpoint[1] === 'min' ? width >= Number(breakpoint[2]) : width <= Number(breakpoint[2]));
    },
    headers: () => ({
      origin: install.origin,
      'sec-fetch-site': 'same-origin',
      cookie: Array.from(owner.cookies, ([name, value]) => `${name}=${value}`).join('; '),
    }),
    window: {
      localStorage: makeStorage(),
      sessionStorage: makeStorage(),
      innerWidth: width,
    },
  });
}

test('GITHUB_ISSUE_DIRECT_AGENT_IDS and GITHUB_ISSUE_WORKSPACE_ORIGIN parse strictly and fail closed', () => {
  assert.deepEqual([...directGitHubIssueAgentIds(undefined)], []);
  assert.deepEqual([...directGitHubIssueAgentIds('')], []);
  assert.deepEqual([...directGitHubIssueAgentIds('   ')], []);
  assert.deepEqual([...directGitHubIssueAgentIds('Display Name')], []);
  assert.deepEqual([...directGitHubIssueAgentIds('triage')], []);
  assert.deepEqual([...directGitHubIssueAgentIds('*')], []);
  assert.deepEqual([...directGitHubIssueAgentIds('0123456789ABCDEF')], []);
  assert.deepEqual([...directGitHubIssueAgentIds('agent:0123456789abcdef')], []);
  assert.deepEqual([...directGitHubIssueAgentIds('0123456789abcdef,')], []);
  assert.deepEqual([...directGitHubIssueAgentIds('0123456789abcdef,not-an-id')], []);
  assert.deepEqual([...directGitHubIssueAgentIds('0123456789abcdef')], ['0123456789abcdef']);
  assert.deepEqual(
    [...directGitHubIssueAgentIds(' 0123456789abcdef , fedcba9876543210 ')],
    ['0123456789abcdef', 'fedcba9876543210'],
  );

  for (const invalid of [
    undefined,
    '',
    '   ',
    'not-a-url',
    'javascript:alert(1)',
    'file:///tmp/workspace',
    'ftp://comms.example.test',
    'http://comms.example.test',
    'https://comms.example.test/',
    'https://comms.example.test/path',
    'https://comms.example.test?x=1',
    'https://comms.example.test#hash',
    'https://user:pass@comms.example.test',
    'https://comms.example.test\nhttps://other.example.test',
  ]) {
    assert.equal(canonicalWorkspaceOrigin(invalid), null, `Expected invalid origin: ${String(invalid)}`);
  }
  assert.equal(canonicalWorkspaceOrigin('https://comms.example.test'), 'https://comms.example.test');
  assert.equal(canonicalWorkspaceOrigin(' https://comms.example.test:8443 '), 'https://comms.example.test:8443');
  assert.equal(canonicalWorkspaceOrigin('http://127.0.0.1:4100'), 'http://127.0.0.1:4100');
  assert.equal(canonicalWorkspaceOrigin('http://localhost:4100'), 'http://localhost:4100');
  assert.equal(canonicalWorkspaceOrigin('http://[::1]:4100'), 'http://[::1]:4100');
});

test('default safety, scoped durable-ID authorization, canonical origin, constrained payload, cross-agent denials, and kept-answer boundary', async (t) => {
  const install = await startInstall({ testEntry: GITHUB_ENTRY, vars: fictionalGitHubBindings });
  t.after(() => install.close());
  const owner = screen(install);
  assert.equal((await owner.call('password_set', { code: install.setupCode, password: madeUp('owner') })).result, 'set');
  const { matters } = await loadMadeUpBrief(await install.database(), 'you');
  const matter = matters.lumber!;
  const otherMatter = matters.water!;

  const direct = await makeAgent(owner, 'Designated triage', 'act');
  const peer = await makeAgent(owner, 'Peer act agent', 'act');
  const reader = await makeAgent(owner, 'Read agent', 'read');
  const preparer = await makeAgent(owner, 'Prepare agent', 'prepare');
  const directMcp = await agentConnection(install, direct.token);
  const peerMcp = await agentConnection(install, peer.token);
  const readerMcp = await agentConnection(install, reader.token);
  const preparerMcp = await agentConnection(install, preparer.token);
  t.after(async () => {
    await Promise.allSettled([directMcp.close(), peerMcp.close(), readerMcp.close(), preparerMcp.close()]);
  });

  const observed = async () => (await install.fetch(PROVIDER_PATH)).json() as Promise<Observed>;
  const mode = async (value: string) => assert.equal((await install.fetch(PROVIDER_PATH, { method: 'POST', body: value })).status, 204);
  const validSubmit = { matter, action: 'pay', urgency: 'today', confirm: true };
  const directVars = {
    ...fictionalGitHubBindings,
    GITHUB_ISSUE_DIRECT_AGENT_IDS: direct.id,
    GITHUB_ISSUE_WORKSPACE_ORIGIN: CANONICAL_ORIGIN,
  };

  // Without GITHUB_ISSUE_DIRECT_AGENT_IDS, every agent is denied direct submission with zero provider calls,
  // while the existing owner approval proposal flow remains available to Act agents.
  assert.equal((await directMcp.call('github_issue_submit', { ...validSubmit, request_id: madeUp('default-off') })).result, 'not_allowed');
  assert.equal((await peerMcp.call('github_issue_submit', { ...validSubmit, request_id: madeUp('default-off-peer') })).result, 'not_allowed');
  assert.deepEqual(await observed(), { created: 0, requests: [] });
  const peerProposal = await peerMcp.call('github_issue_propose', {
    matter: otherMatter, title: 'Peer proposal stays available', body: 'Waiting for owner review.',
  });
  assert.equal(peerProposal.result, 'proposed');
  assert.equal((await owner.call('github_issue_proposal_dismiss', { proposal: peerProposal.proposal })).result, 'dismissed');

  // Setting display name instead of durable ID fails closed.
  await install.changeVars({
    ...fictionalGitHubBindings,
    GITHUB_ISSUE_DIRECT_AGENT_IDS: direct.name,
    GITHUB_ISSUE_WORKSPACE_ORIGIN: CANONICAL_ORIGIN,
  });
  assert.equal((await directMcp.call('github_issue_submit', { ...validSubmit, request_id: madeUp('display-name') })).result, 'not_allowed');
  assert.deepEqual(await observed(), { created: 0, requests: [] });

  // Missing or invalid GITHUB_ISSUE_WORKSPACE_ORIGIN fails closed before any provider call.
  await install.changeVars({ ...fictionalGitHubBindings, GITHUB_ISSUE_DIRECT_AGENT_IDS: direct.id });
  assert.equal((await directMcp.call('github_issue_submit', { ...validSubmit, request_id: madeUp('no-origin') })).result, 'not_allowed');
  await install.changeVars({
    ...fictionalGitHubBindings,
    GITHUB_ISSUE_DIRECT_AGENT_IDS: direct.id,
    GITHUB_ISSUE_WORKSPACE_ORIGIN: 'http://comms.example.test',
  });
  assert.equal((await directMcp.call('github_issue_submit', { ...validSubmit, request_id: madeUp('http-origin') })).result, 'not_allowed');
  assert.deepEqual(await observed(), { created: 0, requests: [] });

  // Authorize only `direct.id` (and include `reader.id` to prove Read/Prepare still fail at the Act door).
  await install.changeVars({ ...directVars, GITHUB_ISSUE_DIRECT_AGENT_IDS: `${direct.id}, ${reader.id}` });

  // Anonymous, owner session, Read, Prepare, and Peer Act agents are all denied with zero provider calls.
  assert.equal((await post(install, 'github_issue_submit', { ...validSubmit, request_id: madeUp('anon') })).answer.result, 'not_signed_in');
  assert.equal((await owner.call('github_issue_submit', { ...validSubmit, request_id: madeUp('owner-direct') })).result, 'not_allowed');
  assert.equal((await readerMcp.call('github_issue_submit', { ...validSubmit, request_id: madeUp('reader-listed') })).result, 'not_allowed');
  assert.equal((await preparerMcp.call('github_issue_submit', { ...validSubmit, request_id: madeUp('preparer') })).result, 'not_allowed');
  assert.equal((await peerMcp.call('github_issue_submit', { ...validSubmit, request_id: madeUp('peer') })).result, 'not_allowed');

  // Arbitrary free-text title/body/summary/notes, missing or unknown actions, and crafted destination/URL/identity inputs are rejected before any work.
  for (const crafted of [
    { matter, confirm: true },
    { matter, action: '', confirm: true },
    { matter, action: 'copy_private_note', confirm: true },
    { ...validSubmit, urgency: 'whenever' },
    { ...validSubmit, title: 'Copied private note into title' },
    { ...validSubmit, body: 'Copied private note into body' },
    { ...validSubmit, summary: 'Copied private summary' },
    { ...validSubmit, notes: 'Copied private notes' },
    { ...validSubmit, repository: 'other-org/other-repo' },
    { ...validSubmit, repository_id: 995 },
    { ...validSubmit, recipient: 'other-org/other-repo' },
    { ...validSubmit, url: 'https://evil.example.invalid/#/matter/fake' },
    { ...validSubmit, matter_url: 'https://evil.example.invalid/#/matter/fake' },
    { ...validSubmit, reference: 'https://evil.example.invalid/#/matter/fake' },
    { ...validSubmit, origin: 'https://evil.example.invalid' },
    { ...validSubmit, link: 'https://evil.example.invalid/#/matter/fake' },
    { ...validSubmit, agent: direct.id },
    { ...validSubmit, assignees: ['U_anja'] },
    { ...validSubmit, labels: ['L_prio'] },
    { ...validSubmit, confirm: false },
  ]) {
    const refused = await post(install, 'github_issue_submit', { ...crafted, request_id: madeUp('crafted') }, { authorization: `Bearer ${direct.token}` });
    assert.equal(refused.answer.result, 'invalid_input');
  }

  // Authorized Act agent still cannot invoke owner-only GitHub operations.
  assert.equal((await directMcp.call('github_issue_create', {
    matter, repository: REPO, repository_id: REPO_ID, title: 'Owner only', body: '', confirm: true,
  })).result, 'not_allowed');
  assert.equal((await directMcp.call('github_issue_status', { matter })).result, 'not_allowed');
  assert.equal((await directMcp.call('github_issue_lookup', { matter })).result, 'not_allowed');
  assert.equal((await directMcp.call('github_issue_attach', {
    matter, number: 1, issue_id: 'I_synthetic_1', confirm: true,
  })).result, 'not_allowed');
  assert.equal((await directMcp.call('github_issue_read', { matter })).result, 'not_allowed');
  assert.equal((await directMcp.call('github_issue_update', { matter, state: 'closed', confirm: true })).result, 'not_allowed');
  assert.equal((await directMcp.call('github_issue_comment', { matter, body: 'Blocked', confirm: true })).result, 'not_allowed');
  assert.deepEqual(await observed(), { created: 0, requests: [] });

  // Disabled creation reports issue_creation_held to the authorized agent and not_allowed to peer Act agents.
  const { GITHUB_ISSUE_CREATION_ENABLED: _off, ...disabledVars } = directVars;
  await install.changeVars(disabledVars);
  assert.equal((await directMcp.call('github_issue_submit', { ...validSubmit, request_id: madeUp('disabled-direct') })).result, 'issue_creation_held');
  assert.equal((await peerMcp.call('github_issue_submit', { ...validSubmit, request_id: madeUp('disabled-peer') })).result, 'not_allowed');
  assert.deepEqual(await observed(), { created: 0, requests: [] });

  // Missing or invalid GitHub destination configuration fails closed with not_allowed for every agent.
  await install.changeVars({ GITHUB_ISSUE_DIRECT_AGENT_IDS: direct.id, GITHUB_ISSUE_WORKSPACE_ORIGIN: CANONICAL_ORIGIN });
  assert.equal((await directMcp.call('github_issue_submit', { ...validSubmit, request_id: madeUp('unconf-direct') })).result, 'not_allowed');
  assert.equal((await peerMcp.call('github_issue_submit', { ...validSubmit, request_id: madeUp('unconf-peer') })).result, 'not_allowed');
  await install.changeVars({ ...directVars, GITHUB_ISSUE_REPOSITORY_ID: 'not-a-number' });
  assert.equal((await directMcp.call('github_issue_submit', { ...validSubmit, request_id: madeUp('invalid-dest-direct') })).result, 'not_allowed');
  assert.deepEqual(await observed(), { created: 0, requests: [] });

  // Restore full enabled configuration and check destination-tampering refusals.
  await install.changeVars(directVars);
  for (const badMode of ['public', 'wrong_id', 'public_at_preflight', 'wrong_id_at_preflight', 'disabled_at_preflight']) {
    await mode(badMode);
    assert.equal((await directMcp.call('github_issue_submit', { ...validSubmit, request_id: madeUp(`bad-${badMode}`) })).result, 'issue_destination_unverified');
  }
  await mode('normal');
  assert.equal((await observed()).created, 0);
  assert.deepEqual((await owner.call('github_issue_status', { matter })).issues, []);

  // Create one real issue so the door keeps its successful reply, then prove the kept-answer boundary
  // enforces the current direct-submit grant, creation opt-in, fixed destination, workspace origin, and Act standing!
  const keptRequestId = madeUp('kept-boundary-submit');
  const keptPayload = { ...validSubmit, request_id: keptRequestId };
  const createdIssue = await directMcp.call('github_issue_submit', keptPayload);
  assert.equal(createdIssue.result, 'issue_created');
  assert.equal(createdIssue.url, `https://github.com/${REPO}/issues/1`);
  const afterCreated = await observed();
  assert.equal(afterCreated.created, 1);

  // Authorized exact replay returns the exact kept receipt with zero provider calls.
  assert.deepEqual(await directMcp.call('github_issue_submit', keptPayload), createdIssue);
  assert.deepEqual(await observed(), afterCreated);

  // 1) Removing the direct-submit grant denies the kept replay without exposing issue details or calling GitHub.
  await install.changeVars({ ...directVars, GITHUB_ISSUE_DIRECT_AGENT_IDS: '' });
  const deniedRemovedGrant = await directMcp.call('github_issue_submit', keptPayload);
  assert.equal(deniedRemovedGrant.result, 'not_allowed');
  assert.equal(deniedRemovedGrant.url, undefined);
  assert.equal(deniedRemovedGrant.repository, undefined);
  assert.equal(deniedRemovedGrant.number, undefined);
  assert.deepEqual(await observed(), { created: 0, requests: [] });

  // 2) Removing or corrupting GITHUB_ISSUE_WORKSPACE_ORIGIN denies the kept replay without exposing issue details.
  await install.changeVars({ ...fictionalGitHubBindings, GITHUB_ISSUE_DIRECT_AGENT_IDS: direct.id });
  const deniedMissingOrigin = await directMcp.call('github_issue_submit', keptPayload);
  assert.equal(deniedMissingOrigin.result, 'not_allowed');
  assert.equal(deniedMissingOrigin.url, undefined);
  assert.deepEqual(await observed(), { created: 0, requests: [] });

  // 3) Disabling creation denies both the kept replay and a fresh call without exposing issue details.
  await install.changeVars(disabledVars);
  const deniedDisabledReplay = await directMcp.call('github_issue_submit', keptPayload);
  assert.equal(deniedDisabledReplay.result, 'issue_creation_held');
  assert.equal(deniedDisabledReplay.url, undefined);
  assert.equal(deniedDisabledReplay.repository, undefined);
  const deniedDisabledFresh = await directMcp.call('github_issue_submit', { ...validSubmit, request_id: madeUp('disabled-fresh-after') });
  assert.equal(deniedDisabledFresh.result, 'issue_creation_held');
  assert.equal(deniedDisabledFresh.url, undefined);
  assert.deepEqual(await observed(), { created: 0, requests: [] });

  // 4) Changing the configured repository (ID or name) denies the kept replay without exposing old issue details.
  await install.changeVars({ ...directVars, GITHUB_ISSUE_REPOSITORY_ID: '995' });
  const deniedChangedRepoId = await directMcp.call('github_issue_submit', keptPayload);
  assert.equal(deniedChangedRepoId.result, 'not_allowed');
  assert.equal(deniedChangedRepoId.url, undefined);
  assert.equal(deniedChangedRepoId.repository, undefined);
  await install.changeVars({ ...directVars, GITHUB_ISSUE_REPOSITORY: 'example-org/other-tasks' });
  const deniedChangedRepoName = await directMcp.call('github_issue_submit', keptPayload);
  assert.equal(deniedChangedRepoName.result, 'not_allowed');
  assert.equal(deniedChangedRepoName.url, undefined);
  assert.deepEqual(await observed(), { created: 0, requests: [] });

  // Restoring the exact grant and fixed repository restores authorized replay of the kept receipt.
  await install.changeVars(directVars);
  assert.deepEqual(await directMcp.call('github_issue_submit', keptPayload), createdIssue);
  assert.deepEqual(await observed(), { created: 0, requests: [] });

  // 5) Switching off, demoting, rotating token, or resetting password denies both kept replay and fresh calls immediately.
  assert.equal((await owner.call('agent_set', { agent: direct.id, on: false })).result, 'changed');
  const offReplay = await post(install, 'github_issue_submit', keptPayload, { authorization: `Bearer ${direct.token}` });
  assert.equal(offReplay.answer.result, 'switched_off');
  assert.equal(offReplay.answer.url, undefined);
  assert.equal((await owner.call('agent_set', { agent: direct.id, on: true })).result, 'changed');
  assert.equal((await owner.call('agent_set', { agent: direct.id, level: 'prepare' })).result, 'act_removed');
  const demotedReplay = await directMcp.call('github_issue_submit', keptPayload);
  assert.equal(demotedReplay.result, 'not_allowed');
  assert.equal(demotedReplay.url, undefined);
  const regranted = await owner.call('agent_set', { agent: direct.id, level: 'act' });
  assert.equal(regranted.result, 'act_granted');
  const newToken = String(regranted.token);
  assert.equal((await post(install, 'github_issue_submit', keptPayload, { authorization: `Bearer ${direct.token}` })).answer.result, 'not_signed_in');

  // Setup-code password reset lowers every Act agent to Prepare and blocks both kept replay and fresh submission.
  const resetCode = madeUp('reset-code');
  await install.changeSetupCode(resetCode);
  assert.equal((await owner.call('password_set', { code: resetCode, password: madeUp('owner-reset') })).result, 'set');
  const resetReplay = await post(install, 'github_issue_submit', keptPayload, { authorization: `Bearer ${newToken}` });
  assert.equal(resetReplay.answer.result, 'not_allowed');
  assert.equal(resetReplay.answer.url, undefined);
  assert.deepEqual(await observed(), { created: 0, requests: [] });
});

test('authorized named Act agent submits server-formatted issues via CLI, MCP, and alternate ingress with canonical permalink, privacy, concurrency, and mounted Brief readback', async (t) => {
  const install = await startInstall({ testEntry: GITHUB_ENTRY, vars: fictionalGitHubBindings });
  t.after(() => install.close());
  const owner = screen(install);
  assert.equal((await owner.call('password_set', { code: install.setupCode, password: madeUp('owner') })).result, 'set');
  const { matters } = await loadMadeUpBrief(await install.database(), 'you');
  const lumber = matters.lumber!;
  const water = matters.water!;
  const deposit = matters.deposit!;
  const permit = matters.permit!;
  const registration = matters.registration!;

  // Add a private Brief note and sensitive title wording that must stay inside Comms and never appear in GitHub requests, receipts, activity, or logs.
  const privateNote = 'PRIVATE-BRIEF-NOTE-412-DO-NOT-EXPORT';
  const originalSnippet = 'cedar decking delivered Tuesday';
  const lumberBefore = (await owner.call('matter_get', { matter: lumber })).matter as Matter;
  assert.equal((await owner.call('matter_edit', {
    matter: lumber, version: lumberBefore.version, notes: privateNote, due: '2026-12-28',
  })).result, 'changed');

  const direct = await makeAgent(owner, 'Brief triage agent', 'act');
  const peer = await makeAgent(owner, 'Secondary act agent', 'act');
  await install.changeVars({
    ...fictionalGitHubBindings,
    GITHUB_ISSUE_DIRECT_AGENT_IDS: direct.id,
    GITHUB_ISSUE_WORKSPACE_ORIGIN: CANONICAL_ORIGIN,
  });

  const home = newFolder('direct-submit-cli-home');
  const cli = cliFor(home);
  await cli.keep(install.origin, direct.token);
  await cli.keep(install.origin, peer.token);
  const bridge = await startBridge(home, direct.name);
  const directMcp = await agentConnection(install, direct.token);
  const peerMcp = await agentConnection(install, peer.token);
  t.after(async () => {
    await Promise.allSettled([bridge.close(), directMcp.close(), peerMcp.close()]);
  });

  const observed = async () => (await install.fetch(PROVIDER_PATH)).json() as Promise<Observed>;
  const mode = async (value: string) => assert.equal((await install.fetch(PROVIDER_PATH, { method: 'POST', body: value })).status, 204);

  // Authorized Act agent reads the full Brief and matter details through ordinary CLI and MCP handlers.
  const briefViaCli = await cli.call(namedArgs(direct.name, 'brief_list'));
  assert.equal(briefViaCli.result, 'brief');
  const detailViaMcp = await bridge.call('matter_get', { matter: lumber });
  assert.equal(detailViaMcp.result, 'matter');
  assert.ok(JSON.stringify(detailViaMcp).includes(originalSnippet));

  // Even if another agent already left a pending proposal on lumber, direct submit creates the one authoritative issue
  // and prevents the proposal from ever creating a duplicate.
  const competingProposal = await peerMcp.call('github_issue_propose', {
    matter: lumber, title: 'Peer draft on lumber', body: 'Should not duplicate.',
  });
  assert.equal(competingProposal.result, 'proposed');

  // 1. Submit lumber through the ordinary named CLI handler with constrained action + urgency.
  const cliRequestId = madeUp('cli-submit-lumber');
  const cliSubmitted = await cli.call(namedArgs(direct.name, 'github_issue_submit', {
    matter: lumber, action: 'pay', urgency: 'today', confirm: true, request_id: cliRequestId,
  }));
  assert.deepEqual(cliSubmitted, {
    result: 'issue_created',
    description: 'The GitHub issue was created.',
    matter: lumber,
    repository: REPO,
    repository_id: REPO_ID,
    number: 1,
    issue_id: 'I_synthetic_1',
    url: `https://github.com/${REPO}/issues/1`,
  });

  // Exact replay returns identical receipt with zero extra provider calls.
  const afterFirst = await observed();
  assert.equal(afterFirst.created, 1);
  assert.deepEqual(await cli.call(namedArgs(direct.name, 'github_issue_submit', {
    matter: lumber, action: 'pay', urgency: 'today', confirm: true, request_id: cliRequestId,
  })), cliSubmitted);
  assert.deepEqual(await observed(), afterFirst);

  // Fresh request ID on the same matter refuses duplicate creation and returns the durable link.
  const duplicateSubmit = await directMcp.call('github_issue_submit', {
    matter: lumber, action: 'review', confirm: true, request_id: madeUp('dup-lumber'),
  });
  assert.equal(duplicateSubmit.result, 'issue_already_attached');
  assert.equal(duplicateSubmit.matter, lumber);
  assert.equal(duplicateSubmit.url, `https://github.com/${REPO}/issues/1`);
  assert.deepEqual(await observed(), afterFirst);

  // Competing proposal approval on lumber is now refused without touching GitHub.
  assert.equal((await owner.call('github_issue_proposal_approve', {
    proposal: competingProposal.proposal, version: 1, repository: REPO, repository_id: REPO_ID, confirm: true,
  })).result, 'issue_already_attached');
  assert.deepEqual(await observed(), afterFirst);

  // Reusing cliRequestId for a different matter or different action is rejected with zero provider calls.
  assert.equal((await directMcp.call('github_issue_submit', {
    matter: water, action: 'pay', urgency: 'today', confirm: true, request_id: cliRequestId,
  })).result, 'request_id_reused');
  assert.equal((await directMcp.call('github_issue_submit', {
    matter: lumber, action: 'review', urgency: 'today', confirm: true, request_id: cliRequestId,
  })).result, 'request_id_reused');
  assert.deepEqual(await observed(), afterFirst);

  // 2. Submit water through an alternate ingress hostname (localhost instead of 127.0.0.1) and spoofed forwarded headers:
  // prove the emitted Brief permalink stays strictly on the server-owned canonical workspace origin!
  const localhostOrigin = install.origin.replace('127.0.0.1', 'localhost');
  const alternateIngress = await post(
    { origin: localhostOrigin, fetch: (u, init) => sendHere(new URL(u, localhostOrigin), init) },
    'github_issue_submit',
    { matter: water, action: 'schedule', confirm: true, request_id: madeUp('alt-ingress-water') },
    {
      authorization: `Bearer ${direct.token}`,
      'x-forwarded-host': 'spoofed.example.invalid',
      'x-forwarded-proto': 'https',
    },
  );
  assert.deepEqual(alternateIngress.answer, {
    result: 'issue_created',
    description: 'The GitHub issue was created.',
    matter: water,
    repository: REPO,
    repository_id: REPO_ID,
    number: 2,
    issue_id: 'I_synthetic_2',
    url: `https://github.com/${REPO}/issues/2`,
  });

  // 3. Concurrency: overlapping same-matter calls create one issue; overlapping same-request-ID cross-matter calls create one issue.
  await mode('race');
  const sameMatterRace = await Promise.all([
    bridge.call('github_issue_submit', { matter: deposit, action: 'confirm', urgency: 'this_week', confirm: true, request_id: madeUp('race-a') }),
    directMcp.call('github_issue_submit', { matter: deposit, action: 'follow_up', confirm: true, request_id: madeUp('race-b') }),
  ]);
  assert.equal(sameMatterRace.filter((r) => r.result === 'issue_created').length, 1);
  assert.equal(sameMatterRace.filter((r) => r.result === 'issue_unknown' || r.result === 'issue_already_attached').length, 1);
  assert.equal((await observed()).created, 3);

  const sharedRaceId = madeUp('cross-matter-race');
  const crossMatterRace = await Promise.all([
    directMcp.call('github_issue_submit', { matter: permit, action: 'follow_up', confirm: true, request_id: sharedRaceId }),
    directMcp.call('github_issue_submit', { matter: registration, action: 'review', confirm: true, request_id: sharedRaceId }),
  ]);
  assert.deepEqual(crossMatterRace.map((r) => r.result).sort(), ['issue_created', 'request_id_reused']);
  const wonCrossMatter = String(crossMatterRace.find((r) => r.result === 'issue_created')!.matter);
  assert.equal((await observed()).created, 4);
  await mode('normal');

  // 4. Exact server-formatted public payloads with canonical workspace permalink and strict privacy:
  // private notes, source snippets, matter titles, ingress hostnames, and tokens never enter GitHub payloads, tables, activity, or logs.
  const finalObserved = await observed();
  const createCalls = finalObserved.requests.filter(({ operation }) => operation === 'Create');
  assert.equal(createCalls.length, 4);
  const lumberRef = `Comms matter: ${CANONICAL_ORIGIN}/#/matter/${lumber}`;
  const waterRef = `Comms matter: ${CANONICAL_ORIGIN}/#/matter/${water}`;
  const depositRef = `Comms matter: ${CANONICAL_ORIGIN}/#/matter/${deposit}`;
  const lumberTitle = `Handle payment — Brief matter ${lumber} (due 2026-12-28)`;
  const waterTitle = `Schedule — Brief matter ${water}`;
  assert.deepEqual(createCalls[0]?.variables.input, {
    repositoryId: 'R_synthetic',
    title: lumberTitle,
    body: [
      'Action: Handle payment',
      'Category: Money',
      'Timing: Today',
      'Due: 2026-12-28',
      lumberRef,
      '',
      'Private notes, messages, and details remain in Diligent Communications. Open the authenticated Comms matter link above to review full context.',
    ].join('\n'),
  });
  assert.deepEqual(createCalls[1]?.variables.input, {
    repositoryId: 'R_synthetic',
    title: waterTitle,
    body: [
      'Action: Schedule',
      'Category: Money',
      waterRef,
      '',
      'Private notes, messages, and details remain in Diligent Communications. Open the authenticated Comms matter link above to review full context.',
    ].join('\n'),
  });
  assert.ok(String(createCalls[2]?.variables.input?.body).includes(depositRef));
  assert.ok(String(createCalls[3]?.variables.input?.body).includes(`Comms matter: ${CANONICAL_ORIGIN}/#/matter/${wonCrossMatter}`));
  assert.doesNotMatch(JSON.stringify(finalObserved), new RegExp(`${privateNote}|${originalSnippet}|Pellworth|localhost|127\\.0\\.0\\.1|spoofed\\.example\\.invalid`));

  const db = await install.database();
  const issueRows = (await db.prepare('SELECT * FROM effects_github_issues').all()).results;
  assert.doesNotMatch(JSON.stringify(issueRows), new RegExp(`${privateNote}|${originalSnippet}`));
  const activity = (await owner.call('activity_list', { limit: 100 })).entries as ActivityEntry[];
  assert.ok(activity.some((entry) => entry.who === direct.who && entry.operation === 'github_issue_submit' && entry.result === 'issue_created' && entry.on === `matter:${lumber}`));
  assert.doesNotMatch(JSON.stringify(activity), new RegExp(`${privateNote}|${originalSnippet}`));
  assert.doesNotMatch(install.logs(), new RegExp(`${privateNote}|${originalSnippet}|synthetic-provider-secret`));

  // 5. Handle Brief items (agent marks lumber Done via matter_done; owner marks water Waiting via matter_set_state).
  // Verify linked issues remain available via CLI, MCP, owner status, and the mounted Brief UI at desktop (1440px) and phone (390px) widths.
  const lumberLatest = (await bridge.call('matter_get', { matter: lumber })).matter as Matter;
  assert.equal((await bridge.call('matter_done', {
    matter: lumber, version: lumberLatest.version, request_id: madeUp('done-lumber'),
  })).result, 'changed');
  assert.equal((await owner.call('matter_set_state', { matter: water, to: 'waiting' })).result, 'changed');

  const lumberLinkAfterDone = await cli.call(namedArgs(direct.name, 'github_issue_link_status', { matter: lumber }));
  assert.equal(lumberLinkAfterDone.result, 'issue_link_status');
  assert.equal(lumberLinkAfterDone.matter, lumber);
  assert.equal(lumberLinkAfterDone.url, `https://github.com/${REPO}/issues/1`);

  const waterLinkAfterWaiting = await bridge.call('github_issue_link_status', { matter: water });
  assert.equal(waterLinkAfterWaiting.result, 'issue_link_status');
  assert.equal(waterLinkAfterWaiting.matter, water);
  assert.equal(waterLinkAfterWaiting.url, `https://github.com/${REPO}/issues/2`);

  // Mount the real Brief UI at desktop (1440px).
  const page = await mountScreen(install, owner, 1440);
  try {
    page.go('#/?show=history');
    await page.until(
      () => page.document.querySelector(`[data-row-issue="${lumber}"] .row-issue`) !== null,
      'handled lumber matter shows linked issue #1 in Brief history',
    );
    const historyBadge = page.document.querySelector(`[data-row-issue="${lumber}"] .row-issue`)!;
    assert.equal(historyBadge.textContent, '#1');
    await historyBadge.fire('click');
    await page.until(
      () => page.document.querySelector('[data-github-status] a')?.getAttribute('href') === `https://github.com/${REPO}/issues/1` &&
        page.document.querySelector('[data-github-issue-actions]') !== null,
      'Brief issue dialog reads back exact linked issue #1 after matter was handled',
    );
    assert.equal(page.document.querySelector('[id="github-issue-heading"]')?.textContent, 'GitHub issue');
    assert.ok(page.document.querySelector('[data-github-sync]')?.textContent.includes(lumberTitle));
    assert.ok(page.document.querySelector('[data-github-sync]')?.textContent.includes(lumberRef));
    await page.document.querySelector('[data-github-close]')!.fire('click');

    // Open handled lumber directly in ordinary Brief detail at 1440px: saved issue button stays visible beside Reopen without reopening.
    const lumberDoneBefore = (await owner.call('matter_get', { matter: lumber })).matter as Matter;
    page.go(`#/matter/${lumber}`);
    await page.until(
      () => page.document.querySelector('[data-panel-matter]')?.getAttribute('data-shows') === lumber &&
        page.document.querySelector('[data-panel-matter] [data-matter-issue]') !== null,
      'desktop handled ordinary detail shows saved GitHub issue #1 beside Reopen',
    );
    const desktopIssueBtn = page.document.querySelector('[data-panel-matter] [data-matter-issue]')!;
    assert.equal(desktopIssueBtn.textContent, 'GitHub issue #1');
    await desktopIssueBtn.fire('click');
    await page.until(
      () => page.document.querySelector('[data-github-status] a')?.getAttribute('href') === `https://github.com/${REPO}/issues/1` &&
        Boolean(page.document.querySelector('[data-github-sync]')?.textContent.includes(lumberRef)),
      'desktop handled detail issue button opens verified issue #1 with canonical Comms matter reference',
    );
    await page.document.querySelector('[data-github-close]')!.fire('click');
    const lumberDoneAfter = (await owner.call('matter_get', { matter: lumber })).matter as Matter;
    assert.equal(lumberDoneAfter.state, 'done');
    assert.equal(lumberDoneAfter.version, lumberDoneBefore.version);

    page.go('#/?show=waiting');
    await page.until(
      () => page.document.querySelector(`[data-row-issue="${water}"] .row-issue`) !== null,
      'waiting water matter shows linked issue #2 in Waiting',
    );
    const waitingBadge = page.document.querySelector(`[data-row-issue="${water}"] .row-issue`)!;
    assert.equal(waitingBadge.textContent, '#2');
    await waitingBadge.fire('click');
    await page.until(
      () => page.document.querySelector('[data-github-status] a')?.getAttribute('href') === `https://github.com/${REPO}/issues/2` &&
        page.document.querySelector('[data-github-issue-actions]') !== null,
      'Brief issue dialog reads back exact linked issue #2 in Waiting',
    );
    assert.ok(page.document.querySelector('[data-github-sync]')?.textContent.includes(waterTitle));
    assert.ok(page.document.querySelector('[data-github-sync]')?.textContent.includes(waterRef));
    await page.document.querySelector('[data-github-close]')!.fire('click');
    await page.idle();
    assert.deepEqual(page.failures, []);
  } finally {
    await page.close();
  }

  // Mount the real Brief UI at phone width (390px): mark deposit Done from ordinary detail and verify saved issue #3 stays visible and actionable without reopening.
  const phone = await mountScreen(install, owner, 390);
  try {
    phone.go(`#/matter/${deposit}`);
    await phone.until(
      () => phone.document.querySelector('[data-matter]')?.getAttribute('data-shows') === deposit &&
        phone.document.querySelector('[data-matter] .state-row .brief-done') !== null,
      'phone open deposit detail',
    );
    await phone.document.querySelector('[data-matter] .state-row .brief-done')!.fire('click');
    await phone.until(
      () => phone.document.querySelector('[data-matter] [data-reopen]') !== null &&
        phone.document.querySelector('[data-matter] [data-matter-issue]') !== null,
      'phone handled deposit detail shows Reopen and GitHub issue #3 after Done transition',
    );
    const phoneDoneBefore = (await owner.call('matter_get', { matter: deposit })).matter as Matter;
    assert.equal(phoneDoneBefore.state, 'done');
    const phoneIssueBtn = phone.document.querySelector('[data-matter] [data-matter-issue]')!;
    assert.equal(phoneIssueBtn.textContent, 'GitHub issue #3');
    assert.equal(phone.document.querySelector('[data-matter-back]')?.getAttribute('href'), '#/');
    await phoneIssueBtn.fire('click');
    await phone.until(
      () => phone.document.querySelector('[data-github-status] a')?.getAttribute('href') === `https://github.com/${REPO}/issues/3` &&
        Boolean(phone.document.querySelector('[data-github-sync]')?.textContent.includes(depositRef)),
      'phone handled detail issue button opens verified issue #3 with canonical Comms matter reference',
    );
    await phone.document.querySelector('[data-github-close]')!.fire('click');
    const phoneDoneAfter = (await owner.call('matter_get', { matter: deposit })).matter as Matter;
    assert.equal(phoneDoneAfter.state, 'done');
    assert.equal(phoneDoneAfter.version, phoneDoneBefore.version);
    await phone.idle();
    assert.deepEqual(phone.failures, []);
  } finally {
    await phone.close();
  }
});

test('refused request stays truthful, lost provider response survives real on-disk Host restart with persistent provider, and recovery ties receipts to the owning claim', async (t) => {
  const folder = newFolder('direct-submit-restart');
  const setupCode = madeUp('restart-setup');
  const ownerPassword = madeUp('restart-owner');
  const signInKey = madeUpKey();

  const provider = await startInstall({ testEntry: GITHUB_ENTRY, vars: fictionalGitHubBindings });
  let host: Awaited<ReturnType<typeof startInstallOnDisk>> | undefined;
  const stopHost = async () => {
    const current = host;
    host = undefined;
    if (current !== undefined) await current.close();
  };
  const startHost = async (vars: Readonly<Record<string, string>> = {}) => {
    host = await startInstallOnDisk(folder, setupCode, RESTART_ENTRY, signInKey, vars);
    assert.equal((await host.fetch('/__test/northbank-github-provider', { method: 'POST', body: provider.origin })).status, 204);
    return host;
  };
  t.after(async () => {
    await stopHost();
    await provider.close();
  });

  const mode = async (value: string) => assert.equal((await provider.fetch(PROVIDER_PATH, { method: 'POST', body: value })).status, 204);
  const observed = async () => (await provider.fetch(PROVIDER_PATH)).json() as Promise<Observed>;

  // Boot 1: initialize owner, Brief matters on disk, and named Act agent to obtain its durable ID.
  const boot1 = await startHost();
  const owner1 = screen(boot1);
  assert.equal((await owner1.call('password_set', { code: setupCode, password: ownerPassword })).result, 'set');
  const { getPlatformProxy } = await import('wrangler');
  const proxy = await getPlatformProxy<{ DB: Database }>({
    configPath: path.join(REPOSITORY, 'wrangler.jsonc'),
    envFiles: [path.join(newFolder('no-secrets'), '.env')],
    persist: { path: path.join(folder, 'v3') },
    remoteBindings: false,
  });
  let matter: string;
  try {
    const brief = await loadMadeUpBrief(proxy.env.DB, 'you');
    matter = brief.matters.lumber!;
  } finally {
    await proxy.dispose();
  }
  const direct = await makeAgent(owner1, 'Restart direct agent', 'act');
  await stopHost();

  // Boot 2: enable GITHUB_ISSUE_DIRECT_AGENT_IDS and canonical GITHUB_ISSUE_WORKSPACE_ORIGIN.
  const directVars = {
    GITHUB_ISSUE_DIRECT_AGENT_IDS: direct.id,
    GITHUB_ISSUE_WORKSPACE_ORIGIN: CANONICAL_ORIGIN,
  };
  const boot2 = await startHost(directVars);
  const mcp2 = await agentConnection(boot2, direct.token);

  // 1. Definitive provider refusal releases the matter claim and is kept truthfully for refusedId.
  await mode('refused');
  const refusedId = madeUp('restart-refused');
  const refusedInput = { matter, action: 'review', confirm: true, request_id: refusedId };
  const refused = await mcp2.call('github_issue_submit', refusedInput);
  assert.equal(refused.result, 'issue_refused');
  assert.equal((await observed()).created, 0);
  // Exact replay of the refused request returns kept issue_refused with zero extra provider calls.
  const afterRefused = await observed();
  assert.equal((await mcp2.call('github_issue_submit', refusedInput)).result, 'issue_refused');
  assert.deepEqual(await observed(), afterRefused);
  // Reusing the refused request ID with a different payload is rejected.
  assert.equal((await mcp2.call('github_issue_submit', {
    matter, action: 'pay', confirm: true, request_id: refusedId,
  })).result, 'request_id_reused');

  // 2. Transient unverified preflight releases the matter claim without keeping a refusal.
  await mode('public_at_preflight');
  const transientId = madeUp('restart-transient');
  const transientInput = { matter, action: 'confirm', confirm: true, request_id: transientId };
  assert.equal((await mcp2.call('github_issue_submit', transientInput)).result, 'issue_destination_unverified');
  assert.equal((await observed()).created, 0);

  // 3. Different authorized request creates issue #1 with a lost provider response.
  await mode('lost');
  const lostRequestId = madeUp('restart-lost-submit');
  const submitInput = {
    matter,
    action: 'pay',
    urgency: 'today',
    confirm: true,
    request_id: lostRequestId,
  };
  const unknown = await mcp2.call('github_issue_submit', submitInput);
  assert.equal(unknown.result, 'issue_unknown');
  assert.equal(unknown.recoverable, true);
  assert.equal((await observed()).created, 1);

  // Repeating before restart (owning ID or other ID) creates zero duplicate issues, and refusedId stays truthfully issue_refused.
  assert.equal((await mcp2.call('github_issue_submit', submitInput)).result, 'issue_unknown');
  assert.equal((await mcp2.call('github_issue_submit', { ...submitInput, request_id: madeUp('before-restart-retry') })).result, 'issue_unknown');
  assert.equal((await mcp2.call('github_issue_submit', refusedInput)).result, 'issue_refused');
  assert.equal((await observed()).created, 1);
  await mcp2.close();
  await stopHost();

  // Boot 3: real on-disk Host restart on a different ephemeral port preserves the open claim, kept refusal, and persistent provider state with zero reseeding.
  await mode('normal');
  const boot3 = await startHost(directVars);
  assert.notEqual(boot3.origin, boot2.origin);
  const owner3 = screen(boot3);
  assert.equal((await owner3.call('sign_in', { password: ownerPassword })).result, 'signed_in');
  const mcp3 = await agentConnection(boot3, direct.token);
  t.after(() => mcp3.close());

  // Repeating after restart STILL returns issue_unknown with zero additional GitHub creates.
  assert.equal((await mcp3.call('github_issue_submit', submitInput)).result, 'issue_unknown');
  assert.equal((await mcp3.call('github_issue_submit', { ...submitInput, request_id: madeUp('after-restart-retry') })).result, 'issue_unknown');
  assert.equal((await mcp3.call('github_issue_submit', refusedInput)).result, 'issue_refused');
  assert.equal((await observed()).created, 1);

  // Owner recovers once via existing lookup + attach against the persistent provider (no reseeding).
  const expectedTitle = `Handle payment — Brief matter ${matter}`;
  const lookup = await owner3.call('github_issue_lookup', { matter, number: 1 });
  assert.equal(lookup.result, 'issue_found');
  assert.equal(lookup.title, expectedTitle);
  const attached = await owner3.call('github_issue_attach', {
    matter, number: lookup.number, issue_id: lookup.issue_id, confirm: true,
  });
  assert.equal(attached.result, 'issue_attached');
  assert.equal(attached.number, 1);

  // After recovery:
  // - durable link is readable via github_issue_link_status
  // - exact replay of the OWNING lostRequestId resolves to issue_created (and is kept)
  // - exact replay of the earlier REFUSED refusedId stays truthfully issue_refused (never claims issue #1!)
  // - exact replay of the earlier TRANSIENT transientId returns issue_already_attached (never claims issue #1 as issue_created!)
  // - a fresh request ID returns issue_already_attached
  // - all with zero extra provider creates!
  const expectedUrl = `https://github.com/${REPO}/issues/1`;
  const linkStatus = await mcp3.call('github_issue_link_status', { matter });
  assert.equal(linkStatus.result, 'issue_link_status');
  assert.equal(linkStatus.matter, matter);
  assert.equal(linkStatus.url, expectedUrl);

  const replayedOwner = await mcp3.call('github_issue_submit', submitInput);
  assert.equal(replayedOwner.result, 'issue_created');
  assert.equal(replayedOwner.matter, matter);
  assert.equal(replayedOwner.url, expectedUrl);
  assert.equal(replayedOwner.number, 1);
  assert.equal(replayedOwner.issue_id, lookup.issue_id);
  // Repeating the now-kept owning reply returns identical receipt with zero extra calls.
  assert.deepEqual(await mcp3.call('github_issue_submit', submitInput), replayedOwner);

  const replayedRefused = await mcp3.call('github_issue_submit', refusedInput);
  assert.equal(replayedRefused.result, 'issue_refused');
  assert.equal(replayedRefused.url, undefined);
  assert.equal(replayedRefused.number, undefined);

  const replayedTransient = await mcp3.call('github_issue_submit', transientInput);
  assert.equal(replayedTransient.result, 'issue_already_attached');
  assert.equal(replayedTransient.matter, matter);
  assert.equal(replayedTransient.url, expectedUrl);

  const freshAfterRecovery = await mcp3.call('github_issue_submit', {
    ...submitInput, request_id: madeUp('fresh-after-recovery'),
  });
  assert.equal(freshAfterRecovery.result, 'issue_already_attached');
  assert.equal(freshAfterRecovery.matter, matter);
  assert.equal(freshAfterRecovery.url, expectedUrl);

  const finalObserved = await observed();
  assert.equal(finalObserved.created, 1);
  const restartCreates = finalObserved.requests.filter(({ operation }) => operation === 'Create');
  assert.equal(restartCreates.length, 2); // 1 refused + 1 created
  assert.deepEqual(restartCreates[1]?.variables.input, {
    repositoryId: 'R_synthetic',
    title: expectedTitle,
    body: [
      'Action: Handle payment',
      'Category: Money',
      'Timing: Today',
      `Comms matter: ${CANONICAL_ORIGIN}/#/matter/${matter}`,
      '',
      'Private notes, messages, and details remain in Diligent Communications. Open the authenticated Comms matter link above to review full context.',
    ].join('\n'),
  });
});
