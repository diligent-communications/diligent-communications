import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { CAPTURE_DEVICE_FIELDS } from '../../../contracts/capture-device.ts';
import { isLineFreshness } from '../../../contracts/line.ts';
import type { LineFreshness } from '../../../contracts/line.ts';
import type { Answer, Write } from '../../../contracts/operation.ts';
import { openAccess } from '../../access/src/access.ts';
import { SESSION_COOKIE } from '../../host/src/addresses.ts';
import { PART_TABLES } from '../../host/src/parts.ts';
import { madeUp, startInstall } from '../../host/test/helpers/local-install.ts';
import type { Install } from '../../host/test/helpers/local-install.ts';
import { post, screen } from '../../host/test/helpers/ways.ts';
import type { Screen } from '../../host/test/helpers/ways.ts';
import { openDoor } from '../../operations/src/door.ts';
import { openStore } from '../../store/src/store.ts';
import type { Store, Value } from '../../store/src/store.ts';
import { captureFreshness, captureHealthOperations, captureHealthWork } from '../src/capture-health.ts';
import { noticeWrite, sourcesTables } from '../src/sources.ts';

const START = '2026-12-02T01:00:00.000Z';
const HOUR = 60 * 60_000;
const at = (ms: number) => new Date(Date.parse(START) + ms).toISOString();
const id = () => crypto.randomUUID().replaceAll('-', '');
const basic = { app_version: '1.2.3', queue: 0, repaired: 0 };
const android = { sms_permission: true, call_log_permission: true, battery: 'unrestricted', standby: 'active' };
const displayNumber = '+1 202-555-0107';
const stored = (account: string, kind: 'mail' | 'text' | 'call', happened_at: string): Write => noticeWrite({
  id: id(), kind, account, provider_id: id(), thread: null, happened_at, noticed_at: START,
  hints: [], reachable: 'yes', outcome: null, reason: null, outcome_by: null, outcome_at: null, run: null,
});
type Paired = { id: string; line: string; token: string };
type Status = LineFreshness & { line: string; state: string; [field: string]: unknown };
let install: Install;
let owner: Screen;
let db: D1Database;
let password: string;

before(async () => {
  install = await startInstall();
  owner = screen(install);
  password = madeUp('password');
  assert.equal((await owner.call('password_set', { code: install.setupCode, password })).result, 'set');
  db = (await install.database()) as unknown as D1Database;
});

after(async () => install?.close());

async function rows<T = Record<string, unknown>>(sql: string, ...values: Value[]): Promise<T[]> {
  return (await db.prepare(sql).bind(...values).all<T>()).results;
}

async function start(kind = 'phone', device?: string) {
  const begun = await owner.call('capture_pair_start', device === undefined ? { name: `Fixture ${id()}`, kind } : { device });
  assert.equal(begun.result, 'pair_this');
  return { id: (begun.device as { id: string }).id, line: String(begun.line), code: begun.code };
}

async function pair(kind = 'phone', device?: string): Promise<Paired> {
  const begun = await start(kind, device);
  const finished = (await post(install, 'capture_pair_finish', { code: begun.code })).answer;
  assert.equal(finished.result, 'paired');
  assert.equal(finished.line, begun.line);
  return { id: begun.id, line: begun.line, token: String(finished.token) };
}

async function update(device: string, fields: Record<string, unknown>) {
  assert.equal((await owner.call('capture_set', { device, ...fields })).result, 'changed');
}

// These two entries are local to this test door. Pairing, credentials and D1
// use the normal install. Only the receipt clock and race hook are controlled.
async function core(beforeReport?: () => Promise<void>, person = owner) {
  const clock = { request: START, landing: START };
  const raw = await openStore(db, PART_TABLES);
  const reads: { sql: string; rows: number }[] = [];
  const landings: ('landed' | 'clash')[] = [];
  const store: Store = {
    ...raw,
    async rows<Row>(sql: string, ...values: Value[]) {
      if (sql.includes('sources_capture_health')) {
        const found = await db.prepare(sql).bind(...values).all<Row>();
        reads.push({ sql, rows: found.meta.rows_read });
        return found.results;
      }
      return raw.rows<Row>(sql, ...values);
    },
    async land(writes) {
      const report = writes.some(({ sql }) => sql.includes('INSERT INTO sources_capture_health'));
      if (report) await beforeReport?.();
      const landed = await raw.land(writes.map((write) => ({ ...write, sql: write.sql.replaceAll("'now'", `'${clock.landing}'`) })));
      if (report) landings.push(landed);
      return landed;
    },
  };
  const access = openAccess({ store, setupCode: undefined });
  const door = openDoor({ store, operations: captureHealthOperations, work: captureHealthWork(store, access.captureHealth), now: () => new Date(clock.request) });
  async function call(operation: string, input: Record<string, unknown>, token: string | null = null, useOwner = token === null) {
    const session = useOwner ? person.cookies.get(SESSION_COOKIE) ?? null : null;
    const { caller, seen, standing } = await access.identify({ session, token }, new Date());
    return (await door.run(caller, operation, input, seen, standing)).answer;
  }
  return { call, clock, raw, reads, landings };
}

