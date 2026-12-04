import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { ActivityEntry } from '../../../contracts/activity.ts';
import type { Agent } from '../../../contracts/agent.ts';
import type { Answer, Write } from '../../../contracts/operation.ts';
import { openAccess } from '../../access/src/access.ts';
import { SESSION_COOKIE } from '../../host/src/addresses.ts';
import { PART_TABLES, partsKeptChecks, partsWork } from '../../host/src/parts.ts';
import { madeUp, startInstall } from '../../host/test/helpers/local-install.ts';
import type { Install } from '../../host/test/helpers/local-install.ts';
import { post, screen } from '../../host/test/helpers/ways.ts';
import type { Screen } from '../../host/test/helpers/ways.ts';
import { noReaderYet } from '../../sources/src/sources.ts';
import { openStore } from '../../store/src/store.ts';
import type { Store, Value } from '../../store/src/store.ts';
import {
  ANSWER_KEPT_FIELD,
  NOT_KEPT_WORDS,
  REFUSAL_ACTIVITY_PER_DAY,
  REFUSAL_LIMIT_OPERATION,
  REFUSAL_LIMIT_RESULT,
  REFUSAL_SEEN_PER_DAY,
  openDoor,
  operationsTables,
} from '../src/door.ts';

const DAY_ONE = '2026-12-02';
const DAY_TWO = '2026-12-03';
const AT_DAY_ONE = `${DAY_ONE}T12:00:00.000Z`;
const AT_DAY_TWO = `${DAY_TWO}T00:00:00.000Z`;
const requestId = () => crypto.randomUUID();

let install: Install;
let person: Screen;
let db: D1Database;
let password: string;

before(async () => {
  install = await startInstall();
  person = screen(install);
  password = madeUp('password');
  assert.equal((await person.call('password_set', { code: install.setupCode, password })).result, 'set');
  db = (await install.database()) as unknown as D1Database;
});

after(async () => {
  await install?.close();
});

async function rows<T = Record<string, unknown>>(sql: string, ...values: Value[]): Promise<T[]> {
  return (await db.prepare(sql).bind(...values).all<T>()).results;
}

async function exec(sql: string, ...values: Value[]): Promise<void> {
  await db.prepare(sql).bind(...values).run();
}

async function makeAgent(name: string, level: 'read' | 'prepare' = 'read'): Promise<{ id: string; actor: string; token: string }> {
  const created = await person.call('agent_create', { name: `${name}-${requestId().slice(0, 8)}`, level });
  assert.equal(created.result, 'created');
  const id = (created.agent as Agent).id;
  return { id, actor: `agent:${id}`, token: String(created.token) };
}

async function makeDevice(name: string, kind: 'phone' | 'feeder' = 'phone'): Promise<{ id: string; actor: string; line: string; token: string }> {
  const started = await person.call('capture_pair_start', { name: `${name}-${requestId().slice(0, 8)}`, kind });
  assert.equal(started.result, 'pair_this');
  const finished = (await post(install, 'capture_pair_finish', { code: started.code })).answer;
  assert.equal(finished.result, 'paired');
  const id = String(finished.device);
  return { id, actor: `device:${id}`, line: String(finished.line), token: String(finished.token) };
}

async function seedBudget(actor: string, day: string, recorded: number, seen = 0): Promise<void> {
  await exec(
    'INSERT OR REPLACE INTO operations_refusal_day (actor, day, recorded, seen) VALUES (?, ?, ?, ?)',
    actor,
    day,
    recorded,
    seen,
  );
}

async function budgetRows(actor: string): Promise<{ day: string; recorded: number; seen: number }[]> {
  return rows('SELECT day, recorded, seen FROM operations_refusal_day WHERE actor = ? ORDER BY day', actor);
}

async function activityOf(who: string): Promise<ActivityEntry[]> {
  return rows<ActivityEntry>('SELECT at, who, operation, on_what AS "on", result FROM activity WHERE who = ? ORDER BY id', who);
}

