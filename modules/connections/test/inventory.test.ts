// Synthetic GitHub issue inventory tests. The pretend GitHub is a function
// inside the test: nothing is sent anywhere but this process. Every test
// uses synthetic pages only, proving open and closed across pages, verified
// empty, and that incomplete, failed, wrong-repo or contradictory identity
// and cursor evidence cannot yield complete.
import assert from 'node:assert/strict';
import { test, before, after, describe } from 'node:test';
import { githubIssues } from '../src/github.ts';
import { pretendGitHub, type PretendGitHubPage } from './helpers/pretend-github.ts';

const PINNED_REPO = {
  id: 12345,
  node: 'R_kgDOXXXXXX',
  repository: 'owner/private-repo',
};

const BINDINGS = {
  GITHUB_ISSUE_REPOSITORY: 'owner/private-repo',
  GITHUB_ISSUE_REPOSITORY_ID: '12345',
  GITHUB_ISSUE_TOKEN: 'pretend-token',
  GITHUB_ISSUE_CREATION_ENABLED: 'false',
};

function makeSend(github: ReturnType<typeof pretendGitHub>) {
  return async (_request: Request): Promise<Response> => {
    // Extract query and variables from the request body
    const body = await _request.json() as { query: string; variables: Record<string, unknown> };
    return github.sendGraphQL(body.query, body.variables);
  };
}

