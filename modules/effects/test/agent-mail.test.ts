import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Account } from '../../../contracts/account.ts';
import type { Agent } from '../../../contracts/agent.ts';
import { connect } from '../../connections/test/helpers/connect.ts';
import { PRETEND_ACCOUNTS, pretendSetup } from '../../connections/test/helpers/pretend-google.ts';
import { madeUp, startInstall } from '../../host/test/helpers/local-install.ts';
import { agentConnection, commandLine, screen } from '../../host/test/helpers/ways.ts';
import { draftRaw } from '../src/message.ts';

test('owner mail policy and approval are exact to the mailbox, draft, version and policy revision', async (t) => {
  const install = await startInstall({ pretendGoogle: true });
  t.after(() => install.close());
  const owner = screen(install);
  const cli = commandLine(install);
  const password = madeUp('mail-policy-password');
  assert.equal((await owner.call('password_set', { code: install.setupCode, password })).result, 'set');
  assert.equal((await cli.call('sign_in', { password })).result, 'signed_in');
  for (const [label, identity] of [['Fictional Work', PRETEND_ACCOUNTS.work], ['Fictional Home', PRETEND_ACCOUNTS.home]]) {
    assert.equal((await connect(install, owner, { label, ...pretendSetup(madeUp('mailbox')) }, identity)).location,
      '/#/accounts?returned=connected');
  }
  const accounts = (await owner.call('account_list')).accounts as Account[];
  const account = accounts.find(({ label }) => label === 'Fictional Work')!.id;
  const other = accounts.find(({ label }) => label === 'Fictional Home')!.id;
  const unset = await cli.call('agent_mail_get', { account });
  assert.deepEqual([unset.mode, unset.active, unset.signature, unset.policy_revision], ['approved', false, null, 0]);
  const request = { account, mode: 'approved', name: 'Fictional Workshop', policy_revision: 0, request_id: madeUp('mail-policy') };
  assert.equal((await cli.call('agent_mail_set', { account, mode: 'free', policy_revision: 0, request_id: madeUp('missing-signature') })).result, 'invalid_input');
  const saved = await cli.call('agent_mail_set', request);
  assert.deepEqual([saved.result, saved.policy_revision], ['mail_policy_saved', 1]);
  assert.deepEqual(await owner.call('agent_mail_set', request), saved);
  assert.equal((await owner.call('agent_mail_get', { account })).signature, 'On behalf of Fictional Workshop');
  assert.equal((await owner.call('agent_mail_get', { account: other })).active, false);
  assert.equal((await owner.call('agent_mail_set', { ...request, mode: 'never', request_id: madeUp('stale-policy') })).result,
    'mail_policy_changed');

  const composed = { account, kind: 'new', to: 'sample@example.test', subject: 'Fictional shelf', text: 'Fictional first version.' };
  const first = await owner.call('draft_save', composed);
  assert.equal(first.result, 'saved');
  const approval = { account, draft: first.draft, version: first.version, approved: true, policy_revision: 1, request_id: madeUp('mail-approval') };
  assert.equal((await cli.call('agent_mail_get', { account, draft: first.draft, version: first.version })).approved, false);
  const approved = await cli.call('agent_mail_approval', approval);
  assert.equal(approved.result, 'mail_approved');
  assert.deepEqual(await owner.call('agent_mail_approval', approval), approved);
  assert.equal((await owner.call('agent_mail_get', { account, draft: first.draft, version: first.version })).approved, true);

  assert.equal((await owner.call('agent_mail_set', { ...request, account: other, request_id: madeUp('other-policy') })).result, 'mail_policy_saved');
  const cross = await owner.call('agent_mail_approval', { ...approval, account: other, request_id: madeUp('wrong-mailbox-review') });
  assert.equal(cross.result, 'mail_draft_changed');
  assert.equal((await owner.call('agent_mail_get', { account: other, draft: first.draft, version: first.version })).approved, false);

  const updated = await owner.call('draft_save', { ...composed, draft: first.draft, version: first.version, text: 'Fictional changed version.' });
  assert.equal(updated.result, 'saved');
  assert.notEqual(updated.version, first.version);
  assert.equal((await owner.call('agent_mail_get', { account, draft: first.draft, version: updated.version })).approved, false);
  assert.equal((await owner.call('agent_mail_approval', { ...approval, request_id: madeUp('old-version-review') })).result, 'mail_draft_changed');
  const second = { ...approval, version: updated.version, request_id: madeUp('new-version-review') };
  assert.equal((await owner.call('agent_mail_approval', second)).result, 'mail_approved');
  assert.equal((await owner.call('agent_mail_approval', { ...approval, approved: false, request_id: madeUp('old-version-revoke') })).result, 'mail_approval_revoked');
  assert.equal((await owner.call('agent_mail_get', { account, draft: first.draft, version: updated.version })).approved, true);
  assert.equal((await owner.call('agent_mail_approval', { ...second, approved: false, request_id: madeUp('current-version-revoke') })).result, 'mail_approval_revoked');
  assert.equal((await owner.call('agent_mail_get', { account, draft: first.draft, version: updated.version })).approved, false);
  assert.equal((await owner.call('agent_mail_approval', { ...second, request_id: madeUp('reapproval') })).result, 'mail_approved');
  assert.equal((await owner.call('agent_mail_set', { ...request, policy_revision: 1, mode: 'never', request_id: madeUp('disable-mailbox') })).policy_revision, 2);
  assert.equal((await owner.call('agent_mail_set', { ...request, policy_revision: 2, mode: 'approved', request_id: madeUp('restore-mailbox') })).policy_revision, 3);
  assert.equal((await owner.call('agent_mail_get', { account, draft: first.draft, version: updated.version })).approved, false);

  const person = await owner.call('agent_create', { name: 'Fictional outbound agent', level: 'prepare' });
  const grant = await owner.call('agent_set', { agent: (person.agent as Agent).id, level: 'act' });
  assert.equal(grant.result, 'act_granted');
  const agent = await agentConnection(install, String(grant.token));
  t.after(() => agent.close());
  for (const [operation, input] of [
    ['agent_mail_get', { account }],
    ['agent_mail_set', { ...request, policy_revision: 3 }],
    ['agent_mail_approval', { ...second, policy_revision: 3 }],
  ] as const) {
    assert.equal((await agent.call(operation, input)).result, 'not_allowed', operation);
  }
  assert.equal((await agent.call('mail_send', { account, draft: first.draft, version: updated.version })).result, 'agent_mail_approval_required');
  const restartedSession = screen(install);
  assert.equal((await restartedSession.call('sign_in', { password })).result, 'signed_in');
  const readback = await restartedSession.call('agent_mail_get', { account, draft: first.draft, version: updated.version });
  assert.deepEqual([readback.policy_revision, readback.approved, readback.active], [3, false, true]);
  const free = await restartedSession.call('agent_mail_set', { ...request, mode: 'free', policy_revision: 3, request_id: madeUp('explicit-free') });
  assert.deepEqual([free.result, free.mode, free.policy_revision], ['mail_policy_saved', 'free', 4]);
  assert.equal((await restartedSession.call('agent_mail_approval', {
    ...second, policy_revision: 4, request_id: madeUp('free-does-not-use-approval'),
  })).result, 'mail_approval_unavailable');
  assert.equal(await (await install.fetch('/__test/gmail-send-count')).json(), 0);
});

