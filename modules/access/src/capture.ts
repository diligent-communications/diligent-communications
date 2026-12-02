import { doorsWhenMade } from '../../../contracts/capture-device.ts';
import type { CaptureDevice, CaptureKind } from '../../../contracts/capture-device.ts';
import type { Outcome, Work, Write } from '../../../contracts/operation.ts';
import { OPEN_DOORS } from '../../../contracts/who.ts';
import type { Caller } from '../../../contracts/who.ts';
import { stillTrue } from '../../store/src/store.ts';
import type { Store } from '../../store/src/store.ts';
import { DEVICE_SEEN_EVERY_SECONDS, PAIRING_MINUTES } from './limits.ts';
import { DEVICE_PREFIX, PAIRING_PREFIX, fingerprint, newId, newSignIn } from './secrets.ts';

// A capture device's token and its pairing code are each kept only as a
// fingerprint, each in its own column and nowhere else. A device has no
// column for the fourth door, `people_out`, so it has nowhere to be on. A
// device that has not finished pairing has no fingerprint yet.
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

// The capture device a token is the sign-in of, or nothing. `seen` notes the
// device was seen. The first note also uses the device's pairing code up, so
// the code cannot make another token after the device has called with this
// one. Both are written only while this token is still the device's own: a
// token that a later finish of the same code has stopped notes nothing.
export async function deviceOfToken(store: Store, token: string, now: Date): Promise<{ caller: Caller; seen: Write[] } | null> {
  if (!token.startsWith(DEVICE_PREFIX)) {
    return null;
  }
  const kept = await fingerprint(token);
  const row = (await store.rows<DeviceRow>(`SELECT ${DEVICE_COLUMNS} FROM access_devices WHERE fingerprint = ?`, kept))[0];
  if (row === undefined) {
    return null;
  }
  const device = deviceOf(row);
  const first = row.last_seen_at === null;
  const stale = first || row.last_seen_at! < new Date(now.getTime() - DEVICE_SEEN_EVERY_SECONDS * 1000).toISOString();
  return {
    caller: { kind: 'device', id: device.id, on: device.on, doors: device.doors },
    seen: [
      ...(first ? [{ sql: 'DELETE FROM access_pairings WHERE device = ?1 AND EXISTS (SELECT 1 FROM access_devices WHERE id = ?1 AND fingerprint = ?2)', values: [row.id, kept] }] : []),
      ...(stale ? [{ sql: 'UPDATE access_devices SET last_seen_at = ? WHERE id = ? AND fingerprint = ?', values: [now.toISOString(), row.id, kept] }] : []),
    ],
  };
}

const REFUSED: Outcome = {
  answer: { result: 'refused', description: 'That is not a pairing code of this install that can still be used.' },
};

// The work behind the five capture operations. Every write goes through the
// door, with the call's record.
export function captureWork(store: Store): Record<string, Work> {
  async function deviceRow(id: unknown): Promise<DeviceRow | undefined> {
    return (await store.rows<DeviceRow>(`SELECT ${DEVICE_COLUMNS} FROM access_devices WHERE id = ?`, String(id)))[0];
  }

  const unknown: Outcome = { answer: { result: 'unknown_device', description: 'No capture device has that ID.' } };

  return {
    async capture_pair_start({ input, now }) {
      const name = String(input.name);
      if ((await store.rows('SELECT 1 FROM access_devices WHERE name = ?', name)).length > 0) {
        return { answer: { result: 'name_taken', description: `Another capture device is already named "${name}".` } };
      }
      const kind = input.kind as CaptureKind;
      const device: CaptureDevice = { id: newId(), name, kind, on: true, doors: doorsWhenMade(kind), made_at: now.toISOString(), last_seen_at: null };
      const code = newSignIn(PAIRING_PREFIX);
      const expires_at = new Date(now.getTime() + PAIRING_MINUTES * 60_000).toISOString();
      return {
        answer: {
          result: 'pair_this',
          description: `The capture device "${name}" was made, a ${kind} with ${doorsInWords(device)}. Its pairing code is in this answer only the first time, and can be used until ${expires_at}.`,
          device,
          code,
          expires_at,
        },
        on: `device:${device.id}`,
        writes: [
          // A code that has run out is removed here, so the started pairings
          // never hold more than the codes that can still be used and the
          // ones that ran out since the last start.
          { sql: 'DELETE FROM access_pairings WHERE expires_at <= ?', values: [now.toISOString()] },
          {
            sql: 'INSERT INTO access_devices (id, name, kind, is_on, texts, calls, contacts_in, fingerprint, made_at, last_seen_at) VALUES (?, ?, ?, 1, ?, ?, ?, NULL, ?, NULL)',
            values: [device.id, name, kind, device.doors.texts ? 1 : 0, device.doors.calls ? 1 : 0, device.doors.contacts_in ? 1 : 0, device.made_at],
          },
          { sql: 'INSERT INTO access_pairings (device, fingerprint, expires_at) VALUES (?, ?, ?)', values: [device.id, await fingerprint(code), expires_at] },
        ],
      };
    },

    // A wrong code is not locked, as a wrong set-up code is not: its length
    // is its limit on guessing. One description covers every refusal, so an
    // answer never says whether a code was once good.
    async capture_pair_finish({ caller, input, now }) {
      const code = String(input.code);
      if (!code.startsWith(PAIRING_PREFIX)) {
        return REFUSED;
      }
      const kept = await fingerprint(code);
      const pairing = (
        await store.rows<{ device: string; expires_at: string; last_seen_at: string | null }>(
          'SELECT access_pairings.device, access_pairings.expires_at, access_devices.last_seen_at FROM access_pairings JOIN access_devices ON access_devices.id = access_pairings.device WHERE access_pairings.fingerprint = ?',
          kept,
        )
      )[0];
      if (pairing === undefined || pairing.expires_at <= now.toISOString() || pairing.last_seen_at !== null) {
        return REFUSED;
      }
      const token = newSignIn(DEVICE_PREFIX);
      return {
        answer: {
          result: 'paired',
          description: "The pairing code was right. The capture device's token is in this answer and in no other.",
          device: pairing.device,
          token,
        },
        on: `device:${pairing.device}`,
        // The code proved the caller is to be that device. The person's own
        // call, from a session, stays the person's.
        ...(caller.kind === 'you' ? {} : { as: `device:${pairing.device}` as const }),
        writes: [
          // Nothing is written if the device called with an earlier token of
          // this code, or was removed, while this was being done.
          stillTrue('SELECT 1 FROM access_pairings JOIN access_devices ON access_devices.id = access_pairings.device WHERE access_pairings.fingerprint = ? AND access_devices.last_seen_at IS NULL', [kept]),
          // The device has one token. A token an earlier finish of this code
          // made stops here.
          { sql: 'UPDATE access_devices SET fingerprint = ? WHERE id = ?', values: [await fingerprint(token), pairing.device] },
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
