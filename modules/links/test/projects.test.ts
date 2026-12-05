// A Brief matter on a project: put there from the matter's row, read both
// ways, kept through a rename and a close, replaced or taken off by the
// person. Brief's, Plans' and Links' own operations run through one door on a
// test install's own database, with the made-up Brief. Every name is made up.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { Link } from '../../../contracts/link.ts';
import type { Answer } from '../../../contracts/operation.ts';
import type { Caller } from '../../../contracts/who.ts';
import { openAccess } from '../../access/src/access.ts';
import { loadMadeUpBrief } from '../../brief/test/helpers/made-up.ts';
import type { MadeUpBrief } from '../../brief/test/helpers/made-up.ts';
import { PART_TABLES, partsWork } from '../../host/src/parts.ts';
import { madeUp, startInstall } from '../../host/test/helpers/local-install.ts';
import type { Database, Install } from '../../host/test/helpers/local-install.ts';
import { openDoor } from '../../operations/src/door.ts';
import type { Door } from '../../operations/src/door.ts';
import { operationList } from '../../operations/src/list.ts';
import { plansOperations, plansWork } from '../../plans/src/operations.ts';
import { plansTables, projectEnds } from '../../plans/src/plans.ts';
import type { Plan, Step } from '../../plans/src/plans.ts';
import { noReaderYet } from '../../sources/src/sources.ts';
import { openStore } from '../../store/src/store.ts';
import type { Store } from '../../store/src/store.ts';
import { linksOfMatter, linksTables } from '../src/links.ts';
import {
  newProjectLinkId,
  projectLinkHistory,
  projectLinkOperations,
  projectLinkWork,
  projectLinkWrite,
  projectLinksOfMatter,
  projectLinksTables,
} from '../src/projects.ts';
import type { ProjectLink } from '../src/projects.ts';
import { briefMatterEnds } from './helpers/matter-ends.ts';

let install: Install;
let database: Database;
let store: Store;
let door: Door;
let brief: MadeUpBrief;

const you: Caller = { kind: 'you', session: 'ab12' };
const reader: Caller = { kind: 'agent', id: 'r1ad', name: 'reader', level: 'read', on: true };
const planner: Caller = { kind: 'agent', id: '4f2a', name: 'planner', level: 'prepare', on: true };

// The operations list, and these until the list holds them itself.
const operations = [...operationList, ...[...plansOperations, ...projectLinkOperations].filter((operation) => !operationList.includes(operation))];

function linkWork(on: Store) {
  return projectLinkWork(on, { matters: briefMatterEnds(on), projects: projectEnds(on) });
}

before(async () => {
  install = await startInstall();
  database = await install.database();
  // The program's own parts, and these two until the program lists them itself.
  store = await openStore(database as unknown as D1Database, [...PART_TABLES, ...[plansTables, projectLinksTables].filter((tables) => !PART_TABLES.includes(tables))]);
  door = openDoor({
    store,
    operations,
    work: { ...partsWork(store, openAccess({ store, setupCode: undefined }), noReaderYet), ...plansWork(store), ...linkWork(store) },
  });
  brief = await loadMadeUpBrief(database, 'agent:4f2a');
});

after(async () => {
  await install?.close();
});

async function call(caller: Caller, name: string, input: Record<string, unknown> = {}): Promise<Answer> {
  const operation = operations.find((one) => one.name === name)!;
  const withId = operation.request_id && input.request_id === undefined ? { request_id: madeUp('request'), ...input } : input;
  return (await door.run(caller, name, withId)).answer;
}

async function newProject(name: string): Promise<Plan> {
  const made = await call(you, 'project_create', { name });
  assert.equal(made.result, 'created');
  return made.project as Plan;
}

async function rowsOf(matter: string): Promise<ProjectLink[]> {
  return projectLinksOfMatter(store, matter);
}

