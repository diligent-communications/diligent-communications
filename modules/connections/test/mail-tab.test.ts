// The real Gmail client's requests for the Mail tab, and its bundles, with a
// way of sending that the test hands it: it records each request and answers
// it itself, so nothing is sent.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BATCH_ADDRESS, GMAIL_BODY_LIMIT, UNCLEAR, answersInBundle, boundaryOf, gmailAddress, googleSignIn } from '../src/google.ts';
import type { MailCall, Send } from '../src/google.ts';
import { readingOf } from '../src/mail-words.ts';

function recorder(reply: (request: Request, body: string) => Response | Promise<Response>): { send: Send; sent: { request: Request; body: string }[] } {
  const sent: { request: Request; body: string }[] = [];
  return {
    sent,
    send: async (request) => {
      const body = request.method === 'POST' ? await request.text() : '';
      sent.push({ request, body });
      return reply(request, body);
    },
  };
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

function base64url(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64url');
}

function draftJson(headers: unknown[]): string {
  return JSON.stringify({
    id: 'r-1', message: { id: 'version', threadId: 'thread', payload: { mimeType: 'text/plain',
      headers, body: { data: base64url('A draft body') },
    } },
  });
}

test('a full draft can be read with only the presence of Bcc', async () => {
  const read = async (headers: unknown[], bcc?: 'presence') => {
    const bytes = Buffer.from(draftJson(headers));
    // Split names, values and JSON escapes across chunks.
    let offset = 0;
    const stream = new ReadableStream<Uint8Array>({ pull(controller) {
      if (offset === bytes.length) return controller.close();
      const next = Math.min(offset + (offset < 512 ? 1 : 16384), bytes.length);
      controller.enqueue(bytes.subarray(offset, next));
      offset = next;
    } });
    const client = googleSignIn(async () => new Response(stream));
    return client.mail('pretend', { call: 'draft_get', id: 'r-1', format: 'full', bcc });
  };
  const to = { name: 'To', value: 'recipient@example.test' };
  const usual = { name: 'Bcc', value: 'hidden@example.test' };
  const owner = await read([to, usual]);
  assert.equal(owner.kind, 'draft_words');
  assert.equal(owner.words.bcc, usual.value);
  const projected = { ...owner, words: { ...owner.words, bcc: '' } };
  assert.equal(projected.has_bcc, true);
  const long = { value: '"\\é' + 'a'.repeat(GMAIL_BODY_LIMIT) + '@example.test', name: 'bCc' };
  assert.deepEqual(await read([to, long]), { kind: 'too_large' });
  assert.deepEqual(await read([to, long], 'presence'), projected);
  assert.deepEqual(await read([to, usual], 'presence'), projected);
  assert.deepEqual(await read([to, { name: 'BCC', value: long.value }], 'presence'), projected);
  assert.deepEqual(await read([to, { value: '\t\r\n\u00a0', name: 'Bcc' }], 'presence'), { ...projected, has_bcc: false });
  assert.deepEqual(await read([to], 'presence'), { ...projected, has_bcc: false });
  assert.deepEqual(await read([{ name: 'To', value: long.value }, usual], 'presence'), { kind: 'too_large' });
});

test('agent draft reads apply both byte limits and cancel an oversized response', async () => {
  async function atSize(name: string, size: number) {
    const overhead = Buffer.byteLength(draftJson([{ name, value: '' }]));
    const bytes = Buffer.from(draftJson([{ name, value: 'a'.repeat(size - overhead) }]));
    let offset = 0;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (offset === bytes.length) return controller.close();
        const next = Math.min(offset + 16384, bytes.length);
        controller.enqueue(bytes.subarray(offset, next));
        offset = next;
      },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 });
    const client = googleSignIn(async () => new Response(body));
    const answer = await client.mail('pretend', { call: 'draft_get', id: 'r-1', format: 'full', bcc: 'presence' });
    return { answer, cancelled };
  }

  const upstreamLimit = 2 * GMAIL_BODY_LIMIT;
  const upstream = await atSize('Bcc', upstreamLimit);
  assert.equal(upstream.answer.kind, 'draft_words');
  assert.equal(upstream.answer.has_bcc, true);
  assert.equal(upstream.answer.words.bcc, '');
  assert.equal(upstream.cancelled, false);
  assert.deepEqual(await atSize('Bcc', upstreamLimit + 1), { answer: { kind: 'too_large' }, cancelled: true });

  const projected = await atSize('To', GMAIL_BODY_LIMIT);
  assert.equal(projected.answer.kind, 'draft_words');
  assert.equal(projected.cancelled, false);
  assert.deepEqual(await atSize('To', GMAIL_BODY_LIMIT + 1), { answer: { kind: 'too_large' }, cancelled: true });
});

