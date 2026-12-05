// Connecting, listing and disconnecting mailboxes on a test install with the
// pretend Google, from every way in. The pretend Google is a function inside
// the install: nothing is sent anywhere but this PC.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { isAccount } from '../../../contracts/account.ts';
import type { Account } from '../../../contracts/account.ts';
import { RETURN_PATH } from '../../host/src/addresses.ts';
import { program } from '../../host/src/worker.ts';
import { madeUp, madeUpKey, startInstall } from '../../host/test/helpers/local-install.ts';
import { noReaderYet } from '../../sources/src/sources.ts';
import type { Install } from '../../host/test/helpers/local-install.ts';
import { agentConnection, commandLine, post, screen } from '../../host/test/helpers/ways.ts';
import type { Screen } from '../../host/test/helpers/ways.ts';
import { connect, returnFromGoogle, signedInScreen } from './helpers/connect.ts';
import { MARKS, PRETEND_ACCOUNTS, PRETEND_ADDRESSES, PRETEND_PAGE, pretendAllow, pretendGoogle, pretendSetup } from './helpers/pretend-google.ts';

let install: Install;
let person: Screen;

before(async () => {
  install = await startInstall({ pretendGoogle: true });
  person = await signedInScreen(install);
});

after(async () => {
  await install?.close();
});

async function accounts(): Promise<Account[]> {
  const listed = await person.call('account_list');
  assert.equal(listed.result, 'listed');
  return listed.accounts as Account[];
}

async function lines(): Promise<{ who: string; operation: string; on: string | null; result: string }[]> {
  return (await person.call('activity_list', { limit: 200 })).entries as { who: string; operation: string; on: string | null; result: string }[];
}

