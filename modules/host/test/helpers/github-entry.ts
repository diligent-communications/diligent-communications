// A local test entry. Every GitHub request ends here, inside the Worker.
import { githubIssues } from '../../../connections/src/github.ts';
import { gmailReader } from '../../../sources/src/reader.ts';
import { program } from '../../src/worker.ts';

const repository = 'example-org/private-tasks';
const endpoint = 'https://api.github.com/graphql';
const repoNode = 'R_synthetic';
const token = 'synthetic-provider-secret';
const path = '/__test/github';
export const fictionalGitHubBindings = {
  GITHUB_ISSUE_REPOSITORY: repository,
  GITHUB_ISSUE_REPOSITORY_ID: '994',
  GITHUB_ISSUE_TOKEN: token,
  GITHUB_ISSUE_CREATION_ENABLED: 'true',
};
let mode = '';
let holdNextRead = false;
let release: (() => void) | undefined;
let arrived: (() => void) | undefined;
let number = 0;
let commentNumber = 0;
let parkedDestination: (() => void) | undefined;
const saved = new Map<number, string>();
const requests: { operation: string | undefined; variables: unknown }[] = [];

type FakeIssue = {
  id: string;
  number: number;
  title: string;
  body: string;
  state: 'OPEN' | 'CLOSED';
  stateReason: string | null;
  assignees: { login: string; id: string }[];
  labels: { name: string; id: string }[];
  comments: { id: string; body: string }[];
};
const issues = new Map<number, FakeIssue>();
const assignablePeople = [
  { id: 'U_anja', login: 'anja-sample' },
  { id: 'U_lee', login: 'lee-sample' },
  { id: 'U_tere', login: 'tere-sample' },
];
const availableLabels = [
  { id: 'L_gate', name: 'gate repair' },
  { id: 'L_held', name: 'waiting for pickup' },
  { id: 'L_prio', name: 'priority' },
];

function hold() {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, 10_000);
    release = () => { clearTimeout(timer); resolve(); };
    arrived?.();
  });
}

function repositoryInfo(operation: string) {
  const finalCheck = operation === 'Preflight';
  const newRead = ['ReadIssue', 'ReadAssignees', 'ReadLabels', 'ReadComments', 'EditIssue'].includes(operation);
  return {
    id: mode === 'other_node' || (mode === 'other_node_at_preflight' && finalCheck) || (mode === 'wrong_repo_at_edit' && newRead) ? 'R_replacement' : repoNode,
    fullDatabaseId: mode === 'wrong_id' || (mode === 'rename' && operation === 'Destination') ||
      (mode === 'wrong_id_at_preflight' && finalCheck) ? '995' : '994',
    nameWithOwner: mode === 'rename' && operation !== 'Destination' ? 'example-org/renamed-tasks'
      : mode === 'wrong_name' ? 'example-org/other-tasks' : repository,
    visibility: mode === 'public' || (mode === 'public_at_preflight' && finalCheck) ||
      (mode === 'public_at_mutation' && operation === 'Create') || mode === 'public_at_read' ? 'PUBLIC'
      : mode === 'internal' ? 'INTERNAL' : 'PRIVATE',
    hasIssuesEnabled: mode !== 'disabled' && !(mode === 'disabled_at_preflight' && finalCheck),
  };
}

function answerIssue(which: number, operation: string) {
  const repo = repositoryInfo(operation);
  return {
    id: mode === 'changed_issue' ? 'I_replacement' : `I_synthetic_${which}`, number: which,
    title: saved.get(which), repository: mode === 'wrong_receipt' ? { ...repo, id: 'R_other' } : repo,
    url: `https://github.com/${repo.nameWithOwner}/issues/${which}`,
  };
}

// One page of a list, with string index cursors, as GitHub pages it.
function pageOf<T>(items: T[], requested: string | null, size: number) {
  const start = requested === null ? 0 : Number(requested);
  const values = items.slice(start, start + size);
  const end = start + values.length;
  return { values, requested, returned: end < items.length ? String(end) : null, has_next_page: end < items.length };
}

