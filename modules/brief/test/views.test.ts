import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { ActivityEntry } from '../../../contracts/activity.ts';
import { VIEW_LIMITS, isView } from '../../../contracts/view.ts';
import type { View, ViewLayout } from '../../../contracts/view.ts';
import { startBriefInstall } from './helpers/brief-install.ts';
import type { BriefInstall } from './helpers/brief-install.ts';

let it: BriefInstall;

before(async () => {
  it = await startBriefInstall();
});

after(async () => {
  await it?.close();
});

const layout: ViewLayout = {
  columns: [{ key: 'matter', width: 260, pin: 'left' }, { key: 'wait', width: 80 }, { key: 'lane', hidden: true }],
  sort: [{ key: 'wait', dir: 'asc' }],
  group: 'lane',
};

async function save(input: Record<string, unknown>): Promise<Record<string, unknown>> {
  return it.onScreen.call('view_save', { ...input, ...(typeof input.layout === 'string' ? {} : { layout: JSON.stringify(input.layout ?? layout) }) });
}

async function listed(): Promise<View[]> {
  const answer = await it.onScreen.call('view_list');
  assert.equal(answer.result, 'listed');
  return answer.views as View[];
}

async function rows(sql: string, ...values: unknown[]): Promise<Record<string, unknown>[]> {
  const database = await it.install.database();
  return (await database.prepare(sql).bind(...values).all()).results as Record<string, unknown>[];
}

test('a view is saved, listed, and changed only on the version shown; one given what it holds is already so', async () => {
  const made = await save({ name: 'Longest waiting' });
  assert.equal(made.result, 'saved');
  const view = made.view as View;
  assert.equal(isView(view), true);
  assert.deepEqual([view.version, view.name, view.layout], [1, 'Longest waiting', layout]);
  assert.deepEqual((await listed()).find((one) => one.id === view.id), view);

  assert.equal((await save({ view: view.id, version: 1, name: 'Longest waiting' })).result, 'already_so');
  // The same layout with its members in another order is the same layout.
  const reordered = `{"group":"lane","sort":[{"dir":"asc","key":"wait"}],"columns":[{"pin":"left","width":260,"key":"matter"},{"width":80,"key":"wait"},{"hidden":true,"key":"lane"}]}`;
  assert.equal((await save({ view: view.id, version: 1, name: 'Longest waiting', layout: reordered })).result, 'already_so');
  const regrouped = { ...layout, group: 'owes' };
  const changed = await save({ view: view.id, version: 1, name: 'Longest waiting', layout: regrouped });
  assert.equal(changed.result, 'saved');
  assert.deepEqual([(changed.view as View).version, (changed.view as View).layout.group], [2, 'owes']);

  // On a copy that is no longer current: the view as it is now, and nothing written.
  const stale = await save({ view: view.id, version: 1, name: 'Written over' });
  assert.equal(stale.result, 'changed_since');
  assert.deepEqual(stale.view, changed.view);
  assert.deepEqual((await listed()).find((one) => one.id === view.id), changed.view);

  // A view and its version come together, or neither.
  assert.equal((await save({ view: view.id, name: 'No version' })).result, 'invalid_input');
  assert.equal((await save({ version: 2, name: 'No view' })).result, 'invalid_input');
  assert.equal((await save({ view: 'nosuchview', version: 1, name: 'Nowhere' })).result, 'unknown_view');
});

test('a removed view is marked so and kept, is no longer listed or changed, and its name is free again', async () => {
  const view = (await save({ name: 'Short lived' })).view as View;
  assert.equal((await it.onScreen.call('view_remove', { view: view.id, version: 2 })).result, 'changed_since');
  const removed = await it.onScreen.call('view_remove', { view: view.id, version: 1 });
  assert.equal(removed.result, 'removed');
  assert.equal((await listed()).some((one) => one.id === view.id), false);
  const [row] = await rows('SELECT version, removed_at FROM brief_views WHERE id = ?', view.id);
  assert.equal(row?.version, 2);
  assert.match(String(row?.removed_at), /^\d{4}-\d{2}-\d{2}T/);
  // Gone for every change: removed again, or saved over.
  assert.equal((await it.onScreen.call('view_remove', { view: view.id, version: 2 })).result, 'unknown_view');
  assert.equal((await save({ view: view.id, version: 2, name: 'Short lived' })).result, 'unknown_view');
  // Its name is free again.
  assert.equal((await save({ name: 'Short lived' })).result, 'saved');
});

