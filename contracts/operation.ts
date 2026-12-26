import { isRecord } from './record-fields.ts';
import { OPEN_DOORS, isLevel } from './who.ts';
import type { Caller, Level, OpenDoor, Who } from './who.ts';

// What an operation answers: the name of the result, a plain description that
// names what it is about, and the fields that result carries.
export type Answer = { result: string; description: string; [field: string]: unknown };

const NAME = /^[a-z][a-z0-9_]{0,63}$/;

export function isName(value: unknown): value is string {
  return typeof value === 'string' && NAME.test(value);
}

export function isAnswer(value: unknown): value is Answer {
  return (
    isRecord(value) &&
    isName(value.result) &&
    typeof value.description === 'string' &&
    value.description.length > 0
  );
}

// The results any operation can return, and what each one means.
export const ANY_OPERATION_RESULTS = {
  not_signed_in: 'The caller has no sign-in that this install knows.',
  not_allowed: "The caller's sign-in does not reach the level this operation needs.",
  switched_off: "The caller's sign-in is switched off.",
  invalid_input: 'The input is not what this operation takes.',
  request_id_reused: 'This request ID was already used with a different input.',
  changed_since: 'Someone changed this first.',
  unavailable: 'The install could not finish this now.',
} as const;

export type AnyOperationResult = keyof typeof ANY_OPERATION_RESULTS;

// One input an operation takes. A `secret` text is a sign-in the person
// types. It is never a command-line argument, never kept and never recorded.
// A text with `lines: 'many'` may hold line breaks; no other text may.
export type InputField =
  | { kind: 'text'; meaning: string; required: boolean; min?: number; max: number; secret?: true; lines?: 'many'; keep_space?: true }
  | { kind: 'choice'; meaning: string; required: boolean; choices: readonly string[] }
  | { kind: 'yes_no'; meaning: string; required: boolean }
  | { kind: 'count'; meaning: string; required: boolean; min: number; max: number };

// The level an operation needs. `none` means it needs no session: the call
// itself proves what it must. It is never an agent's: an agent sign-in is
// answered `not_allowed`.
export type OperationLevel = Level | 'none';

// The door a capture device's call to a marked operation comes through, or
// `none` for one that comes through no door, such as a check-in. It is said
// with the mark, never left out: an operation marked for a device that says
// nothing of its door is not an operation.
export type OperationDoor = OpenDoor | 'none';

// The result a marked operation that comes through a door answers a device
// whose door is off. The operation lists it, with its own words for it.
export const DOOR_OFF = 'door_off';

// One entry in the operations list. The screen's buttons, the commands and the
// agent tools are all made from this.
export type Operation = OperationFields & ({ device?: undefined; door?: undefined } | { device: true; door: OperationDoor });

type OperationFields = {
  name: string;
  part: string;
  meaning: string;
  level: OperationLevel;
  // True when the caller asks it to change something. A read is false.
  changes: boolean;
  // True for a read that may make the install write bookkeeping of its own
  // when it is called. The caller still asks for no change: no line is
  // recorded for the call and no answer of it is kept.
  bookkeeping?: true;
  // Require the current named sign-in at landing even for a Prepare read.
  agent_standing?: true;
  // `device`: true when a capture device may call it. A device may call an
  // operation that says so and no other, whatever the other's level. It is
  // said only of an operation at the level `you`, so it is open to a device
  // or the person, and no agent reaches it. `door` goes with the mark, as
  // the type below the fields says: which door a device's call comes through.
  // True when it takes a request ID and its answer is kept, so a repeat is safe.
  request_id: boolean;
  // A protocol with independent request keys for each authenticated actor.
  request_scope?: 'sms_v2';
  input: Readonly<Record<string, InputField>>;
  // Its own named results, and what each one means.
  results: Readonly<Record<string, string>>;
  // Answer fields shown once: left out of the kept answer and of a repeat.
  shown_once?: readonly string[];
  // Named results the door does not keep an answer of, as it keeps none of
  // `unavailable`: each says nothing was done and to ask again, so the same
  // request ID later runs afresh. The call still leaves its line.
  not_kept?: readonly string[];
  // Named results that refuse the call: the work stores nothing for them,
  // and any writes it hands back with one are only checks. For a caller with
  // a token the door holds each one's line, last-seen note and kept answer to
  // that caller's daily refusal bound, as it holds the results any operation
  // can return that refuse a call.
  refusals?: readonly string[];
  // True when its `file` result is a file, answered as a file frame (below)
  // and not as JSON. Said only of a read at the person's level, so no agent
  // and no device reaches it.
  file?: true;
};

