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
import type { Matter } from '../../../contracts/matter.ts';
import { startBriefInstall } from '../../brief/test/helpers/brief-install.ts';
import type { BriefInstall } from '../../brief/test/helpers/brief-install.ts';
import { openPage } from './helpers/stand-in-page.ts';
import type { PageNode, StandInPage } from './helpers/stand-in-page.ts';

const publicFolder = path.join(import.meta.dirname, '..', 'public');
const script = pathToFileURL(path.join(publicFolder, 'app.js'));
let it: BriefInstall;
let html: string;
let limit: number;

before(async () => {
  it = await startBriefInstall();
  html = await readFile(path.join(publicFolder, 'index.html'), 'utf8');
  limit = ((await import(script.href)) as { GRID_START_LIMIT: number }).GRID_START_LIMIT;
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
type Behaviour = { mount(): unknown; render(paint: () => void): unknown; late?: boolean };
type Row = { nodes: { matter: PageNode[]; done: PageNode[] } };

function stubGrid(behaviour: Behaviour) {
  const made = { created: 0, destroyed: 0, rendered: 0, drawn: [] as string[][] };
  const component = {
    create(document: PageNode & { createElement(tag: string): PageNode }) {
      made.created += 1;
      return {
        mount() {
          for (const host of document.querySelectorAll('[data-grid-host]')) {
            const table = document.createElement('div');
            table.setAttribute('class', 'stub-table');
            host.append(table);
          }
          const control = document.createElement('button');
          control.setAttribute('class', 'dg-mini');
          control.textContent = 'Columns';
          document.querySelector('[data-grid-toolbar]')!.append(control);
          return behaviour.mount();
        },
        render(rows: Record<string, Row[]>) {
          made.rendered += 1;
          made.drawn.push(Object.values(rows).flatMap((list) => list.map((row) => row.nodes.matter[0]!.querySelector('.row-title')!.textContent)));
          const paint = (): void => {
            for (const [kind, list] of Object.entries(rows)) {
              document.querySelector(`[data-grid-host="${kind}"] .stub-table`)?.replaceChildren(
                ...list.map((row) => {
                  const line = document.createElement('div');
                  line.setAttribute('class', 'stub-row');
                  line.append(...row.nodes.matter, ...row.nodes.done);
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

// Opens the page at `hash` on a wide screen (1000 px and wider) or a phone,
// with the stand-in grid or with none, runs `body`, and closes the page.
// A test that signs out gives an install of its own, as `on`, so the others
// keep their session.
async function withPage(hash: string, options: { wide: boolean; grid?: ReturnType<typeof stubGrid>; on?: BriefInstall }, body: (page: StandInPage) => Promise<void>): Promise<void> {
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
    media: (query) => (query === '(min-width: 1000px)' ? options.wide : query === '(max-width: 600px)' ? !options.wide : false),
    window: options.grid === undefined ? {} : { DilliGrid: options.grid.component },
  });
  try {
    await body(page);
    assert.deepEqual(page.failures, [], 'nothing the script did failed');
  } finally {
    await page.close();
  }
}

// Waits until `check` holds, asking the install again every few milliseconds.
async function eventually(check: () => Promise<boolean>, what: string): Promise<void> {
  const started = Date.now();
  while (!(await check())) {
    if (Date.now() - started > 60_000) {
      throw new Error(`Waited 60 seconds for ${what}.`);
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
      await undo.fire('click');
      await eventually(async () => (await matterNow(id)).state === was.state, 'the matter put back');
      const now = await matterNow(id);
      assert.deepEqual([now.state, now.snoozed_until], [was.state, was.snoozed_until]);
      await page.idle();
    });
    await it.atCommandLine.call('matter_set_state', { matter: id, to: 'open' });
  });
}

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

test('signing out while one grid draw is under way and another is queued leaves no grid and no row: the queued draw never mounts or draws', async () => {
  const own = await startBriefInstall();
  try {
    const first = gate();
    const grid = heldGrid({ now: first });
    await withPage('#/', { wide: true, grid, on: own }, async (page) => {
      await page.until(() => stubTitles(page).length > 0, 'the first rows');
      const filter = q(page, '[data-filter]');
      filter.value = 'Pellworth';
      await filter.fire('input');
      await page.until(() => grid.made.rendered === 2, 'a draw under way');
      filter.value = 'Water';
      await filter.fire('input');
      const form = q(page, 'form[data-operation="sign_out"]');
      await form.fire('submit');
      await page.until(() => form.querySelector('output')!.textContent.includes('signed_out'), 'the sign-out answered');
      first.open();
      await page.idle();
      gridGone(page);
      assert.equal(page.document.querySelectorAll('.stub-row').length, 0, 'no row of the grid');
      assert.deepEqual([grid.made.created, grid.made.rendered, grid.made.destroyed], [1, 2, 1], 'the queued draw made no grid and drew nothing');
    });
  } finally {
    await own.close();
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
      const agent = q(page, 'form[data-operation="agent_create"]');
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
      assert.equal(page.document.textContent.includes('"token"'), false, 'no token anywhere on the page');
      assert.equal(q(page, '[data-notice]').hidden, true, 'no notice for Done');
      assert.equal(q(page, '[data-notice-text]').textContent, '');
      assert.equal(page.document.querySelectorAll('.fallback-row').length, 0);
    });
  } finally {
    await own.close();
  }
});

// This test signs the person out, so it is the last.
test('signing out takes everything of the session off the screen: the counts, the grid and its rows, the details, the filter; an answer still on its way is let go; and the Brief shows nothing while it asks again', async () => {
  const grid = stubGrid(WORKS);
  const [first, second] = [it.brief.matters.lumber!, it.brief.matters.deposit!];
  await withPage('#/', { wide: true, grid }, async (page) => {
    const panel = q(page, '[data-panel-matter]');
    await page.until(() => page.document.querySelectorAll('.stub-row').length > 0, 'the rows drawn in the grid');
    // A new agent is made in Settings: its answer shows its token.
    const agent = q(page, 'form[data-operation="agent_create"]');
    agent.querySelector('input[name="name"]')!.value = 'shown-agent';
    await agent.fire('submit');
    await page.until(() => agent.querySelector('output')!.textContent.includes('created'), "the new agent's answer");
    const token = (JSON.parse(agent.querySelector('output pre')!.textContent) as { token: string }).token;
    assert.ok(token.length > 10 && page.document.textContent.includes(token), 'the token is on the screen');
    page.go(`#/matter/${first}`);
    await page.until(() => panel.getAttribute('data-shows') === first, 'the matter beside the grid');
    assert.notEqual(q(page, '[data-nav-count="brief"]').textContent, '');
    assert.notEqual(q(page, '[data-nav-count="waiting"]').textContent, '');
    const filter = q(page, '[data-filter]');
    filter.value = 'Pellworth';
    await filter.fire('input');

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
      assert.equal(q(page, '[data-freshness]').children.length, 0, `${when}: no freshness line`);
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
    await page.until(() => !q(page, '[data-view="settings"]').hidden, 'the settings view, to sign in');
    await page.idle();
    nothingShown('once sent to sign in');
  });
});
