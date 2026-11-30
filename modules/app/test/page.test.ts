// The matter page, drawn by the screen's own script on the screen's own HTML,
// against a test install. The page is a stand-in for the browser's, in
// `helpers/stand-in-page.ts`, which says what it is and is not. What is tested
// here is the redraw itself: the script's `rerender`, run by the script, after
// something changed underneath an editor that is open.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, before, test } from 'node:test';
import type { Matter } from '../../../contracts/matter.ts';
import { startBriefInstall } from '../../brief/test/helpers/brief-install.ts';
import type { BriefInstall } from '../../brief/test/helpers/brief-install.ts';
import { findOperation } from '../../operations/src/list.ts';
import { openPage, ownRequest } from './helpers/stand-in-page.ts';
import type { PageNode, StandInPage } from './helpers/stand-in-page.ts';

const publicFolder = path.join(import.meta.dirname, '..', 'public');
let it: BriefInstall;
let page: StandInPage;
let matter: string;

before(async () => {
  it = await startBriefInstall();
  matter = it.brief.matters.lumber!;
  page = await openPage({
    html: await readFile(path.join(publicFolder, 'index.html'), 'utf8'),
    script: pathToFileURL(path.join(publicFolder, 'app.js')),
    hash: `#/matter/${matter}`,
    // The one install this page may reach.
    origin: it.install.origin,
    // What a browser adds to a request from the install's own page: its
    // origin and the cookie of the person's session.
    headers: () => ({
      origin: it.install.origin,
      'sec-fetch-site': 'same-origin',
      cookie: Array.from(it.onScreen.cookies, ([name, value]) => `${name}=${value}`).join('; '),
    }),
  });
});

// Closing the page waits until its requests are answered or refused, and
// fails if it refused one while it was open. The install is closed either way.
after(async () => {
  try {
    await page?.close();
  } finally {
    await it?.close();
  }
});

// Every field of a matter that is edited in place: what `matter_edit` takes,
// apart from the matter and the version it names. A field added to that
// operation is tried here too, and needs its row below.
const EDITED = Object.keys(findOperation('matter_edit')!.input).filter((name) => name !== 'matter' && name !== 'version');

// For each field: the label of its row on the page, what is typed first, what
// is typed after that, and what the matter then holds once the first is saved.
const TYPED: Record<string, { label: string; first: string; more: string; saved?: string }> = {
  title: { label: 'Title', first: 'A title being typed', more: 'A title being typed, and more' },
  notes: { label: 'Notes', first: 'A note being typed.', more: 'A note being typed, and more.' },
  due: { label: 'Due', first: '2027-01-15', more: '2027-01-16' },
  kind: { label: 'Kind', first: 'do', more: 'reply' },
  lane: { label: 'Lane', first: 'Garden shed', more: 'Garden shed roof', saved: 'garden-shed' },
};

const box = (): PageNode => page.document.querySelector('[data-matter]')!;

// The row of one field as the page now shows it, and the control in it if its editor is open.
function row(label: string): { row: PageNode; control: PageNode | null; note: string | null } {
  const edit = box().querySelector(`button[aria-label="Edit ${label.toLowerCase()}"]`);
  assert.ok(edit !== null, `the page has an Edit button for ${label}`);
  const found = edit.parent!;
  assert.ok(found.classList.contains('field'));
  return { row: found, control: found.querySelector(`.field-edit [aria-label="${label}"]`), note: found.querySelector('.field-note')?.textContent ?? null };
}

// How many times the script has drawn the matter. A drawing is finished when
// it replaces everything in the matter's box, which is the last thing it does.
const drawings = (): number => box().replaced;

// Waits for the script to draw the matter once more than `before`, and checks
// that the page then stands drawn whole. It waits for the drawing itself.
async function drawnAfter(before: number): Promise<number> {
  await page.until(() => drawings() > before, 'the matter page to be drawn again');
  assert.deepEqual(page.failures, [], 'nothing the script did failed');
  assert.deepEqual(page.refused, [], 'every request was for the test install');
  const first = box().children[0];
  assert.ok(first !== undefined && typeof first !== 'string', 'the matter is drawn');
  assert.equal(page.document.querySelector('[data-matter-state]')!.hidden, true);
  assert.equal(page.document.querySelector('[data-view="matter"]')!.hidden, false);
  // The title's row comes first, and the page has its History, the last part drawn.
  assert.ok(first.classList.contains('field-title'));
  assert.ok(box().querySelector('[id="history-title"]') !== null);
  return drawings();
}

async function current(): Promise<Matter> {
  return (await it.onScreen.call('matter_get', { matter })).matter as Matter;
}

// The matter is changed somewhere else: on another device, or by an agent.
async function changedElsewhere(): Promise<void> {
  const now = await current();
  assert.equal((await it.atCommandLine.call('matter_set_state', { matter, to: now.state === 'waiting' ? 'open' : 'waiting' })).result, 'changed');
}

