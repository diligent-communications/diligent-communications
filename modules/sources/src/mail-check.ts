// Noticing new mail: the mail check, for the person's `mail_check` and for
// the schedule. Each account has one row here: its bookmark, the pass under
// way, its last complete check, its last attempt and its claim. Gmail is asked
// only through connections, which holds the sign-in; this file never sees one.
import { SOURCE_LIMITS, isProviderId } from '../../../contracts/source-message.ts';
import { isWho } from '../../../contracts/who.ts';
import type { Who } from '../../../contracts/who.ts';
import type { Write } from '../../../contracts/operation.ts';
import type { Connections, Mailbox } from '../../connections/src/connections.ts';
import type { Listed, MailAnswer } from '../../connections/src/google.ts';
import { stillTrue } from '../../store/src/store.ts';
import type { Store } from '../../store/src/store.ts';
import { settingsOf } from '../../store/src/settings.ts';
import { newMessageId, noticeWrite } from './sources.ts';

// The most requests to Google one call makes, sign-in renewals included, and
// the most database queries the check makes in one call, connections' own
// included. The door and the host make a few more of their own.
export const REQUESTS_AT_MOST = 20;
export const QUERIES_AT_MOST = 40;
// What one account needs at the least to be worth a turn: four requests (a
// renewal, a listing, a look-up and one more), and eight queries (its claim,
// the renewal's four at most, and the three its landing may take).
export const SHARE_AT_LEAST = { requests: 4, queries: 8 } as const;
// The queries the check makes before any account's turn: the accounts, their
// last tries, and the settings.
const BEFORE_TURNS = 3;
// The queries an account's check keeps back to finish: its landing, letting
// its claim go, and reading the account's state when the landing is refused.
const TO_FINISH = 3;
// How long a claim on an account holds, and after how long a check sends
// nothing more, in milliseconds.
export const CLAIM_MS = 5 * 60_000;
export const SEND_FOR_MS = 4 * 60_000;
// A look back walks its reach in slices of one day, newest first, each one
// reaching an hour into the next older one.
export const SLICE_MS = 86_400_000;
export const OVERLAP_MS = 3_600_000;
// The labels of mail that is not noticed: Spam, Trash, drafts and chats.
export const NOT_NOTICED = ['SPAM', 'TRASH', 'DRAFT', 'CHAT'] as const;
// The most message IDs of a slice or a history page kept as looked at and
// not noticed.
const SKIPPED_AT_MOST = 500;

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
// noticed. `complete` says the check reached the end of the pass under way,
// which is what moves "mail last checked".
export type Entry = { account: string; result: EntryResult; noticed: number; complete: boolean; wait_seconds: number | null };

type CheckRow = {
  account: string;
  bookmark: string | null;
  pass: 'look_back' | 'history' | null;
  look_after: string | null;
  look_before: string | null;
  pass_end: string | null;
  page: string | null;
  skipped: string;
};

const COLUMNS = 'account, bookmark, pass, look_after, look_before, pass_end, page, skipped';

// Each account's last complete check and last attempt, as sorting shows them.
export type MailCheckState = {
  account: string;
  last_mail_check: { at: string; by: Who } | null;
  last_mail_attempt: { at: string; result: EntryResult; complete: boolean; by: Who } | null;
};

// Every account's last complete check and last try. One query.
export async function mailCheckStates(store: Store): Promise<MailCheckState[]> {
  type Row = { account: string; checked_at: string | null; checked_by: string | null; tried_at: string | null; tried: EntryResult | null; tried_complete: number | null; tried_by: string | null };
  const rows = await store.rows<Row>('SELECT account, checked_at, checked_by, tried_at, tried, tried_complete, tried_by FROM sources_mail_checks ORDER BY account');
  return rows.map((row) => ({
    account: row.account,
    last_mail_check: row.checked_at === null || !isWho(row.checked_by) ? null : { at: row.checked_at, by: row.checked_by },
    last_mail_attempt:
      row.tried_at === null || row.tried === null || !isWho(row.tried_by) ? null : { at: row.tried_at, result: row.tried, complete: row.tried_complete === 1, by: row.tried_by },
  }));
}

