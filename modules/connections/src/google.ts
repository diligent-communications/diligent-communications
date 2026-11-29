// How the program reaches Google. The program reaches Google only through a
// `Google` the entry file hands it, so which one an install has is decided in
// code and by nothing an install can be given. The real one is `googleSignIn`.
// It sends only to the addresses fixed below, over HTTPS, refuses a redirect,
// and never passes on what Google wrote. Every request it sends goes through
// `askGoogle`, the one place that holds the wait, the size limit and the
// refusal of a redirect.
import { isAccountAddress } from '../../../contracts/account.ts';
import { SOURCE_LIMITS, isProviderId } from '../../../contracts/source-message.ts';
import type { MessageWords } from '../../../contracts/source-message.ts';
import { wordsOfFull, wordsOfHeaders } from './mail-words.ts';

// Google's sign-in page, where the person allows the permission, and the
// address a sign-in is fetched and renewed at.
export const SIGN_IN_PAGE = 'https://accounts.google.com/o/oauth2/v2/auth';
export const TOKEN_ADDRESS = 'https://oauth2.googleapis.com/token';
// Where mail is read: the signed-in person's own mailbox, and nowhere else.
export const GMAIL_ADDRESS = 'https://gmail.googleapis.com/gmail/v1/users/me/';
// Gmail's own web mail, where the person opens the original of a message.
export const GMAIL_WEB = 'https://mail.google.com/mail/';

// The most of Google's answer that is read: of the token address, and of
// Gmail, whose list of 500 IDs, or page of history, is longer. Anything longer
// is not read on.
export const ANSWER_LIMIT = 16_384;
export const GMAIL_ANSWER_LIMIT = 65_536;
// The most of one message in the `full` format that is read (a proposal).
// Over it, the message is too large, and nothing of the answer is parsed.
export const GMAIL_FULL_LIMIT = 262_144;

// How long one request to Google may take, its answer included, in
// milliseconds (a proposal). After that it is not reachable.
export const REQUEST_WAIT_MS = 10_000;

// How many records one page of the history asks for, and how many message IDs
// one page of a list asks for, at the most: the caller gives each request's
// size, from 1 up to these. Gmail gives a list up to 500.
export const HISTORY_PAGE_SIZE = 15;
export const LIST_PAGE_SIZE = 500;

// What one request to Google's token address came to. `answered` holds the
// fields of Google's answer, which the caller reads only for what it needs.
// `rejected` is Google's refusal of the sign-in or the code itself
// (`invalid_grant`). `setup_refused` is Google's refusal of the person's Google
// set-up (`invalid_client`, `unauthorized_client`), which says nothing of the
// sign-in. `not_reachable` is everything else: no answer in time, an answer
// that could not be read, or a failure on Google's side. `refused_address` is
// a request that was not sent, or an answer that asked to be sent elsewhere.
export type TokenAnswer =
  | { kind: 'answered'; fields: Record<string, unknown> }
  | { kind: 'rejected' }
  | { kind: 'setup_refused' }
  | { kind: 'not_reachable' }
  | { kind: 'refused_address' };

// One request to Gmail. `list` is part of the look back: the messages after
// `after` and before `before`, both in whole seconds since 1970. `history` is
// what was added to the mailbox since the history ID `start`. `page` is a page
// token Gmail gave, or null for the first page, and `size` how many entries a
// page holds at most. `notice` is one message as the mail check asks for it,
// by Gmail's ID, in the `metadata` format with its Date header only.
// `message` is one message, by Gmail's ID, in the `minimal` format, for
// `source_open`. `full` is one message's words, in the
// `full` format. `headers` is one message's From and Subject and its snippet,
// in the `metadata` format, for a message too large to read whole.
export type MailCall =
  | { call: 'profile' }
  | { call: 'list'; after: number; before: number; page: string | null; size: number }
  | { call: 'history'; start: string; page: string | null; size: number }
  | { call: 'notice'; id: string }
  | { call: 'message'; id: string }
  | { call: 'full'; id: string }
  | { call: 'headers'; id: string };

// A message as a list or the history names it. Google's pages say both carry
// the message's ID and its thread's. The thread is null when it is not of its form.
export type Listed = { id: string; thread: string | null };

// A message as the history names it, with the ID of the record that added it:
// digits, or null when the record gave none or one not of that form.
export type Added = Listed & { record: string | null };

