import { isRecord } from '../../../contracts/record-fields.ts';
import { isGitHubActor, isGitHubLabel } from '../../../contracts/github-issue-sync.ts';
import type { GitHubIssueWrite } from '../../../contracts/github-issue-sync.ts';

type Destination = { repository: string; id: number };
export type GitHubRepository = Destination & { node: string };
export type GitHubIssue = { id: string; number: number; title: string; url: string; repository: GitHubRepository };
export type GitHubIssueMembers = 'assignees' | 'labels';
export type GitHubIssueMember = { node: string; name: string };
type Creation = { kind: 'created'; issue: GitHubIssue } | { kind: 'held' | 'unverified' | 'refused' | 'unknown' };

// One answer to one issue write. `edited` is the issue as the provider says it
// now is, in the repository this adapter pinned. A refusal is definite. An
// unknown answer may follow a write that landed.
export type GitHubIssueEditOutcome =
  | { kind: 'edited'; issue: GitHubIssue & { description: string; state: string; close_reason: string | null } }
  | { kind: 'refused' }
  | { kind: 'unverified' }
  | { kind: 'unknown' };

export type GitHubCommentOutcome =
  | { kind: 'commented'; comment: { id: string; body: string } }
  | { kind: 'refused' }
  | { kind: 'unknown' };

export type GitHubIssueIdentity = Pick<GitHubIssue, 'id' | 'number' | 'repository'>;
type GitHubInventoryIssue = GitHubIssueIdentity & { title: string; state: 'open' | 'closed' };

export type GitHubIssueInventory =
  | { kind: 'complete' | 'incomplete'; repository: GitHubRepository; issues: readonly GitHubInventoryIssue[] }
  | { kind: 'unavailable' };

export type GitHubIssues = {
  destination: Destination;
  canCreate: boolean;
  canWrite: boolean;
  directAgentIds: ReadonlySet<string>;
  workspaceOrigin: string | null;
  repository(): Promise<GitHubRepository | null>;
  create(repository: GitHubRepository, title: string, body: string): Promise<Creation>;
  issue(repository: GitHubRepository, number: number): Promise<GitHubIssue | null>;
  // The normalized payload the shared issue check reads: one issue, or what
  // stands in its place. It never signs in and never decides a Brief line.
  read(repository: GitHubRepository, number: number): Promise<unknown>;
  // The pages of one issue's comments, reached by the issue node itself, as
  // the shared check walks them.
  comments(repository: GitHubRepository, issue: string): Promise<unknown>;
  memberChoices(repository: GitHubRepository, collection: GitHubIssueMembers, query: string): Promise<{ members: GitHubIssueMember[]; more: boolean } | null>;
  memberPages(repository: GitHubRepository, collection: GitHubIssueMembers, number: number): Promise<unknown>;
  changeMember(repository: GitHubRepository, issue: string, collection: GitHubIssueMembers, action: 'add' | 'remove', node: string): Promise<'changed' | 'refused' | 'unverified' | 'unknown'>;
  edit(repository: GitHubRepository, request: GitHubIssueWrite): Promise<GitHubIssueEditOutcome>;
  comment(repository: GitHubRepository, issue: string, body: string): Promise<GitHubCommentOutcome>;
  // A read-only inventory of every issue in the private repository, open and
  // closed. Return identity and the issue title and state for the owner's list.
  // Returns 'complete' only when a
  // contiguous walk from the first page through a page that says it is the end
  // succeeds for both states, with verified repository identity on every page.
  inventory(repository: GitHubRepository): Promise<GitHubIssueInventory>;
};

export type GitHubIssueBindings = {
  GITHUB_ISSUE_CREATION_ENABLED?: string;
  GITHUB_ISSUE_DIRECT_AGENT_IDS?: string;
  GITHUB_ISSUE_WORKSPACE_ORIGIN?: string;
  GITHUB_ISSUE_REPOSITORY?: string;
  GITHUB_ISSUE_REPOSITORY_ID?: string;
  GITHUB_ISSUE_TOKEN?: string;
};

