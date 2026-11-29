// The screen: the Brief, a matter's page, and Settings. Every control calls
// one operation and shows what it returned. The screen never talks to the
// database and never runs a command: it only calls operations. Nothing an
// operation returns is ever written into the page as HTML: every word is set
// as text.

export const OPERATION_PATH = '/api/';

// The request the screen sends for one operation. The session travels as a
// cookie the browser keeps, which this script cannot read.
export function requestFor(operation, input) {
  return {
    path: OPERATION_PATH + operation,
    init: {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify(input),
    },
  };
}

// What to do about a result. A result says what was found, and the advice is
// the screen's. A result with no advice here needs none.
export const ADVICE = {
  not_signed_in: 'Sign in with the password first.',
  not_allowed: 'This needs a sign-in at a higher level.',
  switched_off: 'Switch the agent on again from a signed-in device.',
  invalid_input: 'Check what was typed and try again.',
  request_id_reused: 'Load the page again and repeat the step.',
  changed_since: 'Load the page again to see the change, then repeat the step.',
  unavailable: 'Try again in a moment.',
  set: 'Every other device needs to sign in again, with the new password.',
  wrong_code: 'Check the set-up code. A code works once. To set the password again, put a new set-up code in the install first.',
  wrong_password: 'Check the password and try again. Too many wrong tries in a row lock the password for a while.',
  locked_out: 'Wait until the time shown, then try again. A device that is already signed in keeps working.',
  signed_out: 'Sign in again to carry on from this device.',
  created: 'Copy the token now and give it to the agent. It is not shown again. A lost token is replaced by making a new agent.',
  name_taken: 'Choose another name.',
  unknown_agent: 'List the agents and copy the ID from there.',
  unknown_matter: 'Go back to the Brief and open the matter again.',
  unknown_link: 'Load the matter again to see what it holds now.',
  unknown_person: 'Load the matter again to see who is on it now.',
  same_matter: 'Pick a different matter to move it to.',
  run_open_elsewhere: 'Wait for that run to end, or stop it from the Brief.',
  run_ended: 'That run is not open now. Ask for the sort status to see what is.',
  not_in_run: 'Ask for the next messages to see what this run still has to sort.',
  owner_field: 'Nothing more is needed. Do not record the message again.',
  matter_dismissed: 'Record the message on a new matter if it needs you, or as no action if it does not.',
  too_long: 'Shorten that text and record the message again.',
  unknown_run: 'Copy the run ID from the sort status.',
  not_held: 'Load the held list again to see what is held now.',
  unknown_message: "Copy the message ID from a matter's messages.",
  not_reachable: 'Try again later. Mailboxes says whether the mailbox needs anything.',
  no_google_setup: 'Fill in the client ID and the client secret of your own Google set-up, then continue.',
  no_key: "Whoever controls the install's hosting account adds the secret SIGN_IN_KEY to it. Then connect the mailbox again.",
  refused: 'Start again from Mailboxes.',
  unknown_account: 'Load Mailboxes again and pick the mailbox from the list.',
  disconnected: 'To read it again, use Sign in again on the mailbox.',
};

// The input of one form: each filled field, as the kind the operation takes.
// An empty field is left out.
export function inputOf(fields) {
  const input = {};
  for (const { name, value, kind } of fields) {
    if (name === '' || value === '') {
      continue;
    }
    if (kind === 'yes_no') {
      input[name] = value === 'true';
    } else if (kind === 'count') {
      input[name] = Number(value);
    } else {
      input[name] = value;
    }
  }
  return input;
}

// The operations the Brief and a matter's page call that change something.
// Each takes a request ID, made up once per change and sent again unchanged
// if the change is tried again.
export const CHANGES = ['matter_edit', 'matter_set_state', 'link_move_message', 'link_accept_person', 'link_remove_person', 'held_release', 'sort_stop', 'account_disconnect'];

export const KIND_NAMES = { money: 'Money', do: 'Do', reply: 'Reply' };
export const MAIN_ACTION_NAMES = { reply: 'Reply', schedule: 'Schedule', contact: 'Contact' };
// What the quiet line under a matter's heading says, when its main action
// opened it. Preparing these comes with a later piece.
export const MAIN_ACTION_LATER = {
  reply: 'Preparing a reply comes with a later piece. The messages are below.',
  schedule: 'Preparing an event comes with a later piece. The messages are below.',
  contact: 'Preparing a contact change comes with a later piece. The messages are below.',
};
const STATE_NAMES = { open: 'Open', waiting: 'Waiting', snoozed: 'Snoozed', done: 'Done', dismissed: 'Dismissed' };