// A change the history names that can take a message out of the look back's
// listing, `removed`, or bring one into it, `returned`: a message deleted, or
// given or freed of SPAM or TRASH. With the ID of its record, as for Added.
export type Changed = { id: string; record: string | null; change: 'removed' | 'returned' };

// The labels whose coming or going takes a message out of a listing that
// leaves out Spam and Trash, or brings one into it.
const LISTING_LABELS = new Set(['SPAM', 'TRASH']);

// What one request to Gmail came to. Only these fields of Gmail's answer are
// handed on, each checked for its form. `gone` is a message Gmail no longer
// has. `too_old` is a history ID Gmail no longer keeps history from.
// `page_refused` is a page token Gmail would not take. `domain_policy` is the
// administrator of the mailbox's organisation not letting this app reach
// Gmail. `rate_limited` carries the wait Gmail asked for, in seconds, or null.
// Of one message, Google's page on formats promises only its ID and labels for
// `minimal`, and the headers asked for besides for `metadata`: its thread and
// when it happened are null when Gmail leaves them out. When it happened is
// Gmail's internal date, or, for `notice`, its Date header when that is a time
// not in the future. `labels` holds every label Gmail returned. `words` is one message's
// words, by the rule in mail-words.ts. `too_large` is a message in the `full`
// format whose answer was over GMAIL_FULL_LIMIT. `too_large_page` is a good
// answer to a list or the history over GMAIL_ANSWER_LIMIT, so that a smaller
// page can be asked for.
export type MailAnswer =
  | { kind: 'profile'; history_id: string }
  | { kind: 'list'; messages: Listed[]; next: string | null }
  | { kind: 'history'; messages: Added[]; changes: Changed[]; records: (string | null)[]; next: string | null; history_id: string }
  | { kind: 'message'; id: string; thread: string | null; labels: string[]; happened_at: number | null }
  | { kind: 'words'; id: string; words: MessageWords }
  | { kind: 'too_large' }
  | { kind: 'too_large_page' }
  | { kind: 'gone' }
  | { kind: 'too_old' }
  | { kind: 'page_refused' }
  | { kind: 'rate_limited'; wait_seconds: number | null }
  | { kind: 'domain_policy' }
  | { kind: 'not_reachable' }
  | { kind: 'refused_address' };

export type Google = {
  // The address of the sign-in page with these values, or null when this
  // program has no way to reach Google.
  signInPage(values: URLSearchParams): string | null;
  // Sends one form to the token address.
  token(form: Readonly<Record<string, string>>): Promise<TokenAnswer>;
  // Sends one request to Gmail with a short-lived sign-in. Only connections'
  // own code holds one to give.
  mail(bearer: string, request: MailCall): Promise<MailAnswer>;
};

// The fields of a good token answer that the callers use. No other is handed on.
const USED_FIELDS = ['access_token', 'token_type', 'expires_in', 'refresh_token', 'id_token', 'scope'] as const;

// The errors with which Google refuses a set-up, as the OAuth rules name them.
// `invalid_grant` alone refuses the sign-in. Any other failure changes nothing.
const SETUP_REFUSALS = new Set(['invalid_client', 'unauthorized_client']);

// The reasons Gmail gives, with 403, for a limit on how much may be asked, as
// its page on errors lists them.
const RATE_REASONS = new Set(['rateLimitExceeded', 'userRateLimitExceeded', 'dailyLimitExceeded']);

// The address as a URL, only when it is exactly one of `allowed`: HTTPS, no
// user name or password, no port, and no query beyond what is added later.
export function onGoogle(address: string, allowed: readonly string[]): URL | null {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || url.port !== '' || url.search !== '' || url.hash !== '') {
    return null;
  }
  return allowed.includes(`${url.origin}${url.pathname}`) ? url : null;
}

// Whether a page size is a whole number from 1 to `most`.
function isSize(size: number, most: number): boolean {
  return Number.isSafeInteger(size) && size >= 1 && size <= most;
}

