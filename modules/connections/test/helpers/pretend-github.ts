// A pretend GitHub GraphQL endpoint for synthetic inventory tests.
// It never sends a request and never listens. A test hands it to the
// githubIssues adapter in place of the real send function.
// Every response carries a marker of its kind, for a test to verify.

export const GITHUB_MARKS = {
  inventory: 'PRETENDGITHUBINVENTORY',
} as const;

export type PretendGitHubPage = {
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
  failAt?: { page: number };
  wrongRepoAt?: { page: number };
  cursorMismatchAt?: { page: number };
  badIdentityAt?: { page: number };
  totalCountMismatchAt?: { page: number; totalCount: number };
} = { repo: { id: 12345, node: 'R_kgDOXXXXXX', nameWithOwner: 'owner/private-repo', visibility: 'PRIVATE', hasIssuesEnabled: true }, pages: [] }) {
  const { repo, pages, failAt, wrongRepoAt, cursorMismatchAt, badIdentityAt, totalCountMismatchAt } = options;

  // Organize pages by page number
  const pagesByNum = new Map<number, PretendGitHubPage>();
  for (const page of pages) {
    pagesByNum.set(page.page, page);
  }

  // Compute total count across all pages
  const totalCount = pages.reduce((sum, page) => sum + page.issues.length, 0);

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

  function buildIssuesConnection(page: PretendGitHubPage, repoNode: Record<string, unknown>, overrideTotalCount?: number): Record<string, unknown> {
    return {
      totalCount: overrideTotalCount ?? totalCount,
      pageInfo: {
        hasNextPage: page.hasNextPage,
        endCursor: page.cursor,
      },
      nodes: page.issues.map((issue) => buildIssueNode(issue, repoNode)),
    };
  }

  function buildResponse(pageNum: number, repoOverrides: Partial<PretendGitHubRepo> = {}, overrideTotalCount?: number): Record<string, unknown> {
    const page = pagesByNum.get(pageNum);
    if (!page) {
      // No page defined: return error to simulate missing page when hasNextPage was true
      return buildErrorResponse();
    }
    const repoNode = buildRepositoryNode(repoOverrides);
    return {
      node: {
        ...repoNode,
        issues: buildIssuesConnection(page, repoNode, overrideTotalCount),
      },
    };
  }

  function buildErrorResponse(): Record<string, unknown> {
    return { errors: [{ message: 'Simulated failure' }] };
  }

  return {
    async sendGraphQL(query: string, variables: Record<string, unknown>): Promise<Response> {
      const id = variables.id as string;
      const after = variables.after as string | null | undefined;

      // Verify the query is the inventory query
      if (!query.includes('Inventory') || !query.includes('issues(first: 100')) {
        return new Response(JSON.stringify({ errors: [{ message: 'Not an inventory query' }] }), { status: 200 });
      }

      if (id !== repo.node) {
        return new Response(JSON.stringify({ data: { node: null } }), { status: 200 });
      }

      // Determine page number from cursor
      const allPages = Array.from(pagesByNum.values()).sort((a, b) => a.page - b.page);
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
      if (failAt && failAt.page === pageNum) {
        return new Response(JSON.stringify(buildErrorResponse()), { status: 200 });
      }

      // Check for wrong repo injection
      const repoOverrides: Partial<PretendGitHubRepo> = {};
      if (wrongRepoAt && wrongRepoAt.page === pageNum) {
        repoOverrides.nameWithOwner = 'other/other-repo';
        repoOverrides.id = 99999;
        repoOverrides.node = 'R_kgDOOTHER0';
      }

      // Check for bad identity injection
      if (badIdentityAt && badIdentityAt.page === pageNum) {
        repoOverrides.visibility = 'PUBLIC';
      }

      // Check for totalCount mismatch injection
      let overrideTotalCount: number | undefined;
      if (totalCountMismatchAt && totalCountMismatchAt.page === pageNum) {
        overrideTotalCount = totalCountMismatchAt.totalCount;
      }

      // Check for cursor mismatch injection
      if (cursorMismatchAt && cursorMismatchAt.page === pageNum) {
        const page = pagesByNum.get(pageNum);
        const response = buildResponse(pageNum, repoOverrides, overrideTotalCount);
        if (page?.cursor) {
          // Corrupt the endCursor
          const node = response.node as Record<string, unknown>;
          const issues = node.issues as Record<string, unknown>;
          const pageInfo = issues.pageInfo as Record<string, unknown>;
          issues.pageInfo = { ...pageInfo, endCursor: 'CORRUPTED_CURSOR' };
        }
        return new Response(JSON.stringify({ data: response }), { status: 200 });
      }

      const response = buildResponse(pageNum, repoOverrides, overrideTotalCount);
      return new Response(JSON.stringify({ data: response }), { status: 200 });
    },
  };
}

export type PretendGitHub = ReturnType<typeof pretendGitHub>;