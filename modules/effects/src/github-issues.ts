import { ANY_OPERATION_RESULTS } from '../../../contracts/operation.ts';
import type { Operation, Outcome, Work, Write } from '../../../contracts/operation.ts';
import { isId } from '../../../contracts/who.ts';
import type { GitHubIssue, GitHubIssues } from '../../connections/src/github.ts';
import { stillTrue } from '../../store/src/store.ts';
import type { Store } from '../../store/src/store.ts';

// An open claim has no issue number. The provider assigns that number, so
// a lost answer cannot be reconciled by looking up an ID known before the POST.
export const githubIssueStep = `CREATE TABLE effects_github_issues (
  matter TEXT PRIMARY KEY,
  repository TEXT NOT NULL,
  repository_id INTEGER NOT NULL CHECK (repository_id > 0),
  attempt TEXT NOT NULL,
  number INTEGER CHECK (number > 0),
  claimed_at TEXT NOT NULL,
  created_at TEXT,
  CHECK ((number IS NULL) = (created_at IS NULL))
) STRICT`;

export const githubRecoveryStep = [
  'ALTER TABLE effects_github_issues ADD COLUMN repository_node TEXT',
  'ALTER TABLE effects_github_issues ADD COLUMN issue_node TEXT',
  'ALTER TABLE effects_github_issues ADD COLUMN uncertain_at TEXT',
  'CREATE TABLE effects_github_requests (request_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL) STRICT',
];

const results = {
  issue_status: 'The configured destination and any issue claims or receipts.',
  issue_created: 'The GitHub issue was created.',
  issue_unknown: 'Diligent cannot confirm whether GitHub created the issue. Check the private repository for the issue to attach.',
  issue_unconfigured: 'GitHub issue creation is not configured for this installation.',
  issue_destination_changed: 'The configured GitHub destination changed. Reopen the issue form and review it again.',
  issue_destination_unverified: 'Diligent could not verify the private GitHub destination. No issue was sent.',
  issue_refused: 'GitHub refused the issue. Check repository access and the issue fields before trying again.',
  issue_creation_held: 'GitHub issue creation is disabled pending a decision on repository privacy at creation time.',
  issue_found: 'Diligent verified this issue in the original private repository.',
  issue_unverified: 'Diligent could not verify that issue in the original private repository.',
  issue_attached: 'The existing issue was attached to this matter.',
  issue_already_attached: 'This matter already has an issue receipt.',
  issue_no_claim: 'This matter has no issue claim to recover or open.',
  issue_in_progress: 'Creation may still be in progress. Reopen the GitHub action to check its outcome.',
  unknown_matter: 'The Brief has no matter with that ID.',
} as const;

const matter = { kind: 'text', max: 64, meaning: 'The matter ID from the Brief.' } as const;
const number = { kind: 'count', min: 1, max: 2_147_483_647, meaning: 'The GitHub issue number in the pinned repository.' } as const;
export const githubIssueOperations: readonly Operation[] = [
  {
    name: 'github_issue_status', part: 'effects', level: 'you', changes: false, request_id: false,
    meaning: 'Read the configured private destination and issue status for one matter or the Brief.',
    input: { matter: { ...matter, required: false } },
    results: { issue_status: results.issue_status },
  },
  {
    name: 'github_issue_create', part: 'effects', level: 'you', changes: true, request_id: true,
    meaning: 'After explicit owner confirmation, create one issue for the matter in the fixed private repository.',
    input: {
      matter: { ...matter, required: true },
      repository: { kind: 'text', required: true, max: 140, meaning: 'The destination shown to the owner.' },
      repository_id: { kind: 'count', required: true, min: 1, max: Number.MAX_SAFE_INTEGER, meaning: 'The ID of the destination shown to the owner.' },
      title: { kind: 'text', required: true, max: 200, lines: 'many', keep_space: true, meaning: 'The owner-approved single-line issue title.' },
      body: { kind: 'text', required: true, min: 0, max: 10_000, lines: 'many', keep_space: true, meaning: 'The owner-approved issue body.' },
      confirm: { kind: 'yes_no', required: true, meaning: 'Explicit approval to send this title and body to the displayed destination.' },
    },
    results: {
      issue_created: results.issue_created, issue_unknown: results.issue_unknown, issue_unconfigured: results.issue_unconfigured,
      issue_destination_changed: results.issue_destination_changed, issue_destination_unverified: results.issue_destination_unverified,
      issue_refused: results.issue_refused, issue_creation_held: results.issue_creation_held, unknown_matter: results.unknown_matter,
      request_id_reused: ANY_OPERATION_RESULTS.request_id_reused,
    },
    // An overlapping call can see a claim before its creator records the receipt.
    not_kept: ['issue_unknown', 'issue_unconfigured', 'issue_destination_changed', 'issue_destination_unverified', 'issue_refused', 'issue_creation_held', 'request_id_reused'],
  },
  {
    name: 'github_issue_lookup', part: 'effects', level: 'you', changes: false, request_id: false,
    meaning: 'Resolve a saved receipt or verify an existing issue for recovery.',
    input: { matter: { ...matter, required: true }, number: { ...number, required: false } },
    results: {
      issue_found: results.issue_found, issue_unverified: results.issue_unverified,
      issue_no_claim: results.issue_no_claim, issue_in_progress: results.issue_in_progress,
    },
  },
  {
    name: 'github_issue_attach', part: 'effects', level: 'you', changes: true, request_id: true,
    meaning: 'After explicit confirmation, attach a verified existing issue to an unresolved claim.',
    input: {
      matter: { ...matter, required: true }, number: { ...number, required: true },
      issue_id: { kind: 'text', max: 200, required: true, meaning: 'The stable ID from the issue shown for review.' },
      confirm: { kind: 'yes_no', required: true, meaning: 'Explicit approval to attach the reviewed issue.' },
    },
    results: {
      issue_attached: results.issue_attached, issue_unverified: results.issue_unverified, issue_no_claim: results.issue_no_claim,
      issue_in_progress: results.issue_in_progress, issue_already_attached: results.issue_already_attached,
    },
    not_kept: ['issue_unverified', 'issue_in_progress'],
  },
];

