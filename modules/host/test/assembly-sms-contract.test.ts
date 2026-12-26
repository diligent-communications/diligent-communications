import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SMS_PICKUP_WINDOW_MS } from '../../../contracts/sms-send.ts';
import { SMS_NOW_MS } from '../../effects/src/sms.ts';
import { REFUSAL_ACTIVITY_PER_DAY } from '../../operations/src/door.ts';
import { assemblyEntry, cookieOf, hostedSms } from './helpers/assembly-sms.ts';
import { agentConnection, commandLine, post } from './helpers/ways.ts';

test('the default-off assembly uses whoami as the sole owner proof bootstrap and rejects the retired protocol', async (t) => {
  const f = await hostedSms(t, false);
  const source = await f.seed('off-thread');
  const cookie = cookieOf(f.owner);
  for (const proof of [undefined, 'read', 'bogus']) {
    const response = await post(f.install, 'text_send_preview', source, { cookie,
      ...(proof === undefined ? {} : { 'x-diligent-view-session': proof }) });
    assert.ok(['not_allowed', 'session_changed'].includes(response.answer.result));
    assert.equal(response.response.headers.get('x-diligent-view-session'), null);
  }
  const who = await post(f.install, 'whoami', {}, { cookie });
  assert.ok(who.response.headers.has('x-diligent-view-session'));
  assert.equal(who.response.headers.get('x-diligent-hosted-sms'), null);
  assert.equal((await f.owner.call('text_send_preview', source)).result, 'unavailable');
  assert.equal((await f.phone.call('text_send_pending', { protocol: 1 })).result, 'unavailable');
  const cli = commandLine(f.install);
  assert.equal((await cli.call('sign_in', { password: f.password })).result, 'signed_in');
  assert.equal((await cli.call('text_send_preview', source)).result, 'unavailable');
  assert.equal((await cli.call('sign_out')).result, 'signed_out');
  assert.equal((await cli.call('whoami')).result, 'not_signed_in');
});

test('the D1 claim statement closes expired and backward-clock rows, and cancels before a claim', async (t) => {
  const f = await hostedSms(t);
  for (const scenario of ['expired', 'backward', 'cancelled'] as const) {
    const pair = await f.queue(await f.seed(`window-${scenario}`));
    const claim = await f.claimInput(pair);
    if (scenario === 'expired') {
      await f.db.prepare(`UPDATE effects_sms_items SET approved_ms = (${SMS_NOW_MS}) - ?, last_ms = (${SMS_NOW_MS}) - ? WHERE id = ?`)
        .bind(SMS_PICKUP_WINDOW_MS, SMS_PICKUP_WINDOW_MS, pair.intent).run();
    } else if (scenario === 'backward') {
      await f.db.prepare(`UPDATE effects_sms_items SET last_ms = (${SMS_NOW_MS}) + 60000 WHERE id = ?`).bind(pair.intent).run();
    } else {
      assert.equal((await f.owner.call('text_send_cancel', { intent: pair.intent })).result, 'cancelled');
    }
    assert.equal((await f.phone.call('text_send_claim', claim)).result, scenario === 'cancelled' ? 'cancelled' : 'expired');
    const row = (await f.db.prepare('SELECT state, payload, claimed_ms FROM effects_sms_items WHERE id = ?').bind(pair.intent).all()).results[0];
    assert.deepEqual(row, { state: scenario === 'cancelled' ? 'cancelled' : 'expired', payload: null, claimed_ms: null });
  }
  const source = await f.seed('pdf-refusal');
  assert.equal((await f.owner.call('text_draft_save', { ...source, attachments: '[]' })).result, 'invalid_input');
  assert.equal((await f.phone.call('text_send_pending', { protocol: 1 })).result, 'invalid_input');
});

