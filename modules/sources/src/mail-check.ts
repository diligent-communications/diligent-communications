// Noticing new mail: the mail check, for the person's `mail_check` and for
// the schedule. Each account has one row here: its bookmark and the later pass
// under way, the look back under way, its last complete check, its last
// attempt, when it last took a turn, and its claim. Gmail is asked only
// through connections, which holds the sign-in; this file never sees one.
import { SOURCE_LIMITS, isProviderId } from '../../../contracts/source-message.ts';
import { isWho } from '../../../contracts/who.ts';
import type { Who } from '../../../contracts/who.ts';
import type { Write } from '../../../contracts/operation.ts';
import type { Connections, Mailbox } from '../../connections/src/connections.ts';
import { HISTORY_PAGE_SIZE, LIST_PAGE_SIZE } from '../../connections/src/google.ts';
import type { Listed } from '../../connections/src/google.ts';
import { stillTrue } from '../../store/src/store.ts';
import type { Store } from '../../store/src/store.ts';
import { settingsOf } from '../../store/src/settings.ts';
import { newMessageId, noticeWrite } from './sources.ts';

// The most requests to Google one call makes, sign-in renewals included, of
// the 50 outside requests the hosting plan's free plan allows a call, and the
// most database queries the check makes in one call, connections' own
// included. The door and the host make a few more of their own.
export const REQUESTS_AT_MOST = 45;
export const QUERIES_AT_MOST = 40;
// The most database queries one invocation makes on the free plan, from its
// first, the table upgrade's included ("Queries per Worker invocation ... 50
// (Free)", D1's limits page), and what the door may still make after the
// check: its activity line. The check takes no more than is left of them.
export const INVOCATION_QUERIES_AT_MOST = 50;
const AFTER_CHECK = 1;
// What one account needs at the least to be worth a turn: four requests (a
// renewal, the later pass, a listing and a look-up), and eight queries (its
// claim, the renewal's four at most, and the three its landing may take).
export const SHARE_AT_LEAST = { requests: 4, queries: 8 } as const;
// The queries the check makes before any account's turn: the accounts, their
// turns and look backs, and the settings.
const BEFORE_TURNS = 3;
// The queries an account's check keeps back to finish: its landing, letting
// its claim go, and reading the account's state when the landing is refused.
const TO_FINISH = 3;
// How long a claim on an account holds, and after how long a check sends
// nothing more, in milliseconds.
export const CLAIM_MS = 5 * 60_000;
export const SEND_FOR_MS = 4 * 60_000;
// The database's own time, written the one way a time sorts as text. A
// claim's expiry is written and judged by it alone, so a claim never rests on
// a time the Worker read before its statement reached the database, nor on two
// clocks agreeing.
const DATABASE_NOW = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";
const CLAIM_RUNS_OUT = `strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+${CLAIM_MS / 1000} seconds')`;
// A look back reaches `mail_look_back_days` days back from when it starts,
// and this far ahead of it, in milliseconds.
const DAY_MS = 86_400_000;
const AHEAD_MS = 3_600_000;
// The furthest back a full sync's reach starts, in days: the longest look back
// a person can choose. And the margin taken off the time the bookmark was
// known good, for the difference between Google's clock and the Worker's.
export const FULL_SYNC_DAYS_AT_MOST = 90;
const KNOWN_GOOD_MARGIN_MS = 3_600_000;
// The four states of a look back, kept between calls (the contract, step 7):
// walking its listing; waiting for the reach's end before the listing that
// may confirm it; a listing that noticed nothing ended, and it waits for a
// later pass that begins after it; and that pass under way.
export const LOOK_STATES = { walking: 0, awaitingReachEnd: 1, awaitingPass: 2, passUnderWay: 3 } as const;
// The longest a Gmail message ID can be, as connections checks it.
const ID_AT_MOST = 200;
// The most IDs a look back keeps set aside, and the most characters they may
// take as stored, inside the table's own limit.
export const SET_ASIDE_AT_MOST = { ids: 2_000, characters: 100_000 } as const;
// The labels of mail that is not noticed: Spam, Trash, drafts and chats.
export const NOT_NOTICED = ['SPAM', 'TRASH', 'DRAFT', 'CHAT'] as const;

// The results an account's entry can have.
export const ENTRY_RESULTS = [
  'checked',
  'needs_sign_in',
  'setup_refused',
  'unreadable',
  'not_reachable',
  'refused_address',
  'rate_limited',
  'domain_policy',
  'already_checking',
  'later',
  'disconnected',
] as const;
export type EntryResult = (typeof ENTRY_RESULTS)[number];

// What a check found for one account. `noticed` counts the messages it
// noticed. `complete` says the later pass reached its end, which is what moves
// "mail last checked".
export type Entry = { account: string; result: EntryResult; noticed: number; complete: boolean; wait_seconds: number | null };

type CheckRow = {
  account: string;
  bookmark: string | null;
  history_end: string | null;
  page: string | null;
  page_skipped: string;
  history_size: number;
  look_after: string | null;
  look_lower: string | null;
  look_before: string | null;
  look_skipped: string;
  look_page: string | null;
  look_page_skipped: string;
  look_found: number;
  look_size: number;
  bookmark_at: string | null;
  history_end_at: string | null;
  look_watch: string | null;
  look_shifted: number;
  look_settle: number;
  look_begun_at: string | null;
  look_kept: number;
};

const COLUMNS =
  'account, bookmark, history_end, page, page_skipped, history_size, look_after, look_lower, look_before, look_skipped, look_page, look_page_skipped, look_found, look_size, bookmark_at, history_end_at, look_watch, look_shifted, look_settle, look_begun_at, look_kept';

