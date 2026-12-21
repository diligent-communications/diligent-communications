import { isLane } from '../../../contracts/matter.ts';
import type { Work, Write } from '../../../contracts/operation.ts';
import { HANDOVER_LEVELS, isHandoverLevel } from '../../../contracts/source-message.ts';
import type { HandoverLevel } from '../../../contracts/source-message.ts';
import { stillTrue } from './store.ts';
import type { Store } from './store.ts';

// The settings this install keeps. Each has the value it holds until the
// person changes it. `mail_look_back_days` is how far back a newly connected
// mailbox is looked at, in days. `mail_check_minutes` is how often the
// schedule checks mail. `lanes` are the lanes the person picked, offered as
// suggestions: a lane outside them is still a lane.
export type Settings = { handover_level: HandoverLevel; mail_look_back_days: number; mail_check_minutes: number; lanes: string[]; mail_signature: string };

export const SETTING_DEFAULTS: Settings = { handover_level: 'full', mail_look_back_days: 14, mail_check_minutes: 15, lanes: [], mail_signature: '' };

export const SETTING_CHOICES = { handover_level: HANDOVER_LEVELS } as const;

// The bounds of the look back, in days, and the intervals the schedule can
// keep. The schedule wakes every five minutes, so an interval is a multiple of
// five that divides an hour.
export const LOOK_BACK_DAYS = { min: 1, max: 90 } as const;
export const CHECK_MINUTES = [5, 10, 15, 20, 30, 60] as const;

// The picked lanes: at most this many, each of at most this many
// characters, given as one text with a comma between lanes (proposals).
export const LANES = { most: 12, longest: 30, text: 400 } as const;
export const SIGNATURE_LIMIT = 2_000;

const NAMES = ['handover_level', 'mail_look_back_days', 'mail_check_minutes', 'lanes', 'mail_signature'] as const;
type Name = (typeof NAMES)[number];

// The lanes a text names: each lane between commas, its spaces at each end
// taken off, in lowercase, with a dash for each run of spaces inside it, as
// the screen writes a lane, once each, in the order given. Nothing between two
// commas is no lane, so an empty text is no lanes. Null when one is not a
// lane a matter can take, is too long, or there are too many.
export function lanesOf(text: unknown): string[] | null {
  if (typeof text !== 'string') {
    return null;
  }
  const lanes: string[] = [];
  for (const part of text.split(',')) {
    const lane = part.trim().toLowerCase().replace(/\s+/g, '-');
    if (lane === '') {
      continue;
    }
    if (lane.length > LANES.longest || !isLane(lane)) {
      return null;
    }
    if (!lanes.includes(lane)) {
      lanes.push(lane);
    }
  }
  return lanes.length > LANES.most ? null : lanes;
}

// The value a setting would take from what was given, or undefined when it is
// not one of the setting's.
function valueFrom(name: Name, given: unknown): Settings[Name] | undefined {
  if (name === 'mail_signature') {
    return typeof given === 'string' && given.isWellFormed() && given.length <= SIGNATURE_LIMIT && !/[\u0000-\u0008\u000b-\u001f\u007f]/.test(given) ? given : undefined;
  }
  if (name === 'handover_level') {
    return isHandoverLevel(given) ? given : undefined;
  }
  if (name === 'lanes') {
    return lanesOf(given) ?? undefined;
  }
  if (name === 'mail_look_back_days') {
    return Number.isInteger(given) && (given as number) >= LOOK_BACK_DAYS.min && (given as number) <= LOOK_BACK_DAYS.max ? (given as number) : undefined;
  }
  return CHECK_MINUTES.some((minutes) => minutes === given) ? (given as number) : undefined;
}

// A setting's value as it is stored, as text: the picked lanes as a JSON list.
function stored(value: Settings[Name]): string {
  return Array.isArray(value) ? JSON.stringify(value) : String(value);
}

// The picked lanes a stored row holds, or null when it is not a list of lanes
// the setting can take.
function storedLanes(value: string): string[] | null {
  let list: unknown;
  try {
    list = JSON.parse(value);
  } catch {
    return null;
  }
  if (!Array.isArray(list) || !list.every((lane) => typeof lane === 'string')) {
    return null;
  }
  const lanes = lanesOf(list.join(','));
  return lanes !== null && lanes.length === list.length && lanes.every((lane, index) => lane === list[index]) ? lanes : null;
}

// One row for each setting the person has changed. A setting with no row
// holds its default.
export const SETTINGS_TABLE = 'CREATE TABLE store_settings (name TEXT PRIMARY KEY, value TEXT NOT NULL, set_at TEXT NOT NULL) STRICT';

