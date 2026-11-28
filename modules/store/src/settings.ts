import type { Work } from '../../../contracts/operation.ts';
import { HANDOVER_LEVELS, isHandoverLevel } from '../../../contracts/source-message.ts';
import type { HandoverLevel } from '../../../contracts/source-message.ts';
import { stillTrue } from './store.ts';
import type { Store } from './store.ts';

// The settings this install keeps. One so far. Each has the value it holds
// until the person changes it.
export type Settings = { handover_level: HandoverLevel };

export const SETTING_DEFAULTS: Settings = { handover_level: 'full' };

export const SETTING_CHOICES = { handover_level: HANDOVER_LEVELS } as const;

// One row for each setting the person has changed. A setting with no row
// holds its default.
export const SETTINGS_TABLE = 'CREATE TABLE store_settings (name TEXT PRIMARY KEY, value TEXT NOT NULL, set_at TEXT NOT NULL) STRICT';

// The settings as they are now. One query.
export async function settingsOf(store: Store): Promise<Settings> {
  const rows = await store.rows<{ name: string; value: string }>('SELECT name, value FROM store_settings');
  const settings = { ...SETTING_DEFAULTS };
  for (const { name, value } of rows) {
    if (name === 'handover_level' && isHandoverLevel(value)) {
      settings.handover_level = value;
    }
  }
  return settings;
}

function words(settings: Settings): string {
  return `handover_level is ${settings.handover_level}`;
}

export function settingsWork(store: Store): Readonly<Record<string, Work>> {
  return {
    async settings_get() {
      const settings = await settingsOf(store);
      return { answer: { result: 'settings', description: `The settings: ${words(settings)}.`, settings } };
    },

    async settings_set({ input, now }) {
      const settings = await settingsOf(store);
      const level = input.handover_level;
      if (!isHandoverLevel(level)) {
        return { answer: { result: 'invalid_input', description: 'The input is not what this operation takes. Give `handover_level`.' } };
      }
      if (settings.handover_level === level) {
        return { answer: { result: 'already_so', description: `The settings already were: ${words(settings)}.`, settings } };
      }
      const after: Settings = { ...settings, handover_level: level };
      return {
        answer: { result: 'changed', description: `The settings are now: ${words(after)}.`, settings: after },
        writes: [
          // The answer says the setting changed, which rests on the value read.
          stillTrue('SELECT 1 WHERE COALESCE((SELECT value FROM store_settings WHERE name = ?), ?) = ?', [
            'handover_level',
            SETTING_DEFAULTS.handover_level,
            settings.handover_level,
          ]),
          {
            sql: 'INSERT INTO store_settings (name, value, set_at) VALUES (?, ?, ?) ON CONFLICT (name) DO UPDATE SET value = excluded.value, set_at = excluded.set_at',
            values: ['handover_level', level, now.toISOString()],
          },
        ],
      };
    },
  };
}
