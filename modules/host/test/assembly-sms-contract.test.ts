import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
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
    const source = await f.seed(`window-${scenario}`);
    const pair = await f.queue(source);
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
    assert.notEqual((await f.queue(source)).intent, pair.intent);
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

test('fix01: a stale owner approval preserves work approved against the new pairing', async (t) => {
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
  assert.equal((await pending).answer.result, 'unresolved');
  const row = (await f.db.prepare('SELECT state, payload IS NOT NULL AS has_words FROM effects_sms_items WHERE id = ?')
    .bind(queued.intent).all()).results[0];
  assert.deepEqual(row, { state: 'queued', has_words: 1 });
});

test('fix02: a lost terminal refusal survives cancellation of the competing queue', async (t) => {
  const f = await hostedSms(t);
  const other = await f.second();
  const source = await f.seed('lost-refusal');
  const draft = await f.draft(source);
  const key = (await f.owner.call('text_send_preview', source)).key;
  const blocker = await f.queue(source, other);
  const request_id = 'lost-refusal';
  const input = { ...draft, confirm: true, request_id };
  assert.equal((await f.owner.call('text_send', input)).result, 'unresolved');
  assert.equal((await other.call('text_send_cancel', { intent: blocker.intent })).result, 'cancelled');
  assert.equal((await f.owner.call('text_send_status', { intent: draft.id })).result, 'not_found');
  assert.equal((await f.owner.call('text_draft_get', { key })).blocker, undefined);

  const recovery = { approval: 'text_send', approval_id: request_id, intent: draft.id, key,
    version: draft.version, digest: draft.digest };
  assert.equal((await f.owner.call('text_send_resolve', { ...recovery, key: 'wrong-original' })).result, 'not_found');
  assert.equal((await other.call('text_send_resolve', recovery)).result, 'not_found');
  assert.equal((await f.owner.call('text_send_resolve', { ...recovery, digest: 'different-review' })).result, 'not_found');
  const checked = await f.owner.call('text_send_resolve', recovery);
  assert.equal(checked.result, 'resolved');
  assert.equal(checked.outcome, 'unresolved');
  assert.equal(checked.intent, draft.id);
  assert.equal((await f.owner.call('text_send', input)).result, 'unresolved');
  assert.equal((await f.owner.call('text_send_status', { intent: draft.id })).result, 'not_found');
  const changed = { ...input, version: Number(draft.version) + 1, request_id: 'changed-review' };
  assert.equal((await f.owner.call('text_send', changed)).result, 'changed_since');
  const changedCheck = await f.owner.call('text_send_resolve',
    { ...recovery, version: changed.version, approval_id: changed.request_id });
  assert.equal(changedCheck.outcome, 'changed_since');
  const fresh = await f.owner.call('text_send', { ...input, request_id: 'fresh-refusal-decision' });
  assert.equal(fresh.result, 'accepted');
});

for (const operation of ['text_send', 'text_action_decide']) {
  test(`fix02: a dropped ${operation} is retired within its view and cannot queue on delivery`, async (t) => {
    const f = await hostedSms(t);
    const source = await f.seed(`dropped-${operation}`);
    const key = (await f.owner.call('text_send_preview', source)).key;
    let exact = await f.draft(source);
    const proposal = operation === 'text_action_decide';
    if (proposal) {
      const api = await f.owner.call('agent_create', { name: 'Sample preparer', level: 'prepare' });
      const agent = await agentConnection(f.install, String(api.token));
      t.after(() => agent.close());
      const prepared = await agent.call('text_action_prepare', { ...source, text: 'Proposed sample.' });
      const read = await f.owner.call('text_action_get', { action: prepared.action });
      const action = read.action as { id: string; version: number; digest: string };
      exact = action;
    }
    const { id, version, digest } = exact;
    const request_id = 'dropped-approval';
    const input = { ...(proposal ? { action: id, decision: 'approve' } : { id, confirm: true }), version, digest, request_id };
    const recovery = { approval: operation, approval_id: request_id, intent: id, key, version, digest };
    const cookie = cookieOf(f.owner);
    const view = (await post(f.install, 'whoami', {}, { cookie })).response.headers.get('x-diligent-view-session')!;
    assert.equal((await post(f.install, 'text_send_resolve', recovery, { cookie })).answer.result, 'not_allowed');
    assert.equal((await post(f.install, 'text_send_resolve', recovery,
      { cookie, 'x-diligent-view-session': view + '-stale' })).answer.result, 'session_changed');
    assert.equal((await f.owner.call('text_send_status', { intent: id })).result, 'not_found');
    const retired = await f.owner.call('text_send_resolve', recovery);
    assert.equal(retired.result, 'retired');
    assert.equal(retired.intent, id);
    assert.deepEqual(await f.owner.call('text_send_resolve', recovery), retired);
    assert.deepEqual((await f.db.prepare('SELECT fingerprint, answer FROM operations_requests WHERE request_id LIKE ?')
      .bind('%/' + request_id).all<{ fingerprint: string; answer: string }>()).results.map(({ fingerprint, answer }) => ({
        reserved: fingerprint.startsWith('retired:'), result: JSON.parse(answer).result,
      })), [{ reserved: true, result: 'request_id_reused' }]);
    assert.equal((await f.owner.call(operation, input)).result, 'request_id_reused');
    assert.equal((await f.owner.call('text_send_status', { intent: id })).result, 'not_found');
    const fresh = await f.owner.call(operation, { ...input, request_id: 'fresh-owner-decision' });
    assert.equal(fresh.result, proposal ? 'approved' : 'accepted');
    assert.equal((await f.owner.call(operation, input)).result, 'request_id_reused');
    assert.equal((await f.owner.call('text_send_status', { intent: id })).attempt, fresh.attempt);
  });
}

for (const approvalFirst of [true, false]) {
  test(`fix02: after both advisory reads miss, ${approvalFirst ? 'approval' : 'retirement'} wins the deciding D1 race`, async (t) => {
    const f = await hostedSms(t);
    const source = await f.seed(`approval-race-${approvalFirst}`);
    const draft = await f.draft(source);
    const key = (await f.owner.call('text_send_preview', source)).key;
    const cookie = cookieOf(f.owner);
    const view = (await post(f.install, 'whoami', {}, { cookie })).response.headers.get('x-diligent-view-session')!;
    const pause = (step: string) => f.install.fetch(`/__test/approval-pause?step=${step}`);
    await pause('arm');
    const request_id = 'paused-approval';
    const pending = post(f.install, 'text_send', { ...draft, confirm: true, request_id },
      { cookie, 'x-diligent-view-session': view, 'x-test-pause-approval': '1' });
    const recovery = { approval: 'text_send', approval_id: request_id, intent: draft.id, key,
      version: draft.version, digest: draft.digest };
    let checked;
    try {
      assert.equal((await pause('reached')).status, 204);
      assert.equal((await f.owner.call('text_send_status', { intent: draft.id })).result, 'not_found');
      assert.equal((await f.owner.call('text_draft_get', { key })).blocker, undefined);
      if (approvalFirst) {
        await pause('release');
        assert.equal((await pending).answer.result, 'accepted');
      }
      checked = await f.owner.call('text_send_resolve', recovery);
    } finally {
      await pause('release');
    }
    const approved = (await pending).answer;
    const status = await f.owner.call('text_send_status', { intent: draft.id });
    if (approvalFirst) {
      assert.equal(checked.result, 'resolved');
      assert.equal(checked.outcome, 'accepted');
      assert.equal(checked.attempt, approved.attempt);
      assert.deepEqual({ state: status.state, can_cancel: status.can_cancel, attempt: status.attempt },
        { state: 'queued', can_cancel: true, attempt: approved.attempt });
    } else {
      assert.equal(checked.result, 'retired');
      assert.equal(approved.result, 'request_id_reused');
      assert.equal(status.result, 'not_found');
      assert.deepEqual((await f.db.prepare('SELECT attempt FROM effects_sms_items WHERE id = ?')
        .bind(draft.id).all()).results, [{ attempt: null }]);
    }
  });
}