export async function pretendGitHub(request: Request): Promise<Response> {
  const { query, variables } = await request.json<{ query: string; variables: Record<string, unknown> }>();
  const operation = /^(?:query|mutation) ([A-Za-z]+)/.exec(query)?.[1];
  requests.push({ operation, variables });
  if (request.url !== endpoint || request.method !== 'POST' || request.headers.get('authorization') !== `Bearer ${token}` ||
      request.headers.get('x-github-next-global-id') !== '1' || request.redirect !== 'manual') {
    return new Response(token, { status: 401 });
  }
  if (operation === 'AssigneeChoices' || operation === 'LabelChoices') {
    const repo = repositoryInfo(operation);
    const filter = String(variables.query ?? '').toLowerCase();
    const nodes = operation === 'AssigneeChoices' ? assignablePeople.filter(({ login }) => login.includes(filter))
      : availableLabels.filter(({ name }) => name.includes(filter));
    return Response.json({ data: { node: variables.id === repoNode ? {
      ...repo, ...(mode === 'public_choices' ? { visibility: 'PUBLIC' } : {}),
      choices: { nodes, pageInfo: { hasNextPage: false } },
    } : null } });
  }
  if (operation === 'ChangeIssueMember') {
    const field = /result: (addAssigneesToAssignable|removeAssigneesFromAssignable|addLabelsToLabelable|removeLabelsFromLabelable)\(/.exec(query)?.[1];
    if (field === undefined) return new Response(null, { status: 422 });
    const input = variables.input as Record<string, unknown>;
    const assignee = field.endsWith('Assignable');
    const target = assignee ? 'assignableId' : 'labelableId';
    const key = assignee ? 'assigneeIds' : 'labelIds';
    const ids = input[key];
    const issue = [...issues.values()].find((one) => one.id === input[target]);
    if (issue === undefined || Object.keys(input).length !== 2 || !Array.isArray(ids) || ids.length !== 1 ||
        mode === 'refused_member') return new Response(null, { status: 422 });
    const add = field.startsWith('add');
    if (assignee) {
      const person = assignablePeople.find(({ id }) => id === ids[0]);
      if (person === undefined) return new Response(null, { status: 422 });
      issue.assignees = issue.assignees.filter(({ id }) => id !== person.id);
      if (add) issue.assignees.push(person);
    } else {
      const label = availableLabels.find(({ id }) => id === ids[0]);
      if (label === undefined) return new Response(null, { status: 422 });
      issue.labels = issue.labels.filter(({ id }) => id !== label.id);
      if (add) issue.labels.push(label);
    }
    if (mode === 'lost_member') throw new Error(token);
    return Response.json({ data: { result: { target: { id: issue.id, repository: repositoryInfo(operation) } } } });
  }
  if (operation === 'Destination') {
    if (mode === 'denied') return new Response(token, { status: 401 });
    if (mode === 'redirect') return Response.redirect('https://example.invalid');
    if (mode === 'race') {
      if (parkedDestination !== undefined) {
        parkedDestination();
        parkedDestination = undefined;
      } else {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 8_000);
          parkedDestination = () => { clearTimeout(timer); resolve(); };
        });
      }
    }
    return Response.json({ data: { repository: repositoryInfo(operation) } });
  }
  if (operation === 'Preflight' || operation === 'Receipt') {
    if (operation === 'Preflight' && mode === 'unreadable_at_preflight') return new Response('Not JSON');
    if (variables.id !== repoNode) return Response.json({ data: { node: null } });
    const node = repositoryInfo(operation);
    const requested = Number(variables.number);
    return Response.json({ data: { node: operation === 'Preflight' ? node :
      { ...node, issue: saved.has(requested) ? answerIssue(requested, operation) : null } } });
  }
  if (operation === 'Inventory') {
    if (variables.id !== repoNode) return Response.json({ data: { node: null } });
    const repo = repositoryInfo(operation);
    const all = [...issues.keys()].sort((a, b) => a - b);
    const page = pageOf(all, typeof variables.after === 'string' ? variables.after : null, 100);
    const nodes = page.values.map((which) => ({ ...answerIssue(which, operation), state: issues.get(which)!.state }));
    return Response.json({ data: { node: { ...repo, issues: {
      totalCount: all.length + (mode === 'inventory_incomplete' ? 1 : 0),
      pageInfo: { hasNextPage: page.has_next_page, endCursor: page.returned }, nodes,
    } } } });
  }
  if (operation === 'ReadIssue') {
    if (variables.id !== repoNode) return Response.json({ data: { node: null } });
    const issue = issues.get(Number(variables.number));
    const repo = repositoryInfo(operation);
    const answer = Response.json({ data: { node: { ...repo, issue: issue === undefined ? null : {
      id: issue.id, number: issue.number, title: issue.title, body: issue.body,
      url: `https://github.com/${repo.nameWithOwner}/issues/${issue.number}`,
      state: issue.state, stateReason: issue.stateReason,
    } } } });
    // The provider answered; a slow one can still deliver that answer late.
    if (holdNextRead) {
      holdNextRead = false;
      await hold();
    }
    return answer;
  }
  if (operation === 'ReadAssignees' || operation === 'ReadLabels') {
    if (variables.id !== repoNode) return Response.json({ data: { node: null } });
    const issue = issues.get(Number(variables.number));
    const repo = repositoryInfo(operation);
    const items: { id: string }[] = operation === 'ReadAssignees' ? issue?.assignees ?? [] : issue?.labels ?? [];
    if (mode === 'partial_labels' && operation === 'ReadLabels') return Response.json({ data: { node: null } });
    const paged = mode === 'paged' ? pageOf(items, variables.after as string | null, 1) : pageOf(items, variables.after as string | null, 100);
    const collection = operation === 'ReadAssignees' ? 'assignees' : 'labels';
    return Response.json({ data: { node: { ...repo, issue: issue === undefined ? null : {
      id: issue.id,
      [collection]: { totalCount: items.length, pageInfo: { hasNextPage: paged.has_next_page, endCursor: paged.returned }, nodes: paged.values },
    } } } });
  }
  if (operation === 'ReadComments') {
    const issue = [...issues.values()].find((one) => one.id === variables.issue);
    if (issue === undefined) return Response.json({ data: { node: null } });
    const repo = repositoryInfo(operation);
    // In `hide_comments` the list is complete in shape but behind in time: a
    // comment that landed is not shown yet, as a provider can do.
    const visible = mode === 'hide_comments' ? issue.comments.filter((one) => !one.id.startsWith('IC_synthetic_')) : issue.comments;
    const paged = mode === 'paged' ? pageOf(visible, variables.after as string | null, 1) : pageOf(visible, variables.after as string | null, 100);
    return Response.json({ data: { node: {
      id: issue.id, repository: repo,
      comments: { totalCount: visible.length, pageInfo: { hasNextPage: paged.has_next_page, endCursor: paged.returned }, nodes: paged.values },
    } } });
  }
  if (operation === 'EditIssue') {
    const input = variables.input as Record<string, unknown>;
    const issue = [...issues.values()].find((one) => one.id === input.id);
    if (issue === undefined) return Response.json({ data: { updateIssue: { issue: null } } });
    if (mode === 'refused_edit') return new Response(token, { status: 422 });
    if (input.title !== undefined) { issue.title = String(input.title); saved.set(issue.number, issue.title); }
    if (input.body !== undefined) issue.body = String(input.body);
    if (input.state !== undefined) {
      issue.state = input.state === 'OPEN' ? 'OPEN' : 'CLOSED';
      issue.stateReason = input.stateReason !== undefined ? String(input.stateReason)
        : issue.state === 'OPEN' ? 'REOPENED' : 'COMPLETED';
    } else if (input.stateReason !== undefined) {
      issue.stateReason = String(input.stateReason);
    }
    if (input.assigneeIds !== undefined) issue.assignees = (input.assigneeIds as string[]).map((id) => issue.assignees.find((one) => one.id === id) ?? { login: id, id });
    if (input.labelIds !== undefined) issue.labels = (input.labelIds as string[]).map((id) => issue.labels.find((one) => one.id === id) ?? { name: id, id });
    const repo = repositoryInfo(operation);
    if (mode === 'lost_edit') throw new Error(token);
    return Response.json({ data: { updateIssue: { issue: {
      id: issue.id, number: issue.number, title: issue.title, body: issue.body,
      url: `https://github.com/${repo.nameWithOwner}/issues/${issue.number}`,
      state: issue.state, stateReason: issue.stateReason, repository: repo,
    } } } });
  }
  if (operation === 'AddComment') {
    const input = variables.input as Record<string, unknown>;
    const issue = [...issues.values()].find((one) => one.id === input.subjectId);
    if (issue === undefined) return Response.json({ data: { addComment: { commentEdge: { node: null } } } });
    if (mode === 'refused_comment') return new Response(token, { status: 422 });
    commentNumber += 1;
    const comment = { id: `IC_synthetic_${commentNumber}`, body: String(input.body) };
    if (mode === 'hold_comment') await hold();
    issue.comments.push(comment);
    if (mode === 'lost_comment') throw new Error(token);
    return Response.json({ data: { addComment: { commentEdge: { node: comment } } } });
  }
  if (operation !== 'Create') return new Response(null, { status: 404 });
  const input = variables.input as Record<string, unknown>;
  if (input.repositoryId !== repoNode) return new Response(null, { status: 404 });
  if (mode === 'refused') return new Response(token, { status: 422 });
  number += 1;
  const created = number;
  saved.set(created, String(input.title));
  issues.set(created, {
    id: `I_synthetic_${created}`, number: created, title: String(input.title), body: String(input.body),
    state: 'OPEN', stateReason: null, assignees: [], labels: [], comments: [],
  });
  if (mode === 'lost') throw new Error(token);
  if (mode === 'hold') await hold();
  return Response.json({ data: { createIssue: { issue: answerIssue(created, operation) } } });
}