test('a matter is put on a project from its row, read both ways, and opened again with its Source from the project, done or not', async () => {
  const project = await newProject('Made-up lumber yard fit-out');
  const matter = brief.matters.lumber!;

  const linked = await call(you, 'link_set_project', { matter, project: project.id });
  assert.equal(linked.result, 'project_set');
  const link = linked.link as ProjectLink;
  assert.deepEqual({ matter: link.matter, project: link.project, state: link.state, made_by: link.made_by }, { matter, project: project.id, state: 'active', made_by: 'you' });
  assert.equal(linked.replaced, null);

  // From the matter: its project.
  const fromMatter = await call(reader, 'link_matter_project', { matter });
  assert.equal(fromMatter.result, 'project');
  assert.deepEqual(fromMatter.project, { id: project.id, name: 'Made-up lumber yard fit-out', state: 'open' });

  // From the project: its matters, each by ID and title, to open again.
  const fromProject = await call(reader, 'link_project_matters', { project: project.id });
  assert.equal(fromProject.result, 'matters');
  const listed = fromProject.matters as { id: string; title: string; link: string }[];
  assert.deepEqual(listed.map((one) => [one.id, one.link]), [[matter, link.id]]);

  // The same matter opens again, with its Source: the message it came from.
  const opened = await call(reader, 'matter_get', { matter: listed[0]!.id });
  assert.equal(opened.result, 'matter');
  assert.equal((opened.matter as { title: string }).title, listed[0]!.title);
  const messages = opened.messages as { message: string; reachable: string }[];
  assert.ok(messages.length > 0);
  assert.ok(messages.every((message) => message.reachable === 'yes'));

  // Done on the Brief, it is still on the project, and opens again from there.
  assert.equal((await call(you, 'matter_set_state', { matter, to: 'done' })).result, 'changed');
  const afterDone = (await call(reader, 'link_project_matters', { project: project.id })).matters as { id: string }[];
  assert.deepEqual(afterDone.map((one) => one.id), [matter]);
  assert.equal((await call(reader, 'matter_get', { matter })).result, 'matter');

  // The change is recorded on the matter.
  const lines = await store.rows<{ who: string; result: string }>("SELECT who, result FROM activity WHERE operation = 'link_set_project' AND on_what = ?", `matter:${matter}`);
  assert.deepEqual(lines, [{ who: 'you', result: 'project_set' }]);
});

test('the link keeps its ID through a rename and a close of the project, and a closed, missing or goal project takes no new matter', async () => {
  const project = await newProject('Made-up deposit project');
  const matter = brief.matters.deposit!;
  // A suggestion waiting on the project stays waiting through all of this.
  const waiting = (await call(planner, 'step_suggest', { plan: project.id, title: 'Made-up suggested step', due: '2026-12-09' })).step as Step;

  const link = (await call(you, 'link_set_project', { matter, project: project.id })).link as ProjectLink;
  assert.equal((await call(you, 'project_edit', { project: project.id, name: 'Made-up deposit project, renamed' })).result, 'changed');
  const renamed = await call(reader, 'link_matter_project', { matter });
  assert.equal((renamed.link as ProjectLink).id, link.id);
  assert.deepEqual(renamed.project, { id: project.id, name: 'Made-up deposit project, renamed', state: 'open' });

  assert.equal((await call(you, 'project_close', { project: project.id })).result, 'closed');
  const closed = await call(reader, 'link_matter_project', { matter });
  assert.equal((closed.link as ProjectLink).id, link.id);
  assert.deepEqual(closed.project, { id: project.id, name: 'Made-up deposit project, renamed', state: 'closed' });
  assert.deepEqual(((await call(reader, 'link_project_matters', { project: project.id })).matters as { id: string }[]).map((one) => one.id), [matter]);
  // Asking again for the project it is already on changes nothing.
  assert.equal((await call(you, 'link_set_project', { matter, project: project.id })).result, 'already_so');

  // A closed project takes no new matter; a missing project, or a goal, is no project.
  const other = brief.matters.water!;
  const goal = (await call(you, 'goal_create', { name: 'Made-up goal' })).goal as Plan;
  assert.equal((await call(you, 'link_set_project', { matter: other, project: project.id })).result, 'project_closed');
  assert.equal((await call(you, 'link_set_project', { matter: other, project: 'ffffffffffffffff' })).result, 'unknown_project');
  assert.equal((await call(you, 'link_set_project', { matter: other, project: goal.id })).result, 'unknown_project');
  assert.equal((await call(you, 'link_set_project', { matter: 'ffffffffffffffff', project: project.id })).result, 'unknown_matter');
  assert.equal((await call(reader, 'link_project_matters', { project: goal.id })).result, 'unknown_project');
  assert.equal((await call(reader, 'link_matter_project', { matter: other })).result, 'no_project');
  assert.deepEqual(await rowsOf(other), []);

  // No step was made, edited or accepted by any of it.
  const steps = (await call(you, 'project_get', { project: project.id })).steps as Step[];
  assert.deepEqual(steps.map((step) => [step.id, step.state, step.version]), [[waiting.id, 'suggested', 1]]);
});

