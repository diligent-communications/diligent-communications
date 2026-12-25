import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { URL } from 'node:url';
import type { Answer } from '../../../contracts/operation.ts';
import { standInIndexedDB } from '../../app/test/helpers/stand-in-indexeddb.ts';
import { openPage } from '../../app/test/helpers/stand-in-page.ts';
import type { PageNode } from '../../app/test/helpers/stand-in-page.ts';
import { standInWebLocks } from '../../app/test/helpers/stand-in-web-locks.ts';
import { madeUp, madeUpKey, startInstall } from './helpers/local-install.ts';
import { screen } from './helpers/ways.ts';

const HOSTED = 'https://diligent.example';
const recipient = '+13605550131';
const htmlPath = new URL('../../app/public/index.html', import.meta.url);
const scriptUrl = new URL('../../app/public/app.js', import.meta.url);

function matchesWidth(query: string, width: number) {
  const match = /\((min|max)-width:\s*(\d+)px\)/.exec(query);
  return match !== null && (match[1] === 'min' ? width >= Number(match[2]) : width <= Number(match[2]));
}

async function openHostedPage(install: Awaited<ReturnType<typeof startInstall>>, cookie: string | (() => string),
  hash: string, width: number, indexedDB = standInIndexedDB(), extraWindow: Record<string, unknown> = {}) {
  const html = await readFile(htmlPath, 'utf8');
  // The stand-in page sends to options.origin. The bridge hands each request to
  // the test harness so the Worker sees the non-local https://diligent.example
  // origin instead of reaching the network.
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (target: unknown, init?: RequestInit) => {
    const request = target instanceof Request ? target : new Request(new URL(String(target), HOSTED), init);
    if (new URL(request.url).origin !== HOSTED) return originalFetch(target as never, init);
    const headers: Record<string, string> = {};
    request.headers.forEach((value, name) => { headers[name] = value; });
    const body = request.method === 'GET' || request.method === 'HEAD' ? undefined : await request.text();
    return install.arriveAt(request.url, { method: request.method, headers, ...(body === undefined ? {} : { body }) });
  }) as typeof fetch;
  try {
    const page = await openPage({
      html, script: scriptUrl, origin: HOSTED, hash,
      media: (query) => matchesWidth(query, width),
      window: { indexedDB, navigator: { locks: standInWebLocks() }, ...extraWindow },
      headers: () => ({ origin: HOSTED, 'sec-fetch-site': 'same-origin', cookie: typeof cookie === 'function' ? cookie() : cookie }),
    });
    return {
      page,
      async close() {
        try { await page.close(); } finally { globalThis.fetch = originalFetch; }
      },
    };
  } catch (error) {
    globalThis.fetch = originalFetch;
    throw error;
  }
}

function tabStorage() {
  const kept = new Map<string, string>();
  return {
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, value: string) => { kept.set(key, String(value)); },
    removeItem: (key: string) => { kept.delete(key); },
  };
}

async function hostedPostResponse(install: Awaited<ReturnType<typeof startInstall>>, operation: string,
  input: Record<string, unknown>, headers: Record<string, string>) {
  const response = await install.arriveAt(`${HOSTED}/api/${operation}`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(input),
  });
  return { answer: await response.json() as Answer, response };
}

async function hostedPost(install: Awaited<ReturnType<typeof startInstall>>, operation: string,
  input: Record<string, unknown>, headers: Record<string, string>): Promise<Answer> {
  return (await hostedPostResponse(install, operation, input, headers)).answer;
}

function composerButton(page: { document: { querySelectorAll(selector: string): PageNode[] } }, label: string) {
  return page.document.querySelectorAll('.sms-composer button')
    .find((node) => node.textContent === label && (!('disabled' in node) || !(node as unknown as { disabled: boolean }).disabled));
}

async function press(page: { document: { querySelectorAll(selector: string): PageNode[] }; until(check: () => boolean, what: string): Promise<void> }, label: string) {
  await page.until(() => composerButton(page, label) !== undefined, label);
  await composerButton(page, label)!.fire('click');
}

