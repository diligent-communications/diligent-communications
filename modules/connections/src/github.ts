import { isRecord } from '../../../contracts/record-fields.ts';

type Destination = { repository: string; id: number };
export type GitHubRepository = Destination & { node: string };
export type GitHubIssue = { id: string; number: number; title: string; url: string; repository: GitHubRepository };
type Creation = { kind: 'created'; issue: GitHubIssue } | { kind: 'held' | 'unverified' | 'refused' | 'unknown' };

export type GitHubIssues = {
  destination: Destination;
  canCreate: boolean;
  repository(): Promise<GitHubRepository | null>;
  create(repository: GitHubRepository, title: string, body: string): Promise<Creation>;
  issue(repository: GitHubRepository, number: number): Promise<GitHubIssue | null>;
};

export type GitHubIssueBindings = {
  GITHUB_ISSUE_CREATION_ENABLED?: string;
  GITHUB_ISSUE_REPOSITORY?: string;
  GITHUB_ISSUE_REPOSITORY_ID?: string;
  GITHUB_ISSUE_TOKEN?: string;
};

const REPOSITORY = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_.-]{1,100}$/;
const DEFINITE_REFUSALS = [400, 401, 403, 404, 410, 422, 429];
const REPOSITORY_FIELDS = 'id fullDatabaseId nameWithOwner visibility hasIssuesEnabled';
const ISSUE_FIELDS = `id number title url repository { ${REPOSITORY_FIELDS} }`;
const REPOSITORY_QUERY = `query Destination($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) { ${REPOSITORY_FIELDS} }
}`;
const PREFLIGHT_QUERY = `query Preflight($id: ID!) {
  node(id: $id) { ... on Repository { ${REPOSITORY_FIELDS} } }
}`;
const ISSUE_QUERY = `query Receipt($id: ID!, $number: Int!) {
  node(id: $id) { ... on Repository { ${REPOSITORY_FIELDS} issue(number: $number) { ${ISSUE_FIELDS} } } }
}`;
const CREATE_MUTATION = `mutation Create($input: CreateIssueInput!) {
  createIssue(input: $input) { issue { ${ISSUE_FIELDS} } }
}`;

function isRepositoryName(value: unknown): value is string {
  return typeof value === 'string' && REPOSITORY.test(value) && !/\/\.{1,2}$/.test(value);
}

function privateRepository(value: unknown, expectedId: number, expectedNode?: string): GitHubRepository | null {
  if (!isRecord(value) || value.visibility !== 'PRIVATE' || !isRepositoryName(value.nameWithOwner) ||
      (typeof value.fullDatabaseId !== 'number' && typeof value.fullDatabaseId !== 'string') ||
      String(value.fullDatabaseId) !== String(expectedId) || typeof value.id !== 'string' || !value.id ||
      (expectedNode !== undefined && value.id !== expectedNode)) return null;
  return { id: expectedId, node: value.id, repository: value.nameWithOwner };
}

function verifiedIssue(value: unknown, pinned: GitHubRepository, number?: number): GitHubIssue | null {
  if (!isRecord(value) || typeof value.id !== 'string' || !value.id || typeof value.title !== 'string' ||
      typeof value.number !== 'number' || !Number.isInteger(value.number) || value.number < 1 || value.number > 2_147_483_647 ||
      (number !== undefined && number !== value.number)) return null;
  const repository = privateRepository(value.repository, pinned.id, pinned.node);
  if (repository === null || value.url !== `https://github.com/${repository.repository}/issues/${value.number}`) return null;
  return { id: value.id, number: value.number, title: value.title, url: value.url, repository };
}

// Creation requires an explicit deployment opt-in and complete bindings.
export function githubIssues(bindings: GitHubIssueBindings, send: (request: Request) => Promise<Response>): GitHubIssues | null {
  const { GITHUB_ISSUE_REPOSITORY: repository, GITHUB_ISSUE_REPOSITORY_ID: repositoryId, GITHUB_ISSUE_TOKEN: token } = bindings;
  if (typeof repositoryId !== 'string') return null;
  const id = Number(repositoryId);
  if (!isRepositoryName(repository) || repositoryId !== String(id) || !Number.isSafeInteger(id) || id < 1 ||
      typeof token !== 'string' || !/^[!-~]+$/.test(token)) return null;
  const allowCreate = bindings.GITHUB_ISSUE_CREATION_ENABLED === 'true';
  const [owner, name] = repository.split('/');

  function sendGraphQL(query: string, variables: Record<string, unknown>) {
    return send(new Request('https://api.github.com/graphql', {
      method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(15_000),
      headers: { accept: 'application/json', authorization: `Bearer ${token}`, 'user-agent': 'Diligent-Communications',
        'content-type': 'application/json', 'x-github-next-global-id': '1' },
      body: JSON.stringify({ query, variables }),
    }));
  }

  async function dataOf(response: Response): Promise<Record<string, unknown> | null> {
    if (response.status !== 200) return null;
    const value: unknown = await response.json();
    return isRecord(value) && value.errors === undefined && isRecord(value.data) ? value.data : null;
  }

  return {
    destination: { repository, id },
    canCreate: allowCreate,
    async repository() {
      try {
        const found = (await dataOf(await sendGraphQL(REPOSITORY_QUERY, { owner, name })))?.repository;
        const pinned = privateRepository(found, id);
        return pinned?.repository.toLowerCase() === repository.toLowerCase() ? pinned : null;
      } catch {
        return null;
      }
    },
    async create(pinned, title, body) {
      if (!allowCreate) return { kind: 'held' };
      // There is no storage or other work between this check and the mutation.
      // GitHub can still change visibility between the two requests.
      try {
        const found = (await dataOf(await sendGraphQL(PREFLIGHT_QUERY, { id: pinned.node })))?.node;
        const target = privateRepository(found, id, pinned.node);
        if (target?.repository.toLowerCase() !== repository.toLowerCase() || !isRecord(found) || found.hasIssuesEnabled !== true) return { kind: 'unverified' };
      } catch {
        return { kind: 'unverified' };
      }
      try {
        const response = await sendGraphQL(CREATE_MUTATION, { input: { repositoryId: pinned.node, title, body } });
        if (DEFINITE_REFUSALS.includes(response.status)) return { kind: 'refused' };
        const created = (await dataOf(response))?.createIssue;
        const issue = isRecord(created) ? verifiedIssue(created.issue, pinned) : null;
        // An unverified response may follow a successful mutation.
        return issue === null ? { kind: 'unknown' } : { kind: 'created', issue };
      } catch {
        return { kind: 'unknown' };
      }
    },
    async issue(pinned, number) {
      try {
        const found = (await dataOf(await sendGraphQL(ISSUE_QUERY, { id: pinned.node, number })))?.node;
        if (!isRecord(found) || privateRepository(found, pinned.id, pinned.node) === null) return null;
        return verifiedIssue(found.issue, pinned, number);
      } catch {
        return null;
      }
    },
  };
}
