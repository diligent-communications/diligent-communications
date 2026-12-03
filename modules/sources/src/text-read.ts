// Reading kept texts back (S6): a page of conversations, newest first, with a
// search of the kept words, and a page of one conversation's texts. Both are
// reads at Prepare, as `sort_next` is: they carry a text's words. A device
// may call neither. Every query selects only texts whose words may still be
// returned, and every answer that returns words ends its landing with the same
// release guard as the hand-over and `source_open`.
import type { Answer, Operation, Work, Outcome } from '../../../contracts/operation.ts';
import { isProviderId, SOURCE_LIMITS } from '../../../contracts/source-message.ts';
import { isId } from '../../../contracts/who.ts';
import type { Store } from '../../store/src/store.ts';
import { LIVE_TEXT, stillReturnableTexts } from './sources.ts';

// The bounds of one read. Each was chosen while building and is a proposal.
export const TEXT_READ_LIMITS = {
  // Conversations on one page unless the caller says, and the most it may ask.
  conversations: 25,
  conversationsMost: 50,
  // Texts on one page of a conversation unless the caller says, and the most.
  texts: 50,
  textsMost: 50,
  // A page of a conversation stops before its stored UTF-8 bytes of party,
  // sender and words pass this, so a page of long texts stays small. It always
  // holds at least one text.
  pageBytes: 200_000,
  // How many characters of a conversation's newest text its row shows.
  preview: 200,
  // The longest search.
  search: 200,
} as const;

// Where a page carries on from: the time and ID of the last row given, which
// hold no words. Rows come newest first, and the next page is older.
const PAGE = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)\/([a-z0-9]{1,64})$/;
const PAGE_LIMIT = 89;

const OLDER = '(m.happened_at < ? OR (m.happened_at = ? AND m.id < ?))';
const OLDER_ROW = '(happened_at < ? OR (happened_at = ? AND message < ?))';
const BYTES = 'length(CAST(w."with" AS BLOB)) + length(CAST(w.sender AS BLOB)) + length(CAST(w.words AS BLOB))';

export const textReadOperations: readonly Operation[] = [
  {
    name: 'text_threads',
    part: 'sources',
    meaning:
      "A page of the conversations of kept texts, newest first, each with the start of its newest text. With search, only the conversations with a kept text whose party, sender or words hold the search, each with the start of its newest such text. Texts past their year are left out.",
    level: 'prepare',
    changes: false,
    request_id: false,
    input: {
      line: { kind: 'text', meaning: 'The ID of one line. Every line when not given.', required: false, max: 64 },
      search: {
        kind: 'text',
        meaning: 'Words to find in a text, its party or its sender. Letters A to Z match either case.',
        required: false,
        max: TEXT_READ_LIMITS.search,
      },
      page: { kind: 'text', meaning: 'The page to carry on from, as next said.', required: false, max: PAGE_LIMIT },
      size: {
        kind: 'count',
        meaning: `How many conversations on the page, ${TEXT_READ_LIMITS.conversations} unless given.`,
        required: false,
        min: 1,
        max: TEXT_READ_LIMITS.conversationsMost,
      },
    },
    results: {
      listed: 'The page: the conversations in order, newest first, and next when there are older ones.',
    },
  },
  {
    name: 'text_thread',
    part: 'sources',
    meaning:
      "A page of one conversation's kept texts with their words, oldest first, newest page first. The conversation is a line's thread, or the conversation a text is in. Texts past their year are left out.",
    level: 'prepare',
    changes: false,
    request_id: false,
    input: {
      line: { kind: 'text', meaning: 'The ID of the line.', required: true, max: 64 },
      thread: { kind: 'text', meaning: "The phone's ID for the thread. Give this or message.", required: false, max: SOURCE_LIMITS.provider_id },
      message: { kind: 'text', meaning: 'The ID of a text in the conversation. Give this or thread.', required: false, max: 64 },
      page: { kind: 'text', meaning: 'The older page to carry on from, as next said.', required: false, max: PAGE_LIMIT },
      size: {
        kind: 'count',
        meaning: `At most how many texts on the page, ${TEXT_READ_LIMITS.texts} unless given. A page of long texts holds fewer.`,
        required: false,
        min: 1,
        max: TEXT_READ_LIMITS.textsMost,
      },
    },
    results: {
      thread: 'The page: the texts in order, oldest first, and next when there are older ones.',
      unknown_thread: 'No kept text on that line is in that conversation.',
    },
  },
];

