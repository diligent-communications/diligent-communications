import assert from 'node:assert/strict';
import { test } from 'node:test';
import { connect } from '../../connections/test/helpers/connect.ts';
import { PRETEND_ACCOUNTS, pretendSetup } from '../../connections/test/helpers/pretend-google.ts';
import { madeUp, startInstall } from '../../host/test/helpers/local-install.ts';
import { agentConnection, commandLine, screen } from '../../host/test/helpers/ways.ts';
import { wholeDatabase } from '../../sources/test/helpers/pretend-mailbox.ts';
import { openStore } from '../../store/src/store.ts';
import { PART_TABLES } from '../../host/src/parts.ts';

test('the running Worker lets an agent read drafts and send status, and keeps Gmail changes at the owner level', async (t) => {
  const install = await startInstall({ pretendGoogle: true });
  t.after(() => install.close());
  const person = screen(install);
  const cli = commandLine(install);
  const password = madeUp('password');
  assert.equal((await person.call('password_set', { code: install.setupCode, password })).result, 'set');
  assert.equal((await cli.call('sign_in', { password })).result, 'signed_in');
  await connect(install, person, { label: 'Work', ...pretendSetup(madeUp('secret')) }, PRETEND_ACCOUNTS.work);
  const listed = await person.call('account_list');
  const account = (listed.accounts as { id: string }[])[0]!.id;
  const created = await person.call('agent_create', { name: 'sorter', level: 'prepare' });
  const agent = await agentConnection(install, String(created.token));
  t.after(() => agent.close());

  const input = { account, kind: 'new', to: 'worker-draft-recipient@example.test', subject: 'WORKERDRAFTSUBJECTMARK', text: 'WORKERDRAFTBODYMARK' };
  const signature = 'SETTINGDRAFTSIGNATUREMARK';
  assert.equal((await cli.call('settings_set', { mail_signature: signature })).result, 'changed');
  const saved = await person.call('draft_save', input);
  assert.equal(saved.result, 'saved');
  const read = { account, draft: saved.draft };
  const fromCLI = await cli.call('draft_get', read);
  assert.equal(fromCLI.result, 'draft');
  assert.equal(fromCLI.text, input.text);
  assert.equal(fromCLI.subject, input.subject);
  assert.deepEqual(await person.call('draft_get', read), fromCLI);
  const { bcc, ...shown } = fromCLI;
  assert.deepEqual(await agent.call('draft_get', read), { ...shown, has_bcc: false });
  assert.equal(bcc, '');
  assert.equal((await cli.call('draft_save', { ...input, draft: saved.draft, version: saved.version })).result, 'saved');
  for (const [name, fields] of [['draft_save', input], ['draft_discard', read]] as const) {
    assert.equal((await agent.call(name, fields)).result, 'not_allowed');
  }
  // Only the owner's send reaches Gmail. Both callers can read what came of it.
  const second = await cli.call('draft_save', input);
  assert.equal(second.result, 'saved');
  const send = { account, draft: second.draft, version: second.version };
  const status = { account, draft: second.draft };
  for (const [name, fields] of [['mail_send', send], ['send_withdraw', status], ['send_cancel', status]] as const) {
    assert.equal((await agent.call(name, fields)).result, 'not_allowed');
  }
  assert.equal((await person.call('send_status', status)).result, 'no_send');
  assert.equal((await agent.call('send_status', status)).result, 'no_send');
  assert.deepEqual(await agent.call('send_status', { account }), await cli.call('send_status', { account }));
  assert.equal((await cli.call('send_withdraw', status)).result, 'no_send');
  assert.deepEqual((await cli.call('send_status', { account })).claims, []);
  const sent = await cli.call('mail_send', send);
  assert.equal(sent.result, 'sent');
  assert.match(String(sent.message), /^sent-message-\d+$/);
  // The same tap from the other way in, with its own request ID, is answered
  // from the claim: the same answer, and nothing more is sent.
  assert.deepEqual(await person.call('mail_send', send), sent);
  assert.deepEqual(await person.call('send_status', status), sent);
  assert.deepEqual(await cli.call('send_status', status), sent);
  assert.deepEqual(await agent.call('send_status', status), sent);
  // A sent draft is not withdrawn, saved or sent again, from any way in.
  assert.deepEqual(await person.call('send_withdraw', status), sent);
  assert.equal((await cli.call('draft_save', { ...input, ...send })).result, 'send_closed');
  assert.equal((await agent.call('mail_send', send)).result, 'not_allowed');
  assert.equal((await person.call('draft_get', status)).result, 'gone');
  const claims = await (await install.database()).prepare('SELECT draft, state, sent_message FROM effects_send_claims').all<{ draft: string; state: string; sent_message: string }>();
  assert.deepEqual(claims.results, [{ draft: second.draft, state: 'sent', sent_message: sent.message }]);
  const cancelled = await cli.call('send_cancel', read);
  assert.equal(cancelled.result, 'cancelled');
  assert.deepEqual(await person.call('send_status', read), cancelled);
  assert.deepEqual(await person.call('send_cancel', read), cancelled);
  assert.equal((await cli.call('draft_discard', read)).result, 'discarded');
  assert.equal((await person.call('draft_discard', read)).result, 'gone');
  assert.equal((await person.call('draft_get', read)).result, 'gone');
  assert.doesNotMatch(await wholeDatabase(await install.database()), /WORKERDRAFT|worker-draft-recipient/);
  assert.doesNotMatch(install.logs(), /WORKERDRAFT|worker-draft-recipient|SETTINGDRAFTSIGNATUREMARK/);
});

