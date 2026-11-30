// The Mail tab's own logic, apart from drawing: what this device keeps and for
// how long, how fast Gmail is asked, what is read ahead, and what the locked
// frame may say back. `mail-page.test.ts` runs the screen itself.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { standInIndexedDB } from './helpers/stand-in-indexeddb.ts';

const publicFolder = path.join(import.meta.dirname, '..', 'public');

type Record_ = { id: string; kind: string; account: string; key: string; read_at: number; used_at: number; size: number; data: unknown };
type Backend = { kind: string; get(id: string): Promise<Record_ | null>; put(record: Record_): Promise<void>; putAll(records: Record_[]): Promise<void>; getMany(ids: string[]): Promise<(Record_ | null)[]>; remove(ids: string[]): Promise<void>; all(): Promise<Record_[]>; wipe(): Promise<void> };
type Cache = {
  keeps: boolean;
  get(kind: string, account: string, key: string): Promise<{ data: any; read_at: number } | null>;
  put(kind: string, account: string, key: string, data: unknown, read_at?: number): Promise<void>;
  putMany(kind: string, account: string, entries: [string, unknown][]): Promise<void>;
  getMany(kind: string, account: string, keys: string[]): Promise<Map<string, { data: any; read_at: number }>>;
  remove(kind: string, account: string, key: string): Promise<void>;
  expire(): Promise<number>;
  wipeAccount(account: string): Promise<void>;
  wipe(): Promise<void>;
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
  memoryBackend(): Backend;
  indexedBackend(idb: unknown): Backend | null;
  deviceBackend(win: unknown): Backend;
  wipeDevice(win: unknown): Promise<void>;
  mailCache(backend: Backend | null, now?: () => number): Cache;
  pacer(now?: () => number, limit?: number): { spend(cost: number): void; hold(seconds: number | null): void; waitFor(cost: number): number };
  mailCost(operation: string, answer: unknown): number;
  placeList(answer: unknown): { key: string; name: string; kind: string; count: string; about: boolean }[];
  placeInput(key: string): Record<string, string>;
  isPlaceKey(key: unknown): boolean;
  placeName(key: string, labels: unknown): string;
  warmOrder(current: string, labels: unknown): string[];
  bodiesAhead(rows: { thread: string; unread: boolean; at: string | null }[], opened: string[]): string[];
  placeIsStale(place: { data: { mark: string }; read_at: number } | null, mark: string, now: number): boolean;
  mailRowWords(row: unknown, now: Date, labels: unknown, matters: Map<string, unknown>): Record<string, unknown>;
  mailWhen(at: unknown, now: Date): string;
  frameReport(data: unknown): unknown;
};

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

test('the bounds: at most 3,000 rows, 100 places and 60 conversations, and 15 MB of conversations, the least recently kept going first', async () => {
  let now = 0;
  const backend = mail.memoryBackend();
  const cache = mail.mailCache(backend, () => now);
  assert.deepEqual(mail.MAIL_BOUNDS, { place: 100, row: 3_000, thread: 60, threadBytes: 15_000_000 });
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
});

