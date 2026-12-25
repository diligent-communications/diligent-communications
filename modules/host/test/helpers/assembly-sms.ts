import { acknowledgeSmsJob, smsFileBytes } from '../../../../contracts/sms-send.ts';
import { isId } from '../../../../contracts/who.ts';
import type { SmsFile, SmsReceiptEvidence } from '../../../../contracts/sms-send.ts';
import { openAccess } from '../../../access/src/access.ts';
import { smsOutbox } from '../../../effects/src/sms.ts';
import type { SmsClock } from '../../../effects/src/sms.ts';
import { smsAdapter } from '../../../effects/src/sms-host.ts';
import type { LocalSms } from '../../../effects/src/sms-preview.ts';
import { openStore, stillTrue } from '../../../store/src/store.ts';
import type { Store } from '../../../store/src/store.ts';
import { THIS_PC } from '../../src/addresses.ts';
import { PART_TABLES } from '../../src/parts.ts';

let key: Promise<CryptoKey> | undefined;
let clockRuntime: string | undefined;
const binding = 'assemblysimulator';
const statement = (sql: string, ...values: (string | number | null)[]) => ({ sql, values });
const wallMilliseconds = "CAST(ROUND(unixepoch('subsec') * 1000) AS INTEGER)";
const clockToleranceMs = 250;
const fixtureClockTable = 'assembly_sms_runtime_clock';
const runtimeClockSchema = `CREATE TABLE IF NOT EXISTS ${fixtureClockTable} (
  slot INTEGER PRIMARY KEY CHECK (slot = 1),
  runtime TEXT NOT NULL,
  epoch TEXT NOT NULL,
  wall INTEGER NOT NULL,
  monotonic REAL NOT NULL
) STRICT`;

