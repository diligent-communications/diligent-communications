import { githubIssues } from '../../../connections/src/github.ts';
import { fictionalGitHubBindings, pretendGitHub, seedFictionalIssue } from '../../../host/test/helpers/github-entry.ts';
import { northbank } from '../fixtures/northbank.ts';

export async function openNorthbankGitHub(db: D1Database) {
  // The sample offers one fixed, read-only issue. Keep the request record in
  // the fictional provider database so the same sample can be checked after a Host closes.
  await db.prepare(`CREATE TABLE IF NOT EXISTS northbank_github_requests (
    id INTEGER PRIMARY KEY, operation TEXT NOT NULL, payload TEXT NOT NULL CHECK (json_valid(payload))
  ) STRICT`).run();
  seedFictionalIssue(northbank.issue.number, northbank.issue.title);
  return githubIssues({ ...fictionalGitHubBindings, GITHUB_ISSUE_CREATION_ENABLED: 'false' }, async (request) => {
    const payload = await request.clone().text();
    const { query } = JSON.parse(payload) as { query: string };
    const operation = /^(?:query|mutation) (\w+)/.exec(query)?.[1] ?? 'unknown';
    await db.prepare('INSERT INTO northbank_github_requests (operation, payload) VALUES (?, ?)').bind(operation, payload).run();
    if (!query.startsWith('query ')) return new Response(null, { status: 405 });
    return pretendGitHub(request);
  });
}
