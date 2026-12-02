import { ANY_OPERATION_RESULTS, DOOR_OFF, REQUEST_ID_FIELD, checkInput } from '../../../contracts/operation.ts';
import type { Answer, AnyOperationResult, KeptAnswerCheck, Operation, Outcome, Standing, Work, Write } from '../../../contracts/operation.ts';
import { OPEN_DOORS, levelOf, levelReaches, whoOf } from '../../../contracts/who.ts';
import type { Caller, OpenDoor, Who } from '../../../contracts/who.ts';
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
  // including an unknown name, an ordinary refusal or a failure. A device
  // request keeps its note separate while checking for a kept answer.
  // `standing` is a capture device's, as access gave it with the caller: the
  // door lands nothing of a device's call without checking it in the landing.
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

export function refusal(result: AnyOperationResult, about?: string): Answer {
  const meaning = ANY_OPERATION_RESULTS[result];
  return { result, description: about === undefined ? meaning : `${meaning} ${about}` };
}

// `operations` is the list the door serves. The running program gives none,
// so it serves the operations list and nothing else. A test may give its own,
// to put an operation of its own beside the list's.
export function openDoor(options: {
  store: Store;
  work: Readonly<Record<string, Work>>;
  now?: () => Date;
  operations?: readonly Operation[];
  keptChecks?: Readonly<Record<string, KeptAnswerCheck>>;
}): Door {
  const { store, work, keptChecks } = options;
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
  for (const name of Object.keys(keptChecks ?? {})) {
    const operation = operations.get(name);
    if (operation?.device !== true || !operation.request_id) {
      throw new Error(`The kept-answer check for ${name} needs a listed device operation with a request ID.`);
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
  // has. A possible device replay takes its note out of this fallback.
  type Landing = (writes: readonly Write[], finalCheck?: Write) => Promise<'landed' | 'clash'>;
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
    const land: Landing = async (writes, finalCheck) => {
      const taken = takeSeen();
      let landed: 'landed' | 'clash' = 'clash';
      try {
        landed = await store.land([...writes, ...taken, ...(finalCheck === undefined ? [] : [finalCheck])]);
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
  // pending at the request level.
  async function within(notes: ReturnType<typeof noting>, caller: Caller, name: string, input: unknown, standing: Standing | undefined): Promise<Ran> {
    try {
      return await attempt(notes, caller, name, input, standing);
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

  async function attempt(notes: ReturnType<typeof noting>, caller: Caller, name: string, input: unknown, standing: Standing | undefined): Promise<Ran> {
    const { land, takeSeen, returnSeen } = notes;
    const operation = operations.get(name);
    if (operation === undefined) {
      return { answer: refusal('invalid_input', 'There is no operation with that name.') };
    }
    const at = now();
    const who = whoOf(caller);
    const turned = turnedAway(operation, caller);
    const refuseAdmission = (turned: NonNullable<ReturnType<typeof turnedAway>>, named: Who | null) =>
      turned.recorded ? refuse(land, operation, named, at, turned.answer) : { answer: turned.answer };
    // Only an identified device making a request for a marked operation can
    // already have a protected reply of its own. The admission refusal still
    // wins. Matching the request tells the door whether to record it.
    if (turned !== null && (caller.kind !== 'device' || operation.device !== true || !operation.request_id)) {
      return refuseAdmission(turned, who);
    }
    // A device's call lands only with its standing checked in the landing,
    // so a device let in with nothing to check it by is let no further.
    if (turned === null && caller.kind === 'device' && standing === undefined) {
      throw new Error('A capture device was let in with no standing to check its landing by.');
    }

    const check = checkInput(operation, input);
    if (!check.ok) {
      return turned === null
        ? refuse(land, operation, who, at, refusal('invalid_input', `For \`${name}\`, ${check.about}.`))
        : refuseAdmission(turned, who);
    }
    const requestId = operation.request_id ? String(check.input[REQUEST_ID_FIELD]) : null;
    // A slash cannot occur in a caller-supplied request ID. The person and
    // agents keep their existing keys, including those already in the store.
    const requestKey = requestId !== null && caller.kind === 'device' ? `device:${caller.id}/${requestId}` : requestId;
    // The fallback may write seen only after a lookup establishes that a
    // device request has no matching reply. Once matched, the replay owns
    // the note across all retries, including a failed lookup or refresh.
    let replay: { seen: readonly Write[]; matched: boolean } | undefined;
    const stageReplay = () => {
      if (caller.kind === 'device' && requestKey !== null) {
        replay ??= { seen: takeSeen(), matched: false };
      }
    };
    stageReplay();
    const fingerprint = requestKey === null ? null : await fingerprintOf(name, who, check.input);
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
      return (await readKept())?.fingerprint === fingerprint ? { answer: turned.answer } : refuseAdmission(turned, who);
    }
    // This run's own name, made here and nowhere kept. The work is handed the
    // same one when it is run again below, and no other call ever has it.
    const run = crypto.randomUUID();

    // The caller the work is given. It is the caller as identified, until a
    // device's landing clashes and the device is read again.
    let reader = caller;
    // A device is handed a result of a marked operation only out of a landing
    // that begins with the check of its standing as it is at that moment:
    // the device still there, still on, its token still the one this request
    // came with, and the door the operation comes through still on. That
    // holds for a result with rows to write, for one with nothing to write,
    // and for a kept answer given again.
    const standingNow = (): Write[] => (reader.kind === 'device' ? [standing!.holds(doorOf(operation))] : []);
    // After a device's landing clashed, the clash may be its own standing.
    // The device is read again and the first reading is never used again. The
    // refusal is what a new call would get now, or nothing when a new call
    // would be let in, and then the pass is made again.
    const readAgain = async (): Promise<Ran | null> => {
      if (reader.kind !== 'device') {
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
      // A concurrent add may have kept this exact reply before the device
      // lost standing, even if the first pass did not find it.
      if (replay?.matched || (await readKept())?.fingerprint === fingerprint) {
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
          if (kept.fingerprint !== fingerprint) {
            return refuse(land, operation, who, at, refusal('request_id_reused'));
          }
          // The repeat: the same answer. The change is not made again and no
          // line is written for it. A permitted repeat still notes that
          // the caller was seen. A device gets its reply only while its
          // standing and any part-specific guard hold.
          if (reader.kind !== 'device') {
            return { answer: JSON.parse(kept.answer) as Answer };
          }
          const checked = await keptChecks?.[name]?.({ caller: reader, input: check.input, now: at, run });
          const guard = checked === undefined ? [] : [checked.guard];
          const checks = [...standingNow(), ...guard];
          const denied = checked?.refusal;
          const answer = denied ?? (JSON.parse(kept.answer) as Answer);
          if ((await store.land(denied === undefined ? [...checks, ...replay!.seen] : checks)) === 'landed') {
            return { answer };
          }
          const turned = await readAgain();
          if (turned !== null) {
            return turned;
          }
          continue;
        }
      }

      const outcome = await work[name]!({ caller: reader, input: check.input, now: at, run });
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
      const writes: Write[] = [
        ...(outcome.writes ?? []),
        ...record(operation, outcome.as ?? who, at, answer.result, outcome.on),
      ];
      // A result the operation says is not kept leaves its line and no kept
      // answer, as `unavailable` leaves none, so the same request ID sent
      // again runs afresh.
      if (requestKey !== null && fingerprint !== null && !(operation.not_kept ?? []).includes(answer.result)) {
        const kept: Answer = { ...answer };
        for (const field of operation.shown_once ?? []) {
          delete kept[field];
        }
        writes.push({
          sql: 'INSERT INTO operations_requests (request_id, fingerprint, answer, kept_at) VALUES (?, ?, ?, ?)',
          values: [requestKey, fingerprint, JSON.stringify(kept), at.toISOString()],
        });
      }
      // The check is the landing's first write, so nothing of the work lands
      // without it: not a row of the work, the line of the accepted call or
      // its kept answer. A device's result with nothing to write still goes
      // through a landing, which is then the check alone.
      if ((await land([...standingNow(), ...writes], outcome.finalCheck)) === 'landed') {
        return outcome.session === undefined ? { answer } : { answer, session: outcome.session };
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
    const unavailable = refusal('unavailable');
    return replay?.matched ? { answer: unavailable } : refuse(land, operation, who, at, unavailable);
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
