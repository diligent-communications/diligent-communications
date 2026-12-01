// Send once. Every test counts the send requests that reached the pretend
// Gmail: for one claim there is never more than one, and a request that finds
// or meets a claim sends none. No test and no check sends to a real mailbox:
// the pretend Gmail is a function in this process.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';
import type { Write } from '../../../contracts/operation.ts';
import { GMAIL_READ } from '../../connections/src/connections.ts';
import { OWN_MESSAGE_ID } from '../../connections/src/google.ts';
import type { GmailBehaviour, PretendMailbox, SeenRequest } from '../../connections/test/helpers/pretend-gmail.ts';
import { PART_TABLES } from '../../host/src/parts.ts';
import { REPOSITORY } from '../../host/test/helpers/local-install.ts';
import { scheduledMailCheck } from '../../sources/src/mail-check.ts';
import { mailSetUp, newSub, nobody, sorter, you } from '../../sources/test/helpers/mail-install.ts';
import type { MailSetup } from '../../sources/test/helpers/mail-install.ts';
import { wholeDatabase } from '../../sources/test/helpers/pretend-mailbox.ts';
import { openStore } from '../../store/src/store.ts';
import type { Store } from '../../store/src/store.ts';
import { UNSENT_AFTER_MS } from '../src/send.ts';

// Marked words: a mail's subject, text and addresses. None may reach a row,
// a kept answer, an activity line or an answer.
const MARKS = /SEND[A-Z]*MARK|send-address-mark/;
const text = '  SENDBODYMARK <b> & more\n\nsecond SENDBODYMARK line\n';
const subject = 'SENDSUBJECTMARK porch steps';
const mail = { kind: 'new', to: 'send-to@send-address-mark.example', cc: 'send-cc@send-address-mark.example', subject, text };
let it: MailSetup;

before(async () => { it = await mailSetUp({ waitMs: 400, fields: 'honoured' }); });
after(async () => { await it?.close(); });

type Drafted = { account: string; box: PretendMailbox; draft: string; version: string; send: { account: string; draft: string; version: string } };

// A connected mailbox with one unsent draft in it.
async function drafted(fields: Record<string, unknown> = {}): Promise<Drafted> {
  const sub = newSub();
  const account = await it.connect(sub);
  const saved = await it.run(you, 'draft_save', { ...mail, ...fields, account });
  assert.equal(saved.result, 'saved');
  const draft = String(saved.draft);
  const version = String(saved.version);
  return { account, box: it.gmail.mailbox(sub), draft, version, send: { account, draft, version } };
}

const isSend = (request: SeenRequest) => request.method === 'POST' && new URL(request.url).pathname === '/gmail/v1/users/me/drafts/send';
const isDraftRead = (request: SeenRequest, format: string) => request.method === 'GET' && /\/drafts\/[^/]+$/.test(new URL(request.url).pathname) && new URL(request.url).searchParams.get('format') === format;

// How many send requests reached the pretend Gmail since `from`, whatever it
// then answered, or did not.
function sends(from: number): number {
  return it.gmail.calls.slice(from).filter(isSend).length;
}

// The Gmail calls since `from`: method, path and format or search.
function calls(from: number): string[] {
  return it.gmail.calls.slice(from).map(({ method, url }) => {
    const parsed = new URL(url);
    const more = parsed.searchParams.get('format') ?? parsed.searchParams.get('q') ?? '';
    return `${method} ${parsed.pathname.replace('/gmail/v1/users/me/', '')}${more === '' ? '' : ` ${more}`}`;
  });
}

type ClaimRow = { serial: number; request_id: string; state: string; reason: string | null; message_id: string | null; claimed_at: string; closed_at: string | null; sent_message: string | null };
async function claims(one: Drafted): Promise<ClaimRow[]> {
  return it.store.rows<ClaimRow>('SELECT serial, request_id, state, reason, message_id, claimed_at, closed_at, sent_message FROM effects_send_claims WHERE account = ? AND draft = ?', one.account, one.draft);
}

// Moves a claim's time back, as that much time passing would.
async function pass(one: Drafted, ms: number): Promise<void> {
  const [row] = await claims(one);
  await it.database.prepare('UPDATE effects_send_claims SET claimed_at = ? WHERE account = ? AND draft = ?').bind(new Date(Date.parse(row!.claimed_at) - ms).toISOString(), one.account, one.draft).run();
}

// How the send request alone is answered, until the test is over.
function sendBehaves(t: { after(fn: () => void): void }, behaviour: GmailBehaviour | ((request: SeenRequest) => GmailBehaviour | Promise<GmailBehaviour>)): void {
  it.gmailBehaves((request) => (isSend(request) ? (typeof behaviour === 'function' ? behaviour(request) : behaviour) : 'answer'));
  t.after(() => it.gmailBehaves(() => 'answer'));
}

// A store that fails one landing made by itself, as the program stopping
// there would: `lands` says whether the write reached the database first.
function stoppingAt(matches: (write: Write) => boolean, lands: boolean): Store {
  return {
    rows: it.store.rows,
    land: it.store.land,
    async landOne(write) {
      if (!matches(write)) return it.store.landOne(write);
      if (lands) await it.store.landOne(write);
      throw new Error('The program stopped here.');
    },
  };
}
const isClaim = (write: Write) => write.sql.startsWith('INSERT INTO effects_send_claims');
const isSentOutcome = (write: Write) => write.sql.startsWith("UPDATE effects_send_claims SET state = 'sent', reason = NULL");