async function queueFromComposer(page: {
  document: { querySelector(selector: string): PageNode | null; querySelectorAll(selector: string): PageNode[] };
  until(check: () => boolean, what: string): Promise<void>;
}, line: string, words: string) {
  const toSelector = '.sms-composer select[aria-label="To"]';
  await page.until(() => page.document.querySelector(toSelector) !== null, 'recipient choices');
  const to = page.document.querySelector(toSelector)!;
  const recipientOption = to.querySelectorAll('option').find((option) => option.textContent.includes(recipient));
  assert.ok(recipientOption, 'the captured recipient is shown');
  to.value = recipientOption.value;
  await to.fire('change');
  const from = page.document.querySelector('.sms-composer select[aria-label="From"]')!;
  assert.ok(from.querySelectorAll('option').some((option) => option.value === line), 'the paired sending line is shown');
  from.value = line;
  await from.fire('change');
  const draft = page.document.querySelector('.sms-composer textarea')!;
  draft.value = words;
  await draft.fire('input');
  await press(page, 'Review text');
  await press(page, 'Send');
  await page.until(() => page.document.querySelector('.sms-composer-status')?.textContent.includes('Queued') === true,
    'queued status in the hosted composer');
}

async function startHostedScreen(t: TestContext, label: string) {
  const install = await startInstall({ vars: { SIGN_IN_KEY: madeUpKey() } });
  t.after(() => install.close());
  const owner = screen(install);
  const password = madeUp('password');
  assert.equal((await owner.call('password_set', { code: install.setupCode, password })).result, 'set');
  const cookie = Array.from(owner.cookies, ([name, value]) => `${name}=${value}`).join('; ');
  const db = await install.database();
  const started = await owner.call('capture_pair_start', { name: `Hosted screen ${label}`, kind: 'phone' });
  assert.equal(started.result, 'pair_this', JSON.stringify(started));
  const finished = await owner.call('capture_pair_finish', { code: started.code });
  assert.equal(finished.result, 'paired', JSON.stringify(finished));
  const line = String(finished.line);
  const token = String(finished.token);
  const device = screen(install, token);
  const happenedAt = new Date(Date.now() - 1_000).toISOString();
  const seedText = async (thread: string, words: string, providerId: string) => {
    const added = await device.call('text_add', {
      line, provider_id: providerId, thread, via: 'sms', direction: 'in', happened_at: happenedAt,
      with: recipient, sender: recipient, words, attachments: 0,
    });
    assert.equal(added.result, 'added', JSON.stringify(added));
    return String(added.message);
  };
  const linkMatter = async (matter: string, message: string, title: string, quote: string) => {
    await db.prepare(`INSERT INTO brief_matters (id, version, kind, lane, title, next_action, owed_by, summary, latest_update, timing, state, main_action, notes, set_by_you, made_at)
      VALUES (?, 1, 'reply', 'Fixture', ?, '', '', '', '', '', 'open', 'reply', '', '[]', ?)`).bind(matter, title, happenedAt).run();
    await db.prepare(`INSERT INTO links (id, kind, matter, message, person, state, made_by, made_at, quote, sender, sent_at)
      VALUES (?, 'message', ?, ?, NULL, 'active', 'you', ?, ?, ?, ?)`).bind(`link-${matter}`, matter, message, happenedAt, quote, recipient, happenedAt).run();
  };
  return { install, owner, cookie, password, db, line, token, device, happenedAt, seedText, linkMatter };
}

