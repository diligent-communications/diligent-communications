// A matter's event proposal on the stand-in page: the screen's own script on
// its own HTML, against a test install started from the calendar test entry,
// whose pretend calendar is named there and nowhere else. A pretend mailbox is
// connected as the person would, the made-up Brief is loaded, and an agent at
// Prepare proposes each event on the agent's own address, as a real agent
// would. Nothing reaches Google.
//
// What is tested here is what the owner sees and what reaches the calendar:
// the proposal beside its matter, an edit that keeps it waiting, one Add of
// the version on screen with the calendar holding exactly the receipt, guests
// shown and never applied, a Dismiss that writes nothing, an Add the install
// did not answer sent again with the same request ID, an add whose answer
// and first read were lost, settled by Check calendar without a second insert,
// an add lost before it landed that stays unresolved however often it is
// checked, and an add whose read found a differing event at its ID: a
// conflict, never Added, closed only by the owner's Dismiss with that event
// left in place, saying whether the calendar answered the add as created and
// never that nothing was written.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, before, test } from 'node:test';
import type { Account } from '../../../contracts/account.ts';
import { loadMadeUpBrief } from '../../brief/test/helpers/made-up.ts';
import { connect, returnFromGoogle } from '../../connections/test/helpers/connect.ts';
import { PRETEND_ACCOUNTS, pretendAllow, pretendSetup } from '../../connections/test/helpers/pretend-google.ts';
import { eventIdOf } from '../../effects/src/calendar.ts';
import { madeUp, startInstall } from '../../host/test/helpers/local-install.ts';
import type { Install } from '../../host/test/helpers/local-install.ts';
import { post, screen } from '../../host/test/helpers/ways.ts';
import type { Screen } from '../../host/test/helpers/ways.ts';
import { openPage } from './helpers/stand-in-page.ts';
import type { PageNode, StandInPage } from './helpers/stand-in-page.ts';

const publicFolder = path.join(import.meta.dirname, '..', 'public');
const script = pathToFileURL(path.join(publicFolder, 'app.js'));
const ENTRY = 'modules/host/test/helpers/calendar-entry.ts';
// The pretend calendar's own address, on that entry alone.
const CALENDAR_TEST_PATH = '/__test/calendar';
let install: Install;
let person: Screen;
let html: string;
let matters: Record<string, string>;
let account: string;
let token: string;
const password = madeUp('password');

type Seen = {
  mode: string;
  reads: number;
  inserts: { target: { subject: string; calendar: string; event: string }; event: Record<string, unknown>; options: { sendUpdates: string } }[];
  events: { key: string; event: Record<string, unknown> }[];
};

before(async () => {
  install = await startInstall({ testEntry: ENTRY, pretendGoogle: true });
  person = screen(install);
  html = await readFile(path.join(publicFolder, 'index.html'), 'utf8');
  assert.equal((await person.call('password_set', { code: install.setupCode, password })).result, 'set');
  await connect(install, person, { label: 'Personal', ...pretendSetup('calendar') }, PRETEND_ACCOUNTS.work);
  account = ((await person.call('account_list')).accounts as Account[]).find((one) => one.label === 'Personal')!.id;
  // The owner grants its calendar, apart from its mail, on the pretend Google page.
  const grant = await person.call('account_connect_start', { grant: 'calendar', account });
  assert.equal((await returnFromGoogle(install, pretendAllow(String(grant.address), { as: PRETEND_ACCOUNTS.work }))).location, '/#/accounts?returned=connected');
  assert.equal(((await person.call('account_list')).accounts as Account[]).find((one) => one.id === account)!.can_calendar, true);
  const made = await person.call('agent_create', { name: 'planner', level: 'prepare' });
  token = String(made.token);
  matters = (await loadMadeUpBrief(await install.database(), 'you')).matters;
});

after(async () => {
  await install?.close();
});

async function seen(): Promise<Seen> {
  return (await (await install.fetch(CALENDAR_TEST_PATH)).json()) as Seen;
}

async function nextInsert(mode: string): Promise<void> {
  const response = await install.fetch(CALENDAR_TEST_PATH, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mode }) });
  assert.equal(response.status, 200);
  await response.body?.cancel();
}

