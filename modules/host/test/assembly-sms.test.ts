import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isSmsJob, smsJobDigest, SMS_PICKUP_WINDOW_MS } from '../../../contracts/sms-send.ts';
import { SMS_NOW_MS } from '../../effects/src/sms.ts';
import { agentConnection, post } from './helpers/ways.ts';
import { assemblyEntry, cookieOf, hostedSms, recipient } from './helpers/assembly-sms.ts';

test('the real Worker gives exactly one claim and keeps the first settlement across a Worker restart', async (t) => {
  const f = await hostedSms(t);
  const source = await f.seed('claim-thread');
  const pair = await f.queue(source);
  const listed = await f.phone.call('text_send_pending', { protocol: 2 });
  assert.deepEqual(listed.jobs, [{ intent: pair.intent, attempt: pair.attempt }]);
  const read = await f.phone.call('text_send_read', pair);
  assert.ok(isSmsJob(read.job));
  assert.equal(read.job.text, 'The sample is ready.');
  assert.equal(read.digest, await smsJobDigest(read.job));
  const exact = { ...pair, digest: read.digest, part_count: 2 };
  assert.equal((await f.phone.call('text_send_claim', { ...exact, digest: 'a'.repeat(64) })).result, 'refused');
  const request_id = 'one-claim';
  const grants = await Promise.all([f.phone.call('text_send_claim', { ...exact, request_id }),
    f.phone.call('text_send_claim', { ...exact, request_id: 'another-claim' })]);
  assert.deepEqual(grants.map(({ result }) => result).sort(), ['already_claimed', 'claimed']);
  assert.equal((await f.phone.call('text_send_claim', { ...exact, request_id })).result, 'already_claimed');
  assert.equal((await f.owner.call('text_send_status', { intent: pair.intent })).state, 'unknown');
  const cancel = await f.owner.call('text_send_cancel', { intent: pair.intent });
  assert.deepEqual([cancel.result, cancel.state], ['found', 'unknown']);
  const blockedDraft = await f.draft(source);
  assert.equal((await f.owner.call('text_send', { ...blockedDraft, confirm: true })).result, 'unresolved');
  const parts = [{ index: 0, send: 'sent', delivery: false }, { index: 1, send: 'not_sent', delivery: false }];
  const identity = { intent: pair.intent, attempt: pair.attempt, phone: read.job.phone, line: read.job.line };
  const settlement = { ...pair, evidence: JSON.stringify({ ...identity, parts }) };
  assert.equal((await f.phone.call('text_send_settle', settlement)).state, 'unknown');
  assert.equal((await f.owner.call('text_send', { ...blockedDraft, confirm: true })).result, 'unresolved');
  assert.equal((await f.phone.call('text_send_settle', { ...pair, evidence: JSON.stringify({ ...identity, parts: 'not_submitted' }) })).result, 'conflict');
  await f.install.changeWorker(assemblyEntry);
  assert.equal((await f.phone.call('text_send_settle', settlement)).state, 'unknown');
  assert.deepEqual((await f.owner.call('text_send_attempt_status', { intent: pair.intent, attempt: pair.attempt })).evidence, { ...identity, parts });
  assert.equal((await f.owner.call('text_send_origin', { intent: pair.intent })).source_line, f.line);
});

