// Organising mail on the stand-in page: the screen's own script on its own
// HTML, against a test install with the pretend Google and the pretend Gmail
// inside it, with a stand-in for the
// browser's IndexedDB. Each test has an install of its own, since a change
// changes the pretend mailbox. Includes same-view refresh races, navigation,
// focus recovery, and the phone header and selection gestures.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { RETURN_PATH } from '../../host/src/addresses.ts';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, before, test } from 'node:test';
import { connect, returnFromGoogle } from '../../connections/test/helpers/connect.ts';
import { GMAIL_READ, PRETEND_ACCOUNTS, pretendAllow, pretendSetup } from '../../connections/test/helpers/pretend-google.ts';
import { madeUp, startInstall } from '../../host/test/helpers/local-install.ts';
import type { Install } from '../../host/test/helpers/local-install.ts';
import { screen } from '../../host/test/helpers/ways.ts';
import type { Screen } from '../../host/test/helpers/ways.ts';
import { openPage } from './helpers/stand-in-page.ts';
import type { PageNode, StandInPage } from './helpers/stand-in-page.ts';
import { standInIndexedDB } from './helpers/stand-in-indexeddb.ts';

const publicFolder = path.join(import.meta.dirname, '..', 'public');
const script = pathToFileURL(path.join(publicFolder, 'app.js'));
const password = madeUp('password');
let html: string;
const installs: Install[] = [];

before(async () => {
  html = await readFile(path.join(publicFolder, 'index.html'), 'utf8');
});

after(async () => {
  await Promise.all(installs.map((install) => install.close()));
});

type Setup = { install: Install; person: Screen; account: string };

// An install of its own, with the Work mailbox connected; and with `narrow`,
// the Home mailbox connected too, signed in only to read.
async function setUp(narrow = false): Promise<Setup & { home: string | null }> {
  const install = await startInstall({ pretendGoogle: true });
  installs.push(install);
  const person = screen(install);
  assert.equal((await person.call('password_set', { code: install.setupCode, password })).result, 'set');
  await connect(install, person, { label: 'Work', ...pretendSetup(madeUp('secret')) }, PRETEND_ACCOUNTS.work);
  let home: string | null = null;
  if (narrow) {
    const start = await person.call('account_connect_start', { label: 'Home', ...pretendSetup(madeUp('secret')) });
    const back = await returnFromGoogle(install, pretendAllow(String(start.address), { as: PRETEND_ACCOUNTS.home, grant: `openid email ${GMAIL_READ}` }));
    assert.equal(back.location, '/#/accounts?returned=connected');
  }
  const accounts = (await person.call('account_list')).accounts as { id: string; label: string; can_change: boolean }[];
  const work = accounts.find((one) => one.label === 'Work')!;
  assert.equal(work.can_change, true);
  if (narrow) {
    const found = accounts.find((one) => one.label === 'Home')!;
    assert.equal(found.can_change, false);
    home = found.id;
  }
  return { install, person, account: work.id, home };
}

class Channel {
  postMessage() {}
  addEventListener() {}
  close() {}
}

type Opened = { page: StandInPage; idb: ReturnType<typeof standInIndexedDB> };

async function withMail(it: Setup, hash: string, options: { wide: boolean; height?: number }, body: (opened: Opened) => Promise<void>): Promise<void> {
  const idb = standInIndexedDB();
  const page = await openPage({
    html,
    script,
    hash,
    origin: it.install.origin,
    headers: () => ({ origin: it.install.origin, 'sec-fetch-site': 'same-origin', cookie: Array.from(it.person.cookies, ([name, value]) => `${name}=${value}`).join('; ') }),
    media: (query) => (['(min-width: 1000px)', '(min-width: 1024px)'].includes(query) ? options.wide : query === '(max-width: 600px)' ? !options.wide : false),
    window: { indexedDB: idb, BroadcastChannel: Channel, innerHeight: options.height },
  });
  let failed: { error: unknown } | null = null;
  try {
    await body({ page, idb });
    await page.idle();
    assert.deepEqual(page.failures, [], 'nothing the script did failed');
  } catch (error) {
    failed = { error };
  }
  try {
    await page.close();
  } catch (closing) {
    if (failed === null) {
      throw closing;
    }
  }
  if (failed !== null) {
    throw failed.error;
  }
}

// Google's return, as a browser sent on by Google's site brings it, sent
// with Node's own HTTP: the stand-in page holds the runtime's fetch while it
// is open, and follows no redirect.
function returnPast(origin: string, values: { state: string; code?: string }): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const sent = httpRequest(`${origin}${RETURN_PATH}?${new URLSearchParams(values)}`, { method: 'GET', headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate' } }, (answer) => {
      answer.resume();
      resolve(answer.headers.location ?? null);
    });
    sent.on('error', reject);
    sent.end();
  });
}

const q = (page: StandInPage, selector: string): PageNode => {
  const found = page.document.querySelector(selector);
  assert.ok(found !== null, `the page has ${selector}`);
  return found;
};
const status = (page: StandInPage): string => q(page, '[data-mail-status-text]').textContent;
const picks = (page: StandInPage): string[] => page.document.querySelectorAll('.mail-row [data-mail-pick]').map((node) => node.getAttribute('data-mail-pick')!);
const notice = (page: StandInPage): string => (q(page, '[data-notice]').hidden ? '' : q(page, '[data-notice-text]').textContent);
const changes = (page: StandInPage) => page.requests.filter((one) => one.operation === 'mail_change').map((one) => one.input as Record<string, string>);
const hashOf = (account: string, params: Record<string, string>, thread?: string) => `#/mail${thread === undefined ? '' : `/thread/${thread}`}?${new URLSearchParams({ account, ...params })}`;

function kept(idb: ReturnType<typeof standInIndexedDB>, kind: string): { key: string; read_at: number; data: any }[] {
  return [...(idb.databases.get('diligent-mail')?.values() ?? [])].filter((record) => (record as { kind: string }).kind === kind) as { key: string; read_at: number; data: any }[];
}

async function ready(page: StandInPage): Promise<void> {
  await page.until(() => status(page).startsWith('Up to date with Gmail') && picks(page).length >= 3, 'the list read from Gmail');
  await page.idle();
}

async function pick(page: StandInPage, thread: string): Promise<void> {
  await q(page, `.mail-row [data-mail-pick="${thread}"]`).fire('change');
}

test('an offscreen Mail picker closes on its scroll owner and leaves focus in the visible pane', async () => {
  const it = await setUp();
  await withMail(it, hashOf(it.account, { place: 'primary' }), { wide: true, height: 700 }, async ({ page }) => {
    const body = q(page, 'body');
    const toolbar = q(page, '.mail-head');
    const toggle = q(page, '[data-mail-places-toggle]');
    const picker = q(page, '[data-mail-places-box]');
    const list = q(page, '[data-mail-list]');
    const statusBar = q(page, '[data-status-bar]');
    let anchorTop = 49;
    const focusList = list.focus.bind(list);
    Object.assign(list, {
      focus: (options: { preventScroll: boolean }) => {
        assert.deepEqual(options, { preventScroll: true });
        focusList();
      },
      removeAttribute: (name: string) => list.attributes.delete(name),
    });
    const rect = (left: number, top: number, width: number, height: number) => ({ left, right: left + width, top, bottom: top + height, width, height });
    Object.assign(toggle, { getBoundingClientRect: () => rect(186, anchorTop, 120, 28) });
    Object.assign(statusBar, { getBoundingClientRect: () => rect(0, 675, 900, 25) });
    Object.assign(q(page, 'html'), { clientWidth: 900 });
    Object.assign(toolbar, {
      contains: (node: PageNode) => node === toggle,
      getBoundingClientRect: () => rect(0, 40, 900, 42),
      clientTop: 0, clientLeft: 0, clientWidth: 900, clientHeight: 42,
    });
    await ready(page);
    for (const [target, offscreen] of [[body, -191], [page.document, -431], [toolbar, 5]] as const) {
      anchorTop = 49;
      await toggle.fire('click');
      assert.equal(page.document.activeElement, q(page, '[data-mail-place="primary"]'));
      anchorTop = offscreen;
      await page.document.fire('scroll', { target: picker });
      assert.equal(picker.hidden, false, 'the picker keeps its own scrolling');
      await page.document.fire('scroll', { target });
      assert.equal(picker.hidden, true);
      assert.equal(toggle.getAttribute('aria-expanded'), 'false');
      assert.equal(page.document.activeElement, list);
      assert.equal(list.getAttribute('data-mail-places-return-focus'), '');
      await list.fire('blur');
      assert.equal(list.getAttribute('data-mail-places-return-focus'), null);
    }
    assert.deepEqual(changes(page), []);
  });
});

