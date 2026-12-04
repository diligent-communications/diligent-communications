import { isRecord, isUtcTime } from '../../../contracts/record-fields.ts';
import { isWho } from '../../../contracts/who.ts';
import type { Who } from '../../../contracts/who.ts';
import type { Write } from '../../../contracts/operation.ts';
import { stillTrue } from '../../store/src/store.ts';
import type { Store, Tables } from '../../store/src/store.ts';

// A project and a goal are each one plan: the same row, told apart by kind,
// each with its own ID. Both are built from one block, steps with dates.
export const PLAN_KINDS = ['project', 'goal'] as const;
export type PlanKind = (typeof PLAN_KINDS)[number];

export const PLAN_STATES = ['open', 'closed'] as const;
export type PlanState = (typeof PLAN_STATES)[number];

// A step the person adds is open at once. One an agent suggests is
// `suggested`, outside the plan's steps, until the person accepts it, when it
// is open, or declines it, when it is kept as declined.
export const STEP_STATES = ['suggested', 'open', 'done', 'declined'] as const;
export type StepState = (typeof STEP_STATES)[number];

// The most characters a plan's name and a step's title may hold. The table
// steps below hold the same numbers written out, so a shipped step never
// changes when one of these does.
export const PLAN_LIMITS = { name: 200, title: 200 } as const;

export type Plan = {
  id: string;
  kind: PlanKind;
  name: string;
  state: PlanState;
  // Counts every change to the row, from 1. A caller that sends the version
  // it saw is refused when the row has changed since.
  version: number;
  made_by: Who;
  made_at: string;
  changed_by: Who | null;
  changed_at: string | null;
  closed_by: Who | null;
  closed_at: string | null;
};

export type Step = {
  id: string;
  plan: string;
  title: string;
  // A calendar date, such as 2026-12-09. A step has no time of day.
  due: string;
  state: StepState;
  version: number;
  made_by: Who;
  made_at: string;
  changed_by: Who | null;
  changed_at: string | null;
  accepted_by: Who | null;
  accepted_at: string | null;
  done_by: Who | null;
  done_at: string | null;
  declined_by: Who | null;
  declined_at: string | null;
};

export const plansTables: Tables = {
  part: 'plans',
  steps: [
    `CREATE TABLE plans (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('project', 'goal')),
      name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
      state TEXT NOT NULL CHECK (state IN ('open', 'closed')),
      version INTEGER NOT NULL CHECK (version >= 1),
      made_by TEXT NOT NULL,
      made_at TEXT NOT NULL,
      changed_by TEXT,
      changed_at TEXT,
      closed_by TEXT,
      closed_at TEXT,
      CHECK ((changed_by IS NULL) = (changed_at IS NULL)),
      CHECK ((state = 'closed') = (closed_by IS NOT NULL AND closed_at IS NOT NULL)),
      CHECK ((closed_by IS NULL) = (closed_at IS NULL))
    ) STRICT`,
    'CREATE INDEX plans_by_kind ON plans (kind, state, made_at)',
    `CREATE TABLE plans_steps (
      id TEXT PRIMARY KEY,
      plan TEXT NOT NULL REFERENCES plans (id),
      title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
      due TEXT NOT NULL CHECK (due GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]' AND date(due) = due),
      state TEXT NOT NULL CHECK (state IN ('suggested', 'open', 'done', 'declined')),
      version INTEGER NOT NULL CHECK (version >= 1),
      suggested_title TEXT CHECK (suggested_title IS NULL OR length(suggested_title) BETWEEN 1 AND 200),
      suggested_due TEXT,
      made_by TEXT NOT NULL,
      made_at TEXT NOT NULL,
      changed_by TEXT,
      changed_at TEXT,
      accepted_by TEXT,
      accepted_at TEXT,
      done_by TEXT,
      done_at TEXT,
      declined_by TEXT,
      declined_at TEXT,
      CHECK ((suggested_title IS NULL) = (suggested_due IS NULL)),
      CHECK (state <> 'suggested' OR suggested_title IS NOT NULL),
      CHECK ((changed_by IS NULL) = (changed_at IS NULL)),
      CHECK ((accepted_by IS NULL) = (accepted_at IS NULL)),
      CHECK (accepted_by IS NULL OR suggested_title IS NOT NULL),
      CHECK ((state = 'done') = (done_by IS NOT NULL AND done_at IS NOT NULL)),
      CHECK ((done_by IS NULL) = (done_at IS NULL)),
      CHECK ((state = 'declined') = (declined_by IS NOT NULL AND declined_at IS NOT NULL)),
      CHECK ((declined_by IS NULL) = (declined_at IS NULL))
    ) STRICT`,
    'CREATE INDEX plans_steps_by_plan ON plans_steps (plan, due)',
  ],
};