// The address of one request to Gmail, or null when it would not be on
// Gmail's own address. The query is written here and nowhere else.
export function gmailAddress(request: MailCall): URL | null {
  const query = new URLSearchParams();
  let path: string;
  if (request.call === 'profile') {
    path = 'profile';
    query.set('fields', 'historyId');
  } else if (request.call === 'list') {
    if (!Number.isSafeInteger(request.after) || !Number.isSafeInteger(request.before) || request.after < 0 || request.before <= request.after || !isSize(request.size, LIST_PAGE_SIZE)) {
      return null;
    }
    path = 'messages';
    // Only the two search words Gmail's list of them has: Spam and Trash are
    // left out by the parameter that says so, whose default its page does
    // not state, and drafts and chats by their labels.
    query.set('q', `after:${request.after} before:${request.before}`);
    query.set('includeSpamTrash', 'false');
    query.set('maxResults', String(request.size));
    query.set('fields', 'messages(id,threadId),nextPageToken');
  } else if (request.call === 'history') {
    if (!/^[0-9]{1,30}$/.test(request.start) || !isSize(request.size, HISTORY_PAGE_SIZE)) {
      return null;
    }
    path = 'history';
    query.set('startHistoryId', request.start);
    for (const type of ['messageAdded', 'messageDeleted', 'labelAdded', 'labelRemoved']) {
      query.append('historyTypes', type);
    }
    query.set('maxResults', String(request.size));
    query.set('fields', 'history(id,messagesAdded(message(id,threadId)),messagesDeleted(message(id)),labelsAdded(message(id),labelIds),labelsRemoved(message(id),labelIds)),nextPageToken,historyId');
  } else {
    if (!MESSAGE_ID.test(request.id)) {
      return null;
    }
    path = `messages/${encodeURIComponent(request.id)}`;
    if (request.call === 'notice') {
      query.set('format', 'metadata');
      query.set('metadataHeaders', 'Date');
      query.set('fields', 'id,threadId,labelIds,internalDate,payload/headers');
    } else if (request.call === 'message') {
      query.set('format', 'minimal');
      query.set('fields', 'id,threadId,labelIds,internalDate');
    } else if (request.call === 'full') {
      query.set('format', 'full');
      query.set('fields', 'id,payload');
    } else {
      query.set('format', 'metadata');
      query.append('metadataHeaders', 'From');
      query.append('metadataHeaders', 'Subject');
      query.set('fields', 'id,snippet,payload/headers');
    }
  }
  if ((request.call === 'list' || request.call === 'history') && request.page !== null) {
    query.set('pageToken', request.page);
  }
  const base = onGoogle(GMAIL_ADDRESS, [GMAIL_ADDRESS]);
  if (base === null) {
    return null;
  }
  const url = new URL(path, base);
  if (url.origin !== base.origin || !url.pathname.startsWith(base.pathname)) {
    return null;
  }
  url.search = query.toString();
  return url;
}

export type Send = (request: Request) => Promise<Response>;

// What an answer whose body is over the limit reads as.
const OVER = Symbol('over the limit');

// Reads an answer's body up to the limit and no further, or OVER. When the
// wait runs out, the read stops.
async function readCapped(response: Response, limit: number, signal: AbortSignal): Promise<string | typeof OVER> {
  if (response.body === null) {
    return '';
  }
  const reader = response.body.getReader();
  signal.addEventListener('abort', () => void reader.cancel().catch(() => undefined), { once: true });
  const decoder = new TextDecoder();
  let received = 0;
  let text = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      return text + decoder.decode();
    }
    received += value.byteLength;
    if (received > limit) {
      // The rest is let go without waiting for it to be.
      void reader.cancel().catch(() => undefined);
      return OVER;
    }
    text += decoder.decode(value, { stream: true });
  }
}