test('the matter page draws, with a heading and an Edit button for every field that is edited in place', async () => {
  await drawnAfter(0);
  assert.deepEqual(Object.keys(TYPED).sort(), [...EDITED].sort(), 'every field matter_edit takes is tried here');
  for (const field of EDITED) {
    const shown = row(TYPED[field]!.label);
    assert.equal(shown.control, null, `${field} is shown, not open`);
    assert.ok(shown.row.querySelector('.field-value') !== null);
  }
  const heading = box().querySelector('.field-title .field-value')!;
  assert.deepEqual([heading.getAttribute('role'), heading.getAttribute('aria-level'), heading.textContent], ['heading', '1', 'Pellworth Lumber invoice 2093']);
});

for (const field of EDITED) {
  test(`${field}: what is typed is kept, and the page still draws, when the matter changes underneath, when a save is refused as changed, and when a save is made while more is typed`, async () => {
    const typed = TYPED[field];
    assert.ok(typed !== undefined, `say here what to type into ${field}`);
    const { label, first, more } = typed;
    let before = await drawnAfter(0);

    // The editor is opened and something is typed.
    await row(label).row.querySelector(`button[aria-label="Edit ${label.toLowerCase()}"]`)!.fire('click');
    let { control } = row(label);
    assert.ok(control !== null, 'the editor is open');
    control.value = first;
    await control.fire('input');

    // 1. The matter changes somewhere else, and the page is drawn again, as
    // it is when the person follows a link on it. The page draws, the editor
    // is open with what was typed, and it says the matter changed.
    await changedElsewhere();
    page.go(`#/matter/${matter}?at=messages`);
    before = await drawnAfter(before);
    let shown = row(label);
    assert.ok(shown.control !== null, 'the editor is still open');
    assert.equal(shown.control.value, first);
    assert.equal(shown.note, 'This matter changed while you were typing. What you typed is kept.');

    // 2. The matter changes again, and this time the page is not drawn before
    // the person saves. The save is refused, the page is drawn again, and what
    // was typed is still in its editor.
    await changedElsewhere();
    await shown.row.querySelector('form')!.fire('submit');
    before = await drawnAfter(before);
    assert.equal(page.document.querySelector('[data-notice-text]')!.textContent, 'Someone changed this matter first. What you typed is kept.');
    shown = row(label);
    assert.ok(shown.control !== null, 'the editor is still open');
    assert.equal(shown.control.value, first);
    assert.notEqual((await current())[field as keyof Matter], typed.saved ?? first, 'nothing was saved');

    // 3. The person saves, and types more while the save is on its way. The
    // save is made, the page is drawn again, and the editor is open with what
    // was typed since.
    const held = page.hold('matter_edit');
    await shown.row.querySelector('form')!.fire('submit');
    await held.reached;
    ({ control } = row(label));
    control!.value = more;
    await control!.fire('input');
    held.release();
    before = await drawnAfter(before);
    assert.equal((await current())[field as keyof Matter], typed.saved ?? first, 'the first save was made');
    shown = row(label);
    assert.ok(shown.control !== null, 'the editor is open again');
    assert.equal(shown.control.value, more);
    assert.equal(shown.note, null, 'the save was the page\'s own, so nothing is said to have changed');

    // 4. Cancel lets what was typed go, and the value is shown as it was saved.
    await shown.row.querySelector('.field-actions button[type="button"]')!.fire('click');
    page.go(`#/matter/${matter}`);
    await drawnAfter(before);
    shown = row(label);
    assert.equal(shown.control, null, 'the editor is closed');
    assert.ok(shown.row.querySelector('.field-value') !== null);
  });
}

test('the stand-in page fails on a selector it cannot read, and on an empty one, which would match every node', () => {
  assert.throws(() => page.document.querySelector('p:first-child'), /cannot read the selector/);
  assert.throws(() => page.document.querySelector('ul > li'), /cannot read the selector/);
  for (const empty of ['', '   ']) {
    assert.throws(() => page.document.querySelector(empty), /empty selector/);
    assert.throws(() => page.document.querySelectorAll(empty), /empty selector/);
  }
  assert.equal(page.document.querySelector('[data-view="held"]')!.hidden, true);
  assert.equal(page.document.querySelectorAll('[data-view="settings"] form[data-operation]').length > 10, true);
});

// This test sends nothing: it asks only where a request would go. The names
// it uses are under `.example`, which no one can register. The tests that
// send a request outside the install, and a redirect, are in
// `stand-in-network.test.ts`, where outside is a listener on this PC.
const ELSEWHERE = 'https://elsewhere.example';