test("each of the Mail tab's requests is on the mailbox's own address, asks only for the fields it reads, and always says whether Spam and Trash are in", () => {
  const page = gmailAddress({ call: 'threads', labels: ['INBOX'], q: 'category:primary', spam_trash: false, page: null, size: 25 })!;
  assert.equal(`${page.origin}${page.pathname}`, 'https://gmail.googleapis.com/gmail/v1/users/me/threads');
  assert.deepEqual(Object.fromEntries(page.searchParams), { labelIds: 'INBOX', q: 'category:primary', includeSpamTrash: 'false', maxResults: '25', fields: 'threads(id,historyId,snippet),nextPageToken,resultSizeEstimate' });
  const spam = gmailAddress({ call: 'threads', labels: ['SPAM'], q: null, spam_trash: true, page: 'abc', size: 1 })!;
  assert.equal(spam.searchParams.get('includeSpamTrash'), 'true');
  assert.equal(spam.searchParams.get('pageToken'), 'abc');
  assert.equal(spam.searchParams.has('q'), false);
  const estimate = gmailAddress({ call: 'estimate', labels: ['INBOX'], q: 'category:updates is:unread' })!;
  assert.deepEqual([estimate.searchParams.get('maxResults'), estimate.searchParams.get('fields'), estimate.searchParams.get('includeSpamTrash')], ['1', 'resultSizeEstimate', 'false']);
  const thread = gmailAddress({ call: 'thread', id: '18f2a' })!;
  assert.equal(thread.pathname, '/gmail/v1/users/me/threads/18f2a');
  assert.deepEqual([thread.searchParams.get('format'), thread.searchParams.getAll('metadataHeaders'), thread.searchParams.get('fields')], ['metadata', ['From', 'Reply-To', 'To', 'Cc', 'Subject', 'Date'], 'id,historyId,messages(id,labelIds,internalDate,snippet,payload/headers)']);
  const body = gmailAddress({ call: 'body', id: '18f2b' })!;
  assert.deepEqual([body.pathname, body.searchParams.get('format'), body.searchParams.get('fields')], ['/gmail/v1/users/me/messages/18f2b', 'full', 'id,labelIds,internalDate,payload']);
  assert.equal(gmailAddress({ call: 'labels' })!.searchParams.get('fields'), 'labels(id,name,type,labelListVisibility)');
  const label = gmailAddress({ call: 'label', id: 'Label_12' })!;
  assert.deepEqual([label.pathname, label.searchParams.get('fields')], ['/gmail/v1/users/me/labels/Label_12', 'id,threadsTotal,threadsUnread']);
  const changes = gmailAddress({ call: 'changes', start: '4001', page: null })!;
  assert.deepEqual([changes.pathname, changes.searchParams.get('startHistoryId'), changes.searchParams.get('maxResults'), changes.searchParams.getAll('historyTypes')], ['/gmail/v1/users/me/history', '4001', '500', ['messageAdded', 'messageDeleted', 'labelAdded', 'labelRemoved']]);
  // Nothing is built from a value not of its form.
  for (const bad of [
    { call: 'thread', id: '../profile' },
    { call: 'body', id: 'a b' },
    { call: 'label', id: 'Label/12' },
    { call: 'changes', start: '12a', page: null },
    { call: 'threads', labels: ['INBOX', 'STARRED', 'UNREAD'], q: null, spam_trash: false, page: null, size: 25 },
    { call: 'threads', labels: ['IN BOX'], q: null, spam_trash: false, page: null, size: 25 },
    { call: 'threads', labels: [], q: 'line\nbreak', spam_trash: false, page: null, size: 25 },
    { call: 'threads', labels: [], q: null, spam_trash: false, page: null, size: 51 },
    { call: 'threads', labels: [], q: null, spam_trash: false, page: 'a page', size: 25 },
  ] as MailCall[]) {
    assert.equal(gmailAddress(bad), null, JSON.stringify(bad));
  }
});

