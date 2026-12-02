// Reading a message through, and opening the original, with the parts opened
// in this process over a test install's database, the real Gmail reader and
// the real Gmail client, against the pretend Google and the pretend Gmail. A
// test can hold one request while another call lands. Nothing is sent
// anywhere: the pretend Google and Gmail are functions.
import assert from 'node:assert/strict';
import { after, afterEach, before, test } from 'node:test';
import { inspect } from 'node:util';
import type { Answer } from '../../../contracts/operation.ts';
import type { Reading, SourceMessage } from '../../../contracts/source-message.ts';
import { WORDS, readableOf } from '../../connections/test/helpers/pretend-gmail.ts';
import type { BodyShape, GmailBehaviour, PretendWords } from '../../connections/test/helpers/pretend-gmail.ts';
import type { Store } from '../../store/src/store.ts';
import { gmailReader } from '../src/reader.ts';
import { hoursAgo, mailSetUp, newSub, sorter, you } from './helpers/mail-install.ts';
import type { MailSetup } from './helpers/mail-install.ts';
import { wholeDatabase } from './helpers/pretend-mailbox.ts';

let it: MailSetup;
// Every answer of this file but the hand-overs that handed words over, which
// carry a mail's words to the agent that asked, for the search at the end. A
// hand-over that handed nothing over, as when every read failed, is kept.
const answers: Answer[] = [];
const logged: string[] = [];
const kinds = ['log', 'info', 'warn', 'error', 'debug'] as const;
const kept = new Map(kinds.map((kind) => [kind, console[kind]]));

// What one console call was given, written out whole: a text as it is, and
// anything else with every field, hidden ones and an error's own included, at
// any depth. So a word inside a logged object or error is found too.
function written(parts: readonly unknown[]): string {
  return parts.map((part) => (typeof part === 'string' ? part : inspect(part, { depth: null, showHidden: true, maxArrayLength: null, maxStringLength: null, breakLength: Infinity }))).join(' ');
}

// The text of an error Gmail gives when the second read of a message too
// large to read whole fails, for the search at the end.
const FALLBACK_ERROR = 'PRETENDFALLBACKERRORMARK';

before(async () => {
  // Tests here hold an answer while other calls land, and let it go when
  // those have landed, whatever the time: the wait on a request to Google is
  // ten minutes, so no held request runs out of time on a slow machine before
  // the test lets it go. The one case that needs the wait to run out has an
  // install of its own, with a short one.
  it = await mailSetUp({ waitMs: 600_000 });
  for (const kind of kinds) {
    console[kind] = (...parts: unknown[]) => void logged.push(written(parts));
  }
});

after(async () => {
  for (const kind of kinds) {
    console[kind] = kept.get(kind)!;
  }
  await it?.close();
});

async function call(caller: typeof you, operation: string, input: Record<string, unknown> = {}): Promise<Answer> {
  const answer = await it.run(caller, operation, input);
  if (operation !== 'sort_next') {
    answers.push(answer);
  }
  return answer;
}

type Handed = { id: string; provider_id: string; account: string; words?: PretendWords };

// Connects a new pretend mailbox holding these messages, and checks its mail
// until all of it is noticed. Returns this install's ID for the mailbox and
// the pretend account's lasting ID.
async function mailbox(messages: readonly { id: string; body?: BodyShape; words?: PretendWords; says?: string; labels?: string[]; snippet?: boolean }[]): Promise<{ account: string; sub: string }> {
  const sub = newSub();
  const box = it.gmail.mailbox(sub);
  messages.forEach((message, index) => box.add({ ...message, at: hoursAgo(2 + index) }));
  const account = await it.connect(sub);
  for (let times = 0; times < 6; times += 1) {
    await call(you, 'mail_check', { account });
    await it.passReachEnds();
    const status = (await call(you, 'sort_status')).accounts as { account: string; waiting: number; look_back: unknown; last_mail_attempt: { complete: boolean } | null }[];
    const mine = status.find((one) => one.account === account);
    if (mine?.look_back === null && mine.last_mail_attempt?.complete === true) {
      return { account, sub };
    }
  }
  throw new Error('The look back did not reach its end.');
}

async function row(account: string, providerId: string): Promise<SourceMessage & { id: string }> {
  const found = (await it.database.prepare('SELECT * FROM sources_messages WHERE account = ? AND provider_id = ?').bind(account, providerId).all<Record<string, unknown>>()).results[0];
  assert.ok(found, `the message ${providerId} was noticed`);
  return { ...found, hints: JSON.parse(String(found.hints)) } as SourceMessage & { id: string };
}

async function start(): Promise<string> {
  const started = await call(sorter, 'sort_start');
  assert.equal(started.result, 'started', JSON.stringify(started));
  return (started.run as { id: string }).id;
}

// After each test, whatever it left: Gmail and Google answer as they would
// again, a run still open is ended by the caller that owns it, and every
// message still waiting is given an outcome. A test
// here ends its run and sorts what it noticed, so this changes nothing after
// one that passed; after one that failed part way, its failure stays its own
// and is not every later test's too.
afterEach(async () => {
  // A test that failed while it held an answer lets it go here, at once, and
  // its call on the way is let finish, so the next test starts clean.
  for (const release of stillHeld) {
    release(UNAVAILABLE);
  }
  stillHeld.clear();
  await Promise.allSettled([...onTheirWay]);
  onTheirWay.clear();
  it.gmailBehaves(() => 'answer');
  it.tokenBehaves(() => 'answer');
  const open = (await it.run(you, 'sort_status')).run as { id: string; by: string } | null;
  if (open !== null) {
    await it.run(open.by === 'you' ? you : sorter, 'sort_stop', { run: open.id });
  }
  await it.database
    .prepare("UPDATE sources_messages SET outcome = 'no_action', reason = 'Left waiting by a test before.', outcome_by = 'diligent', outcome_at = ?, run = '0000000000000000' WHERE outcome IS NULL")
    .bind(new Date().toISOString())
    .run();
});

// Records every handed message as no action, and finishes the run.
async function finish(run: string, handed: readonly Handed[]): Promise<Answer> {
  for (const message of handed) {
    assert.equal((await call(sorter, 'sort_record', { run, message: message.id, outcome: 'no_action' })).result, 'recorded');
  }
  assert.equal((await it.run(sorter, 'sort_next', { run })).result, 'none_left');
  return call(sorter, 'sort_finish', { run });
}

