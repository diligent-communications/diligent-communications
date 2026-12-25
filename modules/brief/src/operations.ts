import { FIELD_LIMITS, FIELD_TYPES } from '../../../contracts/field.ts';
import { MATTER_KINDS, MATTER_LIMITS, MATTER_STATES } from '../../../contracts/matter.ts';
import type { Operation } from '../../../contracts/operation.ts';
import { VIEW_LIMITS } from '../../../contracts/view.ts';

// How many matters `matter_search` returns at most.
export const SEARCH_LIMIT = 50;
export const WORDS_LIMIT = 200;
// How many conversations `matter_by_thread` takes at most.
export const THREADS_LIMIT = 100;
export const PERSON_HISTORY_SIZE = 30;
export const PERSON_HISTORY_LIMIT = 100;

const matterInput = { kind: 'text', meaning: 'The ID of the matter.', required: true, max: 64 } as const;
const versionOf = (what: string, required: boolean, max = 2_147_483_647) => ({ kind: 'count', meaning: `The version of the ${what} that was shown.`, required, min: 1, max }) as const;
// Leave one safe integer for the version written by Undo.
const MAX_DONE_VERSION = Number.MAX_SAFE_INTEGER - 1;
const fieldInput = { kind: 'text', meaning: 'The ID of the field.', required: true, max: 64 } as const;
const choicesMeaning = `One choice to a line, at most ${FIELD_LIMITS.choices}, each 1 to ${FIELD_LIMITS.choice} characters.`;

const unknownMatter = 'No matter has that ID.';
export const REPLY_CONTEXT_RESULTS = {
  mail_parent: 'The selected email has a saved mailbox, conversation and original for Mail to check.',
  unknown_matter: unknownMatter,
  changed_since: 'The matter changed. Choose the email again.',
  not_linked: 'The selected original is no longer linked here.',
  not_mail: 'The selected original is not email.',
  source_unavailable: 'Diligent cannot open this saved email in Mail.',
};

