import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { BODY_LIMIT, readBody } from '../../modules/host/src/body.ts';
import { SOURCE_LIMITS } from '../source-message.ts';
import { SMS_MAX_FILE_BYTES, SMS_MAX_PARTS, SMS_MAX_TEXT_BYTES, SMS_PICKUP_WINDOW_MS, acknowledgeSmsJob, isSmsIntent, isSameSmsIntent, isSmsPickup, isSmsReceipt, isSmsReservedJob, isSmsStatus, matchesSmsSendingIdentity, observeSmsJournal, observeSmsReceipt, planSmsPreAdoptionStop, planSmsSubmission, reconcileSmsReceipt, reconcileSmsStatus, reserveSmsJob, smsNumberOf, smsPickupForAck } from '../sms-send.ts';
import { isSmsJob, smsJobDigest } from '../sms-send.ts';
import type { SmsJob } from '../sms-send.ts';
import type { SmsAcceptance, SmsAdoptionFence, SmsAttemptLookup, SmsFile, SmsHandoffState, SmsIntent, SmsPickup, SmsPreAdoptionStopPlan, SmsReceipt, SmsReceiptEvidence, SmsSenderRevocation, SmsStatus, SmsStatusTransition, SmsSubmissionJournal } from '../sms-send.ts';

const sendingIdentity = { line: 'line1', phone: 'phone1', sender_binding: 'binding1' };
const intent = {
  ...sendingIdentity,
  id: 'intent1',
  to: '+12025550101',
  text: '  The blue sample is ready.\nThanks! ',
  origin: { kind: 'conversation', thread: 'example:17' },
  revision: 'review1',
} satisfies SmsIntent;

const queued = {
  ...sendingIdentity,
  intent: intent.id,
  accepted_at: '2026-01-02T03:04:05.006Z',
  expires_at: '2026-01-02T03:19:05.006Z',
  at: '2026-01-02T03:04:05.006Z',
  version: 1,
  state: 'queued',
  pickup: null,
  receipt: null,
  conflict: null,
} satisfies SmsStatus;

const pickup = {
  ...sendingIdentity,
  intent: queued.intent,
  attempt: 'attempt1',
  retry_of: null,
  claimed_at: '2026-01-02T03:19:05.004Z',
  adopted_at: '2026-01-02T03:19:05.005Z',
  part_count: 2,
} satisfies SmsPickup;

const late = '2026-01-02T03:25:05Z';
const later = '2026-01-02T03:26:05Z';
const { intent: intentId, line, attempt, phone } = pickup;
const target = { intent: intentId, line, attempt, phone };

function part(index: number, evidence: 'unknown' | 'not_sent' | 'sent' | 'delivered' | 'delivery_first') {
  if (evidence === 'not_sent') {
    return { index, send: evidence, delivery: false } as const;
  }
  return {
    index,
    send: evidence === 'sent' || evidence === 'delivered' ? 'sent' : 'unknown',
    delivery: evidence === 'delivered' || evidence === 'delivery_first',
  } as const;
}

const receipt = { ...target, at: late, parts: [part(0, 'sent'), part(1, 'unknown')] } satisfies SmsReceipt;

function retiredAttempts() {
  type ClosedStatus = Extract<SmsStatus, { state: 'not_sent' }>;
  const saved = new Map<string, string>();
  const find: SmsAttemptLookup = (attempt, version) => {
    const record = saved.get(attempt);
    if (record === undefined) return null;
    const status: ClosedStatus = JSON.parse(record);
    return status.version < version ? status : null;
  };
  return { find, retire: (status: ClosedStatus) => saved.set(status.pickup.attempt, JSON.stringify(status)) };
}

test('an SMS intent binds one canonical number and the exact reviewed words, line, origin and revision', () => {
  const threadless = { ...intent, origin: { kind: 'conversation', message: 'text1' } } satisfies SmsIntent;
  const afterCall = { ...intent, origin: { kind: 'call', matter: 'matter1', call: 'call1' } } satisfies SmsIntent;
  for (const value of [intent, threadless, afterCall, { ...intent, to: '+442079460958', text: '✅\tReady' }]) {
    assert.equal(isSmsIntent(value), true);
  }
  assert.equal(isSameSmsIntent(intent, { ...intent, origin: { ...intent.origin } }), true);
  assert.equal(isSameSmsIntent(threadless, { ...threadless, origin: { ...threadless.origin } }), true);
  assert.equal(isSameSmsIntent(afterCall, { ...afterCall, origin: { ...afterCall.origin } }), true);
  for (const changed of [
    { ...intent, id: 'intent2' }, { ...intent, line: 'line2' }, { ...intent, to: '+12025550102' },
    { ...intent, phone: 'phone2' }, { ...intent, sender_binding: 'binding2' },
    { ...intent, text: intent.text.trim() }, { ...intent, revision: 'review2' },
    { ...intent, origin: { kind: 'conversation', thread: 'example:18' } }, threadless, afterCall,
  ] satisfies SmsIntent[]) {
    assert.equal(isSameSmsIntent(intent, changed), false);
  }
  assert.equal(isSameSmsIntent(afterCall, { ...afterCall, origin: { ...afterCall.origin, call: 'call2' } }), false);
  assert.equal(isSameSmsIntent(afterCall, { ...afterCall, origin: { ...afterCall.origin, matter: 'matter2' } }), false);
  assert.equal(isSameSmsIntent(threadless, { ...threadless, origin: { ...threadless.origin, message: 'text2' } }), false);
});

test('a picture text carries only ordered PDFs, each exact and within the set limits', async () => {
  const smallPdf = (words: string): SmsFile => {
    const bytes = new TextEncoder().encode(`%PDF-1.4\n% ${words}\n1 0 obj\n<<>>\nendobj\n%%EOF\n`);
    return { name: `${words}.pdf`, mime: 'application/pdf', size: bytes.length,
      digest: createHash('sha256').update(bytes).digest('hex'), data: Buffer.from(bytes).toString('base64url') };
  };
  const north = smallPdf('north');
  const south = smallPdf('south');
  const picture = { ...intent, attachments: [north, south] } satisfies SmsIntent;
  assert.equal(isSmsIntent(picture), true);
  // An empty list is left out, not written: an earlier approval keeps its fingerprint.
  assert.equal(isSmsIntent({ ...picture, attachments: [] }), false);
  assert.equal(isSmsIntent({ ...intent, text: '', attachments: [north] }), true);
  assert.equal(isSmsIntent({ ...intent, text: '' }), false);
  for (const bad of [
    { ...north, mime: 'image/png' },
    { ...north, size: north.size + 1 },
    { ...north, digest: 'nothex' },
    { ...north, name: 'bad\nname.pdf' },
    { ...north, data: `${north.data}A` },
    { ...north, size: 9, data: Buffer.from('not a pdf').toString('base64url') },
    { ...north, size: 16_385 },
  ]) {
    assert.equal(isSmsIntent({ ...intent, attachments: [bad] }), false, JSON.stringify(bad).slice(0, 80));
  }
  assert.equal(isSmsIntent({ ...intent, attachments: [north, south, north] }), false);
  assert.equal(isSameSmsIntent(picture, { ...picture }), true);
  assert.equal(isSameSmsIntent(picture, { ...picture, attachments: [south, north] }), false);
  assert.equal(isSameSmsIntent(picture, { ...picture, attachments: [north] }), false);

  const fence: SmsAdoptionFence = { ...sendingIdentity, intent: picture.id, accepted_at: queued.accepted_at, stop: null };
  const job = reserveSmsJob(picture, { fence, status: queued }, 'paired1', '2026-01-02T03:05:00Z', [picture.text]);
  assert.ok(job);
  assert.equal(isSmsReservedJob(job), true);
  assert.deepEqual(job.parts, [picture.text, north, south]);
  assert.equal(isSmsReservedJob(JSON.parse(JSON.stringify(job))), true);
  // The words come first, and a file saved after one is not words again.
  assert.equal(isSmsReservedJob({ ...job, parts: [north, picture.text] }), false);
  assert.equal(isSmsReservedJob({ ...job, parts: [picture.text, north, { ...south, mime: 'image/png' }] }), false);
  const [ack, changedAck] = await Promise.all([acknowledgeSmsJob(job),
    acknowledgeSmsJob({ ...job, parts: [picture.text, south, north] })]);
  assert.ok(ack && changedAck);
  assert.notEqual(ack.digest, changedAck.digest);
});


test('the verified sender binding survives acceptance, adoption and restart without retargeting unused work', () => {
  const { sender_binding: _missing, ...unbound } = intent;
  assert.equal(isSmsIntent(unbound), false);
  assert.ok(isSmsIntent(intent));
  assert.ok(matchesSmsSendingIdentity(intent, sendingIdentity));

  const { adopted_at: _unconfirmed, ...claim } = pickup;
  assert.ok(matchesSmsSendingIdentity(queued, sendingIdentity));
  assert.equal(isSmsPickup(claim, queued), false);
  assert.equal(isSmsPickup({ ...pickup, sender_binding: 'replacement' }, queued), false);
  assert.equal(isSmsPickup({ ...pickup, phone: 'phone2' }, queued), false);
  assert.ok(isSmsPickup(pickup, queued));

  const restarted: unknown = JSON.parse(JSON.stringify(pickup));
  assert.ok(isSmsPickup(restarted, queued));
  assert.ok(matchesSmsSendingIdentity(restarted, sendingIdentity));
  // Sources returns a fresh binding on sender, pairing or enablement changes.
  for (const current of [
    { ...sendingIdentity, sender_binding: 'senderchanged' },
    { ...sendingIdentity, sender_binding: 'repaired' },
    { ...sendingIdentity, sender_binding: 'reenabled' },
    { ...sendingIdentity, phone: 'phone2' }, { ...sendingIdentity, line: 'line2' },
    { line: sendingIdentity.line, phone: sendingIdentity.phone },
    null,
  ]) {
    assert.equal(matchesSmsSendingIdentity(intent, current), false);
    assert.equal(matchesSmsSendingIdentity(queued, current), false);
    assert.equal(matchesSmsSendingIdentity(restarted, current), false);
  }
  const status = { ...queued, pickup: restarted, receipt, at: late, state: 'partial' };
  assert.ok(isSmsStatus(status));
  assert.equal(isSmsStatus({ ...status, sender_binding: 'replacement' }), false);
  assert.equal(isSmsStatus({ ...status, pickup: claim }), false);
  assert.equal(reconcileSmsReceipt(null, receipt, claim, queued).result, 'invalid');
  assert.equal(reconcileSmsReceipt(null, receipt, restarted, { ...queued, sender_binding: 'replacement' }).result, 'invalid');
  assert.deepEqual(reconcileSmsReceipt(null, receipt, restarted, queued), { result: 'accepted', receipt });
});

test('malformed or ambiguous targets, origins and message words are refused', () => {
  for (const to of [
    '2025550101', '+12025550101\n', '+1 (202) 555-0101', '55512', 'sender7', '+01234567', '+1234567',
    '+1234567890123456', '+12025550101,+12025550102', '+12025550101;7', ['+12025550101'],
  ]) {
    assert.equal(isSmsIntent({ ...intent, to }), false);
  }
  for (const change of [
    { origin: { kind: 'conversation', thread: 'bad thread' } },
    { origin: { kind: 'conversation', thread: 'example:17', message: 'text1' } },
    { origin: { kind: 'conversation' } }, { origin: { kind: 'call', matter: 'matter1' } },
    { origin: { kind: 'call', matter: 'matter1', call: 'call1', thread: 'example:17' } },
    { origin: { kind: 'mail', thread: 'example:17' } }, { origin: null }, { revision: '' },
    { line: '+12025550101' }, { text: '' }, { text: ' \n\t ' }, { text: 'bad\u0000' },
    { text: 'one\r\ntwo' }, { text: '\uD800' }, { cc: '+12025550102' }, { kind: 'mms' },
  ]) {
    assert.equal(isSmsIntent({ ...intent, ...change }), false);
  }
  assert.equal(isSmsIntent({ ...intent, get text() { throw new Error('word access'); } }), false);
});

test('normalisation takes one verified number and refuses group strings before stripping punctuation', () => {
  for (const recipient of [
    '2025550101', '202 555 0101', '202.555.0101', '(202) 555-0101', '(202)5550101',
    '1-202-555-0101', 'tel:+1-202-555-0101', 'tel: +1-202-555-0101', '  TEL:  +1-202-555-0101  ',
  ]) {
    assert.equal(smsNumberOf(recipient), intent.to, recipient);
  }
  for (const recipient of ['+442079460958', '011442079460958', '00442079460958', '011 44 20 7946 0958', '+44 20 7946 0958', '00 44 20 7946 0958']) {
    assert.equal(smsNumberOf(recipient), '+442079460958', recipient);
  }
  assert.equal(smsNumberOf('+99900000'), '+99900000');
  assert.equal(smsNumberOf('+999000000000001'), '+999000000000001');
  for (const recipient of [
    '36055, 50142', '36055;50142', '36055/50142', ['36055', '50142'],
    '20255 50142', '20255-50142', '2025550101 (2)', '2025550101 2', '202-555-0101-2', '202 555 0101 2', '20255501012',
    '+1 (202) 555-0101 (2)', '+120255501012', '1202555010', '+9990000', '+9990000000000012', '442079460958',
    '+44 20 7946 0958 2', '011 44 20255 50142', '202  555 0101', '202-555.0101',
    '2025550101 x2', '2025550101;ext=2', '2025550101@example.test', '55512', 'Sender2', null,
    'tel: tel:+1-202-555-0101', 'tel: +1-202-555-0101/TYPE=PLMN', 'tel: +1-202-555-0101;ext=2',
  ]) {
    assert.equal(smsNumberOf(recipient), null, JSON.stringify(recipient));
  }
  const fromCall = { ...intent, origin: { kind: 'call', matter: 'matter1', call: 'call1' } } satisfies SmsIntent;
  const anotherVerifiedOption = { ...fromCall, to: '+12025550102' };
  assert.equal(isSmsIntent(anotherVerifiedOption), true);
  assert.equal(isSameSmsIntent(fromCall, anotherVerifiedOption), false);
});

