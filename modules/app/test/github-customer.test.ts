import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Matter } from '../../../contracts/matter.ts';
import { madeUp, newFolder, startInstall, startInstallOnDisk } from '../../host/test/helpers/local-install.ts';
import { screen } from '../../host/test/helpers/ways.ts';

test('related communications keep one issue and recover its shared comment after Brief Done and a Host restart', async (t) => {
  // The provider remains running while the separate Comms install goes down.
  const provider = await startInstall({ testEntry: 'modules/host/test/helpers/github-entry.ts' });
  const providerCalls = async () => (await (await provider.fetch('/__test/github')).json() as {
    requests: { operation: string; variables: unknown }[];
  }).requests;
  const remote = async (command: string) => {
    assert.equal((await provider.fetch('/__test/github', { method: 'POST', body: command })).status, 204);
  };
  const folder = newFolder('github-customer');
  const setupCode = madeUp('setup-code');
  const password = madeUp('password');
  let install: Awaited<ReturnType<typeof startInstallOnDisk>> | undefined;
  async function stop() {
    const running = install;
    install = undefined;
    await running?.close();
  }
  t.after(async () => {
    try { await stop(); } finally { await provider.close(); }
  });
  async function start() {
    install = await startInstallOnDisk(folder, setupCode, 'modules/app/test/helpers/github-customer-entry.ts');
    assert.equal((await install.fetch('/__test/customer-provider', { method: 'POST', body: provider.origin })).status, 204);
    return install;
  }

  const first = await start();
  const owner = screen(first);
  assert.equal((await owner.call('password_set', { code: setupCode, password })).result, 'set');
  assert.equal((await first.fetch('/__test/customer-matters', { method: 'POST' })).status, 204);
  await remote('remote issue 25 Mira Sample gate repair');
  const texts = 'gatetexts';
  const voicemail = 'gatevoicemail';
  const privateNote = 'Private fixture note: side entrance code PINE-643.';
  const initial = await owner.call('matter_get', { matter: texts });
  assert.equal((await owner.call('matter_edit', { matter: texts, version: (initial.matter as Matter).version, notes: privateNote })).result, 'changed');

  const issue = { repository_id: 994, number: 25 };
  const issueId = 'I_synthetic_25';
  for (const matter of [texts, voicemail]) {
    const preview = await owner.call('github_issue_lookup', { matter, ...issue });
    assert.equal(preview.result, 'issue_found');
    assert.equal(preview.issue_id, issueId);
    assert.equal((await owner.call('github_issue_attach', { matter, ...issue, issue_id: preview.issue_id, confirm: true })).result, 'issue_attached');
    const read = await owner.call('github_issue_read', { matter });
    assert.equal(read.state, 'open');
    assert.equal(read.issue_id, issueId);
  }

  const beforeDone = await providerCalls();
  assert.equal((await owner.call('matter_set_state', { matter: texts, to: 'done' })).result, 'changed');
  assert.deepEqual(await providerCalls(), beforeDone);
  assert.equal((await owner.call('github_issue_read', { matter: voicemail })).state, 'open');

  const body = 'The crew will adjust the gate.';
  const comment = { matter: texts, body, confirm: true };
  await remote('lost_comment');
  assert.equal((await owner.call('github_issue_comment', comment)).result, 'comment_unknown');
  await remote('normal');
  await remote(`remote comment 25 ${body}`);
  await stop();

  const resumed = screen(await start());
  assert.equal((await resumed.call('sign_in', { password })).result, 'signed_in');
  const receipts = (await resumed.call('github_issue_status')).issues as { matter: string; number: number; repository_id: number }[];
  assert.deepEqual(receipts.map(({ matter, number, repository_id }) => ({ matter, number, repository_id }))
    .sort((a, b) => a.matter.localeCompare(b.matter)), [{ matter: texts, ...issue }, { matter: voicemail, ...issue }]);
  assert.equal((await resumed.call('github_issue_read', { matter: 'unrelatedquote' })).result, 'issue_no_claim');
  const handled = await resumed.call('matter_get', { matter: texts });
  const unhandled = await resumed.call('matter_get', { matter: voicemail });
  assert.equal((handled.matter as Matter).state, 'done');
  assert.equal((handled.matter as Matter).notes, privateNote);
  assert.equal((unhandled.matter as Matter).state, 'open');
  assert.equal((unhandled.matter as Matter).notes, '');
  const messages = [...handled.messages as { message: string }[], ...unhandled.messages as { message: string }[]];
  assert.deepEqual(messages.map(({ message }) => message).sort(), ['gatetextsmessage0', 'gatetextsmessage1', 'gatevoicemailmessage0']);
  for (const matter of [texts, voicemail]) {
    const read = await resumed.call('github_issue_read', { matter });
    assert.equal(read.issue_id, issueId);
    assert.equal(read.state, 'open');
    assert.equal(read.pending_comment, matter === texts ? body : null);
    assert.equal((read.comments as { body: string }[]).filter((one) => one.body === body).length, 2);
  }

  const posted = await resumed.call('github_issue_comment', { ...comment, recover_only: true });
  assert.equal(posted.result, 'comment_added');
  assert.equal(posted.reconciled, true);
  for (const matter of [texts, voicemail]) {
    const read = await resumed.call('github_issue_read', { matter });
    assert.equal(read.pending_comment, null);
    const comments = read.comments as { id: string; body: string; direction: string }[];
    assert.deepEqual(comments.find(({ id }) => id === posted.comment_id), { id: posted.comment_id, body, direction: 'out' }, matter);
    assert.deepEqual(comments.filter(({ id }) => id !== posted.comment_id), [{ id: 'IC_remote_2', body, direction: 'in' }]);
  }

  // A missed provider update must never turn a cached state into a fresh one.
  await remote('public_at_read');
  await remote('remote closed 25 completed');
  const stale = await resumed.call('github_issue_read', { matter: voicemail });
  assert.equal(stale.result, 'issue_stale');
  assert.equal(stale.sync, 'stale');
  assert.equal(stale.state, 'open');
  assert.equal(stale.comments, undefined);
  await remote('normal');
  const closed = await resumed.call('github_issue_read', { matter: voicemail });
  assert.equal(closed.result, 'issue_read');
  assert.equal(closed.state, 'closed');
  assert.equal(closed.close_reason, 'completed');
  await remote('remote open 25');
  assert.equal((await resumed.call('github_issue_read', { matter: voicemail })).state, 'open');
  const calls = await providerCalls();
  assert.deepEqual(calls.filter(({ operation }) => ['Create', 'EditIssue', 'AddComment'].includes(operation)).map(({ operation }) => operation), ['AddComment']);
  assert.doesNotMatch(JSON.stringify(calls), /PINE-643|north entrance|Please call when the gate is ready/);
});
