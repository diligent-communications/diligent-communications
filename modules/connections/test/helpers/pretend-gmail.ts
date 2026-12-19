// A pretend Gmail, for tests and for looking at the screen.
//
// It is a plain function from a request to an answer: it never sends a
// request and never listens. It answers the four requests the program makes
// as Gmail's own pages say Gmail does, from invented mailboxes, one for each
// pretend Google account. The program's real Gmail client is handed this
// function as its way of sending, so the client's wait, size limit, refusal of
// a redirect and reading of answers all run against it.
//
// It answers one message by the format asked for. For `minimal`, Google's page
// on formats promises only the ID and the labels, and for `metadata` those
// and the headers asked for; by default the pretend Gmail also gives the
// thread, the internal date and a snippet, as Gmail is seen to, and a test can
// have it give only what is promised. It cuts every answer down to
// the `fields` asked for, as Google's page on partial answers says, and a
// test can have it ignore them. Each word of a message, its snippet, subject,
// sender and body, and the profile's address carry a marker, for a test to
// search the whole install for after a check.
//
// This file is test code: no program code imports it. It imports nothing that
// needs Node.js, because the test-only entry file runs it inside the runtime.

// The markers each kind of a pretend mail's words carries.
export const WORDS = {
  subject: 'PRETENDSUBJECTMARK',
  sender: 'pretend-sender-mark.example',
  body: 'PRETENDBODYMARK',
  snippet: 'PRETENDSNIPPETMARK',
  address: 'pretend-profile-mark.example',
  html: 'PRETENDHTMLMARK',
  attachment: 'pretend-attachment-mark',
} as const;

// The line only the HTML part of a `both` message holds.
export const HTML_ONLY = 'Seen in the HTML part only.';

const GMAIL_ORIGIN = 'https://gmail.googleapis.com';
const MAILBOX_PATH = '/gmail/v1/users/me/';
// Where a bundle goes: Gmail's discovery document's `batchPath`.
const BUNDLE_PATH = '/batch';

// One message in a pretend mailbox. `at` is Gmail's internal date, in
// milliseconds since 1970. `history` is the ID of the history record that
// added it: several messages added together share one record.
// `words` are its sender, subject and body, or null for the pretend Gmail's
// own, which carry the markers. `body` is how its body is sent: see BodyShape.
// `snippet` is whether an answer in the `metadata` format carries Gmail's
// snippet. Google's page on formats does not promise one for that format, so
// a message can be answered with its headers alone; the snippet is an extra
// Gmail is seen to give, and it is given unless a test says.
// `date` is its Date header, or null for none: by default the header says `at`.
type Header = { name: string; value: string };
export type PretendMessage = { id: string; thread: string; labels: string[]; at: number; says: string; words: PretendWords | null; body: BodyShape; snippet: boolean; date: string | null; history: number; deleted: boolean; headers: readonly Header[] };

export type PretendWords = { sender: string; subject: string; body: string };

// How a message's body is sent in the `full` format, always inside a
// multipart/mixed with an attachment whose file name carries a marker and whose
// data is not in the answer: `plain`, one text/plain part in UTF-8; `both`, a
// multipart/alternative of text/plain and text/html, the HTML holding one more
// line; `html`, text/html only; `neither`, no text at all, only an image;
// `latin1`, text/plain in ISO-8859-1, which its Content-Type names; `huge`,
// `both` with an HTML part long enough to put the answer over 256 KB;
// `pictures`, `both` with an HTML part laid out as a sender's newsletter is,
// with its own styles, an outside picture, an outside background, and every
// part the Mail tab's locked frame must hold back: a script, a handler, a
// refresh, an outside stylesheet and a form.
export type BodyShape = 'plain' | 'both' | 'html' | 'neither' | 'latin1' | 'huge' | 'pictures';

// The outside picture of a `pictures` mail: a public-domain image on
// Wikimedia Commons, so that a person looking at the screen sees one arrive
// after the tap. Nothing in the tests loads it.
export const OUTSIDE_PICTURE = 'https://upload.wikimedia.org/wikipedia/commons/thumb/4/47/PNG_transparency_demonstration_1.png/250px-PNG_transparency_demonstration_1.png';

// The HTML of a `pictures` mail.
export function picturesPage(text: string): string {
  return [
    '<html><head>',
    `<title>${WORDS.html}</title>`,
    '<style>.card{max-width:520px;border:1px solid #d0d7de;border-radius:8px;padding:16px 20px;font-family:Arial,sans-serif;color:#1f2328}.card h1{margin:0 0 8px;font-size:20px;color:#0969da}.card p{line-height:1.5}.band{height:12px;margin:12px 0;background:url(https://pretend-pictures.example/band.png) #ddf4ff}</style>',
    '<meta http-equiv="refresh" content="0;url=https://pretend-pictures.example/moved">',
    '<link rel="stylesheet" href="https://pretend-pictures.example/style.css">',
    '</head><body>',
    '<div class="card">',
    `<h1>Timber order confirmed</h1>`,
    `<p>${escaped(text)}</p>`,
    `<img src="${OUTSIDE_PICTURE}" alt="A picture from outside the mail" width="240" height="180">`,
    '<div class="band"></div>',
    `<p><a href="https://pretend-pictures.example/order">See the order</a> · <a href="javascript:parent.postMessage('pretend-link-ran','*')">A link that runs a script</a></p>`,
    '<p><a href="https://pretend-pictures.example/whole-page" target="_top">A link that tries to move the whole page</a></p>',
    '<p><svg width="260" height="22" xmlns="http://www.w3.org/2000/svg"><a href="/mail-frame-pictures"><text x="0" y="16" fill="#0969da">An SVG link to another frame page</text></a></svg></p>',
    `<script>parent.postMessage('pretend-script-ran','*')</script>`,
    `<img src="pretend-missing.png" alt="" onerror="parent.postMessage('pretend-handler-ran','*')">`,
    '<form action="https://pretend-pictures.example/form"><input name="q" value="pretend"><button>Send</button></form>',
    `<!-- ${WORDS.html} -->`,
    '</div></body></html>',
  ].join('\r\n');
}

type NewMessage = { id: string; thread?: string; labels?: string[]; at: number; says?: string; words?: PretendWords; body?: BodyShape; snippet?: boolean; date?: string | null; headers?: readonly Header[] };

// `raw` is the submitted MIME for tests of the builder. Draft reads use the
// stored payload, with the replacement Message-ID.
type DraftPayload = { mimeType: string; headers: Header[]; parts: unknown[]; body?: { size: number; data?: string } };
type PretendDraft = { raw: string; message: PretendMessage; payload: DraftPayload };

export const NATIVE_DRAFT_SHAPES = ['attachment', 'formatted', 'plain-only', 'extra-part'] as const;

// A change the history records besides an added message: a message deleted
// for good, or labels added to or removed from one, each in a record of its own.
export type PretendChange = { history: number; id: string; kind: 'deleted' | 'labelAdded' | 'labelRemoved'; labels: string[] };

export type PretendMailbox = {
  messages: PretendMessage[];
  drafts: Map<string, PretendDraft>;
  // Every draft this mailbox sent, in order: the draft's ID and the ID of the
  // message Gmail made in Sent for it.
  sent: { draft: string | null; message: string }[];
  replaceSentMessageId: boolean;
  // Every deletion and change of labels, in the order they were made.
  changes: PretendChange[];
  // The mailbox's current history ID.
  history: number;
  // The oldest history ID Gmail still keeps history from. A start before it is answered 404.
  kept_from: number;
  // The order Gmail does not promise: of the messages and changes inside one
  // history record, and of messages of one internal date in a listing. 'one_way', the
  // default, gives them as added and by ID from the last; 'other_way' turns
  // both, for a test that sees nothing rests on that order.
  ties: 'one_way' | 'other_way';
  // Adds a message, as mail arriving or sent, in a history record of its own, and returns it.
  add(message: NewMessage): PretendMessage;
  // Adds many messages in one history record, as one change can.
  addTogether(messages: readonly NewMessage[]): PretendMessage[];
  // Takes a message away, as deleting it for good does, in a history record of its own.
  remove(id: string): void;
  // Adds and removes labels of a message, as moving it to Trash or Spam, or
  // back, does, in a history record of its own.
  relabel(id: string, add: readonly string[], remove?: readonly string[]): void;
  // The same for many messages, in one history record, as one change can.
  relabelTogether(ids: readonly string[], add: readonly string[], remove?: readonly string[]): void;
  // Gmail stops keeping history up to now: a history request from any ID before now is answered 404.
  forgetHistory(): void;
  // The mailbox's labels: Gmail's own, and the person's, as `labels.list` names them.
  labels: PretendLabel[];
  // Makes one of the person's labels and returns its ID. `hidden` hides it
  // from the label list, as the person can in Gmail.
  addLabel(name: string, hidden?: boolean): string;
  // Every change asked of a conversation, in order: its ID, the call, and the
  // labels added and removed.
  changed: { thread: string; how: 'modify' | 'trash' | 'untrash'; add: string[]; remove: string[] }[];
};