test('maximum SMS inputs fit the host JSON body limit with operation fields and JSON escaping', async () => {
  const encoder = new TextEncoder();
  const requestId = 'r'.repeat(100);
  const longestIdentity = { line: 'l'.repeat(64), phone: 'p'.repeat(64), sender_binding: 'b'.repeat(64) };
  const longestIntent = { ...intent, ...longestIdentity, id: 'i'.repeat(64), to: '+999000000000001', revision: 'v'.repeat(64) };
  const maxOrigins = [
    { kind: 'conversation', thread: 't'.repeat(SOURCE_LIMITS.provider_id) },
    { kind: 'conversation', message: 'm'.repeat(64) },
    { kind: 'brief_text', matter: 'm'.repeat(64), message: 's'.repeat(64), thread: 't'.repeat(SOURCE_LIMITS.provider_id) },
    { kind: 'call', matter: 'm'.repeat(64), call: 'c'.repeat(64) },
  ] as const;
  // The operation door accepts structured inputs as JSON inside text fields.
  const checkEnvelope = async (field: 'intent' | 'receipt', value: SmsIntent | SmsReceipt) => {
    const encoded = JSON.stringify({ request_id: requestId, [field]: JSON.stringify(value) });
    assert.ok(encoder.encode(encoded).length <= BODY_LIMIT);
    assert.equal(await readBody(new Response(encoded)), encoded);
    assert.deepEqual(JSON.parse(JSON.parse(encoded)[field]), value);
  };

  for (const text of [
    'A'.repeat(SMS_MAX_TEXT_BYTES),
    '\\'.repeat(SMS_MAX_TEXT_BYTES),
    '\t\n"\\'.repeat(SMS_MAX_TEXT_BYTES / 4),
    `\t\n"\\${'🙂'.repeat((SMS_MAX_TEXT_BYTES - 4) / 4)}`,
  ]) {
    assert.equal(encoder.encode(text).length, SMS_MAX_TEXT_BYTES);
    for (const origin of maxOrigins) {
      const full = { ...longestIntent, text, origin };
      assert.ok(isSmsIntent(full));
      assert.equal(isSmsIntent({ ...full, text: `${text}a` }), false);
      await checkEnvelope('intent', full);
    }
  }
  assert.equal(isSmsIntent({ ...longestIntent, id: 'i'.repeat(65) }), false);
  assert.equal(isSmsIntent({ ...longestIntent, origin: { kind: 'conversation', thread: 't'.repeat(SOURCE_LIMITS.provider_id + 1) } }), false);

  // The largest allowed set of files, beside the longest escaping words, still
  // fits one request body through the door's text field.
  const biggestFile = (fill: string): SmsFile => {
    const bytes = new Uint8Array(SMS_MAX_FILE_BYTES);
    bytes.set(encoder.encode('%PDF-1.4\n'));
    bytes.set(encoder.encode('\n%%EOF\n'), SMS_MAX_FILE_BYTES - 7);
    return { name: fill.repeat(120), mime: 'application/pdf', size: SMS_MAX_FILE_BYTES,
      digest: 'a'.repeat(64), data: Buffer.from(bytes).toString('base64url') };
  };
  const files = [biggestFile('n'), biggestFile('s')];
  const withFiles = { ...longestIntent, text: '\t\n"\\'.repeat(SMS_MAX_TEXT_BYTES / 4), attachments: files };
  assert.ok(isSmsIntent(withFiles));
  await checkEnvelope('intent', withFiles);
  assert.equal(isSmsIntent({ ...withFiles, attachments: [...files, files[0]!] }), false);

  const acceptance = { ...longestIdentity, intent: longestIntent.id, accepted_at: queued.accepted_at };
  const adopted = { ...pickup, ...longestIdentity, intent: longestIntent.id, attempt: 'a'.repeat(64), part_count: SMS_MAX_PARTS };
  const fullReceipt = {
    intent: adopted.intent, line: adopted.line, attempt: adopted.attempt, phone: adopted.phone, at: '2026-01-02T03:25:05.006Z',
    parts: Array.from({ length: SMS_MAX_PARTS }, (_, index) => part(index, 'not_sent')),
  };
  assert.ok(isSmsPickup(adopted, acceptance));
  assert.ok(isSmsReceipt(fullReceipt, adopted, acceptance));
  await checkEnvelope('receipt', fullReceipt);
  assert.ok(isSmsStatus({ ...queued, ...acceptance, at: fullReceipt.at, closed_at: fullReceipt.at, version: 2,
    pickup: adopted, receipt: fullReceipt, state: 'not_sent' }));
  const over = { ...adopted, part_count: SMS_MAX_PARTS + 1 };
  const overReceipt = { ...fullReceipt, parts: [...fullReceipt.parts, part(SMS_MAX_PARTS, 'not_sent')] };
  assert.equal(isSmsPickup(over, acceptance), false);
  assert.equal(isSmsReceipt(overReceipt, over, acceptance), false);
  assert.equal(isSmsReceipt(overReceipt, adopted, acceptance), false);
  assert.equal(reconcileSmsReceipt(null, overReceipt, over, acceptance).result, 'invalid');
});

test('the first acceptance fixes the deadline estimate and closure records the observed time', () => {
  const expired = { ...queued, state: 'expired', at: queued.expires_at, version: 2 };
  assert.equal(isSmsStatus(queued), true);
  assert.equal(isSmsStatus(expired), true);
  assert.equal(isSmsStatus({ ...queued, expires_at: queued.expires_at.replace('.006Z', '.007Z') }), false);
  assert.equal(isSmsStatus({ ...queued, at: queued.expires_at }), true);
  assert.equal(isSmsStatus({ ...expired, at: pickup.claimed_at }), false);
  const measured = { ...expired, at: pickup.claimed_at, approval_closure: { reason: 'elapsed', at: pickup.claimed_at } };
  const unknown = { ...measured, state: 'confirmation_needed', at: '2026-01-02T03:04:00.000Z',
    approval_closure: { reason: 'time_unverified', at: '2026-01-02T03:04:00.000Z' } };
  assert.equal(isSmsStatus(measured), true);
  assert.equal(isSmsStatus(unknown), true);
  assert.deepEqual(reconcileSmsStatus(queued, unknown, queued), { result: 'accepted', status: unknown });
  assert.equal(isSmsStatus({ ...unknown, state: 'expired' }), false);
  assert.equal(isSmsStatus({ ...measured, approval_closure: { ...measured.approval_closure, at: late } }), false);
  assert.equal(isSmsStatus({ ...queued, accepted_at: '2026-02-30T03:04:05.006Z' }), false);
  assert.equal(isSmsStatus({ ...queued, version: Number.MAX_SAFE_INTEGER + 1 }), false);
  assert.equal(isSmsPickup(pickup, queued), true);
  assert.equal(isSmsPickup({ ...pickup, claimed_at: queued.accepted_at }, queued), true);
  assert.equal(isSmsPickup({ ...pickup, claimed_at: queued.accepted_at, adopted_at: queued.accepted_at }, queued), true);
  for (const change of [
    { claimed_at: '2026-01-02T03:04:05.005Z' }, { claimed_at: queued.expires_at }, { claimed_at: late },
    { claimed_at: '2026-01-02T03:19:05.005-08:00' }, { line: 'line2' }, { intent: 'intent2' },
    { adopted_at: queued.accepted_at }, { adopted_at: '' },
    { attempt: '' }, { phone: 'device:phone1' }, { token: 'placeholder' }, { text: intent.text },
    { retry_of: undefined }, { retry_of: '' }, { retry_of: pickup.attempt },
    { part_count: 0 }, { part_count: -1 }, { part_count: 1.5 }, { part_count: 2 ** 32 }, { part_count: '2' },
  ]) {
    assert.equal(isSmsPickup({ ...pickup, ...change }, queued), false);
  }
});

test('a reservation alone is not pickup evidence and display time does not invalidate a committed pickup', () => {
  const { adopted_at: _missing, ...reservation } = pickup;
  const at = '2026-01-02T03:19:05.007Z';
  const sending = { ...queued, at, state: 'sending', version: 2 };
  const replayedReservation: unknown = JSON.parse(JSON.stringify(reservation));
  assert.equal(isSmsPickup(replayedReservation, queued), false);
  assert.equal(isSmsStatus({ ...sending, pickup: replayedReservation }), false);
  assert.equal(isSmsStatus({ ...sending, pickup: { ...reservation, adopted_at: queued.expires_at } }), true);
  assert.equal(isSmsStatus({ ...sending, pickup: { ...reservation, adopted_at: at } }), true);
  assert.equal(isSmsStatus({ ...sending, state: 'expired' }), true);

  const replayedAdoption: unknown = JSON.parse(JSON.stringify(pickup));
  assert.ok(isSmsPickup(replayedAdoption, queued));
  assert.deepEqual(replayedAdoption, pickup);
  assert.equal(isSmsStatus({ ...sending, pickup: replayedAdoption, state: 'unknown' }), false);
  assert.equal(isSmsStatus({ ...sending, pickup: replayedAdoption, state: 'expired' }), false);
  assert.equal(isSmsStatus({ ...sending, pickup: replayedAdoption, receipt, at: late, state: 'partial' }), true);
});

test('receipt entry points require a matching pickup with valid event chronology', () => {
  const status = { ...queued, at: late, version: 3, state: 'partial' };
  assert.ok(isSmsPickup(pickup, queued));
  assert.ok(isSmsReceipt(receipt, pickup, queued));
  assert.deepEqual(reconcileSmsReceipt(null, receipt, pickup, queued), { result: 'accepted', receipt });
  assert.ok(isSmsStatus({ ...status, pickup, receipt }));

  const { adopted_at: _missing, ...reservation } = pickup;
  const laterAcceptance = { ...queued, accepted_at: late, expires_at: new Date(Date.parse(late) + SMS_PICKUP_WINDOW_MS).toISOString() };
  for (const [candidate, incoming, acceptance] of [
    [reservation, receipt, queued],
    [{ ...pickup, adopted_at: pickup.claimed_at.replace('.004Z', '.003Z') }, receipt, queued],
    [{ ...pickup, line: 'line2' }, { ...receipt, line: 'line2' }, queued],
    [{ ...pickup, intent: 'intent2' }, { ...receipt, intent: 'intent2' }, queued],
    [pickup, receipt, { ...queued, accepted_at: 'yesterday' }],
    [pickup, receipt, laterAcceptance],
  ] as const) {
    assert.equal(isSmsPickup(candidate, acceptance), false);
    assert.equal(isSmsReceipt(incoming, candidate, acceptance), false);
    assert.equal(reconcileSmsReceipt(null, incoming, candidate, acceptance).result, 'invalid');
    assert.equal(reconcileSmsReceipt(incoming, incoming, candidate, acceptance).result, 'invalid');
    assert.equal(isSmsStatus({ ...status, accepted_at: acceptance.accepted_at, expires_at: acceptance.expires_at,
      pickup: candidate, receipt: incoming }), false);
  }
  const wrongAttempt = { ...receipt, attempt: 'attempt2' };
  const afterEstimate = { ...pickup, adopted_at: queued.expires_at };
  assert.equal(isSmsPickup(afterEstimate, queued), true);
  assert.equal(isSmsReceipt({ ...receipt, at: afterEstimate.adopted_at }, afterEstimate, queued), true);
  assert.equal(isSmsReceipt({ ...receipt, at: pickup.adopted_at }, afterEstimate, queued), false);
  assert.equal(isSmsReceipt(wrongAttempt, pickup, queued), false);
  assert.equal(reconcileSmsReceipt(receipt, wrongAttempt, pickup, queued).result, 'invalid');
  assert.equal(reconcileSmsReceipt(wrongAttempt, receipt, pickup, queued).result, 'invalid');
  assert.equal(isSmsStatus({ ...status, pickup, receipt: wrongAttempt }), false);
});

test('phone receipts tie positive, negative and unresolved part evidence to one exact pickup', () => {
  assert.equal(isSmsReceipt(receipt, pickup, queued), true);
  assert.equal(isSmsReceipt({ ...receipt, parts: 'not_submitted', at: pickup.adopted_at }, pickup, queued), true);
  assert.equal(isSmsReceipt(receipt, { ...pickup, adopted_at: '' }, queued), false);
  for (const change of [
    { intent: 'intent2' }, { line: 'line2' }, { phone: 'phone2' }, { attempt: 'attempt2' },
    { at: queued.accepted_at }, { at: pickup.claimed_at }, { at: 'yesterday' }, { parts: [] }, { parts: Array(2) },
    { parts: [part(0, 'sent'), { index: 1, send: 'failed', delivery: false }] },
    { parts: [part(0, 'delivered'), null] }, { parts: 'timeout' },
    { parts: Object.assign([...receipt.parts], { text: intent.text }) },
    { parts: [part(0, 'sent'), { ...part(1, 'not_sent'), delivery: true }] },
    { to: intent.to }, { text: intent.text }, { reason: 'free text' }, { provider_id: 'example:17' },
  ]) {
    assert.equal(isSmsReceipt({ ...receipt, ...change }, pickup, queued), false);
  }
  const accessor = Object.defineProperty([...receipt.parts], '0', { get() { throw new Error('part access'); } });
  assert.equal(isSmsReceipt({ ...receipt, parts: accessor }, pickup, queued), false);
});

test('a two-part attempt rejects shorter, padded, missing, misnumbered or reordered part evidence', () => {
  const status = { ...queued, pickup, at: late, version: 2 };
  for (const state of ['sent', 'delivered', 'not_sent'] as const) {
    const projection = { ...status, state, ...(state === 'not_sent' ? { closed_at: late } : {}) };
    const first = part(0, state);
    const second = part(1, state);
    for (const parts of [
      [first], [first, second, part(2, state)], [first, part(0, state)],
      [first, part(2, state)], [second, first], Array(2),
    ]) {
      const result = { ...receipt, parts };
      assert.equal(isSmsReceipt(result, pickup, queued), false);
      assert.equal(isSmsStatus({ ...projection, receipt: result }), false);
    }
    const complete = { ...receipt, parts: [first, second] };
    assert.equal(isSmsStatus({ ...projection, receipt: complete }), true);
  }
  const onePart = { ...pickup, attempt: 'attempt2', part_count: 1 };
  const oneReceipt = { ...receipt, attempt: onePart.attempt, parts: [part(0, 'sent')] };
  assert.equal(isSmsReceipt(oneReceipt, onePart, queued), true);
  assert.equal(isSmsReceipt(oneReceipt, pickup, queued), false);
  assert.equal(reconcileSmsReceipt(receipt, oneReceipt, onePart, queued).result, 'invalid');
  assert.equal(reconcileSmsReceipt(receipt, { ...receipt, parts: [part(0, 'sent')] }, pickup, queued).result, 'invalid');
});

