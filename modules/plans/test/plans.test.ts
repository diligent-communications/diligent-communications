// Projects, goals and their dated steps, through the door, on a test
// install's own database. Every name is made up.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { Answer } from '../../../contracts/operation.ts';
import type { Caller } from '../../../contracts/who.ts';
import { PART_TABLES } from '../../host/src/parts.ts';
import { madeUp, startInstall } from '../../host/test/helpers/local-install.ts';
import type { Database, Install } from '../../host/test/helpers/local-install.ts';
import { openDoor } from '../../operations/src/door.ts';
import type { Door } from '../../operations/src/door.ts';
import { openStore } from '../../store/src/store.ts';
import type { Store } from '../../store/src/store.ts';
import { plansOperations, plansWork } from '../src/operations.ts';
import { newPlanId, planById, planWrite, plansByIds, plansTables, stepById, stillOpenPlan } from '../src/plans.ts';
import type { Plan, Step } from '../src/plans.ts';

let install: Install;
let database: Database;
let store: Store;
let door: Door;

// The program's own parts, and the plans tables until the program lists them itself.
const tables = PART_TABLES.includes(plansTables) ? PART_TABLES : [...PART_TABLES, plansTables];

const you: Caller = { kind: 'you', session: 'ab12' };
const reader: Caller = { kind: 'agent', id: 'r1ad', name: 'reader', level: 'read', on: true };
const planner: Caller = { kind: 'agent', id: '4f2a', name: 'planner', level: 'prepare', on: true };

before(async () => {
  install = await startInstall();
  database = await install.database();
  store = await openStore(database as unknown as D1Database, tables);
  door = openDoor({ store, operations: plansOperations, work: plansWork(store) });
});

after(async () => {
  await install?.close();
});

async function call(caller: Caller, name: string, input: Record<string, unknown> = {}): Promise<Answer> {
  const operation = plansOperations.find((one) => one.name === name)!;
  const withId = operation.request_id && input.request_id === undefined ? { request_id: madeUp('request'), ...input } : input;
  return (await door.run(caller, name, withId)).answer;
}

async function newProject(name: string): Promise<Plan> {
  const made = await call(you, 'project_create', { name });
  assert.equal(made.result, 'created');
  return made.project as Plan;
}

async function newGoal(name: string): Promise<Plan> {
  const made = await call(you, 'goal_create', { name });
  assert.equal(made.result, 'created');
  return made.goal as Plan;
}

async function stepsOf(plan: Plan): Promise<Step[]> {
  return (await call(you, `${plan.kind}_get`, { [plan.kind]: plan.id })).steps as Step[];
}

async function activityOn(on: string): Promise<{ who: string; operation: string; result: string }[]> {
  return store.rows('SELECT who, operation, result FROM activity WHERE on_what = ? ORDER BY rowid', on);
}

test('every plans operation is a well-formed operation, and the door serves them with their work and nothing else', () => {
  const names = plansOperations.map((operation) => operation.name).sort();
  assert.deepEqual(names, [
    'goal_close',
    'goal_create',
    'goal_edit',
    'goal_get',
    'goal_list',
    'project_close',
    'project_create',
    'project_edit',
    'project_get',
    'project_list',
    'step_accept',
    'step_add',
    'step_complete',
    'step_decline',
    'step_edit',
    'step_suggest',
  ]);
  assert.deepEqual(Object.keys(plansWork(store)).sort(), names);
  // Only reads are open to every agent, and only a suggestion to an agent that prepares.
  const levels = Object.fromEntries(plansOperations.map((operation) => [operation.name, operation.level]));
  for (const name of names) {
    const expected = name.endsWith('_list') || name.endsWith('_get') ? 'read' : name === 'step_suggest' ? 'prepare' : 'you';
    assert.equal(levels[name], expected, name);
  }
});