async function status(coreDoor: Awaited<ReturnType<typeof core>>, line: string, token: string | null = null): Promise<Status> {
  const answer = await coreDoor.call('capture_status', {}, token);
  assert.equal(answer.result, 'status');
  const found = (answer.lines as Status[]).find((row) => row.line === line);
  assert.ok(found);
  assert.ok(isLineFreshness({ last_check_in: found.last_check_in, last_try: found.last_try }));
  return found;
}

const reports = (line: string) => rows('SELECT * FROM sources_capture_health WHERE line = ?', line);
const numberOf = async (line: string) => (await rows<{ number: string | null }>('SELECT number FROM sources_lines WHERE id = ?', line))[0]?.number;

test('paired phone and owner report to the bound line, even with no payload door open', async () => {
  const phone = await pair();
  const other = await pair();
  const scoped = await core();
  await update(phone.id, { texts: false, calls: false, contacts_in: false });
  const first = await scoped.call('capture_report', { ...basic, ...android, number: displayNumber }, phone.token);
  assert.deepEqual(first, {
    result: 'noted', description: 'The check-in was noted.', now: START, kept_days: 365,
    doors: { texts: false, calls: false, contacts_in: false, people_out: false },
  });
  assert.equal(await numberOf(phone.line), displayNumber);
  assert.equal(await numberOf(other.line), null);
  const firstView = await status(scoped, phone.line);
  assert.equal(firstView.state, 'off');
  assert.deepEqual(firstView.last_check_in, { at: START, by: `device:${phone.id}` });
  assert.equal(firstView.app_version, basic.app_version);
  scoped.clock.request = at(59_000);
  scoped.clock.landing = at(60_000);
  const pending = { ...basic, ...android, device: phone.id, queue: 2, oldest_unsent_at: '2026-12-01T20:00:00Z' };
  assert.equal((await scoped.call('capture_report', pending)).result, 'noted');
  const ownerView = await status(scoped, phone.line);
  assert.deepEqual(ownerView.last_check_in, firstView.last_check_in);
  assert.deepEqual(ownerView.last_try, { at: at(60_000), by: 'you', result: 'noted', complete: false });
  assert.equal(ownerView.oldest_unsent_at, '2026-12-01T20:00:00.000Z');
  assert.equal(await numberOf(phone.line), displayNumber);
  scoped.clock.landing = at(65_000);
  assert.equal((await scoped.call('capture_report', { ...basic, ...android }, phone.token)).result, 'noted');
  scoped.clock.landing = at(66_000);
  assert.equal((await scoped.call('capture_report', { ...basic, ...android }, phone.token)).result, 'noted');
  assert.equal((await reports(phone.line)).length, 1);
  assert.deepEqual((await status(scoped, phone.line)).last_check_in, { at: at(66_000), by: `device:${phone.id}` });
  assert.equal(await numberOf(phone.line), displayNumber);
  const listed = (await owner.call('capture_list')).devices as Record<string, unknown>[];
  assert.deepEqual(Object.keys(listed.find((device) => device.id === phone.id)!).sort(), [...CAPTURE_DEVICE_FIELDS].sort());
});

