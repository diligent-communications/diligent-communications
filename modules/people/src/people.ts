import { isPerson, PERSON_NAME_LIMIT } from '../../../contracts/person.ts';
import type { Person } from '../../../contracts/person.ts';
import { REACH_SHOWN_LIMIT, reachKey, reachKindOf } from '../../../contracts/reach.ts';
import type { Reach, ReachKind } from '../../../contracts/reach.ts';
import type { Operation, Outcome, Work, Write } from '../../../contracts/operation.ts';
import { isId, whoOf } from '../../../contracts/who.ts';
import { stillTrue } from '../../store/src/store.ts';
import type { Store, Tables } from '../../store/src/store.ts';

// The most values one `person_find` takes, one to a line.
export const FIND_LIMIT = 100;

const GOOGLE_CONTACT_REVISIONS = `people_google_contact_revisions (
  source TEXT NOT NULL,
  row_key TEXT NOT NULL,
  revision TEXT NOT NULL,
  suggestion TEXT NOT NULL REFERENCES people_suggestions (id),
  PRIMARY KEY (source, row_key, revision)
) STRICT`;

// A person's row holds as much as a matter needs to show a name. The name's
// limit is written out in the step, so a shipped step never changes.
//
// Step 2 adds the ways to reach a person, in a table of their own. It makes
// and neither rewrites nor drops anything: every person a sort made, and every
// link to one, reads exactly as before. One person holds an identity once. A
// phone identity belongs to one person at most, by the owner's decision; a
// mail address may belong to several, such as a shared mailbox.
//
// Step 3 adds contact suggestions (contact-suggestions.ts): a suggestion
// waiting for the owner, and which ways to reach a person each accepted one
// added, so that an accept can later be undone. It too makes and rewrites
// nothing. A suggestion holds its values only while it waits.
// Steps 4 and 5 were shipped for Google Contacts. One candidate instead
// recorded step 4 for the directory. Step 6 supplies whichever schema that
// ledger entry did not create, without replacing the entry or resetting a walk.
export const peopleTables: Tables = {
  part: 'people',
  steps: [
    `CREATE TABLE people (id TEXT PRIMARY KEY, name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 100), confirmed TEXT NOT NULL CHECK (confirmed IN ('yes', 'no')), made_at TEXT NOT NULL) STRICT`,
    [
      `CREATE TABLE people_reach (id TEXT PRIMARY KEY, person TEXT NOT NULL REFERENCES people (id), kind TEXT NOT NULL CHECK (kind IN ('phone', 'mail')), shown TEXT NOT NULL CHECK (length(shown) BETWEEN 1 AND 254), key TEXT NOT NULL CHECK (length(key) BETWEEN 1 AND 300), made_by TEXT NOT NULL, made_at TEXT NOT NULL, UNIQUE (person, key)) STRICT`,
      `CREATE UNIQUE INDEX people_reach_one_phone ON people_reach (key) WHERE kind = 'phone'`,
      `CREATE INDEX people_reach_by_key ON people_reach (key, person)`,
    ],
    [
      `CREATE TABLE people_suggestions (id TEXT PRIMARY KEY, made_by TEXT NOT NULL, name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 100), reach TEXT NOT NULL, fingerprint TEXT NOT NULL, state TEXT NOT NULL CHECK (state IN ('pending', 'accepted', 'dismissed')), person TEXT REFERENCES people (id), made_person INTEGER NOT NULL CHECK (made_person IN (0, 1)), made_at TEXT NOT NULL, decided_at TEXT, CHECK ((state = 'pending') = (decided_at IS NULL)), CHECK ((state = 'accepted') = (person IS NOT NULL))) STRICT`,
      `CREATE UNIQUE INDEX people_suggestions_one_pending ON people_suggestions (fingerprint) WHERE state = 'pending'`,
      `CREATE TABLE people_suggestion_reach (suggestion TEXT NOT NULL REFERENCES people_suggestions (id), reach TEXT NOT NULL, PRIMARY KEY (suggestion, reach)) STRICT`,
    ],
    `CREATE TABLE ${GOOGLE_CONTACT_REVISIONS}`,
    // An older writer must leave a Google suggestion pending unless it clears
    // the provider's name and reach before closing the suggestion.
    `CREATE TRIGGER people_google_contact_close_guard BEFORE UPDATE OF state ON people_suggestions
      WHEN OLD.made_by = 'diligent' AND OLD.state = 'pending' AND NEW.state != 'pending'
        AND (OLD.name != 'Google Contacts' OR OLD.reach != '[]' OR NEW.name != 'Google Contacts' OR NEW.reach != '[]')
      BEGIN SELECT RAISE(ABORT, 'Google Contacts decisions require retention-aware People code'); END`,
    [
      `CREATE TABLE IF NOT EXISTS ${GOOGLE_CONTACT_REVISIONS}`,
      'CREATE TABLE IF NOT EXISTS people_directory (id TEXT PRIMARY KEY REFERENCES people (id) ON DELETE CASCADE, name_key TEXT) STRICT',
      'CREATE INDEX IF NOT EXISTS people_directory_order ON people_directory (name_key, id) WHERE name_key IS NOT NULL',
      'CREATE INDEX IF NOT EXISTS people_directory_pending ON people_directory (id) WHERE name_key IS NULL',
      'CREATE TABLE IF NOT EXISTS people_directory_walk (one INTEGER PRIMARY KEY CHECK (one = 1), after_id TEXT NOT NULL, through_id TEXT) STRICT',
      // MAX takes one seek on the existing people ID index; no legacy names are read.
      "INSERT OR IGNORE INTO people_directory_walk (one, after_id, through_id) SELECT 1, '', MAX(id) FROM people",
      // A single personWrite works in the caller's existing landing. The view
      // accepts a derived key without adding it to the saved person's record.
      'CREATE VIEW IF NOT EXISTS people_with_directory_key AS SELECT id, name, confirmed, made_at, NULL AS name_key FROM people WHERE 0',
      `CREATE TRIGGER IF NOT EXISTS people_write_with_directory_key INSTEAD OF INSERT ON people_with_directory_key BEGIN
        INSERT INTO people (id, name, confirmed, made_at) VALUES (NEW.id, NEW.name, NEW.confirmed, NEW.made_at);
        UPDATE people_directory SET name_key = NEW.name_key WHERE id = NEW.id;
      END`,
      `CREATE TRIGGER IF NOT EXISTS people_directory_added AFTER INSERT ON people BEGIN
        INSERT INTO people_directory (id) VALUES (NEW.id);
      END`,
      `CREATE TRIGGER IF NOT EXISTS people_directory_name_changed AFTER UPDATE OF name ON people
        WHEN OLD.name IS NOT NEW.name
        BEGIN UPDATE people_directory SET name_key = NULL WHERE id = NEW.id; END`,
    ],
  ],
};

