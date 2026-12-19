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
import { DraftAgentView } from './draft-view.ts';
import { ATTACHMENT_ID_LIMIT, PART_WALK, attachmentPartsOf, cutText, decodeEntities, headerOf, headersSeen, readingOf, READING_LIMITS, subjectText, wordsOfFull, wordsOfHeaders } from './mail-words.ts';
import type { AttachmentPart, AttachmentSeen, Reading } from './mail-words.ts';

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

// Where a bundle of requests to Gmail is sent: Gmail's discovery document
// gives `"batchPath": "batch"` on its root, `https://gmail.googleapis.com/`.
// See the contract, step 13.
export const BATCH_ADDRESS = 'https://gmail.googleapis.com/batch';
// The most requests one bundle carries: Gmail's page on errors says "Don't
// send batches larger than 50 requests."
export const BATCH_PARTS = 50;
// The most of a bundle's answer that is read, and of one message read for the
// Mail tab, and of one conversation's headers or one page of changes
// (proposals). Over them, nothing of the answer is parsed.
export const BATCH_LIMIT = 1_048_576;
export const GMAIL_BODY_LIMIT = 1_048_576;
// An agent's full draft has a separate response budget so the reader can
// reduce Bcc to its presence before applying the usual mail body limit.
const AGENT_DRAFT_RESPONSE_LIMIT = 2 * GMAIL_BODY_LIMIT;
// A draft made from 40,000 bytes of text, even when every byte expands to
// an HTML entity, plus both MIME parts and up to 100 addresses.
export const DRAFT_RAW_LIMIT = 786_432;
export const GMAIL_THREAD_LIMIT = 262_144;
// The most conversations one page of a place asks for, and the most history
// records one page of changes asks for, which is Gmail's own most.
export const THREAD_PAGE_SIZE = 50;
const DRAFT_PAGE_SIZE = 500;
export const CHANGES_PAGE_SIZE = 500;
// The longest search words sent, and the most labels one listing names.
export const QUERY_LIMIT = 1_000;
export const LIST_LABELS = 2;
// The most of a snippet, and of a label's name, that is handed on (proposals).
export const SNIPPET_LIMIT = 300;
export const LABEL_NAME_LIMIT = 500;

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
  | { call: 'headers'; id: string }
  // For the Mail tab. `threads` is one page of conversations with all of
  // `labels` and matching `q`, Gmail's search words. `estimate` is Gmail's
  // estimate of how many conversations match, and nothing else. `thread` is
  // one conversation's messages, by their headers. `body` is one message in
  // the `full` format, read whole. `labels` is the mailbox's labels; `label`
  // one label's counts. `changes` is what changed since the history ID
  // `start`, by conversation and label.
  | { call: 'threads'; labels: readonly string[]; q: string | null; spam_trash: boolean; page: string | null; size: number }
  | { call: 'estimate'; labels: readonly string[]; q: string | null }
  | { call: 'thread'; id: string }
  | { call: 'body'; id: string }
  | { call: 'labels' }
  | { call: 'label'; id: string }
  | { call: 'changes'; start: string; page: string | null }
  // Changes, for `mail_change`, each on one whole conversation, by Gmail's ID
  // for it: `modify` adds and removes labels, `trash` moves it to Trash and
  // `untrash` out of it. Nothing here can delete anything for good: Gmail's
  // calls that can (`threads.delete`, `messages.delete`,
  // `messages.batchDelete`) are not among them, and each needs a permission
  // Diligent never asks for. See the contract, step 15.
  | { call: 'modify'; id: string; add: readonly string[]; remove: readonly string[] }
  | { call: 'trash'; id: string }
  | { call: 'untrash'; id: string };

// Draft requests go alone. The batch seam keeps the existing mailbox calls.
// Draft send consumes the owner's Gmail draft by ID. Message send submits a
// versioned MIME copy without naming or modifying a draft.
// `sent_find` looks in Sent for the Message-ID held in a claim.
export type DraftCall = { call: 'reply_parent'; id: string }
  | { call: 'drafts'; checkComplete?: true }
  | { call: 'draft_create'; raw: string; thread: string | null; prepared?: true }
  | { call: 'draft_update'; id: string; raw: string; thread: string | null }
  | { call: 'draft_get'; id: string; format: 'minimal' }
  | { call: 'draft_get'; id: string; format: 'metadata'; reply_proof?: boolean }
  | { call: 'draft_get'; id: string; format: 'raw' }
  | { call: 'draft_get'; id: string; format: 'full'; bcc?: 'presence'; editableText?: (payload: Record<string, unknown>) => string | null }
  | { call: 'draft_delete'; id: string }
  | { call: 'draft_send'; id: string }
  | { call: 'message_send'; raw: string; thread: string | null }
  | { call: 'sent_header'; id: string; expected: string }
  | { call: 'sent_find'; message_id: string };

// The two requests that read one attachment, each alone. `parts` is one
// message's parts in the `full` format, by their IDs, names, types, sizes and
// attachment IDs only; with `data`, the parts' own data too, for a file Gmail
// put inside its part. `attachment` is `messages.attachments.get`: one
// attachment of one message, by the attachment ID Gmail gave in an answer for
// that message. Both work under `gmail.readonly`, which every connection holds.
export type AttachmentCall =
  | { call: 'parts'; id: string; data: boolean }
  | { call: 'attachment'; message: string; id: string; size: number };
type GmailCall = MailCall | DraftCall | AttachmentCall;

// A message as the Mail tab reads it, with each attachment's part ID beside
// it: the lasting reference readAttachment takes. Null when Gmail gave none,
// or one over its bound; such a file can be named but not read.
export type AttachmentShown = AttachmentSeen & { part: string | null };
export type ReadingWithParts = Omit<Reading, 'attachments'> & { attachments: AttachmentShown[] };

// The reading of a whole message, with the part IDs the same walk finds.
function readingWithParts(payload: unknown): ReadingWithParts {
  const reading = readingOf(payload);
  const parts = attachmentPartsOf(payload);
  return { ...reading, attachments: reading.attachments.map((one, index) => ({ ...one, part: parts[index]?.part ?? null })) };
}

// The largest file read: 25 MB, the limit Gmail's help page gives for
// personal Gmail accounts ("For personal Gmail accounts, the limit is 25 MB").
// A proposal the owner decides with the rest of the attachment limits.
export const ATTACHMENT_FILE_LIMIT = 25 * 1024 * 1024;
// The longest one attachment's answer may take, start to end: a proposal,
// long enough for 25 MB to reach a phone on a slow line. Between any two
// chunks of it, the client's own wait applies, as to every request.
export const ATTACHMENT_WAIT_MS = 300_000;
// How many base64url letters, unpadded, `size` bytes are.
export function lettersFor(size: number): number {
  return Math.ceil((size * 4) / 3);
}

// The fields of a message's parts asked for to find its attachments, nested
// as deep as the walk goes. With `data`, the parts' data too.
function partFields(data: boolean): string {
  const own = `partId,filename,mimeType,body(attachmentId,size${data ? ',data' : ''})`;
  let fields = own;
  for (let depth = 1; depth < PART_WALK.depth; depth += 1) fields = `${own},parts(${fields})`;
  return `id,payload(${fields})`;
}

// A value as one part of an address's path, escaped, or null when it cannot
// be one: empty, a dot or two dots, which an address reads as a step and not
// a name, or text that cannot be escaped, such as half a surrogate pair.
function pathSegment(value: string): string | null {
  if (value === '' || value === '.' || value === '..') return null;
  try {
    return encodeURIComponent(value);
  } catch {
    return null;
  }
}

// The most labels one change adds or removes: Gmail's page on `modify` says
// "You can add up to 100 labels with each update", and the same of removing.
export const CHANGE_LABELS = 100;

export function methodOf(request: GmailCall) {
  if (request.call === 'draft_delete') return 'DELETE';
  if (request.call === 'draft_update') return 'PUT';
  return request.call === 'modify' || request.call === 'trash' || request.call === 'untrash' ||
    request.call === 'draft_create' || request.call === 'draft_send' || request.call === 'message_send' ? 'POST' : 'GET';
}

// The body of a request, as JSON, or null for one with none.
export function bodyOf(request: GmailCall): string | null {
  if (request.call === 'draft_create' || request.call === 'draft_update') {
    return JSON.stringify({ message: { raw: request.raw, ...(request.thread === null ? {} : { threadId: request.thread }) } });
  }
  // The draft's ID alone: a send carries no mail of its own.
  if (request.call === 'draft_send') return JSON.stringify({ id: request.id });
  if (request.call === 'message_send') {
    return JSON.stringify({ raw: request.raw, ...(request.thread === null ? {} : { threadId: request.thread }) });
  }
  return request.call === 'modify' ? JSON.stringify({ addLabelIds: request.add, removeLabelIds: request.remove }) : null;
}

