import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { Call } from '../../../contracts/operation.ts';
import { openDoor, operationsTables } from '../../operations/src/door.ts';
import { storeTables } from '../../store/src/activity.ts';
import { openStore } from '../../store/src/store.ts';
import { effectsTables } from '../src/fence.ts';
import { smsOutbox } from '../src/sms.ts';
import { sweepTextActions, textActionOperations, textActionWork } from '../src/text-actions.ts';
import { newFolder } from '../../host/test/helpers/local-install.ts';

// Use the shipped Store and SQL against an on-disk database with no listener.
function databaseFor(sqlite: DatabaseSync): D1Database {
  function prepare(sql: string, values: (number | string | null)[] = []) {
    return {
      bind: (...bound: typeof values) => prepare(sql, bound),
      all: () => ({ results: sqlite.prepare(sql).all(...values) }),
    };
  }
  return {
    prepare,
    batch(statements: ReturnType<typeof prepare>[]) {
      sqlite.exec('BEGIN');
      try {
        const results = statements.map((statement) => statement.all());
        sqlite.exec('COMMIT');
        return results;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw new Error(`SQLITE_CONSTRAINT: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
  } as unknown as D1Database;
}

const owner = { kind: 'you', session: 'madesession' } as const;

function proposalRow(now: Date, id: string, expiresAt: Date) {
  const payload = JSON.stringify({
    origin: 'conversation', line: 'line1', phone: 'phone1', sender_binding: 'diligenthost',
    to: '+13605550131', revision: 'revision1', text: 'Private proposed words.', thread: 'thread1',
  });
  const digest = createHash('sha256').update(payload).digest('hex');
  return {
    insert: {
      sql: `INSERT INTO effects_text_actions (id, made_by, made_by_name, payload, digest, made_at, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)`,
      values: [id, 'you', 'you', payload, digest, now.toISOString(), expiresAt.toISOString()],
    },
    digest,
    payload,
  };
}

function racingOutbox(onReached: () => void, wait: Promise<void>) {
  let calls = 0;
  return {
    work: {
      text_send: async (call: Call) => {
        calls += 1;
        if (calls === 1) {
          onReached();
          await wait;
          return {
            answer: { result: 'accepted', description: 'The approved text intent was recorded.',
              status: { intent: call.input.intent } },
            writes: [{ sql: 'INSERT INTO effects_sms_seq DEFAULT VALUES', values: [] }],
          };
        }
        return { answer: { result: 'invalid_input', description: 'The text approval is incomplete or invalid.' } };
      },
    },
  } as unknown as ReturnType<typeof smsOutbox>;
}

test('a decision that began before the expiry sweep cannot approve a scrubbed proposal', async () => {
  const sqlite = new DatabaseSync(join(newFolder('text-action-race'), 'store.sqlite'));
  try {
    const store = await openStore(databaseFor(sqlite), [storeTables, effectsTables, operationsTables]);
    const now = new Date();
    const action = '00000000-0000-4000-8000-000000000001';
    const proposed = proposalRow(now, action, new Date(now.getTime() + 60_000));
    assert.equal(await store.land([proposed.insert]), 'landed');
    const reached = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const outbox = racingOutbox(() => reached.resolve(), release.promise);
    const door = openDoor({
      store, operations: textActionOperations, work: textActionWork(store, outbox), now: () => now,
    });
    const deciding = door.run(owner, 'text_action_decide', {
      action, digest: proposed.digest, decision: 'approve', request_id: 'race-approval-1',
    });
    await reached.promise;
    await sweepTextActions(store, new Date(now.getTime() + 120_000));
    release.resolve();
    const outcome = await deciding;
    assert.notEqual(outcome.answer.result, 'accepted', 'the scrubbed proposal cannot be queued');
    const rows = await store.rows<{ decision: string | null; payload: string }>(
      'SELECT decision, payload FROM effects_text_actions WHERE id = ?', action);
    assert.deepEqual(rows.map((row) => ({ ...row })), [{ decision: null, payload: '{}' }]);
    assert.deepEqual((await store.rows<{ seq: number }>('SELECT seq FROM effects_sms_seq')).map((row) => ({ ...row })), []);
  } finally {
    sqlite.close();
  }
});

test('a decision whose outbox admission waits past expiry cannot approve before the next sweep', async () => {
  const sqlite = new DatabaseSync(join(newFolder('text-action-late-batch'), 'store.sqlite'));
  try {
    const store = await openStore(databaseFor(sqlite), [storeTables, effectsTables, operationsTables]);
    const now = new Date();
    const action = '00000000-0000-4000-8000-000000000002';
    const expiresAt = new Date(now.getTime() + 200);
    const proposed = proposalRow(now, action, expiresAt);
    assert.equal(await store.land([proposed.insert]), 'landed');
    const reached = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const outbox = racingOutbox(() => reached.resolve(), release.promise);
    const door = openDoor({
      store, operations: textActionOperations, work: textActionWork(store, outbox), now: () => now,
    });
    const deciding = door.run(owner, 'text_action_decide', {
      action, digest: proposed.digest, decision: 'approve', request_id: 'late-batch-approval-1',
    });
    await reached.promise;
    while (Date.now() <= expiresAt.getTime() + 20) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    release.resolve();
    const outcome = await deciding;
    assert.notEqual(outcome.answer.result, 'accepted', 'the expired proposal cannot be queued without a sweep');
    const rows = await store.rows<{ decision: string | null; payload: string }>(
      'SELECT decision, payload FROM effects_text_actions WHERE id = ?', action);
    assert.deepEqual(rows.map((row) => ({ ...row })), [{ decision: null, payload: proposed.payload }]);
    assert.deepEqual((await store.rows<{ seq: number }>('SELECT seq FROM effects_sms_seq')).map((row) => ({ ...row })), []);
  } finally {
    sqlite.close();
  }
});
