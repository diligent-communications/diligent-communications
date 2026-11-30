// The upgrade from the mail check's tables before the look back became one
// listing: the new columns are added to the rows there are, with their
// defaults, and nothing else of a row changes; and a look back that was under
// way in slices carries on as a listing and misses nothing.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { PART_TABLES } from '../../host/src/parts.ts';
import { startInstall } from '../../host/test/helpers/local-install.ts';
import type { Install } from '../../host/test/helpers/local-install.ts';
import { openStore } from '../../store/src/store.ts';
import type { Tables } from '../../store/src/store.ts';
import { INVOCATION_QUERIES_AT_MOST, scheduledMailCheck } from '../src/mail-check.ts';
import { counting, hoursAgo, mailSetUp, newSub, you } from './helpers/mail-install.ts';
import type { MailSetup } from './helpers/mail-install.ts';

const installs: { close(): Promise<void> }[] = [];

after(async () => {
  await Promise.all(installs.map((install) => install.close()));
});

// The tables as they were before this change: sources with its first four
// steps, and every other part as it is.
const tablesBefore: Tables[] = PART_TABLES.map((tables) => (tables.part === 'sources' ? { part: tables.part, steps: tables.steps.slice(0, 4) } : tables));

test('the upgrade adds the new columns to the mail checks there are, with their defaults, and changes nothing else of a row', async () => {
  const install: Install = await startInstall();
  installs.push(install);
  const database = (await install.database()) as unknown as D1Database;
  const earlier = await openStore(database, tablesBefore);
  const columns = async () => (await earlier.rows<{ name: string }>("SELECT name FROM pragma_table_info('sources_mail_checks')")).map((row) => row.name);
  assert.equal((await columns()).includes('look_page'), false, 'the earlier table has none of them');
  // A row in slice form: a look back under way, with what its slice left out.
  const row = {
    account: 'a1b2c3d4e5f60718',
    bookmark: '4711',
    history_end: null,
    page: null,
    page_done: 0,
    look_after: '2026-11-15T10:00:00.000Z',
    look_lower: '2026-11-26T10:00:00.000Z',
    look_before: '2026-11-27T10:00:00.000Z',
    look_skipped: '["spm1","gone2"]',
    checked_at: '2026-11-29T09:45:00.000Z',
    checked_by: 'diligent',
    tried_at: '2026-11-29T09:45:00.000Z',
    tried: 'checked',
    tried_complete: 1,
    tried_by: 'diligent',
    claim: null,
    claim_until: null,
  };
  const names = Object.keys(row);
  assert.equal(await earlier.land([{ sql: `INSERT INTO sources_mail_checks (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`, values: Object.values(row) }]), 'landed');
  const upgraded = await openStore(database, PART_TABLES);
  const [after] = await upgraded.rows<Record<string, unknown>>('SELECT * FROM sources_mail_checks');
  assert.deepEqual(after, {
    ...row,
    look_page: null,
    look_found: 0,
    look_size: 500,
    history_size: 15,
    turn_at: null,
    bookmark_at: null,
    history_end_at: null,
    look_watch: null,
    look_shifted: 0,
    look_settle: 0,
    look_begun_at: null,
    look_kept: 0,
    page_skipped: '[]',
    look_page_skipped: '[]',
  });
  // The new columns keep to their bounds.
  for (const [column, value] of [['look_size', 0], ['look_size', 501], ['history_size', 16], ['look_found', 2], ['page_skipped', '["a b"]'], ['look_page_skipped', '["a b"]'], ['page_skipped', `"${'x'.repeat(120_000)}"`], ['look_page', 'a b'], ['look_watch', '12x'], ['look_shifted', 2], ['look_settle', 4]] as const) {
    await assert.rejects(database.prepare(`UPDATE sources_mail_checks SET ${column} = ?`).bind(value).run(), /CHECK/, column);
  }
  // Opening again applies no step twice.
  await openStore(database, PART_TABLES);
  assert.equal((await upgraded.rows("SELECT step FROM store_upgrades WHERE part = 'sources'")).length, PART_TABLES.find((tables) => tables.part === 'sources')!.steps.length);
});

