// Reading mail for the Mail tab: one place's page of conversations, what
// changed since a change number, the labels and their counts, and one
// conversation. Every request goes to Gmail through connections' open mailbox,
// and nothing of what Gmail answers is kept: these are reads, so the door keeps
// no answer and writes no line, and this file hands the door no write. The
// rules are the sources contract's, slice "reading mail for the Mail tab".
import type { Answer, Operation, Outcome, Work } from '../../../contracts/operation.ts';
import type { Caller } from '../../../contracts/who.ts';
import type { Connections, Mailbox } from '../../connections/src/connections.ts';
import { BATCH_PARTS, LABEL_ID, PAGE_TOKEN_LIMIT, QUERY_LIMIT, THREAD_PAGE_SIZE } from '../../connections/src/google.ts';
import type { LabelSeen, ListedThread, MailAnswer, MailCall, ThreadMessage } from '../../connections/src/google.ts';
import type { AttachmentSeen } from '../../connections/src/mail-words.ts';
import { settingsOf } from '../../store/src/settings.ts';
import type { Store } from '../../store/src/store.ts';

// The bounds of one call (proposals made while building).
export const MAIL_READ_LIMITS = {
  // Conversations on one page unless the caller says, and the most a caller may give as known.
  size: 25,
  known: THREAD_PAGE_SIZE,
  // Messages read whole in one conversation: the most asked for, and how many when none is named.
  open: 10,
  open_default: 5,
  // Requests sent one at a time when a bundle was too long to read.
  alone: 10,
  // Labels counted on one page of `mail_labels`, beside the three tabs' estimates.
  counted: 40,
  // Pages of changes followed in one call.
  change_pages: 3,
  // The longest search a caller gives, and the longest name of a sender kept on a row.
  search: 500,
  name: 100,
  // Senders named on one row.
  senders: 3,
} as const;

// Where a page of conversations comes from: the labels it must have, Gmail's
// search words, and whether Spam and Trash are in it. The tabs are found by
// Gmail's own search words, as its search help lists them, so a tab is what
// Gmail's own box shows for those words. Updates takes in Social and Forums,
// so the three tabs hold the whole inbox between them.
type Where = { labels: readonly string[]; q: string | null; spam_trash: boolean; about: string };

export const PLACES = {
  primary: { labels: ['INBOX'], q: 'category:primary', spam_trash: false, about: 'Primary' },
  updates: { labels: ['INBOX'], q: '{category:updates category:social category:forums}', spam_trash: false, about: 'Updates' },
  promotions: { labels: ['INBOX'], q: 'category:promotions', spam_trash: false, about: 'Promotions' },
  inbox: { labels: ['INBOX'], q: null, spam_trash: false, about: 'the Inbox' },
  starred: { labels: ['STARRED'], q: null, spam_trash: false, about: 'Starred' },
  important: { labels: ['IMPORTANT'], q: null, spam_trash: false, about: 'Important' },
  sent: { labels: ['SENT'], q: null, spam_trash: false, about: 'Sent' },
  drafts: { labels: ['DRAFT'], q: null, spam_trash: false, about: 'Drafts' },
  all: { labels: [], q: null, spam_trash: false, about: 'All Mail' },
  spam: { labels: ['SPAM'], q: null, spam_trash: true, about: 'Spam' },
  trash: { labels: ['TRASH'], q: null, spam_trash: true, about: 'Trash' },
} as const satisfies Record<string, Where>;

export type Place = keyof typeof PLACES;
const TABS = ['primary', 'updates', 'promotions'] as const;

// The folders `mail_labels` counts, in the order the Mail tab shows them,
// beside the person's own labels.
export const FOLDER_LABELS = ['INBOX', 'STARRED', 'IMPORTANT', 'SENT', 'DRAFT', 'SPAM', 'TRASH'] as const;

const MAIL_ID = /^[A-Za-z0-9_-]{1,200}$/;
const HISTORY_ID = /^[0-9]{1,30}$/;