// A message the check will notice: its IDs, its labels kept as hints, and when
// it happened, or null to take the time it is noticed.
type Found = { id: string; thread: string; hints: string[]; happened_at: number | null };

// The progress of one account's check in this call, as it will land.
type Progress = {
  bookmark: string | null;
  pass: CheckRow['pass'];
  look_after: string | null;
  look_before: string | null;
  pass_end: string | null;
  page: string | null;
  skipped: string[];
  complete: boolean;
  noticed: Found[];
};

type Stop = { result: Exclude<EntryResult, 'checked' | 'already_checking' | 'later' | 'disconnected'>; wait_seconds: number | null } | null;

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

// Checks one account with at most these requests and queries, as `by`.
async function checkOne(plain: Store, connections: Connections, account: string, share: { requests: number; queries: number }, by: Who, lookBackDays: number): Promise<Entry> {
  const counter = counting(plain);
  const store = counter.store;
  // The claim: one statement, before any request. It takes the account only
  // when it has no claim, or its claim has run out, and returns the row as it
  // was claimed, which is the read this check rests on.
  const claim = newMessageId();
  const claimedAt = Date.now();
  const [row] = await store.landOne<CheckRow>({
    sql: `INSERT INTO sources_mail_checks (account, claim, claim_until) VALUES (?, ?, ?)
      ON CONFLICT (account) DO UPDATE SET claim = excluded.claim, claim_until = excluded.claim_until
      WHERE sources_mail_checks.claim IS NULL OR sources_mail_checks.claim_until <= ?
      RETURNING ${COLUMNS}`,
    values: [account, claim, new Date(claimedAt + CLAIM_MS).toISOString(), new Date(claimedAt).toISOString()],
  });
  if (row === undefined) {
    return entry(account, 'already_checking');
  }
  const progress: Progress = {
    bookmark: row.bookmark,
    pass: row.pass,
    look_after: row.look_after,
    look_before: row.look_before,
    pass_end: row.pass_end,
    page: row.page,
    skipped: JSON.parse(row.skipped) as string[],
    complete: false,
    noticed: [],
  };
  let requests = 1;
  const budget: Budget = {
    allows: (more, queries) => requests + more <= share.requests && counter.queries() + queries + TO_FINISH <= share.queries && Date.now() - claimedAt < SEND_FOR_MS,
    asked: () => void (requests += 1),
  };
  let stop: Stop = null;
  // The guard what this check records rests on: the mailbox as the renewal read it.
  let guard: Write | null = null;
  try {
    const opened = await connections.openMailbox(account);
    counter.add(opened.queries);
    if (opened.kind !== 'ready') {
      if (opened.kind === 'unknown_account' || opened.kind === 'disconnected') {
        await store.landOne(letGo(account, claim));
        return entry(account, 'disconnected');
      }
      guard = opened.stillAsRead;
      stop = { result: opened.kind, wait_seconds: null };
    } else {
      guard = opened.mailbox.stillConnected;
      stop = await walk(store, opened.mailbox, account, progress, budget, lookBackDays);
    }
  } catch {
    // A failure inside the program, or a request that threw: what was found
    // so far still lands, and the account counts as not reachable this time.
    stop = { result: 'not_reachable', wait_seconds: null };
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
    JSON.stringify(ids),
    account,
  );
  return new Set(rows.map((row) => row.id));
}

