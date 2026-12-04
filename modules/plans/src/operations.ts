import type { Answer, InputField, Operation, Outcome, Work, Write } from '../../../contracts/operation.ts';
import { whoOf } from '../../../contracts/who.ts';
import type { Who } from '../../../contracts/who.ts';
import type { Store } from '../../store/src/store.ts';
import {
  PLAN_LIMITS,
  isDay,
  newPlanId,
  noSameSuggestion,
  planById,
  planWrite,
  plansOfKind,
  sameSuggestion,
  stepById,
  stepWrite,
  stepsOfPlan,
  stillOpenPlan,
  stillPlan,
  stillStep,
} from './plans.ts';
import type { Plan, PlanKind, Step } from './plans.ts';

const VERSION_MAX = 1_000_000_000;

const idField = (meaning: string): InputField => ({ kind: 'text', meaning, required: true, max: 64 });
const nameField: InputField = { kind: 'text', meaning: 'The name.', required: true, max: PLAN_LIMITS.name };
const titleField = (required: boolean): InputField => ({ kind: 'text', meaning: 'What the step is.', required, max: PLAN_LIMITS.title });
const dueField = (required: boolean): InputField => ({ kind: 'text', meaning: 'The date of the step, as YYYY-MM-DD.', required, min: 10, max: 10 });
const versionField: InputField = {
  kind: 'count',
  meaning: 'The version the caller was shown. When given, a change made since is not written over: the answer is changed_since.',
  required: false,
  min: 1,
  max: VERSION_MAX,
};

// The operations of one kind of plan: a project or a goal. The two kinds
// have the same operations under their own names and results.
function planOperations(kind: PlanKind): Operation[] {
  const unknown = `unknown_${kind}`;
  const noSuch = `No ${kind} has that ID.`;
  const plural = `${kind}s`;
  return [
    {
      name: `${kind}_create`,
      part: 'plans',
      meaning: `Make a ${kind}. It is open, with no steps.`,
      level: 'you',
      changes: true,
      request_id: true,
      input: { name: nameField },
      results: { created: `The ${kind} was made.` },
    },
    {
      name: `${kind}_list`,
      part: 'plans',
      meaning: `The ${plural}, oldest first. Closed ones only when asked for.`,
      level: 'read',
      changes: false,
      request_id: false,
      input: { closed_too: { kind: 'yes_no', meaning: `True to list closed ${plural} too.`, required: false } },
      results: { listed: `The ${plural}.` },
    },
    {
      name: `${kind}_get`,
      part: 'plans',
      meaning: `One ${kind} and its dated steps, suggested ones included and marked so.`,
      level: 'read',
      changes: false,
      request_id: false,
      input: { [kind]: idField(`The ID of the ${kind}.`) },
      results: { [kind]: `The ${kind} with that ID, and its steps.`, [unknown]: noSuch },
    },
    {
      name: `${kind}_edit`,
      part: 'plans',
      meaning: `Rename a ${kind}. Its ID stays the same.`,
      level: 'you',
      changes: true,
      request_id: true,
      input: { [kind]: idField(`The ID of the ${kind}.`), name: nameField, version: versionField },
      results: { changed: `The ${kind} was renamed.`, already_so: `The ${kind} already has that name.`, [unknown]: noSuch },
    },
    {
      name: `${kind}_close`,
      part: 'plans',
      meaning: `Close a ${kind}. It is kept, with its ID and steps.`,
      level: 'you',
      changes: true,
      request_id: true,
      input: { [kind]: idField(`The ID of the ${kind}.`), version: versionField },
      results: { closed: `The ${kind} was closed.`, already_so: `The ${kind} was already closed.`, [unknown]: noSuch },
    },
  ];
}

const stepInput = { step: idField('The ID of the step.') };

