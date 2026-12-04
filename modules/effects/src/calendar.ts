// Calendar proposals: an agent proposes one event for a Brief matter, the
// owner edits or dismisses it while it waits, and only the owner's own
// "Add to calendar" asks the calendar to write it, once.
//
// The order of one add is the order of one send (send.ts), made smaller:
//   1. The door returns a kept answer for a request ID it already has.
//   2. The proposal is read. An existing claim answers from the claim, and an
//      open one is only read back, never written again.
//   3. The version the owner saw must still be the proposal's version.
//   4. The approved write is the account's primary calendar with no guests.
//      A proposal it cannot carry whole is refused and stays waiting.
//   5. The claim lands by itself, in one landing that checks the proposal is
//      still waiting at that version, before the calendar is asked anything.
//      It names the calendar, the stable event ID and the payload's hash.
//   6. The calendar is asked to insert the event at that ID, with no
//      attendees and `sendUpdates: none`.
//   7. What came of it lands by itself at once. A lost, ambiguous or
//      conflicting answer is read back by calendar and event ID, and only an
//      exact match of the payload closes the claim as added. A read that finds
//      a different event at that ID closes it as a conflict: never added, never
//      written again, and the event found is left alone. A read that finds
//      nothing, or cannot be made, leaves the claim open, to be read again.
//
// A claim is never taken twice: its key is the proposal, and the calendar and
// event ID are unique too. A refusal the calendar states plainly, read back
// as missing, lets the claim go so the owner may try again with a fresh
// request; the event ID stays the same, so a refused write that did land
// anyway is found by its ID, never written a second time.
//
// A conflict waits on the owner, who may dismiss it. That closes the proposal
// and keeps it and its claim, with the event ID, version and payload hash, as
// the record of what happened; a later proposal for the matter has an ID, and
// so an event ID, of its own, and needs its own Add.
//
// The calendar itself is behind `CalendarProvider`, handed in. This file
// never holds a sign-in and never calls Google.
import { ANY_OPERATION_RESULTS } from '../../../contracts/operation.ts';
import type { Operation, Outcome, Work, Write } from '../../../contracts/operation.ts';
import { isRecord } from '../../../contracts/record-fields.ts';
import { isId, whoOf } from '../../../contracts/who.ts';
import { stillTrue } from '../../store/src/store.ts';
import type { Store } from '../../store/src/store.ts';
import { DRAFT_LIMITS, draftAddresses } from './message.ts';

// The one calendar the approved write reaches: the account's primary one.
export const PRIMARY_CALENDAR = 'primary';
export const CALENDAR_LIMITS = { title: 200, place: 300, guests: DRAFT_LIMITS.recipients, calendar: 200 } as const;

const PROPOSAL_ID = /^[0-9a-f]{32}$/;
const ACCOUNT = /^[0-9a-f]{16}$/;
// A calendar ID as Google gives one: `primary`, or an address-like ID.
const CALENDAR_ID = /^[A-Za-z0-9._@+-]{1,200}$/;
const LOCAL_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/;
const ZONE = /^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+){0,2}$/;

// Two tables. A proposal holds what the agent proposed and the owner edited.
// A claim holds IDs, the version and the payload's hash, never a word of the
// event. Both name the matter or the proposal by ID only. A claim's
// `acknowledged_at` is when the calendar answered its one insert as created
// at its event ID: only the run that made the claim, by its request ID, ever
// writes it, and nothing clears it.
export const calendarStep = [
  `CREATE TABLE effects_calendar_proposals (
    id TEXT PRIMARY KEY CHECK (length(id) = 32 AND id NOT GLOB '*[^0-9a-f]*'),
    matter TEXT NOT NULL CHECK (length(matter) BETWEEN 1 AND 64 AND matter NOT GLOB '*[^a-z0-9]*'),
    account TEXT NOT NULL CHECK (length(account) = 16 AND account NOT GLOB '*[^0-9a-f]*'),
    calendar TEXT NOT NULL CHECK (length(calendar) BETWEEN 1 AND 200),
    title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
    starts TEXT NOT NULL CHECK (length(starts) = 16),
    ends TEXT NOT NULL CHECK (length(ends) = 16),
    time_zone TEXT NOT NULL CHECK (length(time_zone) BETWEEN 1 AND 64),
    place TEXT CHECK (place IS NULL OR length(place) BETWEEN 1 AND 300),
    guests TEXT CHECK (guests IS NULL OR length(guests) BETWEEN 1 AND 25600),
    state TEXT NOT NULL CHECK (state IN ('pending', 'claimed', 'added', 'conflict', 'closed')),
    version INTEGER NOT NULL CHECK (version >= 1),
    who TEXT NOT NULL, made_at TEXT NOT NULL, changed_at TEXT NOT NULL
  ) STRICT`,
  "CREATE UNIQUE INDEX effects_calendar_one_waiting ON effects_calendar_proposals (matter) WHERE state IN ('pending', 'claimed', 'conflict')",
  `CREATE TABLE effects_calendar_claims (
    proposal TEXT PRIMARY KEY CHECK (length(proposal) = 32 AND proposal NOT GLOB '*[^0-9a-f]*'),
    account TEXT NOT NULL CHECK (length(account) = 16 AND account NOT GLOB '*[^0-9a-f]*'),
    calendar TEXT NOT NULL CHECK (length(calendar) BETWEEN 1 AND 200),
    event TEXT NOT NULL CHECK (length(event) = 42 AND event NOT GLOB '*[^0-9a-v]*'),
    version INTEGER NOT NULL CHECK (version >= 1),
    payload TEXT NOT NULL CHECK (length(payload) = 64 AND payload NOT GLOB '*[^0-9a-f]*'),
    request_id TEXT NOT NULL CHECK (length(request_id) BETWEEN 8 AND 100),
    state TEXT NOT NULL CHECK (state IN ('open', 'added', 'conflict')),
    via TEXT CHECK (via IS NULL OR via IN ('response', 'readback')),
    claimed_at TEXT NOT NULL, closed_at TEXT,
    acknowledged_at TEXT,
    UNIQUE (account, calendar, event),
    CHECK ((state = 'added') = (via IS NOT NULL)),
    CHECK ((state = 'open') = (closed_at IS NULL)),
    CHECK (via IS NULL OR via != 'response' OR acknowledged_at IS NOT NULL)
  ) STRICT`,
] as const;

