// Reading kept texts back (S6) on a running test install, with made-up texts
// only: conversations, search and one conversation, through the screen, the
// command line and an agent, the levels and the device boundary, pages, the
// year's cutoff, and what a read leaves behind.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { Answer } from '../../../contracts/operation.ts';
import { madeUp, startInstall } from '../../host/test/helpers/local-install.ts';
import type { Install } from '../../host/test/helpers/local-install.ts';
import { agentConnection, commandLine, post, screen } from '../../host/test/helpers/ways.ts';
import type { AgentConnection, Screen } from '../../host/test/helpers/ways.ts';
import { TEXT_READ_LIMITS } from '../src/text-read.ts';
import type { ConversationRow, ThreadText } from '../src/text-read.ts';

let install: Install;
let person: Screen;
let db: D1Database;
let lineA: string;
let lineB: string;
let phone: Record<string, string>;
let prepare: AgentConnection;
let readOnly: AgentConnection;
const password = madeUp('password');
const base = Date.now();
const ago = (minutes: number) => new Date(base - minutes * 60_000).toISOString();
// A character outside the first plane sits across the preview's edge.
const long = `${'Long words QLLX '.repeat(13).slice(0, TEXT_READ_LIMITS.preview - 1)}𐐷 and the rest QRRX`;
const ids: Record<string, string> = {};

const rowsOf = (answer: Answer) => answer.conversations as ConversationRow[];
const textsOf = (answer: Answer) => answer.texts as ThreadText[];

async function add(label: string, fields: Record<string, unknown>, by: 'you' | 'phone' = 'you') {
  const input = { via: 'sms', provider_id: `fixture-${label}`, direction: 'in', sender: '', attachments: 0, ...fields };
  const answer = by === 'you'
    ? await person.call('text_add', input)
    : (await post(install, 'text_add', { ...input, request_id: crypto.randomUUID() }, phone)).answer;
  assert.equal(answer.result, 'added', label);
  ids[label] = String(answer.message);
}

before(async () => {
  install = await startInstall();
  person = screen(install);
  assert.equal((await person.call('password_set', { code: install.setupCode, password })).result, 'set');
  db = (await install.database()) as unknown as D1Database;
  const pairA = await person.call('capture_pair_start', { name: 'Fixture phone A', kind: 'phone' });
  const finished = (await post(install, 'capture_pair_finish', { code: pairA.code })).answer;
  assert.equal(finished.result, 'paired');
  lineA = String(pairA.line);
  phone = { authorization: `Bearer ${String(finished.token)}` };
  lineB = String((await person.call('capture_pair_start', { name: 'Fixture phone B', kind: 'phone' })).line);

  // Line A: a thread of three, a thread of one, and two texts the phone gave
  // no thread, each a conversation of its own. Line B: one long text.
  await add('a1-first', { line: lineA, thread: 'tA1', happened_at: ago(50), with: 'Juniper Workshop', words: 'Fixture opening words QA1X' }, 'phone');
  await add('a1-second', { line: lineA, thread: 'tA1', happened_at: ago(40), with: 'Juniper Workshop', direction: 'out', words: 'Confirm the PICKUP slot QA2X' });
  await add('a1-third', { line: lineA, thread: 'tA1', happened_at: ago(30), with: 'Juniper Workshop', words: 'Fixture closing words QA3X', attachments: 2 });
  await add('a2', { line: lineA, thread: 'tA2', happened_at: ago(20), with: 'Kestrel Studio', sender: 'Pinecone Supply', words: 'The sketch is 100% done_now QA4X' });
  await add('loose-older', { line: lineA, happened_at: ago(10), with: 'Fixture loose one', words: 'First loose words QL1X' });
  await add('loose-newer', { line: lineA, happened_at: ago(5), with: 'Fixture loose two', words: 'Second loose words QL2X' });
  await add('b1', { line: lineB, thread: 'tB1', happened_at: ago(15), with: 'Fixture far party', words: long });

  const made = await person.call('agent_create', { name: 'Fixture text reader', level: 'prepare' });
  prepare = await agentConnection(install, String(made.token));
  const low = await person.call('agent_create', { name: 'Fixture read only', level: 'read' });
  readOnly = await agentConnection(install, String(low.token), 'newer');
});