// Opens a real production door over the install's SQLite/D1 database with a
// controllable clock (rewriting SQLite's `'now'` and supplying `now`) and
// D1 `meta.rows_written` measurement per landed batch.
async function openMeasured(options: {
  time?: string;
  beforeLand?: (writes: readonly Write[], clock: { at: string }) => Promise<void> | void;
} = {}) {
  const clock = { at: options.time ?? AT_DAY_ONE };
  const writesReported: number[][] = [];
  const landedBatches: Write[][] = [];
  const measured: Pick<D1Database, 'prepare' | 'batch'> = {
    prepare: (statement) => db.prepare(statement),
    async batch<T>(batch: D1PreparedStatement[]) {
      const result = await db.batch<T>(batch);
      writesReported.push(result.map(({ meta }) => meta.rows_written));
      return result;
    },
  };
  const raw = await openStore(measured as D1Database, PART_TABLES);
  const withTime = (statement: string) => statement.replaceAll("'now'", `'${clock.at}'`);
  const store: Store = {
    ...raw,
    rows: (statement, ...values) => raw.rows(withTime(statement), ...values),
    async land(writes) {
      await options.beforeLand?.(writes, clock);
      if (writes.length > 0) {
        landedBatches.push([...writes]);
      }
      return raw.land(writes.map((write) => ({ ...write, sql: withTime(write.sql) })));
    },
    landOne: (write) => raw.landOne({ ...write, sql: withTime(write.sql) }),
  };
  const access = openAccess({ store, setupCode: undefined });
  const door = openDoor({
    store,
    now: () => new Date(clock.at),
    work: partsWork(store, access, noReaderYet),
    keptChecks: partsKeptChecks(store),
  });
  async function identify(token: string | null, owner = false) {
    return access.identify(
      { token, session: owner ? person.cookies.get(SESSION_COOKIE)! : null },
      new Date(clock.at),
    );
  }
  async function call(token: string | null, operation: string, input: Record<string, unknown> = {}, owner = false): Promise<Answer> {
    const { caller, seen, standing } = await identify(token, owner);
    return (await door.run(caller, operation, input, seen, standing)).answer;
  }
  async function batchCalls(token: string, list: [string, Record<string, unknown>][]): Promise<Answer[]> {
    const { caller, seen, standing } = await identify(token, false);
    const run = door.calls(caller, seen, standing);
    const out: Answer[] = [];
    for (const [op, input] of list) {
      out.push((await run(op, input)).answer);
    }
    return out;
  }
  async function refuseBatch(token: string, names: readonly string[]): Promise<Answer> {
    const { caller, seen } = await identify(token, false);
    return door.refuseSwitchedOff(caller, names, seen);
  }
  return { clock, door, call, batchCalls, refuseBatch, writesReported, landedBatches };
}

function textFields(line: string, more: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    request_id: requestId(),
    line,
    via: 'sms',
    provider_id: requestId(),
    thread: 'Thread-Synth',
    direction: 'in',
    with: madeUp('contact'),
    sender: madeUp('sender'),
    happened_at: AT_DAY_ONE,
    words: madeUp('message'),
    attachments: 0,
    ...more,
  };
}

