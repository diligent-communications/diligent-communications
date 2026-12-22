import { isDate } from '../../../contracts/matter.ts';
import type { MatterKind } from '../../../contracts/matter.ts';
import { ANY_OPERATION_RESULTS } from '../../../contracts/operation.ts';
import type { Answer, Call, Operation, Outcome, Work, Write } from '../../../contracts/operation.ts';
import { isId, whoOf } from '../../../contracts/who.ts';
import { assembleComments, compareIssue, confirmComments, confirmIssue, isGitHubRepository, issueCommentRequest, issueWrite, readIssue } from '../../../contracts/github-issue-sync.ts';
import type { GitHubIssueComment, GitHubIssueSnapshot, GitHubIssueStateValue, GitHubRepositoryIdentity, GitHubStateReason } from '../../../contracts/github-issue-sync.ts';
import type { GitHubIssue, GitHubIssueIdentity, GitHubIssueMembers, GitHubIssues, GitHubRepository } from '../../connections/src/github.ts';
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

// The last value both sides agreed on, the last value shown, the owner's
// waiting choice, and the outcome of the last sync. A comment is kept by its
// GitHub node, never by its words. One outbound comment attempt is kept until
// it is reconciled, so a lost answer is never sent twice.
const oneOf = (column: string, values: readonly string[]) => `${column} TEXT CHECK (${column} IS NULL OR ${column} IN (${values.map((value) => `'${value}'`).join(', ')}))`;
const moment = (column: string) => `${column} TEXT CHECK (${column} IS NULL OR length(${column}) = 24)`;

export const githubSyncStep = [
  `ALTER TABLE effects_github_issues ADD COLUMN ${oneOf('agreed_state', ['open', 'closed'])}`,
  `ALTER TABLE effects_github_issues ADD COLUMN ${oneOf('agreed_reason', ['completed', 'not_planned', 'duplicate', 'reopened'])}`,
  `ALTER TABLE effects_github_issues ADD COLUMN ${oneOf('seen_state', ['open', 'closed'])}`,
  `ALTER TABLE effects_github_issues ADD COLUMN ${oneOf('seen_reason', ['completed', 'not_planned', 'duplicate', 'reopened'])}`,
  `ALTER TABLE effects_github_issues ADD COLUMN ${moment('seen_at')}`,
  `ALTER TABLE effects_github_issues ADD COLUMN ${oneOf('pending_state', ['open', 'closed'])}`,
  `ALTER TABLE effects_github_issues ADD COLUMN ${oneOf('pending_reason', ['completed', 'not_planned', 'duplicate', 'reopened'])}`,
  `ALTER TABLE effects_github_issues ADD COLUMN ${oneOf('sync_state', ['agreed', 'conflict', 'stale', 'unknown'])}`,
  `ALTER TABLE effects_github_issues ADD COLUMN ${moment('synced_at')}`,
  `CREATE TABLE effects_github_comments (
    matter TEXT NOT NULL,
    comment_id TEXT NOT NULL,
    body TEXT NOT NULL CHECK (length(body) <= 65536),
    direction TEXT NOT NULL CHECK (direction IN ('in', 'out')),
    at TEXT NOT NULL CHECK (length(at) = 24),
    PRIMARY KEY (matter, comment_id)
  ) STRICT`,
  `CREATE TABLE effects_github_comment_attempts (
    matter TEXT PRIMARY KEY,
    body TEXT NOT NULL CHECK (length(body) BETWEEN 1 AND 10000),
    request_id TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('sending', 'uncertain')),
    at TEXT NOT NULL CHECK (length(at) = 24),
    known TEXT NOT NULL CHECK (length(known) BETWEEN 2 AND 100000)
  ) STRICT`,
];

// Rows from an older store keep a null marker. Their text alone cannot
// identify a provider record whose receipt was lost.
export const githubCommentRecoveryStep = [
  'ALTER TABLE effects_github_comment_attempts ADD COLUMN recovery_marker TEXT',
  'ALTER TABLE effects_github_comments ADD COLUMN recovery_marker TEXT',
];
export const githubExistingLinkStep = 'ALTER TABLE effects_github_issues ADD COLUMN linked_existing INTEGER NOT NULL DEFAULT 0 CHECK (linked_existing IN (0, 1))';

// Private agent-prepared issue proposals bound to one Brief matter, fixed
// destination identity and version. Claim and receipt authority remains in
// `effects_github_issues`; `claim_attempt` ties a proposal to its own claim.
export const githubIssueProposalStep = [
  `CREATE TABLE effects_github_issue_proposals (
    id TEXT PRIMARY KEY CHECK (length(id) = 32 AND id NOT GLOB '*[^0-9a-f]*'),
    matter TEXT NOT NULL CHECK (length(matter) BETWEEN 1 AND 64 AND matter NOT GLOB '*[^a-z0-9]*'),
    who TEXT NOT NULL,
    repository TEXT NOT NULL CHECK (length(repository) BETWEEN 1 AND 140),
    repository_id INTEGER NOT NULL CHECK (repository_id > 0),
    title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
    body TEXT NOT NULL CHECK (length(body) <= 10000),
    version INTEGER NOT NULL CHECK (version >= 1),
    state TEXT NOT NULL CHECK (state IN ('pending', 'claimed', 'created')),
    claim_attempt TEXT CHECK ((state = 'pending') = (claim_attempt IS NULL)),
    made_at TEXT NOT NULL CHECK (length(made_at) = 24),
    changed_at TEXT NOT NULL CHECK (length(changed_at) = 24)
  ) STRICT`,
  "CREATE UNIQUE INDEX effects_github_issue_proposals_one_waiting ON effects_github_issue_proposals (matter) WHERE state IN ('pending', 'claimed')",
  'CREATE INDEX effects_github_issue_proposals_who ON effects_github_issue_proposals (who, made_at, id)',
] as const;

// Records the exact proposal version definitively refused by GitHub so Web,
// CLI and MCP refuse repeat approval of that unchanged version across reopens,
// sessions and restarts until a changed version is saved.
export const githubIssueProposalRefusalStep =
  'ALTER TABLE effects_github_issue_proposals ADD COLUMN refused_version INTEGER CHECK (refused_version IS NULL OR refused_version >= 1)';

const PROPOSAL_ID = /^[0-9a-f]{32}$/;
const KEPT_REPLAY = Symbol.for('diligent.operations.keptReplay');

export const DIRECT_ISSUE_ACTIONS = ['follow_up', 'reply', 'pay', 'schedule', 'review', 'confirm'] as const;
export type DirectIssueAction = (typeof DIRECT_ISSUE_ACTIONS)[number];
export const DIRECT_ISSUE_URGENCIES = ['today', 'this_week', 'soon'] as const;
export type DirectIssueUrgency = (typeof DIRECT_ISSUE_URGENCIES)[number];

const DIRECT_ACTION_LABELS: Record<DirectIssueAction, string> = {
  follow_up: 'Follow up',
  reply: 'Send reply',
  pay: 'Handle payment',
  schedule: 'Schedule',
  review: 'Review',
  confirm: 'Confirm details',
};
const DIRECT_URGENCY_LABELS: Record<DirectIssueUrgency, string> = {
  today: 'Today',
  this_week: 'This week',
  soon: 'Soon',
};
const MATTER_KIND_LABELS: Record<MatterKind, string> = {
  money: 'Money',
  do: 'Do',
  reply: 'Reply',
};

const results = {
  issue_status: 'The configured destination and any issue claims or receipts.',
  issue_inventory: 'The verified private issue list with link status.',
  issue_inventory_incomplete: 'Diligent could not verify the full issue list. Check again before relying on Unlinked.',
  issue_inventory_unavailable: 'Diligent could not read the private issue list. Check the connection and try again.',
  issue_created: 'The GitHub issue was created.',
  issue_unknown: 'Diligent cannot confirm whether GitHub created the issue. Check the private repository for the issue to attach.',
  issue_unconfigured: 'GitHub issue creation is not configured for this installation.',
  issue_destination_changed: 'The configured GitHub destination changed. Reopen the issue form and review it again.',
  issue_destination_unverified: 'Diligent could not verify the private GitHub destination. No issue was sent.',
  issue_refused: 'GitHub refused the issue. Check repository access and the issue fields before trying again.',
  issue_creation_held: 'GitHub issue creation is disabled for this installation.',
  issue_found: 'Diligent verified this issue in the original private repository.',
  issue_unverified: 'Diligent could not verify that issue in the original private repository.',
  issue_attached: 'The existing issue was attached to this matter.',
  issue_already_attached: 'This matter already has an issue receipt.',
  issue_no_claim: 'This matter has no issue claim to recover or open.',
  issue_in_progress: 'Creation may still be in progress. Reopen the GitHub action to check its outcome.',
  unknown_matter: 'The Brief has no matter with that ID.',
  issue_read: 'The linked GitHub issue and its shared comments, saved as last read.',
  issue_link_status: 'The saved issue link and its last verified state. GitHub was not contacted.',
  issue_stale: 'GitHub could not be read now. The saved issue state and comments are unchanged and may be stale.',
  issue_conflict: 'The local change and the GitHub change disagree. Both are kept, and nothing was written to GitHub.',
  issue_updated: 'The GitHub issue was changed.',
  issue_unchanged: 'GitHub already has this state. Nothing was written.',
  issue_details_unchanged: 'GitHub already has the current issue details.',
  issue_details_unknown: 'GitHub did not confirm the edit. Refresh the issue or retry the same approved changes.',
  issue_member_choices: 'Verified GitHub choices for the linked issue.',
  issue_member_unavailable: 'GitHub could not verify this choice or its current list. Refresh the issue and try again.',
  issue_member_unchanged: 'GitHub already has this assignment or label change.',
  issue_member_unknown: 'GitHub did not confirm the change. Check the issue or retry the same change.',
  issue_sync_held: 'GitHub issue changes are disabled for this installation.',
  comment_added: 'The comment was added to the GitHub issue.',
  comment_refused: 'GitHub refused the comment. Nothing was added.',
  comment_unknown: 'Diligent cannot confirm whether GitHub added the comment. Read the issue before trying again.',
  comment_ambiguous: 'More than one GitHub comment matches this post’s recovery ID. Open GitHub to inspect the comments.',
  proposed: 'A GitHub issue proposal is waiting for the owner. Nothing was sent to GitHub.',
  already_proposed: 'This matter already has a GitHub issue proposal waiting.',
  listed: 'The GitHub issue proposals visible to the caller, oldest first.',
  proposal: 'A GitHub issue proposal and its current state.',
  unknown_proposal: 'No GitHub issue proposal has that ID.',
  edited: 'The issue proposal was updated to a new version. Nothing was sent to GitHub.',
  dismissed: 'The issue proposal was dismissed. Nothing was sent to GitHub.',
  not_pending: 'This issue proposal is no longer waiting and cannot be changed or dismissed.',
} as const;

const matter = { kind: 'text', max: 64, meaning: 'The matter ID from the Brief.' } as const;
const proposalId = { kind: 'text', required: true, max: 32, meaning: 'The GitHub issue proposal ID.' } as const;
const proposalVersion = { kind: 'count', required: true, min: 1, max: 1_000_000, meaning: 'The exact proposal version reviewed.' } as const;
const proposalTitle = { kind: 'text', max: 200, lines: 'many', keep_space: true, meaning: 'The single-line issue title.' } as const;
const proposalBody = { kind: 'text', min: 0, max: 10_000, lines: 'many', keep_space: true, meaning: 'The short shared issue description. Leave private notes and original messages in Diligent.' } as const;
const number = { kind: 'count', min: 1, max: 2_147_483_647, meaning: 'The GitHub issue number in the pinned repository.' } as const;
const linkRepository = { kind: 'count', required: false, min: 1, max: Number.MAX_SAFE_INTEGER,
  meaning: 'The configured private repository ID shown when linking an existing issue to a matter with no issue yet.' } as const;