export type PretendLabel = { id: string; name: string; type: 'system' | 'user'; labelListVisibility: 'labelShow' | 'labelShowIfUnread' | 'labelHide' };

type MailboxSnapshot = Pick<PretendMailbox, 'messages' | 'sent' | 'changes' | 'history' | 'kept_from' |
  'labels' | 'changed' | 'ties' | 'replaceSentMessageId'> & { drafts: [string, PretendDraft][] };
type GmailSnapshot = { nextDraft: number; nextVersion: number; mailbox: MailboxSnapshot };

// Gmail's own labels, as the page on labels lists the common ones, and CHAT,
// which it does not.
const SYSTEM_LABELS = ['INBOX', 'SPAM', 'TRASH', 'UNREAD', 'STARRED', 'IMPORTANT', 'SENT', 'DRAFT', 'CHAT', 'CATEGORY_PERSONAL', 'CATEGORY_SOCIAL', 'CATEGORY_PROMOTIONS', 'CATEGORY_UPDATES', 'CATEGORY_FORUMS'];

// How the pretend Gmail answers one request. `answer` is as Gmail would.
// `no_answer` never answers. `{ status }` answers with that status, these
// headers and this body instead. `late` does what Gmail would and then does
// not answer inside the wait, as an answer that comes too late. A test may
// return a promise it settles later, to hold the request: nothing of it is
// done until the promise settles, whether or not its caller has given up by
// then, so a send can be held and applied when the test says, before or
// after a delete of the same draft.
export type GmailBehaviour = 'answer' | 'no_answer' | 'late' | { status: number; headers?: Record<string, string>; body?: unknown; sendBeforeAnswer?: true };

export type SeenRequest = { method: string; url: string; authorization: string | null; redirect: string };

export type PretendGmail = {
  // A persistent fixture may keep a late mutation before its caller times out.
  send(request: Request, keepLate?: () => Promise<void>): Promise<Response>;
  // Every request it was sent, in order: a bundle is one request.
  requests: SeenRequest[];
  // Every request to the mailbox it answered, in order, each request inside a
  // bundle on its own, as Gmail counts them against its quota.
  calls: SeenRequest[];
  // The body of every answer it gave as Gmail would, in order.
  answered: string[];
  // Every request it acted on as Gmail would, in order, with the status Gmail
  // would answer: a held request is here only once it was let go and done,
  // whether or not its caller was still waiting.
  acted: { request: SeenRequest; status: number }[];
  // The mailbox of one pretend Google account, by its lasting ID. Made empty on first use.
  mailbox(account: string): PretendMailbox;
  snapshot(account: string): GmailSnapshot;
  restore(account: string, state: GmailSnapshot): void;
};

// Which pretend account a short-lived sign-in is for. The pretend Google
// writes it into each one it gives: `pretend-short.<account>.<marker>.<random>`.
function accountOf(authorization: string | null): string | null {
  const match = /^Bearer pretend-short\.([0-9]{1,30})\./.exec(authorization ?? '');
  return match?.[1] ?? null;
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=UTF-8', ...headers } });
}

function error(status: number, reason: string, message: string): Response {
  return json(status, { error: { code: status, message, errors: [{ domain: 'global', reason, message }] } });
}

function base64url(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

// One answer the pretend Gmail gave, with the data of every part it holds
// decoded as UTF-8 beside it, the way a client reads it: for a test that
// first shows a mail's words reached the client.
export function readableOf(answer: string): string {
  const decoded: string[] = [];
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) {
      value.forEach(walk);
    } else if (typeof value === 'object' && value !== null) {
      for (const [name, inner] of Object.entries(value)) {
        if ((name === 'data' || name === 'raw') && typeof inner === 'string') {
          decoded.push(new TextDecoder().decode(Uint8Array.from(atob(inner.replaceAll('-', '+').replaceAll('_', '/')), (character) => character.charCodeAt(0))));
        } else {
          walk(inner);
        }
      }
    }
  };
  walk(JSON.parse(answer));
  return [answer, ...decoded].join('\n');
}

// Bytes as base64url, as Gmail sends a part's data.
function bytesBase64url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

function escaped(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

// A message's body as an HTML page: its head, a comment and a script each hold
// the HTML marker, which turning it into text drops. Each paragraph of the
// text is one `p`, and `extra` adds lines of its own.
function htmlOf(text: string, extra: readonly string[]): string {
  const paragraphs = [...text.split('\n\n'), ...extra].map((paragraph) => `<p>${escaped(paragraph).replaceAll('\n', '<br>')}</p>`);
  return `<html><head><title>${WORDS.html}</title><style>p { color: #333 } /* ${WORDS.html} */</style></head><body>\r\n${paragraphs.join('\r\n')}\r\n<!-- ${WORDS.html} --><script>var mark = "${WORDS.html}";</script></body></html>`;
}

function textPart(partId: string, type: string, charset: string, data: string, size: number): Record<string, unknown> {
  return { partId, mimeType: type, filename: '', headers: [{ name: 'Content-Type', value: `${type}; charset="${charset}"` }], body: { size, data } };
}

export function addNativeDraft(box: PretendMailbox, shape: (typeof NATIVE_DRAFT_SHAPES)[number]) {
  const id = `r-native-${shape}`;
  const subject = `Native draft ${shape}`;
  const text = 'A draft written in Gmail.';
  const html = shape === 'formatted' ? `<strong>${text}</strong>` : `<div style="white-space: pre-wrap">${text}</div>`;
  const from = 'native@example.test';
  const messageId = { name: 'Message-ID', value: `<CA+native-${shape}=@mail.gmail.com>` };
  const headers = [{ name: 'From', value: from }, { name: 'To', value: 'recipient@example.test' }, { name: 'Subject', value: subject }, messageId];
  const part = (partId: string, type: string, value: string) => textPart(partId, type, 'UTF-8', base64url(value), new TextEncoder().encode(value).length);
  const alternative = { mimeType: 'multipart/alternative', body: { size: 0 }, parts: [part('1', 'text/plain', text), part('2', 'text/html', html)] };
  const payload: DraftPayload = shape === 'plain-only'
    ? { mimeType: 'text/plain', headers: [...headers, { name: 'Content-Type', value: 'text/plain; charset=UTF-8' }], parts: [], body: { size: text.length, data: base64url(text) } }
    : shape === 'attachment'
      ? { mimeType: 'multipart/mixed', headers, body: { size: 0 }, parts: [alternative,
        { mimeType: 'application/pdf', filename: 'example.pdf', body: { size: 123, attachmentId: 'fixture-file' } }] }
      : { ...alternative, headers, parts: shape === 'extra-part' ? [...alternative.parts, part('3', 'text/calendar', 'BEGIN:VCALENDAR')] : alternative.parts };
  const message = box.add({ id: `native-${shape}`, labels: ['DRAFT'], at: Date.now(), words: { sender: from, subject, body: text }, headers: [messageId] });
  box.drafts.set(id, { raw: '', message, payload });
  return { id, subject, version: message.id };
}

export function draftMime(raw: string): { payload: PretendDraft['payload']; text: string } | null {
  try {
    const mime = new TextDecoder().decode(Uint8Array.from(atob(raw.replaceAll('-', '+').replaceAll('_', '/')), (byte) => byte.charCodeAt(0)));
    const split = mime.indexOf('\r\n\r\n');
    if (split < 0) return null;
    const headers = mime.slice(0, split).replace(/\r\n[ \t]+/g, ' ').split('\r\n').map((line) => {
      const colon = line.indexOf(':');
      if (colon < 1) throw new Error('Invalid draft header.');
      return { name: line.slice(0, colon), value: line.slice(colon + 1).trim() };
    });
    const content = headers.find(({ name }) => name.toLowerCase() === 'content-type')?.value ?? '';
    const boundary = /^multipart\/alternative; boundary="([\w-]+)"$/.exec(content)?.[1];
    if (boundary === undefined) return null;
    const parts = mime.slice(split + 4).split(`--${boundary}`);
    if (parts.length !== 4 || parts[0] !== '' || parts[3]?.trim() !== '--') return null;
    let text = '';
    const payload = { mimeType: 'multipart/alternative', headers, body: { size: 0 }, parts: ['plain', 'html'].map((type, index) => {
      const part = parts[index + 1]!;
      const prefix = `\r\nContent-Type: text/${type}; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n`;
      if (!part.toLowerCase().startsWith(prefix.toLowerCase()) || !part.endsWith('\r\n')) throw new Error('Invalid draft part.');
      const data = part.slice(prefix.length, -2).replaceAll('\r\n', '');
      const bytes = atob(data);
      if (type === 'plain') text = new TextDecoder().decode(Uint8Array.from(bytes, (byte) => byte.charCodeAt(0)));
      return textPart(String(index), `text/${type}`, 'UTF-8', data.replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, ''), bytes.length);
    }) };
    return { payload, text };
  } catch {
    return null;
  }
}

