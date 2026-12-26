import { isActivityEntry } from '../../../contracts/activity.ts';
import type { ActivityEntry } from '../../../contracts/activity.ts';
import { ANY_OPERATION_RESULTS, DOOR_OFF, REQUEST_ID_FIELD, checkInput } from '../../../contracts/operation.ts';
import type { Answer, AnyOperationResult, Call, KeptAnswerCheck, Operation, Outcome, Standing, Work, Write } from '../../../contracts/operation.ts';
import { OPEN_DOORS, levelOf, levelReaches, whoOf } from '../../../contracts/who.ts';
import type { Caller, OpenDoor, Who } from '../../../contracts/who.ts';
import { activityWrite } from '../../store/src/activity.ts';
import { guardsHold, readWithGuards, stillTrue } from '../../store/src/store.ts';
import type { Store, Tables } from '../../store/src/store.ts';
import { operationList } from './list.ts';

// Daily refusal write bounds per token caller (agent or capture device), per
// UTC day. Cloudflare's D1 Workers Free allowance is 100,000 rows written per
// day, resetting at 00:00 UTC (https://developers.cloudflare.com/d1/platform/pricing/).
// Each activity insert writes the table row plus its index and sequence update
// (~3 D1 rows), updating the day's counter writes ~2 rows, and a work-level
// refusal's kept answer ~2 more. At most 200 recorded refusals (~1,400 rows),
// 1 threshold line (~5 rows) and 60 refused-call last-seen updates (~180 rows)
// keep worst-case refusal writes under about 1,600 D1 rows per token per UTC
// day (~1.6% of the Free allowance), with zero database writes on any refusal
// past the bound.
export const REFUSAL_ACTIVITY_PER_DAY = 200;
export const REFUSAL_SEEN_PER_DAY = 60;
export const REFUSAL_LIMIT_OPERATION = 'refusal_limit';
export const REFUSAL_LIMIT_RESULT = 'reached';

const DATABASE_DAY = "strftime('%Y-%m-%d', 'now')";
// The day's count of a token caller's recorded refusals, its actor bound once.
const RECORDED_TODAY = `coalesce((SELECT recorded FROM operations_refusal_day WHERE actor = ? AND day = ${DATABASE_DAY}), 0)`;
// The shared results a work hands back to refuse a call.
const WORK_REFUSALS: ReadonlySet<string> = new Set<AnyOperationResult>(['invalid_input', 'request_id_reused', 'not_allowed', 'switched_off', 'not_signed_in']);
const BUDGET_RETRIES = 4;
const REFUSAL_CHUNK = 15;

// The kept answers that make a repeat safe, and per-token daily refusal
// write counters. The answer is kept without the fields its operation shows
// once. The refusal counter keys by non-secret actor ID (`agent:<id>` or
// `device:<id>`) and UTC day, and stops updating once the bound is reached.
export const operationsTables: Tables = {
  part: 'operations',
  steps: [
    'CREATE TABLE operations_requests (request_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, answer TEXT NOT NULL, kept_at TEXT NOT NULL) STRICT',
    `CREATE TABLE operations_refusal_day (
      actor TEXT NOT NULL,
      day TEXT NOT NULL,
      recorded INTEGER NOT NULL CHECK (recorded >= 0),
      seen INTEGER NOT NULL CHECK (seen >= 0),
      PRIMARY KEY (actor, day)
    ) STRICT`,
    // Old decision code can try to keep a refusal with the provider's
    // proposed name without touching the pending suggestion row.
    `CREATE TRIGGER operations_google_contact_reply_guard BEFORE INSERT ON operations_requests
      WHEN json_extract(NEW.answer, '$.suggestion.made_by') = 'diligent'
        AND (COALESCE(json_extract(NEW.answer, '$.suggestion.name'), '') != 'Google Contacts'
          OR json_type(NEW.answer, '$.suggestion.reach') IS NOT NULL)
      BEGIN SELECT RAISE(ABORT, 'Google Contacts replies require retention-aware People code'); END`,
  ],
};

// What the door hands back: the answer, and beside it a session to begin or
// end on the calling device.
export type Ran = { answer: Answer; session?: Outcome['session'] };

export type Door = {
  // `seen` are access's own writes that note the caller was seen. They land
  // with the call's first landing, or by themselves when the call makes none,
  // including an unknown name, an ordinary refusal or a failure. A device
  // request keeps its note separate while checking for a kept answer.
  // The door checks standing in the landing of capture-device calls and
  // agent calls to Act operations.
  run(caller: Caller, name: string, input: unknown, seen?: readonly Write[], standing?: Standing): Promise<Ran>;
  // The calls one request carries, as one function: each runs as `run` does,
  // and what access noted of the caller being seen lands once, with the
  // request's first landing, so a batch of reads costs one write for it, not
  // one for each call.
  calls(caller: Caller, seen?: readonly Write[], standing?: Standing): (name: string, input: unknown) => Promise<Ran>;
  // Refuses, in one landing, every call a switched-off agent made in one
  // request, and returns the one answer they all get. Each call that names an
  // operation that changes something leaves one line, as `run` would leave
  // for the same call. A read, or a name that is no operation, leaves none.
  refuseSwitchedOff(caller: Caller, names: readonly string[], seen?: readonly Write[]): Promise<Answer>;
};

// The field and words a token caller's refusal carries when its answer would
// have been kept and was not, because the day's refusal bound was reached.
export const ANSWER_KEPT_FIELD = 'answer_kept';
export const NOT_KEPT_WORDS = "Today's limit on kept refusals was reached, so this answer was not kept: the same request ID sent again is evaluated again.";

export function notKept(answer: Answer): Answer {
  return { ...answer, description: `${answer.description} ${NOT_KEPT_WORDS}`, [ANSWER_KEPT_FIELD]: false };
}

export function refusal(result: AnyOperationResult, about?: string): Answer {
  const meaning = ANY_OPERATION_RESULTS[result];
  return { result, description: about === undefined ? meaning : `${meaning} ${about}` };
}

export const KEPT_REPLAY = Symbol.for('diligent.operations.keptReplay');
export const KEPT_FINGERPRINT = Symbol.for('diligent.operations.keptFingerprint');
const CONDITIONAL_OUTCOME = Symbol.for('diligent.operations.conditionalOutcome');
type ConditionalFallback = { when: Write; otherwise: { answer: Answer; on?: string } };
type KeptReplayHook = (call: Call, answer: Answer) => Promise<'ok' | 'clash' | { answer: Answer; checks: readonly Write[] }>;
type KeptFingerprint = (request: string, checked: string) => Promise<string | null>;
type WorkWithKeptHooks = Work & { [KEPT_REPLAY]?: KeptReplayHook; [KEPT_FINGERPRINT]?: KeptFingerprint };

