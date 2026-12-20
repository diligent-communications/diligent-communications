import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Answer } from '../../../contracts/operation.ts';
import type { Person } from '../../../contracts/person.ts';
import { newMatterWrites } from '../../brief/src/brief.ts';
import { PART_TABLES } from '../../host/src/parts.ts';
import { program } from '../../host/src/worker.ts';
import { madeUp, startInstall } from '../../host/test/helpers/local-install.ts';
import { commandLine, post, screen } from '../../host/test/helpers/ways.ts';
import { linkById, moveWrites } from '../../links/src/links.ts';
import { noReaderYet, noticeWrite } from '../../sources/src/sources.ts';
import { counting } from '../../sources/test/helpers/mail-install.ts';
import { openStore } from '../../store/src/store.ts';
import { peopleWork, reachWrite } from '../src/people.ts';

function observe(database: D1Database) {
  const statements: { sql: string; read: number; written: number }[] = [];
  const prepared = new WeakMap<D1PreparedStatement, { sql: string; inner: D1PreparedStatement }>();
  const record = (sql: string, result: D1Result) => {
    statements.push({ sql, read: result.meta.rows_read, written: result.meta.rows_written });
  };
  function wrap(inner: D1PreparedStatement, sql: string): D1PreparedStatement {
    const statement = new Proxy(inner, {
      get(target, key) {
        if (key === 'bind') return (...values: unknown[]) => wrap(target.bind(...values), sql);
        if (key === 'all') return async <Row>() => {
          const result = await target.all<Row>();
          record(sql, result);
          return result;
        };
        return Reflect.get(target, key, target);
      },
    });
    prepared.set(statement, { sql, inner });
    return statement;
  }
  const monitored = {
    prepare: (sql: string) => wrap(database.prepare(sql), sql),
    async batch<Row>(batch: D1PreparedStatement[]) {
      const parts = batch.map((statement) => prepared.get(statement)!);
      const results = await database.batch<Row>(parts.map(({ inner }) => inner));
      results.forEach((result, i) => record(parts[i]!.sql, result));
      return results;
    },
  } as D1Database;
  return { monitored, statements };
}