test('delivery-first evidence survives a saved receipt and combines with late send proof without authorizing a retry', () => {
  const deliveryFirst = { ...receipt, parts: [part(0, 'delivery_first'), part(1, 'unknown')] } satisfies SmsReceipt;
  const status = { ...queued, pickup, at: late, version: 3 };
  assert.deepEqual(reconcileSmsReceipt(null, deliveryFirst, pickup, queued), { result: 'accepted', receipt: deliveryFirst });
  assert.equal(isSmsStatus({ ...status, receipt: deliveryFirst, state: 'partial' }), true);
  for (const state of ['unknown', 'not_sent', 'sent', 'delivered', 'expired']) {
    assert.equal(isSmsStatus({ ...status, receipt: deliveryFirst, state }), false);
  }
  const stored: unknown = JSON.parse(JSON.stringify(deliveryFirst));
  assert.ok(isSmsReceipt(stored, pickup, queued));
  assert.deepEqual(reconcileSmsReceipt(stored, deliveryFirst, pickup, queued), { result: 'keep', receipt: stored });

  const afterSend = { ...receipt, at: later, parts: [part(0, 'delivered'), part(1, 'sent')] } satisfies SmsReceipt;
  assert.deepEqual(reconcileSmsReceipt(stored, afterSend, pickup, queued), { result: 'accepted', receipt: afterSend });
  assert.equal(isSmsStatus({ ...status, at: later, receipt: afterSend, state: 'sent' }), true);
  assert.equal(isSmsStatus({ ...status, at: later, receipt: afterSend, state: 'delivered' }), false);
  const delivered = { ...afterSend, parts: [part(0, 'delivered'), part(1, 'delivered')] } satisfies SmsReceipt;
  assert.deepEqual(reconcileSmsReceipt(afterSend, delivered, pickup, queued), { result: 'accepted', receipt: delivered });
  assert.equal(isSmsStatus({ ...status, at: later, receipt: delivered, state: 'delivered' }), true);

  const onlySend = { ...receipt, at: pickup.adopted_at };
  const firstPartDelivered = { ...receipt, parts: [part(0, 'delivered'), part(1, 'unknown')] };
  assert.deepEqual(reconcileSmsReceipt(stored, onlySend, pickup, queued), { result: 'accepted', receipt: firstPartDelivered });
  assert.deepEqual(reconcileSmsReceipt(afterSend, stored, pickup, queued), { result: 'keep', receipt: afterSend });
  assert.deepEqual(reconcileSmsReceipt(afterSend, { ...delivered, at: late }, pickup, queued), { result: 'accepted', receipt: delivered });
  assert.equal(reconcileSmsReceipt(stored, { ...receipt, attempt: 'attempt2' }, pickup, queued).result, 'invalid');
  const notSent = { ...receipt, parts: [part(0, 'not_sent'), part(1, 'unknown')] } satisfies SmsReceipt;
  const notSubmitted = { ...receipt, parts: 'not_submitted' } satisfies SmsReceipt;
  assert.deepEqual(reconcileSmsReceipt(notSent, notSubmitted, pickup, queued),
    { result: 'conflict', receipt: notSent, conflict: notSubmitted });
  assert.deepEqual(reconcileSmsReceipt(notSubmitted, notSent, pickup, queued),
    { result: 'conflict', receipt: notSubmitted, conflict: notSent });
  assert.deepEqual(reconcileSmsReceipt(notSubmitted, notSubmitted, pickup, queued), { result: 'keep', receipt: notSubmitted });
});

test('older, newer and equal-time contradictory proof holds the intent and retains the receipt in either order', () => {
  const notSent = { ...receipt, at: later, parts: [part(0, 'not_sent'), part(1, 'not_sent')] } satisfies SmsReceipt;
  const notSubmitted = { ...receipt, at: later, parts: 'not_submitted' } satisfies SmsReceipt;
  const stillUnknown = { ...receipt, parts: [part(0, 'unknown'), part(1, 'unknown')] } satisfies SmsReceipt;
  const current = { ...queued, pickup, at: later, version: 3 };
  assert.ok(isSmsStatus({ ...current, state: 'not_sent', closed_at: later, receipt: notSent }));
  assert.deepEqual(reconcileSmsReceipt(notSent, stillUnknown, pickup, queued), { result: 'keep', receipt: notSent });
  assert.equal(isSmsStatus({ ...current, state: 'conflict', receipt: notSent, conflict: stillUnknown }), false);

  for (const positive of [
    receipt,
    { ...receipt, parts: [part(0, 'unknown'), part(1, 'delivery_first')] },
    { ...receipt, parts: [part(0, 'sent'), part(1, 'sent')] },
    { ...receipt, parts: [part(0, 'delivered'), part(1, 'delivered')] },
  ] satisfies SmsReceipt[]) {
    for (const negative of [notSent, notSubmitted, { ...positive, parts: [part(0, 'not_sent'), part(1, 'not_sent')] }] satisfies SmsReceipt[]) {
      for (const [kept, incoming] of [[negative, positive], [positive, negative]]) {
        const conflict = reconcileSmsReceipt(kept, incoming, pickup, queued);
        assert.deepEqual(conflict, { result: 'conflict', receipt: kept, conflict: incoming });
        const held = { ...current, state: 'conflict', version: 4, receipt: kept, conflict: incoming };
        assert.equal(isSmsStatus(JSON.parse(JSON.stringify(held))), true);
        for (const state of ['unknown', 'not_sent', 'sending', 'awaiting_send_confirmation', 'sent', 'delivered']) {
          assert.equal(isSmsStatus({ ...held, state }), false);
        }
        assert.equal(isSmsStatus({ ...held, conflict: { ...incoming, attempt: 'attempt2' } }), false);
      }
    }
  }
  assert.equal(isSmsStatus({ ...current, state: 'conflict', conflict: null }), false);
  assert.equal(isSmsStatus({ ...current, state: 'conflict', receipt: null, conflict: receipt }), false);
  assert.equal(isSmsStatus({ ...current, state: 'conflict', conflict: receipt, at: late }), false);
});

async function receiptReplayFixture() {
  const reload = <T,>(value: T): T => JSON.parse(JSON.stringify(value));
  const time = (minute: string) => `2026-01-02T03:${minute}:00Z`;
  const fence: SmsAdoptionFence = { ...sendingIdentity, intent: queued.intent, accepted_at: queued.accepted_at, stop: null };
  const history = retiredAttempts();
  const handoff = (status: SmsStatus) => ({ fence, status, findRetiredAttempt: history.find });
  const claim = { kind: 'claim', sender: sendingIdentity } as const;
  const parts = ['  The blue sample is ready.', '\nThanks! '];
  const reserve = (status: SmsStatus, attempt: string, minute: string) =>
    reserveSmsJob(intent, handoff(status), attempt, time(minute), parts, status.state === 'not_sent' ? status.pickup.attempt : null);
  const replay = <T extends SmsStatus,>(before: SmsStatus, next: T, transition?: SmsStatusTransition): T => {
    const result = reconcileSmsStatus(reload(before), reload(next), fence, transition, history.find);
    assert.ok(result.result === 'accepted');
    assert.deepEqual(result.status, next);
    return result.status as T;
  };
  const adopt = async (before: SmsStatus, attempt: string, minute: string) => {
    const job = reserve(before, attempt, minute);
    assert.ok(job);
    const adopted = await smsPickupForAck(job, await acknowledgeSmsJob(reload(job)), handoff(before), time(minute), null);
    assert.ok(adopted);
    const projected = { ...queued, state: 'sending', pickup: adopted, version: before.version + 1, at: time(minute) } satisfies SmsStatus;
    const transition = before.state === 'not_sent' ? { intent: intent.id, kind: 'retry' as const,
      from_version: before.version, to_version: projected.version, from_attempt: before.pickup.attempt, to_attempt: attempt } : undefined;
    const status = replay(before, projected, transition);
    if (before.state === 'not_sent') history.retire(before);
    return status;
  };
  const sending = await adopt(queued, 'attempta', '06');
  const open = { pickup: sending.pickup, state: 'open' } satisfies SmsSubmissionJournal;
  assert.equal(observeSmsJournal(reload(open), sending.pickup, fence, time('07')), null);
  // The two journal plans are alternatives. Reading both models contradictory reports for one pickup.
  const claimed = planSmsSubmission(reload(open), handoff(sending), claim);
  const withdrawn = planSmsSubmission(reload(open), handoff(sending), { kind: 'close_unsubmitted' });
  const failure = { ...target, attempt: sending.pickup.attempt,
    parts: [part(0, 'not_sent'), part(1, 'not_sent')] } satisfies SmsReceiptEvidence;
  const failed = planSmsSubmission(reload(claimed), handoff(sending), { kind: 'close_unsent', receipt: failure });
  assert.ok(claimed?.state === 'claimed' && withdrawn?.state === 'closed' && failed?.state === 'closed');
  const observe = (minute: string) => {
    const unresolved = observeSmsJournal(reload(claimed), sending.pickup, fence, time(minute));
    const mixed = observeSmsReceipt({ ...failure, parts: [failure.parts[0], part(1, 'unknown')] }, sending.pickup, fence, time(minute));
    const closed = observeSmsJournal(reload(failed), sending.pickup, fence, time(minute));
    const unsubmitted = observeSmsJournal(reload(withdrawn), sending.pickup, fence, time(minute));
    assert.ok(unresolved && mixed && closed && unsubmitted);
    return { unresolved, mixed, closed, unsubmitted };
  };
  const merge = (kept: SmsReceipt | null, incoming: SmsReceipt) =>
    reconcileSmsReceipt(reload(kept), reload(incoming), sending.pickup, fence);
  const projectFirst = (incoming: SmsReceipt, terminal: boolean) => {
    const result = merge(null, incoming);
    assert.ok(result.result === 'accepted');
    const projected = { ...sending, at: incoming.at, version: sending.version + 1, receipt: result.receipt };
    return terminal ? replay(sending, { ...projected, state: 'not_sent', closed_at: incoming.at }) :
      replay(sending, { ...projected, state: 'unknown' });
  };
  const projectHold = (current: SmsStatus, kept: SmsReceipt, incoming: SmsReceipt, transition?: SmsStatusTransition) => {
    const result = merge(kept, incoming);
    assert.deepEqual(result, { result: 'conflict', receipt: kept, conflict: incoming });
    assert.ok(result.result === 'conflict');
    return replay(current, { ...sending, at: incoming.at, version: current.version + 1, state: 'conflict',
      receipt: result.receipt, conflict: result.conflict }, transition);
  };
  return { time, fence, handoff, claim, reserve, adopt, open, observe, merge, projectFirst, projectHold };
}

test('contradictory claim and open-close receipts hold the current pickup in either order', async () => {
  const exchange = await receiptReplayFixture();
  const first = exchange.observe('07');
  const laterProof = exchange.observe('10');
  assert.deepEqual(exchange.merge(first.unresolved, laterProof.mixed), { result: 'accepted', receipt: laterProof.mixed });
  assert.deepEqual(exchange.merge(first.mixed, laterProof.closed), { result: 'accepted', receipt: laterProof.closed });
  for (const proof of ['unresolved', 'mixed', 'closed'] as const) {
    for (const [kept, incoming] of [[proof, 'unsubmitted'], ['unsubmitted', proof]] as const) {
      const before = exchange.projectFirst(first[kept], kept === 'unsubmitted' || kept === 'closed');
      const canRetry = kept === 'unsubmitted' || kept === 'closed';
      assert.equal(exchange.reserve(before, 'attemptb', '09') !== null, canRetry);
      assert.deepEqual(exchange.merge(before.receipt, laterProof[kept]), { result: 'keep', receipt: before.receipt });
      const hold = exchange.projectHold(before, before.receipt, laterProof[incoming]);
      assert.equal(exchange.reserve(hold, 'attemptb', '11'), null);
      assert.equal(planSmsSubmission(exchange.open, exchange.handoff(hold), exchange.claim), null);
    }
  }
});

test('a retired pickup contradicting either journal outcome holds the newer pickup', async () => {
  for (const [kept, incoming] of [['unsubmitted', 'unresolved'], ['unsubmitted', 'mixed'], ['closed', 'unsubmitted']] as const) {
    const exchange = await receiptReplayFixture();
    const archived = exchange.projectFirst(exchange.observe('07')[kept], true);
    const next = await exchange.adopt(archived, 'attemptb', '09');
    const open = { pickup: next.pickup, state: 'open' } satisfies SmsSubmissionJournal;
    assert.equal(planSmsSubmission(open, exchange.handoff(next), exchange.claim)?.state, 'claimed');
    const retained = exchange.handoff(next).findRetiredAttempt(archived.pickup.attempt, next.version);
    assert.ok(retained);
    const laterProof = exchange.observe('10');
    assert.deepEqual(exchange.merge(retained.receipt, laterProof[kept]), { result: 'keep', receipt: retained.receipt });
    const hold = exchange.projectHold(next, retained.receipt, laterProof[incoming], {
      intent: next.intent, kind: 'older_attempt_conflict', from_version: next.version, to_version: next.version + 1,
      from_attempt: next.pickup.attempt, to_attempt: retained.pickup.attempt,
    });
    assert.equal(exchange.reserve(hold, 'attemptc', '11'), null);
    assert.equal(planSmsSubmission(open, exchange.handoff(hold), exchange.claim), null);
  }
});

test('one- and two-part proof reconciles and renders in either snapshot order', () => {
  // Rows and columns are unknown, delivery-first, not sent, sent, and delivered.
  const proof = ['unknown', 'delivery_first', 'not_sent', 'sent', 'delivered'] as const;
  const single = ['unknown', 'awaiting_send_confirmation', 'not_sent', 'sent', 'delivered'];
  const pair = [
    ['unknown', 'partial', 'unknown', 'partial', 'partial'],
    ['partial', 'awaiting_send_confirmation', 'partial', 'awaiting_send_confirmation', 'awaiting_send_confirmation'],
    ['unknown', 'partial', 'not_sent', 'partial', 'partial'],
    ['partial', 'awaiting_send_confirmation', 'partial', 'sent', 'sent'],
    ['partial', 'awaiting_send_confirmation', 'partial', 'sent', 'delivered'],
  ];
  const merge = [ // -1 marks a contradiction between the two observations.
    [0, 1, 2, 3, 4],
    [1, 1, -1, 4, 4],
    [2, -1, 2, -1, -1],
    [3, 4, -1, 3, 4],
    [4, 4, -1, 4, 4],
  ];
  const onePart = proof.map((_, index) => [index]);
  const twoParts = onePart.flatMap(([first]) => onePart.map(([second]) => [first, second]));
  const stateOf = (codes: number[]) => codes.length === 1 ? single[codes[0]] : pair[codes[0]][codes[1]];
  const snapshot = (codes: number[], at: string) => ({ ...target, at, parts: codes.map((code, index) => part(index, proof[code])) });

  for (const combinations of [onePart, twoParts]) {
    const adopted = { ...pickup, part_count: combinations[0].length };
    const status = { ...queued, pickup: adopted, at: later, version: 4 };
    const withEvidence = (state: string, evidence: unknown) => ({
      ...status, state, receipt: evidence, ...(state === 'not_sent' ? { closed_at: later } : {}),
    });
    for (const before of combinations) {
      const observed = snapshot(before, late);
      assert.ok(isSmsReceipt(observed, adopted, queued));
      for (const state of ['queued', 'expired', 'sending', 'partial', 'conflict', ...single]) {
        assert.equal(isSmsStatus(withEvidence(state, observed)), state === stateOf(before), before.join(','));
      }
      for (const after of combinations) {
        const merged = before.map((code, index) => merge[code][after[index]]);
        for (const [keptAt, incomingAt] of [[late, later], [later, late]]) {
          const kept = snapshot(before, keptAt);
          const incoming = snapshot(after, incomingAt);
          const update = reconcileSmsReceipt(kept, incoming, adopted, queued);
          if (merged.includes(-1)) {
            assert.ok(update.result === 'conflict');
            assert.deepEqual(update, { result: 'conflict', receipt: kept, conflict: incoming });
            assert.ok(isSmsStatus({ ...status, state: 'conflict', receipt: update.receipt, conflict: update.conflict }));
          } else {
            const changed = merged.some((code, index) => code !== before[index]);
            const expected = changed ? snapshot(merged, later) : kept;
            assert.ok(update.result === 'accepted' || update.result === 'keep');
            assert.deepEqual(update, { result: changed ? 'accepted' : 'keep', receipt: expected });
            assert.ok(isSmsStatus(withEvidence(stateOf(merged), update.receipt)));
          }
        }
      }
    }
  }
});