// The write that adds one person. A value that is not exactly a person is
// refused here, before it can be written.
export function personWrite(person: Person, at: Date): Write {
  if (!isPerson(person)) {
    throw new TypeError('A person must be exactly: id, name, confirmed.');
  }
  return {
    sql: 'INSERT INTO people_with_directory_key (id, name, confirmed, made_at, name_key) VALUES (?, ?, ?, ?, ?)',
    values: [person.id, person.name, person.confirmed, at.toISOString(), directoryNameKey(person.name)],
  };
}

// A new ID for a person: 16 lowercase hex digits from the runtime's own
// random generator.
export function newPersonId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(8)), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

// The people with these IDs, in no order. An ID no person has is left out.
// One query however many there are: the IDs go as one value, so the number of
// reads a caller makes does not grow with the number of people.
export async function peopleByIds(store: Store, ids: readonly string[]): Promise<Person[]> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) {
    return [];
  }
  return store.rows<Person>('SELECT id, name, confirmed FROM people WHERE id IN (SELECT value FROM json_each(?))', JSON.stringify(unique));
}

// What one value of `person_find` matched: the kind and key the normaliser
// gave it, and every person who holds that identity, oldest first. A value
// with no identity has an empty key, no kind and no people.
export type Match = { kind: ReachKind | null; key: string; people: Person[] };

// The people who hold each of these values' identities, one match for each
// value, in order. One query however many values: the keys go as one value.
// It never picks one person for an identity several hold.
export async function peopleByReach(store: Store, values: readonly string[]): Promise<Match[]> {
  const keys = values.map((value) => reachKey(value));
  const asked = [...new Set(keys.filter((key) => key !== ''))];
  const rows =
    asked.length === 0
      ? []
      : await store.rows<Person & { key: string }>(
          'SELECT r.key AS key, p.id AS id, p.name AS name, p.confirmed AS confirmed FROM people_reach r JOIN people p ON p.id = r.person WHERE r.key IN (SELECT value FROM json_each(?)) ORDER BY p.made_at, p.id',
          JSON.stringify(asked),
        );
  return keys.map((key) => ({
    kind: key === '' ? null : reachKindOf(key),
    key,
    people: rows.filter((row) => row.key === key).map(({ id, name, confirmed }) => ({ id, name, confirmed })),
  }));
}