test('a project and a goal are each made, listed, read, renamed and closed on their own ID, which never changes', async () => {
  const project = await newProject('Made-up fence line');
  const goal = await newGoal('Made-up inspection checklist');
  assert.notEqual(project.id, goal.id);
  assert.equal(project.state, 'open');
  assert.equal(project.made_by, 'you');

  // Each kind lists its own and reads only its own: a goal's ID is no project.
  const projects = (await call(reader, 'project_list')).projects as Plan[];
  assert.ok(projects.some((one) => one.id === project.id));
  assert.ok(!projects.some((one) => one.id === goal.id));
  assert.ok(((await call(reader, 'goal_list')).goals as Plan[]).some((one) => one.id === goal.id));
  assert.equal((await call(reader, 'project_get', { project: goal.id })).result, 'unknown_project');
  assert.equal((await call(reader, 'goal_get', { goal: project.id })).result, 'unknown_goal');

  const renamed = await call(you, 'project_edit', { project: project.id, name: 'Made-up fence line, east side' });
  assert.equal(renamed.result, 'changed');
  assert.equal((renamed.project as Plan).id, project.id);
  assert.equal((renamed.project as Plan).version, 2);
  assert.equal((await call(you, 'project_edit', { project: project.id, name: 'Made-up fence line, east side' })).result, 'already_so');

  const closed = await call(you, 'project_close', { project: project.id });
  assert.equal(closed.result, 'closed');
  assert.equal((await call(you, 'project_close', { project: project.id })).result, 'already_so');
  // A closed project is left out of the list unless asked for, and still read by its ID.
  assert.ok(!((await call(you, 'project_list')).projects as Plan[]).some((one) => one.id === project.id));
  assert.ok(((await call(you, 'project_list', { closed_too: true })).projects as Plan[]).some((one) => one.id === project.id));
  const read = (await call(reader, 'project_get', { project: project.id })).project as Plan;
  assert.deepEqual(
    { id: read.id, name: read.name, state: read.state, closed_by: read.closed_by },
    { id: project.id, name: 'Made-up fence line, east side', state: 'closed', closed_by: 'you' },
  );

  const goalClosed = await call(you, 'goal_close', { goal: goal.id });
  assert.equal(goalClosed.result, 'closed');
  assert.equal((goalClosed.goal as Plan).id, goal.id);

  // What landed is in the database itself: a store opened afresh reads it.
  const again = await openStore(database as unknown as D1Database, tables);
  assert.equal((await planById(again, project.id))?.name, 'Made-up fence line, east side');
  assert.equal((await planById(again, goal.id))?.state, 'closed');

  // Each change is recorded on its own plan, by the person.
  assert.deepEqual(
    (await activityOn(`project:${project.id}`)).map((line) => [line.who, line.operation, line.result]),
    [
      ['you', 'project_create', 'created'],
      ['you', 'project_edit', 'changed'],
      ['you', 'project_edit', 'already_so'],
      ['you', 'project_close', 'closed'],
      ['you', 'project_close', 'already_so'],
    ],
  );
});

