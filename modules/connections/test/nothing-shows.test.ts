// Nothing shows a Google sign-in. Every pretend value the pretend Google gives
// out, and the set-up's secret, carries a marker. After connecting, renewing,
// listing and a refused agent call, the whole database, every answer, the
// activity record, the kept answers, the command line's output and the
// program's own logs are searched. Nothing is sent anywhere but this PC.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import type { Account } from '../../../contracts/account.ts';
import type { Answer } from '../../../contracts/operation.ts';
import { RETURN_PATH } from '../../host/src/addresses.ts';
import { PART_TABLES } from '../../host/src/parts.ts';
import { madeUp, startInstall } from '../../host/test/helpers/local-install.ts';
import type { Install } from '../../host/test/helpers/local-install.ts';
import { agentConnection, commandLine, post, screen } from '../../host/test/helpers/ways.ts';
import type { Way } from '../../host/test/helpers/ways.ts';
import { openStore } from '../../store/src/store.ts';
import { openConnections } from '../src/connections.ts';
import { readKey } from '../src/seal.ts';
import { connect, returnFromGoogle } from './helpers/connect.ts';
import { MARKS, PRETEND_ACCOUNTS, PRETEND_ADDRESSES, pretendAllow, pretendGoogle, pretendSetup } from './helpers/pretend-google.ts';

let install: Install | undefined;

after(async () => {
  await install?.close();
});

