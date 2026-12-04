// Projects & Goals: the view of projects and goals with their dated steps, and
// the picker on a Brief matter's page that puts the matter on a project.
//
// Nothing here talks to the install by itself. The shell hands in its own
// `call` (a read), `change` (a change, sent with one request ID and sent once
// more with the same ID when the install did not answer), `el`, `icon`, its
// notice and its advice, and the way to open a matter. Each draw reads the
// records again from the install; what this script keeps between draws is only
// what the screen shows open: which form, which review and whether closed
// plans are listed.

export const PLAN_KINDS = ['project', 'goal'];
export const PROJECTS_PATH = '/projects';

const KIND_WORDS = { project: 'project', goal: 'goal' };
const KIND_TITLES = { project: 'Project', goal: 'Goal' };
export const STEP_STATE_WORDS = { suggested: 'Suggested', open: 'Open', done: 'Done', declined: 'Declined' };
const NAME_MOST = 200;

// What to do about a result of these operations, where the shell's advice has
// none or says something these views do not mean. A change that clashed, or
// that the install did not answer, is followed here by a fresh read, so the
// advice says the screen now shows the record as it is.
export const PLAN_ADVICE = {
  unknown_project: 'Load Projects & Goals again and pick the project from the list.',
  unknown_goal: 'Load Projects & Goals again and pick the goal from the list.',
  unknown_plan: 'Load Projects & Goals again to see what is there now.',
  unknown_step: 'The steps are shown again as they are now.',
  plan_closed: 'A closed project or goal is kept, and takes no new step.',
  project_closed: 'Pick an open project, or leave the matter where it is.',
  not_accepted: 'Review the suggestion and accept it first.',
  changed_since: 'It is shown again as it is now. Repeat the step if it is still needed.',
  unavailable: 'Whether it changed is not known. It is shown again as it is now; check it before trying again.',
};

// The route of the view: `/projects` lists, `/projects/<kind>/<id>` opens one
// project or goal. Anything else under `/projects` is not this view's.
export function parseProjectsRoute(path) {
  if (path === PROJECTS_PATH || path === `${PROJECTS_PATH}/`) {
    return { kind: null, id: null };
  }
  const match = /^\/projects\/(project|goal)\/([^/?#]+)\/?$/.exec(path);
  if (match === null) {
    return null;
  }
  let id;
  try {
    id = decodeURIComponent(match[2]);
  } catch {
    return null;
  }
  return id === '' ? null : { kind: match[1], id };
}

export function projectsHref(kind = null, id = null) {
  return kind !== null && id !== null ? `#${PROJECTS_PATH}/${kind}/${encodeURIComponent(id)}` : `#${PROJECTS_PATH}`;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// A step's date, written YYYY-MM-DD, as "Dec 9", with the year when it is not
// this year. It is a day, not a time, so no time zone moves it.
export function dueWords(due, today = new Date()) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(due));
  if (match === null) {
    return String(due);
  }
  const [, year, month, day] = match;
  const words = `${MONTHS[Number(month) - 1] ?? month} ${Number(day)}`;
  return Number(year) === today.getFullYear() ? words : `${words}, ${year}`;
}

// The quiet line under a step: its date and its state.
export function stepLine(step, today = new Date()) {
  return `${dueWords(step.due, today)} · ${STEP_STATE_WORDS[step.state] ?? step.state}`;
}

// What to do when a read was not answered: nothing was asked to change.
export const READ_ADVICE = { unavailable: 'Try again in a moment.' };

// The words for an answer: what the install said, then what to do about it.
// `read` marks the answer to a read, which changed nothing whatever it says.
export function answerWords(answer, advice = {}, { read = false } = {}) {
  const help = read ? { ...advice, ...PLAN_ADVICE, ...READ_ADVICE } : { ...advice, ...PLAN_ADVICE };
  return [answer?.description, help[answer?.result]].filter(Boolean).join(' ');
}

// How the picker reads link_matter_project's answer.
export function pickerState(answer) {
  if (answer?.result === 'project') {
    return { state: 'linked', link: answer.link, project: answer.project };
  }
  if (answer?.result === 'no_project') {
    return { state: 'none' };
  }
  if (answer?.result === 'unknown_matter') {
    return { state: 'unknown' };
  }
  return { state: 'unavailable' };
}

// The plans that are listed: open ones, then closed ones when asked for.
export function listedPlans(plans, closedToo) {
  const open = plans.filter((plan) => plan.state === 'open');
  return closedToo ? [...open, ...plans.filter((plan) => plan.state !== 'open')] : open;
}

function sessionEnded(answer) {
  return answer?.result === 'session_ended';
}

const BACK_DRAWING = 'M10 3 5 8l5 5';

// A small form drawn in place: its fields, then its main button and Cancel.
// `fields` are { name, label, type, value, max }. Escape cancels.
function inlineForm(el, { label, fields, submit, onSubmit, onCancel, className = '' }) {
  const inputs = fields.map((field) => el('input', {
    name: field.name,
    type: field.type ?? 'text',
    value: field.value ?? '',
    maxlength: field.max,
    required: true,
    'aria-label': field.label,
    autocomplete: 'off',
  }));
  const main = el('button', { type: 'submit', class: 'button button-main', text: submit });
  const cancel = el('button', { type: 'button', class: 'button button-plain', text: 'Cancel', onclick: onCancel });
  const form = el('form', {
    class: `field-edit plans-form ${className}`.trim(),
    'aria-label': label,
    onsubmit: (event) => {
      event.preventDefault();
      const values = Object.fromEntries(inputs.map((input) => [input.name, input.value.trim()]));
      if (inputs.some((input) => input.value.trim() === '')) {
        inputs.find((input) => input.value.trim() === '')?.focus();
        return;
      }
      void onSubmit(values, { main, cancel, inputs });
    },
    onkeydown: (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onCancel();
      }
    },
  },
  ...fields.map((field, index) => el('label', { class: 'plans-form-field' }, el('span', { class: 'plans-form-label', text: field.label }), inputs[index])),
  el('div', { class: 'field-actions' }, main, cancel));
  return { form, inputs, main };
}

