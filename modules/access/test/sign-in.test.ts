import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { ActivityEntry } from '../../../contracts/activity.ts';
import { madeUp, startInstall } from '../../host/test/helpers/local-install.ts';
import type { Install } from '../../host/test/helpers/local-install.ts';
import { agentConnection, commandLine, post, screen } from '../../host/test/helpers/ways.ts';
import { LOCK_MINUTES, SESSION_IDLE_DAYS, WRONG_TRIES } from '../src/limits.ts';

// Each test starts its own install, so each has an empty database.
const installs: Install[] = [];

async function fresh(options: { setupCode?: string } = {}): Promise<Install> {
  const install = await startInstall(options);
  installs.push(install);
  return install;
}

// An install with a password, and one device signed in.
async function withPassword(): Promise<{ install: Install; password: string; device: ReturnType<typeof screen> }> {
  const install = await fresh();
  const password = madeUp('password');
  const device = screen(install);
  assert.equal((await device.call('password_set', { code: install.setupCode, password })).result, 'set');
  assert.equal((await device.call('sign_in', { password })).result, 'signed_in');
  return { install, password, device };
}

async function activity(device: ReturnType<typeof screen>): Promise<ActivityEntry[]> {
  return (await device.call('activity_list', { limit: 200 })).entries as ActivityEntry[];
}

before(() => undefined);

after(async () => {
  await Promise.all(installs.map((install) => install.close()));
});

test('the first password needs the set-up code, a wrong code is refused however often it is tried, and a used code is refused', async () => {
  const install = await fresh();
  const stranger = screen(install);
  const password = madeUp('password');

  // A wrong code is refused every time and never locks the way in.
  for (let tries = 0; tries < WRONG_TRIES + 3; tries += 1) {
    const refused = await stranger.call('password_set', { code: madeUp('wrong-code'), password });
    assert.equal(refused.result, 'wrong_code');
  }
  assert.equal((await stranger.call('sign_in', { password })).result, 'wrong_password');

  const set = await stranger.call('password_set', { code: install.setupCode, password });
  assert.equal(set.result, 'set');
  // Setting the password with the code signed this device in.
  assert.equal((await stranger.call('whoami')).result, 'you');
  assert.equal((await screen(install).call('sign_in', { password })).result, 'signed_in');

  // The code is used up: it does not set a second password.
  const again = await screen(install).call('password_set', { code: install.setupCode, password: madeUp('password') });
  assert.equal(again.result, 'wrong_code');
  assert.equal((await screen(install).call('sign_in', { password })).result, 'signed_in');

  // Setting the password is recorded under the person. The wrong tries are not.
  const lines = (await activity(stranger)).filter((entry) => entry.operation === 'password_set');
  assert.deepEqual(lines.map((entry) => [entry.who, entry.result]), [['you', 'set']]);
});

test('an install with no set-up code, or one too short to be a secret, refuses every code', async () => {
  const none = await fresh({ setupCode: '' });
  assert.equal((await screen(none).call('password_set', { code: '', password: madeUp('password') })).result, 'invalid_input');
  assert.equal((await screen(none).call('password_set', { code: 'anything', password: madeUp('password') })).result, 'wrong_code');

  const short = 'only-thirty-one-characters-long';
  assert.equal(short.length, 31);
  const weak = await fresh({ setupCode: short });
  assert.equal((await screen(weak).call('password_set', { code: short, password: madeUp('password') })).result, 'wrong_code');
});

test('a password must be long, and one that is not is refused before anything is set', async () => {
  const install = await fresh();
  const device = screen(install);
  const refused = await device.call('password_set', { code: install.setupCode, password: 'fifteen chars..' });
  assert.equal(refused.result, 'invalid_input');
  assert.equal(JSON.stringify(refused).includes('fifteen chars..'), false);
  // The code was not used up by the refused try.
  assert.equal((await device.call('password_set', { code: install.setupCode, password: 'sixteen chars...' })).result, 'set');
});

test('once a password exists, setting it without a session and without a code is refused', async () => {
  const { install, password } = await withPassword();
  const stranger = screen(install);
  const refused = await stranger.call('password_set', { password: madeUp('password') });
  assert.equal(refused.result, 'not_allowed');
  assert.equal((await stranger.call('password_set', { current: password, password: madeUp('password') })).result, 'not_allowed');
  assert.equal((await stranger.call('sign_in', { password })).result, 'signed_in');
});

