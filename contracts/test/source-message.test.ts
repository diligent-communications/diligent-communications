import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RECEIPT_COUNT_FIELDS, isReceipt, isSortRun } from '../sort-run.ts';
import type { Receipt, ReceiptCounts, SortRun } from '../sort-run.ts';
import { CAPTURE_HINTS, HANDOVER_LEVELS, SOURCE_KINDS, SOURCE_LIMITS, SOURCE_MESSAGE_FIELDS, handoverOf, isHandoverLevel, isProviderId, isReading, isSourceMessage } from '../source-message.ts';
import type { SourceMessage } from '../source-message.ts';

const waiting: SourceMessage = {
  id: '4f2a9c01',
  kind: 'mail',
  account: 'work',
  provider_id: '18c2f0a1b7d3e9f4',
  thread: '18c2f0a1b7d30000',
  happened_at: '2026-11-20T09:15:00.000Z',
  noticed_at: '2026-11-20T09:20:00.000Z',
  hints: ['INBOX', 'Label_42'],
  reachable: 'yes',
  outcome: null,
  reason: null,
  outcome_by: null,
  outcome_at: null,
  run: null,
};

const sorted = { outcome_by: 'agent:4f2a', outcome_at: '2026-11-20T10:00:00.000Z', run: 'a1b2c3d4' } as const;

test('a source message has exactly its fields, and none for a subject, a sender or a body', () => {
  assert.equal(isSourceMessage(waiting), true);
  assert.deepEqual([...SOURCE_MESSAGE_FIELDS].sort(), Object.keys(waiting).sort());
  for (const word of ['subject', 'sender', 'body', 'from', 'words', 'text']) {
    assert.equal((SOURCE_MESSAGE_FIELDS as readonly string[]).includes(word), false, word);
  }
  assert.equal(isSourceMessage({ ...waiting, thread: null, hints: [] }), true);

  const { thread: _thread, ...missing } = waiting;
  const broken: unknown[] = [
    missing,
    { ...waiting, body: 'Dear all' },
    { ...waiting, id: 'Not An ID' },
    { ...waiting, kind: 'letter' },
    // The account is this install's own ID, never a mail address.
    { ...waiting, account: 'someone@example.com' },
    // A provider's ID holds no space, so it cannot hold a sentence.
    { ...waiting, provider_id: 'two words' },
    { ...waiting, provider_id: '' },
    { ...waiting, provider_id: 'a'.repeat(SOURCE_LIMITS.provider_id + 1) },
    { ...waiting, thread: 'two words' },
    { ...waiting, happened_at: '20 November' },
    { ...waiting, noticed_at: null },
    { ...waiting, hints: ['a label with words'] },
    { ...waiting, hints: ['a'.repeat(SOURCE_LIMITS.hint + 1)] },
    { ...waiting, hints: Array.from({ length: SOURCE_LIMITS.hints + 1 }, (_, index) => `L${index}`) },
    { ...waiting, hints: 'INBOX' },
    { ...waiting, reachable: 'maybe' },
  ];
  for (const value of broken) {
    assert.equal(isSourceMessage(value), false, JSON.stringify(value));
  }
});

test('a text and a call are the same row as a mail: IDs, times and hints, and none of their words', () => {
  const text: SourceMessage = { ...waiting, kind: 'text', account: '7d20b6e1', provider_id: '4812:9f3c1a', thread: 't-19', hints: ['in', 'sms'] };
  const call: SourceMessage = { ...waiting, kind: 'call', account: '7d20b6e1', provider_id: '377:0b7e22', thread: null, hints: ['in', 'missed'] };
  for (const message of [text, call]) {
    assert.equal(isSourceMessage(message), true, message.kind);
    // The same fields as a mail's row, and no other.
    assert.deepEqual(Object.keys(message).sort(), [...SOURCE_MESSAGE_FIELDS].sort(), message.kind);
    for (const [field, value] of [['body', 'See you at four.'], ['words', 'See you at four.'], ['with', '+13605550142'], ['sender', 'A made-up sender'], ['direction', 'in']]) {
      assert.equal(isSourceMessage({ ...message, [field as string]: value }), false, `${message.kind} ${field}`);
    }
    // Its account is the line's ID, never the line's number.
    assert.equal(isSourceMessage({ ...message, account: '+13605550142' }), false, message.kind);
    assert.equal(isSourceMessage({ ...message, account: '(360) 555-0142' }), false, message.kind);
  }
});

