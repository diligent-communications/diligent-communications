import { doorsWhenMade } from '../../../contracts/capture-device.ts';
import type { CaptureDevice, CaptureKind } from '../../../contracts/capture-device.ts';
import type { Outcome, Standing, Work, Write } from '../../../contracts/operation.ts';
import { OPEN_DOORS } from '../../../contracts/who.ts';
import type { Caller } from '../../../contracts/who.ts';
import { stillTrue } from '../../store/src/store.ts';
import type { Store } from '../../store/src/store.ts';
import { DEVICE_SEEN_EVERY_SECONDS, PAIRING_MINUTES } from './limits.ts';
import { DEVICE_PREFIX, PAIRING_PREFIX, fingerprint, newId, newSignIn } from './secrets.ts';

// A capture device's token and its pairing code are each kept only as a
// fingerprint, each in its own column and nowhere else. A device has no
// column for the fourth door, `people_out`, so it has nowhere to be on. A
// device that has not finished pairing has no fingerprint yet. A device has
// at most one pending code, and a code's row is removed when it is used.
export const captureSteps: readonly string[] = [
  'CREATE TABLE access_devices (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE, kind TEXT NOT NULL, is_on INTEGER NOT NULL, texts INTEGER NOT NULL, calls INTEGER NOT NULL, contacts_in INTEGER NOT NULL, fingerprint TEXT UNIQUE, made_at TEXT NOT NULL, last_seen_at TEXT) STRICT',
  'CREATE TABLE access_pairings (device TEXT PRIMARY KEY, fingerprint TEXT NOT NULL UNIQUE, expires_at TEXT NOT NULL) STRICT',
];

type DeviceRow = { id: string; name: string; kind: CaptureKind; is_on: number; texts: number; calls: number; contacts_in: number; made_at: string; last_seen_at: string | null };

const DEVICE_COLUMNS = 'id, name, kind, is_on, texts, calls, contacts_in, made_at, last_seen_at';

function deviceOf(row: DeviceRow): CaptureDevice {
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    on: row.is_on === 1,
    doors: { texts: row.texts === 1, calls: row.calls === 1, contacts_in: row.contacts_in === 1, people_out: false },
    made_at: row.made_at,
    last_seen_at: row.last_seen_at,
  };
}

// Which of a device's doors are on, in words.
function doorsInWords(device: CaptureDevice): string {
  const on = OPEN_DOORS.filter((door) => device.doors[door]);
  return on.length === 0 ? 'no door on' : `${on.length === 1 ? 'the door' : 'the doors'} ${on.join(', ')} on`;
}

function callerOf(row: DeviceRow): Caller {
  const device = deviceOf(row);
  return { kind: 'device', id: device.id, on: device.on, doors: device.doors };
}

type HealthRow = Pick<DeviceRow, 'id' | 'kind' | 'is_on' | 'texts' | 'calls' | 'contacts_in'>;
const HEALTH_COLUMNS = 'id, kind, is_on, texts, calls, contacts_in';

function healthDevice(row: HealthRow, paired: boolean) {
  return {
    id: row.id,
    kind: row.kind,
    paired,
    on: row.is_on === 1,
    doors: { texts: row.texts === 1, calls: row.calls === 1, contacts_in: row.contacts_in === 1, people_out: false as const },
  };
}

export type CaptureHealthDevice = ReturnType<typeof healthDevice>;

// Supply Sources with current device state without giving it credentials.
// The report's landing must still match the device and the doors in its reply.
export function captureHealthAccess(store: Store) {
  return {
    async list(): Promise<CaptureHealthDevice[]> {
      const rows = await store.rows<HealthRow & { paired: number }>(
        `SELECT ${HEALTH_COLUMNS}, fingerprint IS NOT NULL AS paired FROM access_devices`,
      );
      return rows.map((row) => healthDevice(row, row.paired === 1));
    },
    async target(id: string): Promise<{ device: CaptureHealthDevice; guard: Write } | undefined> {
      const [row] = await store.rows<HealthRow & { fingerprint: string | null }>(
        `SELECT ${HEALTH_COLUMNS}, fingerprint FROM access_devices WHERE id = ?`, id,
      );
      if (row === undefined) {
        return undefined;
      }
      return {
        device: healthDevice(row, row.fingerprint !== null),
        guard: stillTrue('SELECT 1 FROM access_devices WHERE id = ? AND is_on = 1 AND fingerprint IS ? AND texts = ? AND calls = ? AND contacts_in = ?', [
          row.id, row.fingerprint, row.texts, row.calls, row.contacts_in,
        ]),
      };
    },
  };
}

