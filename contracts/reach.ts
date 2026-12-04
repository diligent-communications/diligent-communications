import { hasFields, isRecord, isText } from './record-fields.ts';
import { isId } from './who.ts';

// The most a way to reach a person may hold as it is shown: the longest mail
// address. A proposal made while building.
export const REACH_SHOWN_LIMIT = 254;

// A phone number, a short code or a lettered sender is `phone`. A mail
// address is `mail`.
export type ReachKind = 'phone' | 'mail';

// One way to reach a person. `shown` is the value as the person typed it,
// one line. `key` is its identity, from `reachKey`: two ways are the same
// only when their keys are equal.
export type Reach = { id: string; person: string; kind: ReachKind; shown: string; key: string };

export const REACH_FIELDS = ['id', 'person', 'kind', 'shown', 'key'] as const;

// The identity of a phone number, short code, lettered sender or mail
// address, as one opaque key. A pure function: no clock, no database, no
// setting. It never throws. Blank input has no identity and gives ''.
//
// The phone rules are the owner's earlier app's, kept as they were. The home
// numbering plan is North American (NANP): a bare ten-digit number and the
// same number with +1 are one identity. An explicit international number keeps
// its whole country code. A local dial string of seven to fifteen digits that
// is not a whole international number, a short code, and a lettered sender ID
// match only themselves. Nothing is ever compared by its last digits.
//
// | Given, after `tel:` and an MMS `/TYPE=` ending are taken off | Key |
// | --- | --- |
// | A mail address: one `@`, no space, a dot after the `@` | `mail:` and the address in lower case |
// | Anything else with a letter | `sender:` and the value in lower case |
// | No digit | `sender:` and the value in lower case |
// | One to six digits | `short:` and the digits, leading zeros kept |
// | `+`, `011` or `00`, then 8 to 15 digits not starting with 0 | `e164:+` and the digits after the prefix |
// | Ten digits | `e164:+1` and the digits |
// | Eleven digits starting with 1 | `e164:+` and the digits |
// | Eleven to fifteen digits not starting with 0 | `e164:+` and the digits |
// | Anything else: seven to nine digits, a leading 0, too long | `dial:` and the digits |
export function reachKey(value: string): string {
  const shortCodeMaxDigits = 6;
  const e164MinDigits = 8;
  const e164MaxDigits = 15;
  let address = String(value ?? '').trim();
  if (MAIL.test(address)) {
    return `mail:${address.toLowerCase()}`;
  }
  if (/^tel:/i.test(address)) {
    address = address.slice(4).trim();
  }
  const mmsType = address.search(/\/TYPE=/i);
  if (mmsType >= 0) {
    address = address.slice(0, mmsType).trim();
  }
  if (address === '') {
    return '';
  }
  // A sender ID such as a bank's short name keeps its text. Taking only its digits
  // would merge unrelated senders.
  if (/\p{L}/u.test(address)) {
    return `sender:${address.toLowerCase()}`;
  }
  const digits = address.replace(/[^0-9]/g, '');
  if (digits === '') {
    return `sender:${address.toLowerCase()}`;
  }
  if (digits.length <= shortCodeMaxDigits) {
    return `short:${digits}`;
  }
  let global: string | null = null;
  if (address.startsWith('+')) {
    global = digits;
  } else if (digits.startsWith('011')) {
    global = digits.slice(3);
  } else if (digits.startsWith('00')) {
    global = digits.slice(2);
  } else if (digits.length === 10) {
    global = `1${digits}`;
  } else if (digits.length === 11 && digits.startsWith('1')) {
    global = digits;
  } else if (digits.length >= 11 && digits.length <= e164MaxDigits && !digits.startsWith('0')) {
    global = digits;
  }
  if (global !== null && global.length >= e164MinDigits && global.length <= e164MaxDigits && !global.startsWith('0')) {
    return `e164:+${global}`;
  }
  // A seven-to-nine-digit local number or a malformed long dial string is
  // exact only. Guessing a country here would make matches that are wrong.
  return `dial:${digits}`;
}

const MAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// The kind of way a key is.
export function reachKindOf(key: string): ReachKind {
  return key.startsWith('mail:') ? 'mail' : 'phone';
}

// Characters a shown value may not hold: control characters.
const CONTROL = /[\u0000-\u001f\u007f]/;

export function isReach(value: unknown): value is Reach {
  return (
    isRecord(value) &&
    hasFields(value, REACH_FIELDS) &&
    isId(value.id) &&
    isId(value.person) &&
    (value.kind === 'phone' || value.kind === 'mail') &&
    isText(value.shown) &&
    value.shown.length <= REACH_SHOWN_LIMIT &&
    !CONTROL.test(value.shown) &&
    typeof value.key === 'string' &&
    value.key !== '' &&
    value.key === reachKey(value.shown) &&
    value.kind === reachKindOf(value.key)
  );
}
