import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { acknowledgeSmsJob, isSmsReservedJob, matchesSmsSendingIdentity, observeSmsReceipt } from '../../../../contracts/sms-send.ts';
import type { SmsPickup, SmsReservedJob } from '../../../../contracts/sms-send.ts';
import { storeTables } from '../../../store/src/activity.ts';
import { openStore, stillTrue } from '../../../store/src/store.ts';
import { openDoor, operationsTables } from '../../../operations/src/door.ts';
import { effectsTables } from '../../src/fence.ts';
import { restoreSmsCutoffs, smsElapsedStep, smsOperations, smsOutbox, smsRecoveryStep, smsStep } from '../../src/sms.ts';
import type { SmsCutoffCheckpoint, SmsEligibility, SmsSenderCheck, SmsSimulation, SmsTimeContinuity } from '../../src/sms.ts';

export const smsOwner = { kind: 'you', session: 'madesession' } as const;
export const smsExample = {
  intent: 'sample1', line: 'line1', phone: 'phone1', sender_binding: 'binding1', to: '+12025550101',
  revision: 'revision1', origin: 'conversation', thread: 'thread1',
  text: '  A fabricated sample.\nSecond part. ', confirm: true, request_id: 'sample-request-1',
};
export const smsBriefOrigin = { origin: 'brief_text', matter: 'originalmatter', message: 'originaltext', thread: 'thread1' } as const;
export const smsStartTime = '2026-01-02T03:04:00.000Z';

type Source = { revision: string; mode: 'eligible' | 'revoked' | 'unavailable' | 'refused'; phone: string;
  matter: string | null; brief_message: string; brief_line: string; brief_thread: string | null;
  call_matter: string; sender_binding: string; recipient: string };

export type SmsFixtureContinuityMode = 'verified' | 'missing' | 'null' | 'invalid' | 'empty_guards' | 'throws';
export type SmsFixtureStartOptions = {
  at?: string;
  downtimeMs?: number;
  crash?: boolean;
  continuity?: SmsFixtureContinuityMode;
};

