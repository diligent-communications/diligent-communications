import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import type { Answer } from '../../../contracts/operation.ts';
import type { Caller } from '../../../contracts/who.ts';
import { startInstall } from '../../host/test/helpers/local-install.ts';
import type { Install } from '../../host/test/helpers/local-install.ts';
import { openDoor, operationsTables } from '../../operations/src/door.ts';
import { storeTables } from '../../store/src/activity.ts';
import { openStore, stillTrue } from '../../store/src/store.ts';
import type { Store } from '../../store/src/store.ts';
import { calendarOperations, calendarWork, eventIdOf } from '../../effects/src/calendar.ts';
import type { CalendarConnection, EventPayload } from '../../effects/src/calendar.ts';
import { effectsTables } from '../../effects/src/fence.ts';
import { GMAIL_MODIFY } from '../src/connections.ts';
import {
  CALENDAR_ANSWER_LIMIT, CALENDAR_EVENTS_OWNED, googleCalendar, googleCalendarClient, insertAnswerOf, noCalendarGrant, readAnswerOf,
} from '../src/calendar.ts';
import type { CalendarGrants, CalendarSignIn } from '../src/calendar.ts';

// Every request here goes to a synthetic Google Calendar held in this
// process: a plain function from a request to an answer. Nothing reaches
// Google or any network, and no sign-in is real. These prove the requests'
// shape and what each answer means to Effects; Google's actual answers are
// qualified separately, with the owner's authorization.

const PRIMARY_EVENTS = 'https://www.googleapis.com/calendar/v3/calendars/primary/events';
const ACCOUNT = '0123456789abcdef';
const OTHER = 'fedcba9876543210';
const TITLE = 'CalendarTitleMarker site walk';
const PLACE = 'PlaceMarker 12 Main St';
const owner: Caller = { kind: 'you', session: 'ab12' };
const preparer: Caller = { kind: 'agent', id: 'a1b2c3', name: 'preparer', level: 'prepare', on: true };
const bearerOf = (account: string) => `ya29.SignInMarker-${account}`;

type Sent = { url: string; method: string; redirect: Request['redirect']; headers: Record<string, string>; body: string | null };
type InsertMode =
  | 'apply' | 'lose_after_apply' | 'lose_after_change' | 'lose_before_apply' | 'fail_after_apply' | 'fail_before_apply'
  | 'forbid' | 'rate' | 'bad' | 'someone_else' | 'hang';
type ReadMode = 'answer' | 'fail' | 'cancel';

// The synthetic Google Calendar: each account's primary calendar, by event
// ID, found from the sign-in a request carries. It answers as Google's pages
// say, with more than was asked for, and keeps every request it was sent.
class SyntheticCalendar {
  events = new Map<string, Record<string, unknown>>();
  sent: Sent[] = [];
  mode: InsertMode = 'apply';
  readMode: ReadMode = 'answer';

  posts(): Sent[] {
    return this.sent.filter((request) => request.method === 'POST');
  }

  gets(): Sent[] {
    return this.sent.filter((request) => request.method === 'GET');
  }

  // Google gives an event back in its own form: times as UTC here, and its own
  // fields beside the ones written, the owner's address among them.
  stored(event: Record<string, unknown>, summary = event.summary): Record<string, unknown> {
    const utc = (time: unknown) => {
      const { dateTime, timeZone } = time as { dateTime: string; timeZone: string };
      return { dateTime: new Date(dateTime).toISOString(), timeZone };
    };
    return {
      kind: 'calendar#event', etag: '"3400000000000000"', id: event.id, status: 'confirmed', htmlLink: 'https://www.google.com/calendar/event?eid=Marker',
      summary, ...(event.location === undefined ? {} : { location: event.location }),
      creator: { email: 'owner-marker@example.test', self: true }, organizer: { email: 'owner-marker@example.test', self: true },
      start: utc(event.start), end: utc(event.end), iCalUID: `${String(event.id)}@google.com`, sequence: 0, reminders: { useDefault: true }, eventType: 'default',
    };
  }

  send = async (request: Request): Promise<Response> => {
    const body = request.method === 'POST' ? await request.text() : null;
    this.sent.push({ url: request.url, method: request.method, redirect: request.redirect, headers: Object.fromEntries(request.headers), body });
    const account = /^Bearer ya29\.SignInMarker-([0-9a-f]{16})$/.exec(request.headers.get('authorization') ?? '')?.[1];
    if (account === undefined) return json(401, { error: { code: 401, message: 'Invalid Credentials', errors: [{ reason: 'authError' }] } });
    const url = new URL(request.url);
    if (request.method === 'POST' && url.pathname === '/calendar/v3/calendars/primary/events') {
      const event = JSON.parse(body!) as Record<string, unknown>;
      const key = `${account}/${String(event.id)}`;
      const mode = this.mode;
      this.mode = 'apply';
      if (mode === 'hang') return new Promise<Response>(() => undefined);
      if (mode === 'someone_else' && !this.events.has(key)) this.events.set(key, this.stored(event, 'Someone else\'s event'));
      if (this.events.has(key)) return json(409, { error: { code: 409, message: 'The requested identifier already exists.', errors: [{ reason: 'duplicate' }] } });
      if (mode === 'lose_before_apply') throw new Error('connection reset');
      if (mode === 'fail_before_apply') return json(503, { error: { code: 503, message: 'Backend Error' } });
      if (mode === 'forbid') return json(403, { error: { code: 403, message: 'Forbidden', errors: [{ reason: 'forbidden' }] } });
      if (mode === 'rate') return json(429, { error: { code: 429, message: 'Rate Limit Exceeded', errors: [{ reason: 'rateLimitExceeded' }] } }, { 'retry-after': '30' });
      if (mode === 'bad') return json(400, { error: { code: 400, message: 'Bad Request', errors: [{ reason: 'invalid' }] } });
      this.events.set(key, this.stored(event, mode === 'lose_after_change' ? 'Changed by someone' : event.summary));
      if (mode === 'lose_after_apply' || mode === 'lose_after_change') throw new Error('connection reset');
      if (mode === 'fail_after_apply') return json(500, { error: { code: 500, message: 'Backend Error' } });
      return json(200, this.events.get(key)!);
    }
    const id = /^\/calendar\/v3\/calendars\/primary\/events\/([a-v0-9]+)$/.exec(url.pathname)?.[1];
    if (request.method === 'GET' && id !== undefined && url.search === '') {
      if (this.readMode === 'fail') return json(500, { error: { code: 500, message: 'Backend Error' } });
      const found = this.events.get(`${account}/${id}`);
      if (found === undefined) return json(404, { error: { code: 404, message: 'Not Found', errors: [{ reason: 'notFound' }] } });
      return json(200, this.readMode === 'cancel' ? { ...found, status: 'cancelled' } : found);
    }
    return json(404, { error: { code: 404, message: 'Not Found' } });
  };
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=UTF-8', ...headers } });
}

// The synthetic grant: the accounts whose owner granted the calendar, as
// connections will keep it, and what a renewal says of each. `still` is
// whether the account is still connected with that grant when the request is
// about to go.
class SyntheticGrants implements CalendarGrants {
  granted = new Set<string>([ACCOUNT]);
  scopes: string[] = ['openid', 'email', GMAIL_MODIFY, CALENDAR_EVENTS_OWNED];
  renewal: 'ready' | 'not_reachable' = 'ready';
  still: boolean | 'throws' = true;
  renewals: string[] = [];

  async accounts() {
    return { ids: [...this.granted], check: (account: string) => stillTrue(this.granted.has(account) ? 'SELECT 1' : 'SELECT 1 WHERE 0', []) };
  }

  async signIn(account: string): Promise<CalendarSignIn> {
    this.renewals.push(account);
    if (!this.granted.has(account)) return { kind: 'unavailable', why: 'not_granted' };
    if (this.renewal === 'not_reachable') return { kind: 'unavailable', why: 'not_reachable' };
    return {
      kind: 'ready', bearer: bearerOf(account), granted: [...this.scopes],
      stillGranted: async () => {
        if (this.still === 'throws') throw new Error('database unreachable');
        return this.still;
      },
    };
  }
}

const event = (id: string, extra: Partial<EventPayload> = {}): EventPayload => ({
  id, summary: TITLE, location: PLACE, attendees: [],
  start: { dateTime: '2027-03-10T09:00:00-05:00', timeZone: 'America/New_York' },
  end: { dateTime: '2027-03-10T10:00:00-05:00', timeZone: 'America/New_York' }, ...extra,
});
const ID = `dc${'0123456789abcdef0123456789abcdef01234567'}`;
const target = (extra: Partial<{ account: string; calendar: string; event: string }> = {}) => ({ account: ACCOUNT, calendar: 'primary', event: ID, ...extra });

test('the adapter is the calendar side Effects takes, and a Gmail-only install has no calendar account', async () => {
  const calendar = new SyntheticCalendar();
  // The shapes agree with Effects' own, checked by the compiler.
  const side: CalendarConnection = googleCalendar(new SyntheticGrants(), googleCalendarClient(calendar.send));
  assert.deepEqual((await side.accounts()).ids, [ACCOUNT]);

  // A Gmail connection alone grants no calendar: no account is offered, and
  // even a request handed in directly sends nothing.
  const gmailOnly = googleCalendar(noCalendarGrant, googleCalendarClient(calendar.send));
  assert.deepEqual((await gmailOnly.accounts()).ids, []);
  assert.deepEqual(await gmailOnly.provider.insert(target(), event(ID), { sendUpdates: 'none' }), { kind: 'refused', reason: 'forbidden', sent: false });
  assert.deepEqual(await googleCalendar(noCalendarGrant, googleCalendarClient(calendar.send)).provider.read(target()), { kind: 'unknown' });
  assert.equal(calendar.sent.length, 0);
});

test('an insert is one POST to the primary calendar with the stable ID, no guests and no notifications, and a read is one GET of that ID', async () => {
  const calendar = new SyntheticCalendar();
  const side = googleCalendar(new SyntheticGrants(), googleCalendarClient(calendar.send));
  const created = await side.provider.insert(target(), event(ID), { sendUpdates: 'none' });
  assert.equal(calendar.sent.length, 1);
  const [post] = calendar.sent;
  assert.equal(post!.url, `${PRIMARY_EVENTS}?sendUpdates=none`);
  assert.equal(post!.method, 'POST');
  assert.equal(post!.redirect, 'manual');
  assert.deepEqual(post!.headers, { authorization: `Bearer ${bearerOf(ACCOUNT)}`, 'content-type': 'application/json' });
  // Exactly the event's own fields, in this order, and nothing else: no guest,
  // reminder, conference, attachment or notification setting.
  assert.equal(post!.body, JSON.stringify({
    id: ID, summary: TITLE, location: PLACE,
    start: { dateTime: '2027-03-10T09:00:00-05:00', timeZone: 'America/New_York' },
    end: { dateTime: '2027-03-10T10:00:00-05:00', timeZone: 'America/New_York' },
    attendees: [],
  }));
  // Of Google's answer only what the readback compares goes on: never the
  // owner's address, the link or Google's own bookkeeping.
  assert.deepEqual(created, {
    kind: 'created',
    event: {
      id: ID, status: 'confirmed', summary: TITLE, location: PLACE,
      start: { dateTime: '2027-03-10T14:00:00.000Z', timeZone: 'America/New_York' },
      end: { dateTime: '2027-03-10T15:00:00.000Z', timeZone: 'America/New_York' },
    },
  });

  const found = await side.provider.read(target());
  assert.equal(calendar.sent.length, 2);
  const [, get] = calendar.sent;
  assert.equal(get!.url, `${PRIMARY_EVENTS}/${ID}`);
  assert.deepEqual([get!.method, get!.redirect, get!.body], ['GET', 'manual', null]);
  assert.deepEqual(get!.headers, { authorization: `Bearer ${bearerOf(ACCOUNT)}` });
  assert.deepEqual(found, { kind: 'found', calendar: 'primary', event: (created as { event: unknown }).event });

  // An event with no place sends none, and Google keeps the time zone chosen.
  const bare = `dc${'1'.repeat(40)}`;
  await side.provider.insert(target({ event: bare }), event(bare, { location: undefined, start: { dateTime: '2027-07-01T09:00:00+01:00', timeZone: 'Europe/London' }, end: { dateTime: '2027-07-01T09:30:00+01:00', timeZone: 'Europe/London' } }), { sendUpdates: 'none' });
  assert.deepEqual(JSON.parse(calendar.sent[2]!.body!), {
    id: bare, summary: TITLE, start: { dateTime: '2027-07-01T09:00:00+01:00', timeZone: 'Europe/London' }, end: { dateTime: '2027-07-01T09:30:00+01:00', timeZone: 'Europe/London' }, attendees: [],
  });
  assert.doesNotMatch(JSON.stringify([created, found]), /SignInMarker|owner-marker|htmlLink|iCalUID/);
});

test("Google's answers come to the Effects answers, and anything unclear is unknown, never a refusal or missing", async () => {
  const asked = (status: number, fields: Record<string, unknown> | null, over = false) => ({ kind: 'answer' as const, status, fields, over, retry_after: null });
  const own = { id: ID, status: 'confirmed', summary: TITLE };
  const insert: [ReturnType<typeof asked> | { kind: 'not_reachable' }, unknown][] = [
    [asked(200, own), { kind: 'created', event: own }],
    [asked(201, own), { kind: 'created', event: own }],
    [asked(200, { ...own, id: `dc${'2'.repeat(40)}` }), { kind: 'unknown' }],
    [asked(200, null), { kind: 'unknown' }],
    [asked(200, own, true), { kind: 'unknown' }],
    [asked(409, { error: { errors: [{ reason: 'duplicate' }] } }), { kind: 'exists' }],
    [asked(400, null), { kind: 'refused', reason: 'refused' }],
    [asked(403, { error: { errors: [{ reason: 'forbidden' }] } }), { kind: 'refused', reason: 'forbidden' }],
    [asked(403, { error: { errors: [{ reason: 'rateLimitExceeded' }] } }), { kind: 'refused', reason: 'rate_limited' }],
    [asked(403, { error: { errors: [{ reason: 'userRateLimitExceeded' }] } }), { kind: 'refused', reason: 'rate_limited' }],
    [asked(429, null), { kind: 'refused', reason: 'rate_limited' }],
    [asked(401, null), { kind: 'unknown' }],
    [asked(404, null), { kind: 'unknown' }],
    [asked(412, null), { kind: 'unknown' }],
    [asked(500, null), { kind: 'unknown' }],
    [asked(503, null), { kind: 'unknown' }],
    [{ kind: 'not_reachable' }, { kind: 'unknown' }],
  ];
  for (const [given, wanted] of insert) assert.deepEqual(insertAnswerOf(given, ID), wanted, JSON.stringify(given));
  const read: [ReturnType<typeof asked> | { kind: 'not_reachable' }, unknown][] = [
    [asked(200, own), { kind: 'found', calendar: 'primary', event: own }],
    [asked(200, { ...own, status: 'cancelled' }), { kind: 'missing' }],
    [asked(404, null), { kind: 'missing' }],
    [asked(410, null), { kind: 'missing' }],
    [asked(200, { ...own, id: `dc${'2'.repeat(40)}` }), { kind: 'unknown' }],
    [asked(200, null), { kind: 'unknown' }],
    [asked(200, own, true), { kind: 'unknown' }],
    [asked(401, null), { kind: 'unknown' }],
    [asked(403, null), { kind: 'unknown' }],
    [asked(429, null), { kind: 'unknown' }],
    [asked(500, null), { kind: 'unknown' }],
    [{ kind: 'not_reachable' }, { kind: 'unknown' }],
  ];
  for (const [given, wanted] of read) assert.deepEqual(readAnswerOf(given, ID), wanted, JSON.stringify(given));

  // Through the client: a redirect is not followed, an answer over the limit
  // is not read on, one that never comes stops at the wait, a reset is lost,
  // and a body that does not read is not an event.
  const answers: [() => Response | Promise<Response>, unknown][] = [
    [() => new Response(null, { status: 302, headers: { location: 'https://elsewhere.example/' } }), { kind: 'unknown' }],
    [() => new Response(JSON.stringify({ ...own, pad: 'x'.repeat(CALENDAR_ANSWER_LIMIT) }), { status: 200 }), { kind: 'unknown' }],
    [() => new Promise<Response>(() => undefined), { kind: 'unknown' }],
    [() => { throw new Error('reset'); }, { kind: 'unknown' }],
    [() => new Response('<html>', { status: 200 }), { kind: 'unknown' }],
  ];
  for (const [answer, wanted] of answers) {
    const sent: string[] = [];
    const client = googleCalendarClient(async (request) => (sent.push(request.url), answer()), 50);
    const side = googleCalendar(new SyntheticGrants(), client);
    assert.deepEqual(await side.provider.insert(target(), event(ID), { sendUpdates: 'none' }), wanted);
    assert.deepEqual(await side.provider.read(target()), { kind: 'unknown' });
    assert.deepEqual(sent, [`${PRIMARY_EVENTS}?sendUpdates=none`, `${PRIMARY_EVENTS}/${ID}`]);
  }
});

test('nothing is sent unless the selected account is still connected with its calendar grant, to its primary calendar, with no guests and no notifications', async () => {
  const cases: [string, (grants: SyntheticGrants) => void, Parameters<ReturnType<typeof googleCalendar>['provider']['insert']>, unknown][] = [
    ['an account with no calendar grant', () => undefined, [target({ account: OTHER }), event(ID), { sendUpdates: 'none' }], { kind: 'refused', reason: 'forbidden', sent: false }],
    ['a grant revoked in connections', (grants) => grants.granted.clear(), [target(), event(ID), { sendUpdates: 'none' }], { kind: 'refused', reason: 'forbidden', sent: false }],
    ['a renewal that grants Gmail only', (grants) => (grants.scopes = ['openid', 'email', GMAIL_MODIFY]), [target(), event(ID), { sendUpdates: 'none' }], { kind: 'refused', reason: 'forbidden', sent: false }],
    ['a renewal granting read-only events', (grants) => (grants.scopes = ['openid', 'email', `${CALENDAR_EVENTS_OWNED}.readonly`]), [target(), event(ID), { sendUpdates: 'none' }], { kind: 'refused', reason: 'forbidden', sent: false }],
    ['a disconnect or sign-in again landing after the renewal', (grants) => (grants.still = false), [target(), event(ID), { sendUpdates: 'none' }], { kind: 'refused', reason: 'forbidden', sent: false }],
    ['a check that cannot be made', (grants) => (grants.still = 'throws'), [target(), event(ID), { sendUpdates: 'none' }], { kind: 'refused', reason: 'refused', sent: false }],
    ['a sign-in that cannot be renewed now', (grants) => (grants.renewal = 'not_reachable'), [target(), event(ID), { sendUpdates: 'none' }], { kind: 'refused', reason: 'refused', sent: false }],
    ['another calendar', () => undefined, [target({ calendar: 'team@group.calendar.google.com' }), event(ID), { sendUpdates: 'none' }], { kind: 'refused', reason: 'refused', sent: false }],
    ['an event ID that is not the target', () => undefined, [target({ event: `dc${'3'.repeat(40)}` }), event(ID), { sendUpdates: 'none' }], { kind: 'refused', reason: 'refused', sent: false }],
    ['an event ID not of Google\'s form', () => undefined, [target({ event: 'DC/../x' }), event('DC/../x'), { sendUpdates: 'none' }], { kind: 'refused', reason: 'refused', sent: false }],
    ['a guest', () => undefined, [target(), { ...event(ID), attendees: [{ email: 'guest@example.test' }] as unknown as [] }, { sendUpdates: 'none' }], { kind: 'refused', reason: 'refused', sent: false }],
    ['notifications', () => undefined, [target(), event(ID), { sendUpdates: 'all' as 'none' }], { kind: 'refused', reason: 'refused', sent: false }],
  ];
  for (const [what, set, args, wanted] of cases) {
    const calendar = new SyntheticCalendar();
    const grants = new SyntheticGrants();
    set(grants);
    const side = googleCalendar(grants, googleCalendarClient(calendar.send));
    assert.deepEqual(await side.provider.insert(...args), wanted, what);
    // The read Effects makes right after says nothing was sent, and asks
    // Google nothing: it is not Google's word that the event is not there.
    assert.deepEqual(await side.provider.read(args[0]), { kind: 'missing', sent: false }, what);
    assert.equal(calendar.sent.length, 0, what);
    // A read on its own, with no grant, asks nothing and is never missing.
    if (!['another calendar', 'an event ID that is not the target', 'an event ID not of Google\'s form', 'a guest', 'notifications'].includes(what)) {
      assert.deepEqual(await googleCalendar(grants, googleCalendarClient(calendar.send)).provider.read(args[0]), { kind: 'unknown' }, what);
      assert.equal(calendar.sent.length, 0, what);
    }
  }

  // The account is checked again before every request, the read included.
  const calendar = new SyntheticCalendar();
  const grants = new SyntheticGrants();
  const side = googleCalendar(grants, googleCalendarClient(calendar.send));
  assert.equal((await side.provider.insert(target(), event(ID), { sendUpdates: 'none' })).kind, 'created');
  grants.still = false;
  assert.deepEqual(await side.provider.read(target()), { kind: 'unknown' });
  assert.deepEqual([calendar.sent.length, grants.renewals], [1, [ACCOUNT, ACCOUNT]]);
});

// Through the Effects claim, on a test install's database.

let install: Install;
let store: Store;
let calendar: SyntheticCalendar;
let grants: SyntheticGrants;
const now = new Date('2027-03-01T15:00:00.000Z');
const matters = new Set<string>();
const answers: Answer[] = [];

before(async () => {
  install = await startInstall();
  store = await openStore((await install.database()) as unknown as D1Database, [storeTables, operationsTables, effectsTables]);
});

after(async () => {
  await install?.close();
});

beforeEach(() => {
  calendar = new SyntheticCalendar();
  grants = new SyntheticGrants();
  answers.length = 0;
});

// Each call is one request: as an entry does, it builds the calendar side
// afresh from the grants, here with a short wait, and opens the door with it.
async function run(caller: Caller, name: string, input: Record<string, unknown> = {}): Promise<Answer> {
  const side = googleCalendar(grants, googleCalendarClient(calendar.send, 200));
  const door = openDoor({
    store, now: () => now, operations: calendarOperations,
    work: calendarWork(store, {
      ...side,
      matters: { matter: async (id: string) => (matters.has(id) ? { id } : undefined), stillMatter: () => stillTrue('SELECT 1', []) },
    }),
  });
  const { answer } = await door.run(caller, name, input);
  answers.push(answer);
  return answer;
}

const requestId = () => `req-${crypto.randomUUID()}`;

async function propose(extra: Record<string, unknown> = {}): Promise<string> {
  const matter = `m${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`;
  matters.add(matter);
  const answer = await run(preparer, 'event_propose', {
    request_id: requestId(), matter, account: ACCOUNT, calendar: 'primary', title: TITLE,
    start: '2027-03-10T09:00', end: '2027-03-10T10:00', time_zone: 'America/New_York', place: PLACE, ...extra,
  });
  assert.equal(answer.result, 'proposed', answer.description);
  return String(answer.proposal);
}

const add = (proposal: string, request_id = requestId()) => run(owner, 'event_add', { request_id, proposal, version: 1 });
const status = (proposal: string) => run(owner, 'event_status', { proposal });

// After an add, every later confirm and check asks the calendar nothing new
// to write: the claim is the one write.
async function noSecondInsert(proposal: string, wanted: string): Promise<void> {
  const posts = calendar.posts().length;
  for (const answer of [await add(proposal), await status(proposal), await status(proposal)]) {
    assert.equal(answer.result, wanted, answer.description);
  }
  assert.equal(calendar.posts().length, posts);
}

async function rows(): Promise<string> {
  return JSON.stringify([
    await store.rows('SELECT * FROM effects_calendar_proposals'),
    await store.rows('SELECT * FROM effects_calendar_claims'),
  ]);
}

test('a verified add writes once to the primary calendar and keeps the title, place, clock and time zone', async () => {
  const proposal = await propose();
  const added = await add(proposal);
  const id = await eventIdOf(proposal);
  assert.deepEqual([added.result, added.via, added.calendar, added.event, added.account], ['added', 'response', 'primary', id, ACCOUNT], added.description);
  assert.deepEqual([calendar.posts().length, calendar.gets().length], [1, 0]);
  assert.deepEqual(JSON.parse(calendar.posts()[0]!.body!), {
    id, summary: TITLE, location: PLACE,
    start: { dateTime: '2027-03-10T09:00:00-05:00', timeZone: 'America/New_York' },
    end: { dateTime: '2027-03-10T10:00:00-05:00', timeZone: 'America/New_York' }, attendees: [],
  });
  assert.equal(calendar.posts()[0]!.url, `${PRIMARY_EVENTS}?sendUpdates=none`);
  await noSecondInsert(proposal, 'added');

  // A time zone across a clock change is kept as chosen.
  const summer = await propose({ start: '2027-07-01T09:00', end: '2027-07-01T09:30', time_zone: 'Europe/London' });
  assert.equal((await add(summer)).result, 'added');
  assert.deepEqual(JSON.parse(calendar.posts()[1]!.body!).start, { dateTime: '2027-07-01T09:00:00+01:00', timeZone: 'Europe/London' });

  // No sign-in reaches an answer or a row, and no guest was ever sent.
  assert.doesNotMatch(JSON.stringify(answers) + (await rows()), /SignInMarker|ya29|owner-marker/);
  assert.ok(calendar.posts().every((post) => JSON.parse(post.body!).attendees.length === 0));
});

test('an answer lost after the insert landed is read back by its ID and added once; one lost before it landed stays unresolved and is only read again', async () => {
  for (const mode of ['lose_after_apply', 'fail_after_apply', 'hang'] as const) {
    const proposal = await propose();
    calendar.mode = mode;
    if (mode === 'hang') {
      // The insert lands, then its answer never comes.
      const send = calendar.send;
      calendar.send = async (request) => {
        if (request.method !== 'POST') return send(request);
        calendar.mode = 'apply';
        await send(request.clone());
        calendar.sent.pop();
        calendar.sent.push({ url: request.url, method: 'POST', redirect: request.redirect, headers: Object.fromEntries(request.headers), body: null });
        return new Promise<Response>(() => undefined);
      };
    }
    const added = await add(proposal);
    assert.deepEqual([added.result, added.via], ['added', 'readback'], `${mode}: ${added.description}`);
    assert.deepEqual([calendar.posts().length, calendar.gets().length], [1, 1], mode);
    await noSecondInsert(proposal, 'added');
    calendar = new SyntheticCalendar();
  }

  for (const mode of ['lose_before_apply', 'fail_before_apply'] as const) {
    const proposal = await propose();
    calendar.mode = mode;
    const unresolved = await add(proposal);
    assert.deepEqual([unresolved.result, unresolved.readback], ['add_unknown', 'missing'], `${mode}: ${unresolved.description}`);
    // Checks only read: no second insert after a lost answer, ever.
    await noSecondInsert(proposal, 'add_unknown');
    assert.deepEqual([calendar.posts().length, calendar.gets().length], [1, 4], mode);
    assert.equal(calendar.events.size, 0, mode);
    calendar = new SyntheticCalendar();
  }
});

test('a known refusal read back as missing lets the claim go; a 409 at the ID is read back: its own event is added, another is a conflict', async () => {
  for (const [mode, reason] of [['forbid', 'forbidden'], ['rate', 'rate_limited'], ['bad', 'refused']] as const) {
    const proposal = await propose();
    calendar.mode = mode;
    const refused = await add(proposal);
    assert.deepEqual([refused.result, refused.reason], ['refused', reason], refused.description);
    assert.deepEqual([calendar.posts().length, calendar.gets().length], [1, 1], mode);
    // The proposal waits again, and the owner's next Add writes it.
    assert.equal((await status(proposal)).result, 'pending');
    assert.equal((await add(proposal)).result, 'added');
    assert.equal(calendar.posts().length, 2);
    calendar = new SyntheticCalendar();
  }

  // The same ID already holds this very event: a 409 read back as a match.
  const proposal = await propose();
  const id = await eventIdOf(proposal);
  calendar.events.set(`${ACCOUNT}/${id}`, calendar.stored(JSON.parse(JSON.stringify({ id, summary: TITLE, location: PLACE,
    start: { dateTime: '2027-03-10T09:00:00-05:00', timeZone: 'America/New_York' }, end: { dateTime: '2027-03-10T10:00:00-05:00', timeZone: 'America/New_York' } }))));
  const already = await add(proposal);
  assert.deepEqual([already.result, already.via], ['added', 'readback'], already.description);
  await noSecondInsert(proposal, 'added');

  // Someone else's event at the ID: a conflict, never added or written again,
  // and the event there is left as it was.
  const taken = await propose();
  calendar.mode = 'someone_else';
  const before = calendar.posts().length;
  const conflict = await add(taken);
  assert.equal(conflict.result, 'conflict', conflict.description);
  const theirs = structuredClone(calendar.events.get(`${ACCOUNT}/${await eventIdOf(taken)}`));
  await noSecondInsert(taken, 'conflict');
  assert.equal(calendar.posts().length, before + 1);
  assert.deepEqual(calendar.events.get(`${ACCOUNT}/${await eventIdOf(taken)}`), theirs);
});

test('a readback that is missing, unreadable, cancelled or a different event never adds; only a match does', async () => {
  // Lost, then the read fails: unresolved, unreadable. A later check that
  // reads the event adds it, with no second insert.
  const proposal = await propose();
  calendar.mode = 'lose_after_apply';
  calendar.readMode = 'fail';
  const unreadable = await add(proposal);
  assert.deepEqual([unreadable.result, unreadable.readback], ['add_unknown', 'unreadable'], unreadable.description);
  calendar.readMode = 'answer';
  const later = await status(proposal);
  assert.deepEqual([later.result, later.via], ['added', 'readback'], later.description);
  assert.equal(calendar.posts().length, 1);

  // Lost, and the event reads as cancelled: missing, never added.
  const cancelled = await propose();
  calendar.mode = 'lose_after_apply';
  calendar.readMode = 'cancel';
  const gone = await add(cancelled);
  assert.deepEqual([gone.result, gone.readback], ['add_unknown', 'missing'], gone.description);
  await noSecondInsert(cancelled, 'add_unknown');
  calendar.readMode = 'answer';

  // Lost, and a different event is read at the ID: a conflict.
  const changed = await propose();
  calendar.mode = 'lose_after_change';
  const posts = calendar.posts().length;
  const different = await add(changed);
  assert.equal(different.result, 'conflict', different.description);
  await noSecondInsert(changed, 'conflict');
  assert.equal(calendar.posts().length, posts + 1);
});

test('a grant revoked after the claim lands sends nothing, and the add is a plain refusal the owner can try again', async () => {
  const proposal = await propose();
  // The account was granted when the claim landed, and the renewal just after
  // says Google no longer grants the calendar.
  grants.scopes = ['openid', 'email', GMAIL_MODIFY];
  const refused = await add(proposal);
  assert.deepEqual([refused.result, refused.reason], ['refused', 'forbidden'], refused.description);
  assert.equal(calendar.sent.length, 0);
  assert.equal((await status(proposal)).result, 'pending');

  // Disconnected meanwhile: the same.
  grants.scopes.push(CALENDAR_EVENTS_OWNED);
  grants.still = false;
  assert.deepEqual((await add(proposal)).reason, 'forbidden');
  assert.equal(calendar.sent.length, 0);

  // Granted again: the owner's Add writes it once.
  grants.still = true;
  assert.equal((await add(proposal)).result, 'added');
  assert.equal(calendar.posts().length, 1);

  // With no grant at all, Effects offers no account: nothing is proposed.
  grants.granted.clear();
  const matter = `m${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`;
  matters.add(matter);
  const none = await run(preparer, 'event_propose', {
    request_id: requestId(), matter, account: ACCOUNT, calendar: 'primary', title: TITLE,
    start: '2027-03-10T09:00', end: '2027-03-10T10:00', time_zone: 'America/New_York',
  });
  assert.equal(none.result, 'calendar_unavailable', none.description);
  assert.equal(calendar.posts().length, 1);
});