test('an Act send preserves the approved Gmail draft and recovers an uncertain copy without a second send', async (t) => {
  const install = await startInstall({ pretendGoogle: true });
  t.after(() => install.close());
  const owner = screen(install);
  const password = madeUp('copy-password');
  assert.equal((await owner.call('password_set', { code: install.setupCode, password })).result, 'set');
  assert.equal((await connect(install, owner, { label: 'Fictional agency mailbox', ...pretendSetup(madeUp('mailbox')) },
    PRETEND_ACCOUNTS.work)).location, '/#/accounts?returned=connected');
  const [{ id: account, address }] = (await owner.call('account_list')).accounts as Account[];
  assert.equal((await owner.call('agent_mail_set', { account, name: 'Fictional Workshop', mode: 'approved', policy_revision: 0 })).result, 'mail_policy_saved');
  const created = await owner.call('agent_create', { name: 'Fictional sending agent', level: 'prepare' });
  const agentId = (created.agent as Agent).id;
  const grant = await owner.call('agent_set', { agent: agentId, level: 'act' });
  assert.equal(grant.result, 'act_granted');
  const agent = await agentConnection(install, String(grant.token));
  t.after(() => agent.close());
  const count = async () => (await install.fetch('/__test/gmail-send-count')).json();

  const body = { account, kind: 'new', to: 'customer@example.test', subject: 'Fictional quote copy' };
  const oldText = 'The fictional quote is $100.\n\nOn behalf of Fictional Workshop';
  const original = await owner.call('draft_save', { ...body, text: oldText });
  assert.equal(original.result, 'saved');
  const request = { account, draft: original.draft, version: original.version, request_id: madeUp('copy-send') };
  const approval = { account, draft: original.draft, version: original.version, policy_revision: 1, approved: true };
  assert.equal((await agent.call('mail_send', request)).result, 'agent_mail_approval_required');
  assert.equal(await count(), 0);
  assert.equal((await owner.call('agent_mail_approval', approval)).result, 'mail_approved');
  const provider = await install.fetch('/__test/lose-copy-send-reply', { method: 'POST' });
  assert.equal(provider.status, 204);
  const unknown = await agent.call('mail_send', request);
  assert.deepEqual([unknown.result, unknown.gmail_draft_kept], ['outcome_unknown', true]);
  assert.equal(await count(), 1);
  assert.deepEqual(await agent.call('mail_send', request), unknown);
  assert.equal((await owner.call('send_withdraw', { account, draft: original.draft })).result, 'copy_cannot_withdraw');
  const receipt = await agent.call('send_status', { account, draft: original.draft });
  assert.deepEqual([receipt.result, receipt.gmail_draft_kept], ['sent', true]);
  assert.deepEqual(await agent.call('mail_send', { ...request, request_id: madeUp('another-copy') }), receipt);
  assert.deepEqual(await owner.call('mail_send', { ...request, request_id: madeUp('owner-retry') }), receipt);
  const saved = await owner.call('draft_get', { account, draft: original.draft });
  assert.deepEqual([saved.result, saved.version, saved.text], ['draft', original.version, oldText]);
  const audit = await owner.call('activity_list', { who: `agent:${agentId}` });
  const log = audit.entries as { operation: string; result: string; on: string }[];
  assert.deepEqual(log.filter(({ result }) => result === 'copy_claimed').map(({ operation, on }) => [operation, on]), [
    ['mail_send', `account:${account}`],
  ]);

  const unsigned = await owner.call('draft_save', { ...body, text: 'Fictional draft without a signature.' });
  assert.equal(unsigned.result, 'saved');
  assert.equal((await owner.call('agent_mail_approval', { ...approval, draft: unsigned.draft, version: unsigned.version })).result, 'mail_approved');
  assert.equal((await agent.call('mail_send', { account, draft: unsigned.draft, version: unsigned.version })).result, 'agent_mail_signature_required');
  const newer = await owner.call('draft_save', { ...body, draft: unsigned.draft, version: unsigned.version, text: oldText });
  assert.equal(newer.result, 'saved');
  assert.equal((await agent.call('mail_send', { account, draft: unsigned.draft, version: unsigned.version })).result, 'draft_changed');
  assert.equal((await agent.call('mail_send', { account, draft: newer.draft, version: newer.version })).result, 'agent_mail_approval_required');
  assert.equal(await count(), 1);

  const current = { ...approval, draft: newer.draft, version: newer.version };
  const currentSend = { account, draft: newer.draft, version: newer.version };
  async function changeDuringCopy(stage: 'read' | 'send', change: () => Promise<unknown>) {
    assert.equal((await install.fetch(`/__test/hold-copy?stage=${stage}`, { method: 'POST' })).status, 204);
    const pending = agent.call('mail_send', currentSend);
    const settled = Promise.allSettled([pending]);
    try {
      assert.equal(await (await install.fetch('/__test/held-copy')).json(), true);
      await change();
    } finally {
      await install.fetch('/__test/release-copy', { method: 'POST' });
      await settled;
    }
    return pending;
  }
  assert.equal((await owner.call('agent_mail_approval', current)).result, 'mail_approved');
  assert.equal((await changeDuringCopy('read', async () => {
    assert.equal((await owner.call('agent_mail_approval', { ...current, approved: false })).result, 'mail_approval_revoked');
  })).result, 'agent_mail_changed');
  assert.equal((await owner.call('agent_mail_approval', current)).result, 'mail_approved');
  assert.equal((await changeDuringCopy('read', async () => {
    assert.equal((await owner.call('agent_set', { agent: agentId, on: false })).result, 'changed');
  })).result, 'switched_off');
  assert.equal(await count(), 1);
  assert.equal((await owner.call('send_status', { account, draft: newer.draft })).result, 'no_send');
  assert.equal((await owner.call('agent_set', { agent: agentId, on: true })).result, 'changed');
  const nativeText = 'The revised fictional quote is $125.';
  const raw = await draftRaw({ from: address, to: [body.to], cc: [], subject: body.subject, text: nativeText, reply: null }, new Date());
  assert.ok(raw);
  const late = await changeDuringCopy('send', async () => {
    const edited = await install.fetch('/__test/replace-work-draft', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: newer.draft, raw }) });
    assert.equal(edited.status, 200);
    await edited.json();
  });
  assert.equal(late.result, 'sent');
  assert.equal(await count(), 2);
  const retained = await owner.call('draft_get', { account, draft: newer.draft });
  assert.equal(retained.text, nativeText);
  assert.notEqual(retained.version, newer.version);
  const originalSent = await owner.call('thread_get', { account, thread: late.thread, open: late.message });
  assert.equal(originalSent.result, 'thread');
  assert.match(JSON.stringify(originalSent), /The fictional quote is \$100/);
  assert.doesNotMatch(JSON.stringify(originalSent), /The revised fictional quote/);
});