test('Wrangler rolls back the guard and request-key batches, and distinguishes unrelated errors', async (t) => {
  const f = await hostedSms(t);
  const at = '2026-12-25T00:00:00.001Z';
  await f.db.prepare('CREATE TABLE sms_batch_probe (id TEXT PRIMARY KEY, plausible INTEGER NOT NULL CHECK (plausible > 0)) STRICT').run();
  const request = (id: string) => ({ sql: 'INSERT INTO operations_requests VALUES (?, ?, ?, ?)', values: [id, 'sample', '{}', at] });
  const competing = request('sms-probe-existing');
  await f.db.prepare(competing.sql).bind(...competing.values).run();
  for (const [failed, reason, retryable] of [
    [{ sql: 'INSERT INTO store_guard (held) SELECT 0 WHERE NOT EXISTS (SELECT 1 WHERE 0)', values: [] }, 'SQLITE_CONSTRAINT_CHECK', true],
    [competing, 'SQLITE_CONSTRAINT_PRIMARYKEY', true],
    [{ sql: "INSERT INTO sms_batch_probe VALUES ('unrelated', 0)", values: [] }, 'SQLITE_CONSTRAINT_CHECK', false],
    [{ sql: "INSERT INTO sms_batch_probe VALUES ('missing', NULL)", values: [] }, 'SQLITE_CONSTRAINT_NOTNULL', false],
  ] as const) {
    const body = JSON.stringify([
      { sql: "INSERT INTO sms_batch_probe VALUES ('sentinel', 1)", values: [] },
      { sql: "INSERT INTO activity (at, who, operation, result) VALUES (?, 'you', 'sms-probe', 'test')", values: [at] },
      request('sms-probe-uncommitted'),
      failed,
      { sql: "INSERT INTO sms_batch_probe VALUES ('trailing', 1)", values: [] },
    ]);
    const actual = await f.install.fetch('/__test/sms-batch', { method: 'POST', body });
    assert.equal(actual.status, 409);
    const failure = await actual.json() as { name: string; message: string; cause: string; code: string };
    assert.equal(failure.name, 'Error');
    assert.equal(failure.message, 'D1_ERROR: ' + failure.cause);
    assert.equal(failure.code, reason);
    t.diagnostic(JSON.stringify(failure));
    const classification = await f.install.fetch('/__test/sms-batch',
      { method: 'POST', body, headers: { 'x-test-store-landing': '1' } });
    assert.equal(classification.status, retryable ? 200 : 409);
    if (retryable) assert.deepEqual(await classification.json(), { landing: 'clash' });
    assert.deepEqual((await f.db.prepare('SELECT id FROM sms_batch_probe').all()).results, []);
    assert.deepEqual((await f.db.prepare("SELECT operation FROM activity WHERE operation = 'sms-probe'").all()).results, []);
    assert.deepEqual((await f.db.prepare("SELECT request_id FROM operations_requests WHERE request_id LIKE 'sms-probe-%'").all()).results,
      [{ request_id: competing.values[0] }]);
  }
});

test('the deciding write distinguishes D−1, D, and D+1 and never retries a terminal decision', async (t) => {
  const f = await hostedSms(t);
  const cutoffMs = new Date().setMilliseconds(0) + 300_000;
  for (const offset of [-1, 0, 1]) {
    const pair = await f.queue(await f.seed(`exact-cutoff-${offset}`));
    const approved = cutoffMs - SMS_PICKUP_WINDOW_MS + (offset === -1 ? 1 : (offset === 1 ? 999 : 0));
    await f.db.prepare('UPDATE effects_sms_items SET approved_ms = ?, last_ms = ? WHERE id = ?').bind(approved, approved, pair.intent).run();
    const claim = await f.claimInput(pair);
    const view = await f.owner.call('text_send_status', { intent: pair.intent });
    assert.equal(view.accepted_at, new Date(approved).toISOString());
    assert.equal(view.expires_at, new Date(approved + SMS_PICKUP_WINDOW_MS).toISOString());
    const deadline = approved + SMS_PICKUP_WINDOW_MS;
    const headers = { authorization: `Bearer ${f.token}`, 'x-test-sms-d1-time': String(deadline + offset),
      ...(offset === -1 ? { 'x-test-sms-guard-clash': '1' } : {}) };
    const measured = await post(f.install, 'text_send_claim', { ...claim, request_id: `cutoff-${offset}` }, headers);
    assert.equal(measured.answer.result, offset === -1 ? 'claimed' : 'expired');
    assert.equal(Number(measured.response.headers.get('x-test-d1-decisions')), offset === -1 ? 2 : 1);
    const queries = Number(measured.response.headers.get('x-test-d1-queries'));
    assert.ok(queries > 0 && queries <= 50, `claim cost ${queries}`);
    t.diagnostic(`D${offset < 0 ? '' : '+'}${offset}: ${measured.answer.result}, ${queries} D1 calls`);
    const row = (await f.db.prepare('SELECT claimed_ms, state, payload FROM effects_sms_items WHERE id = ?').bind(pair.intent).all()).results[0];
    assert.deepEqual(row, { claimed_ms: offset === -1 ? deadline - 1 : null,
      state: offset === -1 ? 'claimed' : 'expired', payload: null });
    if (offset >= 0) {
      const reversal = await post(f.install, 'text_send_claim', { ...claim, request_id: `reverse-${offset}` },
        { ...headers, 'x-test-sms-d1-time': String(deadline - 1) });
      assert.equal(reversal.answer.result, 'expired');
      assert.equal(reversal.response.headers.get('x-test-d1-decisions'), '1');
    }
  }
});

