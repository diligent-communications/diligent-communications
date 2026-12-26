import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { SOURCE_LIMITS, SOURCE_MESSAGE_FIELDS } from '../../../contracts/source-message.ts';
import type { SourceMessage } from '../../../contracts/source-message.ts';
import { REPOSITORY, madeUp, startInstall } from '../../host/test/helpers/local-install.ts';
import type { Database, Install } from '../../host/test/helpers/local-install.ts';
import { agentConnection, screen } from '../../host/test/helpers/ways.ts';
import { openStore } from '../../store/src/store.ts';
import type { Store } from '../../store/src/store.ts';
import { PART_TABLES } from '../../host/src/parts.ts';
import { ACCOUNTS_AT_MOST, countsByAccount, goneWrites, heldMessages, messageById, noReaderYet, noticeWrite, outcomeWrites, releaseWrites, sourcesTables, stillWaiting, stillWaitingThese, waitingMessages } from '../src/sources.ts';
import { loadMails, messageOf } from './helpers/pretend-mailbox.ts';
import { HOME, MAILS, MARKER, WORK, bodyOf } from './helpers/pretend-mails.ts';

let install: Install;
let database: Database;
let store: Store;

before(async () => {
  install = await startInstall();
  database = await install.database();
  store = await openStore(database as unknown as D1Database, PART_TABLES);
});

after(async () => {
  await install?.close();
});

const now = new Date('2026-11-20T12:00:00.000Z');
const mail = (label: string) => MAILS.find((one) => one.label === label)!;

async function refused(sql: string, ...values: unknown[]): Promise<boolean> {
  try {
    await database.prepare(sql).bind(...values).run();
    return false;
  } catch {
    return true;
  }
}

test('a source message is kept as IDs, times and label IDs: its row has no column for a subject, a sender or a body', async () => {
  const columns = (await database.prepare("SELECT name FROM pragma_table_info('sources_messages')").all<{ name: string }>()).results.map((row) => row.name);
  assert.deepEqual(columns.sort(), [...SOURCE_MESSAGE_FIELDS].sort());

  const message = messageOf(mail('invoice'), now);
  assert.equal(await store.land([noticeWrite(message)]), 'landed');
  assert.deepEqual(await messageById(store, message.id), message);
  // What was written holds none of the mail's words.
  const row = JSON.stringify((await database.prepare('SELECT * FROM sources_messages WHERE id = ?').bind(message.id).all()).results);
  for (const words of [mail('invoice').sender, mail('invoice').subject, mail('invoice').says, MARKER]) {
    assert.equal(row.includes(words), false, words);
  }
  assert.ok(bodyOf(mail('invoice')).includes(MARKER));

  // The same message noticed again, under a new ID of Diligent's, is not added twice.
  assert.equal(await store.land([noticeWrite(messageOf(mail('invoice'), now))]), 'landed');
  assert.equal((await database.prepare('SELECT id FROM sources_messages').all()).results.length, 1);
  // The same provider ID in another account is another message.
  assert.equal(await store.land([noticeWrite({ ...messageOf(mail('invoice'), now), account: HOME })]), 'landed');
  assert.equal((await database.prepare('SELECT id FROM sources_messages').all()).results.length, 2);
});

