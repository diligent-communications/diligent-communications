// The order within a group of the Brief: the matter that has waited longest
// on the Brief this time is first.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { Matter } from '../../../contracts/matter.ts';
import type { Answer } from '../../../contracts/operation.ts';
import { loadMails } from '../../sources/test/helpers/pretend-mailbox.ts';
import { LATER } from '../../sources/test/helpers/pretend-mails.ts';
import { startBriefInstall } from './helpers/brief-install.ts';
import type { BriefInstall } from './helpers/brief-install.ts';

let it: BriefInstall;

before(async () => {
  it = await startBriefInstall();
});

after(async () => {
  await it?.close();
});

function money(listed: Answer): string[] {
  const group = (listed.groups as { kind: string; matters: Matter[] }[]).find((one) => one.kind === 'money')!;
  return group.matters.map((matter) => matter.title);
}

const LUMBER = 'Pellworth Lumber invoice 2093';
const WATER = 'Water bill for November';
const DEPOSIT = 'Deposit for the Halvik porch';
const REFUND = 'Refund for the returned tile saw';

async function set(label: string, to: string, until?: string): Promise<void> {
  const answer = await it.onScreen.call('matter_set_state', until === undefined ? { matter: it.brief.matters[label], to } : { matter: it.brief.matters[label], to, until });
  assert.equal(answer.result, 'changed');
  // The next change is at a later moment.
  await new Promise((resolve) => setTimeout(resolve, 5));
}

test('a matter that comes back onto the Brief has waited since it came back, and a later message does not move one that is already there', async () => {
  // As made: the one made earliest has waited longest.
  assert.deepEqual(money(await it.onScreen.call('brief_list')), [LUMBER, WATER, DEPOSIT]);

  // Marked waiting and put back: it has waited since it was put back.
  await set('lumber', 'waiting');
  assert.deepEqual(money(await it.onScreen.call('brief_list', { show: 'waiting' })), [REFUND, LUMBER]);
  await set('lumber', 'open');
  assert.deepEqual(money(await it.onScreen.call('brief_list')), [WATER, DEPOSIT, LUMBER]);

  // Done and reopened: since it was reopened.
  await set('water', 'done');
  await set('water', 'open');
  assert.deepEqual(money(await it.onScreen.call('brief_list')), [DEPOSIT, LUMBER, WATER]);

  // Snoozed and returned: since the snooze's own time, not since it was set.
  await set('lumber', 'snoozed', new Date(Date.now() + 86_400_000).toISOString());
  assert.deepEqual(money(await it.onScreen.call('brief_list')), [DEPOSIT, WATER]);
  const database = await it.install.database();
  const returned = new Date(Date.now() - 3_600_000).toISOString();
  await database.prepare('UPDATE brief_matters SET snoozed_until = ? WHERE id = ?').bind(returned, it.brief.matters.lumber).run();
  // It returned an hour ago: after the deposit was made, and before the water
  // bill was reopened.
  assert.deepEqual(money(await it.onScreen.call('brief_list')), [DEPOSIT, LUMBER, WATER]);

  // A later message on a matter that is already on the Brief does not move
  // it. An agent links one to the first matter in the group and changes it.
  assert.equal((await it.onScreen.call('settings_set', { handover_level: 'reference' })).result, 'changed');
  const ids = await loadMails(database, [LATER.landed]);
  const started = await it.preparer.call('sort_start');
  assert.equal(started.result, 'started');
  const run = (started.run as { id: string }).id;
  assert.equal((await it.preparer.call('sort_next', { run })).result, 'messages');
  const recorded = await it.preparer.call('sort_record', {
    run,
    message: ids.landed,
    outcome: 'linked',
    matter: it.brief.matters.deposit,
    latest_update: 'A later mail asks whether the work can start a week later.',
    quote: 'One more thing: can the fence start a week later than we said?',
    sender: 'Odalys Ferrant',
  });
  assert.equal(recorded.result, 'recorded');
  assert.deepEqual(money(await it.onScreen.call('brief_list')), [DEPOSIT, LUMBER, WATER]);
  // The same order from every way in.
  assert.deepEqual(money(await it.atCommandLine.call('brief_list')), [DEPOSIT, LUMBER, WATER]);
  assert.deepEqual(money(await it.reader.call('brief_list')), [DEPOSIT, LUMBER, WATER]);
});
