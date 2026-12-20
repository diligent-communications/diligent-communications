import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import type { Answer } from '../../../contracts/operation.ts';
import type { Caller } from '../../../contracts/who.ts';
import { startInstall } from '../../host/test/helpers/local-install.ts';
import type { Install } from '../../host/test/helpers/local-install.ts';
import { openDoor, operationsTables } from '../../operations/src/door.ts';
import type { Door } from '../../operations/src/door.ts';
import { storeTables } from '../../store/src/activity.ts';
import { openStore, stillTrue } from '../../store/src/store.ts';
import type { Store } from '../../store/src/store.ts';
import { calendarOperations, calendarWork, eventIdOf, resolveLocal } from '../src/calendar.ts';
import { effectsTables } from '../src/fence.ts';
import type { CalendarProvider, CalendarTarget, EventPayload, InsertAnswer, ReadAnswer } from '../src/calendar.ts';

// Every test here writes only to a pretend calendar held in this process.
// No test reaches Google or any network.

const owner: Caller = { kind: 'you', session: 'ab12' };
const preparer: Caller = { kind: 'agent', id: 'a1b2c3', name: 'preparer', level: 'prepare', on: true };
const actor: Caller = { kind: 'agent', id: 'a1b2c4', name: 'actor', level: 'act', on: true };
const reader: Caller = { kind: 'agent', id: '0a0b0c', name: 'reader', level: 'read', on: true };
const ACCOUNT = '0123456789abcdef';
const TITLE = 'CalendarTitleMarker site walk';
const PLACE = 'PlaceMarker 12 Main St';
const GUEST = 'guest-marker@example.test';

type Mode = 'apply' | 'lose_after_apply' | 'lose_before_apply' | 'apply_different' | 'created_different' | 'refuse' | 'refuse_but_apply' | 'exists' | 'throw' | 'unsent';

// The pretend calendar: events by account, calendar and event ID. It keeps
// every insert asked of it, and can lose, refuse, alter or hold one.
class PretendCalendar implements CalendarProvider {
  events = new Map<string, Record<string, unknown>>();
  inserts: { target: CalendarTarget; event: EventPayload; options: { sendUpdates: 'none' } }[] = [];
  reads = 0;
  mode: Mode = 'apply';
  readMode: 'answer' | 'unknown' = 'answer';
  gate: Promise<void> | null = null;

  static key(target: CalendarTarget): string {
    return `${target.account}/${target.calendar}/${target.event}`;
  }

  // Google gives times back in its own form: here, as UTC.
  private stored(event: EventPayload, summary = event.summary): Record<string, unknown> {
    const utc = (time: EventPayload['start']) => ({ dateTime: new Date(time.dateTime).toISOString(), timeZone: time.timeZone });
    return { kind: 'calendar#event', status: 'confirmed', id: event.id, summary, ...(event.location === undefined ? {} : { location: event.location }),
      start: utc(event.start), end: utc(event.end) };
  }

  async insert(target: CalendarTarget, event: EventPayload, options: { sendUpdates: 'none' }): Promise<InsertAnswer> {
    this.inserts.push({ target, event: structuredClone(event), options });
    if (this.gate !== null) await this.gate;
    const key = PretendCalendar.key(target);
    if (this.mode === 'exists' || this.events.has(key)) return { kind: 'exists' };
    if (this.mode === 'refuse') return { kind: 'refused', reason: 'refused' };
    // The connection refused it before sending anything.
    if (this.mode === 'unsent') return { kind: 'refused', reason: 'forbidden', sent: false };
    if (this.mode === 'lose_before_apply') return { kind: 'unknown' };
    if (this.mode === 'throw') throw new Error('connection reset');
    const changed = this.mode === 'apply_different' || this.mode === 'created_different';
    this.events.set(key, this.stored(event, changed ? `${event.summary} (changed)` : event.summary));
    // The calendar took it and answered created, with fields that differ.
    if (this.mode === 'created_different') return { kind: 'created', event: structuredClone(this.events.get(key)) };
    if (this.mode === 'refuse_but_apply') return { kind: 'refused', reason: 'refused' };
    return this.mode === 'apply' ? { kind: 'created', event: this.events.get(key) } : { kind: 'unknown' };
  }

  async read(target: CalendarTarget): Promise<ReadAnswer> {
    this.reads += 1;
    if (this.readMode === 'unknown') return { kind: 'unknown' };
    const found = this.events.get(PretendCalendar.key(target));
    return found === undefined ? { kind: 'missing' } : { kind: 'found', calendar: target.calendar, event: structuredClone(found) };
  }
}

let install: Install;
let store: Store;
let database: D1Database;
let calendar: PretendCalendar;
let door: Door;
let now = new Date('2027-03-01T15:00:00.000Z');
const matters = new Set<string>();

before(async () => {
  install = await startInstall();
  database = (await install.database()) as unknown as D1Database;
  store = await openStore(database, [storeTables, operationsTables, effectsTables]);
});

after(async () => {
  await install?.close();
});

