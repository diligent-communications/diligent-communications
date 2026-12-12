// Starts a local install with the made-up Brief and a sorted pretend mailbox,
// to look at the screen in a browser. It is not a test and not part of the
// program: run it from the repository root with
//
//   node modules/app/test/look.ts
//
// or, to see a mailbox whose look back is still under way, with
//
//   node modules/app/test/look.ts looking-back
//
// Add `brief-sources` to load neutral-title channel samples in Fixture sources.
//
// It loads the made-up matters. Two pretend mailboxes are connected through
// the pretend Google, whose page is on the install itself, and a mail check
// notices their mail in the pretend Gmail. A pretend agent sorts it through
// the agent connection, as a real agent would: so the Brief shows its
// freshness lines, one message is held, and some matters were made by an
// agent. One more mail arrives after the sort and waits. No model is called:
// each pretend mail says how it is to be sorted. Then a check of the first
// mailbox finds its Google set-up refused, and the pretend Google rejects the
// second one's sign-in, so Mailboxes shows a mailbox that could not be
// checked and one that needs a sign-in. A third mailbox is then connected
// signed in only to read, so Mail shows what such a mailbox offers. With
// `looking-back`, mail is checked once only, so a look back is still under
// way, and nothing is sorted or refused.
//
// It makes a new random password each run and prints it with the address.
// The install answers on this PC's own address only. Its database lives in
// memory and its files in one temporary folder, which is removed when it
// stops, if it can be. Stop it with Ctrl+C: the install and the runtime it started stop
// with it, and nothing is left running. It also stops by itself after an
// hour, so a forgotten one does not keep running.
import { RETURN_PATH, THIS_PC } from '../../host/src/addresses.ts';
import { PART_TABLES } from '../../host/src/parts.ts';
import { openConnections } from '../../connections/src/connections.ts';
import { readKey } from '../../connections/src/seal.ts';
import { connect, returnFromGoogle } from '../../connections/test/helpers/connect.ts';
import { GMAIL_READ, PRETEND_ACCOUNTS, pretendAllow, pretendGoogle, pretendSetup } from '../../connections/test/helpers/pretend-google.ts';
import { openStore } from '../../store/src/store.ts';
import type { Account } from '../../../contracts/account.ts';
import { madeUp, startInstall } from '../../host/test/helpers/local-install.ts';
import { agentConnection, screen } from '../../host/test/helpers/ways.ts';
import type { Agent } from '../../../contracts/agent.ts';
import { loadMadeUpBrief } from '../../brief/test/helpers/made-up.ts';
import { newAgent, sortAll } from '../../sorting/test/helpers/pretend-agent.ts';
import { checkMail } from '../../sources/src/mail-check.ts';
import { loadMails } from '../../sources/test/helpers/pretend-mailbox.ts';
import { LATER } from '../../sources/test/helpers/pretend-mails.ts';
import { loadBriefSources } from './helpers/brief-sources.ts';

// The entry file is the test-only one, whose reader is the pretend mail
// provider and whose Google is the pretend Google. A real install starts from
// the settings file as it is.
const install = await startInstall({ pretendGoogle: true });
let stopping = false;

async function stop(code: number): Promise<never> {
  if (!stopping) {
    stopping = true;
    try {
      await install.close();
    } finally {
      process.exit(code);
    }
  }
  return new Promise(() => {});
}

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK'] as const) {
  process.on(signal, () => void stop(0));
}
setTimeout(() => void stop(0), 60 * 60_000).unref();

try {
  const address = new URL(install.origin);
  if (!THIS_PC.includes(address.hostname)) {
    throw new Error('The install is not on this PC\'s own address.');
  }
  const password = madeUp('look');
  const person = screen(install);
  await person.call('password_set', { code: install.setupCode, password });
  const made = await person.call('agent_create', { name: 'sorter', level: 'prepare' });
  const database = await install.database();
  await loadMadeUpBrief(database, `agent:${(made.agent as Agent).id}`);

  // Two pretend mailboxes, connected as the person would, and their mail
  // noticed by a check of the pretend Gmail.
  await connect(install, person, { label: 'Work', ...pretendSetup('look') }, PRETEND_ACCOUNTS.work);
  await connect(install, person, { label: 'Home', ...pretendSetup('look') }, PRETEND_ACCOUNTS.home);
  // A look back can take more than one call: check until each is done, or
  // once only to leave one under way.
  const lookingBack = process.argv.includes('looking-back');
  for (let call = 0; call < 10; call += 1) {
    await person.call('mail_check');
    const status = await person.call('sort_status');
    const accounts = status.result === 'status' ? (status.accounts as { last_mail_attempt: { complete: boolean } | null; look_back: unknown }[]) : [];
    if (lookingBack || accounts.every((one) => one.last_mail_attempt?.complete === true && one.look_back === null)) {
      break;
    }
  }
  const listed = (await person.call('account_list')).accounts as Account[];
  const [work, home] = ['Work', 'Home'].map((label) => listed.find((account) => account.label === label)!);

  // The mail, sorted by the pretend agent on the agent connection. With a
  // look back still under way, part of a thread may not be noticed yet, so
  // nothing is sorted and the mail waits.
  if (!lookingBack) {
    const connection = await agentConnection(install, String(made.token));
    try {
      await sortAll(newAgent(), connection);
    } finally {
      await connection.close();
    }
    // One more mail arrives at the work mailbox after the sort, and waits.
    await loadMails(database, [{ ...LATER.landed, account: work!.id }]);
  }

  // Then a check of the work mailbox finds its Google set-up refused, and the
  // pretend Google rejects the home one's sign-in when it is renewed.
  if (!lookingBack) {
    const store = await openStore(database as unknown as D1Database, PART_TABLES);
    const key = await readKey(install.signInKey!);
    const returnTo = `${install.origin}${RETURN_PATH}`;
    await checkMail(store, openConnections({ store, key, google: pretendGoogle({ behave: () => 'reject_setup' }), returnTo }), { account: work!.id, by: 'you' });
    await openConnections({ store, key, google: pretendGoogle({ behave: () => 'reject' }), returnTo }).signIn(home!.id);
  }

  // A third mailbox, the pretend one of every shape of mail, signed in only
  // to read: its mail is not checked, and Mail reads it live.
  const yard = await person.call('account_connect_start', { label: 'Yard', ...pretendSetup('look') });
  await returnFromGoogle(install, pretendAllow(String(yard.address), { as: PRETEND_ACCOUNTS.shapes, grant: `openid email ${GMAIL_READ}` }));
  if (process.argv.includes('brief-sources')) {
    await loadBriefSources(install, person, work!.id);
  }

  process.stdout.write(`The made-up Brief is at ${install.origin}/\nSign in with this password, made for this run only:\n${password}\nStop with Ctrl+C.\n`);
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : 'The install did not start.'}\n`);
  await stop(1);
}