test('a connection starts with an address of the Google page that asks which account and its address and to read and organise mail, and carries a one-time value and a nonce', async () => {
  const setup = pretendSetup(madeUp('secret'));
  const start = await person.call('account_connect_start', { label: 'Work', ...setup });
  assert.equal(start.result, 'open_this');
  const address = new URL(String(start.address));
  // The pretend Google's page is on the install itself. The real entry's is
  // Google's own: see the Open section of the contract and google.test.ts.
  assert.equal(`${address.origin}${address.pathname}`, `${install.origin}${PRETEND_PAGE}`);
  const values = address.searchParams;
  // Exactly these three: which account, its address, and to read and
  // organise its mail. Nothing that can delete mail for good: not
  // `https://mail.google.com/`.
  assert.equal(values.get('scope'), 'openid email https://www.googleapis.com/auth/gmail.modify');
  assert.equal(values.get('response_type'), 'code');
  assert.equal(values.get('access_type'), 'offline');
  assert.equal(values.get('prompt'), 'consent');
  assert.equal(values.get('code_challenge_method'), 'S256');
  assert.equal(values.get('client_id'), setup.client_id);
  assert.equal(values.get('redirect_uri'), `${install.origin}${RETURN_PATH}`);
  assert.match(values.get('state') ?? '', /^[A-Za-z0-9_-]{43}$/);
  assert.match(values.get('code_challenge') ?? '', /^[A-Za-z0-9_-]{43}$/);
  assert.match(values.get('nonce') ?? '', /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(values.get('nonce'), values.get('state'));
  assert.equal(start.description.includes('which Google account this is and its address, and to read and organise its mail'), true);
  assert.match(start.description, /never permanently deletes sent or received mail\. The owner's Discard permanently deletes only the owner's unsent draft\./);
  // The answer holds no secret beside the address.
  assert.deepEqual(Object.keys(start).sort(), ['address', 'description', 'result']);
  assert.equal(String(start.address).includes(setup.client_secret), false);

  // The pretend page offers the two pretend accounts and a way to decline.
  const page = await install.fetch(`${address.pathname}${address.search}`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Pretend Google/);
});

test('with no set-up there is nothing to connect, and on the real entry, with no key, nothing can be', async () => {
  assert.equal((await person.call('account_connect_start', { label: 'Home' })).result, 'no_google_setup');
  assert.equal((await person.call('account_connect_start', { account: '0123456789abcdef' })).result, 'no_google_setup');
  // Half a set-up, or one that is not a Google client ID, is refused, naming the field and never the value.
  const setup = pretendSetup(madeUp('secret'));
  const half = await person.call('account_connect_start', { label: 'Home', client_id: setup.client_id });
  assert.equal(half.result, 'invalid_input');
  const wrongForm = await person.call('account_connect_start', { label: 'Home', client_id: 'somewhere.example/x', client_secret: setup.client_secret });
  assert.equal(wrongForm.result, 'invalid_input');
  assert.equal(wrongForm.description.includes('somewhere.example'), false);
  const badSecret = await person.call('account_connect_start', { label: 'Home', client_id: setup.client_id, client_secret: 'has a space MARK' });
  assert.equal(badSecret.result, 'invalid_input');
  assert.equal(badSecret.description.includes('MARK'), false);

  const real = await startInstall();
  try {
    const someone = await signedInScreen(real);
    assert.equal(real.signInKey, null);
    const answer = await someone.call('account_connect_start', { label: 'Work', ...setup });
    assert.equal(answer.result, 'no_key');
    assert.deepEqual(Object.keys(answer).sort(), ['description', 'result']);
    // Listing and disconnecting need no key.
    assert.equal((await someone.call('account_list')).result, 'listed');
    assert.equal((await someone.call('account_disconnect', { account: 'ffffffffffffffff' })).result, 'unknown_account');
  } finally {
    await real.close();
  }
});

test('the right one-time value connects; a wrong, used or expired one is refused and keeps nothing', async () => {
  const before = (await accounts()).length;
  const { returned, location } = await connect(install, person, { label: 'Work', ...pretendSetup(madeUp('secret')) }, PRETEND_ACCOUNTS.work);
  assert.equal(location, '/#/accounts?returned=connected');
  const work = (await accounts()).find((account) => account.label === 'Work')!;
  assert.equal(isAccount(work), true);
  assert.equal(work.state, 'connected');
  assert.equal((await accounts()).length, before + 1);

  // Used: the same return again.
  assert.equal((await returnFromGoogle(install, returned)).location, '/#/accounts?returned=refused');
  // Wrong: a value this install never made.
  assert.equal((await returnFromGoogle(install, { state: 'a'.repeat(43), code: returned.code! })).location, '/#/accounts?returned=refused');
  // No value at all.
  assert.equal((await returnFromGoogle(install, { state: '' })).location, '/#/accounts?returned=invalid_input');
  // Declined on Google's page: no code comes back.
  const declined = await person.call('account_connect_start', { label: 'Declined', ...pretendSetup(madeUp('secret')) });
  assert.equal((await returnFromGoogle(install, pretendAllow(String(declined.address), 'decline'))).location, '/#/accounts?returned=refused');
  // The permission to read mail not given: only the account was shared.
  const unticked = await person.call('account_connect_start', { label: 'Unticked', ...pretendSetup(madeUp('secret')) });
  assert.equal(
    (await returnFromGoogle(install, pretendAllow(String(unticked.address), { as: PRETEND_ACCOUNTS.home, grant: 'openid' }))).location,
    '/#/accounts?returned=refused',
  );
  // The account and its address shared, and neither Gmail permission.
  const noMail = await person.call('account_connect_start', { label: 'No mail', ...pretendSetup(madeUp('secret')) });
  assert.equal(
    (await returnFromGoogle(install, pretendAllow(String(noMail.address), { as: PRETEND_ACCOUNTS.home, grant: 'openid email' }))).location,
    '/#/accounts?returned=refused',
  );
  // A value works for ten minutes, written here rather than taken from the
  // code. Made nine minutes and fifty seconds ago, it still connects: here a
  // sign-in again of the Work mailbox.
  const database = await install.database();
  const inTime = await person.call('account_connect_start', { account: work.id });
  const lately = new Date(Date.now() - (9 * 60_000 + 50_000)).toISOString();
  await database.prepare('UPDATE connections_pending SET made_at = ?').bind(lately).run();
  assert.equal((await returnFromGoogle(install, pretendAllow(String(inTime.address), { as: PRETEND_ACCOUNTS.work }))).location, '/#/accounts?returned=connected');
  // Expired: a value made ten minutes and one second ago.
  const late = await person.call('account_connect_start', { label: 'Late', ...pretendSetup(madeUp('secret')) });
  const past = new Date(Date.now() - (10 * 60_000 + 1000)).toISOString();
  await database.prepare('UPDATE connections_pending SET made_at = ?').bind(past).run();
  assert.equal((await returnFromGoogle(install, pretendAllow(String(late.address), { as: PRETEND_ACCOUNTS.home }))).location, '/#/accounts?returned=refused');

  // Nothing was kept from any of them: one account more, and a refused
  // return by a stranger leaves no line.
  assert.equal((await accounts()).length, before + 1);
  const finishes = (await lines()).filter((line) => line.operation === 'account_connect_finish');
  assert.deepEqual(finishes.map((line) => [line.who, line.result, line.on]), [
    ['you', 'connected', `account:${work.id}`],
    ['you', 'connected', `account:${work.id}`],
  ]);
  // A start that has run out is removed by the next start.
  await person.call('account_connect_start', { label: 'Next', ...pretendSetup(madeUp('secret')) });
  assert.equal((await database.prepare('SELECT COUNT(*) AS n FROM connections_pending WHERE made_at = ?').bind(past).all<{ n: number }>()).results[0]!.n, 0);
});

test("an ID token that does not carry this start's nonce, or the mailbox's address, is refused and keeps nothing", async () => {
  const before = (await accounts()).length;
  const database = await install.database();
  const pendingBefore = (await database.prepare('SELECT COUNT(*) AS n FROM connections_pending').all<{ n: number }>()).results[0]!.n;
  for (const wrong of [{ nonce: 'a'.repeat(43) }, { nonce: null }, { email: null }, { email: 'not an address' }]) {
    const start = await person.call('account_connect_start', { label: 'Refused', ...pretendSetup(madeUp('secret')) });
    const back = await returnFromGoogle(install, pretendAllow(String(start.address), { as: PRETEND_ACCOUNTS.home, ...wrong }));
    assert.equal(back.location, '/#/accounts?returned=refused', JSON.stringify(wrong));
  }
  assert.equal((await accounts()).length, before);
  // Each refused return used nothing up: its started connection is still there, to run out.
  const pendingAfter = (await database.prepare('SELECT COUNT(*) AS n FROM connections_pending').all<{ n: number }>()).results[0]!.n;
  assert.equal(pendingAfter, pendingBefore + 4);
  // Only the nonce's fingerprint is kept.
  const nonces = (await database.prepare('SELECT nonce FROM connections_pending').all<{ nonce: string }>()).results;
  for (const { nonce } of nonces) {
    assert.match(nonce, /^[0-9a-f]{64}$/);
  }
});

test("an ID token whose issuer, audience or expiry is not exactly right is refused and keeps nothing", async () => {
  const before = (await accounts()).length;
  const wrong: Record<string, unknown>[] = [
    { iss: 'https://accounts.google.com.example' },
    { iss: ['https://accounts.google.com'] },
    { iss: null },
    { aud: 'another-client.apps.googleusercontent.com' },
    { aud: null },
    { exp: null },
    { exp: String(Math.floor(Date.now() / 1000) + 3600) },
    { exp: Math.floor(Date.now() / 1000) - 60 },
  ];
  for (const claims of wrong) {
    const start = await person.call('account_connect_start', { label: 'Claims', ...pretendSetup(madeUp('secret')) });
    const back = await returnFromGoogle(install, pretendAllow(String(start.address), { as: PRETEND_ACCOUNTS.home, claims }));
    assert.equal(back.location, '/#/accounts?returned=refused', JSON.stringify(claims));
  }
  // The audience must be exactly this set-up's client ID: a list holding it is refused too.
  const listed = await person.call('account_connect_start', { label: 'Claims', ...pretendSetup(madeUp('secret')) });
  const clientId = new URL(String(listed.address)).searchParams.get('client_id');
  const back = await returnFromGoogle(install, pretendAllow(String(listed.address), { as: PRETEND_ACCOUNTS.home, claims: { aud: [clientId, 'another-client.apps.googleusercontent.com'] } }));
  assert.equal(back.location, '/#/accounts?returned=refused');
  assert.equal((await accounts()).length, before);
});

test("a return that carries Google's error is refused before any exchange, even with a code", async () => {
  const before = (await accounts()).length;
  const start = await person.call('account_connect_start', { label: 'Errored', ...pretendSetup(madeUp('secret')) });
  const values = pretendAllow(String(start.address), { as: PRETEND_ACCOUNTS.home });
  const withError = await returnFromGoogle(install, { ...values, error: 'access_denied' } as { state: string; code?: string });
  assert.equal(withError.location, '/#/accounts?returned=refused');
  assert.equal((await accounts()).length, before);
});

test('every return ends with the 303 that takes the query out of the address, a failure included', async () => {
  const broken = await startInstall({ pretendGoogle: true });
  try {
    const someone = await signedInScreen(broken);
    const start = await someone.call('account_connect_start', { label: 'Broken', ...pretendSetup(madeUp('secret')) });
    // The database loses a table the return needs, as if it had been damaged.
    await (await broken.database()).prepare('DROP TABLE connections_pending').run();
    const back = await returnFromGoogle(broken, pretendAllow(String(start.address), { as: PRETEND_ACCOUNTS.home }));
    assert.equal(back.status, 303);
    assert.equal(back.location, '/#/accounts?returned=unavailable');
  } finally {
    await broken.close();
  }
  // A test never follows a redirect, even when it asks to.
  const asked = await install.fetch(`${RETURN_PATH}?state=${'d'.repeat(43)}`, { redirect: 'follow' });
  assert.equal(asked.status, 303);
  await asked.body?.cancel();
});

// What the local tooling's own address answers for its record of requests.
async function localRecord(on: Install): Promise<{ status: number; text: string; code: unknown }> {
  const asked = await on.fetch('/cdn-cgi/local/explorer/api/local/observability/query', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sql: 'SELECT * FROM logs' }),
  });
  const text = await asked.text();
  let code: unknown = null;
  try {
    code = (JSON.parse(text) as { errors?: { code?: unknown }[] }).errors?.[0]?.code ?? null;
  } catch {
    code = null;
  }
  return { status: asked.status, text, code };
}

