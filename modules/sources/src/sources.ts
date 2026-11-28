import type { Write } from '../../../contracts/operation.ts';
import { isReason, isSourceMessage } from '../../../contracts/source-message.ts';
import type { MessageOutcome, Reader, SourceMessage } from '../../../contracts/source-message.ts';
import { isId, isWho } from '../../../contracts/who.ts';
import type { Who } from '../../../contracts/who.ts';
import { stillTrue } from '../../store/src/store.ts';
import type { Store, Tables } from '../../store/src/store.ts';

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

// The messages waiting to be sorted, oldest first, at most `limit` of them,
// leaving out the accounts named. One query.
export async function waitingMessages(store: Store, limit: number, except: readonly string[] = []): Promise<SourceMessage[]> {
  if (except.length > ACCOUNTS_AT_MOST) {
    throw new RangeError(`At most ${ACCOUNTS_AT_MOST} accounts can be left out.`);
  }
  const leftOut = except.length === 0 ? '' : ` AND account NOT IN (${except.map(() => '?').join(', ')})`;
  const rows = await store.rows<Row>(
    `SELECT ${COLUMNS} FROM sources_messages WHERE outcome IS NULL${leftOut} ORDER BY happened_at, id LIMIT ?`,
    ...except,
    limit,
  );
  return rows.map(messageOf);
}

export type AccountCounts = { account: string; waiting: number; held: number };

// For every account that has a message: how many wait and how many are held.
// One query.
export async function countsByAccount(store: Store): Promise<AccountCounts[]> {
  return store.rows<AccountCounts>(
    "SELECT account, COALESCE(SUM(outcome IS NULL), 0) AS waiting, COALESCE(SUM(outcome IS 'held'), 0) AS held FROM sources_messages GROUP BY account ORDER BY account",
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
// is marked gone and given the outcome named, in two statements however many
// there are. They land only while every one of them still waits.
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
    stillTrue(`SELECT 1 WHERE (SELECT COUNT(*) FROM sources_messages WHERE outcome IS NULL AND id IN (${marks})) = ?`, [...ids, ids.length]),
    {
      sql: `UPDATE sources_messages SET reachable = 'gone', outcome = ?, reason = ?, outcome_by = ?, outcome_at = ?, run = ? WHERE outcome IS NULL AND id IN (${marks})`,
      values: [given.outcome, given.reason, given.by, given.at.toISOString(), given.run, ...ids],
    },
  ];
}

// The writes that send a held message back to be sorted. They land only
// while it is still held as it was read.
export function releaseWrites(message: SourceMessage): Write[] {
  if (message.outcome !== 'held') {
    throw new TypeError('Only a held message can be sent back to be sorted.');
  }
  return [
    stillTrue("SELECT 1 FROM sources_messages WHERE id = ? AND outcome = 'held' AND outcome_at = ?", [message.id, message.outcome_at]),
    {
      sql: "UPDATE sources_messages SET outcome = NULL, reason = NULL, outcome_by = NULL, outcome_at = NULL, run = NULL WHERE id = ? AND outcome = 'held'",
      values: [message.id],
    },
  ];
}

// A write that changes nothing, and makes the landing clash unless exactly
// `waiting` messages still wait. A part adds it when what it writes rests on
// that count.
export function stillWaiting(waiting: number): Write {
  return stillTrue('SELECT 1 WHERE (SELECT COUNT(*) FROM sources_messages WHERE outcome IS NULL) = ?', [waiting]);
}

// The reader of an install that has no way to reach a mailbox yet: nothing
// can be read, which is never the same as gone.
export const noReaderYet: Reader = async () => ({ result: 'not_reachable' });
