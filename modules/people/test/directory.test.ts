// The directory through the real door and a disposable local D1 database.
// Every person and way to reach them is made up.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { Answer } from '../../../contracts/operation.ts';
import type { Person } from '../../../contracts/person.ts';
import { PART_TABLES } from '../../host/src/parts.ts';
import { madeUp, startInstall } from '../../host/test/helpers/local-install.ts';
import type { Install } from '../../host/test/helpers/local-install.ts';
import { agentConnection, commandLine, post, screen } from '../../host/test/helpers/ways.ts';
import type { Screen } from '../../host/test/helpers/ways.ts';
import { openStore } from '../../store/src/store.ts';
import type { Store } from '../../store/src/store.ts';
import { peopleWork, personWrite } from '../src/people.ts';

let install: Install;
let owner: Screen;
let store: Store;
const password = madeUp('directory-password');
const at = new Date('2026-12-01T09:00:00.000Z');

before(async () => {
  install = await startInstall();
  owner = screen(install);
  assert.equal((await owner.call('password_set', { code: install.setupCode, password })).result, 'set');
  store = await openStore((await install.database()) as unknown as D1Database, PART_TABLES);
});

after(async () => {
  await install?.close();
});

async function save(...people: Person[]): Promise<void> {
  assert.equal(await store.land(people.map((person) => personWrite(person, at))), 'landed');
}

function listed(answer: Answer, people: Person[], more: boolean): void {
  assert.equal(answer.result, 'listed');
  assert.deepEqual(Object.keys(answer).sort(), ['description', 'next', 'people', 'result']);
  assert.deepEqual(answer.people, people);
  if (more) {
    assert.equal(typeof answer.next, 'string');
    assert.ok(answer.next);
  } else {
    assert.equal(answer.next, null);
  }
}

test('an empty directory and a literal name search give only saved people and their recorded confirmation', async () => {
  listed(await owner.call('person_list'), [], false);
  const first: Person = { id: 'search9', name: 'Fixture Fern', confirmed: 'no' };
  const equal: Person = { id: 'search1', name: 'fixture fern', confirmed: 'yes' };
  const similar: Person = { id: 'search5', name: 'Fixture Ferns', confirmed: 'yes' };
  const literal: Person = { id: 'search8', name: 'Fixture 50%_Fern', confirmed: 'no' };
  const other: Person = { id: 'search4', name: 'Fixture 500XFern', confirmed: 'yes' };
  const punctuation: Person = { id: 'search0', name: "Fixture ['Stem']", confirmed: 'yes' };
  const accented: Person = { id: 'search2', name: 'Fixture Élan', confirmed: 'no' };
  await save(first, equal, similar, literal, other, punctuation, accented);

  listed(await owner.call('person_list', { search: 'fIxTuRe FeRn' }), [equal, first, similar], false);
  listed(await owner.call('person_list', { search: '%_fErN' }), [literal], false);
  listed(await owner.call('person_list', { search: "['Stem']" }), [punctuation], false);
  listed(await owner.call('person_list', { search: 'ÉLAN' }), [accented], false);
  listed(await owner.call('person_list', { search: 'no such fixture' }), [], false);
  assert.deepEqual(await owner.call('person_list', { search: '' }), await owner.call('person_list'));
});