test('a look back that was under way in slices carries on as a listing: its reach is kept, what it set aside is asked for again, and nothing in the reach is missed', async () => {
  const it: MailSetup = await mailSetUp();
  installs.push(it);
  const sub = newSub();
  const box = it.gmail.mailbox(sub);
  const ids = box.addTogether(Array.from({ length: 120 }, (_, one) => ({ id: `upg${String(one).padStart(4, '0')}`, at: hoursAgo(1) - one * 3_600_000 }))).map((message) => message.id);
  const back = box.add({ id: 'upgback1', at: hoursAgo(3) });
  const account = await it.connect(sub);
  await it.run(you, 'mail_check', { account });
  // As the upgrade leaves a row whose look back was under way in slices: the
  // slice's lower edge where how far back it has got is now kept, its IDs
  // looked at and not noticed, and the new columns at their defaults. One of
  // them is in the inbox now, as a message put in Spam and taken out again
  // while the code before was looking back would be, and no history names it.
  back.history = 0;
  await it.database.prepare("DELETE FROM sources_messages WHERE provider_id = 'upgback1'").run();
  const reach = (await it.database.prepare('SELECT look_after, look_before FROM sources_mail_checks WHERE account = ?').bind(account).all<{ look_after: string; look_before: string }>()).results[0]!;
  await it.database
    .prepare(
      "UPDATE sources_mail_checks SET look_lower = ?, look_skipped = '[\"upgback1\"]', look_page = NULL, look_found = 0, look_size = 500, look_watch = NULL, look_shifted = 0, look_settle = 0, look_begun_at = NULL, look_kept = 0 WHERE account = ?",
    )
    .bind(new Date(Date.parse(reach.look_before) - 86_400_000).toISOString(), account)
    .run();
  const from = it.gmail.requests.length;
  for (let call = 0; ; call += 1) {
    assert.ok(call < 10, 'the look back reaches its end');
    await it.run(you, 'mail_check', { account });
    await it.passReachEnds();
    const row = (await it.database.prepare('SELECT look_after, look_before FROM sources_mail_checks WHERE account = ?').bind(account).all<{ look_after: string | null; look_before: string | null }>()).results[0]!;
    if (row.look_before === null) {
      break;
    }
    // Its start is kept; only its end is moved, as the hour passing would.
    assert.equal(row.look_after, reach.look_after, 'the reach is kept');
  }
  const noticed = (await it.database.prepare('SELECT provider_id FROM sources_messages WHERE account = ? ORDER BY provider_id').bind(account).all<{ provider_id: string }>()).results.map((one) => one.provider_id);
  assert.deepEqual(noticed, [...ids, 'upgback1'].sort());
  // What the slice had set aside was asked for again.
  assert.ok(it.gmail.requests.slice(from).some((request) => request.url.includes('/messages/upgback1?')));
});

test('a listing on a row from before the watch was kept is read again from its first page, watched from then, before it can end the look back', async () => {
  const it: MailSetup = await mailSetUp();
  installs.push(it);
  const sub = newSub();
  it.gmail.mailbox(sub).addTogether(Array.from({ length: 3 }, (_, one) => ({ id: `wch${one}`, at: hoursAgo(2) - one * 60_000 })));
  const account = await it.connect(sub);
  await it.run(you, 'mail_check', { account });
  // As the upgrade leaves such a row: on its listing's first page, its
  // reach's end passed, walking, with no watch.
  await it.database
    .prepare('UPDATE sources_mail_checks SET look_page = NULL, look_found = 0, look_watch = NULL, look_shifted = 0, look_settle = 0, look_begun_at = NULL, look_before = ?, look_lower = ? WHERE account = ?')
    .bind(new Date(Date.now() - 1000).toISOString(), new Date(Date.now() - 1000).toISOString(), account)
    .run();
  const from = it.gmail.requests.length;
  await it.run(you, 'mail_check', { account });
  const kinds = it.gmail.requests.slice(from).map((request) => new URL(request.url).pathname.split('/').at(-1));
  // Its listing is read whole from its first page, watched from then, and
  // notices nothing; then a later pass begun after it.
  assert.deepEqual(kinds, ['history', 'messages', 'history']);
  const row = (await it.database.prepare('SELECT look_before FROM sources_mail_checks WHERE account = ?').bind(account).all<{ look_before: string | null }>()).results[0]!;
  assert.equal(row.look_before, null);
});

// Checks one account until no look back is under way, an hour passing for one
// that waits for its reach's end.
async function toTheEnd(it: MailSetup, account: string): Promise<void> {
  for (let call = 0; call < 20; call += 1) {
    await it.run(you, 'mail_check', { account });
    await it.passReachEnds();
    const row = (await it.database.prepare('SELECT look_before, history_end FROM sources_mail_checks WHERE account = ?').bind(account).all<{ look_before: string | null; history_end: string | null }>()).results[0]!;
    if (row.look_before === null && row.history_end === null) {
      return;
    }
  }
  throw new Error('The checks did not reach their end.');
}