test('a bundle goes to its one fixed address by POST, with one Authorization and the path of each request only, and nothing is followed elsewhere', async () => {
  const { send, sent } = recorder(() => new Response(null, { status: 302, headers: { location: 'https://somewhere.example/' } }));
  const answers = await googleSignIn(send).batch('short-sign-in', [{ call: 'thread', id: 'tA' }, { call: 'label', id: 'INBOX' }]);
  assert.deepEqual(answers, [{ kind: 'refused_address' }, { kind: 'refused_address' }]);
  assert.equal(BATCH_ADDRESS, 'https://gmail.googleapis.com/batch');
  assert.equal(sent.length, 1);
  const { request, body } = sent[0]!;
  assert.deepEqual([request.url, request.method, request.redirect, request.headers.get('authorization')], [BATCH_ADDRESS, 'POST', 'manual', 'Bearer short-sign-in']);
  const boundary = boundaryOf(request.headers.get('content-type')!)!;
  assert.match(boundary, /^diligent-[0-9a-f]{24}$/);
  const lines = body.split('\r\n');
  assert.deepEqual(lines.filter((line) => line.startsWith('GET ')).map((line) => line.split('?')[0]), ['GET /gmail/v1/users/me/threads/tA', 'GET /gmail/v1/users/me/labels/INBOX']);
  assert.deepEqual(lines.filter((line) => line.startsWith('Content-ID')), ['Content-ID: <p0>', 'Content-ID: <p1>']);
  assert.equal(body.includes('https://'), false, 'no full address inside');
  assert.equal(body.toLowerCase().includes('authorization'), false, 'no sign-in inside');
  assert.ok(body.endsWith(`--${boundary}--\r\n`));
  // A request not of its form is not put in the bundle, and the rest still go.
  const second = recorder(() => json(500, {}));
  const mixed = await googleSignIn(second.send).batch('s', [{ call: 'thread', id: '../x' }, { call: 'thread', id: 'tB' }]);
  assert.deepEqual(mixed, [{ kind: 'refused_address' }, { kind: 'not_reachable' }]);
  assert.equal(second.sent[0]!.body.includes('../x'), false);
  // More requests than one bundle may carry are not sent at all.
  const third = recorder(() => json(200, {}));
  const tooMany = await googleSignIn(third.send).batch('s', Array.from({ length: 51 }, (_, index): MailCall => ({ call: 'thread', id: `t${index}` })));
  assert.equal(tooMany.every((answer) => answer.kind === 'refused_address'), true);
  assert.equal(third.sent.length, 0);
});

// A bundle's answer, as Gmail's page on bundles shows one: each part an HTTP
// answer with its Content-ID preceded by `response-`.
function bundleAnswer(boundary: string, parts: { id: string; status: number; body: string; headers?: string }[]): string {
  return `${parts.map((part) => `--${boundary}\r\nContent-Type: application/http\r\nContent-ID: <response-${part.id}>\r\n\r\nHTTP/1.1 ${part.status} X\r\nContent-Type: application/json; charset=UTF-8\r\n${part.headers ?? ''}\r\n${part.body}\r\n`).join('')}--${boundary}--\r\n`;
}