test('the desktop Mail picker keeps place names, counts, focus and links in the selected mailbox', async () => {
  const it = await setUp(true);
  const workLabel = 'Billing for the north workshop and the winter deliveries that go to the east gate';
  await withMail(it, hashOf(it.account, { place: 'primary' }), { wide: true }, async ({ page }) => {
    const labelsFor = (name: string, id: string, count: number) => (answer: Record<string, unknown>) => ({
      ...answer,
      tabs: [{ place: 'primary', unread_about: count }],
      labels: [{ id, name, kind: 'label', shown: true, unread: count + 1 }],
    });
    page.rewrite('mail_labels', labelsFor(workLabel, 'Label_billing', 3), { when: (input) => input.account === it.account, times: Infinity });
    page.rewrite('mail_labels', labelsFor('Home reading', 'Label_home', 8), { when: (input) => input.account === it.home, times: Infinity });
    await page.until(() => q(page, '[data-mail-places-count]').textContent === '~3', 'Work place count');

    const toggle = q(page, '[data-mail-places-toggle]');
    const control = q(page, '[data-mail-places-control]');
    const picker = q(page, '[data-mail-places-box]');
    assert.ok(q(page, '[data-mail-desktop-places]').querySelector('[data-mail-places-control]'));
    assert.ok(picker.hidden);
    assert.equal(toggle.getAttribute('aria-label'), 'Tabs, folders and labels, Primary, about 3 unread');
    await control.fire('keydown', { key: 'ArrowDown', target: toggle });
    const primary = q(page, '[data-mail-place="primary"]');
    assert.equal(page.document.activeElement, primary);
    await control.fire('keydown', { key: 'ArrowDown', target: primary });
    assert.equal(page.document.activeElement, q(page, '[data-mail-place="updates"]'));
    await control.fire('keydown', { key: 'End', target: page.document.activeElement });
    const billing = q(page, '[data-mail-place="label:Label_billing"]');
    assert.equal(page.document.activeElement, billing);
    await billing.fire('click');
    assert.equal(page.document.activeElement, toggle);
    assert.ok(picker.hidden);
    page.go(billing.getAttribute('href')!);
    await page.until(() => q(page, '[data-mail-places-current]').textContent === workLabel, 'Work label is current');
    assert.equal(toggle.getAttribute('aria-label'), `Tabs, folders and labels, ${workLabel}, 4 unread`);
    await toggle.fire('click');
    assert.equal(page.document.activeElement, q(page, '[data-mail-place="label:Label_billing"]'));

    const mailbox = q(page, '[data-mail-box]');
    mailbox.value = it.home!;
    await mailbox.fire('change');
    await page.until(() => q(page, '[data-mail-places-count]').textContent === '~8', 'Home place count');
    assert.ok(picker.hidden);
    assert.equal(q(page, '[data-mail-places-current]').textContent, 'Primary');
    assert.equal(page.document.querySelector('[data-mail-place="label:Label_billing"]'), null);
    const reading = q(page, '[data-mail-place="label:Label_home"]');
    assert.equal(new URL(reading.getAttribute('href')!, it.install.origin).hash, hashOf(it.home!, { place: 'label:Label_home' }));
    await toggle.fire('click');
    await page.document.fire('pointerdown', { target: mailbox });
    assert.ok(picker.hidden, 'pressing outside dismisses the picker');
  });
});

test('rows are picked one by one or all at once, and the changes for them show over the list, each with its key; nothing picked, none shows', async () => {
  const it = await setUp();
  await withMail(it, hashOf(it.account, { place: 'primary' }), { wide: true }, async ({ page }) => {
    await ready(page);
    const bar = q(page, '[data-mail-actions]');
    assert.equal(bar.hidden, false);
    assert.equal(bar.querySelectorAll('[data-mail-change]').length, 0, 'no change offered while nothing is picked');
    assert.ok(bar.textContent.includes('Pick all on this page'));
    const [first, second] = picks(page) as [string, string];
    await pick(page, first);
    await pick(page, second);
    assert.ok(bar.textContent.includes('2 picked'));
    assert.equal(bar.getAttribute('data-picked'), 'yes');
    // Mark read when one is unread, else Mark unread: the pretend mail is read.
    const offered = bar.querySelectorAll('[data-mail-change]').map((node) => [node.getAttribute('data-mail-change'), node.getAttribute('aria-keyshortcuts')]);
    assert.deepEqual(offered, [
      ['archive', 'e'],
      ['unread', 'Shift+U'],
      ['star', 's'],
      ['label', 'l'],
      ['trash', '#'],
      ['spam', '!'],
    ]);
    // Pick all, and again for none.
    await q(page, '[data-mail-pick-all]').fire('change');
    assert.ok(bar.textContent.includes(`${picks(page).length} picked`));
    await q(page, '[data-mail-pick-all]').fire('change');
    assert.equal(bar.querySelectorAll('[data-mail-change]').length, 0);
  });
});

test('the named star and quick actions change their own row while another row is picked', async () => {
  const it = await setUp();
  await withMail(it, hashOf(it.account, { place: 'primary' }), { wide: true }, async ({ page }) => {
    await ready(page);
    const [first, second] = picks(page) as [string, string];
    await pick(page, second);
    const button = (change: string) => q(page, `[data-mail-row="${first}"] [data-mail-row-change="${change}"]`);
    assert.equal(button('star').getAttribute('aria-label'), 'Star');
    assert.equal(button('star').getAttribute('aria-pressed'), 'false');
    assert.equal(button('archive').getAttribute('aria-label'), 'Archive');
    assert.equal(button('trash').getAttribute('aria-label'), 'Move to Trash');
    assert.equal(button('unread').getAttribute('aria-label'), 'Mark unread');
    await button('star').fire('click');
    await page.until(() => notice(page) === 'Starred 1 conversation.', 'the row starred');
    assert.equal(button('unstar').getAttribute('aria-pressed'), 'true');
    await button('unread').fire('click');
    await page.until(() => page.document.querySelector(`[data-mail-row="${first}"] [data-mail-row-change="read"]`) !== null, 'the row marked unread');
    assert.equal(button('read').getAttribute('aria-label'), 'Mark read');
    await page.idle();
    assert.deepEqual(changes(page).map(({ change, threads }) => [change, threads]), [['star', first], ['unread', first]]);
    assert.ok(q(page, '[data-mail-actions]').textContent.includes('1 picked'));
    assert.equal(q(page, `[data-mail-pick="${second}"]`).hasAttribute('checked'), true);
  });
});

test('a change shows at once, busy until Gmail answers, with no timer; this device follows at once; then one line says what came of it, with Undo', async () => {
  const it = await setUp();
  await withMail(it, hashOf(it.account, { place: 'primary' }), { wide: true }, async ({ page, idb }) => {
    await ready(page);
    const [first, second, third] = picks(page) as [string, string, string];
    // A whole copy of a conversation on this device, which the change drops.
    assert.ok(kept(idb, 'row').some((record) => record.key === first));
    await pick(page, first);
    await pick(page, second);
    const readAt = kept(idb, 'row').find((record) => record.key === first)!.read_at;
    // A sign-in clears the screen and leaves the notice's line hidden: a notice shows it again.
    q(page, '[data-notice-text]').hidden = true;
    const held = page.hold('mail_change');
    void q(page, '[data-mail-change="archive"]').fire('click');
    await held.reached;
    // At once: both leave the Primary list, the third stays.
    await page.until(() => !picks(page).includes(first) && !picks(page).includes(second), 'the two left the list at once');
    assert.ok(picks(page).includes(third));
    // At once on this device: each row without INBOX, as old as it was; the
    // place without them; no whole copy of either.
    const row = kept(idb, 'row').find((record) => record.key === first)!;
    assert.equal(row.data.labels.includes('INBOX'), false);
    assert.equal(row.read_at, readAt, 'a changed row is no younger');
    const place = kept(idb, 'place').find((record) => record.key === 'primary')!;
    assert.equal(place.data.order.includes(first) || place.data.order.includes(second), false);
    assert.equal(kept(idb, 'thread').some((record) => record.key === first || record.key === second), false);
    // Busy while on its way: picking another row offers changes that cannot be pressed.
    await pick(page, third);
    assert.ok(q(page, '[data-mail-actions]').querySelectorAll('[data-mail-change]').every((node) => node.hasAttribute('disabled')));
    await pick(page, third);
    held.release();
    await page.until(() => notice(page) === 'Archived 2 conversations.', 'the line');
    assert.equal(q(page, '[data-notice-text]').hidden, false, 'its words shown');
    assert.equal(q(page, '[data-notice-undo]').hidden, false, 'with Undo');
    const sent = changes(page);
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.threads, `${first},${second}`);
    assert.equal(sent[0]!.change, 'archive');
    assert.match(sent[0]!.request_id ?? '', /^[0-9a-f-]{36}$/);
    // Undo: the opposite change on the two.
    await q(page, '[data-notice-undo]').fire('click');
    await page.until(() => changes(page).length === 2, 'Undo sent');
    assert.equal(changes(page)[1]!.change, 'inbox');
    assert.equal(changes(page)[1]!.threads, `${first},${second}`);
    await page.until(() => notice(page) === 'Moved to the Inbox 2 conversations.', 'Undo done');
  });
});