test('a layout holding anything a view may not hold is refused, not dropped, and no mark of it is stored or recorded', async () => {
  const mark = `MARK-${crypto.randomUUID().slice(0, 8)}`;
  const field = (await it.onScreen.call('field_add', { name: 'Budget', type: 'number' })).field as { id: string };
  const bad: unknown[] = [
    { ...layout, [mark]: 1 },
    { ...layout, label: mark },
    { ...layout, rows: [{ id: it.brief.matters.water, title: mark }] },
    { ...layout, filters: [{ key: 'lane', value: mark }] },
    { ...layout, columns: [{ key: 'matter', label: mark }] },
    { ...layout, columns: [{ key: mark }] },
    { ...layout, sort: [{ key: 'wait', dir: 'asc', value: mark }] },
    { ...layout, group: mark },
    // Keys that look right but are not one a view may name.
    { ...layout, columns: [{ key: 'title' }] },
    { ...layout, sort: [{ key: 'timing', dir: 'asc' }] },
    { ...layout, sort: [{ key: 'done', dir: 'asc' }] },
    { ...layout, group: 'wait' },
    { ...layout, columns: [{ key: 'f-0000000000000000' }] },
    // Only a field of choices groups.
    { ...layout, group: `f-${field.id}` },
    { ...layout, sort: [{ key: 'wait', dir: 'asc' }, { key: 'lane', dir: 'desc' }] },
    `{"columns":[],"sort":[],"group":"${mark}"`,
    // A key given twice, which JSON reading would keep only the last of, is refused.
    `{"columns":[{"key":"${mark}"}],"columns":[],"sort":[],"group":""}`,
    `{"columns":[{"key":"matter","key":"wait"}],"sort":[],"group":""}`,
    `{"columns":[],"sort":[],"\\u0063olumns":[{"key":"${mark}"}],"group":""}`,
    `{"columns":[],"sort":[{"key":"wait","dir":"asc","dir":"desc"}],"group":""}`,
  ];
  for (const value of bad) {
    const answer = await save({ name: `View ${mark}`, layout: typeof value === 'string' ? value : JSON.stringify(value) });
    assert.equal(answer.result, 'invalid_input', JSON.stringify(value));
    assert.equal(JSON.stringify(answer).includes(mark), false, 'the refusal does not echo the layout');
  }
  // A layout is kept as the JSON the view writes, with no space and no
  // number written another way.
  const spaced = await save({ name: 'Spaced', layout: '{ "columns": [ { "key": "matter", "width": 2e2 } ], "sort": [], "group": "" }' });
  assert.equal(spaced.result, 'saved');
  const [kept] = await rows('SELECT layout FROM brief_views WHERE id = ?', (spaced.view as View).id);
  assert.equal(kept?.layout, '{"columns":[{"key":"matter","width":200}],"sort":[],"group":""}');
  // A layout that is not one a view may hold is refused first, whatever else
  // is stale: on a version no longer current, and on a view that is gone.
  const keptView = (await save({ name: `Kept ${mark.slice(5)}` })).view as View;
  assert.equal((await save({ view: keptView.id, version: 1, name: 'Kept', layout: JSON.stringify({ ...layout, group: 'owes' }) })).result, 'saved');
  for (const target of [{ view: keptView.id, version: 1 }, { view: 'nosuchview', version: 1 }]) {
    const answer = await save({ ...target, name: 'Stale', layout: `{"columns":[{"key":"${mark}"}],"sort":[],"group":""}` });
    assert.equal(answer.result, 'invalid_input', JSON.stringify(target));
  }
  const database = await it.install.database();
  const tables = (await database.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all<{ name: string }>()).results;
  for (const { name } of tables) {
    const all = (await database.prepare(`SELECT * FROM "${name}"`).all()).results;
    assert.equal(JSON.stringify(all).includes(mark), false, `${name} holds no mark`);
  }
  // Nor does anything the install logged.
  assert.equal(it.install.logs().includes(mark), false, 'the log holds no mark');
});

