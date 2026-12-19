import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/client';
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import type { ActivityEntry } from '../../../contracts/activity.ts';
import type { Matter } from '../../../contracts/matter.ts';
import { isAnswer } from '../../../contracts/operation.ts';
import { newFolder, REPOSITORY, sendHere } from '../../host/test/helpers/local-install.ts';
import { agentConnection, commandLine, post, screen } from '../../host/test/helpers/ways.ts';
import type { Way } from '../../host/test/helpers/ways.ts';
import { northbank } from './fixtures/northbank.ts';

const launcher = 'modules/app/test/try-diligent.ts';

function launch(t: TestContext, folder: string) {
  const child = spawn(process.execPath, [launcher], {
    cwd: REPOSITORY, env: { ...process.env, TEMP: folder, TMP: folder, TMPDIR: folder },
    stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
  });
  const started = Promise.withResolvers<{ phase: string; expiry: string; origin: string; password: string; revision: string }>();
  const finished = Promise.withResolvers<{ code: number | null; signal: NodeJS.Signals | null }>();
  let output = '';
  let errors = '';
  const redacted = () => output.replace(/^northbank-[0-9a-f-]+\r?$/gm, '[sample password omitted]');
  child.stdout.on('data', (data: Buffer) => {
    output += data.toString();
    const banner = /^(New|Reopened) workspace\. Expires (\S+)\.\r?\nOpen (http:\/\/127\.0\.0\.1:\d+)\/\r?\n[^\r\n]+\r?\n([^\r\n]+)\r?\n/m.exec(output);
    const revision = /^Revision (.*)\r?$/m.exec(output)?.[1]?.trim();
    if (banner && revision && output.includes('Reopen from this checkout')) {
      const [, phase, expiry, origin, password] = banner;
      started.resolve({ phase: phase!, expiry: expiry!, origin: origin!, password: password!, revision });
    }
  });
  child.stderr.on('data', (data: Buffer) => { errors += data.toString(); });
  child.stdin.on('error', () => {});
  child.on('error', (error) => started.reject(error));
  child.on('close', (code, signal) => {
    started.reject(new Error(`Northbank exited before its banner (${code ?? signal}). ${errors}`));
    finished.resolve({ code, signal });
  });
  // A deliberately refused launch never produces a startup banner.
  void started.promise.catch(() => {});
  async function stop() {
    if (!child.stdin.destroyed && !child.stdin.writableEnded) child.stdin.end('\n');
    return finished.promise;
  }
  t.after(stop);
  return { ready: started.promise, finished: finished.promise, stop, redacted, pid: child.pid };
}

function at(origin: string) {
  return { origin, fetch: (target: string, init?: RequestInit) => sendHere(new URL(target, origin), init) };
}

function retainedFile(folder: string, table: string) {
  for (const entry of readdirSync(folder, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.sqlite') || !entry.parentPath.split(path.sep).includes('d1')) continue;
    const file = path.join(entry.parentPath, entry.name);
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      if (db.prepare('SELECT name FROM sqlite_schema WHERE name = ?').get(table)) return file;
    } finally {
      db.close();
    }
  }
  throw new Error(`No local sample database has ${table}.`);
}

function radioReceipts(file: string) {
  const radio = new DatabaseSync(file, { readOnly: true });
  try {
    return radio.prepare('SELECT intent, attempt, phone FROM assembly_sms_radio').all().map((row) => ({ ...row }));
  } finally {
    radio.close();
  }
}

function githubRequests(file: string) {
  const provider = new DatabaseSync(file, { readOnly: true });
  try {
    return provider.prepare('SELECT operation, payload FROM northbank_github_requests ORDER BY id').all();
  } finally {
    provider.close();
  }
}