test('disposition and keyed replays report uncertainty after contradictory settlement evidence', async (t) => {
  const f = await hostedSms(t);
  for (const initial of ['sent', 'not_sent']) {
    const source = await f.seed(`settlement-${initial}`);
    const pair = await f.queue(source);
    const read = await f.phone.call('text_send_read', pair);
    assert.ok(isSmsJob(read.job));
    assert.equal((await f.phone.call('text_send_claim', { ...pair, digest: read.digest, part_count: 1 })).result, 'claimed');
    const identity = { intent: pair.intent, attempt: pair.attempt, line: read.job.line, phone: read.job.phone };
    const evidence = { ...identity, parts: [{ index: 0, send: initial, delivery: false }] };
    const saved = { ...pair, evidence: JSON.stringify(evidence), request_id: `keep-${initial}` };
    assert.equal((await f.phone.call('text_send_settle', saved)).state, initial);
    assert.equal((await f.phone.call('text_send_settle', saved)).state, initial);
    const unblocked = await f.queue(source);
    assert.notEqual(unblocked.intent, pair.intent);
    const other = initial === 'sent' ? 'not_sent' : 'sent';
    const contradicting = { ...identity, parts: [{ index: 0, send: other, delivery: false }] };
    assert.equal((await f.phone.call('text_send_settle', { ...pair, evidence: JSON.stringify(contradicting) })).result, 'conflict');
    const blocked = await f.draft(source);
    assert.equal((await f.owner.call('text_send', { ...blocked, confirm: true })).result, 'unresolved');
    assert.equal((await f.owner.call('text_send_status', { intent: unblocked.intent })).state, 'revoked');
    await f.install.changeWorker(assemblyEntry);
    const existing = await f.phone.call('text_send_disposition', pair);
    const replay = await f.phone.call('text_send_settle', saved);
    assert.deepEqual([existing.result, existing.state, replay.state], ['retired', 'unknown', 'unknown']);
    const owner = await f.owner.call('text_send_attempt_status', { intent: pair.intent, attempt: pair.attempt });
    assert.equal(owner.state, 'unknown');
    assert.deepEqual(owner.evidence, evidence);
  }
});

test('proposals are install scoped, approval binds A, and signing out A leaves B and unbound proposals', async (t) => {
  const f = await hostedSms(t);
  const b = await f.second();
  const source = await f.seed('proposal-thread');
  const waitingSource = await f.seed('waiting-thread');
  const queuedSource = await f.seed('queued-thread');
  const created = await b.call('agent_create', { name: 'Fictional preparer', level: 'prepare' });
  assert.equal(created.result, 'created');
  const agent = await agentConnection(f.install, String(created.token));
  t.after(() => agent.close());
  const proposal = await agent.call('text_action_prepare', { ...source, text: 'Prepared words.' });
  const waiting = await agent.call('text_action_prepare', { ...waitingSource, text: 'Unbound words.' });
  assert.equal(proposal.result, 'prepared', JSON.stringify(proposal));
  assert.equal(waiting.result, 'prepared');
  const nulls = await f.db.prepare("SELECT session_id FROM effects_sms_items WHERE state = 'proposed'").all();
  assert.deepEqual(nulls.results, [{ session_id: null }, { session_id: null }]);
  const pane = await f.owner.call('text_action_get', { action: proposal.action });
  const { id, digest, version } = pane.action as Record<string, unknown>;
  const approved = await f.owner.call('text_action_decide', { action: id, digest, version, decision: 'approve' });
  assert.equal(approved.result, 'approved', JSON.stringify(approved));
  const claimed = { protocol: 2, intent: String(approved.intent), attempt: String(approved.attempt) };
  assert.equal((await f.phone.call('text_send_claim', await f.claimInput(claimed))).result, 'claimed');
  const queued = await f.queue(queuedSource);
  const claimsA = await f.claimInput(queued);
  const queuedB = await f.queue(await f.seed('b-queued-thread'), b);
  const draftA = await f.draft(await f.seed('a-only-thread'));
  const draftB = await f.draft(await f.seed('b-only-thread'), b);
  const cookie = cookieOf(f.owner);
  const view = (await post(f.install, 'whoami', {}, { cookie })).response.headers.get('x-diligent-view-session')!;
  const out = await post(f.install, 'sign_out', {}, { cookie, 'x-diligent-view-session': view });
  assert.equal(out.answer.result, 'signed_out');
  assert.deepEqual(out.response.headers.getSetCookie(), []);
  const stale = await post(f.install, 'text_send_status', { intent: queued.intent }, { cookie: cookieOf(b), 'x-diligent-view-session': view });
  assert.equal(stale.answer.result, 'session_changed');
  assert.equal((await b.call('text_send_status', { intent: queued.intent })).state, 'revoked');
  const revoked = await post(f.install, 'text_send_claim', { ...claimsA, request_id: 'revoked-by-sign-out' },
    { authorization: `Bearer ${f.token}` });
  assert.equal(revoked.answer.result, 'revoked');
  assert.equal(revoked.response.headers.get('x-test-d1-decisions'), '1');
  assert.notEqual((await f.queue(queuedSource, b)).intent, queued.intent);
  assert.equal((await f.phone.call('text_send_claim', await f.claimInput(queuedB))).result, 'claimed');
  for (const [id, state] of [[claimed.intent, 'claimed'], [draftA.id, 'cancelled'], [draftB.id, 'draft'], [waiting.action, 'proposed']]) {
    const rows = await f.db.prepare('SELECT state, payload FROM effects_sms_items WHERE id = ?').bind(String(id)).all<{ state: string; payload: string | null }>();
    assert.equal(rows.results[0]?.state, state);
    assert.equal(rows.results[0]?.payload === null, state === 'claimed' || state === 'cancelled');
  }
  assert.equal((await b.call('text_action_get', { action: waiting.action })).result, 'action');
  assert.equal((await agent.call('text_action_get', { action: waiting.action })).result, 'action');
  await b.call('sign_out');
  const agentsOnly = await agent.call('text_action_prepare', { ...await f.seed('agents-only'), text: 'No owner session.' });
  assert.equal(agentsOnly.result, 'prepared');
  const restored = await f.second();
  assert.equal((await restored.call('text_action_get', { action: agentsOnly.action })).result, 'action');
  const oneSession = await agent.call('text_action_prepare', { ...await f.seed('one-owner'), text: 'One owner session.' });
  assert.equal(oneSession.result, 'prepared');
  const staleExit = await post(f.install, 'sign_out', {}, { cookie: cookieOf(restored), 'x-diligent-view-session': view });
  assert.equal(staleExit.answer.result, 'session_changed');
  assert.deepEqual(staleExit.response.headers.getSetCookie(), []);
  assert.equal((await restored.call('text_action_get', { action: oneSession.action })).result, 'action');
});