// An agent proposes an event on the agent's own address.
async function propose(matter: string, more: Record<string, string> = {}): Promise<string> {
  const { answer } = await post(install, 'event_propose', {
    request_id: crypto.randomUUID(), matter, account, calendar: 'primary', title: 'Made-up boundary survey',
    start: '2027-12-09T09:00', end: '2027-12-09T10:00', time_zone: 'America/Los_Angeles', place: 'Cedar Lane', ...more,
  }, { authorization: `Bearer ${token}` });
  assert.equal(answer.result, 'proposed');
  return String(answer.proposal);
}

async function withScreen(hash: string, body: (page: StandInPage) => Promise<void>, wide = true): Promise<void> {
  const page = await openPage({
    html,
    script,
    hash,
    origin: install.origin,
    headers: () => ({
      origin: install.origin,
      'sec-fetch-site': 'same-origin',
      cookie: Array.from(person.cookies, ([name, value]) => `${name}=${value}`).join('; '),
    }),
    // On a wide screen the matter sits beside the Brief.
    media: (query) => wide && (query === '(min-width: 1000px)' || query === '(min-width: 1024px)'),
  });
  let failed: { error: unknown } | null = null;
  try {
    await body(page);
    await page.idle();
    assert.deepEqual(page.failures, [], 'nothing the script did failed');
  } catch (error) {
    failed = { error };
  }
  try {
    await page.close();
  } catch (closing) {
    if (failed === null) throw closing;
  }
  if (failed !== null) throw failed.error;
}

const summary = (page: StandInPage): PageNode | null => page.document.querySelectorAll('[data-matter-calendar]').find((box) => !box.hidden) ?? null;
const proposalBox = (page: StandInPage): PageNode | undefined => page.document.querySelectorAll('.cal-rows').at(0)?.parent ?? undefined;
const stateWord = (page: StandInPage): string => page.document.querySelector('.cal-state-word')?.textContent ?? '';

function button(within: PageNode | null | undefined, words: string): PageNode | undefined {
  return within?.querySelectorAll('button').find((one) => one.textContent.trim() === words);
}

const calls = (page: StandInPage, operation: string) => page.requests.filter((request) => request.operation === operation).map(({ input }) => input as Record<string, unknown>);

test('returning from the exact Calendar receipt restores its link on desktop and phone', async () => {
  const matter = matters.registration!;
  const proposal = await propose(matter);
  const route = `#/matter/${matter}`;
  const receiptRoute = `${route}?calendar=${proposal}`;
  const before = (await seen()).inserts.length;
  await withScreen(receiptRoute, async (page) => {
    await page.until(() => stateWord(page) === 'Pending', 'the proposal');
    await button(proposalBox(page), 'Add to calendar')!.fire('click');
    await page.until(() => stateWord(page) === 'Added', 'the original receipt');
  });

  for (const wide of [true, false]) {
    await withScreen(route, async (page) => {
      const receipt = () => summary(page)?.querySelector('a');
      await page.until(() => receipt()?.textContent === 'Receipt', 'the receipt link on the matter');
      assert.equal(receipt()!.getAttribute('href'), receiptRoute);
      receipt()!.focus();
      await receipt()!.fire('click');
      page.go(receiptRoute);
      await page.until(() => stateWord(page) === 'Added', 'the exact receipt');
      page.go(route);
      await page.until(() => receipt()?.textContent === 'Receipt', 'the rebuilt receipt link');
      assert.equal(page.document.activeElement, receipt(), 'the rebuilt receipt link has focus');

      await receipt()!.fire('click');
      page.go(receiptRoute);
      await page.until(() => stateWord(page) === 'Added', 'the exact receipt again');
      const delayed = page.hold('event_get', 10_000, (input) => input.proposal === proposal);
      const settings = page.document.querySelector('a[href="#/settings"]')!;
      try {
        page.go(route);
        await delayed.reached;
        settings.focus();
      } finally {
        delayed.release();
      }
      await page.until(() => receipt()?.textContent === 'Receipt', 'the receipt link after the delayed read');
      assert.equal(page.document.activeElement, settings, 'a delayed return does not steal newer focus');
    }, wide);
  }
  assert.equal((await seen()).inserts.length, before + 1);
});

