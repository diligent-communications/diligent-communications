import { CALL_DIRECTIONS } from '../../../contracts/kept-words.ts';
import { DOOR_OFF, REQUEST_ID_FIELD } from '../../../contracts/operation.ts';
import type { Answer, KeptAnswerCheck, Operation, Outcome, Work, Write } from '../../../contracts/operation.ts';
import { isUtcTime } from '../../../contracts/record-fields.ts';
import { isProviderId } from '../../../contracts/source-message.ts';
import { isId } from '../../../contracts/who.ts';
import { stillTrue } from '../../store/src/store.ts';
import type { Store } from '../../store/src/store.ts';

export const CALL_NOW = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";
const OLDEST = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-365 days')";
const NEWEST = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+5 minutes')";
const PART_DEADLINE = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+7 days')";
const MAX_WORDS = 20_000;
const MAX_PARTS = 8;
export const MAX_REVISION = 2_147_483_647;
const MANUAL_LINE = 'manualcalls';

export const callSteps = [
  `CREATE TABLE sources_calls (
    message TEXT PRIMARY KEY REFERENCES sources_messages(id),
    revision INTEGER NOT NULL,
    remove_after TEXT
  ) STRICT`,
  'CREATE INDEX sources_calls_expiry ON sources_calls (remove_after, message) WHERE remove_after IS NOT NULL',
  `CREATE TABLE sources_call_parts (
    message TEXT PRIMARY KEY REFERENCES sources_calls(message),
    marker TEXT NOT NULL,
    parts TEXT NOT NULL,
    words_by TEXT NOT NULL,
    by TEXT NOT NULL,
    expires_at TEXT NOT NULL
  ) STRICT`,
  'CREATE INDEX sources_call_parts_expiry ON sources_call_parts (expires_at, message)',
] as const;

// The shipped words table has a two-direction constraint. Enlarge it in
// the store's atomic upgrade, carrying every existing value across intact.
export const callV2Steps = [
  `CREATE TABLE sources_words_v2 (
    message TEXT PRIMARY KEY REFERENCES sources_messages(id),
    "with" TEXT NOT NULL,
    sender TEXT NOT NULL,
    direction TEXT NOT NULL CHECK (direction IN ('in', 'out', 'unknown')),
    words TEXT NOT NULL,
    attachments INTEGER NOT NULL CHECK (attachments BETWEEN 0 AND 999),
    words_by TEXT NOT NULL,
    by TEXT NOT NULL,
    remove_after TEXT NOT NULL
  ) STRICT`,
  'INSERT INTO sources_words_v2 SELECT message, "with", sender, direction, words, attachments, words_by, by, remove_after FROM sources_words',
  'DROP TABLE sources_words',
  'ALTER TABLE sources_words_v2 RENAME TO sources_words',
  'ALTER TABLE sources_calls ADD COLUMN duration_seconds INTEGER CHECK (duration_seconds >= 0)',
  "CREATE INDEX sources_calls_newest ON sources_messages (happened_at DESC, id DESC) WHERE kind = 'call'",
] as const;

export const directVoicemailSteps = [
  'ALTER TABLE sources_calls ADD COLUMN automatic_direct_accepted_at TEXT',
  'ALTER TABLE sources_calls ADD COLUMN automatic_direct_transcript_at TEXT CHECK (automatic_direct_transcript_at IS NULL OR automatic_direct_accepted_at IS NOT NULL)',
  'ALTER TABLE sources_call_parts ADD COLUMN automatic_direct_marker TEXT',
] as const;

const lineInput = { kind: 'text', meaning: 'The ID of the line.', required: true, max: 64 } as const;
const providerInput = { kind: 'text', meaning: "The producer's stable ID for this call on the line.", required: true, max: 200 } as const;
const producerInput = { kind: 'text', meaning: 'What made the transcript.', required: false, max: 200 } as const;
const wordsInput = { kind: 'text', meaning: 'The complete transcript, when available.', required: false, max: MAX_WORDS, lines: 'many', keep_space: true } as const;
const admission = { part: 'sources', level: 'you', device: true, door: 'calls', changes: true, request_id: true } as const;
const doorOff = 'The calls door is off for this device.';
const unknownLine = 'No line this caller can use has that ID.';