// The write that gives a person one way to reach them. The owner's own
// change and an accepted suggestion both use it, `made_by` being `you`.
export function reachWrite(reach: Reach, madeBy: string, at: Date): Write {
  return {
    sql: 'INSERT INTO people_reach (id, person, kind, shown, key, made_by, made_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    values: [reach.id, reach.person, reach.kind, reach.shown, reach.key, madeBy, at.toISOString()],
  };
}

// Who holds one identity now, oldest first: a phone identity has one holder
// at most, a mail address may have several.
export async function holdersOf(store: Store, key: string): Promise<{ id: string; person: string; kind: ReachKind; shown: string }[]> {
  return store.rows<{ id: string; person: string; kind: ReachKind; shown: string }>('SELECT id, person, kind, shown FROM people_reach WHERE key = ? ORDER BY made_at, id', key);
}

// A person's ways to reach them, oldest first.
async function reachOf(store: Store, person: string): Promise<Reach[]> {
  return store.rows<Reach>('SELECT id, person, kind, shown, key FROM people_reach WHERE person = ? ORDER BY made_at, id', person);
}

const PERSON_INPUT = { kind: 'text', meaning: 'The ID of the person.', required: true, max: 64 } as const;
const DIRECTORY_PAGE_SIZE = 30;
const DIRECTORY_PAGE_LIMIT = 100;
const DIRECTORY_PREPARE_LIMIT = 500;
const DIRECTORY_NEEDS_PREPARATION = `EXISTS (SELECT 1 FROM people_directory_walk WHERE through_id IS NOT NULL)
  OR EXISTS (SELECT 1 FROM people_directory INDEXED BY people_directory_pending WHERE name_key IS NULL)`;

type DirectoryPosition = { nameKey: string; id: string };

function directoryNameKey(name: string): string {
  // The lowercase spelling of Greek sigma depends on its position in a word.
  // Give both lowercase forms the same key, including inside a search string.
  const folded = name.normalize('NFC').toLowerCase().replaceAll('ς', 'σ').normalize('NFC');
  // ASCII hex sorts in UTF-16 code-unit order in SQLite. The separator keeps
  // a substring from matching across the digits of adjacent code units.
  let key = '';
  for (let at = 0; at < folded.length; at += 1) {
    key += `:${folded.charCodeAt(at).toString(16).padStart(4, '0')}`;
  }
  return key;
}

// Carry the boundary as read, so a renamed last row cannot move the boundary.
// Percent encoding keeps the JSON in a single text field even for older names.
function directoryBoundary(page: string, search: string): DirectoryPosition | null {
  try {
    const value: unknown = JSON.parse(decodeURIComponent(page));
    if (Array.isArray(value) && value.length === 3) {
      const [query, name, id]: unknown[] = value;
      if (query === search && typeof name === 'string' && name.length > 0 && name.length <= PERSON_NAME_LIMIT && name.isWellFormed() && isId(id)) {
        return { nameKey: directoryNameKey(name), id };
      }
    }
  } catch {
    // Bad encoding or JSON is the same invalid page input as a bad tuple.
  }
  return null;
}

// Check readiness and read the page in the same statement, even when empty.
async function directoryPage(store: Store, search: string, boundary: DirectoryPosition | null, limit: number): Promise<Person[] | null> {
  type Row = (Person & { pending: 0 }) | { pending: 0 | 1; id: null; name: null; confirmed: null };
  const rows = await store.rows<Row>(
    `WITH readiness AS (SELECT (${DIRECTORY_NEEDS_PREPARATION}) AS pending), page AS (
       SELECT id, name_key FROM people_directory
       WHERE name_key IS NOT NULL AND (SELECT pending FROM readiness) = 0
       ${search === '' ? '' : 'AND instr(name_key, ?) > 0'}
       ${boundary === null ? '' : 'AND (name_key, id) > (?, ?)'}
       ORDER BY name_key, id LIMIT ?
     ) SELECT readiness.pending, people.id, people.name, people.confirmed FROM readiness
       LEFT JOIN page ON readiness.pending = 0 LEFT JOIN people ON people.id = page.id
       ORDER BY page.name_key, page.id`,
    ...(search === '' ? [] : [directoryNameKey(search)]),
    ...(boundary === null ? [] : [boundary.nameKey, boundary.id]),
    limit,
  );
  if (rows[0]?.pending === 1) return null;
  return rows.flatMap(({ id, name, confirmed }) => id === null ? [] : [{ id, name, confirmed }]);
}

