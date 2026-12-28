import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/client/stdio';
import type { Agent } from '../../../contracts/agent.ts';
import type { Matter } from '../../../contracts/matter.ts';
import { isAnswer } from '../../../contracts/operation.ts';
import type { Answer } from '../../../contracts/operation.ts';
import { madeUpBrief, loadMadeUpBrief } from '../../brief/test/helpers/made-up.ts';
import { BRIDGE_COMMAND, run as runCli } from '../../cli/src/diligent.ts';
import { effectsTables } from '../../effects/src/fence.ts';
import { githubIssueProposalStep } from '../../effects/src/github-issues.ts';
import { replyRecoveryPrivacyStep } from '../../effects/src/reply-recovery.ts';
import { THIS_PC } from '../../host/src/addresses.ts';
import { PART_TABLES } from '../../host/src/parts.ts';
import { fictionalGitHubBindings } from '../../host/test/helpers/github-entry.ts';
import { madeUp, madeUpKey, newFolder, REPOSITORY, sendHere, startInstall, startInstallOnDisk } from '../../host/test/helpers/local-install.ts';
import type { Database } from '../../host/test/helpers/local-install.ts';
import { agentConnection, screen } from '../../host/test/helpers/ways.ts';
import type { Reachable, Screen } from '../../host/test/helpers/ways.ts';
import { openStore } from '../../store/src/store.ts';
import { openPage } from './helpers/stand-in-page.ts';
import type { PageNode } from './helpers/stand-in-page.ts';

const PUBLIC_FOLDER = path.join(REPOSITORY, 'modules/app/public');
const CLI_BIN = path.join(REPOSITORY, 'modules/cli/src/bin.ts');
const GITHUB_ENTRY = 'modules/host/test/helpers/github-entry.ts';
const RESTART_ENTRY = 'modules/app/test/helpers/northbank-github-sync-entry.ts';
const PROVIDER_PATH = '/__test/github';
const REPO = fictionalGitHubBindings.GITHUB_ISSUE_REPOSITORY;
const REPO_ID = Number(fictionalGitHubBindings.GITHUB_ISSUE_REPOSITORY_ID);

type ProviderCall = { operation: string; variables: { input?: Record<string, unknown> } };
type Observed = { created: number; requests: ProviderCall[] };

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

async function startBridge(home: string, agent: string) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [CLI_BIN, BRIDGE_COMMAND, '--agent', agent],
    env: { ...getDefaultEnvironment(), DILIGENT_HOME: home },
    stderr: 'pipe',
  });
  const client = new Client({ name: 'test-mounted-proposal-agent', version: '1' });
  await client.connect(transport);
  return {
    pid: transport.pid,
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

async function mountScreen(install: Reachable, owner: Screen, options: { width: number; hash?: string }) {
  const shell = await install.fetch('/');
  assert.equal(shell.status, 200);
  const html = await shell.text();
  assert.equal(html, readFileSync(path.join(PUBLIC_FOLDER, 'index.html'), 'utf8'), 'served index.html matches public/index.html');
  const asset = await install.fetch('/app.js');
  assert.equal(asset.status, 200);
  assert.equal(await asset.text(), readFileSync(path.join(PUBLIC_FOLDER, 'app.js'), 'utf8'), 'served app.js matches public/app.js');

  const storedWrites: { store: string; key: string; value: string }[] = [];
  const makeStorage = (name: string) => {
    const map = new Map<string, string>();
    return {
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => {
        storedWrites.push({ store: name, key: String(key), value: String(value) });
        map.set(String(key), String(value));
      },
      removeItem: (key: string) => { map.delete(String(key)); },
      clear: () => { map.clear(); },
    };
  };
  const width = options.width;
  const page = await openPage({
    html,
    script: pathToFileURL(path.join(PUBLIC_FOLDER, 'app.js')),
    hash: options.hash ?? '#/',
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
      localStorage: makeStorage('localStorage'),
      sessionStorage: makeStorage('sessionStorage'),
      innerWidth: width,
    },
  });
  const find = (selector: string) => page.document.querySelector(selector);
  const q = (selector: string) => {
    const node = find(selector);
    assert.ok(node, selector);
    return node;
  };
  const button = (selector: string) => q(selector) as PageNode & { disabled?: boolean };
  const click = (selector: string) => q(selector).fire('click');
  const detailSelector = (matter: string) => width >= 1152
    ? `[data-panel-matter][data-shows="${matter}"]`
    : `[data-matter][data-shows="${matter}"]`;

  async function openMatterIssue(matter: string) {
    page.go(`#/matter/${matter}`);
    const detail = detailSelector(matter);
    await page.until(() => find(`${detail} [data-more-anchor]`) !== null, `the selected Brief matter ${matter}`);
    await click(`${detail} [data-more-anchor]`);
    await q('[id="more"]').fire('click', { target: q('[data-more="github"]') });
  }

  function wireNumericInput(input: PageNode) {
    Object.defineProperties(input, {
      valueAsNumber: { get: () => Number(input.value), configurable: true },
      reportValidity: { value: () => /^[1-9]\d*$/.test(input.value), configurable: true },
    });
  }

  async function typeProposal(titleText: string, bodyText: string) {
    const title = q('[id="github-issue"] [name="title"]');
    const body = q('[id="github-issue"] [name="body"]');
    title.value = titleText;
    await title.fire('input');
    body.value = bodyText;
    await body.fire('input');
  }

  return { page, find, q, button, click, openMatterIssue, wireNumericInput, typeProposal, storedWrites };
}

