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
import { hoursAgo, mailSetUp, newSub, you } from './helpers/mail-install.ts';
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
    look_page_done: 0,
    look_found: 0,
    look_size: 500,
    history_size: 15,
    turn_at: null,
    bookmark_at: null,
    history_end_at: null,
    look_watch: null,
    look_shifted: 0,
    look_settle: 0,
  });
  // The new columns keep to their bounds.
  for (const [column, value] of [['look_size', 0], ['look_size', 501], ['history_size', 16], ['look_found', 2], ['look_page_done', -1], ['look_page', 'a b'], ['look_watch', '12x'], ['look_shifted', 2], ['look_settle', 4]] as const) {
    await assert.rejects(database.prepare(`UPDATE sources_mail_checks SET ${column} = ?`).bind(value).run(), /CHECK/, column);
  }
  // Opening again applies no step twice.
  await openStore(database, PART_TABLES);
  assert.equal((await upgraded.rows("SELECT step FROM store_upgrades WHERE part = 'sources'")).length, PART_TABLES.find((tables) => tables.part === 'sources')!.steps.length);
});

test('a look back that was under way in slices carries on as a listing: its reach is kept, what it left out stays set aside, and nothing in the reach is missed', async () => {
  const it: MailSetup = await mailSetUp();
  installs.push(it);
  const sub = newSub();
  const box = it.gmail.mailbox(sub);
  const ids = box.addTogether(Array.from({ length: 120 }, (_, one) => ({ id: `upg${String(one).padStart(4, '0')}`, at: hoursAgo(1) - one * 3_600_000 }))).map((message) => message.id);
  box.add({ id: 'upgspam1', at: hoursAgo(3), labels: ['SPAM'] });
  const account = await it.connect(sub);
  await it.run(you, 'mail_check', { account });
  // As the upgrade leaves a row whose look back was under way in slices: the
  // slice's lower edge where how far back it has got is now kept, its IDs
  // looked at and not noticed, and the new columns at their defaults.
  const reach = (await it.database.prepare('SELECT look_after, look_before FROM sources_mail_checks WHERE account = ?').bind(account).all<{ look_after: string; look_before: string }>()).results[0]!;
  await it.database
    .prepare("UPDATE sources_mail_checks SET look_lower = ?, look_skipped = '[\"upgspam1\"]', look_page = NULL, look_page_done = 0, look_found = 0, look_size = 500 WHERE account = ?")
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
  assert.deepEqual(noticed, [...ids].sort());
  // What the slice had set aside was not asked for again.
  assert.equal(it.gmail.requests.slice(from).some((request) => request.url.includes('/messages/upgspam1?')), false);
});

test('a listing under way on a row from before the watch was kept cannot end the look back: a new, watched listing follows it', async () => {
  const it: MailSetup = await mailSetUp();
  installs.push(it);
  const sub = newSub();
  it.gmail.mailbox(sub).addTogether(Array.from({ length: 3 }, (_, one) => ({ id: `wch${one}`, at: hoursAgo(2) - one * 60_000 })));
  const account = await it.connect(sub);
  await it.run(you, 'mail_check', { account });
  // As the upgrade leaves such a row: part way down its listing's first page,
  // its reach's end passed, walking, with no watch.
  await it.database
    .prepare('UPDATE sources_mail_checks SET look_page = NULL, look_page_done = 1, look_found = 0, look_watch = NULL, look_shifted = 0, look_settle = 0, look_before = ?, look_lower = ? WHERE account = ?')
    .bind(new Date(Date.now() - 1000).toISOString(), new Date(Date.now() - 1000).toISOString(), account)
    .run();
  const from = it.gmail.requests.length;
  await it.run(you, 'mail_check', { account });
  const kinds = it.gmail.requests.slice(from).map((request) => new URL(request.url).pathname.split('/').at(-1));
  // Its listing ends noticing nothing, and is not watched: a watched one follows, then a later pass.
  assert.deepEqual(kinds, ['history', 'messages', 'messages', 'history']);
  const row = (await it.database.prepare('SELECT look_before FROM sources_mail_checks WHERE account = ?').bind(account).all<{ look_before: string | null }>()).results[0]!;
  assert.equal(row.look_before, null);
});