test('the owner sees the proposal beside its matter, edits it and stays pending, then adds the version on screen once, and the calendar holds exactly the receipt', async () => {
  const matter = matters.inspection!;
  const proposal = await propose(matter);
  const before = (await seen()).inserts.length;

  await withScreen(`#/matter/${matter}`, async (page) => {
    // The matter's page has the proposal waiting, and the way to open it.
    await page.until(() => summary(page)?.textContent.includes('Pending') === true, 'the proposal on the matter');
    const review = summary(page)!.querySelectorAll('a').find((link) => link.textContent === 'Review')!;
    assert.equal(review.getAttribute('href'), `#/matter/${matter}?calendar=${proposal}`);
    assert.ok(summary(page)!.textContent.includes('Made-up boundary survey'));

    // The proposal: the agreed rows, under Back to matter and Source.
    page.go(`#/matter/${matter}?calendar=${proposal}`);
    await page.until(() => stateWord(page) === 'Pending', 'the proposal');
    const box = proposalBox(page)!;
    for (const words of ['Back to matter', 'Source', 'Calendar proposal · Pending', 'Made-up boundary survey', 'Thu, Dec 9, 2027, 9:00', '10:00', 'Pacific Time · America/Los_Angeles', 'Cedar Lane', 'Personal · Primary', 'None', 'No invitations will be sent.']) {
      assert.ok(box.textContent.includes(words), `the proposal shows ${words}`);
    }
    assert.deepEqual(['Add to calendar', 'Edit', 'Dismiss'].map((words) => button(box, words) !== undefined), [true, true, true]);
    assert.equal(button(box, 'Add to calendar')!.hasAttribute('disabled'), false);

    // An edit keeps it waiting, at a new version, and writes no calendar.
    await button(box, 'Edit')!.fire('click');
    await page.until(() => page.document.querySelector('.cal-edit') !== null, 'the edit form');
    const form = page.document.querySelector('.cal-edit')!;
    form.querySelector('input[name="title"]')!.value = 'Made-up boundary survey, north line';
    form.querySelector('input[name="end"]')!.value = '10:30';
    await form.fire('submit');
    await page.until(() => page.document.querySelector('.cal-said')?.textContent.startsWith('Saved.') === true && stateWord(page) === 'Pending', 'the saved proposal');
    assert.deepEqual(calls(page, 'event_edit').map(({ proposal: id, version, title, end }) => ({ id, version, title, end })),
      [{ id: proposal, version: 1, title: 'Made-up boundary survey, north line', end: '2027-12-09T10:30' }]);
    const edited = await person.call('event_get', { proposal });
    assert.deepEqual([edited.state, edited.version, edited.title], ['pending', 2, 'Made-up boundary survey, north line']);
    assert.equal((await seen()).inserts.length, before, 'an edit writes no calendar');

    // Add to calendar: the version on screen, once, inviting nobody.
    await button(proposalBox(page), 'Add to calendar')!.fire('click');
    await page.until(() => stateWord(page) === 'Added', 'the receipt');
    const adds = calls(page, 'event_add');
    assert.equal(adds.length, 1);
    assert.deepEqual([adds[0]!.proposal, adds[0]!.version, typeof adds[0]!.request_id], [proposal, 2, 'string']);
    assert.ok(proposalBox(page)!.textContent.includes('Nobody was invited.'));
    assert.equal(button(proposalBox(page), 'Add to calendar'), undefined);
  });

  // The calendar was sent one insert, and holds exactly what the receipt names.
  const after = await seen();
  assert.equal(after.inserts.length, before + 1);
  const insert = after.inserts.at(-1)!;
  const got = await person.call('event_get', { proposal });
  const receipt = got.receipt as { event: string; account: string; calendar: string; payload: string; version: number; via: string };
  // To the primary calendar of the Google account the grant is for, and no other.
  assert.deepEqual(insert.target, { subject: PRETEND_ACCOUNTS.work, calendar: 'primary', event: receipt.event });
  assert.deepEqual(insert.options, { sendUpdates: 'none' });
  assert.deepEqual(insert.event, {
    id: receipt.event, summary: 'Made-up boundary survey, north line', location: 'Cedar Lane',
    start: { dateTime: '2027-12-09T09:00:00-08:00', timeZone: 'America/Los_Angeles' },
    end: { dateTime: '2027-12-09T10:30:00-08:00', timeZone: 'America/Los_Angeles' },
    attendees: [],
  });
  assert.equal(receipt.payload, createHash('sha256').update(JSON.stringify(insert.event)).digest('hex'));
  assert.deepEqual([receipt.version, receipt.via, receipt.account, receipt.calendar], [2, 'response', account, 'primary']);
  const stored = after.events.find(({ key }) => key === `${PRETEND_ACCOUNTS.work}/primary/${receipt.event}`)!.event;
  assert.deepEqual([stored.summary, stored.attendees, stored.reminders], ['Made-up boundary survey, north line', [], { useDefault: true }]);

  // Opened again, it shows the receipt.
  await withScreen(`#/matter/${matter}?calendar=${proposal}`, async (page) => {
    await page.until(() => stateWord(page) === 'Added', 'the receipt, opened again');
    assert.ok(proposalBox(page)!.textContent.includes(`Event ${receipt.event}`));
    assert.equal(calls(page, 'event_add').length, 0);
  });
});