// A button that says what it is doing while its change is on its way.
async function pending(button, words, work) {
  const rest = button.textContent;
  button.disabled = true;
  button.setAttribute('aria-busy', 'true');
  button.textContent = words;
  try {
    return await work();
  } finally {
    if (button.isConnected) {
      button.disabled = false;
      button.removeAttribute('aria-busy');
      button.textContent = rest;
    }
  }
}

// ---------------------------------------------------------------------------
// The view.
//
// `draw(root, path)` fills the view's section with its header strip and body
// for the route; the shell calls it whenever the route is this view's.
// `forget()` drops what the screen held open, as when the session ends.

export function projectsView({
  el,
  icon,
  call,
  change,
  notice,
  openMatter,
  go = (href) => { location.hash = href; },
  advice = {},
  ended = sessionEnded,
  clock = () => new Date(),
}) {
  // Each operation is named whole, so a search of this script for what it
  // calls finds every one: a project's and a goal's twins side by side.
  const ops = {
    get: { project: (id) => call('project_get', { project: id }), goal: (id) => call('goal_get', { goal: id }) },
    create: { project: (name) => change('project_create', { name }), goal: (name) => change('goal_create', { name }) },
    edit: {
      project: (id, name, version) => change('project_edit', { project: id, name, version }),
      goal: (id, name, version) => change('goal_edit', { goal: id, name, version }),
    },
    close: {
      project: (id, version) => change('project_close', { project: id, version }),
      goal: (id, version) => change('goal_close', { goal: id, version }),
    },
  };

  // What the screen shows open; never a copy of a record.
  const open = { closedToo: false, creating: null, renaming: false, closing: false, adding: false, editing: null, reviewing: null, last: null };
  let drawn = 0;
  let shown = { root: null, path: null };

  function forget() {
    Object.assign(open, { closedToo: false, creating: null, renaming: false, closing: false, adding: false, editing: null, reviewing: null, last: null });
    drawn += 1;
    shown = { root: null, path: null };
  }

  function closeForms() {
    Object.assign(open, { creating: null, renaming: false, closing: false, adding: false, editing: null, reviewing: null });
  }

  function refresh() {
    if (shown.root !== null) {
      return draw(shown.root, shown.path, { keepFocus: true });
    }
    return Promise.resolve();
  }

  // An answer to a change: a success is a notice; anything else is said in
  // the view's status line, and the view is read again where the record may
  // have moved on.
  function told(said, answer, { success, reload = true }) {
    if (ended(answer)) {
      return false;
    }
    if (success.includes(answer.result)) {
      said.hidden = true;
      notice(answer.description);
      return true;
    }
    if (answer.result === 'already_so') {
      said.hidden = true;
      notice(answer.description);
      return true;
    }
    said.textContent = answerWords(answer, advice);
    said.hidden = false;
    if (reload) {
      void draw(shown.root, shown.path, { keepFocus: true, keepSaid: said.textContent });
    }
    return false;
  }

  async function draw(root, path, { keepFocus = false, keepSaid = '' } = {}) {
    const route = parseProjectsRoute(path) ?? { kind: null, id: null };
    const token = ++drawn;
    const moved = shown.path !== path;
    if (moved) {
      closeForms();
    }
    shown = { root, path };

    const [projects, goals, plan, matters] = await Promise.all([
      call('project_list', { closed_too: open.closedToo }),
      call('goal_list', { closed_too: open.closedToo }),
      route.id === null ? null : ops.get[route.kind](route.id),
      route.id === null || route.kind !== 'project' ? null : call('link_project_matters', { project: route.id }),
    ]);
    if (token !== drawn || [projects, goals, plan, matters].some((answer) => answer !== null && ended(answer))) {
      return;
    }

    const said = el('p', { class: 'state-line plans-said', role: 'status', hidden: keepSaid === '' }, keepSaid);
    const isOpen = route.id !== null;
    // The project or goal last open, so that Back on a phone comes to its row.
    const cameFrom = open.last;
    if (isOpen) {
      open.last = { kind: route.kind, id: route.id };
    }
    root.replaceChildren(
      head(isOpen),
      el('div', { class: 'view-body', 'data-scroll': 'page', tabindex: '-1' },
        said,
        open.creating === null ? null : createForm(said),
        el('div', { class: 'plans', 'data-plans-open': isOpen ? 'yes' : 'no' },
          list(projects, goals, route, said, cameFrom),
          detail(route, plan, matters, said))),
    );
    if (moved && !keepFocus && isOpen) {
      root.querySelector('[data-plans-title]')?.focus({ preventScroll: true });
    } else if (moved && !keepFocus) {
      root.querySelector('[data-plans-last]')?.focus();
    }
  }

  function head(isOpen) {
    return el('header', { class: 'view-head plans-head', 'data-plans-open': isOpen ? 'yes' : 'no' },
      el('a', { class: 'back plans-back', href: projectsHref() }, icon('back', BACK_DRAWING), 'Back to Projects & Goals'),
      el('h1', { class: 'plans-heading', text: 'Projects & Goals' }),
      el('div', { class: 'plans-head-actions' },
        el('button', { type: 'button', class: 'button button-main', text: 'New project', 'aria-expanded': String(open.creating === 'project'), onclick: () => startCreate('project') }),
        el('button', { type: 'button', class: 'button', text: 'New goal', 'aria-expanded': String(open.creating === 'goal'), onclick: () => startCreate('goal') })));
  }

  function startCreate(kind) {
    closeForms();
    open.creating = kind;
    void refresh().then(() => shown.root?.querySelector('.plans-create input')?.focus());
  }

  function createForm(said) {
    const kind = open.creating;
    const { form } = inlineForm(el, {
      label: `New ${KIND_WORDS[kind]}`,
      className: 'plans-create',
      fields: [{ name: 'name', label: `${KIND_TITLES[kind]} name`, max: NAME_MOST }],
      submit: `Create ${KIND_WORDS[kind]}`,
      onCancel: () => {
        open.creating = null;
        void refresh();
      },
      onSubmit: async ({ name }, { main }) => {
        const answer = await pending(main, 'Creating…', () => ops.create[kind](name));
        if (told(said, answer, { success: ['created'], reload: false })) {
          open.creating = null;
          const made = answer[kind];
          go(projectsHref(kind, made.id));
        }
      },
    });
    return form;
  }

  // The list column: projects, then goals, each a ruled row that opens it.
  function list(projects, goals, route, said, cameFrom) {
    const group = (kind, answer) => {
      const title = kind === 'project' ? 'Projects' : 'Goals';
      if (answer.result !== 'listed') {
        return el('section', { class: 'plans-group', 'aria-label': title },
          el('h2', { class: 'plans-group-title', text: title }),
          el('p', { class: 'plans-empty', text: `The ${KIND_WORDS[kind]}s could not be loaded. ${answerWords(answer, advice, { read: true })}` }));
      }
      const plans = listedPlans(answer[`${kind}s`], open.closedToo);
      return el('section', { class: 'plans-group', 'aria-label': title },
        el('h2', { class: 'plans-group-title', text: title }),
        plans.length === 0
          ? el('p', { class: 'plans-empty', text: open.closedToo ? `No ${KIND_WORDS[kind]} yet.` : `No open ${KIND_WORDS[kind]}.` })
          : el('ul', { class: 'plans-links' }, ...plans.map((plan) => el('li', {},
            el('a', {
              class: 'plans-link',
              href: projectsHref(kind, plan.id),
              'aria-current': route.kind === kind && route.id === plan.id ? 'page' : false,
              'data-plans-last': route.id === null && cameFrom?.kind === kind && cameFrom?.id === plan.id,
            },
            el('span', { class: 'plans-link-name', text: plan.name }),
            plan.state === 'closed' ? el('span', { class: 'plans-link-state', text: 'Closed' }) : null)))));
    };
    return el('nav', { class: 'plans-list', 'aria-label': 'Projects and goals' },
      group('project', projects),
      group('goal', goals),
      el('button', {
        type: 'button',
        class: 'button button-plain plans-closed-toggle',
        text: open.closedToo ? 'Hide closed' : 'Show closed',
        'aria-pressed': String(open.closedToo),
        onclick: () => {
          open.closedToo = !open.closedToo;
          void refresh();
        },
      }));
  }

  // The working area: the project or goal open, or a line saying what to pick.
  function detail(route, planAnswer, mattersAnswer, said) {
    if (route.id === null) {
      return el('section', { class: 'plans-detail plans-detail-none', 'aria-label': 'Project or goal' },
        el('p', { class: 'plans-empty', text: 'Choose a project or goal to see its dated steps.' }));
    }
    if (planAnswer.result !== route.kind) {
      return el('section', { class: 'plans-detail', 'aria-label': KIND_TITLES[route.kind] },
        el('h2', { class: 'plans-title', tabindex: '-1', 'data-plans-title': true, text: `This ${KIND_WORDS[route.kind]} could not be opened.` }),
        el('p', { class: 'plans-empty', text: answerWords(planAnswer, advice, { read: true }) }),
        el('button', { type: 'button', class: 'button', text: 'Try again', onclick: () => void refresh() }));
    }
    const plan = planAnswer[route.kind];
    const steps = planAnswer.steps;
    return el('section', { class: 'plans-detail', 'aria-label': plan.name },
      titleBlock(route.kind, plan, said),
      el('h3', { class: 'plans-section-title', text: 'Dated steps' }),
      steps.length === 0
        ? el('p', { class: 'plans-empty', text: 'No dated steps yet.' })
        : el('ul', { class: 'plans-rows' }, ...steps.map((step) => stepRow(plan, step, said))),
      route.kind === 'project' ? linkedMatters(mattersAnswer) : null,
      plan.state === 'open' ? addStep(plan, said) : el('p', { class: 'plans-empty', text: `This ${KIND_WORDS[route.kind]} is closed. It is kept, with its steps, and takes no new step.` }));
  }

  function titleBlock(kind, plan, said) {
    const title = el('div', { class: 'plans-title-row' },
      el('h2', { class: 'plans-title', tabindex: '-1', 'data-plans-title': true, text: plan.name }),
      plan.state === 'closed' ? el('span', { class: 'badge', text: 'Closed' }) : null,
      plan.state === 'open' && !open.renaming && !open.closing
        ? el('div', { class: 'plans-title-actions' },
          el('button', { type: 'button', class: 'button button-plain', text: 'Rename', onclick: () => { closeForms(); open.renaming = true; void refresh().then(() => shown.root?.querySelector('.plans-rename input')?.select()); } }),
          el('button', { type: 'button', class: 'button button-plain', text: `Close ${KIND_WORDS[kind]}`, onclick: () => { closeForms(); open.closing = true; void refresh(); } }))
        : null);
    if (open.renaming) {
      const { form } = inlineForm(el, {
        label: `Rename the ${KIND_WORDS[kind]}`,
        className: 'plans-rename',
        fields: [{ name: 'name', label: `${KIND_TITLES[kind]} name`, value: plan.name, max: NAME_MOST }],
        submit: 'Save name',
        onCancel: () => { open.renaming = false; void refresh(); },
        onSubmit: async ({ name }, { main }) => {
          const answer = await pending(main, 'Saving…', () => ops.edit[kind](plan.id, name, plan.version));
          if (told(said, answer, { success: ['changed'] })) {
            open.renaming = false;
            void refresh();
          }
        },
      });
      return el('div', {}, title, form);
    }
    if (open.closing) {
      const confirm = el('button', { type: 'button', class: 'button button-main', text: `Close ${KIND_WORDS[kind]}` });
      confirm.addEventListener('click', async () => {
        const answer = await pending(confirm, 'Closing…', () => ops.close[kind](plan.id, plan.version));
        if (told(said, answer, { success: ['closed'] })) {
          open.closing = false;
          void refresh();
        }
      });
      return el('div', {}, title,
        el('div', { class: 'plans-confirm', role: 'group', 'aria-label': `Close the ${KIND_WORDS[kind]}` },
          el('p', { text: `Close "${plan.name}"? It is kept, with its steps${kind === 'project' ? ' and linked matters' : ''}, and takes no new step.` }),
          el('div', { class: 'field-actions' },
            confirm,
            el('button', { type: 'button', class: 'button button-plain', text: 'Keep it open', onclick: () => { open.closing = false; void refresh(); } }))));
    }
    return title;
  }

  // One dated step: its title, its date and state, and the one thing to do.
  function stepRow(plan, step, said) {
    const today = clock();
    if (open.editing === step.id) {
      const { form } = inlineForm(el, {
        label: 'Edit the step',
        fields: [
          { name: 'title', label: 'Step', value: step.title, max: NAME_MOST },
          { name: 'due', label: 'Date', type: 'date', value: step.due },
        ],
        submit: 'Save step',
        onCancel: () => { open.editing = null; void refresh(); },
        onSubmit: async ({ title, due }, { main }) => {
          const answer = await pending(main, 'Saving…', () => change('step_edit', { step: step.id, title, due, version: step.version }));
          if (told(said, answer, { success: ['changed'] })) {
            open.editing = null;
            void refresh();
          }
        },
      });
      return el('li', { class: 'plans-row plans-row-editing' }, form);
    }

    const actions = [];
    if (step.state === 'open' && plan.state === 'open') {
      actions.push(el('button', { type: 'button', class: 'button button-plain', text: 'Edit', 'aria-label': `Edit "${step.title}"`, onclick: () => { closeForms(); open.editing = step.id; void refresh().then(() => shown.root?.querySelector('.plans-row-editing input')?.focus()); } }));
      const done = el('button', { type: 'button', class: 'button button-quiet', text: 'Mark done', 'aria-label': `Mark "${step.title}" done` });
      done.addEventListener('click', async () => {
        const answer = await pending(done, 'Marking done…', () => change('step_complete', { step: step.id }));
        if (told(said, answer, { success: ['done'] })) {
          void refresh();
        }
      });
      actions.push(done);
    } else if (step.state === 'suggested') {
      // Review opens the suggestion under its row; pressed again, it closes it.
      const reviewing = open.reviewing === step.id;
      actions.push(el('button', {
        type: 'button',
        class: 'button button-quiet',
        text: 'Review',
        'aria-expanded': String(reviewing),
        'aria-label': `Review the suggested step "${step.title}"`,
        onclick: () => {
          closeForms();
          open.reviewing = reviewing ? null : step.id;
          void refresh().then(() => shown.root?.querySelector(reviewing ? `[data-step="${step.id}"] .button-quiet` : '.plans-review .button')?.focus());
        },
      }));
    }

    const row = el('li', { class: 'plans-row', 'data-state': step.state, 'data-step': step.id },
      el('div', { class: 'plans-row-text' },
        el('p', { class: 'plans-row-title', text: step.title }),
        el('p', { class: 'plans-row-meta', text: stepLine(step, today) })),
      actions.length === 0 ? null : el('div', { class: 'plans-row-actions' }, ...actions));

    if (step.state === 'suggested' && open.reviewing === step.id) {
      row.append(review(plan, step, said));
    }
    return row;
  }

  // A suggestion the person reviews: it is not one of the steps until they
  // accept it, and only they can.
  function review(plan, step, said) {
    const accept = el('button', { type: 'button', class: 'button button-main', text: 'Accept step' });
    const decline = el('button', { type: 'button', class: 'button', text: 'Decline' });
    accept.addEventListener('click', async () => {
      decline.disabled = true;
      const answer = await pending(accept, 'Accepting…', () => change('step_accept', { step: step.id, version: step.version }));
      decline.disabled = false;
      if (told(said, answer, { success: ['accepted'] })) {
        open.reviewing = null;
        void refresh();
      }
    });
    decline.addEventListener('click', async () => {
      accept.disabled = true;
      const answer = await pending(decline, 'Declining…', () => change('step_decline', { step: step.id, version: step.version }));
      accept.disabled = false;
      if (told(said, answer, { success: ['declined'] })) {
        open.reviewing = null;
        void refresh();
      }
    });
    const by = String(step.made_by ?? '').startsWith('agent:') ? 'An agent suggested this step.' : 'This step was suggested.';
    return el('div', { class: 'plans-review', role: 'group', 'aria-label': `Review "${step.title}"` },
      el('p', { text: `${by} It is not one of the steps until you accept it. Declined, it is kept and not suggested again.` }),
      plan.state === 'open' ? null : el('p', { class: 'muted', text: PLAN_ADVICE.plan_closed }),
      el('div', { class: 'field-actions' },
        plan.state === 'open' ? accept : null,
        decline,
        el('button', { type: 'button', class: 'button button-plain', text: 'Edit first', onclick: () => { closeForms(); open.editing = step.id; void refresh().then(() => shown.root?.querySelector('.plans-row-editing input')?.focus()); } })));
  }

  // The project's Brief matters, each opening the matter's own page and its Source.
  function linkedMatters(answer) {
    const title = el('h3', { class: 'plans-section-title', text: 'Linked Brief matters' });
    if (answer === null) {
      return null;
    }
    if (answer.result !== 'matters') {
      return el('div', {}, title, el('p', { class: 'plans-empty', text: `The linked matters could not be loaded. ${answerWords(answer, advice, { read: true })}` }));
    }
    if (answer.matters.length === 0) {
      return el('div', {}, title, el('p', { class: 'plans-empty', text: "No Brief matter is on this project yet. Put one on it from the matter's page." }));
    }
    return el('div', {}, title,
      el('ul', { class: 'plans-rows' }, ...answer.matters.map((matter) => el('li', { class: 'plans-row' },
        el('div', { class: 'plans-row-text' },
          el('p', { class: 'plans-row-title', text: matter.title }),
          el('p', { class: 'plans-row-meta', text: 'Brief matter' })),
        el('div', { class: 'plans-row-actions' },
          el('button', { type: 'button', class: 'button button-quiet', text: 'Open matter', 'aria-label': `Open the matter "${matter.title}"`, onclick: () => openMatter(matter.id) }))))));
  }

  function addStep(plan, said) {
    if (!open.adding) {
      return el('div', { class: 'plans-add' },
        el('button', { type: 'button', class: 'button', text: 'Add step', onclick: () => { closeForms(); open.adding = true; void refresh().then(() => shown.root?.querySelector('.plans-add input')?.focus()); } }));
    }
    const { form } = inlineForm(el, {
      label: 'Add a dated step',
      fields: [
        { name: 'title', label: 'Step', max: NAME_MOST },
        { name: 'due', label: 'Date', type: 'date' },
      ],
      submit: 'Add step',
      onCancel: () => { open.adding = false; void refresh(); },
      onSubmit: async ({ title, due }, { main }) => {
        const answer = await pending(main, 'Adding…', () => change('step_add', { plan: plan.id, title, due }));
        if (told(said, answer, { success: ['added'] })) {
          open.adding = false;
          void refresh();
        }
      },
    });
    return el('div', { class: 'plans-add' }, form);
  }

  return { draw, forget };
}