// New claims use Gmail's draft header. The store uses the same alphabet and
// suffix for its constraint. Older claims can still search by their own ID.
export const GMAIL_MESSAGE_ID_LOCAL = 'A-Za-z0-9+=_.-';
export const GMAIL_MESSAGE_ID_SUFFIX = '@mail.gmail.com>';
export const GMAIL_MESSAGE_ID_MAX = 200;
export const GMAIL_MESSAGE_ID = new RegExp(`^<[${GMAIL_MESSAGE_ID_LOCAL}]{1,${GMAIL_MESSAGE_ID_MAX - GMAIL_MESSAGE_ID_SUFFIX.length - 1}}${GMAIL_MESSAGE_ID_SUFFIX.replaceAll('.', '\\.')}$`);
const LEGACY_MESSAGE_ID = /^<[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}@diligent\.invalid>$/;

type DraftIdentity = { id: string; version: string; thread: string | null };
type DraftWords = { to: string; cc: string; bcc: string; subject: string; text: string; can_send: boolean; can_edit: boolean };

// A conversation as one page of a place lists it: its ID, its own history ID
// (the change number that moves whenever it changes), and Gmail's snippet.
export type ListedThread = { id: string; history_id: string | null; snippet: string };

// One message of a conversation, by its headers: who, when and what about.
export type ThreadMessage = { id: string; labels: string[]; happened_at: number | null; snippet: string; from: string; reply_to?: string; to: string; cc: string; subject: string; date: string };

// A label as the mailbox's list names it. `shown` is false for a label the
// person hid from the label list in Gmail.
export type LabelSeen = { id: string; name: string; type: 'system' | 'user'; shown: boolean };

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
  | { kind: 'reply_parent'; thread: string; message_id: string; references: string; subject: string }
  | { kind: 'drafts'; drafts: DraftIdentity[]; complete: boolean }
  | ({ kind: 'draft_saved' | 'draft_version' } & DraftIdentity)
  | ({ kind: 'draft_raw'; raw: string } & DraftIdentity)
  | ({ kind: 'draft_words'; words: DraftWords; from: string; has_bcc: boolean; reply_attempt: string; in_reply_to: string; references: string } & DraftIdentity)
  // A draft by its headers: whether its To, Cc and Bcc hold anything, never
  // what they hold, and its Message-ID when that is of Gmail's form.
  | ({ kind: 'draft_headers'; has_to: boolean; has_cc: boolean; has_bcc: boolean; message_id: string | null;
      reply_proof?: { attempt: string; in_reply_to: string; references: string } } & DraftIdentity)
  | { kind: 'draft_refused' }
  | { kind: 'draft_deleted' }
  // What a send came to. `draft_sent` is a 200 that reads as the message:
  // Gmail took the mail. A refusal is one of the statuses Gmail's page on
  // errors lists, 400, 401, 403 or 429, with a body that reads as its error
  // naming that status: `rate_limited`, `domain_policy`, or `send_refused`
  // for one with no narrower name. A 404 that reads so is `gone`: the draft
  // is not there. `send_unknown` is everything else: no answer in the wait, a
  // redirect, a 5xx, any other status, a body that does not read. Whether
  // Gmail sent the mail is then not known, and nothing here sends again.
  | { kind: 'draft_sent' | 'message_sent'; id: string; thread: string | null }
  | { kind: 'sent_header'; agrees: boolean }
  | { kind: 'send_refused' }
  | { kind: 'send_unknown' }
  // The mails in Sent that carry the Message-ID asked for, as far as this
  // one page of the search gives them, and whether Gmail said there is more
  // to come. Only a page with no more to come says how many there are.
  | { kind: 'sent_found'; messages: Listed[]; more: boolean }
  | { kind: 'profile'; history_id: string }
  | { kind: 'list'; messages: Listed[]; next: string | null }
  | { kind: 'history'; messages: Added[]; changes: Changed[]; records: (string | null)[]; next: string | null; history_id: string }
  | { kind: 'message'; id: string; thread: string | null; labels: string[]; happened_at: number | null }
  | { kind: 'words'; id: string; words: MessageWords }
  | { kind: 'threads'; threads: ListedThread[]; next: string | null; estimate: number | null }
  | { kind: 'estimate'; estimate: number | null }
  | { kind: 'thread'; id: string; history_id: string | null; messages: ThreadMessage[] }
  | { kind: 'reading'; id: string; labels: string[]; happened_at: number | null; reading: ReadingWithParts }
  // A message's attachments by their parts, and one attachment's data as
  // base64url, held for the call that asked and kept by nobody.
  | { kind: 'parts'; id: string; attachments: AttachmentPart[] }
  // One attachment's data: its base64url letters, unpadded, as Gmail sends
  // them, `length` of them, read and checked as they pass and kept by nobody.
  | { kind: 'attachment_letters'; length: number; letters: ReadableStream<Uint8Array> }
  | { kind: 'labels'; labels: LabelSeen[] }
  | { kind: 'label'; id: string; threads: number | null; unread: number | null }
  | { kind: 'changes'; threads: string[]; labels: string[]; unplaced: boolean; next: string | null; history_id: string }
  // A change made: the conversation Gmail changed, and its change number now.
  | { kind: 'changed'; id: string; history_id: string | null }
  // A change Gmail answered 400: it would not make it, as for a label the
  // person has since deleted. Gmail's pages do not say which changes it
  // answers so; the app copes with any.
  | { kind: 'change_refused' }
  // A change whose answer inside a bundle was unclear: its Content-ID named
  // in more than one part, or a part naming it that could not be read or was
  // not an HTTP answer. Whether Gmail made it is not known, so it is not done.
  | { kind: 'change_unclear' }
  // A request of a bundle whose answer was too long to read: it can be asked
  // for alone.
  | { kind: 'ask_alone' }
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
  observe?(record: GoogleTally): Google;
  // The address of the sign-in page with these values, or null when this
  // program has no way to reach Google.
  signInPage(values: URLSearchParams): string | null;
  // Sends one form to the token address.
  token(form: Readonly<Record<string, string>>): Promise<TokenAnswer>;
  // Sends one request to Gmail with a short-lived sign-in. Only connections'
  // own code holds one to give.
  mail(bearer: string, request: GmailCall): Promise<MailAnswer>;
  // Sends up to BATCH_PARTS requests to Gmail in one bundle, and answers each,
  // in the order given.
  batch(bearer: string, requests: readonly MailCall[]): Promise<MailAnswer[]>;
};

// The fields of a good token answer that the callers use. No other is handed on.
const USED_FIELDS = ['access_token', 'token_type', 'expires_in', 'refresh_token', 'id_token', 'scope'] as const;

// The errors with which Google refuses a set-up, as the OAuth rules name them.
// `invalid_grant` alone refuses the sign-in. Any other failure changes nothing.
const SETUP_REFUSALS = new Set(['invalid_client', 'unauthorized_client']);

// The reasons Gmail gives, with 403, for a limit on how much may be asked, as
// its page on errors lists them.
const RATE_REASONS = new Set(['rateLimitExceeded', 'userRateLimitExceeded', 'dailyLimitExceeded']);

export const GOOGLE_CALLS = [
  'profile', 'list', 'history', 'notice', 'message', 'full', 'headers', 'threads', 'estimate', 'thread', 'body',
  'labels', 'label', 'changes', 'modify', 'trash', 'untrash', 'reply_parent', 'draft_create', 'draft_update',
  'draft_get', 'draft_delete', 'draft_send', 'message_send', 'sent_header', 'sent_find', 'drafts', 'batch', 'renewal', 'exchange',
] as const satisfies readonly (GmailCall['call'] | 'batch' | 'renewal' | 'exchange')[];
export const GOOGLE_TRANSPORTS = ['direct', 'bundle_envelope', 'bundle_part'] as const;
export const GOOGLE_OUTCOMES = ['ok', 'gone', 'expired_history', 'refused_page', 'quota_user', 'quota_other', 'policy', 'auth', 'other_4xx', '5xx', 'no_answer'] as const;
type CallKind = typeof GOOGLE_CALLS[number];
type Transport = typeof GOOGLE_TRANSPORTS[number];
type GoogleOutcome = typeof GOOGLE_OUTCOMES[number];
export type GoogleTally = (call: CallKind, transport: Transport, outcome: GoogleOutcome, status: number, size: number, parts: number) => void;
type SeeReply = (status: number, fields: Record<string, unknown> | null, size: number) => void;