const account = { kind: 'text', meaning: "The ID of the mailbox, as account_list gives it.", required: true, max: 64 } as const;

// What every mail read answers when it could not read the mailbox, beside its own results.
export const COMMON_RESULTS = {
  unknown_account: 'No account has that ID.',
  disconnected: 'The mailbox is disconnected.',
  needs_sign_in: "Google rejected the mailbox's sign-in, so it needs to be signed in again.",
  setup_refused: "Google refused the mailbox's Google set-up.",
  unreadable: "This install's key cannot open the mailbox's sign-in.",
  not_reachable: 'Gmail could not be reached for the mailbox now.',
  refused_address: 'Gmail answered with an address elsewhere, which was not followed.',
  rate_limited: 'Gmail asked for a wait before more requests. wait_seconds is the wait, when Gmail gave one.',
  domain_policy: "The administrator of the mailbox's organisation does not let this app reach Gmail.",
  reference_level:
    "At this install's handover level, reference, Diligent asks Google nothing for an agent: the agent reads the mail through Google's own connection.",
} as const;

export const mailReadOperations: readonly Operation[] = [
  {
    name: 'mail_labels',
    part: 'sources',
    meaning:
      "A mailbox's folders and labels, each with how many conversations it holds and how many are unread, and the three inbox tabs with Gmail's estimate of how many are unread. Read live from Gmail; nothing is kept.",
    level: 'read',
    changes: false,
    request_id: false,
    input: {
      account,
      page: { kind: 'text', meaning: 'Where the counts carry on from, as next said. The first page when not given.', required: false, max: 6 },
    },
    results: { labels: 'The folders and labels, and the tabs, with their counts.', ...COMMON_RESULTS },
  },
  {
    name: 'mail_changes',
    part: 'sources',
    meaning:
      "What changed in a mailbox since a change number: the conversations and labels that changed, and the mailbox's change number now. With no since, only the change number now, to start from.",
    level: 'read',
    changes: false,
    request_id: false,
    input: {
      account,
      since: { kind: 'text', meaning: 'The change number to look from, as history_id said before.', required: false, max: 30 },
      page: { kind: 'text', meaning: 'Where the changes carry on from, as next said, with the same since.', required: false, max: PAGE_TOKEN_LIMIT },
    },
    results: {
      start: "The mailbox's change number now, to look for changes from.",
      changes: 'The conversations and labels that changed, and the change number now.',
      too_old: 'Gmail no longer keeps the changes from that number, so every place must be read again.',
      page_refused: 'Gmail would not take that page.',
      ...COMMON_RESULTS,
    },
  },
  {
    name: 'mail_list',
    part: 'sources',
    meaning:
      "One page of a mailbox's conversations, newest first, in one place, one label, or a search in Gmail's own search words. A conversation the caller already holds at the same change number is named, not read again. Read live from Gmail; nothing is kept.",
    level: 'prepare',
    changes: false,
    request_id: false,
    input: {
      account,
      place: { kind: 'choice', meaning: 'A tab or folder.', required: false, choices: Object.keys(PLACES) },
      label: { kind: 'text', meaning: 'The ID of a label, as mail_labels gives it.', required: false, max: 100 },
      search: { kind: 'text', meaning: "Gmail's own search words.", required: false, max: MAIL_READ_LIMITS.search },
      page: { kind: 'text', meaning: 'The page to carry on from, as next said.', required: false, max: PAGE_TOKEN_LIMIT },
      size: { kind: 'count', meaning: `How many conversations on the page, ${MAIL_READ_LIMITS.size} unless given.`, required: false, min: 1, max: THREAD_PAGE_SIZE },
      known: {
        kind: 'text',
        meaning: `The conversations the caller holds, as their ID and change number, thread:number, separated by commas, at most ${MAIL_READ_LIMITS.known}.`,
        required: false,
        max: MAIL_READ_LIMITS.known * 232,
      },
    },
    results: {
      listed: 'The page: the conversations in order, a row for each one read, and the ones the same as known.',
      page_refused: 'Gmail would not take that page.',
      ...COMMON_RESULTS,
    },
  },
  {
    name: 'thread_get',
    part: 'sources',
    meaning:
      'One conversation: each message with who it is from and to, when, and its snippet, and the ones asked for read whole. Read live from Gmail; nothing is kept. An agent is given text only.',
    level: 'prepare',
    changes: false,
    request_id: false,
    input: {
      account,
      thread: { kind: 'text', meaning: "The conversation's ID, as mail_list gives it.", required: true, max: 200 },
      open: {
        kind: 'text',
        meaning: `The messages to read whole, by their IDs separated by commas, at most ${MAIL_READ_LIMITS.open}. When not given, the newest and the unread, at most ${MAIL_READ_LIMITS.open_default}.`,
        required: false,
        max: MAIL_READ_LIMITS.open * 201,
      },
      formatted: { kind: 'yes_no', meaning: "Also give each message's HTML, to show it formatted. Never given to an agent.", required: false },
    },
    results: { thread: 'The conversation, with the messages asked for read whole.', gone: 'Gmail no longer has the conversation.', ...COMMON_RESULTS },
  },
];

