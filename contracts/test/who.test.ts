import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isActivityEntry } from '../activity.ts';
import { isAgent } from '../agent.ts';
import { DOORS, LEVELS, OPEN_DOORS, isAgentLevel, isCaller, isDoors, isLevel, isWho, levelOf, levelReaches, whoOf } from '../who.ts';
import type { Caller, Doors } from '../who.ts';

test('each level includes the ones before it, and an agent level stops at Act', () => {
  assert.equal(levelReaches('you', 'read'), true);
  assert.equal(levelReaches('you', 'you'), true);
  assert.equal(levelReaches('prepare', 'read'), true);
  assert.equal(levelReaches('prepare', 'prepare'), true);
  assert.equal(levelReaches('read', 'prepare'), false);
  assert.equal(levelReaches('prepare', 'you'), false);
  assert.equal(levelReaches('read', 'you'), false);
  assert.equal(levelReaches('act', 'prepare'), true);
  assert.equal(levelReaches('act', 'you'), false);
  assert.equal(levelReaches('prepare', 'act'), false);

  assert.equal(isLevel('you'), true);
  assert.equal(isAgentLevel('you'), false);
  assert.equal(isAgentLevel('prepare'), true);
  assert.equal(isAgentLevel('act'), true);
  for (const value of ['', 'Read', 'Act', null, 1]) {
    assert.equal(isLevel(value), false);
  }
});

test('who did it is the person, the install, a named agent or a named device', () => {
  for (const value of ['you', 'diligent', 'agent:4f2a', 'device:9']) {
    assert.equal(isWho(value), true);
  }
  for (const value of ['', 'agent', 'agent:', 'agent:A', 'agent:a:b', 'person:1', 'nobody', null, 7]) {
    assert.equal(isWho(value), false);
  }
});

test('a caller is nobody, the person with a session ID, or an agent with a level', () => {
  const nobody: Caller = { kind: 'nobody' };
  const you: Caller = { kind: 'you', session: 'ab12' };
  const agent: Caller = { kind: 'agent', id: '4f2a', name: 'sorter', level: 'read', on: true };
  for (const caller of [nobody, you, agent]) {
    assert.equal(isCaller(caller), true);
  }
  assert.equal(whoOf(nobody), null);
  assert.equal(whoOf(you), 'you');
  assert.equal(whoOf(agent), 'agent:4f2a');
  assert.equal(levelOf(nobody), null);
  assert.equal(levelOf(you), 'you');
  assert.equal(levelOf(agent), 'read');

  for (const value of [
    null,
    {},
    { kind: 'nobody', level: 'you' },
    { kind: 'you' },
    { kind: 'you', session: 'ab12', level: 'you' },
    { kind: 'agent', id: '4f2a', name: 'sorter', level: 'you', on: true },
    { kind: 'agent', id: '4f2a', name: '', level: 'read', on: true },
    { kind: 'agent', id: '4f2a', name: 'sorter', level: 'read', on: 'yes' },
    { kind: 'device', id: '9' },
  ]) {
    assert.equal(isCaller(value), false);
  }
});

const doors: Doors = { texts: true, calls: false, contacts_in: true, people_out: false };

test('a device is recorded as device:<id> and holds no level', () => {
  const device: Caller = { kind: 'device', id: '9c41', on: true, doors };
  assert.equal(isCaller(device), true);
  assert.equal(isCaller({ ...device, on: false }), true);
  assert.equal(whoOf(device), 'device:9c41');
  assert.equal(isWho(whoOf(device)), true);
  assert.equal(levelOf(device), null);
  assert.deepEqual([...LEVELS], ['read', 'prepare', 'act', 'you']);
  assert.equal(isLevel('device'), false);
  assert.equal(isAgentLevel('device'), false);

  for (const value of [
    { ...device, level: 'you' },
    { ...device, level: 'read' },
    { ...device, session: 'ab12' },
    { ...device, id: 'Not An ID' },
    { ...device, on: 'yes' },
    { ...device, doors: undefined },
    { ...device, doors: { ...doors, texts: 'on' } },
    { kind: 'device', id: '9c41', on: true },
    { kind: 'device', id: '9c41', doors },
  ]) {
    assert.equal(isCaller(value), false, JSON.stringify(value));
  }
});

test('a capture device has exactly four doors, each a switch, and the fourth is reserved and off', () => {
  assert.deepEqual([...DOORS], ['texts', 'calls', 'contacts_in', 'people_out']);
  assert.equal(isDoors(doors), true);
  assert.equal(isDoors({ texts: false, calls: false, contacts_in: false, people_out: false }), true);
  assert.equal(isDoors({ texts: true, calls: true, contacts_in: true, people_out: false }), true);
  // A device reads nothing, so the one door that would let it is never on.
  assert.equal(isDoors({ ...doors, people_out: true }), false);
  // The type says so too: the fourth door is the one value it can have, so
  // code that switched it on would not compile. The three a person can switch
  // are the others.
  // @ts-expect-error `people_out` is never true.
  const open: Doors = { ...doors, people_out: true };
  assert.equal(isDoors(open), false);
  const off: false = doors.people_out;
  assert.equal(off, false);
  assert.deepEqual([...OPEN_DOORS], ['texts', 'calls', 'contacts_in']);
  assert.deepEqual(DOORS.filter((door) => !OPEN_DOORS.some((one) => one === door)), ['people_out']);
  assert.equal(isCaller({ kind: 'device', id: '9c41', on: true, doors: { ...doors, people_out: true } }), false);
  const { people_out: _out, ...three } = doors;
  for (const value of [three, { ...doors, voicemail: true }, { ...doors, calls: 1 }, { ...doors, people_out: null }, [], null]) {
    assert.equal(isDoors(value), false, JSON.stringify(value));
  }
});

test('an agent has exactly its six fields and never a token', () => {
  const agent = {
    id: '4f2a',
    name: 'sorter',
    level: 'prepare',
    on: true,
    made_at: '2026-01-02T03:04:05Z',
    last_used_at: null,
  };
  assert.equal(isAgent(agent), true);
  assert.equal(isAgent({ ...agent, level: 'act' }), true);
  assert.equal(isAgent({ ...agent, last_used_at: '2026-01-03T00:00:00.000Z' }), true);
  assert.equal(isAgent({ ...agent, token: 'anything' }), false);
  assert.equal(isAgent({ ...agent, level: 'you' }), false);
  assert.equal(isAgent({ ...agent, on: 1 }), false);
  assert.equal(isAgent({ ...agent, made_at: 'yesterday' }), false);
  assert.equal(isAgent({ ...agent, name: '' }), false);
});

test('an activity line has exactly its five fields, with nowhere to put content', () => {
  const entry = { at: '2026-01-02T03:04:05.006Z', who: 'agent:4f2a', operation: 'agent_set', on: 'agent:4f2a', result: 'changed' };
  assert.equal(isActivityEntry(entry), true);
  assert.equal(isActivityEntry({ ...entry, on: null }), true);
  assert.equal(isActivityEntry({ ...entry, who: 'diligent' }), true);
  assert.equal(isActivityEntry({ ...entry, note: 'some words' }), false);
  assert.equal(isActivityEntry({ ...entry, who: 'someone' }), false);
  assert.equal(isActivityEntry({ ...entry, on: 'a sentence of words' }), false);
  assert.equal(isActivityEntry({ ...entry, result: 'Changed it' }), false);
  assert.equal(isActivityEntry({ ...entry, operation: 'agent set' }), false);
  assert.equal(isActivityEntry({ ...entry, at: '2026-01-02' }), false);
});