// Each account's last complete check, last attempt and look back under way,
// as sorting shows them. `look_back` says how far back it has got, and to
// where it reaches, while one is under way.
export type MailCheckState = {
  account: string;
  last_mail_check: { at: string; by: Who } | null;
  last_mail_attempt: { at: string; result: EntryResult; complete: boolean; by: Who } | null;
  look_back: { reached: string; reaches: string } | null;
};

// Every account's last complete check, last try and look back. One query.
export async function mailCheckStates(store: Store): Promise<MailCheckState[]> {
  type Row = {
    account: string;
    checked_at: string | null;
    checked_by: string | null;
    tried_at: string | null;
    tried: EntryResult | null;
    tried_complete: number | null;
    tried_by: string | null;
    look_after: string | null;
    look_lower: string | null;
    look_before: string | null;
  };
  const rows = await store.rows<Row>('SELECT account, checked_at, checked_by, tried_at, tried, tried_complete, tried_by, look_after, look_lower, look_before FROM sources_mail_checks ORDER BY account');
  return rows.map((row) => ({
    account: row.account,
    last_mail_check: row.checked_at === null || !isWho(row.checked_by) ? null : { at: row.checked_at, by: row.checked_by },
    last_mail_attempt:
      row.tried_at === null || row.tried === null || !isWho(row.tried_by) ? null : { at: row.tried_at, result: row.tried, complete: row.tried_complete === 1, by: row.tried_by },
    look_back: row.look_after === null || row.look_before === null ? null : { reached: row.look_lower ?? row.look_before, reaches: row.look_after },
  }));
}

// A message the check will notice: its IDs, its labels kept as hints, and when
// it happened, or null to take the time it is noticed.
type Found = { id: string; thread: string; hints: string[]; happened_at: number | null };

// The progress of one account's check in this call, as it will land. The
// later pass: the bookmark, the history ID it will end at, its page token, the
// IDs it set aside on that page, and its page size. The look back: its reach,
// from `look_after` to `look_before`; how far back it has got, `look_lower`;
// the IDs it has set aside, and how many characters they take as stored; its
// listing's page token, the IDs set aside on that page, whether this listing
// has noticed anything, and its page size; the
// bookmark its listing is watched from, whether a shift was seen, and its
// state. `bookmark_at` is when the bookmark was known good, and
// `history_end_at` when the pass under way read its end. `page_skipped` and
// `look_page_skipped` are the IDs each set aside on its page under way.
// `completed_at` is when the end of the later pass that completed in this
// call was read, which is "mail last checked".
type Progress = {
  bookmark: string | null;
  bookmark_at: string | null;
  history_end: string | null;
  history_end_at: string | null;
  page: string | null;
  page_skipped: string[];
  history_size: number;
  look_after: string | null;
  look_lower: string | null;
  look_before: string | null;
  look_skipped: string[];
  skipped_characters: number;
  look_page: string | null;
  look_page_skipped: string[];
  look_found: boolean;
  look_size: number;
  look_watch: string | null;
  look_shifted: boolean;
  look_settle: number;
  look_begun_at: string | null;
  complete: boolean;
  completed_at: number | null;
  noticed: Found[];
};

type Stopped = { result: Exclude<EntryResult, 'checked' | 'already_checking' | 'later' | 'disconnected'>; wait_seconds: number | null };
type Stop = Stopped | null;

// What one account's check may still spend in this call, counted as it goes.
type Budget = {
  // Whether one more step with these requests and queries fits, with the
  // queries to finish kept back, and while the claim's time allows.
  allows(requests: number, queries: number): boolean;
  asked(): void;
};

function entry(account: string, result: EntryResult, noticed = 0, complete = false, wait: number | null = null): Entry {
  return { account, result, noticed, complete, wait_seconds: wait };
}

// The write that lets a claim go, only while it is still this one.
function letGo(account: string, claim: string): Write {
  return { sql: 'UPDATE sources_mail_checks SET claim = NULL, claim_until = NULL WHERE account = ? AND claim = ?', values: [account, claim] };
}

// A store that counts every query sent through it.
function counting(store: Store): { store: Store; queries(): number; add(more: number): void } {
  let queries = 0;
  return {
    store: {
      rows: (sql, ...values) => ((queries += 1), store.rows(sql, ...values)),
      land: (writes) => ((queries += 1), store.land(writes)),
      landOne: (write) => ((queries += 1), store.landOne(write)),
    },
    queries: () => queries,
    add: (more) => void (queries += more),
  };
}

