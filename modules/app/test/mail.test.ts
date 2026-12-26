// The Mail tab's own logic, apart from drawing: what this device keeps and for
// how long, how fast Gmail is asked, what is read ahead, and what the locked
// frame may say back. `mail-page.test.ts` runs the screen itself.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import vm from 'node:vm';
import { standInIndexedDB } from './helpers/stand-in-indexeddb.ts';

const publicFolder = path.join(import.meta.dirname, '..', 'public');

type Record_ = { id: string; kind: string; account: string; key: string; read_at: number; used_at: number; size: number; data: unknown };
type Backend = { kind: string; claim(): Promise<boolean>; get(id: string): Promise<Record_ | null>; put(record: Record_): Promise<void>; putAll(records: Record_[]): Promise<void>; getMany(ids: string[]): Promise<(Record_ | null)[]>; remove(ids: string[]): Promise<void>; all(): Promise<Record_[]>; wipe(): Promise<boolean> };
type Cache = {
  keeps: boolean;
  claim(): Promise<boolean>;
  drop(): void;
  unbar(account: string): Promise<void>;
  removeKind(kind: string, account: string): Promise<void>;
  get(kind: string, account: string, key: string): Promise<{ data: any; read_at: number } | null>;
  put(kind: string, account: string, key: string, data: unknown, read_at?: number): Promise<void>;
  putMany(kind: string, account: string, entries: [string, unknown][]): Promise<void>;
  getMany(kind: string, account: string, keys: string[]): Promise<Map<string, { data: any; read_at: number }>>;
  remove(kind: string, account: string, key: string): Promise<void>;
  expire(): Promise<number>;
  wipeAccount(account: string, bar?: boolean): Promise<void>;
  wipe(): Promise<boolean>;
  known(account: string, order: string[], most?: number): Promise<string>;
};
type Mail = {
  MAIL_KEEP_MS: number;
  MAIL_REREAD_MS: number;
  MAIL_BOUNDS: { place: number; row: number; thread: number; threadBytes: number };
  MAIL_DB: string;
  MAIL_UNITS_A_MINUTE: number;
  FRAME_PAGES: { off: string; on: string };
  FRAME_SANDBOX: string;
  MAIL_CHANGE_CALLS: number;
  memoryBackend(): Backend;
  indexedBackend(idb: unknown, signin?: string | null): Backend | null;
  deviceBackend(win: unknown, signin?: string): Backend;
  wipeDevice(win: unknown, signin: string | null, confirmSignedOut?: () => Promise<boolean>): Promise<boolean>;
  mailCache(backend: Backend | null, now?: () => number, onLost?: () => void): Cache;
  tooOld(read_at: unknown, now: number): boolean;
  stampThread(read: Thread, at: number): Thread;
  joinThread(shown: Thread | null, read: Thread, at: number): Thread;
  threadReadAt(thread: Thread): number;
  followChanges(cache: Cache, account: string, read: (input: Record<string, string>) => Promise<Record<string, unknown> | null>, holds?: () => boolean, calls?: number): Promise<{ mark: string; changed: Set<string> | 'all' } | null>;
  pacer(now?: () => number, limit?: number): { spend(cost: number): void; hold(seconds: number | null): void; waitFor(cost: number): number };
  mailCost(operation: string, answer: unknown): number;
  placeList(answer: unknown): { key: string; name: string; kind: string; count: string; about: boolean }[];
  placeInput(key: string): Record<string, string>;
  isPlaceKey(key: unknown): boolean;
  placeName(key: string, labels: unknown): string;
  warmOrder(current: string, labels: unknown): string[];
  bodiesAhead(rows: { thread: string; unread: boolean; at: string | null }[], opened: string[]): string[];
  placeIsStale(place: { data: { mark: string }; read_at: number } | null, mark: string, now: number): boolean;
  mailRowWords(row: unknown, now: Date, labels?: unknown): Record<string, unknown>;
  mailWhen(at: unknown, now: Date): string;
  frameReport(data: unknown): unknown;
};

type Message = { id: string; read: string; text?: string; read_at?: number };
type Thread = { thread: string; subject: string; read_at?: number; messages: Message[] };

const mail = (await import(pathToFileURL(path.join(publicFolder, 'mail.js')).href)) as Mail;
const HOUR = 3_600_000;

test('what this device keeps: each record by its kind, mailbox and key, with when it was read from Gmail; nothing kept longer than a day', async () => {
  let now = Date.UTC(2026, 10, 30, 9);
  const cache = mail.mailCache(mail.memoryBackend(), () => now);
  assert.equal(mail.MAIL_KEEP_MS, 24 * HOUR);
  await cache.put('row', 'a1', 't1', { thread: 't1', history_id: '5' });
  await cache.put('place', 'a1', 'primary', { order: ['t1'], next: null, mark: '9' });
  assert.deepEqual((await cache.get('row', 'a1', 't1'))?.data, { thread: 't1', history_id: '5' });
  assert.equal(await cache.get('row', 'a2', 't1'), null, 'another mailbox keeps its own');
  // A day after it was read it is gone, read or not, whatever was asked in between.
  now += 24 * HOUR - 1;
  assert.notEqual(await cache.get('row', 'a1', 't1'), null);
  now += 2;
  assert.equal(await cache.get('row', 'a1', 't1'), null, 'gone when read after a day');
  assert.equal(await cache.expire(), 1, 'the place too is taken away by the clean-out');
  assert.equal(await cache.get('place', 'a1', 'primary'), null);
  // A kind not named is refused.
  await assert.rejects(cache.put('words' as string, 'a1', 'x', {}), /No such kind/);
});

