import type { Call, KeptAnswerCheck, Operation, Outcome, Work, Write } from '../../../contracts/operation.ts';
import { checkSmsEvidence, isSmsJob, isSmsText, smsHash, smsJobDigest, SMS_MAX_TEXT_BYTES, SMS_PICKUP_WINDOW_MS } from '../../../contracts/sms-send.ts';
import type { SmsJob, SmsOrigin, SmsReceiptEvidence } from '../../../contracts/sms-send.ts';
import { OWNER_SESSION_FRESH } from '../../access/src/access.ts';
import { stillTrue } from '../../store/src/store.ts';
import type { Store, Value } from '../../store/src/store.ts';
import { field, smsScope, sourceFields } from './sms-preview.ts';
import type { SmsResolution, SmsSelection } from './sms-preview.ts';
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


export const SMS_NOW_MS = "CAST(strftime('%s','now') AS INTEGER)*1000 + CAST(substr(strftime('%f','now'),4,3) AS INTEGER)";
const windowMs = SMS_PICKUP_WINDOW_MS;
const liveOwner = (id: string) => `SELECT 1 FROM access_sessions WHERE id = ${id} AND ${OWNER_SESSION_FRESH}`;

// Host-only step 32 follows all released Effects steps, including the
// Host-owned recovery step. None of the former SMS rows become v2 work.
export const hostedSmsStep = [
  `CREATE TABLE effects_sms_items (
    id TEXT PRIMARY KEY NOT NULL, session_id TEXT, origin_key TEXT NOT NULL,
    maker_id TEXT NOT NULL, maker_name TEXT NOT NULL, version INTEGER NOT NULL CHECK (version >= 1),
    digest TEXT NOT NULL, payload TEXT, line TEXT NOT NULL, phone TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('draft', 'proposed', 'queued', 'claimed', 'cancelled', 'denied',
      'expired', 'revoked', 'sent', 'not_sent', 'unknown')),
    created_ms INTEGER NOT NULL, last_ms INTEGER NOT NULL, approved_ms INTEGER,
    attempt TEXT UNIQUE, claimed_ms INTEGER, receipt TEXT,
    CHECK (state != 'proposed' OR session_id IS NULL),
    CHECK (state NOT IN ('draft', 'queued') OR session_id IS NOT NULL),
    CHECK ((state IN ('draft','proposed','queued')) = (payload IS NOT NULL)),
    CHECK ((approved_ms IS NULL) = (attempt IS NULL))
  ) STRICT`,
  'CREATE INDEX effects_sms_items_session ON effects_sms_items (session_id, origin_key, state)',
  'CREATE INDEX effects_sms_items_phone ON effects_sms_items (phone, state, approved_ms)',
  "CREATE UNIQUE INDEX effects_sms_items_draft ON effects_sms_items (session_id, origin_key) WHERE state = 'draft'",
  "CREATE UNIQUE INDEX effects_sms_items_unresolved ON effects_sms_items (origin_key) WHERE state IN ('queued','claimed','unknown')",
  `CREATE TRIGGER effects_sms_items_end_session AFTER DELETE ON access_sessions BEGIN
    UPDATE effects_sms_items SET state = CASE state WHEN 'draft' THEN 'cancelled' ELSE 'revoked' END,
      payload = NULL, last_ms = MAX(last_ms, ${SMS_NOW_MS})
      WHERE session_id = OLD.id AND state IN ('draft', 'queued');
  END`,
] as const;

// Host-only step 33 is additive. Keep the released table and rows intact.
export const hostedSmsReadIndexes = [
  "CREATE INDEX IF NOT EXISTS effects_sms_items_proposed ON effects_sms_items (created_ms, id) WHERE state = 'proposed';",
  "CREATE INDEX IF NOT EXISTS effects_sms_items_conflict ON effects_sms_items (origin_key) WHERE json_extract(receipt, '$.conflict') = 1;",
] as const;

export const smsUnavailable = 'Outbound text sending is unavailable on this install.';
export const smsUnknown = 'Send status unknown — check your phone before sending again';
const results = {
  saved: 'The text draft was saved.',
  cancelled: 'The text was cancelled before the phone claimed it.',
  found: 'The saved text status was read.',
  not_found: 'No saved text matched.',
  changed_since: 'The text or its reviewed source changed. Review it again.',
  accepted: 'The exact text was approved and queued.',
  unresolved: 'A text from this original still has an unresolved send status.',
  unavailable: smsUnavailable,
} as const;
const statusWords: Partial<Record<State, string>> = {
  queued: 'The text is queued. The phone has not sent it yet.',
  sent: 'The phone reported that the text was sent.',
  expired: 'The queued text expired before the phone claimed it.',
  unknown: smsUnknown,
};

const approvalResults = { accepted: results.accepted, changed_since: results.changed_since,
  unresolved: results.unresolved, unavailable: smsUnavailable };
const cancelResults = { cancelled: results.cancelled, found: results.found, not_found: results.not_found, unavailable: smsUnavailable };

