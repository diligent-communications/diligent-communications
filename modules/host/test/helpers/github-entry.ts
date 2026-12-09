// A local test entry. Every GitHub request ends here, inside the Worker.
import { githubIssues } from '../../../connections/src/github.ts';
import { gmailReader } from '../../../sources/src/reader.ts';
import { program } from '../../src/worker.ts';

const repository = 'example-org/private-tasks';
const endpoint = `https://api.github.com/repos/${repository}`;
const token = 'synthetic-provider-secret';
const path = '/__test/github';
let mode = '';
let release: (() => void) | undefined;
let arrived: (() => void) | undefined;
let number = 0;
const requests: { method: string; url: string; body?: unknown }[] = [];

async function pretendGitHub(request: Request): Promise<Response> {
  const body = request.method === 'POST' ? await request.json() : undefined;
  requests.push({ method: request.method, url: request.url, ...(body === undefined ? {} : { body }) });
  if (request.headers.get('authorization') !== `Bearer ${token}` || request.redirect !== 'manual') {
    return new Response(token, { status: 401 });
  }
  if (request.method === 'GET' && request.url === endpoint) {
    if (mode === 'denied') return new Response(token, { status: 401 });
    if (mode === 'redirect') return Response.redirect('https://example.invalid');
    return Response.json({
      id: mode === 'wrong_id' ? 995 : 994, full_name: mode === 'wrong_name' ? 'example-org/other-tasks' : repository,
      private: mode !== 'public', visibility: mode === 'public' ? 'public' : mode === 'internal' ? 'internal' : 'private',
      has_issues: mode !== 'disabled',
    });
  }
  if (request.method !== 'POST' || request.url !== `${endpoint}/issues`) return new Response(null, { status: 404 });
  if (mode === 'refused') return new Response(token, { status: 422 });
  number += 1;
  if (mode === 'lost') throw new Error(token);
  if (mode === 'hold') {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 10_000);
      release = () => { clearTimeout(timer); resolve(); };
      arrived?.();
    });
  }
  const repositoryUrl = mode === 'wrong_receipt' ? `${endpoint}-other` : endpoint;
  return Response.json({ number, repository_url: repositoryUrl, url: `${repositoryUrl}/issues/${number}` }, { status: 201 });
}

const worker = program(gmailReader, undefined, undefined, () => githubIssues({
  GITHUB_ISSUE_REPOSITORY: repository,
  GITHUB_ISSUE_REPOSITORY_ID: '994',
  GITHUB_ISSUE_TOKEN: token,
}, pretendGitHub));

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