export type ConversationRow = {
  line: string;
  thread: string | null;
  message: string;
  happened_at: string;
  direction: 'in' | 'out';
  with: string;
  sender: string;
  words: string;
  words_cut: boolean;
  attachments: number;
};

export type ThreadText = {
  message: string;
  happened_at: string;
  direction: 'in' | 'out';
  with: string;
  sender: string;
  words: string;
  attachments: number;
};

function invalid(operation: string, field: string, rule: string): Outcome {
  return { answer: { result: 'invalid_input', description: `For \`${operation}\`, \`${field}\` ${rule}.` } };
}

function pageOf(value: unknown): [string, string] | null | undefined {
  if (value === undefined) return null;
  const found = PAGE.exec(String(value));
  return found === null ? undefined : [found[1]!, found[2]!];
}

const pageAfter = (row: { happened_at: string; message: string }) => `${row.happened_at}/${row.message}`;

// A search as a LIKE pattern: its own `%`, `_` and `\` are matched as they are.
function likeOf(search: string): string {
  return `%${search.replace(/[\\%_]/g, (mark) => `\\${mark}`)}%`;
}

// The answer, released only while every text it shows can still be returned:
// the guard reads the database clock once, as the last statement of the
// landing. A clash runs the read again, on the texts as they then are.
function released(answer: Answer, messages: readonly string[]): Outcome {
  return messages.length === 0 ? { answer } : { answer, finalCheck: stillReturnableTexts(messages) };
}

