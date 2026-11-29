// Calls that arrive together, renewals, and the key. The parts are opened here
// in Node over a test install's own database, so the landing rules are the
// real ones. The pretend Google is a function in this process: it decides each
// answer, and a test can hold one until it lets it go. Nothing is sent.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { after, test } from 'node:test';
import type { Write } from '../../../contracts/operation.ts';
import type { Caller } from '../../../contracts/who.ts';
import { openAccess } from '../../access/src/access.ts';
import { RETURN_PATH } from '../../host/src/addresses.ts';
import { PART_TABLES, partsWork } from '../../host/src/parts.ts';
import { madeUp, madeUpKey, startInstall } from '../../host/test/helpers/local-install.ts';
import type { Install } from '../../host/test/helpers/local-install.ts';
import { openDoor } from '../../operations/src/door.ts';
import type { Door } from '../../operations/src/door.ts';
import { noReaderYet } from '../../sources/src/sources.ts';
import { openStore } from '../../store/src/store.ts';
import type { Store } from '../../store/src/store.ts';
import { openConnections } from '../src/connections.ts';
import type { Connections } from '../src/connections.ts';
import { googleSignIn } from '../src/google.ts';
import { readKey, seal, unseal } from '../src/seal.ts';
import { PRETEND_ACCOUNTS, pretendAllow, pretendGoogle, pretendSetup } from './helpers/pretend-google.ts';
import type { Behaviour } from './helpers/pretend-google.ts';

const installs: Install[] = [];

after(async () => {
  await Promise.all(installs.map((install) => install.close()));
});

const YOU: Caller = { kind: 'you', session: 'test' };

// Waits until a held call reaches its hold. A call that ends before it gets
// there fails the test instead of leaving it waiting.
async function reaches(hold: Promise<void>, call: Promise<unknown>): Promise<void> {
  await Promise.race([
    hold,
    call.then(() => {
      throw new Error('The call ended before it reached its hold.');
    }),
  ]);
}
const NOBODY: Caller = { kind: 'nobody' };

type Row = { id: string; state: string; state_at: string; sign_in: string | null; setup: string; version: number };

type Setup = {
  install: Install;
  store: Store;
  door: Door;
  // A door whose next landing waits until it is released.
  held: Door;
  hold(): { reached: Promise<void>; release(): void };
  connections: Connections;
  // What the pretend Google does with the next request to its token address.
  next: Behaviour[];
  // A request to the token address that waits until it is let go.
  holdGoogle(): { reached: Promise<void>; release(behaviour: Behaviour): void };
  forms: Readonly<Record<string, string>>[];
  row(id: string): Promise<Row>;
  connect(as: string): Promise<string>;
  // The parts as another install's program would open them: same database, another key.
  withKey(key: string): Promise<{ door: Door; connections: Connections }>;
};

async function setUp(): Promise<Setup> {
  const install = await startInstall({ pretendGoogle: true });
  installs.push(install);
  const store = await openStore((await install.database()) as unknown as D1Database, PART_TABLES);
  const next: Behaviour[] = [];
  let googleHeld: { arrive(): void; gate: Promise<Behaviour> } | undefined;
  const google = pretendGoogle({
    behave: async () => {
      const mine = googleHeld;
      if (mine !== undefined) {
        googleHeld = undefined;
        mine.arrive();
        return mine.gate;
      }
      return next.shift() ?? 'answer';
    },
  });
  const returnTo = `${install.origin}${RETURN_PATH}`;
  const open = async (key: string, over: Store) => {
    const connections = openConnections({ store: over, key: await readKey(key), google, returnTo });
    return { connections, work: partsWork(over, openAccess({ store: over, setupCode: madeUp('setup-code') }), noReaderYet, connections) };
  };
  const { connections, work } = await open(install.signInKey!, store);

  let waiting: { arrive(): void; gate: Promise<void> } | undefined;
  const gated: Store = {
    rows: (sql, ...values) => store.rows(sql, ...values),
    landOne: (write) => store.landOne(write),
    async land(writes: readonly Write[]) {
      const mine = waiting;
      if (mine !== undefined && writes.length > 0) {
        waiting = undefined;
        mine.arrive();
        await mine.gate;
      }
      return store.land(writes);
    },
  };
  const door = openDoor({ store, work });
  const setup: Setup = {
    install,
    store,
    door,
    held: openDoor({ store: gated, work }),
    hold() {
      let arrive!: () => void;
      let release!: () => void;
      const reached = new Promise<void>((resolve) => (arrive = resolve));
      const gate = new Promise<void>((resolve) => (release = resolve));
      waiting = { arrive, gate };
      return { reached, release };
    },
    connections,
    next,
    holdGoogle() {
      let arrive!: () => void;
      let release!: (behaviour: Behaviour) => void;
      const reached = new Promise<void>((resolve) => (arrive = resolve));
      const gate = new Promise<Behaviour>((resolve) => (release = resolve));
      googleHeld = { arrive, gate };
      return { reached, release };
    },
    forms: google.forms,
    async row(id) {
      return (await store.rows<Row>('SELECT id, state, state_at, sign_in, setup, version FROM connections_accounts WHERE id = ?', id))[0]!;
    },
    async connect(as) {
      const start = await door.run(YOU, 'account_connect_start', { label: 'Work', ...pretendSetup(madeUp('secret')) });
      const finish = await door.run(NOBODY, 'account_connect_finish', pretendAllow(String(start.answer.address), { as }));
      assert.equal(finish.answer.result, 'connected');
      return (finish.answer.account as { id: string }).id;
    },
    async withKey(key) {
      const other = await open(key, store);
      return { door: openDoor({ store, work: other.work }), connections: other.connections };
    },
  };
  return setup;
}