const worker = program(gmailReader, undefined, undefined, (env) => githubIssues(env, pretendGitHub));

export function seedFictionalIssue(which: number, title: string) {
  if (issues.has(which)) return;
  number = Math.max(number, which);
  saved.set(which, title);
  issues.set(which, { id: `I_synthetic_${which}`, number: which, title, body: '', state: 'OPEN', stateReason: null,
    assignees: [], labels: [], comments: [] });
}

export default {
  fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === `${path}/provider` && request.method === 'POST') {
      return pretendGitHub(new Request(endpoint, request)).catch(() => new Response(null, { status: 503 }));
    }
    if (url.pathname === path) {
      return (async () => {
        if (request.method === 'POST') {
          if (url.searchParams.has('release')) release?.();
          else {
            const text = await request.text();
            const control = /^remote (issue|open|closed|comment|title|description|label|assignee) (\d+)(?: (.*))?$/s.exec(text);
            if (control !== null) {
              const which = Number(control[2]);
              const issue = issues.get(which);
              if (control[1] === 'issue') {
                seedFictionalIssue(which, control[3] ?? 'Existing fictional issue');
              } else if (control[1] === 'comment') {
                if (issue !== undefined) {
                  commentNumber += 1;
                  issue.comments.push({ id: `IC_remote_${commentNumber}`, body: control[3] ?? '' });
                }
              } else if (issue !== undefined && control[1] === 'title') {
                issue.title = control[3] ?? '';
                saved.set(issue.number, issue.title);
              } else if (issue !== undefined && control[1] === 'description') {
                issue.body = control[3] ?? '';
              } else if (issue !== undefined && control[1] === 'label') {
                const label = availableLabels.find(({ id }) => id === control[3]);
                if (label !== undefined && !issue.labels.some(({ id }) => id === label.id)) issue.labels.push(label);
              } else if (issue !== undefined && control[1] === 'assignee') {
                const person = assignablePeople.find(({ id }) => id === control[3]);
                if (person !== undefined && !issue.assignees.some(({ id }) => id === person.id)) issue.assignees.push(person);
              } else if (issue !== undefined) {
                issue.state = control[1] === 'open' ? 'OPEN' : 'CLOSED';
                issue.stateReason = control[1] === 'open' ? 'REOPENED' : (control[3] ?? 'COMPLETED').toUpperCase();
              }
            } else {
              mode = text;
              if (text === 'hold_read') holdNextRead = true;
            }
          }
          return new Response(null, { status: 204 });
        }
        if (url.searchParams.has('wait') && release === undefined) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 8_000);
            arrived = () => { clearTimeout(timer); resolve(); };
          });
        }
        return Response.json({ requests, created: number });
      })();
    }
    return worker.fetch!(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
