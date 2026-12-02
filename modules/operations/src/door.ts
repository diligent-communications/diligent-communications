import { ANY_OPERATION_RESULTS, REQUEST_ID_FIELD, checkInput } from '../../../contracts/operation.ts';
import type { Answer, AnyOperationResult, Operation, Outcome, Work, Write } from '../../../contracts/operation.ts';
import { levelOf, levelReaches, whoOf } from '../../../contracts/who.ts';
import type { Caller, Who } from '../../../contracts/who.ts';
import { activityWrite, activityWrites } from '../../store/src/activity.ts';
import type { Store, Tables } from '../../store/src/store.ts';
import { operationList } from './list.ts';

// The kept answers that make a repeat safe. The answer is kept without the
// fields its operation shows once.
export const operationsTables: Tables = {
  part: 'operations',
  steps: [
    'CREATE TABLE operations_requests (request_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, answer TEXT NOT NULL, kept_at TEXT NOT NULL) STRICT',
  ],
};

// What the door hands back: the answer, and beside it a session to begin or
// end on the calling device.
export type Ran = { answer: Answer; session?: Outcome['session'] };

export type Door = {
  // `seen` are access's own writes that note the caller was seen. They land
  // with the call's first landing, or by themselves when the call makes none,
  // whatever it answers: an unknown name, a refusal and a failure included.
  run(caller: Caller, name: string, input: unknown, seen?: readonly Write[]): Promise<Ran>;
  // The calls one request carries, as one function: each runs as `run` does,
  // and what access noted of the caller being seen lands once, with the
  // request's first landing, so a batch of reads costs one write for it, not
  // one for each call.
  calls(caller: Caller, seen?: readonly Write[]): (name: string, input: unknown) => Promise<Ran>;
  // Refuses, in one landing, every call a switched-off agent made in one
  // request, and returns the one answer they all get. Each call that names an
  // operation that changes something leaves one line, as `run` would leave
  // for the same call. A read, or a name that is no operation, leaves none.
  refuseSwitchedOff(caller: Caller, names: readonly string[], seen?: readonly Write[]): Promise<Answer>;
};

export function refusal(result: AnyOperationResult, about?: string): Answer {
  const meaning = ANY_OPERATION_RESULTS[result];
  return { result, description: about === undefined ? meaning : `${meaning} ${about}` };
}

