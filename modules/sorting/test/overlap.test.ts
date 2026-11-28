// Sorting calls that arrive together, the reference level, and the count of
// database queries. The parts are opened here, over a test install's own
// database, so that one call can be held just before it lands while another
// lands, the clock can be moved, and every request the pretend mail provider
// is sent can be counted. On the local runtime, calls sent at once may still
// run one after another, so holding one is the way to make them overlap for
// certain.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { after, test } from 'node:test';
import type { Matter } from '../../../contracts/matter.ts';
import type { Answer, Write } from '../../../contracts/operation.ts';
import type { Receipt } from '../../../contracts/sort-run.ts';
import { SOURCE_LIMITS } from '../../../contracts/source-message.ts';
import type { Reader, SourceMessage } from '../../../contracts/source-message.ts';
import type { Caller } from '../../../contracts/who.ts';
import { openAccess } from '../../access/src/access.ts';
import { PART_TABLES, partsWork } from '../../host/src/parts.ts';
import { REPOSITORY, madeUp, startInstall } from '../../host/test/helpers/local-install.ts';
import type { Database, Install } from '../../host/test/helpers/local-install.ts';
import { openDoor } from '../../operations/src/door.ts';
import type { Door } from '../../operations/src/door.ts';
import { loadGoneMessage, loadMails, wholeDatabase } from '../../sources/test/helpers/pretend-mailbox.ts';
import { LATER, MAILS, WORK, mailOf, pretendReader } from '../../sources/test/helpers/pretend-mails.ts';
import type { PretendMail } from '../../sources/test/helpers/pretend-mails.ts';
import { openStore } from '../../store/src/store.ts';
import type { Store } from '../../store/src/store.ts';
import { BATCH, PEOPLE_ON_MATTER } from '../src/operations.ts';
import { sortingTables } from '../src/sorting.ts';
import { RUN_OPERATIONS, newAgent, recordFor } from './helpers/pretend-agent.ts';
import type { Agent, Handed } from './helpers/pretend-agent.ts';
import { assertOutcomesMatchHistory } from './helpers/sorting-install.ts';

const installs: Install[] = [];

after(async () => {
  await Promise.all(installs.map((install) => install.close()));
});

const you: Caller = { kind: 'you', session: 'ab12' };
const sorter: Caller = { kind: 'agent', id: 'a1b2c3', name: 'sorter', level: 'prepare', on: true };
const second: Caller = { kind: 'agent', id: 'd4e5f6', name: 'second-sorter', level: 'prepare', on: true };
const reader: Caller = { kind: 'agent', id: '0a0b0c', name: 'reader', level: 'read', on: true };

type Setup = {
  database: Database;
  store: Store;
  // A door that lands at once.
  door: Door;
  // A door whose next landing waits until it is released.
  held: Door;
  // A door whose parts' own next landing waits: the landing sorting makes by
  // itself, before an operation's work, to close a run that has gone quiet.
  heldInside: Door;
  hold(): { reached: Promise<void>; release(): void };
  // A door whose parts' next read that holds `text` waits until it is
  // released: a way to let something land between two reads of one call.
  heldRead: Door;
  holdRead(text: string): { reached: Promise<void>; release(): void };
  // Every request the pretend mail provider was sent.
  requests: SourceMessage[];
  // Messages the pretend provider cannot read for now, by Diligent's ID.
  failing: Set<string>;
  // The clock the doors read. A test moves it.
  clock: { now: Date };
  ids: Record<string, string>;
};

async function setUp(mails: readonly PretendMail[]): Promise<Setup> {
  const install = await startInstall();
  installs.push(install);
  const database = await install.database();
  const store = await openStore(database as unknown as D1Database, PART_TABLES);
  const access = openAccess({ store, setupCode: madeUp('setup-code') });
  const requests: SourceMessage[] = [];
  const clock = { now: new Date() };
  const ids = await loadMails(database, mails, clock.now);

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
  // The pretend provider, which a test can make fail for a message.
  const failing = new Set<string>();
  const provider = pretendReader(requests);
  const read: Reader = async (message) => {
    if (failing.has(message.id)) {
      requests.push(message);
      return { result: 'not_reachable' };
    }
    return provider(message);
  };
  let reading: { text: string; arrive(): void; gate: Promise<void> } | undefined;
  const readGated: Store = {
    land: (writes) => store.land(writes),
    landOne: (write) => store.landOne(write),
    async rows(sql, ...values) {
      const mine = reading;
      if (mine !== undefined && sql.includes(mine.text)) {
        reading = undefined;
        mine.arrive();
        await mine.gate;
      }
      return store.rows(sql, ...values);
    },
  };
  const work = partsWork(store, access, read);
  const now = () => clock.now;
  const doors = {
    door: openDoor({ store, work, now }),
    held: openDoor({ store: gated, work, now }),
    heldInside: openDoor({ store, work: partsWork(gated, access, read), now }),
    heldRead: openDoor({ store, work: partsWork(readGated, access, read), now }),
  };
  // The three doors open onto one install, so they keep one run between them.
  const memory = { run: null };
  for (const door of Object.values(doors)) {
    runKept.set(door, memory);
  }
  return {
    database,
    store,
    ...doors,
    hold() {
      let arrive!: () => void;
      let release!: () => void;
      const reached = new Promise<void>((resolve) => (arrive = resolve));
      const gate = new Promise<void>((resolve) => (release = resolve));
      waiting = { arrive, gate };
      return { reached, release };
    },
    holdRead(text: string) {
      let arrive!: () => void;
      let release!: () => void;
      const reached = new Promise<void>((resolve) => (arrive = resolve));
      const gate = new Promise<void>((resolve) => (release = resolve));
      reading = { text, arrive, gate };
      return { reached, release };
    },
    requests,
    failing,
    clock,
    ids,
  };
}

function id(): string {
  return crypto.randomUUID();
}

// The run each door was last told of. A call that acts on a run names that
// one, as an agent names the run `sort_start` gave it, unless the test names
// another.
const runKept = new WeakMap<Door, { run: string | null }>();

async function run(door: Door, caller: Caller, operation: string, input: Record<string, unknown> = {}): Promise<Answer> {
  const takesId = !['sort_status', 'sort_next', 'sort_receipt', 'held_list', 'settings_get', 'matter_get'].includes(operation);
  const memory = runKept.get(door);
  const named = RUN_OPERATIONS.includes(operation) && input.run === undefined ? { run: memory?.run ?? 'norunyet', ...input } : input;
  const answer = (await door.run(caller, operation, takesId ? { request_id: id(), ...named } : named)).answer;
  const told = (answer.run as { id?: unknown } | null | undefined)?.id;
  if (memory !== undefined && (operation === 'sort_start' || operation === 'sort_status') && typeof told === 'string') {
    memory.run = told;
  }
  return answer;
}

// Starts a run for `caller` and has it handed the first batch.
async function begin(setup: Setup, caller: Caller = sorter): Promise<Handed[]> {
  assert.equal((await run(setup.door, caller, 'sort_start')).result, 'started');
  const next = await run(setup.door, caller, 'sort_next');
  assert.equal(next.result, 'messages');
  return next.messages as Handed[];
}

function inputFor(agent: Agent, handed: Handed): Record<string, unknown> {
  return recordFor(agent, mailOf(handed)!, handed.id);
}

async function rows<Row>(setup: Setup, sql: string, ...values: unknown[]): Promise<Row[]> {
  return (await setup.database.prepare(sql).bind(...values).all<Row>()).results;
}

const mail = (label: string) => MAILS.find((one) => one.label === label)!;

