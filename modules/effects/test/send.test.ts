// Send once. A draft is sent at most once, ever, and a claim closes on
// evidence only. Every test counts the send requests that reached the pretend
// Gmail: for one draft there is never more than one. No test and no check
// sends to a real mailbox: the pretend Gmail is a function in this process.
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';
import type { Write } from '../../../contracts/operation.ts';
import { GMAIL_READ } from '../../connections/src/connections.ts';
import { OWN_MESSAGE_ID } from '../../connections/src/google.ts';
import type { GmailBehaviour, PretendMailbox, SeenRequest } from '../../connections/test/helpers/pretend-gmail.ts';
import { PART_TABLES } from '../../host/src/parts.ts';
import { trialTallies } from '../../host/src/trial-tallies.ts';
import { REPOSITORY } from '../../host/test/helpers/local-install.ts';
import { scheduledMailCheck } from '../../sources/src/mail-check.ts';
import { mailSetUp, newSub, nobody, sorter, you } from '../../sources/test/helpers/mail-install.ts';
import type { MailSetup } from '../../sources/test/helpers/mail-install.ts';
import { wholeDatabase } from '../../sources/test/helpers/pretend-mailbox.ts';
import { openStore } from '../../store/src/store.ts';
import type { Store } from '../../store/src/store.ts';
import { HOLD_LAPSE_MS } from '../src/fence.ts';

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