// Every held answer's release, and every call that may be waiting on one,
// for the cleanup after each test.
const stillHeld = new Set<(with_: GmailBehaviour) => void>();
const onTheirWay = new Set<Promise<unknown>>();
const UNAVAILABLE: GmailBehaviour = { status: 503 };

// A call that may wait on a held answer, kept for the cleanup.
function onItsWay<T>(promise: Promise<T>): Promise<T> {
  onTheirWay.add(promise);
  return promise;
}

// Holds the next Gmail request that `matches`, and answers every other. The
// promise `seen` settles when it arrives; `release` answers it.
function hold(matches: (url: URL) => boolean): { seen: Promise<void>; release(with_: GmailBehaviour): void } {
  let arrived!: () => void;
  let answer!: (behaviour: GmailBehaviour) => void;
  const seen = new Promise<void>((resolve) => (arrived = resolve));
  const held = new Promise<GmailBehaviour>((resolve) => (answer = resolve));
  stillHeld.add(answer);
  let once = false;
  it.gmailBehaves((_, url) => {
    if (!once && matches(url)) {
      once = true;
      arrived();
      return held;
    }
    return 'answer';
  });
  return {
    seen,
    release(with_) {
      answer(with_);
      it.gmailBehaves(() => 'answer');
    },
  };
}

const NOT_FOUND: GmailBehaviour = { status: 404, body: { error: { code: 404, message: 'Requested entity was not found.', errors: [{ reason: 'notFound' }] } } };

const words = (subject: string, body: string): PretendWords => ({ sender: `Marta Quill <marta@${WORDS.sender}>`, subject: `${subject} ${WORDS.subject}`, body });

test("read through: a full sort at full hands the agent each message's sender, subject and body by the body's rule, and a mail too large stops nothing else", async () => {
  const long = 'Order 40 sheets of plywood. '.repeat(250);
  const { account } = await mailbox([
    { id: 'rdplain', body: 'plain', words: words('Gutter quote', `The gutter quote is attached. ${WORDS.body}`) },
    { id: 'rdboth', body: 'both', words: words('Deck boards', `The deck boards arrive on Monday. ${WORDS.body}`) },
    { id: 'rdhtml', body: 'html', words: words('Gate code', 'Bring the ladder.\n\nThe gate code is 4471.') },
    { id: 'rdnone', body: 'neither', words: words('Photo of the shed', 'No words at all.') },
    { id: 'rdlatin', body: 'latin1', words: words('Livraison', 'Café crème, à côté du dépôt.') },
    { id: 'rdlong', body: 'plain', words: words('Plywood order', long) },
    { id: 'rdhuge', body: 'huge', words: words('Price list', 'The price list is below.'), says: "Here's the price list you asked for, with this year's rates." },
    // Read from less with its headers alone: Gmail does not promise a snippet.
    { id: 'rdbare', body: 'huge', words: words('Tile order', 'The tile order is below.'), snippet: false },
  ]);
  const run = await start();
  const next = await it.run(sorter, 'sort_next', { run });
  assert.equal(next.result, 'messages');
  assert.deepEqual([next.gone, next.left], [[], []]);
  const handed = new Map((next.messages as Handed[]).map((message) => [message.provider_id, message]));
  const sender = `Marta Quill <marta@${WORDS.sender}>`;
  const expected: Record<string, PretendWords> = {
    rdplain: { sender, subject: `Gutter quote ${WORDS.subject}`, body: `The gutter quote is attached. ${WORDS.body}` },
    rdboth: { sender, subject: `Deck boards ${WORDS.subject}`, body: `The deck boards arrive on Monday. ${WORDS.body}` },
    rdhtml: { sender, subject: `Gate code ${WORDS.subject}`, body: 'Bring the ladder.\n\nThe gate code is 4471.\n\nSeen in the HTML part only.' },
    rdnone: { sender, subject: `Photo of the shed ${WORDS.subject}`, body: '' },
    rdlatin: { sender, subject: `Livraison ${WORDS.subject}`, body: 'Café crème, à côté du dépôt.' },
    rdlong: { sender, subject: `Plywood order ${WORDS.subject}`, body: 'Order 40 sheets of plywood. '.repeat(214) + 'Order 40' },
    rdhuge: { sender, subject: `Price list ${WORDS.subject}`, body: `Here's the price list you asked for, with this year's rates. ${WORDS.snippet}` },
    rdbare: { sender, subject: `Tile order ${WORDS.subject}`, body: '' },
  };
  assert.deepEqual(Object.fromEntries([...handed].map(([id, message]) => [id, message.words])), expected);
  for (const message of handed.values()) {
    assert.equal(message.account, account);
  }
  // Every marker reached the program's client, in Gmail's answers: the
  // sender, subject, body, snippet, HTML and the attachment's name.
  const received = it.gmail.answered.map(readableOf).join('\n');
  for (const [kind, marker] of Object.entries(WORDS).filter(([kind]) => kind !== 'address')) {
    assert.ok(received.includes(marker), `the ${kind} reached the client`);
  }
  // Every message ends with one outcome, and the receipt is complete.
  const receipt = (await finish(run, [...handed.values()])).receipt as { complete: boolean; accounts: { account: string; offered: number; no_action: number }[] };
  assert.equal(receipt.complete, true);
  assert.deepEqual(receipt.accounts.map(({ account: one, offered, no_action }) => [one, offered, no_action]), [[account, 8, 8]]);
});