const wantedState = { kind: 'choice', required: true, choices: ['open', 'closed'], meaning: 'The GitHub issue state to set.' } as const;
const wantedReason = { kind: 'choice', required: false, choices: ['completed', 'not_planned', 'duplicate', 'reopened'], meaning: 'The reason for a closed state, or reopened for an open one.' } as const;
const confirmWrite = { kind: 'yes_no', required: true, meaning: 'Explicit approval to change the GitHub issue.' } as const;
const commentBody = { kind: 'text', required: true, min: 1, max: 10_000, lines: 'many', keep_space: true, meaning: 'The comment to add to the GitHub issue.' } as const;
const editTitle = { kind: 'text', required: false, max: 256, meaning: 'The replacement issue title.' } as const;
const editDescription = { kind: 'text', required: false, min: 0, max: 65_536, lines: 'many', keep_space: true, meaning: 'The replacement issue description.' } as const;
const memberTarget = {
  matter: { ...matter, required: true },
  issue_id: { kind: 'text', required: true, max: 256, meaning: 'The verified GitHub issue node.' },
  collection: { kind: 'choice', required: true, choices: ['assignees', 'labels'], meaning: 'Which issue field to change.' },
  action: { kind: 'choice', required: true, choices: ['add', 'remove'], meaning: 'Add or remove one choice.' },
} as const;
const commonResults = {
  issue_unconfigured: results.issue_unconfigured, issue_unverified: results.issue_unverified,
  issue_no_claim: results.issue_no_claim, issue_in_progress: results.issue_in_progress,
} as const;
export const githubIssueOperations: readonly Operation[] = [
  {
    name: 'github_issue_link_status', part: 'effects', level: 'act', changes: false, request_id: false,
    meaning: 'Read the saved GitHub issue link and last verified state for one Brief matter.',
    input: { matter: { ...matter, required: true } },
    results: { ...commonResults, issue_link_status: results.issue_link_status, unknown_matter: results.unknown_matter },
  },
  {
    name: 'github_issue_status', part: 'effects', level: 'you', changes: false, request_id: false,
    meaning: 'Read the configured private destination and issue status for one matter or the Brief.',
    input: { matter: { ...matter, required: false } },
    results: { issue_status: results.issue_status },
  },
  {
    name: 'github_issue_inventory', part: 'effects', level: 'you', changes: false, request_id: false,
    meaning: 'Read all verified issues and their link status from the configured private repository.',
    input: { repository_id: { ...linkRepository, required: true } },
    results: { issue_inventory: results.issue_inventory, issue_inventory_incomplete: results.issue_inventory_incomplete,
      issue_inventory_unavailable: results.issue_inventory_unavailable, issue_destination_changed: results.issue_destination_changed },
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
      issue_already_attached: results.issue_already_attached,
      request_id_reused: ANY_OPERATION_RESULTS.request_id_reused,
    },
    // An overlapping call can see a claim before its creator records the receipt.
    not_kept: ['issue_unknown', 'issue_unconfigured', 'issue_destination_changed', 'issue_destination_unverified', 'issue_refused', 'issue_creation_held', 'request_id_reused'],
  },
  {
    name: 'github_issue_lookup', part: 'effects', level: 'you', changes: false, request_id: false,
    meaning: 'Resolve a saved receipt or verify an existing issue for linking or recovery.',
    input: { matter: { ...matter, required: true }, number: { ...number, required: false }, repository_id: linkRepository },
    results: {
      issue_found: results.issue_found, issue_unverified: results.issue_unverified,
      issue_no_claim: results.issue_no_claim, issue_in_progress: results.issue_in_progress, unknown_matter: results.unknown_matter,
      issue_destination_changed: results.issue_destination_changed,
    },
  },
  {
    name: 'github_issue_attach', part: 'effects', level: 'you', changes: true, request_id: true,
    meaning: 'After explicit confirmation, attach a verified existing issue to a matter or an unresolved creation claim.',
    input: {
      matter: { ...matter, required: true }, number: { ...number, required: true },
      repository_id: linkRepository,
      issue_id: { kind: 'text', max: 200, required: true, meaning: 'The stable ID from the issue shown for review.' },
      confirm: { kind: 'yes_no', required: true, meaning: 'Explicit approval to attach the reviewed issue.' },
    },
    results: {
      issue_attached: results.issue_attached, issue_unverified: results.issue_unverified, issue_no_claim: results.issue_no_claim,
      issue_in_progress: results.issue_in_progress, issue_already_attached: results.issue_already_attached,
      unknown_matter: results.unknown_matter, issue_destination_changed: results.issue_destination_changed,
    },
    not_kept: ['issue_unverified', 'issue_in_progress', 'issue_destination_changed'],
  },
  {
    name: 'github_issue_read', part: 'effects', level: 'you', changes: false, bookkeeping: true, request_id: false,
    meaning: 'Read one linked GitHub issue and its shared comments, and save what was read.',
    input: { matter: { ...matter, required: true } },
    results: { issue_read: results.issue_read, issue_stale: results.issue_stale, ...commonResults },
  },
  {
    name: 'github_issue_update', part: 'effects', level: 'you', changes: true, request_id: true,
    meaning: 'After explicit owner confirmation, set one linked GitHub issue open or closed, keeping both sides of a conflict.',
    input: { matter: { ...matter, required: true }, state: wantedState, reason: wantedReason, confirm: confirmWrite },
    results: {
      issue_updated: results.issue_updated, issue_unchanged: results.issue_unchanged, issue_conflict: results.issue_conflict,
      issue_refused: results.issue_refused, issue_unknown: results.issue_unknown, issue_sync_held: results.issue_sync_held,
      issue_stale: results.issue_stale,
      ...commonResults, request_id_reused: ANY_OPERATION_RESULTS.request_id_reused,
    },
    not_kept: ['issue_conflict', 'issue_refused', 'issue_unknown', 'issue_sync_held', 'issue_stale', 'issue_unverified', 'issue_no_claim', 'issue_in_progress', 'issue_unconfigured', 'request_id_reused'],
  },
  {
    name: 'github_issue_edit_details', part: 'effects', level: 'you', changes: true, request_id: true,
    meaning: 'After explicit owner confirmation, edit the title or description of the linked issue using the values the owner saw.',
    input: {
      matter: { ...matter, required: true },
      issue_id: { kind: 'text', required: true, max: 256, meaning: 'The verified GitHub issue node shown to the owner.' },
      title: editTitle, original_title: { ...editTitle, lines: 'many', keep_space: true, meaning: 'The issue title the owner saw.' },
      description: editDescription, original_description: { ...editDescription, meaning: 'The issue description the owner saw.' },
      confirm: confirmWrite,
    },
    results: { issue_updated: results.issue_updated, issue_details_unchanged: results.issue_details_unchanged,
      issue_details_unknown: results.issue_details_unknown, issue_conflict: results.issue_conflict, issue_refused: results.issue_refused,
      issue_stale: results.issue_stale, issue_sync_held: results.issue_sync_held, ...commonResults },
    not_kept: ['issue_details_unknown', 'issue_conflict', 'issue_refused', 'issue_stale', 'issue_sync_held',
      'issue_unverified', 'issue_no_claim', 'issue_in_progress', 'issue_unconfigured'],
  },
  {
    name: 'github_issue_member_choices', part: 'effects', level: 'you', changes: false, request_id: false,
    meaning: 'Find assignees or labels that can be added to or removed from the verified linked issue.',
    input: { ...memberTarget, query: { kind: 'text', required: false, min: 0, max: 80, meaning: 'Filter choices by login or label name.' } },
    results: { issue_member_choices: results.issue_member_choices, issue_member_unavailable: results.issue_member_unavailable,
      issue_sync_held: results.issue_sync_held, ...commonResults },
  },
  {
    name: 'github_issue_change_member', part: 'effects', level: 'you', changes: true, request_id: true,
    meaning: 'Confirm one addition or removal on the verified linked issue, keeping unrelated assignees and labels.',
    input: { ...memberTarget, confirm: confirmWrite,
      node: { kind: 'text', required: true, max: 256, meaning: 'The selected choice node returned by GitHub.' },
      name: { kind: 'text', required: true, max: 50, lines: 'many', keep_space: true, meaning: 'The login or label name shown to the owner.' } },
    results: { issue_updated: results.issue_updated, issue_member_unavailable: results.issue_member_unavailable,
      issue_member_unchanged: results.issue_member_unchanged, issue_member_unknown: results.issue_member_unknown,
      issue_refused: results.issue_refused, issue_sync_held: results.issue_sync_held, ...commonResults },
    not_kept: ['issue_member_unknown', 'issue_member_unavailable', 'issue_refused', 'issue_sync_held',
      'issue_unverified', 'issue_no_claim', 'issue_in_progress', 'issue_unconfigured'],
  },
  {
    name: 'github_issue_comment', part: 'effects', level: 'you', changes: true, request_id: true,
    meaning: 'After explicit owner confirmation, add one comment to a linked GitHub issue. Private notes are never sent.',
    input: { matter: { ...matter, required: true }, body: commentBody, confirm: confirmWrite,
      recover_only: { kind: 'yes_no', required: false, meaning: 'Check a previously submitted comment without posting a new one.' } },
    results: {
      comment_added: results.comment_added, comment_refused: results.comment_refused, comment_unknown: results.comment_unknown,
      comment_ambiguous: results.comment_ambiguous, issue_sync_held: results.issue_sync_held, issue_stale: results.issue_stale,
      ...commonResults, request_id_reused: ANY_OPERATION_RESULTS.request_id_reused,
    },
    not_kept: ['comment_refused', 'comment_unknown', 'comment_ambiguous', 'issue_sync_held', 'issue_stale', 'issue_unverified', 'issue_no_claim', 'issue_in_progress', 'issue_unconfigured', 'request_id_reused'],
  },
  {
    name: 'github_issue_propose', part: 'effects', level: 'act', changes: true, request_id: true,
    meaning: 'Prepare a GitHub issue proposal for one Brief matter using the configured private destination. Nothing is sent to GitHub.',
    input: {
      matter: { ...matter, required: true },
      title: { ...proposalTitle, required: true },
      body: { ...proposalBody, required: true },
    },
    results: {
      proposed: results.proposed, already_proposed: results.already_proposed, unknown_matter: results.unknown_matter,
      issue_unconfigured: results.issue_unconfigured, issue_already_attached: results.issue_already_attached,
      issue_in_progress: results.issue_in_progress,
    },
    not_kept: ['issue_unconfigured', 'issue_in_progress'],
  },
  {
    name: 'github_issue_proposal_list', part: 'effects', level: 'act', changes: false, request_id: false,
    meaning: 'List GitHub issue proposals, optionally for one matter. Agents see only their own proposals.',
    input: { matter: { ...matter, required: false } },
    results: { listed: results.listed },
  },
  {
    name: 'github_issue_proposal_get', part: 'effects', level: 'act', changes: false, request_id: false,
    meaning: 'Read one GitHub issue proposal, its version, destination and status. Agents can read only their own proposals.',
    input: { proposal: proposalId },
    results: { proposal: results.proposal, unknown_proposal: results.unknown_proposal },
  },
  {
    name: 'github_issue_proposal_edit', part: 'effects', level: 'act', changes: true, request_id: true,
    meaning: 'Edit a pending GitHub issue proposal at the exact version seen. Nothing is sent to GitHub.',
    input: {
      proposal: proposalId,
      version: proposalVersion,
      title: { ...proposalTitle, required: false },
      body: { ...proposalBody, required: false },
    },
    results: { edited: results.edited, unknown_proposal: results.unknown_proposal, not_pending: results.not_pending },
  },
  {
    name: 'github_issue_proposal_dismiss', part: 'effects', level: 'you', changes: true, request_id: true,
    meaning: 'Dismiss a pending GitHub issue proposal without contacting GitHub.',
    input: { proposal: proposalId },
    results: { dismissed: results.dismissed, unknown_proposal: results.unknown_proposal, not_pending: results.not_pending },
  },
  {
    name: 'github_issue_proposal_approve', part: 'effects', level: 'you', changes: true, request_id: true,
    meaning: 'After explicit owner confirmation of the exact proposal version and destination, create one GitHub issue for the matter.',
    input: {
      proposal: proposalId,
      version: proposalVersion,
      repository: { kind: 'text', required: true, max: 140, meaning: 'The destination shown to the owner.' },
      repository_id: { kind: 'count', required: true, min: 1, max: Number.MAX_SAFE_INTEGER, meaning: 'The ID of the destination shown to the owner.' },
      confirm: { kind: 'yes_no', required: true, meaning: 'Explicit approval to create this GitHub issue at the displayed destination.' },
    },
    results: {
      issue_created: results.issue_created, issue_unknown: results.issue_unknown, issue_unconfigured: results.issue_unconfigured,
      issue_destination_changed: results.issue_destination_changed, issue_destination_unverified: results.issue_destination_unverified,
      issue_refused: results.issue_refused, issue_creation_held: results.issue_creation_held, unknown_matter: results.unknown_matter,
      issue_already_attached: results.issue_already_attached, unknown_proposal: results.unknown_proposal,
      request_id_reused: ANY_OPERATION_RESULTS.request_id_reused,
    },
    not_kept: ['issue_unknown', 'issue_unconfigured', 'issue_destination_changed', 'issue_destination_unverified', 'issue_refused', 'issue_creation_held', 'request_id_reused'],
  },
  {
    name: 'github_issue_submit', part: 'effects', level: 'act', changes: true, request_id: true,
    meaning: 'After explicit confirmation from an authorized named Act agent, create one server-formatted issue for one Brief matter in the configured private destination using a constrained action.',
    input: {
      matter: { ...matter, required: true },
      action: { kind: 'choice', required: true, choices: DIRECT_ISSUE_ACTIONS, meaning: 'The constrained actionable task type for this Brief matter.' },
      urgency: { kind: 'choice', required: false, choices: DIRECT_ISSUE_URGENCIES, meaning: 'Optional constrained timing cue for the task.' },
      confirm: { kind: 'yes_no', required: true, meaning: 'Explicit confirmation to create one issue for this matter in the configured private destination.' },
    },
    results: {
      issue_created: results.issue_created, issue_unknown: results.issue_unknown,
      issue_destination_unverified: results.issue_destination_unverified, issue_refused: results.issue_refused,
      issue_creation_held: results.issue_creation_held, unknown_matter: results.unknown_matter,
      issue_already_attached: results.issue_already_attached,
      request_id_reused: ANY_OPERATION_RESULTS.request_id_reused,
    },
    not_kept: ['issue_unknown', 'issue_destination_unverified', 'issue_creation_held', 'request_id_reused'],
  },
];