test('the owner sends a draft: one request with the draft ID alone, the claim and the answer hold IDs, and a repeat asks Gmail nothing', async () => {
  const one = await drafted();
  const from = it.gmail.calls.length;
  const request = { ...one.send, request_id: 'mail-send-repeat-0001' };
  const answer = await it.run(you, 'mail_send', request);
  assert.equal(answer.result, 'sent');
  assert.match(answer.description, /Gmail took the mail\. That does not say it arrived\./);
  assert.deepEqual(calls(from), [`GET drafts/${one.draft} metadata`, 'POST drafts/send']);
  assert.equal(sends(from), 1);
  assert.deepEqual(one.box.sent.map((sent) => sent.draft), [one.draft]);
  assert.equal(answer.message, one.box.sent[0]!.message);
  assert.equal(one.box.drafts.size, 0);
  const [claim, ...rest] = await claims(one);
  assert.deepEqual(rest, []);
  assert.deepEqual({ ...claim, claimed_at: '', closed_at: '', message_id: '' }, { serial: 1, request_id: request.request_id, state: 'sent', reason: null, message_id: '', claimed_at: '', closed_at: '', sent_message: answer.message });
  assert.match(claim!.message_id!, OWN_MESSAGE_ID);

  // The same request again is answered from what the door kept, and a new
  // request from the claim. Neither asks Google anything, the renewal included.
  const asked = it.sent();
  assert.deepEqual(await it.run(you, 'mail_send', request), answer);
  const again = await it.run(you, 'mail_send', one.send);
  assert.deepEqual({ ...again }, { ...answer });
  assert.deepEqual({ ...(await it.run(you, 'send_status', { account: one.account, draft: one.draft })) }, { ...answer });
  assert.equal(it.sent(), asked);
  assert.equal((await it.run(you, 'mail_send', { ...request, version: 'another-version' })).result, 'request_id_reused');
  assert.equal(sends(from), 1);
  assert.equal((await it.run(you, 'draft_get', { account: one.account, draft: one.draft })).result, 'gone');
});

test('the answer is lost and the request is repeated with the same ID: the kept answer or the claim answers, and one send reached Gmail', async () => {
  // The answer was kept and never reached the caller: the repeat gets it.
  const kept = await drafted();
  const from = it.gmail.calls.length;
  const request = { ...kept.send, request_id: 'mail-send-lost-00001' };
  const first = await it.run(you, 'mail_send', request);
  assert.equal(first.result, 'sent');
  assert.deepEqual(await it.run(you, 'mail_send', request), first);
  assert.equal(sends(from), 1);

  // The call stopped after Gmail sent and the claim said so, before the door
  // kept any answer: the repeat is answered from the claim.
  const lost = await drafted();
  const before = it.gmail.calls.length;
  const again = { ...lost.send, request_id: 'mail-send-lost-00002' };
  const failing: Store = { rows: it.store.rows, landOne: it.store.landOne, land: async () => { throw new Error('The program stopped here.'); } };
  await assert.rejects(it.runOn(failing)(you, 'mail_send', again), /The program stopped here\./);
  assert.equal((await it.store.rows('SELECT 1 FROM operations_requests WHERE request_id = ?', again.request_id)).length, 0);
  // What came of the send was written at once, apart from the door's landing.
  assert.deepEqual((await claims(lost)).map((row) => [row.state, row.sent_message]), [['sent', lost.box.sent[0]!.message]]);
  const repeat = await it.run(you, 'mail_send', again);
  assert.equal(repeat.result, 'sent');
  assert.equal(repeat.message, lost.box.sent[0]!.message);
  assert.equal(sends(before), 1);
  assert.equal(lost.box.sent.length, 1);
});

test('a repeat with a new ID never sends: a sent claim answers sent, and an open one is checked against Gmail', async (t) => {
  const one = await drafted();
  const from = it.gmail.calls.length;
  sendBehaves(t, 'late');
  assert.equal((await it.run(you, 'mail_send', one.send)).result, 'outcome_unknown');
  assert.equal(sends(from), 1);
  assert.equal((await claims(one))[0]!.state, 'open');
  // A new tap, with a new ID, while the outcome is open: it reads Gmail, finds
  // the mail in Sent by the draft's own Message-ID, and sends nothing.
  const next = it.gmail.calls.length;
  const second = await it.run(you, 'mail_send', one.send);
  assert.equal(second.result, 'sent');
  assert.equal(second.message, one.box.sent[0]!.message);
  assert.deepEqual(calls(next), [`GET drafts/${one.draft} minimal`, `GET messages rfc822msgid:${(await claims(one))[0]!.message_id}`]);
  assert.equal((await it.run(you, 'mail_send', one.send)).result, 'sent');
  assert.equal(sends(from), 1);
  assert.equal(one.box.sent.length, 1);
});

for (const sameId of [false, true]) {
  test(`two requests at the same moment${sameId ? ', with one request ID' : ', from two tabs'}: one claim lands, one send reaches Gmail, and the other answers from the claim`, async (t) => {
    const one = await drafted();
    const from = it.gmail.calls.length;
    // Both are held after their read of the draft and before either writes
    // its claim, then let go together.
    let arrived = 0;
    let released = '';
    let release = (): void => undefined;
    const both = new Promise<void>((resolve) => { release = resolve; });
    // Were one call to end before its read, the other is let go all the
    // same, and the count of arrivals below says what happened.
    const giveUp = setTimeout(() => release(), 5_000);
    t.after(() => clearTimeout(giveUp));
    it.gmailBehaves(async (request): Promise<GmailBehaviour> => {
      if (isDraftRead(request, 'metadata')) {
        arrived += 1;
        if (arrived === 2) {
          // Long enough after the calls arrived to tell the two times apart.
          await new Promise((resolve) => setTimeout(resolve, 60));
          released = new Date().toISOString();
          release();
        }
        await both;
      }
      return 'answer';
    });
    t.after(() => it.gmailBehaves(() => 'answer'));
    const ids = sameId ? ['mail-send-twice-0001', 'mail-send-twice-0001'] : ['mail-send-tab-00001', 'mail-send-tab-00002'];
    const answers = await Promise.all(ids.map((request_id) => it.run(you, 'mail_send', { ...one.send, request_id })));
    assert.equal(arrived, 2, 'both read the draft before either claimed it');
    assert.equal(sends(from), 1);
    assert.equal(one.box.sent.length, 1);
    const rows = await claims(one);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.serial, 1);
    // The claim's time is read as it is written, after the read of the draft,
    // so the two minutes start at the send and not when the call arrived.
    assert.ok(rows[0]!.claimed_at >= released, `${rows[0]!.claimed_at} is not before ${released}`);
    // One sent. The other never sent: it answers what the claim and Gmail
    // showed it, which is sent, or not known while the send was on its way.
    assert.ok(answers.some((answer) => answer.result === 'sent'), JSON.stringify(answers.map((answer) => answer.result)));
    for (const answer of answers) {
      assert.ok(answer.result === 'sent' || answer.result === 'outcome_unknown', answer.result);
    }
    assert.equal((await it.run(you, 'send_status', { account: one.account, draft: one.draft })).result, 'sent');
    assert.equal(sends(from), 1);
  });
}