// What the calendar is asked to write, as Google's Events resource takes it.
export type EventTime = { dateTime: string; timeZone: string };
export type EventPayload = { id: string; summary: string; location?: string; start: EventTime; end: EventTime; attendees: [] };
export type CalendarTarget = { account: string; calendar: string; event: string };
export type InsertAnswer =
  | { kind: 'created'; event: unknown }
  // A refusal the calendar stated plainly. It is still read back. With
  // `sent: false` the connection refused it before sending anything: nothing
  // reached the calendar, so it is let go without a read.
  | { kind: 'refused'; reason: 'refused' | 'forbidden' | 'rate_limited'; sent?: false }
  // The event ID is already taken.
  | { kind: 'exists' }
  // No usable answer: lost, timed out, a 5xx, a body that does not read.
  | { kind: 'unknown' };
export type ReadAnswer = { kind: 'found'; calendar: string; event: unknown } | { kind: 'missing' } | { kind: 'unknown' };

// The calendar, as connections will hand it in. `insert` is the one write.
export interface CalendarProvider {
  insert(target: CalendarTarget, event: EventPayload, options: { sendUpdates: 'none' }): Promise<InsertAnswer>;
  read(target: CalendarTarget): Promise<ReadAnswer>;
}

// The calendar side, as an entry hands it in through connections: the one
// provider and the accounts whose calendar it may write, with a guard that
// an account is still so when a landing lands.
export type CalendarConnection = {
  provider: CalendarProvider;
  accounts(): Promise<{ ids: readonly string[]; check(account: string): Write }>;
};

// What a program with no calendar has: no account, so no proposal can be
// made and no add can reach a provider. A normal install has this until
// connections holds a calendar authorization of its own.
export const noCalendarYet: CalendarConnection = {
  provider: {
    insert: async () => ({ kind: 'unknown' }),
    read: async () => ({ kind: 'unknown' }),
  },
  accounts: async () => ({ ids: [], check: () => stillTrue('SELECT 1 WHERE 0', []) }),
};

export type CalendarSeams = CalendarConnection & {
  // The Brief's matters: one by ID, and a guard that it is still there.
  matters: { matter(id: string): Promise<{ id: string } | undefined>; stillMatter(id: string): Write };
};

const results = {
  proposed: 'An event is proposed for the owner. Nothing was written to a calendar.',
  already_proposed: 'This matter already has an event proposal waiting.',
  unknown_matter: 'The Brief has no matter with that ID.',
  calendar_unavailable: 'This account is not connected for writing a calendar.',
  listed: 'The IDs of the event proposals, oldest first.',
  proposal: 'An event proposal and its state.',
  unknown_proposal: 'No event proposal has that ID.',
  edited: 'The proposal was changed and has a new version. Nothing was written to a calendar.',
  dismissed: 'The proposal was dismissed. Diligent will not write it to a calendar, and any event already at its ID was left in place.',
  not_pending: 'The owner already asked to add this event, so it can no longer be changed or dismissed.',
  cannot_apply: 'Adding writes only to the primary calendar and invites nobody. Nothing was written; the proposal is still waiting.',
  added: 'The calendar holds this event, checked against what was proposed. Nobody was invited.',
  add_unknown: 'The calendar has not been read back as holding this exact event. Either Diligent could not tell whether the calendar took it, or the calendar answered it as created and its contents remain unverified; `acknowledged` says which. It has not been written again.',
  conflict: 'The calendar holds an event at this proposal\'s event ID that differs from the version the owner confirmed. It is not recorded as added, and Diligent will not write this proposal again. The event was left in place. `acknowledged` says whether the calendar answered this add as created; the read alone does not tell where the event came from. Dismiss the proposal to close it.',
  refused: 'The calendar refused this event and it was not found there. The proposal is waiting again.',
  pending: 'The proposal is waiting for the owner.',
} as const;
type Result = keyof typeof results;

