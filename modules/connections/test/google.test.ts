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