test('a prechecked claim held until after cutoff expires and stays closed after restart and clock reversal', async (t) => {
  const f = await hostedSms(t);
  const pair = await f.queue(await f.seed('delayed-decision'));
  const deadline = Date.now() + 10_000;
  const approved = deadline - SMS_PICKUP_WINDOW_MS;
  await f.db.prepare('UPDATE effects_sms_items SET approved_ms = ?, last_ms = ? WHERE id = ?').bind(approved, approved, pair.intent).run();
  const exact = await f.claimInput(pair);
  const authorization = `Bearer ${f.token}`;
  const measured = await post(f.install, 'text_send_claim', { ...exact, request_id: 'delayed-decision' },
    { authorization, 'x-test-sms-hold-until': String(deadline + 100) });
  const prechecked = Number(measured.response.headers.get('x-test-d1-reached-decision'));
  assert.ok(prechecked > 0 && prechecked < deadline, 'the production claim reached its D1 batch before cutoff');
  assert.equal(measured.answer.result, 'expired');
  assert.equal(measured.response.headers.get('x-test-d1-decisions'), '1');
  await f.install.changeWorker(assemblyEntry);
  const reversed = await post(f.install, 'text_send_claim', { ...exact, request_id: 'after-restart' },
    { authorization, 'x-test-sms-d1-time': String(deadline - 1) });
  assert.equal(reversed.answer.result, 'expired');
  assert.equal(reversed.response.headers.get('x-test-d1-decisions'), '1');
  const reopened = await f.install.database();
  const row = (await reopened.prepare('SELECT state, payload, claimed_ms FROM effects_sms_items WHERE id = ?').bind(pair.intent).all()).results[0];
  assert.deepEqual(row, { state: 'expired', payload: null, claimed_ms: null });
  t.diagnostic(`Claim reached D1 ${deadline - prechecked} ms before cutoff and expired in one decision after cutoff`);
});

test('a stale owner approval preserves work approved against the new pairing', async (t) => {
  const f = await hostedSms(t);
  const b = await f.second();
  const source = await f.seed('same-origin-repair');
  const old = await f.draft(source);
  // Use a synthetic blocker on the old choice so A has no guards from source
  // recheck. The pairing observation is still made before its deciding batch.
  const device = (await f.db.prepare("SELECT id FROM access_devices WHERE kind = 'phone'").all<{ id: string }>()).results[0]!.id;
  await f.db.prepare('UPDATE sources_lines SET label = ? WHERE id = ?').bind('Relabelled sample line', f.line).run();
  const cookie = cookieOf(f.owner);
  const view = (await post(f.install, 'whoami', {}, { cookie })).response.headers.get('x-diligent-view-session')!;
  const pause = (step: string) => f.install.fetch(`/__test/approval-pause?step=${step}`);
  await pause('arm');
  const pending = post(f.install, 'text_send', { ...old, confirm: true, request_id: 'old-owner-approval' },
    { cookie, 'x-diligent-view-session': view, 'x-test-pause-approval': '1' });
  let queued: Awaited<ReturnType<typeof f.queue>>;
  try {
    assert.equal((await pause('reached')).status, 204);
    const { code } = await b.call('capture_pair_start', { device });
    assert.equal((await post(f.install, 'capture_pair_finish', { code })).answer.result, 'paired');
    queued = await f.queue(source, b);
  } finally {
    await pause('release');
  }
  assert.equal((await pending).answer.result, 'changed_since');
  const row = (await f.db.prepare('SELECT state, payload IS NOT NULL AS has_words FROM effects_sms_items WHERE id = ?')
    .bind(queued.intent).all()).results[0];
  assert.deepEqual(row, { state: 'queued', has_words: 1 });
});

