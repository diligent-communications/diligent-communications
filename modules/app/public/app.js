// The screen: the Brief, a matter's page, and Settings. Every control calls
// one operation and shows what it returned. The screen never talks to the
// database and never runs a command: it only calls operations. Nothing an
// operation returns is ever written into the page as HTML: every word is set
// as text.

import { FILE_BYTES, FILE_FRAME_TYPE, FRAME_PAGES, FRAME_SANDBOX, MAIL_FILE_LIMIT, MAIL_KEEP_MS, canDownload, fileFrameOf, fileSizeWords, bodiesAhead, rowFromThread, changeLine, changeTurns, changedRow, deviceBackend, followChanges, frameReport, isPlaceKey, joinThread, labelChoices, leavesPlace, mailActions, mailCache, mailCost, mailRowWords, mailWhen, oppositeChange, orderPutBack, pacer, placeInput, placeIsStale, placeList, placeName, rowsItChanged, stampThread, threadReadAt, tooOld, warmOrder, wipeDevice } from './mail.js';
import { mailWriter } from './mail-write.js';
import { drawSmsProposalList, mountSmsComposer, smsProposalWords } from './sms-composer.js';
import { replySource } from './sms-drafts.js';
import { callDirection, callOriginal, makeCallsView } from './calls.js';
import { makeContactsView } from './contacts.js';
import { parseProjectsRoute, projectPicker, projectsView } from './projects.js';
import { calendarOnMatter, calendarOpened, waitingByMatter } from './calendar.js';
import { CAPTURE_DOOR_WORDS, CAPTURE_KIND_WORDS, CAPTURE_STATE_LABELS, TEXT_GRID_COLUMNS, TEXT_RETENTION_NOTE, TEXT_SEARCH_NOTE, TEXT_VIEWS, captureCodeLifetimeMs, captureDeviceSummary, captureHealthSummary, captureLineInfo, captureStatusItems, conversationKey, nameBatches, nameLookupValues, nameOf, parseTextsRoute, soleHolderNames, textBubbleGroups, textDefaultView, textGridValues, textNameValues, textOriginal, textRowWords, textsHref } from './texts.js';

export { TEXT_RETENTION_NOTE, captureCodeLifetimeMs, captureHealthSummary, captureLineInfo, captureStatusItems, parseTextsRoute, textBubbleGroups, textOriginal, textRowWords, textsHref };

export const OPERATION_PATH = '/api/';
let callsPage;
let contactsPage;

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
  gone: 'Its matter keeps its summary, quote and history.',
  not_reachable: 'Try again later. Mailboxes says whether the mailbox needs anything.',
  no_google_setup: 'Fill in the client ID and the client secret of your own Google set-up, then continue.',
  no_key: "Whoever controls the install's hosting account adds the secret SIGN_IN_KEY to it. Then connect the mailbox again.",
  refused: 'Start again from Mailboxes.',
  unknown_account: 'Load Mailboxes again and pick the mailbox from the list.',
  disconnected: 'To read it again, use Sign in again on the mailbox.',
  unknown_device: 'Load Capture in Settings again and pick the device from the list.',
  device_off: 'Switch the capture device on first, then pair it again.',
  unknown_line: 'Load Capture in Settings again and pick the line from the list.',
  unknown_thread: 'Go back to Texts to open a conversation that is still kept.',
};

// The input of one form: each filled field, as the kind the operation takes.
// An empty field is left out, unless it is one sent empty, such as the value
// that clears a field on a matter. A field marked to be trimmed, such as the
// lanes, is sent without spaces at either end.
export function inputOf(fields) {
  const input = {};
  for (const { name, value: typed, kind, sendsEmpty, trims } of fields) {
    const value = trims === true ? typed.trim() : typed;
    if (name === '' || (value === '' && sendsEmpty !== true)) {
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
export const CHANGES = [
  'matter_edit',
  'matter_set_state',
  'matter_field_set',
  'link_move_message',
  'link_accept_person',
  'link_remove_person',
  'held_release',
  'sort_stop',
  'account_disconnect',
  'attachment_allow',
  'attachment_revoke',
  'brief_reply_recovery_discard',
  'agent_mail_set',
  'agent_set',
  'view_save',
  'view_remove',
  'field_add',
  'field_change',
  'mail_change',
  'capture_pair_start',
  'capture_set',
  'capture_remove',
  'line_set',
  'contact_suggestion_accept',
  'contact_suggestion_dismiss',
  'github_issue_create',
  'github_issue_attach',
  'github_issue_update',
  'github_issue_edit_details',
  'github_issue_change_member',
  'github_issue_comment',
  'github_issue_proposal_edit',
  'github_issue_proposal_dismiss',
  'github_issue_proposal_approve',
];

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

// How long a matter has waited, from the time the Brief orders it by: the
// days between the midnight of that day and the midnight of today, both in the
// person's own time, so an hour that a change of clocks adds or takes away
// cannot move it. "Today", "1 day", "2 days".
export function waitWords(since, now) {
  const start = new Date(since);
  if (Number.isNaN(start.getTime())) {
    return '';
  }
  const from = new Date(start.getFullYear(), start.getMonth(), start.getDate());
  const to = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const days = Math.round((to.getTime() - from.getTime()) / 86_400_000);
  return days <= 0 ? 'Today' : days === 1 ? '1 day' : `${days} days`;
}

export const FROM_NAMES = { mail: 'Mail', text: 'Text', call: 'Call' };

// Where a matter came from, in words: the kind of its newest message, and for
// mail the mailbox's label when the install knows more than one mailbox.
// `labels` names each mailbox by its ID; one with no label is shown by its
// ID, with a capital. Empty when nothing is known of where it came from. With
// `lane`, the lane as it is shown beside it, a label that reads the same as
// the lane is left out, so a line does not say it twice.
export function fromWords(from, labels = new Map(), lane = '') {
  if (from === null || from === undefined || !Object.hasOwn(FROM_NAMES, from.kind)) {
    return '';
  }
  const kind = FROM_NAMES[from.kind];
  if (from.kind !== 'mail' || labels.size <= 1) {
    return kind;
  }
  const label = labels.get(from.account) ?? laneName(from.account);
  return label.trim().toLowerCase() === lane.trim().toLowerCase() ? kind : `${kind} · ${label}`;
}

const SOURCE_CHANNEL = { mail: 'Gmail', text: 'Text', call: 'Call' };

function sourceName(origin, seen) {
  if (!origin || !Object.hasOwn(SOURCE_CHANNEL, origin.kind)) {
    return null;
  }
  const labels = origin.kind === 'mail' ? seen.labels : seen.lineLabels;
  const label = labels?.get(origin.account) || laneName(origin.account);
  const ambiguous = labels && [...labels].some(([id, name]) => id !== origin.account && name.toLowerCase() === label.toLowerCase());
  const mailbox = origin.kind === 'mail' ? seen.mailboxAddresses?.get(origin.account) : undefined;
  const qualifier = ambiguous ? ` (${mailbox ?? origin.account})` : '';
  const voicemail = origin.kind === 'call' && origin.via === 'voicemail';
  return { kind: voicemail ? 'voicemail' : origin.kind, name: `${voicemail ? 'Voicemail' : SOURCE_CHANNEL[origin.kind]}, ${label}${qualifier}` };
}

// The words of one matter's row on the Brief: its title with the next action
// under it, who it is with, where it came from, how long it has waited, its
// timing (the due date when the person set one, read the way a timing is),
// who owes it, and its lane. A narrow row puts the wait, who it is with, the
// lane and where it came from on its second line. Its main action is one of
// three, or none. An empty part is left out, never shown as a mark. `line` is
// what brief_list gave beside the matter, and `seen` holds the time now and
// the mailboxes' labels.
export function rowWords(matter, line = null, seen = {}) {
  const now = seen.now ?? new Date();
  const own = seen.values?.[matter.id] ?? {};
  const timing = matter.due !== null ? `due ${dayName(matter.due)}` : matter.timing;
  const owes = matter.owed_by === '' ? '' : matter.owed_by === 'you' ? 'you' : `waiting on ${matter.owed_by}`;
  const lane = laneName(matter.lane);
  const person = line?.person ?? null;
  const name = person === null ? '' : person.name;
  const withWho = person === null ? '' : person.more > 0 ? `${name} +${person.more}` : name;
  const since = typeof line?.since === 'string' ? line.since : '';
  const wait = since === '' ? '' : waitWords(since, now);
  const origin = line?.from ?? null;
  const from = fromWords(origin, seen.labels);
  return {
    id: matter.id,
    title: matter.title,
    next: matter.next_action,
    person: withWho,
    personName: name,
    proposed: person !== null && person.state === 'proposed',
    from,
    source: sourceName(origin, seen),
    wait,
    since,
    timing,
    owes,
    lane,
    narrow: [wait, withWho, lane, fromWords(origin, seen.labels, lane)].filter((part) => part !== '').join(' · '),
    main: Object.hasOwn(MAIN_ACTION_NAMES, matter.main_action) ? matter.main_action : null,
    // The event proposal waiting on this matter, when an agent made one.
    ...(seen.calendar?.has(matter.id) ? { calendar: seen.calendar.get(matter.id) } : {}),
    ...(seen.github?.has(matter.id) ? { github: seen.github.get(matter.id) } : {}),
    // The matter's values in the person's fields, by column key: the words
    // shown, and what the column sorts and groups by.
    fields: Object.fromEntries((seen.fields ?? []).map((field) => [fieldKey(field), { words: fieldWords(field, own[field.id] ?? ''), value: fieldSortValue(field, own[field.id] ?? '') }])),
  };
}

// ---------------------------------------------------------------------------
// The person's own fields.

// The grid's key for one of the person's fields.
export function fieldKey(field) {
  return `f-${field.id}`;
}

// A field's value in words: the text, the number, the date as a day, or the
// choice's name. Empty when the matter holds none.
export function fieldWords(field, value) {
  if (value === '' || value === undefined || value === null) {
    return '';
  }
  if (field.type === 'date') {
    return dayName(value);
  }
  if (field.type === 'choice') {
    return field.choices.find((choice) => choice.id === value)?.name ?? '';
  }
  return value;
}

// What a field's column sorts and groups by: a number as a number, a date as
// it is written, which sorts in time, and a choice by its name.
export function fieldSortValue(field, value) {
  if (value === '' || value === undefined || value === null) {
    return '';
  }
  if (field.type === 'number') {
    return numberSortKey(value);
  }
  return field.type === 'choice' ? choiceKey(field, fieldWords(field, value)) : value;
}

// What a choice sorts and groups by: the field's name, a colon, and the
// choice's name, which is also its group's heading. The component counts the
// groups of a row in a plain object and falls back to "Unset" when it counts
// none, so a bare name such as "__proto__" would add no key. With the colon
// no key is "__proto__", "Unset" or "Mixed", and none is the heading of the
// matters with no value, which has no colon.
export function choiceKey(field, name) {
  return `${field.name}: ${name}`;
}

// A number as a field holds it, written as digits that sort as text in the
// order of the numbers, exactly: a sign digit, then the 13 digits before the
// point and the 4 after it, each place turned round for a number below zero.
// A number made into a float could not tell apart two values this long.
export function numberSortKey(value) {
  const [, sign, whole, fraction = ''] = /^(-?)(\d+)(?:\.(\d+))?$/.exec(value);
  const digits = whole.padStart(13, '0') + fraction.padEnd(4, '0');
  if (sign === '' || /^0+$/.test(digits)) {
    return `1${digits}`;
  }
  return `0${Array.from(digits, (digit) => String(9 - Number(digit))).join('')}`;
}

// A column title as the grid is handed it. The component escapes a title
// before Tabulator writes it into the header, and hands Tabulator the same
// title unescaped as the header's tooltip, which Tabulator writes as HTML.
// So a title holds no character that starts markup there: `&`, `<` and `>`
// in a field's name are handed in their full-width forms, which read the same.
export function columnTitle(name) {
  return name.replaceAll('&', '\uff06').replaceAll('<', '\uff1c').replaceAll('>', '\uff1e');
}

// The heading of the matters with no value in a field of choices. Every
// choice's heading has the field's name and a colon before it, so this one,
// with no colon, is never a choice's.
export const NO_CHOICE = 'No value';

// The controls of one row, the same on every row: the main action when the
// matter has one, then Done and Source. A narrow row keeps Done at its
// right end and can put Source beside the matter's two lines. A matter
// with an event proposal waiting on it has Calendar as its main action, which
// opens the proposal beside the matter.
export function rowControls(words) {
  const page = `#/matter/${words.id}`;
  return {
    main: words.calendar !== undefined
      ? { text: 'Calendar', href: `${page}?calendar=${words.calendar}` }
      : words.main === null ? null : { text: MAIN_ACTION_NAMES[words.main], href: `${page}?from=${words.main}` },
    done: { text: 'Done', label: `Done: ${words.title}` },
    source: words.source === null ? null : { kind: words.source.kind, label: `Source for ${words.title}: ${words.source.name}`, href: `${page}?at=messages` },
  };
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
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const [year, month, date] = day.split('-').map(Number);
  const target = new Date(0);
  target.setHours(8, 0, 0, 0);
  target.setFullYear(year, month - 1, date);
  return year > 0 && target.getFullYear() === year && target.getMonth() === month - 1 && target.getDate() === date
    ? target.toISOString() : null;
}

function firstSnoozeDay(now) {
  const day = new Date(now);
  day.setHours(8, 0, 0, 0);
  const today = day > now;
  if (!today) day.setDate(day.getDate() + 1);
  const min = `${String(day.getFullYear()).padStart(4, '0')}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`;
  return { min, today };
}

function whenName(at) {
  return new Date(at).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

// How a run ended, in words.
const RUN_ENDS = { finished: 'finished', stopped: 'was stopped', timed_out: 'timed out' };

// The freshness lines, sorting's item in the status bar along the foot of the
// window, from what `sort_status` returned. They say how fresh the Brief is
// and never round it up: an account that was never completely sorted says
// so, and a status that could not be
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
// the version of the matter it was begun on. A draft is one and the same
// object from opening the editor until it is let go, so a save that comes
// back can tell it from a draft begun afresh after Cancel.
export function keepDraft(drafts, key, value, version) {
  const begun = drafts.get(key);
  if (begun === undefined) {
    drafts.set(key, { value, version });
  } else {
    begun.value = value;
  }
}

// After a change this page made itself, the drafts of that matter that were
// begun on the version the page showed move on to the version the change made.
// So a control says the matter changed only when someone else changed it.
// A change moves a draft on only across that one change: from the version the
// page showed to the very next one. An answer further on, or one that changed
// nothing, means someone else changed the matter in between, or nothing moved
// it on: the draft keeps the version it was begun on, so its control says so.
export function rebaseDrafts(drafts, matter, from, to) {
  if (to !== from + 1) {
    return;
  }
  for (const [key, draft] of drafts) {
    if (key.startsWith(`${matter}:`) && draft.version === from) {
      draft.version = to;
    }
  }
}

// After a save came back `changed` or `already_so`. `sent` is the draft the
// save was sent from and what it held then. Only that very draft is settled:
// one begun afresh after Cancel, even holding the same words, is left as it
// is. It is let go when it still holds what was sent. The control stays open
// while a save is on its way, so the person may have typed more since: then
// it is kept, and when the save changed the matter it counts as begun on the
// version the save made. A save that changed nothing moves it on to no
// version, so a draft begun before someone else's change still says so.
export function settleDraft(drafts, key, sent, result, version) {
  const draft = drafts.get(key);
  if (draft === undefined || draft !== sent.draft) {
    return;
  }
  if (draft.value === sent.value) {
    drafts.delete(key);
  } else if (result === 'changed') {
    draft.version = version;
  }
}

// What the control of one of the person's fields says when the field changed
// since what is in the control was chosen: renamed, or its choices renamed.
// What was chosen is kept for the person to look at again, and Save sends the
// field's version it was chosen against, so it is refused once and saved only
// when the person saves it again or chooses again.
//
// A save the install refused because the field changed keeps that on the
// draft, as `conflict`, the field's version the answer gave. Every draw of the
// matter, beside the grid or on its own page, says so until the person saves
// the choice from a control showing the field at that version, which
// confirms it, or chooses again.
export function fieldNote(draft, fieldVersion) {
  if (draft === undefined || fieldVersion === undefined) {
    return null;
  }
  if (draft.conflict !== undefined) {
    return 'Someone changed this field first. What you chose is kept: check it, then save to keep it.';
  }
  return draft.fieldVersion !== undefined && draft.fieldVersion !== fieldVersion ? 'This field changed since you chose. What you chose is kept: check it, then save.' : null;
}

// What a field's edit says when the matter changed since the draft was begun.
export function draftNote(draft, version) {
  return draft !== undefined && draft.version !== version ? 'This matter changed while you were typing. What you typed is kept.' : null;
}

// ---------------------------------------------------------------------------
// Calling operations.

// An answer that came back after the person signed out, in place of what the
// install said. Whatever asked for it writes nothing on the screen.
const SESSION_ENDED = Object.freeze({ result: 'session_ended', description: '' });

function endedAnswer(answer) {
  return answer === SESSION_ENDED;
}

// What a request comes back with when the install did not answer as it
// should. Whether anything changed is not known.
const NO_ANSWER = Object.freeze({ result: 'unavailable', description: 'The install did not answer.' });

// What a file that did not arrive whole comes back as: a frame cut short, or
// one that does not end in the file's answer. Nothing of it is saved.
const FILE_BROKEN = Object.freeze({ result: 'file_broken', description: 'The file did not arrive whole.' });

// Whether an answer gave this device a new session in place of any it had:
// a sign-in, or the password set with the set-up code, which signs the
// device in.
function beginsSession(operation, input, answer) {
  return answer?.result === 'signed_in' || (operation === 'password_set' && typeof input.code === 'string' && answer?.result === 'set');
}

// The one way the screen sends an operation and reads its answer: every view,
// control and form goes through here, and nothing else in this script asks
// the install anything. An answer that comes back after the session ended, or
// after it was replaced by a new one, is let go, whatever it says: a success
// as much as a refusal. An answer that no one is signed in here ends the
// session on the screen at once and sends the person to sign in, and an
// answer that this device signed out ends it too, here, whatever asked: a
// view, a control, a form of Settings or Mailboxes. An answer that begins a
// new session ends the one before it on the screen the same way, so nothing
// asked for in it reaches the new one.
const SMS_VIEW_HEADER = 'x-diligent-view-session';
let viewProof = null;
let viewSignin = null;
let hostedSms = false;
let smsConcealed = false;
let smsVisibility = 0;
let proofRead = 0;
let smsMount = null;
const smsPending = new Map();

async function send(operation, input, signal, smsView, { checkSignedOut = false } = {}) {
  const session = drawn.session;
  const signin = viewSignin;
  const { path, init } = requestFor(operation, input);
  let answer;
  let framed = false;
  const proof = smsView ?? (operation === 'sign_out' ? viewProof : null);
  const probe = operation === 'whoami' && !checkSignedOut ? ++proofRead : 0;
  try {
    if (proof !== null) init.headers[SMS_VIEW_HEADER] = proof;
    const response = await fetch(path, signal === undefined ? init : { ...init, signal });
    // A file comes as a file frame: whole, or not a file. Its bytes travel
    // beside the answer, under a name no answer field can have.
    if (response.headers.get('content-type') === FILE_FRAME_TYPE) {
      framed = true;
      const frame = response.ok ? fileFrameOf(new Uint8Array(await response.arrayBuffer())) : null;
      answer = frame === null ? FILE_BROKEN : { ...frame.answer, [FILE_BYTES]: frame.bytes };
    } else {
      answer = await response.json();
      if (session === drawn.session && probe !== 0 && probe === proofRead && answer?.result === 'you') {
        const next = response.headers.get(SMS_VIEW_HEADER);
        const nextSignin = typeof answer.signin === 'string' ? answer.signin : null;
        if ((viewProof !== null && next !== viewProof) || (viewSignin !== null && nextSignin !== viewSignin)) {
          forgetSession({ fromPeer: true });
        }
        if (next !== null && next !== viewProof && document.visibilityState !== 'hidden') {
          smsConcealed = false;
        }
        const previousHostedSms = hostedSms;
        viewProof = next;
        viewSignin = nextSignin;
        hostedSms = next !== null && response.headers.get('x-diligent-hosted-sms') === 'v2';
        if (hostedSms && !previousHostedSms) startBriefSmsReview();
        if (!hostedSms && previousHostedSms) {
          smsPending.clear();
          resetBriefSmsReview();
          retireSmsMount();
        }
      }
    }
  } catch {
    answer = framed ? FILE_BROKEN : NO_ANSWER;
  }
  if (smsView !== undefined && signal?.aborted) return SESSION_ENDED;
  if (session !== drawn.session || (probe !== 0 && probe !== proofRead && answer?.result === 'not_signed_in')) {
    return SESSION_ENDED;
  }
  if (checkSignedOut) return answer;
  // How many requests of this session the install answered, and how many it
  // did not: a draw compares them before and after, to know whether its own
  // requests were answered.
  if (answer === NO_ANSWER) {
    drawn.unanswered += 1;
  } else {
    drawn.heard += 1;
  }
  if (answer?.result === 'not_signed_in') {
    // A refusal for a session the screen has already ended is what a read sent
    // after a sign-out hears. It is no second ending, and it must not take away
    // the session a sign-in on its way is beginning, or its answer. While one
    // is deciding, it is kept for after that answer; otherwise the person is
    // sent to sign in as usual, which also wipes what this device kept.
    if (drawn.ended === session && beginning > 0) {
      refusedWhileBeginning = true;
      location.hash = SIGN_IN_FIRST;
    } else {
      signInFirst({ signin: signin ?? viewSignin, refused: true });
    }
  } else if (answer?.result === 'signed_out') {
    signInFirst({ confirmedSignOut: true, proof, signin });
  } else if (answer?.result === 'session_changed') {
    forgetSession({ fromPeer: true });
    void rerender();
  } else if (beginsSession(operation, input, answer)) {
    forgetSession({ began: true });
  } else if (answer !== NO_ANSWER) {
    // The install answered this session as one signed in.
    drawn.answered = drawn.session;
    // A form that changes the session can refuse without one: signing in with
    // a wrong password begins nothing. That must not revive the session the
    // screen already ended.
    if (!SESSION_OPERATIONS.includes(operation)) drawn.ended = -1;
  }
  return answer;
}

async function call(operation, input = {}) {
  const sent = CHANGES.includes(operation) && input.request_id === undefined ? { ...input, request_id: crypto.randomUUID() } : input;
  return send(operation, sent);
}

// Calls a change, and if the install did not answer, sends it once more with
// the same request ID, which rule 5 of the target map makes safe.
async function change(operation, input, requestId = crypto.randomUUID(), timeout) {
  const sent = { ...input, request_id: requestId };
  const attempt = () => send(operation, sent, timeout === undefined ? undefined : AbortSignal.timeout(timeout));
  const first = await attempt();
  if (first.result !== 'unavailable') return first;
  return attempt();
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

// Original Diligent Communications channel glyphs
// under this repository's license. They use no provider artwork.
const SOURCE_ICONS = {
  mail: 'M2 3h12v1.1L8 8.3 2 4.1ZM1 5.3l6.6 4.6a.7.7 0 0 0 .8 0L15 5.3v6.2a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 1 11.5Z',
  text: 'M4.5 2.5h7a3.5 3.5 0 0 1 3.5 3.5v2.5a3.5 3.5 0 0 1-3.5 3.5H6l-3.8 2V11A3.5 3.5 0 0 1 1 8.5V6a3.5 3.5 0 0 1 3.5-3.5ZM5.6 7.25a.8.8 0 1 0-1.6 0 .8.8 0 0 0 1.6 0Zm3.2 0a.8.8 0 1 0-1.6 0 .8.8 0 0 0 1.6 0Zm3.2 0a.8.8 0 1 0-1.6 0 .8.8 0 0 0 1.6 0Z',
  call: 'M3.35 1.7h1.6c.4 0 .73.25.86.62l1.08 3.05a.9.9 0 0 1-.23.96L5.38 7.55a8.5 8.5 0 0 0 3.07 3.07l1.22-1.28a.9.9 0 0 1 .96-.23l3.05 1.08c.37.13.62.46.62.86v1.6c0 .91-.74 1.65-1.65 1.65C6.6 14.3 1.7 9.4 1.7 3.35c0-.91.74-1.65 1.65-1.65Z',
  voicemail: 'M4.3 4.5a3.5 3.5 0 0 1 2.83 5.56h1.74a3.5 3.5 0 1 1 2.83 1.44H4.3a3.5 3.5 0 0 1 0-7Zm0 1.8a1.7 1.7 0 1 0 0 3.4 1.7 1.7 0 0 0 0-3.4Zm7.4 0a1.7 1.7 0 1 0 0 3.4 1.7 1.7 0 0 0 0-3.4Z',
};

function sourceGlyph(kind) {
  const glyph = document.createElementNS(SVG, 'svg');
  glyph.setAttribute('viewBox', '0 0 16 16');
  glyph.setAttribute('aria-hidden', 'true');
  glyph.setAttribute('class', `icon source-glyph source-glyph-${kind}`);
  const shape = document.createElementNS(SVG, 'path');
  shape.setAttribute('fill', 'currentColor');
  shape.setAttribute('fill-rule', 'evenodd');
  shape.setAttribute('d', SOURCE_ICONS[kind]);
  glyph.append(shape);
  return glyph;
}

// The screen's own icons, drawn as plain shapes: three dots for more, and
// a check for Done.
function icon(name, drawing) {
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
  path.setAttribute('d', drawing ?? 'M3 8.5 6.5 12 13 4.5');
  svg.append(path);
  return svg;
}

function say(target, answer) {
  if (endedAnswer(answer)) {
    return;
  }
  const words = [answer.description, ADVICE[answer.result]].filter(Boolean).join(' ');
  target.textContent = words;
  target.hidden = words === '';
}

// `about` is the matter whose Done the notice on the screen offers to undo.
const notice = { timer: 0, about: null, matterUndo: null, matterReceipt: null, waiting: false };
const snoozeRefusal = { timer: 0, matter: null };

// After a press on Done is taken, every press on any Done is dropped for
// this many milliseconds, on every screen. When a row leaves, the row below
// moves up under the thumb, so the second tap of a double tap would mark
// another matter done; nothing is compared to tell it from a press the
// person means. `donePressed` is when the last press was taken.
export const DOUBLE_PRESS = 400;
const MATTER_REPLY_TIMEOUT = 12_000;
let donePressed = 0;
const matterWrites = new Map();
const matterDispositionVersions = new Map();
const matterObservations = new Map();
const matterReads = new Map();
const displacedMatterChecks = new Map();
let prepaintedBriefCounts = null;
let matterConfirmationDraw = null;
const otherMatterWrites = new Map();

// Whether the notice on the screen offers to undo this matter's Done.
function noticeUndoes(matter) {
  const box = document.querySelector('[data-notice]');
  return notice.about === matter && !box.hidden && !box.querySelector('[data-notice-undo]').hidden;
}

function expireNotice(box) {
  clearTimeout(notice.timer);
  notice.timer = setTimeout(() => {
    box.hidden = true;
    notice.matterUndo = null;
    notice.matterReceipt = null;
  }, 8000);
}

// A short notice at the foot of the screen, with an Undo when one is given.
function showNotice(text, undo, matter = null, done = false, actionLabel = 'Undo') {
  const box = document.querySelector('[data-notice]');
  const button = box.querySelector('[data-notice-undo]');
  // The single notice can offer a different inverse even with the same words.
  // Give up the old action's focus before changing what its button would do.
  if (document.activeElement === button) {
    briefFocusFallback()?.focus({ preventScroll: true });
    if (document.activeElement === button) button.blur?.();
  }
  const mark = box.querySelector('[data-notice-mark]');
  mark.hidden = !done;
  for (const animation of mark.getAnimations?.({ subtree: true }) ?? []) animation.cancel();
  if (done && briefMotion() && mark.animate) {
    const draw = [{ strokeDashoffset: 1 }, { strokeDashoffset: 0 }];
    const [ring, tick] = mark.querySelectorAll('[pathLength]');
    ring.animate(draw, { duration: 100, easing: 'ease-out' });
    tick.animate(draw, { delay: 95, duration: 105, easing: 'ease-out', fill: 'backwards' });
  }
  const words = box.querySelector('[data-notice-text]');
  words.textContent = text;
  // Clearing the screen hides the line; a notice shows it again.
  words.hidden = false;
  notice.about = undo === undefined ? null : matter?.id ?? null;
  notice.matterUndo = null;
  notice.matterReceipt = null;
  notice.waiting = false;
  button.hidden = undo === undefined;
  button.textContent = actionLabel;
  if (undo !== undefined && matter) button.setAttribute('aria-label', `Undo change to ${matter.title}`);
  else button.removeAttribute('aria-label');
  button.removeAttribute('aria-disabled');
  setMatterReplayDescription(button, null);
  button.onclick = undo === undefined ? null : () => {
    if (button.getAttribute('aria-disabled') === 'true') return;
    const returnFocus = document.activeElement === button;
    box.hidden = true;
    notice.waiting = false;
    void undo(returnFocus);
  };
  box.hidden = false;
  expireNotice(box);
  fitNotesEditor();
}

function showAnswer(answer) {
  if (endedAnswer(answer)) {
    return;
  }
  showNotice([answer.description, ADVICE[answer.result]].filter(Boolean).join(' '));
}

function clearSnoozeRefusal() {
  if (snoozeRefusal.matter === null) return;
  clearTimeout(snoozeRefusal.timer);
  snoozeRefusal.matter = null;
  const box = document.querySelector('[data-snooze-refusal]');
  box.hidden = true;
  box.textContent = '';
}

function showSnoozeRefusal(matter, answer, focus) {
  const active = document.activeElement;
  if (followsMatterNotice(focus) || active?.closest('.field-edit')) queueShortMatterNoticeFocus(active);
  clearSnoozeRefusal();
  const box = document.querySelector('[data-snooze-refusal]');
  box.hidden = false;
  box.textContent = answer.result === 'invalid_input'
    ? 'Could not snooze. Choose a later time.'
    : [`Could not snooze ${matter.title}.`, answer.description].filter(Boolean).join(' ');
  snoozeRefusal.matter = matter.id;
  snoozeRefusal.timer = setTimeout(clearSnoozeRefusal, 8000);
}

// ---------------------------------------------------------------------------
// The Brief.

// What the screen holds between draws: whether the Brief shows the matters
// marked waiting, the lanes in use, the agents' names, what is being typed,
// the words in the filter, the rows and matters brief_list last gave, and the
// matter open beside the grid, and the mailboxes' labels.
// `views` are the saved views view_list gave, or null when they could not be
// loaded; `fields` the person's fields in use; and `from` the view last chosen
// on this page, which Update offers once the layout has changed.
const view = { show: 'brief', lanes: [], picked: [], walkAgent: null, agents: null, drafts: new Map(), filter: '', brief: null, matters: new Map(), open: null, labels: new Map(), mailboxAddresses: new Map(), lineLabels: new Map(), views: null, fields: [], from: null, calendar: new Map(), github: new Map() };
let briefEntry = null;
let pendingBriefBack = null;
let matterLinkEntry = null;
let matterCallEntry = null;
let briefScrollIntent = 0;
let briefFocusIntent = 0;
let briefPhoneRefits = 0;
let recoveryFocus = null;
let recoveryInspection = null;
let recoveryAction = null;
let fitNotesEditor = () => {};

// Which draw of the screen is the latest, and which session. Each draw of a
// view takes the next number, and so does signing out. What a draw loaded is
// put on the screen only while its number is still the latest: an answer that
// comes back after another row was selected, another view was opened, or the
// person signed out, is let go.
// `ended` is the session the screen has already taken away, by signing out or
// by an answer that no one is signed in. A refusal in that same session says
// nothing new, and must not take away the session a sign-in is beginning. An
// answer that proves a signed-in session, or one that begins a new session,
// clears it.
const drawn = { latest: 0, session: 0, answered: -1, ended: -1, view: null, heard: 0, unanswered: 0 };

// How many requests that can begin this device's session are on their way, and
// whether a refusal was heard while one was. That refusal waits for the
// answer, and is acted on only if it began no session.
let beginning = 0;
let refusedWhileBeginning = false;

function latest(token) {
  return token === drawn.latest;
}

// Everything the session showed is taken off the screen and forgotten: the
// counts, the rows, the grid, the matter open beside it or on its own page,
// the sheet of "more", the filter, the held list, what was found, the
// mailboxes, and what was being typed, in a matter's fields and in the forms
// of Settings and Mailboxes, with any request ID a form kept. Any answer
// still on its way is let go. This is done when the person
// signs out, and when the install answers that no one is signed in here.
function forgetSession({ fromPeer = false, confirmedSignOut = false, began = false, proof = viewProof, signin = viewSignin, refused = false } = {}) {
  closeAttachmentAccess();
  smsPending.clear();
  retireSmsMount();
  resetBriefSmsReview();
  viewProof = null;
  viewSignin = null;
  hostedSms = false;
  proofRead += 1;
  drawn.latest += 1;
  drawn.session += 1;
  // What was taken away is this session, unless a new one began: then there is
  // nothing ended for a later refusal to be measured against.
  drawn.ended = began ? -1 : drawn.session;
  callsPage?.clear();
  contactsPage?.clear();
  Object.assign(view, { lanes: [], picked: [], walkAgent: null, agents: null, filter: '', brief: null, matters: new Map(), open: null, labels: new Map(), mailboxAddresses: new Map(), lineLabels: new Map(), views: null, fields: [], from: null, calendar: new Map() });
  view.github.clear();
  view.drafts.clear();
  matterWrites.clear();
  matterDispositionVersions.clear();
  matterObservations.clear();
  matterReads.clear();
  displacedMatterChecks.clear();
  prepaintedBriefCounts = null;
  matterConfirmationDraw = null;
  otherMatterWrites.clear();
  notice.matterUndo = null;
  notice.matterReceipt = null;
  notice.waiting = false;
  clearSnoozeRefusal();
  drawMatterRecovery();
  recoveryFocus = null;
  recoveryInspection = recoveryAction = null;
  donePressed = 0;
  briefEntry = null;
  pendingBriefBack = null;
  matterLinkEntry = null;
  matterCallEntry = null;
  document.querySelector('[data-brief-motion-status]').textContent = '';
  moreFor = null;
  agentTokenQueue.length = 0;
  closeAgentDialog(false);
  closeCaptureDialog(false);
  closeGitHubIssue();
  // The sheet of "more" is closed, and holds no title and no day.
  const sheet = document.getElementById('more');
  try {
    sheet.hidePopover();
  } catch {
    // It was not open.
  }
  sheet.querySelector('[data-more-title]').textContent = '';
  sheet.querySelector('[data-more-day]').value = '';
  clearMoreDayError(sheet);
  // The views and fields sheets are closed and hold nothing, what was typed
  // into them included.
  sheets.pending = null;
  for (const id of ['views-sheet', 'fields-sheet']) {
    closeSheet(id);
    const sheet = document.getElementById(id);
    sheet.replaceChildren();
    sheet.setAttribute('aria-busy', 'false');
  }
  // What was typed into a form of Settings or Mailboxes goes back to what the
  // form holds when the page loads, and no form keeps a request ID: one kept
  // would be sent again with what is typed after the next sign-in.
  for (const form of [...document.querySelectorAll('[data-view="settings"] form'), ...document.querySelectorAll('[data-view="accounts"] form'), ...document.querySelectorAll('[data-view="start"] form')]) {
    form.reset();
    if ('requestId' in form.dataset) {
      form.dataset.requestId = '';
    }
  }
  takeDownGrid(false);
  Object.assign(grid, { fit: null, remake: false, fits: 0, gave: [], touched: null, narrowDraft: undefined, wideDraft: undefined, menus: {}, sourceFocus: null, issueFocus: null });
  document.querySelector('[data-filter]').value = '';
  document.getElementById('search-words').value = '';
  for (const count of document.querySelectorAll('[data-nav-count]')) {
    count.textContent = '';
  }
  for (const box of document.querySelectorAll('[data-fallback]')) {
    box.replaceChildren();
  }
  for (const selector of ['[data-freshness]', '[data-filter-count]', '[data-panel-matter]', '[data-matter]', '[data-held]', '[data-found]', '[data-accounts]', '[data-views]', '[data-steps]', '[data-start-lanes]', '[data-start-keep]', '[data-start-serve]', '[data-agents]', '[data-capture-devices]', '[data-capture-lines]']) {
    document.querySelector(selector).replaceChildren();
  }
  // The status bar's items are gone, and the detail over it is closed: the
  // bar stays, as on every view, and says only that no one is signed in. The
  // agents' rows and what each setting is now go too.
  closeStatus();
  drawSignedOut();
  agentsBusy.clear();
  agentsShown.clear();
  captureBusy.clear();
  captureShown.clear();
  captureLinesBusy.clear();
  sortingWrites.clear();
  const sortingForms = document.querySelectorAll('[data-sort-setting]');
  setBusy(sortingForms, false);
  for (const form of sortingForms) {
    showSortingRetry(form, false);
    form.dataset.sortEdited = 'false';
  }
  for (const now of document.querySelectorAll('[data-setting-now]')) {
    now.textContent = '';
    delete now.dataset.currentVersion;
  }
  for (const anchor of document.querySelectorAll('[data-more-anchor]')) {
    anchor.setAttribute('data-more-anchor', 'off');
  }
  for (const selector of ['[data-panel-matter]', '[data-matter]']) {
    document.querySelector(selector).setAttribute('data-shows', '');
  }
  for (const selector of ['[data-kinds]', '[data-brief-tools]', '[data-views-bar]', '[data-brief-actions]', '[data-panel]', '[data-brief-state]', '[data-retry]', '[data-notice]']) {
    document.querySelector(selector).hidden = true;
  }
  // What every form showed, in Settings and on Mailboxes: a new agent's
  // token, a result and its fields. And the views' own lines and the notice.
  for (const output of document.querySelectorAll('output')) {
    output.replaceChildren();
  }
  for (const selector of ['[data-brief-state]', '[data-held-state]', '[data-search-state]', '[data-accounts-state]', '[data-accounts-returned]', '[data-matter-state]', '[data-panel-state]', '[data-notice-text]', '[data-agents-state]', '[data-capture-state]', '[data-lines-state]']) {
    const line = document.querySelector(selector);
    line.textContent = '';
    line.hidden = true;
  }
  const undo = document.querySelector('[data-notice-undo]');
  undo.onclick = null;
  undo.hidden = true;
  // The list of lanes a matter's Lane offers, made from what an operation returned.
  document.getElementById('lanes-in-use')?.remove();
  sources.matter = null;
  sources.states = new Map();
  // Every mail this device kept, the Mail tab's screen, and the Texts tab's screen.
  forgetMail({ fromPeer, confirmedSignOut, proof, signin, refused });
  forgetTexts();
  forgetSuggestions();
  clearGoogleContacts();
  // Projects & Goals and the project picker: what each held open, and what
  // the view showed.
  projects.forget();
  projectOnMatter.forget();
  calendarOnMatterView.forget();
  document.querySelector('[data-view="projects"]').replaceChildren();
}

// An answer that no one is signed in here sends the person to sign in, with
// nothing of the session left on the screen.
function signInFirst(options) {
  forgetSession(options);
  location.hash = SIGN_IN_FIRST;
}

// Where someone who is not signed in is sent: the walk's first step, which
// offers setting the password the first time and signing in, and asks the
// install nothing.
export const SIGN_IN_FIRST = '#/start?signin=1';

function readRoute() {
  const [path, query = ''] = location.hash.replace(/^#/, '').split('?');
  return { path: path || '/', params: new URLSearchParams(query) };
}

function briefMotion() {
  return !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
}

function setDonePhase(button, phase) {
  button.setAttribute('aria-disabled', String(phase !== 'ready'));
  button.setAttribute('data-done-saving', phase === 'saving' ? 'yes' : 'no');
}

function donePhase(matter, continuing = matchesMatterControl(matterWrites.get(matter.id), matter, { to: 'done' }, 'Done')) {
  if (matterWrites.get(matter.id)?.phase === 'saving') return 'saving';
  if (blockingMatterReplay(matter.id, continuing ? matterWrites.get(matter.id) : null)) return 'waiting';
  if (!continuing && staleMatterControl(matter)) return 'refreshing';
  return 'ready';
}

function doneButton(matter, label = 'Done', plain = false) {
  const button = el('button', {
    type: 'button', class: `button brief-done${plain ? ' button-plain' : ''}`,
    'aria-label': label, 'data-done-for': matter.id, 'data-done-version': matter.version,
    ...(plain ? { 'data-tracker-control': 'matter-done', 'data-tracker-control-qid': matter.id } : {}),
    onclick: (event) => void markDone(matter, button, event.detail === 0),
    onkeydown: (event) => {
      if (event.key !== ' ' && event.key !== 'Enter') return;
      if (event.repeat || button.getAttribute('aria-disabled') === 'true') event.preventDefault();
      else button.setAttribute('data-done-pressed', 'yes');
    },
    onkeyup: (event) => {
      if (event.key === ' ' || event.key === 'Enter') button.setAttribute('data-done-pressed', 'no');
    },
    onblur: () => button.setAttribute('data-done-pressed', 'no'),
  },
  el('span', { class: 'brief-done-visual' }, icon('done'), el('span', { text: 'Done' })),
  el('span', { class: 'brief-done-pending', 'aria-hidden': 'true' }));
  registerMatterAction(button, matter);
  return button;
}

function doneControls(id) {
  return [...document.querySelectorAll(`[data-done-for="${id}"]`)];
}

function doneRow(button) {
  return button.closest('.tabulator-row, .fallback-row');
}

function visibleControl(node) {
  return node?.checkVisibility?.() ?? Boolean(node && !node.closest('[hidden]'));
}

function rememberMatterLink(href, event) {
  if (event.defaultPrevented || event.button > 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  matterLinkEntry = { href, origin: location.hash, session: drawn.session, returnFocus: null };
}

function restoreMatterLink(entry, link) {
  const focus = entry?.returnFocus;
  if (!focus || entry !== matterLinkEntry || entry.origin !== location.hash || entry.session !== drawn.session ||
      !link || link.getAttribute('href') !== entry.href || !visibleControl(link)) return;
  matterLinkEntry = null;
  // A read may finish after the person has moved focus or scrolled elsewhere.
  if (focus.changes !== briefFocusIntent || focus.scroll !== briefScrollIntent ||
      (document.activeElement && document.activeElement !== document.body)) return;
  link.focus();
}

function restoreMatterCallSource(box, route) {
  const entry = matterCallEntry;
  if (!entry?.returnFocus || entry.origin !== route || entry.session !== drawn.session) return false;
  matterCallEntry = null;
  const active = document.activeElement;
  if (entry.returnFocus.changes !== briefFocusIntent || entry.returnFocus.scroll !== briefScrollIntent ||
      (active !== document.body && active?.isConnected && visibleControl(active))) return true;
  const source = box.querySelector(`[data-message-source="${entry.link}"] button`);
  if (!visibleControl(source) || source.disabled) return false;
  source.focus();
  return true;
}

function overlapsRect(rect, other) {
  return rect.left < other.right && rect.right > other.left && rect.top < other.bottom && rect.bottom > other.top;
}

function donePendingRect(button) {
  return button.querySelector('.brief-done-pending')?.getBoundingClientRect?.();
}

function visibleDonePending(button, blockers) {
  if (!visibleControl(button)) return false;
  const rect = donePendingRect(button);
  if (!rect) return true;
  const viewport = document.documentElement;
  if (!rect.width || !rect.height || rect.left < 0 || rect.top < 0 ||
      rect.right > viewport.clientWidth || rect.bottom > viewport.clientHeight ||
      blockers.some((other) => overlapsRect(rect, other))) return false;
  for (let clip = button.parentElement; clip && clip !== viewport; clip = clip.parentElement) {
    const { overflowX, overflowY } = window.getComputedStyle(clip);
    if (overflowX === 'visible' && overflowY === 'visible') continue;
    const bounds = clip.getBoundingClientRect();
    const left = bounds.left + clip.clientLeft;
    const top = bounds.top + clip.clientTop;
    if (overflowX !== 'visible' && (rect.left < left || rect.right > left + clip.clientWidth) ||
        overflowY !== 'visible' && (rect.top < top || rect.bottom > top + clip.clientHeight)) return false;
  }
  return true;
}

function visibleBriefTitles() {
  return [...document.querySelectorAll('[data-view="brief"] .row-title')].filter(visibleControl);
}

function briefFocusFallback() {
  const filter = document.querySelector('[data-filter]');
  return visibleControl(filter) ? filter : document.querySelector('[data-nav][aria-current="page"]');
}

function briefScrollRoom() {
  const wide = screenIs(WIDE);
  const owner = wide ? document.querySelector('[data-scroll="rows"]') :
    visibleControl(document.querySelector('[data-status-bar]')) ? document.body : document.scrollingElement;
  const bottom = wide ? owner.getBoundingClientRect().bottom : (owner === document.body ? owner.clientHeight : window.innerHeight);
  const top = wide ? owner.getBoundingClientRect().top : 0;
  return { owner, top, bottom };
}

function briefStackOverlap(rect, stack) {
  if (rect.right <= stack.left || rect.left >= stack.right) return null;
  const { owner, top, bottom } = briefScrollRoom();
  if (stack.top >= bottom) return null;
  return { owner, covered: rect.bottom - stack.top, within: rect.bottom > top && rect.top < bottom };
}

function briefRecoveryOverlap(link, rect = doneRow(link)?.getBoundingClientRect?.()) {
  if (!rect || !visibleControl(document.querySelector('[data-matter-recovery]'))) return null;
  return briefStackOverlap(rect, document.querySelector('.notice-stack').getBoundingClientRect());
}

function noticeBounds(notice) {
  const rect = notice.getBoundingClientRect?.();
  const stack = notice.closest('.notice-stack')?.getBoundingClientRect?.();
  if (!rect || !stack) return rect;
  const top = Math.max(rect.top, stack.top);
  const bottom = Math.min(rect.bottom, stack.bottom);
  return top < bottom ? { left: rect.left, right: rect.right, top, bottom } : null;
}

function restoreBriefDoneFocus() {
  // The component restores tracked controls in an ordinary draw. A refit
  // replaces the component itself and needs the app's remembered control.
  const saved = grid.doneFocus;
  const active = document.activeElement;
  if (!saved || (active && active !== document.body) || saved.scroll !== briefScrollIntent ||
      saved.session !== drawn.session || saved.route !== location.hash) return;
  const button = doneControls(saved.id).find((control) =>
    control.matches('[data-tracker-control="matter-done"]') &&
    control.getAttribute('data-done-version') === saved.version &&
    control.getAttribute('aria-disabled') !== 'true' && visibleControl(control));
  if (button) button.focus({ preventScroll: true });
  else grid.doneFocus = null;
}

function focusedBriefSource() {
  const active = document.activeElement;
  return active?.matches('.row-source') && active.closest('[data-view="brief"]') && visibleControl(active) ? active : null;
}

function briefControlRoom(control, room = null, ring = 0, actions = null) {
  const bounds = control.getBoundingClientRect?.();
  if (!bounds?.width || !bounds.height || bounds.left < 0 || bounds.right > document.documentElement.clientWidth) return null;
  room ??= briefScrollRoom();
  const actionBounds = actions?.getBoundingClientRect();
  const topEdge = Math.min(bounds.top, actionBounds?.top ?? bounds.top) - ring;
  const bottomEdge = Math.max(bounds.bottom, actionBounds?.bottom ?? bounds.bottom) + ring;
  const rect = { left: Math.min(bounds.left, actionBounds?.left ?? bounds.left) - ring,
    right: Math.max(bounds.right, actionBounds?.right ?? bounds.right) + ring,
    top: topEdge, bottom: bottomEdge, height: bottomEdge - topEdge };
  const overlapping = (node) => {
    const box = visibleControl(node) && noticeBounds(node);
    return box && box.left < rect.right && box.right > rect.left ? box : null;
  };
  const top = Math.max(room.top, overlapping(document.querySelector('header.bar'))?.bottom ?? 0);
  const bottom = Math.min(room.bottom, overlapping(document.querySelector('[data-status-bar]'))?.top ?? window.innerHeight);
  const notices = [...document.querySelector('.notice-stack').children].map(overlapping)
    .filter((box) => box && box.bottom > top && box.top < bottom)
    .sort((a, b) => a.top - b.top);
  return { rect, top, bottom, notices, owner: room.owner };
}

function briefControlScroll({ rect, top, bottom, notices }) {
  let above = top;
  let closest = null;
  // Only consider the clear spans between overlapping notices and the bars.
  for (const box of [...notices, { top: bottom, bottom }]) {
    if (box.top - above >= rect.height) {
      const fitsAt = Math.max(above, Math.min(rect.top, box.top - rect.height));
      const move = rect.top - fitsAt;
      if (closest === null || Math.abs(move) < Math.abs(closest)) closest = move;
    }
    above = Math.max(above, box.bottom);
  }
  return closest;
}

function shortMatterDetail(control) {
  return window.innerHeight <= 450 && !screenIs(WIDE) && control?.closest('[data-matter]');
}

function followsMatterNotice(focus) {
  return focus && focus.control === document.activeElement && focus.changes === briefFocusIntent &&
    focus.intent === briefScrollIntent && focus.route === location.hash;
}

function notesBeforeRetry(id, focus) {
  const key = `${id}:notes`;
  const form = document.querySelector(`[data-matter][data-shows="${id}"] [data-draft-key="${key}"]`);
  if (!shortMatterDetail(form) || !visibleControl(form)) return null;
  const room = briefControlRoom(form, briefScrollRoom(), 4);
  if (!room || briefControlScroll(room) !== 0) return null;
  return { key, focus, top: form.getBoundingClientRect().top, scroll: room.owner.scrollTop, session: drawn.session,
    width: window.innerWidth, height: window.innerHeight };
}

function shortNotesRoom(form) {
  const style = window.getComputedStyle(form);
  const rem = Number.parseFloat(window.getComputedStyle(document.documentElement).fontSize);
  const target = Number.parseFloat(style.getPropertyValue('--base-size-44')) * rem;
  const warning = Number.parseFloat(style.getPropertyValue('--editor-message-min')) * rem;
  const actions = form.querySelector('.field-actions');
  const editor = Math.max(target, actions.getBoundingClientRect().height);
  // The 2 px outline and 2 px offset need room on both sides.
  return { editor: editor + warning + Number.parseFloat(style.rowGap) + 8, notice: target + 8 };
}

function keepNotesInView(box, previous) {
  const form = box.querySelector(`[data-draft-key="${previous.key}"]:has(> .field-messages)`);
  if (!shortMatterDetail(form) || !visibleControl(form)) return;
  const room = briefControlRoom(form, briefScrollRoom(), 4);
  if (!room) return;
  const bottom = Math.min(room.bottom, ...room.notices.map((notice) => notice.top));
  const minimum = shortNotesRoom(form).editor;
  // Restore the former position only when the new warning and title still
  // leave part of the same editor covered after fitting it in place.
  if (!Number.isFinite(minimum) || (room.rect.top >= room.top && bottom - room.rect.top >= minimum)) return;
  room.owner.scrollTop += form.getBoundingClientRect().top - previous.top;
  fitNotesEditor();
}

function queueShortMatterNoticeFocus(control) {
  if (!shortMatterDetail(control) || !visibleControl(control)) return;
  const room = briefControlRoom(control);
  // The existing confirmation may already cover part of this control.
  // Leave a control that the person has scrolled outside the view alone.
  if (!room || room.rect.top < room.top || room.rect.bottom > room.bottom) return;
  recoveryFocus = { control, detail: true, changes: briefFocusIntent, intent: briefScrollIntent, route: location.hash };
}

function revealMatterRecoveryFocus(control) {
  const short = shortMatterDetail(control);
  const recovery = visibleControl(document.querySelector('[data-matter-recovery]'));
  const refusal = short && visibleControl(document.querySelector('[data-snooze-refusal]'));
  if (screenIs(WIDE) || !control?.closest('[data-matter]') || !control.getBoundingClientRect ||
      (!recovery && !refusal) || document.getElementById('more').matches(':popover-open') ||
      (!short && !control.matches(':focus-visible'))) return;
  // Detail controls have a 2 px outline with a 2 px offset.
  const actions = short ? control.closest('.field-edit')?.querySelector('.field-actions') : null;
  const room = briefControlRoom(control, briefScrollRoom(), 4, actions);
  const move = room && briefControlScroll(room);
  if (move) room.owner.scrollTop += move > 0 ? Math.ceil(move) : Math.floor(move);
}

function rememberBriefSourcePosition(saved, source) {
  // The Source focus ring is inset, so the control itself is the extent.
  const room = briefControlRoom(source);
  Object.assign(saved, {
    source, width: window.innerWidth, height: window.innerHeight, scroll: briefScrollPosition(),
    visible: Boolean(room && briefControlScroll(room) === 0),
  });
}

function revealSourceAfterBriefDraw(current) {
  const queue = grid.queue;
  void queue.then(() => {
    if (!current()) return;
    if (queue !== grid.queue) {
      revealSourceAfterBriefDraw(current);
      return;
    }
    const rect = focusedBriefSource()?.getBoundingClientRect?.();
    if (!rect || !visibleControl(document.querySelector('[data-notice]'))) return;
    const stack = document.querySelector('.notice-stack');
    const covered = [...stack.children].some((notice) => {
      const box = visibleControl(notice) && notice.getBoundingClientRect?.();
      return box && overlapsRect(rect, box);
    });
    if (!covered) return;
    const overlap = briefStackOverlap(rect, stack.getBoundingClientRect());
    if (overlap?.within && overlap.covered > 0) overlap.owner.scrollTop += Math.ceil(overlap.covered);
  });
}

// The component can remove rows before the app sees the new width. Remember
// the focused Source in the view itself, including where the person scrolled.
function rememberBriefSourceFocus() {
  const source = focusedBriefSource();
  if (!source) {
    grid.sourceFocus = null;
    return;
  }
  const id = source.getAttribute('data-tracker-control-qid');
  const saved = grid.sourceFocus;
  // The same Source can regain focus between fits before the next table is
  // cleared. Keep its original scroll until the person moves or scrolls.
  if (saved?.id === id && saved.session === drawn.session && saved.route === location.hash &&
      saved.intent === briefScrollIntent) return;
  grid.sourceFocus = { id, session: drawn.session, route: location.hash, intent: briefScrollIntent };
  rememberBriefSourcePosition(grid.sourceFocus, source);
}

function rememberBriefSourceScroll() {
  const source = focusedBriefSource();
  if (!source) return;
  const saved = grid.sourceFocus;
  if (!saved || saved.intent !== briefScrollIntent) rememberBriefSourceFocus();
  else if (saved.source === source && saved.width === window.innerWidth && saved.height === window.innerHeight) rememberBriefSourcePosition(saved, source);
}

function restoreBriefSourceFocus({ allowFallback = true, refitting = false } = {}) {
  const saved = grid.sourceFocus;
  if (!saved || saved.session !== drawn.session || saved.route !== location.hash) return;
  const links = [...document.querySelectorAll('[data-view="brief"] .row-source')];
  const link = links.find((source) =>
    source.getAttribute('data-tracker-control-qid') === saved.id && visibleControl(source));
  const active = document.activeElement;
  if (active && active !== document.body && active !== link) return;
  if (!link && !allowFallback) return;
  if ((refitting || saved.width !== window.innerWidth) && saved.intent === briefScrollIntent) {
    const [rows, body, page] = saved.scroll;
    document.querySelector('[data-scroll="rows"]').scrollTop = rows;
    document.body.scrollTop = body;
    if (window.scrollY !== page) window.scrollTo(0, page);
  }
  const target = link ?? visibleBriefTitles().find((title) =>
    title.getAttribute('data-tracker-control-qid') === saved.id) ?? briefFocusFallback();
  if (target !== active) target?.focus({ preventScroll: true });
  return link;
}

function finishBriefSourceResize(saved, width, height) {
  const queue = grid.queue;
  void queue.then(() => window.requestAnimationFrame(() => {
    if (grid.sourceFocus !== saved || width !== window.innerWidth || height !== window.innerHeight) return;
    // A scrollbar can queue another fit after the first draw.
    if (queue !== grid.queue) {
      finishBriefSourceResize(saved, width, height);
      return;
    }
    const link = restoreBriefSourceFocus({ allowFallback: false, refitting: true });
    if (!link || saved.intent !== briefScrollIntent) return;
    const room = saved.visible && briefControlRoom(link);
    if (room) {
      const move = briefControlScroll(room);
      if (move) room.owner.scrollTop += move > 0 ? Math.ceil(move) : Math.floor(move);
    }
    rememberBriefSourcePosition(saved, link);
  }));
}

function revealBriefRow(link) {
  const overlap = briefRecoveryOverlap(link);
  if (overlap?.covered > 0) overlap.owner.scrollTop += Math.ceil(overlap.covered);
}

function inBriefViewport(link) {
  const rect = link.getBoundingClientRect?.();
  if (!rect) return true;
  const region = screenIs(WIDE) ? document.querySelector('[data-scroll="rows"]').getBoundingClientRect() : null;
  return rect.bottom > (region?.top ?? 0) && rect.top < (region?.bottom ?? document.body.clientHeight) &&
    !(briefRecoveryOverlap(link)?.covered > 0);
}

function briefTitlesNear(titles, original) {
  const index = titles.indexOf(original);
  return titles.map((link, at) => ({ link, at }))
    .sort((a, b) => Math.abs(a.at - index) - Math.abs(b.at - index) || b.at - a.at)
    .map(({ link }) => link);
}

// Follow the action if focus was on this row when it left. A focus move
// during the request or the redraw takes precedence.
function focusAfterDone(button, keepLink = false, continuation = null) {
  const active = document.activeElement;
  const row = doneRow(button);
  if (active !== button && (!row || row !== active?.closest('.tabulator-row, .fallback-row'))) return () => {};
  const original = row?.querySelector('.row-title');
  const destinations = continuation?.destinations ??
    briefTitlesNear(visibleBriefTitles(), original).map((link) => link.getAttribute('href'));
  const details = button.closest('[data-panel-matter], [data-matter]');
  return (lostByRefit = false) => {
    if (continuation && continuation.scrollIntent !== briefScrollIntent) return;
    const focused = document.activeElement;
    if (focused && ((!lostByRefit && visibleControl(active)) || (focused !== active && focused !== document.body))) return;
    const shown = visibleBriefTitles();
    const byHref = new Map(shown.map((link) => [link.getAttribute('href'), link]));
    const neighbors = destinations.map((href) => byHref.get(href)).filter(Boolean);
    const preferred = keepLink && original ? byHref.get(original.getAttribute('href')) : null;
    const target = preferred ?? neighbors.find(inBriefViewport) ?? shown.find(inBriefViewport) ?? neighbors[0] ?? shown[0];
    const reopen = details?.querySelector('[data-reopen]');
    if (visibleControl(reopen)) {
      reopen.focus({ preventScroll: true });
    } else {
      if (target) revealBriefRow(target);
      (target ?? briefFocusFallback())?.focus({ preventScroll: true });
      if (target && document.activeElement === target) {
        return { link: target, destinations, focusIntent: briefFocusIntent, scrollIntent: briefScrollIntent };
      }
    }
  };
}

function preserveBriefRowFocus(current, continuation) {
  let restore;
  const remember = () => {
    const active = document.activeElement;
    if (!active || active === document.body) return;
    const link = active.closest('.row-title');
    // A provisional neighbor still carries the original Done row's order.
    // A deliberate focus move instead starts from the user's new control.
    const stillFollowing = active === continuation?.link && continuation.focusIntent === briefFocusIntent;
    restore = link?.closest('[data-view="brief"]') ? focusAfterDone(link, true, stillFollowing ? continuation : null) : null;
  };
  remember();
  document.addEventListener('focusin', remember);
  return (drawn) => {
    document.removeEventListener?.('focusin', remember);
    if (drawn && current()) restore?.();
  };
}

function restoreBriefIssueFocus() {
  // Unlike an ordinary grid redraw, a remount or plain list draw does not
  // remember the focused control. Restore only its receipt or its own title.
  const saved = grid.issueFocus;
  const active = document.activeElement;
  if (!saved || (active && active !== document.body) || saved.scroll !== briefScrollIntent ||
      saved.session !== drawn.session || saved.route !== location.hash) return;
  const row = document.querySelector('[data-view="brief"] [data-row-issue="' + saved.matter + '"]');
  const issue = row?.querySelector('.row-issue');
  const control = issue?.getAttribute('data-tracker-control-qid') === saved.receipt
    ? issue : row?.querySelector('.row-title');
  if (!visibleControl(control)) {
    grid.issueFocus = null;
    return;
  }
  revealBriefRow(control);
  control.focus({ preventScroll: true });
}

// One current Done or Undo per matter. The input and request ID belong
// to the attempt, including any automatic retry and subsequent user retry.
function newMatterWrite(before, input, action, owner, other = false) {
  const versions = new Map([[before.version, before]]);
  const seen = matterReads.get(before.id);
  if (seen) versions.set(seen.version, seen);
  return { before, input, action, owner, other, request: crypto.randomUUID(), session: drawn.session, phase: 'ready', attempted: false, editRevisions: new Set(), versions };
}

function matterRecovery(phase) {
  return phase === 'uncertain' || phase === 'ambiguous';
}

function matterAttempts(id) {
  return [matterWrites.get(id), ...(otherMatterWrites.get(id) ?? [])].filter(Boolean);
}

function allMatterAttempts() {
  return [...matterWrites.values(), ...[...otherMatterWrites.values()].flatMap((writes) => [...writes])];
}

function ownsMatterWrite(write) {
  const id = write.before.id;
  return write.session === drawn.session &&
    (write.other ? otherMatterWrites.get(id)?.has(write) : matterWrites.get(id) === write);
}

function followedRetry(write) {
  return write?.phase === 'uncertain' && !write.displaced && write.followed && write.action !== 'Undo';
}

function blockingMatterReplay(id, except = null) {
  const currentVersion = matterReads.get(id)?.version ?? 0;
  return matterAttempts(id).find((write) => {
    if (write === except || write.displaced) return false;
    if (followedRetry(except) && savingMatterWrite(write)) return true;
    if (!write.replayed) return false;
    if (write.phase === 'saving') return true;
    if (write.phase !== 'uncertain') return false;
    // Reading the old disposition again, even at a newer edit revision,
    // doesn't settle a replay. Keep the fresh-control path after a proven
    // disposition change, including a return from an observed disposition.
    return ![...write.versions.values()].some((matter) =>
      matter.version > write.before.version && matter.version <= currentVersion && !sameMatterDisposition(matter, write.before));
  });
}

function matterReplayDescription(write) {
  return write.phase === 'saving'
    ? `Waiting for ${write.action}. Choose again when it finishes.`
    : `Retry ${write.action} in the recovery notice before choosing another action.`;
}

function setMatterReplayDescription(control, replay) {
  if (replay) {
    const description = matterReplayDescription(replay);
    control.setAttribute('aria-description', description);
    control.setAttribute('title', description);
  } else if (control.hasAttribute('aria-description')) {
    control.removeAttribute('aria-description');
    control.removeAttribute('title');
  }
}

function keepMatterNotice(id) {
  if (notice.about !== id || !notice.matterUndo || !noticeUndoes(id)) return;
  // The Snooze refusal has its own notice. Its wait cannot renew an Undo.
  const waiting = matterAttempts(id).some((write) => write.action !== 'Snooze' && savingMatterWrite(write));
  if (waiting === notice.waiting) return;
  notice.waiting = waiting;
  if (waiting) clearTimeout(notice.timer);
  else expireNotice(document.querySelector('[data-notice]'));
}

function savingMatterWrite(write) {
  return write.phase === 'saving' && !write.displaced;
}

function reopenSaving(id) {
  return matterAttempts(id).some((write) => write.action === 'Reopen' && savingMatterWrite(write));
}

const matterActionSnapshots = new WeakMap();

function registerMatterAction(control, matter) {
  control.setAttribute('data-matter-action-for', matter.id);
  matterActionSnapshots.set(control, matter);
  updateMatterAction(control);
}

function updateMatterAction(control) {
  const matter = matterActionSnapshots.get(control);
  if (control.hasAttribute('data-matter-save')) {
    const refreshing = olderDisposition(matter);
    control.setAttribute('aria-disabled', String(refreshing));
    if (refreshing && !control.disabled) control.textContent = 'Refreshing…';
    return;
  }
  if (control.hasAttribute('data-done-for')) {
    setDonePhase(control, donePhase(matter));
    const continuing = matchesMatterControl(matterWrites.get(matter.id), matter, { to: 'done' }, 'Done');
    setMatterReplayDescription(control, blockingMatterReplay(matter.id, continuing ? matterWrites.get(matter.id) : null));
    return;
  }
  const stale = staleMatterControl(matter);
  const reopen = control.hasAttribute('data-reopen-for');
  const saving = reopen && reopenSaving(matter.id);
  const reopening = reopen ? matchingOtherMatterWrite(matter, { to: 'open' }, 'Reopen') : null;
  const replay = reopen ? blockingMatterReplay(matter.id, reopening) : null;
  const disabled = String(stale || saving || !!replay);
  if (control.getAttribute('aria-disabled') !== disabled) control.setAttribute('aria-disabled', disabled);
  if (reopen) {
    setMatterReplayDescription(control, replay);
    const restoring = control.hasAttribute('data-restore');
    const label = restoring ? (saving ? 'Restoring…' : 'Restore') : (saving ? 'Reopening…' : 'Reopen');
    if (control.textContent !== label) control.textContent = label;
  } else if (stale && control.getAttribute('data-more-anchor') === 'on') {
    closeMore();
  }
}

function updateMatterActions(id) {
  for (const control of document.querySelectorAll(`[data-matter-action-for="${id}"]`)) updateMatterAction(control);
  if (moreFor?.id === id) updateMoreReplay(id);
  if (notice.matterUndo?.before.id === id) {
    const undo = document.querySelector('[data-notice-undo]');
    const replay = blockingMatterReplay(id);
    undo.setAttribute('aria-disabled', String(!!replay));
    setMatterReplayDescription(undo, replay);
  }
}

function setMatterWritePhase(write, phase, focus) {
  write.phase = phase;
  const id = write.before.id;
  keepMatterNotice(id);
  updateMatterActions(id);
  drawMatterRecovery(focus);
}

function releaseMatterWrite(write) {
  const id = write.before.id;
  if (write.other) {
    const running = otherMatterWrites.get(id);
    if (!running?.delete(write)) return;
    if (running.size === 0) otherMatterWrites.delete(id);
  } else {
    if (matterWrites.get(id) !== write) return;
    matterWrites.delete(id);
  }
  if (prepaintedBriefCounts?.write === write) prepaintedBriefCounts = null;
  setMatterWritePhase(write, 'ready');
}

function addMatterPendingRow(box, write, text) {
  box.append(el('div', { class: 'matter-recovery-row', 'data-pending-request': write.request, 'data-matter-pending': write.action }, el('span', { text })));
}

function drawMatterPending() {
  const box = document.querySelector('[data-matter-pending-rows]');
  const blockers = ['header.bar', '[data-status-bar]', '[data-matter-recovery]', '[data-snooze-refusal]', '[data-notice]']
    .map((selector) => document.querySelector(selector))
    .filter(visibleControl).map(noticeBounds).filter(Boolean);
  const visible = new Map();
  const inlineDone = [];
  const announcements = [];
  let anySaving = false;
  for (const write of [...allMatterAttempts(), ...displacedMatterChecks.values()]) {
    if (!savingMatterWrite(write)) {
      write.pendingAnnounced = false;
      continue;
    }
    anySaving = true;
    const action = write.check ? 'Checking the status of' :
      ({ Done: 'Saving Done for', Reopen: 'Reopening', Undo: 'Undoing the change to' }[write.action] ?? `Saving ${write.action.toLowerCase()} for`);
    const text = `${action} ${write.before.title}…`;
    if (!write.pendingAnnounced) announcements.push(text);
    write.pendingAnnounced = true;
    const inline = write.action === 'Done' && !write.check ? doneControls(write.before.id).filter((button) =>
      button.getAttribute('data-done-saving') === 'yes' && visibleDonePending(button, blockers)) : [];
    if (inline.length) inlineDone.push({ write, text, labels: inline.map(donePendingRect) });
    else visible.set(write.request, { write, text });
  }
  for (const row of [...box.children]) {
    if (!visible.delete(row.getAttribute('data-pending-request'))) row.remove();
  }
  for (const { write, text } of visible.values()) {
    addMatterPendingRow(box, write, text);
  }
  box.hidden = box.children.length === 0;
  // Start with notices needed independently of this box. Adding another
  // notice grows the box upwards, so each newly covered label joins once.
  let uncovered = inlineDone;
  while (!box.hidden && uncovered.length) {
    const bounds = noticeBounds(box);
    if (!bounds) break;
    const covered = uncovered.filter(({ labels }) => labels.every((rect) => rect && overlapsRect(rect, bounds)));
    if (!covered.length) break;
    for (const { write, text } of covered) addMatterPendingRow(box, write, text);
    uncovered = uncovered.filter((entry) => !covered.includes(entry));
  }
  const status = document.querySelector('[data-matter-pending-status]');
  if (announcements.length) status.textContent = announcements.join(' ');
  else if (!anySaving && status.textContent) status.textContent = '';
  fitNotesEditor();
}

function recoveryActionControl(target) {
  const control = target?.closest?.('a, button');
  return control?.closest('[data-recovery-request]') || control?.matches('[data-notice-undo]') ? control : null;
}

function recoveryReference(control) {
  const reference = control?.closest('[data-recovery-request]')?.querySelector('[data-recovery-reference]');
  return visibleControl(reference) ? reference : null;
}

// Keep the focused action and its reference inside the same scrollport. If
// another action fits there too, reveal it without losing the first one.
function noticeActionOffset(clip, control, ...companions) {
  const room = clip.getBoundingClientRect?.();
  const rect = control.getBoundingClientRect?.();
  if (!room?.height || !rect?.height) return 0;
  const ring = 4;
  let top = rect.top - ring;
  let bottom = rect.bottom + ring;
  for (const companion of companions) {
    if (!companion || (clip.matches('[data-matter-recovery]') && companion.closest('[data-matter-recovery]') !== clip)) continue;
    const bounds = companion.getBoundingClientRect?.();
    if (!bounds?.height) continue;
    const start = Math.min(top, bounds.top - ring);
    const end = Math.max(bottom, bounds.bottom + ring);
    if (end - start <= room.height) [top, bottom] = [start, end];
  }
  return top < room.top ? Math.floor(top - room.top) : Math.max(0, Math.ceil(bottom - room.bottom));
}

function fitRecoveryAction(control, undo = null) {
  const stack = control?.closest('.notice-stack');
  const recovery = stack?.querySelector('[data-matter-recovery]');
  if (!visibleControl(recovery) || !visibleControl(control)) return;
  const reference = recoveryReference(control);
  if (control.closest('[data-matter-recovery]') === recovery && recovery.scrollHeight > recovery.clientHeight) {
    recovery.scrollTop += noticeActionOffset(recovery, control, reference);
  }
  if (stack.scrollHeight > stack.clientHeight) {
    stack.scrollTop += noticeActionOffset(stack, control, reference, undo);
  }
}

// Focus and an inspection own their layout only until a deliberate move.
// A refit looks at the current geometry and does not retake either one.
function fitRecoveryRoom() {
  const active = document.activeElement;
  const action = recoveryActionControl(active);
  const route = location.hash;
  const intent = briefScrollIntent;
  const inspection = recoveryInspection;
  if (inspection?.ready && inspection.route === route && inspection.intent === intent &&
      (action || active === document.body) && !screenIs(WIDE) && window.innerHeight <= 450) {
    const recovery = document.querySelector('[data-matter-recovery]');
    const detail = document.querySelector('[data-view="matter"]');
    const box = visibleControl(detail) ? detail.querySelector('[data-matter][data-at="summary"]') : null;
    if (visibleControl(recovery) && box?.getAttribute('data-shows') === inspection.matter && !box.querySelector('.field-edit')) {
      const summary = box.querySelector('[aria-labelledby="summary"]');
      const heading = summary?.querySelector('h2')?.getBoundingClientRect?.();
      const text = summary?.querySelector('p')?.getBoundingClientRect?.();
      const notices = document.querySelector('.notice-stack').getBoundingClientRect?.();
      const header = document.querySelector('header.bar').getBoundingClientRect?.();
      if (heading && text && notices && header && (heading.top < header.bottom || text.bottom > notices.top)) {
        const move = Math.floor(heading.top - header.bottom - 4);
        if (move) briefScrollRoom().owner.scrollTop += move;
      }
    }
  }
  if (action && recoveryAction?.control === action && recoveryAction.route === route && recoveryAction.intent === intent) {
    const undo = document.querySelector('[data-notice-undo]');
    fitRecoveryAction(action, visibleControl(undo) && undo !== action ? undo : null);
  }
}

function refitRecoveryRoom() {
  if (!recoveryInspection && !recoveryAction) return;
  fitRecoveryRoom();
  window.requestAnimationFrame?.(fitRecoveryRoom);
}

function drawMatterRecovery(focus) {
  const box = document.querySelector('[data-matter-recovery]');
  const active = document.activeElement;
  const keepInView = active?.closest('[data-recovery-request]') &&
    noticeActionOffset(box, active, recoveryReference(active)) === 0 &&
    noticeActionOffset(box.closest('.notice-stack'), active, recoveryReference(active)) === 0;
  const attempts = new Map([...allMatterAttempts(), ...displacedMatterChecks.values()]
    .filter((write) => !write.displaced && matterRecovery(write.phase)).map((write) => [write.request, write]));
  const titled = new Map();
  const sharedTitles = new Set();
  for (const { before: { id, title } } of attempts.values()) {
    if (titled.has(title) && titled.get(title) !== id) sharedTitles.add(title);
    titled.set(title, id);
  }
  const waiting = new Map(attempts);
  // Keep surviving rows in place so another matter's reply can't blur them.
  for (const row of [...box.children]) {
    if (!waiting.delete(row.getAttribute('data-recovery-request'))) row.remove();
  }
  if (waiting.size && document.activeElement?.closest('.field-edit')) {
    queueShortMatterNoticeFocus(document.activeElement);
  }
  if (waiting.size && focus && focus.control === document.activeElement && focus.control?.closest('[data-view="brief"]') && doneRow(focus.control)) {
    const rect = focus.control.getBoundingClientRect?.();
    if (rect && !(briefRecoveryOverlap(focus.control, rect)?.covered > 0)) recoveryFocus = focus;
  }
  box.hidden = box.children.length === 0 && waiting.size === 0;
  for (const write of waiting.values()) {
    const ambiguous = write.phase === 'ambiguous';
    const matter = write.before;
    const link = el('a', { href: `#/matter/${matter.id}?at=summary`, text: matter.title });
    const text = write.check ? 'Check status' : ambiguous ? 'Close' : `Retry ${write.action}`;
    const label = `${ambiguous ? 'Close notice' : text} for ${matter.title}`;
    const control = el('button', { type: 'button', class: 'notice-action', 'aria-label': label, text, onclick: (event) => {
      if (!write.check && !ambiguous && blockingMatterReplay(write.before.id, write)) return;
      if (document.activeElement === event.target) focusMatterWrite(write.owner);
      if (write.check) void checkDisplacedMatter(write);
      else if (ambiguous) releaseMatterWrite(write);
      else if (write.phase === 'uncertain') void runMatterWrite(write);
    } });
    if (ambiguous) control.setAttribute('data-recovery-close', '');
    box.append(el('div', { class: 'matter-recovery-row', role: 'status', 'data-recovery-request': write.request },
      el('span', {}, `${write.action} for `, link, ambiguous
        ? ' could not be confirmed. Review the current matter before making another change.' : ' could not be confirmed.',
      el('small', { 'data-recovery-reference': '', hidden: true })),
      control));
  }
  for (const row of box.children) {
    const write = attempts.get(row.getAttribute('data-recovery-request'));
    const control = row.querySelector('button');
    const reference = row.querySelector('[data-recovery-reference]');
    const { id, lane, title } = write.before;
    // Keep the reference once it has identified this action, even as others resolve.
    if (reference.hidden && sharedTitles.has(title)) {
      const detail = [lane && laneName(lane), `Matter ${id}`].filter(Boolean).join(' · ');
      reference.textContent = detail;
      reference.hidden = false;
      row.querySelector('a').setAttribute('aria-label', `${title}, ${detail}`);
      control.setAttribute('aria-label', `${control.getAttribute('aria-label')}, ${detail}`);
    }
    if (write.phase !== 'uncertain' || write.check) continue;
    const replay = blockingMatterReplay(write.before.id, write);
    control.setAttribute('aria-disabled', String(!!replay));
    setMatterReplayDescription(control, replay);
  }
  drawMatterPending();
  if (keepInView && active === document.activeElement) fitRecoveryAction(active);
  if (waiting.size && followsMatterNotice(focus) && !recoveryFocus?.detail) {
    revealMatterRecoveryFocus(focus.control);
  }
}

function focusMatterWrite(owner) {
  (visibleControl(owner) ? owner : briefFocusFallback())?.focus({ preventScroll: true });
}

// After an Undo the matter is back as it was. Continue at its own row or its
// ordinary action once it is drawn, never at the region the change came from
// or the Brief's Try again control, and only while the person has not moved
// on themselves.
function focusAfterUndo(id, owner, focus, session) {
  let changes = focus.changes;
  const intent = focus.intent;
  const route = focus.route;
  const moved = () => session !== drawn.session || intent !== briefScrollIntent ||
    changes !== briefFocusIntent || route !== location.hash;
  let placed = null;
  // 'row' once the matter's own row or action has focus, 'moved' when the
  // person has gone elsewhere, 'missing' while no such row is drawn, and
  // 'fallback' when the Brief shows no row for it.
  const place = (last) => {
    if (moved()) return 'moved';
    const active = document.activeElement;
    const notice = document.querySelector('[data-notice-undo]');
    const fallback = briefFocusFallback();
    const retry = document.querySelector('[data-retry]');
    const stillFollowing = !active || active === document.body || active === placed ||
      active === focus.control || active === notice || active === owner ||
      active === retry || active?.hasAttribute?.('data-scroll');
    if (!stillFollowing) return 'moved';
    const title = [...document.querySelectorAll('[data-view="brief"] .row-title')]
      .filter(visibleControl)
      .find((link) => link.getAttribute('href')?.split('?')[0] === `#/matter/${id}`);
    const target = title ?? doneControls(id).find(visibleControl);
    if (target) {
      revealBriefRow(target);
      target.focus({ preventScroll: true });
      changes = briefFocusIntent;
      placed = target;
      return 'row';
    }
    if (!last) return 'missing';
    fallback?.focus({ preventScroll: true });
    changes = briefFocusIntent;
    return 'fallback';
  };
  // A lane that was empty and is shown again is drawn by its table a moment
  // after its row appears, which replaces the row's cells. Keep following
  // the row through that, and stop at once for anything the person does.
  const keep = () => {
    const stop = Date.now() + BRIEF_SETTLE;
    const check = () => {
      if (moved() || Date.now() > stop) return;
      const active = document.activeElement;
      if (active && active !== document.body && active !== placed) return;
      if ((!active || active === document.body) && place(false) === 'moved') return;
      setTimeout(check, 100);
    };
    setTimeout(check, 100);
  };
  return async () => {
    // A phone can draw the rows again to fit the room the restored row gives
    // the page, so the row may not be there until that draw has settled.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await briefRowsSettled(() => !moved());
      const result = place(attempt === 2);
      if (result === 'missing') continue;
      if (result === 'row') keep();
      return;
    }
  };
}

// How long after a restored row is drawn the Brief may still draw it again.
const BRIEF_SETTLE = 4000;

// Waits until the Brief has no draw under way or queued behind the last one,
// including a refit the browser reports once the rows are in place.
async function briefRowsSettled(still) {
  let rows;
  do {
    rows = grid.drawing;
    await rows;
    await nextBriefFrame();
  } while (still() && rows !== grid.drawing);
}

function nextBriefFrame() {
  return new Promise((resolve) => {
    const frame = window.requestAnimationFrame ?? globalThis.requestAnimationFrame;
    if (typeof frame === 'function') {
      const timer = setTimeout(resolve, 100);
      frame(() => {
        clearTimeout(timer);
        resolve();
      });
    } else {
      setTimeout(resolve, 0);
    }
  });
}

// Try again on a Brief that could not be loaded. Once the rows are back,
// keyboard focus continues at the Brief's rows, which the hidden Try again
// control leaves behind, unless the person has moved on or a newer draw owns
// the screen.
async function retryBrief() {
  const retry = document.querySelector('[data-retry]');
  const active = document.activeElement;
  const asked = !active || active === document.body || active === retry
    ? { changes: briefFocusIntent, scroll: briefScrollIntent, route: location.hash, session: drawn.session } : null;
  const token = await rerender();
  if (!asked || token === undefined) return;
  const still = () => latest(token) && asked.session === drawn.session && asked.route === location.hash &&
    asked.changes === briefFocusIntent && asked.scroll === briefScrollIntent;
  if (!still() || view.brief === null || !retry.hidden) return;
  await briefRowsSettled(still);
  if (!still() || view.brief === null) return;
  const now = document.activeElement;
  const rows = document.querySelector('[data-scroll="rows"]');
  if ((!now || now === document.body || now === retry) && visibleControl(rows)) rows.focus({ preventScroll: true });
}

function sameDisposition(matter, input) {
  return matter.state === input.to && matter.snoozed_until === (input.until ?? null);
}

function unobservedRevisions(write, from, to) {
  if (to < from) return Infinity;
  let gap = to - from;
  for (const version of write.editRevisions) {
    if (version >= from && version < to) gap -= 1;
  }
  return gap;
}

function sameMatterDisposition(current, previous) {
  return sameDisposition(current, { to: previous.state, until: previous.snoozed_until });
}

// Only a control for the same revision can continue an attempt implicitly.
// The separate Retry control keeps the original input and preflight.
function matchesMatterControl(write, matter, input, action) {
  return write?.action === action && !write.displaced && write.before.version === matter.version &&
    sameMatterDisposition(matter, write.before) && write.input.to === input.to && write.input.until === input.until;
}

// Leaving a disposition and coming back takes at least two changes that
// weren't confirmed as edits that kept the disposition.
function keptDisposition(current, previous, write) {
  return sameMatterDisposition(current, previous) && unobservedRevisions(write, previous.version, current.version) <= 1;
}

function knownMatterWriteStart(write, matter) {
  const { before } = write;
  return matter?.id === before.id && sameMatterDisposition(matter, before) &&
    unobservedRevisions(write, before.version, matter.version) === 0;
}

function advanceMatterEditors(id, from, to) {
  if (to !== from + 1) return;
  for (const row of document.querySelectorAll(`[data-editor-for="${id}"][data-editor-draft-version="${from}"]`)) {
    row.setAttribute('data-editor-draft-version', String(to));
  }
}

function olderDisposition(matter) {
  return matter.version < (matterDispositionVersions.get(matter.id) ?? 0);
}

function olderObservation(matter) {
  return matter.version < (matterReads.get(matter.id)?.version ?? 0);
}

function newerConflictingDisposition(current, receipt) {
  return current?.id === receipt.id && current.version > receipt.version && !sameMatterDisposition(current, receipt);
}

function reflectsMatter(row, current) {
  return row?.id === current.id && row.version >= current.version && sameMatterDisposition(row, current);
}

function rememberMatterRead(matter) {
  const blocked = blockingMatterReplay(matter.id);
  rememberMatterVersion(matter);
  if (olderObservation(matter)) return;
  const previous = matterReads.get(matter.id);
  matterReads.set(matter.id, matter);
  if (blocked !== blockingMatterReplay(matter.id) || (previous && newerConflictingDisposition(matter, previous))) {
    updateMatterActions(matter.id);
    if (blocked) drawMatterRecovery();
  }
  if (!notice.matterReceipt || !newerConflictingDisposition(matter, notice.matterReceipt)) return;
  const box = document.querySelector('[data-notice]');
  const undo = box.querySelector('[data-notice-undo]');
  if (!box.hidden && document.activeElement === undo) {
    focusMatterWrite(notice.matterUndo?.owner);
  }
  clearTimeout(notice.timer);
  box.hidden = true;
  undo.hidden = true;
  undo.onclick = null;
  notice.about = null;
  notice.matterUndo = null;
  notice.matterReceipt = null;
  notice.waiting = false;
}

function rememberMatterVersion(matter) {
  for (const write of matterAttempts(matter.id)) write.versions.set(matter.version, matter);
}

function observeMatterDisposition(current) {
  if (current.result !== 'matter') return;
  const { matter } = current;
  if (olderDisposition(matter) || olderObservation(matter) ||
      (matterConfirmationDraw?.id === matter.id && matterConfirmationDraw.version === matter.version && latest(matterConfirmationDraw.token)) ||
      matterObservations.get(matter.id)?.matter.version === matter.version) return;
  // This read describes the matter, but cannot identify the request that
  // changed it. Update detail and counts without a confirmation or Undo.
  const observation = { matter, counts: null };
  matterObservations.set(matter.id, observation);
  rememberMatterRead(matter);
  void rerender({ observation }, { stateRefresh: true, keepMatter: { id: matter.id, version: matter.version } });
}

async function checkDisplacedMatter(attempt, observed) {
  if (attempt.session !== drawn.session || attempt.phase === 'saving') return;
  if (displacedMatterChecks.has(attempt.request)) {
    attempt.phase = 'saving';
    drawMatterRecovery();
  }
  const current = observed ?? await attempt.check();
  if (attempt.session !== drawn.session) return;
  if (current.result === 'matter' && current.matter.version >= attempt.minimumVersion) {
    if (displacedMatterChecks.delete(attempt.request)) drawMatterRecovery();
    observeMatterDisposition(current);
  } else {
    attempt.phase = 'uncertain';
    displacedMatterChecks.set(attempt.request, attempt);
    drawMatterRecovery();
  }
}

async function runMatterWrite(write, button, keyboardDone = false) {
  const { before, input, action, confirmed } = write;
  const id = before.id;
  const retry = write.phase === 'uncertain';
  if (write.session !== drawn.session || (retry && !ownsMatterWrite(write)) || blockingMatterReplay(id, write)) return;
  // An explicit Retry is a fresh choice for the retained request ID.
  if (retry && action !== 'Undo') write.followed = false;
  if (snoozeRefusal.matter === id) clearSnoozeRefusal();
  let reconcile = write.attempted;
  let current;
  const focus = { control: document.activeElement, changes: briefFocusIntent, intent: briefScrollIntent, route: location.hash };
  const shortNotes = retry && action === 'Done' ? notesBeforeRetry(id, focus) : null;
  const rowDone = action === 'Done' && button && doneRow(button);
  const phoneDone = rowDone && button === focus.control && button.closest('.tabulator-row') && screenIs(NARROW)
    ? { refits: briefPhoneRefits, restore: focusAfterDone(button) }
    : null;
  for (const other of matterAttempts(id)) {
    if (other === write) continue;
    write.competing = other.competing = true;
    if (!retry) {
      other.followed = true;
      // Taking the winning Undo takes ownership of any further sends.
      if (action === 'Undo') other.displaced = true;
    }
  }
  if (write.other) {
    if (!otherMatterWrites.has(id)) otherMatterWrites.set(id, new Set());
    otherMatterWrites.get(id).add(write);
  } else {
    matterWrites.set(id, write);
  }
  setMatterWritePhase(write, 'saving');
  const owned = () => ownsMatterWrite(write);
  const read = () => send('matter_get', { matter: id }, AbortSignal.timeout(MATTER_REPLY_TIMEOUT));
  const newerKnown = () => olderDisposition(before) || olderObservation(before);
  const reconcileDisplaced = async (answer, current) => {
    releaseMatterWrite(write);
    if (write.session !== drawn.session || !['changed', 'unavailable'].includes(answer?.result)) return;
    const matter = answer.result === 'changed' ? answer.matter : null;
    if (matter) {
      rememberMatterVersion(matter);
      if (olderDisposition(matter) || olderObservation(matter)) return;
    }
    // An issued request can still land after its send ownership has ended.
    // Its recovery can read current state, even if its receipt never arrived.
    return checkDisplacedMatter({ before, action, owner: write.owner, request: write.request, session: write.session,
      minimumVersion: matter?.version ?? 0, phase: 'uncertain', check: read }, current);
  };
  const unresolved = () => {
    if (action !== 'Undo' && current?.result === 'matter' && sameDisposition(current.matter, input)) {
      observeMatterDisposition(current);
    }
    setMatterWritePhase(write, 'uncertain', focus);
    // A phone refit removed the initiating control while Done was pending.
    // Continue at this request's Retry if the person has kept their place.
    if (!keyboardDone || !phoneDone || phoneDone.refits === briefPhoneRefits || !screenIs(NARROW) ||
        focus.changes !== briefFocusIntent || focus.intent !== briefScrollIntent || focus.route !== location.hash ||
        document.activeElement !== document.body || doneControls(id).includes(button)) return;
    const control = document.querySelector(`[data-recovery-request="${write.request}"] button`);
    if (visibleControl(control) && control.getAttribute('aria-disabled') !== 'true') control.focus({ preventScroll: true });
  };
  const endOutdated = (observation) => {
    const report = !write.competing && !newerKnown();
    releaseMatterWrite(write);
    if (report) showNotice(`${before.title} has changed since this ${action} attempt.`);
    if (observation.result === 'matter') observeMatterDisposition(observation);
    else if (report) void rerender(null, { stateRefresh: true });
  };
  const unproven = (current) => {
    if (action !== 'Undo') return endOutdated(current);
    // A successful read with an unexplained gap cannot establish whether
    // this ID landed. Refresh the screen without replay or confirmation.
    setMatterWritePhase(write, 'ambiguous', focus);
    void rerender(null, { stateRefresh: true });
  };
  const sent = { ...input, request_id: write.request };
  const canSend = () => {
    if (!owned()) return false;
    if (write.displaced || (action === 'Undo' && !write.attempted && write.followed)) {
      releaseMatterWrite(write);
      return false;
    }
    return true;
  };
  let answer;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (!canSend()) return;
    if (reconcile || action === 'Undo') {
      current = await read();
      if (!canSend()) return;
      if (current.result === 'unavailable') break;
      const starting = current.result === 'matter' && sameMatterDisposition(current.matter, before);
      const target = current.result === 'matter' && sameDisposition(current.matter, input);
      const followedChange = reconcile && action !== 'Undo' && write.followed;
      const lostTurn = reconcile && ((starting && write.followed && action === 'Undo') ||
        (olderDisposition(before) && (starting || matterDispositionVersions.get(id) === current.matter?.version)));
      if ((!starting && !target) || olderDisposition(current.matter) || olderObservation(current.matter) || lostTurn) {
        endOutdated(current);
        return;
      }
      rememberMatterVersion(current.matter);
      if (target && !reconcile) {
        // No request with this ID could have landed. The desired disposition
        // is already current, including if an earlier preflight failed.
        releaseMatterWrite(write);
        observeMatterDisposition(current);
        return;
      }
      // The retained ID may have no receipt yet. A possible landing can
      // account for one extra change beyond the starting disposition.
      const gap = unobservedRevisions(write, before.version, current.matter.version);
      if (!(starting && gap <= 1) && !(target && gap >= 1 && gap <= 2)) {
        unproven(current);
        return;
      }
      if (followedChange) {
        // A later choice stopped the automatic replay. The starting revision
        // or a possible landing still leaves this exact request unconfirmed.
        if (starting && gap !== 0) endOutdated(current);
        else unresolved();
        return;
      }
    }
    if (reconcile) {
      if (blockingMatterReplay(id, write)) {
        unresolved();
        return;
      }
      // A first delivery can already be on the wire. Preserve that existing
      // overlap, but do not let a new same-tab intent pass an issued replay.
      write.replayed = true;
      updateMatterActions(id);
      drawMatterRecovery();
    }
    write.attempted = true;
    answer = await send('matter_set_state', sent, AbortSignal.timeout(MATTER_REPLY_TIMEOUT));
    if (answer.result === 'not_signed_in') {
      showAnswer(answer);
      return;
    }
    if (!owned() || write.displaced) return reconcileDisplaced(answer);
    if (answer.result !== 'unavailable') break;
    reconcile = true;
  }
  if (!owned()) return;
  if (!answer || answer.result === 'unavailable') {
    unresolved();
    return;
  }
  if (answer.result !== 'changed' && answer.result !== 'already_so') {
    if (action === 'Snooze') {
      const seen = matterReads.get(id);
      const stale = write.followed || olderDisposition(before) || (seen && newerConflictingDisposition(seen, before));
      releaseMatterWrite(write);
      if (!stale && focus.route === location.hash) showSnoozeRefusal(before, answer, focus);
      return;
    }
    const stale = action === 'Undo'
      ? write.followed || olderDisposition(before) || (olderObservation(before) && !knownMatterWriteStart(write, matterReads.get(id)))
      : newerKnown();
    releaseMatterWrite(write);
    if (!stale && !noticeUndoes(id)) showAnswer(answer);
    if (action === 'Reopen' && answer.result === 'changed_since' && focus.route === location.hash) {
      void rerender(null, { stateRefresh: true });
    }
    return;
  }
  // Even a superseded receipt can prove what this exact version held.
  // It does not become the current disposition unless it wins below.
  rememberMatterVersion(answer.matter);
  const behindObservation = olderObservation(answer.matter);
  if (olderDisposition(answer.matter) || (behindObservation && !sameMatterDisposition(matterReads.get(id), answer.matter))) {
    releaseMatterWrite(write);
    return;
  }
  if (reconcile || write.competing || behindObservation) {
    current = await read();
    if (!owned() || write.displaced) return reconcileDisplaced(answer, current);
    if (current.result === 'unavailable') {
      write.replayed = false; // The exact receipt has already settled the send.
      unresolved();
      return;
    }
    if (current.result !== 'matter' || olderObservation(current.matter) || !sameDisposition(current.matter, input)) {
      endOutdated(current);
      return;
    }
    if (!keptDisposition(current.matter, answer.matter, write)) {
      unproven(current);
      return;
    }
    if (olderDisposition(answer.matter)) {
      releaseMatterWrite(write);
      return;
    }
    rememberMatterRead(current.matter);
  }

  const observed = matterObservations.get(id);
  matterDispositionVersions.set(id, answer.matter.version);
  rememberMatterRead(answer.matter);
  const predecessor = write.versions.get(answer.matter.version - 1);
  const changed = answer.result === 'changed';
  if (changed) {
    for (const previous of matterAttempts(id)) {
      if (matterRecovery(previous.phase) && olderDisposition(previous.before)) releaseMatterWrite(previous);
    }
    const proven = knownMatterWriteStart(write, predecessor);
    const base = action === 'Undo' || (action === 'Done' && proven) ? predecessor : before;
    if (action !== 'Undo' || proven) {
      rebaseDrafts(view.drafts, id, base.version, answer.matter.version);
      advanceMatterEditors(id, base.version, answer.matter.version);
    }
  }

  let restoreFocus;
  if (write.other) {
    if (!confirmed && noticeUndoes(id) && !keepsMatterUndo(answer)) {
      document.querySelector('[data-notice]').hidden = true;
      notice.about = null;
      notice.matterUndo = null;
      notice.matterReceipt = null;
      notice.waiting = false;
    }
    restoreFocus = confirmed?.(answer, predecessor);
  }
  if (action === 'Done') {
    const controls = doneControls(id);
    const current = controls.find((control) => control === document.activeElement) ?? controls.find(visibleControl) ?? button;
    if (current) restoreFocus = focusAfterDone(current);
    if (changed && briefMotion()) {
      const row = controls.map(doneRow).find(visibleControl);
      row?.animate?.([{ opacity: 1 }, { opacity: .3 }], { duration: 150, easing: 'ease-out', fill: 'forwards' });
    }
    showMatterNotice(`Done: ${before.title}.`, before, answer, input, write.owner, predecessor, changed);
  }
  if (action === 'Undo' && write.restoreFocus) {
    restoreFocus = focusAfterUndo(id, write.owner, focus, write.session);
  }

  const route = location.hash;
  const intent = briefScrollIntent;
  const keepMatter = { id, shortNotes, version: confirmed && current?.matter?.version === answer.matter.version &&
    observed?.matter.version === answer.matter.version ? answer.matter.version : null };
  const counts = confirmedBriefCounts(write, answer, observed);
  const afterBrief = rowDone ? async (current) => {
    // A phone draw can queue another fit when its rows change the room.
    // Look for a neighbor only after the final fitted rows are in place.
    if (phoneDone) {
      let rows;
      do {
        rows = grid.drawing;
        await rows;
      } while (current() && rows !== grid.drawing);
    }
    const stillFollowing = current() && focus.changes === briefFocusIntent && focus.intent === briefScrollIntent && focus.route === location.hash;
    const refitted = phoneDone && phoneDone.refits !== briefPhoneRefits && screenIs(NARROW);
    const continuation = stillFollowing ? (refitted ? phoneDone.restore(true) : restoreFocus?.()) : null;
    restoreFocus = null;
    return continuation;
  } : null;
  // The receipt settles the write. A delayed draw owns presentation only.
  releaseMatterWrite(write);
  if (retry && changed && action === 'Done' && noticeUndoes(id) && focus.intent === briefScrollIntent && focus.route === location.hash) {
    const undo = document.querySelector('[data-notice-undo]');
    const active = document.activeElement;
    fitRecoveryAction(active?.closest('[data-recovery-request]') ? active : undo, undo);
  }
  const drawing = rerender(counts, { stateRefresh: true, keepMatter, afterBrief });
  const confirmation = { id, version: answer.matter.version, token: drawn.latest };
  matterConfirmationDraw = confirmation;
  try {
    const completed = await drawing;
    const stillDrawn = () => write.session === drawn.session && latest(completed ?? confirmation.token) && location.hash === route;
    if (stillDrawn()) {
      restoreFocus?.();
      if (changed && action === 'Done') revealSourceAfterBriefDraw(() =>
        stillDrawn() && notice.matterReceipt === answer.matter && intent === briefScrollIntent);
    }
  } finally {
    if (matterConfirmationDraw === confirmation) matterConfirmationDraw = null;
  }
}

// A row still in its original disposition can check a missing Done reply.
// An explicit Done after a confirmed Reopen is a new write.
function markDone(matter, button, keyboard) {
  const now = Date.now();
  const prior = matterWrites.get(matter.id);
  const input = { matter: matter.id, to: 'done' };
  const continuing = matchesMatterControl(prior, matter, input, 'Done');
  if (button.disabled || donePhase(matter, continuing) !== 'ready' || now - donePressed < DOUBLE_PRESS) return;
  donePressed = now;
  if (continuing) {
    void runMatterWrite(prior, button, keyboard);
    return;
  }
  const owner = button.closest('[data-scroll]') ?? document.querySelector('[data-scroll="rows"]');
  void runMatterWrite(newMatterWrite(matter, input, 'Done', owner), button, keyboard);
}

// What Undo asks for to put a matter back as it was before a change: open,
// waiting, or snoozed until the same time when that time is still to come. A
// snooze whose time has come had put the matter on the Brief, so it goes back
// open.
export function undoInput(matter, now) {
  if (['waiting', 'done', 'dismissed'].includes(matter.state)) {
    return { to: matter.state };
  }
  if (matter.state === 'snoozed' && new Date(matter.snoozed_until) > now) {
    return { to: 'snoozed', until: matter.snoozed_until };
  }
  return { to: 'open' };
}

// Whether a notice offers Undo: only when the change was made and Undo would
// change the matter back. A notice never offers an Undo that changes nothing.
export function offersUndo(matter, answer, made, now) {
  if (!matter || answer.result !== 'changed') {
    return false;
  }
  const back = undoInput(matter, now);
  return back.to !== made.to || back.until !== made.until;
}

// The Undo of a notice: the ordinary change of state back, recorded like any
// other change. Undefined when there is nothing to undo.
function keepsMatterUndo(answer) {
  const previous = notice.matterUndo?.before;
  const matter = answer.matter;
  return answer.result === 'already_so' && !olderObservation(matter) && noticeUndoes(matter.id) &&
    previous?.version === matter.version && sameMatterDisposition(previous, matter);
}

function showMatterNotice(text, matter, answer, made, owner, predecessor, done = false) {
  if (keepsMatterUndo(answer)) return;
  const write = offersUndo(predecessor, answer, made, new Date()) ? newMatterWrite(answer.matter, null, 'Undo', owner) : null;
  const undo = write ? (returnFocus) => {
    if (write.session !== drawn.session) return;
    if (returnFocus) focusMatterWrite(owner);
    write.restoreFocus = returnFocus;
    // Freeze the disposition when Undo is taken. A later retry must use
    // this exact request, even if its original snooze has since expired.
    write.input = { matter: matter.id, ...undoInput(predecessor, new Date()) };
    return runMatterWrite(write);
  } : undefined;
  showNotice(text, undo, answer.matter, done);
  notice.matterUndo = write;
  notice.matterReceipt = answer.matter;
  if (write) updateMatterActions(matter.id);
  keepMatterNotice(matter.id);
}

const moreActionNames = { waiting: 'Mark waiting', dismissed: 'Dismiss', open: 'Back on the Brief', snoozed: 'Snooze' };

function staleMatterControl(matter) {
  return olderDisposition(matter) || newerConflictingDisposition(matterReads.get(matter.id), matter);
}

function matchingOtherMatterWrite(matter, input, action) {
  return matterAttempts(matter.id).find((write) => write.other && matchesMatterControl(write, matter, input, action));
}

function otherMatterChange(matter, input, owner, confirmed) {
  const action = confirmed ? moreActionNames[input.to] : 'Reopen';
  const prior = matchingOtherMatterWrite(matter, input, action);
  if (prior) return prior.phase === 'uncertain' ? runMatterWrite(prior) : undefined;
  // A settled revision fences new sends; a retained attempt still has its
  // own exact request and preflight.
  if (staleMatterControl(matter)) return;
  const write = newMatterWrite(matter, input, action, owner, true);
  write.confirmed = confirmed;
  return runMatterWrite(write);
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

// The line an empty Brief shows, or an empty Waiting.
export function emptyLine(waiting) {
  return waiting ? 'Nothing is marked waiting.' : 'Nothing needs you right now.';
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

function exactMoreRetry(matter) {
  const replay = matter && blockingMatterReplay(matter.id);
  if (replay?.phase !== 'uncertain' || !ownsMatterWrite(replay)) return null;
  const retry = document.querySelector(`[data-matter-recovery] [data-recovery-request="${replay.request}"] button`);
  return visibleControl(retry) && retry.getAttribute('aria-disabled') !== 'true' ? retry : null;
}

function escapeMoreToRetry(event) {
  const sheet = document.getElementById('more');
  if (event.key !== 'Escape' || event.defaultPrevented || !sheet.matches(':popover-open') ||
      document.activeElement?.closest('[id="more"]') !== sheet) return;
  const matter = moreFor;
  const opener = document.querySelector('[data-more-anchor="on"]');
  if (!matter || opener?.getAttribute('data-matter-action-for') !== matter.id ||
      readRoute().path !== `/matter/${matter.id}`) return;
  const rect = opener.getBoundingClientRect?.();
  const stack = document.querySelector('.notice-stack');
  if (!rect || ![...stack.children].some((notice) => {
    const bounds = visibleControl(notice) && noticeBounds(notice);
    return bounds && overlapsRect(rect, bounds);
  })) return;
  const retry = exactMoreRetry(matter);
  if (!retry) return;
  event.preventDefault();
  sheet.hidePopover();
  const active = document.activeElement;
  if ((active !== opener && active !== document.body && active?.closest('[id="more"]') !== sheet) ||
      exactMoreRetry(matter) !== retry) return;
  const bounds = stack.getBoundingClientRect?.();
  const button = retry.getBoundingClientRect?.();
  if (bounds && button) {
    // Keep the same button and its ring in view, even in a stack of retries.
    if (button.bottom + 4 > bounds.bottom) stack.scrollTop += Math.ceil(button.bottom + 4 - bounds.bottom);
    else if (button.top - 4 < bounds.top) stack.scrollTop -= Math.ceil(bounds.top - button.top + 4);
  }
  retry.focus({ preventScroll: true });
}

function blockingMoreReplay(id) {
  const replay = blockingMatterReplay(id);
  if (replay) return replay;
  // The sheet can reach the same retained More request as the notice.
  const writes = matterAttempts(id);
  if (writes.some((write) => write.other && followedRetry(write))) return writes.find(savingMatterWrite);
}

function updateMoreReplay(id) {
  const sheet = document.getElementById('more');
  const replay = blockingMoreReplay(id);
  const message = sheet.querySelector('[data-more-replay]');
  const description = replay?.phase === 'uncertain'
    ? `Retry ${replay.action} in the recovery notice. Close More (Esc) to reach it.`
    : replay ? matterReplayDescription(replay) : '';
  if (message.textContent !== description) message.textContent = description;
  message.hidden = !replay;
  for (const choice of sheet.querySelectorAll('[data-more]')) {
    if (choice.dataset.more === 'cancel' || choice.dataset.more === 'github') continue;
    if (replay) {
      choice.setAttribute('aria-disabled', 'true');
      choice.setAttribute('aria-describedby', message.getAttribute('id'));
    } else {
      choice.removeAttribute('aria-disabled');
      choice.removeAttribute('aria-describedby');
    }
  }
}

// "More" opens as a sheet from the foot of a phone's screen, and with a mouse
// as a compact menu under the button that opened it: that button, and only
// it, is the menu's anchor.
function openMore(matter, button) {
  if (staleMatterControl(matter)) return;
  moreFor = matter;
  for (const anchor of document.querySelectorAll('[data-more-anchor]')) {
    anchor.setAttribute('data-more-anchor', 'off');
  }
  button.setAttribute('data-more-anchor', 'on');
  const sheet = document.getElementById('more');
  sheet.querySelector('[data-more-title]').textContent = matter.title;
  // A matter that is off the Brief is offered the way back instead.
  const back = pageState(matter, new Date()).offerBack;
  const waiting = sheet.querySelector('[data-more-state]');
  waiting.dataset.more = back ? 'open' : 'waiting';
  waiting.textContent = back ? 'Back on the Brief' : 'Mark waiting';
  updateMoreReplay(matter.id);
  const day = sheet.querySelector('[data-more-day]');
  day.min = firstSnoozeDay(new Date()).min;
  day.value = '';
  clearMoreDayError(sheet);
  sheet.showPopover();
  sheet.querySelector('.sheet-item').focus();
}

function clearMoreDayError(sheet) {
  sheet.querySelector('[data-more-day]').removeAttribute('aria-invalid');
  const error = sheet.querySelector('[data-more-day-error]');
  error.hidden = true;
  error.textContent = '';
}

// "More" is closed when the button that opened it goes: when its matter's box
// is emptied or drawn again, the screen crossing the wide line among the
// reasons. No menu is left open with nothing to stand under.
function closeMore() {
  try {
    document.getElementById('more').hidePopover();
  } catch {
    // It was not open.
  }
  for (const anchor of document.querySelectorAll('[data-more-anchor]')) {
    anchor.setAttribute('data-more-anchor', 'off');
  }
}

async function chooseMore(choice) {
  const sheet = document.getElementById('more');
  const matter = moreFor;
  if (choice === 'cancel' || matter === null || staleMatterControl(matter)) {
    sheet.hidePopover();
    return;
  }
  if (choice === 'github') {
    sheet.hidePopover();
    if (readRoute().path === `/matter/${matter.id}`) await openGitHubIssue(matter);
    return;
  }
  if (blockingMoreReplay(matter.id)) return;
  let input;
  let words;
  if (choice === 'waiting' || choice === 'dismissed' || choice === 'open') {
    input = { matter: matter.id, to: choice };
    words = { waiting: `Marked waiting: ${matter.title}.`, dismissed: `Dismissed: ${matter.title}.`, open: `Back on the Brief: ${matter.title}.` }[choice];
  } else {
    const now = new Date();
    let until;
    if (choice === 'day') {
      const day = sheet.querySelector('[data-more-day]');
      const { min, today } = firstSnoozeDay(now);
      day.min = min;
      until = snoozeOnDay(day.value);
      if (until === null || Date.parse(until) <= now.getTime() || day.validity?.valid === false) {
        const error = sheet.querySelector('[data-more-day-error]');
        day.setAttribute('aria-invalid', 'true');
        error.hidden = false;
        error.textContent = today ? 'Choose today or a later day.' : 'Choose tomorrow or a later day.';
        day.focus();
        return;
      }
      clearMoreDayError(sheet);
    } else {
      until = snoozeTimes(now)[choice];
    }
    input = { matter: matter.id, to: 'snoozed', until };
    words = `Snoozed until ${whenName(until)}: ${matter.title}.`;
  }
  const anchor = document.querySelector('[data-more-anchor="on"]');
  const owner = anchor?.closest('[data-scroll]') ?? document.querySelector('[data-scroll="rows"]');
  const route = location.hash;
  const focus = document.activeElement;
  const follow = focus === anchor || focus?.closest('[id="more"]') === sheet;
  sheet.hidePopover();
  await otherMatterChange(matter, input, owner, (answer, predecessor) => {
    showMatterNotice(answer.result === 'changed' ? words : answer.description, matter, answer, input, owner, predecessor);
    if (!follow) return undefined;
    return () => {
      const active = document.activeElement;
      if (route !== location.hash || sheet.matches(':popover-open') ||
          (active && active !== document.body && active !== anchor && active.closest('[id="more"]') !== sheet)) return;
      const detail = document.querySelector(`[data-shows="${matter.id}"]`);
      const next = detail?.querySelector('[data-more-anchor]') ?? detail?.querySelector('[data-reopen]');
      if (visibleControl(next)) next.focus({ preventScroll: true });
    };
  });
}

let githubIssueView = 0;
let githubIssueRoute = null;
let githubProposalInput = null;

function closeGitHubIssue() {
  githubIssueView += 1;
  githubIssueRoute = null;
  githubProposalInput = null;
  const dialog = document.getElementById('github-issue');
  if (dialog === null) return;
  if (dialog.open) dialog.close();
  const form = dialog.querySelector('form');
  const fields = form.querySelector('fieldset');
  const confirm = dialog.querySelector('[data-github-confirm]');
  const linkExisting = dialog.querySelector('[data-github-link-existing]');
  const proposalSave = dialog.querySelector('[data-github-proposal-save]');
  const proposalDismiss = dialog.querySelector('[data-github-proposal-dismiss]');
  confirm.onclick = null;
  linkExisting.onclick = null;
  proposalSave.onclick = null;
  proposalDismiss.onclick = null;
  confirm.hidden = linkExisting.hidden = proposalSave.hidden = proposalDismiss.hidden = true;
  fields.disabled = confirm.disabled = linkExisting.disabled = proposalSave.disabled = proposalDismiss.disabled = false;
  const recovery = dialog.querySelector('[data-github-recovery]');
  recovery.hidden = true;
  recovery.disabled = false;
  recovery.querySelector('[data-github-review]').onclick = null;
  recovery.querySelector('[data-github-check-unlinked]').onclick = null;
  recovery.querySelector('input').oninput = null;
  recovery.querySelector('input').value = '';
  recovery.querySelector('[data-github-inventory-status]').textContent = '';
  recovery.querySelector('[data-github-unlinked]').replaceChildren();
  recovery.querySelector('[data-github-unlinked]').hidden = true;
  form.reset();
  dialog.querySelector('[data-github-status]').replaceChildren();
  dialog.querySelector('[data-github-sync]').replaceChildren();
  dialog.querySelector('[data-github-destination]').textContent = '';
  dialog.querySelector('[data-github-matter]').textContent = '';
}

function githubIssueLink(issue) {
  if (!Number.isSafeInteger(issue?.number) || issue.number < 1 ||
      typeof issue.repository !== 'string' || !/^[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/.test(issue.repository) ||
      /\/\.{1,2}$/.test(issue.repository) || issue.url !== `https://github.com/${issue.repository}/issues/${issue.number}`) return null;
  return el('a', { href: issue.url, target: '_blank', rel: 'noopener noreferrer', text: `GitHub issue #${issue.number}` });
}

const GITHUB_STATUS_CHOICES = [
  { state: 'open', label: 'Open' },
  { state: 'closed', reason: 'completed', label: 'Closed as completed' },
  { state: 'closed', reason: 'not_planned', label: 'Closed as not planned' },
  { state: 'closed', reason: 'duplicate', label: 'Closed as duplicate' },
];

function githubStatusText(state, reason) {
  return GITHUB_STATUS_CHOICES.find((choice) => choice.state === state && choice.reason === (state === 'open' ? undefined : reason))?.label
    ?? (state === 'closed' ? 'Closed' : '');
}

function githubIssueActions(issue, current, refresh) {
  const pending = typeof issue.pending_comment === 'string' ? issue.pending_comment : null;
  const status = el('p', { role: 'status' });
  const panel = el('div', { 'data-github-issue-actions': true });
  const editor = el('div', { class: 'github-issue-fields', hidden: true });
  const detailsButton = el('button', { type: 'button', class: 'button', text: 'Edit title and description', hidden: !issue.details });
  const membersButton = el('button', { type: 'button', class: 'button', text: 'Edit assignees and labels' });
  const statusButton = el('button', { type: 'button', class: 'button', text: 'Change GitHub status' });
  const commentButton = el('button', { type: 'button', class: 'button',
    text: pending === null ? 'Add GitHub comment' : 'Check pending comment', disabled: issue.comments_fresh !== true });
  const buttons = el('div', { class: 'agent-dialog-actions', 'data-github-issue-buttons': true }, detailsButton, statusButton, membersButton, commentButton);
  panel.append(buttons, editor, status);

  function edit(trigger, fields, apply, submit, context = []) {
    if (!current()) return;
    const confirm = el('button', { type: 'button', class: 'button button-main', text: apply });
    const cancel = el('button', { type: 'button', class: 'button', text: 'Cancel edit' });
    const actions = el('div', { class: 'agent-dialog-actions' }, cancel, confirm);
    editor.replaceChildren(...fields.map(({ label, field }) => label === undefined ? field : el('label', { class: 'sheet-field', text: label }, field)), ...context, actions);
    editor.hidden = false;
    buttons.hidden = true;
    status.textContent = '';
    (fields[0].field.readOnly ? confirm : fields[0].field).focus();
    cancel.onclick = () => {
      editor.replaceChildren();
      editor.hidden = true;
      buttons.hidden = false;
      status.textContent = '';
      trigger.focus();
    };
    confirm.onclick = async () => {
      if (!current() || confirm.disabled) return;
      for (const { field } of fields) field.disabled = true;
      confirm.disabled = cancel.disabled = true;
      status.textContent = 'Checking GitHub…';
      const result = await submit();
      if (!current() || endedAnswer(result)) return;
      if (!result.retryLabel && ['issue_updated', 'issue_unchanged', 'issue_details_unchanged', 'issue_member_unchanged', 'issue_conflict', 'issue_unknown', 'comment_added'].includes(result.result)) {
        await refresh(result.description);
        return;
      }
      for (const { field } of fields) field.disabled = false;
      confirm.disabled = result.result === 'comment_ambiguous';
      cancel.disabled = false;
      if (result.retryLabel) confirm.textContent = result.retryLabel;
      status.textContent = result.description;
      (confirm.disabled ? cancel : confirm).focus();
    };
  }

  detailsButton.onclick = () => {
    const title = el('input', { type: 'text', maxlength: '256' });
    const description = el('textarea', { rows: '6', maxlength: '65536' });
    title.value = issue.details.title;
    description.value = issue.details.description;
    let original = issue.details;
    let request = null;
    const compared = el('div', { 'data-github-issue-conflict': true });
    edit(detailsButton, [{ label: 'Issue title', field: title }, { label: 'Issue description', field: description }], 'Save details to GitHub', async () => {
      const nextTitle = title.value.trim();
      if (!nextTitle) return { result: 'invalid_input', description: 'Enter an issue title.' };
      const fields = {
        ...(title.value === original.title ? {} : { title: nextTitle, original_title: original.title }),
        ...(description.value === original.description ? {} : { description: description.value, original_description: original.description }),
      };
      if (Object.keys(fields).length === 0) return { result: 'issue_details_unchanged', description: 'No issue details were changed.' };
      const edited = JSON.stringify(fields);
      if (request === null || request.edited !== edited) request = { edited, id: crypto.randomUUID() };
      const result = await call('github_issue_edit_details', { matter: issue.matter, issue_id: issue.issue_id,
        confirm: true, request_id: request.id, ...fields });
      if (!current() || endedAnswer(result)) return result;
      if (result.result === 'issue_conflict') {
        const { remote } = result;
        compared.replaceChildren(el('p', { text: 'Current values on GitHub' }), el('dl', {},
          el('dt', { text: 'Title' }), el('dd', { text: remote.title }),
          el('dt', { text: 'Description' }), el('dd', { text: remote.description })));
        if (fields.title === undefined) title.value = remote.title;
        if (fields.description === undefined) description.value = remote.description;
        original = remote;
        return { ...result, description: 'GitHub changed while you were editing. Your changes are still here.', retryLabel: 'Save my edits to GitHub' };
      }
      if (result.result === 'issue_details_unknown' || result.result === 'unavailable') {
        return { ...result, retryLabel: 'Retry the issue edit', description: result.result === 'unavailable'
          ? 'Diligent did not get an answer from the install. You can retry your issue edit.' : result.description };
      }
      request = null;
      return result;
    }, [compared]);
  };

  membersButton.onclick = () => {
    const actions = [
      { collection: 'assignees', action: 'add', text: 'Add assignee' },
      { collection: 'assignees', action: 'remove', text: 'Remove assignee' },
      { collection: 'labels', action: 'add', text: 'Add label' },
      { collection: 'labels', action: 'remove', text: 'Remove label' },
    ];
    const kind = el('select', {}, ...actions.map(({ text }, index) => el('option', { value: String(index), text })));
    kind.value = '0';
    const filter = el('input', { type: 'text', maxlength: '80', autocomplete: 'off' });
    const search = el('button', { type: 'button', class: 'button', text: 'Find GitHub choices' });
    const pick = el('select');
    const notes = el('p', { role: 'status' });
    const target = () => ({ matter: issue.matter, issue_id: issue.issue_id,
      collection: actions[Number(kind.value)].collection, action: actions[Number(kind.value)].action });
    let matches = [];
    let request = null;
    let version = 0;

    function clearChoices() {
      version += 1;
      matches = [];
      pick.replaceChildren(el('option', { value: '', text: 'Find choices first' }));
      notes.textContent = '';
    }
    clearChoices();
    kind.onchange = filter.oninput = clearChoices;
    search.onclick = async () => {
      if (!current() || pick.disabled) return;
      clearChoices();
      const asking = version;
      notes.textContent = 'Finding choices on GitHub…';
      const answer = await call('github_issue_member_choices', { ...target(), query: filter.value.trim() });
      if (!current() || !editor.contains(pick) || asking !== version || endedAnswer(answer)) return;
      if (answer.result !== 'issue_member_choices' || answer.issue_id !== issue.issue_id) {
        notes.textContent = answer.description;
        return;
      }
      matches = answer.members;
      pick.replaceChildren(el('option', { value: '', text: matches.length ? 'Choose one' : 'No matching choices' }),
        ...matches.map(({ name, node }) => el('option', { value: node, text: name })));
      notes.textContent = answer.more ? 'Narrow your search to see more choices.' : '';
      pick.focus();
    };

    edit(membersButton, [{ label: 'Change to make', field: kind }, { label: 'Filter by name', field: filter }, { field: search },
      { label: 'GitHub choice', field: pick }], 'Apply to GitHub issue', async () => {
      const choice = matches.find((one) => one.node === pick.value);
      if (!choice) return { result: 'invalid_input', description: 'Find and select a GitHub choice first.' };
      const input = { ...target(), node: choice.node, name: choice.name, confirm: true };
      const edited = JSON.stringify(input);
      if (request === null || request.edited !== edited) request = { edited, id: crypto.randomUUID() };
      const result = await call('github_issue_change_member', { ...input, request_id: request.id });
      if (result.result !== 'unavailable' && result.result !== 'issue_member_unknown') request = null;
      return result;
    }, [notes]);
  };

  statusButton.onclick = () => {
    const field = el('select', {}, el('option', { value: '', text: 'Choose a status' }),
      ...GITHUB_STATUS_CHOICES.map((choice, index) => el('option', { value: String(index), text: choice.label })));
    let request = null;
    edit(statusButton, [{ label: 'New status', field }], 'Update issue on GitHub', async () => {
      const picked = field.value === '' ? undefined : GITHUB_STATUS_CHOICES[Number(field.value)];
      if (!picked) return { result: 'invalid_input', description: 'Choose a status first.' };
      if (request === null || request.state !== picked.state || request.reason !== picked.reason) {
        request = { matter: issue.matter, state: picked.state, reason: picked.reason, confirm: true, request_id: crypto.randomUUID() };
      }
      const result = await call('github_issue_update', request);
      if (result.result !== 'unavailable') request = null;
      return result;
    });
  };

  commentButton.onclick = () => {
    const field = el('textarea', { rows: '4', maxlength: '10000' });
    let recoverOnly = pending !== null;
    let request = null;
    field.value = pending ?? '';
    field.readOnly = recoverOnly;
    edit(commentButton, [{ label: 'GitHub comment', field }], recoverOnly ? 'Check comment on GitHub' : 'Post comment to GitHub', async () => {
      const body = field.value;
      if (body.trim() === '') return { result: 'invalid_input', description: 'Write a comment to post to GitHub.' };
      if (request === null || request.body !== body || Boolean(request.recover_only) !== recoverOnly) {
        request = { matter: issue.matter, body, confirm: true, request_id: crypto.randomUUID(), ...(recoverOnly ? { recover_only: true } : {}) };
      }
      const result = await call('github_issue_comment', request);
      if (result.result === 'unavailable') {
        field.readOnly = true;
        return { ...result, retryLabel: recoverOnly ? 'Check comment on GitHub' : 'Retry same comment',
          description: 'Diligent did not get an answer. You can retry this same request.' };
      }
      if (result.result === 'comment_unknown' || result.result === 'issue_in_progress' || result.result === 'comment_ambiguous') {
        recoverOnly = field.readOnly = true;
        return { ...result, retryLabel: 'Check comment on GitHub', description: result.legacy_pending === true ? result.description : result.recoverable === false
          ? 'There is no matching pending comment to check. Close and reopen the issue to refresh its comments.'
          : result.result === 'comment_unknown' ? 'GitHub has not confirmed the comment. You can check again without posting.' : result.description };
      }
      request = null;
      field.readOnly = recoverOnly;
      return result;
    }, recoverOnly ? [] : [el('p', { class: 'settings-description', text: 'The raw GitHub comment includes a recovery ID.' })]);
  };
  return panel;
}

async function openGitHubIssue(matter) {
  const dialog = document.getElementById('github-issue');
  const form = dialog.querySelector('form');
  const fields = form.querySelector('fieldset');
  const title = form.querySelector('[name="title"]');
  const body = form.querySelector('[name="body"]');
  const recovery = dialog.querySelector('[data-github-recovery]');
  const number = recovery.querySelector('input');
  const review = recovery.querySelector('[data-github-review]');
  const inventoryPanel = recovery.querySelector('[data-github-inventory]');
  const checkUnlinked = inventoryPanel.querySelector('[data-github-check-unlinked]');
  const inventoryStatus = inventoryPanel.querySelector('[data-github-inventory-status]');
  const unlinked = inventoryPanel.querySelector('[data-github-unlinked]');
  const submit = form.querySelector('[data-github-confirm]');
  const linkChoice = form.querySelector('[data-github-link-existing]');
  const proposalSave = form.querySelector('[data-github-proposal-save]');
  const proposalDismiss = form.querySelector('[data-github-proposal-dismiss]');
  const close = form.querySelector('[data-github-close]');
  const status = form.querySelector('[data-github-status]');
  const sync = form.querySelector('[data-github-sync]');
  const destination = dialog.querySelector('[data-github-destination]');
  const heading = document.getElementById('github-issue-heading');
  const opened = ++githubIssueView;
  const route = githubIssueRoute = location.hash;
  const current = () => opened === githubIssueView && dialog.open && location.hash === route;
  let choiceVersion = 0;
  const clearProposalControls = () => {
    githubProposalInput = null;
    proposalSave.onclick = proposalDismiss.onclick = null;
    proposalSave.hidden = proposalDismiss.hidden = true;
    proposalSave.disabled = proposalDismiss.disabled = false;
  };
  const showFields = (show) => {
    fields.hidden = submit.hidden = !show;
    close.textContent = show ? 'Cancel' : 'Close';
  };

  async function showReceipt(feedback = '') {
    ++choiceVersion;
    clearProposalControls();
    showFields(false);
    recovery.hidden = linkChoice.hidden = true;
    heading.textContent = 'GitHub issue';
    const notice = feedback === '' ? null : el('p', { text: feedback, role: 'status', tabindex: '-1' });
    sync.replaceChildren(...(notice === null ? [] : [notice]));
    notice?.focus();
    status.textContent = 'Verifying the GitHub issue…';
    const read = await call('github_issue_lookup', { matter: matter.id });
    if (!current() || endedAnswer(read)) return;
    if (read.result === 'issue_found') destination.textContent = `Private destination · ${read.repository}`;
    const link = read.result === 'issue_found' ? githubIssueLink(read) : null;
    status.replaceChildren(link ?? document.createTextNode('Diligent could not verify this issue in the original private repository.'));
    if (link === null) return;

    const details = el('p', { role: 'status', text: 'Loading issue status and comments…' });
    sync.append(details);
    const issue = await call('github_issue_read', { matter: matter.id });
    if (!current() || endedAnswer(issue)) return;
    const hasState = issue.result === 'issue_read' || issue.result === 'issue_stale';
    if (issue.result === 'issue_unverified' || (hasState && (
      typeof read.issue_id !== 'string' || issue.issue_id !== read.issue_id ||
      issue.number !== read.number || issue.matter !== matter.id
    ))) {
      details.remove();
      status.textContent = 'Diligent could not verify this issue in the original private repository.';
      return;
    }
    if (!hasState) {
      details.textContent = 'Issue details could not be loaded.';
      return;
    }
    const state = issue.state === 'open' ? 'Open' : issue.state === 'closed' ? 'Closed' : '';
    if (issue.result === 'issue_stale') {
      details.textContent = state === '' ? 'GitHub issue status is unavailable.' : `Last known status · ${state}. GitHub could not be reached.`;
      return;
    }
    details.textContent = state === '' ? 'GitHub issue status is unavailable.' : `${state} on GitHub`;
    if (issue.details) {
      const fields = el('dl', { 'data-github-issue-details': true }, el('dt', { text: 'Title' }), el('dd', { text: issue.details.title }));
      if (issue.details.description !== '') fields.append(el('dt', { text: 'Description' }), el('dd', { text: issue.details.description }));
      for (const [label, members, field] of [['Assignees', issue.assignees, 'login'], ['Labels', issue.labels, 'name']]) {
        if (!members) continue;
        const list = members.values.map((member) => member[field]).join(', ');
        const value = (list || (members.complete ? 'None' : 'Unavailable')) + (list && !members.complete ? ' (partial list)' : '');
        fields.append(el('dt', { text: label }), el('dd', { text: value }));
      }
      sync.append(fields);
    }
    if (issue.sync === 'conflict' || issue.sync === 'unknown') {
      const choice = githubStatusText(issue.pending?.state, issue.pending?.close_reason);
      const remote = githubStatusText(issue.state, issue.close_reason);
      sync.append(el('p', { text: choice && remote ? `Your change was ${choice.toLowerCase()}. GitHub shows ${remote.toLowerCase()}.`
        : 'A status change still needs to be resolved.' }));
    }
    const comments = Array.isArray(issue.comments)
      ? issue.comments.filter((comment) => typeof comment?.body === 'string')
      : [];
    if (comments.length !== 0) {
      sync.append(el('h4', { text: issue.comments_fresh === true ? 'GitHub comments' : 'Saved GitHub comments' }),
        el('ul', {}, ...comments.map((comment) => el('li', { text: comment.body }))));
    }
    if (issue.comments_fresh !== true) sync.append(el('p', { text: 'GitHub comments could not be refreshed.' }));
    if (issue.can_sync === true) sync.append(githubIssueActions(issue, current, showReceipt));
  }

  function showExisting(issue, recovering, back, backLabel = 'Back to create issue') {
    ++choiceVersion;
    clearProposalControls();
    sync.replaceChildren();
    showFields(false);
    submit.disabled = linkChoice.disabled = recovery.disabled = review.disabled = false;
    heading.textContent = recovering ? 'GitHub issue status' : 'Link existing GitHub issue';
    destination.textContent = `${recovering ? 'Original destination' : 'Private destination'} · ${issue.repository}`;
    status.textContent = recovering
      ? issue.recoverable ? 'Diligent cannot confirm whether GitHub created the issue. Enter the number of the existing issue you want to attach.'
        : 'Creation may still be in progress. Reopen the GitHub action to check its outcome.'
      : '';
    linkChoice.hidden = back === undefined;
    linkChoice.textContent = backLabel;
    linkChoice.onclick = back ?? null;
    if (recovering && !issue.recoverable) return;
    recovery.hidden = false;
    review.disabled = false;
    number.focus();
    const pin = recovering ? {} : { repository_id: issue.id };
    inventoryPanel.hidden = recovering;
    checkUnlinked.onclick = null;
    checkUnlinked.disabled = false;
    inventoryStatus.textContent = '';
    unlinked.replaceChildren();
    unlinked.hidden = true;
    if (!recovering) {
      const refreshUnlinked = async () => {
        if (!current() || checkUnlinked.disabled) return;
        checkUnlinked.disabled = true;
        unlinked.replaceChildren();
        unlinked.hidden = true;
        inventoryStatus.textContent = 'Checking the private issue list…';
        const found = await call('github_issue_inventory', pin);
        if (!current() || recovery.hidden || checkUnlinked.onclick !== refreshUnlinked || endedAnswer(found)) return;
        checkUnlinked.disabled = false;
        if (found.result !== 'issue_inventory' || found.repository_id !== issue.id) {
          inventoryStatus.textContent = found.description ?? 'Diligent could not verify the private issue list.';
          return;
        }
        const rows = found.issues.filter((row) => row.link === 'unlinked');
        const unresolved = found.issues.some((row) => row.link === 'unknown');
        inventoryStatus.textContent = rows.length ? 'Unlinked issues' : 'No verified unlinked issues.';
        if (unresolved) inventoryStatus.textContent += ' Some links could not be verified.';
        for (const row of rows) {
          const state = row.state === 'closed' ? 'Closed' : 'Open';
          const select = el('button', { type: 'button', class: 'button button-plain', text: `#${row.number} · ${row.title} · ${state}` });
          select.onclick = () => {
            if (!current() || review.disabled || checkUnlinked.onclick !== refreshUnlinked) return;
            number.value = String(row.number);
            number.oninput();
            review.focus();
            void review.onclick();
          };
          unlinked.append(el('li', {}, select));
        }
        unlinked.hidden = rows.length === 0;
      };
      checkUnlinked.onclick = refreshUnlinked;
    }
    let checked = null;
    number.oninput = () => {
      checked = null;
      submit.hidden = true;
      status.textContent = '';
    };
    review.onclick = async () => {
      if (!current() || review.disabled || !number.reportValidity()) return;
      const wanted = number.valueAsNumber;
      const preview = ++choiceVersion;
      submit.hidden = true;
      review.disabled = true;
      status.textContent = 'Verifying the existing issue…';
      const read = await call('github_issue_lookup', { matter: matter.id, number: wanted, ...pin });
      if (!current() || choiceVersion !== preview || endedAnswer(read)) return;
      review.disabled = false;
      if (number.valueAsNumber !== wanted) return;
      const link = read.result === 'issue_found' && (recovering || read.repository_id === issue.id) ? githubIssueLink(read) : null;
      if (link === null) {
        status.textContent = 'Diligent could not verify that issue in the original private repository.';
        number.focus();
        return;
      }
      checked = read;
      destination.textContent = `Private destination · ${read.repository}`;
      status.replaceChildren(link, document.createTextNode(` · ${read.title}`));
      submit.textContent = recovering ? 'Attach existing issue' : 'Link this issue';
      submit.hidden = false;
      submit.focus();
    };
    submit.onclick = async () => {
      if (!current() || submit.hidden || submit.disabled || checked === null || checked.number !== number.valueAsNumber) return;
      linkChoice.disabled = submit.disabled = recovery.disabled = true;
      const answer = await call('github_issue_attach', { matter: matter.id, number: checked.number, issue_id: checked.issue_id, confirm: true, ...pin });
      if (endedAnswer(answer)) return;
      if (current()) {
        submit.hidden = true;
        linkChoice.disabled = submit.disabled = recovery.disabled = false;
        if (answer.result === 'issue_attached' || answer.result === 'issue_already_attached') {
          await showReceipt(answer.description);
        } else {
          status.textContent = answer.description;
          number.focus();
        }
      }
      if (answer.result === 'issue_attached' || answer.result === 'issue_already_attached') await rerender();
    };
  }

  function showCreate(targetDestination, feedback = '') {
    ++choiceVersion;
    clearProposalControls();
    sync.replaceChildren();
    recovery.hidden = true;
    destination.textContent = `Private destination · ${targetDestination.repository}`;
    linkChoice.hidden = false;
    linkChoice.disabled = false;
    linkChoice.textContent = 'Link existing issue';
    linkChoice.onclick = () => showExisting(targetDestination, false, () => showCreate(targetDestination));
    submit.textContent = 'Create GitHub issue';
    submit.disabled = false;
    fields.disabled = false;
    heading.textContent = 'Create GitHub issue';
    status.textContent = feedback;
    showFields(true);
    title.focus();
    submit.onclick = () => void createIssue(targetDestination);
  }

  async function createIssue(targetDestination) {
    if (!current() || submit.disabled || submit.hidden || (typeof form.reportValidity === 'function' && !form.reportValidity())) return;
    if (!title.value.trim()) {
      status.textContent = 'Enter an issue title.';
      title.focus();
      return;
    }
    const input = { matter: matter.id, repository: targetDestination.repository, repository_id: targetDestination.id,
      title: title.value, body: body.value, confirm: true };
    linkChoice.disabled = fields.disabled = submit.disabled = true;
    close.textContent = 'Close';
    status.textContent = 'Creating GitHub issue…';
    const answer = await call('github_issue_create', input);
    if (endedAnswer(answer)) return;
    const created = answer.result === 'issue_created' || answer.result === 'issue_already_attached';
    if (current()) {
      showFields(!created && !['issue_unknown', 'unavailable', 'issue_destination_changed', 'issue_creation_held'].includes(answer.result));
      const message = answer.result === 'unavailable'
        ? 'Diligent did not get an answer. Close and reopen this action to check the issue status.'
        : answer.description;
      status.textContent = message;
      linkChoice.disabled = fields.disabled = submit.disabled = false;
      linkChoice.hidden = submit.hidden;
      if (submit.hidden) close.focus();
      if (created) await showReceipt(answer.result === 'issue_already_attached' ? answer.description : '');
      else if (answer.result === 'issue_unknown') showExisting(answer, true);
    }
    if (created || answer.result === 'issue_unknown') await rerender();
  }

  function showProposal(initialProposal, currentStatus) {
    let active = { ...initialProposal };
    let conflict = null;
    let busy = false;

    const isDirty = () => title.value !== active.title || body.value !== active.body;
    const isRefused = () => active.refused_version === active.version;
    const canApprove = () => active.state === 'pending' && active.configured === true &&
      active.destination_current === true && active.can_create === true;
    const destinationLine = () => {
      const prefix = active.configured && active.destination_current ? 'Private destination' : 'Proposal destination';
      return `${prefix} · ${active.repository} (ID ${active.repository_id}) · Version ${active.version}`;
    };

    function renderProposalMeta() {
      const parts = [];
      if (active.state === 'pending' && conflict?.kind !== 'settled') {
        if (!active.configured) {
          parts.push(el('p', { text: 'GitHub issue creation is not configured for this installation. You can inspect, edit or dismiss this local draft.' }));
        } else if (!active.destination_current) {
          const nowRepo = currentStatus?.destination ? ` (${currentStatus.destination.repository}, ID ${currentStatus.destination.id})` : '';
          parts.push(el('p', { text: `The configured GitHub destination changed${nowRepo}. Creation is unavailable for this proposal; you can inspect, edit or dismiss the local draft.` }));
        } else if (!active.can_create) {
          parts.push(el('p', { text: 'GitHub issue creation is disabled for this installation. You can inspect, edit or dismiss this local draft.' }));
        } else if (isDirty() && conflict === null) {
          parts.push(el('p', { text: 'Save draft edits privately before creating the GitHub issue.' }));
        } else if (isRefused() && conflict === null) {
          parts.push(el('p', { text: `Version ${active.version} was refused. Edit and save a new draft version, or dismiss this proposal.` }));
        }
      }
      if (conflict !== null) {
        const panel = el('div', { 'data-github-proposal-conflict': true });
        if (conflict.kind === 'changed') {
          if (conflict.latest !== null) {
            panel.append(
              el('p', { text: `Proposal changed to version ${conflict.latest.version} on the server. Your text stays in the form until you choose how to reconcile it.` }),
              el('dl', {},
                el('dt', { text: 'Saved version' }), el('dd', { text: `Version ${conflict.latest.version}` }),
                el('dt', { text: 'Saved title' }), el('dd', { text: conflict.latest.title }),
                el('dt', { text: 'Saved body' }), el('dd', { text: conflict.latest.body || '(empty)' })),
            );
            const loadLatest = el('button', {
              type: 'button', class: 'button', 'data-github-proposal-load-latest': true,
              text: `Load saved version ${conflict.latest.version}`, disabled: busy,
            });
            loadLatest.onclick = () => {
              if (!current() || busy) return;
              active = { ...conflict.latest };
              conflict = null;
              title.value = active.title;
              body.value = active.body;
              status.textContent = isRefused()
                ? `Loaded saved version ${active.version}. Version ${active.version} was refused; edit and save a new draft version before creating.`
                : `Loaded saved version ${active.version}. Review before creating.`;
              updateProposalControls();
              title.focus();
            };
            const saveOver = el('button', {
              type: 'button', class: 'button', 'data-github-proposal-save-over': true,
              text: `Save my edits as version ${conflict.latest.version + 1}`, disabled: busy,
            });
            saveOver.onclick = () => void saveDraft(conflict.latest.version);
            panel.append(el('div', { class: 'agent-dialog-actions' }, loadLatest, saveOver));
          } else {
            panel.append(el('p', { text: `Proposal changed to version ${conflict.serverVersion}. Reload the latest draft before saving or creating.` }));
            const reloadBtn = el('button', {
              type: 'button', class: 'button', 'data-github-proposal-reload': true,
              text: 'Reload latest draft', disabled: busy,
            });
            reloadBtn.onclick = () => void reconcileStale(conflict.serverVersion);
            panel.append(el('div', { class: 'agent-dialog-actions' }, reloadBtn));
          }
        } else if (conflict.kind === 'settled') {
          panel.append(el('p', { text: conflict.message }));
          if (conflict.followLabel && conflict.follow) {
            const followBtn = el('button', {
              type: 'button', class: 'button', 'data-github-proposal-follow': true,
              text: conflict.followLabel, disabled: busy,
            });
            followBtn.onclick = () => void conflict.follow();
            panel.append(el('div', { class: 'agent-dialog-actions' }, followBtn));
          }
        }
        parts.push(panel);
      }
      sync.replaceChildren(...parts);
    }

    function updateProposalControls() {
      const pending = active.state === 'pending' && conflict?.kind !== 'settled';
      const approvable = pending && canApprove();
      heading.textContent = 'GitHub issue proposal';
      destination.textContent = destinationLine();
      fields.hidden = !pending && conflict === null;
      fields.disabled = busy || !pending;
      close.textContent = pending ? 'Cancel' : 'Close';

      proposalSave.hidden = !pending || conflict !== null;
      proposalSave.disabled = busy || !isDirty();
      proposalSave.textContent = 'Save draft';

      proposalDismiss.hidden = !pending;
      proposalDismiss.disabled = busy;
      proposalDismiss.textContent = 'Dismiss proposal';

      const canLink = currentStatus?.destination !== null && currentStatus?.destination !== undefined;
      linkChoice.hidden = !canLink || !pending;
      linkChoice.disabled = busy;
      linkChoice.textContent = 'Link existing issue';

      submit.hidden = !approvable;
      submit.disabled = busy || conflict !== null || isDirty() || isRefused();
      submit.textContent = 'Create GitHub issue';

      renderProposalMeta();
    }

    async function reconcileStale(serverVersion) {
      busy = true;
      updateProposalControls();
      const latest = await call('github_issue_proposal_get', { proposal: active.proposal });
      if (!current() || endedAnswer(latest)) return;
      busy = false;
      if (latest.result === 'proposal' && latest.matter === matter.id) {
        if (latest.existing_link !== undefined) {
          conflict = {
            kind: 'settled',
            message: latest.existing_link.number === null
              ? 'An issue creation is already in progress for this matter. Your unsaved text is still in the form.'
              : `This matter is already linked to GitHub issue #${latest.existing_link.number}. Your unsaved text is still in the form.`,
            followLabel: latest.existing_link.number === null ? 'Check issue recovery' : 'Open linked issue',
            follow: async () => {
              clearProposalControls();
              destination.textContent = `Original destination · ${latest.existing_link.repository}`;
              if (latest.existing_link.number === null) showExisting(latest.existing_link, true);
              else await showReceipt();
            },
          };
        } else if (latest.state === 'created' && latest.issue) {
          conflict = {
            kind: 'settled',
            message: `This proposal was already created as GitHub issue #${latest.issue.number}. Your text stays visible until you switch.`,
            followLabel: 'Open linked issue',
            follow: async () => {
              clearProposalControls();
              destination.textContent = `Original destination · ${latest.issue.repository}`;
              await showReceipt();
            },
          };
        } else if (latest.state === 'claimed' && latest.unresolved) {
          conflict = {
            kind: 'settled',
            message: 'This proposal already has an issue creation in progress. Your text stays visible until you switch.',
            followLabel: 'Check issue recovery',
            follow: () => {
              clearProposalControls();
              destination.textContent = `Original destination · ${latest.unresolved.repository}`;
              showExisting(latest.unresolved, true);
            },
          };
        } else if (latest.state === 'pending') {
          conflict = { kind: 'changed', latest, serverVersion: latest.version };
        } else {
          conflict = { kind: 'settled', message: 'This proposal is no longer waiting. Your text stays in the form until you close this dialog.' };
        }
      } else if (latest.result === 'unknown_proposal') {
        conflict = { kind: 'settled', message: 'This proposal was dismissed or is no longer available. Your text stays in the form until you close this dialog.' };
      } else {
        conflict = { kind: 'changed', latest: null, serverVersion };
      }
      updateProposalControls();
      sync.querySelector('button')?.focus();
    }

    async function saveDraft(baseVersion = active.version) {
      if (!current() || busy) return;
      if (typeof form.reportValidity === 'function' && !form.reportValidity()) return;
      const nextTitle = title.value;
      const nextBody = body.value;
      if (!nextTitle.trim() || /[\n\r\t]/.test(nextTitle)) {
        status.textContent = 'Enter a single-line issue title.';
        title.focus();
        return;
      }
      const baseline = conflict?.kind === 'changed' && conflict.latest !== null ? conflict.latest : active;
      if (conflict === null && nextTitle === active.title && nextBody === active.body) {
        status.textContent = 'No draft changes to save.';
        return;
      }
      if (conflict?.kind === 'changed' && conflict.latest !== null && nextTitle === baseline.title && nextBody === baseline.body) {
        active = { ...baseline };
        conflict = null;
        status.textContent = isRefused()
          ? `Loaded saved version ${active.version}. Version ${active.version} was refused; edit and save a new draft version before creating.`
          : `Loaded saved version ${active.version}. Review before creating.`;
        updateProposalControls();
        return;
      }
      busy = true;
      status.textContent = 'Saving draft privately…';
      updateProposalControls();
      const answer = await call('github_issue_proposal_edit', {
        proposal: active.proposal,
        version: baseVersion,
        title: nextTitle,
        body: nextBody,
      });
      if (!current() || endedAnswer(answer)) return;
      busy = false;
      if (answer.result === 'edited') {
        active = { ...baseline, title: nextTitle, body: nextBody, version: answer.version, state: 'pending', refused_version: null };
        conflict = null;
        status.textContent = `Draft saved privately as version ${answer.version}. Nothing was sent to GitHub.`;
        updateProposalControls();
        (submit.hidden || submit.disabled ? close : submit).focus();
        return;
      }
      if (answer.result === 'changed_since') {
        status.textContent = 'This proposal changed while you were editing. Your edits are still here.';
        await reconcileStale(answer.version);
        return;
      }
      if (answer.result === 'not_pending' || answer.result === 'unknown_proposal') {
        status.textContent = answer.description;
        await reconcileStale(active.version);
        return;
      }
      status.textContent = answer.description ?? 'Diligent could not save the draft.';
      updateProposalControls();
      title.focus();
    }

    async function dismissProposal() {
      if (!current() || busy) return;
      busy = true;
      status.textContent = 'Dismissing proposal…';
      updateProposalControls();
      const answer = await call('github_issue_proposal_dismiss', { proposal: active.proposal });
      if (!current() || endedAnswer(answer)) return;
      busy = false;
      if (answer.result === 'dismissed') {
        clearProposalControls();
        form.reset();
        sync.replaceChildren();
        const refreshed = await call('github_issue_status', { matter: matter.id });
        if (!current() || endedAnswer(refreshed)) return;
        if (refreshed.result === 'issue_status') {
          const existing = refreshed.issues[0];
          if (existing !== undefined) {
            destination.textContent = `Original destination · ${existing.repository}`;
            if (existing.number === null) showExisting(existing, true);
            else await showReceipt(answer.description);
            return;
          }
          if (refreshed.destination === null) {
            heading.textContent = 'GitHub issue';
            destination.textContent = '';
            showFields(false);
            status.textContent = `${answer.description} GitHub issue creation is not configured for this installation.`;
            close.focus();
            return;
          }
          destination.textContent = `Private destination · ${refreshed.destination.repository}`;
          if (!refreshed.can_create) {
            showExisting(refreshed.destination, false);
            status.textContent = answer.description;
            return;
          }
          title.value = matter.title;
          body.value = '';
          showCreate(refreshed.destination, answer.description);
          return;
        }
        heading.textContent = 'GitHub issue';
        showFields(false);
        status.textContent = answer.description;
        close.focus();
        return;
      }
      if (answer.result === 'not_pending' || answer.result === 'unknown_proposal') {
        status.textContent = answer.description;
        await reconcileStale(active.version);
        return;
      }
      status.textContent = answer.description ?? 'Diligent could not dismiss the proposal.';
      updateProposalControls();
    }

    async function approveProposal() {
      if (!current() || busy || submit.disabled || submit.hidden || conflict !== null || !canApprove()) return;
      if (isDirty()) {
        status.textContent = 'Save draft edits privately before creating the GitHub issue.';
        updateProposalControls();
        proposalSave.focus();
        return;
      }
      if (isRefused()) {
        status.textContent = `Version ${active.version} was refused. Edit and save a new draft version, or dismiss this proposal.`;
        updateProposalControls();
        return;
      }
      const input = {
        proposal: active.proposal,
        version: active.version,
        repository: active.repository,
        repository_id: active.repository_id,
        confirm: true,
      };
      busy = true;
      close.textContent = 'Close';
      status.textContent = 'Creating GitHub issue…';
      updateProposalControls();
      const answer = await call('github_issue_proposal_approve', input);
      if (endedAnswer(answer)) return;
      const created = answer.result === 'issue_created' || answer.result === 'issue_already_attached';
      if (current()) {
        busy = false;
        if (created) {
          clearProposalControls();
          showFields(false);
          await showReceipt(answer.result === 'issue_already_attached' ? answer.description : '');
        } else if (answer.result === 'issue_unknown') {
          clearProposalControls();
          showExisting(answer, true);
        } else if (answer.result === 'changed_since') {
          status.textContent = 'This proposal changed before approval. Review the current saved version before creating.';
          await reconcileStale(answer.version);
        } else if (answer.result === 'issue_destination_changed') {
          active = { ...active, destination_current: false };
          status.textContent = answer.description;
          updateProposalControls();
          close.focus();
        } else if (answer.result === 'issue_creation_held') {
          active = { ...active, can_create: false };
          status.textContent = answer.description;
          updateProposalControls();
          close.focus();
        } else if (answer.result === 'issue_unconfigured') {
          active = { ...active, configured: false, can_create: false, destination_current: false };
          status.textContent = answer.description;
          updateProposalControls();
          close.focus();
        } else if (answer.result === 'issue_refused') {
          active = { ...active, refused_version: answer.refused_version ?? active.version };
          status.textContent = answer.description;
          updateProposalControls();
          title.focus();
        } else if (answer.result === 'issue_destination_unverified') {
          status.textContent = answer.description;
          updateProposalControls();
          close.focus();
        } else if (answer.result === 'unavailable') {
          clearProposalControls();
          showFields(false);
          linkChoice.hidden = true;
          sync.replaceChildren();
          status.textContent = 'Diligent did not get an answer. Close and reopen this action to check the issue status.';
          close.focus();
        } else if (answer.result === 'unknown_proposal') {
          status.textContent = answer.description;
          await reconcileStale(active.version);
        } else {
          status.textContent = answer.description ?? 'Diligent could not create the GitHub issue.';
          updateProposalControls();
          close.focus();
        }
      }
      if (created || answer.result === 'issue_unknown') await rerender();
    }

    function renderProposal(feedback = '') {
      ++choiceVersion;
      recovery.hidden = true;
      status.textContent = feedback;
      githubProposalInput = () => {
        if (!current() || busy) return;
        updateProposalControls();
      };
      proposalSave.onclick = () => void saveDraft(active.version);
      proposalDismiss.onclick = () => void dismissProposal();
      submit.onclick = () => void approveProposal();
      linkChoice.onclick = currentStatus?.destination
        ? () => showExisting(currentStatus.destination, false, () => renderProposal(), 'Back to proposal')
        : null;
      updateProposalControls();
      title.focus();
    }

    title.value = active.title;
    body.value = active.body;
    renderProposal();
  }

  form.reset();
  submit.onclick = null;
  clearProposalControls();
  sync.replaceChildren();
  recovery.hidden = linkChoice.hidden = true;
  fields.disabled = submit.disabled = recovery.disabled = review.disabled = linkChoice.disabled = false;
  submit.textContent = 'Create GitHub issue';
  showFields(false);
  heading.textContent = 'GitHub issue';
  dialog.querySelector('[data-github-matter]').textContent = matter.title;
  status.textContent = 'Checking GitHub issue status…';
  destination.textContent = '';
  dialog.showModal();
  const found = await call('github_issue_status', { matter: matter.id });
  if (!current() || endedAnswer(found)) return;
  if (found.result !== 'issue_status') {
    status.textContent = 'Diligent could not load GitHub issue status.';
    return;
  }
  const issue = found.issues[0];
  if (issue !== undefined) {
    destination.textContent = `Original destination · ${issue.repository}`;
    if (issue.number === null) showExisting(issue, true);
    else await showReceipt();
    return;
  }
  const listed = await call('github_issue_proposal_list', { matter: matter.id });
  if (!current() || endedAnswer(listed)) return;
  if (listed.result !== 'listed') {
    status.textContent = listed.description ?? 'Diligent could not load GitHub issue proposals.';
    return;
  }
  const waiting = Array.isArray(listed.waiting)
    ? listed.waiting.find((one) => one.matter === matter.id && (one.state === 'pending' || one.state === 'claimed'))
    : undefined;
  if (waiting !== undefined) {
    const proposal = await call('github_issue_proposal_get', { proposal: waiting.proposal });
    if (!current() || endedAnswer(proposal)) return;
    if (proposal.result === 'proposal' && proposal.matter === matter.id) {
      if (proposal.existing_link !== undefined) {
        destination.textContent = `Original destination · ${proposal.existing_link.repository}`;
        if (proposal.existing_link.number === null) showExisting(proposal.existing_link, true);
        else await showReceipt();
        return;
      }
      if (proposal.state === 'created' && proposal.issue) {
        destination.textContent = `Original destination · ${proposal.issue.repository}`;
        await showReceipt();
        return;
      }
      if (proposal.state === 'claimed' && proposal.unresolved) {
        destination.textContent = `Original destination · ${proposal.unresolved.repository}`;
        showExisting(proposal.unresolved, true);
        return;
      }
      if (proposal.state === 'pending') {
        showProposal(proposal, found);
        return;
      }
    } else if (proposal.result !== 'unknown_proposal') {
      status.textContent = proposal.description ?? 'Diligent could not load the GitHub issue proposal.';
      return;
    }
  }
  if (found.destination === null) {
    status.textContent = 'GitHub issue creation is not configured for this installation.';
    return;
  }
  destination.textContent = `Private destination · ${found.destination.repository}`;
  if (!found.can_create) {
    showExisting(found.destination, false);
    return;
  }
  title.value = matter.title;
  body.value = '';
  showCreate(found.destination);
}

function drawBriefIssue(container, receipt, matter) {
  const button = container.querySelector('.row-issue');
  const valid = Number.isSafeInteger(receipt?.number) && receipt.number > 0;
  const issueKey = valid ? JSON.stringify([matter.id, receipt.repository, receipt.number]) : null;
  if (!valid) {
    if (button && button === document.activeElement) container.querySelector('.row-title')?.focus({ preventScroll: true });
    button?.remove();
  } else if (button) {
    if (button.getAttribute('data-tracker-control-qid') !== issueKey) {
      if (button === document.activeElement) container.querySelector('.row-title')?.focus({ preventScroll: true });
      button.setAttribute('data-tracker-control-qid', issueKey);
    }
    button.setAttribute('aria-label', `GitHub issue #${receipt.number}`);
    button.textContent = `#${receipt.number}`;
  } else {
    container.append(el('button', { type: 'button', class: 'row-issue', 'aria-label': `GitHub issue #${receipt.number}`,
      'data-tracker-control': 'matter-issue', 'data-tracker-control-qid': issueKey,
      text: `#${receipt.number}`, onclick: () => void openGitHubIssue(matter) }));
  }
}

function withGitHubIssue(title, receipt, matter) {
  const container = el('span', { class: 'row-title-with-issue', 'data-row-issue': matter.id }, title);
  drawBriefIssue(container, receipt, matter);
  return container;
}

// ---------------------------------------------------------------------------
// The Brief as a grid.
//
// The grid is the owner's grid component, a pinned copy in `public/grid/`,
// in its plain mode: it makes no request, saves nothing itself, and draws
// the rows it is given. Each kind is a grid of its own, Money, Do and Reply
// in that order, so a sort never moves one kind above another. Every word in
// a cell is a node this script builds with textContent.

export const KIND_ORDER = ['money', 'do', 'reply'];

// The rows of the Brief by kind, in the order brief_list gave them: within a
// kind, the matter that has waited longest is first. Each row has the line
// brief_list gave beside its matter. `seen` is as for rowWords.
export function briefRows(answer, seen = {}) {
  const rows = { money: [], do: [], reply: [] };
  const lines = answer.lines !== null && typeof answer.lines === 'object' ? answer.lines : {};
  for (const group of answer.groups) {
    if (KIND_ORDER.includes(group.kind)) {
      rows[group.kind] = group.matters.map((matter) => rowWords(matter, Object.hasOwn(lines, matter.id) ? lines[matter.id] : null, seen));
    }
  }
  return rows;
}

// The rows whose title, next action, timing, who owes it or lane holds the
// words typed into the filter, in any case. It narrows what brief_list
// returned, and asks for nothing.
export function filterRows(rows, words) {
  const wanted = words.trim().toLowerCase();
  if (wanted === '') {
    return rows;
  }
  return rows.filter((row) => [row.title, row.next, row.timing, row.owes, row.lane].some((text) => text.toLowerCase().includes(wanted)));
}

// What the line beside the filter says: how many of the matters it shows,
// when it hides any.
export function filterLine(shown, total) {
  return shown === total ? '' : `Showing ${shown} of ${total}`;
}

// What that line adds on a phone when a column the person chose gave way:
// the columns, by title. They stay chosen, and are shown where they fit.
export function fitLine(gave) {
  return gave.length === 0 ? '' : `Not shown at this width: ${gave.join(', ')}`;
}

// The line beside the filter: the count, then the columns that gave way.
export function toolsLine(shown, total, gave, sourceInMatter = false) {
  const source = sourceInMatter ? 'Source is in Matter at this width' : '';
  return [filterLine(shown, total), source, fitLine(gave)].filter((part) => part !== '').join(' · ');
}

// The grid's columns, as the component takes them. Each says what it shows,
// in the component's Columns menu. A column whose words are free text, and
// the controls, do not sort.
const SOURCE_WIDTH = 84;
const LEGACY_FROM_WIDTH = 112;
export const GRID_COLUMNS = [
  { key: 'matter', title: 'Matter', type: 'text', width: 260, binding: { mode: 'source', summary: "the matter's title, with its next action under it" } },
  { key: 'person', title: 'Person', type: 'text', width: 136, binding: { mode: 'source', summary: 'who the matter is with, from its people' } },
  { key: 'wait', title: 'Wait', type: 'text', width: 80, binding: { mode: 'source', summary: 'how long it has waited, as the Brief orders it' } },
  { key: 'lane', title: 'Lane', type: 'text', width: 96, binding: { mode: 'source', summary: "the matter's lane" } },
  { key: 'timing', title: 'Timing', type: 'text', width: 112, sortable: false, binding: { mode: 'source', summary: 'its timing, or the due date you set' } },
  { key: 'owes', title: 'Owes', type: 'text', width: 128, binding: { mode: 'source', summary: 'who owes the next step' } },
  { key: 'next', title: 'Next step', type: 'action', width: 104, sortable: false, binding: { mode: 'action', summary: "the matter's one prepared action" } },
  { key: 'done', title: 'Done', type: 'action', width: 80, sortable: false, binding: { mode: 'action', summary: 'mark the matter done, with Undo' } },
  { key: 'from', title: 'Source', type: 'text', width: SOURCE_WIDTH, binding: { mode: 'source', summary: 'where its newest message came from, and opens its messages' } },
];

// What the person may group the rows of each kind by, besides no grouping.
export const GRID_GROUPS = [
  { key: 'lane', label: 'lane', empty: 'No lane' },
  { key: 'owes', label: 'who owes it', empty: 'No one' },
  { key: 'person', label: 'person', empty: 'No one' },
  { key: 'from', label: 'where it came from', empty: 'Not recorded' },
];

// The values a row sorts and groups by: its own words. Who it is with is the
// person's name alone, and its wait is the time the Brief orders it by, which
// sorts as text in the order of time: the one that has waited longest first.
export function gridValues(words) {
  return {
    matter: words.title,
    person: words.personName,
    from: words.from,
    wait: words.since,
    lane: words.lane,
    timing: words.timing,
    owes: words.owes,
    ...Object.fromEntries(Object.entries(words.fields ?? {}).map(([key, field]) => [key, field.value])),
  };
}

// The grid's columns with the person's fields in use: each field is a column
// after Owes, titled with its name, which the component escapes before
// Tabulator writes it. A field of choices can also be a grouping.
export function gridColumns(fields, history = false) {
  const at = GRID_COLUMNS.findIndex((column) => column.key === 'next');
  const own = fields.map((field) => ({ key: fieldKey(field), title: columnTitle(field.name), type: 'text', width: FIELD_WIDTH, binding: { mode: 'source', summary: 'your own field, kept on the matter' } }));
  const columns = [...GRID_COLUMNS.slice(0, at), ...own, ...GRID_COLUMNS.slice(at)];
  return history ? columns.map((column) => column.key === 'done'
    ? { ...column, title: 'Status', binding: { mode: 'source', summary: 'the saved disposition of the matter' } }
    : column) : columns;
}

export function gridGroups(fields) {
  return [...GRID_GROUPS, ...fields.filter((field) => field.type === 'choice').map((field) => ({ key: fieldKey(field), label: field.name, empty: NO_CHOICE }))];
}

export const FIELD_WIDTH = 120;

// On a wide screen the matter is pinned at the left, and Done and Source at the
// right: with a matter open beside the grid, the columns between them scroll
// sideways, and Done is never cut in half at the edge. With nothing open, the
// first widths fit a screen 1440 px wide whole: WIDE_ROOM is the room the
// grid has there, measured in a browser.
export const WIDE_PINS = { matter: 'left', done: 'right', from: 'right' };
export const WIDE_ROOM = 1199;

// How the grid opens on each kind of screen. Wide: every column. Narrow: the
// matter, whose cell holds both lines, with Source if it fits and Done at
// its right end. `width` is the room the grid has.
export const DONE_WIDTH = 104;
export function defaultView(mode, width, columns = GRID_COLUMNS) {
  if (mode === 'narrow') {
    return fitNarrow(PHONE_FIRST, width, columns);
  }
  return { columns: columns.map((column) => ({ key: column.key, width: column.width, ...(Object.hasOwn(WIDE_PINS, column.key) ? { pin: WIDE_PINS[column.key] } : {}) })), sort: [], group: '' };
}

// A phone's choices before the person changes anything. The fit adds Done.
export const PHONE_FIRST = { columns: [{ key: 'matter' }, { key: 'from' }], sort: [], group: '' };

// On a phone the matter's column is never narrower than this, and every
// other column but Done is this wide, or its own width where that is less.
// The component draws no column narrower than its own least.
export const MATTER_LEAST = 128;
export const PHONE_WIDTH = 88;
const COLUMN_LEAST = 80;

// The grid's columns as a phone's grid is given them. The matter and Done
// are always shown, so the Columns menu cannot hide them, and every other
// column has a phone's width.
export function phoneColumns(columns) {
  return columns.map((column) => (column.key === 'matter' || column.key === 'done' ? { ...column, required: true } : { ...column, width: Math.min(column.width, PHONE_WIDTH) }));
}

// A phone's layout is which columns are chosen, and their order. The screen
// sets every width and no pin, whatever a layout says of either. This is the
// layout the grid is given, fitted to the room it has now, with the keys of
// the columns that gave way:
// - Done is the row's last column, at its own width, and the matter is always
//   shown. Neither is taken from the layout: what it says of Done is let go.
// - Every other chosen column has its phone's width, from `columns`.
// - The matter takes what they leave, less two pixels, since a room is read
//   to a whole pixel, and never less than MATTER_LEAST.
// - While that would leave the matter less, the last of the other chosen
//   columns gives way: it is hidden in what the grid is given, and its key is
//   in `gave`. So the row is never wider than a room of 234 px or more.
// - A layout kept before Done was in the row, the matter and its main action
//   and nothing else, becomes the matter and Done.
// - Every column of the grid is in it: one the layout does not name follows
//   those it names, not chosen, and Done is after them all. The component
//   then has no column to add after Done, so in its order, which the move
//   buttons of its Columns menu work on, Done is last: a move never passes
//   Done, and always passes the next column the menu shows.
export function narrowFit(layout, room, columns = GRID_COLUMNS) {
  const widthOf = (key) => Math.max(COLUMN_LEAST, columns.find((one) => one.key === key)?.width ?? FIELD_WIDTH);
  const own = ownColumns({ columns: sourceLayoutColumns(layout.columns, true) }).map((column) => ({ key: column.key, chosen: column.hidden !== true || column.key === 'matter' }));
  if (!own.some((column) => column.key === 'matter')) {
    own.unshift({ key: 'matter', chosen: true });
  }
  for (const column of columns) {
    if (column.key !== 'done' && !own.some((one) => one.key === column.key)) {
      own.push({ key: column.key, chosen: false });
    }
  }
  const others = () => own.filter((column) => column.chosen && column.key !== 'matter');
  const left = () => Math.floor(room) - 2 - DONE_WIDTH - others().reduce((sum, column) => sum + widthOf(column.key), 0);
  const gave = [];
  while (left() < MATTER_LEAST && others().length > 0) {
    const last = others().at(-1);
    last.chosen = false;
    gave.unshift(last.key);
  }
  const fitted = own.map((column) => (column.key === 'matter' ? { key: 'matter', width: Math.max(MATTER_LEAST, left()) } : column.chosen ? { key: column.key } : { key: column.key, hidden: true }));
  return { layout: { ...layout, columns: [...fitted, { key: 'done', width: DONE_WIDTH }] }, gave };
}

export function fitNarrow(layout, room, columns = GRID_COLUMNS) {
  return narrowFit(layout, room, columns).layout;
}

// A narrow layout's columns without Done. In one kept before Done was in the
// row, the matter and its main action and nothing else, the main action is
// hidden. Such a layout holds Done hidden, as the component wrote it, or no
// Done and a width for the matter; one kept since holds neither.
function ownColumns(layout) {
  const shown = (column) => column.hidden !== true;
  const done = layout.columns.find((column) => column.key === 'done');
  const matter = layout.columns.find((column) => column.key === 'matter');
  const own = layout.columns.filter((column) => column.key !== 'done');
  const before = done === undefined ? matter?.width !== undefined : !shown(done);
  return before && own.filter(shown).map((column) => column.key).join() === 'matter,next' ? own.map((column) => (column.key === 'next' ? { ...column, hidden: true } : column)) : own;
}

// What is kept of a phone's layout: which columns are chosen, and their
// order. Nothing of Done, and no width and no pin for any column, so nothing
// the fit made, and nothing a control of the Columns menu set that a phone
// does not offer, is ever kept. `layout` is the layout as the grid holds it
// and `gave` the columns that gave way when it was made. A column that gave
// way is hidden in the grid's layout and still chosen, unless it is
// `unchose`, the one the person has just un-chosen.
export function phoneKept(layout, gave = [], unchose = null) {
  const hidden = (column) => column.hidden === true && column.key !== 'matter' && !(gave.includes(column.key) && column.key !== unchose);
  return { ...layout, columns: ownColumns(layout).map((column) => (hidden(column) ? { key: column.key, hidden: true } : { key: column.key })) };
}

// What a layout has the grid draw: its columns that are not hidden, in the
// order the component draws them, a column pinned left first and one pinned
// right last, each with its width and its pin. The fit compares this, to
// tell whether the grid holds the layout it should.
function shownShape(layout, columns) {
  const widthOf = (column) => Math.max(COLUMN_LEAST, column.width ?? columns.find((one) => one.key === column.key)?.width ?? FIELD_WIDTH);
  const shown = layout.columns.filter((column) => column.hidden !== true);
  const drawn = [...shown.filter((column) => column.pin === 'left'), ...shown.filter((column) => column.pin !== 'left' && column.pin !== 'right'), ...shown.filter((column) => column.pin === 'right')];
  return JSON.stringify(drawn.map((column) => [column.key, widthOf(column), column.pin ?? '']));
}

// Whether Done is the last column of a layout in the component's own order,
// which puts a column pinned left first and one pinned right last, hidden
// ones counted. The move buttons of the Columns menu work on that order.
function doneLast(layout) {
  const edge = (column) => (column.pin === 'left' ? 0 : column.pin === 'right' ? 2 : 1);
  const order = layout.columns.map((column, at) => ({ column, at })).sort((a, b) => edge(a.column) - edge(b.column) || a.at - b.at);
  return order.at(-1)?.column.key === 'done';
}

// A shown historical entry wins over a hidden one. Wide keeps the old
// opener when equally visible. Narrow keeps the earlier fit priority.
function sourceLayoutColumns(columns, narrow) {
  const from = columns.find((column) => column?.key === 'from');
  const source = columns.find((column) => column?.key === 'source');
  const aliases = columns.filter((column) => column && (column === from || column === source));
  const shown = aliases.filter((column) => column.hidden !== true);
  const candidates = shown.length === 0 ? aliases : shown;
  const chosen = !narrow && candidates.includes(source) ? source : candidates[0];
  return columns.flatMap((column) => {
    if (column?.key !== 'from' && column?.key !== 'source') {
      return [column];
    }
    if (column !== chosen) {
      return [];
    }
    if (narrow) {
      return [{ key: 'from', hidden: column.hidden }];
    }
    const width = Number.isInteger(column.width) && column.width >= 40 && column.width <= 1200
      ? column.width : column.key === 'from' ? LEGACY_FROM_WIDTH : SOURCE_WIDTH;
    return [{ ...column, key: 'from', width }];
  });
}

// What is kept of a layout on this device: which columns, their order,
// widths and pins, the sort and the grouping. Only the grid's own column and
// group keys, the keys of the person's fields in use, numbers and fixed words
// are kept; anything else is left out. Null when there is nothing to keep.
// `columns` and `groups` are the grid's, the person's fields among them.
export function keptLayout(layout, columns = GRID_COLUMNS, groups = GRID_GROUPS, narrow = false) {
  if (layout === null || typeof layout !== 'object' || !Array.isArray(layout.columns)) {
    return null;
  }
  const known = new Map(columns.map((column) => [column.key, column]));
  const seen = new Set();
  const kept = [];
  for (const column of sourceLayoutColumns(layout.columns, narrow)) {
    if (column === null || typeof column !== 'object' || !known.has(column.key) || seen.has(column.key)) {
      continue;
    }
    seen.add(column.key);
    const one = { key: known.get(column.key).key };
    if (Number.isInteger(column.width) && column.width >= 40 && column.width <= 1200) {
      one.width = column.width;
    }
    if (column.hidden === true) {
      one.hidden = true;
    }
    if (column.pin === 'left' || column.pin === 'right') {
      one.pin = column.pin;
    }
    kept.push(one);
  }
  const sorts = Array.isArray(layout.sort) ? layout.sort : [];
  const sort = sorts
    .filter((one) => one !== null && typeof one === 'object' && known.has(one.key) && known.get(one.key).sortable !== false && (one.dir === 'asc' || one.dir === 'desc'))
    .slice(0, 1)
    .map((one) => ({ key: known.get(one.key).key, dir: one.dir === 'asc' ? 'asc' : 'desc' }));
  const group = groups.find((one) => one.key === layout.group)?.key ?? '';
  return { columns: kept, sort, group, filters: [] };
}

// ---------------------------------------------------------------------------
// Saved views. The grid always draws this device's own layout. Choosing a
// view copies it into that layout: all of it on a wider screen, and only its
// sort and grouping on a narrow one, which keeps its two-line rows. A tweak
// afterwards stays on this device until the person saves it. Nothing about
// a view, its ID or its name among them, is written to the browser's storage.

// A layout as a view holds it: exactly its columns, sort and grouping.
export function viewLayout(kept) {
  return { columns: kept.columns, sort: kept.sort, group: kept.group };
}

// The layout choosing `chosen` gives this device. `device` is the layout the
// device has now, as kept. Null `chosen` is the grid's first layout.
export function chosenLayout(mode, device, chosen, first, columns, groups) {
  const narrow = mode === 'narrow';
  const from = keptLayout(chosen ?? first, columns, groups, narrow);
  if (narrow) {
    return { ...(device ?? keptLayout(first, columns, groups, true)), sort: from.sort, group: from.group };
  }
  return from;
}

// Whether the device's layout is what choosing `chosen` gives it, so its
// tab shows as chosen: on a narrow screen, the same sort and grouping.
export function isChosen(mode, device, chosen, first, columns, groups) {
  const now = device ?? keptLayout(first, columns, groups, mode === 'narrow');
  const would = chosenLayout(mode, now, chosen, first, columns, groups);
  return JSON.stringify(viewLayout(now)) === JSON.stringify(viewLayout(would));
}

// The one place a layout is kept: this browser's own storage, one layout for
// a wide screen and one for a narrow one. A layout that cannot be read or
// kept is the grid's own first layout. Nothing but keptLayout's answer is
// written. A narrow layout is kept as the person's own choices (phoneKept)
// and handed to the grid fitted to `room`, the room the grid has (narrowFit).
const LAYOUT_KEY = 'diligent-brief-layout-';

function layoutStore(mode, columns = GRID_COLUMNS, groups = GRID_GROUPS, room = 0) {
  const narrow = mode === 'narrow';
  const store = {
    // A 2.6 draft survives a redraw without writing the old device slot.
    read() {
      const draft = narrow ? grid.narrowDraft : grid.wideDraft;
      if (draft !== undefined) {
        return keptLayout(draft, columns, groups, narrow);
      }
      try {
        const raw = window.localStorage.getItem(LAYOUT_KEY + mode);
        return raw === null ? null : keptLayout(JSON.parse(raw), columns, groups, narrow);
      } catch {
        return null;
      }
    },
    // A narrow layout fitted to the room, with the columns that gave way.
    fit() {
      return narrowFit(store.read() ?? PHONE_FIRST, room, columns);
    },
    // What the grid is handed: the kept layout, a narrow one fitted.
    load() {
      const kept = store.read();
      return kept === null || !narrow ? kept : narrowFit(kept, room, columns).layout;
    },
    keep(layout, { preserveWideDraft = false } = {}) {
      try {
        const kept = keptLayout(layout === null || !narrow ? layout : phoneKept(layout), columns, groups, narrow);
        if (narrow && grid.narrowDraft !== undefined) {
          grid.narrowDraft = kept;
          return;
        }
        if (!narrow && grid.wideDraft !== undefined && !preserveWideDraft) {
          grid.wideDraft = kept;
        }
        if (kept === null) {
          window.localStorage.removeItem(LAYOUT_KEY + mode);
        } else {
          window.localStorage.setItem(LAYOUT_KEY + mode, JSON.stringify(kept));
        }
      } catch {
        // The layout is not kept on this device. The grid still works.
      }
    },
    // The grid's own layout changed: a sort, a grouping, a column shown,
    // hidden, moved, resized or pinned. Null is its first layout, which the
    // component hands when nothing differs from it, as after Restore
    // standard layout: then nothing is kept, and nothing is carried over.
    // On a narrow screen the fit is applied to the change at once: when
    // what the grid draws now is not the kept layout fitted, the grid is
    // made again with that. So a column chosen that does not fit never
    // leaves the row too wide, and a width or a pin set there, which a
    // phone's layout does not hold, is not left on the grid. Nor is an order
    // with a column after Done, which the menu's move buttons would then
    // move past Done and not past a column the menu shows.
    save(layout) {
      if (!narrow) {
        store.keep(layout);
        followLayout();
        return;
      }
      const before = store.fit();
      const gave = before.gave;
      const touched = grid.touched;
      grid.touched = null;
      // Unchecking a column that gave way may leave the grid at its default.
      // Keep the other choices unless the person actually reset the layout.
      if (layout === null && touched?.chosen === false && gave.includes(touched.key)) {
        layout = before.layout;
      }
      store.keep(layout === null ? null : phoneKept(layout, gave, touched?.chosen === false ? touched.key : null));
      const fit = store.fit();
      grid.gave = fit.gave;
      const held = layout ?? defaultView('narrow', room, columns);
      if ((shownShape(fit.layout, columns) !== shownShape(held, columns) || !doneLast(held)) && grid.fits < FIT_LIMIT) {
        grid.fits += 1;
        grid.remake = true;
        // The Brief is drawn again in this same turn, on no timer: the
        // component draws its own layout as soon as this returns, and the
        // grid is taken down and made again before the browser shows that.
        void drawBrief();
        return;
      }
      followLayout();
    },
    update(layout) {
      if (narrow) {
        if (grid.narrowDraft === undefined) grid.narrowDraft = store.read();
        store.save(layout);
        return;
      }
      grid.wideDraft = keptLayout(layout, columns, groups);
      followLayout();
    },
  };
  return store;
}

function screenIs(query) {
  return typeof window.matchMedia === 'function' && window.matchMedia(query).matches;
}

// A narrow screen shows each matter as a two-line row. From 1000 px the
// window is a fixed frame; from 1024 px Mail's list and reading pane sit
// side by side (at least 320 px each); from 1152 px a matter's details sit
// beside the grid (at least 320 px beside at least 640 px for the Brief).
const NARROW = '(max-width: 600px)';
const WIDE = '(min-width: 1000px)';
const MAIL_SPLIT = '(min-width: 1024px)';
const MATTER_BESIDE = '(min-width: 1152px)';

// Reveal a focused control by moving only its own scrollport.
function revealInScrollport(port, element) {
  if (!(port.clientHeight > 0)) return;
  const top = port.getBoundingClientRect().top + port.clientTop;
  const bottom = top + port.clientHeight;
  const row = element.getBoundingClientRect();
  if (row.top < top) {
    port.scrollTop += row.top - top;
  } else if (row.bottom > bottom) {
    port.scrollTop += Math.min(row.top - top, row.bottom - bottom);
  }
}

// The grid while it works: `broken` once it could not start or draw, after
// which the Brief is the plain list until the page is loaded again. `queue`
// keeps one component start or draw at a time, `drawing` is the latest app
// draw including its layout work, and `draws` counts the Brief's draws.
// `room` is the room the grid was made for; `fit` is a room it is to be made
// for again, or null; `remake` says it is to be made again because its
// columns changed; `fits` counts the times running it was made again for
// either; `gave` holds the keys of the columns that gave way in it; `touched`
// is the column whose box in the Columns menu the person has just ticked or
// unticked on a phone, with which; a draft is undefined until the person
// changes that screen's layout; and `menus` keeps open menus across a fit.
const grid = { instance: null, mode: '', shape: '', rows: null, follow: 0, broken: false, queue: Promise.resolve(), drawing: null, draws: 0, room: 0, fit: null, remake: false, fits: 0, gave: [], touched: null, narrowDraft: undefined, wideDraft: undefined, menus: {}, doneFocus: null, sourceFocus: null, issueFocus: null };

// The titles of the columns that gave way, for the line beside the filter.
function gaveTitles() {
  const titles = new Map(gridColumns(view.fields, view.show === 'history').map((column) => [column.key, column.title]));
  return grid.gave.filter((key) => key !== 'from').map((key) => titles.get(key) ?? key);
}

// The room the grid has: the width inside the box of the kinds.
function gridRoom() {
  return document.querySelector('[data-kinds]').clientWidth || document.documentElement.clientWidth || 0;
}

// How many times running the grid may be made again only to fit, with
// nothing between them that the person or the window did. It is there only
// to stop a loop: a browser whose room changed each time the grid was made
// would otherwise have it made for ever. One is enough for any one change,
// since a row's height does not change with its width, so the room a grid
// has with its rows drawn is the same whatever room it was made for. The
// count starts again at each thing done from outside: the window resized or
// turned, a tap, a key, a press or a change of any control however it was
// made (a screen reader sends no tap and no key), and any other draw of the
// Brief. So every change in the Columns menu, and every width
// the window settles at gets its fitted grid, however many there are.
export const FIT_LIMIT = 3;

function fitsStartAgain() {
  grid.fits = 0;
}

// On a narrow screen the row follows its room, which the browser tells of
// each time it changes: the rows drawn give the page its scrollbar, which
// takes its width from the room; the phone is turned; the window is resized.
// The room is read only while rows are drawn in it and it is on the screen.
// With no rows the page may have lost its scrollbar for a moment, as while
// the grid is made again, and that room is not the one the rows will have.
// When it is not the room the grid was made for, the Brief is drawn again,
// and the grid is made for the room as it was read here.
function fitGridToRoom() {
  const kinds = document.querySelector('[data-kinds]');
  const room = kinds.clientWidth;
  if (grid.instance === null || grid.mode !== 'narrow' || !(room > 0) || kinds.querySelector('.tabulator-row') === null) {
    return;
  }
  if (room === grid.room || room === grid.fit || grid.fits >= FIT_LIMIT) {
    return;
  }
  grid.fits += 1;
  grid.fit = room;
  void drawBrief();
}

// What a phone's Columns menu says of the two things it does not offer.
export const PHONE_MENU_NOTE = 'On a phone the screen sets the widths and pins.';

const columnsFitStyles = new Map();
let changedColumnBox = null;

function fitColumnsMenu() {
  if (!screenIs(WIDE)) return;
  for (const viewName of ['brief', 'texts']) {
    const host = document.querySelector(`[data-view="${viewName}"]`);
    if (host === null || host.hidden) continue;
    const panel = host.querySelector('[data-grid-columns][open] .dg-menu-panel');
    if (panel === null) continue;
    const { top, width } = panel.getBoundingClientRect();
    // Use the unshifted anchor to fit after switching from fixed to anchored.
    const anchorRight = panel.parentElement.getBoundingClientRect().left + width;
    let style = columnsFitStyles.get(viewName);
    if (style === undefined) {
      // Set geometry in the app stylesheet, without an inline style attribute.
      const sheet = document.querySelector('link[href="/app.css"]')?.sheet;
      if (!sheet) return;
      const rule = sheet.insertRule(`[data-view="${viewName}"] [data-grid-columns] > .dg-menu-panel {}`, sheet.cssRules.length);
      style = sheet.cssRules[rule].style;
      columnsFitStyles.set(viewName, style);
    }
    style.setProperty('--frame-columns-top', `${top}px`);
    style.setProperty('--frame-columns-anchor-right', `${anchorRight}px`);
  }
}

function wrapColumnToggles(bar) {
  // The component restores focus by label. The old row still has the key
  // of the checkbox that changed, even after the component replaces it.
  const changed = changedColumnBox;
  const restoredKey = changed !== null && changed.closest('[data-grid-toolbar]') !== bar
    ? changed.closest('[data-grid-col]')?.getAttribute('data-grid-col') ?? null
    : null;
  if (restoredKey !== null) changedColumnBox = null;
  // Wrap each row's checkbox and column name in a clickable label on every
  // screen so the column name shares the checkbox's hit target without
  // editing the pinned grid component.
  for (const row of bar.querySelectorAll('[data-grid-col]')) {
    const box = row.querySelector('input[type="checkbox"]');
    const name = row.querySelector('.dg-col-name');
    if (box !== null && name !== null && name.closest('.dg-col-toggle') === null) {
      const focused = restoredKey === null
        ? document.activeElement === box
        : row.getAttribute('data-grid-col') === restoredKey;
      const toggle = el('label', { class: 'dg-col-toggle' });
      toggle.append(box, name);
      row.prepend(toggle);
      // Moving the checkbox into its label can remove browser focus.
      if (focused) {
        box.focus({ preventScroll: true });
        revealInScrollport(row.closest('.dg-menu-panel'), box);
      }
    }
  }
}

// A phone's Columns menu offers what a phone's layout holds: which columns
// are chosen, and their order. The component draws a row for every column,
// each marked with its key, with a list to pin it and a field for its width,
// and draws its controls again when they change. Each time, told of it by
// the browser, this makes the menu a phone's:
// - Done is the row's own control, always last at its own width, so its row
//   is taken out, and the column before it cannot be moved past it.
// - Pin controls and the field for a width are taken out of every row,
//   and one line says the screen sets them. Were either left in, what it set
//   would not be kept, and the grid would be made again without it (save).
// - A column that gave way is still chosen, so its box is ticked, and the
//   person can untick it.
function trimColumnsMenu() {
  const bar = document.querySelector('[data-view="brief"] [data-grid-toolbar]');
  wrapColumnToggles(bar);
  if (!screenIs(NARROW)) {
    fitColumnsMenu();
    return;
  }
  bar.querySelector('[data-grid-col="done"]')?.remove();
  const rows = bar.querySelectorAll('[data-grid-col]');
  for (const row of rows) {
    row.querySelector('select')?.remove();
    row.querySelector('.dg-col-pin')?.remove();
    row.querySelector('input[type="number"]')?.remove();
    const box = row.querySelector('input[type="checkbox"]');
    if (box !== null && grid.gave.includes(row.getAttribute('data-grid-col')) && box.checked !== true) {
      box.checked = true;
    }
  }
  const right = rows[rows.length - 1]?.querySelectorAll('.dg-mini')[1];
  if (right !== undefined && right.disabled !== true) {
    right.disabled = true;
  }
  const panel = rows[0]?.closest('.dg-menu-panel') ?? null;
  if (panel !== null && panel.querySelector('[data-phone-note]') === null) {
    panel.prepend(el('p', { class: 'dg-binding', 'data-phone-note': '', text: PHONE_MENU_NOTE }));
  }
}

function trimTextsColumnsMenu() {
  const bar = document.querySelector('[data-view="texts"] [data-grid-toolbar]');
  if (bar === null) return;
  wrapColumnToggles(bar);
  fitColumnsMenu();
}

// A box of the Columns menu ticked or unticked on a phone: which column, and
// which of the two. The component then hands its layout to be kept, where a
// column that gave way is hidden whether or not it is chosen: this is how
// the one just un-chosen is told from the others (phoneKept).
function columnTouched(event) {
  const box = event.target;
  const row = box?.closest?.('[data-grid-col]') ?? null;
  if (row === null || box.getAttribute('type') !== 'checkbox') return;
  if (box === document.activeElement) {
    changedColumnBox = box;
    // A local toggle redraws synchronously. Forget a change with no redraw
    // after the observer has had a chance to see the replacement.
    setTimeout(() => {
      if (changedColumnBox === box) changedColumnBox = null;
    }, 0);
  }
  if (screenIs(NARROW)) {
    grid.touched = { key: row.getAttribute('data-grid-col'), chosen: box.checked === true };
  }
}

// How long the grid has to mount or to draw, in milliseconds. One that has
// not answered by then is taken down, and the Brief is the plain list.
export const GRID_START_LIMIT = 5000;

// What `promise` gave, or 'late' when it gave nothing within `limit`.
function within(promise, limit) {
  let timer = 0;
  const late = new Promise((resolve) => {
    timer = setTimeout(() => resolve('late'), limit);
  });
  return Promise.race([Promise.resolve(promise), late]).finally(() => clearTimeout(timer));
}

// Takes the grid off the page: the component ends its tables and its own
// controls, and whatever it left in the hosts and the toolbar is cleared, so
// only the plain list can be seen. `broken` keeps it off until a reload.
function takeDownGrid(broken, made = null) {
  for (const one of new Set([made, grid.instance])) {
    try {
      one?.destroy();
    } catch {
      // Nothing more to end: the hosts are cleared below either way.
    }
  }
  grid.instance = null;
  grid.rows = null;
  grid.broken = grid.broken || broken;
  for (const place of [...document.querySelectorAll('[data-view="brief"] [data-grid-host]'), ...document.querySelectorAll('[data-view="brief"] [data-grid-toolbar]')]) {
    place.replaceChildren();
  }
}

// The grid of each kind follows a layout changed in any one of them: a sort,
// a column moved or resized. They are drawn again, from the same rows.
function followLayout() {
  if (grid.instance === null || grid.rows === null || grid.follow !== 0) {
    return;
  }
  grid.follow = setTimeout(() => {
    grid.follow = 0;
    void drawBrief();
  }, 0);
}

function briefListMode(params) {
  const show = params.get('show');
  return show === 'waiting' || show === 'history' ? show : 'brief';
}

// A matter opened from a filtered list keeps that list behind it.
function fromList(href, show = view.show) {
  return show === 'brief' ? href : `${href}${href.includes('?') ? '&' : '?'}show=${show}`;
}

function drawBriefNext(cell, main) {
  const link = cell.querySelector('.row-main');
  if (main === null) {
    if (link && link === document.activeElement) {
      cell.closest('.tabulator-row')?.querySelector('.row-title')?.focus({ preventScroll: true });
    }
    link?.remove();
  } else if (link) {
    link.setAttribute('href', fromList(main.href));
    link.textContent = main.text;
  } else {
    cell.append(el('a', { class: 'button button-main row-main', href: fromList(main.href), text: main.text }));
  }
}

function updateBriefCalendar() {
  const changed = new Map();
  for (const words of Object.values(view.brief).flat()) {
    const calendar = view.calendar.get(words.id);
    if (calendar === words.calendar) continue;
    words.calendar = calendar;
    changed.set(words.id, rowControls(words).main);
  }
  if (!changed.size) return;
  // Include cells already assembled for the current grid render, which may
  // still be waiting to attach them. No row or layout needs to be redrawn.
  const cells = new Set([
    ...document.querySelectorAll('[data-view="brief"] .cell-next'),
    ...Object.values(grid.rows ?? {}).flatMap((rows) => rows.map((row) => row.nodes.next[0])),
  ]);
  for (const cell of cells) {
    const id = cell.getAttribute('data-row');
    if (changed.has(id)) drawBriefNext(cell, changed.get(id));
  }
}

function updateBriefIssues() {
  for (const words of Object.values(view.brief).flat()) words.github = view.github.get(words.id);
  const containers = new Set([
    ...document.querySelectorAll('[data-view="brief"] [data-row-issue]'),
    ...Object.values(grid.rows ?? {}).flatMap((rows) => rows.map((row) => row.nodes.matter[0].querySelector('[data-row-issue]'))),
  ]);
  for (const container of containers) {
    const id = container?.getAttribute('data-row-issue');
    const matter = view.matters.get(id);
    if (matter) drawBriefIssue(container, view.github.get(id), matter);
  }
}

// The cells of one row, as nodes. Each carries the matter's ID, so a tap on
// the row finds the matter. Done acts on the matter these words were made
// from, kept with the row, so while a newer set of rows is on its way the
// row on the screen and its Done always name the same matter.
function rowNodes(words, sourceInMatter) {
  const controls = rowControls(words);
  const record = view.matters.get(words.id);
  const list = fromList;
  const page = list(`#/matter/${words.id}`);
  const cell = (cls, ...children) => el('div', { class: `cell ${cls}`, 'data-row': words.id }, ...children);
  let source = null;
  if (controls.source !== null) {
    const { kind, label, href } = controls.source;
    source = el('a', { class: 'button button-icon button-plain row-source', href: list(href), 'aria-label': label, title: label,
      'data-tracker-control': 'matter-source', 'data-tracker-control-qid': words.id }, sourceGlyph(kind));
  }
  const matter = cell(
    sourceInMatter && source !== null ? 'cell-matter cell-matter-source' : 'cell-matter',
    withGitHubIssue(el('a', { class: 'row-title', href: page, 'data-tracker-control': 'matter-title', 'data-tracker-control-qid': words.id, text: words.title }), words.github, record),
    words.next === '' ? null : el('span', { class: 'row-next', text: words.next }),
    words.narrow === '' ? null : el('span', { class: 'row-narrow', text: words.narrow }),
    sourceInMatter ? source : null,
  );
  const next = cell('cell-next');
  drawBriefNext(next, controls.main);
  return {
    matter: [matter],
    person: [cell('cell-text', words.person === '' ? null : el('span', { class: words.proposed ? 'person-proposed' : null, text: words.person }), words.proposed ? el('span', { class: 'visually-hidden', text: ' (unconfirmed)' }) : null)],
    wait: [cell('cell-text', el('span', { text: words.wait }))],
    lane: [cell('cell-lane', words.lane === '' ? null : el('span', { class: 'lane', text: words.lane }))],
    timing: [cell('cell-text', el('span', { text: words.timing }))],
    owes: [cell('cell-text', el('span', { text: words.owes }))],
    next: [next],
    done: [
      cell(
        'cell-done',
        view.show === 'history' ? el('span', { text: STATE_NAMES[record.state] }) : doneButton(record, controls.done.label, true),
      ),
    ],
    from: [cell('cell-source', source === null
      ? el('span', { class: 'visually-hidden', text: 'No source recorded' })
      : sourceInMatter ? null : source)],
    ...Object.fromEntries(Object.entries(words.fields).map(([key, field]) => [key, [cell('cell-text', el('span', { text: field.words }))]])),
  };
}

function gridRow(words, sourceInMatter) {
  return { key: words.id, kind: 'matter', id: words.id, values: gridValues(words), nodes: rowNodes(words, sourceInMatter), className: words.id === view.open ? 'row-open' : '' };
}

// Draws the rows in the grid, one start or draw at a time. False when the
// grid could not start: its script is missing, or it would not mount or draw,
// or it gave no answer within GRID_START_LIMIT. Then it is taken down, and
// only the plain list is shown.
//
// Each draw is fenced when it is queued, by the session and by its own
// number. A draw that is no longer the latest when its turn comes, or when
// its mount or draw answers, draws nothing more: the latest one, queued after
// it, draws its rows instead, so a set of rows that was replaced is never
// drawn. One whose session ended is taken down.
function drawGrid(byKind) {
  const fence = { session: drawn.session, draw: grid.draws };
  const next = grid.queue.then(() => drawGridNow(byKind, fence));
  grid.queue = next.catch(() => false);
  return next;
}

async function drawGridNow(byKind, fence) {
  const ended = () => fence.session !== drawn.session;
  const current = () => !ended() && fence.draw === grid.draws;
  if (!current()) {
    if (ended()) {
      takeDownGrid(false);
    }
    return false;
  }
  if (grid.broken || typeof window.DilliGrid?.create !== 'function') {
    return false;
  }
  const mode = screenIs(NARROW) ? 'narrow' : 'wide';
  // The person's fields are columns: when they change, the grid is made again
  // with them, as it is when the screen crosses to the other layout.
  const columns = mode === 'narrow' ? phoneColumns(gridColumns(view.fields, view.show === 'history')) : gridColumns(view.fields, view.show === 'history');
  const groups = gridGroups(view.fields);
  const shape = JSON.stringify([columns.map((column) => [column.key, column.title]), groups.map((group) => [group.key, group.label])]);
  // A narrow grid is made again to fit: for the room `fitGridToRoom` read
  // with its rows drawn, or because its columns changed and it no longer
  // holds the fitted layout. Any other draw keeps the grid it has, and a
  // first grid is made for the room as it is now, before any row is drawn.
  const fit = grid.fit;
  const remake = grid.remake;
  grid.fit = null;
  grid.remake = false;
  if (fit === null && !remake) {
    fitsStartAgain();
  }
  const fitting = mode === 'narrow' && grid.instance !== null && grid.mode === mode && grid.shape === shape && ((fit !== null && fit !== grid.room) || remake);
  const room = mode !== 'narrow' ? gridRoom() : fit !== null ? fit : fitting ? grid.room : gridRoom();
  // Making the grid again empties the page for a moment, which takes it back
  // to its top: where it was scrolled to is kept, and put back.
  const scrolled = fitting ? { body: document.body.scrollTop, page: window.scrollY } : null;
  const intent = briefScrollIntent;
  if (focusedBriefSource()) rememberBriefSourceFocus();
  if (fitting && fit !== null) briefPhoneRefits += 1;
  if (grid.instance !== null && (grid.mode !== mode || grid.shape !== shape || fitting)) {
    takeDownGrid(false);
  }
  if (grid.instance === null) {
    let made;
    let mounted = false;
    const store = layoutStore(mode, columns, groups, room);
    grid.gave = mode === 'narrow' ? store.fit().gave : [];
    try {
      made = window.DilliGrid.create(document, {
        table: 'brief',
        presentation: true,
        root: document.querySelector('[data-view="brief"]'),
        sections: KIND_ORDER.map((kind) => ({ name: kind, placeholder: '' })),
        columns,
        groups,
        defaultView: defaultView(mode, room, columns),
        savedLayout: store,
        // Which of its menus is open is the component's to write. Handing
        // each grid the same record leaves the Columns menu open when the
        // grid is made again after a change made in it.
        menuOpen: grid.menus,
        rowNoun: 'matters',
        maxHeight: 'none',
      });
      mounted = (await within(made.mount(Promise.resolve()), GRID_START_LIMIT)) === true;
    } catch {
      mounted = false;
    }
    if (ended()) {
      takeDownGrid(false, made);
      return false;
    }
    if (!mounted) {
      takeDownGrid(true, made);
      return false;
    }
    grid.instance = made;
    grid.mode = mode;
    grid.shape = shape;
    grid.room = room;
    trimColumnsMenu();
  }
  // A newer draw is queued: it draws its own rows into this grid.
  if (!current()) {
    return false;
  }
  // A column given way by fitting is still chosen. Build the one Source
  // link in the matter cell only when the current fit dropped its column.
  const sourceInMatter = grid.gave.includes('from');
  grid.rows = Object.fromEntries(KIND_ORDER.map((kind) => [kind, byKind[kind].map((words) => gridRow(words, sourceInMatter))]));
  let drawnHere = false;
  try {
    drawnHere = (await within(grid.instance.render(grid.rows, { kind: 'loaded' }), GRID_START_LIMIT)) === true;
  } catch {
    drawnHere = false;
  }
  if (ended()) {
    takeDownGrid(false);
    return false;
  }
  if (!drawnHere) {
    takeDownGrid(true);
    return false;
  }
  trimColumnsMenu();
  if (scrolled !== null && current() && intent === briefScrollIntent) {
    document.body.scrollTop = scrolled.body;
    window.scrollTo(0, scrolled.page);
  }
  return current();
}

// The Brief drawn without the grid, when the grid could not start: each
// matter as a link to its page, with Done, in its kind.
function fallbackList(rows) {
  return rows.map((words) => {
    const record = view.matters.get(words.id);
    return el(
      'li',
      { class: 'fallback-row' },
      withGitHubIssue(el('a', { class: 'row-title', href: fromList(`#/matter/${words.id}`), text: words.title }), words.github, record),
      view.show === 'history' ? el('span', { text: STATE_NAMES[record.state] }) : doneButton(record, rowControls(words).done.label, true),
    );
  });
}

// The layout this device has for `mode`, with what it is made from: the grid's
// columns and groups, the person's fields among them, and its first layout.
// A phone's layout is the one kept, the person's own choices, with nothing
// the fit to a room made.
function layoutNow(mode) {
  const columns = mode === 'narrow' ? phoneColumns(gridColumns(view.fields, view.show === 'history')) : gridColumns(view.fields, view.show === 'history');
  const groups = gridGroups(view.fields);
  const room = gridRoom();
  const store = layoutStore(mode, columns, groups, room);
  return { store, device: store.read(), first: mode === 'narrow' ? PHONE_FIRST : defaultView(mode, room, columns), columns, groups };
}

// The strip of saved views above the grid: Standard, the grid's first
// layout, then each view by name. A tab shows as chosen when this device's
// layout is what choosing it gives. Saving, updating and removing a view are
// on a wider screen only; a narrow one only chooses.
function drawViews() {
  document.querySelector('[data-views-bar]').hidden = false;
  // Save view and Add field are shown with the strip, with any Brief.
  document.querySelector('[data-brief-actions]').hidden = false;
  const strip = document.querySelector('[data-views]');
  const active = document.activeElement;
  const focused = active?.hasAttribute('data-brief-view') && active.closest('[data-views]') === strip;
  const narrow = screenIs(NARROW);
  document.querySelector('[data-views-open]').hidden = narrow || view.views === null;
  if (view.views === null) {
    strip.replaceChildren();
    if (focused) document.querySelector('[data-filter]').focus({ preventScroll: true });
    return;
  }
  // A narrow screen only chooses: a sheet of views left open closes.
  // One whose change is on its way stays until its answer comes.
  if (narrow && sheets.pending?.id !== 'views-sheet') {
    closeSheet('views-sheet');
  }
  const mode = narrow ? 'narrow' : 'wide';
  const { device, first, columns, groups } = layoutNow(mode);
  const existing = new Map([...strip.children].map((button) => [button.getAttribute('data-brief-view'), button]));
  let previous;
  let index = 0;
  for (const { id, name, layout } of [{ id: '', name: 'Standard', layout: null }, ...view.views]) {
    const button = existing.get(id) ?? el('button', {
      type: 'button', class: 'dg-tab', 'data-brief-view': id,
      onclick: () => {
        const chosen = view.views?.find((one) => one.id === id);
        if (id === '' || chosen) chooseView(chosen ?? null);
      },
    });
    existing.delete(id);
    if (button.textContent !== name) button.textContent = name;
    button.setAttribute('aria-pressed', String(isChosen(mode, device, layout, first, columns, groups)));
    if (strip.children[index] !== button) {
      if (previous) previous.after(button);
      else strip.prepend(button);
    }
    previous = button;
    index += 1;
  }
  for (const button of existing.values()) button.remove();
  if (focused && document.activeElement !== active) {
    (active.closest('[data-views]') === strip ? active : strip.children[0]).focus({ preventScroll: true });
  }
}

// Choosing a view copies it into this device's layout, and the grid is made
// again with it. Null is Standard, the grid's first layout.
function chooseView(chosen) {
  const mode = screenIs(NARROW) ? 'narrow' : 'wide';
  const { store, device, first, columns, groups } = layoutNow(mode);
  view.from = chosen?.id ?? null;
  store.keep(chosenLayout(mode, device, chosen?.layout ?? null, first, columns, groups));
  const next = grid.queue.then(() => takeDownGrid(false));
  grid.queue = next.catch(() => false);
  void drawBrief();
}

// The words a sheet of views or fields says after its change was refused
// because someone changed or removed the thing first.
export const SHEET_WORDS = {
  changed: 'Someone changed this first, on another device or at the command line. What you typed here was not saved. It is shown as it is now.',
};

function closeSheet(id) {
  try {
    document.getElementById(id).hidePopover();
  } catch {
    // It was not open.
  }
}

// The sheet whose change is on its way, or null. It belongs to the session:
// a sign-out or a new sign-in sets it back to null, and the answer of a change
// sent before then touches nothing.
const sheets = { pending: null };

// A sheet whose change is on its way: what it holds cannot be changed, and its
// buttons that send are off, until the answer comes or the request fails. No
// timer frees it, and it cannot be opened again meanwhile.
function sheetBusy(sheet, on) {
  sheet.setAttribute('aria-busy', on ? 'true' : 'false');
  for (const tag of ['input', 'textarea']) {
    for (const control of sheet.querySelectorAll(tag)) {
      control.readOnly = on;
    }
  }
  for (const control of sheet.querySelectorAll('select')) {
    control.disabled = on;
  }
  for (const button of sheet.querySelectorAll('[data-sends]')) {
    button.disabled = on;
  }
  for (const button of sheet.querySelectorAll('[data-close]')) {
    button.disabled = on;
  }
}

// Sends one change from a sheet. A change that was made closes the sheet and
// draws the Brief again with a notice. One refused because someone changed or
// removed the thing first does the same, saying that nothing typed was saved.
// Any other answer is said in the sheet, with what was typed kept.
async function sendFromSheet(id, ask, made) {
  const sheet = document.getElementById(id);
  // A view is saved, updated or removed on a wider screen only: once the
  // screen is narrow, its sheet closes and sends nothing.
  if (id === 'views-sheet' && screenIs(NARROW)) {
    closeSheet(id);
    return;
  }
  if (sheets.pending !== null) {
    return;
  }
  // This change is the one on its way until its own answer frees it: a later
  // session's change is another, which this answer cannot free.
  const mine = { id };
  sheets.pending = mine;
  sheetBusy(sheet, true);
  const session = drawn.session;
  const answer = await ask();
  // An answer from a session that has ended touches nothing: the end of the
  // session already freed the sheet and emptied it.
  if (endedAnswer(answer) || sheets.pending !== mine) {
    return;
  }
  sheets.pending = null;
  sheetBusy(sheet, false);
  const words = Object.hasOwn(made, answer.result) ? made[answer.result](answer) : ['changed_since', 'unknown_view', 'unknown_field'].includes(answer.result) ? SHEET_WORDS.changed : null;
  if (words === null && id === 'views-sheet' && screenIs(NARROW)) {
    // The screen went narrow while it was on its way: a narrow screen saves
    // no view, so the sheet closes, and what was refused is said in a notice.
    closeSheet(id);
    showAnswer(answer);
    return;
  }
  if (words === null) {
    const said = sheet.querySelector('[data-sheet-said]');
    if (said !== null) {
      say(said, answer);
    }
    return;
  }
  closeSheet(id);
  await rerender();
  if (session === drawn.session) {
    showNotice(words);
  }
}

// What a sheet holds: its title, its parts, the line it says an answer in,
// and Close. A button that sends is off while the sheet's change is on its way.
function sheetParts(id, title, ...parts) {
  return [
    el('h2', { class: 'sheet-title', text: title }),
    ...parts,
    el('p', { class: 'sheet-said', 'data-sheet-said': '', role: 'status', hidden: true }),
    el('button', { type: 'button', class: 'button', 'data-close': '', text: 'Close', onclick: () => closeSheet(id) }),
  ];
}

function sendButton(text, onclick, main = false) {
  return el('button', { type: 'button', class: main ? 'button button-main' : 'button', 'data-sends': '', text, onclick });
}

// Saving the device's layout as a view, on a wider screen: as a new view, or
// over the view it came from or shows, and removing that view. The sheet is
// drawn when it opens, with the versions shown then.
function openViews() {
  const sheet = document.getElementById('views-sheet');
  if (view.views === null || screenIs(NARROW) || sheets.pending !== null) {
    return;
  }
  closeSheet('fields-sheet');
  const { device, first, columns, groups } = layoutNow('wide');
  const shows = view.views.find((one) => isChosen('wide', device, one.layout, first, columns, groups));
  const target = shows ?? view.views.find((one) => one.id === view.from);
  const layout = () => {
    const now = layoutNow('wide');
    return JSON.stringify(viewLayout(now.device ?? keptLayout(now.first, now.columns, now.groups)));
  };
  const saved = (answer, verb) => {
    view.from = answer.view.id;
    const now = layoutNow('wide');
    // Keep the saved layout for reload if it still matches what is shown.
    if (isChosen('wide', now.device, answer.view.layout, now.first, now.columns, now.groups)) {
      now.store.keep(answer.view.layout, { preserveWideDraft: true });
    }
    return `${verb} the view "${answer.view.name}".`;
  };
  const name = el('input', { type: 'text', maxlength: 60, autocomplete: 'off', 'data-view-name': '' });
  const parts = [
    el('label', { class: 'sheet-field' }, el('span', { text: 'Name of a new view' }), name),
    sendButton('Save as a new view', () => {
      const typed = name.value.trim();
      if (typed === '') {
        name.focus();
        return;
      }
      return sendFromSheet('views-sheet', () => change('view_save', { name: typed, layout: layout() }), {
        saved: (answer) => saved(answer, 'Saved'),
      });
    }, true),
  ];
  if (target !== undefined) {
    parts.push(
      el('p', { class: 'sheet-target', text: `The view "${target.name}"` }),
      shows === target
        ? null
        : sendButton(`Update "${target.name}" to this layout`, () =>
            sendFromSheet('views-sheet', () => change('view_save', { view: target.id, version: target.version, name: target.name, layout: layout() }), {
              saved: (answer) => saved(answer, 'Updated'),
            }),
          ),
      sendButton(`Remove "${target.name}"`, () =>
        sendFromSheet('views-sheet', () => change('view_remove', { view: target.id, version: target.version }), {
          removed: () => ((view.from = null), `Removed the view "${target.name}".`),
        }),
      ),
    );
  }
  sheet.replaceChildren(...sheetParts('views-sheet', 'Save this layout', ...parts.filter((part) => part !== null)));
  sheet.showPopover();
  name.focus();
}

export const FIELD_TYPE_NAMES = { text: 'Text', number: 'A number', date: 'A date', choice: 'One choice' };

// The person's own fields: Add field, and each field in use with Rename and
// Remove. A removed field keeps its values. The sheet is drawn when it opens.
function openFields() {
  const sheet = document.getElementById('fields-sheet');
  if (sheets.pending !== null) {
    return;
  }
  closeSheet('views-sheet');
  const name = el('input', { type: 'text', maxlength: 40, autocomplete: 'off', 'data-field-name': '' });
  const type = el('select', { 'data-field-type': '' }, ...Object.entries(FIELD_TYPE_NAMES).map(([value, text]) => el('option', { value, text })));
  const choices = el('textarea', { rows: 3, maxlength: 1000, 'data-field-choices': '' });
  // The choices are asked for only when the field holds one choice.
  const choicesLabel = el('label', { class: 'sheet-field', hidden: true, 'data-field-choices-label': '' }, el('span', { text: 'Choices, one to a line' }), choices);
  type.addEventListener('change', () => {
    choicesLabel.hidden = type.value !== 'choice';
  });
  const add = sendButton('Add field', () => {
    const typed = name.value.trim();
    if (typed === '') {
      name.focus();
      return;
    }
    const lines = choices.value.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '').join('\n');
    const input = type.value === 'choice' ? { name: typed, type: type.value, choices: lines } : { name: typed, type: type.value };
    return sendFromSheet('fields-sheet', () => change('field_add', input), { added: (answer) => `Added the field "${answer.field.name}".` });
  }, true);
  const rows = view.fields.map((field) => {
    const renamed = el('input', { type: 'text', maxlength: 40, autocomplete: 'off', value: field.name, 'aria-label': `New name for ${field.name}` });
    return el(
      'li',
      { class: 'sheet-row', 'data-field-row': field.id },
      el('span', { class: 'sheet-row-name', text: `${field.name} · ${FIELD_TYPE_NAMES[field.type] ?? field.type}` }),
      renamed,
      sendButton('Rename', () => {
        const typed = renamed.value.trim();
        if (typed === '' || typed === field.name) {
          renamed.focus();
          return;
        }
        return sendFromSheet('fields-sheet', () => change('field_change', { field: field.id, version: field.version, name: typed }), { changed: (answer) => `Renamed the field to "${answer.field.name}".` });
      }),
      sendButton('Remove', () =>
        sendFromSheet('fields-sheet', () => change('field_change', { field: field.id, version: field.version, archived: true }), {
          changed: () => `Removed the field "${field.name}". The values it held are kept.`,
        }),
      ),
    );
  });
  sheet.replaceChildren(
    ...sheetParts(
      'fields-sheet',
      'Your fields',
      el('label', { class: 'sheet-field' }, el('span', { text: 'Name' }), name),
      el('label', { class: 'sheet-field' }, el('span', { text: 'It holds' }), type),
      choicesLabel,
      add,
      rows.length === 0 ? el('p', { class: 'muted', text: 'No field of your own yet.' }) : el('ul', { class: 'sheet-rows' }, ...rows),
    ),
  );
  sheet.showPopover();
  name.focus();
}

const briefBadges = ['brief', 'waiting'];

function announceBriefMotion(words) {
  document.querySelector('[data-brief-motion-status]').textContent = words;
}

// A normal Brief read drives the final numbers. Roll only when it confirms
// exactly the count change explained by this action.
function confirmedBriefCounts(write, answer, observed) {
  if (answer.result !== 'changed') return { receipt: answer.matter };
  const now = new Date();
  const membership = (matter) => ({
    brief: Number(matter.state === 'open' || (matter.state === 'snoozed' && new Date(matter.snoozed_until) <= now)),
    waiting: Number(matter.state === 'waiting'),
  });
  const was = membership(write.before);
  const is = membership(answer.matter);
  const observation = observed?.matter.version >= answer.matter.version &&
    sameMatterDisposition(observed.matter, answer.matter) ? observed : null;
  const prepainted = prepaintedBriefCounts?.write === write ? prepaintedBriefCounts.counts : null;
  return { delta: Object.fromEntries(briefBadges.map((key) => [key, is[key] - was[key]])), observed: observation, prepainted,
    receipt: answer.matter };
}

function rollBriefCount(badge, old, value) {
  const width = Math.max(old.length, value.length);
  const was = old.padStart(width);
  const next = value.padStart(width);
  const accessible = el('span', { class: 'visually-hidden', text: value });
  const visual = el('span', { class: 'brief-count-roll', 'aria-hidden': 'true' });
  const direction = Number(value) > Number(old) ? -1 : 1;
  const timing = { duration: 150, easing: 'ease-out' };
  const finished = [];
  visual.append(...Array.from(next, (digit, index) => {
    const current = el('span', { class: 'brief-count-new', 'data-brief-digit': digit.trim() });
    if (digit === was[index]) return current;
    const former = el('span', { class: 'brief-count-old', 'data-brief-digit': was[index] });
    const slot = el('span', { class: 'brief-count-slot' }, former, current);
    finished.push(
      former.animate([{ transform: 'none' }, { transform: `translateY(${direction * 100}%)` }], timing).finished,
      current.animate([{ transform: `translateY(${direction * -100}%)` }, { transform: 'none' }], timing).finished,
    );
    return slot;
  }));
  badge.replaceChildren(accessible, visual);
  // Each roll owns its nodes. A newer count or sign-out can replace them
  // before the animations finish.
  void Promise.allSettled(finished).then(() => {
    if (badge.querySelector('.brief-count-roll') === visual) badge.textContent = value;
  });
}

function briefRefreshMatter(refresh) {
  return refresh?.receipt ?? refresh?.observation?.matter;
}

function rememberBriefMatterReads(answer) {
  // Only returned rows describe a matter. Absence from this list proves
  // nothing, even when the navigation shows a different total.
  for (const group of answer.groups) {
    for (const matter of group.matters) rememberMatterRead(matter);
  }
}

function drawBriefCounts(answer, confirmed, { deferEffects = false, alreadyPainted = false } = {}) {
  const { counts } = answer;
  rememberBriefMatterReads(answer);
  const anchor = briefRefreshMatter(confirmed);
  if (anchor && newerConflictingDisposition(matterReads.get(anchor.id), anchor)) {
    confirmed = null;
  }
  const badges = briefBadges.map((key) => {
    const badge = document.querySelector(`[data-nav-count="${key}"]`);
    return { key, badge, old: badge.textContent, value: String(counts[key]) };
  });
  if (confirmed?.observation) {
    confirmed.observation.counts = badges.map(({ key, old, value }) => ({ key, old, value }));
  }
  const delta = deferEffects ? null : confirmed?.delta;
  const matches = delta && badges.every(({ key, old, value }) => old !== '' && Number(value) - Number(old) === delta[key]);
  const changed = badges.filter(({ old, value }) => old !== value);
  // A late confirmation may explain the visible totals, but cannot put
  // back totals that another draw has replaced.
  if (alreadyPainted && changed.length) return;
  const prepainted = confirmed?.prepainted;
  if (changed.length) {
    const pending = allMatterAttempts()
      .filter((write) => write.attempted && !write.displaced && (write.phase === 'saving' || write.phase === 'uncertain'));
    // A routine route read can paint the final counts before its receipt.
    // Retain only the most recent change with one possible local owner.
    prepaintedBriefCounts = !deferEffects && !delta && pending.length === 1 ? {
      write: pending[0], counts: badges.map(({ key, old, value }) => ({ key, old, value })),
    } : null;
  }
  for (const { badge, old, value } of changed) {
    if (matches && badge.animate && briefMotion()) rollBriefCount(badge, old, value);
    else badge.textContent = value;
  }
  let announce = matches ? changed : [];
  const observed = confirmed?.observed;
  const earlier = delta && !changed.length && [observed?.counts, prepainted].find((paint) =>
    paint?.every(({ key, old, value }) => old !== '' && value === String(counts[key]) && Number(value) - Number(old) === delta[key]));
  if (earlier) {
    // The observation drew the numbers silently. Only the kept receipt can
    // announce them, and the already visible numbers need no roll.
    announce = earlier.filter(({ old, value }) => old !== value);
  }
  if (announce.length) {
    if (observed) observed.counts = null;
    announceBriefMotion(announce.map(({ key, value }) => `${key === 'brief' ? 'The Brief' : 'Waiting'} has ${value} ${value === '1' ? 'matter' : 'matters'}.`).join(' '));
  }
  return badges.map(({ key, old, value }) => ({ key, old, value }));
}

function briefCountsConfirmedByDetail(refresh, detail, expected = briefRefreshMatter(refresh)) {
  if (refresh?.delta && (detail?.result !== 'matter' || !expected || !reflectsMatter(detail.matter, expected))) {
    return { ...refresh, delta: null };
  }
  return refresh;
}

async function readBriefCounts(current, refresh, reply = call('brief_list'), detailReply = null) {
  let detail;
  const read = detailReply?.then((answer) => { detail = answer; });
  const answer = await reply;
  if (!current()) return;
  if (read) {
    const anchor = briefRefreshMatter(refresh);
    const row = answer.result === 'brief' ? answer.groups.flatMap((group) => group.matters).find((matter) => matter.id === anchor.id) : null;
    const silent = briefCountsConfirmedByDetail(refresh);
    // A returned row can paint early. The animation and announcement are
    // reserved for counts reconciled with the detail read.
    const painted = !detail && reflectsMatter(row, anchor) && !newerConflictingDisposition(matterReads.get(anchor.id), anchor);
    if (painted) {
      const paint = drawBriefCounts(answer, silent);
      if (refresh.delta && paint.some(({ old, value }) => old !== value)) refresh = { ...refresh, prepainted: paint };
    }
    await read;
    if (!current()) return;
    if (detail.result === 'matter' && row?.version > detail.matter.version && !olderObservation(row) && !olderDisposition(row) &&
        !currentMatterDetail(row)) {
      if (!painted) drawBriefCounts(answer, silent);
      // The list described a revision that the first detail read missed.
      void rerender(null, { stateRefresh: true, keepMatter: { id: row.id, version: row.version } });
      return;
    }
    if (detail.result === 'matter' && newerConflictingDisposition(detail.matter, anchor)) {
      // A missing row cannot tell us which disposition this count includes.
      if (!reflectsMatter(row, detail.matter)) return readBriefCounts(current, null);
      refresh = null;
    }
    refresh = briefCountsConfirmedByDetail(refresh, detail);
    if (painted && !refresh?.delta) return;
  }
  if (answer.result === 'brief') drawBriefCounts(answer, refresh);
}

// `token` is the number of the draw this belongs to, as for a matter: an
// answer that comes back after a newer draw began is let go.
async function renderBrief(token, current, counts, stateRefresh, { deferCountEffects, prepaintCounts, rowContinuation }) {
  const state = document.querySelector('[data-brief-state]');
  const retry = document.querySelector('[data-retry]');
  const show = view.show;
  const list = call('brief_list', show === 'brief' ? {} : { show });
  let rowsReady = false;
  const viewsRead = call('view_list').then((listed) => {
    if (!current()) return;
    view.views = listed.result === 'listed' ? listed.views : null;
    if (rowsReady) drawViews();
  });
  const settingsRead = call('settings_get').then((settings) => {
    if (!current()) return;
    view.picked = settings.result === 'settings' && Array.isArray(settings.settings?.lanes) ? settings.settings.lanes : [];
  });
  const eventsRead = call('event_list').then((events) => {
    if (!current()) return;
    view.calendar = waitingByMatter(events);
    if (rowsReady) updateBriefCalendar();
  });
  const issuesRead = call('github_issue_status').then((issues) => {
    if (!current()) return;
    view.github = new Map(issues.result === 'issue_status' ? issues.issues.map((issue) => [issue.matter, issue]) : []);
    if (rowsReady) updateBriefIssues();
  });
  // A confirmed state change can redraw from the winning Brief read and
  // the context already in use. The sibling reads update their own controls.
  if (!stateRefresh) await Promise.all([viewsRead, settingsRead, eventsRead, issuesRead]);
  const answer = await list;
  if (!current()) {
    return;
  }
  retry.hidden = true;
  document.querySelector('[data-brief-title]').textContent = { brief: 'The Brief', waiting: 'Waiting', history: 'Brief history' }[show];
  document.querySelector('[data-brief-history-back]').hidden = show !== 'history';
  if (answer.result !== 'brief') {
    view.brief = null;
    resetBriefSmsReview();
    state.textContent = 'The Brief could not be loaded.';
    state.hidden = false;
    retry.hidden = false;
    document.querySelector('[data-kinds]').hidden = true;
    document.querySelector('[data-brief-tools]').hidden = true;
    document.querySelector('[data-views-bar]').hidden = true;
    document.querySelector('[data-brief-actions]').hidden = true;
    drawMatterPending();
    return;
  }
  view.lanes = answer.lanes;
  view.fields = Array.isArray(answer.fields) ? answer.fields : [];
  let paint;
  if (deferCountEffects && !prepaintCounts) rememberBriefMatterReads(answer);
  else paint = drawBriefCounts(answer, counts, { deferEffects: prepaintCounts });
  // Done and Undo keep the source labels already in use while the status
  // bar refreshes. Its independent reads must not gate the row redraw.
  const freshness = renderFreshness(token);
  if (!stateRefresh) await freshness;
  if (!current()) {
    return;
  }
  view.brief = briefRows(answer, { now: new Date(), labels: view.labels, mailboxAddresses: view.mailboxAddresses,
    lineLabels: view.lineLabels, fields: view.fields, values: answer.values ?? {}, calendar: view.calendar, github: view.github });
  view.matters = new Map(answer.groups.flatMap((group) => group.matters).map((matter) => [matter.id, matter]));
  rowsReady = true;
  if (show === 'brief') startBriefSmsReview();
  if (pendingBriefBack?.origin === (location.hash || '#/')) pendingBriefBack.token = token;
  await drawBrief(stateRefresh ? current : null, rowContinuation);
  return { list: answer, prepainted: prepaintCounts && paint.some(({ old, value }) => old !== value) ? paint : null };
}

// Draws the rows already loaded, through the filter: on each load, and when
// the filter or the width of the screen changes.
function drawBrief(current = null, rowContinuation = null) {
  grid.drawing = drawBriefRows(current, rowContinuation);
  return grid.drawing;
}

async function drawBriefRows(current, rowContinuation) {
  const state = document.querySelector('[data-brief-state]');
  const kinds = document.querySelector('[data-kinds]');
  const tools = document.querySelector('[data-brief-tools]');
  if (view.brief === null || document.querySelector('[data-view="brief"]').hidden) {
    return;
  }
  // Only the latest draw writes the plain list: an earlier one that finishes
  // later, or one that finishes after signing out, writes nothing.
  grid.draws += 1;
  const mine = grid.draws;
  const restoreRow = current && preserveBriefRowFocus(current, rowContinuation);
  const total = KIND_ORDER.reduce((sum, kind) => sum + view.brief[kind].length, 0);
  const shown = Object.fromEntries(KIND_ORDER.map((kind) => [kind, filterRows(view.brief[kind], view.filter)]));
  const showing = KIND_ORDER.reduce((sum, kind) => sum + shown[kind].length, 0);
  tools.hidden = total === 0 && document.querySelector('[data-sms-pending-review]').hidden;
  kinds.hidden = showing === 0;
  if (total === 0) {
    state.textContent = view.show === 'history' ? 'No completed or dismissed matters.' : emptyLine(view.show === 'waiting');
  } else if (showing === 0) {
    state.textContent = 'No matter here holds those words.';
  }
  state.hidden = showing !== 0;
  drawViews();
  if (showing === 0) {
    document.querySelector('[data-filter-count]').textContent = filterLine(showing, total);
    drawMatterPending();
    finishBriefBack();
    restoreRow?.(true);
    restoreBriefSourceFocus();
    grid.doneFocus = grid.issueFocus = null;
    return;
  }
  const region = document.querySelector('[data-scroll="rows"]');
  const scrolled = region.scrollTop;
  const bodyScroll = document.body.scrollTop;
  const intent = briefScrollIntent;
  let first = true;
  for (const kind of KIND_ORDER) {
    const section = document.querySelector(`[data-kind-section="${kind}"]`);
    section.hidden = shown[kind].length === 0;
    section.setAttribute('data-first', first && shown[kind].length > 0 ? 'yes' : 'no');
    first = first && shown[kind].length === 0;
    section.querySelector('[data-kind-count]').textContent = String(shown[kind].length);
  }
  // The grid draws its rows again by taking them out and putting them back,
  // which for a moment leaves their region with nothing to scroll. Where the
  // region was scrolled to is put back once they are drawn, so a matter
  // opened or closed beside the grid leaves the rows where they were.
  const refitting = grid.fit !== null || grid.remake;
  const gridDrawn = await drawGrid(shown);
  if (mine !== grid.draws || view.brief === null) {
    restoreRow?.(false);
    return;
  }
  if (intent === briefScrollIntent) {
    if (region.scrollTop !== scrolled) region.scrollTop = scrolled;
    if (document.body.scrollTop !== bodyScroll) document.body.scrollTop = bodyScroll;
  }
  // The grid may have been made again, and other columns given way.
  const sourceInMatter = gridDrawn && grid.gave.includes('from') && KIND_ORDER.some((kind) => shown[kind].some((row) => row.source !== null));
  document.querySelector('[data-filter-count]').textContent = toolsLine(showing, total, gridDrawn ? gaveTitles() : [], sourceInMatter);
  for (const kind of KIND_ORDER) {
    document.querySelector(`[data-kind-section="${kind}"] [data-fallback]`).replaceChildren(...(gridDrawn ? [] : fallbackList(shown[kind])));
  }
  if (!gridDrawn) {
    state.textContent = 'The grid could not start. Each matter is listed below.';
    state.hidden = false;
  } else {
    // Drawing rows can add the page scrollbar before the grid is ready to
    // hear the resize observer. Fit once against the room the rows now have.
    fitGridToRoom();
  }
  drawMatterPending();
  const won = mine === grid.draws;
  if (won) finishBriefBack();
  restoreRow?.(won);
  if (won) {
    if (!current || current()) restoreBriefIssueFocus();
    restoreBriefSourceFocus({ refitting });
    restoreBriefDoneFocus();
  }
}

// How fresh the Brief is, in the status bar along the foot of the window:
// sorting's own numbers, asked for with `sort_status`, and the mailboxes, with
// `account_list`. Each item names its whole line on hover and opens it in
// full on a tap, where Held opens the held list and a running sort has its
// Stop.
async function renderFreshness(token) {
  const box = document.querySelector('[data-freshness]');
  const [status, listed, capture, linesList] = await Promise.all([call('sort_status'), call('account_list'), call('capture_status'), call('line_list')]);
  const whos = status.result !== 'status' ? [] : [...status.accounts.map((account) => account.last_complete_sort?.by), status.run?.by].filter((who) => typeof who === 'string');
  const agents = await agentNamesFor(whos, view.agents, loadAgents);
  if (!latest(token)) {
    return;
  }
  view.agents = agents;
  const mailboxes = listed.result === 'listed' ? listed.accounts : null;
  view.labels = new Map((mailboxes ?? []).map((mailbox) => [mailbox.id, mailbox.label]));
  view.mailboxAddresses = new Map((mailboxes ?? []).map((mailbox) => [mailbox.id, mailbox.address]));
  view.lineLabels = new Map((linesList.result === 'listed' && Array.isArray(linesList.lines) ? linesList.lines : []).map((one) => [one.id, one.label]));
  const allLabels = new Map([...view.lineLabels, ...view.labels]);
  const items = statusItems(status, mailboxes, view.agents, allLabels, capture, linesList);
  // The bar is on every view, and each view asks again. Items that say what
  // they said are left as they are, with any detail open over them: the bar
  // is a status region, and one drawn again is read out again.
  const said = JSON.stringify(items);
  if (said === statusShown.said) {
    return;
  }
  // A detail still open shows the item it was opened for, drawn again.
  const open = items.find((item) => item.key === statusShown.key);
  closeStatus();
  statusShown.said = said;
  box.replaceChildren(
    ...items.map((item) => {
      const dot = el('span', { class: 'status-dot', 'aria-hidden': 'true' });
      const attention = item.attention ? ' status-attention' : '';
      if (item.key === 'setup') {
        return el('span', { class: `status-item${attention}`, 'data-no-mailbox': '' }, dot, el('span', { text: item.name }), ' ', el('a', { class: 'fresh-link', href: '#/start', text: 'Set up' }));
      }
      const button = el(
        'button',
        { type: 'button', class: `status-item${attention}`, 'data-status-item': item.key, title: statusTitle(item), 'aria-expanded': 'false', popovertarget: 'status-detail', popovertargetaction: 'show' },
        dot,
        el('span', { class: 'status-name', text: item.name }),
        item.short === '' ? null : el('span', { class: 'status-short', text: item.short }),
      );
      button.addEventListener('click', () => openStatus(item, button));
      return button;
    }),
  );
  if (open !== undefined) {
    openStatus(open, box.querySelector(`[data-status-item="${open.key}"]`));
  }
}

// The item whose lines the detail over the status bar shows, if it is open,
// and what the bar's items say now, so they are drawn again only when that
// changes.
const statusShown = { key: null, said: null };

// What the bar says where no one is signed in: at the walk's first step, and
// when a session ends. It asks the install nothing.
const SIGNED_OUT_STATUS = 'Not signed in';

function drawSignedOut() {
  statusShown.said = null;
  document.querySelector('[data-freshness]').replaceChildren(
    el('span', { class: 'status-item', 'data-signed-out': '' }, el('span', { class: 'status-dot', 'aria-hidden': 'true' }), el('span', { text: SIGNED_OUT_STATUS })),
  );
}

// One line of an item in full, as the detail over the status bar shows it.
function freshnessRow(line) {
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
}

// A tap on an item opens its lines in full over the bar, in place of any
// other item's. A tap elsewhere, or Escape, closes them, as for any popover.
function openStatus(item, button) {
  for (const other of document.querySelectorAll('[data-status-item]')) {
    other.setAttribute('aria-expanded', 'false');
  }
  statusShown.key = item.key;
  const rows = item.lines.map(freshnessRow);
  if (item.key.startsWith('capture:')) {
    rows.push(el('p', { class: 'fresh fresh-capture-link' }, el('a', { class: 'fresh-link', href: '#/settings?part=capture', text: 'Open Capture in Settings' })));
  }
  document.querySelector('[data-status-detail]').replaceChildren(...rows);
  button.setAttribute('aria-expanded', 'true');
  try {
    document.getElementById('status-detail').showPopover();
  } catch {
    // It was open already, and now shows this item.
  }
}

function closeStatus() {
  statusShown.key = null;
  for (const button of document.querySelectorAll('[data-status-item]')) {
    button.setAttribute('aria-expanded', 'false');
  }
  document.querySelector('[data-status-detail]').replaceChildren();
  try {
    document.getElementById('status-detail').hidePopover();
  } catch {
    // It was not open.
  }
}

async function stopRun(run) {
  const answer = await change('sort_stop', { run });
  if (endedAnswer(answer)) {
    return;
  }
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

async function renderHeld(token) {
  const state = document.querySelector('[data-held-state]');
  const list = document.querySelector('[data-held]');
  const listed = await call('held_list');
  if (!latest(token)) {
    return;
  }
  if (listed.result !== 'listed') {
    state.textContent = 'The held list could not be loaded.';
    state.hidden = false;
    list.replaceChildren(el('button', { type: 'button', class: 'button', text: 'Try again', onclick: () => void rerender() }));
    return;
  }
  const agents = await agentNamesFor(listed.held.map((message) => message.held_by), view.agents, loadAgents);
  if (!latest(token)) {
    return;
  }
  view.agents = agents;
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
            if (endedAnswer(answer)) {
              return;
            }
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
//
// `fieldVersion` is given for one of the person's fields: the field's version
// on this draw. A draft keeps the version of the field it was chosen against,
// whatever redraws it, until the person chooses again.
function editable({ label, shown, control, save, empty, key, matter, version, fieldVersion, editing, shownAs = {} }) {
  const value = el('p', { ...shownAs, class: shown === '' ? 'field-value muted' : 'field-value', text: shown === '' ? empty : shown });
  const row = el('div', { class: 'field', 'data-editor-for': matter.id, 'data-editor-draft-version': version });
  // A new draft can start while the old detail is still shown. Only a
  // proven adjacent change here advances the version it begins on.
  const draftVersion = () => Number(row.getAttribute('data-editor-draft-version'));
  const session = drawn.session;
  const edit = el('button', { type: 'button', class: 'button button-quiet field-button', 'aria-label': `Edit ${label.toLowerCase()}`, 'data-edit-key': key, text: 'Edit' });
  // One row: the label, the value, and Edit at the right.
  row.append(el('span', { class: 'field-label', text: label }), value, edit);
  const open = (draft) => {
    const form = el('form', { class: 'field-edit', 'data-draft-key': key });
    const field = control();
    field.setAttribute('aria-label', label);
    if (draft !== undefined) {
      field.value = draft.value;
    }
    // Each note that holds is said, the matter's and the field's both, so a
    // change of the field is never hidden behind a change of the matter.
    const notes = [draftNote(draft, version), fieldNote(draft, fieldVersion)].filter((one) => one !== null);
    const feedback = draft?.refusal ? el('p', { class: 'field-note', role: 'status', 'data-field-feedback': '' }) : null;
    if (feedback) say(feedback, draft.refusal);
    const cancel = el('button', { type: 'button', class: 'button', text: 'Cancel' });
    const submit = el('button', { type: 'submit', class: 'button button-main', 'data-matter-save': '', disabled: draft?.saving === true, text: draft?.saving === true ? 'Saving…' : 'Save' });
    registerMatterAction(submit, matter);
    const messages = notes.map((note) => el('p', { class: 'field-note', role: 'status', text: note }));
    const multiline = field.matches('textarea');
    if (feedback) {
      if (multiline) messages.unshift(feedback);
      else messages.push(feedback);
    }
    // In a short view the textarea's messages can scroll together.
    const messageBox = messages.length && multiline
      ? el('div', { class: 'field-messages', role: 'region', 'aria-label': `${label} editor messages` }, ...messages)
      : null;
    form.append(...(messageBox ? [messageBox] : messages), field, el('div', { class: 'field-actions' }, submit, cancel));
    const clearRefusal = (chosen) => {
      delete chosen.refusal;
      feedback?.remove();
      if (messageBox && !messageBox.querySelector('.field-note')) messageBox.remove();
    };
    field.addEventListener('input', () => {
      if (session !== drawn.session) return;
      keepDraft(view.drafts, key, field.value, draftVersion());
      const chosen = view.drafts.get(key);
      if (fieldVersion !== undefined) {
        // Chosen now, against the field as this draw shows it.
        chosen.fieldVersion = fieldVersion;
        delete chosen.conflict;
      }
    });
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      if (session !== drawn.session) return;
      keepDraft(view.drafts, key, field.value, draftVersion());
      const draft = view.drafts.get(key);
      // Wait for the owned disposition's detail redraw. A stale Save never
      // sends or queues, even if Enter submits the form directly. A save
      // already on its way still owns this draft until its answer arrives.
      if (olderDisposition(matter) || draft.saving === true) return;
      if (fieldVersion !== undefined && draft.fieldVersion === undefined) {
        draft.fieldVersion = fieldVersion;
      }
      // Saved from a control that shows the conflict, with the field at the
      // version the refusal gave: the person confirms the choice against it.
      if (draft.conflict !== undefined && draft.conflict === fieldVersion) {
        draft.fieldVersion = fieldVersion;
        delete draft.conflict;
      }
      clearRefusal(draft);
      draft.saving = true;
      submit.disabled = true;
      submit.textContent = 'Saving…';
      void save(field.value, { draft, value: field.value });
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
  edit.addEventListener('click', () => {
    const field = open(undefined);
    keepDraft(view.drafts, key, field.value, draftVersion());
    if (field.matches('textarea')) fitNotesEditor();
    field.focus();
  });
  const kept = view.drafts.get(key);
  if (kept !== undefined || editing) {
    open(kept);
  }
  return row;
}

const drawnMatterDetails = new WeakMap();

function currentMatterDetail(matter, box = document.querySelector(screenIs(MATTER_BESIDE) ? '[data-panel-matter]' : '[data-matter]')) {
  if (readRoute().path !== `/matter/${matter.id}`) return false;
  const detail = drawnMatterDetails.get(box);
  return box.getAttribute('data-shows') === matter.id && detail?.route === location.hash && detail.version >= matter.version;
}

// A matter, drawn into `box` with its state line `state`: its own page on a
// narrow screen, or the details beside the grid on a wide one. Both are this
// one function, so they show the same matter with the same controls.
//
// `token` is the number of the draw this belongs to. What it loads is drawn
// only while that draw is still the latest, so an answer that comes back after
// another matter was selected, or after signing out, is let go.
async function renderMatter(id, params, box, state, token, stateRefresh, keepMatter, reply) {
  const route = location.hash;
  const atSummary = params.get('at') === 'summary';
  if (atSummary && recoveryInspection?.route !== route) {
    recoveryInspection = { matter: id, control: document.activeElement, changes: briefFocusIntent, intent: briefScrollIntent, route, ready: false };
  }
  const got = await (reply ?? call('matter_get', { matter: id }));
  if (!latest(token) || route !== location.hash) {
    return;
  }
  if (got.result !== 'matter' || got.matter.id !== id) {
    if (got.result === 'unavailable' && keepMatter && keepMatter.id !== id &&
        box.getAttribute('data-shows') === id && drawnMatterDetails.get(box)?.route === route) return;
    drawnMatterDetails.delete(box);
    say(state, got.result === 'unknown_matter' ? got : { result: '', description: 'The matter could not be loaded.' });
    closeMore();
    box.replaceChildren(el('button', { type: 'button', class: 'button', text: 'Try again', onclick: () => void rerender() }));
    box.setAttribute('data-shows', id);
    drawMatterPending();
    return;
  }
  const { matter } = got;
  if (olderDisposition(matter) || olderObservation(matter)) return;
  rememberMatterRead(matter);
  const atMessages = params.get('at') === 'messages';
  const enterMessages = atMessages && (box.getAttribute('data-shows') !== id || box.getAttribute('data-at') !== 'messages');
  const enterSummary = atSummary && (box.getAttribute('data-shows') !== id || box.getAttribute('data-at') !== 'summary');
  // An event proposal opened on the matter takes the matter's place, with
  // Back to matter above it.
  const proposal = calendarOpened(params);
  if (proposal !== null) {
    drawnMatterDetails.delete(box);
    closeMore();
    state.hidden = true;
    const back = fromList(`#/matter/${matter.id}`, briefListMode(params));
    await calendarOnMatterView.page(box, { matter, proposal, back });
    drawMatterPending();
    return;
  }
  // Preserve unrelated current detail and detail already drawn from a
  // matching observation. A newer read still replaces either one.
  if (keepMatter && (keepMatter.id !== id || keepMatter.version === matter.version) && currentMatterDetail(matter, box)) return;
  // A message no longer on the matter, or now gone, keeps nothing of a Source check.
  const checkable = new Set(got.messages.filter((message) => message.reachable !== 'gone').map((message) => message.link));
  for (const link of [...sources.states.keys()]) {
    if (!checkable.has(link)) {
      sources.states.delete(link);
    }
  }
  const [agents, others, people] = await Promise.all([
    agentNamesFor(got.history.map((line) => line.who), view.agents, loadAgents),
    otherMatters(matter.id),
    Promise.all(got.people.map(async (link) => ({ ...link, found: await call('person_get', { person: link.person }) }))),
    viewProof === null && got.messages.some((message) => ['text', 'call'].includes(message.reply_channel)) ? call('whoami') : null,
  ]);
  if (!latest(token) || route !== location.hash || olderDisposition(matter) || olderObservation(matter)) {
    return;
  }
  view.agents = agents;

  const draftKey = (field) => `${matter.id}:${field}`;
  // Read focus after the asynchronous loads, just before replacing this
  // matter. The person may have moved from More while the draw was pending.
  const active = document.activeElement;
  const sameMatter = box.getAttribute('data-shows') === id;
  const shortNotes = sameMatter && keepMatter?.id === id ? keepMatter.shortNotes : null;
  const keepNotes = shortNotes && shortNotes.session === drawn.session && followsMatterNotice(shortNotes.focus) &&
    window.innerWidth === shortNotes.width && window.innerHeight === shortNotes.height &&
    briefScrollRoom().owner.scrollTop === shortNotes.scroll;
  const sameDetail = sameMatter && active?.closest('[data-panel-matter], [data-matter]') === box;
  const form = sameDetail ? active.closest('[data-draft-key]') : null;
  const formKey = form?.getAttribute('data-draft-key');
  const editKey = sameDetail ? active.getAttribute('data-edit-key') : null;
  const closingMore = sameMatter && stateRefresh && active?.closest('[id="more"]')?.matches(':popover-open');
  let actionFocus = sameDetail && stateRefresh ? active.closest('[data-more-anchor], .brief-done, [data-reopen]') : null;
  if (closingMore) {
    // Closing More sends focus back to its anchor, which this draw replaces.
    actionFocus = box.querySelector('[data-more-anchor="on"]');
  }
  const controlIndex = form ? [...form.elements].indexOf(active) : -1;
  const editorTop = form ? active.scrollTop : null;
  const selection = form && typeof active.selectionStart === 'number'
    ? [active.selectionStart, active.selectionEnd, active.selectionDirection] : null;
  // Notes can redraw while Cancel, Undo or another control has focus.
  const notesSelector = `[data-draft-key="${draftKey('notes')}"] textarea`;
  const restingNotes = sameMatter ? box.querySelector(notesSelector) : null;
  const notesPosition = restingNotes !== active && typeof restingNotes?.selectionStart === 'number'
    ? { range: [restingNotes.selectionStart, restingNotes.selectionEnd, restingNotes.selectionDirection], top: restingNotes.scrollTop }
    : null;
  const editField = (field) => editable({ ...field, matter, editing: stateRefresh && formKey === field.key });

  function fieldEditAttempts() {
    const attempts = matterAttempts(matter.id).filter((write) =>
      (savingMatterWrite(write) || matterRecovery(write.phase)) && (write.attempted || write.action === 'Undo'));
    const undo = noticeUndoes(matter.id) ? notice.matterUndo : null;
    if (undo && !attempts.includes(undo)) attempts.push(undo);
    return attempts.filter((write) =>
      write.session === drawn.session && !write.displaced && !olderDisposition(write.before) &&
      matter.version >= write.before.version &&
      (sameMatterDisposition(matter, write.before) || sameDisposition(matter, write.input)));
  }

  function rememberMatterEdit(writing, answer) {
    if (answer.result !== 'changed' || answer.matter.id !== matter.id) return;
    // Both edit operations check the version sent by the form. Credit only
    // the exact transition while the same attempt still owns the evidence.
    if (!olderObservation(answer.matter) && !olderDisposition(answer.matter) &&
        answer.matter.version === matter.version + 1 && sameMatterDisposition(answer.matter, matter)) {
      for (const write of fieldEditAttempts()) {
        if (writing.includes(write)) write.editRevisions.add(matter.version);
      }
    }
    rememberMatterRead(answer.matter);
  }

  // Saves one field, and shows the matter as it now is. `sent` is the draft
  // the save was sent from and what it held then; a draft has one save on its
  // way at a time. What was typed is let go only when the save was made from
  // that very draft and nothing more was typed while it was on its way. If
  // the matter changed first, the page is shown as it is now with what was
  // typed still in its control.
  async function save(field, value, sent) {
    const writing = fieldEditAttempts();
    const answer = await change('matter_edit', { matter: matter.id, version: matter.version, [field]: value });
    rememberMatterEdit(writing, answer);
    return saved(draftKey(field), sent, answer);
  }

  // A value of one of the person's fields, on the same rule as a field of the matter's own.
  async function saveValue(field, value, sent) {
    const writing = fieldEditAttempts();
    const answer = await change('matter_field_set', { matter: matter.id, version: matter.version, field: field.id, field_version: sent.draft.fieldVersion ?? field.version, value });
    rememberMatterEdit(writing, answer);
    // Refused because the field changed: kept on the draft, so whichever box
    // draws the matter next says so, and saving needs the person to confirm.
    if (answer.result === 'changed_since' && answer.field !== undefined && view.drafts.get(draftKey(fieldKey(field))) === sent.draft) {
      sent.draft.conflict = answer.field.version;
    }
    return saved(draftKey(fieldKey(field)), sent, answer);
  }

  async function saved(key, sent, answer) {
    sent.draft.saving = false;
    if (endedAnswer(answer)) {
      return;
    }
    if (answer.result === 'changed_since') {
      if (box.getAttribute('data-shows') === matter.id && view.drafts.get(key) === sent.draft) {
        const description = answer.field === undefined ? 'Someone changed this matter first. What you typed is kept.' : `Someone changed the field "${answer.field.name}" first. What you chose is kept.`;
        if (document.querySelector('[data-notice]').hidden) showNotice(description);
        else sent.draft.refusal = { description };
      }
    } else if (answer.result !== 'changed' && answer.result !== 'already_so') {
      // A refusal that changed nothing belongs only to the editor that sent it.
      // An unconfirmed write can still have landed and needs a fresh read.
      if (view.drafts.get(key) !== sent.draft && answer.result !== 'unavailable') return;
      if (view.drafts.get(key) === sent.draft) {
        const description = answer.result === 'unavailable'
          ? key === draftKey('notes') ? 'The last save is unconfirmed.' : 'The previous save could not be confirmed.'
          : ['The previous save was refused.', answer.description].filter(Boolean).join(' ');
        sent.draft.refusal = { result: answer.result, description };
      }
    } else {
      settleDraft(view.drafts, key, sent, answer.result, answer.matter.version);
      if (answer.result === 'changed') {
        rebaseDrafts(view.drafts, matter.id, matter.version, answer.matter.version);
      }
    }
    await rerender();
  }

  async function reopenMatter() {
    if (reopenSaving(matter.id)) return;
    const input = { matter: matter.id, to: 'open', ...(restoring ? { version: matter.version } : {}) };
    await otherMatterChange(matter, input, box.closest('[data-scroll]'));
  }

  const later = MAIN_ACTION_LATER[params.get('from') ?? ''];
  const shown = pageState(matter, new Date());
  const more = shown.main === 'reopen' ? null : el('button', { type: 'button', class: 'button button-icon', 'aria-label': 'More for this matter', 'aria-haspopup': 'true', 'data-more-anchor': 'off' }, icon('more'));
  more?.addEventListener('click', () => openMore(matter, more));
  if (more) registerMatterAction(more, matter);
  const restoring = briefListMode(params) === 'history';
  const reopen = shown.main === 'reopen' ? el('button', { type: 'button', class: 'button', 'data-reopen': '', 'data-reopen-for': matter.id,
    ...(restoring ? { 'data-restore': '' } : {}), 'aria-label': restoring ? 'Restore' : 'Reopen', onclick: () => void reopenMatter() }) : null;
  if (reopen) registerMatterAction(reopen, matter);
  const stateRow = el(
    'div',
    { class: 'state-row' },
    el('span', { class: `badge badge-${shown.kind}`, text: shown.badge }),
    // Done here is the Brief's own Done, with its notice and Undo.
    reopen ?? doneButton(matter),
    more,
  );

  const title = editField({
    label: 'Title',
    key: draftKey('title'),
    version: matter.version,
    shown: matter.title,
    empty: '',
    control: () => el('input', { type: 'text', value: matter.title, maxlength: 200, required: true }),
    save: (value, sent) => save('title', value.trim(), sent),
    shownAs: { role: 'heading', 'aria-level': '1' },
  });
  title.classList.add('field-title');

  const kind = editField({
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
    save: (value, sent) => save('kind', value, sent),
  });
  const lane = editField({
    label: 'Lane',
    key: draftKey('lane'),
    version: matter.version,
    shown: laneName(matter.lane),
    empty: '',
    control: () => {
      // One list of lanes, made anew each time the control opens: the ones
      // the person picked first, then the others in use.
      document.getElementById('lanes-in-use')?.remove();
      document.body.append(el('datalist', { id: 'lanes-in-use' }, ...laneChoices(view.picked, view.lanes).map((name) => el('option', { value: laneName(name) }))));
      return el('input', { type: 'text', value: laneName(matter.lane), list: 'lanes-in-use', maxlength: 40, required: true, autocomplete: 'off' });
    },
    save: (value, sent) => save('lane', laneOf(value), sent),
  });
  const due = editField({
    label: 'Due',
    key: draftKey('due'),
    version: matter.version,
    shown: matter.due === null ? '' : dayName(matter.due),
    empty: 'No due date',
    control: () => dateControl(matter.due ?? ''),
    save: (value, sent) => save('due', value, sent),
  });
  const notes = editField({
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
    save: (value, sent) => save('notes', value.trim(), sent),
  });

  // The project the matter is on, which projects.js draws once the page is up.
  const projectBox = el('div', { 'data-matter-project': true });
  const calendarBox = el('section', { class: 'part cal-part', 'aria-labelledby': 'calendar-title', 'data-matter-calendar': true, hidden: true });

  // The person's own fields, one row each, edited in place like the others.
  const values = got.values !== null && typeof got.values === 'object' ? got.values : {};
  const own = (Array.isArray(got.fields) ? got.fields : []).map((field) =>
    editField({
      label: field.name,
      key: draftKey(fieldKey(field)),
      version: matter.version,
      fieldVersion: field.version,
      shown: fieldWords(field, values[field.id] ?? ''),
      empty: 'Not set',
      control: () => fieldControl(field, values[field.id] ?? ''),
      save: (value, sent) => saveValue(field, value.trim(), sent),
    }),
  );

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
                  if (endedAnswer(answer)) {
                    return;
                  }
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
              if (endedAnswer(answer)) {
                return;
              }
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
        message.call === undefined ? null : el('p', { class: 'muted message-call-direction', text: `Call · ${callDirection(message.call.direction)}` }),
        message.quote === '' ? null : el('blockquote', { text: message.quote }),
        messageSource(message, matter),
        message.can_reply_mail === true ? mailReplyButton(message, matter) : null,
        message.reply_channel === 'text' ? smsReplyControl({ origin: 'brief_text', matter: matter.id, message: message.message })
          : message.reply_channel === 'call' ? smsReplyControl({ origin: 'call', matter: matter.id, call: message.message }) : null,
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
          if (endedAnswer(answer)) {
            return;
          }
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
    calendarBox,
    el('section', { class: 'part fields', 'aria-label': 'Details' }, kind, lane, due, notes, projectBox, ...own),
    el('section', { class: 'part', 'aria-labelledby': 'with' }, el('h2', { id: 'with', text: 'With' }), people.length === 0 ? el('p', { class: 'muted', text: 'No one is on this matter yet.' }) : whoList),
    el('section', { class: 'part', id: 'messages', 'aria-labelledby': 'messages-title' }, el('h2', { id: 'messages-title', tabindex: '-1', text: 'Messages' }), got.messages.length === 0 ? el('p', { class: 'muted', text: 'No messages are behind this matter now.' }) : messages),
    el('section', { class: 'part', 'aria-labelledby': 'history-title' }, el('h2', { id: 'history-title', text: 'History' }), history),
  ];
  const scroll = formKey || editKey || actionFocus
    ? [box.closest('[data-scroll]'), document.scrollingElement].filter(Boolean).map((node) => [node, node.scrollTop])
    : [];
  closeMore();
  for (const animation of box.getAnimations?.() ?? []) animation.cancel();
  box.replaceChildren(...parts.filter((part) => part !== null));
  box.setAttribute('data-shows', matter.id);
  drawnMatterDetails.set(box, { version: matter.version, route: location.hash });
  box.setAttribute('data-at', atSummary ? 'summary' : atMessages ? 'messages' : '');
  state.hidden = true;
  drawMatterPending();
  void projectOnMatter.draw(projectBox, matter.id);
  const returning = matterLinkEntry;
  void calendarOnMatterView.summary(calendarBox, matter.id).then((link) => restoreMatterLink(returning, link));
  const focused = document.activeElement;
  if (enterSummary && followsMatterNotice(recoveryInspection)) {
    recoveryInspection.ready = true;
    if (focused?.closest('[data-recovery-request]')) {
      recoveryAction = { control: focused, intent: briefScrollIntent, route };
    }
  }
  if (atSummary) fitRecoveryRoom();
  const restoredCallSource = restoreMatterCallSource(box, route);
  if (!restoredCallSource && enterMessages) {
    box.querySelector('[id="messages-title"]').focus({ preventScroll: true });
    box.querySelector('[id="messages"]').scrollIntoView();
  } else if (!restoredCallSource && (!focused || focused === document.body || (closingMore && focused === active))) {
    let control = formKey ? box.querySelector(`[data-draft-key="${formKey}"]`)?.elements[controlIndex]
      : editKey ? box.querySelector(`[data-edit-key="${editKey}"]`) : null;
    if (actionFocus) {
      if (actionFocus.hasAttribute('data-more-anchor')) control = box.querySelector('[data-more-anchor]');
      control ??= box.querySelector('.brief-done') ?? box.querySelector('[data-reopen]');
    }
    if (visibleControl(control)) {
      control.focus({ preventScroll: true });
      if (selection) control.setSelectionRange?.(...selection);
      if (editorTop != null) control.scrollTop = editorTop;
      for (const [node, top] of scroll) node.scrollTop = top;
    }
  }
  if (notesPosition) {
    const nextNotes = box.querySelector(notesSelector);
    if (nextNotes) {
      nextNotes.setSelectionRange(...notesPosition.range);
      nextNotes.scrollTop = notesPosition.top;
    }
  }
  fitNotesEditor();
  if (keepNotes) keepNotesInView(box, shortNotes);
  if (briefEntry?.href === location.hash && !briefEntry.entered) {
    briefEntry.entered = true;
    if (briefMotion()) {
      const beside = !document.querySelector('[data-panel]').hidden;
      const direction = document.dir === 'rtl' ? -1 : 1;
      const start = beside ? { opacity: .8, transform: `translateX(${direction * 8}px)` } : { opacity: .72 };
      const finish = beside ? { opacity: 1, transform: 'none' } : { opacity: 1 };
      box.animate?.([start, finish], { duration: beside ? 180 : 130, easing: 'ease-out' });
    }
  }
}

// A control for a date, holding `value`. A browser's date control holds a day
// from the year 1 only, and is empty given any other, so a due date a matter
// has always taken that it cannot hold, one in the year 0, is held as written
// in a text control instead: a Save never sends it away empty.
function dateControl(value) {
  const day = el('input', { type: 'date', value });
  return day.value === value ? day : el('input', { type: 'text', value, maxlength: 10, autocomplete: 'off' });
}

// The control for a value of one of the person's fields: words, a number, a
// date, or one of its choices, with Not set to clear it.
function fieldControl(field, value) {
  if (field.type === 'choice') {
    return el('select', {}, el('option', { value: '', selected: value === '', text: 'Not set' }), ...field.choices.map((choice) => el('option', { value: choice.id, selected: choice.id === value, text: choice.name })));
  }
  if (field.type === 'number') {
    return el('input', { type: 'number', step: 'any', value });
  }
  if (field.type === 'date') {
    return el('input', { type: 'date', value });
  }
  return el('input', { type: 'text', maxlength: 200, value });
}

function retireSmsMount() {
  if (smsMount === null) return;
  const previous = smsMount;
  smsMount = null;
  previous.editor?.destroy();
  previous.restore(false);
}

function smsReplyControl(input) {
  const proof = viewProof;
  const session = drawn.session;
  const route = location.hash;
  if (!hostedSms || proof === null) return null;
  const source = replySource(input);
  const host = el('div', { class: 'sms-reply' });
  const button = el('button', { type: 'button', class: 'button button-quiet', text: 'Reply by text' });
  const result = el('div', { role: 'status' });
  const slot = el('div');
  host.append(button, result, slot);
  const sameSession = () => hostedSms && proof === viewProof && session === drawn.session;
  const current = () => sameSession() && route === location.hash && host.isConnected;
  const scoped = async (operation, data, live, write = false) => {
    if (smsConcealed || !live()) return SESSION_ENDED;
    const visibility = smsVisibility;
    const answer = await send(operation, data, undefined, proof);
    if (!sameSession()) return SESSION_ENDED;
    return write || (live() && visibility === smsVisibility) ? answer : SESSION_ENDED;
  };
  button.addEventListener('click', async () => {
    if (button.disabled || smsConcealed || !current()) return;
    button.disabled = true;
    try {
      const generation = briefSmsRouteGeneration;
      const visibility = smsVisibility;
      const opening = () => current() && generation === briefSmsRouteGeneration && visibility === smsVisibility && !smsConcealed;
      const owner = await call('whoami');
      if (!opening() || owner.result !== 'you') return;
      const preview = await scoped('text_send_preview', source, opening);
      if (!opening()) return;
      if (!['eligible', 'no_line'].includes(preview.result)) {
        result.textContent = preview.description;
        return;
      }
      const draft = await scoped('text_draft_get', { key: preview.key }, opening);
      if (!opening()) return;
      result.textContent = preview.result === 'no_line' ? preview.description : '';
      retireSmsMount();
      const opened = { route, editor: null, restore: (focus) => {
        button.hidden = false;
        if (focus && current()) button.focus();
      } };
      smsMount = opened;
      button.hidden = true;
      const live = () => smsMount === opened && current() && generation === briefSmsRouteGeneration;
      opened.live = live;
      opened.editor = mountSmsComposer(slot, {
        source, preview, draft, unresolved: smsPending, isCurrent: live, canAct: () => !smsConcealed,
        async call(operation, data) {
          const trackedWrite = ['text_send', 'text_action_decide', 'text_send_cancel'].includes(operation);
          const answer = await scoped(operation, data, live, trackedWrite);
          const recoveredProposal = operation === 'text_send_resolve' && data.approval === 'text_action_decide' &&
            answer.result === 'resolved' && answer.outcome === 'approved';
          if ((operation === 'text_action_decide' || recoveredProposal) && sameSession()) {
            const scope = briefSmsScope();
            if (scope) void readBriefSmsProposals(scope);
          }
          return answer;
        },
        openOriginal(target) {
          if (smsConcealed || !live()) return;
          const destination = target.kind === 'conversation'
            ? textsHref({ view: texts.mode, openLine: target.line, thread: target.thread, message: target.message })
            : target.kind === 'call' ? `#/calls/${target.call}` : `#/matter/${target.matter}?at=messages`;
          retireSmsMount();
          if (destination === location.hash) button.focus();
          else location.hash = destination;
        },
        onClose() {
          if (smsMount === opened) smsMount = null;
          opened.restore(true);
        },
      });
      opened.editor.focus();
    } finally {
      button.disabled = false;
    }
  });
  return host;
}

const BRIEF_SMS_REFRESH_MS = 30_000;
let briefSmsRead = null;
let briefSmsTimer;
let briefSmsDialog = null;
let briefSmsActions = null;
let briefSmsRoute = null;
let briefSmsRouteGeneration = 0;

function briefSmsHere() {
  const { path, params } = readRoute();
  return briefListMode(params) === 'brief' && viewsFor(path, screenIs(MATTER_BESIDE)).brief;
}

function paintBriefSmsCount(count) {
  const button = document.querySelector('[data-sms-pending-review]');
  button.hidden = count === 0;
  const label = `Pending review (${count})`;
  if (count > 0 && button.textContent !== label) button.textContent = label;
  if (view.brief !== null) {
    const tools = document.querySelector('[data-brief-tools]');
    tools.hidden = count === 0 && !KIND_ORDER.some((kind) => view.brief[kind].length > 0);
  }
}

function closeBriefSmsReview(review, restore) {
  if (briefSmsDialog !== review) return;
  briefSmsDialog = null;
  review.detail.abort();
  if (review.dialog.open) review.dialog.close();
  review.dialog.remove();
  if (restore && review.current()) {
    const target = [review.button, document.querySelector('[data-filter]'), document.querySelector('[data-brief-title]')]
      .find((node) => node?.isConnected && !node.disabled && visibleControl(node));
    target?.focus({ preventScroll: true });
  }
}

function resetBriefSmsReview() {
  clearInterval(briefSmsTimer);
  briefSmsTimer = undefined;
  briefSmsRead?.abort();
  briefSmsRead = null;
  briefSmsActions = null;
  if (briefSmsDialog) closeBriefSmsReview(briefSmsDialog, false);
  paintBriefSmsCount(0);
}

function briefSmsScope() {
  const visible = () => hostedSms && !smsConcealed && document.visibilityState !== 'hidden' && briefSmsHere() && view.brief !== null;
  if (viewProof === null || !visible()) return null;
  const proof = viewProof;
  const session = drawn.session;
  const route = location.hash;
  const generation = briefSmsRouteGeneration;
  const visibility = smsVisibility;
  const current = () => proof === viewProof && session === drawn.session && route === location.hash &&
    generation === briefSmsRouteGeneration && visibility === smsVisibility && visible();
  return { current, read: (operation, input = {}, signal) => send(operation, input, signal, proof) };
}

async function readBriefSmsProposals(scope) {
  if (!scope.current() || briefSmsRead !== null) return;
  const read = new AbortController();
  briefSmsRead = read;
  const answer = await scope.read('text_action_list', {}, read.signal);
  if (read !== briefSmsRead || !scope.current()) return;
  briefSmsRead = null;
  if (answer?.result !== 'listed' || !Array.isArray(answer.actions)) {
    briefSmsDialog?.renderList?.(null);
    return;
  }
  briefSmsActions = answer.actions;
  paintBriefSmsCount(briefSmsActions.length);
  briefSmsDialog?.renderList?.(briefSmsActions);
}

function startBriefSmsReview() {
  if (briefSmsTimer !== undefined) return;
  const scope = briefSmsScope();
  if (!scope) return;
  briefSmsTimer = setInterval(() => void readBriefSmsProposals(scope), BRIEF_SMS_REFRESH_MS);
  void readBriefSmsProposals(scope);
}

async function openBriefSmsReview(button) {
  const scope = briefSmsScope();
  if (!scope || button.hidden || briefSmsDialog) return;
  const content = el('div', { class: 'sms-composer-actions' });
  const status = el('p', { class: 'field-value', role: 'status', text: 'Loading proposed texts…' });
  const close = el('button', { type: 'button', class: 'button', text: 'Close', autofocus: true });
  const dialog = el('dialog', { class: 'agent-dialog', 'aria-labelledby': 'sms-pending-heading', 'data-sms-pending-dialog': true },
    el('h3', { id: 'sms-pending-heading', text: 'Pending review' }), status, content,
    el('div', { class: 'agent-dialog-actions' }, close));
  const detail = new AbortController();
  const review = { current: scope.current, dialog, button, detail, renderList: null };
  const current = () => briefSmsDialog === review && scope.current();
  const dismiss = () => closeBriefSmsReview(review, true);
  briefSmsDialog = review;
  close.addEventListener('click', dismiss);
  dialog.addEventListener('cancel', (event) => {
    event.preventDefault();
    dismiss();
  });
  dialog.addEventListener('close', dismiss);
  document.body.append(dialog);
  dialog.showModal();

  const addButton = (where, label, handler) => {
    const item = el('button', { type: 'button', class: 'button button-quiet', text: label, onclick: () => {
      if (current() && !item.disabled && where.contains(item)) return handler(item);
    } });
    where.append(item);
  };
  let detailRead = 0;
  const drawList = () => {
    detailRead += 1;
    close.focus({ preventScroll: true });
    content.replaceChildren();
    status.textContent = 'Loading proposed texts…';
    let displayedList;
    review.renderList = (actions) => {
      if (!current()) return;
      if (actions === null) {
        if (displayedList === undefined) status.textContent = 'Proposed texts could not be loaded.';
        return;
      }
      const list = JSON.stringify(actions);
      if (list === displayedList) return;
      displayedList = list;
      if (content.contains(document.activeElement)) close.focus({ preventScroll: true });
      content.replaceChildren();
      status.textContent = '';
      drawSmsProposalList(content, actions, addButton, readAction);
    };
    review.renderList(briefSmsActions);
  };
  const readAction = async (action) => {
    review.renderList = null;
    const ticket = ++detailRead;
    const answer = await scope.read('text_action_get', { action }, detail.signal);
    if (!current() || ticket !== detailRead) return;
    content.replaceChildren();
    status.textContent = answer?.result === 'action' && answer.action?.id === action
      ? smsProposalWords(answer.action, view.lineLabels.get(answer.action.line))
      : 'This proposal could not be opened. Check the list again.';
    addButton(content, 'Back to proposed texts', drawList);
    content.querySelector('button').focus({ preventScroll: true });
  };
  drawList();
}

function concealSms() {
  smsVisibility += 1;
  smsConcealed = true;
  resetBriefSmsReview();
  smsMount?.editor?.conceal();
}

async function revalidateSms() {
  if (document.visibilityState === 'hidden') return;
  const proof = viewProof;
  const session = drawn.session;
  concealSms();
  const visibility = smsVisibility;
  const answer = await call('whoami');
  if (visibility !== smsVisibility || document.visibilityState === 'hidden') return;
  if (answer.result === 'you' && session === drawn.session && proof === viewProof) {
    smsConcealed = false;
    if (smsMount?.live()) smsMount.editor.reveal();
    else retireSmsMount();
    startBriefSmsReview();
  } else if (viewProof !== null && (proof === null || session !== drawn.session)) {
    smsConcealed = false;
    void rerender();
  }
}

let briefMailLaunch = null;

function mailReplyButton(message, matter) {
  const button = el('button', { type: 'button', class: 'button button-quiet', text: 'Reply',
    'aria-label': `Reply to email from ${message.sender}`, 'data-brief-mail-reply': message.link });
  button.addEventListener('click', async () => {
    if (button.disabled) return;
    const back = location.hash;
    const session = drawn.session;
    const current = () => drawn.session === session && location.hash === back &&
      matterBoxes(matter.id).some((box) => box.querySelector(`[data-brief-mail-reply="${message.link}"]`) === button);
    button.disabled = true;
    try {
      const selection = { matter: matter.id, version: matter.version, link: message.link, source: message.message };
      const parent = await call('reply_context', selection);
      if (!current()) return;
      if (parent.result !== 'mail_parent') {
        showAnswer(parent);
        return;
      }
      const route = mailHref({ account: parent.account, place: 'primary' }, parent.thread);
      const verifySent = parent.reply_sent === true ? async () => {
        const checked = await call('reply_context', selection);
        if (checked.result !== 'mail_parent' || checked.reply_sent !== true || checked.account !== parent.account ||
            checked.thread !== parent.thread || checked.parent !== parent.parent || checked.reply_receipt !== parent.reply_receipt) return null;
        const key = { account: checked.account, thread: checked.thread, parent: checked.parent, receipt: checked.reply_receipt };
        const started = performance.now();
        const copy = await call('brief_reply_recovery', key);
        return { key, copy, deadline: started + copy.remaining_ms };
      } : undefined;
      briefMailLaunch = { route, back, session, link: message.link, account: parent.account, thread: parent.thread, message: parent.parent, verifySent };
      location.hash = route;
    } finally {
      button.disabled = false;
    }
  });
  return button;
}

// What a message offers to open its original. A message its source said it no
// longer has says so, in the screen's own words. Any other has Source, which
// asks `source_open` at the moment it is pressed: the source is checked live.
// The answer is used only while the session is the same and the box still
// shows this matter. A link leads to Gmail's own message, a kept text or the
// call for this source ID, as a link the person follows, never a pop-up.
function messageSource(message, matter) {
  if (message.reachable === 'gone') {
    return el('p', { class: 'message-source muted', 'data-message-source': message.link, text: SOURCE_WORDS.gone });
  }
  const state = sources.states.get(message.link);
  const place = el('div', { class: 'message-source', 'data-message-source': message.link });
  if (state?.kind === 'open') {
    place.append(el('a', { class: 'button button-quiet', href: state.address, target: '_blank', rel: 'noopener noreferrer', referrerpolicy: 'no-referrer', text: 'Open in Gmail' }));
    return place;
  }
  if (state?.kind === 'open-text') {
    place.append(el('a', { class: 'button button-quiet', href: state.address, text: 'Open in Texts' }));
    return place;
  }
  if (state?.kind === 'open-call') {
    const open = el('a', { class: 'button button-quiet', href: state.address, text: 'Open in Calls' });
    open.addEventListener('click', (event) => {
      if (event.defaultPrevented || event.button > 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      matterCallEntry = { href: state.address, origin: location.hash, link: message.link, session: drawn.session, returnFocus: null };
    });
    place.append(open);
    return place;
  }
  const checking = state?.kind === 'checking';
  const button = el('button', { type: 'button', class: 'button button-quiet', 'aria-label': `Source: message from ${message.sender}`, disabled: checking, 'aria-busy': checking ? 'true' : null, text: 'Source' });
  const line = el('p', { class: 'message-source-line', role: 'status', tabindex: checking ? '-1' : null, hidden: !checking && state?.kind !== 'line', text: checking ? 'Checking source…' : state?.words });
  if (state?.kind === 'line' && state.again) {
    line.append(' ', el('button', { type: 'button', class: 'button button-quiet', text: 'Load the matter again', onclick: () => void rerender() }));
  }
  place.append(button, line);
  // Draws this message's Source again, as its state now says, in whichever
  // box shows the matter now: beside the grid or on its own page, whichever
  // asked.
  const redraw = () => {
    for (const shown of matterBoxes(matter.id)) {
      const previous = shown.querySelector(`[data-message-source="${message.link}"]`);
      if (previous === null) continue;
      const focused = document.activeElement?.closest('[data-message-source]') === previous;
      const replacement = messageSource(message, matter);
      previous.replaceWith(replacement);
      if (focused) {
        (replacement.querySelector('[tabindex="-1"]') ?? replacement.querySelector('a') ?? replacement.querySelector('button'))?.focus();
      }
    }
  };
  button.addEventListener('click', async () => {
    // One check of a message at a time: Source waits for the one on its way.
    if (sources.states.get(message.link)?.kind === 'checking') {
      return;
    }
    const asked = { kind: 'checking' };
    sources.states.set(message.link, asked);
    redraw();
    const answer = await call('source_open', { message: message.message });
    // The answer is this message's only while its check is still the one on
    // this screen: a new session, another matter or the message gone from the
    // matter has cleared it.
    if (sources.states.get(message.link) !== asked) {
      return;
    }
    if (answer.result === 'gone') {
      // The source said it no longer has the message, and it is marked so:
      // the matter is drawn again, and the message says so. The notice is
      // given only while a box still shows this matter once it is drawn.
      sources.states.delete(message.link);
      const session = drawn.session;
      await rerender();
      if (session === drawn.session && matterBoxes(matter.id).length > 0) {
        showNotice(message.call === undefined ? SOURCE_WORDS.gone_now
          : 'This call is no longer available. The matter keeps its summary, quote and history.');
      }
      return;
    }
    if (answer.result === 'open_this') {
      const address = gmailOriginal(answer.address);
      const localText = address === null ? textOriginal(answer.address) : null;
      const localCall = address === null && localText === null ? callOriginal(answer.address, message.message) : null;
      sources.states.set(
        message.link,
        address !== null
          ? { kind: 'open', address }
          : localText !== null && localText.message === message.message
            ? { kind: 'open-text', address: localText.href }
            : localCall !== null ? { kind: 'open-call', address: localCall } : { kind: 'line', words: SOURCE_WORDS.invalid_address },
      );
    } else if (answer.result === 'unknown_message') {
      sources.states.set(message.link, { kind: 'line', words: SOURCE_WORDS.unknown_message, again: true });
    } else {
      sources.states.set(message.link, { kind: 'line', words: [answer.description, ADVICE[answer.result]].filter(Boolean).join(' ') });
    }
    redraw();
  });
  return place;
}

// The boxes that show this matter now: the one beside the grid, or its own page.
function matterBoxes(id) {
  return [document.querySelector('[data-panel-matter]'), document.querySelector('[data-matter]')].filter((one) => one.getAttribute('data-shows') === id);
}

// What each message's Source has found on the matter the screen shows, by
// the message's link: a check on its way, an address to open, or a line of
// words. Every draw of the matter shows it, so a check and a draw may finish
// in either order. It is cleared when another matter is shown or none, when
// the session ends, and for a message no longer on the matter.
const sources = { matter: null, states: new Map() };

// The screen's own words for a message's Source.
export const SOURCE_WORDS = {
  gone: 'Source no longer available',
  gone_now: 'Gmail no longer has this message. The matter keeps its summary, quote and history.',
  invalid_address: 'The install returned an invalid original address. Nothing was opened.',
  unknown_message: 'The record of where this message came from could not be found.',
};

// Where Gmail's own web mail is, and the rules the install's connections
// build a message's address by: the mailbox's mail address by the rule of
// the shared account shape, and Gmail's ID for the message.
const GMAIL_WEB = 'https://mail.google.com/mail/';
const MAILBOX_ADDRESS = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAILBOX_ADDRESS_LIMIT = 254;
const GMAIL_MESSAGE_ID = /^[A-Za-z0-9_-]{1,200}$/;

function isMailboxAddress(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= MAILBOX_ADDRESS_LIMIT && value.isWellFormed() && MAILBOX_ADDRESS.test(value);
}

// The address of a message's original from an answer, only when it is
// exactly the address the install's connections build for one message: in
// Gmail's own web mail, a mailbox's mail address as its one search
// parameter, and a hash naming the message by Gmail's ID. It is built again
// here from those two and must come out the same, so anything else, a
// different host, path, port, user, parameter, spelling or hash, is never
// opened.
export function gmailOriginal(address) {
  if (typeof address !== 'string') {
    return null;
  }
  let url;
  try {
    url = new URL(address);
  } catch {
    return null;
  }
  const params = [...url.searchParams.keys()];
  if (params.length !== 1 || params[0] !== 'authuser' || !url.hash.startsWith('#all/')) {
    return null;
  }
  const mailbox = url.searchParams.get('authuser');
  const id = url.hash.slice('#all/'.length);
  if (!isMailboxAddress(mailbox) || !GMAIL_MESSAGE_ID.test(id)) {
    return null;
  }
  const built = new URL(GMAIL_WEB);
  built.searchParams.set('authuser', mailbox);
  built.hash = `all/${id}`;
  return built.href === address ? built.href : null;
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

async function renderSearch(words, token) {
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
  const returning = matterLinkEntry;
  const answer = await call('matter_search', { words });
  if (!latest(token)) {
    return;
  }
  if (answer.result !== 'found') {
    say(state, answer);
    return;
  }
  state.textContent = answer.matters.length === 0 ? 'No matter holds those words.' : '';
  state.hidden = answer.matters.length !== 0;
  found.replaceChildren(
    ...answer.matters.map((matter) => {
      const href = `#/matter/${matter.id}`;
      return el(
        'li',
        { class: 'line' },
        el('a', { class: 'line-title', href, text: matter.title, onclick: (event) => rememberMatterLink(href, event) }),
        el(
          'p',
          { class: 'meta' },
          el('span', { class: `badge badge-${matter.state}`, text: STATE_NAMES[matter.state] }),
          el('span', { text: KIND_NAMES[matter.kind] }),
          el('span', { class: 'lane', text: laneName(matter.lane) }),
        ),
      );
    }),
  );
  if (returning?.returnFocus) {
    const link = [...found.querySelectorAll('a')].find((anchor) => anchor.getAttribute('href') === returning.href);
    restoreMatterLink(returning, link);
  }
}

// ---------------------------------------------------------------------------
// Mailboxes.

// The path on this install that Google sends the browser back to.
export const RETURN_PATH = '/connect/google';

// The return address to give Google: this install's own address, as the page
// was reached, and Google's return path. Mailboxes and the walk show the same.
function returnAddress() {
  return `${location.origin}${RETURN_PATH}`;
}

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

// The lines about mail, one for each mailbox, in the status bar under the
// Brief: when each mailbox's mail was last checked to the end, and the last
// try beside it when that try did not finish. Each also has the mailbox's
// label and a short word for the bar: when it was checked, that it is still
// looking back, or that its last try did not finish. `mailboxes` are the
// accounts `account_list` gave, or null when they could not be loaded; a
// disconnected mailbox has no line.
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
    const last = check?.last_mail_check ?? null;
    const short = tried !== null ? 'last try did not finish' : (check?.look_back ?? null) !== null ? 'still looking back' : last === null ? 'not checked yet' : `checked ${whenName(last.at)}`;
    return { kind: tried === null ? 'mail' : 'mail-try', text: text.charAt(0).toUpperCase() + text.slice(1), id: mailbox.id, label: mailbox.label, short };
  });
}

// The items of the status bar along the foot of the window while the Brief
// is shown, from what `sort_status` and `account_list` returned: when no
// mailbox is connected, one item that says so, with Set up; one item for each
// mailbox the mail lines name; and one for sorting, whose lines are the
// freshness lines. Each has a name and a short word for the bar, whether it
// needs the person's attention, and its lines in full. A mailbox whose last
// try did not finish needs attention, and so does sorting when how fresh it
// is could not be loaded, when a sort left mail to sort, or when a message is
// held for the person.
export function statusItems(status, mailboxes, agents, labels = new Map(), capture = null, linesList = null) {
  const items = [];
  if (mailboxes !== null && mailboxes.every((mailbox) => mailbox.state === 'disconnected')) {
    items.push({ key: 'setup', name: 'No mailbox is connected yet.', short: '', attention: true, lines: [] });
  }
  for (const line of mailLines(status, mailboxes)) {
    items.push({ key: `mail:${line.id}`, name: line.label, short: line.short, attention: line.kind === 'mail-try', lines: [line] });
  }
  for (const item of captureStatusItems(capture, linesList, whenName)) {
    items.push(item);
  }
  const lines = freshnessLines(status, agents, labels);
  const counts = lines.find((line) => line.kind === 'counts');
  const short =
    counts === undefined
      ? lines[0].kind === 'unknown'
        ? 'not known'
        : ''
      : [`to sort ${status.accounts.reduce((sum, account) => sum + account.waiting, 0)}`, `held ${counts.held}`, ...(lines.some((line) => line.kind === 'run') ? ['a sort is running'] : [])].join(' · ');
  items.push({ key: 'sorting', name: 'Sorting', short, attention: lines.some((line) => line.kind === 'unknown' || line.kind === 'attempt') || (counts?.held ?? 0) > 0, lines });
  return items;
}

// What an item of the status bar says on hover: each of its lines in full.
export function statusTitle(item) {
  return item.lines.map((line) => (line.kind === 'counts' ? `${line.text} · ${line.heldText}` : line.text)).join('\n');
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
// A connected mailbox whose calendar is not granted is offered Grant calendar,
// apart from its mail; one whose calendar is granted says so.
export function accountLine(account, check) {
  // A set-up Google refused, or one this install cannot open, would fail the
  // same way again: such a mailbox is offered its Google set-up to enter again.
  const setupAgain = account.state === 'connected' && ['setup_refused', 'unreadable'].includes(unfinishedTry(check)?.result);
  // Signed in before Diligent could organise mail, or with that permission
  // not given: it reads, and is offered Sign in again to organise it too.
  const readOnly = account.state === 'connected' && account.can_change === false;
  // The calendar is granted on its own, with the mailbox's own Google set-up,
  // so a set-up to enter again comes first.
  const grantCalendar = account.state === 'connected' && account.can_calendar === false && !setupAgain;
  const last = grantCalendar ? ['grant_calendar', 'disconnect'] : ['disconnect'];
  const controls =
    {
      connected: setupAgain ? ['enter_setup', 'disconnect'] : readOnly ? ['sign_in_again', ...last] : last,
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
    readOnly: readOnly ? 'Signed in only to read its mail. Sign in again, and allow what Google asks, to let Diligent organise it.' : null,
    // A disconnected mailbox has no calendar grant: Disconnect erases it.
    calendar: account.state !== 'disconnected' && account.can_calendar === true ? 'Calendar granted: events you add go to its primary calendar.' : null,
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

// Starts a connection and opens Google's page. The scope and full notice
// are available above the mailbox controls.
async function startConnect(input, output, current = () => true) {
  const answer = await call('account_connect_start', input);
  if (endedAnswer(answer) || !current()) {
    return;
  }
  const page = answer.result === 'open_this' ? googlePage(answer.address, location.origin) : null;
  if (page !== null) {
    location.assign(page);
    return;
  }
  show(output, answer.result === 'open_this' ? { result: 'unavailable', description: "The install answered with an address that is not Google's." } : answer);
}

async function renderAccounts(params, token) {
  document.querySelector('[data-return-address]').textContent = returnAddress();
  const returned = document.querySelector('[data-accounts-returned]');
  returned.textContent = returnedLine(params.get('returned') ?? '') ?? '';
  returned.hidden = returned.textContent === '';
  const state = document.querySelector('[data-accounts-state]');
  const list = document.querySelector('[data-accounts]');
  const [listed, status] = await Promise.all([call('account_list'), call('sort_status')]);
  if (!latest(token)) {
    return;
  }
  if (listed.result !== 'listed') {
    state.textContent = 'The mailboxes could not be loaded.';
    state.hidden = false;
    list.replaceChildren(el('button', { type: 'button', class: 'button', text: 'Try again', onclick: () => void rerender() }));
    return;
  }
  // The mailboxes as listed here, where a sign-in to Google returns, are
  // checked as Mail checks them: a mailbox now signed in as another address
  // keeps none of the first's mail, and its address mark on this device is
  // the new one, so a Mail tab already open lets go of it at its next refresh.
  const session = drawn.session;
  const cache = await ensureMailCache(session);
  if (!latest(token)) {
    return;
  }
  await checkMailboxes(listed.accounts, cache);
  if (!latest(token)) {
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
      const session = drawn.session;
      const answer = await call('mail_check', {});
      if (endedAnswer(answer)) {
        return;
      }
      await rerender();
      if (session === drawn.session) {
        showNotice(mailCheckNotice(answer, labels));
      }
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
                const session = drawn.session;
                writer.cancelWait(account.id);
                const answer = await change('account_disconnect', { account: account.id });
                if (endedAnswer(answer)) {
                  return;
                }
                // Its mail goes from this device, this page and every other tab at once.
                if (answer.result === 'disconnected') {
                  await mailDisconnected(account.id, true);
                }
                await rerender();
                if (session === drawn.session) {
                  showAnswer(answer);
                }
              },
            })
          : control === 'enter_setup'
            ? setupForm(account.id, output)
            : control === 'grant_calendar'
              ? el('button', { type: 'button', class: 'button', 'data-grant-calendar': '', text: 'Grant calendar', onclick: () => void startConnect({ grant: 'calendar', account: account.id }, output) })
              : el('button', { type: 'button', class: 'button button-main', text: 'Sign in again', onclick: () => void startConnect({ account: account.id }, output) }),
      );
      return el(
        'li',
        { class: 'account settings-row' },
        el(
          'div',
          { class: 'settings-label' },
          el('h3', { class: 'settings-title', text: line.title }),
          el('p', { class: 'settings-description', text: [line.address, `${line.state} since ${line.since}`].filter(Boolean).join(' · ') }),
          line.tried === null ? null : el('p', { class: 'account-try', 'data-mail-try': '', text: line.tried }),
          line.readOnly === null ? null : el('p', { class: 'account-try', 'data-mail-read-only': '', text: line.readOnly }),
          line.checked === null ? null : el('p', { class: 'settings-description', 'data-mail-checked': '', text: line.checked }),
          line.calendar === null ? null : el('p', { class: 'settings-description', 'data-calendar-granted': '', text: line.calendar }),
        ),
        el('div', { class: 'settings-control account-actions' }, ...buttons, agentMailSettings(account.id, token)),
        output,
      );
    }),
  );
}

function agentMailSettings(account, token) {
  const mode = el('select', {},
    el('option', { value: 'never', text: 'Never send' }),
    el('option', { value: 'approved', text: 'Only approved drafts' }),
    el('option', { value: 'free', text: 'Allow without draft approval' }),
  );
  const name = el('input', { type: 'text', maxlength: 120, autocomplete: 'off' });
  const preview = el('p', { class: 'settings-description' });
  const output = el('p', { class: 'state-line', role: 'status' });
  const save = el('button', { type: 'submit', class: 'button button-main', text: 'Save agent mail policy' });
  const reload = el('button', { type: 'button', class: 'button', text: 'Reload policy', hidden: true });
  const form = el('form', { hidden: true },
    settingsField(`agent-mail-mode-${account}`, 'Agent mail rule', 'Applies to this mailbox only.', mode),
    settingsField(`agent-mail-name-${account}`, 'Sign on behalf of', 'Enter the person or business named in the signature.', name),
    preview,
    el('div', { class: 'settings-actions' }, save),
  );
  const panel = el('details', { class: 'setup-again', 'data-agent-mail-policy': account },
    el('summary', { class: 'button', text: 'Agent mail policy' }), form, output, reload);
  let revision = null;
  let busy = false;
  const current = () => latest(token) && panel.isConnected;
  const sync = () => {
    const signed = mode.value !== 'never';
    name.required = signed;
    mode.disabled = busy;
    name.disabled = busy || !signed;
    save.disabled = busy || revision === null || (signed && name.value.trim() === '');
    preview.textContent = signed && name.value.trim() !== '' ? `On behalf of ${name.value.trim()}` : '';
  };
  async function load() {
    if (busy || !current()) return;
    busy = true;
    reload.hidden = true;
    output.textContent = 'Loading policy…';
    sync();
    const answer = await call('agent_mail_get', { account });
    if (!current() || endedAnswer(answer)) return;
    busy = false;
    if (answer.result === 'mail_policy') {
      revision = answer.policy_revision;
      mode.value = answer.mode;
      name.value = answer.name ?? '';
      form.hidden = false;
      output.textContent = '';
    } else {
      form.hidden = true;
      reload.hidden = false;
      output.textContent = 'The agent mail policy could not be loaded.';
    }
    sync();
  }
  panel.addEventListener('toggle', () => {
    if (panel.open && revision === null) void load();
  });
  reload.addEventListener('click', () => void load());
  mode.addEventListener('change', sync);
  name.addEventListener('input', sync);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (busy || revision === null || !current()) return;
    const input = { account, policy_revision: revision, mode: mode.value,
      ...(mode.value === 'never' ? {} : { name: name.value.trim() }),
    };
    busy = true;
    output.textContent = 'Saving policy…';
    sync();
    const answer = await change('agent_mail_set', input);
    if (!current() || endedAnswer(answer)) return;
    busy = false;
    if (answer.result === 'mail_policy_saved') {
      revision = answer.policy_revision;
      if (answer.mode === 'never') name.value = '';
      output.textContent = 'Agent mail policy saved.';
    } else {
      output.textContent = answer.description;
      if (answer.result === 'mail_policy_changed') {
        revision = null;
        reload.hidden = false;
      }
    }
    sync();
  });
  return panel;
}

// Entering a mailbox's Google set-up again: its client ID and client secret,
// sent once with the mailbox's ID, and on to Google's page. The secret is
// cleared from its field as soon as it is sent, and kept nowhere.
function setupForm(accountId, output) {
  const clientId = el('input', { name: 'client_id', type: 'text', autocomplete: 'off', spellcheck: 'false', maxlength: '200', required: true });
  const secret = el('input', { name: 'client_secret', type: 'password', autocomplete: 'off', maxlength: '200', required: true });
  const form = el(
    'form',
    {},
    settingsField(`mailbox-${accountId}-client`, 'Client ID', 'Use the client ID from this mailbox’s Google set-up.', clientId),
    settingsField(`mailbox-${accountId}-secret`, 'Client secret', 'Use the client secret from the same Google set-up.', secret),
    el('div', { class: 'settings-actions' }, el('button', { type: 'submit', class: 'button button-main', text: 'Continue to Google' })),
  );
  form.onsubmit = async (event) => {
    event.preventDefault();
    const started = startConnect({ account: accountId, client_id: clientId.value, client_secret: secret.value }, output);
    secret.value = '';
    await started;
  };
  return el('details', { class: 'setup-again' }, el('summary', { class: 'button', text: 'Enter Google set-up again' }), form);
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
  form.querySelector('[name="client_secret"]').value = '';
  await started;
}

// ---------------------------------------------------------------------------
// Settings: rows of a label and its control, each form sending itself as one
// call. Opening Settings asks for the settings and the agents, so each
// setting says what it is now beside its control, and each agent has a row
// of its own.

const HANDOVER_WORDS = { full: 'full: the words of each message', reference: 'reference: only its IDs' };
const SORTING_CHECKING = 'checking…';
const NO_LANES_PICKED = 'none picked';
const SORTING_REPLY_TIMEOUT = 12_000;
// Both routes that edit lanes share one write and exact recovery per session.
const sortingWrites = new Map();
let sortingCurrentVersion = 0;

// What each setting is now, in words, from what `settings_get` returned, or
// null when it could not be loaded.
export function settingWords(answer) {
  if (answer.result !== 'settings') {
    return null;
  }
  const { handover_level: level, mail_check_minutes: minutes, lanes, mail_look_back_days: days } = answer.settings;
  return {
    handover_level: HANDOVER_WORDS[level] ?? String(level),
    mail_check_minutes: minutes === 60 ? 'every hour' : `every ${minutes} minutes`,
    lanes: lanes.length === 0 ? NO_LANES_PICKED : lanes.map(laneName).join(', '),
    mail_look_back_days: days === 1 ? '1 day' : `${days} days`,
  };
}

function showSortingCurrent(now, words, version) {
  if (Number(now.dataset.currentVersion ?? 0) > version) return false;
  const value = words?.[now.dataset.settingNow];
  if ('startLanes' in now.dataset) {
    now.textContent = value === undefined ? 'The lanes picked now could not be loaded.'
      : value === NO_LANES_PICKED ? 'No lanes are picked yet.' : `Picked now: ${value}.`;
  } else {
    now.textContent = value ?? 'could not be loaded';
  }
  now.dataset.currentVersion = String(version);
  return true;
}

function sortingCurrents(name) {
  return Array.from(document.querySelectorAll(`[data-setting-now="${name}"]`));
}

function ownsSortingWrite(name, write) {
  return write.session === drawn.session && sortingWrites.get(name) === write;
}

async function refreshSortingCurrent(name, write, currents) {
  const version = ++sortingCurrentVersion;
  const answer = await call('settings_get');
  if (!ownsSortingWrite(name, write)) return;
  const words = settingWords(answer);
  for (const current of currents) {
    const shown = showSortingCurrent(current, words, version);
    const output = current.closest('form').querySelector('output');
    if (shown && words === null && output.dataset.state?.startsWith('saved')) {
      output.textContent += ' Current value could not be checked.';
      output.dataset.state = 'saved-unverified';
    }
  }
}

function scrollToSettingsPart(part) {
  const heading = document.getElementById(part);
  (heading?.closest?.('.settings-section-head') ?? heading)?.scrollIntoView({ block: 'start' });
}

async function renderSettings(token, params = new URLSearchParams()) {
  clearGoogleContacts();
  const sortingVersion = ++sortingCurrentVersion;
  const [settings, agents, devices, capture, linesList, suggestions, contacts] = await Promise.all([
    call('settings_get'),
    call('agent_list'),
    call('capture_list'),
    call('capture_status'),
    call('line_list'),
    call('contact_suggestion_list'),
    call('contacts_status'),
  ]);
  if (!latest(token)) {
    return;
  }
  const words = settingWords(settings);
  for (const now of document.querySelectorAll('[data-setting-now]')) {
    showSortingCurrent(now, words, sortingVersion);
  }
  drawAgents(agents);
  drawCapture(devices, capture, linesList);
  drawSuggestions(suggestions, agents);
  drawGoogleContacts(contacts, token, params.get('contacts'));
  const part = params.get('part');
  if (part && ['set-up', 'mailboxes', 'capture', 'agents', 'sorting', 'views-fields', 'people', 'activity'].includes(part)) {
    scrollToSettingsPart(part);
  }
}

function clearGoogleContacts() {
  document.querySelector('[data-google-contacts]').replaceChildren();
}

function drawGoogleContacts(status, token, returned, reconnecting = false) {
  const box = document.querySelector('[data-google-contacts]');
  const state = el('p', { class: 'settings-description', role: 'status', text: status.description });
  const notices = {
    refused: 'The Contacts connection was refused. If your session ended, sign in and start again.',
    unavailable: 'The Contacts connection could not be completed. Try again from here.',
  };
  const notice = Object.hasOwn(notices, returned) ? notices[returned] : '';
  if (notice) state.textContent = `${notice} ${state.textContent}`;
  box.replaceChildren(state);
  const current = () => latest(token) && state.isConnected;
  if (status.result !== 'contacts_ready' || reconnecting) {
    if (!reconnecting && !['not_granted', 'not_reachable'].includes(status.result)) return;
    const clientId = el('input', { id: 'contacts-client', required: true, autocomplete: 'off', maxlength: 200 });
    const secret = el('input', { id: 'contacts-secret', type: 'password', required: true, autocomplete: 'off', maxlength: 200 });
    const output = el('output');
    const submit = el('button', { type: 'submit', class: 'button button-main', text: 'Continue to Google' });
    const cancel = reconnecting ? el('button', {
      type: 'button', class: 'button', text: 'Cancel reconnect', onclick: () => drawGoogleContacts(status, token, null),
    }) : null;
    const form = el('form', {},
      settingsField('contacts-client', 'Client ID', 'Use a Web application OAuth client with the Contacts redirect URI and the People API enabled.', clientId),
      settingsField('contacts-secret', 'Client secret', 'Use the secret from that Contacts client.', secret),
      el('div', { class: 'settings-actions' }, submit),
      output,
    );
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (!current() || submit.disabled) return;
      submit.disabled = true;
      if (cancel !== null) cancel.disabled = true;
      const start = startConnect({ grant: 'contacts', client_id: clientId.value.trim(), client_secret: secret.value }, output, current);
      secret.value = '';
      await start;
      if (current()) {
        submit.disabled = false;
        if (cancel !== null) cancel.disabled = false;
      }
    });
    box.append(
      el('p', { class: 'settings-description', text: 'Google lets Diligent read contact names, numbers and email addresses. You decide which suggestions to accept in People.' }),
      el('p', { class: 'settings-description', text: `Authorized redirect URI: ${returnAddress()}/contacts` }),
      el('details', { class: 'settings-more', open: reconnecting }, el('summary', { class: 'button', text: reconnecting ? 'Reconnect Google Contacts' : 'Connect Google Contacts' }), form),
    );
    if (cancel !== null) box.append(cancel);
    return;
  }
  state.textContent += ` Signed in as ${status.address}.`;
  const feedback = el('p', { class: 'state-line', role: 'status', hidden: true });
  const results = el('div', { 'data-contacts-preview': '' });
  const first = el('button', { type: 'button', class: 'button button-main', text: 'Preview contacts' });
  const disconnect = el('button', { type: 'button', class: 'button', text: 'Disconnect' });
  const reconnect = el('button', {
    type: 'button', class: 'button', text: 'Reconnect Google Contacts',
    hidden: !notice, onclick: () => drawGoogleContacts(status, token, null, true),
  });
  const say = (text) => {
    feedback.textContent = text;
    feedback.hidden = text === '';
  };
  const refreshConnection = async () => {
    results.replaceChildren();
    const fresh = await call('contacts_status');
    if (current()) drawGoogleContacts(fresh, token, null);
  };
  const showRefusal = (result) => {
    if (result === 'access_refused') reconnect.hidden = false;
    if (result === 'access_refused' || result === 'page_expired') results.replaceChildren();
  };
  let busy = false;
  const run = async (work) => {
    if (!current() || busy) return;
    busy = true;
    for (const button of box.querySelectorAll('button')) button.disabled = true;
    say(WAITING_LINE);
    try {
      await work();
    } finally {
      busy = false;
      if (current()) for (const button of box.querySelectorAll('button')) button.disabled = false;
    }
  };
  const preview = (next) => run(async () => {
    const answer = await call('contacts_preview', next === undefined ? {} : { next });
    if (!current() || endedAnswer(answer)) return;
    say(answer.description);
    showRefusal(answer.result);
    if (answer.result === 'not_granted') await refreshConnection();
    if (answer.result !== 'contacts_preview') return;
    results.replaceChildren();
    const disposition = {
      available: 'Ready to stage', pending: 'Pending review', accepted: 'Accepted',
      dismissed: 'Dismissed', earlier_pending: 'An earlier version is pending review',
    };
    const list = el('ul', { class: 'contacts-preview-list' }, ...answer.contacts.map((contact) => {
      const names = contact.holders.map((person) => person.name).join(', ');
      const match = contact.match === 'unmatched' ? 'No exact match' : `${contact.match === 'ambiguous' ? 'Multiple matches' : 'Exact match'} · ${names}`;
      return el('li', {},
        el('strong', { text: contact.name }),
        ...contact.values.map((value) => el('span', { class: 'settings-current', text: value })),
        el('span', { class: 'settings-description', text: `${match} · ${disposition[contact.disposition]}` }),
      );
    }));
    const actions = el('div', { class: 'settings-actions' });
    if (answer.preview !== null) {
      const stage = el('button', { type: 'button', class: 'button button-main', text: 'Stage this page for review' });
      stage.onclick = () => void run(async () => {
        const staged = await call('contacts_stage', { preview: answer.preview });
        if (!current() || endedAnswer(staged)) return;
        say(staged.description);
        showRefusal(staged.result);
        if (staged.result === 'contacts_staged') {
          list.remove();
          stage.remove();
          const [listed, agents] = await Promise.all([call('contact_suggestion_list'), call('agent_list')]);
          if (current()) drawSuggestions(listed, agents);
        } else if (staged.result === 'page_changed') {
          results.replaceChildren(el('button', { type: 'button', class: 'button', text: 'Preview this page again', onclick: () => void preview(next) }));
        } else if (staged.result === 'not_granted') {
          await refreshConnection();
        }
      });
      actions.append(stage);
    }
    if (answer.next !== null) {
      actions.append(el('button', { type: 'button', class: 'button', text: 'Next page', onclick: () => void preview(answer.next) }));
    }
    results.append(
      answer.skipped > 0 ? el('p', { class: 'settings-description', text: answer.skipped === 1
        ? 'Skipped 1 contact with incomplete, invalid or duplicate data.'
        : `Skipped ${answer.skipped} contacts with incomplete, invalid or duplicate data.` }) : '',
      answer.partial ? el('p', { class: 'settings-description', text: 'Google did not provide a usable next page. This preview is incomplete.' }) : '',
      list,
      actions,
    );
  });
  first.onclick = () => void preview();
  disconnect.onclick = () => void run(async () => {
    const answer = await call('contacts_disconnect');
    if (!current() || endedAnswer(answer)) return;
    say(answer.description);
    if (answer.result === 'contacts_disconnected') drawGoogleContacts({ ...answer, result: 'not_granted' }, token, null);
  });
  box.append(el('div', { class: 'settings-actions' }, first, reconnect, disconnect), feedback, results);
}

// ---------------------------------------------------------------------------
// Contact suggestions under Settings > People: what an agent suggested, each
// with where it came from and the contact it proposes. The person accepts it
// to the target shown, which they pick, or dismisses it. Nothing changes in
// People until they do. A phone number someone holds is never moved: the
// holder is shown, and Accept waits until the person picks that holder. On a
// phone, one suggestion is open at a time.

const suggestions = { box: null, busy: new Set(), request: 0 };

// The words for who made a suggestion: an agent by its name, when the
// agents could be listed.
export function suggestionSource(madeBy, agentNames = new Map()) {
  if (madeBy === 'you') return 'You';
  if (typeof madeBy === 'string' && madeBy.startsWith('agent:')) return agentNames.get(madeBy.slice('agent:'.length)) ?? 'An agent';
  if (typeof madeBy === 'string' && madeBy.startsWith('device:')) return 'A capture device';
  return 'Diligent';
}

// Where a suggestion may be accepted to. A phone number someone holds makes
// its holder the only targets, none chosen: the person picks one. Otherwise a
// new person is chosen, and anyone already holding a mail address in it is
// offered too.
export function suggestionTargets(suggestion) {
  const holdersOf = (kind) => {
    const seen = new Map();
    for (const one of suggestion.reach) {
      if (one.kind !== kind) continue;
      for (const person of one.holders) seen.set(person.id, person);
    }
    return [...seen.values()];
  };
  const phoneHolders = holdersOf('phone');
  if (phoneHolders.length > 0) {
    return { collision: true, holders: phoneHolders, options: phoneHolders.map((person) => ({ to: 'person', person })), chosen: null };
  }
  const mailHolders = holdersOf('mail');
  return { collision: false, holders: [], options: [{ to: 'new_person' }, ...mailHolders.map((person) => ({ to: 'person', person }))], chosen: 'new_person' };
}

function firstName(name) {
  return name.trim().split(/\s+/)[0] || name;
}

// What accepting to a target adds, in words.
export function suggestionAdds(suggestion, target) {
  const lacking = target.to === 'new_person' ? suggestion.reach : suggestion.reach.filter((one) => !one.holders.some((person) => person.id === target.person.id));
  const phones = lacking.filter((one) => one.kind === 'phone').length;
  const mails = lacking.filter((one) => one.kind === 'mail').length;
  const parts = [phones === 0 ? null : phones === 1 ? 'number' : `${phones} numbers`, mails === 0 ? null : mails === 1 ? 'email' : `${mails} emails`].filter(Boolean);
  if (target.to === 'new_person') {
    return `Adds the ${parts.join(' and ')} to People.`;
  }
  const who = firstName(target.person.name);
  return parts.length === 0 ? `${who} already has everything suggested. Accept keeps ${who} as they are.` : `Keeps ${who}’s name and adds the ${parts.join(' and ')}.`;
}

function suggestionsPhone() {
  return window.matchMedia('(max-width: 600px)').matches;
}

function suggestionsSection() {
  if (suggestions.box !== null) return suggestions.box;
  const people = document.getElementById('people');
  const count = el('span', { class: 'settings-description', 'data-suggestions-count': '' });
  const state = el('p', { class: 'state-line', role: 'status', tabindex: '-1', 'data-suggestions-state': '', hidden: true });
  const list = el('div', { 'data-suggestions': '' });
  const section = el(
    'section',
    { 'aria-labelledby': 'contact-suggestions', 'data-contact-suggestions': '' },
    el('div', { class: 'settings-section-head' }, el('h3', { class: 'settings-title', id: 'contact-suggestions', text: 'Contact suggestions' }), count),
    state,
    list,
  );
  people.after(section);
  suggestions.box = section;
  return section;
}

function sayAboutSuggestions(text, focus = false) {
  const state = suggestionsSection().querySelector('[data-suggestions-state]');
  state.textContent = text;
  state.hidden = text === '';
  if (focus && text !== '') state.focus();
}

// `outcome` is what the last decision's answer said, shown above the list.
function drawSuggestions(listed, agentsListed, outcome = '') {
  const section = suggestionsSection();
  const list = section.querySelector('[data-suggestions]');
  const count = section.querySelector('[data-suggestions-count]');
  const waiting = listed.result === 'listed' && Array.isArray(listed.suggestions) ? listed.suggestions : null;
  const names = new Map((agentsListed?.result === 'listed' ? agentsListed.agents : []).map((agent) => [agent.id, agent.name]));
  count.textContent = waiting === null ? '' : `${waiting.length} pending`;
  const empty = waiting !== null && waiting.length === 0 ? 'No contact suggestion is waiting.' : '';
  sayAboutSuggestions(waiting === null ? 'The contact suggestions could not be loaded.' : [outcome, empty].filter(Boolean).join(' '), outcome !== '');
  const phone = suggestionsPhone();
  list.replaceChildren(...(waiting ?? []).map((one, index) => suggestionCard(one, names, !phone || index === 0)));
}

function suggestionCard(suggestion, agentNames, open) {
  const id = `suggestion-${suggestion.id}`;
  const targets = suggestionTargets(suggestion);
  let chosen = targets.chosen === null ? null : targets.options.find((option) => option.to === targets.chosen) ?? null;
  const busy = suggestions.busy.has(suggestion.id);

  const source = el('span', { class: 'settings-description', text: `Source · ${suggestionSource(suggestion.made_by, agentNames)}` });
  // The name and source on the left, the state on the right, on one line at
  // any width, as the section's own head is.
  const summary = el(
    'summary',
    { class: 'settings-section-head' },
    el('span', { class: 'settings-label' }, el('span', { class: 'settings-title', id, text: suggestion.name }), source),
    el('span', { class: targets.collision ? 'badge badge-waiting' : 'badge', text: targets.collision ? 'Number in use' : 'Pending' }),
  );

  const proposed = el(
    'div',
    { class: 'settings-row' },
    el(
      'div',
      { class: 'settings-label' },
      el('span', { class: 'settings-description', text: 'Proposed contact' }),
      ...suggestion.reach.map((one) => el('span', { class: one.kind === 'phone' ? 'settings-title settings-current' : 'settings-current', text: one.shown })),
    ),
  );

  const hint = el('span', { class: 'settings-description', id: `${id}-hint` });
  const accept = el('button', { type: 'button', class: 'button button-main', 'aria-describedby': `${id}-hint`, text: 'Accept' });
  const dismiss = el('button', { type: 'button', class: 'button', text: 'Dismiss' });
  const said = el('span', { class: 'settings-description', role: 'status' });
  const update = () => {
    accept.disabled = chosen === null || suggestions.busy.has(suggestion.id);
    dismiss.disabled = suggestions.busy.has(suggestion.id);
    hint.textContent =
      chosen === null ? `Select ${targets.holders.map((person) => firstName(person.name)).join(' or ')} to enable Accept.` : suggestionAdds(suggestion, chosen);
    said.textContent = suggestions.busy.has(suggestion.id) ? WAITING_LINE : '';
  };

  const group = `${id}-to`;
  const options = targets.options.map((option) => {
    const radio = el('input', { type: 'radio', name: group, checked: option === chosen });
    radio.addEventListener('change', () => {
      if (radio.checked) {
        chosen = option;
        update();
      }
    });
    const words = option.to === 'new_person' ? `New person · ${suggestion.name}` : `Use ${option.person.name}`;
    return el('label', { class: 'button button-plain' }, radio, el('span', { text: words }));
  });
  const legend = el('span', { class: 'settings-description', id: `${id}-legend`, text: targets.collision ? 'Current holder' : 'Accept to' });
  const heldWords = (person) => {
    const held = suggestion.reach.filter((one) => one.kind === 'phone' && one.holders.some((holder) => holder.id === person.id)).length;
    return held === 1 ? `This number already belongs to ${firstName(person.name)}.` : `These numbers already belong to ${firstName(person.name)}.`;
  };
  const holders = targets.collision ? targets.holders.flatMap((person) => [el('span', { class: 'settings-title settings-current', text: person.name }), el('span', { class: 'settings-current', text: heldWords(person) })]) : [];
  const choose = el(
    'div',
    { class: 'settings-row' },
    el('div', { class: 'settings-label' }, legend, ...holders, el('div', { role: 'radiogroup', 'aria-labelledby': `${id}-legend ${id}` }, ...options), hint),
  );

  // `send` makes the one change, with a request ID of its own that a retry reuses.
  const decide = async (send) => {
    if (suggestions.busy.has(suggestion.id)) return;
    suggestions.busy.add(suggestion.id);
    update();
    const request = suggestions.request;
    const answer = await send();
    if (endedAnswer(answer) || request !== suggestions.request) return;
    suggestions.busy.delete(suggestion.id);
    const outcome = [answer.result, answer.description, ADVICE[answer.result]].filter(Boolean).join(' ');
    // The list is read again, so what is shown is what the install holds now.
    const [listed, agents] = await Promise.all([call('contact_suggestion_list'), call('agent_list')]);
    if (endedAnswer(listed) || request !== suggestions.request) return;
    drawSuggestions(listed, agents, outcome);
  };
  accept.addEventListener('click', () => {
    if (chosen === null) return;
    const input = chosen.to === 'new_person' ? { suggestion: suggestion.id, to: 'new_person' } : { suggestion: suggestion.id, to: 'person', person: chosen.person.id };
    void decide(() => change('contact_suggestion_accept', input));
  });
  dismiss.addEventListener('click', () => void decide(() => change('contact_suggestion_dismiss', { suggestion: suggestion.id })));

  const card = el('details', { class: 'settings-more contact-suggestion', 'data-suggestion': suggestion.id, open }, summary, proposed, choose, el('div', { class: 'settings-actions' }, said, dismiss, accept));
  // Collapsed on a phone, a suggestion shows its name and state only; opening
  // one closes the others there.
  const shown = () => {
    source.hidden = !card.open;
  };
  card.addEventListener('toggle', () => {
    shown();
    if (card.open && suggestionsPhone()) {
      for (const other of card.parentElement?.querySelectorAll('details.contact-suggestion[open]') ?? []) {
        if (other !== card) other.open = false;
      }
    }
  });
  shown();
  update();
  if (busy) said.textContent = WAITING_LINE;
  return card;
}

// Signing out takes every suggestion off the screen and lets go of any
// decision on its way.
function forgetSuggestions() {
  suggestions.request += 1;
  suggestions.busy.clear();
  if (suggestions.box !== null) {
    suggestions.box.querySelector('[data-suggestions]').replaceChildren();
    suggestions.box.querySelector('[data-suggestions-count]').textContent = '';
    sayAboutSuggestions('');
  }
}

// ---------------------------------------------------------------------------
// Capture under Settings: list devices, switch off/on, toggle doors, pair
// again, remove, and inspect/rename capture lines.

const captureBusy = new Map();
const captureShown = new Map();
const captureLinesBusy = new Set();
const capturePairing = { request: 0, inFlight: false, codeShown: false };
let captureCodeTimer = 0;

function drawCapture(listed, status, linesList) {
  captureShown.clear();
  const deviceBox = document.querySelector('[data-capture-devices]');
  const deviceState = document.querySelector('[data-capture-state]');
  const devices = listed.result === 'listed' && Array.isArray(listed.devices) ? listed.devices : null;
  deviceState.textContent = devices === null ? 'The capture devices could not be loaded.' : devices.length === 0 ? 'No capture device is paired yet.' : '';
  deviceState.hidden = deviceState.textContent === '';
  deviceBox.replaceChildren(...(devices ?? []).map(captureDeviceRow));

  const lineBox = document.querySelector('[data-capture-lines]');
  const lineState = document.querySelector('[data-lines-state]');
  const lines = linesList.result === 'listed' && Array.isArray(linesList.lines) ? linesList.lines : null;
  const statusMap = new Map((status.result === 'status' && Array.isArray(status.lines) ? status.lines : []).map((one) => [one.line, one]));
  if (lines === null && status.result !== 'status') {
    lineState.textContent = 'The capture lines could not be loaded.';
    lineState.hidden = false;
    lineBox.replaceChildren();
    return;
  }
  const allIds = [...new Set([...(lines ?? []).map((one) => one.id), ...statusMap.keys()])];
  const lineMap = new Map((lines ?? []).map((one) => [one.id, one]));
  lineState.textContent = allIds.length === 0 ? 'No capture line yet. Pairing a device creates its line.' : '';
  lineState.hidden = lineState.textContent === '';
  lineBox.replaceChildren(...allIds.map((id) => captureLineRow(lineMap.get(id) ?? { id, label: id, number: null }, statusMap.get(id) ?? null, lineMap)));
}

function captureDeviceRow(device) {
  const titleId = `capture-device-${device.id}`;
  let saved = {
    on: device.on === true,
    texts: device.doors?.texts === true,
    calls: device.doors?.calls === true,
    contacts_in: device.doors?.contacts_in === true,
  };
  const pending = captureBusy.get(device.id);
  const summary = captureDeviceSummary(device, whenName);

  let on = pending?.on ?? saved.on;
  const access = el('button', { type: 'button', class: 'agent-switch', role: 'switch', 'aria-label': `Access for ${device.name}` });
  const word = el('span', { 'aria-hidden': 'true' });
  access.append(word);

  const doorInputs = {};
  const doorBoxes = ['texts', 'calls', 'contacts_in'].map((door) => {
    const isChecked = (pending?.[door] ?? saved[door]) === true;
    const input = el('input', { type: 'checkbox', checked: isChecked });
    input.checked = isChecked;
    doorInputs[door] = input;
    return el('label', { class: 'capture-door-toggle' }, input, el('span', { text: CAPTURE_DOOR_WORDS[door] }));
  });

  const save = el('button', { type: 'button', class: 'button', 'data-capture-save': '', 'aria-label': `Save changes for ${device.name}`, text: 'Save' });
  const pairAgain = el('button', { type: 'button', class: 'button', 'data-capture-repair': '', text: 'Pair again' });
  const removeBtn = el('button', { type: 'button', class: 'button button-plain', 'data-capture-remove': '', text: 'Remove' });
  const confirmRemove = el('button', { type: 'button', class: 'button capture-danger', 'data-capture-confirm-remove': '', text: 'Confirm remove', hidden: true });
  const cancelRemove = el('button', { type: 'button', class: 'button', 'data-capture-cancel-remove': '', text: 'Cancel', hidden: true });
  const said = el('p', { class: 'agent-said settings-description', role: 'status' });
  const metaSummary = el('span', { text: `${summary.kind} · ${summary.status} · ${summary.doorsText}` });

  const dirty = () => on !== saved.on || ['texts', 'calls', 'contacts_in'].some((door) => doorInputs[door].checked !== saved[door]);
  const update = () => {
    access.setAttribute('aria-checked', String(on));
    word.textContent = on ? 'On' : 'Off';
    save.hidden = !captureBusy.has(device.id) && !dirty();
    pairAgain.disabled = captureBusy.has(device.id) || !saved.on;
  };

  access.addEventListener('click', () => {
    if (!captureBusy.has(device.id)) {
      on = !on;
      update();
    }
  });
  for (const input of Object.values(doorInputs)) {
    input.addEventListener('change', update);
  }
  save.addEventListener('click', () => {
    if (save.hidden || captureBusy.has(device.id)) return;
    const req = {};
    if (on !== saved.on) req.on = on;
    for (const door of ['texts', 'calls', 'contacts_in']) {
      if (doorInputs[door].checked !== saved[door]) req[door] = doorInputs[door].checked;
    }
    void setCaptureDevice(device.id, req, {
      on,
      texts: doorInputs.texts.checked,
      calls: doorInputs.calls.checked,
      contacts_in: doorInputs.contacts_in.checked,
    });
  });
  pairAgain.addEventListener('click', () => {
    if (!captureBusy.has(device.id) && saved.on) {
      void repairCaptureDevice(device);
    }
  });
  removeBtn.addEventListener('click', () => {
    if (captureBusy.has(device.id)) return;
    removeBtn.hidden = true;
    confirmRemove.hidden = false;
    cancelRemove.hidden = false;
    cancelRemove.focus();
  });
  cancelRemove.addEventListener('click', () => {
    confirmRemove.hidden = true;
    cancelRemove.hidden = true;
    removeBtn.hidden = false;
    removeBtn.focus();
  });
  confirmRemove.addEventListener('click', () => {
    if (!captureBusy.has(device.id)) {
      void removeCaptureDevice(device);
    }
  });

  const lock = (isBusy) => {
    access.disabled = isBusy;
    for (const input of Object.values(doorInputs)) input.disabled = isBusy;
    save.disabled = isBusy;
    pairAgain.disabled = isBusy || !saved.on;
    removeBtn.disabled = isBusy;
    confirmRemove.disabled = isBusy;
    cancelRemove.disabled = isBusy;
  };

  captureShown.set(device.id, {
    start() {
      lock(true);
      said.textContent = WAITING_LINE;
    },
    finish(answer) {
      lock(false);
      if (answer.result === 'changed' && answer.device) {
        saved = {
          on: answer.device.on === true,
          texts: answer.device.doors?.texts === true,
          calls: answer.device.doors?.calls === true,
          contacts_in: answer.device.doors?.contacts_in === true,
        };
        on = saved.on;
        for (const door of ['texts', 'calls', 'contacts_in']) doorInputs[door].checked = saved[door];
        const nextSummary = captureDeviceSummary(answer.device, whenName);
        metaSummary.textContent = `${nextSummary.kind} · ${nextSummary.status} · ${nextSummary.doorsText}`;
      }
      update();
      said.textContent = [answer.description, ADVICE[answer.result]].filter(Boolean).join(' ');
    },
  });

  if (pending !== undefined) {
    lock(true);
    said.textContent = WAITING_LINE;
  }
  update();

  return el(
    'section',
    { class: 'settings-row capture-row', 'aria-labelledby': titleId, 'data-capture-device': device.id },
    el(
      'div',
      { class: 'settings-label' },
      el('h3', { id: titleId, class: 'agent-name', text: device.name }),
      el(
        'p',
        { class: 'settings-description agent-meta' },
        metaSummary,
        ' · Last seen ',
        device.last_seen_at === null ? 'never' : el('time', { datetime: device.last_seen_at, text: whenName(device.last_seen_at) }),
        ' · ',
        el('code', { class: 'agent-id', text: device.id }),
      ),
      el('div', { class: 'capture-doors', role: 'group', 'aria-label': `Doors for ${device.name}` }, ...doorBoxes),
    ),
    el('div', { class: 'settings-control capture-controls' }, access, save, pairAgain, removeBtn, confirmRemove, cancelRemove),
    said,
  );
}

async function setCaptureDevice(id, request, choice) {
  if (captureBusy.has(id)) return;
  captureBusy.set(id, choice);
  captureShown.get(id)?.start();
  const answer = await change('capture_set', { device: id, ...request });
  if (endedAnswer(answer)) return;
  captureBusy.delete(id);
  captureShown.get(id)?.finish(answer);
  if (answer.result === 'changed') {
    await renderFreshness(drawn.latest);
  }
}

async function repairCaptureDevice(device) {
  if (captureBusy.has(device.id)) return;
  const dialog = document.querySelector('[data-capture-dialog]');
  const pairForm = dialog.querySelector('[data-capture-pair-form]');
  if (capturePairing.inFlight || capturePairing.codeShown || dialog.open || busy.has(pairForm)) {
    captureShown.get(device.id)?.finish({ result: 'busy', description: 'Finish or close the active pairing dialog before starting another pairing.' });
    return;
  }
  const session = drawn.session;
  const myReq = ++capturePairing.request;
  capturePairing.inFlight = true;
  captureBusy.set(device.id, { repairing: true });
  captureShown.get(device.id)?.start();
  const answer = await change('capture_pair_start', { device: device.id });
  if (endedAnswer(answer)) return;
  captureBusy.delete(device.id);
  if (session !== drawn.session || myReq !== capturePairing.request) {
    captureShown.get(device.id)?.finish({ result: 'cancelled', description: 'Pairing request was superseded.' });
    return;
  }
  capturePairing.inFlight = false;
  if (answer.result === 'pair_this' && typeof answer.code === 'string') {
    const shown = showCaptureCode(dialog, answer, myReq);
    captureShown.get(device.id)?.finish({
      result: 'pair_this',
      description: shown
        ? `A new pairing code was created for "${device.name}".`
        : `Pairing code for "${device.name}" could not be shown because its expiry time was missing or already past.`,
    });
    await renderFreshness(drawn.latest);
    return;
  }
  captureShown.get(device.id)?.finish(answer);
}

async function removeCaptureDevice(device) {
  if (captureBusy.has(device.id)) return;
  captureBusy.set(device.id, { removing: true });
  captureShown.get(device.id)?.start();
  const session = drawn.session;
  const answer = await change('capture_remove', { device: device.id });
  if (endedAnswer(answer)) return;
  captureBusy.delete(device.id);
  if (answer.result === 'removed') {
    await rerender();
    if (session === drawn.session) {
      showNotice(answer.description);
    }
    return;
  }
  captureShown.get(device.id)?.finish(answer);
}

function captureLineRow(line, statusEntry, lineMap) {
  const titleId = `capture-line-${line.id}`;
  const info = statusEntry ? captureLineInfo(statusEntry, lineMap, whenName) : null;
  const labelInput = el('input', { type: 'text', value: line.label, maxlength: 60, autocomplete: 'off', 'aria-label': `Label for line ${line.label}` });
  const saveBtn = el('button', { type: 'button', class: 'button', text: 'Rename', disabled: true });
  const said = el('p', { class: 'agent-said settings-description', role: 'status' });
  const sync = () => {
    const trimmed = labelInput.value.trim();
    saveBtn.disabled = captureLinesBusy.has(line.id) || trimmed === '' || trimmed === line.label;
  };
  labelInput.addEventListener('input', sync);
  saveBtn.addEventListener('click', async () => {
    const nextLabel = labelInput.value.trim();
    if (captureLinesBusy.has(line.id) || nextLabel === '' || nextLabel === line.label) return;
    captureLinesBusy.add(line.id);
    labelInput.disabled = true;
    saveBtn.disabled = true;
    said.textContent = WAITING_LINE;
    const session = drawn.session;
    const answer = await change('line_set', { line: line.id, label: nextLabel });
    if (endedAnswer(answer)) return;
    captureLinesBusy.delete(line.id);
    labelInput.disabled = false;
    if (answer.result === 'changed') {
      await rerender();
      if (session === drawn.session) {
        showNotice(`Renamed capture line to "${answer.line.label}".`);
      }
      return;
    }
    sync();
    said.textContent = [answer.description, ADVICE[answer.result]].filter(Boolean).join(' ');
  });

  const badgeClass = info === null ? 'badge' : info.state === 'fresh' ? 'badge badge-open' : info.attention ? 'badge badge-waiting' : 'badge';
  return el(
    'section',
    { class: 'settings-row capture-line-row', 'aria-labelledby': titleId, 'data-capture-line': line.id, 'data-capture-state-value': info?.state ?? 'unknown' },
    el(
      'div',
      { class: 'settings-label' },
      el(
        'div',
        { class: 'capture-line-head' },
        el('h3', { id: titleId, class: 'agent-name', text: line.label }),
        info === null ? null : el('span', { class: badgeClass, text: info.badge }),
        line.number ? el('span', { class: 'muted capture-line-number', text: line.number }) : null,
      ),
      info === null ? null : el('p', { class: `settings-description${info.attention ? ' capture-attention-text' : ''}`, text: info.explanation }),
      info === null ? null : el('p', { class: 'settings-description', text: info.checkInText }),
      info === null || info.newestText === '' ? null : el('p', { class: 'settings-description', text: info.newestText }),
      el('p', { class: 'settings-description' }, 'Line ID: ', el('code', { class: 'agent-id', text: line.id })),
    ),
    el('div', { class: 'settings-control capture-line-controls' }, labelInput, saveBtn),
    said,
  );
}

// Short-lived pairing dialog: pairing codes stay in memory only, auto-clear on
// expiry, dismiss, or session end, and never reach storage or form output.
function clearCaptureCodeTimer() {
  clearTimeout(captureCodeTimer);
  captureCodeTimer = 0;
}

function showCaptureCode(dialog, answer, expectedReq = capturePairing.request) {
  if (expectedReq !== capturePairing.request) {
    return false;
  }
  clearCaptureCodeTimer();
  const form = dialog.querySelector('[data-capture-pair-form]');
  form.reset();
  form.querySelector('output').replaceChildren();
  form.hidden = true;
  const name = answer.device?.name ?? 'Capture device';
  const kind = CAPTURE_KIND_WORDS[answer.device?.kind] ?? answer.device?.kind ?? 'device';
  dialog.querySelector('[data-capture-dialog-title]').textContent = `Pair ${name}`;
  dialog.querySelector('[data-capture-paired-meta]').textContent = `${kind} · Line ${answer.line ?? ''}`;
  dialog.querySelector('[data-capture-origin]').textContent = location.origin ?? '';
  const codeEl = dialog.querySelector('[data-capture-code]');
  const copyBtn = dialog.querySelector('[data-capture-copy]');
  const doneBtn = dialog.querySelector('[data-capture-done]');
  const expiresEl = dialog.querySelector('[data-capture-expires]');
  dialog.querySelector('[data-capture-copy-status]').textContent = '';
  dialog.querySelector('[data-capture-paired]').hidden = false;

  const lifetimeMs = captureCodeLifetimeMs(answer.expires_at);
  if (lifetimeMs <= 0) {
    // Fail closed: never expose a code with a missing, malformed, or past expiry.
    codeEl.textContent = '';
    copyBtn.disabled = true;
    capturePairing.codeShown = false;
    expiresEl.textContent = 'This pairing code could not be shown because its expiry time is missing or already past. Start a new pairing to get a fresh code.';
    if (!dialog.open) {
      dialog.showModal();
    }
    doneBtn.focus();
    return false;
  }

  codeEl.textContent = answer.code;
  copyBtn.disabled = false;
  capturePairing.codeShown = true;
  expiresEl.textContent = `Expires ${whenName(answer.expires_at)}. Enter the install address and code in the capture app before then.`;
  const session = drawn.session;
  captureCodeTimer = setTimeout(() => {
    if (session !== drawn.session || expectedReq !== capturePairing.request) return;
    codeEl.textContent = '';
    copyBtn.disabled = true;
    capturePairing.codeShown = false;
    expiresEl.textContent = 'This pairing code has expired and was cleared. Start a new pairing to get another code.';
  }, lifetimeMs);
  if (!dialog.open) {
    dialog.showModal();
  }
  copyBtn.focus();
  return true;
}

function closeCaptureDialog(restoreFocus = true) {
  clearCaptureCodeTimer();
  capturePairing.request += 1;
  capturePairing.inFlight = false;
  capturePairing.codeShown = false;
  const dialog = document.querySelector('[data-capture-dialog]');
  const form = dialog.querySelector('[data-capture-pair-form]');
  dialog.querySelector('[data-capture-code]').textContent = '';
  dialog.querySelector('[data-capture-origin]').textContent = '';
  dialog.querySelector('[data-capture-paired-meta]').textContent = '';
  dialog.querySelector('[data-capture-expires]').textContent = '';
  dialog.querySelector('[data-capture-copy-status]').textContent = '';
  dialog.querySelector('[data-capture-copy]').disabled = false;
  dialog.querySelector('[data-capture-paired]').hidden = true;
  dialog.querySelector('[data-capture-dialog-title]').textContent = 'Pair a capture device';
  form.reset();
  form.querySelector('output').replaceChildren();
  form.dataset.requestId = '';
  form.hidden = false;
  if (dialog.open) {
    dialog.close();
  }
  if (restoreFocus) {
    const shown = Array.from(document.querySelectorAll('[data-view]')).find((one) => !one.hidden);
    if (shown?.getAttribute('data-view') === 'settings') {
      document.querySelector('[data-capture-new]').focus();
    } else if (shown !== undefined) {
      const target = shown.querySelector('h1') ?? shown;
      target.setAttribute('tabindex', '-1');
      target.focus();
    }
  }
}

function wireCaptureDialog() {
  const dialog = document.querySelector('[data-capture-dialog]');
  const form = dialog.querySelector('[data-capture-pair-form]');
  const codeEl = dialog.querySelector('[data-capture-code]');
  const copy = dialog.querySelector('[data-capture-copy]');
  const done = dialog.querySelector('[data-capture-done]');
  const dismiss = () => {
    if (!busy.has(form)) {
      closeCaptureDialog(true);
    }
  };
  document.querySelector('[data-capture-new]').addEventListener('click', () => {
    if (!dialog.open && !busy.has(form) && !capturePairing.inFlight && !capturePairing.codeShown) {
      closeCaptureDialog(false);
      dialog.showModal();
      document.getElementById('new-capture-name')?.focus();
    }
  });
  dialog.querySelector('[data-capture-cancel]').addEventListener('click', dismiss);
  done.addEventListener('click', dismiss);
  dialog.addEventListener('cancel', (event) => {
    event.preventDefault();
    dismiss();
  });
  dialog.addEventListener('close', () => {
    if (!dialog.open && (capturePairing.inFlight || capturePairing.codeShown || codeEl.textContent !== '')) {
      closeCaptureDialog(false);
    }
  });
  dialog.addEventListener('keydown', (event) => {
    if (event.key !== 'Tab') return;
    const controls = form.hidden
      ? [copy, codeEl, done].filter((control) => !control.disabled)
      : [...form.elements].filter((control) => ['INPUT', 'SELECT', 'BUTTON'].includes(control.tagName) && !control.disabled);
    const first = controls[0];
    const last = controls.at(-1);
    if (first && last && (event.shiftKey ? document.activeElement === first : document.activeElement === last)) {
      event.preventDefault();
      (event.shiftKey ? last : first).focus();
    }
  });
  codeEl.addEventListener('focus', () => {
    if (codeEl.textContent === '') return;
    const range = document.createRange();
    range.selectNodeContents(codeEl);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  });
  copy.addEventListener('click', async () => {
    const text = codeEl.textContent;
    if (text === '') return;
    let copied = false;
    try {
      await navigator.clipboard.writeText(text);
      copied = true;
    } catch {
      // Offer manual copying when clipboard access is unavailable.
    }
    if (dialog.open && codeEl.textContent === text) {
      dialog.querySelector('[data-capture-copy-status]').textContent = copied
        ? 'Pairing code copied.'
        : 'Could not copy automatically. The pairing code is selected. Press Ctrl+C or Command+C to copy it.';
      if (!copied) {
        codeEl.focus();
      }
    }
  });
}

function drawAgents(listed) {
  agentsShown.clear();
  const box = document.querySelector('[data-agents]');
  const state = document.querySelector('[data-agents-state]');
  const agents = listed.result === 'listed' ? listed.agents : null;
  state.textContent = agents === null ? 'The agents could not be loaded.' : agents.length === 0 ? 'No agent is made yet.' : '';
  state.hidden = state.textContent === '';
  box.replaceChildren(...(agents ?? []).map(agentRow));
}

function settingsField(id, title, description, control) {
  const help = `${id}-help`;
  control.setAttribute('id', id);
  control.setAttribute('aria-describedby', help);
  return el(
    'div',
    { class: 'settings-row' },
    el('div', { class: 'settings-label' }, el('label', { class: 'settings-title', for: id, text: title }), el('p', { class: 'settings-description', id: help, text: description })),
    el('div', { class: 'settings-control' }, control),
  );
}

const AGENT_LEVEL_WORDS = { read: 'Read', prepare: 'Prepare', act: 'Act for you' };

function agentSetSaved(answer) {
  return ['changed', 'act_granted', 'act_removed'].includes(answer.result);
}

function agentRow(agent) {
  const title = `agent-${agent.id}`;
  let saved = { level: agent.level, on: agent.on };
  const pending = agentsBusy.get(agent.id);
  const level = el('select', { 'aria-label': `Level of ${agent.name}` }, ...Object.entries(AGENT_LEVEL_WORDS).map(([value, text]) => el('option', { value, selected: agent.level === value, text })));
  const access = el('button', { type: 'button', class: 'agent-switch', role: 'switch', 'aria-label': `Access for ${agent.name}` });
  const word = el('span', { 'aria-hidden': 'true' });
  access.append(word);
  const said = el('p', { class: 'agent-said settings-description', role: 'status' });
  const save = el('button', { type: 'button', class: 'button', 'data-agent-save': '', 'aria-label': `Save changes for ${agent.name}`, text: 'Save' });
  const levelWord = el('span', { text: AGENT_LEVEL_WORDS[saved.level] });
  let on = pending?.on ?? saved.on;
  const update = () => {
    access.setAttribute('aria-checked', String(on));
    word.textContent = on ? 'On' : 'Off';
    save.hidden = !agentsBusy.has(agent.id) && level.value === saved.level && on === saved.on;
  };
  level.addEventListener('change', update);
  access.addEventListener('click', () => {
    if (!agentsBusy.has(agent.id)) {
      on = !on;
      update();
    }
  });
  save.addEventListener('click', () => {
    if (!save.hidden) {
      const request = {};
      if (level.value !== saved.level) request.level = level.value;
      if (on !== saved.on) request.on = on;
      void setAgent(agent.id, request, { level: level.value, on });
    }
  });
  const lock = (busy) => {
    level.disabled = busy;
    access.disabled = busy;
    save.disabled = busy;
  };
  agentsShown.set(agent.id, {
    start() {
      lock(true);
      said.textContent = WAITING_LINE;
    },
    finish(answer) {
      lock(false);
      const didSave = agentSetSaved(answer);
      if (didSave) {
        saved = { level: answer.agent.level, on: answer.agent.on };
        level.value = saved.level;
        on = saved.on;
        levelWord.textContent = AGENT_LEVEL_WORDS[saved.level];
      }
      update();
      const saveState = didSave ? '' : answer === NO_ANSWER ? 'The install did not confirm the save.' : 'Changes were not saved.';
      said.textContent = [answer.result, answer.description, saveState, ADVICE[answer.result]].filter(Boolean).join(' ');
    },
  });
  if (pending !== undefined) {
    level.value = pending.level;
    lock(true);
    said.textContent = WAITING_LINE;
  }
  update();
  return el(
    'section',
    { class: 'settings-row agent-row', 'aria-labelledby': title, 'data-agent': agent.id },
    el(
      'div',
      { class: 'settings-label' },
      el('h3', { id: title, class: 'agent-name', text: agent.name }),
      el('p', { class: 'settings-description agent-meta' }, levelWord, ' · Last used ', agent.last_used_at === null ? 'never' : el('time', { datetime: agent.last_used_at, text: whenName(agent.last_used_at) }), ' · ', el('code', { class: 'agent-id', text: agent.id })),
    ),
    el('div', { class: 'settings-control agent-controls' }, level, access, save),
    said,
  );
}

// The agents whose change is on its way, each with its own request: a row's
// change is sent once, and its button is off until the install answers or the
// request fails. Signing out lets go of them all.
const agentsBusy = new Map();

// Each row on screen now can show the request and its answer after a redraw.
const agentsShown = new Map();

async function setAgent(id, request, choice) {
  if (agentsBusy.has(id)) {
    return;
  }
  agentsBusy.set(id, choice);
  agentsShown.get(id)?.start();
  const answer = await change('agent_set', { agent: id, ...request });
  // An answer after the person signed out writes nothing, and frees nothing:
  // the session after it keeps its own changes on their way.
  if (endedAnswer(answer)) {
    return;
  }
  agentsBusy.delete(id);
  const shown = handoffActToken(answer);
  agentsShown.get(id)?.finish(shown);
}

// A grant can finish in another view, or while the dialog is occupied.
// Keep each pending handoff only in this page's current session.
const agentTokenQueue = [];
const NEW_AGENT_RECOVERY = 'If you lose the token, create a new agent.';

function handoffActToken(answer) {
  if (answer.result !== 'act_granted' || typeof answer.token !== 'string') {
    return answer;
  }
  const { token, ...shown } = answer;
  agentTokenQueue.push({
    title: `Act granted for ${answer.agent.name}`,
    token,
    recovery: 'If you lose this token, lower the level and grant Act again.',
  });
  offerAgentToken();
  return shown;
}

function showAgentToken(dialog, { title, token, recovery = NEW_AGENT_RECOVERY }) {
  const form = dialog.querySelector('form');
  form.reset();
  form.querySelector('output').replaceChildren();
  form.hidden = true;
  dialog.querySelector('[data-agent-dialog-title]').textContent = title;
  dialog.querySelector('[data-agent-token]').textContent = token;
  dialog.querySelector('[data-agent-token-loss]').textContent = recovery;
  dialog.querySelector('[data-agent-created]').hidden = false;
  if (!dialog.open) {
    dialog.showModal();
  }
  dialog.querySelector('[data-agent-copy]').focus();
}

function offerAgentToken() {
  const dialog = document.querySelector('[data-agent-dialog]');
  if (agentTokenQueue.length > 0 && !dialog.open && !busy.has(dialog.querySelector('form'))) {
    showAgentToken(dialog, agentTokenQueue.shift());
  }
}

// The page owns the dialog across views. Dismissal and session end clear
// it, but a browser close while Create is on its way leaves the request.
function closeAgentDialog(restoreFocus = true) {
  const dialog = document.querySelector('[data-agent-dialog]');
  const form = dialog.querySelector('form');
  dialog.querySelector('[data-agent-token]').textContent = '';
  dialog.querySelector('[data-agent-token-loss]').textContent = NEW_AGENT_RECOVERY;
  dialog.querySelector('[data-agent-copy-status]').textContent = '';
  dialog.querySelector('[data-agent-created]').hidden = true;
  dialog.querySelector('[data-agent-dialog-title]').textContent = 'New agent';
  form.reset();
  form.querySelector('output').replaceChildren();
  form.dataset.requestId = '';
  form.hidden = false;
  if (dialog.open) {
    dialog.close();
  }
  if (restoreFocus) {
    const shown = Array.from(document.querySelectorAll('[data-view]')).find((view) => !view.hidden);
    if (shown?.getAttribute('data-view') === 'settings') {
      document.querySelector('[data-agent-new]').focus();
    } else if (shown !== undefined) {
      const target = shown.querySelector('h1') ?? shown;
      target.setAttribute('tabindex', '-1');
      target.focus();
    }
  }
}

function wireAgentDialog() {
  const dialog = document.querySelector('[data-agent-dialog]');
  const form = dialog.querySelector('form');
  const token = dialog.querySelector('[data-agent-token]');
  const copy = dialog.querySelector('[data-agent-copy]');
  const done = dialog.querySelector('[data-agent-done]');
  const dismiss = () => {
    if (!busy.has(form)) {
      closeAgentDialog(agentTokenQueue.length === 0);
      offerAgentToken();
    }
  };
  document.querySelector('[data-agent-new]').addEventListener('click', () => {
    if (!dialog.open && !busy.has(form)) {
      closeAgentDialog(false);
      offerAgentToken();
      dialog.showModal();
    }
  });
  dialog.querySelector('[data-agent-cancel]').addEventListener('click', dismiss);
  done.addEventListener('click', dismiss);
  dialog.addEventListener('cancel', (event) => {
    event.preventDefault();
    dismiss();
  });
  dialog.addEventListener('close', () => {
    // The event can arrive after the answer has already opened it again.
    if (!dialog.open && !busy.has(form)) {
      closeAgentDialog(false);
    }
  });
  dialog.addEventListener('keydown', (event) => {
    if (event.key !== 'Tab') {
      return;
    }
    const controls = form.hidden
      ? [copy, token, done]
      : [...form.elements].filter((control) => ['INPUT', 'SELECT', 'BUTTON'].includes(control.tagName) && !control.disabled);
    const first = controls[0];
    const last = controls.at(-1);
    if (event.shiftKey ? document.activeElement === first : document.activeElement === last) {
      event.preventDefault();
      (event.shiftKey ? last : first).focus();
    }
  });
  token.addEventListener('focus', () => {
    const range = document.createRange();
    range.selectNodeContents(token);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  });
  copy.addEventListener('click', async () => {
    const text = token.textContent;
    let copied = false;
    try {
      await navigator.clipboard.writeText(text);
      copied = true;
    } catch {
      // Offer manual copying when the browser refuses clipboard access.
    }
    if (dialog.open && token.textContent === text) {
      dialog.querySelector('[data-agent-copy-status]').textContent = copied ? 'Token copied.' : 'Could not copy automatically. The token is selected. Press Ctrl+C or Command+C to copy it.';
      if (!copied) {
        token.focus();
      }
    }
  });
}

function show(output, answer) {
  if (endedAnswer(answer)) {
    return;
  }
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

// What a form says while it waits for its answer.
export const WAITING_LINE = 'Waiting for the install to answer. If no answer comes, load the page again.';

// The forms whose answers can begin or end this device's session, and so set
// or clear its cookie. Only one of them is on its way at a time.
const SESSION_OPERATIONS = ['sign_in', 'password_set', 'sign_out'];

// The forms waiting for an answer.
const busy = new Set();

// Marks forms busy, or ready again: while busy a form's buttons are off and
// it is not sent again. A form is busy until its request is answered or fails.
function setBusy(forms, on) {
  for (const form of forms) {
    if (on) {
      busy.add(form);
    } else {
      busy.delete(form);
    }
    form.setAttribute('aria-busy', on ? 'true' : 'false');
    for (const button of form.querySelectorAll('button')) {
      button.disabled = on;
    }
  }
}

// A browser can move focus to its body when a pending form disables its
// submit button. Return it after the answer only if the person stayed here.
function restoreSubmitFocus(form, button, route) {
  if (button !== null && document.activeElement === document.body && location.hash === route && form.closest('[hidden]') === null) {
    button.focus();
  }
}

function showSortingRetry(form, retrying) {
  const button = form.querySelector('[data-sort-save]');
  const name = form.querySelector('label').textContent.toLowerCase();
  button.textContent = retrying ? 'Retry save' : button.dataset.sortSave || 'Save';
  button.setAttribute('aria-label', retrying ? `Retry save for ${name}` : button.dataset.sortSave || `Save ${name}`);
  // Enter in an edited field must not submit the previous choice. The
  // explicit Retry button sends only the already validated request.
  button.setAttribute('type', retrying ? 'button' : 'submit');
}

function sortingChoice(name, value) {
  if (name === 'handover_level') return HANDOVER_WORDS[value] ?? value;
  if (name === 'lanes') return value || 'clear preferred lanes';
  const unit = name === 'mail_check_minutes' ? 'minute' : 'day';
  return `${value} ${unit}${value === 1 ? '' : 's'}`;
}

async function submitSorting(form, input, submitButton, route, attempt) {
  const name = form.querySelector('[data-setting-now]').dataset.settingNow;
  const currents = sortingCurrents(name);
  const forms = currents.map((now) => now.closest('form'));
  const retrying = attempt !== undefined;
  if (attempt === undefined) {
    if (!Object.hasOwn(input, name)) {
      const output = form.querySelector('output');
      output.textContent = 'No change to save.';
      output.dataset.state = 'idle';
      return;
    }
    const control = form.querySelector(`[name="${name}"]`);
    attempt = { form, input: { ...input, request_id: crypto.randomUUID() }, typed: control.value };
  }
  const write = { session: drawn.session, retry: attempt };
  sortingWrites.set(name, write);

  const choice = sortingChoice(name, attempt.input[name]);
  setBusy(forms, true);
  for (const row of forms) {
    row.dataset.requestId = attempt.input.request_id;
    const output = row.querySelector('output');
    output.textContent = name === 'lanes' ? `Saving “${choice}”…` : 'Saving…';
    output.dataset.state = 'idle';
  }
  const answer = await send('settings_set', attempt.input, AbortSignal.timeout(SORTING_REPLY_TIMEOUT));
  if (!ownsSortingWrite(name, write)) return;
  setBusy(forms, false);
  const saved = answer.result === 'changed' || answer.result === 'already_so';
  // A same-ID success is kept with its write. Invalid input also settles
  // the exact attempt: settings validation depends only on its input.
  // Other retry refusals may occur before the install checks that ID.
  if (answer.result === 'unavailable' || (retrying && !saved && answer.result !== 'invalid_input')) {
    const refused = answer.result === 'unavailable' ? '' : ['Retry was refused.', answer.description].filter(Boolean).join(' ') + ' ';
    for (const row of forms) {
      showSortingRetry(row, true);
      const output = row.querySelector('output');
      output.textContent = `${refused}The earlier save could not be confirmed. Retry sends “${choice}”. Resolve that save before saving your current draft.`;
      output.dataset.state = 'error';
    }
    restoreSubmitFocus(form, submitButton, route);
    if (currents.some((now) => now.textContent === SORTING_CHECKING)) void refreshSortingCurrent(name, write, currents);
    return;
  }

  write.retry = undefined;
  if (saved) {
    // Only a read started after confirmation can verify Now. A read started
    // after submission could still have seen the value before the write landed.
    const version = String(++sortingCurrentVersion);
    for (const now of currents) {
      now.textContent = SORTING_CHECKING;
      now.dataset.currentVersion = version;
    }
  }
  for (const row of forms) {
    row.dataset.requestId = '';
    showSortingRetry(row, false);
    showSortingResult(row, name, attempt, answer, saved);
  }
  restoreSubmitFocus(form, submitButton, route);
  if (saved || currents.some((now) => now.textContent === SORTING_CHECKING)) void refreshSortingCurrent(name, write, currents);
}

function showSortingResult(form, name, attempt, answer, saved) {
  const output = form.querySelector('output');
  if (!saved) {
    const invalidLanes = answer.result === 'invalid_input' && name === 'lanes';
    const advice = invalidLanes ? 'Use up to 12 lanes of 30 characters each, with letters, numbers or hyphens.' : answer.description;
    output.textContent = ['Save was refused.', advice, ADVICE[answer.result]].filter(Boolean).join(' ');
    output.dataset.state = 'error';
    return;
  }
  const control = form.querySelector(`[name="${name}"]`);
  const badInput = control.validity?.badInput === true;
  const stillSubmitted = control.value === attempt.typed && !badInput;
  const hasDraft = form === attempt.form || form.dataset.sortEdited === 'true';
  // An edited blank lanes field is a draft that clears the saved lanes.
  const newerDraft = hasDraft && !stillSubmitted && (control.value !== '' || name === 'lanes' || badInput);
  // A sibling form without a draft must repeat the confirmed choice.
  if (name === 'lanes' && !hasDraft) control.value = attempt.typed;
  if (stillSubmitted) {
    form.dataset.sortEdited = 'false';
    // Keep saved lanes in the field so pressing Save again cannot clear them.
    if (name !== 'lanes') control.value = '';
  }
  const changed = answer.result === 'changed';
  const receipt = newerDraft ? (changed ? 'Earlier change saved.' : 'Earlier choice was already saved.') : (changed ? 'Saved.' : 'Already saved.');
  output.textContent = newerDraft ? `${receipt} Your newer change is unsaved.` : receipt;
  output.dataset.state = newerDraft ? 'saved-with-draft' : 'saved';
}

async function submit(form) {
  const output = form.querySelector('output');
  const agentDialog = 'agentCreate' in form.dataset ? document.querySelector('[data-agent-dialog]') : null;
  const captureDialog = 'capturePairForm' in form.dataset ? document.querySelector('[data-capture-dialog]') : null;
  if (agentDialog !== null && (!agentDialog.open || form.hidden)) {
    return;
  }
  if (captureDialog !== null && (!captureDialog.open || form.hidden || capturePairing.inFlight || capturePairing.codeShown)) {
    return;
  }
  // A form on its way is not sent again until it is answered, and while one
  // form that can change the session is on its way, none of them is sent.
  const together = SESSION_OPERATIONS.includes(form.dataset.operation)
    ? [...document.querySelectorAll('[data-view="settings"] form'), ...document.querySelectorAll('[data-view="start"] form')].filter((one) => SESSION_OPERATIONS.includes(one.dataset.operation))
    : [form];
  if (together.some((one) => busy.has(one))) {
    return;
  }
  const focused = document.activeElement;
  const submitButton = focused?.getAttribute('type') === 'submit' && focused.closest('form') === form ? focused : null;
  const route = location.hash;
  const fields = Array.from(form.elements)
    .filter((element) => element.name)
    .map((element) => ({ name: element.name, value: element.value, kind: element.dataset.kind ?? 'text', sendsEmpty: 'empty' in element.dataset, trims: 'trim' in element.dataset }));
  const input = inputOf(fields);
  if ('sortSetting' in form.dataset) {
    const name = form.querySelector('[data-setting-now]').dataset.settingNow;
    if (sortingWrites.get(name)?.retry === undefined) await submitSorting(form, input, submitButton, route);
    return;
  }
  if ('requestId' in form.dataset) {
    // The same ID is sent again until an answer arrives: rule 5 of the target map.
    form.dataset.requestId ||= crypto.randomUUID();
    input.request_id = form.dataset.requestId;
  }
  let capturePairReq = 0;
  if (captureDialog !== null) {
    capturePairReq = ++capturePairing.request;
    capturePairing.inFlight = true;
  }
  // An answer that comes back after the person signed out is let go: what
  // it says, such as a new agent's token, never reaches the screen. One that
  // ends the session has ended it already, so the form's own answer is all
  // that is shown.
  setBusy(together, true);
  output.replaceChildren(el('p', { class: 'muted', text: WAITING_LINE }));
  if (form.dataset.operation === 'sign_out') writer.cancelWait();
  // A sign-in, or the first password, decides the session: a refusal heard
  // meanwhile is kept until its answer (see `send`).
  const decides = form.dataset.operation === 'sign_in' ||
    (form.dataset.operation === 'password_set' && form.querySelector('[name="code"]') !== null);
  if (decides) beginning += 1;
  const answer = await send(form.dataset.operation, input);
  if (decides) {
    beginning -= 1;
    const began = !endedAnswer(answer) && beginsSession(form.dataset.operation, input, answer);
    const refusal = refusedWhileBeginning;
    refusedWhileBeginning = false;
    // The kept refusal is acted on only when this attempt began no session:
    // one that began has already taken away and wiped what it was for.
    if (refusal && !began && !endedAnswer(answer)) signInFirst();
  }
  setBusy(together, false);
  if (endedAnswer(answer)) {
    return;
  }
  const hasAgentToken = agentDialog !== null && answer.result === 'created' && typeof answer.token === 'string';
  if (agentDialog !== null && !agentDialog.open && !hasAgentToken) {
    closeAgentDialog(false);
    offerAgentToken();
    return;
  }
  if (captureDialog !== null) {
    if (capturePairReq !== capturePairing.request || !captureDialog.open) {
      // Dialog was closed or superseded while in flight: never overwrite or reopen it.
      if (capturePairReq === capturePairing.request) {
        capturePairing.inFlight = false;
      }
      return;
    }
    capturePairing.inFlight = false;
  }
  const hasCaptureCode = captureDialog !== null && answer.result === 'pair_this' && typeof answer.code === 'string';
  if (answer === NO_ANSWER) {
    // Nothing is known to have changed: the request ID is kept, to be sent again.
    show(output, answer);
    restoreSubmitFocus(form, submitButton, route);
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
  if (hasAgentToken) {
    showAgentToken(agentDialog, { title: 'Agent created', token: answer.token });
    if (readRoute().path === '/settings') {
      void rerender();
    }
    return;
  }
  if (hasCaptureCode) {
    showCaptureCode(captureDialog, answer, capturePairReq);
    if (readRoute().path === '/settings') {
      void rerender();
    }
    return;
  }
  show(output, handoffActToken(answer));
  if (answer.result !== 'signed_in' && answer.result !== 'set') {
    restoreSubmitFocus(form, submitButton, route);
  }
  // Once the person is signed in, the Brief is the next thing to see; after
  // the first password, set with the set-up code, the walk's next step.
  if (answer.result === 'signed_in') {
    view.agents = null;
    location.hash = '#/';
  } else if (answer.result === 'set' && form.querySelector('[name="code"]') !== null) {
    view.agents = null;
    location.hash = '#/start/mailbox';
  } else if (form.dataset.operation === 'agent_set' && agentSetSaved(answer)) {
    void rerender();
  } else if (['capture_set', 'capture_remove', 'line_set'].includes(form.dataset.operation) && ['changed', 'removed'].includes(answer.result)) {
    void rerender();
  } else if ('rerender' in form.dataset && (answer.result === 'changed' || answer.result === 'already_so' || answer.result === 'created')) {
    // Draw the walk's step again with the commands for the agent just made.
    if (answer.result === 'created') {
      view.walkAgent = typeof answer.agent?.name === 'string' ? answer.agent.name : null;
    }
    void rerender();
  }
}

// ---------------------------------------------------------------------------
// The first-run walk: one page for each step, and one that says what is set
// up. Every step but the password can be left for later; nothing is kept of a
// step that is skipped, so what each step shows is worked out each time from
// what the install says is there.

export const WALK_STEPS = ['signin', 'overview', 'mailbox', 'agent', 'lanes'];

// The lanes a matter's Lane offers: the ones the person picked first, then
// the others in use, each once.
export function laneChoices(picked, inUse) {
  return [...picked, ...inUse.filter((lane) => !picked.includes(lane))];
}

function counted(count, one, many) {
  return `${count} ${count === 1 ? one : many}`;
}

// What the walk's own page says of each step, from what four reads answered.
// A read that could not be answered says so, and is never shown as nothing.
export function startSteps(accounts, agents, settings, status) {
  const mailboxes = accounts.result === 'listed' ? accounts.accounts.filter((account) => account.state !== 'disconnected') : null;
  const connected = mailboxes?.filter((account) => account.state === 'connected') ?? [];
  const signIn = mailboxes?.filter((account) => account.state !== 'connected') ?? [];
  const made = agents.result === 'listed' ? agents.agents : null;
  const on = made?.filter((agent) => agent.on !== false) ?? [];
  const off = made?.filter((agent) => agent.on === false) ?? [];
  const lanes = settings.result === 'settings' ? settings.settings.lanes : null;
  const sorting = status.result === 'status' ? status.accounts : null;
  return [
    {
      step: 'mailbox',
      title: 'Mailboxes',
      state:
        mailboxes === null
          ? 'The mailboxes could not be loaded.'
          : mailboxes.length === 0
            ? 'No mailbox is connected yet.'
            : [
                connected.length === 0 ? null : `${counted(connected.length, 'mailbox', 'mailboxes')} connected: ${connected.map((mailbox) => mailbox.label).join(', ')}.`,
                signIn.length === 0 ? null : `Needs signing in again: ${signIn.map((mailbox) => mailbox.label).join(', ')}.`,
              ]
                .filter((line) => line !== null)
                .join(' '),
      done: connected.length > 0 && signIn.length === 0,
      attention: signIn.length > 0,
      href: signIn.length > 0 ? '#/accounts' : '#/start/mailbox',
      link: signIn.length > 0 ? 'Sign in again on Mailboxes' : connected.length > 0 ? 'Connect another' : 'Connect a mailbox',
    },
    {
      step: 'agent',
      title: 'Agents',
      state:
        made === null
          ? 'The agents could not be loaded.'
          : made.length === 0
            ? 'No agent is made yet.'
            : [
                on.length === 0 ? null : `${counted(on.length, 'agent', 'agents')}: ${on.map((agent) => agent.name).join(', ')}.`,
                off.length === 0 ? null : `Switched off: ${off.map((agent) => agent.name).join(', ')}.`,
              ]
                .filter((line) => line !== null)
                .join(' '),
      done: on.length > 0 && off.length === 0,
      attention: off.length > 0,
      href: off.length > 0 ? '#/settings' : '#/start/agent',
      link: off.length > 0 ? 'Switch it on in Settings' : made !== null && made.length > 0 ? 'Make another' : 'Make an agent',
    },
    {
      step: 'lanes',
      title: 'Lanes',
      state: lanes === null ? 'The lanes could not be loaded.' : lanes.length === 0 ? 'No lanes are picked yet.' : `Picked: ${lanes.map(laneName).join(', ')}.`,
      done: lanes !== null && lanes.length > 0,
      attention: false,
      href: '#/start/lanes',
      link: lanes !== null && lanes.length > 0 ? 'Change them' : 'Pick lanes',
    },
    {
      step: 'sorting',
      title: 'Sorting',
      state:
        sorting === null
          ? 'How the sorting stands could not be loaded.'
          : `To sort: ${sorting.reduce((sum, account) => sum + account.waiting, 0)}. Held: ${sorting.reduce((sum, account) => sum + account.held, 0)}.`,
      done: sorting !== null && sorting.length > 0 && sorting.every((account) => account.waiting === 0),
      attention: false,
      href: '#/',
      link: 'Open the Brief',
    },
  ];
}

// The commands for the local bridge, with this install's own address: the
// one run once to keep a new agent's token, and the one an agent's tool
// starts, with the agent's own name when it can be written into a command as
// it is. No token is ever written into one.
export function bridgeCommands(origin, name) {
  const named = typeof name === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name) ? name : '<its name>';
  return { keep: `node modules/cli/src/bin.ts --install ${origin} mcp --token`, serve: `node modules/cli/src/bin.ts mcp --agent ${named}` };
}

// The step of the walk an address shows.
function walkStep(path, params) {
  const asked = path === '/start' ? (params.get('signin') === '1' ? 'signin' : 'overview') : path.slice('/start/'.length);
  return WALK_STEPS.includes(asked) ? asked : 'overview';
}

async function renderStart(path, params, token) {
  const step = walkStep(path, params);
  for (const section of document.querySelectorAll('[data-view="start"] [data-step]')) {
    section.hidden = section.getAttribute('data-step') !== step;
  }
  // The steps beside the step shown, the one shown marked. They are not
  // offered before the password, the one step that cannot wait.
  document.querySelector('[data-walk-nav]').hidden = step === 'signin';
  for (const link of document.querySelectorAll('[data-walk-link]')) {
    link.setAttribute('aria-current', link.getAttribute('data-walk-link') === step ? 'step' : 'false');
  }
  if (step === 'mailbox') {
    document.querySelector('[data-start-return]').textContent = returnAddress();
  } else if (step === 'agent') {
    // The agent just made here, or else the name in the form.
    const name = view.walkAgent ?? document.querySelector('[data-view="start"] form[data-operation="agent_create"] input[name="name"]').value;
    const commands = bridgeCommands(location.origin, name);
    document.querySelector('[data-start-keep]').textContent = commands.keep;
    document.querySelector('[data-start-serve]').textContent = commands.serve;
  } else if (step === 'lanes') {
    const sortingVersion = ++sortingCurrentVersion;
    const settings = await call('settings_get');
    if (!latest(token)) {
      return;
    }
    const words = settingWords(settings);
    for (const now of sortingCurrents('lanes')) {
      showSortingCurrent(now, words, sortingVersion);
    }
  } else if (step === 'overview') {
    const [accounts, agents, settings, status] = await Promise.all([call('account_list'), call('agent_list'), call('settings_get'), call('sort_status')]);
    if (!latest(token)) {
      return;
    }
    document.querySelector('[data-steps]').replaceChildren(
      ...startSteps(accounts, agents, settings, status).map((line) =>
        el(
          'li',
          { class: `settings-row${line.done ? ' walk-done' : ''}${line.attention ? ' walk-attention' : ''}`, 'data-walk-step': line.step },
          el('div', { class: 'settings-label' }, el('h3', { class: 'settings-title', text: line.title }), el('p', { class: 'settings-description', text: line.state })),
          el('div', { class: 'settings-control' }, el('a', { class: 'button button-quiet', href: line.href, text: line.link })),
        ),
      ),
    );
  }
}

// ---------------------------------------------------------------------------
// Which view is shown.

// Which views an address shows. A matter opens beside the Brief on a wide
// screen, and on a page of its own otherwise.
// ---------------------------------------------------------------------------
// Mail. A mailbox's tabs, folders and labels beside its conversations, read
// live from Gmail through the four reads sources offers, and kept on this
// device only, for a day at most (mail.js). Every word is set as text; a
// mail's HTML is handed to the locked frame and to nothing else.

// What the Mail tab holds between draws.
// - `cache` is this sign-in's cache on this device, made once a session
//   (`cacheFor`) when `whoami` has given the sign-in's ID.
// - `rows` are the conversations this page has shown, by their ID, each with
//   when it was read from Gmail; `order` and `next` the page on screen;
//   `appended` tracks row IDs added by Show more, or null before any are added;
//   `labels` and when they were read, `labelsAt`.
// - `opened` lists the conversations opened, newest first. `pictures` holds
//   the messages whose outside pictures the person turned on, while their
//   conversation is shown; `busy` the messages asked for whole, until
//   answered; `moreView` the view whose Show more is on its way.
// - `view` counts the views of Mail: each drawing of an address is a new
//   one, and so is leaving Mail. `cuts` counts, for each mailbox, the times
//   it was disconnected or found signed in as another address. A request
//   carries the view, the mailbox and its cut, the session and the cache it
//   was asked for, and its answer touches nothing once any of them changed.
// - `warmed` is the session the reading ahead ran in, `warmRun` its run;
//   `poll`, `sweep` and `ends` the timers that ask what changed, take away
//   what is too old, and take away what is on screen when it turns a day old.
const mail = {
  cache: null,
  cacheFor: -1,
  claiming: null,
  pace: pacer(),
  accounts: [],
  account: null,
  place: 'primary',
  search: '',
  labels: null,
  labelsAt: 0,
  matters: new Map(),
  matterRead: 0,
  rows: new Map(),
  draftIds: new Map(),
  order: [],
  next: null,
  appended: null,
  thread: null,
  shown: null,
  opened: [],
  pictures: new Set(),
  busy: new Set(),
  plain: new Set(),
  moreView: -1,
  warmed: -1,
  warmRun: 0,
  listedIn: -1,
  view: 0,
  readyView: -1,
  listRead: 0,
  refreshCheck: null,
  replacingList: null,
  listInterrupted: false,
  cuts: new Map(),
  disconnects: 0,
  claims: 0,
  poll: 0,
  sweep: 0,
  sweepFor: -1,
  ends: 0,
  frames: new Map(),
  // Organising: the conversations picked on the page shown, and which place
  // or search they were picked in; the row the keys are on; the change on
  // its way to Gmail, of which there is one at a time; and whether the
  // label picker is open.
  picked: new Set(),
  pickedIn: null,
  cursor: null,
  changing: null,
  picking: false,
  // The conversations whose rows are on screen, in their order, as the last
  // draw drew them: the order can hold conversations Gmail listed but could
  // not read, which are not drawn and are never picked or changed.
  drawn: [],
  returnFocus: null,
  openIndex: -1,
  // For each mailbox, the conversations a change could not tell the outcome
  // of, read again from Gmail one by one until it says.
  uncertain: new Map(),
};

// Every 30 seconds while Mail is shown, and again when the window comes back,
// Gmail is asked what changed. Every 15 minutes, what is too old is taken away.
export const MAIL_POLL_MS = 30_000;
export const MAIL_EXPIRE_MS = 15 * 60_000;

// A cache that keeps and reads nothing: before this sign-in's cache is made,
// and after it is let go.
const NO_CACHE = mailCache(null);

const writer = mailWriter({ el, icon, call, notice: showNotice, scope: writeMailScope, readParent: writeMailParent,
  readOnly: writeMailReadOnly, updated: writeMailUpdated, expiryChanged: awaitTooOld,
  draftsHref: (account, parent) => mailHref({ account, place: 'drafts',
    ...(parent === undefined ? {} : { reply_thread: parent.thread, reply_parent: parent.message }) }),
  returnToMail: (account, thread) => { location.hash = mailHref({ account, place: 'primary' }, thread); },
  returnToAdoptedReply(account, thread, message, adoption) {
    const previous = briefMailLaunch;
    const session = drawn.session;
    const back = previous?.session === session && previous.account === account && previous.thread === thread &&
      previous.message === message ? previous.back : null;
    const route = mailHref({ account, place: 'primary' }, thread);
    briefMailLaunch = { route, back, session, account, thread, message, adoption };
    location.hash = route;
  } });

// Projects & Goals, and the project on a matter's Details, drawn by
// projects.js through this screen's own call, change and notice. A linked
// matter opens on its own address, where its Source is.
const projects = projectsView({ el, icon, call, change, notice: showNotice, advice: ADVICE, ended: endedAnswer,
  openMatter: (matter) => { location.hash = `#/matter/${encodeURIComponent(matter)}`; } });
const projectOnMatter = projectPicker({ el, call, change, notice: showNotice, advice: ADVICE, ended: endedAnswer });
const calendarOnMatterView = calendarOnMatter({ el, call, notice: showNotice, advice: ADVICE, ended: endedAnswer,
  accountName: (account) => view.labels.get(account) ?? 'Your account',
  openFromSummary: rememberMatterLink });

function mailRecoveryRoute(account) {
  const { path, params } = readRoute();
  if (path !== '/mail' || params.get('place') !== 'drafts' || params.get('account') !== account || params.has('search')) return null;
  const thread = params.get('reply_thread');
  const message = params.get('reply_parent');
  return GMAIL_MESSAGE_ID.test(thread ?? '') && GMAIL_MESSAGE_ID.test(message ?? '') ? { thread, message } : null;
}

function writeMailScope() {
  const box = mailboxShown();
  if (box === null) return null;
  const fence = mailFence();
  const valid = () => cacheHolds(fence);
  const sendHere = (replyThread) => {
    // A save can answer after navigation changed the URL and before its
    // hashchange handler parks the editor.
    const { path, params } = readRoute();
    return viewsFor(path, false).mail && (params.get('account') ?? mail.account) === box.id &&
      (replyThread === null || path === `/mail/thread/${replyThread}`);
  };
  return { account: box.id, address: box.address, canChange: box.can_change !== false, cache: cacheOf(fence), valid,
    thread: () => mail.thread, visible: () => valid() && box.id === mail.account && mailShown(), sendHere,
    recovery: () => mailRecoveryRoute(box.id) };
}

async function writeMailParent(thread, id) {
  const fence = mailFence();
  const answer = await mailRead('thread_get', { account: fence.account, thread, open: id }, fence);
  return answer?.result === 'thread' ? answer.messages.find((message) => message.id === id) : null;
}

function mailReadOnlyNodes(tag = 'p') {
  return [el(tag, { class: 'mail-read-only', 'data-mail-read-only': '', text: 'Sign in to Google again to let Diligent change this mailbox.' }),
    el('a', { class: 'button button-main', href: '#/accounts', 'data-mail-sign-in-again': '', text: 'Sign in to Google again' })];
}

function writeMailReadOnly(account) {
  mail.accounts = mail.accounts.map((one) => one.id === account ? { ...one, can_change: false } : one);
  const notice = document.querySelector('[data-mail-state]');
  notice.replaceChildren(...mailReadOnlyNodes('span'));
  notice.hidden = false;
}

function writeMailUpdated(area, previous = null) {
  if (previous !== null) {
    if (area.account === mail.account) mail.rows.delete(previous);
    void area.cache.remove('row', area.account, previous);
  }
  if (area.visible() && mail.place === 'drafts') void refreshMail(mailFence(), true);
}

function openMailDraft(event, row) {
  if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey || typeof row.draft !== 'string') return;
  event.preventDefault();
  void writer.openDraftRow(row.draft, row.thread, event.currentTarget);
}

// The other tabs of this browser, told when this one replaces or ends its
// session or disconnects a mailbox.
let mailChannel = null;

function tellTabs(message) {
  try {
    mailChannel?.postMessage(message);
  } catch {
    // A tab that cannot be told learns at its next answer that no one is signed in.
  }
}

// This sign-in's cache, made once a session: `whoami` gives the sign-in's
// ID, and the store is claimed for it, a store of any other sign-in being
// deleted first. NO_CACHE when the person is not signed in, or the session
// ended meanwhile.
async function ensureMailCache(session) {
  if (mail.cache !== null && mail.cacheFor === session) {
    return mail.cache;
  }
  if (mail.claiming?.session === session) {
    return mail.claiming.promise;
  }
  const page = document;
  const claim = mail.claims;
  const promise = (async () => {
    const who = await call('whoami');
    if (endedAnswer(who) || who.result !== 'you' || typeof who.signin !== 'string' || session !== drawn.session || !samePage(page)) {
      return NO_CACHE;
    }
    const cache = mailCache(deviceBackend(window, who.signin), undefined, () => mailLost(cache));
    await cache.claim();
    if (!samePage(page)) {
      return NO_CACHE;
    }
    if (session !== drawn.session || claim !== mail.claims) {
      // Signed out, here or in another tab, while the store was being
      // claimed: the store it claimed goes too.
      await cache.wipe();
      return NO_CACHE;
    }
    mail.cache = cache;
    mail.cacheFor = session;
    return cache;
  })();
  mail.claiming = { session, promise };
  return promise;
}

// The cache of the session on screen, or one that keeps nothing.
function mailCacheNow() {
  return mail.cache ?? NO_CACHE;
}

// The parts of the screen Mail draws, emptied.
function clearMailScreen(switching = false) {
  writer.forget(switching);
  closeMailPlaces();
  for (const selector of ['[data-mail-places]', '[data-mail-thread]', '[data-mail-rows]', '[data-mail-box]', '[data-mail-actions]']) {
    document.querySelector(selector).replaceChildren();
  }
  for (const selector of ['[data-mail-state]', '[data-mail-reading-state]', '[data-mail-empty]']) {
    const line = document.querySelector(selector);
    line.textContent = '';
    line.hidden = true;
  }
  for (const selector of ['[data-mail-layout]', '[data-mail-reading]', '[data-mail-more]', '[data-mail-box-row]', '[data-mail-actions]']) {
    document.querySelector(selector).hidden = true;
  }
  document.querySelector('[data-mail-place-title]').textContent = '';
  document.querySelector('[data-mail-heading-place]').textContent = '';
  document.querySelector('[data-mail-places-current]').textContent = '';
  document.querySelector('[data-mail-places-count]').textContent = '';
  document.querySelector('[data-mail-places-toggle]').setAttribute('aria-label', 'Tabs, folders and labels');
  document.querySelector('[data-mail-status-text]').textContent = '';
  document.querySelector('[data-mail-words]').value = '';
}

// What this page holds of the mailbox on screen, let go.
function resetMailbox() {
  clearTimeout(mail.ends);
  Object.assign(mail, { account: null, labels: null, labelsAt: 0, matters: new Map(), rows: new Map(), order: [], next: null, thread: null, shown: null, opened: [], pictures: new Set(), busy: new Set(), plain: new Set(), moreView: -1, readyView: -1, ends: 0, frames: new Map(), picked: new Set(), pickedIn: null, cursor: null, changing: null, picking: false, drawn: [], returnFocus: null, openIndex: -1 });
  mail.draftIds.clear();
}

// The same, and the view on screen ended: nothing asked for it is drawn or kept after.
function forgetMailbox() {
  resetMailbox();
  mail.view += 1;
}

// Clear this page's mail. A tab that ends its own session also deletes the
// shared store and notifies peers. A delete that fails or is blocked leaves
// the store marked for deletion when next opened.
function forgetMail({ fromPeer, confirmedSignOut, proof, signin, refused }) {
  clearTimeout(mail.poll);
  clearTimeout(mail.sweep);
  const cache = mail.cache;
  mail.claims += 1;
  if (!fromPeer || confirmedSignOut) {
    if (cache !== null) void cache.wipe();
    else if (signin !== null) void wipeDevice(window, signin);
    else if (refused) {
      const session = drawn.session;
      void wipeDevice(window, null, async () => {
        if (session !== drawn.session || beginning > 0) return false;
        const answer = await send('whoami', {}, undefined, undefined, { checkSignedOut: true });
        return session === drawn.session && beginning === 0 && answer.result === 'not_signed_in';
      });
    }
  } else {
    cache?.drop();
  }
  if (!fromPeer) {
    tellTabs(confirmedSignOut ? { kind: 'signed-out', confirmed: true, proof } : { kind: 'signed-out', proof });
  }
  forgetMailbox();
  Object.assign(mail, { cache: null, cacheFor: -1, claiming: null, pace: pacer(), accounts: [], place: 'primary', search: '', warmed: -1, listedIn: -1, cuts: new Map(), poll: 0, sweep: 0, sweepFor: -1, uncertain: new Map() });
  clearMailScreen();
  document.querySelector('[data-mail-status]').hidden = true;
}

// This page's mail let go, its memory and its screen, and its cache too,
// leaving the store as it is: when another tab signed out, or the store
// turned out to be another sign-in's or gone. A Mail view shown is drawn
// again, which asks who is signed in.
function letGoOfMail() {
  mail.cache?.drop();
  mail.claims += 1;
  forgetMailbox();
  Object.assign(mail, { cache: null, cacheFor: -1, claiming: null, accounts: [], listedIn: -1, uncertain: new Map() });
  clearMailScreen();
  if (!document.querySelector('[data-view="mail"]').hidden) {
    void rerender();
  }
}

// The store was found to be another sign-in's, or gone.
function mailLost(cache) {
  if (mail.cache === cache) {
    letGoOfMail();
  }
}

// What another tab said.
function heardFromTabs(message) {
  const signedOutHere = viewProof !== null && message?.kind === 'signed-out' && message.proof === viewProof;
  if (signedOutHere && message.confirmed === true) {
    forgetSession({ fromPeer: true, confirmedSignOut: true });
    const session = drawn.session;
    // The browser may have signed in again before this message arrived.
    void call('whoami').then((answer) => {
      if (session !== drawn.session) return;
      if (answer.result === 'you') {
        void rerender();
      } else {
        location.hash = SIGN_IN_FIRST;
      }
    });
  } else if (signedOutHere) {
    letGoOfMail();
    if (hostedSms) void revalidateSms();
  } else if (message?.kind === 'disconnected' && typeof message.account === 'string') {
    void mailDisconnected(message.account, false);
  }
}

// A mailbox disconnected, here or in another tab: its mail is taken off this
// device, out of this page's memory and off the screen at once; the
// mailboxes are listed again before Mail is next drawn; and nothing asked
// for it before writes or draws anything.
async function mailDisconnected(account, tell) {
  mail.disconnects += 1;
  mail.cuts.set(account, (mail.cuts.get(account) ?? 0) + 1);
  mail.listedIn = -1;
  mail.uncertain.delete(account);
  mail.accounts = mail.accounts.filter((one) => one.id !== account);
  writer.disconnect(account);
  if (mail.account === account) {
    forgetMailbox();
    clearMailScreen(true);
  }
  if (tell) {
    tellTabs({ kind: 'disconnected', account });
  }
  const cache = mail.cache ?? (tell ? await ensureMailCache(drawn.session) : null);
  await cache?.wipeAccount(account, true);
}

// The mailboxes as `account_list` gave them, checked: a disconnected one has
// its mail taken off this device and is written no more; a connected one may
// be written again; and one signed in again as another address keeps none of
// the first's mail. The Mail view and the reading ahead both check so.
async function checkMailboxes(accounts, cache, heard = mail.disconnects) {
  for (const account of accounts) {
    // A disconnect heard since the list was asked for: the list is out of date.
    if (heard !== mail.disconnects) {
      return false;
    }
    if (account.state === 'disconnected') {
      mail.cuts.set(account.id, (mail.cuts.get(account.id) ?? 0) + 1);
      writer.disconnect(account.id);
      await cache.wipeAccount(account.id, true);
      continue;
    }
    await cache.unbar(account.id);
    const kept = await cache.get('mark', account.id, 'address');
    if (kept !== null && kept.data !== account.address) {
      mail.cuts.set(account.id, (mail.cuts.get(account.id) ?? 0) + 1);
      writer.invalidate(account.id);
      await cache.wipeAccount(account.id);
    }
    await cache.put('mark', account.id, 'address', account.address);
  }
  return heard === mail.disconnects;
}

// What a request for Mail carries: the session, the page, the view it was
// asked for (or the run of the reading ahead), the mailbox and its cut, and
// the cache. `holds` says whether all of them are still so.
function mailFence(account = mail.account) {
  return { session: drawn.session, page: document, view: mail.view, account, cut: mail.cuts.get(account) ?? 0, cache: mail.cache };
}

// A numbered list read can commit only while it is the latest one in this
// view. Reads of the conversation, and changes already sent, keep their own
// view fence so a list refresh cannot cancel them.
function mailListFence(fence) {
  return { ...fence, listRead: ++mail.listRead };
}

// A change or Show more can take the list number from a first-page read.
// Remember the missing read even if its obsolete answer has returned.
function interruptMailList(fence) {
  if (mail.replacingList === mail.listRead || mail.refreshCheck?.listRead === mail.listRead) {
    mail.listInterrupted = true;
  }
  return mailListFence(fence);
}

function holds(fence) {
  if (fence.session !== drawn.session || !samePage(fence.page) || fence.cache !== mail.cache) {
    return false;
  }
  if ((mail.cuts.get(fence.account) ?? 0) !== fence.cut) {
    return false;
  }
  if (fence.warm !== undefined) {
    return fence.warm === mail.warmRun;
  }
  // A read for the mailbox itself, whatever view is shown.
  return fence.mailbox === true || (fence.view === mail.view && fence.account === mail.account &&
    (fence.listRead === undefined || fence.listRead === mail.listRead) &&
    (fence.refreshCheck === undefined || fence.refreshCheck === mail.refreshCheck));
}

function mailboxFence(account) {
  return { session: drawn.session, page: document, mailbox: true, account, cut: mail.cuts.get(account) ?? 0, cache: mail.cache };
}

// Each conversation a change could not tell the outcome of is read again from
// Gmail by its own ID, with `thread_get`, whatever place or page its row came
// from: what Gmail says goes into its row, in this page's memory and on this
// device, and the place on screen is drawn again from its own order. One Gmail
// says is gone leaves. One whose read fails too keeps its row as it was, and
// is read again at the next refresh.
async function readUncertain(account) {
  const waiting = mail.uncertain.get(account);
  if (waiting === undefined || waiting.size === 0) {
    return;
  }
  const fence = mailboxFence(account);
  const cache = cacheOf(fence);
  let drawAgain = false;
  for (const thread of [...waiting]) {
    const read = await mailRead('thread_get', { account, thread, formatted: true }, fence);
    if (read === null || !holds(fence)) {
      return;
    }
    if (read.result === 'thread') {
      const at = Date.now();
      const row = rowFromThread(read);
      const stamped = stampThread(read, at);
      await cache.put('row', account, thread, row, at);
      await cache.put('thread', account, thread, stamped, threadReadAt(stamped));
      if (!holds(fence)) {
        return;
      }
      waiting.delete(thread);
      if (mail.account === account) {
        mail.rows.set(thread, { row, read_at: at });
        if (mail.thread === thread) {
          drawThread(joinThread(mail.shown, read, at));
        }
      }
      drawAgain = true;
    } else if (read.result === 'gone') {
      await cache.remove('row', account, thread);
      await cache.remove('thread', account, thread);
      if (!holds(fence)) {
        return;
      }
      waiting.delete(thread);
      if (mail.account === account) {
        mail.rows.delete(thread);
        mail.order = mail.order.filter((one) => one !== thread);
      }
      drawAgain = true;
    }
  }
  if (drawAgain && mail.account === account && mail.readyView === mail.view) {
    const now = mailFence();
    void placeRows(now, mail.order).then((rows) => drawMailRows(rows, now));
  }
}

function cacheOf(fence) {
  return fence.cache ?? NO_CACHE;
}

// Leaving Mail ends its view: nothing asked for it is drawn or kept after.
function mailLeft() {
  closeAttachmentAccess();
  writer.leave();
  closeMailPlaces();
  mail.view += 1;
  mail.pictures = new Set();
}

// The line of the Mail tab's status bar: how fresh what it shows is.
function mailStatus(text) {
  document.querySelector('[data-mail-status-text]').textContent = text;
}

function mailWhenRead(at) {
  return new Date(at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
}

// Whether the page a read began on is still the one shown: a read of a page
// that is gone does nothing more.
function samePage(page) {
  return typeof document !== 'undefined' && document === page;
}

// A read for one view, paced so the device keeps under its share of the
// mailbox's quota (mail.js). A wait Gmail asked for holds every read until it
// has passed. Null when the view, the mailbox or the session is no longer the
// one it was asked for, checked before anything else.
async function mailRead(operation, input, fence) {
  const wait = mail.pace.waitFor(operation === 'mail_list' ? 1_010 : operation === 'thread_get' ? 340 : 50);
  if (wait > 0) {
    await new Promise((resolve) => setTimeout(resolve, wait));
  }
  if (!holds(fence)) {
    return null;
  }
  const answer = await call(operation, input);
  if (endedAnswer(answer) || !holds(fence)) {
    return null;
  }
  mail.pace.spend(mailCost(operation, answer, input));
  if (answer.result === 'rate_limited') {
    mail.pace.hold(answer.wait_seconds ?? 60);
  } else if (Number.isInteger(answer.wait_seconds)) {
    mail.pace.hold(answer.wait_seconds);
  }
  return answer;
}

// One row this page holds in memory, or null when it holds none or it was
// read from Gmail a day ago, which is then let go.
function memRow(thread) {
  const held = mail.rows.get(thread);
  if (held === undefined) {
    return null;
  }
  if (tooOld(held.read_at, Date.now())) {
    mail.rows.delete(thread);
    return null;
  }
  return held.row;
}

// Reads one place's first page from Gmail, telling it which conversations
// this device holds at their change numbers, and keeps what came back. The
// rows Gmail named the same keep when they were read. Null when it could not,
// or the request's view went meanwhile.
async function listPlace(fence, key, mark) {
  const cache = cacheOf(fence);
  const account = fence.account;
  const kept = await cache.get('place', account, key);
  const known = await cache.known(account, kept?.data.order ?? (fence.warm === undefined ? [...mail.rows.keys()].slice(0, 50) : []));
  const asked = await mailRead('mail_list', { account, ...placeInput(key), ...(known === '' ? {} : { known }) }, fence);
  if (asked === null || asked.result !== 'listed') {
    return asked;
  }
  if (!holds(fence)) {
    return null;
  }
  await cache.putMany('row', account, asked.rows.map((row) => [row.thread, row]));
  if (!holds(fence)) {
    return null;
  }
  const drafts = key === 'drafts' ? { draftIds: pairsForDrafts(asked.rows) } : {};
  await cache.put('place', account, key, { order: asked.order, next: asked.next, mark, ...drafts });
  return holds(fence) ? asked : null;
}

// The live Drafts join belongs to that place. A read for All Mail can replace
// the shared conversation row without knowing anything about its draft ID.
function pairsForDrafts(rows) {
  return rows.flatMap((row) => typeof row.draft === 'string' ? [[row.thread, row.draft]] : []);
}

// The rows of a page, from this page's memory or this device, in the page's
// order, none read from Gmail a day ago. They join this page's memory only
// while the view they were asked for stands.
async function placeRows(fence, order, fresh) {
  const missing = order.filter((thread) => !fresh?.has(thread) && memRow(thread) === null);
  const held = await cacheOf(fence).getMany('row', fence.account, missing);
  const keep = holds(fence);
  const rows = [];
  for (const thread of order) {
    const row = fresh?.get(thread) ?? memRow(thread) ?? held.get(thread)?.data ?? null;
    if (row === null) {
      continue;
    }
    if (keep && !fresh?.has(thread) && !mail.rows.has(thread)) {
      mail.rows.set(thread, { row, read_at: held.get(thread).read_at });
    }
    rows.push(row);
  }
  return rows;
}

// The Mail view: the mailbox, its places, the page of the place on screen
// from this device at once, then what Gmail says now; and a conversation when
// one is open. Each drawing is a view of its own.
async function renderMail(path, params) {
  const session = drawn.session;
  const launch = briefMailLaunch?.session === session && briefMailLaunch.route === location.hash ? briefMailLaunch : null;
  const page = document;
  mail.view += 1;
  mail.listInterrupted = false;
  mail.appended = null;
  const viewNow = mail.view;
  const here = () => session === drawn.session && mail.view === viewNow && samePage(page);
  const search = (params.get('search') ?? '').trim();
  const key = search === '' && isPlaceKey(params.get('place')) ? params.get('place') : 'primary';
  const pickedIn = search === '' ? key : `search:${search}`;
  const thread = path.startsWith('/mail/thread/') ? path.slice('/mail/thread/'.length) : null;
  const prevThread = mail.thread;
  const reading = document.querySelector('[data-mail-reading]');
  const active = document.activeElement;
  const inFrame = screenIs(WIDE);
  const openingFromRow = inFrame && thread !== null && thread !== prevThread &&
    active?.classList?.contains('mail-row-link') && active.getAttribute('data-mail-row-thread') === thread;
  mail.returnFocus = null;
  const canReturnFocus = active?.closest?.('[data-mail-reading]') || (!inFrame && (!active || active === page.body));
  if (thread === null && prevThread !== null && canReturnFocus) {
    const index = mail.drawn.indexOf(prevThread);
    mail.returnFocus = { view: viewNow, thread: prevThread, index: index >= 0 ? index : mail.openIndex };
  }
  if (thread !== null && thread !== prevThread) {
    mail.openIndex = mail.drawn.indexOf(thread);
  }
  closeAttachmentAccess();
  writer.leave(thread, params.get('account') ?? mail.account);
  layoutMailHeader();
  if (mail.pickedIn !== pickedIn || (params.has('account') && params.get('account') !== mail.account)) {
    mail.picked.clear();
    mail.cursor = null;
    mail.picking = false;
    mail.drawn = [];
    mail.matters.clear();
    document.querySelector('[data-mail-rows]').inert = true;
    drawMailActions();
  }
  if (mail.thread !== thread) {
    writer.threadActions(null);
    mail.thread = null;
    mail.shown = null;
    mail.frames = new Map();
    document.querySelector('[data-mail-reading]').hidden = true;
    document.querySelector('[data-mail-thread]').replaceChildren();
    // Parking an inline reply can return focus into the reader just cleared.
    if (active?.closest('[data-mail-places-toggle]')) active.focus({ preventScroll: true });
  }
  resetMore();
  const cache = await ensureMailCache(session);
  if (!here()) {
    return;
  }
  const state = document.querySelector('[data-mail-state]');
  // The mailboxes are asked for once a session, and again after one was
  // disconnected, so switching between places asks nothing before it draws.
  // A list asked for before a disconnect was heard is let go, before it
  // touches anything, and asked for again.
  for (let tries = 0; mail.listedIn !== session; tries += 1) {
    const heard = mail.disconnects;
    const listed = await call('account_list');
    if (endedAnswer(listed) || !here()) {
      return;
    }
    if (heard !== mail.disconnects && tries < 3) {
      continue;
    }
    if (listed.result !== 'listed') {
      say(state, listed);
      document.querySelector('[data-mail-layout]').hidden = true;
      return;
    }
    const current = await checkMailboxes(listed.accounts, cache, heard);
    if (!here()) {
      return;
    }
    if (!current && tries < 3) {
      continue;
    }
    mail.accounts = listed.accounts.filter((account) => account.state !== 'disconnected');
    mail.listedIn = session;
  }
  if (mail.accounts.length === 0) {
    state.replaceChildren(el('span', { text: 'No mailbox is connected. ' }), el('a', { href: '#/start/mailbox', text: 'Set up' }));
    state.hidden = false;
    document.querySelector('[data-mail-layout]').hidden = true;
    return;
  }
  const requested = mail.accounts.find((one) => one.id === params.get('account'));
  if (path === '/mail' && key === 'drafts' && (params.has('reply_thread') || params.has('reply_parent')) &&
      (requested === undefined || mailRecoveryRoute(requested.id) === null)) {
    state.textContent = 'The mailbox or original for this reply is unavailable. Go back and open Reply again.';
    state.hidden = false;
    document.querySelector('[data-mail-layout]').hidden = true;
    return;
  }
  if (launch !== null && requested?.id !== launch.account) {
    briefMailLaunch = null;
    state.replaceChildren(el('span', { text: 'The mailbox for this reply is unavailable. ' }));
    if (launch.back !== null) state.append(el('a', { href: launch.back, text: 'Back to Brief' }));
    state.hidden = false;
    document.querySelector('[data-mail-layout]').hidden = true;
    return;
  }
  const account = requested ?? mail.accounts[0];
  if (mail.account !== account.id) {
    // Another mailbox: nothing of the one before stays on the screen, its
    // rows or its conversation, while this one is read.
    resetMailbox();
    clearMailScreen(true);
  }
  mail.account = account.id;
  const fence = mailListFence(mailFence(account.id));
  mail.place = search === '' ? key : '';
  writer.enter(mail.place, thread);
  mail.search = search;
  const back = reading.querySelector('[data-mail-back]');
  back.setAttribute('href', launch?.back ?? mailHref(mailWhere()));
  back.querySelector('[data-mail-back-label]').textContent = launch?.back ? 'Back to Brief' : 'Close';
  mail.pickedIn = pickedIn;
  state.hidden = true;
  document.querySelector('[data-mail-layout]').hidden = false;
  drawMailBoxes();
  document.querySelector('[data-mail-words]').value = search;
  if (!cache.keeps) {
    state.textContent = 'This device is not keeping mail, so each list is read from Gmail when it is shown.';
    state.hidden = false;
  }
  // The places, from this device first.
  const labels = await cache.get('labels', account.id, 'labels');
  if (!holds(fence)) {
    return;
  }
  if (labels !== null) {
    mail.labels = labels.data;
    mail.labelsAt = labels.read_at;
  } else if (mail.labels !== null && tooOld(mail.labelsAt, Date.now())) {
    mail.labels = null;
  }
  drawPlaces();
  reading.hidden = thread === null;
  if (openingFromRow && (document.activeElement === active || document.activeElement === document.body)) {
    reading.focus({ preventScroll: true });
  }
  // The page on screen, from this device at once.
  const place = mail.place === '' ? null : await cache.get('place', account.id, mail.place);
  if (!holds(fence)) {
    return;
  }
  mail.draftIds = new Map(place?.data.draftIds);
  if (place !== null) {
    const rows = await placeRows(fence, place.data.order);
    if (!holds(fence)) {
      return;
    }
    mail.order = place.data.order;
    mail.next = place.data.next;
    drawMailRows(rows, fence, thread);
    mailStatus(`From this device, as Gmail had it at ${mailWhenRead(place.read_at)}. Checking Gmail…`);
    void readMailMatters(mailFence());
  } else {
    mail.order = [];
    mail.next = null;
    drawMailRows(null, fence);
    mailStatus('Reading from Gmail…');
  }
  if (thread !== null) {
    const threadFence = mailFence();
    const opened = openThread(threadFence, thread);
    if (launch !== null && !launch.opening) {
      launch.opening = true;
      void opened.then(() => {
        if (!here() || briefMailLaunch !== launch || location.hash !== launch.route || !holds(threadFence)) {
          launch.opening = false;
          return;
        }
        if (threadFence.account !== launch.account) return;
        return writer.beginBriefReply(launch.thread, launch.message, back, launch.adoption, launch.verifySent);
      });
    }
  }
  await refreshMail(mailFence(), false, place === null);
  startMailTimers(session);
}

// Asks Gmail what changed and reads the page on screen again only when it
// must: a search always, a place when anything changed since it was read
// here, or it was read long enough ago. The open conversation is read again
// when it changed, and closed when it is gone. Then the labels when anything
// changed. All of it for the view it was asked for.
async function refreshMail(viewFence, again = false, readMarks = true) {
  if (viewFence.account === null || viewFence.view !== mail.readyView || !holds(viewFence)) {
    return;
  }
  if (mail.listInterrupted && (mail.moreView === mail.view || mail.changing?.view === mail.view)) {
    return;
  }
  // A freshness check observes the list number without advancing it. It
  // can replace an older check while leaving a pending draw alone.
  const check = { ...viewFence, listRead: mail.listRead, refreshCheck: { listRead: mail.listRead } };
  mail.refreshCheck = check.refreshCheck;
  try {
    await checkMailList(check, viewFence, again, readMarks);
  } finally {
    if (mail.refreshCheck === check.refreshCheck) {
      mail.refreshCheck = null;
    }
  }
}

async function checkMailList(check, viewFence, again, readMarks) {
  // The pending first-page read will report what it actually drew.
  const canReport = mail.replacingList !== check.listRead;
  const account = check.account;
  const cache = cacheOf(check);
  // Another tab that found this mailbox signed in again as another address
  // wiped its mail from this device and wrote the new address in its marker.
  // This tab, still holding the first address's mail in memory and on the
  // screen, lets go of all of it and lists the mailboxes again.
  const marker = await cache.get('mark', account, 'address');
  if (!holds(check)) {
    return;
  }
  const listedAs = mail.accounts.find((one) => one.id === account)?.address;
  if (marker !== null && listedAs !== undefined && marker.data !== listedAs) {
    mail.cuts.set(account, (mail.cuts.get(account) ?? 0) + 1);
    mail.listedIn = -1;
    forgetMailbox();
    clearMailScreen();
    if (mailShown()) {
      void rerender();
    }
    return;
  }
  // A conversation whose change's outcome was not known is read again by its ID.
  void readUncertain(account);
  // The open conversation looks after itself: the timer and the window
  // coming back read it again whatever the mailbox's change number says, and
  // even when that could not be asked, since the reading ahead or another
  // tab may have moved that number on.
  if (again && mail.thread !== null) {
    void readThreadAgain(viewFence, mail.thread);
  }
  const marked = await followChanges(cache, account, (input) => mailRead('mail_changes', input, check), () => holds(check));
  if (!holds(check)) {
    return;
  }
  if (marked === null) {
    const place = mail.place === '' ? null : await cache.get('place', account, mail.place);
    if (canReport && holds(check)) {
      mail.listInterrupted = false;
      mailStatus(place === null ? 'Gmail could not be reached, and this device holds nothing of this place.' : `From this device, as Gmail had it at ${mailWhenRead(place.read_at)}. Gmail could not be reached.`);
    }
    return;
  }
  // Read again when Gmail says it changed, unless it was read again above.
  if (!again && mail.thread !== null && (marked.changed === 'all' || marked.changed.has(mail.thread))) {
    void readThreadAgain(viewFence, mail.thread);
  }
  const place = mail.place === '' ? null : await cache.get('place', account, mail.place);
  if (!holds(check)) {
    return;
  }
  if (!mail.listInterrupted && mail.place !== '' && !placeIsStale(place, marked.mark, Date.now()) &&
    (mail.place !== 'drafts' || place?.data.draftIds !== undefined)) {
    if (canReport) {
      mailStatus(`Up to date with Gmail. Read at ${mailWhenRead(place.read_at)}.`);
      if (readMarks) {
        void readMailMatters(viewFence);
      }
    }
    return;
  }
  if (mail.moreView === mail.view) {
    mail.listInterrupted = true;
    return;
  }
  const fence = mailListFence(viewFence);
  mail.replacingList = fence.listRead;
  try {
    await replaceMailList(fence, viewFence, marked.mark);
  } finally {
    if (mail.replacingList === fence.listRead) {
      mail.replacingList = null;
    }
  }
}

async function replaceMailList(fence, viewFence, mark) {
  const account = fence.account;
  const cache = cacheOf(fence);
  const asked = mail.place === ''
    ? await mailRead('mail_list', { account, search: mail.search }, fence)
    : await listPlace(fence, mail.place, mark);
  if (asked === null || !holds(fence)) {
    return;
  }
  if (asked.result !== 'listed') {
    mail.listInterrupted = false;
    mailStatus([`From this device.`, asked.description, ADVICE[asked.result]].filter(Boolean).join(' '));
    return;
  }
  const fresh = new Map(asked.rows.map((row) => [row.thread, row]));
  // Replacing an interrupted first page must keep the pages Show more added.
  const appended = mail.listInterrupted ? mail.appended : null;
  const order = appended === null ? asked.order : [...asked.order, ...mail.order.filter((thread) => appended.has(thread) && !asked.order.includes(thread))];
  const rows = await placeRows(fence, order, fresh);
  if (!holds(fence)) {
    return;
  }
  const read_at = Date.now();
  for (const [thread, row] of fresh) {
    mail.rows.set(thread, { row, read_at });
  }
  if (mail.place === 'drafts') {
    const draftIds = new Map(pairsForDrafts(asked.rows));
    for (const thread of order.slice(asked.order.length)) {
      if (mail.draftIds.has(thread)) draftIds.set(thread, mail.draftIds.get(thread));
    }
    mail.draftIds = draftIds;
  }
  mail.listInterrupted = false;
  mail.appended = appended;
  mail.order = order;
  if (appended === null) {
    mail.next = asked.next;
  }
  drawMailRows(rows, fence);
  mailStatus(asked.not_read.length > 0 ? `Read from Gmail now, but for ${asked.not_read.length} it did not answer: those are from this device.` : `Up to date with Gmail, at ${mailWhenRead(Date.now())}.`);
  void readMailMatters(viewFence);
  const labels = await mailRead('mail_labels', { account }, fence);
  if (labels?.result === 'labels' && holds(fence)) {
    const before = mail.labels?.labels ?? [];
    const namesChanged = before.length !== labels.labels.length || labels.labels.some((label, i) => label.id !== before[i].id || label.name !== before[i].name);
    mail.labels = labels;
    mail.labelsAt = Date.now();
    await cache.put('labels', account, 'labels', labels);
    if (holds(fence)) {
      drawPlaces();
      if (namesChanged) {
        drawMailRows(await placeRows(fence, mail.order), fence);
      }
    }
  }
}

// Asks what changed every MAIL_POLL_MS while Mail is shown and the window is
// seen, for the view on screen then, never for none. One per session.
function startMailTimers(session) {
  if (mail.poll !== 0) {
    return;
  }
  // It ends with its session, or with the page it was started on.
  const page = document;
  const poll = () => {
    mail.poll = setTimeout(() => {
      if (session !== drawn.session || !samePage(page)) {
        return;
      }
      if (mailShown() && mail.account !== null) {
        void refreshMail(mailFence(), true);
      }
      poll();
    }, MAIL_POLL_MS);
  };
  poll();
}

// On any signed-in screen, once a session: this sign-in's cache is made,
// what was kept longer than a day is taken away, at once and then every
// MAIL_EXPIRE_MS while the page is open, before anything is shown from it.
async function mailStart(session) {
  if (mail.sweepFor === session) {
    return;
  }
  mail.sweepFor = session;
  const page = document;
  await ensureMailCache(session);
  const sweep = async () => {
    if (session !== drawn.session || !samePage(page)) {
      return;
    }
    await mailCacheNow().expire();
    if (session !== drawn.session || !samePage(page)) {
      return;
    }
    dropTooOld();
    mail.sweep = setTimeout(() => void sweep(), MAIL_EXPIRE_MS);
  };
  await sweep();
}

// What this page holds or shows that was read from Gmail a day ago is let
// go: rows, the labels, the conversation open. A page on screen is drawn
// again without it, and a conversation open is read from Gmail again. Then
// the next such moment is waited for.
function dropTooOld() {
  const now = Date.now();
  clearTimeout(mail.ends);
  writer.expireRecovery();
  let drawRowsAgain = false;
  for (const [thread, held] of mail.rows) {
    if (tooOld(held.read_at, now)) {
      mail.rows.delete(thread);
      drawRowsAgain ||= mail.order.includes(thread);
    }
  }
  if (mail.labels !== null && tooOld(mail.labelsAt, now)) {
    mail.labels = null;
    if (mail.account !== null) {
      drawPlaces();
      drawRowsAgain = true;
    }
  }
  if (mail.shown !== null && tooOld(threadReadAt(mail.shown), now)) {
    mail.shown = null;
    mail.frames = new Map();
    document.querySelector('[data-mail-thread]').replaceChildren();
    if (mail.thread !== null && mail.account !== null) {
      void openThread(mailFence(), mail.thread);
    }
  }
  if (drawRowsAgain && mail.account !== null && mail.readyView === mail.view) {
    const fence = mailFence();
    void placeRows(fence, mail.order).then((rows) => (holds(fence) ? drawMailRows(rows, fence) : undefined));
  }
  awaitTooOld();
}

// The existing Mail expiry wake-up also retires an open owner recovery copy.
function awaitTooOld() {
  clearTimeout(mail.ends);
  const times = [...mail.rows.values()].map((held) => held.read_at);
  if (mail.shown !== null) {
    times.push(threadReadAt(mail.shown));
  }
  if (mail.labels !== null) {
    times.push(mail.labelsAt);
  }
  const mailDelay = Math.min(...times) + MAIL_KEEP_MS - Date.now() + 1_000;
  const delay = Math.min(mailDelay, writer.recoveryDeadline() - performance.now());
  if (!Number.isFinite(delay)) return;
  const session = drawn.session;
  const page = document;
  mail.ends = setTimeout(
    () => {
      if (session === drawn.session && samePage(page)) {
        dropTooOld();
      }
    },
    Math.max(0, Math.ceil(delay)),
  );
}

function mailShown() {
  return !document.querySelector('[data-view="mail"]').hidden && document.visibilityState !== 'hidden';
}

// Reads ahead, once a session, from the Brief or Mail once the person is
// known to be signed in: the labels, the first page of every tab, folder and
// label, then the 20 newest unread conversations of the tabs and the 20 last
// opened, whole. It checks the mailboxes as the Mail view does. Each read is
// paced, and the reading of a mailbox stops when the session ends, the
// mailbox is disconnected, or the cache is let go.
async function readAhead(session) {
  if (mail.warmed === session) {
    return;
  }
  mail.warmed = session;
  mail.warmRun += 1;
  const run = mail.warmRun;
  const page = document;
  const cache = await ensureMailCache(session);
  if (session !== drawn.session || !samePage(page)) {
    return;
  }
  const heard = mail.disconnects;
  const listed = await call('account_list');
  if (endedAnswer(listed) || listed.result !== 'listed' || session !== drawn.session || !samePage(page)) {
    return;
  }
  // A list asked for before a disconnect was heard: the reading ahead waits for the next session's.
  if (heard !== mail.disconnects || !(await checkMailboxes(listed.accounts, cache, heard)) ||
      session !== drawn.session || !samePage(page)) {
    return;
  }
  void cache.expire();
  for (const account of listed.accounts.filter((one) => one.state === 'connected')) {
    const fence = { session, page, warm: run, account: account.id, cut: mail.cuts.get(account.id) ?? 0, cache };
    if (!holds(fence)) {
      continue;
    }
    const labels = await mailRead('mail_labels', { account: account.id }, fence);
    if (labels === null) {
      if (session !== drawn.session) {
        return;
      }
      continue;
    }
    if (labels.result === 'labels' && holds(fence)) {
      await cache.put('labels', account.id, 'labels', labels);
    }
    const marked = await followChanges(cache, account.id, (input) => mailRead('mail_changes', input, fence), () => holds(fence));
    if (marked === null) {
      continue;
    }
    let stopped = false;
    for (const key of warmOrder(mail.account === account.id ? mail.place || 'primary' : 'primary', labels.result === 'labels' ? labels : null)) {
      const place = await cache.get('place', account.id, key);
      if (!holds(fence)) {
        stopped = true;
        break;
      }
      if (!placeIsStale(place, marked.mark, Date.now())) {
        continue;
      }
      if ((await listPlace(fence, key, marked.mark)) === null) {
        stopped = true;
        break;
      }
    }
    if (stopped) {
      continue;
    }
    const tabRows = [];
    for (const tab of ['primary', 'updates', 'promotions']) {
      const order = (await cache.get('place', account.id, tab))?.data.order ?? [];
      const held = await cache.getMany('row', account.id, order);
      tabRows.push(...order.flatMap((thread) => (held.has(thread) ? [held.get(thread).data] : [])));
    }
    const opened = (await cache.get('opened', account.id, 'opened'))?.data ?? [];
    for (const thread of bodiesAhead(tabRows, opened)) {
      if (!holds(fence)) {
        break;
      }
      if ((await cache.get('thread', account.id, thread)) !== null) {
        continue;
      }
      const read = await mailRead('thread_get', { account: account.id, thread, formatted: true }, fence);
      if (read === null) {
        break;
      }
      if (read.result === 'thread' && holds(fence)) {
        const stamped = stampThread(read, Date.now());
        await cache.put('thread', account.id, thread, stamped, threadReadAt(stamped));
      }
    }
  }
}

// Gmail's own address for one message, as the install's connections build it:
// shown only when gmailOriginal takes it.
function originalOf(address, id) {
  try {
    const url = new URL(GMAIL_WEB);
    url.searchParams.set('authuser', address);
    url.hash = `all/${id}`;
    return url.href;
  } catch {
    return null;
  }
}

// The mailboxes to choose between, when there is more than one.
function drawMailBoxes() {
  const select = document.querySelector('[data-mail-box]');
  select.replaceChildren(...mail.accounts.map((account) => el('option', { value: account.id, selected: account.id === mail.account, text: account.label || account.address })));
  document.querySelector('[data-mail-box-row]').hidden = mail.accounts.length < 2;
}

// The address of a place, a search or a conversation in the mailbox on screen.
function mailHref(params, thread = null) {
  const query = new URLSearchParams({ account: mail.account ?? '', ...params });
  return `#/mail${thread === null ? '' : `/thread/${thread}`}?${query}`;
}

function mailWhere() {
  return mail.place === '' ? { search: mail.search } : { place: mail.place };
}

function layoutMailHeader() {
  const narrow = screenIs(NARROW);
  for (const slot of ['search', 'actions']) {
    const selector = `[data-mail-${slot}]`;
    const node = document.querySelector(selector);
    const host = document.querySelector(`[data-mail-${narrow ? 'header' : 'list'}-${slot}]`);
    if (host.querySelector(selector) !== node) {
      host.append(node);
    }
  }
  const input = document.querySelector('[data-mail-words]');
  input.setAttribute('placeholder', narrow ? 'Search mail' : '');
  const placesHost = document.querySelector(narrow ? '[data-mail-phone-places]' : '[data-mail-desktop-places]');
  if (placesHost.querySelector('[data-mail-places-control]') === null) {
    const refocus = document.activeElement?.closest('[data-mail-places-control]');
    closeMailPlaces();
    placesHost.append(document.querySelector('[data-mail-places-control]'));
    if (refocus) document.querySelector('[data-mail-places-toggle]').focus({ preventScroll: true });
  }
}

let mailPlacesFitStyle;

function fitMailPlaces(event) {
  const box = document.querySelector('[data-mail-places-box]');
  if (box.hidden || !Number.isFinite(window.innerHeight)) return;
  const scroller = event?.type === 'scroll' ? event.target : null;
  if (scroller?.closest?.('[data-mail-places-box]') === box) return;
  const toggle = document.querySelector('[data-mail-places-toggle]');
  const anchor = toggle.getBoundingClientRect();
  const status = document.querySelector('[data-status-bar]');
  const floor = status.hidden ? window.innerHeight : status.getBoundingClientRect().top;
  const width = document.documentElement.clientWidth;
  const header = document.querySelector('.bar')?.getBoundingClientRect?.();
  const ceiling = header && header.left < anchor.right && header.right > anchor.left ? Math.max(0, header.bottom) : 0;
  let visible = anchor.width > 0 && anchor.height > 0 && anchor.bottom > ceiling && anchor.top < floor && anchor.right > 0 && anchor.left < width;
  if (visible && scroller !== document.body && scroller !== document.documentElement && scroller?.getBoundingClientRect && scroller.contains(toggle)) {
    const port = scroller.getBoundingClientRect();
    const top = port.top + scroller.clientTop;
    const left = port.left + scroller.clientLeft;
    visible = anchor.bottom > top && anchor.top < top + scroller.clientHeight && anchor.right > left && anchor.left < left + scroller.clientWidth;
  }
  if (!visible) {
    const focusWasInside = document.activeElement?.closest('[data-mail-places-control]');
    closeMailPlaces();
    if (focusWasInside) {
      const reading = document.querySelector('[data-mail-reading]');
      const pane = reading.hidden ? document.querySelector('[data-mail-list]') : reading;
      pane.setAttribute('data-mail-places-return-focus', '');
      pane.addEventListener('blur', () => pane.removeAttribute('data-mail-places-return-focus'), { once: true });
      pane.focus({ preventScroll: true });
    }
    return;
  }
  if (!mailPlacesFitStyle) {
    // Geometry belongs to the app stylesheet, under the page's locked rules.
    const sheet = document.querySelector('link[href="/app.css"]')?.sheet;
    if (!sheet) return;
    const rule = sheet.insertRule('.mail-places-box {}', sheet.cssRules.length);
    mailPlacesFitStyle = sheet.cssRules[rule].style;
  }
  const edge = 8;
  const gap = 4;
  const left = Math.max(edge, Math.min(anchor.left, width - box.offsetWidth - edge));
  const above = anchor.top - gap - edge;
  const below = floor - anchor.bottom - gap - edge;
  const up = below < box.scrollHeight && above > below;
  mailPlacesFitStyle.setProperty('--mail-places-left', `${left}px`);
  mailPlacesFitStyle.setProperty('--mail-places-top', up ? 'auto' : `${anchor.bottom + gap}px`);
  mailPlacesFitStyle.setProperty('--mail-places-bottom', up ? `${window.innerHeight - anchor.top + gap}px` : 'auto');
  mailPlacesFitStyle.setProperty('--mail-places-height', `${Math.max(0, up ? above : below)}px`);
}

function focusMailPlace(link) {
  if (!link) return;
  link.focus({ preventScroll: true });
  revealInScrollport(document.querySelector('[data-mail-places-box]'), link);
}

function showMailPlaces(fromEnd = false) {
  const box = document.querySelector('[data-mail-places-box]');
  const links = box.querySelectorAll('[data-mail-place]');
  if (links.length === 0) return;
  box.hidden = false;
  document.querySelector('[data-mail-places-toggle]').setAttribute('aria-expanded', 'true');
  fitMailPlaces();
  if (!box.hidden) focusMailPlace(fromEnd ? links[links.length - 1] : box.querySelector('[aria-current="page"]') ?? links[0]);
}

function closeMailPlaces(refocus = false) {
  const box = document.querySelector('[data-mail-places-box]');
  if (box.hidden) return;
  box.hidden = true;
  const toggle = document.querySelector('[data-mail-places-toggle]');
  toggle.setAttribute('aria-expanded', 'false');
  if (refocus) toggle.focus({ preventScroll: true });
}

function mailPlacesKey(event) {
  if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
  const { key, target } = event;
  if (target?.closest('[data-mail-places-toggle]')) {
    if (key !== 'ArrowDown' && key !== 'ArrowUp') return;
    event.preventDefault();
    showMailPlaces(key === 'ArrowUp');
    return;
  }
  const link = target?.closest('[data-mail-place]');
  if (!link || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(key)) return;
  const links = [...document.querySelector('[data-mail-places]').querySelectorAll('[data-mail-place]')];
  const at = links.indexOf(link);
  const next = at + (key === 'ArrowDown' ? 1 : -1);
  event.preventDefault();
  focusMailPlace(links[key === 'Home' ? 0 : key === 'End' ? links.length - 1 : (next + links.length) % links.length]);
}

function mailPlaceCountLabel(place) {
  if (!place || place.count === '') return '';
  const total = ['sent', 'drafts', 'spam', 'trash'].includes(place.key);
  const unit = total ? place.count === '1' ? 'conversation' : 'conversations' : 'unread';
  return `, ${place.about ? 'about ' : ''}${place.count} ${unit}`;
}

// The mailbox's tabs, folders and labels. Keep an open picker's focused
// place by key through a background refresh, and reveal it in the picker alone.
function drawPlaces() {
  const list = document.querySelector('[data-mail-places]');
  const active = document.activeElement;
  const focused = active?.closest('[data-mail-places]') === list ? active.getAttribute('data-mail-place') : null;
  const places = placeList(mail.labels);
  const item = (place) =>
    el(
      'li',
      {},
      el(
        'a',
        {
          class: 'mail-place', href: mailHref({ place: place.key }), 'data-mail-place': place.key,
          'aria-current': place.key === mail.place ? 'page' : 'false',
          'aria-label': place.count === '' ? null : place.name + mailPlaceCountLabel(place),
          onclick: (event) => {
            if (!(event.defaultPrevented || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey)) closeMailPlaces(true);
          },
        },
        el('span', { class: 'mail-place-name', text: place.name }),
        place.count === '' ? null : el('span', { class: 'mail-place-count', 'aria-hidden': 'true', text: place.about ? `~${place.count}` : place.count }),
      ),
    );
  const head = (text) => el('li', { class: 'mail-place-head', 'aria-hidden': 'true', text });
  const labels = places.filter((place) => place.kind === 'label');
  const title = mail.place === '' ? 'Search results' : placeName(mail.place, mail.labels?.labels);
  const current = places.find((place) => place.key === mail.place);
  const count = current?.count || '';
  document.querySelector('[data-mail-place-title]').textContent = mail.place === '' ? `Search: ${mail.search}` : title;
  document.querySelector('[data-mail-heading-place]').textContent = title;
  document.querySelector('[data-mail-places-current]').textContent = title;
  document.querySelector('[data-mail-places-count]').textContent = count !== '' && current.about ? `~${count}` : count;
  document.querySelector('[data-mail-places-toggle]').setAttribute('aria-label', `Tabs, folders and labels, ${title}${mailPlaceCountLabel(current)}`);
  list.replaceChildren(
    head('Inbox'),
    ...places.filter((place) => place.kind === 'tab').map(item),
    head('Folders'),
    ...places.filter((place) => place.kind === 'folder').map(item),
    ...(labels.length === 0 ? [] : [head('Labels'), ...labels.map(item)]),
  );
  fitMailPlaces();
  if (focused !== null && !list.closest('[data-mail-places-box]').hidden) {
    const links = [...list.querySelectorAll('[data-mail-place]')];
    focusMailPlace(links.find((link) => link.getAttribute('data-mail-place') === focused)
      ?? list.querySelector('[aria-current="page"]') ?? links[0]);
  }
}

// ----- Mail conversation rows. The same nodes lay out at both widths.

const MAIL_ROW_ICONS = {
  star: 'M8 1.7 9.9 5.6 14.2 6.2 11.1 9.2 11.8 13.6 8 11.5 4.2 13.6 4.9 9.2 1.8 6.2 6.1 5.6Z',
  archive: 'M2 2h12v3H2z M3 5v8h10V5 M6 8h4',
  trash: 'M2 4h12 M6 4V2h4v2 M4 4l1 10h6l1-10 M7 7v4 M9 7v4',
  read: 'M2 7l6-4 6 4v6H2z M2 7l6 4 6-4',
  unread: 'M2 3h12v10H2z M2 4l6 5 6-5',
  brief: 'M3 4h10 M3 8h10 M3 12h7',
};

function mailRowButton(change, name, thread, disabled, pressed = null) {
  return el('button', {
    type: 'button',
    class: 'mail-row-button',
    'data-mail-row-thread': thread,
    'data-mail-row-change': change,
    'aria-label': name,
    'aria-pressed': pressed,
    title: name,
    disabled,
    onclick: () => void organise(change, [thread]),
  }, icon(change, MAIL_ROW_ICONS[change === 'unstar' ? 'star' : change]));
}

function drawMailMatter(slot, thread) {
  const matter = mail.matters.get(thread);
  const href = matter ? `#/matter/${encodeURIComponent(matter.matter)}` : null;
  const name = matter ? `On the Brief: ${matter.title}` : null;
  const old = slot.querySelector('a');
  if (old?.getAttribute('href') === href && old.getAttribute('aria-label') === name) {
    return;
  }
  const focused = old && document.activeElement === old;
  const rowLink = focused ? [...document.querySelectorAll('.mail-row-link')].find((link) => link.getAttribute('data-mail-row-thread') === thread) : null;
  slot.hidden = matter === undefined;
  slot.replaceChildren(...(matter ? [el('a', {
    href, title: name, 'aria-label': name, 'data-mail-row-thread': thread, 'data-mail-brief': '',
  }, icon('brief', MAIL_ROW_ICONS.brief))] : []));
  if (focused) {
    (slot.querySelector('a') ?? rowLink)?.focus();
  }
}

// Add the marks to the rows already on screen. A newer lookup, view or
// mailbox supersedes this one, and the list never waits for it.
async function readMailMatters(fence) {
  const read = ++mail.matterRead;
  const threads = [...mail.drawn];
  for (let start = 0; start < threads.length; start += 100) {
    const batch = threads.slice(start, start + 100);
    const found = await call('matter_by_thread', { account: fence.account, threads: batch.join(',') });
    if (endedAnswer(found) || found.result !== 'found' || read !== mail.matterRead || !holds(fence)) {
      return;
    }
    for (const thread of batch) {
      mail.matters.delete(thread);
    }
    for (const matter of found.matters) {
      mail.matters.set(matter.thread, matter);
    }
    const updated = new Set(batch);
    for (const row of document.querySelectorAll('[data-mail-row]')) {
      const thread = row.getAttribute('data-mail-row');
      if (updated.has(thread)) {
        drawMailMatter(row.querySelector('.mail-brief-mark'), thread);
      }
    }
  }
}

function mailRow(row, now, canChange, open) {
  const words = mailRowWords(row, now, mail.labels?.labels);
  const starred = row.labels.includes('STARRED');
  const disabled = !canChange || mail.changing !== null;
  const quick = canChange ? mailActions(mail.place, [row]).filter(({ change }) => ['archive', 'read', 'unread', 'trash'].includes(change)) : [];
  const matter = el('span', { class: 'mail-brief-mark', hidden: true });
  if (mail.matters.has(words.thread)) {
    drawMailMatter(matter, words.thread);
  }
  return el(
    'li',
    { class: `mail-row${words.unread ? ' mail-unread' : ''}${open ? ' mail-row-open' : ''}`, 'data-mail-row': words.thread },
    pickBox(words),
    mailRowButton(starred ? 'unstar' : 'star', starred ? 'Unstar' : 'Star', words.thread, disabled, String(starred)),
    el(
      'a',
      { class: 'mail-row-link', href: mailHref(mailWhere(), words.thread), 'data-mail-row-thread': words.thread, 'aria-current': open ? 'page' : null, 'aria-label': `${words.unread ? 'Unread: ' : ''}${words.who}${words.count}, ${words.subject}${mail.place === 'drafts' && row.draft === undefined ? ', read only' : ''}`,
        onclick: mail.place === 'drafts' ? (event) => openMailDraft(event, row) : null },
      el('span', { class: `mail-who${words.draft ? ' mail-draft' : ''}` },
        el('span', { class: 'mail-sender', text: words.who }),
        words.count === '' ? null : el('span', { class: 'mail-count', text: words.count }),
      ),
      el('span', { class: 'mail-summary' },
        words.labels.length === 0 ? null : el('span', { class: 'mail-labels' }, ...words.labels.map((name) => el('span', { class: 'mail-label', text: name }))),
        el('span', { class: 'mail-subject-words', text: words.subject }),
        mail.place === 'drafts' && row.draft === undefined ? el('span', { class: 'mail-write-unmatched', text: 'Read only · Draft ID unavailable' }) : null,
        el('span', { class: 'mail-snippet', text: words.snippet }),
      ),
      el('time', { class: 'mail-when', datetime: words.at || null, text: words.when }),
    ),
    matter,
    quick.length === 0 ? null : el('div', { class: 'mail-row-quick' }, ...quick.map(({ change, name }) => mailRowButton(change, change === 'trash' ? 'Move to Trash' : name, words.thread, disabled))),
  );
}

// Null rows mean the place has no device copy yet. The list and its controls
// draw in the same turn, and a view that has gone draws nothing.
function drawMailRows(rows, fence, open = mail.thread, changed = []) {
  if (!holds(fence)) {
    return false;
  }
  const list = document.querySelector('[data-mail-rows]');
  const active = document.activeElement;
  const focusedThread = active?.getAttribute('data-mail-row-thread');
  const inBar = changed.length > 0 && [...document.querySelectorAll('[data-mail-actions] button')].includes(active);
  const oldIndex = inBar ? mail.drawn.findIndex((thread) => changed.includes(thread)) : mail.drawn.indexOf(focusedThread);
  const conversations = rows ?? [];
  const now = new Date();
  const canChange = mailboxShown()?.can_change !== false;
  mail.readyView = mail.view;
  mail.drawn = conversations.map((row) => row.thread);
  const shown = new Set(mail.drawn);
  mail.picked = new Set([...mail.picked].filter((thread) => shown.has(thread)));
  if (!shown.has(mail.cursor)) {
    mail.cursor = null;
  }
  const lines = conversations.map((row) => mailRow(mail.place === 'drafts' ? { ...row, draft: mail.draftIds.get(row.thread) } : row, now, canChange, row.thread === open));
  list.replaceChildren(...lines);
  list.inert = false;
  // An action that changed the rows has its own focus return below.
  drawMailActions(rows !== null && changed.length === 0);
  if (oldIndex >= 0) {
    const same = lines[mail.drawn.indexOf(focusedThread)];
    const action = active.getAttribute('data-mail-row-change');
    const control = active.hasAttribute('data-mail-pick') ? same?.querySelector('[data-mail-pick]')
      : active.hasAttribute('data-mail-brief') ? same?.querySelector('[data-mail-brief]')
      : same?.querySelector(action === 'star' || action === 'unstar' ? '.mail-row-button' : `[data-mail-row-change="${action}"]`);
    const next = same ?? lines[Math.min(oldIndex, lines.length - 1)];
    const heading = screenIs(NARROW) ? '[data-mail-heading-place]' : '[data-mail-place-title]';
    const target = control && !control.disabled ? control : next?.querySelector('.mail-row-link') ?? document.querySelector(heading);
    focusInMailList(target, next);
    if (next && !same) {
      mail.cursor = next.getAttribute('data-mail-row');
      showPickBoxes();
    }
  } else if (rows !== null && mail.returnFocus?.view === mail.view) {
    const back = mail.returnFocus;
    mail.returnFocus = null;
    if (!document.activeElement || document.activeElement === document.body || document.activeElement.closest('[data-mail-reading]')) {
      focusMailRow(back.thread, back.index);
    }
  }
  const empty = document.querySelector('[data-mail-empty]');
  empty.textContent = rows === null ? 'Reading from Gmail…' : conversations.length === 0 ? 'No conversation here.' : '';
  empty.hidden = empty.textContent === '';
  document.querySelector('[data-mail-more]').hidden = mail.next === null || rows === null;
  awaitTooOld();
  return true;
}

// Returns keyboard focus to a conversation's row in the list, falling back to
// a neighbouring row or the place heading when that row is gone.
function focusMailRow(thread, fallbackIndex = -1) {
  const lines = document.querySelectorAll('[data-mail-row]');
  const same = thread === null ? null : lines[mail.drawn.indexOf(thread)];
  const next = same ?? (fallbackIndex >= 0 ? lines[Math.min(fallbackIndex, lines.length - 1)] : lines[0]);
  const heading = screenIs(NARROW) ? '[data-mail-heading-place]' : '[data-mail-place-title]';
  focusInMailList(next?.querySelector('.mail-row-link') ?? document.querySelector(heading), next);
}

function focusInMailList(target, row) {
  if (target === null) return;
  target.focus({ preventScroll: true });
  if (screenIs(WIDE)) {
    revealInScrollport(document.querySelector('[data-mail-list]'), row ?? target);
  }
}

// The grid let the arrows move through a row and between rows. On the list
// they move among the row's controls and the neighboring conversation links.
function mailRowKey(event) {
  const { key, target } = event;
  if (event.ctrlKey || event.metaKey || event.altKey || !['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'F2'].includes(key)) {
    return;
  }
  const index = mail.drawn.indexOf(target.getAttribute('data-mail-row-thread'));
  if (index < 0 || mail.readyView !== mail.view) {
    return;
  }
  const lines = document.querySelectorAll('[data-mail-row]');
  const row = lines[index];
  if (key === 'F2') {
    if (target.classList.contains('mail-row-link')) {
      event.preventDefault();
      target.click();
    }
    return;
  }
  let next;
  if (key === 'ArrowUp' || key === 'ArrowDown') {
    next = lines[index + (key === 'ArrowUp' ? -1 : 1)]?.querySelector('.mail-row-link');
  } else {
    const controls = [...row.querySelectorAll('input, button, a')].filter((control) => !control.disabled && control.getClientRects().length > 0);
    next = controls[controls.indexOf(target) + (key === 'ArrowLeft' ? -1 : 1)];
  }
  if (next) {
    event.preventDefault();
    mail.cursor = next.getAttribute('data-mail-row-thread');
    showPickBoxes();
    next.focus();
  }
}

// On a phone a stationary touch selects after half a second. Movement or
// cancellation ends the press, leaving scrolling to the browser.
function bindMailSelection(list) {
  let press = null;
  let suppressClick = false;
  const linkAt = (event) => event.target.classList.contains('mail-row-link') ? event.target : event.target.closest?.('.mail-row-link');
  const endPress = () => {
    clearTimeout(press?.timer);
    press = null;
  };
  document.addEventListener('pointerdown', () => {
    suppressClick = false;
  }, true);
  // Selection can move the header underneath the finger before it lifts.
  // Consume the long press's click even if its target moved outside the row.
  document.addEventListener('click', (event) => {
    if (suppressClick && event.detail !== 0) {
      suppressClick = false;
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  }, true);
  list.addEventListener('pointerdown', (event) => {
    endPress();
    const link = linkAt(event);
    if (!screenIs(NARROW) || !link || !['touch', 'pen'].includes(event.pointerType) || event.isPrimary === false) {
      return;
    }
    const thread = link.getAttribute('data-mail-row-thread');
    const view = mail.view;
    const timer = setTimeout(() => {
      if (view === mail.view && mail.readyView === view && mail.drawn.includes(thread)) {
        suppressClick = true;
        if (!mail.picked.has(thread)) {
          togglePick(thread);
        }
      }
    }, 500);
    press = { timer, thread, view, id: event.pointerId, x: event.clientX, y: event.clientY };
  });
  list.addEventListener('pointermove', (event) => {
    if (press && press.id === event.pointerId && Math.hypot(event.clientX - press.x, event.clientY - press.y) > 10) {
      endPress();
    }
  });
  list.addEventListener('pointerup', (event) => {
    const tap = press;
    endPress();
    if (tap && tap.id === event.pointerId && tap.view === mail.view && !suppressClick && mail.picked.size > 0) {
      suppressClick = true;
      togglePick(tap.thread);
    }
  });
  list.addEventListener('pointercancel', endPress);
  window.addEventListener('scroll', endPress, true);
  list.addEventListener('contextmenu', (event) => {
    if (screenIs(NARROW) && linkAt(event) && (press || suppressClick || event.pointerType === 'touch')) {
      event.preventDefault();
    }
  });
  list.addEventListener('click', (event) => {
    const link = linkAt(event);
    if (!screenIs(NARROW) || !link || event.detail === 0) {
      return;
    }
    if (mail.picked.size > 0) {
      event.preventDefault();
      togglePick(link.getAttribute('data-mail-row-thread'));
    }
  });
}

// Show more, free again for a new view: whatever a view before it asked for
// lets go of it.
function resetMore() {
  const button = document.querySelector('[data-mail-more]');
  button.disabled = false;
  button.textContent = 'Show more';
  mail.moreView = -1;
}

// The next page of the place or search on screen, read from Gmail and added
// below, for the view it was asked from: an answer after another place, a
// search or a mailbox was opened, or after leaving and coming back, touches
// nothing.
async function moreMail(button) {
  if (mail.next === null || mail.account === null || mail.moreView === mail.view || mail.readyView !== mail.view) {
    return;
  }
  const viewFence = mailFence();
  const fence = interruptMailList(viewFence);
  mail.moreView = fence.view;
  button.disabled = true;
  button.textContent = 'Reading from Gmail…';
  try {
    const asked = await mailRead('mail_list', { account: fence.account, ...(mail.place === '' ? { search: mail.search } : placeInput(mail.place)), page: mail.next }, fence);
    if (asked === null || !holds(fence)) {
      return;
    }
    if (asked.result !== 'listed') {
      showAnswer(asked);
      return;
    }
    const added = asked.order.filter((thread) => !mail.order.includes(thread));
    const order = [...mail.order, ...added];
    const fresh = new Map(asked.rows.map((row) => [row.thread, row]));
    const rows = await placeRows(fence, order, fresh);
    if (!holds(fence)) {
      return;
    }
    const read_at = Date.now();
    for (const [thread, row] of fresh) {
      mail.rows.set(thread, { row, read_at });
    }
    if (mail.place === 'drafts') {
      for (const [thread, draft] of pairsForDrafts(asked.rows)) mail.draftIds.set(thread, draft);
    }
    mail.appended = new Set([...(mail.appended ?? []), ...added]);
    mail.order = order;
    mail.next = asked.next;
    drawMailRows(rows, fence);
    void readMailMatters(viewFence);
  } finally {
    if (holds(viewFence)) {
      resetMore();
      if (mail.listInterrupted) {
        void refreshMail(viewFence);
      }
    }
  }
}

// ----- One conversation.

// Opens a conversation for one view: from this device at once when it holds
// it, then from Gmail when it does not, or its row says it changed since.
async function openThread(fence, thread) {
  const cache = cacheOf(fence);
  const account = fence.account;
  if (mail.thread !== thread) {
    mail.pictures = new Set();
    mail.plain = new Set();
  }
  // Nothing asked for in a view before this one is on its way for it.
  mail.busy = new Set();
  mail.thread = thread;
  const state = document.querySelector('[data-mail-reading-state]');
  state.hidden = true;
  const opened = (await cache.get('opened', account, 'opened'))?.data ?? [];
  if (!holds(fence)) {
    return;
  }
  await cache.put('opened', account, 'opened', [thread, ...opened.filter((one) => one !== thread)].slice(0, 20));
  const kept = await cache.get('thread', account, thread);
  if (!holds(fence) || mail.thread !== thread) {
    return;
  }
  if (kept !== null) {
    drawThread(kept.data);
  } else {
    document.querySelector('[data-mail-thread]').replaceChildren();
    mail.shown = null;
    mail.frames = new Map();
    state.textContent = 'Reading from Gmail…';
    state.hidden = false;
  }
  const row = memRow(thread);
  if (kept !== null && (row === null || row.history_id === kept.data.history_id)) {
    return;
  }
  const read = await mailRead('thread_get', { account, thread, formatted: true }, fence);
  if (read === null || mail.thread !== thread) {
    return;
  }
  if (read.result !== 'thread') {
    say(state, read);
    return;
  }
  const stamped = joinThread(mail.shown, read, Date.now());
  await cache.put('thread', account, thread, stamped, threadReadAt(stamped));
  if (!holds(fence) || mail.thread !== thread) {
    return;
  }
  state.hidden = true;
  drawThread(stamped);
}

// The open conversation read again after Gmail said it changed: drawn anew,
// keeping what was read whole of the messages that are still there, or
// closed when it is gone from Gmail.
async function readThreadAgain(fence, thread) {
  const read = await mailRead('thread_get', { account: fence.account, thread, formatted: true }, fence);
  if (read === null || mail.thread !== thread) {
    return;
  }
  const state = document.querySelector('[data-mail-reading-state]');
  if (read.result === 'gone') {
    await cacheOf(fence).remove('thread', fence.account, thread);
    if (!holds(fence) || mail.thread !== thread) {
      return;
    }
    mail.thread = null;
    mail.shown = null;
    mail.frames = new Map();
    document.querySelector('[data-mail-thread]').replaceChildren();
    state.textContent = 'This conversation is no longer in Gmail.';
    state.hidden = false;
    return;
  }
  if (read.result !== 'thread') {
    return;
  }
  // Unchanged since it was shown: nothing to draw.
  if (mail.shown !== null && read.history_id === mail.shown.history_id) {
    return;
  }
  const joined = joinThread(mail.shown, read, Date.now());
  await cacheOf(fence).put('thread', fence.account, thread, joined, threadReadAt(joined));
  if (!holds(fence) || mail.thread !== thread) {
    return;
  }
  state.hidden = true;
  drawThread(joined);
}

// A conversation: its subject, then each message by who, to whom and when;
// a message read whole shows its mail in the locked frame when it has HTML,
// or as text, and one not read has Show. Every word is set as text.
function drawThread(answer) {
  const box = document.querySelector('[data-mail-thread]');
  // Read from Gmail a day ago, in whole or in part: not shown, and nothing of it held.
  if (tooOld(threadReadAt(answer), Date.now())) {
    writer.threadActions(null);
    mail.shown = null;
    mail.frames = new Map();
    box.replaceChildren();
    return false;
  }
  mail.shown = answer;
  mail.frames = new Map();
  const account = mail.accounts.find((one) => one.id === mail.account);
  box.replaceChildren(
    el('h2', { class: 'mail-thread-subject', text: answer.subject === '' ? '(no subject)' : answer.subject }),
    el('div', { class: 'mail-actions mail-thread-actions', 'data-mail-thread-actions': '', role: 'toolbar', 'aria-label': 'Organise this conversation' }, ...threadActionNodes()),
    ...answer.messages.map((message) => {
      const head = el(
        'div',
        { class: 'mail-message-head' },
        el('span', { class: 'mail-message-from', text: message.from }),
        el('span', { class: 'mail-message-meta', text: mailWhen(message.at, new Date()) || message.date }),
      );
      const meta = el('p', { class: 'mail-message-meta', text: [message.to === '' ? '' : `To ${message.to}`, message.cc === '' ? '' : `Cc ${message.cc}`].filter(Boolean).join(' · ') });
      const parts = [head, meta.textContent === '' ? null : meta];
      if (message.read === 'read') {
        parts.push(...messageBody(message));
      } else {
        parts.push(el('p', { class: 'mail-text', text: message.snippet }));
        const original = account === undefined ? null : gmailOriginal(originalOf(account.address, message.id));
        if (message.read === 'too_large') {
          parts.push(el('p', { class: 'mail-message-meta', text: 'Too large to show here.' }));
        }
        parts.push(
          el(
            'p',
            { class: 'mail-message-actions' },
            message.read === 'too_large' || message.read === 'gone' ? null : showButton(message.id),
            original === null ? null : el('a', { class: 'button button-quiet', href: original, target: '_blank', rel: 'noopener noreferrer', text: 'Open in Gmail' }),
          ),
        );
      }
      return el('section', { class: 'mail-message', 'data-message': message.id }, ...parts);
    }),
  );
  writer.threadActions(mail.place === 'drafts' ? null : answer);
  awaitTooOld();
}

// Show, for a message not read whole: busy while it is asked for.
function showButton(message) {
  const button = el('button', { type: 'button', class: 'button', 'data-mail-show': message, disabled: mail.busy.has(message), text: mail.busy.has(message) ? 'Reading from Gmail…' : 'Show' });
  button.addEventListener('click', () => void showMessage(message, button));
  return button;
}

// A message read whole: its HTML in the locked frame, with outside pictures
// off until the person turns them on, or its text; and its attachments by
// name. Each frame is made with a value of its own, used once, in its
// address's fragment, which never leaves the browser: only a frame that
// says it is ready with that value is handed its mail, once. A frame that
// loads a second document, the mail's own link opened inside it, is taken
// away, and the message is shown as text.
function messageBody(message) {
  const parts = [];
  if (message.html !== undefined && message.html !== null && typeof message.html.data === 'string' && !mail.plain.has(message.id)) {
    const on = mail.pictures.has(message.id);
    const nonce = crypto.randomUUID();
    const frame = el('iframe', { class: 'mail-frame', title: `The mail from ${message.from}`, sandbox: FRAME_SANDBOX, referrerpolicy: 'no-referrer', loading: 'eager', height: '160', src: `${on ? FRAME_PAGES.on : FRAME_PAGES.off}#${nonce}` });
    const held = { frame, html: message.html, nonce, answered: false, loads: 0, read_at: message.read_at };
    mail.frames.set(message.id, held);
    frame.addEventListener('load', () => frameLoaded(message.id, held));
    const line = el(
      'p',
      { class: 'mail-pictures', 'data-mail-pictures': message.id },
      el('span', { 'data-mail-pictures-line': '', text: on ? 'Outside pictures are on for this mail.' : 'Outside pictures are off.' }),
      on ? null : el('button', { type: 'button', class: 'button button-quiet', 'data-mail-pictures-on': message.id, text: 'Show pictures', onclick: () => picturesOn(message.id) }),
    );
    parts.push(line, frame);
  } else {
    if (mail.plain.has(message.id)) {
      parts.push(el('p', { class: 'mail-message-meta', 'data-mail-plain': message.id, text: 'This mail tried to open a page inside its frame, so it is shown as text.' }));
    }
    parts.push(el('p', { class: 'mail-text', text: message.text ?? '' }));
  }
  if (Array.isArray(message.attachments) && message.attachments.length > 0) {
    const account = mail.account;
    parts.push(el('ul', { class: 'mail-attachments', 'aria-label': 'Files' }, ...message.attachments.map((one) => fileItem(account, message.id, one))));
  }
  return parts;
}

// What a file's download came to, when it is not the file, in plain words.
// An install that did not answer as it should, as when Gmail failed before
// the first letter, leaves no file either.
const FILE_NOT_WHOLE = 'The file did not arrive whole, so nothing was saved. Try again.';
const FILE_WORDS = {
  file_broken: FILE_NOT_WHOLE,
  unavailable: FILE_NOT_WHOLE,
  gone: 'Gmail no longer has this file.',
  too_large: 'Over 25 MB: open it in Gmail.',
  rate_limited: 'Gmail asked for a wait. Try again shortly.',
  needs_sign_in: 'This mailbox needs signing in again. Mailboxes says how.',
  disconnected: 'This mailbox is disconnected.',
};

// A file named in a message: its name, its size, and Download. The file is
// asked for only when Download is pressed, from the mailbox the message was
// read in, and saved only once it came whole. Nothing of it is kept here.
function fileItem(account, message, file) {
  const status = el('div', { class: 'mail-message-meta', role: 'status', 'data-mail-file-status': '' });
  const can = account !== null && canDownload(file);
  const button = can ? el('button', { type: 'button', class: 'button button-quiet', 'data-mail-file': file.part, 'aria-label': `Download ${file.name}`, text: 'Download' }) : null;
  button?.addEventListener('click', () => void downloadFile(account, message, file, button, status));
  const access = can ? el('button', { type: 'button', class: 'button button-quiet',
    'data-mail-file-access': file.part, 'aria-label': `Agent access to ${file.name}`, text: 'Agent access' }) : null;
  access?.addEventListener('click', () => void fileAccess(account, message, file, access));
  const over = Number.isSafeInteger(file.size) && file.size > MAIL_FILE_LIMIT;
  // The name, size and what became of a download in a column that gives way,
  // and Download held at the other side, so each file's button lines up at
  // any width. The row and column are the shared ones Texts' rows use.
  const size = fileSizeWords(file.size);
  return el(
    'li',
    { class: 'texts-row-top', 'data-mail-file-item': '' },
    el(
      'div',
      { class: 'texts-row-body' },
      el(
        'span',
        { class: 'mail-message-from' },
        el('span', { 'data-mail-file-name': '', text: `Attachment: ${file.name}` }),
        size === '' ? null : el('span', { class: 'mail-message-meta', text: ` · ${size}` }),
      ),
      can ? status : over ? el('div', { class: 'mail-message-meta', text: FILE_WORDS.too_large }) : null,
    ),
    can ? el('div', { class: 'mail-attachment-actions' }, button, access) : null,
  );
}

function closeAttachmentAccess() {
  const dialog = document.querySelector('dialog[data-mail-file-access-dialog]');
  if (!dialog) return;
  dialog.close();
  dialog.remove();
}

async function fileAccess(account, message, file, trigger) {
  const fence = mailFence();
  if (!holds(fence) || account !== fence.account || document.querySelector('[data-mail-file-access-dialog]')) return;

  const target = { account, message, part: file.part };
  const agent = el('select', { 'aria-label': 'Agent', required: true },
    el('option', { value: '', text: 'Choose an agent' }));
  const minutes = el('input', { type: 'number', min: 1, step: 1, value: '15', required: true, 'aria-label': 'Minutes until expiry' });
  const status = el('p', { role: 'status', class: 'mail-write-state', text: 'Loading agent access…' });
  const grants = el('ul', { 'aria-label': 'Current attachment permissions' });
  const save = el('button', { type: 'submit', class: 'button button-main', disabled: true, text: 'Allow access' });
  const form = el('form', {},
    el('label', { class: 'mail-write-field' }, el('span', { text: 'Agent' }), agent),
    el('label', { class: 'mail-write-field' }, el('span', { text: 'Minutes until expiry' }), minutes),
    save);
  const close = el('button', { type: 'button', class: 'button button-quiet', text: 'Close', autofocus: true });
  const dialog = el('dialog', {
    class: 'mail-write-discard-dialog', 'data-mail-file-access-dialog': '',
    'aria-labelledby': 'mail-file-access-title',
  }, el('h2', { id: 'mail-file-access-title', text: 'Agent access' }),
  el('p', { class: 'mail-message-from', text: file.name }), form, grants, status, close);
  const here = () => dialog.open && holds(fence);
  const agents = new Map();
  const eligible = new Set();
  let busy = true;
  let pending;

  const restoreFocus = () => {
    if (trigger.isConnected && holds(fence)) trigger.focus({ preventScroll: true });
  };
  close.addEventListener('click', () => {
    closeAttachmentAccess();
    restoreFocus();
  });
  dialog.addEventListener('close', () => {
    if (!dialog.isConnected) return;
    dialog.remove();
    restoreFocus();
  }, { once: true });
  document.body.append(dialog);
  dialog.showModal();

  async function refresh() {
    const answer = await call('attachment_permissions', target);
    if (!here()) return;
    if (answer.result !== 'listed') {
      status.textContent = answer.description;
      return;
    }
    grants.replaceChildren(...answer.permissions.map((permission) => {
      const agentName = agents.get(permission.agent) ?? `Agent ${permission.agent}`;
      const revoke = el('button', { type: 'button', class: 'button button-quiet',
        'aria-label': `Revoke access for ${agentName}`, text: 'Revoke access' });
      revoke.addEventListener('click', async () => {
        if (!here() || busy) return;
        busy = true;
        save.disabled = revoke.disabled = true;
        const replied = await change('attachment_revoke', { permission: permission.id });
        if (!here()) return;
        status.textContent = replied.description;
        if (replied.result === 'revoked') await refresh();
        if (!here()) return;
        busy = false;
        save.disabled = eligible.size === 0;
        revoke.disabled = false;
      });
      return el('li', {}, el('span', {
        text: `${agentName} · until ${whenName(permission.expires_at)}`,
      }), revoke);
    }));
  }

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!here() || busy || !eligible.has(agent.value)) return;
    const duration = Number(minutes.value);
    const expiry = new Date(Date.now() + duration * 60_000);
    if (!Number.isSafeInteger(duration) || duration < 1 || !Number.isFinite(expiry.getTime())) {
      status.textContent = 'Give a positive whole number of minutes.';
      return;
    }
    busy = true;
    save.disabled = agent.disabled = minutes.disabled = true;
    pending ??= { agent: agent.value, expires_at: expiry.toISOString(), id: crypto.randomUUID() };
    const replied = await change('attachment_allow', { ...target, agent: pending.agent, expires_at: pending.expires_at }, pending.id);
    if (!here()) return;
    status.textContent = replied.result === 'allowed'
      ? `Access allowed. Permission ID: ${replied.permission.id}`
      : replied.description;
    if (replied.result === 'unavailable') {
      status.textContent = 'Access could not be confirmed. Retry to check the same request.';
      save.textContent = 'Retry';
    } else {
      pending = undefined;
      save.textContent = 'Allow access';
      agent.disabled = minutes.disabled = false;
      if (replied.result === 'allowed') await refresh();
    }
    if (!here()) return;
    busy = false;
    save.disabled = false;
  });

  const listed = await call('agent_list');
  if (!here()) return;
  if (listed.result !== 'listed') {
    status.textContent = listed.description;
    return;
  }
  for (const one of listed.agents) {
    agents.set(one.id, one.name);
    if (one.on && (one.level === 'prepare' || one.level === 'act')) {
      eligible.add(one.id);
      agent.append(el('option', { value: one.id, text: one.name }));
    }
  }
  status.textContent = eligible.size ? '' : 'No eligible agent is switched on.';
  await refresh();
  if (!here()) return;
  busy = false;
  save.disabled = eligible.size === 0;
}

async function downloadFile(account, message, file, button, status) {
  // Marked busy rather than disabled, so a keyboard keeps its place on the
  // button; a second press while it is busy does nothing.
  if (button.getAttribute('aria-disabled') === 'true') {
    return;
  }
  button.setAttribute('aria-disabled', 'true');
  button.textContent = 'Downloading…';
  status.textContent = '';
  const answer = await call('attachment_get', { account, message, part: file.part });
  button.setAttribute('aria-disabled', 'false');
  button.textContent = 'Download';
  if (endedAnswer(answer)) {
    return;
  }
  const bytes = answer[FILE_BYTES];
  if (answer.result !== 'file' || !(bytes instanceof Uint8Array)) {
    status.textContent = FILE_WORDS[answer.result] ?? 'Gmail could not be reached for this file now. Try again.';
    return;
  }
  // Saved as plain bytes, under the name the install made safe: never opened
  // or shown in this page.
  const href = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }));
  const link = el('a', { href, download: answer.save_as, hidden: true });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(href), 60_000);
  status.textContent = `Downloaded, ${fileSizeWords(bytes.length)}.`;
}

// A frame's document loaded. The first is the frame page; a second is
// something else the frame was moved to: the frame is taken away and its
// message is shown as text, and nothing is posted to it again.
function frameLoaded(message, held) {
  held.loads += 1;
  if (held.loads < 2 || mail.frames.get(message) !== held) {
    return;
  }
  mail.frames.delete(message);
  mail.plain.add(message);
  if (mail.shown !== null) {
    drawThread(mail.shown);
  }
}

// The person's tap: this message's frame is made again from the page whose
// rules let outside pictures load, for this message only, and nothing is kept.
function picturesOn(message) {
  mail.pictures.add(message);
  if (mail.shown !== null) {
    drawThread(mail.shown);
  }
}

// Reads one message whole, from its Show, for the view it was asked from;
// busy until Gmail answers, with no timer. A late answer after signing out,
// after another conversation was opened, or after leaving and coming back,
// writes nothing and frees nothing. Reading one message makes no other
// younger: each keeps when it was read.
async function showMessage(message, button) {
  if (mail.busy.has(message) || mail.account === null || mail.thread === null) {
    return;
  }
  const fence = mailFence();
  const thread = mail.thread;
  mail.busy.add(message);
  button.disabled = true;
  button.textContent = 'Reading from Gmail…';
  const read = await mailRead('thread_get', { account: fence.account, thread, open: message, formatted: true }, fence);
  if (read === null || mail.thread !== thread) {
    return;
  }
  mail.busy.delete(message);
  if (read.result !== 'thread') {
    showAnswer(read);
    if (mail.shown !== null) {
      drawThread(mail.shown);
    }
    return;
  }
  const joined = joinThread(mail.shown, read, Date.now());
  await cacheOf(fence).put('thread', fence.account, thread, joined, threadReadAt(joined));
  if (!holds(fence) || mail.thread !== thread) {
    return;
  }
  drawThread(joined);
}

// What a locked frame says back. Only a frame this page made, with the value
// it was made with, is heard: it is handed its one mail when it first says
// it is ready, and never again. After that it can report dimensions and
// pictures or signal Escape while it owns focus. The mail goes to its
// window alone, whose origin no page shares and can be named only as any.
function heardFromFrame(event) {
  const report = frameReport(event.data);
  if (report === null) {
    return;
  }
  for (const [message, held] of mail.frames) {
    if (held.frame.contentWindow !== event.source || report.nonce !== held.nonce) {
      continue;
    }
    if (report.kind === 'ready') {
      if (held.answered) {
        continue;
      }
      // Read from Gmail a day ago: not handed over, and not held any more.
      if (tooOld(held.read_at, Date.now())) {
        mail.frames.delete(message);
        continue;
      }
      held.answered = true;
      held.frame.contentWindow.postMessage({ to: 'diligent-mail-frame', data: held.html.data, charset: held.html.charset }, '*');
    } else if (report.kind === 'escape') {
      if (held.answered && document.activeElement === held.frame && mailShown() && screenIs(MAIL_SPLIT)) {
        escapeMail();
      }
    } else if (held.answered) {
      held.frame.setAttribute('height', String(Math.max(80, report.height + 8)));
      const line = document.querySelector(`[data-mail-pictures="${message}"] [data-mail-pictures-line]`);
      if (line !== null && !mail.pictures.has(message) && report.blocked > 0) {
        line.textContent = `Outside pictures are off. ${report.blocked} held back.`;
      }
    }
  }
}

// ----- Organising mail: picking conversations, the changes offered for them
// and for the conversation open, Gmail's own keys, and each change shown at
// once and put back where Gmail did not make it.

// The box that picks one conversation: 44 px to a thumb.
function pickBox(words) {
  return el(
    'label',
    { class: 'mail-pick', 'data-mail-cursor': words.thread === mail.cursor ? 'here' : 'no' },
    el('input', { type: 'checkbox', 'data-mail-row-thread': words.thread, 'data-mail-pick': words.thread, 'aria-label': `Pick: ${words.unread ? 'Unread: ' : ''}${words.subject}`, checked: mail.picked.has(words.thread), onchange: () => togglePick(words.thread) }),
    el('span', { class: 'mail-initial', 'aria-hidden': 'true', text: words.initial }),
  );
}

// Each box on the page says whether its conversation is picked, and which
// row the keys are on, with no new draw of the rows.
function showPickBoxes() {
  for (const label of document.querySelectorAll('.mail-row .mail-pick')) {
    const box = label.querySelector('[data-mail-pick]');
    const thread = box.getAttribute('data-mail-pick');
    box.checked = mail.picked.has(thread);
    label.setAttribute('data-mail-cursor', thread === mail.cursor ? 'here' : 'no');
  }
}

function togglePick(thread) {
  if (mail.readyView !== mail.view || !mail.drawn.includes(thread)) {
    return;
  }
  if (mail.picked.has(thread)) {
    mail.picked.delete(thread);
  } else {
    mail.picked.add(thread);
  }
  mail.picking = false;
  showPicks();
}

function showPicks() {
  showPickBoxes();
  drawMailActions();
}

// Every conversation on the page picked, or none when all were.
function pickAll() {
  const all = mail.drawn.length > 0 && mail.drawn.every((thread) => mail.picked.has(thread));
  mail.picked = new Set(all ? [] : mail.drawn);
  mail.picking = false;
  showPicks();
}

// The row of a conversation as this page holds it; for the conversation
// open with no row held, its messages' labels together.
function rowFor(thread) {
  const row = memRow(thread);
  if (row !== null) {
    return row;
  }
  if (thread === mail.thread && mail.shown !== null) {
    const labels = [...new Set(mail.shown.messages.flatMap((message) => message.labels ?? []))];
    return { thread, labels, unread: labels.includes('UNREAD') };
  }
  return null;
}

// What a change is made on: the conversations picked; else the one open;
// else the row the keys are on.
function targets(focused = null) {
  if (mail.picked.size > 0) {
    return mail.drawn.filter((thread) => mail.picked.has(thread));
  }
  if (mail.drawn.includes(focused)) {
    return [focused];
  }
  if (mail.thread !== null) {
    return [mail.thread];
  }
  return mail.cursor === null ? [] : [mail.cursor];
}

function mailboxShown() {
  return mail.accounts.find((one) => one.id === mail.account) ?? null;
}

// The controls for some conversations: the changes offered for them, the
// label picker when open, or, for a mailbox signed in only to read, what to
// do about that, and no change at all. Busy while a change is on its way.
function actionNodes(threads) {
  const view = mail.view;
  const box = mailboxShown();
  if (box !== null && box.can_change === false) {
    return mailReadOnlyNodes();
  }
  const rows = threads.map(rowFor).filter((row) => row !== null);
  const busy = mail.changing !== null;
  const nodes = mailActions(mail.place, rows).map((action) =>
    el('button', {
      type: 'button',
      class: 'button',
      'data-mail-change': action.change,
      'aria-keyshortcuts': action.key === '' ? null : action.key,
      'aria-expanded': action.change === 'label' ? String(mail.picking) : null,
      title: action.key === '' ? null : `${action.name} (${action.key})`,
      disabled: busy,
      text: action.name,
      onclick: () => {
        if (view === mail.view) {
          action.change === 'label' ? toggleLabelPicker() : void organise(action.change, threads);
        }
      },
    }),
  );
  if (mail.picking) {
    const choices = labelChoices(mail.labels, rows);
    nodes.push(
      el(
        'div',
        { class: 'mail-label-picker', 'data-mail-label-picker': '', role: 'group', 'aria-label': 'Your labels' },
        choices.length === 0 ? el('p', { class: 'mail-message-meta', text: 'You have no labels of your own.' }) : null,
        ...choices.map((choice) =>
          el('button', {
            type: 'button',
            class: 'button mail-label-choice',
            'data-mail-label': choice.id,
            'aria-pressed': String(choice.on),
            disabled: busy,
            text: choice.on ? `${choice.name} ✓` : choice.name,
            onclick: () => {
              if (view === mail.view) {
                void organise(choice.on ? 'label_remove' : 'label_add', threads, choice.id);
              }
            },
          }),
        ),
      ),
    );
  }
  return nodes;
}

// The bar over the list: Pick all, how many are picked, and the changes for
// them once one is. On a phone it stays above the status bar while any is.
function drawMailActions(keepActionFocus = false) {
  const bar = document.querySelector('[data-mail-actions]');
  const active = document.activeElement;
  const focused = keepActionFocus && active?.closest('[data-mail-actions]') === bar && active.closest('button') === active ? active : null;
  if (mail.account === null || mail.drawn.length === 0 || (screenIs(NARROW) && mail.picked.size === 0)) {
    bar.replaceChildren();
    bar.hidden = true;
    drawThreadActions();
    if (focused !== null) focusMailRow(null);
    return;
  }
  const count = mail.picked.size;
  const all = mail.drawn.every((thread) => mail.picked.has(thread));
  const restorePickAll = active?.closest('[data-mail-actions]') === bar && active.hasAttribute('data-mail-pick-all');
  const pickAllBox = el('input', { type: 'checkbox', 'data-mail-pick-all': '', checked: all, 'aria-label': 'Pick all on this page', onchange: () => pickAll() });
  pickAllBox.indeterminate = count > 0 && !all;
  bar.replaceChildren(
    el(
      'label',
      { class: 'mail-pick mail-pick-all' },
      pickAllBox,
      el('span', { class: 'mail-picked-count', text: count === 0 ? 'Pick all on this page' : `${count} picked` }),
    ),
    ...(count === 0 ? [] : actionNodes(targets())),
    ...(count === 0 ? [] : [el('button', { type: 'button', class: 'button mail-stop-picking', text: 'Cancel', 'aria-label': 'Stop selecting', onclick: () => {
      const thread = mail.picked.values().next().value;
      mail.picked.clear();
      mail.picking = false;
      showPicks();
      [...document.querySelectorAll('.mail-row-link')].find((link) => link.getAttribute('data-mail-row-thread') === thread)?.focus();
    } })]),
  );
  bar.setAttribute('data-picked', count > 0 ? 'yes' : 'no');
  bar.hidden = false;
  if (focused !== null) {
    const attr = ['data-mail-change', 'data-mail-label'].find((name) => focused.hasAttribute(name));
    const replacement = attr === undefined
      ? bar.querySelector('.mail-stop-picking')
      : [...bar.querySelectorAll(`[${attr}]`)].find((button) => button.getAttribute(attr) === focused.getAttribute(attr));
    focusInMailList(replacement && !replacement.disabled ? replacement : pickAllBox);
  } else if (restorePickAll) {
    pickAllBox.focus({ preventScroll: true });
  }
  drawThreadActions();
}

// The changes for the conversation open, under its subject.
function threadActionNodes() {
  return mail.thread === null || mail.picked.size > 0 ? [] : actionNodes([mail.thread]);
}

function drawThreadActions() {
  const row = document.querySelector('[data-mail-thread-actions]');
  if (row !== null) {
    row.replaceChildren(...threadActionNodes());
  }
}

function toggleLabelPicker() {
  mail.picking = !mail.picking;
  drawMailActions();
}

// Makes one change on some conversations of the mailbox shown, one at a
// time. It shows at once: each row and the open conversation take the
// change, a row it takes out of the place shown leaves, and this device's
// copy follows. Each turn of up to 50 is sent with its own request ID. Then
// each conversation Gmail did not change is put back as it was, on this
// device always and on the screen only for the view it was made in; one
// that is gone leaves and stays gone; and one plain line says what came of
// it, with Undo, the opposite change, on those it changed.
async function organise(kind, asked, label = null, undoing = false) {
  const box = mailboxShown();
  // Only what is on screen: a row drawn, or the conversation open. Undo
  // makes the opposite change on what a change changed, which was on screen
  // and may have left it.
  const threads = undoing ? asked : asked.filter((thread) => mail.drawn.includes(thread) || thread === mail.thread);
  if (box === null || threads.length === 0 || mail.changing !== null || mail.readyView !== mail.view) {
    return;
  }
  // A mailbox signed in only to read: nothing is sent.
  if (box.can_change === false) {
    drawMailActions();
    return;
  }
  const fence = mailFence();
  const account = fence.account;
  const cache = cacheOf(fence);
  const token = { view: fence.view };
  const optimistic = interruptMailList(fence);
  mail.changing = token;
  mail.picking = false;
  // As it was: this page's rows and order, the conversation open, and this device's copy.
  const before = new Map(threads.map((thread) => [thread, mail.rows.get(thread)]));
  const rowsBefore = threads.map((thread) => rowFor(thread)).filter((row) => row !== null);
  const orderBefore = [...mail.order];
  const shownBefore = mail.shown;
  const leaves = leavesPlace(mail.place, kind, label);
  const place = mail.place;
  // At once, in memory and on the screen.
  for (const thread of threads) {
    const held = mail.rows.get(thread);
    if (held !== undefined) {
      mail.rows.set(thread, { row: changedRow(held.row, kind, label), read_at: held.read_at });
    }
  }
  if (leaves) {
    mail.order = mail.order.filter((thread) => !threads.includes(thread));
    for (const thread of threads) {
      mail.picked.delete(thread);
    }
  }
  if (mail.shown !== null && threads.includes(mail.thread)) {
    mail.shown = { ...mail.shown, messages: mail.shown.messages.map((message) => ({ ...message, labels: changedRow({ labels: message.labels ?? [] }, kind, label).labels })) };
  }
  void placeRows(optimistic, mail.order).then((rows) => drawMailRows(rows, optimistic, mail.thread, threads));
  // At once, on this device: each row as changed, kept as old as it was;
  // the place shown without what left it; and each conversation's whole
  // copy dropped, to be read again.
  const keptRows = await cache.getMany('row', account, threads);
  const keptPlace = place === '' ? null : await cache.get('place', account, place);
  if (cacheHolds(fence)) {
    for (const [thread, held] of keptRows) {
      await cache.put('row', account, thread, changedRow(held.data, kind, label), held.read_at);
    }
    for (const thread of threads) {
      await cache.remove('thread', account, thread);
    }
    if (leaves && keptPlace !== null) {
      await cache.put('place', account, place, { ...keptPlace.data, order: keptPlace.data.order.filter((thread) => !threads.includes(thread)) }, keptPlace.read_at);
    }
  }
  // To Gmail, in turns of up to 50.
  const outcome = new Map();
  let readOnly = false;
  for (const turn of changeTurns(threads)) {
    const answer = await change('mail_change', { account, threads: turn.join(','), change: kind, ...(label === null ? {} : { label }) });
    if (endedAnswer(answer)) {
      // Signed out: this device's mail is wiped, and nothing is drawn.
      return;
    }
    if (answer.result === 'changed') {
      // An answer from Gmail that could not be told for certain: whether
      // Gmail made the change is not known.
      for (const one of answer.threads) {
        outcome.set(one.thread, one.outcome === 'not_done' && one.reason === 'unclear' ? 'unknown' : one.outcome);
      }
    } else if (answer.result === 'unavailable') {
      // No answer, even sent again with the same request ID: not known either.
      for (const thread of turn) {
        outcome.set(thread, 'unknown');
      }
    } else if (answer.result === 'needs_wider_permission') {
      readOnly = true;
    } else if (answer.result === 'rate_limited') {
      mail.pace.hold(answer.wait_seconds ?? 60);
    }
    if (answer.result !== 'changed') {
      // Nothing more is asked once one turn was refused whole.
      break;
    }
  }
  const done = threads.filter((thread) => outcome.get(thread) === 'done');
  const gone = threads.filter((thread) => outcome.get(thread) === 'gone');
  const unknown = threads.filter((thread) => outcome.get(thread) === 'unknown');
  // Those not known keep their rows as they were before the change, as those
  // Gmail did not change are put back; then each is read again from Gmail.
  const back = threads.filter((thread) => !done.includes(thread) && !gone.includes(thread));
  // This device put right, for the sign-in, the page and the mailbox the
  // change was made in, whatever is shown now.
  if (cacheHolds(fence)) {
    for (const thread of back) {
      const held = keptRows.get(thread);
      if (held !== undefined) {
        await cache.put('row', account, thread, held.data, held.read_at);
      }
    }
    for (const thread of gone) {
      await cache.remove('row', account, thread);
      await cache.remove('thread', account, thread);
    }
    const now = place === '' ? null : await cache.get('place', account, place);
    if (now !== null && keptPlace !== null && (gone.length > 0 || (leaves && back.length > 0))) {
      const order = leaves ? orderPutBack(now.data.order, keptPlace.data.order, back) : now.data.order;
      await cache.put('place', account, place, { ...now.data, order: order.filter((thread) => !gone.includes(thread)) }, now.read_at);
    }
  }
  // This page's memory of the mailbox's rows, for the mailbox the change was
  // made in; and its order only while the view the change was made in is the
  // one on screen: another view keeps its own order, picks and key cursor.
  if (cacheHolds(fence) && mail.account === account) {
    for (const thread of back) {
      const held = before.get(thread);
      if (held !== undefined) {
        mail.rows.set(thread, held);
      }
    }
    for (const thread of gone) {
      mail.rows.delete(thread);
    }
    if (holds(fence)) {
      if (leaves) {
        mail.order = orderPutBack(mail.order, orderBefore, back);
      }
      mail.order = mail.order.filter((thread) => !gone.includes(thread));
    }
    if (readOnly) {
      mail.accounts = mail.accounts.map((one) => (one.id === account ? { ...one, can_change: false } : one));
    }
  }
  if (mail.changing === token) {
    mail.changing = null;
  }
  // Those not known are remembered, and read again from Gmail at once.
  if (unknown.length > 0 && cacheHolds(fence)) {
    const waiting = mail.uncertain.get(account) ?? new Set();
    for (const thread of unknown) {
      waiting.add(thread);
    }
    mail.uncertain.set(account, waiting);
    void readUncertain(account);
  }
  // The screen, only for the view the change was made in. Another view of
  // the same mailbox that shows any of those conversations is drawn again
  // from its own order, only so its rows are true: no order, pick or key
  // target of it changes.
  if (!holds(fence)) {
    if (cacheHolds(fence) && mail.account === account && mail.drawn.some((thread) => threads.includes(thread))) {
      const now = mailFence();
      void placeRows(now, mail.order).then((rows) => drawMailRows(rows, now));
    }
    return;
  }
  const open = mail.thread;
  const close = open !== null && threads.includes(open) && ((leaves && done.includes(open)) || gone.includes(open));
  if (close) {
    const at = mail.drawn.indexOf(open);
    if (at >= 0) mail.openIndex = at;
  }
  if (open !== null && threads.includes(open)) {
    if (back.includes(open) && mail.shown !== null && shownBefore !== null) {
      mail.shown = shownBefore;
    }
  }
  const final = interruptMailList(fence);
  if (!drawMailRows(await placeRows(final, mail.order), final, open, threads)) {
    return;
  }
  // Archived, moved or gone: the conversation closes, as Gmail's does.
  if (close) {
    location.hash = mailHref(mailWhere());
  } else if (mail.listInterrupted) {
    void refreshMail(fence);
  }
  if (readOnly) {
    showNotice('Sign in to Google again to let Diligent change this mailbox.');
    return;
  }
  const line = changeLine(kind, { done: done.length, not_done: back.length - unknown.length, gone: gone.length, unknown: unknown.length });
  const changed = rowsItChanged(rowsBefore.filter((row) => done.includes(row.thread)), kind, label).map((row) => row.thread);
  const undo =
    changed.length === 0
      ? undefined
      : async () => {
          if (mail.account === account && mailShown()) {
            await organise(oppositeChange(kind), changed, label, true);
          }
        };
  if (line !== '') {
    showNotice(line, undo);
  }
}

// Whether this device's copy may still be written for a change: the same
// sign-in, page, cache and mailbox, whatever view is shown now.
function cacheHolds(fence) {
  return fence.session === drawn.session && samePage(fence.page) && fence.cache === mail.cache && (mail.cuts.get(fence.account) ?? 0) === fence.cut;
}

// Gmail's own letters, when focus is not in a field: x picks the row the
// keys are on, j and k move it, e archives, Shift+I marks read, Shift+U
// unread, s stars or unstars, l opens the label picker, # moves to Trash and
// ! marks as spam. Escape closes the places or label picker.
function escapeMail() {
  if (document.querySelector('dialog[open]')) return false;
  if (mail.picking) {
    toggleLabelPicker();
    if (document.querySelector('[data-mail-places-box]').hidden) {
      document.querySelector('[data-mail-change="label"]')?.focus();
    }
  } else if (!document.querySelector('[data-mail-places-box]').hidden) {
    closeMailPlaces(true);
  } else if (writer.escape()) {
    // Handled by the open compose or reply editor.
  } else if (mail.thread !== null && screenIs(MAIL_SPLIT) && document.activeElement?.closest?.('[data-mail-reading]')) {
    focusMailRow(mail.thread, mail.openIndex);
  } else return false;
  return true;
}

function mailKey(event) {
  if (!mailShown() || event.ctrlKey || event.metaKey || event.altKey) {
    return;
  }
  const key = event.key;
  if (key === 'Escape') {
    if (!event.defaultPrevented && escapeMail()) event.preventDefault?.();
    return;
  }
  if (!document.querySelector('[data-mail-places-box]').hidden) return;
  if (mail.account === null || mail.readyView !== mail.view) {
    return;
  }
  const tag = String(event.target?.tagName ?? event.target?.tag ?? '').toLowerCase();
  if (['input', 'textarea', 'select'].includes(tag) || event.target?.isContentEditable === true) {
    return;
  }
  if (key === 'j' || key === 'k') {
    if (mail.drawn.length === 0) {
      return;
    }
    const at = mail.cursor === null ? -1 : mail.drawn.indexOf(mail.cursor);
    const next = key === 'j' ? Math.min(mail.drawn.length - 1, at + 1) : Math.max(0, at === -1 ? 0 : at - 1);
    mail.cursor = mail.drawn[next];
    showPicks();
    event.preventDefault?.();
    return;
  }
  // A key held down repeats: only its first press picks or changes anything.
  if (event.repeat === true) {
    return;
  }
  if (['c', 'r', 'a', 'f'].includes(key)) {
    const selector = { c: screenIs(NARROW) ? '[data-mail-write-compose-phone]' : '[data-mail-write-compose]', r: '[data-mail-write-reply="reply"]', a: '[data-mail-write-reply="reply_all"]', f: '[data-mail-write-reply="forward"]' }[key];
    const control = document.querySelector(selector);
    if (control !== null) {
      control.click();
      event.preventDefault?.();
    }
    return;
  }
  if (key === 'x') {
    if (mail.cursor !== null) {
      togglePick(mail.cursor);
      event.preventDefault?.();
    }
    return;
  }
  const threads = targets(event.target?.getAttribute?.('data-mail-row-thread'));
  if (threads.length === 0) {
    return;
  }
  const offered = mailActions(mail.place, threads.map(rowFor).filter((row) => row !== null)).map((action) => action.change);
  const wanted = { e: 'archive', I: 'read', U: 'unread', '#': 'trash', '!': 'spam' }[key] ?? (key === 's' ? offered.find((one) => one === 'star' || one === 'unstar') : key === 'l' ? 'label' : undefined);
  if (wanted === undefined) {
    return;
  }
  // Read and unread are offered by whichever the rows show; the keys may ask either.
  const allowed = offered.includes(wanted) || ((wanted === 'read' || wanted === 'unread') && (offered.includes('read') || offered.includes('unread')));
  if (!allowed) {
    return;
  }
  event.preventDefault?.();
  if (wanted === 'label') {
    toggleLabelPicker();
    return;
  }
  void organise(wanted, threads);
}


// ---------------------------------------------------------------------------
// Names for the numbers Texts and Calls show. One `person_find` for each
// batch of the values not yet known; a value one person alone holds gets that
// name, one answered with no one or several gets `null`, and one whose batch
// was refused, failed or is still unanswered is left out, so it keeps its
// label. The caller decides whether the answer is still wanted.
async function personNames(values, known = new Map()) {
  const names = new Map(known);
  for (const batch of nameBatches(nameLookupValues(values, known))) {
    let answer = null;
    try {
      answer = await call('person_find', { reach: batch.join('\n') });
    } catch {
      answer = null;
    }
    for (const [value, name] of soleHolderNames(batch, answer)) {
      names.set(value, name);
    }
  }
  return names;
}

// ---------------------------------------------------------------------------
// Texts: kept conversations from `text_threads` and `text_thread`, switchable
// between conversation rows (the grid component on desktop, two-line rows on
// phone) and messaging bubbles. Read-only; no browser storage is used.

const texts = {
  view: 0,
  mode: 'rows',
  line: '',
  search: '',
  lines: [],
  lineMap: new Map(),
  lineLabels: new Map(),
  // The names `person_find` gave the numbers this view shows, read again
  // each time Texts is drawn from the start.
  names: new Map(),
  conversations: [],
  next: null,
  moreBusy: false,
  selectedKey: '',
  selected: null,
  thread: null,
  olderBusy: false,
  focusMessage: '',
  grid: null,
  gridShape: '',
  gridBroken: false,
  gridQueue: Promise.resolve(),
  gridDraws: 0,
  gridObserver: null,
  returnFocusKey: '',
};

function takeDownTextsGrid(broken, made = null) {
  for (const one of new Set([made, texts.grid])) {
    try {
      one?.destroy();
    } catch {
      // Hosts are cleared below either way.
    }
  }
  texts.grid = null;
  texts.gridShape = '';
  texts.gridBroken = texts.gridBroken || broken;
  for (const place of [
    document.querySelector('[data-view="texts"] [data-grid-host="conversations"]'),
    document.querySelector('[data-view="texts"] [data-grid-toolbar]'),
  ]) {
    place?.replaceChildren();
  }
}

function forgetTexts() {
  texts.view += 1;
  texts.gridDraws += 1;
  takeDownTextsGrid(false);
  Object.assign(texts, {
    mode: 'rows',
    line: '',
    search: '',
    lines: [],
    lineMap: new Map(),
    lineLabels: new Map(),
    names: new Map(),
    conversations: [],
    next: null,
    moreBusy: false,
    selectedKey: '',
    selected: null,
    thread: null,
    olderBusy: false,
    focusMessage: '',
    gridBroken: false,
    returnFocusKey: '',
  });
  for (const selector of ['[data-texts-health]', '[data-texts-rows]', '[data-texts-messages]', '[data-texts-line]']) {
    document.querySelector(selector)?.replaceChildren();
  }
  for (const selector of ['[data-texts-state]', '[data-texts-empty]', '[data-texts-search-note]', '[data-texts-reading-state]', '[data-texts-reading-title]', '[data-texts-reading-sub]', '[data-texts-foot]', '[data-texts-reading-foot]']) {
    const node = document.querySelector(selector);
    if (node) {
      node.textContent = '';
      if (selector !== '[data-texts-reading-title]' && selector !== '[data-texts-reading-sub]' && selector !== '[data-texts-foot]' && selector !== '[data-texts-reading-foot]') {
        node.hidden = true;
      }
    }
  }
  for (const selector of ['[data-texts-health]', '[data-texts-line-row]', '[data-texts-grid-wrap]', '[data-texts-reading]', '[data-texts-more]', '[data-texts-older]', '[data-texts-retry]', '[data-texts-reading-retry]', '[data-texts-clear]']) {
    const node = document.querySelector(selector);
    if (node) node.hidden = true;
  }
  const input = document.querySelector('[data-texts-words]');
  if (input) input.value = '';
}

function textsShown() {
  return !document.querySelector('[data-view="texts"]').hidden;
}

function textConversationHref(row) {
  return textsHref({
    view: texts.mode,
    line: texts.line,
    openLine: row.line,
    search: texts.search,
    thread: row.thread ?? '',
    message: row.thread ? '' : row.message,
  });
}

function textBackHref() {
  return textsHref({ view: texts.mode, line: texts.line, search: texts.search });
}

function drawTextsHealth(captureStatus, lineMap, selectedLine = '') {
  const box = document.querySelector('[data-texts-health]');
  const summary = captureHealthSummary(captureStatus, lineMap, selectedLine, whenName);
  if (summary === null) {
    box.replaceChildren();
    box.hidden = true;
    return;
  }
  box.setAttribute('class', `texts-health${summary.attention ? ' texts-health-attention' : ''}`);
  const badgeClass = `badge${summary.state === 'fresh' ? ' badge-open' : summary.attention ? ' badge-waiting' : ''}`;
  box.replaceChildren(
    el(
      'p',
      { class: `texts-health-line${summary.attention ? ' texts-health-line-attention' : ''}`, 'data-texts-health-state': summary.state },
      el('span', { class: badgeClass, text: summary.badge }),
      ' ',
      el('span', { text: summary.text }),
    ),
    el('a', { class: 'texts-health-link', href: '#/settings?part=capture', text: 'Capture settings' }),
  );
  box.hidden = false;
}

function drawTextsLinePicker() {
  const row = document.querySelector('[data-texts-line-row]');
  const select = document.querySelector('[data-texts-line]');
  if (texts.lines.length <= 1) {
    row.hidden = true;
    select.replaceChildren();
    return;
  }
  select.replaceChildren(
    el('option', { value: '', selected: texts.line === '', text: 'All lines' }),
    ...texts.lines.map((one) =>
      el('option', {
        value: one.id,
        selected: texts.line === one.id,
        text: one.number ? `${one.label} (${one.number})` : one.label,
      }),
    ),
  );
  row.hidden = false;
}

function drawTextsSwitch() {
  for (const button of document.querySelectorAll('[data-texts-mode]')) {
    const mode = button.getAttribute('data-texts-mode');
    button.setAttribute('aria-pressed', mode === texts.mode ? 'true' : 'false');
  }
  document.querySelector('[data-view="texts"]').setAttribute('data-texts-view', texts.mode);
}

function textGridRowNodes(words, row) {
  const href = textConversationHref(row);
  const cell = (cls, ...children) => el('div', { class: `cell ${cls}`, 'data-text-row': words.key }, ...children);
  return {
    conversation: [
      cell(
        'cell-matter',
        el('a', { class: 'row-title', href, 'data-texts-row-key': words.key, 'aria-label': words.ariaLabel, text: words.party }),
        words.partyNumber === '' ? null : el('span', { class: 'row-next', 'aria-hidden': 'true', text: words.partyNumber }),
      ),
    ],
    direction: [
      cell(
        'cell-text',
        el('span', { class: `texts-dir-badge texts-dir-${words.direction}`, text: words.directionText }),
      ),
    ],
    last: [cell('cell-text', el('span', { class: 'texts-grid-preview', text: words.preview }))],
    line: [cell('cell-text', el('span', { text: words.lineLabel }))],
    when: [cell('cell-text', el('time', { datetime: words.happenedAt, text: words.when }))],
  };
}

function drawTextsGrid(rows, showLine) {
  const fence = { session: drawn.session, draw: texts.gridDraws };
  const next = texts.gridQueue.then(() => drawTextsGridNow(rows, showLine, fence));
  texts.gridQueue = next.catch(() => false);
  return next;
}

async function drawTextsGridNow(rows, showLine, fence) {
  const ended = () => fence.session !== drawn.session;
  const current = () => !ended() && fence.draw === texts.gridDraws;
  if (!current()) {
    if (ended()) takeDownTextsGrid(false);
    return false;
  }
  if (texts.gridBroken || typeof window.DilliGrid?.create !== 'function') {
    return false;
  }
  const shape = showLine ? 'multi' : 'single';
  if (texts.grid !== null && texts.gridShape !== shape) {
    takeDownTextsGrid(false);
  }
  if (texts.grid === null) {
    let made;
    let mounted = false;
    try {
      made = window.DilliGrid.create(document, {
        table: 'texts',
        presentation: true,
        root: document.querySelector('[data-view="texts"]'),
        sections: [{ name: 'conversations', placeholder: '' }],
        columns: TEXT_GRID_COLUMNS,
        groups: [],
        defaultView: textDefaultView(showLine),
        savedLayout: null,
        rowNoun: 'conversations',
        maxHeight: 'none',
      });
      mounted = (await within(made.mount(Promise.resolve()), GRID_START_LIMIT)) === true;
    } catch {
      mounted = false;
    }
    if (ended()) {
      takeDownTextsGrid(false, made);
      return false;
    }
    if (!mounted) {
      takeDownTextsGrid(true, made);
      return false;
    }
    texts.grid = made;
    texts.gridShape = shape;
    if (texts.gridObserver === null && typeof window.MutationObserver === 'function') {
      const textsToolbar = document.querySelector('[data-view="texts"] [data-grid-toolbar]');
      if (textsToolbar !== null) {
        texts.gridObserver = new window.MutationObserver(trimTextsColumnsMenu);
        texts.gridObserver.observe(textsToolbar, { childList: true, subtree: true });
      }
    }
    trimTextsColumnsMenu();
  }
  if (!current()) return false;
  const gridRows = rows.map((row) => {
    const words = textRowWords(row, texts.lineLabels, whenName, texts.names);
    return {
      key: words.key,
      kind: 'conversation',
      id: words.key,
      values: textGridValues(words),
      nodes: textGridRowNodes(words, row),
      className: words.key === texts.selectedKey ? 'row-open' : '',
    };
  });
  let drawnHere = false;
  try {
    drawnHere = (await within(texts.grid.render({ conversations: gridRows }, { kind: 'loaded' }), GRID_START_LIMIT)) === true;
  } catch {
    drawnHere = false;
  }
  if (ended()) {
    takeDownTextsGrid(false);
    return false;
  }
  if (!drawnHere) {
    takeDownTextsGrid(true);
    return false;
  }
  return current();
}

function drawTextsRowsList(rows, showLine) {
  const list = document.querySelector('[data-texts-rows]');
  const bubbles = texts.mode === 'bubbles';
  list.setAttribute('class', `texts-rows${bubbles ? ' texts-rows-bubbles' : ' texts-rows-compact'}`);
  list.replaceChildren(
    ...rows.map((row) => {
      const words = textRowWords(row, texts.lineLabels, whenName, texts.names);
      const selected = words.key === texts.selectedKey;
      const metaLine = [
        words.directionText,
        words.partyNumber || null,
        showLine ? words.lineLabel : null,
      ].filter(Boolean).join(' · ');
      return el(
        'li',
        { class: `texts-row${selected ? ' texts-row-open' : ''}`, 'data-text-row': words.key },
        el(
          'a',
          {
            class: 'texts-row-link',
            href: textConversationHref(row),
            'data-texts-row-key': words.key,
            'aria-current': selected ? 'true' : null,
            'aria-label': words.ariaLabel,
          },
          bubbles ? el('span', { class: 'texts-initial', 'aria-hidden': 'true', text: words.initial }) : null,
          el(
            'span',
            { class: 'texts-row-body' },
            el(
              'span',
              { class: 'texts-row-top' },
              el('span', { class: 'texts-row-party', text: words.party }),
              el('time', { class: 'texts-row-when', datetime: words.happenedAt, text: words.when }),
            ),
            el(
              'span',
              { class: 'texts-row-bottom' },
              el('span', { class: `texts-dir-tag texts-dir-${words.direction}`, text: metaLine }),
              el('span', { class: 'texts-row-preview', text: words.preview }),
            ),
          ),
        ),
      );
    }),
  );
}

async function drawTextsList() {
  if (!textsShown()) return;
  drawTextsSwitch();
  const gridWrap = document.querySelector('[data-texts-grid-wrap]');
  const list = document.querySelector('[data-texts-rows]');
  const empty = document.querySelector('[data-texts-empty]');
  const more = document.querySelector('[data-texts-more]');
  const foot = document.querySelector('[data-texts-foot]');
  const searchNote = document.querySelector('[data-texts-search-note]');
  const clearBtn = document.querySelector('[data-texts-clear]');
  const retryBtn = document.querySelector('[data-texts-retry]');

  clearBtn.hidden = texts.search === '';
  searchNote.textContent = texts.search === '' ? '' : `Showing conversations matching "${texts.search}". ${TEXT_SEARCH_NOTE}`;
  searchNote.hidden = texts.search === '';
  foot.textContent = TEXT_RETENTION_NOTE;
  retryBtn.hidden = true;

  if (texts.conversations.length === 0) {
    takeDownTextsGrid(false);
    gridWrap.hidden = true;
    list.replaceChildren();
    list.hidden = true;
    more.hidden = true;
    if (texts.search !== '') {
      empty.textContent = 'No kept text matches those words.';
    } else if (texts.lines.length === 0) {
      empty.replaceChildren(
        el('span', { text: 'No kept texts yet. ' }),
        el('a', { href: '#/settings?part=capture', text: 'Pair a capture device in Settings' }),
      );
    } else {
      empty.textContent = 'No kept texts yet.';
    }
    empty.hidden = false;
    return;
  }

  empty.hidden = true;
  const showLine = texts.lines.length > 1;
  const useGrid = texts.mode === 'rows' && !screenIs(NARROW) && !texts.gridBroken;
  texts.gridDraws += 1;
  const mine = texts.gridDraws;

  if (useGrid) {
    gridWrap.hidden = false;
    list.hidden = true;
    list.replaceChildren();
    const ok = await drawTextsGrid(texts.conversations, showLine);
    if (mine !== texts.gridDraws || !textsShown()) return;
    if (!ok) {
      gridWrap.hidden = true;
      list.hidden = false;
      drawTextsRowsList(texts.conversations, showLine);
    }
  } else {
    takeDownTextsGrid(false);
    gridWrap.hidden = true;
    list.hidden = false;
    drawTextsRowsList(texts.conversations, showLine);
  }

  more.hidden = texts.next === null;
  more.disabled = texts.moreBusy;
  more.textContent = texts.moreBusy ? 'Loading more…' : 'Show more';
  if (texts.returnFocusKey !== '' && texts.selected === null) {
    const key = texts.returnFocusKey;
    texts.returnFocusKey = '';
    const link = [...document.querySelectorAll('[data-texts-row-key]')].find((node) => node.getAttribute('data-texts-row-key') === key);
    (link ?? document.querySelector('[data-texts-row-key]') ?? document.querySelector('[data-texts-words]'))?.focus();
  }
}

function drawTextsConversation() {
  const reading = document.querySelector('[data-texts-reading]');
  const back = document.querySelector('[data-texts-back]');
  const backLabel = document.querySelector('[data-texts-back-label]');
  const title = document.querySelector('[data-texts-reading-title]');
  const sub = document.querySelector('[data-texts-reading-sub]');
  const state = document.querySelector('[data-texts-reading-state]');
  const retry = document.querySelector('[data-texts-reading-retry]');
  const older = document.querySelector('[data-texts-older]');
  const messagesBox = document.querySelector('[data-texts-messages]');
  const foot = document.querySelector('[data-texts-reading-foot]');

  back.setAttribute('href', textBackHref());
  backLabel.textContent = screenIs(MAIL_SPLIT) ? 'Close' : 'Texts';
  foot.textContent = TEXT_RETENTION_NOTE;

  if (texts.selected === null || texts.thread === null) {
    return;
  }
  const items = texts.thread.messages;
  const latestItem = items.at(-1);
  const came = latestItem?.with ?? null;
  const name = came === null || came.includes(',') ? null : nameOf(texts.names, came);
  const party = name ?? came ?? 'Conversation';
  const lineMeta = texts.lineMap.get(texts.thread.line);
  const lineText = lineMeta ? (lineMeta.number ? `${lineMeta.label} (${lineMeta.number})` : lineMeta.label) : texts.thread.line;

  title.textContent = party;
  sub.textContent = `${name === null ? '' : `${came} · `}${lineText} · ${items.length} ${items.length === 1 ? 'message' : 'messages'} loaded`;
  state.hidden = true;
  retry.hidden = true;
  older.hidden = texts.thread.next === null;
  older.disabled = texts.olderBusy;
  older.textContent = texts.olderBusy ? 'Loading older messages…' : 'Load older messages';

  const groups = textBubbleGroups(items, whenName, undefined, texts.names);
  const bubbles = texts.mode === 'bubbles';
  messagesBox.replaceChildren(
    ...groups.map((group) =>
      el(
        'section',
        { class: 'texts-day-group', 'aria-label': group.dayLabel },
        el('h3', { class: 'texts-day', text: group.dayLabel }),
        el(
          'ol',
          { class: bubbles ? 'texts-bubbles' : 'texts-msg-rows' },
          ...group.items.map((item) => {
            const focused = texts.focusMessage !== '' && item.message === texts.focusMessage;
            if (bubbles) {
              return el(
                'li',
                {
                  class: `texts-bubble-item ${item.isOut ? 'texts-bubble-out' : 'texts-bubble-in'}${focused ? ' texts-msg-focus' : ''}`,
                  'data-text-message': item.message,
                  'data-text-direction': item.direction,
                  'data-text-focus': focused ? 'yes' : null,
                },
                el(
                  'div',
                  { class: 'texts-bubble' },
                  el(
                    'p',
                    { class: 'texts-bubble-meta' },
                    el('span', { class: 'visually-hidden', text: `${item.accessiblePrefix}: ` }),
                    el('span', { class: 'texts-bubble-sender', text: item.senderLabel }),
                    ' · ',
                    el('span', { class: 'texts-bubble-dir', text: item.directionText }),
                    ' · ',
                    el('time', { datetime: item.happenedAt, text: item.timeText }),
                  ),
                  item.words === '' ? null : el('p', { class: 'texts-bubble-words', text: item.words }),
                  item.attachmentsText === '' ? null : el('p', { class: 'texts-bubble-attach muted', text: item.attachmentsText }),
                ),
              );
            }
            return el(
              'li',
              {
                class: `texts-msg-row${focused ? ' texts-msg-focus' : ''}`,
                'data-text-message': item.message,
                'data-text-direction': item.direction,
                'data-text-focus': focused ? 'yes' : null,
              },
              el(
                'p',
                { class: 'texts-msg-row-head' },
                el('span', { class: `texts-dir-badge texts-dir-${item.direction}`, text: item.directionText }),
                el('span', { class: 'texts-msg-row-sender', text: item.senderLabel }),
                el('time', { class: 'texts-msg-row-time muted', datetime: item.happenedAt, text: item.timeText }),
              ),
              item.words === '' ? null : el('p', { class: 'texts-msg-row-words', text: item.words }),
              item.attachmentsText === '' ? null : el('p', { class: 'texts-bubble-attach muted', text: item.attachmentsText }),
            );
          }),
        ),
      ),
    ),
  );
  const open = texts.thread.thread == null ? { message: texts.selected.message } : { thread: texts.thread.thread };
  const sms = smsReplyControl({ origin: 'conversation', line: texts.thread.line, ...open });
  if (sms !== null) messagesBox.append(sms);
  reading.hidden = false;
  if (texts.focusMessage !== '') {
    [...messagesBox.querySelectorAll('[data-text-message]')]
      .find((node) => node.getAttribute('data-text-message') === texts.focusMessage)
      ?.scrollIntoView?.({ block: 'center' });
  }
}

async function renderTexts(path, params, token) {
  texts.view += 1;
  const viewNow = texts.view;
  const session = drawn.session;
  const here = () => latest(token) && texts.view === viewNow && session === drawn.session;

  const route = parseTextsRoute(path, params);
  const prevSelectedKey = texts.selectedKey;
  texts.mode = route.view;
  if (!TEXT_VIEWS.includes(texts.mode)) texts.mode = 'rows';
  texts.line = route.line;
  texts.search = route.search;
  texts.focusMessage = route.direct ? route.message : '';

  const hasSelection = (route.openLine !== '' && (route.thread !== '' || route.message !== ''));
  texts.selected = hasSelection
    ? { line: route.openLine, thread: route.thread, message: route.message }
    : null;
  texts.selectedKey = hasSelection
    ? conversationKey({ line: route.openLine, thread: route.thread || null, message: route.message })
    : '';
  if (!hasSelection && prevSelectedKey !== '') {
    texts.returnFocusKey = prevSelectedKey;
  }

  drawTextsSwitch();
  document.querySelector('[data-texts-words]').value = texts.search;
  const state = document.querySelector('[data-texts-state]');
  const retry = document.querySelector('[data-texts-retry]');
  const reading = document.querySelector('[data-texts-reading]');
  const readingState = document.querySelector('[data-texts-reading-state]');
  const readingRetry = document.querySelector('[data-texts-reading-retry]');
  const readingMessages = document.querySelector('[data-texts-messages]');
  const olderBtn = document.querySelector('[data-texts-older]');
  const back = document.querySelector('[data-texts-back]');
  const backLabel = document.querySelector('[data-texts-back-label]');
  back.setAttribute('href', textBackHref());
  backLabel.textContent = screenIs(MAIL_SPLIT) ? 'Close' : 'Texts';

  state.textContent = 'Loading texts…';
  state.hidden = false;
  retry.hidden = true;

  if (hasSelection) {
    reading.hidden = false;
    readingState.textContent = 'Loading conversation…';
    readingState.hidden = false;
    readingRetry.hidden = true;
    olderBtn.hidden = true;
    readingMessages.replaceChildren();
    document.querySelector('[data-texts-reading-title]').textContent = '';
    document.querySelector('[data-texts-reading-sub]').textContent = '';
  } else {
    texts.thread = null;
    reading.hidden = true;
    readingMessages.replaceChildren();
    readingState.hidden = true;
    readingRetry.hidden = true;
    olderBtn.hidden = true;
  }

  const listInput = {
    ...(texts.line !== '' ? { line: texts.line } : {}),
    ...(texts.search !== '' ? { search: texts.search } : {}),
  };
  const threadInput = hasSelection
    ? {
        line: route.openLine,
        ...(route.thread !== '' ? { thread: route.thread } : { message: route.message }),
      }
    : null;

  const [linesAnswer, captureAnswer, listAnswer, threadAnswer] = await Promise.all([
    call('line_list'),
    call('capture_status'),
    call('text_threads', listInput),
    threadInput === null ? Promise.resolve(null) : call('text_thread', threadInput),
  ]);
  if (!here()) return;
  // Names are read again with each drawing from the start, so one accepted
  // since the last is shown, and one taken off a number is not.
  const shown = [
    ...(listAnswer.result === 'listed' ? listAnswer.conversations : []),
    ...(threadAnswer?.result === 'thread' ? threadAnswer.texts : []),
  ];
  const names = await personNames(textNameValues(shown));
  if (!here()) return;
  texts.names = names;

  texts.lines = linesAnswer.result === 'listed' && Array.isArray(linesAnswer.lines) ? linesAnswer.lines : [];
  texts.lineMap = new Map(texts.lines.map((one) => [one.id, one]));
  texts.lineLabels = new Map(texts.lines.map((one) => [one.id, one.label]));
  drawTextsLinePicker();
  drawTextsHealth(captureAnswer, texts.lineMap, texts.line);

  if (listAnswer.result !== 'listed') {
    texts.conversations = [];
    texts.next = null;
    takeDownTextsGrid(false);
    document.querySelector('[data-texts-grid-wrap]').hidden = true;
    document.querySelector('[data-texts-rows]').replaceChildren();
    document.querySelector('[data-texts-empty]').hidden = true;
    document.querySelector('[data-texts-more]').hidden = true;
    say(state, listAnswer);
    retry.hidden = false;
  } else {
    state.hidden = true;
    texts.conversations = listAnswer.conversations;
    texts.next = listAnswer.next ?? null;
    texts.moreBusy = false;
    await drawTextsList();
    if (!here()) return;
  }

  if (threadAnswer !== null) {
    if (threadAnswer.result === 'thread') {
      texts.thread = {
        line: threadAnswer.line,
        thread: threadAnswer.thread,
        messages: [...threadAnswer.texts],
        next: threadAnswer.next ?? null,
      };
      texts.olderBusy = false;
      const resolvedKey = conversationKey({
        line: threadAnswer.line,
        thread: threadAnswer.thread,
        message: threadAnswer.texts.at(-1)?.message ?? route.message,
      });
      if (resolvedKey !== texts.selectedKey) {
        texts.selectedKey = resolvedKey;
        await drawTextsList();
        if (!here()) return;
      }
      drawTextsConversation();
      if (prevSelectedKey !== texts.selectedKey) {
        reading.focus({ preventScroll: true });
      }
    } else if (threadAnswer.result === 'unknown_thread') {
      texts.thread = null;
      readingState.textContent = 'This conversation is no longer available. Texts past their one-year retention window are not shown.';
      readingState.hidden = false;
      readingRetry.hidden = true;
      readingMessages.replaceChildren();
    } else {
      texts.thread = null;
      say(readingState, threadAnswer);
      readingRetry.hidden = false;
      readingMessages.replaceChildren();
    }
  }
}

async function moreTextThreads() {
  if (texts.moreBusy || texts.next === null || !textsShown()) return;
  const viewNow = texts.view;
  const session = drawn.session;
  texts.moreBusy = true;
  const more = document.querySelector('[data-texts-more]');
  more.disabled = true;
  more.textContent = 'Loading more…';
  const answer = await call('text_threads', {
    ...(texts.line !== '' ? { line: texts.line } : {}),
    ...(texts.search !== '' ? { search: texts.search } : {}),
    page: texts.next,
  });
  if (session !== drawn.session || viewNow !== texts.view) return;
  if (answer.result === 'listed') {
    const names = await personNames(textNameValues(answer.conversations), texts.names);
    if (session !== drawn.session || viewNow !== texts.view) return;
    texts.names = names;
  }
  texts.moreBusy = false;
  if (answer.result !== 'listed') {
    showAnswer(answer);
    more.disabled = false;
    more.textContent = 'Show more';
    return;
  }
  const seen = new Set(texts.conversations.map(conversationKey));
  for (const row of answer.conversations) {
    const key = conversationKey(row);
    if (!seen.has(key)) {
      seen.add(key);
      texts.conversations.push(row);
    }
  }
  texts.next = answer.next ?? null;
  await drawTextsList();
}

async function loadOlderTexts() {
  if (texts.olderBusy || texts.thread === null || texts.thread.next === null || !textsShown()) return;
  const viewNow = texts.view;
  const session = drawn.session;
  const target = texts.thread;
  texts.olderBusy = true;
  const btn = document.querySelector('[data-texts-older]');
  btn.disabled = true;
  btn.textContent = 'Loading older messages…';
  const input = {
    line: target.line,
    ...(target.thread !== null ? { thread: target.thread } : { message: target.messages[0]?.message ?? texts.selected?.message }),
    page: target.next,
  };
  const answer = await call('text_thread', input);
  if (session !== drawn.session || viewNow !== texts.view || texts.thread !== target) return;
  if (answer.result === 'thread') {
    const names = await personNames(textNameValues(answer.texts), texts.names);
    if (session !== drawn.session || viewNow !== texts.view || texts.thread !== target) return;
    texts.names = names;
  }
  texts.olderBusy = false;
  if (answer.result !== 'thread') {
    showAnswer(answer);
    btn.disabled = false;
    btn.textContent = 'Load older messages';
    return;
  }
  const existing = new Set(target.messages.map((item) => item.message));
  const older = answer.texts.filter((item) => !existing.has(item.message));
  target.messages = [...older, ...target.messages];
  target.next = answer.next ?? null;
  texts.focusMessage = '';
  drawTextsConversation();
}

function escapeTexts() {
  if (!textsShown() || document.querySelector('dialog[open]')) return false;
  if (texts.selected !== null && screenIs(MAIL_SPLIT) && document.activeElement?.closest?.('[data-texts-reading]')) {
    const link = [...document.querySelectorAll('[data-texts-row-key]')].find((node) => node.getAttribute('data-texts-row-key') === texts.selectedKey);
    (link ?? document.querySelector('[data-texts-row-key]') ?? document.querySelector('[data-texts-words]'))?.focus();
    return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Which view an address shows.

export function viewsFor(path, beside) {
  const matter = path.startsWith('/matter/');
  return {
    brief: path === '/' || (matter && beside),
    matter: matter && !beside,
    mail: path === '/mail' || path.startsWith('/mail/thread/'),
    texts: path === '/texts' || path.startsWith('/texts/'),
    calls: path === '/calls' || path.startsWith('/calls/'),
    contacts: path === '/contacts' || path.startsWith('/contacts/'),
    search: path === '/search',
    held: path === '/held',
    accounts: path === '/accounts',
    settings: path === '/settings',
    start: path === '/start' || path.startsWith('/start/'),
    projects: parseProjectsRoute(path) !== null,
    more: path === '/more',
  };
}

// What goes back to its top when the address changes: 'all', or the names of
// the regions, as the page marks them with data-scroll, that do. Opening a
// matter beside the grid, or closing it, keeps the Brief where it was, and
// the other matter's details start at their top. In Mail on a wide screen
// the list goes back when the mailbox, the place or the
// search changes, and the conversation when another one opens. On a narrower
// screen the Brief and Mail keep the page where it was, as they did. Every
// other change starts at the top.
export function scrollResets(before, now, wide, beside = wide) {
  const from = viewsFor(before.path, beside);
  const to = viewsFor(now.path, beside);
  const same = (name) => before.params.get(name) === now.params.get(name);
  if (from.brief && to.brief && same('show')) {
    return before.path === now.path ? [] : ['panel'];
  }
  if (from.mail && to.mail) {
    if (!wide) {
      return [];
    }
    return [...(same('account') && same('place') && same('search') ? [] : ['list']), ...(before.path === now.path ? [] : ['reading'])];
  }
  if (from.texts && to.texts) {
    if (!wide) {
      return [];
    }
    return [...(same('line') && same('search') && same('view') ? [] : ['list']), ...(same('open_line') && same('thread') && same('message') && before.path === now.path ? [] : ['reading'])];
  }
  if (from.contacts && to.contacts && wide) return ['contact-detail'];
  return 'all';
}

// The keys that scroll a page, and the region they scroll on a view in the
// frame when focus is on nothing, by the name the page marks it with: the
// Brief's rows, Mail's conversation when one is open and its list otherwise,
// and the one body of every other view.
const SCROLL_KEYS = ['PageDown', 'PageUp', 'Home', 'End', 'ArrowDown', 'ArrowUp', ' '];

export function scrollOwnerFor(views, reading) {
  if (views.brief) {
    return 'rows';
  }
  if (views.mail || views.texts) {
    return reading ? 'reading' : 'list';
  }
  if (views.contacts) return reading ? 'contact-detail' : 'contacts';
  return 'page';
}

// The views the navigation shows only on a wide screen, which More lists.
const MORE_VIEWS = ['contacts', 'projects', 'held', 'accounts', 'start'];

// The navigation entry an address belongs to.
function navFor(path, params) {
  if (path === '/' || path.startsWith('/matter/')) {
    const show = briefListMode(params);
    return show === 'history' ? 'settings' : show;
  }
  if (path.startsWith('/mail')) {
    return 'mail';
  }
  if (path === '/texts' || path.startsWith('/texts/')) {
    return 'texts';
  }
  if (path === '/calls' || path.startsWith('/calls/')) return 'calls';
  if (path === '/contacts' || path.startsWith('/contacts/')) return 'contacts';
  if (path === '/projects' || path.startsWith('/projects/')) {
    return 'projects';
  }
  // Every step of the walk belongs to its one entry, Set-up steps.
  return path.startsWith('/start') ? 'start' : path.slice(1);
}

function enteredBriefDetail(event) {
  if (event.defaultPrevented || event.button > 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  const link = event.target?.closest?.('a');
  const href = link?.getAttribute('href');
  if (link?.closest('[data-kind-section]')) rememberBriefEntry(href);
}

function rememberBriefEntry(href) {
  if (!href?.startsWith('#/matter/') || href === location.hash) return;
  const rows = document.querySelector('[data-scroll="rows"]');
  const origin = fromList('#/');
  const restoreScroll = !screenIs(MATTER_BESIDE);
  briefEntry = { href, entered: false, origin, restoreScroll, page: window.scrollY, body: document.body.scrollTop, rows: rows.scrollTop };
}

function briefScrollPosition() {
  return [document.querySelector('[data-scroll="rows"]').scrollTop, document.body.scrollTop, window.scrollY];
}

function restoreBriefEntry(entry) {
  if ((location.hash || '#/') !== entry.origin) return;
  const row = [...document.querySelectorAll('[data-view="brief"] .row-title')].find((link) =>
    link.getAttribute('href').split('?')[0] === entry.href.split('?')[0] && visibleControl(link));
  const active = document.activeElement;
  // A remount can refocus the origin link before restoring the page's scroll.
  // A different live control keeps the focus it already owns.
  if (active !== row && active !== document.body && visibleControl(active) && !active.classList.contains('tabulator-cell')) return;
  if (entry.restoreScroll && briefScrollPosition().some((value, at) => value !== entry.landing[at])) return;
  if (entry.restoreScroll) {
    document.querySelector('[data-scroll="rows"]').scrollTop = entry.rows;
    document.body.scrollTop = entry.body;
    window.scrollTo(0, entry.page);
  }
  if (row) revealBriefRow(row);
  if (active !== row) (row ?? document.querySelector('[data-scroll="rows"]')).focus({ preventScroll: true });
}

function finishBriefBack() {
  const entry = pendingBriefBack;
  if (!entry || !latest(entry.token)) return;
  pendingBriefBack = null;
  restoreBriefEntry(entry);
}

// Observe the Brief's menu gesture around the grid's existing reorder. Only
// displaced labels move. The grip, checkbox, pin and drop surface stay put.
function wireBriefColumnMotion(toolbar) {
  let dragging = null;
  let latestMove = 0;
  function clearDrag() {
    dragging?.removeAttribute('data-brief-column-drag');
    dragging = null;
  }
  toolbar.addEventListener('dragstart', (event) => {
    const grip = event.target.closest('.dg-col-grip');
    if (!grip) return;
    clearDrag();
    dragging = grip.closest('[data-grid-col]');
    dragging.setAttribute('data-brief-column-drag', '');
  }, true);
  toolbar.addEventListener('dragend', clearDrag, true);
  toolbar.addEventListener('toggle', (event) => {
    if (event.target.hasAttribute('data-grid-columns') && !event.target.open) clearDrag();
  }, true);
  function moved(event) {
    const row = event.target.closest('[data-grid-col]');
    if (!row) return;
    const panel = row.closest('.dg-columns-panel');
    if (!panel) return;
    const arrow = event.target.closest('.dg-col-grip') && ['ArrowUp', 'ArrowLeft', 'ArrowDown', 'ArrowRight'].includes(event.key);
    const drop = event.type === 'drop' && dragging && dragging !== row;
    if (!arrow && !drop) return;
    const key = (drop ? dragging : row).getAttribute('data-grid-col');
    const previous = [...panel.querySelectorAll('[data-grid-col]')];
    const keys = previous.map((item) => item.getAttribute('data-grid-col'));
    const motion = briefMotion();
    const before = motion ? previous.map((item) => item.getBoundingClientRect().top) : [];
    if (drop) clearDrag();
    const move = ++latestMove;
    // A native key or drop can reach a microtask checkpoint between capture
    // and the grid's target handler. Read the final menu in the next frame.
    window.requestAnimationFrame(() => {
      if (move !== latestMove) return;
      const rows = [...toolbar.querySelectorAll('[data-grid-columns][open] [data-grid-col]')];
      const current = rows.map((item) => item.getAttribute('data-grid-col'));
      const index = current.indexOf(key);
      if (index < 0 || index === keys.indexOf(key)) return;
      const label = rows[index].querySelector('.dg-col-name').textContent;
      announceBriefMotion(`${label}, column ${index + 1} of ${rows.length}.`);
      if (!motion) return;
      const after = rows.map((item) => item.getBoundingClientRect().top);
      rows.forEach((item, position) => {
        const offset = before[keys.indexOf(current[position])] - after[position];
        if (current[position] === key || !offset) return;
        item.querySelector('.dg-col-name').animate([{ transform: `translateY(${offset}px)` }, { transform: 'none' }], { duration: 140, easing: 'ease-out' });
      });
    });
  }
  toolbar.addEventListener('keydown', moved, true);
  toolbar.addEventListener('drop', moved, true);
}

async function rerender(counts = null, { stateRefresh = false, keepMatter = null, reconcile = true, afterBrief = null, rowContinuation = null } = {}) {
  if (smsMount?.route !== location.hash) retireSmsMount();
  if (briefSmsRoute !== location.hash || !briefSmsHere()) {
    resetBriefSmsReview();
    briefSmsRoute = location.hash;
  }
  if (briefMailLaunch !== null && briefMailLaunch.route !== location.hash) {
    const recovery = mailRecoveryRoute(briefMailLaunch.account);
    if (recovery?.thread !== briefMailLaunch.thread || recovery?.message !== briefMailLaunch.message) briefMailLaunch = null;
  }
  drawn.latest += 1;
  const token = drawn.latest;
  const session = drawn.session;
  const route = location.hash;
  const current = () => latest(token) && session === drawn.session && route === location.hash;
  const asked = { heard: drawn.heard, unanswered: drawn.unanswered };
  const { path, params } = readRoute();
  const beside = screenIs(MATTER_BESIDE);
  const views = viewsFor(path, beside);
  if (!Object.values(views).some(Boolean)) {
    location.hash = '#/';
    return;
  }
  const signedInWalk = views.start && walkStep(path, params) !== 'signin';
  if (viewProof === null && (views.texts || views.calls || views.settings || signedInWalk)) {
    await call('whoami');
    if (!current()) return;
  }
  const open = path.startsWith('/matter/') ? path.slice('/matter/'.length) : null;
  const badgeReply = stateRefresh && !views.brief ? call('brief_list') : null;
  const anchor = briefRefreshMatter(counts);
  const matterReply = badgeReply && views.matter && anchor?.id === open ? call('matter_get', { matter: open }) : null;
  const badgeRead = badgeReply && readBriefCounts(current, counts, badgeReply, matterReply);
  for (const [name, shown] of Object.entries(views)) {
    document.querySelector(`[data-view="${name}"]`).hidden = !shown;
  }
  // The status bar is on every view. A detail open over it closes when the
  // view changes.
  const shown = Object.keys(views).find((name) => views[name]);
  if (shown !== drawn.view) {
    drawn.view = shown;
    closeStatus();
  }
  // With Mail the bar also says how fresh Mail's list is. Leaving Mail ends
  // its view.
  document.querySelector('[data-mail-status]').hidden = !views.mail;
  if (!views.mail) {
    mailLeft();
  }
  if (!views.calls) callsPage?.clear();
  if (!views.contacts) contactsPage?.leave();
  if (!views.settings) clearGoogleContacts();
  const here = navFor(path, params);
  for (const link of document.querySelectorAll('[data-nav]')) {
    link.setAttribute('aria-current', link.getAttribute('data-nav') === here ? 'page' : 'false');
  }
  // More, where the navigation has no room for them, holds the views shown
  // only on a wide screen: it is the entry shown while one of them is open.
  if (MORE_VIEWS.includes(here)) {
    document.querySelector('[data-nav="more"]').setAttribute('aria-current', 'page');
  }
  if (open !== sources.matter) {
    sources.matter = open;
    sources.states = new Map();
  }
  const panel = document.querySelector('[data-panel]');
  panel.hidden = !(views.brief && open !== null);
  // One matter is drawn at a time, beside the grid or on its own page. A box
  // that shows another matter than the one now opening, or that this view
  // does not use, is emptied at once, so no control of the matter before is
  // left to act on while the next one loads. A box redrawn for the same
  // matter keeps what it shows until the new drawing replaces it.
  const boxes = [
    { box: panel.querySelector('[data-panel-matter]'), state: panel.querySelector('[data-panel-state]'), used: views.brief },
    { box: document.querySelector('[data-matter]'), state: document.querySelector('[data-matter-state]'), used: views.matter },
  ];
  for (const { box, state, used } of boxes) {
    if (!used || open === null || box.getAttribute('data-shows') !== open) {
      if (box.children.length > 0) {
        closeMore();
        box.replaceChildren();
      }
      box.setAttribute('data-shows', '');
      drawnMatterDetails.delete(box);
      state.hidden = true;
    }
  }
  drawMatterPending();
  if (views.brief) {
    view.show = briefListMode(params);
    view.open = open;
    document.querySelector('[data-panel-close]').setAttribute('href', fromList('#/'));
    const before = matterReads.get(open);
    // The panel can disprove an attributable total even when the write
    // concerned a different row. Let that list show its totals while the
    // unrelated detail loads, leaving attribution until the reads agree.
    const deferCountEffects = Boolean(counts?.delta && open !== null);
    const prepaintCounts = deferCountEffects && anchor.id !== open;
    const brief = await renderBrief(token, current, counts, stateRefresh, { deferCountEffects, prepaintCounts, rowContinuation });
    const continuation = afterBrief && current() ? await afterBrief(current) : null;
    if (open !== null && current()) {
      const box = boxes[0].box;
      const row = view.matters.get(open);
      const baseline = row ?? (anchor?.id === open ? anchor : before);
      const reply = deferCountEffects ? call('matter_get', { matter: open }) : undefined;
      await renderMatter(open, params, box, boxes[0].state, token, stateRefresh, keepMatter, reply);
      const detail = matterReads.get(open);
      // Either read may be newer. An omitted row only matters here when an
      // earlier explicit disposition and the newer detail prove a change.
      if (stateRefresh && reconcile && current() && view.brief !== null &&
          (baseline && newerConflictingDisposition(detail, baseline) ||
           row && drawnMatterDetails.has(box) && !currentMatterDetail(row, box))) {
        return rerender(null, { stateRefresh: true, keepMatter: { id: open, version: detail.version }, reconcile: false,
          rowContinuation: continuation });
      }
      if (deferCountEffects && brief && current()) {
        const answer = await reply;
        const sameMatter = anchor.id === open;
        const changedBesidesReceipt = !sameMatter && before && newerConflictingDisposition(detail, before);
        const refresh = brief.prepainted ? { ...counts, prepainted: brief.prepainted } : counts;
        const confirmed = changedBesidesReceipt ? null : briefCountsConfirmedByDetail(refresh, answer, sameMatter ? anchor : baseline);
        if (current() && (!prepaintCounts || confirmed?.delta)) {
          drawBriefCounts(brief.list, confirmed, { alreadyPainted: prepaintCounts });
        }
      }
    }
    // The person is signed in: mail is read ahead, once a session.
    if (view.brief !== null) {
      void readAhead(drawn.session);
    }
  } else if (views.mail) {
    await renderMail(path, params);
    // Read ahead only once the mailboxes were listed: the person is signed in.
    if (mail.listedIn === drawn.session) {
      void readAhead(drawn.session);
    }
  } else if (views.texts) {
    await renderTexts(path, params, token);
  } else if (views.calls) {
    callsPage ??= makeCallsView({ root: document.querySelector('[data-view="calls"]'), el, call, whenName, rerender, personNames, sourceGlyph,
      smsReply: (row) => smsReplyControl({ origin: 'call', call: row.message, ...(row.matter ? { matter: row.matter.id } : {}) }) });
    await callsPage.render(path);
  } else if (views.contacts) {
    contactsPage ??= makeContactsView({
      root: document.querySelector('[data-view="contacts"]'), el,
      call: (operation, input, valid) => valid?.() === false ? SESSION_ENDED : call(operation, input),
      gmailOriginal, sourceIcon: sourceGlyph, within, gridLimit: GRID_START_LIMIT,
    });
    await contactsPage.render(path);
  } else if (views.matter) {
    view.open = null;
    const show = briefListMode(params);
    const origin = matterLinkEntry?.href === route ? matterLinkEntry.origin : contactsPage?.matterOrigin(route);
    const back = document.querySelector('[data-matter-back]');
    back.setAttribute('href', origin ?? fromList('#/', show));
    back.querySelector('[data-matter-back-label]').textContent = origin?.startsWith('#/contacts/') ? 'Back to contact'
      : origin?.startsWith('#/search') ? 'Back to Search' : show === 'history' ? 'Brief history' : 'The Brief';
    await renderMatter(open, params, boxes[1].box, boxes[1].state, token, stateRefresh, keepMatter, matterReply);
  } else if (views.search) {
    await renderSearch(params.get('words') ?? '', token);
  } else if (views.held) {
    await renderHeld(token);
  } else if (views.accounts) {
    await renderAccounts(params, token);
  } else if (views.start) {
    await renderStart(path, params, token);
  } else if (views.projects) {
    await projects.draw(document.querySelector('[data-view="projects"]'), path);
  } else if (views.more) {
    // More is a list of links, drawn once with the page.
  } else {
    const state = document.querySelector('[data-settings-state]');
    state.textContent = params.get('signin') === '1' ? 'Sign in to see the Brief.' : '';
    state.hidden = state.textContent === '';
    await renderSettings(token, params);
  }
  if (badgeRead) await badgeRead;
  // The status bar's items. The Brief asks for them with its rows. Every
  // other view asks once it is drawn, with two exceptions. The walk's first
  // step asks the install nothing: there the bar says that no one is signed
  // in, unless this session has already answered that someone is, when it
  // keeps the mailboxes and sorting it showed. And a view the install did not
  // answer does not ask it twice more: while this draw was under way a
  // request went unanswered and none was answered, so the bar keeps what it
  // said, as it does when the Brief cannot be loaded.
  if (!views.brief && latest(token) && session === drawn.session) {
    if (views.start && walkStep(path, params) === 'signin') {
      if (drawn.answered !== session) {
        drawSignedOut();
      }
    } else if (!(drawn.unanswered > asked.unanswered && drawn.heard === asked.heard)) {
      const freshness = renderFreshness(token);
      if (!stateRefresh) await freshness;
    }
  }
  // Any screen a signed-in person sees, the first-run walk apart: the mail
  // this device keeps is this sign-in's, and what is older than a day goes.
  if (!views.start && session === drawn.session && drawn.answered === session) {
    void mailStart(session);
  }
  return token;
}

if (typeof document !== 'undefined') {
  writer.initDropNotice();
  wireAgentDialog();
  wireCaptureDialog();
  for (const form of [
    ...document.querySelectorAll('[data-view="settings"] form[data-operation]'),
    ...document.querySelectorAll('[data-view="start"] form[data-operation]'),
    document.querySelector('[data-agent-create]'),
    document.querySelector('[data-capture-pair-form]'),
  ]) {
    if ('sortSetting' in form.dataset) {
      const output = form.querySelector('output');
      const save = form.querySelector('[data-sort-save]');
      const name = form.querySelector('[data-setting-now]').dataset.settingNow;
      save.addEventListener('click', () => {
        const attempt = sortingWrites.get(name)?.retry;
        if (attempt === undefined || busy.has(form)) return;
        void submitSorting(form, null, document.activeElement === save ? save : null, location.hash, attempt);
      });
      form.addEventListener('input', () => {
        form.dataset.sortEdited = 'true';
        if (output.dataset.state?.startsWith('saved')) {
          output.textContent = '';
          output.dataset.state = 'idle';
        }
      });
    }
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      void submit(form);
    });
  }
  const connectForm = document.querySelector('[data-connect]');
  connectForm.addEventListener('submit', (event) => {
    event.preventDefault();
    void submitConnect(connectForm);
  });
  document.querySelector('[data-retry]').addEventListener('click', () => void retryBrief());
  document.querySelector('[data-views-open]').addEventListener('click', () => openViews());
  document.querySelector('[data-fields-open]').addEventListener('click', () => openFields());
  document.querySelector('[data-filter]').addEventListener('input', (event) => {
    view.filter = event.target.value;
    void drawBrief();
  });
  // A tap anywhere on a row opens its matter; its own links and buttons keep
  // their own work.
  document.querySelector('[data-kinds]').addEventListener('click', (event) => {
    if (event.target.closest('a, button, input, select, summary, label') !== null) {
      return;
    }
    const row = event.target.closest('.tabulator-row');
    const id = row?.querySelector('[data-row]')?.getAttribute('data-row') ?? undefined;
    if (id !== undefined) {
      const href = fromList(`#/matter/${id}`);
      rememberBriefEntry(href);
      location.hash = href;
    }
  });
  // The grids of the three kinds scroll sideways together, under the one
  // row of column titles.
  document.querySelector('[data-kinds]').addEventListener(
    'scroll',
    (event) => {
      const holder = event.target;
      if (holder.classList === undefined || !holder.classList.contains('tabulator-tableholder')) {
        return;
      }
      for (const other of document.querySelectorAll('[data-kinds] .tabulator-tableholder')) {
        if (other !== holder && other.scrollLeft !== holder.scrollLeft) {
          other.scrollLeft = holder.scrollLeft;
        }
      }
    },
    true,
  );
  // Mail search, Show more, the mailbox chosen, and the locked frame reports.
  const mailRows = document.querySelector('[data-mail-rows]');
  mailRows.addEventListener('keydown', mailRowKey);
  mailRows.addEventListener('click', (event) => {
    if (!screenIs(WIDE) || event.defaultPrevented || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) {
      return;
    }
    const link = event.target?.closest?.('.mail-row-link');
    if (link && mail.place !== 'drafts' && link.getAttribute('data-mail-row-thread') === mail.thread) {
      const reading = document.querySelector('[data-mail-reading]');
      if (!reading.hidden) {
        reading.focus({ preventScroll: true });
      }
    }
  });
  bindMailSelection(mailRows);
  for (const compose of document.querySelectorAll('[data-mail-write-compose]')) {
    compose.addEventListener('click', () => void writer.begin('new', null, null, compose));
  }
  document.querySelector('[data-mail-places-toggle]').addEventListener('click', () => {
    if (document.querySelector('[data-mail-places-box]').hidden) showMailPlaces();
    else closeMailPlaces(true);
  });
  document.querySelector('[data-mail-places-control]').addEventListener('keydown', mailPlacesKey);
  const leaveMailPlaces = (event) => {
    if (!event.target?.closest?.('[data-mail-places-control]')) closeMailPlaces();
  };
  document.addEventListener('pointerdown', leaveMailPlaces);
  document.addEventListener('focusin', leaveMailPlaces);
  window.addEventListener('resize', fitMailPlaces);
  document.addEventListener('scroll', fitMailPlaces, { capture: true, passive: true });
  document.querySelector('[data-mail-search]').addEventListener('submit', (event) => {
    event.preventDefault();
    const words = document.querySelector('[data-mail-words]').value.trim();
    document.querySelector('[data-mail-account]').value = mail.account ?? '';
    location.hash = mailHref(words === '' ? { place: 'primary' } : { search: words });
  });
  const moreButton = document.querySelector('[data-mail-more]');
  moreButton.addEventListener('click', () => void moreMail(moreButton));
  document.querySelector('[data-mail-box]').addEventListener('change', (event) => {
    location.hash = `#/mail?${new URLSearchParams({ account: event.target.value })}`;
  });
  // Texts view controls: view switch, search, clear, line filter, pagination, grid row click, retry.
  document.querySelector('[data-texts-switch]').addEventListener('click', (event) => {
    const btn = event.target.closest('[data-texts-mode]');
    const nextMode = btn?.getAttribute('data-texts-mode');
    if (!TEXT_VIEWS.includes(nextMode) || nextMode === texts.mode) return;
    location.hash = textsHref({
      view: nextMode,
      line: texts.line,
      openLine: texts.selected?.line ?? '',
      search: texts.search,
      thread: texts.selected?.thread ?? '',
      message: texts.selected?.thread ? '' : (texts.selected?.message ?? ''),
    });
  });
  const pendingReview = document.querySelector('[data-sms-pending-review]');
  pendingReview.addEventListener('click', () => openBriefSmsReview(pendingReview));
  document.querySelector('[data-texts-search]').addEventListener('submit', (event) => {
    event.preventDefault();
    const words = document.querySelector('[data-texts-words]').value.trim();
    location.hash = textsHref({ view: texts.mode, line: texts.line, search: words });
  });
  document.querySelector('[data-texts-clear]').addEventListener('click', () => {
    document.querySelector('[data-texts-words]').value = '';
    location.hash = textsHref({ view: texts.mode, line: texts.line });
  });
  document.querySelector('[data-texts-line]').addEventListener('change', (event) => {
    location.hash = textsHref({ view: texts.mode, line: event.target.value, search: texts.search });
  });
  document.querySelector('[data-texts-more]').addEventListener('click', () => void moreTextThreads());
  document.querySelector('[data-texts-older]').addEventListener('click', () => void loadOlderTexts());
  document.querySelector('[data-texts-retry]').addEventListener('click', () => void rerender());
  document.querySelector('[data-texts-reading-retry]').addEventListener('click', () => void rerender());
  document.querySelector('[data-texts-grid-wrap]').addEventListener('click', (event) => {
    if (event.target.closest('a, button, input, select, summary, label') !== null) return;
    const row = event.target.closest('.tabulator-row');
    const link = row?.querySelector('[data-texts-row-key]');
    if (link) {
      location.hash = link.getAttribute('href');
    }
  });
  window.addEventListener('message', (event) => heardFromFrame(event));
  window.addEventListener('pagehide', writer.suspend);
  window.addEventListener('pagehide', concealSms);
  window.addEventListener('pageshow', (event) => { if (event.persisted) void revalidateSms(); });
  window.addEventListener('focus', () => { if (hostedSms || smsConcealed) void revalidateSms(); });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') concealSms();
    else if (hostedSms || smsConcealed) void revalidateSms();
  });
  window.addEventListener('pageshow', (event) => { if (event.persisted && mailShown()) writer.enter(mail.place); });
  // Gmail's own letters, when focus is not in a field, and Escape in Texts.
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !event.defaultPrevented && (contactsPage?.escape() || escapeTexts())) {
      event.preventDefault?.();
      return;
    }
    mailKey(event);
  });
  // In the frame the page itself does not scroll, so a key that scrolls,
  // pressed while focus is on nothing, would do nothing. Focus goes to the
  // region that scrolls on this view first, and the same key then scrolls it.
  document.addEventListener('keydown', (event) => {
    const nowhere = document.activeElement === null || document.activeElement === document.body;
    if (!nowhere || !SCROLL_KEYS.includes(event.key) || event.ctrlKey || event.altKey || event.metaKey || !screenIs(WIDE)) {
      return;
    }
    const views = viewsFor(readRoute().path, screenIs(MATTER_BESIDE));
    const readingOpen = views.contacts
      ? !document.querySelector('[data-contact-detail]').hidden
      : views.texts
      ? !document.querySelector('[data-texts-reading]').hidden
      : !document.querySelector('[data-mail-reading]').hidden;
    const owner = scrollOwnerFor(views, readingOpen);
    document.querySelector(`[data-view="${drawn.view}"] [data-scroll="${owner}"]`)?.focus({ preventScroll: true });
  });
  // The window coming back first lets go of what turned a day old, then asks
  // Gmail what changed, for the view on screen, while Mail is shown.
  const comeBack = () => {
    if (mailShown() && mail.account !== null) {
      writer.enter(mail.place);
      dropTooOld();
      void refreshMail(mailFence(), true);
    }
  };
  // The other tabs of this browser: one that signs out or disconnects a
  // mailbox tells the others, which let go of its mail.
  if (typeof window.BroadcastChannel === 'function') {
    mailChannel = new window.BroadcastChannel('diligent-mail');
    mailChannel.addEventListener('message', (event) => heardFromTabs(event.data));
  }
  window.addEventListener('focus', comeBack);
  document.addEventListener('visibilitychange', comeBack);
  document.querySelector('[data-search]').addEventListener('submit', (event) => {
    event.preventDefault();
    const words = document.getElementById('search-words').value.trim();
    location.hash = `#/search?${new URLSearchParams({ words })}`;
  });
  // The detail over the status bar closes by a tap elsewhere or Escape, as
  // any popover does; its item then says it is closed.
  document.getElementById('status-detail').addEventListener('toggle', (event) => {
    if (event.newState === 'closed') {
      statusShown.key = null;
      for (const button of document.querySelectorAll('[data-status-item]')) {
        button.setAttribute('aria-expanded', 'false');
      }
    }
  });
  // Each part of Settings named beside them brings its part into view.
  document.querySelector('[data-settings-parts]').addEventListener('click', (event) => {
    const part = event.target.closest('[data-goto]');
    if (part !== null) {
      scrollToSettingsPart(part.dataset.goto);
    }
  });
  document.getElementById('more').addEventListener('click', (event) => {
    const choice = event.target.closest('[data-more]');
    if (choice !== null) {
      void chooseMore(choice.dataset.more);
    }
  });
  document.getElementById('more').addEventListener('keydown', escapeMoreToRetry);
  document.querySelector('[data-more-day]').addEventListener('input', () => clearMoreDayError(document.getElementById('more')));
  const github = document.getElementById('github-issue');
  github?.querySelector('form').addEventListener('submit', (event) => event.preventDefault());
  const onGitHubProposalInput = () => githubProposalInput?.();
  github?.querySelector('[name="title"]').addEventListener('input', onGitHubProposalInput);
  github?.querySelector('[name="body"]').addEventListener('input', onGitHubProposalInput);
  github?.querySelector('[data-github-close]').addEventListener('click', closeGitHubIssue);
  github?.addEventListener('cancel', (event) => {
    event.preventDefault();
    closeGitHubIssue();
  });
  // Crossing to a narrow screen or back draws the rows again in the other
  // layout; crossing the wide line moves an open matter beside the grid or
  // onto its own page.
  if (typeof window.matchMedia === 'function') {
    // The strip of views is drawn again with the rows, and closes a sheet
    // of views as a narrow screen's strip does: only what is drawn decides.
    window.matchMedia(NARROW).addEventListener('change', () => drawBrief());
    window.matchMedia(NARROW).addEventListener('change', () => {
      layoutMailHeader();
      if (mailShown() && mail.readyView === mail.view) {
        drawMailActions();
      }
      if (textsShown()) {
        void drawTextsList();
      }
    });
    window.matchMedia(MAIL_SPLIT).addEventListener('change', () => {
      if (textsShown() && texts.selected !== null) {
        drawTextsConversation();
      }
    });
    window.matchMedia(WIDE).addEventListener('change', () => void rerender());
    window.matchMedia(MATTER_BESIDE).addEventListener('change', () => {
      if (readRoute().path.startsWith('/matter/')) {
        void rerender();
      }
    });
  }
  // The browser tells of each change of the room the grid has, and a narrow
  // grid is fitted to it.
  let pendingFrame = false;
  const fitDonePending = () => {
    if (!window.requestAnimationFrame || pendingFrame ||
        ![...matterWrites.values()].some((write) => write.action === 'Done' && savingMatterWrite(write))) return;
    pendingFrame = true;
    window.requestAnimationFrame(() => {
      pendingFrame = false;
      drawMatterPending();
    });
  };
  if (typeof window.ResizeObserver === 'function') {
    new window.ResizeObserver(fitGridToRoom).observe(document.querySelector('[data-kinds]'));
    const sheet = document.querySelector('link[href="/app.css"]')?.sheet;
    if (sheet) {
      const stack = document.querySelector('.notice-stack');
      const header = document.querySelector('header.bar');
      // Publish the measured geometry through the app's loaded stylesheet.
      const rule = sheet.insertRule('body {}', sheet.cssRules.length);
      const stackSize = sheet.cssRules[rule].style;
      fitNotesEditor = () => {
        if (screenIs(WIDE)) return;
        const form = document.querySelector('[data-view="matter"]:not([hidden]) .field-edit[data-draft-key$=":notes"]');
        if (!form) return;
        const before = form.getBoundingClientRect();
        const stackBounds = stack.getBoundingClientRect();
        const notices = stack.querySelector('.notice:not([hidden])');
        const obstructed = before.top < stackBounds.top && before.bottom + 4 > stackBounds.top;
        // Keep the compact form through this notice so fitting it cannot
        // expand it into the same obstruction on the next measurement.
        const shortWarning = window.innerHeight <= 450 && form.querySelector('.field-messages') !== null;
        const compact = shortWarning || Boolean(notices && (obstructed || form.hasAttribute('data-notes-fit')));
        form.toggleAttribute('data-notes-fit', compact);
        if (!compact) return;
        const formTop = form.getBoundingClientRect().top;
        const headerBottom = header.getBoundingClientRect().bottom;
        // Reserve only the warning, controls and their rings at a visible
        // editor's current position. Their fitted height depends on the
        // stack, so using it here would feed one resize back into the other.
        let editorEdge = 0;
        if (formTop >= headerBottom) {
          const room = shortNotesRoom(form);
          const edge = Math.ceil(formTop + room.editor);
          if (edge + room.notice <= stack.getBoundingClientRect().bottom) editorEdge = edge;
        }
        const noticeTop = `${editorEdge}px`;
        if (stackSize.getPropertyValue('--notes-notice-top') !== noticeTop) stackSize.setProperty('--notes-notice-top', noticeTop);
        const height = `${Math.ceil(stack.getBoundingClientRect().height)}px`;
        if (stackSize.getPropertyValue('--notice-stack-height') !== height) stackSize.setProperty('--notice-stack-height', height);
        // An outside title edit can wrap above the form. Read its new start
        // without moving the page or taking focus from the person.
        const offset = Math.max(0, Math.ceil(formTop - headerBottom - 4));
        const next = `${offset}px`;
        if (stackSize.getPropertyValue('--editor-top-offset') !== next) stackSize.setProperty('--editor-top-offset', next);
      };
      const stackRoom = new window.ResizeObserver(() => {
        stackSize.setProperty('--notice-header-height', `${header.offsetHeight}px`);
        const scrolls = stack.scrollHeight > stack.clientHeight;
        if (scrolls && !stack.hasAttribute('tabindex')) stack.setAttribute('tabindex', '0');
        else if (!scrolls && stack.hasAttribute('tabindex')) stack.removeAttribute('tabindex');
        fitNotesEditor();
      });
      for (const box of [header, stack, ...stack.children]) stackRoom.observe(box);
      let previousHeight = 0;
      const stackContent = new window.ResizeObserver(() => {
        const height = Math.ceil(stack.getBoundingClientRect().height);
        stackSize.setProperty('--notice-stack-height', `${height}px`);
        const focus = recoveryFocus;
        recoveryFocus = null;
        if (focus?.detail && followsMatterNotice(focus) && visibleControl(focus.control)) {
          revealMatterRecoveryFocus(focus.control);
        } else if (!focus?.detail && height > previousHeight && focus && focus.control === document.activeElement &&
            focus.intent === briefScrollIntent && focus.route === location.hash && visibleControl(focus.control)) {
          const overlap = briefRecoveryOverlap(focus.control, focus.control.getBoundingClientRect());
          if (overlap?.within && overlap.covered > 0) overlap.owner.scrollTop += Math.ceil(overlap.covered);
        }
        previousHeight = height;
        fitRecoveryRoom();
        fitDonePending();
      });
      for (const box of [stack, document.querySelector('[data-matter-recovery]'), document.querySelector('[data-snooze-refusal]')]) {
        stackContent.observe(box);
      }
    }
  }
  // The count of fits running starts again at each thing done from outside.
  window.addEventListener('resize', () => {
    fitsStartAgain();
    refitRecoveryRoom();
    const saved = grid.sourceFocus;
    if (saved && window.requestAnimationFrame) {
      const { innerWidth: width, innerHeight: height } = window;
      window.requestAnimationFrame(() => finishBriefSourceResize(saved, width, height));
    }
  });
  window.addEventListener('resize', fitColumnsMenu);
  window.addEventListener('resize', fitNotesEditor);
  document.addEventListener('scroll', (event) => {
    if (event.target === document.body || event.target === document.scrollingElement || event.target === document) fitNotesEditor();
  }, { capture: true, passive: true });
  document.addEventListener('scroll', fitDonePending, { capture: true, passive: true });
  document.addEventListener('scroll', rememberBriefSourceScroll, { capture: true, passive: true });
  window.addEventListener('resize', fitDonePending);
  document.addEventListener('pointerdown', fitsStartAgain, true);
  document.addEventListener('keydown', fitsStartAgain, true);
  document.addEventListener('click', fitsStartAgain, true);
  document.addEventListener('change', fitsStartAgain, true);
  // The browser tells of each time the component draws its controls again,
  // and a phone's Columns menu is trimmed of Done's row.
  const briefToolbar = document.querySelector('[data-view="brief"] [data-grid-toolbar]');
  briefToolbar.addEventListener('toggle', fitColumnsMenu, true);
  wireBriefColumnMotion(briefToolbar);
  document.querySelector('[data-view="brief"]').addEventListener('click', enteredBriefDetail);
  if (typeof window.MutationObserver === 'function') {
    new window.MutationObserver(trimColumnsMenu).observe(document.querySelector('[data-view="brief"] [data-grid-toolbar]'), { childList: true, subtree: true });
  }
  // Hear a toggle before the component redraws and saves the layout.
  document.querySelector('[data-view="brief"] [data-grid-toolbar]').addEventListener('change', columnTouched, true);
  // Wire the Texts grid toolbar into the same frame sizing and clickable column labels.
  const textsToolbar = document.querySelector('[data-view="texts"] [data-grid-toolbar]');
  if (textsToolbar !== null) {
    textsToolbar.addEventListener('toggle', fitColumnsMenu, true);
    textsToolbar.addEventListener('change', columnTouched, true);
  }
  document.querySelector('[data-view="texts"] [data-scroll="list"]')?.addEventListener('scroll', fitColumnsMenu);
  let shownBefore = readRoute();
  let previousHash = location.hash;
  for (const event of ['pointerdown', 'keydown', 'wheel', 'touchstart', 'touchmove', 'input']) {
    document.addEventListener(event, (interaction) => {
      pendingBriefBack = null;
      if (event === 'pointerdown') grid.sourceFocus = grid.doneFocus = grid.issueFocus = null;
      if (event !== 'input' && (event !== 'keydown' || SCROLL_KEYS.includes(interaction.key))) {
        const before = briefScrollIntent++;
        // A pointer press, or Space on the focused button, can be midway
        // through activation when the viewport changes. Neither is a scroll.
        const activation = event === 'pointerdown' || event === 'touchstart' || interaction.key === ' ';
        const action = activation && recoveryActionControl(interaction.target);
        if (action && action === document.activeElement && (event !== 'keydown' || action.matches('button'))) {
          if (recoveryAction?.control === action && recoveryAction.intent === before) recoveryAction.intent = briefScrollIntent;
          if (recoveryInspection?.intent === before) recoveryInspection.intent = briefScrollIntent;
        }
      }
    }, { capture: true, passive: true });
  }
  document.addEventListener('focusin', (event) => {
    if (event.target !== document.body) {
      briefFocusIntent += 1;
      revealMatterRecoveryFocus(event.target);
      const action = recoveryActionControl(event.target);
      if (action) {
        recoveryAction = { control: action, intent: briefScrollIntent, route: location.hash };
        refitRecoveryRoom();
      }
      rememberBriefSourceFocus();
      const done = event.target.closest('[data-tracker-control="matter-done"]');
      grid.doneFocus = done?.closest('[data-view="brief"]') ? { id: done.getAttribute('data-done-for'), version: done.getAttribute('data-done-version'),
        scroll: briefScrollIntent, session: drawn.session, route: location.hash } : null;
      const issue = event.target.closest('.row-issue');
      grid.issueFocus = issue?.closest('[data-view="brief"]') ? {
        matter: issue.closest('[data-row-issue]').getAttribute('data-row-issue'),
        receipt: issue.getAttribute('data-tracker-control-qid'),
        scroll: briefScrollIntent, session: drawn.session, route: location.hash,
      } : null;
    }
    if (pendingBriefBack && !event.target.closest('.tabulator-row')) pendingBriefBack = null;
  });
  window.navigation?.addEventListener('navigate', (event) => {
    if (event.hashChange) briefSmsRouteGeneration += 1;
  });
  window.addEventListener('hashchange', (event) => {
    if (event?.oldURL !== event?.newURL || previousHash !== location.hash) {
      briefSmsRouteGeneration += 1;
      resetBriefSmsReview();
      retireSmsMount();
    }
    clearSnoozeRefusal();
    briefFocusIntent += 1;
    if (matterLinkEntry?.href === previousHash && matterLinkEntry.origin === location.hash) {
      matterLinkEntry.returnFocus = { changes: briefFocusIntent, scroll: briefScrollIntent };
    } else if (matterLinkEntry?.href !== location.hash) {
      matterLinkEntry = null;
    }
    if (matterCallEntry?.href === previousHash && matterCallEntry.origin === location.hash) {
      matterCallEntry.returnFocus = { changes: briefFocusIntent, scroll: briefScrollIntent };
    } else if (matterCallEntry && (matterCallEntry.origin !== previousHash || matterCallEntry.href !== location.hash)) {
      matterCallEntry = null;
    }
    previousHash = location.hash;
    recoveryInspection = recoveryAction = null;
    grid.sourceFocus = grid.doneFocus = grid.issueFocus = null;
    if (githubIssueRoute !== null && githubIssueRoute !== location.hash) closeGitHubIssue();
    const now = readRoute();
    contactsPage?.remember(now.path);
    const restore = briefEntry && now.path === '/' && (location.hash || '#/') === briefEntry.origin
      && shownBefore.path === briefEntry.href.split('?')[0].slice(1) ? briefEntry : null;
    if (pendingBriefBack && (location.hash || '#/') !== pendingBriefBack.origin) pendingBriefBack = null;
    if (!now.path.startsWith('/matter/')) briefEntry = null;
    closeMailPlaces(viewsFor(now.path, false).mail && Boolean(document.activeElement?.closest('[data-mail-places-box]')));
    const back = scrollResets(shownBefore, now, screenIs(WIDE), screenIs(MATTER_BESIDE));
    if (back === 'all') {
      // Narrower than the frame the page scrolls as one, in the window or in
      // the room above the status bar.
      window.scrollTo(0, 0);
      document.body.scrollTop = 0;
    }
    for (const owner of document.querySelectorAll('[data-scroll]')) {
      if (back === 'all' || back.includes(owner.getAttribute('data-scroll'))) {
        owner.scrollTop = 0;
      }
    }
    shownBefore = now;
    if (restore) pendingBriefBack = { ...restore, landing: briefScrollPosition() };
    void rerender();
  });
  void rerender();
}
