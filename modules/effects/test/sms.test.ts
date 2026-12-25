import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { checkInput, isOperation } from '../../../contracts/operation.ts';
import type { Operation } from '../../../contracts/operation.ts';
import { acknowledgeSmsJob } from '../../../contracts/sms-send.ts';
import { openDoor } from '../../operations/src/door.ts';
import { smsOperations, smsWork } from '../src/sms.ts';
import { smsBriefOrigin, smsExample, smsFixture, smsOwner, smsStartTime } from './helpers/sms.ts';

function value<T>(result: { result: 'ok'; value: T } | { result: string }): T {
  assert.ok(result.result === 'ok' && 'value' in result, result.result);
  return result.value;
}

const expiry = '2026-01-02T03:19:00.000Z';
const after = '2026-01-02T03:20:00.000Z';
const chronologyGuard = /NOT EXISTS \(SELECT 1 FROM fixture_clock WHERE at < \?\)/;
const elapsedWindow = /\(SELECT elapsed_ms FROM fixture_continuity WHERE epoch = \?\) BETWEEN \? AND \?/;
const reachMeasuredCutoff = { sql: 'UPDATE fixture_continuity SET elapsed_ms = ?', values: [15 * 60_000] };
const send = (d: { door: ReturnType<typeof openDoor> }, input: Record<string, unknown> = smsExample) =>
  d.door.run(smsOwner, 'text_send', input);
const status = (d: { door: ReturnType<typeof openDoor> }, intent = smsExample.intent) =>
  d.door.run(smsOwner, 'text_send_status', { intent });

test('the phone ACK stays compatible while the install keeps a protected reservation comparison', async (t) => {
  for (const format of ['protected', 'historical reservation', 'historical pickup'] as const) {
    const f = await smsFixture(t);
    let d = await f.start();
    assert.equal((await send(d, { ...smsExample, text: 'Fictional envelope' })).answer.result, 'accepted');
    const job = value(await d.outbox.reserve(smsExample.intent, smsExample.intent, smsExample.phone));
    const expected = await acknowledgeSmsJob(job);
    assert.ok(expected);
    const read = async () => (await d.store.rows<{ payload: string | null; job: string | null; digest: string }>(
      'SELECT payload, job, digest FROM effects_sms_attempts'))[0]!;
    const legacy = () => d.store.land([{ sql: 'UPDATE effects_sms_attempts SET digest = ? WHERE intent = ? AND attempt = ?',
      values: [expected.digest, job.intent, job.attempt] }]);
    const reserved = await read();
    assert.equal(reserved.payload, null);
    assert.ok(reserved.job !== null);
    assert.ok(/^sms-v1:[0-9a-f]{64}$/.test(reserved.digest) && reserved.digest !== expected.digest);
    if (format === 'historical reservation') assert.equal(await legacy(), 'landed');

    const other = { ...job, parts: ['Different fictional envelope'] };
    const mismatched = await acknowledgeSmsJob(other);
    assert.ok(mismatched);
    assert.equal(await d.outbox.verifyActiveReservation(other, job.phone), false);
    assert.equal(await d.outbox.verifyReservation(other, job.phone), false);
    assert.equal((await d.outbox.adopt(mismatched, job.phone)).result, 'refused');
    const saved = await d.saveOnPhone(job);
    assert.deepEqual(saved, expected);
    const committed = value(await d.outbox.adopt(saved, job.phone));
    assert.equal(await d.savePickup(committed), true);
    const adopted = await read();
    assert.equal(adopted.payload, null);
    assert.equal(adopted.job, null);
    assert.ok(adopted.digest === reserved.digest);
    if (format === 'historical pickup') assert.equal(await legacy(), 'landed');

    d = await f.start({ at: expiry, downtimeMs: 15 * 60_000 });
    assert.equal(await d.outbox.verifyReservation(job, job.phone), true);
    assert.equal(await d.outbox.verifyReservation(other, job.phone), false);
    assert.equal(await d.outbox.verifyReservation(job, 'phone2'), false);
    assert.equal(await d.outbox.verifyActiveReservation(job, job.phone), false);
    assert.equal((await d.outbox.adopt(mismatched, job.phone)).result, 'refused');
    assert.deepEqual(value(await d.outbox.adopt(saved, job.phone)), committed);
    assert.equal(await d.submit(committed), true);
    assert.equal(await d.submit(committed), false);
    assert.equal(d.radio.length, 1);
  }
});

