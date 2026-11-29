import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { before, test } from 'node:test';

// The Brief as a grid: the rows, kinds, order, columns and controls the
// script gives the grid component, the narrow rows, the filter, and what is
// kept for a device. Every expected value is written here, from a made-up
// Brief of invented people and businesses.

type Words = { id: string; title: string; next: string; timing: string; owes: string; lane: string; narrow: string; main: string | null };
type Column = { key: string; title: string; type: string; width: number; sortable?: boolean; binding: { mode: string; summary: string } };
type View = { columns: { key: string; width?: number }[]; sort: unknown[]; group: string };

type GridScript = {
  KIND_ORDER: string[];
  rowWords(matter: Record<string, unknown>): Words;
  rowControls(words: Words): { main: { text: string; href: string } | null; done: { text: string; label: string }; source: { text: string; label: string; href: string } };
  briefRows(answer: Record<string, unknown>): Record<string, Words[]>;
  filterRows(rows: Words[], words: string): Words[];
  filterLine(shown: number, total: number): string;
  GRID_COLUMNS: Column[];
  GRID_GROUPS: { key: string; label: string; empty: string }[];
  gridValues(words: Words): Record<string, string>;
  NEXT_WIDTH: number;
  defaultView(mode: string, width: number): View;
  keptLayout(layout: unknown): Record<string, unknown> | null;
  viewsFor(path: string, wide: boolean): Record<string, boolean>;
};

const publicFolder = path.join(import.meta.dirname, '..', 'public');
let script: GridScript;
let source: string;
let css: string;

before(async () => {
  script = (await import(pathToFileURL(path.join(publicFolder, 'app.js')).href)) as GridScript;
  source = (await readFile(path.join(publicFolder, 'app.js'), 'utf8')).replaceAll('\r\n', '\n');
  css = (await readFile(path.join(publicFolder, 'app.css'), 'utf8')).replaceAll('\r\n', '\n');
});

function matter(id: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    version: 1,
    kind: 'money',
    lane: 'work',
    title: `Matter ${id}`,
    next_action: '',
    owed_by: '',
    summary: '',
    latest_update: '',
    timing: '',
    state: 'open',
    snoozed_until: null,
    main_action: 'none',
    notes: '',
    due: null,
    set_by_you: [],
    ...over,
  };
}

// A made-up answer of brief_list: three kinds, each in the order it gave.
const ANSWER = {
  result: 'brief',
  groups: [
    {
      kind: 'money',
      count: 2,
      matters: [
        matter('m1', { title: 'Brightwater Timber invoice 77', next_action: 'Pay the invoice', timing: 'by Friday', owed_by: 'you', lane: 'job-12', main_action: 'reply' }),
        matter('m2', { title: 'Deposit for the Okonkwo shed', next_action: 'Send the deposit request', timing: 'this week', owed_by: 'Ada Okonkwo', main_action: 'contact' }),
      ],
    },
    { kind: 'do', count: 1, matters: [matter('d1', { kind: 'do', title: 'Renew the van insurance', due: '2026-12-12', timing: 'soon', main_action: 'schedule', lane: 'home' })] },
    { kind: 'reply', count: 1, matters: [matter('r1', { kind: 'reply', title: 'Which tile for the Varga bathroom?', owed_by: 'you', lane: 'work' })] },
  ],
  lanes: ['home', 'job-12', 'work'],
  counts: { brief: 4, waiting: 0 },
};

test('the Brief as a grid: its rows, their kinds and their order are what brief_list returned', () => {
  assert.deepEqual(script.KIND_ORDER, ['money', 'do', 'reply']);
  const rows = script.briefRows(ANSWER);
  assert.deepEqual(Object.keys(rows), ['money', 'do', 'reply']);
  assert.deepEqual(
    Object.fromEntries(Object.entries(rows).map(([kind, list]) => [kind, list.map((row) => row.id)])),
    { money: ['m1', 'm2'], do: ['d1'], reply: ['r1'] },
  );
  // A kind brief_list gave with no matters is an empty list, and a kind it did
  // not give is empty too: nothing is made up.
  assert.deepEqual(script.briefRows({ ...ANSWER, groups: [ANSWER.groups[2]] }), { money: [], do: [], reply: [rows.reply![0]] });
});