test('proposal and device reads close and scrub at their observed cutoff', async (t) => {
  const f = await hostedSms(t);
  const api = await f.owner.call('agent_create', { name: 'Fictional preparer', level: 'prepare' });
  const agent = await agentConnection(f.install, String(api.token));
  t.after(() => agent.close());
  const source = await f.seed('cutoff-proposal');
  const deadline = Date.now() + 300_000;
  const previous = deadline - SMS_PICKUP_WINDOW_MS;
  const cookie = cookieOf(f.owner);
  const view = (await post(f.install, 'whoami', {}, { cookie })).response.headers.get('x-diligent-view-session')!;
  const atCutoff = { 'x-test-read-cutoff': String(deadline) };
  for (const operation of ['text_action_get', 'text_action_list']) {
    await t.test(operation, async () => {
      const proposal = await agent.call('text_action_prepare', { ...source, text: 'Synthetic proposal words.' });
      assert.equal(proposal.result, 'prepared');
      await f.db.prepare('UPDATE effects_sms_items SET created_ms = ?, last_ms = ? WHERE id = ?')
        .bind(previous, previous, String(proposal.action)).run();
      const { answer } = await post(f.install, operation, operation.endsWith('_get') ? { action: proposal.action } : {},
        { cookie, 'x-diligent-view-session': view, ...atCutoff });
      if (operation.endsWith('_get')) assert.equal(answer.result, 'unknown_action');
      else assert.deepEqual(answer.actions, []);
      assert.deepEqual((await f.db.prepare('SELECT state, payload FROM effects_sms_items WHERE id = ?')
        .bind(String(proposal.action)).all()).results[0], { state: 'expired', payload: null });
    });
  }
  for (const operation of ['text_send_pending', 'text_send_read']) {
    await t.test(operation, async () => {
      const pair = await f.queue(await f.seed(operation));
      await f.db.prepare('UPDATE effects_sms_items SET approved_ms = ?, last_ms = ? WHERE id = ?')
        .bind(previous, previous, pair.intent).run();
      const { answer } = await post(f.install, operation, operation.endsWith('_read') ? pair : { protocol: 2 },
        { authorization: `Bearer ${f.token}`, ...atCutoff });
      if (operation.endsWith('_read')) assert.equal(answer.result, 'not_found');
      else assert.deepEqual(answer.jobs, []);
      assert.deepEqual((await f.db.prepare('SELECT state, payload FROM effects_sms_items WHERE id = ?')
        .bind(pair.intent).all()).results[0], { state: 'expired', payload: null });
    });
  }
});

