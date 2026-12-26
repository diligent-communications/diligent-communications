import { SMS_NOW_MS } from '../../../effects/src/sms.ts';
import { openStore } from '../../../store/src/store.ts';
import type { Write } from '../../../../contracts/operation.ts';
import worker from '../../src/worker.ts';

let approvalPause: { reached: boolean; released: boolean } | undefined;

function readOnly(sql: string): boolean {
  const text = sql.trim();
  // Reading text-source evidence starts with a CTE. Queue decision CTEs
  // end in UPDATE and still count as writes.
  return text.startsWith('SELECT') ||
    (text.startsWith('WITH entries AS MATERIALIZED (') && text.endsWith('END AS evidence FROM entries'));
}

async function waitFor(check: () => boolean) {
  const deadline = Date.now() + 15_000;
  while (!check() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
  return check();
}

function d1Probe(db: D1Database, now: number | null, forceClash: boolean, holdUntil: number | null,
  pauseApproval: boolean, cutoff: number | null, refusalFault: string | null) {
  const backing = new WeakMap<D1PreparedStatement, { stmt: D1PreparedStatement; sql: string; decision: boolean }>();
  let queries = 0;
  let decisions = 0;
  let reachedDecision = 0;
  let lateReads = 0;
  let changes = 0;
  let rowsRead = 0;
  let rowsWritten = 0;
  let writeStatements = 0;
  let refusalFaults = 0;
  const wrap = (stmt: D1PreparedStatement, sql: string, decision: boolean): D1PreparedStatement => {
    const probe = {
      bind(...values: unknown[]) { return wrap(stmt.bind(...values), sql, decision); },
      async all<T>() {
        queries += 1;
        if (!readOnly(sql)) writeStatements += 1;
        if (decisions > 0 && sql.includes('FROM effects_sms_items')) lateReads += 1;
        const result = await stmt.all<T>();
        rowsRead += result.meta.rows_read;
        rowsWritten += result.meta.rows_written;
        return result;
      },
    } as D1PreparedStatement;
    backing.set(probe, { stmt, sql, decision });
    return probe;
  };
  const instrumented = {
    prepare(sql: string) {
      const decision = sql.startsWith('WITH checked AS MATERIALIZED');
      // Run standalone reads at the cutoff and the earlier bookkeeping just
      // before it. A statement that changes and returns rows observes one time.
      const returning = sql.includes('RETURNING');
      const read = sql.trimStart().startsWith('SELECT');
      const time = cutoff === null ? (decision ? now : null) : cutoff - (returning || read ? 0 : 1);
      return wrap(db.prepare(time === null ? sql : sql.replaceAll(SMS_NOW_MS, String(time))), sql, decision);
    },
    async batch<T>(statements: D1PreparedStatement[]) {
      queries += 1;
      const real = statements.map((statement) => backing.get(statement)!);
      const decides = real.some(({ decision }) => decision);
      if (decides) decisions += 1;
      const batch = real.map(({ stmt }) => stmt);
      if (decides && pauseApproval && decisions === 1 && approvalPause) {
        const pause = approvalPause;
        pause.reached = true;
        if (!(await waitFor(() => pause.released))) throw new Error('The synthetic approval pause timed out.');
      }
      if (decides && holdUntil !== null) {
        reachedDecision = Date.now();
        await new Promise((resolve) => setTimeout(resolve, Math.max(0, holdUntil - reachedDecision)));
      }
      if (decides && forceClash && decisions === 1) {
        batch.unshift(db.prepare('INSERT INTO store_guard (held) SELECT 0 WHERE NOT EXISTS (SELECT 1 WHERE 0)'));
        writeStatements += 1;
      }
      const budgetWrite = real.some(({ sql }) => sql.startsWith('INSERT INTO operations_refusal_day'));
      const checksOnly = decides && !real.some(({ sql }) => sql.includes('INSERT INTO operations_requests'));
      const faultLanding = refusalFault === 'checks-only' ? checksOnly
        : refusalFault === 'activity-check' ? real.some(({ sql }) => sql.startsWith('INSERT INTO activity'))
        : budgetWrite;
      if (refusalFault !== null && faultLanding) {
        refusalFaults += 1;
        batch.push(db.prepare('INSERT INTO sms_refusal_probe VALUES (?)').bind(refusalFault === 'not-null' ? null : 0));
        writeStatements += 1;
      }
      writeStatements += real.filter(({ sql }) => !readOnly(sql)).length;
      const results = await db.batch<T>(batch);
      changes += results.reduce((count, result) => count + result.meta.changes, 0);
      for (const { meta } of results) {
        rowsRead += meta.rows_read;
        rowsWritten += meta.rows_written;
      }
      return results;
    },
  } as D1Database;
  return { instrumented, get queries() { return queries; }, get decisions() { return decisions; },
    get reachedDecision() { return reachedDecision; }, get lateReads() { return lateReads; },
    get changes() { return changes; }, get rowsRead() { return rowsRead; }, get rowsWritten() { return rowsWritten; },
    get writeStatements() { return writeStatements; }, get refusalFaults() { return refusalFaults; } };
}

export default {
  async fetch(request, env: Env & { HOSTED_SMS?: string }, ctx) {
    const route = new URL(request.url).pathname;
    if (route === '/__test/approval-pause') {
      const step = new URL(request.url).searchParams.get('step');
      if (step === 'arm') approvalPause = { reached: false, released: false };
      if (step === 'reached' && !(await waitFor(() => approvalPause?.reached === true))) return new Response(null, { status: 408 });
      if (step === 'release' && approvalPause) approvalPause.released = true;
      return new Response(null, { status: 204 });
    }
    if (route === '/__test/sms-batch') {
      const commands = await request.json<Write[]>();
      try {
        if (request.headers.has('x-test-store-landing')) {
          const store = await openStore(env.DB, []);
          return Response.json({ landing: await store.land(commands, 'guard-or-request') });
        }
        return Response.json(await env.DB.batch(commands.map(({ sql, values }) => env.DB.prepare(sql).bind(...values))));
      } catch (error) {
        const failure = error as Error;
        const cause = failure.cause as (Error & { code?: string }) | undefined;
        return Response.json({ name: failure.name, message: failure.message, cause: cause?.message,
          code: cause?.code ?? (/extended: ([A-Z_]+)/.exec(cause?.message ?? '')?.[1]) }, { status: 409 });
      }
    }
    const time = request.headers.get('x-test-sms-d1-time');
    const hold = request.headers.get('x-test-sms-hold-until');
    const cutoff = request.headers.get('x-test-read-cutoff');
    const probe = d1Probe(env.DB, time === null ? null : Number(time), request.headers.has('x-test-sms-guard-clash'),
      hold === null ? null : Number(hold), request.headers.has('x-test-pause-approval'),
      cutoff === null ? null : Number(cutoff), request.headers.get('x-test-refusal-fault'));
    const response = await worker.fetch!(request, { ...env, DB: probe.instrumented }, ctx);
    response.headers.set('x-test-d1-queries', String(probe.queries));
    response.headers.set('x-test-d1-decisions', String(probe.decisions));
    response.headers.set('x-test-d1-late-reads', String(probe.lateReads));
    response.headers.set('x-test-d1-changes', String(probe.changes));
    response.headers.set('x-test-d1-rows-read', String(probe.rowsRead));
    response.headers.set('x-test-d1-rows-written', String(probe.rowsWritten));
    response.headers.set('x-test-d1-write-statements', String(probe.writeStatements));
    response.headers.set('x-test-d1-refusal-faults', String(probe.refusalFaults));
    if (hold !== null) response.headers.set('x-test-d1-reached-decision', String(probe.reachedDecision));
    return response;
  },
  scheduled(controller, env, ctx) { return worker.scheduled!(controller, env, ctx); },
} satisfies ExportedHandler<Env & { HOSTED_SMS?: string }>;
