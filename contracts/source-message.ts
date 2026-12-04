import { hasFields, isRecord, isText, isUtcTime } from './record-fields.ts';
import { isId, isWho } from './who.ts';
import type { Who } from './who.ts';

export const SOURCE_KINDS = ['mail', 'text', 'call'] as const;
export type SourceKind = (typeof SOURCE_KINDS)[number];

export const REACHABLE = ['yes', 'gone', 'not_reachable'] as const;
export type Reachable = (typeof REACHABLE)[number];

// The outcomes a source message can have. A message with none yet is waiting.
export const OUTCOMES = ['no_action', 'linked', 'held'] as const;
export type MessageOutcome = (typeof OUTCOMES)[number];

// The most a source message's own fields may hold. They are proposals made
// while building. A reason is the one line of words on a source message.
export const SOURCE_LIMITS = { provider_id: 200, hint: 100, hints: 50, reason: 200 } as const;

// An ID a provider gave: letters, digits and a few marks, with no space, so
// it cannot hold a sentence.
const PROVIDER_ID = /^[A-Za-z0-9_.:@+=-]+$/;

export function isProviderId(value: unknown, max: number = SOURCE_LIMITS.provider_id): value is string {
  return typeof value === 'string' && value.length >= 1 && value.length <= max && PROVIDER_ID.test(value);
}

// What a capture device says of a text or a call, kept as its hints: which
// way it went, how a text travelled, and a call that was missed or went to
// voicemail. A text or a call carries no other hint, so its row has no free
// place for words.
export const CAPTURE_HINTS = ['in', 'out', 'sms', 'mms', 'rcs', 'missed', 'voicemail'] as const;
export type CaptureHint = (typeof CAPTURE_HINTS)[number];

// One mail, text or call that came in, as Diligent keeps it: IDs, two times,
// hints, whether it can still be found, and its current outcome. It has no
// field for a subject, a sender or a body, whatever its kind.
export type SourceMessage = {
  // Diligent's own ID for the message. A link's `message` end is this ID.
  id: string;
  kind: SourceKind;
  // This install's ID for the mailbox of a mail, or for the line of a text
  // or a call. It is not a mail address or a phone number.
  account: string;
  // The provider's own ID for the message, and for its thread if it has one.
  provider_id: string;
  thread: string | null;
  happened_at: string;
  noticed_at: string;
  // What its source marked it with: label IDs from the mail client for a
  // mail, and only words from `CAPTURE_HINTS` for a text or a call.
  hints: string[];
  reachable: Reachable;
  // Null while the message waits to be sorted.
  outcome: MessageOutcome | null;
  // Why, in a line: needed for `held`, allowed for `no_action`, null otherwise.
  reason: string | null;
  // Who recorded the outcome, when, and in which sort run. All null while it waits.
  outcome_by: Who | null;
  outcome_at: string | null;
  run: string | null;
};

export const SOURCE_MESSAGE_FIELDS = [
  'id',
  'kind',
  'account',
  'provider_id',
  'thread',
  'happened_at',
  'noticed_at',
  'hints',
  'reachable',
  'outcome',
  'reason',
  'outcome_by',
  'outcome_at',
  'run',
] as const;

function oneOf<T extends string>(choices: readonly T[], value: unknown): value is T {
  return choices.some((choice) => choice === value);
}

export function isReason(value: unknown): value is string {
  return isText(value) && value.length <= SOURCE_LIMITS.reason;
}

export function isSourceMessage(value: unknown): value is SourceMessage {
  if (!isRecord(value) || !hasFields(value, SOURCE_MESSAGE_FIELDS)) {
    return false;
  }
  const identity =
    isId(value.id) &&
    oneOf(SOURCE_KINDS, value.kind) &&
    isId(value.account) &&
    isProviderId(value.provider_id) &&
    (value.thread === null || isProviderId(value.thread)) &&
    isUtcTime(value.happened_at) &&
    isUtcTime(value.noticed_at) &&
    Array.isArray(value.hints) &&
    value.hints.length <= SOURCE_LIMITS.hints &&
    value.hints.every((hint) => (value.kind === 'mail' ? isProviderId(hint, SOURCE_LIMITS.hint)
      : oneOf(CAPTURE_HINTS, hint) || (value.kind === 'call' && hint === 'unknown'))) &&
    oneOf(REACHABLE, value.reachable);
  if (!identity) {
    return false;
  }
  if (value.outcome === null) {
    // A waiting message says nothing about an outcome.
    return value.reason === null && value.outcome_by === null && value.outcome_at === null && value.run === null;
  }
  const reason =
    value.outcome === 'held' ? isReason(value.reason) : value.outcome === 'no_action' ? value.reason === null || isReason(value.reason) : value.reason === null;
  return oneOf(OUTCOMES, value.outcome) && reason && isWho(value.outcome_by) && isUtcTime(value.outcome_at) && isId(value.run);
}

// How much of a mail `sort_next` hands an agent. `full` passes the words.
// `reference` passes only the message's IDs.
export const HANDOVER_LEVELS = ['full', 'reference'] as const;
export type HandoverLevel = (typeof HANDOVER_LEVELS)[number];

export function isHandoverLevel(value: unknown): value is HandoverLevel {
  return oneOf(HANDOVER_LEVELS, value);
}

// The level one message is handed over at, under the setting `level`. The
// setting is for mail only. A text or a call has no outside place to be read
// from, so it is handed whole whatever the setting.
export function handoverOf(kind: SourceKind, level: HandoverLevel): HandoverLevel {
  return kind === 'mail' ? level : 'full';
}

// The words of one message, as a read returns them. They go to the caller
// that asked. Rule 2 of the target map says what the program keeps of a mail.
export type MessageWords = { sender: string; subject: string; body: string };

// What one read of a message at its source returns. A failure has one name.
// `gone` means the provider no longer has the message. Every other failure
// means it could not be read now, which is never the same as gone.
export const UNREAD_RESULTS = ['needs_sign_in', 'not_reachable', 'rate_limited', 'refused_address'] as const;
export type UnreadResult = (typeof UNREAD_RESULTS)[number];

export type Reading =
  | { result: 'read'; words: MessageWords }
  | { result: 'gone' }
  | { result: 'needs_sign_in' | 'not_reachable' | 'refused_address' }
  // `wait_seconds` is the wait the provider asked for, or null when it named none.
  | { result: 'rate_limited'; wait_seconds: number | null };

export function isReading(value: unknown): value is Reading {
  if (!isRecord(value)) {
    return false;
  }
  if (value.result === 'read') {
    const words = value.words;
    return (
      hasFields(value, ['result', 'words']) &&
      isRecord(words) &&
      hasFields(words, ['sender', 'subject', 'body']) &&
      typeof words.sender === 'string' &&
      typeof words.subject === 'string' &&
      typeof words.body === 'string'
    );
  }
  if (value.result === 'rate_limited') {
    return hasFields(value, ['result', 'wait_seconds']) && (value.wait_seconds === null || (Number.isInteger(value.wait_seconds) && (value.wait_seconds as number) >= 0));
  }
  return hasFields(value, ['result']) && (value.result === 'gone' || oneOf(UNREAD_RESULTS, value.result));
}

// Reads one message's words at its source. Only a part that may reach the
// source has one.
export type Reader = (message: SourceMessage) => Promise<Reading>;