test('a row read 20 hours ago is not named as held, so it is read again; at most 50 are named', async () => {
  let now = 1_000 * HOUR;
  const cache = mail.mailCache(mail.memoryBackend(), () => now);
  await cache.put('row', 'a1', 'old', { history_id: '1' }, now - 21 * HOUR);
  await cache.put('row', 'a1', 'new', { history_id: '2' });
  await cache.put('row', 'a1', 'nohistory', { history_id: null });
  assert.equal(await cache.known('a1', ['old', 'new', 'nohistory', 'missing']), 'new:2');
  for (let index = 0; index < 60; index += 1) {
    await cache.put('row', 'a1', `t${index}`, { history_id: String(index) });
  }
  const many = (await cache.known('a1', Array.from({ length: 60 }, (_, index) => `t${index}`))).split(',');
  assert.equal(many.length, 50);
  now += 1;
});

test('saved reply context cannot evict unsaved edits', async () => {
  const backend = mail.memoryBackend();
  const cache = mail.mailCache(backend);
  await cache.put('draft', 'a1', 'pending', { text: 'Unsaved words.' });
  await cache.putMany('draft-context', 'a1', Array.from({ length: 25 }, (_, i) => [`r-${i}`, { version: `v-${i}` }]));
  assert.equal((await backend.all()).filter((record) => record.kind === 'draft-context').length, 20);
  assert.deepEqual((await cache.get('draft', 'a1', 'pending'))?.data, { text: 'Unsaved words.' });
});

test('the bounds: at most 3,000 rows, 100 places and 60 conversations, and 15 MB of conversations, the least recently kept going first', async () => {
  let now = 0;
  const backend = mail.memoryBackend();
  const cache = mail.mailCache(backend, () => now);
  assert.deepEqual(mail.MAIL_BOUNDS, { place: 100, row: 3_000, thread: 60, threadBytes: 15_000_000, draft: 20, 'draft-context': 20, send: 20 });
  for (let index = 0; index < 62; index += 1) {
    now += 1;
    await cache.put('thread', 'a1', `t${index}`, { messages: [] });
  }
  const threads = (await backend.all()).filter((record) => record.kind === 'thread').map((record) => record.key);
  assert.equal(threads.length, 60);
  assert.equal(threads.includes('t0') || threads.includes('t1'), false, 'the two kept first went');
  // A conversation of 8 MB, kept as text twice its length: two cannot both stay.
  const big = { text: 'x'.repeat(4_000_000) };
  now += 1;
  await cache.put('thread', 'a1', 'big1', big);
  now += 1;
  await cache.put('thread', 'a1', 'big2', big);
  const left = (await backend.all()).filter((record) => record.kind === 'thread').map((record) => record.key);
  assert.ok(left.includes('big2') && !left.includes('big1'));
  for (let index = 0; index < 102; index += 1) {
    now += 1;
    await cache.put('place', 'a1', `label:L${index}`, { order: [] });
  }
  assert.equal((await backend.all()).filter((record) => record.kind === 'place').length, 100);
  // Rows come in pages, kept in one go: the bounds are kept once after each page.
  for (let page = 0; page < 121; page += 1) {
    now += 1;
    await cache.putMany('row', 'a1', Array.from({ length: 25 }, (_, index): [string, unknown] => [`p${page}r${index}`, { history_id: '1' }]));
  }
  const rows = (await backend.all()).filter((record) => record.kind === 'row');
  assert.equal(rows.length, 3_000);
  assert.equal(rows.some((record) => record.key.startsWith('p0r')), false, 'the first page went');
  for (let index = 0; index < 21; index += 1) {
    now += 1;
    await cache.put('draft', 'a1', `draft${index}`, { text: 'Unsaved text' });
  }
  const drafts = (await backend.all()).filter((record) => record.kind === 'draft');
  assert.equal(drafts.length, 20);
  assert.equal(await cache.get('draft', 'a1', 'draft0'), null);
});

