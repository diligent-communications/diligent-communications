import assert from 'node:assert/strict';
import { test } from 'node:test';
import { acknowledgeSmsJob, SMS_PICKUP_WINDOW_MS } from '../../../contracts/sms-send.ts';
import { TEXT_ACTION_LIMIT } from '../../effects/src/text-actions.ts';
import { madeUp, startInstall } from './helpers/local-install.ts';
import { opensAsPdf, testPdf } from './helpers/pdf.ts';
import { post, screen } from './helpers/ways.ts';

const assemblyEntry = 'modules/host/test/helpers/assembly-sms-entry.ts';
const recipient = '+13605550131';

type FixturePdf = ReturnType<typeof testPdf>;

function pdfOfSize(name: string, size: number, fill = 'a'): FixturePdf {
  for (let count = Math.max(1, size - 1_000); count <= size; count++) {
    const pdf = testPdf(name, [fill.repeat(count)]);
    if (pdf.size === size) return pdf;
    if (pdf.size > size) break;
  }
  throw new Error(`No valid PDF of ${size} bytes for ${name}.`);
}

function attachmentsJson(files: FixturePdf[]): string {
  return JSON.stringify(files.map(({ name, digest, data, size }) => ({
    name, mime: 'application/pdf', size, digest, data,
  })));
}

async function startContractHost() {
  const install = await startInstall({ testEntry: assemblyEntry });
  const owner = screen(install);
  const password = madeUp('password');
  assert.equal((await owner.call('password_set', { code: install.setupCode, password })).result, 'set');
  const db = await install.database();
  await db.prepare('CREATE TABLE assembly_sms_clock (epoch TEXT NOT NULL, elapsed INTEGER NOT NULL) STRICT').run();
  await db.prepare("INSERT INTO assembly_sms_clock VALUES ('contractepoch', 0)").run();
  const started = await owner.call('capture_pair_start', { name: 'Contract phone', kind: 'phone' });
  assert.equal(started.result, 'pair_this');
  const { answer: paired } = await post(install, 'capture_pair_finish', { code: started.code });
  assert.equal(paired.result, 'paired');
  const line = String(paired.line);
  const phone = screen(install, String(paired.token));
  const happened_at = new Date(Date.now() - 1_000).toISOString();
  assert.equal((await phone.call('text_add', {
    line, provider_id: 'contract-source-01', thread: 'contract-thread', via: 'sms', direction: 'in',
    happened_at, with: recipient, sender: recipient, words: 'Please send the invented near-limit plans.', attachments: 0,
  })).result, 'added');
  const preview = await owner.call('text_send_preview', { origin: 'conversation', thread: 'contract-thread', line });
  assert.equal(preview.result, 'eligible');
  const choice = (preview.choices as { to: string; line: string; phone: string; sender_binding: string; revision: string }[])[0]!;
  const mount = { origin: preview.origin, key: preview.key, sourceLine: preview.sourceLine };
  const cookie = Array.from(owner.cookies, ([name, value]) => `${name}=${value}`).join('; ');
  const view = (await post(install, 'text_send_status', { intent: 'contractbase1' }, {
    cookie, 'x-diligent-view-session': 'read',
  })).response.headers.get('x-diligent-view-session');
  assert.ok(view);
  const inspect = async (approval: object, purpose: string, observed?: object) =>
    (await post(install, 'local_sms_inspect', { proof: JSON.stringify({ approval, purpose, observed, mount }) },
      { cookie, 'x-diligent-view-session': view })).answer;
  return { install, owner, db, phone, line, choice, mount, cookie, view, inspect };
}

