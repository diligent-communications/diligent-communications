// The project picker on a matter's page, on the stand-in page: the screen's
// own script on its own HTML, against a running test install with the
// made-up Brief and made-up projects. Each write names the matter it was
// drawn for: an Undo for one matter, answered while another matter's chooser
// is open, puts back only its own matter, and a choice in the open chooser
// goes to the matter on screen. Moving a matter that is already on a project
// still asks first.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, before, test } from 'node:test';
import { loadMadeUpBrief } from '../../brief/test/helpers/made-up.ts';
import { madeUp, startInstall } from '../../host/test/helpers/local-install.ts';
import type { Install } from '../../host/test/helpers/local-install.ts';
import { screen } from '../../host/test/helpers/ways.ts';
import type { Screen } from '../../host/test/helpers/ways.ts';
import { openPage } from './helpers/stand-in-page.ts';
import type { PageNode, StandInPage } from './helpers/stand-in-page.ts';

const publicFolder = path.join(import.meta.dirname, '..', 'public');
const script = pathToFileURL(path.join(publicFolder, 'app.js'));
let install: Install;
let person: Screen;
let html: string;
let matters: Record<string, string>;
const password = madeUp('password');

before(async () => {
  install = await startInstall();
  person = screen(install);
  html = await readFile(path.join(publicFolder, 'index.html'), 'utf8');
  assert.equal((await person.call('password_set', { code: install.setupCode, password })).result, 'set');
  matters = (await loadMadeUpBrief(await install.database(), 'you')).matters;
});

after(async () => {
  await install?.close();
});

async function withScreen(hash: string, body: (page: StandInPage) => Promise<void>): Promise<void> {
  const page = await openPage({
    html,
    script,
    hash,
    origin: install.origin,
    headers: () => ({
      origin: install.origin,
      'sec-fetch-site': 'same-origin',
      cookie: Array.from(person.cookies, ([name, value]) => `${name}=${value}`).join('; '),
    }),
    // A wide screen: the matter's page sits beside the Brief.
    media: (query) => query === '(min-width: 1000px)' || query === '(min-width: 1024px)',
  });
  let failed: { error: unknown } | null = null;
  try {
    await body(page);
    await page.idle();
    assert.deepEqual(page.failures, [], 'nothing the script did failed');
  } catch (error) {
    failed = { error };
  }
  try {
    await page.close();
  } catch (closing) {
    if (failed === null) throw closing;
  }
  if (failed !== null) throw failed.error;
}

// The picker on the matter's page now on screen.
const picker = (page: StandInPage): PageNode | null => page.document.querySelector('[data-matter-project]');

function button(within: PageNode | null, words: string): PageNode | undefined {
  return within?.querySelectorAll('button').find((one) => one.textContent.trim() === words);
}

function option(within: PageNode | null, name: string): PageNode | undefined {
  return within?.querySelectorAll('.pick-option').find((one) => one.textContent.includes(name));
}

async function projectOf(matter: string): Promise<string | null> {
  const answer = await person.call('link_matter_project', { matter });
  return answer.result === 'project' ? String((answer.project as { id: string }).id) : null;
}

const linkWrites = (page: StandInPage) =>
  page.requests.filter((request) => request.operation === 'link_set_project').map(({ input }) => {
    const { matter, project } = input as { matter: string; project: string };
    return { matter, project };
  });

// The picker's writes, each with the link it was read on.
const guardedWrites = (page: StandInPage) =>
  page.requests.filter((request) => request.operation === 'link_set_project').map(({ input }) => {
    const { matter, project, from } = input as { matter: string; project: string; from?: string };
    return { matter, project, from };
  });

async function linkOf(matter: string): Promise<string | null> {
  const answer = await person.call('link_matter_project', { matter });
  return answer.result === 'project' ? String((answer.link as { id: string }).id) : null;
}

async function newProject(name: string): Promise<string> {
  return String(((await person.call('project_create', { name })).project as { id: string }).id);
}

