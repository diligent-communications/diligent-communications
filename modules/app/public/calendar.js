// Calendar on a Brief matter: the event an agent proposed for it, shown to the
// owner beside the matter and its Source, to edit, dismiss or add.
//
// Nothing is written to a calendar until the owner presses Add to calendar,
// and then only the version on the screen, once. The page keeps the request
// ID of that add for the version it was pressed on, so pressing again, or the
// screen sending again when the install did not answer, is the same request.
// An add whose outcome is not known is checked by reading the calendar, never
// by writing it again. An add whose read found an event at its ID that differs
// from the confirmed version is a conflict: it is not marked Added, never
// written again, the event there is left in place, and the owner's Dismiss
// closes the proposal here and keeps its record. It says whether the calendar
// answered the add as created, and never that nothing was written.
//
// Nothing here talks to the install by itself. The shell hands in its own
// `call` (a read, or a change that carries its request ID), `el`, its notice
// and advice, how a session that ended answers, and the name of an account.
// Each draw reads the proposal again from the install.

const NO_INVITES = 'No invitations will be sent.';

export const CALENDAR_STATE_WORDS = { pending: 'Pending', adding: 'Not confirmed', conflict: 'Conflict', added: 'Added', closed: 'Closed' };

// The colour a state is drawn in: a conflict waits on the owner, as a
// pending proposal does.
const LOOK = { pending: 'pending', adding: 'adding', conflict: 'pending', added: 'added', closed: 'closed' };
const look = (state) => `cal-${LOOK[state] ?? state}`;

// What to do about a result here, where the shell's advice says nothing or
// says something these views do not mean.
export const CALENDAR_ADVICE = {
  unknown_proposal: 'It may have been dismissed. Go back to the matter to see what is there now.',
  changed_since: 'It is shown again as it is now. Check it, then add it again if it is right.',
  not_pending: 'It is shown again as it is now.',
  cannot_apply: 'Clear the guests in Edit, then add it.',
  calendar_unavailable: 'Mailboxes says whether the account needs a sign-in.',
  refused: 'Check the details, then try again.',
  conflict: 'Dismiss closes the proposal here. The event on your calendar stays as it is.',
  unavailable: 'Whether it changed is not known. It is shown again as it is now; check it before trying again.',
};

// The matter's address with a proposal open on it, and without.
export function calendarHref(matter, proposal = null, extra = '') {
  const page = `#/matter/${encodeURIComponent(matter)}`;
  const query = [proposal === null ? '' : `calendar=${encodeURIComponent(proposal)}`, extra].filter(Boolean).join('&');
  return query === '' ? page : `${page}?${query}`;
}

// The proposal a matter's address opens, if any. An ID that could not be one
// opens nothing.
export function calendarOpened(params) {
  const id = params.get('calendar');
  return id !== null && /^[0-9a-f]{32}$/.test(id) ? id : null;
}

// The matters with a proposal waiting on the owner, by matter, from what
// event_list returned. A list that could not be read marks no matter.
export function waitingByMatter(answer) {
  const waiting = answer?.result === 'listed' && Array.isArray(answer.waiting) ? answer.waiting : [];
  return new Map(waiting.map((one) => [one.matter, one.proposal]));
}

function answerWords(answer, advice) {
  return [answer?.description, advice[answer?.result]].filter(Boolean).join(' ');
}