test('reports leave no activity or replay receipt and refusals preserve health and line number', async () => {
  const phone = await pair();
  const feeder = await pair('feeder');
  const agent = String((await owner.call('agent_create', { name: `Reader ${id()}`, level: 'read' })).token);
  const scoped = await core();
  const marker = madeUp('unrecognized-report-field');
  const checks: [Record<string, unknown>, string | null, string][] = [
    [basic, null, 'invalid_input'],
    [{ ...basic, device: 'unknown' }, null, 'unknown_device'],
    [{ ...basic, device: feeder.id }, phone.token, 'invalid_input'],
    [{ ...basic, device: phone.id }, phone.token, 'invalid_input'],
    [{ ...basic, device: phone.id, number: displayNumber }, null, 'invalid_input'],
    [{ ...basic, number: displayNumber }, feeder.token, 'invalid_input'],
    [{ ...basic, number: '7'.repeat(41) }, phone.token, 'invalid_input'],
    [{ ...basic, sms_permission: false }, feeder.token, 'invalid_input'],
    [{ ...basic, newest_text_at: '2026-02-30T01:02:03Z' }, phone.token, 'invalid_input'],
    [{ ...basic, queue: 1 }, phone.token, 'invalid_input'],
    [{ ...basic, oldest_unsent_at: START }, phone.token, 'invalid_input'],
    [{ ...basic, request_id: id() }, phone.token, 'invalid_input'],
    [{ ...basic, [marker]: marker }, phone.token, 'invalid_input'],
    [{ ...basic, device: phone.id }, agent, 'not_allowed'],
  ];
  const receipts = () => rows('SELECT request_id FROM operations_requests ORDER BY request_id');
  const prior = await receipts();
  for (const [input, token, expected] of checks) {
    const answer = await scoped.call('capture_report', input, token);
    assert.equal(answer.result, expected);
    assert.equal(JSON.stringify(answer).includes(marker), false);
  }
  assert.equal((await scoped.call('capture_report', basic, null, false)).result, 'not_signed_in');
  assert.equal((await scoped.call('capture_status', {}, phone.token)).result, 'not_allowed');
  assert.equal((await scoped.call('capture_status', {}, null, false)).result, 'not_signed_in');
  assert.deepEqual(await reports(phone.line), []);
  assert.deepEqual(await reports(feeder.line), []);
  assert.equal(await numberOf(phone.line), null);
  assert.equal(await numberOf(feeder.line), null);
  assert.equal((await scoped.call('capture_report', { ...basic, ...android }, phone.token)).result, 'noted');
  assert.deepEqual(await receipts(), prior);
  assert.deepEqual(await rows("SELECT * FROM activity WHERE operation IN ('capture_report', 'capture_status')"), []);
  assert.equal(install.logs().includes(marker), false);
  assert.equal(install.logs().includes(displayNumber), false);
});

test('state precedence uses the receipt clock and keeps reported and stored timestamps apart', async () => {
  const unpaired = await start();
  const phone = await pair();
  const feeder = await pair('feeder');
  const scoped = await core();
  const report = (fields: Record<string, unknown> = {}) => scoped.call('capture_report', { ...basic, ...android, ...fields }, phone.token);
  const phoneStatus = () => status(scoped, phone.line);
  await update(unpaired.id, { texts: false, calls: false });
  assert.equal((await status(scoped, unpaired.line)).state, 'never_paired');
  assert.equal((await scoped.call('capture_report', { ...basic, device: unpaired.id })).result, 'noted');
  const sawUnpaired = await status(scoped, unpaired.line);
  assert.equal(sawUnpaired.state, 'never_paired');
  assert.equal(sawUnpaired.last_try?.by, 'you');
  await update(unpaired.id, { on: false });
  assert.equal((await status(scoped, unpaired.line)).state, 'off');
  assert.equal((await phoneStatus()).state, 'silent');
  assert.equal((await scoped.call('capture_report', basic, feeder.token)).result, 'noted');
  assert.equal((await status(scoped, feeder.line)).state, 'fresh');
  assert.deepEqual((await status(scoped, feeder.line)).feeds, { texts: false, calls: true });
  assert.equal((await report({ queue: 1, oldest_unsent_at: START, battery: 'optimized', sms_permission: false })).result, 'noted');
  scoped.clock.request = at(3 * HOUR - 1);
  assert.equal((await phoneStatus()).state, 'no_permission');
  scoped.clock.request = at(3 * HOUR);
  assert.equal((await phoneStatus()).state, 'silent');
  scoped.clock.request = at(3 * HOUR + 1);
  assert.equal((await phoneStatus()).state, 'silent');
  scoped.clock.landing = scoped.clock.request;
  await report({ queue: 1, oldest_unsent_at: START, battery: 'optimized' });
  assert.equal((await phoneStatus()).state, 'held_back');
  await report({ standby: 'restricted' });
  assert.equal((await phoneStatus()).state, 'held_back');
  await report({ queue: 1, oldest_unsent_at: START });
  assert.equal((await phoneStatus()).state, 'behind');
  await update(phone.id, { calls: false });
  await report({ call_log_permission: false, newest_text_at: at(58_000), newest_call_at: at(59_000) });
  assert.equal(await scoped.raw.land([
    stored(phone.line, 'text', at(15_000)), stored(phone.line, 'text', at(12_000)),
    stored(phone.line, 'call', at(21_000)), stored(phone.line, 'mail', at(80_000)),
  ]), 'landed');
  const agent = String((await owner.call('agent_create', { name: `Reader ${id()}`, level: 'read' })).token);
  const fresh = await status(scoped, phone.line, agent);
  assert.equal(fresh.state, 'fresh');
  assert.equal(fresh.newest_text_at, at(58_000));
  assert.equal(fresh.newest_call_at, at(59_000));
  assert.equal(fresh.stored_text_at, at(15_000));
  assert.equal(fresh.stored_call_at, at(21_000));
  assert.equal((await owner.call('capture_remove', { device: phone.id })).result, 'removed');
  const removed = await phoneStatus();
  assert.equal(removed.state, 'off');
  assert.deepEqual(removed.last_try, fresh.last_try);
});