const said = (page: StandInPage) => picker(page)?.querySelector('.pick-said')?.textContent ?? '';

test("an Undo for one matter, answered while another matter's chooser is open, puts back only its own matter, and the choice goes to the matter on screen", async () => {
  const a = matters.water!;
  const b = matters.gutters!;
  const harbor = String(((await person.call('project_create', { name: 'Made-up harbor fit-out' })).project as { id: string }).id);
  const stair = String(((await person.call('project_create', { name: 'Made-up stair rebuild' })).project as { id: string }).id);
  assert.equal((await person.call('link_set_project', { matter: a, project: harbor })).result, 'project_set');

  await withScreen(`#/matter/${a}`, async (page) => {
    // A is on the harbor project: take it off.
    await page.until(() => button(picker(page), 'Take off') !== undefined && picker(page)!.textContent.includes('Made-up harbor fit-out'), "A's project row");
    const aBox = picker(page);
    await button(aBox, 'Take off')!.fire('click');
    const undo = page.document.querySelector('[data-notice-undo]')!;
    await page.until(() => !undo.hidden, 'the Undo for taking A off');
    assert.equal(await projectOf(a), null);

    // Open B and its chooser, while A's Undo is still offered.
    page.go(`#/matter/${b}`);
    await page.until(() => picker(page) !== aBox && button(picker(page), 'Put on a project') !== undefined, "B's project row");
    const bBox = picker(page);
    await button(bBox, 'Put on a project')!.fire('click');
    await page.until(() => option(picker(page), 'Made-up stair rebuild') !== undefined, "B's chooser");

    // Undo for A, then choose the stair project in B's chooser.
    await undo.fire('click');
    await page.idle();
    assert.equal(picker(page), bBox, "B's page is still the one shown");
    assert.ok(option(bBox, 'Made-up stair rebuild') !== undefined, "A's Undo left B's chooser open");
    await option(bBox, 'Made-up stair rebuild')!.fire('click');
    await page.idle();

    // A got only its own Undo, back on the harbor project; B got its own choice.
    assert.deepEqual(linkWrites(page), [{ matter: a, project: harbor }, { matter: b, project: stair }]);
    assert.deepEqual({ a: await projectOf(a), b: await projectOf(b) }, { a: harbor, b: stair });
    await page.until(() => button(picker(page), 'Change project') !== undefined, 'B on a project');
    assert.ok(picker(page)!.textContent.includes('Made-up stair rebuild'));

    // Moving B, already on a project, asks first and writes nothing until confirmed.
    await button(picker(page), 'Change project')!.fire('click');
    await page.until(() => option(picker(page), 'Made-up harbor fit-out') !== undefined, "B's chooser again");
    await option(picker(page), 'Made-up harbor fit-out')!.fire('click');
    await page.until(() => button(picker(page), 'Move to "Made-up harbor fit-out"') !== undefined, 'the Move question');
    assert.ok(picker(page)!.textContent.includes('Move this matter from "Made-up stair rebuild" to "Made-up harbor fit-out"?'));
    assert.equal(linkWrites(page).length, 2, 'nothing is written before the move is confirmed');
    await button(picker(page), 'Keep it where it is')!.fire('click');
    await page.until(() => button(picker(page), 'Move to "Made-up harbor fit-out"') === undefined, 'the Move question closed');
    assert.equal(await projectOf(b), stair);
    assert.equal(linkWrites(page).length, 2);

    await option(picker(page), 'Made-up harbor fit-out')!.fire('click');
    await page.until(() => button(picker(page), 'Move to "Made-up harbor fit-out"') !== undefined, 'the Move question again');
    await button(picker(page), 'Move to "Made-up harbor fit-out"')!.fire('click');
    await page.until(() => button(picker(page), 'Change project') !== undefined && picker(page)!.textContent.includes('Made-up harbor fit-out'), 'B moved');
    assert.equal(await projectOf(b), harbor);
    assert.equal(await projectOf(a), harbor);
    assert.deepEqual(linkWrites(page).at(-1), { matter: b, project: harbor });
  });
});

