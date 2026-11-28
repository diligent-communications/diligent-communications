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
import type { SourceMessage } from '../../../contracts/source-message.ts';
import type { Caller } from '../../../contracts/who.ts';
import { openAccess } from '../../access/src/access.ts';
import { PART_TABLES, partsWork } from '../../host/src/parts.ts';
import { REPOSITORY, madeUp, startInstall } from '../../host/test/helpers/local-install.ts';
import type { Database, Install } from '../../host/test/helpers/local-install.ts';
import { openDoor } from '../../operations/src/door.ts';
import type { Door } from '../../operations/src/door.ts';
import { loadMails } from '../../sources/test/helpers/pretend-mailbox.ts';
import { LATER, MAILS, WORK, mailOf, pretendReader } from '../../sources/test/helpers/pretend-mails.ts';
import type { PretendMail } from '../../sources/test/helpers/pretend-mails.ts';
import { openStore } from '../../store/src/store.ts';
import type { Store } from '../../store/src/store.ts';
import { BATCH } from '../src/operations.ts';
import { sortingTables } from '../src/sorting.ts';
import { newAgent, recordFor } from './helpers/pretend-agent.ts';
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
  // Every request the pretend mail provider was sent.
  requests: SourceMessage[];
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
  const work = partsWork(store, access, pretendReader(requests));
  const now = () => clock.now;
  return {
    database,
    store,
    door: openDoor({ store, work, now }),
    held: openDoor({ store: gated, work, now }),
    heldInside: openDoor({ store, work: partsWork(gated, access, pretendReader(requests)), now }),
    hold() {
      let arrive!: () => void;
      let release!: () => void;
      const reached = new Promise<void>((resolve) => (arrive = resolve));
      const gate = new Promise<void>((resolve) => (release = resolve));
      waiting = { arrive, gate };
      return { reached, release };
    },
    requests,
    clock,
    ids,
  };
}

function id(): string {
  return crypto.randomUUID();
}

async function run(door: Door, caller: Caller, operation: string, input: Record<string, unknown> = {}): Promise<Answer> {
  const takesId = !['sort_status', 'sort_next', 'sort_receipt', 'held_list', 'settings_get', 'matter_get'].includes(operation);
  return (await door.run(caller, operation, takesId ? { request_id: id(), ...input } : input)).answer;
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

// A database that counts every statement it is sent. A batch counts once for
// each statement in it, which is the stricter way to count.
function counting(database: Database): { database: D1Database; statements(): number; reset(): void } {
  let sent = 0;
  type Statement = { bind(...values: unknown[]): Statement; all(): Promise<unknown>; run(): Promise<unknown>; first(): Promise<unknown>; inner: unknown };
  const real = database as unknown as { prepare(sql: string): Statement; batch(statements: unknown[]): Promise<unknown> };
  const wrap = (inner: Statement): Statement => ({
    inner,
    bind: (...values) => wrap(inner.bind(...values)),
    all: () => ((sent += 1), inner.all()),
    run: () => ((sent += 1), inner.run()),
    first: () => ((sent += 1), inner.first()),
  });
  const wrapped = {
    prepare: (sql: string) => wrap(real.prepare(sql)),
    batch: (statements: Statement[]) => ((sent += statements.length), real.batch(statements.map((statement) => statement.inner))),
  };
  return { database: wrapped as unknown as D1Database, statements: () => sent, reset: () => void (sent = 0) };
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
  assert.equal((await request('sort_start', { request_id: id() })).result, 'started');
  const next = await request('sort_next');
  const handed = next.messages as Handed[];
  assert.equal(handed.length, BATCH);
  // At the full level one batch is ten reads of the provider, and no more.
  assert.equal(requests.length, BATCH);
  for (const message of handed) {
    const answer = await request('sort_record', { request_id: id(), ...inputFor(agent, message) });
    assert.equal(answer.result, 'recorded');
    if (answer.matter !== undefined) {
      agent.matters.set((mailOf(message)!.sort as { matter: string }).matter, (answer.matter as Matter).id);
    }
  }
  assert.equal((await request('sort_next')).result, 'none_left');
  assert.equal((await request('held_list')).result, 'listed');
  assert.equal(((await request('sort_finish', { request_id: id() })).receipt as Receipt).complete, true);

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
