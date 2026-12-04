// What one agent's batch of Brief reads costs the database, counted as the
// hosting plan counts a whole invocation: one request on the agent connection
// to the program itself, in this process, from its first query, the opening
// of the tables included, through every call of the batch. And how large one
// cell of those reads can be.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { Field } from '../../../contracts/field.ts';
import { FIELD_LIMITS } from '../../../contracts/field.ts';
import type { Matter } from '../../../contracts/matter.ts';
import { PART_TABLES } from '../../host/src/parts.ts';
import { program } from '../../host/src/worker.ts';
import { madeUp, madeUpKey } from '../../host/test/helpers/local-install.ts';
import { AGENT_CONNECTION_PATH } from '../../mcp/src/address.ts';
import { noReaderYet } from '../../sources/src/sources.ts';
import { counting } from '../../sources/test/helpers/mail-install.ts';
import type { Database } from '../../host/test/helpers/local-install.ts';
import { openStore } from '../../store/src/store.ts';
import type { Store } from '../../store/src/store.ts';
import { briefWork } from '../src/brief.ts';
import { startBriefInstall } from './helpers/brief-install.ts';
import type { BriefInstall } from './helpers/brief-install.ts';

let it: BriefInstall;

before(async () => {
  it = await startBriefInstall();
});

after(async () => {
  await it?.close();
});

// The free plan's queries in one invocation, as the sources contract cites them.
const INVOCATION_QUERIES = 50;
// The most reads of the Brief one batch carried inside that before fields existed.
const BATCH = 7;

