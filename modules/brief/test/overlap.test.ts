// Changes that overlap: one change is held just before it lands while
// another lands, then let go. On the local runtime, calls sent at once may
// still run one after another, so holding one is the way to make them overlap
// for certain.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import type { Link } from '../../../contracts/link.ts';
import type { HistoryLine, Matter } from '../../../contracts/matter.ts';
import type { Answer, Write } from '../../../contracts/operation.ts';
import type { Caller } from '../../../contracts/who.ts';
import { openAccess } from '../../access/src/access.ts';
import type { Access } from '../../access/src/access.ts';
import { PART_TABLES, partsWork } from '../../host/src/parts.ts';
import { madeUp, startInstall } from '../../host/test/helpers/local-install.ts';
import type { Install } from '../../host/test/helpers/local-install.ts';
import { screen } from '../../host/test/helpers/ways.ts';
import { openDoor } from '../../operations/src/door.ts';
import type { Door } from '../../operations/src/door.ts';
import { noReaderYet } from '../../sources/src/sources.ts';
import { openStore } from '../../store/src/store.ts';
import type { Store } from '../../store/src/store.ts';
import { loadMadeUpBrief } from './helpers/made-up.ts';
import type { MadeUpBrief } from './helpers/made-up.ts';

const installs: Install[] = [];

after(async () => {
  await Promise.all(installs.map((install) => install.close()));
});

const you: Caller = { kind: 'you', session: 'ab12' };

type Setup = {
  brief: MadeUpBrief;
  // A door that lands at once.
  door: Door;
  // A door whose next landing waits until it is released.
  held: Door;
  hold(): { reached: Promise<void>; release(): void };
  store: Store;
  install: Install;
  access: Access;
};

// An install with the made-up Brief, and its parts opened here over its database.
async function setUp(now?: () => Date): Promise<Setup> {
  const install = await startInstall();
  installs.push(install);
  const database = await install.database();
  const store = await openStore(database as unknown as D1Database, PART_TABLES);
  const access = openAccess({ store, setupCode: install.setupCode });
  const work = partsWork(store, access, noReaderYet);
  const brief = await loadMadeUpBrief(database, 'diligent');

  let waiting: { arrive(): void; gate: Promise<void> } | undefined;
  const gated: Store = {
    rows: (sql, ...values) => store.rows(sql, ...values),
    landOne: (write) => store.landOne(write),
    async land(writes: readonly Write[]) {
      const mine = waiting;
      if (mine !== undefined && writes.length > 0) {
        waiting = undefined;
        mine.arrive();
        await mine.gate;
      }
      return store.land(writes);
    },
  };
  return {
    brief,
    store,
    install,
    access,
    door: openDoor({ store, work, now }),
    held: openDoor({ store: gated, work, now }),
    hold() {
      let arrive!: () => void;
      let release!: () => void;
      const reached = new Promise<void>((resolve) => (arrive = resolve));
      const gate = new Promise<void>((resolve) => (release = resolve));
      waiting = { arrive, gate };
      return { reached, release };
    },
  };
}

function id(): string {
  return crypto.randomUUID();
}

async function matter(setup: Setup, matterId: string): Promise<{ matter: Matter; history: HistoryLine[] }> {
  const ran = await setup.door.run(you, 'matter_get', { matter: matterId });
  return ran.answer as never;
}

async function actAgents(setup: Setup, names: readonly string[]) {
  const owner = screen(setup.install);
  assert.equal((await owner.call('password_set', { code: setup.install.setupCode, password: madeUp('password') })).result, 'set');
  const agents = [];
  for (const name of names) {
    const created = await owner.call('agent_create', { name, level: 'prepare' });
    assert.equal(created.result, 'created');
    const { id: agent } = created.agent as { id: string };
    const granted = await owner.call('agent_set', { agent, level: 'act' });
    assert.equal(granted.result, 'act_granted');
    const token = String(granted.token);
    const { caller, standing } = await setup.access.identify({ token, session: null });
    assert.equal(caller.kind, 'agent');
    assert.ok(standing);
    agents.push({
      id: agent,
      token,
      call: (door: Door, name: string, input: Record<string, unknown>) => door.run(caller, name, input, [], standing),
    });
  }
  return { owner, agents };
}