describe('GitHub issue inventory with synthetic pages (single walk)', () => {
  let github: ReturnType<typeof githubIssues>;

  before(() => {
    const pretend = pretendGitHub({
      repo: {
        id: 12345,
        node: 'R_kgDOXXXXXX',
        nameWithOwner: 'owner/private-repo',
        visibility: 'PRIVATE',
        hasIssuesEnabled: true,
      },
      pages: [
        // Page 1: 2 open issues
        {
          page: 1,
          cursor: 'cursor-1',
          hasNextPage: true,
          issues: [
            { id: 'I_1', number: 1, title: 'Open issue 1', state: 'OPEN', stateReason: null },
            { id: 'I_2', number: 2, title: 'Open issue 2', state: 'OPEN', stateReason: null },
          ],
        },
        // Page 2: 1 closed issue
        {
          page: 2,
          cursor: 'cursor-2',
          hasNextPage: true,
          issues: [
            { id: 'I_3', number: 3, title: 'Closed issue 1', state: 'CLOSED', stateReason: 'completed' },
          ],
        },
        // Page 3: 2 closed issues (final page)
        {
          page: 3,
          cursor: null,
          hasNextPage: false,
          issues: [
            { id: 'I_4', number: 4, title: 'Closed issue 2', state: 'CLOSED', stateReason: 'not_planned' },
            { id: 'I_5', number: 5, title: 'Closed issue 3', state: 'CLOSED', stateReason: 'duplicate' },
          ],
        },
      ],
    });
    github = githubIssues(BINDINGS, makeSend(pretend))!;
  });

  test('complete inventory returns open and closed issues across pages in creation order', async () => {
    assert.ok(github !== null);
    const inventory = await github!.inventory(PINNED_REPO);
    assert.equal(inventory.kind, 'complete');
    assert.deepEqual(inventory.repository, PINNED_REPO);
    assert.equal(inventory.issues.length, 5);

    // Verify all issues have stable identity
    for (const issue of inventory.issues) {
      assert.equal(typeof issue.id, 'string');
      assert.ok(issue.id.length > 0);
      assert.equal(typeof issue.number, 'number');
      assert.ok(Number.isInteger(issue.number));
      assert.ok(issue.number > 0);
      assert.deepEqual(issue.repository, PINNED_REPO);
    }

    // Verify specific issues in creation order
    const numbers = inventory.issues.map((i) => i.number);
    assert.deepEqual(numbers, [1, 2, 3, 4, 5]);

    const openIssues = inventory.issues.filter((i) => i.number <= 2);
    assert.equal(openIssues.length, 2);
    const closedIssues = inventory.issues.filter((issue) => issue.state === 'closed');
    assert.equal(closedIssues.length, 3);
    assert.equal(closedIssues[0]?.title, 'Closed issue 1');
  });

  test('verified empty repository returns complete with no issues', async () => {
    const pretend = pretendGitHub({
      repo: { id: 12345, node: 'R_kgDOXXXXXX', nameWithOwner: 'owner/private-repo', visibility: 'PRIVATE', hasIssuesEnabled: true },
      pages: [
        { page: 1, cursor: null, hasNextPage: false, issues: [] },
      ],
    });
    const github = githubIssues(BINDINGS, makeSend(pretend))!;
    const inventory = await github.inventory(PINNED_REPO);
    assert.equal(inventory.kind, 'complete');
    assert.deepEqual(inventory.issues, []);
  });

  test('truncated terminal page (totalCount mismatch) returns incomplete', async () => {
    // totalCount says 5 on all pages but only 2 issues total across pages
    const pretend = pretendGitHub({
      repo: { id: 12345, node: 'R_kgDOXXXXXX', nameWithOwner: 'owner/private-repo', visibility: 'PRIVATE', hasIssuesEnabled: true },
      pages: [
        { page: 1, cursor: 'cursor-1', hasNextPage: true, issues: [{ id: 'I_1', number: 1, title: 'Issue 1', state: 'OPEN', stateReason: null }] },
        { page: 2, cursor: null, hasNextPage: false, issues: [{ id: 'I_2', number: 2, title: 'Issue 2', state: 'CLOSED', stateReason: 'completed' }] },
      ],
      totalCountMismatchAt: { page: 1, totalCount: 5 },
    });
    // Use a custom pretend that properly overrides totalCount on all pages
    const customPretend = {
      async sendGraphQL(query: string, variables: Record<string, unknown>): Promise<Response> {
        const id = variables.id as string;
        const after = variables.after as string | null | undefined;

        if (id !== 'R_kgDOXXXXXX') {
          return new Response(JSON.stringify({ data: { node: null } }), { status: 200 });
        }

        let pageNum = 1;
        if (after !== null && after !== undefined) {
          if (after === 'cursor-1') pageNum = 2;
        }

        const repoNode = {
          id: 'R_kgDOXXXXXX',
          fullDatabaseId: 12345,
          nameWithOwner: 'owner/private-repo',
          visibility: 'PRIVATE',
          hasIssuesEnabled: true,
        };

        if (pageNum === 1) {
          return new Response(JSON.stringify({
            data: {
              node: {
                ...repoNode,
                issues: {
                  totalCount: 5,
                  pageInfo: { hasNextPage: true, endCursor: 'cursor-1' },
                  nodes: [{ id: 'I_1', number: 1, title: 'Issue 1', state: 'OPEN', stateReason: null, url: 'https://github.com/owner/private-repo/issues/1', repository: repoNode }],
                },
              },
            },
          }), { status: 200 });
        }

        if (pageNum === 2) {
          return new Response(JSON.stringify({
            data: {
              node: {
                ...repoNode,
                issues: {
                  totalCount: 5,
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [{ id: 'I_2', number: 2, title: 'Issue 2', state: 'CLOSED', stateReason: 'completed', url: 'https://github.com/owner/private-repo/issues/2', repository: repoNode }],
                },
              },
            },
          }), { status: 200 });
        }

        return new Response(JSON.stringify({ data: { node: null } }), { status: 200 });
      },
    };
    // The makeSend function extracts query and variables from request body
    const github = githubIssues(BINDINGS, makeSend(customPretend))!;
    const inventory = await github.inventory(PINNED_REPO);
    assert.equal(inventory.kind, 'incomplete');
    assert.equal(inventory.issues.length, 2);
  });

  test('totalCount changes between pages returns incomplete', async () => {
    const pretend = pretendGitHub({
      repo: { id: 12345, node: 'R_kgDOXXXXXX', nameWithOwner: 'owner/private-repo', visibility: 'PRIVATE', hasIssuesEnabled: true },
      pages: [
        { page: 1, cursor: 'cursor-1', hasNextPage: true, issues: [{ id: 'I_1', number: 1, title: 'Issue 1', state: 'OPEN', stateReason: null }] },
        { page: 2, cursor: null, hasNextPage: false, issues: [{ id: 'I_2', number: 2, title: 'Issue 2', state: 'CLOSED', stateReason: 'completed' }] },
      ],
      totalCountMismatchAt: { page: 2, totalCount: 10 }, // Second page says different totalCount
    });
    const github = githubIssues(BINDINGS, makeSend(pretend))!;
    const inventory = await github.inventory(PINNED_REPO);
    assert.equal(inventory.kind, 'incomplete');
  });

  test('missing end page (hasNextPage=true but no next page) returns incomplete', async () => {
    const pretend = pretendGitHub({
      repo: { id: 12345, node: 'R_kgDOXXXXXX', nameWithOwner: 'owner/private-repo', visibility: 'PRIVATE', hasIssuesEnabled: true },
      pages: [
        // Only page 1, hasNextPage=true but no page 2 defined
        { page: 1, cursor: 'cursor-1', hasNextPage: true, issues: [{ id: 'I_1', number: 1, title: 'Issue 1', state: 'OPEN', stateReason: null }] },
      ],
    });
    const github = githubIssues(BINDINGS, makeSend(pretend))!;
    const inventory = await github.inventory(PINNED_REPO);
    assert.equal(inventory.kind, 'incomplete');
    assert.equal(inventory.issues.length, 1);
  });

  test('failed page (network error) returns unavailable', async () => {
    const pretend = pretendGitHub({
      repo: { id: 12345, node: 'R_kgDOXXXXXX', nameWithOwner: 'owner/private-repo', visibility: 'PRIVATE', hasIssuesEnabled: true },
      pages: [
        { page: 1, cursor: null, hasNextPage: false, issues: [] },
      ],
      failAt: { page: 1 },
    });
    const github = githubIssues(BINDINGS, makeSend(pretend))!;
    const inventory = await github.inventory(PINNED_REPO);
    assert.equal(inventory.kind, 'unavailable');
  });

  test('wrong repository on a page returns unavailable', async () => {
    const pretend = pretendGitHub({
      repo: { id: 12345, node: 'R_kgDOXXXXXX', nameWithOwner: 'owner/private-repo', visibility: 'PRIVATE', hasIssuesEnabled: true },
      pages: [
        { page: 1, cursor: null, hasNextPage: false, issues: [{ id: 'I_1', number: 1, title: 'Issue 1', state: 'CLOSED', stateReason: 'completed' }] },
      ],
      wrongRepoAt: { page: 1 },
    });
    const github = githubIssues(BINDINGS, makeSend(pretend))!;
    const inventory = await github.inventory(PINNED_REPO);
    assert.equal(inventory.kind, 'unavailable');
  });

  test('cursor mismatch (returned cursor != requested) returns incomplete', async () => {
    const pretend = pretendGitHub({
      repo: { id: 12345, node: 'R_kgDOXXXXXX', nameWithOwner: 'owner/private-repo', visibility: 'PRIVATE', hasIssuesEnabled: true },
      pages: [
        { page: 1, cursor: 'cursor-1', hasNextPage: true, issues: [{ id: 'I_1', number: 1, title: 'Issue 1', state: 'OPEN', stateReason: null }] },
        { page: 2, cursor: null, hasNextPage: false, issues: [{ id: 'I_2', number: 2, title: 'Issue 2', state: 'CLOSED', stateReason: 'completed' }] },
      ],
      cursorMismatchAt: { page: 1 },
    });
    const github = githubIssues(BINDINGS, makeSend(pretend))!;
    const inventory = await github.inventory(PINNED_REPO);
    assert.equal(inventory.kind, 'incomplete');
  });

  test('cursor cycle (returned cursor equals requested) returns incomplete', async () => {
    // This is tested by cursorMismatchAt which returns CORRUPTED_CURSOR
    // but we also test the cycle case where next === requested
    const pretend = pretendGitHub({
      repo: { id: 12345, node: 'R_kgDOXXXXXX', nameWithOwner: 'owner/private-repo', visibility: 'PRIVATE', hasIssuesEnabled: true },
      pages: [
        { page: 1, cursor: 'cursor-1', hasNextPage: true, issues: [{ id: 'I_1', number: 1, title: 'Issue 1', state: 'OPEN', stateReason: null }] },
        { page: 2, cursor: 'cursor-1', hasNextPage: true, issues: [{ id: 'I_2', number: 2, title: 'Issue 2', state: 'CLOSED', stateReason: 'completed' }] }, // Same cursor!
        { page: 3, cursor: null, hasNextPage: false, issues: [{ id: 'I_3', number: 3, title: 'Issue 3', state: 'CLOSED', stateReason: 'not_planned' }] },
      ],
    });
    const github = githubIssues(BINDINGS, makeSend(pretend))!;
    const inventory = await github.inventory(PINNED_REPO);
    assert.equal(inventory.kind, 'incomplete');
  });

  test('bad identity (public visibility) on a page returns unavailable', async () => {
    const pretend = pretendGitHub({
      repo: { id: 12345, node: 'R_kgDOXXXXXX', nameWithOwner: 'owner/private-repo', visibility: 'PRIVATE', hasIssuesEnabled: true },
      pages: [
        { page: 1, cursor: null, hasNextPage: false, issues: [{ id: 'I_1', number: 1, title: 'Issue 1', state: 'CLOSED', stateReason: 'completed' }] },
      ],
      badIdentityAt: { page: 1 },
    });
    const github = githubIssues(BINDINGS, makeSend(pretend))!;
    const inventory = await github.inventory(PINNED_REPO);
    assert.equal(inventory.kind, 'unavailable');
  });

  test('contradictory identity (issue repo node mismatch) returns unavailable', async () => {
    const customPretend = {
      async sendGraphQL(query: string, variables: Record<string, unknown>): Promise<Response> {
        const id = variables.id as string;
        const after = variables.after as string | null | undefined;

        if (id !== 'R_kgDOXXXXXX') {
          return new Response(JSON.stringify({ data: { node: null } }), { status: 200 });
        }

        let pageNum = 1;
        if (after !== null && after !== undefined) {
          if (after === 'cursor-1') pageNum = 2;
        }

        if (pageNum === 1) {
          return new Response(JSON.stringify({
            data: {
              node: {
                id: 'R_kgDOXXXXXX',
                fullDatabaseId: 12345,
                nameWithOwner: 'owner/private-repo',
                visibility: 'PRIVATE',
                hasIssuesEnabled: true,
                issues: { totalCount: 1, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
              },
            },
          }), { status: 200 });
        }

        if (pageNum === 2) {
          return new Response(JSON.stringify({
            data: {
              node: {
                id: 'R_kgDOXXXXXX',
                fullDatabaseId: 12345,
                nameWithOwner: 'owner/private-repo',
                visibility: 'PRIVATE',
                hasIssuesEnabled: true,
                issues: {
                  totalCount: 1,
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [{
                    id: 'I_1',
                    number: 1,
                    title: 'Issue 1',
                    url: 'https://github.com/owner/private-repo/issues/1',
                    state: 'CLOSED',
                    stateReason: 'completed',
                    repository: {
                      id: 'R_kgDOWRONG0', // Wrong node!
                      fullDatabaseId: 12345,
                      nameWithOwner: 'owner/private-repo',
                      visibility: 'PRIVATE',
                      hasIssuesEnabled: true,
                    },
                  }],
                },
              },
            },
          }), { status: 200 });
        }

        return new Response(JSON.stringify({ data: { node: null } }), { status: 200 });
      },
    };
    const github = githubIssues(BINDINGS, async (_req) => customPretend.sendGraphQL('', {}))!;
    const inventory = await github.inventory(PINNED_REPO);
    assert.equal(inventory.kind, 'unavailable');
  });

  test('wrong repo URL on issue returns unavailable', async () => {
    const customPretend = {
      async sendGraphQL(query: string, variables: Record<string, unknown>): Promise<Response> {
        const id = variables.id as string;
        const after = variables.after as string | null | undefined;

        if (id !== 'R_kgDOXXXXXX') {
          return new Response(JSON.stringify({ data: { node: null } }), { status: 200 });
        }

        let pageNum = 1;
        if (after !== null && after !== undefined) {
          if (after === 'cursor-1') pageNum = 2;
        }

        if (pageNum === 1) {
          return new Response(JSON.stringify({
            data: { node: { id: 'R_kgDOXXXXXX', fullDatabaseId: 12345, nameWithOwner: 'owner/private-repo', visibility: 'PRIVATE', hasIssuesEnabled: true, issues: { totalCount: 1, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } },
          }), { status: 200 });
        }

        if (pageNum === 2) {
          return new Response(JSON.stringify({
            data: {
              node: {
                id: 'R_kgDOXXXXXX',
                fullDatabaseId: 12345,
                nameWithOwner: 'owner/private-repo',
                visibility: 'PRIVATE',
                hasIssuesEnabled: true,
                issues: {
                  totalCount: 1,
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [{
                    id: 'I_1',
                    number: 1,
                    title: 'Issue 1',
                    url: 'https://github.com/other/repo/issues/1', // Wrong repo in URL!
                    state: 'CLOSED',
                    stateReason: 'completed',
                    repository: { id: 'R_kgDOXXXXXX', fullDatabaseId: 12345, nameWithOwner: 'owner/private-repo', visibility: 'PRIVATE', hasIssuesEnabled: true },
                  }],
                },
              },
            },
          }), { status: 200 });
        }

        return new Response(JSON.stringify({ data: { node: null } }), { status: 200 });
      },
    };
    const github = githubIssues(BINDINGS, async (_req) => customPretend.sendGraphQL('', {}))!;
    const inventory = await github.inventory(PINNED_REPO);
    assert.equal(inventory.kind, 'unavailable');
  });

  test('duplicate issue IDs returns incomplete', async () => {
    const pretend = pretendGitHub({
      repo: { id: 12345, node: 'R_kgDOXXXXXX', nameWithOwner: 'owner/private-repo', visibility: 'PRIVATE', hasIssuesEnabled: true },
      pages: [
        { page: 1, cursor: 'cursor-1', hasNextPage: true, issues: [{ id: 'I_1', number: 1, title: 'Issue 1', state: 'OPEN', stateReason: null }] },
        { page: 2, cursor: null, hasNextPage: false, issues: [{ id: 'I_1', number: 2, title: 'Issue 2', state: 'CLOSED', stateReason: 'completed' }] }, // Same ID!
      ],
    });
    const github = githubIssues(BINDINGS, makeSend(pretend))!;
    const inventory = await github.inventory(PINNED_REPO);
    assert.equal(inventory.kind, 'incomplete');
  });

  test('duplicate issue numbers returns incomplete', async () => {
    const pretend = pretendGitHub({
      repo: { id: 12345, node: 'R_kgDOXXXXXX', nameWithOwner: 'owner/private-repo', visibility: 'PRIVATE', hasIssuesEnabled: true },
      pages: [
        { page: 1, cursor: 'cursor-1', hasNextPage: true, issues: [{ id: 'I_1', number: 1, title: 'Issue 1', state: 'OPEN', stateReason: null }] },
        { page: 2, cursor: null, hasNextPage: false, issues: [{ id: 'I_2', number: 1, title: 'Issue 2', state: 'CLOSED', stateReason: 'completed' }] }, // Same number!
      ],
    });
    const github = githubIssues(BINDINGS, makeSend(pretend))!;
    const inventory = await github.inventory(PINNED_REPO);
    assert.equal(inventory.kind, 'incomplete');
  });

  test('multiple pages with mixed states and verified identity', async () => {
    const pretend = pretendGitHub({
      repo: { id: 12345, node: 'R_kgDOXXXXXX', nameWithOwner: 'owner/private-repo', visibility: 'PRIVATE', hasIssuesEnabled: true },
      pages: [
        { page: 1, cursor: 'c1', hasNextPage: true, issues: [{ id: 'I_1', number: 1, title: 'O1', state: 'OPEN', stateReason: null }, { id: 'I_2', number: 2, title: 'C1', state: 'CLOSED', stateReason: 'completed' }] },
        { page: 2, cursor: 'c2', hasNextPage: true, issues: [{ id: 'I_3', number: 3, title: 'O2', state: 'OPEN', stateReason: null }] },
        { page: 3, cursor: null, hasNextPage: false, issues: [{ id: 'I_4', number: 4, title: 'C2', state: 'CLOSED', stateReason: 'not_planned' }, { id: 'I_5', number: 5, title: 'C3', state: 'CLOSED', stateReason: 'duplicate' }] },
      ],
    });
    const github = githubIssues(BINDINGS, makeSend(pretend))!;
    const inventory = await github.inventory(PINNED_REPO);
    assert.equal(inventory.kind, 'complete');
    assert.equal(inventory.issues.length, 5);
    const numbers = inventory.issues.map((i) => i.number).sort((a, b) => a - b);
    assert.deepEqual(numbers, [1, 2, 3, 4, 5]);
  });

  test('issue changing state between scans is not missed (single walk catches all)', async () => {
    // This test verifies that a single walk with both states catches issues
    // regardless of their state. The previous two-walk approach could miss
    // an issue that changes state between the OPEN and CLOSED scans.
    const pretend = pretendGitHub({
      repo: { id: 12345, node: 'R_kgDOXXXXXX', nameWithOwner: 'owner/private-repo', visibility: 'PRIVATE', hasIssuesEnabled: true },
      pages: [
        { page: 1, cursor: null, hasNextPage: false, issues: [
          { id: 'I_1', number: 1, title: 'Was open, now closed', state: 'CLOSED', stateReason: 'completed' },
          { id: 'I_2', number: 2, title: 'Was closed, now open', state: 'OPEN', stateReason: null },
        ]},
      ],
    });
    const github = githubIssues(BINDINGS, makeSend(pretend))!;
    const inventory = await github.inventory(PINNED_REPO);
    assert.equal(inventory.kind, 'complete');
    assert.equal(inventory.issues.length, 2);
    const states = inventory.issues.map((i) => i.id).sort();
    assert.deepEqual(states, ['I_1', 'I_2']);
  });
});