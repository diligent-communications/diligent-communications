// The owner's calendar grant, kept by connections apart from the mailbox's
// own sign-in, against the pretend Google on a test install: a separate start
// at You only, its own one-time value, PKCE and nonce, the same Google
// account checked, and its own sealed lasting sign-in. Every value is made
// up, and nothing reaches Google or a calendar.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import type { Answer } from '../../../contracts/operation.ts';
import type { Caller } from '../../../contracts/who.ts';
import { openAccess } from '../../access/src/access.ts';
import { RETURN_PATH } from '../../host/src/addresses.ts';
import { PART_TABLES, partsWork } from '../../host/src/parts.ts';
import { madeUp, startInstall } from '../../host/test/helpers/local-install.ts';
import type { Install } from '../../host/test/helpers/local-install.ts';
import { openDoor } from '../../operations/src/door.ts';
import { noReaderYet } from '../../sources/src/sources.ts';
import { openStore } from '../../store/src/store.ts';
import type { Store } from '../../store/src/store.ts';
import { CALENDAR_EVENTS_OWNED, googleCalendar } from '../src/calendar.ts';
import type { CalendarAsked, CalendarClient, CalendarEvent } from '../src/calendar.ts';
import { CALENDAR_SCOPES, GMAIL_MODIFY, ONE_TIME_MINUTES, openConnections } from '../src/connections.ts';
import type { Connections } from '../src/connections.ts';
import { readKey } from '../src/seal.ts';
import { MARKS, PRETEND_ACCOUNTS, pretendAllow, pretendGoogle, pretendSetup } from './helpers/pretend-google.ts';
import type { Behaviour, PretendGoogle } from './helpers/pretend-google.ts';

const YOU: Caller = { kind: 'you', session: 'test' };
const NOBODY: Caller = { kind: 'nobody' };
const ACTOR: Caller = { kind: 'agent', id: 'a1b2c3', name: 'actor', level: 'act', on: true };
const PREPARER: Caller = { kind: 'agent', id: 'd4e5f6', name: 'preparer', level: 'prepare', on: true };
const SETUP = pretendSetup(madeUp('secret'));
const REPO = path.resolve(import.meta.dirname, '../../..');

let install: Install;
let store: Store;
let key: CryptoKey | null;

before(async () => {
  install = await startInstall({ pretendGoogle: true });
  store = await openStore((await install.database()) as unknown as D1Database, PART_TABLES);
  key = await readKey(install.signInKey!);
});

after(async () => {
  await install?.close();
});

beforeEach(async () => {
  await store.land([
    { sql: 'DELETE FROM connections_calendar', values: [] },
    { sql: 'DELETE FROM connections_pending', values: [] },
    { sql: 'DELETE FROM connections_accounts', values: [] },
  ]);
});

// How the pretend Google answers renewals for a test: by default as Google
// would, with the permissions the lasting sign-in was given.
type Harness = { google: PretendGoogle; connections: Connections; run(caller: Caller, name: string, input: Record<string, unknown>): Promise<Answer> };

function harness(behave?: (form: Readonly<Record<string, string>>) => Behaviour | Promise<Behaviour>): Harness {
  const google = pretendGoogle(behave === undefined ? {} : { behave });
  const connections = openConnections({ store, key, google, returnTo: `${install.origin}${RETURN_PATH}` });
  const door = openDoor({ store, work: partsWork(store, openAccess({ store, setupCode: madeUp('setup-code') }), noReaderYet, connections) });
  return { google, connections, run: async (caller, name, input) => (await door.run(caller, name, input)).answer };
}

async function connectMail(on: Harness, as: string, input: Record<string, unknown> = { label: 'Work', ...SETUP }): Promise<string> {
  const start = await on.run(YOU, 'account_connect_start', input);
  assert.equal(start.result, 'open_this');
  const finish = await on.run(NOBODY, 'account_connect_finish', pretendAllow(String(start.address), { as }));
  assert.equal(finish.result, 'connected', String(finish.description));
  return (finish.account as { id: string }).id;
}

async function startCalendar(on: Harness, account: string): Promise<Answer> {
  const start = await on.run(YOU, 'account_connect_start', { grant: 'calendar', account });
  assert.equal(start.result, 'open_this', String(start.description));
  return start;
}