// Asks Gmail for what is new while the budget allows. Returns why it stopped
// early, or null when it stopped at the end of the pass or at the limit.
// `progress` holds what it found.
async function walk(store: Store, mailbox: Mailbox, account: string, progress: Progress, budget: Budget, lookBackDays: number): Promise<Stop> {
  // Whether Gmail answered that it keeps no history from the bookmark.
  let tooOld = false;
  for (;;) {
    if (progress.pass === null && (progress.bookmark === null || tooOld)) {
      // A first check, or a look back after the history ran out: the history
      // ID it will end at is taken first, so that nothing after it is missed.
      if (!budget.allows(1, 0)) {
        return null;
      }
      budget.asked();
      const profile = await mailbox.ask({ call: 'profile' });
      if (profile.kind !== 'profile') {
        return stopOf(profile);
      }
      const now = Date.now();
      Object.assign(progress, {
        pass: 'look_back',
        look_after: new Date(now - lookBackDays * SLICE_MS).toISOString(),
        look_before: new Date(now + OVERLAP_MS).toISOString(),
        pass_end: profile.history_id,
        page: null,
        skipped: [],
      });
      continue;
    }
    const step = progress.pass === 'look_back' ? await sliceStep(store, mailbox, account, progress, budget) : await historyStep(store, mailbox, account, progress, budget);
    if (step === 'tooOld') {
      // Gmail no longer keeps history from the bookmark: look back as on a
      // first check. The bookmark stays until that look back is done.
      Object.assign(progress, { pass: null, look_after: null, look_before: null, pass_end: null, page: null, skipped: [] });
      tooOld = true;
      continue;
    }
    if (step === 'again') {
      continue;
    }
    return step === 'limit' ? null : step;
  }
}

// One step of a look back: the slice under way is listed from its first page,
// every page of it in this call, and each message it names that is not yet
// noticed or looked at is asked for. The slice is done only when a listing
// finds nothing new. Then the next older slice is under way, and when the
// oldest is done the pass is complete.
async function sliceStep(store: Store, mailbox: Mailbox, account: string, progress: Progress, budget: Budget): Promise<'again' | 'limit' | 'tooOld' | Stop> {
  const before = Date.parse(progress.look_before!);
  const after = Date.parse(progress.look_after!);
  const lower = Math.max(after, before - SLICE_MS - OVERLAP_MS);
  const listed: Listed[] = [];
  let page: string | null = null;
  do {
    // A page and, after the last one, one query for what is new.
    if (!budget.allows(1, 1)) {
      return 'limit';
    }
    budget.asked();
    const answer: MailAnswer = await mailbox.ask({ call: 'list', after: Math.floor(lower / 1000), before: Math.ceil(before / 1000), page });
    if (answer.kind !== 'list') {
      return stopOf(answer);
    }
    listed.push(...answer.messages);
    page = answer.next;
  } while (page !== null);
  const fresh = await newOnes(store, account, listed, progress);
  if (fresh.length === 0) {
    // Nothing new: the slice is done.
    const next = before - SLICE_MS;
    if (next <= after) {
      complete(progress);
      return 'limit';
    }
    Object.assign(progress, { look_before: new Date(next).toISOString(), skipped: [] });
    return 'again';
  }
  const stop = await fetchEach(mailbox, fresh, progress, budget);
  // Something new was found, so the slice is listed again before it is done.
  return stop === undefined ? 'again' : stop === null ? 'limit' : stop;
}

// One step of a history pass: one page of the history since the bookmark, and
// each message it names that is not yet noticed or looked at. The page token
// is kept between calls: the history is a record that only grows.
async function historyStep(store: Store, mailbox: Mailbox, account: string, progress: Progress, budget: Budget): Promise<'again' | 'limit' | 'tooOld' | Stop> {
  if (!budget.allows(1, 1)) {
    return 'limit';
  }
  budget.asked();
  const answer = await mailbox.ask({ call: 'history', start: progress.bookmark!, page: progress.page });
  if (answer.kind === 'too_old') {
    return 'tooOld';
  }
  if (answer.kind === 'page_refused') {
    // The pass's listing starts again from its first page, with the same end.
    Object.assign(progress, { page: null, skipped: [] });
    return 'again';
  }
  if (answer.kind !== 'history') {
    return stopOf(answer);
  }
  if (progress.pass === null) {
    // A history pass fixes the ID it will end at when its first page is read.
    Object.assign(progress, { pass: 'history', pass_end: answer.history_id, page: null, skipped: [] });
  }
  const fresh = await newOnes(store, account, answer.messages, progress);
  const stop = await fetchEach(mailbox, fresh, progress, budget);
  if (stop !== undefined) {
    return stop === null ? 'limit' : stop;
  }
  if (answer.next !== null) {
    Object.assign(progress, { page: answer.next, skipped: [] });
    return 'again';
  }
  complete(progress);
  return 'limit';
}

