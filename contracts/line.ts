import { isName } from './operation.ts';
import { hasFields, isRecord, isText, isUtcTime } from './record-fields.ts';
import { isId, isWho } from './who.ts';
import type { Who } from './who.ts';

// The most a line's label and its number may hold. They are proposals made
// while building.
export const LINE_LABEL_LIMIT = 60;
export const LINE_NUMBER_LIMIT = 40;

// Characters a line's label and number may not hold: control characters.
const CONTROL = /[\u0000-\u001f\u007f]/;

// A line: what a text or a call arrives on. `id` is this install's own ID for
// it, and it is the `account` of each of its texts and calls. `label` is the
// person's name for it. `number` is the line's number as the phone reported
// it, or null when it reported none: it is shown, and it never identifies the
// line.
export type Line = { id: string; label: string; number: string | null };

export const LINE_FIELDS = ['id', 'label', 'number'] as const;

function isShown(value: unknown, max: number): value is string {
  return isText(value) && value.length <= max && !CONTROL.test(value);
}

export function isLineNumber(value: unknown): value is string {
  return isShown(value, LINE_NUMBER_LIMIT);
}

export function isLine(value: unknown): value is Line {
  return (
    isRecord(value) &&
    hasFields(value, LINE_FIELDS) &&
    isId(value.id) &&
    isShown(value.label, LINE_LABEL_LIMIT) &&
    (value.number === null || isLineNumber(value.number))
  );
}

// How fresh a line is, as two facts kept apart. `last_check_in` is its last
// complete check-in: the last time what feeds the line said it had nothing
// left to send. `last_try` is its last check-in of any kind: when, the name
// of what it found, whether it was complete, and by whom. Each is null until
// there has been one.
export type LineFreshness = {
  last_check_in: { at: string; by: Who } | null;
  last_try: { at: string; result: string; complete: boolean; by: Who } | null;
};

export const LINE_FRESHNESS_FIELDS = ['last_check_in', 'last_try'] as const;

export function isLineFreshness(value: unknown): value is LineFreshness {
  if (!isRecord(value) || !hasFields(value, LINE_FRESHNESS_FIELDS)) {
    return false;
  }
  const { last_check_in: complete, last_try: tried } = value;
  return (
    (complete === null || (isRecord(complete) && hasFields(complete, ['at', 'by']) && isUtcTime(complete.at) && isWho(complete.by))) &&
    (tried === null ||
      (isRecord(tried) &&
        hasFields(tried, ['at', 'result', 'complete', 'by']) &&
        isUtcTime(tried.at) &&
        isName(tried.result) &&
        typeof tried.complete === 'boolean' &&
        isWho(tried.by)))
  );
}