test('a waiting message deleted in Gmail is recorded gone and the run goes on; no answer, a rate limit, a refused set-up and a rejected sign-in each read as their own name and mark nothing gone', async () => {
  const { account, sub } = await mailbox([{ id: 'gnkeep1' }, { id: 'gngone' }, { id: 'gnkeep2' }]);
  it.gmail.mailbox(sub).remove('gngone');
  const run = await start();
  const next = await it.run(sorter, 'sort_next', { run });
  const gone = await row(account, 'gngone');
  assert.deepEqual(next.gone, [gone.id]);
  assert.deepEqual((next.messages as Handed[]).map((message) => message.provider_id).sort(), ['gnkeep1', 'gnkeep2']);
  assert.deepEqual([gone.reachable, gone.outcome, gone.reason, gone.outcome_by], ['gone', 'no_action', 'gone before sorting', 'diligent']);
  await finish(run, next.messages as Handed[]);

  // Each failure in a run of its own, on one waiting message.
  const failing = await mailbox([{ id: 'fl0001' }]);
  const message = await row(failing.account, 'fl0001');
  // A refusal whose body is over the limit of a whole message.
  const oversized = (status: number, headers: Record<string, string> = {}): GmailBehaviour => ({ status, headers, body: { error: { code: status, message: 'x'.repeat(300_000) } } });
  const cases: { name: string; gmail?: GmailBehaviour; token?: 'reject' | 'reject_setup'; why: string; wait?: number }[] = [
    { name: 'a failure on Gmail side', gmail: { status: 503 }, why: 'not_reachable' },
    { name: 'a rate limit', gmail: { status: 429, headers: { 'retry-after': '30' } }, why: 'rate_limited' },
    { name: 'a failure on Gmail side, its body over the limit', gmail: oversized(503), why: 'not_reachable' },
    { name: 'a rate limit, its body over the limit', gmail: oversized(429, { 'retry-after': '30' }), why: 'rate_limited' },
    { name: 'a refused set-up', token: 'reject_setup', why: 'not_reachable' },
    { name: 'a rejected sign-in', token: 'reject', why: 'needs_sign_in' },
  ];
  const metadataAsked = () => it.gmail.requests.filter((request) => request.url.includes('format=metadata')).length;
  for (const one of cases) {
    it.gmailBehaves((_, url) => (one.gmail !== undefined && url.pathname.endsWith('/messages/fl0001') ? one.gmail : 'answer'));
    it.tokenBehaves(() => one.token ?? 'answer');
    const failRun = await start();
    const metadataBefore = metadataAsked();
    const failed = await it.run(sorter, 'sort_next', { run: failRun });
    answers.push(failed);
    assert.deepEqual([failed.messages, failed.gone, failed.left], [[], [], [{ message: message.id, account: failing.account, why: one.why }]], one.name);
    // A refusal, however large, is never read from less.
    assert.equal(metadataAsked(), metadataBefore, one.name);
    // Opening the original finds it could not be asked, and marks nothing.
    assert.equal((await call(you, 'source_open', { message: message.id })).result, 'not_reachable', one.name);
    assert.equal((await call(you, 'sort_stop', { run: failRun })).result, 'receipt');
    const now = await row(failing.account, 'fl0001');
    assert.deepEqual([now.reachable, now.outcome], ['yes', null], one.name);
  }
  it.gmailBehaves(() => 'answer');
  it.tokenBehaves(() => 'answer');
  // Only the rejection of the sign-in changed the mailbox's lasting state.
  const accounts = (await call(you, 'account_list')).accounts as { id: string; state: string }[];
  assert.equal(accounts.find((one) => one.id === failing.account)!.state, 'needs-sign-in');
  assert.equal(accounts.find((one) => one.id === account)!.state, 'connected');
  // Signed in again, the message is read and sorted.
  assert.equal(await it.connect(failing.sub), failing.account);
  const again = await start();
  const read = await it.run(sorter, 'sort_next', { run: again });
  assert.deepEqual((read.messages as Handed[]).map((one) => one.provider_id), ['fl0001']);
  await finish(again, read.messages as Handed[]);
});

test('Gmail that does not answer reads not_reachable once the wait has run out, is never read from less, and marks nothing gone', async () => {
  // An install of its own, whose wait on a request to Google is short.
  const shared = it;
  it = await mailSetUp({ waitMs: 300 });
  try {
    const failing = await mailbox([{ id: 'fl0001' }]);
    const message = await row(failing.account, 'fl0001');
    it.gmailBehaves((_, url) => (url.pathname.endsWith('/messages/fl0001') ? 'no_answer' : 'answer'));
    const metadataBefore = it.gmail.requests.filter((request) => request.url.includes('format=metadata')).length;
    const run = await start();
    const failed = await it.run(sorter, 'sort_next', { run });
    answers.push(failed);
    assert.deepEqual([failed.messages, failed.gone, failed.left], [[], [], [{ message: message.id, account: failing.account, why: 'not_reachable' }]]);
    assert.equal(it.gmail.requests.filter((request) => request.url.includes('format=metadata')).length, metadataBefore);
    assert.equal((await call(you, 'source_open', { message: message.id })).result, 'not_reachable');
    assert.equal((await call(sorter, 'sort_stop', { run })).result, 'receipt');
    const now = await row(failing.account, 'fl0001');
    assert.deepEqual([now.reachable, now.outcome], ['yes', null]);
    it.gmailBehaves(() => 'answer');
  } finally {
    await it.close();
    it = shared;
  }
});

test('a message too large to read whole whose second read fails reads as that failure, with its wait, and nothing of the failure is kept', async () => {
  const { account } = await mailbox([{ id: 'flbig1', body: 'huge' }]);
  const message = await row(account, 'flbig1');
  const marked = (status: number, headers: Record<string, string> = {}): GmailBehaviour => ({
    status,
    headers,
    body: { error: { code: status, message: `${FALLBACK_ERROR} for flbig1`, errors: [{ reason: FALLBACK_ERROR, message: FALLBACK_ERROR }] } },
  });
  for (const [failure, why] of [
    [marked(503), 'not_reachable'],
    [marked(429, { 'retry-after': '30' }), 'rate_limited'],
  ] as const) {
    it.gmailBehaves((_, url) => (url.searchParams.get('format') === 'metadata' ? failure : 'answer'));
    const sentBefore = it.gmail.requests.length;
    const run = await start();
    const failed = await it.run(sorter, 'sort_next', { run });
    answers.push(failed);
    assert.deepEqual([failed.messages, failed.gone, failed.left], [[], [], [{ message: message.id, account, why }]], why);
    // Nothing of Gmail's marked failure is in any field of the answer.
    assert.equal(JSON.stringify(failed).includes(FALLBACK_ERROR), false, why);
    // The whole message was asked for, and then the second read, which was
    // answered with the marked failure.
    assert.deepEqual(
      it.gmail.requests.slice(sentBefore).map((request) => new URL(request.url).searchParams.get('format')),
      ['full', 'metadata'],
      why,
    );
    assert.equal((await call(sorter, 'sort_stop', { run })).result, 'receipt');
    const now = await row(account, 'flbig1');
    assert.deepEqual([now.reachable, now.outcome], ['yes', null], why);
  }
  it.gmailBehaves(() => 'answer');
  const run = await start();
  const next = await it.run(sorter, 'sort_next', { run });
  assert.deepEqual((next.messages as Handed[]).map((one) => one.provider_id), ['flbig1']);
  await finish(run, next.messages as Handed[]);
});