// A lane as the screen shows it: a capital first letter, dashes as spaces.
export function laneName(lane) {
  const words = lane.replaceAll('-', ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

// A lane as it is stored, from what the person typed.
export function laneOf(typed) {
  return typed.trim().toLowerCase().replace(/\s+/g, '-');
}

function dayName(date) {
  const [year, month, day] = date.split('-').map(Number);
  return new Date(year, month - 1, day).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

// The parts of a line's second row: the next action, its timing (the due date
// when the person set one), who owes it, and the lane.
export function lineParts(matter) {
  const parts = [];
  if (matter.next_action !== '') {
    parts.push(matter.next_action);
  }
  if (matter.due !== null) {
    // The person's due date reads the way a timing does.
    parts.push(`due ${dayName(matter.due)}`);
  } else if (matter.timing !== '') {
    parts.push(matter.timing);
  }
  if (matter.owed_by !== '') {
    parts.push(matter.owed_by === 'you' ? 'you' : `waiting on ${matter.owed_by}`);
  }
  return parts;
}

// The times a snooze offers, in the person's own time zone: tomorrow at 8,
// next Monday at 8, or 8 on a day picked.
export function snoozeTimes(now) {
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 8);
  const toMonday = ((8 - now.getDay()) % 7) || 7;
  const monday = new Date(now.getFullYear(), now.getMonth(), now.getDate() + toMonday, 8);
  return { tomorrow: tomorrow.toISOString(), 'next-week': monday.toISOString() };
}

export function snoozeOnDay(day) {
  const [year, month, date] = day.split('-').map(Number);
  return new Date(year, month - 1, date, 8).toISOString();
}

function whenName(at) {
  return new Date(at).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

// How a run ended, in words.
const RUN_ENDS = { finished: 'finished', stopped: 'was stopped', timed_out: 'timed out' };

// The freshness lines at the top of the Brief, from what `sort_status`
// returned. They say how fresh the Brief is and never round it up: an account
// that was never completely sorted says so, and a status that could not be
// loaded says that, never nothing. `agents` are the agents' names, or null.
// `labels` names a mailbox by its ID; an account with no label is shown by
// its ID, with a capital.
export function freshnessLines(status, agents, labels = new Map()) {
  const nameOf = (account) => labels.get(account) ?? laneName(account);
  if (status.result !== 'status') {
    return [{ kind: 'unknown', text: 'How fresh the Brief is could not be loaded.' }];
  }
  if (status.accounts.length === 0) {
    return [{ kind: 'none', text: 'No mail is known to this install yet.' }];
  }
  const lines = [];
  const sorted = (account) => {
    const last = account.last_complete_sort;
    return last === null ? 'never completely sorted' : `last complete sort ${whenName(last.at)} (${whoName(last.by, agents)})`;
  };
  // Two accounts share a line only when their last complete sort is the same
  // one: the same run at the same time by the same caller, or none for both.
  // Two different sorts that happen to print alike keep a line each.
  const same = (a, b) => (a === null || b === null ? a === b : a.run === b.run && a.at === b.at && a.by === b.by);
  const first = status.accounts[0].last_complete_sort;
  if (status.accounts.every((account) => same(account.last_complete_sort, first))) {
    const words = sorted(status.accounts[0]);
    lines.push({ kind: 'sorted', text: words.charAt(0).toUpperCase() + words.slice(1) });
  } else {
    for (const account of status.accounts) {
      lines.push({ kind: 'sorted', text: `${nameOf(account.account)}: ${sorted(account)}` });
    }
  }
  // How many messages are still to sort, and how many are held, each by
  // account. "To sort" is the word for messages with no outcome yet: Waiting
  // is a state the person gives a matter, and is the chip above.
  const byAccount = (label, field) => {
    const total = status.accounts.reduce((sum, account) => sum + account[field], 0);
    const where = status.accounts.filter((account) => account[field] > 0).map((account) => `${nameOf(account.account)} ${account[field]}`);
    return total === 0 ? `${label} 0` : `${label} ${total}: ${where.join(', ')}`;
  };
  const held = status.accounts.reduce((sum, account) => sum + account.held, 0);
  lines.push({ kind: 'counts', text: byAccount('To sort', 'waiting'), held, heldText: byAccount('Held', 'held') });
  for (const account of status.accounts) {
    const attempt = account.last_attempt;
    // A last attempt that left something unsorted is said, so a low count
    // never looks like a finished sort.
    if (attempt !== null && !attempt.complete && account.waiting > 0) {
      lines.push({ kind: 'attempt', text: `${nameOf(account.account)}: the last sort ${RUN_ENDS[attempt.ended]} ${whenName(attempt.at)} and left mail to sort` });
    }
  }
  if (status.run !== null) {
    lines.push({ kind: 'run', text: `A sort is running (${whoName(status.run.by, agents)}), since ${whenName(status.run.started_at)}`, run: status.run.id });
  }
  return lines;
}

// One held message as the held list shows it. A held message has no words of
// its own here: Diligent keeps its IDs and the reason, not its subject.
export function heldLine(message, agents) {
  return {
    title: `${laneName(message.account)} ${message.kind} from ${whenName(message.happened_at)}`,
    reason: message.reason,
    by: `Held by ${whoName(message.held_by, agents)}, ${whenName(message.held_at)}`,
  };
}

// What the person is typing into a field of a matter's page, kept while the
// page is redrawn. The key names the matter and the field. Each draft notes
// the version of the matter it was begun on.
export function keepDraft(drafts, key, value, version) {
  const begun = drafts.get(key);
  drafts.set(key, { value, version: begun === undefined ? version : begun.version });
}

// After a change this page made itself, the drafts of that matter that were
// begun on the version the page showed move on to the version the change made.
// So a control says the matter changed only when someone else changed it.
export function rebaseDrafts(drafts, matter, from, to) {
  for (const [key, draft] of drafts) {
    if (key.startsWith(`${matter}:`) && draft.version === from) {
      draft.version = to;
    }
  }
}

// After a save that was made. The draft is let go only when it still holds
// what was sent. The control stays open while a save is on its way, so the
// person may have typed more since: then the draft is kept, and counts as
// begun on the version the save made.
export function settleDraft(drafts, key, sent, version) {
  const draft = drafts.get(key);
  if (draft === undefined) {
    return;
  }
  if (draft.value === sent) {
    drafts.delete(key);
  } else {
    draft.version = version;
  }
}

// What a field's edit says when the matter changed since the draft was begun.
export function draftNote(draft, version) {
  return draft !== undefined && draft.version !== version ? 'This matter changed while you were typing. What you typed is kept.' : null;
}

// ---------------------------------------------------------------------------
// Calling operations.

async function call(operation, input = {}) {
  const sent = CHANGES.includes(operation) && input.request_id === undefined ? { ...input, request_id: crypto.randomUUID() } : input;
  const { path, init } = requestFor(operation, sent);
  try {
    const response = await fetch(path, init);
    return await response.json();
  } catch {
    // The install did not answer as it should. Whether anything changed is not known.
    return { result: 'unavailable', description: 'The install did not answer.' };
  }
}

// Calls a change, and if the install did not answer, sends it once more with
// the same request ID, which rule 5 of the target map makes safe.
async function change(operation, input) {
  const sent = { ...input, request_id: crypto.randomUUID() };
  const first = await call(operation, sent);
  return first.result === 'unavailable' ? call(operation, sent) : first;
}

// ---------------------------------------------------------------------------
// Building the page from data. Every word is set as text.

function el(tag, attributes = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) {
    if (value === false || value === undefined || value === null) {
      continue;
    }
    if (name === 'text') {
      node.textContent = value;
    } else if (name.startsWith('on')) {
      node.addEventListener(name.slice(2), value);
    } else if (value === true) {
      node.setAttribute(name, '');
    } else {
      node.setAttribute(name, String(value));
    }
  }
  node.append(...children.filter((child) => child !== null && child !== undefined));
  return node;
}

const SVG = 'http://www.w3.org/2000/svg';

// The screen's own icons, drawn as plain shapes: three dots for more, and
// a check for Done.
function icon(name) {
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', 'icon');
  if (name === 'more') {
    for (const x of [3, 8, 13]) {
      const dot = document.createElementNS(SVG, 'circle');
      dot.setAttribute('cx', String(x));
      dot.setAttribute('cy', '8');
      dot.setAttribute('r', '1.4');
      dot.setAttribute('fill', 'currentColor');
      svg.append(dot);
    }
    return svg;
  }
  const path = document.createElementNS(SVG, 'path');
  path.setAttribute('fill', 'none');
  path.setAttribute('stroke', 'currentColor');
  path.setAttribute('stroke-width', '1.5');
  path.setAttribute('stroke-linecap', 'round');
  path.setAttribute('stroke-linejoin', 'round');
  path.setAttribute('d', 'M3 8.5 6.5 12 13 4.5');
  svg.append(path);
  return svg;
}

function say(target, answer) {
  const words = [answer.description, ADVICE[answer.result]].filter(Boolean).join(' ');
  target.textContent = words;
  target.hidden = words === '';
}

const notice = { timer: 0 };

// A short notice at the foot of the screen, with an Undo when one is given.
function showNotice(text, undo) {
  const box = document.querySelector('[data-notice]');
  const button = box.querySelector('[data-notice-undo]');
  box.querySelector('[data-notice-text]').textContent = text;
  button.hidden = undo === undefined;
  button.onclick = undo === undefined ? null : () => {
    box.hidden = true;
    void undo();
  };
  box.hidden = false;
  clearTimeout(notice.timer);
  notice.timer = setTimeout(() => {
    box.hidden = true;
  }, 8000);
}

function showAnswer(answer) {
  showNotice([answer.description, ADVICE[answer.result]].filter(Boolean).join(' '));
}

// ---------------------------------------------------------------------------
// The Brief.

const view = { lane: '', waiting: false, lanes: [], agents: null, drafts: new Map() };

function readRoute() {
  const [path, query = ''] = location.hash.replace(/^#/, '').split('?');
  return { path: path || '/', params: new URLSearchParams(query) };
}

function briefHash(lane, waiting) {
  const params = new URLSearchParams();
  if (lane !== '') {
    params.set('lane', lane);
  }
  if (waiting) {
    params.set('show', 'waiting');
  }
  const query = params.toString();
  return query === '' ? '#/' : `#/?${query}`;
}

function lineOf(matter) {
  const main = MAIN_ACTION_NAMES[matter.main_action];
  const meta = el('p', { class: 'meta' });
  for (const part of lineParts(matter)) {
    meta.append(el('span', { text: part }));
  }
  const page = `#/matter/${matter.id}`;
  return el(
    'li',
    { class: 'line' },
    el('div', { class: 'line-head' }, el('a', { class: 'line-title', href: page, text: matter.title }), el('span', { class: 'lane', text: laneName(matter.lane) })),
    meta,
    el(
      'div',
      { class: 'controls' },
      main === undefined
        ? el('span', { class: 'control-gap' })
        : el('a', { class: 'button button-main', href: `${page}?from=${matter.main_action}`, text: main }),
      el(
        'button',
        { type: 'button', class: 'button button-plain', 'aria-label': `Done: ${matter.title}`, onclick: () => void markDone(matter) },
        icon('done'),
        el('span', { text: 'Done' }),
      ),
      el('a', { class: 'button button-plain', href: `${page}?at=messages`, 'aria-label': `Source: ${matter.title}`, text: 'Source' }),
      el(
        'button',
        { type: 'button', class: 'button button-plain button-icon', 'aria-label': `More for ${matter.title}`, 'aria-haspopup': 'true', onclick: () => openMore(matter) },
        icon('more'),
      ),
    ),
  );
}

async function markDone(matter) {
  const answer = await change('matter_set_state', { matter: matter.id, to: 'done' });
  if (answer.result !== 'changed' && answer.result !== 'already_so') {
    showAnswer(answer);
    return;
  }
  await renderBrief();
  showNotice(`Done: ${matter.title}.`, undoFor(matter, answer, { to: 'done' }));
}

// What Undo asks for to put a matter back as it was before a change: open,
// waiting, or snoozed until the same time when that time is still to come. A
// snooze whose time has come had put the matter on the Brief, so it goes back
// open.
export function undoInput(matter, now) {
  if (matter.state === 'waiting') {
    return { to: 'waiting' };
  }
  if (matter.state === 'snoozed' && new Date(matter.snoozed_until) > now) {
    return { to: 'snoozed', until: matter.snoozed_until };
  }
  return { to: 'open' };
}

// Whether a notice offers Undo: only when the change was made and Undo would
// change the matter back. A notice never offers an Undo that changes nothing.
export function offersUndo(matter, answer, made, now) {
  if (answer.result !== 'changed') {
    return false;
  }
  const back = undoInput(matter, now);
  return back.to !== made.to || back.until !== made.until;
}

// The Undo of a notice: the ordinary change of state back, recorded like any
// other change. Undefined when there is nothing to undo.
function undoFor(matter, answer, made) {
  if (!offersUndo(matter, answer, made, new Date())) {
    return undefined;
  }
  return async () => {
    const back = await change('matter_set_state', { matter: matter.id, ...undoInput(matter, new Date()) });
    if (back.result !== 'changed' && back.result !== 'already_so') {
      showAnswer(back);
    }
    await rerender();
  };
}

// How a matter's page shows its state: the badge, whether its main control
// is Done or Reopen, and whether "more" offers the way back to the Brief. A
// snoozed matter whose time has come is on the Brief, and says so.
export function pageState(matter, now) {
  if (matter.state === 'done' || matter.state === 'dismissed') {
    return { badge: STATE_NAMES[matter.state], kind: matter.state, main: 'reopen', offerBack: false };
  }
  if (matter.state === 'snoozed') {
    return new Date(matter.snoozed_until) > now
      ? { badge: `Snoozed until ${whenName(matter.snoozed_until)}`, kind: 'snoozed', main: 'done', offerBack: true }
      : { badge: 'On the Brief', kind: 'open', main: 'done', offerBack: false };
  }
  return { badge: STATE_NAMES[matter.state], kind: matter.state, main: 'done', offerBack: matter.state === 'waiting' };
}

// The line an empty Brief shows, about the filter that is chosen.
export function emptyLine(lane, waiting) {
  if (lane === '') {
    return waiting ? 'Nothing is marked waiting.' : 'Nothing needs you right now.';
  }
  return waiting ? `Nothing in ${laneName(lane)} is marked waiting.` : `Nothing in ${laneName(lane)} needs you right now.`;
}

// A person's name as a matter's page shows it. A person that could not be
// loaded is not shown as gone.
export function personName(found) {
  if (found.result === 'person') {
    return found.person.name;
  }
  return found.result === 'unknown_person' ? 'A person no longer on record' : 'A name that could not be loaded';
}

let moreFor = null;

function openMore(matter) {
  moreFor = matter;
  const sheet = document.getElementById('more');
  sheet.querySelector('[data-more-title]').textContent = matter.title;
  // A matter that is off the Brief is offered the way back instead.
  const back = pageState(matter, new Date()).offerBack;
  const waiting = sheet.querySelector('[data-more="waiting"], [data-more="open"]');
  waiting.dataset.more = back ? 'open' : 'waiting';
  waiting.textContent = back ? 'Back on the Brief' : 'Mark waiting';
  const day = sheet.querySelector('[data-more-day]');
  const now = new Date();
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  day.min = `${tomorrow.getFullYear()}-${String(tomorrow.getMonth() + 1).padStart(2, '0')}-${String(tomorrow.getDate()).padStart(2, '0')}`;
  day.value = '';
  sheet.showPopover();
  sheet.querySelector('.sheet-item').focus();
}

async function chooseMore(choice) {
  const sheet = document.getElementById('more');
  const matter = moreFor;
  if (choice === 'cancel' || matter === null) {
    sheet.hidePopover();
    return;
  }
  let input;
  let words;
  if (choice === 'waiting' || choice === 'dismissed' || choice === 'open') {
    input = { matter: matter.id, to: choice };
    words = { waiting: `Marked waiting: ${matter.title}.`, dismissed: `Dismissed: ${matter.title}.`, open: `Back on the Brief: ${matter.title}.` }[choice];
  } else {
    const day = sheet.querySelector('[data-more-day]').value;
    if (choice === 'day' && day === '') {
      sheet.querySelector('[data-more-day]').focus();
      return;
    }
    const until = choice === 'day' ? snoozeOnDay(day) : snoozeTimes(new Date())[choice];
    input = { matter: matter.id, to: 'snoozed', until };
    words = `Snoozed until ${whenName(until)}: ${matter.title}.`;
  }
  sheet.hidePopover();
  const answer = await change('matter_set_state', input);
  if (answer.result !== 'changed' && answer.result !== 'already_so') {
    showAnswer(answer);
    return;
  }
  rebaseDrafts(view.drafts, matter.id, matter.version, answer.matter.version);
  await rerender();
  showNotice(words, undoFor(matter, answer, input));
}

function renderChips(answer) {
  const lanes = document.querySelector('[data-lanes]');
  lanes.replaceChildren(
    ...answer.lanes.map((lane) =>
      el('button', { type: 'button', class: 'chip', 'data-lane': lane, 'aria-pressed': String(view.lane === lane), text: laneName(lane) }),
    ),
  );
  document.querySelector('.chip[data-lane=""]').setAttribute('aria-pressed', String(view.lane === ''));
  const waiting = document.querySelector('[data-waiting]');
  waiting.setAttribute('aria-pressed', String(view.waiting));
  document.querySelector('[data-waiting-count]').textContent = String(answer.counts.waiting);
  // A chosen chip the row has scrolled past is brought into view.
  for (const chip of document.querySelectorAll('.chip[aria-pressed="true"]')) {
    chip.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }
}

async function renderBrief() {
  const state = document.querySelector('[data-brief-state]');
  const retry = document.querySelector('[data-retry]');
  const groups = document.querySelector('[data-groups]');
  const input = {};
  if (view.lane !== '') {
    input.lane = view.lane;
  }
  if (view.waiting) {
    input.show = 'waiting';
  }
  const answer = await call('brief_list', input);
  retry.hidden = true;
  if (answer.result === 'not_signed_in') {
    location.hash = '#/settings?signin=1';
    return;
  }
  if (answer.result !== 'brief') {
    state.textContent = 'The Brief could not be loaded.';
    state.hidden = false;
    retry.hidden = false;
    groups.replaceChildren();
    return;
  }
  view.lanes = answer.lanes;
  renderChips(answer);
  await renderFreshness();
  const shown = answer.groups.filter((group) => group.count > 0);
  if (shown.length === 0) {
    state.textContent = emptyLine(view.lane, view.waiting);
    state.hidden = false;
  } else {
    state.hidden = true;
  }
  groups.replaceChildren(
    ...shown.map((group) =>
      el(
        'section',
        { class: 'group', 'aria-labelledby': `group-${group.kind}` },
        el('h2', { id: `group-${group.kind}`, class: 'group-title' }, el('span', { text: KIND_NAMES[group.kind] }), el('span', { class: 'count', text: String(group.count) })),
        el('ul', { class: 'lines' }, ...group.matters.map(lineOf)),
      ),
    ),
  );
}

// The freshness lines at the top of the Brief: sorting's own numbers, asked
// for with `sort_status`. Held opens the held list, and a running sort has
// its Stop.
async function renderFreshness() {
  const box = document.querySelector('[data-freshness]');
  const [status, listed] = await Promise.all([call('sort_status'), call('account_list')]);
  const whos = status.result !== 'status' ? [] : [...status.accounts.map((account) => account.last_complete_sort?.by), status.run?.by].filter((who) => typeof who === 'string');
  view.agents = await agentNamesFor(whos, view.agents, loadAgents);
  const mailboxes = listed.result === 'listed' ? listed.accounts : null;
  box.replaceChildren(
    ...mailLines(status, mailboxes).map((line) => el('p', { class: `fresh fresh-${line.kind}` }, el('span', { text: line.text }))),
    ...freshnessLines(status, view.agents, new Map((mailboxes ?? []).map((mailbox) => [mailbox.id, mailbox.label]))).map((line) => {
      const row = el('p', { class: `fresh fresh-${line.kind}` }, el('span', { text: line.text }));
      if (line.kind === 'counts') {
        row.append(el('span', { class: 'fresh-dot', 'aria-hidden': 'true', text: '\u00b7' }), line.held === 0 ? el('span', { text: line.heldText }) : el('a', { class: 'fresh-link', href: '#/held', text: line.heldText }));
      }
      if (line.kind === 'run') {
        // Stop names the run this line shows. If that run has ended since, and
        // another has opened, Stop stops nothing.
        row.append(el('button', { type: 'button', class: 'button button-quiet fresh-stop', text: 'Stop', onclick: () => void stopRun(line.run) }));
      }
      return row;
    }),
  );
}

async function stopRun(run) {
  const answer = await change('sort_stop', { run });
  if (answer.result === 'receipt') {
    showNotice(answer.receipt.complete ? 'The sort was stopped. Nothing was left to sort.' : 'The sort was stopped. What it had not sorted is still to sort.');
  } else {
    showAnswer(answer);
  }
  await rerender();
}

// ---------------------------------------------------------------------------
// The held list: the messages an agent held for the person, each with its
// reason, and the way to send one back to be sorted.

async function renderHeld() {
  const state = document.querySelector('[data-held-state]');
  const list = document.querySelector('[data-held]');
  const listed = await call('held_list');
  if (listed.result === 'not_signed_in') {
    location.hash = '#/settings?signin=1';
    return;
  }
  if (listed.result !== 'listed') {
    state.textContent = 'The held list could not be loaded.';
    state.hidden = false;
    list.replaceChildren(el('button', { type: 'button', class: 'button', text: 'Try again', onclick: () => void rerender() }));
    return;
  }
  view.agents = await agentNamesFor(listed.held.map((message) => message.held_by), view.agents, loadAgents);
  state.textContent = listed.held.length === 0 ? 'Nothing is held.' : listed.description;
  state.hidden = false;
  list.replaceChildren(
    ...listed.held.map((message) => {
      const line = heldLine(message, view.agents);
      return el(
        'li',
        { class: 'held' },
        el('p', { class: 'held-title', text: line.title }),
        el('blockquote', { text: line.reason }),
        el('p', { class: 'muted', text: line.by }),
        el('button', {
          type: 'button',
          class: 'button',
          text: 'Send back to be sorted',
          onclick: async () => {
            const answer = await change('held_release', { message: message.id });
            if (answer.result === 'released') {
              showNotice('Sent back. It will be sorted again.');
            } else {
              showAnswer(answer);
            }
            await rerender();
          },
        }),
      );
    }),
  );
}

// ---------------------------------------------------------------------------
// A matter's page.

// The agents' names, or null when they could not be loaded.
async function loadAgents() {
  const listed = await call('agent_list');
  return listed.result === 'listed' ? new Map(listed.agents.map((agent) => [`agent:${agent.id}`, agent.name])) : null;
}

// The names for the agents in `whos`. The list kept from earlier is used when
// it holds them all. No operation removes an agent, so a name it lacks means
// the list is old: it is loaded once more. Null when it could not be loaded.
export async function agentNamesFor(whos, kept, load) {
  const missing = (names) => whos.some((who) => who.startsWith('agent:') && !names.has(who));
  if (kept !== null && !missing(kept)) {
    return kept;
  }
  return load();
}

// Who made a change, as the history shows it. `agents` is null when their
// names could not be loaded.
export function whoName(who, agents) {
  if (who === 'you') {
    return 'You';
  }
  if (who === 'diligent') {
    return 'Diligent';
  }
  if (agents === null) {
    return 'An agent whose name could not be loaded';
  }
  const name = agents.get(who);
  return name === undefined ? 'An agent whose name could not be loaded' : `Agent ${name}`;
}

// One field edited in place: its value, and an Edit button that turns it
// into a control with Save and Cancel.
//
// What is typed is kept while the page is redrawn: a redraw finds the draft
// under `key` and opens the control again with it. Only Cancel, or a save that
// was made, lets a draft go. When the matter has changed since the draft was
// begun, the control says so.
//
// `shownAs` holds attributes for the value as it is shown, such as the role
// of a heading. They are given here and set on the value itself, because a
// draft that is kept puts the control where the value was: the row this
// returns may hold no value to find.
function editable({ label, shown, control, save, empty, key, version, shownAs = {} }) {
  const value = el('p', { ...shownAs, class: shown === '' ? 'field-value muted' : 'field-value', text: shown === '' ? empty : shown });
  const row = el('div', { class: 'field' });
  const edit = el('button', { type: 'button', class: 'button button-quiet field-button', 'aria-label': `Edit ${label.toLowerCase()}`, text: 'Edit' });
  // One row: the label, the value, and Edit at the right.
  row.append(el('span', { class: 'field-label', text: label }), value, edit);
  const open = (draft) => {
    const form = el('form', { class: 'field-edit' });
    const field = control();
    field.setAttribute('aria-label', label);
    if (draft !== undefined) {
      field.value = draft.value;
    }
    const note = draftNote(draft, version);
    const cancel = el('button', { type: 'button', class: 'button', text: 'Cancel' });
    // The note is there only when there is one: nothing is appended in its place.
    form.append(
      ...(note === null ? [] : [el('p', { class: 'field-note', role: 'status', text: note })]),
      field,
      el('div', { class: 'field-actions' }, el('button', { type: 'submit', class: 'button button-main', text: 'Save' }), cancel),
    );
    field.addEventListener('input', () => keepDraft(view.drafts, key, field.value, version));
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      keepDraft(view.drafts, key, field.value, version);
      void save(field.value);
    });
    cancel.addEventListener('click', () => {
      view.drafts.delete(key);
      form.replaceWith(value);
      edit.hidden = false;
    });
    value.replaceWith(form);
    edit.hidden = true;
    return field;
  };
  edit.addEventListener('click', () => open(undefined).focus());
  const kept = view.drafts.get(key);
  if (kept !== undefined) {
    open(kept);
  }
  return row;
}

async function renderMatter(id, params) {
  const box = document.querySelector('[data-matter]');
  const state = document.querySelector('[data-matter-state]');
  const got = await call('matter_get', { matter: id });
  if (got.result === 'not_signed_in') {
    location.hash = '#/settings?signin=1';
    return;
  }
  if (got.result !== 'matter') {
    say(state, got.result === 'unknown_matter' ? got : { result: '', description: 'The matter could not be loaded.' });
    box.replaceChildren(el('button', { type: 'button', class: 'button', text: 'Try again', onclick: () => void rerender() }));
    return;
  }
  const { matter } = got;
  const [agents, others, people] = await Promise.all([
    agentNamesFor(got.history.map((line) => line.who), view.agents, loadAgents).then((names) => {
      view.agents = names;
      return names;
    }),
    otherMatters(matter.id),
    Promise.all(got.people.map(async (link) => ({ ...link, found: await call('person_get', { person: link.person }) }))),
  ]);

  const draftKey = (field) => `${matter.id}:${field}`;

  // Saves one field, and shows the matter as it now is. `typed` is what the
  // control held when the save was sent. What was typed is let go only when
  // the save was made and nothing more was typed while it was on its way. If
  // the matter changed first, the page is shown as it is now with what was
  // typed still in its control.
  async function save(field, value, typed) {
    const answer = await change('matter_edit', { matter: matter.id, version: matter.version, [field]: value });
    if (answer.result === 'changed_since') {
      showNotice('Someone changed this matter first. What you typed is kept.');
    } else if (answer.result !== 'changed' && answer.result !== 'already_so') {
      showAnswer(answer);
      return;
    } else {
      settleDraft(view.drafts, draftKey(field), typed, answer.matter.version);
      rebaseDrafts(view.drafts, matter.id, matter.version, answer.matter.version);
    }
    await rerender();
  }

  async function setState(to, until) {
    const answer = await change('matter_set_state', until === undefined ? { matter: matter.id, to } : { matter: matter.id, to, until });
    if (answer.result !== 'changed' && answer.result !== 'already_so') {
      showAnswer(answer);
      return;
    }
    rebaseDrafts(view.drafts, matter.id, matter.version, answer.matter.version);
    await rerender();
  }

  const later = MAIN_ACTION_LATER[params.get('from') ?? ''];
  const shown = pageState(matter, new Date());
  const stateRow = el(
    'div',
    { class: 'state-row' },
    el('span', { class: `badge badge-${shown.kind}`, text: shown.badge }),
    shown.main === 'reopen'
      ? el('button', { type: 'button', class: 'button', text: 'Reopen', onclick: () => void setState('open') })
      : el('button', { type: 'button', class: 'button', onclick: () => void setState('done') }, icon('done'), el('span', { text: 'Done' })),
    shown.main === 'reopen'
      ? null
      : el('button', { type: 'button', class: 'button button-icon', 'aria-label': 'More for this matter', 'aria-haspopup': 'true', onclick: () => openMore(matter) }, icon('more')),
  );

  const title = editable({
    label: 'Title',
    key: draftKey('title'),
    version: matter.version,
    shown: matter.title,
    empty: '',
    control: () => el('input', { type: 'text', value: matter.title, maxlength: 200, required: true }),
    save: (value) => save('title', value.trim(), value),
    shownAs: { role: 'heading', 'aria-level': '1' },
  });
  title.classList.add('field-title');

  const kind = editable({
    label: 'Kind',
    key: draftKey('kind'),
    version: matter.version,
    shown: KIND_NAMES[matter.kind],
    empty: '',
    control: () => {
      const select = el('select', {});
      for (const [value, name] of Object.entries(KIND_NAMES)) {
        select.append(el('option', { value, selected: value === matter.kind, text: name }));
      }
      return select;
    },
    save: (value) => save('kind', value, value),
  });
  const lane = editable({
    label: 'Lane',
    key: draftKey('lane'),
    version: matter.version,
    shown: laneName(matter.lane),
    empty: '',
    control: () => {
      // One list of the lanes in use, made anew each time the control opens.
      document.getElementById('lanes-in-use')?.remove();
      document.body.append(el('datalist', { id: 'lanes-in-use' }, ...view.lanes.map((name) => el('option', { value: laneName(name) }))));
      return el('input', { type: 'text', value: laneName(matter.lane), list: 'lanes-in-use', maxlength: 40, required: true, autocomplete: 'off' });
    },
    save: (value) => save('lane', laneOf(value), value),
  });
  const due = editable({
    label: 'Due',
    key: draftKey('due'),
    version: matter.version,
    shown: matter.due === null ? '' : dayName(matter.due),
    empty: 'No due date',
    control: () => el('input', { type: 'date', value: matter.due ?? '' }),
    save: (value) => save('due', value, value),
  });
  const notes = editable({
    label: 'Notes',
    key: draftKey('notes'),
    version: matter.version,
    shown: matter.notes,
    empty: 'No notes',
    control: () => {
      const area = el('textarea', { rows: 4, maxlength: 2000 });
      area.value = matter.notes;
      return area;
    },
    save: (value) => save('notes', value.trim(), value),
  });

  const whoList = el(
    'ul',
    { class: 'people' },
    ...people.map((link) => {
      const name = personName(link.found);
      const proposed = link.state === 'proposed';
      return el(
        'li',
        { class: 'person' },
        el('span', { class: 'person-name', text: name }),
        proposed ? el('span', { class: 'badge badge-proposed', text: 'Unconfirmed' }) : null,
        el(
          'span',
          { class: 'person-actions' },
          proposed
            ? el('button', {
                type: 'button',
                class: 'button',
                'aria-label': `Accept ${name}`,
                text: 'Accept',
                onclick: async () => {
                  const answer = await change('link_accept_person', { link: link.link });
                  if (answer.result !== 'accepted' && answer.result !== 'already_so') showAnswer(answer);
                  await rerender();
                },
              })
            : null,
          el('button', {
            type: 'button',
            class: 'button',
            'aria-label': `Remove ${name}`,
            text: 'Remove',
            onclick: async () => {
              const answer = await change('link_remove_person', { link: link.link });
              if (answer.result !== 'removed' && answer.result !== 'already_so') {
                showAnswer(answer);
              } else {
                showNotice(`${name} was taken off this matter.`);
              }
              await rerender();
            },
          }),
        ),
      );
    }),
  );

  const messages = el(
    'ol',
    { class: 'messages' },
    ...got.messages.map((message) => {
      const item = el(
        'li',
        { class: 'message' },
        el('p', { class: 'message-head' }, el('span', { class: 'message-sender', text: message.sender }), el('time', { datetime: message.sent_at, text: whenName(message.sent_at) })),
        el('blockquote', { text: message.quote }),
      );
      const move = el('button', { type: 'button', class: 'button button-quiet', text: 'Move to another matter' });
      move.addEventListener('click', () => {
        const select = el('select', { 'aria-label': 'Move this message to', required: true }, el('option', { value: '', text: 'Pick a matter' }), ...others.map((other) => el('option', { value: other.id, text: other.title })));
        const form = el('form', { class: 'field-edit' }, select, el('div', { class: 'field-actions' }, el('button', { type: 'submit', class: 'button button-main', text: 'Move' }), el('button', { type: 'button', class: 'button', text: 'Cancel', onclick: () => form.replaceWith(move) })));
        form.addEventListener('submit', async (event) => {
          event.preventDefault();
          if (select.value === '') {
            select.focus();
            return;
          }
          const answer = await change('link_move_message', { link: message.link, to: select.value });
          if (answer.result === 'moved') {
            showNotice(answer.description);
          } else {
            showAnswer(answer);
          }
          await rerender();
        });
        move.replaceWith(form);
        select.focus();
      });
      item.append(move);
      return item;
    }),
  );

  const history = el(
    'ol',
    { class: 'history' },
    ...got.history.map((line) =>
      el('li', {}, el('time', { datetime: line.at, text: whenName(line.at) }), el('span', { class: 'history-who', text: whoName(line.who, agents) }), el('span', { text: line.what })),
    ),
  );

  const parts = [
    title,
    later === undefined ? null : el('p', { class: 'later muted', text: later }),
    stateRow,
    el('section', { class: 'part', 'aria-labelledby': 'summary' }, el('h2', { id: 'summary', text: 'Summary' }), el('p', { text: matter.summary || 'No summary yet.' }), matter.latest_update === '' ? null : el('p', { class: 'latest' }, el('span', { class: 'field-label', text: 'Latest ' }), el('span', { text: matter.latest_update }))),
    el('section', { class: 'part fields', 'aria-label': 'Details' }, kind, lane, due, notes),
    el('section', { class: 'part', 'aria-labelledby': 'with' }, el('h2', { id: 'with', text: 'With' }), people.length === 0 ? el('p', { class: 'muted', text: 'No one is on this matter yet.' }) : whoList),
    el('section', { class: 'part', id: 'messages', 'aria-labelledby': 'messages-title' }, el('h2', { id: 'messages-title', text: 'Messages' }), got.messages.length === 0 ? el('p', { class: 'muted', text: 'No messages are behind this matter now.' }) : messages),
    el('section', { class: 'part', 'aria-labelledby': 'history-title' }, el('h2', { id: 'history-title', text: 'History' }), history),
  ];
  box.replaceChildren(...parts.filter((part) => part !== null));
  state.hidden = true;
  if (params.get('at') === 'messages') {
    document.getElementById('messages').scrollIntoView();
  }
}

// The other matters a message can move to: those on the Brief and those
// marked waiting.
async function otherMatters(id) {
  const [onBrief, waiting] = await Promise.all([call('brief_list'), call('brief_list', { show: 'waiting' })]);
  const all = [onBrief, waiting].filter((answer) => answer.result === 'brief').flatMap((answer) => answer.groups.flatMap((group) => group.matters));
  return all.filter((matter) => matter.id !== id);
}

// ---------------------------------------------------------------------------
// Search: matters in any state, done and dismissed included.

async function renderSearch(words) {
  const input = document.getElementById('search-words');
  const state = document.querySelector('[data-search-state]');
  const found = document.querySelector('[data-found]');
  input.value = words;
  found.replaceChildren();
  if (words === '') {
    state.hidden = true;
    input.focus();
    return;
  }
  const answer = await call('matter_search', { words });
  if (answer.result === 'not_signed_in') {
    location.hash = '#/settings?signin=1';
    return;
  }
  if (answer.result !== 'found') {
    say(state, answer);
    return;
  }
  state.textContent = answer.matters.length === 0 ? 'No matter holds those words.' : '';
  state.hidden = answer.matters.length !== 0;
  found.replaceChildren(
    ...answer.matters.map((matter) =>
      el(
        'li',
        { class: 'line' },
        el('a', { class: 'line-title', href: `#/matter/${matter.id}`, text: matter.title }),
        el(
          'p',
          { class: 'meta' },
          el('span', { class: `badge badge-${matter.state}`, text: STATE_NAMES[matter.state] }),
          el('span', { text: KIND_NAMES[matter.kind] }),
          el('span', { class: 'lane', text: laneName(matter.lane) }),
        ),
      ),
    ),
  );
}

// ---------------------------------------------------------------------------
// Mailboxes.

// The path on this install that Google sends the browser back to.
export const RETURN_PATH = '/connect/google';

const ACCOUNT_STATES = { connected: 'Connected', 'needs-sign-in': 'Needs sign-in', disconnected: 'Disconnected' };

// What the last try of a mail check found for one mailbox, in the screen's
// words. The names are those of the entries `mail_check` answers with.
export const MAIL_TRIES = {
  checked: 'checked',
  needs_sign_in: 'Google rejected its sign-in',
  setup_refused: 'Google refused its Google set-up',
  unreadable: "this install's key cannot open its sign-in",
  not_reachable: 'Gmail could not be reached',
  refused_address: 'Gmail answered with an address elsewhere, which was not followed',
  rate_limited: 'Gmail asked for a wait',
  domain_policy: "the mailbox's organisation does not let Diligent reach Gmail",
  already_checking: 'another check of it was under way',
  later: 'it was left for the next check',
  disconnected: 'it is disconnected',
};

// What to do about each of them. The advice is the screen's.
export const MAIL_ADVICE = {
  needs_sign_in: 'Sign it in again.',
  setup_refused: 'Enter its Google set-up again: the client ID and client secret from your own Google project.',
  unreadable: 'Enter its Google set-up again, as when it was first connected. A key that was changed or lost means every mailbox needs this.',
  not_reachable: 'The next check tries again.',
  refused_address: 'The next check tries again.',
  rate_limited: 'The next check tries again.',
  domain_policy: "Ask the organisation's administrator to let Diligent read its mail, or connect another mailbox.",
  already_checking: 'Wait a few minutes, then check again.',
};

// What the last try says, when it did not finish a check: what it found, and
// when. Null when the last try finished, or is older than the last complete check.
function unfinishedTry(check) {
  const attempt = check?.last_mail_attempt ?? null;
  if (attempt === null || (attempt.result === 'checked' && attempt.complete)) {
    return null;
  }
  const last = check.last_mail_check;
  if (last !== null && last.at >= attempt.at) {
    return null;
  }
  const words = attempt.result === 'checked' ? 'checked in part, with more to come' : (MAIL_TRIES[attempt.result] ?? 'it ended in a way this screen does not know');
  return { result: attempt.result, text: `last try ${whenName(attempt.at)}: ${words}` };
}

function checkedWords(check) {
  const last = check?.last_mail_check ?? null;
  const words = last === null ? 'mail not checked yet' : `mail last checked ${whenName(last.at)}`;
  // While a look back is under way: that it is, and how far back it has got.
  const look = check?.look_back ?? null;
  return look === null ? words : `${words}; still looking back, so far to ${whenName(look.reached)}`;
}

// The lines at the top of the Brief about mail: when each mailbox's mail was
// last checked to the end, and the last try beside it when that try did not
// finish. `mailboxes` are the accounts `account_list` gave, or null when they
// could not be loaded; a disconnected mailbox has no line.
export function mailLines(status, mailboxes) {
  if (status.result !== 'status') {
    return [];
  }
  const checks = new Map(status.accounts.map((account) => [account.account, account]));
  const shown =
    mailboxes === null
      ? status.accounts.filter((account) => account.last_mail_check !== null || account.last_mail_attempt !== null).map((account) => ({ id: account.account, label: account.account }))
      : mailboxes.filter((mailbox) => mailbox.state !== 'disconnected');
  return shown.map((mailbox) => {
    const check = checks.get(mailbox.id);
    const tried = unfinishedTry(check);
    const words = [checkedWords(check), tried?.text].filter(Boolean).join('; ');
    const text = shown.length === 1 ? words : `${mailbox.label}: ${words}`;
    return { kind: tried === null ? 'mail' : 'mail-try', text: text.charAt(0).toUpperCase() + text.slice(1) };
  });
}

// What the notice says after Check now: how many new messages were noticed,
// and what was found for each mailbox that was not checked to the end, with
// the advice for it. `labels` names each mailbox by its ID.
export function mailCheckNotice(answer, labels) {
  if (answer.result !== 'checked') {
    return [answer.description, ADVICE[answer.result]].filter(Boolean).join(' ');
  }
  const noticed = answer.entries.reduce((sum, entry) => sum + entry.noticed, 0);
  const checked = answer.entries.filter((entry) => entry.result === 'checked').length;
  const total = answer.entries.length;
  const said =
    total === 0
      ? 'No mailbox is connected.'
      : checked === 0
        ? `No mailbox could be checked, of ${total}.`
        : `${checked === total ? (total === 1 ? 'The mailbox was checked.' : `All ${total} mailboxes were checked.`) : `${checked} of ${total} mailboxes were checked.`} New messages: ${noticed}.`;
  const parts = [said];
  for (const entry of answer.entries) {
    if (entry.result === 'checked' && entry.complete) {
      continue;
    }
    const name = labels.get(entry.account) ?? entry.account;
    const words = entry.result === 'checked' ? 'checked in part, with more to come on the next check' : (MAIL_TRIES[entry.result] ?? entry.result);
    const wait = entry.result === 'rate_limited' && entry.wait_seconds !== null ? ` It asked for ${entry.wait_seconds} seconds.` : '';
    parts.push(`${name}: ${words}.${wait}`, MAIL_ADVICE[entry.result] ?? '');
  }
  return parts.filter(Boolean).join(' ');
}

// What one mailbox's line says, and which controls it has: Disconnect while
// it holds a sign-in, and Sign in again when it has no working one, or when
// its last try found its Google set-up refused or its sign-in would not open.
export function accountLine(account, check) {
  // A set-up Google refused, or one this install cannot open, would fail the
  // same way again: such a mailbox is offered its Google set-up to enter again.
  const setupAgain = account.state === 'connected' && ['setup_refused', 'unreadable'].includes(unfinishedTry(check)?.result);
  const controls =
    {
      connected: setupAgain ? ['enter_setup', 'disconnect'] : ['disconnect'],
      'needs-sign-in': ['sign_in_again', 'disconnect'],
      disconnected: ['sign_in_again'],
    }[account.state] ?? [];
  return {
    title: account.label,
    address: account.address,
    state: ACCOUNT_STATES[account.state] ?? 'In a state this screen does not know',
    since: whenName(account.state_at),
    // When its mail was last checked, and the last try when it did not finish,
    // with the advice for it. A disconnected mailbox is not checked.
    checked: account.state === 'disconnected' ? null : checkedWords(check).replace(/^m/, 'M'),
    tried: account.state === 'disconnected' ? null : (() => {
      const tried = unfinishedTry(check);
      return tried === null ? null : [`${tried.text.charAt(0).toUpperCase()}${tried.text.slice(1)}.`, MAIL_ADVICE[tried.result] ?? ''].filter(Boolean).join(' ');
    })(),
    controls,
  };
}

// The one line shown after Google sends the browser back. The address names
// one of these, and the line is never taken from the address itself. Whether
// a mailbox is connected is what the list below it says.
export const RETURNED_LINES = {
  connected: 'Google sent you back. Each mailbox below shows its state as it is now.',
  refused: 'Google sent you back, and that sign-in was refused. Nothing was kept from it. Start again from here.',
  invalid_input: 'The return from Google did not carry what it should. Start again from here.',
  unavailable: 'The install could not finish the return from Google. Start again from here.',
};

export function returnedLine(name) {
  return Object.hasOwn(RETURNED_LINES, name) ? RETURNED_LINES[name] : null;
}

// The address of Google's permission page from an answer, only when it is
// Google's own page, or a page of this install, which is where a test
// install's pretend Google is. Anything else is never opened.
export function googlePage(address, here) {
  let url;
  try {
    url = new URL(address);
  } catch {
    return null;
  }
  const google = url.origin === 'https://accounts.google.com' && url.pathname === '/o/oauth2/v2/auth';
  return google || url.origin === here ? url.href : null;
}

// Starts a connection and opens Google's page. The notice is on the same
// view, above every control that calls this.
async function startConnect(input, output) {
  const answer = await call('account_connect_start', input);
  const page = answer.result === 'open_this' ? googlePage(answer.address, location.origin) : null;
  if (page !== null) {
    location.assign(page);
    return;
  }
  show(output, answer.result === 'open_this' ? { result: 'unavailable', description: "The install answered with an address that is not Google's." } : answer);
}

async function renderAccounts(params) {
  document.querySelector('[data-return-address]').textContent = `${location.origin}${RETURN_PATH}`;
  const returned = document.querySelector('[data-accounts-returned]');
  returned.textContent = returnedLine(params.get('returned') ?? '') ?? '';
  returned.hidden = returned.textContent === '';
  const state = document.querySelector('[data-accounts-state]');
  const list = document.querySelector('[data-accounts]');
  const [listed, status] = await Promise.all([call('account_list'), call('sort_status')]);
  if (listed.result === 'not_signed_in') {
    location.hash = '#/settings?signin=1';
    return;
  }
  if (listed.result !== 'listed') {
    state.textContent = 'The mailboxes could not be loaded.';
    state.hidden = false;
    list.replaceChildren(el('button', { type: 'button', class: 'button', text: 'Try again', onclick: () => void rerender() }));
    return;
  }
  state.textContent = listed.accounts.length === 0 ? 'No mailbox is connected yet.' : '';
  state.hidden = state.textContent === '';
  const checks = new Map(status.result === 'status' ? status.accounts.map((account) => [account.account, account]) : []);
  const labels = new Map(listed.accounts.map((account) => [account.id, account.label]));
  // One Check now, for every mailbox, when there is one to check.
  const checkNow = document.querySelector('[data-check-now]');
  checkNow.hidden = !listed.accounts.some((account) => account.state !== 'disconnected');
  checkNow.onclick = async () => {
    checkNow.disabled = true;
    try {
      // A check takes no request ID: one sent again is a new check.
      const answer = await call('mail_check', {});
      await rerender();
      showNotice(mailCheckNotice(answer, labels));
    } finally {
      checkNow.disabled = false;
    }
  };
  list.replaceChildren(
    ...listed.accounts.map((account) => {
      const line = accountLine(account, checks.get(account.id));
      const output = el('output');
      const buttons = line.controls.map((control) =>
        control === 'disconnect'
          ? el('button', {
              type: 'button',
              class: 'button',
              text: 'Disconnect',
              onclick: async () => {
                const answer = await change('account_disconnect', { account: account.id });
                await rerender();
                showAnswer(answer);
              },
            })
          : control === 'enter_setup'
            ? setupForm(account.id, output)
            : el('button', { type: 'button', class: 'button button-main', text: 'Sign in again', onclick: () => void startConnect({ account: account.id }, output) }),
      );
      return el(
        'li',
        { class: 'account' },
        el('p', { class: 'account-title', text: line.title }),
        el('p', { class: 'account-address', text: line.address }),
        el('p', { class: 'meta', text: `${line.state} since ${line.since}` }),
        line.checked === null ? null : el('p', { class: 'meta', 'data-mail-checked': '', text: line.checked }),
        line.tried === null ? null : el('p', { class: 'account-try', 'data-mail-try': '', text: line.tried }),
        el('div', { class: 'account-actions' }, ...buttons),
        output,
      );
    }),
  );
}

// Entering a mailbox's Google set-up again: its client ID and client secret,
// sent once with the mailbox's ID, and on to Google's page. The secret is
// cleared from its field as soon as it is sent, and kept nowhere.
function setupForm(accountId, output) {
  const clientId = el('input', { name: 'client_id', type: 'text', autocomplete: 'off', spellcheck: 'false', maxlength: '200', required: true });
  const secret = el('input', { name: 'client_secret', type: 'password', autocomplete: 'off', maxlength: '200', required: true });
  const form = el(
    'form',
    { class: 'setup-again' },
    el('label', {}, 'Client ID of your Google set-up ', clientId),
    el('label', {}, 'Client secret of your Google set-up ', secret),
    el('button', { type: 'submit', class: 'button button-main', text: 'Continue to Google' }),
  );
  form.onsubmit = async (event) => {
    event.preventDefault();
    const started = startConnect({ account: accountId, client_id: clientId.value, client_secret: secret.value }, output);
    secret.value = '';
    await started;
  };
  return el('details', { class: 'setup-again' }, el('summary', { text: 'Enter the Google set-up again' }), form);
}

// The connect form. The secret is read once and sent once. Its field is
// cleared as soon as it is sent, and it is kept nowhere: not in a draft, the
// address or storage.
async function submitConnect(form) {
  const output = form.querySelector('output');
  const fields = Array.from(form.elements)
    .filter((element) => element.name)
    .map((element) => ({ name: element.name, value: element.value, kind: 'text' }));
  const started = startConnect(inputOf(fields), output);
  form.elements.namedItem('client_secret').value = '';
  await started;
}

// ---------------------------------------------------------------------------
// Settings: the forms of the first slice, each sending its form as one call.

function show(output, answer) {
  const result = document.createElement('strong');
  result.textContent = answer.result;
  const description = document.createElement('p');
  description.textContent = answer.description;
  const parts = [result, description];
  const advice = ADVICE[answer.result];
  if (advice !== undefined) {
    const line = document.createElement('p');
    line.className = 'muted';
    line.textContent = advice;
    parts.push(line);
  }
  const { result: _result, description: _description, ...fields } = answer;
  if (Object.keys(fields).length > 0) {
    const details = document.createElement('pre');
    details.textContent = JSON.stringify(fields, null, 2);
    parts.push(details);
  }
  output.replaceChildren(...parts);
}

async function submit(form) {
  const output = form.querySelector('output');
  const fields = Array.from(form.elements)
    .filter((element) => element.name)
    .map((element) => ({ name: element.name, value: element.value, kind: element.dataset.kind ?? 'text' }));
  const input = inputOf(fields);
  if ('requestId' in form.dataset) {
    // The same ID is sent again until an answer arrives: rule 5 of the target map.
    form.dataset.requestId ||= crypto.randomUUID();
    input.request_id = form.dataset.requestId;
  }
  const { path, init } = requestFor(form.dataset.operation, input);
  let answer;
  try {
    const response = await fetch(path, init);
    answer = await response.json();
  } catch {
    // The install did not answer as it should. Nothing is known to have changed.
    show(output, { result: 'unavailable', description: 'The install did not answer.' });
    return;
  }
  if ('requestId' in form.dataset) {
    form.dataset.requestId = '';
  }
  for (const element of form.elements) {
    if (element.type === 'password') {
      element.value = '';
    }
  }
  show(output, answer);
  // Once the person is signed in, the Brief is the next thing to see.
  if (answer.result === 'signed_in' || (answer.result === 'set' && form.querySelector('[name="code"]') !== null)) {
    view.agents = null;
    location.hash = '#/';
  }
}

// ---------------------------------------------------------------------------
// Which view is shown.

async function rerender() {
  const { path, params } = readRoute();
  const views = {
    brief: path === '/',
    matter: path.startsWith('/matter/'),
    search: path === '/search',
    held: path === '/held',
    accounts: path === '/accounts',
    settings: path === '/settings',
  };
  if (!Object.values(views).some(Boolean)) {
    location.hash = '#/';
    return;
  }
  for (const [name, shown] of Object.entries(views)) {
    document.querySelector(`[data-view="${name}"]`).hidden = !shown;
  }
  if (views.brief) {
    view.lane = params.get('lane') ?? '';
    view.waiting = params.get('show') === 'waiting';
    await renderBrief();
  } else if (views.matter) {
    await renderMatter(path.slice('/matter/'.length), params);
  } else if (views.search) {
    await renderSearch(params.get('words') ?? '');
  } else if (views.held) {
    await renderHeld();
  } else if (views.accounts) {
    await renderAccounts(params);
  } else {
    const state = document.querySelector('[data-settings-state]');
    state.textContent = params.get('signin') === '1' ? 'Sign in to see the Brief.' : '';
    state.hidden = state.textContent === '';
  }
}

if (typeof document !== 'undefined') {
  for (const form of document.querySelectorAll('[data-view="settings"] form[data-operation]')) {
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      void submit(form);
    });
  }
  document.querySelector('[data-connect]').addEventListener('submit', (event) => {
    event.preventDefault();
    void submitConnect(event.currentTarget);
  });
  document.querySelector('.chips').addEventListener('click', (event) => {
    const chip = event.target.closest('.chip');
    if (chip === null) {
      return;
    }
    if (chip.hasAttribute('data-waiting')) {
      location.hash = briefHash(view.lane, !view.waiting);
    } else {
      location.hash = briefHash(chip.dataset.lane, view.waiting);
    }
  });
  document.querySelector('[data-retry]').addEventListener('click', () => void rerender());
  document.querySelector('[data-search]').addEventListener('submit', (event) => {
    event.preventDefault();
    const words = document.getElementById('search-words').value.trim();
    location.hash = `#/search?${new URLSearchParams({ words })}`;
  });
  document.getElementById('more').addEventListener('click', (event) => {
    const choice = event.target.closest('[data-more]');
    if (choice !== null) {
      void chooseMore(choice.dataset.more);
    }
  });
  window.addEventListener('hashchange', () => {
    window.scrollTo(0, 0);
    void rerender();
  });
  void rerender();
}