test('pages are bounded, stable by folded name and ID, and refuse invalid input', async () => {
  const people: Person[] = Array.from({ length: 102 }, (_, i) => ({
    id: `page${String(i).padStart(3, '0')}`,
    name: i % 2 === 0 ? 'Fixture (Paged)' : 'fixture (paged)',
    confirmed: i % 2 === 0 ? 'yes' : 'no',
  }));
  await save(...people.toReversed());
  const search = 'Fixture (Paged)';
  const first = await owner.call('person_list', { search });
  listed(first, people.slice(0, 30), true);
  assert.deepEqual(await owner.call('person_list', { search }), first);
  const second = await owner.call('person_list', { search, page: first.next });
  listed(second, people.slice(30, 60), true);
  const third = await owner.call('person_list', { search, page: second.next });
  listed(third, people.slice(60, 90), true);
  listed(await owner.call('person_list', { search, page: third.next }), people.slice(90), false);
  const largest = await owner.call('person_list', { search, size: 100 });
  listed(largest, people.slice(0, 100), true);
  listed(await owner.call('person_list', { search, page: largest.next, size: 2 }), people.slice(100), false);

  for (const input of [
    { size: 0 }, { size: -1 }, { size: 101 }, { size: 1.5 }, { size: '2' }, { size: null },
    { page: '' }, { page: null }, { page: 1 }, { page: '%' }, { page: '%7B' }, { page: 'x'.repeat(2049) },
    { search, page: encodeURIComponent(JSON.stringify([search, 'Fixture (Paged)', '!'])) },
    { search: 'different search', page: first.next }, { page: first.next },
    { search: 'x'.repeat(101) }, { search: 'name\nname' }, { request_id: 'fixture-request' }, { offset: 1 },
  ]) {
    const answer = await owner.call('person_list', input);
    assert.equal(answer.result, 'invalid_input', JSON.stringify(input).slice(0, 120));
    assert.deepEqual(Object.keys(answer).sort(), ['description', 'result']);
  }
});

test('Unicode names match in either case and canonical equivalents keep ID order across pages', async () => {
  const name = 'Fixture Unicode';
  const plain: Person = { id: 'unicode4', name: `${name} Elan`, confirmed: 'yes' };
  const upper: Person = { id: 'unicode3', name: `${name} Élan`, confirmed: 'no' };
  const lower: Person = { id: 'unicode2', name: `${name} élan`, confirmed: 'yes' };
  const decomposed: Person = { id: 'unicode1', name: `${name} E\u0301LAN`, confirmed: 'no' };
  const duplicate: Person = { id: 'unicode5', name: upper.name, confirmed: 'yes' };
  const greek: Person = { id: 'unicode6', name: `${name} ΟΣ`, confirmed: 'yes' };
  const cyrillic: Person = { id: 'unicode7', name: `${name} ЖАР[_%]`, confirmed: 'yes' };
  const han: Person = { id: 'unicode8', name: `${name} 例`, confirmed: 'no' };
  // These records are in the original table shape, with only the saved spelling.
  const database = await install.database();
  for (const person of [duplicate, han, greek, upper, plain, cyrillic, lower, decomposed]) {
    await database.prepare('INSERT INTO people (id, name, confirmed, made_at) VALUES (?, ?, ?, ?)')
      .bind(person.id, person.name, person.confirmed, at.toISOString()).run();
  }
  assert.equal((await owner.call('person_list', { search: `${name} élan` })).result, 'preparation_needed');
  assert.equal((await owner.call('person_directory_prepare')).result, 'ready');
  const ordered = [decomposed, lower, upper, duplicate];
  for (const search of ['ÉLAN', 'élan', 'e\u0301lan']) {
    listed(await owner.call('person_list', { search: `${name} ${search}` }), ordered, false);
  }
  listed(await owner.call('person_list', { search: `${name} elan` }), [plain], false);
  listed(await owner.call('person_list', { search: 'ος' }), [greek], false);
  listed(await owner.call('person_list', { search: 'οσ' }), [greek], false);
  listed(await owner.call('person_list', { search: 'жар[_%]' }), [cyrillic], false);
  listed(await owner.call('person_list', { search: '例' }), [han], false);
  listed(await owner.call('person_list', { search: name }), [plain, ...ordered, greek, cyrillic, han], false);

  const search = `${name} élan`;
  const first = await owner.call('person_list', { search, size: 1 });
  listed(first, [decomposed], true);
  const second = await owner.call('person_list', { search, page: first.next, size: 1 });
  listed(second, [lower], true);
  const third = await owner.call('person_list', { search, page: second.next, size: 1 });
  listed(third, [upper], true);
  listed(await owner.call('person_list', { search, page: third.next, size: 1 }), [duplicate], false);

  assert.equal(await store.land([{ sql: 'UPDATE people SET name = ? WHERE id = ?', values: [`${name} Alba`, lower.id] }]), 'landed');
  assert.equal((await owner.call('person_directory_prepare')).result, 'ready');
  listed(await owner.call('person_list', { search, page: second.next, size: 1 }), [upper], true);
  listed(await owner.call('person_list', { search: `${name} alba` }), [{ ...lower, name: `${name} Alba` }], false);
});