export const plansOperations: readonly Operation[] = [
  ...planOperations('project'),
  ...planOperations('goal'),
  {
    name: 'step_add',
    part: 'plans',
    meaning: 'Add a dated step to an open project or goal. It is open at once.',
    level: 'you',
    changes: true,
    request_id: true,
    input: { plan: idField('The ID of the project or goal.'), title: titleField(true), due: dueField(true) },
    results: {
      added: 'The step was added.',
      unknown_plan: 'No project or goal has that ID.',
      plan_closed: 'The project or goal is closed.',
    },
  },
  {
    name: 'step_edit',
    part: 'plans',
    meaning: 'Change what a step is, or its date. Its ID stays the same. A suggested step stays suggested.',
    level: 'you',
    changes: true,
    request_id: true,
    input: { ...stepInput, title: titleField(false), due: dueField(false), version: versionField },
    results: {
      changed: 'The step was changed.',
      already_so: 'The step was already so.',
      unknown_step: 'No step has that ID.',
    },
  },
  {
    name: 'step_complete',
    part: 'plans',
    meaning: 'Mark an open step done.',
    level: 'you',
    changes: true,
    request_id: true,
    input: stepInput,
    results: {
      done: 'The step was marked done.',
      already_so: 'The step was already done.',
      not_accepted: 'The step is a suggestion the person has not accepted.',
      unknown_step: 'No step has that ID.',
    },
  },
  {
    name: 'step_suggest',
    part: 'plans',
    meaning: "Suggest a dated step for an open project or goal. It is kept as a suggestion and is not one of the plan's steps until the person accepts it.",
    level: 'prepare',
    changes: true,
    request_id: true,
    input: { plan: idField('The ID of the project or goal.'), title: titleField(true), due: dueField(true) },
    results: {
      suggested: 'The step was suggested. It waits for the person.',
      already_so: 'The plan already has that step, or it was suggested before, the person may have declined it.',
      unknown_plan: 'No project or goal has that ID.',
      plan_closed: 'The project or goal is closed.',
    },
  },
  {
    name: 'step_accept',
    part: 'plans',
    meaning: "Accept a suggested step. It becomes one of the plan's open steps.",
    level: 'you',
    changes: true,
    request_id: true,
    input: { ...stepInput, version: versionField },
    results: {
      accepted: 'The suggested step was accepted.',
      already_so: 'The step was already accepted.',
      plan_closed: 'The project or goal is closed.',
      unknown_step: 'No step has that ID.',
    },
  },
  {
    name: 'step_decline',
    part: 'plans',
    meaning: 'Decline a suggested step. It is kept as declined and is not suggested again.',
    level: 'you',
    changes: true,
    request_id: true,
    input: { ...stepInput, version: versionField },
    results: {
      declined: 'The suggested step was declined.',
      already_so: 'The step was already declined.',
      unknown_step: 'No step has that ID.',
    },
  },
];

function invalid(about: string): Outcome {
  return { answer: { result: 'invalid_input', description: `The input is not what this operation takes. ${about}` } };
}

function changedSince(about: string, extra: Record<string, unknown>): Answer {
  return { result: 'changed_since', description: `Someone changed this first. ${about}`, ...extra };
}

// The version the caller was shown, when it sent one.
function shown(input: Record<string, unknown>): number | undefined {
  return typeof input.version === 'number' ? input.version : undefined;
}