test('each conversation Gmail did not change is put back where it was, on the screen and this device; one gone leaves and stays gone; one line says so', async () => {
  const it = await setUp();
  await withMail(it, hashOf(it.account, { place: 'primary' }), { wide: true }, async ({ page, idb }) => {
    await ready(page);
    const order = picks(page);
    const [first, second] = order as [string, string];
    const labelsBefore = kept(idb, 'row').find((record) => record.key === first)!.data.labels;
    page.rewrite('mail_change', (answer) => ({ ...answer, result: 'changed', threads: [{ thread: first, outcome: 'not_done', reason: 'rate_limited' }, { thread: second, outcome: 'gone' }] }));
    await pick(page, first);
    await pick(page, second);
    await q(page, '[data-mail-change="archive"]').fire('click');
    await page.until(() => notice(page) !== '', 'the line');
    assert.equal(notice(page), 'Gmail did not archive 1 conversation; it is back as it was. 1 conversation is no longer in Gmail, so it has gone from the list.');
    assert.equal(q(page, '[data-notice-undo]').hidden, true, 'no Undo: nothing was changed');
    await page.until(() => picks(page)[0] === first, 'put back in its place');
    assert.equal(picks(page).includes(second), false, 'gone stays gone');
    assert.deepEqual(kept(idb, 'row').find((record) => record.key === first)!.data.labels, labelsBefore);
    assert.equal(kept(idb, 'row').some((record) => record.key === second), false);
    const place = kept(idb, 'place').find((record) => record.key === 'primary')!;
    assert.equal(place.data.order[0], first);
    assert.equal(place.data.order.includes(second), false);
  });
});

test('an answer for a view no longer shown writes nothing on the screen, and still puts this device right', async () => {
  const it = await setUp();
  await withMail(it, hashOf(it.account, { place: 'primary' }), { wide: true }, async ({ page, idb }) => {
    await ready(page);
    const [first] = picks(page) as [string];
    page.rewrite('mail_change', (answer) => ({ ...answer, result: 'changed', threads: [{ thread: first, outcome: 'not_done', reason: 'not_reachable' }] }));
    const held = page.hold('mail_change');
    await pick(page, first);
    void q(page, '[data-mail-change="archive"]').fire('click');
    await held.reached;
    page.go(hashOf(it.account, { place: 'starred' }));
    await page.until(() => q(page, '[data-mail-place-title]').textContent === 'Starred' && status(page).startsWith('Up to date'), 'Starred shown');
    const title = q(page, '[data-mail-place-title]').textContent;
    held.release();
    await page.idle();
    assert.equal(notice(page), '', 'no line for a view gone');
    assert.equal(q(page, '[data-mail-place-title]').textContent, title);
    assert.ok(kept(idb, 'row').find((record) => record.key === first)!.data.labels.includes('INBOX'), 'the row put back on this device');
    assert.ok(kept(idb, 'place').find((record) => record.key === 'primary')!.data.order.includes(first), 'and in its place');
  });
});

test('the open conversation has the changes under its subject, busy until answered; archived, it closes once Gmail has done it', async () => {
  const it = await setUp();
  await withMail(it, hashOf(it.account, { place: 'primary' }), { wide: true }, async ({ page }) => {
    await ready(page);
    const [first] = picks(page) as [string];
    page.go(hashOf(it.account, { place: 'primary' }, first));
    const actions = () => page.document.querySelectorAll('[data-mail-thread-actions] [data-mail-change]');
    await page.until(() => actions().length > 0, 'the conversation with its changes');
    assert.deepEqual(actions().map((node) => node.getAttribute('data-mail-change')), ['archive', 'unread', 'star', 'label', 'trash', 'spam']);
    const held = page.hold('mail_change');
    void q(page, '[data-mail-thread-actions] [data-mail-change="star"]').fire('click');
    await held.reached;
    await page.until(() => actions().length > 0 && actions().every((node) => node.hasAttribute('disabled')), 'busy');
    held.release();
    await page.until(() => notice(page) === 'Starred 1 conversation.', 'starred');
    await page.until(() => actions().some((node) => node.getAttribute('data-mail-change') === 'unstar'), 'now Unstar');
    assert.equal(changes(page)[0]!.threads, first);
    // Archived with its key: it stays open until Gmail answers, then closes.
    await page.document.fire('keydown', { key: 'e' });
    await page.until(() => notice(page) === 'Archived 1 conversation.', 'archived');
    await page.until(() => q(page, '[data-mail-reading]').hidden, 'closed');
    assert.equal(changes(page)[1]!.change, 'archive');
  });
});

test("Gmail's letters work when focus is not in a field: j and k move, x picks, e archives, Shift+I and Shift+U mark, s stars; typed into the search box, they do nothing", async () => {
  const it = await setUp();
  await withMail(it, hashOf(it.account, { place: 'primary' }), { wide: true }, async ({ page }) => {
    await ready(page);
    const order = picks(page);
    const key = (name: string, target?: PageNode) => page.document.fire('keydown', { key: name, ...(target === undefined ? {} : { target }) });
    await key('j');
    await key('j');
    await key('k');
    await key('x');
    assert.ok(q(page, '[data-mail-actions]').textContent.includes('1 picked'));
    assert.equal((q(page, `.mail-row [data-mail-pick="${order[0]}"]`) as unknown as { checked: boolean }).checked, true);
    // In the search box, a letter is a letter.
    await key('e', q(page, '[data-mail-words]'));
    await page.idle();
    assert.equal(changes(page).length, 0);
    await key('I');
    await page.until(() => changes(page).length === 1, 'Shift+I');
    assert.deepEqual([changes(page)[0]!.change, changes(page)[0]!.threads], ['read', order[0]]);
    await page.until(() => notice(page) !== '', 'read');
    await key('U');
    await page.until(() => changes(page).length === 2, 'Shift+U');
    assert.equal(changes(page)[1]!.change, 'unread');
    await page.until(() => notice(page) === 'Marked unread 1 conversation.', 'unread');
    await key('s');
    await page.until(() => changes(page).length === 3, 's');
    assert.equal(changes(page)[2]!.change, 'star');
    await page.until(() => notice(page) === 'Starred 1 conversation.', 'starred');
    await key('e');
    await page.until(() => changes(page).length === 4, 'e');
    assert.equal(changes(page)[3]!.change, 'archive');
    await page.until(() => !picks(page).includes(order[0]!), 'archived');
  });
});

test("the label picker offers the person's own labels, one already on every conversation picked pressed; choosing adds it or takes it off", async () => {
  const it = await setUp();
  await withMail(it, hashOf(it.account, { place: 'primary' }), { wide: true }, async ({ page }) => {
    await ready(page);
    const [first] = picks(page) as [string];
    await pick(page, first);
    await q(page, '[data-mail-change="label"]').fire('click');
    const choice = q(page, '[data-mail-label-picker] [data-mail-label="Label_billing"]');
    assert.equal(choice.textContent.startsWith('Billing'), true);
    const on = choice.getAttribute('aria-pressed') === 'true';
    await choice.fire('click');
    await page.until(() => changes(page).length === 1, 'sent');
    assert.deepEqual([changes(page)[0]!.change, changes(page)[0]!.label], [on ? 'label_remove' : 'label_add', 'Label_billing']);
    await page.until(() => notice(page) === (on ? 'Took the label off 1 conversation.' : 'Labelled 1 conversation.'), 'labelled');
    // The key l opens it too.
    await page.document.fire('keydown', { key: 'l' });
    assert.ok(page.document.querySelector('[data-mail-label-picker]') !== null);
  });
});

test('a mailbox signed in only to read says so where its changes would be, with the way to sign it in again, and sends nothing, by button or key', async () => {
  const it = await setUp(true);
  await withMail(it, hashOf(it.home!, { place: 'primary' }), { wide: true }, async ({ page }) => {
    await page.until(() => status(page).startsWith('Up to date with Gmail') && picks(page).length >= 1, 'the Home mailbox read');
    await page.idle();
    const [first] = picks(page) as [string];
    await pick(page, first);
    const bar = q(page, '[data-mail-actions]');
    assert.equal(bar.querySelectorAll('[data-mail-change]').length, 0, 'no change offered');
    assert.equal(q(page, '[data-mail-read-only]').textContent, 'Sign in to Google again to let Diligent change this mailbox.');
    assert.equal(q(page, '[data-mail-sign-in-again]').getAttribute('href'), '#/accounts');
    for (const name of ['e', 'I', 's', '#', '!']) {
      await page.document.fire('keydown', { key: name });
    }
    await page.idle();
    assert.equal(changes(page).length, 0, 'nothing sent');
  });
});