// The pass reached its end: the bookmark is the ID it ends at.
function complete(progress: Progress): void {
  Object.assign(progress, { bookmark: progress.pass_end, pass: null, look_after: null, look_before: null, pass_end: null, page: null, skipped: [], complete: true });
}

// The messages listed that are not yet noticed, in this call or before, and
// not looked at already, each once.
async function newOnes(store: Store, account: string, listed: readonly Listed[], progress: Progress): Promise<Listed[]> {
  const unique = new Map(listed.map((message) => [message.id, message]));
  const unseen = await notNoticed(store, account, [...unique.keys()]);
  const known = new Set([...progress.skipped, ...progress.noticed.map((message) => message.id)]);
  return [...unique.values()].filter((message) => unseen.has(message.id) && !known.has(message.id));
}

// Asks for each message while the budget allows. Undefined when every one was
// handled, null at the limit, or why it stopped.
async function fetchEach(mailbox: Mailbox, messages: readonly Listed[], progress: Progress, budget: Budget): Promise<Stop | undefined> {
  for (const listed of messages) {
    if (!budget.allows(1, 0)) {
      return null;
    }
    budget.asked();
    const got = await mailbox.ask({ call: 'message', id: listed.id });
    if (got.kind === 'gone') {
      // Gone before it was fetched: not noticed, and it does not hold the pass back.
      progress.skipped.push(listed.id);
    } else if (got.kind === 'message') {
      // Whether it is left out is read from every label Gmail returned; only
      // then is the list cut down to what is kept as hints.
      if (got.labels.some((label) => (NOT_NOTICED as readonly string[]).includes(label))) {
        progress.skipped.push(listed.id);
      } else {
        progress.noticed.push({
          id: got.id,
          // The thread from the answer, or from the list or history entry that
          // named the message, or the message's own ID.
          thread: got.thread ?? listed.thread ?? got.id,
          hints: got.labels.filter((label) => isProviderId(label, SOURCE_LIMITS.hint)).slice(0, SOURCE_LIMITS.hints),
          happened_at: got.happened_at,
        });
      }
    } else {
      return stopOf(got);
    }
    if (progress.skipped.length > SKIPPED_AT_MOST) {
      progress.skipped = progress.skipped.slice(-SKIPPED_AT_MOST);
    }
  }
  return undefined;
}

