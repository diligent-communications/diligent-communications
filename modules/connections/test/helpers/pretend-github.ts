// A pretend GitHub GraphQL endpoint for synthetic inventory tests.
// It never sends a request and never listens. A test hands it to the
// githubIssues adapter in place of the real send function.
// Every response carries a marker of its kind, for a test to verify.

export const GITHUB_MARKS = {
  inventory: 'PRETENDGITHUBINVENTORY',
} as const;

export type PretendGitHubPage = {
  state: 'OPEN' | 'CLOSED';
  page: number;
  cursor: string | null;
  hasNextPage: boolean;
  issues: Array<{
    id: string;
    number: number;
    title: string;
    state: 'OPEN' | 'CLOSED';
    stateReason: string | null;
  }>;
};

export type PretendGitHubRepo = {
  id: number;
  node: string;
  nameWithOwner: string;
  visibility: 'PRIVATE' | 'PUBLIC';
  hasIssuesEnabled: boolean;
};

export function pretendGitHub(options: {
  repo: PretendGitHubRepo;
  pages: PretendGitHubPage[];
  failAt?: { state: 'OPEN' | 'CLOSED'; page: number };
  wrongRepoAt?: { state: 'OPEN' | 'CLOSED'; page: number };
  cursorMismatchAt?: { state: 'OPEN' | 'CLOSED'; page: number };
  badIdentityAt?: { state: 'OPEN' | 'CLOSED'; page: number };
} = { repo: { id: 12345, node: 'R_kgDOXXXXXX', nameWithOwner: 'owner/private-repo', visibility: 'PRIVATE', hasIssuesEnabled: true }, pages: [] }) {
  const { repo, pages, failAt, wrongRepoAt, cursorMismatchAt, badIdentityAt } = options;

  // Organize pages by state and page number
  const pagesByState = new Map<string, Map<number, PretendGitHubPage>>();
  for (const page of pages) {
    const statePages = pagesByState.get(page.state) ?? new Map();
    statePages.set(page.page, page);
    pagesByState.set(page.state, statePages);
  }

  function buildRepositoryNode(overrides: Partial<PretendGitHubRepo> = {}): Record<string, unknown> {
    const r = { ...repo, ...overrides };
    return {
      id: r.node,
      fullDatabaseId: r.id,
      nameWithOwner: r.nameWithOwner,
      visibility: r.visibility,
      hasIssuesEnabled: r.hasIssuesEnabled,
    };
  }

  function buildIssueNode(issue: PretendGitHubPage['issues'][0], repoNode: Record<string, unknown>): Record<string, unknown> {
    return {
      id: issue.id,
      number: issue.number,
      title: issue.title,
      url: `https://github.com/${repo.nameWithOwner}/issues/${issue.number}`,
      state: issue.state,
      stateReason: issue.stateReason,
      repository: buildRepositoryNode(),
    };
  }

  function buildIssuesConnection(page: PretendGitHubPage, repoNode: Record<string, unknown>): Record<string, unknown> {
    return {
      totalCount: page.issues.length,
      pageInfo: {
        hasNextPage: page.hasNextPage,
        endCursor: page.cursor,
      },
      nodes: page.issues.map((issue) => buildIssueNode(issue, repoNode)),
    };
  }

  function buildResponse(state: 'OPEN' | 'CLOSED', pageNum: number, repoOverrides: Partial<PretendGitHubRepo> = {}): Record<string, unknown> {
    const statePages = pagesByState.get(state);
    const page = statePages?.get(pageNum);
    if (!page) {
      // No page defined: return error to simulate missing page when hasNextPage was true
      return buildErrorResponse();
    }
    const repoNode = buildRepositoryNode(repoOverrides);
    return {
      node: {
        ...repoNode,
        issues: buildIssuesConnection(page, repoNode),
      },
    };
  }

  function buildErrorResponse(): Record<string, unknown> {
    return { errors: [{ message: 'Simulated failure' }] };
  }

  return {
    async sendGraphQL(query: string, variables: Record<string, unknown>): Promise<Response> {
      const id = variables.id as string;
      const states = variables.states as string[] | undefined;
      const after = variables.after as string | null | undefined;

      // Verify the query is the inventory query
      if (!query.includes('Inventory') || !query.includes('issues(first: 100')) {
        return new Response(JSON.stringify({ errors: [{ message: 'Not an inventory query' }] }), { status: 200 });
      }

      if (id !== repo.node) {
        return new Response(JSON.stringify({ data: { node: null } }), { status: 200 });
      }

      const state = states?.[0] as 'OPEN' | 'CLOSED' | undefined;
      if (!state || (state !== 'OPEN' && state !== 'CLOSED')) {
        return new Response(JSON.stringify({ data: { node: null } }), { status: 200 });
      }

      // Determine page number from cursor
      const statePages = pagesByState.get(state);
      const allPages = statePages ? Array.from(statePages.values()).sort((a, b) => a.page - b.page) : [];
      let pageNum = 1;
      if (after !== null && after !== undefined) {
        const cursorPage = allPages.find((p) => p.cursor === after);
        if (cursorPage) {
          pageNum = cursorPage.page + 1;
        } else {
          // Unknown cursor
          return new Response(JSON.stringify(buildErrorResponse()), { status: 200 });
        }
      }

      // Check for failure injection
      if (failAt && failAt.state === state && failAt.page === pageNum) {
        return new Response(JSON.stringify(buildErrorResponse()), { status: 200 });
      }

      // Check for wrong repo injection
      const repoOverrides: Partial<PretendGitHubRepo> = {};
      if (wrongRepoAt && wrongRepoAt.state === state && wrongRepoAt.page === pageNum) {
        repoOverrides.nameWithOwner = 'other/other-repo';
        repoOverrides.id = 99999;
        repoOverrides.node = 'R_kgDOOTHER0';
      }

      // Check for bad identity injection
      if (badIdentityAt && badIdentityAt.state === state && badIdentityAt.page === pageNum) {
        repoOverrides.visibility = 'PUBLIC';
      }

      // Check for cursor mismatch injection
      if (cursorMismatchAt && cursorMismatchAt.state === state && cursorMismatchAt.page === pageNum) {
        // The response will have a cursor that doesn't match what we expect
        const statePages = pagesByState.get(state);
        const cursorPage = statePages?.get(pageNum);
        const response = buildResponse(state, pageNum, repoOverrides);
        if (cursorPage?.cursor) {
          // Corrupt the endCursor
          const node = response.node as Record<string, unknown>;
          const issues = node.issues as Record<string, unknown>;
          const pageInfo = issues.pageInfo as Record<string, unknown>;
          issues.pageInfo = { ...pageInfo, endCursor: 'CORRUPTED_CURSOR' };
        }
        return new Response(JSON.stringify({ data: response }), { status: 200 });
      }

      const response = buildResponse(state, pageNum, repoOverrides);
      return new Response(JSON.stringify({ data: response }), { status: 200 });
    },
  };
}

export type PretendGitHub = ReturnType<typeof pretendGitHub>;