// The actual operation door and D1 batch, with one competing operation
// inserted immediately before the Contacts landing.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { Caller } from '../../../contracts/who.ts';
import { openAccess } from '../../access/src/access.ts';
import { openConnections } from '../../connections/src/connections.ts';
import { googleContacts } from '../../connections/src/google-contacts.ts';
import { readKey } from '../../connections/src/seal.ts';
import { PRETEND_ACCOUNTS, pretendAllow, pretendGoogle, pretendSetup } from '../../connections/test/helpers/pretend-google.ts';
import { PART_TABLES, partsWork } from '../../host/src/parts.ts';
import { madeUp, madeUpKey, startInstall } from '../../host/test/helpers/local-install.ts';
import type { Install } from '../../host/test/helpers/local-install.ts';
import { openDoor } from '../../operations/src/door.ts';
import type { Door } from '../../operations/src/door.ts';
import { noReaderYet } from '../../sources/src/sources.ts';
import { openStore } from '../../store/src/store.ts';
import type { Store } from '../../store/src/store.ts';
import type { ListedSuggestion } from '../src/contact-suggestions.ts';

const nobody: Caller = { kind: 'nobody' };
const startInput = { grant: 'contacts', ...pretendSetup('landing') };
let install: Install;
let store: Store;
let door: Door;
let work: ReturnType<typeof partsWork>;
let owner: Caller;
let other: Caller;
let password = madeUp('contacts-password');
let setupCode = madeUp('contacts-setup');
let reads = 0;
let revoked = false;
let page: unknown[];
const person = (id: string, name: string) => ({
  resourceName: `people/fixture${id}`,
  names: [{ displayName: name }],
  emailAddresses: [{ value: `${id}@example.com` }],
});

before(async () => {
  install = await startInstall();
  store = await openStore((await install.database()) as unknown as D1Database, PART_TABLES);
  const key = await readKey(madeUpKey());
  const google = pretendGoogle({ behave: (form) => revoked && form.grant_type === 'refresh_token' ? 'reject' : 'answer' });
  const access = openAccess({ store, setupCode });
  const connections = openConnections({
    store, key, google, returnTo: `${install.origin}/connect/google`, contactsReturn: true, sessionStanding: access.sessionStanding,
  });
  const read = googleContacts(connections.contactsSignIn, async () => {
    reads += 1;
    return Response.json({ connections: page, totalItems: page.length });
  }, key);
  work = partsWork(store, access, noReaderYet, connections, undefined, undefined, undefined, undefined, undefined, undefined, read);
  door = openDoor({ store, work });
  assert.equal((await door.run(nobody, 'password_set', { code: setupCode, password })).answer.result, 'set');
  owner = await signIn();
  other = await signIn();
});

after(async () => { await install?.close(); });

async function signIn(): Promise<Caller> {
  const result = await door.run(nobody, 'sign_in', { password });
  assert.equal(result.answer.result, 'signed_in');
  assert.ok(result.session && 'begin' in result.session);
  const { caller } = await openAccess({ store, setupCode }).identify({ token: null, session: result.session.begin });
  assert.equal(caller.kind, 'you');
  return caller;
}

async function call(name: string, input: Record<string, unknown> = {}, caller = owner, through = door) {
  return (await through.run(caller, name, input)).answer;
}

async function consent(caller = owner, account: string = PRETEND_ACCOUNTS.work) {
  const started = await call('account_connect_start', startInput, caller);
  assert.equal(started.result, 'open_this');
  return pretendAllow(String(started.address), { as: account });
}

async function connect(caller = owner, account?: string) {
  assert.equal((await call('account_connect_finish', await consent(caller, account), nobody)).result, 'contacts_connected');
}

async function interleave(name: string, input: Record<string, unknown>, change: () => Promise<void>, caller = owner) {
  let landed = false;
  const gated: Store = { ...store, async land(writes) {
    if (!landed && writes.length > 0) {
      landed = true;
      await change();
    }
    return store.land(writes);
  } };
  const result = await call(name, input, caller, openDoor({ store: gated, work }));
  assert.ok(landed, 'the competing call reached the first landing');
  return result;
}

async function queued() {
  return (await call('contact_suggestion_list')).suggestions as ListedSuggestion[];
}