export const callAddOperation = {
  ...admission,
  name: 'call_add',
  meaning: 'Bring in one call or voicemail on a line, with its transcript when complete.',
  not_kept: ['unknown_line', 'dated_ahead'],
  refusals: ['unknown_line', 'too_old', 'dated_ahead', 'id_in_use'],
  input: {
    line: { ...lineInput, required: false, meaning: 'The ID of the line. Omit with provider_id for a manual transcript.' },
    provider_id: { ...providerInput, required: false },
    happened_at: { kind: 'text', meaning: 'When the call happened, as a UTC time.', required: true, max: 24 },
    direction: { kind: 'choice', meaning: 'Whether the call was received, made or unknown. Omit if unknown.', required: false, choices: CALL_DIRECTIONS },
    via: { kind: 'choice', meaning: 'Whether this was a missed call or voicemail, when applicable.', required: false, choices: ['missed', 'voicemail'] },
    with: { kind: 'text', meaning: 'Who the call was with, when known.', required: false, max: 500 },
    number: { kind: 'text', meaning: 'The other party’s reported number, when known.', required: false, max: 40 },
    duration_seconds: { kind: 'count', meaning: 'The reported duration, in seconds, when known.', required: false, min: 0, max: 2_147_483_647 },
    words: wordsInput,
    words_by: producerInput,
  },
  results: {
    added: 'The call was added.',
    already_have: 'The same call is already on this line.',
    id_in_use: 'This call ID is already in use on this line.',
    too_old: 'The call is at least 365 days old.',
    dated_ahead: 'The call is dated more than five minutes ahead. Try again when the clock catches up.',
    unknown_line: unknownLine,
    [DOOR_OFF]: doorOff,
  },
} as const satisfies Operation;

export const callWordsOperation = {
  ...admission,
  name: 'call_words_add',
  meaning: 'Bring in a transcript in numbered parts. A finished revision replaces the previous words whole.',
  not_kept: ['unknown_call', 'out_of_order', 'too_long'],
  refusals: ['unknown_call', 'out_of_order', 'too_long'],
  input: {
    line: lineInput,
    provider_id: providerInput,
    revision: { kind: 'count', meaning: 'The transcript revision, starting at 1.', required: true, min: 1, max: MAX_REVISION },
    part: { kind: 'count', meaning: 'The part number within this revision, starting at 1.', required: true, min: 1, max: MAX_PARTS },
    last: { kind: 'yes_no', meaning: 'Whether this is the last part.', required: true },
    words: { ...wordsInput, meaning: 'The words in this part, including any space where it joins the next part.', required: true },
    words_by: { ...producerInput, required: true },
  },
  results: {
    part_kept: 'This part was kept until the transcript is complete or the parts expire.',
    words_added: 'The completed transcript was added.',
    words_replaced: 'The completed transcript replaced the previous words.',
    already_have: 'This transcript part or completed revision is already on file.',
    unknown_call: 'No unexpired call this caller can update has that ID on this line.',
    out_of_order: 'Send the next part of the next revision in order, or start at part 1 if the parts expired.',
    too_long: 'A completed transcript may contain at most 20,000 UTF-16 units.',
    [DOOR_OFF]: doorOff,
  },
} as const satisfies Operation;

type CallOperation = typeof callAddOperation | typeof callWordsOperation;
type CallIdentity = [line: string, device: string | null, provider: string];
type Added = {
  owns_line: number;
  old: number;
  ahead: number;
  message: string | null;
  same: number;
};
type Transcript = {
  message: string;
  noticed_at: string;
  revision: number;
  automatic_direct_accepted_at: string | null;
  automatic_direct_marker: string | null;
  marker: string | null;
  parts: string | null;
  words_by: string | null;
  by: string | null;
  expires_at: string | null;
};

const OWN_LINE = 'SELECT 1 FROM sources_lines WHERE id = ? AND (? IS NULL OR device = ?)';
const CALL_FROM = `FROM (SELECT ? AS line, ? AS device, ? AS provider) AS incoming
  LEFT JOIN sources_lines AS line ON line.id = incoming.line AND (incoming.device IS NULL OR line.device = incoming.device)
  JOIN sources_messages AS m ON m.kind = 'call' AND m.account = incoming.line AND m.provider_id = incoming.provider
    AND (line.id IS NOT NULL OR (incoming.line = '${MANUAL_LINE}' AND incoming.device IS NULL))
  JOIN sources_calls AS c ON c.message = m.id
  JOIN sources_words AS w ON w.message = m.id
    AND (incoming.device IS NULL OR w.by = 'device:' || incoming.device)`;