test("the local runtime keeps no record of a return's address, its code and one-time value", async () => {
  const start = await person.call('account_connect_start', { label: 'Traced', ...pretendSetup(madeUp('secret')) });
  const values = pretendAllow(String(start.address), { as: PRETEND_ACCOUNTS.home });
  assert.equal((await returnFromGoogle(install, values)).status, 303);
  // The tooling itself answers that its record is off for this install: 404,
  // with its own error code for "Local observability is not enabled".
  const record = await localRecord(install);
  assert.equal(record.status, 404);
  assert.equal(record.code, 10130);
  assert.equal(record.text.includes(values.state), false);
  assert.equal(record.text.includes(values.code!), false);
  assert.equal(record.text.includes(MARKS.code), false);

  // The control, on the same harness: an install started without the setting
  // keeps the return's address in that record, found within five seconds.
  const kept = await startInstall({ pretendGoogle: true, localRecord: true });
  try {
    const keeper = await signedInScreen(kept);
    const begun = await keeper.call('account_connect_start', { label: 'Traced', ...pretendSetup(madeUp('secret')) });
    const returned = pretendAllow(String(begun.address), { as: PRETEND_ACCOUNTS.home });
    assert.equal((await returnFromGoogle(kept, returned)).status, 303);
    let found = false;
    for (const until = Date.now() + 5_000; !found && Date.now() < until; ) {
      const seen = await localRecord(kept);
      assert.equal(seen.status, 200);
      found = seen.text.includes(returned.state);
      if (!found) {
        await new Promise((done) => setTimeout(done, 100));
      }
    }
    assert.equal(found, true, "the record kept the return's one-time value");
  } finally {
    await kept.close();
  }
});

