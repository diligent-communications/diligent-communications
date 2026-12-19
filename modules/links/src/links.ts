import { isLink } from '../../../contracts/link.ts';
import type { Link } from '../../../contracts/link.ts';
import type { HistoryLine } from '../../../contracts/matter.ts';
import type { Operation, Outcome, Work, Write } from '../../../contracts/operation.ts';
import { whoOf } from '../../../contracts/who.ts';
import type { Who } from '../../../contracts/who.ts';
import { stillTrue } from '../../store/src/store.ts';
import type { Store, Tables } from '../../store/src/store.ts';

// Every link, in one table. A link is never deleted: removing one marks it
// removed and keeps the row. The limits are written out in the step, not
// read from contracts, so a shipped step never changes. A message is in force on one matter at most,
// and a person once on a matter at most, which the two indexes hold.
export const linksTables: Tables = {
  part: 'links',
  steps: [
    `CREATE TABLE links (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('message', 'person')),
      matter TEXT NOT NULL,
      message TEXT,
      person TEXT,
      state TEXT NOT NULL CHECK (state IN ('proposed', 'active', 'removed')),
      made_by TEXT NOT NULL,
      made_at TEXT NOT NULL,
      accepted_by TEXT,
      accepted_at TEXT,
      removed_by TEXT,
      removed_at TEXT,
      quote TEXT CHECK (quote IS NULL OR length(quote) <= 300),
      sender TEXT CHECK (sender IS NULL OR length(sender) <= 100),
      sent_at TEXT,
      CHECK ((kind = 'message') = (message IS NOT NULL AND person IS NULL AND quote IS NOT NULL)),
      CHECK ((kind = 'person') = (person IS NOT NULL AND message IS NULL AND quote IS NULL))
    ) STRICT`,
    "CREATE UNIQUE INDEX links_message_in_force ON links (message) WHERE kind = 'message' AND state <> 'removed'",
    "CREATE UNIQUE INDEX links_person_in_force ON links (matter, person) WHERE kind = 'person' AND state <> 'removed'",
    'CREATE INDEX links_by_matter ON links (matter)',
  ],
};

const COLUMNS =
  'id, kind, matter, message, person, state, made_by, made_at, accepted_by, accepted_at, removed_by, removed_at, quote, sender, sent_at';

