// The real Google client, with a way of sending that the test hands it. That
// function records each request and answers it itself: nothing is sent.
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { SIGN_IN_PAGE, TOKEN_ADDRESS, googleSignIn, onGoogle } from '../src/google.ts';

// The limit on what is read of an answer, written out here rather than taken
// from the code under test.
const SIXTEEN_KB = 16_384;
import type { Send } from '../src/google.ts';
import { trialTallies } from '../../host/src/trial-tallies.ts';

const REPOSITORY = path.resolve(import.meta.dirname, '../../..');

// A way of sending that never sends: it keeps each request and gives back
// the answer the test chose.
function recorder(reply: (request: Request) => Response): { send: Send; sent: Request[] } {
  const sent: Request[] = [];
  return {
    sent,
    send: async (request) => {
      sent.push(request);
      return reply(request);
    },
  };
}

// A good answer in valid JSON of exactly `length` bytes.
function jsonOfLength(length: number): string {
  const empty = JSON.stringify({ access_token: 'a', padding: '' });
  const text = JSON.stringify({ access_token: 'a', padding: 'x'.repeat(length - empty.length) });
  assert.equal(new TextEncoder().encode(text).length, length);
  return text;
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

test('trial tallies count real Google statuses by call and transport without provider words', async () => {
  const marker = 'PrivateTrialMarker85';
  const full = { call: 'body', id: marker } as const;
  const history = { call: 'changes', start: '123456', page: marker } as const;
  const tally = trialTallies('request');
  tally.operation('thread_get');
  let answer: Response | null = null;
  let sent = 0;
  const google = googleSignIn(async () => {
    sent += 1;
    if (answer === null) throw new Error(marker);
    return answer;
  }).observe!(tally.google);
  const message = {
    id: marker, threadId: marker, labelIds: [marker], historyId: marker, internalDate: marker, snippet: marker,
    payload: { partId: marker, mimeType: marker, filename: marker, headers: [{ name: marker, value: marker }],
      body: { attachmentId: marker, size: 10, data: marker }, parts: [{ mimeType: marker, body: { data: marker } }] },
  };
  answer = json(200, message, { 'x-provider': marker });
  await google.mail(marker, full);
  for (const [status, reason, call] of [
    [404, marker, full], [404, marker, history], [400, marker, history], [403, 'userRateLimitExceeded', full],
    [403, 'rateLimitExceeded', full], [403, 'domainPolicy', full], [401, marker, full], [403, marker, full],
    [429, marker, full], [503, marker, full],
  ] as const) {
    answer = json(status, { error: { status: marker, message: marker, errors: [{ reason, message: marker, domain: marker, location: marker }] } });
    await google.mail(marker, call);
  }
  answer = null;
  await google.mail(marker, full);
  const beforeInvalid = sent;
  await google.mail(marker, { call: 'body', id: `/${marker}` });
  assert.equal(sent, beforeInvalid);
  answer = json(200, { access_token: marker, id_token: marker, refresh_token: marker, scope: marker, token_type: marker });
  await google.token({ grant_type: 'refresh_token', refresh_token: marker });
  answer = json(400, { error: 'invalid_grant', error_description: marker });
  await google.token({ grant_type: 'authorization_code', code: marker });
  answer = new Response([
    '--trial85', 'Content-Type: application/http', 'Content-ID: <response-p0>', '',
    'HTTP/1.1 200 OK', `X-Provider: ${marker}`, '', JSON.stringify(message),
    '--trial85', 'Content-Type: application/http', 'Content-ID: <response-p1>', '',
    'HTTP/1.1 404 Missing', '', JSON.stringify({ error: { message: marker } }), '--trial85--', '',
  ].join('\r\n'), { headers: { 'content-type': 'multipart/mixed; boundary=trial85' } });
  await google.batch(marker, [{ call: 'thread', id: marker }, full, full]);
  answer = json(403, { error: { message: marker, errors: [{ reason: 'userRateLimitExceeded' }] } });
  await google.batch(marker, [full, full]);
  assert.deepEqual(tally.line().gmail, [
    ['body', 'direct', 'ok', 200, 1],
    ['body', 'direct', 'gone', 404, 1],
    ['changes', 'direct', 'expired_history', 404, 1],
    ['changes', 'direct', 'refused_page', 400, 1],
    ['body', 'direct', 'quota_user', 403, 1],
    ['body', 'direct', 'quota_other', 403, 1],
    ['body', 'direct', 'policy', 403, 1],
    ['body', 'direct', 'auth', 401, 1],
    ['body', 'direct', 'other_4xx', 403, 1],
    ['body', 'direct', 'quota_other', 429, 1],
    ['body', 'direct', '5xx', 503, 1],
    ['body', 'direct', 'no_answer', 0, 1],
    ['renewal', 'direct', 'ok', 200, 1],
    ['exchange', 'direct', 'auth', 400, 1],
    ['batch', 'bundle_envelope', 'ok', 200, 1],
    ['thread', 'bundle_part', 'ok', 200, 1],
    ['body', 'bundle_part', 'gone', 404, 1],
    ['body', 'bundle_part', 'no_answer', 0, 3],
    ['batch', 'bundle_envelope', 'quota_user', 403, 1],
  ]);
  assert.doesNotMatch(JSON.stringify(tally.line()), new RegExp(marker));
});

test("the sign-in page is Google's own, at its fixed address, and building it sends nothing", () => {
  const { send, sent } = recorder(() => json(200, {}));
  const google = googleSignIn(send);
  const address = google.signInPage(new URLSearchParams({ client_id: '1-a.apps.googleusercontent.com', state: 'abc' }));
  assert.ok(address !== null);
  const url = new URL(address);
  assert.equal(`${url.origin}${url.pathname}`, 'https://accounts.google.com/o/oauth2/v2/auth');
  assert.equal(url.searchParams.get('state'), 'abc');
  assert.equal(sent.length, 0);
});

test("a request goes to Google's token address only, over HTTPS, and a redirect is refused and not followed", async () => {
  const { send, sent } = recorder(() => new Response(null, { status: 302, headers: { location: 'https://somewhere.example/elsewhere' } }));
  const google = googleSignIn(send);
  assert.deepEqual(await google.token({ grant_type: 'refresh_token', refresh_token: 'r' }), { kind: 'refused_address' });
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.url, 'https://oauth2.googleapis.com/token');
  assert.equal(sent[0]!.method, 'POST');
  assert.equal(sent[0]!.redirect, 'manual');
  assert.equal(TOKEN_ADDRESS, 'https://oauth2.googleapis.com/token');
  assert.equal(SIGN_IN_PAGE, 'https://accounts.google.com/o/oauth2/v2/auth');

  // The check every address passes before anything is sent.
  for (const refused of [
    'http://oauth2.googleapis.com/token',
    'https://oauth2.googleapis.com.example/token',
    'https://user:pass@oauth2.googleapis.com/token',
    'https://oauth2.googleapis.com:8443/token',
    'https://oauth2.googleapis.com/token?next=https://somewhere.example',
    'https://oauth2.googleapis.com/token#x',
    'https://oauth2.googleapis.com/other',
    'not an address',
  ]) {
    assert.equal(onGoogle(refused, [TOKEN_ADDRESS]), null, refused);
  }
  assert.equal(onGoogle(TOKEN_ADDRESS, [TOKEN_ADDRESS])?.href, TOKEN_ADDRESS);
});