test('a noticed message is refused unless it is exactly a source message with no outcome, and the table refuses words where an ID belongs', async () => {
  const message = messageOf(mail('deposit'), now);
  const sorted = { outcome: 'held', reason: 'A reason.', outcome_by: 'you', outcome_at: now.toISOString(), run: 'a1b2c3d4' } as const;
  for (const broken of [
    { ...message, ...sorted },
    { ...message, body: 'Dear all' },
    { ...message, provider_id: 'two words' },
    { ...message, account: 'someone@example.com' },
    { ...message, hints: ['a label with words'] },
    { ...message, happened_at: 'yesterday' },
  ]) {
    assert.throws(() => noticeWrite(broken as SourceMessage), TypeError, JSON.stringify(broken));
  }

  // Whoever writes a row, the table itself refuses a sentence in an ID's
  // place, an ID or a list of labels over its limit, a reason over its limit,
  // and an outcome that does not say who, when and in which run.
  const insert = (over: Record<string, unknown>) => {
    const values = { id: crypto.randomUUID().replaceAll('-', '').slice(0, 16), kind: 'mail', account: WORK, provider_id: crypto.randomUUID(), thread: null, happened_at: now.toISOString(), noticed_at: now.toISOString(), hints: '[]', reachable: 'yes', outcome: null, reason: null, outcome_by: null, outcome_at: null, run: null, ...over };
    return refused(`INSERT INTO sources_messages (${Object.keys(values).join(', ')}) VALUES (${Object.keys(values).map(() => '?').join(', ')})`, ...Object.values(values));
  };
  assert.equal(await insert({}), false);
  for (const over of [
    { provider_id: 'a sentence in the place of an ID' },
    { provider_id: 'a'.repeat(SOURCE_LIMITS.provider_id + 1) },
    { thread: 'a sentence in the place of an ID' },
    { hints: '["a label with words"]' },
    { hints: JSON.stringify(Array.from({ length: 60 }, () => 'L'.repeat(100))) },
    { kind: 'letter' },
    { reachable: 'maybe' },
    { outcome: 'sorted', outcome_by: 'you', outcome_at: now.toISOString(), run: 'a1b2c3d4' },
    { outcome: 'held', reason: 'a'.repeat(SOURCE_LIMITS.reason + 1), outcome_by: 'you', outcome_at: now.toISOString(), run: 'a1b2c3d4' },
    { outcome: 'held', outcome_by: 'you', outcome_at: now.toISOString(), run: 'a1b2c3d4' },
    { outcome: 'linked', reason: 'A reason.', outcome_by: 'you', outcome_at: now.toISOString(), run: 'a1b2c3d4' },
    { outcome: 'no_action' },
    { reason: 'A reason with no outcome.' },
    { outcome_by: 'you' },
  ]) {
    assert.equal(await insert(over), true, JSON.stringify(over));
  }
  // The table steps hold their limits written out, the same as the limits in contracts.
  const steps = sourcesTables.steps.join(' ');
  assert.ok(steps.includes(`length(provider_id) BETWEEN 1 AND ${SOURCE_LIMITS.provider_id}`));
  assert.ok(steps.includes(`length(reason) BETWEEN 1 AND ${SOURCE_LIMITS.reason}`));
  assert.ok(SOURCE_LIMITS.hints * (SOURCE_LIMITS.hint + 3) + 1 <= 5200 && steps.includes('length(hints) <= 5200'));
  const source = await readFile(path.join(REPOSITORY, 'modules', 'sources', 'src', 'sources.ts'), 'utf8');
  assert.equal(source.slice(source.indexOf('steps: ['), source.indexOf('],', source.indexOf('steps: ['))).includes('${'), false);
});