// The operations brief offers in this slice, as the operations list shows them.
export const briefOperations: readonly Operation[] = [
  {
    name: 'brief_list',
    part: 'brief',
    meaning:
      'Matters grouped by kind: money, do, reply, each with its count. The Brief shows open matters and due snoozes. Waiting shows matters marked waiting. Both put the matter that has waited longest first. History shows done and dismissed matters, newest disposition first within each kind. A lane narrows the selection.',
    level: 'read',
    changes: false,
    request_id: false,
    input: {
      show: { kind: 'choice', meaning: 'brief for the Brief, waiting for matters marked waiting, history for done and dismissed matters. brief unless given.', required: false, choices: ['brief', 'waiting', 'history'] },
      lane: { kind: 'text', meaning: 'Only the matters in this lane.', required: false, max: MATTER_LIMITS.lane },
    },
    results: { brief: 'The selected matters, grouped by kind.' },
  },
  {
    name: 'matter_get',
    part: 'brief',
    meaning: 'One matter, with the messages behind it, the people on it and its dated history, newest first.',
    level: 'read',
    changes: false,
    request_id: false,
    input: { matter: matterInput },
    results: { matter: 'The matter with that ID.', unknown_matter: unknownMatter },
  },
  {
    name: 'reply_context',
    part: 'brief',
    meaning: 'Find the saved mailbox, conversation and original of the selected email on this matter.',
    level: 'you',
    changes: false,
    request_id: false,
    input: {
      matter: matterInput,
      version: versionOf('matter', true, Number.MAX_SAFE_INTEGER),
      link: { kind: 'text', meaning: 'The selected link from matter_get.', required: true, max: 64 },
      source: { kind: 'text', meaning: 'The original ID on that link from matter_get.', required: true, max: 64 },
    },
    results: REPLY_CONTEXT_RESULTS,
  },
  {
    name: 'matter_search',
    part: 'brief',
    meaning: `Find matters in any state, done and dismissed included, whose words hold these words. At most ${SEARCH_LIMIT}, newest first.`,
    level: 'read',
    changes: false,
    request_id: false,
    input: { words: { kind: 'text', meaning: 'The words to find.', required: true, max: WORDS_LIMIT } },
    results: { found: 'The matters whose words hold the words given.' },
  },
  {
    name: 'matter_by_thread',
    part: 'brief',
    meaning: `The matter each of these mail conversations of one mailbox belongs to, for the conversations with a message linked to one. At most ${THREADS_LIMIT} conversations. Nothing is asked of Gmail.`,
    level: 'read',
    changes: false,
    request_id: false,
    input: {
      account: { kind: 'text', meaning: 'The ID of the mailbox, as account_list gives it.', required: true, max: 64 },
      threads: { kind: 'text', meaning: `The conversations' IDs, as mail_list gives them, separated by commas, at most ${THREADS_LIMIT}.`, required: true, max: THREADS_LIMIT * 201 },
    },
    results: { found: 'Each conversation linked to a matter, with the matter.' },
  },
  {
    name: 'person_history',
    part: 'brief',
    meaning: 'Read linked history for one saved person, newest first. Includes confirmed matter assignments and their active message links.',
    level: 'read',
    changes: false,
    request_id: false,
    input: {
      person: { kind: 'text', meaning: 'The ID of the saved person.', required: true, max: 64 },
      page: { kind: 'text', meaning: 'The next cursor from the previous answer for this person and size.', required: false, max: 200 },
      size: { kind: 'count', meaning: `Rows per page, ${PERSON_HISTORY_SIZE} unless given.`, required: false, min: 1, max: PERSON_HISTORY_LIMIT },
    },
    results: { listed: 'The person’s linked history on this page.', unknown_person: 'No person has that ID.' },
  },
  {
    name: 'matter_edit',
    part: 'brief',
    meaning:
      'Change the title, notes, due date, kind or lane of a matter. Give the version of the matter that was shown. Each field changed is then the person\'s. An agent needs the owner\'s Brief authority.',
    level: 'act',
    changes: true,
    request_id: true,
    input: {
      matter: matterInput,
      version: versionOf('matter', true),
      title: { kind: 'text', meaning: `The title, 1 to ${MATTER_LIMITS.title} characters.`, required: false, max: MATTER_LIMITS.title },
      notes: { kind: 'text', meaning: `Notes, at most ${MATTER_LIMITS.notes} characters, on as many lines as needed. Empty clears them.`, required: false, min: 0, max: MATTER_LIMITS.notes, lines: 'many' },
      due: { kind: 'text', meaning: 'The due date, as YYYY-MM-DD. Empty clears it.', required: false, min: 0, max: 10 },
      kind: { kind: 'choice', meaning: 'The kind of matter.', required: false, choices: MATTER_KINDS },
      lane: { kind: 'text', meaning: 'The lane: lowercase letters, digits and dashes.', required: false, max: MATTER_LIMITS.lane },
    },
    results: {
      changed: 'The matter was changed.',
      already_so: 'Every field given already had that value. Nothing was changed.',
      unknown_matter: unknownMatter,
    },
  },
  {
    name: 'matter_set_state',
    part: 'brief',
    meaning: 'Mark a matter done, waiting, snoozed until a time, or dismissed, or reopen it with open. Give the version shown to apply the change only to that version; an agent must give it, and may only dismiss, restore or reopen. An agent needs the owner\'s Brief authority.',
    level: 'act',
    changes: true,
    request_id: true,
    input: {
      matter: matterInput,
      to: { kind: 'choice', meaning: 'The state: open reopens it.', required: true, choices: MATTER_STATES },
      version: versionOf('matter', false, MAX_DONE_VERSION),
      until: { kind: 'text', meaning: 'With snoozed only: the UTC time it comes back, such as 2026-12-01T08:00:00Z.', required: false, max: 30 },
    },
    results: {
      changed: 'The matter is now in that state.',
      already_so: 'The matter was already in that state. Nothing was changed.',
      changed_since: 'The matter changed first. Read it again.',
      unknown_matter: unknownMatter,
    },
  },
  {
    name: 'matter_done',
    part: 'brief',
    meaning: 'Mark the version of a matter you read Done. Only a change returns a done_version for matter_undo_done.',
    level: 'act',
    changes: true,
    request_id: true,
    input: { matter: matterInput, version: versionOf('matter', true, MAX_DONE_VERSION - 1) },
    results: {
      changed: 'The matter was marked Done. Keep done_version to undo this change.',
      already_so: 'The matter was already Done. Nothing was changed.',
      unknown_matter: unknownMatter,
    },
  },
  {
    name: 'matter_undo_done',
    part: 'brief',
    meaning: 'Undo your own exact matter_done change if the matter is still at that version. An elapsed snooze returns to Open.',
    level: 'act',
    changes: true,
    request_id: true,
    input: {
      matter: matterInput,
      done_version: { ...versionOf('matter', true, MAX_DONE_VERSION), meaning: 'The done_version returned by your matter_done change.' },
    },
    results: {
      changed: 'The matter returned to its prior disposition, or to Open if its snooze elapsed.',
      not_own_done: 'There is no Done change by this caller to undo at that matter version.',
      unknown_matter: unknownMatter,
    },
    refusals: ['not_own_done'],
  },
  {
    // The work is brief's: it knows whether the matter the message goes to
    // exists, and links reads no other part.
    name: 'link_move_message',
    part: 'brief',
    meaning: 'Move a message from its matter to another. The old link is marked removed and kept.',
    level: 'you',
    changes: true,
    request_id: true,
    input: {
      link: { kind: 'text', meaning: 'The ID of the message link.', required: true, max: 64 },
      to: { kind: 'text', meaning: 'The ID of the matter it goes to.', required: true, max: 64 },
    },
    results: {
      moved: 'The message now belongs to the other matter.',
      same_matter: 'The message already belongs to that matter.',
      unknown_link: 'No message link has that ID.',
      unknown_matter: 'No matter has the ID it was to go to.',
    },
  },
  {
    name: 'view_list',
    part: 'brief',
    meaning: 'The saved views of the Brief, each a name and a grid layout, oldest first. A removed view is not listed.',
    level: 'read',
    changes: false,
    request_id: false,
    input: {},
    results: { listed: 'The saved views.' },
  },
  {
    name: 'view_save',
    part: 'brief',
    meaning:
      'Save a view of the Brief: a name and a grid layout, written as JSON with exactly columns, sort and group. Without view, a new view is made. With view and the version that was shown, that view is changed.',
    level: 'you',
    changes: true,
    request_id: true,
    input: {
      view: { kind: 'text', meaning: 'The ID of the view to change. Left out, a new view is made.', required: false, max: 64 },
      version: versionOf('view', false),
      name: { kind: 'text', meaning: `The view's name, 1 to ${VIEW_LIMITS.name} characters.`, required: true, max: VIEW_LIMITS.name },
      layout: { kind: 'text', meaning: `The grid layout, as JSON, at most ${VIEW_LIMITS.layout} characters.`, required: true, max: VIEW_LIMITS.layout },
    },
    results: {
      saved: 'The view was saved.',
      already_so: 'The view already had that name and layout. Nothing was changed.',
      name_taken: 'Another saved view has that name.',
      too_many: 'No more views can be made.',
      unknown_view: 'No saved view has that ID.',
    },
  },
  {
    name: 'view_remove',
    part: 'brief',
    meaning: 'Remove a saved view. It is marked removed and kept, and its name is free again.',
    level: 'you',
    changes: true,
    request_id: true,
    input: {
      view: { kind: 'text', meaning: 'The ID of the view.', required: true, max: 64 },
      version: versionOf('view', true),
    },
    results: { removed: 'The view was removed.', unknown_view: 'No saved view has that ID.' },
  },
  {
    name: 'field_list',
    part: 'brief',
    meaning: "The person's own fields on matters, oldest first, removed ones included.",
    level: 'read',
    changes: false,
    request_id: false,
    input: {},
    results: { listed: 'The fields.' },
  },
  {
    name: 'field_add',
    part: 'brief',
    meaning: 'Add a field of your own to every matter: text, a number, a date, or one choice from a list.',
    level: 'you',
    changes: true,
    request_id: true,
    input: {
      name: { kind: 'text', meaning: `The field's name, 1 to ${FIELD_LIMITS.name} characters.`, required: true, max: FIELD_LIMITS.name },
      type: { kind: 'choice', meaning: 'What the field holds.', required: true, choices: FIELD_TYPES },
      choices: { kind: 'text', meaning: `With the type choice only: ${choicesMeaning}`, required: false, max: 1_000, lines: 'many' },
    },
    results: { added: 'The field was added.', name_taken: 'A field not removed has that name.', too_many: 'No more fields can be added.' },
  },
  {
    name: 'field_change',
    part: 'brief',
    meaning:
      'Rename a field, rename or add its choices, or remove it or bring it back. Give the version that was shown. A removed field keeps its values. Every choice stays in its place: give one line for each, then any new ones.',
    level: 'you',
    changes: true,
    request_id: true,
    input: {
      field: fieldInput,
      version: versionOf('field', true),
      name: { kind: 'text', meaning: `The new name, 1 to ${FIELD_LIMITS.name} characters.`, required: false, max: FIELD_LIMITS.name },
      choices: { kind: 'text', meaning: `For a field of choices: ${choicesMeaning}`, required: false, max: 1_000, lines: 'many' },
      archived: { kind: 'yes_no', meaning: 'True removes the field; false brings it back.', required: false },
    },
    results: {
      changed: 'The field was changed.',
      already_so: 'The field already was as given. Nothing was changed.',
      name_taken: 'Another field not removed has that name.',
      too_many: 'No more fields can be in use.',
      unknown_field: 'No field has that ID.',
    },
  },
  {
    name: 'matter_field_set',
    part: 'brief',
    meaning: "Set the value of one of your fields on a matter, or clear it with an empty value. Give the matter's version and the field's version that were shown. A choice is given by its ID.",
    level: 'you',
    changes: true,
    request_id: true,
    input: {
      matter: matterInput,
      version: versionOf('matter', true),
      field: fieldInput,
      field_version: versionOf('field', true),
      value: { kind: 'text', meaning: `The value, at most ${FIELD_LIMITS.value} characters. Empty clears it.`, required: true, min: 0, max: FIELD_LIMITS.value },
    },
    results: {
      changed: 'The value was set or cleared.',
      already_so: 'The field already held that. Nothing was changed.',
      unknown_matter: unknownMatter,
      unknown_field: 'No field has that ID.',
    },
  },
  {
    name: 'brief_authority_list',
    part: 'brief',
    meaning: 'The Brief authority the owner has given each agent: whether an agent may use ordinary Brief actions on this install, and the revision of that authority.',
    level: 'read',
    changes: false,
    request_id: false,
    input: {},
    results: { listed: 'The Brief authority of each agent that has one.' },
  },
  {
    name: 'brief_authority_set',
    part: 'brief',
    meaning: 'Give or take away one registered agent\'s authority to use ordinary Brief actions on this install: dismiss, restore or reopen a matter, and edit its title, notes, due date, kind or lane. Give the revision shown, or 0 for an agent that has none.',
    level: 'you',
    changes: true,
    request_id: true,
    input: {
      agent: { kind: 'text', meaning: 'The ID of the agent, as agent_list shows it.', required: true, max: 64 },
      allowed: { kind: 'yes_no', meaning: 'True gives the authority; false takes it away.', required: true },
      revision: { kind: 'count', meaning: 'The revision shown by brief_authority_list, or 0 for an agent that has none.', required: true, min: 0, max: Number.MAX_SAFE_INTEGER },
    },
    results: {
      saved: 'The agent\'s Brief authority was saved.',
      already_so: 'The agent already had that authority. Nothing was changed.',
      changed_since: 'The Brief authority changed first. Read it again.',
      unknown_agent: 'No agent has that ID.',
    },
  },
];