async function grantCalendar(on: Harness, account: string, as: string, choice: Partial<{ grant: string }> = {}): Promise<Answer> {
  const start = await startCalendar(on, account);
  return on.run(NOBODY, 'account_connect_finish', pretendAllow(String(start.address), { as, ...choice }));
}

type RawAccount = Record<string, unknown>;
const accountRaw = async (id: string): Promise<RawAccount | undefined> => (await store.rows<RawAccount>('SELECT * FROM connections_accounts WHERE id = ?', id))[0];
const calendarRaw = async (id: string): Promise<RawAccount | undefined> => (await store.rows<RawAccount>('SELECT * FROM connections_calendar WHERE account = ?', id))[0];

// Every row of every table, as text, to look for any pretend value in the clear.
async function everything(): Promise<string> {
  const tables = await store.rows<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'");
  const all: unknown[] = [];
  for (const { name } of tables) all.push(name, await store.rows(`SELECT * FROM "${name}"`));
  return JSON.stringify(all);
}

function assertNoPretendValue(text: string, what: string): void {
  for (const mark of Object.values(MARKS)) assert.equal(text.includes(mark), false, `${what} holds ${mark}`);
  assert.equal(/pretend-(lasting|short|code)\./.test(text), false, what);
}

// A calendar client that records what it was handed and sends nothing.
function recordingClient(): CalendarClient & { bearers: string[] } {
  const bearers: string[] = [];
  const created = (fields: Record<string, unknown>): CalendarAsked => ({ kind: 'answer', status: 200, fields, over: false, retry_after: null });
  return {
    bearers,
    async insert(bearer, event) {
      bearers.push(bearer);
      return created({ id: event.id, status: 'confirmed', summary: event.summary, start: event.start, end: event.end });
    },
    async get(bearer, id) {
      bearers.push(bearer);
      return created({ id, status: 'confirmed' });
    },
  };
}

const EVENT: CalendarEvent = {
  id: `dc${'0123456789abcdef'.repeat(2)}01234567`,
  summary: 'Made-up site walk',
  start: { dateTime: '2027-03-10T09:00:00-05:00', timeZone: 'America/New_York' },
  end: { dateTime: '2027-03-10T10:00:00-05:00', timeZone: 'America/New_York' },
  attendees: [],
};
const targetOf = (account: string) => ({ account, calendar: 'primary', event: EVENT.id });
const subjectOf = (bearer: string) => bearer.split('.')[1];

test('the calendar grant starts only at You, for a connected account, asking for the calendar alone', async () => {
  const on = harness();
  const work = await connectMail(on, PRETEND_ACCOUNTS.work);
  const kept = await accountRaw(work);

  const start = await startCalendar(on, work);
  const values = new URL(String(start.address)).searchParams;
  assert.equal(values.get('scope'), CALENDAR_SCOPES.join(' '));
  assert.equal(values.get('scope'), `openid email ${CALENDAR_EVENTS_OWNED}`);
  assert.equal(values.get('scope')!.includes('gmail'), false);
  assert.equal(values.get('include_granted_scopes'), null);
  assert.equal(values.get('prompt'), 'consent');
  assert.equal(values.get('access_type'), 'offline');
  assert.equal(values.get('code_challenge_method'), 'S256');
  assert.ok(values.get('nonce'));
  // The Google set-up the account keeps, not one typed in.
  assert.equal(values.get('client_id'), SETUP.client_id);
  // Only the one-time value's fingerprint is kept, with nothing in the clear.
  const pending = await store.rows<{ account: string; label: string | null; fingerprint: string; sealed: string }>('SELECT account, label, fingerprint, sealed FROM connections_pending');
  assert.equal(pending.length, 1);
  assert.equal(pending[0]!.account, work);
  assert.equal(pending[0]!.label, null);
  assert.equal(pending[0]!.sealed.includes(values.get('state')!), false);
  assert.match(pending[0]!.sealed, /^v1\./);

  // No agent at any level, no capture of a session, and no unsigned caller.
  for (const caller of [ACTOR, PREPARER, NOBODY]) {
    assert.notEqual((await on.run(caller, 'account_connect_start', { grant: 'calendar', account: work })).result, 'open_this');
  }
  assert.equal((await on.run(ACTOR, 'account_connect_start', { grant: 'calendar', account: work })).result, 'not_allowed');

  // What the start takes.
  assert.equal((await on.run(YOU, 'account_connect_start', { grant: 'calendar' })).result, 'invalid_input');
  assert.equal((await on.run(YOU, 'account_connect_start', { grant: 'calendar', account: work, label: 'Other' })).result, 'invalid_input');
  assert.equal((await on.run(YOU, 'account_connect_start', { grant: 'calendar', account: work, ...pretendSetup(madeUp('other')) })).result, 'invalid_input');
  assert.equal((await on.run(YOU, 'account_connect_start', { grant: 'mail', account: work })).result, 'invalid_input');
  assert.equal((await on.run(YOU, 'account_connect_start', { grant: 'calendar', account: 'ffffffffffffffff' })).result, 'no_google_setup');

  // A start changes nothing of the account and grants nothing.
  assert.deepEqual(await accountRaw(work), kept);
  assert.equal(await calendarRaw(work), undefined);
  assert.deepEqual((await on.connections.calendarGrants().accounts()).ids, []);
});

