import type { Link } from '../../../contracts/link.ts';
import type { Outcome, Work, Write } from '../../../contracts/operation.ts';
import { isReceipt, nothingWaiting } from '../../../contracts/sort-run.ts';
import type { Receipt, ReceiptCounts, RunEnd, SortRun } from '../../../contracts/sort-run.ts';
import { isReading } from '../../../contracts/source-message.ts';
import type { MessageOutcome, MessageWords, Reader, Reading, SourceMessage, UnreadResult } from '../../../contracts/source-message.ts';
import { whoOf } from '../../../contracts/who.ts';
import type { Who } from '../../../contracts/who.ts';
import { SORTED_FIELDS, sortedMatter } from '../../brief/src/brief.ts';
import type { SortedField } from '../../brief/src/brief.ts';
import { linkWrite, newLinkId, personLinksOfMatter, stillPersonLinks } from '../../links/src/links.ts';
import { newPersonId, peopleByIds, personWrite } from '../../people/src/people.ts';
import { captureFreshness } from '../../sources/src/capture-health.ts';
import { callHandovers, countsByAccount, goneWrites, heldMessages, messageById, outcomeWrites, releaseWrites, stillCallRevision, stillReturnableCalls, stillReturnableTexts, stillWaiting, stillWaitingThese, textHandovers, waitForFirstCallWords, waitingMessages } from '../../sources/src/sources.ts';
import type { CallHandover, Given, TextHandover } from '../../sources/src/sources.ts';
import { mailCheckStates } from '../../sources/src/mail-check.ts';
import { settingsOf } from '../../store/src/settings.ts';
import { stillTrue } from '../../store/src/store.ts';
import type { Store, Tables } from '../../store/src/store.ts';
import { BATCH, HELD_LIMIT, MAIL_QUOTE_LIMIT, PEOPLE_ON_MATTER, QUIET_MINUTES, RECORD_LIMITS } from './operations.ts';
import type { LimitedField } from './operations.ts';

// Sort runs, what each run was handed, every outcome ever recorded, and how
// fresh each account is. None of these tables has a column that could hold a
// message's words: a run's row holds counts, and a line of the history holds
// the outcome's name and its one-line reason. One run is open at a time,
// which the index holds: `open` is 1 while a run is open and empty after.
// A run keeps two times apart. `active_at` is when its sorter last used it,
// which the quiet rule is measured from. `floor_at` is the earliest moment the
// run may end at, which `changed` below moves, and the table refuses an end
// before it.
export const sortingTables: Tables = {
  part: 'sorting',
  steps: [
    `CREATE TABLE sorting_runs (
      id TEXT PRIMARY KEY,
      owner TEXT NOT NULL,
      started_at TEXT NOT NULL,
      active_at TEXT NOT NULL,
      floor_at TEXT NOT NULL,
      seq INTEGER NOT NULL,
      open INTEGER CHECK (open = 1),
      ended_at TEXT,
      ended TEXT CHECK (ended IN ('finished', 'stopped', 'timed_out')),
      ended_by TEXT,
      receipt TEXT,
      unread TEXT NOT NULL,
      CHECK ((open IS NULL) = (ended_at IS NOT NULL)),
      CHECK ((ended_at IS NULL) = (ended IS NULL)),
      CHECK ((ended_at IS NULL) = (ended_by IS NULL)),
      CHECK ((ended_at IS NULL) = (receipt IS NULL)),
      CHECK (floor_at >= active_at),
      CHECK (ended_at IS NULL OR ended_at >= floor_at)
    ) STRICT`,
    'CREATE UNIQUE INDEX sorting_one_open_run ON sorting_runs (open)',
    `CREATE TABLE sorting_offers (
      run TEXT NOT NULL,
      message TEXT NOT NULL,
      account TEXT NOT NULL,
      offered_at TEXT NOT NULL,
      outcome TEXT CHECK (outcome IN ('no_action', 'linked', 'held', 'gone')),
      unread TEXT CHECK (unread IN ('needs_sign_in', 'not_reachable', 'rate_limited', 'refused_address')),
      PRIMARY KEY (run, message)
    ) STRICT`,
    `CREATE TABLE sorting_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      message TEXT NOT NULL,
      what TEXT NOT NULL CHECK (what IN ('no_action', 'linked', 'held', 'released')),
      reason TEXT CHECK (reason IS NULL OR length(reason) BETWEEN 1 AND 200),
      who TEXT NOT NULL,
      at TEXT NOT NULL,
      run TEXT
    ) STRICT`,
    'CREATE INDEX sorting_history_by_message ON sorting_history (message)',
    `CREATE TABLE sorting_freshness (
      account TEXT PRIMARY KEY,
      complete_at TEXT,
      complete_by TEXT,
      complete_run TEXT,
      attempt_at TEXT NOT NULL,
      attempt_ended TEXT NOT NULL,
      attempt_complete INTEGER NOT NULL,
      attempt_by TEXT NOT NULL,
      attempt_run TEXT NOT NULL
    ) STRICT`,
    'ALTER TABLE sorting_offers ADD COLUMN call_revision INTEGER',
    // How long the mail body was that the run was handed, for the limit on its
    // quote. The length alone: no word of a mail is kept.
    'ALTER TABLE sorting_offers ADD COLUMN body_length INTEGER',
  ],
};

// The reason Diligent gives a message the provider no longer has.
export const GONE_REASON = 'gone before sorting';

type RunRow = {
  id: string;
  owner: Who;
  started_at: string;
  active_at: string;
  floor_at: string;
  seq: number;
  ended_at: string | null;
  ended: RunEnd | null;
  ended_by: Who | null;
  // The accounts this run could not read, as a JSON list.
  unread: string;
};