test('a wrong password is refused, repeated wrong tries lock the password, and the lock ends by itself', async () => {
  const { install, password, device } = await withPassword();
  const stranger = screen(install);

  for (let tries = 1; tries < WRONG_TRIES; tries += 1) {
    const wrong = await stranger.call('sign_in', { password: madeUp('guess') });
    assert.equal(wrong.result, 'wrong_password');
  }
  const started = Date.now();
  const locked = await stranger.call('sign_in', { password: madeUp('guess') });
  assert.equal(locked.result, 'locked_out');
  const until = Date.parse(String(locked.until));
  assert.ok(Math.abs(until - (started + LOCK_MINUTES * 60_000)) < 60_000);

  // During the lock even the right password is refused, unchecked, and the
  // lock is not made longer.
  const during = await stranger.call('sign_in', { password });
  assert.equal(during.result, 'locked_out');
  assert.equal(during.until, locked.until);
  assert.equal(stranger.cookies.size, 0);

  // A device that was already signed in keeps working.
  assert.equal((await device.call('whoami')).result, 'you');

  // One line says the lock started, by the install itself. A stranger's wrong
  // tries leave none.
  const lines = (await activity(device)).filter((entry) => entry.operation === 'sign_in');
  assert.deepEqual(lines.map((entry) => [entry.who, entry.result]), [
    ['diligent', 'locked_out'],
    ['you', 'signed_in'],
  ]);

  // The lock ends by itself: move its end into the past.
  const database = await install.database();
  await database.prepare("UPDATE access_tries SET locked_until = ? WHERE kind = 'password'").bind(new Date(Date.now() - 1000).toISOString()).run();
  assert.equal((await stranger.call('sign_in', { password })).result, 'signed_in');

  // A right password starts the count again.
  for (let tries = 1; tries < WRONG_TRIES; tries += 1) {
    assert.equal((await screen(install).call('sign_in', { password: madeUp('guess') })).result, 'wrong_password');
  }
  assert.equal((await screen(install).call('sign_in', { password })).result, 'signed_in');
  for (let tries = 1; tries < WRONG_TRIES; tries += 1) {
    assert.equal((await screen(install).call('sign_in', { password: madeUp('guess') })).result, 'wrong_password');
  }
});

test("whoami gives the person the ID of this device's sign-in, as activity lines name it: one for each sign-in, never the secret, and a new one after signing in again", async () => {
  const { install, password, device } = await withPassword();
  const second = screen(install);
  assert.equal((await second.call('sign_in', { password })).result, 'signed_in');
  const first = (await device.call('whoami')).signin as string;
  const other = (await second.call('whoami')).signin as string;
  assert.match(first, /^[A-Za-z0-9_-]{8,}$/);
  assert.notEqual(first, other, 'one ID for each sign-in');
  assert.equal((await device.call('whoami')).signin, first, 'the same ID while the sign-in lasts');
  // Never the secret the cookie holds.
  for (const cookie of [...device.cookies.values(), ...second.cookies.values()]) {
    assert.equal(cookie.includes(first) || cookie.includes(other), false);
  }
  // The activity lines name it so.
  assert.ok((await activity(second)).some((entry) => entry.on === `session:${other}`));
  // Signing in again on the same device is a new sign-in with a new ID.
  assert.equal((await device.call('sign_in', { password })).result, 'signed_in');
  const again = (await device.call('whoami')).signin as string;
  assert.notEqual(again, first);
});

test('sign_out ends the session on that device and on no other', async () => {
  const { install, password, device } = await withPassword();
  const second = screen(install);
  const third = commandLine(install);
  assert.equal((await second.call('sign_in', { password })).result, 'signed_in');
  assert.equal((await third.call('sign_in', { password })).result, 'signed_in');

  const presented = [...second.cookies];
  const sent = second.setCookies.length;
  const out = await second.call('sign_out');
  assert.equal(out.result, 'signed_out');
  assert.equal(second.setCookies.length, sent);
  assert.deepEqual([...second.cookies], presented);
  assert.equal((await second.call('whoami')).result, 'not_signed_in');
  assert.equal((await device.call('whoami')).result, 'you');
  assert.equal((await third.call('whoami')).result, 'you');

  // A copy of the ended session no longer works either.
  const ended = second.setCookies[0]!.split(';')[0]!;
  assert.equal((await post(install, 'whoami', {}, { cookie: ended })).answer.result, 'not_signed_in');
});