test('near-boundary seeded state records up to the bound, writes one threshold line, then writes zero rows while answering identically', async () => {
  const agent = await makeAgent('near-bound-agent', 'read');
  const device = await makeDevice('near-bound-device', 'phone');
  const m = await openMeasured();

  // Ordinary refusal well within budget still answers and records normally.
  const first = await m.call(agent.token, 'sign_out');
  assert.equal(first.result, 'not_allowed');
  assert.deepEqual((await activityOf(agent.actor)).map(({ operation, result }) => [operation, result]), [['sign_out', 'not_allowed']]);
  assert.deepEqual(await budgetRows(agent.actor), [{ day: DAY_ONE, recorded: 1, seen: 1 }]);

  // Seed agent right below the daily bound (199 -> 200 ordinary -> 201 threshold -> 202+ zero writes).
  await seedBudget(agent.actor, DAY_ONE, REFUSAL_ACTIVITY_PER_DAY - 1, 0);
  await exec('UPDATE access_agents SET last_used_at = NULL WHERE id = ?', agent.id);
  const atLimit = await m.call(agent.token, 'sign_out');
  assert.deepEqual(atLimit, first);
  assert.deepEqual((await activityOf(agent.actor)).slice(-1).map(({ operation, result }) => [operation, result]), [['sign_out', 'not_allowed']]);
  assert.deepEqual(await budgetRows(agent.actor), [{ day: DAY_ONE, recorded: REFUSAL_ACTIVITY_PER_DAY, seen: 1 }]);

  // 201st refusal: same refusal answer, writes the ONE threshold line, does NOT record the 201st ordinary line.
  await exec('UPDATE access_agents SET last_used_at = NULL WHERE id = ?', agent.id);
  const pastLimit = await m.call(agent.token, 'sign_out');
  assert.deepEqual(pastLimit, first);
  assert.deepEqual((await activityOf(agent.actor)).slice(-1), [
    { at: AT_DAY_ONE, who: agent.actor, operation: REFUSAL_LIMIT_OPERATION, on: agent.actor, result: REFUSAL_LIMIT_RESULT },
  ]);
  assert.deepEqual(await budgetRows(agent.actor), [{ day: DAY_ONE, recorded: REFUSAL_ACTIVITY_PER_DAY + 1, seen: 2 }]);

  // The 202nd refusal and later ones, with a stale last_used_at too: the same answer, no landing, no rows written, and the count unchanged.
  await exec('UPDATE access_agents SET last_used_at = NULL WHERE id = ?', agent.id);
  const batchesBefore = m.landedBatches.length;
  const writesBefore = m.writesReported.length;
  for (let i = 0; i < 5; i += 1) {
    assert.deepEqual(await m.call(agent.token, 'sign_out'), first);
    assert.equal((await m.call(agent.token, 'no_such_operation')).result, 'invalid_input');
  }
  assert.equal(m.landedBatches.length, batchesBefore);
  assert.equal(m.writesReported.length, writesBefore);
  assert.deepEqual(await rows('SELECT last_used_at FROM access_agents WHERE id = ?', agent.id), [{ last_used_at: null }]);
  assert.deepEqual(await budgetRows(agent.actor), [{ day: DAY_ONE, recorded: REFUSAL_ACTIVITY_PER_DAY + 1, seen: 2 }]);
  assert.equal((await activityOf(agent.actor)).filter(({ operation }) => operation === REFUSAL_LIMIT_OPERATION).length, 1);

  // Same holds for a switched-off capture device, and the table holds no token material.
  assert.equal((await person.call('capture_set', { device: device.id, on: false })).result, 'changed');
  const deviceBefore = (await activityOf(device.actor)).length;
  await seedBudget(device.actor, DAY_ONE, REFUSAL_ACTIVITY_PER_DAY, 0);
  const deviceRefused = await m.call(device.token, 'text_add', textFields(device.line));
  assert.equal(deviceRefused.result, 'switched_off');
  assert.deepEqual((await activityOf(device.actor)).slice(deviceBefore), [
    { at: AT_DAY_ONE, who: device.actor, operation: REFUSAL_LIMIT_OPERATION, on: device.actor, result: REFUSAL_LIMIT_RESULT },
  ]);
  const devBatchesBefore = m.landedBatches.length;
  assert.deepEqual(await m.call(device.token, 'text_add', textFields(device.line)), deviceRefused);
  assert.equal(m.landedBatches.length, devBatchesBefore);
  const tableDump = JSON.stringify(await rows('SELECT * FROM operations_refusal_day'));
  assert.equal(tableDump.includes(agent.token), false);
  assert.equal(tableDump.includes(device.token), false);
});

test('refused-call last-seen bookkeeping is bounded separately for reads and unknown operations, while accepted work still lands normally', async () => {
  const agent = await makeAgent('seen-bound-agent', 'read');
  const m = await openMeasured();

  // Seed right below REFUSAL_SEEN_PER_DAY (59 -> 60 allowed, 61+ zero writes).
  await seedBudget(agent.actor, DAY_ONE, 0, REFUSAL_SEEN_PER_DAY - 1);
  await exec('UPDATE access_agents SET last_used_at = NULL WHERE id = ?', agent.id);
  assert.equal((await m.call(agent.token, 'no_such_operation')).result, 'invalid_input');
  assert.deepEqual(await rows('SELECT last_used_at FROM access_agents WHERE id = ?', agent.id), [{ last_used_at: AT_DAY_ONE }]);
  assert.deepEqual(await budgetRows(agent.actor), [{ day: DAY_ONE, recorded: 0, seen: REFUSAL_SEEN_PER_DAY }]);
  assert.deepEqual(await activityOf(agent.actor), []);

  // The next refused read or unknown name, with a stale last_used_at, writes no rows.
  await exec('UPDATE access_agents SET last_used_at = NULL WHERE id = ?', agent.id);
  const batchesBefore = m.landedBatches.length;
  assert.equal((await m.call(agent.token, 'no_such_operation')).result, 'invalid_input');
  assert.equal(m.landedBatches.length, batchesBefore);
  assert.deepEqual(await rows('SELECT last_used_at FROM access_agents WHERE id = ?', agent.id), [{ last_used_at: null }]);

  // A refused change still records its activity line (since recorded < 200) without updating last_used_at.
  assert.equal((await m.call(agent.token, 'sign_out')).result, 'not_allowed');
  assert.deepEqual((await activityOf(agent.actor)).map(({ operation, result }) => [operation, result]), [['sign_out', 'not_allowed']]);
  assert.deepEqual(await rows('SELECT last_used_at FROM access_agents WHERE id = ?', agent.id), [{ last_used_at: null }]);
  assert.deepEqual(await budgetRows(agent.actor), [{ day: DAY_ONE, recorded: 1, seen: REFUSAL_SEEN_PER_DAY }]);

  // Past the refusal bound, accepted calls still write their last-seen note and their line.
  await seedBudget(agent.actor, DAY_ONE, REFUSAL_ACTIVITY_PER_DAY + 1, REFUSAL_SEEN_PER_DAY);
  await exec('UPDATE access_agents SET last_used_at = NULL WHERE id = ?', agent.id);
  assert.equal((await m.call(agent.token, 'whoami')).result, 'agent');
  assert.deepEqual(await rows('SELECT last_used_at FROM access_agents WHERE id = ?', agent.id), [{ last_used_at: AT_DAY_ONE }]);

  // A mixed MCP batch [refused, accepted] still notes the agent seen on the accepted call.
  await exec('UPDATE access_agents SET last_used_at = NULL WHERE id = ?', agent.id);
  const answers = await m.batchCalls(agent.token, [['sign_out', {}], ['whoami', {}]]);
  assert.deepEqual(answers.map(({ result }) => result), ['not_allowed', 'agent']);
  assert.deepEqual(await rows('SELECT last_used_at FROM access_agents WHERE id = ?', agent.id), [{ last_used_at: AT_DAY_ONE }]);
});

test('refuseSwitchedOff batches cap at remaining room plus one threshold line, then write zero rows', async () => {
  const agent = await makeAgent('batch-switched-off', 'prepare');
  assert.equal((await person.call('agent_set', { agent: agent.id, on: false })).result, 'changed');
  const m = await openMeasured();

  // Seed at 198 (2 ordinary slots left), send a batch of 5 changing calls.
  await seedBudget(agent.actor, DAY_ONE, REFUSAL_ACTIVITY_PER_DAY - 2, 0);
  const answer = await m.refuseBatch(agent.token, ['agent_set', 'sign_out', 'settings_set', 'line_set', 'whoami', 'matter_edit']);
  assert.equal(answer.result, 'switched_off');
  assert.deepEqual(
    (await activityOf(agent.actor)).map(({ operation, result }) => [operation, result]),
    [
      ['agent_set', 'switched_off'],
      ['sign_out', 'switched_off'],
      [REFUSAL_LIMIT_OPERATION, REFUSAL_LIMIT_RESULT],
    ],
  );
  const budgetAfter = await budgetRows(agent.actor);
  assert.equal(budgetAfter.length, 1);
  assert.equal(budgetAfter[0]!.day, DAY_ONE);
  assert.equal(budgetAfter[0]!.recorded, REFUSAL_ACTIVITY_PER_DAY + 1);
  assert.ok(budgetAfter[0]!.seen >= 1 && budgetAfter[0]!.seen <= 2);

  // Another batch writes zero rows and still answers switched_off.
  await exec('UPDATE access_agents SET last_used_at = NULL WHERE id = ?', agent.id);
  const batchesBefore = m.landedBatches.length;
  const again = await m.refuseBatch(agent.token, ['agent_set', 'sign_out', 'settings_set']);
  assert.deepEqual(again, answer);
  assert.equal(m.landedBatches.length, batchesBefore);
  assert.deepEqual(await rows('SELECT last_used_at FROM access_agents WHERE id = ?', agent.id), [{ last_used_at: null }]);
});