async function digestBytes(bytes: Uint8Array) {
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function simulate(store: Store): Promise<LocalSms> {
  // The disposable provider keeps the same fixture identity across reloads.
  const fixtureKey = new TextEncoder().encode('assembly test SMS matcher only');
  key ??= crypto.subtle.importKey('raw', fixtureKey, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  // The scripted clock is present only in the directed boundary tests. A
  // standalone fixture uses the runtime's own continuity epoch.
  const [scriptedClock] = await store.rows("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'assembly_sms_clock'");
  if (!scriptedClock) await store.land([statement(runtimeClockSchema)]);
  const runtime = clockRuntime ??= crypto.randomUUID().replaceAll('-', '');
  const [sample] = await store.rows<{ wall: string }>("SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AS wall");
  const wall = () => new Date(sample!.wall);
  const clock: SmsClock = {
    now: wall,
    wallQuery: statement("SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now')"),
    beforeQuery: (cutoff) => statement("SELECT 1 WHERE strftime('%Y-%m-%dT%H:%M:%fZ', 'now') < ?", cutoff),
    async continuity() {
      if (scriptedClock) {
        const [row] = await store.rows<{ epoch: string; elapsed: number }>('SELECT epoch, elapsed FROM assembly_sms_clock');
        if (!row) return null;
        return {
          epoch: row.epoch, elapsedMs: row.elapsed,
          elapsedQuery: statement('SELECT elapsed FROM assembly_sms_clock WHERE epoch = ?', row.epoch),
          guards: [stillTrue('SELECT 1 FROM assembly_sms_clock WHERE epoch = ?', [row.epoch])],
        };
      }
      const [reading] = await store.rows<{ wall: number; started: number | null; runtime: string | null;
        epoch: string | null; monotonic: number | null }>(`SELECT ${wallMilliseconds} AS wall,
        c.wall AS started, c.runtime, c.epoch, c.monotonic
        FROM (SELECT 1 AS slot) AS anchor LEFT JOIN ${fixtureClockTable} c USING (slot)`);
      if (!reading || !Number.isSafeInteger(reading.wall)) return null;
      const monotonic = performance.now();
      let epoch = reading.epoch;
      let elapsedMs = Math.floor(monotonic - (reading.monotonic ?? monotonic));
      const wallAtCheck = reading.wall;
      if (epoch === null || reading.runtime !== runtime || elapsedMs < 0 ||
          Math.abs(wallAtCheck - (reading.started ?? wallAtCheck) - elapsedMs) > clockToleranceMs) {
        epoch = crypto.randomUUID().replaceAll('-', '');
        const [rotated] = await store.landOne<{ epoch: string }>(statement(`INSERT INTO ${fixtureClockTable}
          (slot, runtime, epoch, wall, monotonic) VALUES (1, ?, ?, ?, ?)
          ON CONFLICT (slot) DO UPDATE SET runtime = excluded.runtime, epoch = excluded.epoch,
            wall = excluded.wall, monotonic = excluded.monotonic
          WHERE epoch = ? RETURNING epoch`, runtime, epoch, wallAtCheck, monotonic, reading.epoch));
        if (rotated?.epoch !== epoch) return null;
        elapsedMs = 0;
      }
      // A retired epoch or stale wall sample cannot land a late approval or pickup.
      const fresh = `SELECT 1 FROM ${fixtureClockTable}
        WHERE slot = 1 AND epoch = ? AND ${wallMilliseconds} BETWEEN ? AND ?`;
      const bounds = [epoch, wallAtCheck, wallAtCheck + clockToleranceMs] as const;
      return {
        epoch, elapsedMs,
        elapsedQuery: statement(`SELECT ? + ${wallMilliseconds} - ? WHERE EXISTS (${fresh})`, elapsedMs, wallAtCheck, ...bounds),
        guards: [stillTrue(fresh, bounds)],
      };
    },
  };
  return smsAdapter(store, { senderBinding: binding, localSimulation: true, matchKey: await key, clock });
}

export const SIMULATED_PHONE_PATH = '/_assembly_sms_phone';
export const SIMULATED_RADIO_SCHEMA = `CREATE TABLE IF NOT EXISTS assembly_sms_radio (
  intent TEXT NOT NULL, attempt TEXT NOT NULL, phone TEXT NOT NULL, receipt TEXT NOT NULL,
  PRIMARY KEY (intent, attempt)
) STRICT`;
// What the receiving fixture kept of a picture text: the exact file bytes it
// read from the reserved job, beside the identity it checked them against.
export const SIMULATED_FILES_SCHEMA = `CREATE TABLE IF NOT EXISTS assembly_sms_files (
  intent TEXT NOT NULL, attempt TEXT NOT NULL, position INTEGER NOT NULL,
  name TEXT NOT NULL, mime TEXT NOT NULL, size INTEGER NOT NULL, digest TEXT NOT NULL, data TEXT NOT NULL,
  PRIMARY KEY (intent, attempt, position)
) STRICT`;

// The paired simulator's test-only endpoint. It hands off to a disposable
// receipt table instead of a real radio, after the normal Effects fences win.
export async function simulatedPhone(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  if (request.method !== 'POST' || !THIS_PC.includes(url.hostname)) return new Response(null, { status: 404 });
  const store = await openStore(env.DB, PART_TABLES);
  const access = openAccess({ store, setupCode: env.SETUP_CODE });
  const token = /^Bearer (\S+)$/.exec(request.headers.get('authorization') ?? '')?.[1];
  const { caller } = await access.identify({ session: null, token: token ?? null });
  if (caller.kind !== 'device' || !caller.on || !caller.doors.texts) return new Response(null, { status: 403 });
  const input = await request.json<{ replay?: boolean; interrupt?: boolean; intent: string; attempt?: string }>().catch(() => null);
  if (!isId(input?.intent) || (input.replay !== undefined && typeof input.replay !== 'boolean') ||
      (input.interrupt !== undefined && typeof input.interrupt !== 'boolean') || (input.replay && !isId(input.attempt))) {
    return Response.json({ result: 'invalid_input' });
  }
  const { replay, interrupt, intent, attempt } = input;
  const client = smsOutbox(store, await simulate(store));
  let evidence: SmsReceiptEvidence;
  if (replay) {
    const [record] = await store.rows<{ receipt: string }>(
      'SELECT receipt FROM assembly_sms_radio WHERE intent = ? AND attempt = ? AND phone = ?', intent, attempt!, caller.id,
    );
    if (!record) return Response.json({ result: 'not_found' });
    try {
      evidence = JSON.parse(record.receipt) as SmsReceiptEvidence;
      if (evidence?.intent !== intent || evidence.attempt !== attempt || evidence.phone !== caller.id) {
        return Response.json({ result: 'refused' });
      }
    } catch {
      return Response.json({ result: 'refused' });
    }
  } else {
    const jobs = await client.pending(caller.id);
    if (jobs.result !== 'ok') return Response.json(jobs);
    const offered = jobs.value.find((job) => job.intent === intent);
    if (!offered) return Response.json({ result: 'not_found' });
    const reserved = await client.reserve(offered.intent, offered.attempt, caller.id);
    if (reserved.result !== 'ok') return Response.json({ result: reserved.result, stage: 'reserve' });
    // The receiving fixture keeps the exact files it was handed and checks
    // each against the digest the approval named before it acknowledges.
    const offeredFiles = reserved.value.parts.filter((part): part is SmsFile => typeof part !== 'string');
    for (let position = 0; position < offeredFiles.length; position++) {
      const file = offeredFiles[position]!;
      const bytes = smsFileBytes(file);
      if (bytes === null || await digestBytes(bytes) !== file.digest) {
        return Response.json({ result: 'refused', stage: 'file' });
      }
      const saved = await store.land([statement(`INSERT INTO assembly_sms_files
        (intent, attempt, position, name, mime, size, digest, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        intent, reserved.value.attempt, position, file.name, file.mime, file.size, file.digest, file.data)]);
      if (saved !== 'landed') return Response.json({ result: 'unavailable', stage: 'file' });
    }
    const ack = await acknowledgeSmsJob(reserved.value);
    const picked = await client.adopt(ack, caller.id);
    if (picked.result !== 'ok') return Response.json({ ...picked, stage: 'adopt' });
    const claimed = await client.claim(picked.value.intent, picked.value.attempt, caller.id);
    if (claimed.result !== 'ok') return Response.json({ ...claimed, stage: 'claim' });
    const handoff = await claimed.value.handoff();
    if (handoff.result !== 'ok') return Response.json({ ...handoff, stage: 'handoff' });
    const pickup = handoff.value;
    evidence = { intent: pickup.intent, attempt: pickup.attempt, line: pickup.line, phone: caller.id,
      parts: [{ index: 0, send: 'sent', delivery: false },
        ...reserved.value.parts.slice(1).map((_, index) => ({ index: index + 1, send: 'sent' as const, delivery: false }))] };
    const kept = await store.land([statement(
      'INSERT INTO assembly_sms_radio (intent, attempt, phone, receipt) VALUES (?, ?, ?, ?)',
      evidence.intent, evidence.attempt, evidence.phone, JSON.stringify(evidence),
    )]);
    if (kept !== 'landed') return Response.json({ result: 'unavailable' });
    if (interrupt) return Response.json({ result: 'receipt_saved', attempt: evidence.attempt });
  }
  const observed = await client.settle(evidence.intent, evidence.attempt, caller.id, { kind: 'receipt', evidence });
  return Response.json({ result: observed.result, attempt: evidence.attempt });
}