test('a mailbox disconnected loses what this device kept of it, and nothing of it is written after, even a write on its way; signing out deletes the store itself', async () => {
  const idb = standInIndexedDB();
  const backend = mail.indexedBackend(idb, 'signin-a')!;
  assert.equal(backend.kind, 'indexeddb');
  assert.equal(mail.MAIL_DB, 'diligent-mail');
  const cache = mail.mailCache(backend);
  assert.equal(await cache.claim(), true);
  await cache.put('row', 'a1', 't1', { history_id: '1' });
  await cache.put('row', 'a2', 't2', { history_id: '2' });
  // What is kept is exactly the record: its kind, mailbox, key, times, size and data.
  const kept = ([...idb.databases.get('diligent-mail')!.values()] as Record_[]).filter((record) => record.kind === 'row');
  assert.deepEqual(Object.keys(kept[0]!).sort(), ['account', 'data', 'id', 'key', 'kind', 'read_at', 'size', 'used_at']);
  // Many read in one go: only those held and not too old.
  assert.deepEqual([...(await cache.getMany('row', 'a1', ['t1', 'nope'])).keys()], ['t1']);
  // Disconnected while a write for it is on its way: neither stays.
  const writing = cache.put('row', 'a1', 't3', { history_id: '3' });
  await cache.wipeAccount('a1', true);
  await writing;
  assert.equal(await cache.get('row', 'a1', 't1'), null);
  assert.equal(await cache.get('row', 'a1', 't3'), null);
  // And none after it, until it is connected again.
  await cache.put('row', 'a1', 't4', { history_id: '4' });
  await cache.putMany('row', 'a1', [['t5', { history_id: '5' }]]);
  assert.equal(await cache.get('row', 'a1', 't4'), null);
  assert.equal(await cache.get('row', 'a1', 't5'), null);
  assert.notEqual(await cache.get('row', 'a2', 't2'), null, 'another mailbox keeps its own');
  await cache.unbar('a1');
  await cache.put('row', 'a1', 't6', { history_id: '6' });
  assert.notEqual(await cache.get('row', 'a1', 't6'), null);
  // A mailbox signed in as another address loses its mail, and is written again.
  await cache.wipeAccount('a2');
  await cache.put('row', 'a2', 't7', { history_id: '7' });
  assert.equal(await cache.get('row', 'a2', 't2'), null);
  assert.notEqual(await cache.get('row', 'a2', 't7'), null);
  assert.equal(await cache.wipe(), true);
  assert.deepEqual(idb.deleted, ['diligent-mail']);
  assert.equal(idb.databases.has('diligent-mail'), false);
  // A read or a write still on its way after the store was deleted makes no store again.
  await cache.put('row', 'a1', 't8', {});
  await mail.mailCache(mail.indexedBackend(idb, 'signin-a')!).put('row', 'a1', 't8', {});
  await mail.mailCache(mail.indexedBackend(idb, 'signin-a')!).get('row', 'a1', 't8');
  assert.equal(idb.databases.has('diligent-mail'), false, 'no store made again');
  // A store an earlier page kept is deleted too, with no cache open.
  await mail.mailCache(mail.indexedBackend(idb, 'signin-a')!).claim();
  assert.equal(await mail.wipeDevice({ indexedDB: idb }, 'signin-a'), true);
  assert.deepEqual(idb.deleted, ['diligent-mail', 'diligent-mail']);
  // A browser with no IndexedDB keeps mail in memory only, and wiping it does nothing more.
  assert.equal(mail.deviceBackend({}, 'signin-a').kind, 'memory');
  assert.equal(await mail.wipeDevice({}, 'signin-a'), true);
});

test("the store is one sign-in's: another sign-in's store is deleted before it is used, and a page whose store another sign-in took, or that was deleted, reads and writes nothing more and is told so once", async () => {
  const idb = standInIndexedDB();
  let lostA = 0;
  const a = mail.mailCache(mail.indexedBackend(idb, 'signin-a')!, undefined, () => (lostA += 1));
  assert.equal(await a.claim(), true);
  await a.put('row', 'a1', 't1', { history_id: '1' });
  // Another sign-in on this browser: the first's mail is deleted before anything is read.
  const b = mail.mailCache(mail.indexedBackend(idb, 'signin-b')!);
  assert.equal(await b.claim(), true);
  assert.deepEqual(idb.deleted, ['diligent-mail']);
  assert.equal(await b.get('row', 'a1', 't1'), null);
  await b.put('row', 'a1', 'tb', { history_id: '9' });
  // The first page's cache, still open: it finds the store is another's, reads nothing, writes nothing.
  assert.equal(await a.get('row', 'a1', 'tb'), null);
  assert.equal(lostA, 1);
  assert.equal(a.keeps, false);
  await a.put('row', 'a1', 'ta', { history_id: '8' });
  assert.equal(await b.get('row', 'a1', 'ta'), null, 'nothing written by the page that lost the store');
  await a.get('row', 'a1', 'tb');
  assert.equal(lostA, 1, 'told once');
  assert.equal(await mail.wipeDevice({ indexedDB: idb }, 'signin-a'), true);
  assert.equal((await b.get('row', 'a1', 'tb'))?.data.history_id, '9', 'a delayed sign-out leaves the current owner’s row');
  assert.equal(await mail.wipeDevice({ indexedDB: idb }, null, async () => false), false);
  assert.equal((await b.get('row', 'a1', 'tb'))?.data.history_id, '9', 'a signed-in browser leaves the current owner’s row');
  const next = mail.mailCache(mail.indexedBackend(idb, 'signin-c')!);
  await mail.wipeDevice({ indexedDB: idb }, null, async () => {
    assert.equal(await next.claim(), true);
    await next.put('row', 'a1', 'tc', { history_id: '10' });
    return true;
  });
  assert.equal((await next.get('row', 'a1', 'tc'))?.data.history_id, '10', 'the ended view leaves a newly owned store');
  // A store from before stores had owners is deleted too.
  const plain = standInIndexedDB();
  plain.databases.set('diligent-mail', new Map([['row\u0000a1\u0000t1', { id: 'row\u0000a1\u0000t1', kind: 'row', account: 'a1', key: 't1', read_at: Date.now(), used_at: 0, size: 0, data: {} }]]));
  const c = mail.mailCache(mail.indexedBackend(plain, 'signin-c')!);
  assert.equal(await c.claim(), true);
  assert.equal(await c.get('row', 'a1', 't1'), null);
  assert.deepEqual(plain.deleted, ['diligent-mail']);
});