after(async () => {
  await prepare?.close();
  await readOnly?.close();
  await install?.close();
});

test('conversations come newest first, one per thread, a text with no thread alone, each with the start of its newest text', async () => {
  const listed = await person.call('text_threads');
  assert.equal(listed.result, 'listed');
  assert.equal(listed.next, null);
  const rows = rowsOf(listed);
  assert.deepEqual(rows.map((row) => row.message), [ids['loose-newer'], ids['loose-older'], ids.b1, ids.a2, ids['a1-third']]);
  assert.deepEqual(rows.map((row) => [row.line, row.thread]), [[lineA, null], [lineA, null], [lineB, 'tB1'], [lineA, 'tA2'], [lineA, 'tA1']]);
  const [, , far, studio, workshop] = rows;
  assert.deepEqual(studio, {
    line: lineA, thread: 'tA2', message: ids.a2, happened_at: ago(20), direction: 'in', with: 'Kestrel Studio',
    sender: 'Pinecone Supply', words: 'The sketch is 100% done_now QA4X', words_cut: false, attachments: 0,
  });
  assert.equal(workshop!.attachments, 2);
  // The preview counts characters, so a pair of UTF-16 units is never split.
  assert.equal(far!.words_cut, true);
  assert.equal(far!.words, [...long].slice(0, TEXT_READ_LIMITS.preview).join(''));
  assert.ok(far!.words.endsWith('𐐷'));
  assert.ok(!JSON.stringify(rows).includes('QRRX'));

  const onA = rowsOf(await person.call('text_threads', { line: lineA }));
  assert.deepEqual(onA.map((row) => row.message), rows.filter((row) => row.line === lineA).map((row) => row.message));
  assert.deepEqual(rowsOf(await person.call('text_threads', { line: 'fixturenoline' })), []);
});

test('pages of conversations carry on from next, and together are the whole list once', async () => {
  const whole = rowsOf(await person.call('text_threads')).map((row) => row.message);
  const seen: string[] = [];
  let page: string | null = null;
  const sizes: number[] = [];
  do {
    const answer: Answer = await person.call('text_threads', { size: 2, ...(page === null ? {} : { page }) });
    sizes.push(rowsOf(answer).length);
    seen.push(...rowsOf(answer).map((row) => row.message));
    page = answer.next as string | null;
  } while (page !== null);
  assert.deepEqual(sizes, [2, 2, 1]);
  assert.deepEqual(seen, whole);
  assert.equal((await person.call('text_threads', { page: 'not a page' })).result, 'invalid_input');
  assert.equal((await person.call('text_threads', { size: TEXT_READ_LIMITS.conversationsMost + 1 })).result, 'invalid_input');
});

test('a search finds a text by its words, party or sender, any case of A to Z, and its marks only as written', async () => {
  const find = async (search: string) => rowsOf(await person.call('text_threads', { search }));
  // The newest text that matches stands for its conversation, not the newest text.
  const pickup = await find('pickup');
  assert.deepEqual(pickup.map((row) => [row.thread, row.message, row.words]), [['tA1', ids['a1-second'], 'Confirm the PICKUP slot QA2X']]);
  assert.deepEqual((await find('kestrel')).map((row) => row.message), [ids.a2]);
  assert.deepEqual((await find('PINECONE')).map((row) => row.message), [ids.a2]);
  assert.deepEqual((await find('Juniper')).map((row) => row.message), [ids['a1-third']]);
  // `%`, `_` and `\` are matched as written, never as patterns.
  assert.deepEqual((await find('%')).map((row) => row.message), [ids.a2]);
  assert.deepEqual((await find('_')).map((row) => row.message), [ids.a2]);
  assert.deepEqual(await find('\\'), []);
  assert.deepEqual(await find('Fixture nothing QNNX'), []);
  // The far end of a long text is searched, though the row shows its start.
  const far = await find('QRRX');
  assert.deepEqual(far.map((row) => [row.message, row.words_cut]), [[ids.b1, true]]);
  assert.deepEqual((await person.call('text_threads', { search: 'loose', line: lineA, size: 1 })).next !== null, true);
  assert.equal((await person.call('text_threads', { search: 'x'.repeat(TEXT_READ_LIMITS.search + 1) })).result, 'invalid_input');
});

