import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { ActivityEntry } from '../../../contracts/activity.ts';
import { FIELD_LIMITS, isField } from '../../../contracts/field.ts';
import type { Field } from '../../../contracts/field.ts';
import { HISTORY_LIMIT, isMatter } from '../../../contracts/matter.ts';
import type { HistoryLine, Matter } from '../../../contracts/matter.ts';
import type { Answer } from '../../../contracts/operation.ts';
import { PART_TABLES } from '../../host/src/parts.ts';
import { openStore } from '../../store/src/store.ts';
import type { Store } from '../../store/src/store.ts';
import { briefWork, sortedMatter } from '../src/brief.ts';
import { startBriefInstall } from './helpers/brief-install.ts';
import type { BriefInstall } from './helpers/brief-install.ts';

let it: BriefInstall;

before(async () => {
  it = await startBriefInstall();
});

after(async () => {
  await it?.close();
});

async function add(input: Record<string, unknown>): Promise<Field> {
  const answer = await it.onScreen.call('field_add', input);
  assert.equal(answer.result, 'added', JSON.stringify(answer));
  return answer.field as Field;
}

async function got(label: string): Promise<{ matter: Matter; history: HistoryLine[]; fields: Field[]; values: Record<string, string> }> {
  const answer = await it.onScreen.call('matter_get', { matter: it.brief.matters[label] });
  assert.equal(answer.result, 'matter');
  return answer as never;
}

async function set(label: string, field: Field, value: string): Promise<Answer> {
  const { matter } = await got(label);
  return it.onScreen.call('matter_field_set', { matter: matter.id, version: matter.version, field: field.id, field_version: field.version, value });
}

async function allFields(): Promise<Field[]> {
  return (await it.onScreen.call('field_list')).fields as Field[];
}

// One field of each kind, made before the tests that use them.
let budget: Field;
let stage: Field;
let call: Field;
let notes: Field;

test('a field is added with what it holds, listed, and renamed or given more choices only on the version shown', async () => {
  budget = await add({ name: 'Budget', type: 'number' });
  stage = await add({ name: 'Stage', type: 'choice', choices: 'Quote\nBooked' });
  call = await add({ name: 'Call back', type: 'date' });
  notes = await add({ name: 'Gate code', type: 'text' });
  for (const field of [budget, stage, call, notes]) {
    assert.equal(isField(field), true);
  }
  assert.deepEqual(stage.choices, [{ id: 'c1', name: 'Quote' }, { id: 'c2', name: 'Booked' }]);
  assert.deepEqual((await allFields()).map((field) => field.name), ['Budget', 'Stage', 'Call back', 'Gate code']);

  // Choices stay in their places: line n renames choice n, and lines after add.
  const more = await it.onScreen.call('field_change', { field: stage.id, version: 1, choices: 'Quoted\nBooked\nPaid' });
  assert.equal(more.result, 'changed');
  stage = more.field as Field;
  assert.deepEqual(stage.choices, [{ id: 'c1', name: 'Quoted' }, { id: 'c2', name: 'Booked' }, { id: 'c3', name: 'Paid' }]);
  assert.equal((await it.onScreen.call('field_change', { field: stage.id, version: 2, choices: 'Quoted\nBooked' })).result, 'invalid_input', 'a choice is never taken away');
  assert.equal((await it.onScreen.call('field_change', { field: stage.id, version: 2, choices: 'Quoted\nBooked\nPaid' })).result, 'already_so');
  assert.equal((await it.onScreen.call('field_change', { field: budget.id, version: 1, choices: 'One' })).result, 'invalid_input', 'only a field of choices has choices');
  assert.equal((await it.onScreen.call('field_change', { field: stage.id, version: 1, name: 'Written over' })).result, 'changed_since');
  assert.equal((await it.onScreen.call('field_change', { field: stage.id, version: 2 })).result, 'invalid_input');
  assert.equal((await it.onScreen.call('field_change', { field: 'nosuchfield', version: 1, name: 'X' })).result, 'unknown_field');

  // A choice field needs its choices, and no other takes them.
  for (const input of [
    { name: 'No choices', type: 'choice' },
    { name: 'Blank line', type: 'choice', choices: 'One\n\nTwo' },
    { name: 'Twice', type: 'choice', choices: 'One\none' },
    { name: 'Too many', type: 'choice', choices: Array.from({ length: FIELD_LIMITS.choices + 1 }, (_, n) => `C${n}`).join('\n') },
    { name: 'Too long', type: 'choice', choices: 'a'.repeat(FIELD_LIMITS.choice + 1) },
    { name: 'Number with choices', type: 'number', choices: 'One' },
    { name: 'Contact', type: 'contact' },
  ]) {
    assert.equal((await it.onScreen.call('field_add', input)).result, 'invalid_input', JSON.stringify(input));
  }
});