function tallyReply(tally: GoogleTally | undefined, call: CallKind, transport: Transport, request?: GmailCall, parts = 0): SeeReply | undefined {
  if (tally === undefined) return undefined;
  return (status, fields, size) => {
    // Counting is watched from the side. Whatever fails in here, the request
    // it watched is answered exactly as it would have been: this matters most
    // for a send, whose outcome must be written whatever a count does.
    try {
      let outcome: GoogleOutcome = 'no_answer';
      if (status >= 200 && status < 300) {
        outcome = 'ok';
      } else if (status >= 400 && status < 500) {
        const reasons = reasonsOf(fields);
        if (reasons.includes('userRateLimitExceeded')) outcome = 'quota_user';
        else if (status === 429 || reasons.some((reason) => RATE_REASONS.has(reason))) outcome = 'quota_other';
        else if (status === 403 && reasons.includes('domainPolicy')) outcome = 'policy';
        else if (status === 401 || reasons.includes('insufficientPermissions') || reasons.includes('authError') ||
                 ((call === 'exchange' || call === 'renewal') && (fields?.error === 'invalid_grant' || fields?.error === 'invalid_client'))) outcome = 'auth';
        else {
          const kind = request === undefined ? null : mailAnswerOf(request, {
            kind: 'answer', status, fields, retry_after: null, over: false, text: null, type: '',
          }).kind;
          outcome = kind === 'gone' ? 'gone' : kind === 'too_old' ? 'expired_history' :
            kind === 'page_refused' ? 'refused_page' : 'other_4xx';
        }
      } else if (status >= 500 && status < 600) {
        outcome = '5xx';
      }
      tally(call, transport, outcome, status, size, parts);
    } catch {
      // Nothing is counted for this reply, and nothing else changes.
    }
  };
}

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

function validDraftRaw(raw: unknown): raw is string {
  return typeof raw === 'string' && raw.length <= DRAFT_RAW_LIMIT && raw.length % 4 !== 1 && /^[A-Za-z0-9_-]+$/.test(raw);
}

// The address of one request to Gmail, or null when it would not be on
// Gmail's own address. The query is written here and nowhere else.
export function gmailAddress(request: GmailCall): URL | null {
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
  } else if (request.call === 'threads' || request.call === 'estimate') {
    if (!areListLabels(request.labels) || !isQuery(request.q) || (request.call === 'threads' && !isSize(request.size, THREAD_PAGE_SIZE))) {
      return null;
    }
    path = 'threads';
    for (const label of request.labels) {
      query.append('labelIds', label);
    }
    if (request.q !== null) {
      query.set('q', request.q);
    }
    // Its default is not stated on the list's page, so it is always sent.
    query.set('includeSpamTrash', request.call === 'threads' && request.spam_trash ? 'true' : 'false');
    if (request.call === 'threads') {
      query.set('maxResults', String(request.size));
      query.set('fields', 'threads(id,historyId,snippet),nextPageToken,resultSizeEstimate');
    } else {
      query.set('maxResults', '1');
      query.set('fields', 'resultSizeEstimate');
    }
  } else if (request.call === 'thread') {
    if (!MESSAGE_ID.test(request.id)) {
      return null;
    }
    path = `threads/${encodeURIComponent(request.id)}`;
    query.set('format', 'metadata');
    for (const header of ['From', 'Reply-To', 'To', 'Cc', 'Subject', 'Date']) {
      query.append('metadataHeaders', header);
    }
    query.set('fields', 'id,historyId,messages(id,labelIds,internalDate,snippet,payload/headers)');
  } else if (request.call === 'body') {
    if (!MESSAGE_ID.test(request.id)) {
      return null;
    }
    path = `messages/${encodeURIComponent(request.id)}`;
    query.set('format', 'full');
    query.set('fields', 'id,labelIds,internalDate,payload');
  } else if (request.call === 'drafts') {
    path = 'drafts';
    query.set('maxResults', String(DRAFT_PAGE_SIZE));
    query.set('includeSpamTrash', 'false');
    query.set('fields', `${request.checkComplete ? 'nextPageToken,' : ''}drafts(id,message(id,threadId))`);
  } else if (request.call === 'draft_delete') {
    if (!MESSAGE_ID.test(request.id)) return null;
    path = `drafts/${encodeURIComponent(request.id)}`;
  } else if (request.call === 'draft_send') {
    // The metadata address, never the upload one: nothing is uploaded.
    if (!MESSAGE_ID.test(request.id)) return null;
    path = 'drafts/send';
    query.set('fields', 'id,threadId');
  } else if (request.call === 'message_send') {
    if (!validDraftRaw(request.raw) || (request.thread !== null && !MESSAGE_ID.test(request.thread))) return null;
    path = 'messages/send';
    query.set('fields', 'id,threadId');
  } else if (request.call === 'sent_find') {
    if (!GMAIL_MESSAGE_ID.test(request.message_id) && !LEGACY_MESSAGE_ID.test(request.message_id)) return null;
    path = 'messages';
    // The label keeps the draft's own copy, which carries the same
    // Message-ID, from counting as sent. A sent mail moved to Trash is still
    // a sent mail, so Trash is included.
    // Set the raw query value so URLSearchParams escapes literal + and =.
    query.set('q', `rfc822msgid:${request.message_id}`);
    query.append('labelIds', 'SENT');
    query.set('includeSpamTrash', 'true');
    // Two are asked for, so that more than one match can be told from one.
    // That is a most, not a promise: Gmail's token for a next page is asked
    // for too, and a page that carries one is not the whole of the search.
    query.set('maxResults', '2');
    // The estimate is asked for so an empty answer can be told from an object
    // that merely has no list. The page shows no sample of an empty answer.
    query.set('fields', 'messages(id,threadId),nextPageToken,resultSizeEstimate');
  } else if (request.call === 'draft_create' || request.call === 'draft_update' || request.call === 'draft_get') {
    if (request.call !== 'draft_create' && !MESSAGE_ID.test(request.id)) return null;
    if (request.call !== 'draft_get' && (
      !validDraftRaw(request.raw) ||
      (request.thread !== null && !MESSAGE_ID.test(request.thread))
    )) return null;
    path = request.call === 'draft_create' ? 'drafts' : `drafts/${encodeURIComponent(request.id)}`;
    if (request.call === 'draft_get') query.set('format', request.format);
    const format = request.call === 'draft_get' ? request.format : 'minimal';
    const fields = {
      full: 'id,message(id,threadId,payload)',
      metadata: 'id,message(id,threadId,payload/headers)',
      minimal: 'id,message(id,threadId)',
      raw: 'id,message(id,threadId,raw)',
    };
    query.set('fields', fields[format]);
  } else if (request.call === 'parts') {
    if (!MESSAGE_ID.test(request.id)) return null;
    path = `messages/${encodeURIComponent(request.id)}`;
    query.set('format', 'full');
    query.set('fields', partFields(request.data));
  } else if (request.call === 'attachment') {
    // The attachment ID is Gmail's own, from its answer for this message, and
    // Gmail gives it no form: it is sent back as one escaped part of the path.
    const id = request.id.length <= ATTACHMENT_ID_LIMIT ? pathSegment(request.id) : null;
    if (!MESSAGE_ID.test(request.message) || id === null) return null;
    path = `messages/${encodeURIComponent(request.message)}/attachments/${id}`;
    if (!Number.isSafeInteger(request.size) || request.size < 0 || request.size > ATTACHMENT_FILE_LIMIT) return null;
    // MessagePartBody's `data` alone, on one line: the answer is then
    // `{"data":"<letters>"}`, which the stream below reads as it comes.
    query.set('fields', 'data');
    query.set('prettyPrint', 'false');
  } else if (request.call === 'labels') {
    path = 'labels';
    query.set('fields', 'labels(id,name,type,labelListVisibility)');
  } else if (request.call === 'label') {
    if (!LABEL_ID.test(request.id)) {
      return null;
    }
    path = `labels/${encodeURIComponent(request.id)}`;
    query.set('fields', 'id,threadsTotal,threadsUnread');
  } else if (request.call === 'modify' || request.call === 'trash' || request.call === 'untrash') {
    if (!MESSAGE_ID.test(request.id)) {
      return null;
    }
    if (request.call === 'modify') {
      const labels = [...request.add, ...request.remove];
      if (labels.length === 0 || request.add.length > CHANGE_LABELS || request.remove.length > CHANGE_LABELS || !labels.every((label) => LABEL_ID.test(label))) {
        return null;
      }
    }
    path = `threads/${encodeURIComponent(request.id)}/${request.call}`;
    // A change answers with the whole conversation; only its ID and change number are asked for.
    query.set('fields', 'id,historyId');
  } else if (request.call === 'changes') {
    if (!HISTORY_ID.test(request.start)) {
      return null;
    }
    path = 'history';
    query.set('startHistoryId', request.start);
    for (const type of ['messageAdded', 'messageDeleted', 'labelAdded', 'labelRemoved']) {
      query.append('historyTypes', type);
    }
    query.set('maxResults', String(CHANGES_PAGE_SIZE));
    query.set('fields', 'history(messagesAdded(message(id,threadId)),messagesDeleted(message(id,threadId)),labelsAdded(message(id,threadId),labelIds),labelsRemoved(message(id,threadId),labelIds)),nextPageToken,historyId');
  } else {
    if (!MESSAGE_ID.test(request.id)) {
      return null;
    }
    path = `messages/${encodeURIComponent(request.id)}`;
    if (request.call === 'sent_header') {
      query.set('format', 'metadata');
      query.set('metadataHeaders', 'Message-ID');
      query.set('fields', 'id,payload/headers');
    } else if (request.call === 'notice') {
      query.set('format', 'metadata');
      query.set('metadataHeaders', 'Date');
      query.set('fields', 'id,threadId,labelIds,internalDate,payload/headers');
    } else if (request.call === 'message') {
      query.set('format', 'minimal');
      query.set('fields', 'id,threadId,labelIds,internalDate');
    } else if (request.call === 'full') {
      query.set('format', 'full');
      query.set('fields', 'id,payload');
    } else if (request.call === 'reply_parent') {
      query.set('format', 'metadata');
      for (const name of ['Message-ID', 'References', 'Subject']) query.append('metadataHeaders', name);
      query.set('fields', 'id,threadId,payload/headers');
    } else {
      query.set('format', 'metadata');
      query.append('metadataHeaders', 'From');
      query.append('metadataHeaders', 'Subject');
      query.set('fields', 'id,snippet,payload/headers');
    }
  }
  if ((request.call === 'list' || request.call === 'history' || request.call === 'threads' || request.call === 'changes') && request.page !== null) {
    if (!PAGE_TOKEN.test(request.page)) {
      return null;
    }
    query.set('pageToken', request.page);
  }
  const base = onGoogle(GMAIL_ADDRESS, [GMAIL_ADDRESS]);
  if (base === null) {
    return null;
  }
  const url = new URL(path, base);
  // The address is exactly the mailbox's address and the path written above:
  // nothing in a value moved it, dropped a part of it or added one.
  if (url.origin !== base.origin || url.pathname !== `${base.pathname}${path}`) {
    return null;
  }
  url.search = query.toString();
  return url;
}