test('a request that arrives at another address is answered without a redirect being followed', async () => {
  const arrived = await install.arriveAt(`https://diligent.example${RETURN_PATH}?state=${'e'.repeat(43)}`);
  assert.equal(arrived.status, 303);
  assert.equal(arrived.headers.get('location'), '/#/accounts?returned=refused');
  await arrived.body?.cancel();
});

test("a return that carries Google's error is refused before storage is opened or anything is sent to Google", async () => {
  // The program itself, in this process, with a pretend Google whose every
  // request is counted, and storage that fails if it is touched.
  const google = pretendGoogle();
  const handler = program(() => noReaderYet, google);
  let touched = 0;
  const storage = new Proxy({}, {
    get() {
      touched += 1;
      throw new Error('Storage was opened.');
    },
  });
  const env = { DB: storage, SETUP_CODE: madeUp('setup-code'), SIGN_IN_KEY: madeUpKey() } as unknown as Env;
  const ctx = { waitUntil() {}, passThroughOnException() {}, props: {} } as unknown as ExecutionContext;
  for (const query of ['error=access_denied', 'error=access_denied&state=x', `error=access_denied&state=${'f'.repeat(43)}&code=pretend-code.x`]) {
    const answer = await handler.fetch!(new Request(`http://127.0.0.1${RETURN_PATH}?${query}`) as never, env, ctx);
    assert.equal(answer.status, 303, query);
    assert.equal(answer.headers.get('location'), '/#/accounts?returned=refused', query);
  }
  assert.equal(touched, 0);
  assert.equal(google.forms.length, 0);
});