// The settings as they are now, and each one's value as it is stored, or null
// when it has no row. One query. A row that does not hold a value its setting
// can take is read as the default.
async function settingsRead(store: Store): Promise<{ settings: Settings; stored: Record<Name, string | null> }> {
  const rows = await store.rows<{ name: string; value: string }>('SELECT name, value FROM store_settings');
  const settings: Settings = { ...SETTING_DEFAULTS, lanes: [] };
  const kept: Record<Name, string | null> = { handover_level: null, mail_look_back_days: null, mail_check_minutes: null, lanes: null, mail_signature: null };
  for (const { name, value } of rows) {
    if ((NAMES as readonly string[]).includes(name)) {
      kept[name as Name] = value;
    }
    if (name === 'handover_level' && isHandoverLevel(value)) {
      settings.handover_level = value;
    } else if ((name === 'mail_look_back_days' || name === 'mail_check_minutes') && /^[0-9]{1,3}$/.test(value) && valueFrom(name, Number(value)) !== undefined) {
      settings[name] = Number(value);
    } else if (name === 'lanes') {
      settings.lanes = storedLanes(value) ?? [];
    } else if (name === 'mail_signature') {
      settings.mail_signature = String(valueFrom(name, value) ?? '');
    }
  }
  return { settings, stored: kept };
}

// The settings as they are now. One query.
export async function settingsOf(store: Store): Promise<Settings> {
  return (await settingsRead(store)).settings;
}

// Recheck an agent mail read's handover setting before its answer can leave.
export function stillFullHandover(): Write {
  return stillTrue("SELECT 1 WHERE (SELECT value FROM store_settings WHERE name = 'handover_level') IS NOT 'reference'", []);
}

// A guard that makes a landing clash unless every setting is still stored as
// it was read, a setting with no row included. An answer that lists the
// settings rests on all of them, so a change to any of them that lands first
// makes the call run again.
function stillAsRead(kept: Record<Name, string | null>): Write {
  return stillTrue(
    `SELECT 1 WHERE ${NAMES.map(() => '(SELECT value FROM store_settings WHERE name = ?) IS ?').join(' AND ')}`,
    NAMES.flatMap((name) => [name, kept[name]]),
  );
}

function words(settings: Settings): string {
  const lanes = settings.lanes.length === 0 ? 'no lanes are picked' : `the lanes picked are ${settings.lanes.join(', ')}`;
  return `handover_level is ${settings.handover_level}, mail_look_back_days is ${settings.mail_look_back_days}, mail_check_minutes is ${settings.mail_check_minutes}, and ${lanes}`;
}

function same(a: Settings[Name], b: Settings[Name]): boolean {
  return stored(a) === stored(b);
}

// The door keeps settings_set answers. Only settings_get shows the signature,
// so an older kept answer cannot retain it after the owner changes it.
function receipt({ mail_signature: _signature, ...settings }: Settings) {
  return settings;
}

export function settingsWork(store: Store): Readonly<Record<string, Work>> {
  return {
    async settings_get() {
      const settings = await settingsOf(store);
      return { answer: { result: 'settings', description: `The settings: ${words(settings)}.`, settings } };
    },

    async settings_set({ input, now }) {
      // One setting is changed in each call.
      const given = NAMES.filter((name) => input[name] !== undefined);
      const name = given[0];
      const value = name === undefined ? undefined : valueFrom(name, input[name]);
      if (given.length !== 1 || name === undefined || value === undefined) {
        return {
          answer: {
            result: 'invalid_input',
            description: `The input is not what this operation takes. Give one of handover_level, mail_look_back_days (${LOOK_BACK_DAYS.min} to ${LOOK_BACK_DAYS.max}), mail_check_minutes (${CHECK_MINUTES.join(', ')}), lanes or mail_signature.`,
          },
        };
      }
      const { settings, stored: kept } = await settingsRead(store);
      // The receipt and any change rest on the settings as read.
      const guard = stillAsRead(kept);
      if (same(settings[name], value)) {
        return { answer: { result: 'already_so', description: `The settings already were: ${words(settings)}.`, settings: receipt(settings) }, writes: [guard] };
      }
      const after: Settings = { ...settings, [name]: value };
      return {
        answer: { result: 'changed', description: `The settings are now: ${words(after)}.`, settings: receipt(after) },
        writes: [
          guard,
          {
            sql: 'INSERT INTO store_settings (name, value, set_at) VALUES (?, ?, ?) ON CONFLICT (name) DO UPDATE SET value = excluded.value, set_at = excluded.set_at',
            values: [name, stored(value), now.toISOString()],
          },
        ],
      };
    },
  };
}