test('joined mounted Brief proposal workflow across CLI, MCP, desktop, phone, stale reconciliation, recovery, restart and linked receipt handoff', { timeout: 180_000 }, async (t) => {
  const provider = await startInstall({ testEntry: GITHUB_ENTRY, vars: fictionalGitHubBindings });
  let host: Awaited<ReturnType<typeof startInstallOnDisk>> | undefined;
  let providerClosed = false;
  t.after(async () => {
    try { await host?.close(); } finally { if (!providerClosed) await provider.close(); }
  });

  const providerRequest = (suffix = '', init?: { method?: string; body?: string }) => provider.arriveAt(
    new URL(PROVIDER_PATH + suffix, provider.origin).href,
    { ...init, signal: AbortSignal.timeout(12_000) },
  );
  const observed = async (): Promise<Observed> => {
    const response = await providerRequest();
    assert.equal(response.status, 200);
    return response.json() as Promise<Observed>;
  };
  const remote = async (body: string) => {
    assert.equal((await providerRequest('', { method: 'POST', body })).status, 204);
  };
  const mutations = async () => (await observed()).requests.filter(({ operation }) => ['Create', 'EditIssue', 'AddComment', 'ChangeIssueMember'].includes(operation));

  const folder = newFolder('joined-proposal-restart');
  const setupCode = madeUp('setup');
  const password = madeUp('password');
  const signInKey = madeUpKey();

  async function proveClosed(origin: string) {
    await assert.rejects(sendHere(origin, { signal: AbortSignal.timeout(2_000) }), (error: unknown) => {
      assert.ok(error instanceof TypeError);
      assert.equal((error.cause as NodeJS.ErrnoException).code, 'ECONNREFUSED');
      return true;
    });
  }

  async function startHost() {
    host = await startInstallOnDisk(folder, setupCode, RESTART_ENTRY, signInKey);
    assert.equal((await host.fetch('/__test/northbank-github-provider', { method: 'POST', body: provider.origin })).status, 204);
    return host;
  }

  async function stopHost() {
    assert.ok(host);
    const origin = host.origin;
    await host.close();
    host = undefined;
    await proveClosed(origin);
  }

  // Seed a pre-proposal on-disk store at the exact prior 122-step Host baseline
  // (including replyRecoveryPrivacyStep at effects:28 and both privacy triggers)
  // containing Brief matters and an already-linked issue receipt on deposit,
  // then let the normal Host upgrade it additively (applying effects:29 and 30).
  await remote('remote issue 25 Existing porch deposit issue');
  const { getPlatformProxy } = await import('wrangler');
  const seedProxy = await getPlatformProxy<{ DB: Database }>({
    configPath: path.join(REPOSITORY, 'wrangler.jsonc'),
    envFiles: [path.join(newFolder('no-secrets'), '.env')],
    persist: { path: path.join(folder, 'v3') },
    remoteBindings: false,
  });
  let matters: ReturnType<typeof madeUpBrief>['matters'];
  try {
    const releasedEffects = [...effectsTables.steps.slice(0, 27), replyRecoveryPrivacyStep];
    // Brief's own steps after the released baseline are the Done change and the
    // agent authority, which this baseline does not have yet.
    const preProposalParts = PART_TABLES.map((part) => {
      if (part.part === 'effects') return { ...part, steps: releasedEffects };
      if (part.part === 'brief') return { ...part, steps: part.steps.slice(0, 11) };
      if (part.part === 'sources') return { ...part, steps: part.steps.slice(0, 38) };
      return part;
    });
    assert.equal(preProposalParts.reduce((sum, part) => sum + part.steps.length, 0), 122);
    assert.equal(PART_TABLES.find((part) => part.part === 'effects')!.steps.indexOf(githubIssueProposalStep), 28);
    const preStore = await openStore(seedProxy.env.DB as unknown as D1Database, preProposalParts);
    const triggers = (await seedProxy.env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name IN ('effects_reply_recovery_disconnect', 'effects_reply_recovery_reset') ORDER BY name",
    ).all<{ name: string }>()).results.map((row) => row.name);
    assert.deepEqual(triggers, ['effects_reply_recovery_disconnect', 'effects_reply_recovery_reset']);
    assert.equal(
      (await seedProxy.env.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effects_github_issue_proposals'").all()).results.length,
      0,
    );
    const brief = madeUpBrief('you', new Date());
    assert.equal(await preStore.land(brief.writes), 'landed');
    matters = brief.matters;
    const at = new Date().toISOString();
    assert.equal(await preStore.land([{
      sql: `INSERT INTO effects_github_issues (matter, repository, repository_id, repository_node, attempt, claimed_at, number, created_at, issue_node, linked_existing)
            VALUES (?, ?, ?, 'R_synthetic', 'pre-upgrade-link', ?, 25, ?, 'I_synthetic_25', 1)`,
      values: [matters.deposit!, REPO, REPO_ID, at, at],
    }]), 'landed');
  } finally {
    await seedProxy.dispose();
  }

  const first = await startHost();
  const owner = screen(first);
  assert.equal((await owner.call('password_set', { code: setupCode, password })).result, 'set');

  const lumber = matters.lumber!;
  const water = matters.water!;
  const sealant = matters.sealant!;
  const deposit = matters.deposit!;
  const registration = matters.registration!;

  const privateNote = 'PRIVATE-BRIEF-NOTE-842-STAY-LOCAL gate code 8821';
  const beforeLumber = (await owner.call('matter_get', { matter: lumber })).matter as Matter;
  assert.equal((await owner.call('matter_edit', { matter: lumber, version: beforeLumber.version, notes: privateNote })).result, 'changed');
  const lumberSnapshot = await owner.call('matter_get', { matter: lumber });
  const originalSnippet = 'cedar decking delivered Tuesday';
  assert.ok(JSON.stringify(lumberSnapshot).includes(originalSnippet));

  // Create named agents and verify permission denials via CLI and MCP before any proposals exist.
  const business = await makeAgent(owner, 'Business agent', 'act');
  const peer = await makeAgent(owner, 'Peer act agent', 'act');
  const reader = await makeAgent(owner, 'Read agent', 'read');
  const preparer = await makeAgent(owner, 'Prepare agent', 'prepare');

  const home = newFolder('joined-cli-home');
  const cli = cliFor(home);
  await cli.keep(first.origin, business.token);
  await cli.keep(first.origin, peer.token);
  await cli.keep(first.origin, reader.token);

  const bridge = await startBridge(home, business.name);
  const directMcp = await agentConnection(first, business.token);
  const peerMcp = await agentConnection(first, peer.token);
  const readerMcp = await agentConnection(first, reader.token);
  const preparerMcp = await agentConnection(first, preparer.token);
  let bridgeClosed = false;
  const closeBridge = async () => {
    if (bridgeClosed) return;
    bridgeClosed = true;
    await bridge.close();
  };
  t.after(async () => {
    await Promise.allSettled([closeBridge(), directMcp.close(), peerMcp.close(), readerMcp.close(), preparerMcp.close()]);
  });

  const anonymous = screen(first);
  const lumberDraft = {
    matter: lumber,
    title: 'Confirm lumber invoice 2093 schedule',
    body: 'Verify delivery slot and confirm invoice total.',
    request_id: madeUp('propose-lumber'),
  };
  assert.equal((await anonymous.call('github_issue_propose', lumberDraft)).result, 'not_signed_in');
  assert.equal((await anonymous.call('github_issue_proposal_list')).result, 'not_signed_in');
  for (const denied of [readerMcp, preparerMcp]) {
    assert.equal((await denied.call('github_issue_propose', lumberDraft)).result, 'not_allowed');
    assert.equal((await denied.call('github_issue_proposal_list')).result, 'not_allowed');
    assert.equal((await denied.call('github_issue_proposal_get', { proposal: '0'.repeat(32) })).result, 'not_allowed');
  }
  assert.equal((await cli.call(namedArgs(reader.name, 'github_issue_propose', lumberDraft))).result, 'not_allowed');

  // Business agent creates proposals via named Act CLI and MCP bridge without touching GitHub.
  const proposedLumber = await cli.call(namedArgs(business.name, 'github_issue_propose', lumberDraft));
  assert.equal(proposedLumber.result, 'proposed');
  const lumberProposal = String(proposedLumber.proposal);
  assert.deepEqual(await bridge.call('github_issue_propose', lumberDraft), proposedLumber);
  assert.deepEqual(await directMcp.call('github_issue_propose', lumberDraft), proposedLumber);
  assert.deepEqual(
    await cli.call(namedArgs(business.name, 'github_issue_proposal_get', { proposal: lumberProposal })),
    await bridge.call('github_issue_proposal_get', { proposal: lumberProposal }),
  );
  // Peer Act agent cannot read or edit Business agent's proposal; Business agent cannot approve or dismiss.
  assert.equal((await peerMcp.call('github_issue_proposal_get', { proposal: lumberProposal })).result, 'not_allowed');
  assert.equal((await cli.call(namedArgs(peer.name, 'github_issue_proposal_get', { proposal: lumberProposal }))).result, 'not_allowed');
  assert.equal((await cli.call(namedArgs(business.name, 'github_issue_proposal_approve', {
    proposal: lumberProposal, version: 1, repository: REPO, repository_id: REPO_ID, confirm: true,
  }))).result, 'not_allowed');
  assert.equal((await bridge.call('github_issue_proposal_approve', {
    proposal: lumberProposal, version: 1, repository: REPO, repository_id: REPO_ID, confirm: true,
    request_id: madeUp('agent-approve'),
  })).result, 'not_allowed');
  assert.equal((await directMcp.call('github_issue_proposal_dismiss', { proposal: lumberProposal })).result, 'not_allowed');

  const proposedWater = await bridge.call('github_issue_propose', {
    matter: water, title: 'Confirm water main inspection slot', body: 'Coordinate inspection window.',
    request_id: madeUp('propose-water'),
  });
  assert.equal(proposedWater.result, 'proposed');
  const waterProposal = String(proposedWater.proposal);

  const proposedSealant = await directMcp.call('github_issue_propose', {
    matter: sealant, title: 'Draft sealant task to dismiss', body: 'Temporary agent draft.',
  });
  assert.equal(proposedSealant.result, 'proposed');

  const proposedRegistration = await bridge.call('github_issue_propose', {
    matter: registration, title: 'Renew utility trailer registration', body: 'Initial draft that provider refuses before restart.',
    request_id: madeUp('propose-registration'),
  });
  assert.equal(proposedRegistration.result, 'proposed');
  const registrationProposal = String(proposedRegistration.proposal);

  // Pre-existing saved link on deposit rejects new proposals.
  assert.equal((await bridge.call('github_issue_propose', {
    matter: deposit, title: 'Should not propose on linked matter', body: '', request_id: madeUp('propose-deposit'),
  })).result, 'issue_already_attached');
  assert.deepEqual(await observed(), { created: 25, requests: [] });

  // Desktop mounted screen (1440px): preview, unsaved-edit guard, private edit, stale edit reconciliation,
  // stale approval reconciliation, explicit approval, dismiss -> stock create, and prefer existing link.
  let approvedReceipt: Answer | undefined;
  const desktop = await mountScreen(first, owner, { width: 1440 });
  try {
    const { page, q, button, find, click, openMatterIssue, typeProposal, storedWrites } = desktop;
    const dialog = q('[id="github-issue"]');
    const heading = q('[id="github-issue-heading"]');
    const dest = q('[data-github-destination]');
    const status = q('[data-github-status]');
    const sync = q('[data-github-sync]');
    const title = q('[id="github-issue"] [name="title"]');
    const body = q('[id="github-issue"] [name="body"]');
    const saveBtn = button('[data-github-proposal-save]');
    const dismissBtn = button('[data-github-proposal-dismiss]');
    const confirmBtn = button('[data-github-confirm]');
    const linkExistingBtn = button('[data-github-link-existing]');

    // Observe the truthful Host response for github_issue_proposal_approve without altering it.
    page.rewrite('github_issue_proposal_approve', (answer) => {
      if (isAnswer(answer) && answer.result === 'issue_created') approvedReceipt = answer;
      return answer;
    }, { times: Infinity });

    await openMatterIssue(lumber);
    await page.until(() => heading.textContent === 'GitHub issue proposal' && !saveBtn.hidden, 'pending proposal preview');
    assert.equal(dialog.open, true);
    assert.equal(dest.textContent, `Private destination · ${REPO} (ID ${REPO_ID}) · Version 1`);
    assert.equal(title.value, lumberDraft.title);
    assert.equal(body.value, lumberDraft.body);
    assert.equal(saveBtn.disabled, true);
    assert.equal(confirmBtn.hidden, false);
    assert.equal(confirmBtn.disabled, false);
    assert.equal(dismissBtn.hidden, false);
    assert.equal(linkExistingBtn.hidden, false);
    assert.ok(page.requests.some(({ operation }) => operation === 'github_issue_proposal_list'));
    assert.ok(page.requests.some(({ operation, input }) => operation === 'github_issue_proposal_get' && (input as Record<string, unknown>).proposal === lumberProposal));
    assert.deepEqual(await mutations(), []);

    // Unsaved edits disable Create GitHub issue so edits are never silently approved.
    await typeProposal('Owner edited lumber invoice 2093', 'Shared task: verify delivery slot and total.');
    assert.equal(saveBtn.disabled, false);
    assert.equal(confirmBtn.disabled, true);
    assert.match(sync.textContent, /Save draft edits privately before creating/);
    await click('[data-github-confirm]');
    assert.equal(page.requests.some(({ operation }) => operation === 'github_issue_proposal_approve'), false);

    // Save draft privately (v1 -> v2) without contacting GitHub; displayed version updates from result.
    await click('[data-github-proposal-save]');
    await page.until(() => dest.textContent.includes('Version 2') && !confirmBtn.disabled, 'saved private draft v2');
    assert.match(status.textContent, /Draft saved privately as version 2/);
    assert.equal(saveBtn.disabled, true);
    assert.deepEqual(await mutations(), []);

    // Stale edit: owner edits locally while Business agent updates server v2 -> v3.
    const ownerStaleTitle = 'Owner stale edit on lumber 2093';
    const ownerStaleBody = 'Keep this owner edit visible until reconciled.';
    await typeProposal(ownerStaleTitle, ownerStaleBody);
    const agentV3 = await bridge.call('github_issue_proposal_edit', {
      proposal: lumberProposal, version: 2, title: 'Agent v3 lumber title', body: 'Agent v3 lumber body.',
      request_id: madeUp('agent-v3'),
    });
    assert.equal(agentV3.result, 'edited');
    assert.equal(agentV3.version, 3);

    await click('[data-github-proposal-save]');
    await page.until(() => find('[data-github-proposal-conflict]') !== null, 'stale edit conflict panel');
    // Stale edit MUST remain visible in the inputs until user explicitly chooses how to reconcile it.
    assert.equal(title.value, ownerStaleTitle);
    assert.equal(body.value, ownerStaleBody);
    assert.equal(confirmBtn.disabled, true);
    assert.equal(saveBtn.hidden, true);
    assert.match(sync.textContent, /Version 3/);
    assert.match(sync.textContent, /Agent v3 lumber title/);
    assert.match(sync.textContent, /Agent v3 lumber body\./);
    assert.deepEqual(await mutations(), []);

    // Owner explicitly chooses to save their preserved edits as version 4 (privately, still zero GitHub calls).
    await click('[data-github-proposal-save-over]');
    await page.until(() => dest.textContent.includes('Version 4') && find('[data-github-proposal-conflict]') === null, 'reconciled draft v4');
    assert.equal(title.value, ownerStaleTitle);
    assert.equal(body.value, ownerStaleBody);
    assert.equal(confirmBtn.disabled, false);
    assert.deepEqual(await mutations(), []);

    // Stale approval: Business agent updates server v4 -> v5; owner's approve on v4 is refused and not resubmitted.
    const agentV5Title = 'Approved lumber invoice 2093 follow-up';
    const agentV5Body = 'Shared follow-up: confirm Tuesday delivery and invoice total.';
    const agentV5 = await cli.call(namedArgs(business.name, 'github_issue_proposal_edit', {
      proposal: lumberProposal, version: 4, title: agentV5Title, body: agentV5Body,
      request_id: madeUp('agent-v5'),
    }));
    assert.equal(agentV5.result, 'edited');
    assert.equal(agentV5.version, 5);

    const approveCallsBeforeStale = page.requests.filter(({ operation }) => operation === 'github_issue_proposal_approve').length;
    await click('[data-github-confirm]');
    await page.until(() => find('[data-github-proposal-load-latest]') !== null, 'stale approval reconciliation panel');
    assert.equal(page.requests.filter(({ operation }) => operation === 'github_issue_proposal_approve').length, approveCallsBeforeStale + 1);
    assert.equal(confirmBtn.disabled, true);
    assert.equal(title.value, ownerStaleTitle);
    assert.match(sync.textContent, /Version 5/);
    assert.match(sync.textContent, new RegExp(agentV5Title));
    assert.deepEqual(await mutations(), []);
    // Attempting to click disabled Create does not resubmit rejected v4.
    await click('[data-github-confirm]');
    assert.equal(page.requests.filter(({ operation }) => operation === 'github_issue_proposal_approve').length, approveCallsBeforeStale + 1);

    // Owner explicitly loads saved version 5, verifies displayed version & repository ID, then approves.
    await click('[data-github-proposal-load-latest]');
    await page.until(() => dest.textContent === `Private destination · ${REPO} (ID ${REPO_ID}) · Version 5` && !confirmBtn.disabled, 'loaded v5');
    assert.equal(title.value, agentV5Title);
    assert.equal(body.value, agentV5Body);
    assert.deepEqual(await mutations(), []);

    await click('[data-github-confirm]');
    await page.until(() => find('[data-github-issue-actions]') !== null, 'verified linked issue after explicit approval');
    assert.ok(approvedReceipt);
    assert.equal(approvedReceipt.matter, lumber);
    assert.equal(approvedReceipt.version, 5);
    assert.equal(approvedReceipt.number, 26);
    assert.equal(approvedReceipt.url, `https://github.com/${REPO}/issues/26`);
    assert.equal(q('[data-github-status] a').getAttribute('href'), `https://github.com/${REPO}/issues/26`);
    assert.match(sync.textContent, /Open on GitHub/);

    // Verify exactly one Create mutation hit the provider with only the approved title and body.
    const afterLumberApprove = await observed();
    const createCalls = afterLumberApprove.requests.filter(({ operation }) => operation === 'Create');
    assert.equal(createCalls.length, 1);
    assert.deepEqual(createCalls[0]!.variables.input, {
      repositoryId: 'R_synthetic',
      title: agentV5Title,
      body: agentV5Body,
    });
    const providerJson = JSON.stringify(afterLumberApprove);
    assert.doesNotMatch(providerJson, new RegExp(`${privateNote}|8821|${originalSnippet}|${lumber}|${business.id}|synthetic-provider-secret`));

    // Close clears transient fields, status, sync, and action handlers.
    await click('[data-github-close]');
    assert.equal(dialog.open, false);
    assert.equal(title.value, '');
    assert.equal(body.value, '');
    assert.equal(dest.textContent, '');
    assert.equal(sync.textContent, '');
    assert.equal(saveBtn.onclick, null);
    assert.equal(dismissBtn.onclick, null);
    assert.equal(confirmBtn.onclick, null);

    // Brief row shows the confirmed #26 issue button.
    await page.until(() => find(`[data-row-issue="${lumber}"] .row-issue`)?.textContent === '#26', 'Brief row #26');

    // Dismissing a pending proposal on sealant clears the draft and opens the stock blank create dialog.
    await openMatterIssue(sealant);
    await page.until(() => heading.textContent === 'GitHub issue proposal' && title.value === 'Draft sealant task to dismiss', 'sealant proposal');
    const mutationsBeforeDismiss = (await mutations()).length;
    await click('[data-github-proposal-dismiss]');
    await page.until(() => heading.textContent === 'Create GitHub issue' && saveBtn.hidden && !confirmBtn.hidden, 'stock blank create after dismiss');
    assert.equal((await mutations()).length, mutationsBeforeDismiss);
    assert.equal(body.value, '');
    assert.notEqual(title.value, 'Draft sealant task to dismiss');
    assert.equal(linkExistingBtn.hidden, false);
    // Normal existing owner issue dialog creates an issue directly via github_issue_create.
    title.value = 'Owner direct sealant issue';
    body.value = 'Created through normal owner dialog.';
    await click('[data-github-confirm]');
    await page.until(() => find('[data-github-issue-actions]') !== null, 'direct owner issue created');
    assert.equal(q('[data-github-status] a').getAttribute('href'), `https://github.com/${REPO}/issues/27`);
    await click('[data-github-close]');

    // Prefer existing saved link on deposit (pre-upgrade #25 receipt).
    await openMatterIssue(deposit);
    await page.until(() => find('[data-github-issue-actions]') !== null && q('[data-github-status] a').getAttribute('href') === `https://github.com/${REPO}/issues/25`, 'preferred existing saved link #25');
    await click('[data-github-close]');

    // Definitive provider refusal on registration v1 persists across close and reopen, and will survive Host restart.
    await remote('refused');
    await openMatterIssue(registration);
    await page.until(() => heading.textContent === 'GitHub issue proposal' && dest.textContent.includes('Version 1') && !confirmBtn.disabled, 'registration proposal v1');
    const approveBeforeRefuse = page.requests.filter(({ operation }) => operation === 'github_issue_proposal_approve').length;
    await click('[data-github-confirm]');
    await page.until(() => Boolean(confirmBtn.disabled) && status.textContent.includes('GitHub refused'), 'registration v1 refused');
    assert.equal(page.requests.filter(({ operation }) => operation === 'github_issue_proposal_approve').length, approveBeforeRefuse + 1);
    assert.match(sync.textContent, /Version 1 was refused/);
    await click('[data-github-close]');

    // Reopen the dialog on boot 1 after provider returns to normal: unchanged v1 stays refused with zero provider mutations.
    await remote('normal');
    const observedAfterBoot1Refusal = await observed();
    await openMatterIssue(registration);
    await page.until(() => heading.textContent === 'GitHub issue proposal' && dest.textContent.includes('Version 1'), 'reopened refused registration proposal');
    assert.equal(confirmBtn.disabled, true);
    assert.match(sync.textContent, /Version 1 was refused/);
    const approveAfterReopen = page.requests.filter(({ operation }) => operation === 'github_issue_proposal_approve').length;
    await click('[data-github-confirm]');
    assert.equal(page.requests.filter(({ operation }) => operation === 'github_issue_proposal_approve').length, approveAfterReopen);
    assert.deepEqual(await observed(), observedAfterBoot1Refusal);
    await click('[data-github-close]');

    // No private proposal draft text was ever written to browser storage.
    const storageDump = JSON.stringify(storedWrites);
    assert.doesNotMatch(storageDump, /lumber invoice|Owner stale edit|Agent v3|Approved lumber|Draft sealant|PRIVATE-BRIEF-NOTE/i);
    await page.idle();
    assert.deepEqual(page.failures, []);
  } finally {
    await desktop.page.close();
  }

  // Phone mounted screen (390px): unresolved approval (lost response) and exact lookup + attach recovery.
  const phone = await mountScreen(first, owner, { width: 390 });
  try {
    const { page, q, find, click, openMatterIssue, wireNumericInput, storedWrites } = phone;
    const heading = q('[id="github-issue-heading"]');
    const recovery = q('[data-github-recovery]');
    const numberInput = q('[data-github-recovery] input');
    wireNumericInput(numberInput);

    await openMatterIssue(water);
    await page.until(() => heading.textContent === 'GitHub issue proposal' && !q('[data-github-confirm]').hidden, 'phone proposal preview');
    assert.equal(q('[data-github-destination]').textContent, `Private destination · ${REPO} (ID ${REPO_ID}) · Version 1`);

    await remote('lost');
    await click('[data-github-confirm]');
    await page.until(() => heading.textContent === 'GitHub issue status' && !recovery.hidden, 'unresolved approval recovery on phone');
    assert.equal(q('[data-github-proposal-save]').hidden, true);
    assert.equal(q('[data-github-proposal-dismiss]').hidden, true);

    await remote('normal');
    numberInput.value = '28';
    await click('[data-github-review]');
    await page.until(() => !q('[data-github-confirm]').hidden && q('[data-github-confirm]').textContent === 'Attach existing issue', 'verified issue #28 for recovery');
    assert.equal(q('[data-github-status] a').getAttribute('href'), `https://github.com/${REPO}/issues/28`);
    await click('[data-github-confirm]');
    await page.until(() => find('[data-github-issue-actions]') !== null, 'recovered approval settled to verified receipt');
    assert.equal(q('[data-github-status] a').getAttribute('href'), `https://github.com/${REPO}/issues/28`);
    await click('[data-github-close]');

    const settledWaterProposal = await owner.call('github_issue_proposal_get', { proposal: waterProposal });
    assert.equal(settledWaterProposal.state, 'created');
    assert.deepEqual(settledWaterProposal.issue, {
      matter: water, repository: REPO, repository_id: REPO_ID,
      number: 28, issue_id: 'I_synthetic_28', url: `https://github.com/${REPO}/issues/28`,
    });
    assert.doesNotMatch(JSON.stringify(storedWrites), /water main inspection/i);
    await page.idle();
    assert.deepEqual(page.failures, []);
  } finally {
    await phone.page.close();
  }

  // Close first Host, verify it refuses connections, then restart on the same disk store.
  await closeBridge();
  await directMcp.close();
  await peerMcp.close();
  await readerMcp.close();
  await preparerMcp.close();
  assert.ok(bridge.pid);
  assert.throws(() => process.kill(bridge.pid!, 0), { code: 'ESRCH' });

  const beforeRestart = await observed();
  await stopHost();
  assert.deepEqual(await observed(), beforeRestart);

  const second = await startHost();
  assert.notEqual(second.origin, first.origin);
  const resumedOwner = screen(second);
  assert.equal((await resumedOwner.call('sign_in', { password })).result, 'signed_in');

  // Reopen the mounted screen after Host restart: same saved links persist, refused v1 stays locked, zero new provider issues created.
  const reopened = await mountScreen(second, resumedOwner, { width: 1440 });
  try {
    const { page, q, button, find, click, openMatterIssue, typeProposal } = reopened;
    const heading = q('[id="github-issue-heading"]');
    const dest = q('[data-github-destination]');
    const sync = q('[data-github-sync]');
    const confirmBtn = button('[data-github-confirm]');
    await page.until(() => find(`[data-row-issue="${lumber}"] .row-issue`)?.textContent === '#26', 'persisted #26 on Brief after restart');
    assert.equal(find(`[data-row-issue="${water}"] .row-issue`)?.textContent, '#28');
    assert.equal(find(`[data-row-issue="${sealant}"] .row-issue`)?.textContent, '#27');
    assert.equal(find(`[data-row-issue="${deposit}"] .row-issue`)?.textContent, '#25');

    await openMatterIssue(lumber);
    await page.until(() => find('[data-github-issue-actions]') !== null, 'reopened lumber linked issue');
    assert.equal(q('[data-github-status] a').getAttribute('href'), `https://github.com/${REPO}/issues/26`);
    await click('[data-github-close]');

    await openMatterIssue(water);
    await page.until(() => find('[data-github-issue-actions]') !== null, 'reopened water linked issue');
    assert.equal(q('[data-github-status] a').getAttribute('href'), `https://github.com/${REPO}/issues/28`);
    await click('[data-github-close]');

    // Refused registration v1 stays locked after real on-disk Host restart and fresh owner session.
    const observedBeforePostRestartRefused = await observed();
    await openMatterIssue(registration);
    await page.until(() => heading.textContent === 'GitHub issue proposal' && dest.textContent.includes('Version 1'), 'refused registration proposal after restart');
    assert.equal(confirmBtn.disabled, true);
    assert.match(sync.textContent, /Version 1 was refused/);
    const approveCountPostRestart = page.requests.filter(({ operation }) => operation === 'github_issue_proposal_approve').length;
    await click('[data-github-confirm]');
    assert.equal(page.requests.filter(({ operation }) => operation === 'github_issue_proposal_approve').length, approveCountPostRestart);
    // Direct repeat approval of unchanged v1 via authoritative operation refuses with zero provider mutations.
    const repeatPostRestart = await resumedOwner.call('github_issue_proposal_approve', {
      proposal: registrationProposal, version: 1, repository: REPO, repository_id: REPO_ID, confirm: true,
      request_id: madeUp('restart-repeat'),
    });
    assert.equal(repeatPostRestart.result, 'issue_refused');
    assert.equal(repeatPostRestart.version, 1);
    assert.equal(repeatPostRestart.refused_version, 1);
    assert.deepEqual(await observed(), observedBeforePostRestartRefused);

    // Owner edits and saves changed v2 privately, then explicitly approves v2 after restart.
    await typeProposal('Renew utility trailer registration (revised)', 'Revised shared description after restart.');
    await click('[data-github-proposal-save]');
    await page.until(() => dest.textContent.includes('Version 2') && !confirmBtn.disabled, 'revised registration v2 ready after restart');
    assert.deepEqual(await observed(), observedBeforePostRestartRefused);
    await click('[data-github-confirm]');
    await page.until(() => find('[data-github-issue-actions]') !== null, 'revised registration v2 approved after restart');
    assert.equal(q('[data-github-status] a').getAttribute('href'), `https://github.com/${REPO}/issues/29`);
    await click('[data-github-close]');
    await page.idle();
    assert.deepEqual(page.failures, []);
  } finally {
    await reopened.page.close();
  }

  // Existing handoff carries the exact linked receipt (matter identity + issue URL)
  // via named Act CLI and MCP without republishing or copying private notes/originals.
  const mutationsBeforeHandoff = await mutations();
  await cli.forget(business.name);
  await cli.keep(second.origin, business.token);
  const bridge2 = await startBridge(home, business.name);
  t.after(() => bridge2.close());

  const cliLink = await cli.call(namedArgs(business.name, 'github_issue_link_status', { matter: lumber }));
  const mcpLink = await bridge2.call('github_issue_link_status', { matter: lumber });
  assert.deepEqual(cliLink, mcpLink);
  assert.equal(cliLink.result, 'issue_link_status');
  assert.equal(cliLink.matter, lumber);
  assert.equal(cliLink.url, approvedReceipt!.url);

  const handoffReceipt = { matter: String(approvedReceipt!.matter), url: String(approvedReceipt!.url) };
  assert.deepEqual(handoffReceipt, { matter: String(cliLink.matter), url: String(cliLink.url) });
  assert.doesNotMatch(JSON.stringify({ handoffReceipt, cliLink }), new RegExp(`${privateNote}|8821|${originalSnippet}`));
  assert.deepEqual(await mutations(), mutationsBeforeHandoff, 'handoff read does not republish or mutate GitHub');

  // Original matter, private notes, and messages stayed intact inside Comms.
  assert.deepEqual(await resumedOwner.call('matter_get', { matter: lumber }), lumberSnapshot);
  assert.equal((await mutations()).length, 5, 'five Create mutations: lumber v5, sealant direct, registration v1 refused, water recovered, registration v2 revised');

  await bridge2.close();
  await stopHost();
  await provider.close();
  providerClosed = true;
  await proveClosed(provider.origin);
});

