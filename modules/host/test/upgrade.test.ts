import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { symlinkSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import type { Agent } from '../../../contracts/agent.ts';
import type { Matter } from '../../../contracts/matter.ts';
import { openAccess } from '../../access/src/access.ts';
import { madeUpBrief } from '../../brief/test/helpers/made-up.ts';
import { effectsTables } from '../../effects/src/fence.ts';
import { githubIssueProposalRefusalStep, githubIssueProposalStep } from '../../effects/src/github-issues.ts';
import { replyRecoveryPrivacyStep, replyRecoveryRollbackStep } from '../../effects/src/reply-recovery.ts';
import { hostedSmsReadIndexes, hostedSmsStep } from '../../effects/src/sms.ts';
import { textActionStep } from '../../effects/src/text-actions.ts';
import { openDoor } from '../../operations/src/door.ts';
import { findOperation } from '../../operations/src/list.ts';
import { openStore } from '../../store/src/store.ts';
import type { Tables } from '../../store/src/store.ts';
import { PART_TABLES } from '../src/parts.ts';
import { fictionalGitHubBindings } from './helpers/github-entry.ts';
import { madeUp, madeUpKey, newFolder, REPOSITORY, sendHere, startInstall, startInstallOnDisk } from './helpers/local-install.ts';
import type { Database } from './helpers/local-install.ts';
import { screen } from './helpers/ways.ts';

// Exact released Host schema contract at commit 4d1453ad9bf6eddfa579b3d5c28fde9f911bea59.
const RELEASED_COMMIT = '4d1453ad9bf6eddfa579b3d5c28fde9f911bea59';
const RELEASED_TOTAL_STEPS = 122;
const CANDIDATE_TOTAL_STEPS = 129;
const RELEASED_PART_STEP_COUNTS: readonly (readonly [string, number])[] = [
  ['store', 4],
  ['operations', 3],
  ['access', 7],
  ['brief', 11],
  ['links', 4],
  ['people', 6],
  ['sources', 38],
  ['sorting', 8],
  ['connections', 5],
  ['effects', 28],
  ['plans', 4],
  ['links_projects', 3],
  ['attachment_permissions', 1],
];
const RELEASED_MANIFEST_SHA256 = 'd756be8f658978a2505ffce8e024e47978326ebda3d9a8c160aad632faef22da';
const EFFECTS_27_SHA256 = '99a0b6556ea40f3aedb422b8341343a2b02bbd40168147ad0a7c4672a01227be';
const EFFECTS_28_SHA256 = 'd752470df307bd6537ee3a9b1c9b7abbd6daf950bfe2fe1bfc6ac3838072f478';
const EFFECTS_29_SHA256 = 'a645e06270a77aa1d454c6d4b3de809ebe1580b529c48af50e3a74f83dbc8497';
const EFFECTS_30_SHA256 = '2493b44311519c407fdf3d27d5ddd64b4d3f78a14a9a36b3e27b7b016b352ed0';
const EFFECTS_31_SHA256 = '3a49b946fea35a3af3e626319cb575cf391e305191cb57fc1104213cada2d5a8';
const PRIVACY_TRIGGERS = [
  'effects_reply_recovery_disconnect',
  'effects_reply_recovery_reset',
] as const;

const RESTART_ENTRY = 'modules/app/test/helpers/northbank-github-sync-entry.ts';
const GITHUB_ENTRY = 'modules/host/test/helpers/github-entry.ts';
const PROVIDER_PATH = '/__test/github';
const REPO = fictionalGitHubBindings.GITHUB_ISSUE_REPOSITORY;
const REPO_ID = Number(fictionalGitHubBindings.GITHUB_ISSUE_REPOSITORY_ID);

const hash = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function manifestDigest(tables: readonly Tables[]): string {
  return hash(tables.map(({ part, steps }) => ({ part, steps: steps.map((step) => hash(step)) })));
}

// Build the exact prior assembled Host tables explicitly from the released
// contract (27 pre-privacy effects steps + replyRecoveryPrivacyStep at slot 28),
// and assert its full 122-step SHA-256 digest against the released commit so
// the baseline can never drift silently from the deployed ledger.
function releasedHostTables(): readonly Tables[] {
  const byPart = new Map(PART_TABLES.map((tables) => [tables.part, tables]));
  const releasedEffectsSteps = [...effectsTables.steps.slice(0, 27), replyRecoveryPrivacyStep];
  assert.equal(releasedEffectsSteps.length, 28);
  assert.deepEqual(releasedEffectsSteps[26], replyRecoveryRollbackStep);
  assert.deepEqual(releasedEffectsSteps[27], replyRecoveryPrivacyStep);
  assert.equal(hash(releasedEffectsSteps[26]), EFFECTS_27_SHA256);
  assert.equal(hash(releasedEffectsSteps[27]), EFFECTS_28_SHA256);

  const tables: Tables[] = RELEASED_PART_STEP_COUNTS.map(([part, count]) => {
    if (part === 'effects') {
      return { part, steps: releasedEffectsSteps };
    }
    const found = byPart.get(part);
    assert.ok(found, `Missing released part ${part}`);
    assert.ok(found.steps.length >= count, `Part ${part} shrank below released step count ${count}`);
    return { part, steps: found.steps.slice(0, count) };
  });

  const total = tables.reduce((sum, entry) => sum + entry.steps.length, 0);
  assert.equal(total, RELEASED_TOTAL_STEPS);
  assert.equal(manifestDigest(tables), RELEASED_MANIFEST_SHA256);
  return tables;
}

type UpgradeRow = { part: string; step: number; applied_at: string };
type SchemaRow = { type: string; name: string; tbl_name: string; sql: string | null };

async function readUpgrades(db: Database): Promise<UpgradeRow[]> {
  return (await db.prepare('SELECT part, step, applied_at FROM store_upgrades ORDER BY part, step').all<UpgradeRow>()).results;
}

async function readSchema(db: Database): Promise<SchemaRow[]> {
  return (await db.prepare(
    "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name",
  ).all<SchemaRow>()).results;
}

async function readPrivacyTriggers(db: Database): Promise<string[]> {
  return (await db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name IN ('effects_reply_recovery_disconnect', 'effects_reply_recovery_reset') ORDER BY name",
  ).all<{ name: string }>()).results.map((row) => row.name);
}

