// The parts opened in the test's own process over a test install's database,
// with the pretend Google and the pretend Gmail, for the tests of the mail
// check and the reader. Their reader is the real one, through connections, as
// a running install's is. A test can count every request the pretend Google
// and Gmail are sent and every query the database is sent, hold a request,
// and make one fail.
// Nothing is sent anywhere: the pretend Google and Gmail are functions.
import type { Answer } from '../../../../contracts/operation.ts';
import type { Caller } from '../../../../contracts/who.ts';
import { openAccess } from '../../../access/src/access.ts';
import { openConnections } from '../../../connections/src/connections.ts';
import type { Connections } from '../../../connections/src/connections.ts';
import type { GoogleTally } from '../../../connections/src/google.ts';
import { readKey } from '../../../connections/src/seal.ts';
import { pretendAllow, pretendGoogle, pretendSetup } from '../../../connections/test/helpers/pretend-google.ts';
import type { Behaviour, PretendGoogle } from '../../../connections/test/helpers/pretend-google.ts';
import { pretendGmail } from '../../../connections/test/helpers/pretend-gmail.ts';
import type { GmailBehaviour, PretendGmail, SeenRequest } from '../../../connections/test/helpers/pretend-gmail.ts';
import { PART_TABLES, partsWork } from '../../../host/src/parts.ts';
import { madeUp, madeUpKey, startInstall } from '../../../host/test/helpers/local-install.ts';
import type { Database, Install } from '../../../host/test/helpers/local-install.ts';
import { openDoor } from '../../../operations/src/door.ts';
import { findOperation } from '../../../operations/src/list.ts';
import type { Door } from '../../../operations/src/door.ts';
import { openStore } from '../../../store/src/store.ts';
import type { Store, Tables } from '../../../store/src/store.ts';
import { gmailReader } from '../../src/reader.ts';

export const you: Caller = { kind: 'you', session: 'ab12' };
export const nobody: Caller = { kind: 'nobody' };
export const sorter: Caller = { kind: 'agent', id: 'a1b2c3', name: 'sorter', level: 'prepare', on: true };
export const reader: Caller = { kind: 'agent', id: '0a0b0c', name: 'reader', level: 'read', on: true };

// A database that counts what it is sent: a batch counts once, as the hosting
// plan counts a landing.
export function counting(database: Database): { database: D1Database; queries(): number } {
  let asked = 0;
  type Statement = { bind(...values: unknown[]): Statement; all(): Promise<unknown>; run(): Promise<unknown>; first(): Promise<unknown>; inner: unknown };
  const real = database as unknown as { prepare(sql: string): Statement; batch(statements: unknown[]): Promise<unknown> };
  const wrap = (inner: Statement): Statement => ({
    inner,
    bind: (...values) => wrap(inner.bind(...values)),
    all: () => ((asked += 1), inner.all()),
    run: () => ((asked += 1), inner.run()),
    first: () => ((asked += 1), inner.first()),
  });
  return {
    database: { prepare: (sql: string) => wrap(real.prepare(sql)), batch: (statements: Statement[]) => ((asked += 1), real.batch(statements.map((one) => one.inner))) } as unknown as D1Database,
    queries: () => asked,
  };
}