async function checkedOriginal(owner: Way, matter: Matter) {
  const [dispatch] = northbank.mail;
  const detail = await owner.call('matter_get', { matter: matter.id });
  assert.equal(detail.result, 'matter', detail.description);
  const message = (detail.messages as { sender: string; link: string; message: string }[])
    .find(({ sender }) => sender === dispatch.sender);
  assert.ok(message);
  const source = await owner.call('source_open', { message: message.message });
  assert.equal(source.result, 'offline_copy');
  assert.equal(source.description, `${dispatch.subject}. ${dispatch.body}`);
  const context = await owner.call('reply_context', {
    matter: matter.id, version: (detail.matter as Matter).version, link: message.link, source: message.message,
  });
  assert.deepEqual([context.result, context.thread, context.parent], ['mail_parent', dispatch.id, dispatch.id]);
  const thread = await owner.call('thread_get', { account: context.account, thread: context.thread, open: context.parent });
  assert.equal(thread.result, 'thread');
  const original = (thread.messages as { id: string; text: string }[]).find(({ id }) => id === context.parent);
  assert.equal(original?.text, dispatch.body);
  return { link: message.link, message: message.message, account: context.account, thread: context.thread, original: context.parent };
}

function issueIdentity(issue: Awaited<ReturnType<Way['call']>>) {
  assert.equal(issue.result, 'issue_read', issue.description);
  assert.deepEqual([issue.issue_id, issue.number, issue.state], [northbank.issue.id, northbank.issue.number, 'open']);
  return { id: issue.issue_id, number: issue.number, state: issue.state, details: issue.details, comments: issue.comments };
}

async function decisionActivity(owner: Way, agent: string) {
  const activity = await owner.call('activity_list', { who: `agent:${agent}` });
  assert.equal(activity.result, 'listed');
  return (activity.entries as ActivityEntry[]).filter(({ operation }) => operation === 'matter_done' || operation === 'matter_undo_done');
}

async function agentDecision(install: ReturnType<typeof at>, owner: Way, matter: Matter, notes: string) {
  const name = 'Northbank follow-up sample';
  const created = await owner.call('agent_create', { name, level: 'prepare' });
  assert.equal(created.result, 'created');
  const { id } = created.agent as { id: string };
  const refusalInput = { matter: matter.id, version: matter.version, request_id: crypto.randomUUID() };
  const prepare = await agentConnection(install, String(created.token));
  try {
    assert.deepEqual((await prepare.call('whoami')).agent, { id, name, level: 'prepare' });
    assert.equal((await prepare.call('matter_done', refusalInput)).result, 'not_allowed');
    assert.deepEqual((await owner.call('matter_get', { matter: matter.id })).matter, matter);
  } finally {
    await prepare.close();
  }

  const grant = await owner.call('agent_set', { agent: id, level: 'act' });
  assert.equal(grant.result, 'act_granted');
  const token = String(grant.token);
  const cli = commandLine(install);
  assert.equal(await cli.run(['--install', install.origin, 'mcp', '--token'], [token]), 0);
  const actor = { id, name, level: 'act' };
  assert.deepEqual(JSON.parse(cli.printed.at(-1)!), { result: 'agent', agent: actor });
  const bridge = new Client({ name: 'northbank-restart-test', version: '1' });
  const transport = new StdioClientTransport({
    command: process.execPath, args: [path.join(REPOSITORY, 'modules/cli/src/bin.ts'), 'mcp', '--agent', name],
    env: { ...getDefaultEnvironment(), DILIGENT_HOME: cli.home },
  });
  const direct = await agentConnection(install, token);
  try {
    await bridge.connect(transport);
    const bridgeCall = async (tool: string, args: Record<string, unknown> = {}) => {
      const response = await bridge.callTool({ name: tool, arguments: args });
      assert.ok(isAnswer(response.structuredContent));
      return response.structuredContent;
    };
    assert.deepEqual(await bridgeCall('whoami'), await direct.call('whoami'));
    const link = await direct.call('github_issue_link_status', { matter: matter.id });
    assert.equal(link.result, 'issue_link_status');
    assert.equal(link.state, 'open');
    assert.deepEqual(await bridgeCall('github_issue_link_status', { matter: matter.id }), link);

    const doneInput = { matter: matter.id, version: matter.version, request_id: crypto.randomUUID() };
    const done = await direct.call('matter_done', doneInput);
    assert.equal(done.result, 'changed');
    assert.deepEqual(await bridgeCall('matter_done', doneInput), done);
    const marked = (await owner.call('matter_get', { matter: matter.id })).matter as Matter;
    assert.deepEqual([marked.state, marked.version, marked.notes], ['done', done.done_version, notes]);
    assert.deepEqual(await direct.call('github_issue_link_status', { matter: matter.id }), link);

    const undoInput = { matter: matter.id, done_version: done.done_version, request_id: crypto.randomUUID() };
    const undone = await bridgeCall('matter_undo_done', undoInput);
    assert.equal(undone.result, 'changed');
    assert.deepEqual(await direct.call('matter_undo_done', undoInput), undone);
    const restored = (await owner.call('matter_get', { matter: matter.id })).matter as Matter;
    assert.deepEqual([restored.state, restored.version, restored.notes], [matter.state, marked.version + 1, notes]);
    assert.deepEqual(await bridgeCall('github_issue_link_status', { matter: matter.id }), link);

    const decisions = await decisionActivity(owner, id);
    assert.deepEqual(decisions.map(({ operation, result }) => [operation, result]), [
      ['matter_undo_done', 'changed'], ['matter_done', 'changed'], ['matter_done', 'not_allowed'],
    ]);
    assert.ok(decisions.filter(({ result }) => result === 'changed').every(({ on }) => on === `matter:${matter.id}`));
    return { actor, link, decisions, restored, refusal: refusalInput.request_id, bridgePid: transport.pid,
      done: { request: doneInput.request_id, result: done.result, version: done.done_version },
      undo: { request: undoInput.request_id, result: undone.result, version: restored.version } };
  } finally {
    try { await bridge.close(); } finally { await direct.close(); }
    assert.equal(await cli.run(['mcp', '--forget', name]), 0);
  }
}