type ProposalRow = {
  id: string; matter: string; who: string; repository: string; repository_id: number;
  title: string; body: string; version: number; refused_version: number | null; state: 'pending' | 'claimed' | 'created';
  claim_attempt: string | null; made_at: string; changed_at: string;
};

type IssueRow = {
  matter: string; repository: string; repository_id: number; repository_node: string | null; attempt: string;
  linked_existing: number;
  number: number | null; issue_node: string | null; claimed_at: string; uncertain_at: string | null; created_at: string | null;
  agreed_state: string | null; agreed_reason: string | null;
  seen_state: string | null; seen_reason: string | null; seen_at: string | null;
  pending_state: string | null; pending_reason: string | null;
  sync_state: string | null; synced_at: string | null;
};

type SyncValues = {
  agreed_state: string | null; agreed_reason: string | null;
  seen_state: string | null; seen_reason: string | null; seen_at: string | null;
  pending_state: string | null; pending_reason: string | null;
  sync_state: string | null; synced_at: string | null;
};

type AttemptRow = { matter: string; body: string; request_id: string; state: 'sending' | 'uncertain'; at: string; recovery_marker: string | null };

// Put the marker before the words, outside any Markdown the owner typed.
// GitHub renders the owner’s comment and retains this ID in its raw body.
const commentPrefix = (marker: string) => `<!-- diligent-comment:${marker} -->\n\n`;
const markedComment = (body: string, marker: string) => commentPrefix(marker) + body;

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

function issueUrl(row: Pick<IssueRow, 'repository' | 'number'>): string {
  return `https://github.com/${row.repository}/issues/${row.number}`;
}

function validTitle(title: string): boolean {
  return title.trim() !== '' && !/[\n\r\t]/.test(title);
}

function proposalDenied(): Outcome {
  return { answer: { result: 'not_allowed', description: 'This GitHub issue proposal is not available to the caller.' } };
}

function proposalChangedSince(row: Pick<ProposalRow, 'id' | 'matter' | 'version'>): Outcome {
  return {
    answer: { result: 'changed_since', description: ANY_OPERATION_RESULTS.changed_since, proposal: row.id, version: row.version },
    on: `matter:${row.matter}`,
  };
}

function proposalIssueResult(proposal: Pick<ProposalRow, 'id' | 'version'>, row: IssueRow, now: Date): Outcome {
  if (row.number === null) {
    return says('issue_unknown', { proposal: proposal.id, version: proposal.version, ...issueOf(row, now) }, row.matter);
  }
  return says('issue_created', {
    proposal: proposal.id, version: proposal.version, ...issueOf(row, now),
    issue_id: row.issue_node, url: issueUrl(row),
  }, row.matter);
}

function proposalConflictResult(proposal: Pick<ProposalRow, 'id' | 'version'>, row: IssueRow, now: Date): Outcome {
  if (row.number === null) {
    return says('issue_unknown', { proposal: proposal.id, version: proposal.version, ...issueOf(row, now) }, row.matter);
  }
  return says('issue_already_attached', {
    proposal: proposal.id, version: proposal.version, ...issueOf(row, now),
    url: issueUrl(row),
  }, row.matter);
}

function resultOf(row: IssueRow, now: Date): Outcome {
  const result = row.number === null ? 'issue_unknown' : row.linked_existing === 1 ? 'issue_already_attached' : 'issue_created';
  return says(result, issueOf(row, now), row.matter);
}

function reasonOf(value: string | null): GitHubStateReason | null {
  return value === 'completed' || value === 'not_planned' || value === 'duplicate' || value === 'reopened' ? value : null;
}

function stateValue(state: string | null, reason: string | null): GitHubIssueStateValue | null {
  if (state === 'open' || state === 'closed') return { state, close_reason: reasonOf(reason) };
  return null;
}

// The owner's one requested state, or null when the reason does not fit it.
function requestedState(state: unknown, reason: unknown): GitHubIssueStateValue | null {
  if (state === 'open' && (reason === undefined || reason === null || reason === 'reopened')) {
    return { state: 'open', close_reason: reason === 'reopened' ? 'reopened' : null };
  }
  if (state === 'closed' && (reason === undefined || reason === null || reason === 'completed' || reason === 'not_planned' || reason === 'duplicate')) {
    return { state: 'closed', close_reason: reason === undefined || reason === null ? null : reason };
  }
  return null;
}

// Whether the observed state already does what the owner asked for.
function satisfied(intent: GitHubIssueStateValue, observed: GitHubIssueStateValue): boolean {
  if (intent.state === 'open') return observed.state === 'open';
  if (intent.close_reason === null) return observed.state === 'closed';
  return observed.state === 'closed' && observed.close_reason === intent.close_reason;
}

function syncValues(row: IssueRow): SyncValues {
  return {
    agreed_state: row.agreed_state, agreed_reason: row.agreed_reason,
    seen_state: row.seen_state, seen_reason: row.seen_reason, seen_at: row.seen_at,
    pending_state: row.pending_state, pending_reason: row.pending_reason,
    sync_state: row.sync_state, synced_at: row.synced_at,
  };
}

function pendingOf(values: SyncValues): GitHubIssueStateValue | null {
  return stateValue(values.pending_state, values.pending_reason);
}

function agreedOf(values: SyncValues): GitHubIssueStateValue | null {
  return stateValue(values.agreed_state, values.agreed_reason);
}

// What one shown issue read means for the saved record. A matching remote
// settles the owner's waiting choice. A different one is kept beside it: the
// remote value the owner was shown becomes the comparison base, and the
// owner's choice stays pending until they decide.
function afterObservation(values: SyncValues, observed: GitHubIssueStateValue, at: string): SyncValues {
  const next = { ...values, seen_state: observed.state, seen_reason: observed.close_reason, seen_at: at, synced_at: at };
  const pending = pendingOf(values);
  next.agreed_state = observed.state;
  next.agreed_reason = observed.close_reason;
  if (pending !== null && !satisfied(pending, observed)) {
    next.sync_state = 'conflict';
  } else {
    next.pending_state = null;
    next.pending_reason = null;
    next.sync_state = 'agreed';
  }
  return next;
}

type Matters = {
  matter(id: string): Promise<{ id: string; kind?: MatterKind; due?: string | null } | undefined>;
  stillMatter(id: string): Write;
};

type IssueLinkReceipt = Pick<IssueRow, 'repository_node' | 'issue_node' | 'number'>;

type GitHubIssueInventory =
  | { kind: 'complete' | 'incomplete'; repository: GitHubRepositoryIdentity; issues: readonly GitHubIssueIdentity[] }
  | { kind: 'unavailable' };

type GitHubIssueLinks =
  | { kind: 'classified'; issues: { id: string; number: number; link: 'linked' | 'unlinked' | 'unknown' }[] }
  | { kind: 'incomplete' | 'unavailable' | 'unverified' };

