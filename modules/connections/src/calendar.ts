// The owner's primary Google Calendar, for the one write Effects makes after
// the owner's Add: one `events.insert` with the event's own stable ID and no
// notifications, and one `events.get` of that ID to verify it. Nothing here
// lists, changes or removes an event, and nothing reaches another calendar.
//
// The short-lived sign-in stays inside this file for the length of one
// request, as Gmail's does in `openMailbox`: Effects, Host, the command line
// and an agent hand in an account ID and an event and get back what the
// calendar said, never a sign-in and never a way to name another account.
//
// Before each request the account is checked again: its owner's calendar
// grant still recorded at the version it was renewed from, its account not
// disconnected, and Google's renewal still granting the calendar permission.
// A revocation, a narrowed grant, a disconnect or a calendar grant made again
// that lands first stops the request before anything is sent. The calendar
// grant is the owner's own, kept apart from the mailbox's sign-in: a Gmail
// sign-in never carries it, and signing the mailbox in again leaves it be.
//
// What Google's answers mean, from its pages:
// - https://developers.google.com/workspace/calendar/api/v3/reference/events/insert
// - https://developers.google.com/workspace/calendar/api/v3/reference/events/get
// - https://developers.google.com/workspace/calendar/api/guides/errors
// These are mock-tested only. The separately authorized provider check
// qualifies Google's actual answers.
import type { Write } from '../../../contracts/operation.ts';
import { stillTrue } from '../../store/src/store.ts';
import { REQUEST_WAIT_MS, onGoogle, waitOf } from './google.ts';
import type { Send } from './google.ts';

// The one permission the calendar needs, separate from Gmail's: Google's page
// on Calendar's permissions says of it "See, create, change, and delete events
// on Google calendars you own". This file uses two of those, an insert and a
// read by ID, on the primary calendar only. A Gmail sign-in never carries it:
// only the owner's explicit calendar grant asks for it.
export const CALENDAR_EVENTS_OWNED = 'https://www.googleapis.com/auth/calendar.events.owned';

// The primary calendar's events, fixed in code: the one address requests go to.
export const PRIMARY_EVENTS = 'https://www.googleapis.com/calendar/v3/calendars/primary/events';
const PRIMARY = 'primary';

// The most of an answer read: one event is far smaller (a proposal).
export const CALENDAR_ANSWER_LIMIT = 65_536;

// An event ID as Google takes one: the letters a to v and digits, 5 to 1024 of
// them. The stable ID Effects makes is `dc` and 40 hexadecimal digits.
const EVENT_ID = /^[a-v0-9]{5,1024}$/;

// What the adapter is handed in, as Effects defines it in
// modules/effects/src/calendar.ts. Written again here so connections needs
// nothing of effects; the test checks the two agree.
export type CalendarTime = { dateTime: string; timeZone: string };
export type CalendarEvent = { id: string; summary: string; location?: string; start: CalendarTime; end: CalendarTime; attendees: [] };
export type CalendarTarget = { account: string; calendar: string; event: string };
// `sent: false` marks an answer this adapter gave without asking Google:
// a refusal made before anything was sent, and the read of that same event
// right after it. It says nothing was sent, not that Google said the event is
// not there. Effects does not read it yet, so the read keeps answering missing
// as before, which lets the claim go as a plain refusal.
export type CalendarInsertAnswer =
  | { kind: 'created'; event: unknown }
  | { kind: 'refused'; reason: 'refused' | 'forbidden' | 'rate_limited'; sent?: false }
  | { kind: 'exists' }
  | { kind: 'unknown' };
export type CalendarReadAnswer = { kind: 'found'; calendar: string; event: unknown } | { kind: 'missing'; sent?: false } | { kind: 'unknown' };
export type CalendarSide = {
  provider: {
    insert(target: CalendarTarget, event: CalendarEvent, options: { sendUpdates: 'none' }): Promise<CalendarInsertAnswer>;
    read(target: CalendarTarget): Promise<CalendarReadAnswer>;
  };
  accounts(): Promise<{ ids: readonly string[]; check(account: string): Write }>;
};

// What connections gives this file for one account. `ready` is one renewal:
// the short-lived sign-in, the permissions Google's renewal answer says it
// grants, and `stillGranted`, one query, true only while the account is still
// connected at the sign-in this renewal came from with its calendar grant
// still recorded. Anything else is `unavailable`, with why: no calendar grant
// for this account, or a sign-in that could not be used now.
export type CalendarSignIn =
  | { kind: 'ready'; bearer: string; granted: readonly string[]; stillGranted(): Promise<boolean> }
  | { kind: 'unavailable'; why: 'not_granted' | 'not_reachable' };

// The calendar grant, as connections keeps it. `accounts` lists the connected
// accounts whose owner granted the calendar permission, with a guard of the
// same condition for a landing. `signIn` renews one of them.
export type CalendarGrants = {
  accounts(): Promise<{ ids: readonly string[]; check(account: string): Write }>;
  signIn(account: string): Promise<CalendarSignIn>;
};

// What an install whose owner has granted no calendar has, a Gmail-only
// install included: no account, and no sign-in. The guard never holds.
export const noCalendarGrant: CalendarGrants = {
  accounts: async () => ({ ids: [], check: () => stillTrue('SELECT 1 WHERE 0', []) }),
  signIn: async () => ({ kind: 'unavailable', why: 'not_granted' }),
};

// What one request came to. `answer` is Google's status and the answer's
// fields when they read as one JSON object; `over` an answer over the limit,
// of which nothing is parsed. Anything else is `not_reachable`: nothing came
// back in time, the request could not be made, or Google asked to be sent
// elsewhere, which is never followed.
export type CalendarAsked =
  | { kind: 'answer'; status: number; fields: Record<string, unknown> | null; over: boolean; retry_after: number | null }
  | { kind: 'not_reachable' };

// The two requests, each to the primary calendar only.
export type CalendarClient = {
  insert(bearer: string, event: CalendarEvent): Promise<CalendarAsked>;
  get(bearer: string, id: string): Promise<CalendarAsked>;
};

function isFields(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// The address of each request, or null when it would be anywhere else.
export function calendarAddress(request: { call: 'insert' } | { call: 'get'; id: string }): URL | null {
  if (request.call === 'insert') {
    const url = onGoogle(PRIMARY_EVENTS, [PRIMARY_EVENTS]);
    if (url === null) return null;
    // Nobody is told: Google's page says `none` sends no notification.
    url.search = new URLSearchParams({ sendUpdates: 'none' }).toString();
    return url;
  }
  return EVENT_ID.test(request.id) ? onGoogle(`${PRIMARY_EVENTS}/${request.id}`, [`${PRIMARY_EVENTS}/${request.id}`]) : null;
}

// The body of an insert: the event's own fields and nothing else, so no
// guest, reminder, conference or attachment can be added by what is handed
// in. Null when the event is not of its form.
export function insertBody(event: CalendarEvent): string | null {
  const time = (value: unknown): CalendarTime | null =>
    isFields(value) && typeof value.dateTime === 'string' && typeof value.timeZone === 'string' ? { dateTime: value.dateTime, timeZone: value.timeZone } : null;
  const start = time(event.start);
  const end = time(event.end);
  if (!EVENT_ID.test(event.id) || typeof event.summary !== 'string' || start === null || end === null) return null;
  if (event.location !== undefined && typeof event.location !== 'string') return null;
  if (!Array.isArray(event.attendees) || event.attendees.length !== 0) return null;
  return JSON.stringify({
    id: event.id,
    summary: event.summary,
    ...(event.location === undefined ? {} : { location: event.location }),
    start,
    end,
    attendees: [],
  });
}

// Reads an answer's body up to the limit, and no further.
async function readCapped(response: Response, limit: number): Promise<string | null> {
  if (response.body === null) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let received = 0;
  let text = '';
  let done = false;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) {
        done = true;
        return text + decoder.decode();
      }
      received += chunk.value.byteLength;
      if (received > limit) return null;
      text += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    if (!done) void reader.cancel().catch(() => undefined);
  }
}

// Sends one request and reads its answer, within the wait. A redirect is
// never followed, so nothing is sent to another address and the sign-in is
// attached to none.
async function askCalendar(send: Send, waitMs: number, address: URL, init: { method: 'POST' | 'GET'; headers: Record<string, string>; body?: string }): Promise<CalendarAsked> {
  const signal = AbortSignal.timeout(waitMs);
  const ranOut = new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(new Error('The wait ran out.')), { once: true }));
  ranOut.catch(() => undefined);
  try {
    const response = await Promise.race([send(new Request(address.href, { ...init, redirect: 'manual', signal })), ranOut]);
    if (response.status >= 300 && response.status < 400) {
      void response.body?.cancel().catch(() => undefined);
      return { kind: 'not_reachable' };
    }
    const text = await Promise.race([readCapped(response, CALENDAR_ANSWER_LIMIT), ranOut]);
    if (signal.aborted) return { kind: 'not_reachable' };
    let fields: unknown = null;
    try {
      fields = text === null || text === '' ? null : JSON.parse(text);
    } catch {
      fields = null;
    }
    return { kind: 'answer', status: response.status, fields: isFields(fields) ? fields : null, over: text === null, retry_after: waitOf(response.headers.get('retry-after')) };
  } catch {
    return { kind: 'not_reachable' };
  }
}

// The real client. Its way of sending is an argument with no default: only
// an entry file that names this calendar hands it the runtime's own fetch.
export function googleCalendarClient(send: Send, waitMs: number = REQUEST_WAIT_MS): CalendarClient {
  return {
    async insert(bearer, event) {
      const address = calendarAddress({ call: 'insert' });
      const body = insertBody(event);
      if (address === null || body === null) return { kind: 'not_reachable' };
      return askCalendar(send, waitMs, address, { method: 'POST', headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' }, body });
    },
    async get(bearer, id) {
      const address = calendarAddress({ call: 'get', id });
      if (address === null) return { kind: 'not_reachable' };
      return askCalendar(send, waitMs, address, { method: 'GET', headers: { authorization: `Bearer ${bearer}` } });
    },
  };
}

// Of an event Google gave back, only what the readback compares is handed on:
// its ID, status, title, place, start and end with their time zones, and how
// many guests it has, never who they are. Nothing else of the answer goes on.
export function eventOf(fields: Record<string, unknown>): Record<string, unknown> {
  const time = (value: unknown) => {
    if (!isFields(value)) return undefined;
    return {
      ...(typeof value.dateTime === 'string' ? { dateTime: value.dateTime } : {}),
      ...(typeof value.date === 'string' ? { date: value.date } : {}),
      ...(typeof value.timeZone === 'string' ? { timeZone: value.timeZone } : {}),
    };
  };
  const out: Record<string, unknown> = {};
  for (const key of ['id', 'status', 'summary', 'location'] as const) {
    if (typeof fields[key] === 'string') out[key] = fields[key];
  }
  for (const key of ['start', 'end'] as const) {
    const at = time(fields[key]);
    if (at !== undefined) out[key] = at;
  }
  if (fields.attendees !== undefined) {
    out.attendees = Array.isArray(fields.attendees) ? fields.attendees.map(() => ({})) : [{}];
  }
  return out;
}

// Gmail's and Calendar's reasons for a limit, as their pages on errors list them.
const RATE_REASONS = new Set(['rateLimitExceeded', 'userRateLimitExceeded', 'quotaExceeded']);

function reasonsOf(fields: Record<string, unknown> | null): string[] {
  const error = fields?.error;
  if (!isFields(error) || !Array.isArray(error.errors)) return [];
  return error.errors.flatMap((entry) => (isFields(entry) && typeof entry.reason === 'string' ? [entry.reason] : []));
}

// What an insert's answer means. A created event is one whole event body; a
// 409 is the ID already taken; a plain 400, 403 or 429 is a stated refusal,
// which Effects still reads back. Anything else is unknown: no answer in
// time, a redirect, an answer over the limit or not readable, a 401, a
// failure on Google's side. A 2xx whose body is not the event is unknown too:
// the event may be there, so it is read back.
export function insertAnswerOf(asked: CalendarAsked, id: string): CalendarInsertAnswer {
  if (asked.kind !== 'answer' || asked.over) return { kind: 'unknown' };
  if (asked.status >= 200 && asked.status < 300) {
    return asked.fields !== null && asked.fields.id === id ? { kind: 'created', event: eventOf(asked.fields) } : { kind: 'unknown' };
  }
  if (asked.status === 409) return { kind: 'exists' };
  if (asked.status === 429 || (asked.status === 403 && reasonsOf(asked.fields).some((reason) => RATE_REASONS.has(reason)))) {
    return { kind: 'refused', reason: 'rate_limited' };
  }
  if (asked.status === 403) return { kind: 'refused', reason: 'forbidden' };
  if (asked.status === 400) return { kind: 'refused', reason: 'refused' };
  return { kind: 'unknown' };
}

// What a read's answer means. An event body with this ID is found, on the
// primary calendar, the only one read. A 404 or 410, or the event cancelled,
// is missing. Anything else is unknown: never missing, so an add is never let
// go on a read that could not be made.
export function readAnswerOf(asked: CalendarAsked, id: string): CalendarReadAnswer {
  if (asked.kind !== 'answer' || asked.over) return { kind: 'unknown' };
  if (asked.status === 404 || asked.status === 410) return { kind: 'missing' };
  if (asked.status !== 200 || asked.fields === null || asked.fields.id !== id) return { kind: 'unknown' };
  if (asked.fields.status === 'cancelled') return { kind: 'missing' };
  return { kind: 'found', calendar: PRIMARY, event: eventOf(asked.fields) };
}

// The calendar side the program is handed: the owner's granted accounts, and
// the provider that writes to their primary calendar only.
//
// An insert this adapter refused before sending anything (no grant, no
// usable sign-in, or a target or event not of its form) answers with
// `sent: false`, and is remembered for the life of this adapter, which is one
// request's. The read Effects makes right after it answers missing with
// `sent: false` too, without asking Google: nothing was sent for that event by
// this attempt, and Effects lets the claim go as a plain refusal instead of
// leaving it unresolved. It is never Google's word on what the calendar holds.
// Any later send for that event forgets it. When Effects releases a refusal
// marked `sent: false` without a read, this remembered read can go.
export function googleCalendar(grants: CalendarGrants, client: CalendarClient): CalendarSide {
  const unsent = new Set<string>();
  const keyOf = (target: CalendarTarget) => `${target.account}/${target.calendar}/${target.event}`;

  // One renewal, and every check, before a request is sent.
  async function signedIn(account: string): Promise<{ bearer: string } | { why: 'forbidden' | 'refused' }> {
    let signIn: CalendarSignIn;
    try {
      signIn = await grants.signIn(account);
    } catch {
      return { why: 'refused' };
    }
    if (signIn.kind !== 'ready') return { why: signIn.why === 'not_granted' ? 'forbidden' : 'refused' };
    if (!signIn.granted.includes(CALENDAR_EVENTS_OWNED)) return { why: 'forbidden' };
    let still = false;
    try {
      still = await signIn.stillGranted();
    } catch {
      return { why: 'refused' };
    }
    return still ? { bearer: signIn.bearer } : { why: 'forbidden' };
  }

  return {
    accounts: () => grants.accounts(),
    provider: {
      async insert(target, event, options) {
        const key = keyOf(target);
        if (target.calendar !== PRIMARY || target.event !== event.id || options?.sendUpdates !== 'none' || insertBody(event) === null) {
          unsent.add(key);
          return { kind: 'refused', reason: 'refused', sent: false };
        }
        const ready = await signedIn(target.account);
        if (!('bearer' in ready)) {
          unsent.add(key);
          return { kind: 'refused', reason: ready.why, sent: false };
        }
        unsent.delete(key);
        return insertAnswerOf(await client.insert(ready.bearer, event), event.id);
      },
      async read(target) {
        if (unsent.has(keyOf(target))) return { kind: 'missing', sent: false };
        if (target.calendar !== PRIMARY || !EVENT_ID.test(target.event)) return { kind: 'unknown' };
        const ready = await signedIn(target.account);
        if (!('bearer' in ready)) return { kind: 'unknown' };
        return readAnswerOf(await client.get(ready.bearer, target.event), target.event);
      },
    },
  };
}
