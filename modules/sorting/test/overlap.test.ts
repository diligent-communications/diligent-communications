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
import { operationList } from '../../operations/src/list.ts';
import { loadGoneMessage, loadMails, wholeDatabase } from '../../sources/test/helpers/pretend-mailbox.ts';
import { LATER, MAILS, SIZED, WORK, mailOf, pretendReader } from '../../sources/test/helpers/pretend-mails.ts';
import type { PretendMail } from '../../sources/test/helpers/pretend-mails.ts';
import { openStore, stillTrue } from '../../store/src/store.ts';
import type { CalendarConnection } from '../../effects/src/calendar.ts';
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
const nobody: Caller = { kind: 'nobody' };
const githubDestination = { repository: 'example-org/private-tasks', id: 994 };
const githubRepository = { ...githubDestination, node: 'R_synthetic' };

type Setup = {
  access: ReturnType<typeof openAccess>;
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
  // The install's set-up code.
  setupCode: string;
  ids: Record<string, string>;
};

async function setUp(mails: readonly PretendMail[]): Promise<Setup> {
  const install = await startInstall();
  installs.push(install);
  const database = await install.database();
  const store = await openStore(database as unknown as D1Database, PART_TABLES);
  const setupCode = madeUp('setup-code');
  const access = openAccess({ store, setupCode });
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
  // A calendar held in this process, so the calendar probes do their work:
  // events by ID, with one account that may be written.
  const events = new Map<string, unknown>();
  const calendar: CalendarConnection = {
    provider: {
      async insert(target, event) {
        events.set(target.event, structuredClone(event));
        return { kind: 'created', event: structuredClone(event) };
      },
      async read(target) {
        const found = events.get(target.event);
        return found === undefined ? { kind: 'missing' } : { kind: 'found', calendar: target.calendar, event: found };
      },
    },
    accounts: async () => ({ ids: [CALENDAR_ACCOUNT], check: () => stillTrue('SELECT 1', []) }),
  };
  const work = partsWork(store, access, read, undefined, undefined, calendar, {
    destination: githubDestination,
    canCreate: true,
    canWrite: true,
    repository: async () => githubRepository,
    create: async () => ({ kind: 'created', issue: {
      id: 'I_synthetic', number: 1, title: 'Synthetic issue title', url: 'https://github.com/example-org/private-tasks/issues/1', repository: githubRepository,
    } }),
    issue: async () => null,
    read: async () => ({ kind: 'unavailable' }),
    comments: async () => [{
      collection: 'comments', type: 'issue', repository: githubRepository, issue: 'I_synthetic',
      requested: null, returned: null, has_next_page: false, comments: [],
    }],
    edit: async () => ({ kind: 'refused' }),
    memberChoices: async () => null,
    memberPages: async () => [],
    changeMember: async () => 'refused',
    comment: async () => ({ kind: 'refused' }),
    inventory: async () => ({ kind: 'complete' as const, repository: githubRepository, issues: [] }),
  });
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
    access,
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
    setupCode,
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
  const takesId = operationList.find((one) => one.name === operation)?.request_id === true;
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

test('a quote measured before the run was handed the body of its mail is measured again: the record that was held is refused and nothing of it lands', async () => {
  const setup = await setUp(SIZED.filter((one) => one.label === 'sized-89'));
  assert.equal((await run(setup.door, you, 'settings_set', { handover_level: 'reference' })).result, 'changed');
  const [handed] = await begin(setup);
  const input = { message: handed!.id, outcome: 'linked', title: 'A sized matter', kind: 'do', lane: 'work', sender: 'A sender', quote: 'Q'.repeat(100) };

  // 100 characters are within the limit of a mail handed over by reference.
  const held = setup.hold();
  const recording = run(setup.held, sorter, 'sort_record', input);
  await held.reached;
  // The run is handed the same mail with its words before the record lands.
  assert.equal((await run(setup.door, you, 'settings_set', { handover_level: 'full' })).result, 'changed');
  assert.equal((await run(setup.door, sorter, 'sort_next')).result, 'messages');
  held.release();

  const refused = await recording;
  assert.deepEqual([refused.result, refused.field, refused.limit], ['too_long', 'quote', 44]);
  assert.deepEqual(await rows(setup, 'SELECT id FROM brief_matters'), []);
  assert.deepEqual(await rows(setup, 'SELECT id FROM links'), []);
  assert.deepEqual(await rows(setup, 'SELECT outcome FROM sources_messages'), [{ outcome: null }]);
  await assertOutcomesMatchHistory(setup.database);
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
  const reading = setup.holdRead('GROUP BY account ORDER BY account');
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
  // The numbers the sorting contract states for this case.
  assert.deepEqual({ once, twice }, { once: { statements: 24, queries: 10 }, twice: { statements: 46, queries: 19 } });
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

// ---------------------------------------------------------------------------
// The floor of a run's end, and the count of changes that moves with it.

test('a hand-over that began before a message was noticed takes it into the run, and the run then ends no earlier than that message was noticed', async () => {
  const setup = await setUp([mail('invoice')]);
  const start = setup.clock.now.getTime();
  const at = (minute: number) => new Date(start + minute * 60_000).toISOString();
  assert.equal((await run(setup.door, sorter, 'sort_start')).result, 'started');

  // Minute 1: a hand-over begins, and waits just before it reads what waits.
  minutes(setup, 1);
  const reading = setup.holdRead('FROM sources_messages AS m WHERE outcome IS NULL');
  const handing = run(setup.heldRead, sorter, 'sort_next');
  await reading.reached;
  // Minute 2: a finish begins. It counts the run as handed nothing, and waits
  // just before it lands.
  minutes(setup, 1);
  const landing = setup.hold();
  const finishing = run(setup.held, sorter, 'sort_finish');
  await landing.reached;
  // Minute 3: a message is noticed.
  minutes(setup, 1);
  const { deposit } = await loadMails(setup.database, [mail('deposit')], setup.clock.now);
  // The hand-over reads on: it finds both messages and lands, dated minute 1.
  reading.release();
  const handed = (await handing).messages as Handed[];
  assert.deepEqual(handed.map((one) => one.id).sort(), [setup.ids.invoice, deposit].sort());
  assert.deepEqual(await rows(setup, 'SELECT DISTINCT offered_at FROM sorting_offers'), [{ offered_at: at(1) }]);
  // The finish is made again. It asked at minute 2, and its receipt counts a
  // message that was noticed at minute 3: so the run ends at minute 3.
  landing.release();
  const receipt = (await finishing).receipt as Receipt;
  assert.deepEqual(receipt.accounts, [{ account: WORK, offered: 2, no_action: 0, linked: 0, held: 0, gone: 0, left_waiting: 2, not_offered: 0 }]);
  assert.equal(receipt.run.ended_at, at(3));
  // The run was last used at minute 1: the floor of its end is another time.
  assert.equal(receipt.run.active_at, at(1));
  for (const { noticed_at } of await rows<{ noticed_at: string }>(setup, 'SELECT noticed_at FROM sources_messages WHERE id IN (SELECT message FROM sorting_offers)')) {
    assert.ok(noticed_at <= receipt.run.ended_at!, `${noticed_at} is no later than the end`);
  }
  assert.deepEqual((await run(setup.door, reader, 'sort_receipt', { run: receipt.run.id })).receipt, receipt);
});

test('a held message sent back while a finish waits: the finish is counted again, and the run ends no earlier than the message was sent back', async () => {
  const setup = await setUp([mail('invoice'), mail('unclear')]);
  const start = setup.clock.now.getTime();
  const at = (minute: number) => new Date(start + minute * 60_000).toISOString();
  const handed = await begin(setup);
  const unclear = handed.find((one) => one.id === setup.ids.unclear)!;
  assert.equal((await run(setup.door, sorter, 'sort_record', inputFor(newAgent(), unclear))).outcome, 'held');

  // Minute 1: a finish begins. It counts one message held, and waits just
  // before it lands.
  minutes(setup, 1);
  const landing = setup.hold();
  const finishing = run(setup.held, sorter, 'sort_finish');
  await landing.reached;
  // Minute 5: the person sends the held message back to be sorted.
  minutes(setup, 4);
  assert.equal((await run(setup.door, you, 'held_release', { message: unclear.id })).result, 'released');
  // The finish is made again. Its receipt counts the message as left waiting,
  // which it was from minute 5 and no earlier: so the run ends at minute 5.
  landing.release();
  const receipt = (await finishing).receipt as Receipt;
  assert.deepEqual(receipt.accounts, [{ account: WORK, offered: 2, no_action: 0, linked: 0, held: 0, gone: 0, left_waiting: 2, not_offered: 0 }]);
  assert.equal(receipt.run.ended_at, at(5));
  const [released] = await rows<{ at: string }>(setup, "SELECT at FROM sorting_history WHERE what = 'released'");
  assert.ok(released!.at <= receipt.run.ended_at!);
  // Sending a message back is the person's act, not the sorter using the run.
  assert.equal(receipt.run.active_at, at(0));
  await assertOutcomesMatchHistory(setup.database);
});

// The clock does not move in this test, so every outcome and every release
// is recorded at one time. The first release is held in one of two places:
// just before it lands, or between its read of the message's history and its
// read of the message.
const MESSAGE_READ = 'FROM sources_messages WHERE id = ?';
for (const where of ['before it lands', 'between its two reads'] as const) {
  test(`a release that waits ${where}, while the message is sent back, sorted and held again at the same recorded time, clashes and is made again: it then releases the newer hold, and both holds stay in the history`, async () => {
    const setup = await setUp([mail('invoice'), mail('unclear')]);
    const handed = await begin(setup);
    const unclear = handed.find((one) => one.id === setup.ids.unclear)!;
    assert.equal((await run(setup.door, sorter, 'sort_record', inputFor(newAgent(), unclear))).outcome, 'held');

    // A release reads the first hold, and waits.
    const first = where === 'before it lands' ? setup.hold() : setup.holdRead(MESSAGE_READ);
    const releasing = run(where === 'before it lands' ? setup.held : setup.heldRead, you, 'held_release', { message: unclear.id });
    await first.reached;
    // Meanwhile another release lands, and the message is sorted and held again.
    assert.equal((await run(setup.door, you, 'held_release', { message: unclear.id })).result, 'released');
    assert.equal((await run(setup.door, sorter, 'sort_record', inputFor(newAgent(), unclear))).outcome, 'held');
    const holds = await rows<{ at: string }>(setup, "SELECT at FROM sorting_history WHERE message = ? AND what = 'held' ORDER BY id", unclear.id);
    assert.equal(holds.length, 2);
    assert.equal(holds[0]!.at, holds[1]!.at, 'both holds have one recorded time');

    // The first release is let go. It does not land on the newer hold: it
    // clashes, and the call is made again, which is held here once more. Had
    // it landed, the call would have ended without coming back here.
    const again = where === 'before it lands' ? setup.hold() : setup.holdRead(MESSAGE_READ);
    first.release();
    assert.equal(await Promise.race([again.reached.then(() => 'made again'), releasing.then(() => 'landed')]), 'made again');
    again.release();
    // The call made again reads the message as it then is, held the second
    // time, and releases that hold by the ordinary path.
    assert.equal((await releasing).result, 'released');
    const message = (await rows<{ outcome: string | null }>(setup, 'SELECT outcome FROM sources_messages WHERE id = ?', unclear.id))[0]!;
    assert.equal(message.outcome, null);
    const history = await rows<{ what: string }>(setup, 'SELECT what FROM sorting_history WHERE message = ? ORDER BY id', unclear.id);
    assert.deepEqual(history.map((line) => line.what), ['held', 'released', 'held', 'released']);
    await assertOutcomesMatchHistory(setup.database);
  });
}

test('a held message sent back does not keep a quiet run alive: the run times out 30 minutes after its sorter last used it', async () => {
  const setup = await setUp([mail('invoice'), mail('unclear')]);
  const start = setup.clock.now.getTime();
  const at = (minute: number) => new Date(start + minute * 60_000).toISOString();
  const handed = await begin(setup);
  const unclear = handed.find((one) => one.id === setup.ids.unclear)!;
  assert.equal((await run(setup.door, sorter, 'sort_record', inputFor(newAgent(), unclear))).outcome, 'held');
  // Minute 20: the person sends it back. The floor of the run's end moves,
  // and when the run was last used does not.
  minutes(setup, 20);
  assert.equal((await run(setup.door, you, 'held_release', { message: unclear.id })).result, 'released');
  assert.deepEqual(await rows(setup, 'SELECT active_at, floor_at FROM sorting_runs'), [{ active_at: at(0), floor_at: at(20) }]);
  // Minute 29: still open. Minute 31: timed out, as of minute 30.
  minutes(setup, 9);
  assert.notEqual((await run(setup.door, reader, 'sort_status')).run, null);
  minutes(setup, 2);
  assert.equal((await run(setup.door, reader, 'sort_status')).run, null);
  assert.deepEqual((await runs(setup)).map((one) => [one.ended, one.ended_by, one.ended_at]), [['timed_out', 'diligent', at(30)]]);
});

test('a time-out that lands on its second try: the call that found the quiet run goes on to its own work and gives its own answer, and one time-out is stored', async () => {
  const setup = await setUp([mail('invoice'), mail('deposit')]);
  const start = setup.clock.now.getTime();
  const at = (minute: number) => new Date(start + minute * 60_000).toISOString();
  const handed = await begin(setup);
  const first = (await runs(setup))[0]!.id;

  // Minute 29: a record begins, inside the run's time, and waits just before
  // it lands.
  minutes(setup, 29);
  const recordLanding = setup.hold();
  const recording = run(setup.held, sorter, 'sort_record', { message: handed[0]!.id, outcome: 'no_action' });
  await recordLanding.reached;
  // Minute 61: another agent starts a sort. It finds the run quiet since
  // minute 30, counts its receipt, and waits just before the close lands.
  minutes(setup, 32);
  const closeLanding = setup.hold();
  const starting = run(setup.heldInside, second, 'sort_start');
  await closeLanding.reached;
  // The record lands, dated minute 29. The run was now last used at minute 29,
  // which at minute 61 is still more than 30 minutes ago.
  recordLanding.release();
  assert.equal((await recording).result, 'recorded');
  // The first close clashes with the record. The second, counted again, lands.
  // The call then does what it was asked: it opens a run of its own.
  closeLanding.release();
  const started = await starting;
  assert.equal(started.result, 'started');
  const mine = (started.run as { id: string }).id;
  assert.deepEqual((await runs(setup)).map((one) => [one.id, one.ended, one.ended_by, one.ended_at]), [
    [first, 'timed_out', 'diligent', at(59)],
    [mine, null, null, null],
  ]);
  // The one time-out counts the record that landed before it.
  const receipt = (await run(setup.door, reader, 'sort_receipt', { run: first })).receipt as Receipt;
  assert.deepEqual(receipt.accounts, [{ account: WORK, offered: 2, no_action: 1, linked: 0, held: 0, gone: 0, left_waiting: 1, not_offered: 0 }]);
  await assertOutcomesMatchHistory(setup.database);
});

type OpenRun = { id: string; seq: number; floor_at: string; active_at: string };
type SourceState = Pick<SourceMessage, 'id' | 'outcome' | 'reason' | 'outcome_by' | 'outcome_at' | 'run' | 'reachable'>;
type Offered = { offers: Map<string, string>; outcomes: Map<string, SourceState>; run: OpenRun | undefined };

// Every row of what any run was offered, the outcome of every message, and
// the run that is open.
async function offeredState(setup: Setup): Promise<Offered> {
  const offers = await rows<{ run: string; message: string }>(setup, 'SELECT run, message, account, offered_at, outcome, unread FROM sorting_offers');
  const outcomes = await rows<SourceState>(setup, 'SELECT id, outcome, reason, outcome_by, outcome_at, run, reachable FROM sources_messages');
  const [open] = await rows<OpenRun>(setup, 'SELECT id, seq, floor_at, active_at FROM sorting_runs WHERE open = 1');
  return {
    offers: new Map(offers.map((row) => [`${row.run}:${row.message}`, JSON.stringify(row)])),
    outcomes: new Map(outcomes.map((row) => [row.id, row])),
    run: open,
  };
}

// The messages whose offer or outcome differs between two states.
function touchedBetween(before: Offered, after: Offered): string[] {
  const touched = new Set<string>();
  for (const [key, row] of after.offers) {
    if (before.offers.get(key) !== row) {
      touched.add(key.split(':')[1]!);
    }
  }
  for (const key of before.offers.keys()) {
    if (!after.offers.has(key)) {
      touched.add(key.split(':')[1]!);
    }
  }
  for (const [message, row] of after.outcomes) {
    const old = before.outcomes.get(message);
    // A new source can arrive with no outcome without changing the run.
    if (old === undefined && row.outcome === null && row.reachable === 'yes') continue;
    if (JSON.stringify(old) !== JSON.stringify(row)) {
      touched.add(message);
    }
  }
  return [...touched];
}

// A sort part of the way through: an open run that was handed five messages,
// two of them linked to two matters, one held, and two still waiting.
type Standing = {
  setup: Setup;
  run: string;
  agent: Agent;
  handed: Record<string, Handed>;
  fence: string;
  stone: string;
  messageLink: string;
  personLink: string;
  person: string;
  made: Record<string, string>;
};

async function standing(): Promise<Standing> {
  const setup = await setUp(['deposit', 'invoice', 'unclear', 'reminder', 'sent'].map(mail));
  const offered = await begin(setup);
  const handed = Object.fromEntries(Object.entries(setup.ids).map(([label, message]) => [label, offered.find((one) => one.id === message)!]));
  const agent = newAgent();
  const deposit = await run(setup.door, sorter, 'sort_record', inputFor(agent, handed.deposit!));
  const fence = (deposit.matter as Matter).id;
  agent.matters.set('fence', fence);
  const invoice = await run(setup.door, sorter, 'sort_record', inputFor(agent, handed.invoice!));
  const stone = (invoice.matter as Matter).id;
  agent.matters.set('stone', stone);
  assert.equal((await run(setup.door, sorter, 'sort_record', inputFor(agent, handed.unclear!))).outcome, 'held');
  const [onIt] = await rows<{ id: string; person: string }>(setup, "SELECT id, person FROM links WHERE kind = 'person' AND matter = ?", fence);
  return { setup, run: (await runs(setup))[0]!.id, agent, handed, fence, stone, messageLink: String(deposit.link), personLink: onIt!.id, person: onIt!.person, made: {} };
}

// One call of one operation, on a standing sort: who makes it, what is done
// first, what it is given, the answer that shows it did its work, and whether
// it changes a row of what a run was offered or the outcome of a message.
type Probe = {
  operation: string;
  why?: string;
  caller?: Caller | ((it: Standing) => Promise<Caller>);
  // A probe that changes the sort gets a standing sort of its own.
  own?: true;
  first?: (it: Standing) => Promise<void>;
  input?: (it: Standing) => Record<string, unknown> | Promise<Record<string, unknown>>;
  result: string;
  changes: boolean;
  unchangedRun?: true;
  check?: (answer: Answer, it: Standing) => void | Promise<void>;
};

// The run is stopped, and its sorter opens another.
async function nextRun(it: Standing): Promise<void> {
  assert.equal((await run(it.setup.door, you, 'sort_stop')).result, 'receipt');
  assert.equal((await run(it.setup.door, sorter, 'sort_start')).result, 'started');
}

async function agentSwitchOff(it: Standing): Promise<Record<string, unknown>> {
  const { agents } = await run(it.setup.door, you, 'agent_list');
  const [agent] = agents as { id: string }[];
  assert.ok(agent);
  return { agent: agent.id, on: false };
}

async function callOnFixtureLine(it: Standing): Promise<{ line: string; provider_id: string; direction: string; happened_at: string }> {
  const pairing = await run(it.setup.door, you, 'capture_pair_start', { name: 'Fixture feeder', kind: 'feeder' });
  assert.equal(pairing.result, 'pair_this');
  return { line: String(pairing.line), provider_id: 'fixture-call', direction: 'in', happened_at: new Date().toISOString() };
}

async function sortFixtureCall(it: Standing, outcome: 'no_action' | 'linked'): Promise<void> {
  const fields = await callOnFixtureLine(it);
  it.made.callLine = fields.line;
  const added = await run(it.setup.door, you, 'call_add', fields);
  assert.equal(added.result, 'added');
  assert.equal((await run(it.setup.door, sorter, 'sort_next')).result, 'messages');
  const recorded = await run(it.setup.door, sorter, 'sort_record', {
    message: added.message, outcome, call_revision: 0,
    ...(outcome === 'linked' ? { matter: it.fence, quote: 'Fixture quote', sender: 'Fixture caller' } : {}),
  });
  assert.equal(recorded.result, 'recorded');
}

function firstTranscript(it: Standing): Record<string, unknown> {
  return { line: it.made.callLine, provider_id: 'fixture-call', revision: 1, part: 1, last: true, words: 'Fixture words', words_by: 'Fixture source' };
}

// Projects, goals and their dated steps, and a matter put on a project, write
// plans' and links' own rows only: never what a run was offered, a message's
// outcome or the open run. Each is called as its level allows: the person for
// a change, a Read agent for a read, and a Prepare agent for a suggestion.
type PlanKind = 'project' | 'goal';
type Listed = { id: string; version: number; name: string; state: string };
type StepRow = { id: string; version: number; title: string; state: string };

// The open project or goal of that kind, as the list gives it.
async function onlyPlan(it: Standing, kind: PlanKind): Promise<Listed> {
  const listed = await run(it.setup.door, reader, `${kind}_list`);
  assert.equal(listed.result, 'listed');
  const [plan] = listed[`${kind}s`] as Listed[];
  assert.ok(plan, `an open ${kind}`);
  return plan;
}

// The project's step in that state, as project_get gives it.
async function stepIn(it: Standing, state: string): Promise<StepRow> {
  const project = await onlyPlan(it, 'project');
  const got = await run(it.setup.door, reader, 'project_get', { project: project.id });
  const step = (got.steps as StepRow[]).find((one) => one.state === state);
  assert.ok(step, `a ${state} step`);
  return step;
}

const PLAN_PROBES: readonly Probe[] = [
  { operation: 'project_create', input: () => ({ name: 'Harbor Street fit-out' }), result: 'created', changes: false },
  { operation: 'project_list', caller: reader, result: 'listed', changes: false },
  { operation: 'project_get', caller: reader, input: async (it) => ({ project: (await onlyPlan(it, 'project')).id }), result: 'project', changes: false },
  {
    operation: 'project_edit',
    input: async (it) => {
      const { id, version } = await onlyPlan(it, 'project');
      return { project: id, name: 'Harbor Street fit-out, phase two', version };
    },
    result: 'changed',
    changes: false,
  },
  { operation: 'goal_create', input: () => ({ name: 'Close the quarter tidy' }), result: 'created', changes: false },
  { operation: 'goal_list', caller: reader, result: 'listed', changes: false },
  { operation: 'goal_get', caller: reader, input: async (it) => ({ goal: (await onlyPlan(it, 'goal')).id }), result: 'goal', changes: false },
  {
    operation: 'goal_edit',
    input: async (it) => {
      const { id, version } = await onlyPlan(it, 'goal');
      return { goal: id, name: 'Close the quarter neatly', version };
    },
    result: 'changed',
    changes: false,
  },
  {
    operation: 'step_add',
    input: async (it) => ({ plan: (await onlyPlan(it, 'project')).id, title: 'Order the counter tops', due: '2026-12-14' }),
    result: 'added',
    changes: false,
  },
  {
    operation: 'step_edit',
    input: async (it) => {
      const { id, version } = await stepIn(it, 'open');
      return { step: id, title: 'Order the quartz counter tops', due: '2026-12-15', version };
    },
    result: 'changed',
    changes: false,
  },
  { operation: 'step_complete', input: async (it) => ({ step: (await stepIn(it, 'open')).id }), result: 'done', changes: false },
  {
    operation: 'step_suggest',
    caller: sorter,
    input: async (it) => ({ plan: (await onlyPlan(it, 'project')).id, title: 'Confirm the delivery window', due: '2026-12-10' }),
    result: 'suggested',
    changes: false,
  },
  {
    operation: 'step_accept',
    input: async (it) => {
      const { id, version } = await stepIn(it, 'suggested');
      return { step: id, version };
    },
    result: 'accepted',
    changes: false,
  },
  {
    operation: 'step_suggest',
    why: 'a second suggestion, which the person declines',
    caller: sorter,
    input: async (it) => ({ plan: (await onlyPlan(it, 'project')).id, title: 'Check the sink cut-out', due: '2026-12-12' }),
    result: 'suggested',
    changes: false,
  },
  {
    operation: 'step_decline',
    input: async (it) => {
      const { id, version } = await stepIn(it, 'suggested');
      return { step: id, version };
    },
    result: 'declined',
    changes: false,
  },
  { operation: 'link_set_project', input: async (it) => ({ matter: it.fence, project: (await onlyPlan(it, 'project')).id }), result: 'project_set', changes: false },
  { operation: 'link_matter_project', caller: reader, input: (it) => ({ matter: it.fence }), result: 'project', changes: false },
  { operation: 'link_project_matters', caller: reader, input: async (it) => ({ project: (await onlyPlan(it, 'project')).id }), result: 'matters', changes: false },
  {
    operation: 'link_remove_project',
    input: async (it) => {
      const linked = await run(it.setup.door, reader, 'link_matter_project', { matter: it.fence });
      return { link: (linked.link as { id: string }).id };
    },
    result: 'removed',
    changes: false,
  },
  {
    operation: 'project_close',
    input: async (it) => {
      const { id, version } = await onlyPlan(it, 'project');
      return { project: id, version };
    },
    result: 'closed',
    changes: false,
  },
  {
    operation: 'goal_close',
    input: async (it) => {
      const { id, version } = await onlyPlan(it, 'goal');
      return { goal: id, version };
    },
    result: 'closed',
    changes: false,
  },
];

async function signedInOwner({ setup, made }: Parameters<Exclude<Probe['caller'], Caller | undefined>>[0]): Promise<Caller> {
  const { answer, session } = await setup.door.run(nobody, 'sign_in', { password: made.password });
  assert.equal(answer.result, 'signed_in');
  assert.ok(session !== undefined && 'begin' in session);
  const { caller } = await setup.access.identify({ session: session.begin, token: null }, setup.clock.now);
  assert.equal(caller.kind, 'you');
  return caller;
}

const PROBES: readonly Probe[] = [
  // What is not sorting's, one after another on one standing sort.
  { operation: 'whoami', result: 'you', changes: false },
  { operation: 'agent_create', input: () => ({ name: 'another', level: 'read' }), result: 'created', changes: false },
  { operation: 'agent_list', result: 'listed', changes: false },
  {
    operation: 'agent_set',
    why: 'without a standing session',
    input: agentSwitchOff,
    result: 'not_signed_in',
    changes: false,
  },
  // The capture device and its line are independent of a sort.
  { operation: 'capture_pair_start', input: () => ({ name: 'A made-up phone', kind: 'phone' }), result: 'pair_this', changes: false },
  { operation: 'capture_pair_finish', input: () => ({ code: 'not a code' }), result: 'refused', changes: false },
  { operation: 'capture_list', result: 'listed', changes: false },
  {
    operation: 'capture_report',
    own: true,
    caller: async ({ setup }) => {
      const { session } = await setup.door.run(nobody, 'password_set', { code: setup.setupCode, password: madeUp('password') });
      assert.ok(session && 'begin' in session);
      return (await setup.access.identify({ session: session.begin, token: null })).caller;
    },
    input: async ({ setup }) => {
      const started = await run(setup.door, you, 'capture_pair_start', { name: 'Fixture report target', kind: 'phone' });
      assert.equal(started.result, 'pair_this');
      return { device: (started.device as { id: string }).id, app_version: '1.2.3', queue: 0, repaired: 0 };
    },
    result: 'noted',
    changes: false,
  },
  { operation: 'capture_status', caller: reader, result: 'status', changes: false },
  { operation: 'line_list', caller: reader, result: 'listed', changes: false },
  {
    operation: 'line_set',
    input: async (it) => ({ line: ((await run(it.setup.door, reader, 'line_list')).lines as { id: string }[])[0]!.id, label: 'Renamed line' }),
    result: 'changed',
    changes: false,
  },
  {
    operation: 'text_add',
    own: true,
    input: async (it) => ({
      line: String((await run(it.setup.door, you, 'capture_pair_start', { name: 'Fixture phone', kind: 'phone' })).line),
      via: 'sms', provider_id: 'fixture-text', happened_at: new Date().toISOString(), direction: 'in',
      with: 'Fixture sender', words: 'Fixture text', attachments: 0,
    }),
    result: 'added',
    changes: false,
  },
  { operation: 'call_add', own: true, input: callOnFixtureLine, result: 'added', changes: false },
  { operation: 'call_list', caller: sorter, result: 'listed', changes: false },
  { operation: 'call_get', caller: sorter, input: () => ({ message: 'unknown' }), result: 'unknown_call', changes: false },
  {
    operation: 'call_words_add',
    why: 'the first transcript arrives after no action',
    own: true,
    first: (it) => sortFixtureCall(it, 'no_action'),
    input: firstTranscript,
    result: 'words_added',
    changes: true,
  },
  {
    operation: 'call_words_add',
    why: 'the first transcript arrives on a linked call',
    own: true,
    first: (it) => sortFixtureCall(it, 'linked'),
    input: firstTranscript,
    result: 'words_added',
    changes: false,
  },
  // Reading texts back reads kept words only: no offer and no outcome moves.
  { operation: 'text_threads', caller: sorter, result: 'listed', changes: false },
  {
    operation: 'text_thread',
    caller: sorter,
    input: async (it) => ({ line: ((await run(it.setup.door, reader, 'line_list')).lines as { id: string }[])[0]!.id, thread: 'fixture-thread' }),
    result: 'unknown_thread',
    changes: false,
  },
  {
    operation: 'capture_set',
    input: async (it) => ({ device: ((await run(it.setup.door, you, 'capture_list')).devices as { id: string }[])[0]!.id, on: false }),
    result: 'changed',
    changes: false,
  },
  {
    operation: 'capture_remove',
    input: async (it) => ({ device: ((await run(it.setup.door, you, 'capture_list')).devices as { id: string }[])[0]!.id }),
    result: 'removed',
    changes: false,
  },
  { operation: 'activity_list', result: 'listed', changes: false },
  { operation: 'settings_get', result: 'settings', changes: false },
  { operation: 'settings_set', input: () => ({ handover_level: 'reference' }), result: 'changed', changes: false },
  { operation: 'settings_set', why: 'the mail signature', input: () => ({ mail_signature: 'Kind regards' }), result: 'changed', changes: false },
  { operation: 'brief_list', result: 'brief', changes: false },
  { operation: 'brief_authority_list', result: 'listed', changes: false },
  {
    operation: 'brief_authority_set',
    input: async (it) => {
      const created = await run(it.setup.door, you, 'agent_create', { name: 'Fixture Brief authority target', level: 'read' });
      assert.equal(created.result, 'created');
      return { agent: (created.agent as { id: string }).id, allowed: true, revision: 0 };
    },
    result: 'saved',
    changes: false,
  },
  { operation: 'matter_get', input: (it) => ({ matter: it.fence }), result: 'matter', changes: false },
  { operation: 'matter_search', input: () => ({ words: 'fence' }), result: 'found', changes: false },
  {
    operation: 'matter_edit',
    input: async (it) => ({ matter: it.fence, version: ((await run(it.setup.door, you, 'matter_get', { matter: it.fence })).matter as Matter).version, notes: 'A note.' }),
    result: 'changed',
    changes: false,
  },
  { operation: 'matter_set_state', input: (it) => ({ matter: it.fence, to: 'waiting' }), result: 'changed', changes: false },
  { operation: 'matter_done', input: async (it) => ({ matter: it.fence,
    version: ((await run(it.setup.door, you, 'matter_get', { matter: it.fence })).matter as Matter).version }), result: 'changed', changes: false },
  { operation: 'matter_undo_done', input: async (it) => ({ matter: it.fence,
    done_version: ((await run(it.setup.door, you, 'matter_get', { matter: it.fence })).matter as Matter).version }), result: 'changed', changes: false },
  { operation: 'link_move_message', input: (it) => ({ link: it.messageLink, to: it.stone }), result: 'moved', changes: false },
  { operation: 'link_accept_person', input: (it) => ({ link: it.personLink }), result: 'accepted', changes: false },
  { operation: 'link_remove_person', input: (it) => ({ link: it.personLink }), result: 'removed', changes: false },
  // The saved views and the person's fields read and write brief's own rows only.
  { operation: 'view_list', result: 'listed', changes: false },
  { operation: 'view_save', input: () => ({ name: 'A view', layout: '{"columns":[],"sort":[],"group":""}' }), result: 'saved', changes: false },
  {
    operation: 'view_remove',
    input: async (it) => {
      const [view] = (await run(it.setup.door, you, 'view_list')).views as { id: string; version: number }[];
      return { view: view!.id, version: view!.version };
    },
    result: 'removed',
    changes: false,
  },
  { operation: 'field_list', result: 'listed', changes: false },
  { operation: 'field_add', input: () => ({ name: 'Budget', type: 'number' }), result: 'added', changes: false },
  {
    operation: 'field_change',
    input: async (it) => {
      const [field] = (await run(it.setup.door, you, 'field_list')).fields as { id: string; version: number }[];
      return { field: field!.id, version: field!.version, name: 'Cost' };
    },
    result: 'changed',
    changes: false,
  },
  {
    operation: 'matter_field_set',
    input: async (it) => {
      const [field] = (await run(it.setup.door, you, 'field_list')).fields as { id: string; version: number }[];
      const { version } = (await run(it.setup.door, you, 'matter_get', { matter: it.fence })).matter as Matter;
      return { matter: it.fence, version, field: field!.id, field_version: field!.version, value: '12' };
    },
    result: 'changed',
    changes: false,
  },
  { operation: 'person_get', input: (it) => ({ person: it.person }), result: 'person', changes: false },
  {
    operation: 'person_list', own: true, input: () => ({ size: 100 }), result: 'listed', changes: false, unchangedRun: true,
    check(answer, { person }) {
      assert.ok((answer.people as { id: string }[]).some(({ id }) => id === person));
      assert.equal(answer.next, null);
    },
  },
  {
    operation: 'person_directory_prepare', own: true, result: 'ready', changes: false, unchangedRun: true,
    async first({ setup, person }) {
      await setup.database.prepare('UPDATE people_directory SET name_key = NULL WHERE id = ?').bind(person).run();
      assert.equal((await run(setup.door, you, 'person_list')).result, 'preparation_needed');
    },
    async check(answer, { setup, person }) {
      assert.equal(answer.prepared, 1);
      const listed = await run(setup.door, you, 'person_list');
      assert.equal(listed.result, 'listed');
      assert.ok((listed.people as { id: string }[]).some(({ id }) => id === person));
    },
  },
  {
    operation: 'person_history', own: true, caller: reader, input: ({ person }) => ({ person, size: 100 }),
    result: 'listed', changes: false, unchangedRun: true,
    async first({ setup, personLink }) {
      assert.equal((await run(setup.door, you, 'link_accept_person', { link: personLink })).result, 'accepted');
    },
    check(answer, { fence, person, handed }) {
      assert.deepEqual(answer.person, { id: person, confirmed: 'no' });
      assert.equal(answer.coverage, 'linked_history');
      assert.ok((answer.history as { matter: { id: string }; message: string | null }[]).some(
        ({ matter, message }) => matter.id === fence && message === handed.deposit!.id,
      ));
    },
  },
  // A person's ways to reach them are independent of a sort.
  { operation: 'person_find', input: () => ({ reach: '(360) 555-0142' }), result: 'found', changes: false },
  { operation: 'person_add', input: () => ({ name: 'A made-up person' }), result: 'added', changes: false },
  { operation: 'person_reach_add', input: (it) => ({ person: it.person, value: '(360) 555-0142' }), result: 'added', changes: false },
  { operation: 'person_reach_list', input: (it) => ({ person: it.person }), result: 'listed', changes: false },
  {
    operation: 'person_reach_remove',
    input: async (it) => {
      const [reach] = (await run(it.setup.door, you, 'person_reach_list', { person: it.person })).reach as { id: string }[];
      return { person: it.person, reach: reach!.id };
    },
    result: 'removed',
    changes: false,
  },
  // Contact suggestions write people's own rows only: an agent suggests, and
  // the person accepts or dismisses.
  { operation: 'contact_suggest', caller: sorter, input: () => ({ name: 'Made-up Jordan Fixture', reach: '(360) 555-0161\njordan@example.com' }), result: 'suggested', changes: false },
  // A paired phone's suggestion, here made by the person, who may call it too.
  { operation: 'contact_suggest_in', input: () => ({ name: 'Made-up Avery Fixture', reach: '(360) 555-0164' }), result: 'suggested', changes: false },
  { operation: 'contact_suggestion_list', result: 'listed', changes: false },
  {
    operation: 'contact_suggestion_accept',
    input: async (it) => {
      const made = await run(it.setup.door, sorter, 'contact_suggest', { name: 'Made-up Riley Fixture', reach: '(360) 555-0162' });
      return { suggestion: (made.suggestion as { id: string }).id, to: 'new_person' };
    },
    result: 'accepted',
    changes: false,
  },
  {
    operation: 'contact_suggestion_dismiss',
    input: async (it) => {
      const made = await run(it.setup.door, sorter, 'contact_suggest', { name: 'Made-up Casey Fixture', reach: '(360) 555-0163' });
      return { suggestion: (made.suggestion as { id: string }).id };
    },
    result: 'dismissed',
    changes: false,
  },
  ...PLAN_PROBES,
  { operation: 'password_set', caller: nobody, input: (it) => ({ code: it.setup.setupCode, password: (it.made.password = madeUp('password')) }), result: 'set', changes: false },
  { operation: 'sign_in', caller: nobody, input: (it) => ({ password: it.made.password }), result: 'signed_in', changes: false },
  {
    operation: 'agent_set',
    why: 'with the person signed in',
    caller: signedInOwner,
    input: agentSwitchOff,
    result: 'changed',
    changes: false,
  },
  { operation: 'sign_out', result: 'signed_out', changes: false },

  // Sorting's own, each on a standing sort of its own.
  { operation: 'sort_status', own: true, caller: reader, result: 'status', changes: false },
  { operation: 'sort_start', why: 'picked up', own: true, caller: sorter, result: 'resumed', changes: false },
  {
    operation: 'sort_next',
    why: 'handed a message that was noticed after the call began',
    own: true,
    caller: sorter,
    first: async (it) => void (await loadMails(it.setup.database, [LATER.landed], it.setup.clock.now, new Date(it.setup.clock.now.getTime() + 10 * 60_000))),
    result: 'messages',
    changes: true,
  },
  {
    operation: 'sort_next',
    why: 'a message that could not be read',
    own: true,
    caller: sorter,
    first: async (it) => void it.setup.failing.add((await loadMails(it.setup.database, [LATER.landed], it.setup.clock.now)).landed!),
    result: 'messages',
    changes: true,
  },
  {
    operation: 'sort_next',
    why: 'a message found gone',
    own: true,
    caller: sorter,
    first: async (it) => void (await loadGoneMessage(it.setup.database, WORK, it.setup.clock.now)),
    result: 'messages',
    changes: true,
  },
  {
    operation: 'sort_next',
    why: 'nothing left',
    own: true,
    caller: sorter,
    first: async (it) => {
      for (const label of ['reminder', 'sent']) {
        assert.equal((await run(it.setup.door, sorter, 'sort_record', { message: it.handed[label]!.id, outcome: 'no_action' })).result, 'recorded');
      }
    },
    result: 'none_left',
    changes: false,
  },
  { operation: 'sort_record', why: 'no action', own: true, caller: sorter, input: (it) => ({ message: it.handed.reminder!.id, outcome: 'no_action' }), result: 'recorded', changes: true },
  { operation: 'sort_record', why: 'held', own: true, caller: sorter, input: (it) => ({ message: it.handed.reminder!.id, outcome: 'held', reason: 'Not sure.' }), result: 'recorded', changes: true },
  { operation: 'sort_record', why: 'linked', own: true, caller: sorter, input: (it) => inputFor(it.agent, it.handed.reminder!), result: 'recorded', changes: true },
  { operation: 'sort_record', why: 'a message the run was not handed', own: true, caller: sorter, input: () => ({ message: 'abcdef0123456789', outcome: 'no_action' }), result: 'not_in_run', changes: false },
  { operation: 'sort_finish', own: true, caller: sorter, result: 'receipt', changes: false },
  { operation: 'sort_stop', own: true, result: 'receipt', changes: false },
  { operation: 'sort_receipt', own: true, caller: reader, first: nextRun, input: (it) => ({ run: it.run }), result: 'receipt', changes: false },
  { operation: 'held_list', own: true, caller: reader, result: 'listed', changes: false },
  { operation: 'held_release', why: 'held in the run that is open', own: true, input: (it) => ({ message: it.handed.unclear!.id }), result: 'released', changes: true },
  { operation: 'held_release', why: 'held in an earlier run', own: true, first: nextRun, input: (it) => ({ message: it.handed.unclear!.id }), result: 'released', changes: true },
  // The account operations. On this install they are refused or find nothing:
  // it has no key and no Google. What keeps them from a run's offers is that
  // connections reads and writes no other part's rows.
  {
    operation: 'account_connect_start',
    input: () => ({ label: 'Work', client_id: '1234567890-madeup.apps.googleusercontent.com', client_secret: 'made-up-secret' }),
    result: 'no_key',
    changes: false,
  },
  { operation: 'account_connect_finish', input: () => ({ state: 'a'.repeat(43), code: 'made-up-code' }), result: 'refused', changes: false },
  { operation: 'account_list', result: 'listed', changes: false },
  { operation: 'account_disconnect', input: () => ({ account: 'ffffffffffffffff' }), result: 'unknown_account', changes: false },
  { operation: 'contacts_status', caller: signedInOwner, result: 'not_granted', changes: false },
  { operation: 'contacts_preview', caller: signedInOwner, result: 'not_granted', changes: false },
  { operation: 'contacts_stage', caller: signedInOwner, input: () => ({ preview: 'made-up-ticket' }), result: 'not_granted', changes: false },
  { operation: 'contacts_disconnect', caller: signedInOwner, result: 'contacts_disconnected', changes: false },
  // No mailbox is connected here, so a check looks at none. That a check
  // notices mail and changes no run is sources' test of a check racing a sort.
  { operation: 'mail_check', result: 'checked', changes: false, why: 'with no mailbox connected' },
  // This install has no key, so the message's mailbox cannot be opened. That
  // marking a message gone changes no run is sources' own test of a mark.
  { operation: 'source_open', input: (it) => ({ message: it.handed.reminder!.id }), result: 'not_reachable', changes: false, why: 'with no way to reach its mailbox' },
  // The Mail tab's reads hand the door no write. An unknown mailbox is all
  // they can be given here; that a read of a real one writes nothing is
  // sources' own test.
  { operation: 'mail_labels', input: () => ({ account: 'ffffffffffffffff' }), result: 'unknown_account', changes: false },
  { operation: 'mail_changes', input: () => ({ account: 'ffffffffffffffff' }), result: 'unknown_account', changes: false },
  { operation: 'mail_list', input: () => ({ account: 'ffffffffffffffff', place: 'primary' }), result: 'unknown_account', changes: false },
  { operation: 'thread_get', input: () => ({ account: 'ffffffffffffffff', thread: 'abc123' }), result: 'unknown_account', changes: false },
  { operation: 'attachment_get', input: () => ({ account: 'ffffffffffffffff', message: 'abc123', part: '1' }), result: 'unknown_account', changes: false },
  { operation: 'attachment_allow', input: () => ({ account: 'ffffffffffffffff', message: 'abc123', part: '1', agent: '1111111111111111', expires_at: '2099-01-01T00:00:00.000Z' }), result: 'not_allowed', changes: false },
  { operation: 'attachment_permissions', caller: signedInOwner, result: 'listed', changes: false },
  { operation: 'attachment_read_allowed', input: () => ({ permission: '1111111111111111' }), result: 'not_allowed', changes: false },
  { operation: 'attachment_revoke', input: () => ({ permission: '1111111111111111' }), result: 'unknown_permission', changes: false },
  { operation: 'matter_by_thread', input: () => ({ account: 'ffffffffffffffff', threads: 'abc123' }), result: 'found', changes: false },
  { operation: 'reply_context', input: (it) => ({ matter: it.fence, version: 2_000_000, link: '1111111111111111', source: '2222222222222222' }), result: 'changed_since', changes: false },
  // Hosted SMS is off in this install.
  { operation: 'text_send_preview', input: () => ({ origin: 'conversation', line: 'fixture-line', thread: 'fixture-thread' }), result: 'unavailable', changes: false },
  { operation: 'text_draft_get', input: () => ({ key: 'a'.repeat(64) }), result: 'unavailable', changes: false },
  { operation: 'text_draft_discard', input: () => ({ id: 'fixture-draft', version: 1, digest: 'a'.repeat(64) }), result: 'unavailable', changes: false },
  {
    operation: 'text_draft_save',
    input: () => ({
      line: 'fixture-line', phone: 'fixture-phone', sender_binding: 'fixture-binding', to: '+13605550161',
      revision: 'fixture-revision', origin: 'conversation', thread: 'fixture-thread', text: 'A made-up reply',
    }),
    result: 'unavailable',
    changes: false,
  },
  { operation: 'text_send', input: () => ({ id: 'fixture-draft', version: 1, digest: 'a'.repeat(64), confirm: true }), result: 'unavailable', changes: false },
  { operation: 'text_send_status', input: () => ({ intent: '0123456789abcdef' }), result: 'unavailable', changes: false },
  {
    operation: 'text_send_resolve',
    input: () => ({
      intent: '0123456789abcdef', version: 1, digest: 'a'.repeat(64), key: 'b'.repeat(64),
      approval_id: 'fixture-approval', approval: 'text_send',
    }),
    result: 'unavailable',
    changes: false,
  },
  { operation: 'text_send_origin', input: () => ({ intent: '0123456789abcdef' }), result: 'unavailable', changes: false },
  { operation: 'text_send_attempt_status', input: () => ({ intent: '0123456789abcdef' }), result: 'unavailable', changes: false },
  { operation: 'text_send_cancel', input: () => ({ intent: '0123456789abcdef' }), result: 'unavailable', changes: false },
  // Organising mail changes Gmail, never a run or an outcome: a change that
  // moves a conversation is noticed by the next mail check, as any is.
  { operation: 'mail_change', input: () => ({ account: 'ffffffffffffffff', threads: 'abc123', change: 'archive' }), result: 'unknown_account', changes: false },
  // Drafts use Gmail and the door's own bookkeeping. The successful paths
  // use no sorting rows and are covered by the effects tests.
  { operation: 'draft_get', input: () => ({ account: 'ffffffffffffffff', draft: 'r-1' }), result: 'unknown_account', changes: false },
  { operation: 'draft_save', input: () => ({ account: 'ffffffffffffffff', kind: 'new', to: '', text: '' }), result: 'unknown_account', changes: false },
  { operation: 'draft_discard', input: () => ({ account: 'ffffffffffffffff', draft: 'r-1' }), result: 'unknown_account', changes: false },
  // A send uses Gmail and effects' own claim row, never a sorting row. Its
  // paths that reach Gmail are covered by the effects tests.
  { operation: 'mail_send', input: () => ({ account: 'ffffffffffffffff', draft: 'r-1', version: 'v-1' }), result: 'unknown_account', changes: false },
  { operation: 'send_status', input: () => ({ account: 'ffffffffffffffff', draft: 'r-1' }), result: 'no_send', changes: false },
  { operation: 'send_withdraw', input: () => ({ account: 'ffffffffffffffff', draft: 'r-1' }), result: 'no_send', changes: false },
  { operation: 'send_cancel', input: () => ({ account: 'ffffffffffffffff', draft: 'r-1' }), result: 'cancelled', changes: false },
  { operation: 'agent_mail_get', input: () => ({ account: 'ffffffffffffffff' }), result: 'mail_account_unavailable', changes: false },
  { operation: 'agent_mail_set', input: () => ({ account: 'ffffffffffffffff', mode: 'never', policy_revision: 0 }), result: 'mail_account_unavailable', changes: false },
  { operation: 'agent_mail_approval', input: () => ({ account: 'ffffffffffffffff', draft: 'r-1', version: 'v-1', policy_revision: 0, approved: true }), result: 'mail_account_unavailable', changes: false },
  // Preparing and discarding a reply write only effects' own row. Supply a
  // local mailbox standing so the successful calls exercise those writes.
  {
    operation: 'action_prepare', caller: sorter,
    first: async ({ setup }) => {
      const at = setup.clock.now.toISOString();
      await setup.database.prepare(`INSERT INTO connections_accounts (id, provider_id, label, address, state, state_at, setup, sign_in, version, made_at, can_change)
        VALUES ('0123456789abcdef', 'synthetic-preparation', 'Preparation test', 'prepare@example.test', 'connected', ?, 'v1.fake.setup', 'v1.fake.grant', 1, ?, 1)`).bind(at, at).run();
    },
    input: () => ({ account: '0123456789abcdef', thread: 'proposal-thread', message: 'proposal-parent', kind: 'reply', words: 'Synthetic reply.' }),
    result: 'prepared', changes: false,
  },
  { operation: 'action_list', caller: reader, result: 'listed', changes: false },
  {
    operation: 'action_get', caller: sorter,
    input: async ({ setup, made }) => {
      const listed = await run(setup.door, reader, 'action_list', { account: '0123456789abcdef', thread: 'proposal-thread' });
      const [action] = listed.actions as string[];
      assert.ok(action);
      return { action: (made.prepared = action) };
    },
    result: 'action', changes: false,
  },
  { operation: 'action_discard', input: ({ made }) => ({ action: made.prepared }), result: 'discarded', changes: false },
  // A calendar proposal writes only effects' own rows, and its add only the
  // pretend calendar: never a sorting row. Each probe does its whole work.
  { operation: 'event_propose', caller: sorter, input: (it) => calendarProposal(it.fence), result: 'proposed', changes: false },
  { operation: 'event_list', caller: reader, input: ({ fence }) => ({ matter: fence }), result: 'listed', changes: false },
  {
    operation: 'event_get', caller: sorter,
    input: async ({ setup, fence, made }) => {
      const [proposal] = (await run(setup.door, reader, 'event_list', { matter: fence })).proposals as string[];
      assert.ok(proposal);
      return { proposal: (made.event = proposal) };
    },
    result: 'proposal', changes: false,
  },
  { operation: 'event_edit', input: ({ made }) => ({ proposal: made.event, version: 1, title: 'Owner title' }), result: 'edited', changes: false },
  { operation: 'event_add', input: ({ made }) => ({ proposal: made.event, version: 2 }), result: 'added', changes: false },
  { operation: 'event_status', input: ({ made }) => ({ proposal: made.event }), result: 'added', changes: false },
  {
    operation: 'github_issue_create',
    input: ({ fence }) => ({ matter: fence, repository: githubDestination.repository, repository_id: githubDestination.id,
      title: 'Synthetic issue title', body: '', confirm: true }),
    result: 'issue_created', changes: false,
  },
  { operation: 'github_issue_status', input: ({ fence }) => ({ matter: fence }), result: 'issue_status', changes: false },
  { operation: 'github_issue_inventory', input: () => ({ repository_id: githubDestination.id }), result: 'issue_inventory', changes: false },
  { operation: 'github_issue_link_status', input: ({ fence }) => ({ matter: fence }), result: 'issue_link_status', changes: false },
  { operation: 'github_issue_lookup', input: ({ fence }) => ({ matter: fence }), result: 'issue_unverified', changes: false },
  { operation: 'github_issue_attach', input: ({ fence }) => ({ matter: fence, number: 1, issue_id: 'I_synthetic', confirm: true }), result: 'issue_already_attached', changes: false },
  { operation: 'github_issue_read', input: ({ fence }) => ({ matter: fence }), result: 'issue_stale', changes: false },
  { operation: 'github_issue_update', input: ({ fence }) => ({ matter: fence, state: 'closed', confirm: true }), result: 'issue_stale', changes: false },
  { operation: 'github_issue_edit_details', input: ({ fence }) => ({ matter: fence, issue_id: 'I_synthetic',
    original_title: 'Synthetic issue title', title: 'Renamed', confirm: true }), result: 'issue_stale', changes: false },
  { operation: 'github_issue_member_choices', input: ({ fence }) => ({ matter: fence, issue_id: 'I_synthetic',
    collection: 'assignees', action: 'add' }), result: 'issue_member_unavailable', changes: false },
  { operation: 'github_issue_change_member', input: ({ fence }) => ({ matter: fence, issue_id: 'I_synthetic',
    collection: 'assignees', action: 'add', node: 'U_anja', name: 'anja-sample', confirm: true }), result: 'issue_member_unavailable', changes: false },
  { operation: 'github_issue_comment', input: ({ fence }) => ({ matter: fence, body: 'Synthetic comment', confirm: true }), result: 'issue_unverified', changes: false },
  { operation: 'github_issue_propose', input: ({ stone }) => ({ matter: stone, title: 'Proposed issue title', body: 'Short shared summary.' }), result: 'proposed', changes: false },
  { operation: 'github_issue_proposal_list', input: ({ stone }) => ({ matter: stone }), result: 'listed', changes: false },
  {
    operation: 'github_issue_proposal_get',
    input: async ({ setup, stone, made }) => {
      const [proposal] = (await run(setup.door, you, 'github_issue_proposal_list', { matter: stone })).proposals as string[];
      assert.ok(proposal);
      return { proposal: (made.issueProposal = proposal) };
    },
    result: 'proposal', changes: false,
  },
  { operation: 'github_issue_proposal_edit', input: ({ made }) => ({ proposal: made.issueProposal, version: 1, title: 'Updated issue title' }), result: 'edited', changes: false },
  { operation: 'github_issue_proposal_dismiss', input: ({ made }) => ({ proposal: made.issueProposal }), result: 'dismissed', changes: false },
  {
    operation: 'github_issue_proposal_approve',
    input: async ({ setup, stone }) => {
      const proposed = await run(setup.door, you, 'github_issue_propose', { matter: stone, title: 'Approved issue title', body: 'Shared text.' });
      assert.equal(proposed.result, 'proposed');
      return { proposal: proposed.proposal, version: 1, repository: githubDestination.repository, repository_id: githubDestination.id, confirm: true };
    },
    result: 'issue_created', changes: false,
  },
  {
    operation: 'event_dismiss',
    input: async ({ setup, stone }) => ({ proposal: (await run(setup.door, sorter, 'event_propose', calendarProposal(stone))).proposal }),
    result: 'dismissed', changes: false,
  },
  // Valid v2 phone calls also leave the open run alone when Hosted SMS is off.
  { operation: 'text_send_pending', input: () => ({ protocol: 2 }), result: 'unavailable', changes: false },
  { operation: 'text_send_read', input: () => ({ protocol: 2, intent: 'fixtureintent', attempt: 'fixtureattempt' }), result: 'unavailable', changes: false },
  {
    operation: 'text_send_claim',
    input: () => ({ protocol: 2, intent: 'fixtureintent', attempt: 'fixtureattempt', digest: 'a'.repeat(64), part_count: 1 }),
    result: 'unavailable',
    changes: false,
  },
  { operation: 'text_send_settle', input: () => ({ protocol: 2, intent: 'fixtureintent', attempt: 'fixtureattempt' }), result: 'unavailable', changes: false },
  { operation: 'text_send_disposition', input: () => ({ protocol: 2, intent: 'fixtureintent', attempt: 'fixtureattempt' }), result: 'unavailable', changes: false },
  // Proposal operations also observe the Hosted SMS setting.
  { operation: 'text_action_prepare', input: () => ({ origin: 'conversation', text: 'A fixture idea.' }), result: 'unavailable', changes: false },
  { operation: 'text_action_list', result: 'unavailable', changes: false },
  { operation: 'text_action_get', input: () => ({ action: '00000000-0000-4000-8000-000000000000' }), result: 'unavailable', changes: false },
  { operation: 'text_action_decide', input: () => ({ action: '00000000-0000-4000-8000-000000000000', digest: 'a'.repeat(64), version: 1, decision: 'approve' }), result: 'unavailable', changes: false },
];

const CALENDAR_ACCOUNT = '0123456789abcdef';
function calendarProposal(matter: string): Record<string, unknown> {
  return { matter, account: CALENDAR_ACCOUNT, calendar: 'primary', title: 'Site walk', start: '2027-03-10T09:00', end: '2027-03-10T10:00', time_zone: 'America/New_York' };
}

test('every operation that changes what a run was offered, or the outcome of a message, moves the open run\'s count of changes and the floor of its end, together', async () => {
  // Every operation in the list is called here. One added later has to be
  // added here too, with a call that makes it do its work: then, if it changes
  // one of those rows without the one write that notes the change, this fails.
  assert.deepEqual([...new Set(PROBES.map((probe) => probe.operation))].sort(), operationList.map((operation) => operation.name).sort());
  const changers = new Set<string>();
  let shared: Standing | undefined;
  for (const probe of PROBES) {
    const about = probe.why === undefined ? probe.operation : `${probe.operation}, ${probe.why}`;
    const it = probe.own ? await standing() : (shared ??= await standing());
    await probe.first?.(it);
    const caller = typeof probe.caller === 'function' ? await probe.caller(it) : probe.caller ?? you;
    minutes(it.setup, 1);
    const called = it.setup.clock.now.toISOString();
    const before = await offeredState(it.setup);
    assert.ok(before.run !== undefined, `${about}: a run is open`);
    const answer = await run(it.setup.door, caller, probe.operation, (await probe.input?.(it)) ?? {});
    assert.equal(answer.result, probe.result, about);
    const afterState = await offeredState(it.setup);
    const touched = touchedBetween(before, afterState);
    assert.equal(touched.length > 0, probe.changes, `${about}: whether it changed a row of what a run was offered, or a message's outcome`);
    if (probe.unchangedRun) assert.deepEqual(afterState.run, before.run, `${about}: the open sort did not move`);
    await probe.check?.(answer, it);
    if (touched.length === 0) {
      continue;
    }
    changers.add(probe.operation);
    const [after] = await rows<OpenRun>(it.setup, 'SELECT id, seq, floor_at, active_at FROM sorting_runs WHERE id = ?', before.run.id);
    assert.ok(after!.seq > before.run.seq, `${about}: the count of changes moved`);
    assert.ok(after!.floor_at > before.run.floor_at, `${about}: the floor moved`);
    assert.ok(after!.floor_at >= called, `${about}: the floor is no earlier than the call`);
    const noticed = await rows<{ noticed_at: string }>(it.setup, `SELECT noticed_at FROM sources_messages WHERE id IN (${touched.map(() => '?').join(', ')})`, ...touched);
    assert.equal(noticed.length, touched.length, about);
    for (const { noticed_at } of noticed) {
      assert.ok(after!.floor_at >= noticed_at, `${about}: the floor is no earlier than ${noticed_at}, when a message it touched was noticed`);
    }
  }
  // The operations that change those rows today.
  assert.deepEqual([...changers].sort(), ['call_words_add', 'held_release', 'sort_next', 'sort_record']);
});

test('projects, goals, their steps and a matter put on a project leave the open run, its offers and every outcome as they were', async () => {
  const it = await standing();
  const before = await offeredState(it.setup);
  assert.ok(before.run !== undefined, 'a run is open');
  for (const probe of PLAN_PROBES) {
    const caller = typeof probe.caller === 'function' ? await probe.caller(it) : probe.caller ?? you;
    minutes(it.setup, 1);
    const answer = await run(it.setup.door, caller, probe.operation, (await probe.input?.(it)) ?? {});
    assert.equal(answer.result, probe.result, probe.why === undefined ? probe.operation : `${probe.operation}, ${probe.why}`);
  }
  const after = await offeredState(it.setup);
  assert.deepEqual(touchedBetween(before, after), []);
  // The open run's count of changes, the floor of its end and when it was last used.
  assert.deepEqual(after.run, before.run);
  // Plans and links kept what was done: a closed project and goal, three steps,
  // one declined, and the matter's project link kept as removed.
  assert.deepEqual((await rows<{ state: string }>(it.setup, 'SELECT state FROM plans ORDER BY kind')).map((row) => row.state), ['closed', 'closed']);
  assert.deepEqual((await rows<{ state: string }>(it.setup, 'SELECT state FROM plans_steps ORDER BY title')).map((row) => row.state), ['declined', 'open', 'done']);
  assert.deepEqual((await rows<{ state: string }>(it.setup, 'SELECT state FROM links_projects WHERE matter = ?', it.fence)).map((row) => row.state), ['removed']);
});

test('one write notes a change to an open run: its count of changes, the floor of its end and when it was last used are written nowhere else', async () => {
  const source = (await readFile(path.join(REPOSITORY, 'modules/sorting/src/sorting.ts'), 'utf8')).replaceAll('\r\n', '\n');
  const helper = source.slice(source.indexOf('function changed('), source.indexOf('// The line of sorting\'s own history'));
  assert.ok(helper.includes("const sets = ['seq = seq + 1', 'floor_at = MAX(floor_at, ?)'];"));
  assert.ok(helper.includes("sets.push('active_at = MAX(active_at, ?)');"));
  for (const column of ['seq = seq', 'floor_at = ', 'active_at = ']) {
    assert.equal(source.split(column).length - 1, 1, `${column} is written in one place`);
  }
  // A run's row is written by that helper, in its two forms, by the write that
  // opens a run and by the write that ends one.
  assert.equal(source.split('UPDATE sorting_runs SET').length - 1, 3);
  assert.equal(source.split('INSERT INTO sorting_runs').length - 1, 1);
  // And the table refuses a run that ends before its floor.
  assert.ok(sortingTables.steps[0]!.includes('CHECK (ended_at IS NULL OR ended_at >= floor_at)'));
  const setup = await setUp([mail('invoice')]);
  await begin(setup);
  const early = new Date(setup.clock.now.getTime() - 60_000).toISOString();
  await assert.rejects(setup.database.prepare("UPDATE sorting_runs SET open = NULL, ended_at = ?, ended = 'stopped', ended_by = 'you', receipt = '{}'").bind(early).run());
});

test('a start whose count of waiting mail went stale is made again: after another sorter sorted everything and finished, it opens no run and says nothing waits', async () => {
  const setup = await setUp([mail('invoice'), mail('survey')]);
  // The first agent's start finds no run open and two messages waiting, and
  // waits just before it lands.
  let landing = setup.hold();
  let starting = run(setup.held, sorter, 'sort_start');
  await landing.reached;
  // Meanwhile another sorter opens a run, records both messages and finishes.
  for (const handed of await begin(setup, second)) {
    assert.equal((await run(setup.door, second, 'sort_record', { message: handed.id, outcome: 'no_action' })).result, 'recorded');
  }
  const finished = (await run(setup.door, second, 'sort_finish')).receipt as Receipt;
  assert.equal(finished.complete, true);
  // No run is open, so the index on open runs would let the first start's run
  // in. Its count is stale, so it is made again: nothing waits, and no run is opened.
  landing.release();
  const answer = await starting;
  assert.deepEqual([answer.result, answer.run], ['nothing_waiting', undefined]);
  assert.deepEqual((await runs(setup)).map((one) => [one.id, one.ended]), [[finished.run.id, 'finished']]);
  assert.equal((await run(setup.door, reader, 'sort_status')).run, null);

  // The same, when the other sorter sorted one of two and stopped: the start
  // is made again and opens a run, with the count as it then is.
  const partly = await setUp([mail('invoice'), mail('survey')]);
  landing = partly.hold();
  starting = run(partly.held, sorter, 'sort_start');
  await landing.reached;
  const [first] = await begin(partly, second);
  assert.equal((await run(partly.door, second, 'sort_record', { message: first!.id, outcome: 'no_action' })).result, 'recorded');
  assert.equal((await run(partly.door, second, 'sort_stop')).result, 'receipt');
  landing.release();
  const started = await starting;
  assert.deepEqual([started.result, started.waiting], ['started', 1]);
  assert.deepEqual((await runs(partly)).map((one) => [one.owner, one.ended]), [['agent:d4e5f6', 'stopped'], ['agent:a1b2c3', null]]);
  for (const one of [setup, partly]) {
    await assertOutcomesMatchHistory(one.database);
  }
});

test('the close of a quiet run takes at most nine queries of a call: three looks at the run, and two tries of three', async () => {
  const setup = await setUp([mail('invoice'), mail('survey')]);
  await begin(setup);
  // A store that counts what this part asks of it: each read, and each landing.
  let asked = 0;
  const counted: Store = {
    rows: (sql, ...values) => ((asked += 1), setup.store.rows(sql, ...values)),
    land: (writes) => ((asked += 1), setup.store.land(writes)),
    landOne: (write) => setup.store.landOne(write),
  };
  const door = openDoor({ store: setup.store, work: partsWork(counted, openAccess({ store: setup.store, setupCode: setup.setupCode }), pretendReader()), now: () => setup.clock.now });
  const status = async () => (await door.run(reader, 'sort_status', {})).answer;

  // A run that is not quiet: one look at it, and the status's own four
  // reads: the counts, sort freshness, mail checks and capture freshness.
  assert.notEqual((await status()).run, null);
  assert.equal(asked, 1 + 4);

  // Quiet, and its close cannot be written. Each try is two reads and a
  // landing. After two tries and a third look the call stops.
  minutes(setup, 31);
  await setup.database.prepare("CREATE TRIGGER fail_close BEFORE UPDATE ON sorting_runs BEGIN SELECT RAISE(ABORT, 'forced to fail'); END").run();
  asked = 0;
  await assert.rejects(status(), /could not be closed/);
  assert.equal(asked, 3 + 2 * 3);
  await setup.database.prepare('DROP TRIGGER fail_close').run();

  // Quiet, and the close lands on its first try: two looks and one try, and
  // then the status's four reads.
  asked = 0;
  assert.equal((await status()).run, null);
  assert.equal(asked, 2 + 3 + 4);
  assert.deepEqual((await runs(setup)).map((one) => one.ended), ['timed_out']);
});

test('a person read as on a matter and taken off before the record lands: the record is made again and says the person was taken off earlier', async () => {
  // Once with the person named by name, and once by the ID of their record.
  for (const by of ['name', 'id'] as const) {
    const setup = await setUp([mail('deposit'), mail('sent')]);
    const offered = await begin(setup);
    const [deposit, sent] = ['deposit', 'sent'].map((label) => offered.find((one) => one.id === setup.ids[label])!);
    const made = await run(setup.door, sorter, 'sort_record', inputFor(newAgent(), deposit!));
    assert.equal(made.person, 'proposed');
    const matter = (made.matter as Matter).id;
    const [on] = await rows<{ id: string; person: string }>(setup, "SELECT id, person FROM links WHERE matter = ? AND kind = 'person'", matter);
    // A record for the same matter names the same person. It changes no field
    // of the matter, so the matter's version does not move. It reads the
    // person as on the matter, and waits just before it lands.
    const named = by === 'name' ? { person_name: 'Odalys Ferrant' } : { person: on!.person };
    const landing = setup.hold();
    const recording = run(setup.held, sorter, 'sort_record', { message: sent!.id, outcome: 'linked', matter, quote: 'A quote.', sender: 'A sender', ...named });
    await landing.reached;
    // The person takes them off the matter. The matter has as many person
    // links as before: the link is kept, marked removed.
    assert.equal((await run(setup.door, you, 'link_remove_person', { link: on!.id })).result, 'removed');
    landing.release();
    const answer = await recording;
    assert.deepEqual([answer.result, answer.person, answer.person_link], ['recorded', 'removed_earlier', null], by);
    assert.deepEqual(await rows(setup, "SELECT state FROM links WHERE matter = ? AND kind = 'person'", matter), [{ state: 'removed' }]);
    assert.equal((await rows(setup, "SELECT id FROM links WHERE matter = ? AND kind = 'message'", matter)).length, 2);
    await assertOutcomesMatchHistory(setup.database);
  }

  // Accepted in between, the person is still on the matter, and the record lands as it read.
  const setup = await setUp([mail('deposit'), mail('sent')]);
  const offered = await begin(setup);
  const [deposit, sent] = ['deposit', 'sent'].map((label) => offered.find((one) => one.id === setup.ids[label])!);
  const made = await run(setup.door, sorter, 'sort_record', inputFor(newAgent(), deposit!));
  const matter = (made.matter as Matter).id;
  const landing = setup.hold();
  const recording = run(setup.held, sorter, 'sort_record', { message: sent!.id, outcome: 'linked', matter, quote: 'A quote.', sender: 'A sender', person_name: 'Odalys Ferrant' });
  await landing.reached;
  assert.equal((await run(setup.door, you, 'link_accept_person', { link: String(made.person_link) })).result, 'accepted');
  landing.release();
  assert.deepEqual([(await recording).result, (await recording).person], ['recorded', 'already_on']);
});

test('an account is part of a run\'s end only when it has a message noticed by the end: mail for a new account that is noticed later gets nothing from that end, whenever the end reads it', async () => {
  for (const noticed of ['before the end counts the accounts', 'after the end counted them, before it lands'] as const) {
    const setup = await setUp([mail('invoice')]);
    const start = setup.clock.now.getTime();
    const at = (minute: number) => new Date(start + minute * 60_000).toISOString();
    const [only] = await begin(setup);
    assert.equal((await run(setup.door, sorter, 'sort_record', { message: only!.id, outcome: 'no_action' })).result, 'recorded');

    // Minute 2: a finish begins, and is made to wait: at its count of the
    // accounts, or just before it lands. Minute 5: the first mail of another
    // account is noticed. Then the finish goes on.
    minutes(setup, 2);
    const waits = noticed === 'before the end counts the accounts' ? setup.holdRead('GROUP BY account ORDER BY account') : setup.hold();
    const finishing = run(noticed === 'before the end counts the accounts' ? setup.heldRead : setup.held, sorter, 'sort_finish');
    await waits.reached;
    minutes(setup, 3);
    await loadMails(setup.database, [mail('survey')], setup.clock.now);
    waits.release();
    const receipt = (await finishing).receipt as Receipt;

    // The run ended at minute 2, complete. The other account's mail was
    // noticed at minute 5: it is not in the receipt, and the account gets no
    // attempt and no "last complete sort" from this run, either way round.
    assert.deepEqual([receipt.run.ended_at, receipt.complete], [at(2), true], noticed);
    assert.deepEqual(receipt.accounts.map((counts) => counts.account), [WORK], noticed);
    assert.deepEqual(await rows(setup, 'SELECT account, attempt_complete, complete_at FROM sorting_freshness'), [{ account: WORK, attempt_complete: 1, complete_at: at(2) }], noticed);
    const status = (await run(setup.door, reader, 'sort_status')).accounts as { account: string; waiting: number; last_complete_sort: unknown; last_attempt: unknown }[];
    assert.deepEqual(status.find((one) => one.account === 'home'), { account: 'home', waiting: 1, held: 0, last_mail_check: null, last_mail_attempt: null, look_back: null, last_complete_sort: null, last_attempt: null }, noticed);
    await assertOutcomesMatchHistory(setup.database);
  }
});