async function wholeDatabase(running: Install): Promise<string> {
  const database = await running.database();
  const tables = (await database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'").all<{ name: string }>()).results;
  const parts: string[] = [];
  for (const { name } of tables) {
    parts.push(JSON.stringify({ table: name, rows: (await database.prepare(`SELECT * FROM "${name}"`).all()).results }));
  }
  return parts.join('\n');
}

test('after connecting, renewing and listing, no sign-in, set-up secret, one-time value or code is anywhere in the clear', async () => {
  install = await startInstall({ pretendGoogle: true });
  const running = install;
  const answers: Answer[] = [];
  const watched = (way: Way): Way => ({
    async call(operation, input) {
      const answer = await way.call(operation, input);
      answers.push(answer);
      return answer;
    },
  });
  // What the program and this test process print while the test runs.
  const printedHere: string[] = [];
  const keep = { log: console.log, error: console.error, warn: console.warn, info: console.info };
  for (const name of ['log', 'error', 'warn', 'info'] as const) {
    console[name] = (...items: unknown[]) => void printedHere.push(items.map(String).join(' '));
  }
  try {
    const person = screen(running);
    const onScreen = watched(person);
    const password = madeUp('password');
    assert.equal((await person.call('password_set', { code: running.setupCode, password })).result, 'set');
    const terminal = commandLine(running);
    assert.equal((await terminal.call('sign_in', { password })).result, 'signed_in');
    const atTerminal = watched(terminal);

    const secrets = [madeUp('SECRETMARK'), madeUp('SECRETMARK'), madeUp('SECRETMARK')];
    const setups = secrets.map((mark) => pretendSetup(mark));
    const states: string[] = [];
    const codes: string[] = [];
    const remember = (connected: { start: Answer; returned: { state: string; code?: string } }) => {
      states.push(connected.returned.state);
      codes.push(connected.returned.code ?? '');
    };
    remember(await connect(running, onScreen, { label: 'Work', ...setups[0]! }, PRETEND_ACCOUNTS.work));
    remember(await connect(running, atTerminal, { label: 'Home', ...setups[1]! }, PRETEND_ACCOUNTS.home));
    const work = ((await onScreen.call('account_list')).accounts as Account[])[0]!;
    // Signed in again with a new set-up, and a start that is never finished.
    remember(await connect(running, onScreen, { account: work.id, ...setups[2]! }, PRETEND_ACCOUNTS.work));
    const unfinishedSecret = madeUp('SECRETMARK');
    secrets.push(unfinishedSecret);
    const unfinished = await onScreen.call('account_connect_start', { label: 'Never finished', ...pretendSetup(unfinishedSecret) });
    states.push(pretendAllow(String(unfinished.address), 'decline').state);
    // A refused return that carries a code.
    const refusedCode = `pretend-code.${MARKS.code}.refused`;
    await returnFromGoogle(running, { state: 'c'.repeat(43), code: refusedCode });
    codes.push(refusedCode);

    // An agent tries to connect with a marked secret, and lists.
    const made = await onScreen.call('agent_create', { name: 'sorter', level: 'prepare' });
    const token = String(made.token);
    const agentSecret = madeUp('SECRETMARK');
    const agent = await agentConnection(running, token);
    try {
      const asAgent = watched(agent);
      assert.equal((await asAgent.call('account_connect_start', { label: 'Agent', client_id: setups[0]!.client_id, client_secret: agentSecret })).result, 'not_allowed');
      await asAgent.call('account_list');
    } finally {
      await agent.close();
    }
    answers.push((await post(running, 'account_list', {}, { authorization: `Bearer ${token}` })).answer);
    secrets.push(agentSecret);

    // A return called directly at its operation's address, so its own answer
    // is searched too, not only the browser's redirect.
    const directSecret = madeUp('SECRETMARK');
    secrets.push(directSecret);
    const direct = await onScreen.call('account_connect_start', { label: 'Direct', ...pretendSetup(directSecret) });
    const directReturn = pretendAllow(String(direct.address), { as: PRETEND_ACCOUNTS.work });
    states.push(directReturn.state);
    codes.push(directReturn.code ?? '');
    const finished = (await post(running, 'account_connect_finish', directReturn)).answer;
    assert.equal(finished.result, 'connected');
    answers.push(finished);

    // Renewals, through the seam, against the same database and key.
    const store = await openStore((await running.database()) as unknown as D1Database, PART_TABLES);
    const connections = openConnections({ store, key: await readKey(running.signInKey!), google: pretendGoogle(), returnTo: `${running.origin}${RETURN_PATH}` });
    for (const account of (await onScreen.call('account_list')).accounts as Account[]) {
      assert.equal((await connections.signIn(account.id)).kind, 'ready');
    }
    await atTerminal.call('account_list');
    await atTerminal.call('account_disconnect', { account: work.id });
    await onScreen.call('activity_list', { limit: 200 });

    const database = await wholeDatabase(running);
    const logs = running.logs();
    const everywhere: [string, string][] = [
      ['the database', database],
      ['the program logs', logs],
      ['this process', printedHere.join('\n')],
      ['the command line', [...terminal.printed, ...terminal.said].join('\n')],
    ];
    const searched: [string, string[]][] = [
      ['set-up secret', secrets],
      ['Google code', codes],
      ['one-time value', states],
      ['client ID', setups.map((setup) => setup.client_id)],
      ['marker', Object.values(MARKS)],
    ];
    for (const [kind, values] of searched) {
      for (const value of values) {
        for (const [where, text] of everywhere) {
          // The command line prints the answer of a start it made, which holds
          // the address with its one-time value and client ID.
          if (where === 'the command line' && (kind === 'one-time value' || kind === 'client ID')) {
            continue;
          }
          assert.equal(text.includes(value), false, `A ${kind} is in ${where}.`);
        }
        for (const answer of answers) {
          // Only the answer of a start holds the address, with the one-time
          // value and the client ID in it, because Google's page needs them.
          if (answer.result === 'open_this' && (kind === 'one-time value' || kind === 'client ID')) {
            continue;
          }
          assert.equal(JSON.stringify(answer).includes(value), false, `A ${kind} is in an answer ${answer.result}.`);
        }
      }
    }
    // The two mailboxes connected here: their addresses are in no activity line
    // and no kept answer.
    const db = await running.database();
    const records = JSON.stringify([
      (await db.prepare('SELECT * FROM activity').all()).results,
      (await db.prepare('SELECT * FROM operations_requests').all()).results,
    ]);
    for (const address of [PRETEND_ACCOUNTS.work, PRETEND_ACCOUNTS.home].map((account) => PRETEND_ADDRESSES[account]!)) {
      assert.equal(database.includes(address), true, 'the address is kept on its account');
      assert.equal(records.includes(address), false, 'an address is in an activity line or a kept answer');
      assert.equal(logs.includes(address), false, 'an address is in the program logs');
    }
    // The one-time value is kept only as its fingerprint.
    assert.equal(database.includes('connections_pending'), true);
    // The sealed columns hold only sealed values.
    const rows = (await (await running.database()).prepare('SELECT setup, sign_in FROM connections_accounts').all<{ setup: string; sign_in: string | null }>()).results;
    for (const row of rows) {
      assert.match(row.setup, /^v1\./);
      assert.ok(row.sign_in === null || row.sign_in.startsWith('v1.'));
    }
    assert.ok(answers.some((answer) => answer.result === 'open_this'));
  } finally {
    Object.assign(console, keep);
  }
});