const RUN_COLUMNS = 'id, owner, started_at, active_at, floor_at, seq, ended_at, ended, ended_by, unread';

function runOf(row: RunRow): SortRun {
  return { id: row.id, by: row.owner, started_at: row.started_at, active_at: row.active_at, ended_at: row.ended_at, ended: row.ended, ended_by: row.ended_by };
}

type FreshRow = {
  account: string;
  complete_at: string | null;
  complete_by: Who | null;
  complete_run: string | null;
  attempt_at: string;
  attempt_ended: RunEnd;
  attempt_complete: number;
  attempt_by: Who;
  attempt_run: string;
};

function newRunId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(8)), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function marks(count: number, each: string): string {
  return Array.from({ length: count }, () => each).join(', ');
}

// A write that makes the landing clash unless the run is still open.
function stillOpen(run: RunRow): Write {
  return stillTrue('SELECT 1 FROM sorting_runs WHERE id = ? AND open = 1', [run.id]);
}

// The later of two times, as text. Every time here is written the one way a
// time sorts as text.
function later(a: string, b: string): string {
  return a > b ? a : b;
}

// The one write that notes a change to a run. Every landing that uses a run,
// or changes what a run was offered or the outcome of something it was
// offered, includes it, and nothing else writes these columns of an open run.
//
// It moves two things together. One is the run's count of changes, which an
// end rests on: an end counted before the change clashes and is counted again.
// The other is the floor of the run's end: it is never moved back, and it is
// left no earlier than the moment the call began and the moment each message
// the landing touches was noticed. A call is dated when it began and can land
// later, and it can touch a message noticed after it began, so without the
// floor a run could end before something its receipt counts.
//
// `use` says the run's own sorter used it, which is what the quiet rule is
// measured from. A person who sends a held message back has not used the run,
// so that moves the floor and not the last-used time. `run` is the run the
// call read, or 'open' for whichever run is open when the landing lands.
function changed(run: Pick<RunRow, 'id'> | 'open', at: Date, touched: readonly Pick<SourceMessage, 'noticed_at'>[], how: { use: boolean; unread?: string }): Write {
  const floor = touched.reduce((time, message) => later(time, message.noticed_at), at.toISOString());
  const sets = ['seq = seq + 1', 'floor_at = MAX(floor_at, ?)'];
  const values: string[] = [floor];
  if (how.use) {
    sets.push('active_at = MAX(active_at, ?)');
    values.push(at.toISOString());
  }
  if (how.unread !== undefined) {
    sets.push('unread = ?');
    values.push(how.unread);
  }
  return run === 'open'
    ? { sql: `UPDATE sorting_runs SET ${sets.join(', ')} WHERE open = 1`, values }
    : { sql: `UPDATE sorting_runs SET ${sets.join(', ')} WHERE id = ? AND open = 1`, values: [...values, run.id] };
}

// The line of sorting's own history for one outcome, or for a release.
function historyWrite(message: string, what: MessageOutcome | 'released', reason: string | null, who: Who, at: Date, run: string | null): Write {
  return {
    sql: 'INSERT INTO sorting_history (message, what, reason, who, at, run) VALUES (?, ?, ?, ?, ?, ?)',
    values: [message, what, reason, who, at.toISOString(), run],
  };
}

// A message's current outcome and the line of its history are one fact in two
// tables. They are written here, together, and nowhere else: the row of the
// source message through sources, and the line of the history.
function recordedWrites(message: SourceMessage, given: Given): Write[] {
  return [...outcomeWrites(message, given), historyWrite(message.id, given.outcome, given.reason, given.by, given.at, given.run)];
}

// A transcript completion invalidates any offer of an earlier revision. A
// call judged no-action without any words waits again. Closed runs and
// linked or held outcomes retain their own original records.
export function transcriptChangedWrites(message: string, noticedAt: string, at: Date): Write[] {
  const requeue = `SELECT m.id FROM sources_messages AS m JOIN sources_calls AS c ON c.message = m.id
    WHERE m.id = ? AND m.outcome = 'no_action' AND c.revision = 0`;
  const stale = `SELECT m.id FROM sources_messages AS m WHERE m.id = ? AND (m.outcome IS NULL OR EXISTS (${requeue}))`;
  const openRun = changed('open', at, [{ noticed_at: noticedAt }], { use: false });
  return [
    {
      sql: `INSERT INTO sorting_history (message, what, reason, who, at, run)
        SELECT id, 'released', 'transcript arrived', 'diligent', MAX(?, noticed_at, outcome_at), run
        FROM sources_messages WHERE id IN (${requeue})`,
      values: [at.toISOString(), message],
    },
    {
      sql: `${openRun.sql} AND EXISTS (${stale})`,
      values: [...openRun.values, message, message],
    },
    {
      sql: `DELETE FROM sorting_offers WHERE message IN (${stale}) AND run IN (SELECT id FROM sorting_runs WHERE open = 1)`,
      values: [message, message],
    },
    waitForFirstCallWords(message),
  ];
}

function goneRecordedWrites(messages: readonly SourceMessage[], given: Given): Write[] {
  if (messages.length === 0) {
    return [];
  }
  return [
    ...goneWrites(messages, given),
    {
      sql: `INSERT INTO sorting_history (message, what, reason, who, at, run) VALUES ${marks(messages.length, '(?, ?, ?, ?, ?, ?)')}`,
      values: messages.flatMap((message) => [message.id, given.outcome, given.reason, given.by, given.at.toISOString(), given.run]),
    },
  ];
}