test('the directory seeks by the indexed key and projects only a page in one query', async () => {
  const people: Person[] = Array.from({ length: 620 }, (_, index) => {
    // Alternate the first names in sort order between the start and end of the ID range.
    const order = index < 310 ? index * 2 + 1 : (619 - index) * 2;
    return { id: `scan${String(index).padStart(3, '0')}`, name: `Fixture Scan Δ${String(order).padStart(3, '0')}`, confirmed: 'no' };
  });
  for (let offset = 0; offset < people.length; offset += 100) {
    await save(...people.slice(offset, offset + 100));
  }
  const queries: { sql: string; values: (string | number | null)[]; read: number }[] = [];
  const measured: Store = {
    ...store,
    async rows<Row>(sql: string, ...values: (string | number | null)[]) {
      const rows = await store.rows<Row>(sql, ...values);
      queries.push({ sql, values, read: rows.length });
      return rows;
    },
  };
  const search = 'fixture scan δ';
  const first = (await peopleWork(measured).person_list!({ caller: { kind: 'you', session: 'fixture' }, input: { search, size: 100 }, now: at })).answer;
  const ordered = people.toSorted((a, b) => a.name < b.name ? -1 : 1);
  listed(first, ordered.slice(0, 100), true);
  assert.deepEqual(queries.map(({ read }) => read), [101]);
  await peopleWork(measured).person_list!({ caller: { kind: 'you', session: 'fixture' }, input: { size: 1 }, now: at });
  assert.deepEqual(queries.map(({ read }) => read), [101, 2]);
  const query = queries[1];
  assert.ok(query);
  const plan = await store.rows<{ detail: string }>(`EXPLAIN QUERY PLAN ${query.sql}`, ...query.values);
  assert.ok(plan.some(({ detail }) => detail.includes('people_directory_order')), JSON.stringify(plan));
  listed(await owner.call('person_list', { search, page: first.next, size: 100 }), ordered.slice(100, 200), true);
});

test('an edit between reads leaves the cursor at its old boundary and the next page reads current rows', async () => {
  const first: Person = { id: 'edit1', name: 'Fixture Change Bead', confirmed: 'no' };
  const second: Person = { id: 'edit2', name: 'Fixture Change Coil', confirmed: 'no' };
  const third: Person = { id: 'edit3', name: 'Fixture Change Drift', confirmed: 'yes' };
  await save(first, second, third);
  const search = 'Fixture Change';
  const page = await owner.call('person_list', { search, size: 1 });
  listed(page, [first], true);

  const renamed = { ...first, name: 'Fixture Change Ash' };
  const edited: Person = { ...second, name: 'Fixture Change Cinder', confirmed: 'yes' };
  assert.equal(await store.land([renamed, edited].map((person) => ({
    sql: 'UPDATE people SET name = ?, confirmed = ? WHERE id = ?', values: [person.name, person.confirmed, person.id],
  }))), 'landed');
  const inserted: Person = { id: 'edit0', name: 'Fixture Change Bark', confirmed: 'no' };
  await save(inserted);
  const pending = await owner.call('person_list', { search, page: page.next });
  assert.equal(pending.result, 'preparation_needed');
  assert.deepEqual(Object.keys(pending).sort(), ['description', 'result']);
  assert.equal((await owner.call('person_directory_prepare')).prepared, 2);
  listed(await owner.call('person_list', { search, page: page.next }), [edited, third], false);
  const tail = await owner.call('person_list', { search, size: 3 });
  listed(tail, [renamed, inserted, edited], true);
  assert.equal(await store.land([{ sql: 'UPDATE people SET name = ? WHERE id = ?', values: ['Fixture Beyond Search', third.id] }]), 'landed');
  assert.equal((await owner.call('person_directory_prepare')).prepared, 1);
  listed(await owner.call('person_list', { search, page: tail.next }), [], false);
});