function stopOf(answer: { kind: string; wait_seconds?: number | null }): Stop {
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
// still holds its claim and the mailbox is still at the version the renewal
// read, so a result from before a sign-in again or a disconnect is never kept.
// Every time in it is read here.
async function land(store: Store, connections: Connections, account: string, claim: string, by: Who, progress: Progress, stop: Stop, guard: Write | null): Promise<Entry> {
  const at = new Date();
  const result: EntryResult = stop === null ? 'checked' : stop.result;
  const complete = stop === null && progress.complete;
  const writes: Write[] = [stillTrue('SELECT 1 FROM sources_mail_checks WHERE account = ? AND claim = ?', [account, claim])];
  if (guard !== null) {
    writes.push(guard);
  }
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
    sql: `UPDATE sources_mail_checks SET bookmark = ?, pass = ?, look_after = ?, look_before = ?, pass_end = ?, page = ?, skipped = ?,
      checked_at = CASE WHEN ? = 1 THEN MAX(COALESCE(checked_at, ''), ?) ELSE checked_at END,
      checked_by = CASE WHEN ? = 1 THEN ? ELSE checked_by END,
      tried_at = MAX(COALESCE(tried_at, ''), ?), tried = ?, tried_complete = ?, tried_by = ?,
      claim = NULL, claim_until = NULL
      WHERE account = ? AND claim = ?`,
    values: [
      progress.bookmark,
      progress.pass,
      progress.look_after,
      progress.look_before,
      progress.pass_end,
      progress.page,
      JSON.stringify(progress.skipped),
      complete ? 1 : 0,
      at.toISOString(),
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
  // It did not land: the claim ran out and another check took it, or the
  // mailbox was disconnected or signed in again meanwhile. Nothing it found is
  // kept, its try included. Its claim is let go, if it still holds it. The
  // entry says the account's state as it then is, and `later` when it is
  // still connected: it was not checked this time.
  await store.landOne(letGo(account, claim));
  const state = (await connections.accountStates()).find((one) => one.id === account)?.state;
  if (state === 'disconnected' || state === undefined) {
    return entry(account, 'disconnected');
  }
  return entry(account, state === 'needs-sign-in' ? 'needs_sign_in' : 'later');
}

// Checks mail for one account or for every account that is not disconnected,
// as `by`. A mailbox that needs sign-in, or is disconnected, is answered from
// what is known and takes no turn. The mailboxes that will be asked of Gmail
// share the requests and the queries evenly, the least recently tried first,
// as many as each gets at least its least share. The others answer `later`.
// A failure for one account, a thrown one included, does not stop the others.
export async function checkMail(plain: Store, connections: Connections, options: { account?: string; by: Who }): Promise<Entry[] | 'unknown_account'> {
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
  const entries = new Map<string, Entry>();
  for (const account of accounts) {
    if (account.state === 'needs-sign-in') {
      entries.set(account.id, entry(account.id, 'needs_sign_in'));
    } else if (account.state === 'disconnected') {
      entries.set(account.id, entry(account.id, 'disconnected'));
    }
  }
  const asked = accounts.filter((account) => account.state === 'connected');
  if (asked.length > 0) {
    const tried = new Map((await store.rows<{ account: string; tried_at: string | null }>('SELECT account, tried_at FROM sources_mail_checks')).map((row) => [row.account, row.tried_at]));
    const { mail_look_back_days: lookBackDays } = await settingsOf(store);
    const queries = QUERIES_AT_MOST - BEFORE_TURNS;
    const most = Math.min(Math.floor(REQUESTS_AT_MOST / SHARE_AT_LEAST.requests), Math.floor(queries / SHARE_AT_LEAST.queries));
    const turns = [...asked].sort((a, b) => (tried.get(a.id) ?? '').localeCompare(tried.get(b.id) ?? '')).slice(0, most);
    const share = { requests: Math.floor(REQUESTS_AT_MOST / turns.length), queries: Math.floor(queries / turns.length) };
    for (const account of turns) {
      try {
        entries.set(account.id, await checkOne(plain, connections, account.id, share, options.by, lookBackDays));
      } catch {
        entries.set(account.id, entry(account.id, 'not_reachable'));
      }
    }
  }
  return accounts.map((account) => entries.get(account.id) ?? entry(account.id, 'later'));
}

// The schedule's mail check: Diligent's own work, recorded as `diligent` on
// its own rows, with no activity line and no kept answer, because no caller
// asked. It checks only when the time the run was scheduled for falls on the
// interval the setting gives. Only the host's scheduled handler calls it.
export async function scheduledMailCheck(store: Store, connections: Connections, scheduledFor: Date): Promise<Entry[] | null> {
  const { mail_check_minutes: minutes } = await settingsOf(store);
  const minute = Math.floor(scheduledFor.getTime() / 60_000);
  if (minute % minutes !== 0) {
    return null;
  }
  const checked = await checkMail(store, connections, { by: 'diligent' });
  return checked === 'unknown_account' ? [] : checked;
}
