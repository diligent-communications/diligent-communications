import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { noticeWrite, sourcesTables } from '../../sources/src/sources.ts';
import { openStore } from '../../store/src/store.ts';
import { madeUp, newFolder, startInstall, startInstallOnDisk } from './helpers/local-install.ts';
import { post, screen } from './helpers/ways.ts';
import type { Reachable, Way } from './helpers/ways.ts';

const originHeader = { 'Diligent-Capture-Origin': 'automatic-direct' };
const requestId = () => crypto.randomUUID();
const old = '2000-01-01T00:00:00.000Z';

async function signInNew(install: Reachable & { setupCode: string }) {
  const owner = screen(install);
  assert.equal((await owner.call('password_set', { code: install.setupCode, password: madeUp('password') })).result, 'set');
  return owner;
}

async function pair(install: Reachable, owner: Way, name: string, kind = 'feeder') {
  const start = await owner.call('capture_pair_start', { name, kind });
  assert.equal(start.result, 'pair_this');
  const { answer } = await post(install, 'capture_pair_finish', { code: start.code });
  assert.deepEqual([answer.result, answer.line], ['paired', start.line]);
  assert.equal(typeof answer.device, 'string');
  const device = String(answer.device);
  const authorization = `Bearer ${String(answer.token)}`;
  return { device, line: String(answer.line), authorization };
}

function voicemail(line: string) {
  return { line, provider_id: requestId(), request_id: requestId(), happened_at: new Date().toISOString(), via: 'voicemail' };
}

function transcript({ line, provider_id }: ReturnType<typeof voicemail>) {
  return { line, provider_id, request_id: requestId(), revision: 1, part: 1, last: true, words: 'A fixture transcript', words_by: 'Fixture' };
}

async function proof(owner: Way, accepted: number, transcript_completed: number) {
  const result = await owner.call('capture_status');
  assert.equal(result.result, 'status');
  assert.deepEqual(result.automatic_direct_voicemail, { accepted, transcript_completed });
}

async function fixture(t: TestContext) {
  const install = await startInstall();
  t.after(() => install.close());
  const owner = await signInNew(install);
  const feeder = await pair(install, owner, 'Fixture feeder');
  const db = await install.database();
  return {
    install, owner, feeder, db,
    async send(operation: string, input: Record<string, unknown>, headers: Record<string, string> = originHeader) {
      return (await post(install, operation, input, { authorization: feeder.authorization, ...headers })).answer;
    },
  };
}

test('the host upgrades a retained voicemail without marking its historical intake as automatic', async (t) => {
  const install = await startInstall();
  t.after(() => install.close());
  const database = (await install.database()) as unknown as D1Database;
  // The development assembly immediately before the attribution change has
  // 35 Sources steps. No browser or operation has opened the new store yet.
  const previous = { ...sourcesTables, steps: sourcesTables.steps.slice(0, 35) };
  const store = await openStore(database, [previous]);
  const message = requestId().replaceAll('-', '');
  const provider_id = requestId();
  const happened_at = new Date().toISOString();
  const removeAfter = new Date(Date.now() + 60 * 60_000).toISOString();
  const words = 'A retained fictional voicemail before attribution was available.';
  assert.equal(await store.land([
    noticeWrite({ id: message, kind: 'call', account: 'manualcalls', provider_id, thread: null, happened_at,
      noticed_at: happened_at, hints: ['in', 'voicemail'], reachable: 'yes', outcome: null, reason: null,
      outcome_by: null, outcome_at: null, run: null }),
    { sql: 'INSERT INTO sources_calls (message, revision, remove_after) VALUES (?, 1, ?)', values: [message, removeAfter] },
    { sql: `INSERT INTO sources_words (message, "with", sender, direction, words, attachments, words_by, by, remove_after)
      VALUES (?, 'Fictional caller', '+12025550102', 'in', ?, 0, 'Fixture', 'you', ?)`,
      values: [message, words, removeAfter] },
  ]), 'landed');
  const countsBefore = await store.rows<{ step: number }>("SELECT step FROM store_upgrades WHERE part = 'sources' AND step > 35");
  assert.deepEqual(countsBefore, []);

  const owner = await signInNew(install);
  await proof(owner, 0, 0);
  const original = await owner.call('call_get', { message });
  assert.equal(original.result, 'call');
  const call = original.call as Record<string, unknown>;
  assert.deepEqual({ message: call.message, provider_id: call.provider_id, revision: call.revision, words: call.words },
    { message, provider_id, revision: 1, words });
  assert.deepEqual(await store.rows("SELECT step FROM store_upgrades WHERE part = 'sources' AND step > 35 ORDER BY step"),
    [{ step: 36 }, { step: 37 }, { step: 38 }, { step: 39 }]);
});