export type Send = (request: Request) => Promise<Response>;

// What an answer whose body is over the limit reads as.
const OVER = Symbol('over the limit');

// Checks the bytes received before decoding each chunk. An agent's draft
// must also fit the limit after projection. When the wait runs out, the read stops.
async function readCapped(response: Response, limit: number, signal: AbortSignal, draftAgentView: boolean): Promise<string | typeof OVER> {
  if (response.body === null) {
    return '';
  }
  const reader = response.body.getReader();
  signal.addEventListener('abort', () => void reader.cancel().catch(() => undefined), { once: true });
  const decoder = new TextDecoder();
  const draft = draftAgentView ? new DraftAgentView(limit) : null;
  const responseLimit = draftAgentView ? AGENT_DRAFT_RESPONSE_LIMIT : limit;
  let done = false;
  let received = 0;
  let text = '';
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) {
        done = true;
        const tail = decoder.decode();
        if (draft === null) return text + tail;
        return draft.append(tail) ? draft.finish() : OVER;
      }
      received += chunk.value.byteLength;
      if (received > responseLimit) return OVER;
      const decoded = decoder.decode(chunk.value, { stream: true });
      if (draft === null) text += decoded;
      else if (!draft.append(decoded)) return OVER;
    }
  } finally {
    // The rest is let go without waiting for it to be.
    if (!done) void reader.cancel().catch(() => undefined);
  }
}