test('the address is shown and never identifies an account: Google\'s lasting ID alone does', async () => {
  const fresh = await startInstall({ pretendGoogle: true });
  try {
    const someone = await signedInScreen(fresh);
    await connect(fresh, someone, { label: 'Work', ...pretendSetup(madeUp('secret')) }, PRETEND_ACCOUNTS.work);
    const first = ((await someone.call('account_list')).accounts as Account[])[0]!;
    assert.equal(first.address, PRETEND_ADDRESSES[PRETEND_ACCOUNTS.work]);

    // The same Google account comes back with another address: same ID, new address.
    const again = await someone.call('account_connect_start', { account: first.id });
    const back = await returnFromGoogle(fresh, pretendAllow(String(again.address), { as: PRETEND_ACCOUNTS.work, email: 'accounts@harbour-joinery.example' }));
    assert.equal(back.location, '/#/accounts?returned=connected');
    // Another Google account with the first one's old address is another account.
    const other = await someone.call('account_connect_start', { label: 'Other', ...pretendSetup(madeUp('secret')) });
    await returnFromGoogle(fresh, pretendAllow(String(other.address), { as: PRETEND_ACCOUNTS.home, email: 'accounts@harbour-joinery.example' }));

    const listed = ((await someone.call('account_list')).accounts as Account[]).map((account) => [account.id, account.label, account.address]);
    assert.equal(listed.length, 2);
    assert.deepEqual(listed[0], [first.id, 'Work', 'accounts@harbour-joinery.example']);
    assert.notEqual(listed[1]![0], first.id);
    assert.deepEqual(listed[1]!.slice(1), ['Other', 'accounts@harbour-joinery.example']);
  } finally {
    await fresh.close();
  }
});

test('two accounts connect and list apart, and connecting the first again keeps its ID', async () => {
  const fresh = await startInstall({ pretendGoogle: true });
  try {
    const someone = await signedInScreen(fresh);
    await connect(fresh, someone, { label: 'Work', ...pretendSetup(madeUp('secret')) }, PRETEND_ACCOUNTS.work);
    await connect(fresh, someone, { label: 'Home', ...pretendSetup(madeUp('secret')) }, PRETEND_ACCOUNTS.home);
    const listed = (await someone.call('account_list')).accounts as Account[];
    assert.deepEqual(listed.map((account) => [account.label, account.state]), [['Work', 'connected'], ['Home', 'connected']]);
    assert.notEqual(listed[0]!.id, listed[1]!.id);

    // Again, by signing the account in again with its kept set-up.
    const again = await connect(fresh, someone, { account: listed[0]!.id }, PRETEND_ACCOUNTS.work);
    assert.equal(again.location, '/#/accounts?returned=connected');
    // Again, as a new mailbox that turns out to be the same Google account:
    // it keeps its ID and takes the label and set-up just given.
    await connect(fresh, someone, { label: 'Work mail', ...pretendSetup(madeUp('secret')) }, PRETEND_ACCOUNTS.work);
    const after = (await someone.call('account_list')).accounts as Account[];
    assert.deepEqual(after.map((account) => [account.id, account.label]), [[listed[0]!.id, 'Work mail'], [listed[1]!.id, 'Home']]);

    // A sign-in started for one account that comes back as another is refused.
    const wrongAccount = await connect(fresh, someone, { account: listed[0]!.id }, PRETEND_ACCOUNTS.home);
    assert.equal(wrongAccount.location, '/#/accounts?returned=refused');
    assert.equal(((await someone.call('account_list')).accounts as Account[]).length, 2);
  } finally {
    await fresh.close();
  }
});