test('a delete that fails or is blocked is not taken as done: the store is marked, never read again, and deleted when it is next opened', async () => {
  for (const way of ['error', 'blocked'] as const) {
    const idb = standInIndexedDB();
    const cache = mail.mailCache(mail.indexedBackend(idb, 'signin-a')!);
    await cache.claim();
    await cache.put('row', 'a1', 't1', { history_id: '1' });
    idb.deleting = way;
    assert.equal(await cache.wipe(), false, way);
    assert.equal(idb.databases.has('diligent-mail'), true, 'still there');
    assert.equal(await cache.get('row', 'a1', 't1'), null, 'not read again by this cache');
    // The same sign-in, next time: a store marked is deleted before use, and nothing of it is read.
    const still = mail.mailCache(mail.indexedBackend(idb, 'signin-a')!);
    assert.equal(await still.claim(), false, 'it cannot be deleted yet');
    assert.equal(still.keeps, false);
    assert.equal(await still.get('row', 'a1', 't1'), null);
    idb.deleting = null;
    const next = mail.mailCache(mail.indexedBackend(idb, 'signin-a')!);
    assert.equal(await next.claim(), true);
    assert.deepEqual(idb.deleted, ['diligent-mail']);
    assert.equal(await next.get('row', 'a1', 't1'), null);
  }
  assert.equal(await mail.mailCache(mail.memoryBackend()).wipe(), true);
});

test("a conversation's parts each keep when they were read: reading one message makes no other younger, and the conversation goes when its oldest part is a day old", async () => {
  const t0 = Date.UTC(2026, 10, 30, 9);
  const first = mail.stampThread({ thread: 't1', subject: 'Steps', messages: [{ id: 'm1', read: 'read', text: 'old' }, { id: 'm2', read: 'not_asked' }] }, t0);
  assert.deepEqual(first.messages.map((one) => one.read_at), [t0, t0]);
  // Twenty hours on, Show reads m2: Gmail gives m1 by its headers only.
  const later = t0 + 20 * HOUR;
  const joined = mail.joinThread(first, { thread: 't1', subject: 'Steps', messages: [{ id: 'm1', read: 'not_asked' }, { id: 'm2', read: 'read', text: 'new' }] }, later);
  assert.equal(joined.messages[0]!.text, 'old', "m1's body is kept");
  assert.equal(joined.messages[0]!.read_at, t0, 'with when it was read');
  assert.equal(joined.messages[1]!.read_at, later);
  assert.equal(mail.threadReadAt(joined), t0, 'the conversation is as old as its oldest part');
  // Kept by that time, it goes a day after m1 was read, not a day after m2.
  let now = later;
  const cache = mail.mailCache(mail.memoryBackend(), () => now);
  await cache.put('thread', 'a1', 't1', joined, mail.threadReadAt(joined));
  now = t0 + 24 * HOUR + 1;
  assert.equal(await cache.get('thread', 'a1', 't1'), null);
  // A message gone from Gmail is gone from what is shown.
  const fewer = mail.joinThread(first, { thread: 't1', subject: 'Steps', messages: [{ id: 'm2', read: 'not_asked' }] }, later);
  assert.deepEqual(fewer.messages.map((one) => one.id), ['m2']);
  assert.equal(mail.tooOld(undefined, now), true, 'a part with no time is too old');
  assert.equal(mail.tooOld(now - 24 * HOUR, now), false);
});