test("Google's answers come to one of five names, and none carries Google's own words", async () => {
  const words = 'PRETEND-GOOGLE-WORDS that could hold a sign-in';
  const cases: [Response | 'throws', string][] = [
    [json(200, { access_token: 'a', error_description: words }), 'answered'],
    [json(400, { error: 'invalid_grant', error_description: words }), 'rejected'],
    // A refused set-up is not a refused sign-in.
    [json(401, { error: 'invalid_client', error_description: words }), 'setup_refused'],
    [json(400, { error: 'unauthorized_client' }), 'setup_refused'],
    // Anything that is not a definite refusal changes nothing.
    [json(400, { error: 'invalid_request', error_description: words }), 'not_reachable'],
    [json(429, { error: 'rate_limit_exceeded' }), 'not_reachable'],
    [json(500, { error: 'internal_failure', error_description: words }), 'not_reachable'],
    [new Response(words, { status: 200 }), 'not_reachable'],
    // Valid JSON exactly at the limit is read, and one byte over it is not.
    [new Response(jsonOfLength(SIXTEEN_KB), { status: 200 }), 'answered'],
    [new Response(jsonOfLength(SIXTEEN_KB + 1), { status: 200 }), 'not_reachable'],
    [new Response(null, { status: 307, headers: { location: '/token' } }), 'refused_address'],
    ['throws', 'not_reachable'],
  ];
  for (const [reply, kind] of cases) {
    const google = googleSignIn(async () => {
      if (reply === 'throws') {
        throw new Error(words);
      }
      return reply;
    });
    const answer = await google.token({ grant_type: 'refresh_token' });
    assert.equal(answer.kind, kind);
    if (answer.kind !== 'answered') {
      assert.deepEqual(Object.keys(answer), ['kind']);
    }
  }
});

