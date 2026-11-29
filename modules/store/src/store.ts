import type { Write } from '../../../contracts/operation.ts';

// The numbered steps that make and upgrade one part's tables. Each part keeps
// its own steps in its own folder. A step is one SQL statement, and a step
// that has shipped is never edited: a change is a new step.
export type Tables = { part: string; steps: readonly string[] };

export type Value = string | number | null;

export interface Store {
  // Reads rows. A part reads only its own tables.
  rows<Row>(sql: string, ...values: Value[]): Promise<Row[]>;
  // Lands every write together or none of them. `clash` means a uniqueness
  // rule refused one of them, so nothing was written.
  land(writes: readonly Write[]): Promise<'landed' | 'clash'>;
  // Lands one write by itself, at once, and returns the rows it names with
  // RETURNING. The database runs one statement whole, so a write that counts
  // and decides in the same statement cannot be split by another request.
  landOne<Row>(write: Write): Promise<Row[]>;
  // How many queries this store has sent the database since it was opened,
  // the upgrade's included, a batch counting as one, as D1 counts them. A
  // store made otherwise, as a test's, may not say.
  queries?(): number;
}

// The table behind `stillTrue`. It never holds a row.
export const GUARD_TABLE = 'CREATE TABLE store_guard (held INTEGER NOT NULL CHECK (held = 1)) STRICT';

// A write that changes nothing, and makes the whole landing clash unless
// `query` still finds a row. A part adds one to its writes when they rest on
// something it read earlier, so that a change in between is never written over.
export function stillTrue(query: string, values: readonly Value[]): Write {
  return { sql: `INSERT INTO store_guard (held) SELECT 0 WHERE NOT EXISTS (${query})`, values };
}

const UPGRADES =
  'CREATE TABLE IF NOT EXISTS store_upgrades (part TEXT NOT NULL, step INTEGER NOT NULL, applied_at TEXT NOT NULL, PRIMARY KEY (part, step)) STRICT';

// Opens the database, first applying any table step that has not been applied.
export async function openStore(db: D1Database, tables: readonly Tables[], now: Date = new Date()): Promise<Store> {
  let queries = await upgrade(db, tables, now);
  return {
    queries: () => queries,
    async rows<Row>(sql: string, ...values: Value[]): Promise<Row[]> {
      queries += 1;
      const found = await db.prepare(sql).bind(...values).all<Row>();
      return found.results;
    },
    async land(writes: readonly Write[]): Promise<'landed' | 'clash'> {
      if (writes.length === 0) {
        return 'landed';
      }
      queries += 1;
      try {
        // A batch is one transaction: a failure rolls every statement back.
        await db.batch(writes.map((write) => db.prepare(write.sql).bind(...write.values)));
        return 'landed';
      } catch (error) {
        if (isClash(error)) {
          return 'clash';
        }
        throw error;
      }
    },
    async landOne<Row>(write: Write): Promise<Row[]> {
      queries += 1;
      const changed = await db.prepare(write.sql).bind(...write.values).all<Row>();
      return changed.results;
    },
  };
}

function isClash(error: unknown): boolean {
  return error instanceof Error && error.message.includes('SQLITE_CONSTRAINT');
}

async function appliedSteps(db: D1Database): Promise<Set<string>> {
  const [, applied] = await db.batch<{ part: string; step: number }>([
    db.prepare(UPGRADES),
    db.prepare('SELECT part, step FROM store_upgrades'),
  ]);
  return new Set((applied?.results ?? []).map((row) => `${row.part}:${row.step}`));
}

// Applies every step not yet applied, and says how many queries that took: a
// batch counts as one, as D1 counts them.
async function upgrade(db: D1Database, tables: readonly Tables[], now: Date): Promise<number> {
  let queries = 1;
  let done = await appliedSteps(db);
  for (const { part, steps } of tables) {
    for (const [index, sql] of steps.entries()) {
      const step = index + 1;
      if (done.has(`${part}:${step}`)) {
        continue;
      }
      queries += 1;
      try {
        // The step and its record land together.
        await db.batch([
          db.prepare(sql),
          db.prepare('INSERT INTO store_upgrades (part, step, applied_at) VALUES (?, ?, ?)').bind(part, step, now.toISOString()),
        ]);
      } catch (error) {
        // Another request may have applied this step first.
        queries += 1;
        done = await appliedSteps(db);
        if (!done.has(`${part}:${step}`)) {
          throw error;
        }
      }
    }
  }
  return queries;
}