test('dated steps are added, edited and completed on a project and on a goal alike', async () => {
  for (const plan of [await newProject('Made-up driveway'), await newGoal('Made-up safety training')]) {
    const later = await call(you, 'step_add', { plan: plan.id, title: 'Order made-up posts', due: '2026-12-11' });
    assert.equal(later.result, 'added');
    const sooner = await call(you, 'step_add', { plan: plan.id, title: 'Mark the made-up boundary', due: '2026-12-09' });
    const step = sooner.step as Step;
    assert.equal(step.state, 'open');

    // Steps are read by date.
    assert.deepEqual((await stepsOf(plan)).map((one) => one.title), ['Mark the made-up boundary', 'Order made-up posts']);

    const edited = await call(you, 'step_edit', { step: step.id, title: 'Mark the made-up boundary line', due: '2026-12-12' });
    assert.equal(edited.result, 'changed');
    assert.equal((edited.step as Step).id, step.id);
    assert.deepEqual((await stepsOf(plan)).map((one) => one.title), ['Order made-up posts', 'Mark the made-up boundary line']);
    assert.equal((await call(you, 'step_edit', { step: step.id, due: '2026-12-12' })).result, 'already_so');

    const done = await call(you, 'step_complete', { step: step.id });
    assert.equal(done.result, 'done');
    assert.equal((done.step as Step).done_by, 'you');
    assert.equal((await call(you, 'step_complete', { step: step.id })).result, 'already_so');
    assert.equal((await stepById(store, step.id))?.state, 'done');
  }

  const project = await newProject('Made-up gate');
  // A date that is not a real day, or not written as one, is refused and changes nothing.
  for (const due of ['2026-02-30', '12/09/2026', '2026-1-9x']) {
    assert.equal((await call(you, 'step_add', { plan: project.id, title: 'A made-up step', due })).result, 'invalid_input', due);
  }
  assert.equal((await call(you, 'step_add', { plan: 'ffffffffffffffff', title: 'A made-up step', due: '2026-12-09' })).result, 'unknown_plan');
  assert.equal((await call(you, 'step_edit', { step: 'ffffffffffffffff', title: 'Nothing' })).result, 'unknown_step');
  assert.deepEqual(await stepsOf(project), []);

  // A closed plan takes no new step.
  await call(you, 'project_close', { project: project.id });
  assert.equal((await call(you, 'step_add', { plan: project.id, title: 'A made-up step', due: '2026-12-09' })).result, 'plan_closed');
  assert.deepEqual(await stepsOf(project), []);
});

test("an agent's suggested step waits for the person: it is not one of the plan's steps until the person accepts it, and only the person can", async () => {
  const project = await newProject('Made-up shed');

  // An agent that only reads may read and do nothing else.
  assert.equal((await call(reader, 'project_get', { project: project.id })).result, 'project');
  for (const [name, input] of [
    ['project_create', { name: 'Made-up' }],
    ['project_edit', { project: project.id, name: 'Made-up' }],
    ['step_suggest', { plan: project.id, title: 'Made-up', due: '2026-12-10' }],
  ] as const) {
    assert.equal((await call(reader, name, input)).result, 'not_allowed', name);
  }

  const suggested = await call(planner, 'step_suggest', { plan: project.id, title: 'Confirm made-up post delivery', due: '2026-12-11' });
  assert.equal(suggested.result, 'suggested');
  const step = suggested.step as Step;
  assert.deepEqual({ state: step.state, made_by: step.made_by }, { state: 'suggested', made_by: 'agent:4f2a' });

  // The agent cannot make, edit, complete, close or accept anything.
  for (const [name, input] of [
    ['step_accept', { step: step.id }],
    ['step_decline', { step: step.id }],
    ['step_complete', { step: step.id }],
    ['step_edit', { step: step.id, title: 'Made-up' }],
    ['step_add', { plan: project.id, title: 'Made-up', due: '2026-12-10' }],
    ['project_close', { project: project.id }],
  ] as const) {
    assert.equal((await call(planner, name, input)).result, 'not_allowed', name);
  }
  // Shown, marked as a suggestion, and not done until it is accepted.
  assert.deepEqual((await stepsOf(project)).map((one) => [one.title, one.state]), [['Confirm made-up post delivery', 'suggested']]);
  assert.equal((await call(you, 'step_complete', { step: step.id })).result, 'not_accepted');
  assert.equal((await planById(store, project.id))?.version, 1, 'a suggestion changes nothing of the plan');

  const accepted = await call(you, 'step_accept', { step: step.id, version: step.version });
  assert.equal(accepted.result, 'accepted');
  assert.deepEqual(
    { state: (accepted.step as Step).state, made_by: (accepted.step as Step).made_by, accepted_by: (accepted.step as Step).accepted_by },
    { state: 'open', made_by: 'agent:4f2a', accepted_by: 'you' },
  );
  assert.equal((await call(you, 'step_accept', { step: step.id })).result, 'already_so');
  assert.equal((await call(you, 'step_complete', { step: step.id })).result, 'done');

  // A suggestion the person declines is kept, left out of the steps, and never suggested again.
  const other = (await call(planner, 'step_suggest', { plan: project.id, title: 'Paint the made-up shed', due: '2026-12-20' })).step as Step;
  assert.equal((await call(you, 'step_decline', { step: other.id })).result, 'declined');
  assert.equal((await stepById(store, other.id))?.state, 'declined');
  assert.deepEqual((await stepsOf(project)).map((one) => one.id), [step.id]);
  const again = await call(planner, 'step_suggest', { plan: project.id, title: 'Paint the made-up shed', due: '2026-12-20' });
  assert.equal(again.result, 'already_so');
  assert.equal((again.step as Step).id, other.id);

  // A suggestion the person reworded is the person's: the same suggestion made
  // again does not bring the agent's words back.
  const third = (await call(planner, 'step_suggest', { plan: project.id, title: 'Call the made-up supplier', due: '2026-12-15' })).step as Step;
  assert.equal((await call(you, 'step_edit', { step: third.id, title: 'Call the made-up supplier about posts' })).result, 'changed');
  assert.equal((await call(planner, 'step_suggest', { plan: project.id, title: 'Call the made-up supplier', due: '2026-12-15' })).result, 'already_so');
  assert.equal((await stepById(store, third.id))?.title, 'Call the made-up supplier about posts');

  // Each change is recorded on the project, under who made it, refusals included.
  const lines = (await activityOn(`project:${project.id}`)).map((line) => [line.who, line.operation, line.result]);
  assert.deepEqual(lines.slice(0, 3), [
    ['you', 'project_create', 'created'],
    ['agent:4f2a', 'step_suggest', 'suggested'],
    ['you', 'step_complete', 'not_accepted'],
  ]);
  assert.ok(lines.some(([who, operation, result]) => who === 'you' && operation === 'step_accept' && result === 'accepted'));
  const refused = await store.rows<{ n: number }>("SELECT COUNT(*) AS n FROM activity WHERE who = 'agent:4f2a' AND result = 'not_allowed'");
  assert.ok(refused[0]!.n >= 6);
});

