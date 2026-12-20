// The upgrades of people's tables on a database already holding people: the
// made-up Brief's, and people a sort made, the same name twice among them.
// Step 2 adds ways to reach a person; step 3 adds contact suggestions. Every
// name, number and address is made up.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Person } from '../../../contracts/person.ts';
import type { Write } from '../../../contracts/operation.ts';
import { loadMadeUpBrief } from '../../brief/test/helpers/made-up.ts';
import { PART_TABLES } from '../../host/src/parts.ts';
import { madeUp, startInstall } from '../../host/test/helpers/local-install.ts';
import { agentConnection, commandLine, post, screen } from '../../host/test/helpers/ways.ts';
import { openDoor, refusal } from '../../operations/src/door.ts';
import { openStore } from '../../store/src/store.ts';
import type { Tables } from '../../store/src/store.ts';
import { newPersonId, peopleOperations, peopleWork, reachWrite } from '../src/people.ts';

function earlierPersonWrite(person: Person, at: Date): Write {
  return { sql: 'INSERT INTO people (id, name, confirmed, made_at) VALUES (?, ?, ?, ?)', values: [person.id, person.name, person.confirmed, at.toISOString()] };
}

// The tables as they were with people at its first `steps` steps, and every
// other part as it is.
const tablesAt = (steps: number): Tables[] => PART_TABLES.map((tables) => (tables.part === 'people' ? { part: tables.part, steps: tables.steps.slice(0, steps) } : tables));
const tablesBefore = tablesAt(1);

// The people part's tables, and the people steps applied, as they now stand.
const ALL_PEOPLE_TABLES = ['people', 'people_directory', 'people_directory_walk', 'people_google_contact_revisions', 'people_reach', 'people_suggestion_reach', 'people_suggestions'];
const ALL_PEOPLE_STEPS = [1, 2, 3, 4, 5, 6].map((step) => ({ step }));
const originalPeople = 'SELECT id, name, confirmed, made_at FROM people ORDER BY id';