test('accepted and refused SMS use private request comparisons without changing historical or other kept answers', async (t) => {
  const f = await smsFixture(t);
  let d = await f.start();
  const approval = { ...smsExample, text: 'Fictional short reply' };
  const refused = { ...approval, intent: 'refusedsms', request_id: 'refused-sms-one' };
  const another = { ...refused, request_id: 'refused-sms-two' };
  const accepted = (await send(d, approval)).answer;
  assert.equal(accepted.result, 'accepted');
  await d.time(expiry);
  assert.equal(value(await d.outbox.expire(approval.intent)).state, 'expired');
  await d.source('refused');
  const declined = (await send(d, refused)).answer;
  assert.equal(declined.result, 'refused');
  assert.equal((await send(d, another)).answer.result, 'refused');

  const rows = await d.store.rows<{ request_id: string; fingerprint: string; answer: string }>(
    'SELECT request_id, fingerprint, answer FROM operations_requests ORDER BY request_id');
  assert.equal(rows.length, 3);
  const protectedValue = /^sms-v1:[0-9a-f]{64}$/;
  assert.ok(rows.every(({ fingerprint }) => protectedValue.test(fingerprint)), 'Every kept SMS comparison is protected.');
  assert.equal(new Set(rows.map(({ fingerprint }) => fingerprint)).size, rows.length);
  const outbox = await d.store.rows<{ fingerprint: string; target_hash: string }>('SELECT * FROM effects_sms_outbox');
  assert.equal(outbox.length, 1);
  assert.ok(protectedValue.test(outbox[0]!.fingerprint), 'The stored approval comparison is protected.');
  assert.ok(protectedValue.test(outbox[0]!.target_hash), 'The stored recipient comparison is protected.');
  assert.deepEqual(await d.store.rows('SELECT payload, job, digest FROM effects_sms_attempts'), [{ payload: null, job: null, digest: null }]);
  const activity = await d.store.rows('SELECT * FROM activity ORDER BY rowid');
  const evidence = JSON.stringify([rows, outbox, activity]);
  assert.ok(!evidence.includes(approval.text) && !evidence.includes(approval.to));
  assert.ok(!JSON.stringify(activity).includes('sms-v1:'));

  d = await f.start();
  assert.deepEqual((await send(d, approval)).answer, accepted);
  assert.deepEqual((await send(d, refused)).answer, declined);
  assert.deepEqual(await d.store.rows('SELECT * FROM activity ORDER BY rowid'), activity);
  assert.equal((await send(d, { ...refused, to: '+12025550102' })).answer.result, 'request_id_reused');

  const smsSend = smsOperations.find(({ name }) => name === 'text_send')!;
  for (const input of [approval, refused]) {
    const checked = checkInput(smsSend, input);
    assert.ok(checked.ok);
    const fields = Object.keys(checked.input).filter((field) => field !== 'request_id').sort().map((field) => [field, checked.input[field]]);
    const legacy = createHash('sha256').update(JSON.stringify(['text_send', 'you', fields])).digest('hex');
    assert.equal(await d.store.land([{ sql: 'UPDATE operations_requests SET fingerprint = ? WHERE request_id = ?',
      values: [legacy, input.request_id] }]), 'landed');
  }
  const beforeReplay = await d.store.rows('SELECT * FROM activity ORDER BY rowid');
  assert.deepEqual((await send(d, approval)).answer, accepted);
  assert.deepEqual((await send(d, refused)).answer, declined);
  assert.deepEqual(await d.store.rows('SELECT * FROM activity ORDER BY rowid'), beforeReplay);
  assert.equal((await send(d, { ...approval, text: 'Changed fictional reply' })).answer.result, 'request_id_reused');

  const probe: Operation = { name: 'probe_keep', level: 'you', part: 'probe', changes: true, request_id: true,
    meaning: 'Record a fictional result.', input: {}, results: { accepted: 'Recorded.' } };
  const both = openDoor({ store: d.store, operations: [...smsOperations, probe],
    work: { ...d.outbox.work, probe_keep: async () => ({ answer: { result: 'accepted', description: 'Recorded.' } }) } });
  assert.equal((await both.run(smsOwner, probe.name, { request_id: another.request_id })).answer.result, 'request_id_reused');
  const otherRequest = { request_id: 'probe-kept-request' };
  const first = await both.run(smsOwner, probe.name, otherRequest);
  assert.equal(first.answer.result, 'accepted');
  assert.deepEqual(await both.run(smsOwner, probe.name, otherRequest), first);
  assert.equal((await both.run(smsOwner, 'text_send', { ...approval, ...otherRequest })).answer.result, 'request_id_reused');

  const unavailable = openDoor({ store: d.store, operations: smsOperations,
    work: smsWork(d.store, { ...d.simulation, matchKey: undefined }) });
  const keyless = { ...approval, request_id: 'no-comparison-key' };
  assert.equal((await send({ door: unavailable }, keyless)).answer.result, 'unavailable');
  assert.deepEqual(await d.store.rows('SELECT request_id FROM operations_requests WHERE request_id = ?', keyless.request_id), []);
});

test('SMS upgrade is additive and only a guarded, exact owner request can queue a text', async (t) => {
  assert.ok(smsOperations.every(isOperation));
  const d = await (await smsFixture(t, true)).start();
  assert.deepEqual(await d.store.rows('SELECT draft, state FROM effects_send_claims'), [{ draft: 'draft1', state: 'held' }]);
  const disabled = openDoor({ store: d.store, work: smsWork(d.store), operations: smsOperations });
  assert.equal((await disabled.run(smsOwner, 'text_send_attempt_status', { intent: smsExample.intent })).answer.result, 'unavailable');
  assert.equal((await disabled.run(smsOwner, 'text_send', smsExample)).answer.result, 'unavailable');
  assert.equal((await disabled.run(smsOwner, 'text_send_status', { intent: smsExample.intent })).answer.result, 'unavailable');
  assert.equal((await disabled.run(smsOwner, 'text_send_cancel', { intent: smsExample.intent, request_id: 'cancel-off' })).answer.result, 'unavailable');
  assert.equal((await d.door.run({ kind: 'agent', id: 'agent1', name: 'Fabricated agent', level: 'act', on: true },
    'text_send', { ...smsExample, request_id: 'agent-denial' })).answer.result, 'not_allowed');
  assert.equal((await d.door.run({ kind: 'device', id: 'device1', on: true,
    doors: { texts: true, calls: false, contacts_in: false, people_out: false } },
    'text_send', { ...smsExample, request_id: 'device-denial' })).answer.result, 'not_allowed');
  assert.equal((await send(d, { ...smsExample, confirm: false, request_id: 'missing-confirmation' })).answer.result, 'invalid_input');
  for (const [request_id, change] of [
    ['wrong-line', { line: 'line2' }], ['wrong-phone', { phone: 'phone2' }], ['stale-revision', { revision: 'old' }],
    ['wrong-target', { to: '+12025550102' }], ['wrong-thread', { thread: 'thread2' }],
  ] as const) {
    assert.equal((await send(d, { ...smsExample, ...change, request_id })).answer.result, 'refused');
  }
  await d.source('unavailable');
  assert.equal((await send(d, { ...smsExample, request_id: 'missing-read' })).answer.result, 'unavailable');
  await d.source('eligible');
  d.raceSource(() => d.source('eligible', 'revision2'));
  assert.notEqual((await send(d, { ...smsExample, request_id: 'stale-at-landing' })).answer.result, 'accepted');
  assert.deepEqual(await d.store.rows('SELECT intent FROM effects_sms_outbox'), []);
  await d.source('eligible');

  const [first, repeat] = await Promise.all([send(d), send(d)]);
  assert.equal(first.answer.result, 'accepted', JSON.stringify([first.answer.result, repeat.answer.result,
    await d.store.rows('SELECT intent FROM effects_sms_outbox')]));
  assert.deepEqual(repeat.answer, first.answer);
  assert.equal((await send(d, { ...smsExample, text: 'Different fabricated words.' })).answer.result, 'request_id_reused');
  assert.equal((await send(d, { ...smsExample, request_id: 'duplicate-intent' })).answer.result, 'request_id_reused');
  assert.deepEqual(await d.store.rows('SELECT attempt FROM effects_sms_attempts'), [{ attempt: smsExample.intent }]);
  const events = await d.store.rows('SELECT * FROM activity');
  const checked = d.checkCount();
  const observed = (await status(d)).answer;
  assert.equal(observed.result, 'found');
  assert.deepEqual(observed.status, first.answer.status);
  assert.equal(d.checkCount(), checked);
  assert.deepEqual(await d.store.rows('SELECT * FROM activity'), events);
  const kept = await d.store.rows('SELECT * FROM operations_requests');
  for (const safe of [first, repeat, observed, events, kept]) {
    assert.ok(!JSON.stringify(safe).includes(smsExample.to));
    assert.ok(!JSON.stringify(safe).includes('A fabricated sample.'));
  }

  const { thread: _thread, ...base } = smsExample;
  assert.equal((await send(d, { ...base, request_id: 'threadless-one', intent: 'sample2', message: 'text1' })).answer.result, 'accepted');
  assert.equal((await send(d, { ...base, ...smsBriefOrigin, request_id: 'brief-text-one', intent: 'sample3' })).answer.result, 'accepted');
  const callReply = { ...base, request_id: 'brief-call-one', intent: 'sample4', origin: 'call', matter: 'matter2', call: 'call1' };
  for (const [request_id, change] of [
    ['unlinked-call', { call: 'call2' }], ['wrong-call-matter', { matter: 'matter3' }], ['wrong-call-option', { to: '+12025550102' }],
  ] as const) {
    assert.equal((await send(d, { ...callReply, ...change, request_id })).answer.result, 'refused');
  }
  const beforeRelink = d.checkCount();
  d.raceSource(() => d.relinkCall('matter3'));
  assert.equal((await send(d, callReply)).answer.result, 'refused');
  assert.equal(d.checkCount(), beforeRelink + 2);
  assert.equal((await status(d, callReply.intent)).answer.result, 'not_found');
  await d.relinkCall('matter2');
  assert.equal((await send(d, { ...callReply, request_id: 'brief-call-reapproved' })).answer.result, 'accepted');
});