test('a calendar grant keeps its own sealed sign-in and leaves the mailbox exactly as it was', async () => {
  const on = harness();
  const work = await connectMail(on, PRETEND_ACCOUNTS.work);
  const mailbox = await accountRaw(work);

  const finish = await grantCalendar(on, work, PRETEND_ACCOUNTS.work);
  assert.equal(finish.result, 'connected', String(finish.description));
  assert.equal((finish.account as { id: string }).id, work);
  // The mailbox's sign-in, set-up, state, label, address, permission and version are untouched.
  assert.deepEqual(await accountRaw(work), mailbox);
  const grant = await calendarRaw(work);
  assert.ok(grant);
  assert.match(String(grant.sign_in), /^v1\./);
  assert.equal(grant.scope, CALENDAR_SCOPES.join(' '));
  assert.equal(grant.version, 1);
  assert.equal((await store.rows('SELECT 1 FROM connections_pending')).length, 0);
  assertNoPretendValue(await everything(), 'the database');
  assertNoPretendValue(JSON.stringify(finish), 'the answer');

  const grants = on.connections.calendarGrants();
  assert.deepEqual((await grants.accounts()).ids, [work]);
  const signIn = await grants.signIn(work);
  assert.equal(signIn.kind, 'ready');
  if (signIn.kind !== 'ready') return;
  assert.ok(signIn.granted.includes(CALENDAR_EVENTS_OWNED));
  assert.equal(subjectOf(signIn.bearer), PRETEND_ACCOUNTS.work);
  assert.equal(await signIn.stillGranted(), true);

  // The calendar's renewal uses its own lasting sign-in, never the mailbox's.
  const mailRenewal = await on.connections.signIn(work);
  assert.equal(mailRenewal.kind, 'ready');
  const refreshes = on.google.forms.filter((form) => form.grant_type === 'refresh_token').map((form) => form.refresh_token);
  assert.equal(refreshes.length, 2);
  assert.notEqual(refreshes[0], refreshes[1]);
  // The mailbox still has no calendar permission of its own: a Gmail renewal never names it.
  assert.equal((await accountRaw(work))!.can_change, 1);
});