// Checks one account with at most these requests and queries, as `by`. With
// `lookingBack`, it is checked only while its look back is still under way
// when its claim is taken, and null says it was not: it had no turn.
async function checkOne(plain: Store, connections: Connections, account: string, share: { requests: number; queries: number }, by: Who, lookBackDays: number, lookingBack = false): Promise<Entry | null> {
  const counter = counting(plain);
  const store = counter.store;
  // The claim: one statement, before any request. It takes the account only
  // when it has no claim, or its claim has run out, records when the account
  // took its turn, and returns the row as it was claimed, which is the read
  // this check rests on. The turn's time orders turns and is no result, so it
  // stands whatever the check then records, nothing included.
  const claim = newMessageId();
  const claimedAt = Date.now();
  // Off the interval, the look back being under way is part of the claim's
  // own statement, so a look back that ended after the mailbox was chosen,
  // as when the person's check finished it, takes no claim and sends nothing.
  const [row] = await store.landOne<CheckRow>(
    lookingBack
      ? {
          sql: `UPDATE sources_mail_checks SET claim = ?, claim_until = ${CLAIM_RUNS_OUT}, turn_at = ?
            WHERE account = ? AND look_after IS NOT NULL AND (claim IS NULL OR claim_until <= ${DATABASE_NOW})
            RETURNING ${COLUMNS}`,
          values: [claim, new Date(claimedAt).toISOString(), account],
        }
      : {
          sql: `INSERT INTO sources_mail_checks (account, claim, claim_until, turn_at) VALUES (?, ?, ${CLAIM_RUNS_OUT}, ?)
            ON CONFLICT (account) DO UPDATE SET claim = excluded.claim, claim_until = excluded.claim_until, turn_at = excluded.turn_at
            WHERE sources_mail_checks.claim IS NULL OR sources_mail_checks.claim_until <= ${DATABASE_NOW}
            RETURNING ${COLUMNS}`,
          values: [account, claim, new Date(claimedAt).toISOString()],
        },
  );
  if (row === undefined) {
    if (lookingBack) {
      // Not taken: another check holds it, or the look back has ended.
      const [now] = await store.rows<{ looking: number }>('SELECT look_after IS NOT NULL AS looking FROM sources_mail_checks WHERE account = ?', account);
      return now?.looking === 1 ? entry(account, 'already_checking') : null;
    }
    return entry(account, 'already_checking');
  }
  const progress: Progress = {
    bookmark: row.bookmark,
    bookmark_at: row.bookmark_at,
    history_end: row.history_end,
    history_end_at: row.history_end_at,
    page: row.page,
    page_skipped: JSON.parse(row.page_skipped) as string[],
    history_size: row.history_size,
    look_after: row.look_after,
    look_lower: row.look_lower,
    look_before: row.look_before,
    look_skipped: JSON.parse(row.look_skipped) as string[],
    skipped_characters: row.look_skipped.length,
    look_page: row.look_page,
    look_page_skipped: JSON.parse(row.look_page_skipped) as string[],
    look_found: row.look_found === 1,
    look_size: row.look_size,
    look_watch: row.look_watch,
    look_shifted: row.look_shifted === 1,
    look_settle: row.look_settle,
    look_begun_at: row.look_begun_at,
    complete: false,
    completed_at: null,
    noticed: [],
  };
  // What a row saved by the code before this one is not trusted for. A pass
  // under way then was asked for with fewer types of history, and nothing
  // promises its page token works for another request, nor did it keep when
  // its end was read: it starts again from its bookmark. A look back under way
  // then never had what it set aside watched for mail coming back from Spam or
  // Trash: its set-aside list starts empty.
  if (progress.history_end !== null && progress.history_end_at === null) {
    Object.assign(progress, { history_end: null, page: null, page_skipped: [] });
  }
  if (progress.look_after !== null && row.look_kept === 0) {
    Object.assign(progress, { look_skipped: [], skipped_characters: 2, look_page_skipped: [] });
  }
  let requests = 1;
  const budget: Budget = {
    allows: (more, queries) => requests + more <= share.requests && counter.queries() + queries + TO_FINISH <= share.queries && Date.now() - claimedAt < SEND_FOR_MS,
    asked: () => void (requests += 1),
  };
  let stop: Stop = null;
  // The guard what this check records rests on: the mailbox as the renewal
  // read it, or as the renewal's own write left it.
  let guard: Write | null = null;
  let gone = false;
  try {
    const opened = await connections.openMailbox(account);
    counter.add(opened.queries);
    if (opened.kind === 'unknown_account' || opened.kind === 'disconnected') {
      gone = true;
    } else if (opened.kind !== 'ready') {
      guard = opened.stillAsRead;
      stop = { result: opened.kind, wait_seconds: null };
    } else {
      guard = opened.mailbox.stillConnected;
      stop = await walk(store, opened.mailbox, account, progress, budget, lookBackDays);
    }
  } catch {
    // A failure inside the program, or a request that threw. What was found
    // so far still lands, and the account counts as not reachable this time.
    stop = { result: 'not_reachable', wait_seconds: null };
  }
  if (guard === null) {
    // No version to stand on, as when opening the mailbox threw, or the
    // mailbox is gone: nothing is recorded for this try, and the claim is let
    // go. A mailbox still connected was not checked this time.
    await store.landOne(letGo(account, claim));
    return entry(account, gone ? 'disconnected' : 'later');
  }
  return land(store, connections, account, claim, by, progress, stop, guard);
}

// The IDs of these that this install has not noticed for the account, in one
// query however many there are.
async function notNoticed(store: Store, account: string, ids: readonly string[]): Promise<Set<string>> {
  if (ids.length === 0) {
    return new Set();
  }
  const rows = await store.rows<{ id: string }>(
    "SELECT value AS id FROM json_each(?) WHERE value NOT IN (SELECT provider_id FROM sources_messages WHERE kind = 'mail' AND account = ?)",
    JSON.stringify([...new Set(ids)]),
    account,
  );
  return new Set(rows.map((row) => row.id));
}

// The look back's state when none is under way, with lists of its own.
const noLookBack = () => ({
  look_after: null,
  look_lower: null,
  look_before: null,
  look_skipped: [],
  skipped_characters: 2,
  look_page: null,
  look_page_skipped: [],
  look_found: false,
  look_size: LIST_PAGE_SIZE,
  look_watch: null,
  look_shifted: false,
  look_settle: LOOK_STATES.walking,
  look_begun_at: null,
});

