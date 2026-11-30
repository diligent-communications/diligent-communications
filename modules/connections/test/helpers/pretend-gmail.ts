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
import type { Send } from '../../src/google.ts';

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
export type PretendMessage = { id: string; thread: string; labels: string[]; at: number; says: string; words: PretendWords | null; body: BodyShape; snippet: boolean; date: string | null; history: number; deleted: boolean };

export type PretendWords = { sender: string; subject: string; body: string };

// How a message's body is sent in the `full` format, always inside a
// multipart/mixed with an attachment whose file name carries a marker and whose
// data is not in the answer: `plain`, one text/plain part in UTF-8; `both`, a
// multipart/alternative of text/plain and text/html, the HTML holding one more
// line; `html`, text/html only; `neither`, no text at all, only an image;
// `latin1`, text/plain in ISO-8859-1, which its Content-Type names; `huge`,
// `both` with an HTML part long enough to put the answer over 256 KB.
export type BodyShape = 'plain' | 'both' | 'html' | 'neither' | 'latin1' | 'huge';

type NewMessage = { id: string; thread?: string; labels?: string[]; at: number; says?: string; words?: PretendWords; body?: BodyShape; snippet?: boolean; date?: string | null };

// A change the history records besides an added message: a message deleted
// for good, or labels added to or removed from one, each in a record of its own.
export type PretendChange = { history: number; id: string; kind: 'deleted' | 'labelAdded' | 'labelRemoved'; labels: string[] };

export type PretendMailbox = {
  messages: PretendMessage[];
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
};

// How the pretend Gmail answers one request. `answer` is as Gmail would.
// `no_answer` never answers. `{ status }` answers with that status, these
// headers and this body instead. A test may return a promise it settles later,
// to hold the answer.
export type GmailBehaviour = 'answer' | 'no_answer' | { status: number; headers?: Record<string, string>; body?: unknown };

export type SeenRequest = { method: string; url: string; authorization: string | null; redirect: string };

export type PretendGmail = {
  send: Send;
  // Every request it was sent, in order.
  requests: SeenRequest[];
  // The body of every answer it gave as Gmail would, in order.
  answered: string[];
  // The mailbox of one pretend Google account, by its lasting ID. Made empty on first use.
  mailbox(account: string): PretendMailbox;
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

// The parts of a message in the `full` format, by its body's shape, with an
// attachment whose data is not in the answer.
function partsOf(message: PretendMessage, body: string, full: boolean): Record<string, unknown>[] {
  const utf8 = new TextEncoder().encode(body);
  const plain = textPart('0.0', 'text/plain', 'UTF-8', base64url(body), utf8.length);
  const html = (extra: readonly string[]) => {
    const page = htmlOf(body, extra);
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
    body: { attachmentId: `pretend-attachment-${message.id}`, size: 48_213 },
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
  });
  const mailbox: PretendMailbox = {
    messages: [],
    changes: [],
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
  };
  return mailbox;
}