test('two records for the same message: one is recorded, the other is told the message already has its outcome, and one matter is made', async () => {
  const setup = await setUp([mail('invoice')]);
  const [handed] = await begin(setup);
  const agent = newAgent();

  const held = setup.hold();
  const first = run(setup.held, sorter, 'sort_record', inputFor(agent, handed!));
  await held.reached;
  const landed = await run(setup.door, sorter, 'sort_record', inputFor(agent, handed!));
  assert.equal(landed.result, 'recorded');
  held.release();

  // The record that was held is made again on things as they are now.
  assert.equal((await first).result, 'not_in_run');
  assert.equal((await rows(setup, 'SELECT id FROM brief_matters')).length, 1);
  assert.equal((await rows(setup, "SELECT id FROM links WHERE kind = 'message'")).length, 1);
  assert.equal((await rows(setup, 'SELECT id FROM sorting_history')).length, 1);
  const [message] = await rows<SourceMessage>(setup, 'SELECT * FROM sources_messages');
  assert.equal(message!.outcome, 'linked');
  await assertOutcomesMatchHistory(setup.database);

  // Sent truly together, with different request IDs: still one of each.
  const both = await setUp([mail('invoice')]);
  const [again] = await begin(both);
  const answers = await Promise.all([run(both.door, sorter, 'sort_record', inputFor(agent, again!)), run(both.door, sorter, 'sort_record', inputFor(agent, again!))]);
  assert.deepEqual(answers.map((answer) => answer.result).sort(), ['not_in_run', 'recorded']);
  assert.equal((await rows(both, 'SELECT id FROM brief_matters')).length, 1);
  await assertOutcomesMatchHistory(both.database);

  // Two records that make no link, so no index of links stands behind them:
  // one says no action and is held just before it lands, the other holds the
  // message. The first is made again and changes nothing. A linked record has
  // a third thing in its way, the index that keeps a message in force once.
  const plain = await setUp([mail('survey')]);
  const [survey] = await begin(plain);
  const waiting = plain.hold();
  const noAction = run(plain.held, sorter, 'sort_record', { message: survey!.id, outcome: 'no_action' });
  await waiting.reached;
  assert.equal((await run(plain.door, sorter, 'sort_record', { message: survey!.id, outcome: 'held', reason: 'Not sure.' })).result, 'recorded');
  waiting.release();
  assert.equal((await noAction).result, 'not_in_run');
  assert.deepEqual(await rows(plain, 'SELECT outcome, reason FROM sources_messages'), [{ outcome: 'held', reason: 'Not sure.' }]);
  assert.deepEqual(await rows(plain, 'SELECT what FROM sorting_history'), [{ what: 'held' }]);
  assert.deepEqual(await rows(plain, 'SELECT outcome FROM sorting_offers'), [{ outcome: 'held' }]);
  await assertOutcomesMatchHistory(plain.database);
});

test('a record racing a stop: whichever lands first, nothing is lost and every answer is true', async () => {
  // The stop lands first: the record finds no open run, and nothing of it lands.
  const stopped = await setUp([mail('invoice'), mail('deposit')]);
  const [first] = await begin(stopped);
  const agent = newAgent();
  let held = stopped.hold();
  const recording = run(stopped.held, sorter, 'sort_record', inputFor(agent, first!));
  await held.reached;
  const stop = await run(stopped.door, you, 'sort_stop');
  assert.equal(stop.result, 'receipt');
  held.release();
  assert.equal((await recording).result, 'run_ended');
  const receipt = stop.receipt as Receipt;
  assert.deepEqual(receipt.accounts, [{ account: WORK, offered: 2, no_action: 0, linked: 0, held: 0, gone: 0, left_waiting: 2, not_offered: 0 }]);
  assert.equal((await rows(stopped, 'SELECT id FROM brief_matters')).length, 0);
  assert.equal((await rows<SourceMessage>(stopped, 'SELECT * FROM sources_messages')).every((message) => message.outcome === null), true);
  // The receipt that was given is the one that is kept.
  assert.deepEqual((await run(stopped.door, reader, 'sort_receipt', { run: receipt.run.id })).receipt, receipt);

  // The record lands first: the stop's receipt counts it.
  const recorded = await setUp([mail('invoice'), mail('deposit')]);
  const [one] = await begin(recorded);
  held = recorded.hold();
  const stopping = run(recorded.held, sorter, 'sort_stop');
  await held.reached;
  assert.equal((await run(recorded.door, sorter, 'sort_record', inputFor(agent, one!))).result, 'recorded');
  held.release();
  const after = await stopping;
  assert.equal(after.result, 'receipt');
  assert.deepEqual((after.receipt as Receipt).accounts, [{ account: WORK, offered: 2, no_action: 0, linked: 1, held: 0, gone: 0, left_waiting: 1, not_offered: 0 }]);
  assert.deepEqual((await run(recorded.door, reader, 'sort_receipt', { run: (after.receipt as Receipt).run.id })).receipt, after.receipt);
  await assertOutcomesMatchHistory(recorded.database);
  await assertOutcomesMatchHistory(stopped.database);
});

test('an end read before the run was handed more, or before a message was noticed, is made again and counts both', async () => {
  // The run is started and has been handed nothing. Its end is read and held,
  // and then it is handed its two messages. The end is made again on the run
  // as it is: the receipt counts what it was handed.
  const handing = await setUp([mail('invoice'), mail('deposit')]);
  assert.equal((await run(handing.door, sorter, 'sort_start')).result, 'started');
  let held = handing.hold();
  let ending = run(handing.held, sorter, 'sort_finish');
  await held.reached;
  assert.equal((await run(handing.door, sorter, 'sort_next')).result, 'messages');
  held.release();
  let receipt = (await ending).receipt as Receipt;
  assert.deepEqual(receipt.accounts, [{ account: WORK, offered: 2, no_action: 0, linked: 0, held: 0, gone: 0, left_waiting: 2, not_offered: 0 }]);
  assert.deepEqual((await run(handing.door, reader, 'sort_receipt', { run: receipt.run.id })).receipt, receipt);

  // Everything is sorted and the end is read as complete, and held. A message
  // is noticed. The end is made again: the receipt is not complete, and "last
  // complete sort" does not move for that account.
  const noticing = await setUp([mail('survey')]);
  const [only] = await begin(noticing);
  assert.equal((await run(noticing.door, sorter, 'sort_record', inputFor(newAgent(), only!))).result, 'recorded');
  held = noticing.hold();
  ending = run(noticing.held, sorter, 'sort_finish');
  await held.reached;
  await loadMails(noticing.database, [mail('energy')], noticing.clock.now);
  held.release();
  receipt = (await ending).receipt as Receipt;
  assert.equal(receipt.complete, false);
  assert.deepEqual(receipt.accounts, [{ account: 'home', offered: 1, no_action: 1, linked: 0, held: 0, gone: 0, left_waiting: 0, not_offered: 1 }]);
  const fresh = await rows<{ account: string; complete_at: string | null; attempt_complete: number }>(noticing, 'SELECT account, complete_at, attempt_complete FROM sorting_freshness');
  assert.deepEqual(fresh, [{ account: 'home', complete_at: null, attempt_complete: 0 }]);
  await assertOutcomesMatchHistory(handing.database);
  await assertOutcomesMatchHistory(noticing.database);
});