test('a Gmail-only account, and an account connected before the grant existed, has no calendar and keeps its mail', async () => {
  const on = harness();
  const work = await connectMail(on, PRETEND_ACCOUNTS.work);
  // The install as it was before the calendar step: the table not there and
  // the step not recorded. Opening it again applies the step.
  await store.land([
    { sql: 'DROP TABLE connections_calendar', values: [] },
    { sql: "DELETE FROM store_upgrades WHERE part = 'connections' AND step = 4", values: [] },
  ]);
  const before = await accountRaw(work);
  store = await openStore((await install.database()) as unknown as D1Database, PART_TABLES);
  const upgraded = harness();
  assert.deepEqual(await accountRaw(work), before);
  assert.equal((await store.rows("SELECT 1 FROM store_upgrades WHERE part = 'connections' AND step = 4")).length, 1);

  const grants = upgraded.connections.calendarGrants();
  assert.deepEqual((await grants.accounts()).ids, []);
  assert.deepEqual(await grants.signIn(work), { kind: 'unavailable', why: 'not_granted' });
  // Its mail is as usable as before.
  assert.equal((await upgraded.connections.signIn(work)).kind, 'ready');
  const listed = await upgraded.run(YOU, 'account_list', {});
  assert.deepEqual((listed.accounts as { id: string; state: string }[]).map(({ id, state }) => [id, state]), [[work, 'connected']]);

  // Through the adapter: no account offered, and an insert handed in anyway sends nothing.
  const client = recordingClient();
  const side = googleCalendar(grants, client);
  assert.deepEqual((await side.accounts()).ids, []);
  assert.deepEqual(await side.provider.insert(targetOf(work), EVENT, { sendUpdates: 'none' }), { kind: 'refused', reason: 'forbidden', sent: false });
  assert.deepEqual(client.bearers, []);
  // No refresh was asked for the calendar.
  assert.equal(upgraded.google.forms.filter((form) => form.grant_type === 'refresh_token').length, 1);
});

test('same-subject reauthorization both ways: each keeps the other grant', async () => {
  const on = harness();
  const work = await connectMail(on, PRETEND_ACCOUNTS.work);

  // Calendar after Gmail: the mailbox is untouched.
  const mailbox = await accountRaw(work);
  assert.equal((await grantCalendar(on, work, PRETEND_ACCOUNTS.work)).result, 'connected');
  assert.deepEqual(await accountRaw(work), mailbox);
  const grant = await calendarRaw(work);
  const ready = await on.connections.calendarGrants().signIn(work);
  assert.equal(ready.kind, 'ready');

  // Gmail again after Calendar: the calendar grant is untouched and its
  // renewal handed over before stays good.
  const again = await connectMail(on, PRETEND_ACCOUNTS.work, { account: work });
  assert.equal(again, work);
  assert.notDeepEqual(await accountRaw(work), mailbox);
  assert.equal((await accountRaw(work))!.state, 'connected');
  assert.deepEqual(await calendarRaw(work), grant);
  assert.equal(ready.kind === 'ready' && (await ready.stillGranted()), true);
  assert.equal((await on.connections.calendarGrants().signIn(work)).kind, 'ready');

  // Calendar again: its own version goes up, the old renewal no longer holds,
  // and the mailbox stays as the Gmail sign-in left it.
  const mailboxNow = await accountRaw(work);
  assert.equal((await grantCalendar(on, work, PRETEND_ACCOUNTS.work)).result, 'connected');
  assert.deepEqual(await accountRaw(work), mailboxNow);
  assert.equal((await calendarRaw(work))!.version, 2);
  assert.notEqual((await calendarRaw(work))!.sign_in, grant!.sign_in);
  assert.equal(ready.kind === 'ready' && (await ready.stillGranted()), false);
});

// Whether `account_list` shows the account with its calendar granted: the
// flag alone, never the grant.
async function listedCalendar(on: Harness, account: string): Promise<unknown> {
  const listed = await on.run(YOU, 'account_list', {});
  return (listed.accounts as { id: string; can_calendar: unknown }[]).find((one) => one.id === account)?.can_calendar;
}