test('a repeat with the same request ID answers as the first did and makes no second change, and the same ID with another input is refused', async () => {
  const request = { request_id: madeUp('request'), name: 'Made-up repeat project' };
  const first = await call(you, 'project_create', request);
  const repeat = await call(you, 'project_create', request);
  assert.deepEqual(repeat, first);
  const named = ((await call(you, 'project_list')).projects as Plan[]).filter((one) => one.name === 'Made-up repeat project');
  assert.equal(named.length, 1);
  assert.equal((await call(you, 'project_create', { ...request, name: 'Another made-up name' })).result, 'request_id_reused');

  // An acceptance repeated after the step was completed answers as it first did,
  // and leaves the step done.
  const project = first.project as Plan;
  const step = (await call(planner, 'step_suggest', { plan: project.id, title: 'A made-up repeat step', due: '2026-12-09' })).step as Step;
  const accept = { request_id: madeUp('request'), step: step.id };
  const accepted = await call(you, 'step_accept', accept);
  assert.equal(accepted.result, 'accepted');
  assert.equal((await call(you, 'step_complete', { step: step.id })).result, 'done');
  assert.deepEqual(await call(you, 'step_accept', accept), accepted);
  assert.equal((await stepById(store, step.id))?.state, 'done');

  // A suggestion repeated with its request ID is one suggestion.
  const suggest = { request_id: madeUp('request'), plan: project.id, title: 'A made-up second step', due: '2026-12-10' };
  const once = await call(planner, 'step_suggest', suggest);
  assert.deepEqual(await call(planner, 'step_suggest', suggest), once);
  assert.equal((await stepsOf(project)).filter((one) => one.title === 'A made-up second step').length, 1);
});