test('Done remembers the exact prior disposition and Undo observes the snooze deadline once', async () => {
  const start = new Date();
  const deadline = new Date(start.getTime() + 60_000);
  const until = deadline.toISOString();
  let clock = start;
  const setup = await setUp(() => clock);
  const target = setup.brief.matters.water!;
  const { agents: [actor] } = await actAgents(setup, ['Fixture actor']);
  assert.ok(actor);

  for (const [before, undoAt, restored] of [
    ['open', start, 'open'],
    ['dismissed', start, 'dismissed'],
    ['waiting', start, 'waiting'],
    ['snoozed', new Date(deadline.getTime() - 1), 'snoozed'],
    ['snoozed', deadline, 'open'],
    ['snoozed', new Date(deadline.getTime() + 1), 'open'],
  ] as const) {
    clock = start;
    const priorTime = before === 'snoozed' ? until : null;
    await setup.door.run(you, 'matter_set_state', { matter: target, to: before, request_id: id(), ...(priorTime === null ? {} : { until }) });
    const prior = (await matter(setup, target)).matter;
    assert.equal(prior.state, before);
    const done: Answer = (await actor.call(setup.door, 'matter_done', { matter: target, version: prior.version, request_id: id() })).answer;
    assert.equal(done.result, 'changed');
    assert.equal(done.done_version, prior.version + 1);
    assert.deepEqual(await setup.store.rows(
      'SELECT who, state, snoozed_until FROM brief_done_changes WHERE matter = ? AND done_version = ?', target, prior.version + 1,
    ), [{ who: `agent:${actor.id}`, state: before, snoozed_until: priorTime }]);

    clock = undoAt;
    const undo = { matter: target, done_version: done.done_version, request_id: id() };
    const answer: Answer = (await actor.call(setup.door, 'matter_undo_done', undo)).answer;
    assert.equal(answer.result, 'changed');
    assert.deepEqual(answer.matter, { ...prior, version: prior.version + 2, state: restored, snoozed_until: restored === 'snoozed' ? until : null });
    const after = await matter(setup, target);
    clock = new Date(deadline.getTime() + 2);
    assert.deepEqual((await actor.call(setup.door, 'matter_undo_done', undo)).answer, answer);
    assert.deepEqual(await matter(setup, target), after);
  }

  const highVersion = Number.MAX_SAFE_INTEGER - 2;
  assert.equal(await setup.store.land([{
    sql: 'UPDATE brief_matters SET version = ? WHERE id = ?', values: [highVersion, target],
  }]), 'landed');
  const highDone = (await actor.call(setup.door, 'matter_done', { matter: target, version: highVersion, request_id: id() })).answer;
  assert.equal(highDone.result, 'changed');
  assert.equal(highDone.done_version, highVersion + 1);
  const highUndo = (await actor.call(setup.door, 'matter_undo_done', { matter: target, done_version: highDone.done_version, request_id: id() })).answer;
  assert.equal(highUndo.result, 'changed');
  assert.equal((await matter(setup, target)).matter.version, Number.MAX_SAFE_INTEGER);
});