// The ID of the newest line of a message's history, or null if it has none.
async function newestLine(store: Store, message: string): Promise<number | null> {
  const [row] = await store.rows<{ line: number | null }>('SELECT MAX(id) AS line FROM sorting_history WHERE message = ?', message);
  return row?.line ?? null;
}

// A release lands only on the hold it read. The hold is the newest line of
// the message's history, read as `line`: every outcome and every release adds
// a line in the same landing, and a line's ID is never used again, so no two
// holds of one message share it, whatever their times.
function releasedWrites(message: SourceMessage, line: number | null, who: Who, at: Date): Write[] {
  return [
    stillTrue('SELECT 1 WHERE (SELECT MAX(id) FROM sorting_history WHERE message = ?) IS ?', [message.id, line]),
    ...releaseWrites(message),
    historyWrite(message.id, 'released', null, who, at, null),
  ];
}

async function openRun(store: Store): Promise<RunRow | undefined> {
  const [row] = await store.rows<RunRow>(`SELECT ${RUN_COLUMNS} FROM sorting_runs WHERE open = 1`);
  return row;
}

// The writes that end a run, and the receipt they give it. The receipt is
// counted from what the run was offered and from what still waits, so the
// writes land only while both are as they were counted.
//
// The end and the counts tell one story. The run ends no earlier than its
// floor, which `changed` keeps: so nothing the receipt counts was done, or
// noticed, after the end. And only mail noticed by the end is counted as
// waiting, so mail that arrived after a run's end is never in that run's
// receipt.
async function endWrites(store: Store, run: RunRow, how: RunEnd, by: Who, asked: Date): Promise<{ receipt: Receipt; writes: Write[] }> {
  const endedAt = later(asked.toISOString(), run.floor_at);
  const handed = await store.rows<Omit<ReceiptCounts, 'not_offered'>>(
    `SELECT account, COUNT(*) AS offered,
      COALESCE(SUM(outcome IS 'no_action'), 0) AS no_action,
      COALESCE(SUM(outcome IS 'linked'), 0) AS linked,
      COALESCE(SUM(outcome IS 'held'), 0) AS held,
      COALESCE(SUM(outcome IS 'gone'), 0) AS gone,
      COALESCE(SUM(outcome IS NULL), 0) AS left_waiting
    FROM sorting_offers WHERE run = ? GROUP BY account`,
    run.id,
  );
  const known = await countsByAccount(store, endedAt);
  const waiting = new Map(known.map((counts) => [counts.account, counts.waiting]));
  const accounts: ReceiptCounts[] = [];
  const nothingLeft = new Map<string, boolean>();
  for (const account of [...new Set([...handed.map((counts) => counts.account), ...waiting.keys()])].sort()) {
    const mine = handed.find((counts) => counts.account === account) ?? { account, offered: 0, no_action: 0, linked: 0, held: 0, gone: 0, left_waiting: 0 };
    // The two counts are read one after the other. If a record landed in
    // between, fewer wait than the run's own note says were left, and this
    // would go below zero. It is held at zero, and nothing wrong lands: such a
    // record moved the run's count of changes, so the guard below makes the
    // landing clash and the end is counted again.
    const counts: ReceiptCounts = { ...mine, not_offered: Math.max(0, (waiting.get(account) ?? 0) - mine.left_waiting) };
    nothingLeft.set(account, nothingWaiting(counts));
    if (counts.offered > 0 || counts.not_offered > 0) {
      accounts.push(counts);
    }
  }
  const ended: SortRun = { ...runOf(run), ended_at: endedAt, ended: how, ended_by: by };
  const receipt: Receipt = { run: ended, complete: accounts.every(nothingWaiting), accounts };
  if (!isReceipt(receipt)) {
    throw new Error('The counts of a sort run do not add up.');
  }
  const writes: Write[] = [
    stillTrue('SELECT 1 FROM sorting_runs WHERE id = ? AND seq = ? AND open = 1', [run.id, run.seq]),
    stillWaiting(known.reduce((sum, counts) => sum + counts.waiting, 0), endedAt),
    {
      sql: 'UPDATE sorting_runs SET open = NULL, ended_at = ?, ended = ?, ended_by = ?, receipt = ? WHERE id = ? AND open = 1',
      values: [ended.ended_at, how, by, JSON.stringify(receipt), run.id],
    },
  ];
  // "Last complete sort" moves for an account only when the run ends with
  // nothing left waiting for that account, by the receipt's own counts. The
  // last attempt always moves.
  for (const { account } of known) {
    const left = nothingLeft.get(account) === true ? 0 : 1;
    const attempt = [ended.ended_at, how, left === 0 ? 1 : 0, run.owner, run.id];
    writes.push(
      left === 0
        ? {
            sql: `INSERT INTO sorting_freshness (account, complete_at, complete_by, complete_run, attempt_at, attempt_ended, attempt_complete, attempt_by, attempt_run)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT (account) DO UPDATE SET complete_at = excluded.complete_at, complete_by = excluded.complete_by, complete_run = excluded.complete_run,
                attempt_at = excluded.attempt_at, attempt_ended = excluded.attempt_ended, attempt_complete = excluded.attempt_complete, attempt_by = excluded.attempt_by, attempt_run = excluded.attempt_run`,
            values: [account, ended.ended_at, run.owner, run.id, ...attempt],
          }
        : {
            sql: `INSERT INTO sorting_freshness (account, attempt_at, attempt_ended, attempt_complete, attempt_by, attempt_run)
              VALUES (?, ?, ?, ?, ?, ?)
              ON CONFLICT (account) DO UPDATE SET attempt_at = excluded.attempt_at, attempt_ended = excluded.attempt_ended, attempt_complete = excluded.attempt_complete, attempt_by = excluded.attempt_by, attempt_run = excluded.attempt_run`,
            values: [account, ...attempt],
          },
    );
  }
  return { receipt, writes };
}