test('source_open: the address for a message that is there, gone for one that is not and marked so, not_reachable when Gmail cannot be asked, unknown_message, and the handover rule', async () => {
  const { account, sub } = await mailbox([{ id: 'opn0001', words: words('Porch steps', `Could you send the measurements? ${WORDS.body}`) }, { id: 'opn0003' }]);
  const linked = await row(account, 'opn0001');
  const other = await row(account, 'opn0003');
  const run = await start();
  const next = await it.run(sorter, 'sort_next', { run });
  assert.equal((next.messages as Handed[]).length, 2);
  const record = await call(sorter, 'sort_record', {
    run,
    message: linked.id,
    outcome: 'linked',
    title: 'Measurements for the porch steps',
    kind: 'reply',
    lane: 'work',
    summary: 'Asked for the porch step measurements.',
    quote: 'Could you send the measurements?',
    sender: 'Marta Quill',
  });
  assert.equal(record.result, 'recorded');
  const matter = (record.matter as { id: string }).id;
  await finish(run, (next.messages as Handed[]).filter((message) => message.id !== linked.id));
  const before = await call(you, 'matter_get', { matter });
  assert.equal((before.messages as { reachable: string }[])[0]!.reachable, 'yes');

  // There: the address, built from the mailbox's address and Gmail's ID only.
  const there = await call(you, 'source_open', { message: linked.id });
  assert.deepEqual([there.result, there.address], ['open_this', `https://mail.google.com/mail/?authuser=box${sub.slice(-6)}%40harbour-joinery.example#all/opn0001`]);
  for (const word of [...Object.values(WORDS), 'Marta', 'Porch', 'measurements']) {
    assert.equal(String(there.address).includes(word), false, `the address holds ${word}`);
  }
  assert.deepEqual(await call(sorter, 'source_open', { message: linked.id }), there);
  assert.equal((await call(you, 'settings_set', { handover_level: 'reference' })).result, 'changed');
  const asked = it.gmail.calls.length;
  assert.equal((await call(sorter, 'source_open', { message: linked.id })).result, 'reference_level');
  assert.equal(it.gmail.calls.length - asked, 0);
  assert.deepEqual(await call(you, 'source_open', { message: linked.id }), there);
  assert.equal((await call(you, 'source_open', { message: 'ffffffffffffffff' })).result, 'unknown_message');
  // Gmail failing: not reachable, and nothing is marked.
  it.gmailBehaves((_, url) => (url.pathname.endsWith('/messages/opn0003') ? { status: 500 } : 'answer'));
  assert.equal((await call(you, 'source_open', { message: other.id })).result, 'not_reachable');
  it.gmailBehaves(() => 'answer');
  assert.equal((await row(account, 'opn0003')).reachable, 'yes');

  // Deleted in Gmail: gone, marked gone, and the matter stays as it was, with
  // its summary, quote and history, its message now saying it is gone.
  it.gmail.mailbox(sub).remove('opn0001');
  const gone = await call(you, 'source_open', { message: linked.id });
  assert.equal(gone.result, 'gone');
  const marked = await row(account, 'opn0001');
  assert.deepEqual([marked.reachable, marked.outcome], ['gone', 'linked']);
  const afterwards = await call(you, 'matter_get', { matter });
  const beforeMessages = before.messages as Record<string, unknown>[];
  assert.deepEqual(afterwards.messages, [{ ...beforeMessages[0], reachable: 'gone' }]);
  assert.deepEqual([afterwards.matter, afterwards.history, afterwards.people], [before.matter, before.history, before.people]);
  // Gone is final: asked again, it answers gone with no request to Google.
  const sent = it.sent();
  assert.equal((await call(you, 'source_open', { message: linked.id })).result, 'gone');
  assert.equal(it.sent(), sent);
  // A read leaves no activity line, and keeps no answer: it takes no request ID.
  const activity = JSON.stringify(await call(you, 'activity_list', { limit: 200 }));
  assert.equal(activity.includes('source_open'), false);
  assert.equal((await call(you, 'source_open', { message: linked.id, request_id: crypto.randomUUID() })).result, 'invalid_input');
});

test('at reference, a full sort makes no request to Gmail from anything an agent started', async () => {
  const { account } = await mailbox([{ id: 'ref0001' }, { id: 'ref0002' }]);
  assert.equal((await call(you, 'settings_set', { handover_level: 'reference' })).result, 'changed');
  try {
    const sent = it.sent();
    const run = await start();
    const next = await it.run(sorter, 'sort_next', { run });
    const handed = next.messages as Handed[];
    assert.deepEqual(handed.map((message) => [message.account, message.words]), [[account, undefined], [account, undefined]]);
    await finish(run, handed);
    assert.equal(it.sent(), sent, 'no request to Google or Gmail');
  } finally {
    assert.equal((await call(you, 'settings_set', { handover_level: 'full' })).result, 'changed');
  }
});

test('a source_open racing a disconnect changes nothing of the connection and stores nothing', async () => {
  const { account, sub } = await mailbox([{ id: 'rcd0001' }]);
  const message = await row(account, 'rcd0001');
  it.gmail.mailbox(sub).remove('rcd0001');
  const held = hold((url) => url.pathname.endsWith('/messages/rcd0001'));
  const opening = onItsWay(call(you, 'source_open', { message: message.id }));
  await held.seen;
  assert.equal((await call(you, 'account_disconnect', { account })).result, 'disconnected');
  const disconnected = (await it.database.prepare('SELECT * FROM connections_accounts WHERE id = ?').bind(account).all()).results;
  held.release(NOT_FOUND);
  // The gone it found is not written against the disconnect: made again, the
  // call finds the mailbox disconnected.
  assert.equal((await opening).result, 'not_reachable');
  assert.deepEqual([(await row(account, 'rcd0001')).reachable], ['yes']);
  assert.deepEqual((await it.database.prepare('SELECT * FROM connections_accounts WHERE id = ?').bind(account).all()).results, disconnected);
  // Signed in again, the next sort finds it gone, so nothing waits for the next test.
  assert.equal(await it.connect(sub), account);
  const run = await start();
  const next = await it.run(sorter, 'sort_next', { run });
  assert.deepEqual([next.messages, next.gone], [[], [message.id]]);
  assert.equal((await call(sorter, 'sort_finish', { run })).result, 'receipt');
});