export function plansWork(store: Store): Readonly<Record<string, Work>> {
  async function planOf(kind: PlanKind, id: string): Promise<Plan | Outcome> {
    const plan = await planById(store, id);
    if (plan === undefined || plan.kind !== kind) {
      return { answer: { result: `unknown_${kind}`, description: `No ${kind} has that ID.` } };
    }
    return plan;
  }

  async function anyPlan(id: string): Promise<Plan | Outcome> {
    const plan = await planById(store, id);
    if (plan === undefined) {
      return { answer: { result: 'unknown_plan', description: 'No project or goal has that ID.' } };
    }
    return plan;
  }

  async function stepOf(id: string): Promise<{ step: Step; plan: Plan } | Outcome> {
    const step = await stepById(store, id);
    const plan = step === undefined ? undefined : await planById(store, step.plan);
    if (step === undefined || plan === undefined) {
      return { answer: { result: 'unknown_step', description: 'No step has that ID.' } };
    }
    return { step, plan };
  }

  const isOutcome = (value: object): value is Outcome => 'answer' in value;
  const onPlan = (plan: Plan): string => `${plan.kind}:${plan.id}`;

  function planWork(kind: PlanKind): Record<string, Work> {
    return {
      async [`${kind}_create`]({ caller, input, now }) {
        const plan: Plan = {
          id: newPlanId(),
          kind,
          name: String(input.name),
          state: 'open',
          version: 1,
          made_by: whoOf(caller)!,
          made_at: now.toISOString(),
          changed_by: null,
          changed_at: null,
          closed_by: null,
          closed_at: null,
        };
        return {
          on: onPlan(plan),
          answer: { result: 'created', description: `The ${kind} "${plan.name}" was made.`, [kind]: plan },
          writes: [planWrite(plan)],
        };
      },

      async [`${kind}_list`]({ input }) {
        const plans = await plansOfKind(store, kind, input.closed_too === true);
        return { answer: { result: 'listed', description: `${plans.length} ${kind}s.`, [`${kind}s`]: plans } };
      },

      async [`${kind}_get`]({ input }) {
        const plan = await planOf(kind, String(input[kind]));
        if (isOutcome(plan)) {
          return plan;
        }
        const steps = await stepsOfPlan(store, plan.id);
        return { answer: { result: kind, description: `The ${kind} "${plan.name}".`, [kind]: plan, steps } };
      },

      async [`${kind}_edit`]({ caller, input, now }) {
        const plan = await planOf(kind, String(input[kind]));
        if (isOutcome(plan)) {
          return plan;
        }
        const on = onPlan(plan);
        const seen = shown(input);
        if (seen !== undefined && seen !== plan.version) {
          return { on, answer: changedSince(`The ${kind} is at version ${plan.version}.`, { [kind]: plan }) };
        }
        const name = String(input.name);
        if (name === plan.name) {
          return { on, answer: { result: 'already_so', description: `The ${kind} is already called "${name}".`, [kind]: plan } };
        }
        const who = whoOf(caller)!;
        const changed: Plan = { ...plan, name, version: plan.version + 1, changed_by: who, changed_at: now.toISOString() };
        return {
          on,
          answer: { result: 'changed', description: `The ${kind} is now called "${name}".`, [kind]: changed },
          writes: [
            stillPlan(plan),
            { sql: 'UPDATE plans SET name = ?, version = ?, changed_by = ?, changed_at = ? WHERE id = ?', values: [name, changed.version, who, changed.changed_at, plan.id] },
          ],
        };
      },

      async [`${kind}_close`]({ caller, input, now }) {
        const plan = await planOf(kind, String(input[kind]));
        if (isOutcome(plan)) {
          return plan;
        }
        const on = onPlan(plan);
        if (plan.state === 'closed') {
          return { on, answer: { result: 'already_so', description: `The ${kind} "${plan.name}" was already closed.`, [kind]: plan } };
        }
        const seen = shown(input);
        if (seen !== undefined && seen !== plan.version) {
          return { on, answer: changedSince(`The ${kind} is at version ${plan.version}.`, { [kind]: plan }) };
        }
        const who = whoOf(caller)!;
        const at = now.toISOString();
        const closed: Plan = { ...plan, state: 'closed', version: plan.version + 1, closed_by: who, closed_at: at };
        return {
          on,
          answer: { result: 'closed', description: `The ${kind} "${plan.name}" was closed. It is kept.`, [kind]: closed },
          writes: [
            stillPlan(plan),
            { sql: "UPDATE plans SET state = 'closed', version = ?, closed_by = ?, closed_at = ? WHERE id = ?", values: [closed.version, who, at, plan.id] },
          ],
        };
      },
    };
  }

  // A new step on an open plan: added by the person, or suggested.
  async function newStep(caller: Parameters<Work>[0]['caller'], input: Record<string, unknown>, now: Date, suggest: boolean): Promise<Outcome> {
    const due = String(input.due);
    if (!isDay(due)) {
      return invalid('`due` must be a real date written as YYYY-MM-DD.');
    }
    const plan = await anyPlan(String(input.plan));
    if (isOutcome(plan)) {
      return plan;
    }
    const on = onPlan(plan);
    if (plan.state === 'closed') {
      return { on, answer: { result: 'plan_closed', description: `The ${plan.kind} "${plan.name}" is closed.`, [plan.kind]: plan } };
    }
    const title = String(input.title);
    if (suggest) {
      const same = await sameSuggestion(store, plan.id, title, due);
      if (same !== undefined) {
        return { on, answer: { result: 'already_so', description: `The ${plan.kind} already has that step, or it was suggested before.`, step: same } };
      }
    }
    const who: Who = whoOf(caller)!;
    const step: Step = {
      id: newPlanId(),
      plan: plan.id,
      title,
      due,
      state: suggest ? 'suggested' : 'open',
      version: 1,
      made_by: who,
      made_at: now.toISOString(),
      changed_by: null,
      changed_at: null,
      accepted_by: null,
      accepted_at: null,
      done_by: null,
      done_at: null,
      declined_by: null,
      declined_at: null,
    };
    // The plan must still be open as it lands. A suggestion lands only while no
    // step of the same title and date landed since it was read, so two at once
    // make one.
    const writes: Write[] = [stillOpenPlan(plan.id, plan.kind), ...(suggest ? [noSameSuggestion(plan.id, title, due)] : []), stepWrite(step, suggest ? { title, due } : null)];
    return suggest
      ? { on, answer: { result: 'suggested', description: `The step "${title}" was suggested. It waits for the person.`, step }, writes }
      : { on, answer: { result: 'added', description: `The step "${title}" was added.`, step }, writes };
  }

  return {
    ...planWork('project'),
    ...planWork('goal'),

    step_add: ({ caller, input, now }) => newStep(caller, input, now, false),

    step_suggest: ({ caller, input, now }) => newStep(caller, input, now, true),

    async step_edit({ caller, input, now }) {
      if (input.title === undefined && input.due === undefined) {
        return invalid('Give `title`, `due` or both.');
      }
      if (input.due !== undefined && !isDay(input.due)) {
        return invalid('`due` must be a real date written as YYYY-MM-DD.');
      }
      const found = await stepOf(String(input.step));
      if (isOutcome(found)) {
        return found;
      }
      const { step, plan } = found;
      const on = onPlan(plan);
      if (step.state === 'declined') {
        return { on, answer: changedSince('That step was declined.', { step }) };
      }
      const seen = shown(input);
      if (seen !== undefined && seen !== step.version) {
        return { on, answer: changedSince(`The step is at version ${step.version}.`, { step }) };
      }
      const title = input.title === undefined ? step.title : String(input.title);
      const due = input.due === undefined ? step.due : String(input.due);
      if (title === step.title && due === step.due) {
        return { on, answer: { result: 'already_so', description: 'The step was already so.', step } };
      }
      const who = whoOf(caller)!;
      const changed: Step = { ...step, title, due, version: step.version + 1, changed_by: who, changed_at: now.toISOString() };
      return {
        on,
        answer: { result: 'changed', description: `The step "${title}" was changed.`, step: changed },
        writes: [
          stillStep(step),
          { sql: 'UPDATE plans_steps SET title = ?, due = ?, version = ?, changed_by = ?, changed_at = ? WHERE id = ?', values: [title, due, changed.version, who, changed.changed_at, step.id] },
        ],
      };
    },

    async step_complete({ caller, input, now }) {
      const found = await stepOf(String(input.step));
      if (isOutcome(found)) {
        return found;
      }
      const { step, plan } = found;
      const on = onPlan(plan);
      if (step.state === 'done') {
        return { on, answer: { result: 'already_so', description: 'The step was already done.', step } };
      }
      if (step.state === 'suggested') {
        return { on, answer: { result: 'not_accepted', description: 'The step is a suggestion. Accept it first.', step } };
      }
      if (step.state === 'declined') {
        return { on, answer: changedSince('That step was declined.', { step }) };
      }
      const who = whoOf(caller)!;
      const at = now.toISOString();
      const done: Step = { ...step, state: 'done', version: step.version + 1, done_by: who, done_at: at };
      return {
        on,
        answer: { result: 'done', description: `The step "${step.title}" was marked done.`, step: done },
        writes: [
          stillStep(step),
          { sql: "UPDATE plans_steps SET state = 'done', version = ?, done_by = ?, done_at = ? WHERE id = ?", values: [done.version, who, at, step.id] },
        ],
      };
    },

    async step_accept({ caller, input, now }) {
      const found = await stepOf(String(input.step));
      if (isOutcome(found)) {
        return found;
      }
      const { step, plan } = found;
      const on = onPlan(plan);
      if (step.state === 'open' || step.state === 'done') {
        return { on, answer: { result: 'already_so', description: 'The step was already accepted.', step } };
      }
      if (step.state === 'declined') {
        return { on, answer: changedSince('That suggested step was declined.', { step }) };
      }
      const seen = shown(input);
      if (seen !== undefined && seen !== step.version) {
        return { on, answer: changedSince(`The suggested step is at version ${step.version}.`, { step }) };
      }
      if (plan.state === 'closed') {
        return { on, answer: { result: 'plan_closed', description: `The ${plan.kind} "${plan.name}" is closed.`, step } };
      }
      const who = whoOf(caller)!;
      const at = now.toISOString();
      const accepted: Step = { ...step, state: 'open', version: step.version + 1, accepted_by: who, accepted_at: at };
      return {
        on,
        answer: { result: 'accepted', description: `The step "${step.title}" was accepted.`, step: accepted },
        writes: [
          stillStep(step),
          stillPlan(plan),
          { sql: "UPDATE plans_steps SET state = 'open', version = ?, accepted_by = ?, accepted_at = ? WHERE id = ?", values: [accepted.version, who, at, step.id] },
        ],
      };
    },

    async step_decline({ caller, input, now }) {
      const found = await stepOf(String(input.step));
      if (isOutcome(found)) {
        return found;
      }
      const { step, plan } = found;
      const on = onPlan(plan);
      if (step.state === 'declined') {
        return { on, answer: { result: 'already_so', description: 'The step was already declined.', step } };
      }
      if (step.state !== 'suggested') {
        return { on, answer: changedSince('That step was already accepted.', { step }) };
      }
      const seen = shown(input);
      if (seen !== undefined && seen !== step.version) {
        return { on, answer: changedSince(`The suggested step is at version ${step.version}.`, { step }) };
      }
      const who = whoOf(caller)!;
      const at = now.toISOString();
      const declined: Step = { ...step, state: 'declined', version: step.version + 1, declined_by: who, declined_at: at };
      return {
        on,
        answer: { result: 'declined', description: `The suggested step "${step.title}" was declined. It is kept and not suggested again.`, step: declined },
        writes: [
          stillStep(step),
          { sql: "UPDATE plans_steps SET state = 'declined', version = ?, declined_by = ?, declined_at = ? WHERE id = ?", values: [declined.version, who, at, step.id] },
        ],
      };
    },
  };
}
