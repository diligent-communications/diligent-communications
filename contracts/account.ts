import { hasFields, isRecord, isText, isUtcTime } from './record-fields.ts';
import { isId } from './who.ts';

export const ACCOUNT_LABEL_LIMIT = 60;

// The three lasting states of a connected mailbox.
export const ACCOUNT_STATES = ['connected', 'needs-sign-in', 'disconnected'] as const;
export type AccountState = (typeof ACCOUNT_STATES)[number];

// A mailbox the install is connected to, as `account_list` shows it. `id` is
// this install's own ID for it, never a mail address. `state_at` is when the
// state last changed. It has no field for a sign-in, a Google set-up or the
// provider's own ID for the account.
export type Account = {
  id: string;
  label: string;
  state: AccountState;
  state_at: string;
};

export const ACCOUNT_FIELDS = ['id', 'label', 'state', 'state_at'] as const;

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
    isAccountState(value.state) &&
    isUtcTime(value.state_at)
  );
}
