import { DIRECTIONS } from '../../../contracts/kept-words.ts';
import type { Direction, IntakeBy } from '../../../contracts/kept-words.ts';
import { DOOR_OFF } from '../../../contracts/operation.ts';
import type { Answer, KeptAnswerCheck, Operation, Work, Write } from '../../../contracts/operation.ts';
import { isUtcTime } from '../../../contracts/record-fields.ts';
import { isProviderId } from '../../../contracts/source-message.ts';
import { isId } from '../../../contracts/who.ts';
import { stillTrue } from '../../store/src/store.ts';
import type { Store } from '../../store/src/store.ts';

export const TEXT_KEEP_DAYS = 365;
const MINUTES_AHEAD = 5;
const TEXTS_PER_DAY = 1_000;
const BYTES_PER_DAY = 3_000_000;
const PHONE_ID_LIMIT = 196;
const textKinds = ['sms', 'mms'] as const;
const encoder = new TextEncoder();

function time(from: string, modifier = ''): string {
  return `strftime('%Y-%m-%dT%H:%M:%fZ', ${from}${modifier})`;
}

const NOW = time("'now'");
const oldest = (from: string) => time(from, `, '-${TEXT_KEEP_DAYS} days'`);
const newest = (from: string) => time(from, `, '+${MINUTES_AHEAD} minutes'`);
const expiry = (from: string) => time(from, `, '+${TEXT_KEEP_DAYS} days'`);

// Text intake leaves words_by empty. A call with words always names a producer.
const INBOUND_TEXT_BODY = "direction = 'in' AND words_by = '' AND words <> ''";
export const inboundTextExpiryStep =
  `CREATE INDEX sources_inbound_text_expiry ON sources_words (remove_after, message) WHERE ${INBOUND_TEXT_BODY}`;

export async function pruneInboundTexts(store: Store, cutoff: Date): Promise<void> {
  await store.landOne({
    sql: `UPDATE sources_words SET words = '' WHERE message IN (
      SELECT w.message FROM sources_words AS w WHERE ${INBOUND_TEXT_BODY}
        AND w.remove_after <= min(?, ${NOW})
        AND EXISTS (SELECT 1 FROM sources_messages AS m WHERE m.id = w.message AND m.kind = 'text')
      ORDER BY w.remove_after, w.message LIMIT 100
    )`,
    values: [cutoff.toISOString()],
  });
}

export const textSteps = [
  `CREATE TABLE sources_words (
    message TEXT PRIMARY KEY REFERENCES sources_messages(id),
    "with" TEXT NOT NULL,
    sender TEXT NOT NULL,
    direction TEXT NOT NULL CHECK (direction IN ('in', 'out')),
    words TEXT NOT NULL,
    attachments INTEGER NOT NULL CHECK (attachments BETWEEN 0 AND 999),
    words_by TEXT NOT NULL,
    by TEXT NOT NULL,
    remove_after TEXT NOT NULL
  ) STRICT`,
  `CREATE TABLE sources_text_day (
    device TEXT NOT NULL,
    day TEXT NOT NULL,
    texts INTEGER NOT NULL CHECK (texts >= 0),
    bytes INTEGER NOT NULL CHECK (bytes >= 0),
    PRIMARY KEY (device, day)
  ) STRICT`,
] as const;

export const textAddOperation = {
  name: 'text_add',
  part: 'sources',
  meaning: 'Bring in one plain or picture text on a line.',
  level: 'you',
  device: true,
  door: 'texts',
  changes: true,
  request_id: true,
  not_kept: ['unknown_line', 'dated_ahead', 'limit_reached'],
  // Results that store nothing: a device's are held to its daily refusal bound.
  refusals: ['unknown_line', 'too_old', 'dated_ahead', 'id_in_use', 'limit_reached'],
  input: {
    line: { kind: 'text', meaning: 'The ID of the line.', required: true, max: 64 },
    via: { kind: 'choice', meaning: 'How the text travelled.', required: true, choices: textKinds },
    provider_id: { kind: 'text', meaning: "The phone's ID for this text.", required: true, max: PHONE_ID_LIMIT },
    thread: { kind: 'text', meaning: "The phone's ID for the thread, when known.", required: false, max: 200 },
    direction: { kind: 'choice', meaning: 'Whether the text was received or sent.', required: true, choices: DIRECTIONS },
    with: { kind: 'text', meaning: 'Who the text was with.', required: true, max: 500 },
    sender: { kind: 'text', meaning: 'Who sent the text, when known.', required: false, min: 0, max: 500 },
    happened_at: { kind: 'text', meaning: 'When the text happened, as a UTC time.', required: true, max: 24 },
    words: { kind: 'text', meaning: 'The words of the text.', required: true, min: 0, max: 20_000, lines: 'many', keep_space: true },
    attachments: { kind: 'count', meaning: 'How many attachments came with the text.', required: true, min: 0, max: 999 },
  },
  results: {
    added: 'The text was added.',
    already_have: 'The same text is already on this line.',
    id_in_use: 'This text ID is already in use on this line.',
    too_old: 'The text is at least 365 days old.',
    dated_ahead: 'The text is dated more than five minutes ahead. Nothing was stored. Try the same request when the clock catches up.',
    limit_reached: 'The device would pass its daily limit. Nothing was stored. Try the same request on the next UTC day.',
    unknown_line: 'No line this caller can use has that ID. Nothing was stored. Try the same request once the line is available.',
    [DOOR_OFF]: 'The texts door is off for this device.',
  },
} as const satisfies Operation;

