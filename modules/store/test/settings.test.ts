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

test('a setting holds its default until the person changes it, and one setting is all there is so far', async () => {
  assert.deepEqual(SETTING_DEFAULTS, { handover_level: 'full' });
  assert.deepEqual(Object.keys(SETTING_CHOICES), ['handover_level']);
  // `settings_set` takes that one setting and no other.
  assert.deepEqual(Object.keys(storeOperations.find((operation) => operation.name === 'settings_set')!.input), ['handover_level']);
  assert.deepEqual(await settingsOf(store), { handover_level: 'full' });
  assert.deepEqual(await store.rows('SELECT * FROM store_settings'), []);

  const door = openDoor({ store, work: partsWork(store, openAccess({ store, setupCode: madeUp('setup-code') }), noReaderYet) });
  const changed = await door.run(you, 'settings_set', { request_id: crypto.randomUUID(), handover_level: 'reference' });
  assert.deepEqual(changed.answer, { result: 'changed', description: 'The settings are now: handover_level is reference.', settings: { handover_level: 'reference' } });
  assert.deepEqual(await settingsOf(store), { handover_level: 'reference' });
  assert.equal((await store.rows('SELECT name, value FROM store_settings')).length, 1);
  // A value the table holds that is not one of the setting's is not believed.
  await store.land([{ sql: "UPDATE store_settings SET value = 'everything' WHERE name = 'handover_level'", values: [] }]);
  assert.deepEqual(await settingsOf(store), { handover_level: 'full' });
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
