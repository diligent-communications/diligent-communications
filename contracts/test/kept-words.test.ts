import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ACTIVITY_FIELDS } from '../activity.ts';
import { KEPT_WORDS_FIELDS, isKeptWords } from '../kept-words.ts';
import type { KeptWords } from '../kept-words.ts';
import { LINE_FIELDS, LINE_FRESHNESS_FIELDS } from '../line.ts';
import { SOURCE_MESSAGE_FIELDS } from '../source-message.ts';

const text: KeptWords = {
  message: '4f2a9c01',
  with: '+13605550142',
  sender: '+13605550142',
  direction: 'in',
  words: 'The made-up words of a text.\nA second line.',
  attachments: 2,
  words_by: '',
  by: 'device:4f2a9c01',
  remove_after: '2027-11-20T09:15:00.000Z',
};

test('kept words have exactly their fields, and the time after which they must not be returned', () => {
  assert.equal(isKeptWords(text), true);
  assert.deepEqual([...KEPT_WORDS_FIELDS].sort(), Object.keys(text).sort());
  assert.equal(isKeptWords({ ...text, by: 'you' }), true);
  // A call's transcript says what made it. A call with no words keeps who it
  // was with.
  assert.equal(isKeptWords({ ...text, direction: 'out', words: 'A made-up transcript.', attachments: 0, words_by: 'a made-up transcriber' }), true);
  assert.equal(isKeptWords({ ...text, with: '', sender: '', words: '', attachments: 0 }), true);

  const { remove_after: _after, ...forever } = text;
  const { by: _by, ...withoutIntake } = text;
  for (const value of [
    // Words with no time to remove them by are not kept words.
    forever,
    withoutIntake,
    { ...text, by: 'agent:4f2a9c01' },
    { ...text, by: 'device:' },
    { ...text, remove_after: null },
    { ...text, remove_after: 'in a year' },
    { ...text, remove_after: '2027-11-20' },
    { ...text, message: 'Not An ID' },
    { ...text, direction: 'sideways' },
    { ...text, attachments: -1 },
    { ...text, attachments: 1.5 },
    { ...text, attachments: '2 pictures' },
    { ...text, words: null },
    { ...text, words: 'a\u0000b' },
    { ...text, with: 'two\nlines' },
    { ...text, sender: 7 },
    { ...text, words_by: 'two\nlines' },
    // No audio and no picture is kept with them.
    { ...text, audio: 'anything' },
    { ...text, picture: 'anything' },
    null,
  ]) {
    assert.equal(isKeptWords(value), false, JSON.stringify(value));
  }
});

test('nothing else holds them: no field of kept words is a field of a source message, a line or an activity line', () => {
  const elsewhere: readonly string[] = [...SOURCE_MESSAGE_FIELDS, ...LINE_FIELDS, ...LINE_FRESHNESS_FIELDS, ...ACTIVITY_FIELDS];
  for (const field of KEPT_WORDS_FIELDS) {
    assert.equal(elsewhere.includes(field), false, field);
  }
  // Kept words name their message by its ID, and carry none of its other fields.
  for (const field of SOURCE_MESSAGE_FIELDS) {
    assert.equal((KEPT_WORDS_FIELDS as readonly string[]).includes(field), false, field);
  }
});
