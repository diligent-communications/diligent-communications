import { isLineNumber, LINE_NUMBER_LIMIT } from '../../../contracts/line.ts';
import type { LineFreshness } from '../../../contracts/line.ts';
import type { InputField, Operation, Outcome, Work } from '../../../contracts/operation.ts';
import { isUtcTime } from '../../../contracts/record-fields.ts';
import { isId, whoOf } from '../../../contracts/who.ts';
import type { Who } from '../../../contracts/who.ts';
import type { Access } from '../../access/src/access.ts';
import type { CaptureHealthDevice } from '../../access/src/capture.ts';
import type { Store } from '../../store/src/store.ts';
import { captureLines } from './lines.ts';
import { TEXT_KEEP_DAYS } from './text-add.ts';

const BATTERY = ['unrestricted', 'optimized', 'restricted'] as const;
const STANDBY = ['active', 'working_set', 'frequent', 'rare', 'restricted', 'exempted', 'never'] as const;
// Provisional until the phone hardening slice measures real check-in gaps.
const SILENT_MS = 3 * 60 * 60_000;
const DATABASE_NOW = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";

export const captureHealthSteps = [
  `CREATE TABLE sources_capture_health (
    line TEXT PRIMARY KEY REFERENCES sources_lines(id),
    received_at TEXT NOT NULL,
    reported_by TEXT NOT NULL,
    completed_at TEXT,
    completed_by TEXT,
    app_version TEXT NOT NULL CHECK (length(app_version) BETWEEN 1 AND 60),
    queue INTEGER NOT NULL CHECK (queue >= 0),
    oldest_unsent_at TEXT,
    newest_text_at TEXT,
    newest_call_at TEXT,
    sms_permission INTEGER CHECK (sms_permission IN (0, 1)),
    call_log_permission INTEGER CHECK (call_log_permission IN (0, 1)),
    battery TEXT CHECK (battery IN ('unrestricted', 'optimized', 'restricted')),
    standby TEXT CHECK (standby IN ('active', 'working_set', 'frequent', 'rare', 'restricted', 'exempted', 'never')),
    repaired INTEGER NOT NULL CHECK (repaired >= 0),
    CHECK ((completed_at IS NULL) = (completed_by IS NULL)),
    CHECK ((queue = 0) = (oldest_unsent_at IS NULL))
  ) STRICT`,
  "CREATE INDEX sources_latest_text ON sources_messages (account, happened_at DESC) WHERE kind = 'text'",
  "CREATE INDEX sources_latest_call ON sources_messages (account, happened_at DESC) WHERE kind = 'call'",
] as const;

const times = ['oldest_unsent_at', 'newest_text_at', 'newest_call_at'] as const;
const timeInput = (meaning: string): InputField => ({ kind: 'text', meaning, required: false, max: 24 });

export const captureHealthOperations: readonly Operation[] = [
  {
    name: 'capture_report',
    part: 'sources',
    meaning: 'Check in on a capture line, even when it has nothing to send.',
    level: 'you',
    device: true,
    door: 'none',
    changes: false,
    bookkeeping: true,
    request_id: false,
    input: {
      device: { kind: 'text', meaning: 'The target device ID. Required for the person and omitted by a capture device.', required: false, max: 64 },
      number: { kind: 'text', meaning: 'The display number of the line. Only its paired phone may give it.', required: false, max: LINE_NUMBER_LIMIT },
      app_version: { kind: 'text', meaning: 'The capture app version.', required: true, max: 60 },
      queue: { kind: 'count', meaning: 'The number of items still to send.', required: true, min: 0, max: Number.MAX_SAFE_INTEGER },
      oldest_unsent_at: timeInput('When the oldest item still to send happened, in UTC. Required for a non-empty queue.'),
      newest_text_at: timeInput('When the newest text the device knows happened, in UTC.'),
      newest_call_at: timeInput('When the newest call the device knows happened, in UTC.'),
      sms_permission: { kind: 'yes_no', meaning: 'Whether the phone can read SMS.', required: false },
      call_log_permission: { kind: 'yes_no', meaning: 'Whether the phone can read the call log.', required: false },
      battery: { kind: 'choice', meaning: 'The phone’s battery setting.', required: false, choices: BATTERY },
      standby: { kind: 'choice', meaning: 'The phone’s Android standby bucket.', required: false, choices: STANDBY },
      repaired: { kind: 'count', meaning: 'The number of missed items the device recovered.', required: true, min: 0, max: Number.MAX_SAFE_INTEGER },
    },
    results: { noted: 'The check-in was noted.', unknown_device: 'There is no capture device and line for that ID.' },
    refusals: ['unknown_device'],
  },
  {
    name: 'capture_status',
    part: 'sources',
    meaning: 'Read check-in, queue and message freshness for each capture line.',
    level: 'read',
    changes: false,
    request_id: false,
    input: {},
    results: { status: 'The capture status of this install’s lines.' },
  },
];

