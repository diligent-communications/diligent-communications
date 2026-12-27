import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Write } from '../../../contracts/operation.ts';
import { connect, signedInScreen } from '../../connections/test/helpers/connect.ts';
import { PRETEND_ACCOUNTS, pretendSetup } from '../../connections/test/helpers/pretend-google.ts';
import { replyRecovery } from '../../effects/src/reply-recovery.ts';
import { pruneInboundTexts } from '../../sources/src/text-add.ts';
import { openStore } from '../../store/src/store.ts';
import type { Store } from '../../store/src/store.ts';
import { PART_TABLES } from '../src/parts.ts';
import { madeUp, startInstall } from './helpers/local-install.ts';

const DAY = 86_400_000;
const id = (n: number) => n.toString(16).padStart(32, '0');
const firstLine = id(9001);
const otherLine = id(9002);
const ids = 'WITH RECURSIVE ids(n) AS (VALUES (1) UNION ALL SELECT n + 1 FROM ids WHERE n < 6207)';
const direction = "CASE WHEN n BETWEEN 208 AND 1207 THEN 'out' ELSE 'in' END";
const via = "CASE WHEN n % 2 = 0 THEN 'sms' ELSE 'mms' END";

test('the Host upgrades and sweeps expired inbound bodies in bounded batches even when reply recovery fails', async (t) => {
  const install = await startInstall();
  t.after(() => install.close());
  const db = await install.database() as unknown as D1Database;
  const cutoff = new Date(Date.now() - 2 * DAY);
  cutoff.setUTCHours(0, 0, 0, 0);
  const after = (ms: number) => new Date(cutoff.getTime() + ms);
  const expired = cutoff.toISOString();
  const live = after(180 * DAY).toISOString();
  const happened = after(-365 * DAY).toISOString();
  const liveHappened = after(-185 * DAY).toISOString();

  // The 128 Host steps at c0a97977, before the inbound text index.
  const previous = PART_TABLES.map((part) => part.part === 'sources' ? { ...part, steps: part.steps.slice(0, 38) } : part);
  const seed = await openStore(db, previous, after(-DAY));
  const ledger = 'SELECT part, step, applied_at FROM store_upgrades ORDER BY part, step';
  const beforeUpgrade = await seed.rows(ledger);
  assert.equal(beforeUpgrade.length, 128);
  assert.deepEqual(await seed.rows("SELECT name FROM sqlite_schema WHERE name = 'sources_inbound_text_expiry'"), []);
  assert.equal(await seed.land([
    { sql: "INSERT INTO sources_lines (id, label, device) VALUES (?, 'First line', 'fixture1'), (?, 'Other line', 'fixture2')",
      values: [firstLine, otherLine] },
    { sql: `${ids} INSERT INTO sources_messages (id, kind, account, provider_id, thread, happened_at, noticed_at, hints, reachable)
      SELECT printf('%032x', n), 'text', CASE WHEN n % 3 = 0 THEN ? ELSE ? END, ${via} || ':' || n, 'fixture-thread',
        CASE WHEN n <= 1207 THEN ? ELSE ? END, CASE WHEN n <= 1207 THEN ? ELSE ? END,
        json_array(${direction}, ${via}), 'yes' FROM ids`,
      values: [firstLine, otherLine, happened, liveHappened, happened, liveHappened] },
    { sql: `${ids} INSERT INTO sources_words (message, "with", sender, direction, words, attachments, words_by, by, remove_after)
      SELECT printf('%032x', n), '+13605550120', 'Fixture sender', ${direction}, CASE WHEN n = 207 THEN '' ELSE 'Fixture body ' || n END,
        CASE WHEN n % 2 = 0 THEN 0 ELSE 1 END, '', 'you',
        CASE WHEN n = 205 THEN ? WHEN n = 206 THEN ? WHEN n <= 1207 THEN ? ELSE ? END FROM ids`,
      values: [after(-1).toISOString(), after(1).toISOString(), expired, live] },
    { sql: `INSERT INTO sources_messages (id, kind, account, provider_id, happened_at, noticed_at, hints, reachable) VALUES
      ('fixturecall', 'call', ?, 'fixture-call', ?, ?, '["in"]', 'yes'),
      ('fixturevoicemail', 'call', ?, 'fixture-voicemail', ?, ?, '["in","voicemail"]', 'yes')`,
      values: [firstLine, happened, happened, otherLine, liveHappened, liveHappened] },
    { sql: `INSERT INTO sources_words (message, "with", sender, direction, words, attachments, words_by, by, remove_after) VALUES
      ('fixturecall', '+13605550120', '', 'in', 'Fixture call words', 0, 'Fixture producer', 'you', ?),
      ('fixturevoicemail', '+13605550120', '', 'in', 'Fixture voicemail words', 0, 'Fixture producer', 'you', ?)`,
      values: [expired, live] },
    { sql: "INSERT INTO sources_calls (message, revision, remove_after) VALUES ('fixturecall', 1, ?), ('fixturevoicemail', 1, ?)",
      values: [expired, live] },
  ]), 'landed');

  const cleared = async () => (await seed.rows<{ message: string }>(
    "SELECT message FROM sources_words WHERE words = '' AND message <> ? ORDER BY message", id(207),
  )).map(({ message }) => message);
  const firstThrough = (last: number) => Array.from({ length: last }, (_, i) => id(i + 1));
  const sample = () => seed.rows<{ message: string; words: string; attachments: number; remove_after: string }>(`
    SELECT message, words, attachments, remove_after FROM sources_words
    WHERE message IN (?, ?, ?, ?, 'fixturevoicemail') ORDER BY message`, id(206), id(207), id(208), id(1208));
  const preserved = await sample();
  assert.deepEqual(await cleared(), []);

  // Recovery uses the database clock. Its prepared-reply marker is still
  // live at the simulated wake times, so only the recovery prune hits the fault.
  assert.equal(await seed.land([
    { sql: `INSERT INTO effects_reply_recovery (receipt, account, thread, parent, draft, version, words, quote_omitted, expires_at)
      VALUES ('fixture-recovery', 'fixture-box', 'thread', 'parent', 'draft', 'v1', 'Fixture edit', 0, ?)`,
      values: [after(2_700_000).toISOString()] },
    { sql: `CREATE TRIGGER stop_fixture_recovery_prune BEFORE DELETE ON effects_reply_recovery
      BEGIN SELECT json('fixture recovery prune failure'); END`, values: [] },
  ]), 'landed');
  // This runtime error propagates through the store's batch call.
  await assert.rejects(replyRecovery(seed).prune(), /malformed JSON/);
  const recovery = () => seed.rows('SELECT receipt FROM effects_reply_recovery');

  // The first wake after a missed midnight also applies the index migration.
  await install.scheduled(after(600_000));
  assert.deepEqual(await cleared(), [...firstThrough(99), id(205)], 'the first affected wake clears 100 bodies');
  const afterUpgrade = await seed.rows<{ part: string; step: number }>(ledger);
  assert.deepEqual(afterUpgrade.filter(({ part, step }) => part !== 'sources' || step !== 39), beforeUpgrade);
  assert.equal(afterUpgrade.length, 129);
  assert.deepEqual(await seed.rows(`SELECT DISTINCT m.account FROM sources_messages m JOIN sources_words w ON w.message = m.id
    WHERE w.words = '' AND w.message <> ? ORDER BY m.account`, id(207)), [{ account: firstLine }, { account: otherLine }]);
  assert.deepEqual(await seed.rows("SELECT remove_after FROM sources_calls WHERE message = 'fixturecall'"), [{ remove_after: null }]);
  assert.deepEqual(await seed.rows("SELECT message FROM sources_words WHERE message = 'fixturecall'"), []);

  await install.scheduled(after(900_000));
  const firstTwoBatches = [...firstThrough(199), id(205)];
  assert.deepEqual(await cleared(), firstTwoBatches, 'the next wake sweeps while the recovery fault persists');
  assert.deepEqual(await recovery(), [{ receipt: 'fixture-recovery' }]);
  assert.doesNotMatch(install.logs(), /malformed JSON|Fixture body|Fixture edit/);
  await seed.landOne({ sql: 'DROP TRIGGER stop_fixture_recovery_prune', values: [] });

  await seed.landOne({ sql: `CREATE TRIGGER stop_fixture_sweep BEFORE UPDATE OF words ON sources_words
    WHEN OLD.message = '${id(204)}' BEGIN SELECT RAISE(ABORT, 'Fixture interrupted sweep'); END`, values: [] });
  await install.scheduled(after(1_200_000));
  assert.deepEqual(await cleared(), firstTwoBatches);
  assert.deepEqual(await recovery(), []);
  await seed.landOne({ sql: 'DROP TRIGGER stop_fixture_sweep', values: [] });
  await install.scheduled(after(1_500_000));
  assert.deepEqual(await cleared(), firstThrough(205));
  await install.scheduled(after(DAY - 300_000));
  assert.deepEqual(await cleared(), firstThrough(205));
  assert.deepEqual(await sample(), preserved);
  await install.scheduled(after(DAY + 300_000));
  assert.deepEqual(await cleared(), firstThrough(206));
  assert.deepEqual(await sample(), [{ ...preserved[0], words: '' }, ...preserved.slice(1)]);
  assert.deepEqual(await seed.rows(ledger), afterUpgrade);

  const measured: Store = {
    ...seed,
    async landOne<Row>({ sql, values }: Write): Promise<Row[]> {
      const plan = await db.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...values).all<{ detail: string }>();
      const details = plan.results.map(({ detail }) => detail).join('\n');
      assert.match(details, /SEARCH w USING INDEX sources_inbound_text_expiry \(remove_after</);
      assert.doesNotMatch(details, /SCAN w|TEMP B-TREE/);
      const result = await db.prepare(sql).bind(...values).all<Row>();
      assert.equal(result.meta.rows_written, 0);
      assert.ok(result.meta.rows_read < 10, JSON.stringify(result.meta));
      t.diagnostic(details);
      return result.results;
    },
  };
  // A scheduled cutoff in the future still cannot clear an unexpired body.
  await pruneInboundTexts(measured, after(366 * DAY));
});