test('the ordinary Worker schedule scrubs expired proposals and idle-session texts with SMS off', async (t) => {
  const f = await hostedSms(t);
  const api = await f.owner.call('agent_create', { name: 'Fictional preparer', level: 'prepare' });
  const agent = await agentConnection(f.install, String(api.token));
  t.after(() => agent.close());
  const proposal = await agent.call('text_action_prepare', { ...await f.seed('idle-proposal'), text: 'Synthetic expired words.' });
  assert.equal(proposal.result, 'prepared');
  await f.db.prepare(`UPDATE effects_sms_items SET created_ms = (${SMS_NOW_MS}) - ?, last_ms = (${SMS_NOW_MS}) - ? WHERE id = ?`)
    .bind(SMS_PICKUP_WINDOW_MS, SMS_PICKUP_WINDOW_MS, String(proposal.action)).run();
  const pair = await f.queue(await f.seed('idle-queue'));
  await f.db.prepare(`UPDATE effects_sms_items SET approved_ms = (${SMS_NOW_MS}) - ?, last_ms = (${SMS_NOW_MS}) - ? WHERE id = ?`)
    .bind(SMS_PICKUP_WINDOW_MS, SMS_PICKUP_WINDOW_MS, pair.intent).run();
  const idleDraft = await f.draft(await f.seed('idle-draft'));
  const idleQueue = await f.queue(await f.seed('idle-session-queue'));
  const claimed = await f.queue(await f.seed('idle-session-claimed'));
  assert.equal((await f.phone.call('text_send_claim', await f.claimInput(claimed))).result, 'claimed');
  const fresh = await f.second();
  const freshDraft = await f.draft(await f.seed('fresh-draft'), fresh);
  const liveProposal = await agent.call('text_action_prepare', { ...await f.seed('unbound-proposal'), text: 'Synthetic unbound words.' });
  assert.equal(liveProposal.result, 'prepared');
  await f.db.prepare("UPDATE access_sessions SET used_at = '2000-01-01T00:00:00.000Z' WHERE id = (SELECT session_id FROM effects_sms_items WHERE id = ?)")
    .bind(String(idleDraft.id)).run();
  assert.equal((await f.owner.call('whoami')).result, 'not_signed_in');
  await f.install.changeVars({ HOSTED_SMS: 'off' });
  await f.install.scheduled(new Date());
  const db = await f.install.database();
  for (const [id, state, hasPayload] of [
    [proposal.action, 'expired', 0], [pair.intent, 'expired', 0], [idleDraft.id, 'cancelled', 0],
    [idleQueue.intent, 'revoked', 0], [freshDraft.id, 'draft', 1], [liveProposal.action, 'proposed', 1],
    [claimed.intent, 'claimed', 0],
  ]) {
    const rows = await db.prepare('SELECT state, payload IS NOT NULL AS hasPayload FROM effects_sms_items WHERE id = ?')
      .bind(String(id)).all();
    assert.deepEqual(rows.results, [{ state, hasPayload }], `scheduled handling of ${state}`);
  }
  const retained = await db.prepare('SELECT s.used_at FROM access_sessions s JOIN effects_sms_items i ON i.session_id = s.id WHERE i.id = ?')
    .bind(String(idleDraft.id)).all();
  assert.deepEqual(retained.results, [{ used_at: '2000-01-01T00:00:00.000Z' }]);
  assert.deepEqual((await db.prepare('SELECT session_id FROM effects_sms_items WHERE id = ?').bind(String(liveProposal.action)).all()).results,
    [{ session_id: null }]);
});

test('a SQL-derived claim refusal uses the daily budget without bounding a genuine grant', async (t) => {
  const f = await hostedSms(t);
  const pair = await f.queue(await f.seed('refusal-bound'));
  const claim = await f.claimInput(pair);
  const device = (await f.db.prepare('SELECT phone FROM effects_sms_items WHERE id = ?')
    .bind(pair.intent).all<{ phone: string }>()).results[0]!.phone;
  const actor = `device:${device}`;
  const atBound = `SELECT recorded FROM operations_refusal_day WHERE actor = ? AND day = strftime('%Y-%m-%d', 'now')`;
  await f.db.prepare(`INSERT INTO operations_refusal_day (actor, day, recorded, seen)
    VALUES (?, strftime('%Y-%m-%d', 'now'), ?, 60) ON CONFLICT (actor, day) DO UPDATE SET recorded = excluded.recorded, seen = excluded.seen`)
    .bind(actor, REFUSAL_ACTIVITY_PER_DAY - 1).run();
  const request_id = 'claim-daily-limit';
  const wrong = { ...claim, digest: 'a'.repeat(64), request_id };
  assert.equal((await f.phone.call('text_send_claim', { ...wrong, request_id: 'claim-before-daily-limit' })).result, 'refused');
  assert.deepEqual((await f.db.prepare(atBound).bind(actor).all()).results[0], { recorded: REFUSAL_ACTIVITY_PER_DAY });
  const refused = await f.phone.call('text_send_claim', wrong);
  assert.deepEqual([refused.result, refused.answer_kept], ['refused', false]);
  assert.equal((await f.phone.call('text_send_claim', wrong)).answer_kept, false);
  assert.deepEqual((await f.db.prepare(atBound).bind(actor).all()).results[0], { recorded: REFUSAL_ACTIVITY_PER_DAY + 1 });
  assert.equal((await f.phone.call('text_send_claim', { ...claim, request_id })).result, 'claimed');
  const activity = await f.db.prepare("SELECT operation, result FROM activity WHERE who = ? AND operation IN ('text_send_claim', 'refusal_limit') ORDER BY rowid")
    .bind(actor).all();
  assert.deepEqual(activity.results, [
    { operation: 'text_send_claim', result: 'refused' },
    { operation: 'refusal_limit', result: 'reached' },
    { operation: 'text_send_claim', result: 'claimed' },
  ]);
});

