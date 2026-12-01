import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { Write } from '../../../contracts/operation.ts';
import type { Caller } from '../../../contracts/who.ts';
import { openAccess } from '../../access/src/access.ts';
import { PART_TABLES, partsWork } from '../../host/src/parts.ts';
import { madeUp, startInstall } from '../../host/test/helpers/local-install.ts';
import type { Install } from '../../host/test/helpers/local-install.ts';
import { openDoor } from '../../operations/src/door.ts';
import { noReaderYet } from '../../sources/src/sources.ts';
import { SETTING_CHOICES, SETTING_DEFAULTS, settingsOf } from '../src/settings.ts';
import { storeOperations } from '../src/operations.ts';
import { openStore } from '../src/store.ts';
import type { Store } from '../src/store.ts';

let install: Install;
let store: Store;

before(async () => {
  install = await startInstall();
  store = await openStore((await install.database()) as unknown as D1Database, PART_TABLES);
});

after(async () => {
  await install?.close();
});

const you: Caller = { kind: 'you', session: 'ab12' };

test('a setting holds its default until the person changes it, and these five are all there are so far', async () => {
  // The defaults, written here: full, 14 days back, every 15 minutes, no lanes picked.
  const defaults = { handover_level: 'full', mail_look_back_days: 14, mail_check_minutes: 15, lanes: [] as string[] };
  const withSignature = { ...defaults, mail_signature: '' };
  assert.deepEqual(SETTING_DEFAULTS, withSignature);
  assert.deepEqual(Object.keys(SETTING_CHOICES), ['handover_level']);
  assert.deepEqual(Object.keys(storeOperations.find((operation) => operation.name === 'settings_set')!.input), ['handover_level', 'mail_look_back_days', 'mail_check_minutes', 'lanes', 'mail_signature']);
  assert.deepEqual(await settingsOf(store), withSignature);
  assert.deepEqual(await store.rows('SELECT * FROM store_settings'), []);

  const door = openDoor({ store, work: partsWork(store, openAccess({ store, setupCode: madeUp('setup-code') }), noReaderYet) });
  const set = async (input: Record<string, unknown>) => (await door.run(you, 'settings_set', { request_id: crypto.randomUUID(), ...input })).answer;
  const changed = await set({ handover_level: 'reference' });
  assert.deepEqual(changed, {
    result: 'changed',
    description: 'The settings are now: handover_level is reference, mail_look_back_days is 14, mail_check_minutes is 15, and no lanes are picked.',
    settings: { ...defaults, handover_level: 'reference' },
  });
  assert.equal((await set({ mail_look_back_days: 30 })).result, 'changed');
  assert.equal((await set({ mail_check_minutes: 5 })).result, 'changed');
  assert.deepEqual(await settingsOf(store), { ...withSignature, handover_level: 'reference', mail_look_back_days: 30, mail_check_minutes: 5 });
  assert.equal((await store.rows('SELECT name, value FROM store_settings')).length, 3);
  // The bounds: 1 to 90 days, and an interval of 5, 10, 15, 20, 30 or 60
  // minutes. One setting a call.
  for (const [days, answer] of [[1, 'changed'], [90, 'changed'], [0, 'invalid_input'], [91, 'invalid_input'], [2.5, 'invalid_input']] as const) {
    assert.equal((await set({ mail_look_back_days: days })).result, answer, `${days} days`);
  }
  for (const minutes of [5, 10, 15, 20, 30, 60]) {
    assert.notEqual((await set({ mail_check_minutes: minutes })).result, 'invalid_input', `${minutes} minutes`);
  }
  for (const minutes of [4, 7, 25, 45, 61]) {
    assert.equal((await set({ mail_check_minutes: minutes })).result, 'invalid_input', `${minutes} minutes`);
  }
  assert.equal((await set({ mail_check_minutes: 30, mail_look_back_days: 10 })).result, 'invalid_input');
  // A value the table holds that is not one of the setting's is not believed.
  await store.land([
    { sql: "UPDATE store_settings SET value = 'everything' WHERE name = 'handover_level'", values: [] },
    { sql: "UPDATE store_settings SET value = '400' WHERE name = 'mail_look_back_days'", values: [] },
    { sql: "UPDATE store_settings SET value = '7' WHERE name = 'mail_check_minutes'", values: [] },
    { sql: "INSERT INTO store_settings (name, value, set_at) VALUES ('lanes', '[\"Work\"]', '2026-11-30T00:00:00.000Z')", values: [] },
  ]);
  assert.deepEqual(await settingsOf(store), withSignature);
});

