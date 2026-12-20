// The frame of the screen: from 1000 px the page never scrolls and each
// region scrolls alone, a control is one height with a mouse, and the shell's
// own sizes stand beside the Primer block. What is tested here is the page's
// markup, the stylesheet's rules and the one function that says what goes
// back to its top. What the page then does in a browser is looked at by a
// person, and reported with the change.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { before, test } from 'node:test';
import { cssPx, cssRules } from './helpers/css-rules.ts';

type Route = { path: string; params: URLSearchParams };

type FrameScript = {
  viewsFor(path: string, beside: boolean): Record<string, boolean>;
  scrollResets(before: Route, now: Route, wide: boolean, beside?: boolean): 'all' | string[];
  scrollOwnerFor(views: Record<string, boolean>, reading: boolean): string;
};

const publicFolder = path.join(import.meta.dirname, '..', 'public');
const FRAME = '(min-width: 1000px)';
const MAIL_SPLIT = '(min-width: 1024px)';
const MATTER_BESIDE = '(min-width: 1152px)';
const MOUSE = '(min-width: 601px) and (pointer: fine)';
const MAIL_MOUSE = '(min-width: 601px) and (hover: hover) and (pointer: fine)';

test('the Mail picker sits above docked and positioned editors at every non-phone width and below later send notices', () => {
  const selector = '.mail:has([data-mail-write-dock] .mail-write-editor, .mail-write-editor[data-mail-write-positioned]) .mail-places-box';
  const overrides = rules.filter((rule) => rule.selectors.includes(selector) && rule.declarations.has('z-index'));
  assert.deepEqual(overrides.map((rule) => rule.media), ['(width > 600px)']);
  const layer = Number(overrides[0].declarations.get('z-index'));
  assert.ok(layer > Number(declared('', '.mail-write-dock', 'z-index')));
  assert.ok(layer > Number(declared('(min-width: 601px)', '.mail-write-editor[data-mail-write-positioned]', 'z-index')));
  const front = rules.find((rule) => rule.selectors.includes('.mail-write-editor[data-mail-write-stack="front"]'));
  assert.ok(layer > Number(front?.declarations.get('z-index')));
  assert.equal(layer, Number(declared('', '.mail-send-notices', 'z-index')));
  assert.ok(html.indexOf('class="mail-send-notices"') > html.indexOf('data-mail-places-box'));
});
const SMALL = 'var(--control-small-size)';
const COLUMNS_PANEL = ':root[data-dilli-grid="on"] [data-grid-toolbar] [data-grid-columns] .dg-menu-panel';

let script: FrameScript;
let html: string;
let css: string;
let rules: ReturnType<typeof cssRules>;

before(async () => {
  script = (await import(pathToFileURL(path.join(publicFolder, 'app.js')).href)) as FrameScript;
  html = (await readFile(path.join(publicFolder, 'index.html'), 'utf8')).replaceAll('\r\n', '\n');
  css = (await readFile(path.join(publicFolder, 'app.css'), 'utf8')).replaceAll('\r\n', '\n');
  rules = cssRules(css);
});

// What a rule in `media` declares for `selector`, for one property.
function declared(media: string, selector: string, property: string): string | undefined {
  return rules
    .filter((rule) => rule.media === media && rule.selectors.includes(selector))
    .map((rule) => rule.declarations.get(property)?.replace(/\s+/g, ' '))
    .findLast((value) => value !== undefined);
}

// The markup of one view: from its opening tag to the next view's, or to the
// end of the views.
function viewMarkup(name: string): string {
  const start = html.indexOf(`<section data-view="${name}"`);
  assert.ok(start >= 0, `the page has the ${name} view`);
  const next = html.indexOf('<section data-view="', start + 1);
  return html.slice(start, next < 0 ? html.indexOf('</main>') : next);
}

const ownersOf = (markup: string): string[] => Array.from(markup.matchAll(/\sdata-scroll="([^"]+)"/g), ([, owner]) => owner!);