test('the Brief SMS fixture requires the exact linked matter, message, line, thread and revision', async (t) => {
  const f = await smsFixture(t);
  let d = await f.start();
  const approval = { ...smsExample, ...smsBriefOrigin };
  for (const [request_id, changed] of [
    ['alternate-message', { message: 'differenttext' }], ['wrong-thread', { thread: 'thread2' }],
    ['missing-thread', { thread: undefined }], ['wrong-matter', { matter: 'matter3' }],
    ['wrong-line', { line: 'line2' }], ['stale-selection', { revision: 'old' }],
  ] as const) {
    assert.equal((await send(d, { ...approval, ...changed, request_id })).answer.result, 'refused', request_id);
  }
  await d.relink(null);
  assert.equal((await send(d, { ...approval, request_id: 'removed-link' })).answer.result, 'refused');
  await d.relink(smsBriefOrigin.matter);
  d.raceSource(() => d.relink('movedmatter'));
  assert.equal((await send(d, { ...approval, request_id: 'moved-at-approval' })).answer.result, 'refused');
  assert.equal((await status(d)).answer.result, 'not_found');
  await d.relink(smsBriefOrigin.matter);
  assert.equal((await send(d, approval)).answer.result, 'accepted');
  const job = value(await d.outbox.reserve(approval.intent, approval.intent, 'phone1'));
  const ack = await d.saveOnPhone(job);
  d.raceSource(() => d.relink('movedbeforepickup'));
  assert.equal((await d.outbox.adopt(ack, 'phone1')).result, 'changed_since');
  d = await f.start();
  assert.equal((await d.outbox.adopt(ack, 'phone1')).result, 'refused');
  assert.deepEqual(await d.store.rows('SELECT pickup, journal FROM effects_sms_attempts'), [{ pickup: null, journal: null }]);
  assert.deepEqual((await d.outbox.history(job.intent)).map(({ status }) => status.state), ['queued']);
  assert.deepEqual(d.radio, []);
});

test('the phone and install recover across persisted handoff and claim only once', async (t) => {
  const fixture = await smsFixture(t);
  let d = await fixture.start();
  assert.equal((await send(d)).answer.result, 'accepted');
  const parts = ['  A fabricated sample.\n', 'Second part. '];
  assert.equal((await d.outbox.reserve(smsExample.intent, smsExample.intent, 'phone2', parts)).result, 'refused');
  assert.equal((await d.outbox.reserve(smsExample.intent, 'competing', 'phone1', parts)).result, 'refused');
  assert.equal((await d.outbox.reserve(smsExample.intent, smsExample.intent, 'phone1', ['Wrong words'])).result, 'refused');
  const job = value(await d.outbox.reserve(smsExample.intent, smsExample.intent, 'phone1', parts));
  d = await fixture.start();
  assert.deepEqual(value(await d.outbox.pending('phone1')), [{ intent: job.intent, attempt: job.attempt, accepted_at: smsStartTime }]);
  assert.deepEqual(value(await d.outbox.pending('phone2')), []);
  assert.deepEqual(value(await d.outbox.reserve(smsExample.intent, smsExample.intent, 'phone1')), job);
  assert.equal((await d.outbox.reserve(smsExample.intent, smsExample.intent, 'phone1', [smsExample.text])).result, 'refused');
  const ack = await d.saveOnPhone(job);
  assert.ok(ack);
  d = await fixture.start();
  assert.deepEqual(await d.saveOnPhone(job), ack);
  const otherAck = { ...ack, digest: '0'.repeat(64) };
  const attempts = await Promise.all([d.outbox.adopt(ack, 'phone1'), d.outbox.adopt(ack, 'phone1'), d.outbox.adopt(otherAck, 'phone1')]);
  assert.equal(attempts[2].result, 'refused');
  const adopted = attempts.find((result) => result.result === 'ok');
  assert.ok(adopted);
  const pickup = adopted.value;
  d = await fixture.start();
  assert.equal(await d.submit(pickup), false);
  assert.deepEqual(value(await d.outbox.adopt(ack, 'phone1')), pickup);
  assert.equal(await d.savePickup(pickup), true);
  assert.deepEqual(await d.store.rows('SELECT payload, job FROM effects_sms_attempts'), [{ payload: null, job: null }]);
  await d.time(after);
  assert.deepEqual(value(await d.outbox.adopt(ack, 'phone1')), pickup);
  const wins = await Promise.all([d.submit(pickup), d.submit(pickup)]);
  assert.equal(wins.filter(Boolean).length, 1);
  d = await fixture.start();
  assert.equal(await d.submit(pickup), false);
  assert.deepEqual(d.radio.map((call) => call.attempt), [pickup.attempt]);
  assert.deepEqual(await d.phoneStore.rows('SELECT job, prospective FROM phone_pending'), [{ job: null, prospective: 1 }]);

  const observe = async (parts: { index: number; send: string; delivery: boolean }[]) => value(await d.outbox.settle(
    pickup.intent, pickup.attempt, pickup.phone, { kind: 'receipt', evidence: {
      intent: pickup.intent, attempt: pickup.attempt, phone: pickup.phone, line: pickup.line, parts,
    } },
  ));
  const truncated = { intent: pickup.intent, attempt: pickup.attempt, phone: pickup.phone, line: pickup.line,
    parts: [{ index: 0, send: 'sent', delivery: false }] };
  assert.equal((await d.outbox.settle(pickup.intent, pickup.attempt, pickup.phone,
    { kind: 'receipt', evidence: truncated })).result, 'refused');
  assert.equal((await observe([{ index: 0, send: 'unknown', delivery: true }, { index: 1, send: 'unknown', delivery: false }])).state, 'partial');
  assert.equal((await observe([{ index: 0, send: 'unknown', delivery: true }, { index: 1, send: 'sent', delivery: false }])).state, 'awaiting_send_confirmation');
  assert.equal((await observe([{ index: 0, send: 'sent', delivery: false }, { index: 1, send: 'sent', delivery: false }])).state, 'sent');
  assert.equal((await observe([{ index: 0, send: 'sent', delivery: false }, { index: 1, send: 'sent', delivery: true }])).state, 'delivered');
  assert.deepEqual((await d.outbox.history(pickup.intent)).map(({ status }) => status.state),
    ['queued', 'sending', 'partial', 'awaiting_send_confirmation', 'sent', 'delivered']);
  assert.deepEqual(d.radio.map((call) => call.attempt), [pickup.attempt]);
});