test('a database at people step 1 gains empty reach tables and reads every person, person link and Brief line as before', async (t) => {
  const install = await startInstall();
  t.after(() => install.close());
  const database = (await install.database()) as unknown as D1Database;
  const earlier = await openStore(database, tablesBefore);
  const tables = async () => (await earlier.rows<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'people%' ORDER BY name")).map((row) => row.name);
  assert.deepEqual(await tables(), ['people']);
  const brief = await loadMadeUpBrief(await install.database(), 'diligent', new Date(), earlierPersonWrite);
  // People a sort made: unconfirmed, the same name twice, and one whose name is a number.
  const at = new Date('2026-11-20T09:00:00.000Z');
  const sortMade = [
    { id: newPersonId(), name: 'Made-up Quinn Fixture', confirmed: 'no' as const },
    { id: newPersonId(), name: 'Made-up Quinn Fixture', confirmed: 'no' as const },
    { id: newPersonId(), name: '(360) 555-0101', confirmed: 'no' as const },
  ];
  assert.equal(await earlier.land(sortMade.map((person) => earlierPersonWrite(person, at))), 'landed');
  const peopleBefore = await earlier.rows(originalPeople);
  const linksBefore = await earlier.rows("SELECT * FROM links WHERE kind = 'person' ORDER BY id");
  assert.ok(peopleBefore.length >= 7 && linksBefore.length > 0);

  // The install's first request opens the database with every step.
  const onScreen = screen(install);
  assert.equal((await onScreen.call('password_set', { code: install.setupCode, password: madeUp('password') })).result, 'set');
  const later = await openStore(database, PART_TABLES);
  assert.deepEqual(await tables(), ALL_PEOPLE_TABLES);
  assert.deepEqual(await later.rows("SELECT step FROM store_upgrades WHERE part = 'people' ORDER BY step"), ALL_PEOPLE_STEPS);
  for (const table of ['people_directory', 'people_reach', 'people_suggestions', 'people_suggestion_reach']) {
    assert.deepEqual(await later.rows(`SELECT * FROM ${table}`), [], `${table} is empty`);
  }
  assert.deepEqual(await later.rows(originalPeople), peopleBefore);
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

test('a database at people step 2 gains empty suggestion tables and preserves people, reach, links and matches', async (t) => {
  const install = await startInstall();
  t.after(() => install.close());
  const database = (await install.database()) as unknown as D1Database;
  const earlier = await openStore(database, tablesAt(2));
  const tables = async () => (await earlier.rows<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'people%' ORDER BY name")).map((row) => row.name);
  assert.deepEqual(await tables(), ['people', 'people_reach']);
  assert.deepEqual(await earlier.rows("SELECT step FROM store_upgrades WHERE part = 'people' ORDER BY step"), [{ step: 1 }, { step: 2 }]);
  const brief = await loadMadeUpBrief(await install.database(), 'diligent', new Date(), earlierPersonWrite);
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
  assert.equal(await earlier.land([earlierPersonWrite(ana, at), earlierPersonWrite(bo, laterAt), ...reach.map((one) => reachWrite(one, 'you', at))]), 'landed');
  const peopleBefore = await earlier.rows(originalPeople);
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
  assert.deepEqual(await later.rows(originalPeople), peopleBefore);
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

test('an upgraded directory keeps legacy display names private before and after preparation', async (t) => {
  const install = await startInstall();
  t.after(() => install.close());
  const database = (await install.database()) as unknown as D1Database;
  const earlier = await openStore(database, tablesAt(3));
  const at = new Date('2026-11-20T09:00:00.000Z');
  const phone: Person = { id: 'legacyphone', name: '(360) 555-0101', confirmed: 'no' };
  const email: Person = { id: 'legacyemail', name: 'Directory.Fixture@example.com', confirmed: 'no' };
  const ordinary: Person = { id: 'legacyordinary', name: 'Fixture Ordinary', confirmed: 'yes' };
  const people = [phone, email, ordinary];
  assert.equal(await earlier.land([
    ...people.map((one) => earlierPersonWrite(one, at)),
    reachWrite({ id: 'legacyreach', person: ordinary.id, kind: 'mail', shown: 'known-fixture@example.com', key: 'mail:known-fixture@example.com' }, 'you', at),
  ]), 'landed');
  const originals = await earlier.rows(originalPeople);

  const owner = screen(install);
  const cli = commandLine(install);
  const password = madeUp('privacy-password');
  assert.equal((await owner.call('password_set', { code: install.setupCode, password })).result, 'set');
  assert.equal((await cli.call('sign_in', { password })).result, 'signed_in');
  const read = await owner.call('agent_create', { name: 'Fixture privacy reader', level: 'read' });
  const prepare = await owner.call('agent_create', { name: 'Fixture privacy preparer', level: 'prepare' });
  const older = await agentConnection(install, String(read.token), 'older');
  const newer = await agentConnection(install, String(prepare.token), 'newer');
  t.after(() => older.close());
  t.after(() => newer.close());
  const pairing = await owner.call('capture_pair_start', { name: 'Fixture privacy device', kind: 'phone' });
  const { answer: paired } = await post(install, 'capture_pair_finish', { code: pairing.code });
  assert.equal(paired.result, 'paired');

  const store = await openStore(database, PART_TABLES);
  const directory = peopleOperations.find(({ name }) => name === 'person_list')!;
  const door = openDoor({ store, operations: [directory], work: { person_list: peopleWork(store).person_list! } });
  const act = { kind: 'agent', id: 'fixtureact', name: 'Fixture Act', level: 'act', on: true } as const;
  const agentDenied = refusal('not_allowed', '`person_list` needs the level you.');
  const deviceDenied = refusal('not_allowed', '`person_list` is not open to a capture device.');
  const unsignedDenied = refusal('not_signed_in', '`person_list` needs a sign-in.');
  async function checkPrivacy(page: string) {
    for (const input of [{}, { search: '555-01' }, { search: '@example' }, { page }, { page: '%' }]) {
      assert.deepEqual((await post(install, 'person_list', input, { authorization: `Bearer ${String(read.token)}` })).answer, agentDenied);
      assert.deepEqual(await older.call('person_list', input), agentDenied);
      assert.deepEqual(await newer.call('person_list', input), agentDenied);
      assert.deepEqual((await door.run(act, 'person_list', input)).answer, agentDenied);
      assert.deepEqual((await post(install, 'person_list', input, { authorization: `Bearer ${String(paired.token)}` })).answer, deviceDenied);
      assert.deepEqual((await post(install, 'person_list', input)).answer, unsignedDenied);
    }
    assert.deepEqual((await older.call('person_get', { person: phone.id })).person, phone);
    assert.deepEqual((await newer.call('person_get', { person: email.id })).person, email);
    const known = await older.call('person_find', { reach: `KNOWN-FIXTURE@example.com\n555-01\n${phone.name}\n${email.name}` });
    assert.equal(known.result, 'found');
    assert.deepEqual((known.matches as { people: Person[] }[]).map((match) => match.people), [[ordinary], [], [], []]);
    const history = await older.call('person_history', { person: phone.id });
    assert.equal(history.result, 'listed');
    assert.deepEqual(history.person, { id: phone.id, confirmed: 'no' });
    assert.deepEqual(history.history, []);
    assert.equal(history.next, null);
    const wrongScope = await older.call('person_history', { person: phone.id, page });
    assert.equal(wrongScope.result, 'invalid_input');
    assert.deepEqual(Object.keys(wrongScope).sort(), ['description', 'result']);
    assert.ok(!wrongScope.description.includes(page) && !wrongScope.description.includes(phone.name));
  }

  const legacyPage = encodeURIComponent(JSON.stringify(['', phone.name, phone.id]));
  for (const input of [{}, { search: '555-01' }, { search: '@example' }, { search: 'ordinary' }, { page: legacyPage }]) {
    const pending = await owner.call('person_list', input);
    assert.equal(pending.result, 'preparation_needed');
    assert.deepEqual(Object.keys(pending).sort(), ['description', 'result']);
    assert.deepEqual(await cli.call('person_list', input), pending);
  }
  await checkPrivacy(legacyPage);

  const prepared = await cli.call('person_directory_prepare');
  assert.equal(prepared.result, 'ready');
  assert.equal(prepared.prepared, 3);
  const firstPage = await owner.call('person_list', { size: 1 });
  assert.equal(firstPage.result, 'listed');
  assert.deepEqual(firstPage.people, [phone]);
  assert.equal(typeof firstPage.next, 'string');
  assert.deepEqual(await cli.call('person_list', { size: 1 }), firstPage);
  const nextPage = await owner.call('person_list', { page: firstPage.next });
  assert.deepEqual(nextPage.people, [email, ordinary]);
  assert.deepEqual(await cli.call('person_list', { page: firstPage.next }), nextPage);
  for (const [search, saved] of [['555-01', phone], ['@example', email], ['ordinary', ordinary]] as const) {
    const listed = await owner.call('person_list', { search });
    assert.equal(listed.result, 'listed');
    assert.deepEqual(listed.people, [saved]);
    assert.deepEqual(await cli.call('person_list', { search }), listed);
  }
  await checkPrivacy(String(firstPage.next));
  assert.deepEqual(await store.rows(originalPeople), originals);
});