// The operations people offers, as the operations list shows them.
export const peopleOperations: readonly Operation[] = [
  {
    name: 'person_list',
    part: 'people',
    meaning: 'List saved people by name, with their current confirmation. Search by part of a name.',
    level: 'you',
    changes: false,
    request_id: false,
    input: {
      search: { kind: 'text', meaning: 'Literal text in a name. Omit it or give empty text to see all names.', required: false, min: 0, max: PERSON_NAME_LIMIT },
      page: { kind: 'text', meaning: 'The next page cursor from the previous answer, with the same search.', required: false, max: 2048 },
      size: { kind: 'count', meaning: `How many people to show, ${DIRECTORY_PAGE_SIZE} unless given.`, required: false, min: 1, max: DIRECTORY_PAGE_LIMIT },
    },
    results: {
      listed: 'The people on this page, by name then ID, and the cursor for the next page, if any.',
      preparation_needed: 'The directory has names to prepare before it can be listed.',
    },
  },
  {
    name: 'person_directory_prepare',
    part: 'people',
    meaning: 'Prepare one batch of saved names for the People directory. Repeat with a new request ID until it is ready.',
    level: 'you',
    changes: true,
    request_id: true,
    input: {},
    results: { more: 'This batch was processed and more records remain to check.', ready: 'All names are prepared.' },
  },
  {
    name: 'person_get',
    part: 'people',
    meaning: 'One person: the name, and whether the record is confirmed.',
    level: 'read',
    changes: false,
    request_id: false,
    input: { person: PERSON_INPUT },
    results: { person: 'The person with that ID.', unknown_person: 'No person has that ID.' },
  },
  {
    name: 'person_find',
    part: 'people',
    meaning:
      'Which people hold each number or address given, one to a line, as typed or as a text, call or mail reported it. Only a whole identity matches; nothing is matched by its last digits. A value may have several people, and none is chosen for you.',
    level: 'read',
    changes: false,
    request_id: false,
    input: {
      reach: {
        kind: 'text',
        meaning: `Up to ${FIND_LIMIT} phone numbers or mail addresses, one to a line.`,
        required: true,
        max: FIND_LIMIT * (REACH_SHOWN_LIMIT + 1),
        lines: 'many',
      },
    },
    results: {
      found: 'One match for each line, in order: the kind and key the line has, and the people who hold it, oldest first. A line with no identity, or one no person holds, has no people.',
    },
  },
  {
    name: 'person_add',
    part: 'people',
    meaning: 'Add a confirmed person by name.',
    level: 'act',
    changes: true,
    request_id: true,
    input: { name: { kind: 'text', meaning: "The person's name.", required: true, max: 100 } },
    results: { added: 'The person was added.' },
  },
  {
    name: 'person_reach_list',
    part: 'people',
    meaning: "A person's phone numbers and mail addresses, as you typed them, oldest first.",
    level: 'you',
    changes: false,
    request_id: false,
    input: { person: PERSON_INPUT },
    results: { listed: "The person's ways to reach them.", unknown_person: 'No person has that ID.' },
  },
  {
    name: 'person_reach_add',
    part: 'people',
    meaning:
      'Give a person a phone number or a mail address. A phone number belongs to one person at most. It takes no request ID, so the number is in no kept answer; sending it again answers already_have.',
    level: 'act',
    changes: true,
    request_id: false,
    input: {
      person: PERSON_INPUT,
      value: { kind: 'text', meaning: 'The phone number or mail address, as you write it.', required: true, max: REACH_SHOWN_LIMIT },
    },
    results: {
      added: 'The number or address was added to the person.',
      already_have: 'The person already has this number or address. Nothing changed.',
      number_taken: 'Another person already has this phone number. Nothing changed: remove it from that person first, or leave it with them.',
      unknown_person: 'No person has that ID.',
    },
  },
  {
    name: 'person_reach_remove',
    part: 'people',
    meaning: 'Take a phone number or mail address off a person, by the ID person_reach_list gives it.',
    level: 'you',
    changes: true,
    request_id: true,
    input: {
      person: PERSON_INPUT,
      reach: { kind: 'text', meaning: 'The ID of the number or address.', required: true, max: 64 },
    },
    results: { removed: 'The number or address was taken off the person.', unknown_reach: 'That person has no number or address with that ID.' },
  },
];