const EDITABLE = `c.remove_after > ${CALL_NOW} AND w.remove_after > ${CALL_NOW} AND m.reachable <> 'gone'`;
const SAME_CALL = `SELECT m.id AS message, m.noticed_at, c.revision, c.automatic_direct_accepted_at,
    p.automatic_direct_marker, p.marker, p.parts, p.words_by, p.by, p.expires_at
  ${CALL_FROM}
  LEFT JOIN sources_call_parts AS p ON p.message = m.id AND p.expires_at > ${CALL_NOW}
  WHERE ${EDITABLE}`;

function answer(op: CallOperation, result: string, fields: Record<string, unknown> = {}): Answer {
  return { result, description: (op.results as Record<string, string>)[result]!, ...fields };
}

function invalid(op: CallOperation, about: string): Outcome {
  return { answer: { result: 'invalid_input', description: `For \`${op.name}\`, ${about}.` } };
}

function identity(input: Record<string, unknown>, caller: Parameters<Work>[0]['caller']): CallIdentity | undefined {
  if (caller.kind !== 'you' && caller.kind !== 'device') throw new Error('Calls intake needs the person or a device.');
  if (!isId(input.line) || !isProviderId(input.provider_id)) return undefined;
  return [input.line, caller.kind === 'device' ? caller.id : null, input.provider_id];
}

export function callKeptChecks(store: Store): Readonly<Record<string, KeptAnswerCheck>> {
  const check = (op: CallOperation): KeptAnswerCheck => async ({ caller, input }) => {
    if (caller.kind !== 'device') throw new Error('A call replay check needs a device.');
    const line = [String(input.line), caller.id, caller.id];
    // A receipt contains IDs and result codes only. Its original success or
    // refusal can still be recovered after the words expire.
    if ((await store.rows(OWN_LINE, ...line)).length > 0) return { guard: stillTrue(OWN_LINE, line) };
    return {
      guard: stillTrue(`SELECT 1 WHERE NOT EXISTS (${OWN_LINE})`, line),
      refusal: op === callAddOperation ? answer(op, 'unknown_line') : answer(op, 'unknown_call'),
    };
  };
  return { call_add: check(callAddOperation), call_words_add: check(callWordsOperation) };
}