export type Failure = Exclude<keyof typeof COMMON_RESULTS, 'reference_level'>;

function says(result: string, description: string, fields: Record<string, unknown> = {}): Outcome {
  return { answer: { result, description, ...fields } as Answer };
}

// The answer for a mailbox that could not be read, in words that name it.
export function failed(kind: Failure, account: string, wait: number | null = null): Outcome {
  const words: Record<Failure, string> = {
    unknown_account: `No account has the ID ${account}.`,
    disconnected: `The mailbox ${account} is disconnected.`,
    needs_sign_in: `Google rejected the sign-in of the mailbox ${account}, so it needs to be signed in again.`,
    setup_refused: `Google refused the Google set-up of the mailbox ${account}.`,
    unreadable: `This install's key cannot open the sign-in of the mailbox ${account}.`,
    not_reachable: `Gmail could not be reached for the mailbox ${account} now.`,
    refused_address: `Gmail answered for the mailbox ${account} with an address elsewhere, which was not followed.`,
    rate_limited: `Gmail asked for a wait before more requests for the mailbox ${account}.`,
    domain_policy: `The administrator of the organisation of the mailbox ${account} does not let this app reach Gmail.`,
  };
  return says(kind, words[kind], kind === 'rate_limited' ? { wait_seconds: wait } : {});
}

// What an answer of Gmail's that is not the one asked for means.
function failedBy(answer: MailAnswer, account: string): Outcome {
  if (answer.kind === 'rate_limited') {
    return failed('rate_limited', account, answer.wait_seconds);
  }
  if (answer.kind === 'domain_policy' || answer.kind === 'refused_address') {
    return failed(answer.kind, account);
  }
  return failed('not_reachable', account);
}

// The handover level decides only what an agent is given: at `reference`
// nothing an agent asks makes a request to Google, the renewal of the sign-in
// included, so this is decided before the mailbox is opened.
async function atReference(store: Store, caller: Caller): Promise<boolean> {
  return caller.kind === 'agent' && (await settingsOf(store)).handover_level === 'reference';
}

function referenceLevel(account: string): Outcome {
  return says('reference_level', `At this install's handover level, reference, Diligent asks Google nothing for an agent: the mail of the mailbox ${account} is read through Google's own connection.`);
}

// The mailbox, open for this call, or the answer that says why it is not.
async function opened(connections: Connections, account: string): Promise<{ mailbox: Mailbox } | { outcome: Outcome }> {
  const open = await connections.openMailbox(account);
  return open.kind === 'ready' ? { mailbox: open.mailbox } : { outcome: failed(open.kind, account) };
}