test("what changed is followed to its end before the change number moves; changes not all read, or Gmail's number too old, drop the mailbox's conversations first", async () => {
  type Asked = Record<string, unknown>;
  const setup = async () => {
    const cache = mail.mailCache(mail.memoryBackend());
    await cache.put('mark', 'a1', 'mark', { history_id: '100' });
    for (const thread of ['t1', 't2', 't3']) {
      await cache.put('thread', 'a1', thread, { thread });
    }
    await cache.put('thread', 'a2', 'tx', { thread: 'tx' });
    return cache;
  };
  const threadsOf = async (cache: Cache, account: string) => (await Promise.all(['t1', 't2', 't3', 'tx'].map(async (key) => ((await cache.get('thread', account, key)) === null ? null : key)))).filter(Boolean);
  // Read to its end across two calls: the second asks from the same number, for the next page.
  {
    const cache = await setup();
    const asked: Asked[] = [];
    const answers = [{ result: 'changes', threads: ['t1'], history_id: '150', unplaced: false, next: 'p2' }, { result: 'changes', threads: ['t2'], history_id: '160', unplaced: false, next: null }];
    const marked = await mail.followChanges(cache, 'a1', async (input) => (asked.push(input), answers.shift()!));
    assert.deepEqual(asked, [{ account: 'a1', since: '100' }, { account: 'a1', since: '100', page: 'p2' }]);
    assert.equal(marked!.mark, '160');
    assert.deepEqual([...(marked!.changed as Set<string>)].sort(), ['t1', 't2']);
    assert.deepEqual(await threadsOf(cache, 'a1'), ['t3']);
    assert.equal((await cache.get('mark', 'a1', 'mark'))!.data.history_id, '160');
  }
  // Still more after the calls allowed: every conversation of the mailbox goes before the number moves.
  {
    const cache = await setup();
    let calls = 0;
    const marked = await mail.followChanges(cache, 'a1', async () => {
      calls += 1;
      return { result: 'changes', threads: [], history_id: String(200 + calls), unplaced: false, next: `p${calls + 1}` };
    });
    assert.equal(calls, mail.MAIL_CHANGE_CALLS);
    assert.equal(marked!.changed, 'all');
    assert.equal(marked!.mark, `${200 + calls}!`, 'every place is read again');
    assert.deepEqual(await threadsOf(cache, 'a1'), []);
    assert.deepEqual(await threadsOf(cache, 'a2'), ['tx'], 'another mailbox keeps its own');
  }
  // A number Gmail no longer keeps: the same, from Gmail's number now.
  {
    const cache = await setup();
    const answers: Asked[] = [{ result: 'too_old' }, { result: 'start', history_id: '900' }];
    const marked = await mail.followChanges(cache, 'a1', async () => answers.shift()!);
    assert.equal(marked!.changed, 'all');
    assert.equal(marked!.mark, '900!');
    assert.deepEqual(await threadsOf(cache, 'a1'), []);
    assert.equal((await cache.get('mark', 'a1', 'mark'))!.data.history_id, '900');
  }
  // The view gone, or Gmail not answering, part way: nothing is dropped and the number stays.
  for (const second of [null, { result: 'unavailable' }]) {
    const cache = await setup();
    const answers: (Asked | null)[] = [{ result: 'changes', threads: ['t1'], history_id: '150', unplaced: false, next: 'p2' }, second];
    assert.equal(await mail.followChanges(cache, 'a1', async () => answers.shift()!), null);
    assert.equal((await cache.get('mark', 'a1', 'mark'))!.data.history_id, '100');
    assert.deepEqual(await threadsOf(cache, 'a1'), ['t1', 't2', 't3']);
  }
  {
    const cache = await setup();
    let standing = true;
    const marked = await mail.followChanges(
      cache,
      'a1',
      async () => {
        standing = false;
        return { result: 'changes', threads: ['t1'], history_id: '150', unplaced: false, next: null };
      },
      () => standing,
    );
    assert.equal(marked, null);
    assert.equal((await cache.get('mark', 'a1', 'mark'))!.data.history_id, '100', 'nothing written once the view went');
    assert.deepEqual(await threadsOf(cache, 'a1'), ['t1', 't2', 't3']);
  }
});

test('a store that fails keeps nothing, and the cache says so', async () => {
  const broken = { kind: 'broken', get: () => Promise.reject(new Error('no')), put: () => Promise.reject(new Error('no')), remove: () => Promise.reject(new Error('no')), all: () => Promise.reject(new Error('no')), wipe: () => Promise.reject(new Error('no')) };
  const cache = mail.mailCache(broken as unknown as Backend);
  assert.equal(cache.keeps, true);
  assert.equal(await cache.get('row', 'a1', 't1'), null);
  assert.equal(cache.keeps, false);
  await cache.put('row', 'a1', 't1', {});
  assert.equal(await cache.wipe(), false, 'a wipe that failed is not taken as done');
  assert.equal(mail.mailCache(null).keeps, false);
});

test('Gmail is asked at most 4,500 units a minute, and a wait it asks for holds every read', () => {
  let now = 0;
  const pace = mail.pacer(() => now);
  assert.equal(mail.MAIL_UNITS_A_MINUTE, 4_500);
  assert.equal(pace.waitFor(1_010), 0);
  pace.spend(4_000);
  now = 10_000;
  assert.equal(pace.waitFor(1_010), 50_000, 'until the first spend is a minute old');
  now = 60_000;
  assert.equal(pace.waitFor(1_010), 0);
  pace.hold(30);
  assert.equal(pace.waitFor(2), 30_000);
  assert.equal(mail.mailCost('mail_list', { rows: [{}, {}] }), 90);
  assert.equal(mail.mailCost('thread_get', { messages: [{ read: 'read' }, { read: 'not_asked' }] }), 100);
  assert.equal(mail.mailCost('mail_changes', {}), 2);
});

test('what is read ahead: the place on screen, the tabs, the folders, then the labels with unread first; and the 20 newest unread and 20 last opened conversations', () => {
  const labels = { labels: [{ id: 'L1', name: 'Zed', kind: 'label', shown: true, unread: 0 }, { id: 'L2', name: 'Alpha', kind: 'label', shown: true, unread: 3 }, { id: 'L3', name: 'Hidden', kind: 'label', shown: false, unread: 9 }, { id: 'INBOX', name: 'INBOX', kind: 'folder', shown: true, unread: 4 }] };
  assert.deepEqual(mail.warmOrder('label:L1', labels), ['label:L1', 'primary', 'updates', 'promotions', 'starred', 'important', 'sent', 'drafts', 'all', 'spam', 'trash', 'label:L2']);
  const rows = Array.from({ length: 30 }, (_, index) => ({ thread: `t${index}`, unread: index % 2 === 0, at: new Date(Date.UTC(2026, 0, 1, index)).toISOString() }));
  const ahead = mail.bodiesAhead(rows, ['o1', 't28', 'o2']);
  assert.deepEqual(ahead.slice(0, 3), ['t28', 't26', 't24']);
  assert.equal(ahead.filter((one) => one.startsWith('t')).length, 15, 'only 15 of them are unread');
  assert.deepEqual(ahead.slice(-2), ['o1', 'o2']);
  assert.equal(mail.placeIsStale(null, '9', 0), true);
  assert.equal(mail.placeIsStale({ data: { mark: '9' }, read_at: 0 }, '9', 19 * HOUR), false);
  assert.equal(mail.placeIsStale({ data: { mark: '8' }, read_at: 0 }, '9', 1), true, 'something changed since');
  assert.equal(mail.placeIsStale({ data: { mark: '9' }, read_at: 0 }, '9', 21 * HOUR), true, 'read long enough ago');
});

test('the places: tabs with Gmail\'s estimate, folders with their counts, the person\'s shown labels; a place\'s key and what is asked for it', () => {
  const answer = {
    labels: [
      { id: 'INBOX', name: 'INBOX', kind: 'folder', shown: true, threads: 40, unread: 4 },
      { id: 'SENT', name: 'SENT', kind: 'folder', shown: true, threads: 12, unread: 0 },
      { id: 'Label_1', name: 'Billing', kind: 'label', shown: true, threads: 3, unread: 2 },
      { id: 'Label_2', name: 'Hidden', kind: 'label', shown: false, threads: null, unread: null },
    ],
    tabs: [{ place: 'primary', unread_about: 3 }, { place: 'updates', unread_about: 0 }, { place: 'promotions', unread_about: null }],
  };
  const places = mail.placeList(answer);
  assert.deepEqual(places.map((place) => [place.key, place.count]), [
    ['primary', '3'],
    ['updates', ''],
    ['promotions', ''],
    ['starred', ''],
    ['important', ''],
    ['sent', '12'],
    ['drafts', ''],
    ['all', ''],
    ['spam', ''],
    ['trash', ''],
    ['label:Label_1', '2'],
  ]);
  assert.equal(places[0]!.about, true);
  assert.deepEqual(mail.placeInput('label:Label_1'), { label: 'Label_1' });
  assert.deepEqual(mail.placeInput('sent'), { place: 'sent' });
  assert.equal(mail.isPlaceKey('label:../x'), false);
  assert.equal(mail.isPlaceKey('inbox'), false, 'the inbox is shown by its tabs');
  assert.equal(mail.placeName('label:Label_1', answer.labels), 'Billing');
});

test("a row's words: who, with how many messages, the subject, the snippet, when, the person's labels by name, unread, and drafts", () => {
  const now = new Date(2026, 10, 30, 15, 0);
  const row = { thread: 't1', history_id: '5', from: ['Hollis Brandt', 'Ines'], subject: '', snippet: 'The steps', at: new Date(2026, 10, 30, 9, 5).toISOString(), count: 3, labels: ['INBOX', 'Label_1', 'UNREAD'], unread: true };
  const words = mail.mailRowWords(row, now, [{ id: 'Label_1', name: 'Billing', kind: 'label' }, { id: 'INBOX', name: 'INBOX', kind: 'folder' }]);
  assert.equal(words.who, 'Hollis Brandt, Ines');
  assert.equal(words.count, ' (3)');
  assert.equal(words.subject, '(no subject)');
  assert.deepEqual(words.labels, ['Billing']);
  assert.equal(words.draft, false);
  assert.equal(words.initial, 'H');
  const draft = mail.mailRowWords({ ...row, count: 1, labels: ['DRAFT'], unread: false }, now);
  assert.equal(draft.who, 'Draft');
  assert.equal(draft.count, '');
  assert.equal(draft.draft, true);
  assert.equal(draft.initial, 'D');
  assert.deepEqual(draft.labels, []);
  assert.equal(words.unread, true);
  assert.match(String(words.when), /09|9/);
  assert.equal(mail.mailWhen(null, now), '');
  assert.equal(mail.mailWhen('not a time', now), '');
  assert.ok(mail.mailWhen(new Date(2025, 0, 2).toISOString(), now).includes('2025'));
});