test('the first canonical landing determines proof without changing provider, request or exact-replay identity', async (t) => {
  const { owner, feeder, db, send } = await fixture(t);
  await proof(owner, 0, 0);
  const inline = { ...voicemail(feeder.line), words: 'Inline fixture', words_by: 'Fixture' };
  const automatic = await send('call_add', inline);
  assert.equal(automatic.result, 'added');
  await proof(owner, 1, 1);
  assert.deepEqual(await send('call_add', inline, {}), automatic);
  assert.equal((await send('call_add', { ...inline, request_id: requestId() }, {})).result, 'already_have');
  assert.equal((await send('call_add', { ...inline, words: 'Different fixture' })).result, 'request_id_reused');

  const pending = voicemail(feeder.line);
  const manual = await send('call_add', pending, {});
  assert.equal(manual.result, 'added');
  assert.deepEqual(await send('call_add', pending), manual);
  assert.equal((await send('call_add', { ...pending, request_id: requestId() })).result, 'already_have');
  assert.equal((await send('call_words_add', transcript(pending))).result, 'words_added');
  await proof(owner, 1, 1);
  const rows = await db.prepare(`SELECT m.provider_id, m.noticed_at, c.automatic_direct_accepted_at, c.automatic_direct_transcript_at
    FROM sources_messages AS m JOIN sources_calls AS c ON c.message = m.id`).all<{
      provider_id: string; noticed_at: string; automatic_direct_accepted_at: string | null; automatic_direct_transcript_at: string | null;
    }>();
  assert.equal(rows.results.length, 2);
  const autoRow = rows.results.find(({ provider_id }) => provider_id === inline.provider_id)!;
  assert.deepEqual([autoRow.automatic_direct_accepted_at, autoRow.automatic_direct_transcript_at], [autoRow.noticed_at, autoRow.noticed_at]);
  const manualRow = rows.results.find(({ provider_id }) => provider_id === pending.provider_id)!;
  assert.deepEqual([manualRow.automatic_direct_accepted_at, manualRow.automatic_direct_transcript_at], [null, null]);
});

test('a fresh unmarked first transcript lands once after marked voicemail acceptance without adding transcript proof', async (t) => {
  const { owner, feeder, db, send } = await fixture(t);
  const call = voicemail(feeder.line);
  const accepted = await send('call_add', call, originHeader);
  assert.equal(accepted.result, 'added');
  await proof(owner, 1, 0);

  const readCall = async () => (await db.prepare(`SELECT c.revision, c.automatic_direct_accepted_at AS accepted_at,
      c.automatic_direct_transcript_at AS completed_at, w.words
    FROM sources_calls AS c JOIN sources_words AS w USING(message) WHERE c.message = ?`)
    .bind(accepted.message).all<{ revision: number; accepted_at: string | null; completed_at: string | null; words: string }>()).results[0]!;
  const before = await readCall();
  assert.ok(before.accepted_at);
  assert.deepEqual([before.revision, before.completed_at, before.words], [0, null, '']);

  const first = transcript(call);
  const completed = await send('call_words_add', first, {});
  assert.deepEqual([completed.result, completed.message, completed.revision], ['words_added', accepted.message, 1]);
  assert.deepEqual(await readCall(), { ...before, revision: 1, words: first.words });
  await proof(owner, 1, 0);

  const { results: kept } = await db.prepare('SELECT answer FROM operations_requests WHERE request_id = ?')
    .bind(`device:${feeder.device}/${first.request_id}`).all<{ answer: string }>();
  assert.deepEqual(kept.map(({ answer }) => JSON.parse(answer)), [completed]);
  const { results: events } = await db.prepare('SELECT operation, result FROM activity WHERE on_what = ? ORDER BY id')
    .bind(`message:${String(accepted.message)}`).all();
  assert.deepEqual(events, [
    { operation: 'call_add', result: 'added' },
    { operation: 'call_words_add', result: 'words_added' },
  ]);
});