test('a mailbox disconnected loses what this device kept of it; signing out wipes every record and the store itself', async () => {
  const idb = standInIndexedDB();
  const backend = mail.indexedBackend(idb)!;
  assert.equal(backend.kind, 'indexeddb');
  assert.equal(mail.MAIL_DB, 'diligent-mail');
  const cache = mail.mailCache(backend);
  await cache.put('row', 'a1', 't1', { history_id: '1' });
  await cache.put('row', 'a2', 't2', { history_id: '2' });
  // What is kept is exactly the record: its kind, mailbox, key, times, size and data.
  const kept = [...idb.databases.get('diligent-mail')!.values()] as Record_[];
  assert.deepEqual(Object.keys(kept[0]!).sort(), ['account', 'data', 'id', 'key', 'kind', 'read_at', 'size', 'used_at']);
  // Many read in one go: only those held and not too old.
  assert.deepEqual([...(await cache.getMany('row', 'a1', ['t1', 'nope'])).keys()], ['t1']);
  await cache.wipeAccount('a1');
  assert.equal(await cache.get('row', 'a1', 't1'), null);
  assert.notEqual(await cache.get('row', 'a2', 't2'), null);
  await cache.wipe();
  assert.deepEqual(idb.deleted, ['diligent-mail']);
  assert.equal(idb.databases.has('diligent-mail'), false);
  // A store an earlier page kept is deleted too, with no cache open.
  await mail.mailCache(mail.indexedBackend(idb)!).put('row', 'a1', 't9', {});
  await mail.wipeDevice({ indexedDB: idb });
  assert.deepEqual(idb.deleted, ['diligent-mail', 'diligent-mail']);
  // A browser with no IndexedDB keeps mail in memory only, and wiping it does nothing more.
  assert.equal(mail.deviceBackend({}).kind, 'memory');
  await mail.wipeDevice({});
});

test('a store that fails keeps nothing, and the cache says so', async () => {
  const broken = { kind: 'broken', get: () => Promise.reject(new Error('no')), put: () => Promise.reject(new Error('no')), remove: () => Promise.reject(new Error('no')), all: () => Promise.reject(new Error('no')), wipe: () => Promise.reject(new Error('no')) };
  const cache = mail.mailCache(broken as unknown as Backend);
  assert.equal(cache.keeps, true);
  assert.equal(await cache.get('row', 'a1', 't1'), null);
  assert.equal(cache.keeps, false);
  await cache.put('row', 'a1', 't1', {});
  await cache.wipe();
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

test("a row's words: who, with how many messages, the subject, the snippet, when, the person's labels by name, unread, and the matter it belongs to", () => {
  const now = new Date(2026, 10, 30, 15, 0);
  const row = { thread: 't1', history_id: '5', from: ['Hollis Brandt', 'Ines'], subject: '', snippet: 'The steps', at: new Date(2026, 10, 30, 9, 5).toISOString(), count: 3, labels: ['INBOX', 'Label_1', 'UNREAD'], unread: true };
  const words = mail.mailRowWords(row, now, [{ id: 'Label_1', name: 'Billing', kind: 'label' }, { id: 'INBOX', name: 'INBOX', kind: 'folder' }], new Map([['t1', { thread: 't1', matter: 'm1', title: 'Porch steps' }]]));
  assert.equal(words.who, 'Hollis Brandt, Ines (3)');
  assert.equal(words.subject, '(no subject)');
  assert.deepEqual(words.labels, ['Billing']);
  assert.deepEqual(words.matter, { id: 'm1', title: 'Porch steps' });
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
  assert.deepEqual(mail.frameReport({ from: 'diligent-mail-frame', kind: 'ready' }), { kind: 'ready' });
  assert.deepEqual(mail.frameReport({ from: 'diligent-mail-frame', kind: 'shown', height: 300.5, pictures: 2, blocked: 'many' }), { kind: 'shown', height: 0, pictures: 2, blocked: 0 });
  assert.deepEqual(mail.frameReport({ from: 'diligent-mail-frame', kind: 'shown', height: 99_999, pictures: 1, blocked: 3 }), { kind: 'shown', height: 20_000, pictures: 1, blocked: 3 });
  for (const other of [null, 'pretend-script-ran', { from: 'elsewhere', kind: 'ready' }, { from: 'diligent-mail-frame', kind: 'navigate' }]) {
    assert.equal(mail.frameReport(other), null);
  }
  // The frame's own script takes out what could run, load or move anything.
  const frame = await readFile(path.join(publicFolder, 'mail-frame.js'), 'utf8');
  for (const tag of ['script', 'iframe', 'object', 'embed', 'form', 'base', 'link', 'meta']) {
    assert.ok(frame.includes(`'${tag}'`), tag);
  }
});