// The queries one request on the agent connection makes that carries `BATCH`
// tool calls, as the program answers it: every query it sends the database,
// from the first.
async function batch(token: string, operation: 'brief_list' | 'matter_get', input: Record<string, unknown>): Promise<number> {
  const counted = counting((await it.install.database()) as Database);
  const env = { DB: counted.database, SETUP_CODE: madeUp('setup-code'), SIGN_IN_KEY: madeUpKey() } as unknown as Env;
  const ctx = { waitUntil() {}, passThroughOnException() {}, props: {} } as unknown as ExecutionContext;
  const calls = Array.from({ length: BATCH }, (_, one) => ({ jsonrpc: '2.0', id: one + 1, method: 'tools/call', params: { name: operation, arguments: input } }));
  const request = new Request(`http://127.0.0.1${AGENT_CONNECTION_PATH}`, {
    method: 'POST',
    headers: { host: '127.0.0.1', 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}` },
    body: JSON.stringify(calls),
  });
  const response = await program(() => noReaderYet).fetch!(request as never, env, ctx);
  const text = await response.text();
  assert.equal(response.status, 200, text);
  // Every call was answered, and none was unavailable.
  const answered = [...text.matchAll(/"id":(\d+)/g)].map((found) => Number(found[1]));
  assert.deepEqual([...new Set(answered)].sort((a, b) => a - b), calls.map((call) => call.id), text.slice(0, 400));
  assert.equal(text.includes('unavailable'), false, text.slice(0, 400));
  return counted.queries();
}

// Each batch with an agent made just now, never seen, so its first request
// notes that it was seen: the dearest case.
async function freshBatches(matter: string): Promise<{ list: number; get: number; stale: number }> {
  const fresh = async () => String((await it.onScreen.call('agent_create', { name: `counted-${crypto.randomUUID().slice(0, 8)}`, level: 'read' })).token);
  const list = await batch(await fresh(), 'brief_list', {});
  const get = await batch(await fresh(), 'matter_get', { matter });
  // One last seen long ago is noted again, as a new one is.
  const token = await fresh();
  await batch(token, 'brief_list', {});
  await (await it.install.database()).prepare("UPDATE access_agents SET last_used_at = '2020-01-01T00:00:00.000Z'").run();
  const stale = await batch(token, 'brief_list', {});
  return { list, get, stale };
}

test('a batch of seven reads of a full Brief, or of one matter, from an agent never seen or seen long ago, stays inside the invocation\'s 50 queries, with no field and with fields that hold values', async () => {
  const matter = it.brief.matters.water!;
  const none = await freshBatches(matter);
  const field = (await it.onScreen.call('field_add', { name: 'Budget', type: 'number' })).field as Field;
  const { version } = (await it.onScreen.call('matter_get', { matter })).matter as Matter;
  assert.equal((await it.onScreen.call('matter_field_set', { matter, version, field: field.id, field_version: field.version, value: '12' })).result, 'changed');
  const some = await freshBatches(matter);
  // The fields and their values cost no read of their own, whether there are any or not.
  assert.deepEqual(some, none);
  // Opening the tables, identifying the agent, noting it was seen once, and
  // seven reads: six of a full Brief, or of one matter five of its own and
  // one of its project links for its History.
  assert.deepEqual(none, { list: 45, get: 38, stale: 45 });
  for (const count of Object.values(none)) {
    assert.ok(count <= INVOCATION_QUERIES, JSON.stringify(none));
  }
  // A matter on a project reads its project's name as well, once a read, and
  // still stays inside.
  const project = (await it.onScreen.call('project_create', { name: 'Made-up counted project' })).project as { id: string };
  assert.equal((await it.onScreen.call('link_set_project', { matter, project: project.id })).result, 'project_set');
  const linked = await freshBatches(matter);
  console.log(`seven reads of a matter on a project: ${linked.get} queries`);
  assert.deepEqual({ list: linked.list, stale: linked.stale }, { list: 45, stale: 45 });
  assert.ok(linked.get <= INVOCATION_QUERIES, JSON.stringify(linked));
});

test("no cell of a read of the Brief holds more than one matter's values: the largest stays the same however many matters hold the longest values", async () => {
  const database = await it.install.database();
  const listed = await it.onScreen.call('brief_list');
  const ids = (listed.groups as { matters: Matter[] }[]).flatMap((group) => group.matters.map((matter) => matter.id));
  assert.ok(ids.length >= 5);
  // Every field the limits allow in use, each a text field holding its
  // longest value on every matter shown: a field already in use is removed
  // first, so all of them can.
  for (const field of ((await it.onScreen.call('field_list')).fields as Field[]).filter((one) => !one.archived)) {
    assert.equal((await it.onScreen.call('field_change', { field: field.id, version: field.version, archived: true })).result, 'changed');
  }
  const fields: Field[] = [];
  for (let n = 0; n < FIELD_LIMITS.live; n += 1) {
    fields.push((await it.onScreen.call('field_add', { name: `Long ${n}`, type: 'text' })).field as Field);
  }
  const longest = (count: number): Promise<number> => {
    const statements = ids.slice(0, count).flatMap((matter) =>
      fields.map((field) => database.prepare('INSERT OR REPLACE INTO brief_field_values (matter, field, value) VALUES (?, ?, ?)').bind(matter, field.id, 'v'.repeat(FIELD_LIMITS.value))),
    );
    return (async () => {
      await (database as unknown as D1Database).batch(statements as never);
      const store = await openStore(database as unknown as D1Database, PART_TABLES);
      let largest = 0;
      const measured: Store = {
        ...store,
        async rows(sql, ...values) {
          const found = await store.rows<Record<string, unknown>>(sql, ...values);
          for (const row of found) {
            for (const cell of Object.values(row)) {
              largest = Math.max(largest, typeof cell === 'string' ? cell.length : 0);
            }
          }
          return found as never;
        },
      };
      const answer = (await briefWork(measured).brief_list!({ caller: { kind: 'you', session: 'ab12' }, input: {}, now: new Date() })).answer;
      // The matters filled each hold every field's longest value.
      const values = answer.values as Record<string, Record<string, string>>;
      assert.deepEqual(ids.slice(0, count).map((matter) => Object.values(values[matter] ?? {}).filter((value) => value.length === FIELD_LIMITS.value).length), ids.slice(0, count).map(() => FIELD_LIMITS.live));
      return largest;
    })();
  };
  // One matter's values at most: 20 of 200 characters, each under its
  // field's ID, and the JSON around them, with one matter full or all.
  const bound = FIELD_LIMITS.live * (FIELD_LIMITS.value + 24) + 2;
  for (const count of [1, ids.length]) {
    const largest = await longest(count);
    assert.ok(largest <= bound, `${count} matters full: the largest cell is ${largest} characters`);
  }
});