beforeEach(() => {
  calendar = new PretendCalendar();
  door = openDoor({
    store, now: () => now, operations: calendarOperations,
    work: calendarWork(store, {
      provider: calendar,
      accounts: async () => ({ ids: [ACCOUNT], check: () => stillTrue('SELECT 1', []) }),
      matters: {
        matter: async (id: string) => (matters.has(id) ? { id } : undefined),
        stillMatter: () => stillTrue('SELECT 1', []),
      },
    }),
  });
});

async function run(caller: Caller, name: string, input: Record<string, unknown> = {}): Promise<Answer> {
  return (await door.run(caller, name, input)).answer;
}

function newMatter(): string {
  const id = `m${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`;
  matters.add(id);
  return id;
}

const requestId = () => `req-${crypto.randomUUID()}`;
const proposalInput = (matter: string, extra: Record<string, unknown> = {}) => ({
  request_id: requestId(), matter, account: ACCOUNT, calendar: 'primary', title: TITLE,
  start: '2027-03-10T09:00', end: '2027-03-10T10:00', time_zone: 'America/New_York', place: PLACE, ...extra,
});

async function propose(extra: Record<string, unknown> = {}, matter = newMatter()): Promise<string> {
  const answer = await run(preparer, 'event_propose', proposalInput(matter, extra));
  assert.equal(answer.result, 'proposed', answer.description);
  return String(answer.proposal);
}

const add = (proposal: string, version = 1, request_id = requestId()) => run(owner, 'event_add', { request_id, proposal, version });

async function claims(proposal: string): Promise<Record<string, unknown>[]> {
  return store.rows('SELECT * FROM effects_calendar_claims WHERE proposal = ?', proposal);
}

test('a Prepare agent leaves a pending proposal that keeps every field and writes no calendar', async () => {
  const matter = newMatter();
  const input = proposalInput(matter, { guests: `${GUEST}, other@example.test`, calendar: 'team@group.calendar.google.com' });
  assert.equal((await run(reader, 'event_propose', input)).result, 'not_allowed');
  const proposed = await run(preparer, 'event_propose', input);
  assert.deepEqual(Object.keys(proposed).sort(), ['description', 'proposal', 'result', 'version']);
  assert.equal(proposed.version, 1);
  const proposal = String(proposed.proposal);
  assert.equal((await run(preparer, 'event_propose', proposalInput(matter))).result, 'already_proposed');
  assert.equal((await run(preparer, 'event_propose', proposalInput('unknownmatter'))).result, 'unknown_matter');
  assert.equal((await run(preparer, 'event_propose', proposalInput(newMatter(), { account: 'fedcba9876543210' }))).result, 'calendar_unavailable');

  for (const caller of [preparer, owner]) {
    const found = await run(caller, 'event_get', { proposal });
    assert.deepEqual(
      [found.result, found.matter, found.account, found.calendar, found.title, found.start, found.end, found.time_zone, found.place, found.guests, found.version, found.state, found.by],
      ['proposal', matter, ACCOUNT, 'team@group.calendar.google.com', TITLE, '2027-03-10T09:00', '2027-03-10T10:00', 'America/New_York', PLACE,
        [GUEST, 'other@example.test'], 1, 'pending', 'agent:a1b2c3'],
    );
    assert.equal(found.starts_at, '2027-03-10T14:00:00.000Z');
  }
  assert.equal((await run(reader, 'event_get', { proposal })).result, 'not_allowed');
  const listed = await run(reader, 'event_list', { matter });
  assert.deepEqual([listed.proposals, listed.waiting], [[proposal], [{ proposal, matter, state: 'pending' }]]);

  for (const caller of [reader, preparer]) {
    assert.equal((await run(caller, 'event_edit', { request_id: requestId(), proposal, version: 1, title: 'x' })).result, 'not_allowed');
  }
  // Applying, dismissing or reconciling a proposal still needs the owner.
  for (const caller of [preparer, actor]) {
    assert.equal((await run(caller, 'event_dismiss', { request_id: requestId(), proposal })).result, 'not_allowed');
    assert.equal((await run(caller, 'event_add', { request_id: requestId(), proposal, version: 1 })).result, 'not_allowed');
    assert.equal((await run(caller, 'event_status', { proposal })).result, 'not_allowed');
  }
  assert.equal(calendar.inserts.length + calendar.reads, 0, 'proposing and refused calls never reach the calendar');

  // Kept answers and activity hold IDs and result names, never the event's words.
  const kept = JSON.stringify(await store.rows('SELECT * FROM operations_requests'));
  const lines = JSON.stringify(await store.rows('SELECT * FROM activity'));
  for (const text of [kept, lines]) assert.doesNotMatch(text, /CalendarTitleMarker|PlaceMarker|guest-marker/);
  assert.match(lines, new RegExp(`event:${proposal}`));
});