test('view names are one each among the views not removed, the case of A to Z aside; at most 20 views and 100 made in all', async () => {
  assert.equal((await save({ name: 'By lane' })).result, 'saved');
  assert.equal((await save({ name: 'BY LANE' })).result, 'name_taken');
  // Only A to Z: another letter in another case is another name.
  assert.equal((await save({ name: 'Été' })).result, 'saved');
  assert.equal((await save({ name: 'été' })).result, 'saved');
  const other = (await save({ name: 'Another' })).view as View;
  assert.equal((await save({ view: other.id, version: 1, name: 'by Lane' })).result, 'name_taken');
  // Renaming a view to itself in another case is a change of its own name.
  assert.equal((await save({ view: other.id, version: 1, name: 'ANOTHER' })).result, 'saved');

  const live = (await listed()).length;
  for (let n = live; n < VIEW_LIMITS.live; n += 1) {
    assert.equal((await save({ name: `Filler ${n}` })).result, 'saved');
  }
  assert.equal((await save({ name: 'One too many' })).result, 'too_many');
  // Removing one makes room.
  const first = (await listed())[0]!;
  assert.equal((await it.onScreen.call('view_remove', { view: first.id, version: first.version })).result, 'removed');
  assert.equal((await save({ name: 'In its place' })).result, 'saved');
  // Removed views count toward the 100 made in all.
  const [{ n } = { n: 0 }] = (await rows('SELECT COUNT(*) AS n FROM brief_views')) as { n: number }[];
  const database = (await it.install.database()) as unknown as D1Database;
  const fill = Array.from({ length: VIEW_LIMITS.all - n }, (_, index) =>
    database.prepare("INSERT INTO brief_views (id, version, name, layout, made_at, removed_at) VALUES (?, 2, ?, '{}', ?, ?)").bind(`f${String(index).padStart(15, '0')}`, `Gone ${index}`, new Date().toISOString(), new Date().toISOString()),
  );
  await database.batch(fill);
  const last = (await listed())[0]!;
  assert.equal((await it.onScreen.call('view_remove', { view: last.id, version: last.version })).result, 'removed');
  assert.equal((await save({ name: 'Past one hundred' })).result, 'too_many');
  // The rows made for this test go, and so do the views it saved, so the
  // tests after it have room.
  await database.prepare("DELETE FROM brief_views WHERE id LIKE 'f%' AND name LIKE 'Gone %'").run();
  for (const one of await listed()) {
    assert.equal((await it.onScreen.call('view_remove', { view: one.id, version: one.version })).result, 'removed');
  }
});

test('a view may name a field by its ID, and keeps naming it once the field is removed; a field of choices groups', async () => {
  const stage = (await it.onScreen.call('field_add', { name: 'Stage', type: 'choice', choices: 'Quote\nBooked' })).field as { id: string; version: number };
  const withField: ViewLayout = { columns: [{ key: 'matter' }, { key: `f-${stage.id}`, width: 120 }], sort: [{ key: `f-${stage.id}`, dir: 'desc' }], group: `f-${stage.id}` };
  const view = (await save({ name: 'By stage', layout: withField })).view as View;
  assert.deepEqual(view.layout, withField);
  assert.equal((await it.onScreen.call('field_change', { field: stage.id, version: stage.version, archived: true })).result, 'changed');
  // Kept as it was saved, and saved again so.
  assert.deepEqual((await listed()).find((one) => one.id === view.id)?.layout, withField);
  assert.equal((await save({ view: view.id, version: 1, name: 'By stage', layout: { ...withField, group: '' } })).result, 'saved');
});

test('the views are read the same from every way in; an agent changes none of them, and every change and refusal is recorded', async () => {
  const fromScreen = await it.onScreen.call('view_list');
  assert.deepEqual(await it.atCommandLine.call('view_list'), fromScreen);
  assert.deepEqual(await it.reader.call('view_list'), fromScreen);
  assert.deepEqual(await it.preparer.call('view_list'), fromScreen);

  const view = (await save({ name: 'Recorded' })).view as View;
  const before = (await it.activity()).length;
  for (const agent of [it.reader, it.preparer]) {
    assert.equal((await agent.call('view_save', { request_id: crypto.randomUUID(), name: 'By an agent', layout: JSON.stringify(layout) })).result, 'not_allowed');
    assert.equal((await agent.call('view_remove', { request_id: crypto.randomUUID(), view: view.id, version: 1 })).result, 'not_allowed');
  }
  assert.equal((await it.atCommandLine.call('view_save', { view: view.id, version: 1, name: 'Recorded', layout: JSON.stringify({ ...layout, group: '' }) })).result, 'saved');
  assert.equal((await it.onScreen.call('view_remove', { view: view.id, version: 1 })).result, 'changed_since');
  const lines = (await it.activity()).slice(0, (await it.activity()).length - before) as ActivityEntry[];
  assert.deepEqual(
    lines.map((line) => [line.who, line.operation, line.on, line.result]).reverse(),
    [
      [`agent:${it.readerAgent.id}`, 'view_save', null, 'not_allowed'],
      [`agent:${it.readerAgent.id}`, 'view_remove', null, 'not_allowed'],
      [`agent:${it.preparerAgent.id}`, 'view_save', null, 'not_allowed'],
      [`agent:${it.preparerAgent.id}`, 'view_remove', null, 'not_allowed'],
      ['you', 'view_save', `view:${view.id}`, 'saved'],
      ['you', 'view_remove', `view:${view.id}`, 'changed_since'],
    ],
  );
});
