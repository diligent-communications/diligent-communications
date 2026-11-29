// Noticing new mail: the mail check, for the person's `mail_check` and for
// the schedule. Each account has one row here: its bookmark, the pass under
// way, its last complete check, its last attempt and its claim. Gmail is asked
// only through connections, which holds the sign-in; this file never sees one.
import { isWho } from '../../../contracts/who.ts';
import type { Who } from '../../../contracts/who.ts';
import type { Write } from '../../../contracts/operation.ts';
import type { Connections, Mailbox } from '../../connections/src/connections.ts';
import type { Listed } from '../../connections/src/google.ts';
import { stillTrue } from '../../store/src/store.ts';
import type { Store } from '../../store/src/store.ts';
import { settingsOf } from '../../store/src/settings.ts';
import { newMessageId, noticeWrite } from './sources.ts';

// The most requests to Google one call makes, sign-in renewals included, and
// the fewest an account is given when the call shares them.
export const REQUESTS_AT_MOST = 20;
export const SHARE_AT_LEAST = 4;
// How long a claim on an account holds, and after how long a check sends
// nothing more, in milliseconds.
export const CLAIM_MS = 5 * 60_000;
export const SEND_FOR_MS = 4 * 60_000;
// The labels of mail that is not noticed: Spam, Trash, drafts and chats.
export const NOT_NOTICED = ['SPAM', 'TRASH', 'DRAFT', 'CHAT'] as const;
// The most message IDs of one page kept as looked at and not noticed.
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
  pass_after: string | null;
  pass_end: string | null;
  page: string | null;
  skipped: string;
  checked_at: string | null;
  checked_by: string | null;
  tried_at: string | null;
  tried: EntryResult | null;
  tried_complete: number | null;
  tried_by: string | null;
};

const COLUMNS = 'account, bookmark, pass, pass_after, pass_end, page, skipped, checked_at, checked_by, tried_at, tried, tried_complete, tried_by';

// Each account's last complete check and last attempt, as sorting shows them.
export type MailCheckState = {
  account: string;
  last_mail_check: { at: string; by: Who } | null;
  last_mail_attempt: { at: string; result: EntryResult; complete: boolean; by: Who } | null;
};

// Every account's mail check as it stands. One query.
export async function mailCheckStates(store: Store): Promise<MailCheckState[]> {
  const rows = await store.rows<CheckRow>(`SELECT ${COLUMNS} FROM sources_mail_checks ORDER BY account`);
  return rows.map((row) => ({
    account: row.account,
    last_mail_check: row.checked_at === null || !isWho(row.checked_by) ? null : { at: row.checked_at, by: row.checked_by },
    last_mail_attempt:
      row.tried_at === null || row.tried === null || !isWho(row.tried_by) ? null : { at: row.tried_at, result: row.tried, complete: row.tried_complete === 1, by: row.tried_by },
  }));
}

function newClaim(): string {
  return newMessageId();
}

// The progress of one account's check in this call, as it will land.
type Progress = {
  bookmark: string | null;
  pass: CheckRow['pass'];
  pass_after: string | null;
  pass_end: string | null;
  page: string | null;
  skipped: string[];
  complete: boolean;
  noticed: { id: string; thread: string; labels: string[]; happened_at: number }[];
};

type Stop = { result: Exclude<EntryResult, 'checked' | 'already_checking' | 'later' | 'disconnected'>; wait_seconds: number | null } | null;

function entry(account: string, result: EntryResult, noticed = 0, complete = false, wait: number | null = null): Entry {
  return { account, result, noticed, complete, wait_seconds: wait };
}

// The write that lets a claim go, only while it is still this one.
function letGo(account: string, claim: string): Write {
  return { sql: 'UPDATE sources_mail_checks SET claim = NULL, claim_until = NULL WHERE account = ? AND claim = ?', values: [account, claim] };
}

// Checks one account, with at most `share` requests to Google, as `by`.
async function checkOne(store: Store, connections: Connections, account: string, share: number, by: Who, lookBackDays: number): Promise<Entry> {
  // The claim: one statement, before any request. It takes the account only
  // when it has no claim, or its claim has run out, and returns the row as it
  // was claimed, which is the read this check rests on.
  const claim = newClaim();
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
    pass_after: row.pass_after,
    pass_end: row.pass_end,
    page: row.page,
    skipped: JSON.parse(row.skipped) as string[],
    complete: false,
    noticed: [],
  };
  let stop: Stop = null;
  let mailbox: Mailbox | null = null;
  try {
    let requests = 1;
    const opened = await connections.openMailbox(account);
    if (opened.kind !== 'ready') {
      const result = opened.kind === 'unknown_account' ? 'disconnected' : opened.kind;
      if (result === 'disconnected') {
        await store.landOne(letGo(account, claim));
        return entry(account, 'disconnected');
      }
      stop = { result, wait_seconds: null };
    } else {
      mailbox = opened.mailbox;
      stop = await walk(store, mailbox, account, progress, () => requests < share && Date.now() - claimedAt < SEND_FOR_MS, () => (requests += 1), lookBackDays);
    }
  } catch {
    // A failure inside the program, or a request that threw: what was found
    // so far still lands, and the account counts as not reachable this time.
    stop = { result: 'not_reachable', wait_seconds: null };
  }
  return land(store, connections, account, claim, by, progress, stop, mailbox);
}

