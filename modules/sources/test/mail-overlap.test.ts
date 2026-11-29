// Mail checks that arrive together, and the schedule's check. The parts run
// in this process over a test install's database, so that a check can be held
// at a request to the pretend Gmail while something else lands. On the local
// runtime, calls sent at once may still run one after another, so holding one
// is the way to make them overlap for certain.
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { isSourceMessage } from '../../../contracts/source-message.ts';
import type { SourceMessage } from '../../../contracts/source-message.ts';
import type { Connections } from '../../connections/src/connections.ts';
import { REPOSITORY } from '../../host/test/helpers/local-install.ts';
import { checkMail, scheduledMailCheck } from '../src/mail-check.ts';
import { hoursAgo, mailSetUp, newSub, reader, sorter, you } from './helpers/mail-install.ts';
import type { MailSetup } from './helpers/mail-install.ts';

let it: MailSetup;

before(async () => {
  it = await mailSetUp();
});

after(async () => {
  await it?.close();
});

type Entry = { account: string; result: string; noticed: number; complete: boolean };

async function check(account?: string): Promise<Entry[]> {
  const answer = await it.run(you, 'mail_check', account === undefined ? {} : { account });
  assert.equal(answer.result, 'checked', JSON.stringify(answer));
  return answer.entries as Entry[];
}

async function messagesOf(account: string): Promise<SourceMessage[]> {
  const rows = (await it.database.prepare('SELECT * FROM sources_messages WHERE account = ? ORDER BY provider_id').bind(account).all<Record<string, unknown>>()).results;
  return rows.map((row) => ({ ...row, hints: JSON.parse(String(row.hints)) }) as SourceMessage);
}

// Holds the next Gmail request that `matches` until it is released.
function holdGmail(matches: (url: URL) => boolean): { reached: Promise<void>; release(): void } {
  let arrive!: () => void;
  let release!: () => void;
  const reached = new Promise<void>((resolve) => (arrive = resolve));
  const gate = new Promise<void>((resolve) => (release = resolve));
  let held = false;
  it.gmailBehaves(async (_, url): Promise<'answer'> => {
    if (!held && matches(url)) {
      held = true;
      arrive();
      await gate;
    }
    return 'answer';
  });
  return { reached, release };
}

test('two checks of one account at once: one runs, the other answers already_checking and sends nothing', async () => {
  const sub = newSub();
  it.gmail.mailbox(sub).add({ id: 'two00001', at: hoursAgo(2) });
  const account = await it.connect(sub);
  const hold = holdGmail((url) => url.pathname.endsWith('/profile'));
  const first = check(account);
  await hold.reached;
  const sentBefore = it.sent();
  const second = await check(account);
  assert.deepEqual(second.map((entry) => entry.result), ['already_checking']);
  // The schedule's check is refused the same way.
  const scheduled = await scheduledMailCheck(it.store, it.connections, new Date('2026-11-29T10:15:00.000Z'));
  assert.equal(scheduled?.find((entry) => entry.account === account)?.result, 'already_checking');
  assert.equal(it.sent(), sentBefore, 'a refused check sends nothing');
  hold.release();
  assert.deepEqual((await first).map((entry) => [entry.result, entry.noticed]), [['checked', 1]]);
  it.gmailBehaves(() => 'answer');
  assert.equal((await messagesOf(account)).length, 1);
});