// Supply sorting's bookkeeping writes without giving sources ownership of
// sorting's tables. The writes use the call's old revision and outcome.
export function callIntakeWork(
  store: Store,
  transcriptChanged: (message: string, noticedAt: string, at: Date) => Write[],
  automaticDirectFeeder?: string,
): Record<string, Work> {
  return {
    async call_add({ caller, input }) {
      const op = callAddOperation;
      const manual = caller.kind === 'you' && input.line === undefined && input.provider_id === undefined;
      const key: CallIdentity | undefined = manual ? [MANUAL_LINE, null, `manual:${String(input[REQUEST_ID_FIELD])}`] : identity(input, caller);
      if (key === undefined) return invalid(op, 'line and provider_id must be IDs');
      if (!isUtcTime(input.happened_at)) return invalid(op, 'happened_at must be a UTC time');
      const words = String(input.words ?? '');
      if (manual && words.trim() === '') return invalid(op, 'give the transcript words for a manual import');
      const producer = String(input.words_by ?? (manual ? 'Manual transcript' : ''));
      if ((words.trim() === '') !== (producer === '') || (words !== '' && words.trim() === '')) {
        return invalid(op, 'a nonblank transcript and words_by must be given together');
      }

      const [line, device, provider] = key;
      const by = device === null ? 'you' : `device:${device}`;
      const party = String(input.with ?? '');
      const number = String(input.number ?? '');
      const duration = (input.duration_seconds as number | undefined) ?? null;
      const direction = input.direction ?? 'unknown';
      const happened = new Date(input.happened_at).toISOString();
      const hints = JSON.stringify(input.via === undefined ? [direction] : [direction, input.via]);
      const added = `SELECT (line.id IS NOT NULL OR ?) AS owns_line, incoming.at <= ${OLDEST} AS old, incoming.at > ${NEWEST} AS ahead,
          m.id AS message, COALESCE(w.remove_after > ${CALL_NOW} AND (? IS NULL OR w.by = ?) AND m.happened_at = incoming.at
            AND m.hints = ? AND w."with" = ? AND w.sender = ? AND c.duration_seconds IS ?
            AND (? = '' OR (w.words = ? AND w.words_by = ?)), 0) AS same
        FROM (SELECT ? AS line, ? AS device, ? AS provider, ? AS at) AS incoming
        LEFT JOIN sources_lines AS line ON line.id = incoming.line AND (incoming.device IS NULL OR line.device = incoming.device)
        LEFT JOIN sources_messages AS m ON m.kind = 'call' AND m.account = incoming.line AND m.provider_id = incoming.provider
          AND (line.id IS NOT NULL OR (incoming.line = '${MANUAL_LINE}' AND incoming.device IS NULL))
        LEFT JOIN sources_words AS w ON w.message = m.id
        LEFT JOIN sources_calls AS c ON c.message = m.id`;
      const values = [Number(manual), device, by, hints, party, number, duration, words, words, producer, ...key, happened];
      const found = (await store.rows<Added>(added, ...values))[0]!;
      const hold = (condition: string, extra: (string | number)[] = []) =>
        stillTrue(`SELECT 1 FROM (${added}) WHERE ${condition}`, [...values, ...extra]);
      if (!found.owns_line) return { answer: answer(op, 'unknown_line'), finalCheck: hold('owns_line = 0') };
      if (found.old) return { answer: answer(op, 'too_old'), finalCheck: hold('owns_line = 1 AND old = 1') };
      if (found.ahead) return { answer: answer(op, 'dated_ahead'), finalCheck: hold('owns_line = 1 AND old = 0 AND ahead = 1') };
      if (found.message !== null) {
        return {
          answer: found.same ? answer(op, 'already_have', { message: found.message }) : answer(op, 'id_in_use'),
          finalCheck: hold('owns_line = 1 AND old = 0 AND ahead = 0 AND message = ? AND same = ?', [found.message, found.same]),
        };
      }

      const automaticDirect = device === automaticDirectFeeder && input.via === 'voicemail';
      const message = crypto.randomUUID().replaceAll('-', '');
      return {
        answer: answer(op, 'added', { message }), on: `message:${message}`,
        writes: [
          hold('owns_line = 1 AND old = 0 AND ahead = 0 AND message IS NULL'),
          {
            sql: `INSERT INTO sources_messages (id, kind, account, provider_id, happened_at, noticed_at, hints, reachable)
              VALUES (?, 'call', ?, ?, ?, ${CALL_NOW}, ?, 'yes')`,
            values: [message, line, provider, happened, hints],
          },
          {
            sql: `INSERT INTO sources_calls (
                message, revision, remove_after, duration_seconds, automatic_direct_accepted_at, automatic_direct_transcript_at
              )
              SELECT id, ?, strftime('%Y-%m-%dT%H:%M:%fZ', min(happened_at, noticed_at), '+365 days'), ?,
                CASE WHEN ? = 1 THEN noticed_at END, CASE WHEN ? = 1 THEN noticed_at END
              FROM sources_messages WHERE id = ?`,
            values: [words === '' ? 0 : 1, duration, Number(automaticDirect), Number(automaticDirect && words !== ''), message],
          },
          {
            sql: `INSERT INTO sources_words (message, "with", sender, direction, words, attachments, words_by, by, remove_after)
              SELECT message, ?, ?, ?, ?, 0, ?, ?, remove_after FROM sources_calls WHERE message = ?`,
            values: [party, number, String(direction), words, producer, by, message],
          },
        ],
        finalCheck: stillTrue(`SELECT 1 FROM sources_calls WHERE message = ? AND remove_after > ${CALL_NOW}`, [message]),
      };
    },

    async call_words_add({ caller, input, now }) {
      const op = callWordsOperation;
      const key = identity(input, caller);
      if (key === undefined) return invalid(op, 'line and provider_id must be IDs');
      const revision = Number(input.revision);
      const part = Number(input.part);
      const words = String(input.words);
      const producer = String(input.words_by);
      const by = key[1] === null ? 'you' : `device:${key[1]}`;
      const [call] = await store.rows<Transcript>(SAME_CALL, ...key);
      if (call === undefined) {
        return { answer: answer(op, 'unknown_call'), finalCheck: stillTrue(`SELECT 1 WHERE NOT EXISTS (${SAME_CALL})`, key) };
      }
      const guard = stillTrue(`SELECT 1 FROM (${SAME_CALL}) WHERE revision = ? AND marker IS ?`, [...key, call.revision, call.marker]);
      const reply = (result: string): Outcome => ({ answer: answer(op, result), finalCheck: guard });
      if (revision === call.revision) return reply('already_have');
      const parts = call.parts === null ? [] : JSON.parse(call.parts) as string[];
      if (revision !== call.revision + 1 || part > parts.length + 1 || (call.marker !== null && (call.words_by !== producer || call.by !== by))) {
        return reply('out_of_order');
      }
      if (part <= parts.length) return reply(parts[part - 1] === words && !input.last ? 'already_have' : 'out_of_order');
      if (part === MAX_PARTS && !input.last) return reply('out_of_order');
      const all = [...parts, words];
      const joined = all.join('');
      if (joined.length > MAX_WORDS) return reply('too_long');

      const { message } = call;
      // A first revision qualifies only if each landed part was marked.
      // An older writer changes the stage marker without carrying proof forward.
      const automaticDirect = key[1] === automaticDirectFeeder && call.automatic_direct_accepted_at !== null &&
        call.revision === 0 && call.marker === call.automatic_direct_marker;
      if (!input.last) {
        const marker = crypto.randomUUID();
        return {
          answer: answer(op, 'part_kept', { message, revision, part }), on: `message:${message}`,
          writes: [guard, {
            sql: `INSERT INTO sources_call_parts (message, marker, parts, words_by, by, expires_at, automatic_direct_marker)
              SELECT message, ?, ?, ?, ?, MIN(remove_after, COALESCE(?, ${PART_DEADLINE})), ? FROM sources_calls WHERE message = ?
              ON CONFLICT(message) DO UPDATE SET marker = excluded.marker, parts = excluded.parts,
                words_by = excluded.words_by, by = excluded.by, expires_at = excluded.expires_at,
                automatic_direct_marker = excluded.automatic_direct_marker`,
            values: [marker, JSON.stringify(all), producer, by, call.expires_at, automaticDirect ? marker : null, message],
          }],
          finalCheck: stillTrue(`SELECT 1 FROM sources_call_parts WHERE message = ? AND expires_at > ${CALL_NOW}`, [message]),
        };
      }

      if (joined.trim() === '') return invalid(op, 'the complete transcript must contain words');
      return {
        answer: answer(op, call.revision === 0 ? 'words_added' : 'words_replaced', { message, revision }), on: `message:${message}`,
        writes: [
          guard,
          ...transcriptChanged(message, call.noticed_at, now),
          { sql: 'UPDATE sources_words SET words = ?, words_by = ? WHERE message = ?', values: [joined, producer, message] },
          {
            sql: `UPDATE sources_calls SET revision = ?,
              automatic_direct_transcript_at = CASE WHEN ? = 1 THEN ${CALL_NOW} ELSE automatic_direct_transcript_at END
              WHERE message = ?`,
            values: [revision, Number(automaticDirect), message],
          },
          { sql: 'DELETE FROM sources_call_parts WHERE message = ?', values: [message] },
        ],
        finalCheck: stillTrue(`SELECT 1 FROM sources_calls WHERE message = ? AND remove_after > ${CALL_NOW}
          AND (? IS NULL OR ? > ${CALL_NOW})`, [message, call.expires_at, call.expires_at]),
      };
    },
  };
}

export async function pruneCalls(store: Store, now: Date): Promise<void> {
  const at = now.toISOString();
  const expired = 'SELECT message FROM sources_calls WHERE remove_after <= ? ORDER BY remove_after, message LIMIT 100';
  await store.land([
    { sql: 'DELETE FROM sources_call_parts WHERE message IN (SELECT message FROM sources_call_parts WHERE expires_at <= ? ORDER BY expires_at, message LIMIT 100)', values: [at] },
    { sql: `DELETE FROM sources_words WHERE message IN (${expired})`, values: [at] },
    { sql: `UPDATE sources_calls SET remove_after = NULL WHERE message IN (${expired})`, values: [at] },
  ]);
}
