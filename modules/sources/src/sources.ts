import type { KeptWords } from '../../../contracts/kept-words.ts';
import type { Write } from '../../../contracts/operation.ts';
import { isReason, isSourceMessage } from '../../../contracts/source-message.ts';
import type { MessageOutcome, Reachable, Reader, SourceMessage } from '../../../contracts/source-message.ts';
import { isId, isWho } from '../../../contracts/who.ts';
import type { Who } from '../../../contracts/who.ts';
import { stillTrue } from '../../store/src/store.ts';
import type { Store, Tables } from '../../store/src/store.ts';
import { callSteps, callV2Steps, directVoicemailSteps } from './call-add.ts';
import { captureHealthSteps } from './capture-health.ts';
import { linesStep } from './lines.ts';
import { inboundTextExpiryStep, textSteps } from './text-add.ts';

// The list of source messages. A row has a column for each field of a source
// message and no other, so it has nowhere to put a subject, a sender or a
// body. A provider's IDs and the label IDs hold no space, which the table
// checks too, so none of them can hold a sentence. The limits are written out
// here, not read from contracts: a step that has shipped never changes.
export const sourcesTables: Tables = {
  part: 'sources',
  steps: [
    `CREATE TABLE sources_messages (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('mail', 'text', 'call')),
      account TEXT NOT NULL CHECK (length(account) BETWEEN 1 AND 64),
      provider_id TEXT NOT NULL CHECK (length(provider_id) BETWEEN 1 AND 200 AND instr(provider_id, ' ') = 0),
      thread TEXT CHECK (thread IS NULL OR (length(thread) BETWEEN 1 AND 200 AND instr(thread, ' ') = 0)),
      happened_at TEXT NOT NULL,
      noticed_at TEXT NOT NULL,
      hints TEXT NOT NULL CHECK (length(hints) <= 5200 AND instr(hints, ' ') = 0),
      reachable TEXT NOT NULL CHECK (reachable IN ('yes', 'gone', 'not_reachable')),
      outcome TEXT CHECK (outcome IN ('no_action', 'linked', 'held')),
      reason TEXT CHECK (reason IS NULL OR length(reason) BETWEEN 1 AND 200),
      outcome_by TEXT,
      outcome_at TEXT,
      run TEXT,
      UNIQUE (kind, account, provider_id),
      CHECK ((outcome IS NULL) = (outcome_by IS NULL)),
      CHECK ((outcome IS NULL) = (outcome_at IS NULL)),
      CHECK ((outcome IS NULL) = (run IS NULL)),
      CHECK (reason IS NULL OR outcome IS 'no_action' OR outcome IS 'held'),
      CHECK (outcome IS NOT 'held' OR reason IS NOT NULL)
    ) STRICT`,
    'CREATE INDEX sources_waiting ON sources_messages (happened_at, id) WHERE outcome IS NULL',
    "CREATE INDEX sources_held ON sources_messages (outcome_at, id) WHERE outcome = 'held'",
    // The mail check of each account: its bookmark, the pass under way, its
    // last complete check, its last attempt and its claim. See mail-check.ts.
    `CREATE TABLE sources_mail_checks (
      account TEXT PRIMARY KEY CHECK (length(account) BETWEEN 1 AND 64),
      bookmark TEXT CHECK (bookmark IS NULL OR (length(bookmark) BETWEEN 1 AND 30 AND bookmark NOT GLOB '*[^0-9]*')),
      history_end TEXT CHECK (history_end IS NULL OR (length(history_end) BETWEEN 1 AND 30 AND history_end NOT GLOB '*[^0-9]*')),
      page TEXT CHECK (page IS NULL OR (length(page) BETWEEN 1 AND 512 AND instr(page, ' ') = 0)),
      page_done INTEGER NOT NULL DEFAULT 0 CHECK (page_done >= 0),
      look_after TEXT,
      look_lower TEXT,
      look_before TEXT,
      look_skipped TEXT NOT NULL DEFAULT '[]' CHECK (length(look_skipped) <= 120000 AND instr(look_skipped, ' ') = 0),
      checked_at TEXT,
      checked_by TEXT,
      tried_at TEXT,
      tried TEXT CHECK (tried IN ('checked', 'needs_sign_in', 'setup_refused', 'unreadable', 'not_reachable', 'refused_address', 'rate_limited', 'domain_policy', 'already_checking', 'later', 'disconnected')),
      tried_complete INTEGER CHECK (tried_complete IN (0, 1)),
      tried_by TEXT,
      claim TEXT,
      claim_until TEXT,
      CHECK ((claim IS NULL) = (claim_until IS NULL)),
      CHECK (history_end IS NOT NULL OR page IS NULL),
      CHECK ((look_after IS NULL) = (look_before IS NULL) AND (look_after IS NULL) = (look_lower IS NULL)),
      CHECK ((checked_at IS NULL) = (checked_by IS NULL)),
      CHECK ((tried_at IS NULL) = (tried IS NULL) AND (tried IS NULL) = (tried_by IS NULL) AND (tried IS NULL) = (tried_complete IS NULL))
    ) STRICT`,
    // The look back as one listing: the page token of its page under way, how
    // many of that page's entries are done, whether this listing has noticed
    // anything, and its page size; the later pass's page size; and when the
    // account last took a turn. Each is added to the rows there are, with its
    // default, and nothing else of them changes.
    "ALTER TABLE sources_mail_checks ADD COLUMN look_page TEXT CHECK (look_page IS NULL OR (length(look_page) BETWEEN 1 AND 512 AND instr(look_page, ' ') = 0))",
    'ALTER TABLE sources_mail_checks ADD COLUMN look_found INTEGER NOT NULL DEFAULT 0 CHECK (look_found IN (0, 1))',
    'ALTER TABLE sources_mail_checks ADD COLUMN look_size INTEGER NOT NULL DEFAULT 500 CHECK (look_size BETWEEN 1 AND 500)',
    'ALTER TABLE sources_mail_checks ADD COLUMN history_size INTEGER NOT NULL DEFAULT 15 CHECK (history_size BETWEEN 1 AND 15)',
    'ALTER TABLE sources_mail_checks ADD COLUMN turn_at TEXT',
    // When the bookmark was known good, and when the later pass under way read
    // the end it will move the bookmark to; the bookmark the look back's
    // listing is watched from, whether a shift was seen, and which of its four
    // states the look back is in. See mail-check.ts.
    'ALTER TABLE sources_mail_checks ADD COLUMN bookmark_at TEXT',
    'ALTER TABLE sources_mail_checks ADD COLUMN history_end_at TEXT',
    "ALTER TABLE sources_mail_checks ADD COLUMN look_watch TEXT CHECK (look_watch IS NULL OR (length(look_watch) BETWEEN 1 AND 30 AND look_watch NOT GLOB '*[^0-9]*'))",
    'ALTER TABLE sources_mail_checks ADD COLUMN look_shifted INTEGER NOT NULL DEFAULT 0 CHECK (look_shifted IN (0, 1))',
    'ALTER TABLE sources_mail_checks ADD COLUMN look_settle INTEGER NOT NULL DEFAULT 0 CHECK (look_settle IN (0, 1, 2, 3))',
    // When the look back's listing under way asked for its first page, and
    // whether the look back was started by the code that keeps it watched:
    // a row from before is 0, and what it set aside is not trusted.
    'ALTER TABLE sources_mail_checks ADD COLUMN look_begun_at TEXT',
    'ALTER TABLE sources_mail_checks ADD COLUMN look_kept INTEGER NOT NULL DEFAULT 0 CHECK (look_kept IN (0, 1))',
    // The IDs the later pass, and the look back's listing, set aside on their
    // page under way: what was dealt with on a page read again is known by
    // its ID, never by its place, since Gmail promises no order inside a
    // record nor among messages of one time.
    "ALTER TABLE sources_mail_checks ADD COLUMN page_skipped TEXT NOT NULL DEFAULT '[]' CHECK (length(page_skipped) <= 120000 AND instr(page_skipped, ' ') = 0)",
    "ALTER TABLE sources_mail_checks ADD COLUMN look_page_skipped TEXT NOT NULL DEFAULT '[]' CHECK (length(look_page_skipped) <= 120000 AND instr(look_page_skipped, ' ') = 0)",
    linesStep,
    ...textSteps,
    ...captureHealthSteps,
    // Reading texts back (S6): a conversation's texts newest first, and each
    // line's conversations, without sorting every text of the line.
    "CREATE INDEX sources_text_threads ON sources_messages (account, thread, happened_at, id) WHERE kind = 'text'",
    ...callSteps,
    ...callV2Steps,
    ...directVoicemailSteps,
    inboundTextExpiryStep,
  ],
};