test('a text or a call carries only the hints a capture device may say of it, and a mail keeps its label IDs', () => {
  assert.deepEqual([...CAPTURE_HINTS], ['in', 'out', 'sms', 'mms', 'rcs', 'missed', 'voicemail']);
  for (const hint of CAPTURE_HINTS) {
    assert.equal(isProviderId(hint, SOURCE_LIMITS.hint), true, hint);
  }
  assert.equal(isSourceMessage({ ...waiting, kind: 'text', hints: ['out', 'mms'] }), true);
  assert.equal(isSourceMessage({ ...waiting, kind: 'text', hints: ['in', 'rcs'] }), true);
  assert.equal(isSourceMessage({ ...waiting, kind: 'call', hints: ['in', 'voicemail'] }), true);
  assert.equal(isSourceMessage({ ...waiting, kind: 'call', hints: [...CAPTURE_HINTS] }), true);
  assert.equal(isSourceMessage({ ...waiting, kind: 'text', hints: [] }), true);
  // Any other hint is refused on a text or a call, however much it looks
  // like an ID: a free slot would be a place for words to outlive their year.
  for (const kind of ['text', 'call']) {
    for (const hint of ['see-you-at-four', 'see_you_at_four', 'INBOX', 'Label_42', 'IN', 'sms2', 'other', 'see you at four', '', 7, null]) {
      assert.equal(isSourceMessage({ ...waiting, kind, hints: [hint] }), false, `${kind} ${hint}`);
      assert.equal(isSourceMessage({ ...waiting, kind, hints: ['in', hint] }), false, `${kind} in, ${hint}`);
    }
  }
  // A mail's own check is as it was: any label ID, and no sentence.
  for (const hint of ['see-you-at-four', 'INBOX', 'Label_42', 'in', 'other']) {
    assert.equal(isSourceMessage({ ...waiting, hints: [hint] }), true, `mail ${hint}`);
  }
  assert.equal(isSourceMessage({ ...waiting, hints: ['see you at four'] }), false);
});

test('the handover level is for mail only: a text or a call is handed whole at either level', () => {
  for (const level of HANDOVER_LEVELS) {
    assert.equal(handoverOf('mail', level), level);
    assert.equal(handoverOf('text', level), 'full');
    assert.equal(handoverOf('call', level), 'full');
  }
  assert.deepEqual([...SOURCE_KINDS], ['mail', 'text', 'call']);
});

test('a waiting message says nothing about an outcome, and a sorted one says who, when and in which run', () => {
  assert.equal(isSourceMessage({ ...waiting, ...sorted, outcome: 'linked' }), true);
  assert.equal(isSourceMessage({ ...waiting, ...sorted, outcome: 'no_action' }), true);
  assert.equal(isSourceMessage({ ...waiting, ...sorted, outcome: 'no_action', reason: 'gone before sorting', outcome_by: 'diligent' }), true);
  assert.equal(isSourceMessage({ ...waiting, ...sorted, outcome: 'held', reason: 'Not sure which job this is.' }), true);

  const broken: unknown[] = [
    // Waiting, yet it names an outcome's who, when, run or reason.
    { ...waiting, outcome_by: 'you' },
    { ...waiting, outcome_at: sorted.outcome_at },
    { ...waiting, run: sorted.run },
    { ...waiting, reason: 'A reason with no outcome.' },
    // Sorted, yet it does not say who, when or in which run.
    { ...waiting, ...sorted, outcome: 'linked', outcome_by: null },
    { ...waiting, ...sorted, outcome: 'linked', outcome_at: null },
    { ...waiting, ...sorted, outcome: 'linked', run: null },
    { ...waiting, ...sorted, outcome: 'linked', outcome_by: 'somebody' },
    { ...waiting, ...sorted, outcome: 'sorted' },
    // Held needs its reason. Linked has none.
    { ...waiting, ...sorted, outcome: 'held' },
    { ...waiting, ...sorted, outcome: 'held', reason: '' },
    { ...waiting, ...sorted, outcome: 'linked', reason: 'A reason.' },
    { ...waiting, ...sorted, outcome: 'held', reason: 'a'.repeat(SOURCE_LIMITS.reason + 1) },
  ];
  for (const value of broken) {
    assert.equal(isSourceMessage(value), false, JSON.stringify(value));
  }
  assert.equal(isSourceMessage({ ...waiting, ...sorted, outcome: 'held', reason: 'a'.repeat(SOURCE_LIMITS.reason) }), true);
});

