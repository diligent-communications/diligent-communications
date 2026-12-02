import { hasFields, isRecord, isUtcTime } from './record-fields.ts';
import { isDoors, isId } from './who.ts';
import type { Doors } from './who.ts';

// What a capture device is: the phone app, or a feeder, a small program such
// as one for a call service the person already has.
export const CAPTURE_KINDS = ['phone', 'feeder'] as const;
export type CaptureKind = (typeof CAPTURE_KINDS)[number];

export function isCaptureKind(value: unknown): value is CaptureKind {
  return CAPTURE_KINDS.some((kind) => kind === value);
}

// A device's name is this many characters, on one line. The upper limit is a
// proposal.
export const CAPTURE_NAME_LENGTH = { min: 1, max: 60 } as const;

// A capture device, as `capture_list` shows it. It never holds the token or
// the pairing code.
export type CaptureDevice = {
  id: string;
  name: string;
  kind: CaptureKind;
  on: boolean;
  doors: Doors;
  made_at: string;
  last_seen_at: string | null;
};

export const CAPTURE_DEVICE_FIELDS = ['id', 'name', 'kind', 'on', 'doors', 'made_at', 'last_seen_at'] as const;

// The doors a device is made with: a phone with the three it may bring
// things in through, a feeder with calls only. `people_out` is never on.
export function doorsWhenMade(kind: CaptureKind): Doors {
  return kind === 'phone'
    ? { texts: true, calls: true, contacts_in: true, people_out: false }
    : { texts: false, calls: true, contacts_in: false, people_out: false };
}

function isName(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.isWellFormed() &&
    value.length >= CAPTURE_NAME_LENGTH.min &&
    value.length <= CAPTURE_NAME_LENGTH.max &&
    value === value.trim() &&
    !/[\u0000-\u001f\u007f]/.test(value)
  );
}

export function isCaptureDevice(value: unknown): value is CaptureDevice {
  return (
    isRecord(value) &&
    hasFields(value, CAPTURE_DEVICE_FIELDS) &&
    isId(value.id) &&
    isName(value.name) &&
    isCaptureKind(value.kind) &&
    typeof value.on === 'boolean' &&
    isDoors(value.doors) &&
    isUtcTime(value.made_at) &&
    (value.last_seen_at === null || isUtcTime(value.last_seen_at))
  );
}