test('the hosted production entry shows the owner SMS composer at both widths', async (t) => {
  for (const width of [390, 1440]) {
    await t.test(`${width}px composer, preview, queue and proposal review`, async (subtest) => {
      const f = await startHostedScreen(subtest, String(width));
      const thread = `hosted-screen-thread-${width}`;
      const message = await f.seedText(thread, 'Can you send the hosted plans?', `hosted-screen-source-${width}`);
      const matter = `hostedmatter${width}`;
      await f.linkMatter(matter, message, 'Hosted reply by text', 'Can you send the hosted plans?');

      const proposalThread = `hosted-proposal-thread-${width}`;
      const proposalMessage = await f.seedText(proposalThread, 'Please review the proposal.', `hosted-proposal-source-${width}`);
      const proposalMatter = `hostedmatterb${width}`;
      await f.linkMatter(proposalMatter, proposalMessage, 'Hosted waiting proposal', 'Please review the proposal.');

      const call = await f.device.call('call_add', {
        line: f.line, provider_id: `hosted-screen-call-${width}`, happened_at: f.happenedAt,
        direction: 'in', via: 'missed', number: recipient,
      });
      assert.equal(call.result, 'added', JSON.stringify(call));

      // A Brief text message: open the composer, preview, choose, queue and read status.
      const brief = await openHostedPage(f.install, f.cookie, `#/matter/${matter}`, width);
      try {
        const { page } = brief;
        await page.until(() => page.document.querySelector('.message .sms-reply button') !== null, 'Brief text reply control');
        const replyButton = page.document.querySelector('.message .sms-reply button')!;
        assert.equal(replyButton.textContent, 'Reply by text');
        await replyButton.fire('click');
        await page.until(() => page.document.querySelector('.sms-composer') !== null, 'Brief SMS composer');
        await queueFromComposer(page, f.line, `Hosted reply at ${width}px.`);

        assert.ok(page.requests.some(({ operation }) => operation === 'text_send_preview'));
        assert.ok(page.requests.some(({ operation }) => operation === 'text_send'));
        assert.ok(page.requests.some(({ operation }) => operation === 'sms_inspect'));
        assert.equal(page.requests.some(({ operation }) => operation.startsWith('local_sms_')), false,
          'the hosted production entry must not call simulator-only operations');
        const outbox = (await f.db.prepare('SELECT intent, status FROM effects_sms_outbox ORDER BY intent').all<{ intent: string; status: string }>()).results;
        assert.equal(outbox.length, 1);
        assert.equal(JSON.parse(outbox[0]!.status).state, 'queued');
        assert.equal(JSON.parse(outbox[0]!.status).line, f.line);
      } finally {
        await brief.close();
      }

      // A Texts conversation shows the same production control and preview.
      const texts = await openHostedPage(f.install, f.cookie, `#/texts?open_line=${f.line}&thread=${thread}`, width);
      try {
        const { page } = texts;
        await page.until(() => page.document.querySelector('[data-texts-messages] .sms-reply button') !== null, 'Texts reply control');
        await page.document.querySelector('[data-texts-messages] .sms-reply button')!.fire('click');
        await page.until(() => page.document.querySelector('.sms-composer') !== null, 'Texts SMS composer');
        assert.equal(page.document.querySelector('.sms-composer h2')?.textContent, 'Reply by text');
        await page.until(() => page.requests.some(({ operation, input }) =>
          operation === 'text_send_preview' && (input as { origin?: string }).origin === 'conversation'), 'Texts preview');
        await queueFromComposer(page, f.line, `Hosted Texts reply at ${width}px.`);
        assert.equal(page.requests.some(({ operation }) => operation.startsWith('local_sms_')), false);
        assert.equal((await f.db.prepare('SELECT COUNT(*) AS n FROM effects_sms_outbox').all<{ n: number }>()).results[0]!.n, 2);
      } finally {
        await texts.close();
      }

      // A call shows the New text composer and previews from that call.
      const calls = await openHostedPage(f.install, f.cookie, `#/calls/${String(call.message)}`, width);
      try {
        const { page } = calls;
        await page.until(() => page.document.querySelector('[data-view="calls"] .sms-reply button') !== null, 'Call reply control');
        await page.document.querySelector('[data-view="calls"] .sms-reply button')!.fire('click');
        await page.until(() => page.document.querySelector('.sms-composer') !== null, 'Call SMS composer');
        assert.equal(page.document.querySelector('.sms-composer h2')?.textContent, 'New text');
        await page.until(() => page.requests.some(({ operation, input }) =>
          operation === 'text_send_preview' && (input as { origin?: string }).origin === 'call'), 'Call preview');
        await queueFromComposer(page, f.line, `Hosted Call reply at ${width}px.`);
        assert.equal(page.requests.some(({ operation }) => operation.startsWith('local_sms_')), false);
        assert.equal((await f.db.prepare('SELECT COUNT(*) AS n FROM effects_sms_outbox').all<{ n: number }>()).results[0]!.n, 3);
      } finally {
        await calls.close();
      }

      // A named Act agent's proposal: list, read, approve, then list, read and deny another.
      const created = await f.owner.call('agent_create', { name: `Hosted screen agent ${width}`, level: 'prepare' });
      assert.equal(created.result, 'created', JSON.stringify(created));
      const agentId = String((created.agent as { id: string }).id);
      const raised = await f.owner.call('agent_set', { agent: agentId, level: 'act' });
      assert.equal(raised.result, 'act_granted', JSON.stringify(raised));
      const agentToken = String(raised.token);
      const agentHeaders = { authorization: `Bearer ${agentToken}` };
      const words = `Agent proposes this hosted text at ${width}px.`;
      const prepared = await hostedPost(f.install, 'text_action_prepare', {
        request_id: crypto.randomUUID(),
        origin: 'brief_text', matter: proposalMatter, message: proposalMessage, text: words,
      }, agentHeaders);
      assert.equal(prepared.result, 'prepared', JSON.stringify(prepared));
      const actionId = String(prepared.action);

      const approvePage = await openHostedPage(f.install, f.cookie, `#/matter/${proposalMatter}`, width);
      try {
        const { page } = approvePage;
        await page.until(() => page.document.querySelector('.message .sms-reply button') !== null, 'proposal reply control');
        await page.document.querySelector('.message .sms-reply button')!.fire('click');
        await page.until(() => page.document.querySelector('.sms-waiting')?.textContent.includes(words) === true,
          'the waiting agent proposal');
        assert.ok(page.requests.some(({ operation }) => operation === 'text_action_list'));
        assert.ok(page.requests.some(({ operation }) => operation === 'text_action_get'));
        await press(page, 'Approve text');
        await page.until(() => page.document.querySelector('.sms-composer-status')?.textContent.includes('Queued') === true,
          'the approved proposal status');
        const decided = (await f.db.prepare('SELECT decision, payload, submitted_intent FROM effects_text_actions WHERE id = ?')
          .bind(actionId).all<{ decision: string; payload: string; submitted_intent: string | null }>()).results[0]!;
        assert.equal(decided.decision, 'approved');
        assert.equal(decided.payload, '{}');
        assert.ok(decided.submitted_intent);
        assert.deepEqual((await f.db.prepare('SELECT COUNT(*) AS n FROM effects_sms_outbox WHERE intent = ?')
          .bind(decided.submitted_intent).all()).results, [{ n: 1 }]);
      } finally {
        await approvePage.close();
      }

      const deniedWords = `Agent proposes this denied text at ${width}px.`;
      const preparedDeny = await hostedPost(f.install, 'text_action_prepare', {
        request_id: crypto.randomUUID(),
        origin: 'brief_text', matter: proposalMatter, message: proposalMessage, text: deniedWords,
      }, agentHeaders);
      assert.equal(preparedDeny.result, 'prepared', JSON.stringify(preparedDeny));
      const denyActionId = String(preparedDeny.action);
      const beforeDeny = (await f.db.prepare('SELECT COUNT(*) AS n FROM effects_sms_outbox').all<{ n: number }>()).results[0]!.n;
      const denyPage = await openHostedPage(f.install, f.cookie, `#/matter/${proposalMatter}`, width);
      try {
        const { page } = denyPage;
        await page.until(() => page.document.querySelector('.message .sms-reply button') !== null, 'deny proposal reply control');
        await page.document.querySelector('.message .sms-reply button')!.fire('click');
        await page.until(() => page.document.querySelector('.sms-waiting')?.textContent.includes(deniedWords) === true,
          'the waiting denied proposal');
        await press(page, 'Deny text');
        await page.until(() => page.document.querySelector('.sms-composer-status')?.textContent.includes('denied') === true,
          'the denied proposal answer');
        const denied = (await f.db.prepare('SELECT decision, payload, submitted_intent FROM effects_text_actions WHERE id = ?')
          .bind(denyActionId).all<{ decision: string; payload: string; submitted_intent: string | null }>()).results[0]!;
        assert.equal(denied.decision, 'denied');
        assert.equal(denied.payload, '{}');
        assert.equal(denied.submitted_intent, null);
        assert.deepEqual((await f.db.prepare('SELECT COUNT(*) AS n FROM effects_sms_outbox').all()).results, [{ n: beforeDeny }]);
      } finally {
        await denyPage.close();
      }
    });
  }
});