test('ordinary inspect and replacement carry near-limit PDFs within the request size contract', async (t) => {
  const f = await startContractHost();
  t.after(() => f.install.close());
  const { owner, phone, line, choice, cookie, view, inspect } = f;
  const near = [pdfOfSize('north-nearly-max.pdf', 16_384, 'n'), pdfOfSize('south-nearly-max.pdf', 16_384, 's')];
  const attachments = attachmentsJson(near);
  assert.ok(attachments.length <= 44_800);

  const base = {
    origin: 'conversation', thread: 'contract-thread', line, phone: choice.phone,
    sender_binding: choice.sender_binding, to: choice.to, revision: choice.revision,
  };
  const earlier = {
    ...base, request_id: 'contract-base-1', intent: 'contractbase1', text: 'First fictional plan.', confirm: true,
  };
  assert.equal((await owner.call('text_send', earlier)).result, 'accepted');
  await f.db.prepare('UPDATE assembly_sms_clock SET elapsed = ?').bind(SMS_PICKUP_WINDOW_MS).run();
  const expired = await owner.call('text_send_status', { intent: earlier.intent });
  assert.equal((expired.status as { state: string }).state, 'expired');
  const earlierInspect = await inspect(earlier, 'status', expired);
  assert.equal(earlierInspect.result, 'verified', JSON.stringify(earlierInspect));
  const source = earlierInspect.source;
  assert.ok(source);

  const replacement = {
    ...base, request_id: 'contract-limit-2', intent: 'contractlimit2', replaces: earlier.intent,
    text: 'The near-limit plans are attached.', confirm: true, attachments,
  };
  const evidence = {
    session: view, scope: f.mount, approval: earlier, input: replacement, observed: expired,
    source, choice, draft: { version: 'contract-draft-1', text: replacement.text },
  };
  const replaced = await post(f.install, 'local_sms_replace', {
    request_id: replacement.request_id, proof: JSON.stringify(evidence),
  }, { cookie, 'x-diligent-view-session': view });
  assert.equal(replaced.answer.result, 'accepted', JSON.stringify(replaced.answer));

  const observed = await owner.call('text_send_status', { intent: replacement.intent });
  assert.equal((observed.status as { state: string }).state, 'queued');
  const inspected = await inspect(replacement, 'status', observed);
  assert.equal(inspected.result, 'verified', JSON.stringify(inspected));

  const pending = await phone.call('text_send_pending', {});
  const job = (pending.jobs as { intent: string; attempt: string; accepted_at: string }[])
    .find((one) => one.intent === replacement.intent);
  assert.ok(job);
  const reserveAnswer = await phone.call('text_send_reserve', {
    intent: job.intent, attempt: job.attempt, request_id: 'contract-reserve-limit-1',
  });
  assert.equal(reserveAnswer.result, 'reserved', JSON.stringify(reserveAnswer));
  const read = await phone.call('text_send_read', { intent: job.intent, attempt: job.attempt });
  assert.equal(read.result, 'read', JSON.stringify(read));
  const reserved = read.job as { expires_at: string; parts: ({ name: string; size: number; digest: string } | string)[] };
  assert.equal(Date.parse(reserved.expires_at) - Date.parse(job.accepted_at), SMS_PICKUP_WINDOW_MS);
  const files = reserved.parts.filter((part): part is { name: string; size: number; digest: string } => typeof part !== 'string');
  assert.deepEqual(files.map(({ name, size, digest }) => [name, size, digest]),
    near.map(({ name, size, digest }) => [name, size, digest]));
});