test('a later owner or peer decision survives a racing or stale Undo', async () => {
  const setup = await setUp();
  const { agents: [actor, peer] } = await actAgents(setup, ['Fixture actor', 'Fixture peer']);
  assert.ok(actor && peer);
  const target = setup.brief.matters.water!;
  const original = (await matter(setup, target)).matter;
  const done = (await actor.call(setup.door, 'matter_done', { matter: target, version: original.version, request_id: id() })).answer;
  assert.equal(done.result, 'changed');

  const held = setup.hold();
  const undo = { matter: target, done_version: done.done_version, request_id: id() };
  const reversing = actor.call(setup.held, 'matter_undo_done', undo);
  await held.reached;
  try {
    assert.equal((await setup.door.run(you, 'matter_set_state', { matter: target, to: 'waiting', request_id: id() })).answer.result, 'changed');
  } finally {
    held.release();
  }
  assert.equal((await reversing).answer.result, 'changed_since');
  const waiting = await matter(setup, target);
  assert.equal(waiting.matter.state, 'waiting');
  assert.equal(waiting.history.some((line) => line.what.startsWith('Undid Done.')), false);
  assert.equal((await actor.call(setup.door, 'matter_done', { matter: target, version: original.version, request_id: id() })).answer.result, 'changed_since');

  const peerDone = (await peer.call(setup.door, 'matter_done', { matter: target, version: waiting.matter.version, request_id: id() })).answer;
  assert.equal(peerDone.result, 'changed');
  const peerDecision = await matter(setup, target);
  assert.equal((await actor.call(setup.door, 'matter_undo_done', { ...undo, request_id: id() })).answer.result, 'changed_since');
  assert.equal((await actor.call(setup.door, 'matter_undo_done', { ...undo, done_version: peerDone.done_version, request_id: id() })).answer.result, 'not_own_done');
  assert.deepEqual(await matter(setup, target), peerDecision);
});

test('a state change read before another change landed is made on the matter as it is now, and never lost', async () => {
  const setup = await setUp();
  const target = setup.brief.matters.water!;
  const before = await matter(setup, target);

  const held = setup.hold();
  const marking = setup.held.run(you, 'matter_set_state', { request_id: id(), matter: target, to: 'done' });
  await held.reached;
  assert.equal((await setup.door.run(you, 'matter_set_state', { request_id: id(), matter: target, to: 'waiting' })).answer.result, 'changed');
  held.release();

  assert.equal((await marking).answer.result, 'changed');
  const after = await matter(setup, target);
  assert.equal(after.matter.state, 'done');
  assert.equal(after.matter.version, before.matter.version + 2);
  // Each landed once. A change keeps the time its call began, so the one that
  // waited may be dated before the one that landed first.
  assert.deepEqual(
    after.history.slice(0, 2).map((line) => line.what).sort(),
    ['Marked done.', 'Marked waiting.'],
  );
  assert.equal(after.history.filter((line) => line.what === 'Marked done.').length, 1);
});