test('the Northbank command keeps its customer decision, Mail and one simulated radio receipt across Hosts',
  { timeout: 90_000 }, async (t) => {
    const folder = newFolder('northbank-command');
    const first = launch(t, folder);
    const started = await first.ready;
    assert.equal(started.phase, 'New');
    assert.match(first.redacted(), /local paired-phone simulator/);
    assert.match(first.redacted(), /Mail replacement recovery after an uncertain send remains unresolved/);
    const install = at(started.origin);
    const page = await install.fetch('/');
    assert.equal(page.status, 200);
    assert.ok((await page.text()).includes('<title>Diligent</title>'), 'The running Host serves the Diligent page.');
    const owner = screen(install);
    assert.equal((await owner.call('sign_in', { password: started.password })).result, 'signed_in');
    const brief = await owner.call('brief_list');
    const groups = brief.groups as { matters: Matter[] }[];
    const matter = groups.flatMap(({ matters }) => matters).find(({ title }) => title === northbank.matters.pour.title);
    assert.ok(matter);
    const notes = 'Keep the fictional pump and crew available until noon.';
    const due = started.expiry.slice(0, 10);
    assert.equal((await owner.call('matter_edit', { matter: matter.id, version: matter.version, notes, due })).result, 'changed');
    const original = await checkedOriginal(owner, matter);
    const issue = issueIdentity(await owner.call('github_issue_read', { matter: matter.id }));
    const githubFile = retainedFile(folder, 'northbank_github_requests');
    const beforeDecision = githubRequests(githubFile);
    assert.ok(beforeDecision.some(({ operation }) => operation === 'ReadIssue'));
    const open = (await owner.call('matter_get', { matter: matter.id })).matter as Matter;
    const decision = await agentDecision(install, owner, open, notes);
    assert.deepEqual(githubRequests(githubFile), beforeDecision);

    const accounts = (await owner.call('account_list')).accounts as { id: string; label: string }[];
    assert.equal(accounts.length, 1);
    assert.equal(accounts[0]?.label, northbank.mailbox);
    const account = accounts[0]!.id;
    const draftText = 'Fictional draft for the Northbank crew.';
    const sentText = 'Fictional confirmation for the dispatch desk.';
    const compose = { account, kind: 'new', to: northbank.mail[0].address };
    const [draft, outgoing] = await Promise.all([
      owner.call('draft_save', { ...compose, subject: 'Northbank draft', text: draftText }),
      owner.call('draft_save', { ...compose, subject: 'Northbank sent', text: sentText }),
    ]);
    assert.equal(draft.result, 'saved', draft.description);
    assert.equal(outgoing.result, 'saved', outgoing.description);
    assert.notEqual(draft.draft, outgoing.draft);
    const sent = await owner.call('mail_send', { account, draft: outgoing.draft, version: outgoing.version });
    assert.equal(sent.result, 'sent', sent.description);

    const devices = (await owner.call('capture_list')).devices as { id: string }[];
    assert.equal(devices.length, 1);
    const phone = devices[0]!.id;
    // Recover the token for the one existing fictional phone before approving
    // anything. The normal pairing operations keep its device and line IDs.
    const pair = await owner.call('capture_pair_start', { device: phone });
    assert.equal(pair.result, 'pair_this');
    const paired = (await post(install, 'capture_pair_finish', { code: pair.code })).answer;
    assert.deepEqual([paired.result, paired.device, paired.line], ['paired', phone, pair.line]);
    const detail = await owner.call('matter_get', { matter: matter.id });
    const text = (detail.messages as { sender: string; message: string }[]).find(({ sender }) => sender.includes(northbank.text.sender));
    assert.ok(text);
    const origin = { origin: 'brief_text', matter: matter.id, message: text.message };
    const preview = await owner.call('text_send_preview', origin);
    assert.equal(preview.result, 'eligible', preview.description);
    const choices = preview.choices as { revision: string; to: string; line: string; phone: string; sender_binding: string }[];
    assert.equal(choices.length, 1);
    const { revision, to, line, sender_binding } = choices[0]!;
    assert.deepEqual([to, line, choices[0]!.phone], [northbank.text.number, pair.line, phone]);
    const intent = 'northbankrestart';
    const accepted = await owner.call('text_send', {
      ...origin, thread: (preview.origin as { thread: string }).thread, revision, to, line, phone, sender_binding,
      intent, text: 'Keep the fictional crew on standby.', confirm: true,
    });
    assert.equal(accepted.result, 'accepted', accepted.description);
    const simulate = async (here: ReturnType<typeof at>, input: object) => {
      const reply = await here.fetch('/_assembly_sms_phone', {
        method: 'POST', headers: { authorization: `Bearer ${String(paired.token)}`, 'content-type': 'application/json' },
        body: JSON.stringify(input),
      });
      assert.equal(reply.status, 200);
      return await reply.json() as { result: string; attempt: string };
    };
    const submitted = await simulate(install, { intent });
    assert.equal(submitted.result, 'ok', JSON.stringify(submitted));
    assert.ok(submitted.attempt);
    const attempt = { intent, attempt: submitted.attempt };
    const receipt = await owner.call('text_send_attempt_status', attempt);
    assert.equal((receipt.attempt_status as { state: string }).state, 'sent');
    assert.deepEqual(await first.stop(), { code: 0, signal: null });
    assert.match(first.redacted(), /Northbank stopped/);
    await assert.rejects(() => install.fetch('/'));
    const radioFile = retainedFile(folder, 'assembly_sms_radio');
    const firstReceipts = radioReceipts(radioFile);
    assert.deepEqual(firstReceipts, [{ ...attempt, phone }]);

    const second = launch(t, folder);
    const reopened = await second.ready;
    assert.equal(reopened.phase, 'Reopened');
    assert.equal(reopened.expiry, started.expiry);
    assert.equal(reopened.revision, started.revision);
    assert.notEqual(second.pid, first.pid);
    const freshHost = at(reopened.origin);
    const visitor = screen(freshHost);
    assert.equal((await visitor.call('sign_in', { password: reopened.password })).result, 'signed_in');
    const restored = (await visitor.call('matter_get', { matter: matter.id })).matter as Matter;
    assert.deepEqual([restored.id, restored.title, restored.notes, restored.due], [matter.id, matter.title, notes, due]);
    assert.deepEqual(restored, decision.restored);
    assert.deepEqual(await checkedOriginal(visitor, restored), original);
    const reopenedLink = await visitor.call('github_issue_link_status', { matter: matter.id });
    assert.deepEqual(reopenedLink, decision.link);
    assert.deepEqual(issueIdentity(await visitor.call('github_issue_read', { matter: matter.id })), issue);
    assert.deepEqual(await decisionActivity(visitor, decision.actor.id), decision.decisions);
    const drafts = await visitor.call('mail_list', { account, place: 'drafts' });
    const sentItems = await visitor.call('mail_list', { account, place: 'sent' });
    assert.equal(drafts.result, 'listed', drafts.description);
    assert.equal(sentItems.result, 'listed', sentItems.description);
    assert.deepEqual((drafts.rows as { draft: string; thread: string }[]).map((row) => [row.draft, row.thread]), [[draft.draft, draft.thread]]);
    assert.deepEqual(sentItems.order, [sent.thread]);
    const keptDraft = await visitor.call('draft_get', { account, draft: draft.draft });
    assert.deepEqual([keptDraft.result, keptDraft.draft, keptDraft.version, keptDraft.text], ['draft', draft.draft, draft.version, draftText]);
    const sentThread = await visitor.call('thread_get', { account, thread: sent.thread, open: sent.message });
    assert.equal(sentThread.result, 'thread', sentThread.description);
    const [sentMessage] = sentThread.messages as { id: string; text: string }[];
    assert.deepEqual([sentMessage?.id, sentMessage?.text], [sent.message, sentText]);
    assert.deepEqual(await simulate(freshHost, { ...attempt, replay: true }), submitted);
    assert.deepEqual(await visitor.call('text_send_attempt_status', attempt), receipt);
    assert.deepEqual(await second.stop(), { code: 0, signal: null });
    assert.match(second.redacted(), /Northbank stopped/);
    await assert.rejects(() => freshHost.fetch('/'));

    const replayedReceipts = radioReceipts(radioFile);
    assert.deepEqual(replayedReceipts, firstReceipts);
    const providerFile = retainedFile(folder, 'northbank_provider');
    assert.notEqual(providerFile, radioFile);
    assert.equal(githubFile, providerFile);
    const outbound = githubRequests(githubFile);
    assert.deepEqual(outbound.slice(0, beforeDecision.length), beforeDecision);
    assert.ok(outbound.length > beforeDecision.length);
    assert.ok(outbound.every(({ payload }) => (JSON.parse(String(payload)) as { query: string }).query.startsWith('query ')));
    assert.ok(outbound.every(({ payload }) => !String(payload).includes(notes)));
    const refusedPids = [];
    for (const field of ['sample', 'snapshot'] as const) {
      const provider = new DatabaseSync(providerFile);
      const query = `UPDATE northbank_provider SET ${field} = ? WHERE slot = 1`;
      const previous = provider.prepare(`SELECT ${field} FROM northbank_provider WHERE slot = 1`).get()![field];
      try {
        assert.equal(provider.prepare(query).run(field === 'sample' ? 'mismatched-sample' : '{}').changes, 1);
      } finally {
        provider.close();
      }
      const refused = launch(t, folder);
      await assert.rejects(refused.ready, /fictional Northbank state could not be opened/);
      assert.deepEqual(await refused.finished, { code: 1, signal: null });
      assert.doesNotMatch(refused.redacted(), /^Open http:/m);
      refusedPids.push(refused.pid);
      const repair = new DatabaseSync(providerFile);
      try {
        assert.equal(repair.prepare(query).run(previous!).changes, 1);
      } finally {
        repair.close();
      }
    }
    t.diagnostic(JSON.stringify({
      command: `node ${launcher}`, revision: reopened.revision, launches: [first.pid, second.pid],
      origins: [started.origin, reopened.origin], expiry: reopened.expiry, matter: restored.id, notes, due,
      original, issue: { id: issue.id, number: issue.number, repositoryId: northbank.issue.repository_id, state: issue.state },
      actor: decision.actor, receipts: { denied: decision.refusal, done: decision.done, undo: decision.undo, activity: decision.decisions },
      github: { beforeDecision: beforeDecision.length, afterDecision: beforeDecision.length, afterReopen: outbound.length,
        operations: outbound.map(({ operation }) => operation), mutations: 0, privateNoteMatches: 0 },
      draft: { id: draft.draft, thread: draft.thread, version: draft.version }, sent: { id: sent.message, thread: sent.thread },
      sms: { phone, line, ...attempt, receiptReplays: 1, radioRowsBefore: firstReceipts.length, radioRowsAfter: replayedReceipts.length },
      shutdown: { exited: [first.pid, second.pid, ...refusedPids], bridgePid: decision.bridgePid, portsClosed: 2,
        retained: ['Brief and radio', 'fictional Mail and GitHub request record'] },
      invalidProviderStartup: ['mismatched sample refused', 'corrupt snapshot refused'],
    }));
  });