// Asks Gmail for what is new, page by page, while `more()` allows one more
// request. Returns why it stopped early, or null when it stopped at the end of
// the pass or at the limit. `progress` holds what it found.
async function walk(store: Store, mailbox: Mailbox, account: string, progress: Progress, more: () => boolean, asked: () => void, lookBackDays: number): Promise<Stop> {
  // Whether Gmail answered that it keeps no history from the bookmark.
  let tooOld = false;
  while (more()) {
    if (progress.pass === null && (progress.bookmark === null || tooOld)) {
      // A first check, or a look back after the history ran out: the history
      // ID it will end at is taken first, so that nothing after it is missed.
      asked();
      const profile = await mailbox.ask({ call: 'profile' });
      if (profile.kind !== 'profile') {
        return stopOf(profile);
      }
      Object.assign(progress, {
        pass: 'look_back',
        pass_after: new Date(Date.now() - lookBackDays * 86_400_000).toISOString(),
        pass_end: profile.history_id,
        page: null,
        skipped: [],
      });
      continue;
    }
    if (!more()) {
      break;
    }
    asked();
    const page =
      progress.pass === 'look_back'
        ? await mailbox.ask({ call: 'list', after: Math.floor(Date.parse(progress.pass_after!) / 1000), page: progress.page })
        : await mailbox.ask({ call: 'history', start: progress.bookmark!, page: progress.page });
    if (page.kind === 'too_old') {
      // Gmail no longer keeps history from the bookmark: look back as on a
      // first check. The bookmark stays until that look back is done.
      Object.assign(progress, { pass: null, pass_after: null, pass_end: null, page: null, skipped: [] });
      tooOld = true;
      continue;
    }
    if (page.kind === 'page_refused') {
      // The listing starts again from its first page, with the same "after"
      // time and the same end. Noticed IDs are skipped, so nothing is noticed twice.
      Object.assign(progress, { page: null, skipped: [] });
      continue;
    }
    if (page.kind !== 'list' && page.kind !== 'history') {
      return stopOf(page);
    }
    if (page.kind === 'history' && progress.pass === null) {
      // A history pass fixes the ID it will end at when its first page is read.
      Object.assign(progress, { pass: 'history', pass_end: page.history_id, page: null, skipped: [] });
    }
    const handled = await handlePage(store, mailbox, account, page.messages, progress, more, asked);
    if (handled !== 'done') {
      return handled;
    }
    if (page.next !== null) {
      Object.assign(progress, { page: page.next, skipped: [] });
      continue;
    }
    // The pass reached its end: the bookmark is the ID it ends at.
    Object.assign(progress, { bookmark: progress.pass_end, pass: null, pass_after: null, pass_end: null, page: null, skipped: [], complete: true });
    return null;
  }
  return null;
}

