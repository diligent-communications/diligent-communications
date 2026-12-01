// The Mail tab on the stand-in page: the screen's own script on its own HTML,
// against a test install with the pretend Google and the pretend Gmail inside
// it, with a stand-in for the grid component and one for the browser's
// IndexedDB. What the locked frame itself does in a browser is checked by
// `frame-check.ts`, which a person runs; the contract says so.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, before, test } from 'node:test';
import type { Link } from '../../../contracts/link.ts';
import type { Matter } from '../../../contracts/matter.ts';
import { newMatterId, newMatterWrites } from '../../brief/src/brief.ts';
import { connect } from '../../connections/test/helpers/connect.ts';
import { PRETEND_ACCOUNTS, pretendSetup } from '../../connections/test/helpers/pretend-google.ts';
import { madeUp, startInstall } from '../../host/test/helpers/local-install.ts';
import type { Install } from '../../host/test/helpers/local-install.ts';
import { screen } from '../../host/test/helpers/ways.ts';
import type { Screen } from '../../host/test/helpers/ways.ts';
import { linkWrite, newLinkId } from '../../links/src/links.ts';
import { newMessageId, noticeWrite } from '../../sources/src/sources.ts';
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

type Row = { id: string; values: Record<string, string>; nodes: Record<string, PageNode[]>; className: string };

// A stand-in for the grid component, as far as the Mail tab uses it: it fills
// the slots in its own root, and paints each row's own nodes.
function stubGrid() {
  // `hold` makes the next render wait until released, then answer `answer`
  // without painting anything.
  const made = { rendered: 0, rows: [] as Row[], held: null as null | { arrive(): void; gate: Promise<void>; answer: boolean } };
  const hold = (answer: boolean) => {
    let arrive!: () => void;
    let release!: () => void;
    const reached = new Promise<void>((resolve) => (arrive = resolve));
    const gate = new Promise<void>((resolve) => (release = resolve));
    made.held = { arrive, gate, answer };
    return { reached, release };
  };
  const component = {
    create(document: PageNode & { createElement(tag: string): PageNode }, options: { root: PageNode; table: string }) {
      return {
        mount() {
          for (const host of options.root.querySelectorAll('[data-grid-host]')) {
            const table = document.createElement('div');
            table.setAttribute('class', `stub-table stub-${options.table}`);
            host.append(table);
          }
          return Promise.resolve(true);
        },
        async render(rows: Record<string, Row[]>) {
          const held = made.held;
          if (held !== null) {
            made.held = null;
            held.arrive();
            await held.gate;
            return held.answer;
          }
          made.rendered += 1;
          made.rows = rows.mail ?? [];
          options.root.querySelector('.stub-table')?.replaceChildren(
            ...(rows.mail ?? []).map((row) => {
              const line = document.createElement('div');
              line.setAttribute('class', `stub-row ${row.className}`);
              line.append(...Object.values(row.nodes).flat());
              return line;
            }),
          );
          return true;
        },
        destroy() {},
      };
    },
  };
  return { component, made, hold };
}

type Opened = { page: StandInPage; idb: ReturnType<typeof standInIndexedDB>; grid: ReturnType<typeof stubGrid>; tabs: ReturnType<typeof otherTabs> };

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