test('the answers inside a bundle are read by their Content-ID, each as an answer to its own request alone', async () => {
  const thread = { id: 'tA', historyId: '77', messages: [{ id: 'm1', labelIds: ['INBOX'], internalDate: '1764000000000', snippet: 'a &amp; b', payload: { headers: [{ name: 'From', value: 'Hollis <h@example.com>' }, { name: 'Subject', value: 'Steps' }] } }] };
  const { send } = recorder(() => new Response(
    bundleAnswer('batch_x', [
      { id: 'p2', status: 404, body: JSON.stringify({ error: { code: 404 } }) },
      { id: 'p1', status: 429, body: '{}', headers: 'Retry-After: 9\r\n' },
      { id: 'p0', status: 200, body: JSON.stringify(thread) },
      { id: 'p9', status: 200, body: '{}' },
    ]),
    { status: 200, headers: { 'content-type': 'multipart/mixed; boundary=batch_x' } },
  ));
  const answers = await googleSignIn(send).batch('s', [{ call: 'thread', id: 'tA' }, { call: 'thread', id: 'tB' }, { call: 'body', id: 'mC' }, { call: 'label', id: 'INBOX' }]);
  assert.deepEqual(answers[0], { kind: 'thread', id: 'tA', history_id: '77', messages: [{ id: 'm1', labels: ['INBOX'], happened_at: 1764000000000, snippet: 'a & b', from: 'Hollis <h@example.com>', to: '', cc: '', subject: 'Steps', date: '' }] });
  assert.deepEqual(answers[1], { kind: 'rate_limited', wait_seconds: 9 });
  assert.deepEqual(answers[2], { kind: 'gone' });
  // An answer that names no request it was sent is not taken for one.
  assert.deepEqual(answers[3], { kind: 'not_reachable' });
});

test("a bundle refused as a whole is read for every request by its own status, never as one request's: a 404 there is not gone", async () => {
  const cases: [Response, string][] = [
    [json(404, { error: { code: 404 } }), 'not_reachable'],
    [json(429, {}, { 'retry-after': '5' }), 'rate_limited'],
    [json(403, { error: { errors: [{ reason: 'domainPolicy' }] } }), 'domain_policy'],
    [json(403, { error: { errors: [{ reason: 'userRateLimitExceeded' }] } }), 'rate_limited'],
    [json(500, {}), 'not_reachable'],
    // A good status that is not a bundle is not reachable.
    [json(200, { threads: [] }), 'not_reachable'],
  ];
  for (const [response, kind] of cases) {
    const { send } = recorder(() => response);
    const answers = await googleSignIn(send).batch('s', [{ call: 'body', id: 'm1' }, { call: 'changes', start: '5', page: null }]);
    assert.deepEqual(answers.map((answer) => answer.kind), [kind, kind], `${response.status} ${kind}`);
  }
});

test("a bundle's answer over its limit is not read, and each request is to be asked alone; an answer inside over its own request's limit is read as that request's would be", async () => {
  const { send } = recorder(() => new Response(`--b\r\n${'x'.repeat(1_048_577)}`, { status: 200, headers: { 'content-type': 'multipart/mixed; boundary=b' } }));
  assert.deepEqual(await googleSignIn(send).batch('s', [{ call: 'thread', id: 'tA' }]), [{ kind: 'ask_alone' }]);
  // A list page inside a bundle over 64 KB is a page too large; a whole message over 1 MB is too large.
  const big = JSON.stringify({ threads: [], padding: 'y'.repeat(70_000) });
  const second = recorder(() => new Response(bundleAnswer('b2', [{ id: 'p0', status: 200, body: big }]), { status: 200, headers: { 'content-type': 'multipart/mixed; boundary=b2' } }));
  assert.deepEqual(await googleSignIn(second.send).batch('s', [{ call: 'threads', labels: [], q: null, spam_trash: false, page: null, size: 5 }]), [{ kind: 'too_large_page' }]);
});

