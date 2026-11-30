import { isDate } from './matter.ts';
import { hasFields, isRecord, isText } from './record-fields.ts';
import { isId } from './who.ts';

// The most of each the person's fields may have. Proposals made while building.
export const FIELD_LIMITS = {
  // Fields not removed, and every field row, removed ones included.
  live: 20,
  all: 50,
  name: 40,
  value: 200,
  choices: 20,
  choice: 40,
} as const;

// What a field holds: words, a number, a calendar date, or one choice from
// its list.
export const FIELD_TYPES = ['text', 'number', 'date', 'choice'] as const;
export type FieldType = (typeof FIELD_TYPES)[number];

export type FieldChoice = { id: string; name: string };

// One of the person's own fields on matters. A field is never deleted: one
// the person removes is archived, and its values are kept.
export type Field = { id: string; version: number; name: string; type: FieldType; choices: FieldChoice[]; archived: boolean };

export const FIELD_FIELDS = ['id', 'version', 'name', 'type', 'choices', 'archived'] as const;

// A choice's ID: `c` and its place in the list when it was added, from 1.
const CHOICE_ID = /^c[1-9][0-9]?$/;
// A number as the person writes it: digits, a point and at most four more.
const NUMBER = /^-?\d{1,13}(\.\d{1,4})?$/;
const CONTROL = /[\u0000-\u001f\u007f]/;

// A short line of words: no control character, and no space at either end.
function isLine(value: unknown, most: number): value is string {
  return isText(value) && value.length <= most && value === value.trim() && !CONTROL.test(value);
}

// A name with the letters A to Z in lowercase and every other character as it
// is, as the database's own lower() does, so names compare the same way here
// and in a table's rule.
export function asciiLower(name: string): string {
  return name.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}

export function isFieldName(value: unknown): value is string {
  return isLine(value, FIELD_LIMITS.name);
}

export function isChoiceName(value: unknown): value is string {
  return isLine(value, FIELD_LIMITS.choice);
}

function isChoice(value: unknown): value is FieldChoice {
  return isRecord(value) && hasFields(value, ['id', 'name']) && typeof value.id === 'string' && CHOICE_ID.test(value.id) && isChoiceName(value.name);
}

export function isField(value: unknown): value is Field {
  if (!isRecord(value) || !hasFields(value, FIELD_FIELDS)) {
    return false;
  }
  const { choices } = value;
  if (!Array.isArray(choices) || choices.length > FIELD_LIMITS.choices || !choices.every(isChoice)) {
    return false;
  }
  // A field of a choice has at least one; any other has none. Each choice's
  // ID is used once, and so is its name, the case of A to Z aside.
  const one = (list: string[]): boolean => new Set(list).size === list.length;
  return (
    isId(value.id) &&
    Number.isInteger(value.version) &&
    (value.version as number) >= 1 &&
    isFieldName(value.name) &&
    FIELD_TYPES.some((type) => type === value.type) &&
    (value.type === 'choice' ? choices.length >= 1 : choices.length === 0) &&
    one(choices.map((choice) => choice.id)) &&
    one(choices.map((choice) => asciiLower(choice.name))) &&
    typeof value.archived === 'boolean'
  );
}

// Whether `value` is a value this field can hold, as it is kept: words of
// 1 to 200 characters, a number, a real date written YYYY-MM-DD, or the ID of
// one of its choices. An empty value is no value, and is never kept.
export function isFieldValue(field: Field, value: unknown): value is string {
  switch (field.type) {
    case 'text':
      return isLine(value, FIELD_LIMITS.value);
    case 'number':
      return typeof value === 'string' && NUMBER.test(value);
    case 'date':
      // From the year 1: what a browser's date control can show. A date it
      // cannot hold would come back from it empty and be saved as cleared.
      return isDate(value) && !value.startsWith('0000-');
    case 'choice':
      return field.choices.some((choice) => choice.id === value);
  }
}