test('two returns with the same one-time value: one connects and the other is refused', async () => {
  const setup = await setUp();
  const start = await setup.door.run(YOU, 'account_connect_start', { label: 'Work', ...pretendSetup(madeUp('secret')) });
  const returned = pretendAllow(String(start.answer.address), { as: PRETEND_ACCOUNTS.work });

  // The first is held just before it lands; the second lands meanwhile.
  const held = setup.hold();
  const first = setup.held.run(NOBODY, 'account_connect_finish', returned);
  await reaches(held.reached, first);
  const second = await setup.door.run(NOBODY, 'account_connect_finish', returned);
  held.release();
  const results = [(await first).answer.result, second.answer.result];
  assert.deepEqual(results.sort(), ['connected', 'refused']);
  assert.equal((await setup.store.rows('SELECT 1 FROM connections_accounts')).length, 1);
  assert.equal((await setup.store.rows('SELECT 1 FROM connections_pending')).length, 0);

  // Sent at the same moment, too.
  const again = await setup.door.run(YOU, 'account_connect_start', { label: 'Home', ...pretendSetup(madeUp('secret')) });
  const back = pretendAllow(String(again.answer.address), { as: PRETEND_ACCOUNTS.home });
  const both = await Promise.all([setup.door.run(NOBODY, 'account_connect_finish', back), setup.door.run(NOBODY, 'account_connect_finish', back)]);
  assert.deepEqual(both.map((ran) => ran.answer.result).sort(), ['connected', 'refused']);
  assert.equal((await setup.store.rows('SELECT 1 FROM connections_accounts')).length, 2);
});

test('a return whose started connection is removed before it lands connects nothing', async () => {
  // The started connection is removed while the return is on its way, as a
  // later start removes one that has run out. The return lands only while
  // the started connection is still there.
  const setup = await setUp();
  const start = await setup.door.run(YOU, 'account_connect_start', { label: 'Work', ...pretendSetup(madeUp('secret')) });
  const held = setup.hold();
  const finish = setup.held.run(NOBODY, 'account_connect_finish', pretendAllow(String(start.answer.address), { as: PRETEND_ACCOUNTS.work }));
  await reaches(held.reached, finish);
  await setup.store.land([{ sql: 'DELETE FROM connections_pending', values: [] }]);
  held.release();
  assert.equal((await finish).answer.result, 'refused');
  assert.equal((await setup.store.rows('SELECT 1 FROM connections_accounts')).length, 0);
});

test('a renewal held while a disconnect lands: the sign-in does not come back', async () => {
  const setup = await setUp();
  for (const late of ['answer', 'reject'] as const) {
    const id = await setup.connect(late === 'answer' ? PRETEND_ACCOUNTS.work : PRETEND_ACCOUNTS.home);
    const google = setup.holdGoogle();
    const renewal = setup.connections.signIn(id);
    await reaches(google.reached, renewal);
    assert.equal((await setup.door.run(YOU, 'account_disconnect', { request_id: madeUp('request'), account: id })).answer.result, 'disconnected');
    google.release(late);
    assert.deepEqual(await renewal, { kind: 'disconnected' });
    const row = await setup.row(id);
    assert.equal(row.state, 'disconnected');
    assert.equal(row.sign_in, null);
  }
});