test('the owner edits while pending and dismisses, and neither writes a calendar', async () => {
  const proposal = await propose({ guests: GUEST });
  const edit = (input: Record<string, unknown>) => run(owner, 'event_edit', { request_id: requestId(), proposal, ...input });
  const edited = await edit({ version: 1, title: 'Owner title', place: '', guests: '', start: '2027-03-10T11:00', end: '2027-03-10T12:30' });
  assert.deepEqual([edited.result, edited.version], ['edited', 2]);
  const stale = await edit({ version: 1, title: 'Stale tab' });
  assert.deepEqual([stale.result, stale.version], ['changed_since', 2]);
  assert.equal((await edit({ version: 2, end: '2027-03-10T10:59' })).result, 'invalid_input', 'the end must follow the start');
  assert.equal((await edit({ version: 2 })).result, 'invalid_input', 'an edit changes something');
  const found = await run(owner, 'event_get', { proposal });
  assert.deepEqual([found.title, found.place, found.guests, found.start, found.end, found.version], ['Owner title', undefined, [], '2027-03-10T11:00', '2027-03-10T12:30', 2]);

  // Two edits from the same version: one lands, the other is told it was changed.
  const both = await Promise.all([edit({ version: 2, title: 'First' }), edit({ version: 2, title: 'Second' })]);
  assert.deepEqual(both.map((answer) => answer.result).sort(), ['changed_since', 'edited']);
  assert.equal((await run(owner, 'event_get', { proposal })).version, 3);

  const dismissed = await run(owner, 'event_dismiss', { request_id: requestId(), proposal });
  assert.equal(dismissed.result, 'dismissed');
  assert.equal((await run(owner, 'event_get', { proposal })).result, 'unknown_proposal');
  assert.equal((await add(proposal, 3)).result, 'unknown_proposal');
  assert.equal(calendar.inserts.length + calendar.reads, 0);
});

test('a stale, replaced or inapplicable confirmation writes nothing, and the proposal keeps waiting', async () => {
  const matter = newMatter();
  const proposal = await propose({ guests: GUEST }, matter);
  // The approved write invites nobody, so a proposal with guests is refused whole.
  const withGuests = await add(proposal);
  assert.deepEqual([withGuests.result, withGuests.fields], ['cannot_apply', ['guests']]);
  assert.equal((await run(owner, 'event_get', { proposal })).state, 'pending');
  // The owner clears the guests; the version they saw before is now stale.
  assert.equal((await run(owner, 'event_edit', { request_id: requestId(), proposal, version: 1, guests: '' })).result, 'edited');
  const stale = await add(proposal, 1);
  assert.deepEqual([stale.result, stale.version], ['changed_since', 2]);
  assert.equal(calendar.inserts.length, 0);

  // A proposal for another calendar than the primary one is refused too.
  const elsewhere = await propose({ calendar: 'team@group.calendar.google.com' });
  assert.deepEqual((await add(elsewhere)).fields, ['calendar']);

  // Replaced: the owner dismisses, the agent proposes again, the old ID writes nothing.
  assert.equal((await run(owner, 'event_dismiss', { request_id: requestId(), proposal })).result, 'dismissed');
  const replacement = await propose({}, matter);
  assert.notEqual(replacement, proposal);
  assert.equal((await add(proposal, 2)).result, 'unknown_proposal');
  assert.equal(calendar.inserts.length + calendar.reads, 0);

  // A confirm of a version other than the one added never takes its receipt.
  assert.equal((await add(replacement, 1)).result, 'added');
  const other = await add(replacement, 2);
  assert.deepEqual([other.result, other.version], ['changed_since', 1]);
  assert.equal(calendar.inserts.length, 1);
});

test('one verified add writes the exact version to the primary calendar with no guests or notifications', async () => {
  const proposal = await propose();
  const added = await add(proposal);
  assert.equal(added.result, 'added', added.description);
  const event = await eventIdOf(proposal);
  assert.deepEqual(calendar.inserts, [{
    target: { account: ACCOUNT, calendar: 'primary', event },
    event: { id: event, summary: TITLE, location: PLACE, attendees: [],
      start: { dateTime: '2027-03-10T09:00:00-05:00', timeZone: 'America/New_York' },
      end: { dateTime: '2027-03-10T10:00:00-05:00', timeZone: 'America/New_York' } },
    options: { sendUpdates: 'none' },
  }]);
  assert.deepEqual([added.proposal, added.account, added.calendar, added.event, added.version, added.via], [proposal, ACCOUNT, 'primary', event, 1, 'response']);
  assert.match(String(added.payload), /^[0-9a-f]{64}$/);
  assert.equal(calendar.reads, 0, 'a created answer that matches needs no read');

  // The receipt can be reopened, and the event can no longer change or go.
  const status = await run(owner, 'event_status', { proposal });
  assert.deepEqual({ ...status, description: '' }, { ...added, description: '' });
  const found = await run(preparer, 'event_get', { proposal });
  assert.deepEqual([found.state, (found.receipt as Record<string, unknown>).event], ['added', event]);
  assert.equal((await run(owner, 'event_edit', { request_id: requestId(), proposal, version: 1, title: 'late' })).result, 'not_pending');
  assert.equal((await run(owner, 'event_dismiss', { request_id: requestId(), proposal })).result, 'not_pending');
  const [claim] = await claims(proposal);
  assert.deepEqual([claim!.state, claim!.calendar, claim!.event], ['added', 'primary', event]);
  assert.doesNotMatch(JSON.stringify(claim), /CalendarTitleMarker|PlaceMarker/);
});