const proposalField = { kind: 'text', required: true, max: 32, meaning: 'The event proposal ID.' } as const;
const versionField = { kind: 'count', required: true, min: 1, max: 1_000_000, meaning: 'The proposal version the owner saw.' } as const;
const timeField = { kind: 'text', max: 16, meaning: 'A local date and time, YYYY-MM-DDTHH:MM, in the time zone.' } as const;
const zoneField = { kind: 'text', max: 64, meaning: 'An IANA time zone, such as America/New_York.' } as const;
const titleField = { kind: 'text', max: CALENDAR_LIMITS.title, meaning: 'The event title.' } as const;
const placeField = { kind: 'text', max: CALENDAR_LIMITS.place, meaning: 'Where it is.' } as const;
const guestsField = { kind: 'text', max: 25_600, meaning: 'Guests to show the owner, bare addresses separated by commas. Adding invites nobody.' } as const;

export const calendarOperations: readonly Operation[] = [
  {
    name: 'event_propose', part: 'effects', level: 'prepare', changes: true, request_id: true,
    meaning: 'Propose one calendar event for a Brief matter. Nothing is written to a calendar.',
    input: {
      matter: { kind: 'text', required: true, max: 64, meaning: 'The matter ID from the Brief.' },
      account: { kind: 'text', required: true, max: 16, meaning: 'The connected account whose calendar it is for.' },
      calendar: { kind: 'text', required: true, max: CALENDAR_LIMITS.calendar, meaning: 'The calendar ID, `primary` for the account\'s own.' },
      title: { ...titleField, required: true }, start: { ...timeField, required: true }, end: { ...timeField, required: true },
      time_zone: { ...zoneField, required: true }, place: { ...placeField, required: false }, guests: { ...guestsField, required: false },
    },
    results: pick('proposed', 'already_proposed', 'unknown_matter', 'calendar_unavailable'),
  },
  {
    name: 'event_list', part: 'effects', level: 'read', changes: false, request_id: false,
    meaning: 'List event proposal IDs, optionally for one matter, and the matter of each one still waiting.',
    input: { matter: { kind: 'text', required: false, max: 64, meaning: 'A matter ID from the Brief.' } },
    results: pick('listed'),
  },
  {
    name: 'event_get', part: 'effects', level: 'prepare', changes: false, request_id: false,
    meaning: 'Read one event proposal, its version and its state.',
    input: { proposal: proposalField },
    results: pick('proposal', 'unknown_proposal'),
  },
  {
    name: 'event_edit', part: 'effects', level: 'you', changes: true, request_id: true,
    meaning: 'Change a waiting event proposal. An empty place or guests clears it.',
    input: {
      proposal: proposalField, version: versionField,
      title: { ...titleField, required: false }, start: { ...timeField, required: false }, end: { ...timeField, required: false },
      time_zone: { ...zoneField, required: false }, place: { ...placeField, required: false, min: 0 }, guests: { ...guestsField, required: false, min: 0 },
    },
    results: pick('edited', 'unknown_proposal', 'not_pending'),
  },
  {
    name: 'event_dismiss', part: 'effects', level: 'you', changes: true, request_id: true,
    meaning: 'Dismiss an event proposal without writing a calendar: erase one still waiting, or close one whose add found a different event, keeping its record.',
    input: { proposal: proposalField },
    results: pick('dismissed', 'unknown_proposal', 'not_pending'),
  },
  {
    name: 'event_add', part: 'effects', level: 'you', changes: true, request_id: true,
    meaning: 'Add to calendar: write the exact version the owner saw to the primary calendar, once, inviting nobody.',
    input: { proposal: proposalField, version: versionField },
    results: pick('added', 'add_unknown', 'conflict', 'refused', 'cannot_apply', 'unknown_proposal', 'calendar_unavailable'),
    // Each says this run wrote nothing new, so the same request ID runs again.
    not_kept: ['add_unknown', 'calendar_unavailable'],
  },
  {
    name: 'event_status', part: 'effects', level: 'you', changes: false, request_id: false, bookkeeping: true,
    meaning: 'What came of adding a proposal. An unresolved add is read back from the calendar, never written again.',
    input: { proposal: proposalField },
    results: pick('pending', 'added', 'add_unknown', 'conflict', 'unknown_proposal'),
  },
];

function pick(...names: Result[]): Record<string, string> {
  return Object.fromEntries(names.map((name) => [name, results[name]]));
}

function says(result: Result, fields: Record<string, unknown> = {}, writes?: Write[], on?: string, description: string = results[result]): Outcome {
  return {
    answer: { ...fields, result, description },
    ...(writes === undefined ? {} : { writes }),
    ...(on === undefined ? {} : { on: `event:${on}` }),
  };
}

function invalid(description: string): Outcome {
  return { answer: { result: 'invalid_input', description } };
}

// The door's shared result, with the version that stands now.
function changedSince(row: { id: string }, version: number): Outcome {
  return { answer: { result: 'changed_since', description: ANY_OPERATION_RESULTS.changed_since, proposal: row.id, version }, on: `event:${row.id}` };
}

// ---- Time --------------------------------------------------------------

const zones = new Map<string, Intl.DateTimeFormat>();
function zoneFormat(zone: string): Intl.DateTimeFormat | null {
  if (!ZONE.test(zone)) return null;
  let format = zones.get(zone);
  if (format === undefined) {
    try {
      format = new Intl.DateTimeFormat('en-US', { timeZone: zone, timeZoneName: 'longOffset', year: 'numeric' });
    } catch {
      return null;
    }
    zones.set(zone, format);
  }
  return format;
}