test('the locked frame: its two pages are the ones the page rules name, its sandbox has no same origin, and only its own reports are read', async () => {
  const headers = (await readFile(path.join(publicFolder, '_headers'), 'utf8')).replaceAll('\r\n', '\n');
  assert.ok(headers.includes(`\n${mail.FRAME_PAGES.off}\n  ! Content-Security-Policy\n`));
  assert.ok(headers.includes(`\n${mail.FRAME_PAGES.on}\n  ! Content-Security-Policy\n`));
  assert.equal(mail.FRAME_SANDBOX, 'allow-scripts allow-popups allow-popups-to-escape-sandbox');
  assert.equal(mail.FRAME_SANDBOX.includes('allow-same-origin'), false);
  for (const name of ['mail-frame.html', 'mail-frame-pictures.html']) {
    const page = await readFile(path.join(publicFolder, name), 'utf8');
    assert.deepEqual(Array.from(page.matchAll(/<script\b[^>]*>/g), ([tag]) => tag), ['<script defer src="/mail-frame.js">']);
  }
  const nonce = '0f8e1c2a-4b5d-4c6e-8f70-1a2b3c4d5e6f';
  assert.deepEqual(mail.frameReport({ from: 'diligent-mail-frame', nonce, kind: 'ready' }), { kind: 'ready', nonce });
  assert.deepEqual(mail.frameReport({ from: 'diligent-mail-frame', nonce, kind: 'escape', key: 'discarded' }), { kind: 'escape', nonce });
  assert.deepEqual(mail.frameReport({ from: 'diligent-mail-frame', nonce, kind: 'shown', height: 300.5, pictures: 2, blocked: 'many' }), { kind: 'shown', nonce, height: 0, pictures: 2, blocked: 0 });
  assert.deepEqual(mail.frameReport({ from: 'diligent-mail-frame', nonce, kind: 'shown', height: 99_999, pictures: 1, blocked: 3 }), { kind: 'shown', nonce, height: 20_000, pictures: 1, blocked: 3 });
  // Without the frame's one-time value, nothing is read.
  for (const other of [null, 'pretend-script-ran', { from: 'elsewhere', nonce, kind: 'ready' }, { from: 'diligent-mail-frame', nonce, kind: 'navigate' }, { from: 'diligent-mail-frame', kind: 'ready' }, { from: 'diligent-mail-frame', nonce: 'guess', kind: 'ready' }]) {
    assert.equal(mail.frameReport(other), null);
  }
  // The frame's own script takes out what could run, load or move anything.
  const frame = await readFile(path.join(publicFolder, 'mail-frame.js'), 'utf8');
  for (const tag of ['script', 'iframe', 'object', 'embed', 'form', 'base', 'link', 'meta']) {
    assert.ok(frame.includes(`'${tag}'`), tag);
  }
});

// A parsed document as far as the frame's cleaner reads it: elements with a
// name, a namespace and attributes, each attribute with its name, its local
// name, its namespace and its value.
const XHTML = 'http://www.w3.org/1999/xhtml';
const SVG = 'http://www.w3.org/2000/svg';
const MATHML = 'http://www.w3.org/1998/Math/MathML';
const XLINK = 'http://www.w3.org/1999/xlink';
type Attr = { name: string; localName: string; namespaceURI: string | null; value: string };
class Node_ {
  parent: Node_ | null = null;
  attributes: Attr[];
  children: Node_[] = [];
  readonly localName: string;
  readonly namespaceURI: string;
  constructor(localName: string, namespaceURI: string, attributes: Record<string, string> = {}, children: Node_[] = []) {
    this.localName = localName;
    this.namespaceURI = namespaceURI;
    this.attributes = Object.entries(attributes).map(([name, value]) => ({ name, localName: name.includes(':') ? name.split(':')[1]! : name, namespaceURI: name.startsWith('xlink:') ? XLINK : null, value }));
    for (const child of children) {
      child.parent = this;
      this.children.push(child);
    }
  }
  get tagName(): string {
    return this.namespaceURI === XHTML ? this.localName.toUpperCase() : this.localName;
  }
  getAttribute(name: string): string | null {
    return this.attributes.find((one) => one.name === name)?.value ?? null;
  }
  setAttribute(name: string, value: string): void {
    const found = this.attributes.find((one) => one.name === name);
    if (found !== undefined) {
      found.value = value;
    } else {
      this.attributes.push({ name, localName: name, namespaceURI: null, value });
    }
  }
  removeAttributeNode(attribute: Attr): void {
    this.attributes = this.attributes.filter((one) => one !== attribute);
  }
  remove(): void {
    if (this.parent !== null) {
      this.parent.children = this.parent.children.filter((one) => one !== this);
      this.parent = null;
    }
  }
  all(): Node_[] {
    return this.children.flatMap((child) => [child, ...child.all()]);
  }
}