// The result of an operation marked `file` that hands over a file.
export const FILE_RESULT = 'file';

// A file's data beside its answer: `length` base64url letters, unpadded, as a
// stream that closes only when every letter has come and its source has read
// as complete, and errors otherwise. It is held under a symbol, so turning the
// answer into JSON, as every way but a file frame does, leaves it out.
export const FILE_LETTERS: unique symbol = Symbol('file letters');
export type FileLetters = { length: number; letters: ReadableStream<Uint8Array> };
export type FileAnswer = Answer & { [FILE_LETTERS]: FileLetters };

export function withFile(answer: Answer, file: FileLetters): FileAnswer {
  return Object.assign({ ...answer }, { [FILE_LETTERS]: file });
}

export function fileOf(answer: Answer): FileLetters | undefined {
  return (answer as Partial<FileAnswer>)[FILE_LETTERS];
}

// How many base64url letters, unpadded, `size` bytes are.
export function lettersFor(size: number): number {
  return Math.ceil((size * 4) / 3);
}

// A file frame: the file's letters, then one line break, then the answer as
// JSON, which is the frame's end. The answer names the file's `size`, so the
// letters before it must be exactly lettersFor(size). The frame is sent with
// its whole length declared, and the answer is sent only once the letters
// have all come and their source has read as complete: a frame cut short, or
// one whose end is not that answer, is no file. Letters hold no line break,
// so the first one ends them.
export const FILE_FRAME_TYPE = 'text/plain; charset=us-ascii';
const LETTERS = /^[A-Za-z0-9_-]*$/;

export function fileFrameEnd(answer: Answer): Uint8Array {
  return new TextEncoder().encode(`\n${JSON.stringify(answer)}`);
}

// The answer and letters of a whole file frame, or null when it is not one.
export function readFileFrame(frame: Uint8Array): { answer: Answer; letters: string } | null {
  const end = frame.indexOf(0x0a);
  if (end < 0) return null;
  const strict = (bytes: Uint8Array) => new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes);
  let answer: unknown;
  let text: string;
  try {
    text = strict(frame.subarray(0, end));
    answer = JSON.parse(strict(frame.subarray(end + 1)));
  } catch {
    return null;
  }
  if (!isAnswer(answer) || answer.result !== FILE_RESULT || !LETTERS.test(text)) return null;
  const size = answer.size;
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0 || text.length !== lettersFor(size)) return null;
  return { answer, letters: text };
}