test('a stale first ACK cannot extend expiry and permanent revocation lands with its source guard', async (t) => {
  const d = await (await smsFixture(t)).start();
  assert.equal((await send(d)).answer.result, 'accepted');
  const job = value(await d.outbox.reserve(smsExample.intent, smsExample.intent, 'phone1'));
  const ack = await d.saveOnPhone(job);
  assert.ok(ack);
  d.raceSource(async () => {
    await d.advanceElapsed(15 * 60_000);
  });
  assert.equal((await d.outbox.adopt(ack, 'phone1')).result, 'refused');
  assert.equal((await d.outbox.history(job.intent)).at(-1)?.status.state, 'expired');
  await d.time(expiry);
  assert.deepEqual(value(await d.outbox.pending('phone1')), []);
  assert.equal((await d.outbox.adopt(ack, 'phone1')).result, 'refused');
  assert.equal(value(await d.outbox.expire(job.intent)).state, 'expired');
  assert.deepEqual(await d.store.rows('SELECT payload, job, pickup FROM effects_sms_attempts'), [{ payload: null, job: null, pickup: null }]);
  assert.equal((await send(d, { ...smsExample, request_id: 'cannot-renew' })).answer.result, 'request_id_reused');

  const second = { ...smsExample, intent: 'sample2', request_id: 'fresh-confirmation' };
  assert.equal((await send(d, second)).answer.result, 'accepted');
  const fresh = value(await d.outbox.reserve(second.intent, second.intent, 'phone1'));
  const freshAck = await d.saveOnPhone(fresh);
  await d.source('revoked');
  d.raceSource(() => d.source('eligible'));
  assert.equal((await d.outbox.adopt(freshAck, 'phone1')).result, 'changed_since');
  assert.equal((await d.outbox.history(second.intent)).at(-1)?.status.state, 'queued');
  await d.source('revoked', 'revocation1');
  assert.deepEqual(await d.recover(), []);
  assert.deepEqual(await d.phoneStore.rows('SELECT job FROM phone_pending WHERE intent = ?', second.intent),
    [{ job: JSON.stringify(fresh) }]);
  assert.equal((await d.outbox.adopt(freshAck, 'phone1')).result, 'refused');
  assert.equal((await d.outbox.history(second.intent)).at(-1)?.status.state, 'stopped');
  const [row] = await d.store.rows<{ stop: string }>("SELECT stop FROM effects_sms_outbox WHERE intent = 'sample2'");
  assert.deepEqual(JSON.parse(row.stop), { at: expiry, source_revision: 'revocation1' });
  assert.deepEqual(await d.recover(), []);
  assert.deepEqual(await d.phoneStore.rows('SELECT job FROM phone_pending WHERE intent = ?', second.intent), [{ job: null }]);
  await d.source('eligible');
  assert.equal((await d.outbox.adopt(freshAck, 'phone1')).result, 'refused');
});