test('two renewals at once: both are answered and the row does not change', async () => {
  const setup = await setUp();
  const id = await setup.connect(PRETEND_ACCOUNTS.work);
  const before = await setup.row(id);
  const both = await Promise.all([setup.connections.signIn(id), setup.connections.signIn(id)]);
  assert.deepEqual(both.map((one) => one.kind), ['ready', 'ready']);
  assert.deepEqual(await setup.row(id), before);
});

test('a disconnect answers about the row it changed, a sign-in again that lands first is disconnected, and a return that lands after it is a new sign-in', async () => {
  const setup = await setUp();
  const id = await setup.connect(PRETEND_ACCOUNTS.work);

  // A sign-in again lands while the disconnect is held: the disconnect is made
  // again on the new row, and answers about it.
  const again = await setup.door.run(YOU, 'account_connect_start', { account: id, label: 'Renamed' });
  const held = setup.hold();
  const disconnect = setup.held.run(YOU, 'account_disconnect', { request_id: madeUp('request'), account: id });
  await reaches(held.reached, disconnect);
  // The sign-in again lands later than the disconnect's first try began.
  await new Promise((resolve) => setTimeout(resolve, 20));
  const finish = await setup.door.run(NOBODY, 'account_connect_finish', pretendAllow(String(again.answer.address), { as: PRETEND_ACCOUNTS.work, email: 'renamed@harbour-joinery.example' }));
  assert.equal(finish.answer.result, 'connected');
  const connectedAt = (await setup.row(id)).state_at;
  held.release();
  const answered = (await disconnect).answer;
  // The state's time never goes backwards: the disconnect made again writes no
  // time earlier than the sign-in again's, and answers with the time it wrote.
  assert.ok((await setup.row(id)).state_at >= connectedAt);
  assert.equal((answered.account as { state_at: string }).state_at, (await setup.row(id)).state_at);
  assert.equal(answered.result, 'disconnected');
  assert.deepEqual([(answered.account as { label: string }).label, (answered.account as { address: string }).address], ['Renamed', 'renamed@harbour-joinery.example']);
  const row = await setup.row(id);
  assert.deepEqual([row.state, row.sign_in], ['disconnected', null]);

  // A return held while a disconnect lands is a new sign-in the person made on
  // Google's page: it is made again on the disconnected row and connects the
  // account again. The sign-in the disconnect erased never comes back.
  const connectedAgain = await setup.door.run(YOU, 'account_connect_start', { account: id });
  await setup.door.run(NOBODY, 'account_connect_finish', pretendAllow(String(connectedAgain.answer.address), { as: PRETEND_ACCOUNTS.work }));
  const erased = (await setup.row(id)).sign_in;
  const key = (await readKey(setup.install.signInKey!))!;
  const lastingOf = async (sealed: string | null) => (JSON.parse((await unseal(key, sealed!, `connections_accounts:${id}:sign_in`))!) as { lasting: string }).lasting;
  const erasedLasting = await lastingOf(erased);
  const later = await setup.door.run(YOU, 'account_connect_start', { account: id });
  const heldFinish = setup.hold();
  const late = setup.held.run(NOBODY, 'account_connect_finish', pretendAllow(String(later.answer.address), { as: PRETEND_ACCOUNTS.work }));
  await reaches(heldFinish.reached, late);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal((await setup.door.run(YOU, 'account_disconnect', { request_id: madeUp('request'), account: id })).answer.result, 'disconnected');
  assert.equal((await setup.row(id)).sign_in, null);
  const disconnectedAt = (await setup.row(id)).state_at;
  heldFinish.release();
  const lateAnswer = (await late).answer;
  assert.equal(lateAnswer.result, 'connected');
  const after = await setup.row(id);
  assert.equal(after.state, 'connected');
  // The return made again writes no time earlier than the disconnect's.
  assert.ok(after.state_at >= disconnectedAt);
  assert.equal((lateAnswer.account as { state_at: string }).state_at, after.state_at);
  assert.notEqual(await lastingOf(after.sign_in), erasedLasting);
});

test('an ID token that expires while its exchange is on its way is refused', async () => {
  const setup = await setUp();
  const start = await setup.door.run(YOU, 'account_connect_start', { label: 'Work', ...pretendSetup(madeUp('secret')) });
  // The token is still current when the return arrives, and runs out while
  // the exchange is held.
  const exp = Math.floor(Date.now() / 1000) + 2;
  const google = setup.holdGoogle();
  const finish = setup.door.run(NOBODY, 'account_connect_finish', pretendAllow(String(start.answer.address), { as: PRETEND_ACCOUNTS.work, claims: { exp } }));
  await reaches(google.reached, finish);
  await new Promise((resolve) => setTimeout(resolve, Math.max(0, exp * 1000 - Date.now()) + 1100));
  google.release('answer');
  assert.equal((await finish).answer.result, 'refused');
  assert.equal((await setup.store.rows('SELECT 1 FROM connections_accounts')).length, 0);
});

