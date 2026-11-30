// The mail check against a pretend Gmail: what a first check and later checks
// notice, a bookmark Gmail no longer keeps history from, a check cut off at
// each point, a busy mailbox, a mailbox that cannot be checked, and two
// accounts. The parts run in this process over a test install's database;
// the pretend Google and Gmail are functions, and nothing is sent anywhere.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { isSourceMessage } from '../../../contracts/source-message.ts';
import type { SourceMessage } from '../../../contracts/source-message.ts';
import { hoursAgo, mailSetUp, newSub, you } from './helpers/mail-install.ts';
import type { MailSetup } from './helpers/mail-install.ts';
import { WORDS, readableOf } from '../../connections/test/helpers/pretend-gmail.ts';
import { wholeDatabase } from './helpers/pretend-mailbox.ts';
import { checkMail } from '../src/mail-check.ts';

let it: MailSetup;

before(async () => {
  it = await mailSetUp();
});

after(async () => {
  await it?.close();
});

type Entry = { account: string; result: string; noticed: number; complete: boolean; wait_seconds: number | null };

async function check(account?: string): Promise<Entry[]> {
  const answer = await it.run(you, 'mail_check', account === undefined ? {} : { account });
  assert.equal(answer.result, 'checked', JSON.stringify(answer));
  return answer.entries as Entry[];
}

async function messagesOf(account: string): Promise<SourceMessage[]> {
  const rows = (await it.database.prepare('SELECT * FROM sources_messages WHERE account = ? ORDER BY provider_id').bind(account).all<Record<string, unknown>>()).results;
  return rows.map((row) => ({ ...row, hints: JSON.parse(String(row.hints)) }) as SourceMessage);
}

type CheckRow = {
  bookmark: string | null;
  history_end: string | null;
  page: string | null;
  history_size: number;
  look_after: string | null;
  look_lower: string | null;
  look_before: string | null;
  look_page: string | null;
  look_size: number;
  look_watch: string | null;
  look_shifted: number;
  look_settle: number;
  look_begun_at: string | null;
  look_kept: number;
  bookmark_at: string | null;
  history_end_at: string | null;
  checked_at: string | null;
  checked_by: string | null;
  tried_at: string | null;
  tried: string | null;
  tried_complete: number | null;
  claim: string | null;
};

async function rowOf(account: string): Promise<CheckRow | undefined> {
  return (await it.database.prepare('SELECT * FROM sources_mail_checks WHERE account = ?').bind(account).all<CheckRow>()).results[0];
}

// Checks one account until a check of it completes its later pass and no
// look back is under way, at most `times` calls. A look back waiting for its
// reach's end has that end moved into the past, as an hour passing would.
async function checkToTheEnd(account: string, times = 20): Promise<Entry[]> {
  const seen: Entry[] = [];
  for (let call = 0; call < times; call += 1) {
    const [entry] = await check(account);
    seen.push(entry!);
    await it.passReachEnds();
    if (entry!.result === 'checked' && entry!.complete && (await rowOf(account))?.look_before === null) {
      return seen;
    }
  }
  throw new Error(`No check of ${account} completed in ${times} calls: ${JSON.stringify(seen)}`);
}

// The Gmail requests made since `from`, as the address each was sent to.
function gmailSince(from: number): string[] {
  return it.gmail.requests.slice(from).map((request) => request.url);
}

test('a first check notices the last 14 days of mail, sent mail included, and not Spam, Trash, drafts or chats; it asks Gmail exactly this', async () => {
  const sub = newSub();
  const box = it.gmail.mailbox(sub);
  box.add({ id: 'old0001', at: hoursAgo(24 * 15) });
  box.add({ id: 'new0001', at: hoursAgo(24 * 13), labels: ['INBOX', 'Label_12'] });
  box.add({ id: 'new0002', at: hoursAgo(2), labels: ['SENT'] });
  box.add({ id: 'spam001', at: hoursAgo(3), labels: ['SPAM'] });
  box.add({ id: 'bin0001', at: hoursAgo(3), labels: ['TRASH'] });
  box.add({ id: 'draft01', at: hoursAgo(3), labels: ['DRAFT'] });
  box.add({ id: 'chat001', at: hoursAgo(3), labels: ['CHAT'] });
  const account = await it.connect(sub);
  const from = it.gmail.requests.length;
  const startedAt = Date.now();
  const calls = await checkToTheEnd(account);
  assert.deepEqual(
    calls.map((one) => one.noticed).reduce((sum, count) => sum + count, 0),
    2,
  );
  const noticed = await messagesOf(account);
  assert.deepEqual(noticed.map((message) => [message.provider_id, message.thread, message.hints, message.outcome]), [
    ['new0001', 'tnew0001', ['INBOX', 'Label_12'], null],
    ['new0002', 'tnew0002', ['SENT'], null],
  ]);
  assert.ok(noticed.every(isSourceMessage));
  // What was asked, written out here: the profile first, whose history ID is
  // the bookmark from then on; each call's later pass, the history since the
  // bookmark; then the reach, 14 days back from when the check ran to an
  // hour after, listed whole in whole seconds, with Spam and Trash left out
  // by the parameter and no other search word, 500 a page, and only the IDs;
  // and each message not yet noticed by itself, in the metadata format with
  // its Date header. Drafts and chats are left out by their labels, so they
  // are asked for; Spam and Trash are not listed.
  const sent = gmailSince(from);
  assert.equal(sent[0], 'https://gmail.googleapis.com/gmail/v1/users/me/profile?fields=historyId');
  const reaches = new Set<string>();
  const fetched: string[] = [];
  for (const url of sent.slice(1)) {
    const listing = /^https:\/\/gmail\.googleapis\.com\/gmail\/v1\/users\/me\/messages\?q=after%3A([0-9]+)\+before%3A([0-9]+)&includeSpamTrash=false&maxResults=500&fields=messages%28id%2CthreadId%29%2CnextPageToken$/.exec(url);
    const one = /^https:\/\/gmail\.googleapis\.com\/gmail\/v1\/users\/me\/messages\/([a-z0-9]+)\?format=metadata&metadataHeaders=Date&fields=id%2CthreadId%2ClabelIds%2CinternalDate%2Cpayload%2Fheaders$/.exec(url);
    if (listing !== null) {
      reaches.add(`${listing[1]} ${listing[2]}`);
    } else if (one !== null) {
      fetched.push(one[1]!);
    } else {
      assert.match(url, /^https:\/\/gmail\.googleapis\.com\/gmail\/v1\/users\/me\/history\?startHistoryId=[0-9]+&historyTypes=messageAdded&historyTypes=messageDeleted&historyTypes=labelAdded&historyTypes=labelRemoved&maxResults=15&fields=history%28id%2CmessagesAdded%28message%28id%2CthreadId%29%29%2CmessagesDeleted%28message%28id%29%29%2ClabelsAdded%28message%28id%29%2ClabelIds%29%2ClabelsRemoved%28message%28id%29%2ClabelIds%29%29%2CnextPageToken%2ChistoryId$/);
    }
  }
  assert.ok(sent[1]!.includes('/history?'), 'the later pass comes before the look back');
  assert.deepEqual(fetched.sort(), ['chat001', 'draft01', 'new0001', 'new0002'], 'each listed message once, and no Spam or Trash');
  // One reach, the same on every call: 14 days back and an hour ahead, until
  // the test moves its end into the past, as the hour passing would.
  const [after, before] = [...reaches][0]!.split(' ').map(Number) as [number, number];
  assert.ok([...reaches].every((reach) => reach.startsWith(`${after} `)), [...reaches].join(' | '));
  const start = startedAt / 1000;
  assert.ok(Math.abs(after - (start - 14 * 86_400)) < 60, 'the reach starts 14 days back');
  assert.ok(Math.abs(before - (start + 3600)) < 60, 'the reach ends an hour past the start');
  // Every request carried the short-lived sign-in and followed no redirect.
  for (const request of it.gmail.requests.slice(from)) {
    assert.match(request.authorization ?? '', /^Bearer pretend-short\./);
    assert.equal(request.redirect, 'manual');
    assert.equal(request.method, 'GET');
  }
  const row = await rowOf(account);
  assert.equal(row?.look_before, null);
  assert.equal(row?.bookmark, String(box.history));
  assert.equal(row?.checked_by, 'you');
  // A message happened when Gmail says it did, and was noticed when it landed.
  const one = noticed.find((message) => message.provider_id === 'new0002')!;
  assert.equal(one.happened_at, new Date(box.messages.find((message) => message.id === 'new0002')!.at).toISOString());
  assert.ok(Date.parse(one.noticed_at) >= startedAt);
});

test('changing the setting changes how far back a new mailbox is looked at', async () => {
  assert.equal((await it.run(you, 'settings_set', { mail_look_back_days: 30 })).result, 'changed');
  try {
    const sub = newSub();
    const box = it.gmail.mailbox(sub);
    box.add({ id: 'old0001', at: hoursAgo(24 * 29) });
    box.add({ id: 'old0002', at: hoursAgo(24 * 31) });
    const account = await it.connect(sub);
    await checkToTheEnd(account);
    assert.deepEqual((await messagesOf(account)).map((message) => message.provider_id), ['old0001']);
  } finally {
    assert.equal((await it.run(you, 'settings_set', { mail_look_back_days: 14 })).result, 'changed');
  }
});

test('a later check notices what arrived since, once, and a check with nothing new notices nothing and still counts', async () => {
  const sub = newSub();
  const box = it.gmail.mailbox(sub);
  box.add({ id: 'a000001', at: hoursAgo(5) });
  const account = await it.connect(sub);
  await checkToTheEnd(account);
  const first = (await rowOf(account))!;
  box.add({ id: 'a000002', at: hoursAgo(1) });
  box.add({ id: 'a000003', at: hoursAgo(0.5), labels: ['SENT'] });
  // Mail that history lists, and that is not noticed: a draft, a chat, spam and trash.
  box.add({ id: 'd000001', at: hoursAgo(0.4), labels: ['DRAFT'] });
  box.add({ id: 'c000001', at: hoursAgo(0.4), labels: ['CHAT'] });
  box.add({ id: 's000001', at: hoursAgo(0.4), labels: ['SPAM', 'UNREAD'] });
  box.add({ id: 't000001', at: hoursAgo(0.4), labels: ['TRASH'] });
  const from = it.gmail.requests.length;
  const [later] = await check(account);
  assert.deepEqual([later!.result, later!.noticed, later!.complete], ['checked', 2, true]);
  assert.equal(
    gmailSince(from)[0],
    `https://gmail.googleapis.com/gmail/v1/users/me/history?startHistoryId=${first.bookmark}&historyTypes=messageAdded&historyTypes=messageDeleted&historyTypes=labelAdded&historyTypes=labelRemoved&maxResults=15&fields=history%28id%2CmessagesAdded%28message%28id%2CthreadId%29%29%2CmessagesDeleted%28message%28id%29%29%2ClabelsAdded%28message%28id%29%2ClabelIds%29%2ClabelsRemoved%28message%28id%29%2ClabelIds%29%29%2CnextPageToken%2ChistoryId`,
  );
  assert.deepEqual((await messagesOf(account)).map((message) => message.provider_id), ['a000001', 'a000002', 'a000003']);
  const second = (await rowOf(account))!;
  assert.ok(second.checked_at! > first.checked_at!);
  // Nothing new: nothing noticed, and the check still counts.
  const [quiet] = await check(account);
  assert.deepEqual([quiet!.result, quiet!.noticed, quiet!.complete], ['checked', 0, true]);
  assert.ok((await rowOf(account))!.checked_at! > second.checked_at!);
  assert.equal((await messagesOf(account)).length, 3);
});

test('a bookmark Gmail keeps no history from: the check looks back as on a first check, misses nothing in that reach, and notices nothing twice', async () => {
  const sub = newSub();
  const box = it.gmail.mailbox(sub);
  box.add({ id: 'b000001', at: hoursAgo(30) });
  const account = await it.connect(sub);
  await checkToTheEnd(account);
  box.add({ id: 'b000002', at: hoursAgo(10) });
  box.forgetHistory();
  box.add({ id: 'b000003', at: hoursAgo(1) });
  const from = it.gmail.requests.length;
  const calls = await checkToTheEnd(account);
  assert.equal(calls.reduce((sum, one) => sum + one.noticed, 0), 2);
  const sent = gmailSince(from).map((url) => new URL(url).pathname.split('/').slice(5).join('/'));
  // The 404, then a new bookmark from the profile, the later pass from it, and the look back.
  assert.deepEqual(sent.slice(0, 4), ['history', 'profile', 'history', 'messages']);
  assert.deepEqual((await messagesOf(account)).map((message) => message.provider_id), ['b000001', 'b000002', 'b000003']);
  assert.equal((await rowOf(account))!.bookmark, String(box.history));
});

// A mailbox of `count` messages, the newest `hours` ago, one an hour apart.
function filled(sub: string, prefix: string, count: number, hours = 1): string[] {
  const box = it.gmail.mailbox(sub);
  const ids: string[] = [];
  for (let one = 0; one < count; one += 1) {
    const id = `${prefix}${String(one).padStart(4, '0')}`;
    box.add({ id, at: hoursAgo(hours + one) });
    ids.push(id);
  }
  return ids;
}

// Makes the `index`-th Gmail request from now fail with a failure on
// Google's side, and every other answered.
function failGmailAt(index: number): void {
  let seen = 0;
  it.gmailBehaves(() => (seen++ === index ? { status: 503, body: { error: { code: 503, message: 'Backend Error' } } } : 'answer'));
}