test('a proposal with guests shows them, cannot be added while they are on it, and a Dismiss writes nothing', async () => {
  const matter = matters.permit!;
  const proposal = await propose(matter, { guests: 'sam@example.test, kit@example.test' });
  const before = (await seen()).inserts.length;

  await withScreen(`#/matter/${matter}?calendar=${proposal}`, async (page) => {
    await page.until(() => stateWord(page) === 'Pending', 'the proposal');
    const box = proposalBox(page)!;
    assert.deepEqual(box.querySelectorAll('.cal-guests li').map((guest) => guest.textContent), ['sam@example.test', 'kit@example.test']);
    assert.ok(box.textContent.includes('Adding invites nobody, so clear the guests in Edit before adding.'));
    assert.equal(button(box, 'Add to calendar')!.hasAttribute('disabled'), true);

    // Asked anyway, the install refuses it and nothing reaches the calendar.
    const forced = await person.call('event_add', { request_id: crypto.randomUUID(), proposal, version: 1 });
    assert.deepEqual([forced.result, forced.fields], ['cannot_apply', ['guests']]);

    await button(box, 'Dismiss')!.fire('click');
    await page.until(() => page.document.querySelector('[data-notice-text]')?.textContent === 'The proposal was dismissed. Nothing was written to a calendar.', 'the dismissal');
  });
  assert.equal((await person.call('event_get', { proposal })).result, 'unknown_proposal');
  assert.equal((await seen()).inserts.length, before);
});

test('an Add the install did not answer is sent again with the same request ID, and the calendar gets one insert', async () => {
  const matter = matters.glass!;
  const proposal = await propose(matter);
  const before = (await seen()).inserts.length;

  await withScreen(`#/matter/${matter}?calendar=${proposal}`, async (page) => {
    await page.until(() => stateWord(page) === 'Pending', 'the proposal');
    // The add lands; its answer is lost on the way to the screen.
    page.rewrite('event_add', () => ({ result: 'unavailable', description: 'The install did not answer.' }), { times: 1 });
    await button(proposalBox(page), 'Add to calendar')!.fire('click');
    await page.until(() => stateWord(page) === 'Added', 'the receipt');
    const adds = calls(page, 'event_add');
    assert.equal(adds.length, 2);
    assert.deepEqual(adds[1], adds[0], 'sent again exactly');
  });
  assert.equal((await seen()).inserts.length, before + 1);
});