test('fix01: an exact draft refused at T1 cannot queue after a rewind past T1', async (t) => {
  const f = await hostedSms(t);
  const other = await f.second();
  const source = await f.seed('refused-draft-rewind');
  const a = await f.queue(source);
  const b = await f.draft(source, other);
  const read = async () => (await f.db.prepare('SELECT state, attempt, payload, last_ms FROM effects_sms_items WHERE id = ?')
    .bind(String(b.id)).all<{ state: string; attempt: string | null; payload: string; last_ms: number }>()).results[0]!;
  const initial = await read();
  const t1 = initial.last_ms + 1_000;
  const t2 = initial.last_ms + 500;
  const cookie = cookieOf(other);
  const view = (await post(f.install, 'whoami', {}, { cookie })).response.headers.get('x-diligent-view-session')!;
  // The probe gives non-returning writes one millisecond before its read cutoff.
  const approveAt = (at: number, request_id: string) => post(f.install, 'text_send', { ...b, confirm: true, request_id },
    { cookie, 'x-diligent-view-session': view, 'x-test-read-cutoff': String(at + 1) });
  assert.equal((await approveAt(t1, 'refused-draft-t1')).answer.result, 'unresolved');
  const refused = await read();
  assert.equal(refused.payload, initial.payload);
  const ownerCookie = cookieOf(f.owner);
  const ownerView = (await post(f.install, 'whoami', {}, { cookie: ownerCookie })).response.headers.get('x-diligent-view-session')!;
  const cancelled = await post(f.install, 'text_send_cancel', { intent: a.intent, request_id: 'cancel-at-t1' },
    { cookie: ownerCookie, 'x-diligent-view-session': ownerView, 'x-test-sms-d1-time': String(t1) });
  assert.equal(cancelled.answer.result, 'cancelled');
  const rewind = await approveAt(t2, 'refused-draft-t2-fresh');
  assert.deepEqual({ refusal: refused, result: rewind.answer.result, final: await read() }, {
    refusal: { ...initial, last_ms: t1 }, result: 'changed_since', final: { ...initial, last_ms: t1 },
  });
});