test('the hosted composer still shows a waiting proposal when the paired phone is off', async (t) => {
  const f = await startHostedScreen(t, 'phone off');
  const thread = 'hosted-phone-off-thread';
  const message = await f.seedText(thread, 'Please review this while my phone is off.', 'hosted-phone-off-source');
  const matter = 'hostedoffmatter';
  await f.linkMatter(matter, message, 'Hosted phone off proposal', 'Please review this while my phone is off.');
  const created = await f.owner.call('agent_create', { name: 'Hosted phone off agent', level: 'prepare' });
  assert.equal(created.result, 'created', JSON.stringify(created));
  const agentId = String((created.agent as { id: string }).id);
  const raised = await f.owner.call('agent_set', { agent: agentId, level: 'act' });
  assert.equal(raised.result, 'act_granted', JSON.stringify(raised));
  const words = 'Review this proposal after the phone is turned off.';
  const prepared = await hostedPost(f.install, 'text_action_prepare', {
    request_id: crypto.randomUUID(),
    origin: 'brief_text', matter, message, text: words,
  }, { authorization: `Bearer ${String(raised.token)}` });
  assert.equal(prepared.result, 'prepared', JSON.stringify(prepared));
  await f.db.prepare('UPDATE access_devices SET is_on = 0').run();

  const mounted = await openHostedPage(f.install, f.cookie, `#/matter/${matter}`, 390);
  try {
    const { page } = mounted;
    await page.until(() => page.document.querySelector('.message .sms-reply button') !== null, 'off-phone reply control');
    await page.document.querySelector('.message .sms-reply button')!.fire('click');
    await page.idle();
    assert.ok(page.document.querySelector('.sms-composer'),
      'the composer opens to review a waiting proposal even when no paired line is available');
    await page.until(() => page.document.querySelector('.sms-waiting')?.textContent.includes(words) === true,
      'the waiting proposal while the phone is off');
    assert.ok(page.requests.some(({ operation }) => operation === 'text_action_list'));
    assert.ok(page.requests.some(({ operation }) => operation === 'text_action_get'));
    await press(page, 'Deny text');
    await page.until(() => page.document.querySelector('.sms-composer-status')?.textContent.includes('denied') === true,
      'the denied answer while the phone is off');
    const row = (await f.db.prepare('SELECT decision, payload FROM effects_text_actions WHERE id = ?')
      .bind(String(prepared.action)).all<{ decision: string; payload: string }>()).results[0]!;
    assert.equal(row.decision, 'denied');
    assert.equal(row.payload, '{}');
    assert.equal(page.requests.some(({ operation }) => operation.startsWith('local_sms_')), false);
  } finally {
    await mounted.close();
  }
});