const editable = {
  id: field('The saved text ID.'), version: { kind: 'count', meaning: 'The reviewed version.', required: true, min: 1, max: 2_147_483_647 },
  digest: field('The exact saved version digest.', 64),
} as const;
const ownerWrite = {
  ...smsScope, level: 'you', changes: true, request_id: true,
  not_kept: ['unavailable', 'changed_since'],
} as const;
const ownerRead = { ...smsScope, level: 'you', changes: false, request_id: false, bookkeeping: true } as const;
const intent = { intent: field('The approved intent ID.') };
const resolveResults = {
  resolved: 'The original approval outcome was recovered.',
  retired: 'The earlier approval was stopped. Review the text before sending again.',
  not_found: 'No approval matched this view and original.',
  unavailable: smsUnavailable,
};
export const smsTextField = { ...field('The exact text to review.', SMS_MAX_TEXT_BYTES), min: 0, lines: 'many', keep_space: true } as const;

export const smsOperations: readonly Operation[] = [
  { ...ownerWrite, name: 'text_draft_save', meaning: 'Save exact words for this sign-in and original.',
    input: { ...sourceFields, id: { ...editable.id, required: false }, version: { ...editable.version, required: false },
      line: field('The selected sending line.'), phone: field('The selected phone.'),
      sender_binding: field('The selected pairing generation.'), to: field('The reviewed E.164 recipient.', 16),
      revision: field('The reviewed source revision.', 64), text: smsTextField },
    results: { saved: results.saved, changed_since: results.changed_since, unavailable: smsUnavailable } },
  { ...ownerRead, name: 'text_draft_get', meaning: 'Read this sign-in’s editable text draft for an original.',
    input: { key: field('The original key from text_send_preview.', 64) },
    results: { found: 'The editable draft was read.', not_found: results.not_found, unavailable: smsUnavailable } },
  { ...ownerWrite, name: 'text_draft_discard', meaning: 'Discard an exact editable text draft.',
    input: editable, results: { cancelled: results.cancelled, changed_since: results.changed_since, unavailable: smsUnavailable } },
  { ...ownerWrite, name: 'text_send', meaning: 'Approve and queue one exact saved text.',
    input: { ...editable, confirm: { kind: 'yes_no', required: true, meaning: 'The person confirmed this exact text and destination.' } },
    results: approvalResults, not_kept: ['unavailable'] },
  { ...ownerWrite, name: 'text_send_cancel', meaning: 'Cancel a queued text before the phone claims it.',
    input: intent, results: cancelResults, not_kept: ['unavailable'] },
  { ...smsScope, level: 'you', changes: false, request_id: false, name: 'text_send_status', meaning: 'Read the saved status of an approved text.',
    input: intent, results: { found: results.found, not_found: results.not_found, unavailable: smsUnavailable } },
  { ...ownerRead, name: 'text_send_resolve', meaning: 'Check the outcome of an earlier approval and retire its request ID if missing.',
    input: { ...intent, version: editable.version, digest: editable.digest, key: field('The original key.', 64),
      approval_id: field('The earlier approval request ID.'),
      approval: { kind: 'choice', meaning: 'The earlier approval operation.', required: true, choices: ['text_send', 'text_action_decide'] } },
    results: resolveResults },
  { ...ownerRead, name: 'text_send_origin', meaning: 'Return to the saved original of an approved text.',
    input: intent, results: { found: 'The approved original was read.', not_found: results.not_found, unavailable: smsUnavailable } },
  { ...ownerRead, name: 'text_send_attempt_status', meaning: 'Read the saved evidence of an approved text attempt.',
    input: { ...intent, attempt: field('An exact attempt ID, when known.', 100, false) },
    results: { found: results.found, not_found: results.not_found, unavailable: smsUnavailable } },
];

type State = 'draft' | 'proposed' | 'queued' | 'claimed' | 'cancelled' | 'denied' | 'expired' | 'revoked' | 'sent' | 'not_sent' | 'unknown';
type Payload = SmsSelection & { text: string; lineName?: string };
type Receipt = { origin: SmsOrigin; source_line: string; part_count?: number; claim?: string; evidence?: SmsReceiptEvidence | null; conflict?: true };
type Item = {
  id: string; session_id: string | null; origin_key: string; maker_id: string; maker_name: string;
  version: number; digest: string; payload: string | null; line: string; phone: string; state: State;
  created_ms: number; last_ms: number; approved_ms: number | null; attempt: string | null; claimed_ms: number | null; receipt: string | null;
};
type Claim = { id: string; grant: string; matches: boolean; count: number };

const q = (sql: string, ...values: Value[]): Write => ({ sql, values });
const outcome = (result: string, description?: string, fields?: Record<string, unknown>): Outcome =>
  ({ answer: { ...fields, result, description: description ?? results[result as keyof typeof results] ?? smsUnavailable } });
export const smsOff: Work = async () => outcome('unavailable');