// Diligent's own bookkeeping, done before any sorting operation looks: a run
// that has not been used for 30 minutes is ended as timed out, by `diligent`,
// as of the moment its time ran out. It lands by itself, guarded on what was
// read, so two callers at once write it once. What it writes depends on the
// clock and on the rows alone, never on the caller or on anything it sent.
// Returns the run that is open now, or null.
//
// The close is tried twice, and after each try the run is looked at again. So
// a close that clashed, because something landed between its count and its
// landing, is counted again, and when that second close lands the caller goes
// on to its own work. Only a run still open and quiet after two tries stops
// the call.
async function settle(store: Store, now: Date): Promise<RunRow | null> {
  for (let closes = 0; ; closes += 1) {
    const run = await openRun(store);
    if (run === undefined) {
      return null;
    }
    const quietAt = new Date(run.active_at).getTime() + QUIET_MINUTES * 60_000;
    if (now.getTime() < quietAt) {
      return run;
    }
    if (closes === 2) {
      throw new Error('A sort run that has gone quiet could not be closed.');
    }
    const ending = await endWrites(store, run, 'timed_out', 'diligent', new Date(quietAt));
    // Landed, or another landing came first: either way, look again.
    await store.land(ending.writes);
  }
}

function answer(result: string, description: string, fields: Record<string, unknown> = {}): Outcome {
  return { answer: { result, description, ...fields } };
}

function invalid(about: string): Outcome {
  return answer('invalid_input', `The input is not what this operation takes. ${about}`);
}

function receiptWords(receipt: Receipt): string {
  const sum = (field: 'offered' | 'left_waiting' | 'not_offered'): number => receipt.accounts.reduce((total, counts) => total + counts[field], 0);
  const ended = { finished: 'was finished', stopped: 'was stopped', timed_out: 'timed out' }[receipt.run.ended!];
  return `The sort run ${ended}. It is ${receipt.complete ? 'complete' : 'partial'}. Messages handed to it: ${sum('offered')}. Of those, left waiting: ${sum('left_waiting')}. Waiting and never handed to it: ${sum('not_offered')}.`;
}

// What `sort_next` hands over for one message: its IDs, with a text's own
// fields or a full mail's words. An offer can also record gone or unread.
type Handed = Pick<SourceMessage, 'id' | 'kind' | 'account' | 'provider_id' | 'thread' | 'happened_at' | 'hints'> & {
  words?: MessageWords;
  text?: TextHandover;
  call?: CallHandover;
};

function idsOf(message: SourceMessage): Handed {
  const { id, kind, account, provider_id, thread, happened_at, hints } = message;
  return { id, kind, account, provider_id, thread, happened_at, hints };
}

// The inputs of `sort_record` that are given only with a linked outcome.
const LINKED_ONLY = ['matter', ...SORTED_FIELDS, 'quote', 'sender', 'close', 'person', 'person_name'] as const;

type PersonSaid = 'none' | 'proposed' | 'added' | 'already_on' | 'removed_earlier' | 'matter_full';