test('a session ends by itself when it is not used, and using it keeps it', async () => {
  const { install, device } = await withPassword();
  const database = await install.database();
  const daysAgo = (days: number): string => new Date(Date.now() - days * 86_400_000).toISOString();

  await database.prepare('UPDATE access_sessions SET used_at = ?').bind(daysAgo(SESSION_IDLE_DAYS - 1)).run();
  assert.equal((await device.call('whoami')).result, 'you');
  // Using it started the wait again.
  const used = await database.prepare('SELECT used_at FROM access_sessions').all<{ used_at: string }>();
  assert.ok(used.results[0]!.used_at > daysAgo(1));

  await database.prepare('UPDATE access_sessions SET used_at = ?').bind(daysAgo(SESSION_IDLE_DAYS + 1)).run();
  assert.equal((await device.call('whoami')).result, 'not_signed_in');
});

test('changing the password while signed in needs the current one, and ends every other session', async () => {
  const { install, password, device } = await withPassword();
  const other = screen(install);
  assert.equal((await other.call('sign_in', { password })).result, 'signed_in');
  const next = madeUp('password');

  assert.equal((await device.call('password_set', { password: next })).result, 'invalid_input');
  const wrong = await device.call('password_set', { current: madeUp('guess'), password: next });
  assert.equal(wrong.result, 'wrong_password');
  assert.equal((await screen(install).call('sign_in', { password })).result, 'signed_in');

  const set = await device.call('password_set', { current: password, password: next });
  assert.equal(set.result, 'set');
  assert.equal((await device.call('whoami')).result, 'you');
  assert.equal((await other.call('whoami')).result, 'not_signed_in');
  assert.equal((await screen(install).call('sign_in', { password })).result, 'wrong_password');
  assert.equal((await screen(install).call('sign_in', { password: next })).result, 'signed_in');

  const lines = (await activity(device)).filter((entry) => entry.operation === 'password_set');
  assert.deepEqual(lines.map((entry) => [entry.who, entry.result]), [
    ['you', 'set'],
    ['you', 'wrong_password'],
    ['you', 'invalid_input'],
    ['you', 'set'],
  ]);
});

test('a wrong current password counts toward the lock, and a borrowed session cannot change the password', async () => {
  const { password, device } = await withPassword();
  for (let tries = 1; tries < WRONG_TRIES; tries += 1) {
    assert.equal((await device.call('password_set', { current: madeUp('guess'), password: madeUp('password') })).result, 'wrong_password');
  }
  const locked = await device.call('password_set', { current: madeUp('guess'), password: madeUp('password') });
  assert.equal(locked.result, 'locked_out');
  assert.equal((await device.call('password_set', { current: password, password: madeUp('password') })).result, 'locked_out');
  // The session itself still works.
  assert.equal((await device.call('whoami')).result, 'you');
});

test("a lock started by a signed-in caller's wrong try is recorded as that caller's refused change, with no line by the install", async () => {
  const who = (entries: ActivityEntry[], operation: string): string[][] =>
    entries.filter((entry) => entry.operation === operation).map((entry) => [entry.who, entry.result]);
  const wrongThenLocked = [['you', 'locked_out'], ...Array.from({ length: WRONG_TRIES - 1 }, () => ['you', 'wrong_password'])];

  // Through the current password in `password_set`.
  const changing = await withPassword();
  for (let tries = 1; tries < WRONG_TRIES; tries += 1) {
    assert.equal((await changing.device.call('password_set', { current: madeUp('guess'), password: madeUp('password') })).result, 'wrong_password');
  }
  assert.equal((await changing.device.call('password_set', { current: madeUp('guess'), password: madeUp('password') })).result, 'locked_out');
  let entries = await activity(changing.device);
  // Newest first: the try that started the lock, the wrong tries before it,
  // and the first password.
  assert.deepEqual(who(entries, 'password_set'), [...wrongThenLocked, ['you', 'set']]);
  assert.deepEqual(entries.filter((entry) => entry.who === 'diligent'), []);
  // The lock is the same lock: it stops a stranger's sign-in too.
  assert.equal((await screen(changing.install).call('sign_in', { password: changing.password })).result, 'locked_out');

  // Through `sign_in` from a device that is already signed in.
  const signingIn = await withPassword();
  for (let tries = 1; tries < WRONG_TRIES; tries += 1) {
    assert.equal((await signingIn.device.call('sign_in', { password: madeUp('guess') })).result, 'wrong_password');
  }
  assert.equal((await signingIn.device.call('sign_in', { password: madeUp('guess') })).result, 'locked_out');
  entries = await activity(signingIn.device);
  assert.deepEqual(who(entries, 'sign_in'), [...wrongThenLocked, ['you', 'signed_in']]);
  assert.deepEqual(entries.filter((entry) => entry.who === 'diligent'), []);
});