test('Reopen from Search preserves a newer Waiting decision, and a fresh Reopen survives a reload', async () => {
  const setup = await setUp();
  const owner = screen(setup.install);
  const password = madeUp('password');
  assert.equal((await owner.call('password_set', { code: setup.install.setupCode, password })).result, 'set');
  assert.equal((await owner.call('sign_in', { password })).result, 'signed_in');
  const target = setup.brief.matters.newsletter!;
  const found = await owner.call('matter_search', { words: 'Hardware store survey' });
  const [resolved] = found.matters as Matter[];
  assert.equal((found.matters as Matter[]).length, 1);
  assert.deepEqual([resolved?.id, resolved?.state], [target, 'dismissed']);
  const reopen = { request_id: id(), matter: target, to: 'open', version: resolved!.version };

  const held = setup.hold();
  const restoring = setup.held.run(you, 'matter_set_state', reopen);
  try {
    assert.equal(await Promise.race([held.reached.then(() => 'ready'), restoring.then(({ answer }) => answer.result)]), 'ready');
    assert.equal((await owner.call('matter_set_state', { matter: target, to: 'open' })).result, 'changed');
    const moved = await owner.call('matter_set_state', { matter: target, to: 'waiting' });
    assert.equal(moved.result, 'changed');
    const updated = await owner.call('matter_edit', { matter: target, version: (moved.matter as Matter).version, due: '2099-01-15' });
    assert.equal(updated.result, 'changed');
  } finally {
    held.release();
  }
  const conflict = (await restoring).answer;
  assert.equal(conflict.result, 'changed_since');
  const waiting = await matter(setup, target);
  assert.equal(waiting.matter.state, 'waiting');
  assert.equal(waiting.matter.due, '2099-01-15');
  assert.deepEqual(conflict.matter, waiting.matter);
  assert.equal(waiting.history.filter((line) => line.what === 'Reopened.').length, 1);
  assert.deepEqual((await setup.door.run(you, 'matter_set_state', reopen)).answer, conflict);

  const reloaded = screen(setup.install);
  assert.equal((await reloaded.call('sign_in', { password })).result, 'signed_in');
  const latest = await reloaded.call('matter_get', { matter: target });
  assert.deepEqual(latest.matter, waiting.matter);
  assert.deepEqual(latest.history, waiting.history);
  const done = await reloaded.call('matter_done', { matter: target, version: waiting.matter.version });
  assert.equal(done.result, 'changed');
  const undo = await reloaded.call('matter_undo_done', { matter: target, done_version: done.done_version });
  assert.equal(undo.result, 'changed');
  assert.equal((undo.matter as Matter).state, 'waiting');

  const closed = await reloaded.call('matter_done', { matter: target, version: (undo.matter as Matter).version });
  assert.equal(closed.result, 'changed');
  const again = await reloaded.call('matter_search', { words: 'Hardware store survey' });
  const [current] = again.matters as Matter[];
  assert.deepEqual([current?.id, current?.state], [target, 'done']);
  const restored = await reloaded.call('matter_set_state', { matter: target, to: 'open', version: current!.version });
  assert.equal(restored.result, 'changed');
  const saved = await owner.call('matter_get', { matter: target });
  assert.deepEqual(saved.matter, restored.matter);
  assert.equal((saved.matter as Matter).state, 'open');
  assert.equal((saved.matter as Matter).due, '2099-01-15');
  const history = (saved.history as HistoryLine[]).map((line) => line.what);
  assert.equal(history.filter((line) => line === 'Reopened.').length, 2);
  assert.ok(history.includes('Undid Done. Marked waiting.'));
});

test('an edit read before another edit landed answers changed_since and writes nothing', async () => {
  const setup = await setUp();
  const target = setup.brief.matters.lumber!;
  const before = await matter(setup, target);

  const held = setup.hold();
  const editing = setup.held.run(you, 'matter_edit', { request_id: id(), matter: target, version: before.matter.version, title: 'A title written over' });
  await held.reached;
  assert.equal((await setup.door.run(you, 'matter_edit', { request_id: id(), matter: target, version: before.matter.version, notes: 'First.' })).answer.result, 'changed');
  held.release();

  assert.equal((await editing).answer.result, 'changed_since');
  const after = await matter(setup, target);
  assert.equal(after.matter.title, before.matter.title);
  assert.equal(after.matter.version, before.matter.version + 1);
  assert.equal(after.history.filter((line) => line.what.startsWith('The title')).length, 0);
});

test('an accept read before the person was removed answers changed_since, and the person stays removed', async () => {
  const setup = await setUp();
  const [link] = setup.brief.personLinks.deposit!;

  const held = setup.hold();
  const accepting = setup.held.run(you, 'link_accept_person', { request_id: id(), link });
  await held.reached;
  assert.equal((await setup.door.run(you, 'link_remove_person', { request_id: id(), link })).answer.result, 'removed');
  held.release();

  assert.equal((await accepting).answer.result, 'changed_since');
  const [row] = await setup.store.rows<Link>('SELECT * FROM links WHERE id = ?', link!);
  assert.equal(row!.state, 'removed');
  assert.equal(row!.accepted_by, null);
});

