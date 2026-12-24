import { acknowledgeSmsJob, smsFileBytes, smsNumberOf } from '../../../../contracts/sms-send.ts';
import { isId } from '../../../../contracts/who.ts';
import type { Write } from '../../../../contracts/operation.ts';
import type { SmsFile, SmsReceiptEvidence, SmsSendingIdentity } from '../../../../contracts/sms-send.ts';
import { openAccess } from '../../../access/src/access.ts';
import { smsOutbox } from '../../../effects/src/sms.ts';
import type { SmsSelection } from '../../../effects/src/sms.ts';
import type { LocalSms } from '../../../effects/src/sms-preview.ts';
import { recheckSavedSmsPhone, savedSmsPhones } from '../../../people/src/saved-sms-phones.ts';
import { callReplySource, textReplySource } from '../../../sources/src/reply-source.ts';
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

const pairsSql = `SELECT l.id AS line, l.label, l.number, d.id AS phone, d.fingerprint FROM sources_lines l
  JOIN access_devices d ON d.id = l.device
  WHERE d.kind = 'phone' AND d.is_on = 1 AND d.texts = 1 AND d.fingerprint IS NOT NULL`;
const pairSql = `${pairsSql} AND l.id = ?`;
// A queued approval from the earlier joined build retains its exact revision.
const legacyPairSql = `SELECT l.id AS line, d.id AS phone, d.fingerprint FROM sources_lines l
  JOIN access_devices d ON d.id = l.device
  WHERE l.id = ? AND d.kind = 'phone' AND d.is_on = 1 AND d.texts = 1 AND d.fingerprint IS NOT NULL`;
const linkedSql = "SELECT 1 FROM links WHERE matter = ? AND message = ? AND kind = 'message' AND state = 'active'";
const sourceSql = 'SELECT account, thread FROM sources_messages WHERE id = ? AND kind = ?';
const contactSql = `SELECT p.id, p.name FROM links l JOIN people p ON p.id = l.person
  WHERE l.matter = ? AND l.kind = 'person' AND l.state = 'active'
  AND (l.made_by = 'you' OR l.accepted_by = 'you') AND p.confirmed = 'yes'
  ORDER BY p.id LIMIT 2`;

type Pair = { line: string; phone: string; fingerprint: string; number: string | null; label: string };

function pairedSender(row: Pair) {
  const { line } = row;
  const sender: SmsSendingIdentity = { line: row.line, phone: row.phone, sender_binding: binding };
  return { sender, guard: stillTrue(`SELECT 1 FROM (${pairSql}) WHERE phone = ? AND fingerprint = ?`, [line, row.phone, row.fingerprint]) };
}