test('a check that outlives its claim lands nothing, even when no other check has claimed the account', async () => {
  const sub = newSub();
  it.gmail.mailbox(sub).add({ id: 'out00001', at: hoursAgo(2) });
  const account = await it.connect(sub);
  const rowOf = async () => (await it.database.prepare('SELECT bookmark, tried, tried_at, checked_at, claim FROM sources_mail_checks WHERE account = ?').bind(account).all<Record<string, unknown>>()).results[0];
  const hold = holdGmail((url) => url.pathname.endsWith('/history'));
  const checking = check(account);
  await hold.reached;
  const before = await rowOf();
  // While the check is held, its claim runs out. Its ID stays: no other check
  // has taken the account.
  await it.database.prepare('UPDATE sources_mail_checks SET claim_until = ? WHERE account = ?').bind(new Date(Date.now() - 60_000).toISOString(), account).run();
  hold.release();
  const [entry] = await checking;
  it.gmailBehaves(() => 'answer');
  assert.deepEqual([entry!.result, entry!.noticed], ['later', 0]);
  assert.equal((await messagesOf(account)).length, 0, 'nothing it found landed');
  const after = await rowOf();
  assert.deepEqual([after!.bookmark, after!.tried, after!.tried_at, after!.checked_at], [before!.bookmark, before!.tried, before!.tried_at, before!.checked_at], 'neither the bookmark nor the try moved');
  assert.equal(after!.claim, null, 'its claim was let go');
  // The next check takes the account and notices the mail.
  assert.deepEqual((await check(account)).map((one) => [one.result, one.noticed]), [['checked', 1]]);
});

test('a check whose landing reaches the database after its claim ran out lands nothing: the time is the database\'s own, not one read before the landing was sent', async () => {
  const sub = newSub();
  it.gmail.mailbox(sub).add({ id: 'late0001', at: hoursAgo(2) });
  const account = await it.connect(sub);
  const rowOf = async () => (await it.database.prepare('SELECT bookmark, tried, tried_at, checked_at, claim FROM sources_mail_checks WHERE account = ?').bind(account).all<Record<string, unknown>>()).results[0];
  // The landing is made, every time in it read, and then held on its way to
  // the database. While it is held, the claim's last moment comes and goes:
  // set a quarter of a second ahead, and the landing sent a second later.
  let held = false;
  const slow: typeof it.store = {
    rows: (sql, ...values) => it.store.rows(sql, ...values),
    landOne: (write) => it.store.landOne(write),
    async land(writes) {
      if (!held && writes.some((write) => write.sql.includes('UPDATE sources_mail_checks SET bookmark'))) {
        held = true;
        await it.database.prepare('UPDATE sources_mail_checks SET claim_until = ? WHERE account = ?').bind(new Date(Date.now() + 250).toISOString(), account).run();
        await new Promise((resolve) => setTimeout(resolve, 1_000));
      }
      return it.store.land(writes);
    },
  };
  const before = await rowOf();
  const checked = (await checkMail(slow, it.connections, { account, by: 'you' })) as { result: string; noticed: number }[];
  assert.equal(held, true);
  assert.deepEqual([checked[0]!.result, checked[0]!.noticed], ['later', 0]);
  assert.equal((await messagesOf(account)).length, 0, 'nothing it found landed');
  const after = await rowOf();
  assert.deepEqual([after?.bookmark ?? null, after?.tried ?? null, after?.checked_at ?? null], [before?.bookmark ?? null, before?.tried ?? null, before?.checked_at ?? null]);
  assert.equal(after!.claim, null, 'its claim was let go');
  assert.deepEqual((await check(account)).map((one) => [one.result, one.noticed]), [['checked', 1]]);
});