test('on a phone the header holds places, search and the selection bar', async () => {
  const it = await setUp();
  await withMail(it, hashOf(it.account, { place: 'primary' }), { wide: false }, async ({ page }) => {
    page.rewrite('mail_labels', (answer) => ({
      ...answer,
      tabs: ['primary', 'updates', 'promotions'].map((place, i) => ({ place, unread_about: i + 1 })),
      labels: [
        ...['STARRED', 'IMPORTANT', 'SENT', 'DRAFT', 'SPAM', 'TRASH'].map((id, i) => ({ id, name: id, kind: 'folder', unread: 4 + i, threads: 14 + i })),
        { id: 'Label_billing', name: 'Billing', kind: 'label', shown: true, unread: 7 },
        { id: 'Label_jobs', name: 'Jobs', kind: 'label', shown: true, unread: 8 },
      ],
    }), { times: Infinity });
    await ready(page);
    assert.ok(page.document.querySelectorAll('.mail-row .mail-pick .mail-initial').length >= 3, 'each row has a round initial for its pick box');
    assert.ok(q(page, '[data-mail-actions]').hidden, 'Pick all starts hidden');
    const search = q(page, '[data-mail-header-search] [data-mail-search]');
    const places = q(page, '[data-mail-places-toggle]');
    assert.equal(places.getAttribute('aria-expanded'), 'false');
    await places.fire('click');
    assert.equal(places.getAttribute('aria-expanded'), 'true');
    const entries = q(page, '[data-mail-places]').querySelectorAll('[data-mail-place]');
    assert.deepEqual(entries.map((entry) => {
      const count = entry.querySelector('.mail-place-count');
      if (count) assert.equal(count.getAttribute('aria-hidden'), 'true');
      return [entry.getAttribute('data-mail-place'), entry.querySelector('.mail-place-name')!.textContent, count?.textContent, entry.getAttribute('aria-label')];
    }), [
      ['primary', 'Primary', '~1', 'Primary, about 1 unread'],
      ['updates', 'Updates', '~2', 'Updates, about 2 unread'],
      ['promotions', 'Promotions', '~3', 'Promotions, about 3 unread'],
      ['starred', 'Starred', '4', 'Starred, 4 unread'],
      ['important', 'Important', '5', 'Important, 5 unread'],
      ['sent', 'Sent', '16', 'Sent, 16 conversations'],
      ['drafts', 'Drafts', '17', 'Drafts, 17 conversations'],
      ['all', 'All Mail', undefined, null],
      ['spam', 'Spam', '18', 'Spam, 18 conversations'],
      ['trash', 'Trash', '19', 'Trash, 19 conversations'],
      ['label:Label_billing', 'Billing', '7', 'Billing, 7 unread'],
      ['label:Label_jobs', 'Jobs', '8', 'Jobs, 8 unread'],
    ]);
    const focusedPlace = entries[0]!;
    focusedPlace.focus();
    await page.document.fire('keydown', { key: 'Escape', target: focusedPlace });
    assert.equal(places.getAttribute('aria-expanded'), 'false');
    assert.ok(q(page, '[data-mail-places-box]').hidden);
    assert.equal(page.document.activeElement, places);
    const [first] = picks(page) as [string];
    await pick(page, first);
    assert.equal(q(page, '[data-mail-actions]').getAttribute('data-picked'), 'yes');
    assert.ok(q(page, '[data-mail-header-actions]').querySelector('[data-mail-actions]'));
    await q(page, '[aria-label="Stop selecting"]').fire('click');
    assert.ok(q(page, '[data-mail-actions]').hidden);
    q(page, '[data-mail-header-search] [data-mail-words]').value = ' porch ';
    const before = page.requests.length;
    await search.fire('submit');
    await page.until(() => q(page, '[data-mail-place-title]').textContent === 'Search: porch' &&
      page.requests.slice(before).some((request) => request.operation === 'mail_list' && (request.input as { search?: string } | null)?.search === 'porch') &&
      status(page).startsWith('Up to date with Gmail'), 'the header search completes');
  });
});

test('a phone long press selects, a selection tap toggles, and moving the touch cancels the press', async () => {
  const it = await setUp();
  await withMail(it, hashOf(it.account, { place: 'primary' }), { wide: false }, async ({ page }) => {
    await ready(page);
    const list = q(page, '[data-mail-rows]');
    const [first, second] = list.querySelectorAll('.mail-row-link') as [PageNode, PageNode];
    const touch = (target: PageNode) => ({ target, pointerType: 'touch', pointerId: 1, clientX: 50, clientY: 50 });
    const click = async (target: PageNode) => {
      let blocked = false;
      const event = { type: 'click', target, detail: 1, preventDefault: () => { blocked = true; }, stopImmediatePropagation: () => {} };
      for (const listener of [...page.document.listeners.get('click') ?? [], ...list.listeners.get('click') ?? []]) {
        await listener(event);
        if (blocked) break;
      }
      if (!blocked) page.go(target.getAttribute('href')!);
      return blocked;
    };
    await list.fire('pointerdown', touch(first));
    await list.fire('pointermove', { ...touch(first), clientY: 90 });
    // A press that turned into a scroll must still have done nothing after
    // the hold duration, even if the finger has not been lifted yet.
    await new Promise((resolve) => setTimeout(resolve, 550));
    assert.ok(q(page, '[data-mail-actions]').hidden);
    await list.fire('pointercancel', touch(first));

    await list.fire('pointerdown', touch(first));
    await page.until(() => q(page, '[data-mail-actions]').textContent.includes('1 picked'), 'long press selects one');
    await list.fire('pointerup', touch(first));
    assert.equal(await click(first), true, 'the long press does not also tap');
    assert.ok(q(page, '[data-mail-actions]').textContent.includes('1 picked'));
    await list.fire('pointerdown', touch(second));
    await list.fire('pointerup', touch(second));
    assert.equal(await click(second), true);
    assert.ok(q(page, '[data-mail-actions]').textContent.includes('2 picked'));
    assert.equal(await click(first), true);
    assert.equal(await click(second), true);
    assert.ok(q(page, '[data-mail-actions]').hidden);
    assert.equal(await click(second), false, 'a tap opens after the last pick clears');
    await page.until(() => !q(page, '[data-mail-reading]').hidden, 'the conversation opens');
  });
});

test('starring an open conversation replaces the first search page it interrupted without waiting for a poll', async () => {
  const it = await setUp();
  const thread = 'pt-work-timber';
  await withMail(it, hashOf(it.account, { search: 'timber' }, thread), { wide: true }, async ({ page }) => {
    const search = (input: Record<string, unknown>) => input.search === 'timber';
    const held = page.hold('mail_list', undefined, search);
    try {
      await held.reached;
      const star = '[data-mail-thread-actions] [data-mail-change="star"]';
      await page.until(() => page.document.querySelector(star) !== null, 'the open conversation can be starred');
      assert.deepEqual(picks(page), []);
      assert.equal(status(page), 'Reading from Gmail…');
      await q(page, star).fire('click');
      await page.until(() => notice(page).startsWith('Starred'), 'Gmail confirmed the star');
      // The first render starts polling only after its own read settles.
      // The replacement must arrive while that original answer is still held.
      await page.until(() => picks(page).includes(thread) && status(page).startsWith('Up to date'), 'the interrupted search read again before polling starts');
      const footer = status(page);
      held.release();
      await page.idle();
      assert.ok(q(page, `[data-mail-row="${thread}"] [data-mail-row-change="unstar"]`));
      assert.equal(status(page), footer, 'the older answer does not change the footer');
      assert.equal(page.requests.filter((one) => one.operation === 'mail_list' && search(one.input as Record<string, unknown>)).length, 2);
    } finally {
      held.release();
    }
  });
});

test('the newest draw alone writes the rows, order and status for the same search', async () => {
  const it = await setUp();
  await withMail(it, hashOf(it.account, { search: 'porch' }), { wide: true }, async ({ page }) => {
    await page.until(() => status(page).startsWith('Up to date'), 'initial search');
    await page.idle();
    const search = (input: Record<string, unknown>) => input.search === 'porch';
    const answerFor = (thread: string, title: string, notRead: string[]) => ({
      result: 'listed', order: [thread], next: null, not_read: notRead,
      rows: [{ thread, history_id: '22', from: ['Test Sender'], subject: title, labels: ['INBOX'], snippet: '', count: 1, at: null, unread: false }],
    });
    const previous = page.hold('mail_list', undefined, search);
    page.rewrite('mail_list', () => answerFor('older', 'Older answer', ['missed']), { when: search, unsent: true });
    await page.windowEvent('focus', {});
    try {
      await previous.reached;
      page.rewrite('mail_list', () => answerFor('newer', 'Newer answer', []), { when: search, unsent: true });
      await page.windowEvent('focus', {});
      await page.until(() => picks(page)[0] === 'newer' && status(page).startsWith('Up to date'), 'the newer refresh commits');
      const footer = status(page);
      previous.release();
      await page.idle();
      assert.deepEqual(picks(page), ['newer']);
      assert.equal(q(page, '.mail-subject-words').textContent, 'Newer answer');
      assert.equal(status(page), footer);
    } finally {
      previous.release();
    }
  });
});

