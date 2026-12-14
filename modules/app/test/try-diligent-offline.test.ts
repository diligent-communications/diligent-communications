import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { URL } from 'node:url';
import { Script, runInNewContext } from 'node:vm';

const htmlFile = readFileSync(new URL('./fixtures/Try-Diligent.html', import.meta.url));
const html = htmlFile.toString('utf8');
const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
assert.ok(script, 'The sample must have its inline browser script.');

function cspHash(source: string) {
  return "'sha256-" + createHash('sha256').update(source).digest('base64') + "'";
}

test('the pinned offline HTML preserves its assets, attribution and network restrictions', () => {
  assert.equal(createHash('sha256').update(htmlFile).digest('hex'),
    '87c2999544d91a3a2724020b6623c34fe308c1c2f40f85582f075a9a5047fe6b');
  const policy = html.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)">/)?.[1];
  assert.ok(policy);
  const styles = [...html.matchAll(/<style>([\s\S]*?)<\/style>/g)].map((match) => match[1]!);
  assert.equal(styles.length, 7, 'The grid, app, and sample styles keep their own boundaries.');
  assert.ok(html.indexOf(policy) < html.indexOf('<style>'));
  assert.deepEqual(policy.split('; '), [
    "default-src 'none'", `script-src ${cspHash(script)}`, `style-src ${styles.map(cspHash).join(' ')}`, 'img-src data:',
    "connect-src 'none'", "base-uri 'none'", "form-action 'none'", "frame-src 'none'", "object-src 'none'",
  ]);
  assert.doesNotThrow(() => new Script(script));

  const markup = html.replace(/<script>[\s\S]*?<\/script>|<style>[\s\S]*?<\/style>/g, '');
  const references = [...markup.matchAll(/\s(?:href|src|action|formaction|srcset|ping)="([^"]+)"/gi)].map((match) => match[1]!);
  assert.ok(references.includes('#/matter/pour?at=messages'));
  assert.ok(references.some((value) => value.startsWith('data:image/svg+xml;base64,')));
  assert.ok(references.every((value) => value.startsWith('#/') || value.startsWith('data:image/svg+xml;base64,')));
  const notices = markup.match(/<template id="asset-notices">([\s\S]*?)<\/template>/)?.[1];
  assert.ok(notices);
  for (const attribution of ['8883fd33a0517b68245e6e51fa46c37b72fd32d9', 'Apache License', 'modules/app/LICENSE-PRIMER',
    'Copyright (c) 2018 GitHub Inc.', 'modules/app/public/grid/LICENSE-tabulator', 'Copyright (c) 2015-2026 Oli Folkerd']) {
    assert.ok(notices.includes(attribution), attribution);
  }
});

type SampleAnswer = { result: string; description?: string; matter?: { notes: string; state: string }; counts?: { brief: number; waiting: number } };
type Click = { target: { closest: () => { getAttribute: () => string } }; preventDefault: () => void };

function openOfflineTransport() {
  // Exercise the actual adapter embedded in the snapshot. This test uses no
  // renderer or current app input, so it also runs from a shallow checkout.
  const transport = script!.match(/\n(const northbank = [\s\S]*?)\nconst moduleByName = Object\.create\(null\);/)?.[1];
  assert.ok(transport);
  const events = new Map<string, (event: Click) => void>();
  const badges = { brief: { textContent: '3' }, waiting: { textContent: '0' } };
  let reset: (() => void) | undefined;
  let reloads = 0;
  const location = { hash: '#/matter/pour', reload: () => { reloads += 1; } };
  const trialResponse = runInNewContext(`${transport}\ntrialResponse`, {
    Response, structuredClone, location,
    window: { history: { replaceState: (_state: unknown, _title: string, hash: string) => { location.hash = hash; } } },
    document: {
      addEventListener: (name: string, handler: (event: Click) => void) => events.set(name, handler),
      querySelector: (selector: string) => {
        if (selector === '[data-nav-count="brief"]') return badges.brief;
        if (selector === '[data-nav-count="waiting"]') return badges.waiting;
        assert.equal(selector, '[data-trial-reset]');
        return { addEventListener: (_name: string, handler: () => void) => { reset = handler; } };
      },
    },
    fetch: () => assert.fail('The offline transport attempted a network request.'),
  }) as (path: string, init: { body: string }) => Response;
  return {
    badges: () => [badges.brief.textContent, badges.waiting.textContent],
    async call(operation: string, input: Record<string, unknown> = {}): Promise<SampleAnswer> {
      return await trialResponse(`/api/${operation}`, { body: JSON.stringify(input) }).json() as SampleAnswer;
    },
    blocks(href: string, event: string) {
      let blocked = false;
      events.get(event)!({ target: { closest: () => ({ getAttribute: () => href }) }, preventDefault: () => { blocked = true; } });
      return blocked;
    },
    reset() {
      assert.ok(reset);
      reset();
      assert.deepEqual([location.hash, reloads], ['#/', 1]);
    },
  };
}

test('offline sources, Notes, Waiting and reset use the sample while live operations are refused', async () => {
  const sample = openOfflineTransport();
  const counts = async () => ({ ...(await sample.call('brief_list')).counts });
  assert.deepEqual(await counts(), { brief: 3, waiting: 0 });
  for (const [message, expected] of [
    ['northbank-concrete', 'standby charge is $1,800'], ['northbank-crew', 'if we get a decision by 7:20'],
    ['northbank-inspection', 'Approval is still pending'],
  ]) {
    const answer = await sample.call('source_open', { message });
    assert.equal(answer.result, 'offline_copy');
    assert.ok(answer.description?.includes(expected));
  }
  for (const operation of ['sign_in', 'account_connect_start', 'mail_send', 'text_add', 'github_issue_create']) {
    assert.equal((await sample.call(operation)).result, 'offline_only', operation);
  }
  for (const event of ['click', 'auxclick']) {
    assert.equal(sample.blocks('https://mail.google.com/', event), true);
    assert.equal(sample.blocks('#/mail', event), true);
    assert.equal(sample.blocks('#/matter/pour?at=messages', event), false);
  }
  const notes = 'If dispatch holds 10:00, confirm by 7:20.';
  assert.equal((await sample.call('matter_edit', { matter: 'pour', version: 1, notes, request_id: 'note' })).result, 'changed');
  assert.equal((await sample.call('matter_set_state', { matter: 'pour', to: 'waiting', request_id: 'wait' })).result, 'changed');
  assert.deepEqual(sample.badges(), ['2', '1'], 'a waiting change paints both counts before any list read');
  assert.deepEqual(await counts(), { brief: 2, waiting: 1 });
  assert.equal((await sample.call('matter_set_state', { matter: 'pour', to: 'open', request_id: 'open' })).result, 'changed');
  assert.deepEqual(sample.badges(), ['3', '0'], 'the reverse change paints both counts before any list read');
  assert.deepEqual(await counts(), { brief: 3, waiting: 0 });
  // A replay returns its original receipt but does not reapply the mutation.
  assert.equal((await sample.call('matter_set_state', { matter: 'pour', to: 'waiting', request_id: 'wait' })).result, 'changed');
  assert.deepEqual(sample.badges(), ['3', '0']);
  assert.equal((await sample.call('matter_get', { matter: 'pour' })).matter?.notes, notes);
  sample.reset();
  const reloaded = openOfflineTransport();
  assert.deepEqual(reloaded.badges(), ['3', '0']);
  assert.deepEqual({ ...(await reloaded.call('brief_list')).counts }, { brief: 3, waiting: 0 });
  assert.equal((await reloaded.call('matter_get', { matter: 'pour' })).matter?.notes, '');
});