type FreshnessRow = {
  line: string;
  received_at: string | null;
  reported_by: Who | null;
  completed_at: string | null;
  completed_by: Who | null;
  queue: number | null;
};

type StatusRow = FreshnessRow & {
  device: string;
  app_version: string | null;
  oldest_unsent_at: string | null;
  newest_text_at: string | null;
  newest_call_at: string | null;
  sms_permission: number | null;
  call_log_permission: number | null;
  battery: (typeof BATTERY)[number] | null;
  standby: (typeof STANDBY)[number] | null;
  repaired: number | null;
  stored_text_at: string | null;
  stored_call_at: string | null;
};

function freshness(row: FreshnessRow): LineFreshness {
  return {
    last_check_in: row.completed_at === null ? null : { at: row.completed_at, by: row.completed_by! },
    last_try: row.received_at === null ? null : { at: row.received_at, by: row.reported_by!, result: 'noted', complete: row.queue === 0 },
  };
}

const LINE_REPORT = 'FROM sources_lines AS l LEFT JOIN sources_capture_health AS h ON h.line = l.id';

// The lightweight projection for sort_status also includes lines with no report.
export async function captureFreshness(store: Store): Promise<(LineFreshness & { line: string })[]> {
  const rows = await store.rows<FreshnessRow>(
    `SELECT l.id AS line, h.received_at, h.reported_by, h.completed_at, h.completed_by, h.queue ${LINE_REPORT} ORDER BY l.id`,
  );
  return rows.map((row) => ({ line: row.line, ...freshness(row) }));
}

type State = 'off' | 'never_paired' | 'silent' | 'no_permission' | 'held_back' | 'behind' | 'fresh';

function state(device: CaptureHealthDevice | undefined, row: StatusRow, now: Date): State {
  if (device === undefined || !device.on) return 'off';
  if (!device.paired) return 'never_paired';
  const { texts, calls } = device.doors;
  if (!texts && !calls) return 'off';
  if (row.received_at === null || now.getTime() - Date.parse(row.received_at) >= SILENT_MS) return 'silent';
  if (device.kind === 'phone') {
    if ((texts && row.sms_permission !== 1) || (calls && row.call_log_permission !== 1)) return 'no_permission';
    if (row.battery === 'optimized' || row.battery === 'restricted' || row.standby === 'restricted') return 'held_back';
  }
  return row.queue === 0 ? 'fresh' : 'behind';
}

const invalid = (description: string): Outcome => ({ answer: { result: 'invalid_input', description } });
const unknown: Outcome = { answer: { result: 'unknown_device', description: 'There is no capture device and line for that ID.' } };
const permission = (value: unknown) => value === undefined ? null : Number(value);

