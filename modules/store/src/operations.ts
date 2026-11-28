import type { Operation } from '../../../contracts/operation.ts';
import { HANDOVER_LEVELS } from '../../../contracts/source-message.ts';

export const ACTIVITY_LIMIT = { default: 50, most: 200 } as const;

// The operations store offers in this slice, as the operations list shows them.
export const storeOperations: readonly Operation[] = [
  {
    name: 'activity_list',
    part: 'store',
    meaning: 'Who did what, newest first.',
    level: 'you',
    changes: false,
    request_id: false,
    input: {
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
    meaning: 'The settings of this install. One so far: handover_level, how much of a message sort_next hands over.',
    level: 'read',
    changes: false,
    request_id: false,
    input: {},
    results: { settings: 'The settings as they are now.' },
  },
  {
    name: 'settings_set',
    part: 'store',
    meaning: 'Change a setting. handover_level is full, which hands an agent the words of each message, or reference, which hands it only the IDs.',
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
    },
    results: {
      changed: 'The setting was changed.',
      already_so: 'The setting already had that value. Nothing was changed.',
    },
  },
];
