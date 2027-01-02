// Opt-in browser qualification. Run from the repository root after npm ci --ignore-scripts:
// node modules/app/test/sms-recovery-browser.ts "C:\Program Files\Google\Chrome\Application\chrome.exe"
// Pass the path to an installed Chromium browser. The test starts its own temporary
// profile and Northbank install. The cancelled case saves evidence under .wrangler/.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { madeUp, newFolder, REPOSITORY, startInstall } from '../../host/test/helpers/local-install.ts';
import { post, screen } from '../../host/test/helpers/ways.ts';
import { northbank } from './fixtures/northbank.ts';
import { seedNorthbank } from './try-diligent.ts';

const viewport = { width: 390, height: 844, mobile: true, deviceScaleFactor: 1 };
const timeout = 10_000;

async function until<T>(label: string, check: () => T | Promise<T>): Promise<T> {
  const deadline = Date.now() + timeout;
  do {
    const value = await check();
    if (value) return value;
    await delay(50);
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for ${label}`);
}

type Paused = {
  requestId: string;
  request: { url: string; postData?: string };
  responseStatusCode?: number;
  redirectedRequestId?: string;
};

async function openChrome(t: TestContext, executable: string, paused: (event: Paused) => Promise<void>) {
  const profile = newFolder('sms-browser');
  const browser = spawn(executable, [
    '--headless', '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
    '--disable-component-update', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank',
  ], { stdio: 'ignore', windowsHide: true });
  let launchError: Error | undefined;
  const stopped = new Promise<void>((resolve) => {
    browser.once('exit', () => resolve());
    browser.once('error', (error) => { launchError = error; resolve(); });
  });
  let socket: WebSocket | undefined;
  t.after(async () => {
    try {
      if (socket?.readyState === WebSocket.OPEN) {
        // Chromium can close the socket before acknowledging Browser.close.
        await send('Browser.close').catch(() => {});
        await Promise.race([stopped, delay(2_000, undefined, { ref: false })]);
      }
    } finally {
      socket?.close();
      if (browser.exitCode === null && browser.signalCode === null) browser.kill();
      await stopped;
    }
  });
  const port = await until('Chromium DevTools', async () => {
    if (launchError) throw launchError;
    if (browser.exitCode !== null) throw new Error(`Chromium exited with code ${browser.exitCode}`);
    const active = await readFile(path.join(profile, 'DevToolsActivePort'), 'utf8').catch(() => '');
    return Number(active.split('\n')[0]);
  });
  const pages = await (await fetch(`http://127.0.0.1:${port}/json/list`, {
    redirect: 'error', signal: AbortSignal.timeout(timeout),
  })).json() as
    { type: string; webSocketDebuggerUrl: string }[];
  const page = pages.find(({ type }) => type === 'page');
  assert.ok(page, 'Chromium opened a page');
  assert.equal(new URL(page.webSocketDebuggerUrl).origin, `ws://127.0.0.1:${port}`);
  const connection = socket = new WebSocket(page.webSocketDebuggerUrl);
  await until('the DevTools connection', () => connection.readyState === WebSocket.OPEN);

  const pending = new Map<number, (message: { error?: { message: string }; result?: unknown }) => void>();
  let id = 0;
  let pauseError: unknown;
  connection.addEventListener('message', (event) => {
    const message = JSON.parse(String(event.data));
    if (message.id !== undefined) pending.get(message.id)?.(message);
    if (message.method === 'Fetch.requestPaused') void paused(message.params).catch((error) => { pauseError = error; });
  });
  async function send<T = unknown>(method: string, params: object = {}): Promise<T> {
    if (pauseError && method !== 'Browser.close') throw pauseError;
    const command = ++id;
    const { promise, resolve, reject } = Promise.withResolvers<T>();
    const timer = setTimeout(() => reject(new Error(`DevTools did not answer ${method}`)), timeout);
    pending.set(command, ({ error, result }) => {
      if (error) reject(new Error(`${method}: ${error.message}`));
      else resolve(result as T);
    });
    try {
      connection.send(JSON.stringify({ id: command, method, params }));
      return await promise;
    } finally {
      clearTimeout(timer);
      pending.delete(command);
    }
  }
  connection.addEventListener('close', () => {
    for (const finish of pending.values()) finish({ error: { message: 'Chromium closed' } });
  });
  return send;
}