function isFields(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// What one request came to: Google's status, the wait it asked for if it gave
// one, and its answer's fields when the answer was JSON. `over` is an answer
// whose body was over the limit: its status and its wait are kept, and
// nothing of its body is parsed or kept, so its fields are null.
// `text` is the body as read, for a bundle's answer, which is not JSON, and
// `type` its Content-Type; for any other answer `text` is null.
type Asked =
  | { kind: 'answer'; status: number; retry_after: number | null; fields: Record<string, unknown> | null; over: boolean; text: string | null; type: string }
  | { kind: 'not_reachable' }
  | { kind: 'refused_address' };

// Sends one request and reads its answer, for every request the client makes.
// The request and the reading of its answer stop when the wait runs out. Once
// it has, the answer is not reachable, whatever was read: nothing read before
// or after the stop is parsed. A redirect is never followed, so nothing is sent
// to another address and nothing is attached to one.
async function askGoogle(send: Send, waitMs: number, limit: number, address: URL, init: { method: string; headers: Record<string, string>; body?: string }, read: 'json' | 'text' | 'agent_draft' = 'json', see?: SeeReply): Promise<Asked> {
  const signal = AbortSignal.timeout(waitMs);
  const ranOut = new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(new Error('The wait ran out.')), { once: true }));
  ranOut.catch(() => undefined);
  let response: Response;
  let sent = false;
  try {
    const request = new Request(address.href, { ...init, redirect: 'manual', signal });
    sent = true;
    response = await Promise.race([send(request), ranOut]);
  } catch {
    if (sent) see?.(0, null, 0);
    return { kind: 'not_reachable' };
  }
  if (response.status >= 300 && response.status < 400) {
    see?.(response.status, null, 0);
    // The answer is let go without waiting for it to be, so a body whose
    // cancel never settles cannot hold the call past its wait.
    void response.body?.cancel().catch(() => undefined);
    return { kind: 'refused_address' };
  }
  const text = await Promise.race([readCapped(response, limit, signal, read === 'agent_draft' && response.status === 200), ranOut]).catch(() => null);
  if (signal.aborted) {
    see?.(response.status, null, 0);
    return { kind: 'not_reachable' };
  }
  const over = text === OVER;
  const kept = text === null || over ? null : text;
  let fields: unknown = null;
  try {
    // A bundle's good answer is not JSON; its refusal may be, for its reasons.
    fields = kept === null || (read === 'text' && response.status === 200) ? null : JSON.parse(kept);
  } catch {
    fields = null;
  }
  see?.(response.status, isFields(fields) ? fields : null, over ? limit + 1 : kept?.length ?? 0);
  return {
    kind: 'answer',
    status: response.status,
    retry_after: waitOf(response.headers.get('retry-after')),
    fields: isFields(fields) ? fields : null,
    over,
    text: read === 'text' ? kept : null,
    type: response.headers.get('content-type') ?? '',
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
export const MESSAGE_ID = /^[A-Za-z0-9_-]{1,200}$/;
// A page token: printable, with no space, and not longer than this.
const PAGE_TOKEN = /^[\x21-\x7e]{1,512}$/;
export const PAGE_TOKEN_LIMIT = 512;
// A label ID: letters, digits, dashes and underscores, such as `INBOX`,
// `CATEGORY_PERSONAL` or `Label_12`, so that it is one part of an address.
export const LABEL_ID = /^[A-Za-z0-9_-]{1,100}$/;

function areListLabels(labels: readonly string[]): boolean {
  return labels.length <= LIST_LABELS && labels.every((label) => LABEL_ID.test(label));
}

// Search words: null for none, or text up to QUERY_LIMIT with no control
// character, as a parameter carries it.
function isQuery(q: string | null): boolean {
  return q === null || (q.length >= 1 && q.length <= QUERY_LIMIT && !/[\u0000-\u001f\u007f]/.test(q));
}

// A whole number that is not below zero, or null.
function countOf(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

// Gmail's internal date, in milliseconds since 1970, when it is of its form.
function internalOf(value: unknown): number | null {
  const at = typeof value === 'string' && /^[0-9]{1,16}$/.test(value) ? Number(value) : null;
  return at !== null && Number.isFinite(new Date(at).getTime()) ? at : null;
}

// A list of label IDs, each of its form, or null when it is not a list of names.
function labelsOf(value: unknown): string[] | null {
  const labels = value ?? [];
  return Array.isArray(labels) && labels.every((label) => typeof label === 'string') ? (labels as string[]).filter((label) => LABEL_ID.test(label)) : null;
}

// Gmail's snippet, with the entities it writes decoded, cut at SNIPPET_LIMIT.
function snippetOf(value: unknown): string {
  return typeof value === 'string' ? cutText(decodeEntities(value), SNIPPET_LIMIT) : '';
}

// One entry of a list or of the history, or null for an entry whose message
// ID is not of its form. Such an entry is passed over, and the rest of the
// page is used, so one entry can never hold a pass back.
function listedOf(value: unknown): Listed | null {
  if (!isFields(value) || typeof value.id !== 'string' || !MESSAGE_ID.test(value.id)) {
    return null;
  }
  return { id: value.id, thread: isProviderId(value.threadId) ? value.threadId : null };
}

// One entry of a Sent search, used as send evidence: Gmail's list page
// documents each message entry with string `id` and `threadId` fields, so
// both must be strings of Gmail's ID form, or the search does not read.
function sentEntryOf(value: unknown): Listed | null {
  if (!isFields(value) || typeof value.id !== 'string' || !MESSAGE_ID.test(value.id)) return null;
  if (typeof value.threadId !== 'string' || !MESSAGE_ID.test(value.threadId)) return null;
  return { id: value.id, thread: value.threadId };
}

function nextOf(value: unknown): string | null | undefined {
  if (value === undefined) {
    return null;
  }
  return typeof value === 'string' && PAGE_TOKEN.test(value) ? value : undefined;
}

function draftMessageId(headers: unknown): string | null {
  const id = headerOf(headers, 'message-id').trim();
  return GMAIL_MESSAGE_ID.test(id) ? id : null;
}

// The named fields of a good answer to a request to Gmail, each checked for
// its form, or null when any is missing or not of its form. Nothing else of
// Gmail's answer is handed on.
function goodMailAnswer(request: Exclude<GmailCall, { call: 'draft_send' | 'message_send' }>, fields: Record<string, unknown>): MailAnswer | null {
  if (request.call === 'parts') {
    return fields.id === request.id && isFields(fields.payload) ? { kind: 'parts', id: request.id, attachments: attachmentPartsOf(fields.payload) } : null;
  }
  if (request.call === 'sent_header') {
    if (fields.id !== request.id || !isFields(fields.payload)) return null;
    const id = headerOf(fields.payload.headers, 'message-id').trim();
    return id === '' ? null : { kind: 'sent_header', agrees: id === request.expected };
  }
  if (request.call === 'drafts') {
    const entries = fields.drafts ?? [];
    if (!Array.isArray(entries) || entries.length > DRAFT_PAGE_SIZE) return null;
    const drafts: DraftIdentity[] = [];
    for (const entry of entries) {
      if (!isFields(entry) || typeof entry.id !== 'string' || !MESSAGE_ID.test(entry.id)) continue;
      const message = listedOf(entry.message);
      if (message !== null && message.thread !== null) drafts.push({ id: entry.id, version: message.id, thread: message.thread });
    }
    return { kind: 'drafts', drafts, complete: request.checkComplete === true && fields.nextPageToken === undefined && drafts.length === entries.length &&
      new Set(drafts.map(({ id }) => id)).size === drafts.length };
  }
  if (request.call === 'draft_create' || request.call === 'draft_update' || request.call === 'draft_get') {
    const { id, message } = fields;
    if (typeof id !== 'string' || !MESSAGE_ID.test(id) || (request.call !== 'draft_create' && request.id !== id) ||
      !isFields(message) || typeof message.id !== 'string' || !MESSAGE_ID.test(message.id)) return null;
    const identity = { id, version: message.id, thread: typeof message.threadId === 'string' && MESSAGE_ID.test(message.threadId) ? message.threadId : null };
    if (request.call !== 'draft_get') return { kind: 'draft_saved', ...identity };
    if (request.format === 'minimal') return { kind: 'draft_version', ...identity };
    if (request.format === 'raw') {
      if (typeof message.raw !== 'string') return null;
      const raw = message.raw.replace(/={1,2}$/, '');
      if (raw.length > DRAFT_RAW_LIMIT) return { kind: 'too_large' };
      if (raw !== message.raw && (message.raw.length % 4 !== 0 || raw.length % 4 === 0)) return null;
      return validDraftRaw(raw) ? { kind: 'draft_raw', ...identity, raw } : null;
    }
    if (!isFields(message.payload)) return null;
    const { headers } = message.payload;
    if (request.format === 'metadata') {
      if (!Array.isArray(headers)) return null;
      // A guarded reply send also needs the attempt and exact parent headers.
      const reply_proof = request.reply_proof ? {
        attempt: headerOf(headers, 'x-diligent-reply-attempt'),
        in_reply_to: headerOf(headers, 'in-reply-to'), references: headerOf(headers, 'references'),
      } : undefined;
      return { kind: 'draft_headers', ...identity, has_to: anyHeader(headers, 'to'), has_cc: anyHeader(headers, 'cc'), has_bcc: anyHeader(headers, 'bcc'), message_id: draftMessageId(headers),
        ...(reply_proof === undefined ? {} : { reply_proof }) };
    }
    const editable = request.editableText?.(message.payload) ?? null;
    return {
      kind: 'draft_words', ...identity, has_bcc: Array.isArray(headers) && anyHeader(headers, 'bcc'),
      from: headerOf(headers, 'from'), reply_attempt: headerOf(headers, 'x-diligent-reply-attempt'),
      in_reply_to: headerOf(headers, 'in-reply-to'), references: headerOf(headers, 'references'),
      words: {
        to: headerOf(headers, 'to'), cc: headerOf(headers, 'cc'), bcc: request.bcc === 'presence' ? '' : headerOf(headers, 'bcc'),
        subject: subjectText(headerOf(headers, 'subject')), text: editable ?? readingOf(message.payload).text,
        can_send: draftMessageId(headers) !== null, can_edit: editable !== null,
      },
    };
  }
  if (request.call === 'sent_find') {
    // Gmail's list page shows a successful response as
    // `{ "messages": [ { object (Message) } ], "nextPageToken": string, "resultSizeEstimate": integer }`,
    // `messages` as "List of messages.", and `resultSizeEstimate` as
    // "Estimated total number of results.", an integer. The page shows no
    // sample of an empty answer. A whole empty result is `resultSizeEstimate`
    // the number 0, no `nextPageToken`, and either no `messages` member or
    // `messages: []`. A result that lists messages is read from that list,
    // whatever the estimate says. An object with no estimate, an estimate
    // above 0 and no messages, an empty object, and an object with an `error`
    // member are not that result. A `nextPageToken`, an empty string
    // included, is a continuation, so the result is not whole. A list that is
    // `null` or anything but a list, a token that is not text, and an entry
    // without valid string `id` and `threadId` fields do not read either.
    if ('error' in fields) return null;
    const token = fields.nextPageToken;
    const continued = token !== undefined;
    if (continued && typeof token !== 'string') return null;
    const raw = fields.messages;
    // No list. A continuation is a page with more to come. Estimate 0 and no
    // continuation is the whole empty result. Anything else is no evidence.
    if (raw === undefined) {
      if (continued) return { kind: 'sent_found', messages: [], more: true };
      if (fields.resultSizeEstimate === 0) return { kind: 'sent_found', messages: [], more: false };
      return null;
    }
    if (!Array.isArray(raw)) return null;
    // An empty list is the whole empty result only with that same estimate,
    // and only when nothing says a further page exists.
    if (raw.length === 0 && !continued) {
      if (fields.resultSizeEstimate === 0) return { kind: 'sent_found', messages: [], more: false };
      return null;
    }
    const messages = raw.map(sentEntryOf);
    return messages.every((message) => message !== null) ? { kind: 'sent_found', messages, more: continued } : null;
  }
  if (request.call === 'reply_parent') {
    if (fields.id !== request.id || typeof fields.threadId !== 'string' || !MESSAGE_ID.test(fields.threadId) || !isFields(fields.payload)) return null;
    const { headers } = fields.payload;
    return { kind: 'reply_parent', thread: fields.threadId, message_id: headerOf(headers, 'message-id'), references: headerOf(headers, 'references'), subject: subjectText(headerOf(headers, 'subject')) };
  }
  if (request.call === 'profile') {
    return typeof fields.historyId === 'string' && HISTORY_ID.test(fields.historyId) ? { kind: 'profile', history_id: fields.historyId } : null;
  }
  if (request.call === 'modify' || request.call === 'trash' || request.call === 'untrash') {
    // Of the conversation Gmail gives back, its ID must be the one changed;
    // its change number is handed on when it is of its form.
    return fields.id === request.id ? { kind: 'changed', id: request.id, history_id: typeof fields.historyId === 'string' && HISTORY_ID.test(fields.historyId) ? fields.historyId : null } : null;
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
  if (request.call === 'threads' || request.call === 'estimate') {
    const estimate = countOf(fields.resultSizeEstimate);
    if (request.call === 'estimate') {
      return { kind: 'estimate', estimate };
    }
    const raw = fields.threads ?? [];
    const next = nextOf(fields.nextPageToken);
    if (!Array.isArray(raw) || next === undefined) {
      return null;
    }
    // An entry whose ID is not of its form is passed over, and the rest used.
    const threads = raw
      .filter((entry: unknown) => isFields(entry) && typeof entry.id === 'string' && MESSAGE_ID.test(entry.id))
      .map((entry: Record<string, unknown>) => ({
        id: entry.id as string,
        history_id: typeof entry.historyId === 'string' && HISTORY_ID.test(entry.historyId) ? entry.historyId : null,
        snippet: snippetOf(entry.snippet),
      }));
    return { kind: 'threads', threads, next, estimate };
  }
  if (request.call === 'thread') {
    const raw = fields.messages ?? [];
    if (fields.id !== request.id || !Array.isArray(raw)) {
      return null;
    }
    const messages: ThreadMessage[] = [];
    for (const entry of raw) {
      // A message whose ID is not of its form is passed over.
      if (!isFields(entry) || typeof entry.id !== 'string' || !MESSAGE_ID.test(entry.id)) {
        continue;
      }
      const headers = isFields(entry.payload) ? entry.payload.headers : undefined;
      // Google's page on formats says `metadata` "Returns only email message
      // ID, labels, and email headers", so the internal date is not promised:
      // when it is not there, the Date header gives the time, as the mail
      // check's does, and with neither the time is none.
      const reply_to = cutText(headerOf(headers, 'reply-to'), READING_LIMITS.header);
      messages.push({ id: entry.id, labels: labelsOf(entry.labelIds) ?? [], happened_at: internalOf(entry.internalDate) ?? dateHeaderOf(entry.payload), snippet: snippetOf(entry.snippet), ...headersSeen(headers), ...(reply_to === '' ? {} : { reply_to }) });
    }
    return { kind: 'thread', id: request.id, history_id: typeof fields.historyId === 'string' && HISTORY_ID.test(fields.historyId) ? fields.historyId : null, messages };
  }
  if (request.call === 'body') {
    const labels = labelsOf(fields.labelIds);
    if (fields.id !== request.id || labels === null) {
      return null;
    }
    return { kind: 'reading', id: request.id, labels, happened_at: internalOf(fields.internalDate), reading: readingWithParts(fields.payload) };
  }
  if (request.call === 'labels') {
    const raw = fields.labels ?? [];
    if (!Array.isArray(raw)) {
      return null;
    }
    const labels: LabelSeen[] = [];
    for (const entry of raw) {
      // No page states how long a name may be, so none is dropped for its
      // length: it is cut at LABEL_NAME_LIMIT (a proposal).
      if (isFields(entry) && typeof entry.id === 'string' && LABEL_ID.test(entry.id) && typeof entry.name === 'string' && entry.name !== '') {
        labels.push({ id: entry.id, name: cutText(entry.name, LABEL_NAME_LIMIT), type: entry.type === 'user' ? 'user' : 'system', shown: entry.labelListVisibility !== 'labelHide' });
      }
    }
    return { kind: 'labels', labels };
  }
  if (request.call === 'label') {
    return fields.id === request.id ? { kind: 'label', id: request.id, threads: countOf(fields.threadsTotal), unread: countOf(fields.threadsUnread) } : null;
  }
  if (request.call === 'changes') {
    const records = fields.history ?? [];
    const next = nextOf(fields.nextPageToken);
    if (!Array.isArray(records) || next === undefined || typeof fields.historyId !== 'string' || !HISTORY_ID.test(fields.historyId)) {
      return null;
    }
    const threads = new Set<string>();
    const labels = new Set<string>();
    let unplaced = false;
    for (const record of records) {
      if (!isFields(record)) {
        return null;
      }
      for (const list of [record.messagesAdded, record.messagesDeleted, record.labelsAdded, record.labelsRemoved]) {
        for (const entry of Array.isArray(list) ? list : []) {
          const message = isFields(entry) ? entry.message : undefined;
          // Gmail's page says such messages "typically" carry only an ID and
          // a thread's ID: a change whose thread is missing cannot be placed.
          if (isFields(message) && typeof message.threadId === 'string' && MESSAGE_ID.test(message.threadId)) {
            threads.add(message.threadId);
          } else {
            unplaced = true;
          }
          for (const label of (isFields(entry) ? labelsOf(entry.labelIds) : null) ?? []) {
            labels.add(label);
          }
        }
      }
    }
    return { kind: 'changes', threads: [...threads], labels: [...labels], unplaced, next, history_id: fields.historyId };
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

// Whether any header of one name holds anything: a draft made elsewhere may
// carry a name more than once, in any case.
function anyHeader(headers: readonly unknown[], name: string): boolean {
  return headers.some((header) => isFields(header) && typeof header.name === 'string' && header.name.toLowerCase() === name && typeof header.value === 'string' && header.value.trim() !== '');
}

// The statuses Gmail's page on errors lists as a request it did not carry
// out, apart from 404, which says the draft is not there.
const SEND_REFUSALS = new Set([400, 401, 403, 429]);

// What Gmail's answer to a send means. Only a 200 that reads as the message
// says Gmail took the mail. Only a listed status whose body reads as Gmail's
// own error, naming that same status, says Gmail refused this request or did
// not find the draft. Anything else leaves the outcome unknown: it is never
// read as not sent.
function sendAnswerOf(asked: Asked, copy: boolean): MailAnswer {
  if (asked.kind !== 'answer') {
    return { kind: 'send_unknown' };
  }
  const { status, fields } = asked;
  if (status === 200) {
    const id = fields?.id;
    if (asked.over || typeof id !== 'string' || !MESSAGE_ID.test(id)) {
      return { kind: 'send_unknown' };
    }
    return { kind: copy ? 'message_sent' : 'draft_sent', id, thread: typeof fields?.threadId === 'string' && MESSAGE_ID.test(fields.threadId) ? fields.threadId : null };
  }
  const error = fields?.error;
  if ((!SEND_REFUSALS.has(status) && status !== 404) || !isFields(error) || error.code !== status) {
    return { kind: 'send_unknown' };
  }
  const reasons = reasonsOf(fields);
  if (status === 429 || (status === 403 && reasons.some((reason) => RATE_REASONS.has(reason)))) {
    return { kind: 'rate_limited', wait_seconds: asked.retry_after };
  }
  if (status === 403 && reasons.includes('domainPolicy')) {
    return { kind: 'domain_policy' };
  }
  return status === 404 ? { kind: copy ? 'send_unknown' : 'gone' } : { kind: 'send_refused' };
}

// The reasons a refusal from Gmail gives, as its page on errors shows them.
function reasonsOf(fields: Record<string, unknown> | null): string[] {
  const error = fields?.error;
  const errors = isFields(error) && Array.isArray(error.errors) ? error.errors : [];
  return errors.map((entry: unknown) => (isFields(entry) && typeof entry.reason === 'string' ? entry.reason : '')).filter((reason) => reason !== '');
}

// What Gmail's answer means, from its page on errors and nothing guessed.
function mailAnswerOf(request: GmailCall, asked: Asked): MailAnswer {
  if (request.call === 'draft_send' || request.call === 'message_send') {
    return sendAnswerOf(asked, request.call === 'message_send');
  }
  if (asked.kind !== 'answer') {
    return { kind: asked.kind };
  }
  const { status, fields } = asked;
  if (request.call === 'draft_delete' && (status === 204 || (status === 200 && fields !== null && Object.keys(fields).length === 0))) {
    return { kind: 'draft_deleted' };
  }
  if (status === 200) {
    if (asked.over) {
      // A good answer with one message in the `full` format can be too large
      // to read, and so can a page of a list or of the history, which can be
      // asked for smaller. Any other good answer over its limit is not reachable.
      if (request.call === 'full' || request.call === 'body' || request.call === 'parts' || (request.call === 'draft_get' && (request.format === 'full' || request.format === 'raw'))) {
        return { kind: 'too_large' };
      }
      return request.call === 'list' || request.call === 'history' || request.call === 'threads' || request.call === 'changes' ? { kind: 'too_large_page' } : { kind: 'not_reachable' };
    }
    return (fields === null ? null : goodMailAnswer(request, fields)) ?? { kind: 'not_reachable' };
  }
  // A prepared creation can be tried again only on a definite refusal.
  // Require Gmail's own matching error before using a status for that.
  if (request.call === 'draft_create' && request.prepared && (asked.over || !isFields(fields?.error) || fields.error.code !== status)) {
    return { kind: 'not_reachable' };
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
  if (
    status === 404 &&
    (request.call === 'notice' ||
      request.call === 'message' ||
      request.call === 'full' ||
      request.call === 'headers' ||
      request.call === 'thread' ||
      request.call === 'body' ||
      request.call === 'label' ||
      request.call === 'modify' ||
      request.call === 'trash' ||
      request.call === 'untrash' ||
      request.call === 'reply_parent' ||
      request.call === 'draft_get' ||
      request.call === 'draft_delete' ||
      request.call === 'draft_update' ||
      request.call === 'parts' ||
      request.call === 'attachment')
  ) {
    return { kind: 'gone' };
  }
  // Gmail's page on errors does not say how it refuses an attachment ID it no
  // longer knows; a 400 for one is read as the attachment not there.
  if (status === 400 && request.call === 'attachment') return { kind: 'gone' };
  if (status === 404 && (request.call === 'history' || request.call === 'changes')) {
    return { kind: 'too_old' };
  }
  if (status === 400 && (request.call === 'draft_create' || request.call === 'draft_update')) return { kind: 'draft_refused' };
  if (status === 400 && (request.call === 'modify' || request.call === 'trash' || request.call === 'untrash')) {
    return { kind: 'change_refused' };
  }
  if (status === 400 && (request.call === 'list' || request.call === 'history' || request.call === 'threads' || request.call === 'changes') && request.page !== null) {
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

// The most of Gmail's answer to one request that is read.
function limitOf(request: GmailCall): number {
  if (request.call === 'parts') return request.data ? GMAIL_BODY_LIMIT : GMAIL_THREAD_LIMIT;
  if (request.call === 'full') {
    return GMAIL_FULL_LIMIT;
  }
  if (request.call === 'body' || (request.call === 'draft_get' && (request.format === 'full' || request.format === 'raw'))) {
    return GMAIL_BODY_LIMIT;
  }
  return request.call === 'thread' || request.call === 'changes' ? GMAIL_THREAD_LIMIT : GMAIL_ANSWER_LIMIT;
}

// A boundary as RFC 2046 allows one, which a bundle's answer names.
const BOUNDARY = /^[A-Za-z0-9'()+_,./:=?-][A-Za-z0-9'()+_,./:=? -]{0,68}[A-Za-z0-9'()+_,./:=?-]$/;

// The boundary a bundle's answer names in its Content-Type, or null.
export function boundaryOf(type: string): string | null {
  if (!/^\s*multipart\/mixed\s*;/i.test(type)) {
    return null;
  }
  const match = /;\s*boundary\s*=\s*(?:"([^"]+)"|([^;\s]+))/i.exec(type);
  const boundary = match === null ? null : (match[1] ?? match[2] ?? null);
  return boundary !== null && BOUNDARY.test(boundary) ? boundary : null;
}

// One answer inside a bundle: its status, the wait it asked for and its body.
// UNCLEAR when the answer for that request cannot be told for certain.
type Inner = { status: number; retry_after: number | null; body: string };
export const UNCLEAR = 'unclear';

// The text before the first blank line and the text after it.
function splitAtBlankLine(text: string): [string, string] | null {
  const match = /\r?\n\r?\n/.exec(text);
  return match === null ? null : [text.slice(0, match.index), text.slice(match.index + match[0].length)];
}

// The answers inside a bundle's answer, by the number of the request each
// answers. Gmail's page on bundles says each part "is the response to one of
// the requests in the batched request, in the same order", and that a part
// whose request had a Content-ID has "a matching Content-ID header, with the
// original value preceded by the string response-". Each request carries one,
// and an answer is matched to its request by it alone. Which requests each
// part names is found first, from the raw part, before anything else of it is
// read: every Content-ID that can be read in its head, which is all of it up
// to its first blank line, or all of it when it has none. A request is clear
// only when exactly one part names it, that part names no other, and it then
// reads whole: `application/http`, a blank line after its own headers, and a
// status line. Every other request a part names is UNCLEAR, whatever any part
// says: no part of an ambiguous answer is taken for it. A part that names no
// request changes nothing for the others, and a request no part names has no
// answer.
export function answersInBundle(text: string, boundary: string, parts: number): Map<number, Inner | typeof UNCLEAR> {
  const raw: { piece: string; named: number[] }[] = [];
  const count = new Map<number, number>();
  for (const piece of text.split(`--${boundary}`).slice(1)) {
    if (piece.startsWith('--')) {
      break;
    }
    const part = piece.replace(/^\r?\n/, '');
    const blank = /\r?\n\r?\n/.exec(part);
    const head = blank === null ? part : part.slice(0, blank.index);
    const named = [...new Set(Array.from(head.matchAll(/^content-id:[ \t]*<response-p([0-9]{1,3})>[ \t]*$/gim), (match) => Number(match[1])).filter((index) => index < parts))];
    for (const index of named) {
      count.set(index, (count.get(index) ?? 0) + 1);
    }
    raw.push({ piece: part, named });
  }
  const found = new Map<number, Inner | typeof UNCLEAR>();
  for (const { piece, named } of raw) {
    for (const index of named) {
      found.set(index, UNCLEAR);
    }
    if (named.length !== 1 || count.get(named[0]!) !== 1) {
      continue;
    }
    const index = named[0]!;
    const outer = splitAtBlankLine(piece);
    if (outer === null || !/^content-type:[ \t]*application\/http[ \t]*(?:;[^\r\n]*)?$/im.test(outer[0])) {
      continue;
    }
    const inner = splitAtBlankLine(outer[1]);
    const status = inner === null ? null : /^HTTP\/[0-9.]{1,3} ([0-9]{3})\b/.exec(inner[0]);
    if (inner === null || status === null) {
      continue;
    }
    const wait = /^retry-after:[ \t]*(.{1,100}?)[ \t]*$/im.exec(inner[0]);
    found.set(index, { status: Number(status[1]), retry_after: waitOf(wait === null ? null : wait[1]!), body: inner[1].replace(/\r?\n$/, '') });
  }
  return found;
}

// What a bundle's own refusal means for every request it carried: a limit
// on how much may be asked, an organisation's policy, or not reachable. A
// status that would mean something of one request, such as 404, means
// nothing here.
function bundleRefusal(asked: Extract<Asked, { kind: 'answer' }>): MailAnswer {
  const reasons = reasonsOf(asked.fields);
  if (asked.status === 429 || (asked.status === 403 && reasons.some((reason) => RATE_REASONS.has(reason)))) {
    return { kind: 'rate_limited', wait_seconds: asked.retry_after };
  }
  return asked.status === 403 && reasons.includes('domainPolicy') ? { kind: 'domain_policy' } : { kind: 'not_reachable' };
}

// Sends requests in one bundle to BATCH_ADDRESS and answers each, in order. A
// request whose address would not be on Gmail's is not put in the bundle and
// is `refused_address`. Each request inside carries only the path of its
// address, as Gmail's page says, and the bundle's one Authorization, which
// the page says "applies to all of the individual calls". Each answer inside
// is read as an answer to that request alone, with that request's own size
// limit. A bundle whose answer is over BATCH_LIMIT is not read: each of its
// requests is `ask_alone`.
async function sendBundle(send: Send, waitMs: number, bearer: string, requests: readonly MailCall[], tally?: GoogleTally): Promise<MailAnswer[]> {
  const answers: (MailAnswer | null)[] = requests.map(() => null);
  if (requests.length > BATCH_PARTS) {
    return requests.map(() => ({ kind: 'refused_address' }));
  }
  const boundary = `diligent-${Array.from(crypto.getRandomValues(new Uint8Array(12)), (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
  let body = '';
  requests.forEach((request, index) => {
    const address = gmailAddress(request);
    if (address === null) {
      answers[index] = { kind: 'refused_address' };
      return;
    }
    // A change is a POST; `modify` carries its labels as JSON.
    const json = bodyOf(request);
    const inner = json === null ? '\r\n' : `Content-Type: application/json\r\n\r\n${json}\r\n`;
    body += `--${boundary}\r\nContent-Type: application/http\r\nContent-ID: <p${index}>\r\n\r\n${methodOf(request)} ${address.pathname}${address.search} HTTP/1.1\r\n${inner}`;
  });
  const waiting = answers.flatMap((answer, index) => (answer === null ? [index] : []));
  if (waiting.length === 0) {
    return answers as MailAnswer[];
  }
  const address = onGoogle(BATCH_ADDRESS, [BATCH_ADDRESS]);
  const asked: Asked =
    address === null
      ? { kind: 'refused_address' }
      : await askGoogle(
          send,
          waitMs,
          BATCH_LIMIT,
          address,
          { method: 'POST', headers: { authorization: `Bearer ${bearer}`, 'content-type': `multipart/mixed; boundary=${boundary}`, accept: 'multipart/mixed' }, body: `${body}--${boundary}--\r\n` },
          'text',
          tallyReply(tally, 'batch', 'bundle_envelope', undefined, waiting.length),
        );
  let each: (index: number) => MailAnswer;
  const seePart = (index: number, status: number, fields: Record<string, unknown> | null = null) => {
    const request = requests[index]!;
    tallyReply(tally, request.call, 'bundle_part', request)?.(status, fields, 0);
  };
  const noPart = (answer: MailAnswer) => (index: number): MailAnswer => {
    if (address !== null) seePart(index, 0);
    return answer;
  };
  if (asked.kind !== 'answer') {
    each = noPart({ kind: asked.kind });
  } else if (asked.status !== 200) {
    each = noPart(bundleRefusal(asked));
  } else if (asked.over) {
    each = noPart({ kind: 'ask_alone' });
  } else {
    const named = boundaryOf(asked.type);
    const inside = named === null || asked.text === null ? new Map<number, Inner | typeof UNCLEAR>() : answersInBundle(asked.text, named, requests.length);
    each = (index) => {
      const inner = inside.get(index);
      const request = requests[index]!;
      if (inner === undefined) {
        seePart(index, 0);
        return { kind: 'not_reachable' };
      }
      // An unclear answer: a read is not reachable, and read again later; a
      // change is not done, with its own reason.
      if (inner === UNCLEAR) {
        seePart(index, 0);
        return request.call === 'modify' || request.call === 'trash' || request.call === 'untrash' ? { kind: 'change_unclear' } : { kind: 'not_reachable' };
      }
      // A character is at most three bytes here, so a body that short is under
      // its limit without counting its bytes.
      const limit = limitOf(request);
      const over = inner.body.length * 3 > limit && new TextEncoder().encode(inner.body).byteLength > limit;
      let fields: unknown = null;
      try {
        fields = over ? null : JSON.parse(inner.body);
      } catch {
        fields = null;
      }
      const checked = isFields(fields) ? fields : null;
      seePart(index, inner.status, checked);
      return mailAnswerOf(request, { kind: 'answer', status: inner.status, retry_after: inner.retry_after, fields: checked, over, text: null, type: '' });
    };
  }
  for (const index of waiting) {
    answers[index] = each(index);
  }
  return answers as MailAnswer[];
}

// Google, as a real install reaches it. `send` is how a request is sent. It has
// no default: only the real entry file hands it the runtime's own fetch, and a
// test hands it a function that records and never sends. `waitMs` is how long
// one request may take; a test may give a shorter wait.
export function googleSignIn(send: Send, waitMs: number = REQUEST_WAIT_MS): Google {
  return googleClient(send, waitMs);
}

function googleClient(send: Send, waitMs: number, tally?: GoogleTally): Google {
  return {
    observe: (record) => googleClient(send, waitMs, record),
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
      }, 'json', tallyReply(tally, form.grant_type === 'refresh_token' ? 'renewal' : 'exchange', 'direct'));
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
      if (request.call === 'attachment') return openLetters(send, waitMs, bearer, request, address);
      const json = bodyOf(request);
      const read = request.call === 'draft_get' && request.format === 'full' && request.bcc === 'presence' ? 'agent_draft' : 'json';
      const asked = await askGoogle(send, waitMs, limitOf(request), address, {
        method: methodOf(request),
        headers: { authorization: `Bearer ${bearer}`, accept: 'application/json', ...(json === null ? {} : { 'content-type': 'application/json' }) },
        ...(json === null ? {} : { body: json }),
      // The attachment reads are not among the calls the trial tallies count:
      // adding them is the host contract's to do, with its list of calls.
      }, read, request.call === 'parts' ? undefined : tallyReply(tally, request.call, 'direct', request));
      return mailAnswerOf(request, asked);
    },
    batch: (bearer, requests) => sendBundle(send, waitMs, bearer, requests, tally),
  };
}

// What Gmail's answer to one attachment request must look like whole:
// `{"data":"` and the letters and `"}`, with JSON's white space allowed around
// the punctuation. Anything else, `data` missing, null, a number or an object,
// another field beside it, an escape inside the string, does not read.
const LETTERS_HEAD = /^\s*\{\s*"data"\s*:\s*"/;
const LETTERS_HEAD_LIMIT = 64;
const LETTERS_TAIL = /^\s*\}\s*$/;
const LETTERS_TAIL_LIMIT = 64;
const LETTERS_RUN = /^([A-Za-z0-9_-]*)(=*)$/;

// Asks Gmail for one attachment and, on a good answer, hands on its letters
// as a stream that reads Gmail's answer only as it is read itself. The request
// is made as askGoogle makes one: Gmail's own address only, the sign-in in
// its header, a redirect refused and not followed, the client's wait for the
// answer to begin. Any other answer is read as askGoogle reads it, capped, by
// its status. A good answer is never read whole: see lettersOf.
async function openLetters(send: Send, waitMs: number, bearer: string, request: Extract<AttachmentCall, { call: 'attachment' }>, address: URL): Promise<MailAnswer> {
  const control = new AbortController();
  const whole = setTimeout(() => control.abort(), ATTACHMENT_WAIT_MS);
  const first = setTimeout(() => control.abort(), waitMs);
  const stop = () => {
    clearTimeout(whole);
    clearTimeout(first);
  };
  const ranOut = new Promise<never>((_, reject) => control.signal.addEventListener('abort', () => reject(new Error('The wait ran out.')), { once: true }));
  ranOut.catch(() => undefined);
  let response: Response;
  try {
    const asked = new Request(address.href, { method: 'GET', headers: { authorization: `Bearer ${bearer}`, accept: 'application/json' }, redirect: 'manual', signal: control.signal });
    response = await Promise.race([send(asked), ranOut]);
  } catch {
    stop();
    return { kind: 'not_reachable' };
  }
  if (response.status >= 300 && response.status < 400) {
    stop();
    void response.body?.cancel().catch(() => undefined);
    return { kind: 'refused_address' };
  }
  if (response.status !== 200 || response.body === null) {
    const text = await Promise.race([readCapped(response, GMAIL_ANSWER_LIMIT, control.signal, false), ranOut]).catch(() => null);
    stop();
    if (control.signal.aborted || response.status === 200) return { kind: 'not_reachable' };
    let fields: unknown = null;
    try {
      fields = typeof text === 'string' ? JSON.parse(text) : null;
    } catch {
      fields = null;
    }
    return mailAnswerOf(request, {
      kind: 'answer', status: response.status, retry_after: waitOf(response.headers.get('retry-after')),
      fields: isFields(fields) ? fields : null, over: text === OVER, text: null, type: response.headers.get('content-type') ?? '',
    });
  }
  clearTimeout(first);
  return { kind: 'attachment_letters', length: lettersFor(request.size), letters: lettersOf(response.body, lettersFor(request.size), control, waitMs, stop) };
}

// Gmail's good answer to one attachment request, as the stream of its
// letters, unpadded. Each chunk is checked as it passes: the answer's opening,
// up to LETTERS_HEAD_LIMIT bytes; each run of letters, base64url only, the
// padding only at its end; never more letters than `length`; the closing, up
// to LETTERS_TAIL_LIMIT bytes. The stream closes only when Gmail's answer has
// ended and all of it read as one: exactly `length` letters, the padding
// those call for or none, and nothing after. Anything else, or no chunk inside
// the wait, or the whole wait run out, errors the stream and lets Gmail's
// answer go; a reader that cancels lets it go too. Nothing is kept: each
// chunk is handed on, or dropped, as it comes.
function lettersOf(body: ReadableStream<Uint8Array>, length: number, control: AbortController, waitMs: number, stop: () => void): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  control.signal.addEventListener('abort', () => void reader.cancel().catch(() => undefined), { once: true });
  // UTF-8, which every runtime's TextDecoder knows. An answer that reads as
  // one is ASCII throughout, one byte to a letter; any other byte decodes
  // to a letter no rule here allows, so it never reads as one.
  const ascii = new TextDecoder();
  const padding = (4 - (length % 4)) % 4;
  let stage: 'head' | 'letters' | 'tail' = 'head';
  let head = new Uint8Array(0);
  let tail = '';
  let sent = 0;
  let padded = 0;
  const end = () => {
    stop();
    control.abort();
  };
  return new ReadableStream<Uint8Array>({
    async pull(stream) {
      const fail = () => {
        end();
        stream.error(new Error('The attachment did not read as Gmail describes it.'));
      };
      for (;;) {
        const idle = setTimeout(() => control.abort(), waitMs);
        let chunk: ReadableStreamReadResult<Uint8Array>;
        try {
          chunk = await reader.read();
        } catch {
          clearTimeout(idle);
          fail();
          return;
        }
        clearTimeout(idle);
        if (control.signal.aborted) {
          fail();
          return;
        }
        if (chunk.done) {
          if (stage === 'tail' && LETTERS_TAIL.test(tail)) {
            stop();
            stream.close();
          } else {
            fail();
          }
          return;
        }
        let bytes = chunk.value;
        if (stage === 'head') {
          const joined = new Uint8Array(head.length + bytes.length);
          joined.set(head);
          joined.set(bytes, head.length);
          const opening = LETTERS_HEAD.exec(ascii.decode(joined.subarray(0, LETTERS_HEAD_LIMIT)));
          if (opening === null) {
            if (joined.length >= LETTERS_HEAD_LIMIT) {
              fail();
              return;
            }
            head = joined;
            continue;
          }
          // The opening is ASCII, one byte to a letter, so its length in
          // letters is its length in bytes.
          bytes = joined.subarray(opening[0].length);
          head = new Uint8Array(0);
          stage = 'letters';
        }
        if (stage === 'letters') {
          const quote = bytes.indexOf(0x22);
          const run = quote === -1 ? bytes : bytes.subarray(0, quote);
          const parts = LETTERS_RUN.exec(ascii.decode(run));
          const letters = parts?.[1]?.length ?? 0;
          if (parts === null || (padded > 0 && letters > 0)) {
            fail();
            return;
          }
          padded += parts[2]!.length;
          sent += letters;
          if (sent > length || padded > padding) {
            fail();
            return;
          }
          if (quote !== -1) {
            if (sent !== length || (padded !== 0 && padded !== padding)) {
              fail();
              return;
            }
            stage = 'tail';
            tail = ascii.decode(bytes.subarray(quote + 1));
            if (tail.length > LETTERS_TAIL_LIMIT) {
              fail();
              return;
            }
          }
          if (letters > 0) {
            stream.enqueue(run.subarray(0, letters));
            return;
          }
          continue;
        }
        tail += ascii.decode(bytes);
        if (tail.length > LETTERS_TAIL_LIMIT) {
          fail();
          return;
        }
      }
    },
    cancel() {
      end();
    },
  }, { highWaterMark: 0 });
}

// The program's Google until an entry file names one: it builds no address and
// reaches nothing.
export const noGoogleYet: Google = {
  signInPage: () => null,
  token: async () => ({ kind: 'not_reachable' }),
  mail: async () => ({ kind: 'not_reachable' }),
  batch: async (_bearer, requests) => requests.map(() => ({ kind: 'not_reachable' })),
};