test('signing in again to a connected mailbox keeps the time it has been connected since; one that was not connected takes a time no earlier than its own', async () => {
  const { location } = await connect(install, person, { label: 'Since', ...pretendSetup(madeUp('secret')) }, PRETEND_ACCOUNTS.work);
  assert.equal(location, '/#/accounts?returned=connected');
  const since = (await accounts()).find((account) => account.label === 'Since')!;
  const database = await install.database();
  const timeOf = async (): Promise<string> =>
    (await database.prepare('SELECT state_at FROM connections_accounts WHERE id = ?').bind(since.id).all<{ state_at: string }>()).results[0]!.state_at;
  // Connected since a day written here.
  await database.prepare('UPDATE connections_accounts SET state_at = ? WHERE id = ?').bind('2026-01-05T09:00:00.000Z', since.id).run();
  const again = await connect(install, person, { account: since.id }, PRETEND_ACCOUNTS.work);
  assert.equal(again.location, '/#/accounts?returned=connected');
  assert.equal(await timeOf(), '2026-01-05T09:00:00.000Z');
  assert.equal((await accounts()).find((account) => account.id === since.id)!.state_at, '2026-01-05T09:00:00.000Z');

  // Disconnected, with a time later than the return's: signing in again
  // changes the state and leaves the time no earlier than it was.
  assert.equal((await person.call('account_disconnect', { account: since.id })).result, 'disconnected');
  await database.prepare('UPDATE connections_accounts SET state_at = ? WHERE id = ?').bind('2999-01-01T00:00:00.000Z', since.id).run();
  await connect(install, person, { account: since.id }, PRETEND_ACCOUNTS.work);
  assert.equal(await timeOf(), '2999-01-01T00:00:00.000Z');
  // Disconnected again, with a time in the past: the return's own time.
  assert.equal((await person.call('account_disconnect', { account: since.id })).result, 'disconnected');
  await database.prepare('UPDATE connections_accounts SET state_at = ? WHERE id = ?').bind('2026-01-05T09:00:00.000Z', since.id).run();
  const before = Date.now();
  const back = await connect(install, person, { account: since.id }, PRETEND_ACCOUNTS.work);
  assert.equal(back.location, '/#/accounts?returned=connected');
  const at = Date.parse(await timeOf());
  assert.ok(at >= before - 1000 && at <= Date.now(), 'the time of the return');
});

test('a disconnect erases the sign-in and keeps the row; an unknown account is said so', async () => {
  await connect(install, person, { label: 'To leave', ...pretendSetup(madeUp('secret')) }, PRETEND_ACCOUNTS.home);
  const leaving = (await accounts()).find((account) => account.label === 'To leave')!;
  const database = await install.database();
  const row = async () =>
    (await database.prepare('SELECT state, sign_in, setup FROM connections_accounts WHERE id = ?').bind(leaving.id).all<{ state: string; sign_in: string | null; setup: string }>()).results[0]!;
  assert.notEqual((await row()).sign_in, null);

  const gone = await person.call('account_disconnect', { account: leaving.id });
  assert.equal(gone.result, 'disconnected');
  assert.equal((gone.account as Account).state, 'disconnected');
  assert.equal((await row()).state, 'disconnected');
  assert.equal((await row()).sign_in, null);
  // The set-up stays, so signing in again needs no re-typing.
  assert.notEqual((await row()).setup, null);
  assert.equal((await accounts()).find((account) => account.id === leaving.id)?.state, 'disconnected');
  assert.equal((await person.call('account_disconnect', { account: leaving.id })).result, 'disconnected');
  assert.equal((await person.call('account_disconnect', { account: 'ffffffffffffffff' })).result, 'unknown_account');

  // And it signs in again with the set-up it kept.
  const back = await connect(install, person, { account: leaving.id }, PRETEND_ACCOUNTS.home);
  assert.equal(back.location, '/#/accounts?returned=connected');
  assert.equal((await accounts()).find((account) => account.id === leaving.id)?.state, 'connected');
});