test("each row's words: the title with the next action under it, the timing or due date, who owes it, and the lane", () => {
  const rows = script.briefRows(ANSWER);
  assert.deepEqual(rows.money![0], {
    id: 'm1',
    title: 'Brightwater Timber invoice 77',
    next: 'Pay the invoice',
    timing: 'by Friday',
    owes: 'you',
    lane: 'Job 12',
    narrow: 'by Friday · you · Job 12',
    main: 'reply',
  });
  assert.deepEqual(rows.money![1]!.owes, 'waiting on Ada Okonkwo');
  // The due date the person set is shown in place of the timing, read the way a timing is.
  assert.match(rows.do![0]!.timing, /^due /);
  assert.notEqual(rows.do![0]!.timing, 'soon');
  // An empty part is left out, never shown as a mark.
  assert.deepEqual([rows.reply![0]!.next, rows.reply![0]!.timing, rows.reply![0]!.narrow, rows.reply![0]!.main], ['', '', 'you · Work', null]);
  assert.equal(script.rowWords(matter('x')).narrow, 'Work');
  assert.equal(script.rowWords(matter('x', { lane: 'home-office' })).lane, 'Home office');
});

test("each row's controls: its one main action when it has one, then Done and Source", () => {
  const [first, second] = script.briefRows(ANSWER).money!;
  assert.deepEqual(script.rowControls(first!), {
    main: { text: 'Reply', href: '#/matter/m1?from=reply' },
    done: { text: 'Done', label: 'Done: Brightwater Timber invoice 77' },
    source: { text: 'Source', label: 'Source: Brightwater Timber invoice 77', href: '#/matter/m1?at=messages' },
  });
  assert.deepEqual(script.rowControls(second!).main, { text: 'Contact', href: '#/matter/m2?from=contact' });
  assert.deepEqual(script.rowControls(script.briefRows(ANSWER).do![0]!).main, { text: 'Schedule', href: '#/matter/d1?from=schedule' });
  assert.equal(script.rowControls(script.briefRows(ANSWER).reply![0]!).main, null);
  // A main action the screen does not know is no button at all.
  assert.equal(script.rowWords(matter('x', { main_action: 'toString' })).main, null);
  // The script builds one row's cells: every control is named here, and no
  // other way to act on a matter, or on several at once, is added.
  const cells = source.slice(source.indexOf('function rowNodes('), source.indexOf('function gridRow('));
  assert.deepEqual(Array.from(cells.matchAll(/^ {4}([a-z]+): \[/gm), ([, key]) => key), ['matter', 'lane', 'timing', 'owes', 'next', 'done', 'source']);
  assert.deepEqual(Array.from(cells.matchAll(/el\('(button|a)'/g), ([, tag]) => tag), ['a', 'a', 'button', 'a']);
  assert.equal(/selectable|getSelected|selectRow/i.test(source), false, 'no row is selected for acting on several at once');
});

test('a narrow row: the matter on the first line; the timing, who owes it and the lane on the second; its one action on the right', () => {
  const view = script.defaultView('narrow', 358);
  assert.deepEqual(view, { columns: [{ key: 'matter', width: 358 - script.NEXT_WIDTH - 2 }, { key: 'next', width: script.NEXT_WIDTH }], sort: [], group: '' });
  assert.equal(script.NEXT_WIDTH, 112);
  // A very narrow screen still gives the matter room.
  assert.equal(script.defaultView('narrow', 200).columns[0]!.width, 160);
  const words = script.rowWords(matter('m9', { title: 'Order the Halloran flashing', timing: 'tomorrow', owed_by: 'Corrin Supply', lane: 'job-7', main_action: 'contact' }));
  assert.deepEqual([words.title, words.narrow, script.rowControls(words).main?.text], ['Order the Halloran flashing', 'tomorrow · waiting on Corrin Supply · Job 7', 'Contact']);
  // The matter's cell holds both second lines; the stylesheet shows the
  // next action on a wide screen and the narrow line on a narrow one.
  assert.match(css, /@media \(max-width: 600px\) \{\s+\.row-next \{\s+display: none;\s+\}\s+\.row-narrow \{\s+display: block;/);
  assert.match(css, /\.row-narrow \{\s+display: none;\s+\}/);
});

test("the grid's columns and groups, and how it opens on a wide screen", () => {
  assert.deepEqual(
    script.GRID_COLUMNS.map((column) => [column.key, column.title, column.sortable !== false]),
    [
      ['matter', 'Matter', true],
      ['lane', 'Lane', true],
      ['timing', 'Timing', false],
      ['owes', 'Owes', true],
      ['next', 'Next step', false],
      ['done', 'Done', false],
      ['source', 'Source', false],
    ],
  );
  // Every column says what it shows, as the component asks.
  for (const column of script.GRID_COLUMNS) {
    assert.ok(column.binding.summary.length > 0, column.key);
  }
  assert.deepEqual(script.GRID_GROUPS.map((group) => group.key), ['lane', 'owes']);
  const wide = script.defaultView('wide', 1200);
  assert.deepEqual(wide.columns.map((column) => column.key), ['matter', 'lane', 'timing', 'owes', 'next', 'done', 'source']);
  // It opens in the order brief_list gave, with no sort and no grouping.
  assert.deepEqual([wide.sort, wide.group], [[], '']);
  // A row sorts and groups by its own words.
  const words = script.briefRows(ANSWER).money![1]!;
  assert.deepEqual(script.gridValues(words), { matter: 'Deposit for the Okonkwo shed', lane: 'Work', timing: 'this week', owes: 'waiting on Ada Okonkwo' });
});

test('the filter narrows only what brief_list returned, and the count beside it is of that', () => {
  const rows = [...Object.values(script.briefRows(ANSWER))].flat();
  assert.deepEqual(script.filterRows(rows, '').map((row) => row.id), ['m1', 'm2', 'd1', 'r1']);
  assert.deepEqual(script.filterRows(rows, '  ').map((row) => row.id), ['m1', 'm2', 'd1', 'r1']);
  // Title, next action, timing, who owes it and lane, in any case.
  assert.deepEqual(script.filterRows(rows, 'TIMBER').map((row) => row.id), ['m1']);
  assert.deepEqual(script.filterRows(rows, 'deposit request').map((row) => row.id), ['m2']);
  assert.deepEqual(script.filterRows(rows, 'this week').map((row) => row.id), ['m2']);
  assert.deepEqual(script.filterRows(rows, 'okonkwo').map((row) => row.id), ['m2']);
  assert.deepEqual(script.filterRows(rows, 'job 12').map((row) => row.id), ['m1']);
  assert.deepEqual(script.filterRows(rows, 'nothing like this').map((row) => row.id), []);
  assert.equal(script.filterLine(4, 4), '');
  assert.equal(script.filterLine(1, 4), 'Showing 1 of 4');
  assert.equal(script.filterLine(0, 4), 'Showing 0 of 4');
  // It asks for nothing: filtering calls no operation.
  const filter = source.slice(source.indexOf('export function filterRows('), source.indexOf('export function filterLine('));
  assert.equal(/call\(|change\(|fetch\(/.test(filter), false);
});

test('markup in what an operation returns is kept as words, for the cells to set as text', () => {
  const words = script.rowWords(matter('h1', { title: '<b>Not bold</b>', next_action: '<i>x</i>', owed_by: '<u>Kestrel & Sons</u>', lane: 'work', timing: '<img>' }));
  assert.deepEqual([words.title, words.next, words.owes, words.timing], ['<b>Not bold</b>', '<i>x</i>', 'waiting on <u>Kestrel & Sons</u>', '<img>']);
  // Every word in a cell is set with `text:`, which sets textContent.
  const cells = source.slice(source.indexOf('function rowNodes('), source.indexOf('function gridRow('));
  for (const word of ['words.title', 'words.next', 'words.narrow', 'words.lane', 'words.timing', 'words.owes']) {
    assert.ok(cells.includes(`text: ${word} `) || cells.includes(`text: ${word})`) || cells.includes(`text: ${word} }`), `${word} is set as text`);
  }
  assert.ok(source.includes("if (name === 'text') {\n      node.textContent = value;"));
});

test("the component's own drawing: titles and group labels reach Tabulator escaped or as text, and cells as this program's nodes", async () => {
  // These lines of the pinned component are what the Brief relies on. If a
  // newer copy changes one, this test says so.
  const component = await readFile(path.join(publicFolder, 'grid', 'dilli-grid.browser.js'), 'utf8');
  // Column titles are escaped before Tabulator writes them as HTML; ours are fixed words.
  assert.ok(component.includes("var base = { title: esc(text), field: c.key,"));
  // A group label is a span whose words are set as text.
  assert.ok(component.includes("var label = el('span', value + ' (' + count + ')');"));
  assert.ok(component.includes('var el = function (tag, text, cls) { var e = doc.createElement(tag); if (text != null) e.textContent = text;'));
  // A cell holds the nodes the host gave it.
  assert.ok(component.includes("(row.nodes[key] || []).forEach(function (n) { wrap.append(n); });") || component.includes('else if (row.nodes && row.nodes[key]) row.nodes[key].forEach(function (n) { wrap.append(n); });'));
  // Plain mode with presentation makes no request.
  assert.ok(component.includes("if (PRESENT) return Promise.resolve({ ok: false, status: 0, code: 'grid_presentation_only' });"));
  // The grid is made in that mode, as one grid for each kind.
  const made = source.slice(source.indexOf('made = window.DilliGrid.create(document, {'), source.indexOf('mounted = (await within(made.mount('));
  assert.ok(made.includes('presentation: true,'));
  assert.ok(made.includes('sections: KIND_ORDER.map((kind) => ({ name: kind, placeholder: \'\' })),'));
  assert.equal(/createSheet|sheetContract|transport|path:/.test(made), false);
});

test('what is kept for a device is its layout only: no row, no word an operation returned, nothing about the install', () => {
  // A layout as the component would hand it over, after a made-up Brief with
  // markers in every field, with extra keys of every kind added.
  const markers = ['MARK-title', 'MARK-next', 'MARK-owes', 'MARK-lane', 'MARK-timing', 'MARK-id'];
  const brief = matter('MARK-id', { title: 'MARK-title', next_action: 'MARK-next', owed_by: 'MARK-owes', lane: 'mark-lane', timing: 'MARK-timing' });
  const handed = {
    columns: [{ key: 'matter', width: 333, hidden: false, label: 'MARK-title' }, { key: 'MARK-id', width: 90 }, { key: 'owes', hidden: true, pin: 'left', words: brief }, { key: 'lane', width: 'MARK-lane' }, { key: 'matter', width: 10 }],
    sort: [{ key: 'owes', dir: 'desc', value: 'MARK-owes' }, { key: 'timing', dir: 'asc' }],
    group: 'MARK-lane',
    filters: [{ key: 'matter', op: 'eq', value: 'MARK-title' }],
    search: 'MARK-title',
    rows: [brief],
    schemaVersion: 2,
  };
  const kept = script.keptLayout(handed);
  assert.deepEqual(kept, { columns: [{ key: 'matter', width: 333 }, { key: 'owes', hidden: true, pin: 'left' }, { key: 'lane' }], sort: [{ key: 'owes', dir: 'desc' }], group: '', filters: [] });
  const written = JSON.stringify(kept);
  for (const marker of markers) {
    assert.equal(written.toLowerCase().includes(marker.toLowerCase()), false, marker);
  }
  // A grouping and a sort it knows are kept; a column that cannot be sorted is not sorted by.
  assert.deepEqual(script.keptLayout({ columns: [], sort: [{ key: 'matter', dir: 'asc' }], group: 'lane' }), { columns: [], sort: [{ key: 'matter', dir: 'asc' }], group: 'lane', filters: [] });
  assert.deepEqual(script.keptLayout({ columns: [], sort: [{ key: 'next', dir: 'asc' }], group: 'owes' }), { columns: [], sort: [], group: 'owes', filters: [] });
  for (const nothing of [null, undefined, 'MARK', 7, {}, { columns: 'x' }]) {
    assert.equal(script.keptLayout(nothing), null);
  }
  // The one place the layout is kept writes nothing but what keptLayout gave,
  // under the layout's own name.
  const store = source.slice(source.indexOf('function layoutStore('), source.indexOf('function screenIs('));
  assert.ok(store.includes('const kept = keptLayout(layout);'));
  assert.deepEqual(Array.from(store.matchAll(/setItem\(([^)]*)\)/g), ([, args]) => args), ['LAYOUT_KEY + mode, JSON.stringify(kept']);
  assert.equal(Array.from(source.matchAll(/localStorage/g)).length, Array.from(store.matchAll(/localStorage/g)).length, 'localStorage is used only there');
});

test('a matter opens beside the grid on a wide screen, and on its own page otherwise', () => {
  assert.deepEqual(script.viewsFor('/matter/m1', true), { brief: true, matter: false, search: false, held: false, accounts: false, settings: false });
  assert.deepEqual(script.viewsFor('/matter/m1', false), { brief: false, matter: true, search: false, held: false, accounts: false, settings: false });
  assert.deepEqual(script.viewsFor('/', false), { brief: true, matter: false, search: false, held: false, accounts: false, settings: false });
  assert.equal(Object.values(script.viewsFor('/elsewhere', true)).some(Boolean), false);
  // Both are drawn by the one function, into the box it is given.
  assert.equal(Array.from(source.matchAll(/await renderMatter\(/g)).length, 2);
  assert.ok(source.includes("{ box: panel.querySelector('[data-panel-matter]'), state: panel.querySelector('[data-panel-state]'), used: views.brief },"));
  assert.ok(source.includes("{ box: document.querySelector('[data-matter]'), state: document.querySelector('[data-matter-state]'), used: views.matter },"));
  assert.ok(source.includes('await renderMatter(open, params, boxes[0].box, boxes[0].state, token);'));
  assert.ok(source.includes('await renderMatter(open, params, boxes[1].box, boxes[1].state, token);'));
});

test("the page's rules do not loosen: _headers is as it was, the page loads only files of this install, and the screen's own script never sets a style attribute, cssText or innerHTML", async () => {
  const headers = (await readFile(path.join(publicFolder, '_headers'), 'utf8')).replaceAll('\r\n', '\n');
  assert.equal(
    headers,
    [
      '/*',
      "  Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      '  X-Content-Type-Options: nosniff',
      '  Referrer-Policy: no-referrer',
      '  Cache-Control: no-cache',
      '',
    ].join('\n'),
  );
  const page = await readFile(path.join(publicFolder, 'index.html'), 'utf8');
  const loaded = Array.from(page.matchAll(/<(?:script|link)\s[^>]*(?:src|href)="([^"]+)"/g), ([, address]) => address);
  assert.deepEqual(loaded, ['/grid/tabulator.min.css', '/grid/dilli-grid.css', '/app.css', '/grid/tabulator.min.js', '/grid/dilli-grid.browser.js', '/app.js']);
  assert.equal(/<style|\sstyle=/.test(page), false);
  for (const way of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'cssText', '.style.', '.style[', "'style'", '"style"', 'style:']) {
    assert.equal(source.includes(way), false, `app.js uses ${way}`);
  }
});

test('the HTML of this part holds no script, style or handler of its own: every script is a file of this install, with nothing written inside it', async () => {
  const pages = (await readdir(publicFolder, { recursive: true })).filter((name) => name.endsWith('.html'));
  assert.deepEqual(pages, ['index.html'], 'every HTML file of this part is checked here');
  for (const name of pages) {
    const page = (await readFile(path.join(publicFolder, name), 'utf8')).replace(/<!--[\s\S]*?-->/g, '');
    const scripts = Array.from(page.matchAll(/<script\b[^>]*>[\s\S]*?<\/script\s*>|<script\b[^>]*>/gi), ([tag]) => tag);
    assert.ok(scripts.length > 0, name);
    for (const tag of scripts) {
      // Only these attributes, with a path on this install, and nothing between the tags.
      assert.match(tag, /^<script(?:\s+(?:defer|type="module"|src="\/[^"/][^"]*"))+><\/script>$/, `${name}: ${tag}`);
      assert.match(tag, /\ssrc="/, `${name}: ${tag} has a src`);
    }
    assert.deepEqual(inlineRules(page), [], `${name} holds a style element, a style attribute or a handler`);
    assert.equal(/javascript:/i.test(page), false, `${name} holds a javascript: address`);
  }
});

// Every start tag of an HTML text, read whole: a `>` inside a quoted
// attribute value does not end the tag. Each tag with its attributes' names.
// A tag or a quoted value left open fails at once.
function startTags(html: string): { tag: string; attributes: string[] }[] {
  const tags: { tag: string; attributes: string[] }[] = [];
  let at = 0;
  while (at < html.length) {
    const open = html.indexOf('<', at);
    if (open < 0) {
      break;
    }
    const name = /^<([a-zA-Z][a-zA-Z0-9-]*)/.exec(html.slice(open, open + 64));
    if (name === null) {
      // An end tag, a doctype or a stray `<`: on to the next one.
      at = open + 1;
      continue;
    }
    const attributes: string[] = [];
    let i = open + name[0].length;
    while (true) {
      while (i < html.length && /\s/.test(html[i]!)) {
        i += 1;
      }
      if (i >= html.length) {
        throw new Error(`A start tag is left open: <${name[1]}`);
      }
      if (html[i] === '>' || html.startsWith('/>', i)) {
        i += html[i] === '>' ? 1 : 2;
        break;
      }
      const attribute = /^[^\s=>/"']+/.exec(html.slice(i, i + 256));
      if (attribute === null) {
        throw new Error(`The start tag <${name[1]} cannot be read at ${i}.`);
      }
      attributes.push(attribute[0].toLowerCase());
      i += attribute[0].length;
      while (i < html.length && /\s/.test(html[i]!)) {
        i += 1;
      }
      if (html[i] !== '=') {
        continue;
      }
      i += 1;
      while (i < html.length && /\s/.test(html[i]!)) {
        i += 1;
      }
      const quote = html[i];
      if (quote === '"' || quote === "'") {
        const close = html.indexOf(quote, i + 1);
        if (close < 0) {
          throw new Error(`A quoted value is left open in <${name[1]}`);
        }
        i = close + 1;
      } else {
        while (i < html.length && !/[\s>]/.test(html[i]!)) {
          i += 1;
        }
      }
    }
    tags.push({ tag: name[1]!.toLowerCase(), attributes });
    at = i;
  }
  return tags;
}

// What of a page's own HTML would run or style it from inside the page: a
// style element, a style attribute, or a handler such as onclick.
function inlineRules(html: string): string[] {
  return startTags(html).flatMap(({ tag, attributes }) => [
    ...(tag === 'style' ? ['<style>'] : []),
    ...attributes.filter((name) => name === 'style' || name.startsWith('on')).map((name) => `<${tag} ${name}>`),
  ]);
}

test('the check for inline style and handlers reads each start tag whole, past a > inside a quoted value', () => {
  assert.deepEqual(inlineRules('<div title="a > b">x</div>'), []);
  assert.deepEqual(inlineRules('<div title="a > b" onclick="x">x</div>'), ['<div onclick>']);
  assert.deepEqual(inlineRules('<div title="a > b" style="color:red">x</div>'), ['<div style>']);
  assert.deepEqual(inlineRules("<div title='a > b' ONMOUSEOVER=x>x</div>"), ['<div onmouseover>']);
  assert.deepEqual(inlineRules('<p>a</p><style>p{}</style>'), ['<style>']);
  assert.deepEqual(inlineRules('<input data-on="x" name="online">'), []);
  assert.throws(() => inlineRules('<div title="a > b'), /left open/);
  assert.throws(() => inlineRules('<div title="x"'), /left open/);
});

// The rules of a stylesheet, each with the media query it sits in ('' for
// none) and its declarations. Only plain rules and @media blocks are read. A
// block or a comment left open fails at once, never reading past the end.
function cssRules(text: string): { media: string; selectors: string[]; declarations: Map<string, string> }[] {
  const rules: { media: string; selectors: string[]; declarations: Map<string, string> }[] = [];
  const walk = (body: string, media: string): void => {
    let at = 0;
    while (true) {
      const open = body.indexOf('{', at);
      if (open < 0) {
        return;
      }
      let depth = 1;
      let end = open + 1;
      while (depth > 0) {
        if (end >= body.length) {
          throw new Error(`A block of the stylesheet is left open: ${body.slice(at, open).trim()} {`);
        }
        depth += body[end] === '{' ? 1 : body[end] === '}' ? -1 : 0;
        end += 1;
      }
      const head = body.slice(at, open).trim();
      const inner = body.slice(open + 1, end - 1);
      if (head.startsWith('@media')) {
        walk(inner, head.slice('@media'.length).trim());
      } else {
        assert.ok(!head.startsWith('@'), `the stylesheet has only plain rules and @media blocks: ${head}`);
        const declarations = new Map(
          inner
            .split(';')
            .map((one) => one.split(':'))
            .filter((parts) => parts.length >= 2)
            .map(([property, ...value]) => [property!.trim(), value.join(':').trim()]),
        );
        rules.push({ media, selectors: head.split(',').map((one) => one.trim().replace(/\s+/g, ' ')), declarations });
      }
      at = end;
    }
  };
  const plain = text.replace(/\/\*[\s\S]*?\*\//g, '');
  if (plain.includes('/*')) {
    throw new Error('A comment of the stylesheet is left open.');
  }
  walk(plain, '');
  return rules;
}

test('the stylesheet reader fails at once on a block or a comment left open, and reads rules in @media', () => {
  assert.throws(() => cssRules('a { color: red;'), /left open: a \{/);
  assert.throws(() => cssRules('@media (max-width: 600px) { a { color: red; }'), /left open/);
  assert.throws(() => cssRules('a { color: red; } /* never closed'), /comment .* left open/);
  assert.deepEqual(
    cssRules('/* a note */ a, b { min-height: 1px; } @media (x) { c { width: 2px; } }').map((rule) => [rule.media, rule.selectors, [...rule.declarations]]),
    [
      ['', ['a', 'b'], [['min-height', '1px']]],
      ['(x)', ['c'], [['width', '2px']]],
    ],
  );
});

test("the grid's own controls take a thumb's tap of at least 44 by 44 px: Group, Columns, Reset layout, each row of the Columns menu and its Restore standard layout", async () => {
  const MOUSE = '(min-width: 601px) and (pointer: fine)';
  const FULL = 'var(--base-size-44)';
  const rules = cssRules(css);
  // Group, Reset layout and the menu's arrows, Columns, the menu's checkbox,
  // and its pin list and width field.
  const controls = [
    '[data-grid-toolbar] .dg-toolbar select',
    '[data-grid-toolbar] .dg-mini',
    '[data-grid-toolbar] .dg-menu > summary',
    ':root[data-dilli-grid="on"] [data-grid-toolbar] .dg-menu-panel input[type="checkbox"]',
    '[data-grid-toolbar] .dg-col-row select',
    '[data-grid-toolbar] .dg-col-row input[type="number"]',
    '[data-grid-toolbar] .tracker-clear',
  ];
  // Restore standard layout is the component's own button in that menu, by
  // that class.
  const component = await readFile(path.join(publicFolder, 'grid', 'dilli-grid.browser.js'), 'utf8');
  assert.ok(component.includes("var reset = el('button', 'Restore standard layout', 'tracker-clear');"));
  for (const control of controls) {
    // On every screen, a rule gives it 44 px each way.
    const everywhere = rules.filter((rule) => rule.media === '' && rule.selectors.includes(control));
    const size = (names: string[]): string | undefined => everywhere.flatMap((rule) => names.map((name) => rule.declarations.get(name))).find((value) => value !== undefined);
    assert.equal(size(['min-height', 'height']), FULL, `${control} is at least 44 px tall`);
    assert.equal(size(['min-width', 'width']), FULL, `${control} is at least 44 px wide`);
  }
  // No rule of this part makes a control of the grid's toolbar smaller, but
  // for a mouse on a screen wider than 600 px.
  for (const rule of rules) {
    if (rule.media === MOUSE || !rule.selectors.some((selector) => selector.includes('[data-grid-toolbar]') || selector.includes('.dg-menu-panel') || selector.includes('.dg-col-row'))) {
      continue;
    }
    for (const name of ['min-height', 'height', 'min-width', 'width']) {
      const value = rule.declarations.get(name);
      assert.ok(value === undefined || value === FULL, `${rule.selectors.join(', ')} sets ${name}: ${value} for a thumb`);
    }
  }
  // The component's own rule for a thumb is still there, and the one for its
  // checkbox, which this part's selector outweighs.
  assert.ok(css.indexOf(':root[data-dilli-grid="on"] [data-grid-toolbar] .dg-menu-panel input[type="checkbox"]') > 0);
});