test('proof requires the exact single marker, the feeder’s line and Calls door, and ordinary eligibility', async (t) => {
  const { install, owner, feeder, db, send } = await fixture(t);
  const call = voicemail(feeder.line);
  assert.equal((await send('call_add', { ...call, happened_at: old })).result, 'too_old');
  assert.equal((await send('call_add', { ...call, request_id: requestId(), line: 'wrongline' })).result, 'unknown_line');
  assert.equal((await post(install, 'call_add', call, originHeader)).answer.result, 'not_signed_in');
  assert.equal((await owner.call('capture_set', { device: feeder.device, calls: false })).result, 'changed');
  assert.equal((await send('call_add', { ...call, request_id: requestId() })).result, 'door_off');
  assert.equal((await owner.call('capture_set', { device: feeder.device, calls: true })).result, 'changed');

  const agent = await owner.call('agent_create', { name: 'Fixture reader', level: 'read' });
  const agentHeaders = { ...originHeader, authorization: `Bearer ${String(agent.token)}` };
  assert.equal((await post(install, 'call_add', call, agentHeaders)).answer.result, 'not_allowed');

  for (const value of ['Automatic-Direct', 'automatic-direct, automatic-direct']) {
    assert.equal((await send('call_add', voicemail(feeder.line), { 'Diligent-Capture-Origin': value })).result, 'added');
  }
  assert.equal((await send('call_add', { ...voicemail(feeder.line), via: 'missed' })).result, 'added');
  assert.equal((await send('capture_report', { app_version: 'fixture', queue: 0, repaired: 0 })).result, 'noted');

  const phone = await pair(install, owner, 'Fixture phone', 'phone');
  const shared = requestId();
  const phoneCall = { ...voicemail(phone.line), request_id: shared };
  assert.equal((await post(install, 'call_add', phoneCall, { ...originHeader, authorization: phone.authorization })).answer.result, 'added');
  const cookie = [...owner.cookies].map(([name, value]) => `${name}=${value}`).join('; ');
  const webCall = { ...voicemail(feeder.line), request_id: shared };
  assert.equal((await post(install, 'call_add', webCall, { ...originHeader, cookie })).answer.result, 'added');
  await proof(owner, 0, 0);

  const accepted = { ...voicemail(feeder.line), request_id: shared };
  const receipt = await send('call_add', accepted);
  assert.equal(receipt.result, 'added', 'the owner, phone and feeder each have a request with the same input ID');
  assert.equal((await post(install, 'call_add', accepted, { ...originHeader, authorization: phone.authorization })).answer.result, 'request_id_reused');
  assert.equal((await post(install, 'call_add', { ...accepted, request_id: requestId() }, { ...originHeader, authorization: phone.authorization })).answer.result, 'unknown_line');
  assert.equal((await post(install, 'call_words_add', transcript(accepted), { ...originHeader, authorization: phone.authorization })).answer.result, 'unknown_call');
  await db.prepare('UPDATE sources_calls SET remove_after = ? WHERE message = ?').bind(old, receipt.message).run();
  assert.equal((await send('call_words_add', transcript(accepted))).result, 'unknown_call');
  await proof(owner, 1, 0);
  const agentStatus = (await post(install, 'capture_status', {}, agentHeaders)).answer;
  const feederStatus = await send('capture_status', {});
  const anonymousStatus = (await post(install, 'capture_status', {}, originHeader)).answer;
  assert.deepEqual([agentStatus.result, feederStatus.result, anonymousStatus.result], ['status', 'not_allowed', 'not_signed_in']);
  for (const answer of [agentStatus, feederStatus, anonymousStatus]) {
    assert.equal(Object.hasOwn(answer, 'automatic_direct_voicemail'), false);
  }
});