const AGENT_ID = /^[0-9a-f]{16}$/;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

// Parses the owner-controlled private deployment binding naming durable agent
// IDs permitted to submit one Brief matter directly as a GitHub issue. Fails
// closed to an empty set if omitted, blank, or containing any malformed entry.
export function directGitHubIssueAgentIds(raw: unknown): ReadonlySet<string> {
  if (typeof raw !== 'string') return new Set();
  const trimmed = raw.trim();
  if (trimmed === '') return new Set();
  const entries = trimmed.split(',').map((entry) => entry.trim());
  if (entries.some((entry) => !AGENT_ID.test(entry))) return new Set();
  return new Set(entries);
}

// Parses the owner-controlled canonical workspace origin for outbound Brief
// matter permalinks. Accepts only an exact origin with no path, query,
// fragment, or credentials: https:// for any host, or http:// only for
// explicit loopback hosts used in local development and tests.
export function canonicalWorkspaceOrigin(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed === '' || /[\s\u0000-\u001f\u007f]/.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.origin === 'null' || parsed.origin !== trimmed) return null;
    if (parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '') return null;
    if (parsed.username !== '' || parsed.password !== '') return null;
    if (parsed.protocol === 'https:') return parsed.origin;
    if (parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) return parsed.origin;
    return null;
  } catch {
    return null;
  }
}

const REPOSITORY = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_.-]{1,100}$/;
const DEFINITE_REFUSALS = [400, 401, 403, 404, 410, 422, 429];
const REPOSITORY_FIELDS = 'id fullDatabaseId nameWithOwner visibility hasIssuesEnabled';
const REPOSITORY_IDENTITY_FIELDS = 'id fullDatabaseId nameWithOwner visibility';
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
const READ_ISSUE_QUERY = `query ReadIssue($id: ID!, $number: Int!) {
  node(id: $id) { ... on Repository { ${REPOSITORY_IDENTITY_FIELDS}
    issue(number: $number) { id number title body url state stateReason } } }
}`;
const MEMBER_QUERIES = {
  assignees: `query ReadAssignees($id: ID!, $number: Int!, $after: String) {
    node(id: $id) { ... on Repository { ${REPOSITORY_IDENTITY_FIELDS}
      issue(number: $number) { id assignees(first: 100, after: $after) { totalCount pageInfo { hasNextPage endCursor } nodes { login id } } } } }
  }`,
  labels: `query ReadLabels($id: ID!, $number: Int!, $after: String) {
    node(id: $id) { ... on Repository { ${REPOSITORY_IDENTITY_FIELDS}
      issue(number: $number) { id labels(first: 100, after: $after) { totalCount pageInfo { hasNextPage endCursor } nodes { name id } } } } }
  }`,
} as const;
const COMMENTS_QUERY = `query ReadComments($issue: ID!, $after: String) {
  node(id: $issue) { ... on Issue { id repository { ${REPOSITORY_IDENTITY_FIELDS} }
    comments(first: 100, after: $after) { totalCount pageInfo { hasNextPage endCursor } nodes { id body } } } }
}`;
const MEMBER_CHOICES = {
  assignees: `query AssigneeChoices($id: ID!, $query: String) {
    node(id: $id) { ... on Repository { ${REPOSITORY_IDENTITY_FIELDS}
      choices: assignableUsers(first: 25, query: $query) { pageInfo { hasNextPage } nodes { id login } } } }
  }`,
  labels: `query LabelChoices($id: ID!, $query: String) {
    node(id: $id) { ... on Repository { ${REPOSITORY_IDENTITY_FIELDS}
      choices: labels(first: 25, query: $query) { pageInfo { hasNextPage } nodes { id name } } } }
  }`,
} as const;

