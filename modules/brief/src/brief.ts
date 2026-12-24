import { MAIN_ACTIONS, MATTER_KINDS, isDate, isHistoryLine, isLane, isMatter } from '../../../contracts/matter.ts';
import type { HistoryLine, MainAction, Matter, MatterKind, MatterState, PersonField } from '../../../contracts/matter.ts';
import type { Answer, KeptAnswerCheck, Outcome, Work, Write } from '../../../contracts/operation.ts';
import { isUtcTime } from '../../../contracts/record-fields.ts';
import { isId, levelOf, levelReaches, whoOf } from '../../../contracts/who.ts';
import type { Caller, Who } from '../../../contracts/who.ts';
import type { BriefLine, BriefLinePerson } from '../../../contracts/brief-line.ts';
import type { Field } from '../../../contracts/field.ts';
import type { Link } from '../../../contracts/link.ts';
import { referenceRefusal } from '../../connections/src/connections.ts';
import { linkById, linkedHistoryOfPerson, linkHistory, linksInForceOf, linksOfMatter, mattersOfMessages, moveWrites, newLinkId } from '../../links/src/links.ts';
import type { PersonHistoryBoundary } from '../../links/src/links.ts';
import { peopleByIds } from '../../people/src/people.ts';
import { storedMailParent } from '../../sources/src/mail-read.ts';
import { originOf } from '../../sources/src/origin.ts';
import { linkedSources, mailOfThreads, stillReturnableCalls } from '../../sources/src/sources.ts';
import type { CallHandover } from '../../sources/src/sources.ts';
import { stillTrue } from '../../store/src/store.ts';
import type { Store, Tables } from '../../store/src/store.ts';
import { PERSON_HISTORY_SIZE, REPLY_CONTEXT_RESULTS, SEARCH_LIMIT, THREADS_LIMIT } from './operations.ts';
import { FIELDS_COLUMN, VALUES_COLUMN, fieldsOf, valuesOf, viewsWork } from './views.ts';

// The matters and their dated history. A matter's row is never deleted, and
// its ID is never used again. The limits of the text fields are also rules of
// the table, so no write of any part can store a longer one. They are written
// out here, not read from the limits in contracts: a step that has shipped
// never changes, even when a proposed limit does.
export const briefTables: Tables = {
  part: 'brief',
  steps: [
    `CREATE TABLE brief_matters (
      id TEXT PRIMARY KEY,
      version INTEGER NOT NULL CHECK (version >= 1),
      kind TEXT NOT NULL CHECK (kind IN ('money', 'do', 'reply')),
      lane TEXT NOT NULL CHECK (length(lane) BETWEEN 1 AND 40),
      title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
      next_action TEXT NOT NULL CHECK (length(next_action) <= 200),
      owed_by TEXT NOT NULL CHECK (length(owed_by) <= 100),
      summary TEXT NOT NULL CHECK (length(summary) <= 1200),
      latest_update TEXT NOT NULL CHECK (length(latest_update) <= 600),
      timing TEXT NOT NULL CHECK (length(timing) <= 100),
      state TEXT NOT NULL CHECK (state IN ('open', 'waiting', 'snoozed', 'done', 'dismissed')),
      snoozed_until TEXT,
      main_action TEXT NOT NULL CHECK (main_action IN ('reply', 'schedule', 'contact', 'none')),
      notes TEXT NOT NULL CHECK (length(notes) <= 2000),
      due TEXT,
      set_by_you TEXT NOT NULL,
      made_at TEXT NOT NULL,
      CHECK ((state = 'snoozed') = (snoozed_until IS NOT NULL))
    ) STRICT`,
    `CREATE TABLE brief_history (id INTEGER PRIMARY KEY AUTOINCREMENT, matter TEXT NOT NULL, at TEXT NOT NULL, who TEXT NOT NULL, what TEXT NOT NULL CHECK (length(what) BETWEEN 1 AND 300)) STRICT`,
    'CREATE INDEX brief_history_by_matter ON brief_history (matter)',
    // The time a matter's state is as of: empty until its state first changes.
    'ALTER TABLE brief_matters ADD COLUMN state_as_of TEXT',
    // A matter whose state changed before that column existed keeps the date
    // of its last change of state, which its own history holds: the newest
    // line that says a state was set. Until now only the person set a state,
    // so each such date is the moment the person set it.
    `UPDATE brief_matters SET state_as_of = (
      SELECT h.at FROM brief_history h
      WHERE h.matter = brief_matters.id
        AND (h.what IN ('Marked done.', 'Marked waiting.', 'Dismissed.', 'Reopened.', 'Back on the Brief.') OR substr(h.what, 1, 14) = 'Snoozed until ')
      ORDER BY h.id DESC LIMIT 1
    ) WHERE state_as_of IS NULL`,
    // The person's saved views of the Brief: a name and a layout. A view the
    // person removes is marked so and kept, and its name is free again.
    `CREATE TABLE brief_views (
      id TEXT PRIMARY KEY,
      version INTEGER NOT NULL CHECK (version >= 1),
      name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 60),
      layout TEXT NOT NULL CHECK (length(layout) BETWEEN 2 AND 4000 AND json_valid(layout)),
      made_at TEXT NOT NULL,
      removed_at TEXT
    ) STRICT`,
    'CREATE UNIQUE INDEX brief_views_live_name ON brief_views (lower(name)) WHERE removed_at IS NULL',
    // The person's own fields on matters. A field the person removes is
    // archived and kept, with its values, and its name is free again.
    `CREATE TABLE brief_fields (
      id TEXT PRIMARY KEY,
      version INTEGER NOT NULL CHECK (version >= 1),
      name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 40),
      type TEXT NOT NULL CHECK (type IN ('text', 'number', 'date', 'choice')),
      choices TEXT NOT NULL CHECK (length(choices) BETWEEN 2 AND 2100 AND json_valid(choices)),
      archived INTEGER NOT NULL CHECK (archived IN (0, 1)),
      made_at TEXT NOT NULL
    ) STRICT`,
    'CREATE UNIQUE INDEX brief_fields_live_name ON brief_fields (lower(name)) WHERE archived = 0',
    'CREATE TABLE brief_field_values (matter TEXT NOT NULL, field TEXT NOT NULL, value TEXT NOT NULL CHECK (length(value) BETWEEN 1 AND 200), PRIMARY KEY (matter, field)) STRICT',
    `CREATE TABLE brief_done_changes (
      matter TEXT NOT NULL,
      done_version INTEGER NOT NULL CHECK (done_version >= 2),
      who TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('open', 'waiting', 'dismissed', 'snoozed')),
      snoozed_until TEXT,
      PRIMARY KEY (matter, done_version),
      CHECK ((state = 'snoozed') = (snoozed_until IS NOT NULL))
    ) STRICT`,
    // The owner's authority for one named agent to use ordinary Brief
    // actions: dismiss, restore or reopen a matter, and edit it. A row is
    // kept when the authority is given and when it is taken away, so a
    // revision is never reused. No row is no authority, which is what every
    // install has until the owner gives one.
    `CREATE TABLE brief_agent_authority (
      agent TEXT PRIMARY KEY,
      allowed INTEGER NOT NULL CHECK (allowed IN (0, 1)),
      revision INTEGER NOT NULL CHECK (revision >= 1),
      set_at TEXT NOT NULL
    ) STRICT`,
  ],
};