// Asks for these requests in bundles of BATCH_PARTS, and those of a bundle
// too long to read one at a time, at most MAIL_READ_LIMITS.alone of them; the
// rest are `not_reachable` this time.
async function askEach(mailbox: Mailbox, requests: readonly MailCall[]): Promise<MailAnswer[]> {
  // One request goes alone: a bundle of one is one request more to unwrap.
  if (requests.length === 1) {
    return [await mailbox.ask(requests[0]!)];
  }
  const answers: MailAnswer[] = [];
  for (let from = 0; from < requests.length; from += BATCH_PARTS) {
    answers.push(...(await mailbox.askAll(requests.slice(from, from + BATCH_PARTS))));
  }
  let alone = 0;
  for (const [index, answer] of answers.entries()) {
    if (answer.kind === 'ask_alone') {
      answers[index] = alone < MAIL_READ_LIMITS.alone ? await mailbox.ask(requests[index]!) : { kind: 'not_reachable' };
      alone += 1;
    }
  }
  return answers;
}

// The name of a sender, from a From header: the display name when there is
// one, else the address, cut at MAIL_READ_LIMITS.name.
export function senderName(from: string): string {
  const match = /^\s*"?([^"<]*?)"?\s*<([^>]*)>\s*$/.exec(from);
  const name = match === null ? from.trim() : match[1]!.trim() !== '' ? match[1]!.trim() : match[2]!.trim();
  return name.slice(0, MAIL_READ_LIMITS.name);
}

function iso(at: number | null): string | null {
  return at === null ? null : new Date(at).toISOString();
}

// The messages of a conversation, oldest first. Gmail's page does not promise
// their order, so they are put in order by their time, and those with none
// keep their place at the start.
function inOrder(messages: readonly ThreadMessage[]): ThreadMessage[] {
  return [...messages].sort((a, b) => (a.happened_at ?? 0) - (b.happened_at ?? 0));
}

export type MailRow = {
  thread: string;
  draft?: string;
  history_id: string | null;
  from: string[];
  subject: string;
  snippet: string;
  at: string | null;
  count: number;
  labels: string[];
  unread: boolean;
};

// One row of a page: who wrote in the conversation, its subject, Gmail's
// snippet, when its newest message came, how many there are, its labels,
// which Gmail's page on labels says are "labels that exist on any message
// within the thread", and whether it is unread.
export function rowOf(listed: ListedThread, thread: Extract<MailAnswer, { kind: 'thread' }>): MailRow {
  const messages = inOrder(thread.messages);
  const from: string[] = [];
  for (const message of messages) {
    const name = senderName(message.from);
    if (name !== '' && !from.includes(name) && from.length < MAIL_READ_LIMITS.senders) {
      from.push(name);
    }
  }
  const labels = [...new Set(messages.flatMap((message) => message.labels))];
  return {
    thread: listed.id,
    history_id: thread.history_id ?? listed.history_id,
    from,
    subject: messages.find((message) => message.subject !== '')?.subject ?? '',
    snippet: listed.snippet,
    at: iso(messages.at(-1)?.happened_at ?? null),
    count: messages.length,
    labels,
    unread: labels.includes('UNREAD'),
  };
}

// The pairs a caller says it holds, or null when they are not of their form.
export function knownOf(value: unknown): Map<string, string> | null {
  const known = new Map<string, string>();
  if (value === undefined) {
    return known;
  }
  const pairs = String(value).split(',');
  if (pairs.length > MAIL_READ_LIMITS.known) {
    return null;
  }
  for (const pair of pairs) {
    const [thread, history, ...rest] = pair.split(':');
    if (rest.length > 0 || thread === undefined || history === undefined || !MAIL_ID.test(thread) || !HISTORY_ID.test(history)) {
      return null;
    }
    known.set(thread, history);
  }
  return known;
}

// Message IDs separated by commas, at most `most`, or null.
export function idsOf(value: unknown, most: number): string[] | null {
  const ids = String(value).split(',');
  return ids.length <= most && ids.every((id) => MAIL_ID.test(id)) ? [...new Set(ids)] : null;
}