// ---------------------------------------------------------------------------
// The picker on a Brief matter's page: which project the matter is on, and a
// way to put it on an existing open project, move it to another, or take it off.
// `draw(box, matter)` fills the box the matter's page gives it, and makes that
// box and matter the one shown. Every write names the matter its draw was for,
// never the one shown now. An answer, a Close or an Undo that arrives after
// another matter is shown changes only its own matter: it draws nothing and
// leaves the shown matter's choosing alone.

// What a write names as the link it was read on when the matter was on none.
const NO_LINK = 'none';

export function projectPicker({
  el,
  call,
  change,
  notice,
  advice = {},
  ended = sessionEnded,
}) {
  const open = { matter: null, choosing: false, moving: null };
  // The box and matter the page shows now.
  let shown = { box: null, matter: null };
  let drawn = 0;

  function forget() {
    Object.assign(open, { matter: null, choosing: false, moving: null });
    shown = { box: null, matter: null };
    drawn += 1;
  }

  // Whether this box and matter are still the ones shown.
  const showing = (box, matter) => shown.box === box && shown.matter === matter;

  // The picker's state, changed only while its own matter is shown.
  function settle(box, matter, state) {
    if (showing(box, matter)) {
      Object.assign(open, state);
    }
  }

  function draw(box, matter, { said = '' } = {}) {
    shown = { box, matter };
    if (open.matter !== matter) {
      Object.assign(open, { matter, choosing: false, moving: null });
    }
    return render(box, matter, said);
  }

  async function render(box, matter, said) {
    const token = ++drawn;
    const [linkAnswer, listAnswer] = await Promise.all([
      call('link_matter_project', { matter }),
      open.choosing ? call('project_list', { closed_too: false }) : null,
    ]);
    if (token !== drawn || !showing(box, matter) || ended(linkAnswer) || (listAnswer !== null && ended(listAnswer))) {
      return;
    }
    const now = pickerState(linkAnswer);
    const line = el('p', { class: 'state-line pick-said', role: 'status', hidden: said === '' }, said);
    // Drawn again only while this matter is the one shown in this box.
    const again = async (words = '') => {
      if (showing(box, matter)) {
        await render(box, matter, words);
      }
    };

    const row = el('div', { class: 'pick-row' }, el('span', { class: 'pick-label', text: 'Project' }));
    if (now.state === 'unavailable') {
      row.append(
        el('span', { class: 'pick-value muted', text: `The project could not be loaded. ${answerWords(linkAnswer, advice, { read: true })}` }),
        el('div', { class: 'pick-actions' }, el('button', { type: 'button', class: 'button', text: 'Try again', onclick: () => void again() })));
      box.replaceChildren(el('section', { class: 'pick', 'aria-label': 'Project' }, row, line));
      return;
    }
    if (now.state === 'unknown') {
      row.append(el('span', { class: 'pick-value muted', text: answerWords(linkAnswer, advice, { read: true }) }));
      box.replaceChildren(el('section', { class: 'pick', 'aria-label': 'Project' }, row, line));
      return;
    }

    const value = now.state === 'linked'
      ? el('span', { class: 'pick-value' },
        el('a', { href: projectsHref('project', now.project.id), text: now.project.name }),
        now.project.state === 'closed' ? el('span', { class: 'badge', text: 'Closed' }) : null)
      : el('span', { class: 'pick-value muted', text: 'None' });
    const choose = el('button', {
      type: 'button',
      class: 'button',
      text: now.state === 'linked' ? 'Change project' : 'Put on a project',
      'aria-expanded': String(open.choosing),
      onclick: () => {
        settle(box, matter, { choosing: !open.choosing, moving: null });
        void again();
      },
    });
    const actions = el('div', { class: 'pick-actions' }, open.choosing ? null : choose);
    if (now.state === 'linked' && !open.choosing) {
      const takeOff = el('button', { type: 'button', class: 'button button-plain', text: 'Take off' });
      takeOff.addEventListener('click', async () => {
        const was = now.project;
        const answer = await pending(takeOff, 'Taking off…', () => change('link_remove_project', { link: now.link.id }));
        if (ended(answer)) {
          return;
        }
        if (answer.result === 'removed') {
          // Undo puts it back on the same project, while that project is open,
          // and only while the matter is still on no project.
          notice(answer.description, was.state === 'open' ? async () => {
            const back = await change('link_set_project', { matter, project: was.id, from: NO_LINK });
            void again(back.result === 'project_set' || back.result === 'already_so' ? '' : answerWords(back, advice));
          } : undefined);
          void again();
        } else if (answer.result === 'already_so') {
          // Taken off or moved elsewhere since it was read: shown as it is
          // now, with nothing to undo.
          void again(`${answer.description} ${PLAN_ADVICE.changed_since}`);
        } else {
          void again(answerWords(answer, advice));
        }
      });
      actions.append(takeOff);
    }
    row.append(value, actions);

    const parts = [row];
    if (open.choosing) {
      parts.push(chooser({ box, matter, now, listAnswer, again }));
    }
    parts.push(line);
    box.replaceChildren(el('section', { class: 'pick', 'aria-label': 'Project' }, ...parts));
    box.querySelector('.pick-choose [data-pick-first]')?.focus({ preventScroll: true });
  }

  // The open projects to choose from. Choosing one when the matter is on
  // another asks first, because it moves the matter.
  function chooser(drawnFor) {
    const { box, matter, now, listAnswer, again } = drawnFor;
    const close = el('button', { type: 'button', class: 'button button-plain', text: 'Close', onclick: () => { settle(box, matter, { choosing: false, moving: null }); void again(); } });
    if (listAnswer?.result !== 'listed') {
      return el('div', { class: 'pick-choose' },
        el('p', { class: 'muted', text: `The projects could not be loaded. ${answerWords(listAnswer, advice, { read: true })}` }),
        el('div', { class: 'field-actions' }, el('button', { type: 'button', class: 'button', text: 'Try again', onclick: () => void again() }), close));
    }
    const current = now.state === 'linked' ? now.project.id : null;
    const projects = listAnswer.projects.filter((project) => project.state === 'open');

    if (open.moving !== null) {
      const to = projects.find((project) => project.id === open.moving);
      if (to !== undefined) {
        const move = el('button', { type: 'button', class: 'button button-main', text: `Move to "${to.name}"`, 'data-pick-first': true });
        move.addEventListener('click', () => void put(move, to, drawnFor));
        return el('div', { class: 'pick-choose', role: 'group', 'aria-label': 'Move the matter' },
          el('p', { text: `Move this matter from "${now.project.name}" to "${to.name}"? It leaves "${now.project.name}"; that link is kept in its history.` }),
          el('div', { class: 'field-actions' },
            move,
            el('button', { type: 'button', class: 'button button-plain', text: 'Keep it where it is', onclick: () => { settle(box, matter, { moving: null }); void again(); } })));
      }
      settle(box, matter, { moving: null });
    }

    if (projects.length === 0) {
      return el('div', { class: 'pick-choose' },
        el('p', { class: 'muted' }, 'No open project to put it on. Make one in ', el('a', { href: projectsHref(), text: 'Projects & Goals' }), '.'),
        el('div', { class: 'field-actions' }, close));
    }
    let first = true;
    return el('div', { class: 'pick-choose' },
      el('ul', { class: 'pick-list', 'aria-label': 'Open projects' }, ...projects.map((project) => {
        const isCurrent = project.id === current;
        const button = el('button', {
          type: 'button',
          class: 'pick-option',
          'aria-current': isCurrent ? 'true' : false,
          disabled: isCurrent,
          'data-pick-first': first && !isCurrent,
        },
        el('span', { class: 'pick-option-name', text: project.name }),
        isCurrent ? el('span', { class: 'pick-option-note', text: 'Current' }) : null);
        if (!isCurrent) {
          first = false;
        }
        button.addEventListener('click', () => {
          if (current !== null) {
            settle(box, matter, { moving: project.id });
            void again();
          } else {
            void put(button, project, drawnFor);
          }
        });
        return el('li', {}, button);
      })),
      el('div', { class: 'field-actions' }, close));
  }

  // Puts the matter this chooser was drawn for on `project`, only while the
  // matter is still on the link it was drawn on, or on none. When it is not,
  // the answer is changed_since and the chooser is drawn again as it is now,
  // so a move asks first again.
  async function put(button, project, { box, matter, now, again }) {
    const from = now.state === 'linked' ? now.link.id : NO_LINK;
    const answer = await pending(button, 'Saving…', () => change('link_set_project', { matter, project: project.id, from }));
    if (ended(answer)) {
      return;
    }
    if (answer.result === 'project_set' || answer.result === 'already_so') {
      const left = answer.replaced && now.state === 'linked' ? ` It left "${now.project.name}".` : '';
      notice(`${answer.description}${left}`);
      settle(box, matter, { choosing: false, moving: null });
      void again();
      return;
    }
    // Closed or gone since the list was read: the list is read again.
    settle(box, matter, { moving: null });
    void again(answerWords(answer, advice));
  }

  return { draw, forget };
}