// `operations` is the list the door serves. The running program gives none,
// so it serves the operations list and nothing else. A test may give its own,
// to put an operation of its own beside the list's.
export function openDoor(options: { store: Store; work: Readonly<Record<string, Work>>; now?: () => Date; operations?: readonly Operation[] }): Door {
  const { store, work } = options;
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
  }
  // The device mark opens an operation to a device or the person, and to no
  // agent, only because a marked operation is at the person's level.
  for (const operation of operations.values()) {
    if (operation.device === true && operation.level !== 'you') {
      throw new Error(`The operation ${operation.name} is marked for a capture device but is not at the person's level.`);
    }
  }

  // The activity line for a call to an operation that changes something. A
  // read leaves none, and so does a caller nobody could name.
  function record(operation: Operation, who: Who | null, at: Date, result: string, on?: string): Write[] {
    if (!operation.changes || who === null) {
      return [];
    }
    return [activityWrite({ at: at.toISOString(), who, operation: operation.name, on: on ?? null, result })];
  }

  // A request's landings. What access noted of the caller being seen goes
  // with the first landing that starts, and comes back for the next if that
  // one does not land, so it lands once, even while the request's calls run
  // at the same time. `after` lands it by itself when no landing of a call
  // has, so no answer, failure or early return of a call can leave it out.
  type Landing = (writes: readonly Write[]) => Promise<'landed' | 'clash'>;
  function noting(seen: readonly Write[]): { land: Landing; after(): Promise<void> } {
    let unseen = seen;
    const land: Landing = async (writes) => {
      const taken = unseen;
      unseen = [];
      let landed: 'landed' | 'clash' = 'clash';
      try {
        landed = await store.land([...writes, ...taken]);
        return landed;
      } finally {
        if (landed !== 'landed') {
          unseen = [...taken, ...unseen];
        }
      }
    };
    return {
      land,
      async after() {
        if (unseen.length > 0) {
          await land([]);
        }
      },
    };
  }

  // Runs one call with the request's landings, and lands the note of the
  // caller being seen after it if the call did not.
  async function within(notes: ReturnType<typeof noting>, caller: Caller, name: string, input: unknown): Promise<Ran> {
    try {
      return await attempt(notes.land, caller, name, input);
    } finally {
      await notes.after();
    }
  }

  async function refuse(land: Landing, operation: Operation, who: Who | null, at: Date, answer: Answer): Promise<Ran> {
    await land(record(operation, who, at, answer.result));
    return { answer };
  }

  function switchedOff(caller: Caller & { kind: 'agent' | 'device' }): Answer {
    return refusal('switched_off', caller.kind === 'agent' ? `The agent "${caller.name}" is switched off.` : 'This capture device is switched off.');
  }

  const door: Door = {
    calls(caller, seen = []) {
      const notes = noting(seen);
      return (name, input) => within(notes, caller, name, input);
    },

    run(caller, name, input, seen = []) {
      return within(noting(seen), caller, name, input);
    },

    async refuseSwitchedOff(caller, names, seen = []) {
      if (caller.kind !== 'agent' || caller.on) {
        throw new Error('Only a switched-off agent is refused this way.');
      }
      const who = whoOf(caller);
      const answer = switchedOff(caller);
      const at = now().toISOString();
      const lines = names
        .map((name) => operations.get(name))
        .filter((operation) => operation !== undefined && operation.changes)
        .map((operation) => ({ at, who: who!, operation: operation!.name, on: null, result: answer.result }));
      await store.land([...activityWrites(lines), ...seen]);
      return answer;
    },
  };

  // One call, every landing of it through `land`.
  async function attempt(land: Landing, caller: Caller, name: string, input: unknown): Promise<Ran> {
    const operation = operations.get(name);
    if (operation === undefined) {
      return { answer: refusal('invalid_input', 'There is no operation with that name.') };
    }
    const at = now();
    const who = whoOf(caller);
    const level = levelOf(caller);

    if ((caller.kind === 'agent' || caller.kind === 'device') && !caller.on) {
      return refuse(land, operation, who, at, switchedOff(caller));
    }
    // A capture device holds no level. It may call an operation that carries
    // the device mark, and no other, whatever that other's level: one that
    // needs no session included. A marked operation is at the person's level,
    // so the checks below open it to the person and to no agent.
    if (caller.kind === 'device') {
      if (operation.device !== true) {
        return refuse(land, operation, who, at, refusal('not_allowed', `\`${name}\` is not open to a capture device.`));
      }
    } else if (operation.level === 'none') {
      if (caller.kind === 'agent') {
        return refuse(land, operation, who, at, refusal('not_allowed', `\`${name}\` is the person's.`));
      }
    } else if (level === null) {
      return { answer: refusal('not_signed_in', `\`${name}\` needs a sign-in.`) };
    } else if (!levelReaches(level, operation.level)) {
      return refuse(land, operation, who, at, refusal('not_allowed', `\`${name}\` needs the level ${operation.level}.`));
    }

    const check = checkInput(operation, input);
    if (!check.ok) {
      return refuse(land, operation, who, at, refusal('invalid_input', `For \`${name}\`, ${check.about}.`));
    }
    const requestId = operation.request_id ? String(check.input[REQUEST_ID_FIELD]) : null;
    const fingerprint = requestId === null ? null : await fingerprintOf(name, who, check.input);
    // This run's own name, made here and nowhere kept. The work is handed the
    // same one when it is run again below, and no other call ever has it.
    const run = crypto.randomUUID();

    // A clash means another request landed first. The second pass then finds
    // what that request left, such as its kept answer.
    for (let pass = 0; pass < 2; pass += 1) {
      if (requestId !== null && fingerprint !== null) {
        const kept = await store.rows<{ fingerprint: string; answer: string }>(
          'SELECT fingerprint, answer FROM operations_requests WHERE request_id = ?',
          requestId,
        );
        if (kept[0] !== undefined) {
          if (kept[0].fingerprint !== fingerprint) {
            return refuse(land, operation, who, at, refusal('request_id_reused'));
          }
          // The repeat: the same answer. The change is not made again and no
          // line is written for it. That the caller was seen is still noted,
          // after it, as after any call.
          return { answer: JSON.parse(kept[0].answer) as Answer };
        }
      }

      const outcome = await work[name]!({ caller, input: check.input, now: at, run });
      const { answer } = outcome;
      if (!Object.hasOwn(operation.results, answer.result) && !Object.hasOwn(ANY_OPERATION_RESULTS, answer.result)) {
        throw new Error(`${name} answered ${answer.result}, which is not one of its named results.`);
      }
      const writes: Write[] = [
        ...(outcome.writes ?? []),
        ...record(operation, outcome.as ?? who, at, answer.result, outcome.on),
      ];
      // A result the operation says is not kept leaves its line and no kept
      // answer, as `unavailable` leaves none, so the same request ID sent
      // again runs afresh.
      if (requestId !== null && fingerprint !== null && !(operation.not_kept ?? []).includes(answer.result)) {
        const kept: Answer = { ...answer };
        for (const field of operation.shown_once ?? []) {
          delete kept[field];
        }
        writes.push({
          sql: 'INSERT INTO operations_requests (request_id, fingerprint, answer, kept_at) VALUES (?, ?, ?, ?)',
          values: [requestId, fingerprint, JSON.stringify(kept), at.toISOString()],
        });
      }
      if ((await land(writes)) === 'landed') {
        return outcome.session === undefined ? { answer } : { answer, session: outcome.session };
      }
    }
    // Two clashes in a row: nothing of the call landed. It is a refused
    // attempt like any other, so it leaves its line.
    return refuse(land, operation, who, at, refusal('unavailable'));
  }

  return door;
}

// A fingerprint of who asked for what. The same request ID with a different
// operation, caller or input has a different one.
async function fingerprintOf(name: string, who: Who | null, input: Record<string, unknown>): Promise<string> {
  const fields = Object.keys(input)
    .filter((field) => field !== REQUEST_ID_FIELD)
    .sort()
    .map((field) => [field, input[field]]);
  const bytes = new TextEncoder().encode(JSON.stringify([name, who, fields]));
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
}