test('a disconnect or a sign-in again while the look back waits: the refused landing keeps nothing, and the state is as the last landing left it', async () => {
  for (const what of ['a sign-in again', 'a disconnect'] as const) {
    const sub = newSub();
    const box = it.gmail.mailbox(sub);
    box.addTogether(Array.from({ length: 3 }, (_, one) => ({ id: `wt${what.length}${one}`, at: hoursAgo(2) - one * 60_000 })));
    const account = await it.connect(sub);
    await check(account);
    await it.passReachEnds();
    // The later pass begun after the clean listing is left part way: twenty
    // messages arrive while the listing is asked for, and its second page fails.
    let arrived = false;
    it.gmailBehaves((_, url) => {
      if (url.pathname.endsWith('/messages') && !arrived) {
        arrived = true;
        for (let one = 0; one < 20; one += 1) {
          box.add({ id: `wt${what.length}n${one}`, at: Date.now() });
        }
      }
      return url.pathname.endsWith('/history') && url.searchParams.has('pageToken') ? { status: 503 } : 'answer';
    });
    await check(account);
    it.gmailBehaves(() => 'answer');
    const rowOf = async () => (await it.database.prepare('SELECT bookmark, page, history_end, look_before, look_settle, look_shifted, look_watch, tried_at FROM sources_mail_checks WHERE account = ?').bind(account).all<Record<string, unknown>>()).results[0]!;
    const waiting = await rowOf();
    assert.equal(waiting.look_settle, 3, what);
    // The check that would finish that pass, and end the look back, is held;
    // meanwhile the mailbox is signed in again, or disconnected.
    const hold = holdGmail((url) => url.pathname.endsWith('/history'));
    const checking = check(account);
    await hold.reached;
    if (what === 'a sign-in again') {
      assert.equal(await it.connect(sub), account);
    } else {
      assert.equal((await it.run(you, 'account_disconnect', { account })).result, 'disconnected');
    }
    hold.release();
    const [entry] = await checking;
    it.gmailBehaves(() => 'answer');
    assert.equal(entry!.result, what === 'a sign-in again' ? 'later' : 'disconnected', what);
    assert.deepEqual(await rowOf(), waiting, `${what}: nothing of that call was kept`);
    if (what === 'a disconnect') {
      assert.equal(await it.connect(sub), account);
    }
    // The next check carries on from the state the last landing left, and ends it.
    const [next] = await check(account);
    assert.deepEqual([next!.result, next!.complete], ['checked', true], what);
    assert.equal((await rowOf()).look_before, null, `${what}: the look back ended`);
  }
});

test('a check racing a disconnect: nothing is noticed for the mailbox after its disconnect has landed, and no sign-in comes back', async () => {
  const sub = newSub();
  for (const id of ['dis00001', 'dis00002', 'dis00003']) {
    it.gmail.mailbox(sub).add({ id, at: hoursAgo(2) });
  }
  const account = await it.connect(sub);
  const hold = holdGmail((url) => url.pathname.endsWith('/messages/dis00002'));
  const checking = check(account);
  await hold.reached;
  assert.equal((await it.run(you, 'account_disconnect', { account })).result, 'disconnected');
  hold.release();
  const [entry] = await checking;
  it.gmailBehaves(() => 'answer');
  // The check may still have sent its remaining requests; its landing was refused.
  assert.equal(entry!.result, 'disconnected');
  assert.deepEqual(await messagesOf(account), []);
  const row = (await it.database.prepare('SELECT state, sign_in FROM connections_accounts WHERE id = ?').bind(account).all<{ state: string; sign_in: string | null }>()).results[0]!;
  assert.deepEqual(row, { state: 'disconnected', sign_in: null });
  assert.equal((await it.connections.signIn(account)).kind, 'disconnected');
  const claim = (await it.database.prepare('SELECT claim FROM sources_mail_checks WHERE account = ?').bind(account).all<{ claim: string | null }>()).results[0]!;
  assert.equal(claim.claim, null, 'the claim was let go');
});

