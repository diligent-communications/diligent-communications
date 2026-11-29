// The reader a running install has: it reads one message's words from Gmail,
// through connections, which alone holds the sign-in. One is made for each
// request, from that request's connections, so what it counts lasts one call,
// and what it remembers of a mailbox lasts one pass. See the sources
// contract, slice 4c.
import type { Reader, Reading, SourceMessage } from '../../../contracts/source-message.ts';
import type { Connections, MailboxOpened } from '../../connections/src/connections.ts';
import type { MailAnswer, MailCall } from '../../connections/src/google.ts';

// The most one call's reader asks of Gmail, and the most database queries its
// openings of mailboxes may take. An opening takes at most four queries, as
// the connections contract counts them, and one request to Google's token
// address, which is not Gmail's.
export const READER_LIMITS = { requests: 20, queries: 16 } as const;
const OPENING_QUERIES_AT_MOST = 4;

// What a mailbox that could not be opened reads as. Only Google's rejection
// of the sign-in has its own name, and a redirect; everything else could not
// be read now, which is never the same as gone.
function unopened(kind: Exclude<MailboxOpened['kind'], 'ready'>): Reading {
  if (kind === 'needs_sign_in' || kind === 'refused_address') {
    return { result: kind };
  }
  return { result: 'not_reachable' };
}

// What Gmail's answer to a read reads as. Only Gmail's own answer that it
// does not have the message is gone.
function readingOf(answer: MailAnswer): Reading {
  if (answer.kind === 'words') {
    return { result: 'read', words: answer.words };
  }
  if (answer.kind === 'gone' || answer.kind === 'refused_address') {
    return { result: answer.kind };
  }
  if (answer.kind === 'rate_limited') {
    return { result: 'rate_limited', wait_seconds: answer.wait_seconds };
  }
  return { result: 'not_reachable' };
}

// The Gmail reader for one call. Each mailbox is opened once, one at a time,
// and remembered in memory only while a read is under way. Reads that begin
// together, as one pass of a hand-over makes them, share each opening. A read
// that begins after every earlier one has ended, as when the door makes a
// clashed hand-over again, opens its mailbox afresh: so no new request goes to
// Gmail with a sign-in opened before a disconnect that landed since. A read
// already on its way when the disconnect lands still finishes. Its requests to
// Gmail and its openings' queries are counted across the whole call, every
// pass together: a message whose mailbox cannot be opened inside what is
// left, or whose read would pass the requests left, reads `not_reachable`
// this time.
export function gmailReader(connections: Connections): Reader {
  let requests = 0;
  let queries = 0;
  let underWay = 0;
  const opened = new Map<string, Promise<MailboxOpened | null>>();
  let turn: Promise<unknown> = Promise.resolve();

  function open(account: string): Promise<MailboxOpened | null> {
    let found = opened.get(account);
    if (found === undefined) {
      // Openings wait for each other, so each is counted before the next.
      found = turn.then(async () => {
        if (queries + OPENING_QUERIES_AT_MOST > READER_LIMITS.queries) {
          return null;
        }
        try {
          const result = await connections.openMailbox(account);
          queries += result.queries;
          return result;
        } catch {
          queries += OPENING_QUERIES_AT_MOST;
          return null;
        }
      });
      turn = found;
      opened.set(account, found);
    }
    return found;
  }

  async function readOne(message: SourceMessage): Promise<Reading> {
    if (message.kind !== 'mail') {
      return { result: 'not_reachable' };
    }
    const mailbox = await open(message.account);
    if (mailbox === null) {
      return { result: 'not_reachable' };
    }
    if (mailbox.kind !== 'ready') {
      return unopened(mailbox.kind);
    }
    const ask = async (request: MailCall): Promise<MailAnswer | null> => {
      if (requests >= READER_LIMITS.requests) {
        return null;
      }
      requests += 1;
      return mailbox.mailbox.ask(request);
    };
    const whole = await ask({ call: 'full', id: message.provider_id });
    if (whole === null) {
      return { result: 'not_reachable' };
    }
    if (whole.kind !== 'too_large') {
      return readingOf(whole);
    }
    // Too large to read whole: read from less, its two headers and Gmail's
    // own snippet. That answer is read like any other: if it fails, the
    // message reads as that failure, never as an empty mail.
    const less = await ask({ call: 'headers', id: message.provider_id });
    return less === null ? { result: 'not_reachable' } : readingOf(less);
  }

  return async (message: SourceMessage): Promise<Reading> => {
    underWay += 1;
    try {
      return await readOne(message);
    } finally {
      underWay -= 1;
      if (underWay === 0) {
        opened.clear();
      }
    }
  };
}