test('the person connects, lists and disconnects from the screen and the command line; an agent may only list', async () => {
  // The command line signs in once per device, with the person's password.
  const password = madeUp('password');
  const fresh = await startInstall({ pretendGoogle: true });
  try {
    const someone = screen(fresh);
    await someone.call('password_set', { code: fresh.setupCode, password });
    const atTerminal = commandLine(fresh);
    assert.equal((await atTerminal.call('sign_in', { password })).result, 'signed_in');

    // A start from the command line: the secret is asked for, never an argument.
    const setup = pretendSetup(madeUp('secret'));
    const started = await connect(fresh, atTerminal, { label: 'From the terminal', ...setup }, PRETEND_ACCOUNTS.work);
    assert.equal(started.location, '/#/accounts?returned=connected');
    assert.equal(atTerminal.printed.some((line) => line.includes(setup.client_secret)), false);
    const listed = await atTerminal.call('account_list');
    const account = (listed.accounts as Account[])[0]!;
    assert.equal((await atTerminal.call('account_disconnect', { account: account.id })).result, 'disconnected');
    // From the screen, both start and disconnect.
    await connect(fresh, someone, { account: account.id }, PRETEND_ACCOUNTS.work);
    assert.equal((await someone.call('account_disconnect', { account: account.id })).result, 'disconnected');

    // An agent: refused connect and disconnect on its connection, before its
    // input is looked at, and may list. The refused line holds no input.
    const made = await someone.call('agent_create', { name: 'sorter', level: 'prepare' });
    const token = String(made.token);
    const agent = await agentConnection(fresh, token);
    try {
      // Input the door's own check would refuse (a label that starts with a
      // space), with a marked secret: the level is checked first, so the answer
      // is not_allowed and says nothing of the input.
      const marked = madeUp('AGENTSECRETMARK');
      const refused = await agent.call('account_connect_start', { label: ' Agent', client_id: 'not a client id', client_secret: marked });
      assert.equal(refused.result, 'not_allowed');
      assert.equal(JSON.stringify(refused).includes(marked), false);
      assert.equal(JSON.stringify(refused).includes('client'), false);
      assert.equal((await agent.call('account_disconnect', { account: account.id })).result, 'not_allowed');
      assert.equal((await agent.call('account_connect_finish', { state: 'x'.repeat(43) })).result, 'not_allowed');
      const seen = await agent.call('account_list');
      assert.equal(seen.result, 'listed');
      assert.deepEqual((seen.accounts as Account[]).map((one) => one.state), ['disconnected']);
      assert.deepEqual(Object.keys((seen.accounts as Account[])[0]!).sort(), ['address', 'can_calendar', 'can_change', 'id', 'label', 'state', 'state_at']);
    } finally {
      await agent.close();
    }
    // A switched-off agent is refused as slice 1 defines.
    await someone.call('agent_set', { agent: (made.agent as { id: string }).id, on: false });
    assert.equal((await post(fresh, 'account_list', {}, { authorization: `Bearer ${token}` })).answer.result, 'switched_off');
    const record = (await someone.call('activity_list', { limit: 200 })).entries as { who: string; operation: string; result: string }[];
    const byAgent = record.filter((line) => line.who.startsWith('agent:')).map((line) => [line.operation, line.result]);
    assert.deepEqual(byAgent.sort(), [
      ['account_connect_finish', 'not_allowed'],
      ['account_connect_start', 'not_allowed'],
      ['account_disconnect', 'not_allowed'],
    ]);
  } finally {
    await fresh.close();
  }
});

test("Google's return is let past the other-site refusal on its own path and method only", async () => {
  const fromGoogle = { 'sec-fetch-site': 'cross-site', origin: 'https://accounts.google.com' };
  const elsewhere = await install.fetch('/api/account_list', { method: 'POST', headers: { 'content-type': 'application/json', ...fromGoogle }, body: '{}' });
  assert.equal(elsewhere.status, 403);
  await elsewhere.body?.cancel();
  const posted = await install.fetch(RETURN_PATH, { method: 'POST', headers: fromGoogle, redirect: 'manual' });
  assert.equal(posted.status, 404);
  await posted.body?.cancel();
  const near = await install.fetch(`${RETURN_PATH}/other?state=x`, { headers: fromGoogle, redirect: 'manual' });
  assert.equal(near.status, 404);
  await near.body?.cancel();
  const returned = await install.fetch(`${RETURN_PATH}?state=${'b'.repeat(43)}&code=x`, { headers: fromGoogle, redirect: 'manual' });
  assert.equal(returned.status, 303);
  assert.equal(returned.headers.get('location'), '/#/accounts?returned=refused');
  assert.equal(returned.headers.get('cache-control'), 'no-store');
  assert.equal(returned.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(returned.headers.get('set-cookie'), null);
});

test('the pretend Google page sends the browser back to this install only', async () => {
  for (const elsewhere of ['https://somewhere.example/connect/google', `${install.origin}/elsewhere`]) {
    const page = await install.fetch(`${PRETEND_PAGE}?${new URLSearchParams({ redirect_uri: elsewhere, state: 'x', as: PRETEND_ACCOUNTS.work })}`, { redirect: 'manual' });
    assert.equal(page.status, 400, elsewhere);
    assert.equal(page.headers.get('location'), null);
    await page.body?.cancel();
  }
});