test('a check racing a sort: a message is offered to a run only once it is whole, and the check changes nothing of the run', async () => {
  const shared = it;
  it = await mailSetUp();
  try {
    assert.equal((await it.run(you, 'settings_set', { handover_level: 'reference' })).result, 'changed');
    const sub = newSub();
    const box = it.gmail.mailbox(sub);
    box.add({ id: 'srt00001', at: hoursAgo(5) });
    const account = await it.connect(sub);
    await check(account);
    // An agent opens a run while one message waits.
    const started = await it.run(sorter, 'sort_start');
    assert.equal(started.result, 'started', JSON.stringify(started));
    const run = (started.run as { id: string }).id;
    box.add({ id: 'srt00002', at: hoursAgo(1) });
    box.add({ id: 'srt00003', at: hoursAgo(0.5) });
    const hold = holdGmail((url) => url.pathname.endsWith('/messages/srt00002'));
    const checking = check(account);
    await hold.reached;
    const seq = async () => (await it.database.prepare('SELECT seq FROM sorting_runs WHERE id = ?').bind(run).all<{ seq: number }>()).results[0]!.seq;
    const before = await seq();
    // While the check is under way, the run is offered only the message that is whole.
    const during = await it.run(sorter, 'sort_next', { run });
    assert.deepEqual((during.messages as { provider_id: string }[]).map((message) => message.provider_id), ['srt00001']);
    const afterOffer = await seq();
    hold.release();
    await checking;
    it.gmailBehaves(() => 'answer');
    assert.equal(await seq(), afterOffer, 'the check changed nothing of the run');
    assert.ok(afterOffer >= before);
    const next = await it.run(sorter, 'sort_next', { run });
    const offered = next.messages as { id: string; provider_id: string }[];
    assert.deepEqual(offered.map((message) => message.provider_id).sort(), ['srt00001', 'srt00002', 'srt00003']);
    for (const message of await messagesOf(account)) {
      assert.ok(isSourceMessage(message), message.provider_id);
    }
  } finally {
    await it.close();
    it = shared;
  }
});

test('the schedule checks every connected account as diligent, with no activity line, only when the time it was scheduled for falls on the interval', async () => {
  const shared = it;
  it = await mailSetUp();
  try {
    const [first, second] = [newSub(), newSub()];
    it.gmail.mailbox(first).add({ id: 'sch00001', at: hoursAgo(1) });
    it.gmail.mailbox(second).add({ id: 'sch00002', at: hoursAgo(1) });
    const one = await it.connect(first);
    const two = await it.connect(second);
    const linesBefore = ((await it.run(you, 'activity_list', { limit: 200 })).entries as unknown[]).length;
    // 10:05 is not on a 15-minute interval: nothing is checked and nothing is sent.
    const sentBefore = it.sent();
    assert.equal(await scheduledMailCheck(it.store, it.connections, new Date('2026-11-29T10:05:00.000Z')), null);
    assert.equal(it.sent(), sentBefore);
    // 10:15 is, by the time it was scheduled for, even when the run arrives later.
    const checked = await scheduledMailCheck(it.store, it.connections, new Date('2026-11-29T10:15:00.000Z'));
    assert.deepEqual(checked!.map((entry) => [entry.account, entry.result]).sort(), [[one, 'checked'], [two, 'checked']].sort());
    // Later runs on the interval carry each look back on to its end.
    const rowsNow = async () =>
      (await it.database.prepare('SELECT account, checked_by, tried_by FROM sources_mail_checks ORDER BY account').all<{ account: string; checked_by: string | null; tried_by: string }>()).results;
    for (let run = 2; (await rowsNow()).some((row) => row.checked_by === null); run += 1) {
      await it.passReachEnds();
      assert.ok(run < 10, 'the look backs reach their end');
      await scheduledMailCheck(it.store, it.connections, new Date(Date.parse('2026-11-29T10:00:00.000Z') + run * 15 * 60_000));
    }
    const rows = await rowsNow();
    assert.deepEqual(rows.map((row) => [row.checked_by, row.tried_by]), [['diligent', 'diligent'], ['diligent', 'diligent']]);
    const lines = (await it.run(you, 'activity_list', { limit: 200 })).entries as { operation: string }[];
    assert.equal(lines.length, linesBefore, 'no activity line');
    assert.equal(lines.some((line) => line.operation === 'mail_check'), false);
    // With the interval set to 5 minutes, 10:05 is on it.
    assert.equal((await it.run(you, 'settings_set', { mail_check_minutes: 5 })).result, 'changed');
    assert.notEqual(await scheduledMailCheck(it.store, it.connections, new Date('2026-11-29T10:05:00.000Z')), null);
    // A failure for one account, a thrown one included, does not stop the other.
    it.gmail.mailbox(second).add({ id: 'sch00003', at: hoursAgo(0.1) });
    const throwing: Connections = { ...it.connections, openMailbox: async (account) => (account === one ? Promise.reject(new Error('made to fail')) : it.connections.openMailbox(account)) };
    const mixed = await scheduledMailCheck(it.store, throwing, new Date('2026-11-29T10:20:00.000Z'));
    // Opening threw before any version was read: nothing is recorded for that
    // try, and the mailbox was not checked this time.
    assert.equal(mixed!.find((entry) => entry.account === one)!.result, 'later');
    assert.deepEqual([mixed!.find((entry) => entry.account === two)!.result, mixed!.find((entry) => entry.account === two)!.noticed], ['checked', 1]);
    const claim = (await it.database.prepare('SELECT claim FROM sources_mail_checks WHERE account = ?').bind(one).all<{ claim: string | null }>()).results[0]!;
    assert.equal(claim.claim, null, "the failed account's claim was let go");
    // A failure in the database itself, at the first account's claim.
    it.gmail.mailbox(second).add({ id: 'sch00004', at: hoursAgo(0.1) });
    const failing = { ...it.store, landOne: async (write: { sql: string; values: unknown[] }) => (write.values.includes(one) ? Promise.reject(new Error('made to fail')) : it.store.landOne(write as never)) };
    const thrown = await scheduledMailCheck(failing as typeof it.store, it.connections, new Date('2026-11-29T10:25:00.000Z'));
    assert.equal(thrown!.find((entry) => entry.account === one)!.result, 'later');
    assert.deepEqual([thrown!.find((entry) => entry.account === two)!.result, thrown!.find((entry) => entry.account === two)!.noticed], ['checked', 1]);
  } finally {
    await it.close();
    it = shared;
  }
});