test('work-level refusals on text_add and capture_report respect the budget; past it a refusal keeps no answer, while standing checks and accepted work are unchanged', async () => {
  const device = await makeDevice('work-refusal-phone', 'phone');
  const m = await openMeasured();

  // Seeded at 199, the 200th refusal, a work-level invalid_input, keeps its answer and leaves its line.
  const beforeWork = (await activityOf(device.actor)).length;
  await seedBudget(device.actor, DAY_ONE, REFUSAL_ACTIVITY_PER_DAY - 1, 0);
  const badWorkInput = textFields(device.line, { words: '', attachments: 0 });
  assert.equal((await m.call(device.token, 'text_add', badWorkInput)).result, 'invalid_input');
  assert.equal((await rows('SELECT 1 FROM operations_requests WHERE request_id = ?', `device:${device.id}/${String(badWorkInput.request_id)}`)).length, 1);
  assert.deepEqual((await activityOf(device.actor)).slice(beforeWork).map(({ operation, result }) => [operation, result]), [['text_add', 'invalid_input']]);

  // The 201st, an unkept work-level refusal (unknown_line), writes the one threshold line instead of its own.
  const wrongLine = textFields('missingline');
  assert.equal((await m.call(device.token, 'text_add', wrongLine)).result, 'unknown_line');
  assert.deepEqual((await activityOf(device.actor)).slice(-1).map(({ operation, result }) => [operation, result]), [[REFUSAL_LIMIT_OPERATION, REFUSAL_LIMIT_RESULT]]);

  // Later work-level refusals (unknown_line, dated_ahead, invalid_input, capture_report's invalid_input) write no rows.
  await exec('UPDATE access_devices SET last_seen_at = NULL WHERE id = ?', device.id);
  const writesStart = m.writesReported.length;
  assert.equal((await m.call(device.token, 'text_add', textFields('missingline'))).result, 'unknown_line');
  assert.equal((await m.call(device.token, 'text_add', textFields(device.line, { happened_at: '2026-12-02T12:10:00.000Z' }))).result, 'dated_ahead');
  const overBudgetInvalid = textFields(device.line, { words: '', attachments: 0 });
  assert.equal((await m.call(device.token, 'text_add', overBudgetInvalid)).result, 'invalid_input');
  assert.equal((await m.call(device.token, 'capture_report', { app_version: '1.0', queue: 1, repaired: 0 })).result, 'invalid_input');
  // Each landing sent for them held only standing and final checks, which wrote no rows.
  const writtenCounts = m.writesReported.slice(writesStart).flat();
  assert.ok(writtenCounts.length > 0);
  assert.equal(writtenCounts.reduce((sum, count) => sum + count, 0), 0);
  assert.equal((await rows('SELECT 1 FROM operations_requests WHERE request_id = ?', `device:${device.id}/${String(overBudgetInvalid.request_id)}`)).length, 0);
  assert.deepEqual(await rows('SELECT last_seen_at FROM access_devices WHERE id = ?', device.id), [{ last_seen_at: null }]);

  // An accepted text_add still lands, keeps its answer, leaves its line and updates last_seen_at.
  const valid = textFields(device.line);
  const added = await m.call(device.token, 'text_add', valid);
  assert.equal(added.result, 'added');
  assert.equal((await rows('SELECT 1 FROM operations_requests WHERE request_id = ?', `device:${device.id}/${String(valid.request_id)}`)).length, 1);
  assert.deepEqual((await activityOf(device.actor)).slice(-1).map(({ operation, result }) => [operation, result]), [['text_add', 'added']]);
  assert.deepEqual(await rows('SELECT last_seen_at FROM access_devices WHERE id = ?', device.id), [{ last_seen_at: AT_DAY_ONE }]);
});

test('UTC midnight rollover resets the daily refusal budget, including a mid-flight rollover between read and land', async () => {
  const agent = await makeAgent('rollover-agent', 'read');
  const m = await openMeasured({ time: `${DAY_ONE}T23:59:59.999Z` });

  // Exhaust day one.
  await seedBudget(agent.actor, DAY_ONE, REFUSAL_ACTIVITY_PER_DAY + 1, REFUSAL_SEEN_PER_DAY);
  const beforeRolloverBatches = m.landedBatches.length;
  assert.equal((await m.call(agent.token, 'sign_out')).result, 'not_allowed');
  assert.equal(m.landedBatches.length, beforeRolloverBatches);

  // Roll clock to 00:00:00.000Z on day two: fresh budget, refusal is recorded again.
  m.clock.at = AT_DAY_TWO;
  assert.equal((await m.call(agent.token, 'sign_out')).result, 'not_allowed');
  assert.deepEqual(await budgetRows(agent.actor), [
    { day: DAY_ONE, recorded: REFUSAL_ACTIVITY_PER_DAY + 1, seen: REFUSAL_SEEN_PER_DAY },
    { day: DAY_TWO, recorded: 1, seen: 1 },
  ]);
  assert.deepEqual((await activityOf(agent.actor)).map(({ operation, result }) => [operation, result]), [['sign_out', 'not_allowed']]);

  // Mid-flight midnight rollover: read happens at 23:59:59.999Z on day two, clock rolls to day three before land.
  const dayThree = '2026-12-04';
  let rolled = false;
  const midFlight = await openMeasured({
    time: `${DAY_TWO}T23:59:59.999Z`,
    beforeLand(writes, clock) {
      if (!rolled && writes.some((write) => write.sql.includes('operations_refusal_day'))) {
        rolled = true;
        clock.at = `${dayThree}T00:00:00.000Z`;
      }
    },
  });
  assert.equal((await midFlight.call(agent.token, 'sign_out')).result, 'not_allowed');
  assert.equal(rolled, true);
  assert.deepEqual(await budgetRows(agent.actor), [
    { day: DAY_ONE, recorded: REFUSAL_ACTIVITY_PER_DAY + 1, seen: REFUSAL_SEEN_PER_DAY },
    { day: DAY_TWO, recorded: 1, seen: 1 },
    { day: dayThree, recorded: 1, seen: 1 },
  ]);
});