test('a check cut off at each point where it can stop: the next checks finish it, no message is missed, none is noticed twice, and "last checked" moves only when one completes', async () => {
  // Where a first check can stop: at the renewal, at the profile, at its
  // later pass, at the look back's list, and at a message part way down a
  // slice. Then where a later check's history pass can stop: at its first
  // page and part way down one.
  // `passed` says whether the later pass had completed before the cut, which
  // moves "mail last checked" whatever the look back has done.
  const points: { name: string; passed: boolean; cut(): void }[] = [
    { name: 'the renewal', passed: false, cut: () => { let once = true; it.tokenBehaves(() => (once ? ((once = false), 'not_reachable') : 'answer')); } },
    { name: 'the profile', passed: false, cut: () => failGmailAt(0) },
    { name: 'the later pass', passed: false, cut: () => failGmailAt(1) },
    { name: 'the list', passed: true, cut: () => failGmailAt(2) },
    { name: 'a message part way down a page', passed: true, cut: () => failGmailAt(6) },
  ];
  for (const point of points) {
    const sub = newSub();
    const ids = filled(sub, 'cut', 40);
    const account = await it.connect(sub);
    point.cut();
    const [cut] = await check(account);
    it.gmailBehaves(() => 'answer');
    it.tokenBehaves(() => 'answer');
    assert.equal(cut!.result, 'not_reachable', point.name);
    assert.equal(((await rowOf(account))?.checked_at ?? null) !== null, point.passed, `${point.name}: "last checked" moved only if the later pass completed`);
    const later = await checkToTheEnd(account);
    // "Last checked" moved only with a call whose later pass completed.
    assert.ok(later.some((entry) => entry.complete), point.name);
    const noticed = (await messagesOf(account)).map((message) => message.provider_id);
    assert.deepEqual(noticed, [...ids].sort(), `${point.name}: every message, once`);
    assert.notEqual((await rowOf(account))!.checked_at, null);

    // A history pass, cut at its first page and part way down a page.
    for (const [index, where] of [[0, 'the first history page'], [4, 'a message part way down a history page']] as const) {
      const before = (await rowOf(account))!;
      const more = filled(sub, `h${index}x`, 25, 0.1);
      failGmailAt(index);
      const [cutLater] = await check(account);
      it.gmailBehaves(() => 'answer');
      assert.equal(cutLater!.result, 'not_reachable', where);
      assert.equal((await rowOf(account))!.checked_at, before.checked_at, `${where}: "last checked" did not move`);
      assert.equal((await rowOf(account))!.bookmark, before.bookmark, `${where}: the bookmark did not move`);
      await checkToTheEnd(account);
      const all = (await messagesOf(account)).map((message) => message.provider_id);
      assert.ok(more.every((id) => all.filter((one) => one === id).length === 1), `${where}: every new message, once`);
    }
  }
});

test('a check that half-works shows its failure: the try is later than "mail last checked" and says what failed, after a completed later pass, after a profile, and after a 404 and a new profile', async () => {
  type Shown = { account: string; last_mail_check: { at: string } | null; last_mail_attempt: { at: string; result: string; complete: boolean } | null; look_back: unknown };
  const shownOf = async (account: string) => ((await it.run(you, 'sort_status')).accounts as Shown[]).find((one) => one.account === account)!;
  const failListing = () => it.gmailBehaves((_, url) => (url.pathname.endsWith('/messages') ? { status: 503 } : 'answer'));

  // (a) The later pass completes, then the look back's listing fails.
  const subA = newSub();
  filled(subA, 'hwa', 120);
  const a = await it.connect(subA);
  await check(a);
  it.gmail.mailbox(subA).add({ id: 'hwanew01', at: hoursAgo(0.1) });
  failListing();
  const [enA] = await check(a);
  it.gmailBehaves(() => 'answer');
  assert.deepEqual([enA!.result, enA!.complete], ['not_reachable', true]);
  const shownA = await shownOf(a);
  assert.ok(shownA.last_mail_attempt!.at > shownA.last_mail_check!.at, JSON.stringify(shownA));
  assert.deepEqual([shownA.last_mail_attempt!.result, shownA.last_mail_attempt!.complete], ['not_reachable', true]);
  assert.equal((await rowOf(a))!.bookmark, String(it.gmail.mailbox(subA).history), 'the completed pass stands');
  assert.ok((await messagesOf(a)).some((message) => message.provider_id === 'hwanew01'));

  // (b) A first check: the profile, then the later pass fails.
  const subB = newSub();
  filled(subB, 'hwb', 5);
  const b = await it.connect(subB);
  it.gmailBehaves((_, url) => (url.pathname.endsWith('/history') ? { status: 503 } : 'answer'));
  const [enB] = await check(b);
  it.gmailBehaves(() => 'answer');
  assert.deepEqual([enB!.result, enB!.complete], ['not_reachable', false]);
  const shownB = await shownOf(b);
  assert.equal(shownB.last_mail_check, null);
  assert.deepEqual([shownB.last_mail_attempt!.result, shownB.last_mail_attempt!.complete], ['not_reachable', false]);
  const rowB = (await rowOf(b))!;
  assert.equal(rowB.bookmark, String(it.gmail.mailbox(subB).history), 'the profile stands');
  assert.notEqual(rowB.look_before, null, 'and the look back it started');

  // (c) A 404 on the later pass and a new profile, then the listing fails.
  const subC = newSub();
  filled(subC, 'hwc', 3);
  const c = await it.connect(subC);
  await checkToTheEnd(c);
  it.gmail.mailbox(subC).forgetHistory();
  failListing();
  const [enC] = await check(c);
  it.gmailBehaves(() => 'answer');
  assert.deepEqual([enC!.result, enC!.complete], ['not_reachable', true]);
  const shownC = await shownOf(c);
  assert.ok(shownC.last_mail_attempt!.at > shownC.last_mail_check!.at, JSON.stringify(shownC));
  assert.equal((await rowOf(c))!.bookmark, String(it.gmail.mailbox(subC).history), 'the new bookmark stands');
  assert.notEqual((await rowOf(c))!.look_before, null, 'and the look back it started');
  // A check that then works shows no failure: its try is the check itself.
  await checkToTheEnd(c);
  const settled = await shownOf(c);
  assert.deepEqual([settled.last_mail_attempt!.result, settled.last_mail_attempt!.complete], ['checked', true]);
});

test('a check whose landing is refused keeps nothing it found, and one that died lets the account go when its claim runs out', async () => {
  const sub = newSub();
  const ids = filled(sub, 'die', 5);
  const account = await it.connect(sub);
  // While the check is part way down its page, another check takes the
  // account's claim, as one would after this one's claim had run out.
  let seen = 0;
  it.gmailBehaves(async (): Promise<'answer'> => {
    if (seen++ === 3) {
      await it.database.prepare("UPDATE sources_mail_checks SET claim = 'f00df00df00df00d', claim_until = ? WHERE account = ?").bind(new Date(Date.now() + 60_000).toISOString(), account).run();
    }
    return 'answer';
  });
  const [lost] = await check(account);
  it.gmailBehaves(() => 'answer');
  // Its result was dropped, so it says the mailbox was not checked this time.
  assert.equal(lost!.result, 'later');
  assert.equal((await messagesOf(account)).length, 0, 'nothing it found landed');
  // The other claim holds: a check now is refused, and sends nothing.
  const sentBefore = it.sent();
  assert.equal((await check(account))[0]!.result, 'already_checking');
  assert.equal(it.sent(), sentBefore);
  // That check died. Once its claim has run out, the next check takes the account.
  await it.database.prepare('UPDATE sources_mail_checks SET claim_until = ? WHERE account = ?').bind(new Date(Date.now() - 1000).toISOString(), account).run();
  const taken = await checkToTheEnd(account);
  assert.equal(taken[0]!.result, 'checked');
  assert.deepEqual((await messagesOf(account)).map((message) => message.provider_id), [...ids].sort());
  // Its last landing gave the claim up: the next check is not refused.
  assert.equal((await rowOf(account))!.claim, null);
  assert.equal((await check(account))[0]!.result, 'checked');
});

test('a busy mailbox: no call makes over 45 requests to Google or 50 database queries, and repeated checks reach the end', async () => {
  const sub = newSub();
  const ids = filled(sub, 'busy', 160);
  const account = await it.connect(sub);
  let calls = 0;
  for (;;) {
    calls += 1;
    const { answer, requests, queries } = await it.counted('mail_check', { account });
    assert.ok(requests <= 45, `call ${calls}: ${requests} requests to Google`);
    assert.ok(queries < 50, `call ${calls}: ${queries} database queries`);
    const [entry] = answer.entries as Entry[];
    await it.passReachEnds();
    if (calls === 1) {
      // A mailbox checked alone spends the whole 45: a renewal, the profile,
      // the later pass and one listing, and 41 messages.
      assert.deepEqual([requests, entry!.noticed], [45, 41]);
    }
    if (entry!.complete && (await rowOf(account))!.look_before === null) {
      break;
    }
    assert.ok(calls < 10, 'the checks reach the end');
    // Every call but the one that confirms the listing notices some.
    assert.ok(entry!.noticed > 0 || (await messagesOf(account)).length === ids.length, `call ${calls} noticed something`);
  }
  assert.ok(calls >= 4, 'it took several calls');
  assert.deepEqual((await messagesOf(account)).map((message) => message.provider_id), [...ids].sort());
});

test('six busy mailboxes checked at once share the requests and queries, those not reached are left for the next check, which takes them first, and each call stays inside both limits', async () => {
  const accounts: string[] = [];
  for (let one = 0; one < 6; one += 1) {
    const sub = newSub();
    filled(sub, `s${one}x`, 30);
    accounts.push(await it.connect(sub));
  }
  const { answer, requests, queries } = await it.counted('mail_check');
  assert.ok(requests <= 45, `${requests} requests`);
  assert.ok(queries < 50, `${queries} queries`);
  const mine = (answer.entries as Entry[]).filter((entry) => accounts.includes(entry.account));
  assert.equal(mine.length, 6);
  // Every account but one was looked at; the one left is taken first next time.
  const left = mine.filter((entry) => entry.result === 'later');
  assert.ok(left.length >= 1, JSON.stringify(mine));
  const next = await it.counted('mail_check');
  assert.ok(next.requests <= 45 && next.queries < 50, JSON.stringify(next));
  for (const entry of left) {
    assert.equal((next.answer.entries as Entry[]).find((one) => one.account === entry.account)!.result, 'checked');
  }
});

test('a mailbox that cannot be checked says why, and only a rejected sign-in changes its lasting state', async () => {
  const sub = newSub();
  filled(sub, 'cnt', 3);
  const account = await it.connect(sub);
  await checkToTheEnd(account);
  it.gmail.mailbox(sub).add({ id: 'cnt9999', at: hoursAgo(0.1) });
  const before = { row: await rowOf(account), messages: (await messagesOf(account)).length };
  const stateOf = async () => (await it.run(you, 'account_list')).accounts as { id: string; state: string }[];
  const cases: { name: string; set(): void; result: string; wait?: number | null }[] = [
    { name: 'Gmail on its side', set: () => it.gmailBehaves(() => ({ status: 500, body: { error: { code: 500, errors: [{ reason: 'backendError' }] } } })), result: 'not_reachable' },
    { name: '401 after a fresh renewal', set: () => it.gmailBehaves(() => ({ status: 401, body: { error: { code: 401, errors: [{ reason: 'authError' }] } } })), result: 'not_reachable' },
    { name: 'another 403', set: () => it.gmailBehaves(() => ({ status: 403, body: { error: { code: 403, errors: [{ reason: 'insufficientPermissions' }] } } })), result: 'not_reachable' },
    { name: 'a redirect', set: () => it.gmailBehaves(() => ({ status: 302, headers: { location: 'https://somewhere.example/' } })), result: 'refused_address' },
    { name: '429 with a wait', set: () => it.gmailBehaves(() => ({ status: 429, headers: { 'retry-after': '30' }, body: { error: { code: 429 } } })), result: 'rate_limited', wait: 30 },
    { name: '403 user rate limit', set: () => it.gmailBehaves(() => ({ status: 403, body: { error: { code: 403, errors: [{ reason: 'userRateLimitExceeded' }] } } })), result: 'rate_limited', wait: null },
    { name: '403 rate limit', set: () => it.gmailBehaves(() => ({ status: 403, body: { error: { code: 403, errors: [{ reason: 'rateLimitExceeded' }] } } })), result: 'rate_limited', wait: null },
    { name: '403 daily limit', set: () => it.gmailBehaves(() => ({ status: 403, body: { error: { code: 403, errors: [{ reason: 'dailyLimitExceeded' }] } } })), result: 'rate_limited', wait: null },
    { name: 'the domain policy', set: () => it.gmailBehaves(() => ({ status: 403, body: { error: { code: 403, errors: [{ reason: 'domainPolicy' }] } } })), result: 'domain_policy' },
    { name: 'a renewal not reachable', set: () => it.tokenBehaves(() => 'not_reachable'), result: 'not_reachable' },
    { name: 'the set-up refused', set: () => it.tokenBehaves(() => 'reject_setup'), result: 'setup_refused' },
  ];
  for (const one of cases) {
    one.set();
    const [entry] = await check(account);
    it.gmailBehaves(() => 'answer');
    it.tokenBehaves(() => 'answer');
    assert.equal(entry!.result, one.result, one.name);
    if (one.wait !== undefined) {
      assert.equal(entry!.wait_seconds, one.wait, one.name);
    }
    const row = (await rowOf(account))!;
    // No bookmark moves, no last complete check moves, no state changes, nothing is removed.
    assert.deepEqual([row.bookmark, row.checked_at], [before.row!.bookmark, before.row!.checked_at], one.name);
    assert.equal((await messagesOf(account)).length, before.messages, one.name);
    assert.equal((await stateOf()).find((state) => state.id === account)!.state, 'connected', one.name);
    // The try is kept, with what it found.
    assert.deepEqual([row.tried, row.tried_complete], [one.result, 0], one.name);
  }
  // Google rejects the sign-in itself: the account needs sign-in, and a
  // check after that asks Google nothing.
  it.tokenBehaves(() => 'reject');
  assert.equal((await check(account))[0]!.result, 'needs_sign_in');
  it.tokenBehaves(() => 'answer');
  assert.equal((await stateOf()).find((state) => state.id === account)!.state, 'needs-sign-in');
  // The rejection's own try is recorded, on the version the rejection left, so
  // the last try shows it.
  assert.equal((await rowOf(account))!.tried, 'needs_sign_in');
  const shown = ((await it.run(you, 'sort_status')).accounts as { account: string; last_mail_attempt: { result: string } | null }[]).find((one) => one.account === account);
  assert.equal(shown?.last_mail_attempt?.result, 'needs_sign_in');
  const sentBefore = it.sent();
  assert.equal((await check(account))[0]!.result, 'needs_sign_in');
  assert.equal(it.sent(), sentBefore);
  // A disconnected one is not checked, and one named that does not exist is unknown.
  assert.equal((await it.run(you, 'account_disconnect', { account })).result, 'disconnected');
  assert.deepEqual((await check(account))[0], { account, result: 'disconnected', noticed: 0, complete: false, wait_seconds: null });
  assert.ok(!(await check()).some((entry) => entry.account === account));
  assert.equal((await it.run(you, 'mail_check', { account: 'ffffffffffffffff' })).result, 'unknown_account');
});