test('signing out from a fresh hosted tab deletes the SMS draft store', async (t) => {
  const f = await startHostedScreen(t, 'fresh sign out');
  const indexedDB = standInIndexedDB();
  const priorKey = 'prior-session:original';
  indexedDB.databases.set('diligent-sms-drafts', new Map([[priorKey, {
    id: priorKey,
    data: {
      drafts: { '["party","+13605550131","line"]': { version: 'saved-version', text: 'Private hosted draft with a PDF.', conflicts: [] } },
      attachments: { '["party","+13605550131","line"]': [{ name: 'private.pdf', mime: 'application/pdf', size: 10, digest: 'a'.repeat(64), data: 'cHJpdmF0ZQ' }] },
      active: null,
    },
  }]]));
  indexedDB.databases.set('diligent-simulated-sms-drafts', new Map([['prior-simulator-session:original', {
    id: 'prior-simulator-session:original', data: { drafts: {}, active: null },
  }]]));

  const fresh = await openHostedPage(f.install, f.cookie, '#/settings', 1440, indexedDB);
  try {
    const { page } = fresh;
    await page.until(() => page.document.querySelector('[data-view="settings"] form[data-operation="sign_out"]') !== null,
      'sign out form');
    await page.idle();
    await page.document.querySelector('[data-view="settings"] form[data-operation="sign_out"]')!.fire('submit');
    await page.until(() => page.requests.some(({ operation }) => operation === 'sign_out'), 'sign out request');
    await page.idle();
    assert.equal(page.requests.some(({ operation }) => operation.startsWith('local_sms_')), false);
    assert.equal(indexedDB.databases.has('diligent-sms-drafts'), false,
      'the prior hosted session draft, recipient and PDF bytes are removed');
    assert.equal(indexedDB.databases.has('diligent-simulated-sms-drafts'), false,
      'the prior simulator draft database is removed too');
    assert.ok(indexedDB.deleted.includes('diligent-sms-drafts'));
    assert.ok(indexedDB.deleted.includes('diligent-simulated-sms-drafts'));
  } finally {
    await fresh.close();
  }
});