async function digest(value: unknown) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(value)));
  return [...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function digestBytes(bytes: Uint8Array) {
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

type Origin = SmsSelection['origin'];

async function originalBinding(origin: Origin, originalLine: string) {
  const source = origin.kind === 'call' ? ['call', origin.matter ?? null, origin.call]
    : ['text', originalLine, origin.thread ?? origin.message];
  return { key: await digest(source), line: originalLine };
}

async function originalFromInput(store: Store, input: Record<string, unknown>) {
  const { line, thread, message, matter, call, origin } = input;
  if (origin === 'conversation' && typeof line === 'string') {
    if (typeof thread === 'string') return { line, origin: { kind: origin, thread } satisfies Origin };
    if (typeof message === 'string') return { line, origin: { kind: origin, message } satisfies Origin };
  }
  if (origin === 'call' && typeof call === 'string') {
    return { line: undefined, origin: typeof matter === 'string' ? { kind: origin, matter, call } : { kind: origin, call } } satisfies
      { line: undefined; origin: Origin };
  }
  if (origin !== 'brief_text' || typeof matter !== 'string' || typeof message !== 'string') return null;
  const [source] = await store.rows<{ thread: string | null }>(sourceSql, message, 'text');
  return source ? { line: undefined, origin: { kind: origin, matter, message, thread: source.thread } satisfies Origin } : null;
}

async function sourceOf(store: Store, origin: Origin, conversationLine: string | undefined) {
  if (origin.kind === 'conversation') {
    if (conversationLine === undefined) return null;
    const evidence = await textReplySource(store, origin.thread === undefined
      ? { line: conversationLine, thread: null, message: origin.message }
      : { line: conversationLine, thread: origin.thread });
    return { original: await originalBinding(origin, conversationLine), evidence, guards: [] };
  }
  const id = origin.kind === 'call' ? origin.call : origin.message;
  const kind = origin.kind === 'call' ? 'call' : 'text';
  const [row] = await store.rows<{ account: string; thread: string | null }>(sourceSql, id, kind);
  if (!row || (origin.kind === 'brief_text' && origin.thread !== row.thread)) return null;
  const guards = [stillTrue(`SELECT 1 FROM (${sourceSql}) WHERE account = ? AND thread IS ?`, [id, kind, row.account, row.thread])];
  if (origin.matter !== undefined) {
    if (!(await store.rows(linkedSql, origin.matter, id)).length) return null;
    guards.push(stillTrue(linkedSql, [origin.matter, id]));
  }
  const evidence = origin.kind === 'call' ? await callReplySource(store, id)
    : await textReplySource(store, origin.thread === null ? { line: row.account, thread: null, message: id }
      : { line: row.account, thread: origin.thread, selected: id });
  return { original: await originalBinding(origin, row.account), evidence, guards };
}

async function recipients(store: Store, origin: Origin, captured: string | undefined) {
  const options: { to: string; name: string; method: string; guards: Write[] }[] = captured === undefined
    ? [] : [{ to: captured, name: captured, method: 'Captured number', guards: [] }];
  if (origin.kind === 'conversation' || origin.matter === undefined) return options;
  const contacts = await store.rows<{ id: string; name: string }>(contactSql, origin.matter);
  if (contacts.length !== 1) return options;
  const person = contacts[0]!;
  const noOtherOwner = "SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM people_reach WHERE kind = 'phone' AND key = ? AND person <> ?)";
  const ownership = captured === undefined ? null : [`e164:${captured}`, person.id];
  if (ownership && !(await store.rows(noOtherOwner, ...ownership)).length) return options;
  const reviewed = await savedSmsPhones(store, person.id);
  if (reviewed.status !== 'listed') return options;
  const alternatives = reviewed.choices.filter(({ number }) => number !== captured);
  if (!alternatives.length) return options;
  // This guard covers the entire reviewed set, including the saved provenance
  // of each alternative. The revision below binds one exact number to it.
  const checked = await recheckSavedSmsPhone(store, reviewed, alternatives[0]!);
  if (!checked) return options;
  const contact = stillTrue(`SELECT 1 FROM (${contactSql}) WHERE id = ? AND name = ?
    AND (SELECT COUNT(*) FROM (${contactSql})) = 1`, [origin.matter, person.id, person.name, origin.matter]);
  const guards = [contact, checked.finalCheck, ...(ownership === null ? [] : [stillTrue(noOtherOwner, ownership)])];
  for (const { number } of alternatives) {
    options.push({ to: number, name: person.name, method: 'Saved number', guards });
  }
  return options;
}

async function choicesFor(store: Store, origin: Origin, source: NonNullable<Awaited<ReturnType<typeof sourceOf>>>, line?: string) {
  const { evidence, original } = source;
  if (evidence.status !== 'party' && evidence.status !== 'no_number') return [];
  const available = await recipients(store, origin, evidence.number);
  const party = evidence.number === undefined ? original.key : await digest(evidence.number);
  const pairs = line === undefined ? await store.rows<Pair>(`${pairsSql} ORDER BY l.label, l.id`)
    : await store.rows<Pair>(pairSql, line);
  return await Promise.all(pairs.flatMap((pair) => available.map(async ({ to, name, method, guards: recipientGuards }) => {
    const { sender, guard } = pairedSender(pair);
    const guards = [guard, ...source.guards, evidence.finalCheck, ...recipientGuards,
      stillTrue('SELECT 1 FROM sources_lines WHERE id = ? AND label = ? AND number IS ?', [pair.line, pair.label, pair.number])];
    const revision = await digest([origin, to, guards]);
    return { sender, guards, choice: { ...sender, party, to, name, method, lineName: pair.label, from: smsNumberOf(pair.number), revision } };
  })));
}

async function previousRevision(store: Store, origin: Origin, source: NonNullable<Awaited<ReturnType<typeof sourceOf>>>) {
  const { evidence, original: { line } } = source;
  if (evidence.status !== 'party') return null;
  const [pair] = await store.rows<Pick<Pair, 'phone' | 'fingerprint'>>(legacyPairSql, line);
  if (!pair) return null;
  const guards = [stillTrue(`SELECT 1 FROM (${legacyPairSql}) WHERE phone = ? AND fingerprint = ?`, [line, pair.phone, pair.fingerprint])];
  if (origin.kind !== 'conversation') {
    if (origin.matter === undefined) return null;
    const id = origin.kind === 'call' ? origin.call : origin.message;
    guards.push(stillTrue(linkedSql, [origin.matter, id]),
      stillTrue('SELECT 1 FROM sources_messages WHERE id = ? AND account = ? AND kind = ?',
        [id, line, origin.kind === 'call' ? 'call' : 'text']));
  }
  return digest([origin, [...guards, evidence.finalCheck]]);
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
  return {
    localSimulation: true,
    matchKey: await key,
    clock: {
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
    },
    async check(selection) {
      const { origin, line, revision } = selection;
      const source = await sourceOf(store, origin, line);
      if (source === null) return { result: 'refused' };
      const choices = await choicesFor(store, origin, source, line);
      let found = choices.find(({ choice }) => choice.revision === revision);
      if (!found && line === source.original.line && await previousRevision(store, origin, source) === revision) {
        found = choices.find(({ choice }) => choice.to === source.evidence.number);
      }
      if (!found) return { result: 'refused' };
      return { result: 'eligible', sender: found.sender, to: found.choice.to, revision, guards: found.guards, original: source.original };
    },
    async checkSender(approved) {
      const [row] = await store.rows<Pair>(pairSql, approved.line);
      const pair = row && pairedSender(row);
      return pair?.sender.phone === approved.phone && approved.sender_binding === binding
        ? { result: 'eligible', sender: pair.sender, guards: [pair.guard] } : { result: 'refused' };
    },
    async preview({ input }) {
      const selection = await originalFromInput(store, input);
      const found = selection && await sourceOf(store, selection.origin, selection.line);
      if (!selection || !found) return { answer: { result: 'missing', description: 'The exact original is unavailable.' } };
      const { origin } = selection;
      const { original, evidence } = found;
      const scope = { key: original.key, sourceLine: original.line, origin };
      const choices = await choicesFor(store, origin, found, selection.line);
      if (!choices.length) {
        return { answer: { ...scope, result: 'no_line', description: 'The original, number or paired sending line could not be verified.' } };
      }
      return {
        answer: {
          ...scope, result: 'eligible', description: 'The simulated reply can be reviewed.',
          source: origin.kind === 'call' ? 'Captured call' : 'Captured text',
          explicitChoice: true,
          choices: choices.map(({ choice }) => choice),
        },
        writes: [...found.guards, ...('finalCheck' in evidence ? [evidence.finalCheck] : [])],
      };
    },
  };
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
