import type { Operation } from '../../../contracts/operation.ts';
import { ACCOUNT_LABEL_LIMIT } from '../../../contracts/account.ts';

// The longest value Google's return carries that is read: the one-time value
// and Google's code.
export const RETURN_VALUE_LIMIT = 2048;

// The operations connections offers in this slice, as the operations list shows them.
export const connectionsOperations: readonly Operation[] = [
  {
    name: 'account_connect_start',
    part: 'connections',
    meaning:
      "Begin connecting a Gmail mailbox, signing one in again, granting a connected account's calendar, or connecting read-only Google Contacts. Returns Google's own permission page. For a mailbox it asks which account this is and its address, and to read, organise and draft mail. Only the owner's Discard can permanently delete an unsent draft.",
    level: 'you',
    // It keeps a one-time value. It takes no request ID, because its answer
    // carries that value and its input a secret, and a kept answer would hold
    // them: a repeat makes another value, and an unused one runs out.
    changes: true,
    request_id: false,
    input: {
      label: { kind: 'text', meaning: `A name for a new mailbox, 1 to ${ACCOUNT_LABEL_LIMIT} characters, such as Work.`, required: false, max: ACCOUNT_LABEL_LIMIT },
      account: { kind: 'text', meaning: 'The ID of a connected account, to sign it in again with the Google set-up it keeps.', required: false, max: 64 },
      client_id: {
        kind: 'text',
        meaning: "The client ID of the person's own Google set-up, ending in .apps.googleusercontent.com.",
        required: false,
        max: 200,
      },
      client_secret: { kind: 'text', meaning: "The client secret of the person's own Google set-up.", required: false, max: 200, secret: true },
      grant: {
        kind: 'choice',
        meaning: "calendar takes only account. contacts takes only client_id and client_secret from a dedicated Google Contacts set-up.",
        required: false,
        choices: ['calendar', 'contacts'],
      },
    },
    results: {
      open_this: "An address of Google's own permission page, to open in a browser. It works once, for a short time.",
      no_google_setup: 'There is no Google set-up this install can use for that mailbox.',
      no_key: 'This install has no key to keep a sign-in with.',
    },
  },
  {
    name: 'account_connect_finish',
    part: 'connections',
    meaning: "Receive Google's return after the person allowed the permission. It needs no session, only the one-time value account_connect_start made.",
    level: 'none',
    // Google's return cannot carry a request ID. A repeat is refused, because
    // the one-time value works once.
    changes: true,
    request_id: false,
    input: {
      state: { kind: 'text', meaning: 'The one-time value, as Google returns it.', required: true, max: RETURN_VALUE_LIMIT, secret: true },
      code: { kind: 'text', meaning: "Google's code, as Google returns it.", required: false, max: RETURN_VALUE_LIMIT, secret: true },
    },
    results: {
      connected: 'The mailbox is connected.',
      contacts_connected: 'Google Contacts is connected for read-only previews.',
      refused: 'The return was refused, and nothing was kept from it.',
    },
  },
  {
    name: 'contacts_status',
    part: 'connections',
    meaning: 'Show the saved read-only Google Contacts connection, without contacting Google.',
    level: 'you',
    changes: false,
    request_id: false,
    input: {},
    results: { contacts_ready: 'The saved Contacts account address.', not_granted: 'No Contacts sign-in is saved.', not_reachable: 'The saved Contacts sign-in could not be opened.' },
  },
  {
    name: 'contacts_disconnect',
    part: 'connections',
    meaning: 'Erase the saved Contacts sign-in and cancel any pending Contacts connection on this install.',
    level: 'you',
    changes: true,
    request_id: false,
    input: {},
    results: { contacts_disconnected: 'The saved Contacts sign-in was erased. Suggestions and decisions stay.' },
  },
  {
    name: 'account_list',
    part: 'connections',
    meaning: 'The mailboxes this install knows, each with its state: connected, needs-sign-in or disconnected.',
    level: 'read',
    changes: false,
    request_id: false,
    input: {},
    results: { listed: 'The mailboxes and their states.' },
  },
  {
    name: 'account_disconnect',
    part: 'connections',
    meaning: "Erase a mailbox's sign-in. The account stays, disconnected, and keeps its ID.",
    level: 'you',
    changes: true,
    request_id: true,
    input: {
      account: { kind: 'text', meaning: 'The ID of the account.', required: true, max: 64 },
    },
    results: {
      disconnected: "The mailbox's sign-in was erased. The account stays, disconnected.",
      unknown_account: 'No account has that ID.',
    },
    // The account, with its address, is in the first answer only: the kept
    // answer and a repeat leave it out, so no kept answer holds an address.
    shown_once: ['account'],
  },
];