test('the person replaces or takes off a matter\'s project, every removed link is kept, and agents may only read', async () => {
  const first = await newProject('Made-up first project');
  const second = await newProject('Made-up second project');
  const matter = brief.matters.registration!;

  const a = (await call(you, 'link_set_project', { matter, project: first.id })).link as ProjectLink;
  const replacing = await call(you, 'link_set_project', { matter, project: second.id });
  assert.equal(replacing.result, 'project_set');
  assert.equal((replacing.replaced as ProjectLink).id, a.id);
  assert.equal((replacing.replaced as ProjectLink).state, 'removed');
  const b = replacing.link as ProjectLink;
  assert.deepEqual((await rowsOf(matter)).map((link) => [link.id, link.project, link.state]), [
    [a.id, first.id, 'removed'],
    [b.id, second.id, 'active'],
  ]);
  assert.deepEqual((await call(reader, 'link_project_matters', { project: first.id })).matters, []);
  assert.equal(((await call(reader, 'link_project_matters', { project: second.id })).matters as unknown[]).length, 1);

  // Agents read both ways, and change nothing.
  for (const agent of [reader, planner]) {
    assert.equal((await call(agent, 'link_set_project', { matter, project: first.id })).result, 'not_allowed');
    assert.equal((await call(agent, 'link_remove_project', { link: b.id })).result, 'not_allowed');
    assert.equal((await call(agent, 'link_matter_project', { matter })).result, 'project');
  }

  const removed = await call(you, 'link_remove_project', { link: b.id });
  assert.equal(removed.result, 'removed');
  assert.equal((removed.link as ProjectLink).removed_by, 'you');
  assert.equal((await call(you, 'link_remove_project', { link: b.id })).result, 'already_so');
  assert.equal((await call(you, 'link_remove_project', { link: 'ffffffffffffffff' })).result, 'unknown_link');
  assert.equal((await call(reader, 'link_matter_project', { matter })).result, 'no_project');
  assert.equal((await rowsOf(matter)).length, 2, 'nothing deleted');

  // The matter's history reads each link by the project's name as it now is.
  assert.equal((await call(you, 'project_edit', { project: first.id, name: 'Made-up first project, renamed' })).result, 'changed');
  const names = new Map([[first.id, 'Made-up first project, renamed'], [second.id, 'Made-up second project']]);
  assert.deepEqual(projectLinkHistory(await rowsOf(matter), names).map((line) => [line.who, line.what]), [
    ['you', 'This matter was linked to the project "Made-up first project, renamed".'],
    ['you', 'This matter was taken off the project "Made-up first project, renamed".'],
    ['you', 'This matter was linked to the project "Made-up second project".'],
    ['you', 'This matter was taken off the project "Made-up second project".'],
  ]);
  assert.equal(projectLinkHistory([a], new Map())[0]!.what, 'This matter was linked to a project.');
});