type IssueRow = {
  matter: string; repository: string; repository_id: number; repository_node: string | null; attempt: string;
  number: number | null; issue_node: string | null; claimed_at: string; uncertain_at: string | null;
};

function canRecover(row: IssueRow, now: Date): boolean {
  // A live request has at most two 15-second provider calls after reserving.
  // After a stopped Worker there may be no outcome to mark before recovery.
  return row.number === null && (row.repository_node === null || row.uncertain_at !== null ||
    now.getTime() - Date.parse(row.claimed_at) >= 60_000);
}

function says(result: keyof typeof results, fields: Record<string, unknown> = {}, on?: string): Outcome {
  return { answer: { result, description: results[result], ...fields }, ...(on === undefined ? {} : { on: `matter:${on}` }) };
}

function issueOf(row: IssueRow, now: Date) {
  const { matter, repository, repository_id, number } = row;
  return { matter, repository, repository_id, number, ...(number === null ? { recoverable: canRecover(row, now) } : {}) };
}

function resultOf(row: IssueRow, now: Date): Outcome {
  return says(row.number === null ? 'issue_unknown' : 'issue_created', issueOf(row, now), row.matter);
}

type Matters = {
  matter(id: string): Promise<{ id: string } | undefined>;
  stillMatter(id: string): Write;
};