test('switching places immediately clears an old action bar and the conversation it could have targeted', async () => {
  const it = await setUp();
  await withMail(it, hashOf(it.account, { place: 'primary' }, 'pt-work-timber'), { wide: true }, async ({ page }) => {
    await ready(page);
    const first = picks(page).find((thread) => thread !== 'pt-work-timber')!;
    await pick(page, first);
    const oldArchive = q(page, '[data-mail-actions] [data-mail-change="archive"]');
    const pending = page.hold('mail_list', undefined, (input) => input.search === 'porch');
    page.go(hashOf(it.account, { search: 'porch' }));
    try {
      assert.ok(q(page, '[data-mail-actions]').hidden);
      assert.ok(q(page, '[data-mail-reading]').hidden);
      await oldArchive.fire('click');
      await pending.reached;
      assert.deepEqual(changes(page), []);
    } finally {
      pending.release();
    }
  });
});

test('arrow movement updates the cursor and the archive key changes the focused row', async () => {
  const it = await setUp();
  await withMail(it, hashOf(it.account, { place: 'primary' }, 'pt-work-timber'), { wide: true }, async ({ page }) => {
    await ready(page);
    const list = q(page, '[data-mail-rows]');
    const links = list.querySelectorAll('.mail-row-link');
    const index = links.findIndex((link, i) => i > 0 && link.getAttribute('data-mail-row-thread') !== 'pt-work-timber');
    links[index - 1]!.focus();
    await list.fire('keydown', { key: 'ArrowDown', target: links[index - 1] });
    const focused = links[index]!;
    assert.equal(page.document.activeElement, focused);
    const thread = focused.getAttribute('data-mail-row-thread')!;
    assert.ok(q(page, `[data-mail-row="${thread}"]`).querySelector('[data-mail-cursor="here"]'));
    await page.document.fire('keydown', { key: 'e', target: focused });
    await page.until(() => !picks(page).includes(thread), 'archived focused conversation');
    await page.idle();
    assert.deepEqual(changes(page).map((change) => change.threads), [thread]);
  });
});

test('opening a conversation from a row focuses the reading pane, and Escape or Close returns focus to that row', async () => {
  const it = await setUp();
  await withMail(it, hashOf(it.account, { place: 'primary' }), { wide: true }, async ({ page }) => {
    await ready(page);
    const row = q(page, '.mail-row-link');
    const thread = row.getAttribute('data-mail-row-thread');
    const link = () => q(page, `[data-mail-row="${thread}"] .mail-row-link`);
    const reading = q(page, '[data-mail-reading]');
    row.focus();
    // The browser follows a focused link on Enter. The stand-in changes
    // the address directly, then checks the page's focus handoff.
    page.go(row.getAttribute('href')!);
    await page.until(() => !reading.hidden && page.document.activeElement === reading, 'reading pane takes focus');
    await page.until(() => q(page, '[data-mail-thread]').textContent !== '', 'conversation loaded');
    await page.idle();
    // Put the source row below the visible independent list while the reader
    // owns focus. The stand-in has no layout, so supply these rectangles.
    const list = Object.assign(q(page, '[data-mail-list]'), {
      clientTop: 0, clientHeight: 120, scrollTop: 0, getBoundingClientRect: () => ({ top: 100 }),
    });
    Object.assign(link().closest('[data-mail-row]')!, {
      getBoundingClientRect: () => ({ top: 260 - list.scrollTop, bottom: 300 - list.scrollTop }),
    });
    await page.document.fire('keydown', { key: 'Escape', target: reading });
    assert.equal(page.document.activeElement, link());
    assert.equal(reading.hidden, false);
    assert.equal(list.scrollTop, 80, 'only the list moves far enough to reveal the focused row');
    list.clientHeight = 0; // Return to stand-in geometry before Close redraws the list.
    await q(page, '[data-mail-rows]').fire('click', { target: link(), detail: 0 });
    assert.equal(page.document.activeElement, reading, 'the already open row can enter reading again');
    const close = q(page, '[data-mail-back]');
    close.focus();
    page.go(close.getAttribute('href')!);
    await page.until(() => reading.hidden && page.document.activeElement === link(), 'Close returns to the conversation row');
  });
});

test('Close from the Mail reader preserves the mailbox and the list route that opened it', async () => {
  const it = await setUp(true);
  const cases: { wide: boolean; account: string; where: Record<string, string>; title: string }[] = [
    { wide: true, account: it.account, where: { search: 'fence' }, title: 'Search: fence' },
    { wide: false, account: it.home!, where: { place: 'primary' }, title: 'Primary' },
  ];
  for (const { wide, account, where, title } of cases) {
    const list = hashOf(account, where);
    await withMail(it, list, { wide }, async ({ page }) => {
      await page.until(() => page.document.querySelector('.mail-row-link') !== null, 'mail rows');
      const row = q(page, '.mail-row-link');
      row.focus();
      page.go(row.getAttribute('href')!);
      await page.until(() => q(page, '[data-mail-thread]').textContent !== '', 'conversation loaded');
      const close = q(page, '[data-mail-back]');
      assert.equal(close.getAttribute('href'), list);
      close.focus();
      const closeRequests = page.requests.length;
      page.go(close.getAttribute('href')!);
      await page.until(() => q(page, '[data-mail-reading]').hidden && q(page, '[data-mail-place-title]').textContent === title, 'the original list is shown');
      assert.equal(q(page, '[data-mail-box]').value, account);
      assert.equal(q(page, '[data-mail-words]').value, where.search ?? '');
      // The list can appear before its refresh and the view's status read.
      // Let this draw reach the status read before withMail drains the page.
      await page.until(() => page.requests.slice(closeRequests).some(({ operation }) => operation === 'sort_status'),
        'the status read after Close finishes drawing the list');
    });
  }
});

test('after archiving with focus on a row or the selection bar, focus moves to a remaining row or the heading', async () => {
  const it = await setUp();
  await withMail(it, hashOf(it.account, { place: 'primary' }), { wide: true }, async ({ page }) => {
    await ready(page);
    const original = picks(page);
    const first = original[0]!;
    const link = (thread: string) => q(page, `[data-mail-row="${thread}"] .mail-row-link`);
    const archivePicked = async () => {
      const button = q(page, '[data-mail-actions] [data-mail-change="archive"]');
      button.focus();
      await button.fire('click');
    };
    link(first).focus();
    await page.document.fire('keydown', { key: 'e', target: link(first) });
    await page.until(() => !picks(page).includes(first), 'first row gone');
    await page.idle();
    assert.equal(page.document.activeElement, link(original[1]!));
    await pick(page, original.at(-1)!);
    await archivePicked();
    await page.until(() => !picks(page).includes(original.at(-1)!), 'last row gone');
    await page.idle();
    assert.equal(page.document.activeElement, link(original.at(-2)!));
    await q(page, '[data-mail-pick-all]').fire('change');
    await archivePicked();
    await page.until(() => picks(page).length === 0, 'all rows gone');
    await page.idle();
    assert.equal(page.document.activeElement, q(page, '[data-mail-place-title]'));
  });
});

