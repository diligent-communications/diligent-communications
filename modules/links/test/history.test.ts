// Current linked history, through the Links read on a disposable local D1 database.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { Link } from '../../../contracts/link.ts';
import { loadMadeUpBrief } from '../../brief/test/helpers/made-up.ts';
import { PART_TABLES } from '../../host/src/parts.ts';
import { startInstall } from '../../host/test/helpers/local-install.ts';
import type { Install } from '../../host/test/helpers/local-install.ts';
import { openStore } from '../../store/src/store.ts';
import type { Store, Value } from '../../store/src/store.ts';
import { linkedHistoryOfPerson, linkById, linkHistory, linksTables, linksWork, linkWrite, moveWrites } from '../src/links.ts';

const at = '2026-12-01T09:00:00.000Z';
const later = '2026-12-01T10:00:00.000Z';
const owner = { kind: 'you', session: 'fixturesession' } as const;
let install: Install;
let store: Store;

before(async () => {
  install = await startInstall();
  store = await openStore((await install.database()) as unknown as D1Database, PART_TABLES);
});

after(async () => {
  await install?.close();
});

function personLink(id: string, matter: string, person: string, fields: Partial<Link> = {}): Link {
  return {
    id, kind: 'person', matter, person, message: null, state: 'active', made_by: 'you', made_at: at,
    accepted_by: null, accepted_at: null, removed_by: null, removed_at: null, quote: null, sender: null, sent_at: null,
    ...fields,
  };
}

function messageLink(id: string, matter: string, message: string, fields: Partial<Link> = {}): Link {
  return {
    id, kind: 'message', matter, message, person: null, state: 'active', made_by: 'agent:fixture', made_at: later,
    accepted_by: null, accepted_at: null, removed_by: null, removed_at: null, quote: 'Made-up message words.', sender: 'Fixture sender', sent_at: at,
    ...fields,
  };
}

test('only currently confirmed assignments give history, including done matters and matters with no active message', async () => {
  const fixture = await loadMadeUpBrief(await install.database(), 'diligent', new Date(later));
  const done = fixture.matters.permit!;
  assert.deepEqual(await store.rows('SELECT state FROM brief_matters WHERE id = ?', done), [{ state: 'done' }]);
  const [doneMessage] = await store.rows<{ message: string; sent_at: string }>("SELECT message, sent_at FROM links WHERE kind = 'message' AND matter = ?", done);
  assert.ok(doneMessage);
  const proposed = personLink('readproposed', 'readwaiting', 'readperson', { state: 'proposed', made_by: 'agent:fixture' });
  const writes = [
    personLink('readdone', done, 'readperson', { made_by: 'agent:fixture', accepted_by: 'you', accepted_at: later }),
    personLink('readshared', done, 'readother'),
    personLink('readowner', 'readpartial', 'readperson'),
    personLink('readproposedother', 'readpartial', 'readother', { state: 'proposed', made_by: 'agent:fixture' }),
    personLink('readremovedother', 'readpartial', 'readother', { state: 'removed', removed_by: 'you', removed_at: later }),
    personLink('readunacceptedother', 'readpartial', 'readthird', { made_by: 'agent:fixture' }),
    personLink('readremoved', 'readremovedmatter', 'readperson', { state: 'removed', accepted_by: 'you', accepted_at: at, removed_by: 'you', removed_at: later }),
    personLink('readunaccepted', 'readunacceptedmatter', 'readperson', { made_by: 'agent:fixture' }),
    personLink('readelse', 'readelsematter', 'readother'),
    proposed,
    messageLink('readmsgproposed', 'readpartial', 'readmsg1', { state: 'proposed' }),
    messageLink('readmsgremoved', 'readpartial', 'readmsg2', { state: 'removed', removed_by: 'you', removed_at: later }),
    messageLink('readmsgwaiting', 'readwaiting', 'readmsg3'),
    messageLink('readmsgelse', 'readelsematter', 'readmsg4'),
    messageLink('readmsgremovedmatter', 'readremovedmatter', 'readmsg5'),
    messageLink('readmsgunacceptedmatter', 'readunacceptedmatter', 'readmsg6'),
  ];
  assert.equal(await store.land(writes.map(linkWrite)), 'landed');
  const rows = [
    { matter: 'readpartial', message: null, at, shared: false },
    { matter: done, message: doneMessage.message, at: doneMessage.sent_at, shared: true },
  ];
  const allLinks = () => store.rows<Link>('SELECT * FROM links ORDER BY id');
  const before = await allLinks();
  assert.deepEqual(await linkedHistoryOfPerson(store, 'readperson'), { rows, next: null });
  assert.deepEqual(await linkedHistoryOfPerson(store, 'readthird'), { rows: [], next: null });
  assert.deepEqual(await linkedHistoryOfPerson(store, 'unknownperson'), { rows: [], next: null });
  assert.deepEqual(await allLinks(), before);

  const call = { caller: owner, input: { link: proposed.id }, now: new Date(later) };
  const accepted = await linksWork(store).link_accept_person!(call);
  assert.equal(accepted.answer.result, 'accepted');
  assert.equal(await store.land(accepted.writes!), 'landed');
  const added = { matter: 'readwaiting', message: 'readmsg3', at, shared: false };
  assert.deepEqual((await linkedHistoryOfPerson(store, 'readperson')).rows, [added, ...rows]);
  const removed = await linksWork(store).link_remove_person!(call);
  assert.equal(removed.answer.result, 'removed');
  assert.equal(await store.land(removed.writes!), 'landed');
  assert.deepEqual((await linkedHistoryOfPerson(store, 'readperson')).rows, rows);
});

