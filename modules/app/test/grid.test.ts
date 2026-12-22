import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { before, test } from 'node:test';
import { cssPx, cssRules } from './helpers/css-rules.ts';

// The Brief as a grid: the rows, kinds, order, columns and controls the
// script gives the grid component, the narrow rows, the filter, and what is
// kept for a device. Every expected value is written here, from a made-up
// Brief of invented people and businesses.

type Words = {
  id: string;
  title: string;
  next: string;
  followup?: string;
  person: string;
  personName: string;
  proposed: boolean;
  from: string;
  source: { kind: string; name: string } | null;
  wait: string;
  since: string;
  timing: string;
  owes: string;
  lane: string;
  narrow: string;
  main: string | null;
  fields?: Record<string, { words: string; value: string | number }>;
};
type Line = { since: string; from: { kind: string; account: string } | null; person: { id: string; name: string; state: string; more: number } | null };
type Field = { id: string; version: number; name: string; type: string; choices: { id: string; name: string }[]; archived: boolean };
type Seen = { now?: Date; labels?: Map<string, string>; lineLabels?: Map<string, string>; mailboxAddresses?: Map<string, string>; fields?: Field[]; values?: Record<string, Record<string, string>>; calendar?: Map<string, string>; waitingFollowups?: Record<string, { person: string; name: string; check_back: string }> };
type Column = { key: string; title: string; type: string; width: number; sortable?: boolean; required?: boolean; binding: { mode: string; summary: string } };
type View = { columns: { key: string; width?: number; pin?: string; hidden?: boolean }[]; sort: unknown[]; group: string };

type GridScript = {
  KIND_ORDER: string[];
  rowWords(matter: Record<string, unknown>, line?: Line | null, seen?: Seen): Words;
  waitWords(since: string, now: Date): string;
  fromWords(from: Line['from'], labels?: Map<string, string>, lane?: string): string;
  WIDE_PINS: Record<string, string>;
  WIDE_ROOM: number;
  rowControls(words: Words): { main: { text: string; href: string } | null; done: { text: string; label: string }; source: { kind: string; label: string; href: string } | null };
  briefRows(answer: Record<string, unknown>, seen?: Seen): Record<string, Words[]>;
  filterRows(rows: Words[], words: string): Words[];
  filterLine(shown: number, total: number): string;
  GRID_COLUMNS: Column[];
  GRID_GROUPS: { key: string; label: string; empty: string }[];
  gridValues(words: Words): Record<string, string>;
  DONE_WIDTH: number;
  defaultView(mode: string, width: number, columns?: Column[]): View;
  fitNarrow(layout: View, room: number, columns?: Column[]): View;
  narrowFit(layout: View, room: number, columns?: Column[]): { layout: View; gave: string[] };
  phoneKept(layout: View, gave?: string[], unchose?: string | null): View;
  PHONE_MENU_NOTE: string;
  phoneColumns(columns: Column[]): Column[];
  PHONE_FIRST: View;
  MATTER_LEAST: number;
  PHONE_WIDTH: number;
  fitLine(gave: string[]): string;
  toolsLine(shown: number, total: number, gave: string[], sourceInMatter?: boolean): string;
  keptLayout(layout: unknown, columns?: Column[], groups?: { key: string; label: string; empty: string }[], narrow?: boolean): Record<string, unknown> | null;
  viewsFor(path: string, wide: boolean): Record<string, boolean>;
  gridColumns(fields: Field[]): Column[];
  gridGroups(fields: Field[]): { key: string; label: string; empty: string }[];
  FIELD_WIDTH: number;
  columnTitle(name: string): string;
  numberSortKey(value: string): string;
  NO_CHOICE: string;
  choiceKey(field: Field, name: string): string;
  viewLayout(kept: Record<string, unknown>): Record<string, unknown>;
  chosenLayout(mode: string, device: unknown, chosen: unknown, first: View, columns: Column[], groups: { key: string; label: string; empty: string }[]): Record<string, unknown>;
  isChosen(mode: string, device: unknown, chosen: unknown, first: View, columns: Column[], groups: { key: string; label: string; empty: string }[]): boolean;
};

const publicFolder = path.join(import.meta.dirname, '..', 'public');
let script: GridScript;
let source: string;
let css: string;

test('the Source icon column keeps the saved From key and its grouping', () => {
  assert.deepEqual(script.GRID_COLUMNS.filter((column) => ['from', 'source'].includes(column.key)).map(({ key, title, width }) => ({ key, title, width })), [
    { key: 'from', title: 'Source', width: 84 },
  ]);
  const layout = script.keptLayout({
    columns: [{ key: 'from', hidden: true }, { key: 'done' }, { key: 'source', pin: 'right' }],
    sort: [{ key: 'from', dir: 'desc' }], group: 'from',
  });
  assert.deepEqual(layout, { columns: [{ key: 'done' }, { key: 'from', width: 84, pin: 'right' }], sort: [{ key: 'from', dir: 'desc' }], group: 'from', filters: [] });
  const from = { key: 'from', pin: 'left' };
  const source = { key: 'source', width: 91, pin: 'right' };
  const wait = { key: 'wait' };
  const clean = (columns: View['columns'], narrow = false) => script.keptLayout({ columns }, undefined, undefined, narrow)!.columns;
  assert.deepEqual(clean([from, wait]), [{ ...from, width: 112 }, wait]);
  assert.deepEqual(clean([wait, source]), [wait, { ...source, key: 'from' }]);
  assert.deepEqual(clean([from, wait, source]), [wait, { ...source, key: 'from' }]);
  assert.deepEqual(clean([source, wait, from]), [{ ...source, key: 'from' }, wait]);
  assert.deepEqual(clean([from, wait, { ...source, hidden: true }]), [{ ...from, width: 112 }, wait]);
  assert.deepEqual(clean([{ ...from, hidden: true }, wait, { ...source, hidden: true }]), [wait, { ...source, key: 'from', hidden: true }]);
  assert.deepEqual(clean([from, wait, source], true), [{ key: 'from' }, wait]);
  assert.deepEqual(clean([source, wait, { ...from, hidden: true }], true), [{ key: 'from' }, wait]);
  assert.deepEqual(clean([{ ...from, hidden: true }, wait, { ...source, hidden: true }], true), [{ key: 'from', hidden: true }, wait]);
  assert.deepEqual(clean([wait]), [wait]);
});

test('Source names keep the channel, mailbox and capture line distinct', () => {
  const who = matter('m-source');
  const seen = {
    labels: new Map([['acc1', 'Invoices'], ['acc2', 'Invoices']]),
    mailboxAddresses: new Map([['acc1', 'orders@example.test'], ['acc2', 'receipts@example.test']]),
    lineLabels: new Map([['line1', 'Dispatch']]),
  };
  const origin = (kind: string, account: string) => script.rowWords(who, { since: daysBefore(1), from: { kind, account }, person: null }, seen).source?.name;
  assert.deepEqual([origin('mail', 'acc1'), origin('mail', 'acc2'), origin('text', 'line1'), origin('call', 'line1')], [
    'Gmail, Invoices (orders@example.test)', 'Gmail, Invoices (receipts@example.test)', 'Text, Dispatch', 'Call, Dispatch',
  ]);
  assert.equal(script.rowControls(script.rowWords(who)).source, null);
});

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

// The time now for these tests, in the person's own time: the morning of 29
// November 2026. Each matter's wait is counted from a time written the same way.
const NOW = new Date(2026, 10, 29, 10);
const daysBefore = (days: number, hour = 9): string => new Date(2026, 10, 29 - days, hour).toISOString();
const SEEN: Seen = { now: NOW, labels: new Map([['acc1', 'Work'], ['acc2', 'Home']]) };

// A made-up answer of brief_list: three kinds, each in the order it gave, and
// the line beside each matter.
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
  lines: {
    m1: { since: daysBefore(9), from: { kind: 'mail', account: 'acc1' }, person: null },
    m2: { since: daysBefore(1, 22), from: { kind: 'mail', account: 'acc2' }, person: { id: 'p1', name: 'Ada Okonkwo', state: 'active', more: 1 } },
    d1: { since: daysBefore(0, 7), from: { kind: 'text', account: 'phone1' }, person: { id: 'p2', name: 'Ines Varga', state: 'proposed', more: 0 } },
    r1: { since: daysBefore(30), from: null, person: null },
  },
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

