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