// The bytes base64url letters, unpadded, stand for.
export function bytesOfLetters(letters: string): Uint8Array {
  const plain = letters.replaceAll('-', '+').replaceAll('_', '/');
  const binary = atob(plain + '='.repeat((4 - (plain.length % 4)) % 4));
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

export const REQUEST_ID_FIELD = 'request_id';
const REQUEST_ID = /^[A-Za-z0-9._:-]{8,100}$/;
// Characters a plain text input may not hold: control characters.
const CONTROL = /[\u0000-\u001f\u007f]/;
// Characters a many-lined text input may not hold: control characters other
// than the line break.
const CONTROL_BUT_LINE_BREAK = /[\u0000-\u0009\u000b-\u001f\u007f]/;
const CONTROL_BUT_TEXT_SPACE = /[\u0000-\u0008\u000b-\u001f\u007f]/;

export function isOperation(value: unknown): value is Operation {
  if (!isRecord(value) || !isName(value.name) || !isName(value.part)) {
    return false;
  }
  if (typeof value.meaning !== 'string' || value.meaning.length === 0) {
    return false;
  }
  if (!(isLevel(value.level) || value.level === 'none')) {
    return false;
  }
  if (typeof value.changes !== 'boolean' || typeof value.request_id !== 'boolean') {
    return false;
  }
  if (value.request_scope !== undefined && value.request_scope !== 'sms_v2') return false;
  // Only an operation that changes something takes a request ID.
  if (value.request_id && !value.changes) {
    return false;
  }
  // Bookkeeping is said of a read only. A change is a change already.
  if (value.bookkeeping !== undefined && (value.bookkeeping !== true || value.changes)) {
    return false;
  }
  if (value.agent_standing !== undefined && (value.agent_standing !== true || value.level !== 'prepare')) {
    return false;
  }
  // Open to a device is said as true or not at all, and only of an operation
  // at the person's level.
  if (value.device !== undefined && (value.device !== true || value.level !== 'you')) {
    return false;
  }
  // A marked operation says which door it comes through, or that it comes
  // through none. One that is not marked says nothing of a door.
  if ((value.device === true) !== (value.door !== undefined)) {
    return false;
  }
  if (value.door !== undefined && value.door !== 'none' && !OPEN_DOORS.some((door) => door === value.door)) {
    return false;
  }
  if (!isRecord(value.input) || !isRecord(value.results)) {
    return false;
  }
  // One that comes through a door has its own words for that door being off,
  // and only such a one lists that result.
  if (Object.hasOwn(value.results, DOOR_OFF) !== (value.door !== undefined && value.door !== 'none')) {
    return false;
  }
  const inputs = Object.entries(value.input);
  if (inputs.some(([name, field]) => !isName(name) || name === REQUEST_ID_FIELD || !isInputField(field))) {
    return false;
  }
  const results = Object.entries(value.results);
  if (results.length === 0 || results.some(([name, meaning]) => !isName(name) || typeof meaning !== 'string' || meaning.length === 0)) {
    return false;
  }
  const once = value.shown_once;
  if (!(once === undefined || (Array.isArray(once) && once.every((field) => isName(field))))) {
    return false;
  }
  // Only an operation that keeps answers can name one it does not keep, and
  // only among its own named results.
  const unkept = value.not_kept;
  if (!(unkept === undefined || (value.request_id && Array.isArray(unkept) && unkept.length > 0 && unkept.every((name) => results.some(([result]) => result === name))))) {
    return false;
  }
  // A file is handed over by a read at the person's level, as its `file` result.
  if (value.file !== undefined && (value.file !== true || value.changes || value.level !== 'you' || !Object.hasOwn(value.results, FILE_RESULT))) {
    return false;
  }
  const refusals = value.refusals;
  return refusals === undefined || (Array.isArray(refusals) && refusals.length > 0 && refusals.every((name) => results.some(([result]) => result === name)));
}

function isInputField(value: unknown): value is InputField {
  if (!isRecord(value) || typeof value.meaning !== 'string' || typeof value.required !== 'boolean') {
    return false;
  }
  if (value.kind === 'text') {
    return (
      Number.isInteger(value.max) &&
      (value.min === undefined || Number.isInteger(value.min)) &&
      (value.lines === undefined || value.lines === 'many') &&
      (value.keep_space === undefined || (value.keep_space === true && value.lines === 'many'))
    );
  }
  if (value.kind === 'choice') {
    return Array.isArray(value.choices) && value.choices.length > 0 && value.choices.every((choice) => typeof choice === 'string');
  }
  if (value.kind === 'count') {
    return Number.isInteger(value.min) && Number.isInteger(value.max);
  }
  return value.kind === 'yes_no';
}

export type InputCheck = { ok: true; input: Record<string, unknown> } | { ok: false; about: string };

// Checks an input against what the operation takes. A refusal names the field
// and the rule for a recognized field. Unknown names and values may be secret. An
// accepted input comes back with each Windows line ending in a many-lined text
// written as a plain line break, which is what its limit counts.
export function checkInput(operation: Operation, input: unknown): InputCheck {
  if (!isRecord(input)) {
    return { ok: false, about: 'the input must be one object' };
  }
  const fields: Record<string, InputField> = { ...operation.input };
  if (operation.request_id) {
    fields[REQUEST_ID_FIELD] = { kind: 'text', meaning: 'A request ID the caller makes up.', required: true, max: 100 };
  }
  for (const name of Object.keys(input)) {
    if (!Object.hasOwn(fields, name)) {
      return { ok: false, about: 'the input contains a field this operation does not take' };
    }
  }
  const checked: Record<string, unknown> = { ...input };
  for (const [name, field] of Object.entries(fields)) {
    let value = input[name];
    if (field.kind === 'text' && field.lines === 'many' && typeof value === 'string') {
      value = value.replaceAll('\r\n', '\n');
      checked[name] = value;
    }
    if (value === undefined) {
      if (field.required) {
        return { ok: false, about: `\`${name}\` is missing` };
      }
      continue;
    }
    const problem = name === REQUEST_ID_FIELD ? requestIdProblem(value) : fieldProblem(field, value);
    if (problem !== null) {
      return { ok: false, about: `\`${name}\` ${problem}` };
    }
  }
  return { ok: true, input: checked };
}

function requestIdProblem(value: unknown): string | null {
  return typeof value === 'string' && REQUEST_ID.test(value)
    ? null
    : 'must be 8 to 100 letters, digits, dots, colons, dashes or underscores';
}

function fieldProblem(field: InputField, value: unknown): string | null {
  if (field.kind === 'text') {
    const min = field.min ?? 1;
    if (typeof value !== 'string' || !value.isWellFormed()) {
      return 'must be text';
    }
    if (value.length < min || value.length > field.max) {
      return `must be ${min} to ${field.max} characters`;
    }
    if (field.keep_space === true) {
      return CONTROL_BUT_TEXT_SPACE.test(value) ? 'must not hold a control character other than a tab or line break' : null;
    }
    const control = field.lines === 'many' ? CONTROL_BUT_LINE_BREAK : CONTROL;
    if (field.secret !== true && (control.test(value) || value !== value.trim())) {
      return field.lines === 'many'
        ? 'must not start or end with a space or a line break, or hold any other control character'
        : 'must not start or end with a space, or hold a control character';
    }
    return null;
  }
  if (field.kind === 'choice') {
    return typeof value === 'string' && field.choices.includes(value) ? null : `must be one of: ${field.choices.join(', ')}`;
  }
  if (field.kind === 'yes_no') {
    return typeof value === 'boolean' ? null : 'must be true or false';
  }
  return typeof value === 'number' && Number.isInteger(value) && value >= field.min && value <= field.max
    ? null
    : `must be a whole number from ${field.min} to ${field.max}`;
}

// One change to the database. A part hands its writes to the door, and store
// lands all of one operation's writes together or not at all.
export type Write = { sql: string; values: readonly (string | number | null)[] };

// What a part's work hands back to the door for one call.
export type Outcome = {
  answer: Answer;
  // What the change was made on, such as `agent:4f2a`.
  on?: string;
  writes?: readonly Write[];
  // A guard checked after every other statement of the landing.
  finalCheck?: Write;
  // A keyed operation's one-column SELECT of its saved Answer (JSON). The
  // door runs it after the deciding write, in the same landing as activity.
  recordedAnswer?: Write;
  // A possible refusal from recordedAnswer. It lands under the token budget.
  // If supplied, checks prove the refusal without running the deciding writes.
  recordedRefusal?: { answer: Answer; possible: boolean; checks?: readonly Write[] };
  // Read rows in statement order in the same landing as the authority check.
  landingRead?: { statement: Write | readonly Write[]; answer: (rows: unknown[]) => Answer | Promise<Answer> };
  // Read the answer and check standing in one snapshot, with no bookkeeping writes.
  snapshotRead?: { statement: Write; answer: (rows: unknown[]) => Answer | Promise<Answer> };
  // An owner view's bookkeeping read of a particular SMS approval. If the
  // request is missing, reserve its key in the same landing as the read.
  requestResolution?: {
    operation: string;
    input: Record<string, unknown>;
    visible: Write;
    answer: (saved: Answer | null) => Answer;
  };
  // An unkeyed read that must persist bookkeeping before reading its answer.
  afterLanding?: () => Promise<Answer>;
  // Who this call is recorded under, when it is not the caller as identified:
  // `you` when the call itself proved the person, `device:<id>` when it
  // proved a capture device by its pairing code, `diligent` when the install
  // acted by itself.
  as?: Who;
  // A session to begin or end on the calling device. It travels beside the
  // answer and is never part of it.
  session?: { begin: string } | { end: true };
};

// Access hands standing to the door beside a device or a Prepare or Act agent.
// The door checks it in the landing for device operations, Act operations
// and Prepare operations marked for a standing check.
export type Standing = {
  // A write that changes nothing and makes the whole landing clash unless,
  // at that landing, the caller is still on and holds the same token.
  // An agent must still meet the minimum level, which defaults to Act.
  // A device's named door must still be on.
  holds(door?: OpenDoor, minimum?: 'prepare'): Write;
  // The caller as a new request with the same token would be identified now:
  // the caller as it is, or nobody when the token is no longer a sign-in.
  again(): Promise<Caller>;
};

// `run` names one run of an operation through the door. The door makes a new
// one for each call it is given, and hands the same one to the work when it
// runs that work again after a clash. A repeat of a call, with the same
// request ID or another, is another run. A work called with none is a run of
// its own.
export type Call = {
  caller: Caller;
  input: Record<string, unknown>;
  now: Date;
  run?: string;
  // An operation that lands an external-effect claim checks this in its own
  // transaction before issuing the effect. The door still checks its receipt.
  authority?: Write;
};

// The work behind one operation. It belongs to the part that owns the operation.
export type Work = (call: Call) => Promise<Outcome>;

// The owning part's check before a matching device replay, or an agent's at Act,
// can be answered. The guard holds the decision in the landing. A refusal
// withholds the kept answer without running work or writing any rows. A replay
// that is interrupted also leaves no writes.
export type KeptAnswerCheck = (call: Call, kept?: Answer) => Promise<{ guard: Write; refusal?: Answer }>;