test('the refreshed list reveals the row focused after Close and leaves an unrelated active control alone', async () => {
  const it = await setUp();
  await withMail(it, hashOf(it.account, { place: 'primary' }), { wide: true }, async ({ page, idb }) => {
    await ready(page);
    const original = picks(page);
    const thread = original[0]!;
    const link = () => q(page, `[data-mail-row="${thread}"] .mail-row-link`);
    const list = Object.assign(q(page, '[data-mail-list]'), {
      scrollTop: 0, clientHeight: 120, clientTop: 0, getBoundingClientRect: () => ({ top: 100 }),
    });
    const document = page.document as PageNode & { createElement(tag: string): PageNode };
    const create = document.createElement.bind(document);
    document.createElement = (tag) => {
      const node = create(tag);
      if (tag === 'li') {
        Object.assign(node, { getBoundingClientRect: () => {
          const at = picks(page).indexOf(node.getAttribute('data-mail-row')!);
          const top = 100 + at * 44 - list.scrollTop;
          return { top, bottom: top + 44 };
        } });
      }
      return node;
    };
    const reader = Object.assign(q(page, '[data-mail-reading]'), { scrollTop: 89 });
    const mailbox = q(page, '[data-mail-box]');
    const reordered = [...original.slice(1), thread];

    for (const moveFocus of [false, true]) {
      link().focus();
      page.go(link().getAttribute('href')!);
      await page.until(() => !reader.hidden && q(page, '[data-mail-thread]').textContent !== '', 'conversation open');
      await page.idle();
      list.scrollTop = moveFocus ? 0 : 44;
      const close = q(page, '[data-mail-back]');
      close.focus();
      // Gmail's unread changes leave this cached order usable while its
      // newer provider order is on the way.
      kept(idb, 'place').find((record) => record.key === 'primary')!.data.mark = '1';
      const order = moveFocus ? original : reordered;
      page.rewrite('mail_list', (answer) => ({ ...answer, order }));
      const pending = page.hold('mail_list', 10_000);
      try {
        page.go(close.getAttribute('href')!);
        await pending.reached;
        assert.equal(page.document.activeElement, link(), 'the cached draw returns focus');
        assert.equal(list.scrollTop, moveFocus ? original.length * 44 - 120 : 0, 'the cached draw reveals the row');
        if (moveFocus) mailbox.focus();
        const before = list.scrollTop;
        const readerBefore = reader.scrollTop;
        pending.release();
        await page.until(() => JSON.stringify(picks(page)) === JSON.stringify(order), 'the provider reorder drawn');
        await page.idle();
        assert.equal(page.document.activeElement, moveFocus ? mailbox : link());
        assert.equal(list.scrollTop, moveFocus ? before : original.length * 44 - 120);
        assert.equal(reader.scrollTop, readerBefore);
        assert.equal(reader.hidden, true);
      } finally {
        pending.release();
      }
    }
  });
});

async function withRefreshAfterClose(body: (page: StandInPage, thread: string, resume: () => void) => Promise<void>, removeThread = false): Promise<void> {
  const it = await setUp();
  await withMail(it, hashOf(it.account, { place: 'primary' }), { wide: true }, async ({ page, idb }) => {
    await ready(page);
    const thread = picks(page)[0]!;
    const link = () => q(page, `[data-mail-row="${thread}"] .mail-row-link`);
    link().focus();
    page.go(link().getAttribute('href')!);
    await page.until(() => q(page, '[data-mail-thread]').textContent !== '', 'conversation open');
    await page.idle();
    const close = q(page, '[data-mail-back]');
    close.focus();
    kept(idb, 'place').find((record) => record.key === 'primary')!.data.mark = '1';
    // The reading ahead can still list other places while Close refreshes Primary.
    const firstPrimary = (input: Record<string, unknown>) =>
      input.account === it.account && input.place === 'primary' && input.page === undefined;
    if (removeThread) {
      page.rewrite('mail_list', (answer) => {
        assert.equal(answer.result, 'listed');
        assert.ok(answer.order.includes(thread), 'the refreshed Primary result includes the selected conversation before removal');
        return {
          ...answer,
          order: answer.order.filter((id: string) => id !== thread),
          rows: answer.rows.filter((row: { thread: string }) => row.thread !== thread),
        };
      }, { when: firstPrimary });
    }
    const pending = page.hold('mail_list', 10_000, firstPrimary);
    try {
      page.go(close.getAttribute('href')!);
      await pending.reached;
      assert.equal(page.document.activeElement === link(), true, 'the cached list returns focus to the same conversation link');
      await body(page, thread, pending.release);
    } finally {
      pending.release();
    }
  });
}

test('the labels refresh after Close restores focus to Starred or the current place if a label is gone', async () => {
  for (const keep of [true, false]) {
    await withRefreshAfterClose(async (page, _thread, resume) => {
      const key = keep ? 'starred' : 'label:Label_billing';
      const selector = `[data-mail-place="${key}"]`;
      await q(page, '[data-mail-places-toggle]').fire('click');
      const before = q(page, selector);
      before.focus();
      if (!keep) {
        page.rewrite('mail_labels', (answer) => ({
          ...answer,
          labels: answer.labels.filter((label: { id: string }) => label.id !== 'Label_billing'),
        }));
      }
      resume();
      await page.until(() => page.document.querySelector(selector) !== before, 'the places are redrawn');
      await page.idle();
      assert.equal(page.document.activeElement === q(page, keep ? selector : '[data-mail-place="primary"]'), true, 'the refreshed Places picker owns focus');
    });
  }
});

test('the list refresh after Close restores a focused bulk Archive button or falls back to Pick all', async () => {
  for (const keep of [true, false]) {
    await withRefreshAfterClose(async (page, thread, resume) => {
      const selector = '[data-mail-actions] [data-mail-change="archive"]';
      await pick(page, thread);
      const before = q(page, selector);
      before.focus();
      resume();
      await page.until(() => page.document.querySelector(selector) !== before, 'the bulk toolbar is redrawn');
      await page.idle();
      assert.equal(page.document.activeElement === q(page, keep ? selector : '[data-mail-pick-all]'), true, 'the refreshed bulk toolbar owns focus');
      assert.equal(picks(page).includes(thread), keep, 'the selected conversation is present only when it survived the refresh');
      assert.equal(q(page, '[data-mail-actions]').getAttribute('data-picked'), keep ? 'yes' : 'no');
      assert.deepEqual(changes(page), [], 'focus recovery sends no change');
    }, !keep);
  }
});

test('a narrow refresh reveals Primary inside the picker when a deep place is removed', async () => {
  const it = await setUp();
  await withMail(it, hashOf(it.account, { place: 'primary' }), { wide: false }, async ({ page, idb }) => {
    await ready(page);
    const extra = Array.from({ length: 40 }, (_, index) => ({
      id: `fixture-${index}`, name: `Fixture label ${index}`, kind: 'label', shown: true, unread: 0,
    }));
    const gone = extra.at(-1)!;
    const labels = kept(idb, 'labels').find((record) => record.key === 'labels')!;
    labels.data.labels = [...labels.data.labels, ...extra];
    page.go(q(page, '.mail-row-link').getAttribute('href')!);
    await page.until(() => q(page, '[data-mail-thread]').textContent !== '', 'conversation open');
    await page.idle();

    const close = q(page, '[data-mail-back]');
    kept(idb, 'place').find((record) => record.key === 'primary')!.data.mark = '1';
    page.rewrite('mail_labels', (answer) => ({ ...answer, labels: [...answer.labels, ...extra.slice(0, -1)] }));
    const pending = page.hold('mail_list', 10_000);
    try {
      page.go(close.getAttribute('href')!);
      await pending.reached;
      await q(page, '[data-mail-places-toggle]').fire('click');
      const selector = `[data-mail-place="label:${gone.id}"]`;
      q(page, selector).focus();
      // The stand-in has no layout. Position Primary above the picker after
      // scrolling to the deep label. Its fallback must move only the picker.
      const body = Object.assign(q(page, 'body'), { scrollTop: 32 });
      const picker = Object.assign(q(page, '[data-mail-places-box]'), {
        scrollTop: 1300, clientHeight: 500, clientTop: 0, getBoundingClientRect: () => ({ top: 100 }),
      });
      const primaryTop = () => 130 - picker.scrollTop;
      const document = page.document as PageNode & { createElement(tag: string): PageNode };
      const create = document.createElement.bind(document);
      document.createElement = (tag) => {
        const node = create(tag);
        if (tag === 'a') Object.assign(node, { getBoundingClientRect: () => ({ top: primaryTop(), bottom: primaryTop() + 44 }) });
        return node;
      };
      pending.release();
      await page.until(() => page.document.querySelector(selector) === null, 'the label is removed');
      await page.idle();
      assert.equal(page.document.activeElement, q(page, '[data-mail-place="primary"]'));
      assert.equal(primaryTop(), 100, 'the focused fallback is revealed at the top of the picker');
      assert.equal(body.scrollTop, 32, 'the page does not move');
    } finally {
      pending.release();
    }
  });
});

test('a held list from a previous place cannot replace the current rows or footer', async () => {
  const it = await setUp();
  await withMail(it, hashOf(it.account, { place: 'primary' }), { wide: true }, async ({ page }) => {
    await ready(page);
    await page.idle();
    const held = page.hold('mail_list', undefined, (input) => input.search === 'porch');
    page.go(hashOf(it.account, { search: 'porch' }));
    await held.reached;
    page.go(hashOf(it.account, { place: 'primary' }));
    await page.until(() => status(page).startsWith('Up to date with Gmail. Read at'), 'the current page status');
    const shown = picks(page);
    const footer = status(page);
    held.release();
    await page.idle();
    assert.deepEqual(picks(page), shown);
    assert.equal(status(page), footer);
  });
});

