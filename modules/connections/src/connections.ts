import { Buffer } from 'node:buffer';
import type { OwnerSession } from '../../access/src/access.ts';
import { isAccountAddress, isAccountState } from '../../../contracts/account.ts';
import type { Account, AccountState } from '../../../contracts/account.ts';
import type { Outcome, Work, Write } from '../../../contracts/operation.ts';
import type { Caller } from '../../../contracts/who.ts';
import { settingsOf } from '../../store/src/settings.ts';
import { stillTrue } from '../../store/src/store.ts';
import type { Store, Tables } from '../../store/src/store.ts';
import { CALENDAR_EVENTS_OWNED } from './calendar.ts';
import type { CalendarGrants, CalendarSignIn } from './calendar.ts';
import { CONTACTS_SCOPES, hasContactsScope } from './google-contacts.ts';
import type { ContactsSignIn } from './google-contacts.ts';
import { originalAddress } from './google.ts';
import type { AttachmentCall, DraftCall, Google, MailAnswer, MailCall } from './google.ts';
import { randomValue, seal, sha256, unseal } from './seal.ts';

export const REFERENCE_LEVEL_DESCRIPTION =
  "At this install's handover level, reference, Diligent asks Google nothing for an agent: the agent reads the mail through Google's own connection.";

// Check before opening a mailbox, since even opening it may renew the sign-in.
export async function referenceRefusal(store: Store, caller: Caller, account: string): Promise<Outcome | undefined> {
  if (caller.kind === 'agent' && (await settingsOf(store)).handover_level === 'reference') {
    return { answer: { result: 'reference_level', description: `At this install's handover level, reference, Diligent asks Google nothing for an agent: the mail of the mailbox ${account} is read through Google's own connection.` } };
  }
}

// What Diligent asks Google for: which account this is and its address, and
// to read and organise its mail. Google's page on Gmail's permissions says of
// `gmail.modify`: "This scope does not allow immediate, permanent deletion of
// threads and messages", and every Gmail call that deletes for good requires
// `https://mail.google.com/`, which is never asked for. Google's OpenID Connect
// page says a request that begins with `openid` also asks for `profile`,
// `email` or both. A mailbox connected before asked for `gmail.readonly`: it
// reads, and changes nothing until it is signed in again.
export const GMAIL_READ = 'https://www.googleapis.com/auth/gmail.readonly';
export const GMAIL_MODIFY = 'https://www.googleapis.com/auth/gmail.modify';
export const SCOPES = ['openid', 'email', GMAIL_MODIFY] as const;
// What the owner's separate calendar grant asks Google for: which account this
// is, to check it is the account already connected, and the one calendar
// permission. It never asks for Gmail, and a Gmail sign-in never asks for it.
export const CALENDAR_SCOPES = ['openid', 'email', CALENDAR_EVENTS_OWNED] as const;
const CONTACTS_PENDING = 'google-contacts';

// How long a one-time value works, in minutes (a proposal).
export const ONE_TIME_MINUTES = 10;

// The issuers Google's ID token may name, as its OpenID Connect page lists them.
const ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];

// What a value from Google may look like before it is kept or used. Anything
// longer or of another form is not read on.
const GOOGLE_VALUE = /^[\x21-\x7e]{1,4096}$/;
const PROVIDER_ID = /^[A-Za-z0-9_-]{1,255}$/;
// A Google client ID, such as 1234-abcd.apps.googleusercontent.com, and a
// client secret: letters, digits, dashes and underscores.
const CLIENT_ID = /^[0-9]{1,30}-[a-z0-9]{1,64}\.apps\.googleusercontent\.com$/;
const CLIENT_SECRET = /^[A-Za-z0-9_-]{1,200}$/;

// Each account is one row. The sealed columns hold only values sealed with
// the install's key: the table refuses anything else. `sign_in`, the lasting
// sign-in Google gave, is there exactly while the account is connected.
// `version` goes up with every write of the sign-in.
export const connectionsTables: Tables = {
  part: 'connections',
  steps: [
    `CREATE TABLE connections_accounts (
      id TEXT PRIMARY KEY,
      provider_id TEXT NOT NULL UNIQUE,
      label TEXT NOT NULL CHECK (length(label) BETWEEN 1 AND 60),
      address TEXT NOT NULL CHECK (length(address) BETWEEN 3 AND 254),
      state TEXT NOT NULL CHECK (state IN ('connected', 'needs-sign-in', 'disconnected')),
      state_at TEXT NOT NULL,
      setup TEXT NOT NULL CHECK (setup GLOB 'v1.*.*'),
      sign_in TEXT CHECK (sign_in GLOB 'v1.*.*'),
      version INTEGER NOT NULL CHECK (version >= 1),
      made_at TEXT NOT NULL,
      CHECK ((state = 'connected') = (sign_in IS NOT NULL))
    ) STRICT`,
    `CREATE TABLE connections_pending (
      fingerprint TEXT PRIMARY KEY,
      made_at TEXT NOT NULL,
      account TEXT,
      label TEXT CHECK (label IS NULL OR length(label) BETWEEN 1 AND 60),
      return_to TEXT NOT NULL,
      nonce TEXT NOT NULL,
      sealed TEXT NOT NULL CHECK (sealed GLOB 'v1.*.*')
    ) STRICT`,
    // Whether the mailbox's sign-in may change its mail: Google granted
    // `gmail.modify`. A mailbox connected before this step reads only, until
    // it is signed in again.
    "ALTER TABLE connections_accounts ADD COLUMN can_change INTEGER NOT NULL DEFAULT 0 CHECK (can_change IN (0, 1))",
    // The owner's calendar grant, one row per account at most, apart from the
    // mailbox's own sign-in: its own lasting sign-in and the Google set-up it
    // was given to, sealed together, the permissions Google's answer said it
    // granted, and its own version. A row is there exactly while a verified
    // calendar grant is, so an account connected before this step has none.
    `CREATE TABLE connections_calendar (
      account TEXT PRIMARY KEY,
      sign_in TEXT NOT NULL CHECK (sign_in GLOB 'v1.*.*'),
      scope TEXT NOT NULL CHECK (length(scope) BETWEEN 1 AND 4096),
      version INTEGER NOT NULL CHECK (version >= 1),
      granted_at TEXT NOT NULL
    ) STRICT`,
    `CREATE TABLE connections_contacts (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      source TEXT NOT NULL CHECK (length(source) = 64),
      generation TEXT NOT NULL,
      sign_in TEXT NOT NULL CHECK (sign_in GLOB 'v1.*.*')
    ) STRICT`,
  ],
};