test('a lost claim stays unresolved, and only complete correlated proof permits an explicit retry', async (t) => {
  const fixture = await smsFixture(t);
  let d = await fixture.start();
  assert.equal((await send(d)).answer.result, 'accepted');
  const job = value(await d.outbox.reserve(smsExample.intent, smsExample.intent, 'phone1', ['  A fabricated sample.\n', 'Second part. ']));
  const a = value(await d.outbox.adopt(await d.saveOnPhone(job), 'phone1'));
  assert.equal(await d.savePickup(a), true);
  assert.equal(await d.submit(a, 'install_claim'), false);
  d = await fixture.start();
  assert.deepEqual(await d.recover(), []);
  assert.equal(await d.submit(a), false);
  assert.deepEqual(d.radio, []);
  const unknown = (await d.outbox.history(a.intent)).at(-1)?.status;
  assert.equal(unknown?.state, 'unknown');
  assert.deepEqual((await status(d)).answer.status, unknown);
  assert.deepEqual(await d.phoneStore.rows('SELECT job, prospective FROM phone_pending'), [{ job: null, prospective: null }]);
  const retry = { ...smsExample, attempt: 'retry1', retry_of: a.attempt, request_id: 'explicit-retry-1' };
  assert.equal((await send(d, { ...retry, request_id: 'too-soon' })).answer.result, 'refused');
  const evidence = { intent: a.intent, line: a.line, phone: a.phone, attempt: a.attempt,
    parts: [{ index: 0, send: 'not_sent', delivery: false }, { index: 1, send: 'unknown', delivery: false }] };
  assert.equal(value(await d.outbox.settle(a.intent, a.attempt, a.phone, { kind: 'receipt', evidence })).state, 'unknown');
  const complete = { ...evidence, parts: evidence.parts.map((part) => ({ ...part, send: 'not_sent' })) };
  assert.equal(value(await d.outbox.settle(a.intent, a.attempt, a.phone, { kind: 'receipt', evidence: complete })).state, 'not_sent');
  assert.equal((await send(d, { ...retry, retry_of: 'incorrect', request_id: 'wrong-predecessor' })).answer.result, 'refused');
  assert.equal((await send(d, retry)).answer.result, 'accepted');
  assert.equal((await send(d, { ...retry, attempt: 'competing', request_id: 'competing-retry' })).answer.result, 'refused');
  const bJob = value(await d.outbox.reserve(a.intent, 'retry1', 'phone1'));
  assert.equal(bJob.retry_of, a.attempt);
  assert.equal(bJob.claimed_at, smsStartTime);
  const b = value(await d.outbox.adopt(await d.saveOnPhone(bJob), 'phone1'));
  assert.equal(await d.savePickup(b), true);
  assert.equal(value(await d.outbox.settle(b.intent, b.attempt, b.phone, { kind: 'close_unsubmitted' })).state, 'not_sent');
  const third = { ...smsExample, attempt: 'retry2', retry_of: b.attempt, request_id: 'explicit-retry-2' };
  assert.equal((await send(d, third)).answer.result, 'accepted');
  const cJob = value(await d.outbox.reserve(a.intent, 'retry2', 'phone1'));
  const cAck = await d.saveOnPhone(cJob);
  assert.ok(cAck);
  d = await fixture.start();
  const late = { ...evidence, parts: [{ index: 0, send: 'sent', delivery: false }, { index: 1, send: 'unknown', delivery: false }] };
  const held = value(await d.outbox.settle(a.intent, a.attempt, a.phone, { kind: 'receipt', evidence: late }));
  assert.equal(held.state, 'conflict');
  assert.deepEqual(held.receipt?.parts, complete.parts);
  assert.deepEqual(held.conflict?.parts, late.parts);
  assert.equal(await d.submit(b), false);
  assert.equal((await d.outbox.adopt(cAck, 'phone1')).result, 'refused');
  assert.equal((await d.outbox.reserve(a.intent, 'another', 'phone1')).result, 'refused');
  assert.deepEqual(await d.store.rows("SELECT payload, job FROM effects_sms_attempts WHERE attempt = 'retry2'"),
    [{ payload: null, job: null }]);
  assert.equal((await d.outbox.history(a.intent)).at(-1)?.transition?.kind, 'older_attempt_conflict');
  assert.deepEqual(d.radio, []);
});

test('a positive receipt after prospective submission and restart cannot prove radio handoff', async (t) => {
  const fixture = await smsFixture(t);
  let d = await fixture.start();
  assert.equal((await send(d)).answer.result, 'accepted');
  const job = value(await d.outbox.reserve(smsExample.intent, smsExample.intent, 'phone1'));
  const pickup = value(await d.outbox.adopt(await d.saveOnPhone(job), 'phone1'));
  assert.equal(await d.savePickup(pickup), true);
  assert.equal(await d.submit(pickup, 'phone_fence'), false);
  d = await fixture.start();
  assert.deepEqual(await d.phoneStore.rows('SELECT job, prospective FROM phone_pending'), [{ job: null, prospective: 1 }]);
  assert.deepEqual(await d.recover(), []);
  assert.equal(await d.submit(pickup), false);
  const unknown = (await d.outbox.history(pickup.intent)).at(-1)?.status;
  assert.equal(unknown?.state, 'unknown');
  assert.deepEqual((await status(d)).answer.status, unknown);
  assert.deepEqual(await d.recover(), []);
  assert.deepEqual((await d.outbox.history(pickup.intent)).at(-1)?.status, unknown);
  const retained = value(await d.outbox.settle(pickup.intent, pickup.attempt, pickup.phone, { kind: 'receipt', evidence: {
    intent: pickup.intent, attempt: pickup.attempt, phone: pickup.phone, line: pickup.line,
    parts: [{ index: 0, send: 'sent', delivery: true }],
  } }));
  assert.deepEqual(retained, unknown);
  assert.equal((await status(d)).answer.hold, null);
  assert.equal((await d.outbox.settle(pickup.intent, pickup.attempt, pickup.phone, { kind: 'receipt', evidence: {
    intent: pickup.intent, attempt: pickup.attempt, phone: pickup.phone, line: pickup.line,
    parts: [{ index: 0, send: 'not_sent', delivery: false }],
  } })).result, 'changed_since');
  const contradicted = (await status(d)).answer;
  assert.deepEqual(contradicted.status, unknown);
  assert.deepEqual(contradicted.hold, { intent: pickup.intent, handed_off: false });
  assert.equal((await send(d, { ...smsExample, attempt: 'retry1', retry_of: pickup.attempt,
    request_id: 'retry-conflicting-observations' })).answer.result, 'refused');
  assert.equal((await d.door.run(smsOwner, 'text_send_attempt_status', { intent: pickup.intent })).answer.result, 'not_found');
  assert.equal((await d.store.rows('SELECT 1 FROM effects_sms_held_receipts WHERE intent = ?', pickup.intent)).length, 2);
  assert.deepEqual(d.radio, []);
});