const PLAN_COLUMNS = 'id, kind, name, state, version, made_by, made_at, changed_by, changed_at, closed_by, closed_at';
const STEP_COLUMNS =
  'id, plan, title, due, state, version, made_by, made_at, changed_by, changed_at, accepted_by, accepted_at, done_by, done_at, declined_by, declined_at';

// A new ID for a plan or a step: 16 lowercase hex digits from the runtime's
// own random generator.
export function newPlanId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(8)), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

// True for a real calendar date written as YYYY-MM-DD.
export function isDay(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }
  const day = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(day.getTime()) && day.toISOString().slice(0, 10) === value;
}

function isName(value: unknown, limit: number): value is string {
  return typeof value === 'string' && value.length >= 1 && value.length <= limit && value.isWellFormed() && value === value.trim();
}

function whoAndWhen(who: unknown, at: unknown): boolean {
  return (who === null && at === null) || (isWho(who) && isUtcTime(at));
}

export function isPlan(value: unknown): value is Plan {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    PLAN_KINDS.some((kind) => kind === value.kind) &&
    isName(value.name, PLAN_LIMITS.name) &&
    PLAN_STATES.some((state) => state === value.state) &&
    Number.isInteger(value.version) &&
    (value.version as number) >= 1 &&
    isWho(value.made_by) &&
    isUtcTime(value.made_at) &&
    whoAndWhen(value.changed_by, value.changed_at) &&
    whoAndWhen(value.closed_by, value.closed_at) &&
    (value.state === 'closed') === (value.closed_by !== null)
  );
}

// The write that adds one plan. A value that is not exactly a plan is refused
// here, before it can be written.
export function planWrite(plan: Plan): Write {
  if (!isPlan(plan)) {
    throw new TypeError('A plan must be exactly a project or a goal, within its limits.');
  }
  return {
    sql: `INSERT INTO plans (${PLAN_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    values: [plan.id, plan.kind, plan.name, plan.state, plan.version, plan.made_by, plan.made_at, plan.changed_by, plan.changed_at, plan.closed_by, plan.closed_at],
  };
}

// The write that adds one step. `suggested` is the title and date as an
// agent suggested them, kept unchanged on the row whatever the person later
// makes of it, so the same suggestion is never made twice.
export function stepWrite(step: Step, suggested: { title: string; due: string } | null): Write {
  if (!isName(step.title, PLAN_LIMITS.title) || !isDay(step.due) || (suggested !== null && (!isName(suggested.title, PLAN_LIMITS.title) || !isDay(suggested.due)))) {
    throw new TypeError('A step must have a title within its limit and a real date.');
  }
  return {
    sql: `INSERT INTO plans_steps (${STEP_COLUMNS}, suggested_title, suggested_due) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    values: [
      step.id,
      step.plan,
      step.title,
      step.due,
      step.state,
      step.version,
      step.made_by,
      step.made_at,
      step.changed_by,
      step.changed_at,
      step.accepted_by,
      step.accepted_at,
      step.done_by,
      step.done_at,
      step.declined_by,
      step.declined_at,
      suggested?.title ?? null,
      suggested?.due ?? null,
    ],
  };
}

export async function planById(store: Store, id: string): Promise<Plan | undefined> {
  const [found] = await store.rows<Plan>(`SELECT ${PLAN_COLUMNS} FROM plans WHERE id = ?`, id);
  return found;
}