test('a value is set and cleared on the version of the matter shown, raises its version and adds a history line; a value its field cannot hold is refused', async () => {
  const before = await got('water');
  const setTo = await set('water', budget, '1200.5');
  assert.equal(setTo.result, 'changed');
  assert.equal((setTo.matter as Matter).version, before.matter.version + 1);
  assert.equal(isMatter(setTo.matter), true, 'the matter keeps its own shape; values come beside it');
  assert.deepEqual(setTo.values, { [budget.id]: '1200.5' });
  assert.equal((await set('water', budget, '1200.5')).result, 'already_so');
  assert.equal((await set('water', stage, 'c3')).result, 'changed');
  assert.equal((await set('water', call, '2026-12-14')).result, 'changed');
  assert.equal((await set('water', notes, 'Side door, then left')).result, 'changed');
  const now = await got('water');
  assert.deepEqual(now.values, { [budget.id]: '1200.5', [stage.id]: 'c3', [call.id]: '2026-12-14', [notes.id]: 'Side door, then left' });
  assert.deepEqual(
    now.history.slice(0, 4).map((line) => [line.who, line.what]),
    [
      ['you', 'The field "Gate code" was set to Side door, then left.'],
      ['you', 'The field "Call back" was set to 2026-12-14.'],
      ['you', 'The field "Stage" was set to Paid.'],
      ['you', 'The field "Budget" was set to 1200.5.'],
    ],
  );
  const cleared = await set('water', budget, '');
  assert.equal(cleared.result, 'changed');
  assert.equal(Object.hasOwn(cleared.values as object, budget.id), false);
  assert.equal((await got('water')).history[0]?.what, 'The field "Budget" was cleared.');
  assert.equal((await set('water', budget, '')).result, 'already_so');

  // On a copy that is no longer current: the matter and its values as they are now.
  const stale = await it.onScreen.call('matter_field_set', { matter: now.matter.id, version: now.matter.version, field: budget.id, field_version: budget.version, value: '5' });
  assert.equal(stale.result, 'changed_since');
  assert.deepEqual(stale.values, (await got('water')).values);

  // On a field changed since it was shown: a choice renamed under the same ID
  // answers as changed, with the field as it is now, and nothing is written.
  const renamed = await it.onScreen.call('field_change', { field: stage.id, version: stage.version, choices: 'Estimate\nBooked\nPaid' });
  assert.equal(renamed.result, 'changed');
  const shownBefore = stage;
  stage = renamed.field as Field;
  const unchanged = await got('water');
  const old = await it.onScreen.call('matter_field_set', { matter: unchanged.matter.id, version: unchanged.matter.version, field: stage.id, field_version: shownBefore.version, value: 'c1' });
  assert.equal(old.result, 'changed_since');
  assert.deepEqual(old.field, stage);
  assert.deepEqual((await got('water')).values, unchanged.values);
  assert.equal((await got('water')).matter.version, unchanged.matter.version);
  assert.equal((await it.onScreen.call('field_change', { field: stage.id, version: stage.version, choices: 'Quoted\nBooked\nPaid' })).result, 'changed');
  stage = (await allFields()).find((field) => field.id === stage.id)!;

  for (const [field, value] of [
    [budget, '1,200'],
    [budget, 'twelve'],
    [stage, 'Paid'],
    [stage, 'c9'],
    [call, '2026-02-30'],
    // A date a browser's date control cannot show, which would come back empty.
    [call, '0000-12-31'],
    [notes, 'a'.repeat(FIELD_LIMITS.value + 1)],
  ] as const) {
    const answer = await set('water', field, value);
    assert.ok(['invalid_input'].includes(String(answer.result)), `${field.name} ${value}: ${String(answer.result)}`);
  }
  assert.equal((await it.onScreen.call('matter_field_set', { matter: 'nosuchmatter', version: 1, field: budget.id, field_version: 1, value: '1' })).result, 'unknown_matter');
  assert.equal((await set('water', { ...budget, id: 'nosuchfield' }, '1')).result, 'unknown_field');

  // The longest name and the longest value still make one history line.
  const longest = await add({ name: 'n'.repeat(FIELD_LIMITS.name), type: 'text' });
  assert.equal((await set('water', longest, 'v'.repeat(FIELD_LIMITS.value))).result, 'changed');
  assert.ok(((await got('water')).history[0]?.what.length ?? 0) <= HISTORY_LIMIT);
  assert.equal((await it.onScreen.call('field_change', { field: longest.id, version: 1, archived: true })).result, 'changed');
});

