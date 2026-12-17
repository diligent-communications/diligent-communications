import { noReaderYet } from '../../../sources/src/sources.ts';
import { program } from '../../src/worker.ts';

const inner = program(() => noReaderYet);
let armed = false;
let parked: { released: boolean } | undefined;

// Use per-request timers. The runtime owns a promise within the request
// that made it, and this test coordinates more than one request.
async function waitFor(condition: () => boolean, milliseconds: number): Promise<boolean> {
  const until = Date.now() + milliseconds;
  while (!condition()) {
    if (Date.now() >= until) return false;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return true;
}

function heldDatabase(database: D1Database): D1Database {
  const protectedStatements = new WeakSet<D1PreparedStatement>();
  return new Proxy(database, {
    get(target, property, receiver) {
      if (property === 'prepare') {
        return (sql: string) => {
          const statement = target.prepare(sql);
          const isDecision = sql.startsWith('UPDATE brief_matters SET version = ?, state = ?');
          const isStanding = sql.includes("AND is_on = 1 AND level = 'act'");
          if (!isDecision && !isStanding) return statement;
          return {
            bind(...values: unknown[]) {
              const bound = statement.bind(...values);
              protectedStatements.add(bound);
              return bound;
            },
          };
        };
      }
      if (property === 'batch') {
        return async (statements: D1PreparedStatement[]) => {
          if (armed && statements.some((statement) => protectedStatements.has(statement))) {
            armed = false;
            const active = { released: false };
            parked = active;
            try {
              if (!(await waitFor(() => active.released, 12_000))) {
                throw new Error('The held Act landing was not released.');
              }
            } finally {
              parked = undefined;
            }
          }
          return target.batch(statements);
        };
      }
      return Reflect.get(target, property, receiver);
    },
  });
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (request.method === 'POST' && path === '/__test/hold-act') {
      armed = true;
      return new Response(null, { status: 204 });
    }
    if (request.method === 'GET' && path === '/__test/held-act') {
      return Response.json(await waitFor(() => parked !== undefined, 7_000));
    }
    if (request.method === 'POST' && path === '/__test/release-act') {
      if (parked !== undefined) parked.released = true;
      return new Response(null, { status: 204 });
    }
    return inner.fetch!(request, { ...env, DB: heldDatabase(env.DB) }, ctx);
  },
} satisfies typeof inner;