test('a move read before the same message was moved elsewhere answers changed_since, and the message is in force once', async () => {
  const setup = await setUp();
  const [link] = setup.brief.messages.pickup!;

  const held = setup.hold();
  const moving = setup.held.run(you, 'link_move_message', { request_id: id(), link, to: setup.brief.matters.lumber });
  await held.reached;
  assert.equal((await setup.door.run(you, 'link_move_message', { request_id: id(), link, to: setup.brief.matters.water })).answer.result, 'moved');
  held.release();

  assert.equal((await moving).answer.result, 'changed_since');
  const [old] = await setup.store.rows<Link>('SELECT * FROM links WHERE id = ?', link!);
  const inForce = await setup.store.rows<Link>("SELECT * FROM links WHERE message = ? AND state <> 'removed'", old!.message!);
  assert.deepEqual(inForce.map((row) => row.matter), [setup.brief.matters.water]);
});

test('a removal read before another removal landed answers already_so, and who removed the person and when stay as the first removal left them', async () => {
  const setup = await setUp();
  const [link] = setup.brief.personLinks.inspection!;

  const held = setup.hold();
  const removing = setup.held.run(you, 'link_remove_person', { request_id: id(), link });
  await held.reached;
  // The held removal was dated when its call began. The other is dated later.
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal((await setup.door.run(you, 'link_remove_person', { request_id: id(), link })).answer.result, 'removed');
  const [first] = await setup.store.rows<Link>('SELECT * FROM links WHERE id = ?', link!);
  held.release();

  assert.equal((await removing).answer.result, 'already_so');
  const [after] = await setup.store.rows<Link>('SELECT * FROM links WHERE id = ?', link!);
  assert.equal(after!.state, 'removed');
  assert.deepEqual([after!.removed_by, after!.removed_at], [first!.removed_by, first!.removed_at]);
});

// ---------------------------------------------------------------------------
// Saved views and the person's fields: each change lands only on what its
// work read.

const LAYOUT = JSON.stringify({ columns: [{ key: 'matter' }], sort: [], group: '' });

async function idOf(setup: Setup, table: 'brief_views' | 'brief_fields', name: string): Promise<string> {
  const [row] = await setup.store.rows<{ id: string }>(`SELECT id FROM ${table} WHERE name = ?`, name);
  return row!.id;
}

test('a view made while another took the last place, or its name, answers as things are once that one landed', async () => {
  const setup = await setUp();
  for (let n = 0; n < 19; n += 1) {
    assert.equal((await setup.door.run(you, 'view_save', { request_id: id(), name: `Before ${n}`, layout: LAYOUT })).answer.result, 'saved');
  }
  // Two views made at once when there is room for one: the one held finds no room.
  let held = setup.hold();
  const late = setup.held.run(you, 'view_save', { request_id: id(), name: 'Held back', layout: LAYOUT });
  await held.reached;
  assert.equal((await setup.door.run(you, 'view_save', { request_id: id(), name: 'Landed first', layout: LAYOUT })).answer.result, 'saved');
  held.release();
  assert.equal((await late).answer.result, 'too_many');
  assert.deepEqual(await setup.store.rows('SELECT COUNT(*) AS n FROM brief_views WHERE removed_at IS NULL'), [{ n: 20 }]);

  // Two views of one name at once: the one held finds the name taken.
  for (const name of ['Before 0', 'Before 1']) {
    assert.equal((await setup.door.run(you, 'view_remove', { request_id: id(), view: await idOf(setup, 'brief_views', name), version: 1 })).answer.result, 'removed');
  }
  held = setup.hold();
  const same = setup.held.run(you, 'view_save', { request_id: id(), name: 'One name', layout: LAYOUT });
  await held.reached;
  assert.equal((await setup.door.run(you, 'view_save', { request_id: id(), name: 'ONE NAME', layout: LAYOUT })).answer.result, 'saved');
  held.release();
  assert.equal((await same).answer.result, 'name_taken');
  assert.deepEqual(await setup.store.rows("SELECT COUNT(*) AS n FROM brief_views WHERE lower(name) = 'one name'"), [{ n: 1 }]);
});