test('a read racing a sign-in again changes nothing of the connection and stores nothing against it', async () => {
  const { account, sub } = await mailbox([{ id: 'rcs0001' }]);
  const run = await start();
  const held = hold((url) => url.pathname.endsWith('/messages/rcs0001'));
  const handing = onItsWay(it.run(sorter, 'sort_next', { run }));
  await held.seen;
  assert.equal(await it.connect(sub), account, 'signed in again');
  const signedIn = (await it.database.prepare('SELECT * FROM connections_accounts WHERE id = ?').bind(account).all()).results;
  held.release('answer');
  const next = await handing;
  // The reading already on its way is handed to the agent that asked.
  assert.deepEqual((next.messages as Handed[]).map((message) => message.provider_id), ['rcs0001']);
  assert.deepEqual((await it.database.prepare('SELECT * FROM connections_accounts WHERE id = ?').bind(account).all()).results, signedIn);
  await finish(run, next.messages as Handed[]);
});

test('a hand-over made again after a clash opens its mailbox afresh: after a disconnect it sends Gmail no new request with the old sign-in', async () => {
  // Eleven messages, the oldest first: a hand-over takes ten of them.
  const ids = Array.from({ length: 11 }, (_, index) => `dsc${String(index).padStart(2, '0')}`);
  const { account, sub } = await mailbox(ids.map((id) => ({ id })));
  const oldest = ids.at(-1)!;
  const run = await start();
  const first = await it.run(sorter, 'sort_next', { run });
  assert.equal((first.messages as Handed[]).length, 10);
  const recorded = (first.messages as Handed[]).find((message) => message.provider_id === oldest)!;
  // The same ten are handed again. While the oldest is being read, the
  // mailbox is disconnected and the oldest is recorded, so the hand-over
  // clashes and is made again, over the next ten, the newest among them.
  const held = hold((url) => url.pathname.endsWith(`/messages/${oldest}`));
  const handing = onItsWay(it.run(sorter, 'sort_next', { run }));
  await held.seen;
  assert.equal((await call(you, 'account_disconnect', { account })).result, 'disconnected');
  assert.equal((await call(sorter, 'sort_record', { run, message: recorded.id, outcome: 'no_action' })).result, 'recorded');
  const sentBefore = it.gmail.requests.length;
  held.release('answer');
  const next = await handing;
  // The second pass found the mailbox disconnected: not one request more,
  // for the newest message or any other.
  assert.deepEqual(it.gmail.requests.slice(sentBefore).map((request) => request.url), []);
  assert.deepEqual([next.messages, next.gone], [[], []]);
  assert.deepEqual(
    (next.left as { why: string }[]).map((one) => one.why),
    Array.from({ length: 10 }, () => 'not_reachable'),
  );
  // Signed in again, the rest are sorted, so nothing waits for the next test.
  assert.equal((await call(sorter, 'sort_stop', { run })).result, 'receipt');
  assert.equal(await it.connect(sub), account);
  const again = await start();
  const rest = await it.run(sorter, 'sort_next', { run: again });
  assert.equal((rest.messages as Handed[]).length, 10);
  await finish(again, rest.messages as Handed[]);
});

test('two hand-overs in one request at once, as one batch of tool calls carries them: after a clash and a disconnect, the one made again sends Gmail no request with the old sign-in while the other still reads', async () => {
  // Three messages, the oldest last.
  const ids = ['cct00', 'cct01', 'cct02'];
  const oldest = 'cct02';
  const { account, sub } = await mailbox(ids.map((id) => ({ id })));
  const run = await start();
  const first = await it.run(sorter, 'sort_next', { run });
  assert.equal((first.messages as Handed[]).length, 3);
  const recorded = (first.messages as Handed[]).find((message) => message.provider_id === oldest)!;
  // The next two whole reads of the oldest are held: the first tool call's,
  // then the second's.
  const gate = () => {
    let arrive!: () => void;
    let release!: (with_: GmailBehaviour) => void;
    const seen = new Promise<void>((resolve) => (arrive = resolve));
    const answer = new Promise<GmailBehaviour>((resolve) => (release = resolve));
    stillHeld.add(release);
    return { seen, arrive, answer, release };
  };
  const gates = [gate(), gate()];
  let held = 0;
  it.gmailBehaves((_, url) => {
    if (held < gates.length && url.pathname.endsWith(`/messages/${oldest}`) && url.searchParams.get('format') === 'full') {
      const one = gates[held]!;
      held += 1;
      one.arrive();
      return one.answer;
    }
    return 'answer';
  });
  // Both calls go through the parts of one request: one door, one reader.
  const request = it.request();
  const stillReading = onItsWay(request(sorter, 'sort_next', { run }));
  await gates[0]!.seen;
  const madeAgain = onItsWay(request(sorter, 'sort_next', { run }));
  await gates[1]!.seen;
  // While both read, the mailbox is disconnected and the oldest recorded.
  assert.equal((await call(you, 'account_disconnect', { account })).result, 'disconnected');
  assert.equal((await call(sorter, 'sort_record', { run, message: recorded.id, outcome: 'no_action' })).result, 'recorded');
  const sentBefore = it.gmail.requests.length;
  // The second call's landing clashes and it is made again, while the first
  // call's read is still on its way: its pass finds the mailbox disconnected.
  gates[1]!.release('answer');
  const again = await madeAgain;
  assert.deepEqual(it.gmail.requests.slice(sentBefore).map((one) => one.url), []);
  assert.deepEqual([again.messages, again.gone], [[], []]);
  assert.deepEqual((again.left as { why: string }[]).map((one) => one.why), ['not_reachable', 'not_reachable']);
  // The first call's read on its way finishes, and its landing clashes too.
  // Made again, it finds the account noted as unread by the second, so it
  // reads nothing either.
  gates[0]!.release('answer');
  it.gmailBehaves(() => 'answer');
  const read = await stillReading;
  assert.deepEqual(it.gmail.requests.slice(sentBefore).map((one) => one.url), []);
  assert.deepEqual([read.result, read.unread_accounts], ['none_left', [account]]);
  // Signed in again, the rest are sorted, so nothing waits for the next test.
  assert.equal((await call(sorter, 'sort_stop', { run })).result, 'receipt');
  assert.equal(await it.connect(sub), account);
  const later = await start();
  const rest = await it.run(sorter, 'sort_next', { run: later });
  assert.equal((rest.messages as Handed[]).length, 2);
  await finish(later, rest.messages as Handed[]);
});

