import { hasFields, isRecord, isUtcTime } from './record-fields.ts';
import { isId } from './who.ts';

// Which way a text or a call went: in to the person, or out from them.
export const DIRECTIONS = ['in', 'out'] as const;
export type Direction = (typeof DIRECTIONS)[number];
export const CALL_DIRECTIONS = [...DIRECTIONS, 'unknown'] as const;
export type CallDirection = (typeof CALL_DIRECTIONS)[number];

// The words of one text or one call's transcript, as Diligent keeps them.
// Once whole, they are kept in this shape and in no other: a source message,
// a line and an activity line have no field of it. `message` is the source
// message they belong to. `with` is who the text or call was with and `sender` who sent
// it, each as reported at intake, or empty. `words` is the text of a text, or
// a call's transcript, which is empty for a call that has none. `attachments`
// counts what came with a text and is not kept. `words_by` says what made a
// transcript, and is empty for a text. `by` is who brought it in.
// `remove_after` is the first instant at which none of this may be returned.
export type IntakeBy = 'you' | `device:${string}`;

export type KeptWords = {
  message: string;
  with: string;
  sender: string;
  direction: CallDirection;
  words: string;
  attachments: number;
  words_by: string;
  by: IntakeBy;
  remove_after: string;
};

export const KEPT_WORDS_FIELDS = ['message', 'with', 'sender', 'direction', 'words', 'attachments', 'words_by', 'by', 'remove_after'] as const;

// Characters one line of text may not hold: control characters.
const CONTROL = /[\u0000-\u001f\u007f]/;
// Characters the words themselves may not hold: control characters other than
// the tab and the line break.
const CONTROL_BUT_TEXT_SPACE = /[\u0000-\u0008\u000b-\u001f\u007f]/;

function isOneLine(value: unknown): value is string {
  return typeof value === 'string' && value.isWellFormed() && !CONTROL.test(value);
}

export function isKeptWords(value: unknown): value is KeptWords {
  return (
    isRecord(value) &&
    hasFields(value, KEPT_WORDS_FIELDS) &&
    isId(value.message) &&
    isOneLine(value.with) &&
    isOneLine(value.sender) &&
    CALL_DIRECTIONS.some((direction) => direction === value.direction) &&
    typeof value.words === 'string' &&
    value.words.isWellFormed() &&
    !CONTROL_BUT_TEXT_SPACE.test(value.words) &&
    Number.isInteger(value.attachments) &&
    (value.attachments as number) >= 0 &&
    isOneLine(value.words_by) &&
    (value.by === 'you' || (typeof value.by === 'string' && value.by.startsWith('device:') && isId(value.by.slice(7)))) &&
    isUtcTime(value.remove_after)
  );
}