// Gmail's own error body for a status, as its page on errors shows one.
function refusal(status: number, reason = 'badRequest', headers?: Record<string, string>): GmailBehaviour {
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

test('the owner sends a draft: one request with the draft ID alone, the row holds IDs, and a repeat asks Google nothing', async () => {
  const one = await drafted();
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
  assert.match(row!.message_id!, OWN_MESSAGE_ID);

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
    assert.ok(answers.some((answer) => answer.result === 'sent'), JSON.stringify(answers.map((answer) => answer.result)));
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

test('the same request run again finds its own hold and carries on from it, while any other request is refused by that hold', async () => {
  const one = await drafted();
  const from = it.gmail.calls.length;
  const request = { ...one.send, request_id: 'mail-send-hold-00001' };
  // An earlier run of this request stopped while holding the draft.
  await assert.rejects(it.runOn(stoppingAt(isHold, true))(you, 'mail_send', request), /The program stopped here\./);
  assert.equal(sends(from), 0);
  assert.deepEqual((await rows(one)).map((row) => [row.state, row.kind, row.request_id]), [['held', 'send', null]]);
  // Another tap, a save and a discard are refused while the hold is fresh.
  assert.equal((await it.run(you, 'mail_send', one.send)).result, 'draft_busy');
  assert.equal((await it.run(you, 'draft_save', { ...mail, ...one.send })).result, 'draft_busy');
  assert.equal((await it.run(you, 'draft_discard', one.where)).result, 'draft_busy');
  assert.deepEqual(calls(from), []);
  // The same request again carries on at once, and sends once.
  const answer = await it.run(you, 'mail_send', request);
  assert.equal(answer.result, 'sent');
  assert.equal(sends(from), 1);
  assert.deepEqual((await rows(one)).map((row) => [row.state, row.request_id]), [['sent', request.request_id]]);
  // Run again once the row is a claim, it never sends.
  assert.equal((await it.runOn(clashing())(you, 'mail_send', { ...request, request_id: 'mail-send-hold-00002' })).result, 'sent');
  assert.equal(sends(from), 1);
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
  assert.equal((await slow.run(you, 'mail_send', { ...one.send, version: saved.version })).result, 'sent');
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
  const gates = gatesAt(t, slow, { send: (request) => isDraftRead(request, 'metadata'), save: (request) => isDraftRead(request, 'minimal') });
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
  const one = await drafted({}, slow);
  const from = slow.gmail.calls.length;
  const read = holdAtGmail(t, (request) => isDraftRead(request, 'metadata'), slow);
  const first = slow.run(you, 'mail_send', { ...one.send, request_id: 'mail-send-lapse-0001' });
  await reached(read.arrived, first, 'the first send');
  await pass(slow, HOLD_LAPSE_MS - 5_000);
  assert.equal((await slow.run(you, 'mail_send', one.send)).result, 'draft_busy');
  await pass(slow, 10_000);
  // Another request takes the lapsed hold over, claims and sends.
  const second = await slow.run(you, 'mail_send', { ...one.send, request_id: 'mail-send-lapse-0002' });
  assert.equal(second.result, 'sent');
  assert.equal(sends(from, slow), 1);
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
  const gates = gatesAt(t, slow, { save: (request) => isDraftRead(request, 'minimal'), send: (request) => isDraftRead(request, 'metadata') });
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
  held.release();
  await until(() => it.gmail.answered.length >= 0 && it.gmail.calls.filter(isSend).length >= 1 && one.box.drafts.size === 0, 'the held send was applied');
  await new Promise((resolve) => setTimeout(resolve, 30));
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

test('the program stops before the hold or while holding: nothing is sent, and the draft sends once when a later request takes the lapsed hold', async () => {
  const before = await drafted();
  let from = it.gmail.calls.length;
  await assert.rejects(it.runOn(stoppingAt(isHold, false))(you, 'mail_send', before.send), /The program stopped here\./);
  assert.equal(sends(from), 0);
  assert.deepEqual(await rows(before), []);
  assert.equal((await it.run(you, 'mail_send', before.send)).result, 'sent');
  assert.equal(sends(from), 1);

  const holding = await drafted();
  from = it.gmail.calls.length;
  await assert.rejects(it.runOn(stoppingAt(isHold, true))(you, 'mail_send', holding.send), /The program stopped here\./);
  assert.equal(sends(from), 0);
  assert.equal((await it.run(you, 'send_status', holding.where)).result, 'no_send');
  assert.equal((await it.run(you, 'send_withdraw', holding.where)).result, 'no_send');
  assert.deepEqual((await it.run(you, 'send_status', { account: holding.account })).claims, []);
  await pass(it, HOLD_LAPSE_MS - 5_000);
  assert.equal((await it.run(you, 'mail_send', holding.send)).result, 'draft_busy');
  await pass(it, 10_000);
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
  assert.match((await rows(one))[0]!.message_id!, OWN_MESSAGE_ID);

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

test("a documented refusal closes the claim as not sent only after Sent is searched once and holds no such mail, and that draft is never sent again", async (t) => {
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
    const from = it.gmail.calls.length;
    sendBehaves(t, behaviour);
    const request = { ...one.send, request_id: `mail-send-refused-${from}` };
    const answer = await it.run(you, 'mail_send', request);
    assert.deepEqual([answer.result, answer.reason, answer.wait_seconds], ['not_sent', reason, wait], reason);
    assert.doesNotMatch(JSON.stringify(answer), /SENDPROVIDERMARK/);
    const [row] = await rows(one);
    assert.deepEqual([row!.state, row!.reason], ['not_sent', reason]);
    // The send, then one search of Sent, before the claim closed.
    assert.deepEqual(calls(from), [`GET drafts/${one.draft} metadata`, 'POST drafts/send', `GET messages rfc822msgid:${row!.message_id}`]);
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
  const id = ownId(sent);
  sendBehaves(t, () => {
    sent.box.add({ id: 'went-anyway', thread: 'went-thread', labels: ['SENT'], at: Date.now(), headers: [{ name: 'Message-ID', value: id }] });
    return refusal(400);
  });
  const answer = await it.run(you, 'mail_send', sent.send);
  assert.deepEqual([answer.result, answer.message, answer.thread], ['sent', 'went-anyway', 'went-thread']);
  assert.deepEqual((await rows(sent)).map((row) => [row.state, row.reason, row.sent_message]), [['sent', null, 'went-anyway']]);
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

test('a refusal found by the read of the draft leaves no row behind: changed, gone, no recipient, a Bcc, a draft Diligent did not write, a mailbox disconnected meanwhile', async (t) => {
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
  // A draft whose Message-ID is not one Diligent wrote: a send of it could
  // never be checked against Sent, so it is not sent.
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

test("Gmail's own word that it took the mail stands over anything written meanwhile", async (t) => {
  const one = await drafted();
  const from = it.gmail.calls.length;
  sendBehaves(t, async (): Promise<GmailBehaviour> => {
    await it.database.prepare("UPDATE effects_send_claims SET state = 'withdrawn', closed_at = ? WHERE account = ? AND draft = ?").bind(new Date().toISOString(), one.account, one.draft).run();
    return 'answer';
  });
  const answer = await it.run(you, 'mail_send', one.send);
  assert.equal(answer.result, 'sent');
  assert.deepEqual((await rows(one)).map((row) => [row.state, row.reason, row.sent_message]), [['sent', null, one.box.sent[0]!.message]]);
  // And nothing stands over sent: a withdrawal of it answers sent and deletes nothing.
  assert.equal((await it.run(you, 'send_withdraw', one.where)).result, 'sent');
  assert.equal(sends(from), 1);

  // A withdrawal that read the claim as open, while Gmail's 200 lands and the
  // mail cannot be found in Sent by its Message-ID, does not write over sent.
  const two = await drafted();
  it.gmailBehaves((request) => (isSend(request) ? 'no_answer' : 'answer'));
  assert.equal((await it.run(you, 'mail_send', two.send)).result, 'outcome_unknown');
  it.gmailBehaves(async (request): Promise<GmailBehaviour> => {
    if (request.method === 'DELETE') {
      await it.database.prepare("UPDATE effects_send_claims SET state = 'sent', closed_at = ?, sent_message = 'm-landed-meanwhile' WHERE account = ? AND draft = ?").bind(new Date().toISOString(), two.account, two.draft).run();
    }
    return 'answer';
  });
  const withdrawn = await it.run(you, 'send_withdraw', two.where);
  assert.deepEqual([withdrawn.result, withdrawn.message], ['sent', 'm-landed-meanwhile']);
  assert.deepEqual((await rows(two)).map((row) => [row.state, row.sent_message]), [['sent', 'm-landed-meanwhile']]);
});

test('an agent, a caller with no sign-in and a mailbox signed in only to read never reach Google for a send, its status or a withdrawal', async () => {
  const one = await drafted();
  const readOnly = await it.connect(newSub(), undefined, `openid email ${GMAIL_READ}`);
  const from = it.sent();
  for (const [operation, fields] of [['mail_send', one.send], ['send_status', one.where], ['send_status', { account: one.account }], ['send_withdraw', one.where]] as const) {
    assert.equal((await it.run(sorter, operation, fields)).result, 'not_allowed');
    assert.equal((await it.run(nobody, operation, fields)).result, 'not_signed_in');
  }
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
  const columns = ['account', 'draft', 'state', 'kind', 'holder', 'held_at', 'request_id', 'version', 'message_id', 'reason', 'claimed_at', 'deleted_at', 'closed_at', 'sent_message', 'sent_thread'];
  const insert = (row: Record<string, unknown>) => it.database.prepare(`INSERT INTO effects_send_claims (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`).bind(...columns.map((column) => row[column] ?? null)).run();
  const own = '<0f8fad5b-d9cb-469f-a165-70867728950e@diligent.invalid>';
  const hold = { account: '0123456789abcdef', draft: 'r-hold', state: 'held', kind: 'send', holder: '0123456789abcdef0123456789abcdef', held_at: now };
  const claim = { account: '0123456789abcdef', draft: 'r-claim', state: 'sent', request_id: 'request-0001', version: 'v-1', message_id: own, claimed_at: now, closed_at: now, sent_message: 'm-1', sent_thread: 't-1' };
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

  // In the code: the schedule runs the mail check and nothing of effects, the
  // settings file names no queue, and effects holds no timer and no loop
  // around its one request.
  const code = async (file: string) => (await readFile(path.join(REPOSITORY, file), 'utf8')).split(/\r?\n/).filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line)).join('\n');
  const worker = await code('modules/host/src/worker.ts');
  const scheduled = worker.slice(worker.indexOf('async scheduled('), worker.indexOf('export default'));
  assert.ok(scheduled.includes('await scheduledMailCheck(store, connections, new Date(controller.scheduledTime), tally.schedule);'));
  assert.doesNotMatch(scheduled, /door|partsWork|effects|mail_send|sendWork/);
  assert.doesNotMatch(worker, /\bqueue\s*\(|alarm\s*\(/);
  // The one piece of work the entry lets run on after its answer is the
  // carrying of an agent's streamed answer to its end, and then the one
  // numbers-only log line. It calls no operation, and an agent cannot send.
  assert.equal(worker.split('waitUntil').length - 1, 1);
  assert.ok(worker.includes('ctx.waitUntil(response.body.pipeTo(writable).then(finish, finish));'));
  assert.ok(worker.includes('const finish = () => console.log(tally.line());'));
  // What counts the requests to Google reads the operations' names and asks
  // for nothing: no door, no work, no request of its own.
  const tallies = await code('modules/host/src/trial-tallies.ts');
  assert.doesNotMatch(tallies, /door|partsWork|sendWork|\.ask\(|fetch\(|\.run\(|await /);
  assert.doesNotMatch(await readFile(path.join(REPOSITORY, 'wrangler.jsonc'), 'utf8'), /"queues"|"durable_objects"|"workflows"/);
  const send = await code('modules/effects/src/send.ts');
  assert.doesNotMatch(send, /setTimeout|setInterval|waitUntil|\bretry|\bfor\s*\(|\bwhile\s*\(|\.forEach\(/i);
  assert.equal(send.split('.ask({ call:').length - 1, 5, 'the search of Sent, the two reads of a draft, the send and the delete of a withdrawal');
  // No clock decides anything about a claim: the send's own file compares no time.
  assert.doesNotMatch(send, /Date\.now\(\)|getTime\(\)|Date\.parse|HOLD_LAPSE_MS|_at\s*[<>]/);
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
    assert.deepEqual(await rowsOf('mail_send', one.send, 'not_sent'), [get('ok', 200), send(outcome, status), search], outcome);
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
  for (const secret of [sent.account, sent.draft, sent.version, claim!.message_id!, claim!.sent_message!, open.draft, open.version, 'diligent.invalid', 'redirect.example', 'SENDPROVIDERMARK']) {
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
  assert.equal(calls(from).length, 3);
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

test('an install made before this slice gains the table when its database is next opened, and then sends', async (t) => {
  // The tables as they were before effects had any: every other part's.
  const older = await mailSetUp({ waitMs: 400, fields: 'honoured', tables: PART_TABLES.filter((tables) => tables.part !== 'effects') });
  t.after(() => older.close());
  const sub = newSub();
  const account = await older.connect(sub);
  const saved = await older.run(you, 'draft_save', { ...mail, account });
  assert.equal(saved.result, 'saved');
  const tables = async () => (await older.database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'effects_%'").all<{ name: string }>()).results.map((row) => row.name);
  assert.deepEqual(await tables(), []);
  // The next request opens the database, which applies the one new step.
  await openStore(older.database as unknown as D1Database, PART_TABLES);
  assert.deepEqual(await tables(), ['effects_send_claims']);
  const sent = await older.run(you, 'mail_send', { account, draft: saved.draft, version: saved.version });
  assert.equal(sent.result, 'sent');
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