test('submission claim and never-submitted closure compare the same durable journal', async (t) => {
  const d = await (await smsFixture(t)).start();
  assert.equal((await send(d)).answer.result, 'accepted');
  const a = value(await d.outbox.adopt(await d.saveOnPhone(value(await d.outbox.reserve(smsExample.intent, smsExample.intent, 'phone1'))), 'phone1'));
  const [close, claim] = await Promise.all([
    d.outbox.settle(a.intent, a.attempt, a.phone, { kind: 'close_unsubmitted' }),
    d.outbox.claim(a.intent, a.attempt, a.phone),
  ]);
  assert.equal(Number(close.result === 'ok') + Number(claim.result === 'ok'), 1);
  if (close.result === 'ok') {
    assert.equal(close.value.state, 'not_sent');
    assert.equal(close.value.receipt?.parts, 'not_submitted');
    const contradictory = { intent: a.intent, phone: a.phone, line: a.line, attempt: a.attempt,
      parts: [{ index: 0, send: 'unknown', delivery: false }] };
    assert.equal(value(await d.outbox.settle(a.intent, a.attempt, a.phone, { kind: 'receipt', evidence: contradictory })).state, 'conflict');
  } else {
    assert.equal(value(await d.outbox.settle(a.intent, a.attempt, a.phone, { kind: 'indeterminate' })).state, 'unknown');
  }
  assert.equal((await d.outbox.claim(a.intent, a.attempt, a.phone)).result, 'refused');
  await d.time(after);
  assert.equal((await send(d, { ...smsExample, attempt: 'late1', retry_of: a.attempt, request_id: 'late-retry-one' })).answer.result, 'refused');
});