test('mounted screen handles disabled, changed and unconfigured destinations, refused revisions, and session/route cleanup on a fresh store', { timeout: 120_000 }, async (t) => {
  const { GITHUB_ISSUE_CREATION_ENABLED: _disabled, ...disabledBindings } = fictionalGitHubBindings;
  const install = await startInstall({ testEntry: GITHUB_ENTRY, vars: disabledBindings });
  t.after(() => install.close());
  const owner = screen(install);
  const ownerPassword = madeUp('owner');
  assert.equal((await owner.call('password_set', { code: install.setupCode, password: ownerPassword })).result, 'set');
  const { matters } = await loadMadeUpBrief(await install.database(), 'you');
  const lumber = matters.lumber!;
  const water = matters.water!;
  const deposit = matters.deposit!;

  const agent = await makeAgent(owner, 'Fresh-store business agent', 'act');
  const mcp = await agentConnection(install, agent.token);
  t.after(() => mcp.close());

  const observed = async () => (await install.fetch(PROVIDER_PATH)).json() as Promise<Observed>;
  const mode = async (name: string) => assert.equal((await install.fetch(PROVIDER_PATH, { method: 'POST', body: name })).status, 204);

  const lumberProp = await mcp.call('github_issue_propose', {
    matter: lumber, title: 'Disabled destination draft', body: 'Should show locally without Create.',
  });
  assert.equal(lumberProp.result, 'proposed');
  const waterProp = await mcp.call('github_issue_propose', {
    matter: water, title: 'Changed destination draft', body: 'Should show locally when repo changes.',
  });
  assert.equal(waterProp.result, 'proposed');
  const depositProp = await mcp.call('github_issue_propose', {
    matter: deposit, title: 'Refusal test draft', body: 'Will hit refusal first.',
  });
  assert.equal(depositProp.result, 'proposed');

  const mounted = await mountScreen(install, owner, { width: 1440 });
  try {
    const { page, q, button, click, openMatterIssue, typeProposal, storedWrites } = mounted;
    const dialog = q('[id="github-issue"]');
    const heading = q('[id="github-issue-heading"]');
    const dest = q('[data-github-destination]');
    const status = q('[data-github-status]');
    const sync = q('[data-github-sync]');
    const title = q('[id="github-issue"] [name="title"]');
    const body = q('[id="github-issue"] [name="body"]');
    const saveBtn = button('[data-github-proposal-save]');
    const dismissBtn = button('[data-github-proposal-dismiss]');
    const confirmBtn = button('[data-github-confirm]');
    const linkExistingBtn = button('[data-github-link-existing]');

    // 1. Disabled destination: shows local draft and status without offering creation; private edit and link-existing still work.
    await openMatterIssue(lumber);
    await page.until(() => heading.textContent === 'GitHub issue proposal' && !saveBtn.hidden, 'disabled proposal preview');
    assert.equal(dest.textContent, `Private destination · ${REPO} (ID ${REPO_ID}) · Version 1`);
    assert.equal(title.value, 'Disabled destination draft');
    assert.equal(body.value, 'Should show locally without Create.');
    assert.equal(confirmBtn.hidden, true);
    assert.equal(linkExistingBtn.hidden, false);
    assert.match(sync.textContent, /disabled for this installation/i);

    await typeProposal('Disabled draft edited privately', 'Edited while creation is disabled.');
    await click('[data-github-proposal-save]');
    await page.until(() => dest.textContent.includes('Version 2'), 'private edit saved while disabled');
    assert.equal(confirmBtn.hidden, true);
    // Link existing issue and return back to proposal preserves the proposal view.
    await click('[data-github-link-existing]');
    assert.equal(heading.textContent, 'Link existing GitHub issue');
    assert.equal(linkExistingBtn.textContent, 'Back to proposal');
    await click('[data-github-link-existing]');
    assert.equal(heading.textContent, 'GitHub issue proposal');
    assert.equal(title.value, 'Disabled draft edited privately');
    assert.equal(confirmBtn.hidden, true);
    await click('[data-github-close]');
    assert.deepEqual(await observed(), { created: 0, requests: [] });

    // 2. Changed destination: shows local draft and destination-changed status without offering creation.
    await install.changeVars({ ...fictionalGitHubBindings, GITHUB_ISSUE_REPOSITORY: 'example-org/other-tasks', GITHUB_ISSUE_REPOSITORY_ID: '995' });
    await openMatterIssue(water);
    await page.until(() => heading.textContent === 'GitHub issue proposal' && !saveBtn.hidden, 'changed destination proposal preview');
    assert.equal(dest.textContent, `Proposal destination · ${REPO} (ID ${REPO_ID}) · Version 1`);
    assert.equal(title.value, 'Changed destination draft');
    assert.equal(confirmBtn.hidden, true);
    assert.match(sync.textContent, /destination changed/i);
    assert.match(sync.textContent, /example-org\/other-tasks, ID 995/);
    await typeProposal('Changed destination draft v2', 'Saved privately even after repo changed.');
    await click('[data-github-proposal-save]');
    await page.until(() => dest.textContent.includes('Version 2'), 'private edit saved with changed destination');
    assert.equal(confirmBtn.hidden, true);
    await click('[data-github-close]');
    assert.deepEqual(await observed(), { created: 0, requests: [] });

    // 3. Unconfigured destination: still shows local draft and status without offering creation or link-existing.
    await install.changeVars({});
    await openMatterIssue(water);
    await page.until(() => heading.textContent === 'GitHub issue proposal' && !saveBtn.hidden, 'unconfigured proposal preview');
    assert.equal(dest.textContent, `Proposal destination · ${REPO} (ID ${REPO_ID}) · Version 2`);
    assert.equal(title.value, 'Changed destination draft v2');
    assert.equal(confirmBtn.hidden, true);
    assert.equal(linkExistingBtn.hidden, true);
    assert.match(sync.textContent, /not configured for this installation/i);
    await click('[data-github-proposal-dismiss]');
    await page.until(() => heading.textContent === 'GitHub issue' && saveBtn.hidden, 'dismissed while unconfigured');
    assert.match(status.textContent, /dismissed/i);
    await click('[data-github-close]');
    assert.deepEqual(await observed(), { created: 0, requests: [] });

    // 4. Temporary unavailability does not lock the version; definitive provider refusal locks the exact version
    // across close/reopen, direct repeat approval, and an independent owner session until edited & saved as a new version.
    await install.changeVars(fictionalGitHubBindings);
    await mode('unreadable_at_preflight');
    await openMatterIssue(deposit);
    await page.until(() => heading.textContent === 'GitHub issue proposal' && !confirmBtn.hidden, 'refusal test proposal');
    await click('[data-github-confirm]');
    await page.until(() => status.textContent.includes('could not verify the private GitHub destination'), 'temporary unavailability reported');
    assert.equal(confirmBtn.disabled, false);
    assert.doesNotMatch(sync.textContent, /Version 1 was refused/);
    assert.equal((await owner.call('github_issue_proposal_get', { proposal: depositProp.proposal })).refused_version, null);

    await mode('refused');
    const approveCountBefore = page.requests.filter(({ operation }) => operation === 'github_issue_proposal_approve').length;
    await click('[data-github-confirm]');
    await page.until(() => Boolean(confirmBtn.disabled) && status.textContent.includes('GitHub refused'), 'refused revision locked');
    assert.equal(page.requests.filter(({ operation }) => operation === 'github_issue_proposal_approve').length, approveCountBefore + 1);
    assert.match(sync.textContent, /Version 1 was refused/);
    // Clicking Create again in the same dialog does NOT resubmit rejected version 1.
    await click('[data-github-confirm]');
    assert.equal(page.requests.filter(({ operation }) => operation === 'github_issue_proposal_approve').length, approveCountBefore + 1);

    // Close and reopen the dialog after provider returns to normal: refused v1 stays locked with zero provider mutations.
    await click('[data-github-close]');
    await mode('normal');
    const observedAfterDepositRefusal = await observed();
    await openMatterIssue(deposit);
    await page.until(() => heading.textContent === 'GitHub issue proposal' && dest.textContent.includes('Version 1'), 'reopened refused deposit proposal');
    assert.equal(confirmBtn.disabled, true);
    assert.match(sync.textContent, /Version 1 was refused/);
    const approveCountAfterReopen = page.requests.filter(({ operation }) => operation === 'github_issue_proposal_approve').length;
    await click('[data-github-confirm]');
    assert.equal(page.requests.filter(({ operation }) => operation === 'github_issue_proposal_approve').length, approveCountAfterReopen);

    // Authoritative direct repeat approval (fresh request ID) and agent approval are both refused with zero provider requests.
    const repeatDirect = await owner.call('github_issue_proposal_approve', {
      proposal: depositProp.proposal, version: 1, repository: REPO, repository_id: REPO_ID, confirm: true,
      request_id: madeUp('deposit-refused-repeat'),
    });
    assert.equal(repeatDirect.result, 'issue_refused');
    assert.equal(repeatDirect.version, 1);
    assert.equal(repeatDirect.refused_version, 1);
    assert.equal((await mcp.call('github_issue_proposal_approve', {
      proposal: depositProp.proposal, version: 1, repository: REPO, repository_id: REPO_ID, confirm: true,
    })).result, 'not_allowed');
    assert.deepEqual(await observed(), observedAfterDepositRefusal);
    await click('[data-github-close]');

    // 5. Route change discards a late in-flight proposal get and clears all transient fields/actions.
    const heldGet = page.hold('github_issue_proposal_get', 10_000);
    const opening = openMatterIssue(lumber);
    await heldGet.reached;
    assert.equal(dialog.open, true);
    page.go('#/');
    heldGet.release();
    await opening;
    await page.idle();
    assert.equal(dialog.open, false);
    assert.equal(title.value, '');
    assert.equal(body.value, '');
    assert.equal(saveBtn.onclick, null);
    assert.equal(dismissBtn.onclick, null);
    assert.equal(confirmBtn.onclick, null);
    assert.equal(sync.textContent, '');

    // 6. Session change (sign_out) closes an open proposal dialog and clears all transient draft fields/actions.
    await openMatterIssue(lumber);
    await page.until(() => heading.textContent === 'GitHub issue proposal' && title.value === 'Disabled draft edited privately', 'open proposal before sign out');
    await typeProposal('Transient unsaved words before sign out', 'Must be wiped on session end.');
    const signOutForm = q('form[data-operation="sign_out"]');
    await signOutForm.fire('submit');
    await page.until(() => !dialog.open, 'dialog closed on sign out');
    assert.equal(title.value, '');
    assert.equal(body.value, '');
    assert.equal(dest.textContent, '');
    assert.equal(sync.textContent, '');
    assert.equal(saveBtn.onclick, null);
    assert.equal(dismissBtn.onclick, null);
    assert.equal(confirmBtn.onclick, null);

    // Zero private proposal draft text ever touched browser storage.
    assert.doesNotMatch(JSON.stringify(storedWrites), /Disabled draft|Changed destination|Refusal test|Transient unsaved/i);
    assert.deepEqual(page.failures, []);
  } finally {
    await mounted.page.close();
  }

  // 7. Independent owner session (fresh sign-in and mounted page) still sees refused deposit v1 locked,
  // makes zero provider requests on unchanged repeat click, and approves only after saving changed v2.
  const observedBeforeIndependent = await observed();
  const independentOwner = screen(install);
  assert.equal((await independentOwner.call('sign_in', { password: ownerPassword })).result, 'signed_in');
  const independentMounted = await mountScreen(install, independentOwner, { width: 1440 });
  try {
    const { page, q, button, click, openMatterIssue, typeProposal, storedWrites } = independentMounted;
    const heading = q('[id="github-issue-heading"]');
    const dest = q('[data-github-destination]');
    const sync = q('[data-github-sync]');
    const confirmBtn = button('[data-github-confirm]');

    await openMatterIssue(deposit);
    await page.until(
      () => heading.textContent === 'GitHub issue proposal' && dest.textContent.includes('Version 1'),
      'independent session sees refused deposit proposal',
    );
    assert.equal(confirmBtn.disabled, true);
    assert.match(sync.textContent, /Version 1 was refused/);
    const indApproveBefore = page.requests.filter(({ operation }) => operation === 'github_issue_proposal_approve').length;
    await click('[data-github-confirm]');
    assert.equal(page.requests.filter(({ operation }) => operation === 'github_issue_proposal_approve').length, indApproveBefore);
    assert.deepEqual(await observed(), observedBeforeIndependent);

    // Edit and save changed v2 privately, then explicitly approve v2 once provider accepts.
    await typeProposal('Refusal test draft v2', 'Revised after refusal.');
    await click('[data-github-proposal-save]');
    await page.until(() => dest.textContent.includes('Version 2') && !confirmBtn.disabled, 'revised v2 ready');
    assert.deepEqual(await observed(), observedBeforeIndependent);
    await click('[data-github-confirm]');
    await page.until(() => page.document.querySelector('[data-github-issue-actions]') !== null, 'v2 approved cleanly');
    assert.equal(q('[data-github-status] a').getAttribute('href'), `https://github.com/${REPO}/issues/1`);
    assert.equal((await observed()).created, 1);
    await click('[data-github-close]');
    assert.doesNotMatch(JSON.stringify(storedWrites), /Refusal test draft v2|Revised after refusal/i);
    await page.idle();
    assert.deepEqual(page.failures, []);
  } finally {
    await independentMounted.page.close();
  }
});
