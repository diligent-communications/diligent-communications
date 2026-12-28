// Send once. A draft is sent at most once, ever, and a claim closes on
// evidence only. Every test counts the send requests that reached the pretend
// Gmail: for one draft there is never more than one. No test and no check
// sends to a real mailbox: the pretend Gmail is a function in this process.
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { after, before, test } from 'node:test';
import type { Write } from '../../../contracts/operation.ts';
import { GMAIL_READ } from '../../connections/src/connections.ts';
import { GMAIL_MESSAGE_ID } from '../../connections/src/google.ts';
import type { GmailBehaviour, PretendMailbox, SeenRequest } from '../../connections/test/helpers/pretend-gmail.ts';
import { PART_TABLES } from '../../host/src/parts.ts';
import { trialTallies } from '../../host/src/trial-tallies.ts';
import { REPOSITORY, startInstall } from '../../host/test/helpers/local-install.ts';
import { scheduledMailCheck } from '../../sources/src/mail-check.ts';
import { mailSetUp, newSub, nobody, sorter, you } from '../../sources/test/helpers/mail-install.ts';
import type { MailSetup } from '../../sources/test/helpers/mail-install.ts';
import { wholeDatabase } from '../../sources/test/helpers/pretend-mailbox.ts';
import { openStore } from '../../store/src/store.ts';
import type { Store } from '../../store/src/store.ts';
import { HOLD_LAPSE_MS, effectsTables } from '../src/fence.ts';
import { sendOperations } from '../src/send.ts';

// Marked words: a mail's subject, text and addresses. None may reach a row,
// a kept answer, an activity line or an answer.
const MARKS = /SEND[A-Z]*MARK|send-address-mark/;
const text = '  SENDBODYMARK <b> & more\n\nsecond SENDBODYMARK line\n';
const subject = 'SENDSUBJECTMARK porch steps';
const mail = { kind: 'new', to: 'send-to@send-address-mark.example', cc: 'send-cc@send-address-mark.example', subject, text };
const YEAR_MS = 365 * 24 * 3_600_000;
// `it` gives up on Gmail after 400 ms, for the tests where Gmail does not
// answer. `slow` waits 20 seconds, for the tests that hold a request at the
// pretend Gmail and let it go while its caller is still waiting.
let it: MailSetup;
let slow: MailSetup;

before(async () => {
  it = await mailSetUp({ waitMs: 400, fields: 'honoured' });
  slow = await mailSetUp({ waitMs: 20_000, fields: 'honoured' });
});
after(async () => {
  await it?.close();
  await slow?.close();
});

type Drafted = { on: MailSetup; account: string; box: PretendMailbox; draft: string; version: string; send: { account: string; draft: string; version: string }; where: { account: string; draft: string } };
type After = { after(fn: () => void): void };

// A connected mailbox with one unsent draft in it.
async function drafted(fields: Record<string, unknown> = {}, on: MailSetup = it): Promise<Drafted> {
  const sub = newSub();
  const account = await on.connect(sub);
  const saved = await on.run(you, 'draft_save', { ...mail, ...fields, account });
  assert.equal(saved.result, 'saved');
  const draft = String(saved.draft);
  const version = String(saved.version);
  return { on, account, box: on.gmail.mailbox(sub), draft, version, send: { account, draft, version }, where: { account, draft } };
}

const pathOf = (request: SeenRequest) => new URL(request.url).pathname.replace('/gmail/v1/users/me/', '');
const isSend = (request: SeenRequest) => request.method === 'POST' && pathOf(request) === 'drafts/send';
const isDraftRead = (request: SeenRequest, format: string) => request.method === 'GET' && /^drafts\/[^/]+$/.test(pathOf(request)) && new URL(request.url).searchParams.get('format') === format;
const isDraftWrite = (request: SeenRequest) => (request.method === 'PUT' || request.method === 'DELETE') && /^drafts\/[^/]+$/.test(pathOf(request));
const isSearch = (request: SeenRequest) => request.method === 'GET' && pathOf(request) === 'messages';
const gmailMessageIdOfLength = (length: number) => `<${'a'.repeat(length - '<@mail.gmail.com>'.length)}@mail.gmail.com>`;

// How many send requests reached the pretend Gmail since `from`, whatever it
// then answered, or did not.
function sends(from: number, on: MailSetup = it): number {
  return on.gmail.calls.slice(from).filter(isSend).length;
}

// The Gmail calls since `from`: method, path and format or search.
function calls(from: number, on: MailSetup = it): string[] {
  return on.gmail.calls.slice(from).map((request) => {
    const parsed = new URL(request.url);
    const more = parsed.searchParams.get('format') ?? parsed.searchParams.get('q') ?? '';
    return `${request.method} ${pathOf(request)}${more === '' ? '' : ` ${more}`}`;
  });
}

type ClaimRow = { state: string; kind: string | null; holder: string | null; held_at: string | null; request_id: string | null; message_id: string | null; reason: string | null; claimed_at: string | null; deleted_at: string | null; closed_at: string | null; sent_message: string | null };
async function rows(one: Drafted): Promise<ClaimRow[]> {
  return one.on.store.rows<ClaimRow>('SELECT state, kind, holder, held_at, request_id, message_id, reason, claimed_at, deleted_at, closed_at, sent_message FROM effects_send_claims WHERE account = ? AND draft = ?', one.account, one.draft);
}
const states = async (one: Drafted) => (await rows(one)).map((row) => row.state);

// Moves every time in the table back, as that much time passing would.
async function pass(on: MailSetup, ms: number): Promise<void> {
  const all = await on.store.rows<{ account: string; draft: string; held_at: string | null; claimed_at: string | null; deleted_at: string | null; closed_at: string | null }>('SELECT account, draft, held_at, claimed_at, deleted_at, closed_at FROM effects_send_claims');
  const back = (at: string | null) => (at === null ? null : new Date(Date.parse(at) - ms).toISOString());
  for (const row of all) {
    await on.database.prepare('UPDATE effects_send_claims SET held_at = ?, claimed_at = ?, deleted_at = ?, closed_at = ? WHERE account = ? AND draft = ?').bind(back(row.held_at), back(row.claimed_at), back(row.deleted_at), back(row.closed_at), row.account, row.draft).run();
  }
}

// Stops the clock a hold is timed by, `Date.now` in this process where the
// parts run, until the returned function or the test's end lets it go. Until
// then time passes for a hold only by `pass`, however slow the runner is.
function stopClock(t: After): () => void {
  const real = Date.now;
  const at = real();
  Date.now = () => at;
  const go = () => { Date.now = real; };
  t.after(go);
  return go;
}

// Gmail's own error body for a status, as its page on errors shows one.
function refusal(status: number, reason = 'badRequest', headers?: Record<string, string>): Extract<GmailBehaviour, { status: number }> {
  return { status, ...(headers === undefined ? {} : { headers }), body: { error: { code: status, message: 'SENDPROVIDERMARK', errors: [{ domain: 'global', reason, message: 'SENDPROVIDERMARK' }] } } };
}

// How the send request alone is answered, until the test is over.
function sendBehaves(t: After, behaviour: GmailBehaviour | ((request: SeenRequest) => GmailBehaviour | Promise<GmailBehaviour>), on: MailSetup = it): void {
  on.gmailBehaves((request) => (isSend(request) ? (typeof behaviour === 'function' ? behaviour(request) : behaviour) : 'answer'));
  t.after(() => on.gmailBehaves(() => 'answer'));
}

// Holds the first request that matches at the pretend Gmail. Nothing of it is
// applied until the test lets it go, however long its caller waits or
// whether it has given up: then Gmail does what was asked, as it finds things
// then, unless the test says how it answers.
function holdAtGmail(t: After, matches: (request: SeenRequest) => boolean, on: MailSetup, then: GmailBehaviour = 'answer'): { arrived: Promise<void>; release(): void } {
  let arrive = (): void => undefined;
  let release = (): void => undefined;
  const arrived = new Promise<void>((resolve) => { arrive = resolve; });
  const released = new Promise<void>((resolve) => { release = resolve; });
  let held = false;
  on.gmailBehaves(async (request): Promise<GmailBehaviour> => {
    if (held || !matches(request)) return 'answer';
    held = true;
    arrive();
    await released;
    return then;
  });
  t.after(() => { release(); on.gmailBehaves(() => 'answer'); });
  return { arrived, release };
}

