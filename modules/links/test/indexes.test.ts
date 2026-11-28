// The two rules the links table keeps by itself, each proved alone: a
// message is in force on one matter at most, and a person once on a matter at
// most. Rows are written straight into a test install's database, past every
// guard in the code, so that only the index stands in the way.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { Link } from '../../../contracts/link.ts';
import { startInstall } from '../../host/test/helpers/local-install.ts';
import type { Database, Install } from '../../host/test/helpers/local-install.ts';
import { PART_TABLES } from '../../host/src/parts.ts';
import { openStore } from '../../store/src/store.ts';
import { linkWrite, linksTables, newLinkId, personLinksOfMatter, stillPersonLinks } from '../src/links.ts';

let install: Install;
let database: Database;

before(async () => {
  install = await startInstall();
  // The install's tables are made by its first request.
  await install.fetch('/api/whoami', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  database = await install.database();
});

after(async () => {
  await install?.close();
});

const at = '2026-11-20T12:00:00.000Z';

function messageLink(matter: string, message: string, state: Link['state'] = 'active'): Link {
  const removed = state === 'removed';
  return {
    id: newLinkId(),
    kind: 'message',
    matter,
    message,
    person: null,
    state,
    made_by: 'agent:4f2a',
    made_at: at,
    accepted_by: null,
    accepted_at: null,
    removed_by: removed ? 'you' : null,
    removed_at: removed ? at : null,
    quote: 'A made-up quote.',
    sender: 'A made-up sender',
    sent_at: at,
  };
}

function personLink(matter: string, person: string, state: Link['state'] = 'proposed'): Link {
  const removed = state === 'removed';
  return { ...messageLink(matter, 'unused', state), kind: 'person', message: null, person, quote: null, sender: null, sent_at: null, removed_by: removed ? 'you' : null, removed_at: removed ? at : null };
}

// Writes one link by itself. True when the table took it.
async function written(link: Link): Promise<boolean> {
  const write = linkWrite(link);
  try {
    await database.prepare(write.sql).bind(...write.values).run();
    return true;
  } catch (error) {
    assert.ok(error instanceof Error && error.message.includes('UNIQUE constraint failed'), String(error));
    return false;
  }
}

test('the table itself refuses a second link in force for one message, on any matter, and takes one once the first is removed', async () => {
  assert.ok(linksTables.steps.some((step) => step.includes('CREATE UNIQUE INDEX links_message_in_force ON links (message)')));
  assert.equal(await written(messageLink('matter1', 'message1')), true);
  // The same message in force again: on another matter, and on the same one.
  assert.equal(await written(messageLink('matter2', 'message1')), false);
  assert.equal(await written(messageLink('matter1', 'message1')), false);
  // Another message is another matter of course.
  assert.equal(await written(messageLink('matter2', 'message2')), true);
  // A removed link is not in force: it stands beside one that is, as a moved message's does.
  assert.equal(await written(messageLink('matter3', 'message1', 'removed')), true);
  await database.prepare("UPDATE links SET state = 'removed', removed_by = 'you', removed_at = ? WHERE message = 'message1' AND state = 'active'").bind(at).run();
  assert.equal(await written(messageLink('matter2', 'message1')), true);
  const inForce = (await database.prepare("SELECT matter FROM links WHERE message = 'message1' AND state <> 'removed'").all<{ matter: string }>()).results;
  assert.deepEqual(inForce, [{ matter: 'matter2' }]);
});

test('the table itself refuses a second link in force for one person on one matter, proposed or accepted, and takes one once the first is removed', async () => {
  assert.ok(linksTables.steps.some((step) => step.includes('CREATE UNIQUE INDEX links_person_in_force ON links (matter, person)')));
  assert.equal(await written(personLink('matter4', 'person1')), true);
  assert.equal(await written(personLink('matter4', 'person1')), false);
  assert.equal(await written(personLink('matter4', 'person1', 'active')), false);
  // The same person on another matter, and another person on this one.
  assert.equal(await written(personLink('matter5', 'person1')), true);
  assert.equal(await written(personLink('matter4', 'person2')), true);
  // A removed link is not in force.
  assert.equal(await written(personLink('matter4', 'person1', 'removed')), true);
  await database.prepare("UPDATE links SET state = 'removed', removed_by = 'you', removed_at = ? WHERE matter = 'matter4' AND person = 'person1' AND state <> 'removed'").bind(at).run();
  assert.equal(await written(personLink('matter4', 'person1')), true);
});

test('a write that rests on how many people a matter has lands only while it has that many, and they are read in one query whatever else the matter holds', async () => {
  const count = async (matter: string) => (await database.prepare("SELECT COUNT(*) AS links FROM links WHERE matter = ? AND kind = 'person'").bind(matter).all<{ links: number }>()).results[0]!.links;
  const inForce = async (matter: string) =>
    (await database.prepare("SELECT COUNT(*) AS links FROM links WHERE matter = ? AND kind = 'person' AND state <> 'removed'").bind(matter).all<{ links: number }>()).results[0]!.links;
  const lands = async (matter: string, links: number, notRemoved?: number) => {
    const guard = stillPersonLinks(matter, links, notRemoved ?? (await inForce(matter)));
    try {
      await database.prepare(guard.sql).bind(...guard.values).run();
      return true;
    } catch {
      return false;
    }
  };
  assert.equal(await written(personLink('matter6', 'person1')), true);
  const now = await count('matter6');
  assert.equal(await lands('matter6', now), true);
  assert.equal(await lands('matter6', now + 1), false);
  // A link marked removed is still counted, because no link is ever deleted.
  // But it is no longer in force: a write that read the person as on the
  // matter does not land once the person has been taken off.
  const wasInForce = await inForce('matter6');
  await database.prepare("UPDATE links SET state = 'removed', removed_by = 'you', removed_at = ? WHERE matter = 'matter6'").bind(at).run();
  assert.equal(await lands('matter6', now, wasInForce), false);
  assert.equal(await lands('matter6', now, wasInForce - 1), true);
  assert.equal(await lands('matter6', now), true);
  assert.equal(await written(personLink('matter6', 'person1')), true);
  assert.equal(await lands('matter6', now), false);

  // A message link is not counted, and is not read with the people.
  assert.equal(await written(messageLink('matter6', 'message6')), true);
  assert.equal(await lands('matter6', now + 1), true);
  let queries = 0;
  const store = await openStore(database as unknown as D1Database, PART_TABLES);
  const counted = { ...store, rows: <Row>(sql: string, ...values: (string | number | null)[]) => ((queries += 1), store.rows<Row>(sql, ...values)) };
  const people = await personLinksOfMatter(counted, 'matter6', 10);
  assert.deepEqual([queries, people.length, people.every((link) => link.kind === 'person')], [1, 2, true]);
  assert.equal((await personLinksOfMatter(counted, 'matter6', 1)).length, 1);
});