test('the handover level is full or reference, and a read has one named result', () => {
  assert.equal(isHandoverLevel('full'), true);
  assert.equal(isHandoverLevel('reference'), true);
  assert.equal(isHandoverLevel('none'), false);

  assert.equal(isReading({ result: 'read', words: { sender: 'A made-up sender', subject: '', body: 'Made-up words.' } }), true);
  for (const result of ['gone', 'needs_sign_in', 'not_reachable', 'refused_address']) {
    assert.equal(isReading({ result }), true, result);
    // Only a read carries words.
    assert.equal(isReading({ result, words: { sender: '', subject: '', body: '' } }), false, result);
  }
  assert.equal(isReading({ result: 'rate_limited', wait_seconds: 30 }), true);
  assert.equal(isReading({ result: 'rate_limited', wait_seconds: null }), true);
  for (const value of [{ result: 'read' }, { result: 'read', words: { sender: 'x', subject: 'y' } }, { result: 'rate_limited' }, { result: 'rate_limited', wait_seconds: -1 }, { result: 'empty' }, null]) {
    assert.equal(isReading(value), false, JSON.stringify(value));
  }
});

const open: SortRun = {
  id: 'a1b2c3d4',
  by: 'agent:4f2a',
  started_at: '2026-11-20T10:00:00.000Z',
  active_at: '2026-11-20T10:04:00.000Z',
  ended_at: null,
  ended: null,
  ended_by: null,
};

const ended: SortRun = { ...open, ended_at: '2026-11-20T10:05:00.000Z', ended: 'finished', ended_by: 'agent:4f2a' };

const counts: ReceiptCounts = { account: 'work', offered: 8, no_action: 2, linked: 4, held: 1, gone: 1, left_waiting: 0, not_offered: 0 };

test('a sort run is open, or says when, how and by whom it ended', () => {
  assert.equal(isSortRun(open), true);
  assert.equal(isSortRun(ended), true);
  assert.equal(isSortRun({ ...ended, ended: 'timed_out', ended_by: 'diligent' }), true);
  for (const value of [
    { ...open, ended: 'finished' },
    { ...ended, ended_by: null },
    { ...ended, ended_at: null },
    { ...ended, ended: 'abandoned' },
    { ...open, by: 'nobody' },
    { ...open, extra: 1 },
  ]) {
    assert.equal(isSortRun(value), false, JSON.stringify(value));
  }
});

test('a receipt accounts for every message its run was offered, and is complete only when nothing is left', () => {
  const receipt: Receipt = { run: ended, complete: true, accounts: [counts] };
  assert.equal(isReceipt(receipt), true);
  assert.deepEqual(Object.keys(counts), [...RECEIPT_COUNT_FIELDS]);

  const partial: ReceiptCounts = { ...counts, linked: 1, left_waiting: 3 };
  assert.equal(isReceipt({ run: ended, complete: false, accounts: [counts, { ...partial, account: 'home' }] }), true);
  assert.equal(isReceipt({ run: ended, complete: false, accounts: [{ ...counts, not_offered: 2 }] }), true);
  assert.equal(isReceipt({ run: ended, complete: true, accounts: [] }), true);

  const broken: unknown[] = [
    // The counts do not add up to what was offered.
    { run: ended, complete: true, accounts: [{ ...counts, linked: 3 }] },
    // Something is left, yet it says complete; nothing is left, yet it says partial.
    { run: ended, complete: true, accounts: [partial] },
    { run: ended, complete: true, accounts: [{ ...counts, not_offered: 1 }] },
    { run: ended, complete: false, accounts: [counts] },
    // An open run has no receipt.
    { run: open, complete: true, accounts: [counts] },
    { run: ended, complete: true, accounts: [counts, counts] },
    { run: ended, complete: true, accounts: [{ ...counts, held: -1, linked: 6 }] },
    { run: ended, complete: true, accounts: [{ ...counts, account: 'Work Mail' }] },
    { run: ended, complete: true },
  ];
  for (const value of broken) {
    assert.equal(isReceipt(value), false, JSON.stringify(value));
  }
});