test('the proposal cap budgets its refusals, leaves live rows alone, and admits another proposal when a slot opens', async (t) => {
  const f = await hostedSms(t);
  const api = await f.owner.call('agent_create', { name: 'Fictional cap preparer', level: 'prepare' });
  const headers = { authorization: `Bearer ${api.token}` };
  const source = await f.seed('proposal-budget');
  const prepare = (request_id: string) => post(f.install, 'text_action_prepare',
    { ...source, text: 'Synthetic capped proposal.', request_id }, headers);
  const first = await prepare('proposal-cap-fill-0');
  assert.equal(first.answer.result, 'prepared');
  for (let index = 1; index < 20; index += 1) {
    assert.equal((await prepare(`proposal-cap-fill-${index}`)).answer.result, 'prepared');
  }
  const actor = (await f.db.prepare("SELECT 'agent:' || maker_id AS actor FROM effects_sms_items WHERE id = ?")
    .bind(String(first.answer.action)).all<{ actor: string }>()).results[0]!.actor;
  const day = "day = strftime('%Y-%m-%d', 'now')";
  await f.db.prepare(`INSERT INTO operations_refusal_day (actor, day, recorded, seen)
    VALUES (?, strftime('%Y-%m-%d', 'now'), ?, 60) ON CONFLICT (actor, day) DO UPDATE SET recorded = excluded.recorded`)
    .bind(actor, REFUSAL_ACTIVITY_PER_DAY - 1).run();
  const proposals = async () => (await f.db.prepare("SELECT id, last_ms FROM effects_sms_items WHERE state = 'proposed' ORDER BY id").all()).results;
  const original = await proposals();
  const below = await prepare('proposal-cap-below');
  const threshold = await prepare('proposal-cap-threshold');
  const exhausted = await prepare('proposal-cap-past');
  const replay = await prepare('proposal-cap-past');
  assert.deepEqual([below.answer.result, threshold.answer.result, exhausted.answer.result], ['too_many', 'too_many', 'too_many']);
  assert.deepEqual([below.answer.answer_kept, threshold.answer.answer_kept, exhausted.answer.answer_kept, replay.answer.answer_kept],
    [undefined, false, false, false]);
  assert.deepEqual(await proposals(), original);
  assert.equal(exhausted.response.headers.get('x-test-d1-changes'), '0');
  assert.equal(replay.response.headers.get('x-test-d1-changes'), '0');
  assert.equal(exhausted.response.headers.get('x-test-d1-write-statements'), '0');
  assert.equal(replay.response.headers.get('x-test-d1-write-statements'), '0');
  assert.deepEqual((await f.db.prepare(`SELECT recorded FROM operations_refusal_day WHERE actor = ? AND ${day}`)
    .bind(actor).all()).results, [{ recorded: REFUSAL_ACTIVITY_PER_DAY + 1 }]);
  assert.deepEqual((await f.db.prepare(`SELECT operation, result FROM activity WHERE who = ?
    AND result IN ('too_many', 'reached') ORDER BY rowid`).bind(actor).all()).results, [
    { operation: 'text_action_prepare', result: 'too_many' },
    { operation: 'refusal_limit', result: 'reached' },
  ]);
  await f.db.prepare(`UPDATE effects_sms_items SET created_ms = (${SMS_NOW_MS}) - ?, last_ms = (${SMS_NOW_MS}) - ? WHERE id = ?`)
    .bind(SMS_PICKUP_WINDOW_MS, SMS_PICKUP_WINDOW_MS, String(first.answer.action)).run();
  assert.equal((await prepare('proposal-cap-past')).answer.result, 'prepared');
  assert.equal((await proposals()).length, 20);
  assert.deepEqual((await f.db.prepare('SELECT state, payload FROM effects_sms_items WHERE id = ?')
    .bind(String(first.answer.action)).all()).results, [{ state: 'expired', payload: null }]);
});

test('SMS admission and changed-input reuse fail closed on unrelated refusal constraints', async (t) => {
  const f = await hostedSms(t);
  const pair = await f.queue(await f.seed('admission-constraints'));
  const claim = { ...await f.claimInput(pair), request_id: 'fictional-kept-claim' };
  const phone = { authorization: `Bearer ${f.token}` };
  assert.equal((await post(f.install, 'text_send_claim', claim, phone)).answer.result, 'claimed');
  const cookie = cookieOf(f.owner);
  const view = (await post(f.install, 'whoami', {}, { cookie })).response.headers.get('x-diligent-view-session')!;
  await f.db.prepare('CREATE TABLE sms_refusal_probe (value INTEGER NOT NULL CHECK (value > 0)) STRICT').run();
  for (const [label, operation, input, headers, fault] of [
    ['token malformed input', 'text_send_claim', {}, phone, 'not-null'],
    ['owner malformed input', 'text_draft_save', {}, { cookie, 'x-diligent-view-session': view }, 'activity-check'],
    ['token disallowed', 'text_draft_save', {}, phone, 'not-null'],
    ['changed-input reuse', 'text_send_claim', { ...claim, part_count: 2 }, phone, 'derived-check'],
  ] as const) {
    await t.test(label, async () => {
      const snapshot = async () => (await f.db.prepare(`SELECT
        (SELECT count(*) FROM activity) AS lines, (SELECT count(*) FROM operations_requests) AS kept,
        (SELECT count(*) FROM operations_refusal_day) AS budgets`).all()).results;
      const before = await snapshot();
      const { status, answer, response } = await post(f.install, operation, input, { ...headers, 'x-test-refusal-fault': fault });
      assert.deepEqual({ status, faults: response.headers.get('x-test-d1-refusal-faults'), answer },
        { status: 503, faults: '1', answer: { result: 'unavailable', description: 'The install could not finish this now.' } });
      assert.deepEqual(await snapshot(), before);
    });
  }
});