test('a rejection whose answer never ends is not reachable, and the row does not change', async () => {
  const setup = await setUp();
  const id = await setup.connect(PRETEND_ACCOUNTS.work);
  const before = await setup.row(id);
  const neverEnds = googleSignIn(
    async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(JSON.stringify({ error: 'invalid_grant' })));
          },
        }),
        { status: 400 },
      ),
    50,
  );
  const real = openConnections({ store: setup.store, key: await readKey(setup.install.signInKey!), google: neverEnds, returnTo: `${setup.install.origin}${RETURN_PATH}` });
  assert.deepEqual(await real.signIn(id), { kind: 'not_reachable' });
  assert.deepEqual(await setup.row(id), before);
});

test('a set-up Google refuses changes nothing, and only a whole renewal answer is usable', async () => {
  const setup = await setUp();
  const id = await setup.connect(PRETEND_ACCOUNTS.work);
  const before = await setup.row(id);
  setup.next.push('reject_setup');
  assert.deepEqual(await setup.connections.signIn(id), { kind: 'setup_refused' });
  assert.deepEqual(await setup.row(id), before);
  const whole = { access_token: 'pretend-short.whole', token_type: 'Bearer', expires_in: 3599 };
  for (const fields of [
    { ...whole, token_type: undefined },
    { ...whole, token_type: 'mac' },
    { ...whole, expires_in: undefined },
    { ...whole, expires_in: '3599' },
    { ...whole, expires_in: 0 },
    { ...whole, expires_in: -5 },
    { ...whole, access_token: undefined },
  ]) {
    setup.next.push({ fields });
    assert.deepEqual(await setup.connections.signIn(id), { kind: 'not_reachable' }, JSON.stringify(fields));
    assert.deepEqual(await setup.row(id), before);
  }
  setup.next.push({ fields: whole });
  assert.deepEqual(await setup.connections.signIn(id), { kind: 'ready', bearer: 'pretend-short.whole' });
});

test('a sign-in Google rejects becomes needs-sign-in and stays so until the person signs in again; not reachable changes nothing', async () => {
  const setup = await setUp();
  const id = await setup.connect(PRETEND_ACCOUNTS.work);
  const before = await setup.row(id);

  for (const quiet of ['not_reachable', 'redirect'] as const) {
    setup.next.push(quiet);
    assert.equal((await setup.connections.signIn(id)).kind, quiet === 'redirect' ? 'refused_address' : 'not_reachable');
    assert.deepEqual(await setup.row(id), before);
  }

  setup.next.push('reject');
  assert.deepEqual(await setup.connections.signIn(id), { kind: 'needs_sign_in' });
  const rejected = await setup.row(id);
  assert.equal(rejected.state, 'needs-sign-in');
  assert.equal(rejected.sign_in, null);
  assert.equal(rejected.setup, before.setup);
  assert.equal(rejected.version, before.version + 1);
  // It stays so: Google is not even asked again.
  const asked = setup.forms.length;
  assert.deepEqual(await setup.connections.signIn(id), { kind: 'needs_sign_in' });
  assert.equal(setup.forms.length, asked);
  const listed = await setup.door.run(YOU, 'account_list', {});
  assert.equal((listed.answer.accounts as { state: string }[])[0]!.state, 'needs-sign-in');

  // Until the person signs in again, with the set-up it kept.
  const start = await setup.door.run(YOU, 'account_connect_start', { account: id });
  const finish = await setup.door.run(NOBODY, 'account_connect_finish', pretendAllow(String(start.answer.address), { as: PRETEND_ACCOUNTS.work }));
  assert.equal(finish.answer.result, 'connected');
  assert.equal((await setup.row(id)).state, 'connected');
  assert.equal((await setup.connections.signIn(id)).kind, 'ready');

  // A rejection held while the person signs in again does not undo the new sign-in.
  const google = setup.holdGoogle();
  const renewal = setup.connections.signIn(id);
  await reaches(google.reached, renewal);
  const restart = await setup.door.run(YOU, 'account_connect_start', { account: id });
  await setup.door.run(NOBODY, 'account_connect_finish', pretendAllow(String(restart.answer.address), { as: PRETEND_ACCOUNTS.work }));
  google.release('reject');
  assert.equal((await renewal).kind, 'not_reachable');
  assert.equal((await setup.row(id)).state, 'connected');
});