test('Contacts starts and cookie-free returns must land under the initiating session and starting grant', async () => {
  const starting = await interleave('account_connect_start', startInput, async () => {
    assert.equal((await call('sign_out')).result, 'signed_out');
  });
  assert.equal(starting.result, 'not_signed_in');
  assert.deepEqual(await store.rows('SELECT * FROM connections_pending'), []);
  owner = await signIn();

  const signedOut = await consent();
  assert.equal((await call('sign_out')).result, 'signed_out');
  assert.equal((await call('account_connect_finish', signedOut, nobody)).result, 'refused');
  owner = await signIn();

  const reset = await consent();
  const denied = await interleave('account_connect_finish', reset, async () => {
    setupCode = madeUp('contacts-new-setup');
    password = madeUp('contacts-reset-password');
    const access = openAccess({ store, setupCode });
    const recovery = openDoor({ store, work: { ...work, ...access.work } });
    assert.equal((await call('password_set', { code: setupCode, password }, nobody, recovery)).result, 'set');
  }, nobody);
  assert.equal(denied.result, 'refused');
  assert.match(denied.description, /session ended/);
  assert.deepEqual(await store.rows('SELECT * FROM connections_contacts'), []);
  owner = await signIn();
  other = await signIn();

  await connect();
  const replace = await consent(owner, PRETEND_ACCOUNTS.home);
  const superseded = await interleave('account_connect_finish', replace, async () => {
    revoked = true;
    try {
      assert.equal((await call('contacts_preview', {}, other)).result, 'not_granted');
    } finally {
      revoked = false;
    }
  }, nobody);
  assert.equal(superseded.result, 'refused');
  assert.match(superseded.description, /connection changed/);
  assert.deepEqual(await store.rows('SELECT * FROM connections_contacts'), []);
});

test('the final preview and stage landings withhold data and suggestions on replacement or sign-out', async () => {
  await connect();
  page = [person('held', 'Fixture Held Contact')];
  const before = reads;
  const preview = await interleave('contacts_preview', {}, async () => {
    assert.equal((await call('contacts_disconnect', {}, other)).result, 'contacts_disconnected');
    await connect(other, PRETEND_ACCOUNTS.home);
  });
  assert.equal(preview.result, 'not_granted');
  assert.equal(preview.contacts, undefined);
  assert.equal(preview.preview, undefined);
  assert.equal(reads, before + 1, 'the same call does not preview the replacement grant on retry');

  const approved = await call('contacts_preview');
  const staged = await interleave('contacts_stage', { preview: approved.preview }, async () => {
    assert.equal((await call('sign_out')).result, 'signed_out');
  });
  assert.equal(staged.result, 'not_signed_in');
  assert.deepEqual(await store.rows('SELECT * FROM people_google_contact_revisions'), []);
  assert.deepEqual(await store.rows('SELECT * FROM people_suggestions'), []);
  owner = await signIn();

  const endedPreview = await interleave('contacts_preview', {}, async () => {
    assert.equal((await call('sign_out')).result, 'signed_out');
  });
  assert.equal(endedPreview.result, 'not_signed_in');
  assert.equal(endedPreview.contacts, undefined);
  owner = await signIn();
});

test('stage refuses an expanded eligible set even when the older decision lands just before it', async () => {
  page = [person('revision', 'Fixture Earlier Name')];
  const first = await call('contacts_preview');
  assert.equal((await call('contacts_stage', { preview: first.preview })).staged, 1);
  const [earlier] = await queued();
  page = [person('new', 'Fixture New Contact'), person('revision', 'Fixture Revised Name')];
  const reviewed = await call('contacts_preview');
  assert.deepEqual((reviewed.contacts as { disposition: string }[]).map((row) => row.disposition), ['available', 'earlier_pending']);
  const refused = await interleave('contacts_stage', { preview: reviewed.preview }, async () => {
    assert.equal((await call('contact_suggestion_dismiss', { suggestion: earlier!.id, request_id: 'earlier-decision' }, other)).result, 'dismissed');
  });
  assert.equal(refused.result, 'page_changed');
  assert.match(refused.description, /More contacts became eligible/);
  assert.deepEqual(await queued(), []);
  assert.equal((await call('contacts_stage', { preview: reviewed.preview })).result, 'page_changed');
  const fresh = await call('contacts_preview');
  assert.equal((await call('contacts_stage', { preview: fresh.preview })).staged, 2);
  assert.equal((await call('contacts_stage', { preview: fresh.preview })).staged, 0);
});
