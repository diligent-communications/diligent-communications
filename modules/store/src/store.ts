import type { Write } from '../../../contracts/operation.ts';

// The numbered steps that make and upgrade one part's tables. Each part keeps
// its own steps in its own folder. A step can group statements for a table
// rebuild. A shipped step is never edited: a change is a new step.
export type Tables = { part: string; steps: readonly (string | readonly string[])[] };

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

const BEFORE_LAND = Symbol.for('diligent.store.beforeLand');
const STORE_SCOPE = Symbol.for('diligent.store.scope');
type GuardedWrite = Write & { [BEFORE_LAND]?: () => boolean };

// Identifies the underlying database handle for a Store opened with `openStore`,
// falling back to the Store object itself for test stubs. Separate handles on
// the same database share one scope, while a restarted database gets a new one.
export function storeScope(store: Store): object {
  return (store as Store & { [STORE_SCOPE]?: object })[STORE_SCOPE] ?? store;
}

// A write that changes nothing, and makes the whole landing clash unless
// `query` still finds a row. A part adds one to its writes when they rest on
// something it read earlier, so that a change in between is never written over.
export function stillTrue(query: string, values: readonly Value[]): Write {
  return { sql: `INSERT INTO store_guard (held) SELECT 0 WHERE NOT EXISTS (${query})`, values };
}

// Like `stillTrue`, plus a synchronous check that `openStore.land` evaluates
// right before sending the batch to the database so a prepared batch waiting
// on the store still clashes if an in-process invariant no longer holds.
export function stillTrueBeforeLand(query: string, values: readonly Value[], holds: () => boolean): Write {
  return Object.assign(stillTrue(query, values), { [BEFORE_LAND]: holds });
}

function beforeLandHolds(writes: readonly Write[]): boolean {
  for (const write of writes) {
    const check = (write as GuardedWrite)[BEFORE_LAND];
    if (check !== undefined && !check()) {
      return false;
    }
  }
  return true;
}

const UPGRADES =
  'CREATE TABLE IF NOT EXISTS store_upgrades (part TEXT NOT NULL, step INTEGER NOT NULL, applied_at TEXT NOT NULL, PRIMARY KEY (part, step)) STRICT';

// Opens the database, first applying any table step that has not been applied.
export async function openStore(db: D1Database, tables: readonly Tables[], now: Date = new Date()): Promise<Store> {
  let queries = await upgrade(db, tables, now);
  return Object.assign(
    {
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
        if (!beforeLandHolds(writes)) {
          return 'clash';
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
    },
    { [STORE_SCOPE]: db },
  );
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

// Applies every step not yet applied, in order, in one batch with their
// records, so that they land together or none does, and says how many
// queries that took: a batch counts as one, as D1 counts them. One reads the
// steps applied and one applies the rest, however many: a blank database
// takes two. When the batch fails because another opening applied the same
// steps first, the steps are read again, and the open carries on only when
// every one is there; otherwise it fails, and nothing of its batch is kept,
// so the next open applies them.
async function upgrade(db: D1Database, tables: readonly Tables[], now: Date): Promise<number> {
  const done = await appliedSteps(db);
  const missing = tables.flatMap(({ part, steps }) => steps.map((sql, index) => ({ part, step: index + 1, sql }))).filter(({ part, step }) => !done.has(`${part}:${step}`));
  if (missing.length === 0) {
    return 1;
  }
  try {
    await db.batch(
      missing.flatMap(({ part, step, sql }) => [
        ...(typeof sql === 'string' ? [sql] : sql).map((statement) => db.prepare(statement)),
        db.prepare('INSERT INTO store_upgrades (part, step, applied_at) VALUES (?, ?, ?)').bind(part, step, now.toISOString()),
      ]),
    );
    return 2;
  } catch (error) {
    const after = await appliedSteps(db);
    if (missing.some(({ part, step }) => !after.has(`${part}:${step}`))) {
      throw error;
    }
    return 3;
  }
}
