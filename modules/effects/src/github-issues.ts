import type { Operation, Outcome, Work, Write } from '../../../contracts/operation.ts';
import { isId } from '../../../contracts/who.ts';
import type { GitHubIssues } from '../../connections/src/github.ts';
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

const results = {
  issue_status: 'The configured destination and any issue claims or receipts.',
  issue_created: 'The GitHub issue was created.',
  issue_unknown: 'Diligent cannot confirm whether GitHub created the issue. Check the private repository. This matter cannot send another issue.',
  issue_unconfigured: 'GitHub issue creation is not configured for this installation.',
  issue_destination_changed: 'The configured GitHub destination changed. Reopen the issue form and review it again.',
  issue_destination_unverified: 'Diligent could not verify the private GitHub destination. No issue was sent.',
  issue_refused: 'GitHub refused the issue. Check repository access and the issue fields before trying again.',
  unknown_matter: 'The Brief has no matter with that ID.',
} as const;

const matter = { kind: 'text', max: 64, meaning: 'The matter ID from the Brief.' } as const;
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
      issue_refused: results.issue_refused, unknown_matter: results.unknown_matter,
    },
    // An overlapping call can see a claim before its creator records the receipt.
    not_kept: ['issue_unknown', 'issue_unconfigured', 'issue_destination_changed', 'issue_destination_unverified', 'issue_refused'],
  },
];

type IssueRow = { matter: string; repository: string; number: number | null };

function says(result: keyof typeof results, fields: Record<string, unknown> = {}, on?: string): Outcome {
  return { answer: { result, description: results[result], ...fields }, ...(on === undefined ? {} : { on: `matter:${on}` }) };
}

function issueOf(row: IssueRow) {
  const { matter, repository, number } = row;
  return { matter, repository, number };
}

function resultOf(row: IssueRow): Outcome {
  return says(row.number === null ? 'issue_unknown' : 'issue_created', issueOf(row), row.matter);
}

type Matters = {
  matter(id: string): Promise<{ id: string } | undefined>;
  stillMatter(id: string): Write;
};

export function githubIssueWork(store: Store, matters: Matters, github: GitHubIssues | null): Readonly<Record<string, Work>> {
  async function find(id: string) {
    const [row] = await store.rows<IssueRow>('SELECT matter, repository, number FROM effects_github_issues WHERE matter = ?', id);
    return row;
  }

  return {
    async github_issue_status({ input }) {
      const rows = input.matter === undefined
        ? await store.rows<IssueRow>('SELECT matter, repository, number FROM effects_github_issues')
        : [await find(String(input.matter))].filter((row) => row !== undefined);
      return says('issue_status', { destination: github?.destination ?? null, issues: rows.map(issueOf) });
    },
    async github_issue_create({ input, now, run }) {
      const id = String(input.matter);
      const title = String(input.title);
      if (!isId(id) || input.confirm !== true || !title.trim() || /[\n\r\t]/.test(title)) {
        return { answer: { result: 'invalid_input', description: 'Choose one matter, enter a single-line title, and confirm creation.' } };
      }
      if (run === undefined) throw new Error('GitHub issue creation needs a door run.');
      const existing = await find(id);
      if (existing !== undefined) return resultOf(existing);
      if (github === null) return says('issue_unconfigured', {}, id);
      const { repository, id: repositoryId } = github.destination;
      if (input.repository !== repository || input.repository_id !== repositoryId) return says('issue_destination_changed', {}, id);
      if (await matters.matter(id) === undefined) return says('unknown_matter', {}, id);
      if (!await github.verify()) return says('issue_destination_unverified', {}, id);

      // The primary key is one effect per matter, across request IDs and
      // configurations. Commit the reservation before sending any issue text.
      const claimed = await store.land([
        matters.stillMatter(id),
        { sql: 'INSERT INTO effects_github_issues (matter, repository, repository_id, attempt, claimed_at) VALUES (?, ?, ?, ?, ?)',
          values: [id, repository, repositoryId, run, now.toISOString()] },
      ]);
      if (claimed === 'clash') {
        const won = await find(id);
        return won === undefined ? { answer: { result: 'unavailable', description: 'The issue status changed. Check it again.' }, on: `matter:${id}` } : resultOf(won);
      }

      const answer = await github.create(title, String(input.body));
      if (answer.kind === 'refused') {
        await store.land([{ sql: 'DELETE FROM effects_github_issues WHERE matter = ? AND attempt = ? AND number IS NULL', values: [id, run] }]);
        return says('issue_refused', {}, id);
      }
      if (answer.kind === 'unknown') return resultOf({ matter: id, repository, number: null });
      const [receipt] = await store.landOne<IssueRow>({
        sql: 'UPDATE effects_github_issues SET number = ?, created_at = ? WHERE matter = ? AND attempt = ? AND number IS NULL RETURNING matter, repository, number',
        values: [answer.number, new Date().toISOString(), id, run],
      });
      return resultOf(receipt ?? { matter: id, repository, number: null });
    },
  };
}