test('a choice made on a picker read before the matter was put on a project elsewhere moves nothing, and the move then asks first', async () => {
  const b = matters.refund!;
  const x = await newProject('Made-up early reading X');
  const y = await newProject('Made-up early reading Y');

  await withScreen(`#/matter/${b}`, async (page) => {
    // B reads on no project, and its chooser is open.
    await page.until(() => button(picker(page), 'Put on a project') !== undefined, "B's row on no project");
    await button(picker(page), 'Put on a project')!.fire('click');
    await page.until(() => option(picker(page), 'Made-up early reading Y') !== undefined, "B's chooser");

    // Elsewhere, B is put on X. Y chosen on the old reading moves nothing.
    assert.equal((await person.call('link_set_project', { matter: b, project: x })).result, 'project_set');
    const onX = await linkOf(b);
    await option(picker(page), 'Made-up early reading Y')!.fire('click');
    await page.idle();
    assert.deepEqual(guardedWrites(page), [{ matter: b, project: y, from: 'none' }]);
    assert.equal(await projectOf(b), x);
    assert.equal(await linkOf(b), onX);

    // Shown as it is now, the chooser still open; a choice now asks first, naming both.
    await page.until(() => picker(page)!.textContent.includes('Made-up early reading X') && option(picker(page), 'Made-up early reading Y') !== undefined, 'B on X, chooser open');
    assert.match(said(page), /^Someone changed this first\. .* is now on the project "Made-up early reading X"\./);
    assert.equal(button(picker(page), 'Move to "Made-up early reading Y"'), undefined, 'no move is offered before a new choice');
    await option(picker(page), 'Made-up early reading Y')!.fire('click');
    await page.until(() => button(picker(page), 'Move to "Made-up early reading Y"') !== undefined, 'the Move question');
    assert.ok(picker(page)!.textContent.includes('Move this matter from "Made-up early reading X" to "Made-up early reading Y"?'));
    assert.equal(guardedWrites(page).length, 1, 'nothing is written before the move is confirmed');
    await button(picker(page), 'Move to "Made-up early reading Y"')!.fire('click');
    await page.until(() => button(picker(page), 'Change project') !== undefined && picker(page)!.textContent.includes('Made-up early reading Y'), 'B moved to Y');
    assert.deepEqual(guardedWrites(page).at(-1), { matter: b, project: y, from: onX });
    assert.equal(await projectOf(b), y);
  });
});