test('concurrent refused calls near the boundary never overshoot the bound or duplicate the threshold record', async () => {
  const agent = await makeAgent('concurrent-agent', 'read');
  const m = await openMeasured();

  // Seed at 199 (1 ordinary slot + 1 threshold slot left) and fire 8 concurrent refusals.
  await seedBudget(agent.actor, DAY_ONE, REFUSAL_ACTIVITY_PER_DAY - 1, 0);
  const results = await Promise.all(Array.from({ length: 8 }, () => m.call(agent.token, 'sign_out')));
  for (const answer of results) {
    assert.equal(answer.result, 'not_allowed');
  }
  const lines = await activityOf(agent.actor);
  assert.deepEqual(
    lines.map(({ operation, result }) => [operation, result]),
    [
      ['sign_out', 'not_allowed'],
      [REFUSAL_LIMIT_OPERATION, REFUSAL_LIMIT_RESULT],
    ],
  );
  const budgetAfter = await budgetRows(agent.actor);
  assert.equal(budgetAfter.length, 1);
  assert.equal(budgetAfter[0]!.day, DAY_ONE);
  assert.equal(budgetAfter[0]!.recorded, REFUSAL_ACTIVITY_PER_DAY + 1);
  assert.ok(budgetAfter[0]!.seen >= 1 && budgetAfter[0]!.seen <= 2);

  // Concurrency on the final refused-call `seen` slot (59 -> 60): fire 6 concurrent refused reads with stale last_used_at.
  const reader = await makeAgent('concurrent-seen-agent', 'read');
  await seedBudget(reader.actor, DAY_ONE, 0, REFUSAL_SEEN_PER_DAY - 1);
  await exec('UPDATE access_agents SET last_used_at = NULL WHERE id = ?', reader.id);
  const readResults = await Promise.all(Array.from({ length: 6 }, () => m.call(reader.token, 'no_such_operation')));
  for (const answer of readResults) {
    assert.equal(answer.result, 'invalid_input');
  }
  assert.deepEqual(await budgetRows(reader.actor), [{ day: DAY_ONE, recorded: 0, seen: REFUSAL_SEEN_PER_DAY }]);
  assert.deepEqual(await activityOf(reader.actor), []);
});

test('the person signed-in session is never bounded by the refusal budget', async () => {
  const m = await openMeasured();
  const beforeYou = (await activityOf('you')).length;
  // Even if someone tried seeding a 'you' row, the door never bounds the person.
  await seedBudget('you', DAY_ONE, REFUSAL_ACTIVITY_PER_DAY + 50, REFUSAL_SEEN_PER_DAY + 50);
  for (let i = 0; i < 3; i += 1) {
    assert.equal((await m.call(null, 'agent_create', { name: 'missing-request-id', level: 'read' }, true)).result, 'invalid_input');
  }
  const added = (await activityOf('you')).slice(beforeYou);
  assert.deepEqual(
    added.map(({ operation, result }) => [operation, result]),
    [
      ['agent_create', 'invalid_input'],
      ['agent_create', 'invalid_input'],
      ['agent_create', 'invalid_input'],
    ],
  );
});