test('waiting messages come oldest first, an outcome is given only to a message that still waits, and a count is kept true', async () => {
  const fresh = await startInstall();
  try {
    const other = await fresh.database();
    const mine = await openStore(other as unknown as D1Database, PART_TABLES);
    const ids = await loadMails(other, MAILS, now);
    const waiting = await waitingMessages(mine, 5);
    assert.deepEqual(waiting.map((message) => message.id), MAILS.slice(0, 5).map((one) => ids[one.label]));
    assert.deepEqual((await waitingMessages(mine, 20, [WORK])).map((message) => message.account), [HOME, HOME, HOME]);
    // A query takes at most 100 values, so at most 50 accounts are left out of one.
    assert.equal((await waitingMessages(mine, 20, Array.from({ length: ACCOUNTS_AT_MOST }, (_, index) => `acc${index}`))).length, 8);
    await assert.rejects(waitingMessages(mine, 20, Array.from({ length: ACCOUNTS_AT_MOST + 1 }, (_, index) => `acc${index}`)), RangeError);
    assert.deepEqual(await countsByAccount(mine), [{ account: HOME, waiting: 3, held: 0 }, { account: WORK, waiting: 5, held: 0 }]);

    const [first, secondOne, third] = waiting;
    const given = { outcome: 'held', reason: 'Not sure.', by: 'agent:4f2a', at: now, run: 'a1b2c3d4' } as const;
    assert.equal(await mine.land(outcomeWrites(first!, given)), 'landed');
    // A second outcome for the same message, read while it still waited, clashes.
    assert.equal(await mine.land(outcomeWrites(first!, { ...given, outcome: 'no_action', reason: null })), 'clash');
    const held = (await messageById(mine, first!.id))!;
    assert.deepEqual([held.outcome, held.reason, held.outcome_by, held.run], ['held', 'Not sure.', 'agent:4f2a', 'a1b2c3d4']);
    assert.throws(() => outcomeWrites(held, given), TypeError);
    // An outcome must fit its rule before it is written.
    assert.throws(() => outcomeWrites(secondOne!, { ...given, reason: null }), TypeError);
    assert.throws(() => outcomeWrites(secondOne!, { ...given, outcome: 'linked' }), TypeError);
    assert.deepEqual((await heldMessages(mine, 10)).map((message) => message.id), [first!.id]);

    // Gone: marked gone and given the outcome, only while every one still waits.
    const gone = { outcome: 'no_action', reason: 'gone before sorting', by: 'diligent', at: now, run: 'a1b2c3d4' } as const;
    assert.equal(await mine.land(goneWrites([secondOne!, third!], gone)), 'landed');
    assert.equal(await mine.land(goneWrites([secondOne!, waiting[3]!], gone)), 'clash');
    assert.deepEqual([(await messageById(mine, third!.id))!.reachable, (await messageById(mine, waiting[3]!.id))!.outcome], ['gone', null]);

    // Released: back to waiting, only while it is held as it was read.
    assert.equal(await mine.land(releaseWrites(held)), 'landed');
    assert.equal(await mine.land(releaseWrites(held)), 'clash');
    assert.equal((await messageById(mine, first!.id))!.outcome, null);
    assert.throws(() => releaseWrites(waiting[4]!), TypeError);

    // A write that rests on how many wait lands only while that is still so.
    const counted = (await countsByAccount(mine)).reduce((sum, account) => sum + account.waiting, 0);
    assert.equal(counted, 6);
    assert.equal(await mine.land([stillWaiting(counted)]), 'landed');
    assert.equal(await mine.land([stillWaiting(counted - 1)]), 'clash');

    // Counted as of a time: only the messages noticed by then wait. Every
    // message here was noticed at one moment, so none waited just before it.
    const waitingBy = async (time: Date) => (await countsByAccount(mine, time.toISOString())).reduce((sum, account) => sum + account.waiting, 0);
    const justBefore = new Date(now.getTime() - 1);
    assert.deepEqual([await waitingBy(justBefore), await waitingBy(now)], [0, counted]);
    // An account with no message noticed by then is not in the answer at all.
    assert.deepEqual(await countsByAccount(mine, justBefore.toISOString()), []);
    assert.deepEqual((await countsByAccount(mine, now.toISOString())).map((counts) => counts.account), [HOME, WORK]);
    assert.equal(await mine.land([stillWaiting(0, justBefore.toISOString())]), 'landed');
    assert.equal(await mine.land([stillWaiting(counted, justBefore.toISOString())]), 'clash');
    assert.equal(await mine.land([stillWaiting(counted, now.toISOString())]), 'landed');

    // A write that rests on the messages named lands only while every one of
    // them still waits: the third was found gone, so it has its outcome.
    const still = await waitingMessages(mine, 20);
    assert.equal(still.length, counted);
    assert.equal(await mine.land([stillWaitingThese(still)]), 'landed');
    assert.equal(await mine.land([stillWaitingThese([...still, third!])]), 'clash');
    assert.throws(() => stillWaitingThese([]), RangeError);
    assert.throws(() => stillWaitingThese(Array.from({ length: ACCOUNTS_AT_MOST + 1 }, () => still[0]!)), RangeError);
  } finally {
    await fresh.close();
  }
});