const iso = (ms: number) => new Date(ms).toISOString();
const unsafe = `(${SMS_NOW_MS}) < i.last_ms`;
const unclaimable = `i.approved_ms IS NULL OR (${SMS_NOW_MS}) < i.approved_ms OR (${SMS_NOW_MS}) >= i.approved_ms + ${windowMs} OR ${unsafe}`;
const conflicting = "json_extract(receipt, '$.conflict') = 1";
const table = 'effects_sms_items';
const active = "state IN ('queued','claimed','unknown')";
const conflictsFor = (key: string) => `SELECT 1 FROM ${table} prior WHERE prior.origin_key = ${key} AND ${conflicting}`;
const unresolvedFor = (key: string) => `(EXISTS (${conflictsFor(key)}) OR EXISTS (SELECT 1 FROM ${table} WHERE origin_key = ${key} AND ${active}))`;
const invalidQueue = (pair: Write) => `NOT EXISTS (${liveOwner('i.session_id')}) OR NOT EXISTS (${pair.sql}) OR EXISTS (${conflictsFor('i.origin_key')} AND prior.id <> i.id)`;
const proposalExpired = `(${SMS_NOW_MS}) >= created_ms + ${windowMs} OR (${SMS_NOW_MS}) < last_ms`;
const proposalUpdate = `UPDATE ${table} SET state = 'expired', payload = NULL,
  last_ms = MAX(last_ms, ${SMS_NOW_MS}) WHERE state = 'proposed' AND (${proposalExpired})`;
const proposalCap = 20;
const liveProposalCount = `(SELECT count(*) FROM ${table} WHERE state = 'proposed' AND NOT (${proposalExpired}))`;

export async function pruneSmsPayloads(store: Store, resolution: SmsResolution): Promise<void> {
  const queue = await checkQueue(resolution, q('1 = 1'));
  await store.land([
    q(proposalUpdate),
    q(`UPDATE ${table} AS i SET
      state = 'cancelled',
      payload = NULL, last_ms = MAX(last_ms, ${SMS_NOW_MS})
      WHERE i.state = 'draft' AND NOT EXISTS (${liveOwner('i.session_id')})`),
    ...queue,
  ]);
}

function recorded(answers: Readonly<Record<string, string>>, result: Write, writes: readonly Write[], id: string,
  fields: Record<string, unknown> = {}, includeFor?: string, landedFields?: Write): Outcome {
  return {
    // The door validates the actual result read from the same batch.
    answer: { result: Object.keys(answers)[0]!, description: 'Read the landed result.' },
    on: `sms:${id}`, writes,
    recordedAnswer: q(`SELECT json_patch(
      json_patch(CASE WHEN ? IS NULL OR result = ? THEN ? ELSE '{}' END,
        COALESCE((${landedFields?.sql ?? 'NULL'}), '{}')),
      json_object('result', result, 'description', json_extract(?, '$.' || result)))
      FROM (SELECT (${result.sql}) AS result)`, includeFor ?? null, includeFor ?? null, JSON.stringify(fields),
      ...(landedFields?.values ?? []), JSON.stringify(answers), ...result.values),
  };
}

async function checkQueue(resolution: SmsResolution, filter: Write, phone?: string, claim?: Claim, returning = '', cancel = false): Promise<readonly [Write, Write]> {
    const pair = await resolution.pairing(phone);
    const selectClaim = claim?.matches === true ? "WHEN i.id = ? THEN 'claimed'" : '';
    return [pair.current, q(`WITH checked AS MATERIALIZED (
        SELECT i.id, CASE
          WHEN ${unclaimable} THEN 'expired'
          WHEN ${invalidQueue(pair)} THEN 'revoked'
          ${selectClaim}
          ELSE '${cancel ? 'cancelled' : 'queued'}' END AS next
        FROM ${table} i WHERE i.state = 'queued' AND (${filter.sql})
      )
      UPDATE ${table} AS i SET state = c.next, last_ms = MAX(i.last_ms, ${SMS_NOW_MS}),
        payload = CASE WHEN c.next = 'queued' THEN i.payload ELSE NULL END,
        claimed_ms = CASE WHEN c.next = 'claimed' THEN (${SMS_NOW_MS}) ELSE i.claimed_ms END,
        receipt = CASE WHEN c.next = 'claimed' THEN json_set(i.receipt, '$.claim', ?, '$.part_count', ?) ELSE i.receipt END
      FROM checked c WHERE i.id = c.id
      ${claim?.matches === false ? "AND c.next <> 'queued'" : ''} ${returning}`,
      ...pair.values, ...(claim?.matches === true ? [claim.id] : []), ...filter.values, claim?.grant ?? null, claim?.count ?? null)];
}