function isFields(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// What one request came to: Google's status, the wait it asked for if it gave
// one, and its answer's fields when the answer was JSON. `over` is an answer
// whose body was over the limit: its status and its wait are kept, and
// nothing of its body is parsed or kept, so its fields are null.
type Asked =
  | { kind: 'answer'; status: number; retry_after: number | null; fields: Record<string, unknown> | null; over: boolean }
  | { kind: 'not_reachable' }
  | { kind: 'refused_address' };

// Sends one request and reads its answer, for every request the client makes.
// The request and the reading of its answer stop when the wait runs out. Once
// it has, the answer is not reachable, whatever was read: nothing read before
// or after the stop is parsed. A redirect is never followed, so nothing is sent
// to another address and nothing is attached to one.
async function askGoogle(send: Send, waitMs: number, limit: number, address: URL, init: { method: string; headers: Record<string, string>; body?: string }): Promise<Asked> {
  const signal = AbortSignal.timeout(waitMs);
  const ranOut = new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(new Error('The wait ran out.')), { once: true }));
  ranOut.catch(() => undefined);
  let response: Response;
  try {
    response = await Promise.race([send(new Request(address.href, { ...init, redirect: 'manual', signal })), ranOut]);
  } catch {
    return { kind: 'not_reachable' };
  }
  if (response.status >= 300 && response.status < 400) {
    // The answer is let go without waiting for it to be, so a body whose
    // cancel never settles cannot hold the call past its wait.
    void response.body?.cancel().catch(() => undefined);
    return { kind: 'refused_address' };
  }
  const text = await Promise.race([readCapped(response, limit, signal), ranOut]).catch(() => null);
  if (signal.aborted) {
    return { kind: 'not_reachable' };
  }
  const over = text === OVER;
  let fields: unknown = null;
  try {
    fields = text === null || over ? null : JSON.parse(text);
  } catch {
    fields = null;
  }
  return {
    kind: 'answer',
    status: response.status,
    retry_after: waitOf(response.headers.get('retry-after')),
    fields: isFields(fields) ? fields : null,
    over,
  };
}

// The wait a `Retry-After` header asks for, in whole seconds: a number of
// seconds, or a date, read against the clock now. A date already past is a
// wait of nothing. Anything else is no wait given.
export function waitOf(header: string | null): number | null {
  if (header === null) {
    return null;
  }
  const text = header.trim();
  if (/^[0-9]{1,9}$/.test(text)) {
    return Number(text);
  }
  const at = /[A-Za-z]/.test(text) ? Date.parse(text) : Number.NaN;
  return Number.isFinite(at) ? Math.max(0, Math.ceil((at - Date.now()) / 1000)) : null;
}

const HISTORY_ID = /^[0-9]{1,30}$/;
// A Gmail message ID: letters, digits, dashes and underscores, so that it is
// one part of an address and nothing more.
const MESSAGE_ID = /^[A-Za-z0-9_-]{1,200}$/;
// A page token: printable, with no space, and not longer than this.
const PAGE_TOKEN = /^[\x21-\x7e]{1,512}$/;
export const PAGE_TOKEN_LIMIT = 512;

// One entry of a list or of the history, or null for an entry whose message
// ID is not of its form. Such an entry is passed over, and the rest of the
// page is used, so one entry can never hold a pass back.
function listedOf(value: unknown): Listed | null {
  if (!isFields(value) || typeof value.id !== 'string' || !MESSAGE_ID.test(value.id)) {
    return null;
  }
  return { id: value.id, thread: isProviderId(value.threadId) ? value.threadId : null };
}

function nextOf(value: unknown): string | null | undefined {
  if (value === undefined) {
    return null;
  }
  return typeof value === 'string' && PAGE_TOKEN.test(value) ? value : undefined;
}