test('one conversation: its texts oldest first, newest page first, with older pages from next', async () => {
  const whole = await person.call('text_thread', { line: lineA, thread: 'tA1' });
  assert.equal(whole.result, 'thread');
  assert.deepEqual([whole.line, whole.thread, whole.next], [lineA, 'tA1', null]);
  assert.deepEqual(textsOf(whole).map((text) => text.message), [ids['a1-first'], ids['a1-second'], ids['a1-third']]);
  assert.deepEqual(textsOf(whole)[1], {
    message: ids['a1-second'], happened_at: ago(40), direction: 'out', with: 'Juniper Workshop', sender: '', words: 'Confirm the PICKUP slot QA2X', attachments: 0,
  });
  const newest = await person.call('text_thread', { line: lineA, thread: 'tA1', size: 2 });
  assert.deepEqual(textsOf(newest).map((text) => text.message), [ids['a1-second'], ids['a1-third']]);
  const older = await person.call('text_thread', { line: lineA, thread: 'tA1', size: 2, page: newest.next });
  assert.deepEqual([textsOf(older).map((text) => text.message), older.next], [[ids['a1-first']], null]);

  // A text names its conversation: its thread, or itself alone.
  const byText = await person.call('text_thread', { line: lineA, message: ids['a1-first']! });
  assert.deepEqual([byText.thread, textsOf(byText).map((text) => text.message)], ['tA1', textsOf(whole).map((text) => text.message)]);
  const alone = await person.call('text_thread', { line: lineA, message: ids['loose-older']! });
  assert.deepEqual([alone.thread, textsOf(alone).map((text) => text.words)], [null, ['First loose words QL1X']]);
  assert.equal(textsOf(await person.call('text_thread', { line: lineB, thread: 'tB1' }))[0]!.words, long);

  for (const input of [
    { line: lineB, thread: 'tA1' },
    { line: lineB, message: ids['a1-first']! },
    { line: 'fixturenoline', thread: 'tA1' },
    { line: lineA, thread: 'fixture-no-thread' },
    { line: lineA, message: 'fixturenomessage' },
  ]) {
    assert.equal((await person.call('text_thread', input)).result, 'unknown_thread', JSON.stringify(input));
  }
  for (const input of [
    { line: lineA },
    { line: lineA, thread: 'tA1', message: ids['a1-first']! },
    { line: lineA, thread: 'tA1', page: 'not a page' },
    { line: lineA, thread: 'has space' },
  ]) {
    assert.equal((await person.call('text_thread', input)).result, 'invalid_input', JSON.stringify(input));
  }
});

test('a page of long texts stops at its byte budget, and the rest follow on later pages', async (t) => {
  const big = '界'.repeat(19_000);
  for (let i = 0; i < 5; i += 1) {
    await add(`big-${i}`, { line: lineB, thread: 'tBig', happened_at: ago(60 - i), with: 'Fixture big party', words: big });
  }
  const first = await person.call('text_thread', { line: lineB, thread: 'tBig' });
  // 57,000 stored bytes a text: a page takes texts while those before stay
  // under the budget, so four, and one more page holds the fifth.
  const stored = new TextEncoder().encode(big).length + new TextEncoder().encode('Fixture big party').length;
  assert.equal(stored, 57_017);
  assert.deepEqual(textsOf(first).map((text) => text.message), [ids['big-1'], ids['big-2'], ids['big-3'], ids['big-4']]);
  assert.ok(stored * 3 < TEXT_READ_LIMITS.pageBytes && stored * 4 >= TEXT_READ_LIMITS.pageBytes);
  const second = await person.call('text_thread', { line: lineB, thread: 'tBig', page: first.next });
  assert.deepEqual([textsOf(second).map((text) => text.message), second.next], [[ids['big-0']], null]);
  const size = Buffer.byteLength(JSON.stringify(first));
  assert.ok(size < TEXT_READ_LIMITS.pageBytes + stored + 10_000, `${size} bytes`);
  t.diagnostic(`a page of four 19,000-character texts: ${size} bytes of JSON answer`);
});

