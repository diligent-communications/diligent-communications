import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LINE_FIELDS, LINE_FRESHNESS_FIELDS, LINE_LABEL_LIMIT, LINE_NUMBER_LIMIT, isLine, isLineFreshness } from '../line.ts';
import type { Line, LineFreshness } from '../line.ts';
import { isSourceMessage } from '../source-message.ts';

const line: Line = { id: '7d20b6e1', label: 'Work phone', number: '(360) 555-0142' };

test('a line has exactly its three fields: its own ID, a label, and the number as the phone reported it', () => {
  assert.equal(isLine(line), true);
  assert.deepEqual([...LINE_FIELDS].sort(), Object.keys(line).sort());
  // The number is kept as it was reported, in whatever form, or not at all.
  for (const number of ['+13605550142', '360 555 0142', '55501', null]) {
    assert.equal(isLine({ ...line, number }), true, String(number));
  }
  const { label: _label, ...missing } = line;
  for (const value of [
    missing,
    { ...line, device: '9c41' },
    { ...line, id: 'Not An ID' },
    { ...line, label: '' },
    { ...line, label: 'a'.repeat(LINE_LABEL_LIMIT + 1) },
    { ...line, label: 'two\nlines' },
    { ...line, number: '' },
    { ...line, number: '5'.repeat(LINE_NUMBER_LIMIT + 1) },
    { ...line, number: 3605550142 },
    null,
  ]) {
    assert.equal(isLine(value), false, JSON.stringify(value));
  }
});

test('a line is named by its own ID, never by its number', () => {
  // The number is no ID: it cannot stand where the line's ID does.
  assert.equal(isLine({ ...line, id: line.number }), false);
  assert.equal(isLine({ ...line, id: '+13605550142' }), false);
  // Two lines that report the same number are still two lines.
  const other: Line = { ...line, id: '0a55c9f2' };
  assert.equal(isLine(other), true);
  assert.notEqual(other.id, line.id);
  // A text's account is the line's ID.
  const text = {
    id: '4f2a9c01',
    kind: 'text',
    account: line.id,
    provider_id: '4812:9f3c1a',
    thread: null,
    happened_at: '2026-11-20T09:15:00.000Z',
    noticed_at: '2026-11-20T09:15:04.000Z',
    hints: ['in', 'sms'],
    reachable: 'yes',
    outcome: null,
    reason: null,
    outcome_by: null,
    outcome_at: null,
    run: null,
  };
  assert.equal(isSourceMessage(text), true);
  assert.equal(isSourceMessage({ ...text, account: line.number }), false);
});

const fresh: LineFreshness = {
  last_check_in: { at: '2026-11-20T09:00:00.000Z', by: 'device:9c41' },
  last_try: { at: '2026-11-20T09:30:00.000Z', result: 'noted', complete: false, by: 'device:9c41' },
};

test("a line's freshness is its last complete check-in and its last try, kept apart", () => {
  assert.equal(isLineFreshness(fresh), true);
  assert.deepEqual([...LINE_FRESHNESS_FIELDS].sort(), Object.keys(fresh).sort());
  // A line nothing has checked in for yet has neither.
  assert.equal(isLineFreshness({ last_check_in: null, last_try: null }), true);
  // A try that was not complete moves no complete check-in.
  assert.equal(isLineFreshness({ ...fresh, last_check_in: null }), true);
  assert.equal(isLineFreshness({ ...fresh, last_try: { ...fresh.last_try, complete: true, by: 'you' } }), true);

  for (const value of [
    { last_check_in: fresh.last_check_in },
    { ...fresh, state: 'fresh' },
    { ...fresh, last_check_in: '2026-11-20T09:00:00.000Z' },
    { ...fresh, last_check_in: { at: '2026-11-20T09:00:00.000Z' } },
    { ...fresh, last_check_in: { at: 'this morning', by: 'device:9c41' } },
    { ...fresh, last_check_in: { at: '2026-11-20T09:00:00.000Z', by: 'a phone' } },
    { ...fresh, last_try: { at: '2026-11-20T09:30:00.000Z', by: 'device:9c41' } },
    { ...fresh, last_try: { ...fresh.last_try, complete: 'yes' } },
    // A result is a name, never a sentence.
    { ...fresh, last_try: { ...fresh.last_try, result: 'Nothing left to send' } },
    { ...fresh, last_try: { ...fresh.last_try, words: 'See you at four.' } },
    null,
  ]) {
    assert.equal(isLineFreshness(value), false, JSON.stringify(value));
  }
});