// The size of every pretend attachment, and its bytes: made up, and the same
// for one message each time, with a marker a test can search the database for.
export const PRETEND_FILE_SIZE = 48_213;
// Gmail gives an attachment's ID as a string with no stated form. The pretend
// one is opaque and carries dots, a slash and other marks an address must escape.
export function pretendAttachmentId(message: string): string {
  return `ANGjdJ.pretend/${message}.v1+=~`;
}
export const FILE_MARK = 'pretend-file-bytes';
export function pretendFileBytes(message: string): Uint8Array {
  const pattern = new TextEncoder().encode(`${FILE_MARK} of ${message}. `);
  return Uint8Array.from({ length: PRETEND_FILE_SIZE }, (_, index) => pattern[index % pattern.length]!);
}

// The parts of a message in the `full` format, by its body's shape, with an
// attachment whose data is not in the answer.
function partsOf(message: PretendMessage, body: string, full: boolean): Record<string, unknown>[] {
  const utf8 = new TextEncoder().encode(body);
  const plain = textPart('0.0', 'text/plain', 'UTF-8', base64url(body), utf8.length);
  const html = (extra: readonly string[]) => {
    const page = message.body === 'pictures' ? picturesPage(body) : htmlOf(body, extra);
    return textPart('0.1', 'text/html', 'UTF-8', base64url(page), new TextEncoder().encode(page).length);
  };
  const file = (name: string, type: string) => ({
    partId: '1',
    mimeType: type,
    filename: name,
    headers: [
      { name: 'Content-Type', value: `${type}; name="${name}"` },
      { name: 'Content-Disposition', value: `attachment; filename="${name}"` },
    ],
    body: { attachmentId: pretendAttachmentId(message.id), size: PRETEND_FILE_SIZE },
  });
  const attachment = file(`quote-${WORDS.attachment}.pdf`, 'application/pdf');
  const alternative = (extra: readonly string[]) => ({ partId: '0', mimeType: 'multipart/alternative', filename: '', headers: [{ name: 'Content-Type', value: 'multipart/alternative; boundary="pretend-b2"' }], body: { size: 0 }, parts: [plain, html(extra)] });
  // A huge message answered whole to a request in another format, as the
  // option 'everything' does, is not huge: no answer but a full one is that long.
  switch (message.body === 'huge' && !full ? 'both' : message.body) {
    case 'both':
      return [alternative([HTML_ONLY]), attachment];
    case 'huge':
      // Enough paragraphs to put the answer over 256 KB.
      return [alternative(Array.from({ length: 4_000 }, (_, index) => `Line ${index} of the price list, kept in the HTML part only.`)), attachment];
    case 'pictures':
      return [alternative([])];
    case 'html':
      return [{ ...html([HTML_ONLY]), partId: '0' }, attachment];
    case 'neither':
      return [file(`photo-${WORDS.attachment}.png`, 'image/png')];
    case 'latin1': {
      const bytes = Uint8Array.from(body, (character) => character.charCodeAt(0));
      return [textPart('0', 'text/plain', 'ISO-8859-1', bytesBase64url(bytes), bytes.length), attachment];
    }
    default:
      return [{ ...plain, partId: '0' }, attachment];
  }
}

// A page token of the pretend Gmail: where the next page starts, counted in
// what the listing finds now, as a listing with no snapshot does. One it did
// not make is refused, as Gmail refuses one.
function pageOf(token: string | null): number | null {
  if (token === null) {
    return 0;
  }
  const match = /^pretend-page-([0-9]{1,6})$/.exec(token);
  return match === null ? null : Number(match[1]);
}

function newMailbox(): PretendMailbox {
  const made = (message: NewMessage, history: number): PretendMessage => ({
    id: message.id,
    thread: message.thread ?? `t${message.id}`,
    labels: message.labels ?? ['INBOX', 'UNREAD'],
    at: message.at,
    says: message.says ?? 'Could you send the measurements for the porch steps before Friday?',
    words: message.words ?? null,
    body: message.body ?? 'plain',
    snippet: message.snippet ?? true,
    date: message.date === undefined ? new Date(message.at).toUTCString() : message.date,
    history,
    deleted: false,
    headers: message.headers ?? [],
  });
  const mailbox: PretendMailbox = {
    messages: [],
    drafts: new Map(),
    sent: [],
    replaceSentMessageId: false,
    changes: [],
    changed: [],
    history: 1000,
    kept_from: 0,
    ties: 'one_way',
    add(message) {
      return mailbox.addTogether([message])[0]!;
    },
    addTogether(messages) {
      mailbox.history += 7;
      const added = messages.map((message) => made(message, mailbox.history));
      mailbox.messages.push(...added);
      return added;
    },
    remove(id) {
      for (const message of mailbox.messages) {
        if (message.id === id) {
          message.deleted = true;
        }
      }
      mailbox.history += 3;
      mailbox.changes.push({ history: mailbox.history, id, kind: 'deleted', labels: [] });
    },
    relabel(id, add, remove = []) {
      mailbox.relabelTogether([id], add, remove);
    },
    relabelTogether(ids, add, remove = []) {
      const messages = ids.map((id) => mailbox.messages.find((one) => one.id === id && !one.deleted)).filter((one) => one !== undefined);
      if (messages.length === 0) {
        return;
      }
      mailbox.history += 2;
      for (const message of messages) {
        message.labels = [...message.labels.filter((label) => !remove.includes(label)), ...add.filter((label) => !message.labels.includes(label))];
        if (add.length > 0) {
          mailbox.changes.push({ history: mailbox.history, id: message.id, kind: 'labelAdded', labels: [...add] });
        }
        if (remove.length > 0) {
          mailbox.changes.push({ history: mailbox.history, id: message.id, kind: 'labelRemoved', labels: [...remove] });
        }
      }
    },
    forgetHistory() {
      mailbox.history += 5;
      mailbox.kept_from = mailbox.history;
    },
    labels: SYSTEM_LABELS.map((id) => ({ id, name: id, type: 'system', labelListVisibility: 'labelShow' })),
    addLabel(name, hidden = false) {
      const id = `Label_${mailbox.labels.length + 1}`;
      mailbox.labels.push({ id, name, type: 'user', labelListVisibility: hidden ? 'labelHide' : 'labelShow' });
      return id;
    },
  };
  return mailbox;
}