export function githubIssueWork(store: Store, matters: Matters, github: GitHubIssues | null): Readonly<Record<string, Work>> {
  async function find(id: string) {
    const [row] = await store.rows<IssueRow>('SELECT * FROM effects_github_issues WHERE matter = ?', id);
    return row;
  }

  async function verified(row: IssueRow, number: number): Promise<GitHubIssue | null> {
    if (github === null || github.destination.id !== row.repository_id || number > 2_147_483_647) return null;
    // Older claims have only the numeric ID. Bootstrap through a configured
    // name only when the provider proves that it still belongs to that ID.
    const pinned = row.repository_node === null ? await github.repository() :
      { id: row.repository_id, node: row.repository_node, repository: row.repository };
    if (pinned === null || pinned.id !== row.repository_id) return null;
    const found = await github.issue(pinned, number);
    return found !== null && (row.issue_node === null || row.issue_node === found.id) ? found : null;
  }

  function recoveredFields(found: GitHubIssue) {
    return { issue_id: found.id, number: found.number, repository: found.repository.repository, title: found.title, url: found.url };
  }

  function receiptWrite(row: IssueRow, issue: GitHubIssue, at: string): Write {
    return {
      sql: 'UPDATE effects_github_issues SET number = ?, repository_node = ?, issue_node = ?, created_at = ? WHERE matter = ? AND attempt = ? AND number IS NULL',
      values: [issue.number, issue.repository.node, issue.id, at, row.matter, row.attempt],
    };
  }

  const reused = { answer: { result: 'request_id_reused', description: ANY_OPERATION_RESULTS.request_id_reused } };
  async function reusedRequest(requestId: string, fingerprint: string) {
    const [found] = await store.rows<{ fingerprint: string }>('SELECT fingerprint FROM effects_github_requests WHERE request_id = ?', requestId);
    return found !== undefined && found.fingerprint !== fingerprint;
  }

  return {
    async github_issue_status({ input, now }) {
      const rows = input.matter === undefined
        ? await store.rows<IssueRow>('SELECT * FROM effects_github_issues')
        : [await find(String(input.matter))].filter((row) => row !== undefined);
      return says('issue_status', { destination: github?.destination ?? null, can_create: github?.canCreate ?? false, issues: rows.map((row) => issueOf(row, now)) });
    },
    async github_issue_lookup({ input, now }) {
      const row = await find(String(input.matter));
      if (row === undefined) return says('issue_no_claim');
      if (row.number === null && !canRecover(row, now)) return says('issue_in_progress');
      const wanted = row.number ?? input.number;
      if (typeof wanted !== 'number' || (input.number !== undefined && input.number !== wanted)) return says('issue_unverified');
      const found = await verified(row, wanted);
      return found === null ? says('issue_unverified') : says('issue_found', recoveredFields(found));
    },
    async github_issue_attach({ input, now }) {
      const id = String(input.matter);
      if (input.confirm !== true) return { answer: { result: 'invalid_input', description: 'Confirm the existing issue before attaching it.' } };
      const row = await find(id);
      if (row === undefined) return says('issue_no_claim', {}, id);
      if (row.number !== null) return says('issue_already_attached', issueOf(row, now), id);
      if (!canRecover(row, now)) return says('issue_in_progress', {}, id);
      const found = await verified(row, Number(input.number));
      if (found === null || input.issue_id !== found.id) return says('issue_unverified', {}, id);
      return {
        ...says('issue_attached', { number: found.number }, id),
        writes: [
          stillTrue('SELECT 1 FROM effects_github_issues WHERE matter = ? AND attempt = ? AND number IS NULL', [id, row.attempt]),
          receiptWrite(row, found, new Date().toISOString()),
        ],
      };
    },
    async github_issue_create({ input, now, run }) {
      const id = String(input.matter);
      const title = String(input.title);
      if (!isId(id) || input.confirm !== true || !title.trim() || /[\n\r\t]/.test(title)) {
        return { answer: { result: 'invalid_input', description: 'Choose one matter, enter a single-line title, and confirm creation.' } };
      }
      if (run === undefined) throw new Error('GitHub issue creation needs a door run.');
      const requestId = String(input.request_id);
      const body = String(input.body);
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify([id, input.repository, input.repository_id, title, body])));
      const fingerprint = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
      if (await reusedRequest(requestId, fingerprint)) return reused;
      const existing = await find(id);
      if (existing !== undefined) return resultOf(existing, now);
      if (github === null) return says('issue_unconfigured', {}, id);
      if (!github.canCreate) return says('issue_creation_held', {}, id);
      const { repository, id: repositoryId } = github.destination;
      if (input.repository !== repository || input.repository_id !== repositoryId) return says('issue_destination_changed', {}, id);
      if (await matters.matter(id) === undefined) return says('unknown_matter', {}, id);
      const pinned = await github.repository();
      if (pinned === null) return says('issue_destination_unverified', {}, id);

      // The primary key is one effect per matter, across request IDs and
      // configurations. Commit the reservation before sending any issue text.
      const claimed = await store.land([
        matters.stillMatter(id),
        { sql: 'INSERT INTO effects_github_requests (request_id, fingerprint) VALUES (?, ?) ON CONFLICT(request_id) DO NOTHING', values: [requestId, fingerprint] },
        stillTrue('SELECT 1 FROM effects_github_requests WHERE request_id = ? AND fingerprint = ?', [requestId, fingerprint]),
        { sql: 'INSERT INTO effects_github_issues (matter, repository, repository_id, repository_node, attempt, claimed_at) VALUES (?, ?, ?, ?, ?, ?)',
          values: [id, repository, repositoryId, pinned.node, run, now.toISOString()] },
      ]);
      if (claimed === 'clash') {
        if (await reusedRequest(requestId, fingerprint)) return reused;
        const won = await find(id);
        return won === undefined ? { answer: { result: 'unavailable', description: 'The issue status changed. Check it again.' }, on: `matter:${id}` } : resultOf(won, now);
      }

      const answer = await github.create(pinned, title, body);
      if (answer.kind === 'refused' || answer.kind === 'unverified' || answer.kind === 'held') {
        await store.land([{ sql: 'DELETE FROM effects_github_issues WHERE matter = ? AND attempt = ? AND number IS NULL', values: [id, run] }]);
        return says(answer.kind === 'unverified' ? 'issue_destination_unverified' : answer.kind === 'held' ? 'issue_creation_held' : 'issue_refused', {}, id);
      }
      const row = (await find(id))!;
      const at = new Date().toISOString();
      const write = answer.kind === 'created' ? receiptWrite(row, answer.issue, at) : {
        sql: 'UPDATE effects_github_issues SET uncertain_at = ? WHERE matter = ? AND attempt = ? AND number IS NULL',
        values: [at, id, run],
      };
      await store.land([write]);
      return resultOf((await find(id))!, now);
    },
  };
}
