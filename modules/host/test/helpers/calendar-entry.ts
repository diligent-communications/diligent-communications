// A test-only entry file for the Brief-to-Calendar flow: the same program,
// with the real Gmail reader, the pretend Google and its page on the install
// itself, and the real calendar adapter over the owner's real calendar grants,
// as the real entry composes it. The one thing no other entry has is the way
// the adapter sends: a pretend Google Calendar, answering its two HTTP
// requests, named here and nowhere else. The pretend Gmail holds the pretend
// mailbox's mail for the work and home pretend accounts, as the pretend entry
// beside the connections tests does, so a pretend agent can sort it into the
// Brief.
//
// The pretend calendar keeps its events in this entry's memory, by the Google
// account the short-lived sign-in names, keeps every request and its answer
// with the sign-in itself left out, can lose an answer, and can already hold
// another event at the ID an add claims, so a check can see exactly what was
// sent and how many inserts and reads there were. Its two test addresses,
// under `/__test/calendar`, exist on this entry alone. A calendar is written
// only for an account whose owner granted its calendar on the pretend Google
// page, checked again when the claim lands, as on the real entry.
//
// The real entry is modules/host/src/worker.ts, which the settings file at the
// root names. Nothing a running install can be given swaps one entry for the
// other.
import { RETURN_PATH } from '../../src/addresses.ts';
import { program } from '../../src/worker.ts';
import type { CalendarFor } from '../../src/parts.ts';
import { gmailReader } from '../../../sources/src/reader.ts';
import { HOME, MAILS, WORK, bodyOf, senderOf, subjectOf } from '../../../sources/test/helpers/pretend-mails.ts';
import { googleCalendar, googleCalendarClient } from '../../../connections/src/calendar.ts';
import { pretendGmail } from '../../../connections/test/helpers/pretend-gmail.ts';
import type { PretendMailbox } from '../../../connections/test/helpers/pretend-gmail.ts';
import { PRETEND_ACCOUNTS, PRETEND_PAGE, pretendGoogle, pretendLastingScope, pretendPage } from '../../../connections/test/helpers/pretend-google.ts';
import type { Behaviour } from '../../../connections/test/helpers/pretend-google.ts';

// What the next insert does: lands and answers; lands and its answer is lost
// on the way back; lands, its answer is lost and the read just after it
// cannot be made either, so the add is left unresolved until a later check;
// is lost before it lands, so every read finds nothing; finds a different
// event already at the ID, put there by someone else, and is refused as taken;
// lands and answers created, but with a title that differs from what was
// sent, as a calendar that changes an event on its way in would, with the read
// just after it made or, in the second, not made; or is refused with a 403.
type InsertMode = 'apply' | 'lose_after_apply' | 'lose_answer_and_read' | 'lose_before_apply' | 'another_event_at_id' | 'created_changed' | 'created_changed_unreadable' | 'forbid';
const MODES: readonly InsertMode[] = ['apply', 'lose_after_apply', 'lose_answer_and_read', 'lose_before_apply', 'another_event_at_id', 'created_changed', 'created_changed_unreadable', 'forbid'];

// What Google answers the next renewal of a calendar grant: as granted; the
// grant revoked; or narrowed, naming the permissions without the calendar's.
type Renewal = 'answer' | 'revoke' | 'narrow';
const RENEWALS: readonly Renewal[] = ['answer', 'revoke', 'narrow'];

// The entry exports only its handler: the runtime takes every export as one.
const CALENDAR_TEST_PATH = '/__test/calendar';
const EVENTS_PATH = '/calendar/v3/calendars/primary/events';
const CALENDAR_EVENTS_OWNED = 'https://www.googleapis.com/auth/calendar.events.owned';

type Asked = {
  method: string;
  url: string;
  // The short-lived sign-in is never kept: only the Google account it names.
  authorization: string;
  subject: string | null;
  body: Record<string, unknown> | null;
  answer: { status: number; body: unknown } | 'lost';
};

// The pretend Google Calendar, as the adapter's way of sending reaches it.
class PretendCalendar {
  events = new Map<string, Record<string, unknown>>();
  requests: Asked[] = [];
  mode: InsertMode = 'apply';
  renewal: Renewal = 'answer';
  renewals = { answered: 0, revoked: 0, narrowed: 0 };
  // Reads still to answer with nothing usable.
  unreadable = 0;

  send = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const subject = /^Bearer pretend-short\.([0-9]+)\./.exec(request.headers.get('authorization') ?? '')?.[1] ?? null;
    const text = request.method === 'POST' ? await request.text() : '';
    const asked: Asked = {
      method: request.method,
      url: request.url,
      authorization: subject === null ? '(none)' : 'Bearer (a short-lived sign-in, not kept)',
      subject,
      body: text === '' ? null : (JSON.parse(text) as Record<string, unknown>),
      answer: 'lost',
    };
    this.requests.push(asked);
    const answer = (status: number, body: unknown): Response => {
      asked.answer = { status, body: structuredClone(body) };
      return Response.json(body, { status });
    };
    if (subject === null) return answer(401, { error: { code: 401, message: 'Invalid Credentials', errors: [{ reason: 'authError' }] } });
    if (request.method === 'POST' && url.pathname === EVENTS_PATH) {
      const event = asked.body!;
      const key = `${subject}/primary/${String(event.id)}`;
      // Each mode holds for one insert: the next one lands and answers again.
      const mode = this.mode;
      this.mode = 'apply';
      // Google gives times back in its own form: here, as UTC. It keeps no
      // reminders of its own on the event, so the calendar's own apply.
      const utc = (time: unknown) => {
        const { dateTime, timeZone } = time as { dateTime: string; timeZone: string };
        return { dateTime: new Date(dateTime).toISOString(), timeZone };
      };
      if (mode === 'another_event_at_id' && !this.events.has(key)) {
        this.events.set(key, { kind: 'calendar#event', status: 'confirmed', id: event.id, summary: 'Someone else\'s event',
          start: utc(event.start), end: utc(event.end), attendees: [], reminders: { useDefault: true } });
      }
      if (this.events.has(key)) return answer(409, { error: { code: 409, message: 'The requested identifier already exists.', errors: [{ reason: 'duplicate' }] } });
      if (mode === 'lose_before_apply') throw new Error('connection reset');
      if (mode === 'forbid') return answer(403, { error: { code: 403, message: 'Forbidden', errors: [{ reason: 'forbidden' }] } });
      const changed = mode === 'created_changed' || mode === 'created_changed_unreadable';
      const stored = { kind: 'calendar#event', status: 'confirmed', id: event.id, summary: changed ? `${String(event.summary)} (changed by the calendar)` : event.summary,
        ...(event.location === undefined ? {} : { location: event.location }),
        start: utc(event.start), end: utc(event.end), attendees: [], reminders: { useDefault: true } };
      this.events.set(key, stored);
      if (mode === 'lose_answer_and_read' || mode === 'created_changed_unreadable') this.unreadable = 1;
      if (mode === 'lose_after_apply' || mode === 'lose_answer_and_read') throw new Error('connection reset');
      return answer(200, stored);
    }
    const id = /^\/calendar\/v3\/calendars\/primary\/events\/([a-v0-9]+)$/.exec(url.pathname)?.[1];
    if (request.method === 'GET' && id !== undefined) {
      if (this.unreadable > 0) {
        this.unreadable -= 1;
        return answer(500, { error: { code: 500, message: 'Backend Error' } });
      }
      const found = this.events.get(`${subject}/primary/${id}`);
      return found === undefined ? answer(404, { error: { code: 404, message: 'Not Found', errors: [{ reason: 'notFound' }] } }) : answer(200, found);
    }
    return answer(404, { error: { code: 404, message: 'Not Found' } });
  };

  // How Google answers a renewal of a lasting sign-in: as asked for the next
  // renewal of a calendar grant, and as usual for everything else.
  behave = (form: Readonly<Record<string, string>>): Behaviour => {
    if (form.grant_type !== 'refresh_token' || !(pretendLastingScope(form.refresh_token ?? '') ?? '').split(' ').includes(CALENDAR_EVENTS_OWNED)) return 'answer';
    const renewal = this.renewal;
    this.renewal = 'answer';
    if (renewal === 'revoke') {
      this.renewals.revoked += 1;
      return 'reject';
    }
    if (renewal === 'narrow') {
      this.renewals.narrowed += 1;
      const sub = (form.refresh_token ?? '').split('.')[1] ?? '';
      return { fields: { access_token: `pretend-short.${sub}.narrowed`, token_type: 'Bearer', expires_in: 3599, scope: 'openid email https://www.googleapis.com/auth/gmail.modify' } };
    }
    this.renewals.answered += 1;
    return 'answer';
  };

  seen() {
    const inserts = this.requests.filter((one) => one.method === 'POST');
    return {
      mode: this.mode,
      renewal: this.renewal,
      unreadable: this.unreadable,
      counters: { inserts: inserts.length, reads: this.requests.length - inserts.length, renewals: this.renewals },
      reads: this.requests.length - inserts.length,
      inserts: inserts.map((one) => ({
        target: { subject: one.subject, calendar: 'primary', event: String(one.body?.id) },
        event: one.body,
        options: { sendUpdates: new URL(one.url).searchParams.get('sendUpdates') },
      })),
      requests: this.requests,
      events: [...this.events.entries()].map(([key, event]) => ({ key, event })),
    };
  }
}

const calendar = new PretendCalendar();
const gmail = pretendGmail({ minimal: 'everything', fields: 'ignored' });
const google = pretendGoogle({ gmail, behave: calendar.behave });

// The same composition as the real entry, with the pretend calendar's way of
// sending in place of the runtime's fetch.
const calendarFor: CalendarFor = (connections) => googleCalendar(connections.calendarGrants(), googleCalendarClient(calendar.send));

// The runtime reads the clock as 1970 while a module loads, so the mail is
// put in on the first request, with times before that request.
let filled = false;
function fill(): void {
  if (filled) {
    return;
  }
  filled = true;
  const hour = 3_600_000;
  const now = Date.now();
  const boxes: Record<string, PretendMailbox> = { [WORK]: gmail.mailbox(PRETEND_ACCOUNTS.work), [HOME]: gmail.mailbox(PRETEND_ACCOUNTS.home) };
  for (const mail of MAILS) {
    const words = { sender: senderOf(mail), subject: subjectOf(mail), body: bodyOf(mail) };
    boxes[mail.account]?.add({ id: mail.provider_id, ...(mail.thread === null ? {} : { thread: mail.thread }), labels: mail.hints, at: now - mail.hoursAgo * hour, says: mail.says, words });
  }
}

const inner = program(gmailReader, google, calendarFor);

export default {
  async fetch(request, env, ctx): Promise<Response> {
    fill();
    const url = new URL(request.url);
    if (url.pathname === CALENDAR_TEST_PATH && request.method === 'GET') {
      return Response.json(calendar.seen());
    }
    // Sets what the next insert, or the next renewal of a calendar grant, does.
    if (url.pathname === CALENDAR_TEST_PATH && request.method === 'POST') {
      const { mode, renewal } = (await request.json()) as { mode?: unknown; renewal?: unknown };
      if (mode !== undefined && !MODES.includes(mode as InsertMode)) {
        return Response.json({ error: `mode is one of ${MODES.join(', ')}` }, { status: 400 });
      }
      if (renewal !== undefined && !RENEWALS.includes(renewal as Renewal)) {
        return Response.json({ error: `renewal is one of ${RENEWALS.join(', ')}` }, { status: 400 });
      }
      if (mode !== undefined) calendar.mode = mode as InsertMode;
      if (renewal !== undefined) calendar.renewal = renewal as Renewal;
      return Response.json(calendar.seen());
    }
    if (url.pathname === PRETEND_PAGE && request.method === 'GET') {
      return pretendPage(url, RETURN_PATH);
    }
    return inner.fetch!(request, env, ctx);
  },
  async scheduled(controller, env, ctx): Promise<void> {
    fill();
    await inner.scheduled!(controller, env, ctx);
  },
} satisfies ExportedHandler<Env>;