async function filesIn(folder: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    const full = path.join(folder, entry.name);
    if (entry.isDirectory()) found.push(...(await filesIn(full)));
    else if (entry.isFile()) found.push(full);
  }
  return found;
}

async function sqliteFileIn(folder: string): Promise<string> {
  const files = (await filesIn(folder)).filter((file) => file.includes(`${path.sep}d1${path.sep}`) && file.endsWith('.sqlite'));
  assert.ok(files.length >= 1, 'Expected persisted D1 SQLite database file');
  return files.find((file) => path.basename(file) !== 'db.sqlite') ?? files[0]!;
}

async function proveClosed(origin: string): Promise<void> {
  await assert.rejects(sendHere(origin, { signal: AbortSignal.timeout(2_000) }), (error: unknown) => {
    assert.ok(error instanceof TypeError);
    assert.equal((error.cause as NodeJS.ErrnoException).code, 'ECONNREFUSED');
    return true;
  });
}

async function seedOwnerOnReleasedStore(
  store: Awaited<ReturnType<typeof openStore>>,
  setupCode: string,
  password: string,
  now: Date,
): Promise<void> {
  const access = openAccess({ store, setupCode });
  const door = openDoor({ store, operations: [findOperation('password_set')!], work: { password_set: access.work.password_set! }, now: () => now });
  const set = await door.run({ kind: 'nobody' }, 'password_set', { code: setupCode, password });
  assert.equal(set.answer.result, 'set');
}

async function seedReplyRecoveryState(
  store: Awaited<ReturnType<typeof openStore>>,
  key: { account: string; thread: string; parent: string; receipt: string },
  words: string,
  at: string,
): Promise<void> {
  assert.equal(await store.land([
    {
      sql: `INSERT INTO connections_accounts (id, provider_id, label, address, state, state_at, setup, sign_in, version, made_at)
        VALUES (?, ?, 'Fictional work', 'mail@example.test', 'connected', ?, 'v1.fixture.setup', 'v1.fixture.signin', 1, ?)`,
      values: [key.account, `provider-${key.account}`, at, at],
    },
    {
      sql: `INSERT INTO effects_send_claims (account, draft, state, request_id, version, message_id, claimed_at,
        closed_at, sent_message, sent_thread, reply_parent)
        VALUES (?, 'fictional-draft', 'sent', ?, 'fictional-version', '<fictional@mail.gmail.com>', ?, ?, 'fictional-sent', ?, ?)`,
      values: [key.account, key.receipt, at, at, key.thread, key.parent],
    },
    {
      sql: `INSERT INTO effects_reply_recovery (receipt, account, thread, parent, draft, version, words, quote_omitted, expires_at)
        VALUES (?, ?, ?, ?, 'fictional-draft', 'fictional-version', ?, 0, '2099-12-22T20:00:00.000Z')`,
      values: [key.receipt, key.account, key.thread, key.parent, words],
    },
  ]), 'landed');
}

