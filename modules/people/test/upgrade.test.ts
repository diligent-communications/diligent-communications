// The upgrades of people's tables on a database already holding people: the
// made-up Brief's, and people a sort made, the same name twice among them.
// Step 2 adds ways to reach a person; step 3 adds contact suggestions. Every
// name, number and address is made up.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { loadMadeUpBrief } from '../../brief/test/helpers/made-up.ts';
import { PART_TABLES } from '../../host/src/parts.ts';
import { madeUp, startInstall } from '../../host/test/helpers/local-install.ts';
import type { Install } from '../../host/test/helpers/local-install.ts';
import { screen } from '../../host/test/helpers/ways.ts';
import { openStore } from '../../store/src/store.ts';
import type { Tables } from '../../store/src/store.ts';
import { newPersonId, personWrite, reachWrite } from '../src/people.ts';

const installs: Install[] = [];

after(async () => {
  await Promise.all(installs.map((one) => one.close()));
});

// The tables as they were with people at its first `steps` steps, and every
// other part as it is.
const tablesAt = (steps: number): Tables[] => PART_TABLES.map((tables) => (tables.part === 'people' ? { part: tables.part, steps: tables.steps.slice(0, steps) } : tables));
const tablesBefore = tablesAt(1);

// The people part's tables, and the people steps applied, as they now stand.
const ALL_PEOPLE_TABLES = ['people', 'people_reach', 'people_suggestion_reach', 'people_suggestions'];
const ALL_PEOPLE_STEPS = [{ step: 1 }, { step: 2 }, { step: 3 }];

test('a database at people step 1 opens with steps 2 and 3: empty tables are added, and every person, person link, person_get and Brief line reads as before', async () => {
  const install = await startInstall();
  installs.push(install);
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
  assert.deepEqual(await tables(), ALL_PEOPLE_TABLES);
  assert.deepEqual(await later.rows("SELECT step FROM store_upgrades WHERE part = 'people' ORDER BY step"), ALL_PEOPLE_STEPS);
  for (const table of ['people_reach', 'people_suggestions', 'people_suggestion_reach']) {
    assert.deepEqual(await later.rows(`SELECT * FROM ${table}`), [], `${table} is empty`);
  }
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

test('a database at people step 2 with ways to reach opens with step 3: two empty tables are added, and every person, way to reach, person link and match reads as before', async () => {
  const install = await startInstall();
  installs.push(install);
  const database = (await install.database()) as unknown as D1Database;
  const earlier = await openStore(database, tablesAt(2));
  const tables = async () => (await earlier.rows<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'people%' ORDER BY name")).map((row) => row.name);
  assert.deepEqual(await tables(), ['people', 'people_reach']);
  assert.deepEqual(await earlier.rows("SELECT step FROM store_upgrades WHERE part = 'people' ORDER BY step"), [{ step: 1 }, { step: 2 }]);
  const brief = await loadMadeUpBrief(await install.database(), 'diligent');
  // Ways to reach people given at step 2: a sort-made person with a link and
  // a number, a person with a shared mail address, and that address on a second.
  const at = new Date('2026-11-25T09:00:00.000Z');
  const linkedPerson = Object.values(brief.people)[0]!;
  const ana = { id: newPersonId(), name: 'Made-up Ana Fixture', confirmed: 'yes' as const };
  const bo = { id: newPersonId(), name: 'Made-up Bo Fixture', confirmed: 'yes' as const };
  const reach = [
    { id: newPersonId(), person: linkedPerson, kind: 'phone' as const, shown: '(360) 555-0131', key: 'e164:+13605550131' },
    { id: newPersonId(), person: ana.id, kind: 'phone' as const, shown: '360.555.0132', key: 'e164:+13605550132' },
    { id: newPersonId(), person: ana.id, kind: 'mail' as const, shown: 'Office@Example.com', key: 'mail:office@example.com' },
    { id: newPersonId(), person: bo.id, kind: 'mail' as const, shown: 'office@example.com', key: 'mail:office@example.com' },
  ];
  const laterAt = new Date('2026-11-26T09:00:00.000Z');
  assert.equal(await earlier.land([personWrite(ana, at), personWrite(bo, laterAt), ...reach.map((one) => reachWrite(one, 'you', at))]), 'landed');
  const peopleBefore = await earlier.rows('SELECT * FROM people ORDER BY id');
  const reachBefore = await earlier.rows('SELECT * FROM people_reach ORDER BY id');
  const linksBefore = await earlier.rows("SELECT * FROM links WHERE kind = 'person' ORDER BY id");
  assert.equal(reachBefore.length, 4);
  assert.ok(linksBefore.some((link) => (link as { person: string }).person === linkedPerson));

  const onScreen = screen(install);
  assert.equal((await onScreen.call('password_set', { code: install.setupCode, password: madeUp('password') })).result, 'set');
  const later = await openStore(database, PART_TABLES);
  assert.deepEqual(await tables(), ALL_PEOPLE_TABLES);
  assert.deepEqual(await later.rows("SELECT step FROM store_upgrades WHERE part = 'people' ORDER BY step"), ALL_PEOPLE_STEPS);
  assert.deepEqual(await later.rows('SELECT * FROM people_suggestions'), []);
  assert.deepEqual(await later.rows('SELECT * FROM people_suggestion_reach'), []);
  assert.deepEqual(await later.rows('SELECT * FROM people ORDER BY id'), peopleBefore);
  assert.deepEqual(await later.rows('SELECT * FROM people_reach ORDER BY id'), reachBefore);
  assert.deepEqual(await later.rows("SELECT * FROM links WHERE kind = 'person' ORDER BY id"), linksBefore);

  // Matching reads as before: a number written another way finds its one
  // holder, a shared address finds both, oldest first, and nothing matches by
  // its last digits.
  const found = await onScreen.call('person_find', { reach: '+1 360 555 0131\n3605550132\nOFFICE@example.com\n555-0131' });
  assert.deepEqual(
    (found.matches as { key: string; people: { id: string }[] }[]).map((match) => [match.key, match.people.map((person) => person.id)]),
    [
      ['e164:+13605550131', [linkedPerson]],
      ['e164:+13605550132', [ana.id]],
      ['mail:office@example.com', [ana.id, bo.id]],
      ['dial:5550131', []],
    ],
  );
  // The one-person-per-number rule still holds after the upgrade.
  const refused = await onScreen.call('person_reach_add', { person: bo.id, value: '(360) 555-0132' });
  assert.equal(refused.result, 'number_taken');
  assert.deepEqual(await later.rows('SELECT * FROM people_reach ORDER BY id'), reachBefore);
});