test('an add whose answer and first read were lost shows it unresolved, and Check calendar settles it by reading, never by a second insert', async () => {
  const matter = matters.gutters!;
  const proposal = await propose(matter);
  const before = await seen();
  await nextInsert('lose_answer_and_read');

  await withScreen(`#/matter/${matter}?calendar=${proposal}`, async (page) => {
    await page.until(() => stateWord(page) === 'Pending', 'the proposal');
    await button(proposalBox(page), 'Add to calendar')!.fire('click');
    await page.until(() => stateWord(page) === 'Not confirmed', 'the unresolved add');
    const box = proposalBox(page)!;
    assert.ok(box.textContent.includes('It has not been written again.'));
    // No created answer came back: whether the calendar took it is unknown.
    assert.ok(box.textContent.includes('Diligent could not tell whether the calendar took this event.'));
    assert.ok(!box.textContent.includes('unverified'));
    assert.equal(button(box, 'Add to calendar'), undefined);
    assert.equal(button(box, 'Edit'), undefined);
    const unresolved = await seen();
    assert.equal(unresolved.inserts.length, before.inserts.length + 1);

    await button(box, 'Check calendar')!.fire('click');
    await page.until(() => stateWord(page) === 'Added', 'the receipt after the check');
    assert.ok(proposalBox(page)!.textContent.includes('found on the calendar when Diligent read it back'));
    assert.equal(calls(page, 'event_add').length, 1);
    assert.equal(calls(page, 'event_status').length, 1);
    const checked = await seen();
    assert.equal(checked.inserts.length, unresolved.inserts.length, 'the check wrote nothing');
    assert.ok(checked.reads > unresolved.reads);
  });
});

test('an add lost before it landed stays Not confirmed: Check calendar only reads, and the proposal cannot be dismissed while it may yet land', async () => {
  const matter = matters.sealant!;
  const proposal = await propose(matter);
  await nextInsert('lose_before_apply');

  await withScreen(`#/matter/${matter}?calendar=${proposal}`, async (page) => {
    await page.until(() => stateWord(page) === 'Pending', 'the proposal');
    await button(proposalBox(page), 'Add to calendar')!.fire('click');
    await page.until(() => stateWord(page) === 'Not confirmed', 'the unresolved add');
    const unresolved = await seen();
    assert.equal(button(proposalBox(page), 'Dismiss'), undefined);
    await button(proposalBox(page), 'Check calendar')!.fire('click');
    await page.until(() => page.document.querySelector('.cal-said')?.textContent.includes('could not tell') === true, 'the check, still unresolved');
    assert.equal(stateWord(page), 'Not confirmed');
    assert.ok(button(proposalBox(page), 'Check calendar') !== undefined, 'it can be checked again');
    const checked = await seen();
    assert.equal(checked.inserts.length, unresolved.inserts.length, 'the check wrote nothing');
    assert.equal(checked.reads, unresolved.reads + 1, 'the check only read');
  });
  const refused = await person.call('event_dismiss', { request_id: crypto.randomUUID(), proposal });
  assert.deepEqual([refused.result, refused.state], ['not_pending', 'adding']);
  assert.equal((await person.call('event_get', { proposal })).state, 'adding');
});