test('a mailbox that needs signing in again keeps its calendar, and a calendar revoked keeps the mailbox', async () => {
  const on = harness();
  const work = await connectMail(on, PRETEND_ACCOUNTS.work);
  assert.equal(await listedCalendar(on, work), false);
  const granted = await grantCalendar(on, work, PRETEND_ACCOUNTS.work);
  assert.equal(granted.result, 'connected');
  assert.equal((granted.account as { can_calendar: unknown }).can_calendar, true);
  assert.equal(await listedCalendar(on, work), true);
  const grant = await calendarRaw(work);

  // Learn the calendar's lasting sign-in from its renewal, then have Google
  // reject only the mailbox's.
  const learn = harness();
  assert.equal((await learn.connections.calendarGrants().signIn(work)).kind, 'ready');
  const calendarLasting = learn.google.forms.at(-1)!.refresh_token!;
  const rejecting = harness((form) => (form.grant_type === 'refresh_token' && form.refresh_token !== calendarLasting ? 'reject' : 'answer'));
  assert.equal((await rejecting.connections.signIn(work)).kind, 'needs_sign_in');
  assert.equal((await accountRaw(work))!.state, 'needs-sign-in');
  assert.deepEqual(await calendarRaw(work), grant);
  assert.equal(await listedCalendar(on, work), true);
  assert.deepEqual((await rejecting.connections.calendarGrants().accounts()).ids, [work]);
  assert.equal((await rejecting.connections.calendarGrants().signIn(work)).kind, 'ready');

  // Signed in again, then Google rejects only the calendar's lasting sign-in.
  await connectMail(on, PRETEND_ACCOUNTS.work, { account: work });
  const mailbox = await accountRaw(work);
  const revoked = harness((form) => (form.grant_type === 'refresh_token' && form.refresh_token === calendarLasting ? 'reject' : 'answer'));
  const client = recordingClient();
  const side = googleCalendar(revoked.connections.calendarGrants(), client);
  assert.deepEqual(await side.provider.insert(targetOf(work), EVENT, { sendUpdates: 'none' }), { kind: 'refused', reason: 'forbidden', sent: false });
  assert.deepEqual(await side.provider.read(targetOf(work)), { kind: 'unknown' });
  assert.deepEqual(client.bearers, []);
  assert.equal(await calendarRaw(work), undefined);
  assert.deepEqual(await accountRaw(work), mailbox);
  assert.equal((await revoked.connections.signIn(work)).kind, 'ready');
  assert.deepEqual((await revoked.connections.calendarGrants().accounts()).ids, []);
  assert.equal(await listedCalendar(on, work), false);
});

test('a declined, narrowed or unstated grant at the return keeps nothing', async () => {
  const on = harness();
  const work = await connectMail(on, PRETEND_ACCOUNTS.work);
  const mailbox = await accountRaw(work);

  const declined = await startCalendar(on, work);
  assert.equal((await on.run(NOBODY, 'account_connect_finish', pretendAllow(String(declined.address), 'decline'))).result, 'refused');
  for (const grant of ['openid email', `openid email ${GMAIL_MODIFY}`, `openid email ${CALENDAR_EVENTS_OWNED}.readonly`]) {
    const answer = await grantCalendar(on, work, PRETEND_ACCOUNTS.work, { grant });
    assert.equal(answer.result, 'refused', grant);
    assert.match(String(answer.description), /calendar was not given/, grant);
  }
  // An exchange answer that does not say what it granted mints nothing.
  const unstated = harness((form) =>
    form.grant_type === 'authorization_code' ? { fields: { access_token: 'made-up-short', token_type: 'Bearer', expires_in: 3599, refresh_token: 'made-up-lasting' } } : 'answer',
  );
  const start = await startCalendar(unstated, work);
  const answer = await unstated.run(NOBODY, 'account_connect_finish', pretendAllow(String(start.address), { as: PRETEND_ACCOUNTS.work }));
  assert.equal(answer.result, 'refused');
  assert.match(String(answer.description), /did not say which permissions/);

  assert.equal(await calendarRaw(work), undefined);
  assert.deepEqual(await accountRaw(work), mailbox);
  assert.deepEqual((await on.connections.calendarGrants().accounts()).ids, []);
});