function answer(result: keyof typeof textAddOperation.results): Answer {
  return { result, description: textAddOperation.results[result] };
}

function invalid(field: string, rule: string) {
  return { answer: { result: 'invalid_input', description: `For \`text_add\`, \`${field}\` ${rule}.` } };
}

const LINE = 'SELECT 1 FROM sources_lines WHERE id = ? AND (? IS NULL OR device = ?)';

type Snapshot = {
  own: number;
  day: string;
  tomorrow: string;
  too_old: number;
  ahead: number;
  duplicate: string | null;
  can_compare: number;
  thread: string | null;
  happened_at: string | null;
  direction: Direction | null;
  party: string | null;
  sender: string | null;
  words: string | null;
  attachments: number | null;
  quota: 'texts' | 'bytes' | null;
};

// One statement reads one clock and one view of line, text and count. For a
// device, comparison is limited to text it brought in. The guards for
// results share these predicates, so their precedence is held at landing.
const SNAPSHOT_FROM = `
  FROM (SELECT ? AS line, ? AS device, ? AS provider_id, ? AS happened_at, ? AS bytes) AS incoming
  CROSS JOIN (SELECT ${NOW} AS at) AS clock
  LEFT JOIN sources_lines AS line ON line.id = incoming.line AND (incoming.device IS NULL OR line.device = incoming.device)
  LEFT JOIN sources_messages AS message ON message.kind = 'text' AND message.account = line.id AND message.provider_id = incoming.provider_id
  LEFT JOIN sources_words AS kept ON kept.message = message.id
    AND kept.remove_after > clock.at AND (incoming.device IS NULL OR kept.by = 'device:' || incoming.device)
  LEFT JOIN sources_text_day AS quota ON quota.device = incoming.device AND quota.day = substr(clock.at, 1, 10)`;
const SNAPSHOT_DECISION = `
  line.id IS NOT NULL AS own,
  substr(clock.at, 1, 10) AS day,
  ${time('clock.at', ", 'start of day', '+1 day'")} AS tomorrow,
  incoming.happened_at <= ${oldest('clock.at')} AS too_old,
  incoming.happened_at > ${newest('clock.at')} AS ahead,
  message.id AS duplicate,
  kept.message IS NOT NULL AS can_compare,
  CASE
    WHEN incoming.device IS NULL THEN NULL
    WHEN coalesce(quota.texts, 0) >= ${TEXTS_PER_DAY} THEN 'texts'
    WHEN coalesce(quota.bytes, 0) + incoming.bytes > ${BYTES_PER_DAY} THEN 'bytes'
  END AS quota`;