// Inventory: list all issues (open and closed) in a private repository.
// Uses a single Repository.issues connection with both states for stable
// creation order. Verifies totalCount consistency, cursor progression,
// and unique identity across the entire walk.
const INVENTORY_ISSUE_FIELDS = `id number title url state repository { ${REPOSITORY_IDENTITY_FIELDS} }`;
const INVENTORY_QUERY = `query Inventory($id: ID!, $after: String) {
  node(id: $id) { ... on Repository { ${REPOSITORY_IDENTITY_FIELDS}
    issues(first: 100, states: [OPEN, CLOSED], orderBy: { field: CREATED_AT, direction: ASC }, after: $after) { totalCount pageInfo { hasNextPage endCursor } nodes { ${INVENTORY_ISSUE_FIELDS} } } } }
}`;

const MEMBER_MUTATIONS = {
  assignees: { add: 'AddAssigneesToAssignable', remove: 'RemoveAssigneesFromAssignable', target: 'assignable', ids: 'assigneeIds' },
  labels: { add: 'AddLabelsToLabelable', remove: 'RemoveLabelsFromLabelable', target: 'labelable', ids: 'labelIds' },
} as const;
const EDIT_MUTATION = `mutation EditIssue($input: UpdateIssueInput!) {
  updateIssue(input: $input) { issue { id number title body url state stateReason repository { ${REPOSITORY_IDENTITY_FIELDS} } } }
}`;
const COMMENT_MUTATION = `mutation AddComment($input: AddCommentInput!) {
  addComment(input: $input) { commentEdge { node { id body } } }
}`;
// A walk that never ends is refused rather than followed forever.
const PAGE_LIMIT = 50;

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

// The repository a page or issue answer names, exactly as it named it. The
// shared check decides whether it is the pinned one.
function namedRepository(value: unknown): { repository: string; id: number; node: string; visibility: string } | null {
  if (!isRecord(value) || typeof value.id !== 'string' || !value.id || !isRepositoryName(value.nameWithOwner) ||
      (typeof value.fullDatabaseId !== 'number' && typeof value.fullDatabaseId !== 'string')) return null;
  const id = Number(value.fullDatabaseId);
  if (!Number.isSafeInteger(id) || id < 1) return null;
  return { repository: value.nameWithOwner, id, node: value.id, visibility: typeof value.visibility === 'string' ? value.visibility : '' };
}

function identityOf(repository: { repository: string; id: number; node: string }): { repository: string; id: number; node: string } {
  return { repository: repository.repository, id: repository.id, node: repository.node };
}

function reasonOf(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return typeof value === 'string' ? value.toLowerCase() : String(value);
}

function stateOf(value: unknown): unknown {
  return value === 'OPEN' ? 'open' : value === 'CLOSED' ? 'closed' : value;
}

function verifiedIssue(value: unknown, pinned: GitHubRepository, number?: number): GitHubIssue | null {
  if (!isRecord(value) || typeof value.id !== 'string' || !value.id || typeof value.title !== 'string' ||
      typeof value.number !== 'number' || !Number.isInteger(value.number) || value.number < 1 || value.number > 2_147_483_647 ||
      (number !== undefined && number !== value.number)) return null;
  const repository = privateRepository(value.repository, pinned.id, pinned.node);
  if (repository === null || value.url !== `https://github.com/${repository.repository}/issues/${value.number}`) return null;
  return { id: value.id, number: value.number, title: value.title, url: value.url, repository };
}

function observationId(): string {
  return crypto.randomUUID();
}