test('boundaries and parts not of their form are not read', () => {
  assert.equal(boundaryOf('multipart/mixed; boundary="batch_abc"'), 'batch_abc');
  assert.equal(boundaryOf('multipart/mixed;boundary=batch_abc'), 'batch_abc');
  assert.equal(boundaryOf('application/json'), null);
  assert.equal(boundaryOf('multipart/mixed'), null);
  assert.equal(boundaryOf(`multipart/mixed; boundary=${'a'.repeat(71)}`), null);
  const part = (id: string, inner: string, type = 'Content-Type: application/http\r\n') => `--b\r\n${type}Content-ID: <response-${id}>\r\n\r\n${inner}\r\n`;
  const good = 'HTTP/1.1 200 OK\r\n\r\n{}';
  const broken = [
    // p0: a part with no status line, then a good one: unclear, the good one not taken.
    part('p0', 'not an answer'),
    part('p0', good),
    // p1: two good parts: unclear.
    part('p1', good),
    part('p1', good),
    // p2: a good-looking part that is not application/http: unclear.
    part('p2', good, 'Content-Type: text/plain\r\n'),
    // p3: one good part: read.
    part('p3', good),
    // p4: a part whose head never ends, then a good one: unclear.
    `--b\r\nContent-Type: application/http\r\nContent-ID: <response-p4>\r\nHTTP/1.1 200 OK\r\n`,
    part('p4', good),
    // p5 and p6: one part naming both: unclear, both.
    `--b\r\nContent-Type: application/http\r\nContent-ID: <response-p5>\r\nContent-ID: <response-p6>\r\n\r\n${good}\r\n`,
    // A part that names no request: nothing for the others.
    `--b\r\nContent-Type: application/http\r\n\r\n${good}\r\n`,
    // p9: a request beyond those sent: passed over.
    part('p9', good),
    '--b--',
  ].join('');
  assert.deepEqual([...answersInBundle(broken, 'b', 7).entries()].sort(([a], [b]) => a - b), [
    [0, UNCLEAR],
    [1, UNCLEAR],
    [2, UNCLEAR],
    [3, { status: 200, retry_after: null, body: '{}' }],
    [4, UNCLEAR],
    [5, UNCLEAR],
    [6, UNCLEAR],
  ]);
});

test("a message read whole for the Mail tab: its headers, its plain text, else its HTML as text, its HTML whole, and its attachments by name only", () => {
  const html = '<html><head><style>p{color:red}</style></head><body><p>Hello <b>there</b></p><img src="https://pictures.example/a.png"></body></html>';
  const reading = readingOf({
    mimeType: 'multipart/mixed',
    headers: [{ name: 'From', value: 'Ines <i@example.com>' }, { name: 'To', value: 'Robin <r@example.com>' }, { name: 'Cc', value: 'Kit <k@example.com>' }, { name: 'Subject', value: 'Lime' }, { name: 'Date', value: 'Tue, 24 Nov 2026 09:30:00 +0000' }],
    parts: [
      { mimeType: 'multipart/alternative', parts: [{ mimeType: 'text/html', headers: [{ name: 'Content-Type', value: 'text/html; charset=UTF-8' }], body: { data: base64url(html) } }] },
      { mimeType: 'application/pdf', filename: 'quote.pdf', body: { attachmentId: 'att1', size: 1200 } },
      { mimeType: 'image/png', body: { attachmentId: 'inline1', size: 50 } },
    ],
  });
  assert.deepEqual([reading.from, reading.to, reading.cc, reading.subject, reading.date], ['Ines <i@example.com>', 'Robin <r@example.com>', 'Kit <k@example.com>', 'Lime', 'Tue, 24 Nov 2026 09:30:00 +0000']);
  assert.equal(reading.text, 'Hello there');
  assert.equal(reading.text_cut, false);
  // The HTML is handed on as Gmail sent it, with its character set, for the screen to decode.
  assert.deepEqual(reading.html, { data: base64url(html), charset: 'UTF-8' });
  assert.deepEqual(reading.attachments, [{ name: 'quote.pdf', type: 'application/pdf', size: 1200 }]);
  // A text longer than sorting's 6,000 characters is handed on whole, up to 200,000.
  const long = 'word '.repeat(20_000).trim();
  assert.equal(readingOf({ mimeType: 'text/plain', body: { data: base64url(long) } }).text, long);
  assert.equal(readingOf({ mimeType: 'text/plain', body: { data: base64url('w'.repeat(250_000)) } }).text.length, 200_000);
  // With no plain part, only the start of a long HTML part is turned into text, and the text says so.
  const page = `<p>${'Timber for the steps. '.repeat(20_000)}</p><p>THE-END-MARK</p>`;
  const htmlOnly = readingOf({ mimeType: 'text/html', body: { data: base64url(page) } });
  assert.equal(htmlOnly.text_cut, true);
  assert.ok(htmlOnly.text.startsWith('Timber for the steps.'));
  assert.equal(htmlOnly.text.includes('THE-END-MARK'), false);
  assert.equal(htmlOnly.html!.data, base64url(page));
  const shortPage = readingOf({ mimeType: 'text/html', body: { data: base64url('<p>Short.</p>') } });
  assert.deepEqual([shortPage.text, shortPage.text_cut], ['Short.', false]);
});