test('a failed text sweep leaves the scheduled mail check usable and retries on the next wake', async (t) => {
  const install = await startInstall({ pretendGoogle: true });
  t.after(() => install.close());
  const person = await signedInScreen(install);
  await connect(install, person, { label: 'Fixture mailbox', ...pretendSetup(madeUp('secret')) }, PRETEND_ACCOUNTS.work);
  const store = await openStore(await install.database() as unknown as D1Database, PART_TABLES);
  const expired = new Date(Date.now() - DAY).toISOString();
  const happened = new Date(Date.now() - 366 * DAY).toISOString();
  assert.equal(await store.land([
    { sql: "INSERT INTO sources_lines (id, label, device) VALUES (?, 'Fixture line', 'fixture-device')", values: [firstLine] },
    { sql: `INSERT INTO sources_messages (id, kind, account, provider_id, thread, happened_at, noticed_at, hints, reachable)
      VALUES (?, 'text', ?, 'sms:fixture', 'fixture-thread', ?, ?, '["in","sms"]', 'yes')`,
      values: [id(1), firstLine, happened, happened] },
    { sql: `INSERT INTO sources_words (message, "with", sender, direction, words, attachments, words_by, by, remove_after)
      VALUES (?, '+13605550120', 'Fixture sender', 'in', 'Fixture SMS body', 0, '', 'you', ?)`,
      values: [id(1), expired] },
    { sql: `CREATE TRIGGER stop_fixture_sweep BEFORE UPDATE OF words ON sources_words
      BEGIN SELECT RAISE(ABORT, 'Fixture interrupted sweep'); END`, values: [] },
  ]), 'landed');
  const body = () => store.rows('SELECT words FROM sources_words WHERE message = ?', id(1));
  const mailAttempt = () => store.rows('SELECT tried, tried_by FROM sources_mail_checks WHERE tried_at IS NOT NULL');
  assert.deepEqual(await mailAttempt(), []);

  const wake = new Date(Math.ceil(Date.now() / 900_000) * 900_000);
  await install.scheduled(wake);
  assert.deepEqual(await body(), [{ words: 'Fixture SMS body' }]);
  assert.deepEqual(await mailAttempt(), [{ tried: 'checked', tried_by: 'diligent' }]);
  assert.doesNotMatch(install.logs(), /Fixture interrupted sweep|Fixture SMS body/);

  await store.landOne({ sql: 'DROP TRIGGER stop_fixture_sweep', values: [] });
  await install.scheduled(new Date(wake.getTime() + 300_000));
  assert.deepEqual(await body(), [{ words: '' }]);
});