// The write that adds one link. A value that is not exactly a link is
// refused here, before it can be written.
export function linkWrite(link: Link): Write {
  if (!isLink(link)) {
    throw new TypeError('A link must be exactly a link, within its limits.');
  }
  return {
    sql: `INSERT INTO links (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    values: [
      link.id,
      link.kind,
      link.matter,
      link.message,
      link.person,
      link.state,
      link.made_by,
      link.made_at,
      link.accepted_by,
      link.accepted_at,
      link.removed_by,
      link.removed_at,
      link.quote,
      link.sender,
      link.sent_at,
    ],
  };
}

// A new ID for a link: 16 lowercase hex digits from the runtime's own random
// generator.
export function newLinkId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(8)), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

// Every link of one matter, removed ones included, oldest first, and in the
// order they were written when made at the same time.
export async function linksOfMatter(store: Store, matter: string): Promise<Link[]> {
  return store.rows<Link>(`SELECT ${COLUMNS} FROM links WHERE matter = ? ORDER BY made_at, rowid`, matter);
}

export async function linkById(store: Store, id: string): Promise<Link | undefined> {
  const [found] = await store.rows<Link>(`SELECT ${COLUMNS} FROM links WHERE id = ?`, id);
  return found;
}

// The person links of one matter, removed ones included, oldest first, at
// most `limit` of them. One query, whatever else the matter holds.
export async function personLinksOfMatter(store: Store, matter: string, limit: number): Promise<Link[]> {
  return store.rows<Link>(`SELECT ${COLUMNS} FROM links WHERE matter = ? AND kind = 'person' ORDER BY made_at, rowid LIMIT ?`, matter, limit);
}

// The links in force of these matters, of both kinds, oldest first, and in
// the order they were written when made at the same time. One query however
// many matters there are: their IDs go as one value.
export async function linksInForceOf(store: Store, matters: readonly string[]): Promise<Link[]> {
  if (matters.length === 0) {
    return [];
  }
  return store.rows<Link>(
    `SELECT ${COLUMNS} FROM links WHERE state <> 'removed' AND matter IN (SELECT value FROM json_each(?)) ORDER BY made_at, rowid`,
    JSON.stringify([...new Set(matters)]),
  );
}

// The matter each of these messages is linked to, for the messages linked to
// one. One query however many there are: their IDs go as one value.
export async function mattersOfMessages(store: Store, messages: readonly string[]): Promise<{ message: string; matter: string }[]> {
  if (messages.length === 0) {
    return [];
  }
  return store.rows<{ message: string; matter: string }>(
    "SELECT message, matter FROM links WHERE kind = 'message' AND state <> 'removed' AND message IN (SELECT value FROM json_each(?)) ORDER BY made_at, rowid",
    JSON.stringify([...new Set(messages)]),
  );
}

export type PersonHistoryLink = Pick<Link, 'matter' | 'message'> & { at: string; shared: boolean };
export type PersonHistoryBoundary = { at: string; key: string };

const CONFIRMED_PERSON_LINK = "kind = 'person' AND state = 'active' AND (made_by = 'you' OR accepted_by = 'you')";

// A current page of active message links on the person's confirmed matters.
// A matter with no active messages has its own row dated by the assignment.
// The boundary uses the source ID, so moving a message keeps its place when
// both matters are still linked to the person.
export async function linkedHistoryOfPerson(
  store: Store,
  person: string,
  { size = 30, before }: { size?: number; before?: PersonHistoryBoundary } = {},
): Promise<{ rows: PersonHistoryLink[]; next: PersonHistoryBoundary | null }> {
  if (!Number.isInteger(size) || size < 1 || size > 100) {
    throw new RangeError('A linked history page takes 1 to 100 rows.');
  }
  const found = await store.rows<Omit<PersonHistoryLink, 'shared'> & { key: string; shared: 0 | 1 }>(
    `WITH candidates AS (
       SELECT assignment.matter, msg.message,
              strftime('%Y-%m-%dT%H:%M:%fZ', COALESCE(msg.sent_at, assignment.accepted_at, assignment.made_at)) AS at,
              CASE WHEN msg.message IS NULL THEN 'matter:' || assignment.matter ELSE 'message:' || msg.message END AS key
       FROM (SELECT matter, accepted_at, made_at FROM links INDEXED BY links_person_in_force
             WHERE person = ? AND state <> 'removed' AND ${CONFIRMED_PERSON_LINK}) AS assignment
       LEFT JOIN links AS msg ON msg.matter = assignment.matter AND msg.kind = 'message' AND msg.state = 'active'
     ), page AS (
       SELECT matter, message, at, key FROM candidates
       ${before === undefined ? '' : 'WHERE (at, key) < (?, ?)'}
       ORDER BY at DESC, key DESC LIMIT ?
     )
     SELECT matter, message, at, key, EXISTS (
       SELECT 1 FROM links WHERE links.matter = page.matter AND person <> ? AND state <> 'removed' AND ${CONFIRMED_PERSON_LINK}
     ) AS shared FROM page ORDER BY at DESC, key DESC`,
    person,
    ...(before === undefined ? [] : [before.at, before.key]),
    size + 1,
    person,
  );
  const page = found.slice(0, size);
  const last = page.at(-1);
  return {
    rows: page.map(({ matter, message, at, shared }) => ({ matter, message, at, shared: shared === 1 })),
    next: found.length > size && last !== undefined ? { at: last.at, key: last.key } : null,
  };
}

// A write that changes nothing, and makes the landing clash unless the matter
// still has exactly `count` person links, removed ones included, and exactly
// `inForce` of them not removed. A part adds it when what it writes rests on
// the matter's people as it read them. No link is ever deleted, so the count
// changes exactly when a person is added. A removed link never comes back, so
// with the count as it was, the number in force changes exactly when a person
// is taken off.
export function stillPersonLinks(matter: string, count: number, inForce: number): Write {
  return stillTrue(
    "SELECT 1 WHERE (SELECT COUNT(*) FROM links WHERE matter = ? AND kind = 'person') = ? AND (SELECT COUNT(*) FROM links WHERE matter = ? AND kind = 'person' AND state <> 'removed') = ?",
    [matter, count, matter, inForce],
  );
}

// A write that makes the landing clash unless the link is still as it was read.
function unchanged(link: Link): Write {
  return stillTrue('SELECT 1 FROM links WHERE id = ? AND matter = ? AND state = ?', [link.id, link.matter, link.state]);
}

// The writes that move a message link to another matter: the old link is
// marked removed and kept, and a new link in force carries the same message,
// quote, sender and time. They land only while the old link is as it was read.
export function moveWrites(link: Link, to: string, id: string, who: Who, at: Date): Write[] {
  if (link.kind !== 'message' || link.state === 'removed') {
    throw new TypeError('Only a message link in force can be moved.');
  }
  const when = at.toISOString();
  return [
    unchanged(link),
    { sql: "UPDATE links SET state = 'removed', removed_by = ?, removed_at = ? WHERE id = ?", values: [who, when, link.id] },
    linkWrite({
      ...link,
      id,
      matter: to,
      state: 'active',
      made_by: who,
      made_at: when,
      accepted_by: null,
      accepted_at: null,
      removed_by: null,
      removed_at: null,
    }),
  ];
}

// The dated lines a matter's links add to its history. Each change to a link
// is already in its own row: who made it, accepted it and removed it, and when.
export function linkHistory(links: readonly Link[]): HistoryLine[] {
  const lines: HistoryLine[] = [];
  for (const link of links) {
    const about = link.kind === 'message' ? `A message from ${link.sender}` : 'A person';
    // A person link the person makes is in force at once. One anyone else
    // makes, an agent, a capture device or the install itself, starts as
    // proposed. Only the name `you` is read as the person.
    const made = link.kind === 'message' ? 'was linked to this matter.' : link.made_by === 'you' ? 'was added to this matter.' : 'was proposed for this matter.';
    lines.push({ at: link.made_at, who: link.made_by, what: `${about} ${made}` });
    if (link.accepted_by !== null && link.accepted_at !== null) {
      lines.push({ at: link.accepted_at, who: link.accepted_by, what: `${about} was accepted on this matter.` });
    }
    if (link.removed_by !== null && link.removed_at !== null) {
      lines.push({ at: link.removed_at, who: link.removed_by, what: `${about} was taken off this matter.` });
    }
  }
  return lines;
}

const linkInput = { link: { kind: 'text', meaning: 'The ID of the person link.', required: true, max: 64 } } as const;

// The operations links offers in this slice, as the operations list shows
// them. Moving a message is `link_move_message`, whose work is brief's,
// because brief knows whether the matter it goes to exists.
export const linksOperations: readonly Operation[] = [
  {
    name: 'link_accept_person',
    part: 'links',
    meaning: 'Accept a person proposed for a matter.',
    level: 'you',
    changes: true,
    request_id: true,
    input: linkInput,
    results: {
      accepted: 'The person link was accepted.',
      already_so: 'The person link was already accepted.',
      unknown_link: 'No person link has that ID.',
    },
  },
  {
    name: 'link_remove_person',
    part: 'links',
    meaning: 'Take a person off a matter. The link is marked removed and kept.',
    level: 'you',
    changes: true,
    request_id: true,
    input: linkInput,
    results: {
      removed: 'The person link was marked removed.',
      already_so: 'The person link was already removed.',
      unknown_link: 'No person link has that ID.',
    },
  },
];

export function linksWork(store: Store): Readonly<Record<string, Work>> {
  async function personLink(id: string): Promise<Link | Outcome> {
    const link = await linkById(store, id);
    if (link === undefined || link.kind !== 'person') {
      return { answer: { result: 'unknown_link', description: 'No person link has that ID.' } };
    }
    return link;
  }

  return {
    async link_accept_person({ caller, input, now }) {
      const link = await personLink(String(input.link));
      if (!('kind' in link)) {
        return link;
      }
      const on = `matter:${link.matter}`;
      if (link.state === 'active') {
        return { on, answer: { result: 'already_so', description: 'That person link was already accepted.', link } };
      }
      if (link.state === 'removed') {
        return { on, answer: { result: 'changed_since', description: 'Someone changed this first. That person link was removed.', link } };
      }
      const who = whoOf(caller)!;
      const accepted: Link = { ...link, state: 'active', accepted_by: who, accepted_at: now.toISOString() };
      return {
        on,
        answer: { result: 'accepted', description: 'The person link was accepted.', link: accepted },
        writes: [
          unchanged(link),
          { sql: "UPDATE links SET state = 'active', accepted_by = ?, accepted_at = ? WHERE id = ?", values: [who, accepted.accepted_at, link.id] },
        ],
      };
    },

    async link_remove_person({ caller, input, now }) {
      const link = await personLink(String(input.link));
      if (!('kind' in link)) {
        return link;
      }
      const on = `matter:${link.matter}`;
      if (link.state === 'removed') {
        return { on, answer: { result: 'already_so', description: 'That person link was already removed.', link } };
      }
      const who = whoOf(caller)!;
      const removed: Link = { ...link, state: 'removed', removed_by: who, removed_at: now.toISOString() };
      return {
        on,
        answer: { result: 'removed', description: 'The person link was marked removed. It is kept.', link: removed },
        writes: [
          unchanged(link),
          { sql: "UPDATE links SET state = 'removed', removed_by = ?, removed_at = ? WHERE id = ?", values: [who, removed.removed_at, link.id] },
        ],
      };
    },
  };
}