test('a Take off of a link already replaced elsewhere offers no Undo, and an Undo after the matter was put on another project moves nothing', async () => {
  const b = matters.lumber!;
  const x = await newProject('Made-up take off X');
  const y = await newProject('Made-up take off Y');
  const z = await newProject('Made-up take off Z');
  assert.equal((await person.call('link_set_project', { matter: b, project: x })).result, 'project_set');

  await withScreen(`#/matter/${b}`, async (page) => {
    const notice = page.document.querySelector('[data-notice]')!;
    const undo = page.document.querySelector('[data-notice-undo]')!;
    await page.until(() => button(picker(page), 'Take off') !== undefined && picker(page)!.textContent.includes('Made-up take off X'), "B's row on X");

    // Elsewhere, B is moved to Y before the Take off lands: it answers already_so.
    assert.equal((await person.call('link_set_project', { matter: b, project: y })).result, 'project_set');
    const onY = await linkOf(b);
    await button(picker(page), 'Take off')!.fire('click');
    await page.idle();
    await page.until(() => picker(page)!.textContent.includes('Made-up take off Y'), 'B shown on Y');
    assert.ok(notice.hidden && undo.hidden, 'no notice and no Undo');
    assert.match(said(page), /^That project link was already removed\. It is shown again as it is now\./);
    assert.deepEqual(guardedWrites(page), []);
    assert.equal(await linkOf(b), onY);

    // A real Take off offers Undo; B is put on Z elsewhere, and the Undo then moves nothing.
    await button(picker(page), 'Take off')!.fire('click');
    await page.until(() => !undo.hidden, 'the Undo for taking B off');
    assert.equal(await projectOf(b), null);
    assert.equal((await person.call('link_set_project', { matter: b, project: z })).result, 'project_set');
    const onZ = await linkOf(b);
    await undo.fire('click');
    await page.idle();
    assert.deepEqual(guardedWrites(page), [{ matter: b, project: y, from: 'none' }]);
    assert.equal(await linkOf(b), onZ);
    await page.until(() => picker(page)!.textContent.includes('Made-up take off Z'), 'B shown on Z');
    assert.match(said(page), /^Someone changed this first\. .* is now on the project "Made-up take off Z"\./);

    // Taken off with nothing changed elsewhere, Undo puts it back.
    await button(picker(page), 'Take off')!.fire('click');
    await page.until(() => !undo.hidden && notice.textContent.includes('taken off'), 'the Undo for taking B off Z');
    await undo.fire('click');
    await page.idle();
    assert.deepEqual(guardedWrites(page).at(-1), { matter: b, project: z, from: 'none' });
    assert.equal(await projectOf(b), z);
  });
});

test('a move confirmed after the matter was moved elsewhere is refused, and the new move asks first again', async () => {
  const c = matters.sealant!;
  const x = await newProject('Made-up confirmed move X');
  const y = await newProject('Made-up confirmed move Y');
  const z = await newProject('Made-up confirmed move Z');
  assert.equal((await person.call('link_set_project', { matter: c, project: x })).result, 'project_set');
  const onX = await linkOf(c);

  await withScreen(`#/matter/${c}`, async (page) => {
    await page.until(() => button(picker(page), 'Change project') !== undefined, "C's row on X");
    await button(picker(page), 'Change project')!.fire('click');
    await page.until(() => option(picker(page), 'Made-up confirmed move Y') !== undefined, "C's chooser");
    await option(picker(page), 'Made-up confirmed move Y')!.fire('click');
    await page.until(() => button(picker(page), 'Move to "Made-up confirmed move Y"') !== undefined, 'the Move question');

    // Between the question and its answer, C is moved to Z elsewhere. The confirmed move is refused.
    assert.equal((await person.call('link_set_project', { matter: c, project: z })).result, 'project_set');
    const onZ = await linkOf(c);
    await button(picker(page), 'Move to "Made-up confirmed move Y"')!.fire('click');
    await page.idle();
    assert.deepEqual(guardedWrites(page), [{ matter: c, project: y, from: onX }]);
    assert.equal(await linkOf(c), onZ);
    await page.until(() => picker(page)!.textContent.includes('Made-up confirmed move Z') && button(picker(page), 'Move to "Made-up confirmed move Y"') === undefined, 'C shown on Z, no move offered');
    assert.match(said(page), /^Someone changed this first\. .* is now on the project "Made-up confirmed move Z"\./);

    // A new choice asks again, naming where it is now.
    await option(picker(page), 'Made-up confirmed move Y')!.fire('click');
    await page.until(() => button(picker(page), 'Move to "Made-up confirmed move Y"') !== undefined, 'the Move question again');
    assert.ok(picker(page)!.textContent.includes('Move this matter from "Made-up confirmed move Z" to "Made-up confirmed move Y"?'));
    await button(picker(page), 'Move to "Made-up confirmed move Y"')!.fire('click');
    await page.until(() => button(picker(page), 'Change project') !== undefined && picker(page)!.textContent.includes('Made-up confirmed move Y'), 'C moved to Y');
    assert.deepEqual(guardedWrites(page).at(-1), { matter: c, project: y, from: onZ });
    assert.equal(await projectOf(c), y);
  });
});