// The order of the matters within a group of the Brief: the one that has
// waited longest on top, counted from when it came back onto the Brief. Both
// are the owner's decisions, stated once in step 3 of this part's contract.
// Here that is the time the matter's state is as of, or the time it was made
// when its state has never changed, or for a snoozed matter the snooze's own
// time. It is not a ranking. `since` is that time, which is also what a
// matter's line says it has waited since, so its place and its wait are read
// from the one expression and cannot disagree.
const SINCE = "CASE WHEN state = 'snoozed' THEN snoozed_until ELSE COALESCE(state_as_of, made_at) END";
const BRIEF_ORDER = `${SINCE} ASC, id ASC`;
const HISTORY_ORDER = `${SINCE} DESC, id DESC`;
// What a search finds: the newest made first.
const SEARCH_ORDER = 'made_at DESC, id DESC';

const COLUMNS =
  'id, version, kind, lane, title, next_action, owed_by, summary, latest_update, timing, state, snoozed_until, main_action, notes, due, set_by_you';

type MatterRow = Omit<Matter, 'set_by_you'> & { set_by_you: string };
type MatterSummary = Pick<Matter, 'id' | 'title' | 'state'>;

async function matterSummaries(store: Store, ids: readonly string[]): Promise<Map<string, MatterSummary>> {
  if (ids.length === 0) return new Map();
  const matters = await store.rows<MatterSummary>(
    'SELECT id, title, state FROM brief_matters WHERE id IN (SELECT value FROM json_each(?))',
    JSON.stringify([...new Set(ids)]),
  );
  return new Map(matters.map((matter) => [matter.id, matter]));
}

function historyCursor(person: string, size: number, { at, key }: PersonHistoryBoundary): string {
  return JSON.stringify([person, size, at, key]);
}

function historyBoundary(page: string, person: string, size: number): PersonHistoryBoundary | undefined {
  let value: unknown;
  try {
    value = JSON.parse(page);
  } catch {
    return undefined;
  }
  if (!Array.isArray(value) || value.length !== 4) return undefined;
  const [owner, count, at, key]: unknown[] = value;
  if (owner !== person || count !== size || !isUtcTime(at) || new Date(at).toISOString() !== at || typeof key !== 'string') return undefined;
  const [kind, id, ...extra] = key.split(':');
  if ((kind !== 'matter' && kind !== 'message') || !isId(id) || extra.length !== 0) return undefined;
  return historyCursor(person, size, { at, key }) === page ? { at, key } : undefined;
}

function matterOf(row: MatterRow): Matter {
  return { ...row, set_by_you: JSON.parse(row.set_by_you) as PersonField[] };
}

// A new ID for a matter: 16 lowercase hex digits from the runtime's own
// random generator.
export function newMatterId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(8)), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function historyWrite(matter: string, line: HistoryLine): Write {
  if (!isHistoryLine(line)) {
    throw new TypeError('A history line must be exactly: at, who, what.');
  }
  return { sql: 'INSERT INTO brief_history (matter, at, who, what) VALUES (?, ?, ?, ?)', values: [matter, line.at, line.who, line.what] };
}