export function textIntake(store: Store): { work: Work; keptCheck: KeptAnswerCheck } {
  return {
    async keptCheck({ caller, input }) {
      if (caller.kind !== 'device') {
        throw new Error('A text replay check needs a device.');
      }
      const values = [String(input.line), caller.id, caller.id];
      if ((await store.rows(LINE, ...values)).length === 0) {
        return { guard: stillTrue(`SELECT 1 WHERE NOT EXISTS (${LINE})`, values), refusal: answer('unknown_line') };
      }
      return { guard: stillTrue(LINE, values) };
    },

    async work({ caller, input }) {
      if (caller.kind !== 'device' && caller.kind !== 'you') {
        throw new Error('A text add needs a device or the person.');
      }
      if (!isId(input.line)) {
        return invalid('line', 'must be an ID');
      }
      if (!isProviderId(input.provider_id, PHONE_ID_LIMIT)) {
        return invalid('provider_id', 'must be a phone message ID');
      }
      if (input.thread !== undefined && !isProviderId(input.thread)) {
        return invalid('thread', 'must be a phone thread ID');
      }
      if (!isUtcTime(input.happened_at)) {
        return invalid('happened_at', 'must be a UTC time');
      }
      if (input.words === '' && input.attachments === 0) {
        return invalid('words', 'may be empty only when there is an attachment');
      }

      const line = input.line;
      const providerId = `${String(input.via)}:${input.provider_id}`;
      const thread = (input.thread as string | undefined) ?? null;
      const happenedAt = new Date(input.happened_at).toISOString();
      const direction = input.direction as Direction;
      const party = String(input.with);
      const sender = (input.sender as string | undefined) ?? '';
      const words = String(input.words);
      const attachments = Number(input.attachments);
      const device = caller.kind === 'device' ? caller.id : null;
      const by: IntakeBy = device === null ? 'you' : `device:${device}`;
      const bytes = encoder.encode(party).length + encoder.encode(sender).length + encoder.encode(words).length;
      const values = [line, device, providerId, happenedAt, bytes];
      const found = (await store.rows<Snapshot>(
        `SELECT ${SNAPSHOT_DECISION}, message.thread, message.happened_at, kept.direction,
          kept."with" AS party, kept.sender, kept.words, kept.attachments
          ${SNAPSHOT_FROM}`, ...values,
      ))[0]!;
      const hold = (condition: string, extra: (string | number)[] = []) =>
        stillTrue(`SELECT 1 FROM (SELECT ${SNAPSHOT_DECISION} ${SNAPSHOT_FROM}) WHERE ${condition}`, [...values, ...extra]);
      if (!found.own) {
        return { answer: answer('unknown_line') };
      }
      if (found.too_old) {
        return { answer: answer('too_old'), writes: [stillTrue(LINE, [line, device, device])] };
      }
      if (found.ahead) {
        return { answer: answer('dated_ahead'), finalCheck: hold('own = 1 AND too_old = 0 AND ahead = 1') };
      }
      const eligible = 'own = 1 AND too_old = 0 AND ahead = 0';
      if (found.duplicate !== null) {
        const same = found.can_compare === 1 && found.thread === thread && found.happened_at === happenedAt &&
          found.direction === direction && found.party === party && found.sender === sender && found.words === words && found.attachments === attachments;
        return {
          answer: answer(same ? 'already_have' : 'id_in_use'),
          finalCheck: hold(`${eligible} AND duplicate = ? AND can_compare = ?`, [found.duplicate, found.can_compare]),
        };
      }
      if (found.quota !== null) {
        return {
          answer: { ...answer('limit_reached'), limit: found.quota, until: found.tomorrow },
          finalCheck: hold(`${eligible} AND duplicate IS NULL AND quota = ? AND day = ?`, [found.quota, found.day]),
        };
      }

      const message = crypto.randomUUID().replaceAll('-', '');
      const day = 'substr(message.noticed_at, 1, 10)';
      const writes: Write[] = [
        {
          sql: `INSERT INTO sources_messages (id, kind, account, provider_id, thread, happened_at, noticed_at, hints, reachable)
                VALUES (?, 'text', ?, ?, ?, ?, ${NOW}, ?, 'yes')`,
          values: [message, line, providerId, thread, happenedAt, JSON.stringify([direction, input.via])],
        },
        stillTrue(LINE, [line, device, device]),
        stillTrue(`SELECT 1 FROM sources_messages WHERE id = ? AND happened_at > ${oldest('noticed_at')} AND happened_at <= ${newest('noticed_at')}`, [message]),
      ];
      if (device !== null) {
        writes.push(
          stillTrue(`SELECT 1 FROM sources_messages AS message
            LEFT JOIN sources_text_day AS quota ON quota.device = ? AND quota.day = ${day}
            WHERE message.id = ? AND coalesce(quota.texts, 0) < ${TEXTS_PER_DAY} AND coalesce(quota.bytes, 0) + ? <= ${BYTES_PER_DAY}`, [device, message, bytes]),
          {
            sql: `INSERT INTO sources_text_day (device, day, texts, bytes)
                  SELECT ?, ${day}, 1, ? FROM sources_messages AS message WHERE message.id = ?
                  ON CONFLICT (device, day) DO UPDATE SET texts = texts + excluded.texts, bytes = bytes + excluded.bytes`,
            values: [device, bytes, message],
          },
        );
      }
      writes.push({
        sql: `INSERT INTO sources_words (message, "with", sender, direction, words, attachments, words_by, by, remove_after)
              SELECT id, ?, ?, ?, ?, ?, '', ?, ${expiry('min(happened_at, noticed_at)')} FROM sources_messages WHERE id = ?`,
        values: [party, sender, direction, words, attachments, by, message],
      });
      return { answer: { ...answer('added'), message }, on: `message:${message}`, writes };
    },
  };
}
