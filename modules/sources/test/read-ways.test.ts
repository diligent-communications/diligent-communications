// Reading mail through and opening the original on a running test install,
// with the real Gmail reader inside the runtime, the pretend Google and the
// pretend Gmail: through the three ways in, and a search of the whole install
// for every word of a pretend mail afterwards. The pretend Google and Gmail
// are functions inside the install: nothing is sent anywhere but this PC.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { Answer } from '../../../contracts/operation.ts';
import { connect } from '../../connections/test/helpers/connect.ts';
import { WORDS } from '../../connections/test/helpers/pretend-gmail.ts';
import { PRETEND_ACCOUNTS, PRETEND_ADDRESSES, pretendSetup } from '../../connections/test/helpers/pretend-google.ts';
import { madeUp, startInstall } from '../../host/test/helpers/local-install.ts';
import type { Install } from '../../host/test/helpers/local-install.ts';
import { agentConnection, commandLine, screen } from '../../host/test/helpers/ways.ts';
import { passReachEnds } from './helpers/mail-install.ts';
import type { Screen } from '../../host/test/helpers/ways.ts';
import { newAgent, sortAll } from '../../sorting/test/helpers/pretend-agent.ts';
import { MARKER, SENDER_MARK, SUBJECT_MARK, bodyOf, mailOf, senderOf, subjectOf } from './helpers/pretend-mails.ts';
import { wholeDatabase } from './helpers/pretend-mailbox.ts';

let install: Install;
let person: Screen;
const password = madeUp('password');
// Every answer but the hand-overs, which carry a mail's words to the agent.
const answers: Answer[] = [];

before(async () => {
  install = await startInstall({ pretendGoogle: true });
  person = screen(install);
  assert.equal((await person.call('password_set', { code: install.setupCode, password })).result, 'set');
});

after(async () => {
  await install?.close();
});

type Handed = { id: string; provider_id: string; words?: { sender: string; subject: string; body: string } };

async function kept(answer: Promise<Answer>): Promise<Answer> {
  const got = await answer;
  answers.push(got);
  return got;
}

// Connects a pretend mailbox and checks its mail until its look back is done.
async function connected(label: string, sub: string): Promise<string> {
  await connect(install, person, { label, ...pretendSetup(madeUp('secret')) }, sub);
  const account = ((await kept(person.call('account_list'))).accounts as { id: string; label: string }[]).find((one) => one.label === label)!.id;
  for (let times = 0; times < 6; times += 1) {
    await kept(person.call('mail_check', { account }));
    // An hour passing, for a look back that waits for its reach's end.
    await passReachEnds(await install.database());
    const status = (await kept(person.call('sort_status'))).accounts as { account: string; look_back: unknown; last_mail_attempt: { complete: boolean } | null }[];
    const mine = status.find((one) => one.account === account);
    if (mine?.look_back === null && mine.last_mail_attempt?.complete === true) {
      return account;
    }
  }
  throw new Error('The look back did not reach its end.');
}

test('a full sort of connected pretend mailboxes at full, in the running program, hands the agent each message whole, and every message ends with one outcome', async () => {
  await connected('Work', PRETEND_ACCOUNTS.work);
  await connected('Home', PRETEND_ACCOUNTS.home);
  const made = await kept(person.call('agent_create', { name: 'sorter', level: 'prepare' }));
  const agent = await agentConnection(install, String(made.token));
  try {
    const sorted = await sortAll(newAgent(), agent);
    // The pretend agent checks each body as it records it; the sender and the
    // subject are checked here, against the pretend mailbox's own.
    assert.equal(sorted.handed.length, 8);
    for (const message of sorted.handed as Handed[]) {
      const mail = mailOf({ account: '', provider_id: message.provider_id })!;
      assert.deepEqual(message.words, { sender: senderOf(mail), subject: subjectOf(mail), body: bodyOf(mail) });
    }
    assert.equal(sorted.receipt?.complete, true);
  } finally {
    await agent.close();
  }
  const waiting = (await (await install.database()).prepare('SELECT COUNT(*) AS waiting FROM sources_messages WHERE outcome IS NULL').all<{ waiting: number }>()).results[0]!.waiting;
  assert.equal(waiting, 0);
});

