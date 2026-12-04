// Reading one attachment: the real Google client, through a mailbox opened
// the way every part opens one, against the pretend Gmail, which holds only
// made-up mail and made-up file bytes. Nothing reaches Google.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import type { Caller } from '../../../contracts/who.ts';
import { openAccess } from '../../access/src/access.ts';
import { RETURN_PATH } from '../../host/src/addresses.ts';
import { PART_TABLES, partsWork } from '../../host/src/parts.ts';
import { madeUp, startInstall } from '../../host/test/helpers/local-install.ts';
import type { Install } from '../../host/test/helpers/local-install.ts';
import { openDoor } from '../../operations/src/door.ts';
import { noReaderYet } from '../../sources/src/sources.ts';
import { openStore } from '../../store/src/store.ts';
import { readAttachment } from '../src/attachments.ts';
import type { AttachmentRead } from '../src/attachments.ts';
import { openConnections } from '../src/connections.ts';
import type { Mailbox } from '../src/connections.ts';
import { googleSignIn } from '../src/google.ts';
import type { AttachmentCall, Send } from '../src/google.ts';
import { attachmentPartsOf, readingOf } from '../src/mail-words.ts';
import { readKey } from '../src/seal.ts';
import { FILE_MARK, PRETEND_FILE_SIZE, WORDS, pretendAttachmentId, pretendFileBytes, pretendGmail } from './helpers/pretend-gmail.ts';
import type { SeenRequest } from './helpers/pretend-gmail.ts';
import { PRETEND_ACCOUNTS, pretendAllow, pretendGoogle, pretendSetup } from './helpers/pretend-google.ts';

// Written out here rather than taken from the code under test.
const GMAIL = 'https://gmail.googleapis.com/gmail/v1/users/me/';
const TWENTY_FIVE_MB = 26_214_400;

const installs: Install[] = [];
after(async () => {
  await Promise.all(installs.map((install) => install.close()));
});

const YOU: Caller = { kind: 'you', session: 'test' };
const NOBODY: Caller = { kind: 'nobody' };
const HOUR = 3_600_000;

function bytesOf(data: string): Uint8Array {
  const letters = data.replace(/=+$/, '').replaceAll('-', '+').replaceAll('_', '/');
  return Uint8Array.from(atob(letters + '='.repeat((4 - (letters.length % 4)) % 4)), (letter) => letter.charCodeAt(0));
}

function base64url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

