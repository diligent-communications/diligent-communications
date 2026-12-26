// The Mail tab on the stand-in page: the screen's own script on its own HTML,
// against a test install with the pretend Google and the pretend Gmail inside
// it, with a stand-in for the browser's
// IndexedDB. What the locked frame itself does in a browser is checked by
// `frame-check.ts`, which a person runs; the contract says so.
import assert from 'node:assert/strict';
import { resolveObjectURL } from 'node:buffer';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, before, test } from 'node:test';
import type { Link } from '../../../contracts/link.ts';
import type { Matter } from '../../../contracts/matter.ts';
import { newMatterId, newMatterWrites } from '../../brief/src/brief.ts';
import { connect } from '../../connections/test/helpers/connect.ts';
import { NATIVE_DRAFT_SHAPES } from '../../connections/test/helpers/pretend-gmail.ts';
import { PRETEND_ACCOUNTS, pretendSetup } from '../../connections/test/helpers/pretend-google.ts';
import { effectsTables } from '../../effects/src/fence.ts';
import { replyRecoveryStep } from '../../effects/src/reply-recovery.ts';
import { madeUp, startInstall } from '../../host/test/helpers/local-install.ts';
import type { Install } from '../../host/test/helpers/local-install.ts';
import { PART_TABLES } from '../../host/src/parts.ts';
import { agentConnection, commandLine, screen } from '../../host/test/helpers/ways.ts';
import type { Screen } from '../../host/test/helpers/ways.ts';
import { linkWrite, newLinkId } from '../../links/src/links.ts';
import { newMessageId, noticeWrite } from '../../sources/src/sources.ts';
import { openStore } from '../../store/src/store.ts';
import { openPage } from './helpers/stand-in-page.ts';
import type { PageNode, StandInPage } from './helpers/stand-in-page.ts';
import { standInIndexedDB } from './helpers/stand-in-indexeddb.ts';

const publicFolder = path.join(import.meta.dirname, '..', 'public');
const script = pathToFileURL(path.join(publicFolder, 'app.js'));
let install: Install;
let person: Screen;
let html: string;
let account: string;
const password = madeUp('password');

before(async () => {
  install = await startInstall({ pretendGoogle: true });
  person = screen(install);
  html = await readFile(path.join(publicFolder, 'index.html'), 'utf8');
  assert.equal((await person.call('password_set', { code: install.setupCode, password })).result, 'set');
  await connect(install, person, { label: 'Work', ...pretendSetup(madeUp('secret')) }, PRETEND_ACCOUNTS.work);
  account = ((await person.call('account_list')).accounts as { id: string }[])[0]!.id;
});

after(async () => {
  await install?.close();
});

type Opened = { page: StandInPage; idb: ReturnType<typeof standInIndexedDB>; tabs: ReturnType<typeof otherTabs> };

// The browser's channel to this page's other tabs, as far as the page uses
// it: what the page told them, and a way for the test to speak as one of them.
function otherTabs() {
  const told: unknown[] = [];
  const listeners: ((event: { data: unknown }) => void)[] = [];
  class Channel {
    constructor(name: string) {
      assert.equal(name, 'diligent-mail');
    }
    postMessage(message: unknown) {
      told.push(structuredClone(message));
    }
    addEventListener(type: string, listener: (event: { data: unknown }) => void) {
      assert.equal(type, 'message');
      listeners.push(listener);
    }
    close() {}
  }
  return { Channel, told, say: (data: unknown) => listeners.forEach((listener) => listener({ data: structuredClone(data) })) };
}

// The store's own record of the sign-in it belongs to, as the cache writes it.
const OWNER_ID = 'meta\u0000\u0000owner';
function ownedBy(signin: string): [string, unknown] {
  return [OWNER_ID, { id: OWNER_ID, kind: 'meta', account: '', key: 'owner', read_at: Infinity, used_at: 0, size: 0, data: signin }];
}
const HOUR = 3_600_000;

type TabStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
type ReplyLocks = { request(name: string, options: { ifAvailable: boolean }, work: (lease: object | null) => Promise<void>): Promise<void> };

