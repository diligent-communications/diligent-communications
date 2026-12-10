// A local test entry. Every GitHub request ends here, inside the Worker.
import { githubIssues } from '../../../connections/src/github.ts';
import { gmailReader } from '../../../sources/src/reader.ts';
import { program } from '../../src/worker.ts';

const repository = 'example-org/private-tasks';
const endpoint = 'https://api.github.com/graphql';
const repoNode = 'R_synthetic';
const token = 'synthetic-provider-secret';
const path = '/__test/github';
let mode = '';
let release: (() => void) | undefined;
let arrived: (() => void) | undefined;
let number = 0;
let parkedDestination: (() => void) | undefined;
const saved = new Map<number, string>();
const requests: { operation: string | undefined; variables: unknown }[] = [];

function hold() {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, 10_000);
    release = () => { clearTimeout(timer); resolve(); };
    arrived?.();
  });
}

function repositoryInfo(operation: string) {
  const finalCheck = operation === 'Preflight';
  return {
    id: mode === 'other_node' || (mode === 'other_node_at_preflight' && finalCheck) ? 'R_replacement' : repoNode,
    fullDatabaseId: mode === 'wrong_id' || (mode === 'rename' && operation === 'Destination') ||
      (mode === 'wrong_id_at_preflight' && finalCheck) ? '995' : '994',
    nameWithOwner: mode === 'rename' && operation !== 'Destination' ? 'example-org/renamed-tasks'
      : mode === 'wrong_name' ? 'example-org/other-tasks' : repository,
    visibility: mode === 'public' || (mode === 'public_at_preflight' && finalCheck) ||
      (mode === 'public_at_mutation' && operation === 'Create') ? 'PUBLIC'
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

async function pretendGitHub(request: Request): Promise<Response> {
  const { query, variables } = await request.json<{ query: string; variables: Record<string, unknown> }>();
  const operation = /^(?:query|mutation) ([A-Za-z]+)/.exec(query)?.[1];
  requests.push({ operation, variables });
  if (request.url !== endpoint || request.method !== 'POST' || request.headers.get('authorization') !== `Bearer ${token}` ||
      request.headers.get('x-github-next-global-id') !== '1' || request.redirect !== 'manual') {
    return new Response(token, { status: 401 });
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
  if (operation !== 'Create') return new Response(null, { status: 404 });
  const input = variables.input as Record<string, unknown>;
  if (input.repositoryId !== repoNode) return new Response(null, { status: 404 });
  if (mode === 'refused') return new Response(token, { status: 422 });
  number += 1;
  const created = number;
  saved.set(created, String(input.title));
  if (mode === 'lost') throw new Error(token);
  if (mode === 'hold') await hold();
  return Response.json({ data: { createIssue: { issue: answerIssue(created, operation) } } });
}

const worker = program(gmailReader, undefined, undefined, (env) => githubIssues(env, pretendGitHub));

export default {
  fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === path) {
      return (async () => {
        if (request.method === 'POST') {
          if (url.searchParams.has('release')) release?.();
          else mode = await request.text();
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
