import { PERSON_NAME_LIMIT } from './person.ts';
import { hasFields, isRecord, isText, isUtcTime } from './record-fields.ts';
import { SOURCE_KINDS } from './source-message.ts';
import type { SourceKind } from './source-message.ts';
import { isId } from './who.ts';

// Where a matter came from: the kind of its newest message in force, and
// this install's ID for that message's account or phone. Calls marked as
// voicemail at intake also say so. It carries no word of the message.
export type BriefLineFrom =
  | { kind: 'call'; account: string; via?: 'voicemail' }
  | { kind: Exclude<SourceKind, 'call'>; account: string; via?: never };

// The person a matter is with: its first person link in force, an accepted
// one before a proposed one, with the person's name, and how many more
// people are in force on the matter.
export type BriefLinePerson = { id: string; name: string; state: 'active' | 'proposed'; more: number };

// What the Brief shows of one matter beside its own fields: since when it
// has waited, where it came from, and who it is with.
export type BriefLine = {
  // The UTC time the Brief orders the matter by.
  since: string;
  // Null when the matter has no message in force.
  from: BriefLineFrom | null;
  // Null when no person is in force on the matter.
  person: BriefLinePerson | null;
};

export const BRIEF_LINE_FIELDS = ['since', 'from', 'person'] as const;
const FROM_FIELDS = ['kind', 'account'] as const;
const VOICEMAIL_FROM_FIELDS = [...FROM_FIELDS, 'via'] as const;
const PERSON_FIELDS = ['id', 'name', 'state', 'more'] as const;

function isFrom(value: unknown): value is BriefLineFrom {
  return isRecord(value) && (
    (hasFields(value, FROM_FIELDS) && SOURCE_KINDS.some((kind) => kind === value.kind)) ||
    (hasFields(value, VOICEMAIL_FROM_FIELDS) && value.kind === 'call' && value.via === 'voicemail')
  ) && isId(value.account);
}

function isPersonOn(value: unknown): value is BriefLinePerson {
  return (
    isRecord(value) &&
    hasFields(value, PERSON_FIELDS) &&
    isId(value.id) &&
    isText(value.name) &&
    value.name.length <= PERSON_NAME_LIMIT &&
    (value.state === 'active' || value.state === 'proposed') &&
    Number.isInteger(value.more) &&
    (value.more as number) >= 0
  );
}

export function isBriefLine(value: unknown): value is BriefLine {
  return (
    isRecord(value) &&
    hasFields(value, BRIEF_LINE_FIELDS) &&
    isUtcTime(value.since) &&
    (value.from === null || isFrom(value.from)) &&
    (value.person === null || isPersonOn(value.person))
  );
}