test('a message found gone by source_open and by a sort, either first, has its gone mark written once and its outcome and history once', async () => {
  const { account, sub } = await mailbox([{ id: 'twg0001' }, { id: 'twg0002' }]);
  const first = await row(account, 'twg0001');
  const second = await row(account, 'twg0002');
  it.gmail.mailbox(sub).remove('twg0001');
  it.gmail.mailbox(sub).remove('twg0002');
  // Every statement that writes the mark is counted, by a test's own trigger,
  // whether it changes the value or writes it again.
  await it.database.prepare('CREATE TABLE test_gone_marks (message TEXT NOT NULL)').run();
  await it.database
    .prepare("CREATE TRIGGER test_gone_marks AFTER UPDATE OF reachable ON sources_messages WHEN NEW.reachable = 'gone' BEGIN INSERT INTO test_gone_marks (message) VALUES (NEW.id); END")
    .run();
  try {
    // source_open first: it marks the first gone. The sort finds both gone,
    // and marks only the second.
    assert.equal((await call(you, 'source_open', { message: first.id })).result, 'gone');
    // Then source_open again, for the second, its question to Gmail held
    // until the sort has recorded it gone: its mark finds it marked.
    const held = hold((url) => url.pathname.endsWith('/messages/twg0002'));
    const opening = onItsWay(call(you, 'source_open', { message: second.id }));
    await held.seen;
    const run = await start();
    const next = await it.run(sorter, 'sort_next', { run });
    assert.deepEqual([next.messages, [...(next.gone as string[])].sort()], [[], [first.id, second.id].sort()]);
    held.release(NOT_FOUND);
    assert.equal((await opening).result, 'gone');
    assert.equal((await call(sorter, 'sort_finish', { run })).result, 'receipt');
    const marks = (await it.database.prepare('SELECT message FROM test_gone_marks ORDER BY message').all<{ message: string }>()).results.map((one) => one.message);
    assert.deepEqual(marks, [first.id, second.id].sort());
    for (const message of [first, second]) {
      const now = await row(account, message.provider_id);
      assert.deepEqual([now.reachable, now.outcome, now.outcome_by], ['gone', 'no_action', 'diligent']);
      const lines = (await it.database.prepare('SELECT what, who FROM sorting_history WHERE message = ?').bind(message.id).all()).results;
      assert.deepEqual(lines, [{ what: 'no_action', who: 'diligent' }]);
    }
  } finally {
    await it.database.prepare('DROP TRIGGER test_gone_marks').run();
    await it.database.prepare('DROP TABLE test_gone_marks').run();
  }
});

test("a source_open racing a mail check changes nothing of the check's", async () => {
  const { account, sub } = await mailbox([{ id: 'rcm0001' }]);
  const message = await row(account, 'rcm0001');
  it.gmail.mailbox(sub).remove('rcm0001');
  it.gmail.mailbox(sub).add({ id: 'rcm0002', at: hoursAgo(0.5) });
  const held = hold((url) => url.pathname.endsWith('/history'));
  const checking = onItsWay(call(you, 'mail_check', { account }));
  await held.seen;
  assert.equal((await call(you, 'source_open', { message: message.id })).result, 'gone');
  held.release('answer');
  const entries = (await checking).entries as { result: string; noticed: number; complete: boolean }[];
  assert.deepEqual(entries.map((entry) => [entry.result, entry.noticed, entry.complete]), [['checked', 1, true]]);
  const check = (await it.database.prepare('SELECT claim, tried_complete FROM sources_mail_checks WHERE account = ?').bind(account).all()).results;
  assert.deepEqual(check, [{ claim: null, tried_complete: 1 }]);
  assert.equal((await row(account, 'rcm0001')).reachable, 'gone');
  assert.equal((await row(account, 'rcm0002')).reachable, 'yes');
  // Sort what waits, so no message is left for the next test.
  const run = await start();
  const next = await it.run(sorter, 'sort_next', { run });
  await finish(run, next.messages as Handed[]);
});

test('one batch of 10 at full, counted: at most 20 requests to Gmail and under 50 database queries', async () => {
  for (const prefix of ['cnta', 'cntb', 'cntc']) {
    await mailbox(Array.from({ length: prefix === 'cnta' ? 4 : 3 }, (_, index) => ({ id: `${prefix}${index}` })));
  }
  const started = await it.counted('sort_start');
  const run = (started.answer.run as { id: string }).id;
  const gmailBefore = it.gmail.requests.length;
  const next = await it.counted('sort_next', { run });
  assert.equal((next.answer.messages as Handed[]).filter((message) => message.words !== undefined).length, 10, JSON.stringify([next.answer.gone, next.answer.left, (next.answer.messages as Handed[]).map((m) => [m.provider_id, m.words === undefined])]));
  assert.ok(it.gmail.requests.length - gmailBefore <= 20, `${it.gmail.requests.length - gmailBefore} requests to Gmail`);
  assert.ok(next.queries < 50, `${next.queries} queries`);
  for (const message of next.answer.messages as Handed[]) {
    assert.equal((await call(you, 'sort_record', { run, message: message.id, outcome: 'no_action' })).result, 'recorded');
  }
  assert.equal((await call(you, 'sort_finish', { run })).result, 'receipt');
});