test('only an all-marked first completed revision adds transcript proof, with no extra audit on replay', async (t) => {
  const { owner, feeder, db, send } = await fixture(t);
  const call = voicemail(feeder.line);
  const accepted = await send('call_add', call);
  assert.equal(accepted.result, 'added');
  const first = { ...transcript(call), last: false, words: 'First ' };
  const final = { ...transcript(call), part: 2, words: 'second' };
  const staged = await send('call_words_add', first);
  assert.equal(staged.result, 'part_kept');
  await proof(owner, 1, 0);
  const completed = await send('call_words_add', final);
  assert.equal(completed.result, 'words_added');
  assert.deepEqual(await send('call_words_add', final, {}), completed);
  await proof(owner, 1, 1);
  const read = () => db.prepare(`SELECT c.automatic_direct_transcript_at AS completed, w.words
    FROM sources_calls AS c JOIN sources_words AS w USING(message) WHERE c.message = ?`)
    .bind(accepted.message).all<{ completed: string; words: string }>();
  const initial = (await read()).results[0]!;
  assert.ok(Number.isFinite(Date.parse(initial.completed)));
  assert.equal(initial.words, 'First second');
  assert.equal((await send('call_words_add', { ...transcript(call), revision: 2 })).result, 'words_replaced');
  assert.equal((await read()).results[0]?.completed, initial.completed);
  const { results: events } = await db.prepare('SELECT operation, result FROM activity WHERE on_what = ? ORDER BY id')
    .bind(`message:${String(accepted.message)}`).all();
  assert.deepEqual(events, [
    { operation: 'call_add', result: 'added' },
    { operation: 'call_words_add', result: 'part_kept' },
    { operation: 'call_words_add', result: 'words_added' },
    { operation: 'call_words_add', result: 'words_replaced' },
  ]);

  const mixed = voicemail(feeder.line);
  assert.equal((await send('call_add', mixed)).result, 'added');
  const unmarked = { ...transcript(mixed), last: false };
  const mixedStage = await send('call_words_add', unmarked, {});
  assert.equal(mixedStage.result, 'part_kept');
  assert.deepEqual(await send('call_words_add', unmarked), mixedStage);
  assert.equal((await send('call_words_add', { ...transcript(mixed), part: 2 })).result, 'words_added');
  assert.equal((await send('call_words_add', { ...transcript(mixed), revision: 2 })).result, 'words_replaced');
  await proof(owner, 2, 1);

  const priorWriter = voicemail(feeder.line);
  const priorReceipt = await send('call_add', priorWriter);
  assert.equal(priorReceipt.result, 'added');
  assert.equal((await send('call_words_add', { ...transcript(priorWriter), last: false })).result, 'part_kept');
  // The older writer changes the stage marker when it appends a part.
  await db.prepare('UPDATE sources_call_parts SET marker = ?, parts = ? WHERE message = ?')
    .bind(requestId(), JSON.stringify(['A fixture transcript', ' older writer']), priorReceipt.message).run();
  assert.equal((await send('call_words_add', { ...transcript(priorWriter), part: 3 })).result, 'words_added');
  await proof(owner, 3, 1);
});