const COLUMNS = 'id, kind, account, provider_id, thread, happened_at, noticed_at, hints, reachable, outcome, reason, outcome_by, outcome_at, run';

type Row = Omit<SourceMessage, 'hints'> & { hints: string };

function messageOf(row: Row): SourceMessage {
  return { ...row, hints: JSON.parse(row.hints) as string[] };
}

// A new ID for a source message: 16 lowercase hex digits from the runtime's
// own random generator.
export function newMessageId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(8)), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

// The write that adds one source message, waiting to be sorted. A value that
// is not exactly a source message, or that already names an outcome, is
// refused here, before it can be written. A message this install already has,
// by its kind, account and the provider's ID, is not added twice. Both times
// are written the one way a time sorts as text.
export function noticeWrite(message: SourceMessage): Write {
  if (!isSourceMessage(message) || message.outcome !== null) {
    throw new TypeError('A noticed message must be exactly a source message with no outcome yet.');
  }
  return {
    sql: `INSERT INTO sources_messages (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL) ON CONFLICT (kind, account, provider_id) DO NOTHING`,
    values: [
      message.id,
      message.kind,
      message.account,
      message.provider_id,
      message.thread,
      new Date(message.happened_at).toISOString(),
      new Date(message.noticed_at).toISOString(),
      JSON.stringify(message.hints),
      message.reachable,
    ],
  };
}