test("a record racing the person's edit of the same matter: the person's field is kept, and neither change is lost", async () => {
  const setup = await setUp([mail('invoice'), mail('reminder')]);
  const [invoice, reminder] = await begin(setup);
  const agent = newAgent();
  const made = await run(setup.door, sorter, 'sort_record', inputFor(agent, invoice!));
  const matter = (made.matter as Matter).id;
  agent.matters.set('stone', matter);

  // The agent's record, with a new title, is read and held. The person's edit
  // of the title lands. The record is then made again on the matter as it is.
  const held = setup.hold();
  const recording = run(setup.held, sorter, 'sort_record', { ...inputFor(agent, reminder!), title: 'A title an agent wanted', summary: 'A summary an agent wrote.' });
  await held.reached;
  assert.equal((await run(setup.door, you, 'matter_edit', { matter, version: 1, title: 'The title the person set' })).result, 'changed');
  held.release();

  const answer = await recording;
  assert.equal(answer.result, 'owner_field');
  assert.deepEqual(answer.left, ['title']);
  const now = (await run(setup.door, you, 'matter_get', { matter })).matter as Matter;
  assert.deepEqual([now.title, now.summary, now.version], ['The title the person set', 'A summary an agent wrote.', 3]);
  assert.equal((await rows(setup, "SELECT id FROM links WHERE kind = 'message' AND matter = ?", matter)).length, 2);

  // The other way round: the person's edit is read on a version the record
  // then moves on. The person is told, and nothing of theirs is written over it.
  const other = await setUp([mail('invoice'), mail('reminder')]);
  const [a, b] = await begin(other);
  const firstMade = await run(other.door, sorter, 'sort_record', inputFor(newAgent(), a!));
  const target = (firstMade.matter as Matter).id;
  const waiting = other.hold();
  const editing = run(other.held, you, 'matter_edit', { matter: target, version: 1, title: 'Edited on the old version' });
  await waiting.reached;
  assert.equal((await run(other.door, sorter, 'sort_record', { message: b!.id, outcome: 'linked', matter: target, quote: 'A reminder.', sender: 'Brannock Stone accounts', summary: 'Changed by the sort.' })).result, 'recorded');
  waiting.release();
  assert.equal((await editing).result, 'changed_since');
  const kept = (await run(other.door, you, 'matter_get', { matter: target })).matter as Matter;
  assert.deepEqual([kept.title, kept.summary], ['Brannock Stone invoice 318', 'Changed by the sort.']);
  await assertOutcomesMatchHistory(setup.database);
});

test('two agents starting at once: one run is opened, and the other agent is told a run is open', async () => {
  const setup = await setUp([mail('invoice')]);
  const held = setup.hold();
  const first = run(setup.held, sorter, 'sort_start');
  await held.reached;
  const landed = await run(setup.door, second, 'sort_start');
  assert.equal(landed.result, 'started');
  held.release();
  const answer = await first;
  assert.equal(answer.result, 'run_open_elsewhere');
  assert.deepEqual(await rows(setup, 'SELECT owner FROM sorting_runs'), [{ owner: 'agent:d4e5f6' }]);

  // Sent truly together.
  const both = await setUp([mail('invoice')]);
  const answers = await Promise.all([run(both.door, sorter, 'sort_start'), run(both.door, second, 'sort_start')]);
  assert.deepEqual(answers.map((one) => one.result).sort(), ['run_open_elsewhere', 'started']);
  assert.equal((await rows(both, 'SELECT id FROM sorting_runs')).length, 1);
  // The same agent twice: its one run is opened and picked up.
  const same = await setUp([mail('invoice')]);
  const twice = await Promise.all([run(same.door, sorter, 'sort_start'), run(same.door, sorter, 'sort_start')]);
  assert.deepEqual(twice.map((one) => one.result).sort(), ['resumed', 'started']);
  assert.equal((await rows(same, 'SELECT id FROM sorting_runs')).length, 1);
  for (const one of [setup, both, same]) {
    await assertOutcomesMatchHistory(one.database);
  }
});

test('two callers that find a run past its time close it once: the one that lost finds it closed', async () => {
  const setup = await setUp([mail('invoice'), mail('survey')]);
  await begin(setup);
  const started = setup.clock.now;
  setup.clock.now = new Date(started.getTime() + 31 * 60_000);
  const activity = await rows(setup, 'SELECT * FROM activity');

  // One Read agent's status is held just as it is about to close the run. The
  // other's closes it. The first then finds it closed, and both say the same.
  const held = setup.hold();
  const first = run(setup.heldInside, reader, 'sort_status');
  await held.reached;
  const landed = await run(setup.door, reader, 'sort_status');
  held.release();
  assert.deepEqual(await first, landed);
  assert.equal(landed.run, null);

  const runs = await rows<{ ended: string; ended_by: string; ended_at: string; receipt: string }>(setup, 'SELECT ended, ended_by, ended_at, receipt FROM sorting_runs');
  assert.equal(runs.length, 1);
  assert.deepEqual([runs[0]!.ended, runs[0]!.ended_by], ['timed_out', 'diligent']);
  // It ended as of the moment its 30 minutes ran out, not when it was noticed.
  const lastUsed = (JSON.parse(runs[0]!.receipt) as Receipt).run.active_at;
  assert.equal(runs[0]!.ended_at, new Date(new Date(lastUsed).getTime() + 30 * 60_000).toISOString());
  // Diligent's bookkeeping leaves no activity line and no kept answer.
  assert.deepEqual(await rows(setup, 'SELECT * FROM activity'), activity);
  assert.equal((await rows<{ kept: number }>(setup, "SELECT COUNT(*) AS kept FROM operations_requests WHERE answer LIKE '%status%'"))[0]!.kept, 0);

  // Up to its time a run is open, and using it keeps it open.
  const used = await setUp([mail('invoice')]);
  await begin(used);
  used.clock.now = new Date(used.clock.now.getTime() + 29 * 60_000);
  assert.equal((await run(used.door, sorter, 'sort_next')).result, 'messages');
  used.clock.now = new Date(used.clock.now.getTime() + 29 * 60_000);
  assert.equal((await run(used.door, reader, 'sort_status')).run !== null, true);
  used.clock.now = new Date(used.clock.now.getTime() + 30 * 60_000);
  assert.equal((await run(used.door, sorter, 'sort_next')).result, 'run_ended');
  // After a time-out another agent may start.
  assert.equal((await run(used.door, second, 'sort_start')).result, 'started');
  await assertOutcomesMatchHistory(setup.database);
  await assertOutcomesMatchHistory(used.database);
});

// Sorts everything through a door, as the agent `caller`.
async function sortThroughDoor(setup: Setup, caller: Caller): Promise<Receipt> {
  const agent = newAgent();
  assert.equal((await run(setup.door, caller, 'sort_start')).result, 'started');
  for (let batch = 0; batch < 20; batch += 1) {
    const next = await run(setup.door, caller, 'sort_next');
    if (next.result === 'none_left') {
      return (await run(setup.door, caller, 'sort_finish')).receipt as Receipt;
    }
    for (const handed of next.messages as Handed[]) {
      const answer = await run(setup.door, caller, 'sort_record', inputFor(agent, handed));
      assert.equal(answer.result, 'recorded');
      if (answer.matter !== undefined) {
        agent.matters.set((mailOf(handed)!.sort as { matter: string }).matter, (answer.matter as Matter).id);
      }
    }
  }
  throw new Error('The sort did not come to an end.');
}

test('at the reference level a full sort makes no request to the pretend mail provider from anything an agent started', async () => {
  const setup = await setUp(MAILS);
  assert.equal((await run(setup.door, you, 'settings_set', { handover_level: 'reference' })).result, 'changed');
  const receipt = await sortThroughDoor(setup, sorter);
  assert.equal(receipt.complete, true);
  assert.equal(receipt.accounts.reduce((sum, counts) => sum + counts.offered, 0), MAILS.length);
  // Nothing the agent called reached the provider, the reads included.
  for (const operation of ['sort_status', 'held_list', 'settings_get']) {
    await run(setup.door, sorter, operation);
  }
  assert.deepEqual(setup.requests, []);
  await assertOutcomesMatchHistory(setup.database);

  // The same sort at full does reach it: once for each message handed over.
  const full = await setUp(MAILS);
  await sortThroughDoor(full, sorter);
  assert.equal(full.requests.length > 0, true);
  assert.deepEqual([...new Set(full.requests.map((message) => message.id))].sort(), Object.values(full.ids).sort());
});