test('equal event times page by stable source ID, and moved and removed messages follow current links', async () => {
  const first = messageLink('pagelink1', 'pagematter1', 'pagemsgc', { quote: '', sent_at: '2026-12-01T09:00:00Z' });
  const second = messageLink('pagelink2', 'pagematter1', 'pagemsgb');
  const third = messageLink('pagelink3', 'pagematter2', 'pagemsga');
  assert.equal(await store.land([
    personLink('pageperson1', 'pagematter1', 'pageperson'), personLink('pageperson2', 'pagematter2', 'pageperson'),
    personLink('pageperson3', 'pagematter3', 'pageother'), third, second, first,
  ].map(linkWrite)), 'landed');

  const firstPage = await linkedHistoryOfPerson(store, 'pageperson', { size: 1 });
  assert.deepEqual(firstPage, { rows: [{ matter: 'pagematter1', message: 'pagemsgc', at, shared: false }], next: { at, key: 'message:pagemsgc' } });
  assert.deepEqual(await linkedHistoryOfPerson(store, 'pageperson', { size: 1 }), firstPage);
  assert.equal(await store.land(moveWrites(first, 'pagematter2', 'pagemoved1', 'you', new Date(later))), 'landed');
  const secondPage = await linkedHistoryOfPerson(store, 'pageperson', { size: 1, before: firstPage.next! });
  assert.deepEqual(secondPage, { rows: [{ matter: 'pagematter1', message: 'pagemsgb', at, shared: false }], next: { at, key: 'message:pagemsgb' } });
  assert.deepEqual(await linkedHistoryOfPerson(store, 'pageperson', { size: 1, before: secondPage.next! }), {
    rows: [{ matter: 'pagematter2', message: 'pagemsga', at, shared: false }], next: null,
  });
  assert.equal((await linkedHistoryOfPerson(store, 'pageperson', { size: 1 })).rows[0]?.matter, 'pagematter2');
  assert.equal((await linkById(store, first.id))?.state, 'removed');

  assert.equal(await store.land(moveWrites(second, 'pagematter3', 'pagemoved2', 'you', new Date(later))), 'landed');
  assert.equal(await store.land([{ sql: "UPDATE links SET state = 'removed', removed_by = 'you', removed_at = ? WHERE id = ?", values: [later, third.id] }]), 'landed');
  assert.deepEqual(await linkedHistoryOfPerson(store, 'pageperson'), {
    rows: [{ matter: 'pagematter2', message: 'pagemsgc', at, shared: false }, { matter: 'pagematter1', message: null, at, shared: false }], next: null,
  });
  assert.deepEqual(await linkedHistoryOfPerson(store, 'pageother'), { rows: [{ matter: 'pagematter3', message: 'pagemsgb', at, shared: false }], next: null });
  for (const size of [0, -1, 101, 1.5]) {
    await assert.rejects(linkedHistoryOfPerson(store, 'pageperson', { size }), RangeError);
  }
});

test('one history query uses the existing Links schema and indexes at the released step', async (t) => {
  const oldInstall = await startInstall();
  t.after(() => oldInstall.close());
  const database = (await oldInstall.database()) as unknown as D1Database;
  const old = await openStore(database, [{ ...linksTables, steps: linksTables.steps.slice(0, 4) }]);
  const assignment = personLink('upgradeperson', 'upgradematter', 'upgradeperson', { made_by: 'agent:fixture', accepted_by: 'you', accepted_at: later });
  const removed = messageLink('upgradeold', 'upgradeformer', 'upgrademsg', { state: 'removed', removed_by: 'you', removed_at: later });
  const active = messageLink('upgradecurrent', 'upgradematter', 'upgrademsg');
  assert.equal(await old.land([assignment, removed, active].map(linkWrite)), 'landed');
  const schema = () => old.rows<{ name: string; sql: string }>("SELECT name, sql FROM sqlite_master WHERE tbl_name = 'links' ORDER BY name");
  const priorSchema = await schema();
  const before = await old.rows<Link>('SELECT * FROM links ORDER BY rowid');

  const upgraded = await openStore(database, [linksTables]);
  assert.deepEqual(await schema(), priorSchema);
  assert.deepEqual(await upgraded.rows("SELECT step FROM store_upgrades WHERE part = 'links' ORDER BY step"), [1, 2, 3, 4].map((step) => ({ step })));
  const after = await upgraded.rows<Link>('SELECT * FROM links ORDER BY rowid');
  assert.deepEqual(after, before);
  assert.deepEqual(linkHistory(after), linkHistory(before));
  assert.equal(await upgraded.land([linkWrite({ ...active, id: 'upgradeclash' })]), 'clash');
  assert.equal(await upgraded.land([linkWrite({ ...assignment, id: 'upgradepersonclash' })]), 'clash');

  const queries: { sql: string; values: Value[] }[] = [];
  const measured: Store = {
    ...upgraded,
    rows<Row>(sql: string, ...values: Value[]) {
      queries.push({ sql, values });
      return upgraded.rows<Row>(sql, ...values);
    },
  };
  assert.deepEqual(await linkedHistoryOfPerson(measured, 'upgradeperson', { size: 1 }), {
    rows: [{ matter: 'upgradematter', message: 'upgrademsg', at, shared: false }], next: null,
  });
  assert.equal(queries.length, 1);
  const [query] = queries;
  assert.ok(query);
  const plan = await upgraded.rows<{ detail: string }>(`EXPLAIN QUERY PLAN ${query.sql}`, ...query.values);
  assert.ok(plan.some(({ detail }) => detail.includes('SCAN links USING INDEX links_person_in_force')), JSON.stringify(plan));
  assert.ok(plan.some(({ detail }) => detail.includes('SEARCH msg USING INDEX links_by_matter') && detail.includes('matter=?')), JSON.stringify(plan));
});