test('a change from a page showing an older version is not written over what changed since', async () => {
  const project = await newProject('Made-up stale project');
  // The person renames it on one device; another device still shows version 1.
  assert.equal((await call(you, 'project_edit', { project: project.id, name: 'Made-up renamed project', version: 1 })).result, 'changed');
  const stale = await call(you, 'project_edit', { project: project.id, name: 'Made-up older wish', version: 1 });
  assert.equal(stale.result, 'changed_since');
  assert.equal((stale.project as Plan).name, 'Made-up renamed project');
  assert.equal((await call(you, 'project_close', { project: project.id, version: 1 })).result, 'changed_since');
  assert.equal((await planById(store, project.id))?.state, 'open');

  // The person rewords a suggestion on one device, and accepts it from a page
  // still showing the agent's words: that acceptance is refused.
  const step = (await call(planner, 'step_suggest', { plan: project.id, title: 'A made-up suggestion', due: '2026-12-09' })).step as Step;
  assert.equal((await call(you, 'step_edit', { step: step.id, due: '2026-12-10', version: step.version })).result, 'changed');
  const staleAccept = await call(you, 'step_accept', { step: step.id, version: step.version });
  assert.equal(staleAccept.result, 'changed_since');
  assert.equal((await stepById(store, step.id))?.state, 'suggested');
  assert.equal((await call(you, 'step_accept', { step: step.id, version: step.version + 1 })).result, 'accepted');
  // A decline from a page read before the acceptance answers changed_since.
  assert.equal((await call(you, 'step_decline', { step: step.id })).result, 'changed_since');
  assert.equal((await stepById(store, step.id))?.state, 'open');

  // An acceptance from a page read before the suggestion was declined, or
  // before its plan was closed, writes nothing.
  const declined = (await call(planner, 'step_suggest', { plan: project.id, title: 'A made-up declined suggestion', due: '2026-12-11' })).step as Step;
  assert.equal((await call(you, 'step_decline', { step: declined.id })).result, 'declined');
  assert.equal((await call(you, 'step_accept', { step: declined.id })).result, 'changed_since');
  assert.equal((await call(you, 'step_edit', { step: declined.id, title: 'Made-up' })).result, 'changed_since');
  assert.equal((await call(you, 'step_complete', { step: declined.id })).result, 'changed_since');
  const waiting = (await call(planner, 'step_suggest', { plan: project.id, title: 'A made-up late suggestion', due: '2026-12-12' })).step as Step;
  assert.equal((await call(you, 'project_close', { project: project.id })).result, 'closed');
  assert.equal((await call(you, 'step_accept', { step: waiting.id })).result, 'plan_closed');
  assert.equal((await stepById(store, waiting.id))?.state, 'suggested');
  assert.equal((await call(planner, 'step_suggest', { plan: project.id, title: 'Another made-up', due: '2026-12-12' })).result, 'plan_closed');
});

test('two changes at once never write over each other', async () => {
  const project = await newProject('Made-up busy project');
  for (let round = 0; round < 4; round += 1) {
    const step = (await call(planner, 'step_suggest', { plan: project.id, title: `A made-up contested step ${round}`, due: '2026-12-09' })).step as Step;
    const [accept, decline]: Answer[] = await Promise.all([call(you, 'step_accept', { step: step.id }), call(you, 'step_decline', { step: step.id })]);
    const now = (await stepById(store, step.id))!;
    // Exactly one of them changed the step, and the other says it found it changed.
    const won = [accept.result, decline.result].filter((result) => result === 'accepted' || result === 'declined');
    assert.equal(won.length, 1, `${accept.result} and ${decline.result}`);
    assert.equal(now.state, won[0] === 'accepted' ? 'open' : 'declined');
    assert.equal(now.version, 2);
    assert.ok(now.accepted_by === null || now.declined_by === null);
  }

  // The same suggestion sent twice at once, under two request IDs, is made once.
  const both = await Promise.all([
    call(planner, 'step_suggest', { plan: project.id, title: 'A made-up twin step', due: '2026-12-14' }),
    call(planner, 'step_suggest', { plan: project.id, title: 'A made-up twin step', due: '2026-12-14' }),
  ]);
  assert.deepEqual(both.map((answer) => answer.result).sort(), ['already_so', 'suggested']);
  assert.equal((await stepsOf(project)).filter((one) => one.title === 'A made-up twin step').length, 1);

  // A step added while its plan is being closed lands only if the plan was still open.
  const other = await newProject('Made-up closing project');
  const [added, closed]: Answer[] = await Promise.all([
    call(you, 'step_add', { plan: other.id, title: 'A made-up racing step', due: '2026-12-09' }),
    call(you, 'project_close', { project: other.id }),
  ]);
  assert.equal(closed.result, 'closed');
  const steps = await stepsOf(other);
  assert.equal(steps.length, added.result === 'added' ? 1 : 0);
});