export async function messageById(store: Store, id: string): Promise<SourceMessage | undefined> {
  const [row] = await store.rows<Row>(`SELECT ${COLUMNS} FROM sources_messages WHERE id = ?`, id);
  return row === undefined ? undefined : messageOf(row);
}

// The most accounts one query leaves out. A query takes at most 100 values.
export const ACCOUNTS_AT_MOST = 50;

const DATABASE_NOW = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";
// A text whose words may still be returned, for a message `m` joined to its
// words `w`. Every read that returns a text's words selects with it, and its
// landing ends with `stillReturnableTexts` for the same texts.
export const LIVE_TEXT = `m.kind = 'text' AND m.reachable <> 'gone' AND w.remove_after > ${DATABASE_NOW}`;
const HAS_TEXT = `EXISTS (SELECT 1 FROM sources_words AS w WHERE w.message = m.id AND ${LIVE_TEXT})`;

// The messages waiting to be sorted, oldest first, at most `limit` of them,
// leaving out the accounts named and expired or missing texts the run has
// already been offered. One query, with the exclusions applied before LIMIT.
export async function waitingMessages(store: Store, limit: number, except: readonly string[] = [], offered: readonly string[] = []): Promise<SourceMessage[]> {
  if (except.length > ACCOUNTS_AT_MOST) {
    throw new RangeError(`At most ${ACCOUNTS_AT_MOST} accounts can be left out.`);
  }
  const leftOut = except.length === 0 ? '' : ` AND account NOT IN (${except.map(() => '?').join(', ')})`;
  const skipped = offered.length === 0 ? '' : ` AND (kind = 'mail' OR id NOT IN (SELECT value FROM json_each(?)) OR ${HAS_TEXT} OR ${HAS_CALL})`;
  const rows = await store.rows<Row>(
    `SELECT ${COLUMNS} FROM sources_messages AS m WHERE outcome IS NULL${leftOut}${skipped} ORDER BY happened_at, id LIMIT ?`,
    ...except,
    ...(offered.length === 0 ? [] : [JSON.stringify(offered)]),
    limit,
  );
  return rows.map(messageOf);
}

export type TextHandover = Pick<KeptWords, 'with' | 'sender' | 'direction' | 'words' | 'attachments'>;

// One query for the batch. Its answer contains only the fields that can be
// handed over, and the caller guards their release in the final statement.
export async function textHandovers(store: Store, ids: readonly string[]): Promise<Map<string, TextHandover>> {
  if (ids.length === 0) return new Map();
  const rows = await store.rows<TextHandover & { message: string }>(
    `SELECT w.message, w."with", w.sender, w.direction, w.words, w.attachments
     FROM sources_messages AS m JOIN sources_words AS w ON w.message = m.id
     WHERE m.id IN (SELECT value FROM json_each(?)) AND ${LIVE_TEXT}`,
    JSON.stringify(ids),
  );
  return new Map(rows.map(({ message, ...text }) => [message, text]));
}