// For an owner-only caller that already verified the private repository and
// its issue inventory. Only stable identities and current receipts decide links.
export async function classifyGitHubIssueLinks(store: Pick<Store, 'rows'>, inventory: GitHubIssueInventory): Promise<GitHubIssueLinks> {
  if (inventory.kind !== 'complete') return { kind: inventory.kind };
  const { repository, issues } = inventory;
  if (!isGitHubRepository(repository)) return { kind: 'unverified' };

  const numbersByNode = new Map<string, number>();
  const nodesByNumber = new Map<number, string>();
  for (const issue of issues) {
    if (issue.repository.id !== repository.id || issue.repository.node !== repository.node ||
        typeof issue.id !== 'string' || issue.id === '' || !Number.isInteger(issue.number) || issue.number < 1 || issue.number > 2_147_483_647) {
      return { kind: 'unverified' };
    }
    if ((numbersByNode.get(issue.id) ?? issue.number) !== issue.number || (nodesByNumber.get(issue.number) ?? issue.id) !== issue.id) {
      return { kind: 'unverified' };
    }
    numbersByNode.set(issue.id, issue.number);
    nodesByNumber.set(issue.number, issue.id);
  }

  let receipts: IssueLinkReceipt[];
  try {
    receipts = await store.rows<IssueLinkReceipt>(
      'SELECT repository_node, issue_node, number FROM effects_github_issues WHERE repository_id = ?', repository.id,
    );
  } catch {
    return { kind: 'unavailable' };
  }

  const linked = new Set<string>();
  const heldNodes = new Set<string>();
  const heldNumbers = new Set<number>();
  let unresolvedCreation = false;
  // An older or conflicting receipt might still hold one issue. A create
  // without a receipt could hold any issue in its pinned repository.
  for (const receipt of receipts) {
    if (receipt.number === null) {
      if (receipt.repository_node === null || receipt.repository_node === repository.node) unresolvedCreation = true;
      continue;
    }
    heldNumbers.add(receipt.number);
    if (receipt.issue_node !== null) {
      heldNodes.add(receipt.issue_node);
      if (receipt.repository_node === repository.node) linked.add(receipt.issue_node);
    }
  }

  return {
    kind: 'classified',
    issues: [...numbersByNode].map(([id, number]) => {
      if (linked.has(id)) return { id, number, link: 'linked' };
      const uncertain = unresolvedCreation || heldNodes.has(id) || heldNumbers.has(number);
      return { id, number, link: uncertain ? 'unknown' : 'unlinked' };
    }),
  };
}

function directSubmitDenied(): Outcome {
  return { answer: { result: 'not_allowed', description: 'Direct GitHub issue submission is not enabled for this caller.' } };
}

function isDirectAction(value: unknown): value is DirectIssueAction {
  return typeof value === 'string' && (DIRECT_ISSUE_ACTIONS as readonly string[]).includes(value);
}

function isDirectUrgency(value: unknown): value is DirectIssueUrgency {
  return typeof value === 'string' && (DIRECT_ISSUE_URGENCIES as readonly string[]).includes(value);
}

function formatDirectIssue(
  selected: { id: string; kind?: MatterKind; due?: string | null },
  action: DirectIssueAction,
  urgency: DirectIssueUrgency | null,
  workspaceOrigin: string,
): { title: string; body: string } {
  const actionLabel = DIRECT_ACTION_LABELS[action];
  const kindLabel = selected.kind === undefined ? null : MATTER_KIND_LABELS[selected.kind];
  const dueLabel = typeof selected.due === 'string' && isDate(selected.due) ? selected.due : null;
  const reference = `${workspaceOrigin}/#/matter/${selected.id}`;
  const title = dueLabel === null
    ? `${actionLabel} — Brief matter ${selected.id}`
    : `${actionLabel} — Brief matter ${selected.id} (due ${dueLabel})`;
  const lines = [
    `Action: ${actionLabel}`,
    ...(kindLabel === null ? [] : [`Category: ${kindLabel}`]),
    ...(urgency === null ? [] : [`Timing: ${DIRECT_URGENCY_LABELS[urgency]}`]),
    ...(dueLabel === null ? [] : [`Due: ${dueLabel}`]),
    `Comms matter: ${reference}`,
    '',
    'Private notes, messages, and details remain in Diligent Communications. Open the authenticated Comms matter link above to review full context.',
  ];
  return { title, body: lines.join('\n') };
}

