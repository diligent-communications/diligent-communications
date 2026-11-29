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
// on formats promises only the ID and the labels; by default the pretend Gmail
// also gives the thread, the date and a snippet, as Gmail is seen to, and a
// test can have it give only what is promised. It cuts every answer down to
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
} as const;

const GMAIL_ORIGIN = 'https://gmail.googleapis.com';
const MAILBOX_PATH = '/gmail/v1/users/me/';

// One message in a pretend mailbox. `at` is Gmail's internal date, in
// milliseconds since 1970. `history` is the ID of the history record that
// added it: several messages added together share one record.
export type PretendMessage = { id: string; thread: string; labels: string[]; at: number; says: string; history: number; deleted: boolean };

type NewMessage = { id: string; thread?: string; labels?: string[]; at: number; says?: string };

export type PretendMailbox = {
  messages: PretendMessage[];
  // The mailbox's current history ID.
  history: number;
  // The oldest history ID Gmail still keeps history from. A start before it is answered 404.
  kept_from: number;
  // Adds a message, as mail arriving or sent, in a history record of its own, and returns it.
  add(message: NewMessage): PretendMessage;
  // Adds many messages in one history record, as one change can.
  addTogether(messages: readonly NewMessage[]): PretendMessage[];
  // Takes a message away, as deleting it for good does.
  remove(id: string): void;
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
    history,
    deleted: false,
  });
  const mailbox: PretendMailbox = {
    messages: [],
    history: 1000,
    kept_from: 0,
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
    },
    forgetHistory() {
      mailbox.history += 5;
      mailbox.kept_from = mailbox.history;
    },
  };
  return mailbox;
}

// The labels that the search words of the look back leave out.
const LEFT_OUT: Readonly<Record<string, string>> = { spam: 'SPAM', trash: 'TRASH', drafts: 'DRAFT', chats: 'CHAT' };

// Gmail's search words, as far as the pretend Gmail reads them: `after:` and
// `before:` in seconds, and `-in:` a label. A word it does not know is refused.
function searchOf(q: string): ((message: PretendMessage) => boolean) | null {
  const tests: ((message: PretendMessage) => boolean)[] = [];
  for (const word of q.split(' ').filter((part) => part !== '')) {
    const after = /^after:([0-9]{1,12})$/.exec(word);
    const before = /^before:([0-9]{1,12})$/.exec(word);
    const out = /^-in:([a-z]+)$/.exec(word);
    if (after !== null) {
      const seconds = Number(after[1]);
      tests.push((message) => Math.floor(message.at / 1000) > seconds);
    } else if (before !== null) {
      const seconds = Number(before[1]);
      tests.push((message) => Math.floor(message.at / 1000) < seconds);
    } else if (out !== null && Object.hasOwn(LEFT_OUT, out[1]!)) {
      const label = LEFT_OUT[out[1]!]!;
      tests.push((message) => !message.labels.includes(label));
    } else {
      return null;
    }
  }
  // Spam and Trash are left out of a list unless asked for, as Gmail does.
  return (message) => !message.labels.includes('SPAM') && !message.labels.includes('TRASH') && tests.every((test) => test(message));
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

  function messageOf(message: PretendMessage, format: string): Record<string, unknown> {
    if (format === 'minimal' && options.minimal !== 'everything') {
      const promised = { id: message.id, labelIds: message.labels };
      if (options.minimal === 'documented') {
        return promised;
      }
      return { ...promised, threadId: message.thread, snippet: `${message.says.slice(0, 60)} ${WORDS.snippet}`, historyId: String(message.history), internalDate: String(message.at), sizeEstimate: 900 };
    }
    const subject = `Porch steps, ${message.id} ${WORDS.subject}`;
    const sender = `Hollis Brandt <hollis@${WORDS.sender}>`;
    const body = `${message.says}\n\nThanks, Hollis. ${WORDS.body}`;
    return {
      id: message.id,
      threadId: message.thread,
      labelIds: message.labels,
      snippet: `${message.says.slice(0, 60)} ${WORDS.snippet}`,
      historyId: String(message.history),
      internalDate: String(message.at),
      sizeEstimate: body.length + 400,
      payload: {
        mimeType: 'text/plain',
        headers: [
          { name: 'Subject', value: subject },
          { name: 'From', value: sender },
        ],
        body: { size: body.length, data: base64url(body) },
      },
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
      const search = searchOf(url.searchParams.get('q') ?? '');
      const start = pageOf(url.searchParams.get('pageToken'));
      if (search === null || start === null) {
        return error(400, 'badRequest', 'Invalid value');
      }
      // Newest first, as Gmail lists, counted in what is there now.
      const listed = box.messages.filter((message) => !message.deleted && search(message)).sort((a, b) => b.at - a.at || (a.id < b.id ? 1 : -1));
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
      // Every record after the start, in order, each with every message it
      // added: drafts, chats and spam included, for the history leaves nothing out.
      const records = [...new Set(box.messages.filter((message) => message.history > from).map((message) => message.history))].sort((a, b) => a - b);
      const page = records.slice(start, start + max);
      const next = start + max < records.length ? { nextPageToken: `pretend-page-${start + max}` } : {};
      return {
        history: page.map((record) => {
          const added = box.messages.filter((message) => message.history === record);
          return {
            id: String(record),
            messages: added.map((message) => ({ id: message.id, threadId: message.thread })),
            messagesAdded: added.map((message) => ({ message: { id: message.id, threadId: message.thread, labelIds: message.labels } })),
          };
        }),
        ...next,
        historyId: String(box.history),
      };
    }
    const one = /^messages\/([A-Za-z0-9_-]+)$/.exec(path);
    if (one !== null) {
      const message = box.messages.find((candidate) => candidate.id === one[1] && !candidate.deleted);
      return message === undefined ? error(404, 'notFound', 'Requested entity was not found.') : messageOf(message, url.searchParams.get('format') ?? 'full');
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