// Gmail's search words, as far as the pretend Gmail reads them: `after:` and
// `before:` in seconds, the two that are on Gmail's list of search words and
// that the program sends. A word it does not know is refused, so a word the
// program should not send is never taken for one it may. Spam and Trash are
// left out unless `includeSpamTrash` is `true`. `rfc822msgid:` finds every
// message whose Message-ID header is the one given, a draft's own copy
// included, as Gmail's search box does: only a label narrows it.
function searchOf(q: string, spamAndTrash: boolean): ((message: PretendMessage) => boolean) | null {
  const tests: ((message: PretendMessage) => boolean)[] = [];
  for (const word of q.split(' ').filter((part) => part !== '')) {
    const after = /^after:([0-9]{1,12})$/.exec(word);
    const before = /^before:([0-9]{1,12})$/.exec(word);
    const carries = /^rfc822msgid:(<[^<>\s]{1,300}>)$/.exec(word);
    if (carries !== null) {
      tests.push((message) => message.headers.some(({ name, value }) => name.toLowerCase() === 'message-id' && value === carries[1]));
    } else if (after !== null) {
      const seconds = Number(after[1]);
      tests.push((message) => Math.floor(message.at / 1000) > seconds);
    } else if (before !== null) {
      const seconds = Number(before[1]);
      tests.push((message) => Math.floor(message.at / 1000) < seconds);
    } else {
      return null;
    }
  }
  return (message) => (spamAndTrash || (!message.labels.includes('SPAM') && !message.labels.includes('TRASH'))) && tests.every((test) => test(message));
}

// The category a message is in, as Gmail's tabs show it: Primary is one
// with CATEGORY_PERSONAL or no category at all.
function categoryOf(message: PretendMessage): string {
  const found = message.labels.find((label) => label.startsWith('CATEGORY_'));
  return found === undefined || found === 'CATEGORY_PERSONAL' ? 'primary' : found.slice('CATEGORY_'.length).toLowerCase();
}

// Gmail's search words, as far as the pretend Gmail reads them for a list of
// conversations: `category:`, `is:unread`, `from:`, a group in braces, any of
// whose words may match, as Gmail's search help says of `{ }`, and a plain
// word, found in the subject or the text. A word with a colon it does not
// know is refused, so a word the program should not send is never taken for
// one it may.
function conversationSearchOf(q: string): ((message: PretendMessage) => boolean) | null {
  const words: string[] = [];
  const groups: string[][] = [];
  for (const match of q.matchAll(/\{([^}]*)\}|(\S+)/g)) {
    if (match[1] !== undefined) {
      groups.push(match[1].split(' ').filter((word) => word !== ''));
    } else {
      words.push(match[2]!);
    }
  }
  const one = (word: string): ((message: PretendMessage) => boolean) | null => {
    const category = /^category:([a-z]+)$/.exec(word);
    if (category !== null) {
      return (message) => categoryOf(message) === category[1];
    }
    if (word === 'is:unread') {
      return (message) => message.labels.includes('UNREAD');
    }
    const from = /^from:(.+)$/.exec(word);
    if (from !== null) {
      return (message) => (message.words?.sender ?? 'Hollis Brandt').toLowerCase().includes(from[1]!.toLowerCase());
    }
    if (word.includes(':')) {
      return null;
    }
    return (message) => `${message.words?.subject ?? ''} ${message.words?.body ?? ''} ${message.says}`.toLowerCase().includes(word.toLowerCase());
  };
  const tests: ((message: PretendMessage) => boolean)[] = [];
  for (const word of words) {
    const test = one(word);
    if (test === null) {
      return null;
    }
    tests.push(test);
  }
  for (const group of groups) {
    const any = group.map(one);
    if (any.some((test) => test === null)) {
      return null;
    }
    tests.push((message) => any.some((test) => test!(message)));
  }
  return (message) => tests.every((test) => test(message));
}

// The `fields` of a partial answer, read as Google's page on partial answers
// writes them: names separated by commas, each with its own fields in
// brackets. Null for all of an answer.
type Fields = Map<string, Fields | null>;

function fieldsOf(text: string): Fields | null {
  let at = 0;
  const list = (): Fields => {
    const fields: Fields = new Map();
    while (at < text.length && text[at] !== ')') {
      const name = /^[A-Za-z0-9_]+/.exec(text.slice(at))![0];
      at += name.length;
      let inner: Fields | null = null;
      if (text[at] === '(') {
        at += 1;
        inner = list();
        at += 1;
      } else if (text[at] === '/') {
        // `a/b` is `a(b)`, as the page on partial answers writes a path.
        at += 1;
        const path = /^[A-Za-z0-9_/]+/.exec(text.slice(at))![0];
        at += path.length;
        inner = fieldsOf(path.split('/').reduceRight((nested, part) => (nested === '' ? part : `${part}(${nested})`), ''));
      }
      fields.set(name, inner);
      if (text[at] === ',') {
        at += 1;
      }
    }
    return fields;
  };
  return text === '' ? null : list();
}

function cut(value: unknown, fields: Fields | null): unknown {
  if (fields === null) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((one) => cut(one, fields));
  }
  if (typeof value !== 'object' || value === null) {
    return value;
  }
  const kept: Record<string, unknown> = {};
  for (const [name, inner] of fields) {
    if (Object.hasOwn(value, name)) {
      kept[name] = cut((value as Record<string, unknown>)[name], inner);
    }
  }
  return kept;
}