type AccountRow = {
  id: string;
  provider_id: string;
  label: string;
  address: string;
  state: AccountState;
  state_at: string;
  setup: string;
  sign_in: string | null;
  version: number;
  can_change: number;
  // Whether the account has the owner's calendar grant: 1 or 0, read with
  // the row, never the grant itself.
  can_calendar: number;
};

type PendingRow = { fingerprint: string; account: string | null; label: string | null; return_to: string; nonce: string; sealed: string };

type Setup = { client_id: string; client_secret: string };

type CalendarRow = { account: string; sign_in: string; scope: string; version: number };

// What a one-time value was made for: a mailbox's sign-in, or the owner's
// calendar grant for an account already connected. A value made before the
// calendar grant existed carries no purpose, and is a mailbox's.
type Purpose = 'mail' | 'calendar' | 'contacts';
type ContactsRow = { source: string; generation: string; sign_in: string };

// An account whose calendar the owner granted: the grant is there and the
// account is not disconnected. The mailbox's own sign-in and state are not
// read, so a mailbox that needs signing in again keeps its calendar.
const CALENDAR_GRANTED =
  "FROM connections_calendar JOIN connections_accounts ON connections_accounts.id = connections_calendar.account WHERE connections_accounts.state != 'disconnected'";

// What asking for an account's sign-in came to. Only connections' own code
// ever reads `bearer`, to make a request to Google for another part.
export type SignIn =
  | { kind: 'ready'; bearer: string }
  | { kind: 'needs_sign_in' }
  | { kind: 'not_reachable' }
  | { kind: 'refused_address' }
  | { kind: 'setup_refused' }
  | { kind: 'unreadable' }
  | { kind: 'disconnected' }
  | { kind: 'unknown_account' };

// One mailbox, open for the length of one call: each request to Gmail is
// made with a short-lived sign-in its caller never sees. `stillConnected` is
// a write that changes nothing and makes a landing clash unless the account is
// still connected with the sign-in this was opened with, so a disconnect or a
// sign-in again that lands first wins. `isStillConnected` is the same
// condition as a read, in one query, for a part that must know before it
// sends a request. `original` is where the person opens one of its messages
// in Gmail's own web mail, built from the mailbox's address and Gmail's ID
// for the message only, or null when the ID is not of its form.
export type Mailbox = {
  // The mailbox's own From address, as Google gave it.
  address: string;
  ask(request: MailCall | DraftCall | AttachmentCall): Promise<MailAnswer>;
  // Up to BATCH_PARTS requests in one bundle, each answered in the order given.
  askAll(requests: readonly MailCall[]): Promise<MailAnswer[]>;
  stillConnected: Write;
  isStillConnected(): Promise<boolean>;
  original(id: string): string | null;
};

// What opening a mailbox came to, and how many database queries it took.
// When the sign-in could not be used, `stillAsRead` is a write that changes
// nothing and makes a landing clash unless the account is still at the version
// that renewal read, or, when Google rejected the sign-in, at the version its
// own write of the rejection left, so that what was found is never kept
// against a sign-in made since. It is null when there was no account to read.
export type MailboxOpened = ({ kind: 'ready'; mailbox: Mailbox } | { kind: Exclude<SignIn['kind'], 'ready'>; stillAsRead: Write | null }) & { queries: number };
type MailboxForChange = MailboxOpened | { kind: 'needs_wider_permission'; queries: number };

export type Connections = {
  work: Readonly<Record<string, Work>>;
  // The trusted current workspace origin derived from `returnTo`, or null when
  // opened without a request address.
  origin: string | null;
  // The owner's calendar grants, for the calendar adapter in calendar.ts
  // alone: an account with none, a Gmail-only one included, is not listed and
  // has no sign-in. See the contract, step 7.
  calendarGrants(): CalendarGrants;
  contactsSignIn(expected?: string): Promise<ContactsSignIn>;
  // A usable short-lived sign-in for one account, renewed from the lasting one
  // each time it is asked for, and kept by nobody. See the contract, step 7.
  signIn(account: string, now?: Date): Promise<SignIn>;
  // One mailbox, open for one call, for another part's requests to Gmail. It
  // renews the sign-in once, as `signIn` does. See the contract, step 7.
  openMailbox(account: string): Promise<MailboxOpened>;
  openMailbox(account: string, permission: 'change'): Promise<MailboxForChange>;
  // The accounts and their states, in the order they were made. One query.
  accountStates(): Promise<{ id: string; state: AccountState }[]>;
  // Mailboxes eligible for prepared replies, without opening Gmail. The
  // guard checks the same eligibility in the landing that queues one.
  draftAccounts(): Promise<{ ids: string[]; check(account: string): Write }>;
  // Whether a connected mailbox's sign-in may only read its mail, as one
  // connected before `gmail.modify` was asked for may; null when no account
  // has that ID. A mailbox that is not connected is not read-only: opening it
  // says what it is. One query, and no request to Google.
  readOnly(account: string): Promise<boolean | null>;
};

// Whether an account has the owner's calendar grant, as one column of its row.
const CAN_CALENDAR = 'EXISTS (SELECT 1 FROM connections_calendar WHERE connections_calendar.account = connections_accounts.id) AS can_calendar';
const ACCOUNT_COLUMNS = `id, provider_id, label, address, state, state_at, setup, sign_in, version, can_change, ${CAN_CALENDAR}`;

// An account as it is shown. `can_calendar` is only whether the calendar may
// be added to: never the grant, its permissions or its sign-in. A
// disconnected account has none.
function accountOf(row: Pick<AccountRow, 'id' | 'label' | 'address' | 'state' | 'state_at' | 'can_change' | 'can_calendar'>): Account {
  return {
    id: row.id,
    label: row.label,
    address: row.address,
    state: row.state,
    state_at: row.state_at,
    can_change: row.can_change === 1,
    can_calendar: row.state !== 'disconnected' && row.can_calendar === 1,
  };
}

function where(table: string, row: string, column: string): string {
  return `${table}:${row}:${column}`;
}

function newId(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(8))).toString('hex');
}

function isSetup(value: unknown): value is Setup {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as Setup).client_id === 'string' &&
    typeof (value as Setup).client_secret === 'string'
  );
}