test('the reader keeps to its limits in one call: at most 20 requests to Gmail and 16 queries to open mailboxes; the rest read not_reachable this time', async () => {
  const subs = Array.from({ length: 10 }, () => newSub());
  const accounts: string[] = [];
  const messages: SourceMessage[] = [];
  for (const [index, sub] of subs.entries()) {
    it.gmail.mailbox(sub).add({ id: `lim${index}`, at: hoursAgo(1) });
    accounts.push(await it.connect(sub));
  }
  const many = newSub();
  for (let one = 0; one < 25; one += 1) {
    it.gmail.mailbox(many).add({ id: `limmany${one}`, at: hoursAgo(1) });
  }
  const manyAccount = await it.connect(many);
  const message = (account: string, providerId: string): SourceMessage => ({
    id: 'a1b2c3d4e5f60718',
    kind: 'mail',
    account,
    provider_id: providerId,
    thread: null,
    happened_at: new Date().toISOString(),
    noticed_at: new Date().toISOString(),
    hints: [],
    reachable: 'yes',
    outcome: null,
    reason: null,
    outcome_by: null,
    outcome_at: null,
    run: null,
  });
  for (const [index, account] of accounts.entries()) {
    messages.push(message(account, `lim${index}`));
  }
  // A store that counts what the reader's openings ask of the database.
  let queries = 0;
  const counted: Store = {
    rows: (sql, ...values) => ((queries += 1), it.store.rows(sql, ...values)),
    land: (writes) => ((queries += 1), it.store.land(writes)),
    landOne: (write) => ((queries += 1), it.store.landOne(write)),
  };
  const connections = it.connectionsOn(counted);
  // Ten mailboxes at once: as many are opened as fit in 16 queries.
  const reader = gmailReader(connections).pass();
  const readings: Reading[] = await Promise.all(messages.map((one) => reader(one)));
  const read = readings.filter((reading) => reading.result === 'read').length;
  assert.ok(queries <= 16, `${queries} queries`);
  assert.ok(read >= 4 && read < 10, `${read} mailboxes read`);
  assert.deepEqual(readings.slice(read).map((reading) => reading.result), Array.from({ length: 10 - read }, () => 'not_reachable'));
  // Twenty-five messages of one mailbox: twenty are asked for, one request each.
  const gmailBefore = it.gmail.requests.length;
  const one = gmailReader(connections).pass();
  const results = await Promise.all(Array.from({ length: 25 }, (_, index) => one(message(manyAccount, `limmany${index}`))));
  assert.equal(it.gmail.requests.length - gmailBefore, 20);
  assert.deepEqual(
    results.map((reading) => reading.result),
    [...Array.from({ length: 20 }, () => 'read'), ...Array.from({ length: 5 }, () => 'not_reachable')],
  );
  // A message too large to read whole takes two requests of the twenty.
  const capped = newSub();
  for (let one = 0; one < 19; one += 1) {
    it.gmail.mailbox(capped).add({ id: `limcap${one}`, at: hoursAgo(1) });
  }
  for (const id of ['limbig0', 'limbig1']) {
    it.gmail.mailbox(capped).add({ id, at: hoursAgo(1), body: 'huge' });
  }
  const cappedAccount = await it.connect(capped);
  const metadataAsked = () => it.gmail.requests.filter((request) => request.url.includes('format=metadata')).length;
  // Read first, it takes two, so of nineteen more only eighteen are asked
  // for, though they are read in another pass of the same call: every pass
  // spends the call's one budget.
  const counting = gmailReader(connections);
  const sentBefore = it.gmail.requests.length;
  assert.equal((await counting.pass()(message(cappedAccount, 'limbig0'))).result, 'read');
  assert.equal(it.gmail.requests.length - sentBefore, 2);
  const second = counting.pass();
  const after = await Promise.all(Array.from({ length: 19 }, (_, index) => second(message(cappedAccount, `limcap${index}`))));
  assert.equal(it.gmail.requests.length - sentBefore, 20);
  assert.deepEqual(after.map((reading) => reading.result), [...Array.from({ length: 18 }, () => 'read'), 'not_reachable']);
  // Read with nineteen others, its whole read takes one of the twenty, so
  // its second read is not sent and it reads not_reachable this time.
  const full = gmailReader(connections).pass();
  const fullBefore = it.gmail.requests.length;
  const metadataBefore = metadataAsked();
  const together = await Promise.all([full(message(cappedAccount, 'limbig1')), ...Array.from({ length: 19 }, (_, index) => full(message(cappedAccount, `limcap${index}`)))]);
  assert.equal(it.gmail.requests.length - fullBefore, 20);
  assert.equal(metadataAsked(), metadataBefore);
  assert.deepEqual(together.map((reading) => reading.result), ['not_reachable', ...Array.from({ length: 19 }, () => 'read')]);
  // Ten messages too large in one mailbox, read at once: each checks its
  // mailbox before its second read, and they all stay inside the 16 queries.
  const big = newSub();
  for (let one = 0; one < 10; one += 1) {
    it.gmail.mailbox(big).add({ id: `limhuge${one}`, at: hoursAgo(1), body: 'huge' });
  }
  const bigAccount = await it.connect(big);
  queries = 0;
  const bigBefore = it.gmail.requests.length;
  const huge = gmailReader(connections).pass();
  const all = await Promise.all(Array.from({ length: 10 }, (_, index) => huge(message(bigAccount, `limhuge${index}`))));
  assert.deepEqual(all.map((reading) => reading.result), Array.from({ length: 10 }, () => 'read'));
  assert.equal(it.gmail.requests.length - bigBefore, 20);
  assert.ok(queries <= 16, `${queries} queries`);
  // Mailboxes opened while others check theirs, all at once: never over 16.
  const mixed: SourceMessage[] = [];
  for (let box = 0; box < 5; box += 1) {
    const sub = newSub();
    it.gmail.mailbox(sub).add({ id: `limmix${box}a`, at: hoursAgo(1), body: 'huge' });
    it.gmail.mailbox(sub).add({ id: `limmix${box}b`, at: hoursAgo(1), body: 'huge' });
    const account = await it.connect(sub);
    mixed.push(message(account, `limmix${box}a`), message(account, `limmix${box}b`));
  }
  queries = 0;
  const pass = gmailReader(connections).pass();
  await Promise.all(mixed.map((one) => pass(one)));
  assert.ok(queries <= 16, `${queries} queries`);
});