test("the body's rule holds inside the runtime: plain and HTML, HTML only, neither, another character set, and a mail too large", async () => {
  await connected('Yard', PRETEND_ACCOUNTS.shapes);
  const made = await kept(person.call('agent_create', { name: 'shapes', level: 'prepare' }));
  const agent = await agentConnection(install, String(made.token));
  try {
    const started = await kept(agent.call('sort_start'));
    const run = (started.run as { id: string }).id;
    const next = await agent.call('sort_next', { run });
    const sender = `Ines Varga <ines@${WORDS.sender}>`;
    assert.deepEqual(Object.fromEntries((next.messages as Handed[]).map((message) => [message.provider_id, message.words])), {
      'ps-both': { sender, subject: `Yard note 0 ${WORDS.subject}`, body: `The lime delivery is on Tuesday. ${WORDS.body}` },
      'ps-html': { sender, subject: `Yard note 1 ${WORDS.subject}`, body: 'Bring the ladder.\n\nThe gate code is 4471.\n\nSeen in the HTML part only.' },
      'ps-none': { sender, subject: `Yard note 2 ${WORDS.subject}`, body: '' },
      'ps-latin': { sender, subject: `Yard note 3 ${WORDS.subject}`, body: 'Café crème, à côté du dépôt.' },
      'ps-huge': { sender, subject: `Yard note 4 ${WORDS.subject}`, body: `Here's the price list you asked for, with this year's rates. ${WORDS.snippet}` },
    });
    for (const message of next.messages as Handed[]) {
      assert.equal((await kept(agent.call('sort_record', { run, message: message.id, outcome: 'no_action' }))).result, 'recorded');
    }
    assert.equal((await kept(agent.call('sort_finish', { run }))).result, 'receipt');
  } finally {
    await agent.close();
  }
});

test('source_open from the screen and the command line gives the address to open; on the agent connection it is refused', async () => {
  const database = await install.database();
  const linked = (await database.prepare("SELECT id, account, provider_id FROM sources_messages WHERE outcome = 'linked' ORDER BY provider_id LIMIT 1").all<{ id: string; account: string; provider_id: string }>()).results[0]!;
  const accounts = (await kept(person.call('account_list'))).accounts as { id: string; address: string }[];
  const address = accounts.find((one) => one.id === linked.account)!.address;
  assert.ok(Object.values(PRETEND_ADDRESSES).includes(address));
  const expected = `https://mail.google.com/mail/?authuser=${address.replace('@', '%40')}#all/${linked.provider_id}`;
  const onScreen = await kept(person.call('source_open', { message: linked.id }));
  assert.deepEqual([onScreen.result, onScreen.address], ['open_this', expected]);
  const cli = commandLine(install);
  assert.equal((await cli.call('sign_in', { password })).result, 'signed_in');
  const fromCli = await kept(cli.call('source_open', { message: linked.id }));
  assert.deepEqual([fromCli.result, fromCli.address], ['open_this', expected]);
  assert.equal((await kept(cli.call('source_open', { message: 'ffffffffffffffff' }))).result, 'unknown_message');
  // An agent, at either level, is refused on its connection.
  for (const level of ['read', 'prepare']) {
    const made = await kept(person.call('agent_create', { name: `opener-${level}`, level }));
    const agent = await agentConnection(install, String(made.token));
    try {
      assert.equal((await kept(agent.call('source_open', { message: linked.id }))).result, 'not_allowed');
    } finally {
      await agent.close();
    }
  }
  // The matter's message says it is still at its source.
  const matter = (await database.prepare("SELECT matter FROM links WHERE message = ? AND state <> 'removed'").bind(linked.id).all<{ matter: string }>()).results[0]!.matter;
  const got = await kept(person.call('matter_get', { matter }));
  assert.deepEqual((got.messages as { message: string; reachable: string }[]).map((message) => [message.message, message.reachable]), [[linked.id, 'yes']]);
});

test('after the reads and the opens, no word of a pretend mail is in the database, a kept answer, the activity record or the logs', async () => {
  const everything = [await wholeDatabase(await install.database()), JSON.stringify(answers), JSON.stringify(await person.call('activity_list', { limit: 200 })), install.logs()].join('\n');
  for (const [kind, marker] of [...Object.entries(WORDS), ['marker', MARKER], ['sender', SENDER_MARK], ['subject', SUBJECT_MARK]]) {
    assert.equal(everything.includes(marker!), false, `the ${kind} marker`);
  }
  for (const word of ['lime delivery', 'Bring the ladder', 'Café crème', 'price list you asked', 'Seen in the HTML part']) {
    assert.equal(everything.includes(word), false, word);
  }
  assert.ok(everything.includes('ps-huge') && everything.includes('pm-work-0001'));
});