test('another Google account, a used or run-out value, or a disconnect meanwhile keeps nothing', async () => {
  const on = harness();
  const work = await connectMail(on, PRETEND_ACCOUNTS.work);
  const home = await connectMail(on, PRETEND_ACCOUNTS.home, { label: 'Home', ...SETUP });
  const rows = async () => [await accountRaw(work), await accountRaw(home)];
  const mailboxes = await rows();

  // Another subject, even one with an account here, is never this account's calendar.
  for (const as of [PRETEND_ACCOUNTS.home, PRETEND_ACCOUNTS.shapes]) {
    const answer = await grantCalendar(on, work, as);
    assert.equal(answer.result, 'refused', as);
    assert.match(String(answer.description), /not the one this sign-in was started for/);
  }
  assert.equal(await calendarRaw(work), undefined);
  assert.equal(await calendarRaw(home), undefined);
  assert.equal((await store.rows('SELECT 1 FROM connections_accounts')).length, 2);

  // A value used once is refused the second time, and keeps nothing more.
  const start = await startCalendar(on, work);
  const returned = pretendAllow(String(start.address), { as: PRETEND_ACCOUNTS.work });
  assert.equal((await on.run(NOBODY, 'account_connect_finish', returned)).result, 'connected');
  const grant = await calendarRaw(work);
  assert.equal((await on.run(NOBODY, 'account_connect_finish', returned)).result, 'refused');
  assert.deepEqual(await calendarRaw(work), grant);

  // A value that ran out is refused.
  const late = await startCalendar(on, home);
  await store.land([{ sql: 'UPDATE connections_pending SET made_at = ?', values: [new Date(Date.now() - (ONE_TIME_MINUTES * 60_000 + 1000)).toISOString()] }]);
  assert.equal((await on.run(NOBODY, 'account_connect_finish', pretendAllow(String(late.address), { as: PRETEND_ACCOUNTS.home }))).result, 'refused');
  assert.equal(await calendarRaw(home), undefined);

  // A grant started, then the account disconnected, then the return: refused.
  const stale = await startCalendar(on, home);
  assert.equal((await on.run(YOU, 'account_disconnect', { account: home, request_id: crypto.randomUUID() })).result, 'disconnected');
  const answer = await on.run(NOBODY, 'account_connect_finish', pretendAllow(String(stale.address), { as: PRETEND_ACCOUNTS.home }));
  assert.equal(answer.result, 'refused');
  assert.equal(await calendarRaw(home), undefined);
  // And a disconnected account cannot start one.
  assert.equal((await on.run(YOU, 'account_connect_start', { grant: 'calendar', account: home })).result, 'no_google_setup');

  // The mail of both accounts is as it was, but for the disconnect asked for.
  const [workNow] = await rows();
  assert.deepEqual(workNow, mailboxes[0]);
  assertNoPretendValue(await everything(), 'the database');
});

test('a renewal that omits the permissions keeps the verified grant; one that names them without the calendar narrows it', async () => {
  const on = harness();
  const work = await connectMail(on, PRETEND_ACCOUNTS.work);
  assert.equal((await grantCalendar(on, work, PRETEND_ACCOUNTS.work)).result, 'connected');
  const grant = await calendarRaw(work);
  const short = `pretend-short.${PRETEND_ACCOUNTS.work}.${MARKS.short}.renewed`;
  const renewing = (fields: Record<string, unknown>) =>
    harness((form) => (form.grant_type === 'refresh_token' ? { fields: { access_token: short, token_type: 'Bearer', expires_in: 3599, ...fields } } : 'answer'));

  // No `scope`: unchanged, as verified when granted. Nothing is written.
  const omitted = await renewing({}).connections.calendarGrants().signIn(work);
  assert.equal(omitted.kind, 'ready');
  assert.deepEqual(omitted.kind === 'ready' && [...omitted.granted], CALENDAR_SCOPES.slice());
  assert.deepEqual(await calendarRaw(work), grant);

  // A `scope` that cannot be read, a set-up refused, Google not reached or an
  // answer sent elsewhere: nothing sent and nothing erased.
  for (const behaviour of [{ fields: { access_token: short, token_type: 'Bearer', expires_in: 3599, scope: 7 } }, 'reject_setup', 'not_reachable', 'redirect'] as const) {
    const answer = await harness((form) => (form.grant_type === 'refresh_token' ? behaviour : 'answer')).connections.calendarGrants().signIn(work);
    assert.deepEqual(answer, { kind: 'unavailable', why: 'not_reachable' }, JSON.stringify(behaviour));
    assert.deepEqual(await calendarRaw(work), grant);
  }

  // Named, with the calendar among them: ready, as named.
  const named = await renewing({ scope: `openid ${CALENDAR_EVENTS_OWNED}` }).connections.calendarGrants().signIn(work);
  assert.deepEqual(named.kind === 'ready' && [...named.granted], ['openid', CALENDAR_EVENTS_OWNED]);

  // Named without the calendar: narrowed. The grant is erased and nothing is sent.
  const narrowed = renewing({ scope: `openid email ${GMAIL_MODIFY}` });
  const client = recordingClient();
  const side = googleCalendar(narrowed.connections.calendarGrants(), client);
  assert.deepEqual(await side.provider.insert(targetOf(work), EVENT, { sendUpdates: 'none' }), { kind: 'refused', reason: 'forbidden', sent: false });
  assert.deepEqual(client.bearers, []);
  assert.equal(await calendarRaw(work), undefined);
  // A later renewal that omits the permissions does not bring it back.
  assert.deepEqual(await renewing({}).connections.calendarGrants().signIn(work), { kind: 'unavailable', why: 'not_granted' });
  assert.equal((await accountRaw(work))!.state, 'connected');

  // Revoked: the same. Granted again, revoked, then a renewal that names
  // nothing: still no grant, and nothing sent.
  assert.equal((await grantCalendar(on, work, PRETEND_ACCOUNTS.work)).result, 'connected');
  assert.deepEqual(await harness((form) => (form.grant_type === 'refresh_token' ? 'reject' : 'answer')).connections.calendarGrants().signIn(work), { kind: 'unavailable', why: 'not_granted' });
  assert.equal(await calendarRaw(work), undefined);
  const after = googleCalendar(renewing({}).connections.calendarGrants(), client);
  assert.deepEqual(await after.provider.insert(targetOf(work), EVENT, { sendUpdates: 'none' }), { kind: 'refused', reason: 'forbidden', sent: false });
  assert.deepEqual(client.bearers, []);
  assert.equal((await accountRaw(work))!.state, 'connected');
});