test('a later pass under way on a row from before the upgrade starts again from its bookmark, and no time is recorded that claims more than is known: the upgrade, the pass completing, then a refused history ID', async () => {
  const it: MailSetup = await mailSetUp();
  installs.push(it);
  const sub = newSub();
  const box = it.gmail.mailbox(sub);
  box.add({ id: 'lgc00000', at: hoursAgo(5) });
  const account = await it.connect(sub);
  await toTheEnd(it, account);
  const bookmark = (await it.database.prepare('SELECT bookmark FROM sources_mail_checks WHERE account = ?').bind(account).all<{ bookmark: string }>()).results[0]!.bookmark;
  // As the code before this change left a pass under way: its end fixed at a
  // history ID long ago, with no time of when that was read, and its last
  // complete check twenty days ago. Mail arrived after that end, dated
  // eighteen days ago.
  box.add({ id: 'lgc00001', at: hoursAgo(1) });
  const end = String(box.history);
  box.add({ id: 'lgcgap18', at: Date.now() - 18 * 86_400_000 });
  await it.database
    .prepare('UPDATE sources_mail_checks SET bookmark_at = NULL, history_end = ?, history_end_at = NULL, page = NULL, page_done = 0, checked_at = ?, look_kept = 0 WHERE account = ?')
    .bind(end, new Date(Date.now() - 20 * 86_400_000).toISOString(), account)
    .run();
  const startedAt = new Date().toISOString();
  const from = it.gmail.requests.length;
  await it.run(you, 'mail_check', { account });
  // The pass started again from its bookmark, with no page token, to an end it read now.
  const first = new URL(it.gmail.requests.slice(from).find((request) => request.url.includes('/history?'))!.url);
  assert.deepEqual([first.searchParams.get('startHistoryId'), first.searchParams.has('pageToken')], [bookmark, false]);
  const noticed = async () => (await it.database.prepare('SELECT provider_id FROM sources_messages WHERE account = ?').bind(account).all<{ provider_id: string }>()).results.map((one) => one.provider_id);
  assert.ok((await noticed()).includes('lgcgap18'), 'mail past the old end is noticed by the pass begun again');
  const completed = (await it.database.prepare('SELECT bookmark, bookmark_at, checked_at FROM sources_mail_checks WHERE account = ?').bind(account).all<{ bookmark: string; bookmark_at: string | null; checked_at: string }>()).results[0]!;
  // The bookmark is known good from before that pass's first page, and "mail
  // last checked" claims no more than that.
  assert.ok(completed.bookmark_at !== null && completed.bookmark_at >= startedAt, String(completed.bookmark_at));
  assert.equal(completed.checked_at, completed.bookmark_at);
  assert.equal(completed.bookmark, String(box.history));
  // Then Gmail refuses the history ID: the full sync's reach starts no later
  // than an hour before the bookmark was known good, and nothing is noticed twice.
  box.forgetHistory();
  await it.run(you, 'mail_check', { account });
  const reach = (await it.database.prepare('SELECT look_after FROM sources_mail_checks WHERE account = ?').bind(account).all<{ look_after: string }>()).results[0]!.look_after;
  assert.ok(Date.parse(reach) <= Date.parse(completed.bookmark_at!) - 3_600_000);
  await toTheEnd(it, account);
  const all = await noticed();
  assert.equal(all.filter((id) => id === 'lgcgap18').length, 1);
});

test('what a look back from before the upgrade set aside is not trusted: a message on its set-aside list that is in the reach now is asked for and noticed', async () => {
  const it: MailSetup = await mailSetUp();
  installs.push(it);
  const sub = newSub();
  const box = it.gmail.mailbox(sub);
  for (let one = 0; one < 3; one += 1) {
    box.add({ id: `kpt${one}`, at: hoursAgo(2) - one * 60_000 });
  }
  box.add({ id: 'kptback1', at: hoursAgo(3) });
  const account = await it.connect(sub);
  // A look back the code before left under way: it had set aside a message
  // that is in the inbox now, as one put in Spam and taken out again would be.
  await it.run(you, 'mail_check', { account });
  await it.database.prepare("DELETE FROM sources_messages WHERE provider_id = 'kptback1'").run();
  await it.database.prepare('UPDATE sources_mail_checks SET look_skipped = ?, look_kept = 0, look_settle = 0, look_page = NULL, look_watch = NULL WHERE account = ?').bind('["kptback1"]', account).run();
  await toTheEnd(it, account);
  const noticed = (await it.database.prepare('SELECT provider_id FROM sources_messages WHERE account = ?').bind(account).all<{ provider_id: string }>()).results.map((one) => one.provider_id);
  assert.ok(noticed.includes('kptback1'));
});

