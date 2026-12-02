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
import { cssRules } from './helpers/css-rules.ts';

type Route = { path: string; params: URLSearchParams };

type FrameScript = {
  viewsFor(path: string, wide: boolean): Record<string, boolean>;
  scrollResets(before: Route, now: Route, wide: boolean): 'all' | string[];
};

const publicFolder = path.join(import.meta.dirname, '..', 'public');
const FRAME = '(min-width: 1000px)';
const MOUSE = '(min-width: 601px) and (pointer: fine)';
const MAIL_MOUSE = '(min-width: 601px) and (hover: hover) and (pointer: fine)';
const SMALL = 'var(--control-small-size)';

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
  // Nothing else scrolls up and down in the frame, and nothing is pinned
  // with a height of its own, as the matter beside the grid and Mail's
  // conversation were.
  for (const rule of rules.filter((one) => one.media.includes(FRAME))) {
    const scrolls = ['overflow', 'overflow-y'].some((property) => /auto|scroll/.test(rule.declarations.get(property) ?? ''));
    assert.ok(!scrolls || rule.selectors.every((selector) => selector === '[data-scroll]'), `${rule.selectors.join(', ')} scrolls by itself in the frame`);
    assert.ok(!rule.declarations.has('max-height') && rule.declarations.get('position') !== 'sticky' || rule.selectors.every((selector) => selector.startsWith('.settings-parts') || selector.startsWith('.walk-nav')), `${rule.selectors.join(', ')} is pinned in the frame`);
  }
  // The navigation's list of views is the sidebar's owner.
  assert.match(html, /<nav class="nav" data-scroll="nav" aria-label="Views">/);
  // The Brief: its rows, and a matter's details beside them, under a header of its own.
  const brief = viewMarkup('brief');
  assert.deepEqual(ownersOf(brief), ['rows', 'panel']);
  assert.match(brief, /<div class="brief-rows" data-scroll="rows">/);
  assert.match(brief, /<aside class="panel" data-panel[^>]*>\s*<div class="panel-head">[\s\S]*?<\/div>\s*<div class="panel-body" data-scroll="panel">/);
  // Mail: the places, the list and the conversation, each a pane.
  assert.deepEqual(ownersOf(viewMarkup('mail')), ['places', 'list', 'reading']);
  // Every other view the frame shows: one owner, which follows the header strip.
  for (const name of ['search', 'held', 'accounts', 'settings', 'start']) {
    const markup = viewMarkup(name);
    assert.deepEqual(ownersOf(markup), ['page'], `${name} has one owner`);
    assert.ok(markup.indexOf('data-scroll="page"') > markup.indexOf('</header>'), `${name}: the owner comes after the header strip`);
  }
  // A matter's own page is shown only narrower than the frame, where the page scrolls as one.
  assert.deepEqual(ownersOf(viewMarkup('matter')), []);
  assert.equal(script.viewsFor('/matter/m1', true).matter, false);
  // A view of rows and prose keeps its column, from the header strip's own edge.
  assert.equal(
    declared(FRAME, '[data-scroll="page"]', 'padding'),
    'var(--base-size-8) max(var(--base-size-16), calc(100% - var(--breakpoint-medium) - var(--base-size-16))) var(--base-size-32) var(--base-size-16)',
  );
});

test("Mail's conversation takes exactly the room left, so one scroll of it reaches Reply: the pane has no height or place of its own", () => {
  const reading = rules.filter((rule) => rule.media === FRAME && rule.selectors.includes('.mail-reading'));
  assert.equal(reading.length, 1);
  assert.deepEqual([...reading[0]!.declarations.keys()].sort(), ['border-left', 'padding']);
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
  // Mail on a wide screen: the places stay, the list goes back for another place, mailbox or search, the conversation for another conversation.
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
});

test('with a mouse on a screen wider than 600 px every control is one height, 28 px, and 44 px is only for a thumb', () => {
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
    ['.mail-place', MAIL_MOUSE],
    ['.mail-pick', MAIL_MOUSE],
    ['.mail-actions .button', MAIL_MOUSE],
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
  // No rule sets another height for a control with a mouse. The medium
  // control is left to one place: a row of the compose panel, which is a row
  // and not a boxed control.
  const medium = rules.filter((rule) => [...rule.declarations.values()].some((value) => value.includes('--control-medium-size')));
  assert.deepEqual(medium.map((rule) => rule.selectors.join(', ')), ['.mail-write-field']);
  // A saved view's tab is a row of tabs, 32 px, and the header strip 36 px.
  assert.equal(declared(MOUSE, '.view-strip .dg-tab', 'min-height'), 'var(--shell-tab-size)');
  assert.equal(declared('', '.view-strip .dg-tab', 'min-height'), 'var(--base-size-44)');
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
  const order = ['data-views-bar', 'data-brief-tools', 'data-filter ', 'data-grid-toolbar', 'data-brief-actions', 'data-views-open', 'data-fields-open', 'data-scroll="rows"', 'data-brief-state', 'data-kinds'].map((mark) => brief.indexOf(mark));
  assert.ok(order.every((at) => at >= 0), 'each is in the Brief');
  assert.deepEqual(order, [...order].sort((a, b) => a - b), 'in that order');
  assert.match(brief, /<div class="brief-rows" data-scroll="rows">\s*<p class="state-line" data-brief-state role="status" hidden><\/p>/);
  // They are buttons like Columns beside them, not links.
  assert.match(brief, /<button type="button" class="button" data-views-open aria-haspopup="dialog" hidden>Save view<\/button>\s*<button type="button" class="button" data-fields-open aria-haspopup="dialog">Add field<\/button>/);
  // Wider than a phone the tabs take a row and the tools the next, with the two buttons at its end. The bars are outside what scrolls, so they stay when the rows gain or lose a scrollbar.
  const wide = '(min-width: 601px)';
  assert.equal(declared(wide, '.brief-bars', 'grid-template-areas'), '"views views" "tools actions"');
  assert.equal(declared('', '.brief-bars', 'grid-template-areas'), '"views actions" "tools tools"', 'a phone keeps Add field beside the tabs');
  assert.deepEqual(['.views-bar', '.brief-tools', '.brief-actions'].map((selector) => declared('', selector, 'grid-area')), ['views', 'tools', 'actions']);
  assert.equal(declared(FRAME, '.brief-bars', 'flex'), 'none');
  // One line: the grid's controls sit level with the filter, with no room of the component's under them.
  assert.equal(declared('', '.brief-tools', 'align-items'), 'center');
  assert.equal(declared(wide, ':root[data-dilli-grid="on"] .brief-tools > [data-grid-toolbar]', 'margin'), '0');
});