test('a revoked or narrowed renewal erases only the grant it renewed: a newer grant landing meanwhile stays', async () => {
  const on = harness();
  const work = await connectMail(on, PRETEND_ACCOUNTS.work);
  const short = `pretend-short.${PRETEND_ACCOUNTS.work}.${MARKS.short}.renewed`;
  const cases: [string, Behaviour][] = [
    ['revoked', 'reject'],
    ['narrowed', { fields: { access_token: short, token_type: 'Bearer', expires_in: 3599, scope: `openid email ${GMAIL_MODIFY}` } }],
  ];
  for (const [what, behaviour] of cases) {
    assert.equal((await grantCalendar(on, work, PRETEND_ACCOUNTS.work)).result, 'connected', what);
    const read = await calendarRaw(work);
    // Google's answer to the old grant's renewal is held until the owner has
    // granted the calendar again.
    let newer: Record<string, unknown> | undefined;
    const held = harness(async (form) => {
      if (form.grant_type !== 'refresh_token') return 'answer';
      assert.equal((await grantCalendar(on, work, PRETEND_ACCOUNTS.work)).result, 'connected', what);
      newer = await calendarRaw(work);
      return behaviour;
    });
    const answer = await held.connections.calendarGrants().signIn(work);
    assert.equal(answer.kind, 'unavailable', what);
    assert.equal(newer!.version, Number(read!.version) + 1, what);
    // The newer grant is untouched, and is ready.
    assert.deepEqual(await calendarRaw(work), newer, what);
    assert.equal((await on.connections.calendarGrants().signIn(work)).kind, 'ready', what);
  }
});

test('disconnect erases the calendar grant with the mailbox sign-in, and signing in again does not restore it', async () => {
  const on = harness();
  const work = await connectMail(on, PRETEND_ACCOUNTS.work);
  assert.equal((await grantCalendar(on, work, PRETEND_ACCOUNTS.work)).result, 'connected');
  const ready = await on.connections.calendarGrants().signIn(work);
  assert.equal(ready.kind, 'ready');
  const check = (await on.connections.calendarGrants().accounts()).check(work);
  assert.equal(await store.land([check]), 'landed');

  const answer = await on.run(YOU, 'account_disconnect', { account: work, request_id: crypto.randomUUID() });
  assert.equal(answer.result, 'disconnected');
  assert.match(String(answer.description), /calendar permission was erased too/);
  assert.equal((answer.account as { can_calendar: unknown }).can_calendar, false);
  assert.equal(await calendarRaw(work), undefined);
  assert.equal(await listedCalendar(on, work), false);
  assert.equal(ready.kind === 'ready' && (await ready.stillGranted()), false);
  assert.equal(await store.land([check]), 'clash');
  assert.deepEqual((await on.connections.calendarGrants().accounts()).ids, []);

  // Signing the mailbox in again brings its mail back, not its calendar.
  await connectMail(on, PRETEND_ACCOUNTS.work, { account: work });
  assert.equal((await accountRaw(work))!.state, 'connected');
  assert.equal(await calendarRaw(work), undefined);
  assert.deepEqual(await on.connections.calendarGrants().signIn(work), { kind: 'unavailable', why: 'not_granted' });
  // The calendar is granted again on its own.
  assert.equal((await grantCalendar(on, work, PRETEND_ACCOUNTS.work)).result, 'connected');
  assert.deepEqual((await on.connections.calendarGrants().accounts()).ids, [work]);
  assert.equal(await listedCalendar(on, work), true);
});