test('pickup and final landing both enforce the original exclusive cutoff and roll back all dependent writes', async (t) => {
  const d = await (await smsFixture(t)).start();
  async function offer(intent: string, retryOf?: string) {
    const key = retryOf ? 'retry' + intent : intent;
    const input = { ...smsExample, intent, request_id: 'request-' + key,
      ...(retryOf ? { attempt: key, retry_of: retryOf } : {}) };
    assert.equal((await send(d, input)).answer.result, 'accepted');
    const job = value(await d.outbox.reserve(intent, key, 'phone1'));
    assert.equal(job.expires_at, expiry);
    const ack = await d.saveOnPhone(job);
    assert.ok(ack);
    return ack;
  }
  const inPickup = await offer('inpickup');
  const timely = await offer('timely');
  const exact = await offer('exact');
  const late = await offer('late');
  const earlier = value(await d.outbox.adopt(await offer('retryroot'), 'phone1'));
  assert.equal(value(await d.outbox.settle(earlier.intent, earlier.attempt, earlier.phone,
    { kind: 'close_unsubmitted' })).state, 'not_sent');
  const inFinal = await offer(earlier.intent, earlier.attempt);

  const justBefore = '2026-01-02T03:18:59.999Z';
  await d.time(justBefore);
  const committed = value(await d.outbox.adopt(timely, 'phone1'));
  assert.equal(committed.adopted_at, justBefore);
  const land = d.store.land;
  const readIntent = (id: string) => Promise.all([
    d.store.rows('SELECT * FROM effects_sms_outbox WHERE intent = ?', id),
    d.store.rows('SELECT * FROM effects_sms_attempts WHERE intent = ? ORDER BY attempt', id),
    d.outbox.history(id),
  ]);
  for (const phase of ['pickup', 'final'] as const) {
    const ack = phase === 'pickup' ? inPickup : inFinal;
    let exercised = false;
    d.store.land = (writes) => {
      const decisionIdx = writes.findIndex(({ sql }) => sql.includes('WITH decided AS MATERIALIZED'));
      if (decisionIdx < 0) return land(writes);
      const pickupIdx = writes.findIndex(({ sql }) => sql.includes('SET pickup = ?, journal = ?'));
      const last = writes.at(-1);
      assert.ok(last && pickupIdx > decisionIdx && pickupIdx < writes.length - 1);
      assert.match(writes[decisionIdx].sql, /WHEN elapsed >= \? THEN json_object\('reason', 'elapsed'/);
      assert.deepEqual(writes[decisionIdx].values.slice(0, 3), [d.continuityEpoch(), 0, 15 * 60_000]);
      assert.match(last.sql, chronologyGuard);
      if (phase === 'final') assert.match(writes.at(-2)?.sql ?? '', /SET retired_version/);
      exercised = true;
      const at = phase === 'pickup' ? expiry : after;
      const tick = { sql: 'UPDATE fixture_clock SET at = ?', values: [at] };
      const rollback = { sql: 'UPDATE fixture_clock SET at = ?', values: [justBefore] };
      // Cutoff observed at the single authoritative commit-time decision closes durably even if clock rolls back before pickup/final.
      return land([
        ...writes.slice(0, decisionIdx),
        tick, reachMeasuredCutoff,
        writes[decisionIdx],
        rollback,
        ...writes.slice(decisionIdx + 1),
      ]);
    };
    try {
      assert.equal((await d.outbox.adopt(ack, 'phone1')).result, 'refused');
    } finally {
      d.store.land = land;
    }
    assert.ok(exercised);
    assert.deepEqual(await d.store.rows('SELECT at FROM fixture_clock'), [{ at: justBefore }]);
    const [outboxRows, attemptRows, hist] = await readIntent(ack.intent);
    assert.equal((outboxRows[0] as { cutoff_closed: number | null }).cutoff_closed, 1);
    if (phase === 'pickup') {
      assert.deepEqual(hist.map(({ status }) => status.state), ['queued', 'expired']);
      assert.equal((attemptRows[0] as { pickup: string | null; job: string | null; payload: string | null }).pickup, null);
      assert.equal((attemptRows[0] as { job: string | null }).job, null);
      assert.equal((attemptRows[0] as { payload: string | null }).payload, null);
    } else {
      assert.equal(hist.at(-1)?.status.state, 'not_sent');
      const retryRow = (attemptRows as { attempt: string; pickup: string | null; job: string | null }[])
        .find((row) => row.attempt === ack.attempt);
      assert.equal(retryRow?.pickup, null);
      assert.equal(retryRow?.job, null);
    }
  }
  await d.time(expiry);
  assert.equal((await d.outbox.adopt({ ...exact, adopted_at: justBefore }, 'phone1')).result, 'refused');
  assert.equal((await d.outbox.adopt(exact, 'phone1')).result, 'refused');
  assert.equal((await d.outbox.adopt(inFinal, 'phone1')).result, 'refused');
  await d.time(after);
  assert.equal((await d.outbox.adopt(late, 'phone1')).result, 'refused');
  assert.deepEqual(value(await d.outbox.adopt(timely, 'phone1')), committed);
  assert.deepEqual((await d.outbox.history(timely.intent)).map(({ status }) => status.state), ['queued', 'sending']);
  assert.deepEqual(d.radio, []);
});

test('pickup and final landing roll back when the install clock moves before the pickup window', async (t) => {
  const d = await (await smsFixture(t)).start();
  assert.equal((await send(d)).answer.result, 'accepted');
  const earliest = '2026-01-02T03:04:15.000Z';
  await d.time(earliest);
  const job = value(await d.outbox.reserve(smsExample.intent, smsExample.intent, 'phone1'));
  const ack = await d.saveOnPhone(job);
  assert.ok(ack);
  const readState = () => Promise.all([
    d.store.rows('SELECT * FROM effects_sms_outbox'), d.store.rows('SELECT * FROM effects_sms_attempts'),
    d.outbox.history(job.intent),
  ]);
  const original = await readState();
  const start = '2026-01-02T03:05:00.000Z';
  await d.time(start);
  const land = d.store.land;
  for (const phase of ['pickup', 'final'] as const) {
    let exercised = false;
    d.store.land = (writes) => {
      const pickup = writes.findIndex(({ sql }) => sql.includes('SET pickup = ?, journal = ?'));
      if (pickup < 0) return land(writes);
      exercised = true;
      const position = phase === 'pickup' ? pickup : writes.length - 1;
      const tick = { sql: 'UPDATE fixture_clock SET at = ?',
        values: [phase === 'pickup' ? '2026-01-02T03:03:59.999Z' : '2026-01-02T03:04:14.999Z'] };
      return land([...writes.slice(0, position), tick, ...writes.slice(position)]);
    };
    try {
      const outcome = await d.outbox.adopt(ack, 'phone1');
      assert.ok(exercised);
      assert.deepEqual({ result: outcome.result, state: (await d.outbox.history(job.intent)).at(-1)?.status.state },
        { result: 'changed_since', state: 'queued' }, phase);
    } finally {
      d.store.land = land;
    }
    assert.deepEqual(await d.store.rows('SELECT at FROM fixture_clock'), [{ at: start }]);
    assert.deepEqual(await readState(), original);
  }
  await d.time(earliest);
  const timely = value(await d.outbox.adopt(ack, 'phone1'));
  assert.equal(timely.adopted_at, earliest);
  await d.time(expiry);
  assert.deepEqual(value(await d.outbox.adopt(ack, 'phone1')), timely);
  assert.deepEqual(d.radio, []);
});

test('pre-adoption stop rolls back the status, history and scrub when the live cutoff wins', async (t) => {
  const d = await (await smsFixture(t)).start();
  assert.equal((await send(d)).answer.result, 'accepted');
  const reserved = value(await d.outbox.reserve(smsExample.intent, smsExample.intent, 'phone1'));
  const readIntent = () => Promise.all([
    d.store.rows('SELECT * FROM effects_sms_outbox WHERE intent = ?', reserved.intent),
    d.store.rows('SELECT * FROM effects_sms_attempts WHERE intent = ?', reserved.intent),
    d.outbox.history(reserved.intent),
  ]);
  const prior = await readIntent();
  for (const temporary of ['refused', 'unavailable'] as const) {
    await d.source(temporary);
    assert.equal((await d.outbox.reserve(reserved.intent, reserved.attempt, 'phone1')).result, temporary);
    assert.deepEqual(await readIntent(), prior);
  }

  const justBefore = '2026-01-02T03:18:59.999Z';
  await d.source('revoked', 'revocation1');
  await d.time(justBefore);
  const land = d.store.land;
  for (const boundary of ['write', 'final'] as const) {
    let exercised = false;
    d.store.land = (writes) => {
      const update = writes.findIndex(({ sql, values }) => sql.includes('UPDATE effects_sms_outbox SET status = ?, version = ?, stop = ?') &&
        values[2] !== null);
      if (update < 0) return land(writes);
      const last = writes.at(-1);
      assert.ok(last);
      const bounds = [justBefore, d.continuityEpoch(), 0, 15 * 60_000 - 1];
      assert.match(writes[update].sql, elapsedWindow);
      assert.deepEqual(writes[update].values.slice(-4), bounds);
      assert.match(last.sql, /version = \? AND status = \? AND stop = \?\s+AND EXISTS/);
      assert.match(last.sql, elapsedWindow);
      assert.deepEqual(last.values.slice(-4), bounds);
      assert.match(writes.at(-2)?.sql ?? '', /SET payload = NULL, job = NULL/);
      exercised = true;
      const index = boundary === 'write' ? update : writes.length - 1;
      const tick = { sql: 'UPDATE fixture_clock SET at = ?', values: [boundary === 'write' ? expiry : after] };
      return land([...writes.slice(0, index), tick, reachMeasuredCutoff, ...writes.slice(index)]);
    };
    try {
      assert.equal((await d.outbox.reserve(reserved.intent, reserved.attempt, 'phone1')).result, 'changed_since');
    } finally {
      d.store.land = land;
    }
    assert.ok(exercised);
    assert.deepEqual(await d.store.rows('SELECT at FROM fixture_clock'), [{ at: justBefore }]);
    assert.deepEqual(await readIntent(), prior);
  }
  await d.time(expiry);
  assert.equal(value(await d.outbox.expire(reserved.intent)).state, 'expired');
  assert.deepEqual((await d.outbox.history(reserved.intent)).map(({ status }) => status.state), ['queued', 'expired']);
  assert.deepEqual(await d.store.rows('SELECT stop FROM effects_sms_outbox'), [{ stop: null }]);
  assert.deepEqual(await d.store.rows('SELECT job, payload FROM effects_sms_attempts'), [{ job: null, payload: null }]);
  assert.deepEqual(d.radio, []);
});

test('new SMS approval cannot land before its install acceptance time', async (t) => {
  const d = await (await smsFixture(t)).start();
  const land = d.store.land;
  let attempted = false;
  d.store.land = (writes) => {
    if (!writes.some(({ sql }) => sql.includes('INSERT INTO effects_sms_outbox'))) return land(writes);
    const last = writes.at(-1);
    assert.ok(last);
    assert.match(last.sql, chronologyGuard);
    assert.deepEqual(last.values, [smsExample.intent, 0, Number.MAX_SAFE_INTEGER - 15 * 60_000, smsStartTime]);
    attempted = true;
    return land([...writes.slice(0, -1), { sql: 'UPDATE fixture_clock SET at = ?', values: ['2026-01-02T03:03:59.999Z'] }, last]);
  };
  try {
    assert.equal((await send(d)).answer.result, 'unavailable');
  } finally {
    d.store.land = land;
  }
  assert.ok(attempted);
  assert.equal((await status(d)).answer.result, 'not_found');
  assert.deepEqual(await d.store.rows('SELECT * FROM effects_sms_attempts'), []);
  assert.equal((await send(d)).answer.result, 'accepted');
});

test('reservation and the owner retry retain both original clock bounds through their final landing guard', async (t) => {
  const d = await (await smsFixture(t)).start();
  assert.equal((await send(d)).answer.result, 'accepted');
  const other = { ...smsExample, intent: 'other', request_id: 'other-approved' };
  assert.equal((await send(d, other)).answer.result, 'accepted');
  const a = value(await d.outbox.adopt(await d.saveOnPhone(value(await d.outbox.reserve(other.intent, other.intent, 'phone1'))), 'phone1'));
  const closed = value(await d.outbox.settle(a.intent, a.attempt, a.phone, { kind: 'close_unsubmitted' }));
  assert.equal(closed.state, 'not_sent');
  const justBefore = '2026-01-02T03:18:59.999Z';
  await d.time(justBefore);

  const land = d.store.land;
  for (const tick of ['2026-01-02T03:03:59.999Z', expiry]) {
    for (const path of ['reservation', 'retry'] as const) {
      const id = path === 'reservation' ? smsExample.intent : other.intent;
      const before = await d.store.rows('SELECT * FROM effects_sms_attempts WHERE intent = ?', id);
      const lower = path === 'reservation' ? justBefore : closed.closed_at;
      let exercised = false;
      d.store.land = (writes) => {
        const idx = writes.findIndex(({ sql }) => sql.includes('WITH approval_decision AS MATERIALIZED'));
        if (idx < 0) return land(writes);
        const last = writes.at(-1);
        assert.ok(last);
        if (path === 'reservation') {
          assert.match(last.sql, /NOT EXISTS \(SELECT 1 FROM fixture_clock WHERE at < \?\)/);
          assert.equal(last.values.at(-1), lower);
          assert.deepEqual(writes[idx].values.slice(0, 3), [d.continuityEpoch(), 0, 15 * 60_000]);
          exercised = true;
          return tick === expiry
            ? land([...writes.slice(0, idx), { sql: 'UPDATE fixture_clock SET at = ?', values: [tick] }, reachMeasuredCutoff, ...writes.slice(idx)])
            : land([...writes.slice(0, -1), { sql: 'UPDATE fixture_clock SET at = ?', values: [tick] }, last]);
        }
        assert.match(last.sql, /NOT EXISTS \(SELECT 1 FROM fixture_clock WHERE at < \?\)/);
        assert.equal(last.values[1], lower);
        assert.deepEqual(writes[idx].values.slice(0, 3), [d.continuityEpoch(), 0, 15 * 60_000]);
        exercised = true;
        const boundary = tick === expiry ? [reachMeasuredCutoff] : [];
        return land([...writes.slice(0, idx), { sql: 'UPDATE fixture_clock SET at = ?', values: [tick] }, ...boundary, ...writes.slice(idx)]);
      };
      try {
        if (path === 'reservation') assert.equal((await d.outbox.reserve(id, id, 'phone1')).result,
          tick === expiry ? 'refused' : 'changed_since');
        else assert.equal((await send(d, { ...other, attempt: 'retryother', retry_of: a.attempt,
          request_id: tick === expiry ? 'crossing-retry-upper' : 'crossing-retry' })).answer.result,
        tick === expiry ? 'refused' : 'unavailable');
      } finally {
        d.store.land = land;
      }
      assert.ok(exercised);
      if (path === 'reservation' && tick === expiry) {
        assert.deepEqual(await d.store.rows('SELECT cutoff_closed FROM effects_sms_outbox WHERE intent = ?', id), [{ cutoff_closed: 1 }]);
        assert.deepEqual((await d.outbox.history(id)).map(({ status }) => status.state), ['queued', 'expired']);
        assert.deepEqual(await d.store.rows('SELECT payload, job FROM effects_sms_attempts WHERE intent = ?', id), [{ payload: null, job: null }]);
      } else {
        assert.deepEqual(await d.store.rows('SELECT * FROM effects_sms_attempts WHERE intent = ?', id), before);
      }
    }
  }
  assert.deepEqual((await d.outbox.history(a.intent)).at(-1)?.status, closed);
  assert.deepEqual(await d.store.rows('SELECT cutoff_closed FROM effects_sms_outbox WHERE intent = ?', other.intent), [{ cutoff_closed: 1 }]);
  assert.deepEqual(await d.store.rows("SELECT request_id FROM operations_requests WHERE request_id = 'crossing-retry'"), []);
});

test('a PDF-only approval expires exactly once across kept text_send replays', async (t) => {
  const d = await (await smsFixture(t)).start();
  const bytes = new TextEncoder().encode('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n');
  const file = {
    name: 'only.pdf', mime: 'application/pdf', size: bytes.length,
    digest: createHash('sha256').update(bytes).digest('hex'), data: Buffer.from(bytes).toString('base64url'),
  };
  const approval = { ...smsExample, text: '', attachments: JSON.stringify([file]), intent: 'pdfonly1', request_id: 'pdf-only-request-1' };
  const first = await send(d, approval);
  assert.equal(first.answer.result, 'accepted');
  const at = '2026-01-02T03:19:00.000Z';
  await d.time(at);

  // The kept answer does not renew the approval: the first replay after expiry closes it once.
  const replay = await send(d, approval);
  assert.deepEqual(replay.answer, first.answer);
  assert.deepEqual(await d.store.rows("SELECT version, json_extract(status, '$.state') AS state, cutoff_closed FROM effects_sms_outbox WHERE intent = 'pdfonly1'"),
    [{ version: 2, state: 'expired', cutoff_closed: 1 }]);
  const history = await d.outbox.history('pdfonly1');
  assert.deepEqual(history.map(({ status }) => status.state), ['queued', 'expired']);
  assert.deepEqual(history[1]?.status.approval_closure, { reason: 'elapsed', at });

  // Another replay and a status read leave that one expiry and its history unchanged.
  assert.deepEqual((await send(d, approval)).answer, first.answer);
  const statusAnswer = (await d.door.run(smsOwner, 'text_send_status', { intent: 'pdfonly1' })).answer as { status?: { state?: string } };
  assert.equal(statusAnswer.status?.state, 'expired');
  assert.deepEqual((await d.outbox.history('pdfonly1')).map(({ status }) => status.state), ['queued', 'expired']);
});