test('an adopted or reserved but unclaimed job crosses expiry, retires, and cannot hand off', async (t) => {
  const f = await startContractHost();
  t.after(() => f.install.close());
  const { owner, db, phone, line, choice } = f;
  const base = {
    origin: 'conversation', thread: 'contract-thread', line, phone: choice.phone,
    sender_binding: choice.sender_binding, to: choice.to, revision: choice.revision,
  };
  const approve = async (id: string) => {
    const input = { ...base, request_id: `request-${id}`, intent: id, text: `Fictional text ${id}.`, confirm: true };
    assert.equal((await owner.call('text_send', input)).result, 'accepted');
    return input;
  };

  // Adopted (acknowledged) but never claimed.
  const adopted = await approve('contractadopted1');
  const pending1 = await phone.call('text_send_pending', {});
  const job1 = (pending1.jobs as { intent: string; attempt: string }[]).find((one) => one.intent === adopted.intent)!;
  assert.equal((await phone.call('text_send_reserve', {
    intent: job1.intent, attempt: job1.attempt, request_id: 'contract-adopted-reserve',
  })).result, 'reserved');
  const read1 = await phone.call('text_send_read', { intent: job1.intent, attempt: job1.attempt });
  assert.equal(read1.result, 'read');
  const ack1 = await acknowledgeSmsJob(read1.job);
  assert.ok(ack1);
  assert.equal((await phone.call('text_send_ack', {
    intent: job1.intent, attempt: job1.attempt, digest: ack1.digest, request_id: 'contract-adopted-ack',
  })).result, 'adopted');
  await db.prepare('UPDATE assembly_sms_clock SET elapsed = ?').bind(SMS_PICKUP_WINDOW_MS).run();
  const sending = await owner.call('text_send_status', { intent: adopted.intent });
  assert.equal((sending.status as { state: string }).state, 'sending');
  assert.equal((sending.approval_closure as { reason: string }).reason, 'elapsed');
  assert.equal((await phone.call('text_send_disposition', {
    intent: job1.intent, attempt: job1.attempt,
  })).result, 'retired');
  const closed1 = await owner.call('text_send_status', { intent: adopted.intent });
  assert.equal((closed1.status as { state: string }).state, 'not_sent');
  assert.equal((closed1.status as { receipt: { parts: string } }).receipt.parts, 'not_submitted');
  assert.equal((await phone.call('text_send_handoff', {
    intent: job1.intent, attempt: job1.attempt, request_id: 'contract-adopted-handoff',
  })).result, 'refused');

  // Reserved (not acknowledged) and expired.
  const reserved = await approve('contractreserved2');
  const pending2 = await phone.call('text_send_pending', {});
  const job2 = (pending2.jobs as { intent: string; attempt: string }[]).find((one) => one.intent === reserved.intent)!;
  assert.equal((await phone.call('text_send_reserve', {
    intent: job2.intent, attempt: job2.attempt, request_id: 'contract-reserved-reserve',
  })).result, 'reserved');
  await db.prepare('UPDATE assembly_sms_clock SET elapsed = ?').bind(2 * SMS_PICKUP_WINDOW_MS).run();
  assert.equal((await phone.call('text_send_disposition', {
    intent: job2.intent, attempt: job2.attempt,
  })).result, 'retired');
  const closed2 = await owner.call('text_send_status', { intent: reserved.intent });
  assert.equal((closed2.status as { state: string }).state, 'expired');
  assert.equal((await phone.call('text_send_handoff', {
    intent: job2.intent, attempt: job2.attempt, request_id: 'contract-reserved-handoff',
  })).result, 'refused');

  // A broken timing epoch also closes an adopted but unclaimed attempt rather than leaving it stuck.
  await db.prepare("UPDATE assembly_sms_clock SET epoch = 'timingepoch', elapsed = 0").run();
  const timing = await approve('contracttiming3');
  const pending3 = await phone.call('text_send_pending', {});
  const job3 = (pending3.jobs as { intent: string; attempt: string }[]).find((one) => one.intent === timing.intent)!;
  assert.equal((await phone.call('text_send_reserve', {
    intent: job3.intent, attempt: job3.attempt, request_id: 'contract-timing-reserve',
  })).result, 'reserved');
  const read3 = await phone.call('text_send_read', { intent: job3.intent, attempt: job3.attempt });
  assert.equal(read3.result, 'read');
  const ack3 = await acknowledgeSmsJob(read3.job);
  assert.ok(ack3);
  assert.equal((await phone.call('text_send_ack', {
    intent: job3.intent, attempt: job3.attempt, digest: ack3.digest, request_id: 'contract-timing-ack',
  })).result, 'adopted');
  await db.prepare("UPDATE assembly_sms_clock SET epoch = 'brokentiming', elapsed = 0").run();
  assert.equal((await phone.call('text_send_disposition', {
    intent: job3.intent, attempt: job3.attempt,
  })).result, 'retired');
  const closedTiming = await owner.call('text_send_status', { intent: timing.intent });
  assert.equal((closedTiming.status as { state: string }).state, 'not_sent');
  assert.deepEqual(((await phone.call('text_send_pending', {})).jobs as unknown[]).length, 0);
});