test("a good answer hands on only the fields Diligent uses, and none of Google's other words", async () => {
  const words = 'PRETEND-GOOGLE-WORDS that could hold a sign-in';
  const google = googleSignIn(async () =>
    json(200, { access_token: 'a', token_type: 'Bearer', expires_in: 3599, scope: 's', error_description: words, note: words, refresh_token: 'r', id_token: 'i' }),
  );
  const answer = await google.token({ grant_type: 'refresh_token' });
  assert.equal(answer.kind, 'answered');
  assert.deepEqual(Object.keys(answer.kind === 'answered' ? answer.fields : {}).sort(), ['access_token', 'expires_in', 'id_token', 'refresh_token', 'scope', 'token_type']);
  assert.equal(JSON.stringify(answer).includes(words), false);
});

test('an answer longer than the limit is not read on', async () => {
  let pulled = 0;
  const google = googleSignIn(async () => {
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        controller.enqueue(new Uint8Array(4096).fill(120));
        if (pulled > 1000) {
          controller.close();
        }
      },
    });
    return new Response(body, { status: 200 });
  });
  assert.equal((await google.token({ grant_type: 'refresh_token' })).kind, 'not_reachable');
  assert.ok(pulled <= Math.ceil(SIXTEEN_KB / 4096) + 2, `read ${pulled} pieces`);
});

test('a request to Google, its answer included, stops when its wait runs out', async () => {
  const quickly = <T>(work: Promise<T>): Promise<T | 'still waiting'> =>
    Promise.race([work, new Promise<'still waiting'>((resolve) => setTimeout(() => resolve('still waiting'), 3000))]);
  // No answer at all: the request is handed a signal that ends the wait.
  let handed: Request | undefined;
  const silent = googleSignIn(async (request) => {
    handed = request;
    return new Promise<Response>(() => {});
  }, 50);
  assert.deepEqual(await quickly(silent.token({ grant_type: 'refresh_token' })), { kind: 'not_reachable' });
  assert.equal(handed?.signal.aborted, true);
  // A complete-looking rejection that never reaches its end is not read as one.
  const unended = googleSignIn(
    async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(JSON.stringify({ error: 'invalid_grant' })));
          },
        }),
        { status: 400 },
      ),
    50,
  );
  assert.deepEqual(await quickly(unended.token({ grant_type: 'refresh_token' })), { kind: 'not_reachable' });
  // An answer that begins and never ends.
  const trickle = googleSignIn(async () => new Response(new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new TextEncoder().encode('{')); } }), { status: 200 }), 50);
  assert.deepEqual(await quickly(trickle.token({ grant_type: 'refresh_token' })), { kind: 'not_reachable' });
});

test('an answer whose body never lets go is answered at once: a redirect, and an answer over the limit', async () => {
  // The wait is a minute, so only the answer itself can end these calls in time.
  const quickly = <T>(work: Promise<T>): Promise<T | 'still waiting'> =>
    Promise.race([work, new Promise<'still waiting'>((resolve) => setTimeout(() => resolve('still waiting'), 1000))]);
  let cancels = 0;
  // A body that, asked to let go, never says it has.
  const clinging = (first: Uint8Array) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(first);
      },
      cancel() {
        cancels += 1;
        return new Promise<void>(() => {});
      },
    });
  const redirect = googleSignIn(async () => new Response(clinging(new Uint8Array(8)), { status: 307, headers: { location: 'https://somewhere.example/' } }), 60_000);
  assert.deepEqual(await quickly(redirect.token({ grant_type: 'refresh_token' })), { kind: 'refused_address' });
  const long = googleSignIn(async () => new Response(clinging(new Uint8Array(SIXTEEN_KB + 1).fill(120)), { status: 200 }), 60_000);
  assert.deepEqual(await quickly(long.token({ grant_type: 'refresh_token' })), { kind: 'not_reachable' });
  assert.equal(cancels, 2, 'each body was asked to let go');
});