test('a view changed or removed while another change to it landed answers changed_since, and nothing is written over', async () => {
  const setup = await setUp();
  const view = (await setup.door.run(you, 'view_save', { request_id: id(), name: 'Mine', layout: LAYOUT })).answer.view as { id: string };
  let held = setup.hold();
  const late = setup.held.run(you, 'view_save', { request_id: id(), view: view.id, version: 1, name: 'Written over', layout: LAYOUT });
  await held.reached;
  assert.equal((await setup.door.run(you, 'view_save', { request_id: id(), view: view.id, version: 1, name: 'Landed first', layout: LAYOUT })).answer.result, 'saved');
  held.release();
  assert.equal((await late).answer.result, 'changed_since');
  held = setup.hold();
  const removing = setup.held.run(you, 'view_remove', { request_id: id(), view: view.id, version: 2 });
  await held.reached;
  assert.equal((await setup.door.run(you, 'view_save', { request_id: id(), view: view.id, version: 2, name: 'Landed again', layout: LAYOUT })).answer.result, 'saved');
  held.release();
  assert.equal((await removing).answer.result, 'changed_since');
  assert.deepEqual(await setup.store.rows('SELECT version, name, removed_at FROM brief_views WHERE id = ?', view.id), [{ version: 3, name: 'Landed again', removed_at: null }]);
});

test('a view that names a field lands only while that field is still there', async () => {
  const setup = await setUp();
  const field = (await setup.door.run(you, 'field_add', { request_id: id(), name: 'Budget', type: 'number' })).answer.field as { id: string };
  const held = setup.hold();
  const naming = setup.held.run(you, 'view_save', { request_id: id(), name: 'By budget', layout: JSON.stringify({ columns: [{ key: `f-${field.id}` }], sort: [], group: '' }) });
  await held.reached;
  // No operation deletes a field: the test takes its row away to see the guard hold.
  assert.equal(await setup.store.land([{ sql: 'DELETE FROM brief_fields WHERE id = ?', values: [field.id] }]), 'landed');
  held.release();
  assert.equal((await naming).answer.result, 'invalid_input');
  assert.deepEqual(await setup.store.rows('SELECT COUNT(*) AS n FROM brief_views'), [{ n: 0 }]);
});

test('a field added, brought back or renamed while another change landed answers as things are once that one landed', async () => {
  const setup = await setUp();
  const add = (name: string) => ({ request_id: id(), name, type: 'text' });
  for (let n = 0; n < 19; n += 1) {
    assert.equal((await setup.door.run(you, 'field_add', add(`Before ${n}`))).answer.result, 'added');
  }
  let held = setup.hold();
  const late = setup.held.run(you, 'field_add', add('Held back'));
  await held.reached;
  assert.equal((await setup.door.run(you, 'field_add', add('Landed first'))).answer.result, 'added');
  held.release();
  assert.equal((await late).answer.result, 'too_many');

  // Brought back while another field took the last place.
  const one = await idOf(setup, 'brief_fields', 'Before 0');
  assert.equal((await setup.door.run(you, 'field_change', { request_id: id(), field: one, version: 1, archived: true })).answer.result, 'changed');
  held = setup.hold();
  const back = setup.held.run(you, 'field_change', { request_id: id(), field: one, version: 2, archived: false });
  await held.reached;
  assert.equal((await setup.door.run(you, 'field_add', add('Took its place'))).answer.result, 'added');
  held.release();
  assert.equal((await back).answer.result, 'too_many');
  assert.deepEqual(await setup.store.rows('SELECT COUNT(*) AS n FROM brief_fields WHERE archived = 0'), [{ n: 20 }]);

  // Renamed on a version another change moved on.
  const two = await idOf(setup, 'brief_fields', 'Before 1');
  held = setup.hold();
  const rename = setup.held.run(you, 'field_change', { request_id: id(), field: two, version: 1, name: 'Written over' });
  await held.reached;
  assert.equal((await setup.door.run(you, 'field_change', { request_id: id(), field: two, version: 1, name: 'Landed first too' })).answer.result, 'changed');
  held.release();
  assert.equal((await rename).answer.result, 'changed_since');

  // Two fields given one name at once.
  for (const name of ['Before 2', 'Before 3']) {
    assert.equal((await setup.door.run(you, 'field_change', { request_id: id(), field: await idOf(setup, 'brief_fields', name), version: 1, archived: true })).answer.result, 'changed');
  }
  held = setup.hold();
  const same = setup.held.run(you, 'field_add', add('One name'));
  await held.reached;
  assert.equal((await setup.door.run(you, 'field_add', add('one NAME'))).answer.result, 'added');
  held.release();
  assert.equal((await same).answer.result, 'name_taken');
});

