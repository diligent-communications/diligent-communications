// The upgrade that adds ways to reach a person, on a database already holding
// people: the made-up Brief's, and people a sort made, the same name twice
// among them. Every name is made up.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { loadMadeUpBrief } from '../../brief/test/helpers/made-up.ts';
import { PART_TABLES } from '../../host/src/parts.ts';
import { madeUp, startInstall } from '../../host/test/helpers/local-install.ts';
import type { Install } from '../../host/test/helpers/local-install.ts';
import { screen } from '../../host/test/helpers/ways.ts';
import { openStore } from '../../store/src/store.ts';
import type { Tables } from '../../store/src/store.ts';
import { newPersonId, personWrite } from '../src/people.ts';

let install: Install | undefined;

after(async () => {
  await install?.close();
});

// The tables as they were before ways to reach: people with its first step
// only, and every other part as it is.
const tablesBefore: Tables[] = PART_TABLES.map((tables) => (tables.part === 'people' ? { part: tables.part, steps: tables.steps.slice(0, 1) } : tables));

test('a database at people step 1 opens with step 2: an empty table is added, and every person, person link, person_get and Brief line reads as before', async () => {
  install = await startInstall();
  const database = (await install.database()) as unknown as D1Database;
  const earlier = await openStore(database, tablesBefore);
  const tables = async () => (await earlier.rows<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'people%' ORDER BY name")).map((row) => row.name);
  assert.deepEqual(await tables(), ['people']);
  const brief = await loadMadeUpBrief(await install.database(), 'diligent');
  // People a sort made: unconfirmed, the same name twice, and one whose name is a number.
  const at = new Date('2026-11-20T09:00:00.000Z');
  const sortMade = [
    { id: newPersonId(), name: 'Made-up Quinn Fixture', confirmed: 'no' as const },
    { id: newPersonId(), name: 'Made-up Quinn Fixture', confirmed: 'no' as const },
    { id: newPersonId(), name: '(360) 555-0101', confirmed: 'no' as const },
  ];
  assert.equal(await earlier.land(sortMade.map((person) => personWrite(person, at))), 'landed');
  const peopleBefore = await earlier.rows('SELECT * FROM people ORDER BY id');
  const linksBefore = await earlier.rows("SELECT * FROM links WHERE kind = 'person' ORDER BY id");
  assert.ok(peopleBefore.length >= 7 && linksBefore.length > 0);

  // The install's first request opens the database with every step.
  const onScreen = screen(install);
  assert.equal((await onScreen.call('password_set', { code: install.setupCode, password: madeUp('password') })).result, 'set');
  const later = await openStore(database, PART_TABLES);
  assert.deepEqual(await tables(), ['people', 'people_reach']);
  assert.deepEqual(await later.rows("SELECT step FROM store_upgrades WHERE part = 'people' ORDER BY step"), [{ step: 1 }, { step: 2 }]);
  assert.deepEqual(await later.rows('SELECT * FROM people_reach'), []);
  assert.deepEqual(await later.rows('SELECT * FROM people ORDER BY id'), peopleBefore);
  assert.deepEqual(await later.rows("SELECT * FROM links WHERE kind = 'person' ORDER BY id"), linksBefore);

  for (const person of [...Object.values(brief.people), ...sortMade.map((made) => made.id)]) {
    const got = await onScreen.call('person_get', { person });
    assert.equal(got.result, 'person');
    const row = (peopleBefore as { id: string; name: string; confirmed: string }[]).find((one) => one.id === person)!;
    assert.deepEqual(got.person, { id: row.id, name: row.name, confirmed: row.confirmed });
  }
  // Each Brief line names the person its links name, as before.
  const lines = (await onScreen.call('brief_list')).lines as Record<string, { person: { id: string } | null }>;
  const linked = new Set((linksBefore as { person: string; state: string }[]).filter((link) => link.state !== 'removed').map((link) => link.person));
  const named = Object.values(lines).flatMap((line) => (line.person === null ? [] : [line.person.id]));
  assert.ok(named.length > 0);
  assert.ok(named.every((id) => linked.has(id)));
  // No one is found by a number, not even the person a sort named with one.
  const found = await onScreen.call('person_find', { reach: '(360) 555-0101\nMade-up Quinn Fixture' });
  assert.deepEqual((found.matches as { people: unknown[] }[]).map((match) => match.people), [[], []]);
});