test('status validates its chronology, attempt linkage and named evidence', () => {
  const sending = { ...queued, pickup, at: pickup.adopted_at, state: 'sending', version: 2 };
  const unknown = { ...sending, at: late, state: 'unknown', version: 3,
    receipt: { ...receipt, parts: [part(0, 'unknown'), part(1, 'unknown')] } };
  const withReceipt = { ...unknown, receipt, version: 4 };
  assert.equal(isSmsStatus(sending), true);
  assert.equal(isSmsStatus(unknown), true);
  const closed = { ...withReceipt, state: 'not_sent', closed_at: late, receipt: { ...receipt, parts: 'not_submitted' } };
  assert.ok(isSmsStatus(closed));
  for (const value of [
    { ...unknown, state: 'sent' }, { ...unknown, state: 'awaiting_send_confirmation' },
    { ...unknown, state: 'expired', pickup }, { ...unknown, pickup: null },
    { ...unknown, at: queued.accepted_at }, { ...withReceipt, state: 'partial', at: pickup.claimed_at },
    { ...withReceipt, state: 'partial', pickup: { ...pickup, attempt: 'attempt2' } },
    { ...withReceipt, state: 'partial', pickup: { ...pickup, claimed_at: queued.expires_at } },
    { ...withReceipt, state: 'partial', receipt: { ...receipt, phone: 'phone2' } },
    { ...unknown, to: intent.to }, { ...queued, text: intent.text }, { ...queued, revision: intent.revision },
    { ...queued, origin: intent.origin }, { ...closed, closed_at: queued.accepted_at },
    { ...closed, closed_at: later }, { ...closed, closed_at: undefined }, { ...unknown, closed_at: late },
  ]) {
    assert.equal(isSmsStatus(value), false, JSON.stringify(value));
  }
});

test('a status update uses the original acceptance and keeps the exact committed pickup across versions', () => {
  const latePickup = { ...pickup, claimed_at: '2026-01-02T03:19:15.006Z', adopted_at: '2026-01-02T03:19:16.006Z' };
  const current = { ...queued, at: pickup.adopted_at, state: 'sending', version: 2, pickup };
  const expired = { ...queued, at: queued.expires_at, state: 'expired', version: 2 };
  const tooLate = { ...current, at: latePickup.adopted_at, pickup: latePickup, version: 4 };
  const atCutoff = { ...tooLate, at: queued.expires_at, pickup: { ...pickup, adopted_at: queued.expires_at } };
  const moved = { ...tooLate, accepted_at: '2026-01-02T03:05:05.006Z', expires_at: '2026-01-02T03:20:05.006Z' };
  const replacement = { line: 'line2', phone: 'phone2', sender_binding: 'binding2' };
  const rerouted = { ...current, ...replacement, version: 4, pickup: { ...pickup, ...replacement } };
  assert.equal(isSmsStatus(tooLate), true);
  assert.equal(isSmsStatus(moved), true);
  assert.equal(isSmsStatus(rerouted), true);
  for (const next of [moved, rerouted, { ...moved, version: 1 }]) {
    assert.deepEqual(reconcileSmsStatus(current, next, queued), { result: 'invalid' });
    assert.deepEqual(reconcileSmsStatus(null, next, queued), { result: 'invalid' });
  }
  for (const next of [atCutoff, tooLate]) {
    assert.deepEqual(reconcileSmsStatus(current, { ...next, version: 3 }, queued), { result: 'conflict' });
    assert.deepEqual(reconcileSmsStatus(queued, { ...next, version: 2 }, queued),
      { result: 'accepted', status: { ...next, version: 2 } });
  }
  assert.deepEqual(reconcileSmsStatus(moved, current, queued), { result: 'invalid' });

  const afterCutoff = { ...current, state: 'partial', at: late, version: 3, receipt };
  assert.deepEqual(reconcileSmsStatus(null, queued, queued), { result: 'accepted', status: queued });
  assert.deepEqual(reconcileSmsStatus(queued, current, queued), { result: 'accepted', status: current });
  assert.deepEqual(reconcileSmsStatus(queued, expired, queued), { result: 'accepted', status: expired });
  const cancelled = { ...queued, state: 'cancelled', at: pickup.claimed_at, version: 2 };
  assert.equal(isSmsStatus(cancelled), true);
  assert.deepEqual(reconcileSmsStatus(queued, cancelled, queued), { result: 'accepted', status: cancelled });
  assert.deepEqual(reconcileSmsStatus(cancelled, { ...queued, version: 3 }, queued), { result: 'conflict' });
  assert.deepEqual(reconcileSmsStatus(queued, afterCutoff, queued), { result: 'refresh' });
  assert.deepEqual(reconcileSmsStatus(current, afterCutoff, queued), { result: 'accepted', status: afterCutoff });
  assert.deepEqual(reconcileSmsStatus(expired, afterCutoff, queued), { result: 'conflict' });
  assert.deepEqual(reconcileSmsStatus(expired, { ...queued, version: 4 }, queued), { result: 'conflict' });
});

test('status versions keep identical or stale projections and preserve the pickup and evidence', () => {
  const partial = { ...queued, pickup, receipt, at: late, state: 'partial', version: 3 };
  const delivered = {
    ...partial, at: later, version: 4, state: 'delivered',
    receipt: { ...receipt, at: later, parts: [part(0, 'delivered'), part(1, 'delivered')] },
  };
  assert.deepEqual(reconcileSmsStatus(delivered, partial, queued), { result: 'keep', status: delivered });
  const reordered = Object.fromEntries(Object.entries(delivered).reverse());
  assert.deepEqual(reconcileSmsStatus(delivered, reordered, queued), { result: 'keep', status: delivered });
  assert.deepEqual(reconcileSmsStatus(partial, { ...delivered, version: partial.version }, queued), { result: 'conflict' });
  assert.deepEqual(reconcileSmsStatus(partial, delivered, queued), { result: 'accepted', status: delivered });
  for (const replacement of [
    { ...pickup, attempt: 'attempt2' }, { ...pickup, part_count: 1 },
    { ...pickup, claimed_at: queued.accepted_at }, { ...pickup, adopted_at: pickup.claimed_at },
  ]) {
    const next = { ...partial, pickup: replacement, receipt: null, state: 'sending', version: 4 };
    assert.equal(isSmsStatus(next), true);
    assert.deepEqual(reconcileSmsStatus(partial, next, queued), { result: 'conflict' });
  }
  for (const next of [
    { ...partial, version: 5 }, { ...partial, version: 5, receipt: null, state: 'sending' },
    { ...queued, version: 5 },
    { ...partial, at: later, version: 5, state: 'sent', receipt: { ...receipt, at: later, parts: [part(0, 'sent'), part(1, 'sent')] } },
  ]) {
    assert.equal(isSmsStatus(next), true);
    assert.deepEqual(reconcileSmsStatus(delivered, next, queued), { result: 'conflict' });
  }
  const held = { ...partial, state: 'conflict', version: 4, at: later,
    conflict: { ...receipt, at: later, parts: [part(0, 'not_sent'), part(1, 'unknown')] } };
  assert.deepEqual(reconcileSmsStatus(partial, held, queued), { result: 'accepted', status: held });
  assert.deepEqual(reconcileSmsStatus(held, { ...delivered, version: 5 }, queued), { result: 'conflict' });
  assert.deepEqual(reconcileSmsStatus(held, { ...delivered, version: 3 }, queued), { result: 'keep', status: held });
  assert.deepEqual(reconcileSmsStatus(held, { ...held, version: 5 }, queued), { result: 'accepted', status: { ...held, version: 5 } });
});

test('every status edge agrees with pickup identity and the first-submission guard', () => {
  const fence: SmsAdoptionFence = { ...sendingIdentity, intent: queued.intent, accepted_at: queued.accepted_at, stop: null };
  const keptPickup = { ...pickup, claimed_at: '2026-01-02T03:05:00Z', adopted_at: '2026-01-02T03:06:00Z' };
  const at = '2026-01-02T03:08:00Z';
  const observed = { ...receipt, at };
  const adopted = { ...queued, pickup: keptPickup, at, state: 'sending', version: 7 } satisfies SmsStatus;
  const unknown = { ...adopted, state: 'unknown',
    receipt: { ...observed, parts: [part(0, 'unknown'), part(1, 'unknown')] } } satisfies SmsStatus;
  const expired = { ...queued, at: queued.expires_at, state: 'expired' } satisfies SmsStatus;
  const stopped = { ...queued, at: keptPickup.claimed_at, state: 'stopped' } satisfies SmsStatus;
  const partial = { ...adopted, state: 'partial', receipt: observed } satisfies SmsStatus;
  const awaiting = { ...partial, state: 'awaiting_send_confirmation',
    receipt: { ...observed, parts: [part(0, 'sent'), part(1, 'delivery_first')] } } satisfies SmsStatus;
  const sent = { ...partial, state: 'sent',
    receipt: { ...observed, parts: [part(0, 'sent'), part(1, 'delivered')] } } satisfies SmsStatus;
  const delivered = { ...partial, state: 'delivered',
    receipt: { ...observed, parts: [part(0, 'delivered'), part(1, 'delivered')] } } satisfies SmsStatus;
  const closed = { ...partial, state: 'not_sent', closed_at: at,
    receipt: { ...observed, parts: [part(0, 'not_sent'), part(1, 'not_sent')] } } satisfies SmsStatus;
  const unsubmitted = { ...closed,
    receipt: { ...observed, parts: 'not_submitted' } } satisfies SmsStatus;
  const hold = { ...partial, state: 'conflict', conflict: unsubmitted.receipt } satisfies SmsStatus;
  const evidenceStates = [closed, partial, awaiting, sent, delivered, hold];
  const rows = [
    [queued, [queued, adopted, expired, stopped]],
    [expired, [expired]],
    [stopped, [stopped]],
    [adopted, [adopted, unknown, unsubmitted, ...evidenceStates]],
    [unknown, [unknown, ...evidenceStates]],
    [closed, [closed, hold]],
    [unsubmitted, [unsubmitted, hold]],
    [partial, [partial, awaiting, sent, delivered, hold]],
    [awaiting, [awaiting, sent, delivered, hold]],
    [sent, [sent, delivered, hold]],
    [delivered, [delivered, hold]],
    [hold, [hold]],
  ] as const satisfies readonly (readonly [SmsStatus, readonly SmsStatus[]])[];
  const retiredAt = '2026-01-02T03:04:45Z';
  const retired = { ...unsubmitted, version: 3, at: retiredAt, closed_at: retiredAt,
    pickup: { ...keptPickup, attempt: 'retired', claimed_at: '2026-01-02T03:04:20Z', adopted_at: '2026-01-02T03:04:30Z' },
    receipt: { ...unsubmitted.receipt, attempt: 'retired', at: retiredAt } } satisfies SmsStatus;
  const history = retiredAttempts();
  history.retire(retired);
  const newAt = '2026-01-02T03:12:00Z';
  const retryPickup = { ...keptPickup, attempt: 'newattempt', retry_of: keptPickup.attempt, claimed_at: newAt, adopted_at: newAt };
  const retryEntry = { ...adopted, at: newAt, pickup: retryPickup };
  const lateHold = { ...hold, at: newAt, pickup: retired.pickup, receipt: retired.receipt,
    conflict: { ...observed, attempt: retired.pickup.attempt } };
  for (const [snapshot, allowed] of rows) {
    const previous = { ...snapshot, version: 7 };
    for (const [candidate] of rows) {
      const before = previous.state === 'unknown' && candidate.state === 'conflict' ?
        { ...previous, receipt: { ...observed, parts: [part(0, 'not_sent'), part(1, 'unknown')] } } : previous;
      const next = candidate.state === 'conflict' && before.receipt !== null && before.state !== 'conflict' ?
        { ...candidate, version: 8, receipt: before.receipt, conflict: before.state === 'not_sent' || before.state === 'unknown' ?
          observed : unsubmitted.receipt } :
        { ...candidate, version: 8 };
      assert.ok(isSmsStatus(before) && isSmsStatus(next), `${previous.state} to ${next.state}`);
      const permitted = (allowed as readonly SmsStatus[]).includes(candidate);
      assert.equal(reconcileSmsStatus(before, next, fence).result, permitted ? 'accepted' : 'conflict',
        `${previous.state} to ${next.state}`);
      if (next.state === 'not_sent' && (previous.state === 'sending' || previous.state === 'unknown')) {
        const { at: observedAt, ...evidence } = next.receipt;
        const closesOpen = next.receipt.parts === 'not_submitted';
        const journal = { pickup: keptPickup, state: closesOpen && previous.state === 'sending' ? 'open' : 'claimed' };
        const plan = planSmsSubmission(journal, { fence, status: previous }, closesOpen ?
          { kind: 'close_unsubmitted' } : { kind: 'close_unsent', receipt: evidence });
        assert.deepEqual(observeSmsJournal(plan, keptPickup, fence, observedAt), permitted ? next.receipt : null);
      }
    }
    const otherPickups = [
      ['retry', retryEntry, previous.state === 'not_sent'],
      ['older_attempt_conflict', lateHold, previous.pickup !== null && previous.state !== 'conflict'],
      ['retry', { ...closed, pickup: retryPickup, at: newAt, closed_at: newAt,
        receipt: { ...closed.receipt, attempt: retryPickup.attempt, at: newAt } }, false],
    ] as const;
    for (const [kind, candidate, allowedChange] of otherPickups) {
      const next = { ...candidate, version: 8 };
      const edge = { intent: fence.intent, kind, from_version: 7, to_version: 8,
        from_attempt: previous.pickup?.attempt ?? 'missing', to_attempt: next.pickup.attempt } satisfies SmsStatusTransition;
      assert.ok(isSmsStatus(next));
      assert.equal(reconcileSmsStatus(previous, next, fence, edge, history.find).result,
        allowedChange ? 'accepted' : 'conflict', `${previous.state} via ${kind} to ${next.state}`);
    }
    assert.equal(planSmsSubmission({ pickup: keptPickup, state: 'open' }, { fence, status: previous },
      { kind: 'claim', sender: sendingIdentity })?.state ?? null, previous.state === 'sending' ? 'claimed' : null, previous.state);
  }
  assert.equal(planSmsSubmission({ pickup: keptPickup, state: 'open' }, { fence, status: adopted },
    { kind: 'claim', sender: { ...sendingIdentity, sender_binding: 'replaced' } }), null);
});

