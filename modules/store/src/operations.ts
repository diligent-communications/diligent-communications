import type { Operation } from '../../../contracts/operation.ts';
import { HANDOVER_LEVELS } from '../../../contracts/source-message.ts';
import { CHECK_MINUTES, LANES, LOOK_BACK_DAYS, SIGNATURE_LIMIT } from './settings.ts';

export const ACTIVITY_LIMIT = { default: 50, most: 200 } as const;

// The operations store offers in this slice, as the operations list shows them.
export const storeOperations: readonly Operation[] = [
  {
    name: 'activity_list',
    part: 'store',
    meaning: 'Who did what, newest first. May select one actor. Only the person sees password and session activity.',
    level: 'read',
    changes: false,
    request_id: false,
    input: {
      who: {
        kind: 'text',
        meaning: 'An exact actor: you, diligent, agent:<id>, or device:<id>. All visible actors unless given.',
        required: false,
        max: 71,
      },
      limit: {
        kind: 'count',
        meaning: `How many lines to return. ${ACTIVITY_LIMIT.default} unless given.`,
        required: false,
        min: 1,
        max: ACTIVITY_LIMIT.most,
      },
    },
    results: { listed: 'The newest lines of the activity record.' },
  },
  {
    name: 'settings_get',
    part: 'store',
    meaning:
      'The settings of this install: handover_level, how much of a message sort_next hands over; mail_look_back_days, how far back a newly connected mailbox is looked at; mail_check_minutes, how often mail is checked on the schedule; and lanes, the lanes the person picked, which are suggestions: a lane outside them is still a lane.',
    level: 'read',
    changes: false,
    request_id: false,
    input: {},
    results: { settings: 'The settings as they are now.' },
  },
  {
    name: 'settings_set',
    part: 'store',
    meaning:
      'Change one setting. handover_level is full, which hands an agent the words of each message, or reference, which hands it only the IDs. mail_look_back_days is how far back a newly connected mailbox is looked at. mail_check_minutes is how often mail is checked on the schedule. lanes are the lanes the person picks, as suggestions.',
    level: 'you',
    changes: true,
    request_id: true,
    input: {
      handover_level: {
        kind: 'choice',
        meaning: 'full hands over the words of each message. reference hands over only its IDs, and no request is made to the mail provider because an agent asked.',
        required: false,
        choices: HANDOVER_LEVELS,
      },
      mail_look_back_days: {
        kind: 'count',
        meaning: `How many days back a newly connected mailbox is looked at, ${LOOK_BACK_DAYS.min} to ${LOOK_BACK_DAYS.max}. 14 unless changed.`,
        required: false,
        min: LOOK_BACK_DAYS.min,
        max: LOOK_BACK_DAYS.max,
      },
      mail_check_minutes: {
        kind: 'count',
        meaning: `How many minutes apart the schedule checks mail: ${CHECK_MINUTES.join(', ')}. 15 unless changed.`,
        required: false,
        min: CHECK_MINUTES[0],
        max: CHECK_MINUTES[CHECK_MINUTES.length - 1]!,
      },
      lanes: {
        kind: 'text',
        meaning: `The lanes the person picks, with a comma between them, such as "work, home": at most ${LANES.most}, each of at most ${LANES.longest} characters, kept in lowercase. Nothing given picks none.`,
        required: false,
        min: 0,
        max: LANES.text,
      },
      mail_signature: {
        kind: 'text',
        meaning: `The owner's plain-text mail signature for this install, at most ${SIGNATURE_LIMIT} characters. Empty clears it.`,
        required: false,
        lines: 'many',
        keep_space: true,
        min: 0,
        max: SIGNATURE_LIMIT,
      },
    },
    results: {
      changed: 'The setting was changed.',
      already_so: 'The setting already had that value. Nothing was changed.',
    },
  },
];