async function withMail(hash: string, options: { wide: boolean; split?: boolean; idb?: ReturnType<typeof standInIndexedDB>;
  sessionStorage?: TabStorage; locks?: ReplyLocks; noBroadcast?: boolean; on?: { install: Install; person: Screen } }, body: (opened: Opened) => Promise<void>): Promise<void> {
  const idb = options.idb ?? standInIndexedDB();
  const tabs = otherTabs();
  const fixture = options.on ?? { install, person };
  const page = await openPage({
    html,
    script,
    hash,
    origin: fixture.install.origin,
    headers: () => ({ origin: fixture.install.origin, 'sec-fetch-site': 'same-origin', cookie: Array.from(fixture.person.cookies, ([name, value]) => `${name}=${value}`).join('; ') }),
    ...(options.on === undefined ? {} : { cookies: (headers: string[]) => {
      for (const header of headers) {
        const [pair, ...attributes] = header.split(';').map((part) => part.trim());
        const [name, ...value] = pair!.split('=');
        if (attributes.some((attribute) => attribute.toLowerCase() === 'max-age=0')) fixture.person.cookies.delete(name!);
        else fixture.person.cookies.set(name!, value.join('='));
      }
    } }),
    media: (query) => (query === '(min-width: 1000px)' ? options.wide : query === '(min-width: 1024px)' ? options.split === true : query === '(max-width: 600px)' ? !options.wide : false),
    window: { indexedDB: idb, BroadcastChannel: options.noBroadcast ? undefined : tabs.Channel,
      sessionStorage: options.sessionStorage, navigator: { locks: options.locks } },
  });
  let failed: { error: unknown } | null = null;
  try {
    await body({ page, idb, tabs });
    // What the page still does once the test has seen what it waited for,
    // reading ahead among it, is let finish before the page is closed.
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

const q = (page: StandInPage, selector: string): PageNode => {
  const found = page.document.querySelector(selector);
  assert.ok(found !== null, `the page has ${selector}`);
  return found;
};

async function browserProof(host: Install = install, owner: Screen = person): Promise<string> {
  const response = await host.fetch('/api/whoami', {
    method: 'POST',
    headers: { origin: host.origin, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json',
      cookie: Array.from(owner.cookies, ([name, value]) => `${name}=${value}`).join('; ') },
    body: '{}',
  });
  const proof = response.headers.get('x-diligent-view-session');
  assert.ok(proof);
  await response.arrayBuffer();
  return proof;
}

async function signBackIn(page: StandInPage, owner: Screen, password: string): Promise<void> {
  const form = q(page, '[data-step="signin"] form[data-operation="sign_in"]');
  // An old read can show the walk before the sign-out form has finished.
  await page.until(() => form.closest('[hidden]') === null && form.getAttribute('aria-busy') === 'false',
    'the visible sign-in form after the sign-out answer');
  assert.equal((await owner.call('whoami')).result, 'not_signed_in', 'sign-out revoked the session');
  form.querySelector('input[name="password"]')!.value = password;
  await form.fire('submit');
  await page.until(() => !q(page, '[data-view="brief"]').hidden, 'the Brief after password sign-in');
  assert.ok(owner.cookies.has('diligent_session'), 'sign-in set a fresh session cookie');
  assert.equal((await owner.call('whoami')).result, 'you');
}

const subjects = (page: StandInPage): string[] => page.document.querySelectorAll('.mail-row .mail-subject-words').map((node) => node.textContent);
const status = (page: StandInPage): string => q(page, '[data-mail-status-text]').textContent;
const mailHash = (params: Record<string, string>, thread?: string) => `#/mail${thread === undefined ? '' : `/thread/${thread}`}?${new URLSearchParams({ account, ...params })}`;

// Control the compose and Undo timers together. The page fixture's own waits
// and the pretend install keep their real clocks.
function composeClock() {
  const set = globalThis.setTimeout;
  const clear = globalThis.clearTimeout;
  const now = Date.now;
  const nowMono = performance.now.bind(performance);
  const mono = Object.getOwnPropertyDescriptor(performance, 'now');
  const timers = new Map<ReturnType<typeof setTimeout>, { ms: number; run: () => void; wall: number; mono: number }>();
  globalThis.setTimeout = ((run: () => void, ms: number, ...args: unknown[]) => {
    if ((ms === 3000 || ms === 10_000) && /mail-(write|send)\.js/.test(new Error().stack ?? '')) {
      const id = {} as ReturnType<typeof setTimeout>;
      timers.set(id, { ms, run, wall: Date.now() + ms, mono: performance.now() + ms });
      return id;
    }
    return (set as (...given: unknown[]) => unknown)(run, ms, ...args);
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((id: ReturnType<typeof setTimeout>) => {
    if (!timers.delete(id)) clear(id);
  }) as typeof clearTimeout;
  return {
    count: (ms: number) => [...timers.values()].filter((timer) => timer.ms === ms).length,
    fire(ms: number) {
      const next = [...timers].find(([, timer]) => timer.ms === ms);
      assert.ok(next, `a ${ms} ms timer is scheduled`);
      const [id, timer] = next;
      timers.delete(id);
      if (ms === 10_000) {
        // Both checks around the device write see the same controlled time.
        const fromSend = () => (new Error().stack ?? '').includes('mail-send.js');
        Date.now = () => fromSend() ? timer.wall : now();
        Object.defineProperty(performance, 'now', { value: () => fromSend() ? timer.mono : nowMono(), configurable: true });
      }
      timer.run();
    },
    restore() {
      globalThis.setTimeout = set;
      globalThis.clearTimeout = clear;
      Date.now = now;
      if (mono === undefined) Reflect.deleteProperty(performance, 'now');
      else Object.defineProperty(performance, 'now', mono);
    },
  };
}

async function gmailSendCount(): Promise<number> {
  const answer = await install.fetch('/__test/gmail-send-count');
  assert.ok(answer.ok);
  const count = await answer.json();
  assert.equal(typeof count, 'number');
  return count as number;
}

const composeStatus = (page: StandInPage) => q(page, '[data-mail-write-status]').textContent;
const composeSend = (page: StandInPage) => q(page, '.mail-write-wide-send') as PageNode & { disabled: boolean };
const composeEdit = async (page: StandInPage, name: string, value: string) => {
  const field = q(page, `[data-mail-write-editor] [name="${name}"]`);
  field.value = value;
  await field.fire('input');
};

async function pressCase(subject: string, sends: number, run: (page: StandInPage, clock: ReturnType<typeof composeClock>, tabs: Opened['tabs']) => Promise<void>, storage: { idb?: Opened['idb']; sessionStorage?: TabStorage } = {}) {
  const before = await gmailSendCount();
  await withMail(mailHash({ place: 'primary' }), { wide: true, ...storage }, async ({ page, tabs }) => {
    await page.until(() => status(page).startsWith('Up to date'), 'Mail is ready');
    const clock = composeClock();
    try {
      await q(page, '[data-mail-write-compose]').fire('click');
      await page.until(() => page.document.querySelector('[data-mail-write-editor]') !== null, 'Compose is open');
      await composeEdit(page, 'to', 'arbor@example.test');
      await composeEdit(page, 'subject', subject);
      await composeEdit(page, 'text', 'The cabinet is ready.');
      await run(page, clock, tabs);
      await page.idle();
      assert.equal(page.requests.filter(({ operation }) => operation === 'mail_send').length, sends, 'send calls from the screen');
      assert.equal(await gmailSendCount() - before, sends, 'send requests that reached pretend Gmail');
    } finally {
      clock.restore();
    }
  });
}

function expireUndo(page: StandInPage, clock: ReturnType<typeof composeClock>) {
  assert.equal(clock.count(10_000), 1);
  assert.ok(q(page, '[data-mail-send-undo]'));
  assert.equal(page.requests.some(({ operation }) => operation === 'mail_send'), false);
  clock.fire(10_000);
  return page.until(() => /Gmail took the mail/.test(q(page, '[data-mail-send-notices]').textContent), 'the checked send outcome');
}

// The records the stand-in IndexedDB holds, by kind.
function kept(idb: ReturnType<typeof standInIndexedDB>, kind: string): { key: string; read_at: number; data: unknown }[] {
  return [...(idb.databases.get('diligent-mail')?.values() ?? [])].filter((record) => (record as { kind: string }).kind === kind) as { key: string; read_at: number; data: unknown }[];
}

test("Mail shows a mailbox's tabs, folders and labels with their counts, and the first page of a tab read from Gmail, kept on this device", async () => {
  await withMail('#/mail', { wide: true }, async ({ page, idb }) => {
    // The labels are drawn from mail_labels, which the stand-in has listed.
    // The wait is for that call and for the label on the page, within 60
    // seconds, not for the page to go quiet.
    await page.until(
      () => page.requests.some((request) => request.operation === 'mail_labels') && page.document.querySelector('[data-mail-place="label:Label_billing"]') !== null && status(page).startsWith('Up to date with Gmail'),
      'the labels and the page read from Gmail',
    );
    const places = page.document.querySelectorAll('[data-mail-place]').map((node) => node.getAttribute('data-mail-place'));
    assert.deepEqual(places, ['primary', 'updates', 'promotions', 'starred', 'important', 'sent', 'drafts', 'all', 'spam', 'trash', 'label:Label_billing']);
    assert.equal(q(page, '[data-mail-place="primary"]').getAttribute('aria-current'), 'page');
    assert.ok(q(page, '[data-mail-place="label:Label_billing"]').textContent.includes('Billing'));
    assert.equal(q(page, '[data-mail-place-title]').textContent, 'Primary');
    assert.ok(subjects(page).includes('Your timber order is confirmed'), 'a conversation of the Primary tab');
    assert.equal(q(page, '[data-view="mail"]').hidden, false);
    assert.equal(q(page, '[data-mail-status]').hidden, false, "Mail's own line in the status bar");
    assert.equal(q(page, '[data-status-bar]').hidden, false, 'the bar is shown with Mail, as with every view');
    // What the device keeps: rows, the place, the labels, the mailbox's change number and address, in IndexedDB.
    assert.ok(kept(idb, 'row').length > 0);
    assert.ok(kept(idb, 'place').some((record) => record.key === 'primary'));
    assert.equal(kept(idb, 'labels').length, 1);
    assert.deepEqual(kept(idb, 'mark').map((record) => record.key).sort(), ['address', 'mark']);
    // The reading ahead lists the other places. The wait is for that list:
    // the stand-in has the mail_list call, and the record is stored. It is
    // the same 60 seconds as any other wait, and it does not wait for quiet.
    await page.until(
      () =>
        page.requests.some((request) => request.operation === 'mail_list' && (request.input as { label?: string } | null)?.label === 'Label_billing') &&
        kept(idb, 'place').some((record) => record.key === 'label:Label_billing'),
      'the label read ahead',
    );
  });
});

test('switching shows the device copy at once, then asks what changed, and reads again only what moved', async () => {
  await withMail(mailHash({ place: 'primary' }), { wide: true }, async ({ page, idb }) => {
    await page.until(() => status(page).startsWith('Up to date with Gmail'), 'Primary read from Gmail');
    // The label was read ahead and kept, as the test above waits for. Waiting
    // for that exact list and its place record means the hold below catches
    // the switch's own revalidation, not a read ahead still on its way.
    await page.until(
      () =>
        page.requests.some((request) => request.operation === 'mail_list' && (request.input as { label?: string } | null)?.label === 'Label_billing') &&
        kept(idb, 'place').some((record) => record.key === 'label:Label_billing'),
      'the label read ahead',
    );
    await page.idle();
    // The label, read ahead, is drawn from this device while Gmail is still being asked what changed.
    const changes = page.hold('mail_changes');
    page.go(mailHash({ place: 'label:Label_billing' }));
    await page.until(() => status(page).startsWith('From this device, as Gmail had it at ') && q(page, '[data-mail-place-title]').textContent === 'Billing', 'the label from this device');
    assert.ok(subjects(page).includes('Your timber order is confirmed'));
    await changes.reached;
    // Nothing changed in the mailbox, so the label's page is not asked for again.
    const listed = page.hold('mail_list', 1_500);
    changes.release();
    await assert.rejects(listed.reached, 'no page asked for again');
    await page.until(() => status(page).startsWith('Up to date with Gmail'), 'up to date');
  });
});

test('a place read again tells Gmail which conversations this device holds, at which change, so only those that moved are read again', async () => {
  await withMail(mailHash({ place: 'primary' }), { wide: true }, async ({ page, idb }) => {
    await page.until(() => status(page).startsWith('Up to date with Gmail'), 'Primary read from Gmail');
    await page.idle();
    // The label was read ahead at the mailbox's change number; here that
    // number is made an older one, as if the mailbox had changed since.
    const label = kept(idb, 'place').find((record) => record.key === 'label:Label_billing')!;
    const held = (label.data as { order: string[] }).order;
    assert.ok(held.includes('pt-work-timber'));
    (label.data as { mark: string }).mark = '1';
    const before = page.requests.length;
    page.go(mailHash({ place: 'label:Label_billing' }));
    await page.until(() => page.requests.slice(before).some((one) => one.operation === 'mail_list'), 'the label asked for again');
    const asked = page.requests.slice(before).find((one) => one.operation === 'mail_list')!.input as { label?: string; known?: string };
    assert.equal(asked.label, 'Label_billing');
    const named = (asked.known ?? '').split(',').map((pair) => pair.split(':')[0]);
    assert.deepEqual(named, held, 'every conversation held, by its change number');
    assert.ok((asked.known ?? '').split(',').every((pair) => /^[A-Za-z0-9_-]+:\d+$/.test(pair)));
    await page.until(() => status(page).startsWith('Up to date with Gmail'), 'up to date');
  });
});

test('a late answer for one place, after the person switched to another, draws nothing', async () => {
  await withMail(mailHash({ place: 'primary' }), { wide: true, idb: standInIndexedDB() }, async ({ page }) => {
    await page.until(() => status(page) !== '', 'Mail opened');
    await page.idle();
    // A search, which is read from Gmail each time, held; then the label.
    const held = page.hold('mail_list', undefined, (input) => input.search === 'porch');
    page.go(mailHash({ search: 'porch' }));
    await held.reached;
    page.go(mailHash({ place: 'label:Label_billing' }));
    await page.until(() => q(page, '[data-mail-place-title]').textContent === 'Billing' && status(page).startsWith('Up to date'), 'the label shown, up to date');
    const shown = subjects(page);
    assert.equal(shown.length, 2, "the label's two conversations");
    assert.ok(shown.includes('Your timber order is confirmed'));
    // The search's answer comes now: it is let go, and the label's rows stay.
    held.release();
    await page.idle();
    assert.equal(q(page, '[data-mail-place-title]').textContent, 'Billing');
    assert.deepEqual(subjects(page), shown, 'the label rows only');
  });
});

test('a conversation with formatted mail: the locked frame, pictures off until a tap, and only the frame this page made, with its one-time value, is handed the mail, once', async () => {
  await withMail(mailHash({ place: 'primary' }, 'pt-work-timber'), { wide: true, split: true }, async ({ page }) => {
    await page.until(() => page.document.querySelector('iframe.mail-frame') !== null, 'the frame');
    const frame = q(page, 'iframe.mail-frame');
    assert.equal(frame.getAttribute('sandbox'), 'allow-scripts allow-popups allow-popups-to-escape-sandbox');
    // The frame page, with a value of its own in the fragment, which never leaves the browser.
    const [page1, nonce] = frame.getAttribute('src')!.split('#') as [string, string];
    assert.equal(page1, '/mail-frame');
    assert.match(nonce, /^[0-9a-f-]{36}$/);
    assert.equal(frame.getAttribute('referrerpolicy'), 'no-referrer');
    assert.equal(frame.getAttribute('srcdoc'), null);
    assert.equal(q(page, '[data-mail-pictures-line]').textContent, 'Outside pictures are off.');
    // The mail's HTML is nowhere in the page: not its words, not its markup.
    assert.equal(page.document.textContent.includes('Timber order confirmed'), false);
    assert.equal(q(page, '[data-view="mail"]').querySelectorAll('script').length, 0);
    const posted: unknown[] = [];
    const window_ = { postMessage: (message: unknown, origin: string) => posted.push([message, origin]) };
    (frame as unknown as { contentWindow: unknown }).contentWindow = window_;
    const ready = { from: 'diligent-mail-frame', nonce, kind: 'ready' };
    const escape = { ...ready, kind: 'escape' };
    frame.focus();
    await page.windowEvent('message', { source: window_, data: escape });
    assert.equal(page.document.activeElement, frame, 'Escape before the frame has been answered is ignored');
    // Another window, or this frame without its value or with another, is not answered.
    await page.windowEvent('message', { source: {}, data: ready });
    await page.windowEvent('message', { source: window_, data: { from: 'diligent-mail-frame', kind: 'ready' } });
    await page.windowEvent('message', { source: window_, data: { ...ready, nonce: '00000000-0000-4000-8000-000000000000' } });
    assert.deepEqual(posted, [], 'no mail for any of them');
    // The frame says it is ready with its value: it is handed the mail, base64url with its character set, and nothing else.
    await page.windowEvent('message', { source: window_, data: ready });
    assert.equal(posted.length, 1);
    const [message, origin] = posted[0] as [{ to: string; data: string; charset: string }, string];
    assert.equal(origin, '*');
    assert.equal(message.to, 'diligent-mail-frame');
    assert.equal(message.charset, 'UTF-8');
    assert.ok(Buffer.from(message.data, 'base64url').toString('utf8').includes('Timber order confirmed'));
    // A second ready, even with the value, gets nothing: the mail is handed over once.
    await page.windowEvent('message', { source: window_, data: ready });
    assert.equal(posted.length, 1, 'answered once');
    // What its rules held back is said beside it, and its height set as an attribute.
    await page.windowEvent('message', { source: window_, data: { from: 'diligent-mail-frame', nonce, kind: 'shown', height: 412, pictures: 2, blocked: 3 } });
    assert.equal(q(page, '[data-mail-pictures-line]').textContent, 'Outside pictures are off. 3 held back.');
    assert.equal(frame.getAttribute('height'), '420');
    await page.until(() => page.document.querySelector('[data-mail-row="pt-work-timber"]') !== null, 'the conversation row');
    const list = Object.assign(q(page, '[data-mail-list]'), {
      scrollTop: 0, clientTop: 0, clientHeight: 120, getBoundingClientRect: () => ({ top: 100 }),
    });
    const row = q(page, '[data-mail-row="pt-work-timber"]');
    Object.assign(row, { getBoundingClientRect: () => ({ top: 260 - list.scrollTop, bottom: 300 - list.scrollTop }) });
    frame.focus();
    await page.windowEvent('message', { source: {}, data: escape });
    await page.windowEvent('message', { source: window_, data: { ...escape, nonce: '00000000-0000-4000-8000-000000000000' } });
    assert.equal(page.document.activeElement, frame, 'wrong source or nonce cannot return focus');
    const mailbox = q(page, '[data-mail-box]');
    mailbox.focus();
    await page.windowEvent('message', { source: window_, data: escape });
    assert.equal(page.document.activeElement, mailbox, 'a frame without focus cannot return it');
    frame.focus();
    await page.windowEvent('message', { source: window_, data: escape });
    assert.equal(page.document.activeElement, row.querySelector('.mail-row-link'));
    assert.equal(list.scrollTop, 80);
    assert.equal(q(page, '[data-mail-reading]').hidden, false);
    list.clientHeight = 0; // Later redraws use the stand-in's usual geometry.
    // The tap: the frame is made again from the page whose rules let outside pictures in, for this mail only, with a new value.
    await q(page, '[data-mail-pictures-on]').fire('click');
    const again = q(page, 'iframe.mail-frame');
    assert.notEqual(again, frame);
    const [page2, nonce2] = again.getAttribute('src')!.split('#') as [string, string];
    assert.equal(page2, '/mail-frame-pictures');
    assert.notEqual(nonce2, nonce);
    assert.equal(q(page, '[data-mail-pictures-line]').textContent, 'Outside pictures are on for this mail.');
    assert.equal(page.document.querySelector('[data-mail-pictures-on]'), null);
    // The frame moved to a second document, the mail's own link opened inside it: the frame goes, and the mail is shown as text.
    const window2 = { postMessage: (message2: unknown) => (posted as unknown[]).push([message2, '']) };
    (again as unknown as { contentWindow: unknown }).contentWindow = window2;
    await again.fire('load');
    await page.windowEvent('message', { source: window2, data: { from: 'diligent-mail-frame', nonce: nonce2, kind: 'ready' } });
    assert.equal(posted.length, 2, 'the first document is handed its mail');
    await again.fire('load');
    assert.equal(page.document.querySelector('iframe.mail-frame'), null, 'the frame is taken away');
    assert.ok(q(page, '[data-mail-plain]').textContent.includes('shown as text'));
    assert.ok(page.document.querySelectorAll('.mail-text').length > 0);
    await page.windowEvent('message', { source: window2, data: { from: 'diligent-mail-frame', nonce: nonce2, kind: 'ready' } });
    assert.equal(posted.length, 2, 'and nothing is posted to it again');
    // Another conversation starts with pictures off again.
    page.go(mailHash({ place: 'primary' }, 'pt-work-fence'));
    await page.until(() => (page.document.querySelector('.mail-thread-subject')?.textContent ?? 'Your timber order is confirmed') !== 'Your timber order is confirmed', 'the other conversation');
    await page.idle();
    page.go(mailHash({ place: 'primary' }, 'pt-work-timber'));
    await page.until(() => page.document.querySelector('iframe.mail-frame') !== null, 'the frame again');
    assert.ok(q(page, 'iframe.mail-frame').getAttribute('src')!.startsWith('/mail-frame#'));
  });
});

test('a mail with no formatted part is shown as text, with no frame', async () => {
  await withMail(mailHash({ place: 'primary' }, 'pt-work-fence'), { wide: false }, async ({ page }) => {
    await page.until(() => page.document.querySelectorAll('.mail-message').length > 0, 'the conversation');
    await page.until(() => page.document.querySelectorAll('.mail-text').length > 0, 'its text');
    assert.equal(page.document.querySelector('iframe'), null);
    // On a phone the conversation is shown in place of the list, which the stylesheet hides.
    assert.equal(q(page, '[data-mail-reading]').hidden, false);
  });
});

test('Show reads a message whole: busy until Gmail answers, with no timer, and sent once', async () => {
  await withMail(mailHash({ place: 'primary' }, 'pt-work-stone'), { wide: true }, async ({ page, idb }) => {
    await page.until(() => page.document.querySelector('[data-mail-show]') !== null, 'a message not read whole');
    await page.idle();
    const held = page.hold('thread_get', undefined, (input) => input.open !== undefined);
    const show = q(page, '[data-mail-show]');
    await show.fire('click');
    await held.reached;
    assert.equal((show as unknown as { disabled: boolean }).disabled, true);
    assert.equal(show.textContent, 'Reading from Gmail…');
    await show.fire('click');
    held.release();
    await page.until(() => page.document.querySelector('[data-mail-show]') === null, 'the message read');
    assert.equal(page.requests.filter((one) => one.operation === 'thread_get' && (one.input as { open?: string }).open !== undefined).length, 1, 'sent once');
  });
});

test('an answer to Show that comes after signing out writes nothing on the page and keeps nothing on the device', async () => {
  await withMail(mailHash({ place: 'primary' }, 'pt-work-stone'), { wide: true }, async ({ page, idb }) => {
    await page.until(() => page.document.querySelector('[data-mail-show]') !== null, 'a message not read whole');
    await page.idle();
    const late = page.hold('thread_get', undefined, (input) => input.open !== undefined);
    await q(page, '[data-mail-show]').fire('click');
    await late.reached;
    await q(page, 'form[data-operation="sign_out"]').fire('submit');
    await page.until(() => idb.deleted.includes('diligent-mail'), 'the store wiped');
    // From here, every drawing of the conversation and every opening of the
    // store is counted as it happens, so a later clearing cannot hide one.
    const box = q(page, '[data-mail-thread]');
    const replace = box.replaceChildren.bind(box);
    let drawn = 0;
    box.replaceChildren = (...nodes: Parameters<typeof replace>) => {
      drawn += nodes.length > 0 ? 1 : 0;
      return replace(...nodes);
    };
    const open = idb.open.bind(idb);
    let opened = 0;
    idb.open = (...args: Parameters<typeof open>) => {
      opened += 1;
      return open(...args);
    };
    late.release();
    await page.idle();
    assert.equal(drawn, 0, 'nothing drawn after signing out');
    assert.equal(opened, 0, 'the store not opened again');
    assert.equal(idb.databases.has('diligent-mail'), false, 'nothing written after the wipe');
  });
  assert.equal((await person.call('sign_in', { password })).result, 'signed_in');
});

test("signing out takes every mail off the screen and wipes this device's store", async () => {
  await withMail(mailHash({ place: 'primary' }, 'pt-work-fence'), { wide: true }, async ({ page, idb }) => {
    await page.until(() => subjects(page).length > 0 && page.document.querySelectorAll('.mail-message').length > 0, 'the list and a conversation');
    await page.idle();
    assert.ok(kept(idb, 'row').length > 0);
    const out = q(page, 'form[data-operation="sign_out"]');
    await out.fire('submit');
    await page.until(() => idb.deleted.includes('diligent-mail'), 'the store deleted');
    await page.idle();
    assert.equal(idb.databases.has('diligent-mail'), false);
    for (const selector of ['[data-mail-places]', '[data-mail-thread]', '[data-mail-rows]']) {
      assert.equal(q(page, selector).children.length, 0, selector);
    }
    assert.equal(page.document.querySelectorAll('.mail-row').length, 0, 'no row');
    assert.equal(q(page, '[data-mail-status]').hidden, true);
    assert.equal(q(page, '[data-mail-status-text]').textContent, '');
  });
  assert.equal((await person.call('sign_in', { password })).result, 'signed_in');
});

test('an answer that no one is signed in wipes the store too, even one an earlier page kept', async () => {
  const keptCookies = new Map(person.cookies);
  const previousSignin = (await person.call('whoami')).signin as string;
  person.cookies.clear();
  try {
    // On Mail, which opens the store first, and on the Brief, which never
    // opens it: the store an earlier page kept is deleted either way.
    for (const hash of ['#/mail', '#/']) {
      const idb = standInIndexedDB();
      idb.databases.set('diligent-mail', new Map([['row\u0000a\u0000t', { id: 'row\u0000a\u0000t' }]]));
      if (hash === '#/') idb.databases.get('diligent-mail')!.set(...ownedBy(previousSignin));
      await withMail(hash, { wide: true, idb }, async ({ page }) => {
        await page.until(() => idb.deleted.includes('diligent-mail'), `the store deleted, from ${hash}`);
        assert.equal(idb.databases.has('diligent-mail'), false);
      });
    }
  } finally {
    for (const [name, value] of keptCookies) {
      person.cookies.set(name, value);
    }
  }
});

test('Mail rows show sender, subject, snippet and time with a native conversation link, including on a phone', async () => {
  await withMail(mailHash({ place: 'primary' }), { wide: false }, async ({ page }) => {
    page.rewrite('thread_get', (answer) => ({
      ...answer,
      messages: answer.messages.map((message: Record<string, unknown>) => ({
        ...message,
        attachments: [{ name: 'Delivery note.pdf' }],
      })),
    }), { when: (input) => input.thread === 'pt-work-timber' });
    await page.until(() => subjects(page).length > 0, 'the rows');
    assert.ok(q(page, '[data-mail-places-box]').hidden);
    const row = q(page, '[data-mail-row="pt-work-timber"]');
    assert.equal(row.tag, 'li');
    assert.equal(row.querySelector('.mail-who')!.textContent, 'Timber Yard');
    assert.notEqual(row.querySelector('.mail-when')!.textContent, '');
    assert.notEqual(row.querySelector('.mail-snippet')!.textContent, '');
    assert.equal(row.querySelector('.mail-subject-words')!.textContent, 'Your timber order is confirmed');
    const link = row.querySelector('.mail-row-link')!;
    assert.equal(link.tag, 'a');
    const href = link.getAttribute('href')!;
    assert.equal(href, mailHash({ place: 'primary' }, 'pt-work-timber'));
    assert.ok(!row.textContent.includes('Delivery note.pdf'), 'the list answer carries no attachment details');
    page.go(href);
    await page.until(() => page.document.querySelector('.mail-frame') !== null, 'the linked conversation opens');
    assert.equal(q(page, '.mail-attachments').textContent, 'Attachment: Delivery note.pdf');
  });
});

test('compact Browser Back restores focus to the exact conversation in the settled Mail list', async () => {
  const primary = mailHash({ place: 'primary' });
  const thread = 'pt-work-timber';
  await withMail(primary, { wide: false }, async ({ page }) => {
    const selector = '.mail-row-link[data-mail-row-thread="' + thread + '"]';
    const row = () => q(page, selector);
    await page.until(() => page.document.querySelector(selector) !== null, 'the exact thread row');

    async function open() {
      row().focus();
      page.go(row().getAttribute('href')!);
      await page.until(() => !q(page, '[data-mail-reading]').hidden && page.document.querySelector('.mail-message') !== null,
        'the compact conversation');
    }

    async function back() {
      page.go(primary);
      await page.until(() => q(page, '[data-mail-reading]').hidden && page.document.querySelector(selector) !== null,
        'the rebuilt compact list');
      await page.idle();
    }

    await open();
    q(page, 'body').focus();
    await back();
    assert.equal(page.document.activeElement === row(), true, 'Back restores the exact row after the reader lost focus');

    await open();
    const places = q(page, '[data-mail-places-toggle]');
    places.focus();
    await back();
    assert.equal(page.document.activeElement === places, true, 'Back preserves deliberate focus outside the reader');
  });
});

test('read and unread conversations, named labels, multiple messages and drafts draw as Mail rows', async () => {
  await withMail(mailHash({ place: 'primary' }), { wide: true }, async ({ page }) => {
    page.rewrite('mail_list', (answer) => ({
      ...answer,
      rows: answer.rows.map((row: Record<string, any>, index: number) => index === 0 ? { ...row, unread: true, labels: [...row.labels, 'UNREAD'] } : row),
    }), { when: (input) => input.place === 'primary' });
    // Supply the list fields a counted draft actually has, including when
    // Drafts is read ahead before it is opened.
    page.rewrite('mail_list', (answer) => {
      const draft = { thread: 'test-draft', history_id: '128', from: ['Test Writer'], subject: 'Site note', snippet: 'Keep this for Monday.', count: 2, labels: ['DRAFT'], unread: false, at: null };
      return { ...answer, result: 'listed', rows: [draft], order: [draft.thread], next: null, not_read: [] };
    }, { when: (input) => input.place === 'drafts' });
    await page.until(() => page.document.querySelector('.mail-label') !== null, 'rows with named labels');
    const unread = q(page, '.mail-row.mail-unread');
    assert.match(unread.querySelector('.mail-row-link')!.getAttribute('aria-label')!, /^Unread: /);
    const read = page.document.querySelectorAll('.mail-row').find((row) => !row.classList.contains('mail-unread'))!;
    assert.ok(read);
    assert.doesNotMatch(read.querySelector('.mail-row-link')!.getAttribute('aria-label')!, /^Unread: /);
    assert.ok(page.document.querySelectorAll('.mail-label').some((label) => label.textContent === 'Billing'));
    assert.equal(q(page, '[data-view="mail"]').querySelector('[data-grid-host]'), null);
    assert.equal(q(page, '[data-view="mail"]').querySelector('[data-grid-toolbar]'), null);
    assert.ok(page.document.querySelector('[data-view="brief"] [data-grid-host]'), 'the Brief still has its grid');
    assert.match(unread.querySelector('[data-mail-pick]')!.getAttribute('aria-label')!, /Unread:/);

    page.go(mailHash({ place: 'drafts' }));
    await page.until(() => subjects(page).includes('Site note'), 'the draft row');
    const draft = q(page, '[data-mail-row="test-draft"]');
    assert.equal(draft.querySelector('.mail-draft')!.textContent, 'Draft (2)');
    assert.equal(draft.querySelector('.mail-initial')!.textContent, 'D');
    assert.equal(draft.querySelector('.mail-when')!.textContent, '');
    // The list answer has no attachment flag. A row does not fetch a body to
    // infer one. Attachment details are checked through the conversation.
    assert.equal(draft.querySelector('.mail-attachments'), null);
    assert.ok(q(page, '[data-mail-places-box]').hidden);
    assert.equal(q(page, '[data-mail-places-current]').textContent, 'Drafts');
  });
});

test('a linked Brief matter is added to the conversation row after the device copy draws', async () => {
  const now = new Date();
  const thread = 'pt-work-fence';
  const matter: Matter = { id: newMatterId(), version: 1, kind: 'reply', lane: 'jobs', title: 'Fence deposit', next_action: 'Pay it', owed_by: 'you', summary: 'The deposit.', latest_update: 'Asked.', timing: 'This week', state: 'open', snoozed_until: null, main_action: 'reply', notes: '', due: null, set_by_you: [] };
  const message = { id: newMessageId(), kind: 'mail' as const, account, provider_id: 'pv-fence-link', thread, happened_at: now.toISOString(), noticed_at: now.toISOString(), hints: [], reachable: 'yes' as const, outcome: null, reason: null, outcome_by: null, outcome_at: null, run: null };
  const link: Link = { id: newLinkId(), kind: 'message', matter: matter.id, message: message.id, person: null, state: 'active', made_by: 'you', made_at: now.toISOString(), accepted_by: null, accepted_at: null, removed_by: null, removed_at: null, quote: 'The deposit.', sender: 'Ines', sent_at: now.toISOString() };
  await withMail(mailHash({ place: 'all' }), { wide: true }, async ({ page }) => {
    await page.until(() => status(page).startsWith('Up to date with Gmail'), 'All Mail cached');
    await page.idle();
    const database = await install.database();
    for (const write of [...newMatterWrites(matter, 'you', now), noticeWrite(message), linkWrite(link)]) {
      await database.prepare(write.sql).bind(...write.values).run();
    }
    page.go(mailHash({ place: 'label:Label_billing' }));
    await page.until(() => q(page, '[data-mail-place-title]').textContent === 'Billing' && status(page).startsWith('Up to date'), 'Billing');
    await page.idle();
    const offset = page.requests.length;
    const held = page.hold('matter_by_thread');
    page.go(mailHash({ place: 'all' }));
    try {
      await held.reached;
      const row = q(page, `[data-mail-row="${thread}"]`);
      assert.ok(row.querySelector('.mail-row-link'), 'the conversation opens before the lookup answers');
      assert.equal(row.querySelector('[data-mail-brief]'), null);
      held.release();
      await page.until(() => row.querySelector('[data-mail-brief]') !== null, 'the mark on the same row');
      const mark = row.querySelector('[data-mail-brief]')!;
      assert.equal(mark.getAttribute('href'), `#/matter/${matter.id}`);
      assert.equal(mark.getAttribute('aria-label'), 'On the Brief: Fence deposit');
      assert.ok(!page.requests.slice(offset).some((request) => request.operation === 'mail_list'), 'the place came from the device');
    } finally {
      held.release();
    }
  });
});

let timberReply: ReturnType<typeof linkTimberReply> | undefined;
const linkedTimberReply = () => timberReply ??= linkTimberReply();

async function linkTimberReply() {
  const thread = 'pt-work-timber';
  const original = await person.call('thread_get', { account, thread });
  assert.equal(original.result, 'thread');
  const parent = (original.messages as { id: string; labels: string[]; from: string }[])
    .find((item) => item.labels.includes('INBOX') && !item.labels.includes('DRAFT'))!;
  assert.ok(parent);
  return linkReply(install, person, account, thread, parent);
}

async function linkReply(host: Install, owner: Screen, mailbox: string, thread: string, parent: { id: string; from: string }) {
  const now = new Date();
  const database = await host.database();
  const matter: Matter = { id: newMatterId(), version: 1, kind: 'reply', lane: 'jobs', title: 'Timber reply', next_action: 'Reply', owed_by: 'you', summary: 'Reply to the order.', latest_update: '', timing: '', state: 'open', snoozed_until: null, main_action: 'reply', notes: '', due: null, set_by_you: [] };
  const message = { id: newMessageId(), kind: 'mail' as const, account: mailbox, provider_id: parent.id, thread, happened_at: now.toISOString(), noticed_at: now.toISOString(), hints: [], reachable: 'yes' as const, outcome: null, reason: null, outcome_by: null, outcome_at: null, run: null };
  const link: Link = { id: newLinkId(), kind: 'message', matter: matter.id, message: message.id, person: null, state: 'active', made_by: 'you', made_at: now.toISOString(), accepted_by: null, accepted_at: null, removed_by: null, removed_at: null, quote: '', sender: parent.from, sent_at: now.toISOString() };
  for (const write of [...newMatterWrites(matter, 'you', now), noticeWrite(message), linkWrite(link)]) {
    await database.prepare(write.sql).bind(...write.values).run();
  }
  const selected = { matter: matter.id, version: matter.version, link: link.id, source: message.id };
  const exact = await owner.call('reply_context', selected);
  assert.equal(exact.result, 'mail_parent');
  assert.deepEqual([exact.account, exact.thread, exact.parent], [mailbox, thread, parent.id]);
  assert.equal((await owner.call('reply_context', { ...selected, version: 2 })).result, 'changed_since');
  assert.equal((await owner.call('reply_context', { ...selected, source: newMessageId() })).result, 'not_linked');

  return { thread, parent, selected, hash: `#/matter/${matter.id}`, replySelector: `[data-brief-mail-reply="${link.id}"]` };
}

function replyTabs() {
  const held = new Set<string>();
  const contended: string[] = [];
  const locks: ReplyLocks = {
    async request(name, options, work) {
      assert.equal(options.ifAvailable, true);
      if (held.has(name)) {
        contended.push(name);
        return work(null);
      }
      held.add(name);
      try { await work({}); } finally { held.delete(name); }
    },
  };
  return { idb: standInIndexedDB(), locks, held, contended };
}

test('Brief opens the exact Mail reply and reopens the same saved draft in a fresh tab', async (t) => {
  const { thread, parent, hash, replySelector } = await linkedTimberReply();
  const { idb, locks, held } = replyTabs();
  const savedWords = 'I can confirm the fictional timber order.';
  let savedId: string | null = null;
  t.after(async () => {
    if (savedId === null) return;
    const discarded = await person.call('draft_discard', { account, draft: savedId, request_id: crypto.randomUUID() });
    assert.equal(discarded.result, 'discarded');
  });
  await withMail(hash, { wide: true, idb, locks }, async ({ page }) => {
    const clock = composeClock();
    try {
      page.rewrite('draft_save', (answer) => {
        if (answer.result === 'saved') savedId = String(answer.draft);
        return answer;
      });
      await page.until(() => page.document.querySelector(replySelector) !== null, 'Brief reply action');
      await q(page, replySelector).fire('click');
      await page.until(() => page.document.querySelector('[data-mail-write-editor]') !== null, 'exact reply editor');
      assert.equal(q(page, '[data-mail-back]').getAttribute('href'), hash);
      await composeEdit(page, 'text', savedWords);
      clock.fire(3000);
      await page.until(() => composeStatus(page) === 'Saved', 'the exact reply saved');
      assert.ok(savedId);
      const input = page.requests.find(({ operation }) => operation === 'draft_save')?.input as Record<string, unknown>;
      assert.deepEqual([input.account, input.thread, input.message], [account, thread, parent.id]);
      page.go(hash);
      await page.until(() => held.size === 0, 'the former tab released the reply');
    } finally { clock.restore(); }
  });
  await withMail(hash, { wide: false, idb, locks }, async ({ page }) => {
    await page.until(() => page.document.querySelector(replySelector) !== null, 'Brief reply action in the new tab');
    await q(page, replySelector).fire('click');
    await page.until(() => page.document.querySelector('[data-mail-write-editor]') !== null, 'saved reply in the new tab');
    assert.equal(q(page, '[data-mail-write-editor] [name="text"]').value, savedWords);
    const input = page.requests.find(({ operation }) => operation === 'draft_get')?.input as Record<string, unknown>;
    assert.deepEqual([input.account, input.draft, input.thread, input.parent], [account, savedId, thread, parent.id]);
    assert.equal(page.requests.filter(({ operation }) => operation === 'draft_save' || operation === 'mail_send').length, 0);
    await q(page, '[data-mail-write-inline] [aria-label="Close"]').fire('click');
    await page.until(() => held.size === 0, 'closing the exact reply released its lock');
    await q(page, '[data-mail-write-reply="reply"]').fire('click');
    await page.until(() => page.document.querySelector('[data-mail-write-inline] textarea') !== null, 'ordinary Reply reopened the shared draft');
    assert.equal(q(page, '[data-mail-write-inline] textarea').value, savedWords);
    const reopened = page.requests.findLast(({ operation }) => operation === 'draft_get')?.input as Record<string, unknown>;
    assert.deepEqual([reopened.account, reopened.draft, reopened.thread, reopened.parent], [account, savedId, thread, parent.id]);
    assert.equal(page.requests.filter(({ operation }) => operation === 'draft_save' || operation === 'mail_send').length, 0);
    page.go(hash);
    await page.until(() => held.size === 0, 'the fresh tab released the reply');
  });
  const wrongThread = await person.call('draft_get', { account, draft: savedId, thread: 'pt-work-fence', parent: parent.id });
  assert.equal(wrongThread.result, 'draft_parent_changed');
});

test('Brief reopens only an exactly settled reply after sign-in and Host replacement', async (t) => {
  const host = await startInstall({ pretendGoogle: true });
  t.after(() => host.close());
  for (const file of ['app.js', 'mail-write.js', 'mail-send.js']) {
    const served = await host.fetch(`/${file}`);
    assert.equal(served.status, 200);
    assert.equal(await served.text(), await readFile(path.join(publicFolder, file), 'utf8'), `${file} matches the mounted checkout`);
  }
  const owner = screen(host);
  const password = madeUp('exact-reply-password');
  assert.equal((await owner.call('password_set', { code: host.setupCode, password })).result, 'set');
  await connect(host, owner, { label: 'Work', ...pretendSetup(madeUp('secret')) }, PRETEND_ACCOUNTS.work);
  await connect(host, owner, { label: 'Home', ...pretendSetup(madeUp('secret')) }, PRETEND_ACCOUNTS.home);
  const accounts = (await owner.call('account_list')).accounts as { id: string; label: string }[];
  const account = accounts.find(({ label }) => label === 'Work')!.id;
  const otherAccount = accounts.find(({ label }) => label === 'Home')!.id;
  const seed = async () => (await host.fetch('/__test/seed-reply-originals', { method: 'POST' })).json() as Promise<{ thread: string }>;
  const { thread } = await seed();
  const messages = (await owner.call('thread_get', { account, thread })).messages as { id: string; from: string }[];
  const exact = await linkReply(host, owner, account, thread, messages.find(({ id }) => id === 'pw-exact-newer')!);
  const nearby = await linkReply(host, owner, account, thread, messages.find(({ id }) => id === 'pw-exact-older')!);
  const elsewhere = await linkReply(host, owner, otherAccount, thread, exact.parent);
  const foreignSession = screen(host);
  const foreignHost = await startInstall();
  try {
    const foreignOwner = screen(foreignHost);
    assert.equal((await foreignOwner.call('password_set', { code: foreignHost.setupCode, password: madeUp('foreign-owner') })).result, 'set');
    foreignSession.cookies.set('diligent_session', foreignOwner.cookies.get('diligent_session')!);
  } finally { await foreignHost.close(); }
  const inline = '[data-mail-write-inline] textarea';
  const saveNew = '[data-mail-write-save-new]';
  const browser = { ...replyTabs(), on: { install: host, person: owner }, wide: true };
  const count = async (kind: 'create' | 'send'): Promise<number> => (await host.fetch(`/__test/gmail-${kind}-count`)).json();
  const openReply = async (page: StandInPage, target = exact) => {
    await page.until(() => page.document.querySelector(target.replySelector) !== null, 'the selected Brief original');
    await q(page, target.replySelector).fire('click');
    await page.until(() => page.document.querySelector(inline) !== null, 'the mounted reply for that original');
  };
  const sentReopen = async (page: StandInPage) => {
    await openReply(page);
    assert.match(composeStatus(page), /A reply was sent.*No unsent edits are available/);
    assert.equal(composeSend(page).disabled, true);
    assert.equal(q(page, saveNew).textContent, 'Save as new draft');
  };
  const nearbyAttempt = crypto.randomUUID();
  const nearbyDraft = await owner.call('draft_save', { account, kind: 'reply', thread, message: nearby.parent.id,
    guard_reply: 'guard', to: 'orders@example.test', text: 'Old fictional reply custody.', request_id: nearbyAttempt });
  assert.equal(nearbyDraft.result, 'saved');
  const neverKeep = 'Fictional private follow-up words.';
  let originalDraft: unknown;
  let firstAttempt: unknown;
  await withMail(exact.hash, browser, async ({ page, idb }) => {
    const clock = composeClock();
    const late = page.hold('mail_send', 20_000);
    try {
      await openReply(page);
      await composeEdit(page, 'text', 'Fictional delivery response.');
      page.rewrite('draft_save', (answer) => { originalDraft = answer.draft; return answer; });
      clock.fire(3000);
      await page.until(() => composeStatus(page) === 'Saved', 'the guarded Brief draft');
      const originalSave = page.requests.find(({ operation }) => operation === 'draft_save')!.input as Record<string, unknown>;
      firstAttempt = originalSave.request_id;
      const first = await owner.call('draft_get', { account, draft: originalDraft, thread, parent: exact.parent.id });
      assert.equal(first.result, 'draft');
      await q(page, '[data-mail-write-inline] [aria-label="Close"]').fire('click');
      await page.until(() => browser.held.size === 0, 'the Brief editor released custody');
      const ordinary = q(page, '[data-mail-write-reply="reply"]');
      assert.equal(ordinary.getAttribute('data-mail-write-reply-parent'), exact.parent.id);
      await ordinary.fire('click');
      await page.until(() => page.document.querySelector(inline) !== null, 'ordinary Reply reacquired the same draft');
      assert.equal(q(page, inline).value, 'Fictional delivery response.');
      await composeEdit(page, 'text', neverKeep);
      clock.fire(3000);
      await page.until(() => composeStatus(page) === 'Saved', 'the guarded reply’s replacement saved');
      const latest = await owner.call('draft_get', { account, draft: originalDraft, thread, parent: exact.parent.id });
      assert.equal(latest.result, 'draft');
      assert.notEqual(first.version, latest.version);
      const selection = { account, draft: originalDraft, version: latest.version, reply_attempt: firstAttempt };
      assert.equal((await owner.call('mail_send', { ...selection, version: first.version })).result, 'draft_changed');
      assert.equal((await owner.call('mail_send', { ...selection, reply_attempt: nearbyAttempt })).result, 'draft_parent_changed');
      assert.equal((await owner.call('mail_send', { ...selection, account: otherAccount })).result, 'draft_parent_changed');
      assert.equal(await count('send'), 0);
      await composeSend(page).fire('click');
      assert.equal(clock.count(10_000), 1, 'ordinary Reply goes through Undo');
      clock.fire(10_000);
      await late.reached;
      const send = page.requests.find(({ operation }) => operation === 'mail_send')!.input as Record<string, unknown>;
      assert.deepEqual([send.account, send.draft, send.version, send.reply_attempt], [account, originalDraft, latest.version, firstAttempt]);
      assert.equal((await owner.call('mail_send', send)).result, 'sent', 'exact replay reads the settled send');
      assert.equal(await count('send'), 1);
      const database = await host.database();
      const { results: [receipt] } = await database.prepare('SELECT * FROM effects_send_claims WHERE account = ? AND draft = ?')
        .bind(account, originalDraft).all<Record<string, unknown>>();
      assert.equal(receipt?.reply_parent, exact.parent.id);
      assert.equal(receipt?.version, latest.version);
      assert.equal(receipt?.state, 'sent');
      assert.ok(!JSON.stringify(receipt).includes(neverKeep));
      const { results: keptAnswers } = await database.prepare("SELECT answer FROM operations_requests WHERE json_extract(answer, '$.draft') = ?")
        .bind(originalDraft).all<{ answer: string }>();
      assert.ok(keptAnswers.length > 0);
      assert.ok(keptAnswers.every(({ answer }) => !answer.includes(neverKeep)));

      // Simulate a pre-binding receipt for the other original in the same thread.
      assert.equal((await owner.call('mail_send', { account, draft: nearbyDraft.draft, version: nearbyDraft.version })).result, 'sent');
      assert.equal((await owner.call('reply_context', nearby.selected)).reply_sent, undefined);
      assert.equal((await owner.call('reply_context', elsewhere.selected)).reply_sent, undefined);
      assert.equal((await owner.call('reply_context', { ...exact.selected, link: nearby.selected.link })).result, 'not_linked');
      assert.equal((await owner.call('mail_send', { account, draft: nearbyDraft.draft, version: nearbyDraft.version,
        reply_attempt: nearbyAttempt })).result, 'draft_parent_changed', 'an older claim cannot be bound by replay');
      assert.equal((await owner.call('send_status', { account, draft: nearbyDraft.draft })).result, 'sent');
      assert.equal((await owner.call('reply_context', exact.selected)).reply_sent, true);
      assert.equal((await foreignSession.call('reply_context', exact.selected)).result, 'not_signed_in');

      const oldSession = owner.cookies.get('diligent_session');
      const settingsRead = page.hold('settings_get', 15_000, () => true, 'before send');
      const signOut = page.hold('sign_out');
      try {
        page.go('#/settings');
        await settingsRead.reached;
        await q(page, 'form[data-operation="sign_out"]').fire('submit');
        await signOut.reached;
        // This read still carries the revoked session. Its refusal reaches the
        // screen before the answer to the sign-out that revoked it.
        settingsRead.release();
        await page.until(() => idb.deleted.includes('diligent-mail'), 'sign-out wiped the device cache');
        assert.equal(idb.databases.has('diligent-mail'), false);
        const signIn = q(page, '[data-step="signin"] form[data-operation="sign_in"]');
        assert.equal(signIn.closest('[hidden]'), null, 'the refused read opened the sign-in walk');
        assert.equal(signIn.getAttribute('aria-busy'), 'true', 'session forms still wait for the sign-out answer');
        assert.equal((await owner.call('reply_context', exact.selected)).result, 'not_signed_in');
        await page.until(() => browser.held.size === 0, 'the ended session released its Reply lock while the response was still held');
      } finally {
        settingsRead.release();
        signOut.release();
      }
      await signBackIn(page, owner, password);
      assert.notEqual(owner.cookies.get('diligent_session'), oldSession);
      page.go(exact.hash);
      await sentReopen(page);
      assert.equal(clock.count(3000), 0);
      assert.ok(!q(page, inline).value.includes(neverKeep));
      late.release();
      await page.idle();
      assert.equal(await count('create'), 2);
      assert.equal(await count('send'), 2);
      assert.equal(q(page, saveNew).textContent, 'Save as new draft');

      // An explicit fresh save survives a lost response and exact replay.
      let freshDraft: unknown;
      page.rewrite('draft_save', (answer) => { freshDraft = answer.draft; return { result: 'unavailable' }; });
      await q(page, saveNew).fire('click');
      await page.until(() => composeStatus(page).includes('may have saved'), 'the first save answer was lost');
      const resume = q(page, '.mail-write-recover').querySelectorAll('button').find(({ textContent }) => textContent === 'Resume save')!;
      await resume.fire('click');
      await page.until(() => composeStatus(page) === 'Saved', 'the exact fresh save replayed');
      const saves = page.requests.filter(({ operation }) => operation === 'draft_save').slice(-2).map(({ input }) => input);
      assert.deepEqual({ ...saves[0] as object, inspect_reply: 'recover' }, saves[1]);
      assert.notEqual(freshDraft, originalDraft);
      assert.equal((await owner.call('draft_get', { account, draft: freshDraft, thread, parent: exact.parent.id })).result, 'draft');
      assert.equal((await owner.call('draft_get', { account, draft: freshDraft, thread, parent: nearby.parent.id })).result, 'draft_parent_changed');
      assert.equal(await count('create'), 3);
      assert.equal(await count('send'), 2);
      await q(page, '[data-mail-write-inline] [aria-label="Close"]').fire('click');
      page.go(nearby.hash);
      await openReply(page, nearby);
      assert.equal(page.document.querySelector(saveNew), null, 'an unbound nearby receipt cannot look terminal');
      assert.doesNotMatch(composeStatus(page), /reply was sent/);
      assert.match(q(page, inline).value, /Fictional delivery message 1/);
      assert.equal(clock.count(3000), 0, 'no implicit provider write for an unproven old receipt');
      page.go(exact.hash);
      await openReply(page);
      assert.equal(composeStatus(page), 'Saved');
      const reopened = page.requests.findLast(({ operation }) => operation === 'draft_get')?.input as Record<string, unknown>;
      assert.equal(reopened.draft, freshDraft);
      assert.equal(await count('create'), 3);
    } finally {
      late.release();
      clock.restore();
    }
  });

  // Wrangler replaces the running Host and preserves its disposable D1 store.
  // The new pretend provider is empty of sends and must reseed the originals.
  await host.changeSetupCode(madeUp('reply-host-replacement'));
  assert.equal(await count('send'), 0, 'the old Host’s in-memory fixture was replaced');
  assert.deepEqual(await seed(), { thread });
  assert.equal((await owner.call('reply_context', exact.selected)).reply_sent, true);
  assert.equal((await owner.call('reply_context', nearby.selected)).reply_sent, undefined);
  assert.equal((await owner.call('send_status', { account, draft: originalDraft })).result, 'sent');
  await withMail(exact.hash, { ...browser, ...replyTabs() }, async ({ page }) => {
    await sentReopen(page);
    await page.idle();
    assert.equal(await count('create'), 0);
    assert.equal(await count('send'), 0);
  });
  await withMail(exact.hash, { ...browser, ...replyTabs() }, async ({ page }) => {
    await page.until(() => page.document.querySelector(exact.replySelector) !== null, 'the original’s Reply control before its link changes');
    const parent = page.hold('thread_get', 15_000, (input) => input.open === exact.parent.id);
    try {
      await q(page, exact.replySelector).fire('click');
      await parent.reached;
      const database = await host.database();
      await database.prepare('UPDATE brief_matters SET version = version + 1 WHERE id = ?').bind(exact.selected.matter).run();
    } finally { parent.release(); }
    await page.until(() => q(page, '[data-notice-text]').textContent.includes('Could not verify the sent reply'), 'a stale Brief selection is refused');
    assert.equal(page.document.querySelector(inline), null);
    assert.equal(await count('create'), 0);
  });
});

test('Resume verifies the exact late replacement while keeping newer edits and Reply custody', async (t) => {
  const host = await startInstall({ pretendGoogle: true });
  t.after(() => host.close());
  for (const file of ['app.js', 'mail-write.js', 'mail-send.js']) {
    const served = await host.fetch(`/${file}`);
    assert.equal(served.status, 200);
    assert.equal(await served.text(), await readFile(path.join(publicFolder, file), 'utf8'), `${file} matches the mounted checkout`);
  }
  const owner = screen(host);
  assert.equal((await owner.call('password_set', { code: host.setupCode, password: madeUp('resume-owner') })).result, 'set');
  await connect(host, owner, { label: 'Work', ...pretendSetup(madeUp('secret')) }, PRETEND_ACCOUNTS.work);
  await connect(host, owner, { label: 'Home', ...pretendSetup(madeUp('secret')) }, PRETEND_ACCOUNTS.home);
  const accounts = (await owner.call('account_list')).accounts as { id: string; label: string }[];
  const account = accounts.find(({ label }) => label === 'Work')!.id;
  const otherAccount = accounts.find(({ label }) => label === 'Home')!.id;
  const { thread } = await (await host.fetch('/__test/seed-reply-originals', { method: 'POST' })).json() as { thread: string };
  const messages = (await owner.call('thread_get', { account, thread })).messages as { id: string; from: string }[];
  const exact = await linkReply(host, owner, account, thread, messages.find(({ id }) => id === 'pw-exact-older')!);
  const nearby = messages.find(({ id }) => id === 'pw-exact-newer')!;
  const browser = { ...replyTabs(), on: { install: host, person: owner }, wide: true };
  const inline = '[data-mail-write-inline] textarea';
  const open = async (page: StandInPage) => {
    await page.until(() => page.document.querySelector(exact.replySelector) !== null, 'the exact Brief reply');
    await q(page, exact.replySelector).fire('click');
    await page.until(() => page.document.querySelector(inline) !== null, 'the mounted reply editor');
  };
  const trace = async () => (await host.fetch('/__test/reply-resume')).json() as Promise<{
    drafts: { id: string; version: string }[];
    calls: { method: string; draft: string; format: string | null }[];
  }>;
  const writes = ({ calls }: Awaited<ReturnType<typeof trace>>) => ['POST', 'PUT', 'DELETE'].map((method) =>
    calls.filter((call) => call.method === method).map((call) => call.draft));
  const db = await host.database();
  const receipt = async (input: Record<string, unknown>) => {
    const { results: [row] } = await db.prepare('SELECT * FROM operations_requests WHERE request_id = ?').bind(input.request_id)
      .all<{ answer: string; fingerprint: string; kept_at: string }>();
    assert.ok(row);
    return row;
  };
  const inspect = (input: Record<string, unknown>) => ({ ...input, inspect_reply: 'recover' });
  const resume = (page: StandInPage) => q(page, '.mail-write-recover').querySelectorAll('button').find(({ textContent }) => textContent === 'Resume save')!;
  let newer = '';
  let replacement: { id: string; version: string };
  await withMail(exact.hash, browser, async ({ page }) => {
    const clock = composeClock();
    try {
      await open(page);
      await composeEdit(page, 'text', 'Fictional original sent once.');
      clock.fire(3000);
      await page.until(() => composeStatus(page) === 'Saved', 'the original save');
      await composeSend(page).fire('click');
      clock.fire(10_000);
      await page.until(() => page.document.querySelector(inline) === null, 'the settled send');
      await page.idle();
      const send = page.requests.find(({ operation }) => operation === 'mail_send')!.input as Record<string, unknown>;
      assert.equal((await owner.call('mail_send', send)).result, 'sent');
      page.go(exact.hash);
      await open(page);
      assert.match(composeStatus(page), /A reply was sent.*No unsent edits/);
      const quote = q(page, inline).value;
      assert.match(quote, /Fictional delivery message 1/);
      assert.doesNotMatch(quote, /Fictional delivery message 2/);
      const submitted = `Replacement words already applied.${quote}`;
      newer = `Newer local edits.${quote}`;
      await composeEdit(page, 'text', submitted);
      assert.equal((await host.fetch('/__test/next-reply-save?result=late', { method: 'POST' })).status, 204);
      await q(page, '[data-mail-write-save-new]').fire('click');
      await page.until(() => composeStatus(page).includes('Gmail may have saved'), 'the real provider timeout');
      const input = page.requests.findLast(({ operation }) => operation === 'draft_save')!.input as Record<string, unknown>;
      const before = await receipt(input);
      assert.equal(JSON.parse(before.answer).result, 'not_reachable');
      assert.deepEqual([input.account, input.thread, input.message], [account, thread, exact.parent.id]);
      const applied = await trace();
      assert.equal(applied.drafts.length, 1);
      replacement = applied.drafts[0]!;
      assert.notEqual(replacement.id, send.draft);
      assert.deepEqual(writes(applied), [['/drafts', '/drafts/send', '/drafts'], [], []]);
      const changeFixture = async (result: string) => assert.equal((await host.fetch(
        `/__test/reply-resume?draft=${replacement.id}&result=${result}`, { method: 'POST' })).status, 204);

      // A replay with a different binding is refused before reading Gmail.
      assert.equal((await owner.call('draft_save', inspect({ ...input, message: nearby.id }))).result, 'request_id_reused');
      assert.equal((await owner.call('draft_save', inspect({ ...input, account: otherAccount }))).result, 'request_id_reused');
      assert.equal((await owner.call('draft_save', inspect({ ...input, thread: 'pt-work-fence' }))).result, 'request_id_reused');
      assert.equal((await screen(host).call('draft_save', inspect(input))).result, 'not_signed_in');
      assert.deepEqual(await trace(), applied);

      await composeEdit(page, 'text', newer);
      for (const [fault, restore] of [['hide', 'show'], ['ambiguous', 'clear'], ['wrong-parent', 'restore-parent']] as const) {
        await changeFixture(fault);
        await resume(page).fire('click');
        await page.idle();
        assert.match(composeStatus(page), /Gmail may have saved/);
        assert.equal(q(page, inline).value, newer);
        assert.equal(composeSend(page).disabled, true);
        assert.deepEqual(await receipt(input), before);
        assert.deepEqual(writes(await trace()), writes(applied));
        await changeFixture(restore);
      }

      const prove = page.hold('draft_get', 20_000, (proof) => proof.reply_attempt === input.request_id);
      try {
        await resume(page).fire('click');
        await prove.reached;
        const settled = await receipt(input);
        assert.equal(settled.kept_at, before.kept_at);
        assert.equal(settled.fingerprint, before.fingerprint);
        assert.deepEqual(JSON.parse(settled.answer), { result: 'saved', draft: replacement.id, version: replacement.version, thread,
          joined: true, reconciled: true, reply_origin: { account, parent: exact.parent.id }, description: JSON.parse(settled.answer).description });
        assert.doesNotMatch(settled.answer, /Newer local edits|Replacement words/);
        assert.equal((await owner.call('draft_save', input)).draft, replacement.id, 'the ordinary replay returns the exact settled receipt');
        assert.equal((await owner.call('draft_save', inspect(input))).version, replacement.version, 'a repeated Resume returns the same receipt');
        assert.deepEqual(await receipt(input), settled);

        // Leaving while the verification is in flight keeps the lock until
        // the stale response is drained. A second tab cannot take custody.
        page.go(exact.hash);
        await page.until(() => page.document.querySelector(inline) === null, 'the editor left during verification');
        const lockKey = `${account}:brief-reply:${thread}:${exact.parent.id}`;
        await browser.locks.request(lockKey, { ifAvailable: true }, async (lock) => assert.equal(lock, null));
        assert.ok(browser.contended.includes(lockKey));
        const key = `compose\u0000${account}\u0000brief-reply:${thread}:${exact.parent.id}`;
        const marker = () => browser.idb.databases.get('diligent-mail')!.get(key) as { data: { draft?: string } };
        prove.release();
        await page.until(() => browser.held.size === 0, 'the stale verification released custody');
        assert.equal(marker().data.draft, undefined, 'the closed editor did not move the draft pointer');
      } finally { prove.release(); }
      const verified = await trace();
      assert.deepEqual(writes(verified), writes(applied));
      assert.ok(verified.calls.slice(applied.calls.length).some((call) => call.method === 'GET' &&
        call.draft === `/drafts/${replacement.id}` && call.format === 'full'));
      assert.equal((await owner.call('draft_get', { account, draft: replacement.id, thread, parent: exact.parent.id,
        reply_attempt: input.request_id })).text, submitted);
      assert.equal((await owner.call('draft_get', { account, draft: replacement.id, thread, parent: nearby.id,
        reply_attempt: input.request_id })).result, 'draft_parent_changed');
      assert.equal((await owner.call('mail_send', send)).result, 'sent');
      assert.deepEqual(writes(await trace()), writes(applied));
      t.diagnostic(`Fictional ${account}/${thread}/${exact.parent.id} request ${input.request_id} recovered ${replacement.id}@${replacement.version}; writes stayed 2 creates, 0 updates, 1 send, 0 deletes`);
    } finally { clock.restore(); }
  });
  await withMail(exact.hash, { ...browser, wide: false }, async ({ page }) => {
    await open(page);
    await page.until(() => composeStatus(page) === 'Draft saved in Gmail. Newer edits are kept here.', 'the exact saved reply with local edits');
    assert.equal(q(page, inline).value, newer);
    assert.ok(page.requests.some(({ operation, input }) => operation === 'draft_get' &&
      (input as { draft?: string }).draft === replacement.id));
    await q(page, '[data-mail-write-inline] [aria-label="Close"]').fire('click');
    await page.until(() => browser.held.size === 0, 'the new tab released custody');
    assert.deepEqual(writes(await trace()), [['/drafts', '/drafts/send', '/drafts'], [], []]);
  });
});

test('ordinary first Reply hides dead-end Resume after Host not_reachable while preserving browser uncertainty and replacement Resume', async (t) => {
  const inline = '[data-mail-write-inline] textarea';
  const recoverButtons = (page: StandInPage) =>
    q(page, '.mail-write-recover').querySelectorAll('button').map((node) => node.textContent.trim());
  const recoverLinks = (page: StandInPage) =>
    q(page, '.mail-write-recover').querySelectorAll('a').map((node) => ({
      text: node.textContent.trim(), href: node.getAttribute('href'),
    }));
  const setupWorkspace = async (sub: { after(fn: () => Promise<void> | void): void }) => {
    const host = await startInstall({ pretendGoogle: true });
    sub.after(() => host.close());
    const owner = screen(host);
    assert.equal((await owner.call('password_set', { code: host.setupCode, password: madeUp('ordinary-resume') })).result, 'set');
    await connect(host, owner, { label: 'Work', ...pretendSetup(madeUp('secret')) }, PRETEND_ACCOUNTS.work);
    await connect(host, owner, { label: 'Home', ...pretendSetup(madeUp('secret')) }, PRETEND_ACCOUNTS.home);
    const accounts = (await owner.call('account_list')).accounts as { id: string; label: string }[];
    const work = accounts.find(({ label }) => label === 'Work')!.id;
    const home = accounts.find(({ label }) => label === 'Home')!.id;
    const { thread } = await (await host.fetch('/__test/seed-reply-originals', { method: 'POST' })).json() as { thread: string };
    const messages = (await owner.call('thread_get', { account: work, thread })).messages as { id: string; from: string }[];
    const older = messages.find(({ id }) => id === 'pw-exact-older')!;
    const newerMsg = messages.find(({ id }) => id === 'pw-exact-newer')!;
    const exact = await linkReply(host, owner, work, thread, older);
    const creates = async (): Promise<number> => (await host.fetch('/__test/gmail-create-count')).json();
    const sends = async (): Promise<number> => (await host.fetch('/__test/gmail-send-count')).json();
    const open = async (page: StandInPage) => {
      await page.until(() => page.document.querySelector(exact.replySelector) !== null, 'the exact older original Reply control');
      await q(page, exact.replySelector).fire('click');
      await page.until(() => page.document.querySelector(inline) !== null, 'the inline Reply editor');
    };
    const close = async (page: StandInPage, held: Set<string>) => {
      await q(page, '[data-mail-write-inline] [aria-label="Close"]').fire('click');
      await page.until(() => held.size === 0, 'the closed editor released its shared Reply lock');
    };
    return { host, owner, work, home, thread, older, newerMsg, exact, creates, sends, open, close };
  };

  await t.test('ordinary first Reply confirmed Host not_reachable hides Resume across reload and a second tab, and recovers through Open Drafts', async (sub) => {
    const { host, owner, work, home, thread, older, newerMsg, exact, creates, sends, open, close } = await setupWorkspace(sub);
    const controlDraft = await owner.call('draft_save', {
      account: work, kind: 'new', to: 'control@example.test', subject: 'Control draft',
      text: 'Control draft body stays untouched.', request_id: crypto.randomUUID(),
    });
    assert.equal(controlDraft.result, 'saved');
    const controlBefore = await owner.call('draft_get', { account: work, draft: controlDraft.draft });
    const homeBefore = await owner.call('mail_list', { account: home, place: 'primary' });
    const beforeCreates = await creates();
    const tabs = replyTabs();
    const browser = { ...tabs, on: { install: host, person: owner }, wide: true };
    const draftsRoute = mailHash({ account: work, place: 'drafts', reply_thread: thread, reply_parent: older.id });
    let submitted = '';
    let newerEdit = '';
    let attemptId = '';

    await withMail(exact.hash, browser, async ({ page }) => {
      const clock = composeClock();
      try {
        await open(page);
        const quote = q(page, inline).value;
        assert.match(quote, /Fictional delivery message 1\./);
        assert.doesNotMatch(quote, /Fictional delivery message 2\./);
        submitted = `Ordinary first reply saved before timeout.${quote}`;
        newerEdit = `Distinctive newer edit kept across reload and second tab.${quote}`;
        await composeEdit(page, 'text', submitted);
        assert.equal((await host.fetch('/__test/next-reply-save?result=late', { method: 'POST' })).status, 204);
        clock.fire(3000);
        await page.until(() => composeStatus(page).includes('Gmail may have saved'), 'the confirmed Host not_reachable');
        attemptId = String((page.requests.findLast(({ operation }) => operation === 'draft_save')!.input as Record<string, unknown>).request_id);
        assert.deepEqual(recoverButtons(page), [], 'dead-end Resume save is hidden after confirmed Host not_reachable');
        assert.deepEqual(recoverLinks(page), [{ text: 'Open Drafts', href: draftsRoute }]);
        assert.equal(composeSend(page).disabled, true);
        await composeEdit(page, 'text', newerEdit);
        assert.deepEqual(recoverButtons(page), []);
        await close(page, tabs.held);
      } finally { clock.restore(); }
    });
    assert.equal(await creates(), beforeCreates + 1);
    assert.equal(await sends(), 0);

    // Reloading in the same profile keeps Resume save hidden without firing another dead-end draft_save.
    await withMail(exact.hash, browser, async ({ page }) => {
      await open(page);
      await page.idle();
      assert.match(composeStatus(page), /Gmail may have saved/);
      assert.equal(q(page, inline).value, newerEdit);
      assert.deepEqual(recoverButtons(page), [], 'reload preserves hidden Resume save');
      assert.deepEqual(recoverLinks(page), [{ text: 'Open Drafts', href: draftsRoute }]);
      assert.equal(page.requests.filter(({ operation }) => operation === 'draft_save').length, 0, 'reload does not replay dead-end not_reachable');
      await close(page, tabs.held);
    });

    // A second tab sees the exact same narrowed control and recovers through Open Drafts -> Use Gmail draft -> Continue reply.
    await withMail(exact.hash, { ...browser, wide: false }, async ({ page }) => {
      await open(page);
      await page.idle();
      assert.deepEqual(recoverButtons(page), [], 'second tab preserves hidden Resume save');
      assert.deepEqual(recoverLinks(page), [{ text: 'Open Drafts', href: draftsRoute }]);
      assert.equal(page.requests.filter(({ operation }) => operation === 'draft_save').length, 0);
      assert.equal(q(page, inline).value, newerEdit);

      page.go(draftsRoute);
      const row = `[data-mail-row="${thread}"] .mail-row-link`;
      await page.until(() => q(page, '[data-mail-place-title]').textContent === 'Drafts' &&
        page.document.querySelector(row) !== null, 'Drafts shows the recovered conversation');
      await page.idle();
      const link = q(page, row);
      await link.fire('click', { currentTarget: link });
      await page.until(() => page.document.querySelector('[data-mail-recovery-use]') !== null, 'recovery comparison dialog');
      assert.equal(q(page, '[aria-label="Gmail message"]').value, submitted);
      assert.equal(q(page, '[aria-label="Kept message"]').value, newerEdit);
      await q(page, '[data-mail-recovery-use]').fire('click');
      await page.until(() => tabs.held.size === 0, 'adoption persisted');
      await page.idle();
      const continueBtn = q(page, '[data-notice-undo]');
      assert.equal(continueBtn.textContent, 'Continue reply');
      await continueBtn.fire('click');
      await page.until(() => page.document.querySelector(inline) !== null && composeStatus(page) === 'Saved', 'adopted draft reopened');
      assert.equal(q(page, inline).value, submitted);
      assert.equal(q(page, '[aria-label="Kept message"]').value, newerEdit);
      const proof = page.requests.findLast(({ operation }) => operation === 'draft_get')!.input as Record<string, unknown>;
      assert.deepEqual([proof.account, proof.thread, proof.parent], [work, thread, older.id]);
      const verified = await owner.call('draft_get', { account: work, draft: proof.draft, thread, parent: older.id, reply_attempt: attemptId });
      assert.equal(verified.result, 'draft');
      assert.equal(verified.text, submitted);
      assert.equal((await owner.call('draft_get', { account: work, draft: proof.draft, thread, parent: newerMsg.id, reply_attempt: attemptId })).result, 'draft_parent_changed');
      await close(page, tabs.held);
    });

    assert.equal(await creates(), beforeCreates + 1, 'exactly one provider create for the reply');
    assert.equal(await sends(), 0, 'zero sends');
    assert.deepEqual(await owner.call('draft_get', { account: work, draft: controlDraft.draft }), controlBefore, 'control draft untouched');
    assert.deepEqual(await owner.call('mail_list', { account: home, place: 'primary' }), homeBefore, 'other mailbox untouched');
  });

  await t.test('ordinary first Reply browser-side uncertainty without a confirmed Host answer still preserves Resume save', async (sub) => {
    const { host, owner, thread, exact, creates, sends, open, close } = await setupWorkspace(sub);
    const tabs = replyTabs();
    const browser = { ...tabs, on: { install: host, person: owner }, wide: true };
    let text = '';
    await withMail(exact.hash, browser, async ({ page }) => {
      const clock = composeClock();
      try {
        await open(page);
        text = `Browser dropped request before Host answered.${q(page, inline).value}`;
        await composeEdit(page, 'text', text);
        page.rewrite('draft_save', () => ({ result: 'unavailable' }), { unsent: true });
        clock.fire(3000);
        await page.until(() => composeStatus(page).includes('Gmail may have saved'), 'browser-side unavailable');
        assert.deepEqual(recoverButtons(page), ['Resume save'], 'Resume save stays available for browser-side uncertainty');
        assert.equal(await creates(), 0);
        await close(page, tabs.held);
      } finally { clock.restore(); }
    });

    // Still uncertain on reload when browser transport stays unavailable -> Resume save remains available, then succeeds once reachable.
    await withMail(exact.hash, browser, async ({ page }) => {
      const block = page.rewrite('draft_save', () => ({ result: 'unavailable' }), { unsent: true, times: 1 });
      await open(page);
      await page.until(() => composeStatus(page).includes('Gmail may have saved'), 'still uncertain after reload');
      assert.deepEqual(recoverButtons(page), ['Resume save'], 'Resume save remains available across reload before Host answers');
      block.stop();
      const resume = q(page, '.mail-write-recover').querySelectorAll('button').find(({ textContent }) => textContent === 'Resume save')!;
      await resume.fire('click');
      await page.until(() => composeStatus(page) === 'Saved', 'explicit Resume save completes the ordinary first save');
      assert.equal(q(page, inline).value, text);
      assert.equal(await creates(), 1);
      assert.equal(await sends(), 0);
      await close(page, tabs.held);
    });
    assert.equal(thread, 'pt-exact-reply');
  });

  await t.test('replacement Reply after a sent reply preserves actionable Resume save after Host not_reachable across a second tab', async (sub) => {
    const { host, owner, work, thread, older, exact, creates, sends, open, close } = await setupWorkspace(sub);
    const tabs = replyTabs();
    const browser = { ...tabs, on: { install: host, person: owner }, wide: true };
    const firstAttempt = crypto.randomUUID();
    const firstSaved = await owner.call('draft_save', {
      account: work, kind: 'reply', thread, message: older.id, to: 'orders@example.test',
      text: 'Initial sent reply.', guard_reply: 'guard', request_id: firstAttempt,
    });
    assert.equal(firstSaved.result, 'saved');
    const firstSent = await owner.call('mail_send', {
      account: work, draft: firstSaved.draft, version: firstSaved.version,
      reply_attempt: firstAttempt, request_id: crypto.randomUUID(),
    });
    assert.equal(firstSent.result, 'sent');
    let newerEdit = '';

    await withMail(exact.hash, browser, async ({ page }) => {
      await open(page);
      await page.until(() => page.document.querySelector('[data-mail-write-save-new]') !== null, 'sent reply opens passively');
      const quote = q(page, inline).value;
      const submitted = `Replacement draft saved before timeout.${quote}`;
      newerEdit = `Newer replacement edit kept for second tab.${quote}`;
      await composeEdit(page, 'text', submitted);
      assert.equal((await host.fetch('/__test/next-reply-save?result=late', { method: 'POST' })).status, 204);
      await q(page, '[data-mail-write-save-new]').fire('click');
      await page.until(() => composeStatus(page).includes('Gmail may have saved'), 'replacement Host not_reachable');
      assert.deepEqual(recoverButtons(page), ['Resume save'], 'replacement keeps Resume save actionable after Host not_reachable');
      await composeEdit(page, 'text', newerEdit);
      await close(page, tabs.held);
    });
    assert.equal(await creates(), 2);
    assert.equal(await sends(), 1);

    await withMail(exact.hash, { ...browser, wide: false }, async ({ page }) => {
      await open(page);
      await page.until(() => composeStatus(page).includes('Gmail may have saved'), 'replacement reopen in second tab');
      assert.deepEqual(recoverButtons(page), ['Resume save'], 'replacement Resume save stays available in second tab');
      assert.equal(q(page, inline).value, newerEdit);
      const resume = q(page, '.mail-write-recover').querySelectorAll('button').find(({ textContent }) => textContent === 'Resume save')!;
      await resume.fire('click');
      await page.until(() => composeStatus(page) === 'Draft saved in Gmail. Newer edits are kept here.', 'replacement Resume save reconciles in second tab');
      assert.equal(q(page, inline).value, newerEdit);
      assert.deepEqual(recoverButtons(page), ['Save edits']);
      assert.equal(await creates(), 2, 'no duplicate create during replacement Resume');
      assert.equal(await sends(), 1);
      await close(page, tabs.held);
    });
  });
});

test('owner-only Brief Reply recovery uses the mounted reply and expires before the existing cleanup succeeds', async (t) => {
  const host = await startInstall({ pretendGoogle: true, vars: { TEST_REPLY_RECOVERY_CLOCK: 'scripted' } });
  t.after(() => host.close());
  const owner = screen(host);
  let db = await host.database();
  const first = '2026-12-18T20:00:00.000Z';
  const cutoff = '2026-12-19T20:00:00.000Z';
  await db.prepare('CREATE TABLE fixture_clock (at TEXT NOT NULL) STRICT').run();
  await db.prepare('INSERT INTO fixture_clock VALUES (?)').bind(first).run();
  await openStore(db as unknown as D1Database,
    PART_TABLES.map((part) => part.part === effectsTables.part
      ? { ...part, steps: part.steps.slice(0, part.steps.indexOf(replyRecoveryStep)) }
      : part));
  assert.equal((await owner.call('password_set', { code: host.setupCode, password })).result, 'set');
  assert.equal((await db.prepare('SELECT COUNT(*) AS copies FROM effects_reply_recovery').all<{ copies: number }>()).results[0]?.copies, 0);
  await connect(host, owner, { label: 'Work', ...pretendSetup(madeUp('recovery-secret')) }, PRETEND_ACCOUNTS.work);
  await connect(host, owner, { label: 'Home', ...pretendSetup(madeUp('recovery-secret')) }, PRETEND_ACCOUNTS.home);
  const accounts = (await owner.call('account_list')).accounts as { id: string; label: string }[];
  const account = accounts.find((box) => box.label === 'Work')!.id;
  const otherAccount = accounts.find((box) => box.label === 'Home')!.id;
  const seed = async (): Promise<{ thread: string }> => (await host.fetch('/__test/seed-reply-originals', { method: 'POST' })).json();
  const { thread } = await seed();
  const messages = (await owner.call('thread_get', { account, thread })).messages as { id: string; from: string }[];
  const exact = await linkReply(host, owner, account, thread, messages.find(({ id }) => id === 'pw-exact-newer')!);
  const nearby = await linkReply(host, owner, account, thread, messages.find(({ id }) => id === 'pw-exact-older')!);
  const count = async (kind: 'create' | 'send'): Promise<number> => (await host.fetch(`/__test/gmail-${kind}-count`)).json();
  const openReply = async (page: StandInPage, target = exact) => {
    await page.until(() => page.document.querySelector(target.replySelector) !== null, 'the selected Brief Reply');
    await q(page, target.replySelector).fire('click');
    await page.until(() => page.document.querySelector('[data-mail-write-inline] textarea') !== null, 'the mounted reply editor');
  };
  const openDone = async (page: StandInPage, target = exact) => {
    await openReply(page, target);
    assert.match(composeStatus(page), /A reply was sent/);
    assert.equal(composeSend(page).disabled, true);
  };
  const copies = async (receipt: string) => (await db.prepare('SELECT COUNT(*) AS copies FROM effects_reply_recovery WHERE receipt = ?')
    .bind(receipt).all<{ copies: number }>()).results[0]!.copies;
  const words = 'KEEP-770: Please use the fictional Wednesday delivery.';
  const browser = { ...replyTabs(), wide: true, on: { install: host, person: owner } };
  const inline = '[data-mail-write-inline] textarea';
  const saveNew = '[data-mail-write-save-new]';
  let expected = '';
  let key = { account, thread, parent: exact.parent.id, receipt: '' };
  await withMail(exact.hash, browser, async ({ page, idb }) => {
    const clock = composeClock();
    try {
      await openReply(page);
      const quote = q(page, inline).value;
      const editedQuote = quote.replace('delivery message 2.', 'delivery message 2 (rescheduled).');
      assert.notEqual(quote, editedQuote);
      expected = `${words}${editedQuote}`;
      // The first provider create succeeds, but its browser response is lost.
      page.rewrite('draft_save', () => ({ result: 'unavailable' }));
      // The existing draft has only the checked original quote.
      await composeEdit(page, 'subject', 'Re: Fictional delivery (local)');
      clock.fire(3000);
      await page.until(() => composeStatus(page).includes('may have saved'), 'the first save outcome is unknown to the page');
      await composeEdit(page, 'text', expected);
      page.go(q(page, '.mail-write-recover a').getAttribute('href')!);
      await page.until(() => browser.held.size === 0, 'Drafts can obtain the shared reply lock');
      const selector = `[data-mail-row="${thread}"] .mail-row-link`;
      await page.until(() => q(page, '[data-mail-place-title]').textContent === 'Drafts' &&
        page.document.querySelector(selector)?.getAttribute('aria-label')?.endsWith('read only') === false, 'the writable provider draft in Drafts');
      await page.idle();
      const row = q(page, selector);
      await row.fire('click', { currentTarget: row });
      await page.until(() => page.document.querySelector('[data-mail-recovery-use]') !== null, 'the adoption comparison');
      assert.equal(q(page, '[aria-label="Gmail message"]').value, quote);
      assert.equal(q(page, '[aria-label="Kept message"]').value, expected);
      await q(page, '[data-mail-recovery-use]').fire('click');
      await page.until(() => browser.held.size === 0, 'the verified adoption landed');
      await q(page, '[data-notice-undo]').fire('click');
      await page.until(() => page.document.querySelector(inline) !== null && !composeSend(page).disabled, 'the adopted draft is sendable');
      await composeSend(page).fire('click');
      expireUndo(page, clock);
      await page.until(() => browser.held.size === 0, 'the sent reply released its lock');
      assert.equal(await count('send'), 1);
      const sent = await owner.call('reply_context', exact.selected);
      assert.equal(sent.reply_sent, true);
      key = { ...key, receipt: sent.reply_receipt as string };
      const [captured] = (await db.prepare('SELECT words, quote_patch, expires_at FROM effects_reply_recovery WHERE receipt = ?')
        .bind(key.receipt).all<{ words: string; quote_patch: string; expires_at: string }>()).results;
      assert.equal(captured?.words, words);
      assert.equal(captured?.expires_at, cutoff);
      assert.doesNotMatch(captured!.quote_patch, /Fictional delivery message/);
      const privateAnswer = await db.prepare('SELECT answer FROM operations_requests WHERE request_id = ?')
        .bind(key.receipt).all<{ answer: string }>();
      assert.ok(privateAnswer.results.every(({ answer }) => !answer.includes(words)));
      assert.equal((await owner.call('brief_reply_recovery', { ...key, parent: nearby.parent.id })).result, 'recovery_unavailable');
      assert.equal((await owner.call('brief_reply_recovery', { ...key, account: otherAccount })).result, 'recovery_unavailable');
      assert.equal((await owner.call('brief_reply_recovery', { ...key, thread: 'wrong-fictional-thread' })).result, 'recovery_unavailable');
      assert.equal((await owner.call('brief_reply_recovery', { ...key, receipt: 'wrong-fictional-receipt' })).result, 'recovery_unavailable');
      assert.equal((await screen(host).call('brief_reply_recovery', key)).result, 'not_signed_in');
      const made = await owner.call('agent_create', { name: 'Fictional Act Agent', level: 'prepare' });
      assert.equal(made.result, 'created');
      const agent = await owner.call('agent_set', { agent: (made.agent as { id: string }).id, level: 'act' });
      assert.equal(agent.result, 'act_granted');
      const agentScreen = screen(host, String(agent.token));
      assert.equal((await agentScreen.call('whoami')).result, 'agent');
      assert.equal((await agentScreen.call('brief_reply_recovery', key)).result, 'not_allowed');
      page.go('#/settings');
      await page.until(() => !q(page, '[data-view="settings"]').hidden, 'Settings before sign-out');
      await q(page, 'form[data-operation="sign_out"]').fire('submit');
      await page.until(() => idb.deleted.includes('diligent-mail'), 'normal sign-out wiped device storage');
      assert.equal(idb.databases.has('diligent-mail'), false);
      await signBackIn(page, owner, password);
      page.go(exact.hash);
      await openDone(page);
      assert.equal(q(page, inline).value, expected);
      assert.deepEqual(page.requests.findLast(({ operation }) => operation === 'brief_reply_recovery')?.input, key);
      assert.equal(await count('create'), 1);
      assert.equal(await count('send'), 1);
      assert.ok(!JSON.stringify([...idb.databases.values()].map((rows) => [...rows.values()])).includes(words));
      await host.fetch('/__test/next-reply-save?result=refused', { method: 'POST' });
      await q(page, saveNew).fire('click');
      await page.until(() => composeStatus(page).includes('You can try again'), 'a definite save refusal');
      assert.equal(await copies(key.receipt), 1);
      let freshDraft: unknown;
      page.rewrite('draft_save', (answer) => { freshDraft = answer.draft; return { result: 'unavailable' }; });
      await q(page, saveNew).fire('click');
      await page.until(() => composeStatus(page).includes('may have saved'), 'the explicit save response was lost');
      const beforeReplay = await count('create');
      const resume = q(page, '.mail-write-recover').querySelectorAll('button').find(({ textContent }) => textContent === 'Resume save')!;
      await resume.fire('click');
      await page.until(() => composeStatus(page) === 'Saved', 'the exact replacement save replayed');
      const attempts = page.requests.filter(({ operation }) => operation === 'draft_save').slice(-2).map(({ input }) => input);
      assert.deepEqual(attempts[0], attempts[1]);
      assert.equal(await count('create'), beforeReplay);
      assert.equal(await copies(key.receipt), 0);
      assert.equal((await owner.call('draft_get', { account, draft: freshDraft, thread, parent: exact.parent.id })).text, expected);
      assert.equal(await count('send'), 1);
    } finally { clock.restore(); }
  });

  const sendCopy = async (original = nearby) => {
    const reply_attempt = crypto.randomUUID();
    const saved = await owner.call('draft_save', { account, kind: 'reply', thread, message: original.parent.id,
      to: 'orders@example.test', text: 'Fictional words sent to the supplier.', guard_reply: 'guard', request_id: reply_attempt });
    assert.equal(saved.result, 'saved');
    const receipt = crypto.randomUUID();
    const pending = owner.call('mail_send', { account, draft: saved.draft, version: saved.version, reply_attempt,
      request_id: receipt, recovery_words: words });
    return { key: { account, thread, parent: original.parent.id, receipt }, pending };
  };
  const makeCopy = async () => {
    const { key, pending } = await sendCopy();
    const sent = await pending;
    assert.equal(sent.result, 'sent');
    assert.equal(await copies(key.receipt), 1);
    return key;
  };
  const explicit = await makeCopy();
  await withMail(nearby.hash, { ...browser, ...replyTabs() }, async ({ page }) => {
    await openDone(page, nearby);
    assert.match(q(page, inline).value, /KEEP-770/);
    await q(page, '[data-brief-recovery-discard]').fire('click');
    await page.until(() => composeStatus(page).includes('discarded'), 'explicit recovery discard');
    assert.doesNotMatch(q(page, inline).value, /KEEP-770/);
    assert.equal(await copies(explicit.receipt), 0);
  });
  assert.equal((await host.fetch('/__test/hold-copy?stage=send', { method: 'POST' })).status, 204);
  const { key: disconnected, pending: delayed } = await sendCopy(exact);
  try {
    assert.equal(await (await host.fetch('/__test/held-copy')).json(), true);
    assert.equal(await copies(disconnected.receipt), 1);
    assert.equal((await owner.call('brief_reply_recovery', disconnected)).result, 'recovery_unavailable', 'an open send has no recovery access');
    assert.equal((await owner.call('account_disconnect', { account })).result, 'disconnected');
  } finally { await host.fetch('/__test/release-copy', { method: 'POST' }); }
  assert.equal((await delayed).result, 'sent');
  assert.equal(await copies(disconnected.receipt), 0);
  await connect(host, owner, { label: 'Work', ...pretendSetup(madeUp('recovery-secret')) }, PRETEND_ACCOUNTS.work);
  assert.equal((await owner.call('brief_reply_recovery', disconnected)).result, 'recovery_unavailable');
  await db.prepare(`CREATE TRIGGER fixture_refuse_recovery_capture BEFORE INSERT ON effects_reply_recovery
    BEGIN SELECT RAISE(ABORT, 'fictional capture failure'); END`).run();
  try {
    const { key: unkept, pending } = await sendCopy(exact);
    assert.equal((await pending).result, 'sent');
    assert.equal(await copies(unkept.receipt), 0);
    assert.equal((await owner.call('sign_out')).result, 'signed_out');
    assert.equal((await owner.call('sign_in', { password })).result, 'signed_in');
  } finally { await db.prepare('DROP TRIGGER fixture_refuse_recovery_capture').run(); }
  const expiring = await makeCopy();
  const restartCode = madeUp('recovery-restart');
  await host.changeSetupCode(restartCode);
  db = await host.database();
  assert.equal(await count('send'), 0, 'the old synthetic Host runtime was replaced');
  await seed();
  await withMail(nearby.hash, { ...browser, ...replyTabs() }, async ({ page, idb, tabs }) => {
    await openDone(page, nearby);
    assert.match(q(page, inline).value, /KEEP-770.*\n\nOn /);
    assert.equal(await count('create'), 0);
    assert.equal(await count('send'), 0);
    // An actual peer request signs out this session before the channel delivers it.
    const proof = await browserProof(host, owner);
    const signin = (await owner.call('whoami')).signin as string;
    if (!idb.databases.has('diligent-mail')) idb.databases.set('diligent-mail', new Map([ownedBy(signin)]));
    assert.equal((await owner.call('sign_out')).result, 'signed_out');
    tabs.say({ kind: 'signed-out', confirmed: true, proof });
    await page.until(() => idb.deleted.includes('diligent-mail') && page.document.querySelector(inline) === null, 'peer sign-out removed the editor and device storage');
    assert.equal((await owner.call('brief_reply_recovery', expiring)).result, 'not_signed_in');
  });
  assert.equal((await owner.call('sign_in', { password })).result, 'signed_in');
  await db.prepare('UPDATE fixture_clock SET at = ?').bind('2026-12-19T19:59:59.999Z').run();
  assert.equal((await owner.call('brief_reply_recovery', expiring)).words, words);
  await db.prepare('UPDATE fixture_clock SET at = ?').bind(cutoff).run();
  assert.equal((await owner.call('brief_reply_recovery', expiring)).result, 'recovery_unavailable');
  const blockedReplacement = { account, thread, message: expiring.parent, kind: 'reply', to: 'orders@example.test',
    guard_reply: 'guard', recovery_receipt: expiring.receipt, text: `${words}\n\nFictional quote.`, request_id: crypto.randomUUID() };
  assert.equal((await owner.call('draft_save', blockedReplacement)).result, 'recovery_unavailable');
  assert.equal(await count('create'), 0);
  assert.equal(await copies(expiring.receipt), 1);
  await db.prepare(`CREATE TRIGGER fixture_refuse_recovery_sweep BEFORE DELETE ON effects_reply_recovery
    BEGIN SELECT RAISE(ABORT, 'fictional sweep failure'); END`).run();
  await host.scheduled(new Date(cutoff));
  assert.equal(await copies(expiring.receipt), 1);
  assert.equal((await owner.call('brief_reply_recovery', expiring)).result, 'recovery_unavailable');
  await db.prepare('DROP TRIGGER fixture_refuse_recovery_sweep').run();
  await host.scheduled(new Date('2026-12-19T20:05:00.000Z'));
  assert.equal(await copies(expiring.receipt), 0);
});

test('shared Reply recovers first saves through Mail, Brief and reload', async (t) => {
  const { thread, parent, hash, replySelector } = await linkedTimberReply();
  const mail = mailHash({ place: 'primary' }, thread);
  const inline = '[data-mail-write-inline] textarea';
  const ordinary = '[data-mail-write-reply="reply"]';
  const marker = `brief-reply:${thread}:${parent.id}`;
  const draftsRoute = mailHash({ place: 'drafts', reply_thread: thread, reply_parent: parent.id });
  const row = `[data-mail-row="${thread}"] .mail-row-link`;
  const saves = (page: StandInPage) => page.requests.filter(({ operation }) => operation === 'draft_save')
    .map(({ input }) => input as Record<string, unknown>);
  const creates = async (): Promise<number> => (await install.fetch('/__test/gmail-create-count')).json();
  const sends = async (): Promise<number> => (await install.fetch('/__test/gmail-send-count')).json();
  const originalSends = await sends();
  t.after(async () => assert.equal(await sends(), originalSends, 'recovery sends nothing to the fictional provider'));
  const next = async (result: string) => assert.equal((await install.fetch(`/__test/next-reply-save?result=${result}`, { method: 'POST' })).status, 204);
  const discard = async (draft: unknown) => assert.equal((await person.call('draft_discard', { account, draft, request_id: crypto.randomUUID() })).result, 'discarded');
  const open = async (page: StandInPage, selector: string) => {
    await page.until(() => page.document.querySelector(selector) !== null, 'Reply is available');
    await q(page, selector).fire('click');
    await page.until(() => page.document.querySelector(inline) !== null, 'the shared Reply editor opened');
  };
  const close = async (page: StandInPage, held: Set<string>) => {
    await q(page, '[data-mail-write-inline] [aria-label="Close"]').fire('click');
    await page.until(() => held.size === 0, 'the closed Reply released its lock');
  };
  const openDrafts = async (page: StandInPage) => {
    const link = q(page, '.mail-write-recover a');
    assert.equal(link.getAttribute('href'), draftsRoute);
    page.go(draftsRoute);
    await page.until(() => page.document.querySelector(row) !== null, 'the same conversation in Drafts');
  };
  const chooseRow = async (page: StandInPage) => {
    await page.until(() => q(page, '[data-mail-place-title]').textContent === 'Drafts' &&
      (page.document.querySelector(row)?.getAttribute('aria-label')?.endsWith('read only') === false), 'the writable Drafts row');
    await page.idle();
    const link = q(page, row);
    await link.fire('click', { currentTarget: link });
  };
  const currentDraft = async () => {
    const listed = await person.call('mail_list', { account, place: 'drafts' });
    const stored = (listed.rows as { thread: string; draft?: string }[]).find((item) => item.thread === thread);
    assert.ok(stored?.draft, 'the fictional mailbox has the reply');
    return stored.draft;
  };

  for (const [failure, label, asked] of [['refused', 'Gmail refused the draft', 1], ['gone', 'Gmail no longer has', 0]] as const) {
    await t.test(`${failure} leaves the words and a safe new save`, async () => {
      const tabs = replyTabs();
      const before = await creates();
      const text = `Please keep these exact words after ${failure}.\n  With spaces.  `;
      let first: unknown;
      await withMail(hash, { wide: true, ...tabs }, async ({ page }) => {
        const clock = composeClock();
        try {
          await open(page, replySelector);
          await composeEdit(page, 'text', text);
          await next(failure);
          clock.fire(3000);
          await page.until(() => composeStatus(page).includes(label), 'the definite Mail refusal');
          assert.equal(await creates(), before + asked);
          assert.equal(kept(tabs.idb, 'compose').some(({ key }) => key === marker), false);
          first = saves(page)[0]!.request_id;
          await close(page, tabs.held);
        } finally { clock.restore(); }
      });
      await withMail(mail, { wide: false, ...tabs }, async ({ page }) => {
        await open(page, ordinary);
        assert.equal(q(page, inline).value, text);
        let id: unknown;
        page.rewrite('draft_save', (answer) => { id = answer.draft; return answer; });
        const retry = q(page, '.mail-write-recover button');
        assert.equal(retry.textContent, 'Retry save');
        retry.focus();
        await retry.fire('click');
        await page.until(() => composeStatus(page) === 'Saved', 'the explicit retry saved');
        assert.equal(page.document.activeElement, q(page, inline), 'the compact editor retains keyboard focus after retry');
        assert.notEqual(saves(page)[0]!.request_id, first);
        assert.equal(saves(page)[0]!.text, text);
        assert.equal(await creates(), before + asked + 1);
        await close(page, tabs.held);
        await discard(id);
      });
    });
  }

  for (const window of ['before dispatch', 'after the Host kept success'] as const) {
    await t.test(`reload ${window} recovers the same attempt`, async () => {
      const tabs = replyTabs();
      const before = await creates();
      const text = `Please keep this reply interrupted ${window}.`;
      let initial: Record<string, unknown>;
      let originalDraft: unknown;
      await withMail(mail, { wide: true, ...tabs }, async ({ page }) => {
        const clock = composeClock();
        try {
          await open(page, ordinary);
          await composeEdit(page, 'text', text);
          page.rewrite('draft_save', (answer) => {
            originalDraft = answer.draft;
            return { result: 'unavailable' };
          }, { unsent: window === 'before dispatch' });
          clock.fire(3000);
          await page.until(() => composeStatus(page).includes('Gmail may have saved'), 'the browser has no acknowledgement');
          initial = saves(page)[0]!;
          assert.deepEqual(kept(tabs.idb, 'compose').find(({ key }) => key === marker)?.data, { attempt: initial.request_id });
          assert.equal(await creates(), before + (window === 'before dispatch' ? 0 : 1));
          await close(page, tabs.held);
        } finally { clock.restore(); }
      });
      await withMail(hash, { wide: false, ...tabs }, async ({ page }) => {
        let id: unknown;
        page.rewrite('draft_save', (answer) => { id = answer.draft; return answer; });
        await open(page, replySelector);
        assert.equal(q(page, inline).value, text);
        await page.until(() => composeStatus(page) === 'Saved', 'the same request resolved after reload');
        assert.deepEqual(saves(page), [initial]);
        if (window === 'after the Host kept success') assert.equal(id, originalDraft);
        assert.equal(await creates(), before + 1);
        assert.ok(page.requests.some(({ operation, input }) => operation === 'draft_get' &&
          (input as Record<string, unknown>).parent === parent.id), 'the recovered draft was checked against the exact parent');
        await close(page, tabs.held);
        await discard(id);
      });
    });
  }

  await t.test('a base-format pending Reply keeps its words and only reads the original receipt', async () => {
    const tabs = replyTabs();
    const before = await creates();
    const values = { to: 'order@example.test', cc: '', subject: 'Re: Your timber order is confirmed', text: '  My older reply.\n\nKeep these spaces.  ' };
    const parentKey = { thread, message: parent.id };
    const input = { account, kind: 'reply', ...parentKey, ...values, request_id: crypto.randomUUID() };
    const key = `compose:reply:${thread}:${parent.id}`;
    await withMail(mail, { wide: true, ...tabs }, async ({ page }) => {
      await page.until(() => tabs.idb.databases.has('diligent-mail'), 'the Mail cache was created');
      const id = `draft\u0000${account}\u0000${key}`;
      const data = { id: null, kind: 'reply', parent: parentKey, values, revision: 3, originalSubject: values.subject,
        attempt: { revision: 3, input }, status: 'Saving…', block: null, pendingKey: key };
      tabs.idb.databases.get('diligent-mail')!.set(id, { id, kind: 'draft', account, key, read_at: Date.now(), used_at: Date.now(), data });
    });
    for (const [route, selector, locks] of [[mail, ordinary, undefined], [mail, ordinary, tabs.locks], [hash, replySelector, tabs.locks]] as const) {
      await withMail(route, { wide: true, idb: tabs.idb, locks }, async ({ page }) => {
        await open(page, selector);
        await page.until(() => composeStatus(page).includes('Gmail may have saved'), 'no disposition has been kept for the old attempt');
        assert.equal(q(page, inline).value, values.text);
        assert.deepEqual(saves(page), [{ ...input, inspect_reply: 'check' }]);
        assert.equal(await creates(), before);
        await close(page, tabs.held);
      });
    }
    // The exact receipt can arrive later. This is the old client's one fake
    // save, which neither of the new screen callers submitted.
    const answer = await person.call('draft_save', input);
    assert.equal(answer.result, 'saved');
    await withMail(hash, { wide: true, ...tabs }, async ({ page }) => {
      await open(page, replySelector);
      await page.until(() => composeStatus(page) === 'Saved', 'the older request receipt was recovered');
      assert.equal(q(page, inline).value, values.text);
      assert.deepEqual(saves(page), [{ ...input, inspect_reply: 'check' }]);
      assert.equal(await creates(), before + 1);
      await close(page, tabs.held);
    });
    await discard(answer.draft);
  });

  await t.test('a lost provider acknowledgement recovers the verified draft through ordinary Mail Reply', async () => {
    const tabs = replyTabs();
    const before = await creates();
    const text = 'Please keep the reply while checking the pretend mailbox.';
    await withMail(hash, { wide: true, ...tabs }, async ({ page }) => {
      const clock = composeClock();
      try {
        await open(page, replySelector);
        await composeEdit(page, 'text', text);
        await next('late');
        clock.fire(3000);
        await page.until(() => saves(page).length === 1, 'the original save was dispatched');
        const inFlight = saves(page)[0]!;
        const deadline = Date.now() + 3000;
        while (await creates() === before && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
        assert.equal(await creates(), before + 1);
        assert.equal((await person.call('draft_save', inFlight)).result, 'draft_busy', 'an overlapping repeat cannot create while Gmail has the first request');
        await page.until(() => composeStatus(page).includes('Gmail may have saved'), 'the provider outcome is unknown to the Host');
        assert.equal(await creates(), before + 1);
        await close(page, tabs.held);
      } finally { clock.restore(); }
    });
    const id = await currentDraft();
    const otherAccount = draftsRoute.replace(`account=${account}`, 'account=0000000000000000');
    await withMail(otherAccount, { wide: true, ...tabs }, async ({ page }) => {
      await page.until(() => q(page, '[data-mail-state]').textContent.includes('mailbox or original'), 'recovery rejects another mailbox');
      assert.ok(q(page, '[data-mail-layout]').hidden, 'recovery does not fall through to the other mailbox');
    });
    await withMail(mailHash({ place: 'drafts' }), { wide: true, ...tabs }, async ({ page }) => {
      await chooseRow(page);
      await page.until(() => q(page, '[data-notice-text]').textContent.includes('still held'), 'plain Drafts holds the uncertain reply');
      assert.equal(page.document.querySelector('[data-mail-write-editor]'), null);
    });
    await withMail(mail, { wide: true, ...tabs }, async ({ page }) => {
      await open(page, ordinary);
      await page.until(() => composeStatus(page).includes('Gmail may have saved'), 'the recovered editor still reports uncertainty');
      assert.equal(q(page, inline).value, text);
      assert.equal((q(page, '[data-mail-write-send]') as unknown as { disabled: boolean }).disabled, true);
      await openDrafts(page);
      await page.until(() => tabs.held.size === 0, 'navigation releases the inline Reply lock');
      const lockKey = `${account}:${marker}`;
      await tabs.locks.request(lockKey, { ifAvailable: true }, async (lock) => {
        assert.ok(lock, 'the other tab owns the same reply');
        await chooseRow(page);
        assert.ok(tabs.contended.includes(lockKey), q(page, '[data-notice-text]').textContent || 'Drafts contended for the original Reply lock');
        assert.equal(page.document.querySelector('[data-mail-recovery]'), null);
      });
      await chooseRow(page);
      await page.idle();
      assert.ok(page.document.querySelector('[data-mail-recovery]'), q(page, '[data-notice-text]').textContent || 'the exact draft is offered for recovery');
      assert.equal(q(page, '[aria-label="Gmail message"]').value, text);
      const finding = page.requests.findLast(({ operation }) => operation === 'draft_get')!.input as Record<string, unknown>;
      assert.deepEqual([finding.account, finding.draft, finding.thread, finding.parent, finding.reply_attempt],
        [account, id, thread, parent.id, saves(page)[0]!.request_id]);
      assert.equal((await person.call('draft_get', { ...finding, reply_attempt: crypto.randomUUID() })).result, 'draft_attempt_unproven');
      assert.equal((await person.call('draft_get', { ...finding, parent: 'not-the-original' })).result, 'gone');
      await q(page, '[data-mail-recovery-use]').fire('click');
      await page.until(() => tabs.held.size === 0, 'the confirmed adoption releases the reply');
      assert.equal(await creates(), before + 1);
    });
    await withMail(hash, { wide: false, ...tabs }, async ({ page }) => {
      await open(page, replySelector);
      assert.equal(q(page, inline).value, text);
      assert.equal(q(page, '[data-mail-back]').getAttribute('href'), hash);
      assert.deepEqual(saves(page), []);
      await close(page, tabs.held);
    });
    await discard(id);
  });

  await t.test('a moved receipt requires a fresh choice for the live version and keeps both sets of words', async () => {
    const tabs = replyTabs();
    const before = await creates();
    const local = 'Last words typed in the Brief.';
    const gmail = 'Words edited in the fictional mailbox.';
    const newer = 'A newer mailbox edit while the choice was open.';
    let saved: Record<string, unknown> = {};
    await withMail(hash, { wide: true, ...tabs }, async ({ page }) => {
      const clock = composeClock();
      try {
        await open(page, replySelector);
        await composeEdit(page, 'text', 'Words in the first save.');
        page.rewrite('draft_save', (answer) => { saved = answer; return { result: 'unavailable' }; });
        clock.fire(3000);
        await page.until(() => composeStatus(page).includes('Gmail may have saved'), 'the browser lost the kept Host result');
        await composeEdit(page, 'text', local);
        await close(page, tabs.held);
      } finally { clock.restore(); }
    });
    assert.equal(saved.result, 'saved');
    const id = saved.draft;
    const changeGmail = async (version: unknown, text: string) => person.call('draft_save', {
      request_id: crypto.randomUUID(), account, draft: id, version, kind: 'reply', to: 'fictional@example.test', text,
    });
    const moved = await changeGmail(saved.version, gmail);
    assert.equal(moved.result, 'saved');
    assert.notEqual(moved.version, saved.version);
    const staleDiscard = await person.call('draft_discard', {
      request_id: crypto.randomUUID(), account, draft: id, version: saved.version, thread, parent: parent.id,
    });
    assert.equal(staleDiscard.result, 'invalid_input');
    await withMail(hash, { wide: true, ...tabs }, async ({ page }) => {
      await open(page, replySelector);
      await page.until(() => composeStatus(page).includes('Gmail may have saved'), 'the receipt version is stale');
      assert.equal(q(page, inline).value, local);
      await openDrafts(page);
      await page.until(() => tabs.held.size === 0, 'the Brief editor has released the lock');
      await chooseRow(page);
      await page.idle();
      assert.ok(page.document.querySelector('[data-mail-recovery]'), q(page, '[data-notice-text]').textContent || 'the current Gmail version is shown');
      assert.equal(q(page, '[aria-label="Gmail message"]').value, gmail);
      assert.equal(q(page, '[aria-label="Kept message"]').value, local);
      assert.equal(page.document.querySelector('[data-mail-recovery-discard]'), null, 'different Gmail edits cannot be discarded here');
      const newest = await changeGmail(moved.version, newer);
      assert.equal(newest.result, 'saved');
      await q(page, '[data-mail-recovery-use]').fire('click');
      await page.until(() => q(page, '[data-mail-recovery] [role="status"]').textContent.includes('changed'), 'the stale choice is refused');
      page.go(mail);
      await page.until(() => tabs.held.size === 0, 'Back retires the stale comparison');
      assert.equal(q(page, '[data-mail-back]').getAttribute('href'), hash);
      page.go(hash);
      await page.until(() => tabs.held.size === 0, 'Back to Brief releases any reopened editor');
    });
    await withMail(draftsRoute, { wide: false, ...tabs }, async ({ page }) => {
      await chooseRow(page);
      await page.until(() => page.document.querySelector('[data-mail-recovery]') !== null, 'reload can review the same attempt afresh');
      assert.equal(q(page, '[aria-label="Gmail message"]').value, newer);
      assert.equal(q(page, '[aria-label="Kept message"]').value, local);
      await q(page, '[data-mail-recovery-use]').fire('click');
      await page.until(() => tabs.held.size === 0, 'the explicit current choice was persisted');
    });
    await withMail(mail, { wide: true, ...tabs }, async ({ page }) => {
      await open(page, ordinary);
      assert.equal(q(page, inline).value, newer);
      assert.equal(q(page, '[aria-label="Kept message"]').value, local);
      assert.deepEqual(saves(page), []);
      assert.equal(await creates(), before + 1);
      await close(page, tabs.held);
    });
    await discard(id);
  });

  await t.test('a matching reply can be adopted without enabling recovery discard', async (caseTest) => {
    const tabs = replyTabs();
    const before = await creates();
    const local = 'Latest local reply after the lost first save.';
    let text = '';
    let id: unknown;
    caseTest.after(async () => { if (id !== undefined) await discard(id); });
    await withMail(hash, { wide: true, ...tabs }, async ({ page }) => {
      const clock = composeClock();
      try {
        await open(page, replySelector);
        const quote = q(page, inline).value;
        assert.match(quote, /porch steps ships on Tuesday/);
        text = `Words in the original fictional draft.${quote}`;
        await composeEdit(page, 'text', text);
        await next('late');
        clock.fire(3000);
        await page.until(() => composeStatus(page).includes('Gmail may have saved'), 'Gmail answered too late');
        const attempt = saves(page)[0]!.request_id;
        id = await currentDraft();
        const original = await person.call('draft_get', { account, draft: id });
        assert.equal(original.result, 'draft');
        const proposedDiscard = { request_id: crypto.randomUUID(), account, draft: id, version: original.version,
          thread, parent: parent.id, reply_attempt: attempt };
        assert.equal((await person.call('draft_discard', proposedDiscard)).result, 'invalid_input');
        const staleOrdinaryDiscard = await person.call('draft_discard', { account, draft: id, thread, parent: parent.id,
          version: 'stale-version', ordinary_reply: 'confirm', request_id: crypto.randomUUID() });
        assert.equal(staleOrdinaryDiscard.result, 'draft_changed');
        assert.equal((await person.call('draft_get', { account, draft: id })).version, original.version);
        await composeEdit(page, 'text', local);
        await openDrafts(page);
        await page.until(() => tabs.held.size === 0, 'Drafts can claim the same reply');
        await chooseRow(page);
        await page.until(() => page.document.querySelector('[data-mail-recovery-use]') !== null, 'the exact original draft can be adopted');
        assert.equal(q(page, '[aria-label="Gmail message"]').value, text);
        assert.equal(q(page, '[aria-label="Kept message"]').value, local);
        assert.equal(page.document.querySelector('[data-mail-recovery-discard]'), null);
        await q(page, '[data-mail-recovery-use]').fire('click');
        await page.until(() => tabs.held.size === 0, 'the verified draft is adopted');
        assert.equal(await creates(), before + 1);
        assert.equal(page.requests.some(({ operation }) => operation === 'draft_discard'), false);
        await page.idle();
        tabs.idb.databases.get('diligent-mail')!.delete(`thread\u0000${account}\u0000${thread}`);
        const newer = page.rewrite('thread_get', (answer) => {
          const messages = answer.messages as { id: string; labels: string[] }[];
          return { ...answer, messages: [...messages, { ...messages.find(({ id }) => id === parent.id), id: 'newer-original', labels: ['INBOX'] }] };
        }, { when: (input) => input.thread === thread && input.formatted === true, times: Infinity });
        const resume = q(page, '[data-notice-undo]');
        assert.equal(resume.textContent, 'Continue reply');
        await resume.fire('click');
        await page.until(() => page.document.querySelector(inline) !== null, 'the presented action reopens the adopted original');
        assert.equal(q(page, ordinary).getAttribute('data-mail-write-reply-parent'), 'newer-original');
        assert.equal(q(page, '[data-mail-back]').getAttribute('href'), hash);
        assert.equal(q(page, inline).value, text);
        assert.equal(q(page, '[aria-label="Kept message"]').value, local);
        const proof = page.requests.findLast(({ operation }) => operation === 'draft_get')?.input as Record<string, unknown>;
        assert.deepEqual([proof.account, proof.thread, proof.parent, proof.draft], [account, thread, parent.id, id]);
        await close(page, tabs.held);
        newer.stop();
        await page.idle();
        tabs.idb.databases.get('diligent-mail')!.delete(`thread\u0000${account}\u0000${thread}`);
      } finally { clock.restore(); }
    });
    const viewport = { wide: false, ...tabs };
    await withMail(hash, viewport, async ({ page }) => {
      const compactSend = '[data-mail-write-editor] .mail-write-phone-send';
      const sendButton = () => q(page, compactSend) as PageNode & { disabled: boolean };
      await open(page, replySelector);
      await page.until(() => sendButton().disabled === false, 'the Brief reply send check finished');
      await close(page, tabs.held);
      assert.ok(page.document.activeElement === q(page, '[data-mail-back]'), 'the Brief launch returns focus to Back to Brief');
      assert.equal(typeof id, 'string');
      const checked = page.hold('send_status', 10_000, (input) => input.account === account && input.draft === id);
      const origin = q(page, '[data-mail-write-reply="reply"]');
      const tab = async (shiftKey = false) => {
        let prevented = false;
        await page.document.fire('keydown', {
          key: 'Tab', shiftKey, target: page.document.activeElement,
          preventDefault: () => { prevented = true; },
        });
        return prevented;
      };
      const controlName = (node: PageNode | null) =>
        node === null ? null : node.getAttribute('aria-label') ?? (node.textContent.trim() || node.tag);
      const probe = async (editor: PageNode, send: PageNode & { disabled: boolean }) => {
        const approval = q(page, '[data-agent-draft-approval]');
        const summary = q(page, '[data-agent-draft-approval] summary');
        assert.deepEqual(page.document.querySelectorAll('[data-mail-write-editor]'), [editor], 'the same editor is the only mounted editor');
        assert.ok(editor.isConnected && editor.contains(summary) && editor.contains(send));
        assert.equal(page.document.querySelector('dialog[open]'), null);
        assert.equal(approval.open, false);

        // Model phone-width visibility. The stand-in records focus and has no
        // layout or default Tab behavior.
        const controls = editor.querySelectorAll('a[href], button, input, select, textarea, summary, [tabindex]').map((node) =>
          Object.assign(node as PageNode & { disabled?: boolean }, {
            tabIndex: node.hasAttribute('tabindex') ? Number(node.getAttribute('tabindex')) : node.tag === 'summary' ? -1 : 0,
            getClientRects: () => node.matches('.mail-write-wide-send, .mail-write-expand') ? [] : [{}],
          }));
        const eligible: PageNode[] = controls.filter((node) => {
          const details = node.closest('details');
          return node.isConnected && !node.disabled && !node.closest('[hidden], [inert]') && node.getClientRects().length > 0 &&
            (node.tabIndex >= 0 || (node.tag === 'summary' && !node.hasAttribute('tabindex'))) &&
            (details === null || details.open || details.querySelector('summary') === node);
        });
        summary.focus();
        assert.ok(page.document.activeElement === summary, 'Tab starts on the current collapsed summary');
        const sendDisabled = send.disabled;
        const prevented = await tab();
        const active = page.document.activeElement;
        caseTest.diagnostic(JSON.stringify({ sendDisabled, eligible: eligible.map(controlName), active: controlName(active), prevented }));
        return { sendDisabled, eligible, summary, active, prevented };
      };

      let editor: PageNode;
      let send: ReturnType<typeof sendButton>;
      let closeButton: PageNode;
      let held: Awaited<ReturnType<typeof probe>>;
      try {
        await Promise.all([open(page, ordinary), checked.reached]);
        assert.equal(q(page, inline).value, text);
        assert.equal(q(page, '[aria-label="Kept message"]').value, local);
        assert.equal(q(page, '[data-mail-write-discard]').hidden, true);
        assert.deepEqual(saves(page), []);
        editor = q(page, '[data-mail-write-editor]');
        send = sendButton();
        closeButton = q(page, '[data-mail-write-editor] [aria-label="Close"]');
        q(page, '[data-agent-mail-approval]').hidden = false;
        held = await probe(editor, send);
      } finally {
        checked.release();
      }
      await page.until(() => send.disabled === false, 'Send is enabled after the reopened draft status arrives');
      const answered = await probe(editor, send);
      for (const [state, expectedFirst, disabled] of [[held, closeButton, true], [answered, send, false]] as const) {
        assert.equal(state.sendDisabled, disabled);
        assert.equal(state.eligible.includes(send), !disabled);
        assert.ok(state.eligible[0] === expectedFirst, `${disabled ? 'Close' : 'Send'} is the first eligible control`);
        assert.ok(state.eligible.at(-1) === state.summary, 'the collapsed approval summary is the last eligible control');
        assert.ok(state.active === expectedFirst, 'Tab wraps to the first eligible control');
        assert.equal(state.prevented, true, 'the focus trap prevents native Tab');
      }

      const approval = q(page, '[data-agent-draft-approval]');
      const summary = answered.summary;
      const approve = q(page, '[data-agent-mail-approval]');
      await tab(true);
      assert.ok(page.document.activeElement === summary, 'the collapsed approval action is skipped when wrapping backward');
      approval.open = true;
      send.focus();
      await tab(true);
      assert.ok(page.document.activeElement === approve, 'the expanded approval action is now the last control');
      await tab();
      assert.ok(page.document.activeElement === send);
      origin.focus();
      await tab();
      assert.ok(page.document.activeElement === send, 'focus that was lost during a redraw returns to the compact editor');
      viewport.wide = true;
      await page.mediaChanged();
      approve.focus();
      assert.equal(await tab(), false, 'the wide editor does not prevent native Tab');
      assert.ok(page.document.activeElement === approve, 'the wide editor leaves Tab to the browser');
      viewport.wide = false;
      await page.mediaChanged();
      await page.idle();
      const currentReply = q(page, ordinary);
      assert.ok(currentReply !== origin && !origin.isConnected, 'the layout redraw replaced the invoking Reply button');
      const focusReply = currentReply.focus.bind(currentReply);
      let preventScroll: boolean | undefined;
      Object.assign(currentReply, { focus(options?: { preventScroll: boolean }) {
        preventScroll = options?.preventScroll;
        focusReply();
      } });
      closeButton.focus();
      await close(page, tabs.held);
      assert.ok(page.document.activeElement === currentReply, 'Close returns focus to the current Reply button');
      assert.equal(preventScroll, false, 'compact focus can scroll Reply into view');

      await open(page, ordinary);
      const hiddenReply = q(page, ordinary);
      hiddenReply.hidden = true;
      await close(page, tabs.held);
      assert.ok(page.document.activeElement !== hiddenReply, 'Close does not return focus to a hidden Reply');
      hiddenReply.hidden = false;

      await open(page, ordinary);
      const otherReply = q(page, ordinary);
      otherReply.setAttribute('data-mail-write-reply-parent', 'another-message');
      await close(page, tabs.held);
      assert.ok(page.document.activeElement !== otherReply, 'Close does not focus Reply for a different message');

      await open(page, ordinary);
      const detachedReply = q(page, ordinary);
      detachedReply.remove();
      await close(page, tabs.held);
      assert.ok(page.document.activeElement !== detachedReply, 'Close does not focus a detached Reply');
    });
    assert.equal(await currentDraft(), id);
    assert.equal(await creates(), before + 1);
  });
});

// ----- Fix round one: each answer belongs to one view; a day at most;
// wipes that hold; the change number moves only past what was read.

test('Show more belongs to the view it was asked from: its page, after another place was opened, adds nothing there, and the new view has its own Show more', async () => {
  await withMail(mailHash({ place: 'primary' }), { wide: true }, async ({ page }) => {
    // Primary, read from Gmail with a page after it; its second page is Primary's conversations again.
    let first: Record<string, any> | null = null;
    page.rewrite(
      'mail_list',
      (answer) => {
        first = answer;
        return { ...answer, next: 'page-2' };
      },
      { when: (input) => input.place === 'primary' && input.page === undefined, times: Infinity },
    );
    await page.until(() => status(page).startsWith('Up to date with Gmail') && !q(page, '[data-mail-more]').hidden, 'Primary with Show more');
    await page.idle();
    page.rewrite('mail_list', () => ({ ...first!, next: null }), { when: (input) => input.page === 'page-2' });
    const held = page.hold('mail_list', undefined, (input) => input.page === 'page-2');
    const more = q(page, '[data-mail-more]');
    await more.fire('click');
    await held.reached;
    assert.equal(more.textContent, 'Reading from Gmail…');
    page.go(mailHash({ place: 'label:Label_billing' }));
    await page.until(() => q(page, '[data-mail-place-title]').textContent === 'Billing' && subjects(page).length === 2 && status(page).startsWith('Up to date'), 'Billing');
    const shown = subjects(page);
    assert.equal(more.textContent, 'Show more', 'the new view does not wait on the old one');
    assert.equal((more as unknown as { disabled: boolean }).disabled, false);
    // Primary's second page comes now.
    held.release();
    await page.idle();
    assert.deepEqual(subjects(page), shown, "nothing of Primary's page lands under Billing");
    assert.equal(q(page, '[data-mail-place-title]').textContent, 'Billing');
  });
});

test('Show more appends its page and replaces the first search page it interrupted', async () => {
  await withMail(mailHash({ place: 'primary' }), { wide: true }, async ({ page }) => {
    await page.until(() => status(page).startsWith('Up to date'), 'Primary');
    await page.idle();
    const row = (thread: string, subject: string) => ({ thread, subject, history_id: '22', from: ['Test Sender'], labels: ['INBOX'], snippet: '', count: 1, at: null, unread: false });
    const answer = (one: ReturnType<typeof row>, next: string | null) => ({ result: 'listed', rows: [one], order: [one.thread], next, not_read: [] });
    const search = (input: Record<string, unknown>) => input.search === 'porch' && input.page === undefined;
    const more = q(page, '[data-mail-more]');
    page.rewrite('mail_list', () => answer(row('first', 'First page'), 'page-2'), { when: search, unsent: true });
    page.go(mailHash({ search: 'porch' }));
    await page.until(() => !more.hidden && status(page).startsWith('Up to date'), 'a search with Show more');
    await page.idle();
    const held = page.hold('mail_list', undefined, search);
    try {
      page.rewrite('mail_list', () => answer(row('older', 'Older first page'), 'old-page-2'), { when: search, unsent: true });
      await page.windowEvent('focus', {});
      await held.reached;
      page.rewrite('mail_list', () => answer(row('second', 'Second page'), null), { when: (input) => input.page === 'page-2', unsent: true });
      page.rewrite('mail_list', () => answer(row('newer', 'Refreshed first page'), 'new-page-2'), { when: search, unsent: true });
      await more.fire('click');
      await page.until(() => subjects(page).includes('Second page'), 'the next page appended');
      held.release();
      await page.until(() => subjects(page)[0] === 'Refreshed first page', 'the interrupted first page read again');
      await page.idle();
      assert.deepEqual(subjects(page), ['Refreshed first page', 'Second page']);
      assert.ok(more.hidden, 'the appended page still ends the list');
      assert.match(status(page), /^Up to date/);
    } finally {
      held.release();
    }
  });
});

test('checking a fresh place while Show more waits leaves its next page free to draw', async () => {
  await withMail(mailHash({ place: 'primary' }), { wide: true }, async ({ page }) => {
    page.rewrite('mail_list', (answer) => ({ ...answer, next: 'page-2' }), {
      when: (input) => input.place === 'primary' && input.page === undefined,
    });
    const more = q(page, '[data-mail-more]');
    await page.until(() => !more.hidden && status(page).startsWith('Up to date with Gmail, at'), 'first page with Show more');
    await page.idle();
    const first = subjects(page);
    const next = { thread: 'second-page', history_id: '22', from: ['Test Sender'], subject: 'Second page conversation', labels: ['INBOX'], snippet: '', count: 1, at: null, unread: false };
    const secondPage = (input: Record<string, unknown>) => input.page === 'page-2';
    page.rewrite('mail_list', () => ({ result: 'listed', rows: [next], order: [next.thread], next: null, not_read: [] }), { when: secondPage, unsent: true });
    const held = page.hold('mail_list', undefined, secondPage);
    try {
      await more.fire('click');
      await held.reached;
      await page.windowEvent('focus', {});
      await page.until(() => status(page).startsWith('Up to date with Gmail. Read at'), 'the fresh first page checked');
      const footer = status(page);
      assert.deepEqual(subjects(page), first);
      assert.equal(more.textContent, 'Reading from Gmail…');
      held.release();
      await page.idle();
      assert.deepEqual(subjects(page), [...first, next.subject]);
      assert.ok(more.hidden, 'the second page ended the list');
      assert.equal(status(page), footer, 'the fresh first page remains up to date');
    } finally {
      held.release();
    }
  });
});

test('checking a fresh place while its saved first page waits leaves that page free to draw', async () => {
  const idb = standInIndexedDB();
  const gap = { held: null as ReturnType<typeof idb.pause> | null };
  const open = idb.open;
  // Hold the first cache open after Primary is saved. Other cache opens,
  // including the fresh check's, still answer while the first draw waits.
  idb.open = (name, version) => {
    if (gap.held === null && kept(idb, 'place').some((record) => record.key === 'primary')) {
      gap.held = idb.pause();
      const request = open(name, version);
      idb.paused = null;
      return request;
    }
    return open(name, version);
  };
  await withMail(mailHash({ place: 'primary' }), { wide: true, idb }, async ({ page }) => {
    try {
      await page.until(() => gap.held !== null, 'Primary saved before the first draw');
      await gap.held!.reached;
      assert.deepEqual(subjects(page), []);
      const checked = page.hold('mail_changes');
      try {
        await page.windowEvent('focus', {});
        await checked.reached;
      } finally {
        checked.release();
      }
      await page.idle();
      const beforeDraw = { rows: subjects(page), footer: status(page) };
      gap.held!.release();
      await page.idle();
      assert.deepEqual(beforeDraw, { rows: [], footer: 'Reading from Gmail…' }, 'the saved page has yet to draw');
      assert.ok(subjects(page).includes('Your timber order is confirmed'));
      assert.ok(status(page).startsWith('Up to date with Gmail, at'));
    } finally {
      gap.held?.release();
    }
  });
});

test('the refresh when the window comes back is for the view on screen then: its answer, after another place was opened, draws nothing', async () => {
  await withMail(mailHash({ search: 'porch' }), { wide: true }, async ({ page }) => {
    await page.until(() => status(page).startsWith('Up to date with Gmail') && subjects(page).length > 0, 'the search');
    await page.idle();
    // The window comes back: the search, read again, is held.
    const held = page.hold('mail_list', undefined, (input) => input.search === 'porch');
    await page.windowEvent('focus', {});
    await held.reached;
    page.go(mailHash({ place: 'label:Label_billing' }));
    await page.until(() => q(page, '[data-mail-place-title]').textContent === 'Billing' && subjects(page).length === 2 && status(page).startsWith('Up to date'), 'Billing');
    const shown = subjects(page);
    held.release();
    await page.idle();
    assert.deepEqual(subjects(page), shown, 'the rows stay the label\'s');
  });
});

test('leaving a conversation and coming back to it is a new view: an answer to Show asked before writes nothing, and Show is free again', async () => {
  await withMail(mailHash({ place: 'primary' }, 'pt-work-stone'), { wide: true }, async ({ page, idb }) => {
    await page.until(() => page.document.querySelector('[data-mail-show]') !== null, 'a message not read whole');
    await page.idle();
    const late = page.hold('thread_get', undefined, (input) => input.open !== undefined);
    const asked = q(page, '[data-mail-show]').getAttribute('data-mail-show')!;
    await q(page, '[data-mail-show]').fire('click');
    await late.reached;
    page.go(mailHash({ place: 'primary' }));
    await page.until(() => q(page, '[data-mail-reading]').hidden, 'the conversation closed');
    page.go(mailHash({ place: 'primary' }, 'pt-work-stone'));
    await page.until(() => page.document.querySelector('[data-mail-show]') !== null && status(page).startsWith('Up to date'), 'the conversation again');
    // What this device keeps of the conversation: the message asked for is not read whole in it.
    const thread = `thread\u0000${account}\u0000pt-work-stone`;
    const wholeKept = () => ((idb.databases.get('diligent-mail')?.get(thread) as { data: { messages: { read: string }[] } } | undefined)?.data.messages ?? []).filter((one) => one.read === 'read').length;
    const before = wholeKept();
    late.release();
    await page.idle();
    // The message the old Show asked for is still not shown whole, nor kept whole.
    const show = q(page, `[data-mail-show="${asked}"]`);
    assert.equal(wholeKept(), before, 'nothing kept from it');
    assert.equal(show.textContent, 'Show');
    assert.notEqual((show as unknown as { disabled?: boolean }).disabled, true, 'Show is free');
  });
});

test('nothing read from Gmail a day ago is shown, from this device or from memory: a page on screen is drawn again without it', async () => {
  const realNow = Date.now;
  try {
    await withMail(mailHash({ place: 'primary' }), { wide: true }, async ({ page }) => {
      await page.until(() => status(page).startsWith('Up to date with Gmail') && subjects(page).length > 0, 'Primary');
      await page.idle();
      // A day and an hour on, with the window back and Gmail not yet answering.
      const held = page.hold('mail_changes');
      Date.now = () => realNow() + 25 * HOUR;
      await page.windowEvent('focus', {});
      await page.until(() => subjects(page).length === 0, 'the rows taken away');
      Date.now = realNow;
      held.release();
      await page.idle();
    });
  } finally {
    Date.now = realNow;
  }
});

test('on any screen a signed-in person sees, what this device kept longer than a day is taken away at once', async () => {
  const signin = (await person.call('whoami')).signin as string;
  const idb = standInIndexedDB();
  const record = (key: string, read_at: number): [string, unknown] => [`row\u0000${account}\u0000${key}`, { id: `row\u0000${account}\u0000${key}`, kind: 'row', account, key, read_at, used_at: 0, size: 0, data: { thread: key } }];
  idb.databases.set('diligent-mail', new Map([ownedBy(signin), record('old', Date.now() - 25 * HOUR), record('new', Date.now() - HOUR)]));
  await withMail('#/held', { wide: true, idb }, async ({ page }) => {
    await page.until(() => !idb.databases.get('diligent-mail')?.has(`row\u0000${account}\u0000old`), 'the old record gone');
    assert.ok(idb.databases.get('diligent-mail')!.has(`row\u0000${account}\u0000new`), 'the young one stays');
    await page.idle();
  });
});

test("the store is this sign-in's: another sign-in's is deleted before anything is shown, and signing out tells the other tabs", async () => {
  const signin = (await person.call('whoami')).signin as string;
  const idb = standInIndexedDB();
  const theirs = `place\u0000${account}\u0000primary`;
  idb.databases.set('diligent-mail', new Map([ownedBy('another-sign-in'), [theirs, { id: theirs, kind: 'place', account, key: 'primary', read_at: Date.now(), used_at: 0, size: 0, data: { order: ['pt-theirs'], next: null, mark: '1' } }]]));
  await withMail(mailHash({ place: 'primary' }), { wide: true, idb }, async ({ page, tabs }) => {
    await page.until(() => status(page).startsWith('Up to date with Gmail'), 'Primary');
    assert.deepEqual(idb.deleted.slice(0, 1), ['diligent-mail'], 'deleted first');
    assert.equal((idb.databases.get('diligent-mail')!.get(OWNER_ID) as { data: string }).data, signin);
    assert.equal(status(page).includes('From this device'), false);
    await page.idle();
    const proof = await browserProof();
    await q(page, 'form[data-operation="sign_out"]').fire('submit');
    await page.until(() => !q(page, '[data-view="start"]').hidden && !q(page, '[data-step="signin"]').hidden, 'the sign-in step shown');
    assert.deepEqual(tabs.told.at(-1), { kind: 'signed-out', confirmed: true, proof });
    await page.idle();
  });
  assert.equal((await person.call('sign_in', { password })).result, 'signed_in');
});

test('a delayed sign-out preserves the newer sign-in’s cache with no broadcasts and SMS off', async () => {
  for (const openMail of [false, true]) {
    const a = screen(install);
    const b = screen(install);
    assert.equal((await a.call('sign_in', { password })).result, 'signed_in');
    const { idb, locks } = replyTabs();
    const hash = openMail ? mailHash({ place: 'primary' }) : '#/settings';
    await withMail(hash, { wide: true, idb, locks, noBroadcast: true, on: { install, person: a } }, async ({ page }) => {
      await page.until(() => openMail ? status(page).startsWith('Up to date with Gmail') : q(page, '[data-nav="settings"]').getAttribute('aria-current') === 'page',
        'session A is on screen');
      await page.idle();
      if (openMail) assert.deepEqual(idb.databases.get('diligent-mail')?.get(OWNER_ID), ownedBy((await a.call('whoami')).signin as string)[1]);
      else assert.equal(page.requests.some(({ operation }) => operation === 'mail_list'), false);
      const held = page.hold('sign_out');
      const ending = q(page, 'form[data-operation="sign_out"]').fire('submit');
      await held.reached;
      try {
        assert.equal((await b.call('sign_in', { password })).result, 'signed_in');
        const owner = (await b.call('whoami')).signin as string;
        const key = 'place\u0000synthetic\u0000primary';
        const current = new Map([ownedBy(owner), [key, { id: key, data: { order: ['synthetic-row'] } }]]);
        idb.databases.set('diligent-mail', current);
        held.release();
        await ending;
        await page.idle();
        assert.equal(idb.databases.get('diligent-mail'), current);
        assert.deepEqual(current.get(OWNER_ID), ownedBy(owner)[1]);
        assert.deepEqual(current.get(key), { id: key, data: { order: ['synthetic-row'] } });
        assert.equal((await b.call('whoami')).result, 'you');
      } finally {
        held.release();
      }
    });
    await b.call('sign_out');
  }
});

test('a tab told that another signed out lets go of its mail at once and writes nothing more', async () => {
  const proof = await browserProof();
  await withMail(mailHash({ place: 'primary' }), { wide: true }, async ({ page, idb, tabs }) => {
    await page.until(() => status(page).startsWith('Up to date with Gmail') && subjects(page).length > 0, 'Primary');
    await page.idle();
    // A read of this tab is on its way when the other tab deletes the store and says so.
    const held = page.hold('mail_changes');
    await page.windowEvent('focus', {});
    await held.reached;
    try {
      idb.databases.delete('diligent-mail');
      // Drawn again, this tab finds no sign-in to keep mail for.
      page.rewrite('whoami', (answer) => ({ ...answer, signin: null }), { times: Infinity });
      tabs.say({ kind: 'signed-out', proof });
      assert.equal(subjects(page).length, 0, 'its rows taken off the screen at once');
    } finally {
      held.release();
    }
    await page.idle();
    assert.equal(idb.databases.has('diligent-mail'), false, 'no store made again by what this tab had on its way');
  });
});

for (const signedInAgain of [false, true]) {
  const nextView = signedInAgain ? 'current Goal after a new sign-in' : 'sign-in after confirmed sign-out';
  test(`a peer clears its Goal while checking authority, then shows the ${nextView}`, async () => {
    const title = signedInAgain ? 'A made-up goal after signing in' : 'A made-up goal before signing out';
    const created = await person.call('goal_create', { name: title });
    const { id } = created.goal as { id: string };
    try {
      await withMail(`#/projects/goal/${id}`, { wide: true }, async ({ page, tabs }) => {
        const projects = q(page, '[data-view="projects"]');
        const signIn = () => !q(page, '[data-view="start"]').hidden && !q(page, '[data-step="signin"]').hidden;
        await page.until(() => projects.textContent.includes(title), 'the Goal shown');
        await page.idle();
        const proof = await browserProof();
        assert.equal((await person.call('sign_out')).result, 'signed_out');
        if (signedInAgain) assert.equal((await person.call('sign_in', { password })).result, 'signed_in');
        const identity = page.hold('whoami');
        try {
          tabs.say({ kind: 'signed-out', confirmed: true, proof });
          assert.equal(projects.textContent.includes(title), false, 'the old Goal is cleared before the check answers');
          await identity.reached;
        } finally {
          identity.release();
        }
        await page.until(() => signedInAgain ? projects.textContent.includes(title) : signIn(), nextView);
        assert.equal(signIn(), !signedInAgain);
        assert.equal(projects.textContent.includes(title), signedInAgain);
        if (signedInAgain) {
          tabs.say({ kind: 'signed-out', confirmed: true, proof });
          assert.ok(projects.textContent.includes(title), 'a delayed notice for the former proof leaves the new Goal on screen');
        }
        assert.ok(!tabs.told.some((message) => (message as { confirmed?: boolean }).confirmed === true), 'a peer never repeats the notice');
      });
    } finally {
      if (!signedInAgain) assert.equal((await person.call('sign_in', { password })).result, 'signed_in');
    }
  });
}

test('a sign-out whose delete is blocked is not taken as done: the store is marked, and deleted before anything is read when it is next opened', async () => {
  const idb = standInIndexedDB();
  await withMail(mailHash({ place: 'primary' }), { wide: true, idb }, async ({ page }) => {
    await page.until(() => status(page).startsWith('Up to date with Gmail'), 'Primary');
    await page.idle();
    idb.deleting = 'blocked';
    await q(page, 'form[data-operation="sign_out"]').fire('submit');
    await page.until(() => idb.databases.get('diligent-mail')?.has('meta\u0000\u0000condemned') === true, 'the store marked');
    await page.idle();
  });
  assert.equal((await person.call('sign_in', { password })).result, 'signed_in');
  idb.deleting = null;
  await withMail(mailHash({ place: 'primary' }), { wide: true, idb }, async ({ page }) => {
    await page.until(() => idb.deleted.includes('diligent-mail'), 'deleted when next opened');
    assert.equal(status(page).startsWith('From this device'), false, 'nothing of it shown');
    await page.until(() => status(page).startsWith('Up to date with Gmail'), 'Primary from Gmail');
    await page.idle();
  });
});

test('the reading ahead, from the Brief, checks the mailboxes as Mail does: a mailbox now signed in as another address keeps none of the first', async () => {
  const signin = (await person.call('whoami')).signin as string;
  const idb = standInIndexedDB();
  const id = (kind: string, key: string) => `${kind}\u0000${account}\u0000${key}`;
  idb.databases.set(
    'diligent-mail',
    new Map([
      ownedBy(signin),
      [id('mark', 'address'), { id: id('mark', 'address'), kind: 'mark', account, key: 'address', read_at: Date.now(), used_at: 0, size: 0, data: 'someone-before@pretend.example' }],
      [id('row', 'pt-before'), { id: id('row', 'pt-before'), kind: 'row', account, key: 'pt-before', read_at: Date.now(), used_at: 0, size: 0, data: { thread: 'pt-before' } }],
    ]),
  );
  await withMail('#/', { wide: true, idb }, async ({ page }) => {
    await page.until(() => !idb.databases.get('diligent-mail')?.has(id('row', 'pt-before')), "the first address's mail gone");
    await page.until(() => (idb.databases.get('diligent-mail')?.get(id('mark', 'address')) as { data: string } | undefined)?.data !== 'someone-before@pretend.example', 'the address now');
    await page.idle();
  });
});

test("the open conversation looks after itself: the window coming back reads it again whatever the mailbox's change number says; changed, it is drawn anew, and gone, it is closed", async () => {
  await withMail(mailHash({ place: 'primary' }, 'pt-work-timber'), { wide: true }, async ({ page }) => {
    await page.until(() => page.document.querySelector('.mail-thread-subject') !== null && status(page).startsWith('Up to date'), 'the conversation');
    await page.idle();
    // Gmail's change number says nothing changed: the reading ahead, or another tab, moved it on already.
    const timber = (input: Record<string, any>) => input.thread === 'pt-work-timber' && input.open === undefined;
    const shipped = page.rewrite('thread_get', (answer) => ({ ...answer, subject: 'Your timber order has shipped', history_id: String(Number(answer.history_id) + 1) }), { when: timber, times: Infinity });
    await page.windowEvent('focus', {});
    await page.until(() => q(page, '.mail-thread-subject').textContent === 'Your timber order has shipped', 'read again');
    await page.idle();
    shipped.stop();
    // Gone from Gmail: closed, with a line saying so.
    const gone = page.rewrite('thread_get', () => ({ result: 'gone', description: 'That conversation is gone.' }), { when: timber, times: Infinity });
    await page.windowEvent('focus', {});
    await page.until(() => q(page, '[data-mail-reading-state]').textContent === 'This conversation is no longer in Gmail.', 'closed');
    assert.equal(q(page, '[data-mail-thread]').children.length, 0);
    await page.idle();
    const reads = () => page.requests.filter((one) => one.operation === 'thread_get' && timber(one.input as Record<string, unknown>)).length;
    const confirmed = reads();
    for (let refresh = 0; refresh < 3; refresh += 1) {
      await page.windowEvent('focus', {});
      await page.idle();
    }
    assert.equal(reads(), confirmed, 'later refreshes do not ask Gmail for the confirmed-gone conversation');
    assert.equal(q(page, '[data-mail-reading-state]').textContent, 'This conversation is no longer in Gmail.');
    gone.stop();
  });
});

test('disconnecting a mailbox takes its mail off this device, this page and the screen at once, and tells the other tabs; Mail lists the mailboxes again', async () => {
  await withMail(mailHash({ place: 'primary' }), { wide: true }, async ({ page, idb, tabs }) => {
    await page.until(() => status(page).startsWith('Up to date with Gmail'), 'Primary');
    await page.idle();
    const ofIt = () => [...(idb.databases.get('diligent-mail')?.values() ?? [])].filter((record) => (record as { account: string }).account === account);
    assert.ok(ofIt().length > 0);
    page.go('#/accounts');
    await page.until(() => page.document.querySelectorAll('button').some((button) => button.textContent === 'Disconnect'), 'Disconnect');
    await page.document.querySelectorAll('button').find((button) => button.textContent === 'Disconnect')!.fire('click');
    await page.until(() => tabs.told.some((one) => (one as { kind: string }).kind === 'disconnected'), 'the other tabs told');
    assert.deepEqual(tabs.told.find((one) => (one as { kind: string }).kind === 'disconnected'), { kind: 'disconnected', account });
    await page.until(() => ofIt().length === 0, 'its mail gone from this device');
    page.go(mailHash({ place: 'primary' }));
    await page.until(() => q(page, '[data-mail-state]').textContent.includes('No mailbox is connected'), 'listed again');
    assert.equal(subjects(page).length, 0);
    await page.idle();
  });
  // Connected again, for the tests after this one.
  await connect(install, person, { label: 'Work', ...pretendSetup('mail-page-again') }, PRETEND_ACCOUNTS.work);
});


// ----- Fix round two.

test('choosing another mailbox takes the one before off the screen, its rows and its open conversation, before anything of the next one shows', async () => {
  await connect(install, person, { label: 'Home', ...pretendSetup(madeUp('secret')) }, PRETEND_ACCOUNTS.home);
  const home = ((await person.call('account_list')).accounts as { id: string; address: string }[]).find((one) => one.address === 'robin.ashdown@mailbox.example')!.id;
  try {
    await withMail(mailHash({ place: 'primary' }, 'pt-work-timber'), { wide: true }, async ({ page, idb }) => {
      await page.until(() => page.document.querySelector('.mail-thread-subject') !== null && subjects(page).length > 0 && status(page).startsWith('Up to date'), 'Work with its conversation');
      await page.idle();
      // The next mailbox's first read of this device is held.
      const paused = idb.pause();
      page.go(`#/mail?${new URLSearchParams({ account: home, place: 'primary' })}`);
      await paused.reached;
      await page.until(() => q(page, `[data-mail-box] option[value="${home}"]`).getAttribute('selected') !== null, 'Home chosen');
      assert.deepEqual(subjects(page), [], "none of Work's rows");
      assert.equal(q(page, '[data-mail-thread]').children.length, 0, "Work's conversation gone");
      paused.release();
      await page.until(() => status(page).startsWith('Up to date with Gmail'), 'Home');
      await page.idle();
    });
  } finally {
    assert.equal((await person.call('account_disconnect', { account: home, request_id: crypto.randomUUID() })).result, 'disconnected');
  }
});

test('one mounted workspace keeps exact Work and Home originals, lists and the Home reply distinct', async (t) => {
  const host = await startInstall({ pretendGoogle: true });
  t.after(() => host.close());
  const servedFiles = ['index.html', 'app.js', 'mail.js', 'mail-write.js', 'mail-send.js'];
  for (const file of servedFiles) {
    const served = await host.fetch(`/${file === 'index.html' ? '' : file}`);
    assert.equal(served.status, 200);
    assert.deepEqual(Buffer.from(await served.arrayBuffer()), await readFile(path.join(publicFolder, file)), file);
  }
  const owner = screen(host);
  const password = madeUp('joined-mailbox-password');
  assert.equal((await owner.call('password_set', { code: host.setupCode, password })).result, 'set');
  await connect(host, owner, { label: 'Work', ...pretendSetup(madeUp('secret')) }, PRETEND_ACCOUNTS.work);
  await connect(host, owner, { label: 'Home', ...pretendSetup(madeUp('secret')) }, PRETEND_ACCOUNTS.home);
  assert.equal((await host.fetch('/__test/seed-reply-originals?sample=joined', { method: 'POST' })).status, 204);
  const accounts = (await owner.call('account_list')).accounts as { id: string; label: string; address: string }[];
  assert.deepEqual(accounts.map(({ label, address }) => [label, address]).sort(), [
    ['Home', 'robin.ashdown@mailbox.example'], ['Work', 'office@harbour-joinery.example'],
  ]);
  const work = {
    account: accounts.find(({ label }) => label === 'Work')!.id,
    thread: 'pt-work-joined', id: 'p-work-joined-original', from: 'Cedar Workshop <workshop@example.test>',
    subject: 'Workshop delivery', text: 'The fictional cedar order arrives Tuesday.',
    rows: ['pt-work-fence', 'pt-work-joined', 'pt-work-stone', 'pt-work-timber', 'tpm-work-0004', 'tpw-old-0001'],
    address: 'https://mail.google.com/mail/?authuser=office%40harbour-joinery.example#all/p-work-joined-original',
  };
  const home = {
    account: accounts.find(({ label }) => label === 'Home')!.id,
    thread: 'pt-home-joined', id: 'p-home-joined-original', from: 'Orchard Club <orchard@example.test>',
    subject: 'Orchard volunteer shift', text: 'The fictional orchard shift starts Saturday.',
    rows: ['pt-home-gala', 'pt-home-joined', 'tpm-home-0003'],
    address: 'https://mail.google.com/mail/?authuser=robin.ashdown%40mailbox.example#all/p-home-joined-original',
  };
  assert.notEqual(work.account, home.account);
  const settings = await owner.call('settings_get');
  assert.equal(settings.result, 'settings');
  assert.equal((settings.settings as { handover_level: string }).handover_level, 'full');
  const workLink = await linkReply(host, owner, work.account, work.thread, work);
  const homeLink = await linkReply(host, owner, home.account, home.thread, home);
  const mount = { on: { install: host, person: owner }, wide: true };
  const cli = commandLine(host);
  assert.equal((await cli.call('sign_in', { password })).result, 'signed_in');
  const trace = async (): Promise<{ path: string; format: string | null }[]> => {
    const response = await host.fetch('/__test/joined-mailbox-reads');
    assert.equal(response.status, 200);
    return response.json();
  };
  const prepare = await owner.call('agent_create', { name: 'joined-prepare', level: 'prepare' });
  assert.equal(prepare.result, 'created');
  const agent = await agentConnection(host, String(prepare.token));
  try {
    for (const [original, link] of [[work, workLink], [home, homeLink]] as const) {
      const source = { message: link.selected.source };
      const selected = { account: original.account, thread: original.thread, open: original.id, formatted: true };
      await withMail(link.hash, mount, async ({ page }) => {
        const selector = `[data-message-source="${link.selected.link}"]`;
        await page.until(() => page.document.querySelector(`${selector} button`) !== null, 'the exact Brief Source action');
        assert.equal(page.requests.some(({ operation }) => operation === 'source_open'), false);
        await q(page, `${selector} button`).fire('click');
        await page.until(() => page.document.querySelector(`${selector} a`) !== null, 'the checked original link');
        const rendered = q(page, `${selector} a`);
        t.diagnostic(JSON.stringify({ caller: 'mounted Brief', matter: link.selected.matter, link: link.selected.link, source, address: rendered.getAttribute('href') }));
        assert.equal(rendered.textContent, 'Open in Gmail');
        assert.equal(rendered.getAttribute('href'), original.address);
        assert.deepEqual(page.requests.filter(({ operation }) => operation === 'source_open').map(({ input }) => input), [source]);
      });
      for (const [caller, way] of [['owner CLI', cli], ['Prepare MCP', agent]] as const) {
        const opened = await way.call('source_open', source);
        const answer = await way.call('thread_get', selected);
        const found = (answer.messages as { id: string; from: string; subject: string; text?: string; read: string }[] | undefined)
          ?.map(({ id, from, subject, text, read }) => ({ id, from, subject, text, read }));
        t.diagnostic(JSON.stringify({ caller, source, opened, selected, result: answer.result, thread: answer.thread, found }));
        assert.deepEqual([opened.result, opened.address], ['open_this', original.address]);
        assert.deepEqual([answer.result, answer.thread], ['thread', original.thread]);
        assert.deepEqual(found, [{ id: original.id, from: original.from, subject: original.subject, text: original.text, read: 'read' }]);
        if (way === agent) assert.ok(!('html' in (answer.messages as object[])[0]!));
      }
    }

    const read = await owner.call('agent_create', { name: 'joined-read', level: 'read' });
    assert.equal(read.result, 'created');
    const glancer = await agentConnection(host, String(read.token));
    try {
      // Close the source pages before measuring provider calls. Their Mail
      // prefetch can otherwise add unrelated reads to the same trace.
      for (const [current, other] of [[work, home], [home, work]] as const) {
        const input = { account: current.account, thread: other.thread, open: other.id };
        for (const [caller, way, expected] of [['owner CLI', cli, 'gone'], ['Prepare MCP', agent, 'gone'], ['Read MCP', glancer, 'not_allowed']] as const) {
          const before = (await trace()).length;
          const answer = await way.call('thread_get', input);
          const calls = (await trace()).slice(before);
          t.diagnostic(JSON.stringify({ caller, input, answer, providerReads: calls }));
          assert.equal(answer.result, expected);
          assert.equal(answer.messages, undefined);
          assert.deepEqual(calls, expected === 'gone' ? [{ path: `/gmail/v1/users/me/threads/${input.thread}`, format: 'metadata' }] : []);
        }
      }
      await withMail(mailHash({ account: work.account, place: 'primary' }, work.thread), mount, async ({ page, idb }) => {
        const list = () => page.document.querySelectorAll('.mail-row').map((row) => row.getAttribute('data-mail-row')).sort();
        const selected = () => q(page, '[data-mail-box] option[selected]').getAttribute('value');
        const threadPane = q(page, '[data-mail-thread]');
        const ready = () => page.until(() => status(page).startsWith('Up to date with Gmail'), 'the selected mailbox Primary list');
        const opened = async (original: typeof work) => {
          const message = `[data-message="${original.id}"]`;
          await page.until(() => page.document.querySelector(`${message} .mail-text`) !== null, 'the exact Mail original');
          await page.idle();
          assert.equal(q(page, '.mail-thread-subject').textContent, original.subject);
          assert.equal(q(page, `${message} .mail-text`).textContent, original.text);
        };
        const denied = async (current: typeof work, other: typeof work) => {
          assert.equal(selected(), current.account);
          const input = { account: current.account, thread: other.thread, open: other.id };
          assert.equal((await agent.call('thread_get', input)).result, 'gone');
          assert.equal(selected(), current.account);
          assert.equal(q(page, '.mail-thread-subject').textContent, current.subject);
          assert.deepEqual(list(), current.rows);
        };
        const switchTo = async (from: typeof work, to: typeof work) => {
          const paused = idb.pause();
          let cacheRead = false;
          void paused.reached.then(() => { cacheRead = true; });
          try {
            const select = q(page, '[data-mail-box]');
            select.value = to.account;
            await select.fire('change');
            await page.until(() => selected() === to.account && cacheRead, 'the new mailbox is selected with its cache read held');
            assert.deepEqual(list(), []);
            assert.equal(threadPane.children.length, 0);
          } finally { paused.release(); }
          await ready();
          await page.idle();
          t.diagnostic(JSON.stringify({ from: from.account, to: to.account, rows: list(), openThreadChildren: threadPane.children.length }));
          assert.deepEqual(list(), to.rows);
          assert.equal(threadPane.children.length, 0);
        };
        await ready();
        await opened(work);
        await denied(work, home);
        await switchTo(work, home);
        page.go(q(page, `.mail-row-link[data-mail-row-thread="${home.thread}"]`).getAttribute('href')!);
        await opened(home);
        await denied(home, work);
        await switchTo(home, work);
      });
    } finally { await glancer.close(); }
  } finally { await agent.close(); }

  const counts = async () => ({
    creates: await (await host.fetch('/__test/gmail-create-count')).json(),
    sends: await (await host.fetch('/__test/gmail-send-count')).json(),
  });
  assert.deepEqual(await counts(), { creates: 0, sends: 0 });
  const words = 'I can help with the fictional Saturday shift.';
  await withMail(homeLink.hash, { ...mount, ...replyTabs() }, async ({ page }) => {
    const clock = composeClock();
    try {
      let saved: Record<string, unknown> | undefined;
      let sent: Record<string, unknown> | undefined;
      page.rewrite('draft_save', (answer) => { saved = answer; return answer; });
      page.rewrite('mail_send', (answer) => { sent = answer; return answer; });
      await page.until(() => page.document.querySelector(homeLink.replySelector) !== null, 'the Home Brief Reply');
      await q(page, homeLink.replySelector).fire('click');
      await page.until(() => page.document.querySelector('[data-mail-write-inline] textarea') !== null, 'the Home reply editor');
      await composeEdit(page, 'text', words);
      clock.fire(3000);
      await page.until(() => composeStatus(page) === 'Saved', 'the Home reply draft is saved');
      const save = page.requests.find(({ operation }) => operation === 'draft_save')!.input as Record<string, unknown>;
      t.diagnostic(JSON.stringify({ save, saved }));
      assert.deepEqual([save.account, save.thread, save.message, save.to, save.text], [home.account, home.thread, home.id, 'orchard@example.test', words]);
      assert.ok(saved);
      assert.deepEqual([saved.result, saved.thread, saved.reply_origin], ['saved', home.thread, { account: home.account, parent: home.id }]);
      const draftInput = { account: home.account, draft: saved.draft, thread: home.thread, parent: home.id, reply_attempt: save.request_id };
      const draft = await owner.call('draft_get', draftInput);
      t.diagnostic(JSON.stringify({ draftInput, result: draft.result, draft: draft.draft, version: draft.version, thread: draft.thread, text: draft.text }));
      assert.deepEqual([draft.result, draft.draft, draft.version, draft.thread, draft.text], ['draft', saved.draft, saved.version, home.thread, words]);
      assert.deepEqual(await counts(), { creates: 1, sends: 0 });
      await composeSend(page).fire('click');
      await expireUndo(page, clock);
      const sends = page.requests.filter(({ operation }) => operation === 'mail_send');
      assert.equal(sends.length, 1);
      const send = sends[0]!.input as Record<string, unknown>;
      assert.deepEqual([send.account, send.draft, send.version, send.reply_attempt], [home.account, saved.draft, saved.version, save.request_id]);
      assert.ok(sent);
      assert.deepEqual([sent.result, sent.draft, sent.thread], ['sent', saved.draft, home.thread]);
      assert.equal(typeof sent.message, 'string');
      const receipt = await owner.call('send_status', { account: home.account, draft: saved.draft });
      const otherReceipt = await owner.call('send_status', { account: work.account, draft: saved.draft });
      const reply = await owner.call('reply_context', homeLink.selected);
      const replay = await owner.call('mail_send', send);
      const providerCounts = await counts();
      t.diagnostic(JSON.stringify({ send, sent, receipt, otherReceipt, reply, replay, providerCounts }));
      assert.deepEqual([receipt.result, receipt.draft, receipt.thread, receipt.message], ['sent', saved.draft, home.thread, sent.message]);
      assert.equal(otherReceipt.result, 'no_send');
      assert.deepEqual([reply.result, reply.account, reply.thread, reply.parent, reply.reply_sent, reply.reply_receipt],
        ['mail_parent', home.account, home.thread, home.id, true, send.request_id]);
      assert.equal((await owner.call('reply_context', workLink.selected)).reply_sent, undefined);
      assert.deepEqual([replay.result, replay.draft, replay.thread, replay.message], ['sent', saved.draft, home.thread, sent.message]);
      assert.deepEqual(providerCounts, { creates: 1, sends: 1 });
    } finally { clock.restore(); }
  });
});

test('mail read a day ago is not put on screen or handed to the frame, and a conversation closed drops what it held for its frame', async () => {
  const realNow = Date.now;
  try {
    await withMail(mailHash({ place: 'primary' }, 'pt-work-timber'), { wide: true }, async ({ page }) => {
      await page.until(() => page.document.querySelector('iframe.mail-frame') !== null, 'the frame');
      await page.idle();
      const frame = q(page, 'iframe.mail-frame');
      const nonce = frame.getAttribute('src')!.split('#')[1]!;
      const posted: unknown[] = [];
      const window_ = { postMessage: (message: unknown) => posted.push(message) };
      (frame as unknown as { contentWindow: unknown }).contentWindow = window_;
      // A day and an hour on: the frame's ready is not answered, and the tap draws nothing.
      Date.now = () => realNow() + 25 * HOUR;
      await page.windowEvent('message', { source: window_, data: { from: 'diligent-mail-frame', nonce, kind: 'ready' } });
      assert.deepEqual(posted, [], 'nothing handed to the frame');
      await q(page, '[data-mail-pictures-on]').fire('click');
      assert.equal(page.document.querySelector('iframe.mail-frame'), null, 'not drawn again');
      assert.equal(q(page, '[data-mail-thread]').children.length, 0);
      Date.now = realNow;
      await page.idle();
    });
    await withMail(mailHash({ place: 'primary' }, 'pt-work-timber'), { wide: true }, async ({ page }) => {
      await page.until(() => page.document.querySelector('iframe.mail-frame') !== null, 'the frame');
      await page.idle();
      const frame = q(page, 'iframe.mail-frame');
      const nonce = frame.getAttribute('src')!.split('#')[1]!;
      const posted: unknown[] = [];
      const window_ = { postMessage: (message: unknown) => posted.push(message) };
      (frame as unknown as { contentWindow: unknown }).contentWindow = window_;
      // The conversation closed: a ready from its frame afterwards gets nothing.
      page.go(mailHash({ place: 'primary' }));
      await page.until(() => q(page, '[data-mail-reading]').hidden && status(page).startsWith('Up to date'), 'the list alone');
      await page.windowEvent('message', { source: window_, data: { from: 'diligent-mail-frame', nonce, kind: 'ready' } });
      assert.deepEqual(posted, [], 'nothing of it held');
      await page.idle();
    });
  } finally {
    Date.now = realNow;
  }
});

test('a list of the mailboxes asked for before a disconnect was heard is let go, and asked for again', async () => {
  try {
    await withMail('#/held', { wide: true }, async ({ page, tabs }) => {
      await page.idle();
      const held = page.hold('account_list');
      page.go(mailHash({ place: 'primary' }));
      await held.reached;
      // The mailbox is disconnected, and this tab hears of it, while the list is on its way.
      assert.equal((await person.call('account_disconnect', { account, request_id: crypto.randomUUID() })).result, 'disconnected');
      tabs.say({ kind: 'disconnected', account });
      held.release();
      await page.until(() => q(page, '[data-mail-state]').textContent.includes('No mailbox is connected'), 'listed again, without it');
      assert.equal(subjects(page).length, 0);
      await page.idle();
    });
  } finally {
    await connect(install, person, { label: 'Work', ...pretendSetup('mail-page-again-2') }, PRETEND_ACCOUNTS.work);
  }
});

test('a claim of the store that finishes after a sign-out was heard does not keep the store: it is deleted', async () => {
  const idb = standInIndexedDB();
  const paused = idb.pause();
  const proof = await browserProof();
  await withMail('#/held', { wide: true, idb }, async ({ page, tabs }) => {
    await paused.reached;
    // Another tab signs out while this one's claim is under way.
    page.rewrite('whoami', (answer) => ({ ...answer, signin: null }), { times: Infinity });
    tabs.say({ kind: 'signed-out', proof });
    paused.release();
    await page.until(() => idb.deleted.includes('diligent-mail'), 'the store it claimed deleted');
    await page.idle();
    assert.equal(idb.databases.has('diligent-mail'), false);
  });
});

test('mail is kept on this device only: nothing the screen sends back to the install holds a word of it', async () => {
  await withMail(mailHash({ place: 'primary' }, 'pt-work-timber'), { wide: true }, async ({ page }) => {
    await page.until(() => page.document.querySelector('iframe.mail-frame') !== null && status(page).startsWith('Up to date'), 'the conversation');
    await q(page, '[data-mail-pictures-on]').fire('click');
    page.go(mailHash({ place: 'label:Label_billing' }));
    await page.until(() => q(page, '[data-mail-place-title]').textContent === 'Billing' && subjects(page).length === 2, 'Billing');
    await page.idle();
    const sent = JSON.stringify(page.requests.map((one) => one.input));
    for (const words of ['Your timber order is confirmed', 'Timber order confirmed', 'porch steps', 'Invoice 318', 'PGh0bWw', 'Timber Yard']) {
      assert.equal(sent.includes(words), false, `the screen sent "${words}" back`);
    }
    assert.ok(page.requests.some((one) => one.operation === 'thread_get'), 'the conversation was read');
  });
});

test('compose keeps typing on the device, retries a busy save, closes with an update and confirms permanent discard', async () => {
  await withMail(mailHash({ place: 'primary' }), { wide: true }, async ({ page, idb }) => {
    await page.until(() => status(page).startsWith('Up to date'), 'Mail is ready');
    await q(page, '[data-mail-write-compose]').fire('click');
    await page.until(() => page.document.querySelector('[data-mail-write-dock] textarea') !== null, 'the docked compose panel');
    const edit = async (name: string, value: string) => {
      const field = q(page, `[data-mail-write-editor] [name="${name}"]`);
      field.value = value;
      await field.fire('input');
    };
    page.rewrite('draft_save', () => ({ result: 'draft_busy' }), { unsent: true });
    await edit('to', 'robin@example.test');
    await edit('subject', 'A blue hinge');
    await edit('text', '<strong>This is literal text.</strong>');
    await page.until(() => /This is literal text/.test(JSON.stringify(kept(idb, 'draft'))), 'locally kept typing');
    assert.equal(page.requests.some((one) => one.operation === 'draft_save'), false, 'three seconds of typing quiet first');
    const send = q(page, '.mail-write-wide-send') as PageNode & { disabled: boolean };
    assert.equal(send.disabled, false);
    await page.until(() => q(page, '[data-mail-write-status]').textContent === 'Saved', 'the retried save');
    const saves = page.requests.filter((one) => one.operation === 'draft_save');
    assert.equal(saves.length, 2);
    assert.deepEqual(saves[1]?.input, saves[0]?.input);
    assert.equal(send.disabled, false);
    await send.fire('click');
    assert.match(q(page, '[data-mail-send-wait]').textContent, /Sending…/);
    await q(page, '[data-mail-send-undo]').fire('click');
    assert.equal(q(page, '[data-mail-write-editor] [name="subject"]').value, 'A blue hinge');
    await edit('text', 'Updated at close.');
    await q(page, '[data-mail-write-editor] [aria-label="Close"]').fire('click');
    await page.until(() => page.document.querySelector('[data-mail-write-editor]') === null, 'close saves and dismisses');
    const rowIn = (place: 'drafts' | 'all') => page.document.querySelectorAll('.mail-row-link').find((link) =>
      link.textContent.includes('A blue hinge') && link.getAttribute('href')?.endsWith(`&place=${place}`));
    page.go(mailHash({ place: 'drafts' }));
    await page.until(() => rowIn('drafts') !== undefined, 'the Drafts row');
    page.go(mailHash({ place: 'all' }));
    await page.until(() => rowIn('all') !== undefined && status(page).startsWith('Up to date'), 'the shared conversation row from All Mail');
    page.go(mailHash({ place: 'drafts' }));
    await page.until(() => rowIn('drafts') !== undefined, 'the cached Drafts row');
    const row = rowIn('drafts')!;
    assert.doesNotMatch(row.getAttribute('aria-label') ?? '', /read only/);
    await row.fire('click');
    await page.until(() => page.document.querySelector('[data-mail-write-editor] textarea') !== null, 'the draft reopened');
    assert.equal(q(page, '[data-mail-write-editor] textarea').value, 'Updated at close.');
    assert.equal(q(page, '[data-mail-write-status]').textContent, 'Saved');
    assert.ok(q(page, '[data-mail-write-editor] .mail-write-wide-send'));
    await q(page, '[data-mail-write-discard]').fire('click');
    assert.match(q(page, 'dialog[open]').textContent, /delete this unsent draft for good/);
    assert.equal(page.requests.some((one) => one.operation === 'draft_discard'), false);
    await q(page, '[data-mail-write-confirm-discard]').fire('click');
    await page.until(() => page.document.querySelector('[data-mail-write-editor]') === null && !subjects(page).includes('A blue hinge'), 'confirmation discards the draft');
    assert.equal(page.requests.some((one) => one.operation === 'mail_send'), false);
  });
});

test('native Gmail draft bodies open read only with a copy action and no send or save', async () => {
  await connect(install, person, { label: 'Native drafts', ...pretendSetup(madeUp('native-drafts')) }, PRETEND_ACCOUNTS.drafts);
  const native = ((await person.call('account_list')).accounts as { id: string; label: string }[]).find(({ label }) => label === 'Native drafts')!.id;
  await withMail(mailHash({ account: native, place: 'drafts' }), { wide: true }, async ({ page }) => {
    for (const shape of NATIVE_DRAFT_SHAPES) {
      const row = () => page.document.querySelectorAll('.mail-row-link').find((link) => link.textContent.includes(`Native draft ${shape}`));
      await page.until(() => row() !== undefined, `Drafts shows ${shape}`);
      const from = page.requests.length;
      await row()!.fire('click');
      await page.until(() => page.document.querySelector('[data-mail-write-editor] textarea') !== null, `the ${shape} drawer opens`);
      assert.equal(q(page, '[data-mail-write-status]').textContent, 'Read-only', shape);
      assert.match(q(page, '[data-mail-write-editor] .mail-write-controls').textContent, /Make a Diligent draft from this/, shape);
      assert.equal(page.document.querySelector('[data-mail-write-editor] .mail-write-wide-send'), null, shape);
      assert.equal(page.document.querySelector('[data-mail-write-editor] .mail-write-phone-send'), null, shape);
      const field = q(page, '[data-mail-write-editor] textarea');
      assert.notEqual(field.getAttribute('readonly') ?? field.getAttribute('readOnly'), null, shape);
      field.value = 'An attempted edit';
      await field.fire('input');
      await q(page, '[data-mail-write-editor] [aria-label="Close"]').fire('click');
      await page.until(() => page.document.querySelector('[data-mail-write-editor]') === null, `the ${shape} drawer closes`);
      assert.equal(page.requests.slice(from).some(({ operation }) => operation === 'draft_save' || operation === 'mail_send'), false, shape);
    }
  });
});

test('an untouched ordinary Reply stays clean through idle and Close, then an edit saves the exact reply', async (t) => {
  const { thread, parent, hash, replySelector } = await linkedTimberReply();
  const { idb, locks, held } = replyTabs();
  let savedId: string | undefined;
  t.after(async () => {
    if (savedId === undefined) return;
    const discarded = await person.call('draft_discard', { account, draft: savedId, request_id: crypto.randomUUID() });
    assert.equal(discarded.result, 'discarded');
  });
  await withMail(hash, { wide: false, idb, locks }, async ({ page }) => {
    const clock = composeClock();
    try {
      const inline = '[data-mail-write-inline] textarea';
      const opened = () => page.document.querySelector(inline) !== null;
      const writes = () => page.requests.filter(({ operation }) => ['draft_save', 'draft_discard', 'mail_send'].includes(operation));
      const close = () => q(page, '[data-mail-write-inline] [aria-label="Close"]').fire('click');
      page.rewrite('draft_save', (answer) => {
        if (answer.result === 'saved') savedId = String(answer.draft);
        return answer;
      });
      await page.until(() => page.document.querySelector(replySelector) !== null, 'Brief reply action');
      await q(page, replySelector).fire('click');
      await page.until(opened, 'exact Brief reply opens');
      const quote = q(page, inline).value;
      assert.match(quote, /wrote:/);
      await close();
      await page.until(() => !opened(), 'untouched Brief reply closes');
      await page.until(() => held.size === 0, 'the Brief reply releases the exact parent');
      const ordinary = () => q(page, '[data-mail-write-reply="reply"]').fire('click');
      await ordinary();
      await page.until(opened, 'ordinary Reply opens');
      assert.equal(q(page, inline).value, quote);
      assert.equal(clock.count(3000), 0, 'ordinary Reply does not schedule a save of generated fields');
      await page.idle();
      assert.equal(writes().length, 0, 'ordinary Reply does not save generated fields');
      await close();
      await page.until(() => !opened(), 'untouched ordinary Reply closes');
      await page.until(() => held.size === 0, 'ordinary Reply releases the exact parent');
      assert.equal(writes().length, 0);
      await ordinary();
      await page.until(opened, 'ordinary Reply opens again');
      await composeEdit(page, 'text', `Please hold the order.${quote}`);
      clock.fire(3000);
      await page.until(() => composeStatus(page) === 'Saved', 'the edit saves');
      const [save] = writes();
      assert.equal(writes().length, 1);
      const input = save?.input as Record<string, unknown>;
      assert.deepEqual([input.account, input.thread, input.message], [account, thread, parent.id]);
      assert.match(String(input.text), /^Please hold the order\./);
    } finally { clock.restore(); }
  });
});

test('Reply all puts the signature above a plain quote and uses Reply-To; the editor reports a save refusal', async () => {
  await withMail(mailHash({ place: 'primary' }, 'pt-work-timber'), { wide: true }, async ({ page }) => {
    await page.until(() => page.document.querySelector('[data-mail-write-reply="reply_all"]') !== null, 'conversation actions');
    page.rewrite('settings_get', (answer) => ({ ...answer, settings: { ...answer.settings, mail_signature: 'Robin' } }));
    page.rewrite('thread_get', (answer) => ({ ...answer, messages: answer.messages.map((message: Record<string, unknown>) => ({
      ...message, reply_to: '"Birch, Kim" <kim@example.test>', to: 'tess@example.test', cc: 'sage@example.test',
      text: 'See you on Tuesday.\nBring the plan.', read: 'read',
    })) }), { when: (input) => typeof input.open === 'string' });
    page.rewrite('draft_save', () => ({ result: 'too_long' }), { unsent: true });
    await q(page, '[data-mail-write-reply="reply_all"]').fire('click');
    await page.until(() => page.document.querySelector('[data-mail-write-inline] textarea') !== null, 'inline reply');
    assert.equal(q(page, '[data-mail-write-inline] [name="to"]').value, 'kim@example.test, tess@example.test');
    assert.equal(q(page, '[data-mail-write-inline] [name="cc"]').value, 'sage@example.test');
    assert.match(q(page, '[data-mail-write-inline] textarea').value, /Robin\n\n.*wrote:\n> See you on Tuesday\.\n> Bring the plan\./s);
    await page.until(() => q(page, '[data-mail-write-status]').textContent.startsWith('Not saved'), 'named refusal');
    const save = page.requests.find((one) => one.operation === 'draft_save')!.input as Record<string, unknown>;
    assert.equal(save.kind, 'reply_all');
    assert.equal(save.thread, 'pt-work-timber');
    assert.equal(typeof save.message, 'string');
    assert.equal(Object.hasOwn(save, 'bcc'), false);
    assert.equal(page.requests.some((one) => one.operation === 'mail_send'), false);
  });
});

test('a prepared reply displays literal words and only makes a Gmail draft after the owner saves', async () => {
  const thread = 'pt-work-timber';
  const checked = await person.call('thread_get', { account, thread });
  const message = (checked.messages as { id: string }[])[0]!.id;
  const words = 'Thanks for the update.\n<b>Keep these marks as text.</b>';
  const prepared = await person.call('action_prepare', { account, thread, message, kind: 'reply', words });
  assert.equal(prepared.result, 'prepared');
  const sends = await gmailSendCount();
  const clocks = composeClock();
  try {
    await withMail(mailHash({ place: 'primary' }, thread), { wide: true }, async ({ page }) => {
      await page.until(() => page.document.querySelector('[data-mail-prepared-edit]') !== null, 'prepared reply');
      assert.match(q(page, '[data-mail-prepared-card]').textContent, /<b>Keep these marks as text\.<\/b>/);
      assert.equal(page.document.querySelector('[data-mail-prepared-card] b'), null);
      const edit = q(page, '[data-mail-prepared-edit]');
      await edit.fire('click');
      await page.until(() => page.document.querySelector('[data-mail-write-inline] textarea') !== null, 'prepared reply editor');
      const text = q(page, '[data-mail-write-inline] textarea');
      assert.equal(page.document.activeElement, text);
      assert.ok(text.value.startsWith(words + '\n\n'));
      assert.match(text.value, /wrote:\n>/);
      assert.equal(clocks.count(3000), 0);
      assert.equal(page.requests.some((one) => one.operation === 'draft_save'), false);
      page.rewrite('draft_save', () => ({ result: 'prepared_preflight_failed', reason: 'rate_limited' }), { unsent: true });
      await q(page, '[data-mail-write-save-prepared]').fire('click');
      await page.until(() => composeStatus(page) === 'Not saved · Gmail is limiting requests. Try again later.', 'preflight reason');
      assert.ok(page.document.querySelector('[data-mail-prepared-card]'));
      await q(page, '[data-mail-write-save-prepared]').fire('click');
      await page.until(() => composeStatus(page) === 'Saved' && !page.document.querySelector('[data-mail-prepared-card]'), 'proposal erased after save');
      const calls = page.requests.filter((one) => one.operation === 'draft_save');
      assert.equal(calls.length, 2);
      assert.ok(calls.every((call) => (call.input as Record<string, unknown>).prepared === prepared.action));
      assert.equal(clocks.count(10_000), 0);
      assert.equal(page.requests.some((one) => one.operation === 'mail_send'), false);
    });
  } finally { clocks.restore(); }
  assert.equal(await gmailSendCount(), sends);
});

test('prepared reply edits stay on the device through idle, Close and leaving Mail until Save draft', async () => {
  const thread = 'pt-work-timber';
  const read = await person.call('thread_get', { account, thread });
  const message = (read.messages as { id: string }[])[0]!.id;
  const prepared = await person.call('action_prepare', { account, thread, message, kind: 'reply', words: 'Thanks for the update.' });
  assert.equal(prepared.result, 'prepared');
  const draftIds = async () => {
    const list = await person.call('mail_list', { account, place: 'drafts' });
    return (list.rows as { draft?: string }[]).flatMap((row) => row.draft === undefined ? [] : [row.draft]);
  };
  const before = await draftIds();
  const sends = await gmailSendCount();
  const hash = mailHash({ place: 'primary' }, thread);
  const edited = 'Thanks. I will review the plans tomorrow.';
  await withMail(hash, { wide: true }, async ({ page }) => {
    const edit = async () => {
      await page.until(() => page.document.querySelector('[data-mail-prepared-edit]') !== null, 'prepared reply');
      await q(page, '[data-mail-prepared-edit]').fire('click');
      await page.until(() => page.document.querySelector('[data-mail-write-inline] textarea') !== null, 'prepared reply editor');
    };
    const saves = () => page.requests.filter(({ operation }) => operation === 'draft_save');

    await edit();
    await composeEdit(page, 'text', edited);
    await new Promise((resolve) => setTimeout(resolve, 3100));
    await page.idle();
    assert.equal(saves().length, 0, 'idle typing made no save request');
    assert.equal(composeStatus(page), 'Not saved to Gmail');

    const beforeClose = edited + '\nI will bring the samples.';
    await composeEdit(page, 'text', beforeClose);
    await q(page, '[data-mail-write-inline] [aria-label="Close"]').fire('click');
    await page.until(() => page.document.querySelector('[data-mail-write-inline] textarea') === null, 'closed editor');
    await edit();
    assert.equal(q(page, '[data-mail-write-inline] textarea').value, beforeClose);
    assert.equal(composeStatus(page), 'Not saved to Gmail');

    const pickerControl = q(page, '[data-mail-places-control]');
    const toggle = q(page, '[data-mail-places-toggle]');
    await pickerControl.fire('keydown', { key: 'ArrowDown', target: toggle });
    await pickerControl.fire('keydown', { key: 'ArrowDown', target: page.document.activeElement });
    const updates = q(page, '[data-mail-place="updates"]');
    assert.equal(page.document.activeElement, updates);
    await updates.fire('click', { detail: 0 });
    page.go(updates.getAttribute('href')!);
    await page.until(() => q(page, '[data-mail-places-current]').textContent === 'Updates', 'the chosen place');
    assert.ok(page.document.activeElement === toggle, 'parking the inline reply keeps focus on the picker trigger');
    assert.equal(saves().length, 0, 'choosing a place made no save request');
    page.go(hash);
    await edit();
    assert.equal(q(page, '[data-mail-write-inline] textarea').value, beforeClose);

    const finished = beforeClose + '\nSee you then.';
    await composeEdit(page, 'text', finished);
    page.go('#/settings');
    await page.until(() => page.document.querySelector('[data-mail-write-inline] textarea') === null, 'parked editor');
    page.go(hash);
    await edit();
    assert.equal(q(page, '[data-mail-write-inline] textarea').value, finished);
    await page.idle();
    assert.equal(saves().length, 0, 'closing, parking and recovering made no save request');
    assert.deepEqual(await draftIds(), before);
    assert.equal((await person.call('action_get', { action: prepared.action })).result, 'action');

    const clock = composeClock();
    try {
      await q(page, '[data-mail-write-save-prepared]').fire('click');
      await page.until(() => composeStatus(page) === 'Saved' && !page.document.querySelector('[data-mail-prepared-card]'), 'saved draft and consumed proposal');
      assert.equal(saves().length, 1);
      assert.equal((saves()[0]!.input as Record<string, unknown>).account, account);
      const created = (await draftIds()).filter((draft) => !before.includes(draft));
      assert.equal(created.length, 1, 'one draft created in the original mailbox');
      const draft = created[0]!;
      assert.equal((await person.call('draft_get', { account, draft })).text, finished);
      assert.equal((await person.call('action_get', { action: prepared.action })).result, 'unknown_action');

      await composeEdit(page, 'text', 'One more change after Save draft.');
      clock.fire(3000);
      await page.until(() => composeStatus(page) === 'Saved', 'subsequent autosave');
      assert.equal((saves()[1]!.input as Record<string, unknown>).draft, draft);
      assert.deepEqual((await draftIds()).filter((id) => !before.includes(id)), [draft]);
      assert.equal((await person.call('draft_get', { account, draft })).text, 'One more change after Save draft.');
      assert.equal(clock.count(10_000), 0);
    } finally { clock.restore(); }
    assert.equal(page.requests.some(({ operation }) => operation === 'mail_send'), false);
  });
  assert.equal(await gmailSendCount(), sends);
});

test('an unanswered prepared save stays uncertain when an explicit retry is busy', async () => {
  const thread = 'pt-work-timber';
  const read = await person.call('thread_get', { account, thread });
  const message = (read.messages as { id: string }[])[0]!.id;
  const prepared = await person.call('action_prepare', { account, thread, message, kind: 'reply', words: 'Thanks for the details.' });
  assert.equal(prepared.result, 'prepared');
  const sends = await gmailSendCount();
  const clock = composeClock();
  try {
    await withMail(mailHash({ place: 'primary' }, thread), { wide: true }, async ({ page }) => {
      const saves = () => page.requests.filter(({ operation }) => operation === 'draft_save');
      const edit = async () => {
        await page.until(() => page.document.querySelector('[data-mail-prepared-edit]') !== null, 'prepared reply');
        await q(page, '[data-mail-prepared-edit]').fire('click');
        await page.until(() => page.document.querySelector('[data-mail-write-inline] textarea') !== null, 'prepared reply editor');
      };
      const retry = () => {
        assert.match(composeStatus(page), /Gmail may have saved this draft\. Check Drafts\./);
        const control = q(page, '.mail-write-recover button') as PageNode & { disabled?: boolean };
        assert.equal(control.textContent, 'Retry save');
        assert.ok(!control.disabled);
        const link = q(page, '.mail-write-recover a');
        assert.equal(link.textContent, 'Open Drafts');
        assert.equal(link.getAttribute('href'), mailHash({ place: 'drafts' }));
        assert.equal(composeSend(page).disabled, true);
        return control;
      };
      const firstText = 'Thanks. I have the drawings.';
      const newerText = 'I will bring the samples and the drawings.';
      await edit();
      await composeEdit(page, 'text', firstText);
      page.rewrite('draft_save', () => ({ result: 'unavailable' }), { unsent: true });
      await q(page, '[data-mail-write-save-prepared]').fire('click');
      await page.until(() => composeStatus(page).includes('Gmail may have saved'), 'unanswered first save');
      await composeEdit(page, 'text', 'I will bring the samples.');
      await q(page, '[data-mail-write-inline] [aria-label="Close"]').fire('click');
      await edit();
      assert.equal(q(page, '[data-mail-write-inline] textarea').value, 'I will bring the samples.');
      assert.equal(clock.count(3000), 0);

      page.rewrite('draft_save', () => ({ result: 'draft_busy' }), { unsent: true });
      await retry().fire('click');
      await page.until(() => saves().length === 2, 'the explicit retry reached draft_save');
      await page.idle();
      retry();
      const first = saves()[0]!.input;
      assert.equal((first as Record<string, unknown>).text, firstText);
      assert.deepEqual(saves().map((save) => save.input), [first, first]);
      assert.equal(clock.count(3000), 0, 'busy did not schedule a retry');
      await composeEdit(page, 'text', newerText);
      retry();
      await q(page, '[data-mail-write-inline] [aria-label="Close"]').fire('click');
      await edit();
      assert.equal(q(page, '[data-mail-write-inline] textarea').value, newerText);
      assert.equal(clock.count(3000), 0, 'reopening did not schedule a retry');
      assert.equal(saves().length, 2);
      assert.equal((await person.call('action_get', { action: prepared.action })).result, 'action');

      let savedDraft: unknown;
      page.rewrite('draft_save', (answer) => {
        assert.equal(answer.result, 'saved');
        savedDraft = answer.draft;
        return answer;
      });
      await retry().fire('click');
      await page.until(() => clock.count(3000) === 1, 'saved first draft, with newer edits pending');
      assert.deepEqual(saves().map((save) => save.input), [first, first, first]);
      await page.until(() => !page.document.querySelector('[data-mail-prepared-card]'), 'the acknowledged save consumed the proposal');
      assert.equal((await person.call('action_get', { action: prepared.action })).result, 'unknown_action');
      assert.equal(page.document.querySelectorAll('.mail-write-recover button').length, 0);
      assert.equal(page.document.querySelectorAll('.mail-write-recover a').length, 0);
      clock.fire(3000);
      await page.until(() => composeStatus(page) === 'Saved', 'newer edits saved to the same draft');
      assert.equal(saves().length, 4);
      const update = saves()[3]!.input as Record<string, unknown>;
      assert.equal(update.text, newerText);
      assert.equal(typeof savedDraft, 'string');
      assert.equal(update.draft, savedDraft);
      assert.equal((await person.call('draft_get', { account, draft: update.draft })).text, newerText);
      assert.equal(page.requests.some(({ operation }) => operation === 'mail_send'), false);
    });
  } finally { clock.restore(); }
  assert.equal(await gmailSendCount(), sends);
});

test('a deliberate Send on a prepared reply saves the edited words and still offers Undo', async () => {
  const thread = 'pt-work-timber';
  const read = await person.call('thread_get', { account, thread });
  const message = (read.messages as { id: string }[])[0]!.id;
  const prepared = await person.call('action_prepare', { account, thread, message, kind: 'reply', words: 'Thanks for the details.' });
  assert.equal(prepared.result, 'prepared');
  const sends = await gmailSendCount();
  const clock = composeClock();
  try {
    await withMail(mailHash({ place: 'primary' }, thread), { wide: true }, async ({ page }) => {
      await page.until(() => page.document.querySelector('[data-mail-prepared-edit]') !== null, 'prepared reply');
      await q(page, '[data-mail-prepared-edit]').fire('click');
      await page.until(() => page.document.querySelector('[data-mail-write-inline] textarea') !== null, 'prepared reply editor');
      const edited = 'Thanks. I will review the plans tomorrow.';
      await composeEdit(page, 'text', edited);
      assert.equal(clock.count(3000), 0, 'the edit did not schedule the first save');
      assert.equal(page.requests.some(({ operation }) => operation === 'draft_save'), false);
      await composeSend(page).fire('click');
      await page.until(() => clock.count(10_000) === 1, 'the saved draft is in its Undo wait');
      const saves = page.requests.filter(({ operation }) => operation === 'draft_save');
      assert.equal(saves.length, 1);
      assert.equal((saves[0]!.input as Record<string, unknown>).text, edited);
      assert.equal((saves[0]!.input as Record<string, unknown>).prepared, prepared.action);
      await q(page, '[data-mail-send-undo]').fire('click');
      assert.equal(clock.count(10_000), 0);
      assert.equal(q(page, '[data-mail-write-inline] textarea').value, edited);
      assert.equal(composeStatus(page), 'Saved');
      assert.equal(page.requests.some(({ operation }) => operation === 'mail_send'), false);
    });
  } finally { clock.restore(); }
  assert.equal(await gmailSendCount(), sends);
});

test('on the phone an uncertain prepared save leads to Drafts and can be abandoned without deleting a Gmail draft', async () => {
  const thread = 'pt-work-timber';
  const checked = await person.call('thread_get', { account, thread });
  const message = (checked.messages as { id: string }[])[0]!.id;
  const to = 'mesa@example.test';
  const prepared = await person.call('action_prepare', { account, thread, message, kind: 'forward', words: 'Please see this note.', to });
  assert.equal(prepared.result, 'prepared');
  const sends = await gmailSendCount();
  await withMail(mailHash({ place: 'primary' }, thread), { wide: false }, async ({ page }) => {
    await page.until(() => page.document.querySelector('[data-mail-prepared-edit]') !== null, 'prepared forward');
    await q(page, '[data-mail-prepared-edit]').fire('click');
    await page.until(() => page.document.querySelector('[data-mail-write-inline] textarea') !== null, 'phone editor');
    assert.equal(q(page, '[data-mail-write-inline] [name="to"]').value, to);
    page.rewrite('draft_save', () => ({ result: 'prepared_create_unknown' }), { unsent: true });
    page.rewrite('action_get', (answer) => ({ ...answer, save_uncertain: true }));
    await q(page, '[data-mail-write-save-prepared]').fire('click');
    await page.until(() => composeStatus(page).includes('Check Drafts') && !page.document.querySelector('[data-mail-prepared-edit]'), 'uncertain save and card');
    assert.match(q(page, '.mail-write-recover a').getAttribute('href') ?? '', /place=drafts/);
    assert.equal(composeSend(page).disabled, true);
    await q(page, '[data-mail-write-editor] [aria-label="Close"]').fire('click');
    await q(page, '[data-mail-prepared-discard]').fire('click');
    assert.match(q(page, '[id="mail-prepared-discard-title"]').textContent, /Discard this prepared reply/);
    await q(page, '[data-mail-prepared-confirm]').fire('click');
    await page.until(() => !page.document.querySelector('[data-mail-prepared-card]'), 'prepared forward erased');
    assert.equal(page.requests.some((one) => one.operation === 'draft_discard' || one.operation === 'mail_send'), false);
  });
  assert.equal(await gmailSendCount(), sends);
});

test('Send focuses To for missing or malformed recipients and accepts a saved Cc-only address', async () => {
  const saved = await person.call('draft_save', { account, kind: 'new', to: '', subject: 'Recipient check', text: 'The saved words.', request_id: crypto.randomUUID() });
  assert.equal(saved.result, 'saved');
  await withMail(mailHash({ place: 'drafts' }), { wide: true }, async ({ page }) => {
    const row = () => page.document.querySelectorAll('.mail-row-link').find((link) => /Recipient check/.test(link.textContent) && !link.getAttribute('aria-label')?.endsWith('read only'));
    await page.until(() => row() !== undefined, 'the saved Drafts row');
    await row()!.fire('click');
    await page.until(() => page.document.querySelector('.mail-write-wide-send') !== null, 'the editor');
    const editor = q(page, '[data-mail-write-editor]');
    const send = q(page, '.mail-write-wide-send') as PageNode & { disabled: boolean };
    const to = q(page, 'input[name="to"]');
    const cc = q(page, 'input[name="cc"]');
    const hint = q(page, '[data-mail-write-recipient]');
    await page.until(() => !send.disabled, 'the editor finished checking the saved draft');

    for (const value of ['', 'not an address']) {
      if (value !== cc.value) {
        cc.value = value;
        await cc.fire('input');
      }
      cc.focus();
      assert.equal(send.disabled, false, 'Send can explain which field needs an address');
      await send.fire('click');
      assert.equal(page.document.querySelector('[data-mail-write-editor]'), editor);
      assert.equal(page.document.activeElement, to);
      assert.equal(hint.textContent, 'Add at least one address in To or Cc.');
      assert.equal(page.document.querySelector('[data-mail-send-undo]'), null);
    }

    cc.value = 'kim@example.test';
    await cc.fire('input');
    assert.equal(hint.textContent, '');
    assert.equal(send.disabled, false, 'Send can be pressed while saving');
    await page.until(() => q(page, '[data-mail-write-status]').textContent === 'Saved', 'the Cc-only address was saved');
    await send.fire('click');
    await q(page, '[data-mail-send-undo]').fire('click');
    assert.equal(q(page, 'input[name="cc"]').value, 'kim@example.test');
    assert.equal(page.requests.some((one) => one.operation === 'mail_send'), false);
  });
});

test('the Send tap checks that a recipient is still in the editor after the latest save', async () => {
  const saved = await person.call('draft_save', { account, kind: 'new', to: 'kim@example.test', subject: 'Recipient removed', text: 'The saved words.', request_id: crypto.randomUUID() });
  assert.equal(saved.result, 'saved');
  await withMail(mailHash({ place: 'drafts' }), { wide: false }, async ({ page }) => {
    const row = () => page.document.querySelectorAll('.mail-row-link').find((link) => /Recipient removed/.test(link.textContent) && !link.getAttribute('aria-label')?.endsWith('read only'));
    const send = () => page.document.querySelector('.mail-write-phone-send') as (PageNode & { disabled: boolean }) | null;
    await page.until(() => row() !== undefined, 'the saved Drafts row');
    await row()!.fire('click');
    await page.until(() => send()?.disabled === false, 'Send ready on a saved recipient');
    const to = q(page, 'input[name="to"]');
    // Change the visible input before a redraw can change Send's state.
    to.value = '';
    assert.equal(send()?.disabled, false);
    await send()!.fire('click');
    assert.equal(q(page, 'input[name="to"]'), to);
    assert.equal(page.document.activeElement, to);
    assert.equal(q(page, '[data-mail-write-recipient]').textContent, 'Add at least one address in To or Cc.');
    assert.equal(page.document.querySelector('[data-mail-send-undo]'), null);
    assert.equal(page.requests.some((one) => one.operation === 'mail_send'), false);
  });
});

test('a waiting draft stays closed on this page, Undo follows navigation, and a later Send uses the new save', async () => {
  const saved = await person.call('draft_save', { account, kind: 'new', to: 'kim@example.test', subject: 'Labels for boxes', text: 'The saved words.', request_id: crypto.randomUUID() });
  assert.equal(saved.result, 'saved');
  const id = String(saved.draft);
  await withMail(mailHash({ place: 'drafts' }), { wide: true }, async ({ page }) => {
    const row = () => page.document.querySelectorAll('.mail-row-link').find((link) => /Labels for boxes/.test(link.textContent) && !link.getAttribute('aria-label')?.endsWith('read only'));
    const editor = () => page.document.querySelector('[data-mail-write-editor]');
    const send = () => q(page, '.mail-write-wide-send') as PageNode & { disabled: boolean };
    await page.until(() => row() !== undefined, 'the saved Drafts row');
    await row()!.fire('click');
    await page.until(() => editor() !== null && !send().disabled, 'the eligible editor');
    await send().fire('click');
    const reads = page.requests.filter((one) => one.operation === 'draft_get').length;
    await row()!.fire('click');
    assert.equal(editor(), null);
    assert.equal(page.requests.filter((one) => one.operation === 'draft_get').length, reads);
    assert.equal(page.document.activeElement, q(page, '[data-mail-send-undo]'));
    page.go('#/settings');
    await page.until(() => q(page, '[data-view="mail"]').hidden, 'navigation away from Mail');
    assert.match(q(page, '[data-mail-send-notices]').textContent, /Sending…Undo/);
    assert.equal(q(page, '[data-mail-send-notices]').hidden, false);
    await q(page, '[data-mail-send-undo]').fire('click');
    await page.until(() => editor() !== null && !q(page, '[data-view="mail"]').hidden, 'Undo returned to Mail');
    assert.equal(q(page, '[data-mail-write-editor] textarea').value, 'The saved words.');
    assert.equal(send().disabled, false);
    const held = page.hold('draft_save', undefined, (input) => input.draft === id);
    const text = q(page, '[data-mail-write-editor] textarea');
    text.value = 'An edit after Undo.';
    await text.fire('input');
    assert.equal(send().disabled, false);
    await held.reached;
    assert.equal(send().disabled, false);
    held.release();
    await page.until(() => q(page, '[data-mail-write-status]').textContent === 'Saved', 'the later save was answered');
    await send().fire('click');
    await q(page, '[data-mail-send-undo]').fire('click');
    assert.equal(q(page, '[data-mail-write-editor] textarea').value, 'An edit after Undo.');
    assert.equal(page.requests.some((one) => one.operation === 'mail_send'), false);
  });
});

test('a Send press on a saved draft starts just one Undo wait without another save', async () => {
  await pressCase('Saved shelf note', 1, async (page, clock) => {
    let version: unknown;
    page.rewrite('draft_save', (answer) => (version = answer.version, answer));
    clock.fire(3000);
    await page.until(() => composeStatus(page) === 'Saved', 'the saved draft');
    await composeSend(page).fire('click');
    await expireUndo(page, clock);
    assert.equal(page.requests.filter(({ operation }) => operation === 'draft_save').length, 1);
    assert.equal((page.requests.find(({ operation }) => operation === 'mail_send')!.input as Record<string, unknown>).version, version);
  });
});

test('a Send press inside the three-second save window saves immediately and two presses start one wait', async () => {
  await pressCase('Shelf note before debounce', 1, async (page, clock) => {
    const held = page.hold('draft_save');
    const send = composeSend(page);
    try {
      assert.equal(clock.count(3000), 1);
      assert.equal(page.requests.some(({ operation }) => operation === 'draft_save'), false);
      assert.equal(send.disabled, false);
      await send.fire('click');
      assert.equal(composeStatus(page), 'Saving, then sending…');
      assert.equal(send.getAttribute('aria-busy'), 'true');
      assert.equal(send.disabled, true);
      assert.equal(clock.count(3000), 0);
      await send.fire('click');
      await held.reached;
      assert.equal(clock.count(10_000), 0);
    } finally { held.release(); }
    await page.until(() => clock.count(10_000) === 1, 'Undo starts after saving');
    await expireUndo(page, clock);
    assert.equal(page.requests.filter(({ operation }) => operation === 'draft_save').length, 1);
  });
});

test('a Send press during an in-flight save waits for the version that contains the pressed fields', async () => {
  for (const older of [false, true]) {
    await pressCase(`Shelf note ${older ? 'with a later edit' : 'already saving'}`, 1, async (page, clock) => {
      const versions: unknown[] = [];
      page.rewrite('draft_save', (answer) => (versions.push(answer.version), answer), { times: 2 });
      const first = page.hold('draft_save');
      let second: ReturnType<StandInPage['hold']> | undefined;
      try {
        clock.fire(3000);
        await first.reached;
        if (older) await composeEdit(page, 'text', 'The cabinet will be ready on Friday.');
        await composeSend(page).fire('click');
        assert.equal(composeStatus(page), 'Saving, then sending…');
        assert.equal(clock.count(10_000), 0);
        if (older) {
          second = page.hold('draft_save', undefined, (input) => input.text === 'The cabinet will be ready on Friday.');
          first.release();
          await second.reached;
          assert.equal(clock.count(3000), 0, 'the follow-up save also starts immediately');
          assert.equal(clock.count(10_000), 0, 'the earlier save cannot start Undo');
        }
      } finally { first.release(); second?.release(); }
      await page.until(() => clock.count(10_000) === 1, 'Undo for the pressed fields');
      await expireUndo(page, clock);
      assert.equal(versions.length, older ? 2 : 1);
      assert.equal((page.requests.find(({ operation }) => operation === 'mail_send')!.input as Record<string, unknown>).version, versions.at(-1));
    });
  }
});

test('an edit after a Send press drops it even if the owner restores the same words', async () => {
  await pressCase('Shelf note edited after Send', 0, async (page, clock) => {
    const held = page.hold('draft_save');
    try {
      await composeSend(page).fire('click');
      await held.reached;
      await composeEdit(page, 'text', 'Changing my mind.');
      assert.equal(q(page, '[data-mail-write-send-hint="wide"]').textContent, 'The draft changed. Press Send again.');
      await composeEdit(page, 'text', 'The cabinet is ready.');
      assert.equal(q(page, '[data-mail-write-send-hint="wide"]').textContent, 'The draft changed. Press Send again.');
    } finally { held.release(); }
    await page.idle();
    clock.fire(3000);
    await page.until(() => composeStatus(page) === 'Saved', 'the later edit saved');
    assert.equal(clock.count(10_000), 0);
  });
});

test('the Send press checks the copied fields again even without an input event', async () => {
  await pressCase('Shelf note changed before the answer', 0, async (page, clock) => {
    const held = page.hold('draft_save');
    try {
      await composeSend(page).fire('click');
      await held.reached;
      q(page, '[data-mail-write-editor] textarea').value = 'Different words before the save answered.';
    } finally { held.release(); }
    await page.idle();
    assert.equal(clock.count(10_000), 0, 'the saved version differs from the visible fields');
    assert.equal(q(page, '[data-mail-write-send-hint="wide"]').textContent, 'The draft changed. Press Send again.');
  });
});

const droppedSendLine = 'Mail was not sent by this press. Press Send again.';

function droppedSendNotice(page: StandInPage) {
  const box = q(page, '[data-mail-write-drop]');
  assert.equal(box.hidden, false);
  assert.equal(q(page, '[data-mail-write-drop-text]').textContent, droppedSendLine);
  return box;
}

test('queued Send feedback stays visible when a save answered in a hidden tab', async () => {
  await pressCase('Shelf note while hidden', 0, async (page, clock) => {
    const held = page.hold('draft_save');
    try {
      await composeSend(page).fire('click');
      await held.reached;
      Object.defineProperty(page.document, 'visibilityState', { configurable: true, value: 'hidden' });
      held.release();
      await page.idle();
      assert.equal(composeStatus(page), 'Saved');
    } finally {
      held.release();
      Reflect.deleteProperty(page.document, 'visibilityState');
    }
    await page.document.fire('visibilitychange');
    await page.idle();
    assert.equal(clock.count(10_000), 0);
    assert.equal(composeSend(page).disabled, false, 'Send is available again when the tab returns');
    const notice = droppedSendNotice(page);
    await q(page, '[data-mail-write-drop-dismiss]').fire('click');
    assert.equal(notice.hidden, true);
  });
});

test('queued Send feedback for a busy save outlasts the successful retry', async () => {
  await pressCase('Shelf note held busy', 0, async (page, clock) => {
    page.rewrite('draft_save', () => ({ result: 'draft_busy' }), { unsent: true });
    await composeSend(page).fire('click');
    await page.idle();
    const notice = droppedSendNotice(page);
    clock.fire(3000);
    await page.until(() => composeStatus(page) === 'Saved', 'the ordinary retry saved');
    droppedSendNotice(page);
    assert.equal(clock.count(10_000), 0);
    await composeSend(page).fire('click');
    assert.equal(notice.hidden, true, 'the next press clears the old notice');
    assert.equal(clock.count(10_000), 1);
    await q(page, '[data-mail-send-undo]').fire('click');
  });
});

test('unchanged input events leave a queued Send press on the exact saved fields', async () => {
  await pressCase('Shelf note with a composition commit', 1, async (page, clock) => {
    const held = page.hold('draft_save');
    try {
      await composeSend(page).fire('click');
      await held.reached;
      await composeEdit(page, 'to', 'arbor@example.test');
      await composeEdit(page, 'text', 'The cabinet is ready.');
      assert.equal(composeStatus(page), 'Saving, then sending…');
    } finally { held.release(); }
    await page.idle();
    await expireUndo(page, clock);
    assert.equal(page.requests.filter(({ operation }) => operation === 'draft_save').length, 1);
    assert.equal(q(page, '[data-mail-write-drop]').hidden, true, 'successful consumption does not announce a drop');
  });
});

test('queued Send feedback clears the editor immediately when the mailbox address changes', async () => {
  const idb = standInIndexedDB();
  await pressCase('Shelf note before the mailbox identity changed', 0, async (page, clock, tabs) => {
    await page.idle();
    const held = page.hold('draft_save');
    try {
      await composeSend(page).fire('click');
      await held.reached;
      const data = idb.databases.get('diligent-mail')!;
      const address = `mark\u0000${account}\u0000address`;
      const mark = data.get(address) as { data: string };
      assert.ok(mark);
      data.set(address, { ...mark, data: 'old-sign-in@example.test' });
      // This invalidates the account list without closing the current editor.
      tabs.say({ kind: 'disconnected', account: 'another-pretend-mailbox' });
      page.go(mailHash({ place: 'drafts' }));
      await page.until(() => (data.get(address) as { data: string } | undefined)?.data === mark.data, 'Mail read the current mailbox address');
      const stale = page.document.querySelector('.mail-write-wide-send');
      assert.notEqual(stale?.getAttribute('aria-busy'), 'true', 'an invalid mailbox no longer owns the press');
      droppedSendNotice(page);
    } finally { held.release(); }
    await page.idle();
    assert.equal(clock.count(10_000), 0);
    await q(page, '[data-mail-write-compose]').fire('click');
    await page.until(() => page.document.querySelector('[data-mail-write-editor]') !== null, 'Compose is available in the current mailbox');
    assert.equal(composeSend(page).disabled, false);
  }, { idb });
});

test('a reply saved in a new conversation asks for a second Send press', async () => {
  const seeded = await install.fetch('/__test/seed-separate-reply', { method: 'POST' });
  assert.ok(seeded.ok);
  const { thread } = await seeded.json() as { thread: string };
  const before = await gmailSendCount();
  await withMail(mailHash({ place: 'primary' }, thread), { wide: true }, async ({ page }) => {
    await page.until(() => page.document.querySelector('[data-mail-write-reply="reply"]') !== null, 'the original conversation');
    const clock = composeClock();
    const held = page.hold('draft_save');
    try {
      let saved: Record<string, unknown> | undefined;
      page.rewrite('draft_save', (answer) => (saved = answer, answer));
      await q(page, '[data-mail-write-reply="reply"]').fire('click');
      await page.until(() => page.document.querySelector('[data-mail-write-inline] textarea') !== null, 'the reply editor');
      assert.equal(clock.count(3000), 0, 'the new reply is clean until Send');
      await composeSend(page).fire('click');
      await held.reached;
      assert.equal(composeStatus(page), 'Saving, then sending…');
      held.release();
      await page.idle();
      assert.equal(saved?.result, 'saved', String(saved?.description));
      assert.equal(saved?.joined, false, 'pretend Gmail did not join the parent conversation');
      assert.equal(typeof saved?.thread, 'string');
      assert.notEqual(saved?.thread, thread);
      assert.equal(clock.count(10_000), 0, 'the first press cannot start Undo in a new conversation');
      assert.equal(await gmailSendCount(), before);
      assert.equal(q(page, '[data-mail-write-drop]').hidden, false);
      assert.equal(q(page, '[data-mail-write-drop-text]').textContent, 'Mail was not sent by this press. This reply will start a new conversation. Press Send again.');
      assert.equal(composeStatus(page), 'Saved');

      await composeSend(page).fire('click');
      assert.equal(q(page, '[data-mail-write-drop]').hidden, true);
      await expireUndo(page, clock);
      const sends = page.requests.filter(({ operation }) => operation === 'mail_send');
      assert.equal(sends.length, 1);
      assert.equal((sends[0]!.input as Record<string, unknown>).version, saved?.version);
      assert.equal(await gmailSendCount(), before + 1);
    } finally {
      held.release();
      clock.restore();
    }
  });
});

test('a refused or busy save drops Send and keeps the ordinary save outcome', async () => {
  for (const result of ['refused', 'draft_busy']) {
    await pressCase(`Shelf note with ${result}`, 0, async (page, clock) => {
      page.rewrite('draft_save', () => ({ result }), { unsent: true });
      await composeSend(page).fire('click');
      await page.idle();
      assert.equal(clock.count(10_000), 0);
      assert.equal(composeSend(page).getAttribute('aria-busy'), 'false');
      if (result === 'draft_busy') {
        clock.fire(3000);
        await page.until(() => composeStatus(page) === 'Saved', 'the ordinary retry saved');
        assert.equal(clock.count(10_000), 0, 'a later saved result cannot restore a dropped press');
      } else assert.equal(composeStatus(page), 'Not saved · Gmail refused the draft.');
      if (result === 'refused') {
        assert.equal(q(page, '[data-mail-write-drop]').hidden, false);
        assert.equal(q(page, '[data-mail-write-drop-text]').textContent, 'Mail was not sent by this press.');
      }
    });
  }
});

test('closing, leaving, or suspending Compose drops its pending Send press', async () => {
  for (const ending of ['close', 'leave', 'suspend']) {
    await pressCase(`Shelf note before ${ending}`, 0, async (page, clock) => {
      const held = page.hold('draft_save');
      try {
        await composeSend(page).fire('click');
        await held.reached;
        if (ending === 'close') await q(page, '[data-mail-write-editor] [aria-label="Close"]').fire('click');
        else if (ending === 'suspend') await page.windowEvent('pagehide', { persisted: true });
        else {
          page.go('#/settings');
          await page.until(() => q(page, '[data-view="mail"]').hidden, 'Mail left');
        }
      } finally { held.release(); }
      await page.idle();
      assert.equal(clock.count(10_000), 0);
      droppedSendNotice(page);
    });
  }
});

test('a Send press is dropped when the URL changes before the Mail view redraws', async () => {
  await pressCase('Shelf note during navigation', 0, async (page, clock) => {
    const held = page.hold('draft_save');
    const locationSlot = Object.getOwnPropertyDescriptor(globalThis, 'location')!;
    try {
      await composeSend(page).fire('click');
      await held.reached;
      // A browser changes the address before delivering its hashchange event.
      Object.defineProperty(globalThis, 'location', { ...locationSlot, value: { hash: '#/settings' } });
      held.release();
      await page.idle();
      assert.equal(q(page, '[data-view="mail"]').hidden, false, 'the old view is still painted');
      assert.equal(composeStatus(page), 'Saved');
      assert.equal(clock.count(10_000), 0);
      droppedSendNotice(page);
    } finally {
      held.release();
      Object.defineProperty(globalThis, 'location', locationSlot);
    }
  });
});

test('a mailbox switch, disconnect or sign-out drops the pending Send press', async () => {
  await connect(install, person, { label: 'Home', ...pretendSetup(madeUp('secret')) }, PRETEND_ACCOUNTS.home);
  const home = ((await person.call('account_list')).accounts as { id: string; address: string }[]).find((one) => one.address === 'robin.ashdown@mailbox.example')!.id;
  try {
    for (const ending of ['switch', 'disconnect', 'sign-out']) {
      await pressCase(`Shelf note before ${ending}`, 0, async (page, clock, tabs) => {
        const held = page.hold('draft_save');
        try {
          await composeSend(page).fire('click');
          await held.reached;
          if (ending === 'switch') {
            page.go(`#/mail?${new URLSearchParams({ account: home, place: 'primary' })}`);
            await page.until(() => q(page, `[data-mail-box] option[value="${home}"]`).getAttribute('selected') !== null, 'the other mailbox is selected');
          } else if (ending === 'disconnect') {
            tabs.say({ kind: 'disconnected', account });
            await page.until(() => page.document.querySelector('[data-mail-write-editor]') === null, 'the mailbox is gone');
          } else {
            page.rewrite('sign_out', () => ({ result: 'unavailable' }), { unsent: true });
            await q(page, 'form[data-operation="sign_out"]').fire('submit');
            assert.equal(composeSend(page).getAttribute('aria-busy'), 'false', 'sign-out drops the press before it receives an answer');
          }
        } finally { held.release(); }
        await page.idle();
        assert.equal(clock.count(10_000), 0);
        droppedSendNotice(page);
      });
    }
  } finally {
    assert.equal((await person.call('account_disconnect', { account: home, request_id: crypto.randomUUID() })).result, 'disconnected');
  }
});

test('a Send press still waiting for its save cannot survive a reload', async () => {
  const idb = standInIndexedDB();
  const tab = new Map<string, string>();
  const sessionStorage: TabStorage = {
    getItem: (key) => tab.get(key) ?? null,
    setItem: (key, value) => { tab.set(key, value); },
    removeItem: (key) => { tab.delete(key); },
  };
  await pressCase('Shelf note before reload', 0, async (page, clock) => {
    const held = page.hold('draft_save');
    try {
      await composeSend(page).fire('click');
      await held.reached;
      assert.equal(kept(idb, 'send').length, 0);
      assert.equal(JSON.stringify(kept(idb, 'draft')).includes('sendPress'), false);
      assert.equal(tab.size, 0, 'the press itself is kept in memory only');
      await page.windowEvent('pagehide', { persisted: false });
    } finally { held.release(); }
    await page.idle();
    assert.equal(clock.count(10_000), 0);
    droppedSendNotice(page);
    assert.deepEqual([...tab.values()], ['retry']);
  }, { idb, sessionStorage });
  const before = await gmailSendCount();
  await withMail(mailHash({ place: 'drafts' }), { wide: true, idb, sessionStorage }, async ({ page }) => {
    const row = () => page.document.querySelectorAll('.mail-row-link').find((link) => link.textContent.includes('Shelf note before reload'));
    await page.until(() => row() !== undefined, 'the draft survives reload');
    await row()!.fire('click');
    await page.until(() => page.document.querySelector('[data-mail-write-editor]') !== null, 'the saved draft reopened');
    assert.equal(composeStatus(page), 'Saved');
    assert.equal(page.document.querySelector('[data-mail-send-undo]'), null);
    droppedSendNotice(page);
    await q(page, '[data-mail-write-drop-dismiss]').fire('click');
    assert.equal(tab.size, 0);
    await page.idle();
    assert.equal(page.requests.some(({ operation }) => operation === 'mail_send'), false);
    assert.equal(await gmailSendCount(), before);
  });
});

test('Escape leaves the editor behind Withdraw, Discard, the label picker, and the phone places list', async () => {
  const saved = await person.call('draft_save', { account, kind: 'new', to: 'kim@example.test', subject: 'A box of labels', text: 'For the shelf.', request_id: crypto.randomUUID() });
  assert.equal(saved.result, 'saved');
  await withMail(mailHash({ place: 'drafts' }), { wide: false }, async ({ page }) => {
    const row = () => page.document.querySelectorAll('.mail-row-link').find((link) => /A box of labels/.test(link.textContent) && !link.getAttribute('aria-label')?.endsWith('read only'));
    const editor = () => page.document.querySelector('[data-mail-write-editor]');
    const escape = (preventDefault = () => {}) => page.document.fire('keydown', { key: 'Escape', preventDefault });
    page.rewrite('send_status', () => ({ result: 'listed', claims: [{ draft: 'r-synthetic-withdraw' }] }), {
      when: (input) => input.draft === undefined, times: Infinity, unsent: true,
    });
    await page.until(() => row() !== undefined && page.document.querySelector('[data-mail-send-withdraw]') !== null, 'Drafts and an open claim');
    await row()!.fire('click');
    await page.until(() => editor() !== null, 'editor opened');
    for (const selector of ['[data-mail-send-withdraw]', '[data-mail-write-discard]']) {
      await q(page, selector).fire('click');
      const dialog = q(page, 'dialog[open]');
      let prevented = false;
      await escape(() => { prevented = true; });
      assert.ok(editor());
      assert.equal(prevented, false, 'the platform dialog gets its own cancel');
      dialog.close();
    }
    const pick = row()!.parent!.querySelector('[data-mail-pick]')!;
    (pick as PageNode & { checked: boolean }).checked = true;
    await pick.fire('change');
    await q(page, '[data-mail-change="label"]').fire('click');
    const places = q(page, '[data-mail-places-toggle]');
    await places.fire('click');
    const focusedPlace = page.document.activeElement;
    assert.ok(focusedPlace?.getAttribute('data-mail-place'));
    await escape();
    assert.equal(page.document.querySelector('[data-mail-label-picker]'), null);
    assert.equal(places.getAttribute('aria-expanded'), 'true');
    assert.equal(page.document.activeElement, focusedPlace, 'label dismissal leaves focus in Places');
    assert.ok(editor());
    await escape();
    assert.equal(places.getAttribute('aria-expanded'), 'false');
    assert.ok(editor());
    await escape();
    assert.equal(editor(), null);
  });
});

test('Reply and Forward leave the unsaved dock in place, and a reply copy keeps its parent or explains a new conversation', async () => {
  for (const fallback of [false, true]) {
    await withMail(mailHash({ place: 'primary' }, 'pt-work-timber'), { wide: true }, async ({ page }) => {
      await page.until(() => page.document.querySelector('[data-mail-write-reply="forward"]') !== null, 'conversation actions');
      await q(page, '[data-mail-write-compose]').fire('click');
      await page.until(() => page.document.querySelector('[data-mail-write-dock] textarea') !== null, 'dock opened');
      const dock = q(page, '[data-mail-write-dock] textarea');
      dock.value = 'A separate new mail.';
      await dock.fire('input');
      page.rewrite('thread_get', (answer) => ({ ...answer, messages: answer.messages.map((message: Record<string, unknown>) => ({
        ...message, text: 'The original note.', read: 'read',
      })) }), { when: (input) => typeof input.open === 'string', times: 2 });
      await q(page, '[data-mail-write-reply="forward"]').fire('click');
      await page.until(() => page.document.querySelector('[data-mail-write-inline] textarea') !== null, 'separate forward');
      assert.equal(q(page, '[data-mail-write-dock] textarea'), dock);
      assert.match(q(page, '[data-mail-write-inline] textarea').value, /The original note/);
      await q(page, '[data-mail-write-inline] [aria-label="Close"]').fire('click');
      await page.until(() => page.document.querySelector('[data-mail-write-inline] textarea') === null, 'forward closed');
      // The list fixture has no Gmail Message-ID on this parent. These
      // replies let the screen exercise the saved and missing-parent paths.
      const saveReply = (draft: string) => page.rewrite('draft_save', () => ({ result: 'saved', draft, version: `v-${draft}`, thread: 'pt-work-timber' }), {
        when: (input) => input.kind === 'reply' && input.draft === undefined, unsent: true,
      });
      saveReply('r-original-reply');
      await q(page, '[data-mail-write-reply="reply"]').fire('click');
      await page.until(() => page.document.querySelector('[data-mail-write-inline] textarea') !== null, 'separate reply');
      assert.equal(dock.value, 'A separate new mail.');
      const saves = () => page.requests.flatMap((one) => one.operation === 'draft_save' ? [one.input as Record<string, unknown>] : []);
      const prior = saves().filter((input) => input.kind === 'reply').length;
      const replySaved = () => q(page, '[data-mail-write-inline] [data-mail-write-status]').textContent === 'Saved';
      await composeEdit(page, 'text', 'An answer to the original note.');
      await page.until(replySaved, 'reply saved');
      const original = saves().filter((input) => input.kind === 'reply').at(-1)!;
      assert.ok(original);
      page.rewrite('draft_save', () => ({ result: 'send_closed' }), { when: (input) => typeof input.draft === 'string' && input.kind === 'reply', unsent: true });
      page.rewrite('send_status', () => ({ result: 'not_sent' }), { when: (input) => typeof input.draft === 'string', unsent: true });
      const reply = q(page, '[data-mail-write-inline] textarea');
      reply.value = 'A newer reply.';
      await reply.fire('input');
      await page.until(() => page.document.querySelector('[data-mail-send-copy]') !== null, 'the checked copy action');
      if (fallback) page.rewrite('draft_save', () => ({ result: 'gone' }), { when: (input) => typeof input.message === 'string', unsent: true });
      else saveReply('r-copy-reply');
      await q(page, '[data-mail-send-copy]').fire('click');
      await page.until(replySaved, 'the copy saved');
      const replies = saves().filter((input) => input.kind === 'reply');
      assert.ok(replies.length > prior);
      const copy = replies.at(-1)!;
      assert.equal(copy.thread, original.thread);
      assert.equal(copy.message, original.message);
      assert.equal(copy.text, 'A newer reply.');
      if (fallback) {
        assert.match(q(page, '[data-mail-write-inline] .mail-write-note').textContent, /This copy will start a new conversation/);
        assert.ok(saves().some((input) => input.kind === 'new' && input.text === 'A newer reply.'));
      }
      assert.equal(q(page, '[data-mail-write-inline] textarea').value, 'A newer reply.');
      assert.equal(q(page, '[data-mail-write-dock] textarea'), dock);
    });
  }
});

// Downloading the files of a message, on an install whose test entry adds a
// message in the work account with the files a download must cope with
// (host's test/helpers/file-entry.ts). The page's own install is set aside for
// the test and put back after it.
test("a message's files download whole from the mailbox they were read in, under a safe name, and a broken one saves nothing", async () => {
  const kept = { install, person, account };
  const files = await startInstall({ pretendGoogle: true, testEntry: 'modules/host/test/helpers/file-entry.ts' });
  try {
    install = files;
    person = screen(files);
    await person.call('password_set', { code: files.setupCode, password: madeUp('password') });
    await connect(files, person, { label: 'Work', ...pretendSetup(madeUp('secret')) }, PRETEND_ACCOUNTS.work);
    account = ((await person.call('account_list')).accounts as { id: string }[])[0]!.id;
    const allowedAgent = await person.call('agent_create', { name: 'Fixture file recipient', level: 'prepare' });
    assert.equal(allowedAgent.result, 'created');
    const agentId = (allowedAgent.agent as { id: string }).id;
    const spec = (await (await files.fetch('/__test/files')).json()) as { thread: string; message: string; files: Record<string, { part: string; name: string; sha256: string }> };
    for (const wide of [true, false]) {
      await withMail(mailHash({ place: 'primary' }, spec.thread), { wide, split: wide }, async ({ page }) => {
        // What the page saves, as a browser would be handed it: the link it
        // pressed, and the bytes behind the link's address.
        const saved: { name: string | null; href: string | null }[] = [];
        const proto = Object.getPrototypeOf(page.document.querySelector('body')!) as { click?: () => void };
        proto.click = function (this: PageNode) {
          saved.push({ name: this.getAttribute('download'), href: this.getAttribute('href') });
        };
        try {
          await page.until(() => page.document.querySelectorAll('[data-mail-file]').length > 0, 'the files of the message');
          const items = page.document.querySelectorAll('[data-mail-file-item]');
          assert.equal(items.length, 8);
          assert.equal(items[0]!.querySelector('[data-mail-file-name]')!.textContent, 'Attachment: site-plan.pdf');
          // Over 25 MB has no Download, and says where it can be opened.
          const over = items.find((item) => item.textContent.includes('too-big.zip'))!;
          assert.equal(over.querySelector('[data-mail-file]'), null);
          assert.match(over.textContent, /Over 25 MB: open it in Gmail\./);

          const press = async (kind: string): Promise<string> => {
            const button = q(page, `[data-mail-file="${spec.files[kind]!.part}"]`);
            assert.equal(button.getAttribute('aria-label'), `Download ${kind === 'unsafe' ? '_.._CON__rota______.txt' : spec.files[kind]!.name}`);
            await button.fire('click');
            const status = button.parent!.parent!.querySelector('[data-mail-file-status]')!;
            await page.until(() => status.textContent !== '', `the status of ${kind}`);
            return status.textContent;
          };
          for (const kind of ['ordinary', 'empty', 'unsafe']) {
            const before = saved.length;
            assert.match(await press(kind), /^Downloaded, /, kind);
            assert.equal(saved.length, before + 1, kind);
            const { name, href } = saved.at(-1)!;
            const blob = resolveObjectURL(href!)!;
            assert.equal(blob.type, 'application/octet-stream');
            const digest = createHash('sha256').update(new Uint8Array(await blob.arrayBuffer())).digest('hex');
            assert.equal(digest, spec.files[kind]!.sha256, kind);
            assert.equal(name, kind === 'unsafe' ? '_.._CON__rota______.txt' : spec.files[kind]!.name);
          }
          // A file whose answer failed after its last letter, or cut short,
          // is never handed to the browser.
          for (const kind of ['more_after', 'cut_short']) {
            const before = saved.length;
            assert.equal(await press(kind), 'The file did not arrive whole, so nothing was saved. Try again.', kind);
            assert.equal(saved.length, before, kind);
          }
          const access = q(page, `[data-mail-file-access="${spec.files.ordinary!.part}"]`);
          await access.fire('click');
          const box = '[data-mail-file-access-dialog]';
          await page.until(() => page.document.querySelector(`${box} option[value="${agentId}"]`) !== null, 'the designated agent choice');
          q(page, `${box} select`).value = agentId;
          await page.until(() => (q(page, `${box} [type="submit"]`) as PageNode & { disabled?: boolean }).disabled === false, 'the permissions list');
          await q(page, `${box} form`).fire('submit');
          await page.until(() => page.document.querySelector(`${box} li button`) !== null, 'the saved permission and its revoke control');
          assert.match(q(page, `${box} [role="status"]`).textContent, /Access allowed. Permission ID:/);
          const request = page.requests.find((one) => one.operation === 'attachment_allow')!.input as Record<string, string>;
          assert.deepEqual([request.account, request.message, request.part, request.agent], [account, spec.message, spec.files.ordinary!.part, agentId]);
          await q(page, `${box} li button`).fire('click');
          await page.until(() => page.document.querySelector(`${box} li button`) === null, 'the revoked permission is gone');
          await q(page, `${box} button[autofocus]`).fire('click');
          await page.until(() => page.document.querySelector(box) === null, 'the access dialog closed');
          assert.equal(page.document.activeElement, access);

          // Each file was asked of the mailbox the conversation was read in.
          const asked = page.requests.filter((one) => one.operation === 'attachment_get').map((one) => one.input as Record<string, string>);
          assert.ok(asked.every((input) => input.account === account && input.message === spec.message));
        } finally {
          delete proto.click;
        }
      });
    }
  } finally {
    ({ install, person, account } = kept);
    await files.close();
  }
});

test('ordinary Drafts shares Brief reply custody and retires only a confirmed terminal draft', async (t) => {
  const { thread, parent, hash, replySelector } = await linkedTimberReply();
  const drafts = mailHash({ place: 'drafts' });
  const row = `[data-mail-row="${thread}"] .mail-row-link`;
  const key = `brief-reply:${thread}:${parent.id}`;
  const inline = '[data-mail-write-inline] textarea';
  const dock = '[data-mail-write-dock] textarea';
  const count = async (operation: string): Promise<number> => (await install.fetch(`/__test/gmail-${operation}-count`)).json();
  const openReply = async (page: StandInPage) => {
    await page.until(() => page.document.querySelector(replySelector) !== null, 'the Brief offers the exact reply');
    await q(page, replySelector).fire('click');
  };
  for (const action of ['discard', 'send'] as const) {
    await t.test(action, async () => {
      const tabs = replyTabs();
      const [creates, sends] = await Promise.all([count('create'), count('send')]);
      const words = `Fictional timber confirmation before ${action}.`;
      let draft: unknown;
      await withMail(hash, { wide: true, ...tabs }, async ({ page }) => {
        const clock = composeClock();
        try {
          await openReply(page);
          await page.until(() => page.document.querySelector(inline) !== null, 'the Brief reply editor opened');
          await composeEdit(page, 'text', words);
          page.rewrite('draft_save', (answer) => { draft = answer.draft; return answer; });
          clock.fire(3000);
          await page.until(() => composeStatus(page) === 'Saved', 'the shared draft was saved');
          assert.equal(typeof draft, 'string');
          page.go(hash);
          await page.until(() => tabs.held.size === 0, 'the initial tab released the reply');
        } finally { clock.restore(); }
      });
      await withMail(drafts, { wide: true, ...tabs }, async ({ page }) => {
        await page.until(() => page.document.querySelector(row) !== null, 'the ordinary Drafts row is shown');
        const openRow = async () => { const link = q(page, row); await link.fire('click', { currentTarget: link }); };
        await tabs.locks.request(`${account}:${key}`, { ifAvailable: true }, async () => {
          await openRow();
          await page.idle();
          assert.match(q(page, '[data-notice-text]').textContent, /another tab/, 'the other tab owns this draft');
          assert.equal(page.document.querySelector(dock), null);
          assert.equal(page.requests.some(({ operation }) => operation === 'draft_discard'), false);
        });
        await openRow();
        await page.until(() => page.document.querySelector(dock) !== null, 'the ordinary Drafts editor owns the reply');
        assert.equal(q(page, dock).value, words);
        assert.ok(tabs.held.has(`${account}:${key}`));
        const clock = composeClock();
        try {
          if (action === 'send') {
            const send = composeSend(page);
            await page.until(() => !send.disabled, 'the send claim check finished');
            await send.fire('click');
            await q(page, '[data-mail-send-undo]').fire('click');
            assert.equal(q(page, dock).value, words);
            assert.ok(tabs.held.has(`${account}:${key}`), 'Undo restores the same editor custody');
            // The fake provider takes the send and the page loses the first answer.
            page.rewrite('mail_send', () => ({ result: 'unavailable' }));
            await composeSend(page).fire('click');
            clock.fire(10_000);
            await page.until(() => q(page, '[data-mail-send-notices]').textContent.includes('Gmail took the mail'), 'the exact send was checked');
          } else {
            await composeEdit(page, 'text', 'Keep the last unsent words.');
            await q(page, '[data-mail-write-discard]').fire('click');
            assert.equal(page.requests.some(({ operation }) => operation === 'draft_discard'), false);
            page.rewrite('draft_discard', (answer) => {
              assert.equal(answer.result, 'discarded');
              return { result: 'unavailable' };
            });
            await q(page, '[data-mail-write-confirm-discard]').fire('click');
            await page.until(() => q(page, 'dialog[open]').textContent.includes('could not confirm'), 'the page kept the unanswered discard');
            await q(page, 'dialog[open]').querySelectorAll('button').find(({ textContent }) => textContent === 'Cancel')!.fire('click');
            assert.equal(composeSend(page).disabled, true, 'an unanswered discard cannot admit a new send');
            page.go(hash);
          }
          await page.until(() => tabs.held.size === 0, 'the editor released the original Reply after the action');
        } finally { clock.restore(); }
      });
      if (action === 'send') {
        await withMail(hash, { wide: true, ...tabs }, async ({ page }) => {
          page.rewrite('send_status', () => ({ result: 'outcome_unknown', draft }), { when: (input) => input.draft === draft });
          await openReply(page);
          await page.until(() => q(page, '[data-notice-text]').textContent.includes('Could not verify'), 'absence and unknown status do not release Reply');
          assert.equal(page.document.querySelector(inline), null);
          assert.equal(await count('create'), creates + 1);
        });
      }
      await withMail(hash, { wide: false, ...tabs }, async ({ page }) => {
        const clock = composeClock();
        try {
          await openReply(page);
          await page.until(() => page.document.querySelector(inline) !== null, 'the exact Brief reply is available after positive proof');
          if (action === 'discard') {
            assert.equal(q(page, inline).value, 'Keep the last unsent words.');
            const check = page.requests.find(({ operation }) => operation === 'draft_discard')?.input as Record<string, unknown>;
            assert.deepEqual([check.account, check.draft, check.thread, check.parent, check.inspect_reply], [account, draft, thread, parent.id, 'check']);
            assert.equal(clock.count(3000), 0, 'kept words wait for a deliberate new save');
          } else assert.notEqual(q(page, inline).value, words);
          assert.equal(page.requests.some(({ operation }) => operation === 'draft_save' || operation === 'mail_send'), false);
          page.go(hash);
          await page.until(() => tabs.held.size === 0, 'the final Brief editor released custody');
        } finally { clock.restore(); }
      });
      assert.equal(await count('create'), creates + 1);
      assert.equal(await count('send'), sends + (action === 'send' ? 1 : 0));
    });
  }
});

test('Mail distinguishes and revokes one grant among two temporarily ineligible agents', async () => {
  const files = await startInstall({ pretendGoogle: true, testEntry: 'modules/host/test/helpers/file-entry.ts' });
  try {
    const owner = screen(files);
    assert.equal((await owner.call('password_set', { code: files.setupCode, password: madeUp('password') })).result, 'set');
    await connect(files, owner, { label: 'Work', ...pretendSetup(madeUp('secret')) }, PRETEND_ACCOUNTS.work);
    const mailbox = ((await owner.call('account_list')).accounts as { id: string }[])[0]!.id;
    const spec = (await (await files.fetch('/__test/files')).json()) as {
      thread: string; message: string; files: { ordinary: { part: string } };
    };
    const part = spec.files.ordinary.part;
    const target = { account: mailbox, message: spec.message, part };

    async function grant(name: string) {
      const created = await owner.call('agent_create', { name, level: 'prepare' });
      assert.equal(created.result, 'created');
      const agent = (created.agent as { id: string }).id;
      const issued = await owner.call('attachment_allow', { ...target, agent, expires_at: '2099-01-01T00:00:00.000Z' });
      assert.equal(issued.result, 'allowed');
      return { agent, permission: (issued.permission as { id: string }).id };
    }

    const away = await grant('Paused file recipient');
    const read = await grant('Read-only file recipient');
    assert.equal((await owner.call('agent_set', { agent: away.agent, on: false })).result, 'changed');
    assert.equal((await owner.call('agent_set', { agent: read.agent, level: 'read' })).result, 'changed');

    await withMail(`#/mail/thread/${spec.thread}?account=${mailbox}&place=primary`,
      { wide: false, on: { install: files, person: owner } }, async ({ page }) => {
        const access = `[data-mail-file-access="${part}"]`;
        await page.until(() => page.document.querySelector(access) !== null, 'the selected attachment');
        await q(page, access).fire('click');
        const box = '[data-mail-file-access-dialog]';
        await page.until(() => page.document.querySelectorAll(`${box} li`).length === 2, 'both current grants');
        assert.equal(page.document.querySelector(`${box} option[value="${away.agent}"]`), null);
        assert.equal(page.document.querySelector(`${box} option[value="${read.agent}"]`), null);
        assert.match(q(page, `${box} ul`).textContent, /Paused file recipient/);
        assert.match(q(page, `${box} ul`).textContent, /Read-only file recipient/);
        await q(page, `${box} [aria-label="Revoke access for Paused file recipient"]`).fire('click');
        await page.until(() => page.document.querySelectorAll(`${box} li`).length === 1, 'one grant remains');
        assert.equal((q(page, `${box} [type="submit"]`) as PageNode & { disabled?: boolean }).disabled, true);
        assert.equal(page.document.querySelector(`${box} [aria-label="Revoke access for Paused file recipient"]`), null);
        assert.ok(q(page, `${box} [aria-label="Revoke access for Read-only file recipient"]`));
        const remaining = await owner.call('attachment_permissions', target);
        assert.deepEqual((remaining.permissions as { id: string }[]).map(({ id }) => id), [read.permission]);
      });
  } finally {
    await files.close();
  }
});