test('the adapter sends only with the granted account\'s own sign-in, and a grant moved to another account does not open', async () => {
  const on = harness();
  const work = await connectMail(on, PRETEND_ACCOUNTS.work);
  const home = await connectMail(on, PRETEND_ACCOUNTS.home, { label: 'Home', ...SETUP });
  assert.equal((await grantCalendar(on, work, PRETEND_ACCOUNTS.work)).result, 'connected');

  const client = recordingClient();
  const side = googleCalendar(on.connections.calendarGrants(), client);
  assert.deepEqual((await side.accounts()).ids, [work]);
  assert.equal((await side.provider.insert(targetOf(work), EVENT, { sendUpdates: 'none' })).kind, 'created');
  assert.deepEqual(client.bearers.map(subjectOf), [PRETEND_ACCOUNTS.work]);
  // The Gmail-only account next to it has no calendar.
  assert.deepEqual(await side.provider.insert(targetOf(home), EVENT, { sendUpdates: 'none' }), { kind: 'refused', reason: 'forbidden', sent: false });
  assert.equal(client.bearers.length, 1);

  // The sealed grant is bound to its own account: copied to another, it does not open.
  const sealed = (await calendarRaw(work))!.sign_in as string;
  await store.land([{ sql: "INSERT INTO connections_calendar (account, sign_in, scope, version, granted_at) VALUES (?, ?, ?, 1, '2026-12-04T00:00:00.000Z')", values: [home, sealed, CALENDAR_SCOPES.join(' ')] }]);
  const forms = on.google.forms.length;
  assert.deepEqual(await on.connections.calendarGrants().signIn(home), { kind: 'unavailable', why: 'not_reachable' });
  assert.equal(on.google.forms.length, forms);
  assert.deepEqual(await side.provider.insert(targetOf(home), EVENT, { sendUpdates: 'none' }), { kind: 'refused', reason: 'refused', sent: false });
  assert.equal(client.bearers.length, 1);
});

test('no other part reads the calendar grant, and only the adapter is handed its sign-in', () => {
  const files = (dir: string): string[] =>
    readdirSync(path.join(REPO, dir), { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory() ? files(path.join(dir, entry.name)) : entry.name.endsWith('.ts') || entry.name.endsWith('.js') ? [path.join(dir, entry.name).split(path.sep).join('/')] : [],
    );
  const sources = ['modules', 'contracts', 'packages'].flatMap(files).filter((file) => !file.includes('/test/') && !file.includes('node_modules'));
  const naming = (pattern: RegExp) => sources.filter((file) => pattern.test(readFileSync(path.join(REPO, file), 'utf8')));
  // The table is connections' own.
  assert.deepEqual(naming(/connections_calendar/), ['modules/connections/src/connections.ts']);
  // The grants are made in connections and used by the adapter; an entry that
  // composes the calendar may hand them to it, and nothing else.
  for (const file of naming(/calendarGrants\(|CalendarSignIn/)) {
    assert.ok(['modules/connections/src/connections.ts', 'modules/connections/src/calendar.ts', 'modules/host/src/worker.ts'].includes(file), file);
  }
  // Effects, the command line and the agent connection never see a sign-in or a way to name another Google account.
  for (const file of sources.filter((one) => /^modules\/(effects|cli|mcp)\//.test(one))) {
    const text = readFileSync(path.join(REPO, file), 'utf8');
    assert.equal(/\bbearer\b|refresh_token|calendarGrants|connections_calendar|provider_id/.test(text), false, file);
  }
});