test('the key is in no table, and a row written with one key cannot be read with another', async () => {
  const setup = await setUp();
  const id = await setup.connect(PRETEND_ACCOUNTS.work);
  const pending = await setup.door.run(YOU, 'account_connect_start', { label: 'Home', ...pretendSetup(madeUp('secret')) });

  const key = setup.install.signInKey!;
  const database = await setup.install.database();
  const tables = (await database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'").all<{ name: string }>()).results;
  let everything = '';
  for (const { name } of tables) {
    everything += JSON.stringify((await database.prepare(`SELECT * FROM "${name}"`).all()).results);
  }
  assert.equal(everything.includes(key), false);
  assert.equal(everything.includes(Buffer.from(key, 'base64url').toString('hex')), false);

  const other = await setup.withKey(madeUpKey());
  const before = await setup.row(id);
  assert.deepEqual(await other.connections.signIn(id), { kind: 'unreadable' });
  assert.deepEqual(await setup.row(id), before);
  assert.equal((await other.door.run(YOU, 'account_connect_start', { account: id })).answer.result, 'no_google_setup');
  const finish = await other.door.run(NOBODY, 'account_connect_finish', pretendAllow(String(pending.answer.address), { as: PRETEND_ACCOUNTS.home }));
  assert.equal(finish.answer.result, 'refused');
  // With the right key, the same row still opens.
  assert.equal((await setup.connections.signIn(id)).kind, 'ready');
  // With no key at all, nothing opens and nothing changes.
  const keyless = openConnections({ store: setup.store, key: null, google: pretendGoogle(), returnTo: `${setup.install.origin}${RETURN_PATH}` });
  assert.deepEqual(await keyless.signIn(id), { kind: 'unreadable' });
  assert.deepEqual(await setup.row(id), before);
});

test('the table keeps only sealed values, and a sign-in exactly while the account is connected', async () => {
  const setup = await setUp();
  const id = await setup.connect(PRETEND_ACCOUNTS.work);
  const database = await setup.install.database();
  const refused = async (sql: string, ...values: unknown[]) => {
    await assert.rejects(database.prepare(sql).bind(...values).run(), /CHECK constraint failed/, sql);
  };
  await refused('UPDATE connections_accounts SET sign_in = ? WHERE id = ?', 'a plain lasting sign-in', id);
  await refused('UPDATE connections_accounts SET setup = ? WHERE id = ?', 'a plain client secret', id);
  await refused('UPDATE connections_accounts SET sign_in = NULL WHERE id = ?', id);
  await refused("UPDATE connections_accounts SET state = 'disconnected' WHERE id = ?", id);
  await refused("INSERT INTO connections_pending (fingerprint, made_at, account, label, return_to, nonce, sealed) VALUES ('f', 'now', NULL, 'Work', 'here', 'n', 'a plain verifier')");
});

test('a key is 32 bytes, and a sealed value opens only with its key, in its own place', async () => {
  for (const wrong of [undefined, '', 'short', madeUpKey().slice(1), `${madeUpKey().slice(0, 42)}=`, `${madeUpKey().slice(0, 42)}+`]) {
    assert.equal(await readKey(wrong), null, String(wrong));
  }
  const key = (await readKey(madeUpKey()))!;
  const sealed = await seal(key, 'a lasting sign-in', 'connections_accounts:1:sign_in');
  assert.match(sealed, /^v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+$/);
  assert.equal(sealed.includes('lasting'), false);
  assert.equal(await unseal(key, sealed, 'connections_accounts:1:sign_in'), 'a lasting sign-in');
  assert.equal(await unseal(key, sealed, 'connections_accounts:2:sign_in'), null);
  assert.equal(await unseal(key, sealed, 'connections_accounts:1:setup'), null);
  assert.equal(await unseal((await readKey(madeUpKey()))!, sealed, 'connections_accounts:1:sign_in'), null);
  const [form, iv, body] = sealed.split('.');
  // The first character's bits are all used, so changing it always changes the value.
  const changed = `${body!.startsWith('A') ? 'B' : 'A'}${body!.slice(1)}`;
  assert.equal(await unseal(key, [form, iv, changed].join('.'), 'connections_accounts:1:sign_in'), null);
  // A fresh IV each time: the same text never seals the same way twice.
  assert.notEqual(await seal(key, 'a lasting sign-in', 'connections_accounts:1:sign_in'), sealed);
});
