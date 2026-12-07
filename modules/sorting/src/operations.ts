import { LINK_LIMITS } from '../../../contracts/link.ts';
import { MAIN_ACTIONS, MATTER_KINDS, MATTER_LIMITS } from '../../../contracts/matter.ts';
import type { Operation } from '../../../contracts/operation.ts';
import { PERSON_NAME_LIMIT } from '../../../contracts/person.ts';
import { OUTCOMES, SOURCE_LIMITS } from '../../../contracts/source-message.ts';

// How many messages one `sort_next` hands over at most. Ten keeps one call
// inside the hosting plan's limit on outside requests, since at the `full`
// level each message is one read.
export const BATCH = 10;
// A run that is not used for this long ends as timed out.
export const QUIET_MINUTES = 30;
// How many held messages `held_list` returns at most.
export const HELD_LIMIT = 100;
// How many person links one matter takes, removed ones included. Past it a
// record's person is not added. It keeps what a record reads about a matter's
// people to one query of each kind, however long the matter has lived.
export const PEOPLE_ON_MATTER = 50;

// The most characters each text of a record may hold. A longer one answers
// `too_long`. The quote and the summary are the target map's proposals.
export const RECORD_LIMITS = {
  reason: SOURCE_LIMITS.reason,
  title: MATTER_LIMITS.title,
  next_action: MATTER_LIMITS.next_action,
  owed_by: MATTER_LIMITS.owed_by,
  summary: MATTER_LIMITS.summary,
  latest_update: MATTER_LIMITS.latest_update,
  timing: MATTER_LIMITS.timing,
  quote: LINK_LIMITS.quote,
  sender: LINK_LIMITS.sender,
  person_name: PERSON_NAME_LIMIT,
} as const;

export type LimitedField = keyof typeof RECORD_LIMITS;

// The most a quote of a mail holds. It also holds no more than half of the
// body its run was handed, so that the quote is never most of a short mail.
export const MAIL_QUOTE_LIMIT = 120;

// These inputs are declared far wider than their limits, so that a text over
// its limit reaches the work and is answered `too_long` by name. The limit
// itself is in each input's meaning.
const WIDE = 60_000;

function limited(field: LimitedField, meaning: string, min = 0): Operation['input'][string] {
  return { kind: 'text', meaning: `${meaning} At most ${RECORD_LIMITS[field].toLocaleString('en-US')} characters, on one line.`, required: false, min, max: WIDE };
}

const noRun = "The run named is not an open sort run of the caller's.";

// The run a call acts on. Every call names its run, so it acts on that run
// and no other, whatever opened or ended while the call was on its way.
const run = { kind: 'text', meaning: 'The ID of the sort run, as sort_start gave it.', required: true, max: 64 } as const;