test('door changes, switch-off, removal and token replacement are checked at landing', async (t) => {
  const phone = await pair();
  let changed = false;
  const switchedDoor = await core(async () => {
    if (!changed) {
      changed = true;
      await update(phone.id, { texts: false });
    }
  });
  const beforeRetry = switchedDoor.raw.queries!();
  const noted = await switchedDoor.call('capture_report', { ...basic, ...android }, phone.token);
  assert.equal(noted.result, 'noted');
  assert.equal((noted.doors as { texts: boolean }).texts, false);
  assert.deepEqual(switchedDoor.landings, ['clash', 'landed']);
  const retryQueries = switchedDoor.raw.queries!() - beforeRetry;
  assert.equal(retryQueries, 8);
  t.diagnostic(`report with one standing retry: ${retryQueries} operation queries`);
  const prior = await reports(phone.line);
  const replaced = await core(async () => { await pair('phone', phone.id); });
  assert.equal((await replaced.call('capture_report', { ...basic, ...android, number: displayNumber }, phone.token)).result, 'not_signed_in');
  assert.deepEqual(replaced.landings, ['clash']);
  assert.deepEqual(await reports(phone.line), prior);
  assert.equal(await numberOf(phone.line), null);

  const targeted = await pair();
  const switchedOff = await core(async () => { await update(targeted.id, { on: false }); });
  assert.equal((await switchedOff.call('capture_report', { ...basic, device: targeted.id })).result, 'switched_off');
  assert.deepEqual(switchedOff.landings, ['clash']);
  assert.deepEqual(await reports(targeted.line), []);
  const removed = await pair();
  const removedDuringReport = await core(async () => {
    assert.equal((await owner.call('capture_remove', { device: removed.id })).result, 'removed');
  });
  assert.equal((await removedDuringReport.call('capture_report', { ...basic, device: removed.id })).result, 'unknown_device');
  assert.deepEqual(removedDuringReport.landings, ['clash']);
  assert.deepEqual(await reports(removed.line), []);
});

test('a revoked person session cannot land a report', async () => {
  const phone = await pair();
  const person = screen(install);
  assert.equal((await person.call('sign_in', { password })).result, 'signed_in');
  let revoked = false;
  const scoped = await core(async () => {
    if (!revoked) {
      revoked = true;
      assert.equal((await person.call('sign_out')).result, 'signed_out');
    }
  }, person);
  assert.equal((await scoped.call('capture_report', { ...basic, device: phone.id })).result, 'unavailable');
  assert.deepEqual(scoped.landings, ['clash', 'clash']);
  assert.deepEqual(await reports(phone.line), []);
});