// One page of a member or comment walk, in the shape the shared check reads.
// A malformed entry is handed on as an empty record so the check records it
// as unreadable and keeps the rest of the page.
function pageOf(
  collection: 'assignees' | 'labels' | 'comments',
  source: { repository: string; id: number; node: string },
  issue: string,
  requested: string | null,
  connection: unknown,
  observation: string,
): unknown | null {
  if (!isRecord(connection) || !isRecord(connection.pageInfo)) return null;
  const { hasNextPage, endCursor } = connection.pageInfo;
  if (typeof hasNextPage !== 'boolean' || (endCursor !== null && typeof endCursor !== 'string')) return null;
  if (!Array.isArray(connection.nodes)) return null;
  const entries = connection.nodes.map((node) => {
    if (collection === 'comments') {
      return isRecord(node) && typeof node.id === 'string' && typeof node.body === 'string' ? { id: node.id, body: node.body } : {};
    }
    if (collection === 'assignees') {
      return isRecord(node) && typeof node.login === 'string' && typeof node.id === 'string' ? { login: node.login, node: node.id } : {};
    }
    return isRecord(node) && typeof node.name === 'string' && typeof node.id === 'string' ? { name: node.name, node: node.id } : {};
  });
  return {
    collection,
    type: 'issue',
    repository: identityOf(source),
    issue,
    requested,
    returned: endCursor,
    has_next_page: hasNextPage,
    ...(typeof connection.totalCount === 'number' ? { total_count: connection.totalCount } : {}),
    ...(collection === 'comments' ? { comments: entries } : { values: entries }),
    observation,
  };
}