test('denial and expiry scrub proposals and free a place under the active proposal limit', async (t) => {
  const f = await hostedSms(t);
  const created = await f.owner.call('agent_create', { name: 'Fictional preparer', level: 'prepare' });
  assert.equal(created.result, 'created');
  const agent = await agentConnection(f.install, String(created.token));
  t.after(() => agent.close());
  const source = await f.seed('proposal-capacity');
  const prepare = () => agent.call('text_action_prepare', { ...source, text: 'Prepared words.' });
  const first = await prepare();
  const second = await prepare();
  for (let number = 2; number < 20; number++) assert.equal((await prepare()).result, 'prepared');
  assert.equal((await prepare()).result, 'too_many');
  const found = await f.owner.call('text_action_get', { action: first.action });
  const { id, digest, version } = found.action as Record<string, unknown>;
  assert.equal((await f.owner.call('text_action_decide', { action: id, digest, version, decision: 'deny' })).result, 'denied');
  assert.equal((await prepare()).result, 'prepared');
  await f.db.prepare(`UPDATE effects_sms_items SET created_ms = (${SMS_NOW_MS}) - ? WHERE id = ?`)
    .bind(SMS_PICKUP_WINDOW_MS, String(second.action)).run();
  assert.equal((await agent.call('text_action_get', { action: second.action })).result, 'unknown_action');
  assert.equal((await prepare()).result, 'prepared');
  const rows = await f.db.prepare('SELECT state, session_id, payload FROM effects_sms_items WHERE id IN (?, ?) ORDER BY state')
    .bind(String(first.action), String(second.action)).all();
  assert.deepEqual(rows.results, [
    { state: 'denied', session_id: null, payload: null },
    { state: 'expired', session_id: null, payload: null },
  ]);
});