test("each row's words: the title with the next action under it, who it is with, where it came from, its wait, the timing or due date, who owes it, and the lane", () => {
  const rows = script.briefRows(ANSWER, SEEN);
  assert.deepEqual(rows.money![0], {
    id: 'm1',
    title: 'Brightwater Timber invoice 77',
    next: 'Pay the invoice',
    person: '',
    personName: '',
    proposed: false,
    from: 'Mail · Work',
    source: { kind: 'mail', name: 'Gmail, Work' },
    wait: '9 days',
    since: ANSWER.lines.m1.since,
    timing: 'by Friday',
    owes: 'you',
    lane: 'Job 12',
    narrow: '9 days · Job 12 · Mail · Work',
    main: 'reply',
    fields: {},
  });
  assert.deepEqual(rows.money![1]!.owes, 'waiting on Ada Okonkwo');
  // Who it is with is the matter's person, with how many more; a proposed one is marked so.
  assert.deepEqual([rows.money![1]!.person, rows.money![1]!.personName, rows.money![1]!.proposed, rows.money![1]!.wait], ['Ada Okonkwo +1', 'Ada Okonkwo', false, '1 day']);
  assert.deepEqual([rows.do![0]!.person, rows.do![0]!.proposed, rows.do![0]!.from, rows.do![0]!.wait], ['Ines Varga', true, 'Text', 'Today']);
  // A matter with no line from brief_list shows none of those, and no mark in their place.
  assert.deepEqual([rows.reply![0]!.from, rows.reply![0]!.person, rows.reply![0]!.wait], ['', '', '30 days']);
  const bare = script.rowWords(matter('x'));
  assert.deepEqual([bare.person, bare.from, bare.wait, bare.since], ['', '', '', '']);
  // The due date the person set is shown in place of the timing, read the way a timing is.
  assert.match(rows.do![0]!.timing, /^due /);
  assert.notEqual(rows.do![0]!.timing, 'soon');
  // An empty part is left out, never shown as a mark.
  assert.deepEqual([rows.reply![0]!.next, rows.reply![0]!.timing, rows.reply![0]!.narrow, rows.reply![0]!.main], ['', '', '30 days · Work', null]);
  assert.equal(script.rowWords(matter('x')).narrow, 'Work');
  assert.equal(script.rowWords(matter('x', { lane: 'home-office' })).lane, 'Home office');
});