// Starts a look back walking, over a reach from `from` to an hour after now.
// Both edges are fixed here, so a setting changed meanwhile does not move
// them. How far back it has got starts at its end. What is already noticed is
// skipped as it goes.
function startLookBack(progress: Progress, from: number): void {
  const before = new Date(Date.now() + AHEAD_MS).toISOString();
  Object.assign(progress, { ...noLookBack(), look_after: new Date(from).toISOString(), look_before: before, look_lower: before });
}

// Where a full sync's reach starts, so it drops no mail of the gap no history
// names any more: the earliest of the usual start, the start of a look back
// under way, and the time the old bookmark was known good less the margin;
// never earlier than FULL_SYNC_DAYS_AT_MOST days back. A row with no time for
// its bookmark, as one from before that was kept, reaches back that whole
// limit: when the bookmark was fixed is not known.
function fullSyncFrom(progress: Progress, lookBackDays: number): number {
  const now = Date.now();
  const limit = now - FULL_SYNC_DAYS_AT_MOST * DAY_MS;
  const good = progress.bookmark_at === null ? Number.NaN : Date.parse(progress.bookmark_at);
  if (!Number.isFinite(good)) {
    return limit;
  }
  const starts = [now - lookBackDays * DAY_MS, good - KNOWN_GOOD_MARGIN_MS];
  if (progress.look_after !== null) {
    starts.push(Date.parse(progress.look_after));
  }
  return Math.max(limit, Math.min(...starts));
}

// A new listing of the whole reach, from its first page, walking. Its watch is
// taken when its first page is asked for.
function newListing(progress: Progress): void {
  Object.assign(progress, { look_page: null, look_page_skipped: [], look_found: false, look_watch: null, look_shifted: false, look_settle: LOOK_STATES.walking, look_begun_at: null });
}

// Takes the messages that came back from Spam or Trash off the set-aside list,
// so that the next listing asks for them again.
function bringBack(progress: Progress, ids: readonly string[]): void {
  if (ids.length === 0) {
    return;
  }
  // Forgotten everywhere the look back set it aside: its list, and its
  // listing's page under way, so that no listing passes over it again. The
  // later pass's own page list keeps it: that list is what moves a history
  // page read again on, and the same removal is read again with it each time.
  if (progress.look_skipped.some((id) => ids.includes(id))) {
    progress.look_skipped = progress.look_skipped.filter((id) => !ids.includes(id));
    progress.skipped_characters = JSON.stringify(progress.look_skipped).length;
  }
  progress.look_page_skipped = progress.look_page_skipped.filter((id) => !ids.includes(id));
}

// What a page under way set aside, kept to what its latest answer still
// lists: an ID the page no longer names is forgotten, so the list is never
// more than a part of one answer.
function stillListed(skipped: readonly string[], entries: readonly { id: string }[]): string[] {
  const listed = new Set(entries.map((one) => one.id));
  return skipped.filter((id) => listed.has(id));
}

// Asks Gmail for what is new while the budget allows: first the later pass,
// what arrived since the bookmark; then, with what is left, the look back.
// Returns why it stopped early, or null.
async function walk(store: Store, mailbox: Mailbox, account: string, progress: Progress, budget: Budget, lookBackDays: number): Promise<Stop> {
  if (progress.bookmark === null) {
    // A first check: the mailbox's history ID is the bookmark from now on,
    // and the look back starts.
    if (!budget.allows(1, 0)) {
      return null;
    }
    const askedAt = new Date().toISOString();
    budget.asked();
    const profile = await mailbox.ask({ call: 'profile' });
    if (profile.kind !== 'profile') {
      return stopOf(profile);
    }
    Object.assign(progress, { bookmark: profile.history_id, bookmark_at: askedAt });
    startLookBack(progress, Date.now() - lookBackDays * DAY_MS);
  }
  for (;;) {
    for (;;) {
      const step = await historyStep(store, mailbox, account, progress, budget);
      if (step === 'tooOld') {
        // Gmail keeps no history from the bookmark, or one record of it is
        // too large to read: a new bookmark from the profile, and a look back
        // starts walking as a full sync, whose reach covers the gap. That is
        // the full sync Gmail's page says to do on its 404.
        if (!budget.allows(1, 0)) {
          return null;
        }
        const from = fullSyncFrom(progress, lookBackDays);
        const askedAt = new Date().toISOString();
        budget.asked();
        const profile = await mailbox.ask({ call: 'profile' });
        if (profile.kind !== 'profile') {
          return stopOf(profile);
        }
        Object.assign(progress, { bookmark: profile.history_id, bookmark_at: askedAt, history_end: null, history_end_at: null, page: null, page_skipped: [], history_size: HISTORY_PAGE_SIZE });
        startLookBack(progress, from);
        continue;
      }
      if (step === 'again') {
        continue;
      }
      if (step !== 'done') {
        return step === 'limit' ? null : step;
      }
      break;
    }
    // A later pass has just completed.
    if (progress.look_before !== null && progress.look_settle === LOOK_STATES.passUnderWay) {
      // The pass that began after a listing that noticed nothing: with no
      // shift seen since the listing's watch, the look back ends. After a
      // shift, a new listing starts.
      if (!progress.look_shifted) {
        Object.assign(progress, noLookBack());
        return null;
      }
      newListing(progress);
    } else if (progress.look_before !== null && progress.look_settle === LOOK_STATES.awaitingPass) {
      // This pass was already under way when the listing ended, so it does
      // not count: a new one begins now, if the budget allows.
      continue;
    }
    // What is left goes to the look back.
    let confirming = false;
    while (progress.look_before !== null && !confirming) {
      const step = await lookStep(store, mailbox, account, progress, budget);
      if (step === 'confirm') {
        confirming = true;
      } else if (step !== 'again') {
        return step === 'limit' ? null : step;
      }
    }
    if (!confirming) {
      return null;
    }
    // A listing that noticed nothing has ended: a later pass begins after it,
    // in this call if the budget allows.
  }
}