test('a delayed sign-out notification keeps a newer sign-in SMS draft', async (t) => {
  const f = await startHostedScreen(t, 'delayed sign out');
  const listeners: ((event: { data: unknown }) => void)[] = [];
  class Channel {
    constructor(name: string) { assert.equal(name, 'diligent-mail'); }
    postMessage() {}
    addEventListener(type: string, listener: (event: { data: unknown }) => void) {
      if (type === 'message') listeners.push(listener);
    }
    close() {}
  }
  let cookie = f.cookie;
  const indexedDB = standInIndexedDB();
  const suspended = await openHostedPage(f.install, () => cookie, '#/settings', 1440, indexedDB, { BroadcastChannel: Channel });
  try {
    const { page } = suspended;
    await page.idle();
    assert.equal((await hostedPostResponse(f.install, 'sign_out', {}, { cookie: f.cookie })).answer.result, 'signed_out');
    const signedIn = await hostedPostResponse(f.install, 'sign_in', { password: f.password }, {});
    assert.equal(signedIn.answer.result, 'signed_in');
    const setCookie = signedIn.response.headers.get('set-cookie');
    assert.ok(setCookie?.startsWith('diligent_session='));
    cookie = setCookie!.split(';')[0]!;

    const newerKey = 'newer-session-proof:original';
    const newer = {
      id: newerKey,
      data: {
        drafts: { '["party","+13605550131","line"]': { version: 'new-version', text: 'Newer saved draft.', conflicts: [] } },
        attachments: { '["party","+13605550131","line"]': [{ name: 'newer.pdf', mime: 'application/pdf', size: 10, digest: 'b'.repeat(64), data: 'bmV3ZXI' }] },
        active: { input: { intent: 'newerintent' }, choice: { party: 'party', to: '+13605550131', line: 'line' }, accepted: true },
      },
    };
    indexedDB.databases.set('diligent-sms-drafts', new Map([[newerKey, newer]]));
    indexedDB.databases.set('diligent-simulated-sms-drafts', new Map([[newerKey, newer]]));
    assert.ok(listeners.length > 0);
    for (const listener of listeners) listener({ data: { kind: 'signed-out', confirmed: true } });
    await page.idle();
    assert.equal(indexedDB.databases.get('diligent-sms-drafts')?.has(newerKey), true,
      'the suspended tab must not delete the newer sign-in draft or approval envelope');
    assert.equal(indexedDB.databases.get('diligent-simulated-sms-drafts')?.has(newerKey), true);
    assert.equal(indexedDB.deleted.includes('diligent-sms-drafts'), false);
  } finally {
    await suspended.close();
  }
});

test('a failed sign-out delete keeps a cleanup marker and retries on the next app start', async (t) => {
  const f = await startHostedScreen(t, 'failed delete');
  const indexedDB = standInIndexedDB();
  const storage = tabStorage();
  const priorKey = 'prior-session:original';
  indexedDB.databases.set('diligent-sms-drafts', new Map([[priorKey, {
    id: priorKey,
    data: {
      drafts: { '["party","+13605550131","line"]': { version: 'saved-version', text: 'Private draft to erase.', conflicts: [] } },
      attachments: { '["party","+13605550131","line"]': [{ name: 'private.pdf', mime: 'application/pdf', size: 10, digest: 'a'.repeat(64), data: 'cHJpdmF0ZQ' }] },
      active: null,
    },
  }]]));
  indexedDB.deleting = 'error';

  const fresh = await openHostedPage(f.install, f.cookie, '#/settings', 1440, indexedDB, { localStorage: storage });
  try {
    const { page } = fresh;
    await page.until(() => page.document.querySelector('[data-view="settings"] form[data-operation="sign_out"]') !== null,
      'sign out form');
    await page.idle();
    await page.document.querySelector('[data-view="settings"] form[data-operation="sign_out"]')!.fire('submit');
    await page.until(() => page.requests.some(({ operation }) => operation === 'sign_out'), 'sign out request');
    await page.idle();
    const records = indexedDB.databases.get('diligent-sms-drafts');
    assert.ok(records === undefined || records.size === 0,
      'the private draft, recipient and PDF bytes are cleared even when deleteDatabase errors');
    assert.equal(storage.getItem('diligent-sms-drafts-wipe:diligent-sms-drafts'), 'pending',
      'a cleanup marker remains for retry');
  } finally {
    await fresh.close();
  }

  indexedDB.deleting = null;
  assert.equal((await f.owner.call('sign_in', { password: f.password })).result, 'signed_in');
  const retryCookie = Array.from(f.owner.cookies, ([name, value]) => `${name}=${value}`).join('; ');
  const retry = await openHostedPage(f.install, retryCookie, '#/settings', 1440, indexedDB, { localStorage: storage });
  try {
    await retry.page.idle();
    assert.equal(indexedDB.databases.has('diligent-sms-drafts'), false,
      'the next app start completes the pending wipe');
    assert.equal(storage.getItem('diligent-sms-drafts-wipe:diligent-sms-drafts'), null,
      'the cleanup marker is cleared after success');
  } finally {
    await retry.close();
  }
});
