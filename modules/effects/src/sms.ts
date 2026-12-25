import { checkInput } from '../../../contracts/operation.ts';
import type { Answer, Call, Operation, Outcome, Work, Write } from '../../../contracts/operation.ts';
import { isId } from '../../../contracts/who.ts';
import { hasFields, isRecord } from '../../../contracts/record-fields.ts';
import {
  SMS_MAX_ATTACHMENTS_TEXT, SMS_MAX_PARTS, SMS_MAX_TEXT_BYTES, SMS_PICKUP_WINDOW_MS, acknowledgeSmsJob, areSmsFiles, isSmsIntent,
  isSmsReservedJob, isSmsStatus, matchesSmsSendingIdentity, observeSmsJournal, observeSmsReceipt, planSmsPreAdoptionStop, planSmsSubmission,
  reconcileSmsReceipt, reconcileSmsStatus, reserveSmsJob, smsFileDigestMatches, smsPickupForAck,
} from '../../../contracts/sms-send.ts';
import type {
  SmsAcceptance, SmsAdoptionFence, SmsApprovalClosure, SmsFile, SmsIntent, SmsJobAck, SmsPickup, SmsReceipt, SmsReceiptEvidence, SmsReservedJob,
  SmsSenderRevocation, SmsSendingIdentity, SmsStatus, SmsStatusTransition, SmsSubmissionJournal,
} from '../../../contracts/sms-send.ts';
import { stillTrue, stillTrueBeforeLand, storeScope } from '../../store/src/store.ts';
import type { Store } from '../../store/src/store.ts';

// One additive Effects step. Only an unadopted decision has words or a number.
export const smsStep = [
  `CREATE TABLE effects_sms_outbox (
    intent TEXT PRIMARY KEY NOT NULL, acceptance TEXT NOT NULL, selection TEXT NOT NULL,
    salt TEXT NOT NULL, fingerprint TEXT NOT NULL, target_hash TEXT NOT NULL,
    version INTEGER NOT NULL, status TEXT NOT NULL, stop TEXT
  ) STRICT`,
  `CREATE TABLE effects_sms_attempts (
    intent TEXT NOT NULL, attempt TEXT NOT NULL, request_id TEXT NOT NULL UNIQUE,
    predecessor TEXT NOT NULL, payload TEXT, job TEXT, digest TEXT, pickup TEXT, journal TEXT,
    retired_version INTEGER, retired TEXT,
    PRIMARY KEY (intent, attempt), UNIQUE (intent, predecessor)
  ) STRICT`,
  `CREATE TABLE effects_sms_history (
    intent TEXT NOT NULL, version INTEGER NOT NULL, status TEXT NOT NULL, transition TEXT,
    PRIMARY KEY (intent, version)
  ) STRICT`,
] as const;

export const smsRecoveryStep = [
  `CREATE TABLE effects_sms_replacements (
    intent TEXT PRIMARY KEY NOT NULL, predecessor TEXT NOT NULL UNIQUE,
    family TEXT NOT NULL, predecessor_version INTEGER NOT NULL
  ) STRICT`,
  'CREATE INDEX effects_sms_replacement_family ON effects_sms_replacements (family)',
  'ALTER TABLE effects_sms_attempts ADD COLUMN handed_off INTEGER',
  'ALTER TABLE effects_sms_outbox ADD COLUMN cutoff_closed INTEGER',
  `CREATE TABLE effects_sms_held_receipts (
    intent TEXT NOT NULL, attempt TEXT NOT NULL, evidence TEXT NOT NULL, observed_at TEXT NOT NULL,
    PRIMARY KEY (intent, attempt, evidence)
  ) STRICT`,
] as const;

export const smsContinuityStep = [
  'CREATE TABLE effects_sms_seq (seq INTEGER PRIMARY KEY AUTOINCREMENT) STRICT',
  'ALTER TABLE effects_sms_outbox ADD COLUMN continuity_epoch TEXT',
  'ALTER TABLE effects_sms_outbox ADD COLUMN approval_seq INTEGER',
] as const;
export const smsElapsedStep = 'ALTER TABLE effects_sms_outbox ADD COLUMN approval_elapsed_ms INTEGER';
export const smsClosureStep = 'ALTER TABLE effects_sms_outbox ADD COLUMN approval_closure TEXT';

export type SmsTimeContinuity = {
  epoch: string;
  elapsedMs: number;
  // The SQL returns the live counter for this epoch, or no row if the epoch is no longer active.
  elapsedQuery: Write;
  guards: readonly Write[];
};
export type SmsClock = {
  now(): Date;
  // A single wall timestamp read inside the same database snapshot as approvals.
  wallQuery: Write;
  beforeQuery(cutoff: string): Write;
  continuity?: () => SmsTimeContinuity | null | Promise<SmsTimeContinuity | null>;
};
export type SmsSelection = Pick<SmsIntent, 'line' | 'origin' | 'revision'>;
type SmsOriginalBinding = { key: string; line: string };
export type SmsEligibilityResult =
  | { result: 'eligible'; sender: SmsSendingIdentity; to: string; revision: string; guards: readonly Write[]; original?: SmsOriginalBinding }
  | { result: 'revoked'; revocation: SmsSenderRevocation; guards: readonly Write[] }
  | { result: 'refused' | 'unavailable' };
export type SmsEligibility = (selection: SmsSelection, approved: SmsSendingIdentity | null) => Promise<SmsEligibilityResult>;
export type SmsSenderCheckResult =
  | { result: 'eligible'; sender: SmsSendingIdentity; guards: readonly Write[] }
  | { result: 'revoked'; revocation: SmsSenderRevocation; guards: readonly Write[] }
  | { result: 'refused' | 'unavailable' };
export type SmsSenderCheck = (approved: SmsSendingIdentity) => Promise<SmsSenderCheckResult>;
type TrackInstall = <Args extends unknown[], Value>(action: (...args: Args) => Promise<Value>) => (...args: Args) => Promise<Value>;
export type SmsSimulation = {
  // True only for the disposable local simulator. The hosted production
  // adapter sets it false so simulator-only surfaces stay off the Worker.
  localSimulation: boolean;
  check: SmsEligibility;
  checkSender?: SmsSenderCheck;
  clock?: SmsClock;
  // The adapter keeps this install key outside the database across reopen.
  matchKey?: CryptoKey;
  trackInstall?: TrackInstall;
};

const inputText = (meaning: string, required = true, max = 64) => ({ kind: 'text', meaning, required, max } as const);
const SEND: Operation = {
  name: 'text_send', level: 'you', part: 'effects', changes: true, request_id: true,
  meaning: 'Queue one confirmed text on the paired sending line.',
  input: {
    intent: inputText('Stable reviewed intent ID.'), line: inputText('The selected sending line.'),
    phone: inputText('The reviewed paired phone ID.'), sender_binding: inputText('The reviewed sending binding.'),
    to: inputText('The reviewed canonical recipient.', true, 16), revision: inputText('The reviewed selection revision.'),
    origin: { kind: 'choice', meaning: 'Where this text came from.', required: true, choices: ['conversation', 'brief_text', 'call'] },
    thread: inputText('The selected thread, when present.', false, 200), message: inputText('The selected text.', false),
    matter: inputText('The original Brief matter.', false), call: inputText('The selected call.', false),
    text: { ...inputText('The exact reviewed words.', true, SMS_MAX_TEXT_BYTES), min: 0, lines: 'many', keep_space: true },
    attachments: inputText('The ordered PDF attachments as a JSON list, when any.', false, SMS_MAX_ATTACHMENTS_TEXT),
    attempt: inputText('A new attempt ID for an explicit retry.', false),
    retry_of: inputText('The exact closed attempt being retried.', false),
    replaces: inputText('The prior approved intent this new confirmation replaces.', false),
    confirm: { kind: 'yes_no', required: true, meaning: 'The person confirmed this exact text and destination.' },
  },
  results: { accepted: 'The approved intent was recorded.', refused: 'The selection or attempt could not be authorized.',
    unavailable: 'Text sending is unavailable.', text_too_large: 'The reviewed text exceeds the UTF-8 byte limit.',
    attachments_refused: 'An attachment is not an allowed PDF, or the set is over its count or size limit.' },
  refusals: ['refused', 'text_too_large', 'attachments_refused'],
  not_kept: ['unavailable'],
};
export { SEND as smsSendOperation };
const READ_BASE = { level: 'you', part: 'effects', changes: false, request_id: false,
  input: { intent: inputText('Stable intent ID.') } } as const;
const STATUS: Operation = {
  ...READ_BASE, name: 'text_send_status', bookkeeping: true,
  meaning: 'Read the saved status of an approved text.',
  results: { found: 'The saved status was read.', not_found: 'No approved text matched.' },
};
const ORIGIN: Operation = {
  ...READ_BASE, name: 'text_send_origin', meaning: 'Return to the saved origin of an approved text.',
  results: { found: 'The approved origin was read.', not_found: 'No approved text matched.' },
};
const ATTEMPT_STATUS: Operation = {
  ...READ_BASE, name: 'text_send_attempt_status', meaning: 'Read receipt evidence for a handed-off text attempt.',
  input: { ...READ_BASE.input, attempt: inputText('Exact attempt ID. Omit for the latest handed-off attempt.', false) },
  results: { found: 'The handed-off attempt was read.', not_found: 'No handed-off attempt matched.' },
};
const CANCEL: Operation = {
  name: 'text_send_cancel', level: 'you', part: 'effects', changes: true, request_id: true,
  meaning: 'Cancel one approved text the paired phone has not claimed.',
  input: { intent: inputText('Stable intent ID.') },
  results: { cancelled: 'The unclaimed text was cancelled. The phone cannot pick it up.',
    found: 'The saved text status was read.', not_found: 'No approved text matched.',
    unavailable: 'Text sending is unavailable.' },
  not_kept: ['unavailable'],
};
export const smsOperations: readonly Operation[] = [SEND, STATUS, ORIGIN, ATTEMPT_STATUS, CANCEL];

type IntentRow = {
  intent: string; acceptance: string; selection: string; salt: string; fingerprint: string; target_hash: string;
  version: number; status: string; stop: string | null; cutoff_closed: number | null; approval_closure: string | null;
  continuity_epoch: string | null; approval_seq: number | null; approval_elapsed_ms: number | null;
};
type AttemptRow = {
  intent: string; attempt: string; request_id: string; predecessor: string; payload: string | null;
  job: string | null; digest: string | null; pickup: string | null; journal: string | null;
  retired_version: number | null; retired: string | null; handed_off: number | null;
};
type RetryDecision = { attempt: string; retry_of: string; has_payload: 0 | 1; replaced: 0 | 1 };
type Snapshot = { row: IntentRow; fence: SmsAdoptionFence; status: SmsStatus; selection: SmsSelection; original?: SmsOriginalBinding;
  hold: { intent: string; handed_off: boolean } | null; retry: RetryDecision | null; replacedBy: string | null;
  hasPayload: boolean; hasFamilyPayload: boolean;
  requestedAttempt: AttemptRow | undefined; hasHeldEvidence: boolean; hasPendingProjection: boolean; committedHold: boolean };
type Problem = 'refused' | 'unavailable' | 'changed_since' | 'not_found' | 'too_many_parts';
type Result<T> = { result: 'ok'; value: T } | { result: Problem };
type SettleResult = Result<SmsStatus> | { result: 'changed_since'; retained: true };
type SenderStanding = Result<readonly Write[]> | { result: 'revoked'; guards: readonly Write[] };
type Closed = Extract<SmsStatus, { state: 'not_sent' }>;
type ReceiptStatus = Extract<SmsStatus, { receipt: SmsReceipt; conflict: null }>;
type HistoryEntry = { status: SmsStatus; transition: SmsStatusTransition | null };
export type SmsPendingCursor = { accepted_at: string; intent: string };
export type SmsPendingOptions = { sweep?: number };
export const SMS_SWEEP_DEFAULT = 8;
export const SMS_SWEEP_MAX = 16;
type PendingJob = SmsPendingCursor & { attempt: string };

function sweepLimit(limit?: number): number | null {
  if (limit === undefined) return SMS_SWEEP_DEFAULT;
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 0) return null;
  return Math.min(limit, SMS_SWEEP_MAX);
}

const ok = <T,>(value: T): Result<T> => ({ result: 'ok', value });
const no = (result: Problem): { result: Problem } => ({ result });
const CONDITIONAL_OUTCOME = Symbol.for('diligent.operations.conditionalOutcome');
const KEPT_REPLAY = Symbol.for('diligent.operations.keptReplay');
const KEPT_FINGERPRINT = Symbol.for('diligent.operations.keptFingerprint');
const retryCapable = (state: SmsStatus['state']) =>
  state === 'queued' || state === 'sending' || state === 'unknown' || state === 'not_sent';
const encode = JSON.stringify;
const read = <T,>(value: string): T => JSON.parse(value);
function statement(sql: string, ...values: Write['values']): Write { return { sql, values }; }

const familyOf = (intent: string) => `COALESCE((SELECT family FROM effects_sms_replacements WHERE intent = ${intent}), ${intent})`;
const conflictStatus = "json_extract(h.status, '$.state') = 'conflict'";
const heldProjection = `EXISTS (
  SELECT 1 FROM effects_sms_held_receipts e WHERE e.intent = h.intent AND json_type(e.evidence, '$.pending_projection') = 'object'
)`;
const holdEvidence = (includePending: boolean) => includePending ? `(${conflictStatus} OR ${heldProjection})` : conflictStatus;
const originalKey = "json_extract(h.selection, '$.original.key')";
const originalLine = "json_extract(h.selection, '$.original.line')";
const noOriginalHold = `SELECT 1 WHERE NOT EXISTS (
  SELECT 1 FROM effects_sms_outbox h WHERE ${originalKey} = ? AND ${originalLine} = ? AND ${holdEvidence(true)}
)`;
const blockingIntent = (intent: string, includePending = true) => `(SELECT h.intent FROM effects_sms_outbox h
  LEFT JOIN effects_sms_replacements r ON r.intent = h.intent
  WHERE (COALESCE(r.family, h.intent) = ${familyOf(intent)} OR
    (${originalKey}, ${originalLine}) = (SELECT json_extract(selection, '$.original.key'),
      json_extract(selection, '$.original.line') FROM effects_sms_outbox WHERE intent = ${intent}))
    AND ${holdEvidence(includePending)}
  ORDER BY ${conflictStatus} DESC, h.intent LIMIT 1)`;
const activeDecision = `o.cutoff_closed IS NULL AND o.stop IS NULL AND a.pickup IS NULL AND ${blockingIntent('o.intent')} IS NULL
  AND NOT EXISTS (SELECT 1 FROM effects_sms_replacements WHERE predecessor = o.intent)
  AND a.predecessor = CASE json_extract(o.status, '$.state')
    WHEN 'queued' THEN '' WHEN 'not_sent' THEN json_extract(o.status, '$.pickup.attempt') END`;
const heldEvidence = 'SELECT 1 FROM effects_sms_held_receipts WHERE intent = ? AND attempt = ? LIMIT 1';
const liveRetry = `SELECT 1 FROM effects_sms_attempts WHERE intent = ? AND predecessor = ?
  AND pickup IS NULL AND (payload IS NOT NULL OR job IS NOT NULL)`;

function receiptEvidence({ intent, line, phone, attempt, parts }: SmsReceipt): SmsReceiptEvidence {
  if (parts === 'not_submitted') return { intent, line, phone, attempt, parts };
  const copy = ({ index, send, delivery }: typeof parts[number]): typeof parts[number] =>
    send === 'not_sent' ? { index, send, delivery: false } : { index, send, delivery };
  return { intent, line, phone, attempt, parts: [copy(parts[0]), ...parts.slice(1).map(copy)] };
}

function observationFloor(at: string, ...times: string[]): string {
  return times.reduce((latest, time) => time > latest ? time : latest, at);
}

async function hash(value: unknown): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(encode(value))));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function selectedInput(input: Record<string, unknown>, attachments: readonly SmsFile[] = []): SmsIntent | null {
  const { intent: id, to, line, phone, sender_binding, text, revision, thread, message, matter, call } = input;
  const kind = input.origin;
  let origin: unknown;
  if (kind === 'conversation' && matter === undefined && call === undefined) {
    origin = thread === undefined ? { kind, message } : message === undefined ? { kind, thread } : null;
  } else if (kind === 'brief_text' && call === undefined) {
    origin = { kind, matter, message, thread: thread ?? null };
  } else if (kind === 'call' && thread === undefined && message === undefined) {
    origin = matter === undefined ? { kind, call } : { kind, matter, call };
  }
  const intent = { id, to, line, phone, sender_binding, text, revision, origin,
    ...(attachments.length === 0 ? {} : { attachments }) };
  return isSmsIntent(intent) ? intent : null;
}

// The ordered files an approval carries, or null when the JSON is not a set
// of allowed PDFs. Absent means words alone.
function attachmentsOf(value: unknown): readonly SmsFile[] | null {
  if (value === undefined) {
    return [];
  }
  if (typeof value !== 'string') {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(value);
    if (!areSmsFiles(parsed)) {
      return null;
    }
    // One fixed member order, so the job's saved JSON and the phone's digest of
    // it agree whatever order the approval named the fields in.
    return parsed.map(({ name, mime, size, digest, data }) => ({ name, mime, size, digest, data }));
  } catch {
    return null;
  }
}

