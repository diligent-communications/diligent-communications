import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { CONTACTS_SCOPES } from '../../connections/src/google-contacts.ts';
import { PRETEND_ACCOUNTS, PRETEND_ADDRESSES, PRETEND_PAGE, pretendAllow, pretendSetup } from '../../connections/test/helpers/pretend-google.ts';
import { madeUp, startInstall } from '../../host/test/helpers/local-install.ts';
import type { Install } from '../../host/test/helpers/local-install.ts';
import { screen } from '../../host/test/helpers/ways.ts';
import type { Screen } from '../../host/test/helpers/ways.ts';
import { openPage } from './helpers/stand-in-page.ts';
import type { PageNode, StandInPage } from './helpers/stand-in-page.ts';

const settings = '#/settings?part=people';
const password = madeUp('contacts-settings');
let install: Install;
let owner: Screen;
let html: string;

before(async () => {
  install = await startInstall({ pretendGoogle: true, testEntry: 'modules/host/test/helpers/contacts-entry.ts' });
  owner = screen(install);
  assert.equal((await owner.call('password_set', { code: install.setupCode, password })).result, 'set');
  const served = await install.fetch('/');
  assert.equal(served.status, 200);
  html = await served.text();
});
after(async () => { await install?.close(); });

async function withSettings(body: (page: StandInPage, navigations: string[]) => Promise<void>) {
  const navigations: string[] = [];
  const page = await openPage({
    html, script: new URL('../public/app.js', import.meta.url), hash: settings, origin: install.origin,
    navigate: (address) => navigations.push(address),
    media: (query) => query.startsWith('(min-width:'),
    headers: () => ({
      origin: install.origin, 'sec-fetch-site': 'same-origin',
      cookie: Array.from(owner.cookies, ([name, value]) => `${name}=${value}`).join('; '),
    }),
  });
  try {
    await body(page, navigations);
    await page.idle();
    assert.deepEqual(page.failures, []);
  } finally {
    await page.close();
  }
}

function find(root: PageNode, selector: string) {
  const node = root.querySelector(selector);
  assert.ok(node, selector);
  return node;
}

function button(root: PageNode, title: string) {
  const found = root.querySelectorAll('button').find((node) => node.textContent === title);
  assert.ok(found, title);
  assert.ok(!('disabled' in found && found.disabled), title);
  return found;
}

async function returnFromGoogle(address: string, choice: Parameters<typeof pretendAllow>[1]) {
  const google = new URL(address);
  assert.equal(google.origin, install.origin);
  assert.equal(google.pathname, PRETEND_PAGE);
  assert.equal(google.searchParams.get('scope'), CONTACTS_SCOPES.join(' '));
  assert.equal(google.searchParams.get('include_granted_scopes'), 'false');
  const returned = new URL(google.searchParams.get('redirect_uri')!);
  assert.equal(returned.origin, install.origin);
  assert.equal(returned.pathname, '/connect/google/contacts');
  returned.search = new URLSearchParams(pretendAllow(address, choice)).toString();
  const response = await install.arriveAt(returned.href);
  assert.equal(response.status, 303);
  return new URL(response.headers.get('location')!, install.origin).hash;
}

async function connectFromForm(box: PageNode) {
  const setup = pretendSetup('settings-screen');
  find(box, '[id="contacts-client"]').value = setup.client_id;
  const secret = find(box, '[id="contacts-secret"]');
  secret.value = setup.client_secret;
  await find(box, 'form').fire('submit');
  assert.equal(secret.value, '');
}