test('an add that finds someone else\'s event at its ID is a conflict, never added; only the owner closes it, that event is left alone, and a new proposal needs its own Add', async () => {
  const matter = matters.deposit!;
  const proposal = await propose(matter);
  const event = await eventIdOf(proposal);
  const key = `${PRETEND_ACCOUNTS.work}/primary/${event}`;
  await nextInsert('another_event_at_id');
  let request_id = '';

  await withScreen(`#/matter/${matter}?calendar=${proposal}`, async (page) => {
    await page.until(() => stateWord(page) === 'Pending', 'the proposal');
    await button(proposalBox(page), 'Add to calendar')!.fire('click');
    await page.until(() => stateWord(page) === 'Conflict', 'the conflict');
    const box = proposalBox(page)!;
    for (const words of ['Calendar proposal · Conflict', 'The event your calendar holds at this ID differs from version 1', 'Whether it came from this add is not known.',
      'It is not marked Added, and Diligent will not write this proposal again.', 'The event was left in place.', `Event ${event}`,
      'Dismiss closes this proposal here and keeps its record. Dismissing writes nothing to your calendar.']) {
      assert.ok(box.textContent.includes(words), `the conflict shows ${words}`);
    }
    for (const words of ['already had', 'did not add', 'Nothing was written']) assert.ok(!box.textContent.includes(words), `the conflict does not say ${words}`);
    assert.deepEqual(['Add to calendar', 'Edit', 'Check calendar'].map((words) => button(box, words)), [undefined, undefined, undefined]);
    assert.ok(button(box, 'Dismiss') !== undefined);
    request_id = String(calls(page, 'event_add')[0]!.request_id);
  });

  // From here on, the calendar is asked nothing and its event never changes.
  const frozen = await seen();
  const theirs = frozen.events.find((one) => one.key === key)!.event;
  assert.equal(theirs.summary, 'Someone else\'s event');
  const unchanged = async (why: string) => {
    const now = await seen();
    assert.deepEqual([now.inserts.length, now.reads, now.events.find((one) => one.key === key)!.event], [frozen.inserts.length, frozen.reads, theirs], why);
  };
  // Reopened, it is still the conflict; an exact replay, a fresh confirm and a check all answer from the record.
  await withScreen(`#/matter/${matter}?calendar=${proposal}`, async (page) => {
    await page.until(() => stateWord(page) === 'Conflict', 'the conflict, opened again');
    assert.equal(calls(page, 'event_add').length, 0);
  });
  const replay = await person.call('event_add', { request_id, proposal, version: 1 });
  assert.deepEqual([replay.result, replay.event], ['conflict', event]);
  assert.equal((await person.call('event_add', { request_id: crypto.randomUUID(), proposal, version: 1 })).result, 'conflict');
  assert.equal((await person.call('event_status', { proposal })).result, 'conflict');
  // An agent cannot close it.
  const { answer: agentTry } = await post(install, 'event_dismiss', { request_id: crypto.randomUUID(), proposal }, { authorization: `Bearer ${token}` });
  assert.equal(agentTry.result, 'not_allowed');
  await unchanged('replays, checks and an agent\'s try asked nothing of the calendar');

  // The owner's Dismiss closes it and keeps the record.
  await withScreen(`#/matter/${matter}?calendar=${proposal}`, async (page) => {
    await page.until(() => stateWord(page) === 'Conflict', 'the conflict');
    await button(proposalBox(page), 'Dismiss')!.fire('click');
    await page.until(() => page.document.querySelector('[data-notice-text]')?.textContent === 'The proposal was closed. Dismissing wrote nothing to your calendar, and the event there was left in place.', 'the close');
    const dismissals = calls(page, 'event_dismiss');
    assert.deepEqual(dismissals.map(({ proposal: id }) => id), [proposal]);
  });
  const closed = await person.call('event_get', { proposal });
  assert.deepEqual([closed.state, (closed.conflict as { event: string }).event, closed.receipt], ['closed', event, undefined]);
  assert.equal((await person.call('event_add', { request_id: crypto.randomUUID(), proposal, version: 1 })).result, 'conflict');
  assert.deepEqual((await person.call('event_add', { request_id, proposal, version: 1 })).result, 'conflict');
  await unchanged('the close and retries of the closed proposal asked nothing of the calendar');
  await withScreen(`#/matter/${matter}?calendar=${proposal}`, async (page) => {
    await page.until(() => stateWord(page) === 'Closed', 'the closed record');
    assert.ok(proposalBox(page)!.textContent.includes('Closed. The event your calendar holds at this ID differs from version 1'));
    assert.equal(proposalBox(page)!.querySelectorAll('button').length, 0);
  });

  // A new proposal for the matter has its own ID and event ID, and is written only by its own Add.
  const next = await propose(matter, { title: 'Made-up boundary survey, moved' });
  assert.notEqual(next, proposal);
  assert.notEqual(await eventIdOf(next), event);
  await unchanged('a new proposal writes nothing');
  await withScreen(`#/matter/${matter}?calendar=${next}`, async (page) => {
    await page.until(() => stateWord(page) === 'Pending', 'the new proposal');
    await button(proposalBox(page), 'Add to calendar')!.fire('click');
    await page.until(() => stateWord(page) === 'Added', 'the new receipt');
  });
  const after = await seen();
  assert.equal(after.inserts.length, frozen.inserts.length + 1);
  assert.equal(after.inserts.at(-1)!.target.event, await eventIdOf(next));
  assert.deepEqual(after.events.find((one) => one.key === key)!.event, theirs, 'the other event is left alone');
});

