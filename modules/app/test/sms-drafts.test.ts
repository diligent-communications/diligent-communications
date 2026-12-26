import assert from 'node:assert/strict';
import { test } from 'node:test';

const { draftInput, replySource, smsWordsFit, SMS_UNKNOWN } = await import(new URL('../public/sms-drafts.js', import.meta.url).href);

test('a draft copies the reviewed destination and exact words into the v2 save request', () => {
  const source = replySource({ origin: 'conversation', thread: 'thread', line: 'source' });
  const selection = { line: 'send', phone: 'device', sender_binding: 'generation', revision: 'revision', to: '+13605550131', name: 'Sample' };
  const text = '  Exact draft\n\n';
  const input = draftInput(source, selection, text, { id: 'draft', version: 3 });
  assert.deepEqual(input, { origin: 'conversation', thread: 'thread', source_line: 'source',
    line: 'send', phone: 'device', sender_binding: 'generation', revision: 'revision', to: '+13605550131', text, id: 'draft', version: 3 });
  assert.equal(smsWordsFit('é'.repeat(1024)), true);
  assert.equal(smsWordsFit('é'.repeat(1025)), false);
  assert.equal(smsWordsFit('\n\t '), false);
  assert.equal(SMS_UNKNOWN, 'Send status unknown — check your phone before sending again');
});