// The release check reads the database clock once for the whole hand-over.
// Callers put it last so an answer cannot land at or after a text's cutoff.
export function stillReturnableTexts(ids: readonly string[]): Write {
  return stillTrue(
    `SELECT 1 WHERE (SELECT COUNT(*) FROM sources_messages AS m JOIN sources_words AS w ON w.message = m.id
      WHERE m.id IN (SELECT value FROM json_each(?)) AND ${LIVE_TEXT}) = ?`,
    [JSON.stringify(ids), ids.length],
  );
}

export const LIVE_CALL = `m.kind = 'call' AND m.reachable <> 'gone' AND w.remove_after > ${DATABASE_NOW}`;
const HAS_CALL = `EXISTS (SELECT 1 FROM sources_words AS w WHERE w.message = m.id AND ${LIVE_CALL})`;

export type CallHandover = Pick<KeptWords, 'with' | 'direction' | 'words' | 'words_by'> & { revision: number };

export async function callHandovers(store: Store, ids: readonly string[]): Promise<Map<string, CallHandover>> {
  if (ids.length === 0) return new Map();
  const rows = await store.rows<CallHandover & { message: string }>(
    `SELECT w.message, w."with", w.direction, w.words, w.words_by, c.revision
     FROM sources_messages AS m JOIN sources_words AS w ON w.message = m.id JOIN sources_calls AS c ON c.message = m.id
     WHERE m.id IN (SELECT value FROM json_each(?)) AND ${LIVE_CALL}`,
    JSON.stringify(ids),
  );
  return new Map(rows.map(({ message, ...call }) => [message, call]));
}

export function stillReturnableCalls(calls: ReadonlyMap<string, Pick<CallHandover, 'revision'>>, texts: readonly string[] = []): Write {
  const textCheck = texts.length === 0 ? '' : `AND (SELECT COUNT(*) FROM sources_messages AS m JOIN sources_words AS w ON w.message = m.id
      WHERE m.id IN (SELECT value FROM json_each(?)) AND ${LIVE_TEXT}) = ?`;
  return stillTrue(
    `SELECT 1 WHERE (SELECT COUNT(*) FROM json_each(?) AS offered
      JOIN sources_messages AS m ON m.id = offered.key JOIN sources_words AS w ON w.message = m.id
      JOIN sources_calls AS c ON c.message = m.id AND c.revision = offered.value WHERE ${LIVE_CALL}) = ? ${textCheck}`,
    [JSON.stringify(Object.fromEntries([...calls].map(([id, call]) => [id, call.revision]))), calls.size,
      ...(texts.length === 0 ? [] : [JSON.stringify(texts), texts.length])],
  );
}

export async function availableCallRevision(store: Store, id: string): Promise<number | undefined> {
  const [call] = await store.rows<{ revision: number }>(
    `SELECT c.revision FROM sources_messages AS m JOIN sources_calls AS c ON c.message = m.id WHERE m.id = ? AND ${HAS_CALL}`, id,
  );
  return call?.revision;
}

export function stillCallRevision(message: string, revision: number): Write {
  return stillTrue('SELECT 1 FROM sources_calls WHERE message = ? AND revision = ?', [message, revision]);
}

// Sources holds the outcome. Sorting writes its history and offer changes in
// the same landing, before this clears a no-action outcome at revision zero.
export function waitForFirstCallWords(message: string): Write {
  return {
    sql: `UPDATE sources_messages SET outcome = NULL, reason = NULL, outcome_by = NULL, outcome_at = NULL, run = NULL
      WHERE id = ? AND outcome = 'no_action' AND EXISTS (SELECT 1 FROM sources_calls WHERE message = ? AND revision = 0)`,
    values: [message, message],
  };
}

export type AccountCounts = { account: string; waiting: number; held: number };