test('the schedule checks a mailbox whose look back is under way on every wake, and the others only on the interval', async () => {
  const shared = it;
  it = await mailSetUp();
  try {
    // One mailbox with a look back of several checks, and one whose look back
    // is done.
    const [busy, quiet] = [newSub(), newSub()];
    it.gmail.mailbox(busy).addTogether(Array.from({ length: 200 }, (_, one) => ({ id: `wak${String(one).padStart(4, '0')}`, at: hoursAgo(1) - one * 60_000 })));
    it.gmail.mailbox(quiet).add({ id: 'wakquiet', at: hoursAgo(1) });
    const looking = await it.connect(busy);
    const done = await it.connect(quiet);
    for (let call = 0; call < 3; call += 1) {
      await it.run(you, 'mail_check', { account: done });
      await it.passReachEnds();
    }
    await it.run(you, 'mail_check', { account: looking });
    const lookBack = async (account: string) => (await it.database.prepare('SELECT look_before FROM sources_mail_checks WHERE account = ?').bind(account).all<{ look_before: string | null }>()).results[0]!.look_before;
    assert.notEqual(await lookBack(looking), null);
    assert.equal(await lookBack(done), null);
    // 10:05 is not on the 15-minute interval: only the mailbox looking back is checked.
    const sentBefore = it.sent();
    const off = await scheduledMailCheck(it.store, it.connections, new Date('2026-11-29T10:05:00.000Z'));
    assert.deepEqual(off!.map((entry) => [entry.account, entry.result]), [[looking, 'checked']]);
    assert.ok(off![0]!.noticed > 0);
    assert.ok(it.sent() > sentBefore);
    const tried = (await it.database.prepare('SELECT tried_by FROM sources_mail_checks WHERE account = ?').bind(looking).all<{ tried_by: string }>()).results[0]!;
    assert.equal(tried.tried_by, 'diligent');
    // Every wake carries it on to its end; then a wake off the interval checks nothing.
    for (let wake = 2; (await lookBack(looking)) !== null; wake += 1) {
      assert.ok(wake < 12, 'the look back reaches its end');
      await it.passReachEnds();
      await scheduledMailCheck(it.store, it.connections, new Date(Date.parse('2026-11-29T10:00:00.000Z') + wake * 5 * 60_000));
    }
    const sentAfter = it.sent();
    assert.equal(await scheduledMailCheck(it.store, it.connections, new Date('2026-11-29T11:05:00.000Z')), null);
    assert.equal(it.sent(), sentAfter, 'nothing was sent');
    // On the interval, both are checked.
    const on = await scheduledMailCheck(it.store, it.connections, new Date('2026-11-29T11:15:00.000Z'));
    assert.deepEqual(on!.map((entry) => entry.account).sort(), [looking, done].sort());
  } finally {
    await it.close();
    it = shared;
  }
});