test('the levels: Prepare and the person read the same answers by every way in; Read, a device and nobody are refused', async () => {
  const fromScreen = await person.call('text_threads');
  const thread = await person.call('text_thread', { line: lineA, thread: 'tA1' });
  assert.deepEqual(await prepare.call('text_threads', {}), fromScreen);
  assert.deepEqual(await prepare.call('text_thread', { line: lineA, thread: 'tA1' }), thread);
  const cli = commandLine(install);
  assert.equal((await cli.call('sign_in', { password })).result, 'signed_in');
  assert.deepEqual(await cli.call('text_threads'), fromScreen);
  assert.deepEqual(await cli.call('text_thread', { line: lineA, thread: 'tA1', size: 2 }), await person.call('text_thread', { line: lineA, thread: 'tA1', size: 2 }));

  for (const name of ['text_threads', 'text_thread']) {
    const input = name === 'text_thread' ? { line: lineA, thread: 'tA1' } : {};
    assert.equal((await readOnly.call(name, input)).result, 'not_allowed', name);
    assert.equal((await post(install, name, input, phone)).answer.result, 'not_allowed', name);
    assert.equal((await post(install, name, input)).answer.result, 'not_signed_in', name);
    // A read takes no request ID.
    assert.equal((await post(install, name, { ...input, request_id: crypto.randomUUID() }, phone)).answer.result, 'not_allowed', name);
  }
  assert.equal((await person.call('text_threads', { request_id: crypto.randomUUID() })).result, 'invalid_input');
});

test('a read leaves no line, keeps no answer and logs no words', async () => {
  const lines = async () => (await db.prepare("SELECT count(*) AS n FROM activity WHERE operation IN ('text_threads', 'text_thread')").first<{ n: number }>())!.n;
  const kept = async () => (await db.prepare('SELECT count(*) AS n FROM operations_requests').first<{ n: number }>())!.n;
  const before = await kept();
  await person.call('text_threads', { search: 'pickup' });
  await prepare.call('text_thread', { line: lineA, thread: 'tA1' });
  assert.equal(await lines(), 0);
  assert.equal(await kept(), before);
  for (const words of ['QA1X', 'QA2X', 'QRRX', 'pickup', 'PICKUP', 'Juniper Workshop']) {
    assert.ok(!install.logs().includes(words), words);
  }
});

test('a text past its year, or marked gone, is in no list, search or conversation', async () => {
  // Past the year: the words' cutoff is behind the database clock.
  await db.prepare("UPDATE sources_words SET remove_after = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 second') WHERE message IN (?, ?)")
    .bind(ids.a2, ids['a1-third']).run();
  // Marked gone, as Source marks a text it finds gone.
  await db.prepare("UPDATE sources_messages SET reachable = 'gone' WHERE id = ?").bind(ids['loose-older']).run();

  const rows = rowsOf(await person.call('text_threads', { line: lineA }));
  // The thread of three now shows its newest kept text; the others are gone.
  assert.deepEqual(rows.map((row) => row.message), [ids['loose-newer'], ids['a1-second']]);
  assert.deepEqual(await person.call('text_threads', { search: 'kestrel' }).then(rowsOf), []);
  assert.deepEqual(await person.call('text_threads', { search: 'QA3X' }).then(rowsOf), []);
  assert.deepEqual(await person.call('text_threads', { search: 'QL1X' }).then(rowsOf), []);
  const thread = await prepare.call('text_thread', { line: lineA, thread: 'tA1' });
  assert.deepEqual(textsOf(thread).map((text) => text.message), [ids['a1-first'], ids['a1-second']]);
  for (const input of [
    { line: lineA, thread: 'tA2' },
    { line: lineA, message: ids.a2! },
    { line: lineA, message: ids['a1-third']! },
    { line: lineA, message: ids['loose-older']! },
  ]) {
    assert.equal((await person.call('text_thread', input)).result, 'unknown_thread', JSON.stringify(input));
  }
  assert.equal((await person.call('source_open', { message: ids.a2! })).result, 'gone');
});