// Whether one history ID is later than another. Gmail's IDs grow but have
// gaps, so they are compared by size only, as numbers: the longer is the
// larger, and of two as long, the one that sorts later.
function laterThan(id: string, than: string): boolean {
  return id.length !== than.length ? id.length > than.length : id > than;
}

// One page of the later pass: the history of added messages since the
// bookmark. The pass fixes the history ID it will end at when its first page
// is read, and keeps its page token and the IDs it set aside on that page
// between calls. A page read again is walked whole: Gmail promises no order
// inside a record, so what is done is known by each message's ID, never by
// its place. Gmail gives the records in order, so the first one past the end
// ends the pass, and the rest is the next pass's. A record with no ID of
// digits counts as inside the end. 'done' when the pass has reached its end.
// While a look back is under way, every page is also read for a shift (the
// contract, step 7), with the same one query.
async function historyStep(store: Store, mailbox: Mailbox, account: string, progress: Progress, budget: Budget): Promise<'again' | 'done' | 'limit' | 'tooOld' | Stop> {
  if (!budget.allows(1, 1)) {
    return 'limit';
  }
  const askedAt = new Date().toISOString();
  budget.asked();
  const answer = await mailbox.ask({ call: 'history', start: progress.bookmark!, page: progress.page, size: progress.history_size });
  if (answer.kind === 'too_old') {
    return 'tooOld';
  }
  if (answer.kind === 'too_large_page') {
    // A page too large to read: from the first page again, with the same end,
    // at half the size. Even one record can name more messages than can be
    // read, and then only a full sync gets past it.
    if (progress.history_size <= 1) {
      return 'tooOld';
    }
    Object.assign(progress, { page: null, page_skipped: [], history_size: Math.floor(progress.history_size / 2) });
    return 'again';
  }
  if (answer.kind === 'page_refused') {
    // The pass starts again from its first page, with the same end.
    Object.assign(progress, { page: null, page_skipped: [] });
    return 'again';
  }
  if (answer.kind !== 'history') {
    return stopOf(answer);
  }
  if (progress.history_end === null) {
    // A new pass: its end, and when that was read. One that begins while the
    // look back waits for a new pass is that pass.
    Object.assign(progress, { history_end: answer.history_id, history_end_at: askedAt });
    if (progress.look_before !== null && progress.look_settle === LOOK_STATES.awaitingPass) {
      progress.look_settle = LOOK_STATES.passUnderWay;
    }
  }
  const entries = answer.messages;
  const end = progress.history_end!;
  // The fixed end is judged on every record's ID, whether or not the record
  // names anything this pass uses: the first above it ends the pass.
  const pastEnd = answer.records.some((record) => record !== null && laterThan(record, end));
  const inside = (record: string | null) => record === null || !laterThan(record, end);
  // A message that came back from Spam or Trash leaves the set-aside list,
  // whether or not a listing is being walked.
  if (progress.look_before !== null) {
    bringBack(
      progress,
      answer.changes.filter((change) => change.change === 'returned' && inside(change.record)).map((change) => change.id),
    );
  }
  // The changes that count while the look back's listing is watched: those
  // inside this pass's end in records above its watch, or in records with no
  // ID of digits.
  const watch = progress.look_before !== null ? progress.look_watch : null;
  const changes = watch === null ? [] : answer.changes.filter((change) => inside(change.record) && (change.record === null || laterThan(change.record, watch)));
  const unseen = await notNoticed(store, account, [...entries.map((one) => one.id), ...changes.map((change) => change.id)]);
  const met = new Set(progress.noticed.map((message) => message.id));
  if (changes.some((change) => change.change === 'returned' || setAsideFull(progress) || !unseen.has(change.id) || met.has(change.id) || progress.look_skipped.includes(change.id))) {
    progress.look_shifted = true;
  }
  // Every entry inside the end is dealt with once: noticed, met in this call,
  // or set aside on this page. A page read again is walked whole, so what was
  // dealt with is known by its ID, whatever order the page comes in.
  progress.page_skipped = stillListed(progress.page_skipped, entries);
  const asideHere = new Set(progress.page_skipped);
  let past = false;
  for (const listed of entries) {
    if (!inside(listed.record)) {
      past = true;
      continue;
    }
    if (unseen.has(listed.id) && !met.has(listed.id) && !asideHere.has(listed.id)) {
      if (!budget.allows(1, 0)) {
        return 'limit';
      }
      const got = await fetchOne(mailbox, listed, progress, budget);
      if ('stop' in got) {
        return got.stop;
      }
      if (!got.noticed) {
        asideHere.add(listed.id);
        progress.page_skipped.push(listed.id);
      }
      met.add(listed.id);
    }
  }
  if (!past && !pastEnd && answer.next !== null) {
    Object.assign(progress, { page: answer.next, page_skipped: [] });
    return 'again';
  }
  // The pass reached its end, or a record past it: the bookmark is the ID it
  // ends at, known good from when that end was read, and so is "mail last
  // checked": no later time is claimed.
  const knownAt = progress.history_end_at!;
  Object.assign(progress, {
    bookmark: progress.history_end,
    bookmark_at: knownAt,
    history_end: null,
    history_end_at: null,
    page: null,
    page_skipped: [],
    history_size: HISTORY_PAGE_SIZE,
    complete: true,
    completed_at: Date.parse(knownAt),
  });
  return 'done';
}

