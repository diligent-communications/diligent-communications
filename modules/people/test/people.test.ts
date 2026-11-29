// The people a caller reads by their IDs. Every name is made up.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { PART_TABLES } from '../../host/src/parts.ts';
import { startInstall } from '../../host/test/helpers/local-install.ts';
import type { Install } from '../../host/test/helpers/local-install.ts';
import { openStore } from '../../store/src/store.ts';
import type { Store } from '../../store/src/store.ts';
import { newPersonId, peopleByIds, personWrite } from '../src/people.ts';

let install: Install;
let store: Store;

before(async () => {
  install = await startInstall();
  store = await openStore((await install.database()) as unknown as D1Database, PART_TABLES);
});

after(async () => {
  await install?.close();
});

test('peopleByIds reads any number of people in one query, past 50 distinct IDs, and leaves out an ID no person has', async () => {
  const at = new Date('2026-11-20T09:00:00.000Z');
  const people = Array.from({ length: 120 }, (_, index) => ({ id: newPersonId(), name: `Made-up person ${index + 1}`, confirmed: index % 2 === 0 ? ('no' as const) : ('yes' as const) }));
  assert.equal(await store.land(people.map((person) => personWrite(person, at))), 'landed');

  let queries = 0;
  const counted: Store = { ...store, rows: (...args) => ((queries += 1), store.rows(...args)) };
  for (const size of [1, 50, 51, 120]) {
    queries = 0;
    const asked = people.slice(0, size).map((person) => person.id);
    // Each ID asked twice, and one no person has.
    const found = await peopleByIds(counted, [...asked, ...asked, 'ffffffffffffffff']);
    assert.equal(queries, 1, `${size} people in one query`);
    assert.deepEqual(
      [...found].sort((a, b) => (a.id < b.id ? -1 : 1)),
      people.slice(0, size).sort((a, b) => (a.id < b.id ? -1 : 1)),
      `${size} people, each once`,
    );
  }
  queries = 0;
  assert.deepEqual(await peopleByIds(counted, []), []);
  assert.equal(queries, 0, 'no IDs, no query');
});