test('the open conversation is read again at a refresh even when what changed could not be asked', async () => {
  const it = await setUp();
  await withMail(it, hashOf(it.account, { place: 'primary' }), { wide: true }, async ({ page }) => {
    await ready(page);
    const [first] = picks(page) as [string];
    page.go(hashOf(it.account, { place: 'primary' }, first));
    await page.until(() => page.document.querySelectorAll('[data-mail-thread] .mail-message').length > 0, 'open');
    await page.idle();
    const reads = () => page.requests.filter((one) => one.operation === 'thread_get').length;
    const before = reads();
    page.rewrite('mail_changes', () => ({ result: 'not_reachable', description: 'Gmail could not be reached.' }));
    await page.windowEvent('focus', {});
    await page.until(() => reads() > before, 'read again');
  });
});

test('a tab already open lets go of a mailbox another tab found signed in again as another address, at its next refresh, and lists the mailboxes again', async () => {
  const it = await setUp();
  await withMail(it, hashOf(it.account, { place: 'primary' }), { wide: true }, async ({ page, idb }) => {
    await ready(page);
    const lists = () => page.requests.filter((one) => one.operation === 'account_list').length;
    const before = lists();
    const marker = kept(idb, 'mark').find((record) => record.key === 'address')!;
    const address = marker.data;
    // What another tab writes once it has wiped this mailbox's mail.
    marker.data = 'someone-else@harbour-joinery.example';
    const draws = q(page, '[data-mail-place-title]');
    await page.windowEvent('focus', {});
    await page.until(() => lists() > before, 'the mailboxes listed again');
    await page.until(() => status(page).startsWith('Up to date with Gmail') && draws.textContent === 'Primary', 'drawn anew');
    assert.equal(kept(idb, 'mark').find((record) => record.key === 'address')!.data, address);
  });
});

// ----- Fix round one.

test('only rows on screen are picked or changed: a conversation Gmail listed but could not read, held nowhere, is never picked or sent', async () => {
  const it = await setUp();
  await withMail(it, hashOf(it.account, { place: 'primary' }), { wide: true }, async ({ page, idb }) => {
    await ready(page);
    const ghost = 'pt-ghost-0001';
    // The place made older than the mailbox's change, so the refresh lists it
    // again; Gmail's answer lists one more conversation it could not read.
    kept(idb, 'place').find((record) => record.key === 'primary')!.data.mark = '1';
    page.rewrite('mail_list', (answer) => ({ ...answer, order: [...answer.order, ghost], not_read: [...(answer.not_read ?? []), ghost] }), { when: (input) => input.place === 'primary' && input.page === undefined });
    await page.windowEvent('focus', {});
    await page.until(() => status(page).startsWith('Read from Gmail now, but for 1'), 'the partial list');
    await page.idle();
    const drawn = picks(page);
    assert.equal(drawn.includes(ghost), false, 'not drawn');
    // j moves over the rows drawn only, and Pick all picks them only.
    for (let index = 0; index < drawn.length + 3; index += 1) {
      await page.document.fire('keydown', { key: 'j' });
    }
    await q(page, '[data-mail-pick-all]').fire('change');
    assert.ok(q(page, '[data-mail-actions]').textContent.includes(`${drawn.length} picked`));
    await q(page, '[data-mail-change="trash"]').fire('click');
    await page.until(() => changes(page).length === 1, 'sent');
    assert.deepEqual(changes(page)[0]!.threads.split(',').sort(), [...drawn].sort());
    await page.until(() => notice(page) !== '', 'answered');
  });
});

test('a refusal of a change made in another view is put back there only: the place on screen keeps its own rows, picks and key targets', async () => {
  const it = await setUp();
  await withMail(it, hashOf(it.account, { place: 'primary' }), { wide: true }, async ({ page, idb }) => {
    await ready(page);
    // A Primary conversation that is not in the Billing label.
    const first = picks(page).find((thread) => thread !== 'pt-work-stone' && thread !== 'pt-work-timber')!;
    page.rewrite('mail_change', (answer) => ({ ...answer, result: 'changed', threads: [{ thread: first, outcome: 'not_done', reason: 'rate_limited' }] }));
    const held = page.hold('mail_change');
    await pick(page, first);
    void q(page, '[data-mail-change="archive"]').fire('click');
    await held.reached;
    page.go(hashOf(it.account, { place: 'label:Label_billing' }));
    await page.until(() => q(page, '[data-mail-place-title]').textContent === 'Billing' && status(page).startsWith('Up to date') && picks(page).length > 0 && picks(page).every((thread) => thread === 'pt-work-stone' || thread === 'pt-work-timber'), 'Billing shown');
    const shown = picks(page);
    assert.equal(shown.includes(first), false);
    held.release();
    await page.idle();
    // A redraw of the place on screen, as the next refresh makes.
    await page.windowEvent('focus', {});
    await page.idle();
    assert.deepEqual(picks(page), shown, 'no row put into the place on screen');
    assert.ok(q(page, '[data-mail-actions]').textContent.includes('Pick all on this page'), 'nothing picked');
    // Put back where it came from, on this device.
    assert.ok(kept(idb, 'place').find((record) => record.key === 'primary')!.data.order.includes(first));
    // The keys reach only the rows on screen.
    for (let index = 0; index < shown.length + 3; index += 1) {
      await page.document.fire('keydown', { key: 'j' });
      await page.document.fire('keydown', { key: 'x' });
    }
    await page.document.fire('keydown', { key: 's' });
    await page.until(() => changes(page).length === 2, 'sent');
    for (const thread of changes(page)[1]!.threads.split(',')) {
      assert.ok(shown.includes(thread), thread);
    }
  });
});

// The calls the page made after its first mail_change, by name and conversation.
function readsAfterChange(page: StandInPage): { operation: string; thread?: string }[] {
  const sentAt = page.requests.findIndex((one) => one.operation === 'mail_change');
  return page.requests.slice(sentAt).map((one) => ({ operation: one.operation, thread: (one.input as { thread?: string } | null)?.thread }));
}

test('an answer that could not be told for certain is said as not known, keeps the row as it was, and reads that conversation again by its ID', async () => {
  const it = await setUp();
  await withMail(it, hashOf(it.account, { place: 'primary' }), { wide: true }, async ({ page, idb }) => {
    await ready(page);
    const [first] = picks(page) as [string];
    page.rewrite('mail_change', (answer) => ({ ...answer, result: 'changed', threads: [{ thread: first, outcome: 'not_done', reason: 'unclear' }] }));
    await pick(page, first);
    await q(page, '[data-mail-change="archive"]').fire('click');
    await page.until(() => notice(page) !== '', 'the line');
    assert.equal(notice(page), 'Diligent could not tell whether Gmail made this change to 1 conversation; it is being read again from Gmail.');
    assert.equal(q(page, '[data-notice-undo]').hidden, true, 'no Undo');
    // At once, not at the refresh every 30 seconds: by the time the page is quiet.
    await page.idle();
    assert.ok(readsAfterChange(page).some((one) => one.operation === 'thread_get' && one.thread === first), 'read again by its ID');
    // The row stays where it was, and holds what Gmail says now: the install did archive it.
    assert.ok(picks(page).includes(first), 'never removed');
    const row = kept(idb, 'row').find((record) => record.key === first)!;
    assert.equal(row.data.labels.includes('INBOX'), false, "Gmail's own labels now");
  });
});

test('a change the install did not answer, even sent again with its request ID, is said as not known, and that conversation is read again by its ID', async () => {
  const it = await setUp();
  await withMail(it, hashOf(it.account, { place: 'primary' }), { wide: true }, async ({ page }) => {
    await ready(page);
    const [first] = picks(page) as [string];
    page.rewrite('mail_change', () => ({ result: 'unavailable', description: 'The install did not answer.' }), { times: 2 });
    await pick(page, first);
    await q(page, '[data-mail-change="archive"]').fire('click');
    await page.until(() => notice(page) !== '', 'the line');
    assert.equal(notice(page), 'Diligent could not tell whether Gmail made this change to 1 conversation; it is being read again from Gmail.');
    const sent = changes(page);
    assert.equal(sent.length, 2, 'sent once more');
    assert.equal(sent[0]!.request_id, sent[1]!.request_id, 'with the same request ID');
    await page.idle();
    assert.ok(readsAfterChange(page).some((one) => one.operation === 'thread_get' && one.thread === first), 'read again by its ID');
    assert.ok(picks(page).includes(first), 'never removed');
  });
});