async function withMail(hash: string, options: { wide: boolean; idb?: ReturnType<typeof standInIndexedDB> }, body: (opened: Opened) => Promise<void>): Promise<void> {
  const idb = options.idb ?? standInIndexedDB();
  const tabs = otherTabs();
  const grid = stubGrid();
  const page = await openPage({
    html,
    script,
    hash,
    origin: install.origin,
    headers: () => ({ origin: install.origin, 'sec-fetch-site': 'same-origin', cookie: Array.from(person.cookies, ([name, value]) => `${name}=${value}`).join('; ') }),
    media: (query) => (query === '(min-width: 1000px)' ? options.wide : query === '(max-width: 600px)' ? !options.wide : false),
    window: { DilliGrid: grid.component, indexedDB: idb, BroadcastChannel: tabs.Channel },
  });
  let failed: { error: unknown } | null = null;
  try {
    await body({ page, idb, grid, tabs });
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

const subjects = (page: StandInPage): string[] => page.document.querySelectorAll('.stub-row .mail-subject-words').map((node) => node.textContent);
const status = (page: StandInPage): string => q(page, '[data-mail-status-text]').textContent;
const mailHash = (params: Record<string, string>, thread?: string) => `#/mail${thread === undefined ? '' : `/thread/${thread}`}?${new URLSearchParams({ account, ...params })}`;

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
    assert.equal(q(page, '[data-mail-status]').hidden, false, "the Mail tab's own status bar");
    assert.equal(q(page, '[data-status-bar]').hidden, true, "the Brief's is not shown");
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
  await withMail(mailHash({ place: 'primary' }), { wide: true }, async ({ page }) => {
    await page.until(() => status(page).startsWith('Up to date with Gmail'), 'Primary read from Gmail');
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
  await withMail(mailHash({ place: 'primary' }, 'pt-work-timber'), { wide: true }, async ({ page }) => {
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
    for (const selector of ['[data-mail-places]', '[data-mail-thread]', '[data-mail-fallback]']) {
      assert.equal(q(page, selector).children.length, 0, selector);
    }
    assert.equal(page.document.querySelectorAll('.stub-row').length, 0, 'no row');
    assert.equal(q(page, '[data-mail-status]').hidden, true);
    assert.equal(q(page, '[data-mail-status-text]').textContent, '');
  });
  assert.equal((await person.call('sign_in', { password })).result, 'signed_in');
});

test('an answer that no one is signed in wipes the store too, even one an earlier page kept', async () => {
  const keptCookies = new Map(person.cookies);
  person.cookies.clear();
  try {
    // On Mail, which opens the store first, and on the Brief, which never
    // opens it: the store an earlier page kept is deleted either way.
    for (const hash of ['#/mail', '#/']) {
      const idb = standInIndexedDB();
      idb.databases.set('diligent-mail', new Map([['row\u0000a\u0000t', { id: 'row\u0000a\u0000t' }]]));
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

test('on a phone each conversation is a two-line row: who and when, then the subject and snippet; the places fold away so the rows come first', async () => {
  await withMail(mailHash({ place: 'primary' }), { wide: false }, async ({ page, grid }) => {
    await page.until(() => subjects(page).length > 0, 'the rows');
    assert.equal((q(page, '[data-mail-places-box]') as unknown as { open: boolean }).open, false);
    const row = grid.made.rows.find((one) => one.id === 'pt-work-timber')!;
    const [cell] = row.nodes.subject!;
    assert.ok(cell!.classList.contains('mail-two'));
    assert.equal(cell!.querySelector('.mail-who')!.textContent, 'Timber Yard');
    assert.notEqual(cell!.querySelector('.mail-when')!.textContent, '');
    assert.equal(cell!.querySelector('.mail-subject-words')!.textContent, 'Your timber order is confirmed');
  });
});

test('a conversation linked to a matter shows the matter, as a link to it, even on a page this device holds', async () => {
  const now = new Date();
  const matter: Matter = { id: newMatterId(), version: 1, kind: 'reply', lane: 'jobs', title: 'Fence deposit', next_action: 'Pay it', owed_by: 'you', summary: 'The deposit.', latest_update: 'Asked.', timing: 'This week', state: 'open', snoozed_until: null, main_action: 'reply', notes: '', due: null, set_by_you: [] };
  const message = { id: newMessageId(), kind: 'mail' as const, account, provider_id: 'pv-fence-link', thread: 'pt-work-fence', happened_at: now.toISOString(), noticed_at: now.toISOString(), hints: [], reachable: 'yes' as const, outcome: null, reason: null, outcome_by: null, outcome_at: null, run: null };
  const link: Link = { id: newLinkId(), kind: 'message', matter: matter.id, message: message.id, person: null, state: 'active', made_by: 'you', made_at: now.toISOString(), accepted_by: null, accepted_at: null, removed_by: null, removed_at: null, quote: 'The deposit.', sender: 'Ines', sent_at: now.toISOString() };
  await withMail(mailHash({ place: 'all' }), { wide: true }, async ({ page, grid }) => {
    // All Mail is read from Gmail and kept here, before the conversation is linked.
    await page.until(() => status(page).startsWith('Up to date with Gmail') && grid.made.rows.some((row) => row.id === 'pt-work-fence'), 'All Mail read');
    await page.idle();
    const database = await install.database();
    for (const write of [...newMatterWrites(matter, 'you', now), noticeWrite(message), linkWrite(link)]) {
      await database.prepare(write.sql).bind(...write.values).run();
    }
    page.go(mailHash({ place: 'primary' }));
    await page.until(() => status(page).startsWith('Up to date with Gmail') && q(page, '[data-mail-place-title]').textContent === 'Primary', 'Primary');
    // Back to All Mail: nothing changed in Gmail, so its page comes from this
    // device, and the matter is still asked for.
    const listed = page.hold('mail_list', 1_500);
    page.go(mailHash({ place: 'all' }));
    await page.until(() => grid.made.rows.some((row) => row.id === 'pt-work-fence' && row.values.matter === 'Fence deposit'), 'the matter on its row');
    await assert.rejects(listed.reached, 'All Mail not asked for again');
    const row = grid.made.rows.find((one) => one.id === 'pt-work-fence')!;
    // A wide screen keeps the column of places open.
    assert.equal((q(page, '[data-mail-places-box]') as unknown as { open: boolean }).open, true);
    const anchor = row.nodes.matter![0]!.querySelector('a')!;
    assert.equal(anchor.getAttribute('href'), `#/matter/${matter.id}`);
    assert.equal(anchor.textContent, 'Fence deposit');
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
    await q(page, 'form[data-operation="sign_out"]').fire('submit');
    await page.until(() => tabs.told.some((one) => (one as { kind: string }).kind === 'signed-out'), 'the other tabs told');
    await page.idle();
  });
  assert.equal((await person.call('sign_in', { password })).result, 'signed_in');
});

test('a tab told that another signed out lets go of its mail at once and writes nothing more', async () => {
  await withMail(mailHash({ place: 'primary' }), { wide: true }, async ({ page, idb, tabs }) => {
    await page.until(() => status(page).startsWith('Up to date with Gmail') && subjects(page).length > 0, 'Primary');
    await page.idle();
    // A read of this tab is on its way when the other tab deletes the store and says so.
    const held = page.hold('mail_changes');
    await page.windowEvent('focus', {});
    await held.reached;
    idb.databases.delete('diligent-mail');
    // Drawn again, this tab finds no sign-in to keep mail for.
    page.rewrite('whoami', (answer) => ({ ...answer, signin: null }));
    tabs.say({ kind: 'signed-out' });
    assert.equal(subjects(page).length, 0, 'its rows taken off the screen at once');
    held.release();
    await page.idle();
    assert.equal(idb.databases.has('diligent-mail'), false, 'no store made again by what this tab had on its way');
  });
});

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
      assert.equal(page.document.querySelectorAll('.mail-matter a').length, 0, "none of Work's matters");
      paused.release();
      await page.until(() => status(page).startsWith('Up to date with Gmail'), 'Home');
      await page.idle();
    });
  } finally {
    assert.equal((await person.call('account_disconnect', { account: home, request_id: crypto.randomUUID() })).result, 'disconnected');
  }
});

test('a draw replaced while the grid was drawing tears nothing down: the next view draws in the grid', async () => {
  await withMail(mailHash({ place: 'primary' }), { wide: true }, async ({ page, grid }) => {
    await page.until(() => status(page).startsWith('Up to date with Gmail') && subjects(page).length > 0, 'Primary');
    await page.idle();
    // The next draw is held, and then fails; meanwhile another place is opened.
    const held = grid.hold(false);
    page.go(mailHash({ place: 'updates' }));
    await held.reached;
    page.go(mailHash({ place: 'label:Label_billing' }));
    held.release();
    await page.until(() => q(page, '[data-mail-place-title]').textContent === 'Billing' && subjects(page).length === 2, "Billing's rows in the grid");
    await page.idle();
    assert.equal(q(page, '[data-mail-fallback]').children.length, 0, 'not the plain list');
    assert.equal(subjects(page).length, 2);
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
  await withMail('#/held', { wide: true, idb }, async ({ page, tabs }) => {
    await paused.reached;
    // Another tab signs out while this one's claim is under way.
    page.rewrite('whoami', (answer) => ({ ...answer, signin: null }), { times: Infinity });
    tabs.say({ kind: 'signed-out' });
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
