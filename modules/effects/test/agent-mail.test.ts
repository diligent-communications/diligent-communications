import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Account } from '../../../contracts/account.ts';
import type { Agent } from '../../../contracts/agent.ts';
import { connect } from '../../connections/test/helpers/connect.ts';
import { PRETEND_ACCOUNTS, pretendSetup } from '../../connections/test/helpers/pretend-google.ts';
import { madeUp, startInstall } from '../../host/test/helpers/local-install.ts';
import { agentConnection, commandLine, screen } from '../../host/test/helpers/ways.ts';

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
    ['mail_send', { account, draft: first.draft, version: updated.version }],
  ] as const) {
    assert.equal((await agent.call(operation, input)).result, 'not_allowed', operation);
  }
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