// For every account that has a message: how many wait and how many are held.
// With `noticedBy`, only the messages noticed at or before that time are
// looked at. So a count as of a past moment leaves out mail that arrived
// after it, and an account whose first message arrived after it is not in
// the answer at all. One query.
export async function countsByAccount(store: Store, noticedBy?: string): Promise<AccountCounts[]> {
  if (noticedBy === undefined) {
    return store.rows<AccountCounts>(
      "SELECT account, COALESCE(SUM(outcome IS NULL), 0) AS waiting, COALESCE(SUM(outcome IS 'held'), 0) AS held FROM sources_messages GROUP BY account ORDER BY account",
    );
  }
  return store.rows<AccountCounts>(
    "SELECT account, COALESCE(SUM(outcome IS NULL), 0) AS waiting, COALESCE(SUM(outcome IS 'held'), 0) AS held FROM sources_messages WHERE noticed_at <= ? GROUP BY account ORDER BY account",
    noticedBy,
  );
}

// The held messages, the longest held first, at most `limit` of them.
export async function heldMessages(store: Store, limit: number): Promise<SourceMessage[]> {
  const rows = await store.rows<Row>(`SELECT ${COLUMNS} FROM sources_messages WHERE outcome = 'held' ORDER BY outcome_at, id LIMIT ?`, limit);
  return rows.map(messageOf);
}

// An outcome to give a message: what, why, who recorded it, when and in which run.
export type Given = { outcome: MessageOutcome; reason: string | null; by: Who; at: Date; run: string };

function checkGiven(given: Given): void {
  const reasonFits = given.outcome === 'held' ? isReason(given.reason) : given.outcome === 'no_action' ? given.reason === null || isReason(given.reason) : given.reason === null;
  if (!reasonFits || !isWho(given.by) || !isId(given.run)) {
    throw new TypeError('An outcome must say what, who and in which run, with a reason that fits it.');
  }
}

// The writes that give one waiting message its outcome. They land only while
// the message still waits, so two records for one message never both land.
// This part never decides an outcome: only sorting calls this, and it writes
// the line of its own history in the same landing.
export function outcomeWrites(message: SourceMessage, given: Given): Write[] {
  if (message.outcome !== null) {
    throw new TypeError('Only a waiting message can be given an outcome.');
  }
  checkGiven(given);
  return [
    stillTrue('SELECT 1 FROM sources_messages WHERE id = ? AND outcome IS NULL', [message.id]),
    {
      sql: 'UPDATE sources_messages SET outcome = ?, reason = ?, outcome_by = ?, outcome_at = ?, run = ? WHERE id = ? AND outcome IS NULL',
      values: [given.outcome, given.reason, given.by, given.at.toISOString(), given.run, message.id],
    },
  ];
}

// The writes that record waiting messages the provider no longer has: each
// is given the outcome named, and marked gone unless it is marked already,
// as `source_open` may have marked it. So the mark is written once, and the
// outcome is still given. Three statements however many there are. They land
// only while every one of them still waits.
export function goneWrites(messages: readonly SourceMessage[], given: Given): Write[] {
  if (messages.length === 0) {
    return [];
  }
  if (messages.length > ACCOUNTS_AT_MOST || messages.some((message) => message.outcome !== null)) {
    throw new TypeError(`Only waiting messages, at most ${ACCOUNTS_AT_MOST} at once, can be recorded as gone.`);
  }
  checkGiven(given);
  const ids = messages.map((message) => message.id);
  const marks = ids.map(() => '?').join(', ');
  return [
    stillWaitingThese(messages),
    {
      sql: `UPDATE sources_messages SET outcome = ?, reason = ?, outcome_by = ?, outcome_at = ?, run = ? WHERE outcome IS NULL AND id IN (${marks})`,
      values: [given.outcome, given.reason, given.by, given.at.toISOString(), given.run, ...ids],
    },
    { sql: `UPDATE sources_messages SET reachable = 'gone' WHERE reachable <> 'gone' AND id IN (${marks})`, values: ids },
  ];
}

// The writes that send a held message back to be sorted. They land only
// while it is still held. Which hold was read is for sorting to guard, with
// the line of its history that recorded the hold.
export function releaseWrites(message: SourceMessage): Write[] {
  if (message.outcome !== 'held') {
    throw new TypeError('Only a held message can be sent back to be sorted.');
  }
  return [
    stillTrue("SELECT 1 FROM sources_messages WHERE id = ? AND outcome = 'held'", [message.id]),
    {
      sql: "UPDATE sources_messages SET outcome = NULL, reason = NULL, outcome_by = NULL, outcome_at = NULL, run = NULL WHERE id = ? AND outcome = 'held'",
      values: [message.id],
    },
  ];
}