// When an event is, in its own time zone: the day, then the times, then the
// zone by name. "Wed, Dec 9, 2026" and "9:00 – 10:00 AM Pacific Time". A
// range over midnight names both days.
export function whenWords(proposal, locale = undefined) {
  const zone = proposal.time_zone;
  const start = new Date(proposal.starts_at);
  const end = new Date(proposal.ends_at);
  const day = new Intl.DateTimeFormat(locale, { timeZone: zone, weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
  const sameDay = day.format(start) === day.format(end);
  const time = new Intl.DateTimeFormat(locale, { timeZone: zone, hour: 'numeric', minute: '2-digit' });
  const both = sameDay ? time : new Intl.DateTimeFormat(locale, { timeZone: zone, weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  let zoneName = zone;
  try {
    zoneName = new Intl.DateTimeFormat(locale, { timeZone: zone, timeZoneName: 'longGeneric' }).formatToParts(start).find((part) => part.type === 'timeZoneName')?.value ?? zone;
  } catch {
    // An engine without the generic names keeps the zone's ID.
  }
  return { day: day.format(start), times: both.formatRange(start, end), zone: zoneName, zoneId: zone, sameDay };
}

// The calendar an event goes to, in words: the account's name and the
// calendar. Only the primary one can be written.
export function calendarWords(proposal, accountName) {
  const name = accountName(proposal.account);
  return `${name} · ${proposal.calendar === 'primary' ? 'Primary' : proposal.calendar}`;
}

// Why Add cannot be pressed, or null when it can.
export function addBlocked(proposal) {
  if (proposal.guests.length > 0) {
    return 'Guests are shown for you to see. Adding invites nobody, so clear the guests in Edit before adding.';
  }
  if (proposal.calendar !== 'primary') {
    return 'Adding writes only to the primary calendar. This proposal names another one.';
  }
  return null;
}

// The words of a receipt: when it was added and how it was checked.
export function receiptWords(receipt, at = (iso) => new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })) {
  const how = receipt.via === 'readback' ? 'found on the calendar when Diligent read it back' : 'confirmed by the calendar';
  return `Added ${at(receipt.added_at)}, ${how}. Version ${receipt.version}. Nobody was invited.`;
}

// The words of an add not yet confirmed. One the calendar answered as created
// is not in doubt as to whether it was taken, only as to what it holds.
export function unresolvedWords(unresolved, at = (iso) => new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })) {
  const what = unresolved?.acknowledged
    ? `Your calendar answered this add as created ${at(unresolved.acknowledged_at)}, but Diligent has not yet read it back, so its contents remain unverified.`
    : 'Diligent could not tell whether the calendar took this event.';
  return `${what} It has not been written again. Check calendar reads the calendar for it, and writes nothing.`;
}

// The words of a conflict: what the calendar answered, what the read found,
// and what was left in place. A read shows only that the event differs, not
// where it came from.
export function conflictWords(conflict, closed, at = (iso) => new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })) {
  const found = conflict.acknowledged
    ? `Your calendar answered the add of version ${conflict.version} as created ${at(conflict.acknowledged_at)}, but the event it holds at this ID differs from that version, found ${at(conflict.found_at)}.`
    : `The event your calendar holds at this ID differs from version ${conflict.version}, found ${at(conflict.found_at)}. Whether it came from this add is not known.`;
  const kept = `${found} It is not marked Added, and Diligent will not write this proposal again. The event was left in place.`;
  return closed ? `Closed. ${kept}` : kept;
}