test("a row from before the upgrade whose history ID Gmail refuses before any new pass recovers over the whole 90 days: when its bookmark was fixed is not known", async () => {
  const it: MailSetup = await mailSetUp({ tables: tablesBefore });
  installs.push(it);
  const sub = newSub();
  const box = it.gmail.mailbox(sub);
  const account = await it.connect(sub);
  // The row as the code before left it: its later pass complete, its last
  // complete check ten minutes ago, and no time for its bookmark. Mail dated
  // 60 days ago came after that bookmark, and Gmail no longer keeps the
  // history that names it.
  await it.database
    .prepare("INSERT INTO sources_mail_checks (account, bookmark, checked_at, checked_by, tried_at, tried, tried_complete, tried_by) VALUES (?, ?, ?, 'diligent', ?, 'checked', 1, 'diligent')")
    .bind(account, String(box.history), new Date(Date.now() - 600_000).toISOString(), new Date(Date.now() - 600_000).toISOString())
    .run();
  box.add({ id: 'lgy60day', at: Date.now() - 60 * 86_400_000 });
  box.forgetHistory();
  // The first check after the upgrade, which it makes, is the first to ask for the history.
  assert.equal((await it.counted('mail_check', { account })).answer.result, 'checked');
  const reach = (await it.database.prepare('SELECT look_after FROM sources_mail_checks WHERE account = ?').bind(account).all<{ look_after: string }>()).results[0]!.look_after;
  assert.ok(Math.abs(Date.parse(reach) - (Date.now() - 90 * 86_400_000)) < 60_000, `the reach starts 90 days back: ${reach}`);
  await toTheEnd(it, account);
  const noticed = (await it.database.prepare('SELECT provider_id FROM sources_messages WHERE account = ?').bind(account).all<{ provider_id: string }>()).results.map((one) => one.provider_id);
  assert.ok(noticed.includes('lgy60day'), 'the message of 60 days ago is noticed');
});

// A busy first check after the upgrade, made as one invocation and counted
// from its first query, the upgrade's batches included.
async function busyFirstCheck(via: 'door' | 'schedule'): Promise<{ queries: number; checked: string | undefined }> {
  const it: MailSetup = await mailSetUp({ tables: tablesBefore });
  installs.push(it);
  const sub = newSub();
  const box = it.gmail.mailbox(sub);
  box.add({ id: `bsy${via}`, at: hoursAgo(2) });
  const account = await it.connect(sub);
  // The row as the code before left it, its later pass complete; then six
  // hundred messages each added in a record of its own, forty pages of
  // history, every one of them already noticed: each page is a query, and no
  // message is asked for.
  await it.database
    .prepare("INSERT INTO sources_mail_checks (account, bookmark, checked_at, checked_by, tried_at, tried, tried_complete, tried_by) VALUES (?, ?, ?, 'diligent', ?, 'checked', 1, 'diligent')")
    .bind(account, String(box.history), new Date(Date.now() - 3_600_000).toISOString(), new Date(Date.now() - 3_600_000).toISOString())
    .run();
  const at = new Date(hoursAgo(1)).toISOString();
  const statements = [];
  for (let one = 0; one < 600; one += 1) {
    const id = `bsy${via}${String(one).padStart(4, '0')}`;
    box.add({ id, at: hoursAgo(1) });
    statements.push(
      it.database
        .prepare("INSERT INTO sources_messages (id, kind, account, provider_id, thread, happened_at, noticed_at, hints, reachable) VALUES (?, 'mail', ?, ?, ?, ?, ?, '[]', 'yes')")
        .bind(`${via === 'door' ? 'd' : 's'}${String(one).padStart(15, '0')}`, account, id, `t${id}`, at, at),
    );
  }
  await (it.database as unknown as D1Database).batch(statements as never);
  if (via === 'door') {
    const { answer, queries } = await it.counted('mail_check', { account });
    return { queries, checked: (answer.entries as { result: string }[] | undefined)?.[0]?.result };
  }
  const counter = counting(it.database);
  const store = await openStore(counter.database, PART_TABLES);
  const entries = await scheduledMailCheck(store, it.connectionsOn(store), new Date('2026-11-30T10:15:00.000Z'));
  return { queries: counter.queries(), checked: entries?.[0]?.result };
}

test('a busy first check after the upgrade stays inside the invocation\'s 50 queries, the upgrade\'s batches counted: through the door and on the schedule', async () => {
  for (const via of ['door', 'schedule'] as const) {
    const { queries, checked } = await busyFirstCheck(via);
    assert.equal(checked, 'checked', via);
    assert.ok(queries <= INVOCATION_QUERIES_AT_MOST, `${via}: ${queries} queries`);
  }
});