test('text_action_prepare needs one exact choice, checks content, and caps active proposals only', async (t) => {
  const f = await startContractHost();
  t.after(() => f.install.close());
  const { install, owner, db, phone, line } = f;

  // Two paired lines make an omitted line ambiguous, so it is not silently chosen.
  const secondStart = await owner.call('capture_pair_start', { name: 'Second contract phone', kind: 'phone' });
  const { answer: secondPaired } = await post(install, 'capture_pair_finish', { code: secondStart.code });
  assert.equal(secondPaired.result, 'paired');
  const addedCall = await phone.call('call_add', {
    line, provider_id: 'contract-call-01', happened_at: new Date(Date.now() - 1_000).toISOString(),
    direction: 'in', via: 'missed', number: recipient,
  });
  assert.equal(addedCall.result, 'added', JSON.stringify(addedCall));
  const ambiguous = await owner.call('text_action_prepare', {
    origin: 'call', call: String(addedCall.message), to: recipient, text: 'Which line?',
  });
  assert.equal(ambiguous.result, 'group', JSON.stringify(ambiguous));

  // A second verified recipient (captured + saved number) also refuses until chosen.
  const at = new Date().toISOString();
  await db.prepare(`INSERT INTO brief_matters (id, version, kind, lane, title, next_action, owed_by, summary, latest_update, timing, state, main_action, notes, set_by_you, made_at)
    VALUES ('contractmatter1', 1, 'reply', 'Fixture', 'Reply to the contract call', '', '', '', '', '', 'open', 'reply', '', '[]', ?)`).bind(at).run();
  await db.prepare("INSERT INTO people (id, name, confirmed, made_at) VALUES ('contractperson1', 'Alex Example', 'yes', ?)").bind(at).run();
  await db.prepare(`INSERT INTO links (id, kind, matter, message, person, state, made_by, made_at, quote)
    VALUES ('contractcalllink1', 'message', 'contractmatter1', ?, NULL, 'active', 'you', ?, '')`).bind(String(addedCall.message), at).run();
  await db.prepare(`INSERT INTO links (id, kind, matter, message, person, state, made_by, made_at, quote)
    VALUES ('contractpersonlink1', 'person', 'contractmatter1', NULL, 'contractperson1', 'active', 'you', ?, NULL)`).bind(at).run();
  const savedNumber = '+13605550132';
  assert.equal((await owner.call('person_reach_add', { person: 'contractperson1', value: savedNumber })).result, 'added');
  const ambiguousRecipient = await owner.call('text_action_prepare', {
    origin: 'call', call: String(addedCall.message), matter: 'contractmatter1', line, text: 'Which recipient?',
  });
  assert.equal(ambiguousRecipient.result, 'group', JSON.stringify(ambiguousRecipient));

  // The declared digest must be the bytes, and words alone may not be blank.
  const pdf = pdfOfSize('proposal.pdf', 1_024);
  const wrongDigest = JSON.stringify([{
    name: pdf.name, mime: 'application/pdf', size: pdf.size, digest: '0'.repeat(64), data: pdf.data,
  }]);
  assert.equal((await owner.call('text_action_prepare', {
    origin: 'conversation', line, thread: 'contract-thread', text: 'Text.', attachments: wrongDigest,
  })).result, 'attachments_refused');
  assert.equal((await owner.call('text_action_prepare', {
    origin: 'conversation', line, thread: 'contract-thread', text: '   ',
  })).result, 'missing');

  // Fill the active cap.
  const made: { action: string; digest: string }[] = [];
  for (let index = 0; index < TEXT_ACTION_LIMIT; index++) {
    const prepared = await owner.call('text_action_prepare', {
      origin: 'conversation', line, thread: 'contract-thread', text: `Fictional proposal ${index}.`,
    });
    assert.equal(prepared.result, 'prepared', JSON.stringify(prepared));
    made.push({ action: String(prepared.action), digest: String(prepared.digest) });
  }
  assert.equal((await owner.call('text_action_prepare', {
    origin: 'conversation', line, thread: 'contract-thread', text: 'One too many.',
  })).result, 'too_many');

  // Deciding two frees active capacity while keeping their history. Expiring one
  // of those decided proposals does not delete its record or count it as active.
  assert.equal((await owner.call('text_action_decide', {
    action: made[0]!.action, digest: made[0]!.digest, decision: 'deny',
  })).result, 'denied');
  assert.equal((await owner.call('text_action_decide', {
    action: made[1]!.action, digest: made[1]!.digest, decision: 'deny',
  })).result, 'denied');
  await db.prepare("UPDATE effects_text_actions SET expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?")
    .bind(made[0]!.action).run();
  const fresh = await owner.call('text_action_prepare', {
    origin: 'conversation', line, thread: 'contract-thread', text: 'Fresh proposal after decisions.',
  });
  assert.equal(fresh.result, 'prepared', JSON.stringify(fresh));
  assert.deepEqual((await db.prepare('SELECT decision FROM effects_text_actions WHERE id IN (?, ?) ORDER BY id')
    .bind(made[0]!.action, made[1]!.action).all()).results,
  [made[0]!.action, made[1]!.action].sort().map(() => ({ decision: 'denied' })));

  // The owner reviews the exact words and file identities that the decision accepts.
  const reviewed = await owner.call('text_action_prepare', {
    origin: 'conversation', line, thread: 'contract-thread', text: 'The reviewed plan is attached.',
    attachments: JSON.stringify([{
      name: pdf.name, mime: 'application/pdf', size: pdf.size, digest: pdf.digest, data: pdf.data,
    }]),
  });
  assert.equal(reviewed.result, 'prepared', JSON.stringify(reviewed));
  const shown = await owner.call('text_action_get', { action: String(reviewed.action) });
  assert.equal(shown.result, 'action');
  assert.equal(shown.text, 'The reviewed plan is attached.');
  assert.deepEqual(shown.attachments, [{ name: pdf.name, mime: 'application/pdf', size: pdf.size, digest: pdf.digest }]);
  const decided = await owner.call('text_action_decide', {
    action: String(reviewed.action), digest: String(reviewed.digest), decision: 'approve',
  });
  assert.equal(decided.result, 'accepted', JSON.stringify(decided));
  const approvedIntent = (decided.status as { intent: string }).intent;
  const pending = await phone.call('text_send_pending', {});
  const job = (pending.jobs as { intent: string; attempt: string }[]).find((one) => one.intent === approvedIntent);
  assert.ok(job);
  assert.equal((await phone.call('text_send_reserve', {
    intent: job.intent, attempt: job.attempt, request_id: 'proposal-reserve-1',
  })).result, 'reserved');
  const read = await phone.call('text_send_read', { intent: job.intent, attempt: job.attempt });
  assert.equal(read.result, 'read', JSON.stringify(read));
  const parts = (read.job as { parts: (string | { name: string; size: number; digest: string })[] }).parts;
  assert.equal(parts[0], 'The reviewed plan is attached.');
  assert.deepEqual(parts.slice(1), [{ name: pdf.name, mime: 'application/pdf', size: pdf.size, digest: pdf.digest, data: pdf.data }]);
});