// Gets each message of a page that is not yet noticed, looked at or skipped,
// while requests allow. 'done' when every message of the page is handled.
async function handlePage(
  store: Store,
  mailbox: Mailbox,
  account: string,
  listed: readonly Listed[],
  progress: Progress,
  more: () => boolean,
  asked: () => void,
): Promise<'done' | Stop> {
  const ids = [...new Set(listed.map((message) => message.id))];
  const known = new Set(progress.skipped);
  for (const message of progress.noticed) {
    known.add(message.id);
  }
  // The IDs this install already has, in one query of at most 100 values.
  for (let at = 0; at < ids.length; at += 99) {
    const part = ids.slice(at, at + 99);
    const rows = await store.rows<{ provider_id: string }>(
      `SELECT provider_id FROM sources_messages WHERE kind = 'mail' AND account = ? AND provider_id IN (${part.map(() => '?').join(', ')})`,
      account,
      ...part,
    );
    for (const { provider_id } of rows) {
      known.add(provider_id);
    }
  }
  for (const id of ids) {
    if (known.has(id)) {
      continue;
    }
    if (!more()) {
      return null;
    }
    asked();
    const got = await mailbox.ask({ call: 'message', id });
    if (got.kind === 'gone') {
      // Gone before it was fetched: not noticed, and it does not hold the page back.
      progress.skipped.push(id);
    } else if (got.kind === 'message') {
      if (got.labels.some((label) => (NOT_NOTICED as readonly string[]).includes(label))) {
        progress.skipped.push(id);
      } else {
        progress.noticed.push({ id: got.id, thread: got.thread, labels: got.labels, happened_at: got.happened_at });
      }
    } else {
      return stopOf(got);
    }
    known.add(id);
    if (progress.skipped.length > SKIPPED_AT_MOST) {
      progress.skipped = progress.skipped.slice(-SKIPPED_AT_MOST);
    }
  }
  return 'done';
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
// its progress, its attempt, and the claim let go. It lands only while this
// check still holds its claim and the mailbox is still connected with the
// sign-in it was opened with. Every time in it is read here.
async function land(
  store: Store,
  connections: Connections,
  account: string,
  claim: string,
  by: Who,
  progress: Progress,
  stop: Stop,
  mailbox: Mailbox | null,
): Promise<Entry> {
  const at = new Date().toISOString();
  const result: EntryResult = stop === null ? 'checked' : stop.result;
  const complete = stop === null && progress.complete;
  const writes: Write[] = [stillTrue('SELECT 1 FROM sources_mail_checks WHERE account = ? AND claim = ?', [account, claim])];
  if (mailbox !== null) {
    writes.push(mailbox.stillConnected);
  }
  for (const message of progress.noticed) {
    writes.push(
      noticeWrite({
        id: newMessageId(),
        kind: 'mail',
        account,
        provider_id: message.id,
        thread: message.thread,
        happened_at: new Date(message.happened_at).toISOString(),
        noticed_at: at,
        hints: message.labels,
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
    sql: `UPDATE sources_mail_checks SET bookmark = ?, pass = ?, pass_after = ?, pass_end = ?, page = ?, skipped = ?,
      checked_at = CASE WHEN ? = 1 THEN MAX(COALESCE(checked_at, ''), ?) ELSE checked_at END,
      checked_by = CASE WHEN ? = 1 THEN ? ELSE checked_by END,
      tried_at = MAX(COALESCE(tried_at, ''), ?), tried = ?, tried_complete = ?, tried_by = ?,
      claim = NULL, claim_until = NULL
      WHERE account = ? AND claim = ?`,
    values: [
      progress.bookmark,
      progress.pass,
      progress.pass_after,
      progress.pass_end,
      progress.page,
      JSON.stringify(progress.skipped),
      complete ? 1 : 0,
      at,
      complete ? 1 : 0,
      by,
      at,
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
  // kept. Its claim is let go, if it still holds it.
  await store.landOne(letGo(account, claim));
  const state = (await connections.accountStates()).find((one) => one.id === account)?.state;
  if (state === 'disconnected' || state === undefined) {
    return entry(account, 'disconnected');
  }
  return entry(account, state === 'needs-sign-in' ? 'needs_sign_in' : 'not_reachable');
}

// Checks mail for one account or for every account that is not disconnected,
// as `by`. The requests are shared evenly, at least four to an account, so at
// most five accounts are checked in one call: the least recently tried first.
// The others answer `later`. A failure for one account, a thrown one included,
// does not stop the others.
export async function checkMail(store: Store, connections: Connections, options: { account?: string; by: Who }): Promise<Entry[] | 'unknown_account'> {
  const states = await connections.accountStates();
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
  if (accounts.length === 1 && accounts[0]!.state === 'disconnected') {
    return [entry(accounts[0]!.id, 'disconnected')];
  }
  const tried = new Map((await store.rows<{ account: string; tried_at: string | null }>('SELECT account, tried_at FROM sources_mail_checks')).map((row) => [row.account, row.tried_at]));
  const order = [...accounts].sort((a, b) => (tried.get(a.id) ?? '').localeCompare(tried.get(b.id) ?? ''));
  const most = Math.floor(REQUESTS_AT_MOST / SHARE_AT_LEAST);
  const now = order.slice(0, most);
  const share = Math.floor(REQUESTS_AT_MOST / Math.max(1, now.length));
  const { mail_look_back_days: lookBackDays } = await settingsOf(store);
  const entries = new Map<string, Entry>();
  for (const account of now) {
    if (account.state === 'needs-sign-in') {
      // Asked of nobody: it needs the person to sign in again.
      entries.set(account.id, entry(account.id, 'needs_sign_in'));
      continue;
    }
    try {
      entries.set(account.id, await checkOne(store, connections, account.id, share, options.by, lookBackDays));
    } catch {
      entries.set(account.id, entry(account.id, 'not_reachable'));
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