test('the door runs the work again after a clash: the second run finds its own claim, reads what it and Gmail say, and does not send', async (t) => {
  // A store whose first landing of the door's record clashes, so the door
  // runs the work once more, as its contract says.
  const clashing = (): Store => {
    let clashes = 1;
    return { rows: it.store.rows, landOne: it.store.landOne, land: async (writes) => (clashes-- > 0 && writes.some((write) => write.sql.startsWith('INSERT INTO operations_requests')) ? 'clash' : it.store.land(writes)) };
  };
  // Gmail took the mail: the second run answers sent from its claim, and asks Gmail nothing.
  const sent = await drafted();
  let from = it.gmail.calls.length;
  const taken = await it.runOn(clashing())(you, 'mail_send', sent.send);
  assert.equal(taken.result, 'sent');
  assert.deepEqual(calls(from), [`GET drafts/${sent.draft} metadata`, 'POST drafts/send']);
  assert.equal(sent.box.sent.length, 1);

  // Gmail refused: the second run is the same request, not a new tap, so it
  // answers not sent from its claim and opens no other.
  const refused = await drafted();
  from = it.gmail.calls.length;
  sendBehaves(t, { status: 400, body: { error: { message: 'SENDPROVIDERMARK' } } });
  const answer = await it.runOn(clashing())(you, 'mail_send', refused.send);
  assert.deepEqual([answer.result, answer.reason], ['not_sent', 'refused']);
  assert.equal(sends(from), 1);
  assert.equal((await claims(refused))[0]!.serial, 1);

  // Gmail gave no usable answer: the second run finds its own claim open. It
  // does not carry on as the request that made it. It reads the draft.
  const unknown = await drafted();
  from = it.gmail.calls.length;
  sendBehaves(t, { status: 503, body: { error: { message: 'SENDPROVIDERMARK' } } });
  const open = await it.runOn(clashing())(you, 'mail_send', unknown.send);
  assert.equal(open.result, 'outcome_unknown');
  assert.deepEqual(calls(from), [`GET drafts/${unknown.draft} metadata`, 'POST drafts/send', `GET drafts/${unknown.draft} minimal`]);
  assert.equal(sends(from), 1);
  assert.deepEqual((await claims(unknown)).map((row) => [row.serial, row.state]), [[1, 'open']]);
});

test('nothing stands between the landing of the claim and the send: the renewal, the reads and the connection check all come first', async (t) => {
  const one = await drafted();
  const events: string[] = [];
  const recording: Store = {
    rows: (sql, ...values) => (events.push(`rows ${sql.slice(0, 40)}`), it.store.rows(sql, ...values)),
    land: (writes) => (events.push('land'), it.store.land(writes)),
    landOne: (write) => (events.push(`landOne ${write.sql.slice(0, 34)}`), it.store.landOne(write)),
  };
  it.tokenBehaves(() => (events.push('token'), 'answer'));
  it.gmailBehaves((request) => (events.push(`gmail ${request.method} ${new URL(request.url).pathname.split('/').at(-1)}`), 'answer'));
  t.after(() => { it.tokenBehaves(() => 'answer'); it.gmailBehaves(() => 'answer'); });
  assert.equal((await it.runOn(recording)(you, 'mail_send', one.send)).result, 'sent');
  const claimed = events.indexOf('landOne INSERT INTO effects_send_claims (a');
  assert.ok(claimed > 0, events.join('\n'));
  // Everything that can fail without the program stopping is before the claim.
  assert.deepEqual(events.slice(0, claimed).filter((event) => event === 'token' || event.startsWith('gmail')), ['token', `gmail GET ${one.draft}`]);
  assert.ok(events.slice(0, claimed).some((event) => event.startsWith('rows SELECT 1 FROM connections_accounts')), 'the connection is checked before the claim');
  // The claim, then the send, then its outcome, with nothing between them.
  assert.deepEqual(events.slice(claimed, claimed + 3), ['landOne INSERT INTO effects_send_claims (a', 'gmail POST send', 'landOne UPDATE effects_send_claims SET sta']);
  assert.equal(events.filter((event) => event === 'gmail POST send').length, 1);
});

test('a claim is taken only while the row is the one the request read: a row that changed or appeared during the read of the draft is never taken', async (t) => {
  const row = (one: Drafted, sets: string, values: unknown[]) => it.database.prepare(`UPDATE effects_send_claims SET ${sets} WHERE account = ? AND draft = ?`).bind(...values, one.account, one.draft).run();
  const duringRead = (act: () => Promise<unknown>) => it.gmailBehaves(async (request): Promise<GmailBehaviour> => {
    if (isDraftRead(request, 'metadata')) await act();
    return 'answer';
  });
  t.after(() => it.gmailBehaves(() => 'answer'));

  // A claim closed as not sent, read by a new tap, and then found sent while
  // that tap reads the draft: the tap answers sent and sends nothing.
  const one = await drafted();
  it.gmailBehaves((request) => (isSend(request) ? { status: 400 } : 'answer'));
  assert.equal((await it.run(you, 'mail_send', one.send)).result, 'not_sent');
  let from = it.gmail.calls.length;
  duringRead(() => row(one, "state = 'sent', reason = NULL, closed_at = ?, sent_message = 'm-found-meanwhile'", [new Date().toISOString()]));
  const answer = await it.run(you, 'mail_send', one.send);
  assert.deepEqual([answer.result, answer.message], ['sent', 'm-found-meanwhile']);
  assert.equal(sends(from), 0);
  assert.deepEqual((await claims(one)).map((claim) => [claim.serial, claim.state]), [[1, 'sent']]);

  // A request that read no row and meets one at its claim, even one closed
  // as not sent, never sends: it answers what that row says.
  const two = await drafted();
  from = it.gmail.calls.length;
  duringRead(() => it.database.prepare("INSERT INTO effects_send_claims (account, draft, serial, request_id, version, state, reason, claimed_at, closed_at) VALUES (?, ?, 1, 'another-request-01', ?, 'not_sent', 'refused', ?, ?)").bind(two.account, two.draft, two.version, new Date().toISOString(), new Date().toISOString()).run());
  const met = await it.run(you, 'mail_send', two.send);
  assert.deepEqual([met.result, met.reason], ['not_sent', 'refused']);
  assert.equal(sends(from), 0);
  assert.deepEqual(two.box.sent, []);
  assert.deepEqual((await claims(two)).map((claim) => [claim.serial, claim.request_id]), [[1, 'another-request-01']]);

  // A mailbox disconnected during the read of the draft: no claim, no send.
  const three = await drafted();
  from = it.gmail.calls.length;
  duringRead(() => it.run(you, 'account_disconnect', { account: three.account }));
  assert.equal((await it.run(you, 'mail_send', three.send)).result, 'not_reachable');
  assert.equal(sends(from), 0);
  assert.deepEqual(await claims(three), []);
});