test("a matter's History, through matter_get, dates each project link and its removal, by the project's name as it now is, beside its own and its message and person lines", async () => {
  type Line = { at: string; who: string; what: string };
  const matter = brief.matters.gutters!;
  const historyOf = async (caller: Caller): Promise<Line[]> => {
    const got = await call(caller, 'matter_get', { matter });
    assert.equal(got.result, 'matter');
    return got.history as Line[];
  };
  const onProjects = (lines: Line[]) => lines.filter((line) => / (?:linked to|taken off) (?:the project "|a project\.)/.test(line.what) && line.what.startsWith('This matter was'));
  const others = (lines: Line[]) => lines.filter((line) => !onProjects(lines).includes(line));
  const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
  const before = await historyOf(you);
  assert.ok(before.length > 0);
  assert.deepEqual(onProjects(before), []);

  const first = await newProject('Made-up history first project');
  const second = await newProject('Made-up history second project');
  await tick();
  assert.equal((await call(you, 'link_set_project', { matter, project: first.id })).result, 'project_set');
  let lines = await historyOf(you);
  assert.equal(lines[0]!.what, 'This matter was linked to the project "Made-up history first project".');
  assert.equal(lines[0]!.who, 'you');

  // Moved: the new link and the old one's removal, at the one time, the new link first.
  await tick();
  const moved = await call(you, 'link_set_project', { matter, project: second.id });
  assert.equal(moved.result, 'project_set');
  lines = await historyOf(you);
  assert.deepEqual(lines.slice(0, 3).map((line) => line.what), [
    'This matter was linked to the project "Made-up history second project".',
    'This matter was taken off the project "Made-up history first project".',
    'This matter was linked to the project "Made-up history first project".',
  ]);
  assert.equal(lines[0]!.at, lines[1]!.at);
  assert.equal(lines[0]!.at, (moved.link as ProjectLink).made_at);

  // Taken off, then the projects renamed and closed: every line reads the name each has now.
  await tick();
  const [inForce] = (await rowsOf(matter)).filter((link) => link.state === 'active');
  assert.equal((await call(you, 'link_remove_project', { link: inForce!.id })).result, 'removed');
  assert.equal((await call(you, 'project_edit', { project: first.id, name: 'Made-up history first project, renamed', version: first.version })).result, 'changed');
  assert.equal((await call(you, 'project_close', { project: second.id, version: second.version })).result, 'closed');
  assert.equal((await call(you, 'matter_set_state', { matter, to: 'done' })).result, 'changed');
  lines = await historyOf(you);
  assert.deepEqual(onProjects(lines).map((line) => [line.who, line.what]), [
    ['you', 'This matter was taken off the project "Made-up history second project".'],
    ['you', 'This matter was linked to the project "Made-up history second project".'],
    ['you', 'This matter was taken off the project "Made-up history first project, renamed".'],
    ['you', 'This matter was linked to the project "Made-up history first project, renamed".'],
  ]);
  // The dates are the links' own, and the whole History stays newest first.
  const rows = await rowsOf(matter);
  assert.deepEqual(
    onProjects(lines).map((line) => line.at).sort(),
    rows.flatMap((link) => [link.made_at, link.removed_at!]).sort(),
  );
  assert.deepEqual(lines.map((line) => line.at), [...lines.map((line) => line.at)].sort().reverse());
  // The matter's own lines and its message and person lines are as they were, with the Done after them.
  assert.deepEqual(others(lines).slice(1), before);
  assert.match(others(lines)[0]!.what, /done/i);

  // Who may read the matter reads the same History; no agent may change a link.
  assert.deepEqual(await historyOf(reader), lines);
  assert.deepEqual(await historyOf(planner), lines);
  assert.equal((await call(planner, 'link_set_project', { matter, project: first.id })).result, 'not_allowed');
  assert.deepEqual(await historyOf(you), lines);

  // A link whose project no project has reads as "a project".
  const lost = brief.matters.permit!;
  const at = new Date().toISOString();
  assert.equal(await store.land([projectLinkWrite({ id: newProjectLinkId(), matter: lost, project: 'eeee5555eeee5555', state: 'active', made_by: 'you', made_at: at, removed_by: null, removed_at: null })]), 'landed');
  const lostLines = ((await call(reader, 'matter_get', { matter: lost })).history as Line[]);
  assert.deepEqual(onProjects(lostLines).map((line) => [line.at, line.what]), [[at, 'This matter was linked to a project.']]);
});

test('a repeat answers as the first did, and two changes at once leave one project in force on a matter', async () => {
  const one = await newProject('Made-up repeat project');
  const two = await newProject('Made-up racing project');
  const matter = brief.matters.sealant!;

  const request = { request_id: madeUp('request'), matter, project: one.id };
  const first = await call(you, 'link_set_project', request);
  assert.deepEqual(await call(you, 'link_set_project', request), first);
  assert.equal((await call(you, 'link_set_project', { ...request, project: two.id })).result, 'request_id_reused');
  assert.equal((await rowsOf(matter)).length, 1);

  // Two replacements at once: one project in force, and the other link kept removed.
  const both: Answer[] = await Promise.all([
    call(you, 'link_set_project', { matter, project: two.id }),
    call(you, 'link_remove_project', { link: (first.link as ProjectLink).id }),
  ]);
  const inForce = (await rowsOf(matter)).filter((link) => link.state === 'active');
  assert.ok(inForce.length <= 1, `${both.map((answer) => answer.result).join(', ')}`);

  // The same matter put on two projects at once: exactly one is in force.
  const other = brief.matters.inspection!;
  for (let round = 0; round < 3; round += 1) {
    const results: Answer[] = await Promise.all([call(you, 'link_set_project', { matter: other, project: one.id }), call(you, 'link_set_project', { matter: other, project: two.id })]);
    const active = (await rowsOf(other)).filter((link) => link.state === 'active');
    assert.equal(active.length, 1, results.map((answer) => answer.result).join(', '));
  }

  // A link read before its project was closed does not land on the closed project.
  const closing = await newProject('Made-up closing project');
  const pickup = brief.matters.pickup!;
  const outcome = await linkWork(store).link_set_project!({ caller: you, input: { matter: pickup, project: closing.id }, now: new Date() });
  assert.equal(outcome.answer.result, 'project_set');
  assert.equal((await call(you, 'project_close', { project: closing.id })).result, 'closed');
  assert.equal(await store.land(outcome.writes!), 'clash');
  assert.deepEqual(await rowsOf(pickup), []);

  // A replacement read before the old link was taken off does not land.
  const refund = brief.matters.refund!;
  const old = (await call(you, 'link_set_project', { matter: refund, project: one.id })).link as ProjectLink;
  const stale = await linkWork(store).link_set_project!({ caller: you, input: { matter: refund, project: two.id }, now: new Date() });
  assert.equal((await call(you, 'link_remove_project', { link: old.id })).result, 'removed');
  assert.equal(await store.land(stale.writes!), 'clash');
  assert.deepEqual((await rowsOf(refund)).map((link) => link.state), ['removed']);
});

test('a change made on an old reading moves nothing: from names the link read, or none, and the caller is given the link in force now', async () => {
  const x = await newProject('Made-up stale reading X');
  const y = await newProject('Made-up stale reading Y');
  const matter = brief.matters.water!;
  const active = async () => (await rowsOf(matter)).filter((link) => link.state === 'active').map((link) => [link.id, link.project]);

  // Read on no project, then put on X elsewhere: a choice of Y made on that reading moves nothing.
  const onX = (await call(you, 'link_set_project', { matter, project: x.id })).link as ProjectLink;
  const late = await call(you, 'link_set_project', { matter, project: y.id, from: 'none' });
  assert.equal(late.result, 'changed_since');
  assert.equal(late.description, `Someone changed this first. The matter "${((await call(reader, 'matter_get', { matter })).matter as { title: string }).title}" is now on the project "Made-up stale reading X".`);
  assert.equal((late.link as ProjectLink).id, onX.id);
  assert.equal((late.project as Plan).id, x.id);
  assert.deepEqual(await active(), [[onX.id, x.id]]);
  assert.equal((await rowsOf(matter)).length, 1);

  // Read on X, the move confirmed: X is replaced as before.
  const moved = await call(you, 'link_set_project', { matter, project: y.id, from: onX.id });
  assert.equal(moved.result, 'project_set');
  assert.equal((moved.replaced as ProjectLink).id, onX.id);
  const onY = moved.link as ProjectLink;

  // The removed X link, or none, is an old reading now: X is not put back, and the removed link stays removed.
  for (const from of [onX.id, 'none']) {
    const stale = await call(you, 'link_set_project', { matter, project: x.id, from });
    assert.equal(stale.result, 'changed_since', from);
    assert.equal((stale.link as ProjectLink).id, onY.id);
  }
  assert.deepEqual(await active(), [[onY.id, y.id]]);
  assert.deepEqual((await rowsOf(matter)).map((link) => [link.id, link.state]), [[onX.id, 'removed'], [onY.id, 'active']]);
  // Read on Y, asked for Y: already so, as before.
  assert.equal((await call(you, 'link_set_project', { matter, project: y.id, from: onY.id })).result, 'already_so');

  // Taken off, then put back on X on the reading of none: the Undo of a Take off.
  assert.equal((await call(you, 'link_remove_project', { link: onY.id })).result, 'removed');
  const back = await call(you, 'link_set_project', { matter, project: x.id, from: 'none' });
  assert.equal(back.result, 'project_set');
  assert.equal(back.replaced, null);
  const none = await call(you, 'link_set_project', { matter, project: y.id, from: onY.id });
  assert.equal(none.result, 'changed_since');
  assert.equal((none.link as ProjectLink).id, (back.link as ProjectLink).id);

  // Left out, the matter goes on the project whatever it is on now, as callers have always had it.
  const unguarded = await call(you, 'link_set_project', { matter, project: y.id });
  assert.equal(unguarded.result, 'project_set');
  assert.equal((unguarded.replaced as ProjectLink).id, (back.link as ProjectLink).id);
  // On no project, the answer says so; an empty reading is no reading.
  const glass = brief.matters.glass!;
  const nothing = await call(you, 'link_set_project', { matter: glass, project: y.id, from: onY.id });
  assert.equal(nothing.result, 'changed_since');
  assert.equal(nothing.link, null);
  assert.equal(nothing.project, null);
  assert.match(String(nothing.description), /is now on no project\.$/);
  assert.equal((await call(you, 'link_set_project', { matter: glass, project: y.id, from: '' })).result, 'invalid_input');
  assert.deepEqual(await rowsOf(glass), []);
  // Agents still change nothing, reading or not.
  assert.equal((await call(planner, 'link_set_project', { matter: glass, project: y.id, from: 'none' })).result, 'not_allowed');
  assert.deepEqual(await rowsOf(glass), []);
});

test('a link changed between the read and the landing refuses the guarded change, a repeat answers as the first did, and no old link comes back', async () => {
  const x = await newProject('Made-up landing race X');
  const y = await newProject('Made-up landing race Y');
  const z = await newProject('Made-up landing race Z');
  // On no project now, with the links it had kept removed.
  const matter = brief.matters.registration!;
  const kept = (await rowsOf(matter)).length;
  assert.ok((await rowsOf(matter)).every((link) => link.state === 'removed'));
  const since = async () => (await rowsOf(matter)).slice(kept);

  // Read on none; another link lands before this one: the landing is refused.
  const onNone = await linkWork(store).link_set_project!({ caller: you, input: { matter, project: x.id, from: 'none' }, now: new Date() });
  assert.equal(onNone.answer.result, 'project_set');
  const first = (await call(you, 'link_set_project', { matter, project: y.id })).link as ProjectLink;
  assert.equal(await store.land(onNone.writes!), 'clash');
  // Read on the Y link; Y is replaced by Z before the landing: refused.
  const onFirst = await linkWork(store).link_set_project!({ caller: you, input: { matter, project: x.id, from: first.id }, now: new Date() });
  assert.equal(onFirst.answer.result, 'project_set');
  const second = (await call(you, 'link_set_project', { matter, project: z.id })).link as ProjectLink;
  assert.equal(await store.land(onFirst.writes!), 'clash');
  assert.deepEqual((await since()).map((link) => [link.id, link.project, link.state]), [[first.id, y.id, 'removed'], [second.id, z.id, 'active']]);

  // Through the door: another change lands after the work has read; the door reads again and answers changed_since.
  let racer: ProjectLink | undefined;
  const real = linkWork(store);
  const racing = openDoor({
    store,
    operations,
    work: {
      ...partsWork(store, openAccess({ store, setupCode: undefined }), noReaderYet),
      ...plansWork(store),
      ...real,
      async link_set_project(args) {
        const outcome = await real.link_set_project!(args);
        if (racer === undefined) {
          racer = (await call(you, 'link_set_project', { matter, project: y.id })).link as ProjectLink;
        }
        return outcome;
      },
    },
  });
  const raced = (await racing.run(you, 'link_set_project', { request_id: madeUp('request'), matter, project: x.id, from: second.id })).answer;
  assert.equal(raced.result, 'changed_since');
  assert.equal((raced.link as ProjectLink).id, racer!.id);
  assert.deepEqual((await rowsOf(matter)).filter((link) => link.state === 'active').map((link) => [link.id, link.project]), [[racer!.id, y.id]]);
  assert.equal((await since()).filter((link) => link.project === x.id).length, 0, 'X never landed');

  // A repeat answers as the first did, after the matter has moved on, and puts nothing back.
  const other = brief.matters.newsletter!;
  const request = { request_id: madeUp('request'), matter: other, project: x.id, from: 'none' };
  const put = await call(you, 'link_set_project', request);
  assert.equal(put.result, 'project_set');
  const after = (await call(you, 'link_set_project', { matter: other, project: z.id, from: (put.link as ProjectLink).id })).link as ProjectLink;
  assert.deepEqual(await call(you, 'link_set_project', request), put);
  assert.equal((await call(you, 'link_set_project', { ...request, from: after.id })).result, 'request_id_reused');
  const refusedRequest = { request_id: madeUp('request'), matter: other, project: y.id, from: (put.link as ProjectLink).id };
  const refused = await call(you, 'link_set_project', refusedRequest);
  assert.equal(refused.result, 'changed_since');
  assert.deepEqual(await call(you, 'link_set_project', refusedRequest), refused);
  assert.deepEqual((await rowsOf(other)).map((link) => [link.project, link.state]), [[x.id, 'removed'], [z.id, 'active']]);
  const lines = await store.rows<{ result: string }>("SELECT result FROM activity WHERE operation = 'link_set_project' AND on_what = ? ORDER BY rowid", `matter:${other}`);
  assert.deepEqual(lines.map((line) => line.result), ['project_set', 'project_set', 'changed_since']);
});

test('the message and person links stay as they were: their table, their rows and their operations', async () => {
  // The links table's own steps are unchanged; project links are a table of their own.
  assert.equal(linksTables.steps.length, 4);
  assert.ok(!linksTables.steps.join(' ').includes('project'));
  const columns = (await store.rows<{ name: string }>("SELECT name FROM pragma_table_info('links')")).map((column) => column.name);
  assert.deepEqual(columns, ['id', 'kind', 'matter', 'message', 'person', 'state', 'made_by', 'made_at', 'accepted_by', 'accepted_at', 'removed_by', 'removed_at', 'quote', 'sender', 'sent_at']);

  const matter = brief.matters.inspection!;
  const before = await linksOfMatter(store, matter);
  const project = await newProject('Made-up inspection project');
  assert.equal((await call(you, 'link_set_project', { matter, project: project.id })).result, 'project_set');
  assert.deepEqual(await linksOfMatter(store, matter), before, 'a project link adds no row to links');

  // A proposed person is still accepted, and a message still moves, beside a project link.
  const proposed = before.find((link: Link) => link.kind === 'person' && link.state === 'proposed')!;
  assert.equal((await call(you, 'link_accept_person', { link: proposed.id })).result, 'accepted');
  const message = before.find((link: Link) => link.kind === 'message' && link.state === 'active')!;
  const to = brief.matters.glass!;
  assert.equal((await call(you, 'link_move_message', { link: message.id, to })).result, 'moved');
  // The matter keeps its project; the message's move does not take it along.
  assert.equal(((await call(reader, 'link_matter_project', { matter })).project as Plan).id, project.id);
  assert.equal((await call(reader, 'link_matter_project', { matter: to })).result, 'no_project');
});

test('the project links table refuses what is not a project link, and a second link in force for one matter', async () => {
  async function refused(sql: string, ...values: (string | null)[]): Promise<boolean> {
    try {
      await database.prepare(sql).bind(...values).run();
      return false;
    } catch (error) {
      assert.ok(error instanceof Error && /constraint/i.test(error.message), String(error));
      return true;
    }
  }
  const at = '2026-12-04T09:00:00.000Z';
  const link: ProjectLink = { id: newProjectLinkId(), matter: 'aaaa1111', project: 'bbbb2222', state: 'active', made_by: 'you', made_at: at, removed_by: null, removed_at: null };
  assert.throws(() => projectLinkWrite({ ...link, removed_by: 'you' }), TypeError);
  assert.throws(() => projectLinkWrite({ ...link, state: 'removed' }), TypeError);
  const insert = 'INSERT INTO links_projects (id, matter, project, state, made_by, made_at, removed_by, removed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)';
  assert.equal(await refused(insert, newProjectLinkId(), 'aaaa1111', 'bbbb2222', 'active', 'you', at, 'you', null), true, 'half a removal');
  assert.equal(await refused(insert, newProjectLinkId(), 'aaaa1111', 'bbbb2222', 'removed', 'you', at, null, null), true, 'removed by no one');
  assert.equal(await refused(insert, newProjectLinkId(), 'aaaa1111', 'bbbb2222', 'proposed', 'you', at, null, null), true, 'a state it does not have');

  assert.equal(await store.land([projectLinkWrite(link)]), 'landed');
  // A second in force for the same matter, on any project, is refused; a removed one stands beside it.
  assert.equal(await store.land([projectLinkWrite({ ...link, id: newProjectLinkId(), project: 'cccc3333' })]), 'clash');
  assert.equal(await store.land([projectLinkWrite({ ...link, id: newProjectLinkId(), state: 'removed', removed_by: 'you', removed_at: at })]), 'landed');
  // Another matter on the same project is another matter.
  assert.equal(await store.land([projectLinkWrite({ ...link, id: newProjectLinkId(), matter: 'dddd4444' })]), 'landed');
});