test('unrelated constraints in SMS refusal landings fail once and roll back completely', async (t) => {
  const f = await hostedSms(t);
  const pair = await f.queue(await f.seed('refusal-constraints'));
  const claim = await f.claimInput(pair);
  const actor = (await f.db.prepare("SELECT 'device:' || phone AS actor FROM effects_sms_items WHERE id = ?")
    .bind(pair.intent).all<{ actor: string }>()).results[0]!.actor;
  await f.db.prepare('CREATE TABLE sms_refusal_probe (value INTEGER NOT NULL CHECK (value > 0)) STRICT').run();
  for (const kind of ['derived-check', 'ordinary-not-null', 'checks-only']) {
    await t.test(kind, async () => {
      const recorded = kind === 'checks-only' ? REFUSAL_ACTIVITY_PER_DAY + 1 : REFUSAL_ACTIVITY_PER_DAY - 1;
      const today = "day = strftime('%Y-%m-%d', 'now')";
      await f.db.prepare(`INSERT INTO operations_refusal_day (actor, day, recorded, seen)
        VALUES (?, strftime('%Y-%m-%d', 'now'), ?, 60) ON CONFLICT (actor, day) DO UPDATE SET recorded = excluded.recorded, seen = 60`)
        .bind(actor, recorded).run();
      const { n: keptBefore } = (await f.db.prepare('SELECT count(*) AS n FROM operations_requests').all<{ n: number }>()).results[0]!;
      const { n: linesBefore } = (await f.db.prepare('SELECT count(*) AS n FROM activity').all<{ n: number }>()).results[0]!;
      const response = await f.install.fetch('/api/text_send_claim', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${f.token}`,
          'x-test-refusal-fault': kind === 'ordinary-not-null' ? 'not-null' : kind },
        body: JSON.stringify({ ...claim, digest: 'a'.repeat(64), request_id: kind,
          ...(kind === 'ordinary-not-null' ? { attempt: 'fictional-different-attempt' } : {}) }),
      });
      const diagnostic = { status: response.status, faults: response.headers.get('x-test-d1-refusal-faults'),
        changes: response.headers.get('x-test-d1-changes'), body: await response.json() };
      assert.deepEqual(diagnostic, { status: 503, faults: '1', changes: '0',
        body: { result: 'unavailable', description: 'The install could not finish this now.' } });
      assert.deepEqual((await f.db.prepare('SELECT count(*) AS n FROM operations_requests').all()).results, [{ n: keptBefore }]);
      assert.deepEqual((await f.db.prepare('SELECT count(*) AS n FROM activity').all()).results, [{ n: linesBefore }]);
      assert.deepEqual((await f.db.prepare(`SELECT recorded, seen FROM operations_refusal_day WHERE actor = ? AND ${today}`)
        .bind(actor).all()).results, [{ recorded, seen: 60 }]);
      assert.deepEqual((await f.db.prepare('SELECT state, claimed_ms FROM effects_sms_items WHERE id = ?').bind(pair.intent).all()).results,
        [{ state: 'queued', claimed_ms: null }]);
    });
  }
});

test('owner status, attempt and origin return the row from the decision that observes the cutoff', async (t) => {
  const f = await hostedSms(t);
  const cookie = cookieOf(await f.second());
  const view = (await post(f.install, 'whoami', {}, { cookie })).response.headers.get('x-diligent-view-session')!;
  const proof = { cookie, 'x-diligent-view-session': view };
  const cutoff = Date.now() + 300_000;
  const approved = cutoff - SMS_PICKUP_WINDOW_MS;
  for (const operation of ['text_send_status', 'text_send_attempt_status', 'text_send_origin']) {
    await t.test(operation, async () => {
      const source = await f.seed(operation);
      const pair = await f.queue(source);
      const input = { intent: pair.intent, ...(operation === 'text_send_attempt_status' ? { attempt: pair.attempt } : {}) };
      await f.db.prepare('UPDATE effects_sms_items SET approved_ms = ?, last_ms = ? WHERE id = ?')
        .bind(approved, approved, pair.intent).run();
      const before = await post(f.install, operation, input, { ...proof, 'x-test-read-cutoff': String(cutoff - 1) });
      assert.equal(before.answer.result, 'found');
      if (operation !== 'text_send_origin') assert.equal(before.answer.state, 'queued');
      const { answer, response } = await post(f.install, operation, input, { ...proof, 'x-test-read-cutoff': String(cutoff) });
      assert.equal(answer.result, 'found');
      assert.equal(answer.intent, pair.intent);
      assert.equal(answer.attempt, pair.attempt);
      assert.equal(answer.expires_at, new Date(cutoff).toISOString());
      if (operation === 'text_send_origin') {
        assert.deepEqual(answer.origin, { kind: source.origin, thread: source.thread });
        assert.equal(answer.source_line, source.source_line);
      } else assert.equal(answer.state, 'expired');
      assert.deepEqual((await f.db.prepare('SELECT state, payload, last_ms FROM effects_sms_items WHERE id = ?')
        .bind(pair.intent).all()).results, [{ state: 'expired', payload: null, last_ms: cutoff }]);
      assert.equal(response.headers.get('x-test-d1-late-reads'), '0');
      const closed = await post(f.install, operation, input, { ...proof, 'x-test-read-cutoff': String(cutoff - 1) });
      assert.deepEqual(closed.answer, answer);
      assert.deepEqual((await f.db.prepare('SELECT last_ms FROM effects_sms_items WHERE id = ?').bind(pair.intent).all()).results,
        [{ last_ms: cutoff }]);
      if (operation === 'text_send_attempt_status') {
        assert.equal((await post(f.install, operation, { ...input, attempt: 'fictional-different-attempt' }, proof)).answer.result, 'not_found');
      }
    });
  }
});
