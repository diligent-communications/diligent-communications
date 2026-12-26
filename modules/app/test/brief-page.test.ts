// The Brief and a matter, drawn by the screen's own script on the screen's
// own HTML, against a test install, on the stand-in page of
// `helpers/stand-in-page.ts`. What is tested here is what the script does
// when answers come back late or out of order, when the grid component cannot
// start, when Done is pressed on a matter's own page, and when the person signs
// out. Each test opens a page of its own, on a wide screen or a phone, and
// closes it. The last test signs the person out.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, before, test } from 'node:test';
import type { BriefLine } from '../../../contracts/brief-line.ts';
import type { Link } from '../../../contracts/link.ts';
import type { Matter } from '../../../contracts/matter.ts';
import type { Answer } from '../../../contracts/operation.ts';
import { startBriefInstall } from '../../brief/test/helpers/brief-install.ts';
import { loadMadeUpBrief } from '../../brief/test/helpers/made-up.ts';
import type { BriefInstall } from '../../brief/test/helpers/brief-install.ts';
import { connect } from '../../connections/test/helpers/connect.ts';
import { PRETEND_ACCOUNTS, pretendSetup } from '../../connections/test/helpers/pretend-google.ts';
import { madeUp, startInstall } from '../../host/test/helpers/local-install.ts';
import { agentConnection, commandLine, screen } from '../../host/test/helpers/ways.ts';
import { linkWrite, newLinkId } from '../../links/src/links.ts';
import { newAgent, sortAll } from '../../sorting/test/helpers/pretend-agent.ts';
import { loadMails } from '../../sources/test/helpers/pretend-mailbox.ts';
import { LATER } from '../../sources/test/helpers/pretend-mails.ts';
import { openPage } from './helpers/stand-in-page.ts';
import type { PageEvent, PageNode, StandInPage } from './helpers/stand-in-page.ts';
import { loadBriefSources } from './helpers/brief-sources.ts';

const publicFolder = path.join(import.meta.dirname, '..', 'public');
const script = pathToFileURL(path.join(publicFolder, 'app.js'));
let it: BriefInstall;
let html: string;
let limit: number;
let screenScript: { GRID_START_LIMIT: number; FIT_LIMIT: number; DOUBLE_PRESS: number; waitWords(since: string, now: Date): string; SOURCE_WORDS: Record<string, string>; WAITING_LINE: string; SHEET_WORDS: Record<string, string> };

before(async () => {
  it = await startBriefInstall();
  html = await readFile(path.join(publicFolder, 'index.html'), 'utf8');
  screenScript = (await import(script.href)) as typeof screenScript;
  limit = screenScript.GRID_START_LIMIT;
});

after(async () => {
  await it?.close();
});

// A stand-in for the grid component, as the page's window would hold it. It
// puts a table in each host and a control in the toolbar when it mounts, as
// the component does, and draws each row it is given into its kind's table.
// Its destroy leaves all of that where it is, so what takes it off the page
// is the screen's own clearing. `mount` and `render` say what each answers.
// A row is drawn with its matter's cell and its Done. It draws the rows when
// it is handed them, or, with `late`, only when `render` calls `paint`.
// `drawn` keeps the titles of the rows each render was handed.
// `seen`, when given, is told each set of rows the grid is handed, with the
// options it was made with. `rows` keeps the last set handed to it.
type Behaviour = { mount(): unknown; render(paint: () => void): unknown; late?: boolean; seen?(rows: Record<string, Row[]>, options: GridOptions): void };
type Row = { id: string; values: Record<string, string>; nodes: Record<string, PageNode[]> & { matter: PageNode[]; done: PageNode[] } };
type GridOptions = {
  savedLayout: { load(): unknown; save(layout: unknown): void; update(layout: unknown): void };
  columns: { key: string; title?: string; required?: boolean; width?: number }[];
  defaultView: { columns: { key: string; width?: number; hidden?: boolean }[] };
  root?: PageNode;
};

function stubGrid(behaviour: Behaviour) {
  const made = { created: 0, destroyed: 0, rendered: 0, drawn: [] as string[][], rows: {} as Record<string, Row[]> };
  const component = {
    create(document: PageNode & { createElement(tag: string): PageNode }, options: GridOptions) {
      made.created += 1;
      return {
        mount() {
          // As the component does, it fills only the slots inside its own root.
          const root = options.root ?? document;
          for (const host of root.querySelectorAll('[data-grid-host]')) {
            const table = document.createElement('div');
            table.setAttribute('class', 'stub-table');
            host.append(table);
          }
          const control = document.createElement('button');
          control.setAttribute('class', 'dg-mini');
          control.textContent = 'Columns';
          root.querySelector('[data-grid-toolbar]')!.append(control);
          return behaviour.mount();
        },
        render(rows: Record<string, Row[]>) {
          made.rendered += 1;
          made.rows = rows;
          behaviour.seen?.(rows, options);
          made.drawn.push(Object.values(rows).flatMap((list) => list.map((row) => row.nodes.matter[0]!.querySelector('.row-title')!.textContent)));
          const paint = (): void => {
            for (const [kind, list] of Object.entries(rows)) {
              document.querySelector(`[data-grid-host="${kind}"] .stub-table`)?.replaceChildren(
                ...list.map((row) => {
                  const line = document.createElement('div');
                  // A row is a `.tabulator-row`, as the component's own is.
                  line.setAttribute('class', 'stub-row tabulator-row');
                  line.append(...row.nodes.matter, ...(row.nodes.next ?? []), ...row.nodes.done);
                  return line;
                }),
              );
            }
          };
          if (behaviour.late !== true) {
            paint();
          }
          return behaviour.render(paint);
        },
        destroy() {
          made.destroyed += 1;
        },
      };
    },
  };
  return { component, made };
}

const WORKS: Behaviour = { mount: () => Promise.resolve(true), render: () => Promise.resolve(true) };

// Opens the page at `hash` on a screen wide enough for the matter panel or a phone,
// with the stand-in grid or with none, runs `body`, and closes the page.
// A test that signs out gives an install of its own, as `on`, so the others
// keep their session.
type OnPage = Pick<BriefInstall, 'install' | 'onScreen'>;

async function withPage(
  hash: string,
  options: { wide: boolean; grid?: ReturnType<typeof stubGrid>; on?: OnPage; window?: Record<string, unknown>; keepCookies?: boolean },
  body: (page: StandInPage) => Promise<void>,
): Promise<void> {
  const on = options.on ?? it;
  const page = await openPage({
    html,
    script,
    hash,
    origin: on.install.origin,
    headers: () => ({
      origin: on.install.origin,
      'sec-fetch-site': 'same-origin',
      cookie: Array.from(on.onScreen.cookies, ([name, value]) => `${name}=${value}`).join('; '),
    }),
    media: (query) => (['(min-width: 1000px)', '(min-width: 1152px)'].includes(query) ? options.wide : query === '(max-width: 600px)' ? !options.wide : false),
    window: { ...(options.grid === undefined ? {} : { DilliGrid: options.grid.component }), ...options.window },
    // With `keepCookies`, a session the page itself begins is the one its
    // later requests carry, as in a browser.
    ...(options.keepCookies === true ? { cookies: (setCookies: string[]) => keepCookies(on.onScreen.cookies, setCookies) } : {}),
  });
  // A failure of the test's own is the one reported, even when closing the
  // page then fails too.
  let failed: { error: unknown } | null = null;
  try {
    await body(page);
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

// Keeps the cookies an answer set in `jar`, as a browser would: a cookie
// set with Max-Age=0 is taken away.
function keepCookies(jar: Map<string, string>, setCookies: string[]): void {
  for (const header of setCookies) {
    const [pair, ...attributes] = header.split(';').map((part) => part.trim());
    const [name, ...value] = (pair ?? '').split('=');
    if (attributes.some((attribute) => attribute.toLowerCase() === 'max-age=0')) {
      jar.delete(name!);
    } else {
      jar.set(name!, value.join('='));
    }
  }
}

// Waits until `check` holds, asking the install again every few milliseconds.
async function eventually(check: () => Promise<boolean>, what: string, within = 60_000): Promise<void> {
  const started = Date.now();
  while (!(await check())) {
    if (Date.now() - started > within) {
      throw new Error(`Waited ${within / 1000} seconds for ${what}.`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function matterNow(id: string): Promise<Matter> {
  return (await it.atCommandLine.call('matter_get', { matter: id })).matter as Matter;
}

const q = (page: StandInPage, selector: string): PageNode => {
  const found = page.document.querySelector(selector);
  assert.ok(found !== null, `the page has ${selector}`);
  return found;
};

const fallbackTitles = (page: StandInPage): string[] => page.document.querySelectorAll('.fallback-row').map((row) => row.querySelector('a')!.textContent);

// The hosts and the toolbar hold nothing of a grid.
function gridGone(page: StandInPage): void {
  for (const host of page.document.querySelectorAll('[data-grid-host]')) {
    assert.equal(host.children.length, 0, `the ${host.getAttribute('data-grid-host')} host is empty`);
  }
  assert.equal(q(page, '[data-grid-toolbar]').children.length, 0, 'the toolbar is empty');
}

const NEVER = (): Promise<never> => new Promise(() => {});

const FAILING: { name: string; behaviour: Behaviour; slow?: boolean }[] = [
  { name: 'its mount answers false', behaviour: { mount: () => Promise.resolve(false), render: () => Promise.resolve(true) } },
  { name: 'its mount fails', behaviour: { mount: () => Promise.reject(new Error('A mount that failed.')), render: () => Promise.resolve(true) } },
  {
    name: 'its mount throws',
    behaviour: {
      mount: () => {
        throw new Error('A mount that threw.');
      },
      render: () => Promise.resolve(true),
    },
  },
  { name: 'its mount never answers', behaviour: { mount: NEVER, render: () => Promise.resolve(true) }, slow: true },
  { name: 'its draw fails', behaviour: { mount: () => Promise.resolve(true), render: () => Promise.reject(new Error('A draw that failed.')) } },
  { name: 'its draw answers false', behaviour: { mount: () => Promise.resolve(true), render: () => Promise.resolve(false) } },
  { name: 'its draw never answers, as when its tables are never built', behaviour: { mount: () => Promise.resolve(true), render: NEVER }, slow: true },
];

for (const { name, behaviour, slow } of FAILING) {
  test(`the grid is taken down and only the plain list is shown when ${name}`, async () => {
    const grid = stubGrid(behaviour);
    await withPage('#/', { wide: true, grid }, async (page) => {
      const started = Date.now();
      await page.until(() => page.document.querySelectorAll('.fallback-row').length > 0, 'the Brief drawn as the plain list');
      if (slow === true) {
        assert.ok(Date.now() - started >= limit - 50, 'it waited for the grid until the limit');
      }
      assert.ok(limit <= 5000, 'the grid has at most five seconds to start');
      const state = q(page, '[data-brief-state]');
      assert.deepEqual([state.hidden, state.textContent], [false, 'The grid could not start. Each matter is listed below.']);
      assert.equal(grid.made.created, 1);
      assert.equal(grid.made.destroyed, 1, 'the grid was destroyed');
      gridGone(page);
      assert.equal(page.document.querySelectorAll('.stub-table').length, 0);
      // Once down, it stays down: the next draw is the plain list at once.
      const shown = fallbackTitles(page);
      page.go('#/?show=waiting');
      await page.until(() => fallbackTitles(page).join() !== shown.join(), 'Waiting drawn as the plain list');
      assert.equal(grid.made.created, 1, 'no second grid was made');
      gridGone(page);
    });
  });
}

test('a grid that starts and draws is shown, with no plain list beside it', async () => {
  const grid = stubGrid(WORKS);
  await withPage('#/', { wide: true, grid }, async (page) => {
    await page.until(() => page.document.querySelectorAll('.stub-row').length > 0, 'the rows drawn in the grid');
    await page.idle();
    assert.equal(page.document.querySelectorAll('.fallback-row').length, 0);
    assert.equal(q(page, '[data-brief-state]').hidden, true);
    assert.equal(grid.made.destroyed, 0);
  });
});

test('on a wide screen, selecting another row empties the details at once, and an answer for a row selected before is let go: the details and Save act on the row selected last', async () => {
  const [first, second, third] = [it.brief.matters.lumber!, it.brief.matters.deposit!, it.brief.matters.water!];
  const before = (await matterNow(second)).title;
  await withPage('#/', { wide: true }, async (page) => {
    const panel = q(page, '[data-panel-matter]');
    await page.until(() => page.document.querySelectorAll('.fallback-row').length > 0, 'the Brief');
    page.go(`#/matter/${first}`);
    await page.until(() => panel.getAttribute('data-shows') === first, 'the first matter beside the grid');
    assert.ok(panel.querySelector('button[aria-label="Edit title"]') !== null);

    // The second row is selected, and its matter is slow to come.
    const held = page.hold('matter_get');
    page.go(`#/matter/${second}`);
    assert.equal(panel.children.length, 0, 'no control of the first matter is left while the second loads');
    assert.equal(panel.querySelector('button[aria-label="Edit title"]'), null);
    await held.reached;

    // A third is selected, and comes first.
    page.go(`#/matter/${third}`);
    await page.until(() => panel.getAttribute('data-shows') === third, 'the third matter beside the grid');
    held.release();
    await page.idle();
    assert.equal(panel.getAttribute('data-shows'), third, 'the late answer was let go');
    assert.equal(panel.querySelector('.field-title .field-value')!.textContent, (await matterNow(third)).title);

    // Save acts on the matter shown.
    await panel.querySelector('button[aria-label="Edit title"]')!.fire('click');
    const control = panel.querySelector('.field-edit [aria-label="Title"]')!;
    control.value = 'Water bill for November, checked';
    await control.fire('input');
    await panel.querySelector('form')!.fire('submit');
    await eventually(async () => (await matterNow(third)).title === 'Water bill for November, checked', 'the title saved');
    assert.equal((await matterNow(second)).title, before, 'the matter selected before is unchanged');
    await page.idle();
  });
});

test('an answer for the Brief asked for before is let go: Waiting asked for, then the Brief, the Brief is what is drawn', async () => {
  await withPage('#/', { wide: true }, async (page) => {
    await page.until(() => page.document.querySelectorAll('.fallback-row').length > 0, 'the Brief');
    const brief = fallbackTitles(page);
    const money = q(page, '[data-kind-section="money"] [data-fallback]');
    const held = page.hold('brief_list');
    page.go('#/?show=waiting');
    await held.reached;
    const drawings = money.replaced;
    page.go('#/');
    await page.until(() => money.replaced > drawings, 'the Brief drawn again');
    held.release();
    await page.idle();
    assert.equal(q(page, '[data-brief-title]').textContent, 'The Brief');
    assert.deepEqual(fallbackTitles(page), brief);
    assert.equal(fallbackTitles(page).includes('Refund for the returned tile saw'), false, 'no matter marked waiting is drawn');
  });
});

test('the plain list keeps Waiting behind a matter opened from Waiting, and a filter that hides every row says so', async () => {
  await withPage('#/?show=waiting', { wide: true }, async (page) => {
    await page.until(() => page.document.querySelectorAll('.fallback-row').length > 0, 'Waiting');
    const links = page.document.querySelectorAll('.fallback-row a').map((link) => link.getAttribute('href'));
    assert.deepEqual(links.sort(), [`#/matter/${it.brief.matters.glass!}?show=waiting`, `#/matter/${it.brief.matters.refund!}?show=waiting`].sort());

    const filter = q(page, '[data-filter]');
    filter.value = 'words no matter holds';
    await filter.fire('input');
    await page.until(() => q(page, '[data-brief-state]').textContent === 'No matter here holds those words.', 'the line for a filter that hides every row');
    assert.equal(q(page, '[data-brief-state]').hidden, false);
    assert.equal(q(page, '[data-kinds]').hidden, true);
    assert.equal(q(page, '[data-filter-count]').textContent, 'Showing 0 of 2');
    // The line is where the rows were, and what is above it stays: the
    // views, the filter being typed in, and Save view and Add field.
    assert.ok(page.document.querySelector('[data-scroll="rows"] [data-brief-state]') !== null, 'the line is in the place of the rows');
    for (const above of ['[data-views-bar]', '[data-brief-tools]', '[data-brief-actions]']) {
      assert.equal(q(page, above).hidden, false, `${above} stays`);
      assert.equal(page.document.querySelector(`[data-scroll="rows"] ${above}`), null, `${above} is not in what scrolls`);
    }

    filter.value = 'refund';
    await filter.fire('input');
    await page.until(() => q(page, '[data-brief-state]').hidden, 'the rows shown again');
    assert.equal(q(page, '[data-filter-count]').textContent, 'Showing 1 of 2');
    await page.idle();
  });
});

// Done on a matter's own page, as on a phone, then Undo from its notice. The
// matter goes back as it was: open, marked waiting, or snoozed to a time
// still to come.
for (const [label, setUp] of [
  ['open', async () => {}],
  ['marked waiting', async (id: string) => void (await it.atCommandLine.call('matter_set_state', { matter: id, to: 'waiting' }))],
  ['snoozed to a time still to come', async (id: string) => void (await it.atCommandLine.call('matter_set_state', { matter: id, to: 'snoozed', until: new Date(Date.now() + 3 * 86_400_000).toISOString() }))],
] as const) {
  test(`on a phone, Done on a matter's page shows the notice with Undo, and Undo puts a matter ${label} back as it was`, async () => {
    const id = it.brief.matters.registration!;
    await setUp(id);
    const was = await matterNow(id);
    await withPage(`#/matter/${id}`, { wide: false }, async (page) => {
      const box = q(page, '[data-matter]');
      await page.until(() => box.getAttribute('data-shows') === id, "the matter's page");
      const done = box.querySelector('.state-row button')!;
      assert.equal(done.textContent, 'Done');
      await done.fire('click');
      const notice = q(page, '[data-notice]');
      await page.until(() => !notice.hidden && q(page, '[data-notice-text]').textContent === `Done: ${was.title}.`, 'the Done notice');
      assert.equal((await matterNow(id)).state, 'done');
      const undo = q(page, '[data-notice-undo]');
      assert.equal(undo.hidden, false, 'the notice offers Undo');
      undo.focus();
      await undo.fire('click');
      await eventually(async () => (await matterNow(id)).state === was.state, 'the matter put back');
      const now = await matterNow(id);
      assert.deepEqual([now.state, now.snoozed_until], [was.state, was.snoozed_until]);
      await page.idle();
      // The restored matter's ordinary Done, not Try again, continues.
      assert.notEqual(page.document.activeElement, q(page, '[data-retry]'), 'focus leaves Try again');
      assert.equal(page.document.activeElement, box.querySelector('.brief-done'), 'focus continues at the restored matter action');
    });
    await it.atCommandLine.call('matter_set_state', { matter: id, to: 'open' });
  });
}

test('Brief history opens from Settings and a stale compact Restore protects a newer decision', async () => {
  const id = it.brief.matters.registration!;
  const detailRoute = `#/matter/${id}?show=history`;
  const original = await matterNow(id);
  await it.atCommandLine.call('matter_set_state', { matter: id, to: 'dismissed' });
  const dismissed = await matterNow(id);
  try {
    await withPage('#/settings?part=activity', { wide: true, grid: stubGrid(WORKS) }, async (desktop) => {
      const historyLink = q(desktop, '[data-view="settings"] a[href="#/?show=history"]');
      desktop.go(historyLink.getAttribute('href')!);
      const row = () => desktop.document.querySelectorAll('.stub-row').find((one) => one.querySelector('.row-title')?.getAttribute('href') === detailRoute);
      await desktop.until(() => row() !== undefined, 'the dismissed matter in Brief history');
      assert.equal(q(desktop, '[data-brief-title]').textContent, 'Brief history');
      assert.equal(row()!.querySelector('.cell-done')?.textContent, 'Dismissed');
      assert.equal(row()!.querySelector('[data-done-for]'), null, 'the history row offers no Done write');
      assert.ok(desktop.requests.some(({ operation, input }) => operation === 'brief_list' && (input as { show?: string }).show === 'history'));
      desktop.go(row()!.querySelector('.row-title')!.getAttribute('href')!);
      const deskDetail = q(desktop, '[data-panel-matter]');
      await desktop.until(() => deskDetail.querySelector('[data-restore]') !== null, 'desktop Restore');

      await deskDetail.querySelector('[data-restore]')!.fire('click');
      await desktop.until(() => deskDetail.querySelector('.badge-open') !== null && row() === undefined, 'desktop Restore updates History');
      assert.equal((await matterNow(id)).state, 'open');
      const sent = desktop.requests.filter(({ operation }) => operation === 'matter_set_state');
      assert.equal(sent.length, 1);
      assert.equal((sent[0]!.input as { version: number }).version, dismissed.version);
      assert.equal(typeof (sent[0]!.input as { request_id: string }).request_id, 'string');
    });

    await it.atCommandLine.call('matter_set_state', { matter: id, to: 'done' });
    const done = await matterNow(id);
    await withPage(detailRoute, { wide: false }, async (phone) => {
      const phoneDetail = q(phone, '[data-matter]');
      await phone.until(() => phoneDetail.querySelector('[data-restore]') !== null, 'compact Restore');
      const stale = phoneDetail.querySelector('[data-restore]')!;
      assert.equal(q(phone, '[data-matter-back]').getAttribute('href'), '#/?show=history');
      assert.equal(q(phone, '[data-matter-back-label]').textContent, 'Brief history');
      await it.atCommandLine.call('matter_set_state', { matter: id, to: 'waiting' });
      const waiting = await matterNow(id);
      await stale.fire('click');
      await phone.until(() => phoneDetail.querySelector('.badge-waiting') !== null, 'the compact tab refreshes to the newer decision');
      const sent = phone.requests.filter(({ operation }) => operation === 'matter_set_state');
      assert.equal(sent.length, 1, 'no automatic retry after a definite conflict');
      assert.equal((sent[0]!.input as { version: number }).version, done.version);
      assert.deepEqual(await matterNow(id), waiting);
    });
  } finally {
    await it.atCommandLine.call('matter_set_state', {
      matter: id, to: original.state, ...(original.snoozed_until ? { until: original.snoozed_until } : {}),
    });
  }
});

// Done from a row of the grid on a phone, then Undo from its notice: the
// row's own Done, which a wide row has too, at the right end of the two-line
// row. From the Brief the matter goes back open, and from Waiting back
// marked waiting.
for (const [label, hash, setUp] of [
  ['the Brief', '#/', async () => {}],
  ['Waiting', '#/?show=waiting', async (id: string) => void (await it.atCommandLine.call('matter_set_state', { matter: id, to: 'waiting' }))],
] as const) {
  test(`on a phone, Done from a row of ${label} is the row's one control: the same change, the row gone at once, and Undo puts the matter back as it was; a tap elsewhere on the row opens its matter and changes nothing`, async () => {
    const id = it.brief.matters.registration!;
    await setUp(id);
    const was = await matterNow(id);
    const made: GridOptions[] = [];
    const grid = stubGrid({ ...WORKS, seen: (_rows, given) => void (made.at(-1) === given ? undefined : made.push(given)) });
    await withPage(hash, { wide: false, grid }, async (page) => {
      const rowOf = (): PageNode | undefined => page.document.querySelectorAll('.stub-row').find((one) => one.querySelector('.row-title')!.textContent === was.title);
      await page.until(() => rowOf() !== undefined, 'the rows drawn in the grid');
      await page.idle();
      // The row is the matter and Done, and the Columns menu cannot hide Done.
      const options = made.at(-1)!;
      assert.deepEqual(options.defaultView.columns.filter((column) => column.hidden !== true).map((column) => column.key), ['matter', 'done'], 'the two-line row, with Done at its right end');
      assert.equal(options.defaultView.columns.at(-1)!.key, 'done', 'Done is the last column of the layout');
      assert.deepEqual(options.columns.filter((column) => column.required === true).map((column) => column.key), ['matter', 'done']);
      const row = rowOf()!;
      const done = row.querySelector('.cell-done button')!;
      assert.deepEqual([done.tag, done.getAttribute('type'), done.getAttribute('aria-label'), done.textContent], ['button', 'button', `Done: ${was.title}`, 'Done'], 'a real button, named');
      // It answers a tap and nothing else: no touch or pointer event of a
      // scroll that begins on it reaches a listener.
      assert.deepEqual([...done.listeners.keys()], ['click', 'keydown', 'keyup', 'blur']);

      // A tap on the row away from Done opens the matter and changes nothing.
      const kinds = q(page, '[data-kinds]');
      const waiting = hash.includes('waiting') ? '?show=waiting' : '';
      await kinds.fire('click', { target: row.querySelector('.cell-matter')! });
      const box = q(page, '[data-matter]');
      await page.until(() => box.getAttribute('data-shows') === id, "the matter's page, opened by the tap");
      await page.idle();
      assert.equal(page.requests.some((one) => one.operation === 'matter_set_state'), false, 'opening the row marks nothing done');
      assert.equal((await matterNow(id)).state, was.state);
      page.go(hash);
      await page.until(() => rowOf() !== undefined && q(page, '[data-view="brief"]').hidden === false, 'the rows again');
      await page.idle();

      // A tap on Done does not open the row: the row's own tap leaves it to the button.
      const button = rowOf()!.querySelector('.cell-done button')!;
      await kinds.fire('click', { target: button });
      await page.idle();
      assert.equal(box.getAttribute('data-shows') === id && q(page, '[data-view="brief"]').hidden, false, 'the matter was not opened');

      // Done: one change, the wide row's own, and the row leaves at once.
      await button.fire('click');
      const notice = q(page, '[data-notice]');
      await page.until(() => !notice.hidden && q(page, '[data-notice-text]').textContent === `Done: ${was.title}.`, 'the Done notice');
      const changes = page.requests.filter((one) => one.operation === 'matter_set_state').map((one) => one.input as { matter: string; to: string });
      assert.deepEqual(changes.map((one) => [one.matter, one.to]), [[id, 'done']], 'the one change Done makes');
      assert.equal((await matterNow(id)).state, 'done');
      await page.until(() => rowOf() === undefined, 'the row gone from the grid');
      assert.equal(q(page, '[data-view="brief"]').hidden, false, `still on ${label}${waiting === '' ? '' : ', with Waiting behind it'}`);

      // Undo puts it back as it was, and its row is drawn again.
      const undo = q(page, '[data-notice-undo]');
      assert.equal(undo.hidden, false, 'the notice offers Undo');
      undo.focus();
      await undo.fire('click');
      await eventually(async () => (await matterNow(id)).state === was.state, 'the matter put back');
      await page.until(() => rowOf() !== undefined, 'its row back in the grid');
      assert.equal(stubTitles(page).filter((title) => title === was.title).length, 1);
      await page.idle();
      // The restored row, not the broad region the change came from, continues.
      assert.notEqual(page.document.activeElement, q(page, '[data-scroll="rows"]'), 'focus leaves the broad region');
      assert.notEqual(page.document.activeElement, q(page, '[data-retry]'), 'focus leaves Try again');
      assert.equal(page.document.activeElement, rowOf()!.querySelector('.row-title'), 'focus continues at the restored row');
      // The matter is open again for the tests after this one, whatever happened here.
    }).finally(() => it.atCommandLine.call('matter_set_state', { matter: id, to: 'open' }));
  });
}

// A Done stays guarded until its confirming read has settled. A later
// already-done answer keeps the original Undo.
for (const [label, hash, setUp] of [
  ['the Brief', '#/', async () => {}],
  ['Waiting', '#/?show=waiting', async (id: string) => void (await it.atCommandLine.call('matter_set_state', { matter: id, to: 'waiting' }))],
] as const) {
  test(`Done on ${label} sends one write through confirmation and keeps its Undo`, async () => {
    const id = it.brief.matters.registration!;
    await setUp(id);
    const was = await matterNow(id);
    const grid = stubGrid(WORKS);
    await withPage(hash, { wide: false, grid }, async (page) => {
      const rowOf = (): PageNode | undefined => page.document.querySelectorAll('.stub-row').find((one) => one.querySelector('.row-title')!.textContent === was.title);
      const sentDone = (): number => page.requests.filter((one) => one.operation === 'matter_set_state' && (one.input as { to: string }).to === 'done').length;
      const notice = q(page, '[data-notice]');
      const undo = q(page, '[data-notice-undo]');
      const offersUndo = (): boolean => !notice.hidden && !undo.hidden && q(page, '[data-notice-text]').textContent === `Done: ${was.title}.`;
      const putBack = async (): Promise<void> => {
        await undo.fire('click');
        await eventually(async () => (await matterNow(id)).state === was.state, 'the matter put back');
        await page.until(() => rowOf() !== undefined, 'its row back in the grid');
        await page.idle();
      };
      await page.until(() => rowOf() !== undefined, 'the rows drawn in the grid');
      await page.idle();

      // Two presses in one tick.
      const first = rowOf()!.querySelector('.cell-done button')!;
      await Promise.all([first.fire('click'), first.fire('click')]);
      await page.idle();
      assert.equal(sentDone(), 1, 'two presses in one tick send one change');
      assert.equal((await matterNow(id)).state, 'done');
      assert.equal(offersUndo(), true, 'the notice offers Undo');
      await putBack();
      assert.equal((await matterNow(id)).state, was.state, 'and Undo works');

      // The second press comes after 400 ms, after the write answered and
      // while the Brief still shows the row. The guard covers this window.
      await afterDoublePress();
      const answers: string[] = [];
      page.rewrite(
        'matter_set_state',
        (answer) => {
          answers.push(answer.result as string);
          return answer;
        },
        { when: (input) => input.to === 'done' },
      );
      const held = page.hold('brief_list');
      const second = rowOf()!.querySelector('.cell-done button')!;
      await second.fire('click');
      await held.reached;
      assert.equal((await matterNow(id)).state, 'done', 'the first answer is back');
      assert.equal(rowOf()?.querySelector('.cell-done button'), second, 'its row is still showing');
      assert.equal(second.getAttribute('aria-disabled'), 'true');
      await afterDoublePress();
      await second.fire('click');
      assert.equal(sentDone(), 2, 'the pending redraw guards the second press');
      held.release();
      await page.until(() => rowOf() === undefined, 'the row gone after the confirming read');
      await page.idle();
      assert.deepEqual(answers, ['changed']);
      const requestIds = page.requests.filter((one) => one.operation === 'matter_set_state' && (one.input as { to: string }).to === 'done').map((one) => (one.input as { request_id: string }).request_id);
      assert.equal(new Set(requestIds).size, 2, 'each distinct change keeps its own request ID');
      assert.equal(offersUndo(), true, 'the notice offers Undo');
      await putBack();
      assert.equal((await matterNow(id)).state, was.state, 'and Undo works');

      // A detached control from the previous revision cannot send again.
      await afterDoublePress();
      const third = rowOf()!.querySelector('.cell-done button')!;
      await third.fire('click');
      await page.until(() => rowOf() === undefined && offersUndo(), 'the matter done again, with its notice');
      await page.idle();
      await afterDoublePress();
      await third.fire('click');
      await page.idle();
      assert.equal(sentDone(), 3, 'the later stale control sends nothing');
      assert.equal(offersUndo(), true, 'the notice that offers Undo is not replaced by one that does not');
      await putBack();
      assert.equal((await matterNow(id)).state, was.state, 'and Undo still works');
      // The matter is open again for the tests after this one, whatever happened here.
    }).finally(() => it.atCommandLine.call('matter_set_state', { matter: id, to: 'open' }));
  });
}

for (const heldRead of ['sort_status', 'settings_get', 'event_list', 'brief_list', 'github_issue_status'] as const) {
  test(`confirmed Done and Undo settle before a held ${heldRead} reply, which cannot replay Done`, async () => {
    const id = it.brief.matters.registration!;
    const was = await matterNow(id);
    await withPage('#/', { wide: true, grid: stubGrid(WORKS) }, async (page) => {
      await page.until(() => stubTitles(page).includes(was.title), 'the row');
      await page.idle();
      const count = q(page, '[data-nav-count="brief"]');
      const before = count.textContent;
      const notice = q(page, '[data-notice]');
      const note = q(page, '[data-notice-text]');
      const undo = q(page, '[data-notice-undo]');
      const restoredRow = () => [...page.document.querySelectorAll('.stub-row')].find((one) => one.querySelector('.row-title')?.textContent === was.title);
      const held = page.hold(heldRead);
      try {
        const done = doneOf(page, was.title);
        await done.fire('click');
        await held.reached;
        await page.until(() => !notice.hidden && !undo.hidden, 'the confirmed Done and visible Undo while the reply is held');
        assert.equal(note.textContent, `Done: ${was.title}.`);
        assert.equal(done.getAttribute('data-done-saving'), 'no', 'a confirmed write is no longer saving');
        if (heldRead !== 'brief_list') {
          await new Promise((resolve) => setTimeout(resolve, 550));
          assert.equal(stubTitles(page).includes(was.title), false, 'the completed row settles without freshness');
          assert.equal(Number(count.textContent), Number(before) - 1);
        } else {
          assert.equal(count.textContent, before, 'the badge waits for a Brief read');
        }
        const briefReads = () => page.requests.filter(({ operation }) => operation === 'brief_list').length;
        const doneReads = briefReads();
        undo.focus();
        await undo.fire('click');
        await eventually(async () => (await matterNow(id)).state === was.state, 'the Undo write confirms before release');
        await page.until(() => briefReads() > doneReads, 'the confirmed Undo starts its own Brief read');
        await page.until(() => stubTitles(page).includes(was.title) && count.textContent === before, 'the restored row and count before release');
        assert.equal(notice.hidden, true, 'using Undo dismisses the Done notice');
        await page.until(() => page.document.activeElement === restoredRow()?.querySelector('.row-title'), 'Undo continues at the restored row');
        assert.notEqual(page.document.activeElement, q(page, '[data-retry]'), 'Undo does not continue at Try again');
      } finally {
        held.release();
      }
      await page.idle();
      assert.equal(stubTitles(page).filter((title) => title === was.title).length, 1);
      assert.equal(count.textContent, before);
      assert.equal(notice.hidden, true, 'the old read cannot replay Done');
      assert.equal(page.document.activeElement, restoredRow()?.querySelector('.row-title'), 'the old read cannot steal focus');
    }).finally(() => it.atCommandLine.call('matter_set_state', { matter: id, to: 'open' }));
  });
}

for (const wide of [false, true]) {
  test(`Undo keeps focus on the restored row through a delayed lane redraw on ${wide ? 'a wide screen' : 'a phone'}, without stealing deliberate focus`, async () => {
    const id = it.brief.matters.registration!;
    const was = await matterNow(id);
    const grid = stubGrid(WORKS);
    await withPage('#/', { wide, grid }, async (page) => {
      const rowOf = (): PageNode | undefined => page.document.querySelectorAll('.stub-row').find((one) => one.querySelector('.row-title')?.textContent === was.title);
      const repaintRow = (): void => {
        const currentRow = rowOf();
        const table = currentRow?.parent;
        if (!table) return;
        const fresh = (page.document as unknown as { createElement(tag: string): PageNode }).createElement('div');
        fresh.setAttribute('class', 'stub-row tabulator-row');
        const link = (page.document as unknown as { createElement(tag: string): PageNode }).createElement('a');
        link.setAttribute('class', 'row-title');
        link.setAttribute('href', `#/matter/${id}`);
        link.textContent = was.title;
        fresh.append(link);
        table.replaceChildren(fresh);
      };
      await page.until(() => rowOf() !== undefined, 'the rows drawn in the grid');
      await page.idle();

      const done = rowOf()!.querySelector('.cell-done button')!;
      await done.fire('click');
      const notice = q(page, '[data-notice]');
      const undo = q(page, '[data-notice-undo]');
      await page.until(() => !notice.hidden && !undo.hidden && rowOf() === undefined, 'Done notice and row removed');

      undo.focus();
      await undo.fire('click');
      await page.until(() => rowOf() !== undefined, 'restored row drawn');
      await page.until(() => page.document.activeElement === rowOf()?.querySelector('.row-title'), 'initial restored-row focus');
      const firstTitle = page.document.activeElement;

      // Simulate dilli-grid ResizeObserver table.redraw(true) rebuilding the restored row's cells.
      repaintRow();
      assert.equal(page.document.activeElement, null, 'rebuilding cells temporarily drops focus');
      await page.until(
        () => page.document.activeElement !== null && page.document.activeElement !== firstTitle && page.document.activeElement === rowOf()?.querySelector('.row-title'),
        'restored row regains focus after delayed cell rebuild',
      );
      assert.notEqual(page.document.activeElement, q(page, '[data-filter]'), 'focus does not fall back to filter');

      // Moving focus deliberately to the filter stops following the restored row.
      const filter = q(page, '[data-filter]');
      filter.focus();
      await page.document.fire('focusin', { target: filter });
      repaintRow();
      await new Promise((resolve) => setTimeout(resolve, 160));
      assert.equal(page.document.activeElement, filter, 'deliberate filter focus is preserved');
      await page.idle();
    }).finally(() => it.atCommandLine.call('matter_set_state', { matter: id, to: 'open' }));
  });
}

test('Undo in flight does not steal deliberate focus moved to the Brief filter', async () => {
  const id = it.brief.matters.registration!;
  const was = await matterNow(id);
  const grid = stubGrid(WORKS);
  await withPage('#/', { wide: false, grid }, async (page) => {
    const rowOf = (): PageNode | undefined => page.document.querySelectorAll('.stub-row').find((one) => one.querySelector('.row-title')?.textContent === was.title);
    await page.until(() => rowOf() !== undefined, 'the rows drawn in the grid');
    await page.idle();

    await rowOf()!.querySelector('.cell-done button')!.fire('click');
    const undo = q(page, '[data-notice-undo]');
    await page.until(() => !undo.hidden && rowOf() === undefined, 'Done notice shown');

    const heldUndo = page.hold('matter_set_state', 10_000, (input) => input.to === 'open');
    try {
      undo.focus();
      await undo.fire('click');
      await heldUndo.reached;
      const filter = q(page, '[data-filter]');
      filter.focus();
      await page.document.fire('focusin', { target: filter });
    } finally {
      heldUndo.release();
    }
    await page.until(() => rowOf() !== undefined, 'restored row drawn');
    await page.idle();
    assert.equal(page.document.activeElement, q(page, '[data-filter]'), 'deliberate filter focus while Undo was in flight is preserved');
  }).finally(() => it.atCommandLine.call('matter_set_state', { matter: id, to: 'open' }));
});

test('phone Undo waits through a scrollbar-threshold refit redraw before placing focus on the restored row', async () => {
  const id = it.brief.matters.registration!;
  const was = await matterNow(id);
  let renders = 0;
  let releaseRefit: (() => void) | null = null;
  let refitPending = false;
  const grid = stubGrid({
    mount: () => Promise.resolve(true),
    render(paint) {
      renders += 1;
      if (refitPending) {
        refitPending = false;
        return new Promise<boolean>((resolve) => {
          releaseRefit = () => {
            paint();
            resolve(true);
          };
        });
      }
      return Promise.resolve(true);
    },
    late: false,
  });
  let resizeCallback: (() => void) | null = null;
  const FakeResizeObserver = class {
    constructor(cb: () => void) {
      resizeCallback = cb;
    }
    observe() {}
    disconnect() {}
  };
  await withPage('#/', { wide: false, grid, window: { ResizeObserver: FakeResizeObserver } }, async (page) => {
    const kinds = q(page, '[data-kinds]') as PageNode & { clientWidth?: number };
    kinds.clientWidth = 360;
    const rowOf = (): PageNode | undefined => page.document.querySelectorAll('.stub-row').find((one) => one.querySelector('.row-title')?.textContent === was.title);
    await page.until(() => rowOf() !== undefined, 'the rows drawn in the grid');
    await page.idle();

    await rowOf()!.querySelector('.cell-done button')!.fire('click');
    const undo = q(page, '[data-notice-undo]');
    await page.until(() => !undo.hidden && rowOf() === undefined, 'Done notice shown');

    // When Undo restores the row, simulate the phone scrollbar returning and narrowing kinds.clientWidth.
    kinds.clientWidth = 345;
    refitPending = true;
    const beforeUndoRenders = renders;
    undo.focus();
    await undo.fire('click');
    await eventually(async () => (await matterNow(id)).state === was.state, 'Undo saved');
    await page.until(() => renders > beforeUndoRenders, 'Undo render started');
    // Trigger the ResizeObserver phone refit while the restored row is settling.
    resizeCallback?.();
    await new Promise((resolve) => setTimeout(resolve, 40));
    releaseRefit?.();
    await page.until(() => page.document.activeElement === rowOf()?.querySelector('.row-title'), 'restored row receives focus after refit settles');
    assert.notEqual(page.document.activeElement, q(page, '[data-filter]'), 'focus does not fall back to the Brief filter');
    await page.idle();
  }).finally(() => it.atCommandLine.call('matter_set_state', { matter: id, to: 'open' }));
});

for (const wide of [false, true]) {
  test(`Brief Try again restores rows and focuses the Brief rows control on ${wide ? 'a wide screen' : 'a phone'}, while stale or failed retries cannot steal newer focus`, async () => {
    const grid = stubGrid(WORKS);
    await withPage('#/', { wide, grid }, async (page) => {
      const retry = q(page, '[data-retry]');
      const rows = q(page, '[data-scroll="rows"]');
      await page.until(() => page.document.querySelectorAll('.stub-row').length > 0, 'initial rows drawn');
      await page.idle();

      // Controlled isolated load failure on Waiting navigation.
      page.rewrite('brief_list', () => ({ result: 'unavailable', description: 'Brief unavailable' }), { unsent: true });
      page.go('#/?show=waiting');
      await page.until(() => !retry.hidden, 'Try again shown after isolated load failure');
      await page.idle();

      // Ordinary Try again recovers rows and places keyboard focus on the Brief rows control.
      retry.focus();
      await retry.fire('click');
      await page.until(() => retry.hidden && q(page, '[data-view="brief"]').hidden === false, 'Try again hidden after recovery');
      await page.until(() => page.document.activeElement === rows, 'Brief rows control holds focus after Try again');

      // A failed retry or a stale retry cannot steal newer deliberate focus.
      page.rewrite('brief_list', () => ({ result: 'unavailable', description: 'Brief unavailable' }), { unsent: true, times: 2 });
      page.go('#/');
      await page.until(() => !retry.hidden, 'Try again shown again');
      await page.idle();

      const navWaiting = q(page, '[data-nav="waiting"]');
      const heldFailed = page.hold('brief_list', 10_000);
      try {
        retry.focus();
        await retry.fire('click');
        await heldFailed.reached;
        navWaiting.focus();
        await page.document.fire('focusin', { target: navWaiting });
      } finally {
        heldFailed.release();
      }
      await page.idle();
      assert.equal(retry.hidden, false, 'failed retry keeps Try again shown');
      assert.equal(page.document.activeElement, navWaiting, 'failed retry does not steal newer focus');

      // A slow retry superseded by deliberate focus move cannot steal focus when it succeeds.
      const heldStale = page.hold('brief_list', 10_000);
      try {
        retry.focus();
        await page.document.fire('focusin', { target: retry });
        await retry.fire('click');
        await heldStale.reached;
        navWaiting.focus();
        await page.document.fire('focusin', { target: navWaiting });
      } finally {
        heldStale.release();
      }
      await page.until(() => retry.hidden && page.document.querySelectorAll('.stub-row').length > 0, 'rows return');
      await page.idle();
      assert.equal(page.document.activeElement, navWaiting, 'stale retry does not steal newer focus');
    });
  });
}

test('a desktop row Done continues on its neighbor while the open detail is held', async () => {
  const own = await startBriefInstall();
  try {
    const id = own.brief.matters.lumber!;
    const open = own.brief.matters.deposit!;
    await withPage(`#/matter/${open}`, { wide: true, grid: stubGrid(WORKS), on: own }, async (page) => {
      await page.idle();
      const done = q(page, `[data-view="brief"] [data-done-for="${id}"]`);
      const rows = page.document.querySelectorAll('.stub-row .row-title');
      const index = rows.indexOf(done.closest('.stub-row')!.querySelector('.row-title')!);
      const next = rows[index + 1]!.getAttribute('href');
      const detail = q(page, '[data-panel-matter]');
      const brief = q(page, '[data-nav-count="brief"]');
      const before = Number(brief.textContent);
      const status = q(page, '[data-brief-motion-status]');
      const announcements = status.replaced;
      assert.equal(detail.getAttribute('data-shows'), open);
      const held = page.hold('matter_get', 6000, (input) => input.matter === open);
      try {
        done.focus();
        await page.document.fire('focusin', { target: done });
        await done.fire('keydown', { key: 'Enter' });
        await done.fire('click');
        await held.reached;
        assert.equal(page.document.querySelector(`[data-view="brief"] [data-done-for="${id}"]`), null);
        assert.equal(page.document.activeElement?.getAttribute('href'), next, 'the mounted neighbor is ready before the held detail');
        assert.equal(Number(brief.textContent), before - 1, 'the count follows the mounted list');
        assert.equal(status.replaced, announcements);
        page.go(next!);
        await page.until(() => detail.getAttribute('data-shows') === next!.split('/').at(-1), 'the next matter opens before release');
        q(page, '[data-filter]').focus();
        await page.document.fire('focusin', { target: q(page, '[data-filter]') });
      } finally {
        held.release();
      }
      await page.idle();
      assert.equal(detail.getAttribute('data-shows'), next!.split('/').at(-1));
      assert.equal(page.document.activeElement, q(page, '[data-filter]'));
      assert.equal(matterWritesOn(page, 'done').length, 1);
      assert.equal(Number(brief.textContent), before - 1);
      assert.equal(status.replaced, announcements, 'the superseded detail cannot announce a count');
    });
  } finally {
    await own.close();
  }
});

test('an issue receipt can arrive after Done redraws without moving focus from its matter link', async () => {
  const doneId = it.brief.matters.registration!;
  const doneMatter = await matterNow(doneId);
  const issueId = it.brief.matters.sealant!;
  await withPage('#/', { wide: true, grid: stubGrid(WORKS) }, async (page) => {
    await page.until(() => stubTitles(page).includes(doneMatter.title), 'the rows');
    await page.idle();
    const held = page.hold('github_issue_status');
    page.rewrite('github_issue_status', () => ({ result: 'issue_status', issues: [{ matter: issueId, number: 12 }] }));
    try {
      await doneOf(page, doneMatter.title).fire('click');
      await held.reached;
      await page.until(() => !stubTitles(page).includes(doneMatter.title), 'Done removed the row');
      const title = q(page, `[data-row-issue="${issueId}"] .row-title`);
      title.focus();
      assert.equal(page.document.querySelector(`[data-row-issue="${issueId}"] .row-issue`), null);
      held.release();
      await page.until(() => page.document.querySelector(`[data-row-issue="${issueId}"] .row-issue`) !== null, 'the delayed issue receipt');
      assert.equal(q(page, `[data-row-issue="${issueId}"] .row-issue`).getAttribute('aria-label'), 'GitHub issue #12');
      assert.equal(page.document.activeElement, title);
    } finally {
      held.release();
    }
  }).finally(() => it.atCommandLine.call('matter_set_state', { matter: doneId, to: 'open' }));
});

for (const receipt of ['kept', 'removed', 'moved', 'refit', 'refit with moved focus'] as const) {
  test(`a pending row Done redraw scopes issue receipt focus: ${receipt}`, async () => {
    const own = await startBriefInstall();
    try {
      const doneId = own.brief.matters.lumber!;
      const issueId = own.brief.matters.water!;
      const other = own.brief.matters.deposit!;
      const stub = stubGrid(WORKS);
      let fit = () => {};
      const observer = class {
        readonly changed: () => void;
        constructor(changed: () => void) { this.changed = changed; }
        observe(node: PageNode) {
          if (node.hasAttribute('data-kinds')) fit = this.changed;
        }
      };
      await withPage('#/', { wide: false, grid: stub, on: own, window: { ResizeObserver: observer, innerWidth: 500 } }, async (page) => {
        const kinds = q(page, '[data-kinds]') as PageNode & { clientWidth: number };
        kinds.clientWidth = 468;
        await page.idle();
        let issueRows = [issueId, other];
        page.rewrite('github_issue_status', () => ({
          result: 'issue_status', issues: issueRows.map((matter) => ({ matter, number: 12 })),
        }), { times: 3 });
        page.go('#/?show=waiting');
        await page.idle();
        page.go('#/');
        await page.idle();
        const done = q(page, `[data-done-for="${doneId}"]`);
        const receiptOf = (id: string) => `[data-row-issue="${id}"] .row-issue`;
        const initial = q(page, receiptOf(issueId));
        const held = page.hold('matter_set_state', 6000, (input) => input.matter === doneId);
        const filter = q(page, '[data-filter]');
        try {
          done.focus();
          await done.fire('click');
          await held.reached;
          initial.focus();
          await page.document.fire('focusin', { target: initial });
          if (receipt === 'removed') issueRows = [other];
          if (receipt === 'refit' || receipt === 'refit with moved focus') {
            q(page, 'body').focus();
            const mounted = stub.made.created;
            kinds.clientWidth = 315;
            Object.assign((globalThis as typeof globalThis & { window: object }).window, { innerWidth: 360 });
            fit();
            await page.until(() => stub.made.created > mounted && kinds.querySelector(receiptOf(issueId)) !== null &&
              kinds.querySelector(receiptOf(issueId)) !== initial, 'the remount replaced the issue button');
            await page.until(() => page.document.activeElement === kinds.querySelector(receiptOf(issueId)), 'the same issue stays focused through the remount');
          }
          if (receipt === 'moved' || receipt === 'refit with moved focus') {
            filter.focus();
            await page.document.fire('focusin', { target: filter });
          }
        } finally {
          held.release();
        }
        await page.idle();
        assert.equal(page.document.querySelector(`[data-done-for="${doneId}"]`), null);
        assert.equal(matterWritesOn(page, 'done').length, 1);
        if (receipt === 'kept' || receipt === 'refit') {
          const button = q(page, receiptOf(issueId));
          assert.notEqual(button, initial);
          assert.equal(button.getAttribute('data-tracker-control'), 'matter-issue');
          assert.equal(page.document.activeElement, button);
          assert.notEqual(button.getAttribute('data-tracker-control-qid'), q(page, receiptOf(other)).getAttribute('data-tracker-control-qid'));
        } else if (receipt === 'removed') {
          assert.equal(page.document.querySelector(receiptOf(issueId)), null);
          assert.equal(page.document.activeElement?.getAttribute('href'), `#/matter/${issueId}`);
          assert.equal(q(page, receiptOf(other)).getAttribute('aria-label'), 'GitHub issue #12');
        } else {
          assert.equal(page.document.activeElement, filter);
        }
      });
    } finally {
      await own.close();
    }
  });
}

for (const receipt of ['kept', 'removed', 'replaced'] as const) {
  test('a plain Brief redraw continues from the focused issue: ' + receipt, async () => {
    const doneId = it.brief.matters.lumber!;
    const issueId = it.brief.matters.water!;
    const otherId = it.brief.matters.deposit!;
    const repository = 'example-org/synthetic-issues';
    const selector = (matter: string) => '[data-row-issue="' + matter + '"]';
    await withPage('#/', { wide: false }, async (page) => {
      let number: number | null = 12;
      page.rewrite('github_issue_status', () => ({
        result: 'issue_status', destination: null, can_create: false, issues: [
          ...(number === null ? [] : [{ matter: issueId, number, repository }]),
          { matter: otherId, number: 12, repository },
        ],
      }), { times: 5 });
      page.rewrite('github_issue_lookup', () => ({
        result: 'issue_found', number: 12, repository, url: 'https://github.com/' + repository + '/issues/12',
      }), { when: (input) => input.matter === issueId });
      page.go('#/?show=waiting');
      await page.idle();
      page.go('#/');
      await page.idle();
      const initial = q(page, selector(issueId) + ' .row-issue');
      const running = q(page, '[data-done-for="' + doneId + '"]');
      const held = page.hold('matter_set_state', 6000, (input) => input.matter === doneId);
      try {
        running.focus();
        await running.fire('click');
        await held.reached;
        q(page, selector(issueId) + ' .row-title').focus();
        await page.document.fire('keydown', { key: 'Tab' });
        initial.focus();
        await page.document.fire('focusin', { target: initial });
        if (receipt === 'removed') number = null;
        if (receipt === 'replaced') number = 13;
      } finally {
        held.release();
      }
      await page.idle();
      const active = page.document.activeElement;
      assert.notEqual(active, initial);
      assert.equal(page.document.querySelector('[data-done-for="' + doneId + '"]'), null);
      assert.equal(matterWritesOn(page, 'done').length, 1);
      assert.equal(q(page, selector(otherId) + ' .row-issue').getAttribute('aria-label'), 'GitHub issue #12');
      if (receipt === 'kept') {
        assert.equal(active, q(page, selector(issueId) + ' .row-issue'));
        await active?.fire('click');
        await page.idle();
        assert.equal(q(page, '[id="github-issue"]').open, true);
        assert.equal(q(page, '[id="github-issue"] [data-github-status] a').getAttribute('href'), 'https://github.com/' + repository + '/issues/12');
        assert.deepEqual(page.requests.filter(({ operation }) => operation === 'github_issue_lookup').map(({ input }) => input), [{ matter: issueId }]);
      } else {
        const button = page.document.querySelector(selector(issueId) + ' .row-issue');
        assert.equal(button?.getAttribute('aria-label') ?? null, number === null ? null : 'GitHub issue #13');
        assert.equal(active, q(page, selector(issueId) + ' .row-title'));
        assert.equal(active?.getAttribute('href'), '#/matter/' + issueId);
        assert.equal(q(page, '[id="github-issue"]').open, false);
      }
      assert.equal(page.requests.some(({ operation }) => ['github_issue_create', 'github_issue_attach'].includes(operation)), false);
    }).finally(() => it.atCommandLine.call('matter_set_state', { matter: doneId, to: 'open' }));
  });
}

test('the linked GitHub issue shows its own state and literal comments, and clears them when the view ends', async () => {
  const matter = it.brief.matters.water!;
  const repository = 'example-org/synthetic-issues';
  const issueId = 'I_linked_issue';
  const number = 12;
  const words = '<img src=x> The gate was repaired.';
  for (const wide of [true, false]) {
    await withPage('#/', { wide }, async (page) => {
      const forMatter = (input: Record<string, unknown>) => input.matter === matter;
      page.rewrite('github_issue_status', () => ({
        result: 'issue_status', destination: null, can_create: false, issues: [{ matter, number, repository }],
      }), { times: 12 });
      page.rewrite('github_issue_lookup', () => ({
        result: 'issue_found', issue_id: issueId, number, repository, url: 'https://github.com/' + repository + '/issues/12',
      }), { when: forMatter, times: 4 });
      const read = { result: 'issue_read', matter, issue_id: issueId, number, state: 'closed', comments_fresh: true,
        comments: [{ id: 'C_one', body: words, direction: 'in' }] };
      const row = '[data-row-issue="' + matter + '"] .row-issue';
      const dialog = q(page, '[id="github-issue"]');
      const sync = q(page, '[data-github-sync]');
      const open = () => q(page, row).fire('click');
      const close = () => q(page, '[data-github-close]').fire('click');
      await page.idle();
      page.go('#/?show=waiting');
      await page.idle();
      page.go('#/');
      await page.until(() => page.document.querySelector(row) !== null, 'the issue link on its Brief row');

      page.rewrite('github_issue_read', () => read, { when: forMatter });
      await open();
      await page.until(() => sync.textContent.includes(words), 'the linked issue status and comment');
      assert.equal(dialog.open, true);
      assert.equal(q(page, '[data-github-status] a').getAttribute('href'), 'https://github.com/' + repository + '/issues/12');
      assert.ok(sync.textContent.includes('Closed on GitHub'));
      assert.equal(sync.querySelector('[data-github-issue-actions]'), null);
      assert.equal(sync.querySelector('li')?.textContent, words);
      assert.equal(sync.querySelector('img'), null);
      await close();
      assert.equal(sync.textContent, '');

      page.rewrite('github_issue_read', () => ({ ...read, result: 'issue_stale', comments: undefined }), { when: forMatter });
      await open();
      await page.until(() => sync.textContent.includes('Last known status'), 'the stale state');
      assert.equal(sync.querySelector('li'), null);
      await close();

      page.rewrite('github_issue_read', () => ({ ...read, issue_id: 'I_different_issue' }), { when: forMatter });
      await open();
      await page.until(() => q(page, '[data-github-status]').textContent.includes('could not verify'), 'the mismatched issue refusal');
      assert.equal(q(page, '[data-github-status]').querySelector('a'), null);
      assert.equal(sync.textContent, '');
      await close();

      page.rewrite('github_issue_read', () => read, { when: forMatter });
      const held = page.hold('github_issue_read', 10_000, forMatter);
      const opening = open();
      try {
        await held.reached;
        page.go('#/?show=waiting');
      } finally {
        held.release();
      }
      await opening;
      await page.idle();
      assert.equal(dialog.open, false);
      assert.equal(sync.textContent, '');
      assert.deepEqual(page.requests.filter(({ operation }) => operation === 'github_issue_read').map(({ input }) => input),
        [{ matter }, { matter }, { matter }, { matter }]);
      assert.equal(page.requests.some(({ operation }) => ['github_issue_create', 'github_issue_update', 'github_issue_comment'].includes(operation)), false);
    });
  }
});

test('the linked GitHub issue confirms exact owner actions and checks a pending comment without posting again', async () => {
  const matter = it.brief.matters.water!;
  const repository = 'example-org/synthetic-issues';
  const issueId = 'I_linked_issue';
  const number = 12;
  const words = 'The gate is repaired.';
  await withPage('#/', { wide: false }, async (page) => {
    const forMatter = (input: Record<string, unknown>) => input.matter === matter;
    page.rewrite('github_issue_status', () => ({ result: 'issue_status', destination: null, can_create: false,
      issues: [{ matter, number, repository }] }), { times: 12 });
    page.rewrite('github_issue_lookup', () => ({ result: 'issue_found', issue_id: issueId, number, repository,
      url: 'https://github.com/' + repository + '/issues/12' }), { when: forMatter, times: 5 });
    let state = 'open';
    let pending: string | null = null;
    let comments: { id: string; body: string; direction: string }[] = [];
    page.rewrite('github_issue_read', () => ({ result: 'issue_read', issue_id: issueId, matter, number, state,
      can_sync: true, comments_fresh: true, pending_comment: pending, comments }), { when: forMatter, times: 5 });
    page.rewrite('github_issue_update', () => {
      state = 'closed';
      return { result: 'issue_updated', description: 'GitHub confirmed the new status.' };
    }, { when: forMatter });
    page.rewrite('github_issue_comment', () => {
      pending = words;
      return { result: 'comment_unknown', recoverable: true };
    }, { when: forMatter });

    const row = '[data-row-issue="' + matter + '"] .row-issue';
    const panel = '[data-github-issue-actions]';
    const action = (label: string) => {
      const button = Array.from(q(page, panel).querySelectorAll('button')).find((one) => one.textContent === label);
      assert.ok(button, label);
      return button.fire('click');
    };
    const open = async () => {
      await q(page, row).fire('click');
      await page.until(() => page.document.querySelector(panel) !== null, 'the linked issue actions');
    };
    const writes = () => page.requests.filter(({ operation }) => ['github_issue_update', 'github_issue_comment'].includes(operation))
      .map(({ operation, input }) => ({ operation, input: input as Record<string, unknown> }));
    await page.idle();
    page.go('#/?show=waiting');
    await page.idle();
    page.go('#/');
    await page.until(() => page.document.querySelector(row) !== null, 'the issue link on its Brief row');

    await open();
    await action('Change GitHub status');
    q(page, panel + ' select').value = '1';
    assert.deepEqual(writes(), []);
    await action('Update issue on GitHub');
    await page.until(() => q(page, '[data-github-sync]').textContent.includes('Closed on GitHub'), 'the confirmed state');
    await action('Add GitHub comment');
    q(page, panel + ' textarea').value = words;
    assert.equal(writes().length, 1);
    await action('Post comment to GitHub');
    assert.match(q(page, panel).textContent, /check again without posting/);
    assert.equal(writes().length, 2);
    await q(page, '[data-github-close]').fire('click');

    page.rewrite('github_issue_comment', () => {
      pending = null;
      comments = [{ id: 'IC_one', body: words, direction: 'out' }];
      return { result: 'comment_added', description: 'GitHub confirmed the comment.', reconciled: true };
    }, { when: forMatter });
    await open();
    await action('Check pending comment');
    assert.equal(q(page, panel + ' textarea').value, words);
    await action('Check comment on GitHub');
    await page.until(() => q(page, '[data-github-sync]').querySelector('li')?.textContent === words, 'the recovered comment');
    assert.deepEqual(writes().map(({ operation, input: { request_id, ...input } }) => ({ operation, input })), [
      { operation: 'github_issue_update', input: { matter, state: 'closed', reason: 'completed', confirm: true } },
      { operation: 'github_issue_comment', input: { matter, body: words, confirm: true } },
      { operation: 'github_issue_comment', input: { matter, body: words, confirm: true, recover_only: true } },
    ]);
    assert.equal(new Set(writes().map(({ input }) => input.request_id)).size, 3);
  });
});

test('Done focuses the filter when its last matching row still exists under the hidden grid', async () => {
  const id = it.brief.matters.registration!;
  const { title } = await matterNow(id);
  await withPage('#/', { wide: true, grid: stubGrid(WORKS) }, async (page) => {
    await page.until(() => stubTitles(page).includes(title), 'the rows');
    const filter = q(page, '[data-filter]');
    filter.value = title;
    await filter.fire('input');
    await page.until(() => stubTitles(page).length === 1 && stubTitles(page)[0] === title, 'one matching row');
    const done = doneOf(page, title);
    done.focus();
    await done.fire('click');
    await page.until(() => q(page, '[data-kinds]').hidden && page.document.activeElement === filter, 'focus returned to the filter');
    assert.equal(filter.value, title);
    assert.equal(stubTitles(page)[0], title, 'the old row is still in the hidden grid');
    await page.idle();
  }).finally(() => it.atCommandLine.call('matter_set_state', { matter: id, to: 'open' }));
});

// A wait longer than the time after a press on Done in which no other press
// on any Done is taken, for a test that presses twice and means both.
const afterDoublePress = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, screenScript.DOUBLE_PRESS + 60));

// Three matters of the Brief, for the tests that press more than one row's
// Done. The command line answers one call at a time.
function threeMatters(): { ids: string[]; each<Value>(ask: (id: string) => Promise<Value>): Promise<Value[]>; openAgain(): Promise<unknown>; states(): Promise<string[]> } {
  const ids = [it.brief.matters.lumber!, it.brief.matters.deposit!, it.brief.matters.water!];
  const each = async <Value>(ask: (id: string) => Promise<Value>): Promise<Value[]> => {
    const answers: Value[] = [];
    for (const id of ids) {
      answers.push(await ask(id));
    }
    return answers;
  };
  return {
    ids,
    each,
    openAgain: () => each((id) => it.atCommandLine.call('matter_set_state', { matter: id, to: 'open' })),
    states: () => each(async (id) => (await matterNow(id)).state),
  };
}

const doneOf = (page: StandInPage, title: string): PageNode => page.document.querySelectorAll('.stub-row').find((one) => one.querySelector('.row-title')!.textContent === title)!.querySelector('.cell-done button')!;

// The second tap of a double tap. When a row leaves, the row below moves up
// under the thumb, and the second tap lands on that row's Done, wherever on
// the screen that button then is: near the foot of a long list the page
// settles at a new scroll limit and the button is some 25 px lower. So
// nothing is compared: after a press on Done is taken, every press on any
// Done is dropped for 400 ms, on every screen. A press the person means, on
// another row inside that time, is lost too, and is pressed again.
// The test goes through the real sequence: the first press, the row gone and
// the list drawn again with new rows, and then the tap on the row that moved
// up. Each press has a fixed time. Reads, redraws and assertions use real
// time outside the synchronous click dispatch.
for (const wide of [false, true]) {
  test(`on a ${wide ? 'wide screen' : 'phone'}, after a press on Done is taken, a press on any Done within 400 ms sends nothing: the second tap of a double tap, on the row that moved up once the first row was gone and the list was drawn again, at another place on the screen, and a press on another row; and a press 400 ms after the first is taken`, async () => {
    const three = threeMatters();
    const titles = await three.each(async (id) => (await matterNow(id)).title);
    // Where a button is on the screen. Nothing reads it any more.
    const put = (button: PageNode, top: number): PageNode => Object.assign(button, { getBoundingClientRect: () => ({ left: 269, top }) });
    assert.equal(screenScript.DOUBLE_PRESS, 400);
    const real = Date.now;
    const pressAt = (button: PageNode, at: number): Promise<void> => {
      Date.now = () => at;
      try {
        return button.fire('click');
      } finally {
        Date.now = real;
      }
    };
    await withPage('#/', { wide, grid: stubGrid(WORKS) }, async (page) => {
      await page.until(() => stubTitles(page).length > 0, 'the rows drawn');
      await page.idle();
      const sent = (): number => page.requests.filter((one) => one.operation === 'matter_set_state').length;
      const before = doneOf(page, titles[1]!);

      // The first tap.
      const pressed = real();
      await pressAt(put(doneOf(page, titles[0]!), 300), pressed);
      // Its row leaves, and the list is drawn again: the row below is a new
      // row, moved up, with a new button.
      await page.until(() => !stubTitles(page).includes(titles[0]!), 'the first row gone');
      await page.idle();
      assert.deepEqual(await three.states(), ['done', 'open', 'open']);
      const movedUp = put(doneOf(page, titles[1]!), 325);
      assert.notEqual(movedUp, before, 'the list was drawn again between the two taps');

      // The moved-up row and a deliberately different choice are both
      // inside the window, including its last millisecond.
      await pressAt(movedUp, pressed + 380);
      await pressAt(put(doneOf(page, titles[2]!), 377), pressed + 399);
      await page.idle();
      assert.equal(sent(), 1, 'neither press sent anything through 399 ms');
      assert.deepEqual(await three.states(), ['done', 'open', 'open'], 'the matter that moved up is not marked done');

      // The same intended button is accepted at exactly 400 ms.
      await pressAt(movedUp, pressed + 400);
      await page.until(() => !stubTitles(page).includes(titles[1]!), 'the second row gone');
      await page.idle();
      assert.equal(sent(), 2);
      assert.deepEqual(await three.states(), ['done', 'done', 'open']);
      assert.equal('SAME_PLACE' in screenScript, false, 'the screen compares no place');
    }).finally(() => {
      Date.now = real;
      return three.openAgain();
    });
  });
}

test('Done recovers a lost confirmation without changing its request ID, counts or Undo', async () => {
  const id = it.brief.matters.registration!;
  const was = await matterNow(id);
  await withPage('#/', { wide: false, grid: stubGrid(WORKS) }, async (page) => {
    const rowOf = (): PageNode | undefined => page.document.querySelectorAll('.stub-row').find((one) => one.querySelector('.row-title')!.textContent === was.title);
    const doneOfRow = (): PageNode | undefined => rowOf()?.querySelector('.cell-done button') ?? undefined;
    const requestIds = (): string[] => page.requests.filter((one) => one.operation === 'matter_set_state' && (one.input as { matter: string; to: string }).matter === id && (one.input as { to: string }).to === 'done').map((one) => (one.input as { request_id: string }).request_id);
    const notice = q(page, '[data-notice]');
    const undo = q(page, '[data-notice-undo]');
    const offersUndo = (): boolean => !notice.hidden && !undo.hidden && q(page, '[data-notice-text]').textContent === `Done: ${was.title}.`;
    await page.until(() => rowOf() !== undefined, 'the rows drawn in the grid');
    await page.idle();

    const briefCount = q(page, '[data-nav-count="brief"]');
    const count = briefCount.textContent;
    const mark = q(page, '[data-notice-mark]');
    // The install makes the change, but both replies are lost. The first
    // reply is also held long enough to press again during the wait.
    page.rewrite('matter_set_state', () => ({ result: 'unavailable', description: 'The install did not answer.' }), { times: 2 });
    const delayed = page.hold('matter_set_state');
    const first = doneOfRow()!;
    await first.fire('click');
    await delayed.reached;
    assert.equal(first.getAttribute('aria-disabled'), 'true');
    assert.equal(requestIds().length, 1);
    await afterDoublePress();
    await first.fire('click');
    assert.equal(requestIds().length, 1, 'the pending write guards a repeat press');
    delayed.release();
    await page.until(() => !q(page, '[data-matter-recovery]').hidden, 'the retry action');
    assert.equal(mark.hidden, true, 'an uncertain write draws no success tick');
    assert.equal(briefCount.textContent, count);
    assert.equal(doneOfRow(), first, 'the same row and control are kept');
    assert.equal(first.getAttribute('aria-disabled'), 'false');
    await first.fire('click');
    await page.until(() => rowOf() === undefined && offersUndo(), 'the matter done: its row gone and its notice shown');
    assert.equal(requestIds().length, 3, 'two lost replies and one successful recovery');
    assert.equal(new Set(requestIds()).size, 1, 'every attempt is the same logical write');
    assert.equal(mark.hidden, false);
    assert.equal(Number(briefCount.textContent), Number(count) - 1);
    assert.equal((await matterNow(id)).state, 'done');
    await undo.fire('click');
    await eventually(async () => (await matterNow(id)).state === was.state, 'the matter put back');
    await page.until(() => rowOf() !== undefined, 'its row back in the grid');

    await page.idle();
    assert.equal(briefCount.textContent, count);
  }).finally(() => it.atCommandLine.call('matter_set_state', { matter: id, to: 'open' }));
});

const unavailableMatterReply = () => ({ result: 'unavailable', description: 'The install did not answer.' });

function matterWritesOn(page: StandInPage, to: string) {
  return page.requests.filter(({ operation, input }) => operation === 'matter_set_state' && (input as { to: string }).to === to)
    .map(({ input }) => input as { matter: string; to: string; until?: string; request_id: string });
}

for (const scenario of [
  'current detail', 'unrelated draft', 'external supersession', 'known newer revision', 'lost receipt',
  'no old commit', 'mirrored Waiting loss', 'failed state check', 'superseded state check',
] as const) {
  test(`an issued displaced Done or Waiting write reconciles ${scenario} without claiming the action`, async () => {
    const id = it.brief.matters.registration!;
    const before = await matterNow(id);
    const wide = ['unrelated draft', 'known newer revision', 'failed state check'].includes(scenario);
    const staleRead = scenario === 'superseded state check';
    const superseded = scenario === 'external supersession' || scenario === 'known newer revision' || staleRead;
    const noCommit = scenario === 'no old commit';
    const mirrored = scenario === 'mirrored Waiting loss';
    const lost = ['lost receipt', 'no old commit', 'mirrored Waiting loss', 'failed state check', 'superseded state check'].includes(scenario);
    const older = mirrored ? 'waiting' : 'done';
    const winner = mirrored ? 'done' : 'waiting';
    const state = noCommit ? 'open' : superseded || mirrored ? 'waiting' : 'done';
    try {
      await withPage('#/', { wide, grid: stubGrid(WORKS) }, async (page) => {
        const brief = q(page, '[data-nav-count="brief"]');
        const waiting = q(page, '[data-nav-count="waiting"]');
        const status = q(page, '[data-brief-motion-status]');
        await page.until(() => brief.textContent !== '', 'starting counts');
        const counts = [Number(brief.textContent), Number(waiting.textContent)];
        const route = `#/matter/${id}`;
        page.go(route);
        const detail = q(page, wide ? '[data-panel-matter]' : '[data-matter]');
        await page.until(() => detail.querySelector('.badge-open') !== null, 'starting Open');
        await page.idle();
        const done = page.hold('matter_set_state', 5000, (input) => input.to === older, 'before send');
        const act = async (to: 'done' | 'waiting') => {
          if (to === 'done') await detail.querySelector('.brief-done')!.fire('click');
          else {
            await detail.querySelector('[data-more-anchor]')!.fire('click');
            await chooseInSheet(page, 'waiting');
          }
        };
        let receipt: ReturnType<StandInPage['hold']> | undefined;
        let read: ReturnType<StandInPage['hold']> | undefined;
        let editor: PageNode | undefined;
        let announcements = 0;
        let knownReads = 0;
        let beforeReceiptReads = 0;
        try {
          await act(older);
          await done.reached;
          await act(winner);
          const undo = q(page, '[data-notice-undo]');
          await page.until(() => !undo.hidden && detail.querySelector(`.badge-${winner}`) !== null, 'winning confirmation with Undo');
          await undo.fire('click');
          await page.until(() => detail.querySelector('.badge-open') !== null && Number(brief.textContent) === counts[0] && Number(waiting.textContent) === counts[1], 'Undo restores Open and counts before Done is sent');
          assert.equal((await matterNow(id)).version, before.version + 2);
          if (scenario === 'unrelated draft') {
            page.go(`#/matter/${it.brief.matters.water}`);
            await page.until(() => detail.getAttribute('data-shows') === it.brief.matters.water && detail.querySelector('.badge-open') !== null, 'another matter');
            await typeNotes(detail, 'Keep this unrelated synthetic draft.');
            editor = detail.querySelector('textarea')!;
          }
          announcements = status.replaced;
          receipt = page.hold('matter_set_state', 5000, (input) => input.to === older);
          if (lost) page.rewrite('matter_set_state', unavailableMatterReply, { unsent: noCommit, when: (input) => input.to === older });
          if (scenario === 'failed state check') page.rewrite('matter_get', unavailableMatterReply, { when: (input) => input.matter === id });
          done.release();
          await receipt.reached;
          const landed = await matterNow(id);
          assert.equal(landed.state, noCommit ? 'open' : older);
          assert.equal(landed.version, before.version + (noCommit ? 2 : 3));
          beforeReceiptReads = page.requests.filter(({ operation }) => operation === 'matter_get').length;
          if (staleRead) {
            read = page.hold('matter_get', 5000, (input) => input.matter === id);
            receipt.release();
            await read.reached;
          }
          if (superseded) {
            await it.atCommandLine.call('matter_set_state', { matter: id, to: 'waiting' });
          }
          if (staleRead) {
            page.go('#/?show=waiting');
            await page.until(() => q(page, '[data-brief-title]').textContent === 'Waiting', 'newer waiting route');
            page.go(`${route}?show=waiting`);
            await page.until(() => detail.querySelector('.badge-waiting') !== null, 'newer authoritative Waiting before the old state check');
          } else if (scenario === 'known newer revision') {
            page.go('#/?show=waiting');
            await page.until(() => stubTitles(page).includes(before.title), 'newer Waiting row');
            page.go(`${route}?show=waiting`);
            await page.until(() => detail.querySelector('.badge-waiting') !== null, 'newer Waiting detail');
            knownReads = page.requests.filter(({ operation }) => operation === 'matter_get').length;
          }
        } finally {
          done.release();
          receipt?.release();
          read?.release();
        }
        await page.idle();
        if (scenario === 'failed state check') {
          assert.ok(detail.querySelector('.badge-open'), 'the failed check makes no claim');
          const check = q(page, '[data-matter-recovery] button');
          assert.equal(check.textContent, 'Check status');
          const held = page.hold('matter_get', 5000, (input) => input.matter === id);
          try {
            await check.fire('click');
            await held.reached;
            assert.match(q(page, '[data-matter-pending-status]').textContent, /Checking the status/);
            assert.equal(matterWritesOn(page, 'done').length, 1);
          } finally {
            held.release();
          }
          await page.idle();
          assert.equal(q(page, '[data-matter-recovery]').hidden, true);
        }
        const current = await matterNow(id);
        assert.equal(current.state, state);
        assert.equal(current.version, before.version + (noCommit ? 2 : superseded ? 4 : 3));
        assert.equal(matterWritesOn(page, 'done').length, 1);
        assert.equal(matterWritesOn(page, 'waiting').length, 1);
        assert.equal(matterWritesOn(page, 'open').length, 1);
        assert.deepEqual([Number(brief.textContent), Number(waiting.textContent)], [counts[0]! - Number(state !== 'open'), counts[1]! + Number(state === 'waiting')]);
        assert.equal(status.replaced, announcements, 'observing the displaced result does not announce confirmation');
        assert.equal(q(page, '[data-notice]').hidden, true);
        if (noCommit) assert.ok(page.requests.filter(({ operation }) => operation === 'matter_get').length > beforeReceiptReads);
        if (knownReads) assert.equal(page.requests.filter(({ operation }) => operation === 'matter_get').length, knownReads);
        if (editor) {
          assert.ok(page.document.activeElement === editor);
          assert.equal(detail.querySelector('textarea'), editor);
          assert.equal(editor.value, 'Keep this unrelated synthetic draft.');
        } else {
          assert.ok(detail.querySelector(`.badge-${state}`));
        }
      });
    } finally {
      await it.atCommandLine.call('matter_set_state', { matter: id, to: 'open' });
    }
  });
}

test('sign-out ignores the held state check for a displaced Done with a lost receipt', async () => {
  const own = await startBriefInstall();
  try {
    const id = own.brief.matters.registration!;
    await withPage(`#/matter/${id}`, { wide: false, on: own }, async (page) => {
      const detail = q(page, '[data-matter]');
      await page.until(() => detail.querySelector('.badge-open') !== null, 'Open detail');
      await page.idle();
      const done = page.hold('matter_set_state', 5000, (input) => input.to === 'done', 'before send');
      let check: ReturnType<StandInPage['hold']> | undefined;
      try {
        await detail.querySelector('.brief-done')!.fire('click');
        await done.reached;
        await detail.querySelector('[data-more-anchor]')!.fire('click');
        await chooseInSheet(page, 'waiting');
        const undo = q(page, '[data-notice-undo]');
        await page.until(() => detail.querySelector('.badge-waiting') !== null && !undo.hidden, 'Waiting confirmed');
        await undo.fire('click');
        await page.until(() => detail.querySelector('.badge-open') !== null, 'Undo restored Open');
        page.rewrite('matter_set_state', unavailableMatterReply, { when: (input) => input.to === 'done' });
        check = page.hold('matter_get', 5000, (input) => input.matter === id);
        done.release();
        await check.reached;
        const landed = (await own.atCommandLine.call('matter_get', { matter: id })).matter as Matter;
        assert.equal(landed.state, 'done');
        await q(page, 'form[data-operation="sign_out"]').fire('submit');
        await page.until(() => page.document.querySelector('[data-signed-out]') !== null, 'signed out before state check returns');
      } finally {
        done.release();
        check?.release();
      }
      await page.idle();
      assert.equal(q(page, '[data-nav-count="brief"]').textContent, '');
      assert.equal(q(page, '[data-matter-recovery]').hidden, true);
      assert.equal(page.document.querySelector('[data-matter-pending]'), null);
      assert.equal(q(page, '[data-brief-motion-status]').textContent, '');
      assert.equal(matterWritesOn(page, 'done').length, 1);
    });
  } finally {
    await own.close();
  }
});

for (const [action, peerChanges] of [['Mark waiting', false], ['Mark waiting', true], ['Reopen', true]] as const) {
  test(`a confirmed ${action} suppresses the old control ${peerChanges ? 'after a peer change' : 'while its redraw is held'}`, async () => {
    const id = it.brief.matters.registration!;
    const reopens = action === 'Reopen';
    const wide = !reopens && peerChanges;
    const from = reopens ? 'done' : 'open';
    const to = reopens ? 'open' : 'waiting';
    if (reopens) await it.atCommandLine.call('matter_set_state', { matter: id, to: from });
    const before = await matterNow(id);
    try {
      await withPage('#/', { wide, grid: stubGrid(WORKS) }, async (page) => {
        const detail = q(page, wide ? '[data-panel-matter]' : '[data-matter]');
        const undo = q(page, '[data-notice-undo]');
        const note = q(page, '[data-notice-text]');
        const counts = () => ['brief', 'waiting'].map((key) => Number(q(page, `[data-nav-count="${key}"]`).textContent));
        const activate = async () => {
          await detail.querySelector(reopens ? '[data-reopen]' : '[data-more-anchor]')!.fire('click');
          if (!reopens) await chooseInSheet(page, 'waiting');
        };
        await page.until(() => q(page, '[data-nav-count="brief"]').textContent !== '', 'starting counts');
        const base = counts();
        page.go(`#/matter/${id}`);
        await page.until(() => detail.querySelector(`.badge-${from}`) !== null, 'starting detail');
        await page.idle();
        const draw = page.hold('matter_get', 5000, (input) => input.matter === id, 'before send');
        try {
          await activate();
          await draw.reached;
          assert.equal(undo.hidden, reopens);
          assert.ok(detail.querySelector(`.badge-${from}`), 'the old detail is still visible');
          const landed = await matterNow(id);
          assert.equal(landed.state, to);
          assert.equal(landed.version, before.version + 1);
          if (peerChanges) {
            const peer = await it.atCommandLine.call('matter_set_state', { matter: id, to: from });
            assert.equal(peer.result, 'changed');
            assert.equal((peer.matter as Matter).version, landed.version + 1);
          }
          await activate();
          assert.equal(matterWritesOn(page, to).length, 1, 'the obsolete control did not send a write');
          const stayed = await matterNow(id);
          assert.equal(stayed.state, peerChanges ? from : to);
          assert.equal(stayed.version, landed.version + Number(peerChanges));
        } finally {
          draw.release();
        }
        await page.idle();
        const first = matterWritesOn(page, to);
        assert.equal(q(page, '[data-notice]').hidden, peerChanges);
        assert.equal(undo.hidden, peerChanges);
        if (peerChanges) {
          assert.ok(detail.querySelector(`.badge-${from}`));
          assert.deepEqual(counts(), base, 'the count returns to the peer disposition');
          if (!reopens) assert.equal(detail.querySelector('.brief-done')?.getAttribute('data-done-version'), String(before.version + 2));
          await activate();
          await page.idle();
          const writes = matterWritesOn(page, to);
          assert.equal(writes.length, 2);
          assert.deepEqual(writes[0], first[0]);
          assert.notEqual(writes[1]?.request_id, first[0]?.request_id);
          assert.equal((await matterNow(id)).version, before.version + 3);
        }
        if (reopens) {
          assert.equal((await matterNow(id)).state, 'open');
          assert.equal(undo.hidden, true);
          return;
        }
        assert.match(note.textContent, /^Marked waiting:/);
        assert.equal(undo.hidden, false);
        await undo.fire('click');
        await page.idle();
        const final = await matterNow(id);
        assert.equal(final.state, 'open');
        assert.equal(final.version, before.version + (peerChanges ? 4 : 2));
        assert.equal(matterWritesOn(page, 'open').length, 1);
      });
    } finally {
      await it.atCommandLine.call('matter_set_state', { matter: id, to: 'open' });
    }
  });
}

for (const wide of [false, true]) {
  for (const action of ['Mark waiting', 'Reopen', 'Undo'] as const) {
    test(`slow ${action} has distinct pending feedback on the ${wide ? 'panel' : 'page'}`, async () => {
      const id = it.brief.matters.registration!;
      if (action === 'Reopen') await it.atCommandLine.call('matter_set_state', { matter: id, to: 'done' });
      try {
        await withPage(`#/matter/${id}`, { wide, grid: stubGrid(WORKS) }, async (page) => {
          const detail = q(page, wide ? '[data-panel-matter]' : '[data-matter]');
          const owner = () => detail.querySelector(action === 'Reopen' ? '[data-reopen]' : '[data-more-anchor]');
          await page.until(() => owner() !== null, 'starting detail');
          if (action === 'Undo') {
            await owner()!.fire('click');
            await chooseInSheet(page, 'waiting');
            await page.until(() => detail.querySelector('.badge-waiting') !== null, 'Waiting before Undo');
          }
          await page.idle();
          const to = action === 'Mark waiting' ? 'waiting' : 'open';
          const hold = action === 'Undo' ? page.hold('matter_get', 5000, (input) => input.matter === id) : page.hold('matter_set_state', 5000, (input) => input.to === to);
          const submit = action === 'Undo' ? q(page, '[data-notice-undo]') : owner()!;
          const announcement = page.document.querySelector('[data-matter-pending-status]');
          const baseline = announcement?.replaced ?? 0;
          try {
            submit.focus();
            await submit.fire('click');
            if (action === 'Mark waiting') await chooseInSheet(page, 'waiting');
            await hold.reached;
            const pending = q(page, `[data-matter-pending="${action}"]`);
            assert.equal(announcement?.replaced, baseline + 1);
            assert.equal(announcement?.textContent, pending.textContent);
            assert.equal(pending.querySelector('button'), null, 'pending is neither Retry nor Undo');
            if (action === 'Reopen') {
              assert.equal(submit.getAttribute('aria-disabled'), 'true');
              assert.equal(submit.textContent, 'Reopening…');
              assert.ok(page.document.activeElement === submit, 'the initiating control keeps focus');
              await submit.fire('click');
              assert.equal(matterWritesOn(page, 'open').length, 1);
            }
            if (action === 'Mark waiting') {
              await owner()!.fire('click');
              await chooseInSheet(page, 'cancel');
              assert.equal(matterWritesOn(page, 'waiting').length, 1);
            }
            assert.equal(announcement?.replaced, baseline + 1, 'repeat and cancel do not reannounce pending');
            const edit = detail.querySelector('[aria-label="Edit kind"]')!;
            edit.focus();
          } finally {
            hold.release();
          }
          await page.idle();
          assert.equal(page.document.querySelector('[data-matter-pending]'), null);
          assert.equal(announcement?.textContent, '');
          assert.equal((await matterNow(id)).state, to);
          assert.equal(page.document.activeElement?.getAttribute('aria-label'), 'Edit kind');
        });
      } finally {
        await it.atCommandLine.call('matter_set_state', { matter: id, to: 'open' });
      }
    });
  }
}

for (const wide of [false, true]) {
  test(`Reopen replaces pending feedback with exact Retry on the ${wide ? 'panel' : 'page'}`, async () => {
    const id = it.brief.matters.registration!;
    await it.atCommandLine.call('matter_set_state', { matter: id, to: 'done' });
    const before = await matterNow(id);
    try {
      await withPage(`#/matter/${id}`, { wide, grid: stubGrid(WORKS) }, async (page) => {
        const detail = q(page, wide ? '[data-panel-matter]' : '[data-matter]');
        await page.until(() => detail.querySelector('[data-reopen]') !== null, 'confirmed Done detail');
        await page.idle();
        const reopen = detail.querySelector('[data-reopen]')!;
        const retryRead = page.hold('matter_get', 5000, (input) => input.matter === id);
        page.rewrite('matter_set_state', unavailableMatterReply, { unsent: true, times: 2, when: (input) => input.to === 'open' });
        try {
          reopen.focus();
          await reopen.fire('click');
          await retryRead.reached;
          assert.ok(page.document.querySelector('[data-matter-pending="Reopen"]'), 'eligibility read remains visibly pending');
          assert.equal(q(page, '[data-matter-pending-status]').replaced, 1);
          assert.equal(reopen.getAttribute('aria-disabled'), 'true');
          assert.equal(q(page, '[data-matter-recovery]').hidden, true);
        } finally {
          retryRead.release();
        }
        await page.idle();
        assert.equal(page.document.querySelector('[data-matter-pending]'), null);
        assert.equal(q(page, '[data-matter-pending-status]').textContent, '');
        assert.equal(reopen.getAttribute('aria-disabled'), 'false');
        assert.equal(reopen.textContent, 'Reopen');
        assert.equal(page.document.activeElement, reopen);
        const retry = q(page, '[data-matter-recovery] button');
        const first = matterWritesOn(page, 'open')[0];
        assert.deepEqual(matterWritesOn(page, 'open'), [first, first]);
        assert.match(retry.textContent, /Retry Reopen/);
        await retry.fire('click');
        await page.idle();
        assert.deepEqual(matterWritesOn(page, 'open'), [first, first, first]);
        const final = await matterNow(id);
        assert.equal(final.state, 'open');
        assert.equal(final.version, before.version + 1, 'only the explicit retry landed');
        assert.equal(q(page, '[data-matter-recovery]').hidden, true);
      });
    } finally {
      await it.atCommandLine.call('matter_set_state', { matter: id, to: 'open' });
    }
  });
}

test('a fresh phone Done after Reopen owns its write while the first Done count reply is held', async () => {
  const id = it.brief.matters.registration!;
  try {
    await withPage('#/', { wide: false, grid: stubGrid(WORKS) }, async (page) => {
      const brief = q(page, '[data-nav-count="brief"]');
      const status = q(page, '[data-brief-motion-status]');
      await page.until(() => brief.textContent !== '', 'initial count');
      const before = Number(brief.textContent);
      page.go(`#/matter/${id}`);
      const detail = q(page, '[data-matter]');
      await page.until(() => detail.querySelector('.brief-done') !== null, 'initial Done');
      await page.idle();
      const firstDone = page.hold('matter_set_state', undefined, (input) => input.matter === id && input.to === 'done');
      let oldCount: ReturnType<StandInPage['hold']> | undefined;
      try {
        await detail.querySelector('.brief-done')!.fire('click');
        await firstDone.reached;
        // The count follows this receipt. Start its wait before delivering
        // the receipt so time spent on Done does not count against the list.
        oldCount = page.hold('brief_list', 5000);
        firstDone.release();
        await oldCount.reached;
        await page.until(() => detail.querySelector('[data-reopen]') !== null, 'Done detail independently of counts');
        await detail.querySelector('[data-reopen]')!.fire('click');
        await page.until(() => detail.querySelector('.brief-done') !== null, 'fresh Open detail');
        assert.equal((await matterNow(id)).state, 'open');
        await afterDoublePress();
        const fresh = detail.querySelector('.brief-done')!;
        assert.equal(fresh.getAttribute('aria-disabled'), 'false', 'an older count draw cannot own the fresh control');
        await fresh.fire('click');
        await page.until(() => detail.querySelector('[data-reopen]') !== null && Number(brief.textContent) === before - 1, 'fresh Done and its count');
        assert.equal(matterWritesOn(page, 'done').length, 2);
        assert.notEqual(matterWritesOn(page, 'done')[0]?.request_id, matterWritesOn(page, 'done')[1]?.request_id);
        const announcements = status.replaced;
        oldCount.release();
        await page.idle();
        assert.equal(status.replaced, announcements, 'the old count does not announce after the newer draw');
        assert.equal(Number(brief.textContent), before - 1);
        assert.equal(matterWritesOn(page, 'open').length, 1);
        assert.equal((await matterNow(id)).state, 'done');
        assert.equal(q(page, '[data-notice-undo]').hidden, false);
      } finally {
        firstDone.release();
        oldCount?.release();
      }
    });
  } finally {
    await it.atCommandLine.call('matter_set_state', { matter: id, to: 'open' });
  }
});

for (const wide of [false, true]) {
  test(`a newer Reopen fences the first unsent Waiting Undo on the ${wide ? 'panel' : 'page'}`, async () => {
    const id = it.brief.matters.registration!;
    await it.atCommandLine.call('matter_set_state', { matter: id, to: 'waiting' });
    const before = await matterNow(id);
    try {
      await withPage(`#/matter/${id}?show=waiting`, { wide, grid: stubGrid(WORKS) }, async (page) => {
        const detail = q(page, wide ? '[data-panel-matter]' : '[data-matter]');
        const undo = q(page, '[data-notice-undo]');
        await page.until(() => detail.querySelector('.brief-done') !== null, 'Waiting detail');
        await detail.querySelector('.brief-done')!.fire('click');
        await page.until(() => detail.querySelector('[data-reopen]') !== null && !undo.hidden, 'Done and its Undo');
        await page.idle();
        const eligibility = page.hold('matter_get', 5000, (input) => input.matter === id);
        const reopen = page.hold('matter_set_state', 5000, (input) => input.matter === id && input.to === 'open');
        try {
          await undo.fire('click');
          await eligibility.reached;
          assert.equal((await matterNow(id)).state, 'done');
          await detail.querySelector('[data-reopen]')!.fire('click');
          await reopen.reached;
          assert.equal((await matterNow(id)).state, 'open');
          eligibility.release();
          await new Promise<void>((resolve) => setImmediate(resolve));
        } finally {
          eligibility.release();
          reopen.release();
        }
        await page.idle();
        const current = await matterNow(id);
        assert.equal(current.state, 'open');
        assert.equal(current.version, before.version + 2);
        assert.equal(matterWritesOn(page, 'waiting').length, 0, 'first Undo never sends');
        assert.equal(matterWritesOn(page, 'open').length, 1);
        assert.ok(detail.querySelector('.badge-open'));
        assert.equal(q(page, '[data-notice]').hidden, true);
        assert.equal(q(page, '[data-matter-recovery]').hidden, true);
      });
    } finally {
      await it.atCommandLine.call('matter_set_state', { matter: id, to: 'open' });
    }
  });
}

for (const seen of [false, true]) {
  test(`Done after a Notes-only revision checks the predecessor when the revision was ${seen ? 'read' : 'unseen'}`, async () => {
    const id = it.brief.matters.registration!;
    const original = await matterNow(id);
    try {
      await withPage(`#/matter/${id}`, { wide: false, grid: stubGrid(WORKS) }, async (page) => {
        const detail = q(page, '[data-matter]');
        const undo = q(page, '[data-notice-undo]');
        await page.until(() => detail.querySelector('.brief-done') !== null, 'original Open detail');
        await page.idle();
        const done = page.hold('matter_set_state', 5000, (input) => input.to === 'done', 'before send');
        const notes = 'Only Notes changed between the click and Done.';
        try {
          await detail.querySelector('.brief-done')!.fire('click');
          await done.reached;
          assert.equal((await it.atCommandLine.call('matter_edit', { matter: id, version: original.version, notes })).result, 'changed');
          if (seen) {
            page.go('#/');
            await page.until(() => detail.children.length === 0, 'the original detail is left');
            page.go(`#/matter/${id}`);
            await page.until(() => detail.textContent.includes(notes), 'the Open predecessor is actually read');
          }
        } finally {
          done.release();
        }
        await page.idle();
        assert.match(q(page, '[data-notice-text]').textContent, /^Done:/);
        assert.equal(undo.hidden, !seen);
        if (seen) {
          await undo.fire('click');
          await page.idle();
        }
        const current = await matterNow(id);
        assert.equal(current.state, seen ? 'open' : 'done');
        assert.equal(current.version, original.version + (seen ? 3 : 2));
        assert.equal(current.notes, notes);
        assert.equal(matterWritesOn(page, 'open').length, Number(seen));
      });
    } finally {
      const current = await matterNow(id);
      await it.atCommandLine.call('matter_edit', { matter: id, version: current.version, notes: original.notes });
      await it.atCommandLine.call('matter_set_state', { matter: id, to: 'open' });
    }
  });
}

for (const previous of ['done', 'waiting'] as const) {
  test(`confirmed ${previous} proves the predecessor while its detail read is held`, async () => {
    const id = it.brief.matters.registration!;
    const before = await matterNow(id);
    try {
      await withPage(`#/matter/${id}`, { wide: false, grid: stubGrid(WORKS) }, async (page) => {
        const detail = q(page, '[data-matter]');
        const undo = q(page, '[data-notice-undo]');
        await page.until(() => detail.querySelector('.badge-open') !== null, 'Open detail');
        await page.idle();
        const detailRead = page.hold('matter_get', 5000, (input) => input.matter === id);
        try {
          const choose = async (to: 'done' | 'waiting') => {
            if (to === 'done') await detail.querySelector('.brief-done')!.fire('click');
            else {
              await detail.querySelector('[data-more-anchor]')!.fire('click');
              await chooseInSheet(page, 'waiting');
            }
          };
          const next = previous === 'done' ? 'waiting' : 'done';
          await choose(previous);
          await detailRead.reached;
          assert.match(q(page, '[data-notice-text]').textContent, previous === 'done' ? /^Done:/ : /^Marked waiting:/);
          assert.ok(detail.querySelector('.badge-open'), 'the older detail is still visible');
          const stale = detail.querySelector(next === 'done' ? '.brief-done' : '[data-more-anchor]')!;
          assert.equal(stale.getAttribute('aria-disabled'), 'true', 'the obsolete action is visibly disabled');
          await stale.fire('click');
          assert.equal(matterWritesOn(page, next).length, 0, 'the old control does not send or queue a write');
          if (next === 'waiting') assert.notEqual(stale.getAttribute('data-more-anchor'), 'on');
        } finally {
          detailRead.release();
        }
        await page.idle();
        assert.equal(matterWritesOn(page, previous === 'done' ? 'waiting' : 'done').length, 0, 'refresh does not replay the old press');
        assert.ok(detail.querySelector(`.badge-${previous}`));
        if (previous === 'done') {
          assert.equal(detail.querySelector('[data-reopen]')?.getAttribute('aria-disabled'), 'false');
          assert.equal(detail.querySelector('[data-more-anchor]'), null);
        } else {
          const next = detail.querySelector('.brief-done')!;
          assert.equal(next.getAttribute('data-done-version'), String(before.version + 1));
          assert.equal(next.getAttribute('aria-disabled'), 'false');
          await next.fire('click');
          await page.until(() => detail.querySelector('.badge-done') !== null && !undo.hidden, 'Done from the current Waiting revision');
          const [done] = matterWritesOn(page, 'done');
          assert.equal(matterWritesOn(page, 'done').length, 1);
          assert.notEqual(done?.request_id, matterWritesOn(page, 'waiting')[0]?.request_id);
          await undo.fire('click');
          await page.idle();
        }
        const current = await matterNow(id);
        assert.equal(current.state, previous);
        assert.equal(current.version, before.version + (previous === 'done' ? 1 : 3));
        assert.equal(matterWritesOn(page, previous).length, previous === 'done' ? 1 : 2);
        assert.equal(matterWritesOn(page, 'open').length, 0);
      });
    } finally {
      await it.atCommandLine.call('matter_set_state', { matter: id, to: 'open' });
    }
  });
  }

for (const moreFirst of [true, false]) {
  test(`Waiting then Done uses the exact predecessor when ${moreFirst ? 'More' : 'Done'} replies first`, async () => {
    const id = it.brief.matters.registration!;
    const { title, version } = await matterNow(id);
    try {
      await withPage('#/', { wide: moreFirst, grid: stubGrid(WORKS) }, async (page) => {
        await page.until(() => q(page, '[data-nav-count="brief"]').textContent !== '', 'initial Brief count');
        page.go(`#/matter/${id}`);
        const detail = q(page, moreFirst ? '[data-panel-matter]' : '[data-matter]');
        const note = q(page, '[data-notice-text]');
        const undo = q(page, '[data-notice-undo]');
        const status = q(page, '[data-brief-motion-status]');
        await page.until(() => detail.querySelector('.brief-done') !== null, 'open matter');
        await page.idle();
        const announcements = status.replaced;
        const more = page.hold('matter_set_state', 5000, (input) => input.to === 'waiting');
        let done: ReturnType<StandInPage['hold']> | undefined;
        let redraw: ReturnType<StandInPage['hold']> | undefined;
        try {
          await detail.querySelector('[data-more-anchor]')!.fire('click');
          await q(page, '[id="more"]').fire('click', { target: q(page, '[data-more="waiting"]') });
          await more.reached;
          assert.equal((await matterNow(id)).state, 'waiting', 'More landed before Done was sent');
          done = page.hold('matter_set_state', 5000, (input) => input.to === 'done');
          const control = detail.querySelector('.brief-done')!;
          control.focus();
          await control.fire('click');
          await done.reached;
          assert.equal((await matterNow(id)).state, 'done', 'both writes landed before either reply was delivered');
          if (moreFirst) {
            const reads = page.requests.filter(({ operation }) => operation === 'matter_get').length;
            more.release();
            await page.until(() => note.textContent.startsWith('Marked waiting:') || page.requests.filter(({ operation }) => operation === 'matter_get').length > reads, 'the older More reply is handled');
            assert.equal(control.getAttribute('aria-disabled'), 'true', 'More leaves the newer Done in flight');
          } else {
            redraw = page.hold('brief_list', 5000);
            done.release();
            await redraw.reached;
            assert.equal(note.textContent, `Done: ${title}.`);
            more.release();
            // Both replies are ready to consume while the fixture still holds the redraw.
            await new Promise<void>((resolve) => setImmediate(resolve));
          }
        } finally {
          more.release();
          done?.release();
          redraw?.release();
        }
        await page.idle();
        assert.equal(note.textContent, `Done: ${title}.`);
        assert.equal(undo.hidden, !moreFirst, 'a held predecessor receipt cannot prove an inverse');
        assert.equal(status.replaced, announcements + 1, 'one confirmed count announcement');
        assert.match(status.textContent, /^The Brief has \d+ matters?\.$/);
        if (moreFirst) {
          undo.focus();
          await undo.fire('click');
          await page.idle();
        }
        const current = await matterNow(id);
        assert.equal(current.state, moreFirst ? 'waiting' : 'done');
        assert.equal(current.version, version + (moreFirst ? 3 : 2));
        assert.equal(matterWritesOn(page, 'waiting').length, moreFirst ? 2 : 1);
        assert.equal(matterWritesOn(page, 'open').length, 0, 'Undo never uses the stale Open row');
      });
    } finally {
      await it.atCommandLine.call('matter_set_state', { matter: id, to: 'open' });
    }
  });
}

for (const doneFirst of [true, false]) {
  test(`Done then Waiting uses the exact predecessor when ${doneFirst ? 'Done' : 'More'} replies first`, async () => {
    const id = it.brief.matters.registration!;
    const { title, version } = await matterNow(id);
    try {
      await withPage('#/', { wide: doneFirst, grid: stubGrid(WORKS) }, async (page) => {
        await page.until(() => q(page, '[data-nav-count="brief"]').textContent !== '', 'initial Brief count');
        page.go(`#/matter/${id}`);
        const detail = q(page, doneFirst ? '[data-panel-matter]' : '[data-matter]');
        const note = q(page, '[data-notice-text]');
        const status = q(page, '[data-brief-motion-status]');
        const undo = q(page, '[data-notice-undo]');
        const waitingNav = q(page, '[data-nav="waiting"]');
        await page.until(() => detail.querySelector('.brief-done') !== null, 'open matter');
        await page.idle();
        const announcements = status.replaced;
        const done = page.hold('matter_set_state', 5000, (input) => input.to === 'done');
        let more: ReturnType<StandInPage['hold']> | undefined;
        let redraw: ReturnType<StandInPage['hold']> | undefined;
        try {
          const control = detail.querySelector('.brief-done')!;
          control.focus();
          await control.fire('click');
          await done.reached;
          assert.equal((await matterNow(id)).state, 'done');
          more = page.hold('matter_set_state', 5000, (input) => input.to === 'waiting');
          await detail.querySelector('[data-more-anchor]')!.fire('click');
          await q(page, '[id="more"]').fire('click', { target: q(page, '[data-more="waiting"]') });
          await more.reached;
          assert.equal((await matterNow(id)).state, 'waiting');
          if (doneFirst) {
            const reads = page.requests.filter(({ operation }) => operation === 'matter_get').length;
            done.release();
            await page.until(() => note.textContent.startsWith('Done:') || page.requests.filter(({ operation }) => operation === 'matter_get').length > reads, 'the older Done reply is handled');
            assert.equal(note.textContent, '', 'a losing Done cannot display a success or Undo');
            assert.equal(status.replaced, announcements);
          } else {
            redraw = page.hold('brief_list', 5000);
            more.release();
            await redraw.reached;
            assert.equal(note.textContent, `Marked waiting: ${title}.`);
            waitingNav.focus();
            done.release();
            await new Promise<void>((resolve) => setImmediate(resolve));
          }
        } finally {
          done.release();
          more?.release();
          redraw?.release();
        }
        await page.idle();
        assert.equal(note.textContent, `Marked waiting: ${title}.`);
        assert.equal(q(page, '[data-notice-mark]').hidden, true);
        assert.equal(undo.hidden, !doneFirst);
        assert.equal(status.replaced, announcements + 1);
        assert.match(status.textContent, /^The Brief has \d+ matters?\. Waiting has \d+ matters?\.$/);
        assert.equal(detail.querySelector('[data-reopen]'), null);
        assert.ok(page.document.activeElement === (doneFirst ? detail.querySelector('[data-more-anchor]') : waitingNav),
          'the winning More restores its control or preserves a deliberate focus move');
        if (doneFirst) {
          undo.focus();
          await undo.fire('click');
          await page.idle();
          assert.notEqual(page.document.activeElement, undo, 'focus leaves the closed notice');
        }
        const current = await matterNow(id);
        assert.equal(current.state, doneFirst ? 'done' : 'waiting');
        assert.equal(current.version, version + (doneFirst ? 3 : 2));
        assert.equal(matterWritesOn(page, 'done').length, doneFirst ? 2 : 1);
        assert.equal(matterWritesOn(page, 'open').length, 0, 'Undo never uses the stale Open row');
      });
    } finally {
      await it.atCommandLine.call('matter_set_state', { matter: id, to: 'open' });
    }
  });
}

test('winning More Undo stays usable past the notice lifetime while the older Done is held before sending', async () => {
  const id = it.brief.matters.registration!;
  const { title } = await matterNow(id);
  try {
    await withPage(`#/matter/${id}`, { wide: false }, async (page) => {
      const detail = q(page, '[data-matter]');
      const notice = q(page, '[data-notice]');
      const undo = q(page, '[data-notice-undo]');
      await page.until(() => detail.querySelector('.brief-done') !== null, 'open matter');
      const done = page.hold('matter_set_state', 5000, (input) => input.to === 'done', 'before send');
      page.rewrite('matter_set_state', unavailableMatterReply, { unsent: true, when: (input) => input.to === 'done' });
      try {
        await detail.querySelector('.brief-done')!.fire('click');
        await done.reached;
        await detail.querySelector('[data-more-anchor]')!.fire('click');
        await q(page, '[id="more"]').fire('click', { target: q(page, '[data-more="waiting"]') });
        await page.until(() => q(page, '[data-notice-text]').textContent === `Marked waiting: ${title}.`, 'confirmed More');
        assert.equal((await matterNow(id)).state, 'waiting');
        await new Promise((resolve) => setTimeout(resolve, 8200));
        assert.equal(notice.hidden, false, 'the winning Undo survives the ordinary notice lifetime');
        const expectedDone = matterWritesOn(page, 'done');
        page.rewrite('matter_set_state', unavailableMatterReply, { when: (input) => input.to === 'open' });
        undo.focus();
        await undo.fire('click');
        await eventually(async () => (await matterNow(id)).state === 'open', 'Undo lands before releasing Done');
        await page.until(() => matterWritesOn(page, 'open').length === 2, 'Undo retries its lost reply while Done is held');
        assert.notEqual(page.document.activeElement, undo);
        assert.equal(notice.hidden, true);
        const [sent, retry] = matterWritesOn(page, 'open');
        assert.ok(sent?.request_id);
        assert.equal(sent.matter, id);
        assert.deepEqual(retry, sent);
        assert.deepEqual(matterWritesOn(page, 'done'), expectedDone);
      } finally {
        done.release();
      }
      await page.idle();
      assert.equal(matterWritesOn(page, 'done').length, 1, 'the displaced Done cannot resend');
      assert.equal(matterWritesOn(page, 'open').length, 2);
      assert.equal((await matterNow(id)).state, 'open');
      assert.equal(notice.hidden, true, 'the older failure does not replace Undo feedback');
    });
  } finally {
    await it.atCommandLine.call('matter_set_state', { matter: id, to: 'open' });
  }
});

for (const outsideChange of [false, true]) {
  test(`late unavailable Done preserves detail focus ${outsideChange ? 'through an external refresh' : 'without redrawing the winning detail'}`, async () => {
    const id = it.brief.matters.registration!;
    const wide = outsideChange;
    try {
      await withPage('#/', { wide, grid: stubGrid(WORKS) }, async (page) => {
        await page.until(() => q(page, '[data-nav-count="brief"]').textContent !== '', 'initial counts');
        page.go(`#/matter/${id}`);
        const detail = q(page, wide ? '[data-panel-matter]' : '[data-matter]');
        const status = q(page, '[data-brief-motion-status]');
        await page.until(() => detail.querySelector('.brief-done') !== null, 'open matter');
        await page.idle();
        const announcements = status.replaced;
        const done = page.hold('matter_set_state', 5000, (input) => input.to === 'done', 'before send');
        page.rewrite('matter_set_state', unavailableMatterReply, { unsent: true, when: (input) => input.to === 'done' });
        let active: PageNode;
        let rendered: number;
        try {
          await detail.querySelector('.brief-done')!.fire('click');
          await done.reached;
          const more = detail.querySelector('[data-more-anchor]')!;
          more.focus();
          await more.fire('click');
          await q(page, '[id="more"]').fire('click', { target: q(page, '[data-more="waiting"]') });
          await page.until(() => detail.querySelector('.badge-waiting') !== null, 'Waiting has been drawn');
          const edit = detail.querySelector(outsideChange ? '[aria-label="Edit notes"]' : '[aria-label="Edit kind"]')!;
          if (outsideChange) {
            await edit.fire('click');
            active = detail.querySelector('textarea')!;
            active.value = 'Synthetic draft from this screen';
            await active.fire('input');
            await it.atCommandLine.call('matter_set_state', { matter: id, to: 'open' });
          } else {
            edit.focus();
            active = edit;
          }
          rendered = detail.replaced;
        } finally {
          done.release();
        }
        await page.idle();
        assert.equal(matterWritesOn(page, 'done').length, 1);
        assert.equal(status.replaced, announcements + 1);
        assert.equal(q(page, '[data-notice]').hidden, outsideChange);
        assert.equal(q(page, '[data-notice-undo]').hidden, outsideChange);
        if (outsideChange) {
          const editor = detail.querySelector('textarea')!;
          assert.ok(detail.querySelector('.badge-open'), 'the external disposition is shown');
          assert.equal(editor.value, 'Synthetic draft from this screen');
          assert.ok(page.document.activeElement === editor, 'the active editor keeps focus');
          assert.notEqual(editor, active, 'the refresh applied the newer matter');
        } else {
          assert.match(q(page, '[data-notice-text]').textContent, /^Marked waiting:/);
          assert.equal(detail.replaced, rendered, 'the authoritative matter is already rendered');
          assert.ok(page.document.activeElement === active, 'the original Edit kind keeps focus');
          await active.fire('click');
          assert.ok(page.document.activeElement === detail.querySelector('[aria-label="Kind"]'), 'Edit kind opens its editor');
        }
      });
    } finally {
      await it.atCommandLine.call('matter_set_state', { matter: id, to: 'open' });
    }
  });
}

for (const editing of ['kind', 'notes', 'draft'] as const) {
  test(`the winning redraw keeps deliberate ${editing} focus after the older Done reply`, async () => {
    const id = it.brief.matters.registration!;
    try {
      await withPage('#/', { wide: true, grid: stubGrid(WORKS) }, async (page) => {
        await page.until(() => q(page, '[data-nav-count="brief"]').textContent !== '', 'initial counts');
        page.go(`#/matter/${id}`);
        const detail = q(page, '[data-panel-matter]');
        const status = q(page, '[data-brief-motion-status]');
        await page.until(() => detail.querySelector('.brief-done') !== null, 'open matter');
        await page.idle();
        const announcements = status.replaced;
        const done = page.hold('matter_set_state', 5000, (input) => input.to === 'done');
        let redraw: ReturnType<StandInPage['hold']> | undefined;
        const field = editing === 'kind' ? 'kind' : 'notes';
        try {
          await detail.querySelector('.brief-done')!.fire('click');
          await done.reached;
          assert.equal((await matterNow(id)).state, 'done');
          redraw = page.hold('brief_list', 5000);
          const more = detail.querySelector('[data-more-anchor]')!;
          more.focus();
          await more.fire('click');
          await q(page, '[id="more"]').fire('click', { target: q(page, '[data-more="waiting"]') });
          await redraw.reached;
          assert.equal((await matterNow(id)).state, 'waiting');
          if (editing === 'kind') {
            done.release();
            await page.until(() => detail.querySelector('.brief-done')?.getAttribute('data-done-saving') === 'no', 'the older Done retired');
          }
          const edit = detail.querySelector(`[aria-label="Edit ${field}"]`)!;
          edit.focus();
          if (editing === 'draft') {
            await edit.fire('click');
            const editor = detail.querySelector('textarea')!;
            editor.value = 'Synthetic draft during the redraw';
            await editor.fire('input');
          }
          done.release();
          await page.until(() => detail.querySelector('.brief-done')?.getAttribute('data-done-saving') === 'no', 'the older Done retired');
          assert.equal(detail.querySelector('.brief-done')?.getAttribute('aria-disabled'), 'true', 'the obsolete Open control still cannot act');
        } finally {
          done.release();
          redraw?.release();
        }
        await page.idle();
        assert.ok(detail.querySelector('.badge-waiting'), 'the necessary redraw took place');
        assert.equal(matterWritesOn(page, 'done').length, 1);
        assert.equal(status.replaced, announcements + 1);
        assert.match(q(page, '[data-notice-text]').textContent, /^Marked waiting:/);
        assert.equal(q(page, '[data-notice-undo]').hidden, true, 'the predecessor reply was still held when Waiting confirmed');
        if (editing === 'draft') {
          const editor = detail.querySelector('textarea')!;
          assert.equal(editor.value, 'Synthetic draft during the redraw');
          assert.ok(page.document.activeElement === editor, 'the active editor keeps focus');
        } else {
          const edit = detail.querySelector(`[aria-label="Edit ${field}"]`)!;
          assert.ok(page.document.activeElement === edit, `Edit ${field} keeps focus across replacement`);
          await edit.fire('click');
          assert.ok(page.document.activeElement === detail.querySelector(field === 'kind' ? 'select[aria-label="Kind"]' : 'textarea'),
            `Edit ${field} opens its editor`);
        }
      });
    } finally {
      await it.atCommandLine.call('matter_set_state', { matter: id, to: 'open' });
    }
  });
}

for (const [wide, continuation] of [
  [true, 'date'], [false, 'date'], [false, 'menu'], [false, 'kind'], [true, 'notes'], [true, 'newer matter'],
  [true, 'newer gap'], [false, 'newer gap'], [false, 'newer moved'],
] as const) {
  test(`a late Waiting receipt keeps the ${continuation} continuation on the ${wide ? 'panel' : 'page'}`, async () => {
    const id = it.brief.matters.registration!;
    const original = await matterNow(id);
    const newer = continuation.startsWith('newer');
    const gap = continuation === 'newer gap' || continuation === 'newer moved';
    try {
      await withPage('#/', { wide, grid: stubGrid(WORKS) }, async (page) => {
        const brief = q(page, '[data-nav-count="brief"]');
        const waiting = q(page, '[data-nav-count="waiting"]');
        const status = q(page, '[data-brief-motion-status]');
        const sheet = q(page, '[id="more"]') as PageNode & { scrollTop: number };
        const date = q(page, '[data-more-day]');
        await page.until(() => brief.textContent !== '', 'initial Brief counts');
        const oldWaiting = Number(waiting.textContent);
        page.go(`#/matter/${id}`);
        const detail = q(page, wide ? '[data-panel-matter]' : '[data-matter]');
        await page.until(() => detail.querySelector('.badge-open') !== null, 'open matter');
        await page.idle();
        const announcements = status.replaced;
        const done = page.hold('matter_set_state', 5000, (input) => input.to === 'done');
        let more: ReturnType<StandInPage['hold']> | undefined;
        let read: ReturnType<StandInPage['hold']> | undefined;
        let target: PageNode;
        let badges: number[];
        let replacements: number;
        try {
          await detail.querySelector('.brief-done')!.fire('click');
          await done.reached;
          more = page.hold('matter_set_state', 5000, (input) => input.to === 'waiting');
          await detail.querySelector('[data-more-anchor]')!.fire('click');
          await chooseInSheet(page, 'waiting');
          await more.reached;
          done.release();
          await page.until(() => detail.querySelector('.badge-waiting') !== null &&
            Number(waiting.textContent) === oldWaiting + 1, 'Waiting is drawn without a confirmation');
          assert.equal(q(page, '[data-notice]').hidden, true);
          assert.equal(status.replaced, announcements);
          badges = [brief.replaced, waiting.replaced];
          replacements = detail.replaced;

          if (continuation === 'kind') {
            target = detail.querySelector('[aria-label="Edit kind"]')!;
          } else if (continuation === 'notes') {
            await typeNotes(detail, 'Synthetic note during the held receipt');
            target = detail.querySelector('textarea')!;
          } else {
            await detail.querySelector('[data-more-anchor]')!.fire('click');
            sheet.scrollTop = 22;
            target = continuation === 'menu' ? q(page, '[data-more="tomorrow"]') : date;
            if (target === date) date.value = newer ? '2027-01-14' : '2027-06-17';
          }
          target.focus();
          if (gap) {
            for (const notes of ['First outside note', 'Newer Notes from another session']) {
              const current = await matterNow(id);
              assert.equal((await it.atCommandLine.call('matter_edit', {
                matter: id, version: current.version, notes,
              })).result, 'changed');
            }
            if (continuation === 'newer moved') {
              target = q(page, '[data-nav="waiting"]');
              target.focus();
            }
          }
          if (continuation === 'newer matter') {
            read = page.hold('matter_get', 5000, (input) => input.matter === id);
            more.release();
            await read.reached;
            const current = await matterNow(id);
            assert.equal((await it.atCommandLine.call('matter_edit', {
              matter: id, version: current.version, notes: 'Newer Notes from another session',
            })).result, 'changed');
          }
        } finally {
          done.release();
          more?.release();
          read?.release();
        }
        await page.idle();
        assert.equal(status.replaced, announcements + Number(!gap), 'an unverified gap does not announce');
        assert.deepEqual([brief.replaced, waiting.replaced], badges, 'no second badge transition');
        if (!gap) assert.match(q(page, '[data-notice-text]').textContent, /^Marked waiting:/);
        assert.equal(q(page, '[data-notice-undo]').hidden, gap);
        assert.equal(matterWritesOn(page, 'done').length, 1);
        assert.equal(matterWritesOn(page, 'waiting').length, 1);
        assert.equal(matterWritesOn(page, 'snoozed').length, 0);
        if (newer) {
          assert.equal(sheet.popoverOpen, false, 'a newer detail closes the old menu');
          assert.match(detail.textContent, /Newer Notes from another session/);
          const replacement = detail.querySelector('[data-more-anchor]')!;
          assert.ok(page.document.activeElement === (continuation === 'newer moved' ? target : replacement),
            'restore the replacement opener only when the closed menu still owned focus');
          await replacement.fire('click');
          assert.equal(sheet.popoverOpen, true);
          assert.equal(date.value, '', 'the replacement More opens without the obsolete date');
        } else {
          assert.equal(sheet.popoverOpen, continuation !== 'kind' && continuation !== 'notes');
          assert.ok(page.document.activeElement === target, 'the exact focused control remains');
          assert.equal(detail.replaced, replacements, 'the already-current detail is not replaced');
          if (continuation === 'kind') {
            await target.fire('click');
            assert.ok(page.document.activeElement === detail.querySelector('[aria-label="Kind"]'));
          } else if (continuation === 'notes') {
            assert.equal(target.value, 'Synthetic note during the held receipt');
          } else {
            assert.equal(sheet.scrollTop, 22);
            assert.equal(date.value, continuation === 'date' ? '2027-06-17' : '');
            await chooseInSheet(page, 'cancel');
            assert.equal(sheet.popoverOpen, false, 'explicit Cancel still closes More');
            await detail.querySelector('[data-more-anchor]')!.fire('click');
            assert.equal(date.value, '', 'a new More opening starts without the canceled date');
          }
        }
      });
    } finally {
      if (newer) {
        const current = await matterNow(id);
        await it.atCommandLine.call('matter_edit', { matter: id, version: current.version, notes: original.notes });
      }
      await it.atCommandLine.call('matter_set_state', { matter: id, to: 'open' });
    }
  });
}

for (const landed of [false, true]) {
  test(`an older More with a ${landed ? 'landed' : 'pre-send'} lost reply cannot replay over a confirmed Done`, async () => {
    const id = it.brief.matters.registration!;
    try {
      await withPage('#/', { wide: false }, async (page) => {
        await page.until(() => q(page, '[data-nav-count="brief"]').textContent !== '', 'initial Brief count');
        page.go(`#/matter/${id}`);
        const detail = q(page, '[data-matter]');
        const notice = q(page, '[data-notice]');
        const undo = q(page, '[data-notice-undo]');
        const status = q(page, '[data-brief-motion-status]');
        await page.until(() => detail.querySelector('.brief-done') !== null, 'open matter');
        await page.idle();
        const announcements = status.replaced;
        const more = page.hold('matter_set_state', 5000, (input) => input.to === 'waiting', landed ? 'reply' : 'before send');
        page.rewrite('matter_set_state', unavailableMatterReply, { unsent: !landed, when: (input) => input.to === 'waiting' });
        try {
          await detail.querySelector('[data-more-anchor]')!.fire('click');
          await q(page, '[id="more"]').fire('click', { target: q(page, '[data-more="waiting"]') });
          await more.reached;
          assert.equal((await matterNow(id)).state, landed ? 'waiting' : 'open');
          await detail.querySelector('.brief-done')!.fire('click');
          await page.until(() => detail.querySelector('[data-reopen]') !== null, 'Done is confirmed and drawn');
          assert.match(q(page, '[data-notice-text]').textContent, /^Done:/);
        } finally {
          more.release();
        }
        await page.idle();
        assert.equal(matterWritesOn(page, 'waiting').length, 1, 'no More replay over Done');
        assert.equal((await matterNow(id)).state, 'done');
        assert.equal(notice.hidden, false);
        assert.equal(undo.hidden, landed, 'a lost landed predecessor cannot prove an inverse');
        assert.match(q(page, '[data-notice-text]').textContent, /^Done:/);
        assert.equal(status.replaced, announcements + 1);
      });
    } finally {
      await it.atCommandLine.call('matter_set_state', { matter: id, to: 'open' });
    }
  });
}

for (const change of ['none', 'reopened', 'Notes only', 'late older read'] as const) {
  test(`a Done receipt uses the newest ordinary detail read with ${change}`, async () => {
    const id = it.brief.matters.registration!;
    const original = await matterNow(id);
    try {
      await withPage('#/', { wide: false, grid: stubGrid(WORKS) }, async (page) => {
        const status = q(page, '[data-brief-motion-status]');
        await page.until(() => q(page, '[data-nav-count="brief"]').textContent !== '', 'initial Brief count');
        page.go(`#/matter/${id}`);
        const detail = q(page, '[data-matter]');
        await page.until(() => detail.querySelector('.badge-open') !== null, 'open matter');
        await page.idle();
        const announcements = status.replaced;
        const done = page.hold('matter_set_state', 5000, (input) => input.to === 'done');
        let olderRead: ReturnType<StandInPage['hold']> | undefined;
        try {
          await detail.querySelector('.brief-done')!.fire('click');
          await done.reached;
          if (change !== 'none') {
            page.go('#/');
            await page.until(() => detail.children.length === 0, 'detail left before the ordinary read');
            if (change === 'late older read') {
              olderRead = page.hold('matter_get', 5000, (input) => input.matter === id);
              page.go(`#/matter/${id}`);
              await olderRead.reached;
              page.go('#/');
              await page.until(() => q(page, '[data-view="matter"]').hidden, 'the old read is from a departed route');
            }
            if (change === 'Notes only') {
              const current = await matterNow(id);
              assert.equal((await it.atCommandLine.call('matter_edit', {
                matter: id, version: current.version, notes: 'The other session saved only Notes.',
              })).result, 'changed');
            } else {
              assert.equal((await it.atCommandLine.call('matter_set_state', { matter: id, to: 'open' })).result, 'changed');
            }
            page.go(`#/matter/${id}`);
            await page.until(() => change === 'Notes only' ? detail.textContent.includes('saved only Notes') :
              detail.querySelector('.badge-open') !== null, 'the ordinary read draws the newer version');
          }
        } finally {
          olderRead?.release();
          done.release();
        }
        await page.idle();
        assert.equal(matterWritesOn(page, 'done').length, 1);
        if (change === 'reopened' || change === 'late older read') {
          assert.ok(detail.querySelector('.badge-open'));
          assert.equal(q(page, '[data-notice]').hidden, true, 'a stale receipt offers neither success nor Undo');
          assert.equal(status.replaced, announcements);
        } else {
          assert.ok(detail.querySelector('.badge-done'));
          assert.match(q(page, '[data-notice-text]').textContent, /^Done:/);
          assert.equal(q(page, '[data-notice-undo]').hidden, false);
          if (change === 'none') assert.equal(status.replaced, announcements + 1);
          else assert.match(detail.textContent, /saved only Notes/);
        }
      });
    } finally {
      if (change === 'Notes only') {
        const current = await matterNow(id);
        await it.atCommandLine.call('matter_edit', { matter: id, version: current.version, notes: original.notes });
      }
      await it.atCommandLine.call('matter_set_state', { matter: id, to: 'open' });
    }
  });
}

for (const wide of [false, true]) {
  for (const newer of ['Open', 'Done', 'Done with Notes'] as const) {
    test(`the first Done receipt's own refresh checks ${newer} on the ${wide ? 'panel' : 'page'}`, async () => {
      const id = it.brief.matters.registration!;
      const original = await matterNow(id);
      try {
        await withPage('#/', { wide, grid: stubGrid(WORKS) }, async (page) => {
          const count = q(page, '[data-nav-count="brief"]');
          const status = q(page, '[data-brief-motion-status]');
          await page.until(() => count.textContent !== '', 'initial Brief count');
          const before = Number(count.textContent);
          page.go(`#/matter/${id}`);
          const detail = q(page, wide ? '[data-panel-matter]' : '[data-matter]');
          await page.until(() => detail.querySelector('.badge-open') !== null, 'original Open detail');
          await page.idle();
          const announcements = status.replaced;
          const done = page.hold('matter_set_state', 5000, (input) => input.matter === id && input.to === 'done');
          try {
            const control = detail.querySelector('.brief-done')!;
            control.focus();
            await control.fire('click');
            await done.reached;
            const reads = page.requests.filter(({ operation }) => operation === 'matter_get' || operation === 'brief_list').length;
            assert.equal((await matterNow(id)).state, 'done');
            if (newer === 'Open') {
              assert.equal((await it.atCommandLine.call('matter_set_state', { matter: id, to: 'open' })).result, 'changed');
            } else if (newer === 'Done with Notes') {
              assert.equal((await it.atCommandLine.call('matter_edit', {
                matter: id, version: original.version + 1, notes: 'Newer Notes after Done.',
              })).result, 'changed');
            }
            assert.equal(page.requests.filter(({ operation }) => operation === 'matter_get' || operation === 'brief_list').length, reads,
              'the page made no read before the receipt');
          } finally {
            done.release();
          }
          await page.idle();
          const final = await matterNow(id);
          assert.equal(final.version, original.version + (newer === 'Done' ? 1 : 2));
          assert.equal(final.state, newer === 'Open' ? 'open' : 'done');
          assert.equal(matterWritesOn(page, 'done').length, 1);
          assert.equal(Number(count.textContent), before - Number(newer !== 'Open'));
          assert.ok(detail.querySelector(newer === 'Open' ? '.badge-open' : '.badge-done'));
          assert.equal(q(page, '[data-notice]').hidden, newer === 'Open');
          assert.equal(q(page, '[data-notice-undo]').hidden, newer === 'Open');
          assert.equal(status.replaced, announcements + Number(newer !== 'Open'));
          assert.equal(page.document.activeElement?.getAttribute(newer === 'Open' ? 'data-done-for' : 'data-reopen'), newer === 'Open' ? id : '');
          if (newer === 'Done with Notes') assert.match(detail.textContent, /Newer Notes after Done/);
        });
      } finally {
        if (newer === 'Done with Notes') {
          const final = await matterNow(id);
          await it.atCommandLine.call('matter_edit', { matter: id, version: final.version, notes: original.notes });
        }
        await it.atCommandLine.call('matter_set_state', { matter: id, to: 'open' });
      }
    });
  }
}

for (const retry of [false, true]) {
  test(`Done announces each pending ${retry ? 'retry' : 'send'} once with its stable name`, async () => {
    const id = it.brief.matters.registration!;
    try {
      await withPage('#/', { wide: !retry, grid: stubGrid(WORKS) }, async (page) => {
        const status = q(page, '[data-matter-pending-status]');
        const counts = q(page, '[data-brief-motion-status]');
        await page.until(() => q(page, '[data-nav-count="brief"]').textContent !== '', 'starting counts');
        page.go(`#/matter/${id}`);
        const detail = q(page, retry ? '[data-matter]' : '[data-panel-matter]');
        await page.until(() => detail.querySelector('.brief-done') !== null, 'Open detail');
        await page.idle();
        const startingCount = counts.replaced;
        const start = status.replaced;
        const done = detail.querySelector('.brief-done')!;
        const reply = page.hold('matter_set_state', 5000, (input) => input.to === 'done');
        if (retry) page.rewrite('matter_set_state', unavailableMatterReply, { times: 2, unsent: true, when: (input) => input.to === 'done' });
        try {
          done.focus();
          await done.fire('click');
          await reply.reached;
          assert.equal(done.getAttribute('aria-label'), 'Done');
          assert.equal(done.getAttribute('data-done-saving'), 'yes');
          assert.equal(page.document.querySelector('[data-matter-pending="Done"]'), null, 'the inline indicator is enough');
          assert.match(status.textContent, /^Saving Done for /);
          assert.equal(status.replaced, start + 1);
          assert.equal(counts.replaced, startingCount);
        } finally {
          reply.release();
        }
        await page.idle();
        assert.equal(status.textContent, '');
        if (retry) {
          const original = matterWritesOn(page, 'done')[0];
          const control = q(page, '[data-matter-recovery] button');
          const eligibility = page.hold('matter_get', 5000, (input) => input.matter === id);
          const retryStart = status.replaced;
          try {
            await control.fire('click');
            await eligibility.reached;
            assert.match(status.textContent, /^Saving Done for /);
            assert.equal(page.document.querySelector('[data-matter-pending="Done"]'), null, 'the inline retry indicator is enough');
            assert.equal(status.replaced, retryStart + 1);
            assert.equal(counts.replaced, startingCount);
          } finally {
            eligibility.release();
          }
          await page.idle();
          assert.deepEqual(matterWritesOn(page, 'done'), [original, original, original]);
        }
        assert.equal(status.textContent, '');
        assert.equal(counts.replaced, startingCount + 1);
        assert.equal((await matterNow(id)).state, 'done');
      });
    } finally {
      await it.atCommandLine.call('matter_set_state', { matter: id, to: 'open' });
    }
  });
}

for (const wide of [true, false]) {
  test(`Done pending follows the visible control across ${wide ? 'a filter during Retry' : 'a view change during send'}`, async () => {
    const id = it.brief.matters.registration!;
    const original = await matterNow(id);
    try {
      const window = {
        requestAnimationFrame: (frame: () => void) => setImmediate(frame),
        getComputedStyle: () => ({ overflowX: 'visible', overflowY: 'auto' }),
      };
      await withPage('#/', { wide, grid: stubGrid(WORKS), window }, async (page) => {
        const status = q(page, '[data-matter-pending-status]');
        const indicator = () => page.document.querySelector('[data-matter-pending="Done"]');
        const inline = () => page.document.querySelector(`.stub-row [data-done-for="${id}"][data-done-saving="yes"]`);
        let clip = 0;
        let labelTop = 30;
        const geometry = () => {
          const button = inline();
          const label = button?.querySelector('.brief-done-pending');
          assert.ok(label);
          const owner = q(page, wide ? '[data-scroll="rows"]' : 'body');
          Object.assign(q(page, 'html'), { clientWidth: 200, clientHeight: 200 });
          Object.assign(owner, { clientTop: 0, clientHeight: 100, getBoundingClientRect: () => ({ top: clip }) });
          Object.assign(button!, { parentElement: owner });
          Object.assign(label, { getBoundingClientRect: () => ({ left: 40, right: 100, top: labelTop, bottom: labelTop + 18, width: 60, height: 18 }) });
        };
        await page.until(() => stubTitles(page).includes(original.title), 'the starting row');
        let activate = doneOf(page, original.title);
        if (wide) {
          page.rewrite('matter_set_state', unavailableMatterReply, { times: 2, unsent: true, when: (input) => input.to === 'done' });
          await activate.fire('click');
          await page.idle();
          activate = q(page, '[data-matter-recovery] button');
        }
        const announcements = status.replaced;
        const delay = page.hold('matter_set_state', 5000, (input) => input.to === 'done', wide ? 'reply' : 'before send');
        try {
          await activate.fire('click');
          await delay.reached;
          assert.ok(inline());
          assert.equal(indicator(), null);
          const filter = q(page, '[data-filter]');
          if (wide) {
            filter.focus();
            filter.value = 'synthetic text matching no matter';
            await filter.fire('input');
            await page.until(() => q(page, '[data-kinds]').hidden, 'the filter hides the row');
          } else {
            page.go('#/?show=waiting');
            await page.until(() => !stubTitles(page).includes(original.title), 'the Waiting view has no inline action');
          }
          assert.equal(indicator()?.textContent, `Saving Done for ${original.title}…`);
          assert.equal(status.replaced, announcements + 1);
          if (wide) {
            assert.equal(page.document.activeElement, filter);
            filter.value = '';
            await filter.fire('input');
            await page.until(() => !q(page, '[data-kinds]').hidden, 'the unfiltered grid returns');
          } else {
            page.go('#/');
            await page.until(() => inline() !== null, 'the Brief restores the inline control');
          }
          geometry();
          for (const [top, showStack] of [[49, true], [36, true], [0, false], [49, true]] as const) {
            clip = top;
            await page.document.fire('scroll');
            await new Promise<void>((resolve) => setImmediate(resolve));
            assert.equal(indicator() !== null, showStack, `scroll region starts at ${top}px`);
          }
          if (!wide) {
            clip = 0;
            const header = q(page, 'header.bar');
            Object.assign(header, { getBoundingClientRect: () => ({ left: 0, right: 200, top: 0, bottom: 53 }) });
            for (const [top, showStack] of [[56, false], [42, true], [15, true], [56, false]] as const) {
              labelTop = top;
              await page.document.fire('scroll');
              await new Promise<void>((resolve) => setImmediate(resolve));
              assert.equal(indicator() !== null, showStack, `sticky header with a label at ${top}px`);
            }
          }
          assert.equal(status.replaced, announcements + 1);
          const writes = matterWritesOn(page, 'done');
          assert.equal(writes.length, wide ? 3 : 1);
          assert.ok(writes.every((write) => write.request_id === writes[0]?.request_id));
          if (wide) assert.equal(page.document.activeElement, filter);
        } finally {
          delay.release();
        }
        await page.idle();
        assert.equal(indicator(), null);
        assert.equal(status.textContent, '');
        assert.equal((await matterNow(id)).version, original.version + 1);
      });
    } finally {
      await it.atCommandLine.call('matter_set_state', { matter: id, to: 'open' });
    }
  });
}

test('a pending Done follows the Retry stack without a scroll event', async () => {
  const [a, b] = [it.brief.matters.registration!, it.brief.matters.lumber!];
  const originalA = await matterNow(a);
  const originalB = await matterNow(b);
  try {
    const window = { requestAnimationFrame: (frame: () => void) => setImmediate(frame) };
    await withPage('#/', { wide: false, grid: stubGrid(WORKS), window }, async (page) => {
      const pending = q(page, '[data-matter-pending-rows]');
      const recovery = q(page, '[data-matter-recovery]');
      const status = q(page, '[data-matter-pending-status]');
      const rect = (top: number, bottom: number) => ({ left: 40, right: 100, top, bottom, width: 60, height: bottom - top });
      const installBounds = (button: PageNode, top: () => number) => Object.assign(button.querySelector('.brief-done-pending')!, {
        getBoundingClientRect: () => rect(top(), top() + 18),
      });
      const visible = (title: string) => pending.textContent.includes(`Saving Done for ${title}`);
      await page.until(() => stubTitles(page).includes(originalB.title), 'starting Done rows');
      page.rewrite('matter_set_state', unavailableMatterReply, { times: 2, unsent: true, when: (input) => input.matter === a });
      await doneOf(page, originalA.title).fire('click');
      await page.idle();
      const retry = q(page, '[data-matter-recovery] button');
      const old = matterWritesOn(page, 'done')[0];
      let labelTop = 72;
      Object.assign(q(page, 'html'), { clientWidth: 200, clientHeight: 100 });
      Object.assign(recovery, { getBoundingClientRect: () => rect(68, 100) });
      Object.assign(pending, { getBoundingClientRect: () => rect(95 - 22 * pending.children.length, 95) });
      installBounds(doneOf(page, originalA.title), () => 105);
      const action = doneOf(page, originalB.title);
      installBounds(action, () => labelTop);
      await afterDoublePress();
      const held = page.hold('matter_set_state', 5000, (input) => input.matter === b, 'before send');
      try {
        action.focus();
        await action.fire('click');
        await held.reached;
        assert.equal(visible(originalB.title), true, 'the Retry notice covers the in-view label');
        const announcements = status.replaced;
        for (const [top, fallback] of [[28, false], [104, true], [72, true]] as const) {
          labelTop = top;
          await page.document.fire('scroll');
          await new Promise<void>((resolve) => setImmediate(resolve));
          assert.equal(visible(originalB.title), fallback);
        }
        assert.equal(page.document.activeElement, action);
        assert.equal(status.replaced, announcements);

        const heldRetry = page.hold('matter_set_state', 5000, (input) => input.matter === a);
        try {
          await retry.fire('click');
          await heldRetry.reached;
          assert.equal(recovery.hidden, true);
          assert.equal(visible(originalA.title), true);
          assert.equal(visible(originalB.title), true, 'the offscreen Retry now has its own pending cue covering the label');
          assert.equal(page.document.activeElement, action);
          assert.equal(status.replaced, announcements + 1);
          assert.deepEqual(matterWritesOn(page, 'done').filter((input) => input.matter === a), [old, old, old]);
        } finally {
          heldRetry.release();
        }
        await page.until(() => !visible(originalB.title), 'the stack clears with only its own fallback left');
        assert.equal(status.replaced, announcements + 1);
      } finally {
        held.release();
      }
      await page.idle();
      assert.equal(pending.hidden, true);
      assert.equal(matterWritesOn(page, 'done').filter((input) => input.matter === b).length, 1);
      assert.equal((await matterNow(a)).version, originalA.version + 1);
      assert.equal((await matterNow(b)).version, originalB.version + 1);
    });
  } finally {
    await it.atCommandLine.call('matter_set_state', { matter: a, to: 'open' });
    await it.atCommandLine.call('matter_set_state', { matter: b, to: 'open' });
  }
});

test('the first Mark waiting receipt retires after its own phone refresh reads the peer Reopen', async () => {
  const id = it.brief.matters.registration!;
  const original = await matterNow(id);
  try {
    await withPage('#/', { wide: false, grid: stubGrid(WORKS) }, async (page) => {
      const brief = q(page, '[data-nav-count="brief"]');
      const waiting = q(page, '[data-nav-count="waiting"]');
      await page.until(() => brief.textContent !== '', 'initial counts');
      const counts = [brief.textContent, waiting.textContent];
      page.go(`#/matter/${id}`);
      const detail = q(page, '[data-matter]');
      await page.until(() => detail.querySelector('.badge-open') !== null, 'original Open');
      await page.idle();
      const status = q(page, '[data-brief-motion-status]');
      const announcements = status.replaced;
      const receipt = page.hold('matter_set_state', 5000, (input) => input.to === 'waiting');
      try {
        await detail.querySelector('[data-more-anchor]')!.fire('click');
        await chooseInSheet(page, 'waiting');
        await receipt.reached;
        const reads = page.requests.filter(({ operation }) => operation === 'matter_get' || operation === 'brief_list').length;
        const landed = await matterNow(id);
        assert.equal(landed.state, 'waiting');
        assert.equal(landed.version, original.version + 1);
        assert.equal((await it.atCommandLine.call('matter_set_state', { matter: id, to: 'open' })).result, 'changed');
        assert.equal(page.requests.filter(({ operation }) => operation === 'matter_get' || operation === 'brief_list').length, reads);
      } finally {
        receipt.release();
      }
      await page.idle();
      const current = await matterNow(id);
      assert.equal(current.state, 'open');
      assert.equal(current.version, original.version + 2);
      assert.equal(matterWritesOn(page, 'waiting').length, 1);
      assert.ok(detail.querySelector('.badge-open'));
      assert.deepEqual([brief.textContent, waiting.textContent], counts);
      assert.equal(status.replaced, announcements);
      assert.equal(q(page, '[data-notice]').hidden, true);
      assert.equal(q(page, '[data-notice-undo]').hidden, true);
    });
  } finally {
    await it.atCommandLine.call('matter_set_state', { matter: id, to: 'open' });
  }
});

for (const [action, countsFirst] of [['Mark waiting', false], ['Mark waiting', true], ['Done', false], ['Reopen', false]] as const) {
  test(`a phone ${action} refresh rejects superseded counts with ${countsFirst ? 'counts' : 'detail'} delivered first`, async () => {
    const id = it.brief.matters.registration!;
    const other = it.brief.matters.lumber!;
    const reopens = action === 'Reopen';
    const from = reopens ? 'done' : 'open';
    const to = reopens ? 'open' : action === 'Done' ? 'done' : 'waiting';
    if (reopens) await it.atCommandLine.call('matter_set_state', { matter: id, to: from });
    const original = await matterNow(id);
    const otherBefore = await matterNow(other);
    try {
      await withPage('#/', { wide: false, grid: stubGrid(WORKS) }, async (page) => {
        const brief = q(page, '[data-nav-count="brief"]');
        const waiting = q(page, '[data-nav-count="waiting"]');
        const status = q(page, '[data-brief-motion-status]');
        await page.until(() => brief.textContent !== '', 'initial counts');
        const base = [Number(brief.textContent), Number(waiting.textContent)];
        page.go(`#/matter/${id}`);
        const detail = q(page, '[data-matter]');
        await page.until(() => detail.querySelector(`.badge-${from}`) !== null, 'starting detail');
        await page.idle();
        const firstReopen = detail.querySelector('[data-reopen]');
        const currentDetail = () => reopens ? detail.querySelector('[data-reopen]') !== firstReopen && detail.querySelector('.badge-done') !== null :
          detail.querySelector('.brief-done')?.getAttribute('data-done-version') === String(original.version + 2);
        const paint = [brief.replaced, waiting.replaced];
        const announcements = status.replaced;
        const snapshots: number[][] = [];
        page.rewrite('brief_list', (answer) => {
          snapshots.push([answer.counts.brief, answer.counts.waiting]);
          return answer;
        }, { times: 2 });
        const counts = page.hold('brief_list', 5000);
        const beforeRead = page.hold('matter_get', 5000, (input) => input.matter === id, 'before send');
        let detailReply;
        try {
          await detail.querySelector(reopens ? '[data-reopen]' : action === 'Done' ? '.brief-done' : '[data-more-anchor]')!.fire('click');
          if (action === 'Mark waiting') await chooseInSheet(page, 'waiting');
          await Promise.all([counts.reached, beforeRead.reached]);
          const landed = await matterNow(id);
          assert.equal(landed.state, to);
          assert.equal(landed.version, original.version + 1);
          const stale = [base[0]! + (reopens ? 1 : -1), base[1]! + Number(to === 'waiting')];
          assert.deepEqual(snapshots, [stale]);
          const peer = await it.atCommandLine.call('matter_set_state', { matter: id, to: from });
          assert.equal((peer.matter as Matter).version, original.version + 2);
          if (countsFirst) {
            assert.equal(otherBefore.state, 'open');
            assert.equal((await it.atCommandLine.call('matter_set_state', { matter: other, to: 'done' })).result, 'changed');
            detailReply = page.hold('matter_get', 5000, (input) => input.matter === id);
          }
          detail.querySelector('[aria-label="Edit kind"]')!.focus();
          beforeRead.release();
          if (detailReply) {
            await detailReply.reached;
            counts.release();
            await new Promise<void>((resolve) => setImmediate(resolve));
            detailReply.release();
          } else {
            await page.until(currentDetail, 'accept the newer detail before counts');
            assert.equal(q(page, '[data-notice-undo]').hidden, true);
            counts.release();
          }
          await page.idle();
          const expected = [base[0]! - Number(countsFirst), base[1]!];
          assert.deepEqual([Number(brief.textContent), Number(waiting.textContent)], expected);
          assert.deepEqual(snapshots, [stale, expected]);
          assert.deepEqual([brief.replaced, waiting.replaced], [paint[0]! + Number(countsFirst), paint[1]]);
          assert.equal(status.replaced, announcements, 'neither a roll nor a confirmation is due');
          assert.equal(q(page, '[data-notice]').hidden, true);
          assert.equal(q(page, '[data-notice-undo]').hidden, true);
          assert.equal(page.document.activeElement?.getAttribute('aria-label'), 'Edit kind');
          assert.equal(currentDetail(), true);
          assert.equal(matterWritesOn(page, to).length, 1);
          const final = await matterNow(id);
          assert.equal(final.state, from);
          assert.equal(final.version, original.version + 2);
        } finally {
          counts.release();
          beforeRead.release();
          detailReply?.release();
        }
      });
    } finally {
      if (countsFirst) await it.atCommandLine.call('matter_set_state', { matter: other, to: otherBefore.state });
      await it.atCommandLine.call('matter_set_state', { matter: id, to: 'open' });
    }
  });
}

for (const [action, order] of [
  ['Done', 'older list'], ['Mark waiting', 'older list'], ['Reopen', 'older list'],
  ['Done', 'newer list'], ['Done', 'agreement'], ['Mark waiting', 'newer Notes'],
] as const) {
  test(`a split ${action} checks its selected matter before announcing counts with ${order}`, async () => {
    const id = it.brief.matters.registration!;
    const from = action === 'Reopen' ? 'done' : 'open';
    const to = action === 'Reopen' ? 'open' : action === 'Done' ? 'done' : 'waiting';
    const conflicts = order === 'older list' || order === 'newer list';
    if (from === 'done') await it.atCommandLine.call('matter_set_state', { matter: id, to: from });
    const original = await matterNow(id);
    try {
      await withPage(`#/matter/${id}`, { wide: true, grid: stubGrid(WORKS) }, async (page) => {
        const detail = q(page, '[data-panel-matter]');
        const row = () => page.document.querySelector(`.stub-row [data-done-for="${id}"]`);
        const badges = () => ['brief', 'waiting'].map((key) => Number(q(page, `[data-nav-count="${key}"]`).textContent));
        const status = q(page, '[data-brief-motion-status]');
        await page.until(() => detail.querySelector(`.badge-${from}`) !== null && badges()[0]! > 0, 'the starting panel and counts');
        await page.idle();
        const base = badges();
        const announced = status.replaced;
        await typeNotes(detail, 'Keep this synthetic draft.');
        const list = page.hold('brief_list', 5000, () => true, order === 'newer list' ? 'before send' : 'reply');
        const laterDetail = page.hold('matter_get', 5000, (input) => input.matter === id, 'before send');
        try {
          await detail.querySelector(action === 'Done' ? '.brief-done' : action === 'Reopen' ? '[data-reopen]' : '[data-more-anchor]')!.fire('click');
          if (action === 'Mark waiting') await chooseInSheet(page, 'waiting');
          await list.reached;
          const saved = await it.atCommandLine.call('matter_get', { matter: id });
          assert.deepEqual([(saved.matter as Matter).state, (saved.matter as Matter).version], [to, original.version + 1]);
          if (order === 'newer list') page.rewrite('matter_get', () => saved, { when: (input) => input.matter === id });
          if (conflicts) {
            const peer = await it.atCommandLine.call('matter_set_state', { matter: id, to: from });
            assert.equal((peer.matter as Matter).version, original.version + 2);
          } else if (order === 'newer Notes') {
            assert.equal((await it.atCommandLine.call('matter_edit', { matter: id, version: original.version + 1, notes: 'Synthetic peer Notes.' })).result, 'changed');
          }
          detail.querySelector('textarea')!.focus();
          list.release();
          await laterDetail.reached;
          assert.equal(row() !== null, order === 'newer list' || to === 'open', 'the first list is already mounted');
          assert.deepEqual(badges(), base, 'the selected matter has still to confirm the counts');
          assert.equal(status.replaced, announced, 'the list alone never announces');
        } finally {
          list.release();
          laterDetail.release();
        }
        await page.idle();
        const final = await matterNow(id);
        assert.equal(final.state, conflicts ? from : to);
        assert.equal(final.version, original.version + 1 + Number(conflicts || order === 'newer Notes'));
        assert.equal(final.notes, order === 'newer Notes' ? 'Synthetic peer Notes.' : original.notes);
        assert.ok(detail.querySelector(`.badge-${final.state}`));
        assert.equal(row() !== null, final.state === 'open');
        if (row()) assert.equal(row()?.getAttribute('data-done-version'), String(final.version));
        assert.deepEqual(badges(), conflicts ? base : [base[0]! - 1, base[1]! + Number(to === 'waiting')]);
        assert.equal(status.replaced, announced + Number(!conflicts));
        if (!conflicts) assert.match(status.textContent, new RegExp(`^The Brief has ${base[0]! - 1} matters?\\.`));
        assert.equal(matterWritesOn(page, to).length, 1);
        assert.equal(q(page, '[data-notice-undo]').hidden, conflicts);
        const editor = detail.querySelector('textarea');
        assert.equal(editor?.value, 'Keep this synthetic draft.');
        assert.equal(page.document.activeElement === editor, true, 'the active Notes draft survives');
      });
    } finally {
      const final = await matterNow(id);
      if (final.notes !== original.notes) await it.atCommandLine.call('matter_edit', { matter: id, version: final.version, notes: original.notes });
      if (final.state !== 'open') await it.atCommandLine.call('matter_set_state', { matter: id, to: 'open' });
    }
  });
}

for (const mode of ['newer detail', 'peer Waiting', 'missing row Reopen', 'newer list', 'matching reads', 'filtered absence', 'filtered change',
  'held list then peer Done', 'held list then peer Waiting', 'held list then peer Notes'] as const) {
  test(`a wide Done refresh reconciles an unrelated panel with ${mode}`, async () => {
    const a = it.brief.matters.registration!;
    const b = it.brief.matters.lumber!;
    const startsDone = mode === 'newer list';
    const startsWaiting = mode === 'missing row Reopen';
    const filtered = mode === 'filtered absence' || mode === 'filtered change';
    const heldList = mode.startsWith('held list');
    const notesOnly = mode === 'held list then peer Notes';
    const changes = mode !== 'matching reads' && mode !== 'filtered absence' && !notesOnly;
    const corrected = changes && !startsDone;
    const list = filtered ? '#/?show=waiting' : '#/';
    if (startsDone) await it.atCommandLine.call('matter_set_state', { matter: b, to: 'done' });
    if (startsWaiting) await it.atCommandLine.call('matter_set_state', { matter: b, to: 'waiting' });
    if (filtered) await it.atCommandLine.call('matter_set_state', { matter: a, to: 'waiting' });
    const staleDetail = await it.atCommandLine.call('matter_get', { matter: b });
    const original = staleDetail.matter as Matter;
    const initialA = await matterNow(a);
    try {
      await withPage(list, { wide: true, grid: stubGrid(WORKS) }, async (page) => {
        const detail = q(page, '[data-panel-matter]');
        const row = (id: string) => page.document.querySelector(`.stub-row [data-done-for="${id}"]`);
        const badgeNodes = ['brief', 'waiting'].map((key) => q(page, `[data-nav-count="${key}"]`));
        const badges = () => badgeNodes.map((badge) => Number(badge.textContent));
        const status = q(page, '[data-brief-motion-status]');
        const reads = () => page.requests.filter(({ operation, input }) => operation === 'matter_get' && (input as { matter: string }).matter === b).length;
        await page.until(() => row(a) !== null, 'starting row A');
        const base = badges();
        page.go(`#/matter/${b}${filtered ? '?show=waiting' : ''}`);
        await page.until(() => detail.querySelector(`.badge-${original.state}`) !== null, 'starting panel B');
        await page.idle();
        assert.equal(row(b) !== null, !startsDone && !startsWaiting && !filtered);
        await typeNotes(detail, 'Keep this unrelated synthetic draft.');
        const editor = detail.querySelector('textarea')!;
        const announcements = status.replaced;
        const initialReads = reads();
        const listReads = () => page.requests.filter(({ operation }) => operation === 'brief_list').length;
        const initialLists = listReads();
        let digitAnimations = 0;
        const animate = () => {
          digitAnimations += 1;
          return { finished: Promise.resolve() };
        };
        badgeNodes.forEach((badge) => Object.assign(badge, { animate }));
        const doc = page.document as PageNode & { createElement(tag: string): PageNode };
        const create = doc.createElement;
        doc.createElement = (tag) => {
          const node = create(tag);
          return tag === 'span' ? Object.assign(node, { animate }) : node;
        };
        const lag = page.hold(startsDone || heldList ? 'brief_list' : 'matter_get', 5000,
          (input) => startsDone || heldList || input.matter === b, heldList ? 'reply' : 'before send');
        try {
          await row(a)!.fire('click');
          await lag.reached;
          if (!startsDone && !heldList) {
            assert.equal(row(a), null, 'A is already removed by the first list');
            assert.equal(row(b) !== null, !filtered && !startsWaiting, 'the first list still represents B before the peer change');
            assert.deepEqual(badges(), [base[0]! - Number(!filtered), base[1]! - Number(filtered)],
              'the accepted list paints totals before its paired detail');
            assert.equal(status.replaced, announcements, 'the first paint cannot attribute the delta');
            assert.equal(digitAnimations, 0);
          }
          if (startsDone) page.rewrite('matter_get', () => staleDetail, { when: (input) => input.matter === b });
          if (changes) {
            const to = startsDone || startsWaiting ? 'open' : mode.endsWith('Waiting') ? 'waiting' : 'done';
            const peer = await it.atCommandLine.call('matter_set_state', { matter: b, to });
            assert.equal((peer.matter as Matter).version, original.version + 1);
          } else if (notesOnly) {
            assert.equal((await it.atCommandLine.call('matter_edit', {
              matter: b, version: original.version, notes: 'A synthetic peer Notes edit.',
            })).result, 'changed');
          }
        } finally {
          lag.release();
        }
        await page.idle();
        const peer = await matterNow(b);
        const savedA = await matterNow(a);
        assert.deepEqual([savedA.state, savedA.version], ['done', initialA.version + 1]);
        assert.equal(matterWritesOn(page, 'done').length, 1);
        assert.ok(detail.querySelector(`.badge-${peer.state}`));
        assert.equal(row(a), null);
        const showsB = startsDone || startsWaiting || mode === 'matching reads' || notesOnly;
        assert.equal(page.document.querySelectorAll(`.stub-row [data-done-for="${b}"]`).length, Number(showsB));
        if (row(b)) assert.equal(row(b)?.getAttribute('data-done-version'), String(notesOnly ? original.version : peer.version));
        if (notesOnly) assert.equal(detail.querySelector('.brief-done')?.getAttribute('data-done-version'), String(peer.version));
        const peerBriefDelta = Number(peer.state === 'open') - Number(original.state === 'open');
        const peerWaitingDelta = Number(peer.state === 'waiting') - Number(original.state === 'waiting');
        assert.deepEqual(badges(), [base[0]! - Number(!filtered) + peerBriefDelta, base[1]! - Number(filtered) + peerWaitingDelta]);
        assert.equal(reads() - initialReads, startsDone || corrected ? 2 : 1, 'only a proved disagreement gets one corrective redraw');
        if (mode === 'matching reads') assert.equal(listReads() - initialLists, 1, 'agreement needs no second list read');
        assert.equal(status.replaced, announcements + Number(!changes), 'only the attributable Done count announces');
        assert.equal(digitAnimations, 0, 'matching detail can announce the count that is already visible, without replaying it');
        assert.match(q(page, '[data-notice-text]').textContent, /^Done:/);
        assert.equal(q(page, '[data-notice]').hidden, false);
        assert.equal(q(page, '[data-notice-undo]').hidden, false);
        if (filtered) assert.equal(q(page, '[data-brief-title]').textContent, 'Waiting');
        const currentEditor = detail.querySelector('textarea');
        assert.equal(currentEditor?.value, 'Keep this unrelated synthetic draft.');
        assert.equal(page.document.activeElement, currentEditor);
        if (mode === 'matching reads') assert.equal(currentEditor, editor);
        assert.equal(peer.notes, notesOnly ? 'A synthetic peer Notes edit.' : original.notes);
      });
    } finally {
      await it.atCommandLine.call('matter_set_state', { matter: a, to: 'open' });
      const current = await matterNow(b);
      if (current.notes !== original.notes) await it.atCommandLine.call('matter_edit', { matter: b, version: current.version, notes: original.notes });
      await it.atCommandLine.call('matter_set_state', { matter: b, to: 'open' });
    }
  });
}

for (const intent of ['continue', 'choose another row', 'edit the filter', 'scroll the rows'] as const) {
  test(`a corrective wide redraw preserves keyboard intent to ${intent}`, async () => {
    const a = it.brief.matters.registration!;
    let b: string | null = null;
    try {
      await withPage('#/', { wide: true, grid: stubGrid(WORKS) }, async (page) => {
        const detail = q(page, '[data-panel-matter]');
        const row = (id: string) => page.document.querySelector(`.stub-row [data-done-for="${id}"]`);
        const rows = () => page.document.querySelectorAll('[data-view="brief"] .stub-row')
          .filter((one) => one.querySelector('.row-title') !== null && !one.closest('[hidden]'));
        const near = () => {
          const list = rows();
          const at = list.indexOf(row(a)!.closest('.stub-row')!);
          return list.map((one, index) => ({ id: one.querySelector('[data-done-for]')!.getAttribute('data-done-for')!, index }))
            .sort((first, second) => Math.abs(first.index - at) - Math.abs(second.index - at) || second.index - first.index)
            .filter((one) => one.id !== a);
        };
        const link = (id: string) => row(id)?.closest('.stub-row')?.querySelector('.row-title');
        await page.until(() => row(a) !== null, 'starting row A');
        await page.idle();
        const initialRows = rows();
        b = near()[0]!.id;
        const initialBrief = Number(q(page, '[data-nav-count="brief"]').textContent);
        const initialWaiting = Number(q(page, '[data-nav-count="waiting"]').textContent);
        page.go(`#/matter/${b}`);
        await page.until(() => detail.querySelector('.badge-open') !== null, 'selected B is Open');
        await page.idle();
        const survivors = near().filter((one) => one.id !== b);
        const next = survivors[0]!.id;
        const chosen = survivors[1]!.id;
        const status = q(page, '[data-brief-motion-status]');
        const announcements = status.replaced;
        const held = page.hold('matter_get', 5000, (input) => input.matter === b, 'before send');
        const filter = q(page, '[data-filter]');
        const region = q(page, '[data-scroll="rows"]') as PageNode & { scrollTop: number };
        const removeB = intent === 'continue' || intent === 'scroll the rows';
        try {
          row(a)!.focus();
          await row(a)!.fire('click');
          await held.reached;
          assert.equal(row(a), null);
          assert.ok(link(b));
          assert.equal(page.document.activeElement, link(b), 'the first neighbor is focused while its detail is held');
          if (intent === 'choose another row') link(chosen)!.focus();
          if (intent === 'edit the filter') {
            filter.focus();
            filter.value = 'synthetic text matching no matter';
            await filter.fire('input');
          }
          if (intent === 'scroll the rows') {
            await page.document.fire('wheel');
            region.scrollTop = 23;
          }
          const peer = await it.atCommandLine.call('matter_set_state', { matter: b, to: removeB ? 'done' : 'waiting' });
          assert.equal(peer.result, 'changed');
        } finally {
          held.release();
        }
        await page.idle();
        assert.equal(Number(q(page, '[data-nav-count="brief"]').textContent), initialBrief - 2);
        assert.equal(Number(q(page, '[data-nav-count="waiting"]').textContent), initialWaiting + Number(!removeB));
        assert.equal(status.replaced, announcements, 'the selected peer change prevents an attributable count announcement');
        assert.equal(q(page, '[data-notice-undo]').hidden, false);
        assert.equal(matterWritesOn(page, 'done').length, 1);
        assert.equal((await matterNow(b)).state, removeB ? 'done' : 'waiting');
        if (intent === 'edit the filter') {
          assert.equal(filter.value, 'synthetic text matching no matter');
          assert.equal(page.document.activeElement, filter);
          assert.equal(q(page, '[data-kinds]').hidden, true);
        } else if (intent === 'scroll the rows') {
          assert.equal(region.scrollTop, 23);
          const active = page.document.activeElement;
          assert.ok(!active || active === q(page, 'body'), 'a removed provisional link does not reclaim focus after deliberate scrolling');
        } else {
          assert.equal(rows().length, initialRows.length - 2);
          const survivor = link(intent === 'continue' ? next : chosen);
          assert.ok(survivor);
          assert.equal(page.document.activeElement, survivor);
        }
      });
    } finally {
      await it.atCommandLine.call('matter_set_state', { matter: a, to: 'open' });
      if (b) await it.atCommandLine.call('matter_set_state', { matter: b, to: 'open' });
    }
  });
}

for (const [action, wide] of [['Mark waiting', false], ['Done', false], ['Mark waiting', true], ['Done', true]] as const) {
  test(`a ${action} refresh keeps the peer's detail, rows and totals together with ${wide ? 'list' : 'detail'} accepted first`, async () => {
    const id = it.brief.matters.registration!;
    const original = await matterNow(id);
    const to = action === 'Done' ? 'done' : 'waiting';
    try {
      await withPage('#/', { wide, grid: stubGrid(WORKS) }, async (page) => {
        const detail = q(page, wide ? '[data-panel-matter]' : '[data-matter]');
        const row = () => page.document.querySelector(`.stub-row [data-done-for="${id}"]`);
        const badges = () => ['brief', 'waiting'].map((key) => Number(q(page, `[data-nav-count="${key}"]`).textContent));
        const status = q(page, '[data-brief-motion-status]');
        const open = detail.querySelector.bind(detail);
        await page.until(() => stubTitles(page).includes(original.title), 'starting Brief row');
        const base = badges();
        const initialRows = stubTitles(page).length;
        const announcements = status.replaced;
        page.go(`#/matter/${id}`);
        await page.until(() => open('.badge-open') !== null, 'starting Open detail');
        await page.idle();
        const lag = page.hold(wide ? 'matter_get' : 'brief_list', 5000, () => true, 'before send');
        try {
          await open(action === 'Done' ? '.brief-done' : '[data-more-anchor]')!.fire('click');
          if (action === 'Mark waiting') await chooseInSheet(page, 'waiting');
          await lag.reached;
          if (wide) {
            await page.until(() => !stubTitles(page).includes(original.title), 'the first list omits the committed matter');
            assert.equal(stubTitles(page).length, initialRows - 1);
            assert.deepEqual(badges(), base, 'the mounted rows leave the count pending until detail answers');
          } else {
            await page.until(() => open(`.badge-${to}`) !== null, 'the first detail shows the committed state');
            assert.deepEqual(badges(), base);
          }
          const committed = await matterNow(id);
          assert.equal(committed.state, to);
          assert.equal(committed.version, original.version + 1);
          if (action === 'Done') {
            await open('[aria-label="Edit notes"]')!.fire('click');
            const editor = open('textarea')!;
            editor.value = 'Unsubmitted synthetic notes';
            await editor.fire('input');
          } else {
            open('[aria-label="Edit kind"]')!.focus();
          }
          const peer = await it.atCommandLine.call('matter_set_state', { matter: id, to: 'open' });
          assert.equal(peer.result, 'changed');
          assert.equal((peer.matter as Matter).version, original.version + 2);
        } finally {
          lag.release();
        }
        await page.idle();
        const final = await matterNow(id);
        assert.equal(final.version, original.version + 2);
        assert.equal(final.state, 'open');
        assert.deepEqual(badges(), base);
        assert.equal(open('.brief-done')?.getAttribute('data-done-version'), String(final.version));
        assert.equal(open('.brief-done')?.getAttribute('aria-disabled'), 'false');
        assert.equal(open('[data-reopen]'), null);
        if (wide) {
          assert.equal(stubTitles(page).length, initialRows);
          assert.equal(row()?.getAttribute('data-done-version'), String(final.version));
          assert.equal(row()?.getAttribute('aria-disabled'), 'false');
        }
        if (action === 'Done') {
          assert.equal(open('textarea')?.value, 'Unsubmitted synthetic notes');
          assert.equal(page.document.activeElement, open('textarea'));
          assert.equal(final.notes, original.notes);
        } else {
          assert.equal(page.document.activeElement?.getAttribute('aria-label'), 'Edit kind');
        }
        assert.equal(status.replaced, announcements, 'the newer detail supersedes the count before it can announce');
        assert.equal(q(page, '[data-notice]').hidden, true);
        assert.equal(q(page, '[data-notice-undo]').hidden, true);
        assert.equal(matterWritesOn(page, to).length, 1);
      });
    } finally {
      await it.atCommandLine.call('matter_set_state', { matter: id, to: 'open' });
    }
  });
}

for (const [action, order] of [
  ['Done', 'wide old list'], ['Done', 'wide new list'], ['Done', 'phone old list'], ['Done', 'phone new list'],
  ['Mark waiting', 'wide old list'], ['Mark waiting', 'wide new list'], ['Mark waiting', 'phone old list'], ['Mark waiting', 'phone new list'],
  ['Reopen', 'wide old list'], ['Reopen', 'phone old list'],
] as const) {
  test(`an observation after lost ${action} replies reconciles the ${order}`, async () => {
    const id = it.brief.matters.registration!;
    const from = action === 'Reopen' ? 'done' : 'open';
    const to = action === 'Done' ? 'done' : action === 'Reopen' ? 'open' : 'waiting';
    if (action === 'Reopen') await it.atCommandLine.call('matter_set_state', { matter: id, to: from });
    const original = await matterNow(id);
    const wide = order.startsWith('wide');
    const oldList = order.endsWith('old list');
    try {
      await withPage('#/', { wide, grid: stubGrid(WORKS) }, async (page) => {
        const detail = q(page, wide ? '[data-panel-matter]' : '[data-matter]');
        const badge = q(page, '[data-nav-count="brief"]');
        const waiting = q(page, '[data-nav-count="waiting"]');
        const status = q(page, '[data-brief-motion-status]');
        const recovery = q(page, '[data-matter-recovery]');
        await page.until(() => stubTitles(page).length > 0, 'the starting Brief');
        assert.equal(stubTitles(page).includes(original.title), from === 'open');
        const counts = [Number(badge.textContent), Number(waiting.textContent)];
        const announcements = status.replaced;
        page.go(`#/matter/${id}`);
        await page.until(() => detail.querySelector(`.badge-${from}`) !== null, 'the starting detail');
        await page.idle();
        const priorReopen = detail.querySelector('[data-reopen]');
        const newerDetail = () => from === 'done' ? detail.querySelector('[data-reopen]') !== priorReopen && detail.querySelector('.badge-done') !== null :
          detail.querySelector('.brief-done')?.getAttribute('data-done-version') === String(original.version + 2);
        const isWrite = (input: Record<string, unknown>) => input.to === to;
        const detailReads = () => page.requests.filter(({ operation, input }) => operation === 'matter_get' && (input as { matter: string }).matter === id).length;
        page.rewrite('matter_set_state', unavailableMatterReply, { times: 2, when: isWrite });
        const first = page.hold('matter_set_state', 5000, isWrite);
        let replay, list, detailRead;
        let readsAtObservation = 0;
        const lists: number[][] = [];
        try {
          await detail.querySelector(action === 'Done' ? '.brief-done' : action === 'Reopen' ? '[data-reopen]' : '[data-more-anchor]')!.fire('click');
          if (action === 'Mark waiting') await chooseInSheet(page, 'waiting');
          await first.reached;
          replay = page.hold('matter_set_state', 5000, isWrite);
          first.release();
          await replay.reached;
          const writes = matterWritesOn(page, to);
          assert.equal(writes.length, 2);
          assert.deepEqual(writes[1], writes[0]);
          const applied = await matterNow(id);
          assert.deepEqual([applied.state, applied.version], [to, original.version + 1]);
          page.rewrite('brief_list', (answer) => {
            lists.push([answer.counts.brief, answer.counts.waiting]);
            return answer;
          }, { times: 2 });
          list = page.hold('brief_list', 5000, () => true, oldList ? 'reply' : 'before send');
          if (order === 'phone old list') detailRead = page.hold('matter_get', 5000, (input) => input.matter === id, 'before send');
          readsAtObservation = detailReads();
          replay.release();
          await list.reached;
          if (order === 'phone new list') await page.until(() => detail.querySelector(`.badge-${to}`) !== null, 'the observed detail');
          if (oldList) assert.deepEqual(lists, [[counts[0]! + (to === 'open' ? 1 : -1), counts[1]! + Number(to === 'waiting')]]);
          await detailRead?.reached;
          await typeNotes(detail, 'Keep this synthetic observation draft.');
          const peer = await it.atCommandLine.call('matter_set_state', { matter: id, to: from });
          assert.equal((peer.matter as Matter).version, original.version + 2);
          detailRead?.release();
          if (detailRead) await page.until(newerDetail, 'the newer detail wins before the old count');
        } finally {
          first.release();
          replay?.release();
          list?.release();
          detailRead?.release();
        }
        await page.idle();
        const final = await matterNow(id);
        assert.deepEqual([final.state, final.version, final.notes], [from, original.version + 2, original.notes]);
        assert.deepEqual([Number(badge.textContent), Number(waiting.textContent)], counts);
        assert.equal(newerDetail(), true);
        assert.equal(detail.querySelector(from === 'done' ? '[data-reopen]' : '.brief-done')?.getAttribute('aria-disabled'), 'false');
        assert.equal(detail.querySelector(from === 'done' ? '.brief-done' : '[data-reopen]'), null);
        assert.equal(q(page, wide ? '[data-panel]' : '[data-view="matter"]').hidden, false);
        if (wide) {
          const row = page.document.querySelector(`.stub-row [data-done-for="${id}"]`);
          if (from === 'done') assert.equal(row, null);
          else {
            assert.equal(row?.getAttribute('data-done-version'), String(final.version));
            assert.equal(row?.getAttribute('aria-disabled'), 'false');
          }
        }
        assert.equal(detail.querySelector('textarea')?.value, 'Keep this synthetic observation draft.');
        assert.equal(page.document.activeElement, detail.querySelector('textarea'));
        assert.equal(status.replaced, announcements);
        assert.equal(q(page, '[data-notice]').hidden, true);
        assert.equal(q(page, '[data-notice-undo]').hidden, true);
        assert.ok(detailReads() - readsAtObservation <= 2, 'there is at most one corrective detail read');
        assert.ok(recovery.textContent.includes(`Retry ${action}`));
        assert.equal(matterWritesOn(page, to).length, 2);
        await recovery.querySelector('button')!.fire('click');
        await page.idle();
        assert.equal(matterWritesOn(page, to).length, 2, 'the peer round trip fences the original Retry');
      });
    } finally {
      await it.atCommandLine.call('matter_set_state', { matter: id, to: 'open' });
    }
  });
}

for (const [action, view, change] of [
  ['Done', 'list', 'reopened'], ['Done', 'phone', 'reopened'],
  ['Mark waiting', 'panel', 'reopened'], ['Mark waiting', 'phone', 'reopened'],
  ['Done', 'phone', 'same'], ['Mark waiting', 'phone', 'notes'],
] as const) {
  test(`an unchanged ${action} notice follows ${change} evidence on the ${view}`, async () => {
    const id = it.brief.matters.registration!;
    const original = await matterNow(id);
    const to = action === 'Done' ? 'done' : 'waiting';
    try {
      await withPage('#/', { wide: view !== 'phone', grid: stubGrid(WORKS) }, async (page) => {
        const detail = q(page, view === 'panel' ? '[data-panel-matter]' : '[data-matter]');
        const notice = q(page, '[data-notice]');
        const undo = q(page, '[data-notice-undo]');
        const status = q(page, '[data-brief-motion-status]');
        const row = () => page.document.querySelector(`.stub-row [data-done-for="${id}"]`);
        await page.until(() => row() !== null, 'the original row');
        if (view !== 'list') {
          page.go(`#/matter/${id}`);
          await page.until(() => detail.querySelector('.badge-open') !== null, 'the original detail');
        }
        await page.idle();
        const announcements = status.replaced;
        const peer = await it.atCommandLine.call('matter_set_state', { matter: id, to });
        assert.equal((peer.matter as Matter).version, original.version + 1);
        let result;
        page.rewrite('matter_set_state', (answer) => { result = answer.result; return answer; });
        const reply = page.hold('matter_set_state', 5000, (input) => input.to === to);
        const list = page.hold('brief_list', 5000);
        try {
          await (view === 'list' ? row() : detail.querySelector(action === 'Done' ? '.brief-done' : '[data-more-anchor]'))!.fire('click');
          if (action === 'Mark waiting') await chooseInSheet(page, 'waiting');
          await reply.reached;
          assert.equal(result, 'already_so');
          if (change === 'reopened') {
            await it.atCommandLine.call('matter_set_state', { matter: id, to: 'open' });
          } else if (change === 'notes') {
            await it.atCommandLine.call('matter_edit', { matter: id, version: original.version + 1, notes: 'Only synthetic Notes changed.' });
          }
          reply.release();
          await list.reached;
          if (view === 'list') assert.equal(notice.hidden, false, 'the notice exists before the newer row');
          assert.equal(undo.hidden, true, 'no unchanged result creates an inverse');
        } finally {
          reply.release();
          list.release();
        }
        await page.idle();
        assert.equal(notice.hidden, change === 'reopened');
        assert.equal(undo.hidden, true);
        assert.equal(status.replaced, announcements);
        const final = await matterNow(id);
        assert.deepEqual([final.state, final.version], [change === 'reopened' ? 'open' : to, original.version + (change === 'same' ? 1 : 2)]);
        assert.equal(matterWritesOn(page, to).length, 1);
        if (change === 'reopened') {
          const control = view === 'list' ? row() : detail.querySelector('.brief-done');
          assert.equal(control?.getAttribute('data-done-version'), String(final.version));
          assert.equal(control?.getAttribute('aria-disabled'), 'false');
        }
      });
    } finally {
      const current = await matterNow(id);
      if (current.notes !== original.notes) await it.atCommandLine.call('matter_edit', { matter: id, version: current.version, notes: original.notes });
      await it.atCommandLine.call('matter_set_state', { matter: id, to: 'open' });
    }
  });
}

for (const filtered of [false, true]) {
  test(`the first row Done receipt needs a returned row when the list is ${filtered ? 'filtered' : 'unfiltered'}`, async () => {
    const id = it.brief.matters.registration!;
    if (filtered) await it.atCommandLine.call('matter_set_state', { matter: id, to: 'waiting' });
    const original = await matterNow(id);
    try {
      await withPage(filtered ? '#/?show=waiting' : '#/', { wide: true, grid: stubGrid(WORKS) }, async (page) => {
        const rowControl = () => page.document.querySelector(`[data-done-for="${id}"]`);
        await page.until(() => rowControl() !== null, 'starting row');
        await page.idle();
        const brief = q(page, '[data-nav-count="brief"]');
        const waiting = q(page, '[data-nav-count="waiting"]');
        const counts = [Number(brief.textContent), Number(waiting.textContent)];
        const status = q(page, '[data-brief-motion-status]');
        const announcements = status.replaced;
        const receipt = page.hold('matter_set_state', 5000, (input) => input.to === 'done');
        try {
          await rowControl()!.fire('click');
          await receipt.reached;
          assert.equal((await it.atCommandLine.call('matter_set_state', { matter: id, to: 'open' })).result, 'changed');
        } finally {
          receipt.release();
        }
        await page.idle();
        assert.equal(rowControl() === null, filtered);
        assert.equal(q(page, '[data-notice]').hidden, !filtered);
        assert.equal(q(page, '[data-notice-undo]').hidden, !filtered);
        assert.deepEqual([Number(brief.textContent), Number(waiting.textContent)], [counts[0]! + Number(filtered), counts[1]! - Number(filtered)]);
        if (filtered) {
          page.go('#/');
          await page.until(() => rowControl() !== null, 'the unfiltered list proves the newer Open');
          await page.idle();
          assert.equal(q(page, '[data-notice]').hidden, true);
          assert.equal(q(page, '[data-notice-undo]').hidden, true);
        }
        assert.ok(!page.requests.some(({ operation }) => operation === 'matter_get'), 'only list evidence is accepted');
        assert.equal(status.replaced, announcements);
        const current = await matterNow(id);
        assert.equal(current.state, 'open');
        assert.equal(current.version, original.version + 2);
        assert.equal(matterWritesOn(page, 'done').length, 1);
      });
    } finally {
      await it.atCommandLine.call('matter_set_state', { matter: id, to: 'open' });
    }
  });
}

test('a newer Open list row for an earlier Done leaves the other matter’s confirmed Undo alone', async () => {
  const a = it.brief.matters.registration!;
  const b = it.brief.matters.water!;
  try {
    await withPage(`#/matter/${a}`, { wide: true, grid: stubGrid(WORKS) }, async (page) => {
      const detail = q(page, '[data-panel-matter]');
      await page.until(() => detail.querySelector('.badge-open') !== null, 'first matter');
      await detail.querySelector('.brief-done')!.fire('click');
      await page.until(() => detail.querySelector('.badge-done') !== null, 'first Done');
      page.go(`#/matter/${b}`);
      await page.until(() => detail.getAttribute('data-shows') === b && detail.querySelector('.badge-open') !== null, 'other matter');
      await detail.querySelector('[data-more-anchor]')!.fire('click');
      await chooseInSheet(page, 'waiting');
      await page.until(() => detail.querySelector('.badge-waiting') !== null, 'other Waiting confirmation');
      await page.idle();
      const undo = q(page, '[data-notice-undo]');
      const text = q(page, '[data-notice-text]').textContent;
      assert.match(text, /^Marked waiting:/);
      assert.equal((await it.atCommandLine.call('matter_set_state', { matter: a, to: 'open' })).result, 'changed');
      page.go('#/');
      await page.until(() => page.document.querySelector(`[data-done-for="${a}"]`) !== null, 'the list read proves the earlier matter is Open');
      await page.idle();
      assert.equal(q(page, '[data-notice]').hidden, false);
      assert.equal(q(page, '[data-notice-text]').textContent, text);
      assert.equal(undo.hidden, false);
      await undo.fire('click');
      await page.idle();
      assert.equal((await matterNow(b)).state, 'open');
      assert.equal(matterWritesOn(page, 'open')[0]?.matter, b);
    });
  } finally {
    for (const matter of [a, b]) await it.atCommandLine.call('matter_set_state', { matter, to: 'open' });
  }
});

test('a Done receipt uses a newer accepted Brief list row without opening its detail', async () => {
  const id = it.brief.matters.registration!;
  try {
    await withPage('#/', { wide: true, grid: stubGrid(WORKS) }, async (page) => {
      const rowDone = `[data-done-for="${id}"]`;
      const brief = q(page, '[data-nav-count="brief"]');
      const waiting = q(page, '[data-nav-count="waiting"]');
      const status = q(page, '[data-brief-motion-status]');
      await page.idle();
      const counts = [brief.textContent, waiting.textContent];
      const announcements = status.replaced;
      const initialReads = page.requests.filter(({ operation }) => operation === 'matter_get').length;
      const done = page.hold('matter_set_state', 5000, (input) => input.matter === id && input.to === 'done');
      try {
        const control = q(page, rowDone);
        await control.fire('click');
        await done.reached;
        assert.equal((await it.atCommandLine.call('matter_set_state', { matter: id, to: 'open' })).result, 'changed');
        page.go('#/?show=waiting');
        await page.until(() => q(page, '[data-brief-title]').textContent === 'Waiting', 'Waiting is current');
        await page.until(() => page.document.querySelector(rowDone) === null, 'Waiting does not contain this matter');
        page.go('#/');
        await page.until(() => q(page, '[data-brief-title]').textContent === 'The Brief', 'The Brief is current');
        await page.until(() => page.document.querySelector(rowDone) !== null, 'the accepted Brief displays the reopened row');
        assert.deepEqual([brief.textContent, waiting.textContent], counts);
        assert.equal(page.requests.filter(({ operation }) => operation === 'matter_get').length, initialReads);
      } finally {
        done.release();
      }
      await page.idle();
      assert.equal(matterWritesOn(page, 'done').length, 1);
      assert.equal(q(page, '[data-notice]').hidden, true);
      assert.equal(q(page, '[data-notice-undo]').hidden, true);
      assert.equal(status.replaced, announcements);
      assert.deepEqual([brief.textContent, waiting.textContent], counts);
    });
  } finally {
    await it.atCommandLine.call('matter_set_state', { matter: id, to: 'open' });
  }
});

for (const [wide, continuation] of [[true, 'date'], [false, 'date'], [true, 'deliberate focus'], [false, 'newer detail'], [true, 'ambiguous counts'], [false, 'unavailable detail']] as const) {
  test(`an unrelated Done receipt keeps the current matter's ${continuation} on the ${wide ? 'panel' : 'page'}`, async () => {
    const a = it.brief.matters.registration!, b = it.brief.matters.water!;
    const original = await matterNow(b);
    try {
      await withPage('#/', { wide, grid: stubGrid(WORKS) }, async (page) => {
        const detail = q(page, wide ? '[data-panel-matter]' : '[data-matter]');
        const sheet = q(page, '[id="more"]');
        const date = q(page, '[data-more-day]');
        const status = q(page, '[data-brief-motion-status]');
        const badge = q(page, '[data-nav-count="brief"]');
        await page.until(() => badge.textContent !== '', 'initial Brief count');
        const initialCount = Number(badge.textContent);
        const announcements = status.replaced;
        page.go(`#/matter/${a}`);
        await page.until(() => detail.querySelector('.badge-open') !== null, 'matter A');
        await page.idle();
        const done = page.hold('matter_set_state', 5000, (input) => input.matter === a && input.to === 'done');
        let target: PageNode;
        let replacements: number;
        let countPaints: number;
        try {
          await detail.querySelector('.brief-done')!.fire('click');
          await done.reached;
          if (continuation === 'ambiguous counts') {
            await it.atCommandLine.call('matter_set_state', { matter: b, to: 'waiting' });
          }
          page.go(`#/matter/${b}`);
          await page.until(() => detail.getAttribute('data-shows') === b && detail.querySelector(continuation === 'ambiguous counts' ? '.badge-waiting' : '.badge-open') !== null, 'matter B');
          assert.equal(Number(badge.textContent), initialCount - (wide ? continuation === 'ambiguous counts' ? 2 : 1 : 0));
          assert.equal(status.replaced, announcements, 'an ordinary draw remains silent');
          countPaints = badge.replaced;
          await detail.querySelector('[data-more-anchor]')!.fire('click');
          date.value = '2027-06-17';
          target = continuation === 'deliberate focus' ? detail.querySelector('[aria-label="Edit kind"]')! : date;
          target.focus();
          replacements = detail.replaced;
          if (continuation === 'unavailable detail') {
            page.rewrite('matter_get', unavailableMatterReply, { times: 1, when: (input) => input.matter === b });
          }
          if (continuation === 'newer detail') {
            assert.equal((await it.atCommandLine.call('matter_edit', {
              matter: b, version: original.version, notes: 'A newer version of matter B.',
            })).result, 'changed');
          }
        } finally {
          done.release();
        }
        await page.idle();
        assert.equal(detail.getAttribute('data-shows'), b);
        assert.match(q(page, '[data-notice-text]').textContent, /^Done:/);
        assert.equal(matterWritesOn(page, 'done').length, 1);
        assert.equal(matterWritesOn(page, 'snoozed').length, 0);
        assert.equal(status.replaced, announcements + Number(continuation !== 'ambiguous counts'));
        if (wide) assert.equal(badge.replaced, countPaints, 'the confirmed, already drawn count does not paint again');
        if (continuation === 'newer detail') {
          assert.match(detail.textContent, /A newer version of matter B/);
          assert.equal(sheet.popoverOpen, false);
          assert.ok(page.document.activeElement === detail.querySelector('[data-more-anchor]'));
        } else {
          assert.ok(page.document.activeElement === target, 'the chosen B control remains focused');
          assert.equal(detail.replaced, replacements);
          assert.equal(sheet.popoverOpen, true);
          assert.equal(date.value, '2027-06-17');
        }
      });
    } finally {
      if (continuation === 'newer detail') {
        const current = await matterNow(b);
        await it.atCommandLine.call('matter_edit', { matter: b, version: current.version, notes: original.notes });
      }
      if (continuation === 'ambiguous counts') await it.atCommandLine.call('matter_set_state', { matter: b, to: 'open' });
      await it.atCommandLine.call('matter_set_state', { matter: a, to: 'open' });
    }
  });
}

for (const outcome of ['landed More', 'unlanded More', 'conflicting More', 'landed Reopen'] as const) {
  test(`a lost ${outcome} retains explicit exact recovery`, async () => {
    const id = it.brief.matters.registration!;
    const reopen = outcome === 'landed Reopen';
    const to = reopen ? 'open' : 'waiting';
    const unlanded = outcome === 'unlanded More';
    try {
      if (reopen) await it.atCommandLine.call('matter_set_state', { matter: id, to: 'done' });
      const before = await matterNow(id);
      await withPage('#/', { wide: false, grid: stubGrid(WORKS) }, async (page) => {
        const status = q(page, '[data-brief-motion-status]');
        const waiting = q(page, '[data-nav-count="waiting"]');
        await page.until(() => waiting.textContent !== '', 'initial counts');
        const count = Number(waiting.textContent), announcements = status.replaced;
        page.go(`#/matter/${id}`);
        const detail = q(page, '[data-matter]');
        await page.until(() => detail.querySelector(reopen ? '[data-reopen]' : '[data-more-anchor]') !== null, 'matter is drawn');
        await page.idle();
        page.rewrite('matter_set_state', unavailableMatterReply, { unsent: unlanded, times: 2, when: (input) => input.to === to });
        if (reopen) {
          await detail.querySelector('[data-reopen]')!.fire('click');
        } else {
          await detail.querySelector('[data-more-anchor]')!.fire('click');
          await chooseInSheet(page, 'waiting');
        }
        await page.idle();
        const sent = matterWritesOn(page, to);
        assert.equal(sent.length, 2);
        assert.deepEqual(sent[1], sent[0]);
        assert.equal(status.replaced, announcements, 'observation does not announce success');
        assert.equal(q(page, '[data-notice-undo]').hidden, true);
        assert.equal((await matterNow(id)).state, unlanded ? before.state : to);
        if (to === 'waiting' && !unlanded) assert.equal(Number(waiting.textContent), count + 1);
        const retry = q(page, '[data-matter-recovery] button');
        assert.match(retry.getAttribute('aria-label')!, reopen ? /^Retry Reopen for / : /^Retry Mark waiting for /);
        if (outcome === 'conflicting More') {
          await it.atCommandLine.call('matter_set_state', { matter: id, to: 'done' });
        }
        retry.focus();
        await retry.fire('click');
        await page.idle();
        assert.equal(q(page, '[data-matter-recovery]').hidden, true);
        assert.notEqual(page.document.activeElement, retry);
        if (outcome === 'conflicting More') {
          assert.deepEqual(matterWritesOn(page, to), sent);
          assert.ok(detail.querySelector('.badge-done'));
          assert.equal(status.replaced, announcements);
          assert.equal(q(page, '[data-notice-undo]').hidden, true);
        } else {
          assert.deepEqual(matterWritesOn(page, to), [...sent, sent[0]]);
          const current = await matterNow(id);
          assert.equal(current.state, to);
          assert.equal(current.version, before.version + 1, 'the recovered receipt represents only one applied write');
          assert.equal(status.replaced, announcements + 1);
          assert.equal(q(page, '[data-notice-undo]').hidden, reopen);
          if (!reopen) {
            await q(page, '[data-notice-undo]').fire('click');
            await page.idle();
            assert.equal((await matterNow(id)).state, before.state);
          }
        }
      });
    } finally {
      await it.atCommandLine.call('matter_set_state', { matter: id, to: 'open' });
    }
  });
}

for (const [winner, leavesReceipt, wide, editor] of [
  ['waiting', false, false, true], ['done', false, false, true],
  ['waiting', true, false, false], ['done', true, false, false],
  ['waiting', false, true, false], ['done', false, true, false],
] as const) {
  test(`a read of the winning ${winner} updates detail and counts ${leavesReceipt ? 'before' : 'without'} its receipt with ${editor ? 'a draft' : 'action focus'} on the ${wide ? 'panel' : 'page'}`, async () => {
    const id = it.brief.matters.registration!;
    const loser = winner === 'waiting' ? 'done' : 'waiting';
    try {
      await withPage('#/', { wide, grid: stubGrid(WORKS) }, async (page) => {
        const brief = q(page, '[data-nav-count="brief"]');
        const waiting = q(page, '[data-nav-count="waiting"]');
        const notice = q(page, '[data-notice]');
        const undo = q(page, '[data-notice-undo]');
        const status = q(page, '[data-brief-motion-status]');
        await page.until(() => brief.textContent !== '', 'initial counts');
        const counts = [Number(brief.textContent), Number(waiting.textContent)];
        page.go(`#/matter/${id}`);
        const detail = q(page, wide ? '[data-panel-matter]' : '[data-matter]');
        await page.until(() => detail.querySelector('.brief-done') !== null, 'open matter');
        await page.idle();
        const announcements = status.replaced;
        const activate = async (to: 'done' | 'waiting') => {
          if (to === 'done') {
            await detail.querySelector('.brief-done')!.fire('click');
          } else {
            await detail.querySelector('[data-more-anchor]')!.fire('click');
            await q(page, '[id="more"]').fire('click', { target: q(page, '[data-more="waiting"]') });
          }
        };
        const older = page.hold('matter_set_state', 5000, (input) => input.to === loser);
        let later: ReturnType<StandInPage['hold']> | undefined;
        let badgeDraws: number[];
        try {
          await activate(loser);
          await older.reached;
          later = page.hold('matter_set_state', 5000, (input) => input.to === winner);
          if (!leavesReceipt) page.rewrite('matter_set_state', unavailableMatterReply, { times: 2, when: (input) => input.to === winner });
          await activate(winner);
          await later.reached;
          if (editor) {
            const edit = detail.querySelector('[aria-label="Edit notes"]')!;
            await edit.fire('click');
            const field = detail.querySelector('textarea')!;
            field.value = 'Synthetic draft while the receipt is held';
            await field.fire('input');
          } else {
            detail.querySelector(winner === 'done' ? '.brief-done' : '[data-more-anchor]')!.focus();
          }
          assert.equal((await matterNow(id)).state, winner);
          older.release();
          await eventually(async () => detail.querySelector(`.badge-${winner}`) !== null &&
            Number(brief.textContent) === counts[0]! - 1 &&
            Number(waiting.textContent) === counts[1]! + Number(winner === 'waiting'), 'the disposition is observed before its receipt', 4000);
          assert.equal(notice.hidden, true);
          assert.equal(status.replaced, announcements);
          badgeDraws = [brief.replaced, waiting.replaced];
          if (editor) {
            const refreshed = detail.querySelector('textarea')!;
            assert.equal(refreshed.value, 'Synthetic draft while the receipt is held');
            assert.ok(page.document.activeElement === refreshed, 'observation preserves the active editor');
          } else {
            assert.ok(page.document.activeElement === detail.querySelector(winner === 'done' ? '[data-reopen]' : '[data-more-anchor]'),
              'observation preserves the focused action on an available control');
          }
        } finally {
          older.release();
          later?.release();
        }
        await page.idle();
        assert.equal((await matterNow(id)).state, winner);
        if (leavesReceipt) {
          assert.equal(status.replaced, announcements + 1, 'the receipt announces the observed count once');
          assert.deepEqual([brief.replaced, waiting.replaced], badgeDraws, 'the receipt does not replay the count motion');
          assert.match(q(page, '[data-notice-text]').textContent, winner === 'waiting' ? /^Marked waiting:/ : /^Done:/);
          assert.equal(undo.hidden, false);
          assert.equal(matterWritesOn(page, winner).length, 1);
        } else {
          assert.equal(status.replaced, announcements, 'a lost receipt leaves the observed count unannounced');
          assert.doesNotMatch(q(page, '[data-notice-text]').textContent, /^Marked waiting:|^Done:/);
          assert.equal(matterWritesOn(page, winner).length, 2);
          const [first, retry] = matterWritesOn(page, winner);
          assert.ok(first?.request_id);
          assert.deepEqual(retry, first);
          if (winner === 'done') {
            const recovery = q(page, '[data-matter-recovery] button');
            assert.equal(recovery.textContent, 'Retry Done');
            assert.equal(notice.hidden, true);
            assert.equal(detail.querySelector('.brief-done'), null, 'the observed Done has Reopen instead of another Done');
            await recovery.fire('click');
            await page.idle();
            assert.deepEqual(matterWritesOn(page, 'done'), [first, first, first], 'explicit Retry also uses the original receipt ID');
            assert.match(q(page, '[data-notice-text]').textContent, /^Done:/);
            assert.equal(undo.hidden, false);
            assert.equal(status.replaced, announcements + 1, 'the explicit Retry recovered the genuine receipt');
            assert.deepEqual([brief.replaced, waiting.replaced], badgeDraws);
          }
        }
      });
    } finally {
      await it.atCommandLine.call('matter_set_state', { matter: id, to: 'open' });
    }
  });
}

test('winning Done Undo stays usable past the notice lifetime while the older More is held', async () => {
  const id = it.brief.matters.registration!;
  try {
    await withPage(`#/matter/${id}`, { wide: false }, async (page) => {
      const detail = q(page, '[data-matter]');
      const notice = q(page, '[data-notice]');
      const undo = q(page, '[data-notice-undo]');
      await page.until(() => detail.querySelector('.brief-done') !== null, 'open matter');
      const more = page.hold('matter_set_state', 5000, (input) => input.to === 'waiting', 'before send');
      page.rewrite('matter_set_state', unavailableMatterReply, { unsent: true, when: (input) => input.to === 'waiting' });
      try {
        await detail.querySelector('[data-more-anchor]')!.fire('click');
        await q(page, '[id="more"]').fire('click', { target: q(page, '[data-more="waiting"]') });
        await more.reached;
        await detail.querySelector('.brief-done')!.fire('click');
        await page.until(() => detail.querySelector('[data-reopen]') !== null, 'Done is drawn');
        await new Promise((resolve) => setTimeout(resolve, 8200));
        assert.equal(notice.hidden, false, 'Done Undo survives the ordinary notice lifetime');
        page.rewrite('matter_set_state', unavailableMatterReply, { when: (input) => input.to === 'open' });
        undo.focus();
        await undo.fire('click');
        await page.until(() => matterWritesOn(page, 'open').length === 2, 'Undo replays its exact request');
        assert.notEqual(page.document.activeElement, undo);
        const [first, retry] = matterWritesOn(page, 'open');
        assert.ok(first?.request_id);
        assert.deepEqual(retry, first);
      } finally {
        more.release();
      }
      await page.idle();
      assert.equal((await matterNow(id)).state, 'open');
      assert.equal(matterWritesOn(page, 'waiting').length, 1, 'the superseded More made no second send');
      assert.equal(notice.hidden, true);
    });
  } finally {
    await it.atCommandLine.call('matter_set_state', { matter: id, to: 'open' });
  }
});

for (const [to, landed] of [['waiting', false], ['waiting', true], ['done', false], ['done', true]] as const) {
  test(`${to} reconciles a ${landed ? 'landed' : 'pre-send'} missing receipt before an exact replay`, async () => {
    const id = it.brief.matters.registration!;
    try {
      await withPage(`#/matter/${id}`, { wide: false }, async (page) => {
        const detail = q(page, '[data-matter]');
        await page.until(() => detail.querySelector('.brief-done') !== null, 'open matter');
        await page.idle();
        const start = page.requests.length;
        const after = page.hold('matter_set_state', 5000, (input) => input.to === to, landed ? 'reply' : 'before send');
        page.rewrite('matter_set_state', unavailableMatterReply, { unsent: !landed, when: (input) => input.to === to });
        try {
          if (to === 'done') {
            await detail.querySelector('.brief-done')!.fire('click');
          } else {
            await detail.querySelector('[data-more-anchor]')!.fire('click');
            await q(page, '[id="more"]').fire('click', { target: q(page, '[data-more="waiting"]') });
          }
          await after.reached;
          assert.equal((await matterNow(id)).state, landed ? to : 'open');
        } finally {
          after.release();
        }
        await page.idle();
        const operations = page.requests.slice(start).filter(({ operation }) => operation === 'matter_get' || operation === 'matter_set_state');
        assert.deepEqual(operations.slice(0, 3).map(({ operation }) => operation), ['matter_set_state', 'matter_get', 'matter_set_state']);
        const [first, retry] = matterWritesOn(page, to);
        assert.ok(first?.request_id);
        assert.deepEqual(retry, first);
        assert.equal((await matterNow(id)).state, to);
        assert.equal(q(page, '[data-notice-undo]').hidden, false);
      });
    } finally {
      await it.atCommandLine.call('matter_set_state', { matter: id, to: 'open' });
    }
  });
}

test('a lost More send cannot cross an unexplained outside round trip back to Open', async () => {
  const id = it.brief.matters.registration!;
  try {
    await withPage(`#/matter/${id}`, { wide: false }, async (page) => {
      const detail = q(page, '[data-matter]');
      await page.until(() => detail.querySelector('[data-more-anchor]') !== null, 'open matter');
      const more = page.hold('matter_set_state', 5000, (input) => input.to === 'waiting', 'before send');
      page.rewrite('matter_set_state', unavailableMatterReply, { unsent: true, when: (input) => input.to === 'waiting' });
      try {
        await detail.querySelector('[data-more-anchor]')!.fire('click');
        await q(page, '[id="more"]').fire('click', { target: q(page, '[data-more="waiting"]') });
        await more.reached;
        await it.atCommandLine.call('matter_set_state', { matter: id, to: 'waiting' });
        await it.atCommandLine.call('matter_set_state', { matter: id, to: 'open' });
      } finally {
        more.release();
      }
      await page.idle();
      assert.equal(matterWritesOn(page, 'waiting').length, 1);
      assert.equal((await matterNow(id)).state, 'open');
      assert.equal(q(page, '[data-notice-undo]').hidden, true);
    });
  } finally {
    await it.atCommandLine.call('matter_set_state', { matter: id, to: 'open' });
  }
});

test('committed More keeps its Undo when the competing Done is refused', async () => {
  const id = it.brief.matters.registration!;
  const { title } = await matterNow(id);
  try {
    await withPage(`#/matter/${id}`, { wide: false }, async (page) => {
      const detail = q(page, '[data-matter]');
      const note = q(page, '[data-notice-text]');
      const undo = q(page, '[data-notice-undo]');
      await page.until(() => detail.querySelector('.brief-done') !== null, 'open matter');
      const more = page.hold('matter_set_state', 5000, (input) => input.to === 'waiting');
      let done: ReturnType<StandInPage['hold']> | undefined;
      try {
        await detail.querySelector('[data-more-anchor]')!.fire('click');
        await q(page, '[id="more"]').fire('click', { target: q(page, '[data-more="waiting"]') });
        await more.reached;
        done = page.hold('matter_set_state', 5000, (input) => input.to === 'done');
        page.rewrite('matter_set_state', () => ({ result: 'unknown_matter', description: 'Synthetic refusal.' }), { unsent: true, when: (input) => input.to === 'done' });
        await detail.querySelector('.brief-done')!.fire('click');
        await done.reached;
        more.release();
        await page.until(() => note.textContent === `Marked waiting: ${title}.`, 'More is the committed disposition');
      } finally {
        more.release();
        done?.release();
      }
      await page.idle();
      assert.equal(note.textContent, `Marked waiting: ${title}.`);
      assert.equal(undo.hidden, false);
      assert.equal((await matterNow(id)).state, 'waiting');
      await undo.fire('click');
      await page.idle();
      assert.equal((await matterNow(id)).state, 'open');
    });
  } finally {
    await it.atCommandLine.call('matter_set_state', { matter: id, to: 'open' });
  }
});

for (const current of ['open', 'waiting', 'unavailable', 'notes'] as const) {
  test(`the first Waiting Undo checks ${current} before sending a state write`, async () => {
    const id = it.brief.matters.registration!;
    const original = await matterNow(id);
    try {
      await it.atCommandLine.call('matter_set_state', { matter: id, to: 'waiting' });
      await withPage(`#/matter/${id}?show=waiting`, { wide: false }, async (page) => {
        const detail = q(page, '[data-matter]');
        const undo = q(page, '[data-notice-undo]');
        const recovery = q(page, '[data-matter-recovery]');
        await page.until(() => detail.querySelector('.brief-done') !== null, 'waiting matter');
        await detail.querySelector('.brief-done')!.fire('click');
        await page.until(() => !undo.hidden && detail.querySelector('[data-reopen]') !== null, 'confirmed Done and its Undo');
        await page.idle();
        if (current === 'open' || current === 'waiting') {
          assert.equal((await it.atCommandLine.call('matter_set_state', { matter: id, to: current })).result, 'changed');
        } else if (current === 'unavailable') {
          page.rewrite('matter_get', unavailableMatterReply, { unsent: true, when: (input) => input.matter === id });
        } else {
          for (const notes of ['First synthetic note', 'Newest synthetic note']) {
            await typeNotes(detail, notes);
            await detail.querySelector('.field-edit [aria-label="Notes"]')!.parent!.fire('submit');
            await page.idle();
            assert.equal((await matterNow(id)).notes, notes);
          }
          page.rewrite('matter_set_state', unavailableMatterReply, { times: 2, when: (input) => input.to === 'waiting' });
        }

        await undo.fire('click');
        await page.idle();
        if (current !== 'notes') assert.deepEqual(matterWritesOn(page, 'waiting'), [], 'the preflight did not send');
        if (current === 'unavailable' || current === 'notes') {
          assert.equal(recovery.hidden, false, 'Undo remains recoverable');
          const request = recovery.children[0] as PageNode;
          const id = request.getAttribute('data-recovery-request');
          const before = matterWritesOn(page, 'waiting');
          assert.equal(before.length, current === 'notes' ? 2 : 0);
          await request.querySelector('button')!.fire('click');
          await page.idle();
          const sent = matterWritesOn(page, 'waiting');
          assert.equal(sent.length, before.length + 1);
          assert.deepEqual(sent, sent.map(() => ({ matter: original.id, to: 'waiting', request_id: id })), 'Retry uses the frozen input and ID');
          assert.equal(recovery.hidden, true);
        }
        const actual = await matterNow(id);
        assert.equal(actual.state, current === 'open' ? 'open' : 'waiting');
        assert.equal(actual.notes, current === 'notes' ? 'Newest synthetic note' : original.notes);
      });
    } finally {
      const actual = await matterNow(id);
      if (actual.notes !== original.notes) await it.atCommandLine.call('matter_edit', { matter: id, version: actual.version, notes: original.notes });
      await it.atCommandLine.call('matter_set_state', { matter: id, to: 'open' });
    }
  });
}

for (const local of [true, false]) {
  test(`an unsent Done cannot retry over ${local ? 'confirmed More on this page' : 'another confirmed disposition'}`, async () => {
    const id = it.brief.matters.lumber!;
    try {
      await withPage(`#/matter/${id}`, { wide: false }, async (page) => {
        const detail = q(page, '[data-matter]');
        await page.until(() => detail.querySelector('.brief-done') !== null, 'open matter');
        const hold = page.hold('matter_set_state', 5000, (input) => input.to === 'done');
        page.rewrite('matter_set_state', unavailableMatterReply, { unsent: true, when: (input) => input.to === 'done' });
        try {
          await detail.querySelector('.brief-done')!.fire('click');
          await hold.reached;
          if (local) {
            await detail.querySelector('[data-more-anchor]')!.fire('click');
            await q(page, '[id="more"]').fire('click', { target: q(page, '[data-more="waiting"]') });
            await page.until(() => detail.querySelector('.badge-waiting') !== null, 'confirmed More reached the page');
          } else {
            await it.atCommandLine.call('matter_set_state', { matter: id, to: 'waiting' });
          }
        } finally {
          hold.release();
        }
        await page.idle();
        assert.equal(matterWritesOn(page, 'done').length, 1);
        assert.equal((await matterNow(id)).state, 'waiting');
        if (local) assert.equal(q(page, '[data-notice-text]').textContent, 'Marked waiting: Pellworth Lumber invoice 2093.');
        assert.equal(q(page, '[data-notice-mark]').hidden, true);
      });
    } finally {
      await it.atCommandLine.call('matter_set_state', { matter: id, to: 'open' });
    }
  });
}

for (const [first, manual] of [['done', false], ['waiting', false], ['done', true], ['waiting', true]] as const) {
  test(`a same-matter change waits for the issued ${first} ${manual ? 'explicit' : 'automatic'} retry`, async () => {
    const id = it.brief.matters.registration!;
    const before = await matterNow(id);
    const second = first === 'done' ? 'waiting' : 'done';
    try {
      await withPage(`#/matter/${id}`, { wide: manual }, async (page) => {
        const detail = q(page, manual ? '[data-panel-matter]' : '[data-matter]');
        await page.until(() => detail.querySelector('.brief-done') !== null, 'the current Open detail');
        await page.idle();
        const activate = async (to: string) => {
          if (to === 'done') await detail.querySelector('.brief-done')!.fire('click');
          else {
            await detail.querySelector('[data-more-anchor]')!.fire('click');
            await chooseInSheet(page, 'waiting');
          }
        };
        const losses = manual ? 2 : 1;
        page.rewrite('matter_set_state', unavailableMatterReply, { times: losses, unsent: true, when: (input) => input.to === first });
        let deliveries = 0;
        const retry = page.hold('matter_set_state', 5000, (input) => input.to === first && ++deliveries === losses + 1, 'before send');
        let blocked: string | null = null;
        let during: Matter | undefined;
        try {
          await activate(first);
          if (manual) {
            const recovery = q(page, '[data-matter-recovery]');
            await page.until(() => !recovery.hidden, 'the explicit exact Retry');
            await recovery.querySelector('button')!.fire('click');
          }
          await retry.reached;
          const otherControl = second === 'done' ? detail.querySelector('.brief-done')! : q(page, '[data-more="waiting"]');
          if (second === 'waiting') await detail.querySelector('[data-more-anchor]')!.fire('click');
          blocked = otherControl.getAttribute('aria-disabled');
          if (second === 'done') await otherControl.fire('click');
          else await chooseInSheet(page, 'waiting');
          during = await matterNow(id);
        } finally {
          retry.release();
        }
        await page.idle();
        const settled = await matterNow(id);
        const deliveriesOfFirst = matterWritesOn(page, first);
        assert.deepEqual(deliveriesOfFirst, Array.from({ length: losses + 1 }, () => deliveriesOfFirst[0]));
        assert.deepEqual({ blocked, during: [during?.state, during?.version], state: [settled.state, settled.version],
          competingRequests: matterWritesOn(page, second).length },
        { blocked: 'true', during: ['open', before.version], state: [first, before.version + 1], competingRequests: 0 });
        assert.equal(q(page, '[data-notice-undo]').hidden, false, 'the exact confirmed retry can be undone');
        if (second === 'waiting') {
          await detail.querySelector('[data-reopen]')!.fire('click');
          await page.idle();
        }
        await afterDoublePress();
        await activate(second);
        await page.idle();
        const fresh = matterWritesOn(page, second);
        assert.equal(fresh.length, 1, 'a separate activation from a current control sends once');
        assert.notEqual(fresh[0]!.request_id, deliveriesOfFirst[0]!.request_id);
        const final = await matterNow(id);
        assert.deepEqual([final.state, final.version], [second, before.version + (second === 'waiting' ? 3 : 2)]);
        page.go(`#/matter/${id}?reload=1`);
        await page.until(() => detail.querySelector(`.badge-${second}`) !== null, 'readback has the later explicit choice');
      });
    } finally {
      await it.atCommandLine.call('matter_set_state', { matter: id, to: 'open' });
    }
  });
}

test('an old Done receipt cannot confirm a later Done after the matter was reopened elsewhere', async () => {
  const id = it.brief.matters.lumber!;
  try {
    await withPage(`#/matter/${id}`, { wide: false }, async (page) => {
      const box = q(page, '[data-matter]');
      await page.until(() => box.querySelector('.brief-done') !== null, 'open matter');
      page.rewrite('matter_set_state', unavailableMatterReply, { times: 2, when: (input) => input.to === 'done' });
      await box.querySelector('.brief-done')!.fire('click');
      const recovery = q(page, '[data-matter-recovery]');
      await page.until(() => !recovery.hidden, 'unconfirmed Done after both replies lost');
      assert.equal((await matterNow(id)).state, 'done');
      await it.atCommandLine.call('matter_set_state', { matter: id, to: 'open' });
      await it.atCommandLine.call('matter_set_state', { matter: id, to: 'done' });
      await recovery.querySelector('button')!.fire('click');
      await page.idle();
      assert.equal(matterWritesOn(page, 'done').length, 2, 'the historical request is no longer eligible');
      assert.equal(q(page, '[data-notice-mark]').hidden, true);
      assert.equal(q(page, '[data-notice-undo]').hidden, true);
      assert.equal((await matterNow(id)).state, 'done');
    });
  } finally {
    await it.atCommandLine.call('matter_set_state', { matter: id, to: 'open' });
  }
});

test('an unresolved exact replay blocks an unchanged matter through a Notes edit and leaves the other row usable', async () => {
  const id = it.brief.matters.registration!;
  const otherId = it.brief.matters.lumber!;
  const before = await matterNow(id);
  const other = await matterNow(otherId);
  const route = `#/matter/${id}`;
  const notes = 'Synthetic Notes during replay recovery.';
  try {
    await withPage(route, { wide: true, grid: stubGrid(WORKS) }, async (page) => {
      const detail = q(page, '[data-panel-matter]');
      const recovery = q(page, '[data-matter-recovery]');
      const done = () => detail.querySelector('.brief-done')!;
      await page.until(() => done() !== null, 'Open detail');
      await page.idle();
      page.rewrite('matter_set_state', unavailableMatterReply, { times: 2, unsent: true, when: (input) => input.matter === id });
      await done().fire('click');
      await page.until(() => !recovery.hidden, 'the issued replay is still unresolved');
      const original = matterWritesOn(page, 'done')[0]!;
      assert.deepEqual(matterWritesOn(page, 'done'), [original, original]);
      const updated = await it.atCommandLine.call('matter_edit', { matter: id, version: before.version, notes });
      assert.equal(updated.result, 'changed');
      page.go(`${route}?current=1`);
      await page.until(() => done()?.getAttribute('data-done-version') === String(before.version + 1), 'the current Notes revision');
      await page.idle();
      assert.equal(done().getAttribute('aria-disabled'), 'true', 'a Notes revision alone cannot unblock a different request ID');
      assert.match(done().getAttribute('aria-description') ?? '', /^Retry Done/);
      await detail.querySelector('[data-more-anchor]')!.fire('click');
      const day = q(page, '[data-more-day]');
      day.value = '2099-01-14';
      day.focus();
      await chooseInSheet(page, 'day');
      assert.equal(sheetOf(page).popoverOpen, true);
      assert.equal(day.value, '2099-01-14');
      assert.equal(page.document.activeElement, day);
      assert.match(q(page, '[data-more-replay]').textContent, /^Retry Done/);
      assert.deepEqual(matterWritesOn(page, 'snoozed'), []);
      assert.equal((await matterNow(id)).state, 'open');
      await chooseInSheet(page, 'cancel');

      await afterDoublePress();
      await doneOf(page, other.title).fire('click');
      await page.idle();
      assert.equal((await matterNow(otherId)).version, other.version + 1);
      assert.equal(q(page, '[data-notice-undo]').hidden, false, 'unrelated Undo remains available');
      assert.deepEqual(matterWritesOn(page, 'done').filter((write) => write.matter === id), [original, original]);

      await recovery.querySelector('button')!.fire('click');
      await page.idle();
      assert.equal(recovery.hidden, true);
      assert.equal(q(page, '[data-notice-undo]').hidden, false);
      assert.deepEqual(matterWritesOn(page, 'done').filter((write) => write.matter === id), [original, original, original]);
      assert.deepEqual([(await matterNow(id)).state, (await matterNow(id)).version], ['done', before.version + 2]);
      await q(page, '[data-notice-undo]').fire('click');
      await page.idle();
      await detail.querySelector('[data-more-anchor]')!.fire('click');
      await chooseInSheet(page, 'waiting');
      await page.idle();
      assert.equal(matterWritesOn(page, 'waiting').length, 1);
      assert.notEqual(matterWritesOn(page, 'waiting')[0]!.request_id, original.request_id);
      const late = await it.onScreen.call('matter_set_state', original);
      assert.equal(late.result, 'changed', 'the late original gets the already kept receipt for its ID');
      assert.equal((late.matter as Matter).version, before.version + 2);
      const db = await it.install.database();
      const kept = await db.prepare('SELECT answer FROM operations_requests WHERE request_id = ?').bind(original.request_id).all<{ answer: string }>();
      assert.deepEqual(kept.results.map((row) => JSON.parse(row.answer).matter.version), [before.version + 2]);
      page.go(`${route}?readback=1`);
      await page.until(() => detail.querySelector('.badge-waiting') !== null, 'the new choice survives a readback');
      const final = await matterNow(id);
      assert.deepEqual([final.state, final.version, final.notes], ['waiting', before.version + 4, notes]);
    });
  } finally {
    await it.atCommandLine.call('matter_set_state', { matter: id, to: before.state });
    await it.atCommandLine.call('matter_set_state', { matter: otherId, to: other.state });
    const final = await matterNow(id);
    if (final.notes !== before.notes) await it.atCommandLine.call('matter_edit', { matter: id, version: final.version, notes: before.notes });
  }
});

test('More reveals keyboard focus and Escape can find only its exact covered recovery', async () => {
  const other = it.brief.matters.lumber!;
  const id = it.brief.matters.registration!;
  try {
    await withPage(`#/matter/${other}`, { wide: false }, async (page) => {
      const detail = q(page, '[data-matter]');
      const begin = async (matter: string) => {
        await page.until(() => detail.querySelector(`[data-done-for="${matter}"]`) !== null, 'the requested matter');
        page.rewrite('matter_set_state', unavailableMatterReply, { times: 2, unsent: true, when: (input) => input.matter === matter });
        await detail.querySelector('.brief-done')!.fire('click');
        await page.idle();
        const attempts = matterWritesOn(page, 'done').filter((write) => write.matter === matter);
        assert.deepEqual(attempts, [attempts[0], attempts[0]]);
        return attempts[0]!;
      };
      const first = await begin(other);
      page.go(`#/matter/${id}`);
      await afterDoublePress();
      const current = await begin(id);
      const recovery = q(page, '[data-matter-recovery]');
      const elsewhere = q(page, `[data-recovery-request="${first.request_id}"] button`);
      const exact = q(page, `[data-recovery-request="${current.request_id}"] button`);
      const stack = q(page, '.notice-stack');
      const opener = q(page, '[data-matter] [data-more-anchor]');
      const rect = (left: number, top: number, width: number, height: number) =>
        ({ left, top, width, height, right: left + width, bottom: top + height });
      const body = Object.assign(q(page, 'body'), { clientHeight: 255, scrollTop: 0 });
      Object.assign(q(page, 'html'), { clientWidth: 390 });
      Object.assign(q(page, 'header.bar'), { getBoundingClientRect: () => rect(0, 0, 390, 53) });
      Object.assign(q(page, '[data-status-bar]'), { getBoundingClientRect: () => rect(0, 255, 390, 45) });
      const stackGeometry = Object.assign(stack, { getBoundingClientRect: () => rect(16, 109, 358, 130), scrollTop: 0 });
      Object.assign(recovery, { getBoundingClientRect: () => rect(16, 109, 358, 190) });
      Object.assign(exact, { getBoundingClientRect: () => rect(200, 250 - stackGeometry.scrollTop, 155, 44) });
      const matches = opener.matches.bind(opener);
      Object.assign(opener, {
        getBoundingClientRect: () => rect(315, 105 - body.scrollTop, 44, 44),
        matches: (selector: string) => selector === ':focus-visible' || matches(selector),
      });
      opener.focus();
      await page.document.fire('focusin', { target: opener });
      assert.equal(page.document.activeElement, opener);
      assert.equal(body.scrollTop, 44, 'ordinary keyboard approach brings the entire outline above recovery');
      const sheet = sheetOf(page);
      const escape = async () => {
        let prevented = false;
        const event = { type: 'keydown', target: sheet.querySelector('.sheet-item')!, key: 'Escape', preventDefault: () => { prevented = true; } };
        await Promise.all((sheet.listeners.get('keydown') ?? []).map((listener) => listener(event)));
        return prevented;
      };
      await opener.fire('click');
      assert.equal(await escape(), false, 'an exposed opener retains ordinary Escape behavior');
      await chooseInSheet(page, 'cancel');
      assert.equal(sheet.popoverOpen, false);
      await opener.fire('click');
      body.scrollTop = 0;
      elsewhere.focus();
      assert.equal(await escape(), false, 'an intentional focus move wins');
      sheet.querySelector('.sheet-item')!.focus();
      const row = exact.closest('[data-recovery-request]')!;
      row.hidden = true;
      assert.equal(await escape(), false, 'an unavailable exact Retry never redirects to another row');
      row.hidden = false;
      assert.equal(await escape(), true);
      assert.equal(sheet.popoverOpen, false);
      assert.equal(page.document.activeElement, exact, 'the matching request wins over the first Retry in the stack');
      assert.equal(stackGeometry.scrollTop, 59, 'the Retry and its outline are brought inside the stack');
      assert.deepEqual(matterWritesOn(page, 'done'), [first, first, current, current], 'Escape never sends');
      await exact.fire('click');
      await page.idle();
      assert.deepEqual(matterWritesOn(page, 'done'), [first, first, current, current, current]);
      assert.equal((await matterNow(id)).state, 'done');
      assert.equal((await matterNow(other)).state, 'open');
      assert.equal(recovery.querySelector('button'), elsewhere);
    });
  } finally {
    await it.atCommandLine.call('matter_set_state', { matter: id, to: 'open' });
  }
});

for (const change of ['unsent', 'landed', 'unsent with Notes saves', 'landed with Notes saves', 'unobserved', 'superseded', 'returned'] as const) {
  test(`a retained Waiting Undo after ${change} checks disposition and the exact receipt`, async () => {
    const id = it.brief.matters.registration!;
    const original = await matterNow(id);
    const notes = 'Synthetic recovery note';
    const landed = change.startsWith('landed');
    const observed = change.endsWith('Notes saves') || change === 'superseded' || change === 'returned';
    const edits = observed ? 3 : change === 'unobserved' ? 2 : 1;
    try {
      await it.atCommandLine.call('matter_set_state', { matter: id, to: 'waiting' });
      await withPage(`#/matter/${id}?show=waiting`, { wide: false }, async (page) => {
        const box = q(page, '[data-matter]');
        await page.until(() => box.querySelector('.brief-done') !== null, 'Waiting matter');
        await box.querySelector('.brief-done')!.fire('click');
        const undo = q(page, '[data-notice-undo]');
        await page.until(() => !undo.hidden, 'confirmed Done');
        page.rewrite('matter_set_state', unavailableMatterReply, {
          times: 2, unsent: !landed, when: (input) => input.to === 'waiting',
        });
        await undo.fire('click');
        const recovery = q(page, '[data-matter-recovery]');
        await page.until(() => !recovery.hidden, 'both Undo replies lost');
        const first = matterWritesOn(page, 'waiting')[0];
        assert.deepEqual(matterWritesOn(page, 'waiting'), [first, first]);
        const current = await matterNow(id);
        if (observed && landed) {
          page.go(`#/matter/${id}?show=waiting&notes=1`);
          await page.until(() => box.querySelector('.badge-waiting') !== null, 'same-session detail sees landed Undo');
        } else if (observed) {
          await page.until(() => box.querySelector('[data-reopen]') !== null, 'same-session detail sees confirmed Done before editing Notes');
        }
        for (let i = 0; i < edits; i += 1) {
          const value = i === edits - 1 ? notes : `Earlier synthetic note ${i + 1}`;
          if (observed) {
            await typeNotes(box, value);
            await box.querySelector('.field-edit [aria-label="Notes"]')!.parent!.fire('submit');
            await page.idle();
            assert.equal((await matterNow(id)).notes, value);
          } else {
            const latest = await matterNow(id);
            assert.equal((await it.atCommandLine.call('matter_edit', { matter: id, version: latest.version, notes: value })).result, 'changed');
          }
        }
        if (change === 'superseded' || change === 'returned') {
          await it.atCommandLine.call('matter_set_state', { matter: id, to: 'open' });
          if (change === 'returned') await it.atCommandLine.call('matter_set_state', { matter: id, to: 'done' });
        }
        await recovery.querySelector('button')!.fire('click');
        await page.idle();
        const eligible = change.startsWith('unsent') || landed;
        const ambiguous = change === 'returned' || change === 'unobserved';
        assert.deepEqual(matterWritesOn(page, 'waiting'), eligible ? [first, first, first] : [first, first]);
        const found = await matterNow(id);
        assert.equal(found.notes, notes);
        assert.equal(found.state, eligible ? 'waiting' : ambiguous ? 'done' : 'open');
        assert.equal(recovery.hidden, !ambiguous);
        const notice = q(page, '[data-notice]');
        assert(notice.hidden || q(page, '[data-notice-mark]').hidden);
        assert(notice.hidden || undo.hidden);
        if (eligible) assert.equal(found.version, current.version + edits + (landed ? 0 : 1));
        if (ambiguous) {
          assert.match(recovery.textContent, /Undo .* could not be confirmed/);
          assert.equal(recovery.querySelector('[data-recovery-request]')?.getAttribute('data-recovery-request'), first?.request_id);
          assert.doesNotMatch(q(page, '[data-notice-text]').textContent, /has changed since this Undo attempt/);
          const close = recovery.querySelector('[data-recovery-close]');
          assert.ok(close, 'the same evidence cannot make progress through Retry');
          await close.fire('click');
          await page.idle();
          assert.deepEqual(matterWritesOn(page, 'waiting'), [first, first], 'closing the unresolved attempt made no write');
          assert.equal(recovery.hidden, true);
        }
      });
    } finally {
      const current = await matterNow(id);
      await it.atCommandLine.call('matter_edit', { matter: id, version: current.version, notes: original.notes });
      await it.atCommandLine.call('matter_set_state', { matter: id, to: 'open' });
    }
  });
}

for (const scenario of ['confirmed edits', 'exact Retry', 'custom field', 'external round trip'] as const) {
  test(`Undo after same-tab matter edits: ${scenario}`, async () => {
    const own = await startBriefInstall();
    try {
      const id = own.brief.matters.water!;
      const field = scenario === 'custom field'
        ? (await own.atCommandLine.call('field_add', { name: 'Reference', type: 'text' })).field as FieldOnScreen : null;
      const read = () => own.atCommandLine.call('matter_get', { matter: id });
      const before = (await read()).matter as Matter;
      await withPage(`#/matter/${id}`, { wide: false, on: own }, async (page) => {
        const box = q(page, '[data-matter]');
        await page.until(() => box.querySelector('.brief-done') !== null, 'open matter');
        await box.querySelector('.brief-done')!.fire('click');
        await page.idle();
        const undo = q(page, '[data-notice-undo]');
        assert.equal(undo.hidden, false);
        const title = 'Edited synthetic water bill';
        const edits = [['Title', title], field ? ['Reference', 'Paper copy'] : ['Lane', 'household-test']] as const;
        for (const [label, value] of edits) {
          await box.querySelector(`button[aria-label="Edit ${label.toLowerCase()}"]`)!.fire('click');
          const input = box.querySelector(`.field-edit [aria-label="${label}"]`)!;
          input.value = value;
          await input.fire('input');
          await input.parent!.fire('submit');
          await page.idle();
        }
        const changed = (await read()).matter as Matter;
        assert.equal(changed.version, before.version + 3);
        assert.equal(changed.state, 'done');
        assert.equal(changed.title, title);
        assert.equal(changed.lane, field ? before.lane : 'household-test');
        assert.equal(undo.hidden, false);

        const external = scenario === 'external round trip';
        if (external) {
          await own.atCommandLine.call('matter_set_state', { matter: id, to: 'open' });
          await own.atCommandLine.call('matter_set_state', { matter: id, to: 'done' });
        }
        if (scenario === 'exact Retry') {
          page.rewrite('matter_set_state', unavailableMatterReply, { times: 2, when: (input) => input.to === 'open' });
        }
        await undo.fire('click');
        await page.idle();
        const recovery = q(page, '[data-matter-recovery]');
        if (external) {
          assert.equal(matterWritesOn(page, 'open').length, 0, 'outside disposition changes remain unexplained');
          assert.ok(recovery.querySelector('[data-recovery-close]'));
        } else if (scenario === 'exact Retry') {
          const attempts = matterWritesOn(page, 'open');
          assert.equal(attempts.length, 2);
          assert.deepEqual(attempts, [attempts[0], attempts[0]]);
          assert.equal(recovery.hidden, false);
          await recovery.querySelector('button')!.fire('click');
          await page.idle();
          assert.deepEqual(matterWritesOn(page, 'open'), [attempts[0], attempts[0], attempts[0]]);
          assert.equal(recovery.hidden, true);
        } else {
          assert.equal(matterWritesOn(page, 'open').length, 1, 'Undo sends once after the two confirmed edits');
          assert.equal(recovery.hidden, true);
        }
        const result = await read();
        const final = result.matter as Matter;
        assert.equal(final.state, external ? 'done' : 'open');
        assert.equal(final.version, changed.version + (external ? 2 : 1));
        assert.equal(final.snoozed_until, before.snoozed_until);
        assert.equal(final.title, title);
        assert.equal(final.lane, changed.lane);
        if (field) assert.equal((result.values as Record<string, string>)[field.id], 'Paper copy');
      });
    } finally {
      await own.close();
    }
  });
}

test('an older edit reply after leaving and returning cannot credit an unexplained Undo gap', async () => {
  const own = await startBriefInstall();
  try {
    const id = own.brief.matters.water!;
    const read = async () => (await own.atCommandLine.call('matter_get', { matter: id })).matter as Matter;
    await withPage(`#/matter/${id}`, { wide: false, on: own }, async (page) => {
      const box = q(page, '[data-matter]');
      await page.until(() => box.querySelector('.brief-done') !== null, 'open matter');
      await box.querySelector('.brief-done')!.fire('click');
      await page.idle();
      const undo = q(page, '[data-notice-undo]');
      assert.equal(undo.hidden, false);
      await box.querySelector('button[aria-label="Edit title"]')!.fire('click');
      const title = box.querySelector('.field-edit [aria-label="Title"]')!;
      title.value = 'Held synthetic title';
      await title.fire('input');
      const held = page.hold('matter_edit');
      try {
        await title.parent!.fire('submit');
        await held.reached;
        const current = await read();
        assert.equal(current.title, title.value);
        assert.equal((await own.atCommandLine.call('matter_edit', {
          matter: id, version: current.version, notes: 'A newer outside edit',
        })).result, 'changed');
        page.go('#/');
        await page.until(() => !q(page, '[data-view="brief"]').hidden && q(page, '[data-view="matter"]').hidden, 'returned to Brief');
        page.go(`#/matter/${id}`);
        await page.until(() => box.querySelectorAll('.field-value').some((node) => node.textContent === 'A newer outside edit'), 'newer matter version rendered');
      } finally {
        held.release();
      }
      await page.idle();
      assert.equal(undo.hidden, false);
      await undo.fire('click');
      await page.idle();
      const final = await read();
      assert.equal(final.state, 'done');
      assert.equal(final.title, 'Held synthetic title');
      assert.equal(final.notes, 'A newer outside edit');
      assert.equal(matterWritesOn(page, 'open').length, 0);
      assert.ok(q(page, '[data-matter-recovery]').querySelector('[data-recovery-close]'));
    });
  } finally {
    await own.close();
  }
});

test('landed Undo with external Notes becomes closeable and refreshes the matter and counts without replay', async () => {
  const id = it.brief.matters.registration!;
  const original = await matterNow(id);
  try {
    await it.atCommandLine.call('matter_set_state', { matter: id, to: 'waiting' });
    await withPage('#/?show=waiting', { wide: false }, async (page) => {
      const waiting = q(page, '[data-nav-count="waiting"]');
      await page.until(() => waiting.textContent !== '', 'initial Waiting count');
      const old = Number(waiting.textContent);
      page.go(`#/matter/${id}?show=waiting`);
      const detail = q(page, '[data-matter]');
      await page.until(() => detail.querySelector('.brief-done') !== null, 'waiting matter');
      await detail.querySelector('.brief-done')!.fire('click');
      const undo = q(page, '[data-notice-undo]');
      await page.until(() => !undo.hidden && Number(waiting.textContent) === old - 1, 'confirmed Done and count');
      page.rewrite('matter_set_state', unavailableMatterReply, { times: 2, when: (input) => input.to === 'waiting' });
      await undo.fire('click');
      const recovery = q(page, '[data-matter-recovery]');
      await page.until(() => !recovery.hidden, 'both Undo replies lost');
      const sent = matterWritesOn(page, 'waiting');
      assert.equal(sent.length, 2);
      assert.deepEqual(sent[1], sent[0]);
      for (const notes of ['First external note', 'Latest external note']) {
        const current = await matterNow(id);
        assert.equal((await it.atCommandLine.call('matter_edit', { matter: id, version: current.version, notes })).result, 'changed');
      }
      const status = q(page, '[data-brief-motion-status]');
      const announcements = status.replaced;
      page.rewrite('matter_get', unavailableMatterReply, { unsent: true, when: (input) => input.matter === id });
      await recovery.querySelector('button')!.fire('click');
      await page.idle();
      assert.equal(recovery.querySelector('[data-recovery-close]'), null, 'a failed read still allows a safe Retry');
      assert.deepEqual(matterWritesOn(page, 'waiting'), sent);
      const badge = page.hold('brief_list', 4000);
      // If recovery offers the wrong action, fail that assertion first.
      void badge.reached.catch(() => {});
      try {
        await recovery.querySelector('button')!.fire('click');
        await page.until(() => recovery.querySelector('[data-recovery-close]') !== null || recovery.querySelector('button') !== null, 'a recovery action is shown');
        assert.ok(recovery.querySelector('[data-recovery-close]'), 'persistent ambiguity offers Close rather than Retry');
        await badge.reached;
        await page.until(() => detail.textContent.includes('Latest external note'), 'the current matter appears while counts are held');
        assert.equal(Number(waiting.textContent), old - 1);
        assert.equal(detail.querySelector('.badge-waiting')?.textContent, 'Waiting');
      } finally {
        badge.release();
      }
      await page.idle();
      assert.equal(Number(waiting.textContent), old);
      assert.equal(status.replaced, announcements, 'the observed count is not a confirmed Undo announcement');
      assert.deepEqual(matterWritesOn(page, 'waiting'), sent, 'the ambiguous request was not replayed');
      const close = recovery.querySelector('[data-recovery-close]')!;
      close.focus();
      await close.fire('click');
      assert.equal(recovery.hidden, true);
      assert.notEqual(page.document.activeElement, close);
      assert.equal((await matterNow(id)).notes, 'Latest external note');
    });
  } finally {
    const current = await matterNow(id);
    await it.atCommandLine.call('matter_edit', { matter: id, version: current.version, notes: original.notes });
    await it.atCommandLine.call('matter_set_state', { matter: id, to: 'open' });
  }
});

for (const firstReply of ['water', 'deposit'] as const) {
  for (const equalTitles of [false, true]) {
    test(`a new Done confirmation releases the focused Undo: ${firstReply} first, ${equalTitles ? 'equal' : 'distinct'} titles`, async () => {
      const own = await startBriefInstall();
      const ids = { water: own.brief.matters.water!, deposit: own.brief.matters.deposit! };
      const get = async (id: string) => (await own.atCommandLine.call('matter_get', { matter: id })).matter as Matter;
      const order = firstReply === 'water' ? [ids.water, ids.deposit] : [ids.deposit, ids.water];
      try {
        if (equalTitles) {
          for (const id of Object.values(ids)) {
            assert.equal((await own.atCommandLine.call('matter_edit', { matter: id, version: (await get(id)).version,
              title: 'Same synthetic title' })).result, 'changed');
          }
        }
        await withPage('#/', { wide: false, grid: stubGrid(WORKS), on: own }, async (page) => {
          const row = (id: string) => page.document.querySelector(`[data-done-for="${id}"]`);
          const undo = q(page, '[data-notice-undo]');
          const line = q(page, '[data-notice-text]');
          await page.until(() => row(ids.water) !== null && row(ids.deposit) !== null, 'both Done controls');
          const water = page.hold('matter_set_state', 5000, (input) => input.matter === ids.water);
          let deposit: ReturnType<StandInPage['hold']> | undefined;
          try {
            await row(ids.water)!.fire('click');
            await water.reached;
            await afterDoublePress();
            deposit = page.hold('matter_set_state', 5000, (input) => input.matter === ids.deposit);
            await row(ids.deposit)!.fire('click');
            await deposit.reached;
            const firstTitle = (await get(order[0]!)).title;
            const nextTitle = (await get(order[1]!)).title;
            [water, deposit][firstReply === 'water' ? 0 : 1]!.release();
            await page.until(() => !undo.hidden && row(order[0]!) === null, 'first Undo and row redraw');
            assert.equal(line.textContent, `Done: ${firstTitle}.`);
            undo.focus();
            const previousNotice = line.replaced;
            [water, deposit][firstReply === 'water' ? 1 : 0]!.release();
            await page.until(() => line.replaced > previousNotice, 'the next confirmation');
            await page.idle();
            assert.equal(line.textContent, `Done: ${nextTitle}.`);
            assert.ok(page.document.activeElement !== undo, 'the active Undo did not become another matter’s action');
            assert.ok(page.document.activeElement === q(page, '[data-filter]'), 'focus returned to the Brief filter');
            assert.equal(undo.getAttribute('aria-label'), `Undo change to ${nextTitle}`);
            assert.equal(undo.hidden, false, 'the new confirmation still offers Undo');
            assert.deepEqual(matterWritesOn(page, 'done').map((input) => input.matter), [ids.water, ids.deposit]);
            assert.deepEqual(matterWritesOn(page, 'open'), []);
            undo.focus();
            await undo.fire('click');
            await page.idle();
            assert.deepEqual(matterWritesOn(page, 'open').map((input) => input.matter), [order[1]]);
            assert.equal((await get(order[0]!)).state, 'done');
            assert.equal((await get(order[1]!)).state, 'open');
          } finally {
            water.release();
            deposit?.release();
          }
        });
      } finally {
        await own.close();
      }
    });
  }
}

for (const wide of [true, false]) {
  test(`two same-title Done recoveries identify the exact matter on ${wide ? 'desktop' : 'phone'}`, async () => {
    const own = await startBriefInstall();
    const first = own.brief.matters.water!;
    const second = own.brief.matters.deposit!;
    const title = 'Same synthetic matter';
    const leading = wide ? first : second;
    const trailing = wide ? second : first;
    try {
      for (const [matter, lane] of [[first, 'field'], [second, wide ? 'office' : 'field']]) {
        const read = await own.atCommandLine.call('matter_get', { matter });
        assert.equal((await own.atCommandLine.call('matter_edit', {
          matter, lane, title, version: (read.matter as Matter).version,
        })).result, 'changed');
      }
      await withPage('#/', { wide, grid: stubGrid(WORKS), on: own }, async (page) => {
        const recovery = q(page, '[data-matter-recovery]');
        const done = (id: string) => page.document.querySelector(`[data-done-for="${id}"]`);
        const writes = (id: string) => matterWritesOn(page, 'done').filter((input) => input.matter === id);
        const row = (id: string) => recovery.querySelector(`[data-recovery-request="${writes(id)[0]!.request_id}"]`);
        await page.until(() => done(first) !== null && done(second) !== null, 'both synthetic matters');
        page.rewrite('matter_set_state', unavailableMatterReply, {
          times: 4, unsent: true, when: (input) => input.to === 'done' && [first, second].includes(input.matter),
        });
        const heldFirst = page.hold('matter_set_state', 9000, (input) => input.matter === first);
        let heldSecond: typeof heldFirst | undefined;
        try {
          await done(first)!.fire('click');
          await heldFirst.reached;
          await afterDoublePress();
          heldSecond = page.hold('matter_set_state', 9000, (input) => input.matter === second);
          await done(second)!.fire('click');
          await heldSecond.reached;
          (wide ? heldFirst : heldSecond).release();
          await page.until(() => row(leading) !== null, 'the first recovery reply');
          const original = row(leading)!.querySelector('button')!;
          original.focus();
          (wide ? heldSecond : heldFirst).release();
          await page.until(() => row(trailing) !== null, 'the other recovery reply');
          assert.ok(page.document.activeElement === original, 'the earlier Retry still owns focus');
          assert.ok(recovery.querySelector('button') === original, 'the earlier Retry remains first');
          assert.notEqual(writes(first)[0]!.request_id, writes(second)[0]!.request_id);
          for (const id of [first, second]) {
            const link = row(id)!.querySelector('a')!;
            const reference = row(id)!.querySelector('[data-recovery-reference]')!;
            assert.equal(link.getAttribute('href'), `#/matter/${id}?at=summary`);
            assert.match(link.getAttribute('aria-label')!, new RegExp(id));
            assert.match(row(id)!.querySelector('button')!.getAttribute('aria-label')!, new RegExp(id));
            assert.equal(reference.hidden, false);
            assert.equal(reference.textContent, `${wide && id === second ? 'Office' : 'Field'} · Matter ${id}`);
            assert.deepEqual(writes(id), [writes(id)[0], writes(id)[0]]);
          }

          page.go('#/search');
          await page.until(() => q(page, '[data-view="brief"]').hidden, 'away from the Brief');
          const inspect = row(trailing)!.querySelector('a')!;
          inspect.focus();
          page.go(inspect.getAttribute('href')!);
          await page.until(() => page.requests.some(({ operation, input }) =>
            operation === 'matter_get' && (input as { matter: string }).matter === trailing), 'the inspected matter request');
          await page.idle();
          assert.equal(q(page, wide ? '[data-panel-matter]' : '[data-matter]').getAttribute('data-at'), 'summary');
          assert.equal(matterWritesOn(page, 'done').length, 4, 'inspection sends no write');

          if (!wide) {
            // The stand-in gives the scrollport and surviving control only
            // their geometry. The resize goes through the normal app handler.
            const stack = Object.assign(q(page, '.notice-stack'), { scrollTop: 0, scrollHeight: 320, clientHeight: 175 });
            const reference = row(leading)!.querySelector('[data-recovery-reference]')!;
            const rect = (top: number, bottom: number) => ({ top: top - stack.scrollTop, bottom: bottom - stack.scrollTop, height: bottom - top });
            Object.assign(stack, { getBoundingClientRect: () => ({ top: 100, bottom: 100 + stack.clientHeight, height: stack.clientHeight }) });
            Object.assign(original, { getBoundingClientRect: () => rect(215, 259) });
            Object.assign(reference, { getBoundingClientRect: () => rect(226, 250) });
            original.focus();
            await page.document.fire('focusin', { target: original });
            assert.equal(stack.scrollTop, 0, 'the larger starting window already fits');
            await page.document.fire('pointerdown', { target: original });
            stack.clientHeight = 100;
            await page.windowEvent('resize', {});
            assert.equal(stack.scrollTop, 63, 'shortening the scrollport fits the existing Retry and ring');
            assert.ok(page.document.activeElement === original, 'resize keeps the original request control');
            await page.document.fire('wheel', { target: stack });
            stack.scrollTop = 0;
            await page.windowEvent('resize', {});
            assert.equal(stack.scrollTop, 0, 'resize respects an intervening scroll');
          }
          const other = page.hold('matter_set_state', 9000, (input) => input.matter === trailing);
          try {
            await row(trailing)!.querySelector('button')!.fire('click');
            await other.reached;
            original.focus();
          } finally {
            other.release();
          }
          await page.idle();
          assert.deepEqual(writes(trailing), [writes(trailing)[0], writes(trailing)[0], writes(trailing)[0]]);
          assert.deepEqual(writes(leading), [writes(leading)[0], writes(leading)[0]]);
          assert.ok(page.document.activeElement === original && recovery.querySelector('button') === original,
            'the surviving Retry stays focused and keeps its original control');
          assert.match(original.getAttribute('aria-label')!, new RegExp(leading));
          assert.equal(q(page, '[data-notice-undo]').hidden, false);
        } finally {
          heldFirst.release();
          heldSecond?.release();
        }
      });
    } finally {
      await own.close();
    }
  });
}

test('another recovery appearing or clearing leaves the same Retry and any deliberate focus alone', async () => {
  const first = it.brief.matters.lumber!;
  const second = it.brief.matters.registration!;
  const firstTitle = (await matterNow(first)).title;
  const secondTitle = (await matterNow(second)).title;
  try {
    await withPage('#/', { wide: false, grid: stubGrid(WORKS) }, async (page) => {
      const recoveries = q(page, '[data-matter-recovery]');
      const retries = () => recoveries.querySelectorAll('button');
      const writes = (matter: string) => matterWritesOn(page, 'done').filter((input) => input.matter === matter);
      const lose = (matter: string) => page.rewrite('matter_set_state', unavailableMatterReply, {
        times: 2, when: (input) => input.matter === matter && input.to === 'done',
      });
      await page.until(() => stubTitles(page).includes(firstTitle) && stubTitles(page).includes(secondTitle), 'both matters');
      lose(first);
      await doneOf(page, firstTitle).fire('click');
      await page.until(() => retries().length === 1, 'Retry for the first matter');
      const firstRetry = retries()[0]!;
      const firstInput = writes(first)[0]!;
      await afterDoublePress();

      lose(second);
      const later = page.hold('matter_set_state', 5000, (input) => input.matter === second);
      try {
        firstRetry.focus();
        await doneOf(page, secondTitle).fire('click');
        await later.reached;
        assert.equal(page.document.activeElement, firstRetry);
      } finally {
        later.release();
      }
      await page.until(() => retries().length === 2, 'Retry for the second matter arrived');
      assert.equal(retries()[0], firstRetry);
      assert.equal(page.document.activeElement, firstRetry);
      assert.equal(firstRetry.getAttribute('aria-label'), `Retry Done for ${firstTitle}`);
      assert.deepEqual(writes(first), [firstInput, firstInput]);
      const secondInput = writes(second)[0]!;
      assert.deepEqual(writes(second), [secondInput, secondInput]);

      const filter = q(page, '[data-filter]');
      filter.focus();
      await retries()[1]!.fire('click');
      await page.idle();
      assert.deepEqual(retries(), [firstRetry]);
      assert.equal(page.document.activeElement, filter);
      assert.deepEqual(writes(first), [firstInput, firstInput]);
      assert.deepEqual(writes(second), [secondInput, secondInput, secondInput]);

      const beforeRetry = await matterNow(first);
      firstRetry.focus();
      await firstRetry.fire('click');
      await page.idle();
      assert.deepEqual(writes(first), [firstInput, firstInput, firstInput]);
      assert.deepEqual(writes(second), [secondInput, secondInput, secondInput]);
      assert.equal((await matterNow(first)).version, beforeRetry.version);
      assert.equal(recoveries.hidden, true);
    });
  } finally {
    await it.atCommandLine.call('matter_set_state', { matter: first, to: 'open' });
    await it.atCommandLine.call('matter_set_state', { matter: second, to: 'open' });
  }
});

for (const to of ['waiting', 'snoozed'] as const) {
  test(`Undo after two lost ${to} replies keeps its recovery action and replays the exact original input`, async () => {
    const id = it.brief.matters.registration!;
    const until = new Date(Date.now() + 2 * 86_400_000).toISOString();
    await it.atCommandLine.call('matter_set_state', { matter: id, to, ...(to === 'snoozed' ? { until } : {}) });
    try {
      await withPage(`#/matter/${id}`, { wide: false }, async (page) => {
        await page.until(() => q(page, '[data-matter]').getAttribute('data-shows') === id, 'standalone matter');
        await q(page, '[data-matter] .brief-done').fire('click');
        const undo = q(page, '[data-notice-undo]');
        await page.until(() => !undo.hidden, 'Undo is offered');
        page.rewrite('matter_set_state', unavailableMatterReply, { times: 2, when: (input) => input.to === to });
        await undo.fire('click');
        const recovery = q(page, '[data-matter-recovery]');
        await page.until(() => !recovery.hidden, 'reachable recovery after both lost replies');
        const committed = await matterNow(id);
        assert.deepEqual([committed.state, committed.snoozed_until], [to, to === 'snoozed' ? until : null]);
        const before = matterWritesOn(page, to);
        assert.equal(before.length, 2);
        assert.deepEqual(before[0], before[1]);
        assert.equal(before[0]!.until, to === 'snoozed' ? until : undefined);
        page.go('#/?show=waiting');
        await page.idle();
        assert.equal(recovery.hidden, false, 'navigation and notice replacement cannot strand recovery');
        await recovery.querySelector('button')!.fire('click');
        await page.idle();
        assert.deepEqual(matterWritesOn(page, to), [before[0], before[0], before[0]]);
        assert.equal((await matterNow(id)).version, committed.version, 'the retained answer did not write twice');
        assert.equal(recovery.hidden, true);
      });
    } finally {
      await it.atCommandLine.call('matter_set_state', { matter: id, to: 'open' });
    }
  });
}

test('a conclusive Undo refusal reports the refusal and offers no uncertain retry', async () => {
  const id = it.brief.matters.registration!;
  try {
    await it.atCommandLine.call('matter_set_state', { matter: id, to: 'waiting' });
    await withPage(`#/matter/${id}?show=waiting`, { wide: false }, async (page) => {
      const detail = q(page, '[data-matter]');
      await page.until(() => detail.querySelector('.brief-done') !== null, 'waiting matter');
      await detail.querySelector('.brief-done')!.fire('click');
      const undo = q(page, '[data-notice-undo]');
      await page.until(() => !undo.hidden, 'Undo was offered');
      page.rewrite('matter_set_state', () => ({ result: 'not_allowed', description: 'This Undo was refused.' }), {
        unsent: true, when: (input) => input.to === 'waiting',
      });
      await undo.fire('click');
      await page.until(() => q(page, '[data-notice-text]').textContent.includes('This Undo was refused.'), 'the refusal notice');
      assert.equal((await matterNow(id)).state, 'done');
      assert.equal(matterWritesOn(page, 'waiting').length, 1);
      assert.equal(q(page, '[data-matter-recovery]').hidden, true);
    });
  } finally {
    await it.atCommandLine.call('matter_set_state', { matter: id, to: 'open' });
  }
});

async function editUndoField(box: PageNode, label: string, value: string): Promise<PageNode> {
  await box.querySelector(`[aria-label="Edit ${label.toLowerCase()}"]`)!.fire('click');
  const input = box.querySelector(`.field-edit [aria-label="${label}"]`)!;
  input.value = value;
  await input.fire('input');
  return input;
}

for (const kind of ['Title', 'custom field', 'outside edit'] as const) {
  test(`Done detail refresh holds the stale editor save: ${kind}`, async () => {
    const own = await startBriefInstall();
    try {
      const id = own.brief.matters.water!;
      const custom = kind === 'custom field';
      const field = custom ? (await own.atCommandLine.call('field_add', { name: 'Reference', type: 'text' })).field as FieldOnScreen : null;
      const label = field ? 'Reference' : 'Title';
      const operation = field ? 'matter_field_set' : 'matter_edit';
      const value = field ? 'Paper reference' : 'Water bill, revised';
      const read = () => own.atCommandLine.call('matter_get', { matter: id });
      const original = (await read()).matter as Matter;
      await withPage(`#/matter/${id}`, { wide: false, on: own }, async (page) => {
        const detail = q(page, '[data-matter]');
        await page.until(() => detail.querySelector('.brief-done') !== null, 'open matter');
        await page.idle();
        if (kind === 'outside edit') {
          assert.equal((await own.atCommandLine.call('matter_edit', { matter: id, version: original.version, notes: 'Outside notes' })).result, 'changed');
        }
        let oldInput: PageNode | null = null;
        if (kind === 'Title') {
          await detail.querySelector('[aria-label="Edit title"]')!.fire('click');
          oldInput = detail.querySelector('.field-edit [aria-label="Title"]')!;
          assert.notEqual(oldInput.parent!.querySelector('button[type="submit"]')!.getAttribute('aria-disabled'), 'true');
        }
        const held = page.hold('matter_get', 6000, (input) => input.matter === id);
        try {
          await detail.querySelector('.brief-done')!.fire('click');
          await held.reached;
          assert.match(q(page, '[data-notice-text]').textContent, /^Done:/);
          assert.equal(q(page, '[data-notice-undo]').hidden, kind === 'outside edit');
          if (oldInput === null) oldInput = await editUndoField(detail, label, value);
          else {
            oldInput.value = value;
            await oldInput.fire('input');
          }
          oldInput.focus();
          await oldInput.parent!.fire('submit');
          await oldInput.parent!.fire('submit');
          assert.equal(page.requests.filter((request) => request.operation === operation).length, 0, 'the stale form never sends or queues a write');
          assert.equal(oldInput.parent!.querySelector('button[type="submit"]')!.getAttribute('aria-disabled'), 'true');
          assert.equal(page.document.activeElement, oldInput);
          assert.equal(oldInput.value, value);
        } finally {
          held.release();
        }
        await page.idle();
        const current = detail.querySelector(`.field-edit [aria-label="${label}"]`)!;
        assert.notEqual(current, oldInput);
        assert.equal(current.value, value);
        assert.equal(page.document.activeElement, current);
        const beforeSave = (await read()).matter as Matter;
        assert.equal(beforeSave.version, original.version + (kind === 'outside edit' ? 2 : 1));
        assert.equal(beforeSave.state, 'done');
        assert.equal(page.requests.filter((request) => request.operation === operation).length, 0);
        assert.equal(noteOf(detail), kind === 'outside edit' ? NOTE : null);
        await current.parent!.fire('submit');
        await page.idle();
        const attempts = page.requests.filter((request) => request.operation === operation).map((request) => request.input as Record<string, unknown>);
        assert.equal(attempts.length, 1, 'only the deliberate save on a current editor sends');
        assert.equal(attempts[0]!.version, beforeSave.version);
        assert.equal(typeof attempts[0]!.request_id, 'string');
        assert.notEqual(attempts[0]!.request_id, matterWritesOn(page, 'done')[0]!.request_id);
        const final = await read();
        const saved = final.matter as Matter;
        assert.equal(saved.version, beforeSave.version + 1);
        assert.equal(saved.state, 'done');
        assert.equal(saved.notes, kind === 'outside edit' ? 'Outside notes' : original.notes);
        assert.equal(field ? (final.values as Record<string, string>)[field.id] : saved.title, value);
      });
    } finally {
      await own.close();
    }
  });
}

for (const kind of ['confirmed inverse', 'exact Retry', 'unexplained predecessor'] as const) {
  test(`Undo edit interaction keeps a later Notes draft: ${kind}`, async () => {
    const own = await startBriefInstall();
    try {
      const id = own.brief.matters.water!;
      const read = async () => (await own.atCommandLine.call('matter_get', { matter: id })).matter as Matter;
      await withPage(`#/matter/${id}`, { wide: false, on: own }, async (page) => {
        const box = q(page, '[data-matter]');
        await page.until(() => box.querySelector('.brief-done') !== null, 'open matter');
        await box.querySelector('.brief-done')!.fire('click');
        await page.idle();
        const title = await editUndoField(box, 'Title', 'Revised water bill');
        await title.parent!.fire('submit');
        await page.idle();
        const base = await read();
        const draft = await editUndoField(box, 'Notes', 'Unsubmitted notes');
        draft.focus();
        const undo = q(page, '[data-notice-undo]');
        assert.equal(undo.hidden, false);
        if (kind === 'unexplained predecessor') {
          assert.equal((await own.atCommandLine.call('matter_edit', { matter: id, version: base.version, lane: 'outside-edit' })).result, 'changed');
        }
        if (kind === 'exact Retry') {
          page.rewrite('matter_set_state', unavailableMatterReply, { times: 2, when: (input) => input.to === 'open' });
        }
        await undo.fire('click');
        await page.idle();
        if (kind === 'exact Retry') {
          const retained = matterWritesOn(page, 'open');
          assert.equal(retained.length, 2);
          await q(page, '[data-matter-recovery] button').fire('click');
          await page.idle();
          assert.deepEqual(matterWritesOn(page, 'open'), [retained[0], retained[0], retained[0]]);
        }
        const current = await read();
        assert.equal(current.state, 'open');
        assert.equal(current.version, base.version + (kind === 'unexplained predecessor' ? 2 : 1));
        const field = box.querySelector('.field-edit [aria-label="Notes"]')!;
        assert.equal(field.value, 'Unsubmitted notes');
        assert.equal(page.document.activeElement, field);
        const note = noteOf(box);
        if (kind === 'unexplained predecessor') {
          assert.equal(note, NOTE);
        } else {
          assert.equal(note, null, 'Undo rebases the draft from its proven preceding version');
          await field.parent!.fire('submit');
          await page.idle();
          const saved = await read();
          assert.equal(saved.notes, 'Unsubmitted notes');
          assert.equal(saved.title, 'Revised water bill');
          assert.equal(saved.version, current.version + 1);
        }
      });
    } finally {
      await own.close();
    }
  });
}

test('Undo edit interaction reports a refused expired Snooze Retry after a confirmed edit', async () => {
  const own = await startBriefInstall();
  try {
    const id = own.brief.matters.water!;
    const now = new Date();
    const until = new Date(now.getTime() + 4000).toISOString();
    assert.equal((await own.atCommandLine.call('matter_set_state', { matter: id, to: 'snoozed', until })).result, 'changed');
    await atClock(now, () => withPage(`#/matter/${id}`, { wide: false, on: own }, async (page) => {
      const box = q(page, '[data-matter]');
      await page.until(() => box.querySelector('.brief-done') !== null, 'snoozed matter');
      await box.querySelector('.brief-done')!.fire('click');
      await page.idle();
      const edit = await editUndoField(box, 'Title', 'Revised before retry');
      await edit.parent!.fire('submit');
      await page.idle();
      const edited = (await own.atCommandLine.call('matter_get', { matter: id })).matter as Matter;
      const counts = () => page.document.querySelectorAll('[data-nav-count]').map((count) => count.textContent);
      const beforeCounts = counts();
      const sentNotice = q(page, '[data-notice-text]');
      const shown = sentNotice.replaced;
      page.rewrite('matter_set_state', unavailableMatterReply, { times: 2, unsent: true, when: (input) => input.to === 'snoozed' });
      await q(page, '[data-notice-undo]').fire('click');
      await page.idle();
      const attempts = matterWritesOn(page, 'snoozed');
      assert.equal(attempts.length, 2);
      assert.equal(attempts[0]!.until, until);
      const recovery = q(page, '[data-matter-recovery]');
      assert.equal(recovery.hidden, false);
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, Date.parse(until) + 50 - Date.now())));
      await recovery.querySelector('button')!.fire('click');
      await page.idle();
      assert.deepEqual(matterWritesOn(page, 'snoozed'), [attempts[0], attempts[0], attempts[0]]);
      assert.equal(recovery.hidden, true);
      assert.equal(q(page, '[data-matter-pending-rows]').hidden, true);
      assert.match(sentNotice.textContent, /\buntil\b.*UTC time still to come/);
      assert.equal(sentNotice.replaced, shown + 1, 'the refusal is announced once');
      assert.deepEqual(counts(), beforeCounts);
      const final = (await own.atCommandLine.call('matter_get', { matter: id })).matter as Matter;
      assert.equal(final.state, 'done');
      assert.equal(final.title, 'Revised before retry');
      assert.equal(final.version, edited.version);
    }));
  } finally {
    await own.close();
  }
});

for (const kind of ['invalid Lane', 'invalid custom field', 'unrelated Undo', 'expired Undo', 'outside change'] as const) {
  test(`Undo edit interaction scopes field feedback: ${kind}`, async () => {
    const own = await startBriefInstall();
    try {
      const id = own.brief.matters.water!;
      const other = own.brief.matters.lumber!;
      const unrelated = kind === 'unrelated Undo';
      const outside = kind === 'outside change';
      const expired = kind === 'expired Undo';
      const custom = kind === 'invalid custom field';
      if (custom) assert.equal((await own.atCommandLine.call('field_add', { name: 'Budget', type: 'number' })).result, 'added');
      const read = async () => (await own.atCommandLine.call('matter_get', { matter: id })).matter as Matter;
      await withPage(`#/matter/${unrelated ? other : id}`, { wide: false, on: own }, async (page) => {
        const box = q(page, '[data-matter]');
        await page.until(() => box.querySelector('.brief-done') !== null, 'open matter');
        await box.querySelector('.brief-done')!.fire('click');
        await page.idle();
        if (unrelated) {
          page.go(`#/matter/${id}`);
          await page.until(() => box.getAttribute('data-shows') === id, 'a different matter');
          await page.idle();
        }
        const base = await read();
        const undo = q(page, '[data-notice-undo]');
        const original = q(page, '[data-notice-text]').textContent;
        assert.equal(undo.hidden, false);
        const label = custom ? 'Budget' : 'Lane';
        const input = await editUndoField(box, label, '!');
        input.focus();
        if (outside) assert.equal((await own.atCommandLine.call('matter_set_state', { matter: id, to: 'open' })).result, 'changed');
        const notice = q(page, '[data-notice]');
        if (expired) {
          const held = page.hold('matter_edit');
          try {
            await input.parent!.fire('submit');
            await held.reached;
            await page.until(() => notice.hidden, 'the usual Undo timer elapses');
          } finally {
            held.release();
          }
        } else {
          await input.parent!.fire('submit');
        }
        await page.idle();
        const control = box.querySelector(`.field-edit [aria-label="${label}"]`)!;
        assert.equal(control.value, '!');
        assert.equal(page.document.activeElement, control);
        if (outside) {
          assert.equal(undo.hidden, true);
          assert.equal((await read()).version, base.version + 1);
          assert.match(control.parent!.querySelector('[data-field-feedback]')?.textContent ?? q(page, '[data-notice-text]').textContent, /Someone changed this matter first/);
        } else {
          assert.equal(q(page, '[data-notice-text]').textContent, original);
          assert.equal((await read()).version, base.version);
          const error = control.parent!.querySelector('[data-field-feedback]')!;
          assert.match(error.textContent, custom ? /must be a number/ : /lane.*lowercase/);
          if (expired) {
            assert.equal(notice.hidden, true, 'the refusal does not revive the expired notice');
            assert.equal(matterWritesOn(page, 'open').length, 0);
            const form = control.parent!;
            await form.querySelectorAll('button').find((button) => button.textContent === 'Cancel')!.fire('click');
            assert.equal(box.querySelector('[data-field-feedback]'), null);
            return;
          }
          assert.equal(undo.hidden, false, 'a refused field save leaves the current notice and Undo alone');
          await undo.fire('click');
          await page.idle();
          assert.equal(matterWritesOn(page, 'open').length, 1);
          const final = (await own.atCommandLine.call('matter_get', { matter: unrelated ? other : id })).matter as Matter;
          assert.equal(final.state, 'open');
        }
      });
    } finally {
      await own.close();
    }
  });
}

test('Done recovery survives a winning read removing its row and a later Reopen starts a new Done', async () => {
  const id = it.brief.matters.registration!;
  const { title } = await matterNow(id);
  try {
    await withPage('#/', { wide: true, grid: stubGrid(WORKS) }, async (page) => {
      const recovery = q(page, '[data-matter-recovery]');
      const loseDone = () => page.rewrite('matter_set_state', unavailableMatterReply, { times: 2, when: (input) => input.to === 'done' });
      await page.until(() => stubTitles(page).includes(title), 'the first row');
      loseDone();
      await doneOf(page, title).fire('click');
      await page.until(() => !recovery.hidden, 'first uncertain Done');
      const committed = await matterNow(id);
      page.go('#/?again=1');
      await page.until(() => !stubTitles(page).includes(title), 'a winning read removed the row');
      await page.idle();
      const pending = q(page, '[data-matter-pending-status]');
      const announcements = pending.replaced;
      const preflight = page.hold('matter_get', 5000, (input) => input.matter === id);
      const replay = page.hold('matter_set_state', 5000, (input) => input.matter === id && input.to === 'done');
      try {
        const retry = recovery.querySelector('button')!;
        retry.focus();
        await retry.fire('click');
        await preflight.reached;
        const notice = q(page, '[data-matter-pending="Done"]');
        assert.equal(notice.textContent, `Saving Done for ${title}…`);
        assert.equal(pending.textContent, notice.textContent);
        assert.equal(pending.replaced, announcements + 1);
        assert.equal(page.document.activeElement, q(page, '[data-scroll="rows"]'));
        preflight.release();
        await replay.reached;
        assert.equal(q(page, '[data-matter-pending="Done"]'), notice, 'pending survives from preflight to replay');
        assert.equal(pending.replaced, announcements + 1);
      } finally {
        preflight.release();
        replay.release();
        void replay.reached.catch(() => {});
      }
      await page.idle();
      assert.equal(page.document.querySelector('[data-matter-pending="Done"]'), null);
      const first = matterWritesOn(page, 'done');
      assert.equal(first.length, 3);
      assert.deepEqual(first, [first[0], first[0], first[0]]);
      assert.equal((await matterNow(id)).version, committed.version);
      assert.equal(recovery.hidden, true);
      await q(page, '[data-notice-undo]').fire('click');
      await page.until(() => stubTitles(page).includes(title), 'Undo returns the row');

      await afterDoublePress();
      loseDone();
      await doneOf(page, title).fire('click');
      await page.until(() => !recovery.hidden, 'second uncertain Done');
      const second = matterWritesOn(page, 'done').slice(3);
      assert.equal(second.length, 2);
      assert.notEqual(second[0]!.request_id, first[0]!.request_id);
      page.go(`#/matter/${id}`);
      await page.until(() => q(page, '[data-panel-matter]').querySelector('[data-reopen]') !== null, 'the actual Reopen');
      await q(page, '[data-panel-matter] [data-reopen]').fire('click');
      const detail = q(page, '[data-panel-matter]');
      await page.until(() => detail.querySelector('.brief-done') !== null && recovery.hidden, 'Reopen retires the old retry');
      const reopened = await matterNow(id);
      assert.equal(reopened.state, 'open');
      assert.equal(matterWritesOn(page, 'done').length, 5, 'Reopen did not replay Done');
      await afterDoublePress();
      await detail.querySelector('.brief-done')!.fire('click');
      await page.idle();
      const final = matterWritesOn(page, 'done');
      assert.equal(final.length, 6);
      assert.notEqual(final[5]!.request_id, second[0]!.request_id);
      assert.equal((await matterNow(id)).version, reopened.version + 1);
      assert.equal((await matterNow(id)).state, 'done');
    });
  } finally {
    await it.atCommandLine.call('matter_set_state', { matter: id, to: 'open' });
  }
});

for (const outcome of ['refused', 'unavailable'] as const) {
  test(`a rowless Done Retry keeps pending feedback across navigation until ${outcome}`, async () => {
    const id = it.brief.matters.registration!;
    const original = await matterNow(id);
    try {
      await withPage('#/', { wide: false, grid: stubGrid(WORKS) }, async (page) => {
        const recovery = q(page, '[data-matter-recovery]');
        const pending = q(page, '[data-matter-pending-status]');
        await page.until(() => stubTitles(page).includes(original.title), 'the starting row');
        page.rewrite('matter_set_state', unavailableMatterReply, { times: 2, when: (input) => input.to === 'done' });
        await doneOf(page, original.title).fire('click');
        await page.until(() => !recovery.hidden, 'the exact Retry is offered');
        const saved = await matterNow(id);
        assert.equal(saved.state, 'done');
        page.go('#/?redraw=1');
        await page.until(() => !stubTitles(page).includes(original.title), 'the row is gone');
        await page.idle();
        const announcements = pending.replaced;
        page.rewrite('matter_set_state', () => ({ result: outcome, description: 'Synthetic retry response.' }), {
          times: 2, unsent: true, when: (input) => input.to === 'done',
        });
        const replay = page.hold('matter_set_state', 5000, (input) => input.to === 'done');
        try {
          await recovery.querySelector('button')!.fire('click');
          await replay.reached;
          const indicator = q(page, '[data-matter-pending="Done"]');
          page.go('#/more');
          await page.until(() => !q(page, '[data-view="more"]').hidden, 'navigation is available');
          assert.equal(q(page, '[data-matter-pending="Done"]'), indicator);
          assert.equal(pending.replaced, announcements + 1);
        } finally {
          replay.release();
        }
        await page.idle();
        assert.equal(page.document.querySelector('[data-matter-pending="Done"]'), null);
        assert.equal(pending.textContent, '');
        assert.equal(recovery.hidden, outcome === 'refused');
        const writes = matterWritesOn(page, 'done');
        assert.equal(writes.length, outcome === 'refused' ? 3 : 4);
        assert.ok(writes.every((write) => write.request_id === writes[0]?.request_id));
        assert.equal((await matterNow(id)).version, saved.version);
      });
    } finally {
      await it.atCommandLine.call('matter_set_state', { matter: id, to: 'open' });
    }
  });
}

for (const [action, list] of [['Done', false], ['Done', true], ['Mark waiting', false], ['Reopen', false]] as const) {
  test(`a fresh ${action} control uses a new request after a peer returns its disposition on the ${list ? 'list' : 'detail'}`, async () => {
    const id = it.brief.matters.registration!;
    const start = action === 'Reopen' ? 'done' : 'open';
    const to = action === 'Done' ? 'done' : action === 'Mark waiting' ? 'waiting' : 'open';
    if (start === 'done') await it.atCommandLine.call('matter_set_state', { matter: id, to: start });
    const original = await matterNow(id);
    try {
      await withPage('#/', { wide: list, grid: stubGrid(WORKS) }, async (page) => {
        const brief = q(page, '[data-nav-count="brief"]');
        const waiting = q(page, '[data-nav-count="waiting"]');
        const status = q(page, '[data-brief-motion-status]');
        const recovery = q(page, '[data-matter-recovery]');
        const route = list ? '#/' : `#/matter/${id}`;
        const detail = q(page, '[data-matter]');
        const control = () => list ? page.document.querySelector(`[data-done-for="${id}"]`) :
          detail.querySelector(action === 'Done' ? '.brief-done' : action === 'Reopen' ? '[data-reopen]' : '[data-more-anchor]');
        const activate = async () => {
          const button = control()!;
          button.focus();
          await button.fire('click');
          if (action === 'Mark waiting') await chooseInSheet(page, 'waiting');
        };
        await page.until(() => brief.textContent !== '', 'initial counts');
        const counts = [Number(brief.textContent), Number(waiting.textContent)];
        if (!list) page.go(route);
        await page.until(() => control() !== null, 'the original action control');
        await page.idle();
        const announcements = status.replaced;
        page.rewrite('matter_set_state', unavailableMatterReply, { times: 2, when: (input) => input.to === to });
        await activate();
        await page.until(() => !recovery.hidden, 'the exact request is still uncertain');
        await page.idle();
        const first = matterWritesOn(page, to);
        assert.equal(first.length, 2);
        assert.deepEqual(first[1], first[0]);
        const committed = await matterNow(id);
        assert.equal(committed.state, to);
        assert.equal(committed.version, original.version + 1);
        const peer = await it.atCommandLine.call('matter_set_state', { matter: id, to: start });
        assert.equal(peer.result, 'changed');
        assert.equal((peer.matter as Matter).version, original.version + 2);

        if (list) {
          page.go('#/?show=waiting');
          await page.until(() => q(page, '[data-brief-title]').textContent === 'Waiting', 'the filtered list is accepted');
          await page.idle();
          assert.equal(control(), null, 'a filtered absence gave no version evidence');
          assert.equal(recovery.hidden, false);
        }
        page.go('#/?new=1');
        await page.until(() => Number(brief.textContent) === counts[0] && Number(waiting.textContent) === counts[1], 'the refreshed Brief counts');
        await page.idle();
        if (!list) page.go(`${route}?new=1`);
        await page.until(() => control() !== null && (list || detail.querySelector(`.badge-${start}`) !== null), 'the newer control is accepted');
        await page.idle();
        assert.equal(recovery.hidden, false, 'the earlier request still has its explicit recovery');
        assert.equal(control()?.getAttribute('aria-disabled'), 'false');
        if (action === 'Done') assert.equal(control()?.getAttribute('data-done-version'), String(original.version + 2));
        assert.deepEqual([Number(brief.textContent), Number(waiting.textContent)], counts);
        await afterDoublePress();
        await activate();
        await page.idle();

        const writes = matterWritesOn(page, to);
        assert.equal(writes.length, 3, 'one activation sends one new write');
        assert.deepEqual(writes.slice(0, 2), first);
        assert.notEqual(writes[2]?.request_id, first[0]?.request_id);
        const final = await matterNow(id);
        assert.equal(final.state, to);
        assert.equal(final.version, original.version + 3);
        assert.equal(recovery.hidden, true);
        if (list) assert.equal(control(), null);
        else assert.ok(detail.querySelector(`.badge-${to}`));
        assert.deepEqual([Number(brief.textContent), Number(waiting.textContent)], [counts[0]! + (start === 'done' ? 1 : -1), counts[1]! + Number(to === 'waiting')]);
        assert.equal(status.replaced, announcements + 1);
        const undo = q(page, '[data-notice-undo]');
        if (action === 'Reopen') {
          assert.equal(q(page, '[data-notice]').hidden, true);
          assert.ok(detail.querySelector('.brief-done'));
        } else {
          assert.equal(q(page, '[data-notice]').hidden, false);
          assert.equal(undo.hidden, false);
          assert.match(q(page, '[data-notice-text]').textContent, action === 'Done' ? /^Done:/ : /^Marked waiting:/);
          await undo.fire('click');
          await page.idle();
          const restored = await matterNow(id);
          assert.equal(restored.state, start);
          assert.equal(restored.version, original.version + 4, 'Undo restores the displayed predecessor');
        }
      });
    } finally {
      await it.atCommandLine.call('matter_set_state', { matter: id, to: 'open' });
    }
  });
}

for (const followUp of ['same control', 'Notes-only retry', 'unexplained-gap retry'] as const) {
  test(`a retained Done attempt keeps its exact preflight for ${followUp}`, async () => {
    const id = it.brief.matters.registration!;
    const original = await matterNow(id);
    const landed = followUp === 'unexplained-gap retry';
    try {
      await withPage(`#/matter/${id}`, { wide: false, grid: stubGrid(WORKS) }, async (page) => {
        const detail = q(page, '[data-matter]');
        const recovery = q(page, '[data-matter-recovery]');
        await page.until(() => detail.querySelector('.brief-done') !== null, 'starting Open');
        page.rewrite('matter_set_state', unavailableMatterReply, { times: 2, unsent: !landed, when: (input) => input.to === 'done' });
        await detail.querySelector('.brief-done')!.fire('click');
        await page.until(() => !recovery.hidden, 'the first request can be recovered');
        await page.idle();
        const first = matterWritesOn(page, 'done');
        assert.equal(first.length, 2);
        assert.deepEqual(first[0], first[1]);
        if (followUp === 'Notes-only retry') {
          assert.equal((await it.atCommandLine.call('matter_edit', { matter: id, version: original.version, notes: 'Newer synthetic Notes.' })).result, 'changed');
        } else if (landed) {
          assert.equal((await it.atCommandLine.call('matter_set_state', { matter: id, to: 'open' })).result, 'changed');
        }
        if (followUp !== 'same control') {
          page.go(`#/matter/${id}?current=1`);
          await page.until(() => detail.querySelector('.brief-done')?.getAttribute('data-done-version') === String(original.version + (landed ? 2 : 1)),
            'the newer detail proves the current revision');
          await page.idle();
        }
        await afterDoublePress();
        const button = followUp === 'same control' ? detail.querySelector('.brief-done')! : recovery.querySelector('button')!;
        await button.fire('click');
        await page.idle();
        assert.deepEqual(matterWritesOn(page, 'done'), landed ? first : [...first, first[0]]);
        const final = await matterNow(id);
        assert.equal(final.state, landed ? 'open' : 'done');
        assert.equal(final.version, original.version + (followUp === 'same control' ? 1 : 2));
        if (followUp === 'Notes-only retry') assert.equal(final.notes, 'Newer synthetic Notes.');
      });
    } finally {
      const final = await matterNow(id);
      if (final.notes !== original.notes) await it.atCommandLine.call('matter_edit', { matter: id, version: final.version, notes: original.notes });
      await it.atCommandLine.call('matter_set_state', { matter: id, to: 'open' });
    }
  });
}

for (const scenario of ['one Notes edit', 'two Notes edits', 'Notes and custom field', 'third draft', 'third draft with an outside edit',
  'late edit across an outside round trip', 'competing Waiting'] as const) {
  test('a lost Done uses only confirmed local edits: ' + scenario, async () => {
    const own = await startBriefInstall();
    const id = own.brief.matters.water!;
    const read = async () => (await own.atCommandLine.call('matter_get', { matter: id })).matter as Matter;
    try {
      const original = await read();
      if (scenario === 'Notes and custom field') {
        assert.ok((await own.atCommandLine.call('field_add', { name: 'Reference', type: 'text' })).field);
      }
      await withPage('#/matter/' + id, { wide: false, on: own }, async (page) => {
        const detail = q(page, '[data-matter]');
        const done = () => detail.querySelector('.brief-done');
        const waitVersion = (version: number) => page.until(() =>
          done()?.getAttribute('data-done-version') === String(version), 'the current edit revision');
        const save = async (field: string, value: string, version: number) => {
          const input = await editUndoField(detail, field, value);
          await input.parent!.fire('submit');
          await waitVersion(version);
        };
        await waitVersion(original.version);
        await page.idle();
        const held = page.hold('matter_set_state', 9000, (input) => input.to === 'done', 'before send');
        page.rewrite('matter_set_state', unavailableMatterReply, { times: 2, unsent: true, when: (input) => input.to === 'done' });
        let version = original.version;
        const thirdDraft = scenario === 'third draft' || scenario === 'third draft with an outside edit';
        const outsideEdit = scenario === 'third draft with an outside edit';
        const draftValue = 'The third note is still a draft';
        let lateEdit: ReturnType<StandInPage['hold']> | undefined;
        try {
          await done()!.fire('click');
          await held.reached;
          if (scenario === 'late edit across an outside round trip') {
            lateEdit = page.hold('matter_edit', 9000);
            const input = await editUndoField(detail, 'Notes', 'First local note');
            await input.parent!.fire('submit');
            await lateEdit.reached;
            assert.equal((await read()).version, ++version);
            await own.atCommandLine.call('matter_set_state', { matter: id, to: 'waiting' });
            await own.atCommandLine.call('matter_set_state', { matter: id, to: 'open' });
            version += 2;
            page.go('#/matter/' + id + '?current=1');
            await waitVersion(version);
            await save('Title', 'Water bill, revised', ++version);
            lateEdit.release();
          } else {
            await save('Notes', 'First local note', ++version);
            if (scenario === 'two Notes edits' || thirdDraft) await save('Notes', 'Second local note', ++version);
            if (scenario === 'Notes and custom field') await save('Reference', 'Paper copy', ++version);
            if (thirdDraft) {
              const draft = await editUndoField(detail, 'Notes', draftValue);
              draft.focus();
              if (outsideEdit) {
                assert.equal((await own.atCommandLine.call('matter_edit', {
                  matter: id, version, title: 'Title edited elsewhere',
                })).result, 'changed');
                version += 1;
              }
            }
            if (scenario === 'competing Waiting') {
              await q(page, '[data-matter] [data-more-anchor]').fire('click');
              await chooseInSheet(page, 'waiting');
              await page.until(() => detail.querySelector('.badge-waiting') !== null, 'the competing choice is confirmed');
            }
          }
        } finally {
          lateEdit?.release();
          held.release();
        }
        await page.idle();
        const recovery = q(page, '[data-matter-recovery]');
        const first = matterWritesOn(page, 'done');
        assert.ok(first[0]?.request_id);
        if (scenario === 'late edit across an outside round trip' || scenario === 'competing Waiting') {
          const final = await read();
          assert.deepEqual(first, [first[0]], 'the lost Done cannot pass a change of disposition');
          assert.equal(recovery.hidden, true);
          assert.equal(final.state, scenario === 'competing Waiting' ? 'waiting' : 'open');
          assert.equal(final.version, version + (scenario === 'competing Waiting' ? 1 : 0));
          assert.equal(final.notes, 'First local note');
          assert.equal(q(page, '[data-notice-undo]').hidden, scenario !== 'competing Waiting');
          return;
        }
        assert.equal(recovery.hidden, false, 'Retry stays available after local saves');
        assert.deepEqual(first, [first[0], first[0]]);
        const retry = recovery.querySelector('button')!;
        if (!thirdDraft) retry.focus();
        await retry.fire('click');
        await page.idle();
        const final = await read();
        assert.deepEqual(matterWritesOn(page, 'done'), [first[0], first[0], first[0]]);
        assert.equal(recovery.hidden, true);
        assert.equal(final.version, version + 1);
        assert.equal(final.state, 'done');
        assert.equal(final.notes, scenario === 'two Notes edits' || thirdDraft ? 'Second local note' : 'First local note');
        assert.equal(q(page, '[data-notice-undo]').hidden, false);
        assert.notEqual(page.document.activeElement, retry, 'focus leaves the removed Retry control');
        if (thirdDraft) {
          const checkDraft = () => {
            const draft = detail.querySelector('.field-edit [aria-label="Notes"]')!;
            assert.equal(draft.value, draftValue);
            assert.equal(page.document.activeElement, draft);
            assert.equal(draft.parent!.textContent.includes('changed while you were typing'), outsideEdit,
              'only an outside edit makes the third draft conflict');
            const messages = draft.parent!.querySelector('.field-messages');
            assert.equal(messages?.getAttribute('aria-label'), outsideEdit ? 'Notes editor messages' : undefined);
            if (messages) assert.match(messages.querySelector('[role="status"]')!.textContent, /changed while you were typing/);
          };
          checkDraft();
          await q(page, '[data-notice-undo]').fire('click');
          await page.idle();
          checkDraft();
          const restored = await read();
          assert.equal(restored.state, 'open');
          assert.equal(restored.version, final.version + 1);
          assert.equal(restored.notes, 'Second local note');
          if (outsideEdit) assert.equal(restored.title, 'Title edited elsewhere');
          assert.deepEqual(page.requests.filter(({ operation }) => operation === 'matter_edit')
            .map(({ input }) => (input as { notes: string }).notes), ['First local note', 'Second local note']);
          assert.equal(matterWritesOn(page, 'open').length, 1);
        }
      });
    } finally {
      await own.close();
    }
  });
}

for (const boundary of ['before', 'at', 'after', 'crossed', 'midnight'] as const) {
  test(`custom Snooze uses the local 8 a.m. boundary: ${boundary}`, async () => {
    const id = it.brief.matters.registration!;
    const before = new Date(2099, 11, 31, 7, 59, 59);
    const eight = new Date(2099, 11, 31, 8);
    const after = new Date(eight.getTime() + 1000);
    const midnight = new Date(2100, 0, 1);
    const openAt = boundary === 'at' ? eight : boundary === 'after' ? after : boundary === 'midnight' ? midnight : before;
    const submitAt = boundary === 'crossed' ? eight : openAt;
    const allowed = boundary === 'before' || boundary === 'midnight';
    const today = boundary === 'midnight' ? '2100-01-01' : '2099-12-31';
    try {
      await withPage(`#/matter/${id}`, { wide: boundary === 'before' }, async (page) => {
        const detail = q(page, boundary === 'before' ? '[data-panel-matter]' : '[data-matter]');
        const more = () => q(page, `${boundary === 'before' ? '[data-panel-matter]' : '[data-matter]'} [data-more-anchor]`);
        await page.until(() => detail.querySelector('[data-more-anchor]') !== null, 'the matter is ready');
        if (!allowed) {
          await more().fire('click');
          await chooseInSheet(page, 'waiting');
          await page.idle();
        }
        const undo = q(page, '[data-notice-undo]');
        const notice = q(page, '[data-notice-text]').textContent;
        if (!allowed) assert.equal(undo.hidden, false);
        await atClock(openAt, () => more().fire('click'));
        const day = q(page, '[data-more-day]') as PageNode & { min: string };
        assert.equal(day.min, boundary === 'at' || boundary === 'after' ? '2100-01-01' : today);
        day.value = today;
        await atClock(submitAt, () => chooseInSheet(page, 'day'));
        await page.idle();
        if (allowed) {
          const target = boundary === 'midnight' ? new Date(2100, 0, 1, 8) : eight;
          assert.deepEqual(matterWritesOn(page, 'snoozed').map((input) => input.until), [target.toISOString()]);
          assert.equal((await matterNow(id)).snoozed_until, target.toISOString());
        } else {
          assert.equal(day.min, '2100-01-01');
          assert.equal(day.getAttribute('aria-invalid'), 'true');
          assert.equal(q(page, '[data-more-day-error]').textContent, 'Choose tomorrow or a later day.');
          assert.ok(page.document.activeElement === day, 'the invalid date keeps focus');
          assert.equal(sheetOf(page).popoverOpen, true);
          assert.deepEqual(matterWritesOn(page, 'snoozed'), []);
          assert.equal(undo.hidden, false);
          assert.equal(q(page, '[data-notice-text]').textContent, notice);
          await chooseInSheet(page, 'cancel');
          await undo.fire('click');
          await page.idle();
          assert.equal((await matterNow(id)).state, 'open');
        }
      });
    } finally {
      await it.atCommandLine.call('matter_set_state', { matter: id, to: 'open' });
    }
  });
}

for (const scenario of ['invalid phone date', 'invalid desktop date', 'refusal with Undo', 'other refusal with Undo',
  'expiry while pending', 'superseded refusal'] as const) {
  test('Snooze preserves the prior Undo: ' + scenario, async (t) => {
    const id = it.brief.matters.registration!;
    const wide = scenario === 'invalid desktop date' || scenario === 'expiry while pending';
    try {
      await withPage('#/matter/' + id, { wide }, async (page) => {
        const detail = q(page, wide ? '[data-panel-matter]' : '[data-matter]');
        const notice = q(page, '[data-notice]');
        const undo = q(page, '[data-notice-undo]');
        const openMore = () => detail.querySelector('[data-more-anchor]')!.fire('click');
        await page.until(() => detail.querySelector('[data-more-anchor]') !== null, 'the matter is ready');
        await openMore();
        await chooseInSheet(page, 'waiting');
        await page.idle();
        const waiting = await matterNow(id);
        const words = q(page, '[data-notice-text]').textContent;
        assert.equal(waiting.state, 'waiting');
        assert.equal(undo.hidden, false);

        if (scenario.startsWith('invalid')) {
          await openMore();
          const day = q(page, '[data-more-day]');
          day.value = '2000-01-01';
          await chooseInSheet(page, 'day');
          assert.equal(sheetOf(page).popoverOpen, true, 'the date can be corrected in More');
          assert.equal(page.document.activeElement, day);
          assert.equal(day.getAttribute('aria-invalid'), 'true');
          assert.match(q(page, '[data-more-day-error]').textContent, /Choose (today|tomorrow) or a later day/);
          assert.equal(matterWritesOn(page, 'snoozed').length, 0);
          assert.equal(undo.hidden, false);
          await chooseInSheet(page, 'cancel');
        } else {
          const otherRefusal = scenario === 'other refusal with Undo';
          if (otherRefusal) {
            page.rewrite('matter_set_state', () => ({ result: 'not_allowed', description: 'This caller cannot change the matter.' }), {
              unsent: true, when: (input) => input.to === 'snoozed',
            });
          }
          const hold = scenario === 'refusal with Undo' || otherRefusal ? null :
            page.hold('matter_set_state', 13_000, (input) => input.to === 'snoozed');
          try {
            // The browser's chosen day is valid on its clock. The local
            // install uses real time and refuses the already passed instant.
            t.mock.timers.enable({ apis: ['Date'], now: Date.now() - 3 * 86_400_000 });
            try {
              await openMore();
              const day = q(page, '[data-more-day]') as PageNode & { min: string };
              day.value = day.min;
              await chooseInSheet(page, 'day');
            } finally {
              t.mock.timers.reset();
            }
            if (hold) await hold.reached;
            if (scenario === 'expiry while pending') {
              await page.until(() => notice.hidden, 'the original Undo expires while Snooze is pending');
              assert.equal(q(page, '[data-snooze-refusal]').hidden, true);
            }
            if (scenario === 'superseded refusal') {
              await openMore();
              await chooseInSheet(page, 'open');
              await page.until(() => detail.querySelector('.badge-open') !== null, 'the newer choice wins');
            }
          } finally {
            hold?.release();
          }
          await page.idle();
          assert.equal(matterWritesOn(page, 'snoozed').length, 1);
          const refusal = q(page, '[data-snooze-refusal]');
          if (scenario === 'superseded refusal') {
            assert.equal(refusal.hidden, true);
            assert.match(q(page, '[data-notice-text]').textContent, /^Back on the Brief:/);
            assert.equal((await matterNow(id)).state, 'open');
            return;
          }
          assert.equal(refusal.hidden, false);
          if (otherRefusal) assert.match(refusal.textContent, /^Could not snooze .+\. This caller cannot change the matter\.$/);
          else assert.equal(refusal.textContent, 'Could not snooze. Choose a later time.');
          assert.equal((await matterNow(id)).version, waiting.version);
          if (scenario === 'expiry while pending') {
            assert.equal(notice.hidden, true);
            return;
          }
        }
        assert.equal(notice.hidden, false);
        assert.equal(q(page, '[data-notice-text]').textContent, words);
        await undo.fire('click');
        await page.idle();
        assert.equal((await matterNow(id)).state, 'open');
        assert.equal((await matterNow(id)).version, waiting.version + 1);
      });
    } finally {
      await it.atCommandLine.call('matter_set_state', { matter: id, to: 'open' });
    }
  });
}

for (const scenario of ['refusal first', 'read first', 'newer Snooze', 'Done landed'] as const) {
  test(`a row Done with a held recovery read and a competing Snooze: ${scenario}`, async () => {
    const own = await startBriefInstall();
    const id = own.brief.matters.water!;
    const read = async () => (await own.atCommandLine.call('matter_get', { matter: id })).matter as Matter;
    try {
      const original = await read();
      await withPage('#/', { wide: false, grid: stubGrid(WORKS), on: own }, async (page) => {
        const selector = `[data-done-for="${id}"]`;
        await page.until(() => page.document.querySelector(selector) !== null, 'the initiating row Done');
        await page.idle();
        const detail = q(page, '[data-matter]');
        const recovery = q(page, '[data-matter-recovery]');
        const refusal = q(page, '[data-snooze-refusal]');
        const undo = q(page, '[data-notice-undo]');
        const isDone = (input: Record<string, unknown>) => input.matter === id && input.to === 'done';
        const isSnooze = (input: Record<string, unknown>) => input.matter === id && input.to === 'snoozed';
        const landed = scenario === 'Done landed';
        page.rewrite('matter_set_state', unavailableMatterReply, { unsent: !landed, when: isDone });
        const done = page.hold('matter_set_state', 6000, isDone, 'before send');
        let check: ReturnType<StandInPage['hold']> | undefined;
        let snooze: ReturnType<StandInPage['hold']> | undefined;
        let snoozing: Promise<void> | undefined;
        try {
          await q(page, selector).fire('click');
          await done.reached;
          page.go(`#/matter/${id}`);
          await page.until(() => detail.querySelector('[data-more-anchor]') !== null, 'More on the same matter');
          check = page.hold('matter_get', 6000, (input) => input.matter === id);
          done.release();
          await check.reached;
          if (scenario !== 'newer Snooze') {
            page.rewrite('matter_set_state', () => ({ result: 'not_allowed', description: 'This caller cannot snooze the matter.' }), {
              unsent: true, when: isSnooze,
            });
          }
          snooze = page.hold('matter_set_state', 6000, isSnooze);
          await detail.querySelector('[data-more-anchor]')!.fire('click');
          snoozing = chooseInSheet(page, 'tomorrow');
          await snooze.reached;
          if (scenario === 'read first') {
            check.release();
            await page.until(() => detail.querySelector(selector)?.getAttribute('data-done-saving') === 'no', 'Done stops waiting for its recovery read');
            const pending = recovery.querySelector('button');
            assert.equal(pending?.textContent, 'Retry Done', 'the original Done remains visible while Snooze is pending');
            assert.equal(pending?.getAttribute('aria-disabled'), 'true');
            await pending?.fire('click');
            assert.equal(matterWritesOn(page, 'done').length, 1, 'a pending Snooze still owns its send');
          }
          snooze.release();
          await snoozing;
        } finally {
          done.release();
          check?.release();
          snooze?.release();
          await snoozing;
        }
        await page.idle();
        const attempts = matterWritesOn(page, 'done');
        assert.equal(attempts.length, 1, 'the older choice never replays automatically');
        assert.equal(matterWritesOn(page, 'snoozed').length, 1);
        const current = await read();
        if (scenario === 'newer Snooze') {
          assert.equal(current.state, 'snoozed');
          assert.equal(current.version, original.version + 1);
          assert.equal(recovery.hidden, true);
          assert.equal(refusal.hidden, true);
          assert.equal(undo.hidden, false, 'the confirmed Snooze owns Undo');
          assert.match(q(page, '[data-notice-text]').textContent, /^Snoozed until/);
          return;
        }
        assert.equal(current.state, landed ? 'done' : 'open');
        assert.equal(current.version, original.version + (landed ? 1 : 0));
        assert.equal(refusal.hidden, false);
        assert.match(refusal.textContent, /This caller cannot snooze the matter/);
        assert.equal(undo.hidden, true);
        const retrySelector = `[data-recovery-request="${attempts[0]!.request_id}"] button`;
        const retry = recovery.querySelector(retrySelector);
        assert.equal(retry?.textContent, 'Retry Done', 'the unconfirmed Done retains its exact request');
        assert.equal(retry?.getAttribute('aria-disabled'), 'false');
        page.go('#/');
        await page.idle();
        assert.ok(recovery.querySelector(retrySelector) === retry, 'Back keeps the same Retry available');
        await retry!.fire('click');
        await page.idle();
        assert.deepEqual(matterWritesOn(page, 'done'), [attempts[0], attempts[0]], 'only deliberate Retry sends the retained request');
        const final = await read();
        assert.equal(final.state, 'done');
        assert.equal(final.version, original.version + 1, 'the chosen Done takes effect once');
        assert.equal(recovery.hidden, true);
        assert.equal(undo.hidden, false, 'the deliberate Done now owns Undo');
      });
    } finally {
      await own.close();
    }
  });
}

for (const [choice, to, label, from, later, laterTo, outcome, entry] of [
  ['waiting', 'waiting', 'Mark waiting', 'open', 'tomorrow', 'snoozed', 'refusal first', 'notice'],
  ['waiting', 'waiting', 'Mark waiting', 'open', 'tomorrow', 'snoozed', 'read first', 'same control'],
  ['waiting', 'waiting', 'Mark waiting', 'open', 'tomorrow', 'snoozed', 'first landed', 'notice'],
  ['waiting', 'waiting', 'Mark waiting', 'open', 'tomorrow', 'snoozed', 'later confirmed', 'notice'],
  ['dismissed', 'dismissed', 'Dismiss', 'open', 'tomorrow', 'snoozed', 'refusal first', 'notice'],
  ['tomorrow', 'snoozed', 'Snooze', 'open', 'waiting', 'waiting', 'refusal first', 'notice'],
  ['open', 'open', 'Back on the Brief', 'waiting', 'tomorrow', 'snoozed', 'refusal first', 'same control'],
] as const) {
  test(`an unconfirmed ${label} followed by another choice: ${outcome}`, async () => {
    const own = await startBriefInstall();
    const id = own.brief.matters.water!;
    const read = async () => (await own.atCommandLine.call('matter_get', { matter: id })).matter as Matter;
    try {
      if (from !== 'open') await own.atCommandLine.call('matter_set_state', { matter: id, to: from });
      const original = await read();
      await withPage(`#/matter/${id}`, { wide: false, grid: stubGrid(WORKS), on: own }, async (page) => {
        const detail = q(page, '[data-matter]');
        const recovery = q(page, '[data-matter-recovery]');
        const undo = q(page, '[data-notice-undo]');
        const notice = q(page, '[data-notice-text]');
        const feedback = laterTo === 'snoozed' ? q(page, '[data-snooze-refusal]') : notice;
        const waitForReply = async (check: () => boolean, label: string) => {
          const deadline = Date.now() + 6000;
          await page.until(() => check() || Date.now() >= deadline, label);
          assert.ok(check(), label);
        };
        const openMore = () => detail.querySelector('[data-more-anchor]')!.fire('click');
        const choose = async (action: string) => {
          await openMore();
          await chooseInSheet(page, action);
        };
        await page.until(() => detail.querySelector('[data-more-anchor]') !== null, 'the matter is ready');
        await page.idle();
        const isFirst = (input: Record<string, unknown>) => input.matter === id && input.to === to;
        const isLater = (input: Record<string, unknown>) => input.matter === id && input.to === laterTo;
        const landed = outcome === 'first landed';
        const confirmed = outcome === 'later confirmed';
        page.rewrite('matter_set_state', unavailableMatterReply, { unsent: !landed, when: isFirst });
        const first = page.hold('matter_set_state', 6000, isFirst, 'before send');
        let check: ReturnType<StandInPage['hold']> | undefined;
        let response: ReturnType<StandInPage['hold']> | undefined;
        let choosingFirst: Promise<void> | undefined;
        let choosingLater: Promise<void> | undefined;
        let focusedRetry: PageNode | null = null;
        try {
          choosingFirst = choose(choice);
          await first.reached;
          const request = matterWritesOn(page, to)[0]!.request_id;
          const pendingSelector = `[data-pending-request="${request}"]`;
          assert.ok(page.document.querySelector(pendingSelector), 'the first request is still pending');
          check = page.hold('matter_get', 6000, (input) => input.matter === id);
          first.release();
          await check.reached;
          if (!confirmed) {
            page.rewrite('matter_set_state', () => ({ result: 'not_allowed', description: 'The later choice was refused.' }), {
              unsent: true, when: isLater,
            });
          }
          response = page.hold('matter_set_state', 6000, isLater);
          choosingLater = choose(later);
          await response.reached;
          if (outcome === 'read first') {
            check.release();
            await waitForReply(() => page.document.querySelector(pendingSelector) === null, 'the first recovery read settles');
            const pending = recovery.querySelector('button');
            assert.equal(pending?.textContent, `Retry ${label}`, 'the held reply leaves an exact Retry');
            assert.equal(pending?.getAttribute('aria-disabled'), 'true');
            assert.match(pending?.getAttribute('aria-description') ?? '', /^Waiting for Snooze/);
            await openMore();
            assert.equal(q(page, '[data-more="waiting"]').getAttribute('aria-disabled'), 'true');
            await chooseInSheet(page, 'waiting');
            await chooseInSheet(page, 'cancel');
            pending!.focus();
            await pending!.fire('click');
            assert.ok(page.document.activeElement === pending, 'blocked activation keeps focus');
            assert.equal(matterWritesOn(page, to).length, 1);
            focusedRetry = pending;
          }
          response.release();
          await waitForReply(() => confirmed ? !undo.hidden && /^Snoozed until/.test(notice.textContent) :
            feedback.textContent.includes('The later choice was refused'), 'the later choice settles');
        } finally {
          first.release();
          check?.release();
          response?.release();
          await Promise.all([choosingFirst, choosingLater]);
        }
        await page.idle();
        const sent = matterWritesOn(page, to);
        assert.equal(sent.length, 1, 'the earlier choice does not replay after a later choice starts');
        assert.equal(matterWritesOn(page, laterTo).length, 1);
        const current = await read();
        if (confirmed) {
          assert.equal(current.state, laterTo);
          assert.equal(current.version, original.version + 1);
          assert.equal(recovery.hidden, true);
          assert.equal(undo.hidden, false);
          assert.match(q(page, '[data-notice-text]').textContent, /^Snoozed until/);
          await undo.fire('click');
          await page.idle();
          const undone = await read();
          assert.equal(undone.state, from, 'Undo belongs to the confirmed newer Snooze');
          assert.equal(undone.version, original.version + 2);
          return;
        }
        assert.equal(current.state, landed ? to : from);
        assert.equal(current.version, original.version + (landed ? 1 : 0));
        assert.equal(undo.hidden, true, 'an unconfirmed receipt cannot own Undo');
        assert.match(feedback.textContent, /The later choice was refused/);
        const retrySelector = `[data-recovery-request="${sent[0]!.request_id}"] button`;
        const retry = recovery.querySelector(retrySelector);
        assert.equal(retry?.textContent, `Retry ${label}`, 'the refused later choice leaves the original request');
        assert.equal(retry?.getAttribute('aria-disabled'), 'false');
        if (focusedRetry) assert.ok(page.document.activeElement === retry && focusedRetry === retry, 'the refusal keeps the focused Retry');
        if (entry === 'same control') await choose(choice);
        else {
          page.go('#/');
          await page.idle();
          assert.ok(recovery.querySelector(retrySelector) === retry, 'Back keeps the exact Retry');
          await retry!.fire('click');
        }
        await page.idle();
        assert.deepEqual(matterWritesOn(page, to), [sent[0], sent[0]]);
        const final = await read();
        assert.equal(final.state, to);
        assert.equal(final.version, original.version + 1, 'the exact request takes effect once');
        assert.equal(recovery.hidden, true);
        assert.equal(undo.hidden, false);
      });
    } finally {
      await own.close();
    }
  });
}

for (const variant of ['Notes', 'custom field after Done', 'landed Mark waiting', 'outside edit', 'unconfirmed save',
  'unrelated matter', 'newer disposition and Undo'] as const) {
  test(`a followed Brief request uses only eligible confirmed field edits: ${variant}`, async () => {
    const own = await startBriefInstall();
    try {
      const id = own.brief.matters.water!;
      const other = own.brief.matters.deposit!;
      const route = `#/matter/${id}`;
      const read = () => own.atCommandLine.call('matter_get', { matter: id });
      const original = (await read()).matter as Matter;
      const custom = variant === 'custom field after Done';
      const field = custom ? (await own.atCommandLine.call('field_add', { name: 'Reference', type: 'text' })).field as FieldOnScreen : null;
      const to = custom ? 'done' : 'waiting';
      const landed = variant === 'landed Mark waiting';
      const winner = variant === 'newer disposition and Undo';
      const retained = variant === 'Notes' || custom || landed;
      const value = 'Confirmed local field';
      await withPage(route, { wide: false, on: own }, async (page) => {
        const detail = q(page, '[data-matter]');
        const recovery = q(page, '[data-matter-recovery]');
        const undo = q(page, '[data-notice-undo]');
        const wait = async (ready: () => boolean, text: string) => {
          const deadline = Date.now() + 6500;
          await page.until(() => ready() || Date.now() >= deadline, text);
          assert.ok(ready(), text);
        };
        const choose = async (choice: string) => {
          await detail.querySelector('[data-more-anchor]')!.fire('click');
          await chooseInSheet(page, choice);
        };
        const go = async (hash: string, shown: string) => {
          page.go(hash);
          await wait(() => detail.getAttribute('data-shows') === shown && detail.querySelector('[data-more-anchor]') !== null,
            'the selected detail shows More');
        };
        const save = async (label: string, words: string) => {
          const input = await editUndoField(detail, label, words);
          await input.parent!.fire('submit');
        };
        const version = (number: number) => wait(() => detail.querySelector('.brief-done')?.getAttribute('data-done-version') === String(number),
          `the detail shows revision ${number}`);
        await version(original.version);
        await page.idle();
        const isFirst = (input: Record<string, unknown>) => input.matter === id && input.to === to;
        page.rewrite('matter_set_state', unavailableMatterReply, { unsent: !landed, when: isFirst });
        const first = page.hold('matter_set_state', 6000, isFirst);
        let lateEdit: ReturnType<StandInPage['hold']> | undefined;
        try {
          if (custom) await detail.querySelector('.brief-done')!.fire('click');
          else await choose('waiting');
          await first.reached;
          if (!winner) page.rewrite('matter_set_state', () => ({ result: 'not_allowed', description: 'Snooze was refused.' }), {
            unsent: true, when: (input) => input.to === 'snoozed',
          });
          await choose('tomorrow');
          if (winner) {
            await wait(() => !undo.hidden && detail.querySelector('.badge-snoozed') !== null, 'the newer Snooze owns Undo');
            await save('Notes', value);
            await version(original.version + 2);
            await save('Title', 'Confirmed local title');
            await version(original.version + 3);
            lateEdit = page.hold('matter_edit', 6000, (input) => input.matter === id);
            await save('Notes', 'Late confirmed Notes');
            await lateEdit.reached;
            await undo.fire('click');
            await wait(() => detail.querySelector('.badge-open') !== null, 'Undo displaces the older request before the edit receipt');
            lateEdit.release();
          } else {
            await wait(() => !q(page, '[data-snooze-refusal]').hidden, 'Snooze is refused before the edit');
            if (landed) {
              await go(`${route}?observed=1`, id);
              await version(original.version + 1);
            }
            if (variant === 'outside edit' || variant === 'unrelated matter') {
              assert.equal((await own.atCommandLine.call('matter_edit', { matter: id, version: original.version, notes: value })).result, 'changed');
              if (variant === 'unrelated matter') {
                await go(`#/matter/${other}`, other);
                await save('Notes', 'A different matter changed');
                await wait(() => detail.textContent.includes('A different matter changed') && !detail.querySelector('.field-edit'), 'the other matter saved');
                await go(route, id);
              }
            } else {
              if (variant === 'unconfirmed save') page.rewrite('matter_edit', unavailableMatterReply, { times: 2, when: (input) => input.matter === id });
              await save(field ? 'Reference' : 'Notes', value);
              await version(original.version + (landed ? 2 : 1));
              if (variant === 'unconfirmed save') {
                await wait(() => detail.textContent.includes('The last save is unconfirmed'), 'the edit has no confirmed receipt');
              }
              if (landed) {
                await save('Title', 'Confirmed local title');
                await version(original.version + 3);
              }
            }
          }
        } finally {
          first.release();
          lateEdit?.release();
        }
        await page.idle();
        const firstSends = matterWritesOn(page, to);
        assert.equal(firstSends.length, 1, 'the followed request was not automatically resent');
        assert.equal(matterWritesOn(page, 'snoozed').length, 1);
        const beforeRetry = (await read()).matter as Matter;
        if (winner) {
          assert.equal(matterWritesOn(page, 'open').length, 1);
          assert.equal(beforeRetry.state, 'open');
          assert.equal(beforeRetry.version, original.version + 5);
          assert.equal(beforeRetry.notes, 'Late confirmed Notes');
          assert.equal(beforeRetry.title, 'Confirmed local title');
          assert.equal(recovery.hidden, true, 'a late edit receipt cannot restore the displaced request');
          return;
        }
        assert.equal(beforeRetry.state, landed ? 'waiting' : 'open');
        assert.equal(beforeRetry.version, original.version + (landed ? 3 : 1));
        if (!retained) {
          assert.equal(recovery.hidden, true, 'the unexplained revision is not credited to the original request');
          assert.equal(beforeRetry.notes, value);
          return;
        }
        const retry = recovery.querySelector(`[data-recovery-request="${firstSends[0]!.request_id}"] button`);
        assert.equal(retry?.textContent, custom ? 'Retry Done' : 'Retry Mark waiting');
        assert.equal(retry?.getAttribute('aria-disabled'), 'false');
        await retry!.fire('click');
        await page.idle();
        assert.deepEqual(matterWritesOn(page, to), [firstSends[0], firstSends[0]]);
        const result = await read();
        const final = result.matter as Matter;
        assert.equal(final.state, to);
        assert.equal(final.version, beforeRetry.version + (landed ? 0 : 1));
        assert.equal(field ? (result.values as Record<string, string>)[field.id] : final.notes, value);
        if (landed) assert.equal(final.title, 'Confirmed local title');
        assert.equal(recovery.hidden, true);
      });
    } finally {
      await own.close();
    }
  });
}

test('phone matter badges announce confirmed Done, Undo, More and Reopen before Back', async () => {
  const id = it.brief.matters.registration!;
  await it.atCommandLine.call('matter_set_state', { matter: id, to: 'waiting' });
  try {
    await withPage('#/?show=waiting', { wide: false }, async (page) => {
      const brief = q(page, '[data-nav-count="brief"]');
      const waiting = q(page, '[data-nav-count="waiting"]');
      const announcement = q(page, '[data-brief-motion-status]');
      await page.until(() => Number(brief.textContent) > 0 && Number(waiting.textContent) > 1, 'nonzero list counts');
      const b = Number(brief.textContent);
      const w = Number(waiting.textContent);
      page.go(`#/matter/${id}?show=waiting`);
      const detail = q(page, '[data-matter]');
      await page.until(() => detail.querySelector('.brief-done') !== null, 'phone detail');
      await detail.querySelector('.brief-done')!.fire('click');
      await page.until(() => detail.querySelector('[data-reopen]') !== null && Number(waiting.textContent) === w - 1 && announcement.textContent.startsWith('Waiting has'), 'confirmed Done count');
      assert.equal(Number(brief.textContent), b);
      assert.match(announcement.textContent, new RegExp(`^Waiting has ${w - 1} matters?\\.$`));
      await q(page, '[data-notice-undo]').fire('click');
      await page.until(() => detail.querySelector('.brief-done') !== null && Number(waiting.textContent) === w && announcement.textContent === `Waiting has ${w} matters.`, 'confirmed Undo count');
      await detail.querySelector('[data-more-anchor]')!.fire('click');
      await q(page, '[id="more"]').fire('click', { target: q(page, '[data-more="open"]') });
      await page.until(() => Number(brief.textContent) === b + 1 && Number(waiting.textContent) === w - 1 && announcement.textContent.startsWith('The Brief has'), 'confirmed More counts');
      await afterDoublePress();
      await detail.querySelector('.brief-done')!.fire('click');
      await page.until(() => detail.querySelector('[data-reopen]') !== null && Number(brief.textContent) === b, 'open matter completed');
      await detail.querySelector('[data-reopen]')!.fire('click');
      await page.until(() => Number(brief.textContent) === b + 1 && announcement.textContent === `The Brief has ${b + 1} matters.`, 'confirmed Reopen count before Back');
      assert.equal(q(page, '[data-view="matter"]').hidden, false);
      await page.idle();
    });
  } finally {
    await it.atCommandLine.call('matter_set_state', { matter: id, to: 'open' });
  }
});

test('a count roll exposes one number, and an older roll cannot replace a newer count or announce it again', async () => {
  const id = it.brief.matters.registration!;
  const { title } = await matterNow(id);
  try {
    await withPage('#/', { wide: true, grid: stubGrid(WORKS) }, async (page) => {
      const badge = q(page, '[data-nav-count="brief"]');
      const status = q(page, '[data-brief-motion-status]');
      await page.until(() => stubTitles(page).includes(title), 'the Brief row');
      const offset = 10 - Number(badge.textContent);
      page.rewrite('brief_list', (answer) => ({ ...answer, counts: { ...answer.counts, brief: answer.counts.brief + offset } }), { times: 2 });
      badge.textContent = '10';

      const pending: (() => void)[] = [];
      const animate = () => ({ finished: new Promise<void>((resolve) => pending.push(resolve)) });
      Object.assign(badge, { animate });
      const document = page.document as PageNode & { createElement(tag: string): PageNode };
      const create = document.createElement;
      document.createElement = (tag) => {
        const node = create(tag);
        if (tag !== 'span') return node;
        return Object.assign(node, { animate });
      };
      const initialWrites = status.replaced;
      const roll = () => badge.querySelector('.brief-count-roll');
      const readRoll = (value: string) => {
        assert.equal(badge.textContent, value);
        assert.equal(badge.querySelector('.visually-hidden')?.textContent, value);
        assert.equal(roll()?.getAttribute('aria-hidden'), 'true');
        assert.equal(roll()?.textContent, '');
      };

      await doneOf(page, title).fire('click');
      await page.until(() => status.textContent === 'The Brief has 9 matters.', 'Done count');
      readRoll('9');
      assert.equal(status.replaced, initialWrites + 1);
      const first = pending.splice(0);
      assert.equal(first.length, 4);

      await q(page, '[data-notice-undo]').fire('click');
      await page.until(() => status.textContent === 'The Brief has 10 matters.', 'Undo count');
      readRoll('10');
      const newest = roll();
      first.forEach((finish) => finish());
      await page.idle();
      assert.equal(roll(), newest);
      readRoll('10');
      assert.equal(status.replaced, initialWrites + 2);

      assert.equal(pending.length, 4);
      pending.forEach((finish) => finish());
      await page.until(() => roll() === null, 'newest roll settled');
      assert.deepEqual(badge.children, ['10']);
      assert.equal(status.replaced, initialWrites + 2);
    });
  } finally {
    await it.atCommandLine.call('matter_set_state', { matter: id, to: 'open' });
  }
});

for (const deliberate of [false, true]) {
  test(`phone Back ${deliberate ? 'respects user scroll and focus' : 'restores its origin'} when a Done redraw wins`, async () => {
    const id = it.brief.matters.registration!;
    const other = it.brief.matters.lumber!;
    const title = (await matterNow(id)).title;
    const otherTitle = (await matterNow(other)).title;
    let remountOrigin = false;
    let origin: PageNode | undefined;
    const grid = stubGrid({
      ...WORKS,
      seen(rows) {
        origin = Object.values(rows).flat().find((row) => row.id === id)?.nodes.matter[0]?.querySelector('.row-title') ?? undefined;
      },
      render() {
        if (remountOrigin) origin?.focus();
        return Promise.resolve(true);
      },
    });
    try {
      await withPage('#/', { wide: false, grid }, async (page) => {
        await page.until(() => stubTitles(page).includes(title) && stubTitles(page).includes(otherTitle), 'the starting Brief');
        await page.idle();
        const body = q(page, 'body') as PageNode & { scrollTop: number };
        body.scrollTop = 240;
        const done = page.hold('matter_set_state');
        await doneOf(page, otherTitle).fire('click');
        await done.reached;
        const row = doneOf(page, title).closest('.tabulator-row')!;
        await q(page, '[data-kinds]').fire('click', { target: row.querySelector('.cell-matter')! });
        const panel = q(page, '[data-matter]');
        await page.until(() => panel.getAttribute('data-shows') === id, 'matter opened from its scrolled row');
        const held = page.hold('brief_list');
        try {
          q(page, '[data-matter-back]').focus();
          page.go('#/');
          await held.reached;
          if (deliberate) {
            const filter = q(page, '[data-filter]');
            filter.focus();
            body.scrollTop = 75;
            await page.document.fire('wheel');
          } else {
            // The browser grid restores this link itself during the remount.
            // Back still owns the saved scroll even when focus has arrived.
            remountOrigin = true;
          }
          done.release();
          await page.until(() => !stubTitles(page).includes(otherTitle), 'the action redraw won the Back destination');
          await page.until(() => deliberate ? body.scrollTop === 75 : body.scrollTop === 240, 'the expected scroll');
          assert.equal(page.document.activeElement, deliberate ? q(page, '[data-filter]') :
            page.document.querySelectorAll('.row-title').find((link) => link.textContent === title));
        } finally {
          done.release();
          held.release();
        }
        await page.idle();
        assert.equal(body.scrollTop, deliberate ? 75 : 240);
      });
    } finally {
      await it.atCommandLine.call('matter_set_state', { matter: other, to: 'open' });
    }
  });
}

test('Back honors input after its winning Brief draw has entered the held grid render', async () => {
  const id = it.brief.matters.registration!;
  let shallHold = false;
  let reached!: () => void;
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => { reached = resolve; });
  const held = new Promise<void>((resolve) => { release = resolve; });
  const grid = stubGrid({ ...WORKS, render: () => {
    if (!shallHold) return Promise.resolve(true);
    shallHold = false;
    reached();
    return held.then(() => true);
  } });
  await withPage('#/', { wide: false, grid }, async (page) => {
    await page.until(() => stubTitles(page).length > 2, 'a nonempty Brief');
    await page.idle();
    const body = q(page, 'body') as PageNode & { scrollTop: number };
    body.scrollTop = 240;
    const row = q(page, `[href="#/matter/${id}"]`).closest('.tabulator-row')!;
    await q(page, '[data-kinds]').fire('click', { target: row.querySelector('.cell-matter')! });
    await page.until(() => q(page, '[data-matter]').getAttribute('data-shows') === id, 'matter opened');
    try {
      shallHold = true;
      page.go('#/');
      await waiting;
      assert(stubTitles(page).length > 2);
      await page.document.fire('wheel');
      body.scrollTop = 115;
      const filter = q(page, '[data-filter]');
      filter.focus();
      release();
      await page.idle();
      assert.equal(body.scrollTop, 115);
      assert.equal(page.document.activeElement, filter);
    } finally {
      release();
    }
  });
});

for (const late of ['event_list', 'view_list'] as const) {
  test(`a winning late ${late} updates Brief controls after fast Done preserves removal`, async () => {
    const removed = it.brief.matters.registration!;
    const remains = it.brief.matters.lumber!;
    const title = (await matterNow(removed)).title;
    const proposal = '30000000000000000000000000000000';
    const namedView = 'New during Done';
    const row = `[data-row="${remains}"].cell-next .row-main`;
    try {
      await withPage('#/', { wide: true, grid: stubGrid(WORKS) }, async (page) => {
        await page.until(() => stubTitles(page).includes(title), 'the original Brief');
        await page.idle();
        const pending = page.hold(late);
        page.rewrite(late, (answer) => late === 'event_list'
          ? { ...answer, waiting: [{ matter: remains, proposal }] }
          : { ...answer, views: [{ id: '4444444444444444', name: namedView, layout: { columns: [], sort: [], group: '' } }] });
        try {
          await doneOf(page, title).fire('click');
          await pending.reached;
          await page.until(() => !stubTitles(page).includes(title), 'Done removed ahead of the sibling');
          assert.notEqual(q(page, row).textContent, 'Calendar');
          assert(!q(page, '[data-views]').textContent.includes(namedView));
          const scroll = q(page, '[data-scroll="rows"]') as PageNode & { scrollTop: number };
          scroll.scrollTop = 75;
          const focused = late === 'event_list' ? q(page, row) : q(page, '[data-brief-view=""]');
          focused.focus();
          pending.release();
          await page.idle();
          assert(!stubTitles(page).includes(title));
          assert.equal(page.document.activeElement, focused);
          assert.equal(scroll.scrollTop, 75);
          if (late === 'event_list') {
            assert.equal(q(page, row), focused);
            assert.equal(focused.getAttribute('href'), `#/matter/${remains}?calendar=${proposal}`);
            assert.equal(focused.textContent, 'Calendar');
          } else {
            assert(q(page, '[data-views]').textContent.includes(namedView));
            assert.equal(q(page, '[data-brief-view=""]'), focused);
          }
        } finally {
          pending.release();
        }
      });
    } finally {
      await it.atCommandLine.call('matter_set_state', { matter: removed, to: 'open' });
    }
  });
}

test('a phone Reopen paints silently while detail is held and announces the agreed count once', async () => {
  const id = it.brief.matters.registration!;
  await it.atCommandLine.call('matter_set_state', { matter: id, to: 'done' });
  try {
    await withPage('#/', { wide: false, grid: stubGrid(WORKS) }, async (page) => {
      const count = q(page, '[data-nav-count="brief"]');
      const status = q(page, '[data-brief-motion-status]');
      await page.until(() => Number(count.textContent) > 0, 'initial badge');
      page.go(`#/matter/${id}`);
      const reopen = () => q(page, '[data-matter]').querySelector('[data-reopen]');
      await page.until(() => reopen() !== null, 'Reopen on the standalone matter');
      await page.idle();
      const before = Number(count.textContent);
      const writes = status.replaced;
      const details = page.hold('matter_get');
      try {
        await reopen()!.fire('click');
        await details.reached;
        await page.until(() => Number(count.textContent) === before + 1, 'the early count can paint');
        assert.equal(status.replaced, writes, 'the early count is silent');
      } finally {
        details.release();
      }
      await page.idle();
      assert.equal(status.replaced, writes + 1);
      assert.equal(status.textContent, `The Brief has ${before + 1} matters.`);
    });
  } finally {
    await it.atCommandLine.call('matter_set_state', { matter: id, to: 'open' });
  }
});

test('a phone Reopen paints but never announces a count the later detail supersedes', async () => {
  const id = it.brief.matters.registration!;
  const original = await it.atCommandLine.call('matter_set_state', { matter: id, to: 'done' });
  try {
    await withPage('#/', { wide: false, grid: stubGrid(WORKS) }, async (page) => {
      const count = q(page, '[data-nav-count="brief"]');
      const status = q(page, '[data-brief-motion-status]');
      await page.until(() => count.textContent !== '', 'initial count');
      const base = Number(count.textContent);
      page.go(`#/matter/${id}`);
      const detail = q(page, '[data-matter]');
      await page.until(() => detail.querySelector('[data-reopen]') !== null, 'Reopen is available');
      await page.idle();
      const announcements = status.replaced;
      const paint = count.replaced;
      const lag = page.hold('matter_get', 5000, (input) => input.matter === id, 'before send');
      try {
        await detail.querySelector('[data-reopen]')!.fire('click');
        await lag.reached;
        await page.until(() => Number(count.textContent) === base + 1, 'the first snapshot shows Reopen');
        const reopened = await matterNow(id);
        assert.deepEqual([reopened.state, reopened.version], ['open', (original.matter as Matter).version + 1]);
        const peer = await it.atCommandLine.call('matter_set_state', { matter: id, to: 'done' });
        assert.equal((peer.matter as Matter).version, reopened.version + 1);
      } finally {
        lag.release();
      }
      await page.idle();
      assert.equal(Number(count.textContent), base);
      assert.equal(count.replaced, paint + 2, 'one early and one corrective paint');
      assert.equal(status.replaced, announcements, 'the superseded increment was never announced');
      assert.equal(matterWritesOn(page, 'open').length, 1);
      assert.equal(detail.querySelector('[data-reopen]')?.getAttribute('aria-disabled'), 'false');
      assert.equal(q(page, '[data-notice-undo]').hidden, true);
      assert.equal((await matterNow(id)).state, 'done');
    });
  } finally {
    await it.atCommandLine.call('matter_set_state', { matter: id, to: 'open' });
  }
});

test('a held Reopen badge response cannot announce after sign-out or a newer route', async (t) => {
  for (const signOut of [false, true]) {
    await t.test(signOut ? 'sign-out' : 'same-session navigation', async () => {
      const own = await startBriefInstall();
      try {
        const id = own.brief.matters.registration!;
        await own.atCommandLine.call('matter_set_state', { matter: id, to: 'done' });
        await withPage(`#/matter/${id}`, { wide: true, grid: stubGrid(WORKS), on: own }, async (page) => {
          await page.until(() => q(page, '[data-panel-matter]').querySelector('[data-reopen]') !== null, 'Reopen control');
          await page.idle();
          const status = q(page, '[data-brief-motion-status]');
          const count = q(page, '[data-nav-count="brief"]');
          const before = Number(count.textContent);
          const ending = page.hold('brief_list');
          try {
            await q(page, '[data-reopen]').fire('click');
            await ending.reached;
            assert.equal(Number(count.textContent), before, 'the old badge reply is still held');
            assert.equal(status.textContent, '');
            if (signOut) {
              await q(page, 'form[data-operation="sign_out"]').fire('submit');
              await page.until(() => count.textContent === '', 'session cleared');
            } else {
              page.go('#/');
              await page.until(() => q(page, '[data-panel]').hidden, 'the newer route');
            }
          } finally {
            ending.release();
          }
          await page.idle();
          assert.equal(status.textContent, '', 'the old Reopen did not announce');
        });
      } finally {
        await own.close();
      }
    });
  }
});

// A stand-in for the grid that keeps a layout and draws a Columns menu the
// A stand-in for the grid that keeps a layout and draws a Columns menu the
// way the pinned component does, so a test changes the layout through the
// calls the real component makes, and the screen is handed what the real
// one hands it. Each part follows `public/grid/dilli-grid.browser.js`:
// - `clean`, `defaultLayout`, `complete` and `localLayout`: its layout lists
//   every column, the ones the first view leaves out hidden unless required,
//   and a kept layout is completed with the columns it does not list;
// - `markDirty`, `paintControls` and `saveLocal`: after every change it draws
//   its controls again when what they show changed, and then hands
//   `savedLayout.save` its whole layout, or null when the layout is its
//   first one;
// - `ordered` and `columnDefs`: it draws a column pinned left first and one
//   pinned right last, on a phone too;
// - `fieldsMenu`, `setCol` and `shift`: a row for each column, marked with its
//   key, with a box to show it, two buttons to move it, a list to pin it and
//   a field for its width, and Restore standard layout under them.
// `told` is called after the controls are drawn again, as a browser tells a
// MutationObserver: after the change that drew them has finished.
type Held = { key: string; width?: number; hidden?: boolean; pin?: string };
type HeldLayout = { columns: Held[]; sort: unknown[]; group: string; filters: unknown[] };
type ComponentModel = {
  layout(): HeldLayout;
  // What the tables draw: each column shown, in the order drawn, with its width.
  drawn(): [string, number][];
  setCol(key: string, change: Partial<Held>): void;
  shift(key: string, by: number): void;
  // A column's header pressed to sort by it.
  sortBy(key: string, dir: string): void;
  row(key: string): PageNode | undefined;
  rows(): PageNode[];
  panel(): PageNode;
};

function componentGrid(told: () => void): ReturnType<typeof stubGrid> & { models: ComponentModel[]; options: GridOptions[]; insists: boolean } {
  const models: ComponentModel[] = [];
  const made: GridOptions[] = [];
  const grid = stubGrid(WORKS);
  // With `insists` on, each grid made pins Person right again as soon as it
  // is mounted, as no real component does: a grid that never holds the
  // layout it was made with.
  const handle = Object.assign(grid, { models, options: made, insists: false });
  const create = grid.component.create;
  grid.component.create = (document, given) => {
    const one = create(document, given);
    made.push(given);
    const options = given as GridOptions & { defaultView: { columns: Held[]; sort?: unknown[]; group?: string } };
    const ownWidth = (key: string): number => options.columns.find((one) => one.key === key)!.width ?? 150;
    const required = options.columns.filter((column) => column.required === true).map((column) => column.key);
    const known = (key: string): boolean => options.columns.some((column) => column.key === key);
    const clean = (column: Held): Held => ({ key: column.key, ...(column.width ? { width: column.width } : {}), ...(column.hidden ? { hidden: true } : {}), ...(column.pin ? { pin: column.pin } : {}) });
    const defaultLayout = (): HeldLayout => {
      const listed = options.defaultView.columns.filter((column) => known(column.key));
      const rest = options.columns.filter((column) => !listed.some((one) => one.key === column.key)).map((column) => ({ key: column.key, hidden: !required.includes(column.key) }));
      return { columns: [...listed, ...rest].map(clean), sort: options.defaultView.sort ?? [], group: options.defaultView.group ?? '', filters: [] };
    };
    const complete = (view: HeldLayout): HeldLayout => {
      const seen = new Set<string>();
      const columns = view.columns.filter((column) => known(column.key) && !seen.has(column.key) && seen.add(column.key) !== undefined).map(clean);
      return { columns: [...columns, ...defaultLayout().columns.filter((column) => !seen.has(column.key))], sort: view.sort ?? [], group: typeof view.group === 'string' ? view.group : '', filters: [] };
    };
    const stored = options.savedLayout.load() as HeldLayout | null;
    let layout = stored === null || !Array.isArray(stored.columns) ? defaultLayout() : complete(stored);
    const ordered = (): Held[] => [...layout.columns.filter((column) => column.pin === 'left'), ...layout.columns.filter((column) => column.pin !== 'left' && column.pin !== 'right'), ...layout.columns.filter((column) => column.pin === 'right')];
    const dirty = (): boolean => JSON.stringify(layout) !== JSON.stringify(defaultLayout());
    const bar = (): PageNode => (options.root ?? document).querySelector('[data-grid-toolbar]')!;
    let painted = '';
    const make = (tag: string, attributes: Record<string, string>, text = ''): PageNode => {
      const node = document.createElement(tag);
      for (const [name, value] of Object.entries(attributes)) {
        node.setAttribute(name, value);
      }
      node.textContent = text;
      return node;
    };
    const paint = (): void => {
      const shape = JSON.stringify([layout, dirty()]);
      if (painted === shape && bar().querySelector('[data-grid-columns]') !== null) {
        return;
      }
      painted = shape;
      bar().querySelector('[data-grid-columns]')?.remove();
      const menu = make('details', { class: 'tracker-columns dg-menu', 'data-grid-columns': '' });
      const panel = make('div', { class: 'tracker-columns-menu dg-menu-panel' });
      const list = ordered();
      for (const [at, column] of list.entries()) {
        const row = make('div', { class: 'dg-col-row', 'data-grid-col': column.key });
        const title = options.columns.find((one) => one.key === column.key)?.title ?? column.key;
        const show = Object.assign(make('input', { type: 'checkbox', 'aria-label': `Show ${title}` }), { checked: column.hidden !== true, disabled: required.includes(column.key) });
        show.addEventListener('change', () => setCol(column.key, { hidden: !(show as PageNode & { checked: boolean }).checked }));
        const left = Object.assign(make('button', { class: 'dg-mini', type: 'button' }, '◀'), { disabled: at === 0 });
        const right = Object.assign(make('button', { class: 'dg-mini', type: 'button' }, '▶'), { disabled: at === list.length - 1 });
        left.addEventListener('click', () => shift(column.key, -1));
        right.addEventListener('click', () => shift(column.key, 1));
        const pin = make('select', {});
        pin.value = column.pin ?? '';
        pin.addEventListener('change', () => setCol(column.key, { pin: pin.value || undefined }));
        const width = make('input', { type: 'number' });
        width.value = String(column.width ?? ownWidth(column.key));
        width.addEventListener('change', () => setCol(column.key, { width: Math.round(Number(width.value)) }));
        row.append(show, make('span', { class: 'dg-col-name' }, title), left, right, pin, width);
        panel.append(row);
      }
      const restore = make('button', { class: 'tracker-clear', type: 'button' }, 'Restore standard layout');
      restore.addEventListener('click', () => {
        layout = defaultLayout();
        markDirty();
      });
      panel.append(restore);
      menu.append(make('summary', {}, 'Columns'), panel);
      bar().append(menu);
      queueMicrotask(told);
    };
    const markDirty = (): void => {
      paint();
      options.savedLayout.save(dirty() ? JSON.parse(JSON.stringify(layout)) : null);
    };
    const setCol = (key: string, change: Partial<Held>): void => {
      layout = { ...layout, columns: layout.columns.map((column) => (column.key === key ? clean({ ...column, ...change }) : column)) };
      markDirty();
    };
    const shift = (key: string, by: number): void => {
      const list = ordered();
      const from = list.findIndex((column) => column.key === key);
      const to = from + by;
      if (to < 0 || to >= list.length) {
        return;
      }
      const moved = list[from]!;
      list[from] = list[to]!;
      list[to] = (list[from]!.pin ?? '') !== (moved.pin ?? '') ? clean({ ...moved, pin: list[from]!.pin }) : moved;
      layout = { ...layout, columns: list };
      markDirty();
    };
    const model: ComponentModel = {
      layout: () => layout,
      drawn: () => ordered().filter((column) => column.hidden !== true).map((column) => [column.key, Math.max(80, column.width || ownWidth(column.key))]),
      setCol,
      shift,
      sortBy: (key, dir) => {
        layout = { ...layout, sort: [{ key, dir }] };
        markDirty();
      },
      row: (key) => bar().querySelector(`[data-grid-col="${key}"]`) ?? undefined,
      rows: () => bar().querySelectorAll('[data-grid-col]'),
      panel: () => bar().querySelector('.dg-menu-panel')!,
    };
    return {
      ...one,
      mount: () => {
        const answer = one.mount();
        paint();
        models.push(model);
        if (handle.insists) {
          queueMicrotask(() => setCol('person', { hidden: false, pin: 'right' }));
        }
        return answer;
      },
    };
  };
  return handle;
}

// A phone's page with that grid, 341 px of room, as a phone 375 px wide has,
// and the two things a browser tells the screen of: each time the controls
// are drawn again, and each box ticked or unticked, before the component
// hears of it. `kept` is what the device keeps for a narrow screen.
type PhoneGrid = {
  page: StandInPage;
  grid: ReturnType<typeof componentGrid>;
  model(): ComponentModel;
  line(): string;
  kept(): HeldLayout | null;
  // The person ticks or unticks a column's box in the Columns menu. `press`
  // is the tap alone, as the browser hands it on: to the screen first, then to
  // the component. `tick` then waits for the page to be quiet. With `tap`
  // false the box changes with no tap and no key before it, as a screen
  // reader or a voice control changes it.
  press(key: string, chosen: boolean, tap?: boolean): Promise<void>;
  tick(key: string, chosen: boolean, tap?: boolean): Promise<void>;
  // Waits until the grid has been made `times` more than at the start, and drawn.
  made(times: number, what: string): Promise<void>;
};

async function withPhoneGrid(local: ReturnType<typeof recordingStorage>, body: (phone: PhoneGrid) => Promise<void>, room = 341, on?: OnPage): Promise<void> {
  let controlsDrawn: () => void = () => {};
  const watcher = class {
    constructor(heard: () => void) {
      controlsDrawn = heard;
    }
    observe(): void {}
  };
  const grid = componentGrid(() => controlsDrawn());
  await withPage('#/', { wide: false, grid, ...(on === undefined ? {} : { on }), window: { localStorage: local.storage, MutationObserver: watcher } }, async (page) => {
    (q(page, '[data-kinds]') as PageNode & { clientWidth?: number }).clientWidth = room;
    await page.until(() => stubTitles(page).length > 0, 'the rows drawn');
    await page.idle();
    const start = grid.made.created;
    const model = (): ComponentModel => grid.models.at(-1)!;
    const press = async (key: string, chosen: boolean, tap = true): Promise<void> => {
      const box = model().row(key)!.querySelector('input[type="checkbox"]') as PageNode & { checked: boolean };
      if (tap) {
        await page.document.fire('pointerdown');
      }
      box.checked = chosen;
      await page.document.fire('click', { target: box });
      await page.document.fire('change', { target: box });
      await q(page, '[data-grid-toolbar]').fire('change', { target: box });
      await box.fire('change');
    };
    await body({
      page,
      grid,
      model,
      line: () => q(page, '[data-filter-count]').textContent,
      kept: () => (local.kept.has('diligent-brief-layout-narrow') ? (JSON.parse(local.kept.get('diligent-brief-layout-narrow')!) as HeldLayout) : null),
      press,
      tick: async (key, chosen, tap) => {
        await press(key, chosen, tap);
        await page.idle();
      },
      made: async (times, what) => {
        await page.until(() => grid.made.created === start + times && stubTitles(page).length > 0, what);
        await page.idle();
      },
    });
  });
}

const chosenIn = (layout: HeldLayout | null): string[] => (layout?.columns ?? []).filter((column) => column.hidden !== true).map((column) => column.key);
function withLegacyPhoneGrid(local: ReturnType<typeof recordingStorage>, body: (phone: PhoneGrid) => Promise<void>): Promise<void> {
  local.kept.set('diligent-brief-layout-narrow', JSON.stringify({ columns: [{ key: 'matter' }], sort: [], group: '' }));
  return withPhoneGrid(local, body);
}

const boxOf = (model: ComponentModel, key: string): PageNode & { checked?: boolean; disabled?: boolean } => model.row(key)!.querySelector('input[type="checkbox"]')!;

for (const variant of ['desktop redraw', 'phone refit', 'removed row', 'deliberate move', 'deliberate scroll'] as const) {
  test(`a surviving row Done keeps its own keyboard focus after a held Done: ${variant}`, async () => {
    const own = await startBriefInstall();
    const narrow = variant === 'phone refit' || variant === 'deliberate scroll';
    const id = own.brief.matters.lumber!;
    const nextId = own.brief.matters.water!;
    let fit = () => {};
    const observer = class {
      readonly changed: () => void;
      constructor(changed: () => void) { this.changed = changed; }
      observe(target: PageNode) {
        if (target.hasAttribute('data-kinds')) fit = this.changed;
      }
    };
    try {
      const grid = stubGrid(WORKS);
      await withPage('#/', { wide: !narrow, grid, on: own, window: { ResizeObserver: observer, innerWidth: narrow ? 500 : 1440 } }, async (page) => {
        const kinds = q(page, '[data-kinds]') as PageNode & { clientWidth: number };
        const selector = (matter: string) => `[data-done-for="${matter}"]`;
        const body = q(page, 'body');
        const waiting = q(page, '[data-nav="waiting"]');
        const focus = async (target: PageNode) => {
          target.focus();
          await page.document.fire('focusin', { target });
        };
        kinds.clientWidth = narrow ? 468 : 1200;
        await page.idle();
        const held = page.hold('matter_set_state', 6000, (input) => input.matter === id);
        const original = q(page, selector(nextId));
        try {
          await focus(q(page, selector(id)));
          await q(page, selector(id)).fire('click');
          await held.reached;
          await focus(original);
          if (variant === 'deliberate move') await focus(waiting);
          if (variant === 'removed row') await own.atCommandLine.call('matter_set_state', { matter: nextId, to: 'done' });
          if (narrow) {
            if (variant === 'deliberate scroll') await page.document.fire('wheel');
            body.focus();
            const oldGrid = grid.made.created;
            kinds.clientWidth = 315;
            Object.assign((globalThis as typeof globalThis & { window: object }).window, { innerWidth: 360 });
            fit();
            await page.until(() => grid.made.created > oldGrid && kinds.querySelector(selector(nextId)) !== null &&
              kinds.querySelector(selector(nextId)) !== original, 'the app remount replaced the focused control');
          }
        } finally {
          held.release();
        }
        await page.idle();
        assert.equal(matterWritesOn(page, 'done').length, 1);
        const active = page.document.activeElement;
        if (variant === 'deliberate move') assert.equal(active, waiting);
        else if (variant === 'deliberate scroll' || variant === 'removed row') {
          assert.ok(!active || active === body, 'the former control cannot reclaim focus');
          if (variant === 'removed row') assert.equal(kinds.querySelector(selector(nextId)), null);
        } else {
          const current = q(page, selector(nextId));
          assert.notEqual(current, original);
          assert.ok(active === current, 'focus stays on the replacement button for the same matter');
          assert.equal(current.getAttribute('data-tracker-control'), 'matter-done');
          assert.equal(current.getAttribute('data-tracker-control-qid'), nextId);
          assert.equal(current.getAttribute('data-done-version'), original.getAttribute('data-done-version'));
        }
      });
    } finally {
      await own.close();
    }
  });
}

const doneRefitCases = [
  ...(['before replacement', 'after replacement'] as const).flatMap((order) =>
    (['same intent', 'focus moved', 'deliberate scroll'] as const).map((choice) => [order, choice, 'confirmed'] as const)),
  ...(['same intent', 'focus moved', 'deliberate scroll', 'navigated', 'pointer'] as const).map((choice) =>
    ['after replacement', choice, 'lost'] as const),
];
for (const [order, choice, result] of doneRefitCases) {
  test(result === 'lost' ? `a lost row Done after a phone refit leaves Retry available: ${choice}` :
    `a pending row Done follows its phone refit: ${order}, ${choice}`, async () => {
    const own = await startBriefInstall();
    try {
      const id = own.brief.matters.lumber!;
      let fit = () => {};
      const observer = class {
        readonly changed: () => void;
        constructor(changed: () => void) { this.changed = changed; }
        observe(target: PageNode) {
          if (target.hasAttribute('data-kinds')) fit = this.changed;
        }
      };
      let finishMount: (() => void) | undefined;
      let holdMount = false;
      const grid = stubGrid({ ...WORKS, mount: () => holdMount
        ? new Promise<boolean>((resolve) => { finishMount = () => resolve(true); })
        : WORKS.mount() });
      await withPage('#/', { wide: false, grid, on: own, window: { ResizeObserver: observer, innerWidth: 390 } }, async (page) => {
        const kinds = q(page, '[data-kinds]') as PageNode & { clientWidth: number };
        kinds.clientWidth = 345;
        const selector = `[data-done-for="${id}"]`;
        await page.until(() => kinds.querySelector(selector) !== null, 'initiating Done');
        await page.idle();
        const made = grid.made.created;
        const done = kinds.querySelector(selector)!;
        const rows = kinds.querySelectorAll('.stub-row .row-title');
        const index = rows.indexOf(done.closest('.stub-row')!.querySelector('.row-title')!);
        const next = rows[index + 1]!.getAttribute('href');
        const body = q(page, 'body') as PageNode & { scrollTop: number };
        const waiting = q(page, '[data-nav="waiting"]');
        const briefCount = q(page, '[data-nav-count="brief"]');
        const waitingCount = q(page, '[data-nav-count="waiting"]');
        const [briefBefore, waitingBefore] = [Number(briefCount.textContent), waitingCount.textContent];
        const isDone = (input: Record<string, unknown>) => input.matter === id && input.to === 'done';
        if (result === 'lost') page.rewrite('matter_set_state', unavailableMatterReply, { unsent: true, times: 2, when: isDone });
        const hold = page.hold('matter_set_state', 6000, isDone);
        try {
          done.focus();
          await page.document.fire('focusin', { target: done });
          if (choice !== 'pointer') await done.fire('keydown', { key: 'Enter' });
          await done.fire('click', { detail: choice === 'pointer' ? 1 : 0 });
          if (choice !== 'pointer') await done.fire('keyup', { key: 'Enter' });
          await hold.reached;
          kinds.clientWidth = 315;
          Object.assign((globalThis as typeof globalThis & { window: object }).window, { innerWidth: 360 });
          if (order === 'before replacement') {
            assert.equal(kinds.querySelector(selector), done);
            assert.equal(page.document.activeElement, done);
            // The confirming draw can queue a fit that is still mounting
            // when the state refresh answers.
            holdMount = true;
            hold.release();
            await page.until(() => finishMount !== undefined, 'the confirming draw started the replacement');
            // In a browser, removal leaves focus on BODY.
            if (!page.document.activeElement || page.document.activeElement === done) body.focus();
          } else {
            body.focus();
            fit();
            await page.until(() => grid.made.created > made && kinds.querySelector(selector) !== null && kinds.querySelector(selector) !== done, 'the real app remount seam replaced the row');
            assert.equal(kinds.querySelector(selector)!.getAttribute('data-done-saving'), 'yes');
          }
          if (choice === 'focus moved') {
            waiting.focus();
            await page.document.fire('focusin', { target: waiting });
          } else if (choice === 'deliberate scroll') {
            await page.document.fire('wheel');
            body.scrollTop = 23;
          } else if (choice === 'navigated') {
            page.go('#/?show=waiting');
            await page.until(() => kinds.querySelector(selector) === null, 'the Waiting route replaced the Brief rows');
          }
        } finally {
          holdMount = false;
          finishMount?.();
          hold.release();
        }
        await page.idle();
        if (result === 'lost') {
          const attempts = matterWritesOn(page, 'done');
          assert.equal(attempts.length, 2, 'continuing focus sends no extra request');
          assert.equal(attempts[0]!.matter, id);
          assert.deepEqual(attempts[1], attempts[0], 'the automatic replay used the original request');
          const retry = q(page, `[data-recovery-request="${attempts[0]!.request_id}"] button`);
          assert.equal(retry.textContent, 'Retry Done');
          assert.equal(retry.closest('[hidden]'), null);
          assert.equal(retry.getAttribute('aria-disabled'), 'false');
          const active = page.document.activeElement;
          if (choice === 'same intent') {
            assert.ok(active === retry, `lost Done should focus its exact Retry, found ${active?.tag ?? 'no focus'}`);
          } else if (choice === 'focus moved') {
            assert.ok(active === waiting, 'the new focus stays in place');
          } else {
            assert.ok(active !== retry, `${choice} leaves the Retry in the notice without moving focus`);
          }
          if (choice === 'deliberate scroll') assert.equal(body.scrollTop, 23);
          assert.equal(Number(briefCount.textContent), briefBefore);
          assert.equal(waitingCount.textContent, waitingBefore);
          return;
        }
        assert.equal(kinds.querySelector(selector), null);
        assert.equal(matterWritesOn(page, 'done').length, 1);
        const actual = (await own.atCommandLine.call('matter_get', { matter: id })).matter as Matter;
        assert.equal(actual.state, 'done');
        assert.equal(actual.version, 2);
        assert.equal(Number(briefCount.textContent), briefBefore - 1);
        assert.equal(waitingCount.textContent, waitingBefore);
        const active = page.document.activeElement;
        if (choice === 'same intent') {
          assert.equal(active?.getAttribute('href'), next, 'the confirming write resumes on the closest surviving row');
        } else if (choice === 'focus moved') {
          assert.equal(active, waiting);
        } else {
          assert.ok(!active || active === body, 'scrolling does not move focus to a control');
          assert.equal(body.scrollTop, 23);
        }
      });
    } finally {
      await own.close();
    }
  });
}

test('a Brief refit restores the focused Source after the component drops focus first', async () => {
  const own = await startBriefInstall();
  try {
    await loadBriefSources(own.install, own.onScreen, 'a1b2');
    let fit = () => {};
    const observer = class {
      readonly changed: () => void;
      constructor(changed: () => void) { this.changed = changed; }
      observe(target: PageNode) {
        if (target.hasAttribute('data-kinds')) fit = this.changed;
      }
    };
    const grid = stubGrid(WORKS);
    await withPage('#/', { wide: false, grid, on: own, window: { ResizeObserver: observer } }, async (page) => {
      const kinds = q(page, '[data-kinds]') as PageNode & { clientWidth: number };
      kinds.clientWidth = 310;
      await page.until(() => page.document.querySelector('.stub-row .row-source') !== null, 'a compact Source');
      await page.idle();
      const selected = q(page, '.stub-row .row-source');
      const matter = selected.getAttribute('data-tracker-control-qid');
      const body = q(page, 'body') as PageNode & { scrollTop: number };
      body.scrollTop = 24;
      selected.focus();
      await page.document.fire('focusin', { target: selected });
      // The real component can empty its rows before the app observes the room.
      body.focus();
      body.scrollTop = 0;
      kinds.clientWidth = 315;
      fit();
      await page.idle();
      const restored = page.document.activeElement;
      assert.notEqual(restored, selected);
      assert.equal(restored?.getAttribute('data-tracker-control'), 'matter-source');
      assert.equal(restored?.getAttribute('data-tracker-control-qid'), matter);
      assert.equal(body.scrollTop, 24);

      // Clearing the next table can clamp scroll during a second fit at the
      // same viewport width. The original Source is still the focus intent.
      body.scrollTop = 0;
      await page.document.fire('focusin', { target: restored });
      body.focus();
      kinds.clientWidth = 313;
      fit();
      await page.idle();
      assert.equal(page.document.activeElement?.getAttribute('data-tracker-control-qid'), matter);
      assert.equal(body.scrollTop, 24, 'successive fits keep the original scroll');

      await page.document.fire('wheel');
      body.scrollTop = 36;
      await page.document.fire('scroll', { target: body });
      body.focus();
      body.scrollTop = 0;
      kinds.clientWidth = 314;
      fit();
      await page.idle();
      assert.equal(page.document.activeElement?.getAttribute('data-tracker-control-qid'), matter);
      assert.equal(body.scrollTop, 36, 'a deliberate scroll takes precedence');
      const filter = q(page, '[data-filter]');
      filter.focus();
      await page.document.fire('focusin', { target: filter });
      kinds.clientWidth = 312;
      fit();
      await page.idle();
      assert.equal(page.document.activeElement, filter);
      assert.equal(body.scrollTop, 36);

      const next = q(page, '.stub-row .row-source');
      next.focus();
      await page.document.fire('focusin', { target: next });
      body.focus();
      const savedFilter = filter as PageNode & { value: string };
      savedFilter.value = 'no matching matter';
      await savedFilter.fire('input');
      await page.idle();
      assert.equal(page.document.activeElement, filter, 'a missing Source falls back to the visible filter');
    });
  } finally {
    await own.close();
  }
});

test('viewport refits reveal a formerly visible Source by the smallest scroll', async () => {
  const own = await startBriefInstall();
  try {
    await loadBriefSources(own.install, own.onScreen, 'a1b2');
    const frames: ((time: number) => void)[] = [];
    const requestAnimationFrame = (callback: (time: number) => void) => frames.push(callback);
    await withPage('#/', { wide: false, grid: stubGrid(WORKS), on: own, window: { requestAnimationFrame } }, async (page) => {
      Object.assign(q(page, '[data-kinds]'), { clientWidth: 310 });
      await page.until(() => page.document.querySelector('.stub-row .row-source') !== null, 'the compact Source');
      await page.idle();
      const source = q(page, '.stub-row .row-source');
      const filter = q(page, '[data-filter]');
      const body = q(page, 'body') as PageNode & { scrollTop: number; clientHeight: number };
      const header = q(page, 'header.bar');
      const footer = q(page, '[data-status-bar]');
      const retry = q(page, '[data-matter-recovery]');
      let height = 800;
      let contentTop = 946;
      let scrollTop = 235;
      let max = 400;
      let retryLeft = 100;
      const rect = (top: number, height: number) => ({ top, bottom: top + height, left: 0, right: 44, width: 44, height });
      Object.defineProperty(body, 'scrollTop', {
        get: () => scrollTop,
        set: (value: number) => { scrollTop = Math.min(max, Math.max(0, value)); },
      });
      Object.assign(source, { getBoundingClientRect: () => rect(contentTop - scrollTop, 44) });
      Object.assign(header, { getBoundingClientRect: () => rect(0, 53) });
      Object.assign(footer, { getBoundingClientRect: () => rect(height - 45, 45) });
      Object.assign(retry, { getBoundingClientRect: () => ({ ...rect(664, 95), left: retryLeft, right: retryLeft + 200 }) });
      function viewport(width: number, nextHeight: number) {
        height = nextHeight;
        Object.assign((globalThis as typeof globalThis & { window: object }).window, { innerWidth: width, innerHeight: height });
        Object.assign(q(page, 'html'), { clientWidth: width });
        body.clientHeight = height - 45;
      }
      async function focus(node: PageNode) {
        node.focus();
        await page.document.fire('focusin', { target: node });
      }
      async function finishResize() {
        while (frames.length) {
          for (const callback of frames.splice(0)) callback(0);
          await page.idle();
        }
      }
      async function resize(width: number, nextHeight: number, top: number) {
        viewport(width, nextHeight);
        contentTop = top;
        await page.windowEvent('resize', {});
        await finishResize();
        assert.equal(page.document.activeElement, source);
      }
      viewport(500, 800);
      await focus(source);
      await resize(360, 800, 959);
      assert.equal(scrollTop, 248, 'the bottom edge clears the status bar');
      await resize(500, 800, 946);
      assert.equal(scrollTop, 248, 'the exact scroll survives when the whole link fits');

      contentTop = 249;
      body.scrollTop = 196;
      await page.document.fire('scroll', { target: body });
      await resize(360, 800, 238);
      assert.equal(scrollTop, 185, 'the top edge clears the header');

      await resize(360, 900, 946);
      await page.document.fire('wheel');
      contentTop = 946;
      body.scrollTop = 216;
      await page.document.fire('scroll', { target: body });
      max = 230;
      await resize(360, 740, 959);
      assert.equal(scrollTop, 230, 'the scroll stops at the available end');

      max = 400;
      retry.hidden = false;
      await resize(500, 900, 946);
      await resize(360, 820, 959);
      assert.equal(scrollTop, 230, 'a notice beside the link does not constrain it');
      retryLeft = 0;
      await resize(359, 820, 959);
      assert.equal(scrollTop, 339, 'the link clears the overlapping Retry with the footer already clear');
      retry.hidden = true;

      await page.document.fire('wheel');
      body.scrollTop = 100;
      await page.document.fire('scroll', { target: body });
      await resize(500, 800, 946);
      assert.equal(scrollTop, 100, 'a deliberately offscreen link stays put');

      body.scrollTop = 235;
      await page.document.fire('scroll', { target: body });
      viewport(360, 800);
      contentTop = 959;
      await page.windowEvent('resize', {});
      await page.document.fire('wheel');
      body.scrollTop = 190;
      await page.document.fire('scroll', { target: body });
      await finishResize();
      assert.equal(scrollTop, 190, 'a wheel before the last fit takes precedence');
      await focus(filter);
      await page.windowEvent('resize', {});
      await finishResize();
      assert.equal(page.document.activeElement, filter);
      assert.equal(scrollTop, 190);
    });
  } finally {
    await own.close();
  }
});

test('a Done confirmation reveals only the Source it actually covers', async () => {
  const own = await startBriefInstall();
  try {
    await loadBriefSources(own.install, own.onScreen, 'a1b2');
    const id = own.brief.matters.registration!;
    const title = 'Renew the trailer registration';
    for (const [position, expectedScroll] of [['covered', 62], ['clear', 24], ['outside', 24]] as const) {
      let shown: StandInPage | null = null;
      const grid = stubGrid({ ...WORKS, render: () => {
        // The actual grid restores the focused link after replacing the rows.
        if (shown && !stubTitles(shown).includes(title) && position !== 'outside') {
          const body = q(shown, 'body') as PageNode & { scrollTop: number };
          const link = q(shown, '.stub-row .row-source');
          Object.assign(link, { getBoundingClientRect: () => {
            const top = (position === 'covered' ? 732.5 : 680) - body.scrollTop;
            return { left: 200, right: 244, top, bottom: top + 44 };
          } });
          link.focus();
        }
        return Promise.resolve(true);
      } });
      const original = (await own.atCommandLine.call('matter_get', { matter: id })).matter as Matter;
      try {
        await withPage('#/', { wide: false, grid, on: own }, async (page) => {
          shown = page;
          (q(page, '[data-kinds]') as PageNode & { clientWidth: number }).clientWidth = 310;
          const body = q(page, 'body') as PageNode & { scrollTop: number; clientHeight: number };
          body.scrollTop = 24;
          body.clientHeight = 805;
          Object.assign(page.document, { scrollingElement: body });
          const bounds = () => ({ left: 16, right: 374, top: 715, bottom: 789 });
          const notice = q(page, '[data-notice]');
          Object.assign(notice, { getBoundingClientRect: bounds });
          Object.assign(q(page, '.notice-stack'), { getBoundingClientRect: bounds });
          await page.until(() => stubTitles(page).includes(title) && page.document.querySelector('.stub-row .row-source') !== null, 'rows with Source');
          await page.idle();
          const filter = q(page, '[data-filter]');
          (position === 'outside' ? filter : q(page, '.stub-row .row-source')).focus();
          await doneOf(page, title).fire('click');
          await page.until(() => !stubTitles(page).includes(title) && !notice.hidden, 'the sibling Done redraw');
          await page.idle();
          assert.equal(page.document.activeElement, position === 'outside' ? filter : q(page, '.stub-row .row-source'));
          assert.equal(body.scrollTop, expectedScroll, position);
          assert.equal(matterWritesOn(page, 'done').length, 1);
          const saved = (await own.atCommandLine.call('matter_get', { matter: id })).matter as Matter;
          assert.equal(saved.version, original.version + 1);
        });
      } finally {
        await own.atCommandLine.call('matter_set_state', { matter: id, to: 'open' });
      }
    }
  } finally {
    await own.close();
  }
});

test('Source moves into the two-line row only when its chosen column does not fit', async () => {
  const own = await startBriefInstall();
  try {
    await loadBriefSources(own.install, own.onScreen, 'a1b2');
    const local = recordingStorage();
    const check = (phone: PhoneGrid, placement: 'matter' | 'from' | null): void => {
      const row = phone.grid.made.rows.do!.find((one) => one.values.matter === 'Check the site update')!;
      assert.equal(row.values.from, 'Call', 'grouping still uses the source kind');
      const sources = (cell: string): PageNode[] => phone.model().drawn().some(([key]) => cell === key)
        ? row.nodes[cell]![0]!.querySelectorAll('.row-source') : [];
      assert.deepEqual([sources('matter').length, sources('from').length], [Number(placement === 'matter'), Number(placement === 'from')]);
      if (placement !== null) {
        const link = sources(placement)[0]!;
        const title = row.nodes.matter[0]!.querySelector('.row-title')!;
        assert.equal(link.getAttribute('href'), `#/matter/${row.id}?at=messages`);
        assert.equal(link.getAttribute('aria-label'), 'Source for Check the site update: Voicemail, Fixture dispatch');
        assert.deepEqual([link.getAttribute('data-tracker-control'), link.getAttribute('data-tracker-control-qid')], ['matter-source', row.id]);
        assert.deepEqual([title.getAttribute('data-tracker-control'), title.getAttribute('data-tracker-control-qid')], ['matter-title', row.id]);
        assert.ok(link.querySelector('.source-glyph-voicemail'), 'the Brief shows a voicemail call as voicemail');
      }
      assert.equal(row.nodes.done[0]!.querySelector('button')!.getAttribute('aria-label'), 'Done: Check the site update');
    };

    await withPhoneGrid(local, async (phone) => {
      check(phone, 'matter');
      assert.equal(phone.line(), 'Source is in Matter at this width');
      assert.equal(phone.kept(), null, 'automatic fitting leaves the default choice alone');
      await phone.tick('from', false);
      check(phone, null);
      assert.equal(phone.line(), '');
    }, 317, own);
    await withPhoneGrid(local, async (phone) => {
      check(phone, null);
      await phone.tick('from', true);
      check(phone, 'from');
      assert.equal(phone.line(), '');
    }, 318, own);
  } finally {
    await own.close();
  }
});

test("on a phone the Columns menu changes which columns are chosen and their order, and nothing else: it has no row for Done, no list of pins and no width field, and one line saying the screen sets them; a pin or a width the component is told of all the same is not left on the grid and not kept, and Done stays last", async () => {
  const local = recordingStorage();
  await withLegacyPhoneGrid(local, async (phone) => {
    // The menu as a phone has it.
    const keys = (): string[] => phone.model().rows().map((row) => row.getAttribute('data-grid-col')!);
    assert.deepEqual(keys(), ['matter', 'person', 'wait', 'lane', 'timing', 'owes', 'next', 'from'], 'a row for every column but Done');
    for (const row of phone.model().rows()) {
      assert.deepEqual([row.querySelector('select'), row.querySelector('input[type="number"]')], [null, null], `${row.getAttribute('data-grid-col')}: no list of pins and no width field`);
      assert.ok(row.querySelector('input[type="checkbox"]') !== null && row.querySelectorAll('.dg-mini').length === 2, 'its box and its two move buttons are there');
    }
    assert.equal(boxOf(phone.model(), 'matter').disabled, true, 'the matter cannot be un-chosen');
    assert.equal((phone.model().rows().at(-1)!.querySelectorAll('.dg-mini')[1] as PageNode & { disabled?: boolean }).disabled, true, 'the last row cannot be moved right, past Done');
    const note = phone.model().panel().children[0] as PageNode;
    assert.deepEqual([note.getAttribute('data-phone-note'), note.textContent], ['', 'On a phone the screen sets the widths and pins.']);
    assert.equal(phone.model().panel().querySelectorAll('[data-phone-note]').length, 1, 'said once');
    assert.deepEqual(phone.model().drawn(), [['matter', 235], ['done', 104]]);

    // Person is chosen. The component draws it at once beside the matter at
    // the width the matter had, which leaves the row too wide. The grid is
    // asked for again in the same turn,
    // on no timer, so that drawing is taken down before a browser shows it;
    // and it is made with Done last.
    const asked = phone.grid.made.created;
    await phone.press('person', true);
    for (let turn = 0; turn < 50; turn += 1) {
      await Promise.resolve();
    }
    assert.equal(phone.grid.made.created, asked + 1, 'made again in the same turn');
    await phone.made(1, 'the grid made again with Person before Done');
    assert.deepEqual(phone.model().drawn(), [['matter', 147], ['person', 88], ['done', 104]], '339 px, in 341 px of room');
    // The grid is now made with Done the last column of its layout, so the
    // component leaves the move right of the row before it on. It is off.
    assert.equal(phone.model().layout().columns.at(-1)!.key, 'done');
    assert.equal((phone.model().rows().at(-1)!.querySelectorAll('.dg-mini')[1] as PageNode & { disabled?: boolean }).disabled, true, 'the row before Done cannot be moved right, past it');
    assert.deepEqual(chosenIn(phone.kept()), ['matter', 'person']);

    // The component is told to pin Person right, as its list of pins tells
    // it. It draws a column pinned right last, after Done. A phone's layout
    // holds no pin: the grid is made again without it, and none is kept.
    await phone.page.document.fire('pointerdown');
    phone.model().setCol('person', { pin: 'right' });
    await phone.made(2, 'the grid made again without the pin');
    assert.deepEqual(phone.model().drawn(), [['matter', 147], ['person', 88], ['done', 104]], 'Done is last');
    assert.equal(phone.model().layout().columns.some((column) => column.pin !== undefined), false, 'no column of the grid is pinned');
    // Pinned left, the component draws Person first, before the matter, with
    // Done still last. The grid is made again in the person's order.
    await phone.page.document.fire('pointerdown');
    phone.model().setCol('person', { pin: 'left' });
    await phone.made(3, 'the grid made again without the pin left');
    assert.deepEqual(phone.model().drawn(), [['matter', 147], ['person', 88], ['done', 104]], 'the matter is first');
    assert.equal(phone.model().layout().columns.some((column) => column.pin !== undefined), false, 'no column of the grid is pinned');

    // The component is told Person is 136 px wide, as its width field tells
    // it. The screen sets the widths on a phone: Person is 88 px again, and
    // no width is kept.
    await phone.page.document.fire('pointerdown');
    phone.model().setCol('person', { width: 136 });
    await phone.made(4, 'the grid made again at its own widths');
    assert.deepEqual(phone.model().drawn(), [['matter', 147], ['person', 88], ['done', 104]]);
    // And Done told to be first, wider and pinned left.
    await phone.page.document.fire('pointerdown');
    phone.model().setCol('done', { width: 200, pin: 'left' });
    await phone.made(5, 'the grid made again with Done last at its own width');
    assert.deepEqual(phone.model().drawn(), [['matter', 147], ['person', 88], ['done', 104]]);

    // The order is the person's: Person moved left of the matter, with its
    // own button, is drawn there and kept there, and the grid is not made again.
    await phone.page.document.fire('pointerdown');
    await phone.model().row('person')!.querySelectorAll('.dg-mini')[0]!.fire('click');
    await phone.page.idle();
    assert.deepEqual(phone.model().drawn(), [['person', 88], ['matter', 147], ['done', 104]]);
    assert.equal(phone.grid.made.created, phone.grid.models.length, 'every grid made is counted');
    assert.deepEqual(chosenIn(phone.kept()), ['person', 'matter']);

    // What is kept through all of it: which columns are chosen and their
    // order. Nothing of Done, no width, no pin.
    const written = local.kept.get('diligent-brief-layout-narrow')!;
    assert.deepEqual(['done', 'width', 'pin'].filter((word) => written.includes(word)), []);
    // The menu is a phone's each time it is drawn again.
    assert.deepEqual([phone.model().row('done'), phone.model().row('person')!.querySelector('select'), phone.model().panel().querySelectorAll('[data-phone-note]').length], [undefined, null, 1]);
  });
});

// The move buttons of the Columns menu work on the component's own order of
// its layout, hidden columns counted. The menu on a phone has no row for
// Done, so Done must not be in the way there: a column moved "left" past
// Done's place would move past nothing the person can see. The layout the
// grid is given on a phone, and the first layout Restore standard layout
// puts back, name every column, with Done after them all.
test("on a phone a move in the Columns menu moves the column past the next column the menu shows, and does nothing at an end, from Restore standard layout on, before the column is chosen: Done is not in the order the move buttons work on, whatever the component is told", async () => {
  const local = recordingStorage();
  await withLegacyPhoneGrid(local, async (phone) => {
    const menu = (): string[] => phone.model().rows().map((row) => row.getAttribute('data-grid-col')!);
    const held = (): string[] => phone.model().layout().columns.map((column) => column.key);
    const keptOrder = (): string[] => (phone.kept()?.columns ?? []).map((column) => column.key);
    const arrow = (key: string, by: -1 | 1): PageNode & { disabled?: boolean } => phone.model().row(key)!.querySelectorAll('.dg-mini')[by < 0 ? 0 : 1]!;
    // A press on a move button, as a browser hands it on: one that is off takes no press.
    const move = async (key: string, by: -1 | 1): Promise<void> => {
      await phone.page.document.fire('pointerdown');
      if (arrow(key, by).disabled !== true) {
        await arrow(key, by).fire('click');
      }
      await phone.page.idle();
    };

    // A column is chosen, and then Restore standard layout.
    await phone.tick('person', true);
    await phone.made(1, 'Person shown');
    await phone.page.document.fire('pointerdown');
    await phone.model().panel().querySelector('.tracker-clear')!.fire('click');
    await phone.page.idle();
    assert.equal(phone.kept(), null, 'nothing is kept');
    const standard = ['matter', 'from', 'person', 'wait', 'lane', 'timing', 'owes', 'next'];
    assert.deepEqual(held(), [...standard, 'done'], 'the layout names every column with Done last');
    assert.deepEqual(menu(), standard);
    assert.deepEqual(phone.model().drawn(), [['matter', 151], ['from', 84], ['done', 104]]);

    // Moving unchecked Person before selected Source changes the next fit's priority.
    const made = phone.grid.made.created;
    await move('person', -1);
    const reordered = ['matter', 'person', 'from', 'wait', 'lane', 'timing', 'owes', 'next'];
    assert.deepEqual(menu(), reordered);
    assert.deepEqual(keptOrder(), reordered);
    assert.equal(phone.grid.made.created, made, 'the same columns are drawn');
    await phone.tick('person', true);
    await phone.page.until(() => phone.grid.made.created === made + 1 && stubTitles(phone.page).length > 0, 'Person shown');
    await phone.page.idle();
    assert.deepEqual(phone.model().drawn(), [['matter', 147], ['person', 88], ['done', 104]]);
    assert.equal(phone.line(), ''); // This fixture has no Source links to relocate.
    assert.equal(boxOf(phone.model(), 'from').checked, true);

    assert.deepEqual([arrow('matter', -1).disabled, arrow('next', 1).disabled], [true, true]);
    await move('matter', -1);
    await move('next', 1);
    assert.deepEqual(menu(), reordered);
    assert.equal(held().at(-1), 'done');
    await move('next', -1);
    assert.deepEqual(menu(), [...reordered.slice(0, -2), 'next', 'owes']);
    await move('next', 1);
    assert.deepEqual(menu(), reordered);

    // A pin on Source is removed before the next move. Done stays last.
    const before = phone.grid.made.created;
    await phone.page.document.fire('pointerdown');
    phone.model().setCol('from', { pin: 'right' });
    await phone.page.until(() => phone.grid.made.created === before + 1 && stubTitles(phone.page).length > 0, 'the grid made again with Done last');
    await phone.page.idle();
    assert.deepEqual(held(), [...reordered, 'done']);
    assert.equal(phone.model().layout().columns.some((column) => column.pin !== undefined), false);
    await move('from', -1);
    assert.deepEqual(menu(), standard);
    assert.deepEqual(keptOrder(), standard);
  });
});

test('on a phone every change in the Columns menu gets its fitted grid, however many follow one another and with no tap and no key between them, as a screen reader makes them', async () => {
  const local = recordingStorage();
  await withLegacyPhoneGrid(local, async (phone) => {
    const withPerson = [['matter', 147], ['person', 88], ['done', 104]];
    const without = [['matter', 235], ['done', 104]];
    // More changes running than the grid may be made again to fit with
    // nothing done between: each is the person's own, and each is fitted.
    for (let change = 1; change <= 2 * screenScript.FIT_LIMIT + 1; change += 1) {
      const chosen = change % 2 === 1;
      await phone.tick('person', chosen, false);
      await phone.made(change, `change ${change}: the grid made again to fit`);
      assert.deepEqual(phone.model().drawn(), chosen ? withPerson : without, `change ${change}: in 341 px of room`);
      assert.deepEqual(chosenIn(phone.kept()), chosen ? ['matter', 'person'] : ['matter']);
    }
  });
});

test('on a phone a grid that never holds the layout it was made with is not made again over and over', async () => {
  const local = recordingStorage();
  await withPhoneGrid(local, async (phone) => {
    const start = phone.grid.made.created;
    phone.grid.insists = true;
    await phone.page.document.fire('pointerdown');
    phone.model().setCol('person', { hidden: false, pin: 'right' });
    await phone.page.until(() => phone.grid.made.created === start + screenScript.FIT_LIMIT, 'the grid made again up to the limit');
    await new Promise((resolve) => setTimeout(resolve, 300));
    await phone.page.idle();
    assert.equal(phone.grid.made.created, start + screenScript.FIT_LIMIT, 'and no more');
    assert.deepEqual(stubTitles(phone.page).length > 0, true, 'the rows are still drawn');
  });
});

test("on a phone a chosen column that does not fit gives way and stays chosen, with its box ticked; un-choosing it and choosing it again work at the same width; it comes back when another column is un-chosen; Restore standard layout puts the standard layout back with nothing carried over; and nothing done there changes a wide screen's layout", async () => {
  const local = recordingStorage();
  const wide = JSON.stringify({ columns: [{ key: 'matter', width: 300, pin: 'left' }, { key: 'done', width: 90, pin: 'right' }], sort: [{ key: 'wait', dir: 'desc' }], group: 'lane', filters: [] });
  local.kept.set('diligent-brief-layout-wide', wide);
  await withLegacyPhoneGrid(local, async (phone) => {
    // Person is chosen and fits. Lane is chosen too: the two do not fit
    // beside the matter in 341 px, so Lane, the last, gives way.
    await phone.tick('person', true);
    await phone.made(1, 'Person shown');
    await phone.tick('lane', true);
    await phone.made(2, 'the grid made again, with Lane given way');
    assert.deepEqual(phone.model().drawn(), [['matter', 147], ['person', 88], ['done', 104]]);
    assert.equal(phone.line(), 'Not shown at this width: Lane');
    assert.deepEqual(chosenIn(phone.kept()), ['matter', 'person', 'lane'], 'Lane is still chosen');
    assert.equal(boxOf(phone.model(), 'lane').checked, true, 'and its box is ticked, though the grid does not draw it');
    assert.equal(boxOf(phone.model(), 'wait').checked, false, 'a column not chosen is not ticked');

    // Lane is un-chosen, at the same width: it is no longer chosen, and the
    // line no longer names it. The grid drew the same columns before and
    // after, so it is not made again.
    await phone.tick('lane', false);
    assert.deepEqual(chosenIn(phone.kept()), ['matter', 'person']);
    assert.equal(phone.line(), '');
    assert.equal(boxOf(phone.model(), 'lane').checked, false);
    assert.equal(phone.grid.made.created, phone.grid.models.length);
    assert.deepEqual(phone.model().drawn(), [['matter', 147], ['person', 88], ['done', 104]]);

    // Chosen again at the same width, it gives way again and is named again.
    await phone.tick('lane', true);
    await phone.made(3, 'the grid made again, with Lane given way again');
    assert.deepEqual([chosenIn(phone.kept()), phone.line(), boxOf(phone.model(), 'lane').checked], [['matter', 'person', 'lane'], 'Not shown at this width: Lane', true]);

    // A sort made meanwhile keeps Lane chosen, and its box ticked, though the
    // component has drawn its controls again.
    await phone.page.document.fire('pointerdown');
    phone.model().sortBy('matter', 'asc');
    await phone.page.idle();
    assert.deepEqual(chosenIn(phone.kept()), ['matter', 'person', 'lane']);
    assert.equal(boxOf(phone.model(), 'lane').checked, true);

    // Person is un-chosen: now there is room for Lane, and it is shown.
    await phone.tick('person', false);
    await phone.made(4, 'the grid made again with Lane shown');
    assert.deepEqual(phone.model().drawn(), [['matter', 147], ['lane', 88], ['done', 104]]);
    assert.deepEqual([chosenIn(phone.kept()), phone.line()], [['matter', 'lane'], '']);

    // Person chosen again: it comes before Lane, so Lane gives way once more.
    await phone.tick('person', true);
    await phone.made(5, 'the grid made again, with Lane given way');
    assert.equal(phone.line(), 'Not shown at this width: Lane');

    // Restore standard layout, with Lane given way: the standard layout,
    // nothing kept or carried over, with Matter and Source checked.
    await phone.page.document.fire('pointerdown');
    await phone.model().panel().querySelector('.tracker-clear')!.fire('click');
    await phone.page.idle();
    assert.equal(phone.kept(), null, 'nothing is kept for a narrow screen');
    assert.equal(phone.line(), '');
    assert.deepEqual(phone.model().drawn(), [['matter', 151], ['from', 84], ['done', 104]]);
    assert.deepEqual(phone.model().rows().filter((row) => (row.querySelector('input[type="checkbox"]') as PageNode & { checked?: boolean }).checked === true).map((row) => row.getAttribute('data-grid-col')), ['matter', 'from']);
    // And it stays so when the Brief is drawn again.
    phone.page.go('#/?again=1');
    await phone.page.idle();
    assert.deepEqual([phone.kept(), phone.line(), phone.model().drawn()], [null, '', [['matter', 151], ['from', 84], ['done', 104]]]);
  });
  // Nothing done on the phone changed the layout kept for a wide screen.
  assert.equal(local.kept.get('diligent-brief-layout-wide'), wide);
  assert.equal(local.writes.some((write) => write.key === 'diligent-brief-layout-wide'), false, 'it was not written at all');
});

test("a layout kept on a phone before the screen set its widths, with Done and widths and a pin in it, is read as its chosen columns in their order; a view chosen there keeps the phone's own columns; and a wide screen's Columns menu is the component's own", async () => {
  const local = recordingStorage();
  local.kept.set('diligent-brief-layout-narrow', JSON.stringify({ columns: [{ key: 'matter', width: 235 }, { key: 'person', width: 136, pin: 'right' }, { key: 'done', width: 104 }], sort: [{ key: 'lane', dir: 'asc' }], group: 'owes', filters: [] }));
  await withPhoneGrid(local, async (phone) => {
    // Person at 136 px would not have fitted in 341 px. At a phone's width it does, before Done.
    assert.deepEqual(phone.model().drawn(), [['matter', 147], ['person', 88], ['done', 104]]);
    assert.equal(phone.line(), '');
    // Standard chosen from the strip of views: the phone's own columns stay,
    // and what is kept has nothing of Done, no width and no pin.
    await phone.page.document.fire('pointerdown');
    await buttonIn(q(phone.page, '[data-views]'), 'Standard').fire('click');
    await phone.made(1, 'Standard chosen, and the grid made again');
    assert.deepEqual(phone.kept(), { columns: [{ key: 'matter' }, { key: 'person' }], sort: [], group: '', filters: [] });
    assert.deepEqual(phone.model().drawn(), [['matter', 147], ['person', 88], ['done', 104]]);
  });
  // A wide screen: every row, Done's among them, each with its list of pins
  // and its width field, nothing ticked for it, and no line of a phone's.
  let controlsDrawn: () => void = () => {};
  const watcher = class {
    constructor(heard: () => void) {
      controlsDrawn = heard;
    }
    observe(): void {}
  };
  let checkRedrawFocus = false;
  let focusedBox: PageNode | null = null;
  const wideGrid = componentGrid(() => {
    if (checkRedrawFocus) {
      checkRedrawFocus = false;
      const box = wideGrid.models.at(-1)!.row('person')!.querySelector('input[type="checkbox"]')!;
      // The component moves focus to the replacement before notifying the host.
      box.focus();
      const focus = box.focus.bind(box);
      box.focus = () => {
        assert.ok(box.closest('.dg-col-toggle'), 'the label is attached before focus returns');
        focusedBox = box;
        focus();
      };
    }
    controlsDrawn();
  });
  await withPage('#/', { wide: true, grid: wideGrid, window: { MutationObserver: watcher } }, async (page) => {
    await page.until(() => stubTitles(page).length > 0, 'the rows drawn');
    await page.idle();
    const model = wideGrid.models.at(-1)!;
    assert.equal(model.rows().map((row) => row.getAttribute('data-grid-col')).includes('done'), true);
    assert.equal(model.rows().every((row) => row.querySelector('select') !== null && row.querySelector('input[type="number"]') !== null), true);
    assert.equal(model.panel().querySelector('[data-phone-note]'), null);
    assert.equal(wideGrid.options.at(-1)!.columns.some((column) => column.required === true), false);
    // A pin set there is the component's to draw, and is kept.
    model.setCol('person', { pin: 'right' });
    await page.idle();
    assert.equal(wideGrid.made.created, 1, 'the grid is not made again');
    assert.equal(model.layout().columns.find((column) => column.key === 'person')!.pin, 'right');
    checkRedrawFocus = true;
    model.setCol('person', { hidden: true });
    await page.idle();
    assert.ok(focusedBox, 'the host focuses the replacement checkbox after wrapping it');
    assert.equal(page.document.activeElement, focusedBox);
  });
});

test('a Columns toggle keeps focus on the custom field when a built-in column has the same label', async () => {
  const own = await startBriefInstall();
  try {
    const added = await own.atCommandLine.call('field_add', { name: 'Person', type: 'text' });
    assert.equal(added.result, 'added');
    const key = `f-${(added.field as FieldOnScreen).id}`;
    let controlsDrawn = () => {};
    let restoreByLabel = false;
    const grid = componentGrid(() => {
      if (restoreByLabel) {
        restoreByLabel = false;
        // The pinned component focuses the first matching accessible label.
        grid.models.at(-1)!.panel().querySelector('[aria-label="Show Person"]')!.focus();
      }
      controlsDrawn();
    });
    const watcher = class {
      constructor(heard: () => void) { controlsDrawn = heard; }
      observe(): void {}
    };
    await withPage('#/', { on: own, wide: true, grid, window: { MutationObserver: watcher } }, async (page) => {
      await page.until(() => stubTitles(page).length > 0, 'the rows drawn');
      await page.idle();
      const model = grid.models.at(-1)!;
      const bar = q(page, '[data-grid-toolbar]');
      assert.deepEqual(model.panel().querySelectorAll('[aria-label="Show Person"]').map((box) => box.closest('[data-grid-col]')!.getAttribute('data-grid-col')), ['person', key]);
      boxOf(model, key).focus();
      const personWas = boxOf(model, 'person').checked;
      const customWas = boxOf(model, key).checked;
      for (const checked of [!customWas, customWas]) {
        const old = boxOf(model, key);
        old.checked = checked;
        // The stand-in does not propagate events through ancestors.
        await bar.fire('change', { target: old });
        restoreByLabel = true;
        await old.fire('change');
        const replacement = boxOf(model, key);
        assert.notEqual(replacement, old);
        assert.equal(page.document.activeElement, replacement);
        assert.ok(replacement.closest('.dg-col-toggle'));
        assert.equal(replacement.checked, checked);
        assert.equal(boxOf(model, 'person').checked, personWas);
      }
    });
  } finally {
    await own.close();
  }
});

test("on a phone the grid is fitted to its room: made again, once, for the room read with its rows drawn, when they give the page a scrollbar and when the phone's width changes; never for a room read with no row drawn, and never over and over", async () => {
  // The room the grid has, as a browser gives it: the width inside the box of
  // the kinds, and a ResizeObserver, which tells the page each time that
  // width changes. Drawing the rows makes the page taller than the window, so
  // its scrollbar comes and takes 15 px; a grid with no row yet has none.
  const made: GridOptions[] = [];
  let inside = 356;
  let flips = false;
  let on: StandInPage | null = null;
  let kinds: (PageNode & { clientWidth?: number }) | null = null;
  let roomChanged: () => void = () => {};
  const observer = class {
    constructor(heard: () => void) {
      roomChanged = heard;
    }
    observe(): void {}
  };
  const widths = (): (number | undefined)[] => made.map((one) => one.defaultView.columns.find((column) => column.key === 'matter')!.width);
  const base = stubGrid({
    late: true,
    mount: () => Promise.resolve(true),
    render: (paint) => {
      // A grid just made has no row, and the page no scrollbar: the browser
      // tells of that room, which is not the one the rows will have.
      // The page, emptied, has gone back to its top.
      if (stubTitles(on!).length === 0) {
        kinds!.clientWidth = inside;
        (q(on!, 'body') as PageNode & { scrollTop?: number }).scrollTop = 0;
        roomChanged();
      }
      paint();
      // With `flips`, a browser whose room is never the one the grid was made for.
      const visible = made.at(-1)!.defaultView.columns.some((column) => column.key === 'from' && column.hidden !== true);
      const madeFor = widths().at(-1)! + 104 + 2 + (visible ? 84 : 0);
      kinds!.clientWidth = flips && madeFor === inside - 15 ? inside - 30 : inside - 15;
      if (flips) {
        queueMicrotask(roomChanged);
      }
      return Promise.resolve(true);
    },
    seen: (_rows, given) => void (made.at(-1) === given ? undefined : made.push(given)),
  });
  await withPage('#/', { wide: false, grid: base, window: { ResizeObserver: observer } }, async (page) => {
    on = page;
    kinds = q(page, '[data-kinds]');
    kinds.clientWidth = inside;
    await page.until(() => stubTitles(page).length > 0, 'the rows drawn');
    await page.idle();
    assert.equal(kinds.clientWidth, 341, 'the rows took the scrollbar\'s room');

    // The first draw reconciles the scrollbar even when the observer has
    // not yet reported the room with rows.
    assert.deepEqual(widths(), [356 - 104 - 84 - 2, 341 - 104 - 84 - 2], 'the room read with the rows drawn, not the wider one read while the new grid had none');
    assert.deepEqual([base.made.created, base.made.destroyed], [2, 1], 'made again once, and no more');
    assert.equal(page.document.querySelectorAll('.fallback-row').length, 0, 'the rows are in the grid, not the plain list');
    assert.equal(q(page, '[data-brief-state]').hidden, true);

    // The same room told again, and a draw of other rows, keep the grid.
    roomChanged();
    const filter = q(page, '[data-filter]');
    filter.value = 'trailer';
    await filter.fire('input');
    await page.until(() => stubTitles(page).length === 1, 'the filter drawn');
    await page.idle();
    assert.equal(base.made.created, 2, 'the same room, the same grid');

    // The Brief off the screen has no room: nothing is fitted to that.
    kinds.clientWidth = 0;
    roomChanged();
    await page.idle();
    assert.equal(base.made.created, 2);

    // A narrower phone, or the same one turned: the grid is made for its room.
    inside = 326;
    kinds.clientWidth = inside - 15;
    roomChanged();
    await page.until(() => base.made.created === 3 && stubTitles(page).length === 1, 'the grid made for the new room');
    await page.idle();
    assert.equal(widths().at(-1), 311 - 104 - 2);
    assert.equal(base.made.created, 3, 'once');
    assert.deepEqual(stubTitles(page), ['Renew the trailer registration']);

    // Width after width in one visit, each one settled and each told by the
    // window: turned, turned back, turned again, shrunk, and more. Every one
    // gets its fitted grid, because the limit counts only fits with nothing
    // from outside between them. Each time, where the page was scrolled to is
    // kept, though making the grid again takes the page back to its top.
    const body = q(page, 'body') as PageNode & { scrollTop?: number };
    const widthsOfTheVisit = [341, 326, 341, 326, 311, 356];
    for (const [nth, next] of widthsOfTheVisit.entries()) {
      inside = next;
      kinds.clientWidth = inside - 15;
      body.scrollTop = 240;
      await page.windowEvent('resize', {});
      roomChanged();
      await page.until(() => base.made.created === 4 + nth && stubTitles(page).length === 1, `the grid made for width ${nth + 1} of ${widthsOfTheVisit.length}`);
      await page.idle();
      const room = inside - 15;
      assert.equal(widths().at(-1), room - 104 - 2 - (room >= 318 ? 84 : 0), `fitted to width ${nth + 1}`);
      assert.equal(body.scrollTop, 240, 'the page is where it was scrolled to');
    }
    const settled = 3 + widthsOfTheVisit.length;
    assert.equal(base.made.created, settled, 'one grid for each width');

    // A browser whose room changed every time the grid was made would have
    // it made for ever. Counted from a draw of the person's own, here the
    // filter cleared, it is made again a few times running, and then left.
    filter.value = '';
    await filter.fire('input');
    await page.until(() => stubTitles(page).length > 1, 'every row drawn');
    await page.idle();
    assert.equal(base.made.created, settled);
    assert.equal(screenScript.FIT_LIMIT, 3);
    flips = true;
    kinds.clientWidth = inside - 30;
    roomChanged();
    await page.until(() => base.made.created === settled + screenScript.FIT_LIMIT, 'the grid made again up to the limit');
    await page.idle();
    assert.equal(base.made.created, settled + screenScript.FIT_LIMIT, 'and no more');
    assert.ok(stubTitles(page).length > 1, 'its rows are still drawn');
    flips = false;
  });
});

// A gate a test opens when it chooses.
function gate(): { shut: Promise<void>; open(): void } {
  let open!: () => void;
  const shut = new Promise<void>((resolve) => (open = resolve));
  return { shut, open };
}

// A grid whose first draw is at once, and whose later draws each wait for
// the gate `held.now` holds when the draw is asked for, before they draw and
// answer.
function heldGrid(held: { now: { shut: Promise<void> } }) {
  let calls = 0;
  return stubGrid({
    late: true,
    mount: () => Promise.resolve(true),
    render: (paint) => {
      calls += 1;
      if (calls === 1) {
        paint();
        return Promise.resolve(true);
      }
      return held.now.shut.then(() => {
        paint();
        return true;
      });
    },
  });
}

const stubTitles = (page: StandInPage): string[] => page.document.querySelectorAll('.stub-row .row-title').map((title) => title.textContent);

test('a newer set of rows replaces one still on its way: a set replaced before its turn is never drawn, and each Done on the screen acts on the matter its row shows', async () => {
  const deposit = it.brief.matters.deposit!;
  const first = gate();
  const held = { now: first };
  const grid = heldGrid(held);
  await withPage('#/', { wide: true, grid }, async (page) => {
    await page.until(() => stubTitles(page).length > 0, 'the first rows');
    const filter = q(page, '[data-filter]');
    // One draw is under way, and two more are asked for behind it.
    filter.value = 'Pellworth';
    await filter.fire('input');
    await page.until(() => grid.made.rendered === 2, 'the second draw under way');
    filter.value = 'Water';
    await filter.fire('input');
    filter.value = 'Deposit';
    await filter.fire('input');
    first.open();
    await page.idle();
    assert.deepEqual(
      grid.made.drawn.slice(1).map((titles) => titles.join()),
      ['Pellworth Lumber invoice 2093', 'Deposit for the Halvik porch'],
      'the rows for "Water" were replaced before their turn and never drawn',
    );
    assert.deepEqual(stubTitles(page), ['Deposit for the Halvik porch']);

    // Every row again. Then the Brief is loaded again without that matter,
    // and while its rows are on their way the screen still shows the row:
    // its Done acts on the matter that row shows.
    filter.value = '';
    await filter.fire('input');
    await page.until(() => stubTitles(page).length > 1, 'every row drawn');
    await page.idle();
    const second = gate();
    held.now = second;
    await it.atCommandLine.call('matter_set_state', { matter: deposit, to: 'waiting' });
    const before = grid.made.rendered;
    page.go('#/?again=1');
    await page.until(() => grid.made.rendered > before, 'the Brief loaded again, its rows on their way');
    assert.equal(grid.made.drawn.at(-1)!.includes('Deposit for the Halvik porch'), false, 'the rows on their way do not hold it');
    const row = page.document.querySelectorAll('.stub-row').find((one) => one.querySelector('.row-title')!.textContent === 'Deposit for the Halvik porch');
    assert.ok(row !== undefined, 'the row on the screen is the one drawn before');
    await row.querySelector('button')!.fire('click');
    second.open();
    await page.until(() => q(page, '[data-notice-text]').textContent === 'Done: Deposit for the Halvik porch.', 'the notice for the row clicked');
    assert.equal((await matterNow(deposit)).state, 'done');
    await page.idle();
  });
  await it.atCommandLine.call('matter_set_state', { matter: deposit, to: 'open' });
});

test('signing out while one grid draw is under way and another is queued leaves no grid and no row: the queued draw never mounts or draws', async (t) => {
  for (const firstAnswer of ['sign_out', 'account_list']) {
    await t.test(`${firstAnswer} answers first`, async () => {
      const own = await startBriefInstall();
      try {
        const draw = gate();
        const grid = heldGrid({ now: draw });
        await withPage('#/', { wide: true, grid, on: own }, async (page) => {
          const signedOut = () => page.document.querySelector('[data-signed-out]') !== null;
          const location = (globalThis as typeof globalThis & { location: { hash: string } }).location;
          const atSignIn = () => location.hash === SIGN_IN_STEP && inWalk(page, 'signin');
          await page.until(() => stubTitles(page).length > 0, 'the signed-in Brief rows');
          await page.idle();
          assert.equal(signedOut(), false, 'the page starts signed in');

          const filter = q(page, '[data-filter]');
          filter.value = 'Pellworth';
          await filter.fire('input');
          await page.until(() => grid.made.rendered === 2, 'a draw under way');
          filter.value = 'Water';
          await filter.fire('input');

          const form = q(page, 'form[data-operation="sign_out"]');
          const signOut = page.hold('sign_out');
          try {
            await form.fire('submit');
            await signOut.reached;
            assert.equal(signedOut(), false, 'the server ended the session while its reply is held');
            assert.deepEqual([grid.made.created, grid.made.rendered, grid.made.destroyed], [1, 2, 0]);
            if (firstAnswer === 'sign_out') {
              signOut.release();
              await page.until(() => signedOut() && form.getAttribute('aria-busy') === 'false', 'the sign-out reply ends the session');
            }

            // The Accounts page asks for both reads. Hold the sorting reply
            // so the real account_list refusal is what opens the sign-in step.
            const sorting = page.hold('sort_status');
            try {
              page.go('#/accounts');
              await sorting.reached;
              await page.until(() => signedOut() && atSignIn(), 'the signed-out status and sign-in route');
              if (firstAnswer === 'account_list') {
                assert.equal(form.getAttribute('aria-busy'), 'true', 'the explicit sign-out reply is still held');
              }
            } finally {
              sorting.release();
            }
            signOut.release();
            draw.open();
            await page.idle();
            assert.ok(signedOut() && atSignIn(), 'the page stays signed out at sign-in');
            gridGone(page);
            assert.equal(page.document.querySelectorAll('.stub-row').length, 0, 'no row of the grid');
            assert.deepEqual([grid.made.created, grid.made.rendered, grid.made.destroyed], [1, 2, 1], 'the queued draw made no grid and drew nothing');
          } finally {
            signOut.release();
            draw.open();
          }
        });
      } finally {
        await own.close();
      }
    });
  }
});

test("an answer still on its way when the person signs out writes nothing: a new agent's token from Settings, and Done", async () => {
  const own = await startBriefInstall();
  try {
    await withPage('#/', { wide: true, on: own }, async (page) => {
      await page.until(() => page.document.querySelectorAll('.fallback-row').length > 0, 'the Brief');
      // Done on a row, and its answer is held.
      const done = page.hold('matter_set_state');
      await page.document.querySelector('.fallback-row button')!.fire('click');
      await done.reached;
      // A new agent, and its answer is held.
      const made = page.hold('agent_create');
      const agent = await openNewAgent(page);
      agent.querySelector('input[name="name"]')!.value = 'late-agent';
      await agent.fire('submit');
      await made.reached;

      const form = q(page, 'form[data-operation="sign_out"]');
      await form.fire('submit');
      await page.until(() => form.querySelector('output')!.textContent.includes('signed_out'), 'the sign-out answered');
      done.release();
      made.release();
      await page.idle();
      assert.equal(agent.querySelector('output')!.children.length, 0, "the new agent's answer, with its token, is not shown");
      assert.equal(q(page, '[data-agent-token]').textContent, '', 'the dialog token box is empty');
      assert.equal(page.document.textContent.includes('"token"'), false, 'no token anywhere on the page');
      assert.equal(q(page, '[data-notice]').hidden, true, 'no notice for Done');
      assert.equal(q(page, '[data-notice-text]').textContent, '');
      assert.equal(page.document.querySelectorAll('.fallback-row').length, 0);
    });
  } finally {
    await own.close();
  }
});

// ---------------------------------------------------------------------------
// Signing out, or an answer that no one is signed in, leaves nothing open,
// typed or pending.

const sheetOf = (page: StandInPage): PageNode => q(page, '[id="more"]');

async function openNewAgent(page: StandInPage): Promise<PageNode> {
  await q(page, '[data-agent-new]').fire('click');
  assert.equal(q(page, '[data-agent-dialog]').open, true);
  return q(page, 'form[data-agent-create]');
}

// Every field of a form in Settings, Mailboxes or the New agent dialog.
const formControls = (page: StandInPage): PageNode[] =>
  [...page.document.querySelectorAll('[data-view="settings"] form'), ...page.document.querySelectorAll('[data-view="accounts"] form'), q(page, 'form[data-agent-create]')].flatMap((form) =>
    form.elements.filter((control) => control.tag !== 'button'),
  );

// What the sheet of "more" does with a tap on one of its choices, as the
// browser hands it the tap: the sheet's own listener, with the choice as
// where the tap landed. The event says which choice it was.
async function chooseInSheet(page: StandInPage, choice: string): Promise<void> {
  const sheet = sheetOf(page);
  const item = sheet.querySelector(`[data-more="${choice}"]`)!;
  const target = { closest: (selector: string) => (selector === '[data-more]' ? item : null) } as unknown as PageNode;
  const event: PageEvent = { type: 'click', target, preventDefault: () => {} };
  await Promise.all((sheet.listeners.get('click') ?? []).map((listener) => listener(event)));
}

test('the owner checks verified Unlinked issues and explicitly confirms the exact issue', async () => {
  const matter = it.brief.matters.water!;
  const repository = 'example-org/private-tasks';
  const repoId = 994;
  const url = 'https://github.com/' + repository + '/issues/42';
  await withPage('#/matter/' + matter, { wide: true }, async (page) => {
    page.rewrite('github_issue_status', () => ({ result: 'issue_status', destination: { repository, id: repoId },
      can_create: false, issues: [] }), { when: (input) => input.matter === matter });
    page.rewrite('github_issue_inventory', () => ({ result: 'issue_inventory_incomplete', description: 'Could not verify the full issue list.' }));
    const attach = () => page.requests.filter(({ operation }) => operation === 'github_issue_attach');
    await page.until(() => page.document.querySelector('[data-more-anchor]') !== null, 'the selected matter');
    await q(page, '[data-more-anchor]').fire('click');
    await chooseInSheet(page, 'github');
    const check = q(page, '[data-github-check-unlinked]');
    const list = q(page, '[data-github-unlinked]');
    await page.until(() => check.onclick !== null, 'the Unlinked control');
    assert.equal(page.requests.some(({ operation }) => operation === 'github_issue_inventory'), false);
    await check.fire('click');
    assert.equal(list.hidden, true);
    assert.match(q(page, '[data-github-inventory-status]').textContent, /Could not verify/);

    page.rewrite('github_issue_inventory', () => ({ result: 'issue_inventory', repository_id: repoId, issues: [
      { number: 40, title: 'Linked', state: 'open', link: 'linked' },
      { number: 41, title: 'Unknown', state: 'open', link: 'unknown' },
      { number: 42, title: 'Unlinked', state: 'closed', link: 'unlinked' },
    ] }));
    page.rewrite('github_issue_lookup', () => ({ result: 'issue_found', repository_id: repoId, repository,
      number: 42, issue_id: 'I_fixture_42', title: 'Verified issue title', url }));
    const number = q(page, '[data-github-recovery] input');
    Object.defineProperties(number, {
      valueAsNumber: { get: () => Number(number.value) },
      reportValidity: { value: () => Number(number.value) === 42 },
    });
    await check.fire('click');
    const choices = list.querySelectorAll('button');
    assert.deepEqual(choices.map((choice) => choice.textContent), ['#42 · Unlinked · Closed']);
    assert.equal(list.hidden, false);
    assert.match(q(page, '[data-github-inventory-status]').textContent, /Some links could not be verified/);
    await choices[0]!.fire('click');
    const confirm = q(page, '[data-github-confirm]');
    await page.until(() => !confirm.hidden, 'the exact checked issue awaits confirmation');
    assert.deepEqual(page.requests.filter(({ operation }) => operation === 'github_issue_lookup').map(({ input }) => input),
      [{ matter, number: 42, repository_id: repoId }]);
    assert.equal(q(page, '[data-github-status] a').getAttribute('href'), url);
    assert.match(q(page, '[data-github-status]').textContent, /Verified issue title/);
    assert.deepEqual(attach(), []);

    page.rewrite('github_issue_attach', () => ({ result: 'issue_unverified', description: 'Fixture refusal after confirmation.' }));
    await confirm.fire('click');
    assert.equal(attach().length, 1);
    const { request_id, ...input } = attach()[0]!.input as Record<string, unknown>;
    assert.ok(typeof request_id === 'string');
    assert.deepEqual(input, { matter, number: 42, issue_id: 'I_fixture_42', repository_id: repoId, confirm: true });
  });
});

test('leaving the selected matter clears its GitHub confirmation and discards a late destination', async () => {
  const selected = await matterNow(it.brief.matters.lumber!);
  const second = it.brief.matters.deposit!;
  const path = `#/matter/${selected.id}`;
  await withPage(path, { wide: true }, async (page) => {
    const more = () => q(page, '[data-more-anchor]');
    const dialog = q(page, '[id="github-issue"]');
    const title = q(page, '[id="github-issue"] [name="title"]');
    const confirm = q(page, '[data-github-confirm]');
    const content = { result: 'issue_status', description: 'Synthetic destination.', destination: { repository: 'example-org/private-tasks', id: 994 }, can_create: true, issues: [] };
    const setup = () => page.rewrite('github_issue_status', () => content, { when: (input) => input.matter === selected.id });
    await page.until(() => page.document.querySelector('[data-more-anchor]') !== null, 'the selected matter');
    setup();
    await more().fire('click');
    await chooseInSheet(page, 'github');
    await page.until(() => confirm.onclick !== null, 'the confirmation is available');
    assert.equal(dialog.open, true);
    assert.equal(q(page, '[data-github-matter]').textContent, selected.title);
    title.value = 'Unsaved synthetic title';
    const staleConfirm = confirm.onclick;
    assert.ok(staleConfirm);
    page.go(`#/matter/${second}`);
    assert.equal(dialog.open, false);
    assert.equal(title.value, '');
    assert.equal(confirm.onclick, null);
    await staleConfirm({ type: 'click', target: confirm, preventDefault() {} });
    assert.equal(page.requests.some(({ operation }) => operation === 'github_issue_create'), false);

    page.go(path);
    await page.until(() => q(page, '[data-panel-matter]').getAttribute('data-shows') === selected.id, 'the original matter again');
    setup();
    const held = page.hold('github_issue_status', 10_000, (input) => input.matter === selected.id);
    await more().fire('click');
    const opening = chooseInSheet(page, 'github');
    await held.reached;
    assert.equal(dialog.open, true);
    page.go('#/');
    held.release();
    await opening;
    await page.idle();
    assert.equal(dialog.open, false);
    assert.equal(confirm.onclick, null);
    assert.equal(q(page, '[data-github-destination]').textContent, '');
  });
});

for (const [how, end] of [
  [
    'the person signs out',
    async (page: StandInPage): Promise<void> => {
      const form = q(page, 'form[data-operation="sign_out"]');
      await form.fire('submit');
      await page.until(() => form.querySelector('output')!.textContent.includes('signed_out'), 'the sign-out answered');
    },
  ],
  [
    'the install answers that no one is signed in here',
    async (page: StandInPage, own: BriefInstall): Promise<void> => {
      // The session the page uses ends, as it would from another tab.
      assert.equal((await own.onScreen.call('sign_out')).result, 'signed_out');
      page.go('#/?again=1');
      await page.until(() => !q(page, '[data-view="start"]').hidden && !q(page, '[data-step="signin"]').hidden, 'the walk\'s first step, to sign in');
    },
  ],
] as const) {
  test(`when ${how}, no sheet is left open, nothing typed into Settings or Mailboxes is kept, and no form keeps a request ID`, async () => {
    const own = await startBriefInstall();
    try {
      const id = own.brief.matters.lumber!;
      await withPage('#/settings', { wide: true, on: own }, async (page) => {
        // Establish the view proof before submitting the hidden sign-out form from a matter.
        await page.idle();
        page.go(`#/matter/${id}`);
        const panel = q(page, '[data-panel-matter]');
        await page.until(() => panel.getAttribute('data-shows') === id, 'the matter beside the grid');
        // "More" is open on the matter beside the grid, with a day picked.
        await panel.querySelector('button[aria-label="More for this matter"]')!.fire('click');
        const sheet = sheetOf(page);
        assert.equal(sheet.popoverOpen, true, 'the sheet is open');
        assert.equal(q(page, '[data-more-title]').textContent, 'Pellworth Lumber invoice 2093');
        q(page, '[data-more-day]').value = '2026-12-24';

        // Something typed into every field of every form in Settings and on
        // Mailboxes, and another choice picked in every list.
        const atLoad = formControls(page).map((control) => control.value);
        assert.ok(formControls(page).some((control) => control.name === 'quote'), "sort_record's fields are among them");
        assert.ok(formControls(page).some((control) => control.name === 'label'), "the connect form's label is among them");
        for (const control of formControls(page)) {
          if (control.tag !== 'select') {
            assert.equal(control.value, control.defaultValue, `${control.name} holds what the page loaded with`);
          }
          const options = control.querySelectorAll('option');
          control.value = control.tag === 'select' ? options.at(-1)!.getAttribute('value')! : `MARK-${control.name}`;
        }
        // A new agent, its answer still on its way: its form holds its request ID.
        const held = page.hold('agent_create');
        const agent = await openNewAgent(page);
        agent.querySelector('input[name="name"]')!.value = 'MARK-agent';
        await agent.fire('submit');
        await held.reached;
        assert.ok((agent.getAttribute('data-request-id') ?? '').length > 0, 'the form holds its request ID while its answer is on its way');

        await end(page, own);

        const nothingKept = (when: string): void => {
          assert.equal(sheet.popoverOpen, false, `${when}: the sheet is closed`);
          assert.equal(q(page, '[data-more-title]').textContent, '', `${when}: the sheet names no matter`);
          assert.equal(q(page, '[data-more-day]').value, '', `${when}: the sheet holds no day`);
          assert.deepEqual(
            formControls(page).map((control) => control.value),
            atLoad,
            `${when}: every field holds what the page loaded with`,
          );
          for (const form of page.document.querySelectorAll('form')) {
            if (form.hasAttribute('data-request-id')) {
              assert.equal(form.getAttribute('data-request-id'), '', `${when}: ${form.getAttribute('data-operation')} keeps no request ID`);
            }
          }
          assert.equal(page.document.textContent.includes('MARK-'), false, `${when}: no word typed is on the screen`);
          assert.equal(formControls(page).some((control) => control.value.includes('MARK-')), false, `${when}: no field holds what was typed`);
        };
        try {
          nothingKept('at once');
        } finally {
          held.release();
        }
        await page.idle();
        nothingKept('after the late answer');
        assert.equal(agent.querySelector('output')!.children.length, 0, "the new agent's late answer is not shown");
      });
    } finally {
      await own.close();
    }
  });
}

// ---------------------------------------------------------------------------
// A change made on this page moves a draft on only across that one version.

const NOTE = 'This matter changed while you were typing. What you typed is kept.';

async function typeNotes(box: PageNode, words: string): Promise<void> {
  await box.querySelector('button[aria-label="Edit notes"]')!.fire('click');
  const control = box.querySelector('.field-edit [aria-label="Notes"]')!;
  control.value = words;
  await control.fire('input');
}

const noteOf = (box: PageNode): string | null => box.querySelector('.field-note')?.textContent ?? null;

test('a change made on this page moves a draft on only across that one version: grid Done, Done on the page, More, Reopen and a save, each after someone else changed the matter', async () => {
  const own = await startBriefInstall();
  const now = async (id: string): Promise<Matter> => (await own.atCommandLine.call('matter_get', { matter: id })).matter as Matter;
  // Someone else changes the matter: its title, at the command line.
  const elsewhere = async (id: string): Promise<void> => {
    const matter = await now(id);
    assert.equal((await own.atCommandLine.call('matter_edit', { matter: id, version: matter.version, title: `${matter.title}, edited elsewhere` })).result, 'changed');
  };
  try {
    // Done in a row of the grid, with the matter open beside it.
    {
      const id = own.brief.matters.lumber!;
      const grid = stubGrid(WORKS);
      await withPage(`#/matter/${id}`, { wide: true, grid, on: own }, async (page) => {
        const panel = q(page, '[data-panel-matter]');
        await page.until(() => panel.getAttribute('data-shows') === id && page.document.querySelectorAll('.stub-row').length > 0, 'the matter beside the grid');
        const shown = (await now(id)).version;
        await typeNotes(panel, 'Ring the yard first');
        await elsewhere(id);
        const row = page.document.querySelectorAll('.stub-row').find((one) => one.querySelector('.row-title')!.textContent === 'Pellworth Lumber invoice 2093')!;
        await row.querySelector('button')!.fire('click');
        await page.until(() => q(page, '[data-notice-text]').textContent.startsWith('Done:'), 'the Done notice');
        await page.idle();
        assert.equal((await now(id)).version, shown + 2, 'Done landed after the other change');
        assert.equal(noteOf(panel), NOTE, 'grid Done: the Notes control says the matter changed');
      });
    }
    // Done on the matter's own page, on a phone.
    {
      const id = own.brief.matters.water!;
      await withPage(`#/matter/${id}`, { wide: false, on: own }, async (page) => {
        const box = q(page, '[data-matter]');
        await page.until(() => box.getAttribute('data-shows') === id, "the matter's page");
        await typeNotes(box, 'Pay from the house account');
        await elsewhere(id);
        await box.querySelector('.state-row button')!.fire('click');
        await page.until(() => q(page, '[data-notice-text]').textContent.startsWith('Done:'), 'the Done notice');
        await page.idle();
        assert.equal((await now(id)).state, 'done');
        assert.equal(noteOf(box), NOTE, "Done on the page: the Notes control says the matter changed");
      });
    }
    // A choice in "more": Mark waiting.
    {
      const id = own.brief.matters.registration!;
      await withPage(`#/matter/${id}`, { wide: false, on: own }, async (page) => {
        const box = q(page, '[data-matter]');
        await page.until(() => box.getAttribute('data-shows') === id, "the matter's page");
        await typeNotes(box, 'The plate number is on the old form');
        await elsewhere(id);
        await box.querySelector('button[aria-label="More for this matter"]')!.fire('click');
        await chooseInSheet(page, 'waiting');
        await page.until(() => q(page, '[data-notice-text]').textContent.startsWith('Marked waiting:'), 'the notice');
        await page.idle();
        assert.equal((await now(id)).state, 'waiting');
        assert.equal(noteOf(box), NOTE, 'More: the Notes control says the matter changed');
      });
    }
    // A choice in "more" that someone else had already made: nothing this page
    // made moved the matter on.
    {
      const id = own.brief.matters.deposit!;
      await withPage(`#/matter/${id}`, { wide: false, on: own }, async (page) => {
        const box = q(page, '[data-matter]');
        await page.until(() => box.getAttribute('data-shows') === id, "the matter's page");
        await typeNotes(box, 'Ask for half now');
        assert.equal((await own.atCommandLine.call('matter_set_state', { matter: id, to: 'waiting' })).result, 'changed');
        await box.querySelector('button[aria-label="More for this matter"]')!.fire('click');
        await chooseInSheet(page, 'waiting');
        await page.until(() => q(page, '[data-notice-text]').textContent === 'The matter was already waiting.', 'the unchanged disposition notice');
        await page.idle();
        assert.equal(q(page, '[data-notice-undo]').hidden, true, 'an already-current disposition offers no Undo');
        assert.equal(noteOf(box), NOTE, 'More, already so: the Notes control says the matter changed');
      });
    }
    // Reopen, on a matter that is done.
    {
      const id = own.brief.matters.permit!;
      await withPage(`#/matter/${id}`, { wide: false, on: own }, async (page) => {
        const box = q(page, '[data-matter]');
        await page.until(() => box.getAttribute('data-shows') === id, "the matter's page");
        await typeNotes(box, 'Keep the receipt with the plans');
        await elsewhere(id);
        const reopen = box.querySelector('.state-row button')!;
        assert.equal(reopen.textContent, 'Reopen');
        await reopen.fire('click');
        await page.until(() => box.querySelector('.state-row button')?.textContent !== 'Reopen', 'the matter reopened');
        await page.idle();
        assert.equal((await now(id)).state, 'open');
        assert.equal(noteOf(box), NOTE, 'Reopen: the Notes control says the matter changed');
      });
    }
    // A save: the page's own save moves the other draft on, and says nothing;
    // after someone else's change, the next save is refused and the control says so.
    {
      const id = own.brief.matters.sealant!;
      await withPage(`#/matter/${id}`, { wide: false, on: own }, async (page) => {
        const box = q(page, '[data-matter]');
        await page.until(() => box.getAttribute('data-shows') === id, "the matter's page");
        await typeNotes(box, 'Two gallons of clear');
        await box.querySelector('button[aria-label="Edit title"]')!.fire('click');
        const title = box.querySelector('.field-edit [aria-label="Title"]')!;
        title.value = 'Order clear sealant for the Marrow deck';
        await title.fire('input');
        await title.parent!.fire('submit');
        await page.until(() => box.querySelector('.field-title .field-value')?.textContent === 'Order clear sealant for the Marrow deck', 'the title saved');
        await page.idle();
        assert.equal(noteOf(box), null, "the page's own save: no note");
        await elsewhere(id);
        await box.querySelector('.field-edit [aria-label="Notes"]')!.parent!.fire('submit');
        await page.until(() => q(page, '[data-notice-text]').textContent === 'Someone changed this matter first. What you typed is kept.', 'the save refused');
        await page.idle();
        assert.equal(noteOf(box), NOTE, 'a save after another change: the Notes control says the matter changed');
      });
    }
  } finally {
    await own.close();
  }
});

// ---------------------------------------------------------------------------
// What the running screen writes to the browser's storage.

// A stand-in for the browser's storage that keeps every write.
function recordingStorage(): { storage: Record<string, unknown>; writes: { op: string; key: string; value?: string }[]; kept: Map<string, string> } {
  const kept = new Map<string, string>();
  const writes: { op: string; key: string; value?: string }[] = [];
  const storage = {
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, value: string) => {
      writes.push({ op: 'set', key: String(key), value: String(value) });
      kept.set(String(key), String(value));
    },
    removeItem: (key: string) => {
      writes.push({ op: 'remove', key: String(key) });
      kept.delete(String(key));
    },
    clear: () => {
      writes.push({ op: 'clear', key: '' });
      kept.clear();
    },
    key: (index: number) => [...kept.keys()][index] ?? null,
    get length() {
      return kept.size;
    },
  };
  return { storage, writes, kept };
}

test('what the screen writes to browser storage is the layout only: no row, no word an operation returned, nothing about the install', async () => {
  const own = await startBriefInstall();
  try {
    // A matter an agent sorted, with a mark in every field an agent writes.
    assert.equal((await own.onScreen.call('settings_set', { handover_level: 'reference' })).result, 'changed');
    const ids = await loadMails(await own.install.database(), [LATER.landed]);
    const started = await own.preparer.call('sort_start');
    const run = (started.run as { id: string }).id;
    assert.equal((await own.preparer.call('sort_next', { run })).result, 'messages');
    const recorded = await own.preparer.call('sort_record', {
      run,
      message: ids.landed,
      outcome: 'linked',
      title: 'MARK-title',
      kind: 'money',
      lane: 'mark-lane',
      next_action: 'MARK-next',
      owed_by: 'MARK-owes',
      summary: 'MARK-summary',
      latest_update: 'MARK-latest',
      timing: 'MARK-timing',
      main_action: 'reply',
      quote: 'MARK-quote',
      sender: 'MARK-sender',
      person_name: 'MARK-person',
    });
    assert.equal(recorded.result, 'recorded');
    const marked = (recorded.matter as Matter).id;

    const local = recordingStorage();
    const session = recordingStorage();
    // The grid hands the screen a layout made from what it drew, as the
    // component's own does, with every row's words and marks added: then the
    // first layout, by Reset layout, and a layout again.
    // Each page's grid hands one layout over, once, as a person's change would.
    const handing = (): Behaviour => {
      let handed = false;
      return {
      ...WORKS,
      seen(rows, options) {
        if (handed) {
          return;
        }
        handed = true;
        const all = Object.values(rows).flat();
        const words: Record<string, string>[] = all.map((row) => ({ ...row.values, id: row.id }));
        options.savedLayout.save({
          columns: options.columns.map((column) => ({ key: column.key, width: 120, label: words[0]?.matter ?? 'MARK-none', words })),
          sort: [{ key: 'wait', dir: 'asc', value: words[0]?.matter }],
          group: `MARK-group-${words[0]?.lane ?? ''}`,
          filters: [{ key: 'matter', value: 'MARK-title' }],
          search: 'MARK-filter',
          rows: words,
        });
        options.savedLayout.save(null);
        options.savedLayout.save({ columns: options.columns.map((column) => ({ key: column.key, width: 140, label: 'MARK-title' })), sort: [{ key: 'person', dir: 'desc' }], group: 'from', rows: words });
      },
      };
    };
    for (const wide of [true, false]) {
      await withPage(wide ? `#/matter/${marked}` : '#/', { wide, grid: stubGrid(handing()), on: own, window: { localStorage: local.storage, sessionStorage: session.storage } }, async (page) => {
        await page.until(() => page.document.querySelectorAll('.stub-row').length > 0, 'the rows drawn in the grid');
        assert.ok(page.document.querySelectorAll('.stub-row .row-title').some((title) => title.textContent === 'MARK-title'), 'the marked matter is drawn');
        if (wide) {
          const panel = q(page, '[data-panel-matter]');
          await page.until(() => panel.getAttribute('data-shows') === marked, 'the marked matter beside the grid');
          await typeNotes(panel, 'MARK-draft');
        }
        const filter = q(page, '[data-filter]');
        filter.value = 'MARK-filter';
        await filter.fire('input');
        await page.idle();
      });
    }
    // Read back: only the two layouts were written, each under its own name,
    // each exactly the kept shape, and none holds a mark or the matter's ID.
    assert.ok(local.writes.length >= 6, 'the layouts were written');
    for (const write of local.writes) {
      assert.match(write.key, /^diligent-brief-layout-(wide|narrow)$/, write.key);
      assert.notEqual(write.op, 'clear');
    }
    assert.deepEqual([...local.kept.keys()].sort(), ['diligent-brief-layout-narrow', 'diligent-brief-layout-wide']);
    for (const write of local.writes.filter((one) => one.op === 'set')) {
      const value = write.value!;
      assert.equal(value.toLowerCase().includes('mark-'), false, `${write.key} holds a mark`);
      assert.equal(value.includes(marked), false, `${write.key} holds the matter's ID`);
      const layout = JSON.parse(value) as Record<string, unknown>;
      assert.deepEqual(Object.keys(layout), ['columns', 'sort', 'group', 'filters']);
      for (const column of layout.columns as Record<string, unknown>[]) {
        assert.ok(Object.keys(column).every((key) => ['key', 'width', 'hidden', 'pin'].includes(key)), JSON.stringify(column));
      }
    }
    assert.deepEqual(JSON.parse(local.kept.get('diligent-brief-layout-wide')!).group, 'from');
    assert.deepEqual(session.writes, [], 'nothing is written to the session storage');
  } finally {
    await own.close();
  }
});

// ---------------------------------------------------------------------------
// A Brief from connected pretend mailboxes, sorted by a pretend agent: its
// rows' Person, From and Wait, and each message's Source. Everything stays on
// this PC: the pretend Google and Gmail are functions inside the test install.

type MailBrief = OnPage & { atCommandLine: ReturnType<typeof commandLine>; accounts: { id: string; label: string }[]; password: string; close(): Promise<void> };

async function mailBrief(): Promise<MailBrief> {
  const install = await startInstall({ pretendGoogle: true });
  const password = madeUp('password');
  const onScreen = screen(install);
  const atCommandLine = commandLine(install);
  try {
    assert.equal((await onScreen.call('password_set', { code: install.setupCode, password })).result, 'set');
    assert.equal((await onScreen.call('sign_in', { password })).result, 'signed_in');
    assert.equal((await atCommandLine.call('sign_in', { password })).result, 'signed_in');
    await connect(install, onScreen, { label: 'Work', ...pretendSetup(madeUp('secret')) }, PRETEND_ACCOUNTS.work);
    await connect(install, onScreen, { label: 'Home', ...pretendSetup(madeUp('secret')) }, PRETEND_ACCOUNTS.home);
    for (let times = 0; times < 10; times += 1) {
      await onScreen.call('mail_check');
      const status = (await onScreen.call('sort_status')).accounts as { last_mail_attempt: { complete: boolean } | null; look_back: unknown }[];
      if (status.every((one) => one.last_mail_attempt?.complete === true && one.look_back === null)) {
        break;
      }
    }
    const made = await onScreen.call('agent_create', { name: 'sorter', level: 'prepare' });
    const agent = await agentConnection(install, String(made.token));
    try {
      assert.equal((await sortAll(newAgent(), agent)).receipt?.complete, true);
    } finally {
      await agent.close();
    }
    const accounts = (await onScreen.call('account_list')).accounts as { id: string; label: string }[];
    return { install, onScreen, atCommandLine, accounts, password, close: () => install.close() };
  } catch (error) {
    await install.close();
    throw error;
  }
}

type Shown = { matter: Matter; line: BriefLine };

async function briefNow(on: MailBrief): Promise<Shown[]> {
  const listed = await on.atCommandLine.call('brief_list');
  const lines = listed.lines as Record<string, BriefLine>;
  return (listed.groups as { matters: Matter[] }[]).flatMap((group) => group.matters.map((matter) => ({ matter, line: lines[matter.id]! })));
}

const cellText = (row: Row, key: string): string => row.nodes[key]!.map((node) => node.textContent).join('');

// Runs `body` with the page's clock stopped at `now`: a Date made with no
// time given is `now`. Date.now, which the stand-in page waits by, still runs.
async function atClock<T>(now: Date, body: () => Promise<T>): Promise<T> {
  const Real = globalThis.Date;
  class Stopped extends Real {
    constructor(...given: unknown[]) {
      if (given.length === 0) {
        super(now.getTime());
      } else {
        super(...(given as [string]));
      }
    }
  }
  globalThis.Date = Stopped as DateConstructor;
  try {
    return await body();
  } finally {
    globalThis.Date = Real;
  }
}

test("the Brief's rows say who each matter is with, where it came from and how long it has waited, on a wide screen and on a phone", async () => {
  const mail = await mailBrief();
  try {
    // Each matter has waited a whole number of days by one fixed clock, in
    // the person's own time: the first one day, the next two, and so on.
    const now = new Date(2026, 10, 30, 9);
    const database = await mail.install.database();
    const before = await briefNow(mail);
    for (const [index, { matter }] of before.entries()) {
      await database.prepare('UPDATE brief_matters SET state_as_of = ? WHERE id = ?').bind(new Date(2026, 10, 29 - index, 15).toISOString(), matter.id).run();
    }
    const waited = new Map(before.map(({ matter }, index) => [matter.id, index === 0 ? '1 day' : `${index + 1} days`]));
    const shown = await briefNow(mail);
    const labels = new Map(mail.accounts.map((account) => [account.id, account.label]));
    const fence = shown.find((one) => one.matter.title === 'Deposit for the Ferrant fence')!;
    assert.ok(fence !== undefined, 'the fence matter is on the Brief');
    assert.deepEqual([fence.line.person?.name, fence.line.person?.state, fence.line.from?.kind, labels.get(fence.line.from!.account)], ['Odalys Ferrant', 'proposed', 'mail', 'Work']);

    const grid = stubGrid(WORKS);
    await atClock(now, () =>
      withPage('#/', { wide: true, grid, on: mail }, async (page) => {
        await page.until(() => page.document.querySelectorAll('.stub-row').length > 0, 'the rows drawn in the grid');
        await page.idle();
        const rows = Object.values(grid.made.rows).flat();
        assert.equal(rows.length, shown.length, 'a row for each matter');
        for (const { matter, line } of shown) {
          const row = rows.find((one) => one.id === matter.id)!;
          const from = line.from === null ? '' : `Mail · ${labels.get(line.from.account)}`;
          const person = line.person === null ? '' : line.person.more > 0 ? `${line.person.name} +${line.person.more}` : line.person.name;
          const icon = row.nodes.from![0]!.querySelector('a');
          assert.equal(icon?.getAttribute('aria-label') ?? null, line.from === null ? null : `Source for ${matter.title}: Gmail, ${labels.get(line.from.account)}`);
          assert.equal(icon?.querySelector('svg')?.getAttribute('aria-hidden') ?? null, line.from === null ? null : 'true');
          assert.equal(cellText(row, 'wait'), waited.get(matter.id), `${matter.title}: Wait`);
          assert.equal(cellText(row, 'person'), person + (line.person?.state === 'proposed' ? ' (unconfirmed)' : ''), `${matter.title}: Person`);
          assert.deepEqual([row.values.person, row.values.from, row.values.wait], [line.person?.name ?? '', from, line.since], `${matter.title}: what it sorts and groups by`);
        }
        // A proposed person is shown muted, and said to be unconfirmed.
        const fenceRow = rows.find((one) => one.id === fence.matter.id)!;
        assert.equal(fenceRow.nodes.person![0]!.querySelector('.person-proposed')!.textContent, 'Odalys Ferrant');
        assert.equal(fenceRow.nodes.person![0]!.querySelector('.visually-hidden')!.textContent, ' (unconfirmed)');
      }),
    );

    const phone = stubGrid(WORKS);
    await atClock(now, () =>
      withPage('#/', { wide: false, grid: phone, on: mail }, async (page) => {
        await page.until(() => page.document.querySelectorAll('.stub-row').length > 0, 'the rows drawn in the grid');
        await page.idle();
        const row = Object.values(phone.made.rows).flat().find((one) => one.id === fence.matter.id)!;
        // The second line: the wait, who it is with, the lane, and where it
        // came from, with the mailbox's label left out where it reads as the lane.
        assert.equal(row.nodes.matter[0]!.querySelector('.row-narrow')!.textContent, `${waited.get(fence.matter.id)} · Odalys Ferrant · Work · Mail`);
      }),
    );
  } finally {
    await mail.close();
  }
});

test("a message's Source checks the source when pressed and offers Open in Gmail, a link to Gmail's own address, beside the grid and on a phone", async () => {
  const mail = await mailBrief();
  try {
    const fence = (await briefNow(mail)).find((one) => one.matter.title === 'Deposit for the Ferrant fence')!;
    const got = await mail.atCommandLine.call('matter_get', { matter: fence.matter.id });
    const message = (got.messages as { message: string; sender: string }[])[0]!;
    const opened = await mail.atCommandLine.call('source_open', { message: message.message });
    assert.equal(opened.result, 'open_this');
    for (const [wide, hash, selector] of [
      [true, `#/matter/${fence.matter.id}`, '[data-panel-matter]'],
      [false, `#/matter/${fence.matter.id}`, '[data-matter]'],
    ] as const) {
      const grid = stubGrid(WORKS);
      await withPage('#/', { wide, on: mail, grid }, async (page) => {
        await page.until(() => stubTitles(page).length > 0, 'Brief rows');
        const row = Object.values(grid.made.rows).flat().find((one) => one.id === fence.matter.id)!;
        const entry = row.nodes[wide ? 'from' : 'matter']![0]!.querySelector('.row-source')!;
        assert.equal(entry.getAttribute('aria-label'), `Source for ${fence.matter.title}: Gmail, Work`);
        assert.equal(entry.getAttribute('href'), `${hash}?at=messages`);
        page.go(entry.getAttribute('href')!);
        const box = q(page, selector);
        await page.until(() => box.getAttribute('data-shows') === fence.matter.id, 'the matter');
        assert.equal(page.document.activeElement, box.querySelector('[id="messages-title"]'));
        const source = box.querySelector('[data-message-source] button')!;
        assert.deepEqual([source.textContent, source.getAttribute('aria-label')], ['Source', `Source: message from ${message.sender}`]);
        // Nothing is asked of the source until Source is pressed.
        assert.equal(box.querySelector('[data-message-source] a'), null);
        assert.equal(page.requests.filter((one) => one.operation === 'source_open').length, 0);
        source.focus();
        await source.fire('click');
        await page.until(() => box.querySelector('[data-message-source] a') !== null, 'Open in Gmail');
        const link = box.querySelector('[data-message-source] a')!;
        assert.equal(page.document.activeElement, link, 'the keyboard can follow the checked link without finding it again');
        assert.deepEqual(
          [link.textContent, link.getAttribute('href'), link.getAttribute('target'), link.getAttribute('rel'), link.getAttribute('referrerpolicy')],
          ['Open in Gmail', opened.address, '_blank', 'noopener noreferrer', 'no-referrer'],
        );
        await page.idle();
      });
    }
    // The page opens nothing by itself: there is no pop-up.
    const source = await readFile(path.join(publicFolder, 'app.js'), 'utf8');
    assert.equal(/window\.open\b/.test(source), false, 'no window is opened by the script');
  } finally {
    await mail.close();
  }
});

test('the Brief Source icon keeps Waiting context and checks the chosen Text or Call message', async () => {
  const own = await startBriefInstall();
  try {
    const pair = await own.onScreen.call('capture_pair_start', { name: 'Synthetic Dispatch', kind: 'phone' });
    assert.equal(pair.result, 'pair_this');
    const line = String(pair.line);
    const earlier = new Date(Date.now() - 90_000).toISOString();
    const later = new Date(Date.now() - 60_000).toISOString();
    const text = await own.onScreen.call('text_add', {
      line, provider_id: 'source-text', thread: 'cedar-roof', via: 'sms', happened_at: earlier, direction: 'in',
      with: 'Cedar Roofing', sender: 'Cedar Roofing', words: 'Synthetic roof quote.', attachments: 0,
    });
    const call = await own.onScreen.call('call_add', {
      request_id: crypto.randomUUID(), line, provider_id: 'source-call', happened_at: later, direction: 'in',
      with: 'Cedar Roofing', words: 'Synthetic roof follow-up.', words_by: 'Synthetic test transcript',
    });
    assert.equal(text.result, 'added', text.description);
    assert.equal(call.result, 'added', call.description);
    const listed = await own.onScreen.call('brief_list', { show: 'waiting' });
    const waiting = (listed.groups as { matters: Matter[] }[]).flatMap((group) => group.matters)[0]!;
    assert.ok(waiting, 'a made-up waiting matter is available');
    const database = await own.install.database();
    const messages = [
      { message: String(text.message), sent_at: earlier, href: `#/texts/${line}/${text.message}`, label: 'Open in Texts' },
      { message: String(call.message), sent_at: later, href: `#/calls/${call.message}?revision=1`, label: 'Open in Calls' },
    ].map((item) => ({ ...item, link: newLinkId() }));
    for (const item of messages) {
      const write = linkWrite({ id: item.link, kind: 'message', matter: waiting.id, message: item.message, person: null, state: 'active', made_by: 'you', made_at: later, accepted_by: null, accepted_at: null, removed_by: null, removed_at: null, quote: 'Synthetic note.', sender: 'Cedar Roofing', sent_at: item.sent_at });
      await database.prepare(write.sql).bind(...write.values).run();
    }

    const grid = stubGrid(WORKS);
    await withPage('#/?show=waiting', { wide: true, on: own, grid }, async (page) => {
      await page.until(() => stubTitles(page).includes(waiting.title), 'the Waiting row');
      const row = Object.values(grid.made.rows).flat().find((one) => one.id === waiting.id)!;
      const entry = row.nodes.from![0]!.querySelector('a')!;
      assert.equal(entry.getAttribute('aria-label'), `Source for ${waiting.title}: Call, Synthetic Dispatch`);
      assert.equal(entry.getAttribute('href'), `#/matter/${waiting.id}?at=messages&show=waiting`);
      page.go(entry.getAttribute('href')!);
      await page.until(() => page.document.activeElement?.getAttribute('id') === 'messages-title', 'focused Messages');
      assert.equal(q(page, '[data-panel-close]').getAttribute('href'), '#/?show=waiting');
      const checks = () => page.requests.filter((one) => one.operation === 'source_open').map((one) => one.input);
      assert.deepEqual(checks(), []);
      const textPlace = () => q(page, `[data-message-source="${messages[0]!.link}"]`);
      page.rewrite('source_open', (answer) => ({ ...answer, address: `/#/texts/${line}/${messages[1]!.message}` }));
      await textPlace().querySelector('button')!.fire('click');
      assert.equal(textPlace().querySelector('a'), null, 'a valid Texts URL to another message was refused');
      assert.match(textPlace().textContent, /invalid original address/);
      for (const { link, message, href, label } of messages) {
        const place = () => q(page, `[data-message-source="${link}"]`);
        const select = place().querySelector('button')!;
        select.focus();
        await select.fire('click');
        await page.until(() => place().querySelector('a') !== null, label);
        const checked = place().querySelector('a')!;
        assert.deepEqual([checked.textContent, checked.getAttribute('href'), page.document.activeElement], [label, href, checked]);
        assert.deepEqual(checks().at(-1), { message });
        assert.equal(q(page, '[data-panel-matter]').getAttribute('data-shows'), waiting.id, 'checking did not navigate');
      }
      assert.deepEqual(checks(), [messages[0]!, ...messages].map(({ message }) => ({ message })), 'only the chosen Text, its retry, and the chosen Call were checked');
    });
  } finally {
    await own.close();
  }
});

test('a message whose link has an empty quote is shown with its sender and its Source, and no empty quotation', async () => {
  const mail = await mailBrief();
  try {
    const { matter } = (await briefNow(mail)).find((one) => one.matter.title === 'Deposit for the Ferrant fence')!;
    const quoted = ((await mail.atCommandLine.call('matter_get', { matter: matter.id })).messages as unknown[]).length;
    const when = new Date().toISOString();
    const write = linkWrite({
      id: newLinkId(), kind: 'message', matter: matter.id, message: newLinkId(), person: null, state: 'active',
      made_by: 'you', made_at: when, accepted_by: null, accepted_at: null, removed_by: null, removed_at: null,
      quote: '', sender: 'Wren Abernathy', sent_at: when,
    });
    await (await mail.install.database()).prepare(write.sql).bind(...write.values).run();
    await withPage(`#/matter/${matter.id}`, { wide: false, on: mail }, async (page) => {
      const box = q(page, '[data-matter]');
      await page.until(() => box.getAttribute('data-shows') === matter.id, 'the matter');
      const messages = box.querySelectorAll('.message');
      assert.equal(messages.length, quoted + 1);
      assert.equal(box.querySelectorAll('blockquote').length, quoted);
      const unquoted = messages.find((one) => one.querySelector('.message-sender')!.textContent === 'Wren Abernathy')!;
      assert.equal(unquoted.querySelector('blockquote'), null);
      assert.ok(unquoted.querySelector('[data-message-source] button') !== null);
      await page.idle();
    });
  } finally {
    await mail.close();
  }
});

test("a message's Source says what the check found: gone, kept so after a reload; not reachable, with the button kept; a message whose source record cannot be found; and a late answer writes nothing", async () => {
  const mail = await mailBrief();
  try {
    const shown = await briefNow(mail);
    const withMessages: { matter: Matter; got: Answer }[] = [];
    for (const { matter } of shown) {
      withMessages.push({ matter, got: await mail.atCommandLine.call('matter_get', { matter: matter.id }) });
    }
    const [first, second] = withMessages.filter(({ got }) => (got.messages as unknown[]).length > 0);
    const database = await mail.install.database();
    const sourceOf = (box: PageNode): PageNode => box.querySelector('[data-message-source]')!;
    // A Source of one of the matter's real messages, not of the one added below.
    const realSource = (button: PageNode): boolean => {
      const label = button.getAttribute('aria-label') ?? '';
      return label.startsWith('Source: message from ') && label !== 'Source: message from Wren Abernathy';
    };

    // Gone: the source no longer has the message. Pressed, Source draws the
    // matter again, and the message says so, as it does after a reload.
    const gone = (first!.got.messages as { message: string }[])[0]!;
    await withPage(`#/matter/${first!.matter.id}`, { wide: false, on: mail }, async (page) => {
      const box = q(page, '[data-matter]');
      await page.until(() => box.getAttribute('data-shows') === first!.matter.id, 'the matter');
      await database.prepare("UPDATE sources_messages SET reachable = 'gone' WHERE id = ?").bind(gone.message).run();
      await sourceOf(box).querySelector('button')!.fire('click');
      await page.until(() => sourceOf(box).textContent === screenScript.SOURCE_WORDS.gone, 'Source no longer available');
      await page.until(() => q(page, '[data-notice-text]').textContent === screenScript.SOURCE_WORDS.gone_now, 'the notice');
      assert.equal(sourceOf(box).querySelector('button'), null, 'no Source is offered');
      // The matter keeps its summary and its quote.
      assert.ok(box.textContent.includes(first!.matter.summary));
      await page.idle();
    });
    await withPage(`#/matter/${first!.matter.id}`, { wide: true, on: mail }, async (page) => {
      const box = q(page, '[data-panel-matter]');
      await page.until(() => box.getAttribute('data-shows') === first!.matter.id, 'the matter, loaded again');
      assert.equal(sourceOf(box).textContent, screenScript.SOURCE_WORDS.gone);
      await page.idle();
    });

    // Not reachable: the mailbox is disconnected, so its source cannot be asked.
    for (const account of mail.accounts) {
      assert.equal((await mail.onScreen.call('account_disconnect', { account: account.id })).result, 'disconnected');
    }
    await withPage(`#/matter/${second!.matter.id}`, { wide: false, on: mail }, async (page) => {
      const box = q(page, '[data-matter]');
      await page.until(() => box.getAttribute('data-shows') === second!.matter.id, 'the matter');
      const link = box.querySelectorAll('[data-message-source] button').find((one) => realSource(one))!.parent!.getAttribute('data-message-source')!;
      // The message's Source as it is drawn now.
      const place = (): PageNode => box.querySelector(`[data-message-source="${link}"]`)!;
      await place().querySelector('button')!.fire('click');
      const line = (): string => place().querySelector('.message-source-line')!.textContent;
      await page.until(() => line() !== '', 'the line for a source that cannot be asked');
      assert.match(line(), /^The source of the message [0-9a-f]+ could not be asked about it now\. Try again later\. Mailboxes says whether the mailbox needs anything\.$/);
      assert.ok(place().querySelector('button') !== null, 'Source is still there to try again');
      await page.idle();
    });

    // A message whose source record cannot be found: one the list of messages does not have.
    const stray: Link = {
      id: newLinkId(),
      kind: 'message',
      matter: second!.matter.id,
      message: newLinkId(),
      person: null,
      state: 'active',
      made_by: 'you',
      made_at: new Date().toISOString(),
      accepted_by: null,
      accepted_at: null,
      removed_by: null,
      removed_at: null,
      quote: 'A line from a message no list has.',
      sender: 'Wren Abernathy',
      sent_at: new Date().toISOString(),
    };
    const write = linkWrite(stray);
    await database.prepare(write.sql).bind(...write.values).run();
    await withPage(`#/matter/${second!.matter.id}`, { wide: true, on: mail }, async (page) => {
      const box = q(page, '[data-panel-matter]');
      await page.until(() => box.getAttribute('data-shows') === second!.matter.id, 'the matter');
      const strayed = (): PageNode => box.querySelector('[data-message-source] button[aria-label="Source: message from Wren Abernathy"]')!.parent!;
      await strayed().querySelector('button')!.fire('click');
      const line = (): string => strayed().querySelector('.message-source-line')!.textContent;
      await page.until(() => line().startsWith(screenScript.SOURCE_WORDS.unknown_message), 'the line for a message whose source record cannot be found');
      assert.ok(strayed().querySelector('.message-source-line button') !== null, 'with a way to load the matter again');

      // A late answer: Source pressed, its answer held while another matter
      // is selected. The answer is that the source no longer has the message,
      // which would draw the matter again and give a notice. It is let go:
      // nothing is drawn and no notice is given.
      const held = page.hold('source_open');
      const real = box.querySelectorAll('[data-message-source] button').find((one) => realSource(one))!;
      // Its answer is held, so the tap is not waited for here.
      const pressed = real.fire('click');
      await held.reached;
      for (const one of second!.got.messages as { message: string }[]) {
        await database.prepare("UPDATE sources_messages SET reachable = 'gone' WHERE id = ?").bind(one.message).run();
      }
      page.go(`#/matter/${first!.matter.id}`);
      await page.until(() => box.getAttribute('data-shows') === first!.matter.id, 'the other matter beside the grid');
      const drawings = box.replaced;
      held.release();
      await pressed;
      await page.idle();
      assert.equal(box.replaced, drawings, 'the late answer drew nothing');
      assert.equal(q(page, '[data-notice]').hidden, true, 'the late answer gave no notice');
      assert.equal(page.document.querySelectorAll('[data-message-source] a').length, 0, 'the late answer opened nothing');
      assert.equal(box.getAttribute('data-shows'), first!.matter.id);
    });
  } finally {
    await mail.close();
  }
});

// ---------------------------------------------------------------------------
// An answer that no one is signed in ends the session on the screen, from
// whichever way it arrives.

// Each way, how it is used, and how its answer shows that it came.
for (const [way, act, answered] of [
  [
    'a form of Settings',
    async (page: StandInPage): Promise<void> => {
      await q(page, 'form[data-operation="agent_list"]').fire('submit');
    },
    (page: StandInPage): boolean => q(page, 'form[data-operation="agent_list"] output').textContent.includes('not_signed_in'),
  ],
  [
    'a control: Done on a row',
    async (page: StandInPage): Promise<void> => {
      await page.document.querySelector('.fallback-row button')!.fire('click');
    },
    (page: StandInPage): boolean => !q(page, '[data-notice]').hidden,
  ],
  [
    'the form that connects a mailbox',
    async (page: StandInPage): Promise<void> => {
      await q(page, 'form[data-connect]').fire('submit');
    },
    (page: StandInPage): boolean => q(page, 'form[data-connect] output').children.length > 0,
  ],
] as const) {
  test(`an answer that no one is signed in, to ${way}, ends the session on the screen: no token, typed field, pending request ID or list of lanes is left`, async () => {
    const own = await startBriefInstall();
    try {
      const id = own.brief.matters.lumber!;
      await withPage(`#/matter/${id}`, { wide: true, on: own }, async (page) => {
        const panel = q(page, '[data-panel-matter]');
        await page.until(() => panel.getAttribute('data-shows') === id && page.document.querySelectorAll('.fallback-row').length > 0, 'the matter beside the plain list');
        // The Lane control is open: its list of lanes is in the page.
        await panel.querySelector('button[aria-label="Edit lane"]')!.fire('click');
        const lanes = (): PageNode | null => (page.document as unknown as { getElementById(id: string): PageNode | null }).getElementById('lanes-in-use');
        assert.ok(lanes() !== null, 'the list of lanes is in the page');
        // What every field of Settings and Mailboxes holds when the page loads.
        const atLoad = formControls(page).map((control) => control.value);
        // The token stays with the open dialog while the underlying page moves.
        page.go('#/settings');
        await page.until(() => !q(page, '[data-view="settings"]').hidden, 'Settings opens');
        let agent = await openNewAgent(page);
        agent.querySelector('input[name="name"]')!.value = 'shown-agent';
        await agent.fire('submit');
        await page.until(() => !q(page, '[data-agent-created]').hidden, "the new agent's answer");
        const token = q(page, '[data-agent-token]').textContent;
        assert.ok(token.length > 10);
        page.go(`#/matter/${id}`);
        await page.until(() => panel.getAttribute('data-shows') === id, 'the matter again');
        assert.equal(q(page, '[data-agent-dialog]').open, true);
        assert.equal(q(page, '[data-agent-token]').textContent, token, 'leaving Settings kept the open token');
        await q(page, '[data-agent-done]').fire('click');
        assert.equal(q(page, '[data-agent-token]').textContent, '', 'Done cleared the token');
        await panel.querySelector('button[aria-label="Edit lane"]')!.fire('click');
        // Words typed into every field of Settings and Mailboxes.
        for (const control of formControls(page)) {
          control.value = control.tag === 'select' ? control.querySelectorAll('option').at(-1)!.getAttribute('value')! : `MARK-${control.name}`;
        }
        // Another new agent, its answer still on its way: its form holds a request ID.
        const held = page.hold('agent_create');
        agent = await openNewAgent(page);
        agent.querySelector('input[name="name"]')!.value = 'MARK-agent';
        await agent.fire('submit');
        await held.reached;
        assert.ok((agent.getAttribute('data-request-id') ?? '').length > 0);

        // The session ends elsewhere, as from another tab, and this way asks next.
        try {
          assert.equal((await own.onScreen.call('sign_out')).result, 'signed_out');
          await act(page);
          await page.until(() => answered(page), 'the answer that no one is signed in');
          assert.equal(q(page, '[data-step="signin"]').hidden || q(page, '[data-view="start"]').hidden, false, 'the person is sent to sign in');
        } catch (error) {
          // The held answer is let in, and the script finishes with it before the page closes.
          held.release();
          await page.idle();
          throw error;
        }

        const nothingLeft = (when: string): void => {
          assert.equal(page.document.textContent.includes(token), false, `${when}: the token is gone`);
          assert.equal(q(page, '[data-agent-token]').textContent, '', `${when}: no late token`);
          assert.equal(q(page, '[data-agent-dialog]').open, false, `${when}: the agent dialog is closed`);
          assert.deepEqual(formControls(page).map((control) => control.value), atLoad, `${when}: every field holds what the page loaded with`);
          for (const form of page.document.querySelectorAll('form')) {
            if (form.hasAttribute('data-request-id')) {
              assert.equal(form.getAttribute('data-request-id'), '', `${when}: ${form.getAttribute('data-operation')} keeps no request ID`);
            }
          }
          assert.equal(lanes(), null, `${when}: the list of lanes is gone`);
          assert.equal(panel.children.length, 0, `${when}: the details are empty`);
          assert.equal(page.document.querySelectorAll('.fallback-row').length, 0, `${when}: no row`);
          assert.equal(page.document.textContent.includes('MARK-'), false, `${when}: no typed word is on the screen`);
        };
        try {
          nothingLeft('at once');
        } finally {
          held.release();
        }
        await page.idle();
        nothingLeft('after the late answer');
      });
    } finally {
      await own.close();
    }
  });
}

// ---------------------------------------------------------------------------
// A late save settles only the draft it was sent from.

test('a save still on its way settles only the draft it was sent from: one begun afresh after Cancel is kept, and one the save did not change still says the matter changed', async () => {
  const own = await startBriefInstall();
  const now = async (id: string): Promise<Matter> => (await own.atCommandLine.call('matter_get', { matter: id })).matter as Matter;
  try {
    // A save of the title is on its way. The person cancels, opens the title
    // again and types the very same words: that new draft stays open.
    {
      const id = own.brief.matters.water!;
      await withPage(`#/matter/${id}`, { wide: false, on: own }, async (page) => {
        const box = q(page, '[data-matter]');
        await page.until(() => box.getAttribute('data-shows') === id, "the matter's page");
        await box.querySelector('button[aria-label="Edit title"]')!.fire('click');
        const first = box.querySelector('.field-edit [aria-label="Title"]')!;
        first.value = 'Water bill for November, paid';
        await first.fire('input');
        const held = page.hold('matter_edit');
        await first.parent!.fire('submit');
        await held.reached;
        const cancel = first.parent!.querySelectorAll('button').find((button) => button.textContent === 'Cancel')!;
        await cancel.fire('click');
        await box.querySelector('button[aria-label="Edit title"]')!.fire('click');
        const again = box.querySelector('.field-edit [aria-label="Title"]')!;
        again.value = 'Water bill for November, paid';
        await again.fire('input');
        held.release();
        await eventually(async () => (await now(id)).title === 'Water bill for November, paid', 'the title saved');
        await page.idle();
        const open = box.querySelector('.field-edit [aria-label="Title"]');
        assert.ok(open !== null, 'the draft begun afresh is still open');
        assert.equal(open.value, 'Water bill for November, paid');
        assert.equal(noteOf(box), null, 'the save was this page own, one version on');
      });
    }
    // A title draft begun before someone else changed the matter. The person
    // sends the title the matter already has, and types more while it is on
    // its way. The save changed nothing, so the control still says so.
    {
      const id = own.brief.matters.registration!;
      await withPage(`#/matter/${id}`, { wide: false, on: own }, async (page) => {
        const box = q(page, '[data-matter]');
        await page.until(() => box.getAttribute('data-shows') === id, "the matter's page");
        const title = (await now(id)).title;
        await box.querySelector('button[aria-label="Edit title"]')!.fire('click');
        const control = (): PageNode => box.querySelector('.field-edit [aria-label="Title"]')!;
        control().value = 'Renew the trailer plates';
        await control().fire('input');
        const matter = await now(id);
        assert.equal((await own.atCommandLine.call('matter_edit', { matter: id, version: matter.version, notes: 'Changed elsewhere.' })).result, 'changed');
        page.go(`#/matter/${id}?again=1`);
        await page.until(() => noteOf(box) === NOTE, 'the control says the matter changed');
        control().value = title;
        await control().fire('input');
        const held = page.hold('matter_edit');
        await control().parent!.fire('submit');
        await held.reached;
        control().value = `${title}, online`;
        await control().fire('input');
        held.release();
        await page.idle();
        assert.equal(control().value, `${title}, online`);
        assert.equal(noteOf(box), NOTE, 'a save that changed nothing leaves the draft as begun');
      });
    }
  } finally {
    await own.close();
  }
});

for (const scenario of ['refused', 'unconfirmed', 'cancelled', 'untouched'] as const) {
  test(`a delayed Notes save reports its outcome to the draft it was sent from: ${scenario}`, async () => {
    const own = await startBriefInstall();
    const id = own.brief.matters.water!;
    const read = async () => (await own.atCommandLine.call('matter_get', { matter: id })).matter as Matter;
    const sent = 'First synthetic note';
    try {
      await withPage(`#/matter/${id}`, { wide: false, on: own }, async (page) => {
        const box = q(page, '[data-matter]');
        await page.until(() => box.querySelector('.brief-done') !== null, 'the matter');
        await box.querySelector('.brief-done')!.fire('click');
        await page.idle();
        const before = await read();
        const undo = q(page, '[data-notice-undo]');
        const notice = q(page, '[data-notice-text]').textContent;
        assert.equal(undo.hidden, false);
        assert.equal(before.state, 'done');
        const field = () => box.querySelector('.field-edit [aria-label="Notes"]')!;
        const cancel = () => field().parent!.querySelector('button[type="button"]')!;
        const feedback = () => field().parent!.querySelector('[data-field-feedback]');
        const saves = () => page.requests.filter(({ operation }) => operation === 'matter_edit').map(({ input }) =>
          input as { matter: string; request_id: string; notes: string; version: number });
        const unconfirmed = scenario === 'unconfirmed';
        if (unconfirmed) {
          // The original edit lands. Neither of its two answers confirms it to the page.
          page.rewrite('matter_edit', unavailableMatterReply, { times: 2 });
        } else {
          page.rewrite('matter_edit', () => ({ result: 'invalid_input', description: 'The sample note was refused.' }), { unsent: true });
        }
        const moveToCancel = scenario === 'refused';
        const restored: unknown[][] = [];
        if (moveToCancel) {
          const dom = page.document as PageNode & { createElement(tag: string): PageNode };
          const create = dom.createElement.bind(dom);
          dom.createElement = (tag) => {
            const node = create(tag);
            if (tag === 'textarea') Object.assign(node, { setSelectionRange: (...range: unknown[]) => restored.push(range) });
            return node;
          };
        }
        await typeNotes(box, sent);
        assert.equal(field().parent!.textContent, 'SaveCancel', 'an editor with no note or feedback renders only its controls');
        const held = page.hold('matter_edit');
        let newer = 'First synthetic note, with a second thought';
        try {
          await field().parent!.fire('submit');
          await held.reached;
          assert.equal(field().parent!.querySelector('[data-matter-save]')!.textContent, 'Saving…');
          assert.equal(saves().length, 1);
          if (scenario === 'untouched') {
            await cancel().fire('click');
            await box.querySelector('[aria-label="Edit notes"]')!.fire('click');
            newer = before.notes;
          } else if (scenario === 'cancelled') {
            await cancel().fire('click');
            await typeNotes(box, sent);
            const reopened = field();
            // Start the same words again while the original save and Undo are
            // both outstanding. Only the original submission owns its reply.
            await cancel().fire('click');
            await typeNotes(box, sent);
            assert.notEqual(field(), reopened);
            assert.equal(undo.hidden, false);
            assert.equal(feedback(), null);
            assert.equal(saves().length, 1);
            newer = sent;
          } else {
            field().value = newer;
            await field().fire('input');
          }
          if (moveToCancel) {
            Object.assign(field(), { selectionStart: 6, selectionEnd: 12, selectionDirection: 'backward' });
            cancel().focus();
          } else field().focus();
        } finally {
          held.release();
        }
        await page.idle();
        assert.equal(field().value, newer);
        assert.equal(page.document.activeElement, moveToCancel ? cancel() : field());
        if (moveToCancel) assert.deepEqual(restored, [[6, 12, 'backward']], 'the inactive Notes selection survives the refusal');
        assert.equal(field().parent!.querySelector('[data-matter-save]')!.textContent, 'Save');
        assert.equal(q(page, '[data-notice-text]').textContent, notice);
        assert.equal(undo.hidden, false, 'the field feedback leaves the original Undo available');
        assert.equal(saves().length, unconfirmed ? 2 : 1, 'only the earlier text was sent');
        assert.equal(saves()[0]!.notes, sent);
        if (unconfirmed) assert.deepEqual(saves()[1], saves()[0], 'the unavailable attempt retried the same request');
        const settled = await read();
        assert.equal(settled.version, before.version + Number(unconfirmed));
        assert.equal(settled.notes, unconfirmed ? sent : before.notes);
        if (scenario === 'cancelled' || scenario === 'untouched') {
          assert.equal(feedback(), null, 'the old refusal never attaches to the replacement draft');
          assert.equal(field().parent!.textContent, 'SaveCancel', 'the fresh editor has no stray message text');
          if (scenario === 'untouched') {
            field().value += 'X';
            await field().fire('input');
            await field().parent!.fire('submit');
            await page.idle();
            assert.equal((await read()).notes, newer + 'X');
            assert.equal(saves().length, 2);
            assert.notEqual(saves()[0]!.request_id, saves()[1]!.request_id);
          }
          return;
        }
        const outcome = unconfirmed ? /last save is unconfirmed/i : /previous save was refused/i;
        assert.equal(feedback()?.getAttribute('role'), 'status');
        assert.match(feedback()!.textContent, outcome);
        const messages = field().parent!.querySelector('.field-messages')!;
        assert.equal(messages.children[0], feedback(), 'the earlier save result is visible before the general draft warning');
        if (unconfirmed) assert.match(messages.textContent, /This matter changed while you were typing/);
        if (!unconfirmed) assert.match(feedback()!.textContent, /The sample note was refused\./);
        newer += '.';
        field().value = newer;
        await field().fire('input');
        assert.match(feedback()!.textContent, outcome, 'typing more still leaves the earlier outcome available');
        assert.equal(saves().length, unconfirmed ? 2 : 1);
        await field().parent!.fire('submit');
        await page.idle();
        assert.equal(box.querySelector('[data-field-feedback]'), null);
        assert.equal(box.querySelector('.field-edit [aria-label="Notes"]'), null);
        assert.equal(saves().length, unconfirmed ? 3 : 2);
        assert.notEqual(saves().at(-1)!.request_id, saves()[0]!.request_id);
        assert.equal(saves().at(-1)!.notes, newer);
        assert.equal((await read()).notes, newer);
      });
    } finally {
      await own.close();
    }
  });
}

test("Undo on this page moves what is typed on across its own one change, so it says nothing changed while it was typed", async () => {
  const own = await startBriefInstall();
  try {
    const id = own.brief.matters.sealant!;
    await withPage(`#/matter/${id}`, { wide: false, on: own }, async (page) => {
      const box = q(page, '[data-matter]');
      await page.until(() => box.getAttribute('data-shows') === id, "the matter's page");
      await typeNotes(box, 'Two gallons of clear');
      await box.querySelector('.state-row button')!.fire('click');
      await page.until(() => q(page, '[data-notice-text]').textContent.startsWith('Done:'), 'the Done notice');
      await page.idle();
      assert.equal(noteOf(box), null, 'Done is this page own change');
      await q(page, '[data-notice-undo]').fire('click');
      await page.until(() => box.querySelector('.state-row button')?.textContent === 'Done', 'the matter back on the Brief');
      await page.idle();
      assert.equal(noteOf(box), null, 'Undo is this page own change too');
      assert.equal(box.querySelector('.field-edit [aria-label="Notes"]')!.value, 'Two gallons of clear');
    });
  } finally {
    await own.close();
  }
});

test("a Source answer goes to the matter it was asked for: kept across a redraw of that matter, and no notice of it over another matter", async () => {
  const mail = await mailBrief();
  try {
    const shown = await briefNow(mail);
    const fence = shown.find((one) => one.matter.title === 'Deposit for the Ferrant fence')!;
    const other = shown.find((one) => one.matter.id !== fence.matter.id)!;
    const got = await mail.atCommandLine.call('matter_get', { matter: fence.matter.id });
    const messages = got.messages as { message: string; link: string }[];
    const database = await mail.install.database();
    await withPage(`#/matter/${fence.matter.id}`, { wide: true, on: mail }, async (page) => {
      const box = q(page, '[data-panel-matter]');
      await page.until(() => box.getAttribute('data-shows') === fence.matter.id, 'the matter');
      const sourceOf = (link: string): PageNode => box.querySelector(`[data-message-source="${link}"]`)!;

      // Source pressed, and while its answer is on its way the matter is
      // drawn again. The answer goes to the Source as it is drawn now.
      const held = page.hold('source_open');
      const pressed = sourceOf(messages[0]!.link).querySelector('button')!.fire('click');
      await held.reached;
      const drawings = box.replaced;
      page.go(`#/matter/${fence.matter.id}?again=1`);
      await page.until(() => box.replaced > drawings && box.getAttribute('data-shows') === fence.matter.id, 'the matter drawn again');
      held.release();
      await pressed;
      await page.idle();
      assert.equal(sourceOf(messages[0]!.link).querySelector('a')?.textContent, 'Open in Gmail', 'the answer reached the Source drawn now');

      // The source no longer has the other message. Source draws the matter
      // again; while that draw is on its way another matter is selected. No
      // notice about the first matter is given over the second.
      await database.prepare("UPDATE sources_messages SET reachable = 'gone' WHERE id = ?").bind(messages[1]!.message).run();
      const redraw = page.hold('matter_get');
      const gone = sourceOf(messages[1]!.link).querySelector('button')!.fire('click');
      await redraw.reached;
      page.go(`#/matter/${other.matter.id}`);
      await page.until(() => box.getAttribute('data-shows') === other.matter.id, 'the other matter');
      redraw.release();
      await gone;
      await page.idle();
      assert.equal(q(page, '[data-notice]').hidden, true, 'no notice about the first matter');
      assert.equal(q(page, '[data-notice-text]').textContent, '');
      assert.equal(box.getAttribute('data-shows'), other.matter.id);
    });
  } finally {
    await mail.close();
  }
});

// ---------------------------------------------------------------------------
// An answer that arrives after the screen has moved on is let go.

test("a field's save on its way is not sent again: Save waits for it, and what is typed meanwhile is kept", async () => {
  const own = await startBriefInstall();
  const now = async (id: string): Promise<Matter> => (await own.atCommandLine.call('matter_get', { matter: id })).matter as Matter;
  try {
    const id = own.brief.matters.water!;
    await withPage(`#/matter/${id}`, { wide: false, on: own }, async (page) => {
      const box = q(page, '[data-matter]');
      await page.until(() => box.getAttribute('data-shows') === id, "the matter's page");
      const control = (): PageNode | null => box.querySelector('.field-edit [aria-label="Notes"]');
      const saveButton = (): PageNode => control()!.parent!.querySelector('button[type="submit"]')!;
      await box.querySelector('button[aria-label="Edit notes"]')!.fire('click');
      control()!.value = 'Ring the yard';
      await control()!.fire('input');
      const held = page.hold('matter_edit');
      await control()!.parent!.fire('submit');
      await held.reached;
      assert.equal(saveButton().hasAttribute('disabled') || (saveButton() as unknown as { disabled?: boolean }).disabled === true, true, 'Save looks busy at once');
      assert.equal(saveButton().textContent, 'Saving…');
      // The page is drawn again while the save is on its way: Save still waits.
      const drawings = box.replaced;
      page.go(`#/matter/${id}?again=1`);
      await page.until(() => box.replaced > drawings && control() !== null, 'the page drawn again');
      assert.equal(saveButton().hasAttribute('disabled'), true, 'Save waits for the save on its way');
      assert.equal(saveButton().textContent, 'Saving…');
      // Sent again, it sends nothing.
      control()!.value = 'Pay by card';
      await control()!.fire('input');
      const sent = page.sent();
      await control()!.parent!.fire('submit');
      assert.equal(page.sent(), sent, 'a second save is not sent while one is on its way');
      held.release();
      await page.until(() => control() !== null && !saveButton().hasAttribute('disabled'), 'Save ready again');
      await page.idle();
      assert.equal((await now(id)).notes, 'Ring the yard');
      assert.equal(control()!.value, 'Pay by card', 'what was typed meanwhile is kept');
      assert.equal(noteOf(box), null, 'the save was this page own');
    });
  } finally {
    await own.close();
  }
});

test('a new sign-in in the same tab is a new session: a Source answer and a new agent token asked for in the old one are let go', async () => {
  const mail = await mailBrief();
  try {
    const fence = (await briefNow(mail)).find((one) => one.matter.title === 'Deposit for the Ferrant fence')!;
    await withPage(`#/matter/${fence.matter.id}`, { wide: true, on: mail, keepCookies: true }, async (page) => {
      const box = q(page, '[data-panel-matter]');
      await page.until(() => box.getAttribute('data-shows') === fence.matter.id, 'the matter');
      // A Source asked, and a new agent made, in the first session; both
      // answers held.
      const source = page.hold('source_open');
      const pressed = box.querySelector('[data-message-source] button')!.fire('click');
      await source.reached;
      const agent = await openNewAgent(page);
      agent.querySelector('input[name="name"]')!.value = 'first-session-agent';
      const made = page.hold('agent_create');
      await agent.fire('submit');
      await made.reached;
      // The person signs in again in this tab: a new session.
      const signIn = q(page, 'form[data-operation="sign_in"]');
      signIn.querySelector('input[name="password"]')!.value = mail.password;
      await signIn.fire('submit');
      await page.until(() => signIn.querySelector('output')!.textContent.includes('signed_in'), 'the new sign-in');
      // The same matter, opened again in the new session.
      page.go(`#/matter/${fence.matter.id}`);
      await page.until(() => box.getAttribute('data-shows') === fence.matter.id && box.querySelector('[data-message-source] button') !== null, 'the matter in the new session');
      source.release();
      made.release();
      await pressed;
      await page.idle();
      assert.equal(box.querySelectorAll('[data-message-source] a').length, 0, 'the first session Source answer opened nothing');
      assert.equal(agent.querySelector('output')!.children.length, 0, "the first session new agent's answer is not shown");
      assert.equal(q(page, '[data-agent-token]').textContent, '', 'the dialog token box is empty');
      assert.equal(page.document.textContent.includes('"token"'), false, 'no token anywhere on the page');
    });
  } finally {
    await mail.close();
  }
});

test("a Source check and a redraw of its matter may finish in either order, beside the grid and on a phone: the answer shows, and a check on its way is not sent again", async () => {
  const mail = await mailBrief();
  try {
    const fence = (await briefNow(mail)).find((one) => one.matter.title === 'Deposit for the Ferrant fence')!;
    const messages = (await mail.atCommandLine.call('matter_get', { matter: fence.matter.id })).messages as { message: string; link: string }[];
    for (const [wide, selector] of [
      [true, '[data-panel-matter]'],
      [false, '[data-matter]'],
    ] as const) {
      await withPage(`#/matter/${fence.matter.id}`, { wide, on: mail }, async (page) => {
        const box = q(page, selector);
        await page.until(() => box.getAttribute('data-shows') === fence.matter.id, 'the matter');
        const place = (link: string): PageNode => box.querySelector(`[data-message-source="${link}"]`)!;
        let again = 0;

        // The redraw finishes first, the answer last.
        {
          const { link } = messages[0]!;
          const asked = page.hold('source_open');
          const pressed = place(link).querySelector('button')!.fire('click');
          await asked.reached;
          again += 1;
          const drawings = box.replaced;
          page.go(`#/matter/${fence.matter.id}?again=${again}`);
          await page.until(() => box.replaced > drawings && box.getAttribute('data-shows') === fence.matter.id, 'the matter drawn again');
          // The check is still on its way, and the Source drawn now says so.
          const button = place(link).querySelector('button')!;
          assert.equal(button.hasAttribute('disabled'), true, `${wide ? 'wide' : 'phone'}: Source waits for its check`);
          const sent = page.sent();
          await button.fire('click');
          assert.equal(page.sent(), sent, `${wide ? 'wide' : 'phone'}: a second check is not sent`);
          asked.release();
          await pressed;
          await page.idle();
          assert.equal(place(link).querySelector('a')?.textContent, 'Open in Gmail', `${wide ? 'wide' : 'phone'}: answer last`);
        }

        // The answer comes first, while a redraw of the matter is on its way,
        // and the redraw finishes last.
        {
          const { link } = messages[1]!;
          const asked = page.hold('source_open');
          const pressed = place(link).querySelector('button')!.fire('click');
          await asked.reached;
          const redraw = page.hold('matter_get');
          again += 1;
          page.go(`#/matter/${fence.matter.id}?again=${again}`);
          await redraw.reached;
          asked.release();
          await pressed;
          const drawings = box.replaced;
          redraw.release();
          await page.until(() => box.replaced > drawings, 'the redraw drawn');
          await page.idle();
          assert.equal(place(link).querySelector('a')?.textContent, 'Open in Gmail', `${wide ? 'wide' : 'phone'}: redraw last`);
          // The first message's answer is kept too.
          assert.equal(place(messages[0]!.link).querySelector('a')?.textContent, 'Open in Gmail');
        }

        // Once no matter is shown, what was found is let go: the matter
        // opened again offers Source afresh.
        page.go('#/');
        await page.until(() => box.getAttribute('data-shows') === '', 'no matter shown');
        page.go(`#/matter/${fence.matter.id}`);
        await page.until(() => box.getAttribute('data-shows') === fence.matter.id, 'the matter again');
        await page.idle();
        for (const { link } of messages) {
          assert.equal(place(link).querySelector('a'), null, `${wide ? 'wide' : 'phone'}: nothing kept from before`);
          assert.ok(place(link).querySelector('button') !== null);
        }
      });
    }
  } finally {
    await mail.close();
  }
});

test("a Source answer shows on the box on screen now, after the screen crosses the wide line either way, whichever finishes first", async () => {
  const mail = await mailBrief();
  try {
    const fence = (await briefNow(mail)).find((one) => one.matter.title === 'Deposit for the Ferrant fence')!;
    const messages = (await mail.atCommandLine.call('matter_get', { matter: fence.matter.id })).messages as { message: string; link: string }[];
    for (const startWide of [true, false]) {
      // The page's width is read from `screen.wide` each time the script asks.
      const screen = { wide: startWide, on: mail };
      const way = startWide ? 'wide to phone' : 'phone to wide';
      await withPage(`#/matter/${fence.matter.id}`, screen, async (page) => {
        const boxOf = (wide: boolean): PageNode => q(page, wide ? '[data-panel-matter]' : '[data-matter]');
        await page.until(() => boxOf(startWide).getAttribute('data-shows') === fence.matter.id, 'the matter');
        // The screen crosses the wide line, and the browser tells the page by
        // its media queries.
        const cross = (): Promise<void> => {
          screen.wide = !screen.wide;
          return page.mediaChanged();
        };

        // The other box finishes drawing first, the answer last.
        {
          const { link } = messages[0]!;
          const asked = page.hold('source_open');
          const pressed = boxOf(screen.wide).querySelector(`[data-message-source="${link}"] button`)!.fire('click');
          await asked.reached;
          await cross();
          const now = boxOf(screen.wide);
          await page.until(() => now.getAttribute('data-shows') === fence.matter.id, 'the matter in the other box');
          asked.release();
          await pressed;
          await page.idle();
          assert.equal(now.querySelector(`[data-message-source="${link}"] a`)?.textContent, 'Open in Gmail', `${way}: answer last`);
        }

        // The answer first, while the other box is still on its way, which finishes last.
        {
          const { link } = messages[1]!;
          const asked = page.hold('source_open');
          const pressed = boxOf(screen.wide).querySelector(`[data-message-source="${link}"] button`)!.fire('click');
          await asked.reached;
          const redraw = page.hold('matter_get');
          const crossed = cross();
          await redraw.reached;
          asked.release();
          await pressed;
          redraw.release();
          await crossed;
          const now = boxOf(screen.wide);
          await page.until(() => now.getAttribute('data-shows') === fence.matter.id, 'the matter in the other box');
          await page.idle();
          assert.equal(now.querySelector(`[data-message-source="${link}"] a`)?.textContent, 'Open in Gmail', `${way}: redraw last`);
        }
      });
    }
  } finally {
    await mail.close();
  }
});

// A wait longer than the 8 seconds after which a form could once be sent again.
const PAST_ANY_LIMIT = 9_000;
const SIGN_IN_STEP = '#/start?signin=1';

test('the New agent dialog only creates on submit and forgets the token when it closes', async () => {
  const own = await startBriefInstall();
  try {
    await withPage('#/settings', { wide: true, on: own }, async (page) => {
      await page.idle();
      const dialog = q(page, '[data-agent-dialog]');
      const sent = page.sent();
      let form = await openNewAgent(page);
      form.querySelector('input[name="name"]')!.value = 'cancelled-agent';
      await q(page, '[data-agent-cancel]').fire('click');
      assert.equal(dialog.open, false);
      assert.equal(page.sent(), sent, 'Cancel sent nothing');
      form = await openNewAgent(page);
      assert.equal(form.querySelector('input[name="name"]')!.value, '', 'a fresh form');
      await dialog.fire('cancel');
      assert.equal(dialog.open, false);
      assert.equal(page.sent(), sent, 'Escape sent nothing');

      form = await openNewAgent(page);
      form.querySelector('input[name="name"]')!.value = 'new-reader';
      await form.fire('submit');
      await page.until(() => !q(page, '[data-agent-created]').hidden, 'the token in the same dialog');
      assert.equal(dialog.open, true);
      assert.equal(form.hidden, true);
      assert.ok(q(page, '[data-agent-token]').textContent.length > 10);
      await page.until(() => q(page, '[data-agents]').textContent.includes('new-reader'), 'the new agent in the list');
      await q(page, '[data-agent-done]').fire('click');
      assert.equal(dialog.open, false);
      assert.equal(q(page, '[data-agent-token]').textContent, '', 'the token was removed from the DOM');
      await openNewAgent(page);
      assert.equal(q(page, '[data-agent-created]').hidden, true);
      assert.equal(q(page, '[data-agent-token]').textContent, '', 'reopening gives a fresh form');
      await q(page, '[data-agent-cancel]').fire('click');

      form = await openNewAgent(page);
      form.querySelector('input[name="name"]')!.value = 'another-reader';
      await form.fire('submit');
      await page.until(() => !q(page, '[data-agent-created]').hidden, 'another token');
      const signOut = q(page, 'form[data-operation="sign_out"]');
      await signOut.fire('submit');
      await page.until(() => signOut.querySelector('output')!.textContent.includes('signed_out'), 'the session ended');
      assert.equal(dialog.open, false);
      assert.equal(q(page, '[data-agent-token]').textContent, '', 'ending the session cleared the open token');
    });
  } finally {
    await own.close();
  }
});

// Deliver close explicitly here to test how the app handles an already
// closed dialog, including cleanup and a late token. Native Escape and Back
// behavior requires a real browser. The stand-in has no close-request rules.
test('a browser-closed agent dialog clears idle fields and reopens once for a pending token', async () => {
  const own = await startBriefInstall();
  try {
    await withPage('#/settings', { wide: true, on: own }, async (page) => {
      const dialog = q(page, '[data-agent-dialog]');
      const token = q(page, '[data-agent-token]');
      const form = await openNewAgent(page);
      const name = form.querySelector('input[name="name"]')!;
      const browserClose = async () => {
        dialog.close();
        await dialog.fire('close');
      };
      name.value = 'discarded-reader';
      await browserClose();
      assert.equal(name.value, '', 'a native close discards idle fields');
      await openNewAgent(page);

      name.value = 'late-reader';
      const held = page.hold('agent_create');
      try {
        await form.fire('submit');
        await held.reached;
        await browserClose();
        assert.equal(form.querySelector('output')!.textContent, screenScript.WAITING_LINE);
        assert.equal(token.textContent, '');
      } finally {
        held.release();
      }
      await page.until(() => dialog.open && token.textContent !== '', 'the closed dialog reopened for its token');
      const shown = token.textContent;
      await browserClose();
      assert.equal(token.textContent, '', 'a native close clears a shown token');
      assert.equal(page.document.textContent.includes(shown), false);
      await page.idle();
      assert.equal(dialog.open, false, 'the token is shown only once');
      await openNewAgent(page);
      assert.equal(form.hidden, false);
      assert.equal(name.value, '');
      assert.equal(token.textContent, '');
    });
  } finally {
    await own.close();
  }
});

test('an agent creation keeps its request and shows its token across views', async () => {
  const own = await startBriefInstall();
  try {
    await withPage('#/settings', { wide: true, on: own }, async (page) => {
      const requestIds: string[] = [];
      const holdCreate = () => page.hold('agent_create', 10_000, (input) => {
        requestIds.push(String(input.request_id));
        return true;
      });
      const list = async () => (await own.onScreen.call('agent_list')).agents as { name: string }[];
      const before = (await list()).length;
      const dialog = q(page, '[data-agent-dialog]');
      const token = q(page, '[data-agent-token]');
      const form = await openNewAgent(page);
      const name = q(page, 'form[data-agent-create] input[name="name"]');
      const first = holdCreate();
      name.value = 'across-views';
      await form.fire('submit');
      await first.reached;
      try {
        const requestId = form.getAttribute('data-request-id');
        assert.ok(requestId);
        assert.equal(requestId, requestIds[0]);
        page.go('#/held');
        await page.until(() => !q(page, '[data-view="held"]').hidden, 'the Held view behind the dialog');
        await dialog.fire('cancel');
        assert.equal(dialog.open, true);
        assert.equal(form.getAttribute('data-request-id'), requestId);
        assert.equal(form.querySelector('output')!.textContent, screenScript.WAITING_LINE);
      } finally {
        first.release();
      }
      await page.until(() => !q(page, '[data-agent-created]').hidden, 'the token on the Held view');
      assert.equal(dialog.open, true);
      const firstToken = token.textContent;
      assert.ok(firstToken.length > 10);
      assert.equal(token.getAttribute('tabindex'), '0');
      assert.equal(form.hidden, true);
      page.go('#/settings');
      await page.until(() => q(page, '[data-agents]').textContent.includes('across-views'), 'Settings redrawn under the dialog');
      await page.idle();
      assert.equal(token.textContent, firstToken);
      const sent = page.sent();
      await form.fire('submit');
      assert.equal(page.sent(), sent, 'the token view cannot submit again');
      assert.equal((await list()).length, before + 1);
      await q(page, '[data-agent-done]').fire('click');
      assert.equal(token.textContent, '');
      await openNewAgent(page);
      assert.equal(name.value, '');
      assert.equal((await list()).length, before + 1, 'Done and New agent send nothing');

      const second = holdCreate();
      name.value = 'another-request';
      await form.fire('submit');
      await second.reached;
      second.release();
      await page.until(() => token.textContent !== '', 'the explicitly requested second token');
      assert.notEqual(token.textContent, firstToken);
      assert.equal(requestIds.length, 2);
      assert.notEqual(requestIds[0], requestIds[1]);
      const agents = await list();
      assert.equal(agents.length, before + 2);
      assert.equal(agents.filter((agent) => agent.name === 'across-views').length, 1);
      assert.equal(agents.filter((agent) => agent.name === 'another-request').length, 1);
    });
  } finally {
    await own.close();
  }
});

test('the open New agent dialog reports a refusal and an unanswered request after navigation', async () => {
  const own = await startBriefInstall();
  try {
    await withPage('#/settings', { wide: true, on: own }, async (page) => {
      const dialog = q(page, '[data-agent-dialog]');
      const form = await openNewAgent(page);
      const output = form.querySelector('output')!;
      form.querySelector('input[name="name"]')!.value = 'refused-agent';
      page.rewrite('agent_create', () => ({ result: 'name_taken', description: 'That name is already in use.' }), { unsent: true });
      const refused = page.hold('agent_create', 10_000);
      await form.fire('submit');
      await refused.reached;
      try {
        page.go('#/held');
        await page.until(() => !q(page, '[data-view="held"]').hidden, 'the Held view');
      } finally {
        refused.release();
      }
      await page.until(() => output.textContent.includes('That name is already in use.'), 'the refusal in the dialog');
      assert.equal(dialog.open, true);
      assert.equal(form.hidden, false);
      assert.equal(form.getAttribute('data-request-id'), '');
      page.rewrite('agent_create', () => { throw new Error('The test install did not answer.'); }, { unsent: true });
      await form.fire('submit');
      await page.until(() => output.textContent.includes('The install did not answer.'), 'the missing answer in the same dialog');
      assert.equal(dialog.open, true);
      assert.equal(form.hidden, false);
      assert.ok(form.getAttribute('data-request-id'), 'retry keeps the unanswered request ID');
      assert.equal(q(page, '[data-agent-token]').textContent, '');
    });
  } finally {
    await own.close();
  }
});

test("a form on its way is not sent again until it is answered, however long that takes, so a new agent's token is always shown; and a request that fails frees the form", async () => {
  const own = await startBriefInstall();
  try {
    await withPage('#/settings', { wide: true, on: own }, async (page) => {
      // A new agent: the form waits, and a second send sends nothing.
      const agent = await openNewAgent(page);
      agent.querySelector('input[name="name"]')!.value = 'busy-agent';
      const made = page.hold('agent_create');
      await agent.fire('submit');
      await made.reached;
      assert.equal(agent.getAttribute('aria-busy'), 'true', 'the form waits for its answer');
      assert.equal(agent.querySelector('output')!.textContent, screenScript.WAITING_LINE, 'it says so, and that the page can be loaded again');
      // Long after, it is still waiting, and a second send sends nothing.
      await new Promise((resolve) => setTimeout(resolve, PAST_ANY_LIMIT));
      assert.equal(agent.getAttribute('aria-busy'), 'true', 'still waiting');
      const sent = page.sent();
      await agent.fire('submit');
      assert.equal(page.sent(), sent, 'a form on its way is not sent again');
      made.release();
      await page.until(() => !q(page, '[data-agent-created]').hidden, "the new agent's answer");
      assert.equal(agent.getAttribute('aria-busy'), 'false');
      assert.ok(q(page, '[data-agent-token]').textContent.length > 10, 'the token is shown');

      await page.idle();
    });

    // A request that fails frees the form, with a plain line: the install
    // goes away while the form is on its way.
    const gone = await startBriefInstall();
    let closed = false;
    try {
      await withPage('#/settings', { wide: true, on: gone }, async (page) => {
        const list = q(page, 'form[data-operation="activity_list"]');
        const held = page.hold('activity_list');
        await list.fire('submit');
        await held.reached;
        assert.equal(list.getAttribute('aria-busy'), 'true');
        held.release();
        await page.until(() => list.getAttribute('aria-busy') === 'false', 'the form free again');
        await gone.close();
        closed = true;
        await list.fire('submit');
        await page.until(() => list.querySelector('output')!.textContent.includes('The install did not answer.'), 'the plain line for a request that failed');
        assert.equal(list.getAttribute('aria-busy'), 'false', 'a request that fails frees the form');
      });
    } finally {
      if (!closed) {
        await gone.close();
      }
    }

    // A save refused as changed, answered after another matter is selected,
    // gives no notice over it.
    const [first, second] = [own.brief.matters.lumber!, own.brief.matters.water!];
    await withPage(`#/matter/${first}`, { wide: true, on: own }, async (page) => {
      const panel = q(page, '[data-panel-matter]');
      await page.until(() => panel.getAttribute('data-shows') === first, 'the first matter');
      await typeNotes(panel, 'Ring the yard');
      const matter = (await own.atCommandLine.call('matter_get', { matter: first })).matter as Matter;
      assert.equal((await own.atCommandLine.call('matter_edit', { matter: first, version: matter.version, title: `${matter.title}, edited elsewhere` })).result, 'changed');
      const held = page.hold('matter_edit');
      await panel.querySelector('.field-edit [aria-label="Notes"]')!.parent!.fire('submit');
      await held.reached;
      page.go(`#/matter/${second}`);
      await page.until(() => panel.getAttribute('data-shows') === second, 'the second matter');
      held.release();
      await page.idle();
      assert.equal(q(page, '[data-notice]').hidden, true, 'no notice about the first matter over the second');
    });
  } finally {
    await own.close();
  }
});

test('only one form that can change the session is on its way at a time, so a sign-out is never overtaken by a sign-in still on its way', async () => {
  const mail = await mailBrief();
  try {
    await withPage('#/settings', { wide: true, on: mail, keepCookies: true }, async (page) => {
      // The page is let finish opening first. Signing in replaces the session,
      // and a read still out from the opening, answered after that, is not
      // signed in and would clear the screen before this sign-in is shown.
      await page.idle();
      const signIn = q(page, 'form[data-operation="sign_in"]');
      const signOut = q(page, 'form[data-operation="sign_out"]');
      signIn.querySelector('input[name="password"]')!.value = mail.password;
      const held = page.hold('sign_in');
      await signIn.fire('submit');
      await held.reached;
      // While the sign-in is on its way, no form that changes the session is sent.
      for (const form of page.document.querySelectorAll('[data-view="settings"] form')) {
        if (['sign_in', 'sign_out', 'password_set'].includes(form.getAttribute('data-operation')!)) {
          assert.equal(form.getAttribute('aria-busy'), 'true', `${form.getAttribute('data-operation')} waits`);
        }
      }
      // Long after, the sign-in is still on its way, and the sign-out is not sent.
      await new Promise((resolve) => setTimeout(resolve, PAST_ANY_LIMIT));
      assert.equal(signOut.getAttribute('aria-busy'), 'true', 'the sign-out still waits');
      const sent = page.sent();
      await signOut.fire('submit');
      assert.equal(page.sent(), sent, 'the sign-out is not sent while the sign-in is on its way');
      held.release();
      await page.until(() => signIn.querySelector('output')!.textContent.includes('signed_in'), 'the sign-in');
      // The Brief the sign-in opens is answered before the sign-out is sent.
      await page.idle();
      // Then the sign-out, and the session it ended stays ended: the next
      // load is answered that no one is signed in.
      assert.equal(signOut.getAttribute('aria-busy'), 'false', 'the sign-out ready');
      await signOut.fire('submit');
      await page.until(() => signOut.querySelector('output')!.textContent.includes('signed_out'), 'the sign-out');
      // The sign-in already went to the Brief, so the Brief is asked for again at an address of its own.
      page.go('#/?again=1');
      await page.until(() => !q(page, '[data-view="start"]').hidden && !q(page, '[data-step="signin"]').hidden && page.document.querySelectorAll('.fallback-row').length === 0, 'sent to sign in');
      await page.idle();
      assert.equal((await mail.onScreen.call('brief_list')).result, 'not_signed_in', 'the cookie the page holds has no session');
    });
  } finally {
    await mail.close();
  }
});

// ---------------------------------------------------------------------------
// The first-run walk, from an empty install.

const inWalk = (page: StandInPage, step: string): boolean => !q(page, '[data-view="start"]').hidden && !q(page, `[data-step="${step}"]`).hidden;
const walkForm = (page: StandInPage, operation: string): PageNode => q(page, `[data-view="start"] form[data-operation="${operation}"]`);
const stepLine = (page: StandInPage, step: string): string => page.document.querySelector(`[data-walk-step="${step}"] .settings-description`)?.textContent ?? '';

test('from an empty install the walk sets the password with the set-up code, says what each step has, and finds a skipped step again', async () => {
  const empty = await startInstall();
  try {
    // The walk's first step, opened at its own address, asks the install nothing.
    await withPage(SIGN_IN_STEP, { wide: false, on: { install: empty, onScreen: screen(empty) } }, async (page) => {
      await page.until(() => inWalk(page, 'signin'), "the walk's first step at its own address");
      await page.idle();
      assert.equal(page.sent(), 0, 'the first step asks the install nothing');
    });
    const on = { install: empty, onScreen: screen(empty) };
    await withPage('#/', { wide: true, on, keepCookies: true }, async (page) => {
      // No one is signed in: the Brief sends the person to the walk's first
      // step, which offers the first password and signing in.
      await page.until(() => inWalk(page, 'signin'), "the walk's first step");
      assert.ok(walkForm(page, 'sign_in'), 'it offers signing in');

      // The first password, with the set-up code, then the next step.
      const first = walkForm(page, 'password_set');
      first.querySelector('input[name="code"]')!.value = empty.setupCode;
      first.querySelector('input[name="password"]')!.value = madeUp('a-long-password');
      await first.fire('submit');
      await page.until(() => inWalk(page, 'mailbox'), 'the mailbox step');
      // The return address, made as Mailboxes makes it: the page's own address and Google's return path.
      assert.ok(q(page, '[data-start-return]').textContent.endsWith('/connect/google'));
      // It goes to Mailboxes, where a connection starts behind its notice, or on.
      const links = page.document.querySelectorAll('[data-step="mailbox"] a').map((link) => link.getAttribute('href'));
      assert.ok(links.includes('#/accounts') && links.includes('#/start/agent'));

      // What is set up: nothing yet, each step said so.
      page.go('#/start');
      await page.until(() => stepLine(page, 'lanes') !== '', 'the steps');
      assert.deepEqual(['mailbox', 'agent', 'lanes'].map((step) => stepLine(page, step)), ['No mailbox is connected yet.', 'No agent is made yet.', 'No lanes are picked yet.']);
      assert.match(stepLine(page, 'sorting'), /^To sort: 0\. Held: 0\./);

      // An agent, made from the walk: its token is shown once, and the bridge's command names this install.
      assert.match(q(page, '[data-step="agent"] .settings-section-note').textContent, /It is shown once\./);
      page.go('#/start/agent');
      await page.until(() => inWalk(page, 'agent'), 'the agent step');
      assert.match(q(page, '[data-start-keep]').textContent, /^node modules\/cli\/src\/bin\.ts --install \S+ mcp --token$/);
      const agent = walkForm(page, 'agent_create');
      assert.equal(agent.querySelector('input[name="name"]')!.value, 'sorter');
      agent.querySelector('input[name="name"]')!.value = 'walk-sorter';
      await agent.fire('submit');
      await page.until(() => agent.querySelector('output')!.textContent.includes('"token"'), 'the new token');
      // The command for the agent's tool names the agent just made, as the
      // install answered it, even when the name in the form says otherwise.
      await page.until(() => q(page, '[data-start-serve]').textContent === 'node modules/cli/src/bin.ts mcp --agent walk-sorter', 'the command with the agent\'s name');
      agent.querySelector('input[name="name"]')!.value = 'typed-after';
      page.go('#/start/agent?again=1');
      await page.idle();
      assert.equal(q(page, '[data-start-serve]').textContent, 'node modules/cli/src/bin.ts mcp --agent walk-sorter', 'the agent just made, not what is typed after');

      // Lanes, picked from the walk, are said back as they are kept.
      page.go('#/start/lanes');
      await page.until(() => q(page, '[data-start-lanes]').textContent === 'No lanes are picked yet.', 'the lanes step');
      const lanes = walkForm(page, 'settings_set');
      // Spaces at either end are taken off before it is sent.
      lanes.querySelector('input[name="lanes"]')!.value = ' Work, home, work ';
      await lanes.fire('submit');
      await page.until(() => q(page, '[data-start-lanes]').textContent === 'Picked now: Work, Home.', 'the picked lanes');

      page.go('#/start?again=1');
      await page.until(() => stepLine(page, 'agent') === '1 agent: walk-sorter.', 'the steps again');
      assert.equal(stepLine(page, 'lanes'), 'Picked: Work, Home.');
      assert.equal(stepLine(page, 'mailbox'), 'No mailbox is connected yet.');

      // A skipped step is found again: the Brief says no mailbox is connected, with the way back.
      page.go('#/');
      await page.until(() => page.document.querySelector('[data-no-mailbox]') !== null, 'the Brief');
      assert.equal(page.document.querySelector('[data-no-mailbox] a')!.getAttribute('href'), '#/start');
      // And Settings and Mailboxes each lead to the steps.
      assert.equal(page.document.querySelectorAll('[data-start-link]').filter((link) => link.getAttribute('href') === '#/start').length, 2);
    });
  } finally {
    await empty.close();
  }
});

test("an answer to the walk's form that comes back after signing out writes nothing, and one form that can change the session is on its way at a time across Settings and the walk", async () => {
  const own = await startBriefInstall();
  try {
    await withPage('#/start/agent', { wide: true, on: own }, async (page) => {
      await page.until(() => inWalk(page, 'agent'), 'the agent step');
      const agent = walkForm(page, 'agent_create');
      agent.querySelector('input[name="name"]')!.value = 'late-walk-agent';
      const made = page.hold('agent_create');
      await agent.fire('submit');
      await made.reached;
      assert.equal(agent.getAttribute('aria-busy'), 'true', 'the form waits for its answer');
      // Signing out from Settings while the walk's answer is held.
      const out = q(page, 'form[data-operation="sign_out"]');
      await out.fire('submit');
      await page.until(() => out.querySelector('output')!.textContent.includes('signed_out'), 'the sign-out');
      made.release();
      await page.idle();
      assert.equal(agent.querySelector('output')!.children.length, 0, "the walk's answer is not shown");
      assert.equal(page.document.textContent.includes('"token"'), false, 'no token anywhere on the page');
      assert.equal(agent.querySelector('input[name="name"]')!.value, 'sorter', 'what was typed is let go');
    });
  } finally {
    await own.close();
  }
  const mail = await mailBrief();
  try {
    await withPage(SIGN_IN_STEP, { wide: true, on: mail, keepCookies: true }, async (page) => {
      await page.until(() => inWalk(page, 'signin'), "the walk's first step");
      const signIn = walkForm(page, 'sign_in');
      signIn.querySelector('input[name="password"]')!.value = mail.password;
      const held = page.hold('sign_in');
      await signIn.fire('submit');
      await held.reached;
      // While the walk's sign-in is on its way, no form of Settings or the walk that changes the session is sent.
      for (const form of [...page.document.querySelectorAll('[data-view="settings"] form'), ...page.document.querySelectorAll('[data-view="start"] form')]) {
        if (['sign_in', 'sign_out', 'password_set'].includes(form.getAttribute('data-operation')!)) {
          assert.equal(form.getAttribute('aria-busy'), 'true', `${form.getAttribute('data-operation')} waits`);
        }
      }
      const sent = page.sent();
      await q(page, 'form[data-operation="sign_out"]').fire('submit');
      assert.equal(page.sent(), sent, 'the sign-out is not sent while the sign-in is on its way');
      held.release();
      await page.until(() => !q(page, '[data-view="brief"]').hidden, 'the Brief, once signed in');
      await page.idle();
    });
  } finally {
    await mail.close();
  }
});

test('a sign-in opens the Brief when a read from the session already signed out is answered while it is on its way', async () => {
  const install = await startInstall();
  const onScreen = screen(install);
  const password = madeUp('password');
  try {
    assert.equal((await onScreen.call('password_set', { code: install.setupCode, password })).result, 'set');
    assert.equal((await onScreen.call('sign_in', { password })).result, 'signed_in');
    await withPage('#/settings', { wide: true, on: { install, onScreen }, keepCookies: true }, async (page) => {
      await page.idle();
      const out = q(page, 'form[data-operation="sign_out"]');
      await out.fire('submit');
      await page.until(() => out.querySelector('output')!.textContent.includes('signed_out'), 'the sign-out');

      // Mail, opened in the session sign-out just cleared, starts by asking who
      // is signed in. That read carries no session, and it waits here while the
      // person signs in from the walk.
      const old = page.hold('whoami');
      page.go('#/mail');
      await old.reached;

      page.go(SIGN_IN_STEP);
      const form = q(page, '[data-step="signin"] form[data-operation="sign_in"]');
      const field = form.querySelector('input[name="password"]')!;
      // A password tried and refused begins no session, so it must not revive
      // the session sign-out ended either.
      field.value = 'wrong-synthetic-password';
      await form.fire('submit');
      await page.until(() => form.querySelector('output')!.textContent.includes('wrong_password'), 'the refused password');

      field.value = password;
      const begun = page.hold('sign_in');
      await form.fire('submit');
      await begun.reached;

      // The old read is answered that no one is signed in. That is the session
      // already ended, not a second ending: it must not take away the session
      // this sign-in is beginning, or its answer.
      old.release();
      // The refusal is handled in the script's own turn, with no request left to
      // wait for: one turn of the event loop lets it in.
      await new Promise((resolve) => setTimeout(resolve, 0));
      assert.equal(field.value, password, 'the old answer did not reset the sign-in form');

      begun.release();
      // A form's submit listener starts its work and returns: the form says it
      // is ready again once the answer has been read.
      await page.until(() => form.getAttribute('aria-busy') === 'false', 'the sign-in answer');
      assert.equal(q(page, '[data-view="brief"]').hidden, false, 'the Brief opened after signing in');
      assert.ok(onScreen.cookies.has('diligent_session'), 'the sign-in set a session cookie');
    });
  } finally {
    await install.close();
  }
});

test('a refused sign-in restores submit focus only when the browser dropped it', async () => {
  await withPage(SIGN_IN_STEP, { wide: false }, async (page) => {
    await page.until(() => inWalk(page, 'signin'), 'the sign-in step');
    const form = walkForm(page, 'sign_in');
    const password = form.querySelector('input[name="password"]')!;
    const submit = form.querySelector('button[type="submit"]')!;
    for (const target of [q(page, 'body'), password]) {
      password.value = 'wrong-synthetic-password';
      submit.focus();
      const pending = page.hold('sign_in');
      await form.fire('submit');
      await pending.reached;
      target.focus();
      pending.release();
      await page.idle();
      assert.match(form.querySelector('output')!.textContent, /wrong_password/);
      assert.equal(page.document.activeElement, target === password ? password : submit);
    }
  });
});

test("the walk's list of what is set up is drawn only while it is the latest draw: one left before its answers came is let go", async () => {
  await withPage('#/start/lanes', { wide: true }, async (page) => {
    await page.until(() => q(page, '[data-start-lanes]').textContent !== '', 'the lanes step');
    const held = page.hold('agent_list');
    page.go('#/start');
    await held.reached;
    page.go('#/start/agent');
    await page.until(() => inWalk(page, 'agent'), 'the agent step');
    held.release();
    await page.idle();
    assert.equal(q(page, '[data-steps]').children.length, 0, 'nothing of the list asked for before is drawn');
  });
});

test("the walk's lanes step writes nothing from a settings_get answer that comes back after another step was opened", async () => {
  await withPage('#/start/agent', { wide: true }, async (page) => {
    await page.until(() => inWalk(page, 'agent'), 'the agent step');
    const held = page.hold('settings_get');
    page.go('#/start/lanes');
    await held.reached;
    page.go('#/start/agent?again=1');
    await page.until(() => inWalk(page, 'agent'), 'the agent step again');
    held.release();
    await page.idle();
    assert.equal(q(page, '[data-start-lanes]').textContent, '', 'nothing of the late answer is written');
  });
});

test("signing out takes the walk's steps, its lanes and its commands off the screen", async () => {
  const own = await startBriefInstall();
  try {
    await withPage('#/start', { wide: true, on: own }, async (page) => {
      await page.until(() => stepLine(page, 'lanes') !== '', 'the steps');
      page.go('#/start/lanes');
      await page.until(() => q(page, '[data-start-lanes]').textContent !== '', 'the lanes step');
      page.go('#/start/agent');
      await page.until(() => q(page, '[data-start-serve]').textContent !== '', 'the agent step');
      const out = q(page, 'form[data-operation="sign_out"]');
      await out.fire('submit');
      await page.until(() => out.querySelector('output')!.textContent.includes('signed_out'), 'the sign-out');
      await page.idle();
      assert.equal(q(page, '[data-steps]').children.length, 0, 'no step is left');
      for (const selector of ['[data-start-lanes]', '[data-start-keep]', '[data-start-serve]']) {
        assert.equal(q(page, selector).textContent, '', `${selector} is empty`);
      }
    });
  } finally {
    await own.close();
  }
});

test("a matter's Lane offers the lanes the person picked first, then the others in use", async () => {
  const own = await startBriefInstall();
  try {
    assert.equal((await own.onScreen.call('settings_set', { lanes: 'zeta, home' })).result, 'changed');
    const id = own.brief.matters.lumber!;
    await withPage(`#/matter/${id}`, { wide: true, on: own }, async (page) => {
      const panel = q(page, '[data-panel-matter]');
      await page.until(() => panel.getAttribute('data-shows') === id && page.document.querySelectorAll('.fallback-row').length > 0, 'the matter beside the plain list');
      await panel.querySelector('button[aria-label="Edit lane"]')!.fire('click');
      const list = (page.document as unknown as { getElementById(id: string): PageNode | null }).getElementById('lanes-in-use')!;
      const offered = list.children.filter((child): child is PageNode => typeof child !== 'string').map((option) => option.getAttribute('value'));
      assert.deepEqual(offered.slice(0, 2), ['Zeta', 'Home']);
      assert.equal(new Set(offered).size, offered.length, 'each lane once');
    });
  } finally {
    await own.close();
  }
});

test('when every mailbox is disconnected the Brief says no mailbox is connected, with the way to set one up', async () => {
  const mail = await mailBrief();
  try {
    for (const account of mail.accounts) {
      assert.equal((await mail.onScreen.call('account_disconnect', { account: account.id })).result, 'disconnected');
    }
    await withPage('#/', { wide: true, on: mail }, async (page) => {
      await page.until(() => page.document.querySelector('[data-no-mailbox]') !== null, 'the line that no mailbox is connected');
      assert.equal(page.document.querySelector('[data-no-mailbox] a')!.getAttribute('href'), '#/start');
    });
  } finally {
    await mail.close();
  }
});

test("the status bar is shown with every view, on a wide screen and on a phone: an item for each mailbox and one for sorting, each saying its lines on hover, and a tap opens them in full in place of another's", async () => {
  const mail = await mailBrief();
  try {
    const [work, home] = [mail.accounts.find((one) => one.label === 'Work')!, mail.accounts.find((one) => one.label === 'Home')!];
    for (const wide of [true, false]) {
      await withPage('#/', { wide, on: mail }, async (page) => {
        const bar = q(page, '[data-status-bar]');
        const detail = q(page, '[id="status-detail"]');
        await page.until(() => page.document.querySelectorAll('[data-status-item]').length === 3, "the status bar's items");
        assert.equal(bar.hidden, false, 'the bar is shown with the Brief');
        const items = page.document.querySelectorAll('[data-status-item]');
        assert.deepEqual(items.map((item) => item.getAttribute('data-status-item')), [`mail:${work.id}`, `mail:${home.id}`, 'sorting']);
        assert.deepEqual(items.map((item) => item.querySelector('.status-name')!.textContent), ['Work', 'Home', 'Sorting']);
        // On hover each says its lines in full.
        assert.match(items[0]!.getAttribute('title')!, /^Work: mail last checked /);
        assert.match(items[2]!.getAttribute('title')!, /^Last complete sort .+\nTo sort \d+.* · Held \d+/);
        // A tap opens sorting's lines in full, the count held beside the count to sort.
        await items[2]!.fire('click');
        assert.equal(detail.popoverOpen, true, 'the detail is open');
        assert.equal(items[2]!.getAttribute('aria-expanded'), 'true');
        const box = q(page, '[data-status-detail]');
        assert.deepEqual(box.querySelectorAll('.fresh').map((line) => line.getAttribute('class')), ['fresh fresh-sorted', 'fresh fresh-counts']);
        assert.match(box.textContent, /To sort .*Held/);
        // A tap on a mailbox's item shows its line in place of sorting's.
        await items[1]!.fire('click');
        assert.deepEqual([items[1]!.getAttribute('aria-expanded'), items[2]!.getAttribute('aria-expanded')], ['true', 'false']);
        assert.match(box.textContent, /^Home: mail last checked /);
        assert.equal(box.querySelectorAll('.fresh').length, 1);
        // Another view keeps the bar and its items, and the detail is closed
        // and empty. The view asks how fresh things are, and items that say
        // what they said are not drawn again: the bar is a status region.
        const drawn = q(page, '[data-freshness]').replaced;
        const asked = (): number => page.requests.filter((request) => request.operation === 'sort_status').length;
        const before = asked();
        page.go('#/settings');
        await page.until(() => detail.popoverOpen === false, 'the detail closed away from the Brief');
        assert.equal(box.children.length, 0, 'the detail holds nothing');
        await page.until(() => page.document.querySelector('[data-agent]') !== null, 'Settings drawn');
        await page.until(() => asked() > before, 'Settings asked how fresh things are');
        await page.idle();
        assert.equal(bar.hidden, false, 'the bar is shown with Settings');
        assert.deepEqual(page.document.querySelectorAll('[data-status-item]').map((item) => item.getAttribute('data-status-item')), [`mail:${work.id}`, `mail:${home.id}`, 'sorting']);
        assert.equal(q(page, '[data-freshness]').replaced, drawn, 'items that say the same are left as they are');
        page.go('#/');
        await page.until(() => q(page, '[data-kinds]').hidden === false, 'the Brief drawn again');
        await page.idle();
        assert.equal(bar.hidden, false);
        assert.equal(page.document.querySelectorAll('[data-status-item]').length, 3);
        // Every view has the bar, with the mailboxes and sorting: each asks
        // how fresh things are when it is drawn. Mail adds its own line, and
        // only Mail.
        const matter = q(page, '.fallback-row a').getAttribute('href')!;
        for (const hash of [matter, '#/?show=waiting', '#/mail', '#/search', '#/held', '#/accounts', '#/settings', '#/start', '#/start/mailbox', '#/start/agent', '#/start/lanes']) {
          const asks = asked();
          page.go(hash);
          await page.until(() => asked() > asks, `${hash} asked how fresh things are`);
          await page.idle();
          assert.equal(bar.hidden, false, `the bar is shown with ${hash}`);
          assert.deepEqual(page.document.querySelectorAll('[data-status-item]').map((item) => item.getAttribute('data-status-item')), [`mail:${work.id}`, `mail:${home.id}`, 'sorting'], `${hash} keeps the mailboxes and sorting`);
          assert.equal(q(page, '[data-mail-status]').hidden, hash !== '#/mail', `${hash}: Mail's own line is shown with Mail only`);
        }
        // Back at the walk's first step with the session still good, the bar
        // keeps the mailboxes and sorting it showed: this session has
        // answered that someone is signed in. The step still asks nothing.
        const sent = page.requests.length;
        page.go('#/start?signin=1');
        await page.until(() => !q(page, '[data-step="signin"]').hidden, "the walk's first step, signed in");
        await page.idle();
        assert.equal(page.requests.length, sent, 'the first step asked the install nothing');
        assert.equal(bar.hidden, false, 'the bar is shown with the first step');
        assert.deepEqual(page.document.querySelectorAll('[data-status-item]').map((item) => item.getAttribute('data-status-item')), [`mail:${work.id}`, `mail:${home.id}`, 'sorting'], 'the first step keeps the mailboxes and sorting');
        assert.equal(q(page, '[data-freshness]').textContent.includes('Not signed in'), false, 'and does not say that no one is signed in');
      });
    }
    // With no session, at the walk's first step, the bar is there too. It
    // says that no one is signed in, and the step has asked the install nothing.
    await withPage('#/start?signin=1', { wide: true, on: { install: mail.install, onScreen: { cookies: new Map<string, string>() } } as unknown as OnPage }, async (page) => {
      await page.until(() => q(page, '[data-freshness]').textContent === 'Not signed in', 'the bar says that no one is signed in');
      assert.equal(q(page, '[data-status-bar]').hidden, false);
      assert.equal(page.document.querySelectorAll('[data-status-item]').length, 0);
      await page.idle();
      assert.deepEqual(page.requests, [], 'the first step asked the install nothing');
    });
  } finally {
    await mail.close();
  }
});

test('sorting saves confirm their own current value and preserve drafts and exact retries', async () => {
  const own = await startBriefInstall();
  try {
    await own.onScreen.call('settings_set', { lanes: 'work, home' });
    await withPage('#/settings?part=sorting', { wide: false, on: own }, async (page) => {
      const current = (name: string) => q(page, `[data-setting-now="${name}"]`);
      const form = (name: string) => current(name).closest('form')!;
      const control = (name: string) => form(name).querySelector(`[name="${name}"]`)!;
      const message = (name: string) => form(name).querySelector('output')!.textContent;
      const saves = () => page.requests.filter((request) => request.operation === 'settings_set').map((request) => request.input);
      const check = 'mail_look_back_days';
      const neighbor = 'mail_check_minutes';
      const submitter = form(check).querySelector('button[type="submit"]')!;
      await page.until(() => current(check).textContent === '14 days', 'current settings');
      assert.equal(control(check).getAttribute('min'), '1');
      assert.equal(control(check).getAttribute('max'), '90');

      control(neighbor).value = '60';
      await form(check).fire('submit');
      assert.deepEqual(saves(), [], 'the unchanged choice sends nothing');
      assert.equal(message(check), 'No change to save.');

      page.rewrite('settings_set', () => { throw new TypeError('A test reply was lost'); });
      control(check).value = '29';
      await form(check).fire('submit', { submitter });
      await page.until(() => message(check).includes('could not be confirmed'), 'only this row offers a retry');
      assert.equal(submitter.getAttribute('type'), 'button');
      assert.equal(current(check).textContent, '14 days');
      assert.equal(control(neighbor).value, '60');
      control(check).value = '91';

      // An explicit Retry works even though the live draft would fail native validation.
      await submitter.fire('click');
      await page.until(() => message(check) === 'Earlier change saved. Your newer change is unsaved.', 'retry distinguishes the saved receipt from the draft');
      assert.equal(submitter.getAttribute('type'), 'submit');
      assert.deepEqual(saves()[1], saves()[0], 'retry uses the exact submitted change');
      assert.equal((saves()[0] as { mail_look_back_days: number }).mail_look_back_days, 29);
      await page.until(() => current(check).textContent === '29 days', 'the read confirms the saved look-back');
      assert.equal(control(check).value, '91', 'a newer invalid draft survives retry');
      assert.equal(control(neighbor).value, '60', 'a neighboring draft survives retry');
      control(check).value = '20';
      await form(check).fire('input', { target: control(check) });
      assert.equal(message(check), '', 'editing clears even a receipt for an earlier change');

      const lanes = 'lanes';
      control(lanes).value = 'work!';
      await form(lanes).fire('submit');
      await page.until(() => message(lanes).includes('Save was refused.'), 'the invalid lanes are refused');
      assert.equal(control(lanes).value, 'work!');
      assert.equal(current(lanes).textContent, 'Work, Home');
      control(lanes).value = 'site, office';
      await form(lanes).fire('submit');
      await page.until(() => current(lanes).textContent === 'Site, Office', 'the lanes were changed');
      await form(lanes).fire('submit');
      await page.until(() => message(lanes) === 'Already saved.', 'repeating Save keeps the lanes');
      control(lanes).value = '';
      await form(lanes).fire('submit');
      await page.until(() => current(lanes).textContent === 'none picked', 'blank lanes were explicitly saved');
      assert.equal((saves().at(-1) as { lanes: string }).lanes, '');
      assert.equal(control(neighbor).value, '60');
    });
    await withPage('#/settings?part=sorting', { wide: true, on: own }, async (page) => {
      await page.until(() => q(page, '[data-setting-now="lanes"]').textContent === 'none picked', 'saved values reloaded');
      assert.equal(q(page, '[data-setting-now="mail_check_minutes"]').textContent, 'every 15 minutes');
      assert.equal(q(page, '[data-setting-now="mail_look_back_days"]').textContent, '29 days');
    });
  } finally {
    await own.close();
  }
});

for (const landed of [false, true]) {
  test(`sorting JSON unavailable keeps the exact retry when the first write ${landed ? 'landed' : 'did not apply'}`, async () => {
    const own = await startBriefInstall();
    const name = 'mail_look_back_days';
    const persisted = async () => ((await own.atCommandLine.call('settings_get')).settings as Record<string, unknown>)[name];
    try {
      await withPage('#/settings?part=sorting', { wide: landed, on: own }, async (page) => {
        const now = q(page, `[data-setting-now="${name}"]`);
        const form = now.closest('form')!;
        const input = form.querySelector(`[name="${name}"]`)!;
        const output = form.querySelector('output')!;
        const button = form.querySelector('button[type="submit"]')!;
        const writes = () => page.requests.filter(({ operation }) => operation === 'settings_set').map(({ input }) => input);
        await page.until(() => now.textContent === '14 days', 'initial settings');
        page.rewrite('settings_set', unavailableMatterReply, { unsent: !landed });
        input.value = '29';
        await form.fire('submit', { submitter: button });
        await page.idle();
        assert.match(output.textContent, /could not be confirmed/);
        assert.equal(button.textContent, 'Retry save');
        assert.equal(await persisted(), landed ? 29 : 14);
        input.value = '36';
        await input.fire('input');
        input.focus();
        await form.fire('submit', { submitter: button });
        assert.equal(writes().length, 1, 'implicit submission cannot reuse the frozen change');
        await button.fire('click');
        await page.idle();
        assert.deepEqual(writes(), [writes()[0], writes()[0]]);
        assert.equal((writes()[0] as Record<string, unknown>)[name], 29);
        assert.equal(await persisted(), 29);
        assert.equal(now.textContent, '29 days');
        assert.equal(input.value, '36');
        assert.equal(page.document.activeElement, input);
        assert.match(output.textContent, /Your newer change is unsaved/);

        const lanes = q(page, '[data-setting-now="lanes"]').closest('form')!;
        lanes.querySelector('[name="lanes"]')!.value = 'work!';
        await lanes.fire('submit');
        await page.idle();
        assert.match(lanes.querySelector('output')!.textContent, /^Save was refused/);
        assert.equal(lanes.querySelector('button[type="submit"]')!.textContent, 'Save');
        assert.equal(lanes.getAttribute('data-request-id'), '');
      });
    } finally {
      await own.close();
    }
  });
}

test('sorting keeps an edited lanes draft until its exact retry settles the earlier save', async () => {
  const own = await startBriefInstall();
  try {
    await own.onScreen.call('settings_set', { lanes: 'work, home' });
    await withPage('#/settings?part=sorting', { wide: false, on: own }, async (page) => {
      const now = q(page, '[data-setting-now="lanes"]');
      const form = now.closest('form')!;
      const input = form.querySelector('[name="lanes"]')!;
      const button = form.querySelector('button[type="submit"]')!;
      const output = form.querySelector('output')!;
      const writes = () => page.requests.filter(({ operation }) => operation === 'settings_set').map(({ input }) => input as { lanes: string; request_id: string });
      const persisted = async () => ((await own.atCommandLine.call('settings_get')).settings as { lanes: string[] }).lanes;
      await page.until(() => now.textContent === 'Work, Home', 'initial lanes');
      page.rewrite('settings_set', unavailableMatterReply, { unsent: true });
      input.value = 'office';
      await form.fire('submit');
      await page.until(() => output.textContent.includes('could not be confirmed'), 'the unresolved draft');

      input.value = 'site';
      input.focus();
      await form.fire('submit');
      input.value = '';
      await form.fire('submit');
      assert.equal(writes().length, 1, 'neither edit can implicitly retry, including a valid clear');
      assert.equal(now.textContent, 'Work, Home');
      assert.equal(button.getAttribute('type'), 'button');
      assert.match(output.textContent, /Retry sends “office”/);
      assert.equal(form.querySelector('[data-sort-use-draft]'), null);

      const first = writes()[0]!;
      page.rewrite('settings_set', unavailableMatterReply, { unsent: true });
      await button.fire('click');
      await page.idle();
      assert.equal(form.dataset.requestId, first.request_id);
      assert.equal(input.value, '');
      page.rewrite('settings_set', () => ({ result: 'not_allowed', description: 'The retry was refused at admission.' }), { unsent: true });
      await button.fire('click');
      await page.idle();
      assert.match(output.textContent, /Retry was refused.*earlier save could not be confirmed/);
      await form.fire('submit');
      assert.deepEqual(writes(), [first, first, first]);
      assert.deepEqual(await persisted(), ['work', 'home']);
      assert.equal(form.dataset.requestId, first.request_id);

      await button.fire('click');
      await page.until(() => now.textContent === 'Office', 'the explicit retry commits the earlier choice');
      assert.deepEqual(writes(), [first, first, first, first]);
      assert.equal(button.getAttribute('type'), 'submit');
      assert.equal(input.value, '');
      assert.equal(page.document.activeElement, input);

      await form.fire('submit');
      await page.until(() => now.textContent === 'none picked', 'the current clear is verified');
      const clear = writes().at(-1)!;
      assert.equal(clear.lanes, '');
      assert.notEqual(clear.request_id, first.request_id);
      assert.deepEqual(await persisted(), []);

      input.value = 'invalid!';
      page.rewrite('settings_set', unavailableMatterReply);
      await form.fire('submit');
      await page.until(() => output.textContent.includes('could not be confirmed'), 'the invalid-input answer was lost');
      const invalid = writes().at(-1)!;
      input.value = 'home';
      await button.fire('click');
      await page.until(() => output.textContent.startsWith('Save was refused.'), 'the exact input is definitively invalid');
      assert.deepEqual(writes().at(-1), invalid);
      assert.equal(button.getAttribute('type'), 'submit');
      assert.equal(form.dataset.requestId, '');
      assert.equal(input.value, 'home');
      await form.fire('submit');
      await page.until(() => now.textContent === 'Home', 'the current draft is saved');
      assert.notEqual(writes().at(-1)?.request_id, invalid.request_id);
      assert.deepEqual(await persisted(), ['home']);
    });
  } finally {
    await own.close();
  }
});

for (const origin of ['Sorting', 'Your lanes'] as const) {
  test(`Preferred lanes shares recovery from ${origin} with its other route`, async (t) => {
    const own = await startBriefInstall();
    const fromSorting = origin === 'Sorting';
    const sortingUrl = '#/settings?part=sorting';
    const setupUrl = '#/start/lanes';
    const originUrl = fromSorting ? sortingUrl : setupUrl;
    const otherUrl = fromSorting ? setupUrl : sortingUrl;
    const newer = fromSorting ? 'next, orders' : '';
    const persisted = async () => ((await own.atCommandLine.call('settings_get')).settings as { lanes: string[] }).lanes;
    try {
      await own.onScreen.call('settings_set', { lanes: 'work, home' });
      await withPage(originUrl, { wide: fromSorting, on: own }, async (page) => {
        const row = (inSorting: boolean) => {
          const input = q(page, inSorting ? '[id="change-lanes-lanes"]' : '[id="walk-change-lanes-lanes"]');
          const form = input.closest('form')!;
          return {
            input, form, output: form.querySelector('output')!,
            button: form.querySelector('button')! as PageNode & { disabled: boolean },
            now: form.querySelector(inSorting ? '[data-setting-now]' : '[data-start-lanes]')!,
          };
        };
        const initial = row(fromSorting);
        const other = row(!fromSorting);
        const lanes = () => page.requests.filter(({ operation }) => operation === 'settings_set')
          .map(({ input }) => input as { lanes?: string; request_id: string }).filter(({ lanes }) => lanes !== undefined);
        const deadline = new AbortController();
        const timeout = t.mock.method(AbortSignal, 'timeout', (_milliseconds: number) => deadline.signal);
        const held = page.hold('settings_set', 5000, () => true, 'before send');
        try {
          initial.input.value = 'prior, tasks';
          await initial.form.fire('input', { target: initial.input });
          await initial.form.fire('submit');
          await held.reached;
          assert.equal(timeout.mock.calls[0]?.arguments[0], 12_000);
          timeout.mock.restore();
          const original = lanes()[0]!;
          page.go(otherUrl);
          await page.until(() => other.form.closest('[hidden]') === null && other.now.textContent.includes('Work, Home'), 'the sibling route loads');
          assert.equal(other.button.disabled, true);
          assert.equal(other.output.textContent, 'Saving “prior, tasks”…');
          other.input.value = newer;
          await other.form.fire('input', { target: other.input });
          other.input.focus();
          await other.form.fire('submit');
          assert.deepEqual(lanes(), [original]);
          assert.deepEqual(await persisted(), ['work', 'home']);

          deadline.abort(new DOMException('The reply deadline expired', 'TimeoutError'));
          await page.until(() => other.output.textContent.includes('Retry sends “prior, tasks”'), 'the sibling offers explicit recovery');
          assert.equal(other.button.disabled, false);
          assert.equal(other.button.getAttribute('type'), 'button');
          assert.equal(initial.form.dataset.requestId, original.request_id);
          assert.equal(other.form.dataset.requestId, original.request_id);
          assert.equal(page.document.activeElement, other.input);
          page.go(originUrl);
          await page.until(() => initial.form.closest('[hidden]') === null, 'return to the original form');
          page.go(sortingUrl);
          await page.until(() => q(page, '[data-setting-now="mail_check_minutes"]').textContent.includes('minutes'), 'check interval is available');
          const interval = q(page, '[data-setting-now="mail_check_minutes"]').closest('form')!;
          interval.querySelector('[name="mail_check_minutes"]')!.value = '20';
          await interval.fire('submit');
          await page.until(() => q(page, '[data-setting-now="mail_check_minutes"]').textContent === 'every 20 minutes', 'other settings can save');
          page.go(otherUrl);
          await page.until(() => other.form.closest('[hidden]') === null, 'return to the retained draft');
          assert.equal(other.input.value, newer);
          await other.form.fire('submit');
          assert.deepEqual(lanes(), [original], 'route reads and implicit activation send nothing');

          page.rewrite('settings_set', unavailableMatterReply, { unsent: true });
          await other.button.fire('click');
          await page.until(() => other.output.textContent.includes('could not be confirmed'), 'another unavailable result keeps recovery');
          page.rewrite('settings_set', () => ({ result: 'not_allowed', description: 'Refused before the request was applied.' }), { unsent: true });
          await other.button.fire('click');
          await page.until(() => other.output.textContent.includes('Retry was refused'), 'refusal keeps the unresolved request');
          assert.equal(other.input.value, newer);
          assert.deepEqual(lanes(), [original, original, original]);

          other.input.focus();
          await other.button.fire('click');
          await page.until(() => other.now.textContent.includes('Prior, Tasks'), 'the exact ID settles and Now is read again');
          assert.deepEqual(lanes(), [original, original, original, original]);
          assert.match(other.output.textContent, /Your newer change is unsaved/);
          assert.match(initial.now.textContent, /Prior, Tasks/);
          assert.equal(other.button.getAttribute('type'), 'submit');
          assert.equal(other.input.value, newer);
          assert.equal(page.document.activeElement, other.input);
          await other.form.fire('submit');
          await page.until(() => other.output.textContent === 'Saved.' && !other.now.textContent.includes('checking'), 'the newer choice is verified');
          const fresh = lanes().at(-1)!;
          assert.equal(fresh.lanes, newer);
          assert.notEqual(fresh.request_id, original.request_id);
          const expected = fromSorting ? ['next', 'orders'] : [];
          assert.deepEqual(await persisted(), expected);
          assert.equal((await own.onScreen.call('settings_set', original)).result, 'changed', 'the forwarded original has its kept answer');

          page.go(originUrl);
          await page.until(() => initial.form.closest('[hidden]') === null && initial.now.textContent === (fromSorting ? 'Next, Orders' : 'No lanes are picked yet.'), 'the untouched original form reflects the sibling save');
          assert.equal(initial.input.value, newer);
          await initial.form.fire('submit');
          await page.until(() => initial.output.textContent === 'Already saved.', 'a plain repeat does not revert the lanes');
          const repeated = lanes().at(-1)!;
          assert.equal(repeated.lanes, newer);
          assert.notEqual(repeated.request_id, fresh.request_id);
          assert.deepEqual(await persisted(), expected);
        } finally {
          timeout.mock.restore();
          held.release();
        }
      });
    } finally {
      await own.close();
    }
  });
}

test('sorting keeps a timed-out Full request attached until an exact retry settles it', async (t) => {
  const own = await startBriefInstall();
  const from = 'reference: only its IDs';
  const to = 'full: the words of each message';
  try {
    await own.onScreen.call('settings_set', { handover_level: 'reference' });
    const persisted = async () => ((await own.atCommandLine.call('settings_get')).settings as { handover_level: string }).handover_level;
    await withPage('#/settings?part=sorting', { wide: true, on: own }, async (page) => {
      const name = 'handover_level';
      const now = q(page, `[data-setting-now="${name}"]`);
      const form = now.closest('form')!;
      const input = form.querySelector(`[name="${name}"]`)!;
      const button = form.querySelector('button[type="submit"]')! as PageNode & { disabled: boolean };
      const output = form.querySelector('output')!;
      const writes = () => page.requests.filter(({ operation }) => operation === 'settings_set').map(({ input }) => input as { handover_level?: string; request_id: string });
      const handovers = () => writes().filter(({ handover_level }) => handover_level !== undefined);
      await page.until(() => now.textContent === from, 'initial Reference');
      const deadline = new AbortController();
      const timeout = t.mock.method(AbortSignal, 'timeout', (_milliseconds: number) => deadline.signal);
      const held = page.hold('settings_set', 5000, () => true, 'before send');
      let commitForwarded!: () => void;
      const beforeCommit = new Promise<void>((resolve) => { commitForwarded = resolve; });
      let forwarded: ReturnType<typeof own.onScreen.call> | undefined;
      try {
        input.value = 'full';
        await form.fire('submit');
        await held.reached;
        const original = handovers()[0]!;
        // Model an independent receiving boundary that accepted the exact
        // request before the browser timed out and can still commit it.
        forwarded = beforeCommit.then(() => own.onScreen.call('settings_set', original));
        assert.equal(button.disabled, true);
        assert.equal(output.textContent, 'Saving…');
        assert.equal(await persisted(), 'reference', 'the accepted Full request is held before commit');
        const deadlines = timeout.mock.calls;
        assert.equal(deadlines.length, 1, 'the transport has a bounded wait');
        const limit = deadlines[0].arguments[0];
        assert.equal(limit, 12_000);
        timeout.mock.restore();
        input.value = 'reference';
        input.focus();
        deadline.abort(new DOMException('The reply deadline expired', 'TimeoutError'));
        await page.until(() => output.textContent.includes('could not be confirmed'), 'deadline offers recovery');
        assert.equal(button.disabled, false);
        assert.equal(button.textContent, 'Retry save');
        assert.equal(now.textContent, from, 'Now still shows the last verified value');
        assert.equal(page.document.activeElement, input);
        assert.deepEqual(handovers(), [original]);
        assert.match(output.textContent, /Retry sends “full: the words of each message”/);

        page.go('#/');
        await page.idle();
        page.go('#/settings?part=sorting');
        await page.idle();
        assert.equal(now.textContent, from, 'a new settings read cannot settle the older write');
        assert.equal(form.dataset.requestId, original.request_id);
        assert.equal(input.value, 'reference');
        assert.equal(form.querySelector('[data-sort-use-draft]'), null);
        await form.fire('submit');
        assert.deepEqual(handovers(), [original], 'navigation and an implicit submit send nothing');

        const interval = q(page, '[data-setting-now="mail_check_minutes"]').closest('form')!;
        await interval.fire('submit');
        assert.equal(writes().length, 1, 'the unrelated blank draft is a no-op');
        interval.querySelector('[name="mail_check_minutes"]')!.value = '20';
        await interval.fire('submit');
        await page.until(() => q(page, '[data-setting-now="mail_check_minutes"]').textContent === 'every 20 minutes', 'another setting is independent');
        assert.deepEqual(handovers(), [original]);

        input.focus();
        await button.fire('click');
        await page.until(() => now.textContent === to, 'Retry settles the earlier Full choice');
        assert.deepEqual(handovers(), [original, original]);
        assert.equal(input.value, 'reference');
        assert.equal(page.document.activeElement, input);
        assert.match(output.textContent, /Your newer change is unsaved/);
        await form.fire('submit');
        await page.until(() => now.textContent === from, 'the newer Reference is verified');
        const fresh = handovers().at(-1)!;
        assert.equal(fresh.handover_level, 'reference');
        assert.notEqual(fresh.request_id, original.request_id);
        commitForwarded();
        assert.equal((await forwarded).result, 'changed', 'the forwarded Full gets its kept reply');
      } finally {
        timeout.mock.restore();
        held.release();
        commitForwarded();
        await forwarded;
      }
      await page.idle();
      assert.equal(await persisted(), 'reference');
      assert.equal(now.textContent, from);
      assert.equal(output.textContent, 'Saved.');
      assert.equal(page.document.activeElement, input);
      assert.equal(handovers().length, 3);
    });
  } finally {
    await own.close();
  }
});

test('sorting retry confirms the frozen save and reads the current Mail handover separately', async () => {
  const own = await startBriefInstall();
  try {
    const name = 'handover_level';
    const full = 'full: the words of each message';
    const change = (level: string) => own.onScreen.call('settings_set', { [name]: level, request_id: crypto.randomUUID() });
    await change('full');
    await withPage('#/settings?part=sorting', { wide: false, on: own }, async (page) => {
      const current = q(page, `[data-setting-now="${name}"]`);
      const form = current.closest('form')!;
      const input = form.querySelector(`[name="${name}"]`)!;
      const output = form.querySelector('output')!;
      const retry = () => form.querySelector('[data-sort-save]')!.fire('click');
      const saves = () => page.requests.filter((request) => request.operation === 'settings_set').map((request) => request.input);
      const loseReferenceReply = async () => {
        page.rewrite('settings_set', () => { throw new TypeError('A test reply was lost'); });
        input.value = 'reference';
        await form.fire('submit');
        await page.until(() => output.textContent.includes('could not be confirmed'), 'a lost Reference reply');
        input.value = 'full';
      };
      await page.until(() => current.textContent === full, 'initial Full setting');
      await loseReferenceReply();
      assert.equal((await change('full')).result, 'changed');
      page.go('#/settings?part=agents');
      await page.idle();
      await retry();
      await page.until(() => output.textContent.includes('Your newer change is unsaved.'), 'settled original save');
      await page.until(() => current.textContent === full, 'the current read confirms Full after the older receipt');
      assert.equal(input.value, 'full');
      assert.deepEqual(saves()[1], saves()[0]);

      // Let the retry read hold Reference while another Settings render sees Full.
      await loseReferenceReply();
      const held = page.hold('settings_get');
      await retry();
      await held.reached;
      try {
        const button = form.querySelector('button[type="submit"]')! as PageNode & { disabled: boolean };
        assert.equal(button.disabled, false, 'a confirmed retry releases Save while its current read is held');
        assert.equal(button.textContent, 'Save');
        assert.equal(output.textContent, 'Earlier change saved. Your newer change is unsaved.');
        assert.equal((await change('full')).result, 'changed');
        await own.onScreen.call('settings_set', { mail_check_minutes: 20 });
        page.go('#/settings?part=sorting');
        await page.until(() => q(page, '[data-setting-now="mail_check_minutes"]').textContent === 'every 20 minutes', 'the newer Settings read is displayed');
      } finally {
        held.release();
      }
      await page.idle();
      await page.until(() => output.textContent.includes('Your newer change is unsaved.'), 'settled retry with a superseded read');
      assert.equal(current.textContent, full);
      assert.deepEqual(saves()[3], saves()[2]);

      await loseReferenceReply();
      assert.equal((await change('full')).result, 'changed');
      page.rewrite('settings_get', () => { throw new TypeError('The current read failed'); });
      await retry();
      await page.until(() => output.textContent.includes('Current value could not be checked.'), 'an honest current read failure');
      assert.equal(current.textContent, 'could not be loaded');
      assert.equal(input.value, 'full');
      assert.deepEqual(saves()[5], saves()[4]);
    });
    await withPage('#/settings?part=sorting', { wide: true, on: own }, async (page) => {
      const current = q(page, `[data-setting-now="${name}"]`);
      await page.until(() => current.textContent === full, 'Full is durable on reload');
    });
  } finally {
    await own.close();
  }
});

for (const delivery of ['first send', 'retry'] as const) {
  test(`sorting ${delivery} confirms Full before replacing a pre-landing Reference read`, async () => {
    const own = await startBriefInstall();
    try {
      const name = 'handover_level';
      const reference = 'reference: only its IDs';
      const full = 'full: the words of each message';
      const persisted = async () => ((await own.atCommandLine.call('settings_get')).settings as { handover_level: string }).handover_level;
      await own.atCommandLine.call('settings_set', { [name]: 'reference' });
      await withPage('#/settings?part=sorting', { wide: delivery === 'first send', on: own }, async (page) => {
        const current = q(page, `[data-setting-now="${name}"]`);
        const form = current.closest('form')!;
        const input = form.querySelector(`[name="${name}"]`)!;
        const button = form.querySelector('button[type="submit"]')! as PageNode & { disabled: boolean };
        const output = form.querySelector('output')!;
        const neighbor = q(page, '[data-sort-setting] [name="lanes"]');
        const interval = q(page, '[data-setting-now="mail_check_minutes"]');
        await page.until(() => current.textContent === reference, 'initial Reference');

        const first = delivery === 'first send' ? page.hold('settings_set', undefined, undefined, 'before send') : null;
        if (first === null) {
          page.rewrite('settings_set', () => { throw new TypeError('The original request did not reach the install'); }, { unsent: true });
        }
        input.value = 'full';
        await form.fire('submit');
        try {
          if (first !== null) await first.reached;
          else await page.until(() => button.textContent === 'Retry save', 'retry offered for the dropped request');
          assert.equal(await persisted(), 'reference', 'Full has not landed');

          await own.atCommandLine.call('settings_set', { mail_check_minutes: 20 });
          page.go('#/settings?part=agents');
          await page.until(() => interval.textContent === 'every 20 minutes', 'a read after submission but before landing');
          assert.equal(current.textContent, reference);

          await own.atCommandLine.call('settings_set', { mail_check_minutes: 30 });
          const preConfirmation = page.hold('settings_get');
          page.go('#/settings?part=sorting');
          await preConfirmation.reached;
          try {
            input.value = 'reference';
            neighbor.value = 'Office, Draft';
            neighbor.focus();
            const currentRead = page.hold('settings_get');
            if (first !== null) first.release();
            else await button.fire('click');
            await currentRead.reached;
            try {
              assert.equal(await persisted(), 'full');
              assert.equal(current.textContent, 'checking…', 'the visible pre-landing value cannot stand as current');
              assert.equal(button.disabled, false);
              assert.equal(output.textContent, 'Earlier change saved. Your newer change is unsaved.');
              const saves = page.requests.filter((request) => request.operation === 'settings_set').map((request) => request.input);
              assert.equal(saves.length, delivery === 'first send' ? 1 : 2);
              assert.equal((saves[0] as { handover_level: string }).handover_level, 'full');
              if (delivery === 'retry') assert.deepEqual(saves[1], saves[0], 'retry forwards the original unchanged request');

              preConfirmation.release();
              await page.until(() => interval.textContent === 'every 30 minutes', 'the delayed pre-confirmation read reaches the route');
              assert.equal(current.textContent, 'checking…', 'the delayed route read cannot restore the stale value');
              assert.equal(input.value, 'reference');
              assert.equal(neighbor.value, 'Office, Draft');
              assert.equal(page.document.activeElement, neighbor);
            } finally {
              currentRead.release();
            }
            await page.until(() => current.textContent === full, 'the post-confirmation read displays durable Full');
            assert.equal(output.textContent, 'Earlier change saved. Your newer change is unsaved.');
          } finally {
            preConfirmation.release();
          }
        } finally {
          first?.release();
        }
      });
    } finally {
      await own.close();
    }
  });
}

test('sorting first save reads current Mail handover after its delayed receipt', async () => {
  const own = await startBriefInstall();
  try {
    const name = 'handover_level';
    const full = 'full: the words of each message';
    await own.atCommandLine.call('settings_set', { [name]: 'full' });
    await withPage('#/settings?part=sorting', { wide: true, on: own }, async (page) => {
      const current = q(page, `[data-setting-now="${name}"]`);
      const form = current.closest('form')!;
      const input = form.querySelector(`[name="${name}"]`)!;
      const output = form.querySelector('output')!;
      const neighbor = q(page, '[data-sort-setting] [name="lanes"]');
      await page.until(() => current.textContent === full, 'initial Full setting');
      const old = page.hold('settings_set');
      input.value = 'reference';
      await form.fire('submit');
      await old.reached;
      try {
        const persisted = (await own.atCommandLine.call('settings_get')).settings as { handover_level: string };
        assert.equal(persisted.handover_level, 'reference');
        assert.equal((await own.atCommandLine.call('settings_set', { [name]: 'full' })).result, 'changed');
        await own.atCommandLine.call('settings_set', { mail_check_minutes: 20 });
        input.value = 'full';
        neighbor.value = 'Office, Draft';
        neighbor.focus();
        page.go('#/settings?part=agents');
        await page.until(() => q(page, '[data-setting-now="mail_check_minutes"]').textContent === 'every 20 minutes', 'the newer Settings read is displayed');
        assert.equal(current.textContent, full);
      } finally {
        old.release();
      }
      await page.idle();
      assert.equal(current.textContent, full, 'a first write receipt cannot undo a newer read');
      assert.equal(output.textContent, 'Earlier change saved. Your newer change is unsaved.');
      assert.equal(input.value, 'full');
      assert.equal(neighbor.value, 'Office, Draft');
      assert.equal(page.document.activeElement, neighbor);
    });
    await withPage('#/settings?part=sorting', { wide: true, on: own }, async (page) => {
      await page.until(() => q(page, `[data-setting-now="${name}"]`).textContent === full, 'Full is durable on reload');
    });
  } finally {
    await own.close();
  }
});

test('sorting discards an earlier current read after a later same-row write starts', async () => {
  const own = await startBriefInstall();
  try {
    const name = 'handover_level';
    await own.atCommandLine.call('settings_set', { [name]: 'reference' });
    await withPage('#/settings?part=sorting', { wide: true, on: own }, async (page) => {
      const current = q(page, `[data-setting-now="${name}"]`);
      const form = current.closest('form')!;
      const input = form.querySelector(`[name="${name}"]`)!;
      const output = form.querySelector('output')!;
      await page.until(() => current.textContent.startsWith('reference:'), 'initial Reference');
      const oldRead = page.hold('settings_get');
      input.value = 'full';
      await form.fire('submit');
      await oldRead.reached;
      try {
        const laterWrite = page.hold('settings_set');
        input.value = 'reference';
        await form.fire('submit');
        await laterWrite.reached;
        try {
          input.value = 'full';
          input.focus();
          oldRead.release();
          // Give the released reply a turn while the later write stays held.
          await new Promise<void>((resolve) => setTimeout(resolve, 150));
          assert.equal(current.textContent, 'checking…');
          assert.equal(output.textContent, 'Saving…');
          assert.equal(form.getAttribute('aria-busy'), 'true');
          assert.equal(input.value, 'full');
          assert.equal(page.document.activeElement, input);
        } finally {
          laterWrite.release();
        }
        await page.until(() => current.textContent.startsWith('reference:'), 'the later read displays Reference');
        assert.equal(output.textContent, 'Earlier change saved. Your newer change is unsaved.');
        assert.equal(input.value, 'full');
      } finally {
        oldRead.release();
      }
    });
  } finally {
    await own.close();
  }
});

test('sorting releases a confirmed write and discards held reads and writes across sign-out', async () => {
  const install = await startInstall();
  const onScreen = screen(install);
  const password = madeUp('password');
  try {
    assert.equal((await onScreen.call('password_set', { code: install.setupCode, password })).result, 'set');
    await withPage('#/settings?part=sorting', { wide: true, on: { install, onScreen }, keepCookies: true }, async (page) => {
      const name = 'handover_level';
      const current = q(page, `[data-setting-now="${name}"]`);
      const form = current.closest('form')!;
      const input = form.querySelector(`[name="${name}"]`)!;
      const button = form.querySelector('button[type="submit"]')! as PageNode & { disabled: boolean };
      const output = form.querySelector('output')!;
      const neighbor = q(page, '[data-sort-setting] [name="lanes"]');
      const laneForm = neighbor.closest('form')!;
      const setupLane = q(page, '[id="walk-change-lanes-lanes"]');
      const setupForm = setupLane.closest('form')!;
      const saves = () => page.requests.filter((request) => request.operation === 'settings_set')
        .map(({ input }) => input as { handover_level?: string; request_id: string }).filter(({ handover_level }) => handover_level !== undefined);
      await page.until(() => current.textContent.startsWith('full:'), 'initial Full setting');
      page.rewrite('settings_set', () => { throw new TypeError('A test reply was lost'); });
      input.value = 'reference';
      await form.fire('submit');
      await page.until(() => button.textContent === 'Retry save', 'a lost Reference reply');

      const oldRead = page.hold('settings_get');
      await button.fire('click');
      await oldRead.reached;
      try {
        assert.equal(button.disabled, false, 'the confirmed retry releases Save before the read');
        assert.deepEqual(saves()[1], saves()[0]);
        const oldWrite = page.hold('settings_set');
        input.value = 'full';
        await form.fire('submit');
        await oldWrite.reached;
        const oldLanes = page.hold('settings_set', 10_000, (request) => 'lanes' in request);
        try {
          neighbor.value = 'old session';
          await laneForm.fire('submit');
          await oldLanes.reached;
          assert.equal(setupForm.dataset.requestId, laneForm.dataset.requestId);
          assert.equal(setupForm.getAttribute('aria-busy'), 'true');
          const out = q(page, 'form[data-operation="sign_out"]');
          await out.fire('submit');
          await page.until(() => out.querySelector('output')!.textContent.includes('signed_out'), 'the sign-out answered');
          assert.equal(button.disabled, false, 'sign-out clears the old write lock');
          assert.equal(form.dataset.requestId, '');
          assert.equal(button.getAttribute('type'), 'submit');
          assert.equal(input.value, '');
          assert.equal(laneForm.dataset.requestId, '');
          assert.equal(setupForm.dataset.requestId, '');
          assert.equal(setupForm.getAttribute('aria-busy'), 'false');
          assert.equal(setupLane.value, '');

          const signIn = q(page, '[data-view="settings"] form[data-operation="sign_in"]');
          signIn.querySelector('[name="password"]')!.value = password;
          await signIn.fire('submit');
          await page.until(() => !q(page, '[data-view="brief"]').hidden, 'the new sign-in');
          page.go('#/settings?part=sorting');
          await page.until(() => current.textContent.startsWith('full:'), 'the new session Settings read');
          const newWrite = page.hold('settings_set');
          input.value = 'reference';
          await form.fire('submit');
          await newWrite.reached;
          try {
            input.value = 'full';
            neighbor.value = 'New session draft';
            neighbor.focus();
            oldRead.release();
            oldWrite.release();
            oldLanes.release();
            // Let the two old completions run while the new write stays held.
            await new Promise<void>((resolve) => setTimeout(resolve, 150));
            assert.equal(button.disabled, true);
            assert.equal(current.textContent, 'full: the words of each message');
            assert.equal(output.textContent, 'Saving…');
            assert.equal(input.value, 'full');
            assert.equal(neighbor.value, 'New session draft');
            assert.equal(setupLane.value, '');
            assert.equal(setupForm.querySelector('output')!.textContent, '');
            assert.equal(page.document.activeElement, neighbor);
            assert.notDeepEqual(saves()[3], saves()[0], 'the new session submits its own request');
          } finally {
            newWrite.release();
          }
          await page.idle();
          assert.equal(current.textContent, 'reference: only its IDs');
          assert.equal(button.disabled, false);
          assert.equal(output.textContent, 'Earlier change saved. Your newer change is unsaved.');
          assert.equal(input.value, 'full');
          assert.equal(neighbor.value, 'New session draft');
          assert.equal(page.document.activeElement, neighbor);
          const persisted = (await onScreen.call('settings_get')).settings as { handover_level: string };
          assert.equal(persisted.handover_level, 'reference');
        } finally {
          oldWrite.release();
          oldLanes.release();
        }
      } finally {
        oldRead.release();
      }
    });
  } finally {
    await install.close();
  }
});

test('sorting success clears on edits in all four rows and an in-flight save describes only its own value', async () => {
  const own = await startBriefInstall();
  try {
    await withPage('#/settings?part=sorting', { wide: true, on: own }, async (page) => {
      const rows = [
        ['handover_level', 'reference', 'full', 'reference: only its IDs'],
        ['mail_check_minutes', '10', '20', 'every 10 minutes'],
        ['lanes', 'build, office', 'home, draft', 'Build, Office'],
        ['mail_look_back_days', '29', '37', '29 days'],
      ] as const;
      const setting = (name: string) => {
        const current = q(page, `[data-setting-now="${name}"]`);
        const form = current.closest('form')!;
        return { current, form, input: form.querySelector(`[name="${name}"]`)!, output: form.querySelector('output')! };
      };
      for (const [name, value, draft, persisted] of rows) {
        const { current, form, input, output } = setting(name);
        input.value = value;
        await form.fire('submit');
        await page.until(() => output.textContent === 'Saved.' && current.textContent === persisted, `saved and read ${name}`);
        input.value = draft;
        await form.fire('input', { target: input });
        assert.equal(output.textContent, '', `editing ${name} removes the old success`);
        assert.equal(current.textContent, persisted);
      }

      const lanes = setting('lanes');
      const neighbor = setting('mail_look_back_days');
      const pending = page.hold('settings_set');
      await lanes.form.fire('submit');
      await pending.reached;
      lanes.input.value = '';
      await lanes.form.fire('input', { target: lanes.input });
      neighbor.input.focus();
      pending.release();
      await page.until(() => lanes.output.textContent === 'Earlier change saved. Your newer change is unsaved.' && lanes.current.textContent === 'Home, Draft', 'blank lanes remain an unsaved clear');
      assert.equal(lanes.current.textContent, 'Home, Draft');
      assert.equal(lanes.input.value, '');
      assert.equal(neighbor.input.value, '37');
      assert.equal(page.document.activeElement, neighbor.input);
    });
  } finally {
    await own.close();
  }
});

test("Settings says what each setting is now and gives each agent a row; Save sends edited fields once and a late answer after sign-out writes nothing", async () => {
  const mail = await mailBrief();
  try {
    assert.equal((await mail.onScreen.call('settings_set', { lanes: 'work, home-jobs', request_id: madeUp('lanes') })).result, 'changed');
    assert.equal((await mail.onScreen.call('settings_set', { mail_check_minutes: 30, request_id: madeUp('minutes') })).result, 'changed');
    const handover = ((await mail.onScreen.call('settings_get')).settings as { handover_level: string }).handover_level;
    await withPage('#/held', { wide: true, on: mail, keepCookies: true }, async (page) => {
      // An answer for Settings that comes back after another view was opened writes nothing.
      const late = page.hold('settings_get');
      page.go('#/settings');
      await late.reached;
      page.go('#/held');
      late.release();
      await page.idle();
      assert.ok(page.document.querySelectorAll('[data-setting-now]').every((now) => now.textContent === ''), 'no setting is said from a late answer');
      assert.equal(q(page, '[data-agents]').children.length, 0, 'no agent is drawn from a late answer');

      page.go('#/settings');
      await page.until(() => page.document.querySelector('[data-agent]') !== null, "the agents' rows");
      const now = (name: string): string => q(page, `[data-setting-now="${name}"]`).textContent;
      assert.deepEqual([now('lanes'), now('mail_check_minutes'), now('mail_look_back_days')], ['Work, Home jobs', 'every 30 minutes', '14 days']);
      assert.ok(now('handover_level').startsWith(`${handover}: `));
      // The controls still offer "leave as it is": nothing settings_get gave is written into them.
      for (const control of page.document.querySelectorAll('[data-view="settings"] form[data-operation="settings_set"] select')) {
        assert.equal(control.value, '', "a setting's control is left as it is");
      }
      assert.equal(q(page, '[data-view="settings"] input[name="lanes"]').value, '');

      // The agent made for this install, on a row of its own.
      const agents = (await mail.onScreen.call('agent_list')).agents as { id: string; name: string; level: string; on: boolean }[];
      const sorter = agents.find((one) => one.name === 'sorter')!;
      const row = q(page, `[data-agent="${sorter.id}"]`);
      assert.equal(row.querySelector('.agent-name')!.textContent, 'sorter');
      assert.equal(row.querySelector('.agent-id')!.textContent, sorter.id);
      const level = row.querySelector('select')!;
      const access = row.querySelector('[role="switch"]')!;
      const button = row.querySelector('[data-agent-save]')!;
      const said = row.querySelector('.agent-said')!;
      assert.deepEqual([level.value, access.getAttribute('aria-checked')], [sorter.level, String(sorter.on)]);
      assert.equal(button.hidden, true, 'Save is hidden until the row is edited');
      level.value = 'read';
      await level.fire('change');
      assert.equal(button.hidden, false);
      page.rewrite('agent_set', () => ({ result: 'not_allowed', description: 'The install refused the change.' }), { unsent: true });
      await button.fire('click');
      await page.until(() => said.textContent.includes('Changes were not saved.'), 'the row shows the save was refused');
      assert.equal(level.value, 'read', 'the attempted choice stays available to edit');
      assert.match(row.querySelector('.agent-meta')!.textContent, /^Prepare ·/);
      level.value = sorter.level;
      await level.fire('change');
      assert.equal(button.hidden, true, 'undoing the edit hides Save again');

      // Switched off from its row: on its way until answered, and not sent again meanwhile.
      await access.fire('click');
      assert.equal(button.hidden, false);
      const held = page.hold('agent_set');
      await button.fire('click');
      await held.reached;
      assert.equal((button as PageNode & { disabled?: boolean }).disabled, true, 'the button is off while the change is on its way');
      assert.equal(said.textContent, screenScript.WAITING_LINE);
      await new Promise((resolve) => setTimeout(resolve, PAST_ANY_LIMIT));
      const sent = page.sent();
      await button.fire('click');
      assert.equal(page.sent(), sent, 'a change on its way is not sent again');
      held.release();
      await page.until(() => said.textContent.startsWith('changed'), 'the answer on the row');
      assert.equal((button as PageNode & { disabled?: boolean }).disabled, false);
      assert.equal(button.hidden, true, 'Save hides after the row is saved');
      const changed = ((await mail.onScreen.call('agent_list')).agents as { id: string; on: boolean; level: string }[]).find((one) => one.id === sorter.id)!;
      assert.deepEqual([changed.on, changed.level], [false, sorter.level], 'agent_set changed that agent, as its row showed');

      // Switched on again, and the person signs out while it is on its way:
      // its answer writes nothing, and the rows and the settings are gone.
      await access.fire('click');
      const again = page.hold('agent_set');
      await button.fire('click');
      await again.reached;
      const out = q(page, 'form[data-operation="sign_out"]');
      await out.fire('submit');
      await page.until(() => out.querySelector('output')!.textContent.includes('signed_out'), 'the sign-out answered');
      again.release();
      await page.idle();
      assert.equal(q(page, '[data-agents]').children.length, 0, "the agents' rows are gone");
      assert.equal(said.textContent, screenScript.WAITING_LINE, 'the late answer wrote nothing on the row it left');
      assert.ok(page.document.querySelectorAll('[data-setting-now]').every((one) => one.textContent === ''), 'what each setting is now is gone');
    });
  } finally {
    await mail.close();
  }
});

test('Settings reads Act for you, shows the replacement token on grant and sends switch-only edits without a level', async () => {
  const created = await it.onScreen.call('agent_create', { name: 'settings-act', level: 'prepare' });
  assert.equal(created.result, 'created');
  const { id } = created.agent as { id: string };
  await withPage('#/settings', { wide: true }, async (page) => {
    const selector = `[data-agent="${id}"]`;
    await page.until(() => page.document.querySelector(selector) !== null, 'the saved agent row');
    const row = q(page, selector);
    const level = row.querySelector('select')!;
    const save = row.querySelector('[data-agent-save]')!;
    const said = row.querySelector('.agent-said')!;
    level.value = 'act';
    await level.fire('change');
    await save.fire('click');
    await page.until(() => said.textContent.startsWith('act_granted'), 'the grant answer');
    assert.match(row.querySelector('.agent-meta')!.textContent, /^Act for you ·/);
    const token = q(page, '[data-agent-token]').textContent;
    assert.match(token, /^dla_/);
    assert.equal(said.textContent.includes(token), false);
    assert.equal((await screen(it.install, String(created.token)).call('whoami')).result, 'not_signed_in');
    assert.equal((await screen(it.install, token).call('whoami')).result, 'agent');
    await q(page, '[data-agent-done]').fire('click');
    assert.equal(q(page, '[data-agent-token]').textContent, '');

    // Another signed-in session takes Act away while this row still shows it.
    assert.equal((await it.onScreen.call('agent_set', { agent: id, level: 'prepare' })).result, 'act_removed');
    await row.querySelector('[role="switch"]')!.fire('click');
    await save.fire('click');
    await page.until(() => said.textContent.startsWith('changed'), 'the switch answer');
    assert.match(row.querySelector('.agent-meta')!.textContent, /^Prepare ·/);
    assert.equal(said.textContent.includes(token), false);
    assert.equal((await screen(it.install, token).call('whoami')).result, 'switched_off');
  });
});

test('replacement tokens follow the signed-in page across views and clear on dismissal or sign-out', async (t) => {
  const own = await startBriefInstall();
  t.after(() => own.close());
  const make = async (name: string) => {
    const created = await own.onScreen.call('agent_create', { name, level: 'prepare' });
    assert.equal(created.result, 'created');
    return (created.agent as { id: string }).id;
  };
  const first = await make('off-view grant');
  const second = await make('grant by ID');
  const third = await make('waiting grant');
  await withPage('#/settings', { wide: true, on: own }, async (page) => {
    const selector = (id: string) => `[data-agent="${id}"]`;
    await page.until(() => page.document.querySelector(selector(first)) !== null, 'the saved agent rows');
    const original = q(page, selector(first));
    const dialog = q(page, '[data-agent-dialog]');
    const token = q(page, '[data-agent-token]');
    const title = q(page, '[data-agent-dialog-title]');
    const held: ReturnType<StandInPage['hold']>[] = [];
    const holdGrant = (id: string) => {
      const one = page.hold('agent_set', 10_000, (input) => input.agent === id);
      held.push(one);
      return one;
    };
    const grantOnRow = async (id: string) => {
      const row = q(page, selector(id));
      const level = row.querySelector('select')!;
      level.value = 'act';
      await level.fire('change');
      await row.querySelector('[data-agent-save]')!.fire('click');
    };
    const byId = q(page, 'form[data-operation="agent_set"]');
    try {
      const firstGrant = holdGrant(first);
      await grantOnRow(first);
      await firstGrant.reached;
      const secondGrant = holdGrant(second);
      byId.querySelector('[name="agent"]')!.value = second;
      byId.querySelector('[name="level"]')!.value = 'act';
      await byId.fire('submit');
      await secondGrant.reached;
      const thirdGrant = holdGrant(third);
      await grantOnRow(third);
      await thirdGrant.reached;
      page.go('#/held');
      await page.until(() => !q(page, '[data-view="held"]').hidden, 'the other view is open');
      firstGrant.release();
      await page.until(() => dialog.open && token.textContent !== '', 'the off-view grant opens the handoff');
      assert.equal(title.textContent, 'Act granted for off-view grant');
      const firstToken = token.textContent;

      secondGrant.release();
      await page.until(() => byId.querySelector('output')!.textContent.includes('act_granted'), 'the change by ID answered');
      thirdGrant.release();
      await page.idle();
      page.go('#/settings');
      await page.until(() => q(page, selector(first)) !== original, 'Settings redraws under the handoff');
      assert.equal(token.textContent, firstToken);
      assert.equal(q(page, selector(first)).textContent.includes(firstToken), false);
      assert.match(q(page, selector(third)).querySelector('.agent-meta')!.textContent, /^Act for you ·/, 'the third grant landed');

      await q(page, '[data-agent-done]').fire('click');
      assert.equal(dialog.open, true);
      assert.equal(title.textContent, 'Act granted for grant by ID');
      const secondToken = token.textContent;
      assert.match(secondToken, /^dla_/);
      assert.notEqual(secondToken, firstToken);
      assert.equal(page.document.textContent.includes(firstToken), false);
      assert.equal(byId.querySelector('output')!.textContent.includes(secondToken), false);

      const signOut = q(page, 'form[data-operation="sign_out"]');
      await signOut.fire('submit');
      await page.until(() => signOut.querySelector('output')!.textContent.includes('signed_out'), 'the session ends with a handoff queued');
      assert.equal(dialog.open, false);
      assert.equal(token.textContent, '');
      await dialog.fire('close');
      assert.equal(dialog.open, false, 'the queued handoff was discarded');
      assert.equal(page.document.textContent.includes(secondToken), false);
    } finally {
      held.forEach(({ release }) => release());
    }
  });
});

test("an agent's change on its way shows on the row drawn again after leaving Settings and coming back, and its answer is said there", async () => {
  const mail = await mailBrief();
  try {
    await withPage('#/settings', { wide: true, on: mail }, async (page) => {
      await page.until(() => page.document.querySelector('[data-agent]') !== null, "the agents' rows");
      const first = q(page, '[data-agent]');
      const id = first.getAttribute('data-agent')!;
      const said = (): PageNode => q(page, `[data-agent="${id}"] .agent-said`);
      const button = (): PageNode & { disabled?: boolean } => q(page, `[data-agent="${id}"] [data-agent-save]`);
      const firstSaid = said();
      await first.querySelector('[role="switch"]')!.fire('click');
      const held = page.hold('agent_set');
      await button().fire('click');
      await held.reached;
      // Settings is left and opened again while the change is on its way.
      page.go('#/held');
      await page.until(() => !q(page, '[data-view="held"]').hidden, 'the held list');
      page.go('#/settings');
      await page.until(() => page.document.querySelector(`[data-agent="${id}"]`) !== null && q(page, `[data-agent="${id}"]`) !== first, 'the row drawn again');
      assert.equal(button().disabled, true, 'the row drawn again is busy');
      assert.equal(said().textContent, screenScript.WAITING_LINE, 'and says it is waiting');
      const sent = page.sent();
      await button().fire('click');
      assert.equal(page.sent(), sent, 'its button sends nothing while the change is on its way');
      held.release();
      await page.until(() => said().textContent.startsWith('changed'), 'the answer on the row on screen');
      assert.equal(button().disabled, false);
      assert.equal(firstSaid.textContent, screenScript.WAITING_LINE, 'the row that was left says nothing more');
      await page.idle();
    });
  } finally {
    await mail.close();
  }
});

test("a late answer to an agent's change from a session that ended frees nothing in the next one: its change for the same agent stays on its way", async () => {
  const mail = await mailBrief();
  try {
    await withPage('#/settings', { wide: true, on: mail, keepCookies: true }, async (page) => {
      await page.until(() => page.document.querySelector('[data-agent]') !== null, "the agents' rows");
      const id = q(page, '[data-agent]').getAttribute('data-agent')!;
      const button = (): PageNode & { disabled?: boolean } => q(page, `[data-agent="${id}"] [data-agent-save]`);
      const edit = () => q(page, `[data-agent="${id}"] [role="switch"]`).fire('click');
      const said = (): PageNode => q(page, `[data-agent="${id}"] .agent-said`);
      // The first session sends a change, and signs out while it is on its way.
      const old = page.hold('agent_set');
      await edit();
      await button().fire('click');
      await old.reached;
      const out = q(page, 'form[data-operation="sign_out"]');
      await out.fire('submit');
      await page.until(() => out.querySelector('output')!.textContent.includes('signed_out'), 'the sign-out answered');
      // A new session signs in, and sends a change for the same agent.
      const signIn = q(page, '[data-view="settings"] form[data-operation="sign_in"]');
      signIn.querySelector('input[name="password"]')!.value = mail.password;
      await signIn.fire('submit');
      await page.until(() => !q(page, '[data-view="brief"]').hidden && signIn.querySelector('output')!.textContent.includes('signed_in'), 'the Brief after signing in');
      page.go('#/settings');
      await page.until(() => page.document.querySelector(`[data-agent="${id}"]`) !== null, "the new session's rows");
      const now = page.hold('agent_set');
      await edit();
      await button().fire('click');
      await now.reached;
      // The first session's answer arrives now.
      old.release();
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      assert.equal(button().disabled, true, "the new session's change is still on its way");
      assert.equal(said().textContent, screenScript.WAITING_LINE);
      const sent = page.sent();
      await button().fire('click');
      assert.equal(page.sent(), sent, 'and is not sent again');
      now.release();
      await page.until(() => said().textContent.startsWith('changed'), "the new session's answer");
      assert.equal(button().disabled, false);
      await page.idle();
    });
  } finally {
    await mail.close();
  }
});

test('"more" is anchored to the one button that opened it, and the walk lists its steps beside each one but the password, the one shown marked', async () => {
  const lumber = it.brief.matters.lumber!;
  await withPage(`#/matter/${lumber}`, { wide: true }, async (page) => {
    const panel = q(page, '[data-panel-matter]');
    await page.until(() => panel.getAttribute('data-shows') === lumber, 'the matter beside the grid');
    const more = panel.querySelector('button[aria-label="More for this matter"]')!;
    assert.equal(more.getAttribute('data-more-anchor'), 'off', 'no anchor before it opens');
    await more.fire('click');
    assert.equal(q(page, '[id="more"]').popoverOpen, true);
    assert.equal(more.getAttribute('data-more-anchor'), 'on', 'the button that opened it is its anchor');
    assert.equal(page.document.querySelectorAll('[data-more-anchor="on"]').length, 1, 'and no other');
    // Another matter beside the grid takes the button away: the menu closes with it.
    const water = it.brief.matters.water!;
    page.go(`#/matter/${water}`);
    await page.until(() => panel.getAttribute('data-shows') === water, 'the other matter beside the grid');
    assert.equal(q(page, '[id="more"]').popoverOpen, false, 'no menu is left open without its button');
    assert.equal(page.document.querySelectorAll('[data-more-anchor="on"]').length, 0);
    await page.idle();
  });
  for (const [hash, step] of [['#/start', 'overview'], ['#/start/mailbox', 'mailbox'], ['#/start/agent', 'agent'], ['#/start/lanes', 'lanes']] as const) {
    await withPage(hash, { wide: true }, async (page) => {
      const nav = q(page, '[data-walk-nav]');
      await page.until(() => !nav.hidden, `the steps listed beside ${step}`);
      const marked = page.document.querySelectorAll('[data-walk-link]').filter((link) => link.getAttribute('aria-current') === 'step');
      assert.deepEqual(marked.map((link) => link.getAttribute('data-walk-link')), [step]);
      assert.equal(q(page, '[data-nav="start"]').getAttribute('aria-current'), 'page', 'Set-up steps is the navigation entry shown');
      await page.idle();
    });
  }
  await withPage('#/start?signin=1', { wide: true }, async (page) => {
    await page.until(() => !q(page, '[data-step="signin"]').hidden, 'the first step');
    assert.equal(q(page, '[data-walk-nav]').hidden, true, 'no steps are offered before the password');
  });
});

test('on a wide screen a key that scrolls, pressed with focus on nothing, puts focus on the region that scrolls on the view shown, so the key scrolls it: no other key does, nor a key with focus on a control, nor any key on a phone', async () => {
  const owner = (page: StandInPage, view: string, name: string): PageNode => q(page, `[data-view="${view}"] [data-scroll="${name}"]`);
  await withPage('#/', { wide: true }, async (page) => {
    await page.until(() => q(page, '[data-kinds]').hidden === false, 'the Brief drawn');
    await page.idle();
    assert.equal(page.document.activeElement, null, 'focus starts on nothing');
    const body = q(page, 'body');
    // A letter, and a key that scrolls held with Control, are not for this.
    await page.document.fire('keydown', { key: 'a' });
    await page.document.fire('keydown', { key: 'End', ctrlKey: true });
    assert.equal(page.document.activeElement, null);
    // Page Down on the Brief: its rows.
    await page.document.fire('keydown', { key: 'PageDown' });
    assert.equal(page.document.activeElement, owner(page, 'brief', 'rows'));
    // With focus on a control the key is the control's own.
    const filter = q(page, '[data-filter]');
    filter.focus();
    await page.document.fire('keydown', { key: ' ', target: filter });
    assert.equal(page.document.activeElement, filter);
    // Each other view: its one page that scrolls, whichever of the keys is pressed.
    for (const [hash, view, key] of [['#/settings', 'settings', 'PageDown'], ['#/search', 'search', ' '], ['#/held', 'held', 'End'], ['#/accounts', 'accounts', 'ArrowDown'], ['#/start', 'start', 'Home']] as const) {
      page.go(hash);
      await page.until(() => !q(page, `[data-view="${view}"]`).hidden, `${view} shown`);
      await page.idle();
      // What had focus on the view before is hidden with it. A browser puts
      // focus back on the page's body then, which the stand-in is told here.
      body.focus();
      await page.document.fire('keydown', { key });
      assert.equal(page.document.activeElement, owner(page, view, 'page'), `${key} on ${view}`);
    }
    // Mail with no conversation open: its list.
    page.go('#/mail');
    await page.until(() => !q(page, '[data-view="mail"]').hidden, 'Mail shown');
    await page.idle();
    body.focus();
    await page.document.fire('keydown', { key: 'PageUp' });
    assert.equal(page.document.activeElement, owner(page, 'mail', 'list'));
  });
  // On a phone the page itself scrolls, and focus is left where it is.
  await withPage('#/settings', { wide: false }, async (page) => {
    await page.until(() => !q(page, '[data-view="settings"]').hidden, 'Settings shown on a phone');
    await page.idle();
    await page.document.fire('keydown', { key: 'PageDown' });
    assert.equal(page.document.activeElement, null);
  });
});

// This test signs the person out, so it is the last.
test('signing out takes everything of the session off the screen: the counts, the grid and its rows, the details, the filter; an answer still on its way is let go; and the Brief shows nothing while it asks again', async () => {
  const grid = stubGrid(WORKS);
  const [first, second] = [it.brief.matters.lumber!, it.brief.matters.deposit!];
  await withPage('#/', { wide: true, grid }, async (page) => {
    const panel = q(page, '[data-panel-matter]');
    await page.until(() => page.document.querySelectorAll('.stub-row').length > 0, 'the rows drawn in the grid');
    // A new agent is made in Settings: its answer shows its token.
    page.go('#/settings');
    await page.until(() => !q(page, '[data-view="settings"]').hidden, 'Settings opens');
    const agent = await openNewAgent(page);
    agent.querySelector('input[name="name"]')!.value = 'shown-agent';
    await agent.fire('submit');
    await page.until(() => !q(page, '[data-agent-created]').hidden, "the new agent's answer");
    const token = q(page, '[data-agent-token]').textContent;
    assert.ok(token.length > 10 && page.document.textContent.includes(token), 'the token is on the screen');
    page.go(`#/matter/${first}`);
    await page.until(() => panel.getAttribute('data-shows') === first, 'the matter beside the grid');
    assert.notEqual(q(page, '[data-nav-count="brief"]').textContent, '');
    assert.notEqual(q(page, '[data-nav-count="waiting"]').textContent, '');
    const filter = q(page, '[data-filter]');
    filter.value = 'Pellworth';
    await filter.fire('input');
    // Sorting's lines are open in full over the status bar.
    await page.until(() => page.document.querySelector('[data-status-item="sorting"]') !== null, 'the status bar');
    await q(page, '[data-status-item="sorting"]').fire('click');
    assert.equal(q(page, '[id="status-detail"]').popoverOpen, true);

    // Another row is selected, and its matter is still on its way when the
    // person signs out.
    const held = page.hold('matter_get');
    page.go(`#/matter/${second}`);
    await held.reached;
    const form = q(page, 'form[data-operation="sign_out"]');
    await form.fire('submit');
    await page.until(() => form.querySelector('output')!.textContent.includes('signed_out'), 'the sign-out answered');

    const nothingShown = (when: string): void => {
      for (const count of page.document.querySelectorAll('[data-nav-count]')) {
        assert.equal(count.textContent, '', `${when}: the ${count.getAttribute('data-nav-count')} count is gone`);
      }
      gridGone(page);
      assert.equal(page.document.querySelectorAll('.stub-row').length, 0, `${when}: no row of the grid`);
      assert.equal(page.document.querySelectorAll('.fallback-row').length, 0, `${when}: no row of the plain list`);
      assert.equal(panel.children.length, 0, `${when}: the details are empty`);
      assert.equal(q(page, '[data-matter]').children.length, 0, `${when}: the matter's page is empty`);
      assert.equal(page.document.querySelectorAll('[data-status-item]').length, 0, `${when}: no item of the session in the status bar`);
      assert.equal(q(page, '[data-freshness]').textContent, 'Not signed in', `${when}: the bar says only that no one is signed in`);
      assert.equal(q(page, '[id="status-detail"]').popoverOpen, false, `${when}: the detail over the status bar is closed`);
      assert.equal(q(page, '[data-status-detail]').children.length, 0, `${when}: and holds no line`);
      assert.equal(q(page, '[data-kinds]').hidden, true, `${when}: the kinds are hidden`);
      assert.equal(q(page, '[data-filter]').value, '', `${when}: the filter is empty`);
      assert.equal(page.document.textContent.includes(token), false, `${when}: the new agent's token is gone`);
      const shown = page.document.querySelectorAll('output').filter((output) => output.children.length > 0);
      assert.ok(shown.every((output) => output === form.querySelector('output')), `${when}: no form shows an answer but the sign-out's own`);
    };
    nothingShown('after signing out');
    assert.equal(grid.made.destroyed, grid.made.created, 'the grid was destroyed');

    // The answer still on its way arrives, and is let go.
    held.release();
    await page.idle();
    nothingShown('after the late answer');

    // The Brief again: nothing of the session shows while the install is
    // asked, and the install sends the person to sign in.
    page.go('#/');
    nothingShown('while the Brief is asked for');
    await page.until(() => !q(page, '[data-view="start"]').hidden && !q(page, '[data-step="signin"]').hidden, 'the walk\'s first step, to sign in');
    await page.idle();
    nothingShown('once sent to sign in');
  });
});

// ---------------------------------------------------------------------------
// Saved views and the person's own fields, on the running screen. Each test
// has an install of its own, as its views and fields are the install's.

type ViewOnScreen = { id: string; version: number; name: string; layout: { columns: { key: string }[]; sort: { key: string; dir: string }[]; group: string } };
type FieldOnScreen = { id: string; version: number; name: string };

const tabsOf = (page: StandInPage): string[] => page.document.querySelectorAll('[data-views] .dg-tab').map((tab) => `${tab.textContent}:${tab.getAttribute('aria-pressed')}`);
const buttonIn = (box: PageNode, text: string): PageNode => {
  const found = box.querySelectorAll('button').find((button) => button.textContent === text);
  assert.ok(found, `a button "${text}"`);
  return found;
};

// A grid that keeps the options of each grid made, so a test can hand over
// a layout as the component's own does when the person tweaks it.
function keepingGrid(): ReturnType<typeof stubGrid> & { options: GridOptions[] } {
  const options: GridOptions[] = [];
  const grid = stubGrid({ ...WORKS, seen: (_rows, given) => void (options.at(-1) === given ? undefined : options.push(given)) });
  return Object.assign(grid, { options });
}

test('historical Source views reopen into one device column without rewriting their server records', async () => {
  const own = await startBriefInstall();
  try {
    const matter = { key: 'matter', width: 280, pin: 'left' };
    const done = { key: 'done', width: 88, pin: 'right' };
    const from = { key: 'from', pin: 'left' };
    const source = { key: 'source', width: 94, pin: 'right' };
    const sort = [{ key: 'from', dir: 'asc' }];
    const varied = [
      { name: 'Old From', old: [matter, from, done], current: [matter, { ...from, width: 112 }, done] },
      { name: 'Old Source', old: [matter, done, source], current: [matter, done, { ...source, key: 'from' }] },
      { name: 'Old Both', old: [matter, from, done, source], current: [matter, done, { ...source, key: 'from' }] },
    ];
    for (const { name, old } of varied) {
      assert.equal((await own.atCommandLine.call('view_save', { name, layout: JSON.stringify({ columns: old, sort, group: 'from' }) })).result, 'saved');
    }
    const viewsBefore = (await own.atCommandLine.call('view_list')).views;
    const local = recordingStorage();
    for (const { name, old, current } of varied) {
      const grid = keepingGrid();
      const expected = { columns: current, sort, group: 'from', filters: [] };
      // A reload can meet the old raw slot before the person touches a view.
      const oldSlot = JSON.stringify({ columns: old, sort, group: 'from' });
      local.kept.set('diligent-brief-layout-wide', oldSlot);
      await withPage('#/', { wide: true, grid, on: own, window: { localStorage: local.storage } }, async (page) => {
        await page.until(() => grid.options.length > 0 && tabsOf(page).includes(`${name}:true`), 'the normalized old device layout');
        assert.deepEqual(grid.options.at(-1)!.savedLayout.load(), expected);
        assert.equal(local.kept.get('diligent-brief-layout-wide'), oldSlot, 'reading kept the raw slot untouched');
        await buttonIn(q(page, '[data-views]'), 'Standard').fire('click');
        await page.until(() => tabsOf(page)[0] === 'Standard:true', 'Standard selected');
        await page.idle();
        await buttonIn(q(page, '[data-views]'), name).fire('click');
        await page.until(() => tabsOf(page).includes(`${name}:true`), 'the named view reopened');
        await page.idle();
        assert.deepEqual(grid.options.at(-1)!.savedLayout.load(), expected);
        assert.deepEqual(JSON.parse(local.kept.get('diligent-brief-layout-wide')!), expected);
      });
    }
    assert.deepEqual((await own.atCommandLine.call('view_list')).views, viewsBefore);
  } finally {
    await own.close();
  }
});

test("choosing a saved view copies it into this device's layout and makes the grid again with it; a tweak stays on the device, and on a phone a view brings its sort and grouping only, with nothing to save", async () => {
  const own = await startBriefInstall();
  try {
    const stage = (await own.atCommandLine.call('field_add', { name: 'Stage', type: 'choice', choices: 'Quote\nBooked' })).field as FieldOnScreen;
    const layout = { columns: [{ key: 'matter', width: 300, pin: 'left' }, { key: `f-${stage.id}`, width: 100 }, { key: 'wait', width: 80 }], sort: [{ key: 'wait', dir: 'desc' }], group: `f-${stage.id}` };
    const view = (await own.atCommandLine.call('view_save', { name: 'By stage', layout: JSON.stringify(layout) })).view as ViewOnScreen;
    const local = recordingStorage();
    const grid = keepingGrid();
    await withPage('#/', { wide: true, grid, on: own, window: { localStorage: local.storage } }, async (page) => {
      await page.until(() => tabsOf(page).length === 2, 'the saved views');
      assert.deepEqual(tabsOf(page), ['Standard:true', 'By stage:false']);
      assert.equal(q(page, '[data-views-open]').hidden, false, 'a wider screen can save');
      const [made, rendered] = [grid.made.created, grid.made.rendered];
      await buttonIn(q(page, '[data-views]'), 'By stage').fire('click');
      await page.until(() => grid.made.created === made + 1 && grid.made.rendered === rendered + 1 && tabsOf(page)[1] === 'By stage:true', 'the grid made again and drawn, with the view chosen');
      assert.deepEqual(JSON.parse(local.kept.get('diligent-brief-layout-wide')!), { ...layout, filters: [] });
      assert.deepEqual(grid.options.at(-1)!.savedLayout.load(), { ...layout, filters: [] }, 'the grid draws the device\'s layout, which is now the view\'s');
      // A tweak afterwards is this device's alone, and the tab is no longer chosen.
      grid.options.at(-1)!.savedLayout.save({ ...layout, sort: [{ key: 'matter', dir: 'asc' }] });
      await page.until(() => tabsOf(page)[1] === 'By stage:false', 'the tab no longer chosen');
      assert.deepEqual(((await own.atCommandLine.call('view_list')).views as ViewOnScreen[])[0]!.layout, layout, 'the view itself is as it was saved');
      // Standard is the grid's first layout again.
      const before = grid.made.rendered;
      await buttonIn(q(page, '[data-views]'), 'Standard').fire('click');
      await page.until(() => tabsOf(page)[0] === 'Standard:true' && grid.made.rendered > before, 'Standard chosen, and the grid drawn again');
    });
    const phoneGrid = keepingGrid();
    await withPage('#/', { wide: false, grid: phoneGrid, on: own, window: { localStorage: local.storage } }, async (page) => {
      await page.until(() => tabsOf(page).length === 2 && phoneGrid.made.rendered === 1, 'the saved views on a phone');
      assert.equal(q(page, '[data-views-open]').hidden, true, 'a phone only chooses');
      await buttonIn(q(page, '[data-views]'), 'By stage').fire('click');
      await page.until(() => tabsOf(page)[1] === 'By stage:true' && phoneGrid.made.rendered === 2, 'the view chosen on a phone, and the grid drawn again');
      const phone = JSON.parse(local.kept.get('diligent-brief-layout-narrow')!) as typeof layout;
      assert.deepEqual(phone.columns, [{ key: 'matter' }, { key: 'from' }], 'the phone keeps its Source choice without storing width or Done');
      assert.deepEqual([phone.sort, phone.group], [layout.sort, layout.group]);
    });
    // No ID or name of a view is in the browser's storage.
    for (const write of local.writes) {
      assert.match(write.key, /^diligent-brief-layout-(wide|narrow)$/);
      assert.equal(write.value?.includes(view.id) ?? false, false);
      assert.equal(write.value?.includes('By stage') ?? false, false);
    }
  } finally {
    await own.close();
  }
});

test('the views sheet saves the layout as a new view, and updates or removes the one chosen; a refusal is said in it; a change made elsewhere first closes it, saying nothing typed was saved; it sends one change at a time', async () => {
  const own = await startBriefInstall();
  try {
    const local = recordingStorage();
    const grid = keepingGrid();
    const listed = async (): Promise<ViewOnScreen[]> => (await own.atCommandLine.call('view_list')).views as ViewOnScreen[];
    await withPage('#/', { wide: true, grid, on: own, window: { localStorage: local.storage } }, async (page) => {
      const sheet = q(page, '[id="views-sheet"]');
      const notice = q(page, '[data-notice-text]');
      await page.until(() => tabsOf(page).length === 1 && grid.options.length > 0, 'the strip and grid');
      const { defaultView, savedLayout } = grid.options.at(-1)!;
      const columns = [...defaultView.columns];
      const wait = columns.findIndex((column) => column.key === 'wait');
      assert.equal(columns[wait + 1]?.key, 'lane', 'Lane starts after Wait');
      [columns[wait], columns[wait + 1]] = [columns[wait + 1]!, columns[wait]!];
      const moved = { ...defaultView, columns };
      savedLayout.update(moved);
      await page.until(() => tabsOf(page).includes('Standard:false'), 'the wide draft differs from Standard');
      assert.deepEqual(savedLayout.load(), { ...moved, filters: [] }, 'the wide adapter reads the draft');
      assert.equal(local.kept.has('diligent-brief-layout-wide'), false, 'a move alone does not write to the device');
      await q(page, '[data-views-open]').fire('click');
      assert.equal(sheet.popoverOpen, true);
      q(page, '[data-view-name]').value = 'Mine';
      await buttonIn(sheet, 'Save as a new view').fire('click');
      await page.until(() => notice.textContent === 'Saved the view "Mine".', 'the notice');
      assert.equal(sheet.popoverOpen, false);
      const [mine] = await listed();
      assert.equal(mine!.name, 'Mine');
      const order = columns.map((column) => column.key);
      assert.deepEqual(mine!.layout.columns.map((column) => column.key), order, 'Save view stores the moved column order');
      const kept = JSON.parse(local.kept.get('diligent-brief-layout-wide')!) as typeof moved;
      assert.deepEqual(kept.columns.map((column) => column.key), order, 'explicit save keeps that order for reload');
      await page.until(() => tabsOf(page).includes('Mine:true'), 'the new view chosen, as the device shows it');

      // A refusal is said in the sheet, and what was typed is kept.
      await q(page, '[data-views-open]').fire('click');
      q(page, '[data-view-name]').value = 'MINE';
      await buttonIn(sheet, 'Save as a new view').fire('click');
      await page.until(() => sheet.querySelector('[data-sheet-said]')!.textContent.includes('Another saved view') || sheet.querySelector('[data-sheet-said]')!.textContent.includes('already called'), 'the refusal in the sheet');
      assert.equal(sheet.popoverOpen, true);
      assert.equal(q(page, '[data-view-name]').value, 'MINE');

      // Changed at the command line first: the sheet closes, saying nothing was saved.
      assert.equal((await own.atCommandLine.call('view_save', { view: mine!.id, version: 1, name: 'Mine', layout: JSON.stringify({ columns: [], sort: [], group: 'lane' }) })).result, 'saved');
      await buttonIn(sheet, 'Remove "Mine"').fire('click');
      await page.until(() => notice.textContent === screenScript.SHEET_WORDS.changed, 'the notice that nothing was saved');
      assert.equal(sheet.popoverOpen, false);
      assert.equal((await listed()).length, 1, 'the view is still there');

      // One change at a time: a second press while one is on its way sends nothing.
      await page.until(() => tabsOf(page).includes('Mine:false'), 'the view as it is now');
      await q(page, '[data-views-open]').fire('click');
      const held = page.hold('view_save');
      const update = buttonIn(sheet, 'Update "Mine" to this layout');
      const pressed = update.fire('click');
      await held.reached;
      assert.equal((update as PageNode & { disabled?: boolean }).disabled, true, 'busy while on its way');
      const sent = page.sent();
      await update.fire('click');
      await buttonIn(sheet, 'Remove "Mine"').fire('click');
      assert.equal(page.sent(), sent, 'nothing more was sent');
      held.release();
      await pressed;
      await page.until(() => notice.textContent === 'Updated the view "Mine".', 'the update');
      await q(page, '[data-views-open]').fire('click');
      await buttonIn(sheet, 'Remove "Mine"').fire('click');
      await page.until(() => notice.textContent === 'Removed the view "Mine".', 'the removal');
      assert.deepEqual(await listed(), []);
    });
  } finally {
    await own.close();
  }
});

test('a views sheet open when the screen goes narrow closes, and sends nothing', async () => {
  const own = await startBriefInstall();
  try {
    const screenNow = { wide: true, on: own, grid: keepingGrid(), window: { localStorage: recordingStorage().storage } };
    await withPage('#/', screenNow, async (page) => {
      const sheet = q(page, '[id="views-sheet"]');
      await page.until(() => tabsOf(page).length === 1, 'the strip');
      await q(page, '[data-views-open]').fire('click');
      q(page, '[data-view-name]').value = 'Typed wide';
      const save = buttonIn(sheet, 'Save as a new view');
      // The screen goes narrow: the browser tells the page by its media query.
      screenNow.wide = false;
      await page.mediaChanged();
      await page.until(() => !sheet.popoverOpen, 'the sheet closed');
      assert.equal(q(page, '[data-views-open]').hidden, true);
      await save.fire('click');
      await page.idle();
      assert.deepEqual((await own.atCommandLine.call('view_list')).views, [], 'nothing was saved');
    });
  } finally {
    await own.close();
  }
});

test("the person's fields: Add field gives the grid a column titled with the name as words, Rename renames it, and Remove takes the column away while its values are kept", async () => {
  const own = await startBriefInstall();
  try {
    const grid = keepingGrid();
    const titles = (): string[] => grid.options.at(-1)!.columns.map((column) => (column as { title?: string }).title ?? '');
    const markup = '<img src=x onerror=MARK>';
    await withPage(`#/matter/${own.brief.matters.water}`, { wide: true, grid, on: own }, async (page) => {
      const sheet = q(page, '[id="fields-sheet"]');
      const notice = q(page, '[data-notice-text]');
      await page.until(() => q(page, '[data-panel-matter]').getAttribute('data-shows') === own.brief.matters.water, 'the matter beside the grid');
      await q(page, '[data-fields-open]').fire('click');
      assert.equal(sheet.popoverOpen, true);
      const pictures = () => page.document.querySelectorAll('img').map((node) => ({
        className: node.getAttribute('class'),
        src: node.getAttribute('src'),
      }));
      const before = pictures();
      q(page, '[data-field-name]').value = markup;
      await buttonIn(sheet, 'Add field').fire('click');
      await page.until(() => notice.textContent === `Added the field "${markup}".`, 'the notice');
      // The title the grid is handed reads the same, with no character that starts markup.
      await page.until(() => titles().includes('＜img src=x onerror=MARK＞'), 'the column');
      const panel = q(page, '[data-panel-matter]');
      await page.until(() => panel.querySelectorAll('.field-label').some((label) => label.textContent === markup), 'the field on the matter');
      // The name is words everywhere: no node was made from it.
      // The pictures stay the ones this install already showed: its own two marks.
      assert.deepEqual(pictures(), before);
      assert.deepEqual(before, [
        { className: 'home-mark', src: '/icon-small.svg' },
        { className: 'signin-mark', src: '/icon-small.svg' },
      ]);
      const [field] = (await own.atCommandLine.call('field_list')).fields as FieldOnScreen[];
      assert.equal((await own.atCommandLine.call('matter_field_set', { matter: own.brief.matters.water, version: ((await own.atCommandLine.call('matter_get', { matter: own.brief.matters.water })).matter as Matter).version, field: field!.id, field_version: field!.version, value: 'Kept' })).result, 'changed');

      await q(page, '[data-fields-open]').fire('click');
      const row = sheet.querySelector(`[data-field-row="${field!.id}"]`)!;
      row.querySelector('input')!.value = 'Gate code';
      await buttonIn(row, 'Rename').fire('click');
      await page.until(() => notice.textContent === 'Renamed the field to "Gate code".', 'the rename');
      await page.until(() => titles().includes('Gate code'), 'the column renamed');

      await q(page, '[data-fields-open]').fire('click');
      await buttonIn(sheet.querySelector(`[data-field-row="${field!.id}"]`)!, 'Remove').fire('click');
      await page.until(() => notice.textContent === 'Removed the field "Gate code". The values it held are kept.', 'the removal');
      await page.until(() => !titles().includes('Gate code'), 'the column gone');
      const all = (await own.atCommandLine.call('field_list')).fields as (FieldOnScreen & { archived: boolean })[];
      assert.equal(all[0]!.archived, true);
      assert.deepEqual((await own.atCommandLine.call('field_change', { field: field!.id, version: all[0]!.version, archived: false })).result, 'changed');
      assert.equal(((await own.atCommandLine.call('matter_get', { matter: own.brief.matters.water })).values as Record<string, string>)[field!.id], 'Kept');
    });
  } finally {
    await own.close();
  }
});

test("a field's value is edited on the matter beside the grid and on its own page, under the draft and version rule of the matter's own fields", async () => {
  const own = await startBriefInstall();
  try {
    const budget = (await own.atCommandLine.call('field_add', { name: 'Budget', type: 'number' })).field as FieldOnScreen;
    const id = own.brief.matters.water!;
    const valuesNow = async (): Promise<Record<string, string>> => (await own.atCommandLine.call('matter_get', { matter: id })).values as Record<string, string>;
    const editBudget = async (box: PageNode, value: string): Promise<PageNode> => {
      await box.querySelector('button[aria-label="Edit budget"]')!.fire('click');
      const control = box.querySelector('.field-edit [aria-label="Budget"]')!;
      control.value = value;
      await control.fire('input');
      return control;
    };
    await withPage(`#/matter/${id}`, { wide: true, grid: keepingGrid(), on: own }, async (page) => {
      const panel = q(page, '[data-panel-matter]');
      await page.until(() => panel.getAttribute('data-shows') === id, 'the matter beside the grid');
      await editBudget(panel, '1200');
      await panel.querySelector('.field-edit')!.fire('submit');
      await page.until(() => panel.querySelectorAll('.field-value').some((value) => value.textContent === '1200'), 'the value shown');
      assert.equal((await valuesNow())[budget.id], '1200');

      // Typed, then the matter changes elsewhere before the save is sent: the
      // save is refused, nothing is written over, and the typing is kept and
      // says the matter changed.
      await editBudget(panel, '1300');
      const version = ((await own.atCommandLine.call('matter_get', { matter: id })).matter as Matter).version;
      assert.equal((await own.atCommandLine.call('matter_edit', { matter: id, version, title: 'Water bill, changed elsewhere' })).result, 'changed');
      await panel.querySelector('.field-edit')!.fire('submit');
      await page.until(() => q(page, '[data-notice-text]').textContent === 'Someone changed this matter first. What you typed is kept.', 'the notice');
      assert.equal((await valuesNow())[budget.id], '1200', 'nothing written over');
      await page.until(() => noteOf(panel) !== null && panel.querySelector('.field-edit [aria-label="Budget"]')?.value === '1300', 'the typing kept, with the note');
    });
    await withPage(`#/matter/${id}`, { wide: false, grid: keepingGrid(), on: own }, async (page) => {
      const box = q(page, '[data-matter]');
      await page.until(() => box.getAttribute('data-shows') === id, 'the matter on its own page');
      await editBudget(box, '-3.25');
      await box.querySelector('.field-edit')!.fire('submit');
      await page.until(() => box.querySelectorAll('.field-value').some((value) => value.textContent === '-3.25'), 'the value on the page');
      assert.equal((await valuesNow())[budget.id], '-3.25');
    });
  } finally {
    await own.close();
  }
});

test('signing out closes the views and fields sheets, and lets go of what was typed in them and of the saved views', async () => {
  const own = await startBriefInstall();
  try {
    assert.equal((await own.atCommandLine.call('view_save', { name: 'Kept views', layout: JSON.stringify({ columns: [], sort: [], group: '' }) })).result, 'saved');
    await withPage('#/', { wide: true, grid: keepingGrid(), on: own, window: { localStorage: recordingStorage().storage } }, async (page) => {
      await page.until(() => tabsOf(page).length === 2, 'the strip');
      // This test submits the hidden Settings form while both sheets stay open.
      await page.idle();
      await q(page, '[data-fields-open]').fire('click');
      q(page, '[data-field-name]').value = 'MARK-typed';
      await q(page, '[data-views-open]').fire('click');
      const form = q(page, 'form[data-operation="sign_out"]');
      await form.fire('submit');
      await page.until(() => form.querySelector('output')!.textContent.includes('signed_out'), 'the sign-out answered');
      for (const id of ['[id="views-sheet"]', '[id="fields-sheet"]']) {
        assert.equal(q(page, id).popoverOpen, false, id);
        assert.equal(q(page, id).children.length, 0, id);
      }
      assert.deepEqual(tabsOf(page), []);
      assert.equal(page.document.textContent.includes('MARK-typed'), false);
      assert.equal(page.document.textContent.includes('Kept views'), false);
    });
  } finally {
    await own.close();
  }
});

test("while a sheet's change is on its way nothing in it can be changed and it cannot be opened again; a new sign-in frees it, and the late answer of the session before touches nothing, even while the new session's change is on its way", async () => {
  // An install of its own, whose password this test knows, so the page can
  // sign out and sign in again as the person would.
  const install = await startInstall();
  const password = madeUp('password');
  const onScreen = screen(install);
  try {
    assert.equal((await onScreen.call('password_set', { code: install.setupCode, password })).result, 'set');
    assert.equal((await onScreen.call('sign_in', { password })).result, 'signed_in');
    await loadMadeUpBrief(await install.database(), 'diligent');
    await withPage('#/', { wide: true, grid: keepingGrid(), on: { install, onScreen }, keepCookies: true }, async (page) => {
      const sheet = q(page, '[id="fields-sheet"]');
      const notice = q(page, '[data-notice-text]');
      await page.until(() => page.document.querySelectorAll('[data-views] .dg-tab').length === 1, 'the strip');
      await q(page, '[data-fields-open]').fire('click');
      const name = q(page, '[data-field-name]');
      name.value = 'Old session field';
      const held = page.hold('field_add');
      // The press settles only when its change has been dealt with.
      const pressed = buttonIn(sheet, 'Add field').fire('click');
      await held.reached;
      const flag = (node: PageNode, which: 'readOnly' | 'disabled'): boolean | undefined => (node as PageNode & { readOnly?: boolean; disabled?: boolean })[which];
      assert.equal(sheet.getAttribute('aria-busy'), 'true');
      assert.equal(flag(name, 'readOnly'), true, 'the name cannot be changed');
      assert.equal(flag(q(page, '[data-field-type]'), 'disabled'), true, 'nor what it holds');
      assert.equal(flag(buttonIn(sheet, 'Add field'), 'disabled'), true);
      // Opening it again draws nothing new: it is the same sheet, as it was sent.
      await q(page, '[data-fields-open]').fire('click');
      assert.equal(q(page, '[data-field-name]'), name);

      // The person signs out, and signs in again: a new session.
      const out = q(page, 'form[data-operation="sign_out"]');
      await out.fire('submit');
      await page.until(() => out.querySelector('output')!.textContent.includes('signed_out'), 'the sign-out answered');
      assert.equal(sheet.getAttribute('aria-busy'), 'false');
      assert.equal(sheet.children.length, 0);
      const signIn = q(page, 'form[data-operation="sign_in"]');
      signIn.querySelector('[name="password"]')!.value = password;
      await signIn.fire('submit');
      await page.until(() => signIn.querySelector('output')!.textContent.includes('signed_in'), 'the new sign-in');
      // The page was on the Brief all along, so it is opened again by its address.
      page.go('#/?session=2');
      await page.until(() => page.document.querySelectorAll('[data-views] .dg-tab').length === 1, 'the Brief of the new session');

      // The new session's change goes on its way and is held.
      await q(page, '[data-fields-open]').fire('click');
      const fresh = q(page, '[data-field-name]');
      assert.notEqual(fresh, name, 'the sheet is drawn afresh');
      fresh.value = 'New session field';
      const second = page.hold('field_add');
      const sending = buttonIn(sheet, 'Add field').fire('click');
      await second.reached;

      // The old answer comes, and everything that follows it is done.
      held.release();
      await pressed;
      // It touched nothing: the new sheet is as it was sent, still on its
      // way, and a second press sends nothing.
      assert.equal(sheet.popoverOpen, true, 'the old answer did not close the new sheet');
      assert.equal(sheet.getAttribute('aria-busy'), 'true', 'the new change is still on its way');
      assert.equal(q(page, '[data-field-name]').value, 'New session field');
      assert.equal(sheet.querySelector('[data-sheet-said]')!.textContent, '');
      assert.equal(notice.textContent, '');
      const sent = page.sent();
      await buttonIn(sheet, 'Add field').fire('click');
      assert.equal(page.sent(), sent, 'nothing more was sent');

      // The new change's own answer is the one that closes the sheet.
      second.release();
      await sending;
      await page.until(() => notice.textContent === 'Added the field "New session field".', 'the new change answered');
      assert.equal(sheet.popoverOpen, false);
      await page.idle();
    });
  } finally {
    await install.close();
  }
});

test('the fields sheet asks for choices only for a field of one choice', async () => {
  const own = await startBriefInstall();
  try {
    await withPage('#/', { wide: true, grid: keepingGrid(), on: own }, async (page) => {
      await page.until(() => page.document.querySelectorAll('[data-views] .dg-tab').length === 1, 'the strip');
      await q(page, '[data-fields-open]').fire('click');
      const label = q(page, '[data-field-choices-label]');
      const type = q(page, '[data-field-type]');
      assert.equal(label.hidden, true);
      type.value = 'choice';
      await type.fire('change');
      assert.equal(label.hidden, false);
      type.value = 'date';
      await type.fire('change');
      assert.equal(label.hidden, true);
    });
  } finally {
    await own.close();
  }
});

test("a choice saved from an editor whose field changed since it was shown answers as changed: nothing is saved, and the choice made is kept", async () => {
  const own = await startBriefInstall();
  try {
    const stage = (await own.atCommandLine.call('field_add', { name: 'Stage', type: 'choice', choices: 'Quote\nBooked' })).field as FieldOnScreen;
    const id = own.brief.matters.water!;
    await withPage(`#/matter/${id}`, { wide: true, grid: keepingGrid(), on: own }, async (page) => {
      const panel = q(page, '[data-panel-matter]');
      await page.until(() => panel.getAttribute('data-shows') === id && panel.querySelector('button[aria-label="Edit stage"]') !== null, 'the matter beside the grid');
      await panel.querySelector('button[aria-label="Edit stage"]')!.fire('click');
      const control = panel.querySelector('.field-edit [aria-label="Stage"]')!;
      control.value = 'c1';
      await control.fire('input');
      // The choice is renamed at the command line before the save is sent.
      assert.equal((await own.atCommandLine.call('field_change', { field: stage.id, version: stage.version, choices: 'Estimate\nBooked' })).result, 'changed');
      await panel.querySelector('.field-edit')!.fire('submit');
      await page.until(() => q(page, '[data-notice-text]').textContent === 'Someone changed the field "Stage" first. What you chose is kept.', 'the notice');
      assert.deepEqual((await own.atCommandLine.call('matter_get', { matter: id })).values, {}, 'nothing saved');
      // Drawn again, the control holds the choice made and shows its name as it is now.
      await page.until(() => {
        const now = panel.querySelector('.field-edit [aria-label="Stage"]');
        return now !== null && now !== control && now.value === 'c1' && now.querySelectorAll('option').some((option) => option.textContent === 'Estimate');
      }, 'the choice kept, under its name now');
      await page.idle();
    });
  } finally {
    await own.close();
  }
});

test("a choice keeps the field's version it was chosen against across a redraw, the width change included: the control says the field changed, Save is refused once, and saving again saves the choice", async () => {
  const own = await startBriefInstall();
  try {
    const stage = (await own.atCommandLine.call('field_add', { name: 'Stage', type: 'choice', choices: 'Quote\nBooked' })).field as FieldOnScreen;
    const id = own.brief.matters.water!;
    const screenNow = { wide: true, on: own, grid: keepingGrid() };
    await withPage(`#/matter/${id}`, screenNow, async (page) => {
      const panel = q(page, '[data-panel-matter]');
      await page.until(() => panel.getAttribute('data-shows') === id && panel.querySelector('button[aria-label="Edit stage"]') !== null, 'the matter beside the grid');
      await panel.querySelector('button[aria-label="Edit stage"]')!.fire('click');
      const control = panel.querySelector('.field-edit [aria-label="Stage"]')!;
      control.value = 'c1';
      await control.fire('input');
      // The choice is renamed at the command line, and then the screen
      // crosses to a phone, so the matter is drawn again on its own page.
      assert.equal((await own.atCommandLine.call('field_change', { field: stage.id, version: stage.version, choices: 'Estimate\nBooked' })).result, 'changed');
      // Told by the media queries, as a browser tells it.
      screenNow.wide = false;
      await page.mediaChanged();
      const box = q(page, '[data-matter]');
      const stageControl = (): PageNode | null => box.querySelector('.field-edit [aria-label="Stage"]');
      await page.until(
        () => box.getAttribute('data-shows') === id && stageControl()?.value === 'c1' && stageControl()!.querySelectorAll('option').some((option) => option.textContent === 'Estimate'),
        'the choice kept, under its name now, on the phone',
      );
      assert.equal(noteOf(box), 'This field changed since you chose. What you chose is kept: check it, then save.');
      // Save sends the version it was chosen against: refused, and nothing saved.
      await box.querySelector('.field-edit')!.fire('submit');
      await page.until(() => q(page, '[data-notice-text]').textContent === 'Someone changed the field "Stage" first. What you chose is kept.', 'the notice');
      assert.deepEqual((await own.atCommandLine.call('matter_get', { matter: id })).values, {}, 'nothing saved');
      // The conflict is the draft's own: drawn again, the control says so.
      // Saved from it, as the person has now seen it, it is saved.
      await page.until(() => stageControl()?.value === 'c1' && noteOf(box) === CONFLICT_NOTE && box.querySelector('.field-edit button[type="submit"]')?.textContent === 'Save', 'the choice kept, with the conflict said');
      await box.querySelector('.field-edit')!.fire('submit');
      await page.until(() => box.querySelectorAll('.field-value').some((value) => value.textContent === 'Estimate'), 'the choice saved');
      assert.deepEqual((await own.atCommandLine.call('matter_get', { matter: id })).values, { [stage.id]: 'c1' });
      await page.idle();
    });
  } finally {
    await own.close();
  }
});

test("Settings' form clears a value of a field on a matter, sending it empty", async () => {
  const own = await startBriefInstall();
  try {
    const budget = (await own.atCommandLine.call('field_add', { name: 'Budget', type: 'number' })).field as FieldOnScreen;
    const id = own.brief.matters.water!;
    const version = ((await own.atCommandLine.call('matter_get', { matter: id })).matter as Matter).version;
    assert.equal((await own.atCommandLine.call('matter_field_set', { matter: id, version, field: budget.id, field_version: budget.version, value: '12' })).result, 'changed');
    await withPage('#/settings', { wide: true, on: own }, async (page) => {
      const form = q(page, 'form[data-operation="matter_field_set"]');
      for (const [name, value] of [['matter', id], ['version', String(version + 1)], ['field', budget.id], ['field_version', String(budget.version)], ['value', '']]) {
        form.querySelector(`[name="${name}"]`)!.value = value!;
      }
      await form.fire('submit');
      await page.until(() => form.querySelector('output')!.textContent.includes('changed'), 'the answer');
    });
    assert.deepEqual((await own.atCommandLine.call('matter_get', { matter: id })).values, {});
  } finally {
    await own.close();
  }
});

const CONFLICT_NOTE = 'Someone changed this field first. What you chose is kept: check it, then save to keep it.';

test("a conflict a save finds is kept with the choice, so it is said after the screen crosses the wide line while Save is on its way, and the choice is saved only when saved again", async () => {
  const own = await startBriefInstall();
  try {
    const stage = (await own.atCommandLine.call('field_add', { name: 'Stage', type: 'choice', choices: 'Quote\nBooked' })).field as FieldOnScreen;
    const id = own.brief.matters.water!;
    const screenNow = { wide: true, on: own, grid: keepingGrid() };
    await withPage(`#/matter/${id}`, screenNow, async (page) => {
      const panel = q(page, '[data-panel-matter]');
      await page.until(() => panel.getAttribute('data-shows') === id && panel.querySelector('button[aria-label="Edit stage"]') !== null, 'the matter beside the grid');
      await panel.querySelector('button[aria-label="Edit stage"]')!.fire('click');
      const control = panel.querySelector('.field-edit [aria-label="Stage"]')!;
      control.value = 'c1';
      await control.fire('input');
      assert.equal((await own.atCommandLine.call('field_change', { field: stage.id, version: stage.version, choices: 'Estimate\nBooked' })).result, 'changed');
      // Save goes, and while it is on its way the screen crosses to a phone.
      const held = page.hold('matter_field_set');
      await panel.querySelector('.field-edit')!.fire('submit');
      await held.reached;
      // Told by the media queries, as a browser tells it.
      screenNow.wide = false;
      await page.mediaChanged();
      const box = q(page, '[data-matter]');
      await page.until(() => box.getAttribute('data-shows') === id, 'the matter on its own page');
      held.release();
      const stageControl = (): PageNode | null => box.querySelector('.field-edit [aria-label="Stage"]');
      await page.until(() => stageControl()?.value === 'c1' && noteOf(box) === CONFLICT_NOTE && box.querySelector('.field-edit button[type="submit"]')?.textContent === 'Save', 'the conflict said on the phone');
      assert.deepEqual((await own.atCommandLine.call('matter_get', { matter: id })).values, {}, 'nothing saved');
      await box.querySelector('.field-edit')!.fire('submit');
      await page.until(() => box.querySelectorAll('.field-value').some((value) => value.textContent === 'Estimate'), 'the choice saved once confirmed');
      assert.deepEqual((await own.atCommandLine.call('matter_get', { matter: id })).values, { [stage.id]: 'c1' });
      await page.idle();
    });
  } finally {
    await own.close();
  }
});

test("a sheet whose change is on its way cannot be closed, and a refusal is said in it with what was typed; on a phone a refused view is said in a notice", async () => {
  const own = await startBriefInstall();
  try {
    assert.equal((await own.atCommandLine.call('field_add', { name: 'Budget', type: 'number' })).result, 'added');
    assert.equal((await own.atCommandLine.call('view_save', { name: 'Mine', layout: JSON.stringify({ columns: [], sort: [], group: '' }) })).result, 'saved');
    const screenNow = { wide: true, on: own, grid: keepingGrid(), window: { localStorage: recordingStorage().storage } };
    await withPage('#/', screenNow, async (page) => {
      const fields = q(page, '[id="fields-sheet"]');
      const views = q(page, '[id="views-sheet"]');
      await page.until(() => tabsOf(page).length === 2, 'the strip');
      // Neither closes by a tap elsewhere or Escape: only by its own Close.
      assert.equal(fields.getAttribute('popover'), 'manual');
      assert.equal(views.getAttribute('popover'), 'manual');
      await q(page, '[data-fields-open]').fire('click');
      q(page, '[data-field-name]').value = 'budget';
      const held = page.hold('field_add');
      const pressed = buttonIn(fields, 'Add field').fire('click');
      await held.reached;
      const close = buttonIn(fields, 'Close');
      assert.equal((close as PageNode & { disabled?: boolean }).disabled, true, 'Close is off while the change is on its way');
      held.release();
      await pressed;
      assert.equal(fields.popoverOpen, true);
      assert.ok(fields.querySelector('[data-sheet-said]')!.textContent.includes('already called'), 'the refusal is said in the sheet');
      assert.equal(q(page, '[data-field-name]').value, 'budget', 'what was typed is kept');
      assert.equal((close as PageNode & { disabled?: boolean }).disabled, false);
      await close.fire('click');
      assert.equal(fields.popoverOpen, false);

      // A view refused after the screen went narrow on its way: said in a notice.
      await q(page, '[data-views-open]').fire('click');
      q(page, '[data-view-name]').value = 'MINE';
      const viewHeld = page.hold('view_save');
      const saving = buttonIn(views, 'Save as a new view').fire('click');
      await viewHeld.reached;
      // The screen goes narrow, told by the media query, as a browser tells it.
      screenNow.wide = false;
      await page.mediaChanged();
      await page.until(() => q(page, '[data-views-open]').hidden, 'the phone\'s strip');
      assert.equal(views.popoverOpen, true, 'a sheet whose change is on its way stays open');
      viewHeld.release();
      await saving;
      assert.equal(views.popoverOpen, false);
      assert.ok(q(page, '[data-notice-text]').textContent.includes('already called'), 'the refusal is said in a notice');
      await page.idle();
    });
  } finally {
    await own.close();
  }
});

test('an empty Brief still offers Add field', async () => {
  const install = await startInstall();
  const onScreen = screen(install);
  try {
    const password = madeUp('password');
    assert.equal((await onScreen.call('password_set', { code: install.setupCode, password })).result, 'set');
    assert.equal((await onScreen.call('sign_in', { password })).result, 'signed_in');
    await withPage('#/', { wide: true, grid: keepingGrid(), on: { install, onScreen } }, async (page) => {
      await page.until(() => q(page, '[data-brief-state]').textContent === 'Nothing needs you right now.', 'the empty Brief');
      await page.until(() => !q(page, '[data-views-bar]').hidden, 'the bar of views and fields');
      assert.equal(q(page, '[data-fields-open]').hidden, false);
      await q(page, '[data-fields-open]').fire('click');
      assert.equal(q(page, '[id="fields-sheet"]').popoverOpen, true);
    });
  } finally {
    await install.close();
  }
});

test("when the matter and the field have both changed, the control says both, and a choice is saved only once the field's change was said", async () => {
  const own = await startBriefInstall();
  try {
    const stage = (await own.atCommandLine.call('field_add', { name: 'Stage', type: 'choice', choices: 'Quote\nBooked' })).field as FieldOnScreen;
    const id = own.brief.matters.water!;
    await withPage(`#/matter/${id}`, { wide: true, grid: keepingGrid(), on: own }, async (page) => {
      const panel = q(page, '[data-panel-matter]');
      const notes = (): string[] => panel.querySelectorAll('.field-note').map((note) => note.textContent);
      await page.until(() => panel.getAttribute('data-shows') === id && panel.querySelector('button[aria-label="Edit stage"]') !== null, 'the matter beside the grid');
      await panel.querySelector('button[aria-label="Edit stage"]')!.fire('click');
      const control = panel.querySelector('.field-edit [aria-label="Stage"]')!;
      control.value = 'c1';
      await control.fire('input');
      // Elsewhere, the choice is renamed and the matter is edited.
      assert.equal((await own.atCommandLine.call('field_change', { field: stage.id, version: stage.version, choices: 'Estimate\nBooked' })).result, 'changed');
      const version = ((await own.atCommandLine.call('matter_get', { matter: id })).matter as Matter).version;
      assert.equal((await own.atCommandLine.call('matter_edit', { matter: id, version, title: 'Water bill, changed elsewhere' })).result, 'changed');
      page.go(`#/matter/${id}?again=1`);
      await page.until(() => notes().length === 2, 'both notes');
      assert.deepEqual(notes(), ['This matter changed while you were typing. What you typed is kept.', 'This field changed since you chose. What you chose is kept: check it, then save.']);
      // Save is refused, and the conflict it found is said beside the matter's change.
      await panel.querySelector('.field-edit')!.fire('submit');
      await page.until(() => notes().includes(CONFLICT_NOTE) && panel.querySelector('.field-edit button[type="submit"]')?.textContent === 'Save', 'the conflict said beside the matter\'s change');
      assert.deepEqual((await own.atCommandLine.call('matter_get', { matter: id })).values, {}, 'nothing saved');
      // Saved from the control that says so, it is saved.
      await panel.querySelector('.field-edit')!.fire('submit');
      await page.until(() => panel.querySelectorAll('.field-value').some((value) => value.textContent === 'Estimate'), 'the choice saved once confirmed');
      await page.idle();
    });
  } finally {
    await own.close();
  }
});