test('two changes of one setting sent at once: one changes it, and the other finds it already so', async () => {
  const fresh = await startInstall();
  try {
    const mine = await openStore((await fresh.database()) as unknown as D1Database, PART_TABLES);
    const work = partsWork(mine, openAccess({ store: mine, setupCode: madeUp('setup-code') }), noReaderYet);
    // One change is held just before it lands while the other lands.
    let arrive!: () => void;
    let release!: () => void;
    const reached = new Promise<void>((resolve) => (arrive = resolve));
    const gate = new Promise<void>((resolve) => (release = resolve));
    let waiting = true;
    const gated: Store = {
      rows: (sql, ...values) => mine.rows(sql, ...values),
      landOne: (write) => mine.landOne(write),
      async land(writes: readonly Write[]) {
        if (waiting && writes.length > 0) {
          waiting = false;
          arrive();
          await gate;
        }
        return mine.land(writes);
      },
    };
    const held = openDoor({ store: gated, work }).run(you, 'settings_set', { request_id: crypto.randomUUID(), handover_level: 'reference' });
    await reached;
    const landed = await openDoor({ store: mine, work }).run(you, 'settings_set', { request_id: crypto.randomUUID(), handover_level: 'reference' });
    assert.equal(landed.answer.result, 'changed');
    release();
    assert.equal((await held).answer.result, 'already_so');
    assert.equal((await mine.rows('SELECT name FROM store_settings')).length, 1);
    const lines = await mine.rows<{ result: string }>("SELECT result FROM activity WHERE operation = 'settings_set' ORDER BY id");
    assert.deepEqual(lines.map((line) => line.result).sort(), ['already_so', 'changed']);
  } finally {
    await fresh.close();
  }
});

test('two changes of different settings at once each answer the settings as they landed, and both are kept', async () => {
  const fresh = await startInstall();
  try {
    const mine = await openStore((await fresh.database()) as unknown as D1Database, PART_TABLES);
    const work = partsWork(mine, openAccess({ store: mine, setupCode: madeUp('setup-code') }), noReaderYet);
    // The first change, of the handover level, is held just before it lands
    // while a change of the look back lands.
    const held = (writes: number) => {
      let arrive!: () => void;
      let release!: () => void;
      const reached = new Promise<void>((resolve) => (arrive = resolve));
      const gate = new Promise<void>((resolve) => (release = resolve));
      let waiting = true;
      const store: Store = {
        rows: (sql, ...values) => mine.rows(sql, ...values),
        landOne: (write) => mine.landOne(write),
        async land(landing: readonly Write[]) {
          if (waiting && landing.length >= writes) {
            waiting = false;
            arrive();
            await gate;
          }
          return mine.land(landing);
        },
      };
      return { store, reached, release: () => release() };
    };
    const first = held(1);
    const changing = openDoor({ store: first.store, work }).run(you, 'settings_set', { request_id: crypto.randomUUID(), handover_level: 'reference' });
    await first.reached;
    const other = await openDoor({ store: mine, work }).run(you, 'settings_set', { request_id: crypto.randomUUID(), lanes: 'work, home' });
    assert.deepEqual(other.answer.settings, { handover_level: 'full', mail_look_back_days: 14, mail_check_minutes: 15, lanes: ['work', 'home'] });
    first.release();
    // The held one ran again on the settings as they then were, so what it
    // says is true when it landed.
    const answer = (await changing).answer;
    assert.equal(answer.result, 'changed');
    assert.deepEqual(answer.settings, { handover_level: 'reference', mail_look_back_days: 14, mail_check_minutes: 15, lanes: ['work', 'home'] });
    assert.equal(answer.description, 'The settings are now: handover_level is reference, mail_look_back_days is 14, mail_check_minutes is 15, and the lanes picked are work, home.');
    assert.deepEqual(await settingsOf(mine), { handover_level: 'reference', mail_look_back_days: 14, mail_check_minutes: 15, lanes: ['work', 'home'], mail_signature: '' });
    // An answer that the settings already were is true when it is given too.
    const second = held(1);
    const already = openDoor({ store: second.store, work }).run(you, 'settings_set', { request_id: crypto.randomUUID(), handover_level: 'reference' });
    await second.reached;
    assert.equal((await openDoor({ store: mine, work }).run(you, 'settings_set', { request_id: crypto.randomUUID(), mail_check_minutes: 5 })).answer.result, 'changed');
    second.release();
    const said = (await already).answer;
    assert.equal(said.result, 'already_so');
    assert.deepEqual(said.settings, { handover_level: 'reference', mail_look_back_days: 14, mail_check_minutes: 5, lanes: ['work', 'home'] });
  } finally {
    await fresh.close();
  }
});