// Two independent persisted databases model the install and the phone. The
// fake radio is a test-only callback after both prospective records have landed.
export async function smsFixture(t: TestContext, upgrade: boolean | 'outbox' | 'continuity' = false) {
  const folder = await mkdtemp(join(tmpdir(), 'comms-sms-'));
  let mf: Miniflare | undefined;
  let activeInstall: D1Database | undefined;
  let activeOutbox: ReturnType<typeof smsOutbox> | undefined;
  let activeLifecycle: { accepting: boolean; running: number } | undefined;
  const matchKey = await crypto.subtle.importKey('raw', crypto.getRandomValues(new Uint8Array(32)),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  let epoch = smsStartTime;
  let hostEpoch = 'contepoch1';
  let hostElapsedMs = 0;
  let pendingDowntimeMs: number | null = null;
  let hostHighWater = smsStartTime;
  let changeOnRead: (() => Promise<void>) | undefined;
  let checkCount = 0;
  const radio: Pick<SmsReservedJob, 'intent' | 'attempt' | 'line' | 'phone' | 'sender_binding' | 'to' | 'parts'>[] = [];
  t.after(async () => {
    try { await mf?.dispose(); } finally { await rm(folder, { recursive: true, force: true, maxRetries: 5 }); }
  });

  async function stop(options: { crash?: boolean } = {}) {
    const lifecycle = activeLifecycle;
    if (lifecycle) lifecycle.accepting = false;
    // The install already carries a dirty marker from boot. Leave it dirty
    // if a call is outstanding. A suspended reply need not block shutdown.
    if (mf && activeInstall && lifecycle?.running === 0 && !options.crash) {
      assert.ok(activeOutbox);
      const high = epoch >= hostHighWater ? epoch : hostHighWater;
      await activeInstall.prepare('UPDATE fixture_continuity SET clean = 1, high_water = ?, cutoff_checkpoint = ?')
        .bind(high, JSON.stringify(activeOutbox.cutoffCheckpoint())).run();
    }
    activeInstall = undefined;
    activeOutbox = undefined;
    activeLifecycle = undefined;
    await mf?.dispose();
    mf = undefined;
  }

  function advanceElapsed(ms: number) {
    assert.equal(activeInstall, undefined, 'Use the live clock to advance elapsed time while the install is running.');
    assert.ok(Number.isSafeInteger(ms) && ms >= 0, 'ms must be a non-negative integer.');
    pendingDowntimeMs = (pendingDowntimeMs ?? 0) + ms;
  }

  async function start(options: SmsFixtureStartOptions = {}) {
    if (options.downtimeMs !== undefined) {
      assert.ok(Number.isSafeInteger(options.downtimeMs) && options.downtimeMs >= 0, 'downtimeMs must be a non-negative integer.');
    }
    // The direct restart fixture command advances elapsed time by zero unless
    // the test supplies its own time inputs. Display equality proves nothing.
    const immediate = activeInstall !== undefined && options.at === undefined;
    if (mf && activeInstall) {
      await stop({ crash: options.crash });
    } else if (options.crash && mf) {
      await stop({ crash: true });
    }
    mf = new Miniflare(convertV4MiniflareOptions({
      modules: true, script: 'export default {}', compatibilityDate: '2025-02-01',
      d1Databases: { INSTALL: 'sms-install', PHONE: 'sms-phone' }, resourcePersistencePath: folder,
      logRequests: false,
    }));
    const install = await mf.getD1Database('INSTALL') as unknown as D1Database;
    activeInstall = install;
    const lifecycle = { accepting: true, running: 0 };
    activeLifecycle = lifecycle;
    let liveSubmissions = 0;
    let offering = 0;
    let recovering = false;
    function requireRunning() {
      if (!lifecycle.accepting) throw new Error('The simulated SMS install has stopped.');
    }
    function trackInstall<Args extends unknown[], Value>(action: (...args: Args) => Promise<Value>) {
      return async function (this: unknown, ...args: Args): Promise<Value> {
        requireRunning();
        lifecycle.running++;
        try {
          return await action.apply(this, args);
        } finally {
          lifecycle.running--;
        }
      };
    }
    const phone = await mf.getD1Database('PHONE') as unknown as D1Database;
    if (options.at !== undefined) epoch = options.at;
    if (upgrade) {
      const old = await openStore(install, [{ ...effectsTables,
        steps: effectsTables.steps.slice(0,
          effectsTables.steps.indexOf(upgrade === 'continuity' ? smsElapsedStep : upgrade === 'outbox' ? smsRecoveryStep : smsStep)) }]);
      const hasOutbox = upgrade === 'outbox' || upgrade === 'continuity';
      assert.equal((await old.rows("SELECT name FROM sqlite_master WHERE name = 'effects_sms_outbox'")).length, Number(hasOutbox));
      if (hasOutbox) await old.land([
        {
          sql: `INSERT INTO effects_sms_outbox (intent, acceptance, selection, salt, fingerprint, target_hash, version, status)
            VALUES (?, '{}', '{}', 'old-salt', 'old-fp', 'old-target', 1, '{}')`,
          values: ['old-sample'],
        },
        {
          sql: 'INSERT INTO effects_sms_attempts (intent, attempt, request_id, predecessor, digest) VALUES (?, ?, ?, ?, ?)',
          values: ['old-sample', 'old-sample', 'old-request', '', 'old-digest'],
        },
      ]);
      if (upgrade === 'continuity') await old.land([
        { sql: 'INSERT INTO effects_sms_seq DEFAULT VALUES', values: [] },
        { sql: "UPDATE effects_sms_outbox SET continuity_epoch = 'contepoch1', approval_seq = 1 WHERE intent = 'old-sample'", values: [] },
      ]);
      upgrade = false;
      await old.land([{
        sql: "INSERT INTO effects_send_claims (account, draft, state, kind, holder, held_at) VALUES (?, 'draft1', 'held', 'save', ?, ?)",
        values: ['a'.repeat(16), 'b'.repeat(32), epoch],
      }]);
    }
    const store = await openStore(install, [effectsTables, storeTables, operationsTables], new Date(epoch));
    await install.batch([
      install.prepare(`CREATE TABLE IF NOT EXISTS fixture_source (revision TEXT NOT NULL, mode TEXT NOT NULL,
        phone TEXT NOT NULL, matter TEXT, brief_message TEXT NOT NULL, brief_line TEXT NOT NULL, brief_thread TEXT,
        call_matter TEXT NOT NULL, sender_binding TEXT NOT NULL, recipient TEXT NOT NULL) STRICT`),
      install.prepare(`INSERT INTO fixture_source SELECT 'revision1', 'eligible', 'phone1', ?, ?, ?, ?, 'matter2', ?, ?
        WHERE NOT EXISTS (SELECT 1 FROM fixture_source)`).bind(smsBriefOrigin.matter, smsBriefOrigin.message, smsExample.line,
        smsBriefOrigin.thread, smsExample.sender_binding, smsExample.to),
      install.prepare('CREATE TABLE IF NOT EXISTS fixture_clock (at TEXT NOT NULL) STRICT'),
      install.prepare('INSERT INTO fixture_clock SELECT ? WHERE NOT EXISTS (SELECT 1 FROM fixture_clock)').bind(epoch),
      install.prepare('UPDATE fixture_clock SET at = ?').bind(epoch),
      install.prepare(`CREATE TABLE IF NOT EXISTS fixture_continuity (
        epoch TEXT NOT NULL, seq INTEGER NOT NULL, elapsed_ms INTEGER NOT NULL, high_water TEXT NOT NULL, clean INTEGER NOT NULL,
        cutoff_checkpoint TEXT
      ) STRICT`),
    ]);
    const continuityRow = await install.prepare('SELECT epoch, seq, elapsed_ms, high_water, clean, cutoff_checkpoint FROM fixture_continuity')
      .first<{ epoch: string; seq: number; elapsed_ms: number; high_water: string; clean: number; cutoff_checkpoint: string | null }>();
    const downtime = options.downtimeMs ?? pendingDowntimeMs ?? (immediate ? 0 : null);
    pendingDowntimeMs = null;
    if (!continuityRow) {
      hostEpoch = 'contepoch1';
      hostElapsedMs = 0;
      hostHighWater = epoch;
      await install.prepare('INSERT INTO fixture_continuity (epoch, seq, elapsed_ms, high_water, clean) VALUES (?, 1, 0, ?, 0)')
        .bind(hostEpoch, hostHighWater).run();
    } else if (continuityRow.clean === 1 && downtime !== null && continuityRow.cutoff_checkpoint !== null) {
      hostEpoch = continuityRow.epoch;
      hostElapsedMs = continuityRow.elapsed_ms + downtime;
      hostHighWater = epoch >= continuityRow.high_water ? epoch : continuityRow.high_water;
      restoreSmsCutoffs(store, JSON.parse(continuityRow.cutoff_checkpoint) as SmsCutoffCheckpoint);
      await install.prepare('UPDATE fixture_continuity SET clean = 0, elapsed_ms = ?, high_water = ?, cutoff_checkpoint = NULL')
        .bind(hostElapsedMs, hostHighWater).run();
    } else {
      const nextSeq = continuityRow.seq + 1;
      hostEpoch = 'contepoch' + nextSeq;
      hostElapsedMs = 0;
      hostHighWater = epoch;
      await install.prepare('UPDATE fixture_continuity SET epoch = ?, seq = ?, elapsed_ms = 0, high_water = ?, clean = 0, cutoff_checkpoint = NULL')
        .bind(hostEpoch, nextSeq, hostHighWater).run();
    }
    let continuityMode: SmsFixtureContinuityMode = options.continuity ?? 'verified';
    await phone.prepare(`CREATE TABLE IF NOT EXISTS phone_pending (
      intent TEXT NOT NULL, attempt TEXT NOT NULL, job TEXT, pickup TEXT, prospective INTEGER, verified INTEGER NOT NULL DEFAULT 0,
      receipt TEXT, reconciled INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (intent, attempt)
    ) STRICT`).run();
    const phoneStore = await openStore(phone, []);
    const columns = await phoneStore.rows<{ name: string }>('PRAGMA table_info(phone_pending)');
    if (!columns.some((column) => column.name === 'receipt')) {
      await phone.prepare('ALTER TABLE phone_pending ADD COLUMN receipt TEXT').run();
    }
    if (!columns.some((column) => column.name === 'reconciled')) {
      await phone.prepare('ALTER TABLE phone_pending ADD COLUMN reconciled INTEGER NOT NULL DEFAULT 0').run();
    }
    await phone.prepare(`CREATE TABLE IF NOT EXISTS phone_unacked (
      intent TEXT NOT NULL, attempt TEXT NOT NULL, receipt TEXT NOT NULL,
      PRIMARY KEY (intent, attempt, receipt)
    ) STRICT`).run();
    const continuity = (): SmsTimeContinuity | null => {
      requireRunning();
      if (continuityMode === 'null') return null;
      if (continuityMode === 'throws') throw new Error('host continuity unavailable');
      return {
        epoch: continuityMode === 'invalid' ? 'BAD EPOCH!' : hostEpoch,
        elapsedMs: hostElapsedMs,
        elapsedQuery: { sql: 'SELECT elapsed_ms FROM fixture_continuity WHERE epoch = ?', values: [hostEpoch] },
        guards: continuityMode === 'empty_guards' ? [] : [stillTrue('SELECT 1 FROM fixture_continuity WHERE epoch = ?', [hostEpoch])],
      };
    };
    const clock: NonNullable<SmsSimulation['clock']> = {
      now: () => { requireRunning(); return new Date(epoch); },
      wallQuery: { sql: 'SELECT at FROM fixture_clock', values: [] },
      beforeQuery: (cutoff) => ({ sql: 'SELECT 1 FROM fixture_clock WHERE at < ?', values: [cutoff] }),
      ...(continuityMode === 'missing' ? {} : { continuity }),
    };
    async function readSource() {
      const [source] = await store.rows<Source>('SELECT * FROM fixture_source');
      if (changeOnRead) {
        const change = changeOnRead;
        changeOnRead = undefined;
        await change();
      }
      return source;
    }
    const checkedSender = (source: Source) => ({ line: smsExample.line, phone: source.phone, sender_binding: source.sender_binding });
    const senderGuard = (source: Source) => stillTrue('SELECT 1 FROM fixture_source WHERE mode = ? AND phone = ? AND sender_binding = ?',
      [source.mode, source.phone, source.sender_binding]);
    const check: SmsEligibility = async (selection) => {
      checkCount++;
      const source = await readSource();
      const sender = checkedSender(source);
      const guards = [senderGuard(source), stillTrue('SELECT 1 FROM fixture_source WHERE revision = ? AND recipient = ?',
        [source.revision, source.recipient])];
      if (source.mode === 'revoked') return { result: 'revoked',
        revocation: { ...sender, state: 'revoked', source_revision: source.revision }, guards };
      if (source.mode !== 'eligible') return { result: source.mode };
      if (selection.origin.kind === 'conversation' && ('thread' in selection.origin ?
        selection.origin.thread !== smsExample.thread : selection.origin.message !== 'text1')) return { result: 'refused' };
      if (selection.origin.kind === 'brief_text') {
        const { matter, message, thread } = selection.origin;
        if (matter !== source.matter || message !== source.brief_message || selection.line !== source.brief_line ||
            (thread ?? null) !== source.brief_thread) return { result: 'refused' };
        guards.push(stillTrue(`SELECT 1 FROM fixture_source WHERE matter = ? AND brief_message = ?
          AND brief_line = ? AND brief_thread IS ?`, [matter, message, selection.line, thread ?? null]));
      }
      if (selection.origin.kind === 'call') {
        if (selection.origin.call !== 'call1' || selection.origin.matter !== source.call_matter) return { result: 'refused' };
        guards.push(stillTrue('SELECT 1 FROM fixture_source WHERE call_matter = ?', [source.call_matter]));
      }
      return { result: 'eligible', sender, to: source.recipient, revision: source.revision, guards };
    };
    const checkSender: SmsSenderCheck = async () => {
      const source = await readSource();
      const sender = checkedSender(source);
      if (source.mode === 'eligible') return { result: 'eligible', sender, guards: [senderGuard(source)] };
      if (source.mode === 'revoked') return { result: 'revoked', revocation: { ...sender, state: 'revoked', source_revision: source.revision },
        guards: [senderGuard(source), stillTrue('SELECT 1 FROM fixture_source WHERE revision = ?', [source.revision])] };
      return { result: source.mode };
    };
    const simulation = { localSimulation: true, check, checkSender, clock, matchKey, trackInstall } as const;
    const outbox = smsOutbox(store, simulation);
    activeOutbox = outbox;
    const operations = openDoor({ store, operations: smsOperations, work: outbox.work, now: clock.now });
    const door = { ...operations, run: trackInstall(operations.run) };
    type PhoneRow = { intent: string; attempt: string; job: string | null; pickup: string | null; prospective: number | null;
      verified: number; receipt: string | null; reconciled: number };
    type RecoveryFailure = { intent: string; attempt: string; stage: 'reconcile' | 'adopt' | 'offer'; error: unknown };
    const phoneRow = (id: string, key: string) => phone.prepare('SELECT * FROM phone_pending WHERE intent = ? AND attempt = ?')
      .bind(id, key).first<PhoneRow>();
    const retireCopy = (row: PhoneRow) => phone.prepare(`UPDATE phone_pending SET job = NULL, reconciled = 1
      WHERE intent = ? AND attempt = ? AND job = ? AND pickup IS ? AND prospective IS ? AND verified = ?`)
      .bind(row.intent, row.attempt, row.job, row.pickup, row.prospective, row.verified).run();
    const markReconciled = (intent: string, attempt: string, pickup: string) => phone.prepare(`UPDATE phone_pending SET reconciled = 1
      WHERE intent = ? AND attempt = ? AND pickup = ? AND job IS NULL`).bind(intent, attempt, pickup).run();
    async function checkSavedCopy(row: PhoneRow, phoneId: string) {
      if (!row.job) return null;
      const retained: unknown = JSON.parse(row.job);
      if (!await outbox.verifyReservation(retained, phoneId)) return null;
      const fate = await outbox.phoneDisposition(row.intent, row.attempt, phoneId);
      if (fate.result === 'ok' && fate.value === 'keep') {
        const verified = await phone.prepare('UPDATE phone_pending SET verified = 1 WHERE intent = ? AND attempt = ? AND job = ?')
          .bind(row.intent, row.attempt, row.job).run();
        return verified.meta.changes === 1 ? acknowledgeSmsJob(retained) : null;
      }
      if (row.verified === 0) {
        await phone.prepare(`DELETE FROM phone_pending WHERE intent = ? AND attempt = ? AND job = ?
          AND verified = 0 AND pickup IS NULL AND prospective IS NULL`).bind(row.intent, row.attempt, row.job).run();
      } else if (fate.result === 'ok' && fate.value === 'retire') {
        await retireCopy(row);
      }
      return null;
    }
    const installClient = {
      store, phoneStore, outbox, door, simulation,
      openStoreHandle: () => openStore(install, [effectsTables, storeTables, operationsTables], new Date(epoch)),
      checkCount: () => checkCount,
      raceSource: (change: () => Promise<void>) => { changeOnRead = change; },
      async source(mode: Source['mode'], revision = 'revision1', phone = 'phone1', binding = smsExample.sender_binding) {
        await install.prepare('UPDATE fixture_source SET mode = ?, revision = ?, phone = ?, sender_binding = ?')
          .bind(mode, revision, phone, binding).run();
      },
      async relink(matter: string | null) {
        await install.prepare('UPDATE fixture_source SET matter = ?').bind(matter).run();
      },
      async relinkCall(matter: string) {
        await install.prepare('UPDATE fixture_source SET call_matter = ?').bind(matter).run();
      },
      async recipient(to: string, revision: string) {
        await install.prepare('UPDATE fixture_source SET recipient = ?, revision = ?').bind(to, revision).run();
      },
      async time(at: string, elapsed = Math.max(0, Date.parse(at) - Date.parse(epoch))) {
        assert.ok(Number.isSafeInteger(elapsed) && elapsed >= 0, 'Elapsed time must be a non-negative integer.');
        epoch = at;
        hostElapsedMs += elapsed;
        if (at > hostHighWater) hostHighWater = at;
        await install.batch([
          install.prepare('UPDATE fixture_clock SET at = ?').bind(at),
          install.prepare('UPDATE fixture_continuity SET elapsed_ms = ?, high_water = ?').bind(hostElapsedMs, hostHighWater),
        ]);
      },
      async advanceElapsed(ms: number) {
        assert.ok(Number.isSafeInteger(ms) && ms >= 0, 'ms must be a non-negative integer.');
        hostElapsedMs += ms;
        await install.prepare('UPDATE fixture_continuity SET elapsed_ms = ?').bind(hostElapsedMs).run();
        return hostElapsedMs;
      },
      continuityEpoch: () => hostEpoch,
      elapsedMs: () => hostElapsedMs,
      setContinuity(mode: Exclude<SmsFixtureContinuityMode, 'missing'>) {
        continuityMode = mode;
      },
      async breakContinuity() {
        const row = await install.prepare('SELECT seq FROM fixture_continuity').first<{ seq: number }>();
        const nextSeq = (row?.seq ?? 1) + 1;
        hostEpoch = 'contepoch' + nextSeq;
        hostElapsedMs = 0;
        hostHighWater = epoch;
        await install.prepare('UPDATE fixture_continuity SET epoch = ?, seq = ?, elapsed_ms = 0, high_water = ?, clean = 0')
          .bind(hostEpoch, nextSeq, hostHighWater).run();
        return hostEpoch;
      },
      async saveOnPhone(job: unknown, phoneId = 'phone1', beforeSave?: () => Promise<void>) {
        if (!isSmsReservedJob(job)) return null;
        let saved = await phoneRow(job.intent, job.attempt);
        if (saved && saved.job !== null) {
          if (!await outbox.verifyReservation(job, phoneId)) return null;
        } else {
          if (saved && (saved.pickup !== null || saved.prospective !== null)) return null;
          if (!await outbox.verifyActiveReservation(job, phoneId)) return null;
          await beforeSave?.();
          await phone.prepare(`INSERT INTO phone_pending (intent, attempt, job, reconciled) VALUES (?, ?, ?, 0)
            ON CONFLICT (intent, attempt) DO UPDATE SET job = excluded.job, verified = 0, reconciled = 0
            WHERE phone_pending.job IS NULL AND phone_pending.pickup IS NULL AND phone_pending.prospective IS NULL`)
            .bind(job.intent, job.attempt, JSON.stringify(job)).run();
          saved = await phoneRow(job.intent, job.attempt);
        }
        return saved ? checkSavedCopy(saved, phoneId) : null;
      },
      async savePickup(pickup: SmsPickup) {
        const result = await phone.prepare(`UPDATE phone_pending SET pickup = ?, reconciled = 0
          WHERE intent = ? AND attempt = ? AND job IS NOT NULL AND verified = 1 AND (pickup IS NULL OR pickup = ?)`)
          .bind(JSON.stringify(pickup), pickup.intent, pickup.attempt, JSON.stringify(pickup)).run();
        return result.meta.changes === 1;
      },
      async offerOne(intent: string, attempt: string, stored: string, phoneId: string, loss?: 'reply') {
        const evidence: unknown = JSON.parse(stored);
        const observed = await outbox.settle(intent, attempt, phoneId, { kind: 'receipt', evidence });
        const retained = observed.result === 'changed_since' && 'retained' in observed && observed.retained === true;
        const acknowledged = observed.result === 'ok' || observed.result === 'refused' || retained;
        if (loss !== 'reply' && acknowledged) {
          await phone.prepare('DELETE FROM phone_unacked WHERE intent = ? AND attempt = ? AND receipt = ?')
            .bind(intent, attempt, stored).run();
          if (retained || (observed.result === 'ok' &&
              ((observed.value.state !== 'sending' && observed.value.state !== 'unknown') ||
                observed.value.pickup?.attempt !== attempt))) {
            await phone.prepare(`UPDATE phone_pending SET reconciled = 1
              WHERE intent = ? AND attempt = ? AND pickup IS NOT NULL AND job IS NULL`).bind(intent, attempt).run();
          }
        }
        return observed;
      },
      async offerStored(row: PhoneRow, phoneId: string, failures?: RecoveryFailure[]) {
        let pending: { receipt: string }[];
        if (!failures) {
          pending = await phoneStore.rows<{ receipt: string }>(
            'SELECT receipt FROM phone_unacked WHERE intent = ? AND attempt = ? ORDER BY receipt', row.intent, row.attempt);
        } else {
          try {
            pending = await phoneStore.rows<{ receipt: string }>(
              'SELECT receipt FROM phone_unacked WHERE intent = ? AND attempt = ? ORDER BY receipt', row.intent, row.attempt);
          } catch (error) {
            failures.push({ intent: row.intent, attempt: row.attempt, stage: 'offer', error });
            return null;
          }
        }
        let observed = null;
        for (const item of pending) {
          if (!failures) {
            observed = await this.offerOne(row.intent, row.attempt, item.receipt, phoneId);
            continue;
          }
          try {
            observed = await this.offerOne(row.intent, row.attempt, item.receipt, phoneId);
          } catch (error) {
            failures.push({ intent: row.intent, attempt: row.attempt, stage: 'offer', error });
          }
        }
        return observed;
      },
      async recoverDetailed(phoneId = 'phone1'): Promise<{ recovered: SmsPickup[]; failures: RecoveryFailure[] }> {
        // Startup recovery can infer a lost claimant only while submission is idle.
        if (liveSubmissions > 0 || offering > 0 || recovering) return { recovered: [], failures: [] };
        recovering = true;
        try {
          const recovered: SmsPickup[] = [];
          const failures: RecoveryFailure[] = [];
          const rows = await phoneStore.rows<PhoneRow>(`SELECT * FROM phone_pending WHERE job IS NOT NULL
            OR (pickup IS NOT NULL AND reconciled = 0)
            OR EXISTS (SELECT 1 FROM phone_unacked u WHERE u.intent = phone_pending.intent AND u.attempt = phone_pending.attempt)
            ORDER BY intent, attempt`);
          for (const row of rows) {
            if (row.pickup !== null) {
              const pickup: SmsPickup = JSON.parse(row.pickup);
              if (pickup.intent !== row.intent || pickup.attempt !== row.attempt || pickup.phone !== phoneId) continue;
            }
            if (row.job !== null || (row.pickup !== null && row.reconciled === 0)) {
              let stage: 'reconcile' | 'adopt' = 'reconcile';
              try {
                let tryAdopt = row.job !== null;
                if (row.pickup !== null && row.reconciled === 0) {
                  // Only a claimed journal can be reconciled as indeterminate. A restart never regains its handoff.
                  const observed = await outbox.settle(row.intent, row.attempt, phoneId, { kind: 'indeterminate' });
                  if (observed.result === 'ok') {
                    if (row.job !== null && (observed.value.state === 'conflict' || JSON.stringify(observed.value.pickup) === row.pickup)) {
                      await retireCopy(row);
                    } else if (row.job === null) {
                      await markReconciled(row.intent, row.attempt, row.pickup);
                    }
                    tryAdopt = false;
                  } else if (observed.result === 'refused') {
                    if (row.job === null) await markReconciled(row.intent, row.attempt, row.pickup);
                  } else {
                    tryAdopt = false;
                  }
                }
                if (tryAdopt) {
                  stage = 'adopt';
                  const ack = await checkSavedCopy(row, phoneId);
                  if (ack) {
                    const adoption = await outbox.adopt(ack, phoneId);
                    if (adoption.result === 'ok' && await this.savePickup(adoption.value)) recovered.push(adoption.value);
                  }
                }
              } catch (error) {
                failures.push({ intent: row.intent, attempt: row.attempt, stage, error });
              }
            }
            await this.offerStored(row, phoneId, failures);
          }
          return { recovered, failures };
        } finally {
          recovering = false;
        }
      },
      async recover(phoneId = 'phone1') {
        const { recovered, failures } = await this.recoverDetailed(phoneId);
        if (failures.length > 0) {
          throw Object.assign(new Error(`Phone recovery failed for ${failures.length} item(s).`), { recovered, failures });
        }
        return recovered;
      },
      async callback(pickup: SmsPickup, evidence: unknown, phoneId = pickup.phone, loss?: 'reply') {
        if (pickup.phone !== phoneId) return { result: 'refused' as const };
        const accepted = { intent: pickup.intent, line: pickup.line, phone: pickup.phone,
          sender_binding: pickup.sender_binding, accepted_at: pickup.claimed_at };
        const observed = observeSmsReceipt(evidence, pickup, accepted, pickup.adopted_at);
        if (!observed || observed.parts === 'not_submitted') return { result: 'refused' as const };
        const canonical = {
          intent: observed.intent,
          attempt: observed.attempt,
          line: observed.line,
          phone: observed.phone,
          parts: observed.parts.map(({ index, send, delivery }) =>
            send === 'not_sent' ? { index, send, delivery: false } : { index, send, delivery }),
        };
        // Admit a correlated report even while another submission, recovery, or offer is in progress.
        // Validation and canonicalization finish before the queue write, so a stop cannot retain an arbitrary field.
        offering++;
        try {
          const row = await phoneRow(pickup.intent, pickup.attempt);
          if (!row?.pickup || row.pickup !== JSON.stringify(pickup)) return { result: 'refused' as const };
          const stored = JSON.stringify(canonical);
          await phone.prepare(`INSERT INTO phone_unacked (intent, attempt, receipt) VALUES (?, ?, ?)
            ON CONFLICT (intent, attempt, receipt) DO NOTHING`).bind(pickup.intent, pickup.attempt, stored).run();
          return await this.offerOne(pickup.intent, pickup.attempt, stored, phoneId, loss);
        } finally {
          offering--;
        }
      },
      async submit(pickup: SmsPickup, loss?: 'install_claim' | 'phone_fence' | 'handoff', afterClaim?: () => Promise<void>) {
        if (recovering || offering > 0) return false;
        liveSubmissions++;
        try {
          const row = await phoneRow(pickup.intent, pickup.attempt);
          if (!row?.job || row.verified !== 1 || row.pickup !== JSON.stringify(pickup) || row.prospective !== null) return false;
          const job: unknown = JSON.parse(row.job);
          const approvedSender = { line: pickup.line, phone: pickup.phone, sender_binding: pickup.sender_binding };
          if (!isSmsReservedJob(job) || !matchesSmsSendingIdentity(job, approvedSender) ||
              job.intent !== pickup.intent ||
              job.attempt !== pickup.attempt || job.retry_of !== pickup.retry_of || job.claimed_at !== pickup.claimed_at ||
              job.parts.length !== pickup.part_count || !await outbox.verifyReservation(job, pickup.phone)) return false;
          const planned = await outbox.claim(pickup.intent, pickup.attempt, pickup.phone);
          if (planned.result !== 'ok') {
            if (planned.result === 'refused') {
              const fate = await outbox.phoneDisposition(pickup.intent, pickup.attempt, pickup.phone);
              if (fate.result === 'ok' && fate.value === 'retire') await retireCopy(row);
            }
            return false;
          }
          assert.deepEqual(planned.value.journal, { pickup, state: 'claimed' });
          if (loss === 'install_claim') return false;
          await afterClaim?.();
          const saved = await phone.prepare(`UPDATE phone_pending SET prospective = 1, job = NULL
            WHERE intent = ? AND attempt = ? AND pickup = ? AND job = ? AND prospective IS NULL AND verified = 1`)
            .bind(pickup.intent, pickup.attempt, row.pickup, row.job).run();
          if (saved.meta.changes !== 1 || loss === 'phone_fence') return false;
          const handoff = await planned.value.handoff();
          if (handoff.result !== 'ok' || loss === 'handoff') return false;
          const { intent, attempt, line, phone: senderPhone, sender_binding, to, parts } = job;
          radio.push({ intent, attempt, phone: senderPhone, line, sender_binding, to, parts });
          return true;
        } finally {
          liveSubmissions--;
        }
      },
      radio,
    };
    return Object.assign(installClient, {
      openStoreHandle: trackInstall(installClient.openStoreHandle),
      source: trackInstall(installClient.source), relink: trackInstall(installClient.relink),
      relinkCall: trackInstall(installClient.relinkCall), recipient: trackInstall(installClient.recipient),
      time: trackInstall(installClient.time), advanceElapsed: trackInstall(installClient.advanceElapsed),
      breakContinuity: trackInstall(installClient.breakContinuity),
      saveOnPhone: trackInstall(installClient.saveOnPhone), savePickup: trackInstall(installClient.savePickup),
      offerOne: trackInstall(installClient.offerOne), offerStored: trackInstall(installClient.offerStored),
      recoverDetailed: trackInstall(installClient.recoverDetailed), recover: trackInstall(installClient.recover),
      callback: trackInstall(installClient.callback), submit: trackInstall(installClient.submit),
    });
  }

  return { start, stop, advanceElapsed };
}
