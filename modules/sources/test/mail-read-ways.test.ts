// The Mail tab's reads on a running test install, with the real Gmail client
// inside the runtime, the pretend Google and the pretend Gmail, through the
// three ways in, and a search of the whole install afterwards. The pretend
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
import type { Screen } from '../../host/test/helpers/ways.ts';
import { MARKER, SENDER_MARK, SUBJECT_MARK } from './helpers/pretend-mails.ts';
import { wholeDatabase } from './helpers/pretend-mailbox.ts';

let install: Install;
let person: Screen;
let account: string;
const password = madeUp('password');
const answers: Answer[] = [];

async function kept(answer: Promise<Answer>): Promise<Answer> {
  const got = await answer;
  answers.push(got);
  return got;
}

before(async () => {
  install = await startInstall({ pretendGoogle: true });
  person = screen(install);
  assert.equal((await person.call('password_set', { code: install.setupCode, password })).result, 'set');
  await connect(install, person, { label: 'Work', ...pretendSetup(madeUp('secret')) }, PRETEND_ACCOUNTS.work);
  account = ((await person.call('account_list')).accounts as { id: string; label: string }[]).find((one) => one.label === 'Work')!.id;
});

after(async () => {
  await install?.close();
});

type Message = { id: string; read: string; text?: string; html?: string | null };

test('the screen, the command line and an agent at full read the same page and the same conversation; only the screen is given HTML', async () => {
  const onScreen = await kept(person.call('mail_list', { account, place: 'inbox' }));
  assert.equal(onScreen.result, 'listed');
  const order = onScreen.order as string[];
  assert.ok(order.length >= 3, 'the pretend mailbox has conversations in its inbox');
  assert.equal((onScreen.rows as unknown[]).length, order.length);
  const thread = order[0]!;
  const shown = await kept(person.call('thread_get', { account, thread, formatted: true }));
  const opened = (shown.messages as Message[]).filter((message) => message.read === 'read');
  assert.ok(opened.length >= 1);
  assert.ok(opened.every((message) => 'html' in message));

  const cli = commandLine(install);
  assert.equal((await cli.call('sign_in', { password })).result, 'signed_in');
  const fromCli = await kept(cli.call('mail_list', { account, place: 'inbox' }));
  assert.deepEqual(fromCli.order, order);
  assert.equal((await kept(cli.call('mail_labels', { account }))).result, 'labels');

  const made = await kept(person.call('agent_create', { name: 'mail-reader', level: 'prepare' }));
  const agent = await agentConnection(install, String(made.token));
  try {
    const listed = await kept(agent.call('mail_list', { account, place: 'inbox' }));
    assert.deepEqual(listed.order, order);
    const got = await kept(agent.call('thread_get', { account, thread, formatted: true }));
    const read = (got.messages as Message[]).filter((message) => message.read === 'read');
    assert.deepEqual(read.map((message) => message.text), opened.map((message) => message.text));
    assert.ok(read.every((message) => !('html' in message)), 'an agent is never given HTML');
    assert.equal((await kept(agent.call('mail_changes', { account }))).result, 'start');
    assert.equal((await kept(agent.call('matter_by_thread', { account, threads: order.join(',') }))).result, 'found');
  } finally {
    await agent.close();
  }
  const low = await kept(person.call('agent_create', { name: 'mail-glancer', level: 'read' }));
  const glancer = await agentConnection(install, String(low.token));
  try {
    assert.equal((await kept(glancer.call('mail_list', { account, place: 'inbox' }))).result, 'not_allowed');
    assert.equal((await kept(glancer.call('mail_labels', { account }))).result, 'labels');
  } finally {
    await glancer.close();
  }
});

test('at reference, an agent on its connection is answered reference_level for each mail read; the person on the screen is not', async () => {
  assert.equal((await person.call('settings_set', { handover_level: 'reference', request_id: crypto.randomUUID() })).result, 'changed');
  const made = await kept(person.call('agent_create', { name: 'mail-referrer', level: 'prepare' }));
  const agent = await agentConnection(install, String(made.token));
  try {
    for (const [operation, input] of [
      ['mail_labels', {}],
      ['mail_changes', {}],
      ['mail_list', { place: 'inbox' }],
      ['thread_get', { thread: 'tw-0001' }],
    ] as const) {
      assert.equal((await kept(agent.call(operation, { account, ...input }))).result, 'reference_level', operation);
    }
  } finally {
    await agent.close();
  }
  assert.equal((await kept(person.call('mail_list', { account, place: 'inbox' }))).result, 'listed');
  assert.equal((await person.call('settings_set', { handover_level: 'full', request_id: crypto.randomUUID() })).result, 'changed');
});

test('after the reads, no word of a pretend mail is in the database, the activity record or the logs, and the reads left no line', async () => {
  const activity = await person.call('activity_list', { limit: 200 });
  const everything = [await wholeDatabase(await install.database()), JSON.stringify(activity), install.logs()].join('\n');
  for (const [kind, marker] of [...Object.entries(WORDS), ['marker', MARKER], ['sender', SENDER_MARK], ['subject', SUBJECT_MARK]]) {
    assert.equal(everything.includes(marker!), false, `the ${kind} marker`);
  }
  assert.ok(JSON.stringify(answers).includes(WORDS.snippet), 'the words did reach the answers');
  const reads = new Set(['mail_labels', 'mail_changes', 'mail_list', 'thread_get', 'matter_by_thread']);
  assert.deepEqual((activity.entries as { operation: string }[]).filter((entry) => reads.has(entry.operation)), []);
});