test('upgrading a pre-budget database preserves existing rows and adds operations_refusal_day', async () => {
  const legacy = await startInstall();
  try {
    const legacyDb = (await legacy.database()) as unknown as D1Database;
    const prior = PART_TABLES.map((tables) => (tables === operationsTables ? { ...tables, steps: tables.steps.slice(0, 1) } : tables));
    const oldStore = await openStore(legacyDb, prior);
    assert.equal(
      await oldStore.land([
        {
          sql: "INSERT INTO operations_requests VALUES ('pre-budget-req', 'fp-1', ?, ?)",
          values: [JSON.stringify({ result: 'changed', description: 'Kept before upgrade.' }), AT_DAY_ONE],
        },
      ]),
      'landed',
    );
    assert.deepEqual(await oldStore.rows("SELECT name FROM sqlite_schema WHERE name = 'operations_refusal_day'"), []);

    const upgraded = await openStore(legacyDb, PART_TABLES);
    assert.deepEqual(await upgraded.rows("SELECT name FROM sqlite_schema WHERE name = 'operations_refusal_day'"), [{ name: 'operations_refusal_day' }]);
    assert.deepEqual(await upgraded.rows("SELECT fingerprint FROM operations_requests WHERE request_id = 'pre-budget-req'"), [{ fingerprint: 'fp-1' }]);
  } finally {
    await legacy.close();
  }
});

async function keptAnswer(device: { id: string }, fields: Record<string, unknown>): Promise<Answer | undefined> {
  const [row] = await rows<{ answer: string }>('SELECT answer FROM operations_requests WHERE request_id = ?', `device:${device.id}/${String(fields.request_id)}`);
  return row === undefined ? undefined : (JSON.parse(row.answer) as Answer);
}

const LONG_AGO = '2025-01-01T00:00:00.000Z';

test('a kept refusal keeps its answer below the bound; at the bound it is answered as not kept, and the same request ID is evaluated again', async () => {
  const device = await makeDevice('kept-refusal-phone', 'phone');
  const m = await openMeasured();
  const providerId = requestId();
  assert.equal((await m.call(device.token, 'text_add', textFields(device.line, { provider_id: providerId }))).result, 'added');

  // Two refusals of text_add's own, below the bound: each keeps its answer and
  // leaves its line, and neither says anything about being kept. Neither one's
  // work writes a row: too_old hands back only a check of the line.
  await seedBudget(device.actor, DAY_ONE, REFUSAL_ACTIVITY_PER_DAY - 2, 0);
  const tooOld = textFields(device.line, { happened_at: LONG_AGO });
  const oldAnswer = await m.call(device.token, 'text_add', tooOld);
  assert.equal(oldAnswer.result, 'too_old');
  assert.equal(Object.hasOwn(oldAnswer, ANSWER_KEPT_FIELD), false);
  assert.deepEqual(await keptAnswer(device, tooOld), oldAnswer);
  const inUse = textFields(device.line, { provider_id: providerId, words: madeUp('other words') });
  const inUseAnswer = await m.call(device.token, 'text_add', inUse);
  assert.equal(inUseAnswer.result, 'id_in_use');
  assert.equal(Object.hasOwn(inUseAnswer, ANSWER_KEPT_FIELD), false);
  assert.deepEqual(await keptAnswer(device, inUse), inUseAnswer);
  assert.deepEqual((await activityOf(device.actor)).slice(-2).map(({ result }) => result), ['too_old', 'id_in_use']);
  assert.deepEqual(await budgetRows(device.actor), [{ day: DAY_ONE, recorded: REFUSAL_ACTIVITY_PER_DAY, seen: 0 }]);

  // At the bound: the same refusal reason, marked as not kept, with the
  // threshold line in place of its own line, and no kept answer.
  const later = textFields(device.line, { happened_at: LONG_AGO });
  const unsaved = await m.call(device.token, 'text_add', later);
  assert.equal(unsaved.result, 'too_old');
  assert.equal(unsaved[ANSWER_KEPT_FIELD], false);
  assert.equal(unsaved.description, `${oldAnswer.description} ${NOT_KEPT_WORDS}`);
  assert.equal(await keptAnswer(device, later), undefined);
  assert.deepEqual((await activityOf(device.actor)).slice(-1).map(({ operation, result }) => [operation, result]), [[REFUSAL_LIMIT_OPERATION, REFUSAL_LIMIT_RESULT]]);

  // Sent again, the same request is evaluated again: the same answer, still
  // not kept, and nothing written but the checks it lands with.
  const writesStart = m.writesReported.length;
  assert.deepEqual(await m.call(device.token, 'text_add', later), unsaved);
  assert.equal(m.writesReported.slice(writesStart).flat().reduce((sum, count) => sum + count, 0), 0);
  assert.equal(await keptAnswer(device, later), undefined);
  // The same request ID with other input is not request_id_reused: it runs
  // afresh, and an accepted text keeps its answer as always.
  const fixed = { ...later, happened_at: AT_DAY_ONE };
  const added = await m.call(device.token, 'text_add', fixed);
  assert.equal(added.result, 'added');
  assert.equal(Object.hasOwn(added, ANSWER_KEPT_FIELD), false);
  assert.deepEqual(await keptAnswer(device, fixed), added);

  // Answers kept before the bound are still given again, unmarked, and a
  // kept request ID with other input is still request_id_reused.
  assert.deepEqual(await m.call(device.token, 'text_add', tooOld), oldAnswer);
  assert.deepEqual(await m.call(device.token, 'text_add', inUse), inUseAnswer);
  assert.equal((await m.call(device.token, 'text_add', { ...tooOld, happened_at: AT_DAY_ONE })).result, 'request_id_reused');

  // The person is never bounded: the same refusal keeps its answer.
  const yours = textFields(device.line, { happened_at: LONG_AGO });
  const yourAnswer = await m.call(null, 'text_add', yours, true);
  assert.equal(yourAnswer.result, 'too_old');
  assert.equal(Object.hasOwn(yourAnswer, ANSWER_KEPT_FIELD), false);
  const [yourRow] = await rows<{ answer: string }>('SELECT answer FROM operations_requests WHERE request_id = ?', String(yours.request_id));
  assert.deepEqual(JSON.parse(yourRow!.answer), yourAnswer);
});

