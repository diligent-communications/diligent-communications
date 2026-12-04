// The one normaliser for ways to reach a person. Every number is made up, in
// the reserved 555-01xx range or the drama ranges of other countries.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { REACH_FIELDS, REACH_SHOWN_LIMIT, isReach, reachKey, reachKindOf } from '../reach.ts';
import type { Reach } from '../reach.ts';

const same = (a: string, b: string): boolean => reachKey(a) !== '' && reachKey(a) === reachKey(b);

test('each rule of the table gives the identity it says', () => {
  for (const [given, key] of [
    ['Dana@Example.com', 'mail:dana@example.com'],
    ['+1 360 555 0142', 'e164:+13605550142'],
    ['011 44 20 7946 0958', 'e164:+442079460958'],
    ['0044 20 7946 0958', 'e164:+442079460958'],
    ['(360) 555-0142', 'e164:+13605550142'],
    ['1-360-555-0142', 'e164:+13605550142'],
    ['442079460958', 'e164:+442079460958'],
    ['22395', 'short:22395'],
    ['6-1-1', 'short:611'],
    ['CedarBank', 'sender:cedarbank'],
    ['CEDAR-1', 'sender:cedar-1'],
    ['***', 'sender:***'],
    ['555-0142', 'dial:5550142'],
    ['02079460958', 'dial:02079460958'],
    ['123456789', 'dial:123456789'],
    ['tel:+1-360-555-0142', 'e164:+13605550142'],
    ['3605550142/TYPE=PLMN', 'e164:+13605550142'],
  ] as const) {
    assert.equal(reachKey(given), key, given);
  }
});

test('a bare North American number and its +1 forms are one identity', () => {
  const expected = reachKey('(360) 555-0142');
  for (const form of ['360.555.0142', '360 555 0142', '3605550142', '+13605550142', '+1 360 555 0142', '1-360-555-0142', '1 (360) 555-0142']) {
    assert.equal(reachKey(form), expected, form);
  }
});

test('international numbers never match by their last ten digits', () => {
  const uk = reachKey('+44 20 7946 0958');
  const otherCountrySameTail = reachKey('+33 20 7946 0958');
  const nanpSameTail = reachKey('2079460958');
  assert.notEqual(uk, otherCountrySameTail);
  assert.notEqual(uk, nanpSameTail);
  assert.notEqual(otherCountrySameTail, nanpSameTail);
  // The same ten digits behind another country code are another number.
  assert.notEqual(reachKey('+443605550142'), reachKey('+13605550142'));
  assert.notEqual(reachKey('+443605550142'), reachKey('3605550142'));
});

test('the usual international dialling prefixes keep the country code', () => {
  const expected = reachKey('+44 20 7946 0958');
  assert.equal(reachKey('0044 20 7946 0958'), expected);
  assert.equal(reachKey('011 44 20 7946 0958'), expected);
  assert.equal(reachKey('442079460958'), expected);
});

test('an ambiguous local dial string matches only itself: no area code or country is guessed', () => {
  assert.notEqual(reachKey('123456789'), reachKey('+123456789'));
  assert.notEqual(reachKey('02079460958'), reachKey('+442079460958'));
  assert.ok(same('555-0142', '5550142'));
  assert.equal(same('555-0142', '(360) 555-0142'), false);
});

test('a short code keeps its digits and is never padded or matched by its ending', () => {
  assert.ok(same('6-1-1', '611'));
  assert.equal(same('611', '1611'), false);
  assert.equal(same('12345', '0012345'), false);
  assert.equal(same('22395', '+1 360 552 2395'), false);
});

test('a lettered sender keeps its whole text, in any case', () => {
  assert.ok(same('CEDAR-1', 'cedar-1'));
  assert.equal(same('CEDAR-1', '1'), false);
  assert.equal(same('CEDARPOST', 'CEDARPOSTS'), false);
  // A number spelled with letters is a lettered sender, not its digits.
  assert.equal(same('1-555-CEDARS', '1-555-233277'), false);
  // A number with an extension written in words is not the bare number.
  assert.equal(same('360-555-0142 ext 7', '360-555-0142'), false);
});

test('a mail address is one identity in any case, and its dots and +tags are not folded', () => {
  assert.ok(same('Dana@Example.com', 'dana@example.com'));
  assert.equal(same('dana.k@example.com', 'danak@example.com'), false);
  assert.equal(same('dana+work@example.com', 'dana@example.com'), false);
  // A text sent from a mail address meets the same mail address.
  assert.equal(reachKey(' dana@example.com '), 'mail:dana@example.com');
  // Something that is not a whole address is a lettered sender.
  assert.equal(reachKey('dana@example'), 'sender:dana@example');
  assert.equal(reachKey('dana @example.com'), 'sender:dana @example.com');
});

test('the MMS type ending and the tel scheme do not split a real number', () => {
  assert.ok(same('3605550142/TYPE=PLMN', '+1 360 555 0142'));
  assert.ok(same('tel:+1-360-555-0142', '3605550142'));
});

test('blank input has no identity, and two blanks never match', () => {
  for (const blank of ['', '  ', 'tel:', ' /TYPE=PLMN']) {
    assert.equal(reachKey(blank), '', JSON.stringify(blank));
  }
  assert.equal(same('', ''), false);
});

test('the kind of a key is mail for a mail address and phone for every other identity', () => {
  assert.equal(reachKindOf(reachKey('dana@example.com')), 'mail');
  for (const value of ['+13605550142', '22395', 'CedarBank', '555-0142']) {
    assert.equal(reachKindOf(reachKey(value)), 'phone', value);
  }
});

test('a way to reach a person has exactly its five fields, and its key and kind are those of what is shown', () => {
  const reach: Reach = { id: '3fa94c01', person: '9b1d2c3e4f5a6b7c', kind: 'phone', shown: '(360) 555-0142', key: 'e164:+13605550142' };
  assert.equal(isReach(reach), true);
  assert.deepEqual([...REACH_FIELDS].sort(), Object.keys(reach).sort());
  assert.equal(isReach({ ...reach, kind: 'mail', shown: 'Dana@Example.com', key: 'mail:dana@example.com' }), true);
  const { key: _key, ...missing } = reach;
  for (const value of [
    missing,
    { ...reach, extra: 1 },
    { ...reach, id: 'Not An ID' },
    { ...reach, person: '' },
    { ...reach, kind: 'fax' },
    { ...reach, kind: 'mail' },
    { ...reach, shown: '' },
    { ...reach, shown: 'two\nlines' },
    { ...reach, shown: '5'.repeat(REACH_SHOWN_LIMIT + 1) },
    { ...reach, key: 'e164:+443605550142' },
    { ...reach, shown: '  ', key: '' },
    null,
  ]) {
    assert.equal(isReach(value), false, JSON.stringify(value));
  }
});