// The zone's offset from UTC, in minutes, at one instant.
function offsetAt(format: Intl.DateTimeFormat, at: number): number | null {
  const name = format.formatToParts(new Date(at)).find((part) => part.type === 'timeZoneName')?.value;
  if (name === 'GMT') return 0;
  const found = name === undefined ? null : /^GMT([+-])(\d{2}):(\d{2})$/.exec(name);
  return found === null ? null : (found[1] === '-' ? -1 : 1) * (Number(found[2]) * 60 + Number(found[3]));
}

export type Resolved = { instant: number; dateTime: string };

// A wall-clock time in a zone, as one instant and as RFC 3339 with its
// offset. A time the clock skips is no time at all. A time the clock passes
// twice is the first of the two, and the offset written says which.
export function resolveLocal(local: string, zone: string): Resolved | null {
  const parts = LOCAL_TIME.exec(local);
  const format = zoneFormat(zone);
  if (parts === null || format === null) return null;
  const [year, month, day, hour, minute] = parts.slice(1).map(Number) as [number, number, number, number, number];
  const wall = Date.UTC(year, month - 1, day, hour, minute);
  const check = new Date(wall);
  if (hour > 23 || minute > 59 || check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) return null;
  const offsets = new Set<number>();
  for (const probe of [wall - 14 * 3_600_000, wall, wall + 14 * 3_600_000]) {
    const offset = offsetAt(format, probe);
    if (offset === null) return null;
    offsets.add(offset);
  }
  const valid = [...offsets].map((offset) => ({ offset, instant: wall - offset * 60_000 }))
    .filter(({ offset, instant }) => offsetAt(format, instant) === offset)
    .sort((a, b) => a.instant - b.instant);
  const first = valid[0];
  if (first === undefined) return null;
  const sign = first.offset < 0 ? '-' : '+';
  const size = Math.abs(first.offset);
  const pad = (value: number) => String(value).padStart(2, '0');
  return { instant: first.instant, dateTime: `${local}:00${sign}${pad(Math.floor(size / 60))}:${pad(size % 60)}` };
}

// ---- Proposals -----------------------------------------------------------

type ProposalRow = {
  id: string; matter: string; account: string; calendar: string; title: string; starts: string; ends: string;
  time_zone: string; place: string | null; guests: string | null; state: 'pending' | 'claimed' | 'added' | 'conflict' | 'closed';
  version: number; who: string; made_at: string; changed_at: string;
};
type ClaimRow = {
  proposal: string; account: string; calendar: string; event: string; version: number; payload: string;
  request_id: string; state: 'open' | 'added' | 'conflict'; via: 'response' | 'readback' | null; claimed_at: string; closed_at: string | null;
  acknowledged_at: string | null;
};

// A proposal's state in the words the operations give: a claimed one is
// still being added.
const stateWord = (state: ProposalRow['state']) => (state === 'claimed' ? 'adding' : state);
// The states that still wait on the owner: one per matter.
const WAITING_STATES: readonly ProposalRow['state'][] = ['pending', 'claimed', 'conflict'];
const WAITING = `(${WAITING_STATES.map((state) => `'${state}'`).join(', ')})`;
type Fields = { title: string; starts: string; ends: string; time_zone: string; place: string | null; guests: string | null };

async function proposalOf(store: Store, id: string): Promise<ProposalRow | undefined> {
  if (!PROPOSAL_ID.test(id)) return undefined;
  return (await store.rows<ProposalRow>('SELECT * FROM effects_calendar_proposals WHERE id = ?', id))[0];
}

async function claimOf(store: Store, id: string): Promise<ClaimRow | undefined> {
  return (await store.rows<ClaimRow>('SELECT * FROM effects_calendar_claims WHERE proposal = ?', id))[0];
}

// Checks one set of fields whole: a title, two times that exist in the zone
// with the end after the start, an optional place and guests to show.
function checkFields(fields: Fields): { start: Resolved; end: Resolved } | string {
  if (fields.title.trim() === '') return 'Give the event a title.';
  const start = resolveLocal(fields.starts, fields.time_zone);
  const end = resolveLocal(fields.ends, fields.time_zone);
  if (zoneFormat(fields.time_zone) === null) return 'Give an IANA time zone, such as America/New_York.';
  if (start === null || end === null) return 'Give times as YYYY-MM-DDTHH:MM that exist in the time zone. A time the clock skips does not.';
  if (end.instant <= start.instant) return 'The end must come after the start.';
  if (fields.guests !== null) {
    const guests = draftAddresses(fields.guests);
    if (guests === null || guests.length === 0) return 'Guests must be bare mail addresses separated by commas.';
    if (guests.length > CALENDAR_LIMITS.guests) return `Show at most ${CALENDAR_LIMITS.guests} guests.`;
  }
  return { start, end };
}

const guestsOf = (value: string | null) => (value === null ? null : draftAddresses(value)?.join(', ') ?? null);

// ---- The write and its evidence -------------------------------------------