test('a timely adoption survives an unreadable journal and late evidence uses only the install clock', async () => {
  const reload = <T,>(value: T): T => JSON.parse(JSON.stringify(value));
  const approved: unknown = reload(intent);
  assert.ok(isSmsIntent(approved));
  const fence: SmsAdoptionFence = { ...sendingIdentity, intent: approved.id, accepted_at: queued.accepted_at, stop: null };
  const claimAt = '2026-01-02T03:05:00Z';
  const adoptedAt = '2026-01-02T03:06:00Z';
  const job = reserveSmsJob(approved, { fence, status: queued }, 'paired1', claimAt, [approved.text]);
  assert.ok(job);
  const ack = await acknowledgeSmsJob(reload(job));
  const adopted = await smsPickupForAck(job, ack, { fence, status: queued }, adoptedAt, null);
  assert.ok(adopted);
  const sending = { ...queued, state: 'sending', pickup: adopted, at: adoptedAt, version: 2 } satisfies SmsStatus;
  assert.deepEqual(reconcileSmsStatus(queued, sending, fence), { result: 'accepted', status: sending });

  const pending = { ...sending, at: '2026-01-02T03:20:00Z', version: 3 };
  const live = { fence, status: pending };
  const claim = { kind: 'claim', sender: sendingIdentity } as const;
  assert.deepEqual(reconcileSmsStatus(sending, { ...pending, state: 'unknown' }, fence), { result: 'invalid' });
  assert.deepEqual(reconcileSmsStatus(sending, pending, fence), { result: 'accepted', status: pending });
  assert.equal(planSmsSubmission(null, live, claim), null);
  assert.equal(await smsPickupForAck(job, ack, { fence, status: { ...queued, state: 'expired', version: 2, at: queued.expires_at } },
    pending.at, null), null);
  assert.deepEqual(await smsPickupForAck(job, ack, live, pending.at, reload(adopted)), adopted);

  const open = reload({ pickup: adopted, state: 'open' } satisfies SmsSubmissionJournal);
  const observedAt = '2026-01-02T03:21:00Z';
  assert.equal(observeSmsJournal(null, adopted, fence, observedAt), null);
  assert.equal(observeSmsJournal(open, adopted, fence, observedAt), null);
  for (const pickup of [
    { ...adopted, attempt: 'different' }, { ...adopted, sender_binding: 'changed' },
    { ...adopted, part_count: 2 }, { ...adopted, adopted_at: claimAt },
  ]) {
    assert.equal(planSmsSubmission(reload({ ...open, pickup }), live, claim), null);
    assert.equal(observeSmsJournal(reload({ state: 'claimed', pickup }), adopted, fence, observedAt), null);
  }
  assert.equal(planSmsSubmission(open, live, { ...claim, sender: { ...sendingIdentity, sender_binding: 'changed' } }), null);
  const claimed = reload(planSmsSubmission(open, reload(live), claim));
  assert.equal(claimed?.state, 'claimed');
  assert.equal(planSmsSubmission(claimed, live, claim), null);
  const indeterminate = observeSmsJournal(claimed, adopted, fence, observedAt);
  assert.ok(indeterminate);
  const unknown = { ...pending, state: 'unknown', at: observedAt, version: 4, receipt: indeterminate } satisfies SmsStatus;
  assert.deepEqual(reconcileSmsStatus(pending, unknown, fence), { result: 'accepted', status: unknown });
  assert.deepEqual(reconcileSmsStatus(unknown, { ...pending, at: observedAt, version: 5 }, fence), { result: 'conflict' });
  assert.equal(planSmsSubmission(open, { fence, status: reload(unknown) }, claim), null);
  assert.equal(planSmsSubmission(claimed, { fence, status: reload(unknown) }, claim), null);

  const { intent: intentId, line, attempt, phone } = adopted;
  const sent = { intent: intentId, line, attempt, phone, parts: [part(0, 'sent')] } satisfies SmsReceiptEvidence;
  assert.equal(planSmsSubmission({ ...open, receipt: sent }, live, claim), null);
  assert.equal(observeSmsJournal({ pickup: adopted, state: 'closed', receipt: sent }, adopted, fence, observedAt), null);
  const slowPhone = reload({ phone_at: '2026-01-02T03:04:00Z', evidence: sent });
  const fastPhone = reload({ phone_at: '2026-01-02T04:30:00Z', evidence: { ...sent, parts: [part(0, 'delivered')] } });
  const seenSent = '2026-01-02T03:22:00Z';
  assert.equal(observeSmsReceipt({ ...slowPhone.evidence, at: slowPhone.phone_at }, adopted, fence, seenSent), null);
  assert.equal(observeSmsReceipt(slowPhone.evidence, adopted, fence, slowPhone.phone_at), null);
  const observedSent = observeSmsReceipt(slowPhone.evidence, reload(adopted), fence, seenSent);
  assert.deepEqual(observedSent, { ...sent, at: seenSent });
  const fromUnknown = reconcileSmsReceipt(indeterminate, observedSent, adopted, fence);
  assert.ok(fromUnknown.result === 'accepted');
  const sentStatus = { ...unknown, state: 'sent', at: seenSent, version: 5, receipt: fromUnknown.receipt } satisfies SmsStatus;
  assert.deepEqual(reconcileSmsStatus(unknown, sentStatus, fence), { result: 'accepted', status: sentStatus });

  const seenDelivery = '2026-01-02T03:23:00Z';
  const observedDelivery = observeSmsReceipt(fastPhone.evidence, adopted, fence, seenDelivery);
  assert.deepEqual(observedDelivery, { ...fastPhone.evidence, at: seenDelivery });
  const delivery = reconcileSmsReceipt(sentStatus.receipt, observedDelivery, adopted, fence);
  assert.ok(delivery.result === 'accepted');
  const delivered = { ...sentStatus, state: 'delivered', at: seenDelivery, version: 6, receipt: delivery.receipt } satisfies SmsStatus;
  assert.deepEqual(reconcileSmsStatus(sentStatus, delivered, fence), { result: 'accepted', status: delivered });
  const replayAt = '2026-01-02T03:24:00Z';
  assert.deepEqual(reconcileSmsReceipt(delivery.receipt, observeSmsReceipt(fastPhone.evidence, adopted, fence, replayAt),
    adopted, fence), { result: 'keep', receipt: delivery.receipt });

  const latePhone = reload({ phone_at: slowPhone.phone_at, evidence: { ...sent, parts: [part(0, 'not_sent')] } });
  const contradiction = reconcileSmsReceipt(delivery.receipt, observeSmsReceipt(latePhone.evidence, adopted, fence, later), adopted, fence);
  assert.ok(contradiction.result === 'conflict');
  const hold = { ...delivered, state: 'conflict', at: later, version: 7, receipt: contradiction.receipt,
    conflict: contradiction.conflict } satisfies SmsStatus;
  assert.deepEqual(reconcileSmsStatus(reload(delivered), reload(hold), fence), { result: 'accepted', status: hold });
  assert.deepEqual(reconcileSmsStatus(hold, reload(delivered), fence), { result: 'keep', status: hold });
  assert.deepEqual(reconcileSmsStatus(hold, reload(hold), fence), { result: 'keep', status: hold });
  assert.equal(reserveSmsJob(approved, { fence, status: hold }, 'afterhold', later, [approved.text]), null);
});

test('restart keeps the winning submission decision and only a proven close enables retry', async () => {
  const fence: SmsAdoptionFence = { ...sendingIdentity, intent: queued.intent, accepted_at: queued.accepted_at, stop: null };
  const time = (minute: number) => `2026-01-02T03:${String(minute).padStart(2, '0')}:00Z`;
  const parts = ['  The blue sample is ready.', '\nThanks! '];
  const claim = { kind: 'claim', sender: sendingIdentity } as const;
  const close = { kind: 'close_unsubmitted' } as const;
  const reloaded = <T,>(value: T): T => JSON.parse(JSON.stringify(value));

  for (const closeWins of [true, false]) {
    const history = retiredAttempts();
    const jobA = reserveSmsJob(intent, { fence, status: queued }, 'attempta', time(5), parts);
    assert.ok(jobA);
    const ackA = await acknowledgeSmsJob(reloaded(jobA));
    const pickedA = await smsPickupForAck(jobA, ackA, { fence, status: queued }, time(5), null);
    assert.ok(pickedA);
    const sendingA = { ...queued, state: 'sending', pickup: pickedA, at: time(5), version: 2 } satisfies SmsStatus;
    let status: SmsStatus = sendingA;
    const handoff = () => ({ fence, status, findRetiredAttempt: history.find });
    const openA = { pickup: pickedA, state: 'open' } satisfies SmsSubmissionJournal;
    let stored = JSON.stringify(openA);
    const load = (): SmsSubmissionJournal => JSON.parse(stored);
    const submissions: string[] = [];
    const commit = (expected: string, version: number, plan: SmsSubmissionJournal | null) => {
      if (stored !== expected || status.version !== version || plan === null) return false;
      stored = JSON.stringify(plan);
      if (plan.state === 'claimed') submissions.push(plan.pickup.attempt);
      return true;
    };
    const update = (next: SmsStatus, transition?: SmsStatusTransition) => {
      const result = reconcileSmsStatus(reloaded(status), reloaded(next), fence, transition, history.find);
      assert.ok(result.result === 'accepted');
      if (transition?.kind === 'retry' && status.state === 'not_sent') history.retire(status);
      status = result.status;
    };

    const savedOpen = stored;
    const claimA = planSmsSubmission(load(), handoff(), claim);
    const closeA = planSmsSubmission(load(), handoff(), close);
    assert.equal(claimA?.state, 'claimed');
    assert.ok(closeA?.state === 'closed');
    assert.ok(commit(savedOpen, sendingA.version, closeWins ? closeA : claimA));
    assert.equal(commit(savedOpen, sendingA.version, closeWins ? claimA : closeA), false);
    assert.equal(planSmsSubmission(load(), handoff(), claim), null);
    assert.equal(planSmsSubmission(load(), handoff(), close), null);

    const failed = { intent: fence.intent, line: fence.line, phone: fence.phone, attempt: pickedA.attempt,
      parts: [part(0, 'not_sent'), part(1, 'not_sent')] } satisfies SmsReceiptEvidence;
    if (!closeWins) {
      const indeterminate = observeSmsJournal(load(), pickedA, fence, time(7));
      assert.ok(indeterminate);
      const uncertain = { ...sendingA, at: time(7), version: 3, state: 'unknown', receipt: indeterminate } satisfies SmsStatus;
      update(uncertain);
      const losingReceipt = observeSmsJournal(reloaded(closeA), pickedA, fence, time(8));
      assert.ok(losingReceipt);
      const falseClose = { ...sendingA, at: time(8), closed_at: time(8), version: 4, state: 'not_sent',
        receipt: losingReceipt } satisfies SmsStatus;
      assert.ok(isSmsStatus(falseClose));
      assert.deepEqual(reconcileSmsStatus(reloaded(status), reloaded(falseClose), fence), { result: 'conflict' });
      assert.deepEqual(handoff().status, uncertain);
      assert.equal(planSmsSubmission(load(), handoff(), close), null);
      assert.equal(planSmsSubmission(load(), handoff(), { kind: 'close_unsent', receipt: closeA.receipt }), null);
      const missing = { ...failed, parts: [failed.parts[0], part(1, 'unknown')] } satisfies SmsReceiptEvidence;
      assert.equal(planSmsSubmission(load(), handoff(), { kind: 'close_unsent', receipt: missing }), null);
      assert.equal(reserveSmsJob(intent, handoff(), 'attemptb', time(8), parts), null);
      assert.ok(commit(stored, status.version, planSmsSubmission(load(), handoff(), { kind: 'close_unsent', receipt: failed })));
    }
    const terminal = load();
    assert.ok(terminal.state === 'closed');
    assert.equal(terminal.receipt.parts === 'not_submitted', closeWins);
    assert.equal(planSmsSubmission(load(), handoff(), claim), null);
    const observedAt = closeWins ? time(6) : time(10);
    const firstReceipt = observeSmsJournal(terminal, pickedA, fence, observedAt);
    assert.ok(firstReceipt);
    assert.deepEqual(firstReceipt, { ...terminal.receipt, at: observedAt });
    const firstProof = reconcileSmsReceipt(null, firstReceipt, pickedA, fence);
    assert.ok(firstProof.result === 'accepted');
    const closedA = { ...sendingA, at: time(10), closed_at: time(10), version: status.version + 1, state: 'not_sent',
      receipt: firstProof.receipt } satisfies SmsStatus;
    assert.deepEqual(reconcileSmsStatus(status, { ...closedA, closed_at: time(8) }, fence), { result: 'conflict' });
    update(closedA);
    const backdated = { ...closedA, version: closedA.version + 1, at: time(9), closed_at: time(9),
      receipt: { ...closedA.receipt, at: time(9) } };
    assert.ok(isSmsStatus(backdated));
    assert.deepEqual(reconcileSmsStatus(closedA, backdated, fence), { result: 'conflict' });
    assert.equal(reserveSmsJob(intent, handoff(), 'attemptb', time(9), parts, pickedA.attempt), null);
    const jobB = reserveSmsJob(intent, handoff(), 'attemptb', time(11), parts, pickedA.attempt);
    assert.ok(jobB);

    if (closeWins) {
      // The phone verifies its already closed non-submission journal again.
      const corroboration = observeSmsJournal(terminal, pickedA, fence, time(12));
      assert.ok(corroboration);
      const merged = reconcileSmsReceipt(firstProof.receipt, corroboration, pickedA, fence);
      assert.deepEqual(merged, { result: 'keep', receipt: firstProof.receipt });
      const laterProof = { ...closedA, version: closedA.version + 1, at: time(12) };
      assert.deepEqual(reconcileSmsStatus(closedA, { ...laterProof, closed_at: time(12) }, fence), { result: 'conflict' });
      assert.deepEqual(reconcileSmsStatus(laterProof, { ...laterProof, closed_at: time(11) }, fence), { result: 'conflict' });
      update(laterProof);
      assert.deepEqual(reconcileSmsStatus(status, closedA, fence), { result: 'keep', status });
      assert.deepEqual(reconcileSmsStatus(status, reloaded(laterProof), fence), { result: 'keep', status });
    } else {
      const losingReceipt = observeSmsJournal(reloaded(closeA), pickedA, fence, time(12));
      assert.ok(losingReceipt);
      const rewritten = { ...closedA, version: closedA.version + 1, at: time(12), receipt: losingReceipt };
      assert.ok(isSmsStatus(rewritten));
      assert.deepEqual(reconcileSmsStatus(reloaded(status), reloaded(rewritten), fence), { result: 'conflict' });
      assert.deepEqual(handoff().status, closedA);
    }
    assert.equal(reserveSmsJob(intent, handoff(), 'too-late', late, parts, pickedA.attempt), null);

    const ackB = await acknowledgeSmsJob(reloaded(jobB));
    assert.equal(await smsPickupForAck(jobB, ackA, handoff(), time(13), null), null);
    assert.equal((await smsPickupForAck(jobB, ackB, handoff(), queued.expires_at, null))?.adopted_at, queued.expires_at);
    const pickedB = await smsPickupForAck(reloaded(jobB), ackB,
      { ...reloaded({ fence, status }), findRetiredAttempt: history.find }, time(13), null);
    assert.ok(pickedB);
    const sendingB = { ...sendingA, at: time(13), pickup: pickedB, version: status.version + 1 };
    const retry = { intent: fence.intent, kind: 'retry', from_version: status.version, to_version: sendingB.version,
      from_attempt: pickedA.attempt, to_attempt: pickedB.attempt } satisfies SmsStatusTransition;
    if (closeWins) {
      const prematureB = { ...sendingB, pickup: { ...pickedB, adopted_at: time(11) } };
      assert.ok(isSmsStatus(prematureB));
      assert.deepEqual(reconcileSmsStatus(status, prematureB, fence, retry, history.find), { result: 'conflict' });
      assert.equal(await smsPickupForAck(jobB, ackB, handoff(), time(11), null), null);
    }
    update(sendingB, retry);
    assert.equal(planSmsSubmission(reloaded(openA), handoff(), claim), null);
    assert.equal(planSmsSubmission(reloaded(terminal), handoff(), claim), null);
    assert.deepEqual(await smsPickupForAck(jobA, ackA, handoff(), late, pickedA), pickedA);

    stored = JSON.stringify({ pickup: pickedB, state: 'open' } satisfies SmsSubmissionJournal);
    assert.ok(commit(stored, status.version, planSmsSubmission(load(), handoff(), claim)));
    assert.equal(planSmsSubmission(load(), handoff(), claim), null);
    assert.equal(planSmsSubmission(load(), handoff(), close), null);
    const lateB = { ...failed, attempt: pickedB.attempt, at: late, parts: [part(0, 'delivery_first'), part(1, 'unknown')] } satisfies SmsReceipt;
    const received = reconcileSmsReceipt(null, lateB, pickedB, fence);
    assert.ok(received.result === 'accepted');
    update({ ...sendingB, at: late, version: status.version + 1, state: 'partial', receipt: received.receipt });
    const failedB = { ...failed, attempt: pickedB.attempt };
    assert.equal(reconcileSmsReceipt(received.receipt, observeSmsReceipt(failedB, pickedB, fence, later), pickedB, fence).result, 'conflict');
    assert.equal(planSmsSubmission(load(), handoff(), { kind: 'close_unsent', receipt: failedB }), null);

    const lateA = { ...failed, at: time(8), parts: [part(0, 'sent'), part(1, 'unknown')] } satisfies SmsReceipt;
    const retiredA = history.find(pickedA.attempt, status.version);
    assert.ok(retiredA);
    const contradiction = reconcileSmsReceipt(retiredA.receipt, lateA, pickedA, fence);
    assert.ok(contradiction.result === 'conflict');
    const held = { ...sendingA, at: later, version: status.version + 1, state: 'conflict',
      receipt: contradiction.receipt, conflict: contradiction.conflict } satisfies SmsStatus;
    update(held, { intent: fence.intent, kind: 'older_attempt_conflict', from_version: status.version, to_version: held.version,
      from_attempt: pickedB.attempt, to_attempt: pickedA.attempt });
    assert.equal(planSmsSubmission(load(), handoff(), claim), null);
    assert.equal(reserveSmsJob(intent, handoff(), 'attemptc', time(14), parts), null);
    assert.deepEqual(reconcileSmsStatus(reloaded(status), sendingB, fence, retry), { result: 'keep', status });
    assert.deepEqual(submissions, closeWins ? ['attemptb'] : ['attempta', 'attemptb']);
  }
});