test('fix01: a live conversation queue takes precedence over a stale Brief link in both approval paths', async (t) => {
  const f = await hostedSms(t);
  const other = await f.second();
  const api = await f.owner.call('agent_create', { name: 'Fictional preparer', level: 'prepare' });
  const agent = await agentConnection(f.install, String(api.token));
  t.after(() => agent.close());
  const source = await f.seed('stale-brief-link');
  const [original] = (await f.db.prepare("SELECT id FROM sources_messages WHERE thread = ? AND kind = 'text'")
    .bind(source.thread).all<{ id: string }>()).results;
  assert.ok(original);
  const brief = { origin: 'brief_text', matter: 'samplematter', message: original.id };
  const now = new Date().toISOString();
  await f.db.prepare(`INSERT INTO links (id, kind, matter, message, state, made_by, made_at, quote)
    VALUES ('sample-link', 'message', ?, ?, 'active', 'you', ?, 'Sample source.')`).bind(brief.matter, brief.message, now).run();
  const key = (await f.owner.call('text_send_preview', source)).key;
  const preview = await other.call('text_send_preview', brief);
  assert.equal(preview.result, 'eligible');
  assert.equal(preview.key, key);
  const { revision, to, line, phone, sender_binding } = (preview.choices as Record<string, string>[])[0]!;
  const draft = await other.call('text_draft_save', { ...brief, revision, to, line, phone, sender_binding, text: 'Saved Brief words.' });
  assert.equal(draft.result, 'saved');
  const proposal = await agent.call('text_action_prepare', { ...brief, text: 'Proposed Brief words.' });
  assert.equal(proposal.result, 'prepared');
  const detail = await other.call('text_action_get', { action: proposal.action });
  assert.equal(detail.result, 'action');
  const action = detail.action as Record<string, unknown>;
  assert.equal(action.key, key);
  const a = await f.queue(source);
  await f.db.prepare("UPDATE links SET state = 'removed', removed_by = 'you', removed_at = ? WHERE id = 'sample-link'").bind(now).run();
  const readA = async () => (await f.db.prepare('SELECT * FROM effects_sms_items WHERE id = ?').bind(a.intent)
    .all<{ state: string; last_ms: number }>()).results[0]!;
  const unchanged = await readA();
  assert.equal(unchanged.state, 'queued');
  const cookie = cookieOf(other);
  const view = (await post(f.install, 'whoami', {}, { cookie })).response.headers.get('x-diligent-view-session')!;
  const headers = { cookie, 'x-diligent-view-session': view, 'x-test-read-cutoff': String(unchanged.last_ms + 1) };
  const personal = { id: draft.id, version: draft.version, digest: draft.digest, confirm: true };
  const prepared = { action: action.id, version: action.version, digest: action.digest, decision: 'approve' };
  const results = [];
  results.push((await post(f.install, 'text_send', { ...personal, request_id: 'blocked-stale-personal' }, headers)).answer.result);
  assert.deepEqual(await readA(), unchanged);
  results.push((await post(f.install, 'text_action_decide', { ...prepared, request_id: 'blocked-stale-proposal' }, headers)).answer.result);
  assert.deepEqual(await readA(), unchanged);
  assert.deepEqual(results, ['unresolved', 'unresolved']);
  assert.equal((await f.owner.call('text_send_cancel', { intent: a.intent })).result, 'cancelled');
  assert.equal((await other.call('text_send', personal)).result, 'changed_since');
  assert.equal((await other.call('text_action_decide', prepared)).result, 'changed_since');
});