// Waits for the pretend Gmail to have done something it was let go to do.
async function until(done: () => boolean | Promise<boolean>, about: string): Promise<void> {
  for (let tries = 0; tries < 200; tries += 1) {
    if (await done()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`never happened: ${about}`);
}

// Waits for a held call to reach its hold. Were the call to end first, the
// test fails here instead of waiting for ever.
async function reached(arrived: Promise<void>, call: Promise<{ result: string }>, about: string): Promise<void> {
  const ended = call.then((answer) => `ended with ${answer.result}`, (failure: Error) => `failed with ${failure.message}`);
  const first = await Promise.race([arrived.then(() => null), ended]);
  assert.equal(first, null, `${about} ${first} before it reached its hold`);
}

// Holds, at the pretend Gmail, the first request that matches each name, each
// until the test lets that one go.
function gatesAt<Name extends string>(t: After, on: MailSetup, matchers: Record<Name, (request: SeenRequest) => boolean>): Record<Name, { arrived: Promise<void>; release(): void }> {
  const names = Object.keys(matchers) as Name[];
  const made = names.map((name) => {
    let arrive = (): void => undefined;
    let release = (): void => undefined;
    const arrived = new Promise<void>((resolve) => { arrive = resolve; });
    const released = new Promise<void>((resolve) => { release = resolve; });
    return { name, arrived, released, arrive, release, seen: false };
  });
  on.gmailBehaves(async (request): Promise<GmailBehaviour> => {
    const gate = made.find((one) => !one.seen && matchers[one.name](request));
    if (gate !== undefined) {
      gate.seen = true;
      gate.arrive();
      await gate.released;
    }
    return 'answer';
  });
  t.after(() => { for (const gate of made) gate.release(); on.gmailBehaves(() => 'answer'); });
  return Object.fromEntries(made.map((gate) => [gate.name, { arrived: gate.arrived, release: gate.release }])) as Record<Name, { arrived: Promise<void>; release(): void }>;
}

// A store that fails one landing made by itself, as the program stopping
// there would: `lands` says whether the write reached the database first.
function stoppingAt(matches: (write: Write) => boolean, lands: boolean, on: MailSetup = it): Store {
  return {
    rows: on.store.rows,
    land: on.store.land,
    async landOne(write) {
      if (!matches(write)) return on.store.landOne(write);
      if (lands) await on.store.landOne(write);
      throw new Error('The program stopped here.');
    },
  };
}
const isHold = (write: Write) => write.sql.startsWith('INSERT INTO effects_send_claims');
const isClaim = (write: Write) => write.sql.startsWith("UPDATE effects_send_claims SET state = 'open'");
const isSentOutcome = (write: Write) => write.sql.startsWith("UPDATE effects_send_claims SET state = 'sent'");
const isCancellation = (write: Write) => write.sql.includes("VALUES (?, ?, 'cancelled', ?, ?)");

function gateLanding(t: After, on: MailSetup, matches: (writes: readonly Write[]) => boolean) {
  const arrived = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  let seen = false;
  t.after(() => released.resolve());
  const store: Store = { ...on.store, async land(writes) {
    if (!seen && matches(writes)) {
      seen = true;
      arrived.resolve();
      await released.promise;
    }
    return on.store.land(writes);
  } };
  return { run: on.runOn(store), arrived: arrived.promise, release: () => released.resolve() };
}
// A store whose first landing of the door's record clashes, so the door runs
// the work once more, as its contract says.
function clashing(on: MailSetup = it): Store {
  let clashes = 1;
  return { rows: on.store.rows, landOne: on.store.landOne, land: async (writes) => (clashes-- > 0 && writes.some((write) => write.sql.startsWith('INSERT INTO operations_requests')) ? 'clash' : on.store.land(writes)) };
}
// A store whose landings of the door's record fail, as the program stopping
// before any answer is kept would.
function losingTheAnswer(on: MailSetup = it): Store {
  return { rows: on.store.rows, landOne: on.store.landOne, land: async () => { throw new Error('The program stopped here.'); } };
}

test('cancel before the hold fences both an earlier send in renewal and later requests', async (t) => {
  const one = await drafted({}, slow);
  const from = slow.gmail.calls.length;
  const arrived = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  let held = false;
  slow.tokenBehaves(async () => {
    if (!held) {
      held = true;
      arrived.resolve();
      await released.promise;
    }
    return 'answer' as const;
  });
  t.after(() => { released.resolve(); slow.tokenBehaves(() => 'answer'); });
  const sending = slow.run(you, 'mail_send', one.send);
  await reached(arrived.promise, sending, 'send in renewal');
  assert.deepEqual(await states(one), []);
  const request = { ...one.where, request_id: 'cancel-before-hold' };
  const asked = slow.sent();
  assert.equal((await slow.run(sorter, 'send_cancel', request)).result, 'not_allowed');
  assert.equal((await slow.run(nobody, 'send_cancel', request)).result, 'not_signed_in');
  assert.deepEqual(await states(one), []);
  const cancelled = await slow.run(you, 'send_cancel', request);
  assert.equal(cancelled.result, 'cancelled');
  assert.deepEqual(await slow.run(you, 'send_status', one.where), cancelled);
  assert.equal(slow.sent(), asked, 'cancel and status ask neither Google nor Gmail');
  assert.deepEqual((await rows(one)).map((row) => [row.state, row.request_id, row.message_id, row.claimed_at, row.deleted_at]),
    [['cancelled', request.request_id, null, null, null]]);
  released.resolve();
  assert.deepEqual(await sending, cancelled, 'the earlier send meets the closed row at its hold');
  assert.deepEqual(await slow.run(you, 'mail_send', one.send), cancelled);
  assert.deepEqual(await slow.run(you, 'send_cancel', request), cancelled);
  assert.deepEqual(await slow.run(you, 'send_cancel', one.where), cancelled);
  assert.deepEqual(await slow.run(you, 'send_withdraw', one.where), cancelled);
  assert.equal(one.box.drafts.has(one.draft), true);
  assert.equal((await slow.run(you, 'draft_save', { ...mail, ...one.send })).result, 'send_closed');
  assert.equal((await slow.run(you, 'draft_get', one.where)).result, 'draft');
  const discard = { ...one.where, request_id: 'discard-closed-cancel' };
  assert.equal((await slow.run(you, 'draft_discard', discard)).result, 'discarded');
  assert.equal((await slow.run(you, 'draft_discard', discard)).result, 'discarded');
  assert.equal(one.box.drafts.has(one.draft), false);
  assert.deepEqual(await states(one), ['cancelled']);
  assert.equal(sends(from, slow), 0, 'no send reached Gmail after cancellation');
  assert.deepEqual(slow.gmail.calls.slice(from).filter((request) => isDraftRead(request, 'metadata')), [], 'the send never read a Message-ID');
});

test('cancel after a held pre-claim refusal records cancellation without a send', async (t) => {
  const one = await drafted({}, slow);
  const from = slow.gmail.calls.length;
  const gate = holdAtGmail(t, (request) => isDraftRead(request, 'metadata'), slow);
  const sending = slow.run(you, 'mail_send', { ...one.send, version: 'different-version' });
  await reached(gate.arrived, sending, 'draft read');
  gate.release();
  assert.equal((await sending).result, 'draft_changed');
  assert.deepEqual(await states(one), []);
  assert.equal((await slow.run(you, 'send_cancel', one.where)).result, 'cancelled');
  assert.equal(one.box.drafts.has(one.draft), true);
  assert.equal(sends(from, slow), 0);
});

test('cancel keeps a live hold and a repeat keeps busy after the send finishes', async (t) => {
  const one = await drafted({}, slow);
  const from = slow.gmail.calls.length;
  const gate = holdAtGmail(t, (request) => isDraftRead(request, 'metadata'), slow);
  const sending = slow.run(you, 'mail_send', one.send);
  await reached(gate.arrived, sending, 'draft read');
  const held = await rows(one);
  const request = { ...one.where, request_id: 'cancel-live-hold' };
  const asked = slow.sent();
  const busy = await slow.run(you, 'send_cancel', request);
  assert.equal(busy.result, 'draft_busy', 'cancel respects the live holder');
  assert.deepEqual(await rows(one), held);
  assert.equal(slow.sent(), asked);
  assert.equal(sends(from, slow), 0);
  gate.release();
  const sent = await sending;
  assert.equal(sent.result, 'sent');
  assert.deepEqual(await slow.run(you, 'send_cancel', request), busy, 'same ID keeps the busy answer');
  assert.deepEqual(await slow.run(you, 'send_cancel', one.where), sent);
  assert.equal(one.box.drafts.has(one.draft), false);
  assert.equal(sends(from, slow), 1);
});

test('cancel wins a lapsed hold and the released holder cannot turn it into a claim', async (t) => {
  const one = await drafted({}, slow);
  const from = slow.gmail.calls.length;
  const gate = holdAtGmail(t, (request) => isDraftRead(request, 'metadata'), slow);
  const sending = slow.run(you, 'mail_send', one.send);
  await reached(gate.arrived, sending, 'draft read');
  await pass(slow, HOLD_LAPSE_MS);
  const cancelled = await slow.run(you, 'send_cancel', one.where);
  assert.equal(cancelled.result, 'cancelled', 'cancel can take the lapsed hold');
  gate.release();
  assert.deepEqual(await sending, cancelled, 'late holder has no claim or send');
  assert.deepEqual((await rows(one)).map((row) => [row.state, row.kind, row.holder, row.held_at]), [['cancelled', null, null, null]]);
  assert.equal(one.box.drafts.has(one.draft), true);
  assert.equal(sends(from, slow), 0, 'no send reached Gmail after cancellation');
});

test('cancel loses to a live hold acquired after its read and before its landing', async (t) => {
  const one = await drafted({}, slow);
  const from = slow.gmail.calls.length;
  const fence = gateLanding(t, slow, (writes) => writes.some(isCancellation));
  const cancelling = fence.run(you, 'send_cancel', one.where);
  await reached(fence.arrived, cancelling, 'cancellation landing');
  const gate = holdAtGmail(t, (request) => isDraftRead(request, 'metadata'), slow);
  const sending = slow.run(you, 'mail_send', one.send);
  await reached(gate.arrived, sending, 'draft read inside the new hold');
  fence.release();
  assert.equal((await cancelling).result, 'draft_busy', 'cancel cannot take the new live hold');
  assert.deepEqual(await states(one), ['held']);
  gate.release();
  assert.equal((await sending).result, 'sent');
  assert.equal(sends(from, slow), 1);
});

test('cancel loses to a claim written after its read and before its landing', async (t) => {
  const one = await drafted({}, slow);
  const from = slow.gmail.calls.length;
  const gates = gatesAt(t, slow, { draft: (request) => isDraftRead(request, 'metadata'), send: isSend });
  const sending = slow.run(you, 'mail_send', one.send);
  await reached(gates.draft.arrived, sending, 'draft read');
  await pass(slow, HOLD_LAPSE_MS);
  const fence = gateLanding(t, slow, (writes) => writes.some(isCancellation));
  const cancelling = fence.run(you, 'send_cancel', one.where);
  await reached(fence.arrived, cancelling, 'cancellation landing');
  gates.draft.release();
  await reached(gates.send.arrived, sending, 'one send at Gmail');
  const open = await rows(one);
  assert.deepEqual(open.map((row) => row.state), ['open']);
  const asked = slow.sent();
  fence.release();
  await assert.doesNotReject(async () => {
    assert.equal((await cancelling).result, 'outcome_unknown');
  }, 'cancel re-reads the claim that landed first');
  assert.equal((await slow.run(you, 'send_cancel', one.where)).result, 'outcome_unknown');
  assert.deepEqual(await rows(one), open, 'cancel leaves the claim as it was');
  assert.equal(open[0]!.message_id, one.box.drafts.get(one.draft)!.message.headers[0]!.value);
  assert.match(open[0]!.message_id!, GMAIL_MESSAGE_ID);
  assert.equal(slow.sent(), asked);
  gates.send.release();
  assert.equal((await sending).result, 'sent');
  assert.equal(sends(from, slow), 1);
});

test('cancel reports each closed claim without renewing, searching or deleting', async (t) => {
  // On `slow`: the send held at Gmail keeps waiting while the withdrawal
  // deletes and searches Sent, which a slow runner can stretch past `it`'s 400 ms.
  for (const outcome of ['sent', 'not_sent', 'withdrawn'] as const) {
    const one = await drafted({}, slow);
    const from = slow.gmail.calls.length;
    const gate = holdAtGmail(t, isSend, slow, outcome === 'not_sent' ? refusal(400) : 'answer');
    const sending = slow.run(you, 'mail_send', one.send);
    await reached(gate.arrived, sending, 'one send at Gmail');
    if (outcome === 'withdrawn') assert.equal((await slow.run(you, 'send_withdraw', one.where)).result, 'withdrawn');
    gate.release();
    const answer = await sending;
    assert.equal(answer.result, outcome);
    const row = await rows(one);
    const asked = slow.sent();
    assert.deepEqual(await slow.run(you, 'send_cancel', one.where), answer);
    assert.deepEqual(await rows(one), row);
    assert.equal(slow.sent(), asked, `cancel of ${outcome} made no request`);
    assert.equal(one.box.drafts.has(one.draft), outcome === 'not_sent');
    assert.equal(sends(from, slow), 1);
    slow.gmailBehaves(() => 'answer');
  }
});

test('overlapping cancels with the same ID cannot close a row after busy was kept', async (t) => {
  const one = await drafted({}, slow);
  const from = slow.gmail.calls.length;
  const draft = holdAtGmail(t, (request) => isDraftRead(request, 'metadata'), slow);
  const sending = slow.run(you, 'mail_send', one.send);
  await reached(draft.arrived, sending, 'draft read');
  const request = { ...one.where, request_id: 'cancel-overlapping-repeat' };
  const first = gateLanding(t, slow, (writes) => writes.some((write) => write.sql.startsWith('INSERT INTO operations_requests')));
  const busy = first.run(you, 'send_cancel', request);
  await reached(first.arrived, busy, 'busy answer landing');
  await pass(slow, HOLD_LAPSE_MS);
  const repeat = gateLanding(t, slow, (writes) => writes.some(isCancellation));
  const cancelling = repeat.run(you, 'send_cancel', request);
  await reached(repeat.arrived, cancelling, 'same-ID cancel landing');
  first.release();
  const kept = await busy;
  assert.equal(kept.result, 'draft_busy');
  repeat.release();
  assert.deepEqual(await cancelling, kept);
  assert.deepEqual(await states(one), ['held'], 'a lost receipt rolls back its cancellation');
  draft.release();
  assert.equal((await sending).result, 'sent');
  assert.equal(sends(from, slow), 1);
});

test('the owner sends a draft: one request with the draft ID alone, the row holds IDs, and a repeat asks Google nothing', async () => {
  const one = await drafted();
  const storedId = one.box.drafts.get(one.draft)!.message.headers.find(({ name }) => name === 'Message-ID')!.value;
  const from = it.gmail.calls.length;
  const request = { ...one.send, request_id: 'mail-send-repeat-0001' };
  const answer = await it.run(you, 'mail_send', request);
  assert.equal(answer.result, 'sent');
  assert.equal(answer.description, 'Gmail took the mail. That does not say it arrived.');
  assert.deepEqual(calls(from), [`GET drafts/${one.draft} metadata`, 'POST drafts/send']);
  assert.equal(sends(from), 1);
  assert.deepEqual(one.box.sent.map((sent) => sent.draft), [one.draft]);
  assert.equal(answer.message, one.box.sent[0]!.message);
  assert.equal(one.box.drafts.size, 0);
  const [row, ...rest] = await rows(one);
  assert.deepEqual(rest, []);
  assert.deepEqual({ ...row, claimed_at: '', closed_at: '', message_id: '' }, { state: 'sent', kind: null, holder: null, held_at: null, request_id: request.request_id, message_id: '', reason: null, claimed_at: '', deleted_at: null, closed_at: '', sent_message: answer.message });
  assert.match(row!.message_id!, GMAIL_MESSAGE_ID);
  assert.equal(row!.message_id, storedId, 'the claim holds the draft header read back from Gmail');

  // The same request again is answered from what the door kept, and a new
  // request from the row. Neither asks Google anything, the renewal included.
  const asked = it.sent();
  assert.deepEqual(await it.run(you, 'mail_send', request), answer);
  assert.deepEqual({ ...(await it.run(you, 'mail_send', one.send)) }, { ...answer });
  assert.deepEqual({ ...(await it.run(you, 'send_status', one.where)) }, { ...answer });
  // A draft that was sent is never saved again: a save would be a draft that cannot go.
  assert.equal((await it.run(you, 'draft_save', { ...mail, ...one.send })).result, 'send_closed');
  assert.equal(it.sent(), asked);
  assert.equal((await it.run(you, 'mail_send', { ...request, version: 'another-version' })).result, 'request_id_reused');
  assert.equal(sends(from), 1);
  // Gmail no longer has the draft: a read and a discard say so.
  assert.equal((await it.run(you, 'draft_get', one.where)).result, 'gone');
  assert.equal((await it.run(you, 'draft_discard', one.where)).result, 'gone');
  assert.deepEqual(await states(one), ['sent']);
});

test('the whole Gmail Message-ID can be 200 characters and one character more is refused before a claim', async () => {
  const refused = await drafted();
  refused.box.drafts.get(refused.draft)!.payload.headers.find(({ name }) => name === 'Message-ID')!.value = gmailMessageIdOfLength(201);
  const from = it.gmail.calls.length;
  assert.equal((await it.run(you, 'mail_send', refused.send)).result, 'not_own_draft');
  assert.deepEqual(await rows(refused), []);
  assert.equal(sends(from), 0);

  const allowed = await drafted();
  const messageId = gmailMessageIdOfLength(200);
  allowed.box.drafts.get(allowed.draft)!.payload.headers.find(({ name }) => name === 'Message-ID')!.value = messageId;
  assert.equal((await it.run(you, 'mail_send', allowed.send)).result, 'sent');
  assert.equal((await rows(allowed))[0]!.message_id, messageId);
  assert.equal(sends(from), 1);
});

test('the answer is lost and the request is repeated with the same ID: the kept answer or the row answers, and one send reached Gmail', async () => {
  // The answer was kept and never reached the caller: the repeat gets it.
  const kept = await drafted();
  const from = it.gmail.calls.length;
  const request = { ...kept.send, request_id: 'mail-send-lost-00001' };
  const first = await it.run(you, 'mail_send', request);
  assert.equal(first.result, 'sent');
  assert.deepEqual(await it.run(you, 'mail_send', request), first);
  assert.equal(sends(from), 1);

  // The call stopped after Gmail sent and the row said so, before the door
  // kept any answer: the repeat is answered from the row.
  const lost = await drafted();
  const before = it.gmail.calls.length;
  const again = { ...lost.send, request_id: 'mail-send-lost-00002' };
  await assert.rejects(it.runOn(losingTheAnswer())(you, 'mail_send', again), /The program stopped here\./);
  assert.equal((await it.store.rows('SELECT 1 FROM operations_requests WHERE request_id = ?', again.request_id)).length, 0);
  // What came of the send was written at once, apart from the door's landing.
  assert.deepEqual((await rows(lost)).map((row) => [row.state, row.sent_message]), [['sent', lost.box.sent[0]!.message]]);
  const asked = it.sent();
  const repeat = await it.run(you, 'mail_send', again);
  assert.equal(repeat.result, 'sent');
  assert.equal(repeat.message, lost.box.sent[0]!.message);
  assert.equal(it.sent(), asked);
  assert.equal(sends(before), 1);
  assert.equal(lost.box.sent.length, 1);
});

test('a request that finds a claim answers from the row alone: it asks Gmail nothing, writes nothing and never sends', async (t) => {
  const one = await drafted();
  const from = it.gmail.calls.length;
  sendBehaves(t, 'late');
  assert.equal((await it.run(you, 'mail_send', one.send)).result, 'outcome_unknown');
  assert.equal(sends(from), 1);
  const open = await rows(one);
  assert.deepEqual(open.map((row) => row.state), ['open']);
  // New taps, with new IDs, while the outcome is open.
  const asked = it.sent();
  for (let tap = 0; tap < 3; tap += 1) {
    const answer = await it.run(you, 'mail_send', one.send);
    assert.equal(answer.result, 'outcome_unknown');
    assert.equal(answer.description, 'Diligent could not tell whether Gmail sent this mail. It has not been sent again.');
  }
  assert.equal(it.sent(), asked, 'no request to Google, the renewal included');
  assert.deepEqual(await rows(one), open, 'the row is as it was');
  // The check reads Gmail, finds the mail in Sent by the draft's own
  // Message-ID, and the next tap answers sent from the row.
  const next = it.gmail.calls.length;
  const found = await it.run(you, 'send_status', one.where);
  assert.equal(found.result, 'sent');
  assert.equal(found.message, one.box.sent[0]!.message);
  assert.deepEqual(calls(next), [`GET drafts/${one.draft} minimal`, `GET messages rfc822msgid:${open[0]!.message_id}`]);
  assert.equal((await it.run(you, 'mail_send', one.send)).result, 'sent');
  assert.equal(sends(from), 1);
  assert.equal(one.box.sent.length, 1);
});

for (const sameId of [false, true]) {
  test(`two requests at the same moment${sameId ? ', with one request ID' : ', from two tabs'}: one claim lands, one send reaches Gmail, and the other never sends`, async (t) => {
    const one = await drafted();
    const from = it.gmail.calls.length;
    // Both have read the row, found none, and are held at the renewal of the
    // sign-in, before either takes the hold. Then they are let go together.
    let arrived = 0;
    let release = (): void => undefined;
    const both = new Promise<void>((resolve) => { release = resolve; });
    const giveUp = setTimeout(() => release(), 5_000);
    t.after(() => clearTimeout(giveUp));
    it.tokenBehaves(async () => {
      arrived += 1;
      if (arrived === 2) release();
      await both;
      return 'answer' as const;
    });
    t.after(() => it.tokenBehaves(() => 'answer'));
    const ids = sameId ? ['mail-send-twice-0001', 'mail-send-twice-0001'] : ['mail-send-tab-00001', 'mail-send-tab-00002'];
    const answers = await Promise.all(ids.map((request_id) => it.run(you, 'mail_send', { ...one.send, request_id })));
    assert.equal(arrived, 2, 'both read the row before either took the hold');
    assert.equal(sends(from), 1);
    assert.equal(one.box.sent.length, 1);
    assert.deepEqual(await states(one), ['sent']);
    // One sent. The other never sent: it was refused by the hold, or answered
    // from the row, as sent, or as not known while the send was on its way.
    // With one request ID, an answer from the open row can be kept first and
    // given to both, which the check below settles.
    if (!sameId) assert.ok(answers.some((answer) => answer.result === 'sent'), JSON.stringify(answers.map((answer) => answer.result)));
    for (const answer of answers) {
      assert.ok(['sent', 'outcome_unknown', 'draft_busy'].includes(answer.result), answer.result);
    }
    assert.equal((await it.run(you, 'send_status', one.where)).result, 'sent');
    assert.equal(sends(from), 1);
  });
}

test('the door runs the work again after a clash: the second run answers from its own claim, sent, refused or open, and does not send', async (t) => {
  // Gmail took the mail: the second run answers sent from the row, and asks Gmail nothing.
  const sent = await drafted();
  let from = it.gmail.calls.length;
  assert.equal((await it.runOn(clashing())(you, 'mail_send', sent.send)).result, 'sent');
  assert.deepEqual(calls(from), [`GET drafts/${sent.draft} metadata`, 'POST drafts/send']);
  assert.equal(sent.box.sent.length, 1);

  // Gmail refused: the second run answers not sent from the row.
  const refused = await drafted();
  from = it.gmail.calls.length;
  sendBehaves(t, refusal(400));
  const answer = await it.runOn(clashing())(you, 'mail_send', refused.send);
  assert.deepEqual([answer.result, answer.reason], ['not_sent', 'refused']);
  assert.equal(sends(from), 1);
  assert.deepEqual(await states(refused), ['not_sent']);

  // Gmail gave no usable answer: the second run finds its own claim open. It
  // does not carry on as the request that made it: it answers from the row.
  const unknown = await drafted();
  from = it.gmail.calls.length;
  sendBehaves(t, { status: 503, body: { error: { code: 503, message: 'SENDPROVIDERMARK' } } });
  assert.equal((await it.runOn(clashing())(you, 'mail_send', unknown.send)).result, 'outcome_unknown');
  assert.deepEqual(calls(from), [`GET drafts/${unknown.draft} metadata`, 'POST drafts/send']);
  assert.equal(sends(from), 1);
  assert.deepEqual(await states(unknown), ['open']);
});

test('a hold belongs to one run: a repeat of the same request ID is another run, is refused by the hold until it lapses, and keeps no answer', async () => {
  const one = await drafted();
  const from = it.gmail.calls.length;
  const request = { ...one.send, request_id: 'mail-send-hold-00001' };
  // A run of this request stopped while holding the draft.
  await assert.rejects(it.runOn(stoppingAt(isHold, true))(you, 'mail_send', request), /The program stopped here\./);
  assert.equal(sends(from), 0);
  assert.deepEqual((await rows(one)).map((row) => [row.state, row.kind, row.request_id]), [['held', 'send', null]]);
  const holder = (await rows(one))[0]!.holder;
  // The same request ID again is another run, and the hold is not its own.
  // So is any other tap, save or discard. None asks Gmail anything.
  assert.equal((await it.run(you, 'mail_send', request)).result, 'draft_busy');
  assert.equal((await it.run(you, 'mail_send', one.send)).result, 'draft_busy');
  assert.equal((await it.run(you, 'draft_save', { ...mail, ...one.send })).result, 'draft_busy');
  assert.equal((await it.run(you, 'draft_discard', one.where)).result, 'draft_busy');
  assert.deepEqual(calls(from), []);
  assert.equal((await rows(one))[0]!.holder, holder, 'the hold is still the first run\'s own');
  // Busy is not kept as that request's answer.
  assert.deepEqual(await it.store.rows('SELECT 1 FROM operations_requests WHERE request_id = ?', request.request_id), []);
  // Once the hold has lapsed, the same request ID runs afresh, takes it and sends once.
  await pass(it, HOLD_LAPSE_MS + 1_000);
  const answer = await it.run(you, 'mail_send', request);
  assert.equal(answer.result, 'sent');
  assert.equal(sends(from), 1);
  assert.deepEqual((await rows(one)).map((row) => [row.state, row.request_id]), [['sent', request.request_id]]);
  assert.deepEqual(await it.run(you, 'mail_send', request), answer);
  assert.equal(sends(from), 1);
});

test("the door's own second pass is the same run: it carries on from a hold it could not let go, and a run that has written to Gmail answers the same again without asking twice", async () => {
  // A store whose first landing of the door's record clashes, so the door
  // runs the work once more. `meanwhile` happens between the two passes, and
  // `lose` is one landing made by itself that does not land.
  const clashingAfter = (meanwhile: () => Promise<unknown>, lose: (write: Write) => boolean = () => false): Store => {
    let clashes = 1;
    let lost = false;
    return {
      rows: it.store.rows,
      landOne: async (write) => {
        if (!lost && lose(write)) {
          lost = true;
          return [];
        }
        return it.store.landOne(write);
      },
      land: async (writes) => {
        if (clashes > 0 && writes.some((write) => write.sql.startsWith('INSERT INTO operations_requests'))) {
          clashes -= 1;
          await meanwhile();
          return 'clash';
        }
        return it.store.land(writes);
      },
    };
  };
  const isLetGo = (write: Write) => write.sql.startsWith('DELETE FROM effects_send_claims');
  const anotherHold = (one: Drafted) => it.database.prepare("INSERT INTO effects_send_claims (account, draft, state, kind, holder, held_at) VALUES (?, ?, 'held', 'send', '0123456789abcdef0123456789abcdef', ?)").bind(one.account, one.draft, new Date().toISOString()).run();
  const count = (from: number, method: string) => it.gmail.calls.slice(from).filter((request) => request.method === method).length;

  // A send refused by its read of the draft could not let its hold go. The
  // door runs it again: the same run finds the hold its own, and carries on at once.
  const one = await drafted();
  let from = it.gmail.calls.length;
  const changed = await it.runOn(clashingAfter(async () => undefined, isLetGo))(you, 'mail_send', { ...one.send, version: 'another-version' });
  assert.equal(changed.result, 'draft_changed');
  assert.deepEqual(calls(from), [`GET drafts/${one.draft} metadata`, `GET drafts/${one.draft} metadata`]);
  assert.deepEqual(await rows(one), [], 'the second pass let the hold go');
  assert.equal(sends(from), 0);

  // A save that Gmail took, then the clash, and by then another run holds
  // the draft. The run that wrote answers saved again: it asks Gmail nothing
  // more, and never answers that the draft is busy.
  const two = await drafted();
  from = it.gmail.calls.length;
  const request = { ...mail, ...two.send, text: 'Saved once', request_id: 'draft-save-rerun-001' };
  const saved = await it.runOn(clashingAfter(() => anotherHold(two)))(you, 'draft_save', request);
  assert.equal(saved.result, 'saved');
  assert.equal(count(from, 'PUT'), 1, 'Gmail was asked once');
  assert.equal(two.box.drafts.get(two.draft)?.message.id, saved.version);
  // That is the request's kept answer.
  assert.deepEqual(await it.run(you, 'draft_save', request), saved);
  assert.equal(count(from, 'PUT'), 1);

  // The same for a discard.
  const three = await drafted();
  from = it.gmail.calls.length;
  const discard = { ...three.where, request_id: 'draft-discard-rerun-1' };
  const discarded = await it.runOn(clashingAfter(() => anotherHold(three)))(you, 'draft_discard', discard);
  assert.equal(discarded.result, 'discarded');
  assert.equal(count(from, 'DELETE'), 1, 'Gmail was asked once');
  assert.deepEqual(await it.run(you, 'draft_discard', discard), discarded);
  assert.equal(count(from, 'DELETE'), 1);
});

test('a repeat answered busy while the first run works keeps nothing, the first run keeps its true answer, and a later repeat gets it and asks Gmail nothing', async (t) => {
  const kept = async (id: string) => (await slow.store.rows('SELECT 1 FROM operations_requests WHERE request_id = ?', id)).length;
  const count = (from: number, method: string) => slow.gmail.calls.slice(from).filter((request) => request.method === method && /^drafts\/[^/]+$/.test(pathOf(request))).length;

  // A send, held at its read of the draft.
  const one = await drafted({}, slow);
  let from = slow.gmail.calls.length;
  const send = { ...one.send, request_id: 'mail-send-busy-00001' };
  let gate = holdAtGmail(t, (request) => isDraftRead(request, 'metadata'), slow);
  const sending = slow.run(you, 'mail_send', send);
  await reached(gate.arrived, sending, 'the send');
  assert.equal((await slow.run(you, 'mail_send', send)).result, 'draft_busy');
  assert.equal(await kept(send.request_id), 0);
  gate.release();
  const sent = await sending;
  assert.equal(sent.result, 'sent');
  let asked = slow.sent();
  assert.deepEqual(await slow.run(you, 'mail_send', send), sent);
  assert.equal(slow.sent(), asked);
  assert.equal(sends(from, slow), 1);

  // A save: two live runs of one request ID. The second finds the hold is
  // not its own, so it cannot write, and no send goes with the version from
  // before the write that is on its way.
  const two = await drafted({}, slow);
  from = slow.gmail.calls.length;
  const save = { ...mail, ...two.send, text: 'A later text', request_id: 'draft-save-busy-0001' };
  gate = holdAtGmail(t, (request) => request.method === 'PUT', slow);
  const saving = slow.run(you, 'draft_save', save);
  await reached(gate.arrived, saving, 'the save');
  assert.equal((await slow.run(you, 'draft_save', save)).result, 'draft_busy');
  assert.equal((await slow.run(you, 'mail_send', two.send)).result, 'draft_busy');
  assert.equal(count(from, 'PUT'), 1, 'one write to Gmail, and no second');
  assert.equal(await kept(save.request_id), 0);
  assert.equal(sends(from, slow), 0);
  gate.release();
  const saved = await saving;
  assert.equal(saved.result, 'saved');
  asked = slow.sent();
  assert.deepEqual(await slow.run(you, 'draft_save', save), saved);
  assert.equal(slow.sent(), asked);
  // The send reads the later version, or is told the draft changed.
  assert.equal((await slow.run(you, 'mail_send', two.send)).result, 'draft_changed');
  assert.equal(sends(from, slow), 0);
  assert.equal((await slow.run(you, 'mail_send', { ...two.send, version: saved.version })).result, 'sent');
  assert.equal(sends(from, slow), 1);
  assert.equal(count(from, 'PUT'), 1);

  // A discard, the same.
  const three = await drafted({}, slow);
  from = slow.gmail.calls.length;
  const discard = { ...three.where, request_id: 'draft-discard-busy-01' };
  gate = holdAtGmail(t, (request) => request.method === 'DELETE', slow);
  const discarding = slow.run(you, 'draft_discard', discard);
  await reached(gate.arrived, discarding, 'the discard');
  assert.equal((await slow.run(you, 'draft_discard', discard)).result, 'draft_busy');
  assert.equal((await slow.run(you, 'mail_send', three.send)).result, 'draft_busy');
  assert.equal(count(from, 'DELETE'), 1);
  assert.equal(await kept(discard.request_id), 0);
  gate.release();
  const discarded = await discarding;
  assert.equal(discarded.result, 'discarded');
  assert.deepEqual(await slow.run(you, 'draft_discard', discard), discarded);
  assert.equal((await slow.run(you, 'mail_send', three.send)).result, 'gone');
  assert.equal(count(from, 'DELETE'), 1);
  assert.equal(sends(from, slow), 0);
});

test('a repeat hitting a pre-hold mailbox failure keeps nothing: the send keeps sent, a post-hold read failure lets go and runs afresh, and a save keeps saved', async (t) => {
  const kept = async (id: string) => slow.store.rows<{ answer: string }>('SELECT answer FROM operations_requests WHERE request_id = ?', id);
  const count = (from: number, method: string) => slow.gmail.calls.slice(from).filter((request) => request.method === method && /^drafts\/[^/]+$/.test(pathOf(request))).length;
  t.after(() => { slow.tokenBehaves(() => 'answer'); slow.gmailBehaves(() => 'answer'); });

  // First run of a send is held at the read of the draft; a repeat of the same
  // request ID gets a renewal failure before the hold; the first run then sends
  // and Gmail answers 200. The first caller gets sent, sent is kept, a later
  // repeat gets sent with no Google request, and one send request is counted.
  const one = await drafted({}, slow);
  let from = slow.gmail.calls.length;
  const send = { ...one.send, request_id: 'mail-send-renew-0001' };
  const readGate = holdAtGmail(t, (request) => isDraftRead(request, 'metadata'), slow);
  const sending = slow.run(you, 'mail_send', send);
  await reached(readGate.arrived, sending, 'the send draft read');
  slow.tokenBehaves(() => 'not_reachable');
  assert.equal((await slow.run(you, 'mail_send', send)).result, 'not_reachable');
  assert.deepEqual(await kept(send.request_id), [], 'renewal failure is not kept');
  slow.tokenBehaves(() => 'answer');
  readGate.release();
  const sent = await sending;
  assert.equal(sent.result, 'sent');
  assert.equal((JSON.parse((await kept(send.request_id))[0]!.answer) as { result: string }).result, 'sent');
  const asked = slow.sent();
  assert.deepEqual(await slow.run(you, 'mail_send', send), sent);
  assert.equal(slow.sent(), asked);
  assert.equal(sends(from, slow), 1);

  // A send whose read of the draft fails after its hold: answers not_reachable,
  // releases its hold leaving no row, keeps nothing, and a repeat of the same
  // request ID then runs afresh and sends once.
  const two = await drafted({}, slow);
  from = slow.gmail.calls.length;
  const retrySend = { ...two.send, request_id: 'mail-send-readfail-1' };
  slow.gmailBehaves((request) => (isDraftRead(request, 'metadata') ? { status: 503 } : 'answer'));
  assert.equal((await slow.run(you, 'mail_send', retrySend)).result, 'not_reachable');
  assert.deepEqual(await rows(two), [], 'the hold was let go');
  assert.deepEqual(await kept(retrySend.request_id), [], 'post-hold read failure is not kept');
  assert.equal(sends(from, slow), 0);
  slow.gmailBehaves(() => 'answer');
  const sent2 = await slow.run(you, 'mail_send', retrySend);
  assert.equal(sent2.result, 'sent');
  assert.equal(sends(from, slow), 1);
  const asked2 = slow.sent();
  assert.deepEqual(await slow.run(you, 'mail_send', retrySend), sent2);
  assert.equal(slow.sent(), asked2);

  // A save held at PUT; a repeat of the same request ID hits an account-state
  // failure before the hold (setup_refused); nothing is kept, and the first
  // run's saved is kept.
  const three = await drafted({}, slow);
  from = slow.gmail.calls.length;
  const save = { ...mail, ...three.send, text: 'Saved while repeat failed setup', request_id: 'draft-save-setup-001' };
  const putGate = holdAtGmail(t, (request) => request.method === 'PUT', slow);
  const saving = slow.run(you, 'draft_save', save);
  await reached(putGate.arrived, saving, 'the save PUT');
  slow.tokenBehaves(() => 'reject_setup');
  assert.equal((await slow.run(you, 'draft_save', save)).result, 'setup_refused');
  assert.deepEqual(await kept(save.request_id), [], 'pre-hold account-state failure is not kept');
  slow.tokenBehaves(() => 'answer');
  putGate.release();
  const saved = await saving;
  assert.equal(saved.result, 'saved');
  assert.equal((JSON.parse((await kept(save.request_id))[0]!.answer) as { result: string }).result, 'saved');
  const asked3 = slow.sent();
  assert.deepEqual(await slow.run(you, 'draft_save', save), saved);
  assert.equal(slow.sent(), asked3);
  assert.equal(count(from, 'PUT'), 1);
  assert.equal(sends(from, slow), 0);
});

test("a repeat of a send's request ID that finds the claim open is answered from the row, and the first run is then given that kept answer: not known, which a check settles as sent", async (t) => {
  const one = await drafted({}, slow);
  const from = slow.gmail.calls.length;
  const request = { ...one.send, request_id: 'mail-send-open-00001' };
  const held = holdAtGmail(t, isSend, slow);
  const first = slow.run(you, 'mail_send', request);
  await reached(held.arrived, first, 'the send');
  // The claim is open and its one request is at Gmail. The repeat answers
  // from the row, and that is kept under the request ID.
  const repeat = await slow.run(you, 'mail_send', request);
  assert.equal(repeat.result, 'outcome_unknown');
  assert.equal(repeat.description, 'Diligent could not tell whether Gmail sent this mail. It has not been sent again.');
  assert.equal((await slow.store.rows('SELECT 1 FROM operations_requests WHERE request_id = ?', request.request_id)).length, 1);
  // Gmail takes the mail. The row says sent. The first run is given the kept answer.
  held.release();
  assert.deepEqual(await first, repeat);
  assert.deepEqual((await rows(one)).map((row) => [row.state, row.sent_message]), [['sent', one.box.sent[0]!.message]]);
  const asked = slow.sent();
  assert.deepEqual(await slow.run(you, 'mail_send', request), repeat);
  assert.equal(slow.sent(), asked);
  // The check settles it, and a tap with a new ID is answered from the row.
  const checked = await slow.run(you, 'send_status', one.where);
  assert.deepEqual([checked.result, checked.message], ['sent', one.box.sent[0]!.message]);
  assert.equal((await slow.run(you, 'mail_send', one.send)).result, 'sent');
  assert.equal(sends(from, slow), 1);
  assert.equal(one.box.sent.length, 1);
});

test('nothing stands between the claim and the send: the renewal, the hold, the read of the draft and the connection check all come first', async (t) => {
  const one = await drafted();
  const events: string[] = [];
  const recording: Store = {
    rows: (sql, ...values) => (events.push(`rows ${sql}`), it.store.rows(sql, ...values)),
    land: (writes) => (events.push('land'), it.store.land(writes)),
    landOne: (write) => (events.push(`landOne ${write.sql}`), it.store.landOne(write)),
  };
  it.tokenBehaves(() => (events.push('token'), 'answer'));
  it.gmailBehaves((request) => (events.push(`gmail ${request.method} ${pathOf(request)}`), 'answer'));
  t.after(() => { it.tokenBehaves(() => 'answer'); it.gmailBehaves(() => 'answer'); });
  assert.equal((await it.runOn(recording)(you, 'mail_send', one.send)).result, 'sent');
  const at = (start: string) => events.findIndex((event) => event.startsWith(start));
  const held = at('landOne INSERT INTO effects_send_claims');
  const read = at(`gmail GET drafts/${one.draft}`);
  const claimed = at("landOne UPDATE effects_send_claims SET state = 'open'");
  // The last check of the connection before the claim: the renewal makes one of its own, earlier.
  const connected = events.slice(0, claimed).findLastIndex((event) => event.startsWith('rows SELECT 1 FROM connections_accounts'));
  // The renewal, then the hold, then the read of the draft inside it, then
  // the connection check: everything that can fail without the program
  // stopping is before the claim.
  assert.ok(at('token') >= 0 && at('token') < held && held < read && read < connected && connected < claimed, events.join('\n'));
  // The claim, then the send, then its outcome, with nothing between them.
  assert.equal(events[claimed + 1], 'gmail POST drafts/send');
  assert.ok(events[claimed + 2]!.startsWith("landOne UPDATE effects_send_claims SET state = 'sent'"), events[claimed + 2]);
  assert.equal(events.filter((event) => event === 'gmail POST drafts/send').length, 1);
});

test('a save of the draft that is on its way refuses a send and a discard, and a send reads the version only after its own hold lands', async (t) => {
  const one = await drafted({}, slow);
  const from = slow.gmail.calls.length;
  const beforeId = one.box.drafts.get(one.draft)!.message.headers[0]!.value;
  // A save has passed its checks and its PUT is held at Gmail, unanswered.
  const put = holdAtGmail(t, (request) => request.method === 'PUT', slow);
  const saving = slow.run(you, 'draft_save', { ...mail, ...one.send, text: 'A later text' });
  await reached(put.arrived, saving, 'the save');
  assert.deepEqual((await rows(one)).map((row) => [row.state, row.kind]), [['held', 'save']]);
  assert.equal((await slow.run(you, 'mail_send', one.send)).result, 'draft_busy');
  const busy = await slow.run(you, 'draft_discard', one.where);
  assert.equal(busy.result, 'draft_busy');
  assert.equal(busy.description, 'Diligent is saving, discarding or sending this draft right now.');
  assert.equal(sends(from, slow), 0);
  assert.equal(slow.gmail.calls.slice(from).filter((request) => request.method === 'DELETE').length, 0);
  put.release();
  const saved = await saving;
  assert.equal(saved.result, 'saved');
  assert.deepEqual(await rows(one), [], 'the save let its hold go');
  // The version the owner tapped Send on is no longer the draft's.
  assert.equal((await slow.run(you, 'mail_send', one.send)).result, 'draft_changed');
  assert.deepEqual(await rows(one), []);
  const updatedId = one.box.drafts.get(one.draft)!.message.headers[0]!.value;
  assert.notEqual(updatedId, beforeId);
  assert.equal((await slow.run(you, 'mail_send', { ...one.send, version: saved.version })).result, 'sent');
  assert.equal((await rows(one))[0]!.message_id, updatedId);
  assert.equal(one.box.messages.find(({ id }) => id === one.box.sent[0]!.message)?.headers[0]?.value, updatedId);
  assert.equal(sends(from, slow), 1);
});

test('a send that holds the draft refuses a save and a discard: no write of theirs reaches Gmail', async (t) => {
  const one = await drafted({}, slow);
  const from = slow.gmail.calls.length;
  const read = holdAtGmail(t, (request) => isDraftRead(request, 'metadata'), slow);
  const sending = slow.run(you, 'mail_send', one.send);
  await reached(read.arrived, sending, 'the send');
  assert.deepEqual((await rows(one)).map((row) => [row.state, row.kind]), [['held', 'send']]);
  assert.equal((await slow.run(you, 'draft_save', { ...mail, ...one.send, text: 'Changed under the send' })).result, 'draft_busy');
  assert.equal((await slow.run(you, 'draft_discard', one.where)).result, 'draft_busy');
  read.release();
  assert.equal((await sending).result, 'sent');
  assert.equal(slow.gmail.calls.slice(from).filter(isDraftWrite).length, 0, 'no save and no discard reached Gmail');
  assert.equal(sends(from, slow), 1);
  assert.equal(one.box.sent.length, 1);
});

test('a send that lost its hold to a save cannot claim, and a save or discard that got no answer keeps its hold until it lapses', async (t) => {
  // A send is held at its read of the draft. Its hold lapses, a save takes
  // the hold over, and that save is held at its own read of the version.
  const one = await drafted({}, slow);
  const from = slow.gmail.calls.length;
  const gates = gatesAt(t, slow, { send: (request) => isDraftRead(request, 'metadata'), save: (request) => isDraftRead(request, 'full') });
  const sending = slow.run(you, 'mail_send', one.send);
  await reached(gates.send.arrived, sending, 'the send');
  await pass(slow, HOLD_LAPSE_MS + 1_000);
  const saving = slow.run(you, 'draft_save', { ...mail, ...one.send, text: 'Saved while the send stalled' });
  await reached(gates.save.arrived, saving, 'the save');
  assert.deepEqual((await rows(one)).map((row) => [row.state, row.kind]), [['held', 'save']]);
  // The send is let go while the save holds the draft: it takes nothing, and does not send.
  gates.send.release();
  assert.equal((await sending).result, 'draft_busy');
  assert.equal(sends(from, slow), 0);
  gates.save.release();
  assert.equal((await saving).result, 'saved');
  assert.equal(sends(from, slow), 0);
  assert.deepEqual(await rows(one), []);

  // A save whose write got no usable answer may still be on its way: its
  // hold is kept, and refuses a send, until it lapses.
  const two = await drafted();
  const before = it.gmail.calls.length;
  it.gmailBehaves((request) => (request.method === 'PUT' ? 'no_answer' : 'answer'));
  t.after(() => it.gmailBehaves(() => 'answer'));
  assert.equal((await it.run(you, 'draft_save', { ...mail, ...two.send, text: 'No answer came' })).result, 'not_reachable');
  it.gmailBehaves(() => 'answer');
  assert.deepEqual((await rows(two)).map((row) => [row.state, row.kind]), [['held', 'save']]);
  assert.equal((await it.run(you, 'mail_send', two.send)).result, 'draft_busy');
  assert.equal(sends(before), 0);
  await pass(it, HOLD_LAPSE_MS + 1_000);
  assert.equal((await it.run(you, 'mail_send', two.send)).result, 'sent');
  // The same for a discard with no answer.
  const three = await drafted();
  it.gmailBehaves((request) => (request.method === 'DELETE' ? 'no_answer' : 'answer'));
  assert.equal((await it.run(you, 'draft_discard', three.where)).result, 'not_reachable');
  it.gmailBehaves(() => 'answer');
  assert.deepEqual((await rows(three)).map((row) => [row.state, row.kind]), [['held', 'discard']]);
  assert.equal((await it.run(you, 'mail_send', three.send)).result, 'draft_busy');
  assert.equal(sends(before), 1);
});

test('a hold lapses after 60 seconds and not before, and a holder that lost its hold cannot claim or write', async (t) => {
  assert.equal(HOLD_LAPSE_MS, 60_000);
  // A send held at its read of the draft, as a stalled program would be.
  // With the clock stopped, its hold is a millisecond short of 60 seconds old,
  // then exactly 60, however long the runner takes.
  const one = await drafted({}, slow);
  const from = slow.gmail.calls.length;
  const read = holdAtGmail(t, (request) => isDraftRead(request, 'metadata'), slow);
  const clockGoes = stopClock(t);
  const first = slow.run(you, 'mail_send', { ...one.send, request_id: 'mail-send-lapse-0001' });
  await reached(read.arrived, first, 'the first send');
  await pass(slow, HOLD_LAPSE_MS - 1);
  assert.equal((await slow.run(you, 'mail_send', one.send)).result, 'draft_busy');
  assert.equal(sends(from, slow), 0);
  await pass(slow, 1);
  // Another request takes the lapsed hold over, claims and sends.
  const second = await slow.run(you, 'mail_send', { ...one.send, request_id: 'mail-send-lapse-0002' });
  assert.equal(second.result, 'sent');
  assert.equal(sends(from, slow), 1);
  clockGoes();
  // The first is let go. Its hold is no longer its own: it takes nothing, and never sends.
  read.release();
  assert.equal((await first).result, 'sent');
  assert.equal(sends(from, slow), 1);
  assert.deepEqual((await rows(one)).map((row) => [row.state, row.request_id]), [['sent', 'mail-send-lapse-0002']]);
  assert.equal(one.box.sent.length, 1);

  // A save held at its read of the version loses its hold to a send, which
  // is itself held at its read of the draft. Let go, the save finds the draft
  // as it was, says its hold is its own, is told it is not, and does not write.
  const two = await drafted({}, slow);
  const before = slow.gmail.calls.length;
  const gates = gatesAt(t, slow, { save: (request) => isDraftRead(request, 'full'), send: (request) => isDraftRead(request, 'metadata') });
  const saving = slow.run(you, 'draft_save', { ...mail, ...two.send, text: 'Too late' });
  await reached(gates.save.arrived, saving, 'the save');
  await pass(slow, HOLD_LAPSE_MS + 1_000);
  const sending = slow.run(you, 'mail_send', two.send);
  await reached(gates.send.arrived, sending, 'the send');
  assert.deepEqual((await rows(two)).map((row) => [row.state, row.kind]), [['held', 'send']]);
  gates.save.release();
  assert.equal((await saving).result, 'draft_busy');
  assert.equal(slow.gmail.calls.slice(before).filter(isDraftWrite).length, 0, 'the save wrote nothing');
  assert.equal(two.box.drafts.get(two.draft)?.message.id, two.version, 'the draft is the version the send read');
  gates.send.release();
  assert.equal((await sending).result, 'sent');
  assert.equal(sends(before, slow), 1);

  // A save whose hold lapses while its PUT is already on its way to Gmail:
  // another run takes the lapsed hold, and when the PUT answers the save
  // answers saved (never draft_busy), keeps that answer, leaves the other
  // run's hold alone, and a repeat of its ID asks Gmail nothing.
  const three = await drafted({}, slow);
  const saveFrom = slow.gmail.calls.length;
  const saveReq = { ...mail, ...three.send, text: 'In flight past lapse', request_id: 'draft-save-lapsed-01' };
  const saveGates = gatesAt(t, slow, { put: (request) => request.method === 'PUT', send: (request) => isDraftRead(request, 'metadata') && slow.gmail.calls.slice(saveFrom).some((call) => call.method === 'PUT') });
  const writing = slow.run(you, 'draft_save', saveReq);
  await reached(saveGates.put.arrived, writing, 'the save PUT');
  await pass(slow, HOLD_LAPSE_MS + 1_000);
  const waitingSend = slow.run(you, 'mail_send', three.send);
  await reached(saveGates.send.arrived, waitingSend, 'the send after lapse');
  const sendHolder = (await rows(three))[0]!.holder;
  assert.deepEqual((await rows(three)).map((row) => [row.state, row.kind]), [['held', 'send']]);
  saveGates.put.release();
  const wrote = await writing;
  assert.equal(wrote.result, 'saved');
  assert.deepEqual((await rows(three)).map((row) => [row.state, row.kind, row.holder]), [['held', 'send', sendHolder]], 'the new holder is untouched');
  let asked = slow.sent();
  assert.deepEqual(await slow.run(you, 'draft_save', saveReq), wrote);
  assert.equal(slow.sent(), asked);
  saveGates.send.release();
  assert.equal((await waitingSend).result, 'draft_changed');
  assert.equal(sends(saveFrom, slow), 0);

  // The same for a discard whose DELETE is already on its way when its hold lapses.
  const four = await drafted({}, slow);
  const delFrom = slow.gmail.calls.length;
  const delReq = { ...four.where, request_id: 'draft-del-lapsed-001' };
  const delGates = gatesAt(t, slow, { del: (request) => request.method === 'DELETE', send: (request) => isDraftRead(request, 'metadata') });
  const deleting = slow.run(you, 'draft_discard', delReq);
  await reached(delGates.del.arrived, deleting, 'the discard DELETE');
  await pass(slow, HOLD_LAPSE_MS + 1_000);
  const waitingSend2 = slow.run(you, 'mail_send', four.send);
  await reached(delGates.send.arrived, waitingSend2, 'the send after discard lapse');
  const sendHolder2 = (await rows(four))[0]!.holder;
  delGates.del.release();
  const deleted = await deleting;
  assert.equal(deleted.result, 'discarded');
  assert.deepEqual((await rows(four)).map((row) => [row.state, row.kind, row.holder]), [['held', 'send', sendHolder2]], 'the new holder is untouched');
  asked = slow.sent();
  assert.deepEqual(await slow.run(you, 'draft_discard', delReq), deleted);
  assert.equal(slow.sent(), asked);
  delGates.send.release();
  assert.equal((await waitingSend2).result, 'gone');
  assert.equal(sends(delFrom, slow), 0);
});

test('no clock closes a claim: with every time in the table moved back a year, an open claim is as it was and nothing is sent, while a hold of that age is taken over', async (t) => {
  const open = await drafted();
  const held = await drafted();
  const from = it.gmail.calls.length;
  sendBehaves(t, 'no_answer');
  assert.equal((await it.run(you, 'mail_send', open.send)).result, 'outcome_unknown');
  it.gmailBehaves(() => 'answer');
  await assert.rejects(it.runOn(stoppingAt(isHold, true))(you, 'mail_send', held.send), /The program stopped here\./);
  assert.equal(sends(from), 1);
  await pass(it, YEAR_MS);
  const before = await rows(open);
  assert.deepEqual(before.map((row) => row.state), ['open']);
  assert.ok(Date.parse(before[0]!.claimed_at!) < Date.now() - YEAR_MS + 60_000);

  // Everything Diligent may do to the open claim's draft, a year on.
  for (let tap = 0; tap < 3; tap += 1) {
    assert.equal((await it.run(you, 'mail_send', open.send)).result, 'outcome_unknown');
  }
  const checked = await it.run(you, 'send_status', open.where);
  assert.deepEqual([checked.result, checked.in_drafts], ['outcome_unknown', true]);
  assert.equal(checked.description, 'Diligent could not tell whether Gmail sent this mail. It is still in Drafts. It has not been sent again.');
  assert.equal((await it.run(you, 'draft_save', { ...mail, ...open.send })).result, 'send_open');
  assert.equal((await it.run(you, 'draft_discard', open.where)).result, 'send_open');
  const store = await openStore(it.database as unknown as D1Database, PART_TABLES);
  await scheduledMailCheck(store, it.connectionsOn(store), new Date(Date.UTC(2026, 11, 1, 9, 0)));
  assert.deepEqual(await rows(open), before, 'the open claim is exactly as it was');
  assert.equal(sends(from), 1, 'no send was issued');
  assert.equal(open.box.drafts.get(open.draft)?.message.id, open.version);
  assert.deepEqual(((await it.run(you, 'send_status', { account: open.account })).claims as { draft: string }[]).map((claim) => claim.draft), [open.draft]);

  // The lapse is for a hold only: the year-old hold is taken over, and that draft sends once.
  assert.equal((await it.run(you, 'mail_send', held.send)).result, 'sent');
  assert.equal(sends(from), 2);
  assert.equal(held.box.sent.length, 1);
  assert.equal(open.box.sent.length, 0);
});

test('a first send held at Gmail and applied late: while it is held nothing Diligent may do sends again or closes the claim, and when let go the check finds it sent', async (t) => {
  const one = await drafted();
  const from = it.gmail.calls.length;
  const request = { ...one.send, request_id: 'mail-send-held-00001' };
  const held = holdAtGmail(t, isSend, it);
  // The caller gives up after its wait. Gmail has the request and has not acted on it.
  assert.equal((await it.run(you, 'mail_send', request)).result, 'outcome_unknown');
  assert.equal(one.box.sent.length, 0);
  const open = await rows(one);
  await pass(it, YEAR_MS);
  const aged = await rows(one);
  assert.deepEqual(aged.map((row) => row.state), ['open']);

  // Everything Diligent may do in the meantime, tried.
  for (let turn = 0; turn < 3; turn += 1) {
    const checked = await it.run(you, 'send_status', one.where);
    assert.deepEqual([checked.result, checked.in_drafts], ['outcome_unknown', true]);
    assert.equal((await it.run(you, 'mail_send', request)).result, 'outcome_unknown');
    assert.equal((await it.run(you, 'mail_send', one.send)).result, 'outcome_unknown');
    assert.equal((await it.run(you, 'draft_save', { ...mail, ...one.send, text: 'Changed' })).result, 'send_open');
    assert.equal((await it.run(you, 'draft_discard', one.where)).result, 'send_open');
  }
  const store = await openStore(it.database as unknown as D1Database, PART_TABLES);
  await scheduledMailCheck(store, it.connectionsOn(store), new Date(Date.UTC(2026, 11, 1, 9, 15)));
  assert.equal(sends(from), 1, 'one send request, and no other');
  assert.equal(it.gmail.calls.slice(from).filter(isDraftWrite).length, 0, 'no save and no discard reached Gmail');
  assert.deepEqual(await rows(one), aged, 'nothing closed and nothing changed');
  assert.equal(open[0]!.request_id, request.request_id);

  // Gmail acts on the request at last.
  held.release();
  await until(() => one.box.sent.length === 1, 'the held send was applied');
  const found = await it.run(you, 'send_status', one.where);
  assert.deepEqual([found.result, found.message], ['sent', one.box.sent[0]!.message]);
  assert.equal(sends(from), 1);
  assert.equal(one.box.sent.length, 1);
});

test('the owner withdraws while the first send is still held at Gmail: the draft is deleted, the late request finds none, and one mail goes for the new draft', async (t) => {
  const one = await drafted();
  const from = it.gmail.calls.length;
  const actedFrom = it.gmail.acted.length;
  const held = holdAtGmail(t, isSend, it);
  assert.equal((await it.run(you, 'mail_send', one.send)).result, 'outcome_unknown');
  const asked = it.gmail.calls.length;
  const request = { ...one.where, request_id: 'send-withdraw-00001' };
  const withdrawn = await it.run(you, 'send_withdraw', request);
  assert.equal(withdrawn.result, 'withdrawn');
  assert.equal(withdrawn.description, 'Gmail deleted the draft, and it was not in Sent.');
  // The delete, then the search of Sent after it.
  assert.deepEqual(calls(asked), [`DELETE drafts/${one.draft}`, `GET messages rfc822msgid:${(await rows(one))[0]!.message_id}`]);
  assert.equal(one.box.drafts.size, 0);
  assert.deepEqual((await rows(one)).map((row) => [row.state, row.deleted_at !== null, row.closed_at !== null]), [['withdrawn', true, true]]);

  // The first request is applied now, after the delete: Gmail has no such draft.
  // Until it is let go the pretend Gmail has acted on no send of this test.
  const actedSends = () => it.gmail.acted.slice(actedFrom).filter((done) => isSend(done.request));
  assert.equal(actedSends().length, 0);
  held.release();
  await until(() => actedSends().length === 1, 'the held send was applied');
  assert.deepEqual(actedSends().map((done) => done.status), [404], 'Gmail found no draft to send');
  assert.equal(one.box.sent.length, 0, 'no mail went for the withdrawn draft');
  // The row stays withdrawn for every later request, and that draft is never sent.
  assert.deepEqual(await it.run(you, 'send_withdraw', request), withdrawn);
  assert.equal((await it.run(you, 'send_withdraw', one.where)).result, 'withdrawn');
  assert.equal((await it.run(you, 'mail_send', one.send)).result, 'withdrawn');
  assert.equal((await it.run(you, 'send_status', one.where)).result, 'withdrawn');
  assert.equal((await it.run(you, 'draft_save', { ...mail, ...one.send })).result, 'send_closed');
  assert.equal((await it.run(you, 'draft_get', one.where)).result, 'gone');
  assert.equal((await it.run(you, 'draft_discard', one.where)).result, 'gone');
  assert.deepEqual(await states(one), ['withdrawn']);
  assert.equal(sends(from), 1);

  // To send the mail after all, the owner sends a new draft: a new ID, a new claim.
  const again = await it.run(you, 'draft_save', { ...mail, account: one.account });
  assert.notEqual(again.draft, one.draft);
  assert.equal((await it.run(you, 'mail_send', { account: one.account, draft: again.draft, version: again.version })).result, 'sent');
  assert.equal(sends(from), 2);
  assert.equal(one.box.sent.length, 1, 'one mail in all');
  assert.equal(one.box.sent[0]!.draft, again.draft);
});

test('the first send is applied late and then the owner withdraws: the delete finds no draft, Sent has the mail, and the answer is sent', async (t) => {
  const one = await drafted();
  const from = it.gmail.calls.length;
  const held = holdAtGmail(t, isSend, it);
  assert.equal((await it.run(you, 'mail_send', one.send)).result, 'outcome_unknown');
  held.release();
  await until(() => one.box.sent.length === 1, 'the held send was applied');
  const answer = await it.run(you, 'send_withdraw', one.where);
  assert.deepEqual([answer.result, answer.message], ['sent', one.box.sent[0]!.message]);
  assert.deepEqual((await rows(one)).map((row) => [row.state, row.deleted_at]), [['sent', null]]);
  assert.equal(sends(from), 1);
  assert.equal(one.box.sent.length, 1);
});

test("the claim lands and its answer reaches the program late: whatever is done meanwhile, the late send is that draft's one request", async (t) => {
  // A store that lands the claim and then keeps the program waiting for the answer.
  const waiting = (on: MailSetup) => {
    let landed = (): void => undefined;
    let release = (): void => undefined;
    const hasLanded = new Promise<void>((resolve) => { landed = resolve; });
    const released = new Promise<void>((resolve) => { release = resolve; });
    t.after(() => release());
    const store: Store = {
      rows: on.store.rows,
      land: on.store.land,
      async landOne<Row>(write: Write) {
        const answer = await on.store.landOne<Row>(write);
        if (isClaim(write)) {
          landed();
          await released;
        }
        return answer;
      },
    };
    return { store, hasLanded, release };
  };

  // Withdrawn while the answer is still on its way: the late send finds no draft.
  const one = await drafted();
  let from = it.gmail.calls.length;
  let late = waiting(it);
  let sending = it.runOn(late.store)(you, 'mail_send', one.send);
  await reached(late.hasLanded, sending, 'the send');
  assert.deepEqual(await states(one), ['open']);
  assert.equal(sends(from), 0);
  const checked = await it.run(you, 'send_status', one.where);
  assert.deepEqual([checked.result, checked.in_drafts], ['outcome_unknown', true]);
  assert.equal((await it.run(you, 'mail_send', one.send)).result, 'outcome_unknown');
  assert.equal((await it.run(you, 'draft_save', { ...mail, ...one.send })).result, 'send_open');
  assert.equal((await it.run(you, 'send_withdraw', one.where)).result, 'withdrawn');
  late.release();
  assert.equal((await sending).result, 'withdrawn');
  assert.equal(sends(from), 1, 'the one request, late');
  assert.equal(one.box.sent.length, 0, 'and no mail');
  assert.deepEqual(await states(one), ['withdrawn']);

  // Left alone: the late send goes once, and nothing else could have claimed the draft.
  const two = await drafted();
  from = it.gmail.calls.length;
  late = waiting(it);
  sending = it.runOn(late.store)(you, 'mail_send', two.send);
  await reached(late.hasLanded, sending, 'the send');
  await pass(it, YEAR_MS);
  for (let tap = 0; tap < 3; tap += 1) {
    assert.equal((await it.run(you, 'mail_send', two.send)).result, 'outcome_unknown');
  }
  assert.equal(sends(from), 0);
  late.release();
  assert.equal((await sending).result, 'sent');
  assert.equal(sends(from), 1);
  assert.equal(two.box.sent.length, 1);
});

test('a request that only found a claim, lost its answer and is replayed after the claim closed never sends, and nor does any new request, ever', async (t) => {
  // Request A's send is held at Gmail. Request B finds A's open claim, and
  // the program stops before B's answer is kept.
  const one = await drafted({}, slow);
  const from = slow.gmail.calls.length;
  const held = holdAtGmail(t, isSend, slow, refusal(400));
  const a = slow.run(you, 'mail_send', { ...one.send, request_id: 'mail-send-first-0001' });
  await reached(held.arrived, a, 'the first request');
  const b = { ...one.send, request_id: 'mail-send-found-0001' };
  await assert.rejects(slow.runOn(losingTheAnswer(slow))(you, 'mail_send', b), /The program stopped here\./);
  assert.equal((await slow.store.rows('SELECT 1 FROM operations_requests WHERE request_id = ?', b.request_id)).length, 0);
  // Gmail refuses A's request, and the claim closes as not sent.
  held.release();
  const first = await a;
  assert.deepEqual([first.result, first.reason], ['not_sent', 'refused']);
  assert.equal(first.description, 'Gmail refused to send this draft. It was not sent, and Diligent will not send this draft again.');
  // B again, with no kept answer of its own, is not a new tap: no state of
  // the row allows another send.
  const asked = slow.sent();
  const replay = await slow.run(you, 'mail_send', b);
  assert.deepEqual([replay.result, replay.reason], ['not_sent', 'refused']);
  for (let tap = 0; tap < 50; tap += 1) {
    assert.equal((await slow.run(you, 'mail_send', one.send)).result, 'not_sent');
  }
  assert.equal(slow.sent(), asked, 'not one request to Google');
  assert.equal(sends(from, slow), 1);
  assert.deepEqual((await rows(one)).map((row) => [row.state, row.request_id]), [['not_sent', 'mail-send-first-0001']]);
  assert.equal(one.box.sent.length, 0);
});

test('the program stops before the hold or while holding: nothing is sent, and the draft sends once when a later request takes the lapsed hold', async (t) => {
  const before = await drafted();
  let from = it.gmail.calls.length;
  await assert.rejects(it.runOn(stoppingAt(isHold, false))(you, 'mail_send', before.send), /The program stopped here\./);
  assert.equal(sends(from), 0);
  assert.deepEqual(await rows(before), []);
  assert.equal((await it.run(you, 'mail_send', before.send)).result, 'sent');
  assert.equal(sends(from), 1);

  const holding = await drafted();
  from = it.gmail.calls.length;
  stopClock(t);
  await assert.rejects(it.runOn(stoppingAt(isHold, true))(you, 'mail_send', holding.send), /The program stopped here\./);
  assert.equal(sends(from), 0);
  assert.equal((await it.run(you, 'send_status', holding.where)).result, 'no_send');
  assert.equal((await it.run(you, 'send_withdraw', holding.where)).result, 'no_send');
  assert.deepEqual((await it.run(you, 'send_status', { account: holding.account })).claims, []);
  // The clock is stopped, so only `pass` ages the hold. The separate lapse
  // test exercises the 60-second boundary.
  await pass(it, HOLD_LAPSE_MS / 2);
  assert.equal((await it.run(you, 'mail_send', holding.send)).result, 'draft_busy');
  await pass(it, HOLD_LAPSE_MS / 2 + 5_000);
  assert.equal((await it.run(you, 'mail_send', holding.send)).result, 'sent');
  assert.equal(sends(from), 1);
  assert.equal(holding.box.sent.length, 1);
});

test('the program stops after the claim and before the send: nothing went, nothing ever sends that draft, and the owner withdraws it and sends a new one', async () => {
  const one = await drafted();
  const from = it.gmail.calls.length;
  const request = { ...one.send, request_id: 'mail-send-stop-00001' };
  await assert.rejects(it.runOn(stoppingAt(isClaim, true))(you, 'mail_send', request), /The program stopped here\./);
  assert.equal(sends(from), 0);
  assert.deepEqual((await rows(one)).map((row) => [row.state, row.request_id]), [['open', request.request_id]]);
  assert.match((await rows(one))[0]!.message_id!, GMAIL_MESSAGE_ID);

  // The claim stands, now and a year on. The check reads Gmail and says so;
  // the same request and a new tap answer from the row; the draft is left as it is.
  for (const later of [0, YEAR_MS]) {
    await pass(it, later);
    const checked = await it.run(you, 'send_status', one.where);
    assert.deepEqual([checked.result, checked.in_drafts], ['outcome_unknown', true]);
    const asked = it.sent();
    assert.equal((await it.run(you, 'mail_send', one.send)).result, 'outcome_unknown');
    assert.equal((await it.run(you, 'draft_save', { ...mail, ...one.send, text: 'Changed' })).result, 'send_open');
    assert.equal((await it.run(you, 'draft_discard', one.where)).result, 'send_open');
    assert.equal(it.sent(), asked, 'a tap, a save and a discard of a claimed draft ask Google nothing');
    assert.deepEqual(await states(one), ['open']);
  }
  assert.equal((await it.run(you, 'mail_send', request)).result, 'outcome_unknown');
  assert.equal(one.box.drafts.get(one.draft)?.message.id, one.version);
  assert.deepEqual(((await it.run(you, 'send_status', { account: one.account })).claims as { draft: string }[]).map((claim) => claim.draft), [one.draft]);
  assert.equal(sends(from), 0);

  // The owner reads the words, withdraws the draft and sends a new one.
  assert.equal((await it.run(you, 'draft_get', one.where)).text, text);
  assert.equal((await it.run(you, 'send_withdraw', one.where)).result, 'withdrawn');
  assert.deepEqual((await it.run(you, 'send_status', { account: one.account })).claims, []);
  assert.equal((await it.run(you, 'mail_send', one.send)).result, 'withdrawn');
  assert.equal(sends(from), 0, 'that draft was never sent');
  const again = await it.run(you, 'draft_save', { ...mail, account: one.account });
  assert.equal((await it.run(you, 'mail_send', { account: one.account, draft: again.draft, version: again.version })).result, 'sent');
  assert.equal(sends(from), 1);
  assert.equal(one.box.sent.length, 1);
});

test('the program stops after the send and before the outcome is written: the claim stays open, and the check finds the mail in Sent without sending', async () => {
  const one = await drafted();
  const from = it.gmail.calls.length;
  const request = { ...one.send, request_id: 'mail-send-stop-00002' };
  await assert.rejects(it.runOn(stoppingAt(isSentOutcome, false))(you, 'mail_send', request), /The program stopped here\./);
  assert.equal(sends(from), 1);
  assert.equal(one.box.sent.length, 1);
  assert.deepEqual((await rows(one)).map((row) => [row.state, row.sent_message]), [['open', null]]);
  // The same request again answers from the row, and asks Gmail nothing.
  const asked = it.gmail.calls.length;
  assert.equal((await it.run(you, 'mail_send', request)).result, 'outcome_unknown');
  assert.deepEqual(calls(asked), []);
  const found = await it.run(you, 'send_status', one.where);
  assert.deepEqual([found.result, found.message], ['sent', one.box.sent[0]!.message]);
  assert.deepEqual((await rows(one)).map((row) => [row.state, row.sent_message]), [['sent', one.box.sent[0]!.message]]);
  assert.equal(sends(from), 1);
  assert.equal(one.box.sent.length, 1);
});

test('Gmail answers after the wait: not known at first, then a check finds the mail sent, and it is never sent again', async (t) => {
  const one = await drafted();
  const from = it.gmail.calls.length;
  sendBehaves(t, 'late');
  const request = { ...one.send, request_id: 'mail-send-late-00001' };
  const first = await it.run(you, 'mail_send', request);
  assert.equal(first.result, 'outcome_unknown');
  assert.equal(one.box.sent.length, 1, 'Gmail did send it');
  assert.equal(sends(from), 1);
  // The kept answer is the one given then. The check reads Gmail.
  assert.deepEqual(await it.run(you, 'mail_send', request), first);
  const found = await it.run(you, 'send_status', one.where);
  assert.deepEqual([found.result, found.message], ['sent', one.box.sent[0]!.message]);
  assert.deepEqual(await states(one), ['sent']);
  assert.equal(sends(from), 1);
});

test('only what Gmail documents as a refusal closes a claim: no answer, a 5xx, a redirect, a status its page does not list and a body that does not read all leave it open', async (t) => {
  const unknown: GmailBehaviour[] = [
    'no_answer',
    { status: 503, body: { error: { code: 503, message: 'SENDPROVIDERMARK' } } },
    { status: 500 },
    { status: 302, headers: { Location: 'https://redirect.example/send' } },
    { status: 200, body: { message: 'SENDPROVIDERMARK' } },
    { status: 200, body: { id: 'not an id' } },
    { status: 204 },
    { status: 200, body: { id: 'm-over-the-cap', threadId: 't-1', labelIds: ['x'.repeat(70_000)] } },
    // Statuses Gmail's page on errors does not list, each with an error body.
    refusal(402), refusal(405), refusal(409), refusal(412), refusal(418), refusal(451),
    // Listed statuses whose body does not read as Gmail's error naming that status.
    { status: 400 },
    { status: 400, body: 'SENDPROVIDERMARK <html>' },
    { status: 401, body: { message: 'SENDPROVIDERMARK' } },
    { status: 403, body: { error: 'SENDPROVIDERMARK' } },
    { status: 429, headers: { 'retry-after': '30' }, body: { error: { code: 400, message: 'SENDPROVIDERMARK' } } },
    { status: 404 },
    { status: 404, body: { error: { code: 400 } } },
  ];
  for (const behaviour of unknown) {
    const one = await drafted();
    const from = it.gmail.calls.length;
    sendBehaves(t, behaviour);
    const about = JSON.stringify(behaviour).slice(0, 80);
    const answer = await it.run(you, 'mail_send', one.send);
    assert.equal(answer.result, 'outcome_unknown', about);
    assert.doesNotMatch(JSON.stringify(answer), /SENDPROVIDERMARK|redirect\.example|m-over-the-cap/);
    assert.equal(sends(from), 1, about);
    assert.deepEqual(calls(from), [`GET drafts/${one.draft} metadata`, 'POST drafts/send'], about);
    assert.deepEqual(await states(one), ['open'], about);
    // No new tap sends, however often.
    assert.equal((await it.run(you, 'mail_send', one.send)).result, 'outcome_unknown', about);
    assert.equal(sends(from), 1, about);
  }
});

test("a documented refusal closes the claim as not sent only with whole empty Sent and the same draft still there, and never sends it again", async (t) => {
  const cases = [
    [refusal(400), 'refused', undefined],
    [refusal(401, 'authError'), 'refused', undefined],
    [refusal(429, 'rateLimitExceeded', { 'retry-after': '3600' }), 'rate_limited', 3600],
    [refusal(403, 'domainPolicy'), 'domain_policy', undefined],
    [refusal(403, 'userRateLimitExceeded'), 'rate_limited', null],
    [refusal(403, 'forbidden'), 'refused', undefined],
  ] as const;
  for (const [behaviour, reason, wait] of cases) {
    const one = await drafted();
    one.box.replaceSentMessageId = true;
    const from = it.gmail.calls.length;
    sendBehaves(t, behaviour);
    const request = { ...one.send, request_id: `mail-send-refused-${from}` };
    const answer = await it.run(you, 'mail_send', request);
    assert.deepEqual([answer.result, answer.reason, answer.wait_seconds], ['not_sent', reason, wait], reason);
    assert.doesNotMatch(JSON.stringify(answer), /SENDPROVIDERMARK/);
    const [row] = await rows(one);
    assert.deepEqual([row!.state, row!.reason], ['not_sent', reason]);
    // The send, then one search of Sent and one proof the draft exists.
    assert.deepEqual(calls(from), [`GET drafts/${one.draft} metadata`, 'POST drafts/send', `GET messages rfc822msgid:${row!.message_id}`, `GET drafts/${one.draft} minimal`]);
    assert.equal(one.box.sent.length, 0);
    it.gmailBehaves(() => 'answer');
    // The kept answer leaves the wait out. No request, old or new, sends this draft again.
    const repeat = await it.run(you, 'mail_send', request);
    assert.deepEqual([repeat.result, repeat.reason, repeat.wait_seconds], ['not_sent', reason, undefined]);
    const asked = it.sent();
    assert.equal((await it.run(you, 'mail_send', one.send)).result, 'not_sent');
    // A save of it would be a draft that cannot go.
    const saved = await it.run(you, 'draft_save', { ...mail, ...one.send, text: 'Shorter' });
    assert.equal(saved.result, 'send_closed');
    assert.match(saved.description, /Diligent sends a draft once, so this draft will not be sent\./);
    assert.equal(it.sent(), asked);
    assert.equal(sends(from), 1);
    // The draft is still in Gmail: it can be read and discarded, and its
    // words sent as a new draft.
    assert.equal((await it.run(you, 'draft_get', one.where)).text, text);
    assert.equal((await it.run(you, 'send_status', one.where)).reason, reason);
    assert.equal((await it.run(you, 'draft_discard', one.where)).result, 'discarded');
    assert.deepEqual(await states(one), ['not_sent']);
    const again = await it.run(you, 'draft_save', { ...mail, account: one.account });
    assert.equal((await it.run(you, 'mail_send', { account: one.account, draft: again.draft, version: again.version })).result, 'sent');
    assert.equal(sends(from), 2);
    assert.deepEqual(one.box.sent.map((sent) => sent.draft), [again.draft]);
  }
});

test('a refusal with a mail in Sent is sent, and a refusal whose search of Sent fails or finds two leaves the claim open', async (t) => {
  const ownId = (one: Drafted) => one.box.drafts.get(one.draft)!.payload.headers.find((header) => header.name.toLowerCase() === 'message-id')!.value;
  // Gmail refuses, and the mail is in Sent all the same.
  const sent = await drafted();
  let from = it.gmail.calls.length;
  const draftId = ownId(sent);
  sendBehaves(t, { ...refusal(400), sendBeforeAnswer: true });
  const answer = await it.run(you, 'mail_send', sent.send);
  const sentId = sent.box.sent[0]!.message;
  const sentThread = sent.box.messages.find(({ id }) => id === sentId)!.thread;
  assert.deepEqual([answer.result, answer.message, answer.thread], ['sent', sentId, sentThread]);
  assert.deepEqual((await rows(sent)).map((row) => [row.state, row.reason, row.sent_message]), [['sent', null, sentId]]);
  assert.equal(sent.box.drafts.has(sent.draft), false);
  assert.match(draftId, /\+.*=/);
  const query = new URL(it.gmail.calls.slice(from).find(isSearch)!.url);
  assert.equal(query.searchParams.get('q'), `rfc822msgid:${draftId}`);
  assert.match(query.search, /%2B.*%3D/);
  assert.equal(sends(from), 1);

  // The search fails: not known, and the claim is not closed.
  const failed = await drafted();
  from = it.gmail.calls.length;
  it.gmailBehaves((request) => (isSend(request) ? refusal(429, 'rateLimitExceeded') : isSearch(request) ? { status: 503 } : 'answer'));
  assert.equal((await it.run(you, 'mail_send', failed.send)).result, 'outcome_unknown');
  assert.deepEqual(await states(failed), ['open']);
  assert.equal(sends(from), 1);

  // Two mails in Sent with that Message-ID prove nothing.
  const twice = await drafted();
  from = it.gmail.calls.length;
  const copied = ownId(twice);
  sendBehaves(t, () => {
    for (const copy of ['copy-one', 'copy-two']) twice.box.add({ id: copy, labels: ['SENT'], at: Date.now(), headers: [{ name: 'Message-ID', value: copied }] });
    return refusal(400);
  });
  assert.equal((await it.run(you, 'mail_send', twice.send)).result, 'outcome_unknown');
  assert.deepEqual(await states(twice), ['open']);
  assert.equal(sends(from), 1);
});

test('a documented refusal cannot say not sent when Gmail sent with a different Message-ID or the draft read gives no proof', async (t) => {
  const changed = await drafted();
  changed.box.replaceSentMessageId = true;
  sendBehaves(t, { ...refusal(400), sendBeforeAnswer: true });
  const from = it.gmail.calls.length;
  const answer = await it.run(you, 'mail_send', changed.send);
  assert.equal(answer.result, 'outcome_unknown');
  const [open] = await rows(changed);
  const mail = changed.box.messages.find(({ id }) => id === changed.box.sent[0]!.message)!;
  assert.notEqual(mail.headers[0]!.value, open!.message_id);
  assert.deepEqual([open!.state, open!.reason, changed.box.drafts.has(changed.draft), mail.labels], ['open', null, false, ['SENT']]);
  assert.deepEqual(calls(from), [`GET drafts/${changed.draft} metadata`, 'POST drafts/send', `GET messages rfc822msgid:${open!.message_id}`, `GET drafts/${changed.draft} minimal`]);
  assert.equal((await it.run(you, 'send_status', changed.where)).result, 'draft_gone');
  assert.deepEqual(await states(changed), ['open']);
  assert.equal(sends(from), 1);

  const failures = [
    { status: 503 },
    { status: 200, body: { id: 'r-another', message: { id: 'other-version' } } },
  ];
  for (const failure of failures) {
    const held = await drafted();
    it.gmailBehaves((request) => isSend(request) ? refusal(429) : isDraftRead(request, 'minimal') ? failure : 'answer');
    assert.equal((await it.run(you, 'mail_send', held.send)).result, 'outcome_unknown');
    it.gmailBehaves(() => 'answer');
    const checked = await it.run(you, 'send_status', held.where);
    assert.deepEqual([checked.result, checked.in_drafts, (await rows(held))[0]!.reason], ['outcome_unknown', true, null]);
    assert.deepEqual(await states(held), ['open']);
  }
});

test('a documented refusal leaves the claim open when Gmail still holds the draft at another version', async (t) => {
  const one = await drafted();
  const stored = one.box.drafts.get(one.draft)!;
  const from = it.gmail.calls.length;
  sendBehaves(t, () => {
    stored.message.id = `${one.version}-edited`;
    return refusal(400);
  });

  assert.equal((await it.run(you, 'mail_send', one.send)).result, 'outcome_unknown');
  const [row] = await rows(one);
  assert.deepEqual([row!.state, row!.reason, row!.closed_at], ['open', null, null]);
  assert.equal(one.box.sent.length, 0);
  assert.deepEqual(calls(from), [`GET drafts/${one.draft} metadata`, 'POST drafts/send',
    `GET messages rfc822msgid:${row!.message_id}`, `GET drafts/${one.draft} minimal`]);

  const checked = await it.run(you, 'send_status', one.where);
  assert.deepEqual([checked.result, checked.in_drafts], ['outcome_unknown', true]);
  assert.deepEqual(await states(one), ['open']);
  assert.equal(sends(from), 1);
});

test('a changed sent Message-ID leaves an accepted send sent and keeps a lost answer open', async (t) => {
  const accepted = await drafted();
  accepted.box.replaceSentMessageId = true;
  const before = it.gmail.calls.length;
  assert.equal((await it.run(you, 'mail_send', accepted.send)).result, 'sent');
  const [row] = await rows(accepted);
  const sent = accepted.box.messages.find(({ id }) => id === row!.sent_message)!;
  assert.notEqual(sent.headers[0]!.value, row!.message_id);
  assert.deepEqual([row!.state, accepted.box.drafts.has(accepted.draft), sends(before)], ['sent', false, 1]);

  const lost = await drafted();
  lost.box.replaceSentMessageId = true;
  const from = it.gmail.calls.length;
  sendBehaves(t, 'late');
  assert.equal((await it.run(you, 'mail_send', lost.send)).result, 'outcome_unknown');
  it.gmailBehaves(() => 'answer');
  const [open] = await rows(lost);
  const landed = lost.box.messages.find(({ id }) => id === lost.box.sent[0]!.message)!;
  assert.notEqual(landed.headers[0]!.value, open!.message_id);
  assert.equal(lost.box.drafts.has(lost.draft), false);
  assert.equal((await it.run(you, 'send_status', lost.where)).result, 'draft_gone');
  assert.equal((await it.run(you, 'send_withdraw', lost.where)).result, 'draft_gone', 'the real delete sees no draft and confirms no deletion');
  for (const body of [
    { resultSizeEstimate: 0, nextPageToken: 'next-page' },
    { messages: ['one', 'two'].map((id) => ({ id, threadId: 'thread' })) },
  ]) {
    it.gmailBehaves((request) => isSearch(request) ? { status: 200, body } : 'answer');
    assert.equal((await it.run(you, 'send_status', lost.where)).result, 'outcome_unknown');
    assert.deepEqual(await states(lost), ['open']);
  }
  // Exactly one matching entry still stands as evidence. The actual sent
  // message has the other ID, so add a separate message with the claimed ID.
  it.gmailBehaves(() => 'answer');
  lost.box.add({ id: 'same-id', labels: ['SENT'], at: Date.now(), headers: [{ name: 'Message-ID', value: open!.message_id! }] });
  const found = await it.run(you, 'send_status', lost.where);
  assert.deepEqual([found.result, found.message], ['sent', 'same-id']);
  assert.deepEqual(await states(lost), ['sent']);
  assert.equal(sends(from), 1);
});

test('the trial compares both sent headers after the claim closes and ignores an unreadable header', async (t) => {
  for (const [replace, read, counts] of [
    [false, 'answer', [1, 0]],
    [true, 'answer', [0, 1]],
    [true, { status: 503 }, [0, 0]],
  ] as const) {
    const one = await drafted({}, slow);
    one.box.replaceSentMessageId = replace;
    const gate = holdAtGmail(t, (request) => new URL(request.url).searchParams.get('metadataHeaders') === 'Message-ID', slow, read);
    const tally = trialTallies('request');
    const from = slow.gmail.calls.length;
    const send = slow.runOn(slow.store, tally.google, tally.sentMessageId)(you, 'mail_send', one.send);
    await reached(gate.arrived, send, 'the sent Message-ID read');
    assert.deepEqual(await states(one), ['sent'], 'the header read starts after the claim closes');
    gate.release();
    assert.equal((await send).result, 'sent');
    const line = tally.line();
    assert.deepEqual([line.sent_message_id_agree, line.sent_message_id_differ], counts);
    assert.equal(sends(from, slow), 1);
    assert.doesNotMatch(JSON.stringify(line), /mail\.gmail\.com|sent-message-|CA\+/);
    slow.gmailBehaves(() => 'answer');
  }
});

test('a 404 to a send that went under a different Message-ID still leaves the claim open', async (t) => {
  const one = await drafted();
  one.box.replaceSentMessageId = true;
  const from = it.gmail.calls.length;
  sendBehaves(t, { ...refusal(404, 'notFound'), sendBeforeAnswer: true });
  assert.equal((await it.run(you, 'mail_send', one.send)).result, 'draft_gone');
  const [open] = await rows(one);
  const sent = one.box.messages.find(({ id }) => id === one.box.sent[0]!.message)!;
  assert.notEqual(sent.headers[0]!.value, open!.message_id);
  assert.deepEqual([open!.state, one.box.drafts.has(one.draft), sends(from)], ['open', false, 1]);
});

test('stated withdrawal limit: if Gmail confirms delete and sends under a different Message-ID, the row ends withdrawn', async (t) => {
  const one = await drafted();
  one.box.replaceSentMessageId = true;
  const from = it.gmail.calls.length;
  sendBehaves(t, 'late');
  assert.equal((await it.run(you, 'mail_send', one.send)).result, 'outcome_unknown');
  // Model both effects succeeding. The pretend Gmail normally answers 404
  // to a delete after a send, as the separate lost-answer test shows.
  it.gmailBehaves((request) => request.method === 'DELETE' ? { status: 204 } : 'answer');
  assert.equal((await it.run(you, 'send_withdraw', one.where)).result, 'withdrawn');
  assert.equal((await it.run(you, 'send_status', one.where)).result, 'withdrawn');
  const [row] = await rows(one);
  const sent = one.box.messages.find(({ id }) => id === one.box.sent[0]!.message)!;
  assert.notEqual(sent.headers[0]!.value, row!.message_id);
  assert.deepEqual([row!.state, row!.deleted_at !== null, one.box.drafts.has(one.draft), sent.labels, sends(from)], ['withdrawn', true, false, ['SENT'], 1]);
});

test('a search of Sent is evidence only when it is whole: a page with more to come, or a result that does not read, closes nothing on any path', async (t) => {
  const page = (messages?: unknown, token?: unknown): GmailBehaviour => ({ status: 200, body: { ...(messages === undefined ? {} : { messages }), ...(token === undefined ? {} : { nextPageToken: token }) } });
  const here = [{ id: 'm-on-this-page', threadId: 't-on-this-page' }];
  const partial: [string, GmailBehaviour][] = [['more to come and no list', page(undefined, 'next-page')], ['more to come and one here', page(here, 'next-page')], ['more to come and an empty list', page([], 'next-page')], ['an empty-string continuation', page([], '')]];
  const unread: [string, GmailBehaviour][] = [
    ['a list that is null', page(null)],
    ['a list that is not a list', page({})],
    ['an object with an error member', { status: 200, body: { error: { code: 200, message: 'SENDPROVIDERMARK' }, messages: [] } }],
    ['an error member and an estimate of 0', { status: 200, body: { error: { code: 200, message: 'SENDPROVIDERMARK' }, resultSizeEstimate: 0 } }],
    ['an empty object', page()],
    ['an estimate above 0 and no list', { status: 200, body: { resultSizeEstimate: 3 } }],
    ['an empty list with no estimate', page([])],
    ['an array', { status: 200, body: [] }],
    ['a string', { status: 200, body: 'none' }],
    ['a token that is not text', page([], 7)],
    ['an entry with a malformed id', page([{ id: 'not an id', threadId: 't-on-this-page' }])],
    ['an entry with a missing threadId', page([{ id: 'm-on-this-page' }])],
    ['an entry with a threadId that is null', page([{ id: 'm-on-this-page', threadId: null }])],
    ['an entry with a threadId that is not text', page([{ id: 'm-on-this-page', threadId: 7 }])],
    ['an entry with a malformed threadId', page([{ id: 'm-on-this-page', threadId: 'not an id' }])],
  ];
  t.after(() => it.gmailBehaves(() => 'answer'));
  const from = it.gmail.calls.length;
  let drafts = 0;
  for (const [about, search] of [...partial, ...unread]) {
    const whole = partial.some(([name]) => name === about);
    // Gmail refuses the send: the claim is not closed as not sent, nor as sent.
    const refused = await drafted();
    it.gmailBehaves((request) => (isSearch(request) ? search : isSend(request) ? refusal(400) : 'answer'));
    assert.equal((await it.run(you, 'mail_send', refused.send)).result, 'outcome_unknown', `a refusal, ${about}`);
    assert.deepEqual(await states(refused), ['open'], about);
    // The send is answered 404.
    const gone = await drafted();
    it.gmailBehaves((request) => {
      if (isSend(request)) gone.box.drafts.delete(gone.draft);
      return isSearch(request) ? search : 'answer';
    });
    assert.equal((await it.run(you, 'mail_send', gone.send)).result, 'outcome_unknown', `a 404, ${about}`);
    assert.deepEqual(await states(gone), ['open'], about);
    // A check of a claim whose draft is gone.
    assert.equal((await it.run(you, 'send_status', gone.where)).result, whole ? 'outcome_unknown' : 'not_reachable', `a check, ${about}`);
    assert.deepEqual(await states(gone), ['open'], about);
    // A withdrawal whose delete is answered 404: the claim stays open with no delete confirmed.
    assert.equal((await it.run(you, 'send_withdraw', gone.where)).result, 'outcome_unknown', `a 404 withdrawal, ${about}`);
    assert.deepEqual((await rows(gone)).map((row) => [row.state, row.deleted_at]), [['open', null]], about);
    // A withdrawal: Gmail confirms the delete, and the claim is not closed as withdrawn.
    assert.equal((await it.run(you, 'send_withdraw', refused.where)).result, 'outcome_unknown', `a withdrawal, ${about}`);
    assert.deepEqual((await rows(refused)).map((row) => [row.state, row.deleted_at !== null]), [['open', true]], about);
    // A check of a claim that closed as not sent: it stays what it was.
    const closed = await drafted();
    it.gmailBehaves((request) => (isSend(request) ? refusal(400) : 'answer'));
    assert.equal((await it.run(you, 'mail_send', closed.send)).result, 'not_sent');
    it.gmailBehaves((request) => (isSearch(request) ? search : 'answer'));
    assert.equal((await it.run(you, 'send_status', closed.where)).result, 'not_sent', `a closed claim, ${about}`);
    assert.deepEqual(await states(closed), ['not_sent'], about);
    // The next whole search settles the withdrawal.
    it.gmailBehaves(() => 'answer');
    assert.equal((await it.run(you, 'send_status', refused.where)).result, 'withdrawn', about);
    drafts += 3;
  }
  // A whole empty result is estimate 0, no continuation, and either no list or
  // an empty one. It closes on every path that uses the search. An estimate
  // above 0 with no list, and an empty list with no estimate, are above.
  const empty: [string, GmailBehaviour][] = [
    ['an estimate of 0 and no list', { status: 200, body: { resultSizeEstimate: 0 } }],
    ['an estimate of 0 and an empty list', { status: 200, body: { resultSizeEstimate: 0, messages: [] } }],
  ];
  for (const [about, search] of empty) {
    const refused = await drafted();
    it.gmailBehaves((request) => (isSearch(request) ? search : isSend(request) ? refusal(400) : 'answer'));
    assert.equal((await it.run(you, 'mail_send', refused.send)).result, 'not_sent', `a refusal, ${about}`);
    assert.deepEqual(await states(refused), ['not_sent'], about);
    const gone = await drafted();
    it.gmailBehaves((request) => {
      if (isSend(request)) gone.box.drafts.delete(gone.draft);
      return isSearch(request) ? search : 'answer';
    });
    assert.equal((await it.run(you, 'mail_send', gone.send)).result, 'draft_gone', `a 404, ${about}`);
    assert.deepEqual(await states(gone), ['open'], about);
    assert.equal((await it.run(you, 'send_status', gone.where)).result, 'draft_gone', `a check, ${about}`);
    assert.deepEqual(await states(gone), ['open'], about);
    assert.equal((await it.run(you, 'send_withdraw', gone.where)).result, 'draft_gone', `a 404 withdrawal, ${about}`);
    assert.deepEqual((await rows(gone)).map((row) => [row.state, row.deleted_at]), [['open', null]], about);
    const open = await drafted();
    it.gmailBehaves((request) => (isSend(request) ? { status: 503 } : 'answer'));
    assert.equal((await it.run(you, 'mail_send', open.send)).result, 'outcome_unknown');
    it.gmailBehaves((request) => (isSearch(request) ? search : 'answer'));
    assert.equal((await it.run(you, 'send_withdraw', open.where)).result, 'withdrawn', `a withdrawal, ${about}`);
    assert.deepEqual((await rows(open)).map((row) => [row.state, row.deleted_at !== null]), [['withdrawn', true]], about);
    it.gmailBehaves((request) => (isSearch(request) ? search : 'answer'));
    assert.equal((await it.run(you, 'send_status', refused.where)).result, 'not_sent', `a closed claim, ${about}`);
    assert.deepEqual(await states(refused), ['not_sent'], about);
    drafts += 3;
  }
  assert.equal(sends(from), drafts, 'one send request for each draft');

  // Exactly one, with no more to come, is sent, over the refusal. The estimate
  // does not outrank a list of messages.
  const one = await drafted();
  it.gmailBehaves((request) => (isSearch(request) ? { status: 200, body: { resultSizeEstimate: 0 } } : isSend(request) ? refusal(400) : 'answer'));
  assert.equal((await it.run(you, 'mail_send', one.send)).result, 'not_sent');
  it.gmailBehaves((request) => (isSearch(request) ? page(here) : 'answer'));
  const found = await it.run(you, 'send_status', one.where);
  assert.deepEqual([found.result, found.message, found.thread], ['sent', 'm-on-this-page', 't-on-this-page']);
  const again = await drafted();
  it.gmailBehaves((request) => (isSearch(request) ? { status: 200, body: { messages: here, resultSizeEstimate: 3 } } : isSend(request) ? refusal(400) : 'answer'));
  const over = await it.run(you, 'mail_send', again.send);
  assert.deepEqual([over.result, over.message, over.thread], ['sent', 'm-on-this-page', 't-on-this-page']);
});

test('a 404 to the send proves only that the draft is gone: Sent is searched, and the answer is sent or draft gone, which stays open', async (t) => {
  const gone = await drafted();
  let from = it.gmail.calls.length;
  sendBehaves(t, () => {
    gone.box.drafts.delete(gone.draft);
    return 'answer';
  });
  const answer = await it.run(you, 'mail_send', gone.send);
  assert.equal(answer.result, 'draft_gone');
  assert.equal(answer.description, 'Diligent could not tell whether Gmail sent this mail. It is no longer in Drafts and was not found in Sent. It has not been sent again.');
  assert.deepEqual(await states(gone), ['open']);
  assert.equal(calls(from).length, 3, 'the read, the send and one search');
  assert.equal(sends(from), 1);
  assert.equal((await it.run(you, 'mail_send', gone.send)).result, 'outcome_unknown');
  assert.equal(sends(from), 1);

  // Gone because it was sent by another hand a moment before: Sent says so.
  const sent = await drafted();
  from = it.gmail.calls.length;
  const id = sent.box.drafts.get(sent.draft)!.payload.headers.find((header) => header.name.toLowerCase() === 'message-id')!.value;
  sendBehaves(t, () => {
    sent.box.drafts.delete(sent.draft);
    sent.box.add({ id: 'sent-elsewhere', labels: ['SENT'], at: Date.now(), headers: [{ name: 'Message-ID', value: id }] });
    return 'answer';
  });
  const found = await it.run(you, 'mail_send', sent.send);
  assert.deepEqual([found.result, found.message], ['sent', 'sent-elsewhere']);
  assert.equal(sends(from), 1);
});

test('only exactly one mail in Sent with the Message-ID is proof: the copy in Drafts never counts, two matches prove nothing, and one found later, in Trash included, is sent', async (t) => {
  const one = await drafted();
  const from = it.gmail.calls.length;
  sendBehaves(t, 'no_answer');
  assert.equal((await it.run(you, 'mail_send', one.send)).result, 'outcome_unknown');
  it.gmailBehaves(() => 'answer');
  const [claim] = await rows(one);
  // The pretend Gmail's search finds the draft's own copy by that Message-ID
  // when no label narrows it, as Gmail's search box would.
  const search = async (labels: string): Promise<{ messages?: { id: string }[] }> => {
    const answer = await it.gmail.send(new Request(`https://gmail.googleapis.com/gmail/v1/users/me/messages?q=${encodeURIComponent(`rfc822msgid:${claim!.message_id}`)}${labels}&includeSpamTrash=true`, { headers: { authorization: it.gmail.calls.at(-1)!.authorization! } }));
    return answer.json();
  };
  assert.deepEqual((await search('')).messages?.map((message) => message.id), [one.version]);
  assert.deepEqual((await search('&labelIds=SENT')).messages ?? [], []);
  // The draft is still there: the check answers not known, never sent, and searches nothing.
  let asked = it.gmail.calls.length;
  assert.equal((await it.run(you, 'send_status', one.where)).result, 'outcome_unknown');
  assert.deepEqual(calls(asked), [`GET drafts/${one.draft} minimal`]);
  // The draft leaves Drafts while a copy with its Message-ID stays in the
  // mailbox outside Sent. That copy is not a sent mail.
  one.box.drafts.delete(one.draft);
  asked = it.gmail.calls.length;
  const gone = await it.run(you, 'send_status', one.where);
  assert.equal(gone.result, 'draft_gone');
  const find = new URL(it.gmail.calls[asked + 1]!.url);
  assert.deepEqual([find.searchParams.get('q'), find.searchParams.getAll('labelIds'), find.searchParams.get('includeSpamTrash'), find.searchParams.get('maxResults')], [`rfc822msgid:${claim!.message_id}`, ['SENT'], 'true', '2']);
  // Diligent cannot tell, so the claim stays open and listed, now and a year on.
  await pass(it, YEAR_MS);
  assert.equal((await it.run(you, 'send_status', one.where)).result, 'draft_gone');
  assert.deepEqual(await states(one), ['open']);
  assert.equal(((await it.run(you, 'send_status', { account: one.account })).claims as unknown[]).length, 1);
  // Two mails in Sent with that Message-ID: not proven.
  const first = one.box.add({ id: 'found-later', thread: 'found-thread', labels: ['SENT', 'TRASH'], at: Date.now(), headers: [{ name: 'Message-ID', value: claim!.message_id! }] });
  one.box.add({ id: 'found-twice', labels: ['SENT'], at: Date.now(), headers: [{ name: 'Message-ID', value: claim!.message_id! }] });
  const two = await it.run(you, 'send_status', one.where);
  assert.equal(two.result, 'outcome_unknown');
  assert.deepEqual(await states(one), ['open']);
  // Exactly one, in Trash: sent.
  one.box.remove('found-twice');
  const later = await it.run(you, 'send_status', one.where);
  assert.deepEqual([later.result, later.message, later.thread], ['sent', first.id, 'found-thread']);
  assert.equal(sends(from), 1);
});

test('a check that cannot read Gmail closes nothing: the mailbox failure is named, and a tap still answers not known', async (t) => {
  const one = await drafted();
  const from = it.gmail.calls.length;
  sendBehaves(t, 'no_answer');
  assert.equal((await it.run(you, 'mail_send', one.send)).result, 'outcome_unknown');
  await pass(it, YEAR_MS);
  for (const [behaviour, result] of [[{ status: 503 }, 'not_reachable'], [{ status: 429, headers: { 'retry-after': '30' } }, 'rate_limited'], ['no_answer', 'not_reachable'], [{ status: 200, body: { id: 'another-draft', message: { id: 'x' } } }, 'not_reachable']] as const) {
    it.gmailBehaves(() => behaviour);
    assert.equal((await it.run(you, 'send_status', one.where)).result, result);
    assert.equal((await it.run(you, 'send_withdraw', one.where)).result, result);
    assert.equal((await it.run(you, 'mail_send', one.send)).result, 'outcome_unknown');
    assert.deepEqual(await states(one), ['open']);
  }
  // The draft is gone and Sent cannot be searched: still not known.
  one.box.drafts.delete(one.draft);
  it.gmailBehaves((request) => (isSearch(request) ? { status: 503 } : 'answer'));
  assert.equal((await it.run(you, 'send_status', one.where)).result, 'not_reachable');
  assert.deepEqual(await states(one), ['open']);
  // A mailbox that cannot be opened: the check names it, the tap answers not known.
  it.gmailBehaves(() => 'answer');
  assert.equal((await it.run(you, 'account_disconnect', { account: one.account })).result, 'disconnected');
  assert.equal((await it.run(you, 'send_status', one.where)).result, 'disconnected');
  assert.equal((await it.run(you, 'send_withdraw', one.where)).result, 'disconnected');
  assert.equal((await it.run(you, 'mail_send', one.send)).result, 'outcome_unknown');
  assert.equal(sends(from), 1);
});

test('a refusal found by the read of the draft leaves no row behind: changed, gone, no recipient, a Bcc, a draft without a Gmail-form Message-ID, a mailbox disconnected meanwhile', async (t) => {
  const from = it.gmail.calls.length;
  // Changed since the version given.
  const changed = await drafted();
  const newer = await it.run(you, 'draft_save', { ...mail, ...changed.send, text: 'A later text' });
  assert.equal(newer.result, 'saved');
  const asked = it.gmail.calls.length;
  assert.equal((await it.run(you, 'mail_send', changed.send)).result, 'draft_changed');
  assert.deepEqual(calls(asked), [`GET drafts/${changed.draft} metadata`]);
  // Already gone.
  const gone = await drafted();
  assert.equal((await it.run(you, 'draft_discard', gone.where)).result, 'discarded');
  assert.equal((await it.run(you, 'mail_send', gone.send)).result, 'gone');
  // No recipient; only Cc is one.
  const empty = await drafted({ to: '', cc: '' });
  assert.equal((await it.run(you, 'mail_send', empty.send)).result, 'no_recipient');
  // A Bcc in any header of that name, whatever its case, an empty one before it included.
  const hidden = await drafted();
  hidden.box.drafts.get(hidden.draft)!.payload.headers.push({ name: 'Bcc', value: '' }, { name: 'bcc', value: 'send-bcc@send-address-mark.example' });
  const refused = await it.run(you, 'mail_send', hidden.send);
  assert.equal(refused.result, 'has_bcc');
  assert.doesNotMatch(JSON.stringify(refused), MARKS);
  // A draft without a Gmail-form ID is refused before the claim.
  const foreign = await drafted();
  foreign.box.drafts.get(foreign.draft)!.payload.headers.find((header) => header.name.toLowerCase() === 'message-id')!.value = '<SENDFOREIGNMARK@mail.example>';
  const other = await it.run(you, 'mail_send', foreign.send);
  assert.equal(other.result, 'not_own_draft');
  assert.doesNotMatch(JSON.stringify(other), MARKS);
  // Disconnected during the read of the draft.
  const cut = await drafted();
  it.gmailBehaves(async (request): Promise<GmailBehaviour> => {
    if (isDraftRead(request, 'metadata')) await it.run(you, 'account_disconnect', { account: cut.account });
    return 'answer';
  });
  t.after(() => it.gmailBehaves(() => 'answer'));
  assert.equal((await it.run(you, 'mail_send', cut.send)).result, 'not_reachable');
  it.gmailBehaves(() => 'answer');

  assert.equal(sends(from), 0);
  for (const one of [changed, gone, empty, hidden, foreign, cut]) {
    assert.deepEqual(await rows(one), [], 'no hold and no claim is left');
  }
  // With the version the owner now sees, and with only a Cc, a draft is sent.
  assert.equal((await it.run(you, 'mail_send', { ...changed.send, version: newer.version })).result, 'sent');
  const copied = await drafted({ to: '' });
  assert.equal((await it.run(you, 'mail_send', copied.send)).result, 'sent');
  assert.equal(sends(from), 2);
});

test('a withdrawal is for an open claim only, deletes the draft for good, and closes on what Gmail shows: withdrawn, sent, or still not known', async (t) => {
  // No claim, a sent claim and a refused one: nothing is deleted.
  const none = await drafted();
  let from = it.gmail.calls.length;
  const nothing = await it.run(you, 'send_withdraw', none.where);
  assert.equal(nothing.result, 'no_send');
  assert.equal(nothing.description, 'No send of that draft is recorded, so there is nothing to withdraw.');
  assert.equal((await it.run(you, 'mail_send', none.send)).result, 'sent');
  assert.equal((await it.run(you, 'send_withdraw', none.where)).result, 'sent');
  const refused = await drafted();
  sendBehaves(t, refusal(400));
  assert.equal((await it.run(you, 'mail_send', refused.send)).result, 'not_sent');
  it.gmailBehaves(() => 'answer');
  assert.equal((await it.run(you, 'send_withdraw', refused.where)).result, 'not_sent');
  assert.equal(it.gmail.calls.slice(from).filter((request) => request.method === 'DELETE').length, 0);
  assert.equal(refused.box.drafts.size, 1);

  // A mail that turns up in Sent after a withdrawal stands over it.
  const late = await drafted();
  from = it.gmail.calls.length;
  sendBehaves(t, 'no_answer');
  assert.equal((await it.run(you, 'mail_send', late.send)).result, 'outcome_unknown');
  it.gmailBehaves(() => 'answer');
  assert.equal((await it.run(you, 'send_withdraw', late.where)).result, 'withdrawn');
  const [row] = await rows(late);
  assert.equal((await it.run(you, 'send_status', late.where)).result, 'withdrawn');
  late.box.add({ id: 'went-after-all', labels: ['SENT'], at: Date.now(), headers: [{ name: 'Message-ID', value: row!.message_id! }] });
  const found = await it.run(you, 'send_status', late.where);
  assert.deepEqual([found.result, found.message], ['sent', 'went-after-all']);
  assert.deepEqual(await states(late), ['sent']);
  assert.equal(sends(from), 1);

  // The delete is answered "not found": that proves only that the draft is gone.
  const gone = await drafted();
  sendBehaves(t, 'no_answer');
  assert.equal((await it.run(you, 'mail_send', gone.send)).result, 'outcome_unknown');
  it.gmailBehaves(() => 'answer');
  gone.box.drafts.delete(gone.draft);
  assert.equal((await it.run(you, 'send_withdraw', gone.where)).result, 'draft_gone');
  assert.deepEqual((await rows(gone)).map((one) => [one.state, one.deleted_at]), [['open', null]]);

  // Gmail confirms the delete and Sent cannot be searched: not known yet.
  // The confirmed delete is kept, so the next check can say withdrawn.
  const unsearched = await drafted();
  sendBehaves(t, 'no_answer');
  assert.equal((await it.run(you, 'mail_send', unsearched.send)).result, 'outcome_unknown');
  it.gmailBehaves((request) => (isSearch(request) ? { status: 503 } : 'answer'));
  assert.equal((await it.run(you, 'send_withdraw', unsearched.where)).result, 'outcome_unknown');
  assert.equal(unsearched.box.drafts.size, 0);
  assert.deepEqual((await rows(unsearched)).map((one) => [one.state, one.deleted_at !== null]), [['open', true]]);
  it.gmailBehaves(() => 'answer');
  assert.equal((await it.run(you, 'send_status', unsearched.where)).result, 'withdrawn');
  assert.deepEqual(await states(unsearched), ['withdrawn']);

  // The delete gets no answer: nothing is closed, and the failure is named.
  const unanswered = await drafted();
  sendBehaves(t, 'no_answer');
  assert.equal((await it.run(you, 'mail_send', unanswered.send)).result, 'outcome_unknown');
  it.gmailBehaves((request) => (request.method === 'DELETE' ? 'no_answer' : 'answer'));
  assert.equal((await it.run(you, 'send_withdraw', unanswered.where)).result, 'not_reachable');
  assert.deepEqual((await rows(unanswered)).map((one) => [one.state, one.deleted_at]), [['open', null]]);
});

test('a withdrawal deletes only while the claim is still open: a refusal that closes first is not deleted, and a withdrawal that starts first is not reported as merely not sent', async (t) => {
  // The reviewer's case. The withdrawal has read the claim as open and is held
  // in the mailbox renewal. The send's refusal then closes on a whole empty
  // Sent search. Let go, the withdrawal deletes nothing and the refused draft remains.
  const refused = await drafted({}, slow);
  let from = slow.gmail.calls.length;
  const heldSend = holdAtGmail(t, isSend, slow, refusal(400));
  const sending = slow.run(you, 'mail_send', refused.send);
  await reached(heldSend.arrived, sending, 'the send');
  let releaseRenewal = (): void => undefined;
  const renewalReleased = new Promise<void>((resolve) => { releaseRenewal = resolve; });
  let renewalArrived = (): void => undefined;
  const renewalHit = new Promise<void>((resolve) => { renewalArrived = resolve; });
  slow.tokenBehaves(async () => {
    renewalArrived();
    await renewalReleased;
    return 'answer' as const;
  });
  t.after(() => { releaseRenewal(); slow.tokenBehaves(() => 'answer'); });
  const withdrawing = slow.run(you, 'send_withdraw', refused.where);
  await reached(renewalHit, withdrawing, 'the withdrawal');
  heldSend.release();
  const closed = await sending;
  assert.deepEqual([closed.result, closed.reason], ['not_sent', 'refused']);
  const deletes = () => slow.gmail.calls.filter((request) => request.method === 'DELETE').length;
  const before = deletes();
  releaseRenewal();
  const answer = await withdrawing;
  assert.deepEqual([answer.result, answer.reason], ['not_sent', 'refused']);
  assert.equal(deletes(), before, 'no delete request is sent');
  assert.equal(refused.box.drafts.size, 1, 'the refused draft remains');
  assert.deepEqual(await states(refused), ['not_sent']);
  assert.equal(sends(from, slow), 1);

  // The withdrawal's mark lands first, while its delete is held. The refusal
  // then arrives and closes the claim as not sent. The draft is still there.
  // When the delete is let go, Gmail confirms it, and the row and the
  // withdrawal's answer say withdrawn. Exactly one delete is sent.
  const one = await drafted({}, slow);
  from = slow.gmail.calls.length;
  let releaseSend = (): void => undefined;
  let releaseDelete = (): void => undefined;
  const sendReleased = new Promise<void>((resolve) => { releaseSend = resolve; });
  const deleteReleased = new Promise<void>((resolve) => { releaseDelete = resolve; });
  let sendArrived = (): void => undefined;
  let deleteArrived = (): void => undefined;
  const sendHit = new Promise<void>((resolve) => { sendArrived = resolve; });
  const deleteHit = new Promise<void>((resolve) => { deleteArrived = resolve; });
  let sendHeld = false;
  let deleteHeld = false;
  slow.gmailBehaves(async (request): Promise<GmailBehaviour> => {
    if (!sendHeld && isSend(request)) {
      sendHeld = true;
      sendArrived();
      await sendReleased;
      return refusal(400);
    }
    if (!deleteHeld && request.method === 'DELETE') {
      deleteHeld = true;
      deleteArrived();
      await deleteReleased;
      return 'answer';
    }
    return 'answer';
  });
  t.after(() => { releaseSend(); releaseDelete(); slow.gmailBehaves(() => 'answer'); });
  const late = slow.run(you, 'mail_send', one.send);
  await reached(sendHit, late, 'the send');
  const withdrawal = slow.run(you, 'send_withdraw', one.where);
  await reached(deleteHit, withdrawal, 'the withdrawal');
  const deletesNow = () => slow.gmail.calls.slice(from).filter((request) => request.method === 'DELETE').length;
  assert.equal(deletesNow(), 1, 'the mark has landed and exactly one delete is held');
  assert.equal(one.box.drafts.size, 1, 'the delete is held, so the draft is still there');
  releaseSend();
  const refusalAnswer = await late;
  assert.deepEqual([refusalAnswer.result, refusalAnswer.reason], ['not_sent', 'refused']);
  assert.deepEqual(await states(one), ['not_sent']);
  assert.equal(one.box.drafts.size, 1);
  releaseDelete();
  const withdrawn = await withdrawal;
  assert.equal(withdrawn.result, 'withdrawn');
  assert.equal(one.box.drafts.size, 0, 'the withdrawal deleted the draft');
  assert.deepEqual(await states(one), ['withdrawn']);
  assert.equal(deletesNow(), 1, 'the held delete is the only one');
  assert.equal(sends(from, slow), 1);

  // The mark lands, and the delete is answered with a documented refusal
  // while the send's refusal closes on a whole empty search. The draft stays,
  // and the row stays not sent. Pressing Withdraw again answers from the row
  // and deletes nothing.
  const refusedDelete = await drafted({}, slow);
  from = slow.gmail.calls.length;
  let releaseRefusedSend = (): void => undefined;
  let releaseRefusedDelete = (): void => undefined;
  const refusedSendReleased = new Promise<void>((resolve) => { releaseRefusedSend = resolve; });
  const refusedDeleteReleased = new Promise<void>((resolve) => { releaseRefusedDelete = resolve; });
  let refusedSendArrived = (): void => undefined;
  let refusedDeleteArrived = (): void => undefined;
  const refusedSendHit = new Promise<void>((resolve) => { refusedSendArrived = resolve; });
  const refusedDeleteHit = new Promise<void>((resolve) => { refusedDeleteArrived = resolve; });
  let refusedSendHeld = false;
  let refusedDeleteHeld = false;
  slow.gmailBehaves(async (request): Promise<GmailBehaviour> => {
    if (!refusedSendHeld && isSend(request)) {
      refusedSendHeld = true;
      refusedSendArrived();
      await refusedSendReleased;
      return refusal(400);
    }
    if (!refusedDeleteHeld && request.method === 'DELETE') {
      refusedDeleteHeld = true;
      refusedDeleteArrived();
      await refusedDeleteReleased;
      return refusal(403, 'domainPolicy');
    }
    return 'answer';
  });
  t.after(() => { releaseRefusedSend(); releaseRefusedDelete(); slow.gmailBehaves(() => 'answer'); });
  const refusedSend = slow.run(you, 'mail_send', refusedDelete.send);
  await reached(refusedSendHit, refusedSend, 'the send');
  const refusedWithdrawal = slow.run(you, 'send_withdraw', refusedDelete.where);
  await reached(refusedDeleteHit, refusedWithdrawal, 'the withdrawal');
  releaseRefusedSend();
  const refusedClosed = await refusedSend;
  assert.deepEqual([refusedClosed.result, refusedClosed.reason], ['not_sent', 'refused']);
  releaseRefusedDelete();
  const refusedAnswer = await refusedWithdrawal;
  assert.equal(refusedAnswer.result, 'domain_policy');
  assert.equal(refusedDelete.box.drafts.size, 1, 'a refused delete leaves the draft');
  assert.deepEqual((await rows(refusedDelete)).map((row) => [row.state, row.deleted_at]), [['not_sent', null]]);
  const deletesAfterRefusal = slow.gmail.calls.slice(from).filter((request) => request.method === 'DELETE').length;
  assert.equal(deletesAfterRefusal, 1);
  assert.equal((await slow.run(you, 'send_withdraw', refusedDelete.where)).result, 'not_sent');
  assert.equal(slow.gmail.calls.slice(from).filter((request) => request.method === 'DELETE').length, 1, 'a claim already not sent is not deleted again');
  assert.equal((await slow.run(you, 'send_status', refusedDelete.where)).result, 'not_sent');
  assert.equal(sends(from, slow), 1);

  // The run stops after the mark and before the delete. The refusal still
  // closes as not sent, and the draft remains. Nothing retries the delete.
  const stopped = await drafted({}, slow);
  from = slow.gmail.calls.length;
  const heldStopped = holdAtGmail(t, isSend, slow, refusal(400));
  const stopping = slow.run(you, 'mail_send', stopped.send);
  await reached(heldStopped.arrived, stopping, 'the send');
  await assert.rejects(
    slow.runOn(stoppingAt((write) => write.sql.startsWith('UPDATE effects_send_claims SET withdrawing_at'), true, slow))(you, 'send_withdraw', stopped.where),
    /The program stopped here\./,
  );
  assert.equal(slow.gmail.calls.slice(from).filter((request) => request.method === 'DELETE').length, 0, 'the delete is never issued');
  heldStopped.release();
  const stoppedClosed = await stopping;
  assert.deepEqual([stoppedClosed.result, stoppedClosed.reason], ['not_sent', 'refused']);
  assert.equal(stopped.box.drafts.size, 1);
  assert.deepEqual(await states(stopped), ['not_sent']);
  assert.equal((await slow.run(you, 'send_status', stopped.where)).result, 'not_sent');
  assert.equal(slow.gmail.calls.slice(from).filter((request) => request.method === 'DELETE').length, 0);
  assert.equal(sends(from, slow), 1);
});

test('two withdrawals of one open claim send two deletes and one confirmation, and the row ends withdrawn', async (t) => {
  const one = await drafted({}, slow);
  const from = slow.gmail.calls.length;
  slow.gmailBehaves((request) => (isSend(request) ? 'no_answer' : 'answer'));
  assert.equal((await slow.run(you, 'mail_send', one.send)).result, 'outcome_unknown');
  const gates = [0, 1].map(() => {
    let arrive = (): void => undefined;
    let release = (): void => undefined;
    return {
      arrived: new Promise<void>((resolve) => { arrive = resolve; }),
      release: () => release(),
      arrive,
      released: new Promise<void>((resolve) => { release = resolve; }),
    };
  });
  let pending = 0;
  slow.gmailBehaves(async (request): Promise<GmailBehaviour> => {
    if (request.method !== 'DELETE' || pending >= gates.length) return 'answer';
    const gate = gates[pending]!;
    pending += 1;
    gate.arrive();
    await gate.released;
    return 'answer';
  });
  t.after(() => { for (const gate of gates) gate.release(); slow.gmailBehaves(() => 'answer'); });
  const first = slow.run(you, 'send_withdraw', one.where);
  const second = slow.run(you, 'send_withdraw', one.where);
  await reached(gates[0]!.arrived, first, 'a delete');
  await reached(gates[1]!.arrived, second, 'the other delete');
  assert.equal(one.box.drafts.size, 1, 'both deletes are held');
  gates[0]!.release();
  gates[1]!.release();
  const answers = await Promise.all([first, second]);
  assert.equal(slow.gmail.calls.slice(from).filter((request) => request.method === 'DELETE').length, 2);
  assert.equal(one.box.drafts.size, 0);
  assert.deepEqual(await states(one), ['withdrawn']);
  assert.equal((await rows(one))[0]!.deleted_at !== null, true);
  assert.ok(answers.some((answer) => answer.result === 'withdrawn'));
  assert.equal(sends(from, slow), 1);
});

test('a withdrawal whose own answer is lost after the row has closed is not issued again: the repeat answers from the row and deletes nothing', async () => {
  const one = await drafted();
  const from = it.gmail.calls.length;
  it.gmailBehaves((request) => (isSend(request) ? 'no_answer' : 'answer'));
  assert.equal((await it.run(you, 'mail_send', one.send)).result, 'outcome_unknown');
  it.gmailBehaves(() => 'answer');
  const request = { ...one.where, request_id: 'send-withdraw-lost-0001' };
  await assert.rejects(it.runOn(losingTheAnswer())(you, 'send_withdraw', request), /The program stopped here\./);
  assert.equal(one.box.drafts.size, 0);
  assert.deepEqual(await states(one), ['withdrawn']);
  const asked = it.gmail.calls.length;
  assert.equal((await it.run(you, 'send_withdraw', request)).result, 'withdrawn');
  assert.equal(it.gmail.calls.length, asked, 'the repeat deletes nothing');
  assert.equal(it.gmail.calls.slice(from).filter((call) => call.method === 'DELETE').length, 1);
  assert.equal(sends(from), 1);
});

test('a delete with a lost answer leaves no confirmation: an existing not-sent claim stays closed, and a gone draft cannot prove a refusal', async (t) => {
  const record = async (one: Drafted) => (await one.on.store.rows<{ state: string; deleted_at: string | null; withdrawing_at: string | null }>(
    'SELECT state, deleted_at, withdrawing_at FROM effects_send_claims WHERE account = ? AND draft = ?', one.account, one.draft,
  ))[0]!;
  const deletes = (on: MailSetup, since: number) => on.gmail.calls.slice(since).filter((request) => request.method === 'DELETE').length;
  t.after(() => { it.gmailBehaves(() => 'answer'); slow.gmailBehaves(() => 'answer'); });

  // The delete is applied while the claim is open, and its answer is lost.
  // The send gets a refusal but can no longer show Gmail holds the draft.
  // Withdraw has only its mark, so the claim stays open from both paths.
  const refused = await drafted({}, slow);
  let from = slow.gmail.calls.length;
  let releaseSend = (): void => undefined;
  const sendReleased = new Promise<void>((resolve) => { releaseSend = resolve; });
  let sendArrived = (): void => undefined;
  const sendHit = new Promise<void>((resolve) => { sendArrived = resolve; });
  let sendHeld = false;
  slow.gmailBehaves(async (request): Promise<GmailBehaviour> => {
    if (!sendHeld && isSend(request)) {
      sendHeld = true;
      sendArrived();
      await sendReleased;
      return refusal(400);
    }
    if (request.method === 'DELETE') return 'late';
    return 'answer';
  });
  const sending = slow.run(you, 'mail_send', refused.send);
  await reached(sendHit, sending, 'the send');
  const withdrawing = slow.run(you, 'send_withdraw', refused.where);
  await until(() => !refused.box.drafts.has(refused.draft), 'the delete was applied');
  releaseSend();
  const sendAnswer = await sending;
  assert.equal(sendAnswer.result, 'outcome_unknown');
  const refusedRow = await record(refused);
  assert.deepEqual([refusedRow.state, refusedRow.deleted_at], ['open', null]);
  assert.notEqual(refusedRow.withdrawing_at, null);
  const lostRefusal = await withdrawing;
  assert.equal(lostRefusal.result, 'not_reachable');
  assert.equal((await slow.run(you, 'send_status', refused.where)).result, 'draft_gone');
  assert.equal((await record(refused)).state, 'open');
  assert.equal(sends(from, slow), 1);
  assert.equal(deletes(slow, from), 1);

  // The other order. The mark has authorised the delete, and the delete is
  // held before the pretend Gmail applies it. The send's refusal closes
  // first: the draft is still there and the row is not sent. Then the held
  // delete is applied and its answer is withheld.
  const heldFirst = await drafted({}, slow);
  from = slow.gmail.calls.length;
  let releaseHeldSend = (): void => undefined;
  const heldSendReleased = new Promise<void>((resolve) => { releaseHeldSend = resolve; });
  let heldSendArrived = (): void => undefined;
  const heldSendHit = new Promise<void>((resolve) => { heldSendArrived = resolve; });
  let releaseHeldDelete = (): void => undefined;
  const heldDeleteReleased = new Promise<void>((resolve) => { releaseHeldDelete = resolve; });
  let heldDeleteArrived = (): void => undefined;
  const heldDeleteHit = new Promise<void>((resolve) => { heldDeleteArrived = resolve; });
  let heldSendSeen = false;
  let heldDeleteSeen = false;
  slow.gmailBehaves(async (request): Promise<GmailBehaviour> => {
    if (!heldSendSeen && isSend(request)) {
      heldSendSeen = true;
      heldSendArrived();
      await heldSendReleased;
      return refusal(400);
    }
    if (!heldDeleteSeen && request.method === 'DELETE') {
      heldDeleteSeen = true;
      heldDeleteArrived();
      await heldDeleteReleased;
      return 'late';
    }
    return 'answer';
  });
  const heldSending = slow.run(you, 'mail_send', heldFirst.send);
  await reached(heldSendHit, heldSending, 'the send');
  const heldWithdrawing = slow.run(you, 'send_withdraw', heldFirst.where);
  await reached(heldDeleteHit, heldWithdrawing, 'the delete');
  assert.equal(heldFirst.box.drafts.has(heldFirst.draft), true, 'the delete is held before it is applied');
  releaseHeldSend();
  const heldClosed = await heldSending;
  assert.deepEqual([heldClosed.result, heldClosed.reason], ['not_sent', 'refused']);
  assert.equal(heldFirst.box.drafts.has(heldFirst.draft), true);
  assert.equal((await record(heldFirst)).state, 'not_sent');
  releaseHeldDelete();
  const heldLost = await heldWithdrawing;
  assert.equal(heldLost.result, 'not_reachable');
  assert.equal(heldFirst.box.drafts.has(heldFirst.draft), false, 'the pretend Gmail applied the delete');
  const heldRow = await record(heldFirst);
  assert.deepEqual([heldRow.state, heldRow.deleted_at], ['not_sent', null]);
  assert.notEqual(heldRow.withdrawing_at, null);
  assert.equal((await slow.run(you, 'send_status', heldFirst.where)).result, 'not_sent');
  assert.equal(sends(from, slow), 1);
  assert.equal(deletes(slow, from), 1);

  // The claim is still open. The same lost answer does not make it withdrawn.
  const open = await drafted();
  from = it.gmail.calls.length;
  it.gmailBehaves((request) => (isSend(request) ? 'no_answer' : 'answer'));
  assert.equal((await it.run(you, 'mail_send', open.send)).result, 'outcome_unknown');
  assert.equal(open.box.drafts.has(open.draft), true);
  it.gmailBehaves((request) => (request.method === 'DELETE' ? 'late' : 'answer'));
  const lostOpen = await it.run(you, 'send_withdraw', open.where);
  assert.equal(lostOpen.result, 'not_reachable');
  assert.equal(open.box.drafts.has(open.draft), false, 'the pretend Gmail applied the delete');
  const openRow = await record(open);
  assert.deepEqual([openRow.state, openRow.deleted_at], ['open', null]);
  assert.notEqual(openRow.withdrawing_at, null);
  assert.equal((await it.run(you, 'send_status', open.where)).result, 'draft_gone');
  assert.deepEqual([(await record(open)).state, (await record(open)).deleted_at], ['open', null]);
  assert.equal(sends(from), 1);
  assert.equal(deletes(it, from), 1);
});

test('a later check closes as withdrawn a claim the refusal closed after the delete was confirmed', async (t) => {
  const one = await drafted({}, slow);
  const from = slow.gmail.calls.length;
  let arrive = () => {};
  let release = () => {};
  const arrived = new Promise<void>((resolve) => { arrive = resolve; });
  const released = new Promise<void>((resolve) => { release = resolve; });
  t.after(release);
  const store = { ...slow.store, async landOne<Row>(write: Write): Promise<Row[]> {
    if (write.sql.startsWith('UPDATE effects_send_claims SET state = ?') && write.values[0] === 'not_sent') {
      arrive();
      await released;
    }
    return slow.store.landOne<Row>(write);
  } };
  sendBehaves(t, refusal(400), slow);
  const sending = slow.runOn(store)(you, 'mail_send', one.send);
  // The refusal has already seen the draft in Gmail. Hold only the landing
  // of that outcome, so the withdrawal can record its delete first.
  await reached(arrived, sending, 'the not-sent landing');
  slow.gmailBehaves((request) => (isSearch(request) ? { status: 503 } : 'answer'));
  const withdrawal = await slow.run(you, 'send_withdraw', one.where);
  assert.equal(withdrawal.result, 'outcome_unknown');
  assert.equal(one.box.drafts.size, 0);
  assert.deepEqual((await rows(one)).map((row) => [row.state, row.deleted_at !== null]), [['open', true]]);
  slow.gmailBehaves(() => 'answer');
  release();
  const closed = await sending;
  assert.deepEqual([closed.result, closed.reason], ['not_sent', 'refused']);
  assert.deepEqual((await rows(one)).map((row) => [row.state, row.deleted_at !== null]), [['not_sent', true]]);
  assert.equal((await slow.run(you, 'send_status', one.where)).result, 'withdrawn');
  assert.deepEqual(await states(one), ['withdrawn']);
  assert.equal(sends(from, slow), 1);
});

test("Gmail's own word that it took the mail stands over anything written meanwhile", async (t) => {
  const one = await drafted({}, slow);
  const from = slow.gmail.calls.length;
  sendBehaves(t, async (): Promise<GmailBehaviour> => {
    await slow.database.prepare("UPDATE effects_send_claims SET state = 'withdrawn', closed_at = ? WHERE account = ? AND draft = ?").bind(new Date().toISOString(), one.account, one.draft).run();
    return 'answer';
  }, slow);
  const answer = await slow.run(you, 'mail_send', one.send);
  assert.equal(answer.result, 'sent');
  assert.deepEqual((await rows(one)).map((row) => [row.state, row.reason, row.sent_message]), [['sent', null, one.box.sent[0]!.message]]);
  // And nothing stands over sent: a withdrawal of it answers sent and deletes nothing.
  assert.equal((await slow.run(you, 'send_withdraw', one.where)).result, 'sent');
  assert.equal(sends(from, slow), 1);

  // A withdrawal that read the claim as open, while Gmail's 200 lands and the
  // mail cannot be found in Sent by its Message-ID, does not write over sent.
  // On `slow`, so the write made meanwhile fits inside the wait for the delete.
  const two = await drafted({}, slow);
  t.after(() => slow.gmailBehaves(() => 'answer'));
  slow.gmailBehaves((request) => (isSend(request) ? 'no_answer' : 'answer'));
  assert.equal((await slow.run(you, 'mail_send', two.send)).result, 'outcome_unknown');
  slow.gmailBehaves(async (request): Promise<GmailBehaviour> => {
    if (request.method === 'DELETE') {
      await slow.database.prepare("UPDATE effects_send_claims SET state = 'sent', closed_at = ?, sent_message = 'm-landed-meanwhile' WHERE account = ? AND draft = ?").bind(new Date().toISOString(), two.account, two.draft).run();
    }
    return 'answer';
  });
  const withdrawn = await slow.run(you, 'send_withdraw', two.where);
  assert.deepEqual([withdrawn.result, withdrawn.message], ['sent', 'm-landed-meanwhile']);
  assert.deepEqual((await rows(two)).map((row) => [row.state, row.sent_message]), [['sent', 'm-landed-meanwhile']]);
});

test('an agent, a caller with no sign-in and a mailbox signed in only to read cannot send; status with no claim asks nothing', async () => {
  const one = await drafted();
  const readOnly = await it.connect(newSub(), undefined, `openid email ${GMAIL_READ}`);
  const from = it.sent();
  for (const [operation, fields] of [['mail_send', one.send], ['send_status', one.where], ['send_status', { account: one.account }], ['send_withdraw', one.where]] as const) {
    assert.equal((await it.run(nobody, operation, fields)).result, 'not_signed_in');
  }
  assert.equal((await it.run(sorter, 'mail_send', one.send)).result, 'not_allowed');
  assert.equal((await it.run(sorter, 'send_withdraw', one.where)).result, 'not_allowed');
  assert.equal((await it.run(sorter, 'send_status', one.where)).result, 'no_send');
  assert.deepEqual((await it.run(sorter, 'send_status', { account: one.account })).claims, []);
  assert.equal((await it.run(you, 'mail_send', { account: readOnly, draft: 'r-9', version: 'v-9' })).result, 'needs_wider_permission');
  assert.equal((await it.run(you, 'mail_send', { account: 'ffffffffffffffff', draft: 'r-9', version: 'v-9' })).result, 'unknown_account');
  for (const [fields, field] of [[{ account: 'not-an-account' }, 'account'], [{ draft: 'r 9' }, 'draft'], [{ version: '../v' }, 'version']] as const) {
    const refused = await it.run(you, 'mail_send', { ...one.send, ...fields });
    assert.equal(refused.result, 'invalid_input');
    assert.ok(refused.description.includes(`\`${field}\``));
  }
  assert.equal((await it.run(you, 'send_status', { account: one.account, draft: 'r-none' })).result, 'no_send');
  assert.equal((await it.run(you, 'send_withdraw', { account: one.account, draft: 'r-none' })).result, 'no_send');
  assert.deepEqual((await it.run(you, 'send_status', { account: one.account })).claims, []);
  assert.equal((await it.run(you, 'send_status', { account: one.account, request_id: 'send-status-0001' })).result, 'invalid_input');
  assert.equal(it.sent(), from);
  assert.deepEqual(await rows(one), []);
});

test('the table has nowhere to put a word of a mail, and every send path leaves rows, kept answers and activity lines of IDs and result names only', async (t) => {
  // The table refuses anything that is not an ID, a state, a fixed kind or reason, or a time.
  const now = new Date().toISOString();
  const columns = ['account', 'draft', 'state', 'kind', 'holder', 'held_at', 'request_id', 'version', 'message_id', 'reason', 'claimed_at', 'deleted_at', 'closed_at', 'sent_message', 'sent_thread', 'withdrawing_at'];
  const insert = (row: Record<string, unknown>) => it.database.prepare(`INSERT INTO effects_send_claims (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`).bind(...columns.map((column) => row[column] ?? null)).run();
  const own = '<0f8fad5b-d9cb-469f-a165-70867728950e@diligent.invalid>';
  const hold = { account: '0123456789abcdef', draft: 'r-hold', state: 'held', kind: 'send', holder: '0123456789abcdef0123456789abcdef', held_at: now, withdrawing_at: null };
  const claim = { account: '0123456789abcdef', draft: 'r-claim', state: 'sent', request_id: 'request-0001', version: 'v-1', message_id: own, claimed_at: now, closed_at: now, sent_message: 'm-1', sent_thread: 't-1', withdrawing_at: null };
  const words = 'Dear SENDROWMARK, about the porch';
  for (const [good, name] of [[hold, 'a hold'], [claim, 'a claim']] as const) {
    for (const column of Object.keys(good)) {
      await assert.rejects(insert({ ...good, [column]: words }), /CHECK constraint failed|SQLITE_CONSTRAINT/, `${name}: ${column}`);
    }
  }
  await assert.rejects(insert({ ...claim, message_id: '<someone-else@example.test>' }), /CHECK constraint failed|SQLITE_CONSTRAINT/);
  await assert.rejects(insert({ ...claim, state: 'not_sent', reason: 'because of the porch' }), /CHECK constraint failed|SQLITE_CONSTRAINT/);
  // A hold carries nothing of a claim, and a claim is never without its Message-ID.
  await assert.rejects(insert({ ...hold, request_id: 'request-0001' }), /CHECK constraint failed|SQLITE_CONSTRAINT/);
  await assert.rejects(insert({ ...claim, message_id: null }), /CHECK constraint failed|SQLITE_CONSTRAINT/);
  await insert(hold);
  await insert(claim);
  await it.database.prepare("DELETE FROM effects_send_claims WHERE account = '0123456789abcdef'").run();

  // Each kind of path once, with marked words in the draft and in what Gmail answers.
  for (const behaviour of ['answer', 'late', 'no_answer', refusal(400), { status: 503, body: { error: { code: 503, message: 'SENDPROVIDERMARK' } } }, { status: 200, body: { message: 'SENDPROVIDERMARK' } }] as GmailBehaviour[]) {
    const one = await drafted();
    sendBehaves(t, behaviour);
    for (const operation of ['mail_send', 'mail_send', 'send_status', 'draft_save', 'draft_discard', 'send_withdraw', 'send_status'] as const) {
      const answer = await it.run(you, operation, operation === 'draft_save' ? { ...mail, ...one.send } : operation === 'mail_send' ? one.send : one.where);
      assert.doesNotMatch(JSON.stringify(answer), MARKS, `${operation} after ${JSON.stringify(behaviour).slice(0, 60)}`);
    }
  }
  it.gmailBehaves(() => 'answer');
  const stopped = await drafted();
  const failure = await it.runOn(stoppingAt(isSentOutcome, false))(you, 'mail_send', stopped.send).catch((error: Error) => error);
  assert.ok(failure instanceof Error);
  assert.doesNotMatch(`${failure.message}\n${failure.stack}`, MARKS);
  // The whole database: the rows, the kept answers and the activity record.
  const all = await wholeDatabase(it.database);
  assert.doesNotMatch(all, MARKS);
  assert.match(all, /effects_send_claims\n\{/);
  const kept = await it.store.rows<{ answer: string }>("SELECT answer FROM operations_requests WHERE answer LIKE '%\"draft\"%'");
  const names = new Set(kept.flatMap(({ answer }) => Object.keys(JSON.parse(answer) as Record<string, unknown>)));
  assert.deepEqual([...names].sort(), ['description', 'draft', 'joined', 'message', 'reason', 'result', 'thread', 'version']);
  const lines = await it.store.rows<{ on_what: string | null; result: string }>("SELECT on_what, result FROM activity WHERE operation IN ('mail_send', 'send_withdraw', 'draft_save', 'draft_discard')");
  assert.ok(lines.filter((line) => /^(sent|not_sent|withdrawn|outcome_unknown|draft_gone|send_open|send_closed)$/.test(line.result)).length > 12);
  for (const line of lines) {
    assert.match(line.result, /^[a-z_]{1,40}$/);
    assert.match(line.on_what ?? 'account:0123456789abcdef', /^account:[0-9a-f]{16}$/);
  }
  // A status read leaves no line and keeps no answer.
  assert.deepEqual(await it.store.rows("SELECT 1 FROM activity WHERE operation = 'send_status'"), []);
});

test('nothing on the server sends by itself: the schedule, a start-up, a mail check, a status read, a withdrawal and the draft operations leave an unsent draft alone', async (t) => {
  const open = await drafted();
  const waiting = await drafted();
  const from = it.gmail.calls.length;
  sendBehaves(t, 'no_answer');
  assert.equal((await it.run(you, 'mail_send', open.send)).result, 'outcome_unknown');
  it.gmailBehaves(() => 'answer');
  assert.equal(sends(from), 1);
  await pass(it, YEAR_MS);

  // The schedule's whole work, on its interval and off it, as the host's
  // scheduled handler runs it, and the opening of the database a start-up makes.
  for (const minute of [0, 5, 15, 30]) {
    const store = await openStore(it.database as unknown as D1Database, PART_TABLES);
    await scheduledMailCheck(store, it.connectionsOn(store), new Date(Date.UTC(2026, 11, 1, 9, minute)));
  }
  assert.ok(['checked', 'unknown_account'].includes((await it.run(you, 'mail_check', {})).result));
  // Everything else a caller can do about these drafts, short of the tap.
  for (const one of [open, waiting]) {
    await it.run(you, 'send_status', { account: one.account });
    await it.run(you, 'send_status', one.where);
    await it.run(you, 'draft_get', one.where);
    await it.run(you, 'mail_list', { account: one.account, place: 'drafts' });
  }
  await it.run(you, 'send_withdraw', waiting.where);
  await it.run(you, 'draft_save', { ...mail, ...waiting.send, text: 'Still a draft' });
  await it.run(you, 'send_withdraw', open.where);
  assert.equal(sends(from), 1, 'no other send request reached Gmail');
  assert.deepEqual([open.box.sent.length, waiting.box.sent.length], [0, 0]);
  assert.equal(waiting.box.drafts.size, 1);
  assert.deepEqual(await rows(waiting), []);

  // Observe the real handler's mail check with its own empty local database.
  const install = await startInstall();
  t.after(() => install.close());
  const workerUrl = new URL('../../host/src/worker.ts?observe-scheduled-mail', import.meta.url);
  const tallyUrl = new URL('../../host/src/trial-tallies.ts', import.meta.url);
  const probeUrl = 'data:text/javascript,' + encodeURIComponent(`
    import { trialTallies as makeTallies } from ${JSON.stringify(tallyUrl.href)};
    export const tallies = [];
    export const mailChecks = [];
    export function trialTallies(trigger) {
      const tally = makeTallies(trigger);
      tallies.push({ trigger, schedule: tally.schedule });
      return tally;
    }
    export async function scheduledMailCheck(_store, _connections, at, schedule) {
      mailChecks.push({ time: at.getTime(), schedule });
      return [];
    }
  `);
  const { tallies: handlerTallies, mailChecks } = await import(probeUrl) as {
    tallies: { trigger: string; schedule: unknown }[];
    mailChecks: { time: number; schedule: unknown }[];
  };
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      const observed = context.parentURL === workerUrl.href &&
        (specifier === '../../sources/src/mail-check.ts' || specifier === './trial-tallies.ts');
      return next(observed ? probeUrl : specifier, context);
    },
  });
  const { program } = await import(workerUrl.href).finally(() => hooks.deregister()) as typeof import('../../host/src/worker.ts');
  const handler = program(() => { throw new Error('A scheduled wake has no reader'); });
  const scheduledTime = Date.parse('2026-12-01T10:05:00.037Z');
  const DB = await install.database() as unknown as D1Database;
  await handler.scheduled!({ scheduledTime, cron: '*/5 * * * *', noRetry() {} }, { DB, SETUP_CODE: '', SIGN_IN_KEY: '' }, {} as ExecutionContext);
  // Check the snapshot after the handler returns so its catch cannot hide a failure.
  assert.equal(mailChecks.length, 1, 'one scheduled mail check');
  assert.equal(mailChecks[0]!.time, scheduledTime, 'mail received the original scheduled time in milliseconds');
  assert.deepEqual(handlerTallies.map(({ trigger }) => trigger), ['schedule']);
  assert.strictEqual(mailChecks[0]!.schedule, handlerTallies[0]!.schedule, 'mail received the original schedule tally callback');

  // In the code: the schedule runs the mail check and nothing of effects, the
  // settings file names no queue, and effects holds no timer and no loop
  // around its one request.
  const code = async (file: string) => (await readFile(path.join(REPOSITORY, file), 'utf8')).split(/\r?\n/).filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line)).join('\n');
  const worker = await code('modules/host/src/worker.ts');
  const scheduled = worker.slice(worker.indexOf('async scheduled('), worker.indexOf('export default'));
  assert.match(scheduled, /^[ \t]*const at = new Date\(controller\.scheduledTime\);$/m);
  // Text retention rounds its own copy to midnight. Mail uses the scheduled time.
  assert.match(scheduled, /^[ \t]*const textCutoff = new Date\(at\);\n[ \t]*textCutoff\.setUTCHours\(0, 0, 0, 0\);$/m);
  assert.match(scheduled, /^[ \t]*await pruneInboundTexts\(store, textCutoff\);$/m);
  assert.doesNotMatch(scheduled, /\bat\s*\.\s*set[A-Z]\w*\s*\(/);
  assert.match(scheduled, /^[ \t]*await scheduledMailCheck\(store, connections, at, tally\.schedule\);$/m);
  assert.doesNotMatch(scheduled, /door|partsWork|effects|mail_send|sendWork/);
  assert.doesNotMatch(worker, /\bqueue\s*\(|alarm\s*\(/);
  // The one piece of work the entry lets run on after its answer is the
  // carrying of an agent's streamed answer to its end, and then the one
  // numbers-only log line. It calls no operation, and an agent cannot send.
  assert.equal(worker.split('waitUntil').length - 1, 1);
  assert.ok(worker.includes('ctx.waitUntil(response.body.pipeTo(writable).then(finish, finish));'));
  assert.match(worker, /const finish = \(\) => \{\n\s*if \(log\) console\.log\(tally\.line\(\)\);\n\s*\};/);
  // What counts the requests to Google reads the operations' names and asks
  // for nothing: no door, no work, no request of its own.
  const tallies = await code('modules/host/src/trial-tallies.ts');
  assert.doesNotMatch(tallies, /door|partsWork|sendWork|\.ask\(|fetch\(|\.run\(|await /);
  assert.doesNotMatch(await readFile(path.join(REPOSITORY, 'wrangler.jsonc'), 'utf8'), /"queues"|"durable_objects"|"workflows"/);
  const send = await code('modules/effects/src/send.ts');
  assert.doesNotMatch(send, /setTimeout|setInterval|waitUntil|\bretry|\bfor\s*\(|\bwhile\s*\(|\.forEach\(/i);
  assert.equal(send.split('.ask({ call:').length - 1, 11, 'the Sent search, five draft reads, one guarded original read, two send transports, one trial header read and one withdrawal delete');
  // No clock decides anything about a claim: the send's own file compares no time.
  assert.doesNotMatch(send, /Date\.now\(\)|getTime\(\)|Date\.parse|HOLD_LAPSE_MS|_at\s*[<>]/);
  // Once the claim is written, mail_send can never return any result it names
  // as not_kept (nor call gmailFailure or openMailbox).
  const sendNotKept = sendOperations.find((op) => op.name === 'mail_send')!.not_kept!;
  const afterClaim = send.slice(send.indexOf('const mine: Row ='), send.indexOf('async send_status('));
  const claimHelpers = [
    send.slice(send.indexOf('function fromRow('), send.indexOf('function gmailFailure(')),
    send.slice(send.indexOf('async function asItStands('), send.indexOf('async function check(')),
  ].join('\n');
  assert.ok(afterClaim.length > 0 && claimHelpers.length > 0);
  for (const name of sendNotKept) {
    assert.doesNotMatch(afterClaim, new RegExp(`['"\`]${name}['"\`]`), `mail_send must not return ${name} after the claim`);
    assert.doesNotMatch(claimHelpers, new RegExp(`['"\`]${name}['"\`]`), `post-claim helpers must not return ${name}`);
  }
  assert.doesNotMatch(afterClaim, /gmailFailure|openMailbox|refuse\(/);
  for (const part of ['sources', 'sorting', 'brief', 'links', 'people', 'access', 'store', 'connections', 'operations', 'host', 'mcp', 'cli']) {
    for (const name of await readdir(path.join(REPOSITORY, 'modules', part, 'src'))) {
      const source = await code(`modules/${part}/src/${name}`);
      assert.equal(/sendWork|effects\/src\/send/.test(source), (part === 'host' && name === 'parts.ts') || (part === 'operations' && name === 'list.ts'), `${part}/src/${name}`);
    }
  }
});

test("the trial tallies count a send, a refused send with its search, a check and a withdrawal under the client's own call names, and hold no word, address or ID of the mail", async (t) => {
  // One invocation's line, as the host makes it, for one call watched at the Gmail client.
  const watched = async (operation: string, input: Record<string, unknown>) => {
    const tally = trialTallies('request');
    tally.operation(operation);
    const answer = await it.runOn(it.store, tally.google)(you, operation, input);
    return { answer, line: tally.line() };
  };
  const lines: unknown[] = [];
  const rowsOf = async (operation: string, input: Record<string, unknown>, result: string) => {
    const { answer, line } = await watched(operation, input);
    assert.equal(answer.result, result, operation);
    assert.deepEqual([line.event, line.trigger, line.kind, line.overflow], ['trial_tallies', 'request', operation, 0]);
    lines.push(line);
    return line.gmail;
  };
  const get = (outcome: string, status: number) => ['draft_get', 'direct', outcome, status, 1];
  const send = (outcome: string, status: number) => ['draft_send', 'direct', outcome, status, 1];
  const search = ['sent_find', 'direct', 'ok', 200, 1];

  // A send that Gmail takes.
  const sent = await drafted();
  const from = it.gmail.calls.length;
  assert.deepEqual(await rowsOf('mail_send', sent.send, 'sent'), [get('ok', 200), send('ok', 200)]);
  assert.equal(sends(from), 1, 'watching adds no request');
  assert.deepEqual(calls(from), [`GET drafts/${sent.draft} metadata`, 'POST drafts/send']);
  // Each documented refusal, with its one search of Sent.
  for (const [behaviour, outcome, status] of [
    [refusal(400), 'other_4xx', 400], [refusal(401, 'authError'), 'auth', 401], [refusal(403, 'domainPolicy'), 'policy', 403],
    [refusal(429, 'rateLimitExceeded'), 'quota_other', 429], [refusal(403, 'userRateLimitExceeded'), 'quota_user', 403],
  ] as const) {
    const one = await drafted();
    sendBehaves(t, behaviour);
    assert.deepEqual(await rowsOf('mail_send', one.send, 'not_sent'), [['draft_get', 'direct', 'ok', 200, 2], send(outcome, status), search], outcome);
  }
  // A send whose outcome is not known: a failure on Gmail's side, a redirect, no answer.
  const open = await drafted();
  for (const [behaviour, row] of [[{ status: 503 }, send('5xx', 503)], [{ status: 302, headers: { Location: 'https://redirect.example/send' } }, send('no_answer', 302)], ['no_answer', send('no_answer', 0)]] as const) {
    const one = behaviour === 'no_answer' ? open : await drafted();
    sendBehaves(t, behaviour);
    assert.deepEqual(await rowsOf('mail_send', one.send, 'outcome_unknown'), [get('ok', 200), row]);
  }
  it.gmailBehaves(() => 'answer');
  // A check of an open claim whose draft is still there, and a tap that finds the claim: nothing asked.
  assert.deepEqual(await rowsOf('send_status', open.where, 'outcome_unknown'), [['draft_get', 'direct', 'ok', 200, 1]]);
  assert.deepEqual(await rowsOf('mail_send', open.send, 'outcome_unknown'), []);
  // A withdrawal: the delete, then the search of Sent.
  assert.deepEqual(await rowsOf('send_withdraw', open.where, 'withdrawn'), [['draft_delete', 'direct', 'ok', 204, 1], search]);
  // A check of a draft that is gone: the read answers 404, then the search.
  const gone = await drafted();
  sendBehaves(t, 'no_answer');
  assert.equal((await it.run(you, 'mail_send', gone.send)).result, 'outcome_unknown');
  it.gmailBehaves(() => 'answer');
  gone.box.drafts.delete(gone.draft);
  assert.deepEqual(await rowsOf('send_status', gone.where, 'draft_gone'), [['draft_get', 'direct', 'gone', 404, 1], search]);

  // Every line holds fixed names and numbers only: no word of the mail, no
  // address, no mailbox, draft, version or message ID, and no Message-ID.
  const logged = JSON.stringify(lines);
  assert.doesNotMatch(logged, MARKS);
  const [claim] = await rows(sent);
  for (const secret of [sent.account, sent.draft, sent.version, claim!.message_id!, claim!.sent_message!, open.draft, open.version, 'mail.gmail.com', 'redirect.example', 'SENDPROVIDERMARK']) {
    assert.equal(logged.includes(secret), false, `a line holds ${secret}`);
  }
  assert.match(logged, /^[\[\]{}",:a-z_0-9]+$/, 'a line holds only names and numbers');
});

test('an observer that fails changes nothing of a send: it runs after the reply is read, adds no request, and the outcome is written and answered all the same', async (t) => {
  const failing = () => { throw new Error('The observer failed.'); };
  // Gmail takes the mail: the answer is sent, and the row says so.
  const one = await drafted();
  let from = it.gmail.calls.length;
  const seen: boolean[] = [];
  const watching = (call: string): void => {
    // The send is counted only once Gmail has acted on it and its reply was read.
    if (call === 'draft_send') seen.push(one.box.sent.length === 1);
    failing();
  };
  const answer = await it.runOn(it.store, watching)(you, 'mail_send', one.send);
  assert.equal(answer.result, 'sent');
  assert.deepEqual(seen, [true]);
  assert.deepEqual((await rows(one)).map((row) => [row.state, row.sent_message]), [['sent', one.box.sent[0]!.message]]);
  assert.deepEqual(calls(from), [`GET drafts/${one.draft} metadata`, 'POST drafts/send']);
  assert.equal(sends(from), 1);

  // Gmail refuses: the search is made, the claim closes as not sent.
  const refused = await drafted();
  from = it.gmail.calls.length;
  sendBehaves(t, refusal(400));
  const second = await it.runOn(it.store, failing)(you, 'mail_send', refused.send);
  assert.deepEqual([second.result, second.reason], ['not_sent', 'refused']);
  assert.deepEqual(await states(refused), ['not_sent']);
  assert.equal(calls(from).length, 4);
  // Gmail gives no answer: not known, and the claim stays open.
  const unknown = await drafted();
  from = it.gmail.calls.length;
  sendBehaves(t, 'no_answer');
  assert.equal((await it.runOn(it.store, failing)(you, 'mail_send', unknown.send)).result, 'outcome_unknown');
  assert.deepEqual(await states(unknown), ['open']);
  it.gmailBehaves(() => 'answer');
  // A check and a withdrawal are as unmoved.
  assert.equal((await it.runOn(it.store, failing)(you, 'send_status', unknown.where)).result, 'outcome_unknown');
  assert.equal((await it.runOn(it.store, failing)(you, 'send_withdraw', unknown.where)).result, 'withdrawn');
  assert.deepEqual(await states(unknown), ['withdrawn']);
  assert.equal(sends(from), 1);
});

test('the withdrawal column is added to a table that already has rows, and those rows stay', async (t) => {
  const older = await mailSetUp({ waitMs: 400, fields: 'honoured', tables: PART_TABLES.filter((tables) => tables.part !== 'effects') });
  t.after(() => older.close());
  const now = new Date().toISOString();
  const own = '<0f8fad5b-d9cb-469f-a165-70867728950e@diligent.invalid>';
  await openStore(older.database as unknown as D1Database, [{ part: 'effects', steps: [effectsTables.steps[0]!] }]);
  await older.database.prepare('INSERT INTO effects_send_claims (account, draft, state, request_id, version, message_id, claimed_at) VALUES (?, ?, ?, ?, ?, ?, ?)').bind('0123456789abcdef', 'r-kept', 'open', 'request-0001', 'v-kept', own, now).run();
  await openStore(older.database as unknown as D1Database, [{ ...effectsTables, steps: effectsTables.steps.slice(0, 2) }]);
  const kept = (await older.database.prepare('SELECT draft, state, withdrawing_at FROM effects_send_claims').all<{ draft: string; state: string; withdrawing_at: string | null }>()).results;
  assert.deepEqual(kept, [{ draft: 'r-kept', state: 'open', withdrawing_at: null }]);
  const steps = (await older.database.prepare("SELECT step FROM store_upgrades WHERE part = 'effects' ORDER BY step").all<{ step: number }>()).results;
  assert.deepEqual(steps, [{ step: 1 }, { step: 2 }]);
});

test('the Gmail ID upgrade preserves rows from before and after cancellation, rolls back a failed swap, and works on an empty store', async (t) => {
  const account = '0123456789abcdef';
  const now = '2026-12-02T08:00:00.000Z';
  const legacyId = '<0f8fad5b-d9cb-469f-a165-70867728950e@diligent.invalid>';
  const gmailId = '<CA+test_2.3-4=@mail.gmail.com>';
  for (const previousStep of [2, 6, 0]) {
    const preAmendment = { part: 'effects', steps: effectsTables.steps.slice(0, previousStep) };
    const older = await mailSetUp({ tables: [...PART_TABLES.filter(({ part }) => part !== 'effects'), preAmendment] });
    t.after(() => older.close());
    const db = older.database as unknown as D1Database;
    const store = older.store;
    const insertClaim = (draft: string, state: string, id: string) => db.prepare(
      'INSERT INTO effects_send_claims (account, draft, state, request_id, version, message_id, claimed_at, closed_at, reason, withdrawing_at, deleted_at, sent_message, sent_thread) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).bind(account, draft, state, 'request-0001', 'v-1', id, now,
      state === 'open' ? null : now, state === 'not_sent' ? 'refused' : null, state === 'withdrawn' ? now : null,
      state === 'withdrawn' ? now : null, state === 'sent' ? 'sent-1' : null, state === 'sent' ? 'thread-1' : null).run();
    const read = () => store.rows<Record<string, unknown>>('SELECT * FROM effects_send_claims ORDER BY draft');
    const steps = () => store.rows("SELECT step FROM store_upgrades WHERE part = 'effects' ORDER BY step");

    if (previousStep > 0) {
      await assert.rejects(insertClaim('r-new', 'open', gmailId), /SQLITE_CONSTRAINT/);
      for (const state of ['open', 'not_sent', 'sent', 'withdrawn']) await insertClaim(`r-${state}`, state, legacyId);
      await db.prepare("INSERT INTO effects_send_claims (account, draft, state, kind, holder, held_at) VALUES (?, 'r-held', 'held', 'send', ?, ?)").bind(account, 'a'.repeat(32), now).run();
      if (previousStep === 6) {
        await db.prepare("INSERT INTO effects_send_claims (account, draft, state, request_id, closed_at) VALUES (?, 'r-cancelled', 'cancelled', 'request-cancel', ?)").bind(account, now).run();
      }
    } else {
      assert.deepEqual(await store.rows("SELECT name FROM sqlite_master WHERE name = 'effects_send_claims'"), []);
    }
    const before = previousStep === 0 ? [] : await read();
    assert.equal(before.length, previousStep === 6 ? 6 : previousStep === 2 ? 5 : 0);
    if (previousStep === 6) {
      const rebuild = effectsTables.steps[6]!;
      assert.ok(typeof rebuild !== 'string');
      const broken = [...rebuild.slice(0, 3), 'INSERT INTO effects_send_claims_next SELECT * FROM effects_send_claims_next', ...rebuild.slice(3)];
      await assert.rejects(openStore(db, [{ part: 'effects', steps: [...preAmendment.steps, broken] }]), /SQLITE_CONSTRAINT/);
      assert.deepEqual(await read(), before, 'drop and copy rolled back together');
      assert.deepEqual(await steps(), [1, 2, 3, 4, 5, 6].map((step) => ({ step })));
      assert.deepEqual(await store.rows("SELECT name FROM sqlite_master WHERE name = 'effects_send_claims_next'"), []);
    }
    await openStore(db, [effectsTables]);
    await openStore(db, [effectsTables]);
    assert.deepEqual(await steps(), effectsTables.steps.map((_, index) => ({ step: index + 1 })));
    assert.deepEqual(await read(), before.map((row) => ({ ...row, transport: 'draft', reply_parent: null })));
    await insertClaim('r-new', 'open', gmailId);
    await insertClaim('r-at-bound', 'open', gmailMessageIdOfLength(200));
    await assert.rejects(insertClaim('r-past-bound', 'open', gmailMessageIdOfLength(201)), /SQLITE_CONSTRAINT/);
    await assert.rejects(db.prepare("INSERT INTO effects_send_claims (account, draft, state, request_id, closed_at, message_id) VALUES (?, 'r-new-cancelled', 'cancelled', 'request-cancel', ?, ?)").bind(account, now, gmailId).run(), /SQLITE_CONSTRAINT/);
    for (const invalid of ['<@mail.gmail.com>', '<x!@mail.gmail.com>', '<x@MAIL.GMAIL.COM>', '<x@mail.gmail.com>\u0000suffix', '<x@elsewhere.test>']) {
      await assert.rejects(insertClaim('r-invalid', 'open', invalid), /SQLITE_CONSTRAINT/);
    }
  }
});

test('the cancel upgrade preserves every earlier state and its fields', async (t) => {
  const older = await mailSetUp({ tables: PART_TABLES.map((part) => part.part === 'effects' ? { ...part, steps: part.steps.slice(0, 2) } : part) });
  t.after(() => older.close());
  const account = '0123456789abcdef';
  const at = '2026-11-30T00:00:00.000Z';
  const message = '<0f8fad5b-d9cb-469f-a165-70867728950e@diligent.invalid>';
  await older.database.prepare("INSERT INTO effects_send_claims (account, draft, state, kind, holder, held_at) VALUES (?, 'held-draft', 'held', 'send', ?, ?)")
    .bind(account, '0123456789abcdef0123456789abcdef', at).run();
  for (const state of ['open', 'sent', 'not_sent', 'withdrawn']) {
    await older.database.prepare(`INSERT INTO effects_send_claims (account, draft, state, request_id, version, message_id, reason, claimed_at, closed_at, sent_message, sent_thread, withdrawing_at, deleted_at)
      VALUES (?, ?, ?, 'before-cancel', 'v-kept', ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(account, `${state}-draft`, state, message, state === 'not_sent' ? 'refused' : null, at,
        state === 'open' ? null : at, state === 'sent' ? 'm-kept' : null, state === 'sent' ? 't-kept' : null,
        state === 'withdrawn' ? at : null, state === 'withdrawn' ? at : null).run();
  }
  const read = () => older.store.rows('SELECT * FROM effects_send_claims ORDER BY draft');
  const before = await read();
  const database = older.database as unknown as D1Database;
  await openStore(database, [{ ...effectsTables, steps: effectsTables.steps.slice(0, 6) }]);
  assert.deepEqual(await read(), before);
  const upgraded = await openStore(database, [effectsTables]);
  assert.equal((await older.runOn(upgraded)(you, 'send_cancel', { account, draft: 'new-draft' })).result, 'cancelled');
  assert.deepEqual(await upgraded.rows("SELECT state FROM effects_send_claims WHERE draft = 'new-draft'"), [{ state: 'cancelled' }]);
});

test('an install made before this slice gains the table when its database is next opened, and then sends', async (t) => {
  // The tables as they were before effects had any: every other part's.
  const older = await mailSetUp({ waitMs: 400, fields: 'honoured', tables: PART_TABLES.filter((tables) => tables.part !== 'effects') });
  t.after(() => older.close());
  const sub = newSub();
  const account = await older.connect(sub);
  const saved = await older.run(you, 'draft_save', { ...mail, account });
  assert.equal(saved.result, 'saved');
  const tables = async () => (await older.database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'effects_%' ORDER BY name").all<{ name: string }>()).results.map((row) => row.name);
  assert.deepEqual(await tables(), []);
  // The next request opens the database, which applies the effects steps.
  await openStore(older.database as unknown as D1Database, PART_TABLES);
  assert.deepEqual(await tables(), [
    'effects_agent_mail_approvals',
    'effects_agent_mail_policies',
    'effects_calendar_claims',
    'effects_calendar_proposals',
    'effects_github_comment_attempts',
    'effects_github_comments',
    'effects_github_issue_proposals',
    'effects_github_issues',
    'effects_github_requests',
    'effects_prepared_replies',
    'effects_reply_recovery',
    'effects_reply_saves',
    'effects_send_claims',
    'effects_sms_attempts',
    'effects_sms_held_receipts',
    'effects_sms_history',
    'effects_sms_items',
    'effects_sms_outbox',
    'effects_sms_replacements',
    'effects_sms_seq',
    'effects_text_actions',
  ]);
  const sent = await older.run(you, 'mail_send', { account, draft: saved.draft, version: saved.version });
  assert.equal(sent.result, 'sent');
  assert.deepEqual((await older.database.prepare('SELECT receipt FROM effects_reply_recovery').all()).results, []);
  assert.equal(older.gmail.mailbox(sub).sent.length, 1);
  assert.equal(older.gmail.calls.filter(isSend).length, 1);
});

test('one send fits the outgoing and database budgets: three requests to Google and few queries', async (t) => {
  const one = await drafted();
  const counted = await it.counted('mail_send', one.send);
  assert.equal(counted.answer.result, 'sent');
  assert.equal(counted.requests, 3, 'the renewal, the read of the draft and the send');
  assert.ok(counted.queries <= 16, `${counted.queries} queries`);
  const status = await it.counted('send_status', one.where);
  assert.equal(status.answer.result, 'sent');
  assert.equal(status.requests, 0);
  const saved = await it.run(you, 'draft_save', { ...mail, account: one.account });
  const replaced = await it.counted('draft_save', { ...mail, account: one.account, draft: saved.draft, version: saved.version, text: 'Replaced' });
  assert.equal(replaced.answer.result, 'saved');
  t.diagnostic(`mail_send: ${counted.requests} Google requests, ${counted.queries} D1 queries; send_status of a closed claim: ${status.requests} Google requests, ${status.queries} D1 queries; a draft replacement with its hold: ${replaced.requests} Google requests, ${replaced.queries} D1 queries`);
});