test('an add the calendar answered as created, whose event differs, is a conflict that says so: never Added, never that nothing was written, kept through an unreadable first read', async () => {
  for (const [label, mode] of [['refund', 'created_changed'], ['pickup', 'created_changed_unreadable']] as const) {
    const matter = matters[label]!;
    const proposal = await propose(matter);
    const event = await eventIdOf(proposal);
    const key = `${PRETEND_ACCOUNTS.work}/primary/${event}`;
    await nextInsert(mode);
    let request_id = '';

    await withScreen(`#/matter/${matter}?calendar=${proposal}`, async (page) => {
      await page.until(() => stateWord(page) === 'Pending', 'the proposal');
      await button(proposalBox(page), 'Add to calendar')!.fire('click');
      if (mode === 'created_changed_unreadable') {
        // The calendar acknowledged the add, and the read just after could not
        // be made: unresolved, and settled only by reading.
        await page.until(() => stateWord(page) === 'Not confirmed', 'the unresolved add');
        assert.equal(button(proposalBox(page), 'Dismiss'), undefined);
        // The calendar answered created: only the contents are unverified.
        const waiting = proposalBox(page)!.textContent;
        assert.ok(waiting.includes('Your calendar answered this add as created'), 'the unresolved add says the calendar answered');
        assert.ok(waiting.includes('so its contents remain unverified. It has not been written again.'));
        assert.ok(!waiting.includes('could not tell'), 'the unresolved add does not say the outcome is unknown');
        assert.deepEqual(['Add to calendar', 'Edit'].map((words) => button(proposalBox(page), words)), [undefined, undefined]);
        await button(proposalBox(page), 'Check calendar')!.fire('click');
      }
      await page.until(() => stateWord(page) === 'Conflict', `${mode}: the conflict`);
      const box = proposalBox(page)!;
      for (const words of ['Your calendar answered the add of version 1 as created', 'but the event it holds at this ID differs from that version',
        'It is not marked Added, and Diligent will not write this proposal again.', 'The event was left in place.', `Event ${event}`]) {
        assert.ok(box.textContent.includes(words), `${mode}: the conflict shows ${words}`);
      }
      for (const words of ['already had', 'did not add', 'Nothing was written', 'On your calendar']) assert.ok(!box.textContent.includes(words), `${mode}: the conflict does not say ${words}`);
      assert.deepEqual(['Add to calendar', 'Edit', 'Check calendar'].map((words) => button(box, words)), [undefined, undefined, undefined]);
      request_id = String(calls(page, 'event_add')[0]!.request_id);
    });

    const frozen = await seen();
    const held = frozen.events.find((one) => one.key === key)!.event;
    assert.equal(held.summary, 'Made-up boundary survey (changed by the calendar)');
    assert.equal(frozen.inserts.filter(({ target }) => target.event === event).length, 1);
    const kept = await person.call('event_status', { proposal });
    assert.deepEqual([kept.result, kept.acknowledged], ['conflict', true]);
    const replay = await person.call('event_add', { request_id, proposal, version: 1 });
    assert.deepEqual([replay.result, replay.acknowledged], ['conflict', true]);
    assert.equal((await person.call('event_add', { request_id: crypto.randomUUID(), proposal, version: 1 })).result, 'conflict');

    await withScreen(`#/matter/${matter}?calendar=${proposal}`, async (page) => {
      await page.until(() => stateWord(page) === 'Conflict', 'the conflict, opened again');
      await button(proposalBox(page), 'Dismiss')!.fire('click');
      await page.until(() => page.document.querySelector('[data-notice-text]')?.textContent === 'The proposal was closed. Dismissing wrote nothing to your calendar, and the event there was left in place.', 'the close');
    });
    await withScreen(`#/matter/${matter}?calendar=${proposal}`, async (page) => {
      await page.until(() => stateWord(page) === 'Closed', 'the closed record');
      assert.ok(proposalBox(page)!.textContent.includes('Closed. Your calendar answered the add of version 1 as created'));
      assert.equal(proposalBox(page)!.querySelectorAll('button').length, 0);
    });
    const after = await seen();
    assert.deepEqual([after.inserts.length, after.reads, after.events.find((one) => one.key === key)!.event], [frozen.inserts.length, frozen.reads, held], `${mode}: replays, checks and the close asked nothing of the calendar, and the event stays`);
  }
});

