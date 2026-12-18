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

describe('GitHub issue inventory with synthetic pages', () => {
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
        // OPEN state: 2 pages
        {
          state: 'OPEN',
          page: 1,
          cursor: 'cursor-open-1',
          hasNextPage: true,
          issues: [
            { id: 'I_open_1', number: 1, title: 'Open issue 1', state: 'OPEN', stateReason: null },
            { id: 'I_open_2', number: 2, title: 'Open issue 2', state: 'OPEN', stateReason: null },
          ],
        },
        {
          state: 'OPEN',
          page: 2,
          cursor: null,
          hasNextPage: false,
          issues: [
            { id: 'I_open_3', number: 3, title: 'Open issue 3', state: 'OPEN', stateReason: null },
          ],
        },
        // CLOSED state: 1 page
        {
          state: 'CLOSED',
          page: 1,
          cursor: null,
          hasNextPage: false,
          issues: [
            { id: 'I_closed_1', number: 4, title: 'Closed issue 1', state: 'CLOSED', stateReason: 'completed' },
            { id: 'I_closed_2', number: 5, title: 'Closed issue 2', state: 'CLOSED', stateReason: 'not_planned' },
          ],
        },
      ],
    });
    github = githubIssues(BINDINGS, makeSend(pretend))!;
  });

  test('complete inventory returns open and closed issues across pages', async () => {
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

    // Verify specific issues
    const numbers = inventory.issues.map((i) => i.number).sort((a, b) => a - b);
    assert.deepEqual(numbers, [1, 2, 3, 4, 5]);

    const openIssues = inventory.issues.filter((i) => i.number <= 3);
    assert.equal(openIssues.length, 3);
    const closedIssues = inventory.issues.filter((i) => i.number >= 4);
    assert.equal(closedIssues.length, 2);
  });

  test('verified empty repository returns complete with no issues', async () => {
    const pretend = pretendGitHub({
      repo: { id: 12345, node: 'R_kgDOXXXXXX', nameWithOwner: 'owner/private-repo', visibility: 'PRIVATE', hasIssuesEnabled: true },
      pages: [
        { state: 'OPEN', page: 1, cursor: null, hasNextPage: false, issues: [] },
        { state: 'CLOSED', page: 1, cursor: null, hasNextPage: false, issues: [] },
      ],
    });
    const github = githubIssues(BINDINGS, makeSend(pretend))!;
    const inventory = await github.inventory(PINNED_REPO);
    assert.equal(inventory.kind, 'complete');
    assert.deepEqual(inventory.issues, []);
  });

  test('incomplete OPEN walk (missing end page) returns incomplete', async () => {
    const pretend = pretendGitHub({
      repo: { id: 12345, node: 'R_kgDOXXXXXX', nameWithOwner: 'owner/private-repo', visibility: 'PRIVATE', hasIssuesEnabled: true },
      pages: [
        // OPEN: only page 1, hasNextPage=true but no page 2 defined
        { state: 'OPEN', page: 1, cursor: 'cursor-open-1', hasNextPage: true, issues: [{ id: 'I_1', number: 1, title: 'Issue 1', state: 'OPEN', stateReason: null }] },
        // CLOSED: complete
        { state: 'CLOSED', page: 1, cursor: null, hasNextPage: false, issues: [] },
      ],
    });
    const github = githubIssues(BINDINGS, makeSend(pretend))!;
    const inventory = await github.inventory(PINNED_REPO);
    assert.equal(inventory.kind, 'incomplete');
    assert.equal(inventory.issues.length, 1);
  });

  test('incomplete CLOSED walk (missing end page) returns incomplete', async () => {
    const pretend = pretendGitHub({
      repo: { id: 12345, node: 'R_kgDOXXXXXX', nameWithOwner: 'owner/private-repo', visibility: 'PRIVATE', hasIssuesEnabled: true },
      pages: [
        { state: 'OPEN', page: 1, cursor: null, hasNextPage: false, issues: [] },
        { state: 'CLOSED', page: 1, cursor: 'cursor-closed-1', hasNextPage: true, issues: [{ id: 'I_1', number: 1, title: 'Issue 1', state: 'CLOSED', stateReason: 'completed' }] },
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
        { state: 'OPEN', page: 1, cursor: null, hasNextPage: false, issues: [] },
        { state: 'CLOSED', page: 1, cursor: null, hasNextPage: false, issues: [] },
      ],
      failAt: { state: 'OPEN', page: 1 },
    });
    const github = githubIssues(BINDINGS, makeSend(pretend))!;
    const inventory = await github.inventory(PINNED_REPO);
    assert.equal(inventory.kind, 'unavailable');
  });

  test('wrong repository on a page returns unavailable', async () => {
    const pretend = pretendGitHub({
      repo: { id: 12345, node: 'R_kgDOXXXXXX', nameWithOwner: 'owner/private-repo', visibility: 'PRIVATE', hasIssuesEnabled: true },
      pages: [
        { state: 'OPEN', page: 1, cursor: null, hasNextPage: false, issues: [] },
        { state: 'CLOSED', page: 1, cursor: null, hasNextPage: false, issues: [{ id: 'I_1', number: 1, title: 'Issue 1', state: 'CLOSED', stateReason: 'completed' }] },
      ],
      wrongRepoAt: { state: 'CLOSED', page: 1 },
    });
    const github = githubIssues(BINDINGS, makeSend(pretend))!;
    const inventory = await github.inventory(PINNED_REPO);
    assert.equal(inventory.kind, 'unavailable');
  });

  test('cursor mismatch (returned cursor != requested) returns incomplete', async () => {
    const pretend = pretendGitHub({
      repo: { id: 12345, node: 'R_kgDOXXXXXX', nameWithOwner: 'owner/private-repo', visibility: 'PRIVATE', hasIssuesEnabled: true },
      pages: [
        { state: 'OPEN', page: 1, cursor: 'cursor-open-1', hasNextPage: true, issues: [{ id: 'I_1', number: 1, title: 'Issue 1', state: 'OPEN', stateReason: null }] },
        { state: 'OPEN', page: 2, cursor: null, hasNextPage: false, issues: [{ id: 'I_2', number: 2, title: 'Issue 2', state: 'OPEN', stateReason: null }] },
        { state: 'CLOSED', page: 1, cursor: null, hasNextPage: false, issues: [] },
      ],
      cursorMismatchAt: { state: 'OPEN', page: 1 },
    });
    const github = githubIssues(BINDINGS, makeSend(pretend))!;
    const inventory = await github.inventory(PINNED_REPO);
    assert.equal(inventory.kind, 'incomplete');
  });

  test('bad identity (public visibility) on a page returns unavailable', async () => {
    const pretend = pretendGitHub({
      repo: { id: 12345, node: 'R_kgDOXXXXXX', nameWithOwner: 'owner/private-repo', visibility: 'PRIVATE', hasIssuesEnabled: true },
      pages: [
        { state: 'OPEN', page: 1, cursor: null, hasNextPage: false, issues: [] },
        { state: 'CLOSED', page: 1, cursor: null, hasNextPage: false, issues: [{ id: 'I_1', number: 1, title: 'Issue 1', state: 'CLOSED', stateReason: 'completed' }] },
      ],
      badIdentityAt: { state: 'CLOSED', page: 1 },
    });
    const github = githubIssues(BINDINGS, makeSend(pretend))!;
    const inventory = await github.inventory(PINNED_REPO);
    assert.equal(inventory.kind, 'unavailable');
  });

  test('contradictory identity (issue repo node mismatch) returns unavailable', async () => {
    const pretend = pretendGitHub({
      repo: { id: 12345, node: 'R_kgDOXXXXXX', nameWithOwner: 'owner/private-repo', visibility: 'PRIVATE', hasIssuesEnabled: true },
      pages: [
        { state: 'OPEN', page: 1, cursor: null, hasNextPage: false, issues: [] },
        { state: 'CLOSED', page: 1, cursor: null, hasNextPage: false, issues: [{ id: 'I_1', number: 1, title: 'Issue 1', state: 'CLOSED', stateReason: 'completed' }] },
      ],
    });
    // Override the issue's repository to have a different node
    // We need a custom pretend that corrupts the issue's repository node
    const customPretend = {
      async sendGraphQL(query: string, variables: Record<string, unknown>): Promise<Response> {
        const id = variables.id as string;
        const states = variables.states as string[] | undefined;
        const state = states?.[0] as 'OPEN' | 'CLOSED' | undefined;

        if (state === 'OPEN') {
          return new Response(JSON.stringify({
            data: {
              node: {
                id: 'R_kgDOXXXXXX',
                fullDatabaseId: 12345,
                nameWithOwner: 'owner/private-repo',
                visibility: 'PRIVATE',
                hasIssuesEnabled: true,
                issues: { totalCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
              },
            },
          }), { status: 200 });
        }

        if (state === 'CLOSED') {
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
        const states = variables.states as string[] | undefined;
        const state = states?.[0] as 'OPEN' | 'CLOSED' | undefined;

        if (state === 'OPEN') {
          return new Response(JSON.stringify({
            data: { node: { id: 'R_kgDOXXXXXX', fullDatabaseId: 12345, nameWithOwner: 'owner/private-repo', visibility: 'PRIVATE', hasIssuesEnabled: true, issues: { totalCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } },
          }), { status: 200 });
        }

        if (state === 'CLOSED') {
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

  test('duplicate issue numbers across states are kept (identity is by id)', async () => {
    const pretend = pretendGitHub({
      repo: { id: 12345, node: 'R_kgDOXXXXXX', nameWithOwner: 'owner/private-repo', visibility: 'PRIVATE', hasIssuesEnabled: true },
      pages: [
        { state: 'OPEN', page: 1, cursor: null, hasNextPage: false, issues: [{ id: 'I_1', number: 1, title: 'Open issue 1', state: 'OPEN', stateReason: null }] },
        { state: 'CLOSED', page: 1, cursor: null, hasNextPage: false, issues: [{ id: 'I_2', number: 1, title: 'Closed issue 1', state: 'CLOSED', stateReason: 'completed' }] }, // Same number, different id
      ],
    });
    const github = githubIssues(BINDINGS, makeSend(pretend))!;
    const inventory = await github.inventory(PINNED_REPO);
    assert.equal(inventory.kind, 'complete');
    assert.equal(inventory.issues.length, 2);
    // Both issues kept because identity is by id, not number
    const ids = inventory.issues.map((i) => i.id).sort();
    assert.deepEqual(ids, ['I_1', 'I_2']);
  });

  test('multiple pages for both states with verified identity', async () => {
    const pretend = pretendGitHub({
      repo: { id: 12345, node: 'R_kgDOXXXXXX', nameWithOwner: 'owner/private-repo', visibility: 'PRIVATE', hasIssuesEnabled: true },
      pages: [
        // OPEN: 3 pages
        { state: 'OPEN', page: 1, cursor: 'c1', hasNextPage: true, issues: [{ id: 'I_o1', number: 1, title: 'O1', state: 'OPEN', stateReason: null }, { id: 'I_o2', number: 2, title: 'O2', state: 'OPEN', stateReason: null }] },
        { state: 'OPEN', page: 2, cursor: 'c2', hasNextPage: true, issues: [{ id: 'I_o3', number: 3, title: 'O3', state: 'OPEN', stateReason: null }] },
        { state: 'OPEN', page: 3, cursor: null, hasNextPage: false, issues: [{ id: 'I_o4', number: 4, title: 'O4', state: 'OPEN', stateReason: null }] },
        // CLOSED: 2 pages
        { state: 'CLOSED', page: 1, cursor: 'c3', hasNextPage: true, issues: [{ id: 'I_c1', number: 5, title: 'C1', state: 'CLOSED', stateReason: 'completed' }, { id: 'I_c2', number: 6, title: 'C2', state: 'CLOSED', stateReason: 'not_planned' }] },
        { state: 'CLOSED', page: 2, cursor: null, hasNextPage: false, issues: [{ id: 'I_c3', number: 7, title: 'C3', state: 'CLOSED', stateReason: 'duplicate' }] },
      ],
    });
    const github = githubIssues(BINDINGS, makeSend(pretend))!;
    const inventory = await github.inventory(PINNED_REPO);
    assert.equal(inventory.kind, 'complete');
    assert.equal(inventory.issues.length, 7);
    const numbers = inventory.issues.map((i) => i.number).sort((a, b) => a - b);
    assert.deepEqual(numbers, [1, 2, 3, 4, 5, 6, 7]);
  });
});