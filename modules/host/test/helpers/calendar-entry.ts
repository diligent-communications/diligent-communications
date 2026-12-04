// A test-only entry file for the Brief-to-Calendar flow: the same program,
// with the real Gmail reader, the pretend Google and its page on the install
// itself, and one more thing no other entry has: a pretend calendar, named
// here and nowhere else. The pretend Gmail holds the pretend mailbox's mail
// for the work and home pretend accounts, as the pretend entry beside the
// connections tests does, so a pretend agent can sort it into the Brief.
//
// The pretend calendar keeps its events in this entry's memory, keeps every
// insert asked of it, can lose an answer, and can already hold another event
// at the ID an add claims, so a check can see what the calendar holds and how
// many inserts it was sent. Its two test addresses,
// under `/__test/calendar`, exist on this entry alone. The calendar writes
// only for a mailbox eligible for prepared replies, checked again when the
// claim lands, as a real calendar connection would be.
//
// The real entry is modules/host/src/worker.ts, which the settings file at the
// root names. It names no calendar, so a normal install offers none, and
// nothing a running install can be given swaps one entry for the other.
import { RETURN_PATH } from '../../src/addresses.ts';
import { program } from '../../src/worker.ts';
import type { CalendarFor } from '../../src/parts.ts';
import { gmailReader } from '../../../sources/src/reader.ts';
import { HOME, MAILS, WORK, bodyOf, senderOf, subjectOf } from '../../../sources/test/helpers/pretend-mails.ts';
import { pretendGmail } from '../../../connections/test/helpers/pretend-gmail.ts';
import type { PretendMailbox } from '../../../connections/test/helpers/pretend-gmail.ts';
import { PRETEND_ACCOUNTS, PRETEND_PAGE, pretendGoogle, pretendPage } from '../../../connections/test/helpers/pretend-google.ts';
import type { CalendarProvider, CalendarTarget, EventPayload, InsertAnswer, ReadAnswer } from '../../../effects/src/calendar.ts';

// What the next insert does: lands and answers; lands and its answer is lost
// on the way back; lands, its answer is lost and the read just after it
// cannot be made either, so the add is left unresolved until a later check;
// is lost before it lands, so every read finds nothing; finds a different
// event already at the ID, put there by someone else, and is refused as taken;
// or lands and answers created, but with a title that differs from what was
// sent, as a calendar that changes an event on its way in would, with the read
// just after it made or, in the second, not made.
type InsertMode = 'apply' | 'lose_after_apply' | 'lose_answer_and_read' | 'lose_before_apply' | 'another_event_at_id' | 'created_changed' | 'created_changed_unreadable';
const MODES: readonly InsertMode[] = ['apply', 'lose_after_apply', 'lose_answer_and_read', 'lose_before_apply', 'another_event_at_id', 'created_changed', 'created_changed_unreadable'];

// The entry exports only its handler: the runtime takes every export as one.
const CALENDAR_TEST_PATH = '/__test/calendar';

// The pretend calendar: events by account, calendar and event ID.
class PretendCalendar implements CalendarProvider {
  events = new Map<string, Record<string, unknown>>();
  inserts: { target: CalendarTarget; event: EventPayload; options: { sendUpdates: 'none' } }[] = [];
  reads = 0;
  mode: InsertMode = 'apply';
  // Reads still to answer with nothing usable.
  unreadable = 0;

  static key(target: CalendarTarget): string {
    return `${target.account}/${target.calendar}/${target.event}`;
  }

  async insert(target: CalendarTarget, event: EventPayload, options: { sendUpdates: 'none' }): Promise<InsertAnswer> {
    this.inserts.push({ target, event: structuredClone(event), options });
    const key = PretendCalendar.key(target);
    // Each mode holds for one insert: the next one lands and answers again.
    const mode = this.mode;
    this.mode = 'apply';
    // Google gives times back in its own form: here, as UTC. It keeps no
    // reminders of its own on the event, so the calendar's own apply.
    const utc = (time: EventPayload['start']) => ({ dateTime: new Date(time.dateTime).toISOString(), timeZone: time.timeZone });
    if (mode === 'another_event_at_id' && !this.events.has(key)) {
      this.events.set(key, { kind: 'calendar#event', status: 'confirmed', id: event.id, summary: 'Someone else\'s event',
        start: utc(event.start), end: utc(event.end), attendees: [], reminders: { useDefault: true } });
    }
    if (this.events.has(key)) return { kind: 'exists' };
    if (mode === 'lose_before_apply') return { kind: 'unknown' };
    const changed = mode === 'created_changed' || mode === 'created_changed_unreadable';
    const stored = { kind: 'calendar#event', status: 'confirmed', id: event.id, summary: changed ? `${event.summary} (changed by the calendar)` : event.summary,
      ...(event.location === undefined ? {} : { location: event.location }),
      start: utc(event.start), end: utc(event.end), attendees: [], reminders: { useDefault: true } };
    this.events.set(key, stored);
    if (mode === 'lose_answer_and_read' || mode === 'created_changed_unreadable') this.unreadable = 1;
    return mode === 'apply' || changed ? { kind: 'created', event: structuredClone(stored) } : { kind: 'unknown' };
  }

  async read(target: CalendarTarget): Promise<ReadAnswer> {
    this.reads += 1;
    if (this.unreadable > 0) {
      this.unreadable -= 1;
      return { kind: 'unknown' };
    }
    const found = this.events.get(PretendCalendar.key(target));
    return found === undefined ? { kind: 'missing' } : { kind: 'found', calendar: target.calendar, event: structuredClone(found) };
  }

  seen() {
    return { mode: this.mode, unreadable: this.unreadable, reads: this.reads, inserts: this.inserts, events: [...this.events.entries()].map(([key, event]) => ({ key, event })) };
  }
}

const calendar = new PretendCalendar();
const calendarFor: CalendarFor = (connections) => ({ provider: calendar, accounts: () => connections.draftAccounts() });

const gmail = pretendGmail({ minimal: 'everything', fields: 'ignored' });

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

const inner = program(gmailReader, pretendGoogle({ gmail }), calendarFor);

export default {
  async fetch(request, env, ctx): Promise<Response> {
    fill();
    const url = new URL(request.url);
    if (url.pathname === CALENDAR_TEST_PATH && request.method === 'GET') {
      return Response.json(calendar.seen());
    }
    // Sets what the next insert does.
    if (url.pathname === CALENDAR_TEST_PATH && request.method === 'POST') {
      const { mode } = (await request.json()) as { mode?: unknown };
      if (!MODES.includes(mode as InsertMode)) {
        return Response.json({ error: `mode is one of ${MODES.join(', ')}` }, { status: 400 });
      }
      calendar.mode = mode as InsertMode;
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