// Where a page comes from, from exactly one of place, label and search.
function whereOf(input: Record<string, unknown>): Where | null {
  const given = ['place', 'label', 'search'].filter((name) => input[name] !== undefined);
  if (given.length !== 1) {
    return null;
  }
  if (input.place !== undefined) {
    return PLACES[input.place as Place];
  }
  if (input.label !== undefined) {
    const label = String(input.label);
    return LABEL_ID.test(label) ? { labels: [label], q: null, spam_trash: label === 'SPAM' || label === 'TRASH', about: `the label ${label}` } : null;
  }
  const search = String(input.search);
  return search.length <= QUERY_LIMIT ? { labels: [], q: search, spam_trash: false, about: 'the search' } : null;
}

function invalid(description: string): Outcome {
  return says('invalid_input', description);
}

export function mailReadWork(store: Store, connections: Connections): Readonly<Record<string, Work>> {
  return {
    async mail_labels({ caller, input }) {
      const id = String(input.account);
      const offset = input.page === undefined ? 0 : /^[0-9]{1,6}$/.test(String(input.page)) ? Number(input.page) : null;
      if (offset === null) {
        return invalid('page must be the number next gave.');
      }
      if (await atReference(store, caller)) {
        return referenceLevel(id);
      }
      const open = await opened(connections, id);
      if ('outcome' in open) {
        return open.outcome;
      }
      const listed = await open.mailbox.ask({ call: 'labels' });
      if (listed.kind !== 'labels') {
        return failedBy(listed, id);
      }
      // The folders, in their order, then the person's own labels by name.
      const folders = FOLDER_LABELS.flatMap((folder) => listed.labels.filter((label) => label.id === folder));
      const own = listed.labels.filter((label) => label.type === 'user').sort((a, b) => a.name.localeCompare(b.name));
      const all: LabelSeen[] = [...folders, ...own];
      // A label the person hid from Gmail's label list is named and not counted.
      const shown = all.filter((label) => label.shown);
      const counted = shown.slice(offset, offset + MAIL_READ_LIMITS.counted);
      const tabs = offset === 0 ? TABS : [];
      const answers = await askEach(open.mailbox, [
        ...counted.map((label): MailCall => ({ call: 'label', id: label.id })),
        ...tabs.map((tab): MailCall => ({ call: 'estimate', labels: PLACES[tab].labels, q: `${PLACES[tab].q} is:unread` })),
      ]);
      const counts = new Map<string, { threads: number | null; unread: number | null }>();
      counted.forEach((label, index) => {
        const answer = answers[index]!;
        if (answer.kind === 'label') {
          counts.set(label.id, { threads: answer.threads, unread: answer.unread });
        }
      });
      const next = offset + MAIL_READ_LIMITS.counted < shown.length ? String(offset + MAIL_READ_LIMITS.counted) : null;
      return says('labels', `The folders and labels of the mailbox ${id}: ${all.length}, ${counts.size} counted on this page.`, {
        labels: all.map((label) => ({
          id: label.id,
          name: label.name,
          kind: label.type === 'user' ? 'label' : 'folder',
          shown: label.shown,
          threads: counts.get(label.id)?.threads ?? null,
          unread: counts.get(label.id)?.unread ?? null,
        })),
        tabs: tabs.map((tab, index) => {
          const answer = answers[counted.length + index]!;
          return { place: tab, unread_about: answer.kind === 'estimate' ? answer.estimate : null };
        }),
        next,
      });
    },

    async mail_changes({ caller, input }) {
      const id = String(input.account);
      const since = input.since === undefined ? null : String(input.since);
      if (since !== null && !HISTORY_ID.test(since)) {
        return invalid('since must be the digits of a change number.');
      }
      if (await atReference(store, caller)) {
        return referenceLevel(id);
      }
      const open = await opened(connections, id);
      if ('outcome' in open) {
        return open.outcome;
      }
      if (since === null) {
        const profile = await open.mailbox.ask({ call: 'profile' });
        return profile.kind === 'profile'
          ? says('start', `The change number of the mailbox ${id} now.`, { history_id: profile.history_id })
          : failedBy(profile, id);
      }
      const threads = new Set<string>();
      const labels = new Set<string>();
      let unplaced = false;
      let page = input.page === undefined ? null : String(input.page);
      let history = since;
      for (let pages = 0; pages < MAIL_READ_LIMITS.change_pages; pages += 1) {
        const changed = await open.mailbox.ask({ call: 'changes', start: since, page });
        if (changed.kind === 'too_old') {
          return says('too_old', `Gmail no longer keeps the changes of the mailbox ${id} from ${since}, so every place must be read again.`);
        }
        if (changed.kind === 'page_refused') {
          return says('page_refused', `Gmail would not take that page of the changes of the mailbox ${id}.`);
        }
        if (changed.kind !== 'changes') {
          return failedBy(changed, id);
        }
        changed.threads.forEach((thread) => threads.add(thread));
        changed.labels.forEach((label) => labels.add(label));
        unplaced ||= changed.unplaced;
        history = changed.history_id;
        page = changed.next;
        if (page === null) {
          break;
        }
      }
      return says('changes', `Changes in the mailbox ${id} since ${since}: ${threads.size} conversations.`, {
        history_id: history,
        threads: [...threads],
        labels: [...labels],
        unplaced,
        next: page,
      });
    },

    async mail_list({ caller, input }) {
      const id = String(input.account);
      const where = whereOf(input);
      if (where === null) {
        return invalid('Give exactly one of place, label or search, a label as mail_labels gives it.');
      }
      const known = knownOf(input.known);
      if (known === null) {
        return invalid(`known must be up to ${MAIL_READ_LIMITS.known} pairs of a conversation's ID and its change number, thread:number, separated by commas.`);
      }
      if (await atReference(store, caller)) {
        return referenceLevel(id);
      }
      const open = await opened(connections, id);
      if ('outcome' in open) {
        return open.outcome;
      }
      const page = input.page === undefined ? null : String(input.page);
      const size = input.size === undefined ? MAIL_READ_LIMITS.size : Number(input.size);
      const listed = await open.mailbox.ask({ call: 'threads', labels: where.labels, q: where.q, spam_trash: where.spam_trash, page, size });
      if (listed.kind === 'page_refused') {
        return says('page_refused', `Gmail would not take that page of ${where.about} in the mailbox ${id}.`);
      }
      if (listed.kind !== 'threads') {
        return failedBy(listed, id);
      }
      const inDrafts = input.place === 'drafts';
      const drafts = new Map<string, string>();
      if (inDrafts && listed.threads.length > 0) {
        const lookup = await open.mailbox.ask({ call: 'drafts' });
        if (lookup.kind === 'drafts') {
          for (const draft of lookup.drafts) drafts.set(`${draft.thread}:${draft.version}`, draft.id);
        }
      }
      // A conversation is read again only when its change number moved, or
      // Gmail gave none to compare. Drafts rereads its rows to join the live
      // draft message IDs and clear any draft ID handed out by an earlier page.
      const same = inDrafts ? [] : listed.threads.filter((thread) => thread.history_id !== null && known.get(thread.id) === thread.history_id);
      const need = listed.threads.filter((thread) => !same.includes(thread));
      const answers = await askEach(open.mailbox, need.map((thread): MailCall => ({ call: 'thread', id: thread.id })));
      const rows: MailRow[] = [];
      const notRead: string[] = [];
      const gone = new Set<string>();
      let wait: number | null = null;
      need.forEach((thread, index) => {
        const answer = answers[index]!;
        if (answer.kind === 'thread') {
          const row = rowOf(thread, answer);
          if (inDrafts) {
            const latest = inOrder(answer.messages).findLast((message) => message.labels.includes('DRAFT'));
            const draft = latest === undefined ? undefined : drafts.get(`${thread.id}:${latest.id}`);
            if (draft !== undefined) row.draft = draft;
          }
          rows.push(row);
        } else if (answer.kind === 'gone') {
          // Gone between the page and its reading: it is left off the page.
          gone.add(thread.id);
        } else {
          notRead.push(thread.id);
          // A wait is given only when Gmail asked for one: none stays null.
          if (answer.kind === 'rate_limited' && answer.wait_seconds !== null) {
            wait = Math.max(wait ?? 0, answer.wait_seconds);
          }
        }
      });
      return says(
        'listed',
        `A page of ${where.about} in the mailbox ${id}: ${listed.threads.length - gone.size} conversations, ${rows.length} read from Gmail, ${same.length} the same as known${notRead.length > 0 ? `, ${notRead.length} not read this time` : ''}.`,
        {
          order: listed.threads.filter((thread) => !gone.has(thread.id)).map((thread) => thread.id),
          rows,
          same: same.map((thread) => thread.id),
          not_read: notRead,
          wait_seconds: wait,
          next: listed.next,
          estimate: listed.estimate,
        },
      );
    },

    async thread_get({ caller, input }) {
      const id = String(input.account);
      const threadId = String(input.thread);
      if (!MAIL_ID.test(threadId)) {
        return invalid("thread must be a conversation's ID, as mail_list gives it.");
      }
      const asked = input.open === undefined ? null : idsOf(input.open, MAIL_READ_LIMITS.open);
      if (input.open !== undefined && asked === null) {
        return invalid(`open must be up to ${MAIL_READ_LIMITS.open} message IDs separated by commas.`);
      }
      if (await atReference(store, caller)) {
        return referenceLevel(id);
      }
      const open = await opened(connections, id);
      if ('outcome' in open) {
        return open.outcome;
      }
      const thread = await open.mailbox.ask({ call: 'thread', id: threadId });
      if (thread.kind === 'gone') {
        return says('gone', `Gmail no longer has the conversation ${threadId} of the mailbox ${id}.`);
      }
      if (thread.kind !== 'thread') {
        return failedBy(thread, id);
      }
      const messages = inOrder(thread.messages);
      // The messages read whole: those asked for that are in the conversation,
      // else the newest and the unread, newest first.
      const reading =
        asked !== null
          ? asked.filter((one) => messages.some((message) => message.id === one))
          : [...messages]
              .reverse()
              .filter((message, index) => index === 0 || message.labels.includes('UNREAD'))
              .slice(0, MAIL_READ_LIMITS.open_default)
              .map((message) => message.id);
      const bodies = await askEach(open.mailbox, reading.map((one): MailCall => ({ call: 'body', id: one })));
      const read = new Map(reading.map((one, index) => [one, bodies[index]!]));
      // An agent is given text, never HTML, whatever it asks for.
      const html = input.formatted === true && caller.kind !== 'agent';
      return says('thread', `The conversation ${threadId} of the mailbox ${id}: ${messages.length} messages, ${[...read.values()].filter((one) => one.kind === 'reading').length} read whole.`, {
        thread: threadId,
        history_id: thread.history_id,
        subject: messages.find((message) => message.subject !== '')?.subject ?? '',
        messages: messages.map((message) => {
          const answer = read.get(message.id);
          const { reply_to } = message;
          const seen = { id: message.id, from: message.from, ...(reply_to === undefined ? {} : { reply_to }), to: message.to, cc: message.cc, subject: message.subject, date: message.date, at: iso(message.happened_at), labels: message.labels, snippet: message.snippet };
          if (answer === undefined) {
            return { ...seen, read: 'not_asked' };
          }
          if (answer.kind !== 'reading') {
            const state = answer.kind === 'too_large' ? 'too_large' : answer.kind === 'gone' ? 'gone' : 'not_read';
            return { ...seen, read: state };
          }
          const attachments: AttachmentSeen[] = answer.reading.attachments;
          return { ...seen, read: 'read', text: answer.reading.text, text_cut: answer.reading.text_cut, ...(html ? { html: answer.reading.html } : {}), attachments };
        }),
      });
    },
  };
}