test('a kept handoff replay is refused and cannot authorize another handoff', async (t) => {
  const f = await startContractHost();
  t.after(() => f.install.close());
  const { owner, db, phone, line, choice } = f;
  const approval = {
    origin: 'conversation', thread: 'contract-thread', line, phone: choice.phone,
    sender_binding: choice.sender_binding, to: choice.to, revision: choice.revision,
    request_id: 'kept-approval-1', intent: 'keptintent1', text: 'Kept handoff text.', confirm: true,
  };
  assert.equal((await owner.call('text_send', approval)).result, 'accepted');
  const pending = await phone.call('text_send_pending', {});
  const job = (pending.jobs as { intent: string; attempt: string }[]).find((one) => one.intent === approval.intent)!;
  assert.equal((await phone.call('text_send_reserve', {
    intent: job.intent, attempt: job.attempt, request_id: 'kept-reserve-1',
  })).result, 'reserved');
  const read = await phone.call('text_send_read', { intent: job.intent, attempt: job.attempt });
  assert.equal(read.result, 'read');
  const ack = await acknowledgeSmsJob(read.job);
  assert.ok(ack);
  assert.equal((await phone.call('text_send_ack', {
    intent: job.intent, attempt: job.attempt, digest: ack.digest, request_id: 'kept-ack-1',
  })).result, 'adopted');
  assert.equal((await phone.call('text_send_claim', {
    intent: job.intent, attempt: job.attempt, request_id: 'kept-claim-1',
  })).result, 'claimed');
  const handoff = { intent: job.intent, attempt: job.attempt, request_id: 'kept-handoff-1' };
  assert.equal((await phone.call('text_send_handoff', handoff)).result, 'handed_off');

  // The retained answer for the same request is explicitly non-actionable.
  const replay = await phone.call('text_send_handoff', handoff);
  assert.equal(replay.result, 'refused', JSON.stringify(replay));
  assert.match(String(replay.description), /already recorded/i);
  assert.deepEqual((await db.prepare("SELECT COUNT(*) AS n FROM activity WHERE operation = 'text_send_handoff'").all()).results,
    [{ n: 1 }]);
  assert.deepEqual((await db.prepare('SELECT handed_off FROM effects_sms_attempts WHERE intent = ?').bind(approval.intent).all()).results,
    [{ handed_off: 1 }]);
  assert.deepEqual((await db.prepare('SELECT COUNT(*) AS n FROM effects_sms_outbox').all()).results, [{ n: 1 }]);
  assert.equal((await owner.call('text_send_status', { intent: approval.intent })).result, 'found');
  assert.equal((await owner.call('text_send_attempt_status', { intent: approval.intent })).result, 'found');
});