// The capture device a token is the sign-in of, or nothing. `seen` notes the
// device was seen, and is written only while this token is still the
// device's own. `standing` is how the door ties a landing to the device as it
// is when the landing lands, not as it was read here: the device still there,
// still on, this token still its token, and the door named still on.
export async function deviceOfToken(store: Store, token: string, now: Date): Promise<{ caller: Caller; seen: Write[]; standing: Standing; deviceKind: CaptureKind } | null> {
  if (!token.startsWith(DEVICE_PREFIX)) {
    return null;
  }
  const kept = await fingerprint(token);
  const read = async (): Promise<DeviceRow | undefined> => (await store.rows<DeviceRow>(`SELECT ${DEVICE_COLUMNS} FROM access_devices WHERE fingerprint = ?`, kept))[0];
  const row = await read();
  if (row === undefined) {
    return null;
  }
  const stale = row.last_seen_at === null || row.last_seen_at < new Date(now.getTime() - DEVICE_SEEN_EVERY_SECONDS * 1000).toISOString();
  return {
    caller: callerOf(row),
    deviceKind: row.kind,
    seen: stale ? [{ sql: 'UPDATE access_devices SET last_seen_at = ? WHERE id = ? AND fingerprint = ?', values: [now.toISOString(), row.id, kept] }] : [],
    standing: {
      holds(door) {
        // The door's name goes into the statement, so it is one of the three
        // and nothing else.
        if (door !== undefined && !OPEN_DOORS.some((one) => one === door)) {
          throw new TypeError('A capture device has no such door.');
        }
        return stillTrue(`SELECT 1 FROM access_devices WHERE id = ? AND fingerprint = ? AND is_on = 1${door === undefined ? '' : ` AND ${door} = 1`}`, [row.id, kept]);
      },
      async again() {
        const current = await read();
        return current === undefined ? { kind: 'nobody' } : callerOf(current);
      },
    },
  };
}

// The database's own clock, as a statement runs, written as a UTC time is
// written everywhere else here, so it can be compared with a stored time.
const DATABASE_NOW = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";

const REFUSED: Outcome = {
  answer: { result: 'refused', description: 'That is not a pairing code of this install that can still be used.' },
};

// The work behind the five capture operations. Every write goes through the
// door, with the call's record.
export type CaptureLines = {
  make(device: string, label: string): { id: string; write: Write };
  find(device: string): Promise<string | undefined>;
  holds(device: string, line: string): Write;
};