test('removing a field archives it: its values are kept and not shown, it takes no value, its name is free, and it comes back with them', async () => {
  const { matter } = await got('lumber');
  assert.equal((await it.onScreen.call('matter_field_set', { matter: matter.id, version: matter.version, field: notes.id, field_version: notes.version, value: 'Kept while removed' })).result, 'changed');
  const removed = await it.onScreen.call('field_change', { field: notes.id, version: notes.version, archived: true });
  assert.equal(removed.result, 'changed');
  notes = removed.field as Field;
  assert.equal(Object.hasOwn((await got('lumber')).values, notes.id), false);
  assert.equal((await got('lumber')).fields.some((field) => field.id === notes.id), false);
  assert.equal((await it.onScreen.call('brief_list')).fields instanceof Array, true);
  assert.equal(((await it.onScreen.call('brief_list')).fields as Field[]).some((field) => field.id === notes.id), false);
  assert.equal((await allFields()).find((field) => field.id === notes.id)?.archived, true);
  assert.equal((await set('lumber', notes, 'Not while removed')).result, 'invalid_input');
  // Its name is free; a field given it takes the name while the first is removed.
  const again = await add({ name: 'gate CODE', type: 'text' });
  const back = await it.onScreen.call('field_change', { field: notes.id, version: notes.version, archived: false });
  assert.equal(back.result, 'name_taken', 'it comes back only under a name no field in use has');
  assert.equal((await it.onScreen.call('field_change', { field: again.id, version: again.version, archived: true })).result, 'changed');
  const returned = await it.onScreen.call('field_change', { field: notes.id, version: notes.version, archived: false });
  assert.equal(returned.result, 'changed');
  notes = returned.field as Field;
  assert.equal((await got('lumber')).values[notes.id], 'Kept while removed');
});

test('field names are one each among the fields in use, the case of A to Z aside; at most 20 in use and 50 made in all', async () => {
  assert.equal((await it.onScreen.call('field_add', { name: 'BUDGET', type: 'text' })).result, 'name_taken');
  assert.equal((await it.onScreen.call('field_change', { field: stage.id, version: stage.version, name: 'budget' })).result, 'name_taken');
  const inUse = (await allFields()).filter((field) => !field.archived).length;
  const fillers: Field[] = [];
  for (let n = inUse; n < FIELD_LIMITS.live; n += 1) {
    fillers.push(await add({ name: `Filler ${n}`, type: 'text' }));
  }
  assert.equal((await it.onScreen.call('field_add', { name: 'One too many', type: 'text' })).result, 'too_many');
  // A removed field comes back only while there is room for it.
  const removed = (await allFields()).find((field) => field.archived)!;
  assert.equal((await it.onScreen.call('field_change', { field: removed.id, version: removed.version, archived: false })).result, 'too_many');
  for (const filler of fillers) {
    assert.equal((await it.onScreen.call('field_change', { field: filler.id, version: filler.version, archived: true })).result, 'changed');
  }
  // Removed fields count toward the 50 made in all.
  const made = (await allFields()).length;
  for (let n = made; n < FIELD_LIMITS.all; n += 1) {
    const filler = await add({ name: `Later ${n}`, type: 'text' });
    assert.equal((await it.onScreen.call('field_change', { field: filler.id, version: 1, archived: true })).result, 'changed');
  }
  assert.equal((await it.onScreen.call('field_add', { name: 'Past fifty', type: 'text' })).result, 'too_many');
});

