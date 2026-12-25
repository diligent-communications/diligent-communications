import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { acknowledgeSmsJob, SMS_PICKUP_WINDOW_MS } from '../../../contracts/sms-send.ts';
import type { Answer } from '../../../contracts/operation.ts';
import { findOperation, operationList } from '../../operations/src/list.ts';
import { madeUp, madeUpKey, startInstall } from './helpers/local-install.ts';
import { testPdf } from './helpers/pdf.ts';
import { screen } from './helpers/ways.ts';

const HOST = 'https://diligent.example';
const recipient = '+13605550131';

function withRequestId(operation: string, input: Record<string, unknown>): Record<string, unknown> {
  return findOperation(operation, operationList)?.request_id === true && input.request_id === undefined
    ? { ...input, request_id: crypto.randomUUID() } : input;
}

async function postTo(install: Awaited<ReturnType<typeof startInstall>>, operation: string,
  input: Record<string, unknown>, headers: Record<string, string> = {}) {
  const response = await install.arriveAt(`${HOST}/api/${operation}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(withRequestId(operation, input)),
  });
  const answer = await response.json() as Answer;
  return { response, answer };
}

async function startHosted(t: TestContext) {
  const install = await startInstall({ vars: { SIGN_IN_KEY: madeUpKey() } });
  t.after(() => install.close());
  const owner = screen(install);
  assert.equal((await owner.call('password_set', { code: install.setupCode, password: madeUp('password') })).result, 'set');
  const cookie = Array.from(owner.cookies, ([name, value]) => `${name}=${value}`).join('; ');
  const db = await install.database();
  const ownerCall = (operation: string, input: Record<string, unknown> = {}) =>
    postTo(install, operation, input, { cookie });
  const agentCall = (token: string, operation: string, input: Record<string, unknown> = {}) =>
    postTo(install, operation, input, { authorization: `Bearer ${token}` });
  const deviceCall = (token: string, operation: string, input: Record<string, unknown> = {}) =>
    postTo(install, operation, input, { authorization: `Bearer ${token}` });
  async function pair(name: string) {
    const started = await ownerCall('capture_pair_start', { name, kind: 'phone' });
    assert.equal(started.answer.result, 'pair_this', JSON.stringify(started.answer));
    const finished = await postTo(install, 'capture_pair_finish', { code: String(started.answer.code) });
    assert.equal(finished.answer.result, 'paired', JSON.stringify(finished.answer));
    const line = String(finished.answer.line);
    const token = String(finished.answer.token);
    const [row] = (await db.prepare('SELECT device FROM sources_lines WHERE id = ?').bind(line)
      .all<{ device: string }>()).results;
    assert.ok(row);
    return { line, token, phone: row.device };
  }
  async function capture(paired: { line: string; token: string }, thread: string, words: string, providerId: string) {
    const added = await deviceCall(paired.token, 'text_add', {
      line: paired.line, provider_id: providerId, thread, via: 'sms', direction: 'in',
      happened_at: new Date(Date.now() - 1_000).toISOString(),
      with: recipient, sender: recipient, words, attachments: 0,
    });
    assert.equal(added.answer.result, 'added', JSON.stringify(added.answer));
    return String(added.answer.message);
  }
  async function actAgent(name: string) {
    const created = await ownerCall('agent_create', { name, level: 'prepare' });
    assert.equal(created.answer.result, 'created', JSON.stringify(created.answer));
    const agentId = String((created.answer.agent as { id: string }).id);
    const raised = await ownerCall('agent_set', { agent: agentId, level: 'act' });
    assert.equal(raised.answer.result, 'act_granted', JSON.stringify(raised.answer));
    return { id: agentId, token: String(raised.answer.token) };
  }
  return { install, owner, db, cookie, ownerCall, agentCall, deviceCall, pair, capture, actAgent };
}

test('hosted production entry previews a reply on a non-local hostname and refuses unavailable pairs', async (t) => {
  const f = await startHosted(t);
  const paired = await f.pair('Hosted Pixel');
  const thread = 'hosted-thread-1';
  await f.capture(paired, thread, 'Can you send the plans?', 'hosted-source-01');

  const preview = await f.ownerCall('text_send_preview', { origin: 'conversation', thread, line: paired.line });
  assert.equal(preview.answer.result, 'eligible', JSON.stringify(preview.answer));
  assert.equal(preview.response.headers.get('x-diligent-local-sms'), null,
    'the hosted production entry must not send the local simulator header');
  const choices = preview.answer.choices as { to: string; line: string; phone: string; sender_binding: string; revision: string }[];
  assert.equal(choices.length, 1);
  assert.equal(choices[0]!.to, recipient);
  assert.equal(choices[0]!.line, paired.line);
  assert.equal(choices[0]!.phone, paired.phone);
  assert.equal(choices[0]!.sender_binding, 'diligenthost');
  assert.notEqual(choices[0]!.sender_binding, 'assemblysimulator');

  const previewAgain = (overrides: Record<string, unknown> = {}) =>
    f.ownerCall('text_send_preview', { origin: 'conversation', thread, line: paired.line, ...overrides });

  // Wrong line: the original is not on that line.
  const second = await f.pair('Hosted second line');
  const wrongLine = await previewAgain({ line: second.line });
  assert.notEqual(wrongLine.answer.result, 'eligible');
  assert.equal(wrongLine.answer.result, 'no_line');

  // is_on = 0, texts = 0 and a missing fingerprint each remove the paired line.
  const [identity] = (await f.db.prepare('SELECT fingerprint FROM access_devices WHERE id = ?').bind(paired.phone)
    .all<{ fingerprint: string }>()).results;
  assert.ok(identity?.fingerprint);
  for (const [column, value, restore] of [
    ['kind', 'feeder', 'phone'], ['is_on', 0, 1], ['texts', 0, 1], ['fingerprint', null, identity.fingerprint],
  ] as const) {
    await f.db.prepare(`UPDATE access_devices SET ${column} = ? WHERE id = ?`).bind(value, paired.phone).run();
    const refused = await previewAgain();
    assert.equal(refused.answer.result, 'no_line', `${column} = ${String(value)} should refuse the line`);
    await f.db.prepare(`UPDATE access_devices SET ${column} = ? WHERE id = ?`).bind(restore, paired.phone).run();
  }

  // A saved contact number beside the captured number makes the recipient ambiguous.
  const at = new Date().toISOString();
  const call = await f.deviceCall(paired.token, 'call_add', {
    line: paired.line, provider_id: 'hosted-call-01', happened_at: at,
    direction: 'in', via: 'missed', number: recipient,
  });
  assert.equal(call.answer.result, 'added', JSON.stringify(call.answer));
  await f.db.prepare(`INSERT INTO brief_matters (id, version, kind, lane, title, next_action, owed_by, summary, latest_update, timing, state, main_action, notes, set_by_you, made_at)
    VALUES ('hostedmatter1', 1, 'reply', 'Fixture', 'Reply to the hosted call', '', '', '', '', '', 'open', 'reply', '', '[]', ?)`).bind(at).run();
  await f.db.prepare("INSERT INTO people (id, name, confirmed, made_at) VALUES ('hostedperson1', 'Alex Hosted', 'yes', ?)").bind(at).run();
  await f.db.prepare(`INSERT INTO links (id, kind, matter, message, person, state, made_by, made_at, quote)
    VALUES ('hostedcalllink1', 'message', 'hostedmatter1', ?, NULL, 'active', 'you', ?, '')`).bind(String(call.answer.message), at).run();
  await f.db.prepare(`INSERT INTO links (id, kind, matter, message, person, state, made_by, made_at, quote)
    VALUES ('hostedpersonlink1', 'person', 'hostedmatter1', NULL, 'hostedperson1', 'active', 'you', ?, NULL)`).bind(at).run();
  assert.equal((await f.ownerCall('person_reach_add', { person: 'hostedperson1', value: '+13605550132' })).answer.result, 'added');
  const ambiguousPreview = await f.ownerCall('text_send_preview', {
    origin: 'call', call: String(call.answer.message), matter: 'hostedmatter1', line: paired.line,
  });
  assert.equal(ambiguousPreview.answer.result, 'eligible');
  assert.ok((ambiguousPreview.answer.choices as unknown[]).length >= 2);
  const ambiguousPrepare = await f.ownerCall('text_action_prepare', {
    origin: 'call', call: String(call.answer.message), matter: 'hostedmatter1', line: paired.line, text: 'Which recipient?',
  });
  assert.equal(ambiguousPrepare.answer.result, 'group');

  // Simulator-only operations are not available on the production entry.
  assert.equal((await f.ownerCall('local_sms_inspect', { proof: '{}' })).answer.result, 'not_allowed');
  const replace = await f.ownerCall('local_sms_replace', { proof: '{}' });
  assert.equal(replace.answer.result, 'not_allowed', JSON.stringify(replace.answer));
});

test('hosted production preview reports group for conflicting counterpart evidence', async (t) => {
  const f = await startHosted(t);
  const paired = await f.pair('Hosted conflict phone');
  const thread = 'hosted-conflict-thread';
  const at = new Date(Date.now() - 1_000).toISOString();
  assert.equal((await f.deviceCall(paired.token, 'text_add', {
    line: paired.line, provider_id: 'hosted-conflict-1', thread, via: 'sms', direction: 'in',
    happened_at: at, with: recipient, sender: recipient, words: 'First counterpart.', attachments: 0,
  })).answer.result, 'added');
  assert.equal((await f.deviceCall(paired.token, 'text_add', {
    line: paired.line, provider_id: 'hosted-conflict-2', thread, via: 'sms', direction: 'in',
    happened_at: at, with: '+13605550132', sender: '+13605550132', words: 'Second counterpart.', attachments: 0,
  })).answer.result, 'added');
  const preview = await f.ownerCall('text_send_preview', { origin: 'conversation', thread, line: paired.line });
  assert.equal(preview.answer.result, 'group', JSON.stringify(preview.answer));
  const prepared = await f.ownerCall('text_action_prepare', {
    origin: 'conversation', line: paired.line, thread, text: 'Which counterpart?',
  });
  assert.equal(prepared.answer.result, 'group', JSON.stringify(prepared.answer));
});

test('hosted production entry sends once, replays, refuses changes and closes after the pickup window', async (t) => {
  const f = await startHosted(t);
  const paired = await f.pair('Hosted sender');
  const thread = 'hosted-thread-2';
  await f.capture(paired, thread, 'Ready for the estimate?', 'hosted-source-02');
  const preview = await f.ownerCall('text_send_preview', { origin: 'conversation', thread, line: paired.line });
  assert.equal(preview.answer.result, 'eligible', JSON.stringify(preview.answer));
  const choice = (preview.answer.choices as { to: string; line: string; phone: string; sender_binding: string; revision: string }[])[0]!;
  const approval = {
    request_id: 'hosted-approval-1', intent: 'hostedintent1', line: paired.line, phone: choice.phone,
    sender_binding: choice.sender_binding, origin: 'conversation', thread, revision: choice.revision,
    to: choice.to, text: 'The hosted estimate is ready.', confirm: true,
  };
  const accepted = await f.ownerCall('text_send', approval);
  assert.equal(accepted.answer.result, 'accepted', JSON.stringify(accepted.answer));
  const status = accepted.answer.status as { intent: string; attempt?: string; state: string; accepted_at: string };
  assert.equal(status.state, 'queued');

  // The same request returns the same accepted attempt without a second row.
  const replay = await f.ownerCall('text_send', approval);
  assert.deepEqual(replay.answer, accepted.answer);
  assert.deepEqual((await f.db.prepare('SELECT COUNT(*) AS n FROM effects_sms_outbox').all()).results, [{ n: 1 }]);

  // A changed recipient, line or revision is refused.
  assert.equal((await f.ownerCall('text_send', { ...approval, request_id: 'hosted-approval-2', intent: 'hostedintent2', to: '+13605550199' })).answer.result, 'refused');
  assert.equal((await f.ownerCall('text_send', { ...approval, request_id: 'hosted-approval-3', intent: 'hostedintent3', line: 'wrongline' })).answer.result, 'refused');
  assert.equal((await f.ownerCall('text_send', { ...approval, request_id: 'hosted-approval-4', intent: 'hostedintent4', revision: 'wrongrevision' })).answer.result, 'refused');

  // A non-owner cannot send.
  const agent = await f.actAgent('Hosted sender agent');
  assert.equal((await f.agentCall(agent.token, 'text_send', { ...approval, request_id: 'hosted-approval-5', intent: 'hostedintent5' })).answer.result, 'not_allowed');

  // After the pickup window the queued approval closes and its attempt payload is scrubbed.
  await f.db.prepare('UPDATE effects_sms_outbox SET approval_elapsed_ms = approval_elapsed_ms - ? WHERE intent = ?')
    .bind(SMS_PICKUP_WINDOW_MS, 'hostedintent1').run();
  const expired = await f.ownerCall('text_send_status', { intent: 'hostedintent1' });
  assert.equal(expired.answer.result, 'found');
  assert.equal((expired.answer.status as { state: string }).state, 'expired');
  assert.deepEqual((await f.db.prepare('SELECT payload, job FROM effects_sms_attempts WHERE intent = ?').bind('hostedintent1').all()).results,
    [{ payload: null, job: null }]);
});

test('hosted production text actions work for an Act agent and owner, keep only scrubbed history, and sweep on schedule', async (t) => {
  const f = await startHosted(t);
  const paired = await f.pair('Hosted action phone');
  const thread = 'hosted-thread-3';
  await f.capture(paired, thread, 'Please send the form.', 'hosted-source-03');
  const pdf = testPdf('hosted-form.pdf', ['Hosted form']);
  const attachments = JSON.stringify([{
    name: pdf.name, mime: 'application/pdf', size: pdf.size, digest: pdf.digest, data: pdf.data,
  }]);

  const agent = await f.actAgent('Hosted Act preparer');
  const agentToken = agent.token;
  const agentId = agent.id;

  const prepared = await f.agentCall(agentToken, 'text_action_prepare', {
    origin: 'conversation', line: paired.line, thread, text: 'The hosted form is attached.', attachments,
  });
  assert.equal(prepared.answer.result, 'prepared', JSON.stringify(prepared.answer));
  const action = String(prepared.answer.action);
  const digest = String(prepared.answer.digest);
  assert.equal((await f.agentCall(agentToken, 'text_action_list', {})).answer.actions instanceof Array, true);
  assert.equal(((await f.agentCall(agentToken, 'text_action_list', {})).answer.actions as unknown[]).length, 1);
  assert.equal(((await f.ownerCall('text_action_list', {})).answer.actions as unknown[]).length, 1);
  assert.equal((await f.agentCall(agentToken, 'text_action_get', { action })).answer.result, 'action');
  assert.equal((await f.ownerCall('text_action_get', { action })).answer.result, 'action');

  // The owner cannot decide on a wrong digest.
  assert.equal((await f.ownerCall('text_action_decide', { action, digest: 'f'.repeat(64), decision: 'approve' })).answer.result, 'changed_since');

  // Deny: history remains, no words, PDF bytes, recipient number or source IDs.
  const denied = await f.ownerCall('text_action_decide', { action, digest, decision: 'deny' });
  assert.equal(denied.answer.result, 'denied', JSON.stringify(denied.answer));
  const deniedRow = (await f.db.prepare('SELECT payload, decision, decided_at, made_by, made_by_name, made_at, expires_at, digest, submitted_intent FROM effects_text_actions WHERE id = ?')
    .bind(action).all<{ payload: string; decision: string; decided_at: string | null; made_by: string; made_by_name: string; made_at: string; expires_at: string; digest: string; submitted_intent: string | null }>()).results[0]!;
  assert.equal(deniedRow.decision, 'denied');
  assert.ok(deniedRow.decided_at);
  assert.equal(deniedRow.made_by, agentId);
  assert.equal(deniedRow.made_by_name, 'Hosted Act preparer');
  assert.ok(deniedRow.made_at && deniedRow.expires_at && deniedRow.digest);
  assert.equal(deniedRow.submitted_intent, null);
  assert.equal(deniedRow.payload, '{}');
  assert.equal(deniedRow.payload.includes('The hosted form is attached.'), false);
  assert.equal(deniedRow.payload.includes(recipient), false);
  assert.equal(deniedRow.payload.includes('attachments'), false);
  assert.equal((await f.ownerCall('text_action_get', { action })).answer.result, 'unknown_action');

  // Approve: the outbox receives the payload and the decision write scrubs it in the same landing.
  const preparedApprove = await f.agentCall(agentToken, 'text_action_prepare', {
    origin: 'conversation', line: paired.line, thread, text: 'Approved hosted words.', attachments,
  });
  assert.equal(preparedApprove.answer.result, 'prepared');
  const approved = await f.ownerCall('text_action_decide', {
    action: String(preparedApprove.answer.action), digest: String(preparedApprove.answer.digest), decision: 'approve',
  });
  assert.equal(approved.answer.result, 'accepted', JSON.stringify(approved.answer));
  const approvedPayload = ((await f.db.prepare('SELECT payload FROM effects_text_actions WHERE id = ?')
    .bind(String(preparedApprove.answer.action)).all<{ payload: string }>()).results[0]!).payload;
  assert.equal(approvedPayload, '{}');
  assert.equal(approvedPayload.includes('Approved hosted words.'), false);
  assert.equal(approvedPayload.includes(recipient), false);
  assert.equal((await f.ownerCall('text_action_decide', {
    action: String(preparedApprove.answer.action), digest: String(preparedApprove.answer.digest), decision: 'approve',
  })).answer.result, 'already_decided');
  const pending = await f.deviceCall(paired.token, 'text_send_pending', {});
  assert.equal(pending.answer.result, 'listed');
  assert.ok((pending.answer.jobs as { intent: string }[]).some((job) => job.intent === (approved.answer.status as { intent: string }).intent));

  // An expired proposal is scrubbed by a text-action operation without another prepare.
  const expiring = await f.agentCall(agentToken, 'text_action_prepare', {
    origin: 'conversation', line: paired.line, thread, text: 'Expires on its own.',
  });
  assert.equal(expiring.answer.result, 'prepared');
  await f.db.prepare("UPDATE effects_text_actions SET expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?")
    .bind(String(expiring.answer.action)).run();
  const listed = await f.ownerCall('text_action_list', {});
  assert.equal(listed.answer.result, 'listed');
  assert.equal((listed.answer.actions as { action: string }[]).some((one) => one.action === expiring.answer.action), false);
  assert.deepEqual((await f.db.prepare('SELECT payload FROM effects_text_actions WHERE id = ?')
    .bind(String(expiring.answer.action)).all<{ payload: string }>()).results, [{ payload: '{}' }]);
  assert.equal((await f.ownerCall('text_action_get', { action: String(expiring.answer.action) })).answer.result, 'unknown_action');

  // The scheduled handler runs the expiry sweep.
  const scheduledExpiry = await f.agentCall(agentToken, 'text_action_prepare', {
    origin: 'conversation', line: paired.line, thread, text: 'The schedule scrubs this.',
  });
  assert.equal(scheduledExpiry.answer.result, 'prepared');
  await f.db.prepare("UPDATE effects_text_actions SET expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?")
    .bind(String(scheduledExpiry.answer.action)).run();
  await f.install.scheduled(new Date());
  assert.deepEqual((await f.db.prepare('SELECT payload FROM effects_text_actions WHERE id = ?')
    .bind(String(scheduledExpiry.answer.action)).all<{ payload: string }>()).results, [{ payload: '{}' }]);
});

test('hosted production entry carries one approved text through all eight phone operations', async (t) => {
  const f = await startHosted(t);
  const paired = await f.pair('Hosted phone ops');
  const thread = 'hosted-thread-4';
  await f.capture(paired, thread, 'Send the checklist?', 'hosted-source-04');
  const preview = await f.ownerCall('text_send_preview', { origin: 'conversation', thread, line: paired.line });
  assert.equal(preview.answer.result, 'eligible', JSON.stringify(preview.answer));
  const choice = (preview.answer.choices as { to: string; line: string; phone: string; sender_binding: string; revision: string }[])[0]!;
  const accepted = await f.ownerCall('text_send', {
    request_id: 'hosted-phone-approval-1', intent: 'hostedphoneintent1', line: paired.line, phone: choice.phone,
    sender_binding: choice.sender_binding, origin: 'conversation', thread, revision: choice.revision,
    to: choice.to, text: 'Here is the checklist.', confirm: true,
  });
  assert.equal(accepted.answer.result, 'accepted', JSON.stringify(accepted.answer));
  const intent = 'hostedphoneintent1';

  const agent = await f.actAgent('Hosted phone ops agent');
  const agentToken = agent.token;

  const pending = await f.deviceCall(paired.token, 'text_send_pending', {});
  assert.equal(pending.answer.result, 'listed', JSON.stringify(pending.answer));
  const job = (pending.answer.jobs as { intent: string; attempt: string }[]).find((one) => one.intent === intent);
  assert.ok(job);

  // The owner and an agent cannot call the paired phone's operations.
  const attempts: [string, Record<string, unknown>][] = [
    ['text_send_pending', {}],
    ['text_send_reserve', { intent: job.intent, attempt: job.attempt }],
    ['text_send_read', { intent: job.intent, attempt: job.attempt }],
    ['text_send_ack', { intent: job.intent, attempt: job.attempt, digest: 'a'.repeat(64) }],
    ['text_send_claim', { intent: job.intent, attempt: job.attempt }],
    ['text_send_handoff', { intent: job.intent, attempt: job.attempt }],
    ['text_send_settle', { intent: job.intent, attempt: job.attempt }],
    ['text_send_disposition', { intent: job.intent, attempt: job.attempt }],
  ];
  for (const [operation, input] of attempts) {
    assert.equal((await f.ownerCall(operation, input)).answer.result, 'not_allowed', `${operation} refuses the owner`);
    assert.equal((await f.agentCall(agentToken, operation, input)).answer.result, 'not_allowed', `${operation} refuses an agent`);
  }

  assert.equal((await f.deviceCall(paired.token, 'text_send_reserve', {
    intent: job.intent, attempt: job.attempt, request_id: 'hosted-reserve-1',
  })).answer.result, 'reserved');
  const read = await f.deviceCall(paired.token, 'text_send_read', { intent: job.intent, attempt: job.attempt });
  assert.equal(read.answer.result, 'read', JSON.stringify(read.answer));
  assert.deepEqual((read.answer.job as { parts: string[] }).parts, ['Here is the checklist.']);
  const ack = await acknowledgeSmsJob(read.answer.job);
  assert.ok(ack);
  assert.equal((await f.deviceCall(paired.token, 'text_send_ack', {
    intent: job.intent, attempt: job.attempt, digest: ack.digest, request_id: 'hosted-ack-1',
  })).answer.result, 'adopted');
  assert.equal((await f.deviceCall(paired.token, 'text_send_claim', {
    intent: job.intent, attempt: job.attempt, request_id: 'hosted-claim-1',
  })).answer.result, 'claimed');
  assert.equal((await f.deviceCall(paired.token, 'text_send_handoff', {
    intent: job.intent, attempt: job.attempt, request_id: 'hosted-handoff-1',
  })).answer.result, 'handed_off');
  const evidence = {
    intent: job.intent, attempt: job.attempt, line: paired.line, phone: paired.phone,
    parts: [{ index: 0, send: 'sent', delivery: false }],
  };
  const settled = await f.deviceCall(paired.token, 'text_send_settle', {
    intent: job.intent, attempt: job.attempt, evidence: JSON.stringify(evidence), request_id: 'hosted-settle-1',
  });
  assert.equal(settled.answer.result, 'settled', JSON.stringify(settled.answer));
  assert.equal(settled.answer.state, 'sent');
  assert.equal((await f.deviceCall(paired.token, 'text_send_disposition', {
    intent: job.intent, attempt: job.attempt,
  })).answer.result, 'retired');

  // An adopted but unclaimed attempt crosses the window and closes not_sent with its payload scrubbed.
  const secondPreview = await f.ownerCall('text_send_preview', { origin: 'conversation', thread, line: paired.line });
  const secondChoice = (secondPreview.answer.choices as { to: string; line: string; phone: string; sender_binding: string; revision: string }[])[0]!;
  assert.equal((await f.ownerCall('text_send', {
    request_id: 'hosted-phone-approval-2', intent: 'hostedphoneintent2', line: paired.line, phone: secondChoice.phone,
    sender_binding: secondChoice.sender_binding, origin: 'conversation', thread, revision: secondChoice.revision,
    to: secondChoice.to, text: 'This one will expire.', confirm: true,
  })).answer.result, 'accepted');
  const pending2 = await f.deviceCall(paired.token, 'text_send_pending', {});
  const job2 = (pending2.answer.jobs as { intent: string; attempt: string }[]).find((one) => one.intent === 'hostedphoneintent2');
  assert.ok(job2);
  assert.equal((await f.deviceCall(paired.token, 'text_send_reserve', {
    intent: job2.intent, attempt: job2.attempt, request_id: 'hosted-reserve-2',
  })).answer.result, 'reserved');
  const read2 = await f.deviceCall(paired.token, 'text_send_read', { intent: job2.intent, attempt: job2.attempt });
  assert.equal(read2.answer.result, 'read');
  const ack2 = await acknowledgeSmsJob(read2.answer.job);
  assert.ok(ack2);
  assert.equal((await f.deviceCall(paired.token, 'text_send_ack', {
    intent: job2.intent, attempt: job2.attempt, digest: ack2.digest, request_id: 'hosted-ack-2',
  })).answer.result, 'adopted');
  await f.db.prepare('UPDATE effects_sms_outbox SET approval_elapsed_ms = approval_elapsed_ms - ? WHERE intent = ?')
    .bind(SMS_PICKUP_WINDOW_MS, 'hostedphoneintent2').run();
  assert.equal((await f.deviceCall(paired.token, 'text_send_disposition', {
    intent: job2.intent, attempt: job2.attempt,
  })).answer.result, 'retired');
  const closed = await f.ownerCall('text_send_status', { intent: 'hostedphoneintent2' });
  assert.equal(closed.answer.result, 'found');
  assert.equal((closed.answer.status as { state: string }).state, 'not_sent');
  assert.deepEqual((await f.db.prepare('SELECT payload, job FROM effects_sms_attempts WHERE intent = ?').bind('hostedphoneintent2').all()).results,
    [{ payload: null, job: null }]);
});
