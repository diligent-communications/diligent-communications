// The mail check on a running test install with the pretend Google and the
// pretend Gmail, through the three ways in and the schedule, and a search of
// the whole install for every word of a pretend mail afterwards. The pretend
// Google and Gmail are functions inside the install: nothing is sent anywhere
// but this PC.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { Answer } from '../../../contracts/operation.ts';
import { connect } from '../../connections/test/helpers/connect.ts';
import { WORDS } from '../../connections/test/helpers/pretend-gmail.ts';
import { PRETEND_ACCOUNTS, pretendSetup } from '../../connections/test/helpers/pretend-google.ts';
import { madeUp, startInstall } from '../../host/test/helpers/local-install.ts';
import type { Install } from '../../host/test/helpers/local-install.ts';
import { agentConnection, commandLine, screen } from '../../host/test/helpers/ways.ts';
import { passReachEnds } from './helpers/mail-install.ts';
import type { Screen } from '../../host/test/helpers/ways.ts';
import { wholeDatabase } from './helpers/pretend-mailbox.ts';

let install: Install;
let person: Screen;
const password = madeUp('password');
const answers: Answer[] = [];

before(async () => {
  install = await startInstall({ pretendGoogle: true });
  person = screen(install);
  assert.equal((await person.call('password_set', { code: install.setupCode, password })).result, 'set');
});

after(async () => {
  await install?.close();
});

type Entry = { account: string; result: string; noticed: number; complete: boolean };
type Status = { account: string; last_mail_check: { at: string; by: string } | null; last_mail_attempt: { at: string; result: string; complete: boolean; by: string } | null };

async function kept(answer: Promise<Answer>): Promise<Answer> {
  const got = await answer;
  answers.push(got);
  return got;
}

test('the person checks mail from the screen and the command line; an agent is refused on its connection; a Read agent sees the last check', async () => {
  await connect(install, person, { label: 'Work', ...pretendSetup(madeUp('secret')) }, PRETEND_ACCOUNTS.work);
  await connect(install, person, { label: 'Home', ...pretendSetup(madeUp('secret')) }, PRETEND_ACCOUNTS.home);
  const accounts = (await person.call('account_list')).accounts as { id: string; label: string }[];
  const [work, home] = ['Work', 'Home'].map((label) => accounts.find((account) => account.label === label)!.id);

  // From the screen, until each mailbox's look back reaches its end: the work
  // mailbox has five pretend mails, and an old one and spam that are not
  // noticed; the home mailbox has three, and a draft that is not noticed.
  const noticed = new Map([[work, 0], [home, 0]]);
  const done = new Set<string>();
  let screenCalls = 0;
  while (done.size < 2) {
    screenCalls += 1;
    assert.ok(screenCalls <= 6, 'the look backs reach their end');
    const onScreen = await kept(person.call('mail_check'));
    // An hour passing, for a look back that waits for its reach's end.
    await passReachEnds(await install.database());
    assert.equal(onScreen.result, 'checked');
    for (const entry of onScreen.entries as Entry[]) {
      assert.equal(entry.result, 'checked');
      noticed.set(entry.account, noticed.get(entry.account)! + entry.noticed);
    }
    // A mailbox is done when its later pass is and no look back is under way.
    const status = await kept(person.call('sort_status'));
    for (const one of status.accounts as (Status & { look_back: unknown })[]) {
      if (one.last_mail_attempt?.complete === true && one.look_back === null) {
        done.add(one.account);
      }
    }
  }
  assert.deepEqual([noticed.get(work), noticed.get(home)], [5, 3]);

  // From the command line, signed in as the person: nothing new.
  const cli = commandLine(install);
  assert.equal((await cli.call('sign_in', { password })).result, 'signed_in');
  const fromCli = await kept(cli.call('mail_check', { account: work }));
  assert.equal(fromCli.result, 'checked');
  assert.deepEqual((fromCli.entries as Entry[]).map((entry) => [entry.account, entry.result, entry.noticed]), [[work, 'checked', 0]]);

  // An agent may not check mail, at either level, on its connection.
  for (const level of ['read', 'prepare']) {
    const made = await kept(person.call('agent_create', { name: `${level}-agent`, level }));
    const agent = await agentConnection(install, String(made.token));
    try {
      assert.equal((await kept(agent.call('mail_check'))).result, 'not_allowed');
      if (level === 'read') {
        // It sees the last mail check of each mailbox in sort_status.
        const status = await kept(agent.call('sort_status'));
        const mine = (status.accounts as Status[]).filter((one) => one.account === work || one.account === home);
        assert.equal(mine.length, 2);
        for (const one of mine) {
          assert.equal(one.last_mail_check?.by, 'you');
          assert.deepEqual([one.last_mail_attempt?.result, one.last_mail_attempt?.complete], ['checked', true]);
        }
      }
    } finally {
      await agent.close();
    }
  }
  const lines = (await person.call('activity_list', { limit: 200 })).entries as { who: string; operation: string; result: string; on: string | null }[];
  assert.deepEqual(
    lines.filter((line) => line.operation === 'mail_check').map((line) => [line.who.startsWith('agent:') ? 'agent' : line.who, line.result, line.on]).reverse(),
    [...Array.from({ length: screenCalls }, () => ['you', 'checked', null]), ['you', 'checked', `account:${work}`], ['agent', 'not_allowed', null], ['agent', 'not_allowed', null]],
  );
});

test('the schedule checks every connected mailbox as diligent through the running program, with no activity line', async () => {
  const before = ((await person.call('activity_list', { limit: 200 })).entries as unknown[]).length;
  // A time on the 15-minute interval, an hour from now so it is later than every check so far.
  const at = new Date(Math.ceil((Date.now() + 3_600_000) / 900_000) * 900_000);
  await install.scheduled(at);
  const status = (await kept(person.call('sort_status'))).accounts as Status[];
  const checked = status.filter((one) => one.last_mail_check !== null);
  assert.equal(checked.length, 2);
  assert.ok(checked.every((one) => one.last_mail_check!.by === 'diligent' && one.last_mail_attempt!.by === 'diligent'), JSON.stringify(checked));
  assert.equal(((await person.call('activity_list', { limit: 200 })).entries as unknown[]).length, before);
  // Off the interval, it checks nothing.
  const off = new Date(at.getTime() + 5 * 60_000);
  const times = status.map((one) => one.last_mail_attempt?.at);
  await install.scheduled(off);
  assert.deepEqual(((await person.call('sort_status')).accounts as Status[]).map((one) => one.last_mail_attempt?.at), times);
});

test('after checks of every kind, no word of a pretend mail is in the database, an answer, the activity record or the logs', async () => {
  const database = await install.database();
  const everything = [await wholeDatabase(database), JSON.stringify(answers), JSON.stringify(await person.call('activity_list', { limit: 200 })), install.logs()].join('\n');
  for (const [kind, marker] of Object.entries(WORDS)) {
    assert.equal(everything.includes(marker), false, `the ${kind} marker`);
  }
  // The check did run, and noticed mail by its IDs.
  assert.ok(everything.includes('pm-work-0001') && everything.includes('pm-home-0001'));
  assert.equal(everything.includes('pw-spam-0001'), false, 'spam is not noticed');
  assert.equal(everything.includes('ph-draft-0001'), false, 'a draft is not noticed');
  assert.equal(everything.includes('pw-old-0001'), false, 'mail older than the reach is not noticed');
});