export type MailSetup = {
  install: Install;
  database: Database;
  store: Store;
  google: PretendGoogle;
  gmail: PretendGmail;
  connections: Connections;
  // Connections over another store, such as one that counts, with this install's key.
  connectionsOn(on: Store): Connections;
  door: Door;
  // Connects a pretend Google account, by its lasting ID, and returns this
  // install's ID for it. `grant` is the permissions the person gives on
  // Google's page, all those asked for unless a test says.
  connect(sub: string, label?: string, grant?: string): Promise<string>;
  // Runs one operation as the caller, through the door.
  run(caller: Caller, operation: string, input?: Record<string, unknown>): Promise<Answer>;
  // The parts of one request, shared by every call made through it, as the
  // tool calls of one request to the agent connection share them: one door,
  // one reader and its one budget.
  request(): (caller: Caller, operation: string, input?: Record<string, unknown>) => Promise<Answer>;
  // One call through parts opened over another store: one that fails a
  // landing, as the program stopping there would, or one that clashes. With
  // `tally`, its requests to Gmail are watched as the host watches them.
  runOn(on: Store, tally?: GoogleTally, seeSentMessageId?: (agrees: boolean) => void): (caller: Caller, operation: string, input?: Record<string, unknown>) => Promise<Answer>;
  // Runs one call as the host would, counted: the tables are checked, the
  // door runs it, and every request to Google and every query is counted.
  counted(operation: string, input?: Record<string, unknown>): Promise<{ answer: Answer; requests: number; queries: number }>;
  // How a Gmail request is answered from now on. 'answer' unless a test says.
  gmailBehaves(behave: (request: SeenRequest, url: URL) => GmailBehaviour | Promise<GmailBehaviour>): void;
  // How a request to the token address is answered from now on.
  tokenBehaves(behave: (form: Readonly<Record<string, string>>) => Behaviour | Promise<Behaviour>): void;
  // Every request sent to Google so far: token forms and Gmail requests.
  sent(): number;
  // Moves the reach's end of every look back that waits for it into the past,
  // as the hour after the look back began passing would: the test's own clock
  // runs for seconds. Its reach keeps its start; only `before:` moves.
  passReachEnds(): Promise<void>;
  close(): Promise<void>;
};

// What `passReachEnds` does to a database, for a test that has one of its own.
export async function passReachEnds(database: Database): Promise<void> {
  const ended = new Date(Date.now() - 1000).toISOString();
  await (database as unknown as D1Database)
    .prepare('UPDATE sources_mail_checks SET look_before = ?, look_lower = CASE WHEN look_lower > ? THEN ? ELSE look_lower END WHERE look_settle = 1')
    .bind(ended, ended, ended)
    .run();
}

