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
  const made = { rendered: 0, rows: [] as Row[] };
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
        render(rows: Record<string, Row[]>) {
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
          return Promise.resolve(true);
        },
        destroy() {},
      };
    },
  };
  return { component, made };
}

type Opened = { page: StandInPage; idb: ReturnType<typeof standInIndexedDB>; grid: ReturnType<typeof stubGrid> };

async function withMail(hash: string, options: { wide: boolean; idb?: ReturnType<typeof standInIndexedDB> }, body: (opened: Opened) => Promise<void>): Promise<void> {
  const idb = options.idb ?? standInIndexedDB();
  const grid = stubGrid();
  const page = await openPage({
    html,
    script,
    hash,
    origin: install.origin,
    headers: () => ({ origin: install.origin, 'sec-fetch-site': 'same-origin', cookie: Array.from(person.cookies, ([name, value]) => `${name}=${value}`).join('; ') }),
    media: (query) => (query === '(min-width: 1000px)' ? options.wide : query === '(max-width: 600px)' ? !options.wide : false),
    window: { DilliGrid: grid.component, indexedDB: idb },
  });
  let failed: { error: unknown } | null = null;
  try {
    await body({ page, idb, grid });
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
    await page.until(() => status(page).startsWith('Up to date with Gmail'), 'the page read from Gmail');
    await page.idle();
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
    // The reading ahead also listed the other places once the page was quiet.
    assert.ok(kept(idb, 'place').some((record) => record.key === 'label:Label_billing'), 'the label was read ahead');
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
    const held = page.hold('mail_list');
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

test('a conversation with formatted mail: the locked frame, pictures off until a tap, and only the frame this page made is handed the mail', async () => {
  await withMail(mailHash({ place: 'primary' }, 'pt-work-timber'), { wide: true }, async ({ page }) => {
    await page.until(() => page.document.querySelector('iframe.mail-frame') !== null, 'the frame');
    const frame = q(page, 'iframe.mail-frame');
    assert.equal(frame.getAttribute('sandbox'), 'allow-scripts allow-popups allow-popups-to-escape-sandbox');
    assert.equal(frame.getAttribute('src'), '/mail-frame');
    assert.equal(frame.getAttribute('referrerpolicy'), 'no-referrer');
    assert.equal(frame.getAttribute('srcdoc'), null);
    assert.equal(q(page, '[data-mail-pictures-line]').textContent, 'Outside pictures are off.');
    // The mail's HTML is nowhere in the page: not its words, not its markup.
    assert.equal(page.document.textContent.includes('Timber order confirmed'), false);
    assert.equal(q(page, '[data-view="mail"]').querySelectorAll('script').length, 0);
    // The frame says it is ready: it is handed the mail, base64url with its character set, and nothing else.
    const posted: unknown[] = [];
    (frame as unknown as { contentWindow: unknown }).contentWindow = { postMessage: (message: unknown, origin: string) => posted.push([message, origin]) };
    await page.windowEvent('message', { source: {}, data: { from: 'diligent-mail-frame', kind: 'ready' } });
    assert.deepEqual(posted, [], 'a message from any other window is not heard');
    await page.windowEvent('message', { source: (frame as unknown as { contentWindow: unknown }).contentWindow, data: { from: 'diligent-mail-frame', kind: 'ready' } });
    assert.equal(posted.length, 1);
    const [message, origin] = posted[0] as [{ to: string; data: string; charset: string }, string];
    assert.equal(origin, '*');
    assert.equal(message.to, 'diligent-mail-frame');
    assert.equal(message.charset, 'UTF-8');
    assert.ok(Buffer.from(message.data, 'base64url').toString('utf8').includes('Timber order confirmed'));
    // What its rules held back is said beside it, and its height set as an attribute.
    await page.windowEvent('message', { source: (frame as unknown as { contentWindow: unknown }).contentWindow, data: { from: 'diligent-mail-frame', kind: 'shown', height: 412, pictures: 2, blocked: 3 } });
    assert.equal(q(page, '[data-mail-pictures-line]').textContent, 'Outside pictures are off. 3 held back.');
    assert.equal(frame.getAttribute('height'), '420');
    // The tap: the frame is made again from the page whose rules let outside pictures in, for this mail only.
    await q(page, '[data-mail-pictures-on]').fire('click');
    const again = q(page, 'iframe.mail-frame');
    assert.notEqual(again, frame);
    assert.equal(again.getAttribute('src'), '/mail-frame-pictures');
    assert.equal(q(page, '[data-mail-pictures-line]').textContent, 'Outside pictures are on for this mail.');
    assert.equal(page.document.querySelector('[data-mail-pictures-on]'), null);
    // Another conversation starts with pictures off again.
    page.go(mailHash({ place: 'primary' }, 'pt-work-fence'));
    await page.until(() => (page.document.querySelector('.mail-thread-subject')?.textContent ?? 'Your timber order is confirmed') !== 'Your timber order is confirmed', 'the other conversation');
    await page.idle();
    page.go(mailHash({ place: 'primary' }, 'pt-work-timber'));
    await page.until(() => page.document.querySelector('iframe.mail-frame') !== null, 'the frame again');
    assert.equal(q(page, 'iframe.mail-frame').getAttribute('src'), '/mail-frame');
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
    const held = page.hold('thread_get');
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
    const late = page.hold('thread_get');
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