// The writes that add a new matter, with its first history line. A value
// that is not exactly a matter, or holds a summary over its limit, is
// refused here, before it can be written.
export function newMatterWrites(matter: Matter, who: Who, at: Date): Write[] {
  if (!isMatter(matter)) {
    throw new TypeError('A matter must be exactly a matter, within its limits.');
  }
  const when = at.toISOString();
  return [
    {
      sql: `INSERT INTO brief_matters (${COLUMNS}, made_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      values: [
        matter.id,
        matter.version,
        matter.kind,
        matter.lane,
        matter.title,
        matter.next_action,
        matter.owed_by,
        matter.summary,
        matter.latest_update,
        matter.timing,
        matter.state,
        matter.snoozed_until,
        matter.main_action,
        matter.notes,
        matter.due,
        JSON.stringify(matter.set_by_you),
        when,
      ],
    },
    historyWrite(matter.id, { at: when, who, what: 'This matter was made.' }),
  ];
}

// A matter with the fields in use and its values in them, in one read, so
// what it says of the values is true of the matter at the version it gives.
async function matterAndValues(store: Store, id: string): Promise<{ matter: Matter; fields: Field[]; values: Record<string, string> } | undefined> {
  const [row] = await store.rows<MatterRow & { fields: string; field_values: string }>(`SELECT ${COLUMNS}, ${FIELDS_COLUMN}, ${VALUES_COLUMN} FROM brief_matters WHERE id = ?`, id);
  if (row === undefined) {
    return undefined;
  }
  const { fields, field_values: values, ...matterRow } = row;
  return { matter: matterOf(matterRow), fields: fieldsOf(fields), values: valuesOf(values) };
}

async function matterById(store: Store, id: string): Promise<Matter | undefined> {
  const [row] = await store.rows<MatterRow>(`SELECT ${COLUMNS} FROM brief_matters WHERE id = ?`, id);
  return row === undefined ? undefined : matterOf(row);
}

// A write that makes the landing clash unless the matter is still at the
// version that was read.
function stillAt(matter: Matter): Write {
  return stillTrue('SELECT 1 FROM brief_matters WHERE id = ? AND version = ?', [matter.id, matter.version]);
}

function unknownMatter(): Outcome {
  return { answer: { result: 'unknown_matter', description: 'No matter has that ID.' } };
}

function invalid(about: string): Outcome {
  return { answer: { result: 'invalid_input', description: `The input is not what this operation takes. ${about}` } };
}

// One agent's authority to use ordinary Brief actions, as the owner set it.
type Authority = { agent: string; allowed: boolean; revision: number; set_at: string };
type AuthorityRow = { agent: string; allowed: number; revision: number; set_at: string };

const AUTHORITY_COLUMNS = 'agent, allowed, revision, set_at';

function authorityOf(row: AuthorityRow): Authority {
  return { agent: row.agent, allowed: row.allowed === 1, revision: row.revision, set_at: row.set_at };
}

async function authorityRow(store: Store, agent: string): Promise<AuthorityRow | undefined> {
  return (await store.rows<AuthorityRow>(`SELECT ${AUTHORITY_COLUMNS} FROM brief_agent_authority WHERE agent = ?`, agent))[0];
}

// What one caller may do here. The person acts as ever. An agent needs the
// owner's Brief authority for this install, and its change must not land after
// the owner takes that authority away: the guard makes the landing clash.
type Delegation = { kind: 'person' } | { kind: 'agent'; guard: Write } | { kind: 'refused'; outcome: Outcome };

async function delegationOf(store: Store, caller: Caller): Promise<Delegation> {
  if (caller.kind !== 'agent') {
    return { kind: 'person' };
  }
  const row = await authorityRow(store, caller.id);
  if (row === undefined || row.allowed !== 1) {
    return { kind: 'refused', outcome: { answer: { result: 'not_allowed', description: 'The owner has not given this agent Brief authority.' } } };
  }
  return {
    kind: 'agent',
    guard: stillTrue('SELECT 1 FROM brief_agent_authority WHERE agent = ? AND allowed = 1 AND revision = ?', [row.agent, row.revision]),
  };
}

const KIND_WORDS: Record<MatterKind, string> = { money: 'Money', do: 'Do', reply: 'Reply' };

// The history line for one field the person changed.
function editLine(field: PersonField, value: string): string {
  switch (field) {
    case 'title':
      return `The title was changed to "${value}".`;
    case 'notes':
      return value === '' ? 'The notes were cleared.' : 'The notes were changed.';
    case 'due':
      return value === '' ? 'The due date was cleared.' : `The due date was set to ${value}.`;
    case 'kind':
      return `The kind was changed to ${KIND_WORDS[value as MatterKind]}.`;
    case 'lane':
      return `The lane was changed to ${value}.`;
  }
}

function stateLine(from: MatterState, to: MatterState, until: string | null): string {
  switch (to) {
    case 'done':
      return 'Marked done.';
    case 'waiting':
      return 'Marked waiting.';
    case 'dismissed':
      return 'Dismissed.';
    case 'snoozed':
      return `Snoozed until ${until!.slice(0, 16).replace('T', ' ')} UTC.`;
    case 'open':
      return from === 'done' || from === 'dismissed' ? 'Reopened.' : 'Back on the Brief.';
  }
}

function stateChange(matter: Matter, to: MatterState, until: string | null, who: Who, now: Date, undoDone = false): Outcome & { writes: Write[] } {
  const at = now.toISOString();
  const after: Matter = { ...matter, version: matter.version + 1, state: to, snoozed_until: until };
  const line = stateLine(matter.state, to, until);
  return {
    on: `matter:${matter.id}`,
    answer: { result: 'changed', description: `The matter "${matter.title}" is now ${to}.`, matter: after },
    writes: [
      stillAt(matter),
      {
        sql: 'UPDATE brief_matters SET version = ?, state = ?, snoozed_until = ?, state_as_of = ? WHERE id = ? AND version = ?',
        values: [after.version, to, until, at, matter.id, matter.version],
      },
      historyWrite(matter.id, { at, who, what: undoDone ? `Undid Done. ${line}` : line }),
    ],
  };
}

function dispositionChanged(matter: Matter): Outcome {
  return {
    on: `matter:${matter.id}`,
    answer: { result: 'changed_since', description: 'The matter changed first. Read it again.', matter },
  };
}

// The line of each matter shown, by its ID: since when it has waited, the
// time the Brief orders it by; where it came from, the kind and account of
// its newest message in force that sources knows; and who it is with, its
// first person in force, accepted before proposed, oldest first, with how
// many more there are. Never a sender's name. Three reads however many
// matters there are, each from the part that owns what it reads.
async function briefLines(store: Store, shown: readonly { id: string; since: string }[]): Promise<Record<string, BriefLine>> {
  const links = await linksInForceOf(store, shown.map((matter) => matter.id));
  const messages = links.filter((link) => link.kind === 'message');
  const persons = links.filter((link) => link.kind === 'person');
  const [origins, people] = await Promise.all([originOf(store, messages.map((link) => link.message!), { voicemail: true }), peopleByIds(store, persons.map((link) => link.person!))]);
  const names = new Map(people.map((person) => [person.id, person.name]));
  // Each matter's links, read once, in the order links gave them: oldest first.
  const byMatter = new Map<string, { messages: Link[]; persons: Link[] }>();
  for (const link of links) {
    const own = byMatter.get(link.matter) ?? { messages: [], persons: [] };
    (link.kind === 'message' ? own.messages : own.persons).push(link);
    byMatter.set(link.matter, own);
  }
  const lines: Record<string, BriefLine> = {};
  for (const { id, since } of shown) {
    const own = byMatter.get(id) ?? { messages: [], persons: [] };
    // Newest first, by when the message happened.
    const newest = own.messages
      .filter((link) => origins.has(link.message!))
      .sort((a, b) => (a.sent_at! < b.sent_at! ? 1 : a.sent_at! > b.sent_at! ? -1 : 0))[0];
    const first = [...own.persons.filter((link) => link.state === 'active'), ...own.persons.filter((link) => link.state === 'proposed')].find((link) => names.has(link.person!));
    const person: BriefLinePerson | null =
      first === undefined ? null : { id: first.person!, name: names.get(first.person!)!, state: first.state === 'active' ? 'active' : 'proposed', more: own.persons.length - 1 };
    lines[id] = { since, from: newest === undefined ? null : origins.get(newest.message!)!, person };
  }
  return lines;
}

export async function callMatters(store: Store, messages: readonly string[]): Promise<Map<string, { id: string; title: string }>> {
  const links = await mattersOfMessages(store, messages);
  if (links.length === 0) return new Map();
  const ids = [...new Set(links.map(({ matter }) => matter))];
  const matters = await store.rows<{ id: string; title: string }>(
    'SELECT id, title FROM brief_matters WHERE id IN (SELECT value FROM json_each(?))', JSON.stringify(ids),
  );
  const byId = new Map(matters.map((matter) => [matter.id, matter]));
  return new Map(links.flatMap(({ message, matter }) => {
    const found = byId.get(matter);
    return found === undefined ? [] : [[message, found]];
  }));
}

// What the program may hand Brief to read for a matter's history beyond its
// own rows and its message and person links: the dated lines of the matter's
// project links. Without it a matter's history has none.
export type BriefReads = {
  projectHistory?: (matter: string) => Promise<HistoryLine[]>;
  sentReplyReceipt?: (original: { account: string; thread: string; parent: string }) => Promise<string | undefined>;
  agentRegistered?: (agent: string) => Promise<Write | null>;
};

export function briefWork(store: Store, reads: BriefReads = {}): Readonly<Record<string, Work>> {
  return {
    ...viewsWork(store, { matterAt: async (id) => matterAndValues(store, id), stillAt, historyWrite }),
    async brief_list({ input, now }) {
      const show = input.show === 'history' || input.show === 'waiting' ? input.show : 'brief';
      const lane = typeof input.lane === 'string' ? input.lane : null;
      if (lane !== null && !isLane(lane)) {
        return invalid('`lane` must be lowercase letters, digits and dashes.');
      }
      const when = now.toISOString();
      // On the Brief: open matters, and snoozed ones whose time has come.
      const onBrief = "(state = 'open' OR (state = 'snoozed' AND snoozed_until <= ?1))";
      const inLane = lane === null ? '' : ' AND lane = ?2';
      const laneValues = lane === null ? [when] : [when, lane];
      // Every statement here names ?1, the time now, so each takes the same values.
      const which = {
        brief: onBrief,
        waiting: "(state = 'waiting' AND ?1 IS NOT NULL)",
        history: "(state IN ('done', 'dismissed') AND ?1 IS NOT NULL)",
      }[show];
      const order = show === 'history' ? HISTORY_ORDER : BRIEF_ORDER;
      // Each matter shown with its own values in the person's fields, and the
      // counts with the fields in use: no read of their own for either.
      const shown = await store.rows<MatterRow & { since: string; field_values: string }>(
        `SELECT ${COLUMNS}, ${SINCE} AS since, ${VALUES_COLUMN} FROM brief_matters WHERE ${which}${inLane} ORDER BY ${order}`,
        ...laneValues,
      );
      const [counts] = await store.rows<{ brief: number; waiting: number; fields: string }>(
        `SELECT COALESCE(SUM(${onBrief}), 0) AS brief, COALESCE(SUM(state = 'waiting'), 0) AS waiting, ${FIELDS_COLUMN} FROM brief_matters WHERE 1 = 1${inLane}`,
        ...laneValues,
      );
      const laneStates = show === 'history' ? which : `${onBrief} OR state = 'waiting'`;
      const lanes = await store.rows<{ lane: string }>(
        `SELECT DISTINCT lane FROM brief_matters WHERE ${laneStates} ORDER BY lane`,
        when,
      );
      const matters = shown.map(({ since: _since, field_values: _values, ...row }) => matterOf(row));
      const lines = await briefLines(store, shown);
      const fields = fieldsOf(counts!.fields);
      const values: Record<string, Record<string, string>> = {};
      for (const row of shown) {
        const own = valuesOf(row.field_values);
        if (Object.keys(own).length > 0) {
          values[row.id] = own;
        }
      }
      const groups = MATTER_KINDS.map((kind) => {
        const inGroup = matters.filter((matter) => matter.kind === kind);
        return { kind, count: inGroup.length, matters: inGroup };
      });
      const what = { brief: 'The Brief', waiting: 'The matters marked waiting', history: 'The matters marked done or dismissed' }[show];
      return {
        answer: {
          result: 'brief',
          description: `${what}${lane === null ? '' : ` in the lane ${lane}`}: ${matters.length} matters.`,
          show,
          lane,
          groups,
          lines,
          fields,
          values,
          lanes: lanes.map((row) => row.lane),
          counts: { brief: counts?.brief ?? 0, waiting: counts?.waiting ?? 0 },
        },
      };
    },

    async matter_get({ caller, input }) {
      // The matter, and its values in the person's fields in use, in one read.
      const found = await matterAndValues(store, String(input.matter));
      if (found === undefined) {
        return unknownMatter();
      }
      const { matter, fields, values } = found;
      const links = await linksOfMatter(store, matter.id);
      const own = await store.rows<HistoryLine>('SELECT at, who, what FROM brief_history WHERE matter = ? ORDER BY id', matter.id);
      const onProjects = (await reads.projectHistory?.(matter.id)) ?? [];
      // Oldest first, with the matter's own line before a link's at the same
      // time, then turned round: newest first.
      const history = [...own, ...linkHistory(links), ...onProjects].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0)).reverse();
      // The messages, newest first.
      const inForce = links
        .filter((link) => link.kind === 'message' && link.state !== 'removed')
        .sort((a, b) => (a.sent_at! < b.sent_at! ? 1 : a.sent_at! > b.sent_at! ? -1 : 0));
      // Whether each can still be found at its source, as sources keeps it.
      // Only a message its source said it no longer has is gone.
      const ids = inForce.map((link) => link.message!);
      const level = levelOf(caller);
      const sources = await linkedSources(store, ids, level !== null && levelReaches(level, 'prepare'));
      const calls = new Map<string, CallHandover>();
      const messages = inForce.map(({ id, message, quote, sender, sent_at }) => {
        const source = sources.get(message!);
        const call = source?.call;
        if (call !== undefined) calls.set(message!, call);
        return {
          link: id, message, quote, sender, sent_at, reachable: source?.reachable === 'gone' ? 'gone' : 'yes',
          ...(call === undefined ? {} : { call }),
          ...(level === 'you' && source?.kind === 'mail' && source.reachable !== 'gone' ? { can_reply_mail: true } : {}),
          ...(level === 'you' && source !== undefined && source.kind !== 'mail' && source.reachable !== 'gone' ? { reply_channel: source.kind } : {}),
        };
      });
      const people = links
        .filter((link) => link.kind === 'person' && link.state !== 'removed')
        .map(({ id, person, state }) => ({ link: id, person, state }));
      return {
        answer: { result: 'matter', description: `The matter "${matter.title}".`, matter, messages, people, history, fields, values },
        ...(calls.size === 0 ? {} : { finalCheck: stillReturnableCalls(calls) }),
      };
    },

    async reply_context({ input }) {
      const matter = String(input.matter);
      const link = String(input.link);
      const source = String(input.source);
      const [current] = await store.rows<{ version: number }>('SELECT version FROM brief_matters WHERE id = ?', matter);
      const reply = (result: keyof typeof REPLY_CONTEXT_RESULTS): Outcome => ({
        answer: { result, description: REPLY_CONTEXT_RESULTS[result] },
      });
      if (current === undefined) return reply('unknown_matter');
      if (current.version !== input.version) return reply('changed_since');
      const selected = await linkById(store, link);
      if (selected?.kind !== 'message' || selected.state !== 'active' || selected.matter !== matter || selected.message !== source) {
        return reply('not_linked');
      }
      const saved = await storedMailParent(store, source);
      if (saved.result !== 'mail_parent') return reply(saved.result);
      const receipt = await reads.sentReplyReceipt?.(saved);
      return { answer: { ...saved, description: REPLY_CONTEXT_RESULTS.mail_parent,
        ...(receipt === undefined ? {} : { reply_sent: true, reply_receipt: receipt }) } };
    },

    async matter_search({ input }) {
      // No pattern: each field and the words are lower-cased (the letters A
      // to Z only) and the words looked for as they are, so no character in
      // them is special and their length has no other limit. The words are a
      // value, never part of the query.
      const fields = ['title', 'next_action', 'owed_by', 'summary', 'latest_update', 'timing', 'notes'];
      const found = await store.rows<MatterRow>(
        `SELECT ${COLUMNS} FROM brief_matters WHERE ${fields.map((field) => `instr(lower(${field}), lower(?1)) > 0`).join(' OR ')} ORDER BY ${SEARCH_ORDER} LIMIT ?2`,
        String(input.words),
        SEARCH_LIMIT,
      );
      const description =
        found.length === SEARCH_LIMIT
          ? `At least ${SEARCH_LIMIT} matters hold those words. These are the newest ${SEARCH_LIMIT}.`
          : `${found.length} matters hold those words.`;
      return { answer: { result: 'found', description, matters: found.map(matterOf) } };
    },

    async matter_by_thread({ input }) {
      const account = String(input.account);
      const threads = String(input.threads).split(',');
      if (threads.length > THREADS_LIMIT || !threads.every((thread) => /^[A-Za-z0-9_-]{1,200}$/.test(thread))) {
        return { answer: { result: 'invalid_input', description: `threads must be up to ${THREADS_LIMIT} conversation IDs separated by commas.` } };
      }
      // Three reads, each one query: the account's messages in these
      // conversations, from sources; the matter each is linked to, from
      // links; and those matters' titles and states, here.
      const messages = await mailOfThreads(store, account, threads);
      const links = await mattersOfMessages(store, messages.map((message) => message.id));
      const byId = await matterSummaries(store, links.map((link) => link.matter));
      const threadOf = new Map(messages.map((message) => [message.id, message.thread]));
      const pairs = new Map<string, { thread: string; matter: string; title: string; state: string }>();
      for (const link of links) {
        const matter = byId.get(link.matter);
        const thread = threadOf.get(link.message);
        if (matter !== undefined && thread !== undefined) {
          pairs.set(`${thread} ${matter.id}`, { thread, matter: matter.id, title: matter.title, state: matter.state });
        }
      }
      const found = [...pairs.values()];
      return { answer: { result: 'found', description: `${new Set(found.map((one) => one.thread)).size} of these conversations of the mailbox ${account} belong to a matter.`, matters: found } };
    },

    async person_history({ caller, input }) {
      const person = input.person;
      if (!isId(person)) return { answer: { result: 'invalid_input', description: 'Give a saved person ID.' } };
      const size = Number(input.size ?? PERSON_HISTORY_SIZE);
      const before = input.page === undefined ? undefined : historyBoundary(String(input.page), person, size);
      if (input.page !== undefined && before === undefined) {
        return { answer: { result: 'invalid_input', description: 'Use the next cursor from person_history with the same person and size.' } };
      }
      const [saved] = await peopleByIds(store, [person]);
      if (saved === undefined) return { answer: { result: 'unknown_person', description: 'No person has that ID.' } };

      const { rows, next } = await linkedHistoryOfPerson(store, person, { size, before });
      const ids = rows.flatMap(({ message }) => message === null ? [] : [message]);
      const [matters, origins, availability] = await Promise.all([
        matterSummaries(store, rows.map(({ matter }) => matter)), originOf(store, ids, { voicemail: true }), linkedSources(store, ids),
      ]);
      const mail = [...origins.values()].find(({ kind }) => kind === 'mail');
      // The handover rule applies to the install, so check once for the page.
      const mailRestricted = mail !== undefined && (await referenceRefusal(store, caller, mail.account)) !== undefined;
      const history = rows.map(({ matter, message, at, shared }) => {
        const details = matters.get(matter) ?? { id: matter, title: null, state: null };
        if (message === null) return { matter: details, message, at, shared, source: null };

        const origin = origins.get(message);
        const reachable = availability.get(message)?.reachable;
        const status = origin === undefined && reachable === undefined ? 'missing'
          : origin === undefined || reachable === undefined ? 'partial'
          : reachable === 'gone' ? 'gone'
          : mailRestricted && origin.kind === 'mail' ? 'reference_level'
          : reachable === 'not_reachable' ? 'not_reachable'
          : 'check_on_demand';
        const open = status === 'check_on_demand' || status === 'not_reachable' ? 'source_open' : null;
        return {
          matter: details, message, at, shared,
          source: { kind: origin?.kind ?? null, account: origin?.account ?? null, ...(origin?.via === 'voicemail' ? { via: origin.via } : {}), status, open },
        };
      });
      return {
        answer: {
          result: 'listed', description: history.length === 0 ? 'No linked history on this page.' : 'Linked history only.', coverage: 'linked_history',
          person: { id: saved.id, confirmed: saved.confirmed }, history, next: next === null ? null : historyCursor(person, size, next),
        },
      };
    },

    async matter_edit({ caller, input, now }) {
      const delegation = await delegationOf(store, caller);
      if (delegation.kind === 'refused') {
        return delegation.outcome;
      }
      const matter = await matterById(store, String(input.matter));
      if (matter === undefined) {
        return unknownMatter();
      }
      const on = `matter:${matter.id}`;
      const guard = delegation.kind === 'agent' ? [delegation.guard] : [];
      if (input.version !== matter.version) {
        return {
          on,
          answer: { result: 'changed_since', description: `Someone changed this first. The matter is now at version ${matter.version}.`, matter },
          ...(guard.length === 0 ? {} : { writes: guard }),
        };
      }
      if (typeof input.due === 'string' && input.due !== '' && !isDate(input.due)) {
        return { on, ...invalid('`due` must be a real date written YYYY-MM-DD, or empty.') };
      }
      if (typeof input.lane === 'string' && !isLane(input.lane)) {
        return { on, ...invalid('`lane` must be lowercase letters, digits and dashes.') };
      }
      const given: Partial<Record<PersonField, string>> = {};
      for (const field of ['title', 'notes', 'due', 'kind', 'lane'] as const) {
        if (typeof input[field] === 'string') {
          given[field] = input[field];
        }
      }
      if (Object.keys(given).length === 0) {
        return { on, ...invalid('Give at least one of `title`, `notes`, `due`, `kind` or `lane`.') };
      }
      const changed = (Object.entries(given) as [PersonField, string][]).filter(([field, value]) => (matter[field] ?? '') !== value);
      if (changed.length === 0) {
        return { on, answer: { result: 'already_so', description: 'Every field given already had that value.', matter }, ...(guard.length === 0 ? {} : { writes: guard }) };
      }
      const who = whoOf(caller)!;
      const after: Matter = { ...matter, version: matter.version + 1 };
      for (const [field, value] of changed) {
        if (field === 'due') {
          after.due = value === '' ? null : value;
        } else if (field === 'kind') {
          after.kind = value as MatterKind;
        } else {
          after[field] = value;
        }
        if (!after.set_by_you.includes(field)) {
          after.set_by_you = [...after.set_by_you, field];
        }
      }
      const at = now.toISOString();
      return {
        on,
        answer: { result: 'changed', description: `The matter "${after.title}" was changed.`, matter: after },
        writes: [
          ...guard,
          stillAt(matter),
          {
            sql: 'UPDATE brief_matters SET version = ?, kind = ?, lane = ?, title = ?, notes = ?, due = ?, set_by_you = ? WHERE id = ? AND version = ?',
            values: [after.version, after.kind, after.lane, after.title, after.notes, after.due, JSON.stringify(after.set_by_you), matter.id, matter.version],
          },
          ...changed.map(([field, value]) => historyWrite(matter.id, { at, who, what: editLine(field, value) })),
        ],
      };
    },

    async matter_set_state({ caller, input, now }) {
      const delegation = await delegationOf(store, caller);
      if (delegation.kind === 'refused') {
        return delegation.outcome;
      }
      if (delegation.kind === 'agent') {
        // An agent changes only what the owner's Brief authority covers, and
        // only the version of the matter it was shown.
        if (input.version === undefined) {
          return invalid('An agent must give the version of the matter that was shown.');
        }
        if (input.to !== 'open' && input.to !== 'dismissed') {
          return { answer: { result: 'not_allowed', description: 'An agent may only dismiss, restore or reopen a matter.' } };
        }
      }
      const guard = delegation.kind === 'agent' ? [delegation.guard] : [];
      const matter = await matterById(store, String(input.matter));
      if (matter === undefined) {
        return unknownMatter();
      }
      if (input.version !== undefined && matter.version !== input.version) {
        return { ...dispositionChanged(matter), ...(guard.length === 0 ? {} : { writes: guard }) };
      }
      const on = `matter:${matter.id}`;
      const to = input.to as MatterState;
      let until: string | null = null;
      if (to === 'snoozed') {
        if (typeof input.until !== 'string' || !isUtcTime(input.until) || new Date(input.until) <= now) {
          return { on, ...invalid('With snoozed, `until` must be a UTC time still to come, such as 2026-12-01T08:00:00Z.') };
        }
        until = new Date(input.until).toISOString();
      } else if (input.until !== undefined) {
        return { on, ...invalid('`until` is given with snoozed only.') };
      }
      if (matter.state === to && matter.snoozed_until === until) {
        return {
          on,
          answer: { result: 'already_so', description: `The matter was already ${to}.`, matter },
          ...(guard.length === 0 && input.version === undefined ? {} : { writes: [...guard, ...(input.version === undefined ? [] : [stillAt(matter)])] }),
        };
      }
      const change = stateChange(matter, to, until, whoOf(caller)!, now);
      return { ...change, writes: [...guard, ...change.writes] };
    },

    async matter_done({ caller, input, now }) {
      const matter = await matterById(store, String(input.matter));
      if (matter === undefined) {
        return unknownMatter();
      }
      if (matter.version !== input.version) {
        return dispositionChanged(matter);
      }
      if (matter.state === 'done') {
        return {
          on: `matter:${matter.id}`,
          answer: { result: 'already_so', description: 'The matter was already done.', matter },
          writes: [stillAt(matter)],
        };
      }
      const who = whoOf(caller)!;
      const doneVersion = matter.version + 1;
      const change = stateChange(matter, 'done', null, who, now);
      return {
        ...change,
        answer: { ...change.answer, done_version: doneVersion },
        writes: [
          ...change.writes,
          {
            sql: 'INSERT INTO brief_done_changes (matter, done_version, who, state, snoozed_until) VALUES (?, ?, ?, ?, ?)',
            values: [matter.id, doneVersion, who, matter.state, matter.snoozed_until],
          },
        ],
      };
    },

    async matter_undo_done({ caller, input, now }) {
      const matter = await matterById(store, String(input.matter));
      if (matter === undefined) {
        return unknownMatter();
      }
      if (matter.version !== input.done_version) {
        return dispositionChanged(matter);
      }
      const who = whoOf(caller)!;
      const [before] = await store.rows<Pick<Matter, 'state' | 'snoozed_until'>>(
        'SELECT state, snoozed_until FROM brief_done_changes WHERE matter = ? AND done_version = ? AND who = ?',
        matter.id, matter.version, who,
      );
      if (matter.state !== 'done' || before === undefined) {
        return {
          on: `matter:${matter.id}`,
          answer: { result: 'not_own_done', description: 'There is no Done change by this caller to undo at that matter version.' },
          writes: [stillAt(matter)],
        };
      }
      if (before.snoozed_until !== null && new Date(before.snoozed_until) <= now) {
        return stateChange(matter, 'open', null, who, now, true);
      }
      return stateChange(matter, before.state, before.snoozed_until, who, now, true);
    },

    async link_move_message({ caller, input, now }) {
      const link = await linkById(store, String(input.link));
      if (link === undefined || link.kind !== 'message') {
        return { answer: { result: 'unknown_link', description: 'No message link has that ID.' } };
      }
      const on = `matter:${link.matter}`;
      if (link.state === 'removed') {
        return { on, answer: { result: 'changed_since', description: 'Someone changed this first. That message link was already moved or removed.' } };
      }
      const target = await matterById(store, String(input.to));
      if (target === undefined) {
        return { on, answer: { result: 'unknown_matter', description: 'No matter has the ID it was to go to.' } };
      }
      if (target.id === link.matter) {
        return { on, answer: { result: 'same_matter', description: `The message already belongs to the matter "${target.title}".` } };
      }
      const id = newLinkId();
      const writes = moveWrites(link, target.id, id, whoOf(caller)!, now);
      const moved: Answer = {
        result: 'moved',
        description: `The message from ${link.sender} now belongs to the matter "${target.title}".`,
        link: id,
        from: link.matter,
        to: target.id,
      };
      // No operation removes a matter, so the target stays. The guard makes
      // that a rule of this landing rather than a fact about the others.
      return { on, answer: moved, writes: [stillTrue('SELECT 1 FROM brief_matters WHERE id = ?', [target.id]), ...writes] };
    },

    async brief_authority_list() {
      const rows = await store.rows<AuthorityRow>(`SELECT ${AUTHORITY_COLUMNS} FROM brief_agent_authority ORDER BY agent`);
      const authorities = rows.map(authorityOf);
      return {
        answer: {
          result: 'listed',
          description: authorities.length === 1
            ? 'This install has recorded Brief authority for 1 agent.'
            : `This install has recorded Brief authority for ${authorities.length} agents.`,
          authorities,
        },
      };
    },

    async brief_authority_set({ input, now }) {
      const agent = String(input.agent);
      if (!isId(agent)) {
        return invalid('`agent` must be the ID of a registered agent, as agent_list shows it.');
      }
      // Only a registered agent record can be given authority. Historical rows
      // stay readable in the list, but an absent or malformed target is never
      // written, even to revoke it.
      const registered = await reads.agentRegistered?.(agent);
      if (registered === undefined || registered === null) {
        return { answer: { result: 'unknown_agent', description: 'No agent has that ID.' } };
      }
      const allowed = input.allowed === true;
      const row = await authorityRow(store, agent);
      const revision = row?.revision ?? 0;
      const on = `agent:${agent}`;
      if (input.revision !== revision) {
        return {
          on,
          answer: {
            result: 'changed_since',
            description: row === undefined
              ? 'No Brief authority is recorded for that agent. Read it again.'
              : `The Brief authority changed first. It is now at revision ${revision}.`,
            ...(row === undefined ? {} : { authority: authorityOf(row) }),
          },
        };
      }
      if (row !== undefined && (row.allowed === 1) === allowed) {
        return {
          on,
          answer: { result: 'already_so', description: 'The agent already had that Brief authority.', authority: authorityOf(row) },
          writes: [registered, stillTrue('SELECT 1 WHERE coalesce((SELECT revision FROM brief_agent_authority WHERE agent = ?), 0) = ?', [agent, revision])],
        };
      }
      const at = now.toISOString();
      const after: Authority = { agent, allowed, revision: revision + 1, set_at: at };
      return {
        on,
        answer: {
          result: 'saved',
          description: allowed ? 'The agent may now use ordinary Brief actions.' : 'The agent may no longer use ordinary Brief actions.',
          authority: after,
        },
        writes: [
          registered,
          stillTrue('SELECT 1 WHERE coalesce((SELECT revision FROM brief_agent_authority WHERE agent = ?), 0) = ?', [agent, revision]),
          {
            sql: `INSERT INTO brief_agent_authority (agent, allowed, revision, set_at) VALUES (?, ?, ?, ?)
              ON CONFLICT (agent) DO UPDATE SET allowed = excluded.allowed, revision = excluded.revision, set_at = excluded.set_at`,
            values: [agent, allowed ? 1 : 0, after.revision, at],
          },
        ],
      };
    },
  };
}

// The kept-answer check of the Brief operations an agent may use with the
// owner's Brief authority. A repeat is answered only while that authority still
// holds: after it is taken away, the agent is refused instead, and the kept
// answer stays for a later call that is authorized again.
export function briefKeptChecks(store: Store): Readonly<Record<string, KeptAnswerCheck>> {
  const check: KeptAnswerCheck = async ({ caller }) => {
    if (caller.kind !== 'agent') {
      return { guard: stillTrue('SELECT 1', []) };
    }
    const row = await authorityRow(store, caller.id);
    if (row !== undefined && row.allowed === 1) {
      return { guard: stillTrue('SELECT 1 FROM brief_agent_authority WHERE agent = ? AND allowed = 1 AND revision = ?', [row.agent, row.revision]) };
    }
    return {
      guard: stillTrue('SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM brief_agent_authority WHERE agent = ? AND allowed = 1)', [caller.id]),
      refusal: { result: 'not_allowed', description: 'The owner has not given this agent Brief authority.' },
    };
  };
  return { matter_edit: check, matter_set_state: check };
}

// ---------------------------------------------------------------------------
// What a sort writes on a matter. Only sorting calls this, as part of
// recording a message as linked.

// The fields a sort may write.
export const SORTED_FIELDS = ['title', 'next_action', 'owed_by', 'summary', 'latest_update', 'timing', 'kind', 'lane', 'main_action'] as const;
export type SortedField = (typeof SORTED_FIELDS)[number];

const SORTED_NAMES: Record<SortedField, string> = {
  title: 'title',
  next_action: 'next action',
  owed_by: 'who owes it',
  summary: 'summary',
  latest_update: 'latest update',
  timing: 'timing',
  kind: 'kind',
  lane: 'lane',
  main_action: 'main action',
};

export type Sorted = {
  // The matter the message is linked to. Left out, a new matter is made.
  matter: string | undefined;
  // The sorted fields given. One left out is left as it is.
  fields: Partial<Record<SortedField, string>>;
  // Whether the message shows the matter is finished.
  close: boolean;
  // When the linked message happened.
  messageAt: string;
};

export type SortedMatter =
  | { found: 'unknown_matter' }
  // The person dismissed it. A sort never changes it, so there are no writes.
  | { found: 'dismissed'; matter: Matter }
  | { found: 'invalid'; about: string }
  | {
      found: 'matter';
      // The matter as it is once the writes land.
      matter: Matter;
      made: boolean;
      // Fields given that the person had set, each left as it was.
      left: SortedField[];
      closed: boolean;
      reopened: boolean;
      // Why a close that was asked for was not made, or null.
      notClosed: string | null;
      writes: Write[];
    };

function oneOf<T extends string>(choices: readonly T[], value: unknown): value is T {
  return choices.some((choice) => choice === value);
}

// The writes for one message linked to a matter: a new matter, or an existing
// one's sorted fields and, under the two rules below, its state. A field the
// person set is never overwritten: it is named in `left` and the rest still
// lands. The writes land only while the matter is at the version read here.
//
// The two state changes a sort may make, and no others. A close, to done,
// from open, waiting or snoozed. And a reopen, from done to open, when the
// message happened after the time the matter's state is as of. A matter that
// was put back to open may be closed only by a message later than that. The
// state a sort sets is as of the message's own time. The state the person
// sets is as of the moment they set it.
export async function sortedMatter(store: Store, sorted: Sorted, who: Who, at: Date): Promise<SortedMatter> {
  const { fields } = sorted;
  if (fields.kind !== undefined && !oneOf(MATTER_KINDS, fields.kind)) {
    return { found: 'invalid', about: '`kind` must be money, do or reply.' };
  }
  if (fields.main_action !== undefined && !oneOf(MAIN_ACTIONS, fields.main_action)) {
    return { found: 'invalid', about: '`main_action` must be reply, schedule, contact or none.' };
  }
  if (fields.lane !== undefined && !isLane(fields.lane)) {
    return { found: 'invalid', about: '`lane` must be lowercase letters, digits and dashes.' };
  }
  const messageAt = new Date(sorted.messageAt);
  const when = at.toISOString();

  if (sorted.matter === undefined) {
    if (fields.title === undefined || fields.kind === undefined || fields.lane === undefined) {
      return { found: 'invalid', about: 'A new matter needs `title`, `kind` and `lane`.' };
    }
    const made: Matter = {
      id: newMatterId(),
      version: 1,
      kind: fields.kind as MatterKind,
      lane: fields.lane,
      title: fields.title,
      next_action: fields.next_action ?? '',
      owed_by: fields.owed_by ?? '',
      summary: fields.summary ?? '',
      latest_update: fields.latest_update ?? '',
      timing: fields.timing ?? '',
      state: 'open',
      snoozed_until: null,
      main_action: (fields.main_action ?? 'none') as MainAction,
      notes: '',
      due: null,
      set_by_you: [],
    };
    if (!isMatter(made)) {
      return { found: 'invalid', about: 'A field of the matter is not within its rule.' };
    }
    const writes = newMatterWrites(made, who, at);
    if (!sorted.close) {
      return { found: 'matter', matter: made, made: true, left: [], closed: false, reopened: false, notClosed: null, writes };
    }
    const done: Matter = { ...made, version: 2, state: 'done' };
    writes.push(
      { sql: "UPDATE brief_matters SET version = 2, state = 'done', state_as_of = ? WHERE id = ? AND version = 1", values: [messageAt.toISOString(), made.id] },
      historyWrite(made.id, { at: when, who, what: stateLine('open', 'done', null) }),
    );
    return { found: 'matter', matter: done, made: true, left: [], closed: true, reopened: false, notClosed: null, writes };
  }

  const [row] = await store.rows<MatterRow & { state_as_of: string | null; made_at: string }>(
    `SELECT ${COLUMNS}, state_as_of, made_at FROM brief_matters WHERE id = ?`,
    sorted.matter,
  );
  if (row === undefined) {
    return { found: 'unknown_matter' };
  }
  const { state_as_of: asOf, made_at: madeAt, ...own } = row;
  const matter = matterOf(own);
  if (matter.state === 'dismissed') {
    return { found: 'dismissed', matter };
  }

  const after: Matter = { ...matter };
  const changed: SortedField[] = [];
  const left: SortedField[] = [];
  for (const field of SORTED_FIELDS) {
    const value = fields[field];
    if (value === undefined || matter[field] === value) {
      continue;
    }
    if ((matter.set_by_you as readonly string[]).includes(field)) {
      // What the person set stays theirs.
      left.push(field);
      continue;
    }
    (after as Record<SortedField, string>)[field] = value;
    changed.push(field);
  }

  let closed = false;
  let reopened = false;
  let notClosed: string | null = null;
  if (sorted.close) {
    if (matter.state === 'done') {
      notClosed = 'The matter was already done.';
    } else if (matter.state === 'open' && asOf !== null && messageAt.getTime() <= new Date(asOf).getTime()) {
      notClosed = 'The matter was not closed: it was put back on the Brief after this message happened.';
    } else {
      after.state = 'done';
      after.snoozed_until = null;
      closed = true;
    }
  } else if (matter.state === 'done' && messageAt.getTime() > new Date(asOf ?? madeAt).getTime()) {
    after.state = 'open';
    reopened = true;
  }

  if (changed.length === 0 && !closed && !reopened) {
    // Nothing of the matter's own changes. The link still rests on the matter
    // being as it was read: not dismissed since.
    return { found: 'matter', matter, made: false, left, closed, reopened, notClosed, writes: [stillAt(matter)] };
  }
  after.version = matter.version + 1;
  if (!isMatter(after)) {
    return { found: 'invalid', about: 'A field of the matter is not within its rule.' };
  }
  const writes: Write[] = [
    stillAt(matter),
    {
      sql: 'UPDATE brief_matters SET version = ?, kind = ?, lane = ?, title = ?, next_action = ?, owed_by = ?, summary = ?, latest_update = ?, timing = ?, main_action = ?, state = ?, snoozed_until = ?, state_as_of = ? WHERE id = ? AND version = ?',
      values: [
        after.version,
        after.kind,
        after.lane,
        after.title,
        after.next_action,
        after.owed_by,
        after.summary,
        after.latest_update,
        after.timing,
        after.main_action,
        after.state,
        after.snoozed_until,
        closed || reopened ? messageAt.toISOString() : asOf,
        matter.id,
        matter.version,
      ],
    },
  ];
  if (changed.length > 0) {
    writes.push(historyWrite(matter.id, { at: when, who, what: `A sort changed the ${changed.map((field) => SORTED_NAMES[field]).join(', ')}.` }));
  }
  if (closed || reopened) {
    writes.push(historyWrite(matter.id, { at: when, who, what: stateLine(matter.state, after.state, null) }));
  }
  return { found: 'matter', matter: after, made: false, left, closed, reopened, notClosed, writes };
}

// The matter end of a matter's link to a project, as links takes it: a
// matter's ID and title, any number of them in one query, and a write that
// clashes unless the matter is still there. Links reads no other part.
export function briefMatterEnds(store: Store): {
  matter(id: string): Promise<{ id: string; title: string } | undefined>;
  matters(ids: readonly string[]): Promise<{ id: string; title: string }[]>;
  stillMatter(id: string): Write;
} {
  return {
    async matter(id) {
      const [found] = await store.rows<{ id: string; title: string }>('SELECT id, title FROM brief_matters WHERE id = ?', id);
      return found;
    },
    async matters(ids) {
      const unique = [...new Set(ids)];
      if (unique.length === 0) {
        return [];
      }
      return store.rows<{ id: string; title: string }>('SELECT id, title FROM brief_matters WHERE id IN (SELECT value FROM json_each(?))', JSON.stringify(unique));
    },
    stillMatter: (id) => stillTrue('SELECT 1 FROM brief_matters WHERE id = ?', [id]),
  };
}
