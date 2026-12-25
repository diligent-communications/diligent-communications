import type { Write } from '../../../contracts/operation.ts';
import { SMS_PICKUP_WINDOW_MS, smsNumberOf } from '../../../contracts/sms-send.ts';
import type { SmsFile, SmsSendingIdentity } from '../../../contracts/sms-send.ts';
import { recheckSavedSmsPhone, savedSmsPhones } from '../../people/src/saved-sms-phones.ts';
import { callReplySource, textReplySource } from '../../sources/src/reply-source.ts';
import { stillTrue, storeScope } from '../../store/src/store.ts';
import type { Store } from '../../store/src/store.ts';
import type { SmsClock, SmsEligibility, SmsSelection, SmsSenderCheck } from './sms.ts';
import type { LocalSms } from './sms-preview.ts';

// The production sender identity and the trusted clock epoch are fixed values.
// They are not configuration, so an approval made by one Worker isolate is
// readable by any other isolate serving the same database.
export const HOSTED_SMS_SENDER_BINDING = 'diligenthost';
export const HOSTED_SMS_CLOCK_EPOCH = 'd1wallclock';
export const HOSTED_SMS_CLOCK_TOLERANCE_MS = 250;

const observedDatabaseTime = new WeakMap<object, number>();

const wallMilliseconds = "CAST(unixepoch('subsec') * 1000 AS INTEGER)";
const wallText = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";
const statement = (sql: string, ...values: (string | number | null)[]): Write => ({ sql, values });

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
type Origin = SmsSelection['origin'];

function pairedSender(row: Pair, senderBinding: string) {
  const { line } = row;
  const sender: SmsSendingIdentity = { line: row.line, phone: row.phone, sender_binding: senderBinding };
  return { sender, guard: stillTrue(`SELECT 1 FROM (${pairSql}) WHERE phone = ? AND fingerprint = ?`, [line, row.phone, row.fingerprint]) };
}