test('proposal reads project the cutoff and device dispositions close and scrub at the cutoff', async (t) => {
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
      const input = operation.endsWith('_get') ? { action: proposal.action } : {};
      for (const offset of [-1, 0, 1]) {
        const { answer, response } = await post(f.install, operation, input,
          { cookie, 'x-diligent-view-session': view, 'x-test-read-cutoff': String(deadline + offset) });
        if (operation.endsWith('_get')) assert.equal(answer.result, offset < 0 ? 'action' : 'unknown_action');
        else assert.equal((answer.actions as unknown[]).length, offset < 0 ? 1 : 0);
        assert.equal(response.headers.get('x-test-d1-rows-written'), '0');
        assert.equal(response.headers.get('x-test-d1-write-statements'), '0');
      }
      const [retained] = (await f.db.prepare('SELECT state, payload, last_ms FROM effects_sms_items WHERE id = ?')
        .bind(String(proposal.action)).all<{ state: string; payload: string | null; last_ms: number }>()).results;
      assert.ok(retained);
      assert.equal(retained.state, 'proposed');
      assert.ok(retained.payload);
      assert.equal(retained.last_ms, previous);
      await f.db.prepare("UPDATE effects_sms_items SET state = 'expired', payload = NULL WHERE id = ?")
        .bind(String(proposal.action)).run();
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

test('owner status projects the cutoff while attempt and origin retain their deciding writes', async (t) => {
  for (const operation of ['text_send_status', 'text_send_attempt_status', 'text_send_origin']) {
    await t.test(operation, async () => {
      const f = await hostedSms(t);
      const cookie = cookieOf(await f.second());
      const view = (await post(f.install, 'whoami', {}, { cookie })).response.headers.get('x-diligent-view-session')!;
      const proof = { cookie, 'x-diligent-view-session': view };
      const cutoff = Date.now() + 300_000;
      const approved = cutoff - SMS_PICKUP_WINDOW_MS;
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
      const advisory = operation === 'text_send_status';
      const [retained] = (await f.db.prepare('SELECT state, payload, last_ms FROM effects_sms_items WHERE id = ?')
        .bind(pair.intent).all<{ state: string; payload: string | null; last_ms: number }>()).results;
      assert.ok(retained);
      assert.equal(retained.state, advisory ? 'queued' : 'expired');
      if (advisory) {
        assert.ok(retained.payload);
        assert.equal(response.headers.get('x-test-d1-rows-written'), '0');
      } else assert.equal(retained.payload, null);
      const lastSeen = advisory ? approved : cutoff;
      assert.equal(retained.last_ms, lastSeen);
      assert.equal(response.headers.get('x-test-d1-late-reads'), '0');
      const closed = await post(f.install, operation, input, { ...proof, 'x-test-read-cutoff': String(cutoff - 1) });
      assert.deepEqual(closed.answer, advisory ? before.answer : answer);
      assert.deepEqual((await f.db.prepare('SELECT last_ms FROM effects_sms_items WHERE id = ?').bind(pair.intent).all()).results,
        [{ last_ms: lastSeen }]);
      if (operation === 'text_send_attempt_status') {
        assert.equal((await post(f.install, operation, { ...input, attempt: 'fictional-different-attempt' }, proof)).answer.result, 'not_found');
      }
    });
  }
});

test('owner advisory reads have flat real D1 cost with 1,000 and 10,000 closed rows', async (t) => {
  const f = await hostedSms(t);
  const pair = await f.queue(await f.seed('indexed-origin'));
  const [target] = (await f.db.prepare('SELECT origin_key, session_id, approved_ms FROM effects_sms_items WHERE id = ?')
    .bind(pair.intent).all<{ origin_key: string; session_id: string; approved_ms: number }>()).results;
  assert.ok(target);
  const cookie = cookieOf(f.owner);
  const view = (await post(f.install, 'whoami', {}, { cookie })).response.headers.get('x-diligent-view-session')!;
  const lastUsed = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
  await f.db.prepare('UPDATE access_sessions SET used_at = ? WHERE id = ?').bind(lastUsed, String(target.session_id)).run();

  const samples: { closed: number; proposed: number; operation: string; calls: number;
    rows_read: number; rows_written: number; write_statements: number }[] = [];
  for (const [start, closed] of [[1, 1_000], [1_001, 10_000]]) {
    await f.db.prepare(`WITH RECURSIVE fixtures(n) AS (SELECT ? UNION ALL SELECT n + 1 FROM fixtures WHERE n < ?)
      INSERT INTO effects_sms_items
        (id, session_id, origin_key, maker_id, maker_name, version, digest, line, phone, state, created_ms, last_ms)
      SELECT 'history-'||n, CASE n%2 WHEN 0 THEN NULL ELSE ? END, CASE n%2 WHEN 0 THEN 'closed-proposals' ELSE ? END,
        'agent', 'Fictional preparer', 1, 'fixture-digest', ?, 'fixture-phone', 'denied', 1, 2 FROM fixtures`)
      .bind(start, closed, String(target.session_id), String(target.origin_key), f.line).run();
    for (const proposed of [0, 20]) {
      if (proposed) {
        const payload = JSON.stringify({ text: 'Fictional review', to: '+13605550131', line: f.line });
        await f.db.prepare(`WITH RECURSIVE fixtures(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM fixtures WHERE n < ?)
          INSERT INTO effects_sms_items
            (id, origin_key, maker_id, maker_name, version, digest, payload, line, phone, state, created_ms, last_ms)
          SELECT 'proposal-'||n, 'proposal-origin-'||n, 'agent', 'Fictional preparer',
            1, 'fixture-digest', ?, ?, 'fixture-phone', 'proposed', ?, ? FROM fixtures`)
          .bind(proposed, payload, f.line, Number(target.approved_ms), Number(target.approved_ms)).run();
      }
      for (const [operation, input, expected, rowLimit] of [
        ['text_action_list', {}, 'listed', proposed === 0 ? 192 : 256],
        ['text_action_get', { action: 'proposal-1' }, proposed === 0 ? 'unknown_action' : 'action', 192],
        ['text_send_status', { intent: pair.intent }, 'found', 192],
      ] as const) {
        const { answer, response } = await post(f.install, operation, input, { cookie, 'x-diligent-view-session': view });
        assert.equal(answer.result, expected, JSON.stringify(answer));
        if (operation === 'text_action_list') assert.equal((answer.actions as unknown[]).length, proposed);
        if (operation === 'text_send_status') assert.equal(answer.can_cancel, true);
        const measure = (name: string) => Number(response.headers.get(`x-test-d1-${name}`) ?? Number.NaN);
        const sample = { closed, proposed, operation, calls: measure('queries'), rows_read: measure('rows-read'),
          rows_written: measure('rows-written'), write_statements: measure('write-statements') };
        t.diagnostic(JSON.stringify(sample));
        assert.ok(sample.calls > 0 && sample.calls <= 12, JSON.stringify(sample));
        assert.ok(sample.rows_read > 0 && sample.rows_read <= rowLimit, JSON.stringify(sample));
        assert.equal(sample.rows_written, 0);
        assert.equal(sample.write_statements, 0);
        samples.push(sample);
      }
      if (proposed) await f.db.prepare("DELETE FROM effects_sms_items WHERE state = 'proposed'").run();
    }
  }
  for (let i = 0; i < samples.length / 2; i += 1) {
    const [small, large] = [samples[i]!, samples[i + samples.length / 2]!];
    assert.equal(small.rows_read, large.rows_read, small.operation);
    assert.equal(small.calls, large.calls, small.operation);
  }
  const [session] = (await f.db.prepare('SELECT used_at FROM access_sessions WHERE id = ?')
    .bind(String(target.session_id)).all<{ used_at: string }>()).results;
  assert.equal(session?.used_at, lastUsed);
  if (process.env.SMS_D1_ACCOUNTING) await writeFile(process.env.SMS_D1_ACCOUNTING, JSON.stringify({
    engine: 'Wrangler local D1', paired_lines: 1, owner_used_at_unchanged: true, samples,
  }, null, 2) + '\n');
});

test('simultaneous tabs and a Prepare approval share one origin, while drafts and Cancel stay session scoped', async (t) => {
  const f = await hostedSms(t);
  const other = await f.second();
  const source = await f.seed('race-one-origin');
  const made = await f.owner.call('agent_create', { name: 'Sample preparer', level: 'prepare' });
  assert.equal(made.result, 'created');
  const agent = await agentConnection(f.install, String(made.token));
  t.after(() => agent.close());
  const proposed = await agent.call('text_action_prepare', { ...source, text: 'Proposed sample.' });
  assert.equal(proposed.result, 'prepared');
  const read = await f.owner.call('text_action_get', { action: proposed.action });
  const action = read.action as { id: string; version: number; digest: string };
  const a = await f.draft(source, f.owner, 'Draft A.');
  const b = await f.draft(source, other, 'Draft B.');
  const key = (await f.owner.call('text_send_preview', source)).key;
  const requests = [
    { way: f.owner, operation: 'text_send', input: { ...a, confirm: true, request_id: 'race-draft-A' } },
    { way: other, operation: 'text_send', input: { ...b, confirm: true, request_id: 'race-draft-B' } },
    { way: f.owner, operation: 'text_action_decide', input: { action: action.id, version: action.version,
      digest: action.digest, decision: 'approve', request_id: 'race-proposal' } },
  ];
  const invoke = ({ way, operation, input }: typeof requests[number]) => way.call(operation, input);
  const responses = await Promise.all(requests.map(invoke));
  const picked = responses.findIndex(({ result }) => ['accepted', 'approved'].includes(result));
  assert.ok(picked >= 0);
  const { intent, attempt } = responses[picked]!;
  assert.deepEqual(responses.filter((_, index) => index !== picked).map(({ result }) => result), ['unresolved', 'unresolved']);
  assert.deepEqual(await invoke(requests[picked]!), responses[picked]);
  assert.deepEqual((await f.db.prepare('SELECT id, attempt FROM effects_sms_items WHERE origin_key = ? AND attempt IS NOT NULL')
    .bind(String(key)).all()).results, [{ id: intent, attempt }]);
  const winner = requests[picked]!.way;
  const stranger = winner === other ? f.owner : other;
  const before = await stranger.call('text_draft_get', { key });
  assert.deepEqual(before.blocker, { intent });
  assert.equal((before.draft as { text: string }).text, stranger === other ? 'Draft B.' : 'Draft A.');
  assert.equal((await winner.call('text_send_status', { intent })).can_cancel, true);
  assert.equal((await stranger.call('text_send_status', { intent })).can_cancel, false);
  assert.equal((await stranger.call('text_send_cancel', { intent })).result, 'not_found');
  assert.equal((await winner.call('text_send_cancel', { intent })).result, 'cancelled');
  const next = await stranger.call('text_send', { ...(stranger === other ? b : a), confirm: true });
  assert.equal(next.result, 'accepted');
});

test('claim versus cancel settles once and a late settlement preserves the monotonic clock', async (t) => {
  const f = await hostedSms(t);
  const pair = await f.queue(await f.seed('cancel-or-claim'));
  const claim = await f.claimInput(pair);
  const [grant, cancel] = await Promise.all([
    f.phone.call('text_send_claim', claim), f.owner.call('text_send_cancel', { intent: pair.intent }),
  ]);
  assert.ok(grant.result === 'claimed' || grant.result === 'cancelled');
  assert.equal(cancel.result, grant.result === 'claimed' ? 'found' : 'cancelled');
  const state = (await f.db.prepare('SELECT state, payload FROM effects_sms_items WHERE id = ?').bind(pair.intent).all()).results[0];
  assert.deepEqual(state, { state: grant.result, payload: null });

  const late = await f.queue(await f.seed('late-settlement'));
  const loaded = await f.phone.call('text_send_read', late);
  const job = loaded.job as { line: string; phone: string };
  assert.equal((await f.phone.call('text_send_claim', await f.claimInput(late))).result, 'claimed');
  const cutoff = Date.parse((await f.owner.call('text_send_status', { intent: late.intent })).expires_at as string);
  const priorClock = cutoff + 2;
  await f.db.prepare('UPDATE effects_sms_items SET last_ms = ? WHERE id = ?').bind(priorClock, late.intent).run();
  const evidence = JSON.stringify({ intent: late.intent, attempt: late.attempt, line: job.line, phone: job.phone,
    parts: [{ index: 0, send: 'sent', delivery: false }] });
  const settled = await post(f.install, 'text_send_settle', { ...late, evidence, request_id: 'after-cutoff' },
    { authorization: `Bearer ${f.token}`, 'x-test-read-cutoff': String(cutoff + 1) });
  assert.equal(settled.answer.state, 'sent');
  assert.deepEqual((await f.db.prepare('SELECT state, last_ms, payload FROM effects_sms_items WHERE id = ?').bind(late.intent).all()).results[0],
    { state: 'sent', last_ms: priorClock, payload: null });
  const status = await f.owner.call('text_send_status', { intent: late.intent });
  assert.equal(status.state, 'sent');
  assert.equal(status.can_cancel, false);
});