test('replaying a request, or confirming again, never writes again', async () => {
  const proposal = await propose();
  const request_id = requestId();
  const first = await add(proposal, 1, request_id);
  assert.equal(first.result, 'added');
  assert.deepEqual(await add(proposal, 1, request_id), first, 'the kept answer comes back');
  const again = await add(proposal, 1);
  assert.deepEqual({ ...again, description: '' }, { ...first, description: '' }, 'a fresh request answers from the claim');
  assert.equal((await run(owner, 'event_add', { request_id, proposal, version: 2 })).result, 'request_id_reused');
  assert.equal(calendar.inserts.length, 1);
  assert.equal(calendar.reads, 0, 'an added claim is answered from its row');
});

test('concurrent confirmations, with the same or different request IDs, make one write', async () => {
  const proposal = await propose();
  const opened = Promise.withResolvers<void>();
  calendar.gate = opened.promise;
  const shared = requestId();
  const racing = [add(proposal, 1, shared), add(proposal, 1, shared), add(proposal), add(proposal), add(proposal)];
  // Hold the one write until it is asked, then let the others answer first.
  for (let waited = 0; calendar.inserts.length === 0 && waited < 10_000; waited += 20) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(calendar.inserts.length, 1);
  opened.resolve();
  const answers = await Promise.all(racing);
  assert.equal(calendar.inserts.length, 1);
  assert.ok(answers.every((answer) => answer.result === 'added' || answer.result === 'add_unknown'), JSON.stringify(answers.map((a) => a.result)));
  assert.ok(answers.some((answer) => answer.result === 'added'));
  // Every run that answered while the write was in flight only read the calendar.
  const status = await run(owner, 'event_status', { proposal });
  assert.equal(status.result, 'added');
  assert.equal(calendar.inserts.length, 1);
  assert.equal((await claims(proposal)).length, 1);
});

test('the selected time zone holds across a clock change', async () => {
  // New York springs forward at 02:00 on 2027-03-14: 01:30 to 03:30 is one hour.
  const spring = await propose({ start: '2027-03-14T01:30', end: '2027-03-14T03:30' });
  const found = await run(owner, 'event_get', { proposal: spring });
  assert.deepEqual([found.starts_at, found.ends_at], ['2027-03-14T06:30:00.000Z', '2027-03-14T07:30:00.000Z']);
  // A time the clock skips is not a time, as an edit or as a proposal.
  assert.equal((await run(preparer, 'event_propose', proposalInput(newMatter(), { start: '2027-03-14T02:30', end: '2027-03-14T04:00' }))).result, 'invalid_input');
  assert.equal((await run(owner, 'event_edit', { request_id: requestId(), proposal: spring, version: 1, start: '2027-03-14T02:15' })).result, 'invalid_input');
  // A time the clock passes twice is the first, and the offset says so.
  assert.deepEqual(resolveLocal('2027-11-07T01:30', 'America/New_York'), { instant: Date.parse('2027-11-07T05:30:00Z'), dateTime: '2027-11-07T01:30:00-04:00' });
  assert.equal(resolveLocal('2027-03-14T02:30', 'America/New_York'), null);
  assert.equal(resolveLocal('2027-02-30T09:00', 'UTC'), null);
  assert.equal(resolveLocal('2027-03-14T09:00', 'Mars/Olympus'), null);

  // The owner moves the event into another zone across a date line; the
  // write carries the wall time, the zone and the offset that were shown.
  now = new Date('2027-03-14T06:59:00.000Z');
  assert.equal((await run(owner, 'event_edit', { request_id: requestId(), proposal: spring, version: 1, time_zone: 'Pacific/Auckland',
    start: '2027-04-04T02:30', end: '2027-04-04T03:30' })).result, 'edited');
  now = new Date('2027-03-14T07:01:00.000Z');
  const moved = await run(owner, 'event_get', { proposal: spring });
  // Auckland leaves daylight time at 03:00 on 2027-04-04: 02:30 happens twice.
  assert.deepEqual([moved.starts_at, moved.ends_at], ['2027-04-03T13:30:00.000Z', '2027-04-03T15:30:00.000Z']);
  assert.equal((await add(spring, 2)).result, 'added');
  const { event } = calendar.inserts[0]!;
  assert.deepEqual([event.start, event.end], [
    { dateTime: '2027-04-04T02:30:00+13:00', timeZone: 'Pacific/Auckland' },
    { dateTime: '2027-04-04T03:30:00+12:00', timeZone: 'Pacific/Auckland' },
  ]);
  now = new Date('2027-03-01T15:00:00.000Z');
});

test('a lost answer is read back: a match is added, a missing or unreadable one stays unresolved and is only read again', async () => {
  // Lost after the calendar applied it: the read back matches.
  const landed = await propose();
  calendar.mode = 'lose_after_apply';
  const matched = await add(landed);
  assert.deepEqual([matched.result, matched.via], ['added', 'readback']);
  assert.deepEqual([calendar.inserts.length, calendar.reads], [1, 1]);

  // Lost before it applied: nothing is there, so the claim stays open.
  calendar = Object.assign(calendar, { inserts: [], reads: 0 });
  const lost = await propose();
  calendar.mode = 'lose_before_apply';
  const request_id = requestId();
  const unknown = await add(lost, 1, request_id);
  assert.deepEqual([unknown.result, unknown.readback, unknown.acknowledged], ['add_unknown', 'missing', false]);
  // No created answer: whether the calendar took it is what is unknown.
  assert.match(String(unknown.description), /could not tell whether the calendar took this event/);
  assert.doesNotMatch(String(unknown.description), /unverified/);
  assert.deepEqual((await run(owner, 'event_get', { proposal: lost })).unresolved, { event: await eventIdOf(lost), acknowledged: false, acknowledged_at: null });
  assert.equal((await claims(lost))[0]!.state, 'open');
  // Neither a repeat nor a fresh confirm nor a check writes it again.
  calendar.mode = 'apply';
  assert.equal((await add(lost, 1, request_id)).result, 'add_unknown');
  assert.equal((await add(lost)).result, 'add_unknown');
  assert.equal((await run(owner, 'event_status', { proposal: lost })).result, 'add_unknown');
  assert.equal((await run(owner, 'event_edit', { request_id: requestId(), proposal: lost, version: 1, title: 'x' })).result, 'not_pending');
  // Nothing found is no refusal and no conflict: the add may yet land, so it
  // cannot be dismissed, and each check only reads.
  const undismissable = await run(owner, 'event_dismiss', { request_id: requestId(), proposal: lost });
  assert.deepEqual([undismissable.result, undismissable.state], ['not_pending', 'adding']);
  const reads = calendar.reads;
  for (let check = 0; check < 3; check += 1) {
    const status = await run(owner, 'event_status', { proposal: lost });
    assert.deepEqual([status.result, status.readback], ['add_unknown', 'missing']);
  }
  assert.equal(calendar.reads, reads + 3);
  assert.equal(calendar.inserts.length, 1);
  assert.equal((await claims(lost))[0]!.state, 'open');
  assert.equal((await run(owner, 'event_get', { proposal: lost })).state, 'adding');

  // An unreadable calendar or a thrown write is unresolved too.
  const thrown = await propose();
  calendar.mode = 'throw';
  calendar.readMode = 'unknown';
  const unreadable = await add(thrown);
  assert.deepEqual([unreadable.result, unreadable.readback], ['add_unknown', 'unreadable']);
  assert.deepEqual([(await run(owner, 'event_status', { proposal: thrown })).readback, (await claims(thrown))[0]!.state], ['unreadable', 'open']);
  calendar.readMode = 'answer';

  // Lost, and what the calendar holds at the ID differs from what was
  // proposed: a conflict, never added and never written again.
  const changed = await propose();
  calendar.mode = 'apply_different';
  const mismatch = await add(changed);
  assert.equal(mismatch.result, 'conflict');
  assert.equal((await run(owner, 'event_status', { proposal: changed })).result, 'conflict');
  assert.equal((await claims(changed))[0]!.state, 'conflict');
  assert.equal(calendar.inserts.length, 3);

  // A later check that finds the exact event closes the claim with a receipt.
  const target = calendar.inserts[0]!;
  calendar.events.set(PretendCalendar.key(target.target), { id: target.event.id, summary: TITLE, location: PLACE, status: 'confirmed',
    start: target.event.start, end: target.event.end });
  const settled = await run(owner, 'event_status', { proposal: lost });
  assert.deepEqual([settled.result, settled.via, settled.event], ['added', 'readback', target.event.id]);
  assert.equal(calendar.inserts.length, 3);
});

test('a plain refusal read back as missing lets the claim go; the stable event ID catches one that landed', async () => {
  const proposal = await propose();
  calendar.mode = 'refuse';
  const request_id = requestId();
  const refused = await add(proposal, 1, request_id);
  assert.deepEqual([refused.result, refused.reason], ['refused', 'refused']);
  assert.equal((await run(owner, 'event_get', { proposal })).state, 'pending');
  assert.deepEqual(await claims(proposal), []);
  calendar.mode = 'apply';
  assert.equal((await add(proposal, 1, request_id)).result, 'refused', 'the repeat gets its kept answer');
  assert.equal(calendar.inserts.length, 1);
  // A fresh, explicit confirm by the owner may try again, at the same event ID.
  const retried = await add(proposal);
  assert.equal(retried.result, 'added');
  assert.deepEqual(calendar.inserts.map(({ target }) => target.event), [retried.event, retried.event]);

  // A refusal whose event did land is found by the read and closes as added.
  const sneaky = await propose();
  calendar.mode = 'refuse_but_apply';
  const found = await add(sneaky);
  assert.deepEqual([found.result, found.via], ['added', 'readback']);

  // An event ID already taken is read back, never written over.
  const taken = await propose();
  calendar.mode = 'exists';
  const exists = await add(taken);
  assert.deepEqual([exists.result, exists.readback], ['add_unknown', 'missing']);
  assert.equal(calendar.events.size, 2);
});

test('a refusal made before anything was sent lets only its own claim go, reads nothing, never says missing, and the owner may add again', async () => {
  const proposal = await propose();
  calendar.mode = 'unsent';
  const request_id = requestId();
  const refused = await add(proposal, 1, request_id);
  assert.deepEqual([refused.result, refused.reason, refused.sent], ['refused', 'forbidden', false]);
  assert.match(String(refused.description), /^Nothing was sent to the calendar/);
  assert.equal(String(refused.description).includes('not found'), false, 'it never says the calendar lacks the event');
  assert.equal('readback' in refused, false);
  // The calendar was asked to insert once, by the connection, and read never.
  assert.deepEqual([calendar.inserts.length, calendar.reads, calendar.events.size], [1, 0, 0]);
  assert.equal((await run(owner, 'event_get', { proposal })).state, 'pending');
  assert.deepEqual(await claims(proposal), []);
  // The same request ID gets its kept answer and asks nothing more.
  const replay = await add(proposal, 1, request_id);
  assert.deepEqual([replay.result, replay.sent], ['refused', false]);
  assert.deepEqual([calendar.inserts.length, calendar.reads], [1, 0]);
  // Checking it asks nothing: there is no claim.
  assert.equal((await run(owner, 'event_status', { proposal })).result, 'pending');
  assert.equal(calendar.reads, 0);
  // The owner's own fresh Add tries again, at the same event ID, and lands once.
  calendar.mode = 'apply';
  const retried = await add(proposal);
  assert.deepEqual([retried.result, retried.via], ['added', 'response']);
  assert.deepEqual(calendar.inserts.map(({ target }) => target.event), [retried.event, retried.event]);
  assert.equal(calendar.reads, 0);

  // A refusal the calendar itself stated is still read back before it is let go.
  const stated = await propose();
  calendar.mode = 'refuse';
  const plain = await add(stated);
  assert.deepEqual([plain.result, plain.sent], ['refused', undefined]);
  assert.equal(calendar.reads, 1, 'a sent refusal is read back');
});

test('a different event at the claimed ID is a conflict: never added or written again, left alone, and closed only by the owner', async () => {
  const matter = newMatter();
  const proposal = await propose({}, matter);
  const event = await eventIdOf(proposal);
  // Another event already holds the ID this proposal's add will claim.
  const key = `${ACCOUNT}/primary/${event}`;
  const theirs = { kind: 'calendar#event', status: 'confirmed', id: event, summary: 'Their own meeting',
    start: { dateTime: '2027-03-10T14:00:00.000Z', timeZone: 'America/New_York' }, end: { dateTime: '2027-03-10T15:00:00.000Z', timeZone: 'America/New_York' } };
  calendar.events.set(key, structuredClone(theirs));
  const request_id = requestId();
  const first = await add(proposal, 1, request_id);
  assert.equal(first.result, 'conflict', first.description);
  assert.deepEqual([first.proposal, first.account, first.calendar, first.event, first.version], [proposal, ACCOUNT, 'primary', event, 1]);
  assert.match(String(first.payload), /^[0-9a-f]{64}$/);
  assert.equal(first.found_at, now.toISOString());
  // An `exists` answer is no acknowledgement of this add, and the answer
  // claims nothing of where the event came from.
  assert.deepEqual([first.acknowledged, first.acknowledged_at], [false, null]);
  assert.doesNotMatch(String(first.description), /was not added|did not add|Nothing was written/);
  // The one claimed insert was answered "exists"; one read found the other event.
  assert.deepEqual([calendar.inserts.length, calendar.reads], [1, 1]);

  // From here on, nothing reaches the calendar and its event never changes.
  const provider = () => ({ inserts: calendar.inserts.length, reads: calendar.reads, events: calendar.events.size, theirs: calendar.events.get(key) });
  const frozen = provider();
  assert.deepEqual(frozen.theirs, theirs);
  assert.deepEqual(await add(proposal, 1, request_id), first, 'an exact replay gets the kept answer');
  const fresh = await add(proposal);
  assert.deepEqual({ ...fresh, description: '' }, { ...first, description: '' }, 'a fresh confirm answers from the claim');
  for (let check = 0; check < 2; check += 1) assert.equal((await run(owner, 'event_status', { proposal })).result, 'conflict');
  const shown = await run(preparer, 'event_get', { proposal });
  assert.deepEqual([shown.state, (shown.conflict as Record<string, unknown>).event, shown.receipt], ['conflict', event, undefined]);
  const listed = await run(reader, 'event_list', { matter });
  assert.deepEqual(listed.waiting, [{ proposal, matter, state: 'conflict' }]);
  assert.equal((await run(owner, 'event_edit', { request_id: requestId(), proposal, version: 1, title: 'x' })).result, 'not_pending');
  assert.equal((await run(preparer, 'event_propose', proposalInput(matter))).result, 'already_proposed', 'the conflict still waits on the owner');
  // Closing it is the owner's alone.
  for (const caller of [preparer, actor]) assert.equal((await run(caller, 'event_dismiss', { request_id: requestId(), proposal })).result, 'not_allowed');
  assert.deepEqual(provider(), frozen);

  const dismissed = await run(owner, 'event_dismiss', { request_id: requestId(), proposal });
  assert.deepEqual([dismissed.result, dismissed.state, dismissed.event], ['dismissed', 'closed', event]);
  assert.match(String(dismissed.description), /left in place/);
  assert.doesNotMatch(String(dismissed.description), /Nothing was written/);
  assert.deepEqual([(await run(owner, 'event_dismiss', { request_id: requestId(), proposal })).result], ['not_pending']);
  // The record stays: the proposal, closed, and its claim with the event ID it took.
  const closed = await run(owner, 'event_get', { proposal });
  assert.deepEqual([closed.state, (closed.conflict as Record<string, unknown>).event, closed.version], ['closed', event, 1]);
  const [claim] = await claims(proposal);
  assert.deepEqual([claim!.state, claim!.event, claim!.version, claim!.request_id, claim!.payload, claim!.via], ['conflict', event, 1, request_id, first.payload, null]);
  // Retries of the closed proposal still write nothing.
  assert.equal((await add(proposal)).result, 'conflict');
  assert.deepEqual(await add(proposal, 1, request_id), first);
  assert.equal((await run(owner, 'event_status', { proposal })).result, 'conflict');
  assert.deepEqual((await run(reader, 'event_list', { matter })).waiting, []);
  assert.deepEqual(provider(), frozen, 'checks, dismissal and retries asked nothing of the calendar');

  // A later proposal for the matter has its own ID and event ID, and waits for its own Add.
  const next = await propose({ title: 'Site walk, moved' }, matter);
  assert.notEqual(next, proposal);
  assert.notEqual(await eventIdOf(next), event);
  assert.equal((await run(owner, 'event_get', { proposal: next })).state, 'pending');
  assert.deepEqual(provider(), frozen);
  const added = await add(next);
  assert.deepEqual([added.result, added.event, added.via], ['added', await eventIdOf(next), 'response']);
  assert.equal(calendar.inserts.length, frozen.inserts + 1);
  assert.deepEqual(calendar.events.get(key), theirs, 'the other event is left alone');
});

test('an unresolved add read later as a different event becomes a conflict, and a found event in another calendar stays unresolved', async () => {
  const proposal = await propose();
  calendar.mode = 'lose_before_apply';
  assert.deepEqual((await add(proposal)).readback, 'missing');
  const { target } = calendar.inserts[0]!;
  // A read that answers from another calendar says nothing of this one.
  const realRead = calendar.read.bind(calendar);
  calendar.read = async (asked) => ({ kind: 'found', calendar: 'elsewhere@group.calendar.google.com', event: { id: asked.event, summary: 'x' } });
  const elsewhere = await run(owner, 'event_status', { proposal });
  assert.deepEqual([elsewhere.result, elsewhere.readback], ['add_unknown', 'unreadable']);
  calendar.read = realRead;
  // Later the ID holds something else: the check settles it as a conflict.
  calendar.events.set(PretendCalendar.key(target), { id: target.event, summary: 'Not this one', status: 'confirmed', start: { dateTime: '2027-03-10T14:00:00.000Z', timeZone: 'America/New_York' }, end: { dateTime: '2027-03-10T15:00:00.000Z', timeZone: 'America/New_York' } });
  assert.equal((await run(owner, 'event_status', { proposal })).result, 'conflict');
  assert.equal((await run(owner, 'event_get', { proposal })).state, 'conflict');
  assert.equal(calendar.inserts.length, 1);
});

test('an add the calendar answered as created, whose event differs, is a conflict that keeps the acknowledgement and never says nothing was written', async () => {
  const matter = newMatter();
  const proposal = await propose({}, matter);
  const event = await eventIdOf(proposal);
  const key = `${ACCOUNT}/primary/${event}`;
  calendar.mode = 'created_different';
  const request_id = requestId();
  const first = await add(proposal, 1, request_id);
  assert.equal(first.result, 'conflict', first.description);
  // The calendar acknowledged this add, and the read showed a difference:
  // the answer says both, and does not claim the event was never written.
  assert.deepEqual([first.acknowledged, first.acknowledged_at, first.found_at], [true, now.toISOString(), now.toISOString()]);
  assert.doesNotMatch(String(first.description), /was not added|did not add|Nothing was written|already had/);
  assert.match(String(first.description), /differs from the version the owner confirmed/);
  assert.match(String(first.description), /will not write this proposal again/);
  assert.deepEqual([calendar.inserts.length, calendar.reads], [1, 1]);
  const [claim] = await claims(proposal);
  assert.deepEqual([claim!.state, claim!.via, claim!.acknowledged_at, claim!.request_id], ['conflict', null, now.toISOString(), request_id]);

  // Replay, a fresh Add, checks and the owner's Dismiss write nothing, and
  // the event the calendar holds stays as it is.
  const theirs = structuredClone(calendar.events.get(key));
  const frozen = { inserts: calendar.inserts.length, reads: calendar.reads };
  assert.deepEqual(await add(proposal, 1, request_id), first);
  assert.deepEqual({ ...(await add(proposal)), description: '' }, { ...first, description: '' });
  assert.equal((await run(owner, 'event_status', { proposal })).acknowledged, true);
  const dismissed = await run(owner, 'event_dismiss', { request_id: requestId(), proposal });
  assert.deepEqual([dismissed.result, dismissed.state], ['dismissed', 'closed']);
  assert.doesNotMatch(String(dismissed.description), /Nothing was written/);
  const closed = await run(owner, 'event_get', { proposal });
  assert.deepEqual([closed.state, (closed.conflict as Record<string, unknown>).acknowledged, (closed.conflict as Record<string, unknown>).acknowledged_at], ['closed', true, now.toISOString()]);
  assert.equal((await add(proposal)).acknowledged, true);
  assert.deepEqual({ inserts: calendar.inserts.length, reads: calendar.reads }, frozen);
  assert.deepEqual(calendar.events.get(key), theirs, 'the event stays in place after the close');
  assert.equal(calendar.events.size, 1);
});

test('an acknowledgement survives a read that cannot be made, and a later differing read keeps it; an unclear or exists answer is none', async () => {
  // Created and acknowledged, then the read cannot be made: still unresolved,
  // with the acknowledgement kept.
  const proposal = await propose();
  calendar.mode = 'created_different';
  calendar.readMode = 'unknown';
  const acknowledgedAt = now.toISOString();
  const unresolved = await add(proposal);
  assert.deepEqual([unresolved.result, unresolved.readback, unresolved.acknowledged], ['add_unknown', 'unreadable', true], unresolved.description);
  // The calendar took it: only its contents are unverified, and the answer
  // and the proposal say so rather than that the outcome is unknown.
  assert.match(String(unresolved.description), /contents remain unverified/);
  assert.doesNotMatch(String(unresolved.description), /could not tell/);
  const opened = await run(owner, 'event_get', { proposal });
  assert.deepEqual([opened.state, opened.unresolved], ['adding', { event: await eventIdOf(proposal), acknowledged: true, acknowledged_at: acknowledgedAt }]);
  assert.deepEqual([(await claims(proposal))[0]!.state, (await claims(proposal))[0]!.acknowledged_at], ['open', acknowledgedAt]);
  // An unresolved add still cannot be dismissed, and checks only read.
  assert.deepEqual((await run(owner, 'event_dismiss', { request_id: requestId(), proposal })).result, 'not_pending');
  const again = await run(owner, 'event_status', { proposal });
  assert.deepEqual([again.result, again.acknowledged], ['add_unknown', true]);
  assert.match(String(again.description), /contents remain unverified/);
  // Later the read is made and shows the difference: a conflict that keeps
  // the acknowledgement from the add, found at the later time.
  now = new Date(now.getTime() + 60_000);
  calendar.readMode = 'answer';
  const conflict = await run(owner, 'event_status', { proposal });
  assert.deepEqual([conflict.result, conflict.acknowledged, conflict.acknowledged_at, conflict.found_at], ['conflict', true, acknowledgedAt, now.toISOString()]);
  assert.equal(calendar.inserts.length, 1);

  // A lost answer followed by a differing read: no acknowledgement, and the
  // answer does not say where the event came from.
  const ambiguous = await propose();
  calendar.mode = 'apply_different';
  const unclear = await add(ambiguous);
  assert.deepEqual([unclear.result, unclear.acknowledged, unclear.acknowledged_at], ['conflict', false, null]);
  assert.doesNotMatch(String(unclear.description), /was not added|did not add|Nothing was written|already had/);
  assert.equal((await claims(ambiguous))[0]!.acknowledged_at, null);

  // Two confirmations at once, with different request IDs: one claim, one
  // insert, and the acknowledgement is the claim's own request's.
  const raced = await propose();
  calendar.mode = 'created_different';
  let open!: () => void;
  calendar.gate = new Promise((resolve) => { open = resolve; });
  const [one, two] = [requestId(), requestId()];
  const both = Promise.all([add(raced, 1, one), add(raced, 1, two)]);
  await new Promise((resolve) => setTimeout(resolve, 200));
  open();
  calendar.gate = null;
  const answers = await both;
  const [row] = await claims(raced);
  assert.ok([one, two].includes(String(row!.request_id)));
  assert.equal(row!.acknowledged_at, now.toISOString());
  assert.equal(calendar.inserts.filter(({ target }) => target.event === row!.event).length, 1);
  for (const answer of answers) assert.ok(['conflict', 'add_unknown'].includes(String(answer.result)), String(answer.result));

  // A claim closed as added by the calendar's own answer always holds its
  // acknowledgement: the table refuses one without.
  assert.equal(await store.land([{ sql: `INSERT INTO effects_calendar_claims (proposal, account, calendar, event, version, payload, request_id, state, via, claimed_at, closed_at)
    VALUES (?, ?, 'primary', ?, 1, ?, 'req-schema-check', 'added', 'response', ?, ?)`, values: ['f'.repeat(32), ACCOUNT, `dc${'f'.repeat(40)}`, 'a'.repeat(64), now.toISOString(), now.toISOString()] }]), 'clash');
  assert.deepEqual(await claims('f'.repeat(32)), []);
});