test("the real entry's reader is the Gmail reader, fixed in code: no setting, variable or header gives an install another", async () => {
  // The settings file names the real entry, and binds the program to the
  // database, required secrets and the outbound SMS flag.
  const settings = await readFile(path.join(REPOSITORY, 'wrangler.jsonc'), 'utf8');
  assert.ok(settings.includes('"main": "modules/host/src/worker.ts"'));
  const configuration = JSON.parse(settings.split('\n').filter((line) => !line.trim().startsWith('//')).join('\n'));
  assert.deepEqual(configuration.vars, { HOSTED_SMS: 'off' });
  assert.equal(/"services"|"kv_namespaces"|"r2_buckets"/.test(settings), false);
  // The real entry's reader is written there, and the program is built from it alone.
  const worker = await readFile(path.join(REPOSITORY, 'modules', 'host', 'src', 'worker.ts'), 'utf8');
  // The entry fixes the Gmail reader, and composes Google and GitHub clients
  // over the runtime's fetch.
  assert.match(worker, /export default program\(gmailReader, googleSignIn\(\(request\) => fetch\(request\)\),\s+\(connections\) => googleCalendar\(connections\.calendarGrants\(\), googleCalendarClient\(\(request\) => fetch\(request\)\)\),\s+\(env\) => githubIssues\(env, \(request\) => fetch\(request\)\),\s+undefined,\s+\(connections, key\) => googleContacts\(connections\.contactsSignIn, \(request\) => fetch\(request\), key\),\s+\);/);
  assert.equal(Array.from(worker.matchAll(/\bprogram\(/g)).length, 2, 'the program is declared once and built once');
  assert.equal(/reader\s*=|env\.[A-Z_]*READER|headers\.get\([^)]*reader/i.test(worker), false);
  // One place chooses the reader of a request: the program's own, made from
  // that request's connections, handed to partsWork once. A test that runs
  // the real entry cannot tell the Gmail reader from none while no mailbox is
  // connected, so this is read from the code.
  const count = (text: string, pattern: RegExp) => Array.from(text.matchAll(pattern)).length;
  assert.equal(count(worker, /partsWork\(store, access, readerFor\(connections\), connections, seeSentMessageId, calendarFor\(connections\), githubFor\(env\), automaticDirectFeeder, sms, recoveryClock, contactsFor\(connections, key\)\)/g), 1);
  assert.equal(count(worker, /partsWork\(/g), 1, 'partsWork is called once');
  // The program's parameter, answer's parameter, the pass-through and the call.
  assert.equal(count(worker, /\breaderFor\b/g), 4);
  assert.deepEqual(
    Array.from(worker.matchAll(/\breaderFor\b.{0,24}/g), (match) => match[0]),
    ['readerFor: ReaderFor, google: Goo', 'readerFor(connections), connectio', 'readerFor: ReaderFor, google: Goo', 'readerFor, google.observe?.(tally'],
  );
  // The additions a test entry may make are the last argument, and the running
  // program gives none: the reader and the Google client are the ones above.
  assert.match(worker, /answer\(request, env, ctx, readerFor, google\.observe\?\.\(tally\.google\) \?\? google, calendarFor, githubFor, recoveryClock, contactsFor, tally\.operation, log \? tally\.sentMessageId : undefined(?:, added)?\)/);
  // What the real entry reads of a request and of its settings is a fixed list.
  assert.ok(worker.includes("const VIEW_SESSION_HEADER = 'x-diligent-view-session';"));
  const allowedHeaders = new Set(['authorization', 'cookie', 'origin', 'sec-fetch-site', 'content-type', 'Diligent-Capture-Origin', 'VIEW_SESSION_HEADER']);
  for (const [, name] of worker.matchAll(/headers\.get\(([^)]*)\)/g)) {
    assert.ok(allowedHeaders.has(name!.replace(/^'|'$/g, '')), `worker.ts reads the header ${name}`);
  }
  for (const [, name] of worker.matchAll(/\benv\.([A-Za-z_]+)/g)) {
    assert.ok(['DB', 'SETUP_CODE', 'SIGN_IN_KEY', 'HOSTED_SMS'].includes(name!), `worker.ts reads env.${name}`);
  }
  assert.equal(/headers\.has\(|headers\.entries|headers\.forEach|headers\.keys|headers\.values|\[\.\.\.\s*request\.headers|\benv\[|Object\.(keys|entries|values)\(env/.test(worker), false);
  // The whole of a request's headers goes only into the copy the agent connection is handed.
  assert.equal(count(worker, /request\.headers(?!\.get\()/g), 1);
  assert.equal(count(worker, /new Headers\(request\.headers\)/g), 1);
  // Of the address, only the return's `state`, `code` and `error` are read.
  assert.deepEqual(Array.from(worker.matchAll(/searchParams\.\w+\([^)]*\)/g), (match) => match[0]), ["searchParams.has('error')", 'searchParams.get(name)']);
  assert.equal(count(worker, /for \(const name of \['state', 'code'\]\)/g), 1);
  // partsWork hands the reader it was given to sorting, and reads no header and nothing of the settings.
  const parts = await readFile(path.join(REPOSITORY, 'modules', 'host', 'src', 'parts.ts'), 'utf8');
  assert.equal(/headers|\benv\b|Request\b/.test(parts), false);
  assert.ok(parts.includes("const passOf = typeof reader === 'function' ? () => reader : () => reader.pass();"));
  assert.equal(count(parts, /sortingWork\(store, passOf\(\)\)/g), 2);
  assert.equal(count(parts, /draftsWork\(store, connections, recoveryClock\)/g), 1);
  assert.equal(count(parts, /sendWork\(store, connections, seeSentMessageId, recoveryClock\)/g), 1);
  assert.equal(count(parts, /googleContactsWork\(store, contacts, access\.sessionStanding\)/g), 1);
  // Outside comments and imports, the reader it is given is named in two lines only: its parameter and passOf.
  const code = parts.split('\n').filter((line) => !/^\s*(\/\/|import )/.test(line));
  assert.deepEqual(code.filter((line) => /\breader\b/.test(line)).map((line) => line.trim()), ['reader: Reader | CallReader,', "const passOf = typeof reader === 'function' ? () => reader : () => reader.pass();"]);
  // No program code names the pretend mailbox or imports from a test folder.
  const folders = (await readdir(path.join(REPOSITORY, 'modules'))).map((name) => path.join(REPOSITORY, 'modules', name, 'src'));
  let files = 0;
  for (const folder of folders) {
    let names: string[];
    try {
      names = await readdir(folder, { recursive: true });
    } catch {
      continue;
    }
    for (const name of names.filter((file) => file.endsWith('.ts'))) {
      const source = await readFile(path.join(folder, name), 'utf8');
      files += 1;
      assert.equal(/pretend/i.test(source), false, `${name} names the pretend mailbox`);
      for (const [, target] of source.matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)) {
        assert.equal(/(^|\/)test(\/|$)/.test(target!), false, `${name} imports ${target}`);
      }
    }
  }
  assert.ok(files > 20);
  assert.deepEqual(await noReaderYet(messageOf(mail('invoice'), now)), { result: 'not_reachable' });

  // A real install, started from the settings file as it is, has no key and
  // no mailbox connected: a message it is given cannot be read, which is
  // never the same as gone. It stays waiting.
  const real = await startInstall();
  try {
    const person = screen(real);
    await person.call('password_set', { code: real.setupCode, password: madeUp('password') });
    const made = await person.call('agent_create', { name: 'sorter', level: 'prepare' });
    const ids = await loadMails(await real.database(), [mail('invoice')]);
    const agent = await agentConnection(real, String(made.token));
    try {
      const started = await agent.call('sort_start');
      assert.equal(started.result, 'started');
      const next = await agent.call('sort_next', { run: (started.run as { id: string }).id });
      assert.deepEqual([next.messages, next.gone, next.left], [[], [], [{ message: ids.invoice, account: WORK, why: 'not_reachable' }]]);
      assert.equal(JSON.stringify(next).includes(MARKER), false);
      const rows = (await (await real.database()).prepare('SELECT outcome, reachable FROM sources_messages').all()).results;
      assert.deepEqual(rows, [{ outcome: null, reachable: 'yes' }]);
    } finally {
      await agent.close();
    }
  } finally {
    await real.close();
  }
});