// It comes after every other test that sorts: its messages stay waiting, the
// first in a mailbox that is disconnected.
test('a message too large to read whole, across a disconnect and a sign-in again: no second request goes with the old sign-in, it reads not_reachable, no words are handed over, and the connection is unchanged', async () => {
  for (const after of ['a disconnect', 'a disconnect and a sign-in again'] as const) {
    const { account, sub } = await mailbox([{ id: after === 'a disconnect' ? 'xbig1' : 'xbig2', body: 'huge' }]);
    const id = after === 'a disconnect' ? 'xbig1' : 'xbig2';
    const message = await row(account, id);
    const run = await start();
    const held = hold((url) => url.pathname.endsWith(`/messages/${id}`) && url.searchParams.get('format') === 'full');
    const sentBefore = it.gmail.requests.length;
    const handing = onItsWay(it.run(sorter, 'sort_next', { run }));
    await held.seen;
    // While the whole message is read, the mailbox is disconnected, and in
    // the second case signed in again.
    assert.equal((await call(you, 'account_disconnect', { request_id: crypto.randomUUID(), account })).result, 'disconnected', after);
    if (after !== 'a disconnect') {
      assert.equal(await it.connect(sub), account, 'signed in again');
    }
    const connection = (await it.database.prepare('SELECT * FROM connections_accounts WHERE id = ?').bind(account).all()).results;
    held.release('answer');
    const next = await handing;
    answers.push(next);
    // The whole answer was too large, and no second request was sent.
    assert.deepEqual(
      it.gmail.requests.slice(sentBefore).filter((request) => request.url.includes(`/messages/${id}?`)).map((request) => new URL(request.url).searchParams.get('format')),
      ['full'],
      after,
    );
    // The first case's message still waits too, in its disconnected mailbox.
    const left = (next.left as { message: string; account: string; why: string }[]).filter((one) => one.account === account);
    assert.deepEqual([next.messages, next.gone, left], [[], [], [{ message: message.id, account, why: 'not_reachable' }]], after);
    assert.equal(JSON.stringify(next).includes(WORDS.subject), false, after);
    assert.deepEqual((await it.database.prepare('SELECT * FROM connections_accounts WHERE id = ?').bind(account).all()).results, connection, after);
    const now = await row(account, id);
    assert.deepEqual([now.reachable, now.outcome], ['yes', null], `${after}: it stays waiting`);
    assert.equal((await call(sorter, 'sort_stop', { run })).result, 'receipt');
  }
});

test('an opening reserves the four queries it may take before it starts, so a check before a second read made meanwhile cannot pass the 16', async () => {
  // Four mailboxes, each opening counted as the four it may take: the first
  // holds a message too large to read whole, and the fourth is held while it
  // opens. Three openings and the held one's reservation are the 16.
  const subs = [newSub(), newSub(), newSub(), newSub()];
  it.gmail.mailbox(subs[0]!).add({ id: 'resbig', at: hoursAgo(1), body: 'huge' });
  for (const [index, sub] of subs.slice(1).entries()) {
    it.gmail.mailbox(sub).add({ id: `res${index}`, at: hoursAgo(1) });
  }
  const accounts: string[] = [];
  for (const sub of subs) {
    accounts.push(await it.connect(sub));
  }
  const message = (account: string, providerId: string): SourceMessage => ({
    id: 'a1b2c3d4e5f60718',
    kind: 'mail',
    account,
    provider_id: providerId,
    thread: null,
    happened_at: new Date().toISOString(),
    noticed_at: new Date().toISOString(),
    hints: [],
    reachable: 'yes',
    outcome: null,
    reason: null,
    outcome_by: null,
    outcome_at: null,
    run: null,
  });
  let opening!: () => void;
  let release!: () => void;
  const started = new Promise<void>((resolve) => (opening = resolve));
  const gate = new Promise<void>((resolve) => (release = resolve));
  stillHeld.add(() => release());
  const connections = {
    ...it.connections,
    openMailbox: async (account: string) => {
      const opened = await it.connections.openMailbox(account);
      if (account === accounts[3]) {
        opening();
        await gate;
      }
      return { ...opened, queries: 4 };
    },
  };
  // The whole read of the large message is held until the fourth mailbox is opening.
  const whole = hold((url) => url.pathname.endsWith('/messages/resbig') && url.searchParams.get('format') === 'full');
  const pass = gmailReader(connections).pass();
  const big = onItsWay(pass(message(accounts[0]!, 'resbig')));
  const others = [pass(message(accounts[1]!, 'res0')), pass(message(accounts[2]!, 'res1')), pass(message(accounts[3]!, 'res2'))].map(onItsWay);
  await whole.seen;
  await started;
  const metadataBefore = it.gmail.requests.filter((request) => request.url.includes('/messages/resbig?format=metadata')).length;
  whole.release('answer');
  // Its check would be the seventeenth query: it reads not_reachable, with no second request.
  assert.deepEqual(await big, { result: 'not_reachable' });
  assert.equal(it.gmail.requests.filter((request) => request.url.includes('/messages/resbig?format=metadata')).length, metadataBefore);
  release();
  assert.deepEqual((await Promise.all(others)).map((reading) => reading.result), ['read', 'read', 'read']);
});

test("requests stay on Gmail's address, and no attachment is ever asked for", () => {
  assert.ok(it.gmail.requests.length > 50);
  for (const request of it.gmail.requests) {
    assert.ok(request.url.startsWith('https://gmail.googleapis.com/gmail/v1/users/me/'), request.url);
    assert.equal(request.method, 'GET');
    assert.equal(request.redirect, 'manual');
    assert.equal(request.url.includes('attachments'), false, request.url);
  }
});

test('after every read, open and failure in this file, no word of a pretend mail is in the database, a kept answer, the activity record or the logs', async () => {
  const everything = [await wholeDatabase(it.database), JSON.stringify(answers), JSON.stringify(await it.run(you, 'activity_list', { limit: 200 })), logged.join('\n')].join('\n');
  for (const [kind, marker] of Object.entries(WORDS)) {
    assert.equal(everything.includes(marker), false, `the ${kind} marker`);
  }
  for (const word of ['gutter quote is attached', 'Bring the ladder', 'Café crème', 'plywood', 'price list you asked', 'Seen in the HTML part', 'tile order is below', FALLBACK_ERROR]) {
    assert.equal(everything.includes(word), false, word);
  }
  // The logs are searched whole: a word deep inside a logged object, or in
  // an error's own fields, hidden ones included, would be found.
  const deep = Object.assign(new Error('outer'), { cause: { response: { body: [`${FALLBACK_ERROR}-cause`] } } });
  Object.defineProperty(deep, 'hidden', { value: `${FALLBACK_ERROR}-hidden`, enumerable: false });
  for (const kind of kinds) {
    console[kind]('a failure', { request: { error: deep } });
    const out = logged.pop()!;
    assert.ok(out.includes(`${FALLBACK_ERROR}-cause`) && out.includes(`${FALLBACK_ERROR}-hidden`), `${kind}: ${out}`);
  }
  // The reads did run: the IDs are there.
  assert.ok(everything.includes('rdhuge') && everything.includes('opn0001'));
});
