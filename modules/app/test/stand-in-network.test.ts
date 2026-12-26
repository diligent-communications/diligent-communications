// Where the stand-in page lets a request go, tested so that nothing could
// leave this PC even if its guard were broken. Two listeners on this PC's own
// loopback address are started here, counted here and closed here. One plays
// the test install a page is opened for, and answers every request with a
// redirect to the other. The other is "outside the install": a test passes
// only if it hears nothing. The page is the screen's own HTML with the
// screen's own script, as in `page.test.ts`, and the stand-in itself is in
// `helpers/stand-in-page.ts`. Each `fetch` called here is the stand-in page's
// own, which is what is tested, so this file is listed in host's routes test
// as one that calls a fetch of its own.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, before, test } from 'node:test';
import { openPage } from './helpers/stand-in-page.ts';
import type { StandInPage } from './helpers/stand-in-page.ts';

type Listener = {
  origin: string;
  port: number;
  heard: string[];
  // Holds the answer to the next request this listener hears until
  // `release` is called. `reached` settles when that request has come.
  holdNext(): { reached: Promise<void>; release(): void };
  close(): Promise<void>;
};

// A listener on this PC's loopback address that notes the path of every
// request it is sent and answers it with `status` and `headers`.
async function listen(answer: (path: string) => { status: number; headers: Record<string, string> }): Promise<Listener> {
  const heard: string[] = [];
  let held: { arrive(): void; gate: Promise<void> } | undefined;
  const server = createServer(async (request, response) => {
    heard.push(request.url ?? '');
    request.resume();
    const mine = held;
    if (mine !== undefined) {
      held = undefined;
      mine.arrive();
      await mine.gate;
    }
    const { status, headers } = answer(request.url ?? '');
    response.writeHead(status, headers).end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    port,
    heard,
    holdNext() {
      let arrive!: () => void;
      let release!: () => void;
      const reached = new Promise<void>((resolve) => (arrive = resolve));
      const gate = new Promise<void>((resolve) => (release = resolve));
      held = { arrive, gate };
      return { reached, release };
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

let outside: Listener;
let install: Listener;

before(async () => {
  outside = await listen(() => ({ status: 204, headers: {} }));
  install = await listen((asked) => ({ status: 302, headers: { location: `${outside.origin}${asked}` } }));
});

after(async () => {
  await install?.close();
  await outside?.close();
});

const publicFolder = path.join(import.meta.dirname, '..', 'public');

async function openAgainstInstall(): Promise<StandInPage> {
  return openPage({
    html: await readFile(path.join(publicFolder, 'index.html'), 'utf8'),
    script: pathToFileURL(path.join(publicFolder, 'app.js')),
    hash: '#/matter/m1',
    origin: install.origin,
    headers: () => ({ origin: install.origin }),
  });
}

// Waits, without the page's `until`, which would fail at the first refusal,
// for the screen to say the matter could not be loaded: what it says when the
// install did not answer.
async function shownAsUnanswered(page: StandInPage): Promise<void> {
  const state = page.document.querySelector('[data-matter-state]')!;
  for (let looks = 0; state.textContent !== 'The matter could not be loaded.'; looks += 1) {
    assert.ok(looks < 12_000, 'the screen says the matter could not be loaded');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

// Runs `body` with a page open, and then checks that closing the page fails
// the test, saying what was refused.
async function closingFails(body: (page: StandInPage) => Promise<void>, refusal: RegExp): Promise<void> {
  const page = await openAgainstInstall();
  try {
    await body(page);
  } catch (error) {
    await page.close().catch(() => {
      // The test has already failed, with the error below.
    });
    throw error;
  }
  await assert.rejects(page.close(), refusal);
}

const REDIRECT_REFUSED = /refused to follow a redirect from http:\/\/127\.0\.0\.1:\d+\/api\/\w+ to "http:\/\/127\.0\.0\.1:\d+\/api\/\w+": it never follows one/;

test("the screen's own request is answered with a redirect: it is not followed, the screen shows an install that did not answer, and closing the page fails the test", async () => {
  const heardBefore = install.heard.length;
  await closingFails(async (page) => {
    await shownAsUnanswered(page);
    // The screen's request reached the install, and its redirect was refused.
    assert.ok(install.heard.slice(heardBefore).includes('/api/matter_get'));
    assert.deepEqual(outside.heard, [], 'nothing reached outside the install');
    assert.ok(page.refused.length > 0 && page.refused.every((message) => REDIRECT_REFUSED.test(message)), page.refused.join('\n'));
  },/refused \d+ requests? while it was open\. The first: The stand-in page refused to follow a redirect/);
  assert.deepEqual(outside.heard, []);
});

test('whoever makes a request: one for outside the install is refused before it is sent, and a redirect from the install is refused and not followed, even when asked for', async () => {
  await closingFails(async (page) => {
    await shownAsUnanswered(page);
    // The screen's own refusal is tested above. It is taken away, so that
    // what follows is all this test's own.
    page.refused.length = 0;
    const sentBefore = page.sent();
    const heardBefore = install.heard.length;

    // For outside the install: a path that resolves to it, as the script
    // would send one, and its address in full, as a URL and as a Request.
    const away = `${outside.origin}/api/whoami`;
    for (const target of [`//127.0.0.1:${outside.port}/api/whoami`, away, new URL(away), new Request(away, { method: 'POST', body: '{}' })]) {
      await assert.rejects(fetch(target, target instanceof Request ? {} : { method: 'POST', body: '{}' }), /refused a request to .*: it sends only to the test install at /);
    }
    assert.equal(page.sent(), sentBefore, 'nothing was sent');
    assert.equal(install.heard.length, heardBefore);

    // For the install, which answers with a redirect: a path, as the script
    // sends, and its address in full, as text and as a Request. Each asks for
    // a redirect to be followed.
    const own = `${install.origin}/api/whoami`;
    for (const target of ['/api/whoami', own, new Request(own, { method: 'POST', body: '{}', redirect: 'follow' })]) {
      await assert.rejects(fetch(target, target instanceof Request ? {} : { method: 'POST', body: '{}', redirect: 'follow' }), REDIRECT_REFUSED);
    }
    assert.equal(page.sent(), sentBefore + 3);
    assert.deepEqual(install.heard.slice(heardBefore), ['/api/whoami', '/api/whoami', '/api/whoami'], 'each was sent to the install, which answered with a redirect');
    assert.deepEqual(outside.heard, [], 'nothing reached outside the install');
    assert.equal(page.refused.length, 7);

    // A test that then waits for the page fails at once, with what was refused first.
    await assert.rejects(page.until(() => false, 'something that never comes'), /refused a request to "\/\/127\.0\.0\.1:\d+\/api\/whoami".*The test was waiting for something that never comes/);
  }, /refused 7 requests while it was open\. The first: The stand-in page refused a request to "\/\/127\.0\.0\.1:/);
  assert.deepEqual(outside.heard, []);
});

test('what is sent is the address that was checked, not what was given: a path without its leading slash goes to the install', async () => {
  await closingFails(async (page) => {
    await shownAsUnanswered(page);
    page.refused.length = 0;
    const heardBefore = install.heard.length;
    // Checked against the install, `api/whoami` is the install's /api/whoami.
    // Given as it is, it is no address at all, and could not be sent.
    await assert.rejects(fetch('api/whoami', { method: 'POST', body: '{}' }), REDIRECT_REFUSED);
    assert.deepEqual(install.heard.slice(heardBefore), ['/api/whoami'], 'it was sent to the install');
    assert.deepEqual(outside.heard, []);
  }, /refused 1 request while it was open\. The first: The stand-in page refused to follow a redirect from http:\/\/127\.0\.0\.1:\d+\/api\/whoami/);
});

test("closing the page waits for a request still in the air: the screen's request is redirected after the close began, and the close fails on it", async () => {
  const page = await openAgainstInstall();
  await shownAsUnanswered(page);
  page.refused.length = 0;
  // The install holds its answer to the next request: the screen's, made
  // again with its Try again button.
  const held = install.holdNext();
  await page.document.querySelector('[data-matter] button')!.fire('click');
  await held.reached;
  assert.deepEqual(page.refused, [], 'nothing is refused yet');
  // The page is closed while the request is in the air, and only then does
  // the install answer, with a redirect.
  const closing = page.close();
  held.release();
  await assert.rejects(closing, /refused 1 request while it was open\. The first: The stand-in page refused to follow a redirect from http:\/\/127\.0\.0\.1:\d+\/api\/matter_get/);
  assert.deepEqual(outside.heard, [], 'nothing reached outside the install');
});

test('closing waits for the body of an answer, so the script finishes drawing before the page is gone', async () => {
  const body = JSON.stringify({ result: 'unknown_matter', description: 'No such matter.' });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let headersSent!: () => void;
  const headersOut = new Promise<void>((resolve) => {
    headersSent = resolve;
  });
  let first = true;
  const server = createServer((request, response) => {
    request.resume();
    if (!first) {
      response.writeHead(200, { 'content-type': 'application/json' }).end(body);
      return;
    }
    first = false;
    response.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
    response.flushHeaders();
    headersSent();
    void gate.then(() => response.end(body));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const origin = `http://127.0.0.1:${port}`;
  const page = await openPage({
    html: await readFile(path.join(publicFolder, 'index.html'), 'utf8'),
    script: pathToFileURL(path.join(publicFolder, 'app.js')),
    hash: '#/matter/m1',
    origin,
    headers: () => ({ origin }),
  });
  // The look for the draw stops when the test ends, and after 60 seconds.
  let stop = false;
  try {
    // The headers have reached the client: the stand-in is already waiting
    // on the rest of this answer, and the matter is not drawn yet.
    await headersOut;
    assert.ok(page.sent() >= 1);
    assert.equal(page.document.textContent.includes('No such matter.'), false);
    let closed = false;
    const closing = page.close().then(() => {
      closed = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(closed, false, 'close stays pending while the body is held');
    release();
    const started = Date.now();
    let drawn = false;
    while (!stop && !closed && Date.now() - started <= 60_000) {
      if (page.document.textContent.includes('No such matter.')) {
        drawn = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(drawn, true, 'the matter is drawn before the page is closed');
    await closing;
    assert.deepEqual(page.failures, []);
  } finally {
    stop = true;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('a request released after the close timed out fails that page, and the next page is untouched', async () => {
  const pending: (() => void)[] = [];
  let answerNow = false;
  const server = createServer((request, response) => {
    request.resume();
    const url = request.url ?? '';
    if (url === '/api/whoami') {
      response.writeHead(200, {
        'content-type': 'application/json',
        'x-diligent-view-session': 'fixture-view',
      }).end(JSON.stringify({ result: 'you', signin: 'fixture-signin' }));
      return;
    }
    const minutes = answerNow ? 45 : 15;
    const payload = url.includes('agent_list')
      ? { result: 'listed', agents: [] }
      : { result: 'settings', settings: { handover_level: 'off', mail_check_minutes: minutes, lanes: [], mail_look_back_days: 7 } };
    const send = (): void => {
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(payload));
    };
    if (answerNow) {
      send();
      return;
    }
    pending.push(send);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const origin = `http://127.0.0.1:${port}`;
  const html = await readFile(path.join(publicFolder, 'index.html'), 'utf8');
  const script = pathToFileURL(path.join(publicFolder, 'app.js'));
  // Settings asks the screen's width, as a browser answers it: a wide screen.
  const wide = (query: string) => query.startsWith('(min-width');
  const first = await openPage({ html, script, hash: '#/settings', origin, headers: () => ({ origin }), media: wide });
  let second: StandInPage | undefined;
  try {
    await first.until(() => pending.length >= 2, 'the Settings requests reached the server');
    await assert.rejects(first.close(50), /waited 50 milliseconds, when it was closed, for \d+ requests? still in the air/);
    answerNow = true;
    second = await openPage({ html, script, hash: '#/settings', origin, headers: () => ({ origin }), media: wide });
    await second.until(() => second!.document.textContent.includes('every 45 minutes'), 'the second page drawn');
    await second.idle();
    const text = second.document.textContent;
    for (const send of pending.splice(0)) {
      send();
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(second.document.textContent, text, 'the second page is untouched');
    assert.equal(second.document.textContent.includes('every 15 minutes'), false);
    assert.deepEqual(second.failures, []);
    assert.ok(
      first.failures.some((failure) => failure instanceof Error && failure.message.includes('already closed')),
      'the late answer is a failure of the first page',
    );
  } finally {
    answerNow = true;
    for (const send of pending.splice(0)) {
      send();
    }
    if (second !== undefined) {
      await second.close().catch(() => {});
    }
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('the wait at close has a deadline: a request that does not settle fails the close, saying what it waited for', async () => {
  const page = await openAgainstInstall();
  await shownAsUnanswered(page);
  page.refused.length = 0;
  const held = install.holdNext();
  const request = fetch('/api/whoami', { method: 'POST', body: '{}' });
  await held.reached;
  try {
    await assert.rejects(page.close(50), /waited 50 milliseconds, when it was closed, for 1 request still in the air: \/api\/whoami\./);
  } finally {
    held.release();
    await request.catch(() => {});
  }
  assert.deepEqual(outside.heard, []);
});
