import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isBriefLine } from '../brief-line.ts';
import type { BriefLine } from '../brief-line.ts';

const line: BriefLine = {
  since: '2026-11-27T09:00:00.000Z',
  from: { kind: 'mail', account: 'a1b2' },
  person: { id: 'p1', name: 'A made-up neighbour', state: 'proposed', more: 1 },
};

test('a Brief line is since when, where from and who with, each within its rule, and holds no word of a message', () => {
  assert.equal(isBriefLine(line), true);
  assert.equal(isBriefLine({ ...line, from: null, person: null }), true);
  assert.equal(isBriefLine({ ...line, from: { kind: 'call', account: 'phone1' } }), true);
  assert.equal(isBriefLine({ ...line, from: { kind: 'call', account: 'phone1', via: 'voicemail' } }), true);
  assert.equal(isBriefLine({ ...line, person: { ...line.person, state: 'active', more: 0 } }), true);

  const { since: _since, ...missing } = line;
  for (const value of [
    missing,
    { ...line, extra: 'no' },
    { ...line, since: '2026-11-27' },
    { ...line, since: null },
    { ...line, from: { kind: 'fax', account: 'a1b2' } },
    { ...line, from: { kind: 'mail', account: 'someone@example.com' } },
    { ...line, from: { kind: 'call', account: 'phone1', via: 'missed' } },
    { ...line, from: { kind: 'call', account: 'phone1', via: undefined } },
    { ...line, from: { kind: 'mail', account: 'a1b2', via: 'voicemail' } },
    // Where it came from carries no word of the message.
    { ...line, from: { kind: 'mail', account: 'a1b2', sender: 'A made-up supplier' } },
    { ...line, from: { kind: 'mail', account: 'a1b2', subject: 'Invoice' } },
    { ...line, person: { ...line.person, state: 'removed' } },
    { ...line, person: { ...line.person, more: -1 } },
    { ...line, person: { ...line.person, more: 1.5 } },
    { ...line, person: { ...line.person, name: '' } },
    { ...line, person: { ...line.person, name: 'a'.repeat(101) } },
    { ...line, person: { ...line.person, id: 'P1' } },
    { ...line, person: { ...line.person, extra: 1 } },
  ]) {
    assert.equal(isBriefLine(value), false, JSON.stringify(value));
  }
});