// Two connected mailboxes, Work and Home, in one install, opened by the
// connections part itself: the sign-in renewed from the lasting one as for
// every other read. Work holds a quote with a file, a mail with none, and a
// mail whose file Gmail no longer has; Home holds nothing of Work's.
async function twoMailboxes() {
  const install = await startInstall({ pretendGoogle: true });
  installs.push(install);
  const database = await install.database();
  const store = await openStore(database as unknown as D1Database, PART_TABLES);
  const gmail = pretendGmail();
  const google = pretendGoogle({ gmail });
  const connections = openConnections({ store, key: await readKey(install.signInKey!), google, returnTo: `${install.origin}${RETURN_PATH}` });
  const door = openDoor({ store, work: partsWork(store, openAccess({ store, setupCode: madeUp('setup-code') }), noReaderYet, connections) });
  const connect = async (label: string, as: string) => {
    const start = await door.run(YOU, 'account_connect_start', { label, ...pretendSetup(madeUp('secret')) });
    const finish = await door.run(NOBODY, 'account_connect_finish', pretendAllow(String(start.answer.address), { as }));
    assert.equal(finish.answer.result, 'connected');
    return (finish.answer.account as { id: string }).id;
  };
  const work = await connect('Work', PRETEND_ACCOUNTS.work);
  const home = await connect('Home', PRETEND_ACCOUNTS.home);
  const now = Date.now();
  const box = gmail.mailbox(PRETEND_ACCOUNTS.work);
  box.add({ id: 'pw-file-0001', thread: 'pt-file', labels: ['INBOX'], at: now - HOUR, body: 'both', says: 'The quote is attached.' });
  box.add({ id: 'pw-nofile-0001', thread: 'pt-nofile', labels: ['INBOX'], at: now - HOUR, body: 'pictures', says: 'No file here.' });
  gmail.mailbox(PRETEND_ACCOUNTS.home).add({ id: 'ph-other-0001', thread: 'pt-other', labels: ['INBOX'], at: now - HOUR, body: 'plain', says: 'A note from home.' });
  const open = async (account: string): Promise<Mailbox> => {
    const opened = await connections.openMailbox(account);
    assert.equal(opened.kind, 'ready');
    return (opened as Extract<typeof opened, { kind: 'ready' }>).mailbox;
  };
  const of = (account: string) => (request: SeenRequest) => (request.authorization ?? '').startsWith(`Bearer pretend-short.${account}.`);
  async function wholeDatabase(): Promise<string> {
    const tables = (await database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'").all<{ name: string }>()).results;
    const parts: string[] = [];
    for (const { name } of tables) parts.push(JSON.stringify((await database.prepare(`SELECT * FROM "${name}"`).all()).results));
    return parts.join('\n');
  }
  return { gmail, work: await open(work), home: await open(home), ofWork: of(PRETEND_ACCOUNTS.work), ofHome: of(PRETEND_ACCOUNTS.home), wholeDatabase };
}

// A file's letters read to their end, as a caller reads them: the text, or
// 'errored' when the stream errored. Any other result is as it came.
async function settled(read: AttachmentRead): Promise<unknown> {
  if (read.kind !== 'attachment') return read;
  const { letters, ...rest } = read;
  try {
    return { ...rest, letters: await new Response(letters).text() };
  } catch {
    return { ...rest, letters: 'errored' };
  }
}

test('an attachment is read by its part, from the mailbox that holds its message, and from no other', async () => {
  const { gmail, work, home, ofWork, ofHome, wholeDatabase } = await twoMailboxes();

  const read = await readAttachment(work, 'pw-file-0001', '1');
  assert.equal(read.kind, 'attachment');
  const file = read as Extract<typeof read, { kind: 'attachment' }>;
  assert.deepEqual(Object.keys(file).sort(), ['kind', 'length', 'letters', 'name', 'size', 'type']);
  assert.deepEqual({ name: file.name, type: file.type, size: file.size, length: file.length }, { name: `quote-${WORDS.attachment}.pdf`, type: 'application/pdf', size: PRETEND_FILE_SIZE, length: Math.ceil((PRETEND_FILE_SIZE * 4) / 3) });
  const letters = await new Response(file.letters).text();
  assert.equal(letters.length, file.length);
  assert.deepEqual(bytesOf(letters), pretendFileBytes('pw-file-0001'));

  // Exactly two requests: the message's parts, with no data, headers or
  // words asked for, then the one attachment, by the ID that answer gave.
  const asked = gmail.calls.filter(ofWork).map((request) => new URL(request.url));
  assert.equal(asked.length, 2);
  assert.equal(asked[0]!.origin + asked[0]!.pathname, `${GMAIL}messages/pw-file-0001`);
  assert.equal(asked[0]!.searchParams.get('format'), 'full');
  const fields = asked[0]!.searchParams.get('fields')!;
  assert.ok(fields.startsWith('id,payload(partId,filename,mimeType,body(attachmentId,size),parts('), fields);
  assert.ok(!/data|headers|snippet|raw/.test(fields), fields);
  // Gmail's ID is opaque, with dots, a slash and marks of its own: it goes
  // back as one escaped part of the path, exactly as Gmail gave it. Only the
  // data is asked for, on one line.
  assert.equal(pretendAttachmentId('pw-file-0001'), 'ANGjdJ.pretend/pw-file-0001.v1+=~');
  assert.equal(asked[1]!.href, `${GMAIL}messages/pw-file-0001/attachments/ANGjdJ.pretend%2Fpw-file-0001.v1%2B%3D~?fields=data&prettyPrint=false`);

  // The same name, type and size the Mail tab already shows for it, and the
  // part it is downloaded by.
  const shown = await work.ask({ call: 'body', id: 'pw-file-0001' });
  assert.equal(shown.kind, 'reading');
  assert.deepEqual((shown as Extract<typeof shown, { kind: 'reading' }>).reading.attachments, [{ name: file.name, type: file.type, size: file.size, part: '1' }]);

  // Home does not hold Work's message: gone, and nothing asked for a file.
  assert.deepEqual(await readAttachment(home, 'pw-file-0001', '1'), { kind: 'gone' });
  const homeAsked = gmail.calls.filter(ofHome).map((request) => new URL(request.url).pathname);
  assert.deepEqual(homeAsked, ['/gmail/v1/users/me/messages/pw-file-0001']);

  // A part that is not a file, or not there, is gone, and no file is asked for.
  const before = gmail.calls.length;
  // A part ID is only compared with Gmail's own, so any text a caller names
  // within the bound is looked for, and one that names no file is gone.
  for (const part of ['0', '0.0', '0.1', '', '7', '1.1', 'a', '1.', '../1', 'ANGjdJ.pretend/pw-file-0001.v1+=~']) {
    assert.deepEqual(await readAttachment(work, 'pw-file-0001', part), { kind: 'gone' }, `part ${JSON.stringify(part)}`);
  }
  assert.deepEqual(await readAttachment(work, 'pw-nofile-0001', '1'), { kind: 'gone' });
  assert.deepEqual(await readAttachment(work, 'pw-missing-0001', '1'), { kind: 'gone' });
  assert.ok(gmail.calls.slice(before).every((request) => !new URL(request.url).pathname.includes('/attachments/')));

  // An ID not of its form is refused before anything is sent.
  const sent = gmail.calls.length;
  for (const [message, part] of [['pw/file', '1'], ['', '1'], ['pw.file', '1'], ['x'.repeat(201), '1'], ['pw-file-0001', 'x'.repeat(201)]] as const) {
    assert.deepEqual(await readAttachment(work, message, part), { kind: 'invalid' });
  }
  assert.equal(gmail.calls.length, sent);

  // Nothing of the file, and no sign-in or Gmail ID, is kept or handed back.
  const kept = await wholeDatabase();
  assert.ok(!kept.includes(FILE_MARK) && !kept.includes(letters.slice(0, 64)));
  const handed = JSON.stringify({ ...file, letters: null });
  assert.ok(!handed.includes('pretend-short') && !handed.includes('ANGjdJ'));
});

// A mailbox whose requests go through the real client to a way of sending
// that answers as the test says, by the request's path.
function mailboxAnswering(answer: (url: URL) => Response, waitMs = 60_000): { mailbox: { ask(request: AttachmentCall): ReturnType<Mailbox['ask']> }; urls: URL[] } {
  const urls: URL[] = [];
  const send: Send = async (request) => {
    urls.push(new URL(request.url));
    return answer(new URL(request.url));
  };
  const google = googleSignIn(send, waitMs);
  return { mailbox: { ask: (request) => google.mail('short-one', request) }, urls };
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

function partsAnswer(file: Record<string, unknown>, extra: Record<string, unknown>[] = []): Response {
  return json(200, { id: 'm1', payload: { partId: '', mimeType: 'multipart/mixed', filename: '', body: { size: 0 }, parts: [
    { partId: '0', mimeType: 'text/plain', filename: '', body: { size: 5 } },
    { partId: '1', mimeType: 'application/pdf', filename: 'site-plan.pdf', ...file },
    ...extra,
  ] } });
}

const SIX = new TextEncoder().encode('sixsix');
const SIX_LETTERS = base64url(SIX);

// An answer of these bytes, one chunk of `size` bytes at a time.
function inChunks(text: string, size: number, cancelled?: () => void): Response {
  const bytes = new TextEncoder().encode(text);
  let at = 0;
  return new Response(new ReadableStream({
    pull(stream) {
      if (at >= bytes.length) {
        stream.close();
        return;
      }
      stream.enqueue(bytes.slice(at, at + size));
      at += size;
    },
    cancel: () => cancelled?.(),
  }), { status: 200, headers: { 'content-type': 'application/json; charset=UTF-8' } });
}

const FILE = { kind: 'attachment', name: 'site-plan.pdf', type: 'application/pdf', size: 6, length: 8 };

test("Gmail's refusals of an attachment read as they do for a message, and its whole answer must read as Gmail describes one", async () => {
  const cases: [string, () => Response, unknown, number?][] = [
    ['404', () => json(404, { error: { code: 404, errors: [{ reason: 'notFound' }] } }), { kind: 'gone' }],
    ['400', () => json(400, { error: { code: 400, errors: [{ reason: 'invalidArgument' }] } }), { kind: 'gone' }],
    ['429', () => json(429, { error: { code: 429 } }, { 'retry-after': '7' }), { kind: 'rate_limited', wait_seconds: 7 }],
    ['403 policy', () => json(403, { error: { code: 403, errors: [{ reason: 'domainPolicy' }] } }), { kind: 'domain_policy' }],
    ['500', () => json(500, {}), { kind: 'not_reachable' }],
    ['redirect', () => new Response(null, { status: 302, headers: { location: 'https://elsewhere.example/' } }), { kind: 'refused_address' }],
    // MessagePartBody's data, whole and well formed, in any chunks.
    ['on one line', () => json(200, { data: SIX_LETTERS }), { ...FILE, letters: SIX_LETTERS }],
    ['laid out', () => inChunks(`{\n  "data": "${SIX_LETTERS}"\n}\n`, 4096), { ...FILE, letters: SIX_LETTERS }],
    ['a byte at a time', () => inChunks(`{"data":"${SIX_LETTERS}"}`, 1), { ...FILE, letters: SIX_LETTERS }],
    ['padded', () => inChunks('{"data":"c2l4c2k="}', 3), { ...FILE, size: 5, length: 7, letters: 'c2l4c2k' }, 5],
    // Not as Gmail describes it: the stream errors and never closes.
    ['fewer letters than the part', () => json(200, { data: base64url(SIX.slice(0, 3)) }), { ...FILE, letters: 'errored' }],
    ['more letters than the part', () => json(200, { data: base64url(new Uint8Array(9)) }), { ...FILE, letters: 'errored' }],
    ['data missing', () => json(200, {}), { ...FILE, letters: 'errored' }],
    ['data null', () => json(200, { data: null }), { ...FILE, letters: 'errored' }],
    ['data a number', () => json(200, { data: 6 }), { ...FILE, letters: 'errored' }],
    ['another field after', () => json(200, { data: SIX_LETTERS, size: 6 }), { ...FILE, letters: 'errored' }],
    ['another field before', () => json(200, { size: 6, data: SIX_LETTERS }), { ...FILE, letters: 'errored' }],
    ['an escape', () => inChunks('{"data":"c2l4c2l\\u0034"}', 64), { ...FILE, letters: 'errored' }],
    ['not base64url', () => inChunks('{"data":"c2l4c2+/"}', 64), { ...FILE, letters: 'errored' }],
    ['padding inside', () => inChunks('{"data":"c2l4=2l4"}', 64), { ...FILE, letters: 'errored' }],
    ['wrong padding', () => inChunks('{"data":"c2l4c2l4=="}', 64), { ...FILE, letters: 'errored' }],
    ['cut short', () => inChunks(`{"data":"${SIX_LETTERS}`, 64), { ...FILE, letters: 'errored' }],
    ['more after the end', () => inChunks(`{"data":"${SIX_LETTERS}"}{}`, 64), { ...FILE, letters: 'errored' }],
    ['not ASCII', () => inChunks('{"data":"c2l4c2é4"}', 64), { ...FILE, letters: 'errored' }],
  ];
  for (const [name, reply, expected, size = 6] of cases) {
    const { mailbox, urls } = mailboxAnswering((url) => (url.pathname.includes('/attachments/') ? reply() : partsAnswer({ body: { attachmentId: 'file.token_1', size } })));
    assert.deepEqual(await settled(await readAttachment(mailbox, 'm1', '1')), expected, name);
    assert.equal(urls.length, 2, name);
    assert.equal(urls[1]!.pathname, '/gmail/v1/users/me/messages/m1/attachments/file.token_1');
  }
});

test('a file over 25 MB is not asked for, and an answer longer than its file is let go as soon as it is', async () => {
  const big = mailboxAnswering(() => partsAnswer({ body: { attachmentId: 'big', size: TWENTY_FIVE_MB + 1 } }));
  assert.deepEqual(await readAttachment(big.mailbox, 'm1', '1'), { kind: 'too_large' });
  assert.equal(big.urls.length, 1);
  // With no size, there is no bound to read to: no file is asked for.
  const sizeless = mailboxAnswering(() => partsAnswer({ body: { attachmentId: 'sizeless' } }));
  assert.deepEqual(await readAttachment(sizeless.mailbox, 'm1', '1'), { kind: 'not_reachable' });
  assert.equal(sizeless.urls.length, 1);

  // The part says 6 bytes; Gmail keeps sending letters. The stream errors
  // within the first chunk past the file, and Gmail's answer is let go.
  let given = 0;
  let cancelled = false;
  const endless = mailboxAnswering((url) => url.pathname.includes('/attachments/')
    ? new Response(new ReadableStream({
      start(stream) {
        stream.enqueue(new TextEncoder().encode('{"data":"'));
      },
      pull(stream) {
        given += 65_536;
        stream.enqueue(new Uint8Array(65_536).fill(65));
      },
      cancel() {
        cancelled = true;
      },
    }), { status: 200 })
    : partsAnswer({ body: { attachmentId: 'endless', size: 6 } }));
  assert.deepEqual(await settled(await readAttachment(endless.mailbox, 'm1', '1')), { ...FILE, letters: 'errored' });
  assert.ok(given <= 4 * 65_536, `${given}`);
  assert.ok(cancelled);
});

test("Gmail's answer is read only as fast as the file is, and a wait or a reader that stops lets it go", async () => {
  // Nothing more comes inside the wait: the stream errors and the answer is let go.
  let stalledCancelled = false;
  const stalled = mailboxAnswering((url) => url.pathname.includes('/attachments/')
    ? new Response(new ReadableStream({
      start(stream) {
        stream.enqueue(new TextEncoder().encode('{"data":"c2l4'));
      },
      pull: () => new Promise<void>(() => {}),
      cancel() {
        stalledCancelled = true;
      },
    }), { status: 200 })
    : partsAnswer({ body: { attachmentId: 'slow', size: 6 } }), 200);
  const started = Date.now();
  assert.deepEqual(await settled(await readAttachment(stalled.mailbox, 'm1', '1')), { ...FILE, letters: 'errored' });
  assert.ok(Date.now() - started < 5_000);
  assert.ok(stalledCancelled);

  // A reader that takes one chunk and cancels: Gmail's answer is let go, and
  // no more of it is read than the reader asked for.
  let pulled = 0;
  let readerCancelled = false;
  const big = 30_000;
  const lettersOfBig = base64url(new Uint8Array(big).fill(7));
  const body = new TextEncoder().encode(`{"data":"${lettersOfBig}"}`);
  const cancelling = mailboxAnswering((url) => url.pathname.includes('/attachments/')
    ? new Response(new ReadableStream({
      pull(stream) {
        if (pulled * 1_000 >= body.length) {
          stream.close();
          return;
        }
        stream.enqueue(body.slice(pulled * 1_000, (pulled + 1) * 1_000));
        pulled += 1;
      },
      cancel() {
        readerCancelled = true;
      },
    }, { highWaterMark: 0 }), { status: 200 })
    : partsAnswer({ body: { attachmentId: 'big', size: big } }));
  const read = await readAttachment(cancelling.mailbox, 'm1', '1');
  assert.equal(read.kind, 'attachment');
  const reader = (read as Extract<typeof read, { kind: 'attachment' }>).letters.getReader();
  const first = await reader.read();
  assert.ok(!first.done && first.value.length > 0);
  await reader.cancel();
  assert.ok(readerCancelled);
  assert.ok(pulled <= 3, `${pulled}`);
});

test("a file Gmail put inside its part is read from the parts again, and must still be the same file", async () => {
  const inline = mailboxAnswering((url) => partsAnswer({ body: { size: 6, ...((url.searchParams.get('fields') ?? '').includes('data') ? { data: SIX_LETTERS } : {}) } }));
  assert.deepEqual(await settled(await readAttachment(inline.mailbox, 'm1', '1')), { ...FILE, letters: SIX_LETTERS });
  assert.equal(inline.urls.length, 2);
  assert.ok(inline.urls.every((url) => !url.pathname.includes('/attachments/')));
  assert.ok(!inline.urls[0]!.searchParams.get('fields')!.includes('data'));
  assert.ok(inline.urls[1]!.searchParams.get('fields')!.includes('body(attachmentId,size,data)'));

  // Changed between the two reads: another size, or no data.
  const changed = mailboxAnswering((url) => partsAnswer({ body: { size: 6, ...((url.searchParams.get('fields') ?? '').includes('data') ? { data: base64url(SIX.slice(0, 3)) } : {}) } }));
  assert.deepEqual(await readAttachment(changed.mailbox, 'm1', '1'), { kind: 'not_reachable' });
  const empty = mailboxAnswering(() => partsAnswer({ body: { size: 6 } }));
  assert.deepEqual(await readAttachment(empty.mailbox, 'm1', '1'), { kind: 'not_reachable' });

  // Two parts with one ID: not a message as Gmail describes one.
  const twice = mailboxAnswering(() => partsAnswer({ body: { attachmentId: 'a', size: 6 } }, [{ partId: '1', mimeType: 'image/png', filename: 'b.png', body: { attachmentId: 'b', size: 6 } }]));
  assert.deepEqual(await readAttachment(twice.mailbox, 'm1', '1'), { kind: 'not_reachable' });
  assert.equal(twice.urls.length, 1);
});

test('the parts walked for attachments are the ones the Mail tab names, in the same order', () => {
  const file = (partId: string, name: string, extra: Record<string, unknown> = {}) => ({ partId, mimeType: 'Application/PDF', filename: name, body: { attachmentId: `id-${partId}`, size: 10 }, ...extra });
  const payload = { partId: '', mimeType: 'multipart/mixed', filename: '', parts: [
    { partId: '0', mimeType: 'multipart/alternative', filename: '', parts: [{ partId: '0.0', mimeType: 'text/plain', filename: '', body: { data: 'aGk' } }] },
    file('1', 'first.pdf', { parts: [file('1.0', 'inside-a-file.pdf')] }),
    { partId: '2', mimeType: 'image/png', filename: '', body: { attachmentId: 'inline-picture', size: 3 } },
    { partId: '3', mimeType: 'multipart/mixed', filename: '', parts: [file('3.0', 'second.pdf'), file('3.1', 'x'.repeat(300))] },
    file('4', 'long-id.pdf', { body: { attachmentId: 'x'.repeat(4_097), size: 1 } }),
    file('nine', 'named-part.pdf'),
    file('p'.repeat(201), 'long-part.pdf'),
    file('5', 'empty-id.pdf', { body: { attachmentId: '', size: 1 } }),
  ] };
  const found = attachmentPartsOf(payload);
  assert.deepEqual(found.map(({ name, type, size }) => ({ name, type, size })), readingOf(payload).attachments);
  // Gmail's IDs are kept as given, dots and all; only one over its bound, or
  // an empty attachment ID, is not there.
  assert.deepEqual(found.map(({ part, attachment }) => [part, attachment]), [['1', 'id-1'], ['3.0', 'id-3.0'], ['3.1', 'id-3.1'], ['4', null], ['nine', 'id-nine'], [null, `id-${'p'.repeat(201)}`], ['5', null]]);
});

test("an attachment ID Gmail gives is sent back as one escaped part of the path, and one that cannot be is never sent", async () => {
  for (const [id, segment] of [['ANGjdJ.v1', 'ANGjdJ.v1'], ['a/b?c#d', 'a%2Fb%3Fc%23d'], ['%2e%2e', '%252e%252e'], ['x'.repeat(4_096), 'x'.repeat(4_096)]] as const) {
    const { mailbox, urls } = mailboxAnswering((url) => (url.pathname.includes('/attachments/') ? json(200, { data: SIX_LETTERS }) : partsAnswer({ body: { attachmentId: id, size: 6 } })));
    assert.deepEqual(await settled(await readAttachment(mailbox, 'm1', '1')), { ...FILE, letters: SIX_LETTERS }, id.slice(0, 20));
    assert.equal(urls[1]!.pathname, `/gmail/v1/users/me/messages/m1/attachments/${segment}`);
  }
  // A dot or two, which an address reads as a step, and half a surrogate
  // pair, which cannot be escaped: the address is refused and nothing is sent.
  for (const id of ['.', '..', 'a\ud800b']) {
    const { mailbox, urls } = mailboxAnswering(() => partsAnswer({ body: { attachmentId: id, size: 6 } }));
    assert.deepEqual(await readAttachment(mailbox, 'm1', '1'), { kind: 'refused_address' }, JSON.stringify(id));
    assert.equal(urls.length, 1);
  }
  // Over the bound, or empty: no ID, so no file asked for; with no data in the
  // part either, the file is not reachable.
  for (const id of ['x'.repeat(4_097), '']) {
    const { mailbox, urls } = mailboxAnswering(() => partsAnswer({ body: { attachmentId: id, size: 6 } }));
    assert.deepEqual(await readAttachment(mailbox, 'm1', '1'), { kind: 'not_reachable' });
    assert.ok(urls.every((url) => !url.pathname.includes('/attachments/')));
  }
});