test('a full predecessor with near-limit PDFs can be replaced with another near-limit PDF set', async (t) => {
  const f = await startContractHost();
  t.after(() => f.install.close());
  const { owner, db, phone, line, choice, cookie, view, inspect } = f;
  const oldSet = [pdfOfSize('old-north.pdf', 16_384, 'o'), pdfOfSize('old-south.pdf', 16_384, 'p')];
  const newSet = [pdfOfSize('new-north.pdf', 16_384, 'n'), pdfOfSize('new-south.pdf', 16_384, 's')];
  const oldAttachments = attachmentsJson(oldSet);
  const newAttachments = attachmentsJson(newSet);
  assert.ok(oldAttachments.length <= 44_800 && newAttachments.length <= 44_800);
  assert.notEqual(oldAttachments, newAttachments);

  const base = {
    origin: 'conversation', thread: 'contract-thread', line, phone: choice.phone,
    sender_binding: choice.sender_binding, to: choice.to, revision: choice.revision,
  };
  const earlier = {
    ...base, request_id: 'full-old-1', intent: 'fullold1', text: 'Old near-limit plans.',
    confirm: true, attachments: oldAttachments,
  };
  assert.equal((await owner.call('text_send', earlier)).result, 'accepted');
  const queued = await owner.call('text_send_status', { intent: earlier.intent });
  assert.equal((queued.status as { state: string }).state, 'queued');
  await db.prepare('UPDATE assembly_sms_clock SET elapsed = ?').bind(SMS_PICKUP_WINDOW_MS).run();
  const expired = await owner.call('text_send_status', { intent: earlier.intent });
  assert.equal((expired.status as { state: string }).state, 'expired');
  const inspectedEarlier = await inspect(earlier, 'status', expired);
  assert.equal(inspectedEarlier.result, 'verified', JSON.stringify(inspectedEarlier));
  const source = inspectedEarlier.source;

  const replacement = {
    ...base, request_id: 'full-new-2', intent: 'fullnew2', replaces: earlier.intent,
    text: 'New near-limit plans.', confirm: true, attachments: newAttachments,
  };
  const evidenceFor = (approval: object, observed: object, input = replacement) => ({
    session: view, scope: f.mount, approval, input, observed, source, choice,
    draft: { version: 'full-draft-1', text: input.text },
  });
  const replace = (approval: object, observed: object, input = replacement) =>
    post(f.install, 'local_sms_replace', {
      request_id: input.request_id,
      proof: JSON.stringify(evidenceFor(approval, observed, input)),
    }, { cookie, 'x-diligent-view-session': view });

  // A stale or mismatched prior identity is refused without recording a new approval.
  const wrongIdentity = await replace({ intent: earlier.intent, request_id: 'wrong-request-id-1' }, expired,
    { ...replacement, request_id: 'full-wrong-2' });
  assert.equal(wrongIdentity.answer.result, 'refused', JSON.stringify(wrongIdentity.answer));
  assert.match(String((wrongIdentity.answer as { description?: string }).description), /previous approval changed/i);
  const staleObserved = await replace({ intent: earlier.intent, request_id: earlier.request_id }, queued,
    { ...replacement, request_id: 'full-stale-2' });
  assert.equal(staleObserved.answer.result, 'refused', JSON.stringify(staleObserved.answer));
  assert.match(String((staleObserved.answer as { description?: string }).description), /previous approval changed/i);
  assert.deepEqual((await db.prepare('SELECT COUNT(*) AS n FROM effects_sms_outbox WHERE intent = ?').bind(replacement.intent).all()).results,
    [{ n: 0 }]);

  // The predecessor is identified by its existing durable identity; only the new
  // bytes travel in the replacement body, under the 65,536-byte Host cap.
  const compact = { intent: earlier.intent, request_id: earlier.request_id };
  const compactEvidence = evidenceFor(compact, expired);
  const compactProof = JSON.stringify(compactEvidence);
  assert.ok(Buffer.byteLength(JSON.stringify({ request_id: replacement.request_id, proof: compactProof })) < 65_536);
  const replaced = await replace(compact, expired);
  assert.equal(replaced.answer.result, 'accepted', JSON.stringify(replaced.answer));
  const disposition = await post(f.install, 'local_sms_inspect', {
    proof: JSON.stringify({ purpose: 'disposition', request: { request_id: replacement.request_id, proof: compactProof } }),
  }, { cookie, 'x-diligent-view-session': view });
  assert.equal(disposition.answer.result, 'verified', JSON.stringify(disposition.answer));
  assert.equal((disposition.answer.kept as { result: string }).result, 'accepted');
  const newStatus = await owner.call('text_send_status', { intent: replacement.intent });
  assert.equal((newStatus.status as { state: string }).state, 'queued');
  assert.equal(Date.parse((newStatus.status as { expires_at: string }).expires_at) -
    Date.parse((newStatus.status as { accepted_at: string }).accepted_at), SMS_PICKUP_WINDOW_MS);
  assert.equal(((await owner.call('text_send_status', { intent: earlier.intent })).status as { state: string }).state, 'expired');

  const pending = await phone.call('text_send_pending', {});
  const job = (pending.jobs as { intent: string; attempt: string }[]).find((one) => one.intent === replacement.intent);
  assert.ok(job);
  assert.equal((await phone.call('text_send_reserve', {
    intent: job.intent, attempt: job.attempt, request_id: 'full-reserve-2',
  })).result, 'reserved');
  const read = await phone.call('text_send_read', { intent: job.intent, attempt: job.attempt });
  assert.equal(read.result, 'read', JSON.stringify(read));
  const parts = (read.job as { parts: (string | { name: string; size: number; digest: string; data: string })[] }).parts;
  assert.equal(parts[0], replacement.text);
  const files = parts.slice(1) as { name: string; size: number; digest: string; data: string }[];
  assert.deepEqual(files.map(({ name, size, digest }) => [name, size, digest]),
    newSet.map(({ name, size, digest }) => [name, size, digest]));
  for (let index = 0; index < files.length; index++) {
    const bytes = Buffer.from(files[index]!.data, 'base64url');
    assert.ok(bytes.equals(Buffer.from(newSet[index]!.bytes)));
    assert.ok(opensAsPdf(bytes));
  }
});