test('assembled Host PART_TABLES preserves the exact 122-step released contract at effects:28 and keeps standalone effectsTables independent', async (t) => {
  const released = releasedHostTables();

  assert.equal(PART_TABLES.reduce((sum, entry) => sum + entry.steps.length, 0), CANDIDATE_TOTAL_STEPS);
  assert.deepEqual(PART_TABLES.map(({ part }) => part), RELEASED_PART_STEP_COUNTS.map(([part]) => part));

  // Verify the candidate's 122-step prefix is byte-for-byte identical to the released Host contract.
  const candidatePrefix: Tables[] = RELEASED_PART_STEP_COUNTS.map(([part, count]) => {
    const entry = PART_TABLES.find((tables) => tables.part === part)!;
    return { part, steps: entry.steps.slice(0, count) };
  });
  assert.equal(manifestDigest(candidatePrefix), RELEASED_MANIFEST_SHA256);

  const effects = PART_TABLES.find(({ part }) => part === 'effects')!;
  assert.equal(effects.steps.length, 33);
  assert.deepEqual(effects.steps[32], hostedSmsReadIndexes);
  assert.deepEqual(effects.steps[31], hostedSmsStep);
  assert.deepEqual(effects.steps[26], replyRecoveryRollbackStep);
  assert.deepEqual(effects.steps[27], replyRecoveryPrivacyStep);
  assert.deepEqual(effects.steps[28], githubIssueProposalStep);
  assert.deepEqual(effects.steps[29], githubIssueProposalRefusalStep);
  assert.deepEqual(effects.steps[30], textActionStep);
  assert.equal(hash(effects.steps[26]), EFFECTS_27_SHA256);
  assert.equal(hash(effects.steps[27]), EFFECTS_28_SHA256);
  assert.equal(hash(effects.steps[28]), EFFECTS_29_SHA256);
  assert.equal(hash(effects.steps[29]), EFFECTS_30_SHA256);
  assert.equal(hash(effects.steps[30]), EFFECTS_31_SHA256);

  // When the released commit is present in git history, cross-check against its archived PART_TABLES directly.
  const gitOptions = { cwd: REPOSITORY, env: { ...process.env, GIT_NO_LAZY_FETCH: '1' }, encoding: 'utf8' } as const;
  if (spawnSync('git', ['cat-file', '-e', `${RELEASED_COMMIT}^{commit}`], gitOptions).status === 0) {
    const folder = newFolder('released-host-archive');
    const archive = path.join(folder, 'released.tar');
    const link = path.join(folder, 'node_modules');
    execFileSync('git', ['archive', '--format=tar', `--output=${archive}`, RELEASED_COMMIT, 'modules', 'contracts', 'package.json'], gitOptions);
    execFileSync('tar', ['-xf', archive, '-C', folder]);
    symlinkSync(path.join(REPOSITORY, 'node_modules'), link, 'junction');
    try {
      const archived = await import(pathToFileURL(path.join(folder, 'modules/host/src/parts.ts')).href) as { PART_TABLES: readonly Tables[] };
      assert.equal(JSON.stringify(archived.PART_TABLES), JSON.stringify(released));
      assert.equal(JSON.stringify(archived.PART_TABLES), JSON.stringify(candidatePrefix));
    } finally {
      unlinkSync(link);
    }
  }

  // Standalone effectsTables remains free of Host-only Access and Connections table triggers.
  assert.equal(effectsTables.steps.length, 30);
  assert.equal(effectsTables.steps.includes(replyRecoveryPrivacyStep), false);
  assert.deepEqual(effectsTables.steps[26], replyRecoveryRollbackStep);
  assert.deepEqual(effectsTables.steps[27], githubIssueProposalStep);
  assert.deepEqual(effectsTables.steps[28], githubIssueProposalRefusalStep);
  assert.deepEqual(effectsTables.steps[29], textActionStep);

  const standaloneHost = await startInstall();
  t.after(() => standaloneHost.close());
  const standaloneDb = await standaloneHost.database();
  const standaloneStore = await openStore(standaloneDb as unknown as D1Database, [effectsTables]);
  assert.equal((await standaloneStore.rows<{ n: number }>("SELECT COUNT(*) AS n FROM store_upgrades WHERE part = 'effects'"))[0]?.n, 30);
  assert.deepEqual(await readPrivacyTriggers(standaloneDb), []);
  const proposalColumns = await standaloneStore.rows<{ name: string }>("SELECT name FROM pragma_table_info('effects_github_issue_proposals')");
  assert.ok(proposalColumns.some((col) => col.name === 'refused_version'));
});