// A database that counts what it is sent, two ways. `statements` counts a
// batch once for each statement in it, which is the stricter way. `queries`
// counts a batch once, which is how the hosting plan counts a landing.
function counting(database: Database): { database: D1Database; statements(): number; queries(): number; reset(): void } {
  let sent = 0;
  let asked = 0;
  type Statement = { bind(...values: unknown[]): Statement; all(): Promise<unknown>; run(): Promise<unknown>; first(): Promise<unknown>; inner: unknown };
  const real = database as unknown as { prepare(sql: string): Statement; batch(statements: unknown[]): Promise<unknown> };
  const wrap = (inner: Statement): Statement => ({
    inner,
    bind: (...values) => wrap(inner.bind(...values)),
    all: () => ((sent += 1), (asked += 1), inner.all()),
    run: () => ((sent += 1), (asked += 1), inner.run()),
    first: () => ((sent += 1), (asked += 1), inner.first()),
  });
  const wrapped = {
    prepare: (sql: string) => wrap(real.prepare(sql)),
    batch: (statements: Statement[]) => ((sent += statements.length), (asked += 1), real.batch(statements.map((statement) => statement.inner))),
  };
  return {
    database: wrapped as unknown as D1Database,
    statements: () => sent,
    queries: () => asked,
    reset: () => {
      sent = 0;
      asked = 0;
    },
  };
}

test('one sort batch of 10, and every call of the sort that follows it, stays under 50 database queries', async () => {
  // Ten mails the pretend provider can read: a whole batch.
  const mails = [...MAILS, LATER.landed, LATER.settled];
  assert.equal(mails.length, BATCH);
  const install = await startInstall();
  installs.push(install);
  const database = await install.database();
  const plain = await openStore(database as unknown as D1Database, PART_TABLES);
  const setupCode = madeUp('setup-code');
  const setUpDoor = openDoor({ store: plain, work: partsWork(plain, openAccess({ store: plain, setupCode }), pretendReader()) });
  const made = (await setUpDoor.run(you, 'agent_create', { request_id: id(), name: 'sorter', level: 'prepare' })).answer;
  await loadMails(database, mails);

  // One request, counted whole, as the host makes it: the tables are checked,
  // the caller is identified from its token, and the door runs the call.
  const counter = counting(database);
  const requests: SourceMessage[] = [];
  const counts: Record<string, number> = {};
  async function request(operation: string, input: Record<string, unknown> = {}): Promise<Answer> {
    counter.reset();
    const store = await openStore(counter.database, PART_TABLES);
    const access = openAccess({ store, setupCode });
    const door = openDoor({ store, work: partsWork(store, access, pretendReader(requests)) });
    const { caller, seen } = await access.identify({ session: null, token: String(made.token) });
    const ran = await door.run(caller, operation, input, seen);
    counts[operation] = Math.max(counts[operation] ?? 0, counter.statements());
    return ran.answer;
  }

  const agent = newAgent();
  assert.equal((await request('sort_status')).result, 'status');
  const started = await request('sort_start', { request_id: id() });
  assert.equal(started.result, 'started');
  const run = (started.run as { id: string }).id;
  const next = await request('sort_next', { run });
  const handed = next.messages as Handed[];
  assert.equal(handed.length, BATCH);
  // At the full level one batch is ten reads of the provider, and no more.
  assert.equal(requests.length, BATCH);
  for (const message of handed) {
    const answer = await request('sort_record', { request_id: id(), run, ...inputFor(agent, message) });
    assert.equal(answer.result, 'recorded');
    if (answer.matter !== undefined) {
      agent.matters.set((mailOf(message)!.sort as { matter: string }).matter, (answer.matter as Matter).id);
    }
  }
  assert.equal((await request('sort_next', { run })).result, 'none_left');
  assert.equal((await request('held_list')).result, 'listed');
  assert.equal(((await request('sort_finish', { request_id: id(), run })).receipt as Receipt).complete, true);

  for (const [operation, sent] of Object.entries(counts)) {
    assert.ok(sent < 50, `${operation} sent ${sent} statements`);
  }
  // The whole of one batch, counted together: the hand-over and its ten records.
  assert.ok(counts.sort_next! < 50 && counts.sort_record! < 50);
  // Well inside the limit, so there is room for what later pieces add.
  assert.ok(Math.max(...Object.values(counts)) <= 30, JSON.stringify(counts));
  await assertOutcomesMatchHistory(database);
});

