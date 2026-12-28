// The normal program with a pretend Gmail and a local D1 probe. Only this
// test entry can measure or hold a landing, or give SQLite a fixed clock.
import { pretendGmail } from '../../../connections/test/helpers/pretend-gmail.ts';
import type { PretendMailbox } from '../../../connections/test/helpers/pretend-gmail.ts';
import { PRETEND_ACCOUNTS, pretendGoogle } from '../../../connections/test/helpers/pretend-google.ts';
import { program } from '../../../host/src/worker.ts';
import { gmailReader } from '../../../sources/src/reader.ts';

const gmail = pretendGmail();
const inner = program(gmailReader, pretendGoogle({ gmail }));
const waiting = new Map<string, 'held' | 'released'>();
export type Measurement = {
  queries: number; textReads: number; clashes: number; mail: number; releaseChecks: number; lastChecks: number; activityRows: number;
  // Rows D1 says it read for the queries that read kept words.
  textRows: number;
};
const measurements = new Map<string, Measurement>();

export default {
  async fetch(request, env, ctx) {
    const path = new URL(request.url).pathname;
    if (path === '/__test/mail' && request.method === 'POST') {
      const fields = await request.json<Omit<Parameters<PretendMailbox['add']>[0], 'at'>>();
      const box = gmail.mailbox(PRETEND_ACCOUNTS.work);
      const { id } = box.add({ ...fields, at: Date.now() - 3_600_000 });
      return Response.json({ id });
    }
    if (path.startsWith('/__test/hold/')) {
      const id = path.slice('/__test/hold/'.length);
      if (request.method === 'POST') waiting.set(id, 'released');
      return Response.json(waiting.get(id) ?? null);
    }
    if (path.startsWith('/__test/count/')) {
      const id = path.slice('/__test/count/'.length);
      const result = measurements.get(id);
      measurements.delete(id);
      return Response.json(result ?? null);
    }
    const id = request.headers.get('x-fixture-id');
    if (id === null) return inner.fetch!(request, env, ctx);

    let at = request.headers.get('x-fixture-clock');
    const landAt = request.headers.get('x-fixture-landing-clock') ?? at;
    const hold = request.headers.get('x-fixture-hold');
    const failRead = request.headers.get('x-fixture-fail-text-read') === 'yes';
    const sent = gmail.requests.length;
    const count: Measurement = { queries: 0, textReads: 0, clashes: 0, mail: 0, releaseChecks: 0, lastChecks: 0, activityRows: 0, textRows: 0 };
    measurements.set(id, count);
    const database = env.DB;
    type Bound = { sql: string; values: unknown[] };
    function prepared({ sql, values }: Bound, now: string | null) {
      const checked = now === null || !sql.includes('sources_words') ? sql : sql.replaceAll("'now'", `'${new Date(now).toISOString()}'`);
      return database.prepare(checked).bind(...values);
    }
    function wrap(sql: string, values: unknown[]) {
      const bound = { sql, values };
      return {
        bound,
        bind: (...more: unknown[]) => wrap(sql, more),
        async all() {
          count.queries += 1;
          if (sql.includes('SELECT w.message, w."with"')) {
            count.textReads += 1;
            if (failRead) throw new Error('Fixture text read failed.');
          }
          const result = await prepared(bound, at).all();
          if (sql.includes('FROM activity WHERE')) count.activityRows += result.meta.rows_read;
          if (sql.includes('sources_words')) count.textRows += result.meta.rows_read;
          return result;
        },
      };
    }
    const DB = {
      prepare: (sql: string) => wrap(sql, []),
      async batch(batch: ReturnType<typeof wrap>[]) {
        count.queries += 1;
        const releaseAt = batch.findIndex(({ bound }) => bound.sql.startsWith('INSERT INTO store_guard') && bound.sql.includes('JOIN sources_words'));
        const release = releaseAt !== -1;
        if (release) {
          count.releaseChecks += 1;
          if (releaseAt === batch.length - 1) count.lastChecks += 1;
        }
        const gone = batch.some(({ bound }) => bound.sql.startsWith('INSERT INTO sorting_history') && bound.sql.includes('VALUES'));
        if (!waiting.has(id) && ((hold === 'release' && release) || (hold === 'gone' && gone))) {
          waiting.set(id, 'held');
          for (let i = 0; waiting.get(id) === 'held' && i < 500; i += 1) await scheduler.wait(10);
          if (waiting.get(id) !== 'released') throw new Error('Fixture landing was not released.');
        }
        try {
          return await database.batch(batch.map(({ bound }) => prepared(bound, landAt)));
        } catch (error) {
          if (error instanceof Error && error.message.includes('SQLITE_CONSTRAINT')) {
            count.clashes += 1;
            at = landAt;
          }
          throw error;
        } finally {
          count.mail = gmail.requests.length - sent;
        }
      },
    } as unknown as D1Database;
    return inner.fetch!(request, { ...env, DB }, ctx);
  },
  scheduled(controller, env, ctx) { return inner.scheduled!(controller, env, ctx); },
} satisfies ExportedHandler<Env>;