export function textReadWork(store: Store): Readonly<Record<string, Work>> {
  return {
    async text_threads({ input }) {
      if (input.line !== undefined && !isId(input.line)) {
        return invalid('text_threads', 'line', 'must be an ID');
      }
      const page = pageOf(input.page);
      if (page === undefined) {
        return invalid('text_threads', 'page', 'must be the value next gave');
      }
      const size = (input.size as number | undefined) ?? TEXT_READ_LIMITS.conversations;
      const search = input.search as string | undefined;
      const values: (string | number)[] = [];
      let where = LIVE_TEXT;
      if (input.line !== undefined) {
        where += ' AND m.account = ?';
        values.push(String(input.line));
      }
      if (search !== undefined) {
        where += ` AND (w.words LIKE ? ESCAPE '\\' OR w."with" LIKE ? ESCAPE '\\' OR w.sender LIKE ? ESCAPE '\\')`;
        const like = likeOf(search);
        values.push(like, like, like);
      }
      // A text with no thread from the phone is a conversation of its own.
      // The newest of each conversation stands for it: with a search, the
      // newest that matches. Pages follow that text's time and ID.
      const rows = await store.rows<Omit<ConversationRow, 'words_cut'> & { words_cut: number }>(
        `SELECT message, line, thread, happened_at, direction, "with", sender, words, words_cut, attachments FROM (
           SELECT m.id AS message, m.account AS line, m.thread, m.happened_at, w.direction, w."with", w.sender,
             substr(w.words, 1, ${TEXT_READ_LIMITS.preview}) AS words, length(w.words) > ${TEXT_READ_LIMITS.preview} AS words_cut, w.attachments,
             row_number() OVER (PARTITION BY m.account, m.thread, CASE WHEN m.thread IS NULL THEN m.id END ORDER BY m.happened_at DESC, m.id DESC) AS place
           FROM sources_messages AS m JOIN sources_words AS w ON w.message = m.id
           WHERE ${where}
         )
         WHERE place = 1${page === null ? '' : ` AND ${OLDER_ROW}`}
         ORDER BY happened_at DESC, message DESC LIMIT ?`,
        ...values,
        ...(page === null ? [] : [page[0], page[0], page[1]]),
        size + 1,
      );
      const conversations: ConversationRow[] = rows.slice(0, size).map((row) => ({ ...row, words_cut: row.words_cut === 1 }));
      const next = rows.length > size ? pageAfter(conversations.at(-1)!) : null;
      const about = search === undefined ? 'Kept text conversations' : 'Kept text conversations with a text that holds the search';
      return released(
        { result: 'listed', description: `${about}: ${conversations.length} on this page${next === null ? '' : ', with more after it'}.`, conversations, next },
        conversations.map((row) => row.message),
      );
    },

    async text_thread({ input }) {
      if (!isId(input.line)) {
        return invalid('text_thread', 'line', 'must be an ID');
      }
      if ((input.thread === undefined) === (input.message === undefined)) {
        return invalid('text_thread', 'thread', 'or `message` must be given, and not both');
      }
      if (input.thread !== undefined && !isProviderId(input.thread)) {
        return invalid('text_thread', 'thread', 'must be a phone thread ID');
      }
      if (input.message !== undefined && !isId(input.message)) {
        return invalid('text_thread', 'message', 'must be an ID');
      }
      const page = pageOf(input.page);
      if (page === undefined) {
        return invalid('text_thread', 'page', 'must be the value next gave');
      }
      const line = input.line;
      const size = (input.size as number | undefined) ?? TEXT_READ_LIMITS.texts;
      const unknown = { answer: { result: 'unknown_thread', description: `No kept text on the line ${line} is in that conversation.` } };

      // A text named finds its conversation: its thread, or itself alone. It
      // must itself still be kept.
      let thread = (input.thread as string | undefined) ?? null;
      let alone: string | null = null;
      if (input.message !== undefined) {
        const [named] = await store.rows<{ thread: string | null }>(
          `SELECT m.thread FROM sources_messages AS m JOIN sources_words AS w ON w.message = m.id
           WHERE m.id = ? AND m.account = ? AND ${LIVE_TEXT}`,
          String(input.message),
          line,
        );
        if (named === undefined) return unknown;
        thread = named.thread;
        alone = named.thread === null ? String(input.message) : null;
      }

      // One query: the newest texts of the conversation older than the page,
      // at most one more than the page holds, read in the index's order. The
      // running total of their stored bytes stops the page at its budget.
      const rows = await store.rows<ThreadText & { fetched: number }>(
        `SELECT message, happened_at, direction, "with", sender, words, attachments, fetched FROM (
           SELECT *, sum(bytes) OVER (ORDER BY happened_at DESC, message DESC ROWS UNBOUNDED PRECEDING) - bytes AS before,
             count(*) OVER () AS fetched
           FROM (
             SELECT m.id AS message, m.happened_at, w.direction, w."with", w.sender, w.words, w.attachments, ${BYTES} AS bytes
             FROM sources_messages AS m JOIN sources_words AS w ON w.message = m.id
             WHERE m.kind = 'text' AND m.account = ? AND ${alone === null ? 'm.thread = ?' : 'm.id = ?'} AND ${LIVE_TEXT}${page === null ? '' : ` AND ${OLDER}`}
             ORDER BY m.happened_at DESC, m.id DESC LIMIT ?
           )
         )
         WHERE before < ${TEXT_READ_LIMITS.pageBytes}
         ORDER BY happened_at DESC, message DESC LIMIT ?`,
        line,
        alone ?? thread!,
        ...(page === null ? [] : [page[0], page[0], page[1]]),
        size + 1,
        size,
      );
      if (rows.length === 0 && page === null) return unknown;
      const fetched = rows[0]?.fetched ?? 0;
      const texts: ThreadText[] = rows.map((row) => ({
        message: row.message, happened_at: row.happened_at, direction: row.direction, with: row.with,
        sender: row.sender, words: row.words, attachments: row.attachments,
      }));
      const next = fetched > texts.length ? pageAfter(texts.at(-1)!) : null;
      texts.reverse();
      return released(
        {
          result: 'thread',
          description: `Kept texts of a conversation on the line ${line}: ${texts.length} on this page${next === null ? '' : ', with older ones before them'}.`,
          line,
          thread,
          texts,
          next,
        },
        texts.map((text) => text.message),
      );
    },
  };
}