// Whether the set-aside list may have refused an ID: then a walked entry may
// be one this install does not know.
function setAsideFull(progress: Progress): boolean {
  return progress.look_skipped.length >= SET_ASIDE_AT_MOST.ids || progress.skipped_characters + ID_AT_MOST + 3 > SET_ASIDE_AT_MOST.characters;
}

// Keeps one ID the look back set aside, while they fit: as many as fit in
// SET_ASIDE_AT_MOST. One beyond is asked for again in a later listing.
function setAside(progress: Progress, id: string): void {
  const more = id.length + 2 + (progress.look_skipped.length > 0 ? 1 : 0);
  if (progress.look_skipped.length < SET_ASIDE_AT_MOST.ids && progress.skipped_characters + more <= SET_ASIDE_AT_MOST.characters) {
    progress.look_skipped.push(id);
    progress.skipped_characters += more;
  }
}

// Moves how far back the look back has got to a message's time, when that
// is earlier, inside the reach.
function reached(progress: Progress, at: number): void {
  const after = Date.parse(progress.look_after!);
  const lower = Date.parse(progress.look_lower ?? progress.look_before!);
  const time = Math.max(after, Math.min(at, Date.parse(progress.look_before!)));
  if (time < lower) {
    progress.look_lower = new Date(time).toISOString();
  }
}

// One step of the look back: one page of the one listing of its whole reach,
// walked whole. Each entry not yet noticed, not set aside and not met in this
// call is asked for: noticed, or set aside. A first page read again, as after
// a call ended part way through it, begins the listing again. With no next
// page, one whole listing has ended. If it noticed something, a shift was
// seen, or it had no watch, another listing starts from the first page, in
// this call if the budget allows. If it noticed nothing before the reach's
// end, the look back waits for that end. Otherwise it is 'confirm': the look
// back waits for a later pass begun after this listing.
async function lookStep(store: Store, mailbox: Mailbox, account: string, progress: Progress, budget: Budget): Promise<'again' | 'limit' | 'confirm' | Stop> {
  if (progress.look_settle === LOOK_STATES.awaitingPass || progress.look_settle === LOOK_STATES.passUnderWay) {
    return 'limit';
  }
  if (progress.look_settle === LOOK_STATES.awaitingReachEnd) {
    // No listing is asked for until the reach's end has passed.
    if (Date.now() < Date.parse(progress.look_before!)) {
      return 'limit';
    }
    newListing(progress);
  }
  if (!budget.allows(1, 1)) {
    return 'limit';
  }
  if (progress.look_page === null) {
    // A listing's first page, asked for afresh or read again: the listing is
    // walked from here, whole, so it is watched from the bookmark now, and it
    // began now.
    Object.assign(progress, { look_watch: progress.bookmark, look_shifted: false, look_begun_at: new Date().toISOString() });
  }
  budget.asked();
  // The query is written from the stored edges the same way on every call,
  // rounded outwards to whole seconds, so a page token is always sent with
  // the query it came from.
  const answer = await mailbox.ask({
    call: 'list',
    after: Math.floor(Date.parse(progress.look_after!) / 1000),
    before: Math.ceil(Date.parse(progress.look_before!) / 1000),
    page: progress.look_page,
    size: progress.look_size,
  });
  if (answer.kind === 'page_refused' || answer.kind === 'too_large_page') {
    // The listing starts again from its first page, at half the size when the
    // page was too large to read, and counts as one that noticed something,
    // so another whole listing follows it.
    if (answer.kind === 'too_large_page') {
      if (progress.look_size <= 1) {
        return stopOf({ kind: 'not_reachable' });
      }
      progress.look_size = Math.floor(progress.look_size / 2);
    }
    Object.assign(progress, { look_page: null, look_page_skipped: [], look_found: true });
    return 'again';
  }
  if (answer.kind !== 'list') {
    return stopOf(answer);
  }
  // Every entry of the page is dealt with once, known by its ID: noticed, set
  // aside by the look back or on this page, or met in this call. A page read
  // again is walked whole, whatever order it comes in.
  const entries = answer.messages;
  progress.look_page_skipped = stillListed(progress.look_page_skipped, entries);
  const unseen = await notNoticed(store, account, entries.map((one) => one.id));
  const known = new Set([...progress.look_skipped, ...progress.look_page_skipped, ...progress.noticed.map((message) => message.id)]);
  for (const listed of entries) {
    if (unseen.has(listed.id) && !known.has(listed.id)) {
      if (!budget.allows(1, 0)) {
        return 'limit';
      }
      const got = await fetchOne(mailbox, listed, progress, budget);
      if ('stop' in got) {
        return got.stop;
      }
      if (got.noticed) {
        progress.look_found = true;
      } else {
        setAside(progress, listed.id);
        progress.look_page_skipped.push(listed.id);
      }
      if (got.at !== null) {
        reached(progress, got.at);
      }
      known.add(listed.id);
    }
  }
  if (answer.next !== null) {
    Object.assign(progress, { look_page: answer.next, look_page_skipped: [] });
    return 'again';
  }
  // One whole listing has ended.
  if (progress.look_found || progress.look_shifted || progress.look_watch === null) {
    newListing(progress);
    return 'again';
  }
  // Only a listing that began after the reach's end can confirm the look
  // back. One begun before it waits for that end, or, when the end has passed
  // since, is followed by a fresh one now.
  const begun = progress.look_begun_at === null ? Number.NaN : Date.parse(progress.look_begun_at);
  if (!(begun >= Date.parse(progress.look_before!))) {
    newListing(progress);
    if (Date.now() < Date.parse(progress.look_before!)) {
      progress.look_settle = LOOK_STATES.awaitingReachEnd;
      return 'limit';
    }
    return 'again';
  }
  Object.assign(progress, { look_page: null, look_page_skipped: [], look_settle: LOOK_STATES.awaitingPass });
  return 'confirm';
}