test('a different phone cannot claim a job and re-pairing its phone revokes the old binding once', async (t) => {
  const f = await hostedSms(t);
  const pair = await f.queue(await f.seed('paired-generation'));
  const { job } = await f.phone.call('text_send_read', pair);
  assert.ok(isSmsJob(job));
  const input = await f.claimInput(pair);
  const other = await f.owner.call('capture_pair_start', { name: 'Another fictional phone', kind: 'phone' });
  const paired = await post(f.install, 'capture_pair_finish', { code: other.code });
  assert.equal(paired.answer.result, 'paired');
  const refused = await post(f.install, 'text_send_claim', { ...input, request_id: 'wrong-phone' },
    { authorization: `Bearer ${paired.answer.token}` });
  assert.equal(refused.answer.result, 'refused');
  assert.equal((await f.owner.call('text_send_status', { intent: pair.intent })).state, 'queued');
  const renewal = await f.owner.call('capture_pair_start', { device: job.phone });
  assert.equal(renewal.result, 'pair_this');
  const renewed = await post(f.install, 'capture_pair_finish', { code: renewal.code });
  assert.equal(renewed.answer.result, 'paired');
  const revoked = await post(f.install, 'text_send_claim', { ...input, request_id: 'new-generation' },
    { authorization: `Bearer ${renewed.answer.token}` });
  assert.equal(revoked.answer.result, 'revoked');
  assert.equal(revoked.response.headers.get('x-test-d1-decisions'), '1');
  const row = (await f.db.prepare('SELECT state, payload, claimed_ms FROM effects_sms_items WHERE id = ?').bind(pair.intent).all()).results[0];
  assert.deepEqual(row, { state: 'revoked', payload: null, claimed_ms: null });
});

test('stale draft versions cannot queue and duplicate approval keeps the original attempt after cancellation', async (t) => {
  const f = await hostedSms(t);
  const source = await f.seed('changed-draft');
  const preview = await f.owner.call('text_send_preview', source);
  const choice = (preview.choices as Record<string, string>[])[0]!;
  const save = { ...source, revision: choice.revision, to: choice.to, line: choice.line,
    phone: choice.phone, sender_binding: choice.sender_binding, text: 'Changed text.' };
  const original = await f.draft(source);
  const current = await f.owner.call('text_draft_save', { ...save, id: original.id, version: original.version });
  assert.equal(current.result, 'saved');
  assert.equal((await f.owner.call('text_draft_save', { ...save, text: 'Stale text.', id: original.id, version: original.version })).result, 'changed_since');
  assert.equal((await f.owner.call('text_send', { ...original, confirm: true })).result, 'changed_since');
  const approve = { id: current.id, version: current.version, digest: current.digest, confirm: true };
  const accepted = await f.owner.call('text_send', { ...approve, request_id: 'exact-owner-approval' });
  assert.equal(accepted.result, 'accepted');
  assert.equal((await f.owner.call('text_send', { ...approve, digest: 'f'.repeat(64), request_id: 'exact-owner-approval' })).result, 'request_id_reused');
  const draft = await f.owner.call('text_draft_get', { key: preview.key });
  assert.deepEqual(draft.latest, { intent: accepted.intent, attempt: accepted.attempt });
  const claim = await f.claimInput({ protocol: 2, intent: String(accepted.intent), attempt: String(accepted.attempt) });
  assert.equal((await f.owner.call('text_send_cancel', { intent: accepted.intent })).result, 'cancelled');
  assert.equal((await f.phone.call('text_send_claim', claim)).result, 'cancelled');
  const duplicate = await f.owner.call('text_send', approve);
  assert.deepEqual([duplicate.result, duplicate.intent, duplicate.attempt], ['accepted', accepted.intent, accepted.attempt]);

  const staleSource = await f.draft(source);
  const additional = await f.phone.call('text_add', { line: f.line, provider_id: 'new-message-same-thread', thread: source.thread,
    via: 'sms', direction: 'in', happened_at: new Date(Date.now() - 1000).toISOString(), with: recipient, sender: recipient,
    words: 'Another captured message.', attachments: 0 });
  assert.equal(additional.result, 'added');
  assert.equal((await f.owner.call('text_send', { ...staleSource, confirm: true })).result, 'changed_since');
  assert.equal((await f.owner.call('text_draft_discard', staleSource)).result, 'cancelled');
  assert.equal((await f.owner.call('text_draft_get', { key: preview.key })).result, 'not_found');

  const b = await f.second();
  const [draftA, draftB] = await Promise.all([f.draft(source), f.draft(source, b)]);
  const concurrent = await Promise.all([f.owner.call('text_send', { ...draftA, confirm: true }),
    b.call('text_send', { ...draftB, confirm: true })]);
  assert.deepEqual(concurrent.map(({ result }) => result).sort(), ['accepted', 'unresolved']);
});