// `behave` decides each answer and can see an individual request's body.
// By default every request is answered as Gmail would. `minimal` is what one message's `minimal` format
// gives: 'seen', the default, the ID, labels, thread, date and a snippet, as
// Gmail is seen to; 'documented', the ID and labels only, which is all
// Google's page promises; or 'everything', the whole message, its subject,
// sender and body included, for a test that puts a mail's words in the
// program's hands. `fields` is 'honoured', the default, or 'ignored', for a
// test that has Gmail send more than was asked for.
export function pretendGmail(
  options: {
    behave?: (request: SeenRequest, url: URL, body: string) => GmailBehaviour | Promise<GmailBehaviour>;
    minimal?: 'seen' | 'documented' | 'everything';
    fields?: 'honoured' | 'ignored';
    // Whether a change in the history names its message's thread, as Gmail's
    // page says it "typically" does. 'given' unless a test says.
    historyThreads?: 'given' | 'missing';
    // The order of the answers inside a bundle: as the requests were, or
    // turned round, for a test that sees an answer is matched by its
    // Content-ID alone.
    bundleOrder?: 'as_asked' | 'reversed';
  } = {},
): PretendGmail {
  const mailboxes = new Map<string, PretendMailbox>();
  const requests: SeenRequest[] = [];
  const calls: SeenRequest[] = [];
  const answered: string[] = [];
  const acted: { request: SeenRequest; status: number }[] = [];
  let nextDraft = 0;
  let nextVersion = 0;
  const behave = options.behave ?? (() => 'answer');

  function mailbox(account: string): PretendMailbox {
    let found = mailboxes.get(account);
    if (found === undefined) {
      found = newMailbox();
      mailboxes.set(account, found);
    }
    return found;
  }

  function messageOf(message: PretendMessage, format: string, asked: readonly string[]): Record<string, unknown> {
    if (format === 'minimal' && options.minimal !== 'everything') {
      const promised = { id: message.id, labelIds: message.labels };
      if (options.minimal === 'documented') {
        return promised;
      }
      return { ...promised, threadId: message.thread, snippet: `${message.says.slice(0, 60)} ${WORDS.snippet}`, historyId: String(message.history), internalDate: String(message.at), sizeEstimate: 900 };
    }
    const words = message.words ?? {
      subject: `Porch steps, ${message.id} ${WORDS.subject}`,
      sender: `Hollis Brandt <hollis@${WORDS.sender}>`,
      body: `${message.says}\n\nThanks, Hollis. ${WORDS.body}`,
    };
    const around = {
      id: message.id,
      threadId: message.thread,
      labelIds: message.labels,
      // Gmail's snippet is seen to write some characters as HTML entities.
      snippet: `${escaped(message.says.slice(0, 60))} ${WORDS.snippet}`,
      historyId: String(message.history),
      internalDate: String(message.at),
      sizeEstimate: words.body.length + 900,
    };
    const top = [
      { name: 'From', value: words.sender },
      { name: 'To', value: `Robin Ames <robin@${WORDS.address}>` },
      { name: 'Subject', value: words.subject },
      ...(message.date === null ? [] : [{ name: 'Date', value: message.date }]),
      ...message.headers,
    ];
    if (format === 'metadata' && options.minimal !== 'everything') {
      // Only the headers asked for, as Google's page says of `metadataHeaders`,
      // and the snippet only when the message gives it. What the page promises
      // is the ID, the labels and those headers.
      const headers = { headers: top.filter((header) => asked.some((name) => name.toLowerCase() === header.name.toLowerCase())) };
      if (options.minimal === 'documented') {
        return { id: message.id, labelIds: message.labels, payload: headers };
      }
      const { snippet, ...promised } = around;
      return { ...promised, ...(message.snippet ? { snippet } : {}), payload: headers };
    }
    if (format === 'metadata' && !message.snippet) {
      // The whole message, as 'everything' gives it, still with no snippet.
      const { snippet: _, ...whole } = around;
      return { ...whole, payload: { partId: '', mimeType: 'multipart/mixed', filename: '', headers: top, body: { size: 0 }, parts: partsOf(message, words.body, false) } };
    }
    return {
      ...around,
      payload: { partId: '', mimeType: 'multipart/mixed', filename: '', headers: [...top, { name: 'Content-Type', value: 'multipart/mixed; boundary="pretend-b1"' }], body: { size: 0 }, parts: partsOf(message, words.body, format === 'full') },
      // More than the `full` format gives, for a test that has `fields` ignored.
      raw: base64url(`From: ${words.sender}\r\nSubject: ${words.subject}\r\n\r\n${words.body}`),
      classificationLabelValues: [{ labelId: 'pretend-label', fields: [] }],
    };
  }

  // A change to one whole conversation, as Gmail's pages on `threads.modify`,
  // `threads.trash` and `threads.untrash` describe it: every message of it is
  // changed, each change is a record of the history, and the answer is the
  // conversation, of which only its ID and change number are asked for. A
  // conversation with no message left is answered 404.
  function changed(url: URL, account: string, body: string): unknown {
    const box = mailbox(account);
    const path = url.pathname.slice(MAILBOX_PATH.length);
    const match = /^threads\/([A-Za-z0-9_-]+)\/(modify|trash|untrash)$/.exec(path);
    if (match === null) {
      return error(404, 'notFound', 'Not Found');
    }
    const [, thread, how] = match as unknown as [string, string, 'modify' | 'trash' | 'untrash'];
    const messages = box.messages.filter((message) => message.thread === thread && !message.deleted);
    if (messages.length === 0) {
      return error(404, 'notFound', 'Requested entity was not found.');
    }
    let add: string[] = [];
    let remove: string[] = [];
    if (how === 'modify') {
      let asked: unknown;
      try {
        asked = JSON.parse(body);
      } catch {
        return error(400, 'badRequest', 'Invalid JSON payload received.');
      }
      const lists = asked as { addLabelIds?: unknown; removeLabelIds?: unknown };
      const isList = (value: unknown) => value === undefined || (Array.isArray(value) && value.every((one) => typeof one === 'string'));
      if (!isList(lists.addLabelIds) || !isList(lists.removeLabelIds)) {
        return error(400, 'badRequest', 'Invalid value');
      }
      add = (lists.addLabelIds as string[] | undefined) ?? [];
      remove = (lists.removeLabelIds as string[] | undefined) ?? [];
      // A label the mailbox does not have, as one deleted since, is refused.
      const unknown = [...add, ...remove].find((label) => !SYSTEM_LABELS.includes(label) && !box.labels.some((one) => one.id === label));
      if (unknown !== undefined) {
        return error(400, 'invalidArgument', `Invalid label: ${unknown}`);
      }
    } else if (body.trim() !== '') {
      return error(400, 'badRequest', 'The request body must be empty.');
    } else if (how === 'trash') {
      add = ['TRASH'];
    } else {
      remove = ['TRASH'];
    }
    for (const message of messages) {
      const adding = add.filter((label) => !message.labels.includes(label));
      const removing = remove.filter((label) => message.labels.includes(label));
      if (adding.length > 0) {
        box.history += 1;
        message.labels = [...message.labels, ...adding];
        box.changes.push({ history: box.history, id: message.id, kind: 'labelAdded', labels: adding });
      }
      if (removing.length > 0) {
        box.history += 1;
        message.labels = message.labels.filter((label) => !removing.includes(label));
        box.changes.push({ history: box.history, id: message.id, kind: 'labelRemoved', labels: removing });
      }
    }
    box.changed.push({ thread, how, add, remove });
    return { id: thread, historyId: String(threadHistory(box, thread)), messages: messages.map((message) => ({ id: message.id, threadId: thread, labelIds: message.labels })) };
  }

  function found(url: URL, account: string): unknown {
    const box = mailbox(account);
    const path = url.pathname.slice(MAILBOX_PATH.length);
    const max = Math.min(500, Math.max(1, Number(url.searchParams.get('maxResults') ?? '100')));
    if (path === 'drafts') {
      const start = pageOf(url.searchParams.get('pageToken'));
      if (start === null) return error(400, 'badRequest', 'Invalid value');
      const live = [...box.drafts].filter(([, draft]) => !draft.message.deleted).reverse();
      return {
        drafts: live.slice(start, start + max).map(([id, { message }]) => ({ id, message: { id: message.id, threadId: message.thread } })),
        ...(start + max < live.length ? { nextPageToken: `pretend-page-${start + max}` } : {}),
      };
    }
    const draft = /^drafts\/([A-Za-z0-9_-]+)$/.exec(path);
    if (draft !== null) {
      const held = box.drafts.get(draft[1]!);
      if (held === undefined || held.message.deleted) return error(404, 'notFound', 'Draft not found.');
      const message = { id: held.message.id, threadId: held.message.thread, labelIds: ['DRAFT'] };
      const format = url.searchParams.get('format');
      if (format === 'raw') {
        const saved = Buffer.from(held.raw, 'base64url').toString('utf8');
        const header = held.message.headers.find(({ name }) => name.toLowerCase() === 'message-id');
        const raw = header === undefined ? held.raw : base64url(saved.replace(/^Message-ID:.*$/im, `Message-ID: ${header.value}`));
        return { id: draft[1], message: { ...message, raw } };
      }
      return { id: draft[1], message: format === 'minimal' ? message : { ...message, payload: held.payload } };
    }
    if (path === 'profile') {
      return { emailAddress: `robin@${WORDS.address}`, messagesTotal: box.messages.length, threadsTotal: box.messages.length, historyId: String(box.history) };
    }
    if (path === 'messages') {
      const search = searchOf(url.searchParams.get('q') ?? '', url.searchParams.get('includeSpamTrash') === 'true');
      const start = pageOf(url.searchParams.get('pageToken'));
      if (search === null || start === null) {
        return error(400, 'badRequest', 'Invalid value');
      }
      // Newest first, as Gmail lists, counted in what is there now. Only
      // messages with every label asked for, as the list's page says.
      const tie = box.ties === 'one_way' ? 1 : -1;
      const labelled = url.searchParams.getAll('labelIds');
      const listed = box.messages.filter((message) => !message.deleted && search(message) && labelled.every((label) => message.labels.includes(label))).sort((a, b) => b.at - a.at || (a.id < b.id ? tie : -tie));
      const page = listed.slice(start, start + max);
      const next = start + max < listed.length ? { nextPageToken: `pretend-page-${start + max}` } : {};
      const messages = page.map((message) => ({ id: message.id, threadId: message.thread }));
      // An empty search whose mask asks for the estimate is left as that
      // estimate alone. A partial answer omits an empty list and a token it
      // does not have, which is the shape a Sent search is read against.
      if (messages.length === 0 && listed.length === 0 && (url.searchParams.get('fields') ?? '').includes('resultSizeEstimate')) {
        return { resultSizeEstimate: 0 };
      }
      return { messages, ...next, resultSizeEstimate: listed.length };
    }
    if (path === 'history') {
      const from = Number(url.searchParams.get('startHistoryId') ?? 'x');
      const start = pageOf(url.searchParams.get('pageToken'));
      if (!Number.isInteger(from) || start === null) {
        return error(400, 'badRequest', 'Invalid value');
      }
      if (from < box.kept_from) {
        return error(404, 'notFound', 'Requested entity was not found.');
      }
      // Every record after the start of the types asked for, in order, each
      // with every message it added, deleted or changed the labels of:
      // drafts, chats and spam included, for the history leaves nothing out.
      // With no type asked for, every type, as Gmail gives.
      const asked = url.searchParams.getAll('historyTypes');
      const wants = (type: string) => asked.length === 0 || asked.includes(type);
      const added = wants('messageAdded') ? box.messages.filter((message) => message.history > from) : [];
      const changes = box.changes.filter((change) => change.history > from && wants({ deleted: 'messageDeleted', labelAdded: 'labelAdded', labelRemoved: 'labelRemoved' }[change.kind]));
      const records = [...new Set([...added.map((message) => message.history), ...changes.map((change) => change.history)])].sort((a, b) => a - b);
      // A changed message by its ID, with its thread unless a test says not.
      const messageNamed = (id: string) => {
        const thread = box.messages.find((message) => message.id === id)?.thread;
        return options.historyThreads === 'missing' || thread === undefined ? { id } : { id, threadId: thread };
      };
      const page = records.slice(start, start + max);
      const next = start + max < records.length ? { nextPageToken: `pretend-page-${start + max}` } : {};
      return {
        history: page.map((record) => {
          const inOrder = added.filter((message) => message.history === record);
          const these = box.ties === 'one_way' ? inOrder : [...inOrder].reverse();
          const changed = (kind: PretendChange['kind']) => {
            const inOrder = changes.filter((change) => change.history === record && change.kind === kind);
            return box.ties === 'one_way' ? inOrder : [...inOrder].reverse();
          };
          return {
            id: String(record),
            messages: [...these.map((message) => ({ id: message.id, threadId: message.thread })), ...changes.filter((change) => change.history === record).map((change) => ({ id: change.id }))],
            ...(these.length > 0 ? { messagesAdded: these.map((message) => ({ message: { id: message.id, ...(options.historyThreads === 'missing' ? {} : { threadId: message.thread }), labelIds: message.labels } })) } : {}),
            ...(changed('deleted').length > 0 ? { messagesDeleted: changed('deleted').map((change) => ({ message: messageNamed(change.id) })) } : {}),
            ...(changed('labelAdded').length > 0 ? { labelsAdded: changed('labelAdded').map((change) => ({ message: messageNamed(change.id), labelIds: change.labels })) } : {}),
            ...(changed('labelRemoved').length > 0 ? { labelsRemoved: changed('labelRemoved').map((change) => ({ message: messageNamed(change.id), labelIds: change.labels })) } : {}),
          };
        }),
        ...next,
        historyId: String(box.history),
      };
    }
    if (path === 'threads') {
      const search = conversationSearchOf(url.searchParams.get('q') ?? '');
      const start = pageOf(url.searchParams.get('pageToken'));
      if (search === null || start === null) {
        return error(400, 'badRequest', 'Invalid value');
      }
      const spamAndTrash = url.searchParams.get('includeSpamTrash') === 'true';
      const wanted = url.searchParams.getAll('labelIds');
      const candidates = box.messages.filter((message) => !message.deleted && (spamAndTrash || (!message.labels.includes('SPAM') && !message.labels.includes('TRASH'))));
      const byThread = new Map<string, PretendMessage[]>();
      for (const message of candidates) {
        byThread.set(message.thread, [...(byThread.get(message.thread) ?? []), message]);
      }
      // A conversation has the labels of any of its messages, as Gmail's page
      // on labels says, and matches when any of its messages does.
      const listed = [...byThread.entries()]
        .filter(([, messages]) => wanted.every((label) => messages.some((message) => message.labels.includes(label))) && messages.some(search))
        .map(([thread, messages]) => ({ thread, newest: [...messages].sort((a, b) => b.at - a.at)[0]! }))
        .sort((a, b) => b.newest.at - a.newest.at || (a.thread < b.thread ? 1 : -1));
      const page = listed.slice(start, start + max);
      const next = start + max < listed.length ? { nextPageToken: `pretend-page-${start + max}` } : {};
      return {
        threads: page.map(({ thread, newest }) => ({ id: thread, snippet: `${escaped(newest.says.slice(0, 60))} ${WORDS.snippet}`, historyId: String(threadHistory(box, thread)) })),
        ...next,
        resultSizeEstimate: listed.length,
      };
    }
    const thread = /^threads\/([A-Za-z0-9_-]+)$/.exec(path);
    if (thread !== null) {
      const messages = box.messages.filter((message) => message.thread === thread[1] && !message.deleted).sort((a, b) => a.at - b.at);
      if (messages.length === 0) {
        return error(404, 'notFound', 'Requested entity was not found.');
      }
      const format = url.searchParams.get('format') ?? 'full';
      // Google's page on formats says `metadata` "Returns only email message ID,
      // labels, and email headers", so a conversation's metadata answer is
      // given without the internal date, for a test that sees the code copes.
      const shown = messages.map((message) => messageOf(message, format, url.searchParams.getAll('metadataHeaders')));
      return { id: thread[1], historyId: String(threadHistory(box, thread[1]!)), messages: format === 'metadata' ? shown.map(({ internalDate: _, ...rest }) => rest) : shown };
    }
    if (path === 'labels') {
      return { labels: box.labels.map((label) => ({ ...label, messageListVisibility: 'show' })) };
    }
    const label = /^labels\/([A-Za-z0-9_-]+)$/.exec(path);
    if (label !== null) {
      const found = box.labels.find((one) => one.id === label[1]);
      if (found === undefined) {
        return error(404, 'notFound', 'Requested entity was not found.');
      }
      const live = box.messages.filter((message) => !message.deleted);
      const threads = new Set(live.filter((message) => message.labels.includes(found.id)).map((message) => message.thread));
      const unread = new Set(live.filter((message) => message.labels.includes(found.id) && message.labels.includes('UNREAD')).map((message) => message.thread));
      return { ...found, messagesTotal: live.filter((message) => message.labels.includes(found.id)).length, threadsTotal: threads.size, threadsUnread: unread.size };
    }
    // `messages.attachments.get`: MessagePartBody, its size and its data as
    // base64url, for an attachment of a message this mailbox holds.
    const file = /^messages\/([A-Za-z0-9_-]+)\/attachments\/([^/]+)$/.exec(path);
    if (file !== null) {
      const message = box.messages.find((candidate) => candidate.id === file[1] && !candidate.deleted);
      if (message === undefined) return error(404, 'notFound', 'Requested entity was not found.');
      if (decodeURIComponent(file[2]!) !== pretendAttachmentId(message.id) || message.body === 'pictures') return error(400, 'invalidArgument', 'Invalid attachment token');
      return { attachmentId: pretendAttachmentId(message.id), size: PRETEND_FILE_SIZE, data: bytesBase64url(pretendFileBytes(message.id)) };
    }
    const one = /^messages\/([A-Za-z0-9_-]+)$/.exec(path);
    if (one !== null) {
      const message = box.messages.find((candidate) => candidate.id === one[1] && !candidate.deleted);
      return message === undefined ? error(404, 'notFound', 'Requested entity was not found.') : messageOf(message, url.searchParams.get('format') ?? 'full', url.searchParams.getAll('metadataHeaders'));
    }
    return error(404, 'notFound', 'Not Found');
  }

  function savedDraft(url: URL, account: string, sent: string, method: string): unknown {
    const box = mailbox(account);
    const path = url.pathname.slice(MAILBOX_PATH.length);
    const id = method === 'POST' ? (path === 'drafts' ? `r-${++nextDraft}` : undefined) : /^drafts\/([A-Za-z0-9_-]+)$/.exec(path)?.[1];
    if (id === undefined) return error(404, 'notFound', 'Draft not found.');
    const old = box.drafts.get(id);
    if (method === 'PUT' && (old === undefined || old.message.deleted)) return error(404, 'notFound', 'Draft not found.');
    const request = JSON.parse(sent) as { message?: { raw?: unknown; threadId?: unknown } };
    const raw = request.message?.raw;
    const mime = typeof raw === 'string' ? draftMime(raw) : null;
    if (typeof raw !== 'string' || mime === null) return error(400, 'badRequest', 'Invalid draft MIME.');
    const { payload, text } = mime;
    const header = (name: string) => payload.headers.find((header) => header.name.toLowerCase() === name)?.value ?? '';
    const version = `draft-message-${++nextVersion}`;
    const messageId = { name: 'Message-ID', value: `<CA+pretend_${nextVersion}=@mail.gmail.com>` };
    payload.headers = [...payload.headers.filter(({ name }) => name.toLowerCase() !== 'message-id'), messageId];
    const subject = header('subject');
    const parent = box.messages.find((message) => !message.deleted && message.thread === request.message?.threadId &&
      message.headers.some(({ name, value }) => name.toLowerCase() === 'message-id' && value === header('in-reply-to')));
    const sameSubject = (value: string) => value.replace(/^re:\s*/i, '');
    const joined = parent !== undefined && header('references').split(/ +/).at(-1) === header('in-reply-to') &&
      sameSubject(subject) === sameSubject(parent.words?.subject ?? `Porch steps, ${parent.id} ${WORDS.subject}`);
    if (old !== undefined) box.remove(old.message.id);
    // The draft's own copy carries its Message-ID header, as any message does.
    const message = box.add({ id: version, thread: joined ? parent.thread : `thread-${version}`, labels: ['DRAFT'], at: Date.now(),
      says: text, words: { sender: header('from'), subject, body: text }, headers: [messageId] });
    box.drafts.set(id, { raw, message, payload });
    return { id, message: { id: version, threadId: message.thread, labelIds: message.labels } };
  }

  // Sending a draft, as Gmail's pages say: the request names an existing
  // draft by its ID, "the draft is automatically deleted and a new message
  // with an updated ID is created with the SENT system label", and the answer
  // is that message. A draft Gmail no longer has is answered 404. Diligent
  // sends a draft as it is, so a body that holds anything but the draft's ID
  // is not answered at all: the test that caused it fails.
  function sentDraft(account: string, sent: string): unknown {
    const box = mailbox(account);
    let asked: unknown;
    try {
      asked = JSON.parse(sent);
    } catch {
      asked = null;
    }
    const keys = typeof asked === 'object' && asked !== null && !Array.isArray(asked) ? Object.keys(asked) : [];
    const id = (asked as { id?: unknown } | null)?.id;
    if (keys.length !== 1 || keys[0] !== 'id' || typeof id !== 'string') {
      throw new Error('The pretend Gmail was asked to send with more than a draft ID in the body: Diligent sends only a draft Gmail holds, as it is.');
    }
    const draft = box.drafts.get(id);
    if (draft === undefined || draft.message.deleted) return error(404, 'notFound', 'Requested entity was not found.');
    box.remove(draft.message.id);
    box.drafts.delete(id);
    const made = `sent-message-${++nextVersion}`;
    const headers = box.replaceSentMessageId
      ? [...draft.message.headers.filter(({ name }) => name.toLowerCase() !== 'message-id'), { name: 'Message-ID', value: `<CA+sent_${nextVersion}=@mail.gmail.com>` }]
      : draft.message.headers;
    const message = box.add({ id: made, thread: draft.message.thread, labels: ['SENT'], at: Date.now(), says: draft.message.says,
      ...(draft.message.words === null ? {} : { words: draft.message.words }), headers });
    box.sent.push({ draft: id, message: made });
    return { id: made, threadId: message.thread, labelIds: message.labels };
  }

  function sentCopy(account: string, sent: string): unknown {
    let ask: { raw?: unknown; threadId?: unknown };
    try {
      ask = JSON.parse(sent);
    } catch {
      return error(400, 'badRequest', 'Invalid message body.');
    }
    if (ask === null || typeof ask !== 'object' || Object.keys(ask).some((key) => key !== 'raw' && key !== 'threadId')) {
      return error(400, 'badRequest', 'Invalid message body.');
    }
    const mime = typeof ask.raw === 'string' ? draftMime(ask.raw) : null;
    if (mime === null || (ask.threadId !== undefined && typeof ask.threadId !== 'string')) {
      return error(400, 'badRequest', 'Invalid message MIME.');
    }
    const box = mailbox(account);
    const made = `sent-message-${++nextVersion}`;
    const header = (name: string) => mime.payload.headers.find((one) => one.name.toLowerCase() === name)?.value ?? '';
    const headers = box.replaceSentMessageId
      ? [...mime.payload.headers.filter(({ name }) => name.toLowerCase() !== 'message-id'), { name: 'Message-ID', value: `<CA+sent_${nextVersion}=@mail.gmail.com>` }]
      : mime.payload.headers;
    const message = box.add({ id: made, thread: ask.threadId ?? `thread-${made}`, labels: ['SENT'], at: Date.now(), says: mime.text,
      words: { sender: header('from'), subject: header('subject'), body: mime.text }, headers });
    box.sent.push({ draft: null, message: made });
    return { id: made, threadId: message.thread, labelIds: message.labels };
  }

  // One request to the mailbox, as Gmail answers it, whether it came alone or
  // inside a bundle.
  async function answerOne(seen: SeenRequest, url: URL, signal: AbortSignal, sent = '', keepLate?: () => Promise<void>): Promise<Response> {
    calls.push(seen);
    const sendingDraft = seen.method === 'POST' && url.pathname === `${MAILBOX_PATH}drafts/send`;
    const sendingCopy = seen.method === 'POST' && url.pathname === `${MAILBOX_PATH}messages/send`;
    const behaviour = await behave(seen, url, sent);
    if (behaviour === 'no_answer') {
      return new Promise<Response>((_, reject) => signal.addEventListener('abort', () => reject(new Error('The wait ran out.')), { once: true }));
    }
    if (typeof behaviour === 'object') {
      if (behaviour.sendBeforeAnswer) {
        const account = accountOf(seen.authorization);
        if (account === null || (!sendingDraft && !sendingCopy)) {
          throw new Error('Only an authorized send can be applied before a forced answer.');
        }
        const applied = sendingDraft ? sentDraft(account, sent) : sentCopy(account, sent);
        if (applied instanceof Response) throw new Error('The forced send had no message to apply.');
      }
      return new Response(behaviour.body === undefined ? null : JSON.stringify(behaviour.body), { status: behaviour.status, headers: { 'content-type': 'application/json', ...behaviour.headers } });
    }
    const account = accountOf(seen.authorization);
    if (account === null) {
      return error(401, 'authError', 'Invalid Credentials');
    }
    if (seen.method === 'DELETE') {
      const id = /^drafts\/([A-Za-z0-9_-]+)$/.exec(url.pathname.slice(MAILBOX_PATH.length))![1]!;
      const box = mailbox(account);
      const draft = box.drafts.get(id);
      if (draft === undefined || draft.message.deleted) {
        acted.push({ request: seen, status: 404 });
        return error(404, 'notFound', 'Draft not found.');
      }
      box.remove(draft.message.id);
      box.drafts.delete(id);
      acted.push({ request: seen, status: 204 });
      // The delete is done. An answer that comes too late is the same as any
      // other late answer: nothing is heard of it inside the wait.
      if (behaviour === 'late') {
        return withhold(signal, keepLate);
      }
      return new Response(null, { status: 204 });
    }
    const draftWrite = seen.method !== 'GET' && /\/drafts(?:\/|$)/.test(url.pathname);
    const answer = sendingDraft ? sentDraft(account, sent) : sendingCopy ? sentCopy(account, sent) :
      draftWrite ? savedDraft(url, account, sent, seen.method) : seen.method === 'POST' ? changed(url, account, sent) : found(url, account);
    acted.push({ request: seen, status: answer instanceof Response ? answer.status : 200 });
    // An answer that comes too late: what was asked is done, and nothing is
    // heard of it inside the wait.
    if (behaviour === 'late') {
      return withhold(signal, keepLate);
    }
    if (answer instanceof Response) {
      return answer;
    }
    const body = options.fields === 'ignored' ? answer : cut(answer, fieldsOf(url.searchParams.get('fields') ?? ''));
    answered.push(JSON.stringify(body));
    return json(200, body);
  }

  // A bundle, as Gmail's page on bundles describes one: each part is a
  // request of its own, answered as it would be alone, and the answer holds
  // one part for each, with its Content-ID preceded by `response-`.
  async function answerBundle(request: Request): Promise<Response> {
    const boundary = /boundary=([^;\s]+)/.exec(request.headers.get('content-type') ?? '')?.[1];
    if (boundary === undefined) {
      return error(400, 'badRequest', 'Invalid batch request');
    }
    const text = await request.text();
    const parts: string[] = [];
    for (const piece of text.split(`--${boundary}`).slice(1)) {
      if (piece.startsWith('--')) {
        break;
      }
      const id = /Content-ID: <([^>]+)>/i.exec(piece)?.[1];
      const line = /\r\n\r\n(GET|POST|DELETE) (\S+) HTTP\/1\.1\r\n/.exec(piece);
      if (id === undefined || line === null) {
        return error(400, 'badRequest', 'Invalid batch request');
      }
      const method = line[1]!;
      if (method === 'DELETE') {
        throw new Error('The pretend Gmail was asked to delete inside a bundle: no bundle can delete.');
      }
      const url = new URL(line[2]!, GMAIL_ORIGIN);
      // The body of a part: what follows its own headers' blank line.
      const after = piece.slice(line.index + line[0].length);
      const inner = /\r\n\r\n([\s\S]*?)\r\n$/.exec(after)?.[1] ?? '';
      const seen: SeenRequest = { method, url: url.href, authorization: request.headers.get('authorization'), redirect: 'inside a bundle' };
      const response = url.pathname.startsWith(MAILBOX_PATH) ? await answerOne(seen, url, request.signal, inner) : error(404, 'notFound', 'Not Found');
      const retry = response.headers.get('retry-after');
      parts.push(
        `Content-Type: application/http\r\nContent-ID: <response-${id}>\r\n\r\nHTTP/1.1 ${response.status} ${response.status === 200 ? 'OK' : 'Error'}\r\nContent-Type: application/json; charset=UTF-8\r\n${retry === null ? '' : `Retry-After: ${retry}\r\n`}\r\n${await response.text()}\r\n`,
      );
    }
    const ordered = options.bundleOrder === 'reversed' ? [...parts].reverse() : parts;
    const answer = `${ordered.map((part) => `--batch_pretend_end\r\n${part}`).join('')}--batch_pretend_end--\r\n`;
    return new Response(answer, { status: 200, headers: { 'content-type': 'multipart/mixed; boundary=batch_pretend_end' } });
  }

  return {
    requests,
    calls,
    answered,
    acted,
    mailbox,
    snapshot(account) {
      const { messages, drafts, sent, changes, history, kept_from, labels, changed, ties, replaceSentMessageId } = mailbox(account);
      return { nextDraft, nextVersion, mailbox: {
        messages, drafts: [...drafts], sent, changes, history, kept_from, labels, changed, ties, replaceSentMessageId,
      } };
    },
    restore(account, state) {
      // A draft and the messages inventory must share the same object: a
      // label change or deletion in the inventory also applies to the draft.
      const { messages: inventory, drafts, sent, changes, history, kept_from, labels, changed, ties, replaceSentMessageId } = state.mailbox;
      if (mailboxes.size !== 0 || !Number.isSafeInteger(state.nextDraft) || state.nextDraft < 0 ||
          !Number.isSafeInteger(state.nextVersion) || state.nextVersion < state.nextDraft ||
          ![inventory, drafts, sent, changes, labels, changed].every(Array.isArray) ||
          !Number.isSafeInteger(history) || !Number.isSafeInteger(kept_from) || history < kept_from || kept_from < 0 ||
          (ties !== 'one_way' && ties !== 'other_way') || typeof replaceSentMessageId !== 'boolean') {
        throw new Error('The fictional provider snapshot is malformed.');
      }
      const messages = new Map(inventory.map((message) => [message.id, message]));
      const loaded = new Map(drafts.map(([id, draft]) => {
        const message = messages.get(draft.message.id);
        if (message === undefined || JSON.stringify(message) !== JSON.stringify(draft.message)) {
          throw new Error('The fictional provider draft does not match its message.');
        }
        return [id, { ...draft, message }];
      }));
      if (messages.size !== inventory.length || loaded.size !== drafts.length || sent.some(({ message }) => !messages.has(message))) {
        throw new Error('The fictional provider snapshot has conflicting identities.');
      }
      nextDraft = state.nextDraft;
      nextVersion = state.nextVersion;
      Object.assign(mailbox(account), {
        messages: inventory, drafts: loaded, sent, changes, history, kept_from, labels, changed, ties, replaceSentMessageId,
      });
    },
    async send(request, keepLate) {
      const seen: SeenRequest = { method: request.method, url: request.url, authorization: request.headers.get('authorization'), redirect: request.redirect };
      requests.push(seen);
      const url = new URL(request.url);
      if (url.origin === GMAIL_ORIGIN && url.pathname === BUNDLE_PATH && request.method === 'POST') {
        // The bundle as a whole can be answered otherwise, as one request can.
        const behaviour = await behave(seen, url, '');
        if (behaviour === 'no_answer') {
          return new Promise<Response>((_, reject) => request.signal.addEventListener('abort', () => reject(new Error('The wait ran out.')), { once: true }));
        }
        if (typeof behaviour === 'object') {
          return new Response(behaviour.body === undefined ? null : typeof behaviour.body === 'string' ? behaviour.body : JSON.stringify(behaviour.body), { status: behaviour.status, headers: { 'content-type': 'application/json', ...behaviour.headers } });
        }
        return answerBundle(request);
      }
      // The two send paths use Gmail's mailbox API. Imports and uploads
      // are never answered.
      if (/\/messages\/import$|\/messages$/.test(url.pathname) && request.method !== 'GET' || url.pathname.includes('/upload/')) {
        throw new Error(`The pretend Gmail was asked to ${request.method} ${url.pathname}: Diligent sends only through the mailbox API.`);
      }
      if (request.method === 'DELETE' && !/^\/gmail\/v1\/users\/me\/drafts\/[A-Za-z0-9_-]+$/.test(url.pathname)) {
        throw new Error(`The pretend Gmail was asked to delete ${url.pathname}: Diligent only discards individual unsent drafts.`);
      }
      if (url.origin !== GMAIL_ORIGIN || !url.pathname.startsWith(MAILBOX_PATH) || !['GET', 'POST', 'PUT', 'DELETE'].includes(request.method)) {
        throw new Error(`The pretend Gmail answers only Gmail's own mailbox address and its bundle address, and was sent ${request.method} ${url.origin}${url.pathname}.`);
      }
      return answerOne(seen, url, request.signal, request.method === 'GET' ? '' : await request.text(), keepLate);
    },
  };
}

async function withhold(signal: AbortSignal, keepLate?: () => Promise<void>): Promise<Response> {
  if (keepLate !== undefined) await keepLate();
  const error = new Error('The wait ran out.');
  if (signal.aborted) throw error;
  return new Promise<Response>((_, reject) => signal.addEventListener('abort', () => reject(error), { once: true }));
}

// The history ID of a conversation: the newest record that changed any of its messages.
function threadHistory(box: PretendMailbox, thread: string): number {
  const ids = new Set(box.messages.filter((message) => message.thread === thread).map((message) => message.id));
  const records = [...box.messages.filter((message) => message.thread === thread).map((message) => message.history), ...box.changes.filter((change) => ids.has(change.id)).map((change) => change.history)];
  return Math.max(0, ...records);
}