test('a new set-up code is the way back from a forgotten password: it ends every session and leaves agents as they are', async () => {
  const { install, password, device } = await withPassword();
  const created = await device.call('agent_create', { name: 'sorter', level: 'prepare' });
  const agent = await agentConnection(install, String(created.token));
  try {
    const first = install.setupCode;
    const second = madeUp('setup-code');
    await install.changeSetupCode(second);

    const stranger = screen(install);
    const next = madeUp('password');
    // The used code stays used, and the new one works once without a session.
    assert.equal((await stranger.call('password_set', { code: first, password: next })).result, 'wrong_code');
    assert.equal((await stranger.call('password_set', { code: second, password: next })).result, 'set');
    assert.equal((await stranger.call('password_set', { code: second, password: madeUp('password') })).result, 'wrong_code');

    assert.equal((await device.call('whoami')).result, 'not_signed_in');
    assert.equal((await stranger.call('sign_in', { password })).result, 'wrong_password');
    assert.equal((await stranger.call('sign_in', { password: next })).result, 'signed_in');
    assert.equal((await agent.call('whoami')).result, 'agent');
  } finally {
    await agent.close();
  }
});

test("the session cookie is hidden from page scripts, kept from other sites, and sent only over HTTPS except on the PC's own address", async () => {
  const { install, password, device } = await withPassword();
  const local = device.setCookies.at(-1)!;
  const attributes = local.split(';').map((part) => part.trim().toLowerCase());
  assert.ok(attributes[0]!.startsWith('diligent_session=dls_'));
  for (const wanted of ['httponly', 'samesite=strict', 'path=/']) {
    assert.ok(attributes.includes(wanted), wanted);
  }
  assert.equal(attributes.includes('secure'), false);
  const signIn = { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password }) };
  // Named here, not read from the code, so the test fails if one is dropped.
  for (const own of ['localhost', '127.0.0.1', '[::1]']) {
    const here = await install.arriveAt(`http://${own}:8787/api/sign_in`, signIn);
    assert.equal(here.headers.getSetCookie()[0]!.toLowerCase().includes('secure'), false, own);
  }

  // On any other address the cookie is marked for HTTPS only.
  const elsewhere = await install.arriveAt('https://diligent.example/api/sign_in', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password }),
  });
  const secure = elsewhere.headers.getSetCookie()[0]!.split(';').map((part) => part.trim().toLowerCase());
  for (const wanted of ['httponly', 'samesite=strict', 'path=/', 'secure']) {
    assert.ok(secure.includes(wanted), wanted);
  }
});

test("a request another site's page started is refused, even with the person's cookie", async () => {
  const { install, device } = await withPassword();
  const cookie = device.setCookies.at(-1)!.split(';')[0]!;
  const change = { request_id: crypto.randomUUID(), name: 'planted', level: 'prepare' };

  const fromOtherOrigin = await post(install, 'agent_create', change, { cookie, origin: 'https://other.example' });
  assert.equal(fromOtherOrigin.status, 403);
  assert.equal(fromOtherOrigin.answer.result, 'not_allowed');

  const markedCrossSite = await post(install, 'agent_create', change, { cookie, 'sec-fetch-site': 'cross-site' });
  assert.equal(markedCrossSite.status, 403);

  const sameSiteOtherOrigin = await post(install, 'agent_create', change, { cookie, 'sec-fetch-site': 'same-site' });
  assert.equal(sameSiteOtherOrigin.status, 403);

  const read = await post(install, 'whoami', {}, { cookie, origin: 'https://other.example' });
  assert.equal(read.status, 403);

  // Nothing was made, and the same request from the install's own page works.
  assert.deepEqual((await device.call('agent_list')).agents, []);
  const own = await post(install, 'agent_create', change, { cookie, origin: install.origin, 'sec-fetch-site': 'same-origin' });
  assert.equal(own.answer.result, 'created');

  // An operation is never called by following a link.
  const followed = await install.fetch('/api/sign_out', { headers: { cookie } });
  assert.equal(followed.status, 405);
  assert.equal((await device.call('whoami')).result, 'you');
});