function answer(result: string, status?: SmsStatus): Answer {
  const descriptions: Record<string, string> = {
    accepted: 'The approved text intent was recorded.', found: 'The saved text status was read.',
    cancelled: 'The unclaimed text was cancelled. The phone cannot pick it up.',
    not_found: 'No approved text matched.', refused: 'The text selection or attempt could not be authorized.',
    unavailable: 'Text sending is unavailable.', changed_since: 'The approved text changed first.',
    invalid_input: 'The text approval is incomplete or invalid.', not_allowed: 'This operation requires the person.',
    request_id_reused: 'This request or intent has a different approval.',
    attachments_refused: 'An attachment is not an allowed PDF, or the set is over its count or size limit.',
  };
  return status === undefined ? { result, description: descriptions[result] } : { result, description: descriptions[result], status };
}

// Per-database observed-cutoff fence shared across all Store handles and outboxes
// opened on the same live database handle, while isolating restarted databases.
// Individual unresolved salts stay bounded at 256 entries; if capacity fills while
// cutoffs remain unresolved, evicted entries advance a strictly bounded Pareto
// frontier of `(r: maxApprovalSeq, e: approvalElapsed)` pairs (`<= 32` entries) backed by
// durable AUTOINCREMENT `effects_sms_seq`, so evicted unresolved cutoffs fail closed
// without ever affecting fresh approvals created afterward (which have higher seq).
const OBSERVED_CUTOFF_CAP = 256;
const OVERFLOW_FLOOR_CAP = 32;
type CutoffEntry = { seq: number; closure: SmsApprovalClosure; approvalElapsed: number };
type OverflowFloor = { r: number; e: number };
type InstallCutoffState = { entries: Map<string, CutoffEntry>; overflowFloors: OverflowFloor[] };
export type SmsCutoffCheckpoint = {
  entries: [string, CutoffEntry][];
  overflowFloors: OverflowFloor[];
};
const installCutoffs = new WeakMap<object, InstallCutoffState>();
function cutoffStateFor(store: Store): InstallCutoffState {
  const scope = storeScope(store);
  let state = installCutoffs.get(scope);
  if (!state) {
    state = { entries: new Map(), overflowFloors: [] };
    installCutoffs.set(scope, state);
  }
  return state;
}

// The trusted local host restores this once, before opening the outbox in a fresh
// store scope. Only a checkpoint from a clean stop in the same epoch is usable.
export function restoreSmsCutoffs(store: Store, checkpoint: SmsCutoffCheckpoint): void {
  const scope = storeScope(store);
  if (installCutoffs.has(scope) || checkpoint.entries.length > OBSERVED_CUTOFF_CAP ||
      checkpoint.overflowFloors.length > OVERFLOW_FLOOR_CAP) {
    throw new Error('Invalid SMS cutoff checkpoint.');
  }
  installCutoffs.set(scope, { entries: new Map(checkpoint.entries), overflowFloors: checkpoint.overflowFloors });
}
function addOverflowFloor(floors: OverflowFloor[], r: number, e: number): void {
  for (const f of floors) {
    if (r <= f.r && e <= f.e) return;
  }
  for (let i = floors.length - 1; i >= 0; i--) {
    if (floors[i].r <= r && floors[i].e <= e) floors.splice(i, 1);
  }
  let pos = 0;
  while (pos < floors.length && floors[pos].r < r) pos++;
  floors.splice(pos, 0, { r, e });
  while (floors.length > OVERFLOW_FLOOR_CAP) {
    let bestIdx = 0;
    let bestGap = Infinity;
    for (let i = 0; i + 1 < floors.length; i++) {
      const gap = floors[i + 1].r - floors[i].r;
      if (gap < bestGap) {
        bestGap = gap;
        bestIdx = i;
      }
    }
    floors.splice(bestIdx, 2, { r: floors[bestIdx + 1].r, e: floors[bestIdx].e });
  }
}