test('off the interval, a mailbox is claimed only while its look back is still under way: one the person\'s check finished after it was chosen is not checked', async () => {
  const shared = it;
  it = await mailSetUp();
  try {
    // An empty mailbox whose reach's end has passed: its look back ends at its
    // second check.
    const account = await it.connect(newSub());
    await it.run(you, 'mail_check', { account });
    await it.passReachEnds();
    const rowOf = async () => (await it.database.prepare('SELECT look_before, tried_by, tried_at, turn_at, claim FROM sources_mail_checks WHERE account = ?').bind(account).all<Record<string, unknown>>()).results[0]!;
    assert.notEqual((await rowOf()).look_before, null);
    // The schedule chooses it as looking back; then, before it takes its
    // claim, the person's check finishes the look back.
    let finished: { sent: number; row: Record<string, unknown> } | null = null;
    const racing: typeof it.store = {
      async rows(sql, ...values) {
        const found = await it.store.rows(sql, ...values);
        if (finished === null && sql.includes('AS looking FROM sources_mail_checks')) {
          const [mine] = (await it.run(you, 'mail_check', { account })).entries as { result: string }[];
          assert.equal(mine!.result, 'checked');
          finished = { sent: it.sent(), row: await rowOf() };
          assert.equal(finished.row.look_before, null, 'the look back ended');
        }
        return found as never;
      },
      land: (writes) => it.store.land(writes),
      landOne: (write) => it.store.landOne(write),
    };
    const scheduled = await scheduledMailCheck(racing, it.connections, new Date('2026-11-29T10:05:00.000Z'));
    assert.notEqual(finished, null, 'the person\'s check ran between the choice and the claim');
    // The schedule took no claim and no turn, sent nothing, renewed no
    // sign-in, and recorded nothing: it answers that nothing was looking back.
    assert.equal(scheduled, null);
    assert.equal(it.sent(), finished!.sent);
    assert.deepEqual(await rowOf(), finished!.row);
  } finally {
    await it.close();
    it = shared;
  }
});