test('overlapping reservations keep their original authorization across a same-tick closure and restart', async () => {
  const tick = '2026-01-02T03:06:00.000Z';
  const delayed = '2026-01-02T03:06:01.000Z';
  const fence: SmsAdoptionFence = { ...sendingIdentity, intent: intent.id, accepted_at: queued.accepted_at, stop: null };
  const history = retiredAttempts();
  const reload = <T,>(value: T): T => JSON.parse(JSON.stringify(value));
  const handoff = (status: SmsStatus) => ({ fence: reload(fence), status: reload(status), findRetiredAttempt: history.find });
  const claim = { kind: 'claim', sender: sendingIdentity } as const;
  const edge = (from: SmsStatus & { pickup: SmsPickup }, to: SmsStatus & { pickup: SmsPickup },
    kind: SmsStatusTransition['kind'] = 'retry') => ({
    intent: intent.id, kind, from_version: from.version, to_version: to.version,
    from_attempt: from.pickup.attempt, to_attempt: to.pickup.attempt,
  } satisfies SmsStatusTransition);
  const parts = [intent.text];
  const initial = handoff(queued);
  const a = reserveSmsJob(intent, initial, 'attempta', '2026-01-02T03:05:00Z', parts);
  const stale = reserveSmsJob(intent, initial, 'stale', tick, parts);
  assert.ok(a && stale);
  const staleAck = await acknowledgeSmsJob(reload(stale));
  const preparedBeforeClose = await smsPickupForAck(reload(stale), staleAck, initial, tick, null);
  const pickedA = await smsPickupForAck(a, await acknowledgeSmsJob(a), initial, tick, null);
  assert.ok(preparedBeforeClose && pickedA);
  const sendingA = { ...queued, at: tick, version: 2, state: 'sending', pickup: pickedA } satisfies SmsStatus;
  assert.deepEqual(reconcileSmsStatus(queued, sendingA, fence), { result: 'accepted', status: sendingA });

  const close = (sending: typeof sendingA) => {
    const { pickup } = sending;
    const claimed = planSmsSubmission({ pickup, state: 'open' }, handoff(sending), claim);
    assert.equal(claimed?.state, 'claimed');
    const evidence = { ...target, attempt: pickup.attempt, parts: [part(0, 'not_sent')] } satisfies SmsReceiptEvidence;
    const terminal = planSmsSubmission(reload(claimed), handoff(sending), { kind: 'close_unsent', receipt: evidence });
    assert.equal(terminal?.state, 'closed');
    const proof = reconcileSmsReceipt(null, observeSmsJournal(reload(terminal), pickup, fence, tick), pickup, fence);
    assert.ok(proof.result === 'accepted');
    const projection = { ...sending, version: sending.version + 1, state: 'not_sent', closed_at: tick,
      receipt: proof.receipt } satisfies SmsStatus;
    assert.deepEqual(reconcileSmsStatus(sending, projection, fence), { result: 'accepted', status: projection });
    return reload(projection);
  };
  const closedA = close(sendingA);
  assert.equal(stale.claimed_at, closedA.closed_at);
  assert.equal(stale.retry_of, null);
  for (const at of [tick, delayed]) {
    assert.equal(await smsPickupForAck(reload(stale), reload(staleAck), handoff(closedA), at, null), null);
  }
  const staleProjection = { ...sendingA, version: closedA.version + 1, pickup: preparedBeforeClose };
  assert.ok(isSmsStatus(staleProjection));
  assert.deepEqual(reconcileSmsStatus(closedA, staleProjection, fence, edge(closedA, staleProjection), history.find), { result: 'conflict' });
  assert.equal(reserveSmsJob(intent, handoff(closedA), 'attemptb', tick, parts), null);
  assert.equal(reserveSmsJob(intent, handoff(closedA), 'attemptb', tick, parts, 'unrelated'), null);
  assert.equal(await smsPickupForAck({ ...stale, retry_of: a.attempt }, staleAck, handoff(closedA), tick, null), null);

  const retry = reserveSmsJob(intent, handoff(closedA), 'attemptb', tick, parts, a.attempt);
  const overlapping = reserveSmsJob(intent, handoff(closedA), 'overlap', tick, parts, a.attempt);
  assert.ok(retry && overlapping);
  assert.equal(retry.retry_of, a.attempt);
  assert.equal(retry.claimed_at, stale.claimed_at);
  const repeatA = { ...closedA, version: closedA.version + 1 };
  const repeated = reconcileSmsStatus(closedA, repeatA, fence);
  assert.deepEqual(repeated, { result: 'accepted', status: repeatA });
  const retryAck = await acknowledgeSmsJob(reload(retry));
  const overlappingAck = await acknowledgeSmsJob(reload(overlapping));
  assert.equal(await smsPickupForAck(retry, retryAck, initial, tick, null), null);
  const pickedB = await smsPickupForAck(reload(retry), reload(retryAck), handoff(repeatA), tick, null);
  const preparedOverlap = await smsPickupForAck(reload(overlapping), reload(overlappingAck), handoff(repeatA), tick, null);
  assert.ok(pickedB && preparedOverlap);
  const sendingB = { ...sendingA, version: repeatA.version + 1, pickup: pickedB };
  const competingPickup = { ...sendingB, pickup: preparedOverlap };
  assert.deepEqual(reconcileSmsStatus(queued, { ...sendingB, version: 2 }, fence), { result: 'conflict' });
  assert.deepEqual(reconcileSmsStatus(repeatA, sendingB, fence, edge(repeatA, sendingB), history.find),
    { result: 'accepted', status: sendingB });
  assert.deepEqual(reconcileSmsStatus(sendingB, competingPickup, fence, edge(repeatA, competingPickup), history.find),
    { result: 'conflict' });
  history.retire(repeatA);
  assert.equal(await smsPickupForAck(overlapping, overlappingAck, handoff(sendingB), tick, null), null);
  assert.deepEqual(await smsPickupForAck(retry, retryAck, handoff(sendingB), late, reload(pickedB)), pickedB);
  assert.equal(await smsPickupForAck(retry, retryAck, handoff(sendingB), late, { ...pickedB, retry_of: null }), null);
  assert.equal(planSmsSubmission({ pickup: { ...pickedB, retry_of: 'other' }, state: 'open' }, handoff(sendingB), claim), null);

  const closedB = close(sendingB);
  assert.equal(overlapping.claimed_at, closedB.closed_at);
  assert.equal(await smsPickupForAck(reload(overlapping), reload(overlappingAck), handoff(closedB), delayed, null), null);
  const overlapProjection = { ...sendingA, version: closedB.version + 1, pickup: preparedOverlap };
  assert.ok(isSmsStatus(overlapProjection));
  assert.deepEqual(reconcileSmsStatus(closedB, overlapProjection, fence, edge(closedB, overlapProjection), history.find), { result: 'conflict' });

  const retired = history.find(a.attempt, closedB.version);
  assert.ok(retired);
  const lateA = observeSmsReceipt({ ...target, attempt: a.attempt, parts: [part(0, 'sent')] }, retired.pickup, fence, delayed);
  const contradiction = reconcileSmsReceipt(retired.receipt, lateA, retired.pickup, fence);
  assert.ok(contradiction.result === 'conflict');
  const hold = { ...sendingA, version: closedB.version + 1, at: delayed, state: 'conflict',
    receipt: contradiction.receipt, conflict: contradiction.conflict } satisfies SmsStatus;
  assert.deepEqual(reconcileSmsStatus(closedB, hold, fence, edge(closedB, hold, 'older_attempt_conflict'), history.find),
    { result: 'accepted', status: hold });
  const changedHistory = { ...hold, pickup: { ...hold.pickup, retry_of: 'unrelated' } };
  assert.ok(isSmsStatus(changedHistory));
  assert.deepEqual(reconcileSmsStatus(closedB, changedHistory, fence, edge(closedB, changedHistory, 'older_attempt_conflict'), history.find),
    { result: 'conflict' });
  assert.equal(reserveSmsJob(intent, handoff(hold), 'attemptc', delayed, parts, pickedB.attempt), null);
});

