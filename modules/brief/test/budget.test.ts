// What one agent's batch of Brief reads costs the database, counted as the
// host counts a whole invocation: from its first query, the opening of the
// tables included, through every call of the batch.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { Field } from '../../../contracts/field.ts';
import type { Matter } from '../../../contracts/matter.ts';
import { openAccess } from '../../access/src/access.ts';
import { PART_TABLES, partsWork } from '../../host/src/parts.ts';
import { madeUp } from '../../host/test/helpers/local-install.ts';
import { openDoor } from '../../operations/src/door.ts';
import { noReaderYet } from '../../sources/src/sources.ts';
import { openStore } from '../../store/src/store.ts';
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

// The queries one request makes that carries `BATCH` reads of the Brief and of
// one matter as an agent, as the host runs it: tables opened, the caller
// identified, each call through the door.
async function batch(token: string, matter: string): Promise<{ list: number; get: number }> {
  const database = (await it.install.database()) as unknown as D1Database;
  const counts = { list: 0, get: 0 };
  for (const [operation, input] of [['brief_list', {}], ['matter_get', { matter }]] as const) {
    const store = await openStore(database, PART_TABLES);
    const access = openAccess({ store, setupCode: madeUp('setup-code') });
    const door = openDoor({ store, work: partsWork(store, access, noReaderYet) });
    const { caller, seen } = await access.identify({ session: null, token });
    for (let call = 0; call < BATCH; call += 1) {
      assert.notEqual((await door.run(caller, operation, input, seen)).answer.result, 'unavailable');
    }
    counts[operation === 'brief_list' ? 'list' : 'get'] = store.queries!();
  }
  return counts;
}

test('a batch of seven reads of a full Brief, or of one matter, stays inside the invocation\'s 50 queries, with no field and with fields that hold values', async () => {
  const token = String((await it.onScreen.call('agent_create', { name: 'counted', level: 'read' })).token);
  const matter = it.brief.matters.water!;
  // The agent is seen once, so its later requests note nothing.
  await batch(token, matter);
  const none = await batch(token, matter);
  const field = (await it.onScreen.call('field_add', { name: 'Budget', type: 'number' })).field as Field;
  const { version } = (await it.onScreen.call('matter_get', { matter })).matter as Matter;
  assert.equal((await it.onScreen.call('matter_field_set', { matter, version, field: field.id, field_version: field.version, value: '12' })).result, 'changed');
  const some = await batch(token, matter);
  // The fields and their values cost no read of their own, whether there are
  // any or not.
  assert.deepEqual(some, none);
  assert.ok(none.list <= INVOCATION_QUERIES && none.get <= INVOCATION_QUERIES, JSON.stringify(none));
});
