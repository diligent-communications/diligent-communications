import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { openPage } from './helpers/stand-in-page.ts';

const assets = new URL('../public/', import.meta.url);

test('Brief polls on a fixed cadence and fences pending review across visibility and route changes', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const first = Promise.withResolvers<void>();
  const requests: { name: string; proof?: string }[] = [];
  let offered = [{ action: 'sample', made_by_name: 'Test agent' }];
  const firstList = () => requests.filter(({ name }) => name === 'text_action_list').length;
  const server = createServer(async (request, response) => {
    const name = request.url!.split('/').at(-1)!;
    requests.push({ name, proof: request.headers['x-diligent-view-session'] as string | undefined });
    response.setHeader('content-type', 'application/json');
    if (name === 'whoami') {
      response.setHeader('x-diligent-view-session', 'synthetic-proof');
      response.setHeader('x-diligent-hosted-sms', 'v2');
    }
    const answers: Record<string, object> = {
      whoami: { result: 'you', signin: 'synthetic-owner' },
      brief_list: { result: 'brief', groups: [], lanes: [], counts: { brief: 0, waiting: 0, held: 0 } },
      text_action_list: { result: 'listed', actions: offered },
      text_action_get: { result: 'action', action: { id: 'sample', to: '+13605550131', text: 'Made-up proposal' } },
    };
    if (name === 'text_action_list' && firstList() === 1) await first.promise;
    response.end(JSON.stringify(answers[name] ?? { result: 'unavailable' }));
  }).listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const page = await openPage({
    html: await readFile(fileURLToPath(new URL('index.html', assets).href), 'utf8'),
    script: new URL('app.js', assets), hash: '#/', origin: 'http://127.0.0.1:' + address.port,
    headers: () => ({}),
  });
  try {
    const reads = () => page.requests.filter(({ operation }) => operation === 'text_action_list').length;
    await page.until(() => firstList() === 1, 'the original list is in flight');
    t.mock.timers.tick(30_000);
    assert.equal(reads(), 1);
    t.mock.timers.tick(30_000);
    assert.equal(reads(), 1);
    t.mock.timers.tick(5_000);
    first.resolve();
    await page.idle();
    const count = page.document.querySelector('[data-sms-pending-review]')!;
    assert.equal(count.hidden, false);
    assert.equal(count.textContent, 'Pending review (1)');
    const filter = count.parent!.querySelector('.filter')!;
    assert.equal(count.parent!.children[count.parent!.children.indexOf(filter) + 1], count);
    const field = filter.querySelector('input')!;
    const rows = page.document.querySelector('[data-scroll="rows"]')!;
    const briefReads = () => page.requests.filter(({ operation }) => operation === 'brief_list').length;
    const before = briefReads();
    field.value = 'Unsubmitted filter';
    rows.scrollTop = 72;
    field.focus();

    t.mock.timers.tick(24_999);
    assert.equal(reads(), 1);
    t.mock.timers.tick(1);
    await page.idle();
    assert.equal(reads(), 2);
    assert.equal(briefReads(), before);
    assert.equal(page.document.activeElement, field);
    assert.equal(field.value, 'Unsubmitted filter');
    assert.equal(rows.scrollTop, 72);

    await count.fire('click');
    const dialog = page.document.querySelector('[data-sms-pending-dialog]')!;
    const labeled = (label: string) => dialog.querySelectorAll('button').find((node) => node.textContent === label)!;
    await labeled('Review text from Test agent').fire('click');
    assert.match(dialog.textContent, /Made-up proposal/);
    assert.deepEqual(dialog.querySelectorAll('button').map(({ textContent }) => textContent), ['Back to proposed texts', 'Close']);
    await labeled('Close').fire('click');
    assert.equal(page.document.activeElement, count);

    await count.fire('click');
    const oldDialog = page.document.querySelector('[data-sms-pending-dialog]')!;
    const delayed = page.hold('text_action_get', 3_000);
    const detail = oldDialog.querySelectorAll('button').find(({ textContent }) => textContent === 'Review text from Test agent')!.fire('click');
    await delayed.reached;
    offered = [];
    page.goTogether('#/?show=waiting', '#/');
    delayed.release();
    await detail;
    await page.idle();
    assert.equal(page.document.querySelector('[data-sms-pending-dialog]'), null);
    assert.doesNotMatch(oldDialog.textContent, /Made-up proposal/);
    assert.equal(count.hidden, true);

    offered = [{ action: 'sample', made_by_name: 'Test agent' }];
    const stale = page.hold('text_action_list', 3_000);
    t.mock.timers.tick(30_000);
    await stale.reached;
    const beforeHide = reads();
    await page.windowEvent('pagehide', {});
    stale.release();
    await page.idle();
    t.mock.timers.tick(90_000);
    assert.equal(reads(), beforeHide);
    assert.equal(count.hidden, true);
    await page.windowEvent('pageshow', { persisted: true });
    await page.idle();
    assert.equal(reads(), beforeHide + 1);
    assert.equal(count.hidden, false);

    page.go('#/?show=waiting');
    await page.idle();
    const beforeWaiting = reads();
    t.mock.timers.tick(90_000);
    assert.equal(reads(), beforeWaiting);
    assert.ok(requests.filter(({ name }) => name.startsWith('text_')).every(({ proof }) => proof === 'synthetic-proof'));
  } finally {
    first.resolve();
    await page.windowEvent('pagehide', {});
    await page.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