export function smsOutbox(store: Store, simulation?: SmsSimulation) {
  const enabled = simulation !== undefined && typeof simulation.localSimulation === 'boolean' &&
    typeof simulation.check === 'function';
  const track: TrackInstall = simulation?.trackInstall ?? ((action) => action);
  const now = () => (simulation?.clock?.now() ?? new Date()).toISOString();
  const beforeQuery = (cutoff: string) => simulation?.clock?.beforeQuery(cutoff) ??
    statement("SELECT 1 WHERE strftime('%Y-%m-%dT%H:%M:%fZ', 'now') < ?", cutoff);
  const notBefore = (earliest: string) => {
    const lower = beforeQuery(earliest);
    return stillTrue(`SELECT 1 WHERE NOT EXISTS (${lower.sql})`, lower.values);
  };
  const wallReading = () => simulation?.clock?.wallQuery ??
    statement("SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now')");

  // Read the requested attempt with the projection so retirement cannot split the view.
  // An older conflict can show an earlier pickup than the waiting retry's predecessor.
  const snapshotSql = `
      SELECT o.*, h.intent AS blocking_intent, a.handed_off, ${conflictStatus} AS committed_hold,
        (SELECT r.intent FROM effects_sms_replacements r WHERE r.predecessor = o.intent) AS replaced_by,
        EXISTS (SELECT 1 FROM effects_sms_attempts p WHERE p.intent = o.intent
          AND (p.payload IS NOT NULL OR p.job IS NOT NULL)) AS has_payload,
        EXISTS (SELECT 1 FROM effects_sms_attempts p WHERE ${familyOf('p.intent')} = ${familyOf('o.intent')}
          AND (p.payload IS NOT NULL OR p.job IS NOT NULL)) AS has_family_payload,
        (SELECT json_object('attempt', r.attempt, 'retry_of', r.predecessor,
          'has_payload', r.payload IS NOT NULL OR r.job IS NOT NULL,
          'replaced', EXISTS (SELECT 1 FROM effects_sms_replacements WHERE predecessor = o.intent))
          FROM effects_sms_attempts r WHERE r.intent = o.intent AND r.pickup IS NULL AND r.predecessor <> ''
            AND (r.predecessor = a.attempt OR json_extract(o.status, '$.state') = 'conflict')) AS retry,
        CASE WHEN wanted.attempt IS NOT NULL THEN json_object(
          'intent', wanted.intent, 'attempt', wanted.attempt, 'request_id', wanted.request_id,
          'predecessor', wanted.predecessor, 'payload', wanted.payload, 'job', wanted.job, 'digest', wanted.digest,
          'pickup', wanted.pickup, 'journal', wanted.journal, 'retired_version', wanted.retired_version,
          'retired', wanted.retired, 'handed_off', wanted.handed_off) END AS requested_attempt,
        EXISTS (SELECT 1 FROM effects_sms_held_receipts
          WHERE intent = wanted.intent AND attempt = wanted.attempt) AS has_held_evidence,
        EXISTS (SELECT 1 FROM effects_sms_held_receipts
          WHERE intent = wanted.intent AND attempt = wanted.attempt
            AND json_type(evidence, '$.pending_projection') = 'object') AS has_pending_projection
      FROM effects_sms_outbox o LEFT JOIN effects_sms_attempts a ON a.intent = o.intent
        AND a.attempt = json_extract(o.status, '$.pickup.attempt')
      LEFT JOIN effects_sms_outbox h ON h.intent = ${blockingIntent('o.intent')}
      LEFT JOIN effects_sms_attempts wanted ON wanted.intent = o.intent AND wanted.attempt = ?
      WHERE o.intent = ?`;

  async function snapshot(id: string, key?: string): Promise<Snapshot | null> {
    const [row] = await store.rows<IntentRow & { blocking_intent: string | null; handed_off: number | null; retry: string | null;
      replaced_by: string | null; has_payload: number; has_family_payload: number;
      requested_attempt: string | null; has_held_evidence: number; has_pending_projection: number; committed_hold: number | null }>(
      snapshotSql, key ?? null, id);
    if (!row) return null;
    const status = read<SmsStatus>(row.status);
    if (!isSmsStatus(status) || status.intent !== id || status.version !== row.version) throw new Error('Invalid SMS status.');
    const { original, ...selection } = read<SmsSelection & { original?: SmsOriginalBinding }>(row.selection);
    return { row, fence: { ...read<SmsAcceptance>(row.acceptance), stop: row.stop === null ? null : read(row.stop) },
      status, selection, original, retry: row.retry === null ? null : read(row.retry),
      replacedBy: row.replaced_by, hasPayload: row.has_payload === 1, hasFamilyPayload: row.has_family_payload === 1,
      requestedAttempt: row.requested_attempt === null ? undefined : read(row.requested_attempt),
      hasHeldEvidence: row.has_held_evidence === 1, hasPendingProjection: row.has_pending_projection === 1,
      committedHold: row.committed_hold === 1,
      hold: row.blocking_intent === null ? null : { intent: row.blocking_intent, handed_off: row.handed_off === 1 } };
  }

  async function attempt(id: string, key: string): Promise<AttemptRow | undefined> {
    return (await store.rows<AttemptRow>('SELECT * FROM effects_sms_attempts WHERE intent = ? AND attempt = ?', id, key))[0];
  }

  async function checked(selection: SmsSelection, approved: SmsSendingIdentity | null): Promise<SmsEligibilityResult> {
    if (!enabled || !simulation?.check) return { result: 'unavailable' };
    try {
      const result = await simulation.check(selection, approved);
      return (result.result === 'eligible' || result.result === 'revoked') && result.guards.length === 0 ?
        { result: 'unavailable' } : result;
    } catch {
      return { result: 'unavailable' };
    }
  }

  async function matches(s: Snapshot, eligible: Extract<SmsEligibilityResult, { result: 'eligible' }>): Promise<boolean> {
    return matchesSmsSendingIdentity(s.fence, eligible.sender) && eligible.revision === s.selection.revision &&
      await matchOf('recipient', [s.row.salt, eligible.to], s.row.target_hash) === s.row.target_hash;
  }

  async function protectedMatch(domain: string, value: unknown): Promise<string | null> {
    const key = simulation?.matchKey;
    if (key === undefined) return null;
    try {
      const bytes = new TextEncoder().encode(encode(['sms-v1', domain, value]));
      const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, bytes));
      return 'sms-v1:' + Array.from(mac, (byte) => byte.toString(16).padStart(2, '0')).join('');
    } catch {
      return null;
    }
  }

  function matchOf(domain: string, value: unknown, stored?: string): Promise<string | null> {
    return stored !== undefined && /^[0-9a-f]{64}$/.test(stored) ? hash(value) : protectedMatch(domain, value);
  }

  function reservationProof({ intent, attempt, phone, digest }: SmsJobAck): Promise<string | null> {
    return protectedMatch('reservation', [intent, attempt, phone, digest]);
  }

  async function matchesReservation(stored: string, ack: SmsJobAck): Promise<boolean> {
    return /^[0-9a-f]{64}$/.test(stored) ? stored === ack.digest : stored === await reservationProof(ack);
  }

  function statusGuard(s: Snapshot): Write {
    return stillTrue('SELECT 1 FROM effects_sms_outbox WHERE intent = ? AND version = ? AND stop IS ?',
      [s.row.intent, s.row.version, s.row.stop]);
  }

  function attemptGuard(a: AttemptRow): Write {
    return stillTrue(`SELECT 1 FROM effects_sms_attempts WHERE intent = ? AND attempt = ? AND request_id = ?
      AND predecessor = ? AND payload IS ? AND job IS ? AND digest IS ? AND pickup IS ? AND journal IS ?
      AND retired_version IS ? AND retired IS ? AND handed_off IS ?`,
    [a.intent, a.attempt, a.request_id, a.predecessor, a.payload, a.job, a.digest, a.pickup, a.journal,
      a.retired_version, a.retired, a.handed_off]);
  }

  const noHold = `SELECT 1 FROM effects_sms_outbox o WHERE o.intent = ? AND ${blockingIntent('o.intent')} IS NULL`;
  const noCommittedHold = `SELECT 1 FROM effects_sms_outbox o WHERE o.intent = ? AND ${blockingIntent('o.intent', false)} IS NULL`;
  const cutoffOpen = (s: Snapshot) => stillTrueBeforeLand(
    'SELECT 1 FROM effects_sms_outbox WHERE intent = ? AND cutoff_closed IS NULL',
    [s.row.intent],
    () => !hasObservedCutoff(s.row),
  );
  function elapsedDeadline(row: Pick<IntentRow, 'approval_elapsed_ms'>): number | null {
    return row.approval_elapsed_ms === null ? null : row.approval_elapsed_ms + SMS_PICKUP_WINDOW_MS;
  }
  function continuityGuard(s: Snapshot, cont: SmsTimeContinuity): Write[] {
    return [
      ...cont.guards,
      stillTrue('SELECT 1 FROM effects_sms_outbox WHERE intent = ? AND continuity_epoch = ? AND approval_elapsed_ms = ?',
        [s.row.intent, cont.epoch, s.row.approval_elapsed_ms]),
    ];
  }
  const validWrite = (w: unknown): w is Write =>
    isRecord(w) && typeof w.sql === 'string' && w.sql.trim().length > 0 && Array.isArray(w.values);
  async function verifiedContinuity(): Promise<SmsTimeContinuity | null> {
    if (!enabled || !simulation?.clock?.continuity) return null;
    try {
      const proof = await simulation.clock.continuity();
      if (!proof || !isId(proof.epoch) ||
          !Number.isSafeInteger(proof.elapsedMs) || proof.elapsedMs < 0 ||
          proof.elapsedMs > Number.MAX_SAFE_INTEGER - SMS_PICKUP_WINDOW_MS || !validWrite(proof.elapsedQuery) ||
          !Array.isArray(proof.guards) || proof.guards.length === 0 ||
          !proof.guards.every(validWrite)) {
        return null;
      }
      return proof;
    } catch {
      return null;
    }
  }
  function closureReason(row: Pick<IntentRow, 'continuity_epoch' | 'approval_elapsed_ms'>, cont: SmsTimeContinuity | null):
    SmsApprovalClosure['reason'] | undefined {
    if (cont === null || row.continuity_epoch !== cont.epoch ||
        row.approval_elapsed_ms === null || cont.elapsedMs < row.approval_elapsed_ms) return 'time_unverified';
    return cont.elapsedMs >= row.approval_elapsed_ms + SMS_PICKUP_WINDOW_MS ? 'elapsed' : undefined;
  }

  function beforeCutoffFor(s: Snapshot, cont: SmsTimeContinuity): Write {
    return statement(`SELECT 1 WHERE (${cont.elapsedQuery.sql}) BETWEEN ? AND ?`,
      ...cont.elapsedQuery.values, s.row.approval_elapsed_ms!, elapsedDeadline(s.row)! - 1);
  }

  function windowQueryFor(earliest: string, s: Snapshot, cont: SmsTimeContinuity): Write {
    const lower = beforeQuery(earliest);
    const upper = beforeCutoffFor(s, cont);
    return statement(`SELECT 1 WHERE NOT EXISTS (${lower.sql}) AND EXISTS (${upper.sql})`,
      ...lower.values, ...upper.values);
  }

  // A closure is decided from the install's measured clock and stamped by its wall clock.
  // A missing or regressed counter cannot supply a measured timeout.
  function closureQuery(s: Snapshot, cont: SmsTimeContinuity | null, observed?: SmsApprovalClosure): Write {
    if (observed !== undefined) return statement('SELECT ? AS closure', encode(observed));
    const wall = wallReading();
    if (cont === null || s.row.continuity_epoch !== cont.epoch || s.row.approval_elapsed_ms === null) {
      return statement(`SELECT json_object('reason', 'time_unverified', 'at', (${wall.sql})) AS closure`, ...wall.values);
    }
    return statement(`WITH measured AS MATERIALIZED (
        SELECT (${cont.elapsedQuery.sql}) AS elapsed, (${wall.sql}) AS at
      ) SELECT CASE
        WHEN elapsed IS NULL OR elapsed < ? THEN json_object('reason', 'time_unverified', 'at', at)
        WHEN elapsed >= ? THEN json_object('reason', 'elapsed', 'at', at)
      END AS closure FROM measured`,
    ...cont.elapsedQuery.values, ...wall.values, s.row.approval_elapsed_ms, elapsedDeadline(s.row)!);
  }
  const unopposed = `${noHold} AND NOT EXISTS (SELECT 1 FROM effects_sms_replacements WHERE predecessor = o.intent)`;
  const unopposedGuard = (id: string) => stillTrue(unopposed, [id]);
  const mayProceed = async (id: string) => (await store.rows(unopposed, id)).length > 0;

  function historyWrite(status: SmsStatus, transition?: SmsStatusTransition): Write {
    return statement('INSERT INTO effects_sms_history VALUES (?, ?, ?, ?)',
      status.intent, status.version, encode(status), transition === undefined ? null : encode(transition));
  }

  function closeCutoffAtCommit(s: Snapshot, observed: SmsApprovalClosure | undefined, cont: SmsTimeContinuity | null,
    beforeEarliest?: Write): Write {
    const decision = closureQuery(s, cont, observed);
    if (beforeEarliest !== undefined) {
      // Sample the lower chronology bound with the upper elapsed bound.
      // A live window with an early timestamp must roll back the whole landing.
      return statement(`WITH approval_decision AS MATERIALIZED (${decision.sql})
        UPDATE effects_sms_outbox
        SET cutoff_closed = CASE WHEN (SELECT closure FROM approval_decision) IS NOT NULL THEN 1 END,
            approval_closure = (SELECT closure FROM approval_decision),
            version = CASE WHEN (SELECT closure FROM approval_decision) IS NULL AND EXISTS (${beforeEarliest.sql})
              THEN NULL ELSE version END
        WHERE intent = ? AND cutoff_closed IS NULL`,
      ...decision.values, ...beforeEarliest.values, s.row.intent);
    }
    return statement(`WITH observed AS MATERIALIZED (${decision.sql})
      UPDATE effects_sms_outbox SET cutoff_closed = 1, approval_closure = (SELECT closure FROM observed)
      WHERE intent = ? AND cutoff_closed IS NULL AND (SELECT closure FROM observed) IS NOT NULL`,
    ...decision.values, s.row.intent);
  }

  const expiredProjection = `json_set(status, '$.at', json_extract(approval_closure, '$.at'),
    '$.state', CASE json_extract(approval_closure, '$.reason') WHEN 'elapsed' THEN 'expired' ELSE 'confirmation_needed' END,
    '$.approval_closure', json(approval_closure), '$.version', version + 1)`;

  function expireAtCutoffWrites(s: Snapshot, cont: SmsTimeContinuity | null, beforeEarliest: Write): Write[] {
    const writes = [closeCutoffAtCommit(s, undefined, cont, beforeEarliest)];
    if (s.status.state === 'queued') {
      writes.push(
        statement(`UPDATE effects_sms_outbox SET status = ${expiredProjection}, version = version + 1
          WHERE intent = ? AND version = ? AND cutoff_closed = 1 AND approval_closure IS NOT NULL`, s.row.intent, s.row.version),
        statement(`INSERT INTO effects_sms_history SELECT intent, version, status, NULL FROM effects_sms_outbox
          WHERE intent = ? AND version = ? AND cutoff_closed = 1`, s.row.intent, s.row.version + 1),
      );
    }
    writes.push(statement(`UPDATE effects_sms_attempts SET payload = NULL, job = NULL
      WHERE intent = ? AND EXISTS (SELECT 1 FROM effects_sms_outbox WHERE intent = ? AND cutoff_closed = 1)`,
    s.row.intent, s.row.intent));
    return writes;
  }

  function expiryCommittedCheck(s: Snapshot): { sql: string; values: Write['values'] } {
    const projection = s.status.state === 'queued'
      ? `o.version = ? AND json_extract(o.status, '$.state') IN ('expired', 'confirmation_needed')
         AND json_extract(o.status, '$.at') = json_extract(o.approval_closure, '$.at')
         AND EXISTS (SELECT 1 FROM effects_sms_history h WHERE h.intent = o.intent AND h.version = o.version AND h.status = o.status)`
      : 'o.version = ? AND o.status = ?';
    return {
      sql: `(o.cutoff_closed = 1 AND o.approval_closure IS NOT NULL AND ${projection}
        AND NOT EXISTS (SELECT 1 FROM effects_sms_attempts p WHERE p.intent = o.intent AND (p.payload IS NOT NULL OR p.job IS NOT NULL)))`,
      values: s.status.state === 'queued' ? [s.row.version + 1] : [s.row.version, s.row.status],
    };
  }

  function viewWrites(s: Snapshot, status: SmsStatus, transition?: SmsStatusTransition,
    observed?: SmsApprovalClosure, cont: SmsTimeContinuity | null = null): Write[] {
    const writes = [statusGuard(s),
      statement('UPDATE effects_sms_outbox SET status = ?, version = ?, stop = ? WHERE intent = ?',
        encode(status), status.version, s.row.stop, status.intent),
      historyWrite(status, transition)];
    if (retryCapable(status.state)) writes.push(closeCutoffAtCommit(s, observed, cont));
    return writes;
  }

  function scrub(id: string): Write {
    return statement('UPDATE effects_sms_attempts SET payload = NULL, job = NULL WHERE intent = ?', id);
  }

  function scrubFamily(id: string): Write {
    return statement(`UPDATE effects_sms_attempts AS a SET payload = NULL, job = NULL
      WHERE ${familyOf('a.intent')} = ${familyOf('?1')}
        AND (a.payload IS NOT NULL OR a.job IS NOT NULL)`, id);
  }

  function cutoffStateChanged(a: Snapshot, b: Snapshot): boolean {
    return a.row.version !== b.row.version || a.row.stop !== b.row.stop || a.row.cutoff_closed !== b.row.cutoff_closed ||
      (a.hold?.intent ?? null) !== (b.hold?.intent ?? null) || a.replacedBy !== b.replacedBy ||
      a.hasPayload !== b.hasPayload || a.hasFamilyPayload !== b.hasFamilyPayload;
  }

  const seqOf = (row: Pick<IntentRow, 'approval_seq'>) => row.approval_seq ?? 0;
  const cutoffState = cutoffStateFor(store);
  function overflowAt(seq: number): number | null {
    for (const f of cutoffState.overflowFloors) {
      if (seq <= f.r) return f.e;
    }
    return null;
  }
  type ApprovalClock = Pick<IntentRow, 'salt' | 'approval_seq' | 'continuity_epoch' | 'approval_elapsed_ms'>;
  function coveredByOverflow(row: ApprovalClock): boolean {
    const floor = overflowAt(seqOf(row));
    return floor !== null && floor >= (row.approval_elapsed_ms ?? 0);
  }

  function hasObservedCutoff(row: ApprovalClock): boolean {
    return cutoffState.entries.has(row.salt) || coveredByOverflow(row);
  }

  function rememberCutoff(row: ApprovalClock, closure: SmsApprovalClosure): void {
    const { salt } = row;
    if (cutoffState.entries.has(salt)) return;
    const entry = { seq: seqOf(row), closure, approvalElapsed: row.approval_elapsed_ms ?? 0 };
    const spill = (evicted: CutoffEntry) => {
      // Verified elapsed timeout can be re-established by the monotonic clock.
      if (evicted.closure.reason === 'time_unverified') addOverflowFloor(cutoffState.overflowFloors, evicted.seq, evicted.approvalElapsed);
    };
    if (cutoffState.entries.size >= OBSERVED_CUTOFF_CAP) {
      let oldest: [string, CutoffEntry] | undefined;
      for (const entry of cutoffState.entries) {
        if (oldest === undefined || entry[1].approvalElapsed < oldest[1].approvalElapsed ||
            entry[1].approvalElapsed === oldest[1].approvalElapsed && entry[1].seq < oldest[1].seq) oldest = entry;
      }
      if (oldest !== undefined) {
        const [key, evicted] = oldest;
        if (entry.approvalElapsed < evicted.approvalElapsed ||
            entry.approvalElapsed === evicted.approvalElapsed && entry.seq <= evicted.seq) {
          spill(entry);
          return;
        }
        cutoffState.entries.delete(key);
        spill(evicted);
      }
    }
    cutoffState.entries.set(salt, entry);
  }

  function clearCutoff(salt: string): void {
    cutoffState.entries.delete(salt);
  }

  function observedClosure(row: ApprovalClock, cont: SmsTimeContinuity | null, at: string): SmsApprovalClosure | undefined {
    const saved = cutoffState.entries.get(row.salt)?.closure;
    if (saved !== undefined) return saved;
    const reason = closureReason(row, cont);
    if (reason !== undefined) return { reason, at };
    return coveredByOverflow(row) ? { reason: 'time_unverified', at } : undefined;
  }

  function rememberedCutoffJson(): string | null {
    return cutoffState.entries.size > 0 ? encode([...cutoffState.entries.keys()]) : null;
  }

  function overflowFloorsJson(): string | null {
    return cutoffState.overflowFloors.length > 0 ? encode(cutoffState.overflowFloors) : null;
  }

  function observeSnapshotCutoff(s: Snapshot, cont: SmsTimeContinuity | null, at = now()): SmsApprovalClosure | undefined {
    if (s.hold !== null || s.replacedBy !== null || !retryCapable(s.status.state) || s.row.cutoff_closed !== null) {
      clearCutoff(s.row.salt);
      return undefined;
    }
    const observation = observedClosure(s.row, cont, at);
    if (observation !== undefined) rememberCutoff(s.row, observation);
    return observation;
  }

  async function expiry(initial: Snapshot, observed: SmsApprovalClosure | undefined, sweepThrough?: number):
    Promise<Result<SmsStatus> & { landed?: boolean }> {
    let s = initial;
    for (let pass = 0; pass < 4; pass++) {
      let next = s.status;
      const scope = sweepThrough === undefined ? [] : [stillTrue(
        'SELECT 1 FROM effects_sms_outbox WHERE intent = ? AND COALESCE(approval_seq, 0) <= ?', [s.row.intent, sweepThrough])];
      const open = s.row.cutoff_closed === null && s.replacedBy === null && retryCapable(s.status.state);
      const close = observed !== undefined && open;
      const cutoffGuard = () => stillTrue(
        'SELECT 1 FROM effects_sms_outbox WHERE intent = ? AND cutoff_closed IS NULL', [s.row.intent]);
      let landed: 'landed' | 'clash';
      if (s.hold !== null) {
        const sweeping = sweepThrough !== undefined;
        if (!(sweeping ? s.hasPayload : s.hasFamilyPayload)) return { ...ok(s.status), landed: false };
        const inScope = sweeping ? 'a.intent = ?' : `${familyOf('a.intent')} = ${familyOf('?1')}`;
        const hasPayload = stillTrue(`SELECT 1 FROM effects_sms_attempts a WHERE ${inScope}
          AND (a.payload IS NOT NULL OR a.job IS NOT NULL)`, [s.row.intent]);
        landed = await store.land([...scope, hasPayload, sweeping ? scrub(s.row.intent) : scrubFamily(s.row.intent)]);
      } else if (close && s.status.state === 'queued') {
        next = { ...s.status, at: observed.at, approval_closure: observed,
          state: observed.reason === 'elapsed' ? 'expired' : 'confirmation_needed', version: s.status.version + 1 };
        landed = await store.land([...scope, statusGuard(s), stillTrue(noHold, [s.row.intent]), cutoffGuard(),
          statement(`UPDATE effects_sms_outbox SET status = ?, version = ?, stop = ?, cutoff_closed = 1,
            approval_closure = ? WHERE intent = ?`,
          encode(next), next.version, s.row.stop, encode(observed), s.row.intent), historyWrite(next), scrub(s.row.intent)]);
      } else if (close || s.row.cutoff_closed !== null && s.hasPayload) {
        const closeRetry = close ? [stillTrue(noHold, [s.row.intent]), cutoffGuard(), closeCutoffAtCommit(s, observed, null)] : [];
        landed = await store.land([...scope, statusGuard(s), ...closeRetry, scrub(s.row.intent)]);
      } else {
        clearCutoff(s.row.salt);
        return { ...ok(s.status), landed: false };
      }
      if (landed === 'landed') {
        clearCutoff(s.row.salt);
        return { ...ok(next), landed: true };
      }
      const refreshed = await snapshot(s.row.intent);
      if (!refreshed || !cutoffStateChanged(s, refreshed)) return no('changed_since');
      s = refreshed;
    }
    return no('changed_since');
  }

  async function closeExpiredIfObserved(s: Snapshot, observed: SmsApprovalClosure | undefined): Promise<'ok' | 'clash'> {
    if (s.hold !== null || s.replacedBy !== null || observed === undefined && s.row.cutoff_closed === null) return 'ok';
    const res = await expiry(s, observed);
    return res.result === 'ok' ? 'ok' : 'clash';
  }

  async function closeExpiredOnReplay(call: Call, kept: Answer): Promise<'ok' | 'clash'> {
    if (!enabled || call.caller.kind !== 'you' || kept.result !== 'accepted') return 'ok';
    const checkedInput = checkInput(SEND, call.input);
    if (!checkedInput.ok) return 'ok';
    const attachments = attachmentsOf(checkedInput.input.attachments);
    if (attachments === null) return 'ok';
    const intent = selectedInput(checkedInput.input, attachments);
    if (!intent) return 'ok';
    const s = await snapshot(intent.id);
    if (!s) return 'ok';
    return closeExpiredIfObserved(s, observeSnapshotCutoff(s, await verifiedContinuity()));
  }

  // A simultaneous timely pickup can win before closure. Its exact result remains recoverable.
  async function closeUncollectedPickup(id: string, key: string, observed: SmsApprovalClosure): Promise<Result<SmsPickup>> {
    const fresh = await snapshot(id, key);
    if (!fresh) return no('not_found');
    await closeExpiredIfObserved(fresh, observed);
    const after = await snapshot(id, key);
    if (!after) return no('not_found');
    if (after.requestedAttempt?.pickup) return ok(read(after.requestedAttempt.pickup));
    if (after.hold !== null || after.fence.stop !== null || after.row.cutoff_closed !== null) return no('refused');
    return no('changed_since');
  }

  async function closeUncollectedReservation(id: string, key: string, observed: SmsApprovalClosure): Promise<Result<SmsReservedJob>> {
    const closed = await closeUncollectedPickup(id, key, observed);
    return closed.result === 'changed_since' ? no('changed_since') : no('refused');
  }

  async function closeRetryWindow(id: string, observed: SmsApprovalClosure): Promise<Snapshot | null> {
    const fresh = await snapshot(id);
    if (!fresh) return null;
    await closeExpiredIfObserved(fresh, observed);
    return snapshot(id);
  }

  async function current(s: Snapshot): Promise<Result<readonly Write[]>> {
    const { line, phone, sender_binding } = s.fence;
    const eligible = await checked(s.selection, { line, phone, sender_binding });
    if (eligible.result === 'eligible') return await matches(s, eligible) ? ok(eligible.guards) : no('refused');
    if (eligible.result === 'revoked') {
      const revokedAt = now();
      const cont = await verifiedContinuity();
      const closure = observeSnapshotCutoff(s, cont, revokedAt);
      if (closure !== undefined) {
        return (await closeExpiredIfObserved(s, closure)) === 'ok' ? no('refused') : no('changed_since');
      }
      const stop = planSmsPreAdoptionStop(s.status, s.fence, eligible.revocation, revokedAt);
      if (stop) {
        const { intent, version } = stop.status;
        const status = encode(stop.status);
        const evidence = encode(stop.fence.stop);
        const deadline = windowQueryFor(stop.status.at, s, cont!);
        const landed = await store.land([...eligible.guards, ...continuityGuard(s, cont!), unopposedGuard(intent), statusGuard(s), cutoffOpen(s),
          statement(`UPDATE effects_sms_outbox SET status = ?, version = ?, stop = ? WHERE intent = ?
            AND EXISTS (${deadline.sql})`, status, version, evidence, intent, ...deadline.values),
          historyWrite(stop.status), scrub(intent),
          stillTrue(`SELECT 1 FROM effects_sms_outbox WHERE intent = ? AND version = ? AND status = ? AND stop = ?
            AND EXISTS (${deadline.sql})`, [intent, version, status, evidence, ...deadline.values])]);
        return no(landed === 'landed' ? 'refused' : 'changed_since');
      }
    }
    return no(eligible.result === 'unavailable' ? 'unavailable' : 'refused');
  }

  async function currentSender(s: Snapshot): Promise<SenderStanding> {
    if (!simulation?.checkSender) return no('unavailable');
    const { line, phone, sender_binding } = s.fence;
    const approved = { line, phone, sender_binding };
    try {
      const checked = await simulation.checkSender(approved);
      if (checked.result === 'revoked') {
        const { state, source_revision, ...revokedIdentity } = checked.revocation;
        return state === 'revoked' && isId(source_revision) && checked.guards.length > 0 &&
          matchesSmsSendingIdentity(approved, revokedIdentity) ? { result: 'revoked', guards: checked.guards } : no('unavailable');
      }
      if (checked.result !== 'eligible') return no(checked.result);
      if (checked.guards.length === 0) return no('unavailable');
      return matchesSmsSendingIdentity(approved, checked.sender) ? ok(checked.guards) : no('refused');
    } catch {
      return no('unavailable');
    }
  }

  async function send(call: Call, replacementScope?: { original: SmsOriginalBinding; guards: readonly Write[] }): Promise<Outcome> {
    if (call.caller.kind !== 'you') return { answer: answer('not_allowed') };
    if (!enabled) return { answer: answer('unavailable') };
    const checkedInput = checkInput(SEND, call.input);
    if (!checkedInput.ok) return { answer: answer('invalid_input') };
    const { input } = checkedInput;
    if (typeof input.text === 'string' && new TextEncoder().encode(input.text).length > SMS_MAX_TEXT_BYTES) {
      return { answer: { result: 'text_too_large', description: `Text must be ${SMS_MAX_TEXT_BYTES} UTF-8 bytes or fewer.`,
        max_bytes: SMS_MAX_TEXT_BYTES } };
    }
    const attachments = attachmentsOf(input.attachments);
    if (attachments === null) {
      return { answer: answer('attachments_refused') };
    }
    // The declared digest is the bytes the owner approved: a file whose data
    // and digest disagree is refused before any approval is recorded.
    for (const file of attachments) {
      if (!await smsFileDigestMatches(file)) {
        return { answer: answer('attachments_refused') };
      }
    }
    const intent = selectedInput(input, attachments);
    const key = input.attempt ?? intent?.id;
    const retryOf = isId(input.retry_of) ? input.retry_of : null;
    const replaces = isId(input.replaces) ? input.replaces : null;
    if (!intent || !isId(key) || input.confirm !== true ||
        (input.replaces !== undefined && (replaces === null || replaces === intent.id || retryOf !== null)) ||
        (retryOf === null ? input.retry_of !== undefined || input.attempt !== undefined : input.attempt === undefined || key === retryOf)) {
      return { answer: answer('invalid_input') };
    }
    const request = input.request_id as string;
    const [lookup] = await store.rows<{ decision: string | null; predecessor: string | null }>(`SELECT
      (SELECT json_object(
        'intent', a.intent, 'attempt', a.attempt, 'request_id', a.request_id, 'predecessor', a.predecessor,
        'payload', a.payload, 'job', a.job, 'digest', a.digest, 'pickup', a.pickup, 'journal', a.journal,
        'retired_version', a.retired_version, 'retired', a.retired, 'handed_off', a.handed_off)
       FROM effects_sms_attempts a WHERE a.request_id = ?) AS decision,
      (SELECT r.predecessor FROM effects_sms_replacements r WHERE r.intent = ?) AS predecessor`,
    request, intent.id);
    let decision = lookup?.decision ? read<AttemptRow>(lookup.decision) : undefined;
    const link = lookup?.predecessor ? { predecessor: lookup.predecessor } : undefined;
    const existing = await snapshot(intent.id);
    const salt = existing?.row.salt ?? crypto.randomUUID();
    const fingerprint = await matchOf('approval', [salt, intent], existing?.row.fingerprint);
    if (fingerprint === null) return { answer: answer('unavailable') };
    if (!decision && existing && retryOf === null && existing.row.fingerprint === fingerprint) {
      const [recheck] = await store.rows<AttemptRow>('SELECT * FROM effects_sms_attempts WHERE request_id = ?', request);
      if (recheck) decision = recheck;
    }
    if (decision) {
      if (existing && decision.intent === intent.id && decision.attempt === key &&
          decision.predecessor === (retryOf ?? '') && existing.row.fingerprint === fingerprint &&
          (retryOf !== null || (link?.predecessor ?? null) === replaces)) {
        const closure = observeSnapshotCutoff(existing, await verifiedContinuity());
        if (await closeExpiredIfObserved(existing, closure) === 'clash') {
          return { answer: answer('unavailable') };
        }
        return { answer: answer('accepted', existing.status), on: `sms:${intent.id}` };
      }
      return { answer: answer('request_id_reused') };
    }
    if (existing && (retryOf === null || existing.row.fingerprint !== fingerprint)) {
      return { answer: answer('request_id_reused') };
    }
    if (!existing && retryOf !== null) return { answer: answer('refused') };
    let prior = replaces === null ? null : await snapshot(replaces);
    if (replaces !== null && (!prior || !await mayProceed(replaces))) return { answer: answer('refused') };
    const entryCont = await verifiedContinuity();
    if (prior !== null) {
      const closure = observeSnapshotCutoff(prior, entryCont);
      if (closure !== undefined) {
        if (await closeExpiredIfObserved(prior, closure) === 'clash') return { answer: answer('unavailable') };
        prior = await snapshot(replaces!);
        if (!prior || !await mayProceed(replaces!)) return { answer: answer('refused') };
      }
    }
    const isExistingRetry = existing !== null && existing.status.state === 'not_sent' && existing.status.pickup.attempt === retryOf;
    let currentExisting = existing;
    if (isExistingRetry && currentExisting) {
      const closure = observeSnapshotCutoff(currentExisting, entryCont);
      if (closure !== undefined) {
        currentExisting = await closeRetryWindow(intent.id, closure);
        if (!currentExisting) return { answer: answer('refused') };
        if (currentExisting.row.cutoff_closed === null) return { answer: answer('unavailable') };
      }
    }
    if (!currentExisting && entryCont === null) return { answer: answer('unavailable') };
    const selection: SmsSelection = { line: intent.line, origin: intent.origin, revision: intent.revision };
    const eligible = await checked(selection, currentExisting ? { line: currentExisting.fence.line, phone: currentExisting.fence.phone,
      sender_binding: currentExisting.fence.sender_binding } : null);
    const postCont = await verifiedContinuity();
    if (isExistingRetry && currentExisting) {
      const closure = observeSnapshotCutoff(currentExisting, postCont);
      if (closure !== undefined) {
        currentExisting = await closeRetryWindow(intent.id, closure);
        if (!currentExisting) return { answer: answer('refused') };
        if (currentExisting.row.cutoff_closed === null) return { answer: answer('unavailable') };
      }
    }
    if (eligible.result !== 'eligible') {
      return { answer: answer(eligible.result === 'unavailable' ? 'unavailable' : 'refused') };
    }
    if (!matchesSmsSendingIdentity(intent, eligible.sender) || eligible.to !== intent.to || eligible.revision !== intent.revision) {
      return { answer: answer('refused') };
    }
    if (replacementScope && (eligible.original?.key !== replacementScope.original.key ||
        eligible.original.line !== replacementScope.original.line)) return { answer: answer('refused') };
    const payload = encode({ to: intent.to, text: intent.text,
      ...(intent.attachments === undefined ? {} : { attachments: intent.attachments }) });
    const create = statement(`INSERT INTO effects_sms_attempts (intent, attempt, request_id, predecessor, payload)
      VALUES (?, ?, ?, ?, ?)`, intent.id, key, request, retryOf ?? '', payload);
    const at = now();
    if (currentExisting) {
      if (currentExisting.status.state !== 'not_sent' || currentExisting.status.pickup.attempt !== retryOf ||
          currentExisting.row.cutoff_closed !== null ||
          await attempt(intent.id, key) || !await mayProceed(intent.id)) return { answer: answer('refused') };
      if (at < currentExisting.status.closed_at) {
        return { answer: answer('unavailable') };
      }
      if ((await store.rows('SELECT 1 FROM effects_sms_attempts WHERE intent = ? AND predecessor = ?', intent.id, retryOf)).length) {
        return { answer: answer('refused') };
      }
      const preLandCont = await verifiedContinuity();
      const closure = observeSnapshotCutoff(currentExisting, preLandCont);
      if (closure !== undefined) {
        currentExisting = await closeRetryWindow(intent.id, closure);
        return { answer: answer(!currentExisting || currentExisting.row.cutoff_closed !== null ? 'refused' : 'unavailable') };
      }
      const beforeClosed = beforeQuery(currentExisting.status.closed_at);
      const retryLanded = statement(
        'SELECT 1 FROM effects_sms_attempts WHERE intent = ? AND attempt = ? AND request_id = ?',
        intent.id, key, request,
      );
      const conditionalCreate = statement(`INSERT INTO effects_sms_attempts (intent, attempt, request_id, predecessor, payload)
        SELECT ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM effects_sms_outbox WHERE intent = ? AND cutoff_closed IS NULL)`,
      intent.id, key, request, retryOf ?? '', payload, intent.id);
      const noRetryYet = stillTrue('SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM effects_sms_attempts WHERE intent = ? AND predecessor = ?)',
        [intent.id, retryOf ?? '']);
      const finalCheck = stillTrue(`SELECT 1 FROM effects_sms_outbox o
        WHERE o.intent = ?
          AND (NOT EXISTS (${beforeClosed.sql}) OR (NOT EXISTS (${retryLanded.sql}) AND o.cutoff_closed = 1))
          AND (
            (EXISTS (${retryLanded.sql}) AND o.cutoff_closed IS NULL)
            OR (NOT EXISTS (${retryLanded.sql}) AND o.cutoff_closed = 1)
          )`,
      [intent.id, ...beforeClosed.values, ...retryLanded.values, ...retryLanded.values, ...retryLanded.values]);
      return Object.assign(
        {
          answer: answer('accepted', currentExisting.status),
          on: `sms:${intent.id}`,
          writes: [...eligible.guards, ...continuityGuard(currentExisting, preLandCont!), statusGuard(currentExisting), cutoffOpen(currentExisting), unopposedGuard(intent.id),
            noRetryYet, closeCutoffAtCommit(currentExisting, undefined, preLandCont, beforeClosed), conditionalCreate],
          finalCheck,
        },
        { [CONDITIONAL_OUTCOME]: { when: retryLanded, otherwise: { answer: answer('refused') } } },
      );
    }
    // The previous text can acquire conflicting evidence after its editor closes.
    const binding = eligible.original;
    const originalGuards: Write[] = [];
    if (binding) {
      const values = [binding.key, binding.line];
      if (!(await store.rows(noOriginalHold, ...values)).length) return { answer: answer('refused') };
      originalGuards.push(stillTrue(noOriginalHold, values));
    }
    const replacementWrites: Write[] = [];
    if (prior) {
      const priorStatus = prior.status;
      if (priorStatus.state !== 'expired' && priorStatus.state !== 'confirmation_needed' && priorStatus.state !== 'stopped' &&
          priorStatus.state !== 'cancelled' && priorStatus.state !== 'not_sent') {
        return { answer: answer('refused') };
      }
      if (priorStatus.state === 'not_sent' && prior.row.cutoff_closed === null) {
        const values = [prior.row.intent, priorStatus.pickup.attempt];
        if ((await store.rows(liveRetry, ...values)).length) return { answer: answer('refused') };
        replacementWrites.push(stillTrue(`SELECT 1 WHERE NOT EXISTS (${liveRetry})`, values));
      }
      replacementWrites.push(unopposedGuard(prior.row.intent), statusGuard(prior), scrub(prior.row.intent),
        statement(`INSERT INTO effects_sms_replacements (intent, predecessor, family, predecessor_version)
          VALUES (?, ?, COALESCE((SELECT family FROM effects_sms_replacements WHERE intent = ?), ?), ?)`,
        intent.id, prior.row.intent, prior.row.intent, prior.row.intent, priorStatus.version));
    }
    const finalCont = await verifiedContinuity();
    if (finalCont === null) {
      return { answer: answer('unavailable') };
    }
    const targetHash = await protectedMatch('recipient', [salt, intent.to]);
    if (targetHash === null) return { answer: answer('unavailable') };
    const acceptance: SmsAcceptance = { intent: intent.id, line: intent.line, phone: intent.phone,
      sender_binding: intent.sender_binding, accepted_at: at };
    const status = { ...acceptance, expires_at: new Date(Date.parse(at) + SMS_PICKUP_WINDOW_MS).toISOString(), at,
      version: 1, state: 'queued', pickup: null, receipt: null, conflict: null } satisfies SmsStatus;
    const elapsed = finalCont.elapsedQuery;
    const before = beforeQuery(at);
    const approvalCheck = stillTrue(`SELECT 1 FROM effects_sms_outbox WHERE intent = ?
      AND approval_elapsed_ms BETWEEN ? AND ? AND NOT EXISTS (${before.sql})`,
    [intent.id, finalCont.elapsedMs, Number.MAX_SAFE_INTEGER - SMS_PICKUP_WINDOW_MS, ...before.values]);
    return { answer: answer('accepted', status), on: `sms:${intent.id}`, finalCheck: approvalCheck, writes: [
      ...(replacementScope?.guards ?? []), ...eligible.guards, ...finalCont.guards, ...originalGuards, ...replacementWrites,
      statement('INSERT INTO effects_sms_seq DEFAULT VALUES'),
      statement(`INSERT INTO effects_sms_outbox (intent, acceptance, selection, salt, fingerprint, target_hash, version, status, continuity_epoch, approval_seq, approval_elapsed_ms)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, (SELECT MAX(seq) FROM effects_sms_seq), (${elapsed.sql}))`,
      intent.id, encode(acceptance), encode(eligible.original ? { ...selection, original: eligible.original } : selection), salt, fingerprint,
      targetHash, status.version, encode(status), finalCont.epoch, ...elapsed.values),
      create, historyWrite(status),
    ] };
  }

  const keptReplay = track(closeExpiredOnReplay);
  const keptFingerprint = track((requestKey: string, checked: string) => protectedMatch('kept', [requestKey, checked]));
  const textSend = Object.assign(track(send), {
    [KEPT_REPLAY]: keptReplay,
    [KEPT_FINGERPRINT]: keptFingerprint,
  });
  const work: Readonly<Record<string, Work>> = {
    text_send: textSend,
    text_send_status: track(async (call: Call) => {
      if (call.caller.kind !== 'you') return { answer: answer('not_allowed') };
      if (!enabled) return { answer: answer('unavailable') };
      const input = checkInput(STATUS, call.input);
      if (!input.ok || !isId(input.input.intent)) return { answer: answer('invalid_input') };
      const id = input.input.intent;
      let s = await snapshot(id);
      if (!s) return { answer: answer('not_found') };
      const closure = observeSnapshotCutoff(s, await verifiedContinuity());
      if (s.hold === null && s.replacedBy === null &&
          (closure !== undefined || s.row.cutoff_closed !== null && s.hasPayload)) {
        let closed = await expiry(s, closure);
        if (closed.result !== 'ok') {
          const again = await snapshot(id);
          if (!again) return { answer: answer('not_found') };
          closed = await expiry(again, closure);
        }
        if (closed.result !== 'ok') return { answer: answer('unavailable') };
        s = await snapshot(id);
        if (!s) return { answer: answer('not_found') };
      }
      return { answer: statusAnswer(s) };
    }),
    text_send_origin: track(async (call: Call) => {
      if (call.caller.kind !== 'you') return { answer: answer('not_allowed') };
      if (!enabled) return { answer: answer('unavailable') };
      const input = checkInput(ORIGIN, call.input);
      if (!input.ok || !isId(input.input.intent)) return { answer: answer('invalid_input') };
      const s = await snapshot(input.input.intent);
      return { answer: s ? { ...answer('found'), origin: s.selection.origin } : answer('not_found') };
    }),
    text_send_attempt_status: track(async (call: Call) => {
      if (call.caller.kind !== 'you') return { answer: answer('not_allowed') };
      if (!enabled) return { answer: answer('unavailable') };
      const query = checkInput(ATTEMPT_STATUS, call.input);
      if (!query.ok || !isId(query.input.intent) ||
          (query.input.attempt !== undefined && !isId(query.input.attempt))) return { answer: answer('invalid_input') };
      const outcome = await attemptStatus(query.input.intent, query.input.attempt ?? null);
      return { answer: outcome ? { result: 'found', description: ATTEMPT_STATUS.results.found, attempt_status: outcome } :
        { result: 'not_found', description: ATTEMPT_STATUS.results.not_found } };
    }),
    text_send_cancel: track(async (call: Call) => {
      if (call.caller.kind !== 'you') return { answer: answer('not_allowed') };
      if (!enabled) return { answer: answer('unavailable') };
      const input = checkInput(CANCEL, call.input);
      if (!input.ok || !isId(input.input.intent)) return { answer: answer('invalid_input') };
      const id = input.input.intent;
      let s = await snapshot(id);
      if (!s) return { answer: answer('not_found') };
      const closure = observeSnapshotCutoff(s, await verifiedContinuity());
      if (s.hold === null && s.replacedBy === null &&
          (closure !== undefined || s.row.cutoff_closed !== null && s.hasPayload)) {
        const closed = await expiry(s, closure);
        if (closed.result !== 'ok') return { answer: answer('unavailable') };
        s = await snapshot(id);
        if (!s) return { answer: answer('not_found') };
      }
      if (s.status.state === 'cancelled') return { answer: answer('cancelled', s.status), on: `sms:${id}` };
      // A claimed or handed-off job keeps its truthful state. Cancel never
      // represents that job as withdrawn or cancelled.
      if (s.status.state !== 'queued' || s.status.pickup !== null || s.hold !== null) {
        return { answer: statusAnswer(s), on: `sms:${id}` };
      }
      const at = now();
      if (at < s.status.at) return { answer: answer('unavailable') };
      const next = { ...s.status, state: 'cancelled' as const, at, version: s.status.version + 1 };
      if (reconcileSmsStatus(s.status, next, s.fence).result !== 'accepted') return { answer: answer('unavailable') };
      const landed = await store.land([
        statusGuard(s), cutoffOpen(s), unopposedGuard(id), notBefore(at),
        statement('UPDATE effects_sms_outbox SET status = ?, version = ? WHERE intent = ? AND version = ?',
          encode(next), next.version, id, s.row.version),
        historyWrite(next), scrub(id),
      ]);
      if (landed !== 'landed') {
        const again = await snapshot(id);
        if (!again) return { answer: answer('not_found') };
        if (again.status.state === 'cancelled') return { answer: answer('cancelled', again.status), on: `sms:${id}` };
        return { answer: statusAnswer(again), on: `sms:${id}` };
      }
      return { answer: answer('cancelled', next), on: `sms:${id}` };
    }),
  };

  function statusAnswer(s: Snapshot): Answer {
    const closure = s.row.approval_closure === null ? null : read<SmsApprovalClosure>(s.row.approval_closure);
    const retryWindowClosed = s.hold === null && s.replacedBy === null &&
      s.status.state === 'not_sent' && s.row.cutoff_closed !== null;
    let retry = null;
    if (s.retry) {
      const { attempt, retry_of, replaced, has_payload } = s.retry;
      const state = s.hold !== null ? 'held' : replaced ? 'replaced' : has_payload ? 'waiting'
        : closure?.reason === 'elapsed' ? 'elapsed' : 'confirmation_needed';
      retry = { attempt, retry_of, state };
    }
    const found = answer('found', s.status);
    if (s.hold === null && s.replacedBy === null && (closure !== null || retryWindowClosed) &&
        (s.status.state === 'expired' || s.status.state === 'confirmation_needed' || retryWindowClosed)) {
      found.description = closure?.reason === 'elapsed'
        ? 'The 15-minute pickup window elapsed. Confirm the text again.'
        : 'The time remaining for pickup could not be verified. Confirm the text again.';
    }
    return { ...found, hold: s.hold, deadline_elapsed: false, retry_window_closed: retryWindowClosed,
      approval_closure: closure, replaced_by: s.replacedBy, retry };
  }

  // Inspection proves the saved approval and current sender access. Live
  // source guards, when needed for navigation or a new approval, are supplied
  // by the caller independently of the historical destination revision.
  async function inspectSnapshot(call: Call, intentId: string, s: Snapshot | null, requestId: string, replaces: string | null,
    mount: SmsOriginalBinding, guards: readonly Write[], purpose: 'status' | 'route' | 'historical-route',
    observed: unknown, fingerprintIntent: SmsIntent | null): Promise<Outcome> {
    const historical = purpose === 'historical-route';
    const admitted = s?.requestedAttempt;
    const savedLink = stillTrue(`SELECT 1 WHERE
      (SELECT predecessor FROM effects_sms_replacements WHERE intent = ?) IS ?`,
      [intentId, replaces]);
    const [replacement] = await store.rows<{ predecessor: string }>(
      'SELECT predecessor FROM effects_sms_replacements WHERE intent = ?', intentId);
    if (s?.original && (s.original.key !== mount.key || s.original.line !== mount.line)) return { answer: answer('not_allowed') };
    if (!s || !admitted || admitted.request_id !== requestId || admitted.predecessor !== '' ||
        (replacement?.predecessor ?? null) !== replaces ||
        (!historical && s.replacedBy !== null) || s.original?.key !== mount.key || s.original.line !== mount.line ||
        (fingerprintIntent !== null &&
          await matchOf('approval', [s.row.salt, fingerprintIntent], s.row.fingerprint) !== s.row.fingerprint)) {
      return { answer: answer('changed_since') };
    }
    const original = s.selection.origin;
    const target = original.kind === 'conversation' ? { ...original, line: mount.line } : original;
    if (historical) {
      const sender = await currentSender(s);
      if (sender.result !== 'ok') return { answer: answer('not_allowed') };
      return {
        answer: { result: 'verified', description: 'The saved approval and original were verified.', target },
        writes: [...guards, ...sender.value, attemptGuard(admitted), savedLink],
        finalCheck: stillTrue('SELECT 1 FROM effects_sms_outbox WHERE intent = ? AND selection = ? AND fingerprint = ?',
          [intentId, s.row.selection, s.row.fingerprint]),
      };
    }
    const projection = statusAnswer(s);
    function ordered(value: unknown): unknown {
      if (Array.isArray(value)) return value.map(ordered);
      if (!isRecord(value)) return value;
      return Object.fromEntries(Object.keys(value).sort().map((key) => [key, ordered(value[key])]));
    }
    if (observed !== undefined && encode(ordered(observed)) !== encode(ordered(projection))) return { answer: answer('changed_since') };
    if (purpose === 'route' && (observed === undefined || s.hold !== null ||
        s.status.state === 'expired' || s.status.state === 'confirmation_needed' || s.status.state === 'stopped' ||
        s.status.state === 'cancelled')) return { answer: answer('changed_since') };
    const sender = await currentSender(s);
    if (sender.result !== 'ok') return { answer: answer('not_allowed') };
    const timeGuards: Write[] = [];
    if (s.status.state === 'queued') {
      const cont = await verifiedContinuity();
      if (cont === null || closureReason(s.row, cont) !== undefined) return { answer: answer('changed_since') };
      const window = windowQueryFor(s.fence.accepted_at, s, cont);
      timeGuards.push(...continuityGuard(s, cont), cutoffOpen(s), stillTrue(window.sql, window.values));
    }
    const stillCurrent = stillTrue(`SELECT 1 FROM (${snapshotSql})
      WHERE selection = ? AND status = ? AND stop IS ? AND cutoff_closed IS ? AND approval_closure IS ?
        AND blocking_intent IS ? AND CASE WHEN blocking_intent IS NULL THEN 0 ELSE COALESCE(handed_off, 0) END = ?
        AND replaced_by IS NULL AND retry IS ?`,
    [intentId, intentId, s.row.selection, s.row.status, s.row.stop, s.row.cutoff_closed, s.row.approval_closure,
      s.hold?.intent ?? null, s.hold?.handed_off ? 1 : 0, s.retry === null ? null : encode(s.retry)]);
    return {
      answer: { result: 'verified', description: 'The local approval was verified at the host.', snapshot: projection, target },
      writes: [...guards, ...sender.value, ...timeGuards, attemptGuard(admitted), savedLink],
      finalCheck: stillCurrent,
    };
  }

  async function inspectApproval(call: Call, approval: unknown, mount: SmsOriginalBinding, guards: readonly Write[],
    purpose: 'status' | 'route' | 'historical-route', observed?: unknown): Promise<Outcome> {
    const checkedInput = checkInput(SEND, approval);
    if (!enabled || call.caller.kind !== 'you' || !checkedInput.ok) return { answer: answer('unavailable') };
    const input = checkedInput.input;
    const attachments = attachmentsOf(input.attachments);
    const intent = attachments === null ? null : selectedInput(input, attachments);
    if (!intent || input.confirm !== true || input.retry_of !== undefined || input.attempt !== undefined) {
      return { answer: answer('unavailable') };
    }
    const historical = purpose === 'historical-route';
    if (!historical) {
      const refreshed = await work.text_send_status!({ ...call, input: { intent: intent.id } });
      if (refreshed.answer.result !== 'found') return { answer: answer('unavailable') };
    }
    const s = await snapshot(intent.id, intent.id);
    return inspectSnapshot(call, intent.id, s, String(input.request_id),
      typeof input.replaces === 'string' ? input.replaces : null, mount, guards, purpose, observed, intent);
  }

  // The previous approval can be named by its existing durable identity
  // instead of resending its PDF bytes. The attempt row proves that identity,
  // and the live snapshot proves its current status and freshness.
  async function inspectStoredApproval(call: Call, identity: unknown, mount: SmsOriginalBinding, guards: readonly Write[],
    purpose: 'status' | 'route' | 'historical-route', observed?: unknown): Promise<Outcome> {
    if (!enabled || call.caller.kind !== 'you' || !isRecord(identity) ||
        Object.keys(identity).length !== 2 || typeof identity.intent !== 'string' ||
        typeof identity.request_id !== 'string' || !isId(identity.intent) ||
        !/^[A-Za-z0-9._:-]{8,100}$/.test(identity.request_id)) {
      return { answer: answer('unavailable') };
    }
    const historical = purpose === 'historical-route';
    if (!historical) {
      const refreshed = await work.text_send_status!({ ...call, input: { intent: identity.intent } });
      if (refreshed.answer.result !== 'found') return { answer: answer('unavailable') };
    }
    const [attempt] = await store.rows<{ attempt: string }>(
      "SELECT attempt FROM effects_sms_attempts WHERE intent = ? AND request_id = ? AND predecessor = ''",
      identity.intent, identity.request_id);
    if (attempt === undefined) return { answer: answer('changed_since') };
    const s = await snapshot(identity.intent, attempt.attempt);
    const [replacement] = await store.rows<{ predecessor: string }>(
      'SELECT predecessor FROM effects_sms_replacements WHERE intent = ?', identity.intent);
    return inspectSnapshot(call, identity.intent, s, identity.request_id, replacement?.predecessor ?? null,
      mount, guards, purpose, observed, null);
  }

  function fromDecision(s: Snapshot, a: AttemptRow) {
    return { fence: s.fence, status: s.status,
      findRetiredAttempt: (key: string, throughVersion: number) => {
        if (key !== a.attempt) return undefined;
        if (a.retired_version === null || a.retired_version > throughVersion) return null;
        return a.retired === null ? undefined : read<Closed>(a.retired);
      } };
  }

  async function reserve(id: string, key: string, phone: string, parts?: readonly string[]): Promise<Result<SmsReservedJob>> {
    if (!enabled) return no('unavailable');
    const s = await snapshot(id, key);
    if (!s) return no('not_found');
    if (s.fence.phone !== phone) return no('refused');
    const cont = await verifiedContinuity();
    const preClosure = observeSnapshotCutoff(s, cont);
    if (s.fence.stop !== null || s.row.cutoff_closed !== null || !await mayProceed(id)) return no('refused');
    if (preClosure !== undefined) {
      return closeUncollectedReservation(id, key, preClosure);
    }
    const a = s.requestedAttempt;
    const predecessor = s.status.state === 'queued' ? '' : s.status.state === 'not_sent' ? s.status.pickup.attempt : null;
    if (!a || a.pickup !== null || a.predecessor !== predecessor) return no('refused');
    if (parts && parts.length > SMS_MAX_PARTS) return no('too_many_parts');
    const allowed = await current(s);
    const at = now();
    const postCont = await verifiedContinuity();
    const postClosure = observeSnapshotCutoff(s, postCont);
    if (postClosure !== undefined) {
      return closeUncollectedReservation(id, key, postClosure);
    }
    if (allowed.result !== 'ok') return allowed;
    const expiryCheck = expiryCommittedCheck(s);
    if (a.job !== null) {
      const job = read<SmsReservedJob>(a.job);
      const savedTextParts = job.parts.filter((part): part is string => typeof part === 'string');
      if (parts !== undefined && encode(parts) !== encode(savedTextParts)) return no('refused');
      const beforeClaimed = beforeQuery(job.claimed_at);
      if (await store.land([...allowed.value, ...continuityGuard(s, postCont!), statusGuard(s), cutoffOpen(s), unopposedGuard(id), attemptGuard(a),
        ...expireAtCutoffWrites(s, postCont, beforeClaimed),
        stillTrue(`SELECT 1 FROM effects_sms_outbox o
          JOIN effects_sms_attempts a ON a.intent = o.intent
          WHERE o.intent = ? AND a.attempt = ?
            AND (
              ${expiryCheck.sql}
              OR (o.cutoff_closed IS NULL AND o.version = ? AND o.status = ? AND a.job IS NOT NULL AND NOT EXISTS (${beforeClaimed.sql}))
            )`,
        [id, key, ...expiryCheck.values, s.row.version, s.row.status, ...beforeClaimed.values])]) === 'landed') {
        const after = await snapshot(id, key);
        return after && after.row.cutoff_closed === null && after.requestedAttempt?.job !== null ? ok(job) : no('refused');
      }
      const afterCont = await verifiedContinuity();
      const afterClosure = observeSnapshotCutoff(s, afterCont);
      if (afterClosure !== undefined) {
        return closeUncollectedReservation(id, key, afterClosure);
      }
      const latest = await snapshot(id, key);
      if (latest && (latest.row.cutoff_closed !== null || latest.status.state === 'expired' ||
          latest.status.state === 'stopped' || latest.status.state === 'cancelled' || latest.fence.stop !== null || latest.hold !== null)) {
        return no('refused');
      }
      return no('changed_since');
    }
    if (a.payload === null) return no('refused');
    const payload = read<Pick<SmsIntent, 'to' | 'text' | 'attachments'>>(a.payload);
    const intent: SmsIntent = { ...s.selection, id, phone: s.fence.phone, sender_binding: s.fence.sender_binding, ...payload };
    const job = reserveSmsJob(intent, fromDecision(s, a), key, at, parts ?? (payload.text === '' ? [] : [payload.text]), a.predecessor || null);
    if (!job) return no('refused');
    const ack = await acknowledgeSmsJob(job);
    if (!ack) return no('refused');
    const digest = await reservationProof(ack);
    if (digest === null) return no('unavailable');
    const preLandCont = await verifiedContinuity();
    const preLandClosure = observeSnapshotCutoff(s, preLandCont);
    if (preLandClosure !== undefined) {
      return closeUncollectedReservation(id, key, preLandClosure);
    }
    const beforeClaimed = beforeQuery(job.claimed_at);
    const jobValue = encode(job);
    if (await store.land([...allowed.value, ...continuityGuard(s, preLandCont!), statusGuard(s), cutoffOpen(s), unopposedGuard(id), attemptGuard(a),
      ...expireAtCutoffWrites(s, preLandCont, beforeClaimed),
      statement(`UPDATE effects_sms_attempts SET payload = NULL, job = ?, digest = ? WHERE intent = ? AND attempt = ?
        AND EXISTS (SELECT 1 FROM effects_sms_outbox o WHERE o.intent = ? AND o.version = ? AND o.cutoff_closed IS NULL)
        AND NOT EXISTS (${beforeClaimed.sql})`, jobValue, digest, id, key, id, s.row.version, ...beforeClaimed.values),
      stillTrue(`SELECT 1 FROM effects_sms_outbox o
        JOIN effects_sms_attempts a ON a.intent = o.intent
        WHERE o.intent = ? AND a.attempt = ?
          AND (
            (${expiryCheck.sql} AND a.job IS NULL)
            OR (o.cutoff_closed IS NULL AND o.version = ? AND o.status = ? AND a.job = ? AND a.digest = ? AND NOT EXISTS (${beforeClaimed.sql}))
          )`,
      [id, key, ...expiryCheck.values, s.row.version, s.row.status, jobValue, digest, ...beforeClaimed.values])]) === 'landed') {
      const after = await snapshot(id, key);
      return after && after.row.cutoff_closed === null && after.requestedAttempt?.job === jobValue ? ok(job) : no('refused');
    }
    const afterCont = await verifiedContinuity();
    const afterClosure = observeSnapshotCutoff(s, afterCont);
    if (afterClosure !== undefined) {
      return closeUncollectedReservation(id, key, afterClosure);
    }
    const latest = await snapshot(id, key);
    if (latest && (latest.row.cutoff_closed !== null || latest.status.state === 'expired' ||
        latest.status.state === 'stopped' || latest.status.state === 'cancelled' || latest.fence.stop !== null || latest.hold !== null)) {
      return no('refused');
    }
    return no('changed_since');
  }

  const approvalBoundary = 'SELECT COALESCE(MAX(seq), 0) AS seq FROM effects_sms_seq';

  async function sweepExpiredAt(limit?: number, seq?: number): Promise<Result<{ scanned: number; settled: number }>> {
    if (!enabled) return no('unavailable');
    const bound = sweepLimit(limit);
    if (bound === null) return no('refused');
    if (bound === 0) return ok({ scanned: 0, settled: 0 });
    if (seq === undefined) {
      const [boundary] = await store.rows<{ seq: number }>(approvalBoundary);
      seq = boundary.seq;
    }
    // Later cleanup may see more approvals, but it may never act beyond its original boundary.
    const through = seq;
    type Candidate = {
      intent: string; salt: string; hold: string | null;
      cutoff_closed: number | null;
      continuity_epoch: string | null; approval_seq: number | null; approval_elapsed_ms: number | null;
    };
    const runScan = async (scanCont: SmsTimeContinuity | null): Promise<Candidate[]> => {
      const remembered = rememberedCutoffJson();
      const overflow = overflowFloorsJson();
      const params: (string | number | null)[] = [];
      const clauses: string[] = ['o.hold IS NOT NULL', 'o.cutoff_closed IS NOT NULL'];
      if (scanCont === null) {
        clauses.push('1 = 1');
      } else {
        const elapsed = scanCont.elapsedQuery;
        clauses.push(`(o.continuity_epoch IS NULL OR o.continuity_epoch <> ? OR o.approval_elapsed_ms IS NULL)`);
        params.push(scanCont.epoch);
        clauses.push(`(o.continuity_epoch = ? AND NOT (COALESCE((${elapsed.sql}) BETWEEN o.approval_elapsed_ms AND o.approval_elapsed_ms + ? - 1, 0)))`);
        params.push(scanCont.epoch, ...elapsed.values, SMS_PICKUP_WINDOW_MS);
      }
      if (remembered !== null) {
        clauses.push('EXISTS (SELECT 1 FROM json_each(?) oc WHERE oc.value = o.salt)');
        params.push(remembered);
      }
      if (overflow !== null) {
        clauses.push("EXISTS (SELECT 1 FROM json_each(?) ofl WHERE COALESCE(o.approval_seq, 0) <= json_extract(ofl.value, '$.r') AND COALESCE(o.approval_elapsed_ms, 0) <= json_extract(ofl.value, '$.e'))");
        params.push(overflow);
      }
      params.push(through, bound);
      return store.rows<Candidate>(`WITH observed AS (
        SELECT o.intent, o.salt, o.cutoff_closed, o.continuity_epoch, o.approval_seq, o.approval_elapsed_ms, ${blockingIntent('o.intent')} AS hold,
          json_extract(o.status, '$.state') AS state, json_extract(o.status, '$.expires_at') AS cutoff
        FROM effects_sms_outbox o
      ) SELECT o.intent, o.salt, o.hold, o.cutoff_closed, o.continuity_epoch, o.approval_seq, o.approval_elapsed_ms
        FROM observed o WHERE (${clauses.join(' OR ')})
        AND COALESCE(o.approval_seq, 0) <= ?
        AND ((o.hold IS NULL AND (o.state = 'queued' OR (o.state IN ('sending', 'unknown', 'not_sent') AND o.cutoff_closed IS NULL
            AND NOT EXISTS (SELECT 1 FROM effects_sms_replacements r WHERE r.predecessor = o.intent))))
          OR EXISTS (SELECT 1 FROM effects_sms_attempts a
            WHERE a.intent = o.intent AND (a.payload IS NOT NULL OR a.job IS NOT NULL)))
        ORDER BY o.cutoff, o.intent LIMIT ?`, ...params);
    };
    const initialCont = await verifiedContinuity();
    let expired = await runScan(initialCont);
    const liveCont = await verifiedContinuity();
    if ((initialCont?.epoch ?? null) !== (liveCont?.epoch ?? null)) expired = await runScan(liveCont);
    const at = now();
    const due = expired.filter((row) =>
      row.hold !== null || row.cutoff_closed !== null || observedClosure(row, liveCont, at) !== undefined);
    for (const row of due) {
      const closure = observedClosure(row, liveCont, at);
      if (row.hold === null && row.cutoff_closed === null && closure !== undefined) rememberCutoff(row, closure);
    }
    let settled = 0;
    for (const row of due) {
      const s = await snapshot(row.intent);
      if (!s || seqOf(s.row) > through) continue;
      const closure = observeSnapshotCutoff(s, await verifiedContinuity());
      if ((await expiry(s, closure, through)).landed === true) settled++;
    }
    return ok({ scanned: due.length, settled });
  }

  function sweepExpired(limit?: number): Promise<Result<{ scanned: number; settled: number }>> {
    return sweepExpiredAt(limit);
  }

  async function pending(phone: string, after?: SmsPendingCursor, options?: SmsPendingOptions): Promise<Result<PendingJob[]>> {
    if (!enabled) return no('unavailable');
    const bound = sweepLimit(options?.sweep);
    if (bound === null) return no('refused');
    // Discover eligible jobs first so incomplete cleanup never blocks or obscures a ready send.
    // Apply verified continuity, independent elapsed window, per-salt cutoffs and bounded seq-scoped
    // overflow exclusions in SQL before pagination so sweep: 0 performs at most one read query with zero
    // writes and never starves an eligible intent or expires a fresh confirmation.
    const cont = await verifiedContinuity();
    if (cont === null) {
      if (bound > 0) {
        try {
          await sweepExpiredAt(bound);
        } catch {
          // Keep discovery non-throwing on cleanup failure; callers retry maintenance via sweepExpired.
        }
      }
      return ok([]);
    }
    const remembered = rememberedCutoffJson();
    const overflow = overflowFloorsJson();
    const elapsed = cont.elapsedQuery;
    const params: Write['values'][number][] = [phone, cont.epoch, ...elapsed.values, SMS_PICKUP_WINDOW_MS];
    let exclusions = '';
    if (remembered !== null) {
      exclusions += " AND NOT EXISTS (SELECT 1 FROM json_each(?) oc WHERE oc.value = o.salt)";
      params.push(remembered);
    }
    if (overflow !== null) {
      exclusions += " AND NOT EXISTS (SELECT 1 FROM json_each(?) ofl WHERE COALESCE(o.approval_seq, 0) <= json_extract(ofl.value, '$.r') AND COALESCE(o.approval_elapsed_ms, 0) <= json_extract(ofl.value, '$.e'))";
      params.push(overflow);
    }
    params.push(after?.accepted_at ?? '', after?.intent ?? '');
    const rows = await store.rows<{ seq: number; intent: string | null; attempt: string | null; accepted_at: string | null }>(`
      WITH approval_boundary AS MATERIALIZED (${approvalBoundary}), ready AS (
      SELECT o.intent, a.attempt, json_extract(o.acceptance, '$.accepted_at') AS accepted_at
      FROM effects_sms_outbox o
      JOIN effects_sms_attempts a ON a.intent = o.intent
      WHERE json_extract(o.acceptance, '$.phone') = ? AND o.continuity_epoch = ?
        AND (${elapsed.sql}) BETWEEN o.approval_elapsed_ms AND o.approval_elapsed_ms + ? - 1${exclusions}
        AND ${activeDecision} AND (a.payload IS NOT NULL OR a.job IS NOT NULL)
        AND (json_extract(o.acceptance, '$.accepted_at'), o.intent) > (?, ?)
      ORDER BY accepted_at, o.intent LIMIT 32
      ) SELECT approval_boundary.seq, ready.* FROM approval_boundary LEFT JOIN ready ON 1
      ORDER BY ready.accepted_at, ready.intent`, ...params);
    const [{ seq }] = rows;
    const ready: PendingJob[] = rows.flatMap(({ intent, attempt, accepted_at }) =>
      intent === null || attempt === null || accepted_at === null ? [] : [{ intent, attempt, accepted_at }]);
    if (bound > 0) {
      try {
        await sweepExpiredAt(bound, seq);
      } catch {
        // Keep the discovered page available when bounded background cleanup fails; callers retry maintenance via sweepExpired.
      }
    }
    return ok(ready);
  }

  // The install can verify an already saved envelope after adoption clears it.
  async function verifyReservation(job: unknown, authenticatedPhone: string): Promise<boolean> {
    if (!enabled) return false;
    const ack = await acknowledgeSmsJob(job);
    if (!ack || ack.phone !== authenticatedPhone) return false;
    const a = await attempt(ack.intent, ack.attempt);
    return a?.digest != null && await matchesReservation(a.digest, ack);
  }

  async function verifyActiveReservation(job: unknown, authenticatedPhone: string): Promise<boolean> {
    if (!enabled || !isSmsReservedJob(job) || job.phone !== authenticatedPhone) return false;
    const ack = await acknowledgeSmsJob(job);
    if (!ack) return false;
    const s = await snapshot(ack.intent, ack.attempt);
    const digest = s?.requestedAttempt?.digest;
    if (!s || s.fence.phone !== authenticatedPhone || digest == null || !await matchesReservation(digest, ack)) return false;
    const cont = await verifiedContinuity();
    const preClosure = observeSnapshotCutoff(s, cont);
    if (preClosure !== undefined) {
      await closeUncollectedPickup(ack.intent, ack.attempt, preClosure);
      return false;
    }
    const allowed = await currentSender(s);
    const postCont = await verifiedContinuity();
    const postClosure = observeSnapshotCutoff(s, postCont);
    if (postClosure !== undefined) {
      await closeUncollectedPickup(ack.intent, ack.attempt, postClosure);
      return false;
    }
    if (allowed.result !== 'ok') return false;
    const active = stillTrue(`SELECT 1 FROM effects_sms_outbox o
      JOIN effects_sms_attempts a ON a.intent = o.intent
      WHERE o.intent = ? AND a.attempt = ? AND a.digest = ? AND a.job IS NOT NULL
        AND ${activeDecision}`, [ack.intent, ack.attempt, digest]);
    const beforeClaimed = beforeQuery(job.claimed_at);
    const expiryCheck = expiryCommittedCheck(s);
    if (await store.land([...allowed.value, ...continuityGuard(s, postCont!), active, statusGuard(s), cutoffOpen(s),
      ...expireAtCutoffWrites(s, postCont, beforeClaimed),
      stillTrue(`SELECT 1 FROM effects_sms_outbox o
        JOIN effects_sms_attempts a ON a.intent = o.intent
        WHERE o.intent = ? AND a.attempt = ?
          AND (
            ${expiryCheck.sql}
            OR (o.cutoff_closed IS NULL AND o.version = ? AND o.status = ? AND a.job IS NOT NULL AND NOT EXISTS (${beforeClaimed.sql}))
          )`,
      [ack.intent, ack.attempt, ...expiryCheck.values, s.row.version, s.row.status, ...beforeClaimed.values])]) === 'landed') {
      const after = await snapshot(ack.intent, ack.attempt);
      return after !== null && after.row.cutoff_closed === null && after.requestedAttempt?.job !== null;
    }
    const afterCont = await verifiedContinuity();
    const afterClosure = observeSnapshotCutoff(s, afterCont);
    if (afterClosure !== undefined) {
      await closeUncollectedPickup(ack.intent, ack.attempt, afterClosure);
    }
    return false;
  }

  // The exact live payload of one saved attempt, for the phone to read back
  // before it acknowledges. Nothing is returned unless the reservation still
  // stands for this phone, its sender and its open window.
  async function activeJob(id: string, key: string, phone: string): Promise<Result<SmsReservedJob>> {
    if (!enabled) return no('unavailable');
    const a = await attempt(id, key);
    if (!a?.job) return no('not_found');
    let job: SmsReservedJob;
    try {
      job = read(a.job);
    } catch {
      return no('refused');
    }
    if (!isSmsReservedJob(job) || job.intent !== id || job.attempt !== key || job.phone !== phone) return no('refused');
    return await verifyActiveReservation(job, phone) ? ok(job) : no('refused');
  }

  async function adopt(ack: unknown, authenticatedPhone: string): Promise<Result<SmsPickup>> {    if (!enabled) return no('unavailable');
    if (!isRecord(ack) || !hasFields(ack, ['intent', 'attempt', 'phone', 'digest']) || !isId(ack.intent) ||
        !isId(ack.attempt) || !isId(authenticatedPhone) || ack.phone !== authenticatedPhone ||
        typeof ack.digest !== 'string') return no('refused');
    const s = await snapshot(ack.intent, ack.attempt);
    if (!s) return no('not_found');
    const a = s.requestedAttempt;
    const checkedAck: SmsJobAck = { intent: ack.intent, attempt: ack.attempt, phone: authenticatedPhone, digest: ack.digest };
    if (a?.digest == null || s.fence.phone !== authenticatedPhone || s.fence.stop !== null ||
        !await matchesReservation(a.digest, checkedAck)) return no('refused');
    const cont = await verifiedContinuity();
    const preClosure = observeSnapshotCutoff(s, cont);
    if (a.pickup !== null) {
      if (await closeExpiredIfObserved(s, preClosure) === 'clash') return no('changed_since');
      return ok(read(a.pickup));
    }
    if (s.row.cutoff_closed !== null || !await mayProceed(a.intent)) return no('refused');
    if (preClosure !== undefined) {
      return closeUncollectedPickup(a.intent, a.attempt, preClosure);
    }
    if (a.job === null) return no('refused');
    const allowed = await current(s);
    const at = now();
    const postCont = await verifiedContinuity();
    const postClosure = observeSnapshotCutoff(s, postCont);
    if (postClosure !== undefined) {
      return closeUncollectedPickup(a.intent, a.attempt, postClosure);
    }
    if (allowed.result !== 'ok') return allowed;
    const job = read<SmsReservedJob>(a.job);
    const earliest = s.status.at > job.claimed_at ? s.status.at : job.claimed_at;
    if (at < earliest) {
      return await smsPickupForAck(job, ack, fromDecision(s, a), earliest, null) ? no('changed_since') : no('refused');
    }
    const pickup = await smsPickupForAck(job, ack, fromDecision(s, a), at, null);
    const digest = a.digest.startsWith('sms-v1:') ? a.digest : await reservationProof(checkedAck);
    const preLandCont = await verifiedContinuity();
    const preLandClosure = observeSnapshotCutoff(s, preLandCont);
    if (preLandClosure !== undefined) {
      return closeUncollectedPickup(a.intent, a.attempt, preLandClosure);
    }
    if (!pickup) return no('refused');
    if (digest === null) return no('unavailable');
    const { stop: _stop, ...acceptance } = s.fence;
    const projection = { ...acceptance, expires_at: s.status.expires_at, at, version: s.row.version + 1,
      state: 'sending', pickup, receipt: null, conflict: null } as const;
    const previous = s.status.state === 'not_sent' ? s.status : null;
    const transition: SmsStatusTransition | undefined = previous === null ? undefined : {
      intent: a.intent, kind: 'retry', from_version: previous.version, to_version: projection.version,
      from_attempt: previous.pickup.attempt, to_attempt: a.attempt,
    };
    if (reconcileSmsStatus(s.status, projection, s.fence, transition, fromDecision(s, a).findRetiredAttempt).result !== 'accepted') {
      return no('refused');
    }
    const journal: SmsSubmissionJournal = { pickup, state: 'open' };
    const beforeAt = beforeQuery(at);
    const pickupValue = encode(pickup);
    const journalValue = encode(journal);
    const projectionValue = encode(projection);
    const expiryCheck = expiryCommittedCheck(s);
    const measured = closureQuery(s, preLandCont);
    const writes: Write[] = [...allowed.value, ...continuityGuard(s, preLandCont!), statusGuard(s), cutoffOpen(s), unopposedGuard(a.intent), attemptGuard(a)];
    writes.push(
      statement(`WITH decided AS MATERIALIZED (${measured.sql})
        UPDATE effects_sms_outbox
        SET status = CASE WHEN (SELECT closure FROM decided) IS NULL THEN ? ELSE status END,
            version = CASE WHEN (SELECT closure FROM decided) IS NULL THEN ? ELSE version END,
            cutoff_closed = CASE WHEN (SELECT closure FROM decided) IS NOT NULL THEN 1 ELSE cutoff_closed END,
            approval_closure = (SELECT closure FROM decided)
        WHERE intent = ? AND version = ?
          AND ((SELECT closure FROM decided) IS NOT NULL OR NOT EXISTS (${beforeAt.sql}))`,
      ...measured.values, projectionValue, projection.version, a.intent, s.row.version, ...beforeAt.values),
    );
    if (s.status.state === 'queued') {
      writes.push(statement(`UPDATE effects_sms_outbox SET status = ${expiredProjection}, version = version + 1
        WHERE intent = ? AND version = ? AND cutoff_closed = 1`, a.intent, s.row.version));
    }
    writes.push(statement(`INSERT INTO effects_sms_history
      SELECT intent, version, status, CASE WHEN cutoff_closed IS NULL THEN ? ELSE NULL END
      FROM effects_sms_outbox WHERE intent = ? AND version = ?`,
    transition === undefined ? null : encode(transition), a.intent, projection.version));
    writes.push(
      statement(`UPDATE effects_sms_attempts SET payload = NULL, job = NULL
        WHERE intent = ? AND EXISTS (
          SELECT 1 FROM effects_sms_outbox o WHERE o.intent = ? AND (o.cutoff_closed = 1 OR o.version = ?)
        )`, a.intent, a.intent, projection.version),
      statement(`UPDATE effects_sms_attempts SET pickup = ?, journal = ?, digest = ?
        WHERE intent = ? AND attempt = ?
          AND EXISTS (SELECT 1 FROM effects_sms_outbox o WHERE o.intent = ? AND o.version = ? AND o.cutoff_closed IS NULL)`,
      pickupValue, journalValue, digest, a.intent, a.attempt, a.intent, projection.version),
    );
    if (previous) writes.push(statement(`UPDATE effects_sms_attempts SET retired_version = ?, retired = ?
      WHERE intent = ? AND attempt = ?
        AND EXISTS (SELECT 1 FROM effects_sms_outbox o WHERE o.intent = ? AND o.version = ? AND o.cutoff_closed IS NULL)`,
      projection.version, encode(previous), a.intent, previous.pickup.attempt, a.intent, projection.version));
    writes.push(stillTrue(`SELECT 1 FROM effects_sms_outbox o
      JOIN effects_sms_attempts a ON a.intent = o.intent
      WHERE o.intent = ? AND a.attempt = ?
        AND (
          (${expiryCheck.sql} AND a.pickup IS NULL AND a.journal IS NULL${previous ? `
            AND EXISTS (SELECT 1 FROM effects_sms_attempts prev WHERE prev.intent = o.intent AND prev.attempt = ? AND prev.retired_version IS NULL)` : ''})
          OR (
            o.cutoff_closed IS NULL AND o.version = ? AND o.status = ? AND NOT EXISTS (${beforeAt.sql})
            AND EXISTS (SELECT 1 FROM effects_sms_history h WHERE h.intent = o.intent AND h.version = ? AND h.status = ?)
            AND NOT EXISTS (SELECT 1 FROM effects_sms_attempts p WHERE p.intent = o.intent AND (p.payload IS NOT NULL OR p.job IS NOT NULL))${previous ? `
            AND EXISTS (SELECT 1 FROM effects_sms_attempts prev WHERE prev.intent = o.intent AND prev.attempt = ? AND prev.retired_version = ?)` : ''}
            AND a.pickup = ? AND a.journal = ? AND a.digest = ?
          )
        )`,
    [
      a.intent, a.attempt,
      ...expiryCheck.values,
      ...(previous ? [previous.pickup.attempt] : []),
      projection.version, projectionValue, ...beforeAt.values,
      projection.version, projectionValue,
      ...(previous ? [previous.pickup.attempt, projection.version] : []),
      pickupValue, journalValue, digest,
    ]));
    if (await store.land(writes) === 'landed') {
      const landed = await snapshot(a.intent, a.attempt);
      return landed?.requestedAttempt?.pickup ? ok(read(landed.requestedAttempt.pickup)) : no('refused');
    }
    const afterCont = await verifiedContinuity();
    const afterClosure = observeSnapshotCutoff(s, afterCont);
    if (afterClosure !== undefined) {
      return closeUncollectedPickup(a.intent, a.attempt, afterClosure);
    }
    const latest = await snapshot(a.intent, a.attempt);
    if (latest?.requestedAttempt?.pickup) return ok(read(latest.requestedAttempt.pickup));
    if (latest && (latest.row.cutoff_closed !== null || latest.status.state === 'expired' ||
        latest.status.state === 'stopped' || latest.status.state === 'cancelled' || latest.fence.stop !== null || latest.hold !== null)) {
      return no('refused');
    }
    return no('changed_since');
  }

  async function claim(id: string, key: string, phone: string): Promise<Result<{
    journal: SmsSubmissionJournal; handoff: () => Promise<Result<SmsPickup>>;
  }>> {
    if (!enabled) return no('unavailable');
    const s = await snapshot(id, key);
    if (!s) return no('not_found');
    const a = s.requestedAttempt;
    if (!a?.journal || s.fence.phone !== phone) return no('refused');
    observeSnapshotCutoff(s, await verifiedContinuity());
    if (!await mayProceed(id)) return no('refused');
    const allowed = await currentSender(s);
    const senderObservedAt = now();
    const postCont = await verifiedContinuity();
    const observed = observeSnapshotCutoff(s, postCont);
    if (allowed.result === 'revoked') {
      const closed = await settleAttempt(s, a, { kind: 'close_unsubmitted' }, senderObservedAt, [
        ...allowed.guards, unopposedGuard(id), stillTrue(`SELECT 1 WHERE NOT EXISTS (${heldEvidence})`, [id, key]),
      ]);
      return closed.result === 'ok' ? no('refused') : closed.result === 'deferred' || closed.result === 'retained' ? no('changed_since') : closed;
    }
    if (allowed.result !== 'ok') {
      await closeExpiredIfObserved(s, observed);
      return allowed;
    }
    const journal = planSmsSubmission(read(a.journal), { fence: s.fence, status: s.status },
      { kind: 'claim', sender: { line: s.fence.line, phone, sender_binding: s.fence.sender_binding } });
    if (!journal) {
      await closeExpiredIfObserved(s, observed);
      return no('refused');
    }
    const landed = await store.land([...allowed.value, statusGuard(s), unopposedGuard(id), attemptGuard(a),
      closeCutoffAtCommit(s, observed, postCont),
      statement('UPDATE effects_sms_attempts SET journal = ? WHERE intent = ? AND attempt = ?',
        encode(journal), id, key)]);
    if (landed !== 'landed') {
      await closeExpiredIfObserved(s, observeSnapshotCutoff(s, await verifiedContinuity()));
      return no('changed_since');
    }
    // Only this live winner can try the irreversible handoff. Restart can recover evidence, never the capability.
    let used = false;
    return ok({ journal, handoff: track(async () => {
      if (used) return no('refused');
      used = true;
      return beginSubmission(id, key, phone);
    }) });
  }

  // This winning write is the irreversible handoff to the simulator. A lost reply grants no second handoff.
  async function beginSubmission(id: string, key: string, phone: string): Promise<Result<SmsPickup>> {
    if (!enabled) return no('unavailable');
    const s = await snapshot(id, key);
    if (!s) return no('not_found');
    const a = s.requestedAttempt;
    if (!a?.journal || a.handed_off !== null || s.fence.phone !== phone ||
        (s.status.state !== 'sending' && s.status.state !== 'unknown') ||
        s.status.pickup.attempt !== key || s.hasHeldEvidence) return no('refused');
    const entryObserved = observeSnapshotCutoff(s, await verifiedContinuity());
    if (!await mayProceed(id)) return no('refused');
    const journal = read<SmsSubmissionJournal>(a.journal);
    if (journal.state !== 'claimed' || a.pickup !== encode(s.status.pickup)) return no('refused');
    if (s.status.state === 'unknown') {
      await closeRefusedHandoff(a, journal.pickup, entryObserved);
      return no('refused');
    }
    const allowed = await currentSender(s);
    if (allowed.result !== 'ok') {
      await closeRefusedHandoff(a, journal.pickup, observeSnapshotCutoff(s, await verifiedContinuity()));
      return allowed.result === 'revoked' ? no('refused') : allowed;
    }
    const postCont = await verifiedContinuity();
    const observed = observeSnapshotCutoff(s, postCont);
    const landed = await store.land([...allowed.value, statusGuard(s), unopposedGuard(id), attemptGuard(a),
      stillTrue(`SELECT 1 WHERE NOT EXISTS (${heldEvidence})`, [id, key]),
      closeCutoffAtCommit(s, observed, postCont),
      statement('UPDATE effects_sms_attempts SET handed_off = 1 WHERE intent = ? AND attempt = ?', id, key)]);
    if (landed === 'landed') return ok(journal.pickup);
    await closeRefusedHandoff(a, journal.pickup, observed);
    return no('changed_since');
  }

  // Only the consumed live handoff can reach this from a definite denial or a rolled-back landing.
  async function closeRefusedHandoff(expected: AttemptRow, pickup: SmsPickup, observed?: SmsApprovalClosure): Promise<void> {
    const { intent, attempt: key, line, phone } = pickup;
    const evidence: SmsReceiptEvidence = { intent, attempt: key, line, phone,
      parts: [{ index: 0, send: 'not_sent', delivery: false }, ...Array.from({ length: pickup.part_count - 1 },
        (_, index) => ({ index: index + 1, send: 'not_sent', delivery: false } as const))] };
    let lastSnap: Snapshot | null = null;
    for (const project of [true, false]) {
      const s = await snapshot(intent, key);
      lastSnap = s;
      const a = s?.requestedAttempt;
      if (!s || !a?.journal || a.journal !== expected.journal || a.pickup !== expected.pickup || a.handed_off !== null ||
          (s.status.state !== 'sending' && s.status.state !== 'unknown') || s.status.pickup.attempt !== key ||
          s.hold !== null || s.hasHeldEvidence) break;
      const closed = planSmsSubmission(read(a.journal), { fence: s.fence, status: s.status }, { kind: 'close_unsent', receipt: evidence });
      if (!closed) break;
      const compatible = observeSmsJournal(closed, pickup, s.fence, observationFloor(pickup.adopted_at, s.status.at));
      if (!compatible || reconcileSmsReceipt(s.status.receipt, compatible, pickup, s.fence).result !== 'accepted') break;
      const writes = [unopposedGuard(intent), attemptGuard(a), stillTrue(`SELECT 1 WHERE NOT EXISTS (${heldEvidence})`, [intent, key]),
        statement('UPDATE effects_sms_attempts SET journal = ? WHERE intent = ? AND attempt = ?', encode(closed), intent, key)];
      const refCont = await verifiedContinuity();
      const closure = observed ?? observeSnapshotCutoff(s, refCont);
      if (project) {
        const at = now();
        if (at < s.status.at) continue;
        const incoming = observeSmsJournal(closed, pickup, s.fence, at);
        const merged = reconcileSmsReceipt(s.status.receipt, incoming, pickup, s.fence);
        const next = merged.result === 'accepted' ? projection(s.status, pickup, merged.receipt, at) : null;
        if (!next || reconcileSmsStatus(s.status, next, s.fence).result !== 'accepted') continue;
        writes.push(notBefore(at), ...viewWrites(s, next, undefined, closure, refCont));
      } else {
        writes.unshift(statusGuard(s));
        writes.push(closeCutoffAtCommit(s, closure, refCont));
      }
      if (await store.land(writes) === 'landed') return;
    }
    if (lastSnap) await closeExpiredIfObserved(lastSnap,
      observed ?? observeSnapshotCutoff(lastSnap, await verifiedContinuity()));
  }

  function savedPhoneFate(s: Snapshot, a: AttemptRow): 'keep' | 'retire' | null {
    const { status } = s;
    const terminal = status.state === 'stopped' || status.state === 'expired' || status.state === 'confirmation_needed' ||
      status.state === 'cancelled' || s.hold !== null ||
      (status.pickup?.attempt === a.attempt && (status.state === 'not_sent' || status.state === 'sent' || status.state === 'delivered'));
    let adoptedUnclaimedExpired = false;
    if (a.pickup !== null && a.journal !== null &&
        (s.row.cutoff_closed !== null || s.row.approval_closure !== null)) {
      try {
        adoptedUnclaimedExpired = read<SmsSubmissionJournal>(a.journal).state === 'open';
      } catch {
        adoptedUnclaimedExpired = false;
      }
    }
    if (terminal || a.retired_version !== null || adoptedUnclaimedExpired ||
        (a.pickup === null && (s.row.cutoff_closed !== null || (a.job === null && a.payload === null)))) return 'retire';
    return a.pickup === null ? null : 'keep';
  }

  async function phoneDisposition(id: string, key: string, phone: string): Promise<Result<'keep' | 'retire'>> {
    if (!enabled) return no('unavailable');
    let s = await snapshot(id, key);
    if (!s) return no('not_found');
    let a = s.requestedAttempt;
    if (!a || s.fence.phone !== phone) return no('refused');
    const closure = observeSnapshotCutoff(s, await verifiedContinuity());
    if (closure !== undefined && await closeExpiredIfObserved(s, closure) === 'clash') return no('changed_since');
    // An adopted attempt that was never claimed must not keep the phone's
    // saved copy or the approval alive after its pickup window. Close the
    // open journal as unsubmitted and let the phone retire its copy.
    const afterObserve = await snapshot(id, key);
    if (afterObserve !== null) {
      s = afterObserve;
      a = s.requestedAttempt ?? a;
    }
    if (a.journal !== null && (closure !== undefined || s.row.cutoff_closed !== null) &&
        (s.status.state === 'sending' || s.status.state === 'unknown')) {
      let open = false;
      try {
        open = read<SmsSubmissionJournal>(a.journal).state === 'open';
      } catch {
        open = false;
      }
      if (open) {
        const closed = await settleAttempt(s, a, { kind: 'close_unsubmitted' }, now());
        if (closed.result === 'ok') return ok('retire');
      }
    }
    const saved = savedPhoneFate(s, a);
    if (saved !== null) return ok(saved);
    let withheld: Problem = 'changed_since';
    if (closure === undefined) {
      const allowed = await currentSender(s);
      const postCont = await verifiedContinuity();
      const postSender = observeSnapshotCutoff(s, postCont);
      if (postSender !== undefined) {
        await closeUncollectedPickup(id, key, postSender);
      } else {
        if (allowed.result === 'ok') {
          if (a.job !== null) {
            const beforeClaimed = beforeQuery(read<SmsReservedJob>(a.job).claimed_at);
            const expiryCheck = expiryCommittedCheck(s);
            if (await store.land([...allowed.value, ...continuityGuard(s, postCont!), statusGuard(s), cutoffOpen(s), attemptGuard(a), unopposedGuard(id),
              ...expireAtCutoffWrites(s, postCont, beforeClaimed),
              stillTrue(`SELECT 1 FROM effects_sms_outbox o
                JOIN effects_sms_attempts a ON a.intent = o.intent
                WHERE o.intent = ? AND a.attempt = ?
                  AND (
                    ${expiryCheck.sql}
                    OR (o.cutoff_closed IS NULL AND o.version = ? AND o.status = ? AND a.job IS NOT NULL AND NOT EXISTS (${beforeClaimed.sql}))
                  )`,
              [id, key, ...expiryCheck.values, s.row.version, s.row.status, ...beforeClaimed.values])]) === 'landed') {
              const after = await snapshot(id, key);
              if (after && after.row.cutoff_closed === null && after.requestedAttempt?.job !== null) return ok('keep');
            }
          }
        } else {
          withheld = allowed.result === 'revoked' ? 'refused' : allowed.result;
        }
        const afterCheck = observeSnapshotCutoff(s, await verifiedContinuity());
        if (afterCheck !== undefined) await closeUncollectedPickup(id, key, afterCheck);
      }
    }
    // Retire only on durable evidence. A timely adoption can win while standing or expiry is checked.
    const current = await snapshot(id, key);
    const fate = current?.requestedAttempt ? savedPhoneFate(current, current.requestedAttempt) : null;
    return fate === null ? no(withheld) : ok(fate);
  }

  function projection(prior: SmsStatus, pickup: SmsPickup, receipt: SmsReceipt, at: string): ReceiptStatus | null {
    at = observationFloor(at, prior.at, receipt.at);
    const base = { ...prior, at, version: prior.version + 1, pickup, receipt, conflict: null };
    const { closed_at: _prior, ...fields } = base as typeof base & { closed_at?: string };
    for (const state of ['unknown', 'partial', 'awaiting_send_confirmation', 'sent', 'delivered'] as const) {
      const status = { ...fields, state };
      if (isSmsStatus(status)) return status;
    }
    const closed = { ...fields, state: 'not_sent', closed_at: prior.state === 'not_sent' ? prior.closed_at : at };
    return isSmsStatus(closed) ? closed : null;
  }

  async function attemptStatus(id: string, key: string | null) {
    // Read the exact attempt's last history entry and its later held evidence in one snapshot.
    const rows = await store.rows<{ status: string; journal: string | null; evidence: string | null; observed_at: string | null }>(`
      WITH picked AS (
        SELECT intent, attempt, journal FROM effects_sms_attempts
        WHERE intent = ? AND handed_off = 1 AND (? IS NULL OR attempt = ?)
        ORDER BY retired_version IS NULL DESC, retired_version DESC LIMIT 1
      ) SELECT h.status, p.journal, r.evidence, r.observed_at FROM picked p
      JOIN effects_sms_history h ON h.intent = p.intent AND h.version = (
        SELECT MAX(version) FROM effects_sms_history WHERE intent = p.intent AND json_extract(status, '$.pickup.attempt') = p.attempt
      ) LEFT JOIN effects_sms_held_receipts r ON r.intent = p.intent AND r.attempt = p.attempt
      ORDER BY r.rowid`, id, key, key);
    if (!rows.length) return null;
    const base = read<SmsStatus>(rows[0].status);
    if (!isSmsStatus(base) || !base.pickup) return null;
    const { pickup } = base;
    let { receipt, conflict, state } = base;
    for (const row of rows) {
      if (conflict !== null || row.evidence === null || row.observed_at === null) break;
      const parsed: unknown = read(row.evidence);
      const body = isRecord(parsed) && hasFields(parsed, ['pending_projection']) ? parsed.pending_projection : parsed;
      // Publish only held evidence with a valid saved install observation time (>= adopted_at).
      const observed = observeSmsReceipt(body, pickup, base, row.observed_at);
      if (!observed || observed.parts === 'not_submitted') continue;
      const merged = reconcileSmsReceipt(receipt, observed, pickup, base);
      if (merged.result === 'invalid') continue;
      receipt = merged.receipt;
      if (merged.result === 'conflict') {
        conflict = merged.conflict;
        state = 'conflict';
      } else if (merged.result === 'accepted') {
        const outcome = projection(base, pickup, receipt, receipt.at);
        if (!outcome) throw new Error('Invalid SMS attempt outcome.');
        state = outcome.state;
      }
    }
    if (state === 'not_sent' && receipt !== null) {
      const journal = rows[0].journal === null ? null : read<SmsSubmissionJournal>(rows[0].journal);
      const closed = journal?.state === 'closed' ? observeSmsJournal(journal, pickup, base, receipt.at) : null;
      if (!closed || reconcileSmsReceipt(receipt, closed, pickup, base).result !== 'keep') state = 'unknown';
    }
    return { pickup, state, receipt, conflict };
  }

  type Evidence = { kind: 'receipt'; evidence: unknown } | { kind: 'indeterminate' | 'close_unsubmitted' };
  async function settle(id: string, key: string, phone: string, observation: Evidence): Promise<SettleResult> {
    if (!enabled) return no('unavailable');
    const observedAt = now();
    for (let pass = 0; pass < 2; pass++) {
      const s = await snapshot(id, key);
      if (!s) return no(pass === 0 ? 'not_found' : 'changed_since');
      const a = s.requestedAttempt;
      if (!a || s.fence.phone !== phone) return no(pass === 0 ? 'refused' : 'changed_since');
      const result = await settleAttempt(s, a, observation, observedAt);
      if (result.result === 'ok') return result;
      if (result.result === 'retained') return { result: 'changed_since', retained: true };
      if (result.result === 'deferred') return no('changed_since');
      // A close command applies to one open journal. Evidence can be reconciled against the winning view.
      if (pass === 0 && result.result !== 'changed_since') return result;
      if (observation.kind === 'close_unsubmitted') return result;
    }
    return no('changed_since');
  }

  async function retainedReceipts(id: string, key: string, pickup: SmsPickup, fence: SmsAdoptionFence):
    Promise<{ receipts: SmsReceipt[]; evidence: string[] }> {
    const rows = await store.rows<{ evidence: string; observed_at: string }>(
      'SELECT evidence, observed_at FROM effects_sms_held_receipts WHERE intent = ? AND attempt = ? ORDER BY rowid', id, key);
    const receipts: SmsReceipt[] = [];
    const evidence: string[] = [];
    for (const row of rows) {
      evidence.push(row.evidence);
      const parsed: unknown = read(row.evidence);
      const body = isRecord(parsed) && hasFields(parsed, ['pending_projection']) ? parsed.pending_projection : parsed;
      // Internal compatibility floor only; retainedReceipts feeds heldConflict's boolean check and never escapes as an observation time.
      const observed = observeSmsReceipt(body, pickup, fence, observationFloor(pickup.adopted_at, row.observed_at));
      if (observed && observed.parts !== 'not_submitted') receipts.push(observed);
    }
    return { receipts, evidence };
  }

  // The projected receipt for this pickup is evidence already accepted, even when the held ledger is empty.
  function projectedReceipt(s: Snapshot, pickup: SmsPickup): SmsReceipt | null {
    const receipt = s.status.receipt;
    if (receipt === null || receipt.parts === 'not_submitted') return null;
    if (s.status.pickup?.attempt !== pickup.attempt || receipt.attempt !== pickup.attempt) return null;
    return receipt;
  }

  // Fold the current projection with retained pre-handoff callbacks. Only a real contradiction holds the family.
  function heldConflict(prior: readonly SmsReceipt[], incoming: SmsReceipt, pickup: SmsPickup, fence: SmsAdoptionFence): boolean {
    let kept: SmsReceipt | null = null;
    for (const receipt of prior) {
      if (kept === null) {
        kept = receipt;
        continue;
      }
      const merged = reconcileSmsReceipt(kept, receipt, pickup, fence);
      if (merged.result === 'conflict') return true;
      if (merged.result === 'keep' || merged.result === 'accepted') kept = merged.receipt;
    }
    return kept !== null && reconcileSmsReceipt(kept, incoming, pickup, fence).result === 'conflict';
  }

  // Held receipts for one attempt are append-only: the only write inserts a row and ignores an exact duplicate.
  // The row count therefore still names the set settlement read, without binding each snapshot.
  function sameEvidence(id: string, key: string, evidence: readonly string[]): Write {
    return stillTrue('SELECT 1 WHERE (SELECT COUNT(*) FROM effects_sms_held_receipts WHERE intent = ? AND attempt = ?) = ?',
      [id, key, evidence.length]);
  }

  // Keep valid evidence and the family fence together even if no projection can be committed yet.
  function retainReceipt(a: AttemptRow, evidence: SmsReceiptEvidence, observedAt: string,
    statusWrites: readonly Write[], pending = false, examined?: readonly string[]) {
    const writes = [attemptGuard(a), ...statusWrites];
    if (examined !== undefined) writes.push(sameEvidence(a.intent, a.attempt, examined));
    writes.push(statement(`INSERT INTO effects_sms_held_receipts VALUES (?, ?, ?, ?)
      ON CONFLICT (intent, attempt, evidence) DO NOTHING`, a.intent, a.attempt,
    encode(pending ? { pending_projection: evidence } : evidence), observedAt));
    if (pending) writes.push(scrubFamily(a.intent));
    return store.land(writes);
  }

  // Store a pre-handoff contradiction or follow-up callback without duplicating an existing row.
  function retainPreHandoffConflict(a: AttemptRow, evidence: SmsReceiptEvidence, observedAt: string,
    statusWrites: readonly Write[], examined: readonly string[]) {
    const hasPending = examined.some((row) => {
      const parsed: unknown = read(row);
      return isRecord(parsed) && hasFields(parsed, ['pending_projection']);
    });
    const pending = !hasPending || examined.includes(encode({ pending_projection: evidence }));
    return retainReceipt(a, evidence, observedAt, statusWrites, pending, examined);
  }

  async function settleAttempt(s: Snapshot, a: AttemptRow, observation: Evidence, observedAt: string,
    guards: readonly Write[] = []): Promise<Result<SmsStatus> | { result: 'deferred' } | { result: 'retained' }> {
    if (!a.pickup || !a.journal) return no('refused');
    const observeCutoff = async () => observeSnapshotCutoff(s, await verifiedContinuity());
    await observeCutoff();
    const { intent: id, attempt: key } = a;
    const pickup = read<SmsPickup>(a.pickup);
    const journal = read<SmsSubmissionJournal>(a.journal);
    const retired = a.retired === null ? null : read<Closed>(a.retired);
    const holdOnly = s.status.state === 'conflict' ||
      (a.handed_off === null && (s.committedHold || (s.hold !== null && !s.hasPendingProjection)));
    if (!retired && s.status.state !== 'conflict' && s.status.pickup?.attempt !== key) return no('refused');
    let at = observedAt;
    let planned: SmsSubmissionJournal | null = null;
    if (observation.kind === 'close_unsubmitted') {
      if (s.hold !== null || s.hasHeldEvidence) return no('refused');
      planned = planSmsSubmission(journal, { fence: s.fence, status: s.status }, { kind: 'close_unsubmitted' });
      if (!planned) return no('refused');
      if (at < s.status.at) {
        const seenCutoff = await observeCutoff();
        await closeExpiredIfObserved(s, seenCutoff);
        return { result: 'deferred' };
      }
    }
    const deferredClose = journal.state === 'closed' && journal.receipt.parts !== 'not_submitted' &&
      (s.status.state === 'sending' || s.status.state === 'unknown') && a.handed_off === null;
    if (observation.kind === 'indeterminate') {
      if (deferredClose) {
        if (s.hold !== null || s.hasHeldEvidence) return no('refused');
        if (at < s.status.at) {
          const seenCutoff = await observeCutoff();
          await closeExpiredIfObserved(s, seenCutoff);
          return { result: 'deferred' };
        }
      } else {
        if (journal.state !== 'claimed') return no('refused');
        if (at < pickup.adopted_at) {
          const seenCutoff = await observeCutoff();
          await closeExpiredIfObserved(s, seenCutoff);
          return { result: 'deferred' };
        }
      }
    }
    let validated: SmsReceipt | null = null;
    if (observation.kind === 'receipt') {
      validated = observeSmsReceipt(observation.evidence, pickup, s.fence, pickup.adopted_at);
      if (!validated || validated.parts === 'not_submitted') return no('refused');
      if (s.hasHeldEvidence) {
        const [pending] = await store.rows<{ observed_at: string }>(`SELECT observed_at FROM effects_sms_held_receipts
          WHERE intent = ? AND attempt = ? AND evidence = ?`, id, key, encode({ pending_projection: receiptEvidence(validated) }));
        if (pending && pending.observed_at >= pickup.adopted_at) at = pending.observed_at;
      }
    }
    // Any valid per-part receipt contradicts an open (unclaimed) journal and must persist to fence submission.
    // Custody and the family hold are final once landed; an open journal never projects a per-part receipt.
    if (observation.kind === 'receipt' && journal.state === 'open' && !holdOnly) {
      return await retainReceipt(a, receiptEvidence(validated!), at, [...guards, statusGuard(s)], true) === 'landed' ?
        { result: 'retained' } : no('changed_since');
    }
    if (observation.kind === 'receipt' && at < pickup.adopted_at) {
      const evidence = receiptEvidence(validated!);
      const keptAtAdoption = retired?.receipt ?? s.status.receipt ??
        (journal.state === 'closed' ? observeSmsJournal(journal, pickup, s.fence, pickup.adopted_at) : null);
      const checkedMerge = keptAtAdoption === null ? null : reconcileSmsReceipt(keptAtAdoption, validated!, pickup, s.fence);
      const closedJournalAtAdoption = deferredClose && s.status.receipt !== null ?
        observeSmsJournal(journal, pickup, s.fence, pickup.adopted_at) : null;
      const checkedJournal = closedJournalAtAdoption === null ? null :
        reconcileSmsReceipt(closedJournalAtAdoption, validated!, pickup, s.fence);
      // A rolled-back clock uses the same compatibility decision as a normal landing.
      // A duplicate or a stronger compatible report must not become a second pending hold.
      let contradicts = !holdOnly && (checkedMerge?.result === 'conflict' || checkedJournal?.result === 'conflict');
      let examined: readonly string[] | undefined;
      if (!holdOnly && a.handed_off === null && journal.state === 'claimed') {
        const retained = await retainedReceipts(id, key, pickup, s.fence);
        examined = retained.evidence;
        if (!contradicts) {
          const projected = projectedReceipt(s, pickup);
          const prior = projected === null ? retained.receipts : [projected, ...retained.receipts];
          contradicts = heldConflict(prior, validated!, pickup, s.fence);
        }
      }
      if (contradicts) {
        if (a.handed_off === null && journal.state === 'claimed' && examined !== undefined) {
          return await retainPreHandoffConflict(a, evidence, at, [...guards, statusGuard(s)], examined) === 'landed' ?
            { result: 'retained' } : no('changed_since');
        }
        return await retainReceipt(a, evidence, at, [...guards, statusGuard(s)], true, examined) === 'landed' ?
          { result: 'deferred' } : no('changed_since');
      }
      if (!holdOnly && a.handed_off === null && journal.state === 'claimed' && !s.hasHeldEvidence &&
          validated!.parts !== 'not_submitted' && validated!.parts.some((part) => part.send === 'sent' || part.delivery)) {
        return await retainReceipt(a, evidence, at, [...guards, statusGuard(s)], false, examined) === 'landed' ?
          { result: 'deferred' } : no('changed_since');
      }
      if (holdOnly && a.handed_off === null) {
        return await retainReceipt(a, evidence, at, [...guards, statusGuard(s)]) === 'landed' ?
          ok(s.status) : no('changed_since');
      }
      if (!holdOnly && checkedMerge?.result === 'keep' && (retired || s.status.receipt !== null)) {
        return await closeExpiredIfObserved(s, await observeCutoff()) === 'clash' ? no('changed_since') : ok(s.status);
      }
      const seenCutoff = await observeCutoff();
      await closeExpiredIfObserved(s, seenCutoff);
      return { result: 'deferred' };
    }
    const incoming = observation.kind === 'receipt' ? observeSmsReceipt(observation.evidence, pickup, s.fence, at) :
      observeSmsJournal(planned ?? journal, pickup, s.fence, at);
    if (!incoming || (observation.kind === 'receipt' && incoming.parts === 'not_submitted')) return no('refused');
    // A purely unresolved per-part receipt carries no outcome and must not displace a still-live claimant before handoff.
    if (observation.kind === 'receipt' && !holdOnly && a.handed_off === null && journal.state === 'claimed' &&
        s.status.state === 'sending' && !s.hasHeldEvidence &&
        incoming.parts !== 'not_submitted' && incoming.parts.every((part) => part.send === 'unknown' && !part.delivery)) {
      return await closeExpiredIfObserved(s, await observeCutoff()) === 'clash' ? no('changed_since') : ok(s.status);
    }
    const beforeHandoff = !holdOnly && a.handed_off === null && journal.state === 'claimed' && (
      (incoming.parts !== 'not_submitted' && incoming.parts.some((part) => part.send === 'sent' || part.delivery)) ||
      s.hasHeldEvidence);
    if (holdOnly || beforeHandoff) {
      if (incoming.parts === 'not_submitted') return no('refused');
      // An indeterminate journal check carries no new callback evidence once the attempt is already held or left sending.
      if (observation.kind === 'indeterminate' && (holdOnly || s.status.state !== 'sending')) {
        return await closeExpiredIfObserved(s, await observeCutoff()) === 'clash' ? no('changed_since') : ok(s.status);
      }
      // The committed projection is the uncertain journal, so two contradictory callbacks cannot become sent, not_sent or conflict.
      // Preserve both and fence the family. The owner read shows that hold while the handoff marker stays unset.
      // A competing insert clashes with the evidence list this attempt already read, and settlement reconciles once before acknowledging.
      let examined: readonly string[] | undefined;
      if (beforeHandoff && !holdOnly) {
        const retained = await retainedReceipts(id, key, pickup, s.fence);
        examined = retained.evidence;
        const projected = projectedReceipt(s, pickup);
        const prior = projected === null ? retained.receipts : [projected, ...retained.receipts];
        if (heldConflict(prior, incoming, pickup, s.fence)) {
          return await retainPreHandoffConflict(a, receiptEvidence(incoming), incoming.at, [...guards, statusGuard(s)], examined) === 'landed' ?
            { result: 'retained' } : no('changed_since');
        }
      }
      const seenCutoff = await observeCutoff();
      const settleCont = await verifiedContinuity();
      let next = s.status;
      let statusWrites: Write[] = beforeHandoff && !holdOnly ? [statusGuard(s), closeCutoffAtCommit(s, seenCutoff, settleCont)] : [statusGuard(s)];
      if (beforeHandoff && s.status.state === 'sending') {
        const uncertain = observeSmsJournal(journal, pickup, s.fence, at);
        const projected = uncertain && projection(s.status, pickup, uncertain, at);
        if (!projected || reconcileSmsStatus(s.status, projected, s.fence).result !== 'accepted') return no('changed_since');
        next = projected;
        statusWrites = [stillTrue(noCommittedHold, [id]), ...viewWrites(s, next, undefined, seenCutoff, settleCont)];
      }
      if (await retainReceipt(a, receiptEvidence(incoming), incoming.at, [...guards, ...statusWrites], false, examined) === 'landed') {
        return ok(next);
      }
      if (!holdOnly) {
        const afterClashCutoff = await observeCutoff();
        await closeExpiredIfObserved(s, afterClashCutoff);
      }
      return no('changed_since');
    }
    if (observation.kind === 'receipt' && deferredClose && !holdOnly && s.status.receipt !== null) {
      const closedReceipt = observeSmsJournal(journal, pickup, s.fence, observationFloor(s.status.at, at));
      if (closedReceipt && reconcileSmsReceipt(closedReceipt, incoming, pickup, s.fence).result === 'conflict') {
        return await retainReceipt(a, receiptEvidence(incoming), incoming.at, [...guards, statusGuard(s)], true) === 'landed' ?
          { result: 'retained' } : no('changed_since');
      }
    }
    const kept = retired?.receipt ?? s.status.receipt ??
      (observation.kind === 'receipt' ? observeSmsJournal(journal, pickup, s.fence, at) : null);
    const merged = reconcileSmsReceipt(kept, incoming, pickup, s.fence);
    if (merged.result === 'invalid') return no('refused');
    if ((merged.result === 'keep' && (retired || s.status.receipt !== null)) || (retired && merged.result !== 'conflict')) {
      return await closeExpiredIfObserved(s, await observeCutoff()) === 'clash' ? no('changed_since') : ok(s.status);
    }
    let transition: SmsStatusTransition | undefined;
    let next: SmsStatus | null;
    if (merged.result === 'conflict') {
      const { stop: _stop, ...acceptance } = s.fence;
      next = { ...acceptance, expires_at: s.status.expires_at,
        at: observationFloor(s.status.at, merged.receipt.at, merged.conflict.at), version: s.row.version + 1, state: 'conflict',
        pickup, receipt: merged.receipt, conflict: merged.conflict };
      if (retired && s.status.pickup) transition = { intent: id, kind: 'older_attempt_conflict',
        from_version: s.row.version, to_version: next.version, from_attempt: s.status.pickup.attempt, to_attempt: key };
    } else {
      next = projection(s.status, pickup, merged.receipt, at);
      if (next?.state === 'not_sent' && at < next.closed_at) {
        const seenCutoff = await observeCutoff();
        await closeExpiredIfObserved(s, seenCutoff);
        return { result: 'deferred' };
      }
      if (next?.state === 'not_sent' && !planned && journal.state !== 'closed') {
        const { at: _time, ...evidence } = merged.receipt;
        planned = planSmsSubmission(journal, { fence: s.fence, status: s.status }, { kind: 'close_unsent', receipt: evidence });
        if (!planned) return no('changed_since');
      }
    }
    if (!next || reconcileSmsStatus(s.status, next, s.fence, transition, fromDecision(s, a).findRetiredAttempt).result !== 'accepted') {
      if (merged.result === 'conflict' && observation.kind === 'receipt') {
        return await retainReceipt(a, receiptEvidence(incoming), incoming.at, [statusGuard(s)], true) === 'landed' ?
          { result: 'deferred' } : no('changed_since');
      }
      const seenCutoff = await observeCutoff();
      await closeExpiredIfObserved(s, seenCutoff);
      return no('changed_since');
    }
    const seenCutoff = await observeCutoff();
    const settleCont = await verifiedContinuity();
    const writes = [...guards, attemptGuard(a), ...viewWrites(s, next, transition, seenCutoff, settleCont)];
    if (observation.kind === 'close_unsubmitted') {
      writes.unshift(stillTrue(noHold, [id]), stillTrue(`SELECT 1 WHERE NOT EXISTS (${heldEvidence})`, [id, key]),
        notBefore(next.state === 'not_sent' ? next.closed_at : at));
    } else {
      if (a.handed_off === null) {
        writes.unshift(stillTrue(next.state === 'not_sent' ? noHold : noCommittedHold, [id]));
        if (journal.state === 'claimed' || next.state === 'not_sent') {
          writes.unshift(stillTrue(`SELECT 1 WHERE NOT EXISTS (${heldEvidence})`, [id, key]));
        }
      }
      if (next.state === 'not_sent') writes.unshift(notBefore(next.closed_at));
    }
    if (planned) writes.push(statement('UPDATE effects_sms_attempts SET journal = ? WHERE intent = ? AND attempt = ?',
      encode(planned), id, key));
    if (next.state === 'conflict') writes.push(scrubFamily(id));
    if (await store.land(writes) === 'landed') return ok(next);
    const afterClashCutoff = await observeCutoff();
    await closeExpiredIfObserved(s, afterClashCutoff);
    return no('changed_since');
  }

  const onKeptReplay = { text_send: keptReplay } as const;

  return {
    work, onKeptReplay, keptFingerprint, inspectApproval: track(inspectApproval),
    inspectStoredApproval: track(inspectStoredApproval), sendReplacement: track(send),
    pending: track(pending), reserve: track(reserve), verifyActiveReservation: track(verifyActiveReservation),
    verifyReservation: track(verifyReservation), adopt: track(adopt), claim: track(claim), settle: track(settle),
    handoff: track(beginSubmission), activeJob: track(activeJob),
    sweepExpired: track(sweepExpired), phoneDisposition: track(phoneDisposition),
    cutoffCheckpoint(): SmsCutoffCheckpoint {
      return { entries: [...cutoffState.entries], overflowFloors: cutoffState.overflowFloors.slice() };
    },
    expire: track(async (id: string): Promise<Result<SmsStatus>> => {
      if (!enabled) return no('unavailable');
      const s = await snapshot(id);
      if (!s) return no('not_found');
      const closure = observeSnapshotCutoff(s, await verifiedContinuity());
      const res = await expiry(s, closure);
      return res.result === 'ok' ? ok(res.value) : res;
    }),
    history: track(async (id: string, after: number = 0): Promise<HistoryEntry[]> => {
      const rows = await store.rows<{ status: string; transition: string | null }>(
        'SELECT status, transition FROM effects_sms_history WHERE intent = ? AND version > ? ORDER BY version LIMIT 100', id, after);
      return rows.map((row) => ({ status: read(row.status), transition: row.transition === null ? null : read(row.transition) }));
    }),
  };
}

export function smsWork(store: Store, simulation?: SmsSimulation): Readonly<Record<string, Work>> {
  return smsOutbox(store, simulation).work;
}