test('a third attempt resumes from an anchor and only exact retired evidence can hold it', async () => {
  const fence: SmsAdoptionFence = { ...sendingIdentity, intent: queued.intent, accepted_at: queued.accepted_at, stop: null };
  const history = retiredAttempts();
  const time = (minute: number) => `2026-01-02T03:0${minute}:00Z`;
  const reload = <T,>(value: T): T => JSON.parse(JSON.stringify(value));
  const change = (from: SmsStatus, next: SmsStatus, kind: SmsStatusTransition['kind']): SmsStatusTransition => {
    assert.ok(from.pickup && next.pickup);
    return { intent: fence.intent, kind, from_version: from.version, to_version: next.version,
      from_attempt: from.pickup.attempt, to_attempt: next.pickup.attempt };
  };
  const handoff = (status: SmsStatus) => ({ fence, status, findRetiredAttempt: history.find });
  const plan = ['  The blue sample is ready.', '\nThanks! '];
  const adopt = async (before: SmsStatus, attempt: string, at: string) => {
    const job = reserveSmsJob(intent, handoff(before), attempt, at, plan, before.state === 'not_sent' ? before.pickup.attempt : null);
    assert.ok(job);
    const adopted = await smsPickupForAck(job, await acknowledgeSmsJob(reload(job)), handoff(before), at, null);
    assert.ok(adopted);
    const status = { ...queued, state: 'sending', pickup: adopted, at, version: before.version + 1 } satisfies SmsStatus;
    const retry = before.state === 'not_sent' ? change(before, status, 'retry') : undefined;
    assert.deepEqual(reconcileSmsStatus(before, status, fence, retry, history.find), { result: 'accepted', status });
    if (before.state === 'not_sent') history.retire(before);
    return { status, job };
  };
  const close = (sending: SmsStatus & { state: 'sending'; pickup: SmsPickup }, at: string) => {
    const terminal = planSmsSubmission({ pickup: sending.pickup, state: 'open' }, handoff(sending), { kind: 'close_unsubmitted' });
    assert.ok(terminal?.state === 'closed');
    const receipt = observeSmsJournal(terminal, sending.pickup, fence, at);
    assert.ok(receipt);
    const status = { ...sending, state: 'not_sent', at, closed_at: at, version: sending.version + 1, receipt } satisfies SmsStatus;
    assert.deepEqual(reconcileSmsStatus(sending, status, fence), { result: 'accepted', status });
    return status;
  };

  const a = await adopt(queued, 'attempta', time(5));
  const closedA = close(a.status, time(6));
  const b = await adopt(closedA, 'attemptb', time(7));
  const closedB = close(b.status, time(8));
  assert.equal(reserveSmsJob(intent, { fence, status: closedB }, 'attemptc', time(9), plan, closedB.pickup.attempt), null);
  assert.equal(reserveSmsJob(intent, handoff(closedB), a.status.pickup.attempt, time(9), plan, closedB.pickup.attempt), null);
  const recycled = { ...a.job, claimed_at: time(9), retry_of: closedB.pickup.attempt };
  const recycledAck = await acknowledgeSmsJob(recycled);
  assert.ok(recycledAck);
  assert.equal(await smsPickupForAck(recycled, recycledAck, handoff(closedB), time(9), null), null);
  const c = await adopt(reload(closedB), 'attemptc', time(9));
  const retryC = change(closedB, c.status, 'retry');
  for (const missing of [undefined, () => undefined]) {
    assert.deepEqual(reconcileSmsStatus(closedB, c.status, fence, retryC, missing), { result: 'conflict' });
    assert.equal(await smsPickupForAck(c.job, await acknowledgeSmsJob(c.job),
      { fence, status: closedB, findRetiredAttempt: missing }, time(9), null), null);
  }
  const recycledStatus = { ...c.status, pickup: { ...c.status.pickup, attempt: recycled.attempt } };
  assert.ok(isSmsStatus(recycledStatus));
  assert.deepEqual(reconcileSmsStatus(closedB, recycledStatus, fence, change(closedB, recycledStatus, 'retry'), history.find),
    { result: 'conflict' });
  // The lookup is anchored to the prior version even after B has been retired.
  assert.deepEqual(reconcileSmsStatus(reload(closedA), reload(b.status), fence, change(closedA, b.status, 'retry'), history.find),
    { result: 'accepted', status: b.status });

  const newProof = { ...receipt, attempt: c.job.attempt, at: late };
  const observed = { ...c.status, at: late, state: 'partial', receipt: newProof, version: c.status.version + 1 } satisfies SmsStatus;
  const noHistoryRead = () => assert.fail('Ordinary status or version comparison must not consult attempt history');
  assert.deepEqual(reconcileSmsStatus(closedB, observed, fence, undefined, noHistoryRead), { result: 'refresh' });
  assert.deepEqual(reconcileSmsStatus(reload(c.status), observed, fence, undefined, noHistoryRead), { result: 'accepted', status: observed });

  const lateProof = { ...receipt, attempt: a.job.attempt, at: late };
  const conflicting = reconcileSmsReceipt(closedA.receipt, lateProof, a.status.pickup, fence);
  assert.ok(conflicting.result === 'conflict');
  const hold = { ...a.status, at: later, state: 'conflict', receipt: conflicting.receipt,
    conflict: conflicting.conflict, version: observed.version + 1 } satisfies SmsStatus;
  const olderHold = change(observed, hold, 'older_attempt_conflict');
  const resumed = reload(observed);
  for (const lookup of [undefined, () => undefined, () => null, () => closedB,
    () => ({ ...closedA, sender_binding: 'changed', pickup: { ...closedA.pickup, sender_binding: 'changed' } }),
    () => ({ ...closedA, version: resumed.version }), () => ({ ...closedA, receipt: { ...closedA.receipt, at: time(5) } }),
  ] satisfies (SmsAttemptLookup | undefined)[]) {
    assert.deepEqual(reconcileSmsStatus(resumed, hold, fence, olderHold, lookup), { result: 'conflict' });
  }
  for (const altered of [
    { ...hold, pickup: { ...hold.pickup, part_count: 1 }, conflict: { ...hold.conflict, parts: [part(0, 'sent')] } },
    { ...hold, pickup: { ...hold.pickup, claimed_at: '2026-01-02T03:04:30Z' } },
    { ...hold, pickup: { ...hold.pickup, adopted_at: '2026-01-02T03:05:30Z' } },
    { ...hold, receipt: { ...hold.receipt, at: time(5) } },
    { ...hold, pickup: { ...hold.pickup, attempt: 'fabricated' },
      receipt: { ...hold.receipt, attempt: 'fabricated' }, conflict: { ...hold.conflict, attempt: 'fabricated' } },
  ]) {
    assert.ok(isSmsStatus(altered));
    assert.deepEqual(reconcileSmsStatus(resumed, altered, fence, change(resumed, altered, 'older_attempt_conflict'), history.find),
      { result: 'conflict' });
  }
  assert.deepEqual(reconcileSmsStatus(resumed, reload(hold), fence, olderHold, history.find), { result: 'accepted', status: hold });
  assert.deepEqual(reconcileSmsStatus(hold, reload(hold), fence, olderHold, noHistoryRead), { result: 'keep', status: hold });
  assert.deepEqual(reconcileSmsStatus(hold, resumed, fence, undefined, noHistoryRead), { result: 'keep', status: hold });
  assert.deepEqual(reconcileSmsStatus(hold, { ...hold, conflict: { ...hold.conflict, at: later } },
    fence, olderHold, noHistoryRead), { result: 'conflict' });
});

test('a Brief reply keeps its matter through approval, pickup, retry, late evidence and status recovery', async () => {
  const origin = { kind: 'brief_text', matter: 'matter1', message: 'text1', thread: intent.origin.thread } as const;
  const approved = { ...intent, origin } satisfies SmsIntent;
  const links = new Map([['text1', ['matter1', 'matter2']], ['text2', ['matter2']]]);
  assert.ok(links.get(origin.message)?.includes(origin.matter));
  const requestId = 'request-sample';
  const approvals = new Map([[requestId, JSON.stringify(approved)]]);
  links.set('text1', ['matter3']);
  const fromReload: unknown = JSON.parse(approvals.get(requestId) ?? 'null');
  assert.ok(isSmsIntent(fromReload));
  assert.deepEqual(fromReload.origin, origin);
  assert.equal(links.get(origin.message)?.includes(origin.matter), false);
  assert.ok(isSameSmsIntent(fromReload, approved));
  for (const other of [
    { ...origin, matter: 'matter2' }, { ...origin, matter: 'matter3' }, { ...origin, message: 'text2' },
    { ...origin, thread: null }, intent.origin, { kind: 'call', matter: origin.matter, call: 'call1' },
  ] as const) {
    const changed = { ...approved, origin: other };
    assert.ok(isSmsIntent(changed));
    assert.equal(isSameSmsIntent(fromReload, changed), false);
  }
  assert.equal(isSmsIntent({ ...approved, origin: { ...origin, message: undefined } }), false);
  assert.equal(isSmsIntent({ ...approved, origin: { ...origin, matter: '' } }), false);
  assert.equal(isSmsIntent({ ...approved, origin: { ...origin, thread: 'bad thread' } }), false);

  const accepted: SmsAcceptance = { ...sendingIdentity, intent: approved.id, accepted_at: queued.accepted_at };
  const open: SmsAdoptionFence = { ...accepted, stop: null };
  const initial = { fence: open, status: queued };
  const savedCopy = (value: unknown): unknown => JSON.parse(JSON.stringify(value));
  const plan = ['  The blue sample is ready.', '\nThanks! '];

  const reservedA = reserveSmsJob(fromReload, initial, 'attempta', '2026-01-02T03:05:00Z', plan);
  assert.ok(reservedA);
  assert.deepEqual(reservedA, { ...accepted, attempt: 'attempta', retry_of: null, claimed_at: '2026-01-02T03:05:00Z',
    expires_at: queued.expires_at, to: approved.to, parts: plan });
  assert.deepEqual(reserveSmsJob(approved, initial, reservedA.attempt, reservedA.claimed_at, plan), reservedA);
  assert.equal(reserveSmsJob(approved, initial, 'attempta', queued.expires_at, plan)?.claimed_at, queued.expires_at);
  assert.equal(reserveSmsJob(approved, initial, 'attempta', reservedA.claimed_at, ['Different words.']), null);
  assert.equal(reserveSmsJob(approved, { ...initial, fence: { ...open, phone: 'otherphone' } }, 'attempta', reservedA.claimed_at, plan), null);

  const phoneJournalA = JSON.stringify(reservedA);
  const savedA: unknown = JSON.parse(phoneJournalA);
  assert.ok(isSmsReservedJob(savedA));
  assert.equal(isSmsReservedJob({ ...savedA, retry_of: undefined }), false);
  assert.equal(isSmsReservedJob({ ...savedA, retry_of: savedA.attempt }), false);
  assert.equal(isSmsReservedJob({ ...savedA, origin: approved.origin }), false);
  assert.equal(isSmsReservedJob({ ...savedA, expires_at: '2026-01-02T03:20:05.006Z' }), false);
  assert.equal(isSmsReservedJob({ ...savedA, parts: [' ', '\n'] }), false);
  assert.equal(isSmsReservedJob({ ...savedA, parts: Array(SMS_MAX_PARTS + 1).fill('x') }), false);
  assert.equal(isSmsReservedJob({ ...savedA, parts: ['a'.repeat(SMS_MAX_TEXT_BYTES + 1)] }), false);
  assert.equal(isSmsPickup(savedA, accepted), false);
  const ackA = await acknowledgeSmsJob(savedA);
  assert.ok(ackA);
  assert.deepEqual(Object.keys(ackA), ['intent', 'attempt', 'phone', 'digest']);
  assert.equal(ackA.digest, '38a4c6c02b9367bcc3c3b4b1e35adcf2cab98bf003b4c4395818e9f916c36130');
  assert.deepEqual(await acknowledgeSmsJob(Object.fromEntries(Object.entries(savedA).reverse())), ackA);
  assert.equal(isSmsPickup(ackA, accepted), false);

  const atA = '2026-01-02T03:05:10Z';
  for (const change of [
    { to: '+12025550102' }, { parts: ['  The blue sample is ready', '.\nThanks! '] },
    { parts: ['  The blue sample is ready.', '\nThanks? '] }, { attempt: 'unrelated' },
    { phone: 'otherphone' }, { sender_binding: 'otherbinding' }, { retry_of: 'earlier' },
  ]) {
    const otherAck = await acknowledgeSmsJob({ ...savedA, ...change });
    assert.ok(otherAck);
    assert.equal(await smsPickupForAck(reservedA, otherAck, initial, atA, null), null);
    // Even with the original IDs on the acknowledgement, the wrong bytes fail.
    assert.equal(await smsPickupForAck(reservedA, { ...ackA, digest: otherAck.digest }, initial, atA, null), null);
  }
  assert.equal((await smsPickupForAck(reservedA, ackA, initial, queued.expires_at, null))?.adopted_at, queued.expires_at);
  assert.equal((await smsPickupForAck(reservedA, ackA, initial, late, null))?.adopted_at, late);
  assert.ok(await smsPickupForAck(reservedA, ackA, initial, '2026-01-02T03:19:05.005Z', null));
  const adoptedA = await smsPickupForAck(reservedA, savedCopy(ackA), initial, atA, null);
  assert.ok(adoptedA);
  const sendingA = { ...queued, at: atA, pickup: adoptedA, version: 2, state: 'sending' } satisfies SmsStatus;
  assert.deepEqual(await smsPickupForAck(savedCopy(reservedA), savedCopy(ackA), { fence: open, status: sendingA }, late, savedCopy(adoptedA)), adoptedA);
  const unsentA = { intent: adoptedA.intent, line: adoptedA.line, phone: adoptedA.phone, attempt: adoptedA.attempt,
    at: '2026-01-02T03:06:00Z', parts: 'not_submitted' } satisfies SmsReceipt;
  const keptA = reconcileSmsReceipt(null, unsentA, adoptedA, accepted);
  assert.ok(keptA.result === 'accepted');
  const closedAt = '2026-01-02T03:10:00Z';
  const closedA = { ...sendingA, at: closedAt, closed_at: closedAt, receipt: keptA.receipt, version: 3, state: 'not_sent' } satisfies SmsStatus;

  // Effects records the explicit retry after durably observing A's non-send.
  const retired = retiredAttempts();
  const retryHandoff: SmsHandoffState = { fence: open, status: savedCopy(closedA) as SmsStatus, findRetiredAttempt: retired.find };
  const earlyClaim = '2026-01-02T03:09:59.999Z';
  assert.equal(reserveSmsJob(approved, { fence: open, status: sendingA }, 'attemptb', closedA.at, plan), null);
  assert.equal(reserveSmsJob(approved, retryHandoff, 'attemptb', earlyClaim, plan, adoptedA.attempt), null);
  assert.equal(reserveSmsJob(approved, retryHandoff, adoptedA.attempt, closedA.at, plan, adoptedA.attempt), null);
  const reservedB = reserveSmsJob(approved, retryHandoff, 'attemptb', closedA.at, plan, adoptedA.attempt);
  assert.ok(reservedB);
  const ackB = await acknowledgeSmsJob(savedCopy(reservedB));
  const atB = '2026-01-02T03:11:00Z';
  const premature = { ...reservedB, claimed_at: earlyClaim };
  const prematureAck = await acknowledgeSmsJob(premature);
  assert.ok(prematureAck);
  assert.equal(await smsPickupForAck(premature, prematureAck, retryHandoff, atB, null), null);
  assert.equal(await smsPickupForAck(reservedB, ackA, retryHandoff, atB, null), null);
  assert.equal((await smsPickupForAck(reservedB, ackB, retryHandoff, queued.expires_at, null))?.adopted_at, queued.expires_at);
  const adoptedB = await smsPickupForAck(reservedB, ackB, retryHandoff, atB, null);
  assert.ok(adoptedB);
  const sendingB = { ...queued, at: atB, pickup: adoptedB, version: 4, state: 'sending' } satisfies SmsStatus;
  const retry = { intent: accepted.intent, kind: 'retry', from_version: 3, to_version: 4,
    from_attempt: adoptedA.attempt, to_attempt: adoptedB.attempt } satisfies SmsStatusTransition;
  const backdated = { ...sendingB, at: '2026-01-02T03:08:00Z', pickup: { ...adoptedB,
    claimed_at: '2026-01-02T03:07:00Z', adopted_at: '2026-01-02T03:08:00Z' } };
  assert.ok(isSmsStatus(backdated));
  assert.deepEqual(reconcileSmsStatus(closedA, backdated, accepted, retry, retired.find), { result: 'conflict' });
  assert.deepEqual(reconcileSmsStatus(closedA, { ...sendingB, pickup: { ...adoptedB, claimed_at: earlyClaim } },
    accepted, retry, retired.find), { result: 'conflict' });

  const partB = { ...unsentA, attempt: adoptedB.attempt, at: '2026-01-02T03:12:00Z',
    parts: [part(0, 'sent'), part(1, 'unknown')] } satisfies SmsReceipt;
  const keptB = reconcileSmsReceipt(null, savedCopy(partB), adoptedB, accepted);
  assert.ok(keptB.result === 'accepted');
  const partialB = { ...sendingB, at: partB.at, version: 5, state: 'partial', receipt: keptB.receipt } satisfies SmsStatus;
  const sentB = { ...partB, at: late, parts: [part(0, 'sent'), part(1, 'delivered')] } satisfies SmsReceipt;
  const finishedB = reconcileSmsReceipt(savedCopy(keptB.receipt), savedCopy(sentB), savedCopy(adoptedB), accepted);
  assert.ok(finishedB.result === 'accepted');
  const lateB = { ...partialB, at: later, version: 6, state: 'sent', receipt: finishedB.receipt } satisfies SmsStatus;

  const savedInstall: unknown = savedCopy(adoptedA);
  assert.deepEqual(reconcileSmsReceipt(keptA.receipt, savedCopy(unsentA), savedInstall, accepted), { result: 'keep', receipt: keptA.receipt });
  const lateA = { ...unsentA, at: '2026-01-02T03:08:00Z', parts: [part(0, 'sent'), part(1, 'unknown')] } satisfies SmsReceipt;
  const contradiction = reconcileSmsReceipt(savedCopy(keptA.receipt), savedCopy(lateA), savedInstall, accepted);
  assert.ok(contradiction.result === 'conflict');
  const held = { ...sendingA, at: '2026-01-02T03:27:00Z', version: 7, state: 'conflict',
    receipt: contradiction.receipt, conflict: contradiction.conflict } satisfies SmsStatus;
  const olderHold = { intent: accepted.intent, kind: 'older_attempt_conflict', from_version: 6, to_version: 7,
    from_attempt: adoptedB.attempt, to_attempt: adoptedA.attempt } satisfies SmsStatusTransition;

  assert.deepEqual(reconcileSmsStatus(null, sendingB, accepted), { result: 'refresh' });
  assert.deepEqual(reconcileSmsStatus(savedCopy(closedA), sendingB, accepted), { result: 'conflict' });
  assert.deepEqual(reconcileSmsStatus(savedCopy(lateB), held, accepted), { result: 'conflict' });
  for (const authority of [{ ...retry, intent: 'other' }, { ...retry, from_version: 2 },
    { ...retry, to_attempt: adoptedA.attempt }, olderHold]) {
    assert.deepEqual(reconcileSmsStatus(savedCopy(closedA), sendingB, accepted, authority, retired.find), { result: 'conflict' });
  }
  assert.deepEqual(reconcileSmsStatus(savedCopy(lateB), held, accepted, { ...olderHold, from_attempt: adoptedA.attempt }), { result: 'conflict' });

  // The install supplies the consecutive retained projections on gap recovery.
  const history = [
    { status: queued }, { status: sendingA }, { status: closedA },
    { status: sendingB, transition: retry }, { status: partialB }, { status: lateB }, { status: held, transition: olderHold },
  ];
  let seen: SmsStatus | null = null;
  for (const entry of history) {
    const update = reconcileSmsStatus(savedCopy(seen), savedCopy(entry.status), accepted,
      savedCopy(entry.transition ?? null) ?? undefined, retired.find);
    assert.ok(update.result === 'accepted');
    if (entry.transition?.kind === 'retry' && seen?.state === 'not_sent') retired.retire(seen);
    seen = update.status;
    if (seen.version === sendingA.version) {
      // This consumer last read A in flight. Reconnect reveals a gap, so it
      // keeps this anchor and consumes the missing records below.
      assert.deepEqual(reconcileSmsStatus(savedCopy(seen), held, accepted, olderHold), { result: 'refresh' });
    }
    assert.deepEqual(reconcileSmsStatus(savedCopy(seen), savedCopy(entry.status), accepted, entry.transition), { result: 'keep', status: seen });
  }
  assert.deepEqual(seen, held);
  assert.equal(Object.hasOwn(held, 'to') || Object.hasOwn(held, 'text') || Object.hasOwn(held, 'origin'), false);
  assert.ok(isSameSmsIntent(fromReload, approved));
  assert.deepEqual(reconcileSmsStatus(savedCopy(seen), sendingB, accepted, retry), { result: 'keep', status: held });
  assert.deepEqual(reconcileSmsStatus(savedCopy(seen), { ...sendingB, version: 8 }, accepted,
    { ...retry, from_version: 7, to_version: 8 }), { result: 'conflict' });
  assert.equal(reserveSmsJob(approved, { fence: open, status: held }, 'attemptc', held.at, plan), null);
  assert.equal(await smsPickupForAck(reservedB, ackB, { fence: open, status: held }, atB, null), null);

  const waitingApproval = { ...approved, id: 'waiting1' };
  const waiting = { ...queued, intent: waitingApproval.id };
  const waitingFence = { ...open, intent: waitingApproval.id };
  const waitingJob = reserveSmsJob(waitingApproval, { fence: waitingFence, status: waiting }, 'waitingattempt', reservedA.claimed_at, plan);
  assert.ok(waitingJob);
  const waitingAck = await acknowledgeSmsJob(waitingJob);
  assert.ok(waitingAck);
  const expired = { ...waiting, state: 'expired', at: waiting.expires_at, version: 2 } satisfies SmsStatus;
  assert.deepEqual(reconcileSmsStatus(waiting, savedCopy(expired), waitingFence), { result: 'accepted', status: expired });
  assert.equal(await smsPickupForAck(waitingJob, waitingAck, { fence: waitingFence, status: expired }, waiting.expires_at, null), null);
  assert.equal(await smsPickupForAck(waitingJob, waitingAck, { fence: waitingFence, status: expired }, atB, null), null);

  const stoppedApproval = { ...approved, id: 'stop1', sender_binding: 'stopbinding' };
  const stoppedFence = { ...open, intent: stoppedApproval.id, sender_binding: stoppedApproval.sender_binding };
  const stoppedWaiting = { ...queued, intent: stoppedFence.intent, sender_binding: stoppedFence.sender_binding };
  const stopJob = reserveSmsJob(stoppedApproval, { fence: stoppedFence, status: stoppedWaiting }, 'stoppedattempt', reservedA.claimed_at, plan);
  assert.ok(stopJob);
  const stoppedAck = await acknowledgeSmsJob(stopJob);
  assert.ok(stoppedAck);
  const stop = planSmsPreAdoptionStop(stoppedWaiting, stoppedFence,
    { ...sendingIdentity, sender_binding: stoppedFence.sender_binding, state: 'revoked', source_revision: 'stoprev1' }, closedA.at);
  assert.ok(stop);
  const restoredStop: typeof stop = JSON.parse(JSON.stringify(stop));
  assert.deepEqual(reconcileSmsStatus(stoppedWaiting, restoredStop.status, stoppedFence), { result: 'accepted', status: stop.status });
  assert.equal(await smsPickupForAck(stopJob, stoppedAck, restoredStop, atB, null), null);
});

