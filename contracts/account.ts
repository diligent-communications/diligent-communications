import { hasFields, isRecord, isText, isUtcTime } from './record-fields.ts';
import { isId } from './who.ts';

export const ACCOUNT_LABEL_LIMIT = 60;
// The longest mail address a mailbox may have, as the mail standards allow.
export const ACCOUNT_ADDRESS_LIMIT = 254;

// A mail address: something, one @, and a domain with a dot. No space.
const ADDRESS = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// The three lasting states of a connected mailbox.
export const ACCOUNT_STATES = ['connected', 'needs-sign-in', 'disconnected'] as const;
export type AccountState = (typeof ACCOUNT_STATES)[number];

// A mailbox the install is connected to, as `account_list` shows it. `id` is
// this install's own ID for it, never a mail address. `address` is the
// mailbox's mail address, as Google last gave it: it is shown, and it never
// identifies the account. `state_at` is when the state last changed.
// `can_change` is whether its last sign-in let Diligent organise its mail, as
// well as read it. `can_calendar` is whether the owner granted its calendar,
// apart from its mail, so an event can be added to its primary calendar; a
// disconnected account has none. It has no field for a sign-in, a Google
// set-up, the permissions granted or the provider's own ID for the account.
export type Account = {
  id: string;
  label: string;
  address: string;
  state: AccountState;
  state_at: string;
  can_change: boolean;
  can_calendar: boolean;
};

export const ACCOUNT_FIELDS = ['id', 'label', 'address', 'state', 'state_at', 'can_change', 'can_calendar'] as const;

export function isAccountAddress(value: unknown): value is string {
  return isText(value) && value.length <= ACCOUNT_ADDRESS_LIMIT && ADDRESS.test(value);
}

export function isAccountState(value: unknown): value is AccountState {
  return ACCOUNT_STATES.some((state) => state === value);
}

export function isAccount(value: unknown): value is Account {
  return (
    isRecord(value) &&
    hasFields(value, ACCOUNT_FIELDS) &&
    isId(value.id) &&
    isText(value.label) &&
    value.label.length <= ACCOUNT_LABEL_LIMIT &&
    isAccountAddress(value.address) &&
    isAccountState(value.state) &&
    isUtcTime(value.state_at) &&
    typeof value.can_change === 'boolean' &&
    typeof value.can_calendar === 'boolean'
  );
}