test("each row's controls: its one main action when it has one, then Done and Source", () => {
  const [first, second] = script.briefRows(ANSWER).money!;
  assert.deepEqual(script.rowControls(first!), {
    main: { text: 'Reply', href: '#/matter/m1?from=reply' },
    done: { text: 'Done', label: 'Done: Brightwater Timber invoice 77' },
    source: { kind: 'mail', label: 'Source for Brightwater Timber invoice 77: Gmail, Acc1', href: '#/matter/m1?at=messages' },
  });
  assert.deepEqual(script.rowControls(second!).main, { text: 'Contact', href: '#/matter/m2?from=contact' });
  assert.deepEqual(script.rowControls(script.briefRows(ANSWER).do![0]!).main, { text: 'Schedule', href: '#/matter/d1?from=schedule' });
  assert.equal(script.rowControls(script.briefRows(ANSWER).reply![0]!).main, null);
  // A matter with an event proposal waiting on it has Calendar in its main
  // action's place, which opens the proposal beside the matter. A matter with
  // none keeps its own main action, and its words carry no proposal.
  const proposal = 'ab'.repeat(16);
  const proposed = script.briefRows(ANSWER, { calendar: new Map([['d1', proposal]]) });
  assert.deepEqual(script.rowControls(proposed.do![0]!).main, { text: 'Calendar', href: `#/matter/d1?calendar=${proposal}` });
  assert.deepEqual(script.rowControls(proposed.reply![0]!).main, null);
  assert.equal(Object.hasOwn(script.briefRows(ANSWER).do![0]!, 'calendar'), false);
  // A main action the screen does not know is no button at all.
  assert.equal(script.rowWords(matter('x', { main_action: 'toString' })).main, null);
  // The script builds one row's cells: every control is named here, and no
  // other way to act on a matter, or on several at once, is added.
  const cells = source.slice(source.indexOf('function rowNodes('), source.indexOf('function gridRow('));
  const next = source.slice(source.indexOf('function drawBriefNext('), source.indexOf('function updateBriefCalendar('));
  assert.deepEqual(Array.from(cells.matchAll(/^ {4}([a-z]+): \[/gm), ([, key]) => key), ['matter', 'person', 'wait', 'lane', 'timing', 'owes', 'next', 'done', 'from']);
  assert.deepEqual(Array.from((cells + next).matchAll(/el\('(button|a)'/g), ([, tag]) => tag), ['a', 'a', 'a']);
  assert.equal([...cells.matchAll(/\bdrawBriefNext\(/g)].length, 1);
  assert.equal([...cells.matchAll(/\bdoneButton\(/g)].length, 1);
  const done = source.slice(source.indexOf('function doneButton('), source.indexOf('function doneControls('));
  assert.deepEqual(Array.from(done.matchAll(/el\('(button|a)'/g), ([, tag]) => tag), ['button']);
  assert.equal(/selectable|getSelected|selectRow/i.test(source), false, 'no row is selected for acting on several at once');
});

test('a narrow row: the matter on the first line; its wait, who it is with, the lane and where it came from on the second; Done at the right end', () => {
  const view = script.defaultView('narrow', 356);
  const others = ['person', 'wait', 'lane', 'timing', 'owes', 'next'];
  assert.deepEqual(view, { columns: [{ key: 'matter', width: 356 - script.DONE_WIDTH - 84 - 2 }, { key: 'from' }, ...others.map((key) => ({ key, hidden: true })), { key: 'done', width: script.DONE_WIDTH }], sort: [], group: '' });
  assert.equal(script.DONE_WIDTH, 104);
  // A very narrow screen still gives the matter its least width.
  assert.equal(script.defaultView('narrow', 200).columns[0]!.width, 128);
  const line: Line = { since: daysBefore(3), from: { kind: 'mail', account: 'acc2' }, person: { id: 'p9', name: 'Corrin Halloran', state: 'active', more: 0 } };
  const words = script.rowWords(matter('m9', { title: 'Order the Halloran flashing', timing: 'tomorrow', owed_by: 'Corrin Supply', lane: 'job-7', main_action: 'contact' }), line, SEEN);
  assert.deepEqual([words.title, words.narrow, script.rowControls(words).done], ['Order the Halloran flashing', '3 days · Corrin Halloran · Job 7 · Mail · Home', { text: 'Done', label: 'Done: Order the Halloran flashing' }]);
  // When the mailbox's label reads the same as the lane, the line says it once.
  const work = script.rowWords(matter('m8', { title: 'Brannock Stone invoice 318', lane: 'work' }), { since: daysBefore(0, 7), from: { kind: 'mail', account: 'acc1' }, person: null }, SEEN);
  assert.equal(work.narrow, 'Today · Work · Mail');
  assert.equal(work.from, 'Mail · Work', 'the From column still names the mailbox');
  // With one mailbox, where it came from is the kind alone.
  assert.equal(script.rowWords(matter('m9', { lane: 'job-7' }), line, { now: NOW, labels: new Map([['acc2', 'Home']]) }).narrow, '3 days · Corrin Halloran · Job 7 · Mail');
  // The matter's cell holds both second lines; the stylesheet shows the
  // next action on a wide screen and the narrow line on a narrow one.
  assert.match(css, /@media \(max-width: 600px\) \{\s+\.row-next \{\s+display: none;\s+\}\s+\.row-narrow \{\s+display: block;/);
  assert.match(css, /\.row-narrow \{\s+display: none;\s+\}/);
  // Done sits at the right end of its cell there, in a quiet box of its own.
  assert.match(css, /\.cell-next,\s+\.cell-done \{\s+justify-content: flex-end;\s+width: 100%;\s+\}\s+\.cell-done \.button-plain \{\s+border-color: var\(--borderColor-muted\);/);
});

test('a narrow row is never wider than its grid: the screen sets every width, the matter takes what the other chosen columns leave, the last of them gives way while the matter would have less than its least, Done is always last at its own width, and a layout kept before Done was in the row becomes the matter and Done', () => {
  const phone = script.phoneColumns(script.GRID_COLUMNS);
  const shown = (view: View): View['columns'] => view.columns.filter((column) => column.hidden !== true);
  // A column the grid is given with no width has its column's, as the
  // component reads it, and none is drawn narrower than 80 px.
  const widthOf = (column: View['columns'][number]): number => Math.max(80, column.width ?? phone.find((one) => one.key === column.key)!.width);
  const across = (view: View): number => shown(view).reduce((sum, column) => sum + widthOf(column), 0);
  // The columns a layout does not name: the fit names them after the ones it
  // does, not chosen, in the grid's own order, and Done after them all. So
  // the component has none to add after Done, and in the order its move
  // buttons work on, Done is last.
  const rest = (...named: string[]): View['columns'] => phone.filter((column) => column.key !== 'done' && !named.includes(column.key)).map((column) => ({ key: column.key, hidden: true }));
  assert.deepEqual(rest('matter').map((column) => column.key), ['person', 'wait', 'lane', 'timing', 'owes', 'next', 'from']);

  // The grid's columns on a phone: the matter and Done cannot be hidden, and
  // every other column has a phone's width. A wide screen's are as they were.
  assert.deepEqual(phone.filter((column) => column.required === true).map((column) => column.key), ['matter', 'done']);
  assert.deepEqual(phone.filter((column) => column.required !== true).map((column) => [column.key, column.width]), [['person', 88], ['wait', 80], ['lane', 88], ['timing', 88], ['owes', 88], ['next', 88], ['from', 84]]);
  assert.equal(script.GRID_COLUMNS.find((column) => column.key === 'person')!.width, 136);
  assert.deepEqual([script.DONE_WIDTH, script.MATTER_LEAST, script.PHONE_WIDTH], [104, 128, 88]);

  // The rooms a grid has at 390 and 360 px, without and with the page's own
  // scrollbar, which comes once the rows are drawn and takes 15 px.
  for (const room of [356, 341, 326, 311]) {
    assert.equal(across(script.defaultView('narrow', room, phone)), room - 2, `the first layout fits a room of ${room} px`);
  }
  // A room a whole pixel is read for can be a fraction narrower: two pixels spare.
  assert.equal(script.fitNarrow(script.PHONE_FIRST, 340.6, phone).columns[0]!.width, 340 - 104 - 84 - 2);
  assert.deepEqual([341, 326, 311].map((room) => script.narrowFit(script.PHONE_FIRST, room, phone).gave), [[], [], ['from']]);

  // Person chosen: it is 88 px on a phone, and fits beside the matter and
  // Done on a phone 360 px wide. In 311 px, that phone with a scrollbar that
  // takes room, the matter would have 117 px, so Person gives way.
  const person = { columns: [{ key: 'matter' }, { key: 'person' }], sort: [{ key: 'wait', dir: 'desc' }], group: 'lane' };
  assert.deepEqual([356, 341, 326, 311].map((room) => [script.narrowFit(person, room, phone).gave.length, shown(script.narrowFit(person, room, phone).layout)[0]!.width]), [[0, 162], [0, 147], [0, 132], [1, 205]]);
  assert.deepEqual(script.narrowFit(person, 341, phone).layout.columns, [{ key: 'matter', width: 147 }, { key: 'person' }, ...rest('matter', 'person'), { key: 'done', width: 104 }]);
  const tight = script.narrowFit(person, 311, phone);
  assert.deepEqual(tight.gave, ['person']);
  assert.deepEqual(tight.layout.columns, [{ key: 'matter', width: 205 }, { key: 'person', hidden: true }, ...rest('matter', 'person'), { key: 'done', width: 104 }]);
  assert.deepEqual([tight.layout.sort, tight.layout.group], [person.sort, person.group], 'its sort and grouping are kept');
  assert.deepEqual(person.columns, [{ key: 'matter' }, { key: 'person' }], 'the kept layout itself is not changed');

  // Whatever a layout says of a width or a pin, a phone takes neither: here
  // Person at 136 px and pinned right, and the matter pinned left, as kept
  // before the screen set them, in 341 px of room. Person is 88 px and
  // before Done, with no pin on any column.
  const said = script.narrowFit({ columns: [{ key: 'matter', width: 999, pin: 'left' }, { key: 'person', width: 136, pin: 'right' }], sort: [], group: '' }, 341, phone);
  assert.deepEqual([said.gave, said.layout.columns], [[], [{ key: 'matter', width: 147 }, { key: 'person' }, ...rest('matter', 'person'), { key: 'done', width: 104 }]]);

  // More columns than fit: they give way from the last, in the person's order.
  const many = { columns: [{ key: 'matter' }, { key: 'person' }, { key: 'lane' }, { key: 'owes', hidden: true }, { key: 'wait' }], sort: [], group: '' };
  assert.deepEqual(script.narrowFit(many, 480, phone).gave, ['wait']);
  assert.deepEqual(shown(script.narrowFit(many, 480, phone).layout), [{ key: 'matter', width: 480 - 2 - 104 - 88 - 88 }, { key: 'person' }, { key: 'lane' }, { key: 'done', width: 104 }]);
  assert.deepEqual(script.narrowFit(many, 356, phone).gave, ['lane', 'wait']);
  assert.deepEqual(script.narrowFit(many, 311, phone).gave, ['person', 'lane', 'wait']);
  // No room from 234 px up leaves any of these layouts wider than the room.
  for (const layout of [script.PHONE_FIRST, person, many]) {
    for (let room = 234; room <= 600; room += 1) {
      const fitted = script.narrowFit(layout, room, phone).layout;
      assert.ok(across(fitted) <= room - 2 && shown(fitted)[0]!.width! >= 128, `${JSON.stringify(layout.columns)} in ${room} px`);
    }
  }

  // The person's order is kept: the matter may come after another column.
  assert.deepEqual(script.narrowFit({ columns: [{ key: 'wait' }, { key: 'matter' }], sort: [], group: '' }, 356, phone).layout.columns, [{ key: 'wait' }, { key: 'matter', width: 356 - 2 - 104 - 80 }, ...rest('wait', 'matter'), { key: 'done', width: 104 }]);
  // Whatever a layout says of Done or of the matter, Done is last, at its own
  // width, and both are shown.
  const both = script.narrowFit({ columns: [{ key: 'done', width: 60, hidden: true, pin: 'left' }, { key: 'lane', hidden: true }, { key: 'matter', width: 999, hidden: true }], sort: [], group: '' }, 356, phone).layout;
  assert.deepEqual(both.columns, [{ key: 'lane', hidden: true }, { key: 'matter', width: 250 }, ...rest('lane', 'matter'), { key: 'done', width: 104 }]);
  assert.deepEqual(script.narrowFit({ columns: [{ key: 'lane' }], sort: [], group: '' }, 356, phone).layout.columns, [{ key: 'matter', width: 162 }, { key: 'lane' }, ...rest('matter', 'lane'), { key: 'done', width: 104 }]);
  // Every fitted layout names every column of the grid once, Done last,
  // whatever the layout it was made from named: the grid's own fields too.
  const withField = [...phone.slice(0, 3), { key: 'f-0123456789abcdef', title: 'Budget', width: 88 }, ...phone.slice(3)] as typeof phone;
  const doneFirst: View = { columns: [{ key: 'done' }, { key: 'source' }], sort: [], group: '' };
  const cases: [View, typeof phone][] = [[script.PHONE_FIRST, phone], [person, phone], [many, phone], [doneFirst, phone], [person, withField]];
  for (const [layout, columns] of cases) {
    const keys = script.narrowFit(layout, 356, columns).layout.columns.map((column) => column.key);
    assert.deepEqual([...keys].sort(), columns.map((column) => column.key).sort(), 'every column, once');
    assert.equal(keys.at(-1), 'done', 'Done is last');
  }
  // Fitting what was fitted changes nothing.
  assert.deepEqual(script.narrowFit(tight.layout, 311, phone).layout, tight.layout);

  // Kept before Done was in the row: the matter and its main action, with
  // Done hidden as the component wrote it, or not listed at all.
  const before = { columns: [{ key: 'matter', width: 242 }, { key: 'next', width: 112 }, { key: 'person', hidden: true }, { key: 'done', width: 80, hidden: true }, { key: 'source', hidden: true }], sort: [{ key: 'lane', dir: 'asc' }], group: 'owes' };
  const moved = script.fitNarrow(before, 356, phone);
  assert.deepEqual(shown(moved), [{ key: 'matter', width: 250 }, { key: 'done', width: 104 }]);
  assert.deepEqual(moved.columns.find((column) => column.key === 'next'), { key: 'next', hidden: true });
  assert.deepEqual([moved.sort, moved.group], [before.sort, before.group]);
  assert.deepEqual(shown(script.fitNarrow({ columns: [{ key: 'matter', width: 242 }, { key: 'next', width: 112 }], sort: [], group: '' }, 356, phone)), [{ key: 'matter', width: 250 }, { key: 'done', width: 104 }]);
  // Kept since: the main action chosen beside the matter stays.
  assert.deepEqual(shown(script.fitNarrow({ columns: [{ key: 'matter' }, { key: 'next' }], sort: [], group: '' }, 356, phone)).map((column) => column.key), ['matter', 'next', 'done']);
  assert.deepEqual(shown(script.fitNarrow({ columns: [{ key: 'matter', width: 162 }, { key: 'next' }, { key: 'done', width: 104 }], sort: [], group: '' }, 356, phone)).map((column) => column.key), ['matter', 'next', 'done']);
});

test("what is kept of a phone's layout is which columns are chosen and their order: nothing of Done, no width and no pin, and a column that gave way still chosen unless it is the one just un-chosen", () => {
  const phone = script.phoneColumns(script.GRID_COLUMNS);
  const person = { columns: [{ key: 'matter' }, { key: 'person' }], sort: [{ key: 'wait', dir: 'desc' }], group: 'lane' };
  const tight = script.narrowFit(person, 311, phone);
  // The grid holds the fitted layout, Person hidden in it, and every other
  // column named, not chosen. What is kept of it chooses what was chosen
  // before, in the same order: the fit chose nothing and un-chose nothing.
  const rest = phone.filter((column) => !['matter', 'person', 'done'].includes(column.key)).map((column) => ({ key: column.key, hidden: true }));
  const kept = { ...person, columns: [...person.columns, ...rest] };
  assert.deepEqual(script.phoneKept(tight.layout, tight.gave), kept);
  // A sort made while Person is not shown keeps Person chosen.
  assert.deepEqual(script.phoneKept({ ...tight.layout, sort: [{ key: 'matter', dir: 'asc' }] }, tight.gave), { ...kept, sort: [{ key: 'matter', dir: 'asc' }] });
  // Un-chosen by the person just now, it is kept hidden: the grid's layout
  // says the same of it either way, so the screen is told which it was.
  assert.deepEqual(script.phoneKept(tight.layout, tight.gave, 'person').columns, [{ key: 'matter' }, { key: 'person', hidden: true }, ...rest]);
  // Another column un-chosen leaves the one that gave way chosen.
  assert.deepEqual(script.phoneKept(tight.layout, tight.gave, 'lane').columns, [{ key: 'matter' }, { key: 'person' }, ...rest]);
  // A column the person hid stays hidden, and their order is the grid's.
  assert.deepEqual(script.phoneKept({ columns: [{ key: 'wait', width: 84 }, { key: 'matter', width: 250 }, { key: 'lane', width: 90, hidden: true }, { key: 'done', width: 104 }], sort: [], group: '' }).columns, [{ key: 'wait' }, { key: 'matter' }, { key: 'lane', hidden: true }]);
  // The grid's layout after a width typed and a pin picked for Person, and
  // Done moved first and resized: none of it is kept.
  const edited = script.phoneKept({ columns: [{ key: 'done', width: 60, pin: 'left' }, { key: 'matter', width: 147, pin: 'left' }, { key: 'person', width: 136, pin: 'right' }, { key: 'lane', width: 60, hidden: true }], sort: [], group: '' });
  assert.deepEqual(edited.columns, [{ key: 'matter' }, { key: 'person' }, { key: 'lane', hidden: true }]);
  const written = JSON.stringify(script.keptLayout(edited, phone));
  assert.deepEqual(['done', 'width', 'pin'].filter((word) => written.includes(word)), []);
  // The matter is always chosen.
  assert.deepEqual(script.phoneKept({ columns: [{ key: 'matter', hidden: true }], sort: [], group: '' }).columns, [{ key: 'matter' }]);

  // The line beside the filter names the columns that gave way, and the
  // Columns menu says in one line what a phone's does not offer.
  assert.equal(script.fitLine([]), '');
  assert.equal(script.fitLine(['Person', 'Lane']), 'Not shown at this width: Person, Lane');
  assert.equal(script.toolsLine(11, 11, []), '');
  assert.equal(script.toolsLine(3, 11, []), 'Showing 3 of 11');
  assert.equal(script.toolsLine(3, 11, ['Person']), 'Showing 3 of 11 · Not shown at this width: Person');
  assert.equal(script.toolsLine(11, 11, ['Person']), 'Not shown at this width: Person');
  assert.equal(script.toolsLine(3, 11, ['Person'], true), 'Showing 3 of 11 · Source is in Matter at this width · Not shown at this width: Person');
  assert.equal(script.PHONE_MENU_NOTE, 'On a phone the screen sets the widths and pins.');

  // The running screen keeps a phone's layout through phoneKept, hands the
  // grid the kept one fitted, and asks the browser to tell it of each change
  // of the room the grid has, of the component's controls, and of each box
  // of the Columns menu, before the component hears of that. What it then
  // does is in `brief-page.test.ts`.
  const store = source.slice(source.indexOf('function layoutStore('), source.indexOf('function screenIs('));
  assert.ok(store.includes('const kept = keptLayout(layout === null || !narrow ? layout : phoneKept(layout), columns, groups, narrow);'), 'every narrow layout written is the kept form');
  assert.ok(store.includes('return kept === null || !narrow ? kept : narrowFit(kept, room, columns).layout;'), 'a kept narrow layout is handed fitted');
  assert.ok(store.includes("store.keep(layout === null ? null : phoneKept(layout, gave, touched?.chosen === false ? touched.key : null));"), 'the first layout is kept as nothing, with nothing carried over');
  assert.ok(source.includes("new window.ResizeObserver(fitGridToRoom).observe(document.querySelector('[data-kinds]'));"), 'the room the grid has is watched');
  assert.ok(source.includes("new window.MutationObserver(trimColumnsMenu).observe(document.querySelector('[data-view=\"brief\"] [data-grid-toolbar]'), { childList: true, subtree: true });"), "the component's controls are watched");
  assert.ok(source.includes("document.querySelector('[data-view=\"brief\"] [data-grid-toolbar]').addEventListener('change', columnTouched, true);"), 'a box of the Columns menu is heard before the component hears it');
});

test("the grid's columns and groups, and how it opens on a wide screen", () => {
  assert.deepEqual(
    script.GRID_COLUMNS.map((column) => [column.key, column.title, column.sortable !== false]),
    [
      ['matter', 'Matter', true],
      ['person', 'Person', true],
      ['wait', 'Wait', true],
      ['lane', 'Lane', true],
      ['timing', 'Timing', false],
      ['owes', 'Owes', true],
      ['next', 'Next step', false],
      ['done', 'Done', false],
      ['from', 'Source', true],
    ],
  );
  // Every column says what it shows, as the component asks.
  for (const column of script.GRID_COLUMNS) {
    assert.ok(column.binding.summary.length > 0, column.key);
  }
  assert.deepEqual(script.GRID_GROUPS.map((group) => [group.key, group.empty]), [['lane', 'No lane'], ['owes', 'No one'], ['person', 'No one'], ['from', 'Not recorded']]);
  const wide = script.defaultView('wide', 1200);
  assert.deepEqual(wide.columns.map((column) => column.key), ['matter', 'person', 'wait', 'lane', 'timing', 'owes', 'next', 'done', 'from']);
  // The matter is pinned at the left, Done and Source at the right, so with a
  // matter open beside the grid they stay whole while the rest scrolls.
  assert.deepEqual(wide.columns.filter((column) => column.pin !== undefined).map((column) => [column.key, column.pin]), [['matter', 'left'], ['done', 'right'], ['from', 'right']]);
  assert.deepEqual(script.WIDE_PINS, { matter: 'left', done: 'right', from: 'right' });
  // With nothing open, the first widths fit the room the grid has on a
  // screen 1440 px wide, so nothing scrolls. That room is worked out from the
  // stylesheet: the screen, less the navigation column beside the grid, the
  // page's padding at either side, the browser's scrollbar (15 px, measured in
  // a browser) and the ruled block's border at either side (1 px each). A
  // change to the column's width or the padding that WIDE_ROOM does not follow
  // fails here.
  const px = (value: string): number => {
    const sized = /^var\(--base-size-(\d+)\)$/.exec(value) ?? /^calc\(var\(--base-size-(\d+)\) \* (\d+)\)$/.exec(value);
    assert.ok(sized, `a size this test can read: ${value}`);
    return Number(sized[1]) * Number(sized[2] ?? 1);
  };
  const plain = cssRules(css).filter((rule) => rule.media === '');
  const sidebar = px(plain.find((rule) => rule.selectors.includes(':root') && rule.declarations.has('--sidebar-width'))!.declarations.get('--sidebar-width')!);
  const wideBody = cssRules(css).find((rule) => rule.media === '(min-width: 1000px)' && rule.selectors.includes('body'))!;
  assert.equal(wideBody.declarations.get('grid-template-columns'), 'var(--sidebar-width) minmax(0, 1fr)', 'the column beside the grid is the sidebar width');
  const padding = px(plain.find((rule) => rule.selectors.includes('main'))!.declarations.get('padding')!.split(' ')[1]!);
  assert.equal(script.WIDE_ROOM, 1440 - sidebar - 2 * padding - 15 - 2, 'WIDE_ROOM is the room the stylesheet leaves the grid at 1440 px');
  assert.ok(wide.columns.reduce((sum, column) => sum + column.width!, 0) <= script.WIDE_ROOM, 'the first widths fit at 1440 px');
  // Pins are kept for a device, as a layout the person makes keeps them.
  assert.deepEqual(script.keptLayout(wide)!.columns, wide.columns);
  // It opens in the order brief_list gave, with no sort and no grouping.
  assert.deepEqual([wide.sort, wide.group], [[], '']);
  // A row sorts and groups by its own words: who it is with by the person's
  // name alone, and its wait by the time the Brief orders it by.
  const rows = script.briefRows(ANSWER, SEEN);
  const words = rows.money![1]!;
  assert.deepEqual(script.gridValues(words), {
    matter: 'Deposit for the Okonkwo shed',
    person: 'Ada Okonkwo',
    from: 'Mail · Home',
    wait: ANSWER.lines.m2.since,
    lane: 'Work',
    timing: 'this week',
    owes: 'waiting on Ada Okonkwo',
  });
  // Sorted by Wait, longest waiting first, the rows come in brief_list's own order.
  const all = Object.values(rows).flat();
  const byWait = [...all].sort((a, b) => (script.gridValues(a).wait! < script.gridValues(b).wait! ? -1 : 1)).map((row) => row.id);
  assert.deepEqual(byWait, ['r1', 'm1', 'm2', 'd1']);
  assert.deepEqual(
    Object.entries(ANSWER.lines).sort(([, a], [, b]) => (a.since < b.since ? -1 : 1)).map(([id]) => id),
    byWait,
  );
});

test("a matter's wait is counted in whole days of the person's own calendar, across a month's end and a change of clocks", () => {
  const was = process.env.TZ;
  try {
    for (const zone of ['America/New_York', 'Europe/London', 'Australia/Sydney', 'UTC']) {
      process.env.TZ = zone;
      const at = (year: number, month: number, day: number, hour: number, minute = 0): Date => new Date(year, month, day, hour, minute);
      // The same day, however early it began: today.
      assert.equal(script.waitWords(at(2026, 10, 29, 0, 1).toISOString(), at(2026, 10, 29, 23, 59)), 'Today', zone);
      // Late one evening, read early the next morning: one day.
      assert.equal(script.waitWords(at(2026, 10, 28, 23, 50).toISOString(), at(2026, 10, 29, 0, 10)), '1 day', zone);
      // Across the end of a month and a year.
      assert.equal(script.waitWords(at(2026, 9, 30, 12).toISOString(), at(2026, 10, 2, 8)), '3 days', zone);
      assert.equal(script.waitWords(at(2026, 11, 31, 18).toISOString(), at(2027, 0, 1, 6)), '1 day', zone);
      // Across a change of clocks in spring and in autumn, in either half of the world.
      for (const [from, to, days] of [
        [at(2026, 2, 7, 12), at(2026, 2, 9, 12), '2 days'],
        [at(2026, 2, 28, 0, 30), at(2026, 2, 30, 0, 30), '2 days'],
        [at(2026, 9, 31, 23), at(2026, 10, 2, 1), '2 days'],
        [at(2026, 3, 4, 1), at(2026, 3, 6, 23), '2 days'],
        [at(2026, 9, 3, 1), at(2026, 9, 5, 23), '2 days'],
      ] as const) {
        assert.equal(script.waitWords(from.toISOString(), to), days, `${zone}: ${from.toISOString()} to ${to.toISOString()}`);
      }
      // A time still to come, such as a snooze's, has waited no time yet.
      assert.equal(script.waitWords(at(2026, 11, 2, 8).toISOString(), at(2026, 10, 29, 10)), 'Today', zone);
    }
    // The zones were really changed: New York's clocks moved on 8 March 2026.
    process.env.TZ = 'America/New_York';
    assert.notEqual(new Date(2026, 2, 7, 12).getTimezoneOffset(), new Date(2026, 2, 9, 12).getTimezoneOffset());
  } finally {
    if (was === undefined) {
      delete process.env.TZ;
    } else {
      process.env.TZ = was;
    }
  }
  assert.equal(script.waitWords('not a time', NOW), '');
});

test('where a matter came from is its kind, with the mailbox when there is more than one, and nothing when nothing is known', () => {
  const two = new Map([['acc1', 'Work'], ['acc2', 'Home']]);
  // Beside a lane that reads the same, the mailbox is not named again.
  assert.equal(script.fromWords({ kind: 'mail', account: 'acc1' }, two, 'Work'), 'Mail');
  assert.equal(script.fromWords({ kind: 'mail', account: 'acc1' }, two, 'Home'), 'Mail · Work');
  assert.equal(script.fromWords({ kind: 'mail', account: 'acc1' }, two), 'Mail · Work');
  assert.equal(script.fromWords({ kind: 'mail', account: 'acc1' }, new Map([['acc1', 'Work']])), 'Mail');
  assert.equal(script.fromWords({ kind: 'mail', account: 'acc1' }), 'Mail');
  // A mailbox the list does not name is shown by its ID, with a capital.
  assert.equal(script.fromWords({ kind: 'mail', account: 'acc9' }, two), 'Mail · Acc9');
  assert.equal(script.fromWords({ kind: 'text', account: 'phone1' }, two), 'Text');
  assert.equal(script.fromWords({ kind: 'call', account: 'phone1' }, two), 'Call');
  assert.equal(script.fromWords(null, two), '');
  assert.equal(script.fromWords({ kind: 'toString', account: 'acc1' }, two), '');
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
  const waiting = script.rowWords(
    matter('h2', { state: 'waiting', next_action: '<i>Call back</i>', lane: 'work' }),
    null,
    { now: NOW, waitingFollowups: { h2: { person: 'p1', name: '<script>x</script>', check_back: '2026-11-30' } } },
  );
  const checkBackDay = new Date(2026, 10, 30).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  assert.equal(waiting.followup, `Check-back ${checkBackDay} · <script>x</script>`);
  assert.equal(waiting.next, '<i>Call back</i>');
  assert.equal(waiting.narrow, `Check-back ${checkBackDay} · <script>x</script> · Work`);
  // Every word in a cell is set with `text:`, which sets textContent.
  const cells = source.slice(source.indexOf('function rowNodes('), source.indexOf('function gridRow('));
  assert.ok(cells.includes("const followupAndAction = [words.followup, words.next].filter(Boolean).join(' · ');"), 'words.followup and words.next combine into followupAndAction');
  for (const word of ['words.title', 'followupAndAction', 'words.narrow', 'words.person', 'words.wait', 'words.lane', 'words.timing', 'words.owes']) {
    assert.ok(cells.includes(`text: ${word} `) || cells.includes(`text: ${word})`) || cells.includes(`text: ${word} }`), `${word} is set as text`);
  }
  assert.ok(source.includes("el('p', { text: checkBackWords(got.waiting_followup) })"), 'matter check-back line is set as text');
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
  // The grid is made in that mode, as one grid with a table of its own for each kind.
  const made = source.slice(source.indexOf('made = window.DilliGrid.create(document, {'), source.indexOf('mounted = (await within(made.mount('));
  assert.ok(made.includes('presentation: true,'));
  assert.ok(made.includes('sections: KIND_ORDER.map((kind) => ({ name: kind, placeholder: \'\' })),'));
  assert.equal(/createSheet|sheetContract|transport|path:/.test(made), false);
  // A phone's Columns menu is trimmed of Done's row, and the grid is fitted
  // when its columns change. That relies on these: each row of the menu is
  // marked with its column's key and holds a named ordering grip, checkbox,
  // label and pin control. Required columns cannot be unticked, the menu
  // stays open across a refit, and a column's default minimum is 80 px.
  assert.ok(component.includes("var row = el('div', null, 'dg-col-row'); row.setAttribute('data-grid-col', c.key);"));
  assert.ok(component.includes("var grip = el('button', null, 'dg-col-grip');"));
  assert.ok(component.includes("grip.setAttribute('aria-label', 'Move ' + name);"));
  assert.ok(component.includes("var pin = el('button', null, 'dg-col-pin');"));
  assert.ok(component.includes('row.append(grip, show, label, pin);'));
  assert.ok(component.includes("show.disabled = REQUIRED.indexOf(c.key) >= 0;"));
  assert.ok(component.includes("var REQUIRED = legacy ? ['task', 'contact'] : o.columns.filter(function (c) { return c.required || c.key === TREE; })"));
  assert.ok(component.includes('o.menuOpen = o.menuOpen || {};') && component.includes('if (o.menuOpen[attr]) d.open = true;'));
  assert.ok(component.includes('var min = m && m.minWidth || 80;'));
  assert.ok(component.includes('var size = widthSpec(c, small);'));
  assert.ok(component.includes('width: size.width, minWidth: size.min,'));
  assert.ok(made.includes('menuOpen: grid.menus,'));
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
  assert.ok(store.includes('const kept = keptLayout(layout === null || !narrow ? layout : phoneKept(layout), columns, groups, narrow);'));
  assert.deepEqual(Array.from(store.matchAll(/setItem\(([^)]*)\)/g), ([, args]) => args), ['LAYOUT_KEY + mode, JSON.stringify(kept']);
  assert.equal(Array.from(source.matchAll(/localStorage/g)).length, Array.from(store.matchAll(/localStorage/g)).length, 'localStorage is used only there');
});

test('a matter opens beside the grid on a wide screen, and on its own page otherwise', () => {
  assert.deepEqual(script.viewsFor('/matter/m1', true), { brief: true, matter: false, mail: false, texts: false, calls: false, contacts: false, search: false, held: false, accounts: false, settings: false, start: false, projects: false, more: false });
  assert.deepEqual(script.viewsFor('/matter/m1', false), { brief: false, matter: true, mail: false, texts: false, calls: false, contacts: false, search: false, held: false, accounts: false, settings: false, start: false, projects: false, more: false });
  assert.deepEqual(script.viewsFor('/', false), { brief: true, matter: false, mail: false, texts: false, calls: false, contacts: false, search: false, held: false, accounts: false, settings: false, start: false, projects: false, more: false });
  // Mail is a view of its own, with a conversation open in it or not.
  for (const address of ['/mail', '/mail/thread/t1']) {
    assert.deepEqual(script.viewsFor(address, true), { brief: false, matter: false, mail: true, texts: false, calls: false, contacts: false, search: false, held: false, accounts: false, settings: false, start: false, projects: false, more: false }, address);
  }
  // Texts is a view of its own, with a conversation open in it or not.
  for (const address of ['/texts', '/texts/line-1/m1', '/texts/line-1/thread/t1']) {
    assert.deepEqual(script.viewsFor(address, true), { brief: false, matter: false, mail: false, texts: true, calls: false, contacts: false, search: false, held: false, accounts: false, settings: false, start: false, projects: false, more: false }, address);
  }
  // The walk is a view of its own, at each of its steps.
  for (const step of ['/start', '/start/mailbox', '/start/agent', '/start/lanes']) {
    assert.deepEqual(script.viewsFor(step, true), { brief: false, matter: false, mail: false, texts: false, calls: false, contacts: false, search: false, held: false, accounts: false, settings: false, start: true, projects: false, more: false }, step);
  }
  assert.equal(Object.values(script.viewsFor('/elsewhere', true)).some(Boolean), false);
  // Both are drawn by the one function, into the box it is given.
  assert.equal(Array.from(source.matchAll(/await renderMatter\(/g)).length, 2);
  assert.ok(source.includes("{ box: panel.querySelector('[data-panel-matter]'), state: panel.querySelector('[data-panel-state]'), used: views.brief },"));
  assert.ok(source.includes("{ box: document.querySelector('[data-matter]'), state: document.querySelector('[data-matter-state]'), used: views.matter },"));
  assert.match(source, /const box = boxes\[0\]\.box;[\s\S]*?await renderMatter\(open, params, box, boxes\[0\]\.state, [^;]+\);/);
  assert.match(source, /await renderMatter\(open, params, boxes\[1\]\.box, boxes\[1\]\.state, [^;]+\);/);
});

test("the page's rules do not loosen: _headers is as it was but for the frame the Mail tab needs and the page's own mark and manifest (frame-src, img-src and manifest-src, each 'self'), the page loads only files of this install, and the screen's own script never sets a style attribute, cssText or innerHTML", async () => {
  const headers = (await readFile(path.join(publicFolder, '_headers'), 'utf8')).replaceAll('\r\n', '\n');
  // The page's rule before the Mail tab, and after it: the one difference is
  // `frame-src 'self'`, so the page may show the locked frame and no other.
  const before = "  Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
  const after = "  Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; manifest-src 'self'; frame-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
  // The mark's own files add `img-src 'self'` and `manifest-src 'self'`: the page's mark, its tab icon and its manifest, all files of this install.
  assert.equal(after.replace(" frame-src 'self';", '').replace(" img-src 'self';", '').replace(" manifest-src 'self';", ''), before);
  // Each frame page detaches the page's rule and has its own, after the page's
  // rule, as Cloudflare's page on headers says a narrower rule must be.
  const frame = (pictures: string) =>
    `  Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src ${pictures}; base-uri 'none'; form-action 'none'; frame-ancestors 'self'; sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox`;
  assert.equal(
    headers,
    ['/*', after, '  X-Content-Type-Options: nosniff', '  Referrer-Policy: no-referrer', '  Cache-Control: no-cache', '/mail-frame', '  ! Content-Security-Policy', frame('data:'), '/mail-frame-pictures', '  ! Content-Security-Policy', frame('data: https:'), ''].join('\n'),
  );
  const page = await readFile(path.join(publicFolder, 'index.html'), 'utf8');
  const loaded = Array.from(page.matchAll(/<(?:script|link)\s[^>]*(?:src|href)="([^"]+)"/g), ([, address]) => address);
  assert.deepEqual(loaded, ['/icon-small.svg', '/favicon.ico', '/apple-touch-icon.png', '/manifest.webmanifest', '/grid/tabulator.min.css', '/grid/dilli-grid.css', '/app.css', '/calls.css', '/sms-composer.css', '/contacts.css', '/projects.css', '/calendar.css', '/grid/tabulator.min.js', '/grid/dilli-grid.browser.js', '/app.js']);
  assert.equal(/<style|\sstyle=/.test(page), false);
  const mailSource = await readFile(path.join(publicFolder, 'mail.js'), 'utf8');
  const callsSource = await readFile(path.join(publicFolder, 'calls.js'), 'utf8');
  const frameSource = await readFile(path.join(publicFolder, 'mail-frame.js'), 'utf8');
  for (const way of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'cssText', '.style.', '.style[', "'style'", '"style"', 'style:']) {
    assert.equal(callsSource.includes(way), false, 'calls.js uses ' + way);
    assert.equal(source.includes(way), false, `app.js uses ${way}`);
    assert.equal(mailSource.includes(way), false, `mail.js uses ${way}`);
  }
  // The frame's own script writes no HTML as text and sets no style: it
  // parses the mail and moves its nodes, in the frame, and only there.
  for (const way of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'cssText', 'eval(', 'Function(']) {
    assert.equal(frameSource.includes(way), false, `mail-frame.js uses ${way}`);
  }
});

test('the HTML of this part holds no script, style or handler of its own: every script is a file of this install, with nothing written inside it', async () => {
  const pages = (await readdir(publicFolder, { recursive: true })).filter((name) => name.endsWith('.html')).sort();
  assert.deepEqual(pages, ['index.html', 'mail-frame-pictures.html', 'mail-frame.html'], 'every HTML file of this part is checked here');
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

test('the stylesheet reader fails at once on a block or a comment left open, and reads rules in @media and @supports', () => {
  assert.throws(() => cssRules('a { color: red;'), /left open: a \{/);
  assert.throws(() => cssRules('@media (max-width: 600px) { a { color: red; }'), /left open/);
  assert.throws(() => cssRules('a { color: red; } /* never closed'), /comment .* left open/);
  assert.deepEqual(
    cssRules('/* a note */ a, b { min-height: 1px; } @media (x) { c { width: 2px; } @supports (y: z) { d { height: 3px; } } }').map((rule) => [rule.media, rule.selectors, [...rule.declarations]]),
    [
      ['', ['a', 'b'], [['min-height', '1px']]],
      ['(x)', ['c'], [['width', '2px']]],
      ['(x) @supports (y: z)', ['d'], [['height', '3px']]],
    ],
  );
});

test("the grid's own controls take a thumb's tap of at least 44 by 44 px: Group, Columns, Reset layout, each row of the Columns menu and its Restore standard layout, a group's toggle and a header that sorts", async () => {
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
    // A group's band opens and closes from its toggle, and a header that
    // sorts sorts from its whole cell.
    '[data-grid-host] .tabulator-row.tabulator-group .tabulator-group-toggle',
    '[data-grid-host] .tabulator .tabulator-header .tabulator-col.tabulator-sortable',
    // A saved view's tab in the strip above the grid.
    '.view-strip .dg-tab',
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
  // No rule of this part makes a control of the grid's toolbar, a group's
  // toggle or a header cell smaller, but for a mouse on a screen wider than 600 px.
  for (const rule of rules) {
    const grid = (selector: string): boolean => ['[data-grid-toolbar]', '.dg-menu-panel', '.dg-col-row', '.tabulator-group', '.tabulator-col', '.view-strip .dg-tab'].some((part) => selector.includes(part));
    if (rule.media === MOUSE || !rule.selectors.some(grid)) {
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
  // What those two rules rely on in the pinned files: a header sorts from its
  // whole cell, and a group opens and closes from its toggle alone, which is
  // Tabulator's own element around its arrow. A newer copy that changes one
  // of these fails here, so the rules are looked at again.
  assert.ok(component.includes("headerSortClickElement: 'header'"));
  assert.equal(component.includes('groupToggleElement'), false, 'the component leaves the group toggle as Tabulator has it');
  const tabulator = await readFile(path.join(publicFolder, 'grid', 'tabulator.min.js'), 'utf8');
  assert.ok(tabulator.includes('registerTableOption("groupToggleElement","arrow")'));
  assert.ok(tabulator.includes('this.arrowElement=document.createElement("div"),this.arrowElement.classList.add("tabulator-group-toggle"),this.arrowElement.appendChild(e)'));
});

test("the page's own controls take a thumb's tap 44 px tall: buttons, the navigation, each control of a row, a closed row, the parts of Settings, the walk's steps and the status bar's items; only a mouse on a screen wider than 600 px makes them smaller", () => {
  const MOUSE = '(min-width: 601px) and (pointer: fine)';
  const FULL = 'var(--base-size-44)';
  const rules = cssRules(css);
  const controls = [
    '.button',
    '.nav-link',
    '.part-link',
    '.walk-nav a',
    '.status-item',
    '.status-item a',
    '.fresh-link',
    '.texts-health-link',
  ];
  const settings = ['.settings-control input', '.settings-control select', '.settings-control textarea', 'details.op > summary', '.settings-more > summary', 'details.setup-again > summary', '.agent-switch'];
  const settingsRule = (media: string) =>
    rules.find((rule) => rule.media === media && rule.selectors.includes(':root') && rule.declarations.has('--settings-control-size'))!.declarations.get('--settings-control-size');
  assert.equal(settingsRule(''), FULL);
  assert.equal(settingsRule(MOUSE), 'var(--control-small-size)');
  for (const control of settings) {
    assert.equal(rules.find((rule) => rule.media === '' && rule.selectors.includes(control))?.declarations.get('min-height'), 'var(--settings-control-size)');
  }
  for (const control of controls) {
    // On every screen a rule makes it 44 px tall.
    const everywhere = rules.filter((rule) => rule.media === '' && rule.selectors.includes(control)).map((rule) => rule.declarations.get('min-height')).filter((value) => value !== undefined);
    assert.deepEqual(everywhere, [FULL], `${control} is 44 px tall`);
  }
  // A button is as wide as it is tall, and an icon's button is square.
  assert.equal(rules.find((rule) => rule.media === '' && rule.selectors.includes('.button'))!.declarations.get('min-width'), FULL);
  assert.equal(rules.find((rule) => rule.media === '' && rule.selectors.includes('.button-icon'))!.declarations.get('width'), FULL);
  // No rule makes one of them shorter or narrower but for a mouse on a
  // screen wider than 600 px.
  for (const rule of rules) {
    if (rule.media === MOUSE || !rule.selectors.some((selector) => controls.includes(selector) || selector === '.button-icon')) {
      continue;
    }
    for (const name of ['min-height', 'height', 'min-width']) {
      const value = rule.declarations.get(name);
      assert.ok(value === undefined || value === FULL, `${rule.selectors.join(', ')} sets ${name}: ${value} for a thumb`);
    }
  }
  // The bar at the foot of the window is 44 px tall to a thumb too, and the
  // page keeps that room at its foot while the bar is shown.
  assert.equal(rules.find((rule) => rule.media === '' && rule.selectors.includes('.status-bar'))!.declarations.get('min-height'), FULL);
  // While the bar is shown the page scrolls in the room above it, so the bar
  // covers no row or control however far the page is scrolled: the window
  // itself does not scroll, and the page is as tall as the window less the
  // bar, which is the bar's own height in each case, 44 px to a thumb and 24
  // px with a mouse, with its rule and the phone's safe area.
  const shown = 'body:has(> .status-bar:not([hidden]))';
  const page = rules.find((rule) => rule.media === '' && rule.selectors.includes(shown))!;
  assert.deepEqual(['height', 'min-height', 'overflow-y'].map((name) => page.declarations.get(name)), ['var(--page-room)', '0', 'auto']);
  assert.equal(rules.find((rule) => rule.media === '' && rule.selectors.includes('html:has(> body > .status-bar:not([hidden]))'))!.declarations.get('overflow'), 'hidden');
  const root = (media: string): Map<string, string> => rules.find((rule) => rule.media === media && rule.selectors.includes(':root') && rule.declarations.has('--status-room'))!.declarations;
  assert.equal(root('').get('--page-room'), 'calc(100dvh - var(--status-room) - var(--borderWidth-thin) - env(safe-area-inset-bottom))');
  assert.equal(root('').get('--status-room'), FULL);
  assert.equal(root(MOUSE).get('--status-room'), rules.find((rule) => rule.media === MOUSE && rule.selectors.includes('.status-bar'))!.declarations.get('min-height'), 'with a mouse the room left is the bar as it is then');
  assert.equal(rules.find((rule) => rule.media === '(min-width: 1000px)' && rule.selectors.includes(`${shown} > .bar`))!.declarations.get('height'), 'var(--page-room)', 'the navigation column ends above the bar');
  // The stack consumes the same inset for its position and its available height.
  const stack = rules.find((rule) => rule.media === '' && rule.selectors.includes('.notice-stack'))!.declarations;
  const aboveBar = rules.find((rule) => rule.media === '' && rule.selectors.includes(`${shown} > .notice-stack`))!.declarations;
  const safeArea = 'env(safe-area-inset-bottom)';
  const bottom = stack.get('bottom');
  const cap = stack.get('max-height');
  const hiddenInset = stack.get('--notice-bottom');
  const visibleInset = aboveBar.get('--notice-bottom');
  const frameBottom = root('').get('--frame-bottom');
  assert.equal(bottom, 'var(--notice-bottom)');
  assert.equal(cap, 'max(0px, calc(100dvh - var(--notice-top) - var(--notice-bottom)))');
  assert.equal(aboveBar.has('bottom'), false, 'showing the bar changes the shared inset');
  assert.equal(hiddenInset, `calc(var(--base-size-16) + ${safeArea})`);
  assert.equal(visibleInset, 'calc(var(--base-size-16) + var(--frame-bottom))');
  assert.equal(frameBottom, `calc(var(--status-room) + var(--borderWidth-thin) + ${safeArea})`);
  const resolveBottom = (inset: string, safeAreaPx: number) => bottom
    .replace('var(--notice-bottom)', inset)
    .replace('var(--frame-bottom)', frameBottom)
    .replace(safeArea, `${safeAreaPx}px`);
  for (const safeAreaPx of [0, 34]) {
    for (const [medias, width, statusHeight] of [[[], 390, 44], [[MOUSE], 1440, 24]] as const) {
      const px = (inset: string) => cssPx(rules, [...medias], resolveBottom(inset, safeAreaPx), { width, height: 300 });
      assert.equal(px(hiddenInset), 16 + safeAreaPx, 'hidden status leaves the margin and safe area');
      assert.equal(px(visibleInset), 16 + statusHeight + 1 + safeAreaPx, 'visible status also leaves the bar and its border');
    }
  }
});

test('"more" is a menu under the button that opened it only with a mouse on a screen wider than 600 px, in a browser that can anchor it; otherwise it is the sheet', () => {
  const ANCHORED = '(min-width: 601px) and (pointer: fine) @supports (anchor-name: --more)';
  const rules = cssRules(css);
  const anchor = rules.find((rule) => rule.selectors.includes('[data-more-anchor="on"]'));
  assert.equal(anchor?.media, ANCHORED);
  assert.equal(anchor?.declarations.get('anchor-name'), '--more');
  const menu = rules.filter((rule) => rule.selectors.includes('#more'));
  assert.deepEqual(menu.map((rule) => rule.media), ['', ANCHORED]);
  const [sheet, anchored] = menu;
  assert.equal(sheet!.declarations.get('position-anchor'), undefined);
  assert.equal(sheet!.declarations.get('margin'), 'auto auto 0');
  assert.deepEqual(['position-anchor', 'top', 'right'].map((name) => anchored!.declarations.get(name)), ['--more', 'anchor(bottom)', 'anchor(right)']);
});

// ---------------------------------------------------------------------------
// The person's own fields, and saved views.

const BUDGET: Field = { id: '0123456789abcdef', version: 1, name: 'Budget', type: 'number', choices: [], archived: false };
const STAGE: Field = { id: 'fedcba9876543210', version: 2, name: 'Stage', type: 'choice', choices: [{ id: 'c1', name: 'Quote' }, { id: 'c2', name: 'Booked' }], archived: false };
const CALL: Field = { id: 'aaaabbbbccccdddd', version: 1, name: 'Call back', type: 'date', choices: [], archived: false };

test("the person's fields are columns after Owes, titled with their names, which the component escapes; a field of choices can also group", async () => {
  const columns = script.gridColumns([BUDGET, STAGE]);
  assert.deepEqual(columns.map((column) => column.key), ['matter', 'person', 'wait', 'lane', 'timing', 'owes', 'f-0123456789abcdef', 'f-fedcba9876543210', 'next', 'done', 'from']);
  assert.deepEqual(columns.find((column) => column.key === 'f-0123456789abcdef'), { key: 'f-0123456789abcdef', title: 'Budget', type: 'text', width: script.FIELD_WIDTH, binding: { mode: 'source', summary: 'your own field, kept on the matter' } });
  assert.deepEqual(script.gridGroups([BUDGET, STAGE]).slice(-1), [{ key: 'f-fedcba9876543210', label: 'Stage', empty: script.NO_CHOICE }]);
  assert.deepEqual(script.gridColumns([]), script.GRID_COLUMNS);
  // A field's name is the one word an operation returned that reaches the
  // component outside a node. As a column's title, the component escapes it
  // before Tabulator writes the header; but it also hands the same title,
  // unescaped, to Tabulator as the header's tooltip, which Tabulator writes
  // with innerHTML. So the title the screen hands holds no `&`, `<` or `>`,
  // and text with none of them is read by innerHTML as exactly that text.
  // Here the tooltip is made as the pinned files make it.
  const component = await readFile(path.join(publicFolder, 'grid', 'dilli-grid.browser.js'), 'utf8');
  const tabulator = await readFile(path.join(publicFolder, 'grid', 'tabulator.min.js'), 'utf8');
  assert.ok(component.includes("headerTooltip: def && def.description ? def.description : bound ? text + ' — ' + bindingLine(bound) : text,"));
  assert.ok(component.includes('var text = m ? (titles[c.key] || m.title) :'));
  assert.ok(tabulator.includes(':i=t.definition.title),s.innerHTML=i)'), 'Tabulator writes a tooltip string as HTML');
  const lineOf = (start: string): string => component.split('\n').find((one) => one.trim().startsWith(start))!.trim();
  const bindingLine = new Function(`${lineOf('var MODES =')} ${lineOf('function bindingLine(b)')} return bindingLine;`)() as (binding: unknown) => string;
  for (const name of ['<img src=x onerror=MARK>', 'R&D budget', 'a > b', '&lt;b&gt;', 'Plain']) {
    const column = script.gridColumns([{ ...BUDGET, name }]).find((one) => one.key === 'f-0123456789abcdef')!;
    const tooltip = `${column.title} — ${bindingLine(column.binding)}`;
    assert.equal(/[&<>]/.test(tooltip), false, `${name}: the tooltip holds no markup`);
    assert.equal(column.title, script.columnTitle(name));
    // It reads the same: each such character in its full-width form.
    assert.equal(column.title.normalize('NFKC'), name);
  }
  // The other places the name reaches the component set it as text: a
  // group's name in the Group menu, and a column's name in the Columns menu.
  const line = lineOf('var esc = function (s)');
  const esc = new Function(`${line} return esc;`)() as (text: string) => string;
  assert.equal(esc('<img src=x onerror=MARK>'), '&lt;img src=x onerror=MARK&gt;');
  assert.ok(component.includes("var base = { title: esc(text), field: c.key,"));
  assert.ok(component.includes("function optionEl(value, label, current) { var x = el('option', label);"));
  assert.ok(component.includes("var label = el('span', name, 'dg-col-name');"));
  // The grid's own fixed words hold no markup either.
  for (const column of script.GRID_COLUMNS) {
    assert.equal(/[&<>]/.test(`${column.title} — ${bindingLine(column.binding)}`), false, column.key);
  }
});

test("a field of choices groups its matters with no value apart from every choice, and a number sorts exactly across every value a field holds", async () => {
  // The pinned component's own group function, run on the rows the screen
  // makes: every choice a field may have, names an object treats specially
  // and the component's own fallbacks among them, and a matter with no value,
  // each come out as a group of its own, under a heading that says which.
  const component = (await readFile(path.join(publicFolder, 'grid', 'dilli-grid.browser.js'), 'utf8')).replaceAll('\r\n', '\n');
  const start = component.indexOf('  function groupValue(data) {');
  const last = "var keys = Object.keys(seen); return !keys.length ? 'Unset' : keys.length === 1 ? keys[0] : 'Mixed';\n  }";
  assert.ok(start > 0 && component.indexOf(last, start) > start, 'the component groups as this test runs it');
  const groupValueSource = component.slice(start, component.indexOf(last, start) + last.length);
  const names = ['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'Unset', 'Mixed', 'Not recorded', 'No value', 'Stage: No value', 'Quote'];
  const field: Field = { ...STAGE, choices: names.map((name, index) => ({ id: `c${index + 1}`, name })) };
  const groups = script.gridGroups([field]);
  const key = `f-${field.id}`;
  const groupValue = new Function('layout', 'groupOf', 'definition', 'targetFor', 'locked', 'display', 'valueOf', `${groupValueSource} return groupValue;`)(
    { group: key },
    (wanted: string) => groups.find((group) => group.key === wanted),
    () => undefined,
    () => undefined,
    () => false,
    () => '',
    () => undefined,
  ) as (data: unknown) => string;
  const matters = names.map((_name, index) => matter(`m${index}`)).concat([matter('unset')]);
  const answer = { result: 'brief', groups: [{ kind: 'money', count: matters.length, matters }, { kind: 'do', count: 0, matters: [] }, { kind: 'reply', count: 0, matters: [] }], lines: {} };
  const chosen = Object.fromEntries(names.map((_name, index) => [`m${index}`, { [field.id]: `c${index + 1}` }]));
  const headings = script.briefRows(answer, { ...SEEN, fields: [field], values: chosen }).money!.map((words) => groupValue({ _row: { values: script.gridValues(words) } }));
  assert.deepEqual(headings, [...names.map((name) => `Stage: ${name}`), 'No value']);
  assert.equal(new Set(headings).size, headings.length, 'every choice and no value is a group of its own');
  for (const heading of headings) {
    assert.ok(!['Unset', 'Mixed', '__proto__'].includes(heading), heading);
  }
  assert.equal(script.NO_CHOICE, 'No value');

  // Every number a field holds, near its limits and with its forms: the sort
  // values compare, as the component compares two texts, in exactly the order
  // of the numbers, and two ways of writing one number compare equal.
  const values = ['9999999999999.9999', '9999999999999.9998', '9999999999999', '1234567890123.4567', '1234567890123.4566', '-9999999999999.9999', '-9999999999999.9998', '-1', '-0.0001', '-0', '0', '0.0001', '1.5', '1.50', '007', '7', '0000000000000.0000'];
  const exact = (value: string): bigint => {
    const [, sign, whole, fraction = ''] = /^(-?)(\d+)(?:\.(\d+))?$/.exec(value)!;
    const n = BigInt(whole!) * 10_000n + BigInt(fraction.padEnd(4, '0'));
    return sign === '-' ? -n : n;
  };
  const compare = (a: string, b: string): number => String(script.numberSortKey(a)).localeCompare(String(script.numberSortKey(b)));
  for (const a of values) {
    for (const b of values) {
      const want = Math.sign(Number(exact(a) - exact(b)));
      assert.equal(Math.sign(compare(a, b)), want, `${a} against ${b}`);
    }
  }
  // As two floats, two of these would compare equal.
  assert.equal(Number('9999999999999.9999'), Number('9999999999999.9998'));
});

test("a row shows each field's value as words, and sorts and groups by it: a number as a number, a date in time, a choice by its name", () => {
  const values = { m1: { [BUDGET.id]: '1200.5', [STAGE.id]: 'c2', [CALL.id]: '2026-12-14' } };
  const rows = script.briefRows(ANSWER, { ...SEEN, fields: [BUDGET, STAGE, CALL], values });
  const words = rows.money![0]!;
  assert.deepEqual(words.fields, {
    'f-0123456789abcdef': { words: '1200.5', value: script.numberSortKey('1200.5') },
    'f-fedcba9876543210': { words: 'Booked', value: 'Stage: Booked' },
    'f-aaaabbbbccccdddd': { words: new Date(2026, 11, 14).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }), value: '2026-12-14' },
  });
  assert.deepEqual(Object.fromEntries(Object.entries(script.gridValues(words)).filter(([key]) => key.startsWith('f-'))), { 'f-0123456789abcdef': script.numberSortKey('1200.5'), 'f-fedcba9876543210': 'Stage: Booked', 'f-aaaabbbbccccdddd': '2026-12-14' });
  // A matter with no value shows nothing, and sorts as empty.
  assert.deepEqual(rows.money![1]!.fields!['f-0123456789abcdef'], { words: '', value: '' });
});

test("the grid's columns, sorts and groups a view may name are the ones brief allows", async () => {
  const brief = (await import(pathToFileURL(path.join(publicFolder, '..', '..', 'brief', 'src', 'views.ts')).href)) as { VIEW_COLUMNS: string[]; VIEW_SORTS: string[]; VIEW_GROUPS: string[] };
  assert.deepEqual(script.GRID_COLUMNS.map((column) => column.key).sort(), brief.VIEW_COLUMNS.filter((key) => key !== 'source').sort());
  assert.deepEqual(script.GRID_COLUMNS.filter((column) => column.sortable !== false).map((column) => column.key).sort(), [...brief.VIEW_SORTS].sort());
  assert.deepEqual(script.GRID_GROUPS.map((group) => group.key), brief.VIEW_GROUPS);
});

test("choosing a view copies its layout into the device's, on a narrow screen its sort and grouping only, and its tab is chosen while the device's layout is that", () => {
  const columns = script.gridColumns([BUDGET, STAGE]);
  const groups = script.gridGroups([BUDGET, STAGE]);
  const wide = script.defaultView('wide', 1440, columns);
  const narrow = script.defaultView('narrow', 390, columns);
  const saved = { columns: [{ key: 'matter', width: 300, pin: 'left' }, { key: 'f-0123456789abcdef', width: 90 }, { key: 'lane', hidden: true }], sort: [{ key: 'f-0123456789abcdef', dir: 'desc' }], group: 'f-fedcba9876543210' };

  // A wider screen takes the whole layout, as the device keeps it.
  const chosen = script.chosenLayout('wide', null, saved, wide, columns, groups);
  assert.deepEqual(chosen, { ...saved, filters: [] });
  assert.equal(script.isChosen('wide', chosen, saved, wide, columns, groups), true);
  assert.equal(script.isChosen('wide', chosen, null, wide, columns, groups), false);
  // A tweak afterwards is the device's alone: the tab is no longer chosen.
  const tweaked = { ...chosen, sort: [{ key: 'wait', dir: 'asc' }] };
  assert.equal(script.isChosen('wide', tweaked, saved, wide, columns, groups), false);
  // Standard is the grid's first layout, and a device that kept none has it.
  assert.equal(script.isChosen('wide', null, null, wide, columns, groups), true);
  assert.deepEqual(script.chosenLayout('wide', tweaked, null, wide, columns, groups), script.keptLayout(wide, columns, groups));

  // A narrow screen keeps its own columns and takes only the sort and grouping.
  const phone = { columns: [{ key: 'matter', width: 284 }, { key: 'done', width: 104 }], sort: [], group: 'lane', filters: [] };
  const onPhone = script.chosenLayout('narrow', phone, saved, narrow, columns, groups);
  assert.deepEqual(onPhone, { ...phone, sort: saved.sort, group: saved.group });
  assert.equal(script.isChosen('narrow', onPhone, saved, narrow, columns, groups), true);
  assert.equal(script.isChosen('narrow', { ...onPhone, columns: [{ key: 'matter', width: 200 }] }, saved, narrow, columns, groups), true, 'widths are the phone\'s own');
  assert.equal(script.isChosen('narrow', phone, saved, narrow, columns, groups), false);

  // A view naming a field that is no longer in use draws without it.
  const without = script.gridColumns([STAGE]);
  const lessGroups = script.gridGroups([STAGE]);
  assert.deepEqual(script.chosenLayout('wide', null, saved, script.defaultView('wide', 1440, without), without, lessGroups), { columns: [{ key: 'matter', width: 300, pin: 'left' }, { key: 'lane', hidden: true }], sort: [], group: 'f-fedcba9876543210', filters: [] });
  // A view as brief keeps it is exactly its columns, sort and grouping.
  assert.deepEqual(script.viewLayout(chosen), saved);
});