test('only the real entry file hands the real Google client a way to send', async () => {
  const sources: string[] = [];
  for (const folder of ['modules', 'contracts']) {
    for (const entry of await readdir(path.join(REPOSITORY, folder), { recursive: true })) {
      if (entry.endsWith('.ts') && !entry.split(path.sep).includes('test') && !entry.split(path.sep).includes('node_modules')) {
        sources.push(path.join(folder, entry));
      }
    }
  }
  const calling: string[] = [];
  for (const file of sources) {
    const text = await readFile(path.join(REPOSITORY, file), 'utf8');
    if (/googleSignIn\(/.test(text.replace(/export function googleSignIn\(/, ''))) {
      calling.push(file.split(path.sep).join('/'));
    }
  }
  assert.deepEqual(calling, ['modules/host/src/worker.ts']);
});

test('only the real entry file hands the real calendar client a way to send, through the calendar grants', async () => {
  const sources: string[] = [];
  for (const folder of ['modules', 'contracts']) {
    for (const entry of await readdir(path.join(REPOSITORY, folder), { recursive: true })) {
      if (entry.endsWith('.ts') && !entry.split(path.sep).includes('test') && !entry.split(path.sep).includes('node_modules')) {
        sources.push(path.join(folder, entry));
      }
    }
  }
  const calling: string[] = [];
  for (const file of sources) {
    const text = await readFile(path.join(REPOSITORY, file), 'utf8');
    if (/googleCalendarClient\(/.test(text.replace(/export function googleCalendarClient\(/, ''))) {
      calling.push(file.split(path.sep).join('/'));
    }
  }
  assert.deepEqual(calling, ['modules/host/src/worker.ts']);
  // There it is handed the runtime's fetch, and its adapter only the grants.
  const entry = await readFile(path.join(REPOSITORY, 'modules/host/src/worker.ts'), 'utf8');
  assert.match(entry, /googleCalendar\(connections\.calendarGrants\(\), googleCalendarClient\(\(request\) => fetch\(request\)\)\)/);
});

// Gmail's mailbox address, written here rather than taken from the code.
const GMAIL = 'https://gmail.googleapis.com/gmail/v1/users/me/';

test("a request to Gmail goes to the person's own mailbox address only, as written here, with the sign-in, and a redirect is refused and not followed", async () => {
  const { send, sent } = recorder(() => new Response(null, { status: 301, headers: { location: 'https://somewhere.example/' } }));
  const google = googleSignIn(send);
  assert.deepEqual(await google.mail('short-one', { call: 'profile' }), { kind: 'refused_address' });
  assert.equal(sent[0]!.url, `${GMAIL}profile?fields=historyId`);
  assert.equal(sent[0]!.method, 'GET');
  assert.equal(sent[0]!.redirect, 'manual');
  assert.equal(sent[0]!.headers.get('authorization'), 'Bearer short-one');
  const answered = recorder(() => json(200, {}));
  const client = googleSignIn(answered.send);
  await client.mail('s', { call: 'list', after: 1795000000, before: 1795090000, page: null, size: 500 });
  await client.mail('s', { call: 'list', after: 1795000000, before: 1795090000, page: 'next-page.1', size: 500 });
  await client.mail('s', { call: 'history', start: '9876543', page: null, size: 15 });
  await client.mail('s', { call: 'history', start: '9876543', page: 'p2', size: 15 });
  await client.mail('s', { call: 'history', start: '9876543', page: null, size: 7 });
  await client.mail('s', { call: 'message', id: '18c0ffee00d1' });
  await client.mail('s', { call: 'notice', id: '18c0ffee00d1' });
  assert.deepEqual(
    answered.sent.map((request) => request.url),
    [
      `${GMAIL}messages?q=after%3A1795000000+before%3A1795090000&includeSpamTrash=false&maxResults=500&fields=messages%28id%2CthreadId%29%2CnextPageToken`,
      `${GMAIL}messages?q=after%3A1795000000+before%3A1795090000&includeSpamTrash=false&maxResults=500&fields=messages%28id%2CthreadId%29%2CnextPageToken&pageToken=next-page.1`,
      `${GMAIL}history?startHistoryId=9876543&historyTypes=messageAdded&historyTypes=messageDeleted&historyTypes=labelAdded&historyTypes=labelRemoved&maxResults=15&fields=history%28id%2CmessagesAdded%28message%28id%2CthreadId%29%29%2CmessagesDeleted%28message%28id%29%29%2ClabelsAdded%28message%28id%29%2ClabelIds%29%2ClabelsRemoved%28message%28id%29%2ClabelIds%29%29%2CnextPageToken%2ChistoryId`,
      `${GMAIL}history?startHistoryId=9876543&historyTypes=messageAdded&historyTypes=messageDeleted&historyTypes=labelAdded&historyTypes=labelRemoved&maxResults=15&fields=history%28id%2CmessagesAdded%28message%28id%2CthreadId%29%29%2CmessagesDeleted%28message%28id%29%29%2ClabelsAdded%28message%28id%29%2ClabelIds%29%2ClabelsRemoved%28message%28id%29%2ClabelIds%29%29%2CnextPageToken%2ChistoryId&pageToken=p2`,
      `${GMAIL}history?startHistoryId=9876543&historyTypes=messageAdded&historyTypes=messageDeleted&historyTypes=labelAdded&historyTypes=labelRemoved&maxResults=7&fields=history%28id%2CmessagesAdded%28message%28id%2CthreadId%29%29%2CmessagesDeleted%28message%28id%29%29%2ClabelsAdded%28message%28id%29%2ClabelIds%29%2ClabelsRemoved%28message%28id%29%2ClabelIds%29%29%2CnextPageToken%2ChistoryId`,
      `${GMAIL}messages/18c0ffee00d1?format=minimal&fields=id%2CthreadId%2ClabelIds%2CinternalDate`,
      `${GMAIL}messages/18c0ffee00d1?format=metadata&metadataHeaders=Date&fields=id%2CthreadId%2ClabelIds%2CinternalDate%2Cpayload%2Fheaders`,
    ],
  );
  // What would make an address of anything else is refused before anything is sent.
  const before = answered.sent.length;
  for (const request of [
    { call: 'message', id: '../profile' },
    { call: 'message', id: 'a/b' },
    { call: 'message', id: 'a.b' },
    { call: 'message', id: '' },
    { call: 'notice', id: '../profile' },
    { call: 'history', start: '12ab', page: null, size: 15 },
    { call: 'history', start: '../x', page: null, size: 15 },
    { call: 'list', after: -1, before: 10, page: null, size: 500 },
    { call: 'list', after: 1.5, before: 10, page: null, size: 500 },
    { call: 'list', after: 10, before: 10, page: null, size: 500 },
    // A page size is whole, and from 1 to 500 for a list and 1 to 15 for the history.
    { call: 'list', after: 0, before: 10, page: null, size: 0 },
    { call: 'list', after: 0, before: 10, page: null, size: 501 },
    { call: 'list', after: 0, before: 10, page: null, size: 2.5 },
    { call: 'history', start: '5', page: null, size: 0 },
    { call: 'history', start: '5', page: null, size: 16 },
  ] as const) {
    assert.deepEqual(await client.mail('s', request), { kind: 'refused_address' }, JSON.stringify(request));
  }
  assert.equal(answered.sent.length, before, 'nothing was sent');
});

test("Gmail's answers come to the named fields only, each checked, and none of Gmail's other words", async () => {
  const reply = (body: unknown) => googleSignIn(async () => json(200, body));
  const words = { snippet: 'Could you send the measurements MARKER', payload: { headers: [{ name: 'Subject', value: 'Porch MARKER' }] }, sizeEstimate: 900, historyId: '77' };
  assert.deepEqual(await reply({ historyId: '123', emailAddress: 'robin@mailbox.example', messagesTotal: 4 }).mail('s', { call: 'profile' }), { kind: 'profile', history_id: '123' });
  assert.deepEqual(
    await reply({ id: 'm1', threadId: 't1', labelIds: ['INBOX', 'Label_3', 'bad label'], internalDate: '1795000000000', ...words }).mail('s', { call: 'message', id: 'm1' }),
    { kind: 'message', id: 'm1', thread: 't1', labels: ['INBOX', 'Label_3', 'bad label'], happened_at: 1795000000000 },
  );
  // What Google's page on formats promises for minimal, the ID and the labels,
  // is enough: the thread and the date are then not given.
  assert.deepEqual(await reply({ id: 'm1', labelIds: ['INBOX'] }).mail('s', { call: 'message', id: 'm1' }), { kind: 'message', id: 'm1', thread: null, labels: ['INBOX'], happened_at: null });
  assert.deepEqual(await reply({ id: 'm1', labelIds: [], threadId: 't 1', internalDate: 'soon' }).mail('s', { call: 'message', id: 'm1' }), { kind: 'message', id: 'm1', thread: null, labels: [], happened_at: null });
  // The mail check's request: the internal date first; else the Date header,
  // when it reads as a time not in the future; else none. Only it reads the
  // Date header.
  const dated = (header: string | null, internalDate?: string) => ({ id: 'm1', labelIds: ['INBOX'], ...(internalDate === undefined ? {} : { internalDate }), payload: { headers: header === null ? [] : [{ name: 'date', value: header }] } });
  const notice = { call: 'notice', id: 'm1' } as const;
  const timeOf = async (body: unknown, request: { call: 'notice' | 'message'; id: string } = notice) => ((await reply(body).mail('s', request)) as { happened_at: number | null }).happened_at;
  assert.equal(await timeOf(dated('Tue, 24 Nov 2026 09:30:00 +0000', '1795000000000')), 1795000000000);
  assert.equal(await timeOf(dated('Tue, 24 Nov 2026 09:30:00 +0000')), Date.UTC(2026, 10, 24, 9, 30));
  assert.equal(await timeOf(dated('Tue, 24 Nov 2026 09:30:00 +0000', 'soon')), Date.UTC(2026, 10, 24, 9, 30));
  assert.equal(await timeOf(dated(new Date(Date.now() + 86_400_000).toUTCString())), null, 'a Date header in the future');
  assert.equal(await timeOf(dated('the day after the storm')), null, 'a Date header that is no time');
  assert.equal(await timeOf(dated(null)), null, 'no Date header');
  assert.equal(await timeOf(dated('Tue, 24 Nov 2026 09:30:00 +0000'), { call: 'message', id: 'm1' }), null, 'source_open does not read a Date header');
  assert.deepEqual(await reply(dated(null)).mail('s', notice), { kind: 'message', id: 'm1', thread: null, labels: ['INBOX'], happened_at: null });
  // Every label is handed on, past the fifty a message keeps as hints.
  const many = [...Array.from({ length: 60 }, (_, at) => `Label_${at}`), 'SPAM'];
  assert.deepEqual(((await reply({ id: 'm1', labelIds: many }).mail('s', { call: 'message', id: 'm1' })) as { labels: string[] }).labels, many);
  assert.deepEqual(
    await reply({ messages: [{ id: 'm1', threadId: 't1', snippet: 'MARKER' }], nextPageToken: 'n1', resultSizeEstimate: 3 }).mail('s', { call: 'list', after: 0, before: 10, page: null, size: 500 }),
    { kind: 'list', messages: [{ id: 'm1', thread: 't1' }], next: 'n1' },
  );
  assert.deepEqual(await reply({ resultSizeEstimate: 0 }).mail('s', { call: 'list', after: 0, before: 10, page: null, size: 500 }), { kind: 'list', messages: [], next: null });
  assert.deepEqual(
    await reply({ history: [{ id: '9', messages: [{ id: 'x' }], messagesAdded: [{ message: { id: 'm2', threadId: 't2', labelIds: ['SENT'] } }] }], historyId: '10' }).mail('s', { call: 'history', start: '5', page: null, size: 15 }),
    { kind: 'history', messages: [{ id: 'm2', thread: 't2', record: '9' }], changes: [], records: ['9'], next: null, history_id: '10' },
  );
  // Each message carries the ID of the record that added it, or none when
  // that is missing or not digits.
  assert.deepEqual(
    await reply({ history: [{ id: '11', messagesAdded: [{ message: { id: 'm3' } }, { message: { id: 'm4' } }] }, { messagesAdded: [{ message: { id: 'm5' } }] }, { id: '1x', messagesAdded: [{ message: { id: 'm6' } }] }], historyId: '12' }).mail('s', { call: 'history', start: '5', page: null, size: 15 }),
    {
      kind: 'history',
      messages: [{ id: 'm3', thread: null, record: '11' }, { id: 'm4', thread: null, record: '11' }, { id: 'm5', thread: null, record: null }, { id: 'm6', thread: null, record: null }],
      changes: [],
      records: ['11', null, null],
      next: null,
      history_id: '12',
    },
  );
  // The changes that can move the look back's listing: a deletion, and Spam or
  // Trash added or removed, each with its record. No other label change, and
  // no entry whose message ID is not of its form.
  assert.deepEqual(
    await reply({
      history: [
        { id: '20', messagesDeleted: [{ message: { id: 'd1' } }, { message: { id: 'bad id' } }] },
        { id: '21', labelsAdded: [{ message: { id: 'l1' }, labelIds: ['TRASH'] }, { message: { id: 'l2' }, labelIds: ['STARRED'] }, { message: { id: 'l3' }, labelIds: ['UNREAD', 'SPAM'] }] },
        { id: '22', labelsRemoved: [{ message: { id: 'r1' }, labelIds: ['SPAM'] }, { message: { id: 'r2' }, labelIds: ['UNREAD'] }, { message: { id: 'r3' }, labelIds: 'TRASH' }] },
        { labelsRemoved: [{ message: { id: 'r4' }, labelIds: ['TRASH'] }] },
      ],
      historyId: '23',
    }).mail('s', { call: 'history', start: '5', page: null, size: 15 }),
    {
      kind: 'history',
      messages: [],
      changes: [
        { id: 'd1', record: '20', change: 'removed' },
        { id: 'l1', record: '21', change: 'removed' },
        { id: 'l3', record: '21', change: 'removed' },
        { id: 'r1', record: '22', change: 'returned' },
        { id: 'r4', record: null, change: 'returned' },
      ],
      records: ['20', '21', '22', null],
      next: null,
      history_id: '23',
    },
  );
  // One entry whose message ID is not of its form is passed over, and the rest
  // of the page is used; a thread that is not of its form is left out.
  assert.deepEqual(
    await reply({ messages: [{ id: 'm1', threadId: 't1' }, { id: 'bad id', threadId: 't2' }, { id: '../x' }, { threadId: 't3' }, { id: 'm4', threadId: 't 4' }] }).mail('s', { call: 'list', after: 0, before: 10, page: null, size: 500 }),
    { kind: 'list', messages: [{ id: 'm1', thread: 't1' }, { id: 'm4', thread: null }], next: null },
  );
  assert.deepEqual(
    await reply({ history: [{ id: '9', messagesAdded: [{ message: { id: 'no good' } }, { message: { id: 'm5', threadId: 't5' } }, 'odd'] }], historyId: '10' }).mail('s', { call: 'history', start: '5', page: null, size: 15 }),
    { kind: 'history', messages: [{ id: 'm5', thread: 't5', record: '9' }], changes: [], records: ['9'], next: null, history_id: '10' },
  );
  // Every record's ID is handed on, in order, whatever the record names: one
  // of an ordinary label change too.
  assert.deepEqual(
    ((await reply({ history: [{ id: '30', labelsAdded: [{ message: { id: 'q1' }, labelIds: ['STARRED'] }] }, { id: '31' }, { id: 'no' }], historyId: '32' }).mail('s', { call: 'history', start: '5', page: null, size: 15 })) as { records: unknown }).records,
    ['30', '31', null],
  );
  // An answer that is not whole, or not of its form, is not reachable.
  for (const [body, request] of [
    [{ historyId: 123 }, { call: 'profile' }],
    [{ id: 'other', threadId: 't1', internalDate: '1' }, { call: 'message', id: 'm1' }],
    [{ threadId: 't1', labelIds: [] }, { call: 'message', id: 'm1' }],
    [{ id: 'm1', labelIds: 'INBOX' }, { call: 'message', id: 'm1' }],
    [{ id: 'm1', labelIds: [7] }, { call: 'message', id: 'm1' }],
    [{ messages: 'm1' }, { call: 'list', after: 0, before: 10, page: null, size: 500 }],
    [{ history: [{ id: '9', messagesDeleted: 'd1' }], historyId: '10' }, { call: 'history', start: '5', page: null, size: 15 }],
    [{ history: [{ id: '9', messagesDeleted: 'd1' }], historyId: '10' }, { call: 'history', start: '5', page: null, size: 15 }],
    [{ messages: [], nextPageToken: 'has space' }, { call: 'list', after: 0, before: 10, page: null, size: 500 }],
    [{ history: [] }, { call: 'history', start: '5', page: null, size: 15 }],
  ] as const) {
    assert.deepEqual(await reply(body).mail('s', request as never), { kind: 'not_reachable' }, JSON.stringify(body));
  }
});

test("what Gmail's refusals mean, from its page on errors, and an answer over the limit", async () => {
  const status = (code: number, reason?: string, headers: Record<string, string> = {}) =>
    googleSignIn(async () => json(code, { error: { code, message: 'Words of Gmail', errors: reason === undefined ? [] : [{ reason, message: 'More words' }] } }, headers));
  const message = { call: 'message', id: 'm1' } as const;
  const history = { call: 'history', start: '5', page: null, size: 15 } as const;
  const paged = { call: 'history', start: '5', page: 'p', size: 15 } as const;
  const cases: [ReturnType<typeof status>, Parameters<ReturnType<typeof status>['mail']>[1], unknown][] = [
    [status(429, undefined, { 'retry-after': '120' }), message, { kind: 'rate_limited', wait_seconds: 120 }],
    [status(429), message, { kind: 'rate_limited', wait_seconds: null }],
    [status(429, undefined, { 'retry-after': 'Wed, 21 Oct 2026 07:28:00 GMT' }), message, { kind: 'rate_limited', wait_seconds: 0 }],
    [status(429, undefined, { 'retry-after': 'soon' }), message, { kind: 'rate_limited', wait_seconds: null }],
    [status(403, 'rateLimitExceeded'), message, { kind: 'rate_limited', wait_seconds: null }],
    [status(403, 'userRateLimitExceeded'), message, { kind: 'rate_limited', wait_seconds: null }],
    [status(403, 'dailyLimitExceeded'), message, { kind: 'rate_limited', wait_seconds: null }],
    [status(403, 'domainPolicy'), message, { kind: 'domain_policy' }],
    [status(403, 'insufficientPermissions'), message, { kind: 'not_reachable' }],
    [status(401, 'authError'), message, { kind: 'not_reachable' }],
    [status(404, 'notFound'), message, { kind: 'gone' }],
    [status(404, 'notFound'), history, { kind: 'too_old' }],
    [status(404, 'notFound'), { call: 'profile' }, { kind: 'not_reachable' }],
    [status(400, 'invalidArgument'), paged, { kind: 'page_refused' }],
    [status(400, 'invalidArgument'), history, { kind: 'not_reachable' }],
    [status(500, 'backendError'), message, { kind: 'not_reachable' }],
    [status(503), message, { kind: 'not_reachable' }],
  ];
  for (const [client, request, expected] of cases) {
    assert.deepEqual(await client.mail('s', request), expected);
  }
  // A wait asked for as a date to come is the seconds until it.
  const inTwoMinutes = new Date(Date.now() + 120_000).toUTCString();
  const dated = (await status(429, undefined, { 'retry-after': inTwoMinutes }).mail('s', message)) as { kind: string; wait_seconds: number };
  assert.equal(dated.kind, 'rate_limited');
  assert.ok(dated.wait_seconds >= 115 && dated.wait_seconds <= 121, String(dated.wait_seconds));
  // Gmail's answers may be 64 KB, written here, for a list of 500 IDs is longer
  // than 16 KB. An answer over that is not read on.
  const SIXTY_FOUR_KB = 65_536;
  const sized = (length: number) => {
    const empty = JSON.stringify({ historyId: '1', padding: '' });
    return googleSignIn(async () => new Response(JSON.stringify({ historyId: '1', padding: 'x'.repeat(length - empty.length) }), { status: 200 }));
  };
  assert.deepEqual(await sized(SIXTY_FOUR_KB).mail('s', { call: 'profile' }), { kind: 'profile', history_id: '1' });
  assert.deepEqual(await sized(SIXTY_FOUR_KB + 1).mail('s', { call: 'profile' }), { kind: 'not_reachable' });
  // A refusal whose body is over the limit is still read by its status and
  // its wait, and nothing of its body. Only a good answer of one message in
  // the `full` format is too large to read.
  const overLimit = (code: number, headers: Record<string, string> = {}) =>
    googleSignIn(async () => json(code, { error: { code, message: 'x'.repeat(300_000), errors: [{ reason: 'rateLimitExceeded' }] } }, headers));
  const full = { call: 'full', id: 'm1' } as const;
  const headers = { call: 'headers', id: 'm1' } as const;
  const oversized: [ReturnType<typeof overLimit>, Parameters<ReturnType<typeof overLimit>['mail']>[1], unknown][] = [
    [overLimit(404), history, { kind: 'too_old' }],
    [overLimit(404), full, { kind: 'gone' }],
    [overLimit(404), headers, { kind: 'gone' }],
    [overLimit(404), message, { kind: 'gone' }],
    [overLimit(429, { 'retry-after': '45' }), full, { kind: 'rate_limited', wait_seconds: 45 }],
    [overLimit(429, { 'retry-after': '45' }), history, { kind: 'rate_limited', wait_seconds: 45 }],
    [overLimit(429, { 'retry-after': '45' }), headers, { kind: 'rate_limited', wait_seconds: 45 }],
    [overLimit(400), paged, { kind: 'page_refused' }],
    [overLimit(401), full, { kind: 'not_reachable' }],
    // A 403's reasons are in its body, which is not read: not reachable.
    [overLimit(403), full, { kind: 'not_reachable' }],
    [overLimit(500), full, { kind: 'not_reachable' }],
    [overLimit(503), full, { kind: 'not_reachable' }],
    [overLimit(200), full, { kind: 'too_large' }],
    [overLimit(200), headers, { kind: 'not_reachable' }],
    [overLimit(200), message, { kind: 'not_reachable' }],
    [overLimit(200), { call: 'profile' }, { kind: 'not_reachable' }],
    // A good page of a list or of the history over its limit can be asked for smaller.
    [overLimit(200), history, { kind: 'too_large_page' }],
    [overLimit(200), paged, { kind: 'too_large_page' }],
    [overLimit(200), { call: 'list', after: 0, before: 10, page: null, size: 500 }, { kind: 'too_large_page' }],
  ];
  for (const [client, request, expected] of oversized) {
    assert.deepEqual(await client.mail('s', request), expected, JSON.stringify([request, expected]));
  }
  // No answer within the wait is not reachable.
  const silent = googleSignIn(async (request) => new Promise<Response>((_, reject) => request.signal.addEventListener('abort', () => reject(new Error('stopped')))), 50);
  assert.deepEqual(await silent.mail('s', { call: 'profile' }), { kind: 'not_reachable' });
});