test('a permanent revocation can atomically stop an unadopted SMS and fence a stale acknowledgement after restart', async () => {
  const open: SmsAdoptionFence = { ...sendingIdentity, intent: intent.id, accepted_at: queued.accepted_at, stop: null };
  const initial = { fence: open, status: queued };
  const reserved = reserveSmsJob(intent, initial, 'attempt1', '2026-01-02T03:06:00Z', [intent.text]);
  assert.ok(reserved);
  const ack = await acknowledgeSmsJob(reserved);
  assert.ok(ack);
  const stoppedAt = '2026-01-02T03:10:00Z';
  const waitingAtCutoff = { ...queued, at: queued.expires_at, version: 2, state: 'expired' };
  let source: SmsSenderRevocation = { ...sendingIdentity, state: 'revoked', source_revision: 'source1' };
  assert.equal(planSmsPreAdoptionStop(queued, open, null, stoppedAt), null);
  assert.equal(planSmsPreAdoptionStop(queued, open, { ...source, state: 'unavailable' }, stoppedAt), null);
  assert.equal(planSmsPreAdoptionStop(queued, open, { ...source, sender_binding: 'otherbinding' }, stoppedAt), null);
  assert.equal(planSmsPreAdoptionStop(queued, open, { ...source, source_revision: '' }, stoppedAt), null);
  assert.equal(planSmsPreAdoptionStop(waitingAtCutoff, open, source, queued.expires_at), null);
  assert.equal(planSmsPreAdoptionStop(queued, open, source, queued.expires_at)?.status.at, queued.expires_at);
  assert.ok(planSmsPreAdoptionStop(queued, open, source, '2026-01-02T03:19:05.005Z'));
  assert.deepEqual(reconcileSmsStatus(queued, waitingAtCutoff, open), { result: 'accepted', status: waitingAtCutoff });

  const couldAdopt = await smsPickupForAck(reserved, ack, initial, '2026-01-02T03:09:00Z', null);
  assert.ok(couldAdopt);
  const alreadyAdopted = { ...queued, version: 2, state: 'sending', at: couldAdopt.adopted_at, pickup: couldAdopt };
  assert.equal(planSmsPreAdoptionStop(alreadyAdopted, open, source, stoppedAt), null);

  let durable: { status: SmsStatus; fence: SmsAdoptionFence } = { status: queued, fence: open };
  const commitStop = ({ expected_version, fence, status }: SmsPreAdoptionStopPlan) => {
    if (durable.status.version !== expected_version || durable.status.state !== 'queued' || durable.status.pickup !== null ||
        durable.fence.stop !== null || source.source_revision !== fence.stop.source_revision) {
      return false;
    }
    durable = { fence, status };
    return true;
  };
  const stale = planSmsPreAdoptionStop(queued, open, source, stoppedAt);
  assert.ok(stale);
  source = { ...source, source_revision: 'source2' };
  assert.equal(commitStop(stale), false);
  assert.deepEqual(durable, { status: queued, fence: open });
  const proposal = planSmsPreAdoptionStop(queued, open, source, stoppedAt);
  assert.ok(proposal);
  const stopped = { ...queued, at: stoppedAt, version: 2, state: 'stopped' };
  assert.deepEqual(proposal.status, stopped);
  assert.equal(proposal.fence.stop.source_revision, source.source_revision);
  assert.equal(commitStop(proposal), true);
  assert.equal(commitStop(proposal), false);

  const restored: typeof durable = JSON.parse(JSON.stringify(durable));
  const delayedAck: unknown = JSON.parse(JSON.stringify(ack));
  assert.ok(isSmsStatus(restored.status));
  assert.equal(reserveSmsJob(intent, restored, 'attempt2', '2026-01-02T03:11:00Z', [intent.text]), null);
  assert.equal(await smsPickupForAck(reserved, delayedAck, restored, '2026-01-02T03:11:00Z', null), null);
  assert.equal(await smsPickupForAck(reserved, delayedAck, restored, late, null), null);
  assert.deepEqual(reconcileSmsStatus(queued, restored.status, open), { result: 'accepted', status: stopped });
  assert.deepEqual(reconcileSmsStatus(restored.status, queued, open), { result: 'keep', status: stopped });
  assert.deepEqual(reconcileSmsStatus(restored.status, stopped, open), { result: 'keep', status: stopped });
  assert.equal(isSmsStatus({ ...stopped, pickup: couldAdopt }), false);
  assert.equal(isSmsStatus({ ...stopped, receipt }), false);
  assert.equal(isSmsStatus({ ...stopped, at: queued.expires_at }), true);
  assert.equal(isSmsStatus({ ...stopped, source_revision: source.source_revision }), false);
  for (const next of [alreadyAdopted, waitingAtCutoff, { ...queued, at: stoppedAt }, { ...stopped, at: '2026-01-02T03:11:00Z' }]) {
    assert.deepEqual(reconcileSmsStatus(restored.status, { ...next, version: 3 }, open), { result: 'conflict' });
  }
  assert.deepEqual(reconcileSmsStatus(alreadyAdopted, { ...stopped, version: 3 }, open), { result: 'conflict' });

  const replacement = { ...intent, id: 'intent2', sender_binding: 'binding2' };
  const replacementFence = { ...open, intent: replacement.id, sender_binding: replacement.sender_binding, accepted_at: stoppedAt };
  const replacementStatus = { ...queued, intent: replacement.id, sender_binding: replacement.sender_binding,
    accepted_at: stoppedAt, at: stoppedAt, expires_at: '2026-01-02T03:25:00Z' };
  assert.equal(reserveSmsJob(replacement, restored, 'attempt2', stoppedAt, [intent.text]), null);
  assert.ok(reserveSmsJob(replacement, { fence: replacementFence, status: replacementStatus }, 'attempt2', stoppedAt, [intent.text]));
});

test('the v2 job digest matches Android and rejects incompatible payloads', async () => {
  const job = {
    protocol: 2, intent: 'intent664', line: 'line664', phone: 'phone664', sender_binding: 'binding664',
    accepted_at: '2026-12-23T10:00:00.001Z', attempt: 'attempt664', expires_at: '2026-12-23T10:15:00.001Z',
    to: '+13605550131', text: 'Meet at noon.',
  } satisfies SmsJob;
  assert.ok(isSmsJob(job));
  assert.equal(await smsJobDigest(job), '861abd2f16c1af92fb87526420338a780dd8ba72a9d12a67ce1aa4371180b449');
  for (const bad of [{ protocol: 1 }, { files: [] }, { expires_at: '2026-12-23T10:15:00Z' },
    { to: '3605550131' }, { text: '  ' }, { text: 'é'.repeat(1025) }]) {
    assert.equal(isSmsJob({ ...job, ...bad }), false);
  }
  assert.ok(isSmsJob({ ...job, text: 'é'.repeat(1024) }));
});
