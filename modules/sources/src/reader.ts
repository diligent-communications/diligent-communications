// The reader a running install has: it reads one message's words from Gmail,
// through connections, which alone holds the sign-in. One is made for each
// request, from that request's connections, so what it counts lasts one call,
// and what it remembers of a mailbox lasts one pass of one hand-over. See the
// sources contract, slice 4c.
import type { Reader, Reading, SourceMessage } from '../../../contracts/source-message.ts';
import type { Connections, MailboxOpened } from '../../connections/src/connections.ts';
import type { MailAnswer, MailCall } from '../../connections/src/google.ts';

// The most one call's reader asks of Gmail, and the most database queries its
// openings of mailboxes and its checks before a second read may take. An
// opening takes at most four queries, as the connections contract counts
// them, and one request to Google's token address, which is not Gmail's. A
// check that a mailbox is still connected takes one.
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

// The reader of one call: what every pass of a hand-over in the call reads
// through. `pass()` makes the reader of one pass. The door calls an
// operation's work again after a clash, and one request can carry several
// tool calls at once, so each time sorting's work runs it reads through a
// pass of its own (see host's parts.ts).
export type CallReader = { pass(): Reader };

// The Gmail reader for one call. Its requests to Gmail and its queries are
// counted across the whole call, every pass and every tool call of the request
// together. Its openings wait for each other, and each reserves the four
// queries it may take before it starts, giving back what it did not use when
// it ends, so reads running at once never pass the limit: a message whose
// mailbox cannot be opened inside what is left, or whose read would pass the
// requests left, reads `not_reachable` this time. A message too large to read
// whole is asked for again only once one query has found its mailbox still
// connected at the version it was opened with, so no request goes to Gmail
// with a sign-in opened before a disconnect or a sign-in again that landed
// while the first answer was read. A pass opens each mailbox once and remembers it,
// in memory only, for its own reads and no other's. So a pass made again
// after a clash, or another tool call's pass, opens its mailbox afresh, and no
// new request goes to Gmail with a sign-in opened before a disconnect that
// landed since. A read already on its way when the disconnect lands still
// finishes.
export function gmailReader(connections: Connections): CallReader {
  let requests = 0;
  let queries = 0;
  let turn: Promise<void> = Promise.resolve();

  function opening(account: string): Promise<MailboxOpened | null> {
    const found = turn.then(async () => {
      if (queries + OPENING_QUERIES_AT_MOST > READER_LIMITS.queries) {
        return null;
      }
      // Reserved before it starts; what it did not use is given back. One
      // that threw keeps all four counted.
      queries += OPENING_QUERIES_AT_MOST;
      try {
        const result = await connections.openMailbox(account);
        queries += result.queries - OPENING_QUERIES_AT_MOST;
        return result;
      } catch {
        return null;
      }
    });
    // The queue keeps the order only: it holds on to no mailbox.
    turn = found.then(
      () => undefined,
      () => undefined,
    );
    return found;
  }

  function pass(): Reader {
    const opened = new Map<string, Promise<MailboxOpened | null>>();
    const open = (account: string): Promise<MailboxOpened | null> => {
      let found = opened.get(account);
      if (found === undefined) {
        found = opening(account);
        opened.set(account, found);
      }
      return found;
    };
    return async (message: SourceMessage): Promise<Reading> => {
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
      // own snippet when it gives one. That answer is read like any other: if
      // it fails, the message reads as that failure, never as an empty mail.
      // First the mailbox must still be connected with the sign-in it was
      // opened with, which takes one query of what is left.
      if (requests >= READER_LIMITS.requests || queries + 1 > READER_LIMITS.queries) {
        return { result: 'not_reachable' };
      }
      queries += 1;
      const still = await mailbox.mailbox.isStillConnected().catch(() => false);
      if (!still) {
        return { result: 'not_reachable' };
      }
      const less = await ask({ call: 'headers', id: message.provider_id });
      return less === null ? { result: 'not_reachable' } : readingOf(less);
    };
  }

  return { pass };
}