test('a refusal not kept on one UTC day keeps its answer again on the next', async () => {
  const device = await makeDevice('kept-rollover-phone', 'phone');
  const m = await openMeasured();
  await seedBudget(device.actor, DAY_ONE, REFUSAL_ACTIVITY_PER_DAY + 1, 0);
  const first = textFields(device.line, { happened_at: LONG_AGO });
  assert.equal((await m.call(device.token, 'text_add', first))[ANSWER_KEPT_FIELD], false);
  assert.equal(await keptAnswer(device, first), undefined);

  m.clock.at = AT_DAY_TWO;
  const kept = await m.call(device.token, 'text_add', first);
  assert.equal(kept.result, 'too_old');
  assert.equal(Object.hasOwn(kept, ANSWER_KEPT_FIELD), false);
  assert.deepEqual(await keptAnswer(device, first), kept);
  assert.deepEqual((await budgetRows(device.actor)).map(({ day, recorded }) => [day, recorded]), [
    [DAY_ONE, REFUSAL_ACTIVITY_PER_DAY + 1],
    [DAY_TWO, 1],
  ]);
});

test('kept refusals at the bound at the same time: one keeps its answer, and every other says it was not kept', async () => {
  const device = await makeDevice('kept-concurrent-phone', 'phone');
  const m = await openMeasured();
  await seedBudget(device.actor, DAY_ONE, REFUSAL_ACTIVITY_PER_DAY - 1, 0);
  const sent = Array.from({ length: 6 }, () => textFields(device.line, { happened_at: LONG_AGO }));
  const answers = await Promise.all(sent.map((fields) => m.call(device.token, 'text_add', fields)));
  for (const answer of answers) {
    assert.equal(answer.result, 'too_old');
  }
  const keptOnes = answers.filter((answer) => !Object.hasOwn(answer, ANSWER_KEPT_FIELD));
  assert.equal(keptOnes.length, 1);
  assert.equal(answers.filter((answer) => answer[ANSWER_KEPT_FIELD] === false).length, sent.length - 1);
  // Each answer says truly whether it was kept.
  for (let index = 0; index < sent.length; index += 1) {
    const saved = await keptAnswer(device, sent[index]!);
    assert.equal(saved !== undefined, !Object.hasOwn(answers[index]!, ANSWER_KEPT_FIELD), String(index));
  }
  assert.deepEqual((await activityOf(device.actor)).filter(({ operation }) => operation !== 'capture_pair_finish').map(({ operation, result }) => [operation, result]), [
    ['text_add', 'too_old'],
    [REFUSAL_LIMIT_OPERATION, REFUSAL_LIMIT_RESULT],
  ]);
  assert.equal((await budgetRows(device.actor))[0]!.recorded, REFUSAL_ACTIVITY_PER_DAY + 1);
});
