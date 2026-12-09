import { isRecord } from '../../../contracts/record-fields.ts';

export type GitHubIssues = {
  destination: { repository: string; id: number };
  verify(): Promise<boolean>;
  create(title: string, body: string): Promise<{ kind: 'created'; number: number } | { kind: 'refused' } | { kind: 'unknown' }>;
};

export type GitHubIssueBindings = {
  GITHUB_ISSUE_REPOSITORY?: string;
  GITHUB_ISSUE_REPOSITORY_ID?: string;
  GITHUB_ISSUE_TOKEN?: string;
};

const REPOSITORY = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_.-]{1,100}$/;
const DEFINITE_REFUSALS = [400, 401, 403, 404, 410, 422, 429];

export function githubIssues(bindings: GitHubIssueBindings, send: (request: Request) => Promise<Response>): GitHubIssues | null {
  const { GITHUB_ISSUE_REPOSITORY: repository, GITHUB_ISSUE_REPOSITORY_ID: repositoryId, GITHUB_ISSUE_TOKEN: token } = bindings;
  const id = Number(repositoryId);
  if (repository === undefined || !REPOSITORY.test(repository) || /\/\.{1,2}$/.test(repository) ||
      repositoryId !== String(id) || !Number.isSafeInteger(id) || id < 1 || !token || /\s/.test(token)) {
    return null;
  }

  const endpoint = `https://api.github.com/repos/${repository}`;
  function request(path: string, body?: { title: string; body: string }) {
    const headers = new Headers({
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${token}`,
      'user-agent': 'Diligent-Communications',
      'x-github-api-version': '2026-03-10',
    });
    if (body !== undefined) headers.set('content-type', 'application/json');
    return send(new Request(endpoint + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers, body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'manual', signal: AbortSignal.timeout(15_000),
    }));
  }

  return {
    destination: { repository, id },
    async verify() {
      try {
        const response = await request('');
        if (response.status !== 200) return false;
        const found: unknown = await response.json();
        return isRecord(found) && found.id === id && typeof found.full_name === 'string' &&
          found.full_name.toLowerCase() === repository.toLowerCase() &&
          found.private === true && found.visibility === 'private' && found.has_issues === true;
      } catch {
        return false;
      }
    },
    async create(title, body) {
      try {
        const response = await request('/issues', { title, body });
        if (DEFINITE_REFUSALS.includes(response.status)) return { kind: 'refused' };
        if (response.status !== 201) return { kind: 'unknown' };
        const issue: unknown = await response.json();
        // Only a receipt for an issue at this exact API destination closes the claim.
        if (isRecord(issue) && typeof issue.number === 'number' && Number.isSafeInteger(issue.number) && issue.number > 0 &&
            typeof issue.repository_url === 'string' && issue.repository_url.toLowerCase() === endpoint.toLowerCase() &&
            issue.url === `${issue.repository_url}/issues/${issue.number}` && !('pull_request' in issue)) {
          return { kind: 'created', number: issue.number };
        }
      } catch {
        // The request may have landed. Its claim must survive this answer.
      }
      return { kind: 'unknown' };
    },
  };
}