async function sha256(text: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

// The stable event ID for a proposal: Google takes 5 to 1024 characters of
// base32hex (`a` to `v` and digits); hex is within it.
export async function eventIdOf(proposal: string): Promise<string> {
  return `dc${(await sha256(`calendar-event:${proposal}`)).slice(0, 40)}`;
}

export async function payloadOf(row: ProposalRow): Promise<EventPayload> {
  const start = resolveLocal(row.starts, row.time_zone)!;
  const end = resolveLocal(row.ends, row.time_zone)!;
  return {
    id: await eventIdOf(row.id),
    summary: row.title,
    ...(row.place === null ? {} : { location: row.place }),
    start: { dateTime: start.dateTime, timeZone: row.time_zone },
    end: { dateTime: end.dateTime, timeZone: row.time_zone },
    attendees: [],
  };
}

const hashOf = (payload: EventPayload) => sha256(JSON.stringify(payload));

function sameTime(found: unknown, wanted: EventTime): boolean {
  if (!isRecord(found) || typeof found.dateTime !== 'string' || found.timeZone !== wanted.timeZone) return false;
  const at = Date.parse(found.dateTime);
  return !Number.isNaN(at) && at === Date.parse(wanted.dateTime);
}

// Whether an event the calendar gave back is exactly the payload: the same
// ID, title, place, times and zone, not cancelled, and nobody invited.
export function matchesPayload(found: unknown, wanted: EventPayload): boolean {
  if (!isRecord(found) || found.id !== wanted.id || found.summary !== wanted.summary || found.status === 'cancelled') return false;
  if ((found.location ?? null) !== (wanted.location ?? null)) return false;
  if (found.attendees !== undefined && !(Array.isArray(found.attendees) && found.attendees.length === 0)) return false;
  return sameTime(found.start, wanted.start) && sameTime(found.end, wanted.end);
}

function receiptOf(claim: ClaimRow): Record<string, unknown> {
  return { proposal: claim.proposal, account: claim.account, calendar: claim.calendar, event: claim.event,
    version: claim.version, payload: claim.payload, via: claim.via, added_at: claim.closed_at };
}

// What a conflict keeps: the claim as it was made, when the differing event
// was found, and whether the calendar acknowledged this claim's insert as
// created, and when. A read shows only that the event there differs: not
// whether it was there before the add or came from it.
function conflictOf(claim: ClaimRow): Record<string, unknown> {
  return { proposal: claim.proposal, account: claim.account, calendar: claim.calendar, event: claim.event,
    version: claim.version, payload: claim.payload, claimed_at: claim.claimed_at, found_at: claim.closed_at,
    acknowledged: claim.acknowledged_at !== null, acknowledged_at: claim.acknowledged_at };
}

type Readback = 'match' | 'missing' | 'mismatch' | 'unreadable';

async function readBack(provider: CalendarProvider, claim: ClaimRow, wanted: EventPayload): Promise<Readback> {
  let found: ReadAnswer;
  try {
    found = await provider.read({ account: claim.account, calendar: claim.calendar, event: claim.event });
  } catch {
    return 'unreadable';
  }
  if (found.kind === 'missing') return 'missing';
  // An answer from another calendar says nothing of this one.
  if (found.kind !== 'found' || found.calendar !== claim.calendar) return 'unreadable';
  return matchesPayload(found.event, wanted) ? 'match' : 'mismatch';
}

type Close = { state: 'added'; via: 'response' | 'readback' } | { state: 'conflict' };

// Changes an open claim, by itself, in one landing. `acknowledged` records
// that the calendar answered this claim's own insert as created at its event
// ID: only for the request that made the claim, at its version and payload,
// while the claim is open, and only once, so no other attempt can lend it one
// and a later read cannot take it away. `close` closes it: as added, by the
// calendar's answer or a read; or as a conflict, when a read found a
// differing event at its ID. A conflict keeps the claim's event ID, version,
// hash and acknowledgement, and its proposal waits on the owner to dismiss
// it. A claim another run closed first stays as that run closed it, and
// every run answers from the row.
async function landClaim(store: Store, claim: ClaimRow, how: { acknowledged?: true; close?: Close }, now: Date): Promise<ClaimRow> {
  const at = now.toISOString();
  const via = how.close?.state === 'added' ? how.close.via : null;
  await store.land([
    ...(how.acknowledged === true ? [{
      sql: "UPDATE effects_calendar_claims SET acknowledged_at = ? WHERE proposal = ? AND state = 'open' AND request_id = ? AND version = ? AND payload = ? AND acknowledged_at IS NULL",
      values: [at, claim.proposal, claim.request_id, claim.version, claim.payload],
    }] : []),
    ...(how.close === undefined ? [] : [
      { sql: "UPDATE effects_calendar_claims SET state = ?, via = ?, closed_at = ? WHERE proposal = ? AND state = 'open'", values: [how.close.state, via, at, claim.proposal] },
      { sql: "UPDATE effects_calendar_proposals SET state = ?, changed_at = CASE WHEN ? = 'conflict' THEN ? ELSE changed_at END WHERE id = ? AND state = 'claimed'",
        values: [how.close.state, how.close.state, at, claim.proposal] },
    ]),
  ]);
  return (await claimOf(store, claim.proposal))!;
}

// The answer a closed claim gives, from its row alone.
function closedAnswer(claim: ClaimRow): Outcome {
  return claim.state === 'added'
    ? says('added', receiptOf(claim), undefined, claim.proposal)
    : says('conflict', conflictOf(claim), undefined, claim.proposal);
}

// What a read of the calendar settles an open claim as. A match closes it as
// added and a different event as a conflict; nothing found, or nothing
// readable, leaves it open.
async function settled(store: Store, claim: ClaimRow, readback: Readback, now: Date): Promise<Outcome | null> {
  if (readback === 'match') return closedAnswer(await landClaim(store, claim, { close: { state: 'added', via: 'readback' } }, now));
  if (readback === 'mismatch') return closedAnswer(await landClaim(store, claim, { close: { state: 'conflict' } }, now));
  return null;
}

// What an unresolved add says. One the calendar answered as created is not
// in doubt as to whether the calendar took it: only its contents are, until a
// read matches them. One without that answer may or may not have landed.
const UNKNOWN_WORDS = {
  acknowledged: 'The calendar answered this add as created, but it has not yet been read back, so its contents remain unverified. It has not been written again.',
  unacknowledged: 'Diligent could not tell whether the calendar took this event. It has not been written again.',
} as const;

// What a refusal made before anything was sent says, by its reason.
const UNSENT_WORDS = {
  forbidden: "Nothing was sent to the calendar: this account's calendar permission could not be used. Grant its calendar in Mailboxes, then add it again. The proposal is waiting again.",
  refused: 'Nothing was sent to the calendar: it could not be asked just now. The proposal is waiting again.',
  rate_limited: 'Nothing was sent to the calendar: it asked for a pause. The proposal is waiting again.',
} as const;

// Lets this request's own open claim go, by itself: only while it is still
// open, made by this request ID and never acknowledged. The proposal waits
// again.
async function releaseClaim(store: Store, proposal: string, requestId: string): Promise<'landed' | 'clash'> {
  return store.land([
    stillTrue("SELECT 1 FROM effects_calendar_claims WHERE proposal = ? AND state = 'open' AND request_id = ? AND acknowledged_at IS NULL", [proposal, requestId]),
    { sql: 'DELETE FROM effects_calendar_claims WHERE proposal = ?', values: [proposal] },
    { sql: "UPDATE effects_calendar_proposals SET state = 'pending' WHERE id = ? AND state = 'claimed'", values: [proposal] },
  ]);
}

function unknownAnswer(proposal: string, event: string, readback: Readback, acknowledged: boolean): Outcome {
  return says('add_unknown', { proposal, event, readback, acknowledged }, undefined, proposal,
    UNKNOWN_WORDS[acknowledged ? 'acknowledged' : 'unacknowledged']);
}

// What an open claim shows while it waits to be read back: its event ID and
// whether, and when, the calendar answered its insert as created.
function unresolvedOf(claim: ClaimRow): Record<string, unknown> {
  return { event: claim.event, acknowledged: claim.acknowledged_at !== null, acknowledged_at: claim.acknowledged_at };
}

// Settles an open claim from a read of the calendar alone. Never writes it.
async function settleOpen(store: Store, provider: CalendarProvider, claim: ClaimRow, proposal: ProposalRow, now: Date): Promise<Outcome> {
  const readback = await readBack(provider, claim, await payloadOf(proposal));
  return (await settled(store, claim, readback, now))
    ?? unknownAnswer(claim.proposal, claim.event, readback, claim.acknowledged_at !== null);
}

// A closed claim answers from its row and asks the calendar nothing.
async function fromClaim(store: Store, provider: CalendarProvider, claim: ClaimRow, proposal: ProposalRow, now: Date): Promise<Outcome> {
  return claim.state === 'open' ? settleOpen(store, provider, claim, proposal, now) : closedAnswer(claim);
}

// ---- The work ------------------------------------------------------------

export function calendarWork(store: Store, seams: CalendarSeams): Readonly<Record<string, Work>> {
  const { provider } = seams;
  return {
    async event_propose({ caller, input, now }) {
      const matter = String(input.matter);
      const account = String(input.account);
      const calendar = String(input.calendar);
      if (!isId(matter)) return invalid('Give a matter ID from the Brief.');
      if (!ACCOUNT.test(account) || !CALENDAR_ID.test(calendar)) return invalid('Give the account ID and a calendar ID.');
      const fields: Fields = {
        title: String(input.title), starts: String(input.start), ends: String(input.end), time_zone: String(input.time_zone),
        place: input.place === undefined ? null : String(input.place), guests: input.guests === undefined ? null : String(input.guests),
      };
      const checked = checkFields(fields);
      if (typeof checked === 'string') return invalid(checked);
      if ((await seams.matters.matter(matter)) === undefined) return says('unknown_matter');
      const eligible = await seams.accounts();
      if (!eligible.ids.includes(account)) return says('calendar_unavailable');
      const waiting = `FROM effects_calendar_proposals WHERE matter = ? AND state IN ${WAITING}`;
      if ((await store.rows(`SELECT 1 ${waiting}`, matter)).length > 0) return says('already_proposed');
      const id = crypto.randomUUID().replaceAll('-', '');
      const at = now.toISOString();
      // A second proposal landing at the same time clashes on the one-waiting
      // index; the door reads again and this answers `already_proposed`.
      return says('proposed', { proposal: id, version: 1 }, [
        eligible.check(account),
        seams.matters.stillMatter(matter),
        { sql: `INSERT INTO effects_calendar_proposals (id, matter, account, calendar, title, starts, ends, time_zone, place, guests, state, version, who, made_at, changed_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 1, ?, ?, ?)`,
          values: [id, matter, account, calendar, fields.title, fields.starts, fields.ends, fields.time_zone, fields.place, guestsOf(fields.guests), whoOf(caller), at, at] },
      ], id);
    },

    async event_list({ input }) {
      const matter = input.matter === undefined ? null : String(input.matter);
      if (matter !== null && !isId(matter)) return invalid('Give a matter ID from the Brief.');
      const rows = await store.rows<{ id: string; matter: string; state: string }>(
        'SELECT id, matter, state FROM effects_calendar_proposals WHERE (matter = ? OR ? IS NULL) ORDER BY made_at, id', matter, matter);
      // Beside the IDs, each proposal still waiting on the owner with its
      // matter, so the Brief can mark those matters from one read.
      const waiting = rows.filter((row) => (WAITING_STATES as readonly string[]).includes(row.state))
        .map((row) => ({ proposal: row.id, matter: row.matter, state: stateWord(row.state as ProposalRow['state']) }));
      return says('listed', { proposals: rows.map((row) => row.id), waiting });
    },

    async event_get({ input }) {
      const row = await proposalOf(store, String(input.proposal));
      if (row === undefined) return says('unknown_proposal');
      const claim = await claimOf(store, row.id);
      const start = resolveLocal(row.starts, row.time_zone)!;
      const end = resolveLocal(row.ends, row.time_zone)!;
      return says('proposal', {
        proposal: row.id, matter: row.matter, account: row.account, calendar: row.calendar, title: row.title,
        start: row.starts, end: row.ends, time_zone: row.time_zone, starts_at: new Date(start.instant).toISOString(), ends_at: new Date(end.instant).toISOString(),
        ...(row.place === null ? {} : { place: row.place }), guests: row.guests === null ? [] : row.guests.split(', '),
        version: row.version, state: stateWord(row.state), by: row.who, proposed_at: row.made_at,
        ...(claim?.state === 'added' ? { receipt: receiptOf(claim) } : {}),
        ...(claim?.state === 'conflict' ? { conflict: conflictOf(claim) } : {}),
        ...(claim?.state === 'open' ? { unresolved: unresolvedOf(claim) } : {}),
      });
    },

    async event_edit({ input, now }) {
      const row = await proposalOf(store, String(input.proposal));
      if (row === undefined) return says('unknown_proposal');
      if (row.state !== 'pending') return says('not_pending', { proposal: row.id, state: stateWord(row.state) });
      if (Number(input.version) !== row.version) return changedSince(row, row.version);
      const given = (name: string) => (input[name] === undefined ? undefined : String(input[name]));
      if (['title', 'start', 'end', 'time_zone', 'place', 'guests'].every((name) => input[name] === undefined)) return invalid('Give at least one field to change.');
      const clear = (value: string | undefined, was: string | null) => (value === undefined ? was : value === '' ? null : value);
      const fields: Fields = {
        title: given('title') ?? row.title, starts: given('start') ?? row.starts, ends: given('end') ?? row.ends,
        time_zone: given('time_zone') ?? row.time_zone, place: clear(given('place'), row.place), guests: clear(given('guests'), row.guests),
      };
      const checked = checkFields(fields);
      if (typeof checked === 'string') return invalid(checked);
      return says('edited', { proposal: row.id, version: row.version + 1 }, [
        stillTrue("SELECT 1 FROM effects_calendar_proposals WHERE id = ? AND state = 'pending' AND version = ?", [row.id, row.version]),
        { sql: 'UPDATE effects_calendar_proposals SET title = ?, starts = ?, ends = ?, time_zone = ?, place = ?, guests = ?, version = version + 1, changed_at = ? WHERE id = ?',
          values: [fields.title, fields.starts, fields.ends, fields.time_zone, fields.place, guestsOf(fields.guests), now.toISOString(), row.id] },
      ], row.id);
    },

    async event_dismiss({ input, now }) {
      const row = await proposalOf(store, String(input.proposal));
      if (row === undefined) return says('unknown_proposal');
      // A conflict is closed, not erased: the proposal and its claim stay as
      // the record of the event ID that was taken. Nothing is asked of the
      // calendar, and the event found there is left alone.
      if (row.state === 'conflict') {
        const claim = (await claimOf(store, row.id))!;
        return says('dismissed', { proposal: row.id, state: 'closed', event: claim.event }, [
          stillTrue("SELECT 1 FROM effects_calendar_proposals p JOIN effects_calendar_claims c ON c.proposal = p.id WHERE p.id = ? AND p.state = 'conflict' AND c.state = 'conflict'", [row.id]),
          { sql: "UPDATE effects_calendar_proposals SET state = 'closed', changed_at = ? WHERE id = ?", values: [now.toISOString(), row.id] },
        ], row.id);
      }
      // An unresolved add may yet have landed, so it is never dismissed.
      if (row.state !== 'pending') return says('not_pending', { proposal: row.id, state: stateWord(row.state) });
      return says('dismissed', { proposal: row.id }, [
        stillTrue("SELECT 1 FROM effects_calendar_proposals WHERE id = ? AND state = 'pending'", [row.id]),
        { sql: 'DELETE FROM effects_calendar_proposals WHERE id = ?', values: [row.id] },
      ], row.id);
    },

    async event_add({ input, now }) {
      const requestId = String(input.request_id);
      for (let pass = 0; pass < 2; pass += 1) {
        const row = await proposalOf(store, String(input.proposal));
        if (row === undefined) return says('unknown_proposal');
        const existing = await claimOf(store, row.id);
        // A confirm of another version than the one claimed never reaches the
        // calendar, and never takes the receipt of a version it did not see.
        const seen = existing?.version ?? row.version;
        if (Number(input.version) !== seen) return changedSince(row, seen);
        if (existing !== undefined) return fromClaim(store, provider, existing, row, now);
        const eligible = await seams.accounts();
        if (!eligible.ids.includes(row.account)) return says('calendar_unavailable', { proposal: row.id }, undefined, row.id);
        const cannot = [...(row.calendar === PRIMARY_CALENDAR ? [] : ['calendar']), ...(row.guests === null ? [] : ['guests'])];
        if (cannot.length > 0) return says('cannot_apply', { proposal: row.id, version: row.version, fields: cannot }, undefined, row.id);

        const payload = await payloadOf(row);
        const claim: ClaimRow = {
          proposal: row.id, account: row.account, calendar: row.calendar, event: payload.id, version: row.version,
          payload: await hashOf(payload), request_id: requestId, state: 'open', via: null, claimed_at: now.toISOString(), closed_at: null,
          acknowledged_at: null,
        };
        // The claim, by itself, before the calendar is asked anything.
        const claimed = await store.land([
          eligible.check(row.account),
          stillTrue("SELECT 1 FROM effects_calendar_proposals WHERE id = ? AND state = 'pending' AND version = ? AND account = ? AND calendar = ?",
            [row.id, row.version, row.account, row.calendar]),
          { sql: "UPDATE effects_calendar_proposals SET state = 'claimed' WHERE id = ?", values: [row.id] },
          { sql: `INSERT INTO effects_calendar_claims (proposal, account, calendar, event, version, payload, request_id, state, claimed_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?)`,
            values: [claim.proposal, claim.account, claim.calendar, claim.event, claim.version, claim.payload, claim.request_id, claim.claimed_at] },
        ]);
        // Another run claimed it, or the owner changed it, first: read again
        // and answer from what is there now. Nothing was asked of the calendar.
        if (claimed === 'clash') continue;

        let answer: InsertAnswer;
        try {
          answer = await provider.insert({ account: claim.account, calendar: claim.calendar, event: claim.event }, payload, { sendUpdates: 'none' });
        } catch {
          answer = { kind: 'unknown' };
        }
        // The calendar answered this insert as created at its event ID: the
        // one acknowledgement this attempt can have. It is kept before the
        // read, so a read that finds nothing or cannot be made does not lose
        // it. An `exists` or an unclear answer is no acknowledgement.
        const acknowledged = answer.kind === 'created' && isRecord(answer.event) && answer.event.id === claim.event;
        if (acknowledged && answer.kind === 'created' && matchesPayload(answer.event, payload)) {
          return closedAnswer(await landClaim(store, claim, { acknowledged: true, close: { state: 'added', via: 'response' } }, now));
        }
        if (acknowledged) await landClaim(store, claim, { acknowledged: true }, now);
        // Refused before anything was sent: this request's own claim is let
        // go, and the calendar is not read, since nothing of this attempt can
        // be there. The proposal waits again for the owner.
        if (answer.kind === 'refused' && answer.sent === false) {
          const released = await releaseClaim(store, row.id, requestId);
          if (released === 'landed') {
            return says('refused', { proposal: row.id, version: row.version, reason: answer.reason, sent: false }, undefined, row.id, UNSENT_WORDS[answer.reason]);
          }
        }
        const readback = await readBack(provider, claim, payload);
        const closed = await settled(store, claim, readback, now);
        if (closed !== null) return closed;
        // Only a plain refusal that the read shows did not land lets the
        // claim go. Anything else leaves it open, unresolved.
        if (answer.kind === 'refused' && readback === 'missing') {
          const released = await releaseClaim(store, row.id, requestId);
          if (released === 'landed') return says('refused', { proposal: row.id, version: row.version, reason: answer.reason }, undefined, row.id);
        }
        return unknownAnswer(row.id, claim.event, readback, acknowledged);
      }
      // Two clashes in a row: answer from whatever stands now.
      const row = await proposalOf(store, String(input.proposal));
      if (row === undefined) return says('unknown_proposal');
      const existing = await claimOf(store, row.id);
      if (existing !== undefined && Number(input.version) === existing.version) return fromClaim(store, provider, existing, row, now);
      return changedSince(row, existing?.version ?? row.version);
    },

    async event_status({ input, now }) {
      const row = await proposalOf(store, String(input.proposal));
      if (row === undefined) return says('unknown_proposal');
      const claim = await claimOf(store, row.id);
      if (claim === undefined) return says('pending', { proposal: row.id, version: row.version });
      return fromClaim(store, provider, claim, row, now);
    },
  };
}