test('the owner lists names through the current door and Read can still look up exact methods', async (t) => {
  const first: Person = { id: 'access1', name: 'Fixture Directory Vim', confirmed: 'yes' };
  const second: Person = { id: 'access2', name: 'Fixture Directory Vim', confirmed: 'no' };
  await save(first, second);
  const number = '(360) 555-0147';
  const address = 'Shared-Directory@Example.com';
  assert.equal((await owner.call('person_reach_add', { person: first.id, value: number })).result, 'added');
  const refused = await owner.call('person_reach_add', { person: second.id, value: '+1 360 555 0147' });
  assert.equal(refused.result, 'number_taken');
  assert.deepEqual(refused.person, first);
  for (const person of [first, second]) {
    assert.equal((await owner.call('person_reach_add', { person: person.id, value: address })).result, 'added');
  }
  const methods = await owner.call('person_reach_list', { person: first.id });
  assert.equal(methods.result, 'listed');
  assert.deepEqual((methods.reach as { shown: string }[]).map((method) => method.shown).sort(), [number, address]);

  const command = commandLine(install);
  assert.equal((await command.call('sign_in', { password })).result, 'signed_in');
  const agent = await owner.call('agent_create', { name: 'Fixture directory reader', level: 'read' });
  assert.equal(agent.result, 'created');
  const reader = await agentConnection(install, String(agent.token));
  t.after(() => reader.close());
  const pairing = await owner.call('capture_pair_start', { name: 'Fixture directory phone', kind: 'phone' });
  assert.equal(pairing.result, 'pair_this');
  const { answer: paired } = await post(install, 'capture_pair_finish', { code: pairing.code });
  assert.equal(paired.result, 'paired');

  const domainRows = () => Promise.all(['people', 'people_reach', 'people_suggestions', 'links'].map((table) => store.rows(`SELECT * FROM ${table} ORDER BY id`)));
  const activity = async () => (await owner.call('activity_list', { limit: 200 })).entries;
  const kept = () => store.rows('SELECT * FROM operations_requests ORDER BY request_id');
  const before = { rows: await domainRows(), activity: await activity(), kept: await kept() };

  const search = 'Fixture Directory';
  const page = await owner.call('person_list', { search, size: 1 });
  listed(page, [first], true);
  assert.deepEqual(await command.call('person_list', { search, size: 1 }), page);
  assert.ok((await reader.toolNames()).includes('person_list'));
  assert.deepEqual(JSON.parse(decodeURIComponent(String(page.next))), [search, first.name, first.id]);
  listed(await owner.call('person_list', { search, page: page.next }), [second], false);
  listed(await owner.call('person_list', { search: address }), [], false);
  listed(await owner.call('person_list', { search: '3605550147' }), [], false);
  const found = await reader.call('person_find', { reach: '+1 360-555-0147\nSHARED-DIRECTORY@example.com\n555-0147' });
  assert.equal(found.result, 'found');
  assert.deepEqual(found.matches, [
    { kind: 'phone', key: 'e164:+13605550147', people: [first] },
    { kind: 'mail', key: 'mail:shared-directory@example.com', people: [first, second] },
    { kind: 'phone', key: 'dial:5550147', people: [] },
  ]);
  assert.deepEqual(await activity(), before.activity);

  const denied = [
    [await reader.call('person_list', { search, size: 1 }), 'not_allowed'],
    [await reader.call('person_list', { search, page: page.next }), 'not_allowed'],
    [await reader.call('person_reach_list', { person: first.id }), 'not_allowed'],
    [(await post(install, 'person_list', { search }, { authorization: `Bearer ${String(paired.token)}` })).answer, 'not_allowed'],
    [(await post(install, 'person_list', { search })).answer, 'not_signed_in'],
  ] as const;
  for (const [answer, result] of denied) {
    assert.equal(answer.result, result);
    assert.deepEqual(Object.keys(answer).sort(), ['description', 'result']);
    assert.ok(!answer.description.includes(first.name));
  }
  assert.deepEqual(await kept(), before.kept);
  assert.deepEqual(await domainRows(), before.rows);
});