test('where a request goes is decided before it is sent: only an address of the test install is let through', () => {
  const { origin } = it.install;
  // What the screen's script sends, and what the test's own ways send.
  assert.equal(ownRequest('/api/whoami', origin).href, `${origin}/api/whoami`);
  assert.equal(ownRequest(`${origin}/api/whoami`, origin).href, `${origin}/api/whoami`);
  assert.equal(ownRequest(new URL('/mcp', origin), origin).href, `${origin}/mcp`);
  assert.equal(ownRequest(new Request(`${origin}/api/whoami`), origin).href, `${origin}/api/whoami`);
  // Everything else: another host by its address in full, as a URL, or as a
  // Request; a path that resolves to another host; the same host on another
  // port or by another scheme; and something that is not an address at all.
  const port = Number(new URL(origin).port);
  for (const target of [
    `${ELSEWHERE}/api/whoami`,
    new URL(`${ELSEWHERE}/api/whoami`),
    new Request(`${ELSEWHERE}/api/whoami`, { method: 'POST', body: '{}' }),
    '//elsewhere.example/api/whoami',
    '/\\elsewhere.example/api/whoami',
    '\\\\elsewhere.example/api/whoami',
    `http://127.0.0.1:${port + 1}/api/whoami`,
    `https://127.0.0.1:${port}/api/whoami`,
    `${origin}@elsewhere.example/api/whoami`,
    'file:///etc/hosts',
    'data:text/plain,hello',
    undefined,
    { url: `${origin}/api/whoami` },
  ]) {
    assert.throws(() => ownRequest(target, origin), /refused a request to .*: it sends only to the test install at /, String(target instanceof Request ? target.url : target));
  }
});

test('the wait for a held answer has a deadline: when no such call is answered, it fails saying what it waited for, and holds nothing afterwards', async () => {
  const sentBefore = page.sent();
  const held = page.hold('matter_edit', 50);
  await assert.rejects(held.reached, /waited 50 milliseconds for the answer to matter_edit/);
  assert.equal(page.sent(), sentBefore);
  // The hold is gone: an edit made now is answered without waiting.
  const now = (await it.onScreen.call('matter_get', { matter })).matter as Matter;
  const before = drawings();
  await row('Notes').row.querySelector('button[aria-label="Edit notes"]')!.fire('click');
  const { control } = row('Notes');
  control!.value = `${now.notes} Once more.`.trim();
  await row('Notes').row.querySelector('form')!.fire('submit');
  await drawnAfter(before);
  assert.equal(((await it.onScreen.call('matter_get', { matter })).matter as Matter).notes, `${now.notes} Once more.`.trim());
});

test('a due date in the year 0, which a matter has always taken and a date control cannot hold, survives a save of another field and a Save of Due untouched', async () => {
  const database = await it.install.database();
  const before = (await current()).due;
  await database.prepare("UPDATE brief_matters SET due = '0000-06-01' WHERE id = ?").bind(matter).run();
  try {
    let drawn = drawings();
    page.go(`#/matter/${matter}?due=year-0`);
    drawn = await drawnAfter(drawn);
    // Another field is saved: the due date is left as it is.
    await row('Notes').row.querySelector('button[aria-label="Edit notes"]')!.fire('click');
    row('Notes').control!.value = 'A note beside a due date in the year 0.';
    await row('Notes').row.querySelector('form')!.fire('submit');
    drawn = await drawnAfter(drawn);
    assert.equal((await current()).due, '0000-06-01');
    // Due is opened and saved as it is: its control holds the date as written.
    await row('Due').row.querySelector('button[aria-label="Edit due"]')!.fire('click');
    assert.equal(row('Due').control!.value, '0000-06-01');
    await row('Due').row.querySelector('form')!.fire('submit');
    await drawnAfter(drawn);
    assert.equal((await current()).due, '0000-06-01');
  } finally {
    await database.prepare('UPDATE brief_matters SET due = ? WHERE id = ?').bind(before, matter).run();
  }
});

// The stand-in page has no grid component, as a browser has none when its
// script is missing: the Brief is drawn as it is when the grid cannot start.
test('the grid cannot start: with no grid component, the Brief says so, and lists each matter in its kind with its link and Done', async () => {
  page.go('#/');
  await page.until(() => page.document.querySelectorAll('.fallback-row').length > 0, 'the Brief drawn without the grid');
  assert.deepEqual(page.failures, [], 'nothing the script did failed');
  assert.deepEqual(page.refused, [], 'every request was for the test install');
  const state = page.document.querySelector('[data-brief-state]')!;
  assert.deepEqual([state.hidden, state.textContent], [false, 'The grid could not start. Each matter is listed below.']);
  // What brief_list returns, asked of the install, not of the screen's script.
  const listed = await it.onScreen.call('brief_list');
  const groups = listed.groups as { kind: string; matters: Matter[] }[];
  assert.deepEqual(groups.map((group) => group.kind), ['money', 'do', 'reply']);
  for (const group of groups) {
    const section = page.document.querySelector(`[data-kind-section="${group.kind}"]`)!;
    assert.equal(section.hidden, group.matters.length === 0, group.kind);
    const rows = section.querySelectorAll('.fallback-row');
    assert.deepEqual(
      rows.map((one) => [one.querySelector('a')!.textContent, one.querySelector('a')!.getAttribute('href')]),
      group.matters.map((one) => [one.title, `#/matter/${one.id}`]),
      group.kind,
    );
    assert.deepEqual(
      rows.map((one) => one.querySelector('button')!.getAttribute('aria-label')),
      group.matters.map((one) => `Done: ${one.title}`),
    );
  }
});