test('wrong tries sent all at once cannot get past the lock: only as many as are allowed are checked, and one lock leaves one line', async () => {
  const { install, password, device } = await withPassword();
  const sent = WRONG_TRIES * 4;
  const answers = await Promise.all(Array.from({ length: sent }, () => screen(install).call('sign_in', { password: madeUp('guess') })));

  // Each try that was let through was counted before it was checked. The one
  // that took the last allowed started the lock. The rest were not checked.
  const results = answers.map((answer) => answer.result).sort();
  assert.deepEqual(results, [...Array.from({ length: sent - WRONG_TRIES + 1 }, () => 'locked_out'), ...Array.from({ length: WRONG_TRIES - 1 }, () => 'wrong_password')]);
  const untils = new Set(answers.filter((answer) => answer.result === 'locked_out').map((answer) => answer.until));
  assert.equal(untils.size, 1);

  // The lock is real, and no late answer cleared or shortened it.
  const database = await install.database();
  const tries = await database.prepare("SELECT wrong, locked_until FROM access_tries WHERE kind = 'password'").all<{ wrong: number; locked_until: string }>();
  assert.deepEqual(tries.results, [{ wrong: WRONG_TRIES, locked_until: [...untils][0] }]);
  const after = await screen(install).call('sign_in', { password });
  assert.equal(after.result, 'locked_out');
  assert.equal(after.until, [...untils][0]);

  // One lock, one line by the install, however many tries arrived together.
  const lines = (await activity(device)).filter((entry) => entry.operation === 'sign_in' && entry.who === 'diligent');
  assert.deepEqual(lines.map((entry) => entry.result), ['locked_out']);
});

test('each wrong try raises the count by one, even when several arrive together', async () => {
  const { install, password } = await withPassword();
  const together = WRONG_TRIES - 2;
  const first = await Promise.all(Array.from({ length: together }, () => screen(install).call('sign_in', { password: madeUp('guess') })));
  assert.deepEqual(first.map((answer) => answer.result), Array.from({ length: together }, () => 'wrong_password'));
  const database = await install.database();
  const counted = await database.prepare("SELECT wrong, locked_until FROM access_tries WHERE kind = 'password'").all();
  assert.deepEqual(counted.results, [{ wrong: together, locked_until: null }]);

  // One more is still only wrong. The one after it reaches the limit.
  assert.equal((await screen(install).call('sign_in', { password: madeUp('guess') })).result, 'wrong_password');
  assert.equal((await screen(install).call('sign_in', { password: madeUp('guess') })).result, 'locked_out');
  assert.equal((await screen(install).call('sign_in', { password })).result, 'locked_out');
});

test('wrong current passwords sent all at once are held to the same limit', async () => {
  const { install, password, device } = await withPassword();
  const sent = WRONG_TRIES * 2;
  const answers = await Promise.all(
    Array.from({ length: sent }, () => device.call('password_set', { current: madeUp('guess'), password: madeUp('password') })),
  );
  const results = answers.map((answer) => answer.result).sort();
  assert.deepEqual(results, [...Array.from({ length: sent - WRONG_TRIES + 1 }, () => 'locked_out'), ...Array.from({ length: WRONG_TRIES - 1 }, () => 'wrong_password')]);
  // The password did not change, and the lock covers sign-in too.
  assert.equal((await device.call('password_set', { current: password, password: madeUp('password') })).result, 'locked_out');
  assert.equal((await screen(install).call('sign_in', { password })).result, 'locked_out');
  assert.equal((await device.call('whoami')).result, 'you');
});

test('with the password locked, a reset by set-up code still gets the person in: it signs the calling device in', async () => {
  const { install, password, device } = await withPassword();
  // A stranger locks the password.
  for (let tries = 1; tries < WRONG_TRIES; tries += 1) {
    assert.equal((await screen(install).call('sign_in', { password: madeUp('guess') })).result, 'wrong_password');
  }
  assert.equal((await screen(install).call('sign_in', { password: madeUp('guess') })).result, 'locked_out');
  assert.equal((await screen(install).call('sign_in', { password })).result, 'locked_out');

  // The person puts in a new set-up code and sets the password on a new device.
  const code = madeUp('setup-code');
  await install.changeSetupCode(code);
  const next = madeUp('password');
  const fresh = screen(install);
  const set = await fresh.call('password_set', { code, password: next });
  assert.equal(set.result, 'set');
  // That device is signed in at once, with no call to sign_in.
  assert.ok(fresh.cookies.get('diligent_session')?.startsWith('dls_'));
  assert.equal((await fresh.call('whoami')).result, 'you');
  assert.equal((await fresh.call('agent_list')).result, 'listed');
  // Every other session was ended.
  assert.equal((await device.call('whoami')).result, 'not_signed_in');
  assert.equal(((await (await install.database()).prepare('SELECT id FROM access_sessions').all()).results).length, 1);

  // It is recorded as the person's doing, on the session it began.
  const line = (await activity(fresh)).find((entry) => entry.operation === 'password_set')!;
  assert.deepEqual([line.who, line.result, line.on?.startsWith('session:')], ['you', 'set', true]);
});
