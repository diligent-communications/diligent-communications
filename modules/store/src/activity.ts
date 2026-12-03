import { isActivityEntry } from '../../../contracts/activity.ts';
import type { ActivityEntry } from '../../../contracts/activity.ts';
import { isWho } from '../../../contracts/who.ts';
import type { Who } from '../../../contracts/who.ts';
import type { Work, Write } from '../../../contracts/operation.ts';
import { ACTIVITY_LIMIT } from './operations.ts';
import { SETTINGS_TABLE, settingsWork } from './settings.ts';
import { GUARD_TABLE } from './store.ts';
import type { Store, Tables } from './store.ts';

// The activity table has a column for each field of an activity line and no
// other, so it has nowhere to put message content or a secret.
export const storeTables: Tables = {
  part: 'store',
  steps: [
    'CREATE TABLE activity (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, who TEXT NOT NULL, operation TEXT NOT NULL, on_what TEXT, result TEXT NOT NULL) STRICT',
    GUARD_TABLE,
    SETTINGS_TABLE,
    'CREATE INDEX activity_who ON activity (who, id)',
  ],
};

// The write that adds one line to the activity record. A line that is not
// exactly an activity line is refused here, before it can be written.
export function activityWrite(entry: ActivityEntry): Write {
  if (!isActivityEntry(entry)) {
    throw new TypeError('An activity line must be exactly: at, who, operation, on, result.');
  }
  return {
    sql: 'INSERT INTO activity (at, who, operation, on_what, result) VALUES (?, ?, ?, ?, ?)',
    values: [entry.at, entry.who, entry.operation, entry.on, entry.result],
  };
}

// Record the subjects selected in the same landing as a bulk change.
// The supplied query selects one activity subject per affected row.
export function activityForSubjects(at: string, who: Who, operation: string, result: string, subjects: Write): Write {
  return {
    sql: `INSERT INTO activity (at, who, operation, on_what, result)
      SELECT ?, ?, ?, subject, ? FROM (${subjects.sql})`,
    values: [at, who, operation, result, ...subjects.values],
  };
}

// The writes that add several lines at once. A statement holds at most 20
// lines, so that many lines stay few statements and each stays well inside
// the database's limit on values in one statement.
const LINES_PER_STATEMENT = 20;

export function activityWrites(entries: readonly ActivityEntry[]): Write[] {
  const writes: Write[] = [];
  for (let start = 0; start < entries.length; start += LINES_PER_STATEMENT) {
    const lines = entries.slice(start, start + LINES_PER_STATEMENT).map(activityWrite);
    writes.push({
      sql: `INSERT INTO activity (at, who, operation, on_what, result) VALUES ${lines.map(() => '(?, ?, ?, ?, ?)').join(', ')}`,
      values: lines.flatMap((line) => line.values),
    });
  }
  return writes;
}

export function storeWork(store: Store): Readonly<Record<string, Work>> {
  return {
    ...settingsWork(store),
    async activity_list({ caller, input }) {
      const limit = typeof input.limit === 'number' ? input.limit : ACTIVITY_LIMIT.default;
      const { who } = input;
      if (who !== undefined && !isWho(who)) {
        return { answer: { result: 'invalid_input', description: '`who` must name one actor.' } };
      }
      const filters: string[] = [];
      if (caller.kind !== 'you') filters.push("operation NOT IN ('password_set', 'sign_in', 'sign_out')");
      if (who !== undefined) filters.push('who = ?');
      const visible = filters.length === 0 ? '' : `WHERE ${filters.join(' AND ')}`;
      const entries = await store.rows<ActivityEntry>(
        `SELECT at, who, operation, on_what AS "on", result FROM activity ${visible} ORDER BY id DESC LIMIT ?`,
        ...(who === undefined ? [limit] : [who, limit]),
      );
      return {
        answer: {
          result: 'listed',
          description: `The activity record, newest first: ${entries.length} of its lines.`,
          entries,
        },
      };
    },
  };
}