test("Gmail's own word that it took the mail stands over a check that closed the claim meanwhile", async (t) => {
  const one = await drafted();
  const from = it.gmail.calls.length;
  sendBehaves(t, async (): Promise<GmailBehaviour> => {
    await it.database.prepare("UPDATE effects_send_claims SET state = 'not_sent', reason = 'still_in_drafts', closed_at = ? WHERE account = ? AND draft = ?").bind(new Date().toISOString(), one.account, one.draft).run();
    return 'answer';
  });
  const answer = await it.run(you, 'mail_send', one.send);
  assert.equal(answer.result, 'sent');
  assert.deepEqual((await claims(one)).map((claim) => [claim.state, claim.reason, claim.sent_message]), [['sent', null, one.box.sent[0]!.message]]);
  assert.equal(sends(from), 1);
});

test('a check never writes over an outcome that landed while it was reading Gmail', async (t) => {
  const one = await drafted();
  const from = it.gmail.calls.length;
  sendBehaves(t, 'no_answer');
  assert.equal((await it.run(you, 'mail_send', one.send)).result, 'outcome_unknown');
  await pass(one, UNSENT_AFTER_MS * 2);
  // While the check reads the draft, the send's own outcome lands: sent.
  it.gmailBehaves(async (request): Promise<GmailBehaviour> => {
    if (isDraftRead(request, 'minimal')) {
      await it.database.prepare("UPDATE effects_send_claims SET state = 'sent', closed_at = ?, sent_message = 'm-landed-meanwhile' WHERE account = ? AND draft = ?").bind(new Date().toISOString(), one.account, one.draft).run();
    }
    return 'answer';
  });
  const answer = await it.run(you, 'send_status', { account: one.account, draft: one.draft });
  assert.deepEqual([answer.result, answer.message], ['sent', 'm-landed-meanwhile']);
  assert.deepEqual((await claims(one)).map((claim) => [claim.state, claim.reason, claim.sent_message]), [['sent', null, 'm-landed-meanwhile']]);
  assert.equal(sends(from), 1);
});