test('a failed kept-answer write rolls back automatic acceptance and transcript evidence with source and audit', async (t) => {
  const { owner, feeder, db, send } = await fixture(t);
  const call = voicemail(feeder.line);
  const first = { ...transcript(call), last: false };
  const final = { ...transcript(call), part: 2 };
  async function refuseReceipt(operation: string, input: Record<string, unknown> & { request_id: string }) {
    const key = `device:${feeder.device}/${input.request_id}`;
    await db.prepare(`CREATE TRIGGER fixture_failed_receipt BEFORE INSERT ON operations_requests
      WHEN new.request_id = '${key}' BEGIN SELECT RAISE(ABORT, 'fixture failure'); END`).run();
    try {
      assert.equal((await send(operation, input)).result, 'unavailable');
      assert.deepEqual((await db.prepare('SELECT request_id FROM operations_requests WHERE request_id = ?').bind(key).all()).results, []);
    } finally {
      await db.prepare('DROP TRIGGER fixture_failed_receipt').run();
    }
  }
  await refuseReceipt('call_add', call);
  await proof(owner, 0, 0);
  assert.deepEqual((await db.prepare('SELECT id FROM sources_messages').all()).results, []);
  assert.deepEqual((await db.prepare('SELECT message FROM sources_words').all()).results, []);
  assert.deepEqual((await db.prepare("SELECT result FROM activity WHERE operation = 'call_add' AND result = 'added'").all()).results, []);
  const accepted = await send('call_add', call);
  assert.equal(accepted.result, 'added');
  assert.equal((await send('call_words_add', first)).result, 'part_kept');

  await refuseReceipt('call_words_add', final);
  await proof(owner, 1, 0);
  const stored = await db.prepare(`SELECT c.revision, w.words, p.parts FROM sources_calls AS c
    JOIN sources_words AS w USING(message) LEFT JOIN sources_call_parts AS p USING(message)`).all();
  assert.deepEqual(stored.results, [{ revision: 0, words: '', parts: JSON.stringify([first.words]) }]);
  assert.deepEqual((await db.prepare("SELECT result FROM activity WHERE operation = 'call_words_add' AND result = 'words_added'").all()).results, []);
  assert.equal((await send('call_words_add', final)).result, 'words_added');
  await proof(owner, 1, 1);
});

test('discarded first responses replay exactly across a real local runtime restart', async (t) => {
  const folder = newFolder('voicemail-replay');
  const setupCode = madeUp('setup-code');
  let install = await startInstallOnDisk(folder, setupCode);
  t.after(() => install.close());
  const owner = await signInNew(install);
  const feeder = await pair(install, owner, 'Fixture replay feeder');
  const headers = { ...originHeader, authorization: feeder.authorization };
  const call = voicemail(feeder.line);
  const final = transcript(call);
  async function loseAnswer(operation: string, fields: Record<string, unknown>) {
    const response = await install.fetch(`/api/${operation}`, {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(fields),
    });
    assert.equal(response.status, 200);
    await response.body?.cancel();
  }
  await loseAnswer('call_add', call);
  await proof(owner, 1, 0);
  await loseAnswer('call_words_add', final);
  await proof(owner, 1, 1);
  const originalAdd = (await post(install, 'call_add', call, headers)).answer;
  const originalWords = (await post(install, 'call_words_add', final, headers)).answer;
  assert.deepEqual([originalAdd.result, originalWords.result, originalWords.message], ['added', 'words_added', originalAdd.message]);

  await install.close();
  install = await startInstallOnDisk(folder, setupCode);
  const restartedOwner = screen(install);
  for (const [key, value] of owner.cookies) restartedOwner.cookies.set(key, value);
  assert.deepEqual((await post(install, 'call_add', call, headers)).answer, originalAdd);
  assert.deepEqual((await post(install, 'call_words_add', final, headers)).answer, originalWords);
  await proof(restartedOwner, 1, 1);
  const record = await restartedOwner.call('activity_list', { who: `device:${feeder.device}` });
  assert.ok(Array.isArray(record.entries));
  assert.deepEqual(record.entries.filter(({ operation }) => operation.startsWith('call_')).map(({ result }) => result),
    ['words_added', 'added']);
});