test('pending lists a waiting text and the hosted production entry enables paired phone work', async (t) => {
  const f = await startContractHost();
  t.after(() => f.install.close());
  const { owner, phone, line, choice } = f;
  const approval = {
    origin: 'conversation', thread: 'contract-thread', line, phone: choice.phone,
    sender_binding: choice.sender_binding, to: choice.to, revision: choice.revision,
    request_id: 'pending-approval-1', intent: 'pendingintent1', text: 'Fictional pending text.', confirm: true,
  };
  assert.equal((await owner.call('text_send', approval)).result, 'accepted');
  const listed = await phone.call('text_send_pending', {});
  assert.equal(listed.result, 'listed', JSON.stringify(listed));
  assert.equal((listed.jobs as { intent: string }[]).some((job) => job.intent === approval.intent), true);

  const ordinary = await startInstall();
  t.after(() => ordinary.close());
  const ordinaryOwner = screen(ordinary);
  assert.equal((await ordinaryOwner.call('password_set', { code: ordinary.setupCode, password: madeUp('password') })).result, 'set');
  const started = await ordinaryOwner.call('capture_pair_start', { name: 'Ordinary Host phone', kind: 'phone' });
  assert.equal(started.result, 'pair_this');
  const { answer: paired } = await post(ordinary, 'capture_pair_finish', { code: started.code });
  assert.equal(paired.result, 'paired');
  const ordinaryPhone = screen(ordinary, String(paired.token));
  const ordinaryPending = await ordinaryPhone.call('text_send_pending', {});
  assert.equal(ordinaryPending.result, 'listed', JSON.stringify(ordinaryPending));
  assert.deepEqual(ordinaryPending.jobs, []);
  // Simulator-only operations stay off the production entry.
  assert.equal((await ordinaryOwner.call('local_sms_inspect', { proof: '{}' })).result, 'not_allowed');
});