export function captureHealthWork(store: Store, access: Access['captureHealth']): Readonly<Record<string, Work>> {
  const lines = captureLines(store);
  return {
    async capture_report({ caller, input, now }) {
      if (caller.kind !== 'you' && caller.kind !== 'device') {
        return { answer: { result: 'not_allowed', description: 'A check-in needs a capture device or the person.' } };
      }
      if (caller.kind === 'device' ? input.device !== undefined : !isId(input.device)) {
        return invalid('Only the person supplies a device ID, and must give one.');
      }
      const id = caller.kind === 'device' ? caller.id : String(input.device);
      const target = await access.target(id);
      if (target === undefined) return unknown;
      const { device, guard } = target;
      if (!device.on) return { answer: { result: 'switched_off', description: 'This capture device is switched off.' } };
      if (input.number !== undefined && (caller.kind !== 'device' || device.kind !== 'phone' || !isLineNumber(input.number))) {
        return invalid('Only the bound phone may report its display number.');
      }
      if (device.kind !== 'phone' && [input.sms_permission, input.call_log_permission, input.battery, input.standby].some((value) => value !== undefined)) {
        return invalid('Only a phone check-in carries Android settings.');
      }
      if ((input.queue === 0) !== (input.oldest_unsent_at === undefined)) {
        return invalid('Give the oldest unsent time exactly when there is something left to send.');
      }
      for (const key of times) {
        if (input[key] !== undefined && !isUtcTime(input[key])) return invalid(`The ${key} field must be a UTC time.`);
      }
      const at = (key: (typeof times)[number]) => typeof input[key] === 'string' ? new Date(input[key]).toISOString() : null;
      const line = await lines.find(id);
      if (line === undefined) return unknown;
      const who = whoOf(caller)!;
      return {
        // The reply gives the request clock. Freshness is timed by the
        // database when the guarded observation actually lands.
        answer: { result: 'noted', description: 'The check-in was noted.', now: now.toISOString(), kept_days: TEXT_KEEP_DAYS, doors: device.doors },
        writes: [
          ...(caller.kind === 'you' ? [access.sessionHolds(caller.session)] : []),
          guard,
          lines.holds(id, line),
          {
            sql: `INSERT INTO sources_capture_health (
              line, received_at, reported_by, completed_at, completed_by, app_version, queue, oldest_unsent_at,
              newest_text_at, newest_call_at, sms_permission, call_log_permission, battery, standby, repaired
            ) VALUES (?1, ${DATABASE_NOW}, ?2, CASE WHEN ?4 = 0 THEN ${DATABASE_NOW} END, CASE WHEN ?4 = 0 THEN ?2 END,
              ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
            ON CONFLICT (line) DO UPDATE SET received_at = excluded.received_at, reported_by = excluded.reported_by,
              completed_at = COALESCE(excluded.completed_at, sources_capture_health.completed_at),
              completed_by = COALESCE(excluded.completed_by, sources_capture_health.completed_by),
              app_version = excluded.app_version, queue = excluded.queue, oldest_unsent_at = excluded.oldest_unsent_at,
              newest_text_at = excluded.newest_text_at, newest_call_at = excluded.newest_call_at, sms_permission = excluded.sms_permission,
              call_log_permission = excluded.call_log_permission, battery = excluded.battery, standby = excluded.standby, repaired = excluded.repaired`,
            values: [
              line, who, String(input.app_version), Number(input.queue), at('oldest_unsent_at'), at('newest_text_at'), at('newest_call_at'),
              permission(input.sms_permission), permission(input.call_log_permission), (input.battery as string | undefined) ?? null,
              (input.standby as string | undefined) ?? null, Number(input.repaired),
            ],
          },
          ...(typeof input.number !== 'string' ? [] : [{ sql: 'UPDATE sources_lines SET number = ? WHERE id = ?', values: [input.number, line] }]),
        ],
      };
    },

    async capture_status({ caller, now }) {
      const devices = new Map((await access.list()).map((device) => [device.id, device]));
      const stored = await store.rows<StatusRow>(
        `SELECT l.id AS line, l.device, h.received_at, h.reported_by, h.completed_at, h.completed_by, h.app_version, h.queue,
          h.oldest_unsent_at, h.newest_text_at, h.newest_call_at, h.sms_permission, h.call_log_permission, h.battery, h.standby, h.repaired,
          (SELECT happened_at FROM sources_messages WHERE account = l.id AND kind = 'text' ORDER BY happened_at DESC LIMIT 1) AS stored_text_at,
          (SELECT happened_at FROM sources_messages WHERE account = l.id AND kind = 'call' ORDER BY happened_at DESC LIMIT 1) AS stored_call_at
        ${LINE_REPORT} ORDER BY l.id`,
      );
      const lines = stored.map((row) => {
        const device = devices.get(row.device);
        return {
          line: row.line,
          ...freshness(row),
          state: state(device, row, now),
          feeds: { texts: device?.doors.texts === true, calls: device?.doors.calls === true },
          app_version: row.app_version,
          queue: row.queue,
          oldest_unsent_at: row.oldest_unsent_at,
          newest_text_at: row.newest_text_at,
          newest_call_at: row.newest_call_at,
          stored_text_at: row.stored_text_at,
          stored_call_at: row.stored_call_at,
          sms_permission: row.sms_permission === null ? null : row.sms_permission === 1,
          call_log_permission: row.call_log_permission === null ? null : row.call_log_permission === 1,
          battery: row.battery,
          standby: row.standby,
          repaired: row.repaired,
        };
      });
      const answer = { result: 'status', description: 'The capture status of this install’s lines.', lines };
      if (caller.kind !== 'you') return { answer };
      const [automatic_direct_voicemail] = await store.rows<{ accepted: number; transcript_completed: number }>(
        `SELECT count(automatic_direct_accepted_at) AS accepted,
          count(automatic_direct_transcript_at) AS transcript_completed FROM sources_calls`,
      );
      return { answer: { ...answer, automatic_direct_voicemail } };
    },
  };
}