// Asks for one message, in the `metadata` format with its Date header. It is
// noticed, or not: left out by a label, or gone. `at` is when it happened, when
// Gmail's answer said. Or why it stopped.
async function fetchOne(mailbox: Mailbox, listed: Listed, progress: Progress, budget: Budget): Promise<{ stop: Stopped } | { noticed: boolean; at: number | null }> {
  budget.asked();
  const got = await mailbox.ask({ call: 'notice', id: listed.id });
  if (got.kind === 'gone') {
    // Gone before it was fetched: not noticed, and it does not hold the pass back.
    return { noticed: false, at: null };
  }
  if (got.kind !== 'message') {
    return { stop: stopOf(got) };
  }
  // Whether it is left out is read from every label Gmail returned; only
  // then is the list cut down to what is kept as hints.
  if (got.labels.some((label) => (NOT_NOTICED as readonly string[]).includes(label))) {
    return { noticed: false, at: got.happened_at };
  }
  progress.noticed.push({
    id: got.id,
    // The thread from the answer, or from the list or history entry that
    // named the message, or the message's own ID.
    thread: got.thread ?? listed.thread ?? got.id,
    hints: got.labels.filter((label) => isProviderId(label, SOURCE_LIMITS.hint)).slice(0, SOURCE_LIMITS.hints),
    happened_at: got.happened_at,
  });
  return { noticed: true, at: got.happened_at };
}

function stopOf(answer: { kind: string; wait_seconds?: number | null }): Stopped {
  if (answer.kind === 'rate_limited') {
    return { result: 'rate_limited', wait_seconds: answer.wait_seconds ?? null };
  }
  if (answer.kind === 'domain_policy' || answer.kind === 'refused_address') {
    return { result: answer.kind, wait_seconds: null };
  }
  return { result: 'not_reachable', wait_seconds: null };
}

// One landing for one account's check in this call: the messages it noticed,
// its progress, its try, and the claim let go. It lands only while this check
// still holds its claim, and that claim has not run out by the database's own
// time when the landing's first statement runs there, which D1 runs as one
// transaction, statement after statement, so nothing else can change the row
// between that guard and the landing's last statement; and the mailbox is
// still at the version the renewal read, or that the renewal's own write left.
// So a result from before a sign-in again or a disconnect is never kept, nor
// one from a check that outlived its claim, however late its landing arrives.
// What completed before a failure stands: "mail last checked" is the time
// the later pass reached its end, and the try is recorded at least a
// millisecond after it, so a try that failed afterwards is the newer of the
// two. Every other time in it is read here.
async function land(store: Store, connections: Connections, account: string, claim: string, by: Who, progress: Progress, stop: Stop, guard: Write): Promise<Entry> {
  const completed = progress.completed_at;
  const at = new Date(completed === null ? Date.now() : Math.max(Date.now(), completed + 1));
  const result: EntryResult = stop === null ? 'checked' : stop.result;
  const complete = progress.complete && completed !== null;
  const writes: Write[] = [stillTrue(`SELECT 1 FROM sources_mail_checks WHERE account = ? AND claim = ? AND claim_until > ${DATABASE_NOW}`, [account, claim]), guard];
  for (const message of progress.noticed) {
    writes.push(
      noticeWrite({
        id: newMessageId(),
        kind: 'mail',
        account,
        provider_id: message.id,
        thread: message.thread,
        // When Gmail did not say when it happened, the time it was noticed.
        happened_at: new Date(message.happened_at ?? at.getTime()).toISOString(),
        noticed_at: at.toISOString(),
        hints: message.hints,
        reachable: 'yes',
        outcome: null,
        reason: null,
        outcome_by: null,
        outcome_at: null,
        run: null,
      }),
    );
  }
  writes.push({
    sql: `UPDATE sources_mail_checks SET bookmark = ?, bookmark_at = ?, history_end = ?, history_end_at = ?, page = ?, page_done = 0, page_skipped = ?, history_size = ?,
      look_after = ?, look_lower = ?, look_before = ?, look_skipped = ?, look_page = ?, look_page_skipped = ?, look_found = ?, look_size = ?,
      look_watch = ?, look_shifted = ?, look_settle = ?, look_begun_at = ?, look_kept = 1,
      checked_at = CASE WHEN ? = 1 THEN MAX(COALESCE(checked_at, ''), ?) ELSE checked_at END,
      checked_by = CASE WHEN ? = 1 THEN ? ELSE checked_by END,
      tried_at = MAX(COALESCE(tried_at, ''), ?), tried = ?, tried_complete = ?, tried_by = ?,
      claim = NULL, claim_until = NULL
      WHERE account = ? AND claim = ?`,
    values: [
      progress.bookmark,
      progress.bookmark_at,
      progress.history_end,
      progress.history_end_at,
      progress.page,
      JSON.stringify(progress.page_skipped),
      progress.history_size,
      progress.look_after,
      progress.look_lower,
      progress.look_before,
      JSON.stringify(progress.look_skipped),
      progress.look_page,
      JSON.stringify(progress.look_page_skipped),
      progress.look_found ? 1 : 0,
      progress.look_size,
      progress.look_watch,
      progress.look_shifted ? 1 : 0,
      progress.look_settle,
      progress.look_begun_at,
      complete ? 1 : 0,
      new Date(completed ?? at.getTime()).toISOString(),
      complete ? 1 : 0,
      by,
      at.toISOString(),
      result,
      complete ? 1 : 0,
      by,
      account,
      claim,
    ],
  });
  if ((await store.land(writes)) === 'landed') {
    return entry(account, result, progress.noticed.length, complete, stop?.wait_seconds ?? null);
  }
  // It did not land: the claim ran out, whether or not another check took
  // it, or the mailbox was disconnected or signed in again meanwhile. Nothing
  // it found is kept, its try included. Its claim is let go, if it still holds
  // it. The entry says the account's state as it then is, and `later` when it
  // is still connected: it was not checked this time.
  await store.landOne(letGo(account, claim));
  const state = (await connections.accountStates()).find((one) => one.id === account)?.state;
  if (state === 'disconnected' || state === undefined) {
    return entry(account, 'disconnected');
  }
  return entry(account, state === 'needs-sign-in' ? 'needs_sign_in' : 'later');
}