export function captureWork(store: Store, lines: CaptureLines): Record<string, Work> {
  async function deviceRow(id: unknown): Promise<DeviceRow | undefined> {
    return (await store.rows<DeviceRow>(`SELECT ${DEVICE_COLUMNS} FROM access_devices WHERE id = ?`, String(id)))[0];
  }

  const unknown: Outcome = { answer: { result: 'unknown_device', description: 'No capture device has that ID.' } };

  return {
    async capture_pair_start({ input, now }) {
      const code = newSignIn(PAIRING_PREFIX);
      const expires_at = new Date(now.getTime() + PAIRING_MINUTES * 60_000).toISOString();
      // A code that has run out is removed here, so the started pairings
      // never hold more than the codes that can still be used and the ones
      // that ran out since the last start.
      const runOut: Write = { sql: 'DELETE FROM access_pairings WHERE expires_at <= ?', values: [now.toISOString()] };

      // Pairing again, for a device there already is. It is the person's way
      // back from a lost token: a new code for the same device. The device's
      // token goes on working until that code is finished.
      if (input.device !== undefined) {
        if (input.name !== undefined || input.kind !== undefined) {
          return {
            answer: { result: 'invalid_input', description: 'The input is not what this operation takes. For `capture_pair_start`, give `name` and `kind` for a new device, or `device` alone for one there is.' },
          };
        }
        const row = await deviceRow(input.device);
        if (row === undefined) {
          return unknown;
        }
        if (row.is_on !== 1) {
          return { answer: { result: 'device_off', description: `The capture device "${row.name}" is switched off, and a device that is off is not paired.` } };
        }
        const existing = await lines.find(row.id);
        const line = existing === undefined ? lines.make(row.id, row.name) : { id: existing, write: lines.holds(row.id, existing) };
        return {
          answer: {
            result: 'pair_this',
            description: `A new pairing code was made for the capture device "${row.name}". It is in this answer only the first time, and can be used until ${expires_at}. The token the device has goes on working until this code is used.`,
            device: deviceOf(row),
            line: line.id,
            code,
            expires_at,
          },
          on: `device:${row.id}`,
          writes: [
            // No code is made for a device that was switched off or removed
            // since it was read.
            stillTrue('SELECT 1 FROM access_devices WHERE id = ? AND is_on = 1', [row.id]),
            line.write,
            runOut,
            // A device has one pending code. An earlier one stops here.
            { sql: 'DELETE FROM access_pairings WHERE device = ?', values: [row.id] },
            { sql: 'INSERT INTO access_pairings (device, fingerprint, expires_at) VALUES (?, ?, ?)', values: [row.id, await fingerprint(code), expires_at] },
          ],
        };
      }

      if (input.name === undefined || input.kind === undefined) {
        return {
          answer: { result: 'invalid_input', description: 'The input is not what this operation takes. For `capture_pair_start`, give `name` and `kind` for a new device, or `device` alone for one there is.' },
        };
      }
      const name = String(input.name);
      if ((await store.rows('SELECT 1 FROM access_devices WHERE name = ?', name)).length > 0) {
        return { answer: { result: 'name_taken', description: `Another capture device is already named "${name}".` } };
      }
      const kind = input.kind as CaptureKind;
      const device: CaptureDevice = { id: newId(), name, kind, on: true, doors: doorsWhenMade(kind), made_at: now.toISOString(), last_seen_at: null };
      const line = lines.make(device.id, name);
      return {
        answer: {
          result: 'pair_this',
          description: `The capture device "${name}" was made, a ${kind} with ${doorsInWords(device)}. Its pairing code is in this answer only the first time, and can be used until ${expires_at}.`,
          device,
          line: line.id,
          code,
          expires_at,
        },
        on: `device:${device.id}`,
        writes: [
          runOut,
          {
            sql: 'INSERT INTO access_devices (id, name, kind, is_on, texts, calls, contacts_in, fingerprint, made_at, last_seen_at) VALUES (?, ?, ?, 1, ?, ?, ?, NULL, ?, NULL)',
            values: [device.id, name, kind, device.doors.texts ? 1 : 0, device.doors.calls ? 1 : 0, device.doors.contacts_in ? 1 : 0, device.made_at],
          },
          { sql: 'INSERT INTO access_pairings (device, fingerprint, expires_at) VALUES (?, ?, ?)', values: [device.id, await fingerprint(code), expires_at] },
          line.write,
        ],
      };
    },

    // A code is used once: the landing that gives the device its token
    // removes the code, so a second finish of it finds none and is refused as
    // a wrong code is. A wrong code is not locked, as a wrong set-up code is
    // not: its length is its limit on guessing. One description covers every
    // refusal, so an answer never says whether a code was once good.
    async capture_pair_finish({ caller, input, now }) {
      const code = String(input.code);
      if (!code.startsWith(PAIRING_PREFIX)) {
        return REFUSED;
      }
      const kept = await fingerprint(code);
      const pairing = (
        await store.rows<{ device: string; expires_at: string; is_on: number; run_out: number }>(
          `SELECT access_pairings.device, access_pairings.expires_at, access_devices.is_on, access_pairings.expires_at <= ${DATABASE_NOW} AS run_out FROM access_pairings JOIN access_devices ON access_devices.id = access_pairings.device WHERE access_pairings.fingerprint = ?`,
          kept,
        )
      )[0];
      // A code that has run out is refused: by the time this finish arrived,
      // and by the database's own clock as this is read, which is the clock
      // the landing below is held to. So a finish run again after its landing
      // found the code run out is refused here, in the words of a wrong code.
      // A device that is switched off is not paired.
      if (pairing === undefined || pairing.expires_at <= now.toISOString() || pairing.run_out === 1 || pairing.is_on !== 1) {
        return REFUSED;
      }
      const line = await lines.find(pairing.device);
      if (line === undefined) {
        return REFUSED;
      }
      const token = newSignIn(DEVICE_PREFIX);
      return {
        answer: {
          result: 'paired',
          description: "The pairing code was right. The capture device's token is in this answer and in no other.",
          device: pairing.device,
          line,
          token,
        },
        on: `device:${pairing.device}`,
        // The code proved the caller is to be that device. The person's own
        // call, from a session, stays the person's.
        ...(caller.kind === 'you' ? {} : { as: `device:${pairing.device}` as const }),
        writes: [
          // Nothing is written if, while this was being done, the code was
          // used by another finish or ended, its device was switched off or
          // removed, or the code ran out. That last is judged by the
          // landing's own clock, the database's as this lands, and not by
          // when the finish arrived: a finish in flight when the ten minutes
          // end gives no token.
          stillTrue(
            `SELECT 1 FROM access_pairings JOIN access_devices ON access_devices.id = access_pairings.device WHERE access_pairings.fingerprint = ? AND access_devices.is_on = 1 AND access_pairings.expires_at > ${DATABASE_NOW}`,
            [kept],
          ),
          lines.holds(pairing.device, line),
          // The device has one token. The one it had, if it had one, stops in
          // the landing that gives it this one.
          { sql: 'UPDATE access_devices SET fingerprint = ? WHERE id = ?', values: [await fingerprint(token), pairing.device] },
          // And the code is used up in that same landing.
          { sql: 'DELETE FROM access_pairings WHERE fingerprint = ?', values: [kept] },
        ],
      };
    },

    async capture_list() {
      const rows = await store.rows<DeviceRow>(`SELECT ${DEVICE_COLUMNS} FROM access_devices ORDER BY made_at, id`);
      return {
        answer: {
          result: 'listed',
          description: rows.length === 1 ? 'This install has 1 capture device.' : `This install has ${rows.length} capture devices.`,
          devices: rows.map(deviceOf),
        },
      };
    },

    async capture_set({ input }) {
      const given = OPEN_DOORS.filter((door) => input[door] !== undefined);
      if (input.on === undefined && input.name === undefined && given.length === 0) {
        return {
          answer: { result: 'invalid_input', description: 'The input is not what this operation takes. For `capture_set`, give `on`, `name` or a door.' },
        };
      }
      const row = await deviceRow(input.device);
      if (row === undefined) {
        return unknown;
      }
      const was = deviceOf(row);
      const name = input.name === undefined ? was.name : String(input.name);
      if (input.name !== undefined && (await store.rows('SELECT 1 FROM access_devices WHERE name = ? AND id <> ?', name, row.id)).length > 0) {
        return { answer: { result: 'name_taken', description: `Another capture device is already named "${name}".` } };
      }
      const device: CaptureDevice = {
        ...was,
        name,
        on: input.on === undefined ? was.on : input.on === true,
        doors: {
          texts: input.texts === undefined ? was.doors.texts : input.texts === true,
          calls: input.calls === undefined ? was.doors.calls : input.calls === true,
          contacts_in: input.contacts_in === undefined ? was.doors.contacts_in : input.contacts_in === true,
          people_out: false,
        },
      };
      return {
        answer: {
          result: 'changed',
          description: `The capture device "${device.name}" is now switched ${device.on ? 'on' : 'off'}, with ${doorsInWords(device)}.`,
          device,
        },
        on: `device:${device.id}`,
        writes: [
          // The answer says how the device is now, so nothing is written if
          // it was changed since it was read.
          stillTrue('SELECT 1 FROM access_devices WHERE id = ? AND name = ? COLLATE BINARY AND is_on = ? AND texts = ? AND calls = ? AND contacts_in = ?', [
            row.id,
            row.name,
            row.is_on,
            row.texts,
            row.calls,
            row.contacts_in,
          ]),
          // Only the fields given are written.
          ...(input.name === undefined ? [] : [{ sql: 'UPDATE access_devices SET name = ? WHERE id = ?', values: [device.name, device.id] }]),
          ...(input.on === undefined ? [] : [{ sql: 'UPDATE access_devices SET is_on = ? WHERE id = ?', values: [device.on ? 1 : 0, device.id] }]),
          // Switching a device off ends a pairing that is pending for it.
          // Switching it on again does not bring that code back.
          ...(input.on === false ? [{ sql: 'DELETE FROM access_pairings WHERE device = ?', values: [device.id] }] : []),
          ...given.map((door) => ({ sql: `UPDATE access_devices SET ${door} = ? WHERE id = ?`, values: [device.doors[door] ? 1 : 0, device.id] })),
        ],
      };
    },

    async capture_remove({ input }) {
      const row = await deviceRow(input.device);
      if (row === undefined) {
        return unknown;
      }
      return {
        answer: { result: 'removed', description: `The capture device "${row.name}" was removed. Its token is no sign-in any more.` },
        on: `device:${row.id}`,
        writes: [
          { sql: 'DELETE FROM access_pairings WHERE device = ?', values: [row.id] },
          { sql: 'DELETE FROM access_devices WHERE id = ?', values: [row.id] },
        ],
      };
    },
  };
}