// Creation requires an explicit deployment opt-in and complete bindings.
export function githubIssues(bindings: GitHubIssueBindings, send: (request: Request) => Promise<Response>): GitHubIssues | null {
  const { GITHUB_ISSUE_REPOSITORY: repository, GITHUB_ISSUE_REPOSITORY_ID: repositoryId, GITHUB_ISSUE_TOKEN: token } = bindings;
  if (typeof repositoryId !== 'string') return null;
  const id = Number(repositoryId);
  if (!isRepositoryName(repository) || repositoryId !== String(id) || !Number.isSafeInteger(id) || id < 1 ||
      typeof token !== 'string' || !/^[!-~]+$/.test(token)) return null;
  const allowCreate = bindings.GITHUB_ISSUE_CREATION_ENABLED === 'true';
  const directAgentIds = directGitHubIssueAgentIds(bindings.GITHUB_ISSUE_DIRECT_AGENT_IDS);
  const workspaceOrigin = canonicalWorkspaceOrigin(bindings.GITHUB_ISSUE_WORKSPACE_ORIGIN);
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

  // One walk of one collection. Every page is stamped with one fresh
  // observation id, and the cursor asked for and the one that came back are
  // kept as the provider gave them. A page the provider says is another
  // repository is kept as a marker that carries nothing of it.
  async function walk(
    pinned: GitHubRepository,
    collection: 'assignees' | 'labels' | 'comments',
    subject: { number: number } | { issue: string },
  ): Promise<unknown[]> {
    const observation = observationId();
    const pages: unknown[] = [];
    let requested: string | null = null;
    for (let count = 0; count < PAGE_LIMIT; count += 1) {
      const query = collection === 'comments' ? COMMENTS_QUERY : MEMBER_QUERIES[collection];
      const variables = 'issue' in subject ? { issue: subject.issue, after: requested } : { id: pinned.node, number: subject.number, after: requested };
      let response: Response;
      try {
        response = await sendGraphQL(query, variables);
      } catch {
        pages.push({ failed: true });
        return pages;
      }
      const node = (await dataOf(response))?.node;
      if (!isRecord(node)) {
        pages.push({ failed: true });
        return pages;
      }
      // A member walk reads the repository node; a comment walk reads the issue node, whose repository it names.
      const named = namedRepository(collection === 'comments' ? node.repository : node);
      if (named === null) {
        pages.push({ failed: true });
        return pages;
      }
      if (named.id !== pinned.id || named.node !== pinned.node || named.visibility !== 'PRIVATE') {
        pages.push({ rejected: true });
        return pages;
      }
      const issue = collection === 'comments' ? node : node.issue;
      if (!isRecord(issue) || typeof issue.id !== 'string' || !issue.id) {
        pages.push({ failed: true });
        return pages;
      }
      const page = pageOf(collection, named, issue.id, requested, issue[collection], observation);
      if (page === null) {
        pages.push({ failed: true });
        return pages;
      }
      pages.push(page);
      const connection = issue[collection] as { pageInfo: { hasNextPage: boolean; endCursor: string | null } };
      if (!connection.pageInfo.hasNextPage) return pages;
      const next = connection.pageInfo.endCursor;
      if (typeof next !== 'string' || next === requested) {
        pages.push({ failed: true });
        return pages;
      }
      requested = next;
    }
    pages.push({ failed: true });
    return pages;
  }

  return {
    destination: { repository, id },
    canCreate: allowCreate,
    // The same deployment opt-in covers every write to the issue repository
    // in this slice. Reads need none.
    canWrite: allowCreate,
    directAgentIds,
    workspaceOrigin,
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
    async read(pinned, number) {
      try {
        const node = (await dataOf(await sendGraphQL(READ_ISSUE_QUERY, { id: pinned.node, number })))?.node;
        if (!isRecord(node)) return { kind: 'unavailable' };
        const repository = namedRepository(node);
        if (repository === null) return { kind: 'unavailable' };
        const issue = node.issue;
        // Nothing at that number: a deleted issue, a pull request, or a repository that no longer has it.
        if (issue === null) return { kind: 'number_empty', number, repository };
        if (!isRecord(issue) || typeof issue.id !== 'string' || !issue.id || typeof issue.number !== 'number') return { kind: 'unavailable' };
        return {
          kind: 'issue',
          id: issue.id,
          number: issue.number,
          title: issue.title,
          description: issue.body,
          url: issue.url,
          state: stateOf(issue.state),
          close_reason: reasonOf(issue.stateReason),
          repository,
          assignees: await walk(pinned, 'assignees', { number }),
          labels: await walk(pinned, 'labels', { number }),
        };
      } catch {
        return { kind: 'unavailable' };
      }
    },
    async comments(pinned, issue) {
      try {
        return await walk(pinned, 'comments', { issue });
      } catch {
        return [{ failed: true }];
      }
    },
    async memberChoices(pinned, collection, query) {
      try {
        const repo = (await dataOf(await sendGraphQL(MEMBER_CHOICES[collection], { id: pinned.node, query })))?.node;
        if (!isRecord(repo) || privateRepository(repo, pinned.id, pinned.node) === null || !isRecord(repo.choices) ||
            !isRecord(repo.choices.pageInfo) || typeof repo.choices.pageInfo.hasNextPage !== 'boolean' ||
            !Array.isArray(repo.choices.nodes) || repo.choices.nodes.length > 25) return null;
        const members: GitHubIssueMember[] = [];
        const seen = new Set<string>();
        for (const value of repo.choices.nodes) {
          if (!isRecord(value) || typeof value.id !== 'string' || seen.has(value.id)) return null;
          const actor = { node: value.id, login: value.login };
          const label = { node: value.id, name: value.name };
          const name = collection === 'assignees' ? (isGitHubActor(actor) ? actor.login : null) : (isGitHubLabel(label) ? label.name : null);
          if (name === null) return null;
          seen.add(value.id);
          members.push({ node: value.id, name });
        }
        return { members, more: repo.choices.pageInfo.hasNextPage };
      } catch {
        return null;
      }
    },
    memberPages(pinned, collection, number) {
      return walk(pinned, collection, { number });
    },
    async changeMember(pinned, issue, collection, action, node) {
      const { target, ids, [action]: name } = MEMBER_MUTATIONS[collection];
      const field = name[0]!.toLowerCase() + name.slice(1);
      const query = `mutation ChangeIssueMember($input: ${name}Input!) {
        result: ${field}(input: $input) { target: ${target} { ... on Issue { id repository { ${REPOSITORY_IDENTITY_FIELDS} } } } }
      }`;
      try {
        const response = await sendGraphQL(query, { input: { [target + 'Id']: issue, [ids]: [node] } });
        if (DEFINITE_REFUSALS.includes(response.status)) return 'refused';
        const changed = (await dataOf(response))?.result;
        const result = isRecord(changed) ? changed.target : null;
        if (!isRecord(result) || result.id !== issue) return 'unknown';
        return privateRepository(result.repository, pinned.id, pinned.node) === null ? 'unverified' : 'changed';
      } catch {
        return 'unknown';
      }
    },
    async edit(pinned, request) {
      const input: Record<string, unknown> = { id: request.id };
      if (request.title !== undefined) input.title = request.title;
      if (request.body !== undefined) input.body = request.body;
      if (request.assigneeIds !== undefined) input.assigneeIds = request.assigneeIds;
      if (request.labelIds !== undefined) input.labelIds = request.labelIds;
      if (request.state !== undefined) input.state = request.state === 'open' ? 'OPEN' : 'CLOSED';
      if (request.state === 'closed' && request.closeReason !== undefined && request.closeReason !== null) {
        input.stateReason = String(request.closeReason).toUpperCase();
      }
      try {
        const response = await sendGraphQL(EDIT_MUTATION, { input });
        if (DEFINITE_REFUSALS.includes(response.status)) return { kind: 'refused' };
        const changed = (await dataOf(response))?.updateIssue;
        const issue = isRecord(changed) ? changed.issue : null;
        if (!isRecord(issue) || issue.id !== request.id || typeof issue.body !== 'string') return { kind: 'unknown' };
        const repository = privateRepository(issue.repository, pinned.id, pinned.node);
        if (repository === null) return { kind: 'unverified' };
        const verified = verifiedIssue(issue, pinned);
        if (verified === null || (request.title !== undefined && verified.title !== request.title) ||
            (request.body !== undefined && issue.body !== request.body)) return { kind: 'unknown' };
        const state = stateOf(issue.state);
        if (state !== 'open' && state !== 'closed') return { kind: 'unknown' };
        return { kind: 'edited', issue: { ...verified, description: issue.body, state, close_reason: reasonOf(issue.stateReason) } };
      } catch {
        return { kind: 'unknown' };
      }
    },
    async comment(pinned, issue, body) {
      try {
        const response = await sendGraphQL(COMMENT_MUTATION, { input: { subjectId: issue, body } });
        if (DEFINITE_REFUSALS.includes(response.status)) return { kind: 'refused' };
        const edge = (await dataOf(response))?.addComment;
        const node = isRecord(edge) && isRecord(edge.commentEdge) ? edge.commentEdge.node : null;
        if (!isRecord(node) || typeof node.id !== 'string' || !node.id || typeof node.body !== 'string') return { kind: 'unknown' };
        return { kind: 'commented', comment: { id: node.id, body: node.body } };
      } catch {
        return { kind: 'unknown' };
      }
    },
    async inventory(pinned) {
      // Single walk using Repository.issues with both states [OPEN, CLOSED]
      // for stable creation order. A complete inventory requires:
      // - Verified private repository identity on every page
      // - Cursors progress without cycling
      // - Every page agrees on totalCount
      // - All issue IDs and numbers are distinct
      // - Final unique count matches totalCount
      const allIssues: GitHubInventoryIssue[] = [];
      const seenIds = new Set<string>();
      const seenNumbers = new Set<number>();
      let totalCount: number | null = null;
      let complete = true;
      let gotAnyPage = false;
      let requested: string | null = null;

      for (let count = 0; count < PAGE_LIMIT; count += 1) {
        const variables = { id: pinned.node, after: requested };
        let response: Response;
        try {
          response = await sendGraphQL(INVENTORY_QUERY, variables);
        } catch {
          if (gotAnyPage) {
            complete = false;
            break;
          }
          return { kind: 'unavailable' };
        }
        const data = await dataOf(response);
        const node = data?.node;
        if (!isRecord(node)) {
          if (gotAnyPage) {
            complete = false;
            break;
          }
          return { kind: 'unavailable' };
        }
        // Verify repository identity on every page.
        const named = namedRepository(node);
        if (named === null || named.id !== pinned.id || named.node !== pinned.node || named.visibility !== 'PRIVATE') {
          if (gotAnyPage) {
            complete = false;
            break;
          }
          return { kind: 'unavailable' };
        }
        const issuesConnection = node.issues;
        if (!isRecord(issuesConnection) || !isRecord(issuesConnection.pageInfo)) {
          if (gotAnyPage) {
            complete = false;
            break;
          }
          return { kind: 'unavailable' };
        }
        const { hasNextPage, endCursor } = issuesConnection.pageInfo;
        if (typeof hasNextPage !== 'boolean' || (endCursor !== null && typeof endCursor !== 'string')) {
          if (gotAnyPage) {
            complete = false;
            break;
          }
          return { kind: 'unavailable' };
        }
        if (!Array.isArray(issuesConnection.nodes)) {
          if (gotAnyPage) {
            complete = false;
            break;
          }
          return { kind: 'unavailable' };
        }
        // Verify totalCount consistency
        const pageTotalCount = issuesConnection.totalCount;
        if (typeof pageTotalCount !== 'number' || !Number.isSafeInteger(pageTotalCount) || pageTotalCount < 0) {
          if (gotAnyPage) {
            complete = false;
            break;
          }
          return { kind: 'unavailable' };
        }
        if (totalCount === null) {
          totalCount = pageTotalCount;
        } else if (pageTotalCount !== totalCount) {
          // totalCount changed between pages - incomplete
          complete = false;
          break;
        }
        gotAnyPage = true;
        for (const issueNode of issuesConnection.nodes) {
          if (!isRecord(issueNode) || typeof issueNode.id !== 'string' || !issueNode.id ||
              typeof issueNode.number !== 'number' || !Number.isInteger(issueNode.number) || issueNode.number < 1 ||
              typeof issueNode.title !== 'string' || typeof issueNode.url !== 'string' ||
              (issueNode.state !== 'OPEN' && issueNode.state !== 'CLOSED') || !isRecord(issueNode.repository)) {
            if (gotAnyPage) {
              complete = false;
              break;
            }
            return { kind: 'unavailable' };
          }
          const issueRepo = privateRepository(issueNode.repository, pinned.id, pinned.node);
          if (issueRepo === null) {
            if (gotAnyPage) {
              complete = false;
              break;
            }
            return { kind: 'unavailable' };
          }
          const expectedUrl = `https://github.com/${issueRepo.repository}/issues/${issueNode.number}`;
          if (issueNode.url !== expectedUrl) {
            if (gotAnyPage) {
              complete = false;
              break;
            }
            return { kind: 'unavailable' };
          }
          // Check for duplicate IDs and numbers
          if (seenIds.has(issueNode.id) || seenNumbers.has(issueNode.number)) {
            complete = false;
            break;
          }
          seenIds.add(issueNode.id);
          seenNumbers.add(issueNode.number);
          allIssues.push({ id: issueNode.id, number: issueNode.number, repository: issueRepo,
            title: issueNode.title, state: issueNode.state === 'OPEN' ? 'open' : 'closed' });
        }
        if (!complete) break;
        if (!hasNextPage) {
          break;
        }
        const next = endCursor;
        if (typeof next !== 'string' || next === requested) {
          complete = false;
          break;
        }
        requested = next;
      }

      if (!complete) {
        return { kind: 'incomplete', repository: pinned, issues: allIssues };
      }
      if (!gotAnyPage) {
        // No pages at all - unavailable
        return { kind: 'unavailable' };
      }
      if (totalCount === null) {
        return { kind: 'unavailable' };
      }
      // Verify final unique count matches totalCount
      if (allIssues.length !== totalCount) {
        return { kind: 'incomplete', repository: pinned, issues: allIssues };
      }
      return { kind: 'complete', repository: pinned, issues: allIssues };
    },
  };
}
