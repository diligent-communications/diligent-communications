import { CAPTURE_KINDS, CAPTURE_NAME_LENGTH } from '../../../contracts/capture-device.ts';
import type { Operation } from '../../../contracts/operation.ts';
import { AGENT_LEVELS, INITIAL_AGENT_LEVELS } from '../../../contracts/who.ts';
import { PAIRING_MINUTES, PASSWORD_LENGTH } from './limits.ts';

const password = {
  kind: 'text',
  meaning: `The password, ${PASSWORD_LENGTH.min} to ${PASSWORD_LENGTH.max} characters.`,
  required: true,
  min: PASSWORD_LENGTH.min,
  max: PASSWORD_LENGTH.max,
  secret: true,
} as const;

// The operations access offers in this slice, as the operations list shows them.
export const accessOperations: readonly Operation[] = [
  {
    name: 'password_set',
    part: 'access',
    meaning:
      'Set the password. An unused set-up code ends every other session, lowers Act agents to Prepare and signs the calling device in. Without a code, this needs the person’s session and the current password.',
    level: 'none',
    changes: true,
    request_id: false,
    input: {
      // The order is the order the command line asks in.
      code: { kind: 'text', meaning: 'The set-up code, when setting the password without a session.', required: false, max: 1024, secret: true },
      current: { kind: 'text', meaning: 'The current password, when changing it while signed in.', required: false, max: PASSWORD_LENGTH.max, secret: true },
      password: { ...password, meaning: `The new password, ${PASSWORD_LENGTH.min} to ${PASSWORD_LENGTH.max} characters.` },
    },
    results: {
      set: 'The password was set.',
      wrong_code: 'That is not an unused set-up code of this install.',
      not_allowed: 'Setting the password needs an unused set-up code, or the person\'s session and the current password.',
      wrong_password: 'The current password given is not the password.',
      locked_out: 'The password is locked for a while after too many wrong tries.',
    },
  },
  {
    name: 'sign_in',
    part: 'access',
    meaning: 'The person signs in with the password. The session is kept on the calling device.',
    level: 'none',
    changes: true,
    request_id: false,
    input: {
      // A wrong password of any length is answered `wrong_password`.
      password: { ...password, meaning: 'The password.', min: 1 },
    },
    results: {
      signed_in: 'The password was right, and this device now has a session.',
      wrong_password: 'That is not the password.',
      locked_out: 'The password is locked for a while after too many wrong tries.',
    },
  },
  {
    name: 'sign_out',
    part: 'access',
    meaning: 'End the session on this device. Other devices stay signed in.',
    level: 'you',
    changes: true,
    request_id: false,
    input: {},
    results: { signed_out: 'The session on this device was ended.' },
  },
  {
    name: 'whoami',
    part: 'access',
    meaning: 'Who the caller is and its level.',
    level: 'read',
    changes: false,
    request_id: false,
    input: {},
    results: {
      you: 'The caller is the person.',
      agent: 'The caller is an agent.',
    },
  },
  {
    name: 'agent_create',
    part: 'access',
    meaning: 'Make an agent sign-in. Its token is in the first answer only.',
    level: 'you',
    changes: true,
    request_id: true,
    input: {
      name: { kind: 'text', meaning: 'A name for the agent, not used by another agent.', required: true, max: 64 },
      level: { kind: 'choice', meaning: 'The level the agent starts at.', required: true, choices: INITIAL_AGENT_LEVELS },
    },
    results: {
      created: 'The agent sign-in was made.',
      name_taken: 'Another agent already has that name.',
    },
    shown_once: ['token'],
  },
  {
    name: 'agent_list',
    part: 'access',
    meaning: 'Agents, their levels, whether each is on, and when each was last used. Only the person sees their names in this list.',
    level: 'read',
    changes: false,
    request_id: false,
    input: {},
    results: { listed: 'The agent sign-ins of this install.' },
  },
  {
    name: 'agent_set',
    part: 'access',
    meaning: 'Change an agent’s level, or switch it off or on. Raising it to Act replaces its token in the same change. The new token is shown once.',
    level: 'you',
    changes: true,
    request_id: true,
    input: {
      agent: { kind: 'text', meaning: 'The ID of the agent.', required: true, max: 64 },
      level: { kind: 'choice', meaning: 'The level the agent holds from now on.', required: false, choices: AGENT_LEVELS },
      on: { kind: 'yes_no', meaning: 'True to switch the agent on, false to switch it off.', required: false },
    },
    results: {
      act_granted: 'The agent was raised to Act and its previous token was replaced.',
      act_removed: 'The agent was lowered from Act.',
      changed: 'The agent was changed.',
      unknown_agent: 'No agent has that ID.',
    },
    shown_once: ['token'],
  },
  {
    name: 'capture_pair_start',
    part: 'access',
    meaning: `Begin pairing a capture device: a new one, a phone or a feeder, given \`name\` and \`kind\`, or one there already is, given \`device\`, which is how a lost token is replaced. The one-time pairing code is in the first answer only, is good for ${PAIRING_MINUTES} minutes, and is used once.`,
    level: 'you',
    changes: true,
    request_id: true,
    input: {
      name: { kind: 'text', meaning: 'For a new device: a name for it, not used by another capture device.', required: false, min: CAPTURE_NAME_LENGTH.min, max: CAPTURE_NAME_LENGTH.max },
      kind: { kind: 'choice', meaning: 'For a new device: what it is, the phone app, or a feeder such as a call service. A feeder is made with only the calls door on.', required: false, choices: CAPTURE_KINDS },
      device: { kind: 'text', meaning: 'To pair again a device there already is: its ID. Its token goes on working until the new code is used.', required: false, max: 64 },
    },
    results: {
      pair_this: 'A pairing code is ready, for a new capture device or for the one named.',
      name_taken: 'Another capture device already has that name.',
      unknown_device: 'No capture device has that ID.',
      device_off: 'That capture device is switched off, and a device that is off is not paired.',
    },
    shown_once: ['code'],
  },
  {
    name: 'capture_pair_finish',
    part: 'access',
    meaning:
      'A capture device presents its pairing code and is given its token, in that answer only. It needs no session. A code is used once, and the token the device had before, if it had one, stops when the new one is given.',
    level: 'none',
    changes: true,
    // No request ID, so no answer of it is kept: the token is in no kept answer.
    request_id: false,
    input: {
      code: { kind: 'text', meaning: 'The pairing code.', required: true, max: 200, secret: true },
    },
    results: {
      paired: "The code was right, and the answer carries the capture device's token.",
      refused: 'That is not a pairing code of this install that can still be used.',
    },
  },
  {
    name: 'capture_list',
    part: 'access',
    meaning: 'Capture devices: the name and kind of each, whether it is on, its doors, when it was made and when it was last seen.',
    level: 'you',
    changes: false,
    request_id: false,
    input: {},
    results: { listed: 'The capture devices of this install.' },
  },
  {
    name: 'capture_set',
    part: 'access',
    meaning: 'Switch a capture device off or on, rename it, or switch its doors.',
    level: 'you',
    changes: true,
    request_id: true,
    input: {
      device: { kind: 'text', meaning: 'The ID of the capture device.', required: true, max: 64 },
      on: { kind: 'yes_no', meaning: 'True to switch the device on, false to switch it off.', required: false },
      name: { kind: 'text', meaning: 'A new name for the device, not used by another capture device.', required: false, min: CAPTURE_NAME_LENGTH.min, max: CAPTURE_NAME_LENGTH.max },
      texts: { kind: 'yes_no', meaning: 'True to let the device bring texts in, false to stop it.', required: false },
      calls: { kind: 'yes_no', meaning: 'True to let the device bring calls in, false to stop it.', required: false },
      contacts_in: { kind: 'yes_no', meaning: 'True to let the device suggest contacts, false to stop it.', required: false },
    },
    results: {
      changed: 'The capture device was changed.',
      unknown_device: 'No capture device has that ID.',
      name_taken: 'Another capture device already has that name.',
    },
  },
  {
    name: 'capture_remove',
    part: 'access',
    meaning: 'Remove a capture device. Its token is no sign-in from then on.',
    level: 'you',
    changes: true,
    request_id: true,
    input: {
      device: { kind: 'text', meaning: 'The ID of the capture device.', required: true, max: 64 },
    },
    results: {
      removed: 'The capture device was removed.',
      unknown_device: 'No capture device has that ID.',
    },
  },
];