const route = (hash: string): Route => {
  const [at, query = ''] = hash.replace(/^#/, '').split('?');
  return { path: at || '/', params: new URLSearchParams(query) };
};

test('from 1000 px the page never scrolls: it is as tall as the room above the status bar and clipped, and so is the room the views share', () => {
  assert.equal(declared(FRAME, 'html', 'overflow'), 'hidden');
  for (const selector of ['body', 'body:has(> .status-bar:not([hidden]))', 'main']) {
    // Clipped, not hidden: what is hidden can still be scrolled by a script
    // or by focus, and the header strip would slide away with it.
    assert.equal(declared(FRAME, selector, 'overflow'), 'clip', `${selector} cannot be scrolled`);
  }
  for (const selector of ['body', 'body:has(> .status-bar:not([hidden]))']) {
    assert.equal(declared(FRAME, selector, 'height'), 'var(--page-room)', `${selector} is as tall as the room above the status bar`);
    assert.equal(declared(FRAME, selector, 'grid-template-rows'), 'minmax(0, 1fr)');
  }
  assert.equal(declared(FRAME, 'main', 'padding'), '0');
  // A view fills that room as a column: its header strip, which keeps its
  // height, then what scrolls.
  for (const selector of ['main > section', 'main > section:not(.brief):not(.mail)']) {
    assert.deepEqual(['display', 'flex-direction', 'min-height', 'max-width'].map((property) => declared(FRAME, selector, property)), ['flex', 'column', '0', 'none'], selector);
  }
  assert.equal(declared(FRAME, '.view-head', 'flex'), 'none');
  assert.equal(declared(FRAME, '.brief', 'grid-template-rows'), 'minmax(0, 1fr)');
  assert.equal(declared(FRAME, '.mail-layout', 'grid-template-rows'), 'minmax(0, 1fr)');
});

test('one thing owns the scroll in each region of each view, and the page names it: no other rule of the frame makes anything scroll', () => {
  assert.deepEqual(['flex', 'min-height', 'overflow-y'].map((property) => declared(FRAME, '[data-scroll]', property)), ['1 1 auto', '0', 'auto']);
  // Nothing else scrolls up and down in the frame, and no region is pinned
  // with a height of its own, as the matter beside the grid and Mail's
  // conversation were. What opens over the frame is not a region of it: a
  // sheet and a dialog are kept to the frame's room by a height of their own.
  const over = ['.sheet', '.sheet-form', 'dialog:modal', COLUMNS_PANEL];
  for (const rule of rules.filter((one) => one.media.includes(FRAME))) {
    const scrolls = ['overflow', 'overflow-y'].some((property) => /auto|scroll/.test(rule.declarations.get(property) ?? ''));
    assert.ok(!scrolls || rule.selectors.every((selector) => selector === '[data-scroll]'), `${rule.selectors.join(', ')} scrolls by itself in the frame`);
    const pinned = (rule.declarations.has('max-height') && !rule.selectors.every((selector) => over.includes(selector))) || rule.declarations.get('position') === 'sticky';
    assert.ok(!pinned || rule.selectors.every((selector) => selector.startsWith('.settings-parts') || selector.startsWith('.walk-nav')), `${rule.selectors.join(', ')} is pinned in the frame`);
  }
  // The navigation's list of views is the sidebar's owner.
  assert.match(html, /<nav class="nav" data-scroll="nav" aria-label="Views">/);
  // The Brief: its rows, and a matter's details beside them, under a header of its own.
  const brief = viewMarkup('brief');
  assert.deepEqual(ownersOf(brief), ['rows', 'panel']);
  assert.match(brief, /<div class="brief-rows" data-scroll="rows" tabindex="-1">/);
  assert.match(brief, /<aside class="panel" data-panel[^>]*>\s*<div class="panel-head">[\s\S]*?<\/div>\s*<div class="panel-body" data-scroll="panel" tabindex="-1">/);
  // Mail's picker scrolls over the frame; only the list and reader own panes.
  const mail = viewMarkup('mail');
  assert.deepEqual(ownersOf(mail), ['list', 'reading']);
  assert.match(mail.slice(0, mail.indexOf('</header>')), /<nav id="mail-places"[^>]* hidden>/);
  assert.equal(declared('', '.mail-places-box', 'position'), 'fixed');
  assert.equal(declared('', '.mail-places-box', 'overflow-y'), 'auto');
  // Texts: the list and the conversation, each a pane.
  assert.deepEqual(ownersOf(viewMarkup('texts')), ['list', 'reading']);
  // Every other view the frame shows: one owner, which follows the header strip.
  for (const name of ['matter', 'search', 'held', 'accounts', 'settings', 'start']) {
    const markup = viewMarkup(name);
    assert.deepEqual(ownersOf(markup), ['page'], `${name} has one owner`);
    assert.ok(markup.indexOf('data-scroll="page"') > markup.indexOf('</header>'), `${name}: the owner comes after the header strip`);
  }
  // A matter has its own page wherever its panel and the Brief cannot fit.
  assert.equal(script.viewsFor('/matter/m1', true).matter, false);
  assert.equal(script.viewsFor('/matter/m1', false).matter, true);
  // A view of rows and prose keeps its column, from the header strip's own edge.
  assert.equal(
    declared(FRAME, '[data-scroll="page"]', 'padding'),
    'var(--base-size-8) max(var(--base-size-16), calc(100% - var(--breakpoint-medium) - var(--base-size-16))) var(--base-size-32) var(--base-size-16)',
  );
});

test("Mail's conversation takes exactly the room left, so one scroll of it reaches Reply: the pane has no height or place of its own", () => {
  const reading = rules.filter((rule) => rule.media === FRAME && rule.selectors.includes('.mail-reading'));
  assert.equal(reading.length, 1);
  assert.deepEqual([...reading[0]!.declarations.keys()], ['padding']);
  assert.equal(declared(MAIL_SPLIT, '.mail-reading', 'border-left'), 'var(--borderWidth-thin) solid var(--borderColor-default)');
  const split = '.mail-layout:has(> .mail-reading:not([hidden]))';
  assert.equal(declared(MAIL_SPLIT, split, 'grid-template-columns'), 'minmax(var(--mail-pane-least), 1fr) minmax(var(--mail-pane-least), 1.2fr)');
  assert.equal(cssPx(rules, [], 'var(--mail-pane-least)', { width: 1024, height: 700 }), 320);
  assert.equal(declared('(width < 1024px)', `${split} > .mail-list`, 'display'), 'none');
  assert.match(viewMarkup('mail'), /<article class="mail-reading" data-mail-reading data-scroll="reading"[^>]*>[\s\S]*data-mail-thread[\s\S]*data-mail-write-actions/);
});

test('what goes back to its top when the address changes: nothing within the Brief, the details of another matter, a conversation that opens, and everything on a change of view', () => {
  const resets = (from: string, to: string, wide: boolean): 'all' | string[] => script.scrollResets(route(from), route(to), wide);
  // Opening a matter beside the grid, another one, or closing it, keeps the rows where they were.
  assert.deepEqual(resets('#/', '#/matter/m1', true), ['panel']);
  assert.deepEqual(resets('#/matter/m1', '#/matter/m2', true), ['panel']);
  assert.deepEqual(resets('#/matter/m1', '#/', true), ['panel']);
  assert.deepEqual(resets('#/?show=waiting', '#/matter/m1?show=waiting', true), ['panel']);
  // The Brief and Waiting are other rows.
  assert.equal(resets('#/', '#/?show=waiting', true), 'all');
  assert.equal(resets('#/', '#/?show=waiting', false), 'all');
  // Mail on a wide screen: list and reader reset independently as their routes change.
  assert.deepEqual(resets('#/mail?account=a&place=primary', '#/mail/thread/t1?account=a&place=primary', true), ['reading']);
  assert.deepEqual(resets('#/mail/thread/t1?account=a&place=primary', '#/mail/thread/t2?account=a&place=primary', true), ['reading']);
  assert.deepEqual(resets('#/mail?account=a&place=primary', '#/mail?account=a&place=sent', true), ['list']);
  assert.deepEqual(resets('#/mail?account=a&place=primary', '#/mail?account=b&place=primary', true), ['list']);
  assert.deepEqual(resets('#/mail?account=a&place=primary', '#/mail?account=a&search=fence', true), ['list']);
  assert.deepEqual(resets('#/mail/thread/t1?account=a&place=primary', '#/mail?account=a&place=sent', true), ['list', 'reading']);
  // Narrower, Mail keeps the page where it was, as it did.
  assert.deepEqual(resets('#/mail?account=a&place=primary', '#/mail/thread/t1?account=a&place=primary', false), []);
  // A change of view starts at the top, on any screen.
  for (const wide of [true, false]) {
    assert.equal(resets('#/', '#/settings', wide), 'all');
    assert.equal(resets('#/mail', '#/', wide), 'all');
    assert.equal(resets('#/search?words=fence', '#/search?words=deck', wide), 'all');
    assert.equal(resets('#/start/mailbox', '#/start/agent', wide), 'all');
  }
  assert.equal(resets('#/', '#/matter/m1', false), 'all', 'narrower, a matter has a page of its own');
  assert.equal(script.scrollResets(route('#/'), route('#/matter/m1'), true, false), 'all', 'the fixed frame can show a matter page too');
});

test('with a mouse on a screen wider than 600 px the shared single-line controls are 28 px and keep 44 px for touch', () => {
  assert.equal(declared('', ':root', '--control-small-size'), '1.75rem');
  assert.equal(declared('', ':root', '--base-size-44'), '2.75rem');
  // Each control: 44 px on every screen, and Primer's small control only in a
  // block for a fine pointer on a screen wider than a phone's.
  const controls: [selector: string, media: string][] = [
    ['.button', MOUSE],
    ['.nav-link', MOUSE],
    ['.back', MOUSE],
    ['.filter input', MOUSE],
    ['.search input', MOUSE],
    ['.field-edit input', MOUSE],
    ['.field-edit select', MOUSE],
    ['.sheet-item', MOUSE],
    ['.sheet-pick input', MOUSE],
    ['.sheet-field input', MOUSE],
    ['.sheet-field select', MOUSE],
    ['.sheet-row input', MOUSE],
    ['.notice-action', MOUSE],
    ['.part-link', MOUSE],
    ['.walk-nav a', MOUSE],
    ['.cell .button', MOUSE],
    ['[data-grid-toolbar] .dg-toolbar select', MOUSE],
    ['[data-grid-toolbar] .dg-mini', MOUSE],
    ['[data-grid-toolbar] .tracker-clear', MOUSE],
    ['[data-grid-toolbar] .dg-menu > summary', MOUSE],
    ['[data-grid-toolbar] .dg-col-row select', MOUSE],
    ['[data-grid-toolbar] .dg-col-row input[type="number"]', MOUSE],
    ['.dg-col-toggle', MOUSE],
    ['.mail-place', MAIL_MOUSE],
    ['.mail-pick', MAIL_MOUSE],
    ['.mail-actions .button', MAIL_MOUSE],
    ['.mail-box select', MAIL_MOUSE],
    ['.mail-write-field', MAIL_MOUSE],
  ];
  for (const [selector, media] of controls) {
    assert.equal(declared(media, selector, 'min-height'), SMALL, `${selector} is 28 px tall with a mouse`);
  }
  // A thumb's: the rule on every screen. A button in a row of the grid or of
  // Mail's changes is the button above.
  for (const [selector] of controls.filter(([selector]) => !selector.endsWith(' .button'))) {
    const everywhere = rules.filter((rule) => rule.media === '' && rule.selectors.includes(selector)).map((rule) => rule.declarations.get('min-height')).filter((value) => value !== undefined);
    assert.ok(everywhere.length > 0, `${selector} has a height on every screen`);
    for (const value of everywhere) {
      assert.ok(value === 'var(--base-size-44)' || value === 'calc(var(--base-size-44) + var(--base-size-4))', `${selector} is at least 44 px tall to a thumb: ${value}`);
    }
  }
  // A setting's control takes its height from one value, which is the small control with a mouse.
  assert.equal(declared(MOUSE, ':root', '--settings-control-size'), SMALL);
  // No rule sets another height for a control: nothing uses the medium control.
  const medium = rules.filter((rule) => [...rule.declarations.values()].some((value) => value.includes('--control-medium-size')));
  assert.deepEqual(medium.map((rule) => rule.selectors.join(', ')), []);
  // A box of the compose panel is as tall as its row, and no taller for its own padding.
  assert.deepEqual(['height', 'padding-block'].map((property) => declared(MAIL_MOUSE, '.mail-write-field input', property)), [SMALL, '0']);
  // The saved-view tab is 32 px and a status item is 24 px with a mouse.
  // Multiline editors have their own heights.
  assert.equal(declared(MOUSE, '.view-strip .dg-tab', 'min-height'), 'var(--shell-tab-size)');
  assert.equal(declared('', '.view-strip .dg-tab', 'min-height'), 'var(--base-size-44)');
  assert.equal(declared(MOUSE, '.status-item', 'min-height'), 'var(--base-size-24)');
  assert.equal(declared('', '.status-item', 'min-height'), 'var(--base-size-44)');
  const columnBox = ':root[data-dilli-grid="on"] [data-grid-toolbar] .dg-menu-panel input[type="checkbox"]';
  assert.equal(declared(MOUSE, columnBox, 'height'), 'var(--base-size-16)');
  assert.equal(declared('', columnBox, 'height'), 'var(--base-size-44)');
  const coarse = '(min-width: 601px) and (pointer: coarse)';
  assert.equal(declared('', '.mail-row', '--mail-row-control'), SMALL);
  assert.equal(declared(coarse, '.mail-row', '--mail-row-control'), 'var(--base-size-44)');
  assert.equal(declared(coarse, '.mail-row-quick', 'grid-row'), '2');
  assert.equal(declared(`${coarse} @container mail-list (max-width: 400px)`, '.mail-summary', 'grid-area'), '2 / 1');
  for (const selector of ['.mail-row-button', '.mail-brief-mark a']) {
    assert.equal(declared('', selector, 'height'), 'var(--mail-row-control)');
  }
  const mouse = { width: 1440, height: 900 };
  assert.deepEqual(
    ['var(--control-small-size)', 'var(--shell-tab-size)', 'var(--base-size-24)', 'var(--base-size-44)'].map((value) => cssPx(rules, [MOUSE], value, mouse)),
    [28, 32, 24, 44],
  );
});

test("the shell's own sizes are named beside the Primer block, which is left as it was copied, and the shell's words use them while the working areas keep theirs", () => {
  const primer = css.slice(css.indexOf(':root {'), css.indexOf('@media (prefers-color-scheme: dark)'));
  assert.equal(primer.includes('--shell-'), false, 'the Primer block holds no size of the shell');
  const shell = rules.find((rule) => rule.media === '' && rule.selectors.includes(':root') && rule.declarations.has('--shell-text-size'))!.declarations;
  assert.deepEqual(
    ['--shell-text-size', '--shell-text-size-small', '--shell-strip-size', '--shell-tab-size'].map((name) => shell.get(name)),
    ['0.8125rem', '0.6875rem', '2.25rem', '2rem'],
    '13 px, 11 px, 36 px and 32 px',
  );
  // Navigation, tabs, the way back, the parts of Settings, the walk's steps,
  // a setting's title, the words of a dialog, the filter's label and Mail's places.
  for (const selector of ['.home', '.nav-link', '.back', '.view-strip .dg-tab', '.part-link', '.walk-nav a', '.settings-title', '.agent-name', '.agent-dialog', '.filter', '.mail-place', '.mail-box']) {
    assert.equal(declared('', selector, 'font-size'), 'var(--shell-text-size)', `${selector} is 13 px`);
  }
  // A phone's navigation keeps its small names under their icons.
  assert.equal(declared('(max-width: 600px)', '.nav-link', 'font-size'), 'var(--base-text-size-xs)');
  // With a mouse: a menu and its heading, a sheet's words, and what is typed into a control of the shell.
  const menu = `${MOUSE} @supports (anchor-name: --more)`;
  assert.equal(declared(menu, '#more', 'font-size'), 'var(--shell-text-size)');
  assert.equal(declared(menu, '#more .sheet-title', 'font-size'), 'var(--shell-text-size-small)');
  for (const selector of ['.sheet-form', '.status-detail', '.search input', '.filter input', '.settings-control input', '.settings-control select', '[data-grid-toolbar] .dg-toolbar select']) {
    assert.equal(declared(MOUSE, selector, 'font-size'), 'var(--shell-text-size)', `${selector} is 13 px with a mouse`);
  }
  // A button of the shell is the same 13 px with a mouse, the grid's own
  // Columns and Reset layout among them, and so is the help in a dialog.
  for (const selector of ['.button', '[data-grid-toolbar] .dg-mini', '[data-grid-toolbar] .tracker-clear', '[data-grid-toolbar] .dg-menu > summary']) {
    assert.equal(declared(MOUSE, selector, 'font-size'), 'var(--shell-text-size)', `${selector} is 13 px with a mouse`);
  }
  assert.equal(declared('', '.agent-dialog .settings-description', 'font-size'), 'var(--shell-text-size)');
  // A button in a row of the grid keeps the row's own small size.
  assert.equal(declared(MOUSE, '.cell .button', 'font-size'), 'var(--base-text-size-xs)');
  // The small sizes the shell keeps: the status bar, a description, a sidebar's heading and a count.
  for (const selector of ['.status-bar', '.settings-description', '.count', '.mail-place-head', '.filter-count']) {
    assert.equal(declared('', selector, 'font-size'), 'var(--base-text-size-xs)', `${selector} is 12 px`);
  }
  assert.equal(declared(FRAME, '.nav-head', 'font-size'), 'var(--base-text-size-xs)');
  // A group's heading in Settings and the name of a screen keep theirs.
  assert.equal(declared('', '.settings-group-title', 'font-size'), 'var(--base-text-size-sm)');
  assert.equal(declared('', 'h1', 'font-size'), 'var(--base-text-size-md)');
  // The working areas keep the size of the working text: the page's own, a
  // cell of the grid, a mail row, the words of a mail and a matter's field.
  for (const selector of ['body', '.cell', '.mail-row', '.mail-text']) {
    assert.equal(declared('', selector, 'font-size'), 'var(--base-text-size-sm)', `${selector} keeps 14 px`);
  }
  assert.equal(declared(MOUSE, '.field-edit input', 'font-size'), undefined, 'a field edited in place keeps the size of its words');
});

test("the header strip of a view is 36 px with a mouse, and the sidebar's brand row and the header of the matter beside the grid are as tall, so their rules meet", () => {
  assert.equal(declared('', ':root', '--view-head-size'), 'calc(var(--base-size-44) + var(--base-size-4))');
  assert.equal(declared(MOUSE, ':root', '--view-head-size'), 'var(--shell-strip-size)');
  assert.equal(declared('', '.view-head', 'min-height'), 'var(--view-head-size)');
  assert.equal(declared(MOUSE, '.view-head', 'padding-block'), '0');
  for (const selector of ['.home', '.panel-head']) {
    assert.equal(declared(FRAME, selector, 'min-height'), 'var(--view-head-size)', selector);
    assert.equal(declared(FRAME, selector, 'border-bottom'), 'var(--borderWidth-thin) solid var(--borderColor-default)', selector);
  }
});

test("the Brief's tools are one row, with Save view and Add field at its end, and the line that says no matter matches is where the rows were", () => {
  const brief = viewMarkup('brief');
  // In the page's order: the tabs, the filter and the grid's own controls, then Save view and Add field, and only then the rows' region, which begins with the line.
  const order = ['data-views-bar', 'data-brief-tools', 'data-filter ', 'data-grid-toolbar', 'data-filter-count', 'data-brief-actions', 'data-views-open', 'data-fields-open', 'data-scroll="rows"', 'data-brief-state', 'data-kinds'].map((mark) => brief.indexOf(mark));
  assert.ok(order.every((at) => at >= 0), 'each is in the Brief');
  assert.deepEqual(order, [...order].sort((a, b) => a - b), 'in that order');
  assert.match(brief, /<div class="brief-rows" data-scroll="rows" tabindex="-1">\s*<p class="state-line" data-brief-state role="status" hidden><\/p>/);
  // They are buttons like Columns beside them, not links.
  assert.match(brief, /<button type="button" class="button" data-views-open aria-haspopup="dialog" hidden>Save view<\/button>\s*<button type="button" class="button" data-fields-open aria-haspopup="dialog">Add field<\/button>/);
  // Wider than a phone the tabs take a row and the tools the next, with the two buttons at its end. The bars are outside what scrolls, so they stay when the rows gain or lose a scrollbar.
  const wide = '(min-width: 601px)';
  assert.equal(declared(wide, '.brief-bars', 'grid-template-areas'), '"views views" "tools actions"');
  assert.equal(declared('', '.brief-bars', 'grid-template-areas'), '"views actions" "tools tools" "count count"', 'a phone keeps Add field beside the tabs, and the count has the row under the tools');
  assert.deepEqual(['.views-bar', '.brief-tools', '.brief-actions'].map((selector) => declared('', selector, 'grid-area')), ['views', 'tools', 'actions']);
  assert.equal(declared(FRAME, '.brief-bars', 'flex'), 'none');
  // One line: the grid's controls sit level with the filter, with no room of the component's under them.
  assert.equal(declared('', '.brief-tools', 'align-items'), 'center');
  assert.equal(declared(wide, ':root[data-dilli-grid="on"] .brief-tools > [data-grid-toolbar]', 'margin'), '0');
});

test('from 1000 px the tools are one row in every state: nothing in the row wraps, the box gives up width first and then Group, the count has a place of its own, and the matter beside the grid narrows in a small window', () => {
  const brief = viewMarkup('brief');
  const wide = '(min-width: 601px)';
  // One line that does not wrap. The label, the box and the grid's own
  // controls are laid out as its items, whatever boxes the page and the
  // component put around them.
  assert.deepEqual(['flex-wrap', 'min-width'].map((property) => declared(FRAME, '.brief-tools', property)), ['nowrap', '0']);
  for (const selector of ['.brief-tools .filter', '.brief-tools .grid-tools', ':root[data-dilli-grid="on"] .brief-tools > [data-grid-toolbar]', '.brief-tools [data-grid-toolbar] .dg-toolbar']) {
    assert.equal(declared(FRAME, selector, 'display'), 'contents', selector);
  }
  // The box gives up width a thousand times as readily as Group, down to its
  // least, 64 px; then Group does, and no rule here lets it be narrower than a
  // thumb's 44 px. Nothing else in the row gives.
  assert.deepEqual(['flex', 'min-width'].map((property) => declared(FRAME, '.brief-tools .filter input', property)), ['0 1000 auto', 'var(--filter-size-least)']);
  assert.deepEqual(['flex', 'min-width'].map((property) => declared(FRAME, '.brief-tools [data-grid-toolbar] .dg-toolbar > select', property)), ['0 1 auto', undefined]);
  assert.equal(declared('', '[data-grid-toolbar] .dg-toolbar select', 'min-width'), 'var(--base-size-44)');
  for (const selector of ['.brief-tools .filter-label', '.brief-tools [data-grid-toolbar] .dg-toolbar > :not(select)']) {
    assert.equal(declared(FRAME, selector, 'flex'), 'none', selector);
  }
  const mouse = { width: 1000, height: 700 };
  assert.equal(cssPx(rules, [MOUSE], 'var(--filter-size-least)', mouse), 64);
  // Narrower than the frame the tools may take two rows: there they wrap.
  assert.equal(declared('', '.brief-tools', 'flex-wrap'), 'wrap');
  assert.equal(declared(wide, '.brief-tools', 'flex-wrap'), undefined);

  // The count has a place of its own, outside the row of tools, so nothing
  // in the row moves when it says something: on a phone only a populated
  // count takes a line under the tools; wider, the tabs keep its room.
  assert.match(brief, /<\/div>\s*<span class="filter-count" data-filter-count role="status"><\/span>\s*<div class="brief-actions" data-brief-actions hidden>/);
  assert.equal(/<div class="brief-tools"[\s\S]*?data-filter-count[\s\S]*?<div class="grid-tools"/.test(brief), false, 'the count is not among the tools');
  assert.equal(declared('', '.brief-bars', 'grid-template-areas'), '"views actions" "tools tools" "count count"');
  assert.deepEqual(['grid-area', 'justify-self', 'min-height', 'white-space'].map((property) => declared('', '.filter-count', property)), ['count', 'start', undefined, undefined]);
  assert.equal(declared(wide, '.brief-bars', 'grid-template-areas'), '"views views" "tools actions"');
  assert.deepEqual(['grid-area', 'align-self', 'justify-self', 'white-space'].map((property) => declared(wide, '.filter-count', property)), ['views', 'center', 'end', 'nowrap']);
  assert.equal(declared(wide, '.views-bar .view-strip', 'padding-right'), 'var(--count-room)');
  assert.equal(cssPx(rules, [MOUSE], 'var(--count-room)', mouse), 128);
  assert.equal(declared('(max-width: 600px)', '.filter-count:empty', 'display'), 'none');
  assert.equal(rules.filter((rule) => rule.selectors.includes('.filter-count:empty')).length, 1);

  // The filter's label is also its hint. The hint shows only where the label
  // has no room beside the box: beside an open matter, narrower than 1360 px.
  assert.match(brief, /<span class="filter-label">Filter these matters<\/span>\s*<input type="search" data-filter [^>]*placeholder="Filter these matters">/);
  assert.equal(declared('', '[data-filter]::placeholder', 'color'), 'transparent');
  const cramped = '(min-width: 1152px) and (max-width: 1359px)';
  assert.equal(declared(cramped, '.brief:has(> .panel:not([hidden])) [data-filter]::placeholder', 'color'), 'var(--fgColor-muted)');
  assert.deepEqual(['position', 'clip-path'].map((property) => declared(cramped, '.brief:has(> .panel:not([hidden])) .filter-label', property)), ['absolute', 'inset(50%)']);

  // Both parts meet their floors at the first width that shows them together.
  const panels = '.brief:has(> .panel:not([hidden]))';
  const columns = declared(MATTER_BESIDE, panels, 'grid-template-columns')!;
  const briefTrack = 'minmax(var(--brief-size-least), 1fr) ';
  assert.equal(columns, briefTrack + 'clamp(var(--panel-size-least), calc(100% - var(--brief-size-least)), var(--panel-size))');
  assert.equal(declared(FRAME, panels, 'grid-template-columns'), undefined);
  const sidebar = cssPx(rules, [MOUSE], 'var(--sidebar-width)', mouse);
  assert.equal(sidebar, 192);
  const panelAt = (width: number): number => cssPx(rules, [MOUSE], columns.slice(briefTrack.length), { width, height: 700 }, width - sidebar);
  assert.deepEqual([1152, 1200, 1216, 1440, 1920].map(panelAt), [320, 368, 384, 384, 384]);
  for (const width of [1152, 1200, 1216, 1440, 1920]) {
    assert.ok(width - sidebar - panelAt(width) >= 640, `at ${width} px the Brief keeps 640 px beside an open matter`);
  }
});

test("what opens over the frame stays between the header strip and the status bar in a window 300 px tall and taller: the Columns menu, the matter's More, a sheet, a dialog, the detail over the status bar and the compose panel", () => {
  const menu = `${MOUSE} @supports (anchor-name: --more)`;
  const anchoredCap = declared(FRAME, COLUMNS_PANEL, 'max-height')!;
  assert.ok(anchoredCap.endsWith(' !important'), 'the live cap wins over the component’s open-time height');
  // Supply the menu top measured by the host at 1100 px with a coarse pointer.
  const liveCap = anchoredCap.replace('var(--frame-columns-top, var(--frame-top))', '166px').replace(' !important', '');
  for (const height of [900, 480]) {
    assert.equal(166 + cssPx(rules, [], liveCap, { width: 1100, height }), height - 45 - 12);
  }
  const short = '(min-width: 1000px) and (max-height: 450px)';
  assert.equal(declared(short, COLUMNS_PANEL, 'position'), 'fixed');
  assert.equal(declared(short, COLUMNS_PANEL, 'left'), 'auto !important', 'a stale anchored offset cannot shift the fixed menu');
  const cap = declared(short, COLUMNS_PANEL, 'max-height')!;
  assert.ok(cap.endsWith(' !important'), 'the host cap wins over the component’s inline height');
  for (const [media, footer] of [[[], 45], [[MOUSE], 25]] as const) {
    const window = { width: 1100, height: 300 };
    const px = (value: string): number => cssPx(rules, [...media], value, window);
    const top = px(declared(short, COLUMNS_PANEL, 'top')!);
    assert.ok(top >= px('var(--frame-top)'));
    assert.equal(top + px(cap.replace(' !important', '')) + 6, window.height - footer);
  }
  for (const height of [300, 450, 900]) {
    const window = { width: 1100, height };
    const px = (value: string | undefined): number => cssPx(rules, [MOUSE], value!, window);
    // The frame's two edges with a mouse: under the header strip's rule, and the top of the status bar.
    const top = px('var(--frame-top)');
    const bottom = px('var(--frame-bottom)');
    assert.deepEqual([top, bottom], [37, 25]);
    const room = height - top - bottom;
    // The status bar is drawn exactly as tall as that foot: its items and its rule.
    assert.equal(px(`calc(${declared(MOUSE, '.status-bar', 'min-height')} + var(--borderWidth-thin))`), bottom);
    // The grid component ends its Columns menu 12 px above a bar its host
    // tells it of. It reads the bar's height as a number of pixels, so the
    // name is registered as a length, and it is the foot's height.
    assert.equal(px(declared('', ':root', '--dg-menu-bottom-inset')), bottom);
    // A sheet stands on the status bar and is no taller than the room.
    for (const selector of ['.sheet', '.sheet-form']) {
      assert.deepEqual([px(declared(FRAME, selector, 'margin-bottom')), px(declared(FRAME, selector, 'max-height'))], [bottom, room], selector);
    }
    // A dialog is centred in the room, and shorter than it.
    assert.deepEqual([px(declared(FRAME, 'dialog:modal', 'top')), px(declared(FRAME, 'dialog:modal', 'bottom'))], [top, bottom]);
    assert.ok(px(declared(FRAME, 'dialog:modal', 'max-height')) < room);
    // The matter's More ends at the status bar and is no taller than the room.
    assert.deepEqual([px(declared(menu, '#more', 'bottom')), px(declared(menu, '#more', 'max-height'))], [bottom, room]);
    // The detail over the status bar, with the room it leaves under itself.
    assert.ok(px(declared('', '.status-detail', 'max-height')) + px(declared(MOUSE, '.status-detail', 'margin-bottom')) <= height - top);
    // The compose panel, docked: its foot on the status bar, its head under the header strip.
    const dock = rules.find((rule) => rule.media === '' && rule.selectors.includes('.mail-write-dock'))!.declarations;
    assert.equal(dock.get('inset'), 'auto var(--base-size-16) var(--frame-bottom) auto');
    const tall = px(dock.get('height'));
    assert.ok(tall <= room && height - bottom - tall >= top, `at ${height} px the compose panel is ${tall} px tall in a room of ${room}`);
  }
  assert.deepEqual(['syntax', 'inherits'].map((property) => declared('', '@property --dg-menu-bottom-inset', property)), ['"<length>"', 'true']);
  // More opens under its button. Where it does not fit there it opens above
  // it, and where it fits neither way it stands at the foot of the room.
  assert.deepEqual(['top', 'align-self', 'height', 'position-try-fallbacks'].map((property) => declared(menu, '#more', property)), ['anchor(bottom)', 'start', 'auto', '--more-above, --more-at-foot']);
  assert.deepEqual(['top', 'bottom'].map((property) => declared(menu, '@position-try --more-above', property)), ['var(--frame-top)', 'anchor(top)']);
  assert.deepEqual(['top', 'bottom', 'align-self'].map((property) => declared(menu, '@position-try --more-at-foot', property)), ['var(--frame-top)', 'var(--frame-bottom)', 'end']);
});

test('the short More sheet keeps its guidance above the scrolling actions', () => {
  const cap = declared('', '#more', 'max-height')!;
  const top = declared('', '#more', '--more-top')!;
  assert.equal(declared('', '#more', 'inset'), 'var(--more-top) 0 var(--frame-bottom)');
  assert.equal(declared('', '#more', 'margin'), 'auto auto 0');
  assert.equal(declared('', '#more:popover-open', 'display'), 'flex');
  assert.equal(declared('', '#more:popover-open', 'flex-direction'), 'column');
  assert.equal(declared('', '#more > .sheet-title', 'flex'), 'none');
  assert.deepEqual(['min-height', 'overflow-y', 'overscroll-behavior-y', 'scroll-padding-block'].map(
    (property) => declared('', '.more-actions', property)), ['0', 'auto', 'contain', 'var(--base-size-4)']);
  assert.equal(declared('', '[data-more-replay]', 'white-space'), 'normal');
  assert.equal(declared('', '[data-more-replay]', 'text-overflow'), 'clip');
  assert.match(html, /data-more-replay role="status" hidden><\/p>\s*<div class="more-actions">/);
  const room = declared('', ':root', '--page-room')!;
  for (const height of [300, 400, 850]) {
    const phone = { width: 390, height };
    for (const [safeTop, safeBottom] of [[0, 0], [60, 34]] as const) {
      const measured = top.replace('var(--notice-header-height, 0px)', '53px').replace('env(safe-area-inset-top)', `${safeTop}px`);
      const available = room.replace('env(safe-area-inset-bottom)', `${safeBottom}px`);
      assert.equal(cssPx(rules, [], cap.replace('var(--more-top)', measured).replace('var(--page-room)', available), phone),
        height - Math.max(53, safeTop) - 45 - safeBottom);
    }
  }
});

test('the short notice stack has one scrollport between the visible header and footer', () => {
  const stack = '.notice-stack';
  const cap = declared('', stack, 'max-height')!;
  const inset = declared('', 'body:has(> .status-bar:not([hidden])) > .notice-stack', '--notice-bottom')!;
  assert.ok(html.includes('class="notice-stack" role="region" aria-label="Matter change notices"'), 'the scrollport has a region name');
  assert.equal(declared('', stack, 'bottom'), 'var(--notice-bottom)');
  assert.equal(declared('', stack, 'overflow-y'), 'auto');
  assert.equal(declared('', stack, 'overscroll-behavior-y'), 'contain');
  assert.equal(declared('(max-width: 999px)', stack, '--notice-top'), 'var(--notice-header-height, var(--frame-top))');
  assert.deepEqual(['max-height', 'overflow'].map((property) => declared('(max-height: 450px)', '.matter-recovery', property)), ['none', 'visible']);
  assert.equal(declared('', '.matter-recovery', 'max-height'), '40vh', 'tall frames still have independent notice panels');
  const phone = cap.replace('var(--notice-top)', '53px').replace('var(--notice-bottom)', inset);
  const desktop = cap.replace('var(--notice-top)', 'var(--frame-top)').replace('var(--notice-bottom)', inset);
  assert.equal(cssPx(rules, [], phone, { width: 390, height: 300 }), 186);
  assert.equal(cssPx(rules, [MOUSE], desktop, { width: 1440, height: 300 }), 222);
});

test('phone matter recovery reserves a visible strip for keyboard focus', () => {
  const narrow = '(max-width: 999px)';
  const stack = 'body:has(> .notice-stack > .matter-recovery:not([hidden])):has([data-view="matter"]:not([hidden])) > .notice-stack';
  const top = declared(narrow, stack, '--notice-top')!;
  assert.equal(declared(narrow, stack, 'scroll-padding-block'), 'var(--base-size-4)');
  const cap = declared('', '.notice-stack', 'max-height')!
    .replace('var(--notice-top)', top.replace('var(--notice-header-height, var(--frame-top))', '53px'))
    .replace('var(--notice-bottom)', declared('', 'body:has(> .status-bar:not([hidden])) > .notice-stack', '--notice-bottom')!);
  for (const height of [300, 400]) {
    assert.equal(cssPx(rules, [], cap, { width: 390, height }), height - 53 - 56 - 45 - 16);
  }
});

test('a short phone keeps room for an open editor and both actions through confirmation', () => {
  const short = '(max-width: 999px) and (max-height: 450px)';
  const phone = { width: 390, height: 300 };
  const editor = '[data-view="matter"]:not([hidden]) .field-edit';
  const notices = 'body:has(> .notice-stack > .notice:not([hidden]))';
  const confirming = `body:has(> .notice-stack > [data-notice]:not([hidden])):has(${editor})`;
  const reserve = declared(short, `${notices}:has(${editor})`, '--detail-notice-room');
  const bottomInset = declared(short, confirming, '--detail-notice-inset');
  const stackTop = declared(short, `${confirming} > .notice-stack`, '--notice-top');
  const editorCap = declared(short, `${notices} ${editor} textarea`, 'max-height');
  assert.ok(reserve && bottomInset && stackTop && editorCap, 'confirmation keeps the open-editor layout even when focus is on Retry or Undo');
  const header = 'var(--notice-header-height, var(--frame-top))';
  assert.equal(cssPx(rules, [], stackTop.replace(header, '53px').replace('var(--detail-notice-room)', reserve), phone), 165);
  for (const [noticeHeight, textareaHeight] of [[74, 52], [53, 73]]) {
    const inset: string = bottomInset.replace('var(--notice-stack-height, 0px)', `${noticeHeight}px`);
    assert.equal(cssPx(rules, [], editorCap.replace(header, '53px').replace('var(--detail-notice-inset)', inset), phone), textareaHeight);
  }
});

test('a fitted Notes warning leaves room for the textarea and both actions', () => {
  const phone = '(max-width: 999px)';
  const editor = '[data-view="matter"]:not([hidden]) .field-edit';
  const compact = `${editor}[data-notes-fit]`;
  const warning = `${compact} > .field-messages`;
  const room = declared(phone, compact, '--editor-room');
  const textarea = declared(phone, compact, '--editor-height');
  const messageMin = declared(phone, compact, '--editor-message-min');
  const warningLimit = declared(phone, warning, 'max-height');
  assert.ok(room && textarea && warningLimit && messageMin);
  assert.equal(declared(phone, compact, 'grid-template-columns'), 'minmax(0, 1fr) auto');
  assert.equal(declared(phone, '[data-view="matter"]:not([hidden]) .field > .field-edit[data-notes-fit]', 'grid-area'), '1 / 1 / 2 / -1');
  assert.equal(declared(phone, warning, 'grid-column'), '1 / -1');
  assert.equal(declared(phone, warning, 'margin-inline-start'), 'calc(var(--base-size-32) * 2 + var(--base-size-8))');
  assert.equal(declared(phone, warning, 'overflow-y'), 'auto');
  assert.equal(declared(phone, `${compact} textarea`, 'max-height'), 'var(--editor-height)');
  assert.equal(declared(phone, `${compact}:not(:has(> .field-messages))`, 'padding-block-start'),
    'calc(var(--editor-message-min) + var(--base-size-8))');
  for (const [width, height, stackHeight, offset, editorHeight, warningHeight] of [
    [390, 300, 53, 0, 69, 48],
    [320, 300, 74, 0, 48, 48],
    [360, 340, 74, 36, 52, 48],
    [390, 300, 53, 36, 44, 37],
    [390, 451, 74, 118, 81, 48],
    [390, 490, 74, 184, 54, 48],
  ] as const) {
    const viewport = { width, height };
    const available = cssPx(rules, [], room.replace('var(--notice-header-height, var(--frame-top))', '53px')
      .replace('var(--detail-notice-inset, var(--base-size-8))', `${stackHeight + 24}px`)
      .replace('var(--editor-top-offset, 0px)', `${offset}px`), viewport);
    assert.equal(available, height - 45 - 53 - 24 - stackHeight - offset);
    const area = cssPx(rules, [], textarea.replace('var(--editor-room)', `${available}px`), viewport);
    const message = cssPx(rules, [], warningLimit.replace('var(--editor-room)', `${available}px`)
      .replace('var(--editor-height)', `${area}px`).replace('var(--editor-message-min)', messageMin), viewport);
    assert.deepEqual([area, message], [editorHeight, warningHeight]);
    assert.equal(area + message + 8, available);
  }
});

test('a fitted Notes editor keeps its lower ring clear when pending notices grow', () => {
  const phone = '(max-width: 999px)';
  const noticeWithEditor = 'body:has(> .notice-stack > .notice:not([hidden])):has([data-view="matter"]:not([hidden]) .field-edit[data-notes-fit])';
  const stack = '.notice-stack';
  const cap = declared('', stack, 'max-height')!;
  const bottom = declared('', 'body:has(> .status-bar:not([hidden])) > .notice-stack', '--notice-bottom')!;
  const top = declared(phone, `${noticeWithEditor} > ${stack}`, '--notice-top');
  assert.ok(top, 'every visible notice respects the warned editor, including pending Undo');
  for (const [width, height, formTop, screenTop] of [[360, 340, 93, 177], [320, 300, 57, 165], [390, 490, 171, 255]]) {
    const viewport = { width, height };
    // The editor reserves the compact warning, one row of thumb-sized
    // controls, their gap and the focus clearance at its measured position.
    const edge = formTop + 24 + 44 + 8 + 8;
    const occupied: string = top.replace('var(--notice-header-height, var(--frame-top))', '53px')
      .replace('var(--detail-notice-room)', '112px').replace('var(--notes-notice-top, 0px)', `${edge}px`);
    assert.equal(cssPx(rules, [], occupied, viewport), screenTop);
    assert.ok(cssPx(rules, [], cap.replace('var(--notice-top)', occupied).replace('var(--notice-bottom)', bottom), viewport) >= 52);
    assert.equal(cssPx(rules, [], occupied.replace(`${edge}px`, '0px'), viewport), 165);
  }
});

test('the status bar is one line of one height, which is exactly the room the page keeps for it: what does not fit scrolls sideways with no scrollbar to make the bar taller', () => {
  const window = { width: 1000, height: 700 };
  for (const [medias, tall] of [[[MOUSE], 25], [[], 45]] as [string[], number][]) {
    const kept = window.height - cssPx(rules, medias, 'var(--page-room)', window);
    const drawn = cssPx(rules, medias, `calc(${declared(medias[0] ?? '', '.status-bar', 'min-height')} + var(--borderWidth-thin))`, window);
    assert.deepEqual([kept, drawn], [tall, tall], medias.length > 0 ? 'with a mouse' : 'to a thumb');
  }
  // One line: an item never wraps, the bar never wraps its groups, and a
  // group that does not fit scrolls sideways with no scrollbar of its own.
  assert.equal(declared('', '.status-item', 'white-space'), 'nowrap');
  assert.deepEqual(['overflow-x', 'scrollbar-width'].map((property) => declared('', '.status-items', property)), ['auto', 'none']);
  assert.equal(declared('', '.status-items::-webkit-scrollbar', 'display'), 'none');
  for (const rule of rules.filter((one) => one.selectors.some((selector) => ['.status-bar', '.status-items', '.status-item'].some((part) => selector === part || selector.startsWith(`${part}:`) || selector.startsWith(`${part} `))))) {
    assert.equal(rule.declarations.get('flex-wrap'), undefined, `${rule.selectors.join(', ')} wraps`);
    assert.equal(rule.declarations.get('height'), undefined, `${rule.selectors.join(', ')} has a height of its own`);
    assert.ok(['var(--base-size-44)', 'var(--base-size-24)', undefined].includes(rule.declarations.get('min-height')), `${rule.selectors.join(', ')} is 44 px to a thumb and 24 px with a mouse`);
  }
  // The mailboxes and sorting give way to Mail's own line before it does.
  assert.equal(declared('', '[data-freshness]', 'flex'), '0 1000 auto');
  assert.equal(declared('', '.mail-status', 'flex'), '0 1 auto');
  // A pane of Mail has no sideways scrollbar either: the list's search box gives way.
  assert.deepEqual(['flex', 'min-width'].map((property) => declared(FRAME, '.mail-search .filter input', property)), ['1 1 auto', '0']);
  assert.equal(declared(FRAME, '.mail-search .filter', 'min-width'), '0');
});

test('a key that scrolls, pressed with focus on nothing, reaches the region that scrolls on that view: the page names each, and each can take focus', () => {
  const views = (path: string): Record<string, boolean> => script.viewsFor(path, true);
  assert.equal(script.scrollOwnerFor(views('/'), false), 'rows');
  assert.equal(script.scrollOwnerFor(views('/matter/m1'), false), 'rows');
  assert.equal(script.scrollOwnerFor(views('/mail'), false), 'list');
  assert.equal(script.scrollOwnerFor(views('/mail/thread/t1'), true), 'reading');
  assert.equal(script.scrollOwnerFor(views('/texts'), false), 'list');
  assert.equal(script.scrollOwnerFor(views('/texts/l1/m1'), true), 'reading');
  assert.equal(script.scrollOwnerFor(views('/contacts'), false), 'contacts');
  assert.equal(script.scrollOwnerFor(views('/contacts/p1'), true), 'contact-detail');
  for (const path of ['/calls', '/calls/c1', '/search', '/held', '/accounts', '/settings', '/start', '/start/agent']) {
    assert.equal(script.scrollOwnerFor(views(path), false), 'page', path);
  }
  // Each of those regions takes focus from the script and is no stop for the Tab key.
  const owners = Array.from(html.matchAll(/<[^>]*\sdata-scroll="([^"]+)"[^>]*>/g), ([tag, owner]) => ({ owner: owner!, focus: /\stabindex="-1"/.test(tag!) }));
  assert.deepEqual(
    owners.map((one) => `${one.owner}${one.focus ? ' takes focus' : ''}`),
    ['nav', 'rows takes focus', 'panel takes focus', 'list takes focus', 'reading takes focus', 'list takes focus', 'reading takes focus', 'page takes focus', 'page takes focus', 'page takes focus', 'page takes focus', 'contacts takes focus', 'contact-detail takes focus', 'page takes focus', 'page takes focus', 'page takes focus', 'page takes focus'],
  );
  // It is not a control, and shows no ring.
  assert.equal(declared(FRAME, '[data-scroll]:focus-visible', 'outline'), 'none');
});
