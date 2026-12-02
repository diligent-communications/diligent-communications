// The upgrade from the tables of the slice before sorting. A matter whose
// state changed before the "as of" time existed keeps the date of that
// change, from its own history, so a sort and the order of the Brief treat it
// as they treat a matter changed today.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import type { Matter, MatterState } from '../../../contracts/matter.ts';
import type { Caller } from '../../../contracts/who.ts';
import { openAccess } from '../../access/src/access.ts';
import { PART_TABLES, partsWork } from '../../host/src/parts.ts';
import { madeUp, startInstall } from '../../host/test/helpers/local-install.ts';
import type { Install } from '../../host/test/helpers/local-install.ts';
import { openDoor } from '../../operations/src/door.ts';
import { noReaderYet } from '../../sources/src/sources.ts';
import { openStore } from '../../store/src/store.ts';
import type { Tables } from '../../store/src/store.ts';
import { briefTables, newMatterWrites, sortedMatter } from '../src/brief.ts';

const installs: Install[] = [];

after(async () => {
  await Promise.all(installs.map((install) => install.close()));
});

// The tables as the slice before sorting made them: the parts that existed
// then, each with the steps it had then.
const BEFORE: Record<string, number> = { store: 2, operations: 1, access: Infinity, brief: 3, links: Infinity, people: Infinity };
const tablesBefore: Tables[] = PART_TABLES.filter((tables) => tables.part in BEFORE).map((tables) => ({ part: tables.part, steps: tables.steps.slice(0, BEFORE[tables.part]) }));

const now = new Date('2026-12-10T12:00:00.000Z');
const daysAgo = (days: number) => new Date(now.getTime() - days * 86_400_000);
const you: Caller = { kind: 'you', session: 'ab12' };

// One matter as the earlier slice left it: made on one day, and then each
// change of state a line in its history, in the words that slice wrote.
type Earlier = { id: string; title: string; made: number; state: MatterState; snoozedUntil?: string; lines: [number, string][] };

const EARLIER: Earlier[] = [
  { id: 'aaaa000000000001', title: 'Marked done two days ago', made: 10, state: 'done', lines: [[7, 'The title was changed to "Marked done two days ago".'], [2, 'Marked done.']] },
  { id: 'aaaa000000000002', title: 'Back from Waiting a day ago', made: 9, state: 'open', lines: [[5, 'Marked waiting.'], [1, 'Back on the Brief.']] },
  { id: 'aaaa000000000003', title: 'Never changed state', made: 3, state: 'open', lines: [[2, 'The notes were changed.']] },
  { id: 'aaaa000000000004', title: 'Snoozed four days ago', made: 8, state: 'snoozed', snoozedUntil: '2027-01-05T08:00:00.000Z', lines: [[4, 'Snoozed until 2027-01-05 08:00 UTC.']] },
  { id: 'aaaa000000000005', title: 'Reopened half a day ago', made: 7, state: 'open', lines: [[6, 'Marked done.'], [0.5, 'Reopened.']] },
  { id: 'aaaa000000000006', title: 'Dismissed, then waiting, in that order', made: 6, state: 'waiting', lines: [[5, 'Dismissed.'], [4, 'Reopened.'], [3, 'Marked waiting.']] },
];

