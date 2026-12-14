import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Account } from '../../../contracts/account.ts';
import type { Matter } from '../../../contracts/matter.ts';
import { screen } from '../../host/test/helpers/ways.ts';
import { northbank } from './fixtures/northbank.ts';
import { startNorthbank } from './try-diligent.ts';

test('the Northbank sample keeps three readable sources on one follow-up and supports the Waiting exercise', async (t) => {
  const { install, password, matters } = await startNorthbank();
  t.after(() => install.close());
  const visitor = screen(install);
  const matter = matters.get('pour')!;
  assert.ok(matter);
  assert.equal((await visitor.call('matter_get', { matter })).result, 'not_signed_in');
  assert.equal((await visitor.call('sign_in', { password })).result, 'signed_in');

  async function titles(show: 'brief' | 'waiting') {
    const result = await visitor.call('brief_list', { show });
    assert.equal(result.result, 'brief');
    return (result.groups as { matters: Matter[] }[]).flatMap((one) => one.matters.map((row) => row.title)).sort();
  }
  const all = Object.values(northbank.matters).map((one) => one.title).sort();
  assert.deepEqual(await titles('brief'), all);
  assert.deepEqual(await titles('waiting'), []);

  const gathered = await visitor.call('matter_get', { matter });
  const details = gathered.matter as Matter;
  const messages = gathered.messages as { sender: string; quote: string; message: string }[];
  assert.equal(details.next_action, northbank.matters.pour.next_action);
  assert.equal(details.notes, '');
  const [dispatch] = northbank.mail;
  const { text, voicemail } = northbank;
  assert.deepEqual(messages.map((one) => [one.sender, one.quote]).sort(),
    [dispatch, text, voicemail].map((one) => [one.sender, one.quote]).sort());

  const accounts = (await visitor.call('account_list')).accounts as Account[];
  assert.equal(accounts.length, 1);
  assert.equal(accounts[0]!.state, 'connected');
  const capture = await visitor.call('capture_status');
  assert.equal(capture.result, 'status');
  assert.deepEqual((capture.lines as { state: string }[]).map((one) => one.state), ['fresh']);
  const email = await visitor.call('thread_get', { account: accounts[0]!.id, thread: dispatch.id });
  assert.equal(email.result, 'thread');
  assert.ok(JSON.stringify(email).includes(dispatch.body));
  const gmailPointer = await visitor.call('source_open', { message: messages.find((one) => one.sender === dispatch.sender)!.message });
  assert.equal(gmailPointer.result, 'open_this');
  assert.equal(new URL(String(gmailPointer.address)).origin, 'https://mail.google.com');

  const textId = messages.find((one) => one.sender === text.sender)!.message;
  const textLink = await visitor.call('source_open', { message: textId });
  assert.equal(textLink.result, 'open_this');
  const line = String(textLink.address).match(/^\/#\/texts\/([^/]+)\//)?.[1];
  assert.ok(line);
  const thread = await visitor.call('text_thread', { line, message: textId });
  assert.equal(thread.result, 'thread');
  assert.equal((thread.texts as { words: string }[])[0]?.words, text.body);

  const callId = messages.find((one) => one.sender === voicemail.sender)!.message;
  const callLink = await visitor.call('source_open', { message: callId });
  assert.deepEqual([callLink.result, callLink.address], ['open_this', `/#/calls/${callId}`]);
  const call = await visitor.call('call_get', { message: callId });
  assert.equal(call.result, 'call');
  assert.equal((call.call as { words: string }).words, voicemail.body);
  assert.equal((await screen(install).call('source_open', { message: callId })).result, 'not_signed_in');

  const notes = 'Backup plan: keep the crew and pump until noon, pending dispatch and inspection clearance.';
  assert.equal((await visitor.call('matter_edit', { matter, version: details.version, notes })).result, 'changed');
  assert.equal((await visitor.call('matter_set_state', { matter, to: 'waiting' })).result, 'changed');
  assert.deepEqual(await titles('waiting'), [northbank.matters.pour.title]);
  assert.ok(!(await titles('brief')).includes(northbank.matters.pour.title));
  assert.equal((await visitor.call('matter_set_state', { matter, to: 'open' })).result, 'changed');
  assert.deepEqual(await titles('brief'), all);
  assert.equal(((await visitor.call('matter_get', { matter })).matter as Matter).notes, notes);
});