test('the tables refuse what is not a plan or a step, whatever the code checks, and plans are read by ID in one query', async () => {
  async function refused(sql: string, ...values: (string | number | null)[]): Promise<boolean> {
    try {
      await database.prepare(sql).bind(...values).run();
      return false;
    } catch (error) {
      assert.ok(error instanceof Error && /constraint/i.test(error.message), String(error));
      return true;
    }
  }
  const at = '2026-12-04T09:00:00.000Z';
  const plan: Plan = { id: newPlanId(), kind: 'project', name: 'A made-up row', state: 'open', version: 1, made_by: 'you', made_at: at, changed_by: null, changed_at: null, closed_by: null, closed_at: null };
  assert.throws(() => planWrite({ ...plan, name: 'x'.repeat(201) }), TypeError);
  const tooLong = planWrite({ ...plan, name: 'x' });
  assert.equal(await refused(tooLong.sql, ...tooLong.values.map((value, index) => (index === 2 ? 'x'.repeat(201) : value))), true, 'a name over 200');
  assert.equal(await refused(tooLong.sql, ...tooLong.values.map((value, index) => (index === 3 ? 'closed' : value))), true, 'closed with no one who closed it');
  assert.equal(await store.land([planWrite(plan)]), 'landed');

  const step = `INSERT INTO plans_steps (id, plan, title, due, state, version, suggested_title, suggested_due, made_by, made_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?, 'you', ?)`;
  assert.equal(await refused(step, newPlanId(), plan.id, 'A step', '2026-02-30', 'open', null, null, at), true, 'a date that is no day');
  assert.equal(await refused(step, newPlanId(), plan.id, 'A step', '2026-12-09T00:00', 'open', null, null, at), true, 'a time, not a date');
  assert.equal(await refused(step, newPlanId(), 'ffffffffffffffff', 'A step', '2026-12-09', 'open', null, null, at), true, 'a plan that does not exist');
  assert.equal(await refused(step, newPlanId(), plan.id, 'A step', '2026-12-09', 'suggested', null, null, at), true, 'a suggestion with no suggested words');
  assert.equal(await refused(step, newPlanId(), plan.id, 'A step', '2026-12-09', 'done', null, null, at), true, 'done with no one who did it');

  // A guard another part adds lands only while the plan is open and of the kind it names.
  assert.equal(await store.land([stillOpenPlan(plan.id, 'project')]), 'landed');
  assert.equal(await store.land([stillOpenPlan(plan.id, 'goal')]), 'clash');

  let queries = 0;
  const counted: Store = { ...store, rows: (...args) => ((queries += 1), store.rows(...args)) };
  const many = Array.from({ length: 60 }, (_, index): Plan => ({ ...plan, id: newPlanId(), name: `Made-up plan ${index}` }));
  assert.equal(await store.land(many.map(planWrite)), 'landed');
  const found = await plansByIds(counted, [...many.map((one) => one.id), plan.id, 'ffffffffffffffff']);
  assert.equal(queries, 1);
  assert.equal(found.length, 61);
  assert.deepEqual(await plansByIds(counted, []), []);
  assert.equal(queries, 1);
});