// `operations` is the list the door serves. The running program gives none,
// so it serves the operations list and nothing else. A test may give its own,
// to put an operation of its own beside the list's.
export function openDoor(options: {
  store: Store;
  work: Readonly<Record<string, Work>>;
  now?: () => Date;
  operations?: readonly Operation[];
  keptChecks?: Readonly<Record<string, KeptAnswerCheck>>;
  ownerViewGuard?: Write;
  disabledScope?: Operation['request_scope'];
}): Door {
  const { store, work, keptChecks, ownerViewGuard, disabledScope } = options;
  const now = options.now ?? (() => new Date());
  const operations = new Map((options.operations ?? operationList).map((operation) => [operation.name, operation]));
  for (const name of operations.keys()) {
    if (!Object.hasOwn(work, name)) {
      throw new Error(`The operation ${name} is listed but no part does its work.`);
    }
  }
  for (const name of Object.keys(work)) {
    if (!operations.has(name)) {
      throw new Error(`The work ${name} is not in the operations list.`);
    }
    const hooks = work[name] as WorkWithKeptHooks;
    if (hooks[KEPT_REPLAY] !== undefined || hooks[KEPT_FINGERPRINT] !== undefined) {
      const operation = operations.get(name);
      if (operation?.level !== 'you' || !operation.request_id) {
        throw new Error(`Kept-answer hooks for ${name} need an owner operation with a request ID.`);
      }
    }
  }
  for (const name of Object.keys(keptChecks ?? {})) {
    const operation = operations.get(name);
    // A device replay, or an agent's at Act, is answered only after its own check.
    if (!operation?.request_id || (operation.device !== true && operation.level !== 'act')) {
      throw new Error(`The kept-answer check for ${name} needs a listed device operation or an Act one, with a request ID.`);
    }
  }
  // The device mark opens an operation to a device or the person, and to no
  // agent, only because a marked operation is at the person's level. And a
  // marked operation says which door a device's call comes through, or that
  // it comes through none: one that leaves it out is refused here, when the
  // list is made into a door, and never found out by a call.
  for (const operation of operations.values()) {
    const { name, door } = operation as Operation & { door?: unknown };
    if (operation.device !== true) {
      if (door !== undefined) {
        throw new Error(`The operation ${name} names a door but is not marked for a capture device.`);
      }
      continue;
    }
    if (operation.level !== 'you') {
      throw new Error(`The operation ${name} is marked for a capture device but is not at the person's level.`);
    }
    if (door !== 'none' && !OPEN_DOORS.some((one) => one === door)) {
      throw new Error(`The operation ${name} is marked for a capture device but does not say which door it comes through, or that it comes through none.`);
    }
    if (Object.hasOwn(operation.results, DOOR_OFF) !== (door !== 'none')) {
      throw new Error(`The operation ${name} must list \`${DOOR_OFF}\` among its results exactly when it comes through a door.`);
    }
  }

  // The door a device's call to an operation comes through, or nothing for
  // one that comes through none.
  function doorOf(operation: Operation): OpenDoor | undefined {
    return operation.door === undefined || operation.door === 'none' ? undefined : operation.door;
  }

  // The activity line for a call to an operation that changes something. A
  // read leaves none, and so does a caller nobody could name.
  function recordEntry(operation: Operation, who: Who | null, at: Date, result: string, on?: string): ActivityEntry[] {
    if (!operation.changes || who === null) {
      return [];
    }
    return [{ at: at.toISOString(), who, operation: operation.name, on: on ?? null, result }];
  }

  function record(operation: Operation, who: Who | null, at: Date, result: string, on?: string): Write[] {
    return recordEntry(operation, who, at, result, on).map(activityWrite);
  }

  // Only token callers (agents and capture devices) have a daily refusal write
  // bound. The person's own session is never bounded.
  function tokenActor(caller: Caller): Who | null {
    return caller.kind === 'agent' || caller.kind === 'device' ? whoOf(caller) : null;
  }

  async function readRefusalBudget(actor: Who): Promise<{ recorded: number; seen: number }> {
    const [row] = await store.rows<{ recorded: number; seen: number }>(
      `SELECT coalesce(b.recorded, 0) AS recorded, coalesce(b.seen, 0) AS seen
      FROM (SELECT 1)
      LEFT JOIN operations_refusal_day AS b ON b.actor = ? AND b.day = ${DATABASE_DAY}`,
      actor,
    );
    return row ?? { recorded: 0, seen: 0 };
  }

  function budgetSeenGuard(actor: Who): Write {
    return stillTrue(
      `SELECT 1 WHERE
        coalesce((SELECT recorded FROM operations_refusal_day WHERE actor = ? AND day = ${DATABASE_DAY}), 0) <= ?
        AND coalesce((SELECT seen FROM operations_refusal_day WHERE actor = ? AND day = ${DATABASE_DAY}), 0) < ?`,
      [actor, REFUSAL_ACTIVITY_PER_DAY, actor, REFUSAL_SEEN_PER_DAY],
    );
  }

  // Conditional activity inserts evaluated against the live `recorded` count
  // inside the same transaction before the counter updates. Concurrent calls
  // serialize in SQLite without clashing on `recorded` and never overshoot
  // `REFUSAL_ACTIVITY_PER_DAY` or duplicate the single threshold line.
  function boundedActivityWrites(actor: Who, at: Date, entries: readonly ActivityEntry[]): Write[] {
    if (entries.length === 0) {
      return [];
    }
    for (const entry of entries) {
      if (!isActivityEntry(entry)) {
        throw new TypeError('An activity line must be exactly: at, who, operation, on, result.');
      }
    }
    const threshold: ActivityEntry = {
      at: at.toISOString(),
      who: actor,
      operation: REFUSAL_LIMIT_OPERATION,
      on: actor,
      result: REFUSAL_LIMIT_RESULT,
    };
    if (!isActivityEntry(threshold)) {
      throw new TypeError('An activity line must be exactly: at, who, operation, on, result.');
    }
    const currentRecorded = RECORDED_TODAY;
    const writes: Write[] = [];
    if (entries.length === 1) {
      // One line keeps the activity line's own five values first, as an
      // unbounded line has them, and lands while there is room.
      const entry = entries[0]!;
      writes.push({
        sql: `INSERT INTO activity (at, who, operation, on_what, result)
          SELECT ?, ?, ?, ?, ?
          WHERE ${currentRecorded} < ?`,
        values: [entry.at, entry.who, entry.operation, entry.on, entry.result, actor, REFUSAL_ACTIVITY_PER_DAY],
      });
    }
    // Several lines land in order while there is room, `idx` counting from
    // the day's count as it stands in this landing.
    for (let start = 0; entries.length > 1 && start < entries.length; start += REFUSAL_CHUNK) {
      const chunk = entries.slice(start, start + REFUSAL_CHUNK);
      const placeholders = chunk.map(() => '(?, ?, ?, ?, ?, ?)').join(', ');
      const values: (string | number | null)[] = [];
      chunk.forEach((entry, offset) => {
        values.push(start + offset, entry.at, entry.who, entry.operation, entry.on, entry.result);
      });
      values.push(actor, REFUSAL_ACTIVITY_PER_DAY);
      writes.push({
        sql: `WITH batch(idx, at, who, operation, on_what, result) AS (VALUES ${placeholders})
          INSERT INTO activity (at, who, operation, on_what, result)
          SELECT batch.at, batch.who, batch.operation, batch.on_what, batch.result
          FROM batch
          WHERE ${currentRecorded} + batch.idx < ?`,
        values,
      });
    }
    writes.push({
      sql: `INSERT INTO activity (at, who, operation, on_what, result)
        SELECT ?, ?, ?, ?, ?
        WHERE ${currentRecorded} <= ? AND ${currentRecorded} + ? > ?`,
      values: [
        threshold.at,
        threshold.who,
        threshold.operation,
        threshold.on,
        threshold.result,
        actor,
        REFUSAL_ACTIVITY_PER_DAY,
        actor,
        entries.length,
        REFUSAL_ACTIVITY_PER_DAY,
      ],
    });
    return writes;
  }

  function budgetUpsert(actor: Who, recordedDelta: number, seenDelta: number): Write {
    const cap = REFUSAL_ACTIVITY_PER_DAY + 1;
    if (recordedDelta === 0) {
      return {
        sql: `INSERT INTO operations_refusal_day (actor, day, recorded, seen) VALUES (?, ${DATABASE_DAY}, 0, ?)
          ON CONFLICT (actor, day) DO UPDATE SET seen = seen + ?
          WHERE recorded <= ? AND seen < ?`,
        values: [actor, seenDelta, seenDelta, REFUSAL_ACTIVITY_PER_DAY, REFUSAL_SEEN_PER_DAY],
      };
    }
    return {
      sql: `INSERT INTO operations_refusal_day (actor, day, recorded, seen) VALUES (?, ${DATABASE_DAY}, min(?, ?), ?)
        ON CONFLICT (actor, day) DO UPDATE SET
          recorded = min(recorded + ?, ?),
          seen = seen + ?
        WHERE recorded <= ?`,
      values: [actor, recordedDelta, cap, seenDelta, recordedDelta, cap, seenDelta, REFUSAL_ACTIVITY_PER_DAY],
    };
  }

  type BoundedRefusal = {
    actor: Who;
    at: Date;
    entries: readonly ActivityEntry[];
    takeSeen: () => readonly Write[];
    returnSeen: (writes: readonly Write[]) => void;
    leadingChecks?: readonly Write[];
    kept?: { requestKey: string; fingerprint: string; answerJson: string; keptAt: string };
    finalCheck?: Write;
  };

  // Lands a token caller's refusal audit, last-seen bookkeeping and kept
  // answer inside its per-UTC-day bound. Once `recorded` passes
  // `REFUSAL_ACTIVITY_PER_DAY` (after the single threshold line lands), later
  // refusals write zero rows. `kept` says whether the refusal's answer was
  // kept: it is kept only while its line is, and a guard in the same landing
  // makes that exact when refusals land at the same time.
  async function landBoundedRefusal(plan: BoundedRefusal, strict?: 'guard-or-request'): Promise<{ landed: 'landed' | 'clash'; kept: boolean }> {
    const { actor, at, entries, takeSeen, returnSeen, leadingChecks = [], kept, finalCheck } = plan;
    const checks = [...leadingChecks, ...(finalCheck === undefined ? [] : [finalCheck])];

    const peeked = takeSeen();
    returnSeen(peeked);
    if (entries.length === 0 && peeked.length === 0 && checks.length === 0 && kept === undefined) {
      return { landed: 'landed', kept: false };
    }
    // Read the day's counts first, so that a refusal past the bound sends no
    // write at all, not even statements that would write nothing.
    let state = await readRefusalBudget(actor);

    for (let retry = 0; retry < BUDGET_RETRIES; retry += 1) {
      const taken = takeSeen();
      const exhausted = state.recorded > REFUSAL_ACTIVITY_PER_DAY;
      const writeActivity = !exhausted && entries.length > 0;
      const writeSeen = !exhausted && taken.length > 0 && state.seen < REFUSAL_SEEN_PER_DAY;
      const writeKept = kept !== undefined && state.recorded < REFUSAL_ACTIVITY_PER_DAY;
      const changingBudget = writeActivity || writeSeen;

      const keptWrites: Write[] = writeKept
        ? [
            stillTrue(`SELECT 1 WHERE ${RECORDED_TODAY} < ?`, [actor, REFUSAL_ACTIVITY_PER_DAY]),
            {
              sql: 'INSERT INTO operations_requests (request_id, fingerprint, answer, kept_at) VALUES (?, ?, ?, ?)',
              values: [kept.requestKey, kept.fingerprint, kept.answerJson, kept.keptAt],
            },
          ]
        : [];

      const writes: Write[] = [
        ...leadingChecks,
        ...(writeSeen ? [budgetSeenGuard(actor)] : []),
        ...keptWrites,
        ...(writeActivity ? boundedActivityWrites(actor, at, entries) : []),
        ...(changingBudget ? [budgetUpsert(actor, writeActivity ? entries.length : 0, writeSeen ? 1 : 0)] : []),
        ...(writeSeen ? taken : []),
        ...(finalCheck === undefined ? [] : [finalCheck]),
      ];

      if (writes.length === 0) {
        returnSeen(taken);
        return { landed: 'landed', kept: false };
      }

      let landed: 'landed' | 'clash' = 'clash';
      try {
        landed = await store.land(writes, strict);
      } finally {
        if (landed !== 'landed' || !writeSeen) {
          returnSeen(taken);
        }
      }
      if (landed === 'landed') {
        return { landed, kept: writeKept };
      }
      if (!writeSeen && !writeKept) {
        return { landed, kept: false };
      }
      // The clash may be a budget guard: read the counts again and land
      // without what no longer fits. Any other clash is the caller's.
      const next = await readRefusalBudget(actor);
      const seenClosed = writeSeen && (next.recorded > REFUSAL_ACTIVITY_PER_DAY || next.seen >= REFUSAL_SEEN_PER_DAY);
      const keptClosed = writeKept && next.recorded >= REFUSAL_ACTIVITY_PER_DAY;
      if (!seenClosed && !keptClosed) {
        return { landed, kept: false };
      }
      state = next;
    }

    return { landed: checks.length > 0 ? await store.land(checks, strict) : 'landed', kept: false };
  }

  // A request's landings. What access noted of the caller being seen goes
  // with the first landing that starts, and comes back for the next if that
  // one does not land, so it lands once, even while the request's calls run
  // at the same time. `after` lands it by itself when no landing of a call
  // has. A protected replay takes its note out of this fallback.
  type Landing = (writes: readonly Write[], finalCheck?: Write, strict?: 'guard-or-request',
    receive?: (results: unknown[][]) => void) => Promise<'landed' | 'clash'>;
  function noting(seen: readonly Write[]): { land: Landing; after(): Promise<void>; takeSeen(): readonly Write[]; returnSeen(writes: readonly Write[]): void } {
    let unseen = seen;
    const takeSeen = () => {
      const taken = unseen;
      unseen = [];
      return taken;
    };
    const returnSeen = (writes: readonly Write[]) => {
      unseen = [...writes, ...unseen];
    };
    const land: Landing = async (writes, finalCheck, strict, receive) => {
      const taken = takeSeen();
      let landed: 'landed' | 'clash' = 'clash';
      try {
        landed = await store.land([...writes, ...taken, ...(finalCheck === undefined ? [] : [finalCheck])], strict, receive);
        return landed;
      } finally {
        if (landed !== 'landed') {
          returnSeen(taken);
        }
      }
    };
    return {
      land,
      takeSeen,
      returnSeen,
      async after() {
        if (unseen.length > 0) {
          await land([]);
        }
      },
    };
  }

  // Runs one call with the request's landings and finishes any note still
  // pending at the request level. A refused token call handles its own bounded
  // last-seen write and skips the unconditional fallback so refused calls
  // cannot bypass the daily bound.
  async function within(notes: ReturnType<typeof noting>, caller: Caller, name: string, input: unknown, standing: Standing | undefined): Promise<Ran> {
    let allowSeenFallback = true;
    try {
      return await attempt(notes, caller, name, input, standing, () => {
        allowSeenFallback = false;
      });
    } finally {
      if (allowSeenFallback) {
        await notes.after();
      }
    }
  }

  async function refuse(
    notes: ReturnType<typeof noting>,
    skipSeenFallback: () => void,
    actor: Who | null,
    operation: Operation,
    who: Who | null,
    at: Date,
    answer: Answer,
  ): Promise<Ran> {
    const strict = operation.request_scope === 'sms_v2' ? 'guard-or-request' : undefined;
    if (actor !== null) {
      skipSeenFallback();
      await landBoundedRefusal({
        actor,
        at,
        entries: recordEntry(operation, who, at, answer.result),
        takeSeen: notes.takeSeen,
        returnSeen: notes.returnSeen,
      }, strict);
      return { answer };
    }
    try {
      await notes.land(record(operation, who, at, answer.result), undefined, strict);
    } catch (error) {
      if (strict !== undefined) skipSeenFallback();
      throw error;
    }
    return { answer };
  }

  function switchedOff(caller: Caller & { kind: 'agent' | 'device' }): Answer {
    return refusal('switched_off', caller.kind === 'agent' ? `The agent "${caller.name}" is switched off.` : 'This capture device is switched off.');
  }

  const door: Door = {
    calls(caller, seen = [], standing) {
      const notes = noting(seen);
      return (name, input) => within(notes, caller, name, input, standing);
    },

    run(caller, name, input, seen = [], standing) {
      return within(noting(seen), caller, name, input, standing);
    },

    async refuseSwitchedOff(caller, names, seen = []) {
      if (caller.kind !== 'agent' || caller.on) {
        throw new Error('Only a switched-off agent is refused this way.');
      }
      const who = whoOf(caller)!;
      const answer = switchedOff(caller);
      const at = now();
      const iso = at.toISOString();
      const called = names.map((name) => operations.get(name));
      const strict = called.some((operation) => operation?.request_scope === 'sms_v2') ? 'guard-or-request' : undefined;
      const lines: ActivityEntry[] = called
        .filter((operation) => operation !== undefined && operation.changes)
        .map((operation) => ({ at: iso, who, operation: operation!.name, on: null, result: answer.result }));
      let pending = seen;
      await landBoundedRefusal({
        actor: who,
        at,
        entries: lines,
        takeSeen: () => {
          const taken = pending;
          pending = [];
          return taken;
        },
        returnSeen: (writes) => {
          pending = [...writes, ...pending];
        },
      }, strict);
      return answer;
    },
  };

  // Who may call: the refusal a caller gets for an operation, as that caller
  // is read now, or nothing when it may call it. `recorded` is false for a
  // caller nobody could name.
  function turnedAway(operation: Operation, caller: Caller): { answer: Answer; recorded: boolean } | null {
    const { name } = operation;
    if ((caller.kind === 'agent' || caller.kind === 'device') && !caller.on) {
      return { answer: switchedOff(caller), recorded: true };
    }
    // A capture device holds no level. It may call an operation that carries
    // the device mark, and no other, whatever that other's level: one that
    // needs no session included. A marked operation is at the person's level,
    // so the checks below open it to the person and to no agent.
    if (caller.kind === 'device') {
      if (operation.device !== true) {
        return { answer: refusal('not_allowed', `\`${name}\` is not open to a capture device.`), recorded: true };
      }
      // The door it comes through is off: the answer is the operation's own
      // result for that, in the operation's own words. Its work does not run.
      const through = doorOf(operation);
      if (through !== undefined && !caller.doors[through]) {
        return { answer: { result: DOOR_OFF, description: operation.results[DOOR_OFF]! }, recorded: true };
      }
      return null;
    }
    const level = levelOf(caller);
    if (operation.level === 'none') {
      return caller.kind === 'agent' ? { answer: refusal('not_allowed', `\`${name}\` is the person's.`), recorded: true } : null;
    }
    if (level === null) {
      return { answer: refusal('not_signed_in', `\`${name}\` needs a sign-in.`), recorded: false };
    }
    return levelReaches(level, operation.level) ? null : { answer: refusal('not_allowed', `\`${name}\` needs the level ${operation.level}.`), recorded: true };
  }

  async function attempt(
    notes: ReturnType<typeof noting>,
    caller: Caller,
    name: string,
    input: unknown,
    standing: Standing | undefined,
    skipSeenFallback: () => void,
  ): Promise<Ran> {
    const { land, takeSeen, returnSeen } = notes;
    const at = now();
    const who = whoOf(caller);
    const actor = tokenActor(caller);
    const operation = operations.get(name);
    if (operation === undefined) {
      if (actor !== null) {
        skipSeenFallback();
        await landBoundedRefusal({ actor, at, entries: [], takeSeen, returnSeen });
      }
      return { answer: refusal('invalid_input', 'There is no operation with that name.') };
    }
    const turned = turnedAway(operation, caller);
    const refuseAdmission = (turned: NonNullable<ReturnType<typeof turnedAway>>, named: Who | null) => {
      if (turned.recorded) {
        return refuse(notes, skipSeenFallback, actor, operation, named, at, turned.answer);
      }
      if (actor !== null) {
        skipSeenFallback();
      }
      return { answer: turned.answer };
    };
    // Only an identified device making a request for a marked operation can
    // already have a protected reply of its own. The admission refusal still
    // wins. Matching the request tells the door whether to record it.
    if (turned !== null && (caller.kind !== 'device' || operation.device !== true || !operation.request_id)) {
      return refuseAdmission(turned, who);
    }
    if (disabledScope !== undefined && operation.request_scope === disabledScope) {
      return turned === null ? { answer: refusal('unavailable') } : refuseAdmission(turned, who);
    }
    const requiresStanding = caller.kind === 'device' || (caller.kind === 'agent' && (operation.level === 'act' || operation.agent_standing === true));
    if (turned === null && requiresStanding && standing === undefined) {
      throw new Error('A protected caller was let in with no standing to check its landing by.');
    }

    const check = checkInput(operation, input);
    if (!check.ok) {
      return turned === null
        ? refuse(notes, skipSeenFallback, actor, operation, who, at, refusal('invalid_input', `For \`${name}\`, ${check.about}.`))
        : refuseAdmission(turned, who);
    }
    const requestId = operation.request_id ? String(check.input[REQUEST_ID_FIELD]) : null;
    // A slash cannot occur in a caller-supplied request ID. The person and
    // agents keep their existing keys, including those already in the store.
    const requestKey = requestId === null ? null : keyFor(operation, caller, requestId);
    const strict = operation.request_scope === 'sms_v2' ? 'guard-or-request' : undefined;
    const landWorkRefusal = async (plan: BoundedRefusal) => {
      try {
        return await landBoundedRefusal(plan, strict);
      } catch (error) {
        if (strict !== undefined) skipSeenFallback();
        throw error;
      }
    };
    // The fallback may write seen only after a lookup establishes that a
    // protected request has no matching reply. Once matched, the replay owns
    // the note across all retries, including a failed lookup or refresh.
    let replay: { seen: readonly Write[]; matched: boolean } | undefined;
    const stageReplay = () => {
      if (requiresStanding && requestKey !== null) {
        replay ??= { seen: takeSeen(), matched: false };
      }
    };
    stageReplay();
    const hooks = work[name] as WorkWithKeptHooks;
    const protect = hooks[KEPT_FINGERPRINT];
    const fingerprint = requestKey === null ? null : protect === undefined
      ? await fingerprintOf(name, who, check.input)
      : await protect(requestKey, fingerprintInput(name, who, check.input));
    if (requestKey !== null && fingerprint === null) return { answer: refusal('unavailable') };
    const readKept = async () => {
      if (requestKey === null) {
        return undefined;
      }
      stageReplay();
      const [kept] = await store.rows<{ fingerprint: string; answer: string }>(
        'SELECT fingerprint, answer FROM operations_requests WHERE request_id = ?',
        requestKey,
      );
      if (replay?.matched === false) {
        if (kept?.fingerprint === fingerprint) {
          replay.matched = true;
        } else {
          returnSeen(replay.seen);
          replay = undefined;
        }
      }
      return kept;
    };
    if (turned !== null) {
      if ((await readKept())?.fingerprint === fingerprint) {
        skipSeenFallback();
        return { answer: turned.answer };
      }
      return refuseAdmission(turned, who);
    }
    // This run's own name, made here and nowhere kept. The work is handed the
    // same one when it is run again below, and no other call ever has it.
    const run = crypto.randomUUID();

    // A protected caller's authority is checked in the same landing as the
    // work and on replay. A clash may mean that authority has changed.
    let reader = caller;
    const standingNow = (): Write[] => requiresStanding
      ? [standing!.holds(doorOf(operation), operation.level === 'prepare' ? 'prepare' : undefined)]
      : [];
    const readAgain = async (): Promise<Ran | null> => {
      if (!requiresStanding) {
        return null;
      }
      // A clash can mean another call kept this request's reply. Keep seen
      // out of the fallback until standing and the next lookup resolve it.
      stageReplay();
      reader = await standing!.again();
      const fresh = turnedAway(operation, reader);
      if (fresh === null) {
        return null;
      }
      // A concurrent call may have kept this exact reply before the caller
      // lost standing, even if the first pass did not find it.
      if (replay?.matched || (await readKept())?.fingerprint === fingerprint) {
        skipSeenFallback();
        return { answer: fresh.answer };
      }
      return refuseAdmission(fresh, whoOf(reader));
    };
    // A clash means another request landed first. The second pass then finds
    // what that request left, such as its kept answer.
    for (let pass = 0; pass < 2; pass += 1) {
      if (requestKey !== null && fingerprint !== null) {
        const kept = await readKept();
        if (kept !== undefined) {
          if (kept.fingerprint !== fingerprint &&
            (protect === undefined || kept.fingerprint !== await fingerprintOf(name, who, check.input))) {
            return refuse(notes, skipSeenFallback, actor, operation, who, at, refusal('request_id_reused'));
          }
          // The repeat: the same answer. The change is not made again and no
          // line is written for it. A permitted repeat still notes that
          // the caller was seen. A protected caller gets its reply only while its
          // standing and any part-specific guard hold.
          if (!requiresStanding) {
            if (ownerViewGuard !== undefined && (await store.land([ownerViewGuard], strict)) !== 'landed') continue;
            const answer = JSON.parse(kept.answer) as Answer;
            const checked = await hooks[KEPT_REPLAY]?.({ caller: reader, input: check.input, now: at, run, authority: ownerViewGuard }, answer);
            if (checked === 'clash') continue;
            if (typeof checked === 'object') {
              if (ownerViewGuard === undefined) continue;
              if (!Object.hasOwn(operation.results, checked.answer.result)) {
                throw new Error(`${name} reconciled to ${checked.answer.result}, which is not one of its named results.`);
              }
              const sameAnswer = stillTrue('SELECT 1 FROM operations_requests WHERE request_id = ? AND fingerprint = ? AND answer = ?',
                [requestKey, kept.fingerprint, kept.answer]);
              // Keep the original request, fingerprint and retention time.
              try {
                if ((await store.land([ownerViewGuard, sameAnswer, ...checked.checks, {
                  sql: 'UPDATE operations_requests SET answer = ? WHERE request_id = ?', values: [JSON.stringify(checked.answer), requestKey],
                }], strict)) !== 'landed') continue;
              } catch (error) {
                if (strict !== undefined) skipSeenFallback();
                throw error;
              }
              return { answer: checked.answer };
            }
            return { answer };
          }
          const saved = JSON.parse(kept.answer) as Answer;
          const checked = await keptChecks?.[name]?.({ caller: reader, input: check.input, now: at, run }, saved);
          const guard = checked === undefined ? [] : [checked.guard];
          const checks = [...standingNow(), ...guard];
          const denied = checked?.refusal;
          const answer = denied ?? saved;
          if ((await store.land(denied === undefined ? [...checks, ...replay!.seen] : checks, strict)) === 'landed') {
            return { answer };
          }
          const turned = await readAgain();
          if (turned !== null) {
            return turned;
          }
          continue;
        }
      }

      const [authority] = reader.kind === 'agent' ? standingNow() : [];
      const result = await work[name]!({ caller: reader, input: check.input, now: at, run, ...(authority === undefined ? {} : { authority }) });
      let outcome = result;
      if (result.requestResolution !== undefined) {
        if (reader.kind !== 'you' || ownerViewGuard === undefined) return { answer: refusal('not_allowed') };
        if (operation.request_scope !== 'sms_v2' || operation.bookkeeping !== true || operation.changes || requestKey !== null) {
          throw new Error(`${name} cannot resolve a saved request.`);
        }
        const resolution = result.requestResolution;
        const target = operations.get(resolution.operation);
        if (target?.request_scope !== 'sms_v2' || target.level !== 'you' || !target.request_id ||
            (work[target.name] as WorkWithKeptHooks)[KEPT_FINGERPRINT] !== undefined) {
          throw new Error(`${name} cannot resolve requests for ${resolution.operation}.`);
        }
        const approval = checkInput(target, resolution.input);
        if (!approval.ok) return { answer: refusal('invalid_input', approval.about) };
        const key = keyFor(target, reader, String(approval.input[REQUEST_ID_FIELD]));
        const fingerprint = await fingerprintOf(target.name, who, approval.input);
        outcome = { ...result, ...resolveKeptRequest(key, fingerprint, at, resolution, result.answer) };
      }
      const { answer } = outcome;
      if (!Object.hasOwn(operation.results, answer.result) && !Object.hasOwn(ANY_OPERATION_RESULTS, answer.result)) {
        throw new Error(`${name} answered ${answer.result}, which is not one of its named results.`);
      }
      // `door_off` is this door's answer alone: it refuses a device whose
      // door is off, with a line and no kept answer. A work that hands it
      // back is an error, so no answer of that name is ever kept.
      if (answer.result === DOOR_OFF) {
        throw new Error(`The work of ${name} answered ${DOOR_OFF}, which only the door answers.`);
      }
      if (outcome.snapshotRead !== undefined) {
        if (requestKey !== null || operation.changes || outcome.writes !== undefined || outcome.finalCheck !== undefined ||
            outcome.afterLanding !== undefined || outcome.landingRead !== undefined || outcome.recordedAnswer !== undefined) {
          throw new Error(`${name} cannot combine a read snapshot with a landing.`);
        }
        skipSeenFallback();
        const rows = await readWithGuards(store, [...(ownerViewGuard === undefined ? [] : [ownerViewGuard]), ...standingNow()],
          outcome.snapshotRead.statement);
        if (rows !== null) {
          const read = await outcome.snapshotRead.answer(rows);
          if (!Object.hasOwn(operation.results, read.result)) throw new Error(`${name} read an unnamed result.`);
          return { answer: read };
        }
        const turned = await readAgain();
        if (turned !== null) return turned;
        continue;
      }
      const isUnkept = (operation.not_kept ?? []).includes(answer.result);
      let keptEntry: { requestKey: string; fingerprint: string; answerJson: string; keptAt: string } | undefined;
      if (requestKey !== null && fingerprint !== null && !isUnkept) {
        const kept: Answer = { ...answer };
        for (const field of operation.shown_once ?? []) {
          delete kept[field];
        }
        keptEntry = { requestKey, fingerprint, answerJson: JSON.stringify(kept), keptAt: at.toISOString() };
      }
      // A token caller's work-level refusal shares the daily refusal bound: a
      // result any operation can return that refuses a call, such as
      // `invalid_input`, or one the operation names among its refusals, such
      // as `text_add`'s `too_old` or `id_in_use`. Any writes the work hands
      // back with it are only checks, and they land with it, past the bound
      // too. Any other result, such as `changed_since`, `unavailable`, an
      // effect's unkept warning or `text_add`'s `already_have`, keeps its line
      // unbounded.
      const isWorkRefusal = actor !== null && (WORK_REFUSALS.has(answer.result) || (operation.refusals ?? []).includes(answer.result));
      const conditional = (outcome as Outcome & { [CONDITIONAL_OUTCOME]?: ConditionalFallback })[CONDITIONAL_OUTCOME];
      if (outcome.recordedAnswer !== undefined) {
        if (strict === undefined || requestKey === null || fingerprint === null || isUnkept || !operation.changes ||
            who === null || outcome.afterLanding !== undefined || outcome.landingRead !== undefined || (operation.shown_once ?? []).length > 0) {
          throw new Error(`${name} cannot derive a kept answer in its landing.`);
        }
        const atText = at.toISOString();
        const vacant = stillTrue('SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM operations_requests WHERE request_id = ?)', [requestKey]);
        const saved: Write = {
          sql: `INSERT INTO operations_requests (request_id, fingerprint, answer, kept_at)
            VALUES (?, ?, (${outcome.recordedAnswer.sql}), ?)`,
          values: [requestKey, fingerprint, ...outcome.recordedAnswer.values, atText],
        };
        const activity: Write = {
          sql: `INSERT INTO activity (at, who, operation, on_what, result)
            SELECT ?, ?, ?, ?, json_extract(answer, '$.result') FROM operations_requests WHERE request_id = ?`,
          values: [atText, who, name, outcome.on ?? null, requestKey],
        };
        const view = ownerViewGuard === undefined ? [] : [ownerViewGuard];
        const authorityChecks = [...view, ...standingNow(), vacant];
        const checks = [...authorityChecks, ...(outcome.writes ?? [])];
        const refused = outcome.recordedRefusal?.answer;
        if (actor !== null && (operation.refusals ?? []).length > 0 &&
            (refused === undefined || operation.refusals?.length !== 1 || operation.refusals[0] !== refused.result)) {
          throw new Error(`${name} must account for its recorded refusal.`);
        }
        const matchRefusal = (keepRefusal: boolean) => stillTrue(
          `SELECT 1 WHERE json_extract((${outcome.recordedAnswer!.sql}), '$.result') ${keepRefusal ? '=' : '<>'} ?`,
          [...outcome.recordedAnswer!.values, refused!.result]);
        const refusalChecks = outcome.recordedRefusal?.checks;
        // A proposal refusal has independent checks that need no deciding
        // writes. Read those with authority, key vacancy and today's exhausted
        // budget in one snapshot. Either write path still decides in its batch.
        if (refused !== undefined && actor !== null && outcome.recordedRefusal?.possible && refusalChecks !== undefined &&
            await guardsHold(store, [
              stillTrue(`SELECT 1 WHERE ${RECORDED_TODAY} > ?`, [actor, REFUSAL_ACTIVITY_PER_DAY]),
              ...authorityChecks, ...refusalChecks,
              ...(outcome.finalCheck === undefined ? [] : [outcome.finalCheck]),
            ])) {
          skipSeenFallback();
          return { answer: notKept(refused) };
        }
        const writes = [...checks, ...(refused === undefined ? [] : [matchRefusal(false)]), saved, activity];
        if ((await land(writes, outcome.finalCheck, strict)) === 'landed') {
          const committed = await readKept();
          if (committed?.fingerprint !== fingerprint) throw new Error(`${name} did not keep its landed answer.`);
          const derived = JSON.parse(committed.answer) as Answer;
          if (!Object.hasOwn(operation.results, derived.result)) throw new Error(`${name} kept an unnamed result.`);
          return { answer: derived };
        }
        if (refused !== undefined && actor !== null && outcome.recordedRefusal?.possible) {
          // Prove the refusal again inside its landing. Both paths roll back
          // if the result changes, including at a cutoff.
          const bounded = await landWorkRefusal({
            actor, at, entries: recordEntry(operation, who, at, refused.result, outcome.on),
            takeSeen: notes.takeSeen, returnSeen: notes.returnSeen,
            leadingChecks: refusalChecks === undefined ? [...checks, matchRefusal(true)] : [...authorityChecks, ...refusalChecks],
            finalCheck: outcome.finalCheck,
            kept: { requestKey, fingerprint, answerJson: JSON.stringify(refused), keptAt: atText },
          });
          if (bounded.landed === 'landed') {
            skipSeenFallback();
            return { answer: bounded.kept ? refused : notKept(refused) };
          }
        }
      } else if (conditional !== undefined) {
        const alt = conditional.otherwise.answer;
        if (!Object.hasOwn(operation.results, alt.result) && !Object.hasOwn(ANY_OPERATION_RESULTS, alt.result)) {
          throw new Error(`${name} answered ${alt.result}, which is not one of its named results.`);
        }
        if (alt.result === DOOR_OFF) {
          throw new Error(`The work of ${name} answered ${DOOR_OFF}, which only the door answers.`);
        }
        if (caller.kind !== 'you' || requestKey === null || fingerprint === null) {
          throw new Error(`${name} returned a conditional outcome outside a keyed owner call.`);
        }
        const altUnkept = (operation.not_kept ?? []).includes(alt.result);
        if (isUnkept || altUnkept) {
          throw new Error(`${name} returned a conditional outcome with an unkept result.`);
        }
        if ((operation.shown_once ?? []).length > 0) {
          throw new Error(`${name} returned a conditional outcome on an operation with shown_once fields.`);
        }
        if (answer.result === alt.result) {
          throw new Error(`${name} returned a conditional outcome with identical primary and alternate results.`);
        }
        const altJson = JSON.stringify(alt);
        const actorWho = outcome.as ?? who;
        if (operation.changes && actorWho !== null) {
          const primaryEntry: ActivityEntry = { at: at.toISOString(), who: actorWho, operation: operation.name, on: outcome.on ?? null, result: answer.result };
          const altEntry: ActivityEntry = { at: at.toISOString(), who: actorWho, operation: operation.name, on: conditional.otherwise.on ?? null, result: alt.result };
          if (!isActivityEntry(primaryEntry) || !isActivityEntry(altEntry)) {
            throw new TypeError('An activity line must be exactly: at, who, operation, on, result.');
          }
        }
        const activityWrites: Write[] = operation.changes && actorWho !== null
          ? [{
              sql: `WITH cond(ok) AS (SELECT EXISTS (${conditional.when.sql}))
                INSERT INTO activity (at, who, operation, on_what, result)
                SELECT ?, ?, ?, CASE WHEN ok THEN ? ELSE ? END, CASE WHEN ok THEN ? ELSE ? END FROM cond`,
              values: [
                ...conditional.when.values,
                at.toISOString(),
                actorWho,
                operation.name,
                outcome.on ?? null,
                conditional.otherwise.on ?? null,
                answer.result,
                alt.result,
              ],
            }]
          : [];
        const keptWrites: Write[] = [{
          sql: `WITH cond(ok) AS (SELECT EXISTS (${conditional.when.sql}))
            INSERT INTO operations_requests (request_id, fingerprint, answer, kept_at)
            SELECT ?, ?, CASE WHEN ok THEN ? ELSE ? END, ? FROM cond`,
          values: [...conditional.when.values, requestKey, fingerprint, keptEntry!.answerJson, altJson, at.toISOString()],
        }];
        const consistencyGuard: Write[] = [
          stillTrue(
            `WITH cond(ok) AS (SELECT EXISTS (${conditional.when.sql}))
              SELECT 1 FROM cond
              WHERE EXISTS (SELECT 1 FROM operations_requests WHERE request_id = ? AND fingerprint = ? AND answer = CASE WHEN cond.ok THEN ? ELSE ? END)
                AND ${activityWrites.length > 0
                  ? `EXISTS (SELECT 1 FROM activity WHERE rowid = (SELECT MAX(rowid) FROM activity)
                      AND at = ? AND who = ? AND operation = ?
                      AND on_what IS (CASE WHEN cond.ok THEN ? ELSE ? END)
                      AND result = CASE WHEN cond.ok THEN ? ELSE ? END)`
                  : '1 = 1'}`,
            [
              ...conditional.when.values,
              requestKey,
              fingerprint,
              keptEntry!.answerJson,
              altJson,
              ...(activityWrites.length > 0
                ? [at.toISOString(), actorWho, operation.name, outcome.on ?? null, conditional.otherwise.on ?? null, answer.result, alt.result]
                : []),
            ],
          ),
        ];
        const writes: Write[] = [...(outcome.writes ?? []), ...activityWrites, ...keptWrites, ...consistencyGuard];
        if ((await land([...(ownerViewGuard === undefined ? [] : [ownerViewGuard]), ...standingNow(), ...writes], outcome.finalCheck)) === 'landed') {
          const committed = await readKept();
          if (committed === undefined || committed.fingerprint !== fingerprint) {
            throw new Error(`${name} landed a conditional outcome without a matching kept answer.`);
          }
          if (committed.answer === keptEntry!.answerJson) {
            return outcome.session === undefined ? { answer } : { answer, session: outcome.session };
          }
          if (committed.answer === altJson) {
            return { answer: alt };
          }
          throw new Error(`${name} landed an unexpected conditional answer.`);
        }
      } else if (isWorkRefusal) {
        const landing = await landWorkRefusal({
          actor,
          at,
          entries: recordEntry(operation, outcome.as ?? who, at, answer.result, outcome.on),
          takeSeen,
          returnSeen,
          leadingChecks: [...standingNow(), ...(outcome.writes ?? [])],
          kept: keptEntry,
          finalCheck: outcome.finalCheck,
        });
        if (landing.landed === 'landed') {
          skipSeenFallback();
          // A refusal whose answer would be kept but was not, because the
          // day's bound was reached, says so: the same request ID sent again
          // is evaluated again.
          const given = keptEntry !== undefined && !landing.kept ? notKept(answer) : answer;
          return outcome.session === undefined ? { answer: given } : { answer: given, session: outcome.session };
        }
      } else {
        const keptWrite: Write[] = keptEntry === undefined
          ? []
          : [
              {
                sql: 'INSERT INTO operations_requests (request_id, fingerprint, answer, kept_at) VALUES (?, ?, ?, ?)',
                values: [keptEntry.requestKey, keptEntry.fingerprint, keptEntry.answerJson, keptEntry.keptAt],
              },
            ];
        const writes: Write[] = [
          ...(outcome.writes ?? []),
          ...record(operation, outcome.as ?? who, at, answer.result, outcome.on),
          ...keptWrite,
        ];
        // The check is the landing's first write, so nothing of the work lands
        // without it: not a row of the work, the line of the accepted call or
        // its kept answer. A protected result with nothing to write still goes
        // through a landing, which is then the check alone.
        const view = ownerViewGuard === undefined ? [] : [ownerViewGuard];
        const landing = [...view, ...standingNow(), ...writes];
        const readback = outcome.landingRead;
        const readIndex = landing.length;
        let landedRows: unknown[] | undefined;
        if (readback !== undefined) {
          if (requestKey !== null || operation.changes || outcome.afterLanding !== undefined) throw new Error(`${name} cannot read in its landing.`);
          landing.push(...('sql' in readback.statement ? [readback.statement] : readback.statement));
        }
        if ((await land(landing, outcome.finalCheck, strict,
          readback === undefined ? undefined : (results) => {
            const readResults = results.slice(readIndex, landing.length);
            if (readResults.length === landing.length - readIndex) landedRows = readResults.flat();
          })) === 'landed') {
          if (readback !== undefined) {
            if (landedRows === undefined) throw new Error(`${name} did not return its landed rows.`);
            const read = await readback.answer(landedRows);
            if (!Object.hasOwn(operation.results, read.result)) throw new Error(`${name} read an unnamed result.`);
            return { answer: read };
          }
          if (outcome.afterLanding !== undefined) {
            if (requestKey !== null || operation.changes) throw new Error(`${name} cannot read after its landing.`);
            const read = await outcome.afterLanding();
            if (!Object.hasOwn(operation.results, read.result) && !Object.hasOwn(ANY_OPERATION_RESULTS, read.result)) {
              throw new Error(`${name} read an unnamed result.`);
            }
            return { answer: read };
          }
          return outcome.session === undefined ? { answer } : { answer, session: outcome.session };
        }
      }
      const turned = await readAgain();
      if (turned !== null) {
        return turned;
      }
    }
    // Two clashes in a row. Resolve any staged note before recording an
    // ordinary refusal, since the final clash can also leave a kept reply.
    if (replay?.matched === false) {
      await readKept();
    }
    // `unavailable` is the install failing under contention, not the caller
    // refused, so its line is not held to the refusal bound, as a work's own
    // `unavailable` is not.
    const unavailable = refusal('unavailable');
    return replay?.matched ? { answer: unavailable } : refuse(notes, skipSeenFallback, null, operation, who, at, unavailable);
  }

  return door;
}