test('a 25,000-name legacy directory prepares through the owner door and all six pages stay within budget', async (t) => {
  const install = await startInstall();
  t.after(() => install.close());
  const database = await install.database();
  const db = database as unknown as D1Database;
  const at = new Date('2026-12-01T00:00:00.000Z');
  const old = await openStore(db, PART_TABLES.map((part) => {
    if (part.part === 'people') return { ...part, steps: part.steps.slice(0, 3) };
    if (part.part === 'links') return { ...part, steps: part.steps.slice(0, 4) };
    return part;
  }), at);
  const applied = "SELECT step, applied_at FROM store_upgrades WHERE part = 'people'";
  const oldSteps = await old.rows(`${applied} ORDER BY step`);
  const person = 'budget24998';
  const nextPerson = 'budget25000';
  const mark = 'budgetmark';
  const names = 'id, name, confirmed, made_at';
  const title = 'Fixture callback at (360) 555-0100';
  const details = [person, nextPerson].flatMap((id) => [
    ...newMatterWrites({
      id: `matter${id}`, title, version: 1, kind: 'do', lane: 'fixture', state: 'done', main_action: 'none',
      next_action: '', owed_by: '', summary: '', latest_update: '', timing: '', notes: '', due: null, snoozed_until: null, set_by_you: ['title'],
    }, 'you', at),
    noticeWrite({
      id: `source${id}`, kind: 'mail', account: 'fixturemail', provider_id: `fixtureprovider${id}`, reachable: 'gone', thread: null, hints: [],
      happened_at: at.toISOString(), noticed_at: at.toISOString(), outcome: null, reason: null, outcome_by: null, outcome_at: null, run: null,
    }),
  ]);
  const seeded = await old.land([
    { sql: `WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM seq WHERE i < 25000)
      INSERT INTO people (${names}) SELECT printf('budget%05d', i),
      CASE i WHEN 24998 THEN 'Case Élan end' WHEN 24999 THEN 'Case e' || char(769) || 'LAN end'
        WHEN 25000 THEN 'Case ÉLAN end' ELSE printf('Bulk %05d', i) END,
      CASE i WHEN 24998 THEN 'yes' ELSE 'no' END, ? FROM seq`, values: [at.toISOString()] },
    { sql: `CREATE TABLE fixture_people_before AS SELECT ${names} FROM people`, values: [] },
    { sql: `INSERT INTO links (id, kind, matter, person, state, made_by, made_at)
      SELECT 'assign' || id, 'person', 'matter' || id, id, 'active', 'you', made_at FROM people`, values: [] },
    { sql: `INSERT INTO links (id, kind, matter, message, state, made_by, made_at, quote, sender, sent_at)
      SELECT 'message' || id, 'message', 'matter' || id, 'source' || id, 'active', 'you', made_at, 'Fixture quote', 'Fixture sender', made_at FROM people`, values: [] },
    { sql: 'CREATE TABLE fixture_links_before AS SELECT * FROM links', values: [] },
    reachWrite({ id: mark, person, kind: 'mail', shown: 'fixture@example.com', key: 'mail:fixture@example.com' }, 'you', at),
    ...details,
  ]);
  assert.equal(seeded, 'landed');
  const methods = () => old.rows('SELECT * FROM people_reach WHERE id = ?', mark);
  const originalMethods = await methods();
  const schema = async () => old.rows("SELECT name, sql FROM sqlite_master WHERE tbl_name = 'links' ORDER BY name");
  const linksSchema = await schema();

  const handler = program(() => noReaderYet);
  const ctx = { waitUntil() {}, passThroughOnException() {}, props: {} } as unknown as ExecutionContext;
  const measured = async (operation: string, input: Record<string, unknown>, cookie = '') => {
    const { monitored, statements } = observe(db);
    const count = counting(monitored as unknown as typeof database);
    const response = await handler.fetch!(new Request(`${install.origin}/api/${operation}?fixture`, {
      method: 'POST', headers: { 'content-type': 'application/json', cookie, origin: install.origin, 'sec-fetch-site': 'same-origin' }, body: JSON.stringify(input),
    }) as never, { DB: count.database, SETUP_CODE: install.setupCode } as Env, ctx);
    assert.equal(response.status, 200);
    return { answer: await response.json() as Answer, queries: count.queries(), statements };
  };
  // The first host request really opens the legacy store and then refuses it.
  const refusal = await measured('person_list', { search: 'case élan', size: 1 });
  assert.equal(refusal.answer.result, 'not_signed_in');
  assert.deepEqual(Object.keys(refusal.answer).sort(), ['description', 'result']);
  assert.deepEqual(await schema(), linksSchema);
  const firstIndexes = refusal.statements.filter(({ sql }) => sql.startsWith('CREATE INDEX IF NOT EXISTS'));
  assert.equal(firstIndexes.length, 2);
  assert.ok(firstIndexes.every(({ sql, read }) => sql.includes(' ON people_directory (') && read <= 2), JSON.stringify(firstIndexes));
  const frontier = refusal.statements.find(({ sql }) => sql.includes('MAX(id) FROM people'))!;
  assert.ok(frontier.read <= 2, JSON.stringify(frontier));
  assert.ok(!refusal.statements.some(({ sql }) => sql.includes('WITH readiness') || sql.includes('WHERE p.id > ?')));
  assert.ok(refusal.queries <= 4);
  assert.deepEqual(await old.rows(`${applied} AND step < 4 ORDER BY step`), oldSteps);
  assert.deepEqual(await old.rows("SELECT step FROM store_upgrades WHERE part = 'people' AND step >= 4 ORDER BY step"), [4, 5, 6].map((step) => ({ step })));
  assert.deepEqual(await old.rows("SELECT step FROM store_upgrades WHERE part = 'links' ORDER BY step"), [1, 2, 3, 4].map((step) => ({ step })));
  assert.deepEqual(await old.rows('SELECT after_id, through_id FROM people_directory_walk'), [{ after_id: '', through_id: 'budget25000' }]);
  assert.deepEqual(await old.rows('SELECT * FROM people_directory'), []);

  const owner = screen(install);
  const password = madeUp('directory-password');
  assert.equal((await owner.call('password_set', { code: install.setupCode, password })).result, 'set');
  const store = await openStore(db, PART_TABLES);
  const pending = async () => (await store.rows<{ count: number }>(`SELECT count(*) AS count FROM people AS p
    LEFT JOIN people_directory AS d ON d.id = p.id WHERE d.name_key IS NULL`))[0]!.count;
  assert.equal(await pending(), 25_000);

  const created = await owner.call('agent_create', { name: 'Fixture directory reader', level: 'read' });
  const reader = { authorization: `Bearer ${String(created.token)}` };
  assert.equal((await post(install, 'person_directory_prepare', { request_id: 'reader-refused' }, reader)).answer.result, 'not_allowed');
  assert.equal((await post(install, 'person_directory_prepare', { request_id: 'unsigned-refused' })).answer.result, 'not_signed_in');
  assert.equal(await pending(), 25_000);

  const cookie = [...owner.cookies].map(([key, value]) => `${key}=${value}`).join('; ');
  const asOwner = (operation: string, input: Record<string, unknown>) => measured(operation, input, cookie);
  const notReady = await asOwner('person_list', { search: 'absent fixture', size: 1 });
  assert.equal(notReady.answer.result, 'preparation_needed');
  assert.deepEqual(Object.keys(notReady.answer).sort(), ['description', 'result']);
  assert.equal(await pending(), 25_000);
  const history = await asOwner('person_history', { person, size: 1 });
  assert.equal(history.answer.result, 'listed');
  assert.deepEqual(history.answer.history, [{
    at: at.toISOString(), shared: false, message: `source${person}`,
    matter: { id: `matter${person}`, title, state: 'done' },
    source: { kind: 'mail', account: 'fixturemail', status: 'gone', open: null },
  }]);
  const historyRead = history.statements.find(({ sql }) => sql.includes('WITH candidates AS'))!;
  assert.ok(history.queries <= 8);
  assert.ok(historyRead.read <= 25_100, JSON.stringify(historyRead));

  const interrupted = await peopleWork(store).person_directory_prepare!({ caller: { kind: 'you', session: 'fixture' }, input: {}, now: at });
  assert.equal(interrupted.answer.prepared, 500);
  assert.deepEqual(await store.rows('SELECT after_id FROM people_directory_walk'), [{ after_id: '' }]);
  assert.equal(await pending(), 25_000);

  const cli = commandLine(install);
  assert.equal((await cli.call('sign_in', { password })).result, 'signed_in');
  const firstId = 'legacy-prepare-first';
  const first = await cli.call('person_directory_prepare', { request_id: firstId });
  assert.equal(first.result, 'more');
  assert.equal(first.prepared, 500);
  assert.deepEqual(Object.keys(first).sort(), ['description', 'prepared', 'result']);
  assert.equal(await pending(), 24_500);
  assert.equal(await store.land([...interrupted.writes!, interrupted.finalCheck!]), 'clash');
  assert.deepEqual(await store.rows('SELECT after_id FROM people_directory_walk'), [{ after_id: 'budget00500' }]);
  const replay = await asOwner('person_directory_prepare', { request_id: firstId });
  assert.deepEqual(replay.answer, first);
  assert.equal(await pending(), 24_500);
  assert.equal((await asOwner('person_list', { size: 1 })).answer.result, 'preparation_needed');

  const prepareQueries: number[] = [];
  const walkReads: number[] = [];
  let total = Number(first.prepared);
  for (let step = 2; step <= 50; step += 1) {
    const result = await asOwner('person_directory_prepare', { request_id: `legacy-prepare-${step}` });
    assert.equal(result.answer.prepared, 500);
    assert.equal(result.answer.result, step < 50 ? 'more' : 'ready');
    total += Number(result.answer.prepared);
    prepareQueries.push(result.queries);
    const walk = result.statements.find(({ sql }) => sql.includes('WHERE p.id > ? AND p.id <= ?'))!;
    walkReads.push(walk.read);
  }
  assert.equal(total, 25_000);
  assert.equal(await pending(), 0);
  assert.ok(Math.max(...walkReads) <= 1_100, JSON.stringify(walkReads));
  const already = await asOwner('person_directory_prepare', { request_id: 'legacy-prepare-finished' });
  assert.deepEqual([already.answer.result, already.answer.prepared], ['ready', 0]);
  assert.ok(Math.max(...prepareQueries, replay.queries, already.queries) <= 8);

  const queryCounts: Record<string, number> = {};
  async function page(label: string, input: Record<string, unknown>, id: string, name: string, more: boolean) {
    const { answer, queries } = await asOwner('person_list', { size: 1, ...input });
    assert.equal(answer.result, 'listed', label);
    assert.deepEqual(answer.people, [{ id, name, confirmed: id === person ? 'yes' : 'no' }], label);
    if (more) assert.equal(typeof answer.next, 'string');
    else assert.equal(answer.next, null);
    assert.ok(queries <= 5, label);
    queryCounts[label] = queries;
    return answer.next;
  }
  const browse = await page('browseFirst', {}, 'budget00001', 'Bulk 00001', true);
  await page('browseNext', { page: browse }, 'budget00002', 'Bulk 00002', true);
  const beforeFinal = encodeURIComponent(JSON.stringify(['', 'Case e\u0301LAN end', 'budget24999']));
  await page('browseFinal', { page: beforeFinal }, 'budget25000', 'Case ÉLAN end', false);
  const search = 'case élan end';
  const match = await page('searchFirst', { search }, person, 'Case Élan end', true);
  const second = await page('searchNext', { search, page: match }, 'budget24999', 'Case e\u0301LAN end', true);
  await page('searchFinal', { search, page: second }, 'budget25000', 'Case ÉLAN end', false);
  console.log('Contacts legacy store', {
    firstRefused: { queries: refusal.queries, frontierRowsRead: frontier.read, emptyIndexRowsRead: firstIndexes.map(({ read }) => read) },
    history: { queries: history.queries, linkRowsRead: historyRead.read },
    ...queryCounts, blocked: notReady.queries, prepare: [...new Set(prepareQueries)], maxWalkRowsRead: Math.max(...walkReads),
    replay: replay.queries, ready: already.queries,
  });

  const before = `SELECT ${names} FROM fixture_people_before`;
  const after = `SELECT ${names} FROM people`;
  assert.deepEqual(await store.rows(`${before} EXCEPT ${after}`), []);
  assert.deepEqual(await store.rows(`${after} EXCEPT ${before}`), []);
  assert.deepEqual(await methods(), originalMethods);
  assert.deepEqual(await store.rows('SELECT * FROM fixture_links_before EXCEPT SELECT * FROM links'), []);
  assert.deepEqual(await store.rows('SELECT * FROM links EXCEPT SELECT * FROM fixture_links_before'), []);

  const added = await owner.call('person_add', { name: 'Fixture Newly Saved' });
  assert.equal(added.result, 'added');
  assert.deepEqual((await owner.call('person_list', { search: 'fixture newly saved' })).people, [added.person]);

  const moved = await linkById(store, `message${person}`);
  assert.ok(moved);
  assert.equal(await store.land(moveWrites(moved, `matter${nextPerson}`, 'fixturemovelink', 'you', at)), 'landed');
  const afterMove = await owner.call('person_history', { person });
  assert.deepEqual((afterMove.history as { message: string | null }[]).map(({ message }) => message), [null]);
  const arrived = await owner.call('person_history', { person: nextPerson });
  assert.deepEqual((arrived.history as { message: string | null }[]).map(({ message }) => message).sort(), [`source${person}`, `source${nextPerson}`]);

  // After the index is ready, renaming a row while a batch is in flight
  // invalidates its old key and refuses the stale batch as a whole.
  assert.equal(await store.land([{ sql: "UPDATE people SET name = 'Élise fixture' WHERE id = ?", values: [person] }]), 'landed');
  const stale = await peopleWork(store).person_directory_prepare!({ caller: { kind: 'you', session: 'fixture' }, input: {}, now: at });
  assert.equal(stale.answer.prepared, 1);
  const renamed: Person = { id: person, name: 'Éloïse fixture', confirmed: 'yes' };
  assert.equal(await store.land([{ sql: 'UPDATE people SET name = ? WHERE id = ?', values: [renamed.name, person] }]), 'landed');
  assert.equal(await store.land([...stale.writes!, stale.finalCheck!]), 'clash');
  assert.equal((await owner.call('person_list', { search: 'élise' })).result, 'preparation_needed');
  const raceId = 'legacy-prepare-race';
  const callers = await Promise.all([
    asOwner('person_directory_prepare', { request_id: raceId }), asOwner('person_directory_prepare', { request_id: raceId }),
  ]);
  assert.deepEqual(callers[0]!.answer, callers[1]!.answer);
  assert.equal(callers[0]!.answer.prepared, 1);
  assert.equal(await pending(), 0);
  assert.deepEqual((await owner.call('person_list', { search: 'éloïse' })).people, [renamed]);
  assert.deepEqual((await owner.call('person_list', { search: 'élise' })).people, []);
});