async function digest(value: unknown) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(value)));
  return [...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function originalBinding(origin: Origin, originalLine: string) {
  const source = origin.kind === 'call' ? ['call', origin.matter ?? null, origin.call]
    : ['text', originalLine, origin.thread ?? origin.message];
  return { key: await digest(source), line: originalLine };
}

export async function smsOriginalFromInput(store: Store, input: Record<string, unknown>) {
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

export async function smsSourceOf(store: Store, origin: Origin, conversationLine: string | undefined) {
  if (origin.kind === 'conversation') {
    if (conversationLine === undefined) return null;
    const evidence = await textReplySource(store, origin.thread === undefined
      ? { line: conversationLine, thread: null, message: origin.message }
      : { line: conversationLine, thread: origin.thread });
    return { original: await originalBinding(origin, conversationLine), evidence, guards: [] as Write[] };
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

export async function smsRecipients(store: Store, origin: Origin, captured: string | undefined) {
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

export async function smsChoicesFor(store: Store, senderBinding: string, origin: Origin,
  source: NonNullable<Awaited<ReturnType<typeof smsSourceOf>>>, line?: string) {
  const { evidence, original } = source;
  if (evidence.status !== 'party' && evidence.status !== 'no_number') return [];
  const available = await smsRecipients(store, origin, evidence.number);
  const party = evidence.number === undefined ? original.key : await digest(evidence.number);
  const pairs = line === undefined ? await store.rows<Pair>(`${pairsSql} ORDER BY l.label, l.id`)
    : await store.rows<Pair>(pairSql, line);
  return await Promise.all(pairs.flatMap((pair) => available.map(async ({ to, name, method, guards: recipientGuards }) => {
    const { sender, guard } = pairedSender(pair, senderBinding);
    const guards = [guard, ...source.guards, evidence.finalCheck, ...recipientGuards,
      stillTrue('SELECT 1 FROM sources_lines WHERE id = ? AND label = ? AND number IS ?', [pair.line, pair.label, pair.number])];
    const revision = await digest([origin, to, guards]);
    return { sender, guards, choice: { ...sender, party, to, name, method, lineName: pair.label, from: smsNumberOf(pair.number), revision } };
  })));
}

async function previousRevision(store: Store, origin: Origin, source: NonNullable<Awaited<ReturnType<typeof smsSourceOf>>>) {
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

export async function smsCheck(store: Store, senderBinding: string, selection: SmsSelection) {
  const { origin, line, revision } = selection;
  const source = await smsSourceOf(store, origin, line);
  if (source === null) return { result: 'refused' } as const;
  const choices = await smsChoicesFor(store, senderBinding, origin, source, line);
  let found = choices.find(({ choice }) => choice.revision === revision);
  if (!found && line === source.original.line && await previousRevision(store, origin, source) === revision) {
    found = choices.find(({ choice }) => choice.to === source.evidence.number);
  }
  if (!found) return { result: 'refused' } as const;
  return { result: 'eligible' as const, sender: found.sender, to: found.choice.to, revision, guards: found.guards, original: source.original };
}

export async function smsCheckSender(store: Store, senderBinding: string, approved: SmsSendingIdentity) {
  const [row] = await store.rows<Pair>(pairSql, approved.line);
  const pair = row && pairedSender(row, senderBinding);
  return pair?.sender.phone === approved.phone && approved.sender_binding === senderBinding
    ? { result: 'eligible' as const, sender: pair.sender, guards: [pair.guard] } : { result: 'refused' } as const;
}

export async function smsPreview(store: Store, senderBinding: string, input: Record<string, unknown>,
  localSimulation = false) {
  const selection = await smsOriginalFromInput(store, input);
  const found = selection && await smsSourceOf(store, selection.origin, selection.line);
  if (!selection || !found) return { answer: { result: 'missing', description: 'The exact original is unavailable.' } };
  const { origin } = selection;
  const { original, evidence } = found;
  const scope = { key: original.key, sourceLine: original.line, origin };
  if (evidence.status === 'ambiguous') {
    return { answer: { ...scope, result: 'group', description: 'The original has no single verified counterpart.' } };
  }
  const choices = await smsChoicesFor(store, senderBinding, origin, found, selection.line);
  if (!choices.length) {
    return { answer: { ...scope, result: 'no_line', description: 'The original, number or paired sending line could not be verified.' } };
  }
  return {
    answer: {
      ...scope, result: 'eligible',
      description: localSimulation ? 'The simulated reply can be reviewed.' : 'The reply can be reviewed.',
      source: origin.kind === 'call' ? 'Captured call' : 'Captured text',
      explicitChoice: true,
      choices: choices.map(({ choice }) => choice),
    },
    writes: [...found.guards, ...('finalCheck' in evidence ? [evidence.finalCheck] : [])],
  };
}

// A stable, non-exported HMAC key for the outbox's protected recipient and
// approval hashes. The secret itself is never returned or logged.
export async function smsMatchKey(secret: string | undefined): Promise<CryptoKey | undefined> {
  if (typeof secret !== 'string' || secret.length === 0) return undefined;
  const material = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`diligent-sms-match-v1:${secret}`));
  return crypto.subtle.importKey('raw', material, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
}

// The hosted clock trusts the database's wall clock, read in the same SQL
// snapshot as the approval rows it compares, and cross-checks it against the
// Worker clock and earlier readings of the same database. The epoch is fixed,
// so an approval created in one Worker request can be picked up by another
// isolate. A detected backward step fails closed as time_unverified; it cannot
// prove monotonicity if every clock steps backwards together.
export function hostedSmsClock(store: Store): SmsClock {
  // Anchor generated timestamps to the last database clock reading in this
  // request. The database's millisecond is truncated, so generated times never
  // run ahead of the SQL clock that the landing guards compare against.
  let anchor: { elapsed: number; system: number } | null = null;
  let previous: number | null = null;
  const scope = storeScope(store);
  return {
    now: () => {
      if (anchor !== null) {
        const since = Date.now() - anchor.system;
        if (since >= 0) return new Date(anchor.elapsed + since);
      }
      // Before the first continuity read, stay one millisecond behind the
      // Worker clock rather than risk outrunning the database clock.
      return new Date(Date.now() - 1);
    },
    wallQuery: statement(`SELECT ${wallText}`),
    beforeQuery: (cutoff) => statement(`SELECT 1 WHERE ${wallText} < ?`, cutoff),
    async continuity() {
      const workerBefore = Date.now();
      const [reading] = await store.rows<{ elapsed: number | null }>(`SELECT ${wallMilliseconds} AS elapsed`);
      if (!reading || typeof reading.elapsed !== 'number' || !Number.isSafeInteger(reading.elapsed) ||
          reading.elapsed < 0 || reading.elapsed > Number.MAX_SAFE_INTEGER - SMS_PICKUP_WINDOW_MS) return null;
      const highWater = Math.max(previous ?? -Infinity, observedDatabaseTime.get(scope) ?? -Infinity);
      if (reading.elapsed < highWater) return null;
      // A real epoch-millisecond reading far behind the Worker clock means the
      // database clock stepped backwards; never extend the pickup window.
      if (reading.elapsed > 1_000_000_000_000 &&
          reading.elapsed < workerBefore - HOSTED_SMS_CLOCK_TOLERANCE_MS) return null;
      previous = reading.elapsed;
      observedDatabaseTime.set(scope, Math.max(reading.elapsed, observedDatabaseTime.get(scope) ?? reading.elapsed));
      anchor = { elapsed: reading.elapsed, system: Date.now() };
      return {
        epoch: HOSTED_SMS_CLOCK_EPOCH,
        elapsedMs: reading.elapsed,
        elapsedQuery: statement(`SELECT ${wallMilliseconds}`),
        guards: [stillTrue(`SELECT 1 WHERE typeof(${wallMilliseconds}) = 'integer'`, [])],
      };
    },
  };
}

export type SmsAdapterOptions = {
  senderBinding: string;
  clock: SmsClock;
  localSimulation: boolean;
  matchKey?: CryptoKey;
  trackInstall?: <Args extends unknown[], Value>(action: (...args: Args) => Promise<Value>) => (...args: Args) => Promise<Value>;
};

// The one product implementation of SMS eligibility, recipient resolution,
// guards and revisions. The local simulator and the hosted production entry
// both build their adapter here, differing only in clock, key and binding.
export function smsAdapter(store: Store, options: SmsAdapterOptions): LocalSms {
  const binding = options.senderBinding;
  const check: SmsEligibility = (selection) => smsCheck(store, binding, selection);
  const checkSender: SmsSenderCheck = (approved) => smsCheckSender(store, binding, approved);
  return {
    localSimulation: options.localSimulation,
    ...(options.matchKey === undefined ? {} : { matchKey: options.matchKey }),
    ...(options.trackInstall === undefined ? {} : { trackInstall: options.trackInstall }),
    clock: options.clock,
    check,
    checkSender,
    preview: ({ input }) => smsPreview(store, binding, input, options.localSimulation),
  };
}

export type HostedSmsEnv = { SIGN_IN_KEY?: string; SETUP_CODE?: string };

// The production adapter for the real Worker entry. It prefers SIGN_IN_KEY,
// the install's stable secret, and falls back to the other bound secret only
// when a disposable test install provides no SIGN_IN_KEY.
export async function productionSmsFor(store: Store, env: HostedSmsEnv): Promise<LocalSms> {
  const secret = typeof env.SIGN_IN_KEY === 'string' && env.SIGN_IN_KEY.length > 0 ? env.SIGN_IN_KEY : env.SETUP_CODE;
  const matchKey = await smsMatchKey(secret);
  return smsAdapter(store, {
    senderBinding: HOSTED_SMS_SENDER_BINDING,
    clock: hostedSmsClock(store),
    localSimulation: false,
    ...(matchKey === undefined ? {} : { matchKey }),
  });
}