function keyFor(operation: Operation, caller: Caller, request: string): string {
  const scope = caller.kind === 'you' ? `session:${caller.session}` : whoOf(caller);
  if (operation.request_scope === 'sms_v2' && scope !== null) return `sms:v2/${scope}/${request}`;
  return caller.kind === 'device' ? `device:${caller.id}/${request}` : request;
}

function resolveKeptRequest(
  key: string, fingerprint: string, at: Date, resolution: NonNullable<Outcome['requestResolution']>, absent: Answer,
): Pick<Outcome, 'writes' | 'landingRead'> {
  const { visible, answer } = resolution;
  // The original request treats this reserved fingerprint as a reused ID.
  // The primary key and its approval's vacant-key guard serialize both landings.
  const retired = `retired:${fingerprint}`;
  return {
    writes: [{
      sql: `INSERT INTO operations_requests (request_id, fingerprint, answer, kept_at)
        SELECT ?, ?, ?, ? WHERE EXISTS (${visible.sql}) ON CONFLICT(request_id) DO NOTHING`,
      values: [key, retired, JSON.stringify(refusal('request_id_reused')), at.toISOString(), ...visible.values],
    }],
    landingRead: {
      statement: {
        sql: `SELECT fingerprint, answer FROM operations_requests WHERE request_id = ? AND EXISTS (${visible.sql})`,
        values: [key, ...visible.values],
      },
      answer(rows) {
        const [kept] = rows as { fingerprint: string; answer: string }[];
        if (kept?.fingerprint === retired) return answer(null);
        return kept?.fingerprint === fingerprint ? answer(JSON.parse(kept.answer) as Answer) : absent;
      },
    },
  };
}

// A fingerprint of who asked for what. The same request ID with a different
// operation, caller or input has a different one.
async function fingerprintOf(name: string, who: Who | null, input: Record<string, unknown>): Promise<string> {
  const bytes = new TextEncoder().encode(fingerprintInput(name, who, input));
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function fingerprintInput(name: string, who: Who | null, input: Record<string, unknown>): string {
  const fields = Object.keys(input)
    .filter((field) => field !== REQUEST_ID_FIELD)
    .sort()
    .map((field) => [field, input[field]]);
  return JSON.stringify([name, who, fields]);
}

export async function readExactKeptAnswer(store: Store, request: string, fingerprint: string | null) {
  if (fingerprint === null) return null;
  const [kept] = await store.rows<{ answer: string }>(
    'SELECT answer FROM operations_requests WHERE request_id = ? AND fingerprint = ?', request, fingerprint);
  return kept ? {
    answer: JSON.parse(kept.answer) as Answer,
    check: stillTrue('SELECT 1 FROM operations_requests WHERE request_id = ? AND fingerprint = ? AND answer = ?',
      [request, fingerprint, kept.answer]),
  } : null;
}