test('overlapping conversation proposals stay with their captured line and one phone takes its job', async (t) => {
  const f = await startContractHost();
  t.after(() => f.install.close());
  const { install, owner, phone: phoneA, line: lineA } = f;
  const secondStart = await owner.call('capture_pair_start', { name: 'Second overlap phone', kind: 'phone' });
  const { answer: secondPaired } = await post(install, 'capture_pair_finish', { code: secondStart.code });
  assert.equal(secondPaired.result, 'paired');
  const lineB = String(secondPaired.line);
  const phoneB = screen(install, String(secondPaired.token));
  const thread = 'overlap-thread';
  const happened_at = new Date(Date.now() - 1_000).toISOString();
  for (const [dev, line, pid] of [[phoneA, lineA, 'overlap-source-a'], [phoneB, lineB, 'overlap-source-b']] as const) {
    const added = await dev.call('text_add', {
      line, provider_id: pid, thread, via: 'sms', direction: 'in', happened_at,
      with: recipient, sender: recipient, words: `Message on ${line}`, attachments: 0,
    });
    assert.equal(added.result, 'added', JSON.stringify(added));
  }
  const created = await owner.call('agent_create', { name: 'Overlap proposer', level: 'prepare' });
  assert.equal(created.result, 'created');
  const agent = screen(install, String(created.token));
  const preparedA = await agent.call('text_action_prepare', {
    origin: 'conversation', line: lineA, thread, text: 'Reply from line A.',
  });
  const preparedB = await agent.call('text_action_prepare', {
    origin: 'conversation', line: lineB, thread, text: 'Reply from line B.',
  });
  assert.equal(preparedA.result, 'prepared', JSON.stringify(preparedA));
  assert.equal(preparedB.result, 'prepared', JSON.stringify(preparedB));
  const listed = await owner.call('text_action_list', {});
  const actions = listed.actions as { action: string; line: string; thread: string }[];
  assert.deepEqual(actions.map((one) => [one.action, one.line, one.thread]).sort(),
    [[preparedA.action, lineA, thread], [preparedB.action, lineB, thread]].sort());
  const gotA = await owner.call('text_action_get', { action: String(preparedA.action) });
  const gotB = await owner.call('text_action_get', { action: String(preparedB.action) });
  assert.deepEqual([gotA.text, gotA.line], ['Reply from line A.', lineA]);
  assert.deepEqual([gotB.text, gotB.line], ['Reply from line B.', lineB]);

  const decided = await owner.call('text_action_decide', {
    action: String(preparedA.action), digest: String(preparedA.digest), decision: 'approve',
  });
  assert.equal(decided.result, 'accepted', JSON.stringify(decided));
  const intent = String((decided.status as { intent: string }).intent);
  const pendingA = await phoneA.call('text_send_pending', {});
  const pendingB = await phoneB.call('text_send_pending', {});
  assert.equal((pendingA.jobs as { intent: string }[]).some((job) => job.intent === intent), true);
  assert.equal((pendingB.jobs as { intent: string }[]).some((job) => job.intent === intent), false);
  const job = (pendingA.jobs as { intent: string; attempt: string }[]).find((one) => one.intent === intent)!;
  assert.equal((await phoneA.call('text_send_reserve', {
    intent: job.intent, attempt: job.attempt, request_id: 'overlap-reserve-a',
  })).result, 'reserved');
  const read = await phoneA.call('text_send_read', { intent: job.intent, attempt: job.attempt });
  assert.equal(read.result, 'read');
  assert.equal((read.job as { line: string }).line, lineA);

  // A call proposal may explicitly choose another paired outgoing line.
  const call = await phoneA.call('call_add', {
    line: lineA, provider_id: 'overlap-call-1', happened_at, direction: 'in', via: 'missed', number: recipient,
  });
  assert.equal(call.result, 'added', JSON.stringify(call));
  const callProposal = await agent.call('text_action_prepare', {
    origin: 'call', call: String(call.message), line: lineB, text: 'Call reply on line B.',
  });
  assert.equal(callProposal.result, 'prepared', JSON.stringify(callProposal));
  const callShown = await owner.call('text_action_get', { action: String(callProposal.action) });
  assert.equal(callShown.line, lineB);
  assert.equal(callShown.text, 'Call reply on line B.');
});