test('an install with the main database gains an empty signature and keeps only the current value', async (t) => {
  const install = await startInstall();
  t.after(() => install.close());
  const database = await install.database();
  // The three shipped store steps at dc14f28. The settings table already
  // accepts new keys and has no dedicated column that needs an upgrade.
  const onMain = PART_TABLES.map((part) => part.part === 'store' ? { ...part, steps: part.steps.slice(0, 3) } : part);
  const legacy = await openStore(database as unknown as D1Database, onMain);
  await legacy.land([{ sql: 'INSERT INTO store_settings (name, value, set_at) VALUES (?, ?, ?)', values: ['mail_look_back_days', '21', '2026-11-30T00:00:00.000Z'] }]);
  const person = screen(install);
  const cli = commandLine(install);
  const password = madeUp('password');
  assert.equal((await person.call('password_set', { code: install.setupCode, password })).result, 'set');
  assert.equal((await cli.call('sign_in', { password })).result, 'signed_in');
  const read = (value: unknown) => ({ handover_level: 'full', mail_look_back_days: 21, mail_check_minutes: 15, lanes: [], mail_signature: value });
  assert.deepEqual((await person.call('settings_get')).settings, read(''));
  assert.deepEqual(await legacy.rows('SELECT name FROM store_settings'), [{ name: 'mail_look_back_days' }]);
  const created = await person.call('agent_create', { name: 'reader', level: 'read' });
  const agent = await agentConnection(install, String(created.token));
  t.after(() => agent.close());
  const prepared = await person.call('agent_create', { name: 'preparer', level: 'prepare' });
  const preparer = await agentConnection(install, String(prepared.token));
  t.after(() => preparer.close());
  const marked = '  SIGNATURESETTINGOLDMARK\n\tPlain <text>  ';
  const request = { mail_signature: marked.replaceAll('\n', '\r\n'), request_id: 'signature-setting-01' };
  const saved = await cli.call('settings_set', request);
  assert.equal(saved.result, 'changed');
  assert.deepEqual(await person.call('settings_set', request), saved);
  assert.deepEqual(await cli.call('settings_set', request), saved);
  assert.equal((await person.call('settings_set', { mail_signature: marked })).result, 'already_so');
  assert.equal((await agent.call('settings_set', { mail_signature: 'Unapproved signature' })).result, 'not_allowed');
  assert.equal((await preparer.call('settings_set', { mail_signature: 'Unapproved signature' })).result, 'not_allowed');
  assert.deepEqual((await agent.call('settings_get')).settings, read(marked));
  assert.equal((await cli.call('settings_set', { mail_signature: 'x'.repeat(2_001) })).result, 'invalid_input');
  assert.equal((await person.call('settings_set', { mail_signature: 'x'.repeat(2_000) })).result, 'changed');
  const raw = await wholeDatabase(database);
  assert.doesNotMatch(raw, /SIGNATURESETTINGOLDMARK|Unapproved signature/);
  assert.equal((await person.call('settings_set', { mail_signature: '' })).result, 'changed');
  assert.deepEqual((await cli.call('settings_get')).settings, read(''));
  assert.doesNotMatch(install.logs(), /SIGNATURESETTINGOLDMARK/);
});