test('the upgrade from the earlier tables keeps the date of each matter\'s last change of state, so earlier mail does not reopen it and the Brief orders it by when it came back', async () => {
  const install = await startInstall();
  installs.push(install);
  // The database has had no request, so it has no table yet.
  const database = (await install.database()) as unknown as D1Database;
  const earlier = await openStore(database, tablesBefore);
  const columns = async () => (await earlier.rows<{ name: string }>("SELECT name FROM pragma_table_info('brief_matters')")).map((row) => row.name);
  assert.equal((await columns()).includes('state_as_of'), false, 'the earlier table has no such column');

  // The earlier slice's rows, written as it wrote them.
  for (const one of EARLIER) {
    const matter: Matter = {
      id: one.id,
      version: 1 + one.lines.length,
      kind: 'money',
      lane: 'work',
      title: one.title,
      next_action: '',
      owed_by: 'you',
      summary: '',
      latest_update: '',
      timing: '',
      state: one.state,
      snoozed_until: one.snoozedUntil ?? null,
      main_action: 'none',
      notes: '',
      due: null,
      set_by_you: [],
    };
    assert.equal(await earlier.land(newMatterWrites(matter, 'agent:a1b2c3', daysAgo(one.made))), 'landed');
    for (const [days, what] of one.lines) {
      assert.equal(await earlier.land([{ sql: 'INSERT INTO brief_history (matter, at, who, what) VALUES (?, ?, ?, ?)', values: [one.id, daysAgo(days).toISOString(), 'you', what] }]), 'landed');
    }
  }

  // The upgrade: the same database, opened with the tables as they are now.
  const store = await openStore(database, PART_TABLES, now);
  assert.equal((await columns()).includes('state_as_of'), true);
  const asOf = Object.fromEntries((await store.rows<{ id: string; state_as_of: string | null }>('SELECT id, state_as_of FROM brief_matters')).map((row) => [row.id, row.state_as_of]));
  assert.deepEqual(asOf, {
    aaaa000000000001: daysAgo(2).toISOString(),
    aaaa000000000002: daysAgo(1).toISOString(),
    // No change of state: an edit is not one.
    aaaa000000000003: null,
    aaaa000000000004: daysAgo(4).toISOString(),
    aaaa000000000005: daysAgo(0.5).toISOString(),
    // The newest of several.
    aaaa000000000006: daysAgo(3).toISOString(),
  });
  // Opening again changes nothing, and a step is applied once.
  await openStore(database, PART_TABLES, now);
  assert.equal((await store.rows("SELECT step FROM store_upgrades WHERE part = 'brief'")).length, briefTables.steps.length);

  // A sort treats the matter marked done two days ago as done since then. Mail
  // from five days ago, after it was made and before it was done, does not
  // reopen it. Mail from yesterday does.
  const linked = (matter: string, days: number, close = false) => sortedMatter(store, { matter, fields: {}, close, messageAt: daysAgo(days).toISOString() }, 'agent:a1b2c3', now);
  const before = await linked('aaaa000000000001', 5);
  assert.ok(before.found === 'matter' && !before.reopened && before.matter.state === 'done');
  const afterDone = await linked('aaaa000000000001', 1);
  assert.ok(afterDone.found === 'matter' && afterDone.reopened && afterDone.matter.state === 'open');
  // The matter reopened half a day ago is not closed by mail from a day ago,
  // and is by mail from an hour ago.
  const old = await linked('aaaa000000000005', 1, true);
  assert.ok(old.found === 'matter' && !old.closed && old.notClosed !== null);
  const fresh = await linked('aaaa000000000005', 1 / 24, true);
  assert.ok(fresh.found === 'matter' && fresh.closed);

  // The Brief: the matter that has waited longest since it came back is first.
  // By the day each was made the order would be 2, 5, 3.
  const door = openDoor({ store, work: partsWork(store, openAccess({ store, setupCode: madeUp('setup-code') }), noReaderYet), now: () => now });
  const listed = (await door.run(you, 'brief_list', {})).answer;
  const money = (listed.groups as { kind: string; matters: Matter[] }[]).find((group) => group.kind === 'money')!;
  assert.deepEqual(money.matters.map((matter) => matter.title), ['Never changed state', 'Back from Waiting a day ago', 'Reopened half a day ago']);
});

test('a database made new has the same tables as one upgraded, and its step that carries dates over changes nothing', async () => {
  const install = await startInstall();
  installs.push(install);
  const database = (await install.database()) as unknown as D1Database;
  const store = await openStore(database, PART_TABLES, now);
  assert.deepEqual(await store.rows('SELECT id FROM brief_matters'), []);
  // The step names every line the earlier slice wrote for a change of state,
  // in the words the code still writes.
  const step = briefTables.steps.find((one) => typeof one === 'string' && one.startsWith('UPDATE brief_matters SET state_as_of'))!;
  for (const line of ['Marked done.', 'Marked waiting.', 'Dismissed.', 'Reopened.', 'Back on the Brief.', 'Snoozed until ']) {
    assert.ok(step.includes(`'${line}'`), line);
  }
  const door = openDoor({ store, work: partsWork(store, openAccess({ store, setupCode: madeUp('setup-code') }), noReaderYet), now: () => now });
  const made: Matter = { id: 'bbbb000000000001', version: 1, kind: 'do', lane: 'home', title: 'A matter made today', next_action: '', owed_by: 'you', summary: '', latest_update: '', timing: '', state: 'open', snoozed_until: null, main_action: 'none', notes: '', due: null, set_by_you: [] };
  assert.equal(await store.land(newMatterWrites(made, 'you', now)), 'landed');
  const until = new Date(now.getTime() + 86_400_000).toISOString();
  const changes: [string, string | undefined][] = [['done', undefined], ['open', undefined], ['waiting', undefined], ['open', undefined], ['snoozed', until], ['dismissed', undefined], ['open', undefined]];
  for (const [to, snooze] of changes) {
    const input = { request_id: crypto.randomUUID(), matter: made.id, to, ...(snooze === undefined ? {} : { until: snooze }) };
    assert.equal((await door.run(you, 'matter_set_state', input)).answer.result, 'changed', to);
  }
  // Each line the code writes for a change of state today is one the step would have read.
  const lines = (await store.rows<{ what: string }>('SELECT what FROM brief_history WHERE matter = ? ORDER BY id', made.id)).map((row) => row.what).slice(1);
  assert.equal(lines.length, changes.length);
  for (const line of lines) {
    assert.ok(step.includes(`'${line}'`) || line.startsWith('Snoozed until '), line);
  }
});