// A write that changes nothing, and makes the landing clash unless exactly
// `waiting` messages still wait, counted as `countsByAccount` counts them:
// all of them, or with `noticedBy` those noticed at or before that time. A
// part adds it when what it writes rests on that count.
export function stillWaiting(waiting: number, noticedBy?: string): Write {
  return noticedBy === undefined
    ? stillTrue('SELECT 1 WHERE (SELECT COUNT(*) FROM sources_messages WHERE outcome IS NULL) = ?', [waiting])
    : stillTrue('SELECT 1 WHERE (SELECT COUNT(*) FROM sources_messages WHERE outcome IS NULL AND noticed_at <= ?) = ?', [noticedBy, waiting]);
}

// A write that changes nothing, and makes the landing clash unless every one
// of these messages still waits. A part adds it when what it writes, or what
// it answers, rests on having read them as waiting. At most 50 at once.
export function stillWaitingThese(messages: readonly Pick<SourceMessage, 'id'>[]): Write {
  if (messages.length === 0 || messages.length > ACCOUNTS_AT_MOST) {
    throw new RangeError(`Between 1 and ${ACCOUNTS_AT_MOST} messages can be guarded at once.`);
  }
  const ids = messages.map((message) => message.id);
  return stillTrue(`SELECT 1 WHERE (SELECT COUNT(*) FROM sources_messages WHERE outcome IS NULL AND id IN (${ids.map(() => '?').join(', ')})) = ?`, [...ids, ids.length]);
}

// A reader that can read nothing, for parts opened with no way to reach a
// mailbox: nothing can be read, which is never the same as gone.
export const noReaderYet: Reader = async () => ({ result: 'not_reachable' });

// The write that marks one message as gone from its source: the provider said
// it no longer has it. It writes only while the message is not yet marked, so
// it is recorded once, and nothing writes the mark back. It touches no outcome.
export function goneMarkWrite(id: string): Write {
  return { sql: "UPDATE sources_messages SET reachable = 'gone' WHERE id = ? AND reachable <> 'gone'", values: [id] };
}

// Read availability and, for a caller allowed to see kept words, the current
// call. The IDs go as one value and availability takes one query either way.
export async function linkedSources(store: Store, ids: readonly string[], includeCall = false): Promise<Map<string, { kind: SourceMessage['kind']; reachable: Reachable; call?: CallHandover }>> {
  if (ids.length === 0) {
    return new Map();
  }
  type Row = { id: string; kind: SourceMessage['kind']; reachable: Reachable } & (CallHandover | { revision: null });
  const callAvailable = includeCall ? 'c.revision IS NOT NULL' : HAS_CALL;
  const callFields = includeCall ? 'w."with", w.direction, w.words, w.words_by, c.revision' : 'NULL AS revision';
  const callJoin = includeCall ? `LEFT JOIN sources_words AS w ON w.message = m.id AND ${LIVE_CALL}
     LEFT JOIN sources_calls AS c ON c.message = w.message` : '';
  const rows = await store.rows<Row>(
    `SELECT m.id, m.kind, CASE WHEN m.kind = 'text' THEN CASE WHEN ${HAS_TEXT} THEN 'yes' ELSE 'gone' END
      WHEN m.kind = 'call' THEN CASE WHEN ${callAvailable} THEN 'yes' ELSE 'gone' END ELSE m.reachable END AS reachable,
      ${callFields}
     FROM sources_messages AS m ${callJoin} WHERE m.id IN (SELECT value FROM json_each(?))`,
    JSON.stringify(ids),
  );
  return new Map(rows.map(({ id, kind, reachable, ...call }) => [id, call.revision === null ? { kind, reachable } : { kind, reachable, call }]));
}

// The mail of one account in these conversations, by Diligent's own ID and
// the provider's conversation ID, and nothing else of it. One query however
// many there are: the conversations go as one value. A conversation the list
// has no message of is left out.
export async function mailOfThreads(store: Store, account: string, threads: readonly string[]): Promise<{ id: string; thread: string }[]> {
  if (threads.length === 0) {
    return [];
  }
  return store.rows<{ id: string; thread: string }>(
    "SELECT id, thread FROM sources_messages WHERE kind = 'mail' AND account = ? AND thread IN (SELECT value FROM json_each(?)) ORDER BY happened_at, id",
    account,
    JSON.stringify([...new Set(threads)]),
  );
}