export function githubIssueWork(store: Store, matters: Matters, github: GitHubIssues | null): Readonly<Record<string, Work>> {
  async function find(id: string) {
    const [row] = await store.rows<IssueRow>('SELECT * FROM effects_github_issues WHERE matter = ?', id);
    return row;
  }

  async function findProposal(id: string) {
    if (!PROPOSAL_ID.test(id)) return undefined;
    const [row] = await store.rows<ProposalRow>('SELECT * FROM effects_github_issue_proposals WHERE id = ?', id);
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
    return { issue_id: found.id, number: found.number, repository: found.repository.repository,
      repository_id: found.repository.id, title: found.title, url: found.url };
  }

  async function verifyNewLink(matter: string, number: number, repositoryId: number): Promise<GitHubIssue | Outcome> {
    if (github === null || github.destination.id !== repositoryId) return says('issue_destination_changed', {}, matter);
    if (await matters.matter(matter) === undefined) return says('unknown_matter', {}, matter);
    const repository = await github.repository();
    const issue = repository?.id !== repositoryId ? null : await github.issue(repository, number);
    return issue ?? says('issue_unverified', {}, matter);
  }

  function receiptWrite(row: IssueRow, issue: GitHubIssue, at: string): Write {
    return {
      sql: 'UPDATE effects_github_issues SET number = ?, repository_node = ?, issue_node = ?, created_at = ? WHERE matter = ? AND attempt = ? AND number IS NULL',
      values: [issue.number, issue.repository.node, issue.id, at, row.matter, row.attempt],
    };
  }

  const reused = { answer: { result: 'request_id_reused', description: ANY_OPERATION_RESULTS.request_id_reused } };
  async function requestRecord(requestId: string) {
    const [found] = await store.rows<{ fingerprint: string }>('SELECT fingerprint FROM effects_github_requests WHERE request_id = ?', requestId);
    return found;
  }

  async function reusedRequest(requestId: string, fingerprint: string) {
    const found = await requestRecord(requestId);
    return found !== undefined && found.fingerprint !== fingerprint;
  }

  async function matchedRequest(requestId: string, fingerprint: string) {
    const found = await requestRecord(requestId);
    return found !== undefined && found.fingerprint === fingerprint;
  }

  async function fingerprintOf(values: unknown[]): Promise<string> {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(values)));
    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
  }

  function syncWrite(row: IssueRow, next: SyncValues): Write {
    return {
      sql: `UPDATE effects_github_issues SET agreed_state = ?, agreed_reason = ?, seen_state = ?, seen_reason = ?, seen_at = ?,
        pending_state = ?, pending_reason = ?, sync_state = ?, synced_at = ? WHERE matter = ? AND issue_node = ?`,
      values: [next.agreed_state, next.agreed_reason, next.seen_state, next.seen_reason, next.seen_at,
        next.pending_state, next.pending_reason, next.sync_state, next.synced_at, row.matter, row.issue_node],
    };
  }

  const SYNC_COLUMNS = ['agreed_state', 'agreed_reason', 'seen_state', 'seen_reason', 'seen_at',
    'pending_state', 'pending_reason', 'sync_state', 'synced_at'] as const;

  // A provider read can finish after a newer owner choice was reserved. Its
  // landing holds only while the row still has the sync values it read, so the
  // newer choice is never written over.
  function syncGuard(row: IssueRow, observed: SyncValues): Write {
    return stillTrue(
      `SELECT 1 FROM effects_github_issues WHERE matter = ? AND issue_node = ? AND ${SYNC_COLUMNS.map((column) => `${column} IS ?`).join(' AND ')}`,
      [row.matter, row.issue_node, ...SYNC_COLUMNS.map((column) => observed[column])],
    );
  }

  // Land a read's answer over the row it read, with anything else it saved.
  // False means a newer choice or sync landed first and nothing was written.
  async function landRead(row: IssueRow, next: SyncValues, observed: SyncValues, extra: readonly Write[] = []): Promise<boolean> {
    return (await store.land([syncGuard(row, observed), syncWrite(row, next), ...extra])) === 'landed';
  }

  function summary(row: IssueRow, values: SyncValues) {
    return {
      matter: row.matter, repository: row.repository, repository_id: row.repository_id, number: row.number,
      issue_id: row.issue_node,
      state: values.seen_state ?? values.agreed_state,
      close_reason: values.seen_state === null ? values.agreed_reason : values.seen_reason,
      pending: pendingOf(values),
      sync: values.sync_state,
      synced_at: values.synced_at,
    };
  }

  type Bound = { row: IssueRow; pin: GitHubRepositoryIdentity };

  // One confirmed issue receipt, bound to its verified repository and issue
  // identity. Nothing here guesses a link from a title, a name or a number.
  async function boundIssue(id: string): Promise<Bound | Outcome> {
    const row = await find(id);
    if (row === undefined) return says('issue_no_claim');
    if (row.number === null) return says('issue_in_progress', {}, id);
    if (github === null) return says('issue_unconfigured', {}, id);
    if (github.destination.id !== row.repository_id) return says('issue_unverified', {}, id);
    const node = row.repository_node ?? (await github.repository())?.node ?? null;
    if (node === null || row.issue_node === null) return says('issue_unverified', {}, id);
    return { row, pin: { repository: row.repository, id: row.repository_id, node } };
  }

  function isBound(value: Bound | Outcome): value is Bound {
    return (value as Bound).row !== undefined;
  }

  type Remote =
    | { kind: 'issue'; issue: GitHubIssueSnapshot }
    | { kind: 'unverified' }
    | { kind: 'stale' };

  async function remoteIssue(pin: GitHubRepositoryIdentity, row: IssueRow): Promise<Remote> {
    if (github === null || row.number === null || row.issue_node === null) return { kind: 'unverified' };
    const payload = await github.read(pin as GitHubRepository, row.number);
    const read = readIssue(pin, { id: row.issue_node, number: row.number }, payload);
    if (read.kind === 'issue') return { kind: 'issue', issue: read.issue };
    if (read.kind === 'foreign_destination' || read.kind === 'stale_number') return { kind: 'unverified' };
    return { kind: 'stale' };
  }

  function namedMembers(issue: GitHubIssueSnapshot, collection: GitHubIssueMembers) {
    return collection === 'assignees' ? issue.assignees.values.map(({ node, login }) => ({ node, name: login })) : issue.labels.values;
  }

  async function confirmMembers(pin: GitHubRepositoryIdentity, issue: GitHubIssueSnapshot, collection: GitHubIssueMembers) {
    const set = issue[collection];
    if (set.coverage !== 'complete') return null;
    if (set.pages.length <= 1) return issue;
    try {
      const pages = await github!.memberPages(pin as GitHubRepository, collection, issue.number);
      const checked = confirmIssue(pin, issue, { [collection]: pages });
      return checked.kind === 'confirmed' ? checked.issue : null;
    } catch {
      return null;
    }
  }

  async function markStale(row: IssueRow): Promise<Outcome> {
    const observed = syncValues(row);
    const next = { ...observed, sync_state: 'stale', synced_at: new Date().toISOString() };
    if (!(await landRead(row, next, observed))) {
      const fresh = (await find(row.matter)) ?? row;
      return says('issue_stale', summary(fresh, syncValues(fresh)), row.matter);
    }
    return says('issue_stale', summary(row, next), row.matter);
  }

  async function commentAssembly(pin: GitHubRepositoryIdentity, issue: string) {
    if (github === null) return null;
    const assembly = assembleComments(pin, issue, await github.comments(pin as GitHubRepository, issue));
    return assembly.kind === 'comments' ? assembly : null;
  }

  function commentWrite(matterId: string, comment: GitHubIssueComment, direction: 'in' | 'out', at: string, marker: string | null = null): Write {
    return {
      sql: `INSERT INTO effects_github_comments (matter, comment_id, body, direction, at, recovery_marker) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT (matter, comment_id) DO UPDATE SET body = excluded.body,
          direction = CASE WHEN excluded.direction = 'out' THEN 'out' ELSE effects_github_comments.direction END,
          recovery_marker = COALESCE(excluded.recovery_marker, effects_github_comments.recovery_marker)`,
      values: [matterId, comment.id, comment.body, direction, at, marker],
    };
  }

  async function savedComments(id: string, pin: GitHubRepositoryIdentity, issue: string) {
    return store.rows<{ comment_id: string; body: string; direction: string; recovery_marker: string | null }>(
      `WITH visible AS (
        SELECT comment_id, body, direction, recovery_marker, at FROM effects_github_comments
        WHERE matter = ? ORDER BY at DESC, comment_id DESC LIMIT 100
      ), sent AS (
        SELECT c.comment_id, MAX(c.recovery_marker) AS recovery_marker
        FROM effects_github_issues i JOIN effects_github_comments c ON c.matter = i.matter
        JOIN visible v ON v.comment_id = c.comment_id
        WHERE i.repository_id = ? AND i.repository_node = ? AND i.issue_node = ? AND c.direction = 'out'
        GROUP BY c.comment_id
      )
      SELECT v.comment_id, v.body, CASE WHEN sent.comment_id IS NULL THEN v.direction ELSE 'out' END AS direction,
        COALESCE(v.recovery_marker, sent.recovery_marker) AS recovery_marker
      FROM visible v LEFT JOIN sent ON sent.comment_id = v.comment_id ORDER BY v.at DESC, v.comment_id DESC`,
      id, pin.id, pin.node, issue,
    );
  }

  // A comment list that can prove what is not in it: one complete walk, or a
  // confirmed multi-page one. The same rule the shared check uses for absence.
  function provable(assembly: NonNullable<Awaited<ReturnType<typeof commentAssembly>>>): boolean {
    return assembly.coverage === 'complete' && (assembly.pages.length <= 1 || assembly.confirmed !== undefined);
  }

  type ReleaseKind = 'refused' | 'unverified' | 'held';

  // Authoritative claim-and-create path shared by direct owner creation and
  // exact owner approval of an agent proposal. Commits the matter claim and
  // request-ID reservation before issuing the single provider mutation.
  async function claimAndCreate(options: {
    id: string; requestId: string; fingerprint: string; run: string; attempt?: string; now: Date;
    repository: string; repositoryId: number; pinned: GitHubRepository;
    title: string; body: string;
    extraClaimWrites?: readonly Write[];
    extraReleaseWrites?: (kind: ReleaseKind) => readonly Write[];
    extraCreatedWrites?: (at: string) => readonly Write[];
    onClash: () => Promise<Outcome>;
    formatRow: (row: IssueRow) => Outcome;
    refusalFields?: Record<string, unknown> | ((kind: ReleaseKind) => Record<string, unknown>);
  }): Promise<Outcome> {
    const {
      id, requestId, fingerprint, run, attempt, now, repository, repositoryId, pinned, title, body,
      extraClaimWrites = [], extraReleaseWrites, extraCreatedWrites, onClash, formatRow, refusalFields = {},
    } = options;
    const claimAttempt = attempt ?? run;
    const claimed = await store.land([
      matters.stillMatter(id),
      { sql: 'INSERT INTO effects_github_requests (request_id, fingerprint) VALUES (?, ?) ON CONFLICT(request_id) DO NOTHING', values: [requestId, fingerprint] },
      stillTrue('SELECT 1 FROM effects_github_requests WHERE request_id = ? AND fingerprint = ?', [requestId, fingerprint]),
      { sql: 'INSERT INTO effects_github_issues (matter, repository, repository_id, repository_node, attempt, claimed_at) VALUES (?, ?, ?, ?, ?, ?)',
        values: [id, repository, repositoryId, pinned.node, claimAttempt, now.toISOString()] },
      ...extraClaimWrites,
    ]);
    if (claimed === 'clash') return onClash();

    const answer = await github!.create(pinned, title, body);
    if (answer.kind === 'refused' || answer.kind === 'unverified' || answer.kind === 'held') {
      await store.land([
        { sql: 'DELETE FROM effects_github_issues WHERE matter = ? AND attempt = ? AND number IS NULL', values: [id, claimAttempt] },
        ...(extraReleaseWrites?.(answer.kind) ?? []),
      ]);
      const fields = typeof refusalFields === 'function' ? refusalFields(answer.kind) : refusalFields;
      return says(answer.kind === 'unverified' ? 'issue_destination_unverified' : answer.kind === 'held' ? 'issue_creation_held' : 'issue_refused', fields, id);
    }
    const row = (await find(id))!;
    const at = new Date().toISOString();
    const write = answer.kind === 'created' ? receiptWrite(row, answer.issue, at) : {
      sql: 'UPDATE effects_github_issues SET uncertain_at = ? WHERE matter = ? AND attempt = ? AND number IS NULL',
      values: [at, id, claimAttempt],
    };
    await store.land([write, ...(answer.kind === 'created' ? (extraCreatedWrites?.(at) ?? []) : [])]);
    return formatRow((await find(id))!);
  }

  return {
    async github_issue_link_status({ input }) {
      const id = String(input.matter);
      if (!isId(id)) return { answer: { result: 'invalid_input', description: 'Choose one matter.' } };
      if (await matters.matter(id) === undefined) return says('unknown_matter');
      const row = await find(id);
      if (row === undefined) return says('issue_no_claim', {}, id);
      if (row.number === null) return says('issue_in_progress', {}, id);
      if (github === null) return says('issue_unconfigured', {}, id);
      const pin = { repository: row.repository, id: row.repository_id, node: row.repository_node };
      if (!isGitHubRepository(pin) || !row.issue_node || pin.id !== github.destination.id ||
          pin.repository.toLowerCase() !== github.destination.repository.toLowerCase()) {
        return says('issue_unverified', {}, id);
      }
      const state = row.seen_at === null ? null : row.seen_state;
      return {
        ...says('issue_link_status', {
          matter: id,
          url: `https://github.com/${pin.repository}/issues/${row.number}`,
          state,
          last_verified_at: state === null ? null : row.seen_at,
        }, id),
        finalCheck: matters.stillMatter(id),
      };
    },
    async github_issue_status({ input, now }) {
      const rows = input.matter === undefined
        ? await store.rows<IssueRow>('SELECT * FROM effects_github_issues')
        : [await find(String(input.matter))].filter((row) => row !== undefined);
      return says('issue_status', { destination: github?.destination ?? null, can_create: github?.canCreate ?? false, issues: rows.map((row) => issueOf(row, now)) });
    },
    async github_issue_inventory({ input }) {
      if (github === null) return says('issue_inventory_unavailable');
      if (input.repository_id !== github.destination.id) return says('issue_destination_changed');
      const repository = await github.repository();
      if (repository === null || repository.id !== input.repository_id) return says('issue_inventory_unavailable');
      const inventory = await github.inventory(repository);
      if (inventory.kind === 'incomplete') return says('issue_inventory_incomplete');
      if (inventory.kind !== 'complete') return says('issue_inventory_unavailable');
      const links = await classifyGitHubIssueLinks(store, inventory);
      if (links.kind !== 'classified') return says('issue_inventory_unavailable');
      const byId = new Map(links.issues.map(({ id, link }) => [id, link]));
      return says('issue_inventory', {
        repository_id: repository.id,
        issues: inventory.issues.map(({ id, number, title, state }) => ({ id, number, title, state, link: byId.get(id) ?? 'unknown' })),
      });
    },
    async github_issue_lookup({ input, now }) {
      const id = String(input.matter);
      const row = await find(id);
      if (row === undefined) {
        if (typeof input.number !== 'number' || typeof input.repository_id !== 'number') return says('issue_no_claim');
        const found = await verifyNewLink(id, input.number, input.repository_id);
        return 'answer' in found ? found : says('issue_found', recoveredFields(found));
      }
      if (input.repository_id !== undefined && input.repository_id !== row.repository_id) return says('issue_destination_changed');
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
      if (row === undefined) {
        if (typeof input.repository_id !== 'number') return says('issue_no_claim', {}, id);
        const found = await verifyNewLink(id, Number(input.number), input.repository_id);
        if ('answer' in found) return found;
        if (input.issue_id !== found.id) return says('issue_unverified', {}, id);
        const at = now.toISOString();
        return {
          ...says('issue_attached', recoveredFields(found), id),
          writes: [
            matters.stillMatter(id),
            { sql: `INSERT INTO effects_github_issues (matter, repository, repository_id, repository_node, attempt,
                claimed_at, number, created_at, issue_node, linked_existing) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
              values: [id, found.repository.repository, found.repository.id, found.repository.node, String(input.request_id), at,
                found.number, at, found.id] },
          ],
        };
      }
      if (row.number !== null) return says('issue_already_attached', issueOf(row, now), id);
      if (input.repository_id !== undefined && input.repository_id !== row.repository_id) return says('issue_destination_changed', {}, id);
      if (!canRecover(row, now)) return says('issue_in_progress', {}, id);
      const found = await verified(row, Number(input.number));
      if (found === null || input.issue_id !== found.id) return says('issue_unverified', {}, id);
      const at = new Date().toISOString();
      return {
        ...says('issue_attached', { number: found.number }, id),
        writes: [
          stillTrue('SELECT 1 FROM effects_github_issues WHERE matter = ? AND attempt = ? AND number IS NULL', [id, row.attempt]),
          receiptWrite(row, found, at),
          { sql: "UPDATE effects_github_issue_proposals SET state = 'created', refused_version = NULL, changed_at = ? WHERE matter = ? AND claim_attempt = ? AND state = 'claimed'",
            values: [at, id, row.attempt] },
        ],
      };
    },
    async github_issue_create({ input, now, run }) {
      const id = String(input.matter);
      const title = String(input.title);
      if (!isId(id) || input.confirm !== true || !validTitle(title)) {
        return { answer: { result: 'invalid_input', description: 'Choose one matter, enter a single-line title, and confirm creation.' } };
      }
      if (run === undefined) throw new Error('GitHub issue creation needs a door run.');
      const requestId = String(input.request_id);
      const body = String(input.body);
      const fingerprint = await fingerprintOf([id, input.repository, input.repository_id, title, body]);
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

      return claimAndCreate({
        id, requestId, fingerprint, run, now, repository, repositoryId, pinned, title, body,
        async onClash() {
          if (await reusedRequest(requestId, fingerprint)) return reused;
          const won = await find(id);
          return won === undefined ? { answer: { result: 'unavailable', description: 'The issue status changed. Check it again.' }, on: `matter:${id}` } : resultOf(won, now);
        },
        formatRow: (row) => resultOf(row, now),
      });
    },
    async github_issue_propose({ caller, input, now }) {
      const id = String(input.matter);
      const title = String(input.title);
      const body = String(input.body);
      if (!isId(id) || !validTitle(title)) {
        return { answer: { result: 'invalid_input', description: 'Choose one matter and enter a single-line issue title.' } };
      }
      if (await matters.matter(id) === undefined) return says('unknown_matter');
      if (github === null) return says('issue_unconfigured', {}, id);
      const existing = await find(id);
      if (existing !== undefined) {
        return existing.number === null
          ? says('issue_in_progress', {}, id)
          : says('issue_already_attached', {}, id);
      }
      const waiting = await store.rows<{ id: string }>(
        "SELECT id FROM effects_github_issue_proposals WHERE matter = ? AND state IN ('pending', 'claimed')", id,
      );
      if (waiting.length > 0) return says('already_proposed', {}, id);
      const { repository, id: repositoryId } = github.destination;
      const proposal = crypto.randomUUID().replaceAll('-', '');
      const at = now.toISOString();
      return {
        ...says('proposed', { proposal, matter: id, repository, repository_id: repositoryId, version: 1 }, id),
        writes: [
          matters.stillMatter(id),
          stillTrue('SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM effects_github_issues WHERE matter = ?)', [id]),
          {
            sql: `INSERT INTO effects_github_issue_proposals
              (id, matter, who, repository, repository_id, title, body, version, state, made_at, changed_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, 1, 'pending', ?, ?)`,
            values: [proposal, id, whoOf(caller)!, repository, repositoryId, title, body, at, at],
          },
        ],
      };
    },
    async github_issue_proposal_list({ caller, input }) {
      const id = input.matter === undefined ? null : String(input.matter);
      if (id !== null && !isId(id)) return { answer: { result: 'invalid_input', description: 'Give a matter ID from the Brief.' } };
      const scopedWho = caller.kind === 'agent' ? whoOf(caller) : null;
      const rows = await store.rows<Pick<ProposalRow, 'id' | 'matter' | 'who' | 'repository' | 'repository_id' | 'version' | 'refused_version' | 'state'>>(
        `SELECT id, matter, who, repository, repository_id, version, refused_version, state FROM effects_github_issue_proposals
         WHERE (matter = ? OR ? IS NULL) AND (who = ? OR ? IS NULL) ORDER BY made_at, id`,
        id, id, scopedWho, scopedWho,
      );
      const waiting = rows
        .filter((row) => row.state === 'pending' || row.state === 'claimed')
        .map((row) => ({
          proposal: row.id, matter: row.matter, repository: row.repository, repository_id: row.repository_id,
          version: row.version, state: row.state, by: row.who,
          ...(row.state === 'pending' && row.refused_version === row.version ? { refused_version: row.refused_version } : {}),
        }));
      return says('listed', { proposals: rows.map((row) => row.id), waiting });
    },
    async github_issue_proposal_get({ caller, input, now }) {
      const row = await findProposal(String(input.proposal));
      if (row === undefined) return says('unknown_proposal');
      if (caller.kind === 'agent' && row.who !== whoOf(caller)) return proposalDenied();
      const existing = await find(row.matter);
      const ownClaim = row.claim_attempt !== null && existing?.attempt === row.claim_attempt;
      const effectiveState = ownClaim ? (existing!.number === null ? 'claimed' : 'created') : row.state;
      const refusedVersion = effectiveState === 'pending' && row.refused_version === row.version ? row.refused_version : null;
      const issue = ownClaim && existing!.number !== null ? {
        matter: existing!.matter, repository: existing!.repository, repository_id: existing!.repository_id,
        number: existing!.number, issue_id: existing!.issue_node, url: issueUrl(existing!),
      } : undefined;
      const unresolved = ownClaim && existing!.number === null ? {
        ...issueOf(existing!, now),
      } : undefined;
      const canSeeOtherLink = existing !== undefined && !ownClaim && (
        caller.kind === 'you' || (
          existing.number !== null && existing.issue_node !== null && existing.repository_node !== null &&
          github !== null && existing.repository_id === github.destination.id &&
          existing.repository.toLowerCase() === github.destination.repository.toLowerCase()
        )
      );
      const existingLink = canSeeOtherLink ? {
        ...issueOf(existing!, now),
        ...(existing!.number === null ? {} : { url: issueUrl(existing!) }),
      } : undefined;
      return says('proposal', {
        proposal: row.id, matter: row.matter, repository: row.repository, repository_id: row.repository_id,
        title: row.title, body: row.body, version: row.version, refused_version: refusedVersion, state: effectiveState,
        by: row.who, proposed_at: row.made_at, changed_at: row.changed_at,
        configured: github !== null,
        can_create: github?.canCreate ?? false,
        destination_current: github !== null && github.destination.repository === row.repository && github.destination.id === row.repository_id,
        ...(issue === undefined ? {} : { issue }),
        ...(unresolved === undefined ? {} : { unresolved }),
        ...(existingLink === undefined ? {} : { existing_link: existingLink }),
      });
    },
    async github_issue_proposal_edit({ caller, input, now }) {
      const row = await findProposal(String(input.proposal));
      if (row === undefined) return says('unknown_proposal');
      if (caller.kind === 'agent' && row.who !== whoOf(caller)) return proposalDenied();
      if (row.state !== 'pending') return says('not_pending', { proposal: row.id, state: row.state }, row.matter);
      if (Number(input.version) !== row.version) return proposalChangedSince(row);
      if (input.title === undefined && input.body === undefined) {
        return { answer: { result: 'invalid_input', description: 'Give a title or description to change.' } };
      }
      const title = input.title === undefined ? row.title : String(input.title);
      const body = input.body === undefined ? row.body : String(input.body);
      if (!validTitle(title)) {
        return { answer: { result: 'invalid_input', description: 'Enter a single-line issue title.' } };
      }
      if (row.refused_version === row.version && title === row.title && body === row.body) {
        return { answer: { result: 'invalid_input', description: 'Change the title or description before saving a new version of a refused proposal.' } };
      }
      return {
        ...says('edited', { proposal: row.id, matter: row.matter, version: row.version + 1 }, row.matter),
        writes: [
          stillTrue("SELECT 1 FROM effects_github_issue_proposals WHERE id = ? AND state = 'pending' AND version = ?", [row.id, row.version]),
          {
            sql: 'UPDATE effects_github_issue_proposals SET title = ?, body = ?, version = version + 1, refused_version = NULL, changed_at = ? WHERE id = ?',
            values: [title, body, now.toISOString(), row.id],
          },
        ],
      };
    },
    async github_issue_proposal_dismiss({ input }) {
      const row = await findProposal(String(input.proposal));
      if (row === undefined) return says('unknown_proposal');
      if (row.state !== 'pending') return says('not_pending', { proposal: row.id, state: row.state }, row.matter);
      return {
        ...says('dismissed', { proposal: row.id, matter: row.matter }, row.matter),
        writes: [
          stillTrue("SELECT 1 FROM effects_github_issue_proposals WHERE id = ? AND state = 'pending'", [row.id]),
          { sql: 'DELETE FROM effects_github_issue_proposals WHERE id = ?', values: [row.id] },
        ],
      };
    },
    async github_issue_proposal_approve({ input, now, run }) {
      if (input.confirm !== true) {
        return { answer: { result: 'invalid_input', description: 'Confirm the exact proposal version and destination before creating an issue.' } };
      }
      if (run === undefined) throw new Error('GitHub issue proposal approval needs a door run.');
      const proposal = await findProposal(String(input.proposal));
      if (proposal === undefined) return says('unknown_proposal');
      const requestId = String(input.request_id);
      const version = Number(input.version);
      const fingerprint = await fingerprintOf([
        'proposal_approve', proposal.id, version, input.repository, input.repository_id, proposal.matter, proposal.title, proposal.body,
      ]);
      if (await reusedRequest(requestId, fingerprint)) return reused;
      if (version !== proposal.version) return proposalChangedSince(proposal);
      if (input.repository !== proposal.repository || input.repository_id !== proposal.repository_id) {
        return says('issue_destination_changed', { proposal: proposal.id, version: proposal.version }, proposal.matter);
      }
      const existing = await find(proposal.matter);
      if (existing !== undefined) {
        return proposal.claim_attempt !== null && existing.attempt === proposal.claim_attempt
          ? proposalIssueResult(proposal, existing, now)
          : proposalConflictResult(proposal, existing, now);
      }
      if (proposal.state !== 'pending') {
        return says('issue_unknown', {
          proposal: proposal.id, version: proposal.version, matter: proposal.matter,
          repository: proposal.repository, repository_id: proposal.repository_id, number: null, recoverable: false,
        }, proposal.matter);
      }
      if (github === null) return says('issue_unconfigured', { proposal: proposal.id }, proposal.matter);
      const { repository, id: repositoryId } = github.destination;
      if (proposal.repository !== repository || proposal.repository_id !== repositoryId) {
        return says('issue_destination_changed', { proposal: proposal.id, version: proposal.version }, proposal.matter);
      }
      if (!github.canCreate) return says('issue_creation_held', { proposal: proposal.id }, proposal.matter);
      if (await matters.matter(proposal.matter) === undefined) return says('unknown_matter', { proposal: proposal.id }, proposal.matter);
      if (proposal.refused_version === proposal.version) {
        return says('issue_refused', {
          proposal: proposal.id, version: proposal.version, refused_version: proposal.refused_version,
        }, proposal.matter);
      }
      const pinned = await github.repository();
      if (pinned === null) return says('issue_destination_unverified', { proposal: proposal.id }, proposal.matter);

      return claimAndCreate({
        id: proposal.matter, requestId, fingerprint, run, now, repository, repositoryId, pinned,
        title: proposal.title, body: proposal.body,
        extraClaimWrites: [
          stillTrue(
            "SELECT 1 FROM effects_github_issue_proposals WHERE id = ? AND state = 'pending' AND version = ? AND repository = ? AND repository_id = ? AND (refused_version IS NULL OR refused_version <> version)",
            [proposal.id, proposal.version, proposal.repository, proposal.repository_id],
          ),
          {
            sql: "UPDATE effects_github_issue_proposals SET state = 'claimed', claim_attempt = ?, changed_at = ? WHERE id = ? AND state = 'pending' AND version = ? AND (refused_version IS NULL OR refused_version <> version)",
            values: [run, now.toISOString(), proposal.id, proposal.version],
          },
        ],
        extraReleaseWrites: (kind) => [{
          sql: kind === 'refused'
            ? "UPDATE effects_github_issue_proposals SET state = 'pending', claim_attempt = NULL, refused_version = version, changed_at = ? WHERE id = ? AND state = 'claimed' AND claim_attempt = ?"
            : "UPDATE effects_github_issue_proposals SET state = 'pending', claim_attempt = NULL, changed_at = ? WHERE id = ? AND state = 'claimed' AND claim_attempt = ?",
          values: [new Date().toISOString(), proposal.id, run],
        }],
        extraCreatedWrites: (at) => [{
          sql: "UPDATE effects_github_issue_proposals SET state = 'created', refused_version = NULL, changed_at = ? WHERE id = ? AND claim_attempt = ?",
          values: [at, proposal.id, run],
        }],
        async onClash() {
          if (await reusedRequest(requestId, fingerprint)) return reused;
          const fresh = await findProposal(proposal.id);
          if (fresh === undefined) return says('unknown_proposal');
          if (fresh.version !== version) return proposalChangedSince(fresh);
          const won = await find(proposal.matter);
          if (won !== undefined) {
            return fresh.claim_attempt !== null && won.attempt === fresh.claim_attempt
              ? proposalIssueResult(fresh, won, now)
              : proposalConflictResult(fresh, won, now);
          }
          if (fresh.refused_version === fresh.version) {
            return says('issue_refused', {
              proposal: fresh.id, version: fresh.version, refused_version: fresh.refused_version,
            }, fresh.matter);
          }
          return { answer: { result: 'unavailable', description: 'The issue status changed. Check it again.' }, on: `matter:${proposal.matter}` };
        },
        formatRow: (row) => proposalIssueResult(proposal, row, now),
        refusalFields: (kind) => kind === 'refused'
          ? { proposal: proposal.id, version: proposal.version, refused_version: proposal.version }
          : { proposal: proposal.id },
      });
    },
    github_issue_submit: Object.assign(
      async ({ caller, input, now, run, authority }: Call): Promise<Outcome> => {
        if (caller.kind !== 'agent' || !caller.on || caller.level !== 'act' ||
            github === null || !github.directAgentIds.has(caller.id) || github.workspaceOrigin === null || authority === undefined) {
          return directSubmitDenied();
        }
        const id = String(input.matter);
        const action = input.action;
        const urgency = input.urgency === undefined ? null : input.urgency;
        if (!isId(id) || input.confirm !== true || !isDirectAction(action) || (urgency !== null && !isDirectUrgency(urgency))) {
          return { answer: { result: 'invalid_input', description: 'Choose one matter, a constrained action, and confirm creation.' } };
        }
        if (run === undefined) throw new Error('GitHub issue creation needs a door run.');
        const requestId = String(input.request_id);
        const fingerprint = await fingerprintOf(['agent_submit', whoOf(caller), id, action, urgency]);
        const priorRequest = await requestRecord(requestId);
        if (priorRequest !== undefined && priorRequest.fingerprint !== fingerprint) return reused;
        const ownAttempt = `direct:${await fingerprintOf(['direct_attempt', whoOf(caller), requestId, fingerprint])}`;
        const { repository, id: repositoryId } = github.destination;

        const directRowResult = (row: IssueRow): Outcome => {
          const sameDestination = row.repository_id === repositoryId && row.repository.toLowerCase() === repository.toLowerCase();
          if (row.number === null) {
            return says('issue_unknown', sameDestination
              ? issueOf(row, now)
              : { matter: row.matter, number: null, recoverable: canRecover(row, now) }, row.matter);
          }
          const verifiedReceipt = sameDestination && row.issue_node !== null && row.repository_node !== null;
          const fields = verifiedReceipt
            ? { ...issueOf(row, now), issue_id: row.issue_node, url: issueUrl(row) }
            : { matter: row.matter };
          if (row.attempt === ownAttempt && row.linked_existing === 0 && verifiedReceipt) {
            return says('issue_created', fields, row.matter);
          }
          return says('issue_already_attached', fields, row.matter);
        };

        if (!github.canCreate) return says('issue_creation_held', {}, id);
        const existing = await find(id);
        if (existing !== undefined) return directRowResult(existing);
        const selected = await matters.matter(id);
        if (selected === undefined) return says('unknown_matter', {}, id);
        const pinned = await github.repository();
        if (pinned === null) return says('issue_destination_unverified', {}, id);
        const formatted = formatDirectIssue(selected, action, urgency, github.workspaceOrigin);

        return claimAndCreate({
          id, requestId, fingerprint, run, attempt: ownAttempt, now, repository, repositoryId, pinned,
          title: formatted.title, body: formatted.body,
          extraClaimWrites: [authority],
          async onClash() {
            if (await reusedRequest(requestId, fingerprint)) return reused;
            const won = await find(id);
            if (won !== undefined) return directRowResult(won);
            return { answer: { result: 'unavailable', description: 'The issue status changed. Check it again.' }, on: `matter:${id}` };
          },
          formatRow: (row) => directRowResult(row),
        });
      },
      {
        async [KEPT_REPLAY]({ caller, input }: Call, keptAnswer: Answer) {
          if (caller.kind !== 'agent' || !caller.on || caller.level !== 'act' ||
              github === null || !github.directAgentIds.has(caller.id) || github.workspaceOrigin === null) {
            return { answer: directSubmitDenied().answer, checks: [] };
          }
          if (!github.canCreate) {
            return { answer: says('issue_creation_held').answer, checks: [] };
          }
          const { repository, id: repositoryId } = github.destination;
          const sameRepo = (repo: unknown, repoId: unknown) =>
            repoId === repositoryId && typeof repo === 'string' && repo.toLowerCase() === repository.toLowerCase();
          if ((keptAnswer.repository !== undefined || keptAnswer.repository_id !== undefined) &&
              !sameRepo(keptAnswer.repository, keptAnswer.repository_id)) {
            return { answer: directSubmitDenied().answer, checks: [] };
          }
          if (keptAnswer.result === 'issue_created' || keptAnswer.result === 'issue_already_attached') {
            const id = String(input.matter);
            const row = await find(id);
            if (row === undefined || !sameRepo(row.repository, row.repository_id)) {
              return { answer: directSubmitDenied().answer, checks: [] };
            }
            return {
              checks: [stillTrue(
                'SELECT 1 FROM effects_github_issues WHERE matter = ? AND repository_id = ? AND lower(repository) = ?',
                [id, repositoryId, repository.toLowerCase()],
              )],
            };
          }
          return 'ok' as const;
        },
      },
    ),
    async github_issue_read({ input }) {
      const id = String(input.matter);
      if (!isId(id)) return { answer: { result: 'invalid_input', description: 'Choose one matter.' } };
      const bound = await boundIssue(id);
      if (!isBound(bound)) return bound;
      const { row, pin } = bound;
      const remote = await remoteIssue(pin, row);
      if (remote.kind !== 'issue') {
        if (remote.kind === 'unverified') return says('issue_unverified', {}, id);
        return markStale(row);
      }
      const at = new Date().toISOString();
      const remoteState = { state: remote.issue.state, close_reason: remote.issue.close_reason };
      const observed = syncValues(row);
      const next = afterObservation(observed, remoteState, at);
      const assembly = await commentAssembly(pin, remote.issue.id);
      const alsoSaved: Write[] = [];
      if (assembly !== null) {
        for (const comment of assembly.comments) alsoSaved.push(commentWrite(id, comment, 'in', at));
      }
      if (!(await landRead(row, next, observed, alsoSaved))) {
        // A newer choice or sync landed while GitHub was read. Keep it: this
        // older observation is not applied to the fresher row. Say what is
        // saved, and that a refresh is needed to reconcile it.
        const fresh = (await find(id)) ?? row;
        return says('issue_stale', summary(fresh, syncValues(fresh)), id);
      }
      // Read attempts before receipts so a comment settling between these
      // reads still has a known marker.
      const attempts = await store.rows<Pick<AttemptRow, 'matter' | 'body' | 'recovery_marker'>>(
        `SELECT a.matter, a.body, a.recovery_marker FROM effects_github_comment_attempts a
        JOIN effects_github_issues i ON i.matter = a.matter
        WHERE a.matter = ? OR (i.repository_id = ? AND i.repository_node = ? AND i.issue_node = ?)`,
        id, pin.id, pin.node, remote.issue.id,
      );
      const comments = await savedComments(id, pin, remote.issue.id);
      // A second linked matter can recognize the same posted text. Only the
      // matter that owns the attempt shows its pending comment for recovery.
      const pendingMarkers = new Map<string, string>();
      for (const { body, recovery_marker } of attempts) {
        if (recovery_marker !== null) pendingMarkers.set(markedComment(body, recovery_marker), recovery_marker);
      }
      return says('issue_read', {
        ...summary(row, next),
        details: { title: remote.issue.title, description: remote.issue.description },
        assignees: { values: remote.issue.assignees.values, complete: remote.issue.assignees.coverage === 'complete' },
        labels: { values: remote.issue.labels.values, complete: remote.issue.labels.coverage === 'complete' },
        can_sync: github!.canWrite,
        pending_comment: attempts.find((attempt) => attempt.matter === id)?.body ?? null,
        comments: comments.map(({ comment_id, body, direction, recovery_marker }) => {
          const marker = recovery_marker ?? pendingMarkers.get(body);
          const prefix = marker === undefined ? '' : commentPrefix(marker);
          return { id: comment_id, body: body.startsWith(prefix) ? body.slice(prefix.length) : body, direction };
        }),
        comments_fresh: assembly?.coverage === 'complete',
      });
    },
    async github_issue_update({ input }) {
      const id = String(input.matter);
      const requested = requestedState(input.state, input.reason);
      if (!isId(id) || input.confirm !== true || requested === null) {
        return { answer: { result: 'invalid_input', description: 'Choose one matter and state, with a reason that fits it, and confirm the change.' } };
      }
      const requestId = String(input.request_id);
      const fingerprint = await fingerprintOf([id, requested.state, requested.close_reason]);
      if (await reusedRequest(requestId, fingerprint)) return reused;
      const bound = await boundIssue(id);
      if (!isBound(bound)) return bound;
      const { row, pin } = bound;
      if (!github!.canWrite) return says('issue_sync_held', {}, id);
      const remote = await remoteIssue(pin, row);
      if (remote.kind !== 'issue') {
        if (remote.kind === 'unverified') return says('issue_unverified', {}, id);
        return markStale(row);
      }
      const observed = { state: remote.issue.state, close_reason: remote.issue.close_reason };
      const agreed = agreedOf(syncValues(row)) ?? observed;
      const original = { ...remote.issue, state: agreed.state, close_reason: agreed.close_reason };
      const compared = compareIssue(pin, original, remote.issue, { state: requested });
      if (compared.kind === 'refused' || compared.kind === 'identity') return says('issue_unverified', {}, id);
      const at = new Date().toISOString();
      if (compared.state.kind === 'conflict') {
        const next = syncValues(row);
        next.agreed_state = observed.state;
        next.agreed_reason = observed.close_reason;
        next.seen_state = observed.state;
        next.seen_reason = observed.close_reason;
        next.seen_at = at;
        next.pending_state = requested.state;
        next.pending_reason = requested.close_reason;
        next.sync_state = 'conflict';
        next.synced_at = at;
        await store.land([syncWrite(row, next)]);
        return says('issue_conflict', { local: requested, remote: observed }, id);
      }
      const write = issueWrite(pin, original, remote.issue, { state: requested });
      if (write.kind === 'refused') return says('issue_unverified', {}, id);
      if (write.kind === 'unchanged') {
        const next = syncValues(row);
        next.agreed_state = observed.state;
        next.agreed_reason = observed.close_reason;
        next.seen_state = observed.state;
        next.seen_reason = observed.close_reason;
        next.seen_at = at;
        next.pending_state = null;
        next.pending_reason = null;
        next.sync_state = 'agreed';
        next.synced_at = at;
        await store.land([syncWrite(row, next)]);
        return says('issue_unchanged', observed, id);
      }
      // Keep the owner's choice before sending it, so a lost answer is not
      // mistaken for no change.
      const reserved = syncValues(row);
      reserved.seen_state = observed.state;
      reserved.seen_reason = observed.close_reason;
      reserved.seen_at = at;
      reserved.pending_state = requested.state;
      reserved.pending_reason = requested.close_reason;
      reserved.sync_state = 'unknown';
      reserved.synced_at = at;
      const reservedLanding = await store.land([
        stillTrue('SELECT 1 FROM effects_github_issues WHERE matter = ? AND issue_node = ? AND (pending_state IS NULL OR pending_state = ?)', [id, row.issue_node!, requested.state]),
        syncWrite(row, reserved),
      ]);
      if (reservedLanding === 'clash') return says('issue_in_progress', { recoverable: true }, id);
      const answer = await github!.edit(pin as GitHubRepository, write.request);
      const doneAt = new Date().toISOString();
      if (answer.kind === 'edited') {
        const next = syncValues(row);
        next.agreed_state = answer.issue.state;
        next.agreed_reason = answer.issue.close_reason;
        next.seen_state = answer.issue.state;
        next.seen_reason = answer.issue.close_reason;
        next.seen_at = doneAt;
        next.pending_state = null;
        next.pending_reason = null;
        next.sync_state = 'agreed';
        next.synced_at = doneAt;
        const landed = await store.land([
          stillTrue('SELECT 1 FROM effects_github_issues WHERE matter = ? AND issue_node = ? AND pending_state = ?', [id, row.issue_node!, requested.state]),
          syncWrite(row, next),
        ]);
        if (landed === 'clash') return says('issue_unknown', { recoverable: true }, id);
        return says('issue_updated', { state: answer.issue.state, close_reason: answer.issue.close_reason }, id);
      }
      if (answer.kind === 'refused') {
        await store.land([{
          sql: "UPDATE effects_github_issues SET pending_state = NULL, pending_reason = NULL, sync_state = 'agreed', synced_at = ? WHERE matter = ? AND issue_node = ? AND pending_state = ?",
          values: [doneAt, id, row.issue_node, requested.state],
        }]);
        return says('issue_refused', {}, id);
      }
      if (answer.kind === 'unverified') return says('issue_unverified', {}, id);
      return says('issue_unknown', { recoverable: true }, id);
    },
    async github_issue_edit_details({ input }) {
      const id = String(input.matter);
      const title = typeof input.title === 'string' && typeof input.original_title === 'string';
      const description = typeof input.description === 'string' && typeof input.original_description === 'string';
      if (!isId(id) || input.confirm !== true || (!title && !description) ||
          title !== (input.title !== undefined || input.original_title !== undefined) ||
          description !== (input.description !== undefined || input.original_description !== undefined)) {
        return { answer: { result: 'invalid_input', description: 'Confirm the issue and include the original value for each edited field.' } };
      }
      const bound = await boundIssue(id);
      if (!isBound(bound)) return bound;
      const { row, pin } = bound;
      if (input.issue_id !== row.issue_node) return says('issue_unverified', {}, id);
      if (!github!.canWrite) return says('issue_sync_held', {}, id);
      const remote = await remoteIssue(pin, row);
      if (remote.kind === 'unverified') return says('issue_unverified', {}, id);
      if (remote.kind === 'stale') return markStale(row);
      const before = { ...remote.issue,
        title: title ? String(input.original_title) : remote.issue.title,
        description: description ? String(input.original_description) : remote.issue.description };
      const proposed = { ...(title ? { title: String(input.title) } : {}),
        ...(description ? { description: String(input.description) } : {}) };
      const write = issueWrite(pin, before, remote.issue, proposed);
      const details = { title: remote.issue.title, description: remote.issue.description };
      if (write.kind === 'refused') return write.reason === 'conflict'
        ? says('issue_conflict', { local: proposed, remote: details }, id)
        : { answer: { result: 'invalid_input', description: 'Check the issue title and description.' } };
      if (write.kind === 'unchanged') return says('issue_details_unchanged', { details }, id);

      const answer = await github!.edit(pin as GitHubRepository, write.request);
      if (answer.kind === 'edited') return says('issue_updated', { details: { title: answer.issue.title, description: answer.issue.description } }, id);
      if (answer.kind === 'refused') return says('issue_refused', {}, id);
      if (answer.kind === 'unverified') return says('issue_unverified', {}, id);
      return says('issue_details_unknown', { recoverable: true }, id);
    },
    async github_issue_member_choices({ input }) {
      const id = String(input.matter);
      const collection = input.collection as GitHubIssueMembers;
      const query = typeof input.query === 'string' ? input.query : '';
      const bound = await boundIssue(id);
      if (!isBound(bound)) return bound;
      const { row, pin } = bound;
      if (input.issue_id !== row.issue_node) return says('issue_unverified', {}, id);
      if (!github!.canWrite) return says('issue_sync_held', {}, id);
      const remote = await remoteIssue(pin, row);
      if (remote.kind === 'unverified') return says('issue_unverified', {}, id);
      if (remote.kind !== 'issue') return says('issue_member_unavailable', {}, id);
      const current = namedMembers(remote.issue, collection);
      if (input.action === 'remove') {
        if (remote.issue[collection].coverage !== 'complete') return says('issue_member_unavailable', {}, id);
        const members = current.filter(({ name }) => name.toLowerCase().includes(query.toLowerCase()));
        return says('issue_member_choices', { issue_id: row.issue_node, members, more: false }, id);
      }
      const choices = await github!.memberChoices(pin as GitHubRepository, collection, query);
      if (choices === null) return says('issue_member_unavailable', {}, id);
      const members = choices.members.filter(({ node }) => !current.some((member) => member.node === node));
      return says('issue_member_choices', { issue_id: row.issue_node, members, more: choices.more }, id);
    },
    async github_issue_change_member({ input }) {
      const id = String(input.matter);
      if (input.confirm !== true) return { answer: { result: 'invalid_input', description: 'Confirm the exact assignee or label change.' } };
      const collection = input.collection as GitHubIssueMembers;
      const action = input.action as 'add' | 'remove';
      const node = String(input.node);
      const name = String(input.name);
      const bound = await boundIssue(id);
      if (!isBound(bound)) return bound;
      const { row, pin } = bound;
      if (input.issue_id !== row.issue_node) return says('issue_unverified', {}, id);
      if (!github!.canWrite) return says('issue_sync_held', {}, id);
      const remote = await remoteIssue(pin, row);
      if (remote.kind === 'unverified') return says('issue_unverified', {}, id);
      if (remote.kind !== 'issue') return says('issue_member_unavailable', {}, id);
      const snapshot = await confirmMembers(pin, remote.issue, collection);
      if (snapshot === null) return says('issue_member_unavailable', {}, id);
      const current = namedMembers(snapshot, collection).find((one) => one.node === node);
      if (current !== undefined && current.name !== name) return says('issue_member_unavailable', {}, id);
      if (action === 'add' && current === undefined) {
        const choices = await github!.memberChoices(pin as GitHubRepository, collection, name);
        if (!choices?.members.some((one) => one.node === node && one.name === name)) return says('issue_member_unavailable', {}, id);
      }
      const member = collection === 'assignees' ? { node, login: name } : { node, name };
      const edit = { [collection]: action === 'add' ? { add: [member] } : { remove: [node] } };
      const work = issueWrite(pin, snapshot, snapshot, edit);
      if (work.kind === 'refused') return says('issue_member_unavailable', {}, id);
      if (work.kind === 'unchanged') return says('issue_member_unchanged', {}, id);
      const changed = await github!.changeMember(pin as GitHubRepository, snapshot.id, collection, action, node);
      if (changed === 'refused') return says('issue_refused', {}, id);
      if (changed === 'unverified') return says('issue_unverified', {}, id);
      if (changed === 'unknown') return says('issue_member_unknown', {}, id);
      const after = await remoteIssue(pin, row);
      if (after.kind !== 'issue') return says('issue_member_unknown', {}, id);
      const confirmed = await confirmMembers(pin, after.issue, collection);
      if (confirmed === null || namedMembers(confirmed, collection).some((one) => one.node === node) !== (action === 'add')) {
        return says('issue_member_unknown', {}, id);
      }
      return says('issue_updated', {}, id);
    },
    async github_issue_comment({ input, now }) {
      const id = String(input.matter);
      if (!isId(id) || input.confirm !== true || typeof input.body !== 'string' || input.body.trim() === '') {
        return { answer: { result: 'invalid_input', description: 'Choose one matter, write a comment, and confirm adding it.' } };
      }
      const bound = await boundIssue(id);
      if (!isBound(bound)) return bound;
      const { row, pin } = bound;
      const request = issueCommentRequest(pin, { type: 'issue', id: row.issue_node, repository: pin }, { issue: row.issue_node, body: input.body });
      if (request.kind !== 'comment') return { answer: { result: 'invalid_input', description: 'The comment must be plain text for this issue.' } };
      const requestId = String(input.request_id);
      const fingerprint = await fingerprintOf([id, request.request.body]);
      if (await reusedRequest(requestId, fingerprint)) return reused;
      if (!github!.canWrite) return says('issue_sync_held', {}, id);

      const [attempt] = await store.rows<AttemptRow>('SELECT * FROM effects_github_comment_attempts WHERE matter = ?', id);
      const recoverOnly = input.recover_only === true;
      if (recoverOnly && attempt?.body !== request.request.body) return says('comment_unknown', { recoverable: false }, id);
      if (attempt !== undefined) {
        const fresh = now.getTime() - Date.parse(attempt.at) < 60_000;
        if (attempt.state === 'sending' && fresh) return says('issue_in_progress', { recoverable: true }, id);
        const marker = attempt.recovery_marker;
        if (marker === null) return { answer: { result: 'comment_unknown', recoverable: false, legacy_pending: true,
          description: 'This older attempt has no recovery ID. Open GitHub to inspect its comments.' }, on: `matter:${id}` };
        let assembly = await commentAssembly(pin, row.issue_node!);
        if (assembly?.coverage === 'complete' && assembly.pages.length > 1) {
          const confirmed = confirmComments(pin, assembly, await github!.comments(pin as GitHubRepository, row.issue_node!));
          assembly = confirmed.kind === 'comments' ? confirmed : null;
        }
        if (assembly === null || !provable(assembly)) return markStale(row);
        const exact = markedComment(attempt.body, marker);
        const matches = assembly.comments.filter((comment) => comment.body === exact);
        if (matches.length > 1) return says('comment_ambiguous', {}, id);
        if (matches.length === 0) {
          // Nothing proves whether it landed, and a comment can take time to
          // appear. Keep the attempt, and send nothing else for this matter.
          return says('comment_unknown', { recoverable: true }, id);
        }
        const found = matches[0]!;
        await store.land([
          { sql: 'DELETE FROM effects_github_comment_attempts WHERE matter = ? AND request_id = ?', values: [id, attempt.request_id] },
          commentWrite(id, found, 'out', new Date().toISOString(), marker),
        ]);
        if (attempt.body === request.request.body) return says('comment_added', { comment_id: found.id, reconciled: true }, id);
        // The earlier words landed; this call carries different ones and goes on to add them.
      }
      if (recoverOnly) return says('comment_unknown', { recoverable: false }, id);

      const verified = await github!.issue(pin as GitHubRepository, row.number!);
      if (verified === null || verified.id !== row.issue_node) return says('issue_unverified', {}, id);
      const at = new Date(now).toISOString();
      const marker = crypto.randomUUID();
      const outbound = markedComment(request.request.body, marker);
      // One durable reservation, in one statement: the row it returns is the
      // only claim to send. A second claimant writes nothing and sends nothing.
      const claimed = await store.landOne<{ matter: string }>({
        sql: `INSERT INTO effects_github_comment_attempts (matter, body, request_id, state, at, known, recovery_marker)
          VALUES (?, ?, ?, 'sending', ?, '[]', ?) ON CONFLICT (matter) DO NOTHING RETURNING matter`,
        values: [id, request.request.body, requestId, at, marker],
      });
      if (claimed.length !== 1) return says('issue_in_progress', { recoverable: true }, id);
      const answer = await github!.comment(pin as GitHubRepository, row.issue_node!, outbound);
      const doneAt = new Date().toISOString();
      if (answer.kind === 'commented' && answer.comment.body === outbound) {
        await store.land([
          { sql: 'DELETE FROM effects_github_comment_attempts WHERE matter = ? AND request_id = ?', values: [id, requestId] },
          commentWrite(id, answer.comment, 'out', doneAt, marker),
        ]);
        return says('comment_added', { comment_id: answer.comment.id }, id);
      }
      if (answer.kind === 'refused') {
        await store.land([{ sql: 'DELETE FROM effects_github_comment_attempts WHERE matter = ? AND request_id = ?', values: [id, requestId] }]);
        return says('comment_refused', {}, id);
      }
      await store.land([{ sql: "UPDATE effects_github_comment_attempts SET state = 'uncertain' WHERE matter = ? AND request_id = ?", values: [id, requestId] }]);
      return says('comment_unknown', { recoverable: true }, id);
    },
  };
}