test('a sign-in the install key cannot open is shown as that, and changes nothing', async () => {
  const other = await mailSetUp({ key: undefined });
  try {
    const sub = newSub();
    filled(sub, 'key', 2);
    // Connected under one key; opened under another, as after a key was changed.
    const account = await it.connect(sub);
    const moved = await it.database.prepare('SELECT * FROM connections_accounts WHERE id = ?').bind(account).all<Record<string, unknown>>();
    const row = moved.results[0]!;
    await other.database
      .prepare('INSERT INTO connections_accounts (id, provider_id, label, address, state, state_at, setup, sign_in, version, made_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(row.id, row.provider_id, row.label, row.address, row.state, row.state_at, row.setup, row.sign_in, row.version, row.made_at)
      .run();
    const answer = await other.run(you, 'mail_check', { account });
    assert.equal((answer.entries as Entry[])[0]!.result, 'unreadable');
    assert.equal(other.sent(), 0, 'nothing was sent');
    assert.equal(((await other.run(you, 'account_list')).accounts as { state: string }[])[0]!.state, 'connected');
  } finally {
    await other.close();
  }
});

test('two accounts are checked apart: each its own bookmark, last check and waiting count; a mail in both is a message in each; one failing does not stop the other', async () => {
  // An install of their own, so that the check of all accounts is of these two.
  const shared = it;
  it = await mailSetUp();
  try {
    await twoAccounts();
  } finally {
    await it.close();
    it = shared;
  }
});

async function twoAccounts(): Promise<void> {
  const [first, second] = [newSub(), newSub()];
  for (const sub of [first, second]) {
    it.gmail.mailbox(sub).add({ id: 'both0001', thread: 'tboth', at: hoursAgo(3) });
  }
  it.gmail.mailbox(second).add({ id: 'only0002', at: hoursAgo(2) });
  const one = await it.connect(first, 'One');
  const two = await it.connect(second, 'Two');
  // The first account's Gmail fails; the second's is answered.
  it.gmailBehaves((request) => (request.authorization?.includes(`pretend-short.${first}.`) ? { status: 503 } : 'answer'));
  const entries = await check();
  it.gmailBehaves(() => 'answer');
  assert.equal(entries.find((entry) => entry.account === one)!.result, 'not_reachable');
  const second2 = entries.find((entry) => entry.account === two)!;
  assert.deepEqual([second2.result, second2.noticed], ['checked', 2]);
  await checkToTheEnd(one);
  await checkToTheEnd(two);
  assert.deepEqual((await messagesOf(one)).map((message) => message.provider_id), ['both0001']);
  assert.deepEqual((await messagesOf(two)).map((message) => message.provider_id), ['both0001', 'only0002']);
  assert.notEqual((await messagesOf(one))[0]!.id, (await messagesOf(two))[0]!.id);
  const [rowOne, rowTwo] = [(await rowOf(one))!, (await rowOf(two))!];
  assert.notEqual(rowOne.checked_at, rowTwo.checked_at);
  assert.equal(rowOne.bookmark, String(it.gmail.mailbox(first).history));
  assert.equal(rowTwo.bookmark, String(it.gmail.mailbox(second).history));
  const status = (await it.run(you, 'sort_status')).accounts as { account: string; waiting: number; last_mail_check: { at: string } | null }[];
  assert.deepEqual(
    [one, two].map((account) => { const found = status.find((entry) => entry.account === account)!; return [found.waiting, found.last_mail_check?.at]; }),
    [[1, rowOne.checked_at], [2, rowTwo.checked_at]],
  );
}

test('a page token Gmail refuses starts the history pass again from its first page, with the same end, and notices nothing twice', async () => {
  const sub = newSub();
  const box = it.gmail.mailbox(sub);
  box.add({ id: 'tok00000', at: hoursAgo(5) });
  const account = await it.connect(sub);
  await checkToTheEnd(account);
  // More than two calls' history: 150 records of one message each.
  const ids = filled(sub, 'tok', 150, 0.5);
  const [first] = await check(account);
  assert.equal(first!.complete, false);
  const held = (await it.database.prepare('SELECT page, history_end AS pass_end FROM sources_mail_checks WHERE account = ?').bind(account).all<{ page: string | null; pass_end: string }>()).results[0]!;
  assert.notEqual(held.pass_end, null, 'a history pass is under way');
  assert.notEqual(held.page, null, 'the history pass keeps its page token between calls');
  // Gmail refuses that token once.
  let refused = false;
  it.gmailBehaves((_, url) => (!refused && url.searchParams.has('pageToken') ? ((refused = true), { status: 400, body: { error: { code: 400, errors: [{ reason: 'invalidArgument' }] } } }) : 'answer'));
  const from = it.gmail.requests.length;
  await check(account);
  it.gmailBehaves(() => 'answer');
  assert.equal(refused, true);
  // After the refusal the history was asked again from its first page, with the same start.
  const asked = gmailSince(from).filter((url) => url.includes('/history?'));
  assert.equal(new URL(asked[1]!).searchParams.has('pageToken'), false);
  assert.equal(new URL(asked[1]!).searchParams.get('startHistoryId'), new URL(asked[0]!).searchParams.get('startHistoryId'));
  const now = (await it.database.prepare('SELECT history_end AS pass_end FROM sources_mail_checks WHERE account = ?').bind(account).all<{ pass_end: string | null }>()).results[0]!;
  assert.equal(now.pass_end, held.pass_end, 'the same end');
  await checkToTheEnd(account);
  const noticed = (await messagesOf(account)).map((message) => message.provider_id);
  assert.deepEqual(noticed, ['tok00000', ...ids].sort());
  assert.equal((await rowOf(account))!.bookmark, held.pass_end, 'the bookmark is the end the history pass took at its first page');
});

test('a history pass stops at the end it fixed: records past it are left for the next pass, from a page token and after a refused one', async () => {
  const sub = newSub();
  const box = it.gmail.mailbox(sub);
  box.add({ id: 'end00000', at: hoursAgo(5) });
  const account = await it.connect(sub);
  await checkToTheEnd(account);
  // Sixteen records of one message each: two pages of history. While the
  // second page is asked for, two more arrive, after the end the first page
  // fixed. The end has four digits and the second to arrive five, so only a
  // comparison by size, not by text, puts it past the end.
  box.history = 9_880;
  const ids = filled(sub, 'endin', 16, 0.5);
  const end = String(box.history);
  assert.equal(end, '9992');
  let arrived: string[] = [];
  it.gmailBehaves((_, url) => {
    if (url.pathname.endsWith('/history') && url.searchParams.has('pageToken') && arrived.length === 0) {
      arrived = filled(sub, 'endout', 2, 0.1);
    }
    return 'answer';
  });
  const from = it.gmail.requests.length;
  const [first] = await check(account);
  it.gmailBehaves(() => 'answer');
  assert.equal(arrived.length, 2, 'mail arrived while the pass read its second page');
  assert.deepEqual(box.messages.filter((message) => arrived.includes(message.id)).map((message) => String(message.history)), ['9999', '10006']);
  assert.equal(first!.complete, true);
  const fetched = gmailSince(from).filter((url) => /\/messages\/[A-Za-z0-9]+\?/.test(url)).map((url) => /\/messages\/([A-Za-z0-9]+)\?/.exec(url)![1]);
  assert.deepEqual(fetched.filter((id) => id!.startsWith('endout')), [], 'nothing past the end was asked for in this pass');
  assert.equal((await rowOf(account))!.bookmark, end, 'the bookmark is the end the pass fixed');
  assert.deepEqual((await messagesOf(account)).map((message) => message.provider_id), ['end00000', ...ids].sort());
  // The next pass starts after the end, and notices what arrived.
  const fromNext = it.gmail.requests.length;
  const [next] = await check(account);
  assert.equal(new URL(gmailSince(fromNext)[0]!).searchParams.get('startHistoryId'), end);
  assert.deepEqual([next!.noticed, next!.complete], [2, true]);
  assert.deepEqual((await messagesOf(account)).map((message) => message.provider_id), ['end00000', ...ids, ...arrived].sort());

  // After a refused page token the pass starts again from its first page,
  // and that page now names a record past the end too: it stops there.
  const more = filled(sub, 'endre', 16, 0.05);
  const endAgain = String(box.history);
  let late = '';
  let lateRecord = '';
  let refused = false;
  it.gmailBehaves((_, url) => {
    if (!url.pathname.endsWith('/history')) {
      return 'answer';
    }
    if (!refused && url.searchParams.has('pageToken')) {
      // While the second page is asked for, one more arrives, and the token is refused.
      refused = true;
      [late] = filled(sub, 'endlate', 1, 0.01) as [string];
      lateRecord = String(box.history);
      return { status: 400, body: { error: { code: 400, errors: [{ reason: 'invalidArgument' }] } } };
    }
    if (refused && !url.searchParams.has('pageToken')) {
      // The first page, asked again: the record of the end, then one past it.
      return { status: 200, body: { history: [{ id: endAgain, messagesAdded: [{ message: { id: more.at(-1), threadId: `t${more.at(-1)}` } }] }, { id: lateRecord, messagesAdded: [{ message: { id: late, threadId: `t${late}` } }] }], historyId: lateRecord } };
    }
    return 'answer';
  });
  const fromAgain = it.gmail.requests.length;
  const [again] = await check(account);
  it.gmailBehaves(() => 'answer');
  assert.equal(refused, true);
  assert.equal(again!.complete, true);
  assert.equal(gmailSince(fromAgain).some((url) => url.includes(`/messages/${late}?`)), false, 'the record past the end was not read');
  assert.equal((await rowOf(account))!.bookmark, endAgain);
  await checkToTheEnd(account);
  const all = (await messagesOf(account)).map((message) => message.provider_id);
  assert.ok([...more, late].every((id) => all.filter((one) => one === id).length === 1), 'every message once');
});

// A good answer over the 64 KB Gmail's answers are read to.
const TOO_LARGE = { status: 200, body: { history: [], historyId: '1', padding: 'x'.repeat(80_000) } } as const;

test('a history page too large to read is asked for again from its first page at half the size, kept between calls, and back to 15 when the pass completes', async () => {
  const sub = newSub();
  const box = it.gmail.mailbox(sub);
  box.add({ id: 'big00000', at: hoursAgo(5) });
  const account = await it.connect(sub);
  await checkToTheEnd(account);
  const ids = filled(sub, 'bigh', 10, 0.5);
  const sizeOf = (url: string) => new URL(url).searchParams.get('maxResults');
  // Fifteen records a page is too large; seven is not. The second page of
  // seven fails once on Google's side.
  let failed = false;
  it.gmailBehaves((_, url) => {
    if (!url.pathname.endsWith('/history')) {
      return 'answer';
    }
    if (url.searchParams.get('maxResults') === '15') {
      return TOO_LARGE;
    }
    if (!failed && url.searchParams.has('pageToken')) {
      failed = true;
      return { status: 503 };
    }
    return 'answer';
  });
  const from = it.gmail.requests.length;
  const [cut] = await check(account);
  assert.equal(cut!.result, 'not_reachable');
  const history = gmailSince(from).filter((url) => url.includes('/history?'));
  // Exactly: fifteen, too large; seven from the first page; then its second page.
  assert.deepEqual(history.map((url) => [sizeOf(url), new URL(url).searchParams.has('pageToken')]), [['15', false], ['7', false], ['7', true]]);
  assert.equal((await rowOf(account) as unknown as { history_size: number }).history_size, 7, 'the size is kept between calls');
  // The next check carries on at seven, from that page, and completes.
  const fromNext = it.gmail.requests.length;
  const [next] = await check(account);
  assert.deepEqual([next!.result, next!.complete], ['checked', true]);
  const nextHistory = gmailSince(fromNext).filter((url) => url.includes('/history?'));
  assert.deepEqual(nextHistory.map((url) => [sizeOf(url), new URL(url).searchParams.has('pageToken')]), [['7', true]]);
  assert.equal((await rowOf(account) as unknown as { history_size: number }).history_size, 15, 'back to fifteen once the pass completed');
  it.gmailBehaves(() => 'answer');
  assert.deepEqual((await messagesOf(account)).map((message) => message.provider_id), ['big00000', ...ids].sort());
  // And the pass after asks for fifteen.
  const fromLast = it.gmail.requests.length;
  await check(account);
  assert.equal(sizeOf(gmailSince(fromLast)[0]!), '15');
});

test('a single history record too large to read starts a look back: a new bookmark from the profile, and the record\'s messages are noticed', async () => {
  const sub = newSub();
  const box = it.gmail.mailbox(sub);
  box.add({ id: 'one00000', at: hoursAgo(5) });
  const account = await it.connect(sub);
  await checkToTheEnd(account);
  const old = (await rowOf(account))!.bookmark!;
  // One record that adds 40 messages, too large to read at every size.
  const ids = box.addTogether(Array.from({ length: 40 }, (_, at) => ({ id: `onerec${String(at).padStart(3, '0')}`, at: hoursAgo(1) - at * 1000 }))).map((message) => message.id);
  it.gmailBehaves((_, url) => (url.pathname.endsWith('/history') && url.searchParams.get('startHistoryId') === old ? TOO_LARGE : 'answer'));
  const from = it.gmail.requests.length;
  await check(account);
  const asked = gmailSince(from).map((url) => [new URL(url).pathname.split('/').at(-1), new URL(url).searchParams.get('maxResults')]);
  assert.deepEqual(asked.slice(0, 7), [['history', '15'], ['history', '7'], ['history', '3'], ['history', '1'], ['profile', null], ['history', '15'], ['messages', '500']]);
  assert.equal((await rowOf(account))!.bookmark, String(box.history), 'a new bookmark from the profile');
  await checkToTheEnd(account);
  it.gmailBehaves(() => 'answer');
  assert.deepEqual((await messagesOf(account)).map((message) => message.provider_id), ['one00000', ...ids].sort());
});

// A mailbox of `count` messages a minute apart, checked once and its reach's
// end then passed: its next check walks the listing that may confirm the look
// back, and then a later pass begun after it.
async function readyToConfirm(prefix: string, count = 3): Promise<{ sub: string; account: string; ids: string[] }> {
  const sub = newSub();
  const ids = it.gmail.mailbox(sub).addTogether(Array.from({ length: count }, (_, one) => ({ id: `${prefix}${String(one).padStart(4, '0')}`, at: hoursAgo(2) - one * 60_000 }))).map((message) => message.id);
  const account = await it.connect(sub);
  await check(account);
  assert.equal((await rowOf(account))!.look_settle, 1, 'it waits for its reach\'s end');
  await it.passReachEnds();
  return { sub, account, ids };
}

// The kinds of the Gmail requests since `from`: the last part of each address,
// with whether it carried a page token.
function kindsSince(from: number): string[] {
  return gmailSince(from).map((url) => {
    const address = new URL(url);
    const kind = address.pathname.split('/').at(-1)!;
    return ['history', 'messages'].includes(kind) && address.searchParams.has('pageToken') ? `${kind}+page` : ['history', 'messages', 'profile'].includes(kind) ? kind : 'message';
  });
}

// Has the `index`-th history request from now on answered with a failure on
// Google's side when it carries a page token, and calls `then` before the
// `at`-th history request is answered, if given.
function historyBehaves(options: { failPaged?: number; at?: number; then?: () => void }): void {
  let histories = 0;
  it.gmailBehaves((_, url) => {
    if (!url.pathname.endsWith('/history')) {
      return 'answer';
    }
    histories += 1;
    if (options.at === histories) {
      options.then?.();
    }
    if (options.failPaged === histories && url.searchParams.has('pageToken')) {
      return { status: 503 };
    }
    return 'answer';
  });
}

test('a look back ends only after a later pass begun after its clean listing completes with no shift, and that pass may span two calls', async () => {
  const { sub, account } = await readyToConfirm('cfa');
  const box = it.gmail.mailbox(sub);
  // While the confirming listing is asked for, twenty messages arrive, after
  // the reach's end: the later pass begun after the listing has two pages,
  // and its second fails once.
  let arrived: string[] = [];
  it.gmailBehaves((_, url) => {
    if (url.pathname.endsWith('/messages') && arrived.length === 0) {
      arrived = Array.from({ length: 20 }, (_, one) => box.add({ id: `cfanew${String(one).padStart(3, '0')}`, at: Date.now() }).id);
    }
    if (url.pathname.endsWith('/history') && url.searchParams.has('pageToken')) {
      return { status: 503 };
    }
    return 'answer';
  });
  const from = it.gmail.requests.length;
  const [first] = await check(account);
  it.gmailBehaves(() => 'answer');
  assert.equal(first!.result, 'not_reachable');
  assert.deepEqual(kindsSince(from).filter((kind) => kind !== 'message'), ['history', 'messages', 'history', 'history+page']);
  const between = (await rowOf(account))!;
  // Left part way across calls: that pass is under way, and the look back too.
  assert.deepEqual([between.look_settle, between.look_shifted, between.look_before !== null, between.page !== null], [3, 0, true, true]);
  // The next call finishes that pass, which saw no shift: the look back ends.
  const fromNext = it.gmail.requests.length;
  const [second] = await check(account);
  assert.deepEqual([second!.result, second!.complete], ['checked', true]);
  assert.deepEqual(kindsSince(fromNext).filter((kind) => kind !== 'message'), ['history+page']);
  assert.equal((await rowOf(account))!.look_before, null);
  const noticed = (await messagesOf(account)).map((message) => message.provider_id);
  assert.ok(arrived.every((id) => noticed.includes(id)));
});

test('a later pass already part way when the clean listing ended does not end the look back, however it finishes: a new one begins, and it sees the shift', async () => {
  const { sub, account, ids } = await readyToConfirm('cfb');
  const box = it.gmail.mailbox(sub);
  // As in the test above, the pass begun after the listing is left part way.
  let arrived = false;
  it.gmailBehaves((_, url) => {
    if (url.pathname.endsWith('/messages') && !arrived) {
      arrived = true;
      for (let one = 0; one < 20; one += 1) {
        box.add({ id: `cfbnew${String(one).padStart(3, '0')}`, at: Date.now() });
      }
    }
    return url.pathname.endsWith('/history') && url.searchParams.has('pageToken') ? { status: 503 } : 'answer';
  });
  await check(account);
  it.gmailBehaves(() => 'answer');
  assert.equal((await rowOf(account))!.look_settle, 3);
  // Now say that pass was already under way when the listing ended: the look
  // back still waits for a new one to begin. And a known message is deleted,
  // after the end that pass fixed: only a pass begun later sees it.
  await it.database.prepare('UPDATE sources_mail_checks SET look_settle = 2 WHERE account = ?').bind(account).run();
  box.remove(ids[0]!);
  const from = it.gmail.requests.length;
  await check(account);
  // That pass finished, and did not count. A new pass began, saw the shift,
  // and a new listing followed, confirmed by another pass.
  assert.deepEqual(kindsSince(from).filter((kind) => kind !== 'message'), ['history+page', 'history', 'messages', 'history']);
  assert.equal((await rowOf(account))!.look_before, null);
});

test('a shift found by a later pass left part way across calls starts a new listing when that pass completes', async () => {
  const { sub, account, ids } = await readyToConfirm('cfc');
  const box = it.gmail.mailbox(sub);
  // While the pass begun after the clean listing is asked for, a known message
  // is deleted and twenty new ones arrive: its first page holds the shift, and
  // its second fails once.
  historyBehaves({
    at: 2,
    then: () => {
      box.remove(ids[1]!);
      for (let one = 0; one < 20; one += 1) {
        box.add({ id: `cfcnew${String(one).padStart(3, '0')}`, at: Date.now() });
      }
    },
    failPaged: 3,
  });
  await check(account);
  it.gmailBehaves(() => 'answer');
  const between = (await rowOf(account))!;
  assert.deepEqual([between.look_settle, between.look_shifted, between.look_before !== null], [3, 1, true], 'the shift is kept with the pass left part way');
  // When that pass completes, a new listing starts, and a later pass confirms it.
  const from = it.gmail.requests.length;
  await check(account);
  assert.deepEqual(kindsSince(from).filter((kind) => kind !== 'message'), ['history+page', 'messages', 'history']);
  assert.equal((await rowOf(account))!.look_before, null);
});

test('a change that can move the listing restarts it: a known message deleted, Trash added to a known message; Spam removed from an unknown one is noticed by the later pass and does not, nor does an unknown message deleted for good', async () => {
  const fill = async (account: string) => {
    // A set-aside list as full as it may be.
    const full = JSON.stringify(Array.from({ length: 2_000 }, (_, at) => `full${String(at).padStart(12, '0')}`));
    await it.database.prepare('UPDATE sources_mail_checks SET look_skipped = ? WHERE account = ?').bind(full, account).run();
  };
  type Box = ReturnType<typeof it.gmail.mailbox>;
  const cases: { name: string; prefix: string; change(box: Box, ids: string[]): void; listings: number; noticed?: string; prepare?: (account: string, box: Box) => Promise<void> }[] = [
    {
      name: 'a message the same call noticed, deleted',
      prefix: 'chm',
      // Mail dated inside the reach arrives: that call's later pass notices it, before the listing.
      prepare: async (_, box) => void box.add({ id: 'chmlate1', at: hoursAgo(1) }),
      change: (box) => box.remove('chmlate1'),
      listings: 2,
    },
    { name: 'a draft the look back set aside, deleted', prefix: 'chx', change: (box) => box.remove('chxdraft1'), listings: 2 },
    { name: 'an unknown message deleted while the set-aside list is full', prefix: 'chf', change: (box) => box.remove('chfspam1'), listings: 2, prepare: fill },
    { name: 'a known message deleted', prefix: 'chd', change: (box, ids) => box.remove(ids[0]!), listings: 2 },
    { name: 'Trash added to a known message', prefix: 'cht', change: (box, ids) => box.relabel(ids[0]!, ['TRASH']), listings: 2 },
    { name: 'Spam removed from an unknown message', prefix: 'chs', change: (box) => box.relabel('chsspam1', [], ['SPAM']), listings: 1, noticed: 'chsspam1' },
    { name: 'an unknown message in Spam deleted for good', prefix: 'chn', change: (box) => box.remove('chnspam1'), listings: 1 },
  ];
  for (const one of cases) {
    const sub = newSub();
    const box = it.gmail.mailbox(sub);
    // A message in Spam inside the reach, which the listing leaves out, and a
    // draft, which it lists and the look back sets aside.
    box.add({ id: `${one.prefix}spam1`, at: hoursAgo(3), labels: ['SPAM'] });
    box.add({ id: `${one.prefix}draft1`, at: hoursAgo(3), labels: ['DRAFT'] });
    const ids = Array.from({ length: 3 }, (_, at) => box.add({ id: `${one.prefix}${at}`, at: hoursAgo(2) - at * 60_000 }).id);
    const account = await it.connect(sub);
    await check(account);
    await it.passReachEnds();
    await one.prepare?.(account, box);
    // The change lands while the later pass begun after the clean listing is
    // asked for, after that listing was answered.
    historyBehaves({ at: 2, then: () => one.change(box, ids) });
    const from = it.gmail.requests.length;
    await check(account);
    it.gmailBehaves(() => 'answer');
    assert.equal(kindsSince(from).filter((kind) => kind === 'messages').length, one.listings, one.name);
    assert.equal((await rowOf(account))!.look_before, null, `${one.name}: the look back ended`);
    if (one.noticed !== undefined) {
      assert.ok((await messagesOf(account)).some((message) => message.provider_id === one.noticed), `${one.name}: the message come back is noticed`);
    }
  }
});

test('a change in a history record with no ID of digits counts as above the watch', async () => {
  const { sub, account, ids } = await readyToConfirm('nid');
  const box = it.gmail.mailbox(sub);
  // The later pass begun after the clean listing is answered with a record
  // that deletes a known message and gives no ID.
  let histories = 0;
  it.gmailBehaves((_, url) => {
    if (url.pathname.endsWith('/history') && ++histories === 2) {
      box.remove(ids[0]!);
      return { status: 200, body: { history: [{ messagesDeleted: [{ message: { id: ids[0] } }] }], historyId: String(box.history) } };
    }
    return 'answer';
  });
  const from = it.gmail.requests.length;
  await check(account);
  it.gmailBehaves(() => 'answer');
  assert.equal(kindsSince(from).filter((kind) => kind === 'messages').length, 2, 'a new listing followed the shift');
  assert.equal((await rowOf(account))!.look_before, null);
});

test('a message listed, then put in Spam before it is read, and so set aside, then taken out of Spam again, is noticed', async () => {
  const sub = newSub();
  const box = it.gmail.mailbox(sub);
  for (let one = 0; one < 3; one += 1) {
    box.add({ id: `bck${one}`, at: hoursAgo(2) - one * 60_000 });
  }
  box.add({ id: 'bckback1', at: hoursAgo(3) });
  const account = await it.connect(sub);
  // The listing names it; before the check asks for it, it goes to Spam.
  it.gmailBehaves((_, url) => {
    if (url.pathname.endsWith('/messages/bckback1') && !box.messages.find((one) => one.id === 'bckback1')!.labels.includes('SPAM')) {
      box.relabel('bckback1', ['SPAM']);
    }
    return 'answer';
  });
  await check(account);
  it.gmailBehaves(() => 'answer');
  assert.ok(JSON.parse(((await it.database.prepare('SELECT look_skipped FROM sources_mail_checks WHERE account = ?').bind(account).all<{ look_skipped: string }>()).results[0]!.look_skipped)).includes('bckback1'), 'it was set aside');
  assert.equal((await rowOf(account))!.look_settle, 1, 'the look back waits for its reach\'s end, with no listing watched');
  // It comes out of Spam while no listing is watched.
  box.relabel('bckback1', [], ['SPAM']);
  await checkToTheEnd(account);
  assert.ok((await messagesOf(account)).some((message) => message.provider_id === 'bckback1'), 'it was noticed');
});

test('a history pass stops at the first record past its end, however little that record names: records of ordinary label changes past it are not followed', async () => {
  const sub = newSub();
  const box = it.gmail.mailbox(sub);
  box.add({ id: 'lbl00000', at: hoursAgo(5) });
  const account = await it.connect(sub);
  await checkToTheEnd(account);
  const ids = filled(sub, 'lblin', 16, 0.5);
  const end = String(box.history);
  // While the second page is asked for, a known message is starred and
  // unstarred twenty times: records past the end that name no addition and no
  // change the look back watches, filling that page and the next.
  let starred = false;
  it.gmailBehaves((_, url) => {
    if (url.pathname.endsWith('/history') && url.searchParams.has('pageToken') && !starred) {
      starred = true;
      for (let one = 0; one < 20; one += 1) {
        box.relabel('lbl00000', one % 2 === 0 ? ['STARRED'] : [], one % 2 === 0 ? [] : ['STARRED']);
      }
    }
    return 'answer';
  });
  const from = it.gmail.requests.length;
  const [checked] = await check(account);
  it.gmailBehaves(() => 'answer');
  assert.equal(starred, true);
  assert.equal(checked!.complete, true);
  assert.equal(gmailSince(from).filter((url) => url.includes('/history?') && new URL(url).searchParams.has('pageToken')).length, 1, 'the page past the end was not asked for');
  assert.equal((await rowOf(account))!.bookmark, end);
  const noticed = (await messagesOf(account)).map((message) => message.provider_id);
  assert.ok(ids.every((id) => noticed.includes(id)), 'every message inside the end was noticed');
});

test("a listing begun before the reach's end and finished on a later check after it does not confirm the look back: a fresh one follows", async () => {
  const sub = newSub();
  const box = it.gmail.mailbox(sub);
  for (let one = 0; one < 4; one += 1) {
    box.add({ id: `bgn${one}`, at: hoursAgo(2) - one * 60_000 });
  }
  const account = await it.connect(sub);
  await check(account);
  assert.equal((await rowOf(account))!.look_settle, 1);
  // As after a page too large to read: two IDs a page, and walking a new
  // listing. It begins now, before the reach's end, and its second page fails.
  await it.database.prepare('UPDATE sources_mail_checks SET look_size = 2, look_settle = 0, look_page = NULL, look_found = 0 WHERE account = ?').bind(account).run();
  it.gmailBehaves((_, url) => (url.pathname.endsWith('/messages') && url.searchParams.has('pageToken') ? { status: 503 } : 'answer'));
  await check(account);
  it.gmailBehaves(() => 'answer');
  const between = (await rowOf(account))!;
  assert.deepEqual([between.look_settle, between.look_page !== null], [0, true], 'part way down a listing begun before the reach\'s end');
  // Then the reach's end passes, a moment after that listing began, and the
  // next check finishes the listing, which noticed nothing.
  const ended = new Date(Date.parse(between.look_begun_at!) + 1).toISOString();
  assert.ok(ended < new Date().toISOString());
  await it.database.prepare('UPDATE sources_mail_checks SET look_before = ?, look_lower = ? WHERE account = ?').bind(ended, ended, account).run();
  const from = it.gmail.requests.length;
  await check(account);
  const kinds = gmailSince(from).map((url) => {
    const address = new URL(url);
    return `${address.pathname.split('/').at(-1)}${address.searchParams.has('pageToken') ? '+page' : ''}`;
  });
  // It does not confirm: a fresh listing, begun after the end, does, and a later pass.
  assert.deepEqual(kinds, ['history', 'messages+page', 'messages', 'messages+page', 'history']);
  assert.equal((await rowOf(account))!.look_before, null);
});

test('a full sync while the look back waits for a new pass starts it walking again over a reach that takes over the one under way', async () => {
  const { sub, account } = await readyToConfirm('fsw');
  const box = it.gmail.mailbox(sub);
  const before = (await rowOf(account))!;
  // While the pass begun after the clean listing is asked for, Gmail stops
  // keeping history from the bookmark.
  historyBehaves({ at: 2, then: () => box.forgetHistory() });
  await check(account);
  it.gmailBehaves(() => 'answer');
  const after = (await rowOf(account))!;
  // A new look back, walking, then waiting for its own reach's end: it did not end.
  assert.notEqual(after.look_before, null, 'the look back did not end');
  assert.equal(after.look_settle, 1);
  assert.ok(after.look_after! <= before.look_after!, 'its reach takes over the one under way');
  assert.equal(after.bookmark, String(box.history));
});

test("a full sync's reach covers the gap: a 20-day gap under a 14-day setting, a look back under way taken over, a bookmark with no time the whole 90 days, and never more than 90 days back", async () => {
  const day = 86_400_000;
  const known = async (prefix: string) => {
    const sub = newSub();
    const box = it.gmail.mailbox(sub);
    box.add({ id: `${prefix}0000`, at: hoursAgo(5) });
    const account = await it.connect(sub);
    await checkToTheEnd(account);
    return { sub, box, account };
  };
  // A gap of 20 days: the bookmark was known good then, and a message of 18
  // days ago is named only by the history Gmail no longer keeps.
  const gap = await known('gap');
  await it.database.prepare('UPDATE sources_mail_checks SET bookmark_at = ? WHERE account = ?').bind(new Date(Date.now() - 20 * day).toISOString(), gap.account).run();
  gap.box.add({ id: 'gap18day', at: Date.now() - 18 * day });
  gap.box.forgetHistory();
  await check(gap.account);
  const reach = Date.parse((await rowOf(gap.account))!.look_after!);
  assert.ok(Math.abs(reach - (Date.now() - 20 * day - 3_600_000)) < 60_000, 'the reach starts an hour before the bookmark was known good');
  await checkToTheEnd(gap.account);
  assert.ok((await messagesOf(gap.account)).some((message) => message.provider_id === 'gap18day'), 'the gap\'s message is noticed');

  // A look back under way that reaches 25 days back is taken over, not narrowed.
  const over = await known('ovr');
  const reaches = new Date(Date.now() - 25 * day).toISOString();
  await it.database.prepare('UPDATE sources_mail_checks SET look_after = ?, look_before = ?, look_lower = ? WHERE account = ?').bind(reaches, new Date(Date.now() + 3_000_000).toISOString(), new Date(Date.now() + 3_000_000).toISOString(), over.account).run();
  over.box.add({ id: 'ovr24day', at: Date.now() - 24 * day });
  over.box.forgetHistory();
  await check(over.account);
  assert.equal((await rowOf(over.account))!.look_after, reaches);
  await checkToTheEnd(over.account);
  assert.ok((await messagesOf(over.account)).some((message) => message.provider_id === 'ovr24day'));

  // A bookmark with no time of when it was known good, as on a row from
  // before that time was kept: its last complete check was moments ago, but
  // a message of 60 days ago is named only by the history Gmail no longer
  // keeps. The reach is the whole 90 days.
  const older = await known('old');
  await it.database.prepare('UPDATE sources_mail_checks SET bookmark_at = NULL, checked_at = ? WHERE account = ?').bind(new Date(Date.now() - 600_000).toISOString(), older.account).run();
  older.box.add({ id: 'old60day', at: Date.now() - 60 * day });
  older.box.forgetHistory();
  await check(older.account);
  const whole = Date.parse((await rowOf(older.account))!.look_after!);
  assert.ok(Math.abs(whole - (Date.now() - 90 * day)) < 60_000, 'ninety days back, whatever the last complete check');
  await checkToTheEnd(older.account);
  assert.ok((await messagesOf(older.account)).some((message) => message.provider_id === 'old60day'), 'the gap\'s message is noticed');

  // A gap of 120 days reaches 90 days back, no further.
  const long = await known('lng');
  await it.database.prepare('UPDATE sources_mail_checks SET bookmark_at = ? WHERE account = ?').bind(new Date(Date.now() - 120 * day).toISOString(), long.account).run();
  long.box.forgetHistory();
  await check(long.account);
  const capped = Date.parse((await rowOf(long.account))!.look_after!);
  assert.ok(Math.abs(capped - (Date.now() - 90 * day)) < 60_000, 'ninety days back');
});

test('the bookmark is known good from before the first page of the pass that fixed it, even when that pass spans calls', async () => {
  const sub = newSub();
  const box = it.gmail.mailbox(sub);
  box.add({ id: 'kng00000', at: hoursAgo(5) });
  const account = await it.connect(sub);
  await checkToTheEnd(account);
  filled(sub, 'kngx', 20, 0.5);
  const startedAt = new Date().toISOString();
  historyBehaves({ failPaged: 2 });
  await check(account);
  it.gmailBehaves(() => 'answer');
  const between = (await rowOf(account))!;
  assert.notEqual(between.history_end, null, 'the pass is part way');
  const secondAt = new Date().toISOString();
  await check(account);
  const row = (await rowOf(account))!;
  assert.equal(row.history_end, null);
  assert.ok(row.bookmark_at! >= startedAt && row.bookmark_at! < secondAt, `${row.bookmark_at} is from the first call`);
});

test('a message gone by the time it is fetched is not noticed and does not hold the page back', async () => {
  const sub = newSub();
  const ids = filled(sub, 'gon', 4);
  const account = await it.connect(sub);
  const box = it.gmail.mailbox(sub);
  it.gmailBehaves((_, url) => {
    if (url.pathname.endsWith(`/messages/${ids[1]}`)) {
      box.remove(ids[1]!);
    }
    return 'answer';
  });
  const calls = await checkToTheEnd(account);
  it.gmailBehaves(() => 'answer');
  assert.equal(calls.reduce((sum, one) => sum + one.noticed, 0), 3);
  assert.deepEqual((await messagesOf(account)).map((message) => message.provider_id), [ids[0], ids[2], ids[3]].sort());
});

test('Gmail that does not answer is not reachable once the wait has run out, and nothing changes', async () => {
  const quick = await mailSetUp({ waitMs: 100 });
  try {
    const sub = newSub();
    quick.gmail.mailbox(sub).add({ id: 'wait0001', at: hoursAgo(1) });
    const account = await quick.connect(sub);
    quick.gmailBehaves(() => 'no_answer');
    const started = Date.now();
    const answer = await quick.run(you, 'mail_check', { account });
    assert.ok(Date.now() - started < 5000);
    assert.equal((answer.entries as Entry[])[0]!.result, 'not_reachable');
    const row = (await quick.database.prepare('SELECT bookmark, checked_at, claim FROM sources_mail_checks WHERE account = ?').bind(account).all<CheckRow>()).results[0]!;
    assert.deepEqual([row.bookmark, row.checked_at, row.claim], [null, null, null]);
    assert.equal((await quick.database.prepare('SELECT COUNT(*) AS n FROM sources_messages').all<{ n: number }>()).results[0]!.n, 0);
  } finally {
    await quick.close();
  }
});

test("a message's time: Gmail's internal date, else its Date header when it is not in the future, else when it was noticed; one answered with only its ID, labels and headers is noticed, its thread from the list or history", async () => {
  // Gmail answering with all it is seen to: the internal date wins over a Date header that says otherwise.
  const sub = newSub();
  const box = it.gmail.mailbox(sub);
  const at = Date.UTC(2026, 10, 20, 9, 15, 30, 250);
  box.add({ id: 'tim00001', at: Math.min(at, hoursAgo(30)), date: 'Mon, 02 Feb 2026 08:00:00 +0000' });
  const account = await it.connect(sub);
  await checkToTheEnd(account);
  assert.equal((await messagesOf(account))[0]!.happened_at, new Date(Math.min(at, hoursAgo(30))).toISOString());

  // Gmail answering with only what its page promises for metadata: the ID,
  // the labels and the Date header asked for.
  const shared = it;
  it = await mailSetUp({ minimal: 'documented' });
  try {
    const sub = newSub();
    const box = it.gmail.mailbox(sub);
    box.add({ id: 'doc00001', thread: 'tdoc-a', at: hoursAgo(30), date: 'Fri, 27 Nov 2026 11:22:33 +0000' });
    box.add({ id: 'doc00002', thread: 'tdoc-b', at: hoursAgo(3), labels: ['SENT'], date: null });
    box.add({ id: 'doc00003', thread: 'tdoc-c', at: hoursAgo(2), date: new Date(Date.now() + 86_400_000).toUTCString() });
    box.add({ id: 'doc00004', thread: 'tdoc-d', at: hoursAgo(2), date: 'when the snow melts' });
    const account = await it.connect(sub);
    const before = Date.now();
    await checkToTheEnd(account);
    // Then the history: its entries carry the thread too.
    box.add({ id: 'doc00005', thread: 'tdoc-e', at: hoursAgo(0.2), date: 'Sat, 28 Nov 2026 07:05:00 -0500' });
    await checkToTheEnd(account);
    const noticed = await messagesOf(account);
    assert.deepEqual(noticed.map((message) => [message.provider_id, message.thread, message.hints]), [
      ['doc00001', 'tdoc-a', ['INBOX', 'UNREAD']],
      ['doc00002', 'tdoc-b', ['SENT']],
      ['doc00003', 'tdoc-c', ['INBOX', 'UNREAD']],
      ['doc00004', 'tdoc-d', ['INBOX', 'UNREAD']],
      ['doc00005', 'tdoc-e', ['INBOX', 'UNREAD']],
    ]);
    const times = Object.fromEntries(noticed.map((message) => [message.provider_id, message]));
    // The Date header, when it reads as a time not in the future.
    assert.equal(times.doc00001!.happened_at, '2026-11-27T11:22:33.000Z');
    assert.equal(times.doc00005!.happened_at, '2026-11-28T12:05:00.000Z');
    // No Date header, one in the future, one that is no time: when it was noticed.
    for (const id of ['doc00002', 'doc00003', 'doc00004']) {
      assert.equal(times[id]!.happened_at, times[id]!.noticed_at, `${id}: when it happened is taken as when it was noticed`);
      assert.ok(Date.parse(times[id]!.noticed_at) >= before);
    }
  } finally {
    await it.close();
    it = shared;
  }
});

test('a look back cut off between calls while the list changes, a message already noticed deleted, misses nothing', async () => {
  const sub = newSub();
  const box = it.gmail.mailbox(sub);
  // More than one page of one day: 520 messages within the newest slice, and
  // a few in older ones.
  const ids: string[] = [];
  box.addTogether(
    Array.from({ length: 520 }, (_, at) => {
      const id = `lst${String(at).padStart(5, '0')}`;
      ids.push(id);
      return { id, at: Date.now() - 60_000 - at * 60_000 };
    }),
  );
  for (const days of [3, 6, 9]) {
    const id = `old${days}`;
    ids.push(id);
    box.add({ id, at: hoursAgo(days * 24) });
  }
  const account = await it.connect(sub);
  await check(account);
  assert.notEqual((await rowOf(account))!.look_before, null, 'the look back is still under way');
  const noticedFirst = (await messagesOf(account)).map((message) => message.provider_id);
  assert.ok(noticedFirst.length > 0);
  // Between calls, one message the first call noticed is deleted for good, so
  // everything after it in the list moves up by one.
  box.remove(noticedFirst[0]!);
  const survivors = ids.filter((id) => id !== noticedFirst[0]);
  await checkToTheEnd(account, 60);
  const noticed = new Set((await messagesOf(account)).map((message) => message.provider_id));
  assert.deepEqual(survivors.filter((id) => !noticed.has(id)), [], 'every message still there was noticed');
});

test('a listing in which something new was found is walked again before the look back ends, so a message its first listing left out is still found', async () => {
  const sub = newSub();
  const box = it.gmail.mailbox(sub);
  for (const id of ['rel00001', 'rel00002', 'rel00003']) {
    box.add({ id, at: hoursAgo(2) });
  }
  const account = await it.connect(sub);
  // The first listing answers without one of the three, as a list read while
  // it changes can; every later one is answered as Gmail would.
  let first = true;
  it.gmailBehaves((_, url) => {
    if (first && url.pathname.endsWith('/messages')) {
      first = false;
      return { status: 200, body: { messages: [{ id: 'rel00001', threadId: 'trel00001' }, { id: 'rel00002', threadId: 'trel00002' }] } };
    }
    return 'answer';
  });
  await checkToTheEnd(account);
  it.gmailBehaves(() => 'answer');
  assert.equal(first, false);
  assert.deepEqual((await messagesOf(account)).map((message) => message.provider_id), ['rel00001', 'rel00002', 'rel00003'], 'the re-listing found the one left out');
});

test('a mailbox that needs sign-in takes no turn: over a few calls every connected mailbox is checked, and every one that needs sign-in says so each time', async () => {
  const shared = it;
  it = await mailSetUp();
  try {
    // Two that need sign-in, made first so that they were never tried.
    const waiting: string[] = [];
    for (let one = 0; one < 2; one += 1) {
      const account = await it.connect(newSub());
      it.tokenBehaves(() => 'reject');
      assert.equal((await it.connections.signIn(account)).kind, 'needs_sign_in');
      it.tokenBehaves(() => 'answer');
      waiting.push(account);
    }
    const connected: string[] = [];
    for (let one = 0; one < 6; one += 1) {
      const sub = newSub();
      it.gmail.mailbox(sub).add({ id: `turn${one}`, at: hoursAgo(2) });
      connected.push(await it.connect(sub));
    }
    for (let call = 0; call < 2; call += 1) {
      const entries = await check();
      for (const account of waiting) {
        assert.equal(entries.find((entry) => entry.account === account)!.result, 'needs_sign_in');
      }
    }
    const tried = (await it.database.prepare('SELECT account, tried_at FROM sources_mail_checks').all<{ account: string; tried_at: string | null }>()).results;
    for (const account of connected) {
      assert.notEqual(tried.find((row) => row.account === account)?.tried_at ?? null, null, `${account} had a turn`);
    }
    for (const account of waiting) {
      assert.equal(tried.find((row) => row.account === account)?.tried_at ?? null, null, 'a mailbox that needs sign-in took no turn');
    }
  } finally {
    await it.close();
    it = shared;
  }
});

test('four mailboxes that cannot be opened do not keep a fifth from its turn, and record no try', async () => {
  const shared = it;
  it = await mailSetUp();
  try {
    const accounts: string[] = [];
    for (let one = 0; one < 5; one += 1) {
      const sub = newSub();
      it.gmail.mailbox(sub).add({ id: `fth${one}`, at: hoursAgo(2) });
      accounts.push(await it.connect(sub));
    }
    // Made, and named, in one order: the fifth is the last either way. The
    // four before it throw while their sign-in is renewed, so they record no try.
    accounts.sort();
    for (const [at, account] of accounts.entries()) {
      await it.database.prepare('UPDATE connections_accounts SET made_at = ? WHERE id = ?').bind(new Date(Date.UTC(2026, 10, 1, 9, at)).toISOString(), account).run();
    }
    const [fifth] = accounts.splice(4, 1);
    const throwing = { ...it.connections, openMailbox: async (id: string) => (accounts.includes(id) ? Promise.reject(new Error('made to fail')) : it.connections.openMailbox(id)) };
    const results: Entry[][] = [];
    for (let call = 0; call < 2; call += 1) {
      results.push((await checkMail(it.store, throwing as typeof it.connections, { by: 'you' })) as Entry[]);
    }
    // The four took the first turns, and could not be opened: not checked
    // this time. By the second call the fifth has had its turn.
    assert.deepEqual(results[0]!.filter((entry) => accounts.includes(entry.account)).map((entry) => entry.result), ['later', 'later', 'later', 'later']);
    assert.equal(results[1]!.find((entry) => entry.account === fifth)!.result, 'checked');
    const rows = (await it.database.prepare('SELECT account, tried_at, turn_at FROM sources_mail_checks').all<{ account: string; tried_at: string | null; turn_at: string | null }>()).results;
    for (const account of accounts) {
      const row = rows.find((one) => one.account === account)!;
      assert.equal(row.tried_at, null, 'a mailbox that could not be opened records no try');
      assert.notEqual(row.turn_at, null, 'and it still took its turn');
    }
  } finally {
    await it.close();
    it = shared;
  }
});

test('history records that each name over a hundred messages: the whole call, the door included, stays under 50 queries and 45 requests, and keeps its progress', async () => {
  const shared = it;
  it = await mailSetUp();
  try {
    const subs: string[] = [];
    for (let one = 0; one < 5; one += 1) {
      const sub = newSub();
      subs.push(sub);
      it.gmail.mailbox(sub).add({ id: `hst${one}first`, at: hoursAgo(2) });
      const account = await it.connect(sub);
      await checkToTheEnd(account);
    }
    // Each mailbox gains records of 120 messages each.
    for (const sub of subs) {
      for (let record = 0; record < 3; record += 1) {
        it.gmail.mailbox(sub).addTogether(Array.from({ length: 120 }, (_, at) => ({ id: `h${sub.slice(-4)}r${record}m${at}`, at: hoursAgo(0.5) })));
      }
    }
    for (let call = 0; call < 3; call += 1) {
      const { answer, requests, queries } = await it.counted('mail_check');
      assert.ok(requests <= 45, `${requests} requests`);
      assert.ok(queries < 50, `${queries} queries`);
      assert.ok((answer.entries as Entry[]).some((entry) => entry.noticed > 0), 'progress was kept');
    }
  } finally {
    await it.close();
    it = shared;
  }
});

test('a check stops before its query budget runs out, with its progress kept, as it stops at the request limit', async () => {
  const sub = newSub();
  filled(sub, 'qry', 5);
  const account = await it.connect(sub);
  // A renewal that took nearly every query a check may make in one call.
  const greedy = { ...it.connections, openMailbox: async (id: string) => ({ ...(await it.connections.openMailbox(id)), queries: 34 }) };
  const from = it.gmail.requests.length;
  const checked = await checkMail(it.store, greedy as typeof it.connections, { account, by: 'you' });
  assert.notEqual(checked, 'unknown_account');
  const [entry] = checked as Entry[];
  assert.deepEqual([entry!.result, entry!.complete], ['checked', false]);
  assert.deepEqual(gmailSince(from), [], 'no listing or look-up was asked for that the budget could not pay for');
  // It landed: its try is kept and its claim given up.
  const row = (await rowOf(account))!;
  assert.deepEqual([row.tried, row.claim], ['checked', null]);
  await checkToTheEnd(account);
  assert.equal((await messagesOf(account)).length, 5);
});

test('one entry Gmail lists with an ID that is not of its form does not hold the pass back: the good ones are noticed and the pass finishes', async () => {
  const sub = newSub();
  const good = filled(sub, 'bad', 3);
  const account = await it.connect(sub);
  // Every listing answers with the three, and one entry whose ID is not of its form.
  it.gmailBehaves((_, url) =>
    url.pathname.endsWith('/messages') ? { status: 200, body: { messages: [...good.map((id) => ({ id, threadId: `t${id}` })), { id: 'not an id', threadId: 'tx' }] } } : 'answer',
  );
  await checkToTheEnd(account);
  it.gmailBehaves(() => 'answer');
  assert.deepEqual((await messagesOf(account)).map((message) => message.provider_id), [...good].sort());
  assert.notEqual((await rowOf(account))!.checked_at, null, 'the pass finished');
});

test('whether a message is left out is read from every label Gmail returned, before the labels kept as hints are cut to fifty', async () => {
  const sub = newSub();
  const box = it.gmail.mailbox(sub);
  box.add({ id: 'lab00000', at: hoursAgo(3) });
  const account = await it.connect(sub);
  await checkToTheEnd(account);
  const fifty = Array.from({ length: 55 }, (_, at) => `Label_${at}`);
  box.add({ id: 'lab00001', at: hoursAgo(0.3), labels: [...fifty, 'SPAM'] });
  box.add({ id: 'lab00002', at: hoursAgo(0.3), labels: [...fifty, 'INBOX'] });
  await checkToTheEnd(account);
  const noticed = await messagesOf(account);
  assert.deepEqual(noticed.map((message) => message.provider_id), ['lab00000', 'lab00002']);
  assert.deepEqual(noticed[1]!.hints, fifty.slice(0, 50));
});

test('four mailboxes share a call and one has a day of 1,600 messages: every call notices some of them, new mail is noticed by the next check, and "mail last checked" moves', async () => {
  const shared = it;
  it = await mailSetUp();
  try {
    const subs = [newSub(), newSub(), newSub(), newSub()];
    const busy = it.gmail.mailbox(subs[0]!);
    const now = Date.now();
    busy.addTogether(Array.from({ length: 1600 }, (_, at) => ({ id: `day${String(at).padStart(5, '0')}`, at: now - 60_000 - at * 50_000 })));
    const accounts: string[] = [];
    for (const sub of subs) {
      it.gmail.mailbox(sub).add({ id: `own${sub.slice(-4)}`, at: hoursAgo(1) });
      accounts.push(await it.connect(sub));
    }
    const busyAccount = accounts[0]!;
    const look = async () => (await rowOf(busyAccount))!.look_before;
    let checkedBefore = null as string | null;
    for (let call = 1; call <= 6; call += 1) {
      const noticedBefore = (await messagesOf(busyAccount)).length;
      const { answer, requests, queries } = await it.counted('mail_check');
      assert.ok(requests <= 45 && queries < 50, `call ${call}: ${requests} requests, ${queries} queries`);
      const entries = answer.entries as Entry[];
      assert.equal(entries.length, 4);
      const mine = entries.find((entry) => entry.account === busyAccount)!;
      assert.equal(mine.complete, true, `call ${call}: the later pass completed`);
      const checked = (await rowOf(busyAccount))!.checked_at!;
      assert.ok(checkedBefore === null || checked > checkedBefore, `call ${call}: "mail last checked" moved`);
      checkedBefore = checked;
      assert.ok((await messagesOf(busyAccount)).length > noticedBefore, `call ${call}: noticed some of the day`);
      if (call === 3) {
        // Mail arrives while the look back is under way.
        busy.add({ id: 'arrived01', at: Date.now() });
      }
      if (call === 4) {
        assert.ok((await messagesOf(busyAccount)).some((message) => message.provider_id === 'arrived01'), 'the next check noticed what arrived');
        assert.notEqual(await look(), null, 'the look back is still under way');
      }
    }
  } finally {
    await it.close();
    it = shared;
  }
});

// The look back's listings asked for since `from`: each one's search words,
// page token and page size.
function listingsSince(from: number): { q: string; page: string | null; size: string | null }[] {
  return gmailSince(from)
    .filter((url) => new URL(url).pathname.endsWith('/messages'))
    .map((url) => {
      const query = new URL(url).searchParams;
      return { q: query.get('q')!, page: query.get('pageToken'), size: query.get('maxResults') };
    });
}

test('a look back lists its reach once and confirms it: every message in one second over two pages, and four in the next older second across a page edge moved by a deletion mid-walk, each noticed once, and it ends only after a whole clean listing in a later call', async () => {
  const sub = newSub();
  const box = it.gmail.mailbox(sub);
  // All in whole seconds two hours back: 998 in one second, then four in the
  // second before it, which the listing's edge at 1,000 runs through, then
  // a hundred older.
  const second = Math.floor(hoursAgo(2) / 1000) * 1000;
  const ids: string[] = [];
  const add = (prefix: string, count: number, at: number) =>
    box.addTogether(Array.from({ length: count }, (_, one) => ({ id: `${prefix}${String(one).padStart(4, '0')}`, at: at + (one % 1000) }))).forEach((message) => ids.push(message.id));
  add('sam', 998, second);
  add('edg', 4, second - 1000);
  add('old', 100, second - 2000);
  const account = await it.connect(sub);
  const calls: Entry[] = [];
  let deleted = '';
  let lastFrom = 0;
  for (let call = 0; ; call += 1) {
    assert.ok(call < 40, 'the look back reaches its end');
    lastFrom = it.gmail.requests.length;
    const [entry] = await check(account);
    calls.push(entry!);
    await it.passReachEnds();
    const row = (await rowOf(account))!;
    if (row.look_before === null) {
      break;
    }
    // Once the walk is on the second page, a message noticed on the first is
    // deleted for good, so every later entry moves up by one, and the first
    // of the second page moves onto the first.
    if (deleted === '' && row.look_page !== null) {
      deleted = (await messagesOf(account)).map((message) => message.provider_id).find((id) => id.startsWith('sam'))!;
      box.remove(deleted);
    }
  }
  assert.notEqual(deleted, '', 'the walk reached its second page');
  const noticed = (await messagesOf(account)).map((message) => message.provider_id);
  assert.equal(new Set(noticed).size, noticed.length, 'nothing twice');
  assert.deepEqual(ids.filter((id) => !noticed.includes(id)), [], 'every message noticed');
  // The look back ended after the call it began in, and only once a whole
  // listing, all three of its pages from the first, asked for no message,
  // and a later pass begun after it saw no shift.
  assert.ok(calls.length >= 3);
  const last = gmailSince(lastFrom);
  const lastListing = last.findLastIndex((url) => new URL(url).pathname.endsWith('/messages') && !new URL(url).searchParams.has('pageToken'));
  const after = last.slice(lastListing).map((url) => new URL(url));
  assert.deepEqual(after.map((url) => [url.pathname.split('/').at(-1), url.searchParams.has('pageToken')]), [['messages', false], ['messages', true], ['messages', true], ['history', false]]);
});

test("a look back's reach is the same whole seconds on every call, however its start falls inside a second", async () => {
  const sub = newSub();
  filled(sub, 'sec', 120);
  const account = await it.connect(sub);
  await check(account);
  // The edges as a look back that began an hour and seven and a half seconds
  // ago, half way through a second, keeps them: not the clock now. Its
  // reach's end has passed, so its listings may confirm it.
  const began = Math.floor(Date.now() / 1000) * 1000 - 3_600_000 - 7_000 + 500;
  const after = began - 14 * 86_400_000;
  const before = began + 3_600_000;
  await it.database.prepare('UPDATE sources_mail_checks SET look_after = ?, look_before = ?, look_lower = ? WHERE account = ?').bind(new Date(after).toISOString(), new Date(before).toISOString(), new Date(before).toISOString(), account).run();
  const from = it.gmail.requests.length;
  await checkToTheEnd(account);
  const asked = listingsSince(from);
  assert.ok(asked.length >= 3, JSON.stringify(asked));
  // Rounded outwards once: down for its start, up for its end.
  for (const listing of asked) {
    assert.equal(listing.q, `after:${(after - 500) / 1000} before:${(before + 500) / 1000}`);
  }
});

test("a confirming listing waits for the reach's end: an empty mailbox's look back asks for no listing until then, and ends after it", async () => {
  const sub = newSub();
  const account = await it.connect(sub);
  const from = it.gmail.requests.length;
  const asked = () => gmailSince(from).map((url) => new URL(url).pathname.split('/').at(-1));
  // Its first listing notices nothing before the reach's end: it waits.
  await check(account);
  assert.equal((await rowOf(account))!.look_settle, 1);
  assert.deepEqual(asked(), ['profile', 'history', 'messages']);
  // While it waits, a check asks only for the history.
  for (let call = 0; call < 2; call += 1) {
    const [entry] = await check(account);
    assert.deepEqual([entry!.result, entry!.complete], ['checked', true]);
  }
  assert.deepEqual(asked(), ['profile', 'history', 'messages', 'history', 'history']);
  assert.notEqual((await rowOf(account))!.look_before, null, 'still under way');
  // Once the reach's end has passed: a listing, which notices nothing, a later
  // pass begun after it, and the look back ends.
  await it.passReachEnds();
  await check(account);
  assert.deepEqual(asked().slice(5), ['history', 'messages', 'history']);
  assert.equal((await rowOf(account))!.look_before, null);
});

test("a page token Gmail refuses starts the look back's listing again from its first page, and nothing is noticed twice", async () => {
  const sub = newSub();
  // Two pages of mail, a minute apart.
  const ids = it.gmail.mailbox(sub).addTogether(Array.from({ length: 520 }, (_, one) => ({ id: `ref${String(one).padStart(4, '0')}`, at: hoursAgo(1) - one * 60_000 }))).map((message) => message.id);
  const account = await it.connect(sub);
  // Until the walk is on the listing's second page.
  for (let call = 0; (await rowOf(account))?.look_page == null; call += 1) {
    assert.ok(call < 20);
    await check(account);
  }
  let refused = false;
  it.gmailBehaves((_, url) =>
    !refused && url.pathname.endsWith('/messages') && url.searchParams.has('pageToken') ? ((refused = true), { status: 400, body: { error: { code: 400, errors: [{ reason: 'invalidArgument' }] } } }) : 'answer',
  );
  const from = it.gmail.requests.length;
  await check(account);
  it.gmailBehaves(() => 'answer');
  assert.equal(refused, true);
  const asked = listingsSince(from);
  assert.deepEqual(asked.slice(0, 2).map((listing) => listing.page === null), [false, true], 'refused, then from the first page');
  await checkToTheEnd(account, 40);
  const noticed = (await messagesOf(account)).map((message) => message.provider_id);
  assert.deepEqual(noticed, [...ids].sort());
});

test('a listing page too large to read is asked for smaller: from its first page at half the size, kept between calls, and back to 500 when the look back ends', async () => {
  const sub = newSub();
  const ids = filled(sub, 'lsz', 300);
  const account = await it.connect(sub);
  // Five hundred IDs a page is too large to read; 250 is not.
  it.gmailBehaves((_, url) => (url.pathname.endsWith('/messages') && url.searchParams.get('maxResults') === '500' ? { status: 200, body: { messages: [], padding: 'x'.repeat(80_000) } } : 'answer'));
  const from = it.gmail.requests.length;
  await check(account);
  assert.deepEqual(listingsSince(from).map((listing) => [listing.size, listing.page === null]), [['500', true], ['250', true]]);
  assert.equal((await rowOf(account))!.look_size, 250, 'the size is kept between calls');
  const fromNext = it.gmail.requests.length;
  await checkToTheEnd(account, 30);
  assert.ok(listingsSince(fromNext).every((listing) => listing.size === '250'));
  it.gmailBehaves(() => 'answer');
  assert.equal((await rowOf(account))!.look_size, 500, 'back to 500 once the look back ended');
  assert.deepEqual((await messagesOf(account)).map((message) => message.provider_id), [...ids].sort());
});

test('a 404 on the later pass while a look back is under way: a new bookmark, the look back starts again over the reach as it now is, and nothing is missed or noticed twice', async () => {
  const sub = newSub();
  // A message an hour for twelve days: a look back of many calls.
  const ids = filled(sub, 'fof', 290);
  const account = await it.connect(sub);
  // Until the look back has passed the newest hours, and is still under way.
  for (let call = 0; ; call += 1) {
    assert.ok(call < 20, 'the look back moves on');
    await check(account);
    const row = (await rowOf(account))!;
    assert.notEqual(row.look_before, null, 'the look back is under way');
    if (Date.parse(row.look_lower!) < hoursAgo(6)) {
      break;
    }
  }
  // A message in the hours the look back has passed, which only the history
  // would name, and then Gmail keeps no history from the bookmark.
  const box = it.gmail.mailbox(sub);
  box.add({ id: 'fofnew01', at: hoursAgo(2) });
  box.forgetHistory();
  const from = it.gmail.requests.length;
  await check(account);
  const asked = gmailSince(from).map((url) => new URL(url).pathname.split('/').slice(5).join('/'));
  assert.deepEqual(asked.slice(0, 3), ['history', 'profile', 'history']);
  assert.equal((await rowOf(account))!.bookmark, String(box.history), 'the new bookmark');
  await checkToTheEnd(account, 30);
  const noticed = (await messagesOf(account)).map((message) => message.provider_id);
  assert.deepEqual(noticed, [...ids, 'fofnew01'].sort());
});

test('a history page naming over 500 messages that are left out or gone, with good mail behind them: the pass gets through, by the IDs it set aside on the page, and the good mail is noticed', async () => {
  const sub = newSub();
  const box = it.gmail.mailbox(sub);
  box.add({ id: 'pos00000', at: hoursAgo(3) });
  const account = await it.connect(sub);
  await checkToTheEnd(account);
  // One record of 520: 300 spam, and 220 deleted before they are fetched.
  const spam = Array.from({ length: 300 }, (_, at) => ({ id: `spm${String(at).padStart(5, '0')}`, at: hoursAgo(0.5), labels: ['SPAM'] }));
  const gone = Array.from({ length: 220 }, (_, at) => ({ id: `gne${String(at).padStart(5, '0')}`, at: hoursAgo(0.5) }));
  box.addTogether([...spam, ...gone, { id: 'goodmail', at: hoursAgo(0.4) }]);
  for (const one of gone) {
    box.remove(one.id);
  }
  // Removing them moved the history on, but the record still names them.
  await checkToTheEnd(account, 60);
  const noticed = (await messagesOf(account)).map((message) => message.provider_id);
  assert.deepEqual(noticed, ['goodmail', 'pos00000']);
});

test('the try that finds the sign-in rejected is recorded, and a throw while opening across a sign-in again records nothing and says later', async () => {
  const sub = newSub();
  it.gmail.mailbox(sub).add({ id: 'thr00001', at: hoursAgo(2) });
  const account = await it.connect(sub);
  await checkToTheEnd(account);
  const before = (await rowOf(account))!;
  // Opening signs the mailbox in again, and then throws.
  const throwing = {
    ...it.connections,
    openMailbox: async () => {
      assert.equal(await it.connect(sub), account);
      throw new Error('made to fail');
    },
  };
  const checked = (await checkMail(it.store, throwing as typeof it.connections, { account, by: 'you' })) as Entry[];
  assert.equal(checked[0]!.result, 'later');
  const after = (await rowOf(account))!;
  assert.deepEqual([after.tried, after.tried_complete, after.claim], [before.tried, before.tried_complete, null], 'nothing was recorded for that try, and its claim was let go');

  // Google rejects the sign-in: connections marks the mailbox and raises its
  // version, and the try that found it is recorded under that version, so the
  // last try, on the row and in sort_status, is the rejection.
  it.tokenBehaves(() => 'reject');
  const [rejected] = await check(account);
  it.tokenBehaves(() => 'answer');
  assert.equal(rejected!.result, 'needs_sign_in');
  const marked = (await rowOf(account))!;
  assert.deepEqual([marked.tried, marked.tried_complete, marked.claim], ['needs_sign_in', 0, null]);
  const shown = ((await it.run(you, 'sort_status')).accounts as { account: string; last_mail_attempt: { result: string } | null }[]).find((one) => one.account === account);
  assert.equal(shown?.last_mail_attempt?.result, 'needs_sign_in');
});

test('a message whose words reach the program: the snippet, subject, sender and body arrive at the client, and none of them is kept, answered, recorded or logged', async () => {
  const shared = it;
  it = await mailSetUp({ minimal: 'everything', fields: 'ignored' });
  const logged: string[] = [];
  const kinds = ['log', 'info', 'warn', 'error', 'debug'] as const;
  const originals = kinds.map((kind) => console[kind]);
  try {
    for (const kind of kinds) {
      console[kind] = (...parts: unknown[]) => void logged.push(parts.map(String).join(' '));
    }
    const sub = newSub();
    filled(sub, 'wrd', 3);
    const account = await it.connect(sub);
    const answers = [await it.run(you, 'mail_check', { account })];
    it.gmail.mailbox(sub).add({ id: 'wrdlater', at: hoursAgo(0.1) });
    answers.push(await it.run(you, 'mail_check', { account }));
    answers.push(await it.run(you, 'sort_status'));
    // First: the words did reach the client, in Gmail's answers.
    // Gmail sends a body as base64url, so it is read the way a client reads it.
    // These mails' bodies are plain text, so there is no HTML for its marker.
    const received = it.gmail.answered.map(readableOf).join('\n');
    for (const [kind, marker] of Object.entries(WORDS).filter(([kind]) => kind !== 'address' && kind !== 'html')) {
      assert.ok(received.includes(marker), `the ${kind} reached the client`);
    }
    // Then: none of them is anywhere the program keeps or says anything.
    const everything = [await wholeDatabase(it.database), JSON.stringify(answers), JSON.stringify(await it.run(you, 'activity_list', { limit: 200 })), logged.join('\n')].join('\n');
    for (const [kind, marker] of Object.entries(WORDS)) {
      assert.equal(everything.includes(marker), false, `the ${kind} marker`);
    }
    assert.ok((await messagesOf(account)).length >= 3, 'the check noticed the mail');
  } finally {
    kinds.forEach((kind, at) => void (console[kind] = originals[at]!));
    await it.close();
    it = shared;
  }
});

test('after every kind of check in this file, cut off, refused and complete, no word of a pretend mail is anywhere in the database', async () => {
  const everything = await wholeDatabase(it.database);
  for (const [kind, marker] of Object.entries(WORDS)) {
    assert.equal(everything.includes(marker), false, `the ${kind} marker`);
  }
  assert.ok(everything.includes('new0001'), 'the checks did notice mail');
});

test('a history record read across two checks is walked by its IDs, not their place: its messages come in another order the second time, and every one is noticed once', async () => {
  const sub = newSub();
  const box = it.gmail.mailbox(sub);
  box.add({ id: 'rcd00000', at: hoursAgo(5) });
  const account = await it.connect(sub);
  await checkToTheEnd(account);
  // Seventy messages added in one record: more than one check may ask for.
  const ids = box.addTogether(Array.from({ length: 70 }, (_, one) => ({ id: `rcd1${String(one).padStart(3, '0')}`, at: hoursAgo(1) - one * 1000 }))).map((message) => message.id);
  const [first] = await check(account);
  assert.equal(first!.complete, false, 'the first check stops part way through the record');
  const part = (await messagesOf(account)).filter((message) => ids.includes(message.provider_id)).length;
  assert.ok(part > 0 && part < ids.length, `${part} of the record noticed by the first check`);
  // Gmail promises no order inside a record: the second read gives it turned.
  box.ties = 'other_way';
  await checkToTheEnd(account);
  const noticed = (await messagesOf(account)).map((message) => message.provider_id).filter((id) => ids.includes(id));
  assert.deepEqual([...noticed].sort(), [...ids].sort(), 'every message of the record is noticed, once');
});

test("a confirming listing's page read across two checks is walked by its IDs, not their place: messages of one time come in another order the second time, and none is missed", async () => {
  const sub = newSub();
  const box = it.gmail.mailbox(sub);
  const account = await it.connect(sub);
  await check(account);
  assert.equal((await rowOf(account))!.look_settle, 1, 'the first listing, over an empty mailbox, waits for the reach\'s end');
  // Sixty drafts and one message, all of one time, that search shows and no
  // history names: in the first order the message is listed last.
  const at = hoursAgo(2);
  const quiet = box.addTogether([...Array.from({ length: 60 }, (_, one) => ({ id: `lsd${String(one).padStart(3, '0')}`, at, labels: ['DRAFT'] })), { id: 'lsa00000', at }]);
  for (const message of quiet) {
    message.history = 0;
  }
  // The reach's end passes; the next listing can confirm the look back, and
  // its page is more than one check may ask for: it sets aside drafts, and stops.
  await it.passReachEnds();
  const [first] = await check(account);
  assert.equal(first!.result, 'checked');
  assert.equal((await rowOf(account))!.look_settle, 0, 'the confirming listing is part way down its page');
  assert.equal((await messagesOf(account)).some((message) => message.provider_id === 'lsa00000'), false);
  // Gmail promises no order among messages of one time: the page comes again turned.
  box.ties = 'other_way';
  await checkToTheEnd(account);
  assert.ok((await messagesOf(account)).some((message) => message.provider_id === 'lsa00000'), 'the message is noticed');
});

// A message restored from Spam or Trash while a confirming first page is part
// way walked, with the look back's set-aside list as it is, or full.
async function restoredAcrossFirstPage(label: 'SPAM' | 'TRASH', full: boolean): Promise<void> {
  const sub = newSub();
  const box = it.gmail.mailbox(sub);
  const account = await it.connect(sub);
  await check(account);
  // A message and sixty older drafts that search shows and no history
  // names; the message is listed first.
  const tag = `${label === 'SPAM' ? 's' : 't'}${full ? 'f' : 'k'}`;
  const id = `rz${tag}0000`;
  const quiet = box.addTogether([{ id, at: hoursAgo(1) }, ...Array.from({ length: 60 }, (_, one) => ({ id: `rd${tag}${String(one).padStart(3, '0')}`, at: hoursAgo(2), labels: ['DRAFT'] }))]);
  for (const message of quiet) {
    message.history = 0;
  }
  if (full) {
    const list = JSON.stringify(Array.from({ length: 2000 }, (_, one) => `full${String(one).padStart(4, '0')}`));
    await it.database.prepare('UPDATE sources_mail_checks SET look_skipped = ? WHERE account = ?').bind(list, account).run();
  }
  // The reach's end passes. The confirming listing's first page is walked:
  // the message moves into Spam or Trash just before it is read, so it is
  // set aside, and the check stops among the drafts.
  await it.passReachEnds();
  let moved = false;
  it.gmailBehaves((_, url) => {
    if (!moved && url.pathname.endsWith(`/messages/${id}`)) {
      moved = true;
      box.relabel(id, [label], ['INBOX']);
    }
    return 'answer';
  });
  await check(account);
  it.gmailBehaves(() => 'answer');
  assert.ok(moved, `the message was read while labelled ${label}`);
  const between = (await rowOf(account))!;
  assert.deepEqual([between.look_settle, between.look_page], [0, null], 'part way down the first page');
  // Then it leaves Spam or Trash. Every check from here notices it before the look back ends.
  box.relabel(id, ['INBOX'], [label]);
  for (let call = 0; ; call += 1) {
    assert.ok(call < 20, 'the look back ends');
    await check(account);
    await it.passReachEnds();
    if ((await rowOf(account))!.look_before === null) {
      break;
    }
  }
  assert.ok((await messagesOf(account)).some((message) => message.provider_id === id), `the message restored from ${label} is noticed`);
}

test('a message restored from Spam while a confirming first page is part way walked is asked for again on that page, and noticed before the look back can end', async () => {
  await restoredAcrossFirstPage('SPAM', false);
});

test('a message restored from Trash while a confirming first page is part way walked is noticed before the look back can end', async () => {
  await restoredAcrossFirstPage('TRASH', false);
});

test("a message restored from Spam while a confirming first page is part way walked, with the look back's set-aside list full, is noticed before the look back can end", async () => {
  await restoredAcrossFirstPage('SPAM', true);
});

test('a history page read again and again, the same answer each time, with 43 messages that left Spam and went back ahead of one to notice: each check moves on, and that one is noticed within the budget', async () => {
  const sub = newSub();
  const box = it.gmail.mailbox(sub);
  const account = await it.connect(sub);
  await check(account);
  assert.notEqual((await rowOf(account))!.look_before, null, 'a look back is under way, so removals from Spam are applied');
  // One record adds 43 messages in Spam, one takes them all out of Spam, one
  // puts them all back, and one adds a message to notice: one page of the
  // history, the same however often it is read.
  const spam = box.addTogether(Array.from({ length: 43 }, (_, one) => ({ id: `rpl${String(one).padStart(3, '0')}`, at: hoursAgo(1), labels: ['SPAM'] }))).map((message) => message.id);
  box.relabelTogether(spam, ['INBOX'], ['SPAM']);
  box.relabelTogether(spam, ['SPAM'], ['INBOX']);
  box.add({ id: 'rplgood1', at: hoursAgo(1) });
  const noticed = async () => (await messagesOf(account)).some((message) => message.provider_id === 'rplgood1');
  const from = it.gmail.requests.length;
  const [first] = await check(account);
  assert.deepEqual([first!.complete, await noticed()], [false, false], 'the first check spends its requests on the 43');
  const between = it.gmail.requests.length;
  assert.ok(between - from <= 45);
  const [second] = await check(account);
  assert.ok(await noticed(), 'the second check reads the same page and moves on to the one to notice');
  assert.equal(second!.complete, true);
  const asked = it.gmail.requests.slice(between).filter((request) => /\/messages\/rpl[0-9]/.test(new URL(request.url).pathname)).length;
  assert.equal(asked, 0, 'none of the 43 is asked for again');
  assert.ok(it.gmail.requests.length - between <= 45);
});

test("a listing page's saved set-aside IDs, with the look back's list full, keep to what the page still lists across checks whose answers change", async () => {
  const sub = newSub();
  const box = it.gmail.mailbox(sub);
  const account = await it.connect(sub);
  await check(account);
  // Eight hundred drafts of long IDs, of one time, that search shows and no
  // history names; a page of 100; and the look back's set-aside list full.
  const long = 'x'.repeat(183);
  const drafts = box.addTogether(Array.from({ length: 800 }, (_, one) => ({ id: `lpd${String(one).padStart(4, '0')}${long}`, at: hoursAgo(2), labels: ['DRAFT'] })));
  for (const message of drafts) {
    message.history = 0;
  }
  const full = JSON.stringify(Array.from({ length: 2000 }, (_, one) => `full${String(one).padStart(4, '0')}`));
  await it.database.prepare('UPDATE sources_mail_checks SET look_skipped = ?, look_size = 100 WHERE account = ?').bind(full, account).run();
  await it.passReachEnds();
  // Each check walks part of the first page, and the drafts it set aside are
  // then deleted for good, so the next answer lists others.
  for (let call = 0; call < 16; call += 1) {
    const answeredBefore = it.gmail.answered.length;
    await check(account);
    const row = (await it.database.prepare('SELECT look_page_skipped FROM sources_mail_checks WHERE account = ?').bind(account).all<{ look_page_skipped: string }>()).results[0]!;
    const saved = JSON.parse(row.look_page_skipped) as string[];
    // The page's own answer in this check: the last listing Gmail gave.
    const listings = it.gmail.answered.slice(answeredBefore).map((body) => JSON.parse(body) as { messages?: { id: string }[] }).filter((body) => Array.isArray(body.messages));
    const listed = new Set((listings.at(-1)?.messages ?? []).map((one) => one.id));
    assert.ok(saved.length > 0 && saved.length <= 100, `check ${call}: ${saved.length} IDs saved for a page of 100`);
    assert.ok(saved.every((id) => listed.has(id)), `check ${call}: only IDs the page's answer lists are saved`);
    for (const id of saved) {
      box.remove(id);
    }
  }
});

test("a message restored from Spam during a confirming pass split across calls, its restore on the resumed page past the pass's end, is noticed by the next pass after the look back ends", async () => {
  const sub = newSub();
  const box = it.gmail.mailbox(sub);
  // An older message in the reach, in Spam before the first bookmark, which
  // the clean listing leaves out.
  box.add({ id: 'cfrspam1', at: hoursAgo(3), labels: ['SPAM'] });
  box.addTogether(Array.from({ length: 3 }, (_, one) => ({ id: `cfr${String(one).padStart(4, '0')}`, at: hoursAgo(2) - one * 60_000 })));
  const account = await it.connect(sub);
  await check(account);
  assert.equal((await rowOf(account))!.look_settle, 1);
  await it.passReachEnds();
  // While the confirming listing is asked for, twenty messages arrive: the
  // pass begun after it has two pages, and its second fails once.
  let arrived = false;
  it.gmailBehaves((_, url) => {
    if (url.pathname.endsWith('/messages') && !arrived) {
      arrived = true;
      for (let one = 0; one < 20; one += 1) {
        box.add({ id: `cfrnew${String(one).padStart(3, '0')}`, at: Date.now() });
      }
    }
    if (url.pathname.endsWith('/history') && url.searchParams.has('pageToken')) {
      return { status: 503 };
    }
    return 'answer';
  });
  await check(account);
  it.gmailBehaves(() => 'answer');
  const between = (await rowOf(account))!;
  assert.deepEqual([between.look_settle, between.look_shifted, between.page !== null], [3, 0, true], 'the confirming pass is part way');
  const end = between.history_end!;
  // Then the message leaves Spam: its record is past the end that pass fixed,
  // on the page the next check resumes.
  box.relabel('cfrspam1', ['INBOX'], ['SPAM']);
  const answeredFrom = it.gmail.answered.length;
  await check(account);
  const resumed = it.gmail.answered.slice(answeredFrom).map((body) => JSON.parse(body) as { history?: { id: string; labelsRemoved?: { message: { id: string } }[] }[] })[0]!;
  assert.ok(
    (resumed.history ?? []).some((record) => Number(record.id) > Number(end) && (record.labelsRemoved ?? []).some((one) => one.message.id === 'cfrspam1')),
    'the resumed answer names the restore past the end',
  );
  assert.equal((await rowOf(account))!.look_before, null, 'the look back ended at that end');
  await checkToTheEnd(account);
  assert.ok((await messagesOf(account)).some((message) => message.provider_id === 'cfrspam1'), 'the restored message is noticed');
});

test('a message restored from Spam with no look back under way, of old mail outside any reach, is noticed by the later pass', async () => {
  const sub = newSub();
  const box = it.gmail.mailbox(sub);
  // Mail of 200 days ago, in Spam since before the first bookmark.
  box.add({ id: 'nlbold01', at: Date.now() - 200 * 86_400_000, labels: ['SPAM'] });
  box.add({ id: 'nlbnew01', at: hoursAgo(2) });
  const account = await it.connect(sub);
  await checkToTheEnd(account);
  assert.equal((await rowOf(account))!.look_before, null, 'no look back is under way');
  box.relabel('nlbold01', ['INBOX'], ['SPAM']);
  const [entry] = await check(account);
  assert.equal((await rowOf(account))!.look_before, null, 'none was started');
  assert.equal(entry!.complete, true);
  const old = (await messagesOf(account)).find((message) => message.provider_id === 'nlbold01');
  assert.ok(old !== undefined, 'the restored message is noticed');
  assert.ok(Date.parse(old.happened_at) < Date.now() - 199 * 86_400_000, `noticed at its own date, ${old.happened_at}`);
});

test('a record restoring seventy messages from Spam, read across two checks in another order the second time, has every one noticed once', async () => {
  const sub = newSub();
  const box = it.gmail.mailbox(sub);
  const ids = box.addTogether(Array.from({ length: 70 }, (_, one) => ({ id: `rrs1${String(one).padStart(3, '0')}`, at: Date.now() - 30 * 86_400_000 - one * 1000, labels: ['SPAM'] }))).map((message) => message.id);
  box.add({ id: 'rrs00000', at: hoursAgo(5) });
  const account = await it.connect(sub);
  await checkToTheEnd(account);
  // One record takes all seventy out of Spam: more than one check may ask for.
  box.relabelTogether(ids, ['INBOX'], ['SPAM']);
  const [first] = await check(account);
  assert.equal(first!.complete, false, 'the first check stops part way through the record');
  const part = (await messagesOf(account)).filter((message) => ids.includes(message.provider_id)).length;
  assert.ok(part > 0 && part < ids.length, `${part} of the record noticed by the first check`);
  box.ties = 'other_way';
  await checkToTheEnd(account);
  const noticed = (await messagesOf(account)).map((message) => message.provider_id).filter((id) => ids.includes(id));
  assert.deepEqual([...noticed].sort(), [...ids].sort(), 'every restored message is noticed, once');
});