test('brief_list and matter_get carry the fields in use and the values beside the shapes they returned, in the reads they make anyway', async () => {
  const listed = await it.onScreen.call('brief_list');
  const fields = listed.fields as Field[];
  assert.deepEqual(fields.map((field) => field.name), ['Budget', 'Stage', 'Call back', 'Gate code']);
  const values = listed.values as Record<string, Record<string, string>>;
  assert.deepEqual(values[it.brief.matters.water!], { [stage.id]: 'c3', [call.id]: '2026-12-14', [notes.id]: 'Side door, then left' });
  for (const group of listed.groups as { matters: Matter[] }[]) {
    for (const matter of group.matters) {
      assert.equal(isMatter(matter), true);
    }
  }
  const page = await got('water');
  assert.deepEqual(page.fields, fields);
  assert.deepEqual(page.values, values[it.brief.matters.water!]);

  const database = await it.install.database();
  const store = await openStore(database as unknown as D1Database, PART_TABLES);
  let queries = 0;
  const counted: Store = { ...store, rows: (...args) => ((queries += 1), store.rows(...args)) };
  const work = briefWork(counted);
  const reads = async (name: string, input: Record<string, unknown>): Promise<number> => {
    queries = 0;
    await work[name]!({ caller: { kind: 'you', session: 'ab12' }, input, now: new Date() });
    return queries;
  };
  // The fields and values come in reads the Brief and a matter make anyway:
  // an empty Brief takes its three reads, a full one its three and three for
  // its lines, and a matter four: itself with its fields and values, its
  // links, its history, and whether its messages can still be found.
  assert.equal(await reads('brief_list', { lane: 'no-such-lane' }), 3);
  assert.equal(await reads('brief_list', {}), 6);
  assert.equal(await reads('matter_get', { matter: it.brief.matters.water }), 4);
  // An unknown matter is one read.
  assert.equal(await reads('matter_get', { matter: 'nosuchmatter' }), 1);
});

test('an agent reads the fields and values and never changes them: each change is refused and recorded, and a sort leaves every value', async () => {
  for (const operation of ['field_list', 'brief_list'] as const) {
    const fromScreen = await it.onScreen.call(operation);
    assert.deepEqual(await it.atCommandLine.call(operation), fromScreen, operation);
    assert.deepEqual(await it.reader.call(operation), fromScreen, operation);
    assert.deepEqual(await it.preparer.call(operation), fromScreen, operation);
  }
  const { matter } = await got('water');
  const before = (await it.activity()).length;
  const changes: [string, Record<string, unknown>][] = [
    ['field_add', { name: 'By an agent', type: 'text' }],
    ['field_change', { field: budget.id, version: budget.version, name: 'Renamed by an agent' }],
    ['matter_field_set', { matter: matter.id, version: matter.version, field: stage.id, field_version: stage.version, value: 'c1' }],
  ];
  for (const agent of [it.reader, it.preparer]) {
    for (const [operation, input] of changes) {
      assert.equal((await agent.call(operation, { request_id: crypto.randomUUID(), ...input })).result, 'not_allowed', operation);
    }
  }
  const lines = ((await it.activity()) as ActivityEntry[]).slice(0, (await it.activity()).length - before);
  assert.equal(lines.length, 6);
  assert.ok(lines.every((line) => line.result === 'not_allowed' && line.who.startsWith('agent:')));

  // A sort writes the matter's sorted fields and never a value of the person's.
  const sorted = await sortedMatter(await openStore((await it.install.database()) as unknown as D1Database, PART_TABLES), { matter: matter.id, fields: { title: 'A title a sort gave', summary: 'A summary a sort gave' }, close: true, messageAt: new Date().toISOString() }, `agent:${it.preparerAgent.id}`, new Date());
  assert.equal(sorted.found, 'matter');
  assert.ok(sorted.found === 'matter' && sorted.writes.every((write) => !write.sql.includes('brief_field_values')));
  assert.deepEqual((await got('water')).values[stage.id], 'c3');
});

test('a due date of year 0, which a matter could always hold, still lets its matter be sorted, closed by a sort and edited, and reads back as it was', async () => {
  const id = it.brief.matters.lumber!;
  await (await it.install.database()).prepare("UPDATE brief_matters SET due = '0000-06-01' WHERE id = ?").bind(id).run();
  const store = await openStore((await it.install.database()) as unknown as D1Database, PART_TABLES);
  const by = `agent:${it.preparerAgent.id}` as const;
  for (const close of [false, true]) {
    const sorted = await sortedMatter(store, { matter: id, fields: { summary: `A summary a sort gave, ${close ? 'closing it' : 'leaving it open'}` }, close, messageAt: new Date().toISOString() }, by, new Date());
    assert.equal(sorted.found, 'matter', `sorted, close ${close}`);
    if (sorted.found === 'matter') {
      await store.land(sorted.writes);
    }
    assert.equal((await got('lumber')).matter.due, '0000-06-01', `read back after a sort, close ${close}`);
  }
  const { matter } = await got('lumber');
  assert.equal(matter.state, 'done', 'the closing sort closed it');
  assert.equal((await it.onScreen.call('matter_edit', { matter: id, version: matter.version, title: 'A title given after' })).result, 'changed');
  assert.equal((await got('lumber')).matter.due, '0000-06-01');
});