// `tables` opens the install's database with those steps first, as an install
// made before an upgrade has them; the parts still run the code as it is now,
// so a test then uses only what those tables hold until it opens them again.
export async function mailSetUp(
  options: { waitMs?: number; key?: string; minimal?: 'seen' | 'documented' | 'everything'; fields?: 'honoured' | 'ignored'; tables?: readonly Tables[]; historyThreads?: 'given' | 'missing'; bundleOrder?: 'as_asked' | 'reversed' } = {},
): Promise<MailSetup> {
  const install = await startInstall();
  const database = await install.database();
  const opened = await openStore(database as unknown as D1Database, options.tables ?? PART_TABLES);
  // The install's store, shared by every call of a test, says nothing of how
  // many queries it has sent: an invocation's count is its own. Each call
  // through `run` or `request` gets a view that counts from that call's start,
  // as a running install's fresh store does.
  const store: Store = { rows: (sql, ...values) => opened.rows(sql, ...values), land: (writes) => opened.land(writes), landOne: (write) => opened.landOne(write) };
  const perCall = (): Store => {
    const from = opened.queries!();
    return { ...store, queries: () => opened.queries!() - from };
  };
  let gmailBehaviour: (request: SeenRequest, url: URL) => GmailBehaviour | Promise<GmailBehaviour> = () => 'answer';
  let tokenBehaviour: (form: Readonly<Record<string, string>>) => Behaviour | Promise<Behaviour> = () => 'answer';
  const gmail = pretendGmail({ behave: (request, url) => gmailBehaviour(request, url), ...(options.minimal === undefined ? {} : { minimal: options.minimal }), ...(options.fields === undefined ? {} : { fields: options.fields }), ...(options.historyThreads === undefined ? {} : { historyThreads: options.historyThreads }), ...(options.bundleOrder === undefined ? {} : { bundleOrder: options.bundleOrder }) });
  const google = pretendGoogle({ gmail, behave: (form) => tokenBehaviour(form), ...(options.waitMs === undefined ? {} : { waitMs: options.waitMs }) });
  const key = await readKey(options.key ?? madeUpKey());
  const returnTo = `${install.origin}/connect/google`;
  const setupCode = madeUp('setup-code');
  const open = (on: Store, tally?: GoogleTally, seeSentMessageId?: (agrees: boolean) => void) => {
    const connections = openConnections({ store: on, key, google: tally === undefined ? google : google.observe!(tally), returnTo });
    return { connections, door: openDoor({ store: on, work: partsWork(on, openAccess({ store: on, setupCode }), gmailReader(connections), connections, seeSentMessageId) }) };
  };
  const { connections, door } = open(store);
  let session: string | null = null;
  const through = (parts: { door: Door }) => async (caller: Caller, operation: string, input: Record<string, unknown> = {}): Promise<Answer> => {
    const takes = findOperation(operation)?.request_id === true;
    return (await parts.door.run(caller, operation, takes && input.request_id === undefined ? { request_id: crypto.randomUUID(), ...input } : input)).answer;
  };
  // Each call has parts of its own, as each request to an install does, so
  // what its reader counts lasts that call only.
  const run = (caller: Caller, operation: string, input: Record<string, unknown> = {}): Promise<Answer> => through(open(perCall()))(caller, operation, input);
  return {
    install,
    database,
    store,
    google,
    gmail,
    connections,
    connectionsOn: (on) => openConnections({ store: on, key, google, returnTo }),
    door,
    async connect(sub, label = `Box ${sub.slice(-4)}`, grant) {
      const start = await run(you, 'account_connect_start', { label, ...pretendSetup(madeUp('secret')) });
      if (start.result !== 'open_this') {
        throw new Error(`The connection did not start: ${start.result}`);
      }
      const finish = await door.run(nobody, 'account_connect_finish', pretendAllow(String(start.address), { as: sub, email: `box${sub.slice(-6)}@harbour-joinery.example`, ...(grant === undefined ? {} : { grant }) }));
      if (finish.answer.result !== 'connected') {
        throw new Error(`The connection did not finish: ${finish.answer.result}`);
      }
      return (finish.answer.account as { id: string }).id;
    },
    run,
    request: () => through(open(perCall())),
    runOn: (on, tally, seeSentMessageId) => through(open(on, tally, seeSentMessageId)),
    async counted(operation, input = {}) {
      // The person's session, made once, as the screen's would be.
      if (session === null) {
        const set = await door.run(nobody, 'password_set', { code: setupCode, password: madeUp('password') });
        session = set.session !== undefined && 'begin' in set.session ? set.session.begin : null;
      }
      // One request, counted whole, as the host makes it: the tables are
      // checked, the caller is identified from its session, and the door runs it.
      const counter = counting(database);
      const before = gmail.requests.length + google.forms.length;
      const on = await openStore(counter.database, PART_TABLES);
      const access = openAccess({ store: on, setupCode });
      const { caller, seen } = await access.identify({ session, token: null });
      const connectionsOn = openConnections({ store: on, key, google, returnTo });
      const countedDoor = openDoor({ store: on, work: partsWork(on, access, gmailReader(connectionsOn), connectionsOn) });
      const takes = findOperation(operation)?.request_id === true;
      const answer = (await countedDoor.run(caller, operation, takes ? { request_id: crypto.randomUUID(), ...input } : input, seen)).answer;
      return { answer, requests: gmail.requests.length + google.forms.length - before, queries: counter.queries() };
    },
    gmailBehaves(behave) {
      gmailBehaviour = behave;
    },
    tokenBehaves(behave) {
      tokenBehaviour = behave;
    },
    sent: () => gmail.requests.length + google.forms.length,
    passReachEnds: () => passReachEnds(database),
    close: () => install.close(),
  };
}

// A pretend Google account's lasting ID, made for one test.
let next = 0;
export function newSub(): string {
  next += 1;
  return `10472900000${String(Date.now() % 1_000_000).padStart(6, '0')}${String(next).padStart(4, '0')}`;
}

// A time `hours` before now, in milliseconds, as Gmail's internal date.
export function hoursAgo(hours: number): number {
  return Date.now() - hours * 3_600_000;
}