// The operations sorting offers, as the operations list shows them.
export const sortingOperations: readonly Operation[] = [
  {
    name: 'sort_status',
    part: 'sorting',
    meaning: 'For each account: how many messages wait to be sorted, how many are held, the last complete sort and the last attempt. Also each capture line’s last check-in and last try, and the open sort run if there is one.',
    level: 'read',
    changes: false,
    bookkeeping: true,
    request_id: false,
    input: {},
    results: { status: 'How fresh the sorting is, account by account.' },
  },
  {
    name: 'sort_start',
    part: 'sorting',
    meaning: "Open a sort run, or pick up the caller's own open run. One run is open at a time.",
    level: 'prepare',
    changes: true,
    request_id: true,
    input: {},
    results: {
      started: 'A sort run was opened for the caller.',
      resumed: "The caller's own sort run was still open, and is picked up.",
      run_open_elsewhere: 'A sort run that belongs to another caller is open.',
      nothing_waiting: 'No message waits to be sorted. No run was opened.',
    },
  },
  {
    name: 'sort_next',
    part: 'sorting',
    meaning: `The oldest messages that still have no outcome, at most ${BATCH}, for the sort run named. Mail comes with its words at full and its IDs at reference. Texts and calls come whole at either level while available. A call includes its transcript revision, zero before it has words. An offer can still be recorded once its words expire.`,
    level: 'prepare',
    changes: false,
    bookkeeping: true,
    request_id: false,
    input: { run },
    results: {
      messages: 'The next messages to sort, oldest first.',
      none_left: 'No message is left for this run to hand over.',
      run_ended: noRun,
    },
  },
  {
    name: 'sort_record',
    part: 'sorting',
    meaning:
      "Record one message's outcome in the sort run named: no_action, held with a reason, or linked to a matter. A linked record makes a matter or updates one's sorted fields, attaches the message with a short quote, and may propose a person or close the matter. A field the person set is left as it is.",
    level: 'prepare',
    changes: true,
    request_id: true,
    input: {
      run,
      message: { kind: 'text', meaning: 'The ID of the message, as sort_next gave it.', required: true, max: 64 },
      call_revision: { kind: 'count', meaning: 'For a call only: its revision as given by sort_next.', required: false, min: 0, max: 2_147_483_647 },
      outcome: { kind: 'choice', meaning: 'no_action, linked to a matter, or held for the person with a reason.', required: true, choices: OUTCOMES },
      reason: limited('reason', 'Why, in one line. Needed with held, allowed with no_action.', 1),
      matter: { kind: 'text', meaning: 'With linked: the ID of the matter the message belongs to. Left out, a new matter is made, which needs title, kind and lane.', required: false, max: 64 },
      title: limited('title', "With linked: the matter's title.", 1),
      kind: { kind: 'choice', meaning: 'With linked: the kind of matter.', required: false, choices: MATTER_KINDS },
      lane: { kind: 'text', meaning: 'With linked: the lane, in lowercase letters, digits and dashes.', required: false, max: MATTER_LIMITS.lane },
      next_action: limited('next_action', 'With linked: the next action.'),
      owed_by: limited('owed_by', "With linked: who owes the next action: you for the person, or the other party's name."),
      summary: limited('summary', 'With linked: the summary of the matter.'),
      latest_update: limited('latest_update', 'With linked: what this message added.'),
      timing: limited('timing', 'With linked: when it is wanted, in a few words.'),
      main_action: { kind: 'choice', meaning: "With linked: the matter's one main action.", required: false, choices: MAIN_ACTIONS },
      quote: {
        kind: 'text',
        meaning: `Needed with linked: a short quote from the message, on one line. Of a mail, at most ${MAIL_QUOTE_LIMIT} characters and no more than half of the body sort_next handed over, rounded down. Of a text or a call, at most ${RECORD_LIMITS.quote} characters. Leave it out only for a mail so short that half of its body comes to no character.`,
        required: false,
        min: 1,
        max: WIDE,
      },
      sender: limited('sender', "Needed with linked: the sender's name, as the message gave it.", 1),
      close: { kind: 'yes_no', meaning: 'With linked: true when the message shows the matter is finished.', required: false },
      person: { kind: 'text', meaning: 'With linked: the ID of a person on record to propose for the matter.', required: false, max: 64 },
      person_name: limited('person_name', 'With linked: the name of a person not yet on record to propose for the matter.', 1),
    },
    results: {
      recorded: "The message's outcome was recorded.",
      owner_field: "The message's outcome was recorded. A field the person had set was left as it was.",
      not_in_run: "That message is not waiting in the caller's sort run: the run was not handed it, or it already has its outcome.",
      call_changed: 'Ask sort_next and record the revision of the call it hands over.',
      run_ended: noRun,
      unknown_matter: 'No matter has that ID. Nothing was recorded.',
      matter_dismissed: 'The person dismissed that matter. Nothing was recorded.',
      unknown_person: 'No person has that ID. Nothing was recorded.',
      too_long: 'A text was longer than its limit. Nothing was recorded.',
    },
  },
  {
    name: 'sort_finish',
    part: 'sorting',
    meaning: "Close the sort run named, which is the caller's own, and return its receipt.",
    level: 'prepare',
    changes: true,
    request_id: true,
    input: { run },
    results: { receipt: "The run has ended. This is its receipt.", run_ended: noRun },
  },
  {
    name: 'sort_stop',
    part: 'sorting',
    meaning: 'Stop the sort run named and return its receipt. The person may stop any run. An agent may stop its own.',
    level: 'prepare',
    changes: true,
    request_id: true,
    input: { run },
    results: { receipt: 'The run was stopped. This is its receipt.', run_ended: 'The run named is not open, or is not one the caller may stop.' },
  },
  {
    name: 'sort_receipt',
    part: 'sorting',
    meaning: 'The receipt of a sort run that has ended, as it was given.',
    level: 'read',
    changes: false,
    bookkeeping: true,
    request_id: false,
    input: { run: { kind: 'text', meaning: 'The ID of the sort run.', required: true, max: 64 } },
    results: { receipt: 'The receipt of that run.', unknown_run: 'No sort run that has ended has that ID.' },
  },
  {
    name: 'held_list',
    part: 'sorting',
    meaning: `The messages held for the person, each with its reason, the longest held first. At most ${HELD_LIMIT}.`,
    level: 'read',
    changes: false,
    bookkeeping: true,
    request_id: false,
    input: {},
    results: { listed: 'The held messages.' },
  },
  {
    name: 'held_release',
    part: 'sorting',
    meaning: 'Send a held message back to be sorted. Its held outcome stays in its history.',
    level: 'you',
    changes: true,
    request_id: true,
    input: { message: { kind: 'text', meaning: 'The ID of the held message.', required: true, max: 64 } },
    results: { released: 'The message waits to be sorted again.', not_held: 'No held message has that ID.' },
  },
];