test("the frame's cleaner: a link stays only on an HTML link to the web or mail, opening a new tab with no opener and no referrer; an SVG or MathML anchor, any xlink:href and an animation that could set one lose it", async () => {
  const source = await readFile(path.join(publicFolder, 'mail-frame.js'), 'utf8');
  const posted: unknown[] = [];
  const context = vm.createContext({
    window: { location: { hash: '#0f8e1c2a-4b5d-4c6e-8f70-1a2b3c4d5e6f' }, addEventListener() {}, parent: { postMessage: (message: unknown) => posted.push(message) } },
    document: { addEventListener() {} },
  });
  vm.runInContext(source, context);
  // The frame says it is ready with the value from its own address.
  assert.deepEqual(JSON.parse(JSON.stringify(posted)), [{ from: 'diligent-mail-frame', nonce: '0f8e1c2a-4b5d-4c6e-8f70-1a2b3c4d5e6f', kind: 'ready' }]);
  const web = new Node_('a', XHTML, { href: ' https://example.com/order ', target: '_top', ping: 'https://example.com/p' });
  const mailto = new Node_('a', XHTML, { href: 'MAILTO:yard@example.com' });
  const inside = new Node_('a', XHTML, { href: '#part' });
  const script = new Node_('a', XHTML, { href: 'javascript:top.location="https://example.com"' });
  const svgLink = new Node_('a', SVG, { href: 'https://example.com/svg' });
  const svgOld = new Node_('a', SVG, { 'xlink:href': 'https://example.com/xlink' });
  const svgUpper = new Node_('a', SVG, { HREF: 'https://example.com/upper' });
  const image = new Node_('image', SVG, { href: 'https://example.com/picture.png' });
  const animate = new Node_('animate', SVG, { attributeName: 'href', to: 'https://example.com/later' });
  const set = new Node_('set', SVG, { attributeName: 'href', to: 'https://example.com/later' });
  const svg = new Node_('svg', SVG, {}, [new Node_('a', SVG, {}, [animate, set]), svgLink, svgOld, svgUpper, image]);
  const mathLink = new Node_('a', MATHML, { href: 'https://example.com/math' });
  const mrow = new Node_('mrow', MATHML, { href: 'https://example.com/mrow' });
  const math = new Node_('math', MATHML, {}, [mathLink, mrow]);
  const area = new Node_('area', XHTML, { href: 'https://example.com/area' });
  const div = new Node_('div', XHTML, { 'xlink:href': 'https://example.com/div', onclick: 'x()' });
  const body = new Node_('body', XHTML, {}, [web, mailto, inside, script, svg, math, area, div]);
  (context as unknown as { cleanMail(doc: unknown): void }).cleanMail({ querySelectorAll: (selector: string) => (assert.equal(selector, '*'), body.all()) });
  const names = (node: Node_) => node.attributes.map((one) => one.name).sort();
  // An HTML link to the web or to mail: a new tab, no opener, no referrer, nothing else.
  for (const link of [web, area]) {
    assert.deepEqual(names(link), ['href', 'referrerpolicy', 'rel', 'target']);
    assert.equal(link.getAttribute('target'), '_blank');
    assert.equal(link.getAttribute('rel'), 'noopener noreferrer');
    assert.equal(link.getAttribute('referrerpolicy'), 'no-referrer');
  }
  assert.equal(mailto.getAttribute('target'), '_blank');
  assert.deepEqual(names(inside), ['href'], 'a place in the mail stays');
  assert.deepEqual(names(script), [], 'a link that runs a script goes');
  // Every other link, in any namespace and any case, goes.
  for (const node of [svgLink, svgOld, svgUpper, image, mathLink, mrow, div]) {
    assert.equal(node.attributes.some((one) => /href$/i.test(one.name)), false, `${node.namespaceURI} ${node.localName}`);
  }
  assert.equal(div.getAttribute('onclick'), null);
  // An animation that could set a link after the cleaning is taken out whole.
  assert.equal(body.all().includes(animate) || body.all().includes(set), false);
});


test('fix round two: a join never puts back a body a day old, a gone message stays gone, a mailbox with no change number drops its conversations, and a store marked for deletion refuses every cache', async () => {
  const t0 = Date.UTC(2026, 10, 30, 9);
  const first = mail.stampThread({ thread: 't1', subject: 'Steps', messages: [{ id: 'm1', read: 'read', text: 'old' }, { id: 'm2', read: 'read', text: 'kept' }] }, t0);
  const later = t0 + 25 * HOUR;
  const joined = mail.joinThread(first, { thread: 't1', subject: 'Steps', messages: [{ id: 'm1', read: 'not_asked' }, { id: 'm2', read: 'gone' }] }, later);
  assert.equal(joined.messages[0]!.text, undefined, 'a body a day old is not put back');
  assert.equal(joined.messages[1]!.read, 'gone', 'gone stays gone');
  assert.equal(joined.messages[1]!.text, undefined);
  // Gone an hour after it was read whole: still gone, not its body of an hour ago.
  const soon = mail.joinThread(first, { thread: 't1', subject: 'Steps', messages: [{ id: 'm1', read: 'not_asked' }, { id: 'm2', read: 'gone' }] }, t0 + HOUR);
  assert.equal(soon.messages[0]!.text, 'old', 'a body an hour old is kept');
  assert.equal(soon.messages[1]!.read, 'gone');
  assert.equal(soon.messages[1]!.text, undefined, 'a gone message is never given its older body');
  // A mailbox whose number is not kept: its conversations go.
  const cache = mail.mailCache(mail.memoryBackend());
  await cache.put('thread', 'a1', 't1', { thread: 't1' });
  const marked = await mail.followChanges(cache, 'a1', async () => ({ result: 'start', history_id: '50' }));
  assert.equal(marked!.changed, 'all');
  assert.equal(await cache.get('thread', 'a1', 't1'), null);
  // Two pages' caches of one sign-in; one wipes and the delete fails: the other reads and writes nothing more.
  const idb = standInIndexedDB();
  const a = mail.mailCache(mail.indexedBackend(idb, 'signin-a')!);
  const b = mail.mailCache(mail.indexedBackend(idb, 'signin-a')!);
  await a.claim();
  await b.claim();
  await b.put('row', 'a1', 't1', { history_id: '1' });
  idb.deleting = 'error';
  assert.equal(await a.wipe(), false);
  assert.equal(await b.get('row', 'a1', 't1'), null, 'nothing read from a store marked for deletion');
  assert.equal(b.keeps, false);
  await b.put('row', 'a1', 't2', { history_id: '2' });
  assert.equal(((idb.databases.get('diligent-mail')!.get('row\u0000a1\u0000t2')) ?? null), null, 'nothing written to it');
});