function parsed(text: string | null): unknown {
  if (text === null) {
    return null;
  }
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

// What an ID token from Google says, when it is for this set-up and still
// current: the account, its address if Google gave one, and the nonce it
// carries. The token came straight from Google's token address over HTTPS, so
// its fields are read without checking its signature, as Google's OpenID
// Connect page says of a token received that way. Its claims are checked
// strictly: the issuer is exactly one of Google's two, the audience is exactly
// this set-up's client ID and nothing more, and its expiry is a time to come.
function accountInToken(token: unknown, clientId: string, now: Date): { sub: string; email: unknown; nonce: unknown } | null {
  if (typeof token !== 'string' || token.length > 8192) {
    return null;
  }
  const [, payload] = token.split('.');
  const fields = parsed(payload === undefined ? null : Buffer.from(payload, 'base64url').toString('utf8'));
  if (typeof fields !== 'object' || fields === null) {
    return null;
  }
  const { iss, aud, exp, sub, email, nonce } = fields as Record<string, unknown>;
  if (typeof iss !== 'string' || !ISSUERS.includes(iss) || aud !== clientId) {
    return null;
  }
  if (typeof exp !== 'number' || !Number.isFinite(exp) || exp * 1000 <= now.getTime()) {
    return null;
  }
  if (typeof sub !== 'string' || !PROVIDER_ID.test(sub)) {
    return null;
  }
  return { sub, email, nonce };
}

// The later of two UTC times written the one way. A state's time is never
// written earlier than the one already on the row, so when the door makes a
// call again after a clash, the time does not go backwards.
function later(at: string, kept: string): string {
  return at > kept ? at : kept;
}

function answer(result: string, description: string, fields: Record<string, unknown> = {}): Outcome {
  return { answer: { result, description, ...fields } };
}

// The permissions an answer from Google's token address names, null when it
// names none, or unreadable. Google's page on refreshing says the answer's
// `scope` lists the permissions the token grants; an answer without it is
// read as leaving them unchanged, never as granting or taking any away.
function grantedIn(scope: unknown): string[] | null | 'unreadable' {
  if (scope === undefined) return null;
  if (typeof scope !== 'string' || scope.length > 4096) return 'unreadable';
  return scope.split(' ').filter((one) => one !== '');
}

// Only a complete, live Bearer renewal can be used at a resource endpoint.
function renewedBearer(fields: Record<string, unknown>): string | null {
  const { access_token: bearer, token_type: kind, expires_in: lifetime } = fields;
  if (typeof bearer !== 'string' || !GOOGLE_VALUE.test(bearer) || typeof kind !== 'string' || kind.toLowerCase() !== 'bearer') return null;
  return typeof lifetime === 'number' && Number.isFinite(lifetime) && lifetime > 0 ? bearer : null;
}

function invalid(about: string): Outcome {
  return answer('invalid_input', `The input is not what this operation takes. For \`account_connect_start\`, ${about}.`);
}

function originOf(returnTo: string | null): string | null {
  if (returnTo === null) return null;
  try {
    const parsed = new URL(returnTo);
    return (parsed.protocol === 'https:' || parsed.protocol === 'http:') && parsed.origin !== 'null'
      ? parsed.origin
      : null;
  } catch {
    return null;
  }
}

export function openConnections(options: {
  store: Store; key: CryptoKey | null; google: Google; returnTo: string | null; sessionStanding?: OwnerSession; contactsReturn?: boolean; onDisconnect?: (id: string) => Write;
}): Connections {
  const { store, key, google, returnTo, sessionStanding, contactsReturn } = options;

  async function accountRow(id: string, on: Store = store): Promise<AccountRow | undefined> {
    return (await on.rows<AccountRow>(`SELECT ${ACCOUNT_COLUMNS} FROM connections_accounts WHERE id = ?`, id))[0];
  }

  async function sealedJson(value: unknown, at: string): Promise<string> {
    return seal(key!, JSON.stringify(value), at);
  }

  async function openedJson(sealed: string | null, at: string): Promise<unknown> {
    return key === null || sealed === null ? null : parsed(await unseal(key, sealed, at));
  }

  function refused(why: string): Outcome {
    return answer('refused', `The return was refused, and nothing was kept from it: ${why}.`);
  }

  async function contactsRow(): Promise<ContactsRow | undefined> {
    return (await store.rows<ContactsRow>('SELECT source, generation, sign_in FROM connections_contacts WHERE id = 1'))[0];
  }

  function contactsAsRead(generation: string | null): Write {
    return stillTrue('SELECT 1 WHERE (SELECT generation FROM connections_contacts WHERE id = 1) IS ?', [generation]);
  }

  function openedContacts(row: ContactsRow) {
    return openedJson(row.sign_in, where('connections_contacts', row.generation, 'sign_in'));
  }

  async function contactsFinish(
    pending: PendingRow, setup: Setup, lasting: unknown, idToken: unknown, scope: unknown,
    ownerCheck: Write, priorGeneration: string | null,
  ): Promise<Outcome> {
    const granted = grantedIn(scope);
    if (!Array.isArray(granted) || !hasContactsScope(granted)) {
      return refused('Google did not grant the separate read-only Contacts permission');
    }
    if (typeof lasting !== 'string' || !GOOGLE_VALUE.test(lasting)) {
      return refused('Google gave no lasting Contacts sign-in');
    }
    const named = accountInToken(idToken, setup.client_id, new Date());
    if (named === null || !isAccountAddress(named.email) || typeof named.nonce !== 'string' ||
        (await sha256(named.nonce)).toString('hex') !== pending.nonce) {
      return refused('Google did not verify the account for this Contacts sign-in');
    }
    const source = (await sha256(named.sub)).toString('hex');
    const generation = randomValue(16);
    const sealed = await sealedJson({ ...setup, lasting, address: named.email }, where('connections_contacts', generation, 'sign_in'));
    return {
      answer: { result: 'contacts_connected', description: 'Google Contacts is connected for read-only previews.' },
      as: 'you',
      writes: [
        ownerCheck,
        contactsAsRead(priorGeneration),
        stillTrue('SELECT 1 FROM connections_pending WHERE fingerprint = ? AND account = ?', [pending.fingerprint, CONTACTS_PENDING]),
        { sql: 'DELETE FROM connections_pending WHERE fingerprint = ?', values: [pending.fingerprint] },
        { sql: 'INSERT INTO connections_contacts (id, source, generation, sign_in) VALUES (1, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET source = excluded.source, generation = excluded.generation, sign_in = excluded.sign_in',
          values: [source, generation, sealed] },
      ],
    };
  }

  // The return of the owner's calendar grant. It keeps only the calendar's own
  // sign-in, for the account the grant was started for, and changes nothing of
  // the mailbox: its sign-in, state, address, label and permission stay.
  async function calendarFinish(got: {
    pending: PendingRow;
    fingerprint: string;
    setup: Setup;
    lasting: unknown;
    idToken: unknown;
    scope: unknown;
    now: Date;
  }): Promise<Outcome> {
    const { pending, fingerprint, setup, lasting, idToken, scope, now } = got;
    // Only a grant Google's answer names is kept: an answer that does not say
    // what it granted, or does not grant the calendar, keeps nothing.
    const granted = grantedIn(scope);
    if (granted === null || granted === 'unreadable') {
      return refused("Google's answer did not say which permissions were given");
    }
    if (!granted.includes(CALENDAR_EVENTS_OWNED)) {
      return refused('the permission to add to the calendar was not given');
    }
    if (typeof lasting !== 'string' || !GOOGLE_VALUE.test(lasting)) {
      return refused('Google gave no lasting sign-in');
    }
    const named = accountInToken(idToken, setup.client_id, new Date());
    if (named === null) {
      return refused("Google's answer did not say which account this is");
    }
    if (typeof named.nonce !== 'string' || (await sha256(named.nonce)).toString('hex') !== pending.nonce) {
      return refused("Google's answer was not for this sign-in");
    }
    // The account is the one the grant was started for, by Google's lasting
    // ID alone: never its label or address, and never another account.
    const row = pending.account === null ? undefined : await accountRow(pending.account);
    if (row === undefined || row.provider_id !== named.sub) {
      return refused('the Google account that signed in is not the one this sign-in was started for');
    }
    if (row.state === 'disconnected') {
      return refused(`the mailbox "${row.label}" was disconnected meanwhile`);
    }
    const held = (await store.rows<{ version: number }>('SELECT version FROM connections_calendar WHERE account = ?', row.id))[0];
    const at = now.toISOString();
    const sealed = await sealedJson({ lasting, ...setup }, where('connections_calendar', row.id, 'sign_in'));
    const writes: Write[] = [
      stillTrue('SELECT 1 FROM connections_pending WHERE fingerprint = ?', [fingerprint]),
      { sql: 'DELETE FROM connections_pending WHERE fingerprint = ?', values: [fingerprint] },
      // Still this Google account, and not disconnected. The mailbox's own
      // version is not read: its signing in again meanwhile changes nothing here.
      stillTrue("SELECT 1 FROM connections_accounts WHERE id = ? AND provider_id = ? AND state != 'disconnected'", [row.id, row.provider_id]),
    ];
    if (held === undefined) {
      writes.push(
        stillTrue('SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM connections_calendar WHERE account = ?)', [row.id]),
        { sql: 'INSERT INTO connections_calendar (account, sign_in, scope, version, granted_at) VALUES (?, ?, ?, 1, ?)', values: [row.id, sealed, granted.join(' '), at] },
      );
    } else {
      writes.push(
        stillTrue('SELECT 1 FROM connections_calendar WHERE account = ? AND version = ?', [row.id, held.version]),
        { sql: 'UPDATE connections_calendar SET sign_in = ?, scope = ?, granted_at = ?, version = version + 1 WHERE account = ?', values: [sealed, granted.join(' '), at, row.id] },
      );
    }
    return {
      answer: {
        result: 'connected',
        description: `The calendar of "${row.label}" is granted: the owner may add events to its primary calendar. The mailbox is as it was.`,
        account: { ...accountOf(row), can_calendar: true },
      },
      as: 'you',
      on: `account:${row.id}`,
      writes,
    };
  }

  const work: Record<string, Work> = {
    async account_connect_start({ caller, input, now }) {
      const label = input.label as string | undefined;
      const accountId = input.account as string | undefined;
      const clientId = input.client_id as string | undefined;
      const clientSecret = input.client_secret as string | undefined;
      const purpose: Purpose = input.grant === 'calendar' || input.grant === 'contacts' ? input.grant : 'mail';
      if (purpose === 'contacts' && (accountId !== undefined || label !== undefined || clientId === undefined || clientSecret === undefined)) {
        return invalid('`grant` contacts takes only its own `client_id` and `client_secret`');
      }
      if (purpose === 'calendar' && accountId === undefined) {
        return invalid('`grant` calendar needs `account`, the connected account whose calendar it is');
      }
      if (purpose === 'calendar' && (label !== undefined || clientId !== undefined || clientSecret !== undefined)) {
        return invalid('`grant` calendar takes only `account`: it uses the Google set-up that account keeps');
      }
      if ((clientId === undefined) !== (clientSecret === undefined)) {
        return invalid('give both `client_id` and `client_secret`, or neither');
      }
      if (clientId !== undefined && !CLIENT_ID.test(clientId)) {
        return invalid('`client_id` must be a Google client ID, ending in .apps.googleusercontent.com');
      }
      if (clientSecret !== undefined && !CLIENT_SECRET.test(clientSecret)) {
        return invalid('`client_secret` must be letters, digits, dashes or underscores');
      }
      if (purpose === 'mail' && accountId === undefined && label === undefined) {
        return invalid('`label` is missing: a new mailbox needs one');
      }
      if (key === null) {
        if (purpose === 'contacts') return answer('no_key', 'This install has no key to keep a Contacts sign-in.');
        return answer('no_key', 'This install has no key to keep a sign-in or a Google set-up with, so no mailbox can be connected.');
      }
      if (returnTo === null) {
        return answer('no_google_setup', 'This program has no way to reach Google.');
      }
      const row = accountId === undefined ? undefined : await accountRow(accountId);
      if (accountId !== undefined && row === undefined) {
        return answer('no_google_setup', 'No account has that ID, so no Google set-up is kept for it.');
      }
      if (purpose === 'calendar' && row?.state === 'disconnected') {
        return answer('no_google_setup', `The mailbox "${row.label}" is disconnected: sign it in again before granting its calendar.`);
      }
      let setup: Setup;
      if (clientId !== undefined && clientSecret !== undefined) {
        setup = { client_id: clientId, client_secret: clientSecret };
      } else if (row !== undefined) {
        const kept = await openedJson(row.setup, where('connections_accounts', row.id, 'setup'));
        if (!isSetup(kept)) {
          return answer('no_google_setup', `The Google set-up kept for "${row.label}" does not open with this install's key.`);
        }
        setup = kept;
      } else {
        return answer('no_google_setup', 'No Google set-up was given, and a new mailbox has none kept.');
      }

      const state = randomValue();
      const verifier = randomValue();
      // Google puts the nonce in the ID token it gives back. Only its
      // fingerprint is kept, beside the one-time value's.
      const nonce = randomValue();
      const fingerprint = (await sha256(state)).toString('hex');
      const redirect = purpose === 'contacts' ? `${returnTo}/contacts` : returnTo;
      const values = new URLSearchParams({
        client_id: setup.client_id,
        redirect_uri: redirect,
        response_type: 'code',
        scope: (purpose === 'contacts' ? CONTACTS_SCOPES : purpose === 'calendar' ? CALENDAR_SCOPES : SCOPES).join(' '),
        access_type: 'offline',
        prompt: 'consent',
        state,
        code_challenge: (await sha256(verifier)).toString('base64url'),
        code_challenge_method: 'S256',
        nonce,
      });
      if (purpose === 'contacts') values.set('include_granted_scopes', 'false');
      const address = google.signInPage(values);
      if (address === null) {
        return answer('no_google_setup', 'This program has no way to reach Google.');
      }
      if (purpose === 'contacts') {
        const owner = caller.kind === 'you' ? sessionStanding?.(caller.session) : undefined;
        if (caller.kind !== 'you' || owner === undefined || !(await owner.holds())) {
          return answer('not_signed_in', 'Sign in again to connect Google Contacts.');
        }
        const priorGeneration = (await contactsRow())?.generation ?? null;
        const sealed = await sealedJson({ verifier, ...setup, grant: purpose, owner: caller.session, priorGeneration }, where('connections_pending', fingerprint, 'sealed'));
        return {
          answer: { result: 'open_this', description: 'Open Google to allow Diligent to read the names, phone numbers and email addresses in your Google Contacts.', address },
          writes: [
            owner.check,
            contactsAsRead(priorGeneration),
            { sql: 'DELETE FROM connections_pending WHERE account = ? OR made_at <= ?', values: [CONTACTS_PENDING, new Date(now.getTime() - ONE_TIME_MINUTES * 60_000).toISOString()] },
            { sql: 'INSERT INTO connections_pending (fingerprint, made_at, account, label, return_to, nonce, sealed) VALUES (?, ?, ?, NULL, ?, ?, ?)',
              values: [fingerprint, now.toISOString(), CONTACTS_PENDING, redirect, (await sha256(nonce)).toString('hex'), sealed] },
          ],
        };
      }
      // The purpose is sealed with the verifier, so a return cannot change it.
      const sealed = await sealedJson({ verifier, ...setup, ...(purpose === 'mail' ? {} : { grant: purpose }) }, where('connections_pending', fingerprint, 'sealed'));
      if (purpose === 'calendar') {
        return {
          answer: {
            result: 'open_this',
            description: `Open this address in a browser. It is Google's own permission page. It asks which Google account this is, to check it is the one "${row!.label}" is connected with, and to see, create, change and delete events on the calendars it owns. Diligent adds an event to its primary calendar only when the owner adds it, with no guests and no notifications, and changes nothing else. The mailbox's own permission is not changed. It works once, for ${ONE_TIME_MINUTES} minutes.`,
            address,
          },
          on: `account:${row!.id}`,
          writes: [
            { sql: 'DELETE FROM connections_pending WHERE made_at <= ?', values: [new Date(now.getTime() - ONE_TIME_MINUTES * 60_000).toISOString()] },
            {
              sql: 'INSERT INTO connections_pending (fingerprint, made_at, account, label, return_to, nonce, sealed) VALUES (?, ?, ?, ?, ?, ?, ?)',
              values: [fingerprint, now.toISOString(), row!.id, null, returnTo, (await sha256(nonce)).toString('hex'), sealed],
            },
          ],
        };
      }
      return {
        answer: {
          result: 'open_this',
          description: `Open this address in a browser. It is Google's own permission page. It asks which Google account this is and its address, and to read and organise its mail: archive, labels, read or unread, star, Trash and spam. Diligent can also save unsent drafts. Google's page says this permission can also compose and send mail. Diligent sends a draft only when the owner asks it to, and never permanently deletes sent or received mail. The owner's Discard permanently deletes only the owner's unsent draft. It works once, for ${ONE_TIME_MINUTES} minutes.`,
          address,
        },
        ...(row === undefined ? {} : { on: `account:${row.id}` }),
        writes: [
          // Values that have run out are removed with each start.
          { sql: 'DELETE FROM connections_pending WHERE made_at <= ?', values: [new Date(now.getTime() - ONE_TIME_MINUTES * 60_000).toISOString()] },
          {
            sql: 'INSERT INTO connections_pending (fingerprint, made_at, account, label, return_to, nonce, sealed) VALUES (?, ?, ?, ?, ?, ?, ?)',
            values: [fingerprint, now.toISOString(), row?.id ?? null, label ?? null, returnTo, (await sha256(nonce)).toString('hex'), sealed],
          },
        ],
      };
    },

    async account_connect_finish({ input, now }) {
      const fingerprint = (await sha256(String(input.state))).toString('hex');
      const since = new Date(now.getTime() - ONE_TIME_MINUTES * 60_000).toISOString();
      const pending = (
        await store.rows<PendingRow>(
          'SELECT fingerprint, account, label, return_to, nonce, sealed FROM connections_pending WHERE fingerprint = ? AND made_at > ?',
          fingerprint,
          since,
        )
      )[0];
      if (pending === undefined) {
        return refused('the one-time value is not one this install made, or it was used or ran out');
      }
      const kept = await openedJson(pending.sealed, where('connections_pending', fingerprint, 'sealed'));
      const verifier = (kept as { verifier?: unknown } | null)?.verifier;
      if (!isSetup(kept) || typeof verifier !== 'string') {
        return refused("what this sign-in was started with does not open with this install's key");
      }
      const setup: Setup = { client_id: kept.client_id, client_secret: kept.client_secret };
      const grant = (kept as { grant?: unknown }).grant;
      const purpose: Purpose = grant === 'calendar' || grant === 'contacts' ? grant : 'mail';
      let contacts: { ownerCheck: Write; priorGeneration: string | null } | undefined;
      if (purpose === 'contacts') {
        if (!contactsReturn || pending.return_to !== `${returnTo}/contacts` || pending.account !== CONTACTS_PENDING) {
          return refused('this is not the Contacts return address');
        }
        const { owner, priorGeneration } = kept as Setup & { owner?: unknown; priorGeneration?: unknown };
        const initiating = typeof owner === 'string' ? sessionStanding?.(owner) : undefined;
        if (initiating === undefined || !(await initiating.holds())) return refused('the owner session ended. Sign in and start again');
        if ((priorGeneration !== null && typeof priorGeneration !== 'string') ||
            ((await contactsRow())?.generation ?? null) !== priorGeneration) return refused('the Contacts connection changed. Start again');
        contacts = { ownerCheck: initiating.check, priorGeneration };
      }
      if (typeof input.code !== 'string') {
        return refused('Google returned no code, so the permission was not given');
      }
      const reply = await google.token({
        grant_type: 'authorization_code',
        code: input.code,
        client_id: setup.client_id,
        client_secret: setup.client_secret,
        redirect_uri: pending.return_to,
        code_verifier: verifier,
      });
      if (reply.kind === 'rejected' || reply.kind === 'setup_refused') {
        return refused('Google refused the code or the Google set-up');
      }
      if (reply.kind === 'not_reachable') {
        return refused('Google could not be reached');
      }
      if (reply.kind === 'refused_address') {
        return refused("Google's answer asked to be sent somewhere else");
      }
      const { refresh_token: lasting, id_token: idToken, scope } = reply.fields;
      if (contacts !== undefined) {
        return contactsFinish(pending, setup, lasting, idToken, scope, contacts.ownerCheck, contacts.priorGeneration);
      }
      if (purpose === 'calendar') {
        return calendarFinish({ pending, fingerprint, setup, lasting, idToken, scope, now });
      }
      // Google's page says people "may not grant your app access to all" the
      // permissions asked for, and that the answer's `scope` names those
      // granted. Reading needs either Gmail permission; changing needs
      // `gmail.modify`.
      const granted = typeof scope === 'string' ? scope.split(' ') : [];
      if (!granted.includes(GMAIL_MODIFY) && !granted.includes(GMAIL_READ)) {
        return refused('the permission to read mail was not given');
      }
      const canChange = granted.includes(GMAIL_MODIFY) ? 1 : 0;
      if (typeof lasting !== 'string' || !GOOGLE_VALUE.test(lasting)) {
        return refused('Google gave no lasting sign-in');
      }
      // The token's expiry is read against the time it is read, after the
      // exchange. The one-time value's age was checked against the arrival.
      const named = accountInToken(idToken, setup.client_id, new Date());
      if (named === null) {
        return refused("Google's answer did not say which account this is");
      }
      // The ID token must carry the nonce this start sent, and nothing else.
      if (typeof named.nonce !== 'string' || (await sha256(named.nonce)).toString('hex') !== pending.nonce) {
        return refused("Google's answer was not for this sign-in");
      }
      if (!isAccountAddress(named.email)) {
        return refused("Google's answer did not give the mailbox's address");
      }
      // The address is shown; the account is identified by Google's lasting ID alone.
      const providerId = named.sub;
      const address = named.email;

      const byProvider = (await store.rows<AccountRow>(`SELECT ${ACCOUNT_COLUMNS} FROM connections_accounts WHERE provider_id = ?`, providerId))[0];
      if (pending.account !== null && byProvider?.id !== pending.account) {
        return refused('the Google account that signed in is not the one this sign-in was started for');
      }
      const at = now.toISOString();
      // The value is used up only by a return that connects: the row goes in
      // the same landing, which lands only while the row is still there.
      const writes: Write[] = [
        stillTrue('SELECT 1 FROM connections_pending WHERE fingerprint = ?', [fingerprint]),
        { sql: 'DELETE FROM connections_pending WHERE fingerprint = ?', values: [fingerprint] },
      ];
      let account: Account;
      if (byProvider === undefined) {
        const id = newId();
        account = { id, label: pending.label!, address, state: 'connected', state_at: at, can_change: canChange === 1, can_calendar: false };
        writes.push({
          // The provider's ID is unique, so two new rows for one Google account never both land.
          sql: 'INSERT INTO connections_accounts (id, provider_id, label, address, state, state_at, setup, sign_in, version, made_at, can_change) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)',
          values: [
            id,
            providerId,
            account.label,
            address,
            'connected',
            at,
            await sealedJson(setup, where('connections_accounts', id, 'setup')),
            await sealedJson({ lasting }, where('connections_accounts', id, 'sign_in')),
            at,
            canChange,
          ],
        });
      } else {
        const id = byProvider.id;
        // A sign-in again takes the address the new ID token gives. A mailbox
        // that was connected stays so, and its state's time stays as it was.
        const stateAt = byProvider.state === 'connected' ? byProvider.state_at : later(at, byProvider.state_at);
        // A mailbox's sign-in again leaves its calendar grant as it was.
        account = { id, label: pending.label ?? byProvider.label, address, state: 'connected', state_at: stateAt, can_change: canChange === 1, can_calendar: byProvider.can_calendar === 1 };
        writes.push(
          // Lands only while the row is as it was read.
          stillTrue('SELECT 1 FROM connections_accounts WHERE id = ? AND version = ?', [id, byProvider.version]),
          {
            // The row is at the version read, so its state is the one read.
            sql: "UPDATE connections_accounts SET label = ?, address = ?, state_at = CASE WHEN state = 'connected' THEN state_at ELSE MAX(state_at, ?) END, state = 'connected', setup = ?, sign_in = ?, can_change = ?, version = version + 1 WHERE id = ?",
            values: [
              account.label,
              address,
              at,
              await sealedJson(setup, where('connections_accounts', id, 'setup')),
              await sealedJson({ lasting }, where('connections_accounts', id, 'sign_in')),
              canChange,
              id,
            ],
          },
        );
      }
      return {
        answer: { result: 'connected', description: `The mailbox "${account.label}" is connected.`, account },
        // Only a start at the person's level can make the one-time value, so
        // the return that uses it is the person's.
        as: 'you',
        on: `account:${account.id}`,
        writes,
      };
    },

    async account_list() {
      const rows = await store.rows<AccountRow>(`SELECT id, label, address, state, state_at, can_change, ${CAN_CALENDAR} FROM connections_accounts ORDER BY made_at, id`);
      const accounts = rows.filter((row) => isAccountState(row.state)).map(accountOf);
      return {
        answer: {
          result: 'listed',
          description: accounts.length === 1 ? 'This install knows 1 mailbox.' : `This install knows ${accounts.length} mailboxes.`,
          accounts,
        },
      };
    },

    async account_disconnect({ input, now }) {
      const row = await accountRow(String(input.account));
      if (row === undefined) {
        return answer('unknown_account', 'No account has that ID.');
      }
      const kept =
        'Its Google set-up stays locked away with it, so signing it in again needs no re-typing. Google keeps its own record of the permission until it is removed in the Google account.';
      // A disconnect stops the whole account: its calendar grant, if it had
      // one, is erased with the mailbox's sign-in, and signing the mailbox in
      // again does not bring it back. The calendar is granted again on its own.
      const grant = (await store.rows<{ version: number }>('SELECT version FROM connections_calendar WHERE account = ?', row.id))[0];
      const calendarAsRead =
        grant === undefined
          ? stillTrue('SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM connections_calendar WHERE account = ?)', [row.id])
          : stillTrue('SELECT 1 FROM connections_calendar WHERE account = ? AND version = ?', [row.id, grant.version]);
      const eraseCalendar: Write = { sql: 'DELETE FROM connections_calendar WHERE account = ?', values: [row.id] };
      const eraseRelated = options.onDisconnect === undefined ? [eraseCalendar] : [eraseCalendar, options.onDisconnect(row.id)];
      const calendarWords = grant === undefined ? '' : ' Its calendar permission was erased too.';
      // Every landing here rests on the row at the version read. If it changed
      // first, the landing clashes and the door makes the call again, so the
      // answer is always about the row it changed.
      const asRead = stillTrue('SELECT 1 FROM connections_accounts WHERE id = ? AND version = ?', [row.id, row.version]);
      if (row.state === 'disconnected') {
        return {
          answer: { result: 'disconnected', description: `The mailbox "${row.label}" was already disconnected.${calendarWords} ${kept}`, account: accountOf(row) },
          on: `account:${row.id}`,
          writes: [asRead, calendarAsRead, ...eraseRelated],
        };
      }
      const at = now.toISOString();
      return {
        answer: {
          result: 'disconnected',
          description: `The sign-in of the mailbox "${row.label}" was erased.${calendarWords} The account stays, disconnected. ${kept}`,
          account: { ...accountOf(row), state: 'disconnected', state_at: later(at, row.state_at), can_calendar: false },
        },
        on: `account:${row.id}`,
        writes: [
          asRead,
          calendarAsRead,
          {
            sql: "UPDATE connections_accounts SET state = 'disconnected', state_at = MAX(state_at, ?), sign_in = NULL, version = version + 1 WHERE id = ?",
            values: [at, row.id],
          },
          ...eraseRelated,
        ],
      };
    },
  };

  // What an account is now, as the answer to a sign-in that could not be used.
  async function asItIsNow(id: string, on: Store = store): Promise<SignIn> {
    const row = await accountRow(id, on);
    if (row === undefined) {
      return { kind: 'unknown_account' };
    }
    if (row.state === 'disconnected') {
      return { kind: 'disconnected' };
    }
    return row.state === 'needs-sign-in' ? { kind: 'needs_sign_in' } : { kind: 'not_reachable' };
  }

  // A renewal of one account's sign-in, with the version of the row it was
  // handed over at. A sign-in is handed over only while the row is still
  // connected at the version read.
  async function renewal(row: AccountRow | undefined, at: Date, on: Store): Promise<{ answer: SignIn; version: number; address: string }> {
    if (row === undefined) {
      return { answer: { kind: 'unknown_account' }, version: 0, address: '' };
    }
    const now = (answer: SignIn): { answer: SignIn; version: number; address: string } => ({ answer, version: row.version, address: row.address });
    if (row.state === 'disconnected') {
      return now({ kind: 'disconnected' });
    }
    if (row.state === 'needs-sign-in') {
      return now({ kind: 'needs_sign_in' });
    }
    const setup = await openedJson(row.setup, where('connections_accounts', row.id, 'setup'));
    const held = await openedJson(row.sign_in, where('connections_accounts', row.id, 'sign_in'));
    const lasting = (held as { lasting?: unknown } | null)?.lasting;
    if (!isSetup(setup) || typeof lasting !== 'string') {
      return now({ kind: 'unreadable' });
    }
    const reply = await google.token({
      grant_type: 'refresh_token',
      refresh_token: lasting,
      client_id: setup.client_id,
      client_secret: setup.client_secret,
    });
    if (reply.kind === 'setup_refused') {
      // Google refused the person's set-up, which says nothing of the sign-in:
      // nothing is erased and nothing changes.
      return now({ kind: 'setup_refused' });
    }
    if (reply.kind === 'rejected') {
      // Google's refusal of the sign-in: the account needs the person to sign in again.
      // The dead sign-in is erased in the same statement, and the set-up kept.
      // It lands only while the row is still connected at the version read.
      // Its time is read when it is written.
      const changed = await on.landOne<{ id: string }>({
        sql: "UPDATE connections_accounts SET state = 'needs-sign-in', state_at = MAX(state_at, ?), sign_in = NULL, version = version + 1 WHERE id = ? AND version = ? AND state = 'connected' RETURNING id",
        values: [new Date(Math.max(at.getTime(), Date.now())).toISOString(), row.id, row.version],
      });
      // When the mark landed, the row's version is the one after it: what the
      // caller records of this try stands on that version.
      return changed.length === 1 ? { answer: { kind: 'needs_sign_in' }, version: row.version + 1, address: row.address } : now(await asItIsNow(row.id, on));
    }
    if (reply.kind !== 'answered') {
      // Not reachable, or an answer that asked to be sent elsewhere: nothing changes.
      return now({ kind: reply.kind });
    }
    // A renewal is usable only whole: a token, of the Bearer kind, with a
    // lifetime still to run. Anything else is not reachable and changes nothing.
    const bearer = renewedBearer(reply.fields);
    if (bearer === null) return now({ kind: 'not_reachable' });
    // A sign-in is handed over only while the account is still as it was
    // read: a disconnect or a new sign-in that landed meanwhile wins.
    const still = await on.rows('SELECT 1 FROM connections_accounts WHERE id = ? AND version = ? AND state = ?', row.id, row.version, 'connected');
    return now(still.length === 1 ? { kind: 'ready', bearer } : await asItIsNow(row.id, on));
  }

  async function signIn(id: string, at: Date = new Date()): Promise<SignIn> {
    return (await renewal(await accountRow(id), at, store)).answer;
  }

  async function openMailbox(id: string): Promise<MailboxOpened>;
  async function openMailbox(id: string, permission: 'change'): Promise<MailboxForChange>;
  async function openMailbox(id: string, permission?: 'change'): Promise<MailboxForChange> {
    // Every query the renewal makes is counted, for the caller's own limit.
    let queries = 0;
    const counted: Store = {
      rows: (sql, ...values) => ((queries += 1), store.rows(sql, ...values)),
      land: (writes) => ((queries += 1), store.land(writes)),
      landOne: (write) => ((queries += 1), store.landOne(write)),
    };
    const row = await accountRow(id, counted);
    if (permission === 'change' && row?.state === 'connected' && row.can_change === 0) {
      return { kind: 'needs_wider_permission', queries };
    }
    const { answer, version, address } = await renewal(row, new Date(), counted);
    if (answer.kind !== 'ready') {
      const stillAsRead = answer.kind === 'unknown_account' ? null : stillTrue('SELECT 1 FROM connections_accounts WHERE id = ? AND version = ?', [id, version]);
      return { kind: answer.kind, stillAsRead, queries };
    }
    const { bearer } = answer;
    return {
      queries,
      kind: 'ready',
      mailbox: {
        address,
        // The short-lived sign-in stays in this closure, for these requests only.
        ask: (request) => google.mail(bearer, request),
        askAll: (requests) => google.batch(bearer, requests),
        stillConnected: stillTrue("SELECT 1 FROM connections_accounts WHERE id = ? AND version = ? AND state = 'connected'", [id, version]),
        isStillConnected: async () => (await store.rows("SELECT 1 FROM connections_accounts WHERE id = ? AND version = ? AND state = 'connected'", id, version)).length === 1,
        original: (message) => originalAddress(address, message),
      },
    };
  }

  async function accountStates(): Promise<{ id: string; state: AccountState }[]> {
    const rows = await store.rows<{ id: string; state: string }>('SELECT id, state FROM connections_accounts ORDER BY made_at, id');
    return rows.filter((row): row is { id: string; state: AccountState } => isAccountState(row.state));
  }

  async function readOnly(id: string): Promise<boolean | null> {
    const row = (await store.rows<{ can_change: number; state: string }>('SELECT can_change, state FROM connections_accounts WHERE id = ?', id))[0];
    return row === undefined ? null : row.state === 'connected' && row.can_change === 0;
  }

  async function draftAccounts() {
    const eligible = "FROM connections_accounts WHERE state = 'connected' AND can_change = 1";
    const rows = await store.rows<{ id: string }>(`SELECT id ${eligible}`);
    return { ids: rows.map(({ id }) => id), check: (id: string) => stillTrue(`SELECT 1 ${eligible} AND id = ?`, [id]) };
  }

  // One renewal of an account's calendar grant, for the calendar adapter alone.
  // Google's refusal of the grant's sign-in, or an answer that names the
  // permissions it grants without the calendar's, erases the grant, at the
  // version read, and nothing is sent. An answer that names no permissions
  // keeps the verified grant as it is. The mailbox's sign-in is never used.
  async function calendarSignIn(id: string): Promise<CalendarSignIn> {
    const notGranted: CalendarSignIn = { kind: 'unavailable', why: 'not_granted' };
    const notReachable: CalendarSignIn = { kind: 'unavailable', why: 'not_reachable' };
    const row = (
      await store.rows<CalendarRow>(
        `SELECT connections_calendar.account, connections_calendar.sign_in, connections_calendar.scope, connections_calendar.version ${CALENDAR_GRANTED} AND connections_calendar.account = ?`,
        id,
      )
    )[0];
    if (row === undefined) {
      return notGranted;
    }
    const held = await openedJson(row.sign_in, where('connections_calendar', row.account, 'sign_in'));
    const lasting = (held as { lasting?: unknown } | null)?.lasting;
    if (!isSetup(held) || typeof lasting !== 'string') {
      return notReachable;
    }
    const reply = await google.token({ grant_type: 'refresh_token', refresh_token: lasting, client_id: held.client_id, client_secret: held.client_secret });
    const erase = async (): Promise<CalendarSignIn> => {
      await store.landOne({ sql: 'DELETE FROM connections_calendar WHERE account = ? AND version = ? RETURNING account', values: [row.account, row.version] });
      return notGranted;
    };
    if (reply.kind === 'rejected') {
      return erase();
    }
    if (reply.kind !== 'answered') {
      // Not reachable, the set-up refused, or an answer that asked to be sent
      // elsewhere: nothing is sent and nothing changes.
      return notReachable;
    }
    const bearer = renewedBearer(reply.fields);
    if (bearer === null) return notReachable;
    const said = grantedIn(reply.fields.scope);
    if (said === 'unreadable') {
      return notReachable;
    }
    if (said !== null && !said.includes(CALENDAR_EVENTS_OWNED)) {
      return erase();
    }
    const granted = said ?? row.scope.split(' ');
    // True only while this grant is still the one renewed, at its version,
    // and its account is not disconnected.
    const stillGranted = async () =>
      (await store.rows(`SELECT 1 ${CALENDAR_GRANTED} AND connections_calendar.account = ? AND connections_calendar.version = ?`, row.account, row.version)).length === 1;
    if (!(await stillGranted())) {
      return notReachable;
    }
    return { kind: 'ready', bearer, granted, stillGranted };
  }

  function calendarGrants(): CalendarGrants {
    return {
      async accounts() {
        const rows = await store.rows<{ account: string }>(
          `SELECT connections_calendar.account ${CALENDAR_GRANTED} ORDER BY connections_accounts.made_at, connections_accounts.id`,
        );
        return {
          ids: rows.map(({ account }) => account),
          check: (account: string) => stillTrue(`SELECT 1 ${CALENDAR_GRANTED} AND connections_calendar.account = ?`, [account]),
        };
      },
      signIn: calendarSignIn,
    };
  }

  async function contactsSignIn(expected?: string): Promise<ContactsSignIn> {
    const row = await contactsRow();
    if (row === undefined) return { kind: 'not_granted' };
    if (expected !== undefined && expected !== row.generation) return { kind: 'not_granted' };
    const held = await openedContacts(row);
    const lasting = (held as { lasting?: unknown } | null)?.lasting;
    if (!isSetup(held) || typeof lasting !== 'string' || !GOOGLE_VALUE.test(lasting)) return { kind: 'not_reachable' };
    const current = 'SELECT 1 FROM connections_contacts WHERE id = 1 AND generation = ?';
    const stillGranted = async () => (await store.rows(current, row.generation)).length === 1;
    const reply = await google.token({ grant_type: 'refresh_token', refresh_token: lasting, client_id: held.client_id, client_secret: held.client_secret });
    const revoked: ContactsSignIn = {
      kind: 'not_granted',
      writes: [{ sql: 'DELETE FROM connections_contacts WHERE id = 1 AND generation = ?', values: [row.generation] }],
    };
    if (reply.kind === 'rejected') return revoked;
    if (reply.kind !== 'answered') return { kind: 'not_reachable' };
    const bearer = renewedBearer(reply.fields);
    if (bearer === null) return { kind: 'not_reachable' };
    const granted = grantedIn(reply.fields.scope);
    if (granted === 'unreadable') return { kind: 'not_reachable' };
    if (granted !== null && !hasContactsScope(granted)) return revoked;
    if (!(await stillGranted())) return { kind: 'not_granted' };
    return { kind: 'ready', source: row.source, generation: row.generation, bearer, stillGranted, check: stillTrue(current, [row.generation]) };
  }

  work.contacts_status = async () => {
    const row = await contactsRow();
    if (row === undefined) return answer('not_granted', 'Google Contacts is disconnected.');
    const held = await openedContacts(row);
    const address = (held as { address?: unknown } | null)?.address;
    return isAccountAddress(address)
      ? answer('contacts_ready', 'Google Contacts is connected for read-only previews.', { address })
      : answer('not_reachable', 'The saved Contacts sign-in could not be opened. Connect again to use it.');
  };
  work.contacts_disconnect = async () => ({
    answer: { result: 'contacts_disconnected', description: 'Diligent erased its Google Contacts sign-in.' },
    writes: [
      { sql: 'DELETE FROM connections_pending WHERE account = ?', values: [CONTACTS_PENDING] },
      { sql: 'DELETE FROM connections_contacts WHERE id = 1', values: [] },
    ],
  });

  return { work, origin: originOf(returnTo), signIn, openMailbox, accountStates, readOnly, draftAccounts, calendarGrants, contactsSignIn };
}
