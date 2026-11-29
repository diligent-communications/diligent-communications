import type { Work } from '../../../contracts/operation.ts';
import { HANDOVER_LEVELS, isHandoverLevel } from '../../../contracts/source-message.ts';
import type { HandoverLevel } from '../../../contracts/source-message.ts';
import { stillTrue } from './store.ts';
import type { Store } from './store.ts';

// The settings this install keeps. Each has the value it holds until the
// person changes it. `mail_look_back_days` is how far back a newly connected
// mailbox is looked at, in days. `mail_check_minutes` is how often the
// schedule checks mail.
export type Settings = { handover_level: HandoverLevel; mail_look_back_days: number; mail_check_minutes: number };

export const SETTING_DEFAULTS: Settings = { handover_level: 'full', mail_look_back_days: 14, mail_check_minutes: 15 };

export const SETTING_CHOICES = { handover_level: HANDOVER_LEVELS } as const;

// The bounds of the look back, in days, and the intervals the schedule can
// keep. The schedule wakes every five minutes, so an interval is a multiple of
// five that divides an hour.
export const LOOK_BACK_DAYS = { min: 1, max: 90 } as const;
export const CHECK_MINUTES = [5, 10, 15, 20, 30, 60] as const;

const NAMES = ['handover_level', 'mail_look_back_days', 'mail_check_minutes'] as const;
type Name = (typeof NAMES)[number];

function isValue(name: Name, value: unknown): boolean {
  if (name === 'handover_level') {
    return isHandoverLevel(value);
  }
  if (name === 'mail_look_back_days') {
    return Number.isInteger(value) && (value as number) >= LOOK_BACK_DAYS.min && (value as number) <= LOOK_BACK_DAYS.max;
  }
  return CHECK_MINUTES.some((minutes) => minutes === value);
}

// A setting's value as it is stored, as text.
function stored(value: Settings[Name]): string {
  return String(value);
}

// One row for each setting the person has changed. A setting with no row
// holds its default.
export const SETTINGS_TABLE = 'CREATE TABLE store_settings (name TEXT PRIMARY KEY, value TEXT NOT NULL, set_at TEXT NOT NULL) STRICT';

// The settings as they are now. One query. A row that does not hold a value
// its setting can take is read as the default.
export async function settingsOf(store: Store): Promise<Settings> {
  const rows = await store.rows<{ name: string; value: string }>('SELECT name, value FROM store_settings');
  const settings = { ...SETTING_DEFAULTS };
  for (const { name, value } of rows) {
    if (name === 'handover_level' && isHandoverLevel(value)) {
      settings.handover_level = value;
    } else if ((name === 'mail_look_back_days' || name === 'mail_check_minutes') && /^[0-9]{1,3}$/.test(value) && isValue(name, Number(value))) {
      settings[name] = Number(value);
    }
  }
  return settings;
}

function words(settings: Settings): string {
  return `handover_level is ${settings.handover_level}, mail_look_back_days is ${settings.mail_look_back_days}, mail_check_minutes is ${settings.mail_check_minutes}`;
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
      if (given.length !== 1 || name === undefined || !isValue(name, input[name])) {
        return {
          answer: {
            result: 'invalid_input',
            description: `The input is not what this operation takes. Give one of handover_level, mail_look_back_days (${LOOK_BACK_DAYS.min} to ${LOOK_BACK_DAYS.max}) or mail_check_minutes (${CHECK_MINUTES.join(', ')}).`,
          },
        };
      }
      const settings = await settingsOf(store);
      const value = input[name] as Settings[Name];
      if (settings[name] === value) {
        return { answer: { result: 'already_so', description: `The settings already were: ${words(settings)}.`, settings } };
      }
      const after: Settings = { ...settings, [name]: value };
      return {
        answer: { result: 'changed', description: `The settings are now: ${words(after)}.`, settings: after },
        writes: [
          // The answer says the setting changed, which rests on the value read.
          stillTrue('SELECT 1 WHERE COALESCE((SELECT value FROM store_settings WHERE name = ?), ?) = ?', [name, stored(SETTING_DEFAULTS[name]), stored(settings[name])]),
          {
            sql: 'INSERT INTO store_settings (name, value, set_at) VALUES (?, ?, ?) ON CONFLICT (name) DO UPDATE SET value = excluded.value, set_at = excluded.set_at',
            values: [name, stored(value), now.toISOString()],
          },
        ],
      };
    },
  };
}