test("a message's outcome and the line of its history are written in one place only", async () => {
  // Read with plain line ends, whatever a checkout gave the file.
  const source = (await readFile(path.join(REPOSITORY, 'modules', 'sorting', 'src', 'sorting.ts'), 'utf8')).replaceAll('\r\n', '\n');
  const body = source.slice(source.indexOf('export const sortingTables'));
  // Each write sources offers for an outcome is called once, inside the one
  // function that also writes the history line.
  for (const [write, inside] of [['outcomeWrites', 'function recordedWrites'], ['goneWrites', 'function goneRecordedWrites'], ['releaseWrites', 'function releasedWrites']] as const) {
    const calls = Array.from(body.matchAll(new RegExp(`\\b${write}\\(`, 'g')));
    assert.equal(calls.length, 1, `${write} is called once`);
    const start = body.indexOf(inside);
    const end = body.indexOf('\n}\n', start);
    assert.ok(start >= 0 && calls[0]!.index > start && calls[0]!.index < end, `${write} is called inside ${inside}`);
    assert.ok(/historyWrite\(|INSERT INTO sorting_history/.test(body.slice(start, end)), `${inside} writes the history line`);
  }
  // The history's table step holds the reason's limit written out, the same
  // as the limit in contracts.
  assert.ok(sortingTables.steps.join(' ').includes(`reason TEXT CHECK (reason IS NULL OR length(reason) BETWEEN 1 AND ${SOURCE_LIMITS.reason})`));
  assert.equal(source.slice(source.indexOf('steps: ['), source.indexOf('\n  ],', source.indexOf('steps: ['))).includes('${'), false);
  // No other part's code writes a source message's outcome.
  for (const file of ['modules/brief/src/brief.ts', 'modules/links/src/links.ts', 'modules/people/src/people.ts', 'modules/store/src/settings.ts', 'modules/host/src/worker.ts']) {
    const other = await readFile(path.join(REPOSITORY, file), 'utf8');
    assert.equal(/sources_messages|sorting_history|outcomeWrites|goneWrites|releaseWrites/.test(other), false, file);
  }
});

// ---------------------------------------------------------------------------
// A call acts on the run it names, run times and counts tell one story, and
// a hand-over rests on what it read.

function minutes(setup: Setup, count: number): void {
  setup.clock.now = new Date(setup.clock.now.getTime() + count * 60_000);
}

type RunRow = { id: string; owner: string; active_at: string; ended: string | null; ended_by: string | null; ended_at: string | null; unread: string };

async function runs(setup: Setup): Promise<RunRow[]> {
  return rows<RunRow>(setup, 'SELECT id, owner, active_at, ended, ended_by, ended_at, unread FROM sorting_runs ORDER BY started_at, rowid');
}

test('a call acts on the run it names and no other: a finish, a stop, a record or a hand-over that lost its run does nothing to the run that opened after it', async () => {
  // A finish of run A is read and held. The person stops A, and the same
  // agent opens run B. The finish is then made again: it names A, which has
  // ended, so it ends nothing.
  const finished = await setUp([mail('invoice'), mail('deposit')]);
  await begin(finished);
  const a = (await runs(finished))[0]!.id;
  let held = finished.hold();
  const finishing = run(finished.held, sorter, 'sort_finish', { run: a });
  await held.reached;
  assert.equal((await run(finished.door, you, 'sort_stop', { run: a })).result, 'receipt');
  const b = ((await run(finished.door, sorter, 'sort_start')).run as { id: string }).id;
  assert.notEqual(b, a);
  held.release();
  assert.equal((await finishing).result, 'run_ended');
  assert.deepEqual((await runs(finished)).map((one) => [one.id, one.ended, one.ended_by]), [[a, 'stopped', 'you'], [b, null, null]]);

  // The same for a stop by the person that lost to the agent's own finish.
  const stopped = await setUp([mail('invoice'), mail('deposit')]);
  await begin(stopped);
  const first = (await runs(stopped))[0]!.id;
  held = stopped.hold();
  const stopping = run(stopped.held, you, 'sort_stop', { run: first });
  await held.reached;
  assert.equal((await run(stopped.door, sorter, 'sort_finish', { run: first })).result, 'receipt');
  const next = ((await run(stopped.door, sorter, 'sort_start')).run as { id: string }).id;
  held.release();
  assert.equal((await stopping).result, 'run_ended');
  assert.deepEqual((await runs(stopped)).map((one) => [one.id, one.ended]), [[first, 'finished'], [next, null]]);
  // A stop that names a run that never was stops nothing either.
  assert.equal((await run(stopped.door, you, 'sort_stop', { run: 'abcdef0123456789' })).result, 'run_ended');
  assert.equal((await runs(stopped))[1]!.ended, null);

  // A record made for run A, held while A is stopped and B is opened and
  // handed the same message, records nothing in B. Nor does A's hand-over.
  const recorded = await setUp([mail('invoice')]);
  const [handed] = await begin(recorded);
  const old = (await runs(recorded))[0]!.id;
  held = recorded.hold();
  const recording = run(recorded.held, sorter, 'sort_record', { ...inputFor(newAgent(), handed!), run: old });
  await held.reached;
  assert.equal((await run(recorded.door, you, 'sort_stop', { run: old })).result, 'receipt');
  const later = ((await run(recorded.door, sorter, 'sort_start')).run as { id: string }).id;
  assert.deepEqual(((await run(recorded.door, sorter, 'sort_next', { run: later })).messages as Handed[]).map((one) => one.id), [handed!.id]);
  held.release();
  assert.equal((await recording).result, 'run_ended');
  assert.equal((await run(recorded.door, sorter, 'sort_next', { run: old })).result, 'run_ended');
  assert.deepEqual(await rows(recorded, 'SELECT outcome FROM sources_messages'), [{ outcome: null }]);
  assert.deepEqual(await rows(recorded, 'SELECT run, outcome FROM sorting_offers ORDER BY offered_at, rowid'), [{ run: old, outcome: null }, { run: later, outcome: null }]);
  assert.equal((await rows(recorded, 'SELECT id FROM brief_matters')).length, 0);
  // Named rightly, the same record lands in the run that is open.
  assert.equal((await run(recorded.door, sorter, 'sort_record', { ...inputFor(newAgent(), handed!), run: later })).result, 'recorded');
  for (const one of [finished, stopped, recorded]) {
    await assertOutcomesMatchHistory(one.database);
  }
});

test('a later landing never moves a run backward in time, and a run ends no earlier than the activity its receipt counts', async () => {
  const setup = await setUp([mail('invoice'), mail('deposit'), mail('reminder')]);
  const start = setup.clock.now.getTime();
  const at = (minute: number) => new Date(start + minute * 60_000).toISOString();
  const handed = await begin(setup);
  const agent = newAgent();

  // A record that began at minute 1 is held. At minute 20 the run is used
  // again. Then the record lands, dated minute 1.
  minutes(setup, 1);
  let held = setup.hold();
  const early = run(setup.held, sorter, 'sort_record', inputFor(agent, handed[0]!));
  await held.reached;
  minutes(setup, 19);
  assert.equal((await run(setup.door, sorter, 'sort_next')).result, 'messages');
  held.release();
  assert.equal((await early).result, 'recorded');
  // The run was last used at minute 20, and still says so.
  assert.equal((await runs(setup))[0]!.active_at, at(20));
  // So at minute 45 it is open, and at minute 51 it has timed out, as of minute 50.
  minutes(setup, 25);
  assert.notEqual((await run(setup.door, reader, 'sort_status')).run, null);

  // A finish that began at minute 45 is held. At minute 48 a record lands.
  // The finish is made again: its receipt counts that record, so the run ends
  // at minute 48, not at minute 45.
  held = setup.hold();
  const finishing = run(setup.held, sorter, 'sort_finish');
  await held.reached;
  minutes(setup, 3);
  assert.equal((await run(setup.door, sorter, 'sort_record', { message: handed[1]!.id, outcome: 'no_action' })).result, 'recorded');
  held.release();
  const receipt = (await finishing).receipt as Receipt;
  assert.deepEqual([receipt.run.active_at, receipt.run.ended_at], [at(48), at(48)]);
  assert.deepEqual(receipt.accounts, [{ account: WORK, offered: 3, no_action: 1, linked: 1, held: 0, gone: 0, left_waiting: 1, not_offered: 0 }]);
  const outcomes = await rows<{ outcome_at: string }>(setup, 'SELECT outcome_at FROM sources_messages WHERE outcome IS NOT NULL');
  assert.equal(outcomes.length, 2);
  for (const { outcome_at } of outcomes) {
    assert.ok(outcome_at <= receipt.run.ended_at!, `${outcome_at} is no later than the end`);
  }
  await assertOutcomesMatchHistory(setup.database);

  // The time-out itself: used at minute 20 and never again, a run is open at
  // minute 49 and closed at minute 51, as of minute 50.
  const quiet = await setUp([mail('invoice')]);
  const began = quiet.clock.now.getTime();
  await begin(quiet);
  // A hand-over that began at minute 1 is held. At minute 20 the run is
  // picked up. Then the hand-over lands, dated minute 1, and the run still
  // says it was last used at minute 20.
  minutes(quiet, 1);
  const holding = quiet.hold();
  const handing = run(quiet.held, sorter, 'sort_next');
  await holding.reached;
  minutes(quiet, 19);
  assert.equal((await run(quiet.door, sorter, 'sort_start')).result, 'resumed');
  holding.release();
  assert.equal((await handing).result, 'messages');
  assert.equal((await runs(quiet))[0]!.active_at, new Date(began + 20 * 60_000).toISOString());
  minutes(quiet, 29);
  assert.notEqual((await run(quiet.door, reader, 'sort_status')).run, null);
  minutes(quiet, 2);
  assert.equal((await run(quiet.door, reader, 'sort_status')).run, null);
  assert.equal((await runs(quiet))[0]!.ended_at, new Date(began + 50 * 60_000).toISOString());
});

test('mail that arrived after a run ended is not in that run\'s receipt, and mail that arrived before it is', async () => {
  const setup = await setUp([mail('invoice')]);
  const start = setup.clock.now.getTime();
  await begin(setup);
  const id = (await runs(setup))[0]!.id;
  // Minute 10: mail arrives for the home account. The run is never handed it.
  minutes(setup, 10);
  await loadMails(setup.database, [mail('survey')], setup.clock.now);
  // Minute 35: the run's 30 minutes ran out five minutes ago, and nothing has
  // looked since. More mail arrives, for both accounts.
  minutes(setup, 25);
  await loadMails(setup.database, [mail('energy'), mail('deposit')], setup.clock.now);
  const status = await run(setup.door, reader, 'sort_status');
  assert.equal(status.run, null);
  // The present counts hold everything that waits now.
  assert.deepEqual((status.accounts as { account: string; waiting: number }[]).map((account) => [account.account, account.waiting]), [['home', 2], [WORK, 2]]);

  // The receipt is as of minute 30. It counts the mail of minute 10 as never
  // offered, and none of the mail of minute 35.
  const receipt = (await run(setup.door, reader, 'sort_receipt', { run: id })).receipt as Receipt;
  assert.deepEqual([receipt.run.ended, receipt.run.ended_at, receipt.complete], ['timed_out', new Date(start + 30 * 60_000).toISOString(), false]);
  assert.deepEqual(receipt.accounts, [
    { account: 'home', offered: 0, no_action: 0, linked: 0, held: 0, gone: 0, left_waiting: 0, not_offered: 1 },
    { account: WORK, offered: 1, no_action: 0, linked: 0, held: 0, gone: 0, left_waiting: 1, not_offered: 0 },
  ]);

  // An account whose only mail came after the end had nothing waiting as of
  // the end: "last complete sort" moves for it, to the end, and no later.
  const late = await setUp([mail('invoice')]);
  const began = late.clock.now.getTime();
  const [handed] = await begin(late);
  assert.equal((await run(late.door, sorter, 'sort_record', inputFor(newAgent(), handed!))).result, 'recorded');
  minutes(late, 35);
  await loadMails(late.database, [mail('deposit')], late.clock.now);
  const after = await run(late.door, reader, 'sort_status');
  const work = (after.accounts as { account: string; waiting: number; last_complete_sort: { at: string } | null }[])[0]!;
  assert.deepEqual([work.waiting, work.last_complete_sort?.at], [1, new Date(began + 30 * 60_000).toISOString()]);
  await assertOutcomesMatchHistory(setup.database);
});

test('an end whose two counts were read either side of a record is made again, and never gives a count below zero', async () => {
  const setup = await setUp([mail('invoice'), mail('deposit')]);
  const [one] = await begin(setup);
  // The finish has read what the run was handed. Its read of what still
  // waits is held, and a record lands in between.
  const reading = setup.holdRead('FROM sources_messages GROUP BY account');
  const finishing = run(setup.heldRead, sorter, 'sort_finish');
  await reading.reached;
  assert.equal((await run(setup.door, sorter, 'sort_record', inputFor(newAgent(), one!))).result, 'recorded');
  reading.release();
  const done = await finishing;
  assert.equal(done.result, 'receipt');
  assert.deepEqual((done.receipt as Receipt).accounts, [{ account: WORK, offered: 2, no_action: 0, linked: 1, held: 0, gone: 0, left_waiting: 1, not_offered: 0 }]);
  await assertOutcomesMatchHistory(setup.database);
});

test('a hand-over read before its message was recorded is made again: a message that has its outcome is never handed over, and never noted as unread', async () => {
  // Handed over once, a message is being read for a second hand-over when its
  // record lands.
  const handedOver = await setUp([mail('invoice'), mail('deposit')]);
  const [invoice, deposit] = await begin(handedOver);
  let held = handedOver.hold();
  const handing = run(handedOver.held, sorter, 'sort_next');
  await held.reached;
  assert.equal((await run(handedOver.door, sorter, 'sort_record', inputFor(newAgent(), invoice!))).result, 'recorded');
  held.release();
  const again = await handing;
  assert.equal(again.result, 'messages');
  assert.deepEqual((again.messages as Handed[]).map((one) => one.id), [deposit!.id]);

  // The same, when the second read of the message fails: it is not noted as
  // unread, and its account is not closed to the run.
  const unread = await setUp([mail('invoice'), mail('survey')]);
  const first = await begin(unread);
  const work = first.find((one) => one.account === WORK)!;
  const home = first.find((one) => one.account !== WORK)!;
  unread.failing.add(work.id);
  held = unread.hold();
  const reading = run(unread.held, sorter, 'sort_next');
  await held.reached;
  assert.equal((await run(unread.door, sorter, 'sort_record', inputFor(newAgent(), work))).result, 'recorded');
  held.release();
  const second = await reading;
  assert.deepEqual([(second.messages as Handed[]).map((one) => one.id), second.left, second.gone], [[home.id], [], []]);
  assert.deepEqual(await rows(unread, 'SELECT outcome, unread FROM sorting_offers WHERE message = ?', work.id), [{ outcome: 'linked', unread: null }]);
  assert.equal((await runs(unread))[0]!.unread, '[]');
  // Had it not been recorded, the failed read would have been noted.
  const noted = await setUp([mail('invoice')]);
  const [only] = await begin(noted);
  noted.failing.add(only!.id);
  const third = await run(noted.door, sorter, 'sort_next');
  assert.deepEqual(third.left, [{ message: only!.id, account: WORK, why: 'not_reachable' }]);
  assert.deepEqual(await rows(noted, 'SELECT outcome, unread FROM sorting_offers'), [{ outcome: null, unread: 'not_reachable' }]);
  for (const one of [handedOver, unread, noted]) {
    await assertOutcomesMatchHistory(one.database);
  }
});

// The tables a record can write to, as one text.
function recordTables(setup: Setup): Promise<string> {
  return wholeDatabase(setup.database, (table) => ['sources_messages', 'sorting_history', 'sorting_offers', 'brief_matters', 'brief_history', 'links', 'people'].includes(table));
}

test('a record lands whole or not at all: when the line of history cannot be written the outcome is not, and when the outcome cannot be written the line is not', async () => {
  const setup = await setUp([mail('deposit')]);
  const [handed] = await begin(setup);
  const input = () => inputFor(newAgent(), handed!);
  const before = await recordTables(setup);
  // Either the door answers that nothing was changed, or the call fails.
  const attempt = async (): Promise<string> => {
    try {
      return (await run(setup.door, sorter, 'sort_record', input())).result;
    } catch {
      return 'failed';
    }
  };

  // The history line is made to fail. Nothing of the record is there: no
  // outcome, no matter, no link, no person, and the run's note has none.
  await setup.database.prepare("CREATE TRIGGER fail_history BEFORE INSERT ON sorting_history BEGIN SELECT RAISE(ABORT, 'forced to fail'); END").run();
  assert.ok(['unavailable', 'failed'].includes(await attempt()));
  assert.equal(await recordTables(setup), before);
  await setup.database.prepare('DROP TRIGGER fail_history').run();

  // The outcome is made to fail. No line of history is there, nor anything else.
  await setup.database.prepare("CREATE TRIGGER fail_outcome BEFORE UPDATE ON sources_messages BEGIN SELECT RAISE(ABORT, 'forced to fail'); END").run();
  assert.ok(['unavailable', 'failed'].includes(await attempt()));
  assert.equal(await recordTables(setup), before);
  // The same for a message found gone, which Diligent records by itself.
  const vanished = await loadGoneMessage(setup.database, WORK, setup.clock.now);
  const waiting = await recordTables(setup);
  let next: string;
  try {
    next = (await run(setup.door, sorter, 'sort_next')).result;
  } catch {
    next = 'failed';
  }
  assert.ok(['unavailable', 'failed'].includes(next));
  assert.equal(await recordTables(setup), waiting);
  await setup.database.prepare('DROP TRIGGER fail_outcome').run();
  await setup.database.prepare("CREATE TRIGGER fail_history BEFORE INSERT ON sorting_history BEGIN SELECT RAISE(ABORT, 'forced to fail'); END").run();
  try {
    next = (await run(setup.door, sorter, 'sort_next')).result;
  } catch {
    next = 'failed';
  }
  assert.ok(['unavailable', 'failed'].includes(next));
  assert.equal(await recordTables(setup), waiting);
  await setup.database.prepare('DROP TRIGGER fail_history').run();

  // With nothing in the way, both halves are written, of each.
  const gone = await run(setup.door, sorter, 'sort_next');
  assert.deepEqual(gone.gone, [vanished]);
  assert.equal((await run(setup.door, sorter, 'sort_record', input())).result, 'recorded');
  assert.deepEqual(await rows(setup, 'SELECT message, what FROM sorting_history ORDER BY id'), [{ message: vanished, what: 'no_action' }, { message: handed!.id, what: 'linked' }]);
  await assertOutcomesMatchHistory(setup.database);
});

test('a close racing a reopen of the same matter: whichever lands first, the other is made again, and every answer is true of the matter as it ends up', async () => {
  // A matter that is done, and two later mails: one that reopens it, and a
  // later one still that shows it is finished.
  async function ready(): Promise<{ setup: Setup; matter: string; reopens: Handed; closes: Handed }> {
    const setup = await setUp([mail('energy')]);
    const [first] = await begin(setup);
    const made = await run(setup.door, sorter, 'sort_record', { ...inputFor(newAgent(), first!), close: true });
    assert.deepEqual([made.result, made.closed], ['recorded', true]);
    const soon = new Date(setup.clock.now.getTime() + 3_600_000);
    const ids = await loadMails(setup.database, [{ ...LATER.landed, hoursAgo: 1 }, LATER.settled], soon, setup.clock.now);
    const handed = (await run(setup.door, sorter, 'sort_next')).messages as Handed[];
    return { setup, matter: (made.matter as Matter).id, reopens: handed.find((one) => one.id === ids.landed)!, closes: handed.find((one) => one.id === ids.settled)! };
  }
  const link = (matter: string, handed: Handed, close: boolean) => ({ message: handed.id, outcome: 'linked', matter, quote: 'A quote.', sender: 'A sender', ...(close ? { close: true } : {}) });
  const state = async (setup: Setup, matter: string) => ((await run(setup.door, you, 'matter_get', { matter })).matter as Matter).state;

  // The close is read while the matter is done, so it means to change nothing,
  // and is held. The reopen lands. The close is made again on the matter as
  // it is: open, as of the earlier mail, so the later mail closes it.
  const one = await ready();
  let held = one.setup.hold();
  const closing = run(one.setup.held, sorter, 'sort_record', link(one.matter, one.closes, true));
  await held.reached;
  const reopened = await run(one.setup.door, sorter, 'sort_record', link(one.matter, one.reopens, false));
  assert.deepEqual([reopened.result, reopened.reopened], ['recorded', true]);
  held.release();
  const closed = await closing;
  assert.deepEqual([closed.result, closed.closed, (closed.matter as Matter).state], ['recorded', true, 'done']);
  assert.equal(await state(one.setup, one.matter), 'done');

  // The reopen is read while the matter is done, and held. The close lands,
  // finding the matter done already. The reopen then lands: the matter is
  // open, and no answer said otherwise of the moment it was given.
  const two = await ready();
  held = two.setup.hold();
  const reopening = run(two.setup.held, sorter, 'sort_record', link(two.matter, two.reopens, false));
  await held.reached;
  const already = await run(two.setup.door, sorter, 'sort_record', link(two.matter, two.closes, true));
  assert.deepEqual([already.result, already.closed], ['recorded', false]);
  assert.ok(already.description.includes('The matter was already done.'));
  held.release();
  const opened = await reopening;
  assert.deepEqual([opened.result, opened.reopened, (opened.matter as Matter).state], ['recorded', true, 'open']);
  assert.equal(await state(two.setup, two.matter), 'open');
  for (const { setup, matter } of [one, two]) {
    assert.equal((await rows(setup, "SELECT id FROM links WHERE kind = 'message' AND matter = ?", matter)).length, 3);
    await assertOutcomesMatchHistory(setup.database);
  }
});

test('proposing a person by name reads a matter\'s people in one query of each kind, however many links the matter has, and a matter takes no more than its limit of people', async () => {
  const setup = await setUp([mail('deposit'), mail('sent'), mail('invoice'), mail('reminder'), mail('unclear')]);
  // The mails in the order this test uses them, whatever their dates.
  const offered = await begin(setup);
  const handed = ['deposit', 'sent', 'invoice', 'reminder', 'unclear'].map((label) => offered.find((one) => one.id === setup.ids[label])!);
  const made = await run(setup.door, sorter, 'sort_record', inputFor(newAgent(), handed[0]!));
  const matter = (made.matter as Matter).id;
  assert.equal(made.person, 'proposed');

  // The statements one record sends, counted whole: every read, and every
  // statement of the landing.
  async function counted(input: Record<string, unknown>): Promise<{ answer: Answer; statements: number }> {
    const counter = counting(setup.database);
    const store = await openStore(counter.database, PART_TABLES);
    const door = openDoor({ store, work: partsWork(store, openAccess({ store, setupCode: madeUp('setup-code') }), pretendReader()), now: () => setup.clock.now });
    counter.reset();
    const answer = (await door.run(sorter, 'sort_record', { request_id: id(), run: (await runs(setup))[0]!.id, ...input })).answer;
    return { answer, statements: counter.statements() };
  }
  const record = (message: Handed, name: string) => ({ message: message.id, outcome: 'linked', matter, quote: 'A quote.', sender: 'A sender', person_name: name });

  // With one person on the matter.
  const small = await counted(record(handed[1]!, 'Quillon Marsh'));
  assert.equal(small.answer.person, 'proposed');

  // The matter is given people up to one short of its limit, some of them
  // taken off again, and a good many messages.
  const at = setup.clock.now.toISOString();
  for (let index = 2; index < PEOPLE_ON_MATTER - 1; index += 1) {
    const person = `person${String(index).padStart(4, '0')}`;
    const removed = index % 3 === 0;
    await setup.database.prepare("INSERT INTO people (id, name, confirmed, made_at) VALUES (?, ?, 'no', ?)").bind(person, `Made-up person ${index}`, at).run();
    await setup.database
      .prepare("INSERT INTO links (id, kind, matter, person, state, made_by, made_at, removed_by, removed_at) VALUES (?, 'person', ?, ?, ?, 'agent:a1b2c3', ?, ?, ?)")
      .bind(`plink${String(index).padStart(4, '0')}`, matter, person, removed ? 'removed' : 'proposed', at, removed ? 'you' : null, removed ? at : null)
      .run();
  }
  for (let index = 0; index < 60; index += 1) {
    await setup.database
      .prepare("INSERT INTO links (id, kind, matter, message, state, made_by, made_at, quote, sender, sent_at) VALUES (?, 'message', ?, ?, 'active', 'agent:a1b2c3', ?, 'A quote.', 'A sender', ?)")
      .bind(`mlink${String(index).padStart(4, '0')}`, matter, `oldmessage${String(index).padStart(4, '0')}`, at, at)
      .run();
  }
  assert.equal((await rows(setup, "SELECT id FROM links WHERE matter = ? AND kind = 'person'", matter)).length, PEOPLE_ON_MATTER - 1);

  // One more person takes it to its limit, with no more statements than the
  // matter with one person took. The same holds for a name that is on it,
  // and for one the person took off it.
  const last = await counted(record(handed[2]!, 'Wynn Tolliver'));
  assert.deepEqual([last.answer.person, last.statements], ['proposed', small.statements]);
  assert.ok(small.statements < 50, String(small.statements));
  assert.equal((await rows(setup, "SELECT id FROM links WHERE matter = ? AND kind = 'person'", matter)).length, PEOPLE_ON_MATTER);

  // At its limit a matter takes no more: the rest of the record lands, the
  // answer says so, and nothing is read or written for the person beyond the
  // two reads. A name already on it still says so.
  const full = await counted(record(handed[3]!, 'One person too many'));
  assert.deepEqual([full.answer.result, full.answer.person, full.answer.person_link], ['recorded', 'matter_full', null]);
  assert.ok(String(full.answer.description).includes(`the matter already has ${PEOPLE_ON_MATTER} people`));
  assert.ok(full.statements <= small.statements);
  assert.equal((await rows(setup, "SELECT id FROM links WHERE matter = ? AND kind = 'person'", matter)).length, PEOPLE_ON_MATTER);
  assert.equal((await rows(setup, "SELECT id FROM people WHERE name = 'One person too many'")).length, 0);
  const onIt = await counted(record(handed[4]!, 'Made-up person 4'));
  assert.deepEqual([onIt.answer.person, onIt.statements <= small.statements], ['already_on', true]);
  await assertOutcomesMatchHistory(setup.database);
});

test('a time-out is written apart from the call that found it, so it stands even when that call then fails', async () => {
  const setup = await setUp([mail('invoice')]);
  await begin(setup);
  const quiet = (await runs(setup))[0]!.id;
  minutes(setup, 31);
  // The second agent starts a run. The quiet run is closed first, by itself.
  // Then the new run cannot be written.
  await setup.database.prepare("CREATE TRIGGER fail_start BEFORE INSERT ON sorting_runs BEGIN SELECT RAISE(ABORT, 'forced to fail'); END").run();
  let started: string;
  try {
    started = (await run(setup.door, second, 'sort_start')).result;
  } catch {
    started = 'failed';
  }
  assert.ok(['unavailable', 'failed'].includes(started));
  await setup.database.prepare('DROP TRIGGER fail_start').run();
  assert.deepEqual((await runs(setup)).map((one) => [one.id, one.ended, one.ended_by]), [[quiet, 'timed_out', 'diligent']]);
  // The same call again, with nothing in the way, opens the run.
  assert.equal((await run(setup.door, second, 'sort_start')).result, 'started');
});

test('a call the door runs twice stays inside the limits: a hand-over reads the provider at most twice over, and the largest record, run twice, stays under 50 queries as the hosting plan counts them', async () => {
  // Ten mails are handed over: ten reads of the provider.
  const setup = await setUp([...MAILS, LATER.landed, LATER.settled]);
  const handed = await begin(setup);
  assert.deepEqual([handed.length, setup.requests.length], [BATCH, BATCH]);
  // A second hand-over reads the ten again and is held. One of them is
  // recorded, so its landing clashes, and the door runs it again: it reads the
  // nine that still wait. That one call read the provider 19 times: more than
  // one batch, and never more than two.
  const held = setup.hold();
  const handing = run(setup.held, sorter, 'sort_next');
  await held.reached;
  assert.equal((await run(setup.door, sorter, 'sort_record', inputFor(newAgent(), handed[0]!))).result, 'recorded');
  held.release();
  assert.equal(((await handing).messages as Handed[]).length, BATCH - 1);
  const reads = setup.requests.length - BATCH;
  assert.equal(reads, BATCH + BATCH - 1);
  assert.ok(reads <= 2 * BATCH);

  // The largest record there is, a linked one that changes a matter it has to
  // read and names a person, on a request counted whole as the host makes it: the tables are
  // checked, the caller is identified from its token, and the door runs the
  // call. Its landing is made to fail both times, so the work runs twice and
  // the refusal is recorded: the most one call can cost.
  const setupCode = madeUp('setup-code');
  const made = (await openDoor({ store: setup.store, work: partsWork(setup.store, openAccess({ store: setup.store, setupCode }), pretendReader()) }).run(you, 'agent_create', { request_id: id(), name: 'counted', level: 'prepare' })).answer;
  const counter = counting(setup.database);
  async function request(operation: string, input: Record<string, unknown>): Promise<Answer> {
    counter.reset();
    const store = await openStore(counter.database, PART_TABLES);
    const access = openAccess({ store, setupCode });
    const door = openDoor({ store, work: partsWork(store, access, pretendReader()), now: () => setup.clock.now });
    const { caller, seen } = await access.identify({ session: null, token: String(made.token) });
    return (await door.run(caller, operation, input, seen)).answer;
  }
  // The counted agent takes over: the first run is stopped, and it starts its own.
  assert.equal((await run(setup.door, you, 'sort_stop')).result, 'receipt');
  const started = await request('sort_start', { request_id: id() });
  const mine = (started.run as { id: string }).id;
  const next = (await request('sort_next', { run: mine })).messages as Handed[];
  const agent = newAgent();
  const deposit = await request('sort_record', { request_id: id(), run: mine, ...inputFor(agent, next.find((one) => one.id === setup.ids.deposit)!) });
  assert.deepEqual([deposit.result, deposit.person], ['recorded', 'proposed']);
  agent.matters.set('fence', (deposit.matter as Matter).id);
  // The later mail of the same thread: an existing matter, two fields to
  // change, and a person named whom the matter's people must be read for.
  const record = { request_id: id(), run: mine, ...inputFor(agent, next.find((one) => one.id === setup.ids.sent)!) };
  assert.ok('person_name' in record && 'matter' in record);

  await setup.database.prepare("CREATE TRIGGER fail_history BEFORE INSERT ON sorting_history BEGIN SELECT RAISE(ABORT, 'forced to fail'); END").run();
  const refused = await request('sort_record', record);
  const twice = { statements: counter.statements(), queries: counter.queries() };
  await setup.database.prepare('DROP TRIGGER fail_history').run();
  assert.equal(refused.result, 'unavailable');
  // The same call, with nothing in the way: one pass.
  const landed = await request('sort_record', record);
  const once = { statements: counter.statements(), queries: counter.queries() };
  assert.deepEqual([landed.result, landed.person], ['recorded', 'already_on']);

  // Counted as the hosting plan counts, a landing as one query, the call that
  // ran twice is well under 50. Counted the stricter way, each statement of a
  // landing by itself, one pass is under 50.
  assert.ok(twice.queries > once.queries, JSON.stringify({ once, twice }));
  assert.ok(twice.queries < 50, JSON.stringify({ once, twice }));
  assert.ok(twice.queries <= 30, JSON.stringify({ once, twice }));
  assert.ok(once.statements < 50, JSON.stringify({ once, twice }));
  await assertOutcomesMatchHistory(setup.database);
});

test('two records that propose the same new person for one matter at once: one proposes, the other is made again and finds the person on it', async () => {
  const setup = await setUp([mail('deposit'), mail('sent'), mail('invoice')]);
  const offered = await begin(setup);
  const handed = ['deposit', 'sent', 'invoice'].map((label) => offered.find((one) => one.id === setup.ids[label])!);
  const made = await run(setup.door, sorter, 'sort_record', inputFor(newAgent(), handed[0]!));
  const matter = (made.matter as Matter).id;
  const people = async () => (await rows(setup, "SELECT id FROM links WHERE matter = ? AND kind = 'person'", matter)).length;
  const before = await people();
  // Neither record changes a field of the matter, so the matter's version
  // does not move: what each rests on is the matter's people as it read them.
  const record = (message: Handed) => ({ message: message.id, outcome: 'linked', matter, quote: 'A quote.', sender: 'A sender', person_name: 'Wynn Tolliver' });
  const held = setup.hold();
  const first = run(setup.held, sorter, 'sort_record', record(handed[1]!));
  await held.reached;
  const landed = await run(setup.door, sorter, 'sort_record', record(handed[2]!));
  held.release();
  const again = await first;
  assert.deepEqual([landed.result, landed.person], ['recorded', 'proposed']);
  assert.deepEqual([again.result, again.person, again.person_link], ['recorded', 'already_on', null]);
  assert.equal(await people(), before + 1);
  assert.equal((await rows(setup, "SELECT id FROM people WHERE name = 'Wynn Tolliver'")).length, 1);
  assert.equal((await rows(setup, "SELECT id FROM links WHERE matter = ? AND kind = 'message'", matter)).length, 3);
  await assertOutcomesMatchHistory(setup.database);
});