export function smsOutbox(store: Store, resolution?: SmsResolution) {
  const read = async (id: unknown) => (await store.rows<Item & { rewound: number }>(
    `SELECT *, (${SMS_NOW_MS}) < last_ms AS rewound FROM ${table} WHERE id = ?`, String(id)))[0];
  const proposalChecks = q(proposalUpdate);
  const check = (filter: Write, phone?: string, claim?: Claim, returning?: string, cancel?: boolean) =>
    checkQueue(resolution!, filter, phone, claim, returning, cancel);

  const exactDraft = (row: Item) => stillTrue(`SELECT 1 FROM ${table} WHERE id = ? AND session_id = ? AND state = 'draft'
    AND version = ? AND digest = ?`, [row.id, row.session_id, row.version, row.digest]);
  const draftAnswer = (row: Pick<Item, 'id' | 'version' | 'digest'>) => ({ id: row.id, version: row.version, digest: row.digest });

  async function select(input: Record<string, unknown>, explicit: boolean) {
    if (!isSmsText(input.text)) return null;
    const place = await resolution!.choices(input);
    if (!place) return null;
    const choices = place.choices.filter(({ choice }) =>
      (input.line === undefined || input.line === choice.line) && (input.to === undefined || input.to === choice.to) &&
      (!explicit || (input.phone === choice.phone && input.sender_binding === choice.sender_binding && input.revision === choice.revision)));
    if (choices.length !== 1) return null;
    const [{ choice, guards }] = choices as [typeof choices[number]];
    const { line, lineName, phone, to, revision, sender_binding } = choice;
    const payload: Payload = { origin: place.origin, source_line: place.source_line, line, lineName, phone, to, revision, sender_binding, text: input.text };
    return { payload, guards, key: place.key, digest: await smsHash(['sms review v2', payload]) };
  }

  const insert = (id: string, session: string | null, maker: string, name: string,
    chosen: NonNullable<Awaited<ReturnType<typeof select>>>, proposed = false) => q(`INSERT INTO ${table}
    (id, session_id, origin_key, maker_id, maker_name, version, digest, payload, line, phone, state, created_ms, last_ms)
    SELECT ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, (${SMS_NOW_MS}), (${SMS_NOW_MS})
    ${proposed ? `WHERE (SELECT count(*) FROM ${table} WHERE state = 'proposed') < ${proposalCap}` : ''}`,
    id, session, chosen.key, maker, name, chosen.digest, JSON.stringify(chosen.payload), chosen.payload.line, chosen.payload.phone,
    proposed ? 'proposed' : 'draft');

  async function save({ caller, input }: Call): Promise<Outcome> {
    if (caller.kind !== 'you') return outcome('not_allowed', 'This text draft belongs to an owner sign-in.');
    if (!isSmsText(input.text)) return outcome('invalid_input', 'Enter nonblank text of at most 2048 UTF-8 bytes.');
    const chosen = await select(input, true);
    if (!chosen) return outcome('changed_since');
    if (input.id === undefined && input.version === undefined) {
      const id = crypto.randomUUID().replaceAll('-', '');
      const existing = `SELECT 1 FROM ${table} WHERE session_id = ? AND origin_key = ? AND state = 'draft'`;
      if ((await store.rows(existing, caller.session, chosen.key)).length > 0) return outcome('changed_since');
      return { ...outcome('saved', undefined, draftAnswer({ id, version: 1, digest: chosen.digest })), on: `sms:${id}`, writes: [
        ...chosen.guards, stillTrue(`SELECT 1 WHERE NOT EXISTS (${existing})`, [caller.session, chosen.key]),
        insert(id, caller.session, 'you', 'You', chosen),
      ] };
    }
    const row = await read(input.id);
    if (!row || row.state !== 'draft' || row.session_id !== caller.session || row.origin_key !== chosen.key || row.version !== input.version || row.rewound) {
      return outcome('changed_since');
    }
    return { ...outcome('saved', undefined, draftAnswer({ id: row.id, version: row.version + 1, digest: chosen.digest })), on: `sms:${row.id}`,
      writes: [...chosen.guards, exactDraft(row), q(`UPDATE ${table} SET version = version + 1, digest = ?, payload = ?,
        line = ?, phone = ?, last_ms = (${SMS_NOW_MS}) WHERE id = ? AND (${SMS_NOW_MS}) >= last_ms`, chosen.digest, JSON.stringify(chosen.payload),
        chosen.payload.line, chosen.payload.phone, row.id)],
      finalCheck: stillTrue(`SELECT 1 FROM ${table} WHERE id = ? AND version = ?`, [row.id, row.version + 1]) };
  }

  async function getDraft({ caller, input }: Call): Promise<Outcome> {
    if (caller.kind !== 'you') return outcome('not_allowed', 'This text draft belongs to an owner sign-in.');
    return { ...outcome('found'), afterLanding: async () => {
      const key = String(input.key);
      const [row] = await store.rows<Item>(`SELECT * FROM ${table} WHERE session_id = ? AND origin_key = ?
        AND state = 'draft' AND EXISTS (${liveOwner('session_id')})`, caller.session, key);
      const [blocker] = await store.rows<Pick<Item, 'id'>>(`SELECT COALESCE(
        (SELECT id FROM ${table} WHERE origin_key = ? AND ${conflicting} LIMIT 1),
        (SELECT id FROM ${table} WHERE origin_key = ? AND ${active}
          AND (state <> 'queued' OR (${SMS_NOW_MS}) < approved_ms + ${windowMs}) LIMIT 1)
        ) AS id WHERE EXISTS (${liveOwner('?')})`, key, key, caller.session);
      const [previous] = await store.rows<Pick<Item, 'id' | 'attempt'>>(`SELECT id, attempt FROM ${table}
        WHERE session_id = ? AND origin_key = ? AND approved_ms IS NOT NULL AND EXISTS (${liveOwner('session_id')})
        ORDER BY approved_ms DESC, id LIMIT 1`, caller.session, key);
      const stamps = { ...(blocker?.id ? { blocker: { intent: blocker.id } } : {}),
        ...(previous ? { latest: { intent: previous.id, attempt: previous.attempt } } : {}) };
      return row?.payload == null ? outcome('not_found', undefined, stamps).answer : outcome('found', 'The editable draft was read.',
        { ...draftAnswer(row), draft: JSON.parse(row.payload), ...stamps }).answer;
    } };
  }

  async function discard({ caller, input }: Call): Promise<Outcome> {
    const row = await read(input.id);
    if (caller.kind !== 'you' || row?.session_id !== caller.session || row.state !== 'draft' ||
        row.digest !== input.digest || row.version !== input.version || row.rewound) return outcome('changed_since');
    return { ...outcome('cancelled'), on: `sms:${row.id}`, writes: [
      exactDraft(row), q(`UPDATE ${table} SET state = 'cancelled', payload = NULL, last_ms = (${SMS_NOW_MS})
        WHERE id = ? AND (${SMS_NOW_MS}) >= last_ms`, row.id),
    ], finalCheck: stillTrue(`SELECT 1 FROM ${table} WHERE id = ? AND state = 'cancelled'`, [row.id]) };
  }

  async function approve(call: Call, proposal: boolean, answers: Readonly<Record<string, string>>): Promise<Outcome> {
    const { caller, input } = call;
    const action = proposal ? 'action' : 'id';
    const result = proposal ? 'approved' : 'accepted';
    const before = proposal ? 'proposed' : 'draft';
    const row = await read(input[action]);
    if (caller.kind !== 'you' || (!proposal && input.confirm !== true) || !row ||
        (proposal ? row.maker_id === 'you' : row.maker_id !== 'you') ||
        (row.session_id !== caller.session && !(proposal && row.session_id === null))) return outcome('changed_since', answers.changed_since);
    if (row.version !== input.version || row.digest !== input.digest) return outcome('changed_since', answers.changed_since);
    if (row.attempt !== null) return outcome(result, answers[result],
      { intent: row.id, attempt: row.attempt, ...(proposal ? { action: row.id } : {}) });
    if (row.state !== before || row.payload === null) return outcome(proposal ? 'unknown_action' : 'changed_since', answers[proposal ? 'unknown_action' : 'changed_since']);
    const payload = JSON.parse(row.payload) as Payload;
    const guards = await resolution!.recheck(payload);
    const attempt = crypto.randomUUID().replaceAll('-', '');
    const queue = await check(q('i.origin_key = ?', row.origin_key));
    const expected = stillTrue(`SELECT 1 FROM ${table} WHERE id = ? AND state = ? AND version = ? AND digest = ? AND session_id IS ?`,
      [row.id, before, row.version, row.digest, row.session_id]);
    // An exact decision advances the clock even when the draft stays editable.
    const writes: Write[] = [...(guards ?? []), expected, ...queue, q(`WITH approval AS MATERIALIZED (
      SELECT id, CASE
        ${proposal ? `WHEN ${proposalExpired} THEN 'expired'` : ''}
        WHEN ? AND (${SMS_NOW_MS}) >= last_ms AND NOT ${unresolvedFor('candidate.origin_key')} THEN 'queued'
        ELSE state END AS next
      FROM ${table} candidate WHERE id = ?
    )
    UPDATE ${table} AS i SET state = a.next, last_ms = MAX(i.last_ms, ${SMS_NOW_MS}),
      payload = CASE WHEN a.next = 'expired' THEN NULL ELSE i.payload END,
      session_id = CASE WHEN a.next = 'queued' THEN ? ELSE i.session_id END,
      attempt = CASE WHEN a.next = 'queued' THEN ? ELSE i.attempt END,
      approved_ms = CASE WHEN a.next = 'queued' THEN (${SMS_NOW_MS}) ELSE i.approved_ms END,
      receipt = CASE WHEN a.next = 'queued' THEN ? ELSE i.receipt END
    FROM approval a WHERE i.id = a.id`,
    Number(guards !== null), row.id, caller.session, attempt,
    JSON.stringify({ origin: payload.origin, source_line: payload.source_line } satisfies Receipt))];
    const chosen = q(`SELECT CASE WHEN attempt = ? THEN ? WHEN state = 'expired' AND ? THEN 'unknown_action'
      WHEN ${unresolvedFor('?')} THEN 'unresolved'
      ELSE 'changed_since' END FROM ${table} WHERE id = ?`, attempt, result, Number(proposal),
    row.origin_key, row.origin_key, row.id);
    return recorded(answers, chosen, writes, row.id,
      { intent: row.id, attempt, ...(proposal ? { action: row.id } : {}) }, result);
  }

  async function cancel({ caller, input }: Call): Promise<Outcome> {
    const row = await read(input.intent);
    if (caller.kind !== 'you' || row?.approved_ms == null || row.session_id !== caller.session) return outcome('not_found');
    const checked = await check(q('i.id = ? AND i.session_id = ?', row.id, caller.session), undefined, undefined, '', true);
    return recorded(cancelResults, q(`SELECT CASE state WHEN 'cancelled' THEN 'cancelled' ELSE 'found' END FROM ${table} WHERE id = ?`, row.id),
      checked,
      row.id, { intent: row.id }, undefined,
      q(`SELECT json_object('state', CASE WHEN state = 'claimed' OR json_extract(receipt, '$.conflict') = 1 THEN 'unknown' ELSE state END) FROM ${table} WHERE id = ?`, row.id));
  }

  async function resolveApproval({ caller, input }: Call): Promise<Outcome> {
    const absent = outcome('not_found', resolveResults.not_found);
    if (caller.kind !== 'you') return absent;
    const { intent, key, approval, version, digest, approval_id } = input;
    const proposal = approval === 'text_action_decide';
    const fields = { intent, key };
    return {
      ...absent,
      requestResolution: {
        operation: String(approval),
        input: { version, digest, request_id: approval_id,
          ...(proposal ? { action: intent, decision: 'approve' } : { id: intent, confirm: true }) },
        visible: proposal
          ? q(`SELECT 1 FROM ${table} WHERE id = ? AND origin_key = ? AND maker_id <> 'you'`, String(intent), String(key))
          : q(`SELECT 1 FROM ${table} WHERE id = ? AND origin_key = ? AND maker_id = 'you' AND session_id = ?`,
            String(intent), String(key), caller.session),
        answer(saved) {
          if (saved === null) return outcome('retired', resolveResults.retired, fields).answer;
          return outcome('resolved', resolveResults.resolved,
            { ...fields, outcome: saved.result, ...(saved.intent === intent ? { attempt: saved.attempt } : {}) }).answer;
        },
      },
    };
  }

  async function ownerStatus({ caller, input }: Call, kind: 'status' | 'origin' | 'attempt'): Promise<Outcome> {
    if (caller.kind !== 'you') return outcome('not_allowed', 'This status belongs to the owner.');
    const filter = q(`i.id = ? AND i.approved_ms IS NOT NULL AND EXISTS (${liveOwner('?')})`, String(input.intent), caller.session);
    const answer = (rows: readonly unknown[]) => {
      const [row] = rows as (Item & { can_cancel?: number })[];
      if (row?.approved_ms == null || (input.attempt !== undefined && input.attempt !== row.attempt)) return outcome('not_found').answer;
      const stamp = { intent: row.id, attempt: row.attempt, key: row.origin_key,
        accepted_at: iso(row.approved_ms), expires_at: iso(row.approved_ms + windowMs) };
      const receipt = JSON.parse(row.receipt ?? '{}') as Receipt;
      if (kind === 'origin') return outcome('found', 'The approved original was read.',
        { ...stamp, origin: receipt.origin, source_line: receipt.source_line }).answer;
      const state = row.state === 'claimed' || receipt.conflict === true ? 'unknown' : row.state;
      return outcome('found', statusWords[state] ?? results.found, {
        ...stamp, state, ...(kind === 'status' ? { can_cancel: state === 'queued' && row.can_cancel === 1 } : {}),
        ...(kind === 'attempt' && receipt.evidence !== undefined ? { evidence: receipt.evidence } : {}),
      }).answer;
    };
    if (kind !== 'status') {
      const [pairing, decision] = await check(filter, undefined, undefined, 'RETURNING *');
      const closed = q(`SELECT * FROM ${table} i WHERE i.state <> 'queued' AND (${filter.sql})`, ...filter.values);
      return { ...outcome('found'), writes: [pairing], landingRead: { statement: [closed, decision], answer } };
    }
    const pair = await resolution!.pairing();
    const canCancel = `CASE WHEN i.state = 'queued' AND i.session_id = ?
      AND NOT (${unclaimable}) AND NOT (${invalidQueue(pair)}) THEN 1 ELSE 0 END`;
    const statement = q(`SELECT i.id, i.origin_key, i.attempt, i.approved_ms, i.receipt,
      CASE WHEN i.state = 'queued' AND (${SMS_NOW_MS}) >= i.approved_ms + ${windowMs} THEN 'expired' ELSE i.state END AS state,
      ${canCancel} AS can_cancel FROM ${table} i WHERE ${filter.sql}`, caller.session, ...pair.values, ...filter.values);
    return { ...outcome('found'), snapshotRead: { statement, answer } };
  }

  function proposalVisible(caller: Call['caller']): Write {
    return caller.kind === 'you' ? q(`EXISTS (${liveOwner('?')})`, caller.session)
      : q('maker_id = ?', caller.kind === 'agent' ? caller.id : null);
  }

  async function prepare({ caller, input }: Call, answers: Readonly<Record<string, string>>): Promise<Outcome> {
    if (caller.kind !== 'agent') return outcome('not_allowed', 'A Prepare agent proposes a text for owner review.');
    if (!isSmsText(input.text)) return outcome('invalid_input', 'Enter nonblank text of at most 2048 UTF-8 bytes.');
    const chosen = await select(input, false);
    if (!chosen) return outcome('no_line', answers.no_line);
    const id = crypto.randomUUID().replaceAll('-', '');
    return {
      ...recorded(answers, q(`SELECT CASE WHEN EXISTS(SELECT 1 FROM ${table} WHERE id = ?) THEN 'prepared' ELSE 'too_many' END`, id),
        [...chosen.guards, stillTrue(`SELECT 1 WHERE ${liveProposalCount} < ${proposalCap}`, []),
          proposalChecks, insert(id, null, caller.id, caller.name, chosen, true)], id,
        { action: id, digest: chosen.digest }, 'prepared'),
      recordedRefusal: {
        answer: outcome('too_many', answers.too_many).answer,
        possible: true,
        checks: [...chosen.guards, stillTrue(`SELECT 1 WHERE ${liveProposalCount} >= ${proposalCap}`, [])],
      },
    };
  }

  async function listProposals({ caller }: Call, answers: Readonly<Record<string, string>>): Promise<Outcome> {
    const where = proposalVisible(caller);
    return { ...outcome('listed', answers.listed), snapshotRead: {
      statement: q(`SELECT id AS action, maker_name AS made_by_name, version, digest, created_ms FROM ${table}
        WHERE state = 'proposed' AND created_ms > (${SMS_NOW_MS}) - ${windowMs} AND (${where.sql}) ORDER BY created_ms, id`, ...where.values),
      answer: (rows) => outcome('listed', answers.listed, { actions: rows }).answer,
    } };
  }

  async function getProposal({ caller, input }: Call, answers: Readonly<Record<string, string>>): Promise<Outcome> {
    const where = proposalVisible(caller);
    return { ...outcome('action', answers.action), snapshotRead: {
      statement: q(`SELECT id, origin_key, version, digest, maker_name, created_ms, payload FROM ${table}
        WHERE id = ? AND state = 'proposed' AND created_ms > (${SMS_NOW_MS}) - ${windowMs} AND (${where.sql})`, String(input.action), ...where.values),
      answer: (rows) => {
        const [row] = rows as Item[];
        if (row?.payload == null) return outcome('unknown_action', answers.unknown_action).answer;
        return outcome('action', answers.action, { action: { ...draftAnswer(row), key: row.origin_key, made_by_name: row.maker_name,
          expires_at: iso(row.created_ms + windowMs), ...JSON.parse(row.payload) } }).answer;
      },
    } };
  }

  async function deny({ caller, input }: Call, answers: Readonly<Record<string, string>>): Promise<Outcome> {
    const id = String(input.action);
    if (caller.kind !== 'you') return outcome('not_allowed', 'The owner decides a proposed text.');
    return recorded(answers, q(`SELECT COALESCE((SELECT CASE
      WHEN state = 'denied' AND version = ? AND digest = ? THEN 'denied'
      WHEN state = 'proposed' THEN 'changed_since' ELSE 'unknown_action' END FROM ${table} WHERE id = ?), 'unknown_action')`,
      Number(input.version), String(input.digest), id), [
      q(`UPDATE ${table} SET state = CASE WHEN ${proposalExpired} THEN 'expired' ELSE 'denied' END,
        payload = NULL, last_ms = MAX(last_ms, ${SMS_NOW_MS})
        WHERE id = ? AND state = 'proposed' AND ((${proposalExpired}) OR (version = ? AND digest = ?))`,
      id, Number(input.version), String(input.digest))], id, { action: id }, 'denied');
  }

  function jobOf(row: Item): SmsJob | null {
    if (row.state !== 'queued' || row.payload === null || row.approved_ms === null || row.attempt === null) return null;
    const payload = JSON.parse(row.payload) as Payload;
    const job: SmsJob = { protocol: 2, intent: row.id, attempt: row.attempt, phone: row.phone, line: row.line, sender_binding: payload.sender_binding,
      accepted_at: iso(row.approved_ms), expires_at: iso(row.approved_ms + windowMs), to: payload.to, text: payload.text };
    return isSmsJob(job) ? job : null;
  }

  async function deviceRead({ caller, input }: Call, kind: 'pending' | 'read' | 'disposition',
    answers: Readonly<Record<string, string>>): Promise<Outcome> {
    if (caller.kind !== 'device') return outcome('not_allowed', 'The paired phone reads its own text work.');
    const filter = kind === 'pending' ? q('i.phone = ?', caller.id) : q('i.phone = ? AND i.id = ? AND i.attempt = ?', caller.id, String(input.intent), String(input.attempt));
    if (kind === 'disposition') {
      return { ...outcome('not_found', answers.not_found), writes: await check(filter, caller.id), landingRead: {
        statement: q(`SELECT CASE WHEN ${conflicting} THEN 'unknown' ELSE state END AS state FROM ${table} i WHERE ${filter.sql}`,
          ...filter.values),
        answer: (rows) => {
          const [row] = rows as Pick<Item, 'state'>[];
          if (row === undefined) return outcome('not_found', answers.not_found).answer;
          const result = row.state === 'queued' || row.state === 'claimed' ? 'kept' : 'retired';
          return outcome(result, answers[result], { state: row.state }).answer;
        },
      } };
    }
    const [pairing, statement] = await check(filter, caller.id, undefined,
      kind === 'pending' ? 'RETURNING id, attempt, state, approved_ms' : 'RETURNING *');
    return { ...outcome(kind === 'pending' ? 'listed' : 'not_found', answers[kind === 'pending' ? 'listed' : 'not_found']),
      writes: [pairing], landingRead: {
        statement,
        answer: async (rows) => {
          const items = rows as Item[];
          if (kind === 'pending') {
            const jobs = items.filter(({ state }) => state === 'queued')
              .sort((a, b) => a.approved_ms! - b.approved_ms! || a.id.localeCompare(b.id))
              .slice(0, 20).map(({ id, attempt }) => ({ intent: id, attempt }));
            return outcome('listed', answers.listed, { protocol: 2, jobs }).answer;
          }
          const job = items[0] === undefined ? null : jobOf(items[0]);
          if (job === null) return outcome('not_found', answers.not_found).answer;
          return outcome('read', answers.read, { job, digest: await smsJobDigest(job) }).answer;
        },
      } };
  }

  async function claim(call: Call, answers: Readonly<Record<string, string>>): Promise<Outcome> {
    const { caller, input, run } = call;
    if (caller.kind !== 'device' || !run) return outcome('not_allowed', 'The paired phone must claim its own text.');
    const row = await read(input.intent);
    if (!row || row.attempt !== input.attempt || row.phone !== caller.id) return outcome('refused', answers.refused);
    const job = jobOf(row);
    const matches = job !== null && await smsJobDigest(job) === input.digest;
    const filter = q('i.id = ? AND i.attempt = ? AND i.phone = ?', row.id, row.attempt, caller.id);
    const checked = await check(filter, caller.id, { id: row.id, grant: run, matches, count: Number(input.part_count) });
    return { ...recorded(answers, q(`SELECT CASE
      WHEN state = 'claimed' AND json_extract(receipt, '$.claim') = ? THEN 'claimed'
      WHEN claimed_ms IS NOT NULL THEN 'already_claimed'
      WHEN state IN ('expired','revoked','cancelled') THEN state ELSE 'refused' END FROM ${table} WHERE id = ?`, run, row.id),
      checked, row.id, { intent: row.id, attempt: row.attempt }),
      recordedRefusal: {
        answer: outcome('refused', answers.refused, { intent: row.id, attempt: row.attempt }).answer,
        possible: !matches,
      } };
  }

  async function settle({ caller, input }: Call, answers: Readonly<Record<string, string>>): Promise<Outcome> {
    if (caller.kind !== 'device') return outcome('not_allowed', 'The paired phone settles its own text.');
    const row = await read(input.intent);
    if (!row || row.attempt !== input.attempt || row.phone !== caller.id || row.claimed_ms === null || row.receipt === null) {
      return outcome('refused', answers.refused);
    }
    const receipt = JSON.parse(row.receipt) as Receipt;
    let parsed: unknown;
    try { parsed = input.evidence === undefined ? undefined : JSON.parse(String(input.evidence)); }
    catch { return outcome('refused', answers.refused); }
    const checked = parsed === undefined ? { evidence: null, state: 'unknown' } :
      checkSmsEvidence(parsed, { intent: row.id, attempt: row.attempt!, line: row.line, phone: row.phone }, receipt.part_count ?? 0);
    if (checked === null) return outcome('refused', answers.refused);
    if (receipt.evidence !== undefined) {
      if (JSON.stringify(checked.evidence) === JSON.stringify(receipt.evidence)) {
        const state = receipt.conflict ? 'unknown' : row.state;
        return { ...outcome('settled', answers.settled, { state }), writes: [
          stillTrue(`SELECT 1 FROM ${table} WHERE id = ? AND state = ? AND receipt = ?`, [row.id, row.state, row.receipt]),
          q(`UPDATE ${table} SET last_ms = MAX(last_ms, ${SMS_NOW_MS}) WHERE id = ?`, row.id),
        ] };
      }
      return { ...outcome('conflict', answers.conflict, { state: 'unknown' }), on: `sms:${row.id}`, writes: [
        q(`UPDATE ${table} SET receipt = json_set(receipt, '$.conflict', json('true')),
          last_ms = MAX(last_ms, ${SMS_NOW_MS}) WHERE id = ?`, row.id),
      ] };
    }
    if (row.state !== 'claimed') return outcome('refused', answers.refused);
    const { claim: _claim, ...retained } = receipt;
    return { ...outcome('settled', answers.settled, { state: checked.state }), on: `sms:${row.id}`, writes: [
      stillTrue(`SELECT 1 FROM ${table} WHERE id = ? AND state = 'claimed' AND receipt = ?`, [row.id, row.receipt]),
      q(`UPDATE ${table} SET state = ?, receipt = ?, last_ms = MAX(last_ms, ${SMS_NOW_MS}) WHERE id = ?`,
        checked.state, JSON.stringify({ ...retained, evidence: checked.evidence }), row.id),
    ] };
  }

  const settleReplay: KeptAnswerCheck = async ({ caller, input }, kept) => {
    if (caller.kind !== 'device' || kept?.result !== 'settled') return { guard: stillTrue('SELECT 1', []) };
    const where = 'id = ? AND attempt = ? AND phone = ?';
    const values = [String(input.intent), String(input.attempt), caller.id];
    const hasConflict = `SELECT 1 FROM ${table} WHERE ${where} AND ${conflicting}`;
    const conflicted = (await store.rows(hasConflict, ...values)).length > 0;
    return {
      guard: stillTrue(`SELECT 1 WHERE ${conflicted ? '' : 'NOT '}EXISTS (${hasConflict})`, values),
      ...(conflicted ? { refusal: { ...kept, state: 'unknown' } } : {}),
    };
  };

  const enabled = (work: Work): Work => resolution === undefined ? smsOff : work;
  const work: Record<string, Work> = {
    text_draft_save: enabled(save), text_draft_get: enabled(getDraft), text_draft_discard: enabled(discard),
    text_send: enabled((call) => approve(call, false, approvalResults)), text_send_cancel: enabled(cancel),
    text_send_status: enabled((call) => ownerStatus(call, 'status')),
    text_send_resolve: enabled(resolveApproval),
    text_send_origin: enabled((call) => ownerStatus(call, 'origin')),
    text_send_attempt_status: enabled((call) => ownerStatus(call, 'attempt')),
  };
  return { work, enabled, prepare, listProposals, getProposal, approve, deny, deviceRead, claim, settle, settleReplay };
}