export function sortingWork(store: Store, reader: Reader): Readonly<Record<string, Work>> {
  // One read of one message. A reader that fails, or returns something that
  // is not a reading, could not read it: that is never the same as gone.
  async function read(message: SourceMessage): Promise<Reading> {
    try {
      const reading = await reader(message);
      return isReading(reading) ? reading : { result: 'not_reachable' };
    } catch {
      return { result: 'not_reachable' };
    }
  }

  // The person a linked record proposes for its matter. A person already on
  // the matter is not proposed twice, and one the person took off it is not
  // proposed for it again.
  async function proposal(
    matter: string,
    made: boolean,
    input: Record<string, unknown>,
    who: Who,
    at: Date,
  ): Promise<{ unknown: true } | { unknown: false; said: PersonSaid; link: string | null; writes: Write[] }> {
    const byId = typeof input.person === 'string' ? input.person : null;
    const byName = typeof input.person_name === 'string' ? input.person_name : null;
    if (byId === null && byName === null) {
      return { unknown: false, said: 'none', link: null, writes: [] };
    }
    if (byId !== null && (await peopleByIds(store, [byId])).length === 0) {
      return { unknown: true };
    }
    // The matter's person links, removed ones included. A matter takes at
    // most PEOPLE_ON_MATTER of them, so this is one query of links and, for a
    // name, one of people, however long the matter has lived. One more than
    // the limit is asked for, to know when a matter is over it.
    const links = made ? [] : await personLinksOfMatter(store, matter, PEOPLE_ON_MATTER + 1);
    const full = links.length >= PEOPLE_ON_MATTER;
    // What is decided here rests on the matter's people as they were read:
    // who is linked, and whose link is in force. A person another record added
    // since, or one the person took off since, changes that, and the record is
    // made again on the matter as it is then.
    const guard = made ? [] : [stillPersonLinks(matter, links.length, links.filter((link) => link.state !== 'removed').length)];
    let same: Link[];
    if (byId !== null) {
      same = links.filter((link) => link.person === byId);
    } else if (links.length > PEOPLE_ON_MATTER) {
      // Over the limit, which no record can bring about: no names are read.
      return { unknown: false, said: 'matter_full', link: null, writes: guard };
    } else {
      const named = new Set((await peopleByIds(store, links.map((link) => link.person!))).filter((person) => person.name === byName).map((person) => person.id));
      same = links.filter((link) => named.has(link.person!));
    }
    if (same.some((link) => link.state !== 'removed')) {
      return { unknown: false, said: 'already_on', link: null, writes: guard };
    }
    if (same.length > 0) {
      return { unknown: false, said: 'removed_earlier', link: null, writes: guard };
    }
    if (full) {
      return { unknown: false, said: 'matter_full', link: null, writes: guard };
    }
    const writes: Write[] = [...guard];
    const person = byId ?? newPersonId();
    if (byId === null) {
      writes.push(personWrite({ id: person, name: byName!, confirmed: 'no' }, at));
    }
    // A person an agent names is proposed, and stays unconfirmed until the
    // person accepts. One the person names themself is on the matter at once.
    const mine = who === 'you';
    const link: Link = {
      id: newLinkId(),
      kind: 'person',
      matter,
      message: null,
      person,
      state: mine ? 'active' : 'proposed',
      made_by: who,
      made_at: at.toISOString(),
      accepted_by: mine ? who : null,
      accepted_at: mine ? at.toISOString() : null,
      removed_by: null,
      removed_at: null,
      quote: null,
      sender: null,
      sent_at: null,
    };
    writes.push(linkWrite(link));
    return { unknown: false, said: mine ? 'added' : 'proposed', link: link.id, writes };
  }

  const noRun = (): Outcome => answer('run_ended', "The run named is not an open sort run of the caller's.");

  // The run a call names, when it is open and the caller's own, or for a stop
  // by the person any open run. A call acts on the run it names and on no
  // other: when that run has ended, the call finds no run, even if another
  // run has opened since, on this pass or on a later one.
  async function runNamed(input: Record<string, unknown>, who: Who, now: Date, anyOwner = false): Promise<RunRow | null> {
    const open = await settle(store, now);
    if (open === null || open.id !== input.run) {
      return null;
    }
    return open.owner === who || (anyOwner && who === 'you') ? open : null;
  }

  return {
    async sort_status({ now }) {
      const run = await settle(store, now);
      const counts = await countsByAccount(store);
      const fresh = new Map((await store.rows<FreshRow>('SELECT * FROM sorting_freshness')).map((row) => [row.account, row]));
      // Each account's mail check, from sources. An account that has been
      // checked and has no message yet is listed too, with nothing waiting.
      const checks = new Map((await mailCheckStates(store)).map((state) => [state.account, state]));
      const known = new Map(counts.map((count) => [count.account, count]));
      for (const account of checks.keys()) {
        if (!known.has(account)) {
          known.set(account, { account, waiting: 0, held: 0 });
        }
      }
      const listed = [...known.values()].sort((a, b) => (a.account < b.account ? -1 : a.account > b.account ? 1 : 0));
      const accounts = listed.map(({ account, waiting, held }) => {
        const row = fresh.get(account);
        const check = checks.get(account);
        return {
          account,
          waiting,
          held,
          last_mail_check: check?.last_mail_check ?? null,
          last_mail_attempt: check?.last_mail_attempt ?? null,
          look_back: check?.look_back ?? null,
          last_complete_sort: row === undefined || row.complete_at === null ? null : { at: row.complete_at, by: row.complete_by, run: row.complete_run },
          last_attempt:
            row === undefined ? null : { at: row.attempt_at, ended: row.attempt_ended, complete: row.attempt_complete === 1, by: row.attempt_by, run: row.attempt_run },
        };
      });
      const waiting = counts.reduce((sum, account) => sum + account.waiting, 0);
      const held = counts.reduce((sum, account) => sum + account.held, 0);
      return answer(
        'status',
        `Accounts: ${accounts.length}. Messages waiting to be sorted: ${waiting}. Held: ${held}. ${run === null ? 'No sort run is open.' : 'A sort run is open.'}`,
        { accounts, run: run === null ? null : runOf(run), lines: await captureFreshness(store) },
      );
    },

    async sort_start({ caller, now }) {
      const who = whoOf(caller)!;
      const run = await settle(store, now);
      if (run !== null) {
        if (run.owner !== who) {
          return answer('run_open_elsewhere', 'A sort run that belongs to another caller is open.', { run: runOf(run) });
        }
        return {
          on: `run:${run.id}`,
          answer: { result: 'resumed', description: "The caller's own sort run was still open, and is picked up.", run: { ...runOf(run), active_at: later(run.active_at, now.toISOString()) } },
          writes: [stillOpen(run), changed(run, now, [], { use: true })],
        };
      }
      const waiting = (await countsByAccount(store)).reduce((sum, account) => sum + account.waiting, 0);
      if (waiting === 0) {
        return answer('nothing_waiting', 'No message waits to be sorted. No run was opened.');
      }
      const started: SortRun = { id: newRunId(), by: who, started_at: now.toISOString(), active_at: now.toISOString(), ended_at: null, ended: null, ended_by: null };
      return {
        on: `run:${started.id}`,
        answer: { result: 'started', description: `A sort run was opened. Messages waiting to be sorted: ${waiting}.`, run: started, waiting },
        // The index on open runs refuses a second one, so two callers that
        // start at once open one run between them. The index does not see a
        // run that opened and ended in between: so the run is opened only
        // while as many messages wait as were counted here. If another sorter
        // sorted some or all of them meanwhile, this start is made again, and
        // answers from the count as it then is.
        writes: [
          stillWaiting(waiting),
          {
            sql: "INSERT INTO sorting_runs (id, owner, started_at, active_at, floor_at, seq, open, unread) VALUES (?, ?, ?, ?, ?, 0, 1, '[]')",
            values: [started.id, who, started.started_at, started.active_at, started.active_at],
          },
        ],
      };
    },

    async sort_next({ caller, input, now }) {
      const who = whoOf(caller)!;
      const run = await runNamed(input, who, now);
      if (run === null) {
        return noRun();
      }
      const { handover_level: level } = await settingsOf(store);
      const unread = JSON.parse(run.unread) as string[];
      const offered = await store.rows<{ message: string }>('SELECT message FROM sorting_offers WHERE run = ? AND outcome IS NULL', run.id);
      const waiting = await waitingMessages(store, BATCH, unread, offered.map(({ message }) => message));
      if (waiting.length === 0) {
        const about = unread.length === 0 ? '' : ` Accounts that could not be read, whose messages stay waiting: ${unread.join(', ')}.`;
        return {
          answer: { result: 'none_left', description: `No message is left for this run to hand over.${about}`, run: run.id, unread_accounts: unread },
          writes: [stillOpen(run), changed(run, now, [], { use: true })],
        };
      }

      const handed: Handed[] = [];
      const gone: SourceMessage[] = [];
      const left: { message: SourceMessage; why: UnreadResult }[] = [];
      const texts = await textHandovers(store, waiting.filter(({ kind }) => kind === 'text').map(({ id }) => id));
      const calls = await callHandovers(store, waiting.filter(({ kind }) => kind === 'call').map(({ id }) => id));
      const readings = await Promise.all(waiting.map((message) => level === 'full' && message.kind === 'mail' ? read(message) : undefined));
      for (const [index, message] of waiting.entries()) {
        const reading = readings[index];
        if (message.kind === 'text') {
          const text = texts.get(message.id);
          if (text === undefined) gone.push(message);
          else handed.push({ ...idsOf(message), text });
        } else if (message.kind === 'call') {
          const call = calls.get(message.id);
          if (call === undefined) gone.push(message);
          else handed.push({ ...idsOf(message), call });
        } else if (reading === undefined) {
          handed.push(idsOf(message));
        } else if (reading.result === 'read') {
          handed.push({ ...idsOf(message), words: reading.words });
        } else if (reading.result === 'gone') {
          gone.push(message);
        } else {
          left.push({ message, why: reading.result });
        }
      }

      const when = now.toISOString();
      const nowUnread = [...new Set([...unread, ...left.map(({ message }) => message.account)])].sort();
      const writes: Write[] = [
        // The list of unread accounts is written from the one read here.
        stillTrue('SELECT 1 FROM sorting_runs WHERE id = ? AND open = 1 AND unread = ?', [run.id, run.unread]),
        // Every message here was read as waiting. If one was recorded while
        // this call was reading the mail, nothing of this hand-over lands and
        // it is made again: so a message that has its outcome is never handed
        // over, and never noted as unread.
        stillWaitingThese(waiting),
      ];
      if (handed.length > 0) {
        // A run handed the same mail again keeps the shortest body it was
        // handed, and a hand-over with no body takes no length away.
        writes.push({
          sql: `INSERT INTO sorting_offers (run, message, account, offered_at, call_revision, body_length) VALUES ${marks(handed.length, '(?, ?, ?, ?, ?, ?)')} ON CONFLICT (run, message) DO UPDATE SET body_length = excluded.body_length WHERE excluded.body_length IS NOT NULL AND (sorting_offers.body_length IS NULL OR excluded.body_length < sorting_offers.body_length)`,
          values: handed.flatMap((message) => [run.id, message.id, message.account, when, message.call?.revision ?? null, message.words?.body.length ?? null]),
        });
      }
      if (left.length > 0) {
        writes.push({
          sql: `INSERT INTO sorting_offers (run, message, account, offered_at, unread) VALUES ${marks(left.length, '(?, ?, ?, ?, ?)')} ON CONFLICT (run, message) DO UPDATE SET unread = excluded.unread WHERE sorting_offers.outcome IS NULL`,
          values: left.flatMap(({ message, why }) => [run.id, message.id, message.account, when, why]),
        });
      }
      if (gone.length > 0) {
        const goneCapture = gone.filter(({ kind }) => kind !== 'mail').map(({ id }) => id);
        if (goneCapture.length > 0) {
          // A first offer may have landed since this pass read the run's
          // offers. Keep it for a late record and retry without that text.
          writes.push(stillTrue(`SELECT 1 WHERE NOT EXISTS (
            SELECT 1 FROM sorting_offers WHERE run = ? AND outcome IS NULL AND message IN (SELECT value FROM json_each(?))
          )`, [run.id, JSON.stringify(goneCapture)]));
        }
        writes.push(
          // A message that vanished before it was sorted: Diligent records it
          // as no action, and the run counts it as gone.
          ...goneRecordedWrites(gone, { outcome: 'no_action', reason: GONE_REASON, by: 'diligent', at: now, run: run.id }),
          {
            sql: `INSERT INTO sorting_offers (run, message, account, offered_at, outcome) VALUES ${marks(gone.length, "(?, ?, ?, ?, 'gone')")} ON CONFLICT (run, message) DO UPDATE SET outcome = 'gone'`,
            values: gone.flatMap((message) => [run.id, message.id, message.account, when]),
          },
        );
      }
      // Every message here was offered: handed over, left unread, or found
      // gone. One of them may have been noticed after this call began.
      writes.push(changed(run, now, waiting, { use: true, unread: JSON.stringify(nowUnread) }));

      const also = [gone.length === 0 ? '' : ` Gone, and recorded as no action: ${gone.length}.`, left.length === 0 ? '' : ` Could not be read, and still waiting: ${left.length}.`].join('');
      const origin = texts.size === 0 ? '' : " A text's words, and who it says it is with, are as they were reported when the text was brought in.";
      return {
        answer: {
          result: 'messages',
          description: `Messages to sort, oldest first: ${handed.length}. The mail handover level is ${level}.${also}${origin}`,
          run: run.id,
          handover_level: level,
          messages: handed,
          gone: gone.map((message) => message.id),
          left: left.map(({ message, why }) => ({ message: message.id, account: message.account, why })),
        },
        writes,
        ...(calls.size > 0 ? { finalCheck: stillReturnableCalls(calls, [...texts.keys()]) }
          : texts.size > 0 ? { finalCheck: stillReturnableTexts([...texts.keys()]) } : {}),
      };
    },

    async sort_record({ caller, input, now }) {
      const who = whoOf(caller)!;
      const run = await runNamed(input, who, now);
      if (run === null) {
        return noRun();
      }
      const outcome = input.outcome as MessageOutcome;
      const reason = typeof input.reason === 'string' ? input.reason : null;
      const given = (field: string): boolean => input[field] !== undefined;
      if (outcome !== 'linked') {
        const extra = LINKED_ONLY.find(given);
        if (extra !== undefined) {
          return invalid(`\`${extra}\` is given with linked only.`);
        }
        if (outcome === 'held' && reason === null) {
          return invalid('A held message needs its `reason`.');
        }
      } else {
        if (reason !== null) {
          return invalid('`reason` is given with held or no_action only.');
        }
        if (!given('sender')) {
          return invalid('A linked message needs its `quote` and its `sender`.');
        }
        if (given('person') && given('person_name')) {
          return invalid('Give `person` or `person_name`, not both.');
        }
      }
      const id = String(input.message);
      // Only a message that was handed over can be recorded: one the run was
      // told it could not read was offered, and not handed over.
      const [offer] = await store.rows<{ outcome: string | null; unread: string | null; call_revision: number | null; body_length: number | null }>(
        'SELECT outcome, unread, call_revision, body_length FROM sorting_offers WHERE run = ? AND message = ?', run.id, id,
      );
      const message = offer === undefined || offer.outcome !== null || offer.unread !== null ? undefined : await messageById(store, id);
      // A mail's quote has a limit of its own, from the length noted when it
      // was handed over. With none noted, no body was handed over, and the
      // limit is the most a mail's quote holds.
      const mailQuote = message?.kind !== 'mail' || message.outcome !== null
        ? null
        : Math.min(MAIL_QUOTE_LIMIT, Math.floor((offer!.body_length ?? Infinity) / 2));
      // Only a mail whose limit leaves no room for a quote is linked without one.
      if (outcome === 'linked' && !given('quote') && mailQuote !== 0) {
        return invalid('A linked message needs its `quote` and its `sender`.');
      }
      for (const [field, most] of Object.entries(RECORD_LIMITS) as [LimitedField, number][]) {
        const limit = field === 'quote' ? (mailQuote ?? most) : most;
        const text = input[field];
        if (typeof text === 'string' && text.length > limit) {
          return answer('too_long', `\`${field}\` holds ${text.length.toLocaleString('en-US')} ${text.length === 1 ? 'character' : 'characters'}. Its limit is ${limit.toLocaleString('en-US')}. Nothing was recorded.`, { field, limit });
        }
      }
      if (message === undefined || message.outcome !== null) {
        return answer('not_in_run', 'That message is not waiting in the run named: the run was not handed it, or it already has its outcome.');
      }
      const revision = offer!.call_revision;
      if (message.kind === 'call' && (revision === null || input.call_revision !== revision)) {
        return answer('call_changed', 'Ask sort_next and record the revision of the call it hands over.');
      }
      if (message.kind !== 'call' && given('call_revision')) return invalid('Give `call_revision` with a call only.');

      // What every record writes: the outcome with its line of history, the
      // run's own note of it, and that the run was used. They land only while
      // the run is open and the message still waits in it.
      const recorded: Write[] = [
        stillOpen(run),
        // The length the quote was measured against is still the one noted.
        stillTrue('SELECT 1 FROM sorting_offers WHERE run = ? AND message = ? AND outcome IS NULL AND unread IS NULL AND body_length IS ?', [run.id, id, offer!.body_length]),
        ...(revision === null ? [] : [stillCallRevision(id, revision)]),
        ...recordedWrites(message, { outcome, reason, by: who, at: now, run: run.id }),
        { sql: 'UPDATE sorting_offers SET outcome = ? WHERE run = ? AND message = ? AND outcome IS NULL', values: [outcome, run.id, id] },
        changed(run, now, [message], { use: true }),
      ];
      if (outcome !== 'linked') {
        const words = outcome === 'held' ? 'The message was held for the person, with its reason.' : 'The message was recorded as no action.';
        return { on: `message:${id}`, answer: { result: 'recorded', description: words, message: id, outcome }, writes: recorded };
      }

      const fields: Partial<Record<SortedField, string>> = {};
      for (const field of SORTED_FIELDS) {
        if (typeof input[field] === 'string') {
          fields[field] = input[field];
        }
      }
      const sorted = await sortedMatter(
        store,
        { matter: typeof input.matter === 'string' ? input.matter : undefined, fields, close: input.close === true, messageAt: message.happened_at },
        who,
        now,
      );
      if (sorted.found === 'invalid') {
        return invalid(sorted.about);
      }
      if (sorted.found === 'unknown_matter') {
        return answer('unknown_matter', 'No matter has that ID. Nothing was recorded.');
      }
      if (sorted.found === 'dismissed') {
        return answer('matter_dismissed', `The person dismissed the matter "${sorted.matter.title}". Nothing was recorded.`);
      }
      const person = await proposal(sorted.matter.id, sorted.made, input, who, now);
      if (person.unknown) {
        return answer('unknown_person', 'No person has that ID. Nothing was recorded.');
      }
      const link: Link = {
        id: newLinkId(),
        kind: 'message',
        matter: sorted.matter.id,
        message: id,
        person: null,
        // A message link made by sorting is in force at once.
        state: 'active',
        made_by: who,
        made_at: now.toISOString(),
        accepted_by: null,
        accepted_at: null,
        removed_by: null,
        removed_at: null,
        // Empty only for a mail with no room for a quote.
        quote: given('quote') ? String(input.quote) : '',
        sender: String(input.sender),
        sent_at: message.happened_at,
      };

      const title = sorted.matter.title;
      const said = [
        `it was linked to the matter "${title}"${sorted.made ? ', which was made for it' : ''}.`,
        sorted.closed ? ' The matter was marked done.' : '',
        sorted.reopened ? ' The matter was reopened.' : '',
        sorted.notClosed === null ? '' : ` ${sorted.notClosed}`,
        {
          none: '',
          proposed: ' A person was proposed for it.',
          added: ' A person was added to it.',
          already_on: ' The person named was already on it.',
          removed_earlier: ' The person named was taken off it earlier and was not proposed again.',
          matter_full: ` The person named was not added: the matter already has ${PEOPLE_ON_MATTER} people, which is the most one takes.`,
        }[person.said],
      ].join('');
      const left = sorted.left;
      return {
        on: `matter:${sorted.matter.id}`,
        answer: {
          // A field the person set is left by rule. It is not a failed part
          // of the change: everything else of the record lands, together.
          result: left.length === 0 ? 'recorded' : 'owner_field',
          description:
            left.length === 0
              ? `The message's outcome was recorded: ${said}`
              : `The message's outcome was recorded: ${said} These fields are the person's and were left as they were: ${left.join(', ')}.`,
          message: id,
          outcome,
          matter: sorted.matter,
          made: sorted.made,
          link: link.id,
          left,
          closed: sorted.closed,
          reopened: sorted.reopened,
          person: person.said,
          person_link: person.link,
        },
        // The person's writes begin with their guard on the matter's links,
        // so they come before the message's own link is added.
        writes: [...recorded, ...sorted.writes, ...person.writes, linkWrite(link)],
      };
    },

    async sort_finish({ caller, input, now }) {
      const who = whoOf(caller)!;
      const run = await runNamed(input, who, now);
      if (run === null) {
        return noRun();
      }
      const { receipt, writes } = await endWrites(store, run, 'finished', who, now);
      return { on: `run:${run.id}`, answer: { result: 'receipt', description: receiptWords(receipt), receipt }, writes };
    },

    async sort_stop({ caller, input, now }) {
      const who = whoOf(caller)!;
      // The person may stop any run. An agent may stop its own.
      const run = await runNamed(input, who, now, true);
      if (run === null) {
        return answer('run_ended', 'The run named is not open, or is not one the caller may stop.');
      }
      const { receipt, writes } = await endWrites(store, run, 'stopped', who, now);
      return { on: `run:${run.id}`, answer: { result: 'receipt', description: receiptWords(receipt), receipt }, writes };
    },

    async sort_receipt({ input, now }) {
      await settle(store, now);
      const [row] = await store.rows<{ receipt: string }>('SELECT receipt FROM sorting_runs WHERE id = ? AND receipt IS NOT NULL', String(input.run));
      if (row === undefined) {
        return answer('unknown_run', 'No sort run that has ended has that ID.');
      }
      const receipt = JSON.parse(row.receipt) as Receipt;
      return answer('receipt', receiptWords(receipt), { receipt });
    },

    async held_list({ now }) {
      await settle(store, now);
      const found = await heldMessages(store, HELD_LIMIT + 1);
      const held = found.slice(0, HELD_LIMIT).map((message) => ({
        ...idsOf(message),
        reason: message.reason,
        held_by: message.outcome_by,
        held_at: message.outcome_at,
        run: message.run,
      }));
      const description = found.length > HELD_LIMIT ? `More than ${HELD_LIMIT} messages are held. These are the ${HELD_LIMIT} held longest.` : `Held messages: ${held.length}.`;
      return answer('listed', description, { held });
    },

    async held_release({ caller, input, now }) {
      await settle(store, now);
      // The newest line of its history is read before the message itself, so
      // an outcome or a release that lands between the two reads makes this
      // release clash too.
      const line = await newestLine(store, String(input.message));
      const message = await messageById(store, String(input.message));
      if (message === undefined || message.outcome !== 'held') {
        return answer('not_held', 'No held message has that ID.');
      }
      return {
        on: `message:${message.id}`,
        answer: { result: 'released', description: 'The message waits to be sorted again. Its held outcome stays in its history.', message: message.id },
        writes: [
          ...releasedWrites(message, line, whoOf(caller)!, now),
          // A released call needs a fresh offer because its revision may
          // have changed while it was held. Other offers keep their place.
          // The release changes the open run's counts without using the run.
          {
            sql: `${message.kind === 'call' ? 'DELETE FROM sorting_offers' : 'UPDATE sorting_offers SET outcome = NULL'}
              WHERE message = ? AND outcome = 'held' AND run IN (SELECT id FROM sorting_runs WHERE open = 1)`,
            values: [message.id],
          },
          changed('open', now, [message], { use: false }),
        ],
      };
    },
  };
}