test('Settings People connects, reviews and stages only the visible Google Contacts page, decides and disconnects', async () => {
  await withSettings(async (page, navigations) => {
    const box = find(page.document, '[data-google-contacts]');
    await page.until(() => box.textContent.includes('Google Contacts is disconnected.'), 'disconnected status');
    await connectFromForm(box);
    assert.equal(navigations.length, 1);
    const refusal = await returnFromGoogle(navigations[0]!, 'decline');
    assert.equal(refusal, `${settings}&contacts=refused`);
    page.go(refusal);
    await page.until(() => box.textContent.includes('The Contacts connection was refused.'), 'denied return');
    assert.equal(box.querySelector('[data-contacts-preview]'), null);
    assert.equal((await owner.call('contacts_status')).result, 'not_granted');

    await connectFromForm(box);
    assert.equal(navigations.length, 2);
    const connected = await returnFromGoogle(navigations[1]!, { as: PRETEND_ACCOUNTS.work });
    assert.equal(connected, `${settings}&contacts=connected`);
    page.go(connected);
    await page.until(() => box.textContent.includes(PRETEND_ADDRESSES[PRETEND_ACCOUNTS.work]!), 'connected owner status');
    const preview = find(box, '[data-contacts-preview]');

    let firstNext: unknown;
    let secondTicket: unknown;
    page.rewrite('contacts_preview', (answer) => { firstNext = answer.next; return answer; });
    await button(box, 'Preview contacts').fire('click');
    await page.until(() => preview.textContent.includes('Fixture New Name'), 'first page');
    assert.match(preview.textContent, /Skipped 1 contact/);
    assert.equal(typeof firstNext, 'string');
    assert.ok(!page.requests.some(({ operation }) => operation === 'contacts_stage'));
    assert.deepEqual((await owner.call('contact_suggestion_list')).suggestions, []);

    page.rewrite('contacts_preview', (answer) => { secondTicket = answer.preview; return answer; });
    await button(preview, 'Next page').fire('click');
    await page.until(() => preview.textContent.includes('Fixture Second Page'), 'second page');
    assert.deepEqual(page.requests.findLast(({ operation }) => operation === 'contacts_preview')?.input, { next: firstNext });
    assert.doesNotMatch(preview.textContent, /Fixture New Name/);
    assert.equal(typeof secondTicket, 'string');
    await button(preview, 'Stage this page for review').fire('click');
    const suggestions = find(page.document, '[data-suggestions]');
    await page.until(() => suggestions.querySelectorAll('[data-suggestion]').length === 1, 'only second page staged');
    assert.deepEqual(page.requests.filter(({ operation }) => operation === 'contacts_stage').map(({ input }) => input), [{ preview: secondTicket }]);
    assert.match(suggestions.textContent, /Fixture Second Page/);

    // Changing the provider page after review requires a new explicit preview.
    await button(box, 'Preview contacts').fire('click');
    await page.until(() => preview.textContent.includes('Fixture New Name'), 'first page for review');
    await install.fetch('/__test/contacts?mode=changed', { method: 'POST' });
    await button(preview, 'Stage this page for review').fire('click');
    await page.until(() => preview.textContent.includes('Preview this page again'), 'changed page refused');
    assert.doesNotMatch(preview.textContent, /Fixture New Name/);
    assert.equal(suggestions.querySelectorAll('[data-suggestion]').length, 1);
    await install.fetch('/__test/contacts?mode=normal', { method: 'POST' });
    await button(preview, 'Preview this page again').fire('click');
    await page.until(() => preview.textContent.includes('Fixture New Name'), 'fresh first page');
    await button(preview, 'Stage this page for review').fire('click');
    await page.until(() => suggestions.querySelectorAll('[data-suggestion]').length === 4, 'reviewed first page staged');

    for (const [action, name, address, result] of [
      ['accept', 'Fixture Second Page', 'second.fixture@example.com', 'accepted'],
      ['dismiss', 'Fixture Shared Address', 'shared.fixture@example.com', 'dismissed'],
    ]) {
      const card = suggestions.querySelectorAll('[data-suggestion]').find((node) => node.textContent.includes(name!));
      assert.ok(card);
      const operation = `contact_suggestion_${action}`;
      let receipt: Record<string, unknown> | undefined;
      page.rewrite(operation, (answer) => { receipt = answer; return answer; });
      await button(card, action === 'accept' ? 'Accept' : 'Dismiss').fire('click');
      await page.until(() => !card.isConnected, `${result} suggestion removed`);
      assert.equal(receipt?.result, result);
      assert.ok(!JSON.stringify(receipt).includes(name!) && !JSON.stringify(receipt).includes(address!));
      const input = page.requests.findLast((one) => one.operation === operation)?.input as Record<string, unknown>;
      assert.equal(typeof input.request_id, 'string');
      const before = await owner.call('person_list');
      assert.deepEqual(await owner.call(operation, input), receipt);
      assert.deepEqual(await owner.call('person_list'), before);
    }

    await button(box, 'Preview contacts').fire('click');
    await page.until(() => preview.textContent.includes('Fixture New Name'), 'preview before disconnect');
    await button(box, 'Disconnect').fire('click');
    await page.until(() => box.textContent.includes('Diligent erased its Google Contacts sign-in.'), 'disconnected confirmation');
    assert.equal(box.querySelector('[data-contacts-preview]'), null);
    assert.equal((await owner.call('contacts_status')).result, 'not_granted');
    assert.equal(suggestions.querySelectorAll('[data-suggestion]').length, 2);
  });
});

test('Settings People clears private Google Contacts previews after grant replacement and sign-out, including late answers', async () => {
  const account = PRETEND_ACCOUNTS.home;
  const start = async (session: Screen) => {
    const answer = await session.call('account_connect_start', { grant: 'contacts', ...pretendSetup('replace-grant') });
    assert.equal(answer.result, 'open_this');
    assert.equal(await returnFromGoogle(String(answer.address), { as: account }), `${settings}&contacts=connected`);
  };
  await start(owner);
  const other = screen(install);
  assert.equal((await other.call('sign_in', { password })).result, 'signed_in');
  await withSettings(async (page) => {
    const box = find(page.document, '[data-google-contacts]');
    await page.until(() => box.textContent.includes(PRETEND_ADDRESSES[account]!), 'retained grant on entry');
    const suggestions = find(page.document, '[data-suggestions]');
    const pending = suggestions.querySelectorAll('[data-suggestion]').length;
    await button(box, 'Preview contacts').fire('click');
    await page.until(() => box.textContent.includes('Fixture New Name'), 'preview under original grant');

    // A replacement for the same address still invalidates the reviewed ticket.
    await start(other);
    const refreshed = page.hold('contacts_status');
    try {
      await button(box, 'Stage this page for review').fire('click');
      await refreshed.reached;
      assert.doesNotMatch(box.textContent, /Fixture New Name|new\.fixture@example\.com|Stage this page for review|Next page/);
    } finally {
      refreshed.release();
    }
    await page.idle();
    assert.equal(find(box, '[data-contacts-preview]').textContent, '');
    assert.equal(suggestions.querySelectorAll('[data-suggestion]').length, pending);

    await button(box, 'Preview contacts').fire('click');
    await page.until(() => box.textContent.includes('Fixture New Name'), 'preview under replacement grant');
    const late = page.hold('contacts_preview');
    try {
      await button(box, 'Next page').fire('click');
      await late.reached;
      await find(page.document, '[data-operation="sign_out"]').fire('submit');
      await page.until(() => box.children.length === 0, 'sign-out cleared private preview');
    } finally {
      late.release();
    }
    await page.idle();
    assert.equal(box.children.length, 0);
    assert.equal((await owner.call('contacts_preview')).result, 'not_signed_in');
    assert.equal((await other.call('contacts_status')).result, 'contacts_ready');
  });
});
