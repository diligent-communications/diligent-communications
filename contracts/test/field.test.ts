import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FIELD_LIMITS, isField, isFieldValue } from '../field.ts';
import type { Field } from '../field.ts';

const budget: Field = { id: 'f1a2b3c4d5e6f708', version: 1, name: 'Budget', type: 'number', choices: [], archived: false };
const stage: Field = { id: 'f1a2b3c4d5e6f709', version: 3, name: 'Stage', type: 'choice', choices: [{ id: 'c1', name: 'Quote' }, { id: 'c2', name: 'Booked' }], archived: true };

test('a field is a name, a type and, for a choice, its list, each within its rule', () => {
  assert.equal(isField(budget), true);
  assert.equal(isField(stage), true);
  assert.equal(isField({ ...budget, type: 'text' }), true);
  assert.equal(isField({ ...budget, type: 'date' }), true);
  // Names are compared with the case of A to Z aside, as the database does, and no other letter.
  assert.equal(isField({ ...stage, choices: [{ id: 'c1', name: 'Été' }, { id: 'c2', name: 'été' }] }), true);
  assert.equal(isField({ ...stage, choices: Array.from({ length: FIELD_LIMITS.choices }, (_, n) => ({ id: `c${n + 1}`, name: `Choice ${n + 1}` })) }), true);

  for (const value of [
    { ...budget, extra: 1 },
    { ...budget, id: 'F1' },
    { ...budget, version: 0 },
    { ...budget, name: '' },
    { ...budget, name: 'Budget ' },
    { ...budget, name: 'a'.repeat(FIELD_LIMITS.name + 1) },
    { ...budget, type: 'contact' },
    { ...budget, archived: 'no' },
    // Only a choice field has choices, and it has at least one.
    { ...budget, choices: [{ id: 'c1', name: 'Quote' }] },
    { ...stage, choices: [] },
    { ...stage, choices: Array.from({ length: FIELD_LIMITS.choices + 1 }, (_, n) => ({ id: `c${n + 1}`, name: `Choice ${n + 1}` })) },
    { ...stage, choices: [{ id: 'c1', name: 'Quote' }, { id: 'c1', name: 'Booked' }] },
    { ...stage, choices: [{ id: 'c1', name: 'Quote' }, { id: 'c2', name: 'quote' }] },
    { ...stage, choices: [{ id: 'c0', name: 'Quote' }] },
    { ...stage, choices: [{ id: 'c1', name: 'a'.repeat(FIELD_LIMITS.choice + 1) }] },
    { ...stage, choices: [{ id: 'c1', name: 'Quote', colour: 'red' }] },
  ]) {
    assert.equal(isField(value), false, JSON.stringify(value).slice(0, 160));
  }
});

test('a value is one its field can hold, and an empty value is no value', () => {
  const text = { ...budget, type: 'text' as const };
  const date = { ...budget, type: 'date' as const };
  for (const [field, value] of [
    [text, 'Call before ten'],
    [text, 'a'.repeat(FIELD_LIMITS.value)],
    [budget, '1200'],
    [budget, '-3.25'],
    [budget, '1234567890123.1234'],
    [date, '2026-12-01'],
    [stage, 'c2'],
  ] as const) {
    assert.equal(isFieldValue(field, value), true, `${field.type} ${value}`);
  }
  for (const [field, value] of [
    [text, ''],
    [text, ' padded'],
    [text, 'two\nlines'],
    [text, 'a'.repeat(FIELD_LIMITS.value + 1)],
    [budget, ''],
    [budget, '1,200'],
    [budget, '1e3'],
    [budget, '12345678901234'],
    [budget, '1.23456'],
    [date, '2026-02-30'],
    [date, '0000-12-31'],
    [date, 'Friday'],
    [stage, 'c3'],
    [stage, 'Quote'],
    [text, 7],
  ] as const) {
    assert.equal(isFieldValue(field, value), false, `${field.type} ${String(value)}`);
  }
});