test('the picked lanes are one setting: lanes a matter can take, lowercase, once each, at most 12 of at most 30 characters, and an empty text picks none', async () => {
  const fresh = await startInstall();
  try {
    const mine = await openStore((await fresh.database()) as unknown as D1Database, PART_TABLES);
    const door = openDoor({ store: mine, work: partsWork(mine, openAccess({ store: mine, setupCode: madeUp('setup-code') }), noReaderYet) });
    const set = async (lanes: unknown) => (await door.run(you, 'settings_set', { request_id: crypto.randomUUID(), lanes })).answer;
    const picked = await set('Work, Home ,work,, Family');
    assert.equal(picked.result, 'changed');
    assert.deepEqual((picked.settings as { lanes: string[] }).lanes, ['work', 'home', 'family']);
    assert.equal(picked.description, 'The settings are now: handover_level is full, mail_look_back_days is 14, mail_check_minutes is 15, and the lanes picked are work, home, family.');
    // Kept as a list, in lowercase, in its own row.
    assert.deepEqual(await mine.rows("SELECT value FROM store_settings WHERE name = 'lanes'"), [{ value: '["work","home","family"]' }]);
    // The same lanes, however written, are already so and write nothing more.
    assert.equal((await set('work, home, family')).result, 'already_so');
    // Too many, or one too long, is refused and changes nothing.
    const twelve = Array.from({ length: 12 }, (_, index) => `lane ${index}`).join(', ');
    assert.equal((await set(`${twelve}, one more`)).result, 'invalid_input');
    assert.equal((await set('a'.repeat(31))).result, 'invalid_input');
    // A lane is what a matter's lane can be: letters, digits and dashes.
    assert.equal((await set('work/home')).result, 'invalid_input');
    assert.equal((await set('-work')).result, 'invalid_input');
    assert.deepEqual((await settingsOf(mine)).lanes, ['work', 'home', 'family']);
    assert.equal((await set(twelve)).result, 'changed');
    // Spaces inside a lane become dashes, as the screen writes a lane.
    assert.deepEqual(((await set('Home Office')).settings as { lanes: string[] }).lanes, ['home-office']);
    assert.equal((await set('a'.repeat(30))).result, 'changed');
    // An empty text picks none.
    const none = await set('');
    assert.equal(none.result, 'changed');
    assert.deepEqual((none.settings as { lanes: string[] }).lanes, []);
    assert.equal((await door.run(you, 'settings_get', {})).answer.description, 'The settings: handover_level is full, mail_look_back_days is 14, mail_check_minutes is 15, and no lanes are picked.');
    // A stored list that is not lanes the setting can take is read as none.
    for (const value of ['not json', '["Work"]', '[1, 2]', JSON.stringify(Array.from({ length: 13 }, (_, index) => `l${index}`)), '["work","work"]']) {
      await mine.land([{ sql: "UPDATE store_settings SET value = ? WHERE name = 'lanes'", values: [value] }]);
      assert.deepEqual((await settingsOf(mine)).lanes, [], value);
    }
  } finally {
    await fresh.close();
  }
});