function invalid(about: string): Outcome {
  return { answer: { result: 'invalid_input', description: `The input is not what this operation takes. ${about}` } };
}

export function peopleWork(store: Store): Readonly<Record<string, Work>> {
  return {
    async person_list({ input }) {
      const search = String(input.search ?? '');
      const size = Number(input.size ?? DIRECTORY_PAGE_SIZE);
      const boundary = input.page === undefined ? null : directoryBoundary(String(input.page), search);
      if (input.page !== undefined && boundary === null) {
        return invalid('Use the `next` cursor from `person_list` with the same search.');
      }
      const rows = await directoryPage(store, search, boundary, size + 1);
      if (rows === null) {
        return { answer: { result: 'preparation_needed', description: 'The People directory needs preparation. Its owner can run person_directory_prepare until it is ready.' } };
      }
      const people = rows.slice(0, size);
      const last = people.at(-1);
      const next = rows.length > size && last !== undefined ? encodeURIComponent(JSON.stringify([search, last.name, last.id])) : null;
      return { answer: { result: 'listed', description: `${people.length} ${people.length === 1 ? 'person' : 'people'} on this page.`, people, next } };
    },

    async person_directory_prepare() {
      type Name = Pick<Person, 'id' | 'name'> & { name_key: string | null };
      const [walk] = await store.rows<{ after_id: string; through_id: string | null }>(
        'SELECT after_id, through_id FROM people_directory_walk WHERE one = 1',
      );
      const { after_id: after, through_id: through } = walk!;
      const pending = await store.rows<Name>(`SELECT d.id, p.name, d.name_key
        FROM people_directory AS d INDEXED BY people_directory_pending CROSS JOIN people AS p ON p.id = d.id
        WHERE d.name_key IS NULL ORDER BY d.id LIMIT ?`, DIRECTORY_PREPARE_LIMIT + 1);
      const walking = pending.length === 0 && through !== null;
      const found = walking ? await store.rows<Name>(`SELECT p.id, p.name, d.name_key FROM people AS p
        LEFT JOIN people_directory AS d ON d.id = p.id
        WHERE p.id > ? AND p.id <= ? ORDER BY p.id LIMIT ?`, after, through, DIRECTORY_PREPARE_LIMIT + 1) : pending;
      const page = found.slice(0, DIRECTORY_PREPARE_LIMIT);
      const batch = page.filter(({ name_key }) => name_key === null);
      const hasNext = found.length > page.length;
      const more = hasNext || (!walking && through !== null);
      const writes: Write[] = [];
      if (walking) {
        // A concurrent owner batch cannot advance our boundary for us.
        writes.push(
          stillTrue('SELECT 1 FROM people_directory_walk WHERE one = 1 AND after_id = ? AND through_id = ?', [after, through]),
          { sql: 'UPDATE people_directory_walk SET after_id = ?, through_id = ? WHERE one = 1', values: [page.at(-1)?.id ?? after, hasNext ? through : null] },
        );
      }
      if (batch.length > 0) {
        const keys = JSON.stringify(batch.map(({ id, name }) => [id, name, directoryNameKey(name)]));
        // A rename or another batch taking any of these rows makes the door
        // retry. The count in the answer reflects rows actually prepared.
        writes.push(
          stillTrue(`SELECT 1 WHERE ? = (SELECT COUNT(*) FROM json_each(?) AS entry
            CROSS JOIN people AS p ON p.id = json_extract(entry.value, '$[0]')
            LEFT JOIN people_directory AS d ON d.id = p.id
            WHERE p.name = json_extract(entry.value, '$[1]') AND d.name_key IS NULL)`, [batch.length, keys]),
          { sql: `INSERT INTO people_directory (id, name_key)
            SELECT json_extract(value, '$[0]'), json_extract(value, '$[2]') FROM json_each(?) WHERE true
            ON CONFLICT (id) DO UPDATE SET name_key = excluded.name_key`, values: [keys] },
        );
      }
      return {
        answer: { result: more ? 'more' : 'ready', description: more ? 'This batch was processed and more records remain to check.' : 'The People directory is ready.', prepared: batch.length },
        writes,
        finalCheck: stillTrue(`SELECT 1 WHERE (${DIRECTORY_NEEDS_PREPARATION}) = ?`, [Number(more)]),
      };
    },

    async person_get({ input }) {
      const [found] = await store.rows<Person>('SELECT id, name, confirmed FROM people WHERE id = ?', String(input.person));
      if (found === undefined) {
        return { answer: { result: 'unknown_person', description: 'No person has that ID.' } };
      }
      return { answer: { result: 'person', description: `The person "${found.name}".`, person: found } };
    },

    async person_find({ input }) {
      const values = String(input.reach).split('\n');
      if (values.length > FIND_LIMIT) {
        return invalid(`\`reach\` takes at most ${FIND_LIMIT} lines.`);
      }
      const matches = await peopleByReach(store, values);
      const held = matches.filter((match) => match.people.length > 0).length;
      return { answer: { result: 'found', description: `${held} of ${matches.length} held by someone on record.`, matches } };
    },

    async person_add({ input, now }) {
      const person: Person = { id: newPersonId(), name: String(input.name), confirmed: 'yes' };
      return {
        on: `person:${person.id}`,
        answer: { result: 'added', description: `"${person.name}" was added.`, person },
        writes: [personWrite(person, now)],
      };
    },

    async person_reach_list({ input }) {
      const person = String(input.person);
      if ((await peopleByIds(store, [person])).length === 0) {
        return { answer: { result: 'unknown_person', description: 'No person has that ID.' } };
      }
      const reach = await reachOf(store, person);
      return { answer: { result: 'listed', description: `${reach.length} ${reach.length === 1 ? 'way' : 'ways'} to reach this person.`, reach } };
    },

    // The answer is kept nowhere, since the call takes no request ID, and the
    // line it leaves names the person only. Its descriptions never repeat the
    // value. A second person given a phone number already held is refused,
    // here and, for two calls at once, by the table's own rule: the second
    // landing clashes, the door runs this again, and it finds the holder.
    async person_reach_add({ caller, input, now }) {
      const person = String(input.person);
      const shown = String(input.value);
      const key = reachKey(shown);
      if (key === '') {
        return invalid('`value` is not a phone number or a mail address.');
      }
      if ((await peopleByIds(store, [person])).length === 0) {
        return { answer: { result: 'unknown_person', description: 'No person has that ID.' } };
      }
      const on = `person:${person}`;
      const kind = reachKindOf(key);
      const holders = await holdersOf(store, key);
      const own = holders.find((holder) => holder.person === person);
      if (own !== undefined) {
        return { on, answer: { result: 'already_have', description: 'This person already has this number or address.', reach: { id: own.id, person, kind: own.kind, shown: own.shown, key } } };
      }
      const other = kind === 'phone' ? holders[0] : undefined;
      if (other !== undefined) {
        const [holder] = await peopleByIds(store, [other.person]);
        return {
          on,
          answer: {
            result: 'number_taken',
            description: `Another person${holder === undefined ? '' : `, "${holder.name}",`} already has this phone number. Nothing changed. Remove it from them first to give it to this person.`,
            ...(holder === undefined ? {} : { person: holder }),
          },
        };
      }
      const reach: Reach = { id: newPersonId(), person, kind, shown, key };
      return {
        on,
        answer: { result: 'added', description: kind === 'phone' ? 'The phone number was added.' : 'The mail address was added.', reach },
        writes: [
          stillTrue('SELECT 1 FROM people WHERE id = ?', [person]),
          reachWrite(reach, whoOf(caller)!, now),
        ],
      };
    },

    // The kept answer holds the row's ID and never the value, and the line
    // names the person, so once a number is removed it is nowhere in the
    // database.
    async person_reach_remove({ input }) {
      const person = String(input.person);
      const id = String(input.reach);
      const [found] = await store.rows<{ id: string; kind: ReachKind }>('SELECT id, kind FROM people_reach WHERE id = ? AND person = ?', id, person);
      if (found === undefined) {
        return { answer: { result: 'unknown_reach', description: 'That person has no number or address with that ID.' } };
      }
      return {
        on: `person:${person}`,
        answer: { result: 'removed', description: found.kind === 'phone' ? 'The phone number was taken off the person.' : 'The mail address was taken off the person.', reach: id },
        writes: [
          stillTrue('SELECT 1 FROM people_reach WHERE id = ? AND person = ?', [id, person]),
          { sql: 'DELETE FROM people_reach WHERE id = ? AND person = ?', values: [id, person] },
        ],
      };
    },
  };
}