test('the exact 6b07722a 127-step store adds the effects:33 and sources:39 indexes and reopens with fresh-schema parity', async (t) => {
  const base = '6b07722af3066e19f75bba7c0dc3bc1649e81141';
  const prefix = PART_TABLES.map(({ part, steps }) => {
    if (part === 'effects') return { part, steps: steps.slice(0, 32) };
    if (part === 'sources') return { part, steps: steps.slice(0, 38) };
    return { part, steps };
  });
  assert.equal(prefix.reduce((total, { steps }) => total + steps.length, 0), 127);
  // Shallow CI checkouts can run the schema test from the candidate prefix.
  // The pinned worktree can additionally prove it against the actual archive.
  const git = { cwd: REPOSITORY, env: { ...process.env, GIT_NO_LAZY_FETCH: '1' } };
  let prior = prefix;
  if (spawnSync('git', ['cat-file', '-e', `${base}^{commit}`], git).status === 0) {
    const folder = newFolder('host-sms-127-archive');
    const archive = path.join(folder, 'base.tar');
    const link = path.join(folder, 'node_modules');
    execFileSync('git', ['archive', '--format=tar', `--output=${archive}`, base, 'modules', 'contracts', 'package.json'], git);
    execFileSync('tar', ['-xf', archive, '-C', folder]);
    symlinkSync(path.join(REPOSITORY, 'node_modules'), link, 'junction');
    try {
      const archived = await import(pathToFileURL(path.join(folder, 'modules/host/src/parts.ts')).href);
      assert.equal(JSON.stringify(prefix), JSON.stringify(archived.PART_TABLES));
      prior = archived.PART_TABLES;
      t.diagnostic(`Checked exact archived Host tables at ${base}`);
    } finally {
      unlinkSync(link);
    }
  }
  const old = await startInstall();
  const fresh = await startInstall();
  t.after(() => Promise.all([old.close(), fresh.close()]));
  const db = await old.database();
  const freshDb = await fresh.database();
  const created = new Date('2026-12-23T12:00:00.001Z');
  const changed = new Date('2026-12-25T12:00:00.999Z');
  const store = await openStore(db as unknown as D1Database, prior, created);
  await seedReplyRecoveryState(store, { account: '6666666666666666', thread: 'old-thread', parent: 'old-parent', receipt: 'old-receipt' },
    'Legacy recovery words', created.toISOString());
  await db.prepare(`INSERT INTO effects_sms_outbox (intent, acceptance, selection, salt, fingerprint, target_hash, version, status)
    VALUES ('old-sms', '{}', '{}', 'fixture', 'fixture', 'fixture', 1, '{}')`).run();
  const oldRows = (await db.prepare('SELECT * FROM effects_sms_outbox').all()).results;
  const oldRecovery = (await db.prepare('SELECT * FROM effects_reply_recovery').all()).results;
  await db.prepare(`INSERT INTO effects_sms_items
    (id, session_id, origin_key, maker_id, maker_name, version, digest, payload,
     line, phone, state, created_ms, last_ms, approved_ms, attempt, receipt)
    VALUES
      ('draft', 'owner', 'shared', 'you', 'Owner', 2, 'digest-draft', '{}', 'line', 'phone', 'draft', 1, 2, NULL, NULL, NULL),
      ('proposal', NULL, 'shared', 'agent', 'Preparer', 1, 'digest-proposal', '{}', 'line', 'phone', 'proposed', 2, 2, NULL, NULL, NULL),
      ('queue', 'owner', 'queued-origin', 'you', 'Owner', 1, 'digest-queue', '{}', 'line', 'phone', 'queued', 3, 4, 4, 'attempt1', '{}'),
      ('conflict', 'owner', 'shared', 'you', 'Owner', 1, 'digest-conflict', NULL, 'line', 'phone', 'sent', 0, 3, 1, 'attempt2', '{"conflict":true}'),
      ('closed', NULL, 'shared', 'agent', 'Preparer', 1, 'digest-closed', NULL, 'line', 'phone', 'denied', 0, 1, NULL, NULL, NULL)`).run();
  const existingSms = (await db.prepare('SELECT * FROM effects_sms_items ORDER BY id').all()).results;
  const oldSchema = await readSchema(db);
  const oldLedger = await readUpgrades(db);
  const upgraded = await openStore(db as unknown as D1Database, PART_TABLES, changed);
  assert.equal(upgraded.queries!(), 2);
  const opened = await openStore(db as unknown as D1Database, PART_TABLES);
  assert.equal(opened.queries!(), 1);
  const ledger = await readUpgrades(db);
  const isAdded = ({ part, step }: UpgradeRow) => (part === 'effects' && step === 33) || (part === 'sources' && step === 39);
  assert.deepEqual(ledger.filter((row) => !isAdded(row)), oldLedger);
  assert.deepEqual(ledger.filter(isAdded), [
    { part: 'effects', step: 33, applied_at: changed.toISOString() },
    { part: 'sources', step: 39, applied_at: changed.toISOString() },
  ]);
  const schema = await readSchema(db);
  assert.deepEqual(schema.filter(({ name }) => ![
    'effects_sms_items_proposed', 'effects_sms_items_conflict', 'sources_inbound_text_expiry',
  ].includes(name)), oldSchema);
  assert.deepEqual((await db.prepare('SELECT * FROM effects_sms_outbox').all()).results, oldRows);
  assert.deepEqual((await db.prepare('SELECT * FROM effects_reply_recovery').all()).results, oldRecovery);
  assert.deepEqual((await db.prepare('SELECT * FROM effects_sms_items ORDER BY id').all()).results, existingSms);
  const reopened = await openStore(db as unknown as D1Database, PART_TABLES);
  assert.equal(reopened.queries!(), 1);
  assert.deepEqual(await readUpgrades(db), ledger);
  for (const [query, index] of [
    ["SELECT id FROM effects_sms_items WHERE state = 'proposed' AND created_ms > 0 ORDER BY created_ms, id LIMIT 20", 'effects_sms_items_proposed'],
    ["SELECT 1 FROM effects_sms_items WHERE origin_key = 'shared' AND json_extract(receipt, '$.conflict') = 1", 'effects_sms_items_conflict'],
  ]) {
    const plan = (await db.prepare(`EXPLAIN QUERY PLAN ${query}`).all<{ detail: string }>()).results;
    assert.ok(plan.some((row) => String(row.detail).includes(index)), JSON.stringify(plan));
    t.diagnostic(JSON.stringify(plan));
  }
  assert.equal((await openStore(freshDb as unknown as D1Database, PART_TABLES).then((next) => next.queries!())), 2);
  assert.equal((await openStore(freshDb as unknown as D1Database, PART_TABLES).then((next) => next.queries!())), 1);
  assert.equal((await readUpgrades(freshDb)).length, CANDIDATE_TOTAL_STEPS);
  assert.deepEqual(await readSchema(freshDb), schema);
});