test('a place opened while a change is on its way shows the conversation as Gmail has it when the outcome could not be told and Gmail made no change', async () => {
  const it = await setUp();
  await withMail(it, hashOf(it.account, { place: 'primary' }), { wide: true }, async ({ page, idb }) => {
    await ready(page);
    const [first] = picks(page) as [string];
    const bold = () => page.document.querySelector(`.mail-row.mail-unread [data-mail-pick="${first}"]`) !== null;
    assert.ok(kept(idb, 'place').some((record) => record.key === 'all'), 'All Mail warmed');
    // Gmail is never asked: it makes no change, and its change number does not move.
    page.rewrite('mail_change', () => ({ result: 'changed', description: 'Not known.', change: 'unread', threads: [{ thread: first, outcome: 'not_done', reason: 'unclear' }] }), { unsent: true });
    const held = page.hold('mail_change');
    await pick(page, first);
    void q(page, '[data-mail-change="unread"]').fire('click');
    await held.reached;
    page.go(hashOf(it.account, { place: 'all' }));
    await page.until(() => q(page, '[data-mail-place-title]').textContent === 'All Mail' && picks(page).includes(first) && bold(), 'All Mail, the conversation shown as changed');
    const shown = picks(page);
    held.release();
    await page.until(() => readsAfterChange(page).some((one) => one.operation === 'thread_get' && one.thread === first), 'read again by its ID');
    await page.until(() => picks(page).includes(first) && !bold(), 'as Gmail has it: read');
    await page.idle();
    assert.deepEqual(picks(page), shown, "All Mail's own rows");
    assert.equal(kept(idb, 'row').find((record) => record.key === first)!.data.unread, false);
  });
});

test('a conversation loaded by Show more whose change could not be told is read again by its ID, and shown as Gmail has it', async () => {
  const it = await setUp();
  await withMail(it, hashOf(it.account, { place: 'primary' }), { wide: true }, async ({ page, idb }) => {
    await ready(page);
    // Gmail's first page made to end one conversation early, and its next page to hold it.
    let cut: string | null = null;
    kept(idb, 'place').find((record) => record.key === 'primary')!.data.mark = '1';
    page.rewrite(
      'mail_list',
      (answer) => {
        cut = answer.order.at(-1);
        return { ...answer, order: answer.order.slice(0, -1), rows: answer.rows.filter((row: { thread: string }) => row.thread !== cut), next: 'pretend-next-page' };
      },
      { when: (input) => input.place === 'primary' && input.page === undefined },
    );
    await page.windowEvent('focus', {});
    await page.until(() => cut !== null && !q(page, '[data-mail-more]').hidden, 'a first page with Show more');
    await page.idle();
    const later = cut! as string;
    assert.equal(picks(page).includes(later), false);
    // Its row as Gmail last gave it, which the next page brings.
    const held = kept(idb, 'row').find((record) => record.key === later)!.data;
    page.rewrite('mail_list', () => ({ result: 'listed', description: 'The next page.', rows: [held], order: [later], next: null, not_read: [] }), { unsent: true, when: (input) => input.page === 'pretend-next-page' });
    await q(page, '[data-mail-more]').fire('click');
    await page.until(() => picks(page).includes(later), 'loaded by Show more');
    const bold = () => page.document.querySelector(`.mail-row.mail-unread [data-mail-pick="${later}"]`) !== null;
    const was = bold();
    const change = was ? 'read' : 'unread';
    page.rewrite('mail_change', () => ({ result: 'changed', description: 'Not known.', change, threads: [{ thread: later, outcome: 'not_done', reason: 'unclear' }] }), { unsent: true });
    await pick(page, later);
    void q(page, `[data-mail-change="${change}"]`).fire('click');
    await page.until(() => bold() !== was, 'shown as changed at once');
    await page.until(() => notice(page).startsWith('Diligent could not tell'), 'not known');
    await page.idle();
    assert.ok(readsAfterChange(page).some((one) => one.operation === 'thread_get' && one.thread === later), 'read again by its ID');
    assert.ok(picks(page).includes(later), 'still on the page');
    assert.equal(bold(), was, 'as Gmail has it: unchanged');
  });
});

test('after the return from Google to Mailboxes with the mailbox signed in as another address, Mail lets go of the first address at its next refresh', async () => {
  const it = await setUp();
  await withMail(it, hashOf(it.account, { place: 'primary' }), { wide: true }, async ({ page, idb }) => {
    await ready(page);
    const before = kept(idb, 'mark').find((record) => record.key === 'address')!.data;
    // Signed in again, as another address, and sent back to Mailboxes.
    const start = await it.person.call('account_connect_start', { account: it.account });
    const address = 'robin.new@harbour-joinery.example';
    // The browser's return, sent past the stand-in page, which stands in for this page's own requests only.
    assert.equal(await returnPast(it.install.origin, pretendAllow(String(start.address), { as: PRETEND_ACCOUNTS.work, email: address })), '/#/accounts?returned=connected');
    page.go('#/accounts?returned=connected');
    await page.until(() => page.document.querySelectorAll('[data-accounts] li').length > 0, 'Mailboxes');
    await page.idle();
    const marker = kept(idb, 'mark').find((record) => record.key === 'address')!.data;
    assert.notEqual(before, address);
    assert.equal(marker, address, "this device's mark is the new address");
    assert.equal(kept(idb, 'row').length, 0, "the first address's mail is off this device");
    // Back to Mail, which listed the mailboxes before: its refresh finds the mark changed.
    const lists = page.requests.filter((one) => one.operation === 'account_list').length;
    page.go(hashOf(it.account, { place: 'primary' }));
    await page.until(() => page.requests.filter((one) => one.operation === 'account_list').length > lists, 'the mailboxes listed again');
    await page.until(() => status(page).startsWith('Up to date with Gmail'), 'drawn anew');
  });
});

test('a mailbox found signed in only to read by a change says so in plain words, and offers no change after', async () => {
  const it = await setUp(true);
  await withMail(it, hashOf(it.home!, { place: 'primary' }), { wide: true }, async ({ page }) => {
    // The list from before its sign-in narrowed: the screen believes it may change it.
    page.rewrite('account_list', (answer) => ({ ...answer, accounts: answer.accounts.map((one: { id: string }) => ({ ...one, can_change: true })) }), { times: 5 });
    await page.until(() => status(page).startsWith('Up to date with Gmail') && picks(page).length >= 1, 'the Home mailbox read');
    await page.idle();
    const [first] = picks(page) as [string];
    await pick(page, first);
    await q(page, '[data-mail-change="star"]').fire('click');
    await page.until(() => notice(page) !== '', 'the line');
    assert.equal(notice(page), 'Sign in to Google again to let Diligent change this mailbox.');
    assert.equal(q(page, '[data-mail-read-only]').textContent, 'Sign in to Google again to let Diligent change this mailbox.');
  });
});

test('a key held down is one press: its repeats pick and change nothing', async () => {
  const it = await setUp();
  await withMail(it, hashOf(it.account, { place: 'primary' }), { wide: true }, async ({ page }) => {
    await ready(page);
    const [first] = picks(page) as [string];
    await page.document.fire('keydown', { key: 'j' });
    await page.document.fire('keydown', { key: 'x' });
    await page.document.fire('keydown', { key: 'x', repeat: true });
    assert.ok(q(page, '[data-mail-actions]').textContent.includes('1 picked'), 'a repeat of x does not unpick');
    await page.document.fire('keydown', { key: 's' });
    await page.until(() => notice(page) === 'Starred 1 conversation.', 'starred');
    // Still held when the answer came: the repeats send nothing.
    for (const key of ['s', 's', '#', 'e', 'I', 'U', '!']) {
      await page.document.fire('keydown', { key, repeat: true });
    }
    await page.idle();
    assert.equal(changes(page).length, 1);
    assert.equal(changes(page)[0]!.threads, first);
  });
});

test('a place opened while a change is on its way is drawn again true when Gmail refuses it, with no row, pick or key target added', async () => {
  const it = await setUp();
  await withMail(it, hashOf(it.account, { place: 'primary' }), { wide: true }, async ({ page }) => {
    await ready(page);
    const [first] = picks(page) as [string];
    const bold = () => page.document.querySelector(`.mail-row.mail-unread [data-mail-pick="${first}"]`) !== null;
    assert.equal(bold(), false, 'read to begin with');
    page.rewrite('mail_change', (answer) => ({ ...answer, result: 'changed', threads: [{ thread: first, outcome: 'not_done', reason: 'rate_limited' }] }));
    const held = page.hold('mail_change');
    await pick(page, first);
    void q(page, '[data-mail-change="unread"]').fire('click');
    await held.reached;
    page.go(hashOf(it.account, { place: 'all' }));
    await page.until(() => q(page, '[data-mail-place-title]').textContent === 'All Mail' && picks(page).includes(first) && bold(), 'All Mail, the conversation shown as changed');
    const shown = picks(page);
    held.release();
    // Refused: All Mail shows it as it is in Gmail, its rows and picks its own.
    await page.until(() => !bold(), 'drawn again true');
    await page.idle();
    assert.deepEqual(picks(page), shown);
    assert.ok(q(page, '[data-mail-actions]').textContent.includes('Pick all on this page'), 'nothing picked');
    assert.equal(notice(page), '', 'no line for a view gone');
  });
});