// Gmail's search words, as far as the pretend Gmail reads them: `after:` and
// `before:` in seconds, the two that are on Gmail's list of search words and
// that the program sends. A word it does not know is refused, so a word the
// program should not send is never taken for one it may. Spam and Trash are
// left out unless `includeSpamTrash` is `true`.
function searchOf(q: string, spamAndTrash: boolean): ((message: PretendMessage) => boolean) | null {
  const tests: ((message: PretendMessage) => boolean)[] = [];
  for (const word of q.split(' ').filter((part) => part !== '')) {
    const after = /^after:([0-9]{1,12})$/.exec(word);
    const before = /^before:([0-9]{1,12})$/.exec(word);
    if (after !== null) {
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

// The pretend Gmail. `behave` decides each answer: by default every request is
// answered as Gmail would. `minimal` is what one message's `minimal` format
// gives: 'seen', the default, the ID, labels, thread, date and a snippet, as
// Gmail is seen to; 'documented', the ID and labels only, which is all
// Google's page promises; or 'everything', the whole message, its subject,
// sender and body included, for a test that puts a mail's words in the
// program's hands. `fields` is 'honoured', the default, or 'ignored', for a
// test that has Gmail send more than was asked for.
export function pretendGmail(
  options: {
    behave?: (request: SeenRequest, url: URL) => GmailBehaviour | Promise<GmailBehaviour>;
    minimal?: 'seen' | 'documented' | 'everything';
    fields?: 'honoured' | 'ignored';
  } = {},
): PretendGmail {
  const mailboxes = new Map<string, PretendMailbox>();
  const requests: SeenRequest[] = [];
  const answered: string[] = [];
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
    ];
    if (format === 'metadata' && options.minimal !== 'everything') {
      // Only the headers asked for, as Google's page says of `metadataHeaders`,
      // and the snippet only when the message gives it. What the page promises
      // is the ID, the labels and those headers.
      const headers = { headers: top.filter((header) => asked.includes(header.name)) };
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

  function found(url: URL, account: string): unknown {
    const box = mailbox(account);
    const path = url.pathname.slice(MAILBOX_PATH.length);
    const max = Math.min(500, Math.max(1, Number(url.searchParams.get('maxResults') ?? '100')));
    if (path === 'profile') {
      return { emailAddress: `robin@${WORDS.address}`, messagesTotal: box.messages.length, threadsTotal: box.messages.length, historyId: String(box.history) };
    }
    if (path === 'messages') {
      const search = searchOf(url.searchParams.get('q') ?? '', url.searchParams.get('includeSpamTrash') === 'true');
      const start = pageOf(url.searchParams.get('pageToken'));
      if (search === null || start === null) {
        return error(400, 'badRequest', 'Invalid value');
      }
      // Newest first, as Gmail lists, counted in what is there now.
      const tie = box.ties === 'one_way' ? 1 : -1;
      const listed = box.messages.filter((message) => !message.deleted && search(message)).sort((a, b) => b.at - a.at || (a.id < b.id ? tie : -tie));
      const page = listed.slice(start, start + max);
      const next = start + max < listed.length ? { nextPageToken: `pretend-page-${start + max}` } : {};
      return { messages: page.map((message) => ({ id: message.id, threadId: message.thread })), ...next, resultSizeEstimate: listed.length };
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
            ...(these.length > 0 ? { messagesAdded: these.map((message) => ({ message: { id: message.id, threadId: message.thread, labelIds: message.labels } })) } : {}),
            ...(changed('deleted').length > 0 ? { messagesDeleted: changed('deleted').map((change) => ({ message: { id: change.id } })) } : {}),
            ...(changed('labelAdded').length > 0 ? { labelsAdded: changed('labelAdded').map((change) => ({ message: { id: change.id }, labelIds: change.labels })) } : {}),
            ...(changed('labelRemoved').length > 0 ? { labelsRemoved: changed('labelRemoved').map((change) => ({ message: { id: change.id }, labelIds: change.labels })) } : {}),
          };
        }),
        ...next,
        historyId: String(box.history),
      };
    }
    const one = /^messages\/([A-Za-z0-9_-]+)$/.exec(path);
    if (one !== null) {
      const message = box.messages.find((candidate) => candidate.id === one[1] && !candidate.deleted);
      return message === undefined ? error(404, 'notFound', 'Requested entity was not found.') : messageOf(message, url.searchParams.get('format') ?? 'full', url.searchParams.getAll('metadataHeaders'));
    }
    return error(404, 'notFound', 'Not Found');
  }

  return {
    requests,
    answered,
    mailbox,
    async send(request) {
      const seen: SeenRequest = { method: request.method, url: request.url, authorization: request.headers.get('authorization'), redirect: request.redirect };
      requests.push(seen);
      const url = new URL(request.url);
      if (url.origin !== GMAIL_ORIGIN || !url.pathname.startsWith(MAILBOX_PATH) || request.method !== 'GET') {
        throw new Error(`The pretend Gmail answers only Gmail's own mailbox address, and was sent ${request.method} ${url.origin}${url.pathname}.`);
      }
      const behaviour = await behave(seen, url);
      if (behaviour === 'no_answer') {
        return new Promise<Response>((_, reject) => request.signal.addEventListener('abort', () => reject(new Error('The wait ran out.')), { once: true }));
      }
      if (typeof behaviour === 'object') {
        return new Response(behaviour.body === undefined ? null : JSON.stringify(behaviour.body), { status: behaviour.status, headers: { 'content-type': 'application/json', ...behaviour.headers } });
      }
      const account = accountOf(seen.authorization);
      if (account === null) {
        return error(401, 'authError', 'Invalid Credentials');
      }
      const answer = found(url, account);
      if (answer instanceof Response) {
        return answer;
      }
      const body = options.fields === 'ignored' ? answer : cut(answer, fieldsOf(url.searchParams.get('fields') ?? ''));
      answered.push(JSON.stringify(body));
      return json(200, body);
    },
  };
}