// The plans of one kind, oldest first. Closed ones are left out unless asked
// for. One query.
export async function plansOfKind(store: Store, kind: PlanKind, closedToo: boolean): Promise<Plan[]> {
  return store.rows<Plan>(
    `SELECT ${PLAN_COLUMNS} FROM plans WHERE kind = ? AND (? = 1 OR state = 'open') ORDER BY made_at, rowid`,
    kind,
    closedToo ? 1 : 0,
  );
}

// The plans with these IDs, of either kind and in either state, in no order.
// An ID no plan has is left out. One query however many there are: the IDs
// go as one value. Links and the Brief read a linked project's name here, so a
// renamed or closed project is shown as it now is under the same ID.
export async function plansByIds(store: Store, ids: readonly string[]): Promise<Plan[]> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) {
    return [];
  }
  return store.rows<Plan>(`SELECT ${PLAN_COLUMNS} FROM plans WHERE id IN (SELECT value FROM json_each(?))`, JSON.stringify(unique));
}

export async function stepById(store: Store, id: string): Promise<Step | undefined> {
  const [found] = await store.rows<Step>(`SELECT ${STEP_COLUMNS} FROM plans_steps WHERE id = ?`, id);
  return found;
}

// The steps of one plan that are not declined, by date, then oldest first.
// Suggestions are among them, marked `suggested`. One query.
export async function stepsOfPlan(store: Store, plan: string): Promise<Step[]> {
  return store.rows<Step>(`SELECT ${STEP_COLUMNS} FROM plans_steps WHERE plan = ? AND state <> 'declined' ORDER BY due, made_at, rowid`, plan);
}

// The step an agent's suggestion would repeat, in any state, declined
// included: one with the same title and date as it now has, or as it was
// first suggested.
export async function sameSuggestion(store: Store, plan: string, title: string, due: string): Promise<Step | undefined> {
  const [found] = await store.rows<Step>(
    `SELECT ${STEP_COLUMNS} FROM plans_steps WHERE plan = ? AND ((title = ? AND due = ?) OR (suggested_title = ? AND suggested_due = ?)) ORDER BY made_at, rowid LIMIT 1`,
    plan,
    title,
    due,
    title,
    due,
  );
  return found;
}

// A write that changes nothing and makes the landing clash unless the plan is
// still as it was read: the same version, so the same name and state.
export function stillPlan(plan: Plan): Write {
  return stillTrue('SELECT 1 FROM plans WHERE id = ? AND version = ?', [plan.id, plan.version]);
}

// A write that makes the landing clash unless the plan of that ID is still
// open and of that kind. Another part adds it when what it writes rests on
// the plan, such as a link from a matter to a project.
export function stillOpenPlan(id: string, kind: PlanKind): Write {
  return stillTrue("SELECT 1 FROM plans WHERE id = ? AND kind = ? AND state = 'open'", [id, kind]);
}

// The project end of a matter's link to a project, as Links takes it: a
// project read by its ID as it now is, open or closed, renamed or not. A goal
// is never a project end. The program hands this to Links.
export function projectEnds(store: Store): {
  project(id: string): Promise<{ id: string; name: string; state: PlanState } | undefined>;
  projects(ids: readonly string[]): Promise<{ id: string; name: string; state: PlanState }[]>;
  stillOpenProject(id: string): Write;
} {
  const end = (plan: Plan) => ({ id: plan.id, name: plan.name, state: plan.state });
  return {
    async project(id) {
      const plan = await planById(store, id);
      return plan?.kind === 'project' ? end(plan) : undefined;
    },
    async projects(ids) {
      return (await plansByIds(store, ids)).filter((plan) => plan.kind === 'project').map(end);
    },
    stillOpenProject: (id) => stillOpenPlan(id, 'project'),
  };
}

export function stillStep(step: Step): Write {
  return stillTrue('SELECT 1 FROM plans_steps WHERE id = ? AND version = ?', [step.id, step.version]);
}

// A write that makes the landing clash if a step with this title and date,
// now or as first suggested, landed on the plan since it was read.
export function noSameSuggestion(plan: string, title: string, due: string): Write {
  return stillTrue(
    'SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM plans_steps WHERE plan = ? AND ((title = ? AND due = ?) OR (suggested_title = ? AND suggested_due = ?)))',
    [plan, title, due, title, due],
  );
}