test('a refusal made before anything was sent asks the calendar nothing and never says missing; Mailboxes then offers Grant calendar, and once it is granted again the owner adds the same proposal', async () => {
  const requests = async (): Promise<number> => ((await (await install.fetch(CALENDAR_TEST_PATH)).json()) as { requests: unknown[] }).requests.length;
  const proposal = await propose(matters.lumber!, { title: 'Made-up decking walk-through' });
  // Google answers the next renewal of the calendar grant as revoked.
  const revoke = await install.fetch(CALENDAR_TEST_PATH, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ renewal: 'revoke' }) });
  assert.equal(revoke.status, 200);
  await revoke.body?.cancel();
  const before = await requests();
  await withScreen(`#/matter/${matters.lumber}?calendar=${proposal}`, async (page) => {
    await page.until(() => button(proposalBox(page), 'Add to calendar') !== undefined, 'the pending proposal');
    await button(proposalBox(page), 'Add to calendar')!.fire('click');
    // The refusal's own words, under the proposal, waiting again.
    await page.until(() => proposalBox(page)?.textContent.includes("Nothing was sent to the calendar: this account's calendar permission could not be used.") === true, 'the refusal');
    assert.equal(stateWord(page), 'Pending');
    assert.ok(!proposalBox(page)!.textContent.includes('not found there'), 'it never says the calendar lacks the event');
    assert.equal(calls(page, 'event_add').length, 1);
    assert.notEqual(button(proposalBox(page), 'Add to calendar'), undefined, 'the owner may add it again');
  });
  assert.equal(await requests(), before, 'nothing was asked of the calendar: no insert and no read');
  const status = await person.call('event_status', { proposal });
  assert.equal(status.result, 'pending');
  assert.equal(await requests(), before);
  const listed = ((await person.call('account_list')).accounts as Account[]).find((one) => one.id === account)!;
  assert.deepEqual([listed.state, listed.can_change, listed.can_calendar], ['connected', true, false]);

  // Mailboxes: the grant is gone, the mailbox is as it was.
  await withScreen('#/accounts', async (page) => {
    await page.until(() => page.document.querySelectorAll('[data-accounts] li').length > 0, 'the mailboxes');
    const row = page.document.querySelectorAll('[data-accounts] li').find((li) => li.querySelector('h3')?.textContent === 'Personal')!;
    assert.deepEqual(row.querySelectorAll('button').filter((one) => one.closest('details') === null).map((one) => one.textContent.trim()), ['Grant calendar', 'Disconnect']);
    assert.equal(row.querySelector('[data-calendar-granted]'), null);
  });

  // Granted again on the pretend Google page: Mailboxes says so, and the
  // owner's next Add of the same proposal is the one insert.
  const grant = await person.call('account_connect_start', { grant: 'calendar', account });
  assert.equal((await returnFromGoogle(install, pretendAllow(String(grant.address), { as: PRETEND_ACCOUNTS.work }))).location, '/#/accounts?returned=connected');
  await withScreen('#/accounts?returned=connected', async (page) => {
    await page.until(() => page.document.querySelector('[data-calendar-granted]') !== null, 'the granted line');
    const row = page.document.querySelectorAll('[data-accounts] li').find((li) => li.querySelector('h3')?.textContent === 'Personal')!;
    assert.equal(row.querySelector('[data-calendar-granted]')!.textContent, 'Calendar granted: events you add go to its primary calendar.');
    assert.deepEqual(row.querySelectorAll('button').filter((one) => one.closest('details') === null).map((one) => one.textContent.trim()), ['Disconnect']);
  });
  const inserts = (await seen()).inserts.length;
  const added = await person.call('event_add', { request_id: crypto.randomUUID(), proposal, version: 1 });
  assert.equal(added.result, 'added');
  const after = await seen();
  assert.equal(after.inserts.length, inserts + 1);
  assert.deepEqual([after.inserts.at(-1)!.options.sendUpdates, after.inserts.at(-1)!.event.attendees], ['none', []]);
});

test('a refusal the calendar itself gave is read back once before the proposal waits again', async () => {
  const proposal = await propose(matters.water!, { title: 'Made-up meter reading' });
  await nextInsert('forbid');
  const before = await seen();
  const answer = await person.call('event_add', { request_id: crypto.randomUUID(), proposal, version: 1 });
  assert.deepEqual([answer.result, answer.reason, answer.sent], ['refused', 'forbidden', undefined]);
  const after = await seen();
  assert.deepEqual([after.inserts.length - before.inserts.length, after.reads - before.reads], [1, 1]);
  assert.equal((await person.call('event_status', { proposal })).result, 'pending');
});