test('only the host\'s scheduled handler calls the schedule\'s mail check', async () => {
  const calling: string[] = [];
  for (const folder of ['modules', 'contracts']) {
    for (const entry of await readdir(path.join(REPOSITORY, folder), { recursive: true })) {
      const parts = entry.split(path.sep);
      if (!entry.endsWith('.ts') || parts.includes('test') || parts.includes('node_modules')) {
        continue;
      }
      const text = await readFile(path.join(REPOSITORY, folder, entry), 'utf8');
      if (/scheduledMailCheck\(/.test(text.replace(/export async function scheduledMailCheck\(/, ''))) {
        calling.push([folder, ...parts].join('/'));
      }
    }
  }
  assert.deepEqual(calling, ['modules/host/src/worker.ts']);
});

test('at reference, nothing an agent starts makes a request to Google, and an agent is refused mail_check', async () => {
  const shared = it;
  it = await mailSetUp();
  try {
    const sub = newSub();
    it.gmail.mailbox(sub).add({ id: 'ref00001', at: hoursAgo(1) });
    const account = await it.connect(sub);
    await check(account);
    assert.equal((await it.run(you, 'settings_set', { handover_level: 'reference' })).result, 'changed');
    const sentBefore = it.sent();
    for (const agent of [sorter, reader]) {
      assert.equal((await it.run(agent, 'mail_check')).result, 'not_allowed');
      assert.equal((await it.run(agent, 'mail_check', { account })).result, 'not_allowed');
    }
    const started = await it.run(sorter, 'sort_start');
    assert.equal(started.result, 'started');
    const next = await it.run(sorter, 'sort_next', { run: (started.run as { id: string }).id });
    assert.equal(next.result, 'messages');
    for (const operation of ['sort_status', 'account_list', 'settings_get', 'brief_list', 'held_list']) {
      await it.run(reader, operation);
    }
    assert.equal(it.sent(), sentBefore, 'no request to Google');
  } finally {
    await it.close();
    it = shared;
  }
});

test('mail_check takes no request ID: two calls at once each get a true answer and a line of their own, and nothing is kept for either', async () => {
  const sub = newSub();
  it.gmail.mailbox(sub).add({ id: 'idl00001', at: hoursAgo(2) });
  const account = await it.connect(sub);
  const linesBefore = ((await it.run(you, 'activity_list', { limit: 200 })).entries as { operation: string }[]).filter((line) => line.operation === 'mail_check').length;
  const hold = holdGmail((url) => url.pathname.endsWith('/profile'));
  const first = it.run(you, 'mail_check', { account });
  await hold.reached;
  const second = await it.run(you, 'mail_check', { account });
  hold.release();
  const firstAnswer = await first;
  it.gmailBehaves(() => 'answer');
  assert.deepEqual((firstAnswer.entries as Entry[]).map((entry) => [entry.result, entry.noticed]), [['checked', 1]]);
  assert.deepEqual((second.entries as Entry[]).map((entry) => entry.result), ['already_checking']);
  // A request ID is refused, and no answer of a check is kept.
  assert.equal((await it.run(you, 'mail_check', { account, request_id: crypto.randomUUID() })).result, 'invalid_input');
  const kept = (await it.database.prepare('SELECT answer FROM operations_requests').all<{ answer: string }>()).results;
  assert.equal(kept.some((row) => row.answer.includes('"entries"')), false);
  const lines = ((await it.run(you, 'activity_list', { limit: 200 })).entries as { operation: string; result: string }[]).filter((line) => line.operation === 'mail_check');
  assert.equal(lines.length - linesBefore, 3);
});

test('a result found before a sign-in again is never kept against the new one: a renewal held while the person signs in again', async () => {
  const sub = newSub();
  it.gmail.mailbox(sub).add({ id: 'ren00001', at: hoursAgo(2) });
  const account = await it.connect(sub);
  // The next renewal is held, and then answered with the set-up refused.
  let arrive!: () => void;
  let release!: () => void;
  const reached = new Promise<void>((resolve) => (arrive = resolve));
  const gate = new Promise<void>((resolve) => (release = resolve));
  let held = false;
  it.tokenBehaves(async (form) => {
    if (!held && form.grant_type === 'refresh_token') {
      held = true;
      arrive();
      await gate;
      return 'reject_setup';
    }
    return 'answer';
  });
  const checking = it.run(you, 'mail_check', { account });
  await reached;
  // Meanwhile the person signs the mailbox in again.
  assert.equal(await it.connect(sub), account);
  release();
  const answer = await checking;
  it.tokenBehaves(() => 'answer');
  assert.equal((answer.entries as Entry[])[0]!.result, 'later', 'the old failure is dropped: the mailbox was not checked this time');
  // Its description says only what was found.
  assert.match(answer.description, new RegExp(`${account}: it was not checked this time\.`));
  assert.doesNotMatch(answer.description, /first|next time/);
  const row = (await it.database.prepare('SELECT tried, claim FROM sources_mail_checks WHERE account = ?').bind(account).all<{ tried: string | null; claim: string | null }>()).results[0]!;
  assert.deepEqual(row, { tried: null, claim: null }, 'nothing was recorded for that try, and its claim was let go');
  const status = (await it.run(you, 'sort_status')).accounts as { account: string; last_mail_attempt: unknown }[];
  assert.equal(status.find((one) => one.account === account)?.last_mail_attempt ?? null, null);
});