// Checks mail for one account or for every account that is not disconnected,
// as `by`. A mailbox that needs sign-in, or is disconnected, is answered from
// what is known and takes no turn. With `lookingBack`, only the connected
// mailboxes whose look back is under way are checked, and only they are
// answered. The mailboxes that will be asked of Gmail share the requests and
// the queries evenly, the one that least recently took a turn first, then by
// account ID, as many as each gets at least its least share. The others
// answer `later`. A failure for one account, a thrown one included, does not
// stop the others.
export async function checkMail(plain: Store, connections: Connections, options: { account?: string; by: Who; lookingBack?: boolean }): Promise<Entry[] | 'unknown_account'> {
  // What this invocation has already sent the database, its table upgrade
  // included, comes out of what the check may take.
  const room = Math.min(QUERIES_AT_MOST, INVOCATION_QUERIES_AT_MOST - AFTER_CHECK - (plain.queries?.() ?? 0));
  const counter = counting(plain);
  const store = counter.store;
  const states = await connections.accountStates();
  counter.add(1);
  let accounts: { id: string; state: string }[];
  if (options.account !== undefined) {
    const named = states.find((state) => state.id === options.account);
    if (named === undefined) {
      return 'unknown_account';
    }
    accounts = [named];
  } else {
    accounts = states.filter((state) => state.state !== 'disconnected');
  }
  if (options.lookingBack === true) {
    accounts = accounts.filter((account) => account.state === 'connected');
  }
  const entries = new Map<string, Entry>();
  for (const account of accounts) {
    if (account.state === 'needs-sign-in') {
      entries.set(account.id, entry(account.id, 'needs_sign_in'));
    } else if (account.state === 'disconnected') {
      entries.set(account.id, entry(account.id, 'disconnected'));
    }
  }
  let asked = accounts.filter((account) => account.state === 'connected');
  if (asked.length > 0) {
    // When each took its last turn, as its claim recorded it: one that never
    // has goes first. And which have a look back under way.
    const rows = await store.rows<{ account: string; turn_at: string | null; looking: number }>('SELECT account, turn_at, look_after IS NOT NULL AS looking FROM sources_mail_checks');
    const turned = new Map(rows.map((row) => [row.account, row.turn_at]));
    if (options.lookingBack === true) {
      const looking = new Set(rows.filter((row) => row.looking === 1).map((row) => row.account));
      accounts = accounts.filter((account) => looking.has(account.id));
      asked = asked.filter((account) => looking.has(account.id));
    }
    if (asked.length > 0) {
      const { mail_look_back_days: lookBackDays } = await settingsOf(store);
      const queries = room - BEFORE_TURNS;
      const most = Math.max(0, Math.min(Math.floor(REQUESTS_AT_MOST / SHARE_AT_LEAST.requests), Math.floor(queries / SHARE_AT_LEAST.queries)));
      const turns = [...asked].sort((a, b) => (turned.get(a.id) ?? '').localeCompare(turned.get(b.id) ?? '') || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).slice(0, most);
      const share = { requests: Math.floor(REQUESTS_AT_MOST / turns.length), queries: Math.floor(queries / turns.length) };
      for (const account of turns) {
        try {
          const checked = await checkOne(plain, connections, account.id, share, options.by, lookBackDays, options.lookingBack === true);
          if (checked === null) {
            accounts = accounts.filter((one) => one.id !== account.id);
          } else {
            entries.set(account.id, checked);
          }
        } catch {
          // A failure before anything could be recorded: not checked this time.
          entries.set(account.id, entry(account.id, 'later'));
        }
      }
    }
  }
  return accounts.map((account) => entries.get(account.id) ?? entry(account.id, 'later'));
}

// The schedule's mail check: Diligent's own work, recorded as `diligent` on
// its own rows, with no activity line and no kept answer, because no caller
// asked. When the time the run was scheduled for falls on the interval the
// setting gives, it checks every account. On every other wake it checks only
// the mailboxes whose look back is under way, so a look back moves on every
// time the schedule wakes, and answers null when there are none. Only the
// host's scheduled handler calls it.
export async function scheduledMailCheck(store: Store, connections: Connections, scheduledFor: Date): Promise<Entry[] | null> {
  const { mail_check_minutes: minutes } = await settingsOf(store);
  const minute = Math.floor(scheduledFor.getTime() / 60_000);
  const onInterval = minute % minutes === 0;
  const checked = await checkMail(store, connections, onInterval ? { by: 'diligent' } : { by: 'diligent', lookingBack: true });
  if (checked === 'unknown_account') {
    return [];
  }
  return !onInterval && checked.length === 0 ? null : checked;
}