// The named fields of a good answer to a request to Gmail, each checked for
// its form, or null when any is missing or not of its form. Nothing else of
// Gmail's answer is handed on.
function goodMailAnswer(request: MailCall, fields: Record<string, unknown>): MailAnswer | null {
  if (request.call === 'profile') {
    return typeof fields.historyId === 'string' && HISTORY_ID.test(fields.historyId) ? { kind: 'profile', history_id: fields.historyId } : null;
  }
  if (request.call === 'list') {
    const raw = fields.messages ?? [];
    const next = nextOf(fields.nextPageToken);
    if (!Array.isArray(raw) || next === undefined) {
      return null;
    }
    return { kind: 'list', messages: raw.map(listedOf).filter((message) => message !== null), next };
  }
  if (request.call === 'history') {
    const records = fields.history ?? [];
    const next = nextOf(fields.nextPageToken);
    if (!Array.isArray(records) || next === undefined || typeof fields.historyId !== 'string' || !HISTORY_ID.test(fields.historyId)) {
      return null;
    }
    const messages: Added[] = [];
    const changes: Changed[] = [];
    // Every record's ID, in order, whatever it names: null for one with none
    // of digits.
    const ids: (string | null)[] = [];
    for (const record of records) {
      if (!isFields(record)) {
        return null;
      }
      const lists = [record.messagesAdded, record.messagesDeleted, record.labelsAdded, record.labelsRemoved].map((list) => list ?? []);
      if (!lists.every(Array.isArray)) {
        return null;
      }
      const [added, deleted, labelled, unlabelled] = lists as unknown[][];
      const id = typeof record.id === 'string' && HISTORY_ID.test(record.id) ? record.id : null;
      ids.push(id);
      for (const entry of added!) {
        const listed = isFields(entry) ? listedOf(entry.message) : null;
        if (listed !== null) {
          messages.push({ ...listed, record: id });
        }
      }
      // A change whose message ID is not of its form is passed over, as an
      // entry is; one whose labels are not a list of names names none.
      const changed = (entries: unknown[], change: Changed['change'], byLabel: boolean) => {
        for (const entry of entries) {
          const listed = isFields(entry) ? listedOf(entry.message) : null;
          const labels = isFields(entry) && Array.isArray(entry.labelIds) ? entry.labelIds : [];
          if (listed !== null && (!byLabel || labels.some((label) => typeof label === 'string' && LISTING_LABELS.has(label)))) {
            changes.push({ id: listed.id, record: id, change });
          }
        }
      };
      changed(deleted!, 'removed', false);
      changed(labelled!, 'removed', true);
      changed(unlabelled!, 'returned', true);
    }
    return { kind: 'history', messages, changes, records: ids, next, history_id: fields.historyId };
  }
  if (request.call === 'full' || request.call === 'headers') {
    // Only the ID is required. The words are read from what is there, by the
    // rule in mail-words.ts, and nothing else of the answer is handed on.
    if (fields.id !== request.id) {
      return null;
    }
    return { kind: 'words', id: request.id, words: request.call === 'full' ? wordsOfFull(fields.payload) : wordsOfHeaders(fields.payload, fields.snippet) };
  }
  // Only the ID and the labels are promised. The thread and the date are
  // handed on when they are there and of their form, and are null otherwise.
  const labels = fields.labelIds ?? [];
  if (fields.id !== request.id || !Array.isArray(labels) || !labels.every((label) => typeof label === 'string')) {
    return null;
  }
  const thread = isProviderId(fields.threadId) ? fields.threadId : null;
  const internal = typeof fields.internalDate === 'string' && /^[0-9]{1,16}$/.test(fields.internalDate) ? Number(fields.internalDate) : null;
  const at = internal !== null && Number.isFinite(new Date(internal).getTime()) ? internal : request.call === 'notice' ? dateHeaderOf(fields.payload) : null;
  return { kind: 'message', id: request.id, thread, labels: labels as string[], happened_at: at };
}

// The time a message's first Date header gives, in milliseconds since 1970,
// when it reads as a time that is not in the future; otherwise null.
function dateHeaderOf(payload: unknown): number | null {
  const headers = isFields(payload) && Array.isArray(payload.headers) ? payload.headers : [];
  const header = headers.find((one: unknown) => isFields(one) && typeof one.name === 'string' && one.name.toLowerCase() === 'date');
  if (!isFields(header) || typeof header.value !== 'string' || header.value.length > 200) {
    return null;
  }
  const at = Date.parse(header.value);
  return Number.isFinite(at) && at >= 0 && at <= Date.now() ? at : null;
}

// The reasons a refusal from Gmail gives, as its page on errors shows them.
function reasonsOf(fields: Record<string, unknown> | null): string[] {
  const error = fields?.error;
  const errors = isFields(error) && Array.isArray(error.errors) ? error.errors : [];
  return errors.map((entry: unknown) => (isFields(entry) && typeof entry.reason === 'string' ? entry.reason : '')).filter((reason) => reason !== '');
}