test('upgrading the exact 122-step Host D1 store preserves all prior ledger timestamps and privacy triggers, applies new steps once, and matches a fresh schema', async (t) => {
  const released = releasedHostTables();
  const releasedAt = new Date('2026-12-20T12:00:00.000Z');
  const upgradedAt = new Date('2026-12-22T12:00:00.000Z');
  const reopenedAt = new Date('2026-12-23T00:00:00.000Z');

  const upgradedInstall = await startInstall();
  const freshInstall = await startInstall();
  t.after(async () => {
    await Promise.allSettled([upgradedInstall.close(), freshInstall.close()]);
  });

  const db = await upgradedInstall.database();
  const beforeStore = await openStore(db as unknown as D1Database, released, releasedAt);
  const beforeUpgrades = await readUpgrades(db);
  assert.equal(beforeUpgrades.length, RELEASED_TOTAL_STEPS);
  assert.ok(beforeUpgrades.every((row) => row.applied_at === releasedAt.toISOString()));
  assert.deepEqual(await readPrivacyTriggers(db), [...PRIVACY_TRIGGERS]);
  assert.equal(
    (await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effects_github_issue_proposals'").all()).results.length,
    0,
  );

  const afterStore = await openStore(db as unknown as D1Database, PART_TABLES, upgradedAt);
  assert.equal(afterStore.queries!(), 2);
  const afterUpgrades = await readUpgrades(db);
  assert.equal(afterUpgrades.length, CANDIDATE_TOTAL_STEPS);
  const beforeByKey = new Map(beforeUpgrades.map((row) => [`${row.part}:${row.step}`, row.applied_at]));
  const added = afterUpgrades.filter((row) => !beforeByKey.has(`${row.part}:${row.step}`));
  assert.deepEqual(added, [
    { part: 'brief', step: 12, applied_at: upgradedAt.toISOString() },
    { part: 'effects', step: 29, applied_at: upgradedAt.toISOString() },
    { part: 'effects', step: 30, applied_at: upgradedAt.toISOString() },
    { part: 'effects', step: 31, applied_at: upgradedAt.toISOString() },
    { part: 'effects', step: 32, applied_at: upgradedAt.toISOString() },
    { part: 'effects', step: 33, applied_at: upgradedAt.toISOString() },
    { part: 'sources', step: 39, applied_at: upgradedAt.toISOString() },
  ]);
  for (const row of beforeUpgrades) {
    const surviving = afterUpgrades.find((entry) => entry.part === row.part && entry.step === row.step);
    assert.deepEqual(surviving, row);
  }
  assert.deepEqual(await readPrivacyTriggers(db), [...PRIVACY_TRIGGERS]);

  // Reopening is a 1-query no-op and changes no timestamps.
  const reopened = await openStore(db as unknown as D1Database, PART_TABLES, reopenedAt);
  assert.equal(reopened.queries!(), 1);
  assert.deepEqual(await readUpgrades(db), afterUpgrades);

  // Fresh schema parity: every table, index, trigger, and ledger (part, step) matches identically.
  const freshDb = await freshInstall.database();
  await openStore(freshDb as unknown as D1Database, PART_TABLES, upgradedAt);
  assert.deepEqual(await readSchema(db), await readSchema(freshDb));
  assert.deepEqual(
    afterUpgrades.map(({ part, step }) => ({ part, step })),
    (await readUpgrades(freshDb)).map(({ part, step }) => ({ part, step })),
  );

  // Both released privacy triggers retain their exact behavior on the upgraded database.
  const acct1 = { account: '1111111111111111', thread: 'thread-1', parent: 'parent-1', receipt: 'receipt-1' };
  const acct2 = { account: '2222222222222222', thread: 'thread-2', parent: 'parent-2', receipt: 'receipt-2' };
  await seedReplyRecoveryState(afterStore, acct1, 'Kept edits for account one.', upgradedAt.toISOString());
  await seedReplyRecoveryState(afterStore, acct2, 'Kept edits for account two.', upgradedAt.toISOString());
  assert.equal((await afterStore.rows<{ n: number }>('SELECT COUNT(*) AS n FROM effects_reply_recovery'))[0]?.n, 2);
  assert.equal((await afterStore.rows<{ n: number }>("SELECT COUNT(*) AS n FROM effects_prepared_replies WHERE account = '!reply-recovery'"))[0]?.n, 2);

  // Disconnect trigger deletes only account one's recovery row and its expiry marker.
  assert.equal(await afterStore.land([{
    sql: "UPDATE connections_accounts SET state = 'disconnected', sign_in = NULL, state_at = ? WHERE id = ?",
    values: [upgradedAt.toISOString(), acct1.account],
  }]), 'landed');
  assert.deepEqual(
    await afterStore.rows<{ receipt: string }>('SELECT receipt FROM effects_reply_recovery ORDER BY receipt'),
    [{ receipt: acct2.receipt }],
  );
  assert.deepEqual(
    await afterStore.rows<{ id: string }>("SELECT id FROM effects_prepared_replies WHERE account = '!reply-recovery' ORDER BY id"),
    [{ id: `!reply-recovery:${acct2.receipt}` }],
  );

  // Setup-code reset trigger deletes all remaining recovery rows and disarms their expiry markers.
  assert.equal(await afterStore.land([{
    sql: 'INSERT INTO access_setup_codes (fingerprint, used_at) VALUES (?, ?)',
    values: ['0'.repeat(64), upgradedAt.toISOString()],
  }]), 'landed');
  assert.deepEqual(await afterStore.rows('SELECT receipt FROM effects_reply_recovery'), []);
  assert.deepEqual(await afterStore.rows("SELECT id FROM effects_prepared_replies WHERE account = '!reply-recovery'"), []);
  assert.ok(beforeStore);
});

test('primary Worker default entry upgrades exact 122-step baseline and preserves Brief, reply-recovery privacy triggers, and scheduled runs', async (t) => {
  const released = releasedHostTables();
  const releasedAt = new Date('2026-12-20T12:00:00.000Z');
  const install = await startInstall();
  t.after(() => install.close());

  // Seed the primary Worker's D1 database with the exact 122-step released Host schema before its first request.
  let db = await install.database();
  const password = madeUp('primary-owner');
  const preStore = await openStore(db as unknown as D1Database, released, releasedAt);
  await seedOwnerOnReleasedStore(preStore, install.setupCode, password, releasedAt);
  const brief = madeUpBrief('you', releasedAt);
  assert.equal(await preStore.land(brief.writes), 'landed');
  const key1 = { account: 'aaaa1111bbbb2222', thread: 'primary-thread-1', parent: 'primary-parent-1', receipt: 'primary-receipt-1' };
  const key2 = { account: 'cccc3333dddd4444', thread: 'primary-thread-2', parent: 'primary-parent-2', receipt: 'primary-receipt-2' };
  await seedReplyRecoveryState(preStore, key1, 'Primary Worker kept edits one.', releasedAt.toISOString());
  await seedReplyRecoveryState(preStore, key2, 'Primary Worker kept edits two.', releasedAt.toISOString());

  const beforeUpgrades = await readUpgrades(db);
  assert.equal(beforeUpgrades.length, RELEASED_TOTAL_STEPS);
  assert.deepEqual(await readPrivacyTriggers(db), [...PRIVACY_TRIGGERS]);

  // First normal owner sign-in on the primary Worker triggers the additive upgrade.
  const owner = screen(install);
  assert.equal((await owner.call('sign_in', { password })).result, 'signed_in');
  assert.equal((await owner.call('whoami')).result, 'you');

  const afterUpgrades = await readUpgrades(db);
  assert.equal(afterUpgrades.length, CANDIDATE_TOTAL_STEPS);
  for (const row of beforeUpgrades) {
    assert.deepEqual(afterUpgrades.find((entry) => entry.part === row.part && entry.step === row.step), row);
  }
  assert.deepEqual(
    afterUpgrades.filter((row) => row.part === 'effects' && row.step >= 28).map((row) => row.step),
    [28, 29, 30, 31, 32, 33],
  );
  assert.deepEqual(await readPrivacyTriggers(db), [...PRIVACY_TRIGGERS]);

  // Existing Brief matters and kept reply recovery work normally on the upgraded primary Worker.
  const lumber = brief.matters.lumber!;
  const matterAnswer = await owner.call('matter_get', { matter: lumber });
  assert.equal(matterAnswer.result, 'matter');
  assert.equal((matterAnswer.matter as Matter).id, lumber);
  assert.equal((await owner.call('brief_list')).result, 'brief');
  assert.equal((await owner.call('github_issue_status')).result, 'issue_status');
  assert.deepEqual((await owner.call('github_issue_proposal_list')).proposals, []);
  assert.equal((await owner.call('brief_reply_recovery', key1)).words, 'Primary Worker kept edits one.');
  assert.equal((await owner.call('brief_reply_recovery', key2)).words, 'Primary Worker kept edits two.');

  // Account disconnect erases key1's recovery while keeping key2's recovery intact.
  assert.equal((await owner.call('account_disconnect', { account: key1.account })).result, 'disconnected');
  assert.equal((await owner.call('brief_reply_recovery', key1)).result, 'recovery_unavailable');
  assert.equal((await owner.call('brief_reply_recovery', key2)).words, 'Primary Worker kept edits two.');

  // Setup-code recovery reset erases key2's recovery.
  const nextCode = madeUp('primary-reset-code');
  await install.changeSetupCode(nextCode);
  db = await install.database();
  const resetOwner = screen(install);
  assert.equal((await resetOwner.call('password_set', { code: nextCode, password: madeUp('primary-owner-2') })).result, 'set');
  assert.equal((await resetOwner.call('brief_reply_recovery', key2)).result, 'recovery_unavailable');
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM effects_reply_recovery').all<{ n: number }>()).results[0]?.n, 0);

  // Scheduled handler runs cleanly on the upgraded primary Worker without modifying ledger counts.
  await install.scheduled(new Date('2026-12-22T12:05:00.000Z'));
  assert.deepEqual(await readUpgrades(db), afterUpgrades);
});

test('local Host default entry on disk upgrades exact 122-step baseline and survives stop/restart', async (t) => {
  const released = releasedHostTables();
  const releasedAt = new Date('2026-12-20T12:00:00.000Z');
  const folder = newFolder('local-host-upgrade');
  const setupCode = madeUp('local-upgrade-setup');
  const password = madeUp('local-upgrade-owner');
  const key = { account: 'eeee5555ffff6666', thread: 'local-thread-1', parent: 'local-parent-1', receipt: 'local-receipt-1' };

  const { getPlatformProxy } = await import('wrangler');
  const seedProxy = await getPlatformProxy<{ DB: Database }>({
    configPath: path.join(REPOSITORY, 'wrangler.jsonc'),
    envFiles: [path.join(newFolder('no-secrets'), '.env')],
    persist: { path: path.join(folder, 'v3') },
    remoteBindings: false,
  });
  let lumberId = '';
  let beforeUpgrades: UpgradeRow[] = [];
  try {
    const preStore = await openStore(seedProxy.env.DB as unknown as D1Database, released, releasedAt);
    await seedOwnerOnReleasedStore(preStore, setupCode, password, releasedAt);
    const brief = madeUpBrief('you', releasedAt);
    assert.equal(await preStore.land(brief.writes), 'landed');
    lumberId = brief.matters.lumber!;
    await seedReplyRecoveryState(preStore, key, 'Local Host kept edits before upgrade.', releasedAt.toISOString());
    beforeUpgrades = await readUpgrades(seedProxy.env.DB);
    assert.equal(beforeUpgrades.length, RELEASED_TOTAL_STEPS);
    assert.deepEqual(await readPrivacyTriggers(seedProxy.env.DB), [...PRIVACY_TRIGGERS]);
  } finally {
    await seedProxy.dispose();
  }

  let running: Awaited<ReturnType<typeof startInstallOnDisk>> | undefined;
  const stop = async () => {
    const current = running;
    running = undefined;
    if (current !== undefined) {
      const origin = current.origin;
      await current.close();
      await proveClosed(origin);
    }
  };
  t.after(stop);

  // Start the normal local Host (default wrangler.jsonc primary entry) on the seeded disk folder.
  running = await startInstallOnDisk(folder, setupCode);
  const firstOwner = screen(running);
  assert.equal((await firstOwner.call('sign_in', { password })).result, 'signed_in');
  assert.equal(((await firstOwner.call('matter_get', { matter: lumberId })).matter as Matter).id, lumberId);
  assert.equal((await firstOwner.call('brief_reply_recovery', key)).words, 'Local Host kept edits before upgrade.');
  assert.deepEqual((await firstOwner.call('github_issue_proposal_list')).proposals, []);
  await stop();

  // Inspect persisted SQLite file directly after upgrade.
  const sqlitePath = await sqliteFileIn(folder);
  const inspect = () => {
    const sqlite = new DatabaseSync(sqlitePath);
    try {
      return {
        upgrades: (sqlite.prepare('SELECT part, step, applied_at FROM store_upgrades ORDER BY part, step').all() as UpgradeRow[])
          .map(({ part, step, applied_at }) => ({ part, step, applied_at })),
        triggers: (sqlite.prepare(
          "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name IN ('effects_reply_recovery_disconnect', 'effects_reply_recovery_reset') ORDER BY name",
        ).all() as { name: string }[]).map((row) => row.name),
        proposalColumns: (sqlite.prepare("PRAGMA table_info('effects_github_issue_proposals')").all() as { name: string }[]).map((col) => col.name),
      };
    } finally {
      sqlite.close();
    }
  };
  const afterFirst = inspect();
  assert.equal(afterFirst.upgrades.length, CANDIDATE_TOTAL_STEPS);
  for (const row of beforeUpgrades) {
    assert.deepEqual(afterFirst.upgrades.find((entry) => entry.part === row.part && entry.step === row.step), row);
  }
  assert.deepEqual(afterFirst.triggers, [...PRIVACY_TRIGGERS]);
  assert.ok(afterFirst.proposalColumns.includes('refused_version'));

  // Restart local Host on the same disk folder and confirm reopen continuity and ledger stability.
  running = await startInstallOnDisk(folder, setupCode);
  const secondOwner = screen(running);
  assert.equal((await secondOwner.call('sign_in', { password })).result, 'signed_in');
  assert.equal(((await secondOwner.call('matter_get', { matter: lumberId })).matter as Matter).id, lumberId);
  assert.equal((await secondOwner.call('brief_reply_recovery', key)).words, 'Local Host kept edits before upgrade.');
  assert.equal((await secondOwner.call('account_disconnect', { account: key.account })).result, 'disconnected');
  assert.equal((await secondOwner.call('brief_reply_recovery', key)).result, 'recovery_unavailable');
  await stop();

  const afterSecond = inspect();
  assert.deepEqual(afterSecond.upgrades, afterFirst.upgrades);
});

test('upgraded local Host runs joined proposal, persisted refusal across restart, and lost-response issue recovery beside existing Brief and reply recovery', async (t) => {
  const released = releasedHostTables();
  const releasedAt = new Date('2026-12-20T12:00:00.000Z');
  const folder = newFolder('joined-upgrade-restart');
  const setupCode = madeUp('joined-upgrade-setup');
  const password = madeUp('joined-upgrade-owner');
  const signInKey = madeUpKey();
  const replyKey = { account: 'abcd0000ef123456', thread: 'joined-thread', parent: 'joined-parent', receipt: 'joined-receipt' };

  const provider = await startInstall({ testEntry: GITHUB_ENTRY, vars: fictionalGitHubBindings });
  let host: Awaited<ReturnType<typeof startInstallOnDisk>> | undefined;
  const stopHost = async () => {
    const current = host;
    host = undefined;
    if (current !== undefined) {
      const origin = current.origin;
      await current.close();
      await proveClosed(origin);
    }
  };
  const startHost = async () => {
    host = await startInstallOnDisk(folder, setupCode, RESTART_ENTRY, signInKey);
    assert.equal((await host.fetch('/__test/northbank-github-provider', { method: 'POST', body: provider.origin })).status, 204);
    return host;
  };
  t.after(async () => {
    await stopHost();
    await provider.close();
  });

  const mode = async (value: string) => {
    assert.equal((await provider.fetch(PROVIDER_PATH, { method: 'POST', body: value })).status, 204);
  };
  const observed = async () => (await provider.fetch(PROVIDER_PATH)).json() as Promise<{ created: number; requests: { operation: string }[] }>;

  // Seed persisted on-disk store with exact 122-step released Host baseline, Brief matters, existing issue receipt, and kept reply recovery.
  const { getPlatformProxy } = await import('wrangler');
  const seedProxy = await getPlatformProxy<{ DB: Database }>({
    configPath: path.join(REPOSITORY, 'wrangler.jsonc'),
    envFiles: [path.join(newFolder('no-secrets'), '.env')],
    persist: { path: path.join(folder, 'v3') },
    remoteBindings: false,
  });
  let matters: ReturnType<typeof madeUpBrief>['matters'];
  let beforeUpgrades: UpgradeRow[] = [];
  try {
    const preStore = await openStore(seedProxy.env.DB as unknown as D1Database, released, releasedAt);
    await seedOwnerOnReleasedStore(preStore, setupCode, password, releasedAt);
    const brief = madeUpBrief('you', releasedAt);
    assert.equal(await preStore.land(brief.writes), 'landed');
    matters = brief.matters;
    assert.equal(await preStore.land([{
      sql: `INSERT INTO effects_github_issues (matter, repository, repository_id, repository_node, attempt, claimed_at, number, created_at, issue_node, linked_existing)
        VALUES (?, ?, ?, 'R_synthetic', 'prior-receipt', ?, 7, ?, 'I_synthetic_7', 1)`,
      values: [matters.deposit!, REPO, REPO_ID, releasedAt.toISOString(), releasedAt.toISOString()],
    }]), 'landed');
    await seedReplyRecoveryState(preStore, replyKey, 'Joined upgrade kept reply edits.', releasedAt.toISOString());
    beforeUpgrades = await readUpgrades(seedProxy.env.DB);
    assert.equal(beforeUpgrades.length, RELEASED_TOTAL_STEPS);
    assert.deepEqual(await readPrivacyTriggers(seedProxy.env.DB), [...PRIVACY_TRIGGERS]);
  } finally {
    await seedProxy.dispose();
  }

  // First boot upgrades the released schema.
  const first = await startHost();
  const owner = screen(first);
  assert.equal((await owner.call('sign_in', { password })).result, 'signed_in');

  // Existing Brief, linked issue receipt, and reply-recovery privacy all survive.
  assert.equal((await owner.call('brief_reply_recovery', replyKey)).words, 'Joined upgrade kept reply edits.');
  assert.equal((await owner.call('account_disconnect', { account: replyKey.account })).result, 'disconnected');
  assert.equal((await owner.call('brief_reply_recovery', replyKey)).result, 'recovery_unavailable');

  // Create Act agent, verify existing linked issue blocks proposals, and create a new proposal on lumber.
  const created = await owner.call('agent_create', { name: 'Upgrade act agent', level: 'prepare' });
  assert.equal(created.result, 'created');
  const agentId = (created.agent as Agent).id;
  const granted = await owner.call('agent_set', { agent: agentId, level: 'act' });
  assert.equal(granted.result, 'act_granted');
  const actAgent = screen(first, String(granted.token));

  assert.equal((await actAgent.call('github_issue_propose', {
    matter: matters.deposit!, title: 'Already linked', body: '', request_id: madeUp('blocked-deposit'),
  })).result, 'issue_already_attached');

  const proposed = await actAgent.call('github_issue_propose', {
    matter: matters.lumber!, title: 'Upgraded proposal task', body: 'Check slab delivery slot.', request_id: madeUp('propose-lumber'),
  });
  assert.equal(proposed.result, 'proposed');
  const proposalId = String(proposed.proposal);

  // Definitive provider refusal persists refused_version = 1 on the upgraded Host.
  await mode('refused');
  const refused = await owner.call('github_issue_proposal_approve', {
    proposal: proposalId, version: 1, repository: REPO, repository_id: REPO_ID, confirm: true, request_id: madeUp('approve-refused'),
  });
  assert.equal(refused.result, 'issue_refused');
  assert.equal(refused.refused_version, 1);
  await stopHost();

  // Restart Host and verify persisted refusal blocks repeat approval with zero provider writes,
  // then edit to v2 and hit a lost provider response, then recover via lookup + attach after another restart.
  await mode('normal');
  const observedAfterRefusal = await observed();
  const second = await startHost();
  const owner2 = screen(second);
  assert.equal((await owner2.call('sign_in', { password })).result, 'signed_in');

  const stillRefused = await owner2.call('github_issue_proposal_get', { proposal: proposalId });
  assert.equal(stillRefused.result, 'proposal');
  assert.equal(stillRefused.refused_version, 1);
  const blockedRepeat = await owner2.call('github_issue_proposal_approve', {
    proposal: proposalId, version: 1, repository: REPO, repository_id: REPO_ID, confirm: true, request_id: madeUp('approve-repeat-v1'),
  });
  assert.equal(blockedRepeat.result, 'issue_refused');
  assert.equal(blockedRepeat.refused_version, 1);
  assert.deepEqual(await observed(), observedAfterRefusal);

  const edited = await owner2.call('github_issue_proposal_edit', {
    proposal: proposalId, version: 1, title: 'Upgraded proposal task v2', body: 'Revised after refusal.', request_id: madeUp('edit-v2'),
  });
  assert.equal(edited.result, 'edited');
  assert.equal(edited.version, 2);

  await mode('lost');
  const unknown = await owner2.call('github_issue_proposal_approve', {
    proposal: proposalId, version: 2, repository: REPO, repository_id: REPO_ID, confirm: true, request_id: madeUp('approve-v2-drop'),
  });
  assert.equal(unknown.result, 'issue_unknown');
  await stopHost();

  // Third boot: recover the lost creation through lookup + attach and confirm the proposal closes to created.
  await mode('normal');
  const third = await startHost();
  const owner3 = screen(third);
  assert.equal((await owner3.call('sign_in', { password })).result, 'signed_in');

  const claimedView = await owner3.call('github_issue_proposal_get', { proposal: proposalId });
  assert.equal(claimedView.result, 'proposal');
  assert.equal(claimedView.state, 'claimed');

  const lookup = await owner3.call('github_issue_lookup', { matter: matters.lumber!, number: 1 });
  assert.equal(lookup.result, 'issue_found');
  const attached = await owner3.call('github_issue_attach', {
    matter: matters.lumber!, number: lookup.number, issue_id: lookup.issue_id, confirm: true, request_id: madeUp('attach-recovered'),
  });
  const expectedUrl = `https://github.com/${REPO}/issues/${lookup.number}`;
  assert.equal(attached.result, 'issue_attached');
  assert.equal(attached.number, lookup.number);

  const closedView = await owner3.call('github_issue_proposal_get', { proposal: proposalId });
  assert.equal(closedView.result, 'proposal');
  assert.equal(closedView.state, 'created');
  assert.equal((await owner3.call('github_issue_link_status', { matter: matters.lumber! })).url, expectedUrl);
  await stopHost();

  // Reopen the file to check the original ledger timestamps.
  const sqlite = new DatabaseSync(await sqliteFileIn(folder));
  try {
    const finalUpgrades = (sqlite.prepare('SELECT part, step, applied_at FROM store_upgrades ORDER BY part, step').all() as UpgradeRow[])
      .map(({ part, step, applied_at }) => ({ part, step, applied_at }));
    assert.equal(finalUpgrades.length, CANDIDATE_TOTAL_STEPS);
    for (const row of beforeUpgrades) {
      assert.deepEqual(finalUpgrades.find((entry) => entry.part === row.part && entry.step === row.step), row);
    }
  } finally {
    sqlite.close();
  }
});