type SmsAnswer = { result: string; intent?: string; attempt?: string; state?: string; can_cancel?: boolean };

test('a signed-in owner recovers the original cancelled SMS at phone width', { timeout: 90_000 },
  (t) => recoverSms(t, 'cancelled'));
test('a signed-in owner sees an unknown SMS outcome when the phone claims during Cancel at phone width',
  { timeout: 90_000 }, (t) => recoverSms(t, 'claimed'));

async function recoverSms(t: TestContext, outcome: 'cancelled' | 'claimed') {
  const [executable] = process.argv.slice(2);
  assert.ok(executable, 'Pass the path to an installed Chrome or Chromium executable.');
  const install = await startInstall({ pretendGoogle: true, testEntry: 'modules/app/test/helpers/northbank-entry.ts',
    vars: { HOSTED_SMS: 'on' } });
  const password = madeUp('sms-recovery');
  const cancels: { intent: string; request_id: string }[] = [];
  const statuses: SmsAnswer[] = [];
  const signIns: string[] = [];
  const outside: string[] = [];
  let sendRequests = 0;
  let approval: SmsAnswer | undefined;
  let withheldReply: SmsAnswer | undefined;

  try {
    await seedNorthbank(install, password);
    let phone: ReturnType<typeof screen> | undefined;
    if (outcome === 'claimed') {
      const owner = screen(install);
      assert.equal((await owner.call('sign_in', { password })).result, 'signed_in');
      const devices = (await owner.call('capture_list')).devices as { id: string }[];
      assert.equal(devices.length, 1);
      const device = devices[0]!.id;
      const pairing = await owner.call('capture_pair_start', { device });
      assert.equal(pairing.result, 'pair_this');
      const { answer } = await post(install, 'capture_pair_finish', { code: pairing.code });
      assert.deepEqual([answer.result, answer.device, answer.line], ['paired', device, pairing.line]);
      assert.ok(typeof answer.token === 'string' && answer.token.length > 0);
      phone = screen(install, answer.token);
    }
    const cdp = await openChrome(t, executable, async ({ requestId, request, responseStatusCode, redirectedRequestId }) => {
      const url = new URL(request.url);
      if (redirectedRequestId) {
        await cdp('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' });
        throw new Error('The synthetic browser received an unexpected redirect.');
      }
      if (url.origin !== install.origin) {
        outside.push(url.origin);
        await cdp('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' });
        return;
      }
      const api = url.pathname;
      const cancel = api === '/api/text_send_cancel';
      if (responseStatusCode === undefined) {
        if (api === '/api/text_send') sendRequests += 1;
        if (cancel) {
          const { intent, request_id } = JSON.parse(request.postData ?? '{}');
          // Keep the first Cancel in flight without letting it reach the Worker.
          if (cancels.push({ intent, request_id }) === 1) return;
        }
        const interceptResponse = cancel || ['/api/sign_in', '/api/text_send', '/api/text_send_status'].includes(api);
        await cdp('Fetch.continueRequest', { requestId, interceptResponse });
        return;
      }

      const { body, base64Encoded } = await cdp<{ body: string; base64Encoded: boolean }>('Fetch.getResponseBody', { requestId });
      const { result, intent, attempt, state, can_cancel } = JSON.parse(base64Encoded ? Buffer.from(body, 'base64').toString('utf8') : body);
      if (api === '/api/sign_in') signIns.push(result);
      if (api === '/api/text_send') approval = { result, intent, attempt };
      if (api === '/api/text_send_status') statuses.push({ result, intent, attempt, state, can_cancel });
      if (cancel) {
        // Let the retry commit normally, but keep its answer from the page until teardown.
        withheldReply = { result, intent, state };
        return;
      }
      await cdp('Fetch.continueResponse', { requestId });
    });

    const evalPage = async <T,>(expression: string): Promise<T> => {
      const { result, exceptionDetails } = await cdp<{ result: { value: T }; exceptionDetails?: { text: string } }>(
        'Runtime.evaluate', { expression, returnByValue: true });
      assert.equal(exceptionDetails, undefined);
      return result.value;
    };
    const select = (selector: string) => `document.querySelector(${JSON.stringify(selector)})`;
    const button = (label: string, scope = '.sms-composer') =>
      `[...document.querySelectorAll(${JSON.stringify(`${scope} button`)})].find(b => b.innerText.trim() === ${JSON.stringify(label)})`;
    const hit = (target: string, label: string) => until(label, () => evalPage<{ x: number; y: number } | null>(`(() => {
      const el = ${target};
      if (!el || el.matches(':disabled') || !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return null;
      el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
      const rect = el.getBoundingClientRect();
      const x = rect.x + rect.width / 2, y = rect.y + rect.height / 2;
      return el.contains(document.elementFromPoint(x, y)) ? { x, y } : null;
    })()`));
    async function tap(target: string, label: string) {
      const point = await hit(target, label);
      await cdp('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
      await cdp('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    }
    const press = (label: string, scope?: string) => tap(button(label, scope), label);
    const smsState = (words: string) => until(words, () => evalPage<boolean>(`(() => {
      const line = document.querySelector('.sms-composer-status');
      return line?.checkVisibility() && line.innerText === ${JSON.stringify(words)};
    })()`));

    await cdp('Emulation.setDeviceMetricsOverride', viewport);
    await cdp('Emulation.setTouchEmulationEnabled', { enabled: true });
    await cdp('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
    await cdp('Page.navigate', { url: `${install.origin}/` });
    await tap(select('#walk-sign-in-password'), 'the Already set up password field');
    await cdp('Input.insertText', { text: password });
    await press('Sign in', '[data-step="signin"] form[data-operation="sign_in"]');
    assert.equal(await until('the browser sign-in response', () => signIns[0]), 'signed_in');
    assert.deepEqual(await evalPage<number[]>('[innerWidth, innerHeight]'), [viewport.width, viewport.height]);

    const reply = () => press('Reply by text', '[data-texts-reading]');
    await tap(select('[data-nav="texts"]'), 'Texts navigation');
    const conversation = `[...document.querySelectorAll('[data-texts-rows] a')].find(a => a.innerText.includes(${JSON.stringify(northbank.text.number)}))`;
    await tap(conversation, 'the existing Northbank text conversation');
    await reply();
    const textField = select('.sms-composer textarea[aria-label="Text message"]');
    await tap(textField, 'the text message field');
    await cdp('Input.insertText', { text: 'The fictional crew can stay through noon.' });
    await press('Review text');
    await press('Confirm and queue');
    const queued = await until('approval of the original intent', () => approval);
    assert.ok(queued?.result === 'accepted' && queued.intent && queued.attempt);
    const { intent, attempt } = queued;
    const queuedWords = 'The text is queued. The phone has not sent it yet.';
    await smsState(queuedWords);

    const cancel = 'Cancel queued text';
    const check = 'Check send status';
    const cancelled = 'The queued text was cancelled.';
    await press(cancel);
    const firstCancel = await until('the first Cancel request', () => cancels[0]);
    assert.equal(firstCancel.intent, intent);
    assert.match(firstCancel.request_id, /\S/);

    async function checkStatus(state: string, can_cancel: boolean) {
      const next = statuses.length;
      await tap(button(check), `${check} while Cancel is held`);
      assert.deepEqual(await until(`the ${state} status response`, () => statuses[next]),
        { result: 'found', intent, attempt, state, can_cancel });
    }
    if (phone) {
      assert.equal(await evalPage<boolean>(`Boolean((${button(cancel)})?.disabled)`), true);
      const original = { protocol: 2, intent, attempt };
      const read = await phone.call('text_send_read', original);
      assert.equal(read.result, 'read');
      const claim = await phone.call('text_send_claim', { ...original, digest: read.digest, part_count: 1 });
      assert.deepEqual({ result: claim.result, intent: claim.intent, attempt: claim.attempt },
        { result: 'claimed', intent, attempt });
      await smsState(queuedWords);
      await checkStatus('unknown', false);
      const unknown = 'Send status unknown — check your phone before sending again';
      await smsState(unknown);
      const cancelHidden = () => evalPage<boolean>(`Boolean((${button(cancel)})?.hidden)`);
      assert.equal(await cancelHidden(), true, 'Cancel is hidden after the claim');

      const nextWords = 'The fictional crew can return tomorrow.';
      await tap(textField, 'the text message field after the claim');
      await cdp('Input.insertText', { text: nextWords });
      await press('Review text');
      await until('the exact new text in the visible review', () => evalPage<boolean>(`(() => {
        const review = document.querySelector('.sms-composer-words');
        return review?.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
          review.innerText.endsWith(${JSON.stringify(`: ${nextWords}`)});
      })()`));
      assert.equal(await evalPage<boolean>(`(() => {
        const confirm = ${button('Confirm and queue')};
        return Boolean(confirm?.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
          confirm.matches(':disabled'));
      })()`), true, 'Confirm and queue is visible and disabled for the reviewed draft');
      await checkStatus('unknown', false);
      await smsState(unknown);
      assert.equal(await cancelHidden(), true, 'Cancel stays hidden after reviewing the new draft');
      assert.deepEqual(cancels, [firstCancel]);
      assert.equal(withheldReply, undefined);
    } else {
      const { product } = await cdp<{ product: string }>('Browser.getVersion');
      const outputRoot = path.join(REPOSITORY, '.wrangler');
      await mkdir(outputRoot, { recursive: true });
      const output = await mkdtemp(path.join(outputRoot, 'sms-recovery-'));
      async function screenshot(name: string) {
        const { data } = await cdp<{ data: string }>('Page.captureScreenshot', { format: 'png' });
        await writeFile(path.join(output, name), Buffer.from(data, 'base64'));
      }

      await checkStatus('queued', true);
      await press(cancel);
      assert.deepEqual(await until('the held reply after Cancel committed', () => withheldReply),
        { result: 'cancelled', intent, state: 'cancelled' });
      await smsState(queuedWords);
      await hit(button(check), `${check} while the committed reply is held`);
      await screenshot('cancel-response-held.png');
      await checkStatus('cancelled', false);
      await smsState(cancelled);
      await screenshot('cancelled.png');

      await press('Close');
      const reopened = statuses.length;
      await reply();
      await smsState(cancelled);
      assert.deepEqual(statuses[reopened], { result: 'found', intent, attempt, state: 'cancelled', can_cancel: false });
      assert.deepEqual(cancels, [firstCancel, firstCancel]);
      await writeFile(path.join(output, 'trace.json'), JSON.stringify({ product, viewport, signIns, sendRequests, approval,
        cancels, withheldReply, statuses, displayed: cancelled, reopened: true }, null, 2) + '\n');
      t.diagnostic(`Synthetic screenshots and trace in ${path.relative(REPOSITORY, output)}`);
    }
    assert.equal(sendRequests, 1);
    assert.deepEqual(signIns, ['signed_in']);
    assert.deepEqual(outside, []);
    const db = await install.database();
    const { results } = await db.prepare(
      'SELECT id AS intent, attempt, state, payload, claimed_ms IS NOT NULL AS claimed FROM effects_sms_items WHERE attempt IS NOT NULL').all();
    assert.deepEqual(results, [{ intent, attempt, state: outcome, payload: null, claimed: outcome === 'claimed' ? 1 : 0 }]);
    const sent = await db.prepare(`SELECT COUNT(*) AS count FROM sources_words AS w
      JOIN sources_messages AS m ON m.id = w.message WHERE m.kind = 'text' AND w.direction = 'out'`).all();
    assert.deepEqual(sent.results, [{ count: 0 }], 'The fixture records zero outbound texts');
  } finally {
    await install.close();
  }
}