test('a value set on a matter or a field another change moved on answers as things are then, and nothing is written over', async () => {
  const setup = await setUp();
  const target = setup.brief.matters.water!;
  const field = (await setup.door.run(you, 'field_add', { request_id: id(), name: 'Budget', type: 'number' })).answer.field as { id: string; version: number };
  const at = async () => (await matter(setup, target)).matter.version;

  // The matter changed between the read and the landing.
  let version = await at();
  let held = setup.hold();
  const late = setup.held.run(you, 'matter_field_set', { request_id: id(), matter: target, version, field: field.id, field_version: field.version, value: '10' });
  await held.reached;
  assert.equal((await setup.door.run(you, 'matter_edit', { request_id: id(), matter: target, version, title: 'Edited first' })).answer.result, 'changed');
  held.release();
  assert.equal((await late).answer.result, 'changed_since');
  assert.deepEqual(await setup.store.rows('SELECT value FROM brief_field_values WHERE matter = ?', target), []);

  // The field was removed between the read and the landing.
  version = await at();
  held = setup.hold();
  const removed = setup.held.run(you, 'matter_field_set', { request_id: id(), matter: target, version, field: field.id, field_version: field.version, value: '20' });
  await held.reached;
  assert.equal((await setup.door.run(you, 'field_change', { request_id: id(), field: field.id, version: field.version, archived: true })).answer.result, 'changed');
  held.release();
  // Landed again on the field as it is now, which is not the field shown.
  assert.equal((await removed).answer.result, 'changed_since');
  assert.deepEqual(await setup.store.rows('SELECT value FROM brief_field_values WHERE matter = ?', target), []);
  assert.equal(await at(), version);
});

test('a value already so is already so only while the matter is as read: another value landing first makes the answer the matter as it is now', async () => {
  const setup = await setUp();
  const target = setup.brief.matters.water!;
  const field = (await setup.door.run(you, 'field_add', { request_id: id(), name: 'Budget', type: 'number' })).answer.field as { id: string; version: number };
  const at = async () => (await matter(setup, target)).matter.version;
  let version = await at();
  assert.equal((await setup.door.run(you, 'matter_field_set', { request_id: id(), matter: target, version, field: field.id, field_version: field.version, value: '10' })).answer.result, 'changed');
  version = await at();
  // Asked for what it holds, the answer is held just before it lands while
  // another value lands.
  const held = setup.hold();
  const same = setup.held.run(you, 'matter_field_set', { request_id: id(), matter: target, version, field: field.id, field_version: field.version, value: '10' });
  await held.reached;
  assert.equal((await setup.door.run(you, 'matter_field_set', { request_id: id(), matter: target, version, field: field.id, field_version: field.version, value: '20' })).answer.result, 'changed');
  held.release();
  const answer = (await same).answer as unknown as { result: string; matter: { version: number }; values: Record<string, string> };
  // Not "already so" of a matter that has moved on: the matter and its values as they are now.
  assert.equal(answer.result, 'changed_since');
  assert.equal(answer.matter.version, version + 1);
  assert.deepEqual(answer.values, { [field.id]: '20' });
});
