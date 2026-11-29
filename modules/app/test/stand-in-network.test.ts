// Where the stand-in page lets a request go, tested so that nothing could
// leave this PC even if its guard were broken. Two listeners on this PC's own
// loopback address are started here, counted here and closed here. One plays
// the test install a page is opened for, and answers every request with a
// redirect to the other. The other is "outside the install": a test passes
// only if it hears nothing. The page is the screen's own HTML with the
// screen's own script, as in `page.test.ts`, and the stand-in itself is in
// `helpers/stand-in-page.ts`.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, before, test } from 'node:test';
import { openPage } from './helpers/stand-in-page.ts';
import type { StandInPage } from './helpers/stand-in-page.ts';

type Listener = { origin: string; port: number; heard: string[]; close(): Promise<void> };

// A listener on this PC's loopback address that notes the path of every
// request it is sent and answers it with `status` and `headers`.
async function listen(answer: (path: string) => { status: number; headers: Record<string, string> }): Promise<Listener> {
  const heard: string[] = [];
  const server = createServer((request, response) => {
    heard.push(request.url ?? '');
    request.resume();
    const { status, headers } = answer(request.url ?? '');
    response.writeHead(status, headers).end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    port,
    heard,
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
    try {
      page.close();
    } catch {
      // The test has already failed, with the error below.
    }
    throw error;
  }
  assert.throws(() => page.close(), refusal);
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
