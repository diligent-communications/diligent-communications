// Organising mail on a running test install, with the real Gmail client inside
// the runtime and the pretend Google and Gmail: from the screen and the
// command line, never from an agent's connection; and an install whose
// database was made before mail could be changed, with a mailbox connected,
// which reads as before and answers needs_wider_permission until the mailbox
// is signed in again. The pretend Google and Gmail are functions inside the
// install: nothing is sent anywhere but this PC.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { connect } from '../../connections/test/helpers/connect.ts';
import { PRETEND_ACCOUNTS, pretendAllow, pretendSetup } from '../../connections/test/helpers/pretend-google.ts';
import { returnFromGoogle } from '../../connections/test/helpers/connect.ts';
import { PART_TABLES } from '../../host/src/parts.ts';
import { madeUp, startInstall } from '../../host/test/helpers/local-install.ts';
import type { Install } from '../../host/test/helpers/local-install.ts';
import { agentConnection, commandLine, screen } from '../../host/test/helpers/ways.ts';
import type { Screen } from '../../host/test/helpers/ways.ts';
import { openStore } from '../../store/src/store.ts';

const installs: Install[] = [];

after(async () => {
  await Promise.all(installs.map((install) => install.close()));
});

const password = madeUp('password');

async function readyInstall(): Promise<{ install: Install; person: Screen; account: string }> {
  const install = await startInstall({ pretendGoogle: true });
  installs.push(install);
  const person = screen(install);
  assert.equal((await person.call('password_set', { code: install.setupCode, password })).result, 'set');
  await connect(install, person, { label: 'Work', ...pretendSetup(madeUp('secret')) }, PRETEND_ACCOUNTS.work);
  const account = ((await person.call('account_list')).accounts as { id: string; label: string }[]).find((one) => one.label === 'Work')!.id;
  return { install, person, account };
}

async function inbox(person: Screen, account: string): Promise<string[]> {
  const listed = await person.call('mail_list', { account, place: 'inbox' });
  assert.equal(listed.result, 'listed', JSON.stringify(listed));
  return listed.order as string[];
}

test('the person changes mail from the screen and the command line; an agent on its connection is not allowed at any level', async () => {
  const { install, person, account } = await readyInstall();
  const before = await inbox(person, account);
  assert.ok(before.length >= 2);
  const [first, second] = before as [string, string];

  const archived = await person.call('mail_change', { account, threads: first, change: 'archive', request_id: crypto.randomUUID() });
  assert.equal(archived.result, 'changed', JSON.stringify(archived));
  assert.deepEqual(archived.threads, [{ thread: first, outcome: 'done' }]);
  assert.equal((await inbox(person, account)).includes(first), false);

  const cli = commandLine(install);
  assert.equal((await cli.call('sign_in', { password })).result, 'signed_in');
  const back = await cli.call('mail_change', { account, threads: `${first},${second}`, change: 'inbox', request_id: crypto.randomUUID() });
  assert.equal(back.result, 'changed', JSON.stringify(back));
  assert.deepEqual(back.threads, [
    { thread: first, outcome: 'done' },
    { thread: second, outcome: 'done' },
  ]);
  assert.ok((await inbox(person, account)).includes(first));

  for (const level of ['prepare', 'read']) {
    const made = await person.call('agent_create', { name: `sorter-${level}`, level });
    const agent = await agentConnection(install, String(made.token));
    try {
      const tried = await agent.call('mail_change', { account, threads: second, change: 'archive', request_id: crypto.randomUUID() });
      assert.equal(tried.result, 'not_allowed', level);
    } finally {
      await agent.close();
    }
  }
  assert.ok((await inbox(person, account)).includes(second), 'no agent changed anything');

  // Each change left one line on its mailbox; each refused one, one of its own.
  const lines = ((await person.call('activity_list', { limit: 200 })).entries as { operation: string; on: string | null; result: string }[]).filter((line) => line.operation === 'mail_change');
  assert.deepEqual(
    lines.map((line) => `${line.result} ${line.on}`).sort(),
    [`changed account:${account}`, `changed account:${account}`, 'not_allowed null', 'not_allowed null'],
  );
});

test('a database made before mail could be changed, with a mailbox connected, gains the step on its next request: reading works, and a change answers needs_wider_permission until the mailbox is signed in again', async () => {
  const { install, person, account } = await readyInstall();
  const database = await install.database();
  // Make the database as an install before this change made it: no
  // `can_change` column, none of the connections steps from its step on (the
  // Calendar and Contacts grant tables among them), and no record of those steps. The
  // column's own check goes with it.
  const steps = PART_TABLES.find((tables) => tables.part === 'connections')!.steps.findIndex((step) => String(step).includes('ADD COLUMN can_change')) + 1;
  await database.prepare('ALTER TABLE connections_accounts DROP COLUMN can_change').run();
  await database.prepare('DROP TABLE connections_calendar').run();
  await database.prepare('DROP TABLE connections_contacts').run();
  await database.prepare("DELETE FROM store_upgrades WHERE part = 'connections' AND step >= ?").bind(steps).run();
  const columnsOf = async (on: D1Database) =>
    (await on.prepare("SELECT name, type, \"notnull\", dflt_value, pk FROM pragma_table_info('connections_accounts') ORDER BY cid").all()).results;
  // The same table an install made with the steps before this one has.
  const earlier = await startInstall();
  installs.push(earlier);
  const earlierDatabase = (await earlier.database()) as unknown as D1Database;
  await openStore(earlierDatabase, PART_TABLES.map((tables) => (tables.part === 'connections' ? { part: tables.part, steps: tables.steps.slice(0, steps - 1) } : tables)));
  assert.deepEqual(await columnsOf(database as unknown as D1Database), await columnsOf(earlierDatabase));

  // The next request applies the step: the mailbox reads, and cannot be changed.
  const order = await inbox(person, account);
  assert.ok(order.length >= 1);
  const [row] = (await database.prepare('SELECT can_change, state FROM connections_accounts WHERE id = ?').bind(account).all<{ can_change: number; state: string }>()).results;
  assert.deepEqual({ ...row }, { can_change: 0, state: 'connected' });
  const refused = await person.call('mail_change', { account, threads: order[0], change: 'archive', request_id: crypto.randomUUID() });
  assert.equal(refused.result, 'needs_wider_permission', JSON.stringify(refused));
  assert.equal(String(refused.description).includes('Sign it in to Google again'), true);
  assert.ok((await inbox(person, account)).includes(order[0]!), 'nothing was changed');

  // Signed in again, granting what is now asked, it can.
  const start = await person.call('account_connect_start', { account });
  assert.equal((await returnFromGoogle(install, pretendAllow(String(start.address), { as: PRETEND_ACCOUNTS.work }))).location, '/#/accounts?returned=connected');
  const changed = await person.call('mail_change', { account, threads: order[0], change: 'archive', request_id: crypto.randomUUID() });
  assert.equal(changed.result, 'changed', JSON.stringify(changed));
  assert.equal((await inbox(person, account)).includes(order[0]!), false);
});