test('a later landing updates the observation even if its call began earlier', async () => {
  const phone = await pair();
  const laterRequest = await core();
  laterRequest.clock.request = at(5_000);
  laterRequest.clock.landing = at(10_000);
  const earlierRequest = await core(async () => {
    const answer = await laterRequest.call('capture_report', { ...basic, device: phone.id, app_version: '2.0.0', queue: 1, oldest_unsent_at: START });
    assert.equal(answer.result, 'noted');
  });
  earlierRequest.clock.landing = at(11_000);
  assert.equal((await earlierRequest.call('capture_report', { ...basic, ...android }, phone.token)).result, 'noted');
  const latest = await status(earlierRequest, phone.line);
  assert.equal(latest.app_version, basic.app_version);
  assert.deepEqual(latest.last_check_in, { at: at(11_000), by: `device:${phone.id}` });
  assert.equal((await reports(phone.line)).length, 1);
});

test('a previously shipped Sources schema upgrades with its original lines', async () => {
  const oldInstall = await startInstall();
  try {
    const oldDb = (await oldInstall.database()) as unknown as D1Database;
    // The S3 intake installed exactly the first 21 Sources steps.
    const prior = { ...sourcesTables, steps: sourcesTables.steps.slice(0, 21) };
    const old = await openStore(oldDb, [prior]);
    const line = id();
    assert.equal(await old.land([{ sql: 'INSERT INTO sources_lines (id, label, device) VALUES (?, ?, ?)', values: [line, 'Old line', id()] }]), 'landed');
    const upgraded = await openStore(oldDb, [sourcesTables]);
    assert.equal(upgraded.queries!(), 2);
    assert.deepEqual(await captureFreshness(upgraded), [{ line, last_check_in: null, last_try: null }]);
    assert.equal((await openStore(oldDb, [sourcesTables])).queries!(), 1);
  } finally {
    await oldInstall.close();
  }
});

test('status and freshness do not make a database round trip per line', async (t) => {
  // Measure reported D1 rows and the complete operation answer at two line
  // counts. These fixtures make no claim about the unpaged response ceiling.
  const probe = await pair();
  const reportDoor = await core();
  const startQueries = reportDoor.raw.queries!();
  const checkIn = await reportDoor.call('capture_report', { ...basic, ...android, number: displayNumber }, probe.token);
  assert.equal(checkIn.result, 'noted');
  const reportQueries = reportDoor.raw.queries!() - startQueries;
  assert.equal(reportQueries, 4); // identity, Access target, Sources binding, one batch
  t.diagnostic(`phone report with a number: ${reportQueries} operation queries, ${Buffer.byteLength(JSON.stringify(checkIn))} answer bytes`);
  async function measuredStatus(linesAdded: number) {
    const scoped = await core();
    const before = scoped.raw.queries!();
    const answer: Answer = await scoped.call('capture_status', {});
    assert.equal(answer.result, 'status');
    const queries = scoped.raw.queries!() - before + scoped.reads.length;
    assert.equal(queries, 4); // identity, Access standing, Sources lines and one owner proof aggregate
    assert.deepEqual(answer.automatic_direct_voicemail, { accepted: 0, transcript_completed: 0 });
    assert.equal(scoped.reads.length, 1);
    const [measured] = scoped.reads;
    const planned = await rows<{ detail: string }>(`EXPLAIN QUERY PLAN ${measured!.sql}`);
    for (const name of ['sources_latest_text', 'sources_latest_call']) assert.ok(planned.some(({ detail }) => detail.includes(name)));
    const lineCount = (answer.lines as unknown[]).length;
    t.diagnostic(`${lineCount} lines (+${linesAdded}), ${queries} operation queries, ${measured!.rows} Sources rows read, ${Buffer.byteLength(JSON.stringify(answer))} answer bytes`);
    return lineCount;
  }
  const before = await measuredStatus(0);
  const scoped = await core();
  const inserts: Write[] = [];
  const added = 32;
  for (let index = 0; index < added; index += 1) {
    const line = id();
    inserts.push({ sql: 'INSERT INTO sources_lines (id, label, device) VALUES (?, ?, ?)', values: [line, 'Fixture line', id()] });
    for (let item = 0; item < 16; item += 1) {
      inserts.push(stored(line, item % 2 === 0 ? 'text' : 'call', at(item)));
    }
  }
  for (let chunk = 0; chunk < inserts.length; chunk += 100) assert.equal(await scoped.raw.land(inserts.slice(chunk, chunk + 100)), 'landed');
  assert.equal(await measuredStatus(added), before + added);
  const beforeFreshness = scoped.raw.queries!();
  assert.equal((await captureFreshness(scoped.raw)).length, before + added);
  assert.equal(scoped.raw.queries!() - beforeFreshness, 1);
});