test('an install made before this slice gains the claim table when its database is next opened, and then sends', async (t) => {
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

test('the program stops after the claim and before the send: nothing went, nothing sends it later, and only a new tap after two minutes sends', async () => {
  const one = await drafted();
  const from = it.gmail.calls.length;
  const request = { ...one.send, request_id: 'mail-send-stop-00001' };
  await assert.rejects(it.runOn(stoppingAt(isClaim, true))(you, 'mail_send', request), /The program stopped here\./);
  assert.equal(sends(from), 0);
  assert.deepEqual((await claims(one)).map((row) => [row.serial, row.state, row.request_id]), [[1, 'open', request.request_id]]);
  assert.match((await claims(one))[0]!.message_id!, OWN_MESSAGE_ID);

  // The claim stands. A check and a new tap each read Gmail and send
  // nothing, and the draft is left as it is meanwhile.
  const where = { account: one.account, draft: one.draft };
  assert.equal((await it.run(you, 'send_status', where)).result, 'outcome_unknown');
  assert.equal((await it.run(you, 'mail_send', one.send)).result, 'outcome_unknown');
  const asked = it.sent();
  assert.equal((await it.run(you, 'draft_save', { ...mail, ...one.send, text: 'Changed' })).result, 'send_open');
  assert.equal((await it.run(you, 'draft_discard', where)).result, 'send_open');
  assert.equal(it.sent(), asked, 'a save or a discard of a claimed draft asks Google nothing');
  assert.equal(one.box.drafts.get(one.draft)?.message.id, one.version);
  assert.deepEqual((await it.run(you, 'send_status', { account: one.account })).claims, [{ draft: one.draft, claimed_at: (await claims(one))[0]!.claimed_at }]);

  // Just under two minutes: still not known.
  await pass(one, UNSENT_AFTER_MS - 5_000);
  assert.equal((await it.run(you, 'send_status', where)).result, 'outcome_unknown');
  assert.equal((await claims(one))[0]!.state, 'open');
  // Two minutes after the claim, with the draft still in Drafts: not sent.
  await pass(one, 10_000);
  const closed = await it.run(you, 'send_status', where);
  assert.deepEqual([closed.result, closed.reason], ['not_sent', 'still_in_drafts']);
  assert.deepEqual((await claims(one)).map((row) => [row.serial, row.state, row.reason]), [[1, 'not_sent', 'still_in_drafts']]);
  assert.deepEqual((await it.run(you, 'send_status', { account: one.account })).claims, []);
  // The same request again is not a new tap. No answer of it was kept, so its
  // work runs: it answers not sent from the claim, and sends nothing.
  const same = await it.run(you, 'mail_send', request);
  assert.deepEqual([same.result, same.reason], ['not_sent', 'still_in_drafts']);
  assert.equal(sends(from), 0);
  // The owner's new tap opens a new claim, and that claim sends once.
  const sent = await it.run(you, 'mail_send', one.send);
  assert.equal(sent.result, 'sent');
  assert.equal(sends(from), 1);
  assert.deepEqual((await claims(one)).map((row) => [row.serial, row.state]), [[2, 'sent']]);
  assert.equal(one.box.sent.length, 1);
});

test('the program stops after the send and before the outcome is written: the claim stays open, and the repeat finds the mail in Sent without sending', async () => {
  const one = await drafted();
  const from = it.gmail.calls.length;
  const request = { ...one.send, request_id: 'mail-send-stop-00002' };
  await assert.rejects(it.runOn(stoppingAt(isSentOutcome, false))(you, 'mail_send', request), /The program stopped here\./);
  assert.equal(sends(from), 1);
  assert.equal(one.box.sent.length, 1);
  assert.deepEqual((await claims(one)).map((row) => [row.state, row.sent_message]), [['open', null]]);
  assert.deepEqual(((await it.run(you, 'send_status', { account: one.account })).claims as { draft: string }[]).map((claim) => claim.draft), [one.draft]);

  const repeat = await it.run(you, 'mail_send', request);
  assert.equal(repeat.result, 'sent');
  assert.equal(repeat.message, one.box.sent[0]!.message);
  assert.deepEqual((await claims(one)).map((row) => [row.state, row.sent_message]), [['sent', one.box.sent[0]!.message]]);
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
  assert.match(first.description, /Diligent could not tell whether Gmail sent this mail\. It has not been sent again\./);
  assert.equal(one.box.sent.length, 1, 'Gmail did send it');
  assert.equal(sends(from), 1);
  // The kept answer is the one given then. The check reads Gmail.
  assert.deepEqual(await it.run(you, 'mail_send', request), first);
  const found = await it.run(you, 'send_status', { account: one.account, draft: one.draft });
  assert.equal(found.result, 'sent');
  assert.equal(found.message, one.box.sent[0]!.message);
  assert.equal((await claims(one))[0]!.state, 'sent');
  assert.equal(sends(from), 1);
});

test('no answer, a failure on the side of Gmail, a redirect and an answer that does not read are never taken as not sent', async (t) => {
  const unknown: GmailBehaviour[] = ['no_answer', { status: 503, body: { error: { message: 'SENDPROVIDERMARK' } } }, { status: 500 }, { status: 302, headers: { Location: 'https://redirect.example/send' } }, { status: 200, body: { message: 'SENDPROVIDERMARK' } }, { status: 200, body: { id: 'not an id' } }, { status: 204 }, { status: 200, body: { id: 'm-over-the-cap', threadId: 't-1', labelIds: ['x'.repeat(70_000)] } }];
  for (const behaviour of unknown) {
    const one = await drafted();
    const from = it.gmail.calls.length;
    sendBehaves(t, behaviour);
    const about = JSON.stringify(behaviour);
    const answer = await it.run(you, 'mail_send', one.send);
    assert.equal(answer.result, 'outcome_unknown', about);
    assert.doesNotMatch(JSON.stringify(answer), /SENDPROVIDERMARK|redirect\.example|m-over-the-cap/);
    assert.equal(sends(from), 1, about);
    assert.deepEqual((await claims(one)).map((row) => [row.serial, row.state]), [[1, 'open']], about);
    // The draft is still in Drafts: not known for two minutes, and no new
    // tap sends inside them.
    assert.equal((await it.run(you, 'mail_send', one.send)).result, 'outcome_unknown', about);
    assert.equal(sends(from), 1, about);
  }
});

test('after Gmail shows the draft still unsent and two minutes have passed, the next tap opens a new claim: one send for each claim', async (t) => {
  const one = await drafted();
  const from = it.gmail.calls.length;
  sendBehaves(t, 'no_answer');
  assert.equal((await it.run(you, 'mail_send', one.send)).result, 'outcome_unknown');
  await pass(one, UNSENT_AFTER_MS + 1_000);
  // The tap that finds the claim open closes it from what Gmail shows, and
  // sends nothing itself.
  const closing = await it.run(you, 'mail_send', one.send);
  assert.deepEqual([closing.result, closing.reason], ['not_sent', 'still_in_drafts']);
  assert.match(closing.description, /still held the draft unsent two minutes or more/);
  assert.equal(sends(from), 1);
  // The owner's next tap is a new claim.
  it.gmailBehaves(() => 'answer');
  assert.equal((await it.run(you, 'mail_send', one.send)).result, 'sent');
  assert.equal(sends(from), 2);
  assert.deepEqual((await claims(one)).map((row) => [row.serial, row.state]), [[2, 'sent']]);
  assert.equal(one.box.sent.length, 1);
});

test('a draft still in Drafts with its Message-ID is never taken as sent: the Sent search asks for the label, and a copy outside Sent does not count', async (t) => {
  const one = await drafted();
  const from = it.gmail.calls.length;
  sendBehaves(t, 'no_answer');
  assert.equal((await it.run(you, 'mail_send', one.send)).result, 'outcome_unknown');
  const [claim] = await claims(one);
  // The pretend Gmail's search finds the draft's own copy by that Message-ID
  // when no label narrows it, as Gmail's search box would.
  const search = async (labels: string): Promise<{ messages?: { id: string }[] }> => {
    const answer = await it.gmail.send(new Request(`https://gmail.googleapis.com/gmail/v1/users/me/messages?q=${encodeURIComponent(`rfc822msgid:${claim!.message_id}`)}${labels}&includeSpamTrash=true`, { headers: { authorization: it.gmail.calls.at(-1)!.authorization! } }));
    return answer.json();
  };
  assert.deepEqual((await search('')).messages?.map((message) => message.id), [one.version]);
  assert.deepEqual((await search('&labelIds=SENT')).messages ?? [], []);
  // The draft is still there: the check answers not known, never sent.
  const where = { account: one.account, draft: one.draft };
  assert.equal((await it.run(you, 'send_status', where)).result, 'outcome_unknown');
  // The draft leaves Drafts while a copy with its Message-ID stays in the
  // mailbox outside Sent. That copy is not a sent mail.
  one.box.drafts.delete(one.draft);
  const asked = it.gmail.calls.length;
  const gone = await it.run(you, 'send_status', where);
  assert.equal(gone.result, 'draft_gone');
  assert.match(gone.description, /no longer in Drafts and was not found in Sent\. It has not been sent again\./);
  const find = new URL(it.gmail.calls[asked + 1]!.url);
  assert.deepEqual([find.searchParams.get('q'), find.searchParams.getAll('labelIds'), find.searchParams.get('includeSpamTrash')], [`rfc822msgid:${claim!.message_id}`, ['SENT'], 'true']);
  // Diligent cannot tell, so the claim stays open and listed, and a new tap
  // answers the same and sends nothing.
  assert.equal((await claims(one))[0]!.state, 'open');
  assert.equal(((await it.run(you, 'send_status', { account: one.account })).claims as unknown[]).length, 1);
  assert.equal((await it.run(you, 'mail_send', one.send)).result, 'draft_gone');
  await pass(one, UNSENT_AFTER_MS * 10);
  assert.equal((await it.run(you, 'send_status', where)).result, 'draft_gone');
  assert.equal(sends(from), 1);
  // A later check that finds the mail in Sent, in Trash included, says sent.
  one.box.add({ id: 'found-later', thread: 'found-thread', labels: ['SENT', 'TRASH'], at: Date.now(), headers: [{ name: 'Message-ID', value: claim!.message_id! }] });
  const later = await it.run(you, 'send_status', where);
  assert.deepEqual([later.result, later.message, later.thread], ['sent', 'found-later', 'found-thread']);
  assert.equal(sends(from), 1);
});

test('a check that cannot read Gmail closes nothing: the mailbox failure is named, and a tap still answers not known', async (t) => {
  const one = await drafted();
  const from = it.gmail.calls.length;
  sendBehaves(t, 'no_answer');
  assert.equal((await it.run(you, 'mail_send', one.send)).result, 'outcome_unknown');
  await pass(one, UNSENT_AFTER_MS * 2);
  const where = { account: one.account, draft: one.draft };
  for (const [behaviour, result] of [[{ status: 503 }, 'not_reachable'], [{ status: 429, headers: { 'retry-after': '30' } }, 'rate_limited'], ['no_answer', 'not_reachable'], [{ status: 200, body: { id: 'another-draft', message: { id: 'x' } } }, 'not_reachable']] as const) {
    it.gmailBehaves(() => behaviour);
    assert.equal((await it.run(you, 'send_status', where)).result, result);
    assert.equal((await it.run(you, 'mail_send', one.send)).result, 'outcome_unknown');
    assert.equal((await claims(one))[0]!.state, 'open');
  }
  // The draft is gone and Sent cannot be searched: still not known.
  one.box.drafts.delete(one.draft);
  it.gmailBehaves((request) => (new URL(request.url).pathname.endsWith('/messages') ? { status: 503 } : 'answer'));
  assert.equal((await it.run(you, 'send_status', where)).result, 'not_reachable');
  assert.equal((await claims(one))[0]!.state, 'open');
  // A mailbox that cannot be opened: the check names it, the tap answers not known.
  it.gmailBehaves(() => 'answer');
  assert.equal((await it.run(you, 'account_disconnect', { account: one.account })).result, 'disconnected');
  assert.equal((await it.run(you, 'send_status', where)).result, 'disconnected');
  assert.equal((await it.run(you, 'mail_send', one.send)).result, 'outcome_unknown');
  assert.equal(sends(from), 1);
});

test('the draft changed since the version given: nothing is claimed and nothing is sent', async () => {
  const one = await drafted();
  const changed = await it.run(you, 'draft_save', { ...mail, ...one.send, text: 'A later text' });
  assert.equal(changed.result, 'saved');
  const from = it.gmail.calls.length;
  const answer = await it.run(you, 'mail_send', one.send);
  assert.equal(answer.result, 'draft_changed');
  assert.deepEqual(calls(from), [`GET drafts/${one.draft} metadata`]);
  assert.equal(sends(from), 0);
  assert.deepEqual(await claims(one), []);
  // With the version the owner now sees, it is sent.
  assert.equal((await it.run(you, 'mail_send', { ...one.send, version: changed.version })).result, 'sent');
  assert.equal(sends(from), 1);
});

test('the draft is already gone: before the send nothing is claimed, and at the send Gmail refuses and the claim closes', async (t) => {
  const one = await drafted();
  assert.equal((await it.run(you, 'draft_discard', { account: one.account, draft: one.draft })).result, 'discarded');
  let from = it.gmail.calls.length;
  const answer = await it.run(you, 'mail_send', one.send);
  assert.equal(answer.result, 'gone');
  assert.deepEqual(calls(from), [`GET drafts/${one.draft} metadata`]);
  assert.deepEqual(await claims(one), []);

  // Gone between the read and the send: Gmail answers 404, which is its
  // refusal of this request. Nothing was sent by it, and nothing sends again.
  const late = await drafted();
  from = it.gmail.calls.length;
  sendBehaves(t, () => {
    late.box.drafts.delete(late.draft);
    return 'answer';
  });
  const refused = await it.run(you, 'mail_send', late.send);
  assert.deepEqual([refused.result, refused.reason], ['not_sent', 'gone']);
  assert.equal(sends(from), 1);
  assert.deepEqual(late.box.sent, []);
  assert.deepEqual((await claims(late)).map((row) => [row.state, row.reason]), [['not_sent', 'gone']]);
  assert.equal((await it.run(you, 'mail_send', late.send)).result, 'gone');
  assert.equal(sends(from), 1);
});

test('a refusal by Gmail closes the claim as not sent: a 4xx, a sending limit with its wait shown once, and an organisation policy', async (t) => {
  const cases = [
    [{ status: 400, body: { error: { message: 'SENDPROVIDERMARK' } } }, 'refused', undefined],
    [{ status: 401, body: {} }, 'refused', undefined],
    [{ status: 429, headers: { 'retry-after': '3600' }, body: { error: { message: 'User-rate limit exceeded (Mail sending) SENDPROVIDERMARK' } } }, 'rate_limited', 3600],
    [{ status: 403, body: { error: { errors: [{ reason: 'domainPolicy' }] } } }, 'domain_policy', undefined],
    [{ status: 403, body: { error: { errors: [{ reason: 'userRateLimitExceeded' }] } } }, 'rate_limited', null],
    [{ status: 404, body: {} }, 'gone', undefined],
  ] as const;
  for (const [behaviour, reason, wait] of cases) {
    const one = await drafted();
    const from = it.gmail.calls.length;
    sendBehaves(t, behaviour);
    const request = { ...one.send, request_id: `mail-send-refused-${reason}-${behaviour.status}` };
    const answer = await it.run(you, 'mail_send', request);
    assert.deepEqual([answer.result, answer.reason, answer.wait_seconds], ['not_sent', reason, wait], reason);
    assert.doesNotMatch(JSON.stringify(answer), /SENDPROVIDERMARK/);
    assert.deepEqual((await claims(one)).map((row) => [row.state, row.reason]), [['not_sent', reason]]);
    assert.deepEqual(one.box.sent, []);
    // The kept answer leaves the wait out, and the same request never sends again.
    const repeat = await it.run(you, 'mail_send', request);
    assert.deepEqual([repeat.result, repeat.reason, repeat.wait_seconds], ['not_sent', reason, undefined]);
    assert.equal(sends(from), 1);
    assert.equal((await it.run(you, 'send_status', { account: one.account, draft: one.draft })).reason, reason);
    // The draft is free again: it can be saved, and the owner's new tap sends it.
    it.gmailBehaves(() => 'answer');
    const saved = await it.run(you, 'draft_save', { ...mail, ...one.send, text: 'Shorter' });
    assert.equal(saved.result, 'saved');
    assert.equal((await it.run(you, 'mail_send', { ...one.send, version: saved.version })).result, 'sent');
    assert.equal(sends(from), 2);
    assert.deepEqual((await claims(one)).map((row) => [row.serial, row.state]), [[2, 'sent']]);
    assert.equal(one.box.sent.length, 1);
  }
});

test('a draft with no recipient or with a Bcc is not sent, and a draft Diligent did not write is sent without a Message-ID to look for', async (t) => {
  const empty = await drafted({ to: '', cc: '' });
  let from = it.gmail.calls.length;
  assert.equal((await it.run(you, 'mail_send', empty.send)).result, 'no_recipient');
  const hidden = await drafted();
  // A Bcc in any header of that name, whatever its case, an empty one before it included.
  hidden.box.drafts.get(hidden.draft)!.payload.headers.push({ name: 'Bcc', value: '' }, { name: 'bcc', value: 'send-bcc@send-address-mark.example' });
  const refused = await it.run(you, 'mail_send', hidden.send);
  assert.equal(refused.result, 'has_bcc');
  assert.doesNotMatch(JSON.stringify(refused), MARKS);
  assert.equal(sends(from), 0);
  assert.deepEqual([...(await claims(empty)), ...(await claims(hidden))], []);
  // Only Cc: it has a recipient.
  const copied = await drafted({ to: '' });
  assert.equal((await it.run(you, 'mail_send', copied.send)).result, 'sent');

  // A draft whose Message-ID is not one Diligent wrote: no word of it is
  // kept, so after a lost answer nothing can be looked for in Sent.
  const foreign = await drafted();
  const headers = foreign.box.drafts.get(foreign.draft)!.payload.headers;
  headers.find((header) => header.name.toLowerCase() === 'message-id')!.value = '<SENDFOREIGNMARK@mail.example>';
  from = it.gmail.calls.length;
  sendBehaves(t, 'late');
  assert.equal((await it.run(you, 'mail_send', foreign.send)).result, 'outcome_unknown');
  assert.equal((await claims(foreign))[0]!.message_id, null);
  const asked = it.gmail.calls.length;
  assert.equal((await it.run(you, 'send_status', { account: foreign.account, draft: foreign.draft })).result, 'draft_gone');
  assert.deepEqual(calls(asked), [`GET drafts/${foreign.draft} minimal`]);
  assert.equal(sends(from), 1);
});

test('an agent, a caller with no sign-in and a mailbox signed in only to read never reach Google for a send or its status', async () => {
  const one = await drafted();
  const readOnly = await it.connect(newSub(), undefined, `openid email ${GMAIL_READ}`);
  const from = it.sent();
  for (const [operation, fields] of [['mail_send', one.send], ['send_status', { account: one.account, draft: one.draft }], ['send_status', { account: one.account }]] as const) {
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
  assert.deepEqual((await it.run(you, 'send_status', { account: one.account })).claims, []);
  assert.equal((await it.run(you, 'send_status', { account: one.account, request_id: 'send-status-0001' })).result, 'invalid_input');
  assert.equal(it.sent(), from);
  assert.deepEqual(await claims(one), []);
});

test('the claim table has nowhere to put a word of a mail, and every send path leaves rows, kept answers and activity lines of IDs and result names only', async (t) => {
  // The table refuses anything that is not an ID, a state, a fixed reason or a time.
  const good = ['0123456789abcdef', 'r-1', 1, 'request-0001', 'v-1', null, 'open', null, new Date().toISOString(), null, null, null];
  const insert = (values: unknown[]) => it.database.prepare('INSERT INTO effects_send_claims (account, draft, serial, request_id, version, message_id, state, reason, claimed_at, closed_at, sent_message, sent_thread) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').bind(...values).run();
  const words = 'Dear SENDROWMARK, about the porch';
  for (const column of [0, 1, 3, 4, 5, 6, 7, 8, 9, 10, 11]) {
    const values = [...good];
    values[column] = words;
    // A closed row, so that only the words can be what is refused.
    if (column >= 9) { values[6] = 'sent'; values[9] = new Date().toISOString(); values[column] = words; }
    await assert.rejects(insert(values), /CHECK constraint failed|SQLITE_CONSTRAINT/, `column ${column}`);
  }
  await assert.rejects(insert([...good.slice(0, 5), '<someone-else@example.test>', ...good.slice(6)]), /CHECK constraint failed|SQLITE_CONSTRAINT/);

  // Each kind of path once, with marked words in the draft and in what Gmail answers.
  const mark = { error: { message: 'SENDPROVIDERMARK' }, message: 'SENDPROVIDERMARK' };
  for (const behaviour of ['answer', 'late', 'no_answer', { status: 400, body: mark }, { status: 503, body: mark }, { status: 200, body: mark }] as GmailBehaviour[]) {
    const one = await drafted();
    sendBehaves(t, behaviour);
    for (const operation of ['mail_send', 'mail_send', 'send_status', 'draft_save', 'draft_discard'] as const) {
      const answer = await it.run(you, operation, operation === 'draft_save' ? { ...mail, ...one.send } : operation === 'mail_send' ? one.send : { account: one.account, draft: one.draft });
      assert.doesNotMatch(JSON.stringify(answer), /SEND[A-Z]*MARK|send-address-mark/, `${operation} after ${JSON.stringify(behaviour)}`);
    }
    await pass(one, UNSENT_AFTER_MS * 2).catch(() => undefined);
    assert.doesNotMatch(JSON.stringify(await it.run(you, 'send_status', { account: one.account, draft: one.draft })), MARKS);
  }
  it.gmailBehaves(() => 'answer');
  const stopped = await drafted();
  const failure = await it.runOn(stoppingAt(isSentOutcome, false))(you, 'mail_send', stopped.send).catch((error: Error) => error);
  assert.ok(failure instanceof Error);
  assert.doesNotMatch(`${failure.message}\n${failure.stack}`, MARKS);
  // The whole database: the claims, the kept answers and the activity record.
  const all = await wholeDatabase(it.database);
  assert.doesNotMatch(all, /SEND[A-Z]*MARK|send-address-mark/);
  assert.match(all, /effects_send_claims\n\{/);
  const kept = await it.store.rows<{ answer: string }>("SELECT answer FROM operations_requests WHERE answer LIKE '%\"draft\"%'");
  const names = new Set(kept.flatMap(({ answer }) => Object.keys(JSON.parse(answer) as Record<string, unknown>)));
  assert.deepEqual([...names].sort(), ['description', 'draft', 'joined', 'message', 'reason', 'result', 'thread', 'version']);
  const lines = await it.store.rows<{ on_what: string | null; result: string }>("SELECT on_what, result FROM activity WHERE operation IN ('mail_send', 'draft_save', 'draft_discard')");
  assert.ok(lines.filter((line) => /^(sent|not_sent|outcome_unknown|draft_gone|send_open)$/.test(line.result)).length > 12);
  for (const line of lines) {
    assert.match(line.result, /^[a-z_]{1,40}$/);
    assert.match(line.on_what ?? 'account:0123456789abcdef', /^account:[0-9a-f]{16}$/);
  }
  // A status read leaves no line and keeps no answer.
  assert.deepEqual(await it.store.rows("SELECT 1 FROM activity WHERE operation = 'send_status'"), []);
});

test('nothing on the server sends by itself: the schedule, a start-up, a mail check, a status read and the draft operations leave an open claim and an unsent draft alone', async (t) => {
  const open = await drafted();
  const waiting = await drafted();
  const from = it.gmail.calls.length;
  sendBehaves(t, 'no_answer');
  assert.equal((await it.run(you, 'mail_send', open.send)).result, 'outcome_unknown');
  it.gmailBehaves(() => 'answer');
  assert.equal(sends(from), 1);
  await pass(open, UNSENT_AFTER_MS * 3);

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
    await it.run(you, 'draft_get', { account: one.account, draft: one.draft });
    await it.run(you, 'mail_list', { account: one.account, place: 'drafts' });
  }
  await it.run(you, 'send_status', { account: open.account, draft: open.draft });
  await it.run(you, 'draft_save', { ...mail, ...waiting.send, text: 'Still a draft' });
  assert.equal(sends(from), 1, 'no other send request reached Gmail');
  assert.deepEqual([open.box.sent, waiting.box.sent], [[], []]);
  assert.equal(waiting.box.drafts.size, 1);
  assert.deepEqual(await claims(waiting), []);

  // In the code: the schedule runs the mail check and nothing of effects, the
  // settings file names no queue, and effects holds no timer and no loop
  // around its one request.
  const code = async (file: string) => (await readFile(path.join(REPOSITORY, file), 'utf8')).split(/\r?\n/).filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line)).join('\n');
  const worker = await code('modules/host/src/worker.ts');
  const scheduled = worker.slice(worker.indexOf('async scheduled('), worker.indexOf('export default'));
  assert.ok(scheduled.includes('await scheduledMailCheck(store, connections, new Date(controller.scheduledTime));'));
  assert.doesNotMatch(scheduled, /door|partsWork|effects|mail_send|sendWork/);
  assert.doesNotMatch(worker, /\bqueue\s*\(|waitUntil|alarm\s*\(/);
  assert.doesNotMatch(await readFile(path.join(REPOSITORY, 'wrangler.jsonc'), 'utf8'), /"queues"|"durable_objects"|"workflows"/);
  const send = await code('modules/effects/src/send.ts');
  assert.doesNotMatch(send, /setTimeout|setInterval|waitUntil|\bretry|\bfor\s*\(|\bwhile\s*\(|\.forEach\(/i);
  assert.equal(send.split('.ask({ call:').length - 1, 4, 'the draft read, the send, and the two reads of a check');
  for (const part of ['sources', 'sorting', 'brief', 'links', 'people', 'access', 'store', 'connections', 'operations', 'host', 'mcp', 'cli']) {
    const folder = path.join(REPOSITORY, 'modules', part, 'src');
    for (const name of await (await import('node:fs/promises')).readdir(folder)) {
      const source = await code(`modules/${part}/src/${name}`);
      assert.equal(/sendWork|effects\/src\/send/.test(source), part === 'host' && name === 'parts.ts' || part === 'operations' && name === 'list.ts', `${part}/src/${name}`);
    }
  }
});

test('one send fits the outgoing and database budgets: three requests to Google and few queries', async (t) => {
  const one = await drafted();
  const counted = await it.counted('mail_send', one.send);
  assert.equal(counted.answer.result, 'sent');
  assert.equal(counted.requests, 3, 'the renewal, the read of the draft and the send');
  assert.ok(counted.queries <= 15, `${counted.queries} queries`);
  const status = await it.counted('send_status', { account: one.account, draft: one.draft });
  assert.equal(status.answer.result, 'sent');
  assert.equal(status.requests, 0);
  t.diagnostic(`mail_send: ${counted.requests} Google requests, ${counted.queries} D1 queries; send_status of a closed claim: ${status.requests} Google requests, ${status.queries} D1 queries`);
});
