// The order within a group of the Brief: the matter that has waited longest
// is first, counted from when it came back onto the Brief.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { BriefLine } from '../../../contracts/brief-line.ts';
import type { Matter } from '../../../contracts/matter.ts';
import { isUtcTime } from '../../../contracts/record-fields.ts';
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

// The titles of the money group, in order. Every group of the answer is also
// checked: the time each matter's line says it has waited since goes up, in
// the order the group gives, so its place and its wait never disagree.
function money(listed: Answer): string[] {
  const groups = listed.groups as { kind: string; matters: Matter[] }[];
  const lines = listed.lines as Record<string, BriefLine>;
  for (const { kind, matters } of groups) {
    const since = matters.map((matter) => lines[matter.id]!.since);
    assert.ok(since.every((at) => isUtcTime(at)), kind);
    assert.deepEqual(since, [...since].sort(), `${kind}: the wait goes up in the order of the group`);
  }
  const group = groups.find((one) => one.kind === 'money')!;
  return group.matters.map((matter) => matter.title);
}

const sinceOf = (listed: Answer, label: string): string => (listed.lines as Record<string, BriefLine>)[it.brief.matters[label]!]!.since;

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

test('a matter that comes back onto the Brief has waited since it came back: put back by the person, from that moment, and reopened by a sort, from the message that reopened it; a later message does not move one that is already there', async () => {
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
  const back = await it.onScreen.call('brief_list');
  assert.deepEqual(money(back), [DEPOSIT, LUMBER, WATER]);
  // Its line says it has waited since the snooze's own time.
  assert.equal(sinceOf(back, 'lumber'), returned);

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

  // Reopened by a sort: it counts from the message that reopened it, not from
  // the moment of the record. The water bill is done, as of two hours ago. A
  // mail that happened 90 minutes ago is linked to it now, which reopens it.
  // It has waited since that mail: longer than the lumber invoice, which
  // returned an hour ago. Reopened by the person, above, it came last.
  await set('water', 'done');
  await database.prepare('UPDATE brief_matters SET state_as_of = ? WHERE id = ?').bind(new Date(Date.now() - 2 * 3_600_000).toISOString(), it.brief.matters.water).run();
  const happened = new Date(Date.now() - 90 * 60_000);
  const later = await loadMails(database, [LATER.settled], new Date(happened.getTime() + LATER.settled.hoursAgo * 3_600_000), new Date());
  assert.equal((await it.preparer.call('sort_next', { run })).result, 'messages');
  const reopened = await it.preparer.call('sort_record', {
    run,
    message: later.settled,
    outcome: 'linked',
    matter: it.brief.matters.water,
    quote: 'A line from the later mail.',
    sender: 'Lower Tamsin Water District',
  });
  assert.deepEqual([reopened.result, reopened.reopened], ['recorded', true]);
  const reopenedBrief = await it.onScreen.call('brief_list');
  assert.deepEqual(money(reopenedBrief), [DEPOSIT, WATER, LUMBER]);
  // Its line says it has waited since that mail happened.
  assert.equal(sinceOf(reopenedBrief, 'water'), happened.toISOString());
  // The same order from every way in.
  assert.deepEqual(money(await it.atCommandLine.call('brief_list')), [DEPOSIT, WATER, LUMBER]);
  assert.deepEqual(money(await it.reader.call('brief_list')), [DEPOSIT, WATER, LUMBER]);
});