export function calendarOnMatter({ el, call, notice, advice = {}, ended, accountName = (id) => id, openFromSummary }) {
  const help = { ...advice, ...CALENDAR_ADVICE };
  // The request ID of each add, by proposal and the version it was pressed on.
  const adds = new Map();
  // What the page shows now, so an answer for a box or proposal no longer
  // shown draws nothing.
  let shown = { box: null, key: null };
  let drawn = 0;
  // Which proposal has its edit form open.
  let editing = null;

  const showing = (box, key) => shown.box === box && shown.key === key;

  // Sends a change with its request ID, and once more with the same ID when
  // the install did not answer.
  async function change(operation, input) {
    const first = await call(operation, input);
    return first?.result === 'unavailable' ? call(operation, input) : first;
  }

  // The line on the matter's page: the proposal waiting on it, or the one
  // last added, with a way to open it. Hidden when there is none.
  async function summary(box, matter) {
    const key = `summary:${matter}`;
    shown = { box, key };
    const token = ++drawn;
    const listed = await call('event_list', { matter });
    if (token !== drawn || !showing(box, key) || ended(listed)) return;
    if (listed?.result !== 'listed') {
      box.hidden = false;
      box.replaceChildren(heading(), el('p', { class: 'muted', text: `The calendar proposal could not be loaded. ${answerWords(listed, help)}` }));
      return;
    }
    const id = listed.waiting[0]?.proposal ?? listed.proposals.at(-1) ?? null;
    if (id === null) {
      box.hidden = true;
      box.replaceChildren();
      return;
    }
    const got = await call('event_get', { proposal: id });
    if (token !== drawn || !showing(box, key) || ended(got)) return;
    box.hidden = false;
    if (got?.result !== 'proposal') {
      box.replaceChildren(heading(), el('p', { class: 'muted', text: answerWords(got, help) }));
      return;
    }
    const when = whenWords(got);
    const href = calendarHref(matter, got.proposal);
    const link = el('a', { class: 'button', href, text: got.state === 'added' ? 'Receipt' : 'Review' });
    link.addEventListener('click', (event) => {
      if (event.defaultPrevented || event.button > 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      openFromSummary(href);
    });
    box.replaceChildren(
      heading(),
      el('div', { class: 'cal-line' },
        el('span', { class: `badge cal-badge ${look(got.state)}`, text: CALENDAR_STATE_WORDS[got.state] }),
        el('span', { class: 'cal-line-words' },
          el('span', { class: 'cal-line-title', text: got.title }),
          el('span', { class: 'muted', text: `${when.day} · ${when.times} ${when.zone}` })),
        link),
    );
    return link;
  }

  function heading() {
    return el('h2', { id: 'calendar-title', text: 'Calendar' });
  }

  // The proposal itself, in the box the matter is drawn in: the agreed
  // review, with Back to matter above it.
  function page(box, { matter, proposal, back, said = '' }) {
    const key = `page:${proposal}`;
    if (!showing(box, key)) editing = null;
    shown = { box, key };
    return render(box, { matter, proposal, back }, said);
  }

  async function render(box, at, said) {
    const { matter, proposal, back } = at;
    const key = `page:${proposal}`;
    const token = ++drawn;
    const got = await call('event_get', { proposal });
    if (token !== drawn || !showing(box, key) || ended(got)) return;
    const again = (words = '') => (showing(box, key) ? render(box, at, words) : undefined);
    const top = el('nav', { class: 'cal-top', 'aria-label': 'Calendar proposal' },
      el('a', { class: 'cal-back', href: back, text: 'Back to matter' }),
      el('a', { class: 'cal-source', href: `${back}${back.includes('?') ? '&' : '?'}at=messages`, text: 'Source' }));
    const title = el('h1', { class: 'cal-matter', text: matter.title });
    const line = el('p', { class: 'state-line cal-said', role: 'status', hidden: said === '' }, said);
    if (got?.result !== 'proposal' || got.matter !== matter.id) {
      box.replaceChildren(top, title,
        el('p', { class: 'cal-state', text: 'Calendar proposal' }),
        el('p', { class: 'muted', text: answerWords(got?.result === 'proposal' ? { description: 'This proposal is for another matter.' } : got, help) }),
        el('div', { class: 'cal-actions' }, el('button', { type: 'button', class: 'button', text: 'Try again', onclick: () => void again() })));
      return;
    }
    const state = el('p', { class: 'cal-state' }, got.state === 'added' ? 'Calendar event · ' : 'Calendar proposal · ',
      el('span', { class: `cal-state-word ${look(got.state)}`, text: CALENDAR_STATE_WORDS[got.state] }));
    const parts = [top, title, state];
    if (got.state === 'pending' && editing === got.proposal) {
      parts.push(editForm(box, at, got, again));
    } else {
      parts.push(details(got));
      parts.push(...stateParts(box, at, got, again));
    }
    parts.push(line);
    box.replaceChildren(...parts);
    box.setAttribute('data-shows', matter.id);
    if (said !== '') line.focus?.({ preventScroll: true });
  }

  function details(got) {
    const when = whenWords(got);
    const row = (label, ...value) => el('div', { class: 'cal-row' }, el('dt', { text: label }), el('dd', {}, ...value));
    return el('dl', { class: 'cal-rows' },
      row('Event', el('span', { class: 'cal-value', text: got.title })),
      row('When', el('span', { class: 'cal-value', text: `${when.day}, ${when.times}` }), el('span', { class: 'cal-sub', text: `${when.zone} · ${when.zoneId}` })),
      row('Where', got.place === undefined ? el('span', { class: 'cal-value muted', text: 'Not given' }) : el('span', { class: 'cal-value', text: got.place })),
      row('Calendar', el('span', { class: 'cal-value', text: calendarWords(got, accountName) })),
      row('Guests', got.guests.length === 0
        ? el('span', { class: 'cal-value', text: 'None' })
        : el('ul', { class: 'cal-guests' }, ...got.guests.map((guest) => el('li', { class: 'cal-value', text: guest })))),
    );
  }

  // What follows the details in each state: the buttons while it waits, the
  // check of an add whose outcome is not known, the receipt, or a conflict and
  // the owner's way to close it.
  function stateParts(box, at, got, again) {
    if (got.state === 'conflict' || got.state === 'closed') {
      const record = [
        el('p', { class: `cal-note ${got.state === 'conflict' ? 'cal-unresolved' : ''}`.trim(), text: conflictWords(got.conflict, got.state === 'closed') }),
        el('p', { class: 'cal-sub cal-event-id', text: `Event ${got.conflict.event}` }),
      ];
      if (got.state === 'closed') return record;
      const dismiss = el('button', { type: 'button', class: 'button button-main', text: 'Dismiss' });
      dismiss.addEventListener('click', () => void dismissIt(dismiss, at, got, again));
      return [
        ...record,
        el('p', { class: 'cal-note', text: 'Dismiss closes this proposal here and keeps its record. Dismissing writes nothing to your calendar.' }),
        el('div', { class: 'cal-actions' }, dismiss),
      ];
    }
    if (got.state === 'added') {
      return [
        el('p', { class: 'cal-note' }, el('span', { class: 'cal-ok', text: 'On your calendar. ' }), receiptWords(got.receipt)),
        el('p', { class: 'cal-sub cal-event-id', text: `Event ${got.receipt.event}` }),
      ];
    }
    if (got.state === 'adding') {
      const check = el('button', { type: 'button', class: 'button button-main', text: 'Check calendar' });
      check.addEventListener('click', async () => {
        check.disabled = true;
        check.setAttribute('aria-busy', 'true');
        check.textContent = 'Checking…';
        const answer = await call('event_status', { proposal: got.proposal });
        if (ended(answer)) return;
        if (answer?.result === 'added') notice('The event is on your calendar, exactly as you added it. Nothing was written again.');
        // A conflict is drawn as its own state, which says what was found.
        void again(answer?.result === 'added' || answer?.result === 'conflict' ? '' : answerWords(answer, help));
      });
      return [
        el('p', { class: 'cal-note cal-unresolved', text: unresolvedWords(got.unresolved) }),
        el('div', { class: 'cal-actions' }, check),
      ];
    }
    const blocked = addBlocked(got);
    const add = el('button', { type: 'button', class: 'button button-main', text: 'Add to calendar', disabled: blocked !== null, 'aria-describedby': blocked === null ? null : 'cal-blocked' });
    add.addEventListener('click', () => void addIt(add, at, got, again));
    const edit = el('button', { type: 'button', class: 'button', text: 'Edit', onclick: () => { editing = got.proposal; void again(); } });
    const dismiss = el('button', { type: 'button', class: 'button', text: 'Dismiss' });
    dismiss.addEventListener('click', () => void dismissIt(dismiss, at, got, again));
    return [
      el('p', { class: 'cal-note', text: NO_INVITES }),
      blocked === null ? null : el('p', { class: 'cal-note cal-blocked', id: 'cal-blocked', text: blocked }),
      el('div', { class: 'cal-actions' }, add, edit, dismiss),
    ].filter(Boolean);
  }

  async function addIt(button, at, got, again) {
    const key = `${got.proposal}@${got.version}`;
    if (!adds.has(key)) adds.set(key, crypto.randomUUID());
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
    button.textContent = 'Adding…';
    const answer = await change('event_add', { proposal: got.proposal, version: got.version, request_id: adds.get(key) });
    if (ended(answer)) return;
    if (answer?.result === 'added') {
      notice('Added to your calendar. Nobody was invited.');
      void again();
    } else if (answer?.result === 'add_unknown' || answer?.result === 'conflict') {
      // The unresolved or conflict state says it all, with what can be done under it.
      void again();
    } else if (answer?.result === 'changed_since') {
      void again(answerWords(answer, help));
    } else {
      // Nothing was claimed: a later press is a new request.
      if (answer?.result !== 'unavailable') adds.delete(key);
      void again(answerWords(answer, help));
    }
  }

  async function dismissIt(button, at, got, again) {
    button.disabled = true;
    const answer = await change('event_dismiss', { proposal: got.proposal, request_id: crypto.randomUUID() });
    if (ended(answer)) return;
    if (answer?.result === 'dismissed') {
      notice(answer.state === 'closed'
        ? 'The proposal was closed. Dismissing wrote nothing to your calendar, and the event there was left in place.'
        : 'The proposal was dismissed. Nothing was written to a calendar.');
      location.hash = at.back;
      return;
    }
    void again(answerWords(answer, help));
  }

  // The edit form: every field of the proposal, still waiting when saved.
  function editForm(box, at, got, again) {
    const [date, start] = got.start.split('T');
    const end = got.end.split('T')[1];
    const field = (label, input) => el('label', { class: 'cal-field' }, el('span', { class: 'field-label', text: label }), input);
    const inputs = {
      title: el('input', { type: 'text', name: 'title', value: got.title, maxlength: 200, required: true }),
      date: el('input', { type: 'date', name: 'date', value: date, required: true }),
      start: el('input', { type: 'time', name: 'start', value: start, required: true }),
      end: el('input', { type: 'time', name: 'end', value: end, required: true }),
      time_zone: el('input', { type: 'text', name: 'time_zone', value: got.time_zone, maxlength: 64, required: true, spellcheck: 'false', autocomplete: 'off' }),
      place: el('input', { type: 'text', name: 'place', value: got.place ?? '', maxlength: 300 }),
      guests: el('input', { type: 'text', name: 'guests', value: got.guests.join(', '), inputmode: 'email', spellcheck: 'false', autocomplete: 'off' }),
    };
    const save = el('button', { type: 'submit', class: 'button button-main', text: 'Save' });
    const cancel = el('button', { type: 'button', class: 'button', text: 'Cancel', onclick: () => { editing = null; void again(); } });
    const form = el('form', { class: 'cal-edit', 'aria-label': 'Edit the proposal' },
      field('Event', inputs.title),
      el('div', { class: 'cal-when' }, field('Date', inputs.date), field('Starts', inputs.start), field('Ends', inputs.end)),
      field('Time zone', inputs.time_zone),
      field('Where', inputs.place),
      field('Guests', inputs.guests),
      el('p', { class: 'cal-sub', text: 'Saving keeps it waiting for you. Nothing is written to a calendar until you add it.' }),
      el('div', { class: 'cal-actions' }, save, cancel));
    form.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        editing = null;
        void again();
      }
    });
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      // An end at or before the start is taken as the next day.
      const endsOn = inputs.end.value <= inputs.start.value ? nextDay(inputs.date.value) : inputs.date.value;
      const wanted = {
        title: inputs.title.value.trim(),
        start: `${inputs.date.value}T${inputs.start.value}`,
        end: `${endsOn}T${inputs.end.value}`,
        time_zone: inputs.time_zone.value.trim(),
        place: inputs.place.value.trim(),
        guests: inputs.guests.value.trim(),
      };
      const was = { title: got.title, start: got.start, end: got.end, time_zone: got.time_zone, place: got.place ?? '', guests: got.guests.join(', ') };
      const changed = Object.fromEntries(Object.entries(wanted).filter(([name, value]) => value !== was[name]));
      if (Object.keys(changed).length === 0) {
        editing = null;
        void again();
        return;
      }
      save.disabled = true;
      save.setAttribute('aria-busy', 'true');
      save.textContent = 'Saving…';
      const answer = await change('event_edit', { proposal: got.proposal, version: got.version, ...changed, request_id: crypto.randomUUID() });
      if (ended(answer)) return;
      if (answer?.result === 'edited') {
        editing = null;
        void again('Saved. It is still waiting for you; nothing was written to a calendar.');
      } else if (answer?.result === 'changed_since' || answer?.result === 'not_pending') {
        editing = null;
        void again(answerWords(answer, help));
      } else {
        save.disabled = false;
        save.removeAttribute('aria-busy');
        save.textContent = 'Save';
        const said = form.querySelector('.cal-said') ?? el('p', { class: 'state-line cal-said', role: 'status' });
        said.textContent = answerWords(answer, help);
        form.append(said);
      }
    });
    queueMicrotask(() => inputs.title.focus({ preventScroll: true }));
    return form;
  }

  function forget() {
    shown = { box: null, key: null };
    editing = null;
    drawn += 1;
  }

  return { summary, page, forget };
}

function nextDay(day) {
  const [year, month, date] = day.split('-').map(Number);
  const next = new Date(Date.UTC(year, month - 1, date + 1));
  return next.toISOString().slice(0, 10);
}