// What Gmail's answer means, from its page on errors and nothing guessed.
function mailAnswerOf(request: MailCall, asked: Asked): MailAnswer {
  if (asked.kind !== 'answer') {
    return { kind: asked.kind };
  }
  const { status, fields } = asked;
  if (status === 200) {
    if (asked.over) {
      // A good answer with one message in the `full` format can be too large
      // to read, and so can a page of a list or of the history, which can be
      // asked for smaller. Any other good answer over its limit is not reachable.
      if (request.call === 'full') {
        return { kind: 'too_large' };
      }
      return request.call === 'list' || request.call === 'history' ? { kind: 'too_large_page' } : { kind: 'not_reachable' };
    }
    return (fields === null ? null : goodMailAnswer(request, fields)) ?? { kind: 'not_reachable' };
  }
  // Any other status is read by its status alone, whatever the size of its
  // body: an answer over its limit has no fields, so no reasons.
  const reasons = reasonsOf(fields);
  if (status === 429 || (status === 403 && reasons.some((reason) => RATE_REASONS.has(reason)))) {
    return { kind: 'rate_limited', wait_seconds: asked.retry_after };
  }
  if (status === 403 && reasons.includes('domainPolicy')) {
    return { kind: 'domain_policy' };
  }
  if (status === 404 && (request.call === 'notice' || request.call === 'message' || request.call === 'full' || request.call === 'headers')) {
    return { kind: 'gone' };
  }
  if (status === 404 && request.call === 'history') {
    return { kind: 'too_old' };
  }
  if (status === 400 && (request.call === 'list' || request.call === 'history') && request.page !== null) {
    return { kind: 'page_refused' };
  }
  // A 401 after a fresh renewal, any other refusal, a failure on Google's
  // side and anything unclear change nothing.
  return { kind: 'not_reachable' };
}

// Where the person opens the original of one message in Gmail's own web
// mail, built from the mailbox's address as Google gave it and Gmail's ID for
// the message, and nothing else. No page of Gmail's gives this form: see the
// contract, under Open. Null when either is not of its form.
export function originalAddress(mailbox: string, id: string): string | null {
  if (!isAccountAddress(mailbox) || !MESSAGE_ID.test(id)) {
    return null;
  }
  const url = new URL(GMAIL_WEB);
  url.searchParams.set('authuser', mailbox);
  url.hash = `all/${id}`;
  return url.href;
}

// Google, as a real install reaches it. `send` is how a request is sent. It has
// no default: only the real entry file hands it the runtime's own fetch, and a
// test hands it a function that records and never sends. `waitMs` is how long
// one request may take; a test may give a shorter wait.
export function googleSignIn(send: Send, waitMs: number = REQUEST_WAIT_MS): Google {
  return {
    signInPage(values) {
      const page = onGoogle(SIGN_IN_PAGE, [SIGN_IN_PAGE]);
      if (page === null) {
        return null;
      }
      page.search = values.toString();
      return page.href;
    },
    async token(form) {
      const address = onGoogle(TOKEN_ADDRESS, [TOKEN_ADDRESS]);
      if (address === null) {
        return { kind: 'refused_address' };
      }
      const asked = await askGoogle(send, waitMs, ANSWER_LIMIT, address, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: new URLSearchParams(form).toString(),
      });
      if (asked.kind !== 'answer') {
        return { kind: asked.kind };
      }
      const { status, fields } = asked;
      // An answer over its limit has no fields, and is not reachable.
      if (fields === null) {
        return { kind: 'not_reachable' };
      }
      if (status === 200) {
        // Only the fields the callers use are handed on, so no other words of
        // Google's go anywhere.
        const used: Record<string, unknown> = {};
        for (const name of USED_FIELDS) {
          if (Object.hasOwn(fields, name)) {
            used[name] = fields[name];
          }
        }
        return { kind: 'answered', fields: used };
      }
      if ((status === 400 || status === 401) && fields.error === 'invalid_grant') {
        return { kind: 'rejected' };
      }
      if ((status === 400 || status === 401) && typeof fields.error === 'string' && SETUP_REFUSALS.has(fields.error)) {
        return { kind: 'setup_refused' };
      }
      return { kind: 'not_reachable' };
    },
    async mail(bearer, request) {
      const address = gmailAddress(request);
      if (address === null) {
        return { kind: 'refused_address' };
      }
      const asked = await askGoogle(send, waitMs, request.call === 'full' ? GMAIL_FULL_LIMIT : GMAIL_ANSWER_LIMIT, address, {
        method: 'GET',
        headers: { authorization: `Bearer ${bearer}`, accept: 'application/json' },
      });
      return mailAnswerOf(request, asked);
    },
  };
}

// The program's Google until an entry file names one: it builds no address and
// reaches nothing.
export const noGoogleYet: Google = {
  signInPage: () => null,
  token: async () => ({ kind: 'not_reachable' }),
  mail: async () => ({ kind: 'not_reachable' }),
};
