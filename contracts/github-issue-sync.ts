import { hasFields, isRecord, isText } from './record-fields.ts';

// The pure check for one private repository's issues. It does not sign in,
// send, store, or decide that a Brief line is done. The caller passes the
// repository and the issue it already verified. The repository name rule is
// the one the GitHub connection already uses for that destination.

const REPOSITORY_NAME = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_.-]{1,100}$/;
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?(?:\[bot\])?$/;
const ISSUE_NUMBER_LIMIT = 2_147_483_647;
const CURSOR_LIMIT = 500;
const OBSERVATION_LIMIT = 200;

export const GITHUB_LABEL_NAME_LIMIT = 50;
export const GITHUB_ISSUE_STATES = ['open', 'closed'] as const;
export const GITHUB_STATE_REASONS = ['completed', 'not_planned', 'duplicate', 'reopened'] as const;
export const GITHUB_PAGE_COVERAGE = ['complete', 'partial', 'tail', 'gap', 'parent', 'repeated', 'failed', 'resumed'] as const;
export const GITHUB_REPOSITORY_FIELDS = ['repository', 'id', 'node'] as const;
export const GITHUB_ISSUE_FIELDS = ['id', 'number', 'title', 'description', 'url', 'state', 'close_reason', 'repository', 'assignees', 'labels'] as const;
const ISSUE_READ_FIELDS = ['kind', 'id', 'number', 'title', 'description', 'url', 'state', 'close_reason', 'repository', 'assignees', 'labels'] as const;
export const GITHUB_ISSUE_EDIT_FIELDS = ['title', 'description', 'assignees', 'labels', 'state'] as const;
export const GITHUB_COMMENT_FIELDS = ['id', 'body'] as const;
const MEMBER_PAGE_FIELDS = ['collection', 'type', 'repository', 'issue', 'requested', 'returned', 'has_next_page', 'values'] as const;
const COMMENT_PAGE_FIELDS = ['collection', 'type', 'repository', 'issue', 'requested', 'returned', 'has_next_page', 'comments'] as const;
const GITHUB_COLLECTIONS = ['assignees', 'labels', 'comments'] as const;
const FAILED_PAGE_FIELDS = ['issue', 'requested', 'failed'] as const;
const MEMBER_SET_FIELDS = ['coverage', 'values', 'pages'] as const;
const MEMBER_SET_OPTIONAL_FIELDS = ['coverage', 'values', 'pages', 'confirmed'] as const;
const COMMENT_ASSEMBLY_FIELDS = ['kind', 'repository', 'issue', 'coverage', 'comments', 'pages'] as const;
const COMMENT_ASSEMBLY_OPTIONAL_FIELDS = ['kind', 'repository', 'issue', 'coverage', 'comments', 'pages', 'confirmed'] as const;
const CONFIRMATION_FIELDS = ['assignees', 'labels'] as const;
const MEMBER_CHANGE_FIELDS = ['add', 'remove'] as const;

export type GitHubIssueState = (typeof GITHUB_ISSUE_STATES)[number];
export type GitHubStateReason = (typeof GITHUB_STATE_REASONS)[number];
export type GitHubCloseReason = Exclude<GitHubStateReason, 'reopened'>;
export type GitHubPageCoverage = (typeof GITHUB_PAGE_COVERAGE)[number];
export type GitHubRepositoryIdentity = { repository: string; id: number; node: string };
export type GitHubActor = { login: string; node: string };
export type GitHubLabel = { name: string; node: string };
// `coverage` and `values` are the display summary. `pages` is the opaque
// evidence a later clear, replacement, or absence walks again. For a
// multi-page collection, `confirmed` holds the flat normalized pages of a
// second independent complete read whose values match `pages`. Changing
// `coverage` does not make a partial read complete, and stored page entries
// stay `unknown` until a consumer or rewalk checks them.
export type GitHubMemberSet<T> = {
  coverage: GitHubPageCoverage;
  values: readonly T[];
  pages: readonly unknown[];
  confirmed?: readonly unknown[];
};
// Observed state on an issue snapshot.
export type GitHubIssueStateValue = { state: GitHubIssueState; close_reason: GitHubStateReason | null };
// Requested state intent in an edit. `closed` with `close_reason: null` is a
// plain close that requests only closed without overriding an observed reason.
export type GitHubIssueStateRequest =
  | { state: 'open'; close_reason: 'reopened' | null }
  | { state: 'closed'; close_reason: GitHubCloseReason | null };

// `id` is the issue node. `number` and `url` are how it is shown. Assignees
// and labels keep every node read. `coverage` is `complete` only for a
// contiguous walk from the start through a page that says it is the end.
// Description is the issue body and may be empty.
export type GitHubIssueSnapshot = {
  id: string;
  number: number;
  title: string;
  description: string;
  url: string;
  state: GitHubIssueState;
  close_reason: GitHubStateReason | null;
  repository: GitHubRepositoryIdentity;
  assignees: GitHubMemberSet<GitHubActor>;
  labels: GitHubMemberSet<GitHubLabel>;
};

export type GitHubIssueComment = { id: string; body: string };

export type GitHubIssueRead =
  | { kind: 'issue'; issue: GitHubIssueSnapshot; renamed: boolean; number_moved: boolean }
  | { kind: 'pull_request'; number: number; repository: GitHubRepositoryIdentity }
  | { kind: 'foreign_destination' }
  | { kind: 'stale_number'; held_id: string; found_id: string; number: number }
  | { kind: 'not_an_issue'; number: number }
  | { kind: 'gone'; id: string }
  | { kind: 'unavailable' };

export type GitHubMemberChange<T> = {
  add?: readonly T[];
  remove?: readonly string[];
};

export type GitHubMemberEdit<T> = readonly T[] | GitHubMemberChange<T>;

export type GitHubIssueEdit = {
  title?: string;
  description?: string;
  assignees?: GitHubMemberEdit<GitHubActor>;
  labels?: GitHubMemberEdit<GitHubLabel>;
  state?: GitHubIssueStateRequest;
};

export type GitHubIssueWrite = {
  repository: GitHubRepositoryIdentity;
  id: string;
  title?: string;
  body?: string;
  assigneeIds?: readonly string[];
  addAssigneeIds?: readonly string[];
  removeAssigneeIds?: readonly string[];
  labelIds?: readonly string[];
  addLabelIds?: readonly string[];
  removeLabelIds?: readonly string[];
  state?: GitHubIssueState;
  closeReason?: GitHubStateReason | null;
};

export type GitHubFieldDisposition<T> =
  | { kind: 'unchanged'; value?: T }
  | { kind: 'local'; value: T }
  | { kind: 'remote'; value: T }
  | { kind: 'echo'; value?: T }
  | { kind: 'conflict'; local: T; remote: T }
  | { kind: 'uncomparable' };

export type GitHubIssueComparison =
  | { kind: 'refused' }
  | { kind: 'identity'; identity: 'foreign' | 'stale_number' }
  | {
    kind: 'compared';
    id: string;
    identity: 'same' | 'renamed';
    number: 'same' | 'moved';
    title: GitHubFieldDisposition<string>;
    description: GitHubFieldDisposition<string>;
    assignees: GitHubFieldDisposition<readonly GitHubActor[]>;
    labels: GitHubFieldDisposition<readonly GitHubLabel[]>;
    state: GitHubFieldDisposition<GitHubIssueStateValue>;
  };

export type GitHubIssueWriteResult =
  | { kind: 'edit'; request: GitHubIssueWrite }
  | { kind: 'unchanged' }
  | { kind: 'refused'; reason: 'edit' | 'conflict' | 'uncomparable' | 'identity' };

export type GitHubIssueConfirmationInput = {
  assignees?: readonly unknown[];
  labels?: readonly unknown[];
};

export type GitHubIssueConfirmation =
  | { kind: 'confirmed'; issue: GitHubIssueSnapshot }
  | { kind: 'refused' };

export type GitHubIssueSubject = { type: 'issue'; id: string; repository: GitHubRepositoryIdentity };

export type GitHubCommentAssembly =
  | {
    kind: 'comments';
    repository: GitHubRepositoryIdentity;
    issue: string;
    coverage: GitHubPageCoverage;
    comments: readonly GitHubIssueComment[];
    pages: readonly unknown[];
    confirmed?: readonly unknown[];
  }
  | { kind: 'refused' };

export type GitHubCommentRequestResult =
  | { kind: 'comment'; request: { repository: GitHubRepositoryIdentity; issue: string; body: string } }
  | { kind: 'refused' };

function isRepositoryName(value: unknown): value is string {
  return typeof value === 'string' && REPOSITORY_NAME.test(value) && !/\/\.{1,2}$/.test(value);
}

function isNode(value: unknown): value is string {
  return isText(value);
}

function databaseId(value: unknown): number | null {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 1) return value;
  if (typeof value === 'string' && /^[1-9]\d*$/.test(value)) {
    const id = Number(value);
    if (Number.isSafeInteger(id) && String(id) === value) return id;
  }
  return null;
}

function isIssueNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= ISSUE_NUMBER_LIMIT;
}

function isCoverage(value: unknown): value is GitHubPageCoverage {
  return GITHUB_PAGE_COVERAGE.some((coverage) => coverage === value);
}

function controlsAllowed(value: string, breaks: boolean): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code === 9 || code === 10) {
      if (!breaks) return false;
      continue;
    }
    if (code < 32 || code === 127) return false;
  }
  return true;
}

function isTitle(value: unknown): value is string {
  return typeof value === 'string' && value.isWellFormed() && value.trim().length > 0 && controlsAllowed(value, false);
}

function normalizedBody(value: unknown, empty: boolean): string | null {
  if (typeof value !== 'string' || !value.isWellFormed()) return null;
  const text = value.replaceAll('\r\n', '\n').replaceAll('\r', '\n');
  if ((!empty && text.trim().length === 0) || !controlsAllowed(text, true)) return null;
  return text;
}

function isBody(value: unknown, empty: boolean): value is string {
  return typeof value === 'string' && value.isWellFormed() && (empty || value.trim().length > 0) && controlsAllowed(value, true);
}

function isLogin(value: unknown): value is string {
  return typeof value === 'string' && LOGIN.test(value);
}

function isLabelName(value: unknown): value is string {
  return typeof value === 'string' && value.isWellFormed() && value.length >= 1 && value.length <= GITHUB_LABEL_NAME_LIMIT &&
    value === value.trim() && controlsAllowed(value, false);
}

function issueUrl(repository: string, number: number): string {
  return `https://github.com/${repository}/issues/${number}`;
}

function stateRequest(state: unknown, closeReason: unknown): GitHubIssueStateRequest | null {
  if (state === 'open' && (closeReason === null || closeReason === 'reopened')) return { state, close_reason: closeReason };
  if (state === 'closed' && (closeReason === null || closeReason === 'completed' || closeReason === 'not_planned' || closeReason === 'duplicate')) {
    return { state, close_reason: closeReason };
  }
  return null;
}

function stateValue(state: unknown, closeReason: unknown): GitHubIssueStateValue | null {
  return stateRequest(state, closeReason);
}

function dataField(record: object, key: string): boolean {
  if (!Object.hasOwn(record, key)) return false;
  const descriptor = Object.getOwnPropertyDescriptor(record, key);
  return descriptor !== undefined && Object.hasOwn(descriptor, 'value');
}

function onlyFields(record: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Reflect.ownKeys(record).every((key) => typeof key === 'string' && allowed.includes(key) && dataField(record, key));
}

function cursorOf(value: unknown): string | null | undefined {
  if (value === null) return null;
  if (typeof value !== 'string' || value.length < 1 || value.length > CURSOR_LIMIT || !value.isWellFormed()) return undefined;
  if (/[\u0000-\u001f\u007f\s]/.test(value)) return undefined;
  return value;
}

function sameDestination(pin: GitHubRepositoryIdentity, repository: GitHubRepositoryIdentity): boolean {
  return pin.id === repository.id && pin.node === repository.node;
}

function copyRepository(repository: GitHubRepositoryIdentity): GitHubRepositoryIdentity {
  return { repository: repository.repository, id: repository.id, node: repository.node };
}

export function isGitHubRepository(value: unknown): value is GitHubRepositoryIdentity {
  if (!isRecord(value) || !hasFields(value, GITHUB_REPOSITORY_FIELDS) || !isRepositoryName(value.repository) || !isNode(value.node)) return false;
  const id = databaseId(value.id);
  return id !== null && value.id === id;
}

function readRepository(value: unknown): (GitHubRepositoryIdentity & { visibility: string }) | null {
  if (!isRecord(value) || !hasFields(value, ['repository', 'id', 'node', 'visibility']) || typeof value.visibility !== 'string') return null;
  const id = databaseId(value.id);
  if (!isRepositoryName(value.repository) || id === null || !isNode(value.node)) return null;
  return { repository: value.repository, id, node: value.node, visibility: value.visibility };
}

export function isGitHubActor(value: unknown): value is GitHubActor {
  return isRecord(value) && hasFields(value, ['login', 'node']) && isLogin(value.login) && isNode(value.node);
}

export function isGitHubLabel(value: unknown): value is GitHubLabel {
  return isRecord(value) && hasFields(value, ['name', 'node']) && isLabelName(value.name) && isNode(value.node);
}

function denseEntries(value: unknown): unknown[] | null {
  if (!Array.isArray(value)) return null;
  const entries: unknown[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, index);
    if (descriptor === undefined || !Object.hasOwn(descriptor, 'value')) return null;
    entries.push(descriptor.value);
  }
  return entries;
}

function memberSet<T extends { node: string }>(value: unknown, item: (value: unknown) => value is T): value is GitHubMemberSet<T> {
  if (!isRecord(value) || !onlyFields(value, MEMBER_SET_OPTIONAL_FIELDS)) return false;
  if (!MEMBER_SET_FIELDS.every((field) => dataField(value, field)) || !isCoverage(value.coverage)) return false;
  const values = denseEntries(value.values);
  const pages = denseEntries(value.pages);
  if (values === null || pages === null) return false;
  if (Object.hasOwn(value, 'confirmed') && denseEntries(value.confirmed) === null) return false;
  for (let index = 0; index < values.length; index += 1) {
    if (!item(values[index])) return false;
  }
  return true;
}

export function isGitHubIssueSnapshot(value: unknown): value is GitHubIssueSnapshot {
  if (!isRecord(value) || !hasFields(value, GITHUB_ISSUE_FIELDS)) return false;
  const repository = value.repository;
  const state = stateValue(value.state, value.close_reason);
  return isNode(value.id) && isIssueNumber(value.number) && isTitle(value.title) && isBody(value.description, true) &&
    isGitHubRepository(repository) && value.url === issueUrl(repository.repository, value.number) &&
    state !== null && memberSet(value.assignees, isGitHubActor) && memberSet(value.labels, isGitHubLabel);
}

export function isGitHubIssueComment(value: unknown): value is GitHubIssueComment {
  return isRecord(value) && hasFields(value, GITHUB_COMMENT_FIELDS) && isNode(value.id) && isBody(value.body, true);
}

function copyActor(actor: GitHubActor): GitHubActor {
  return { login: actor.login, node: actor.node };
}

function copyLabel(label: GitHubLabel): GitHubLabel {
  return { name: label.name, node: label.node };
}

function copyComment(comment: GitHubIssueComment): GitHubIssueComment {
  return { id: comment.id, body: comment.body };
}

function heldIdentity(held: unknown): { id: string; number: number } | null | 'invalid' {
  if (held === null) return null;
  if (!isRecord(held) || !hasFields(held, ['id', 'number']) || !isNode(held.id) || !isIssueNumber(held.number)) return 'invalid';
  return { id: held.id, number: held.number };
}

type GitHubCollection = (typeof GITHUB_COLLECTIONS)[number];
type Walk<T> = { coverage: GitHubPageCoverage; items: T[]; repository: GitHubRepositoryIdentity | null; pages: unknown[]; observation: string | null };

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isObservation(value: unknown): value is string {
  if (typeof value !== 'string' || value.length < 1 || value.length > OBSERVATION_LIMIT || !value.isWellFormed()) return false;
  return !/[\u0000-\u001f\u007f\s]/.test(value);
}

function distinctObservations(first: Walk<unknown>, second: Walk<unknown>): boolean {
  return first.observation !== null && second.observation !== null && first.observation !== second.observation;
}

function pageSubject(
  page: Record<string, unknown>,
  collection: GitHubCollection,
  source: GitHubRepositoryIdentity,
  issueId: string,
): 'match' | 'rejected' | 'failed' {
  if (!dataField(page, 'collection') || page.collection !== collection) return 'failed';
  if (!dataField(page, 'type') || !dataField(page, 'repository') || !dataField(page, 'issue')) return 'failed';
  if (!isNode(page.issue)) return 'failed';
  const pageRepo = isGitHubRepository(page.repository) ? page.repository : null;
  const observedRepo = pageRepo ?? readRepository(page.repository);
  if (observedRepo === null) return 'failed';
  if (page.type === 'pull_request') return 'rejected';
  if (page.type !== 'issue') return 'failed';
  if (!sameDestination(source, observedRepo) || page.issue !== issueId) return 'rejected';
  return pageRepo !== null ? 'match' : 'failed';
}

function pageData(page: Record<string, unknown>, fields: readonly string[]): boolean {
  const keys = Reflect.ownKeys(page);
  if (keys.some((key) => typeof key !== 'string' || (key !== 'total_count' && key !== 'observation' && !fields.includes(key)))) return false;
  if (!fields.every((field) => dataField(page, field))) return false;
  if (Object.hasOwn(page, 'total_count') && (!dataField(page, 'total_count') || !isCount(page.total_count))) return false;
  return !Object.hasOwn(page, 'observation') || (dataField(page, 'observation') && isObservation(page.observation));
}

function actorDispute(entry: unknown): string | null {
  return isRecord(entry) && hasFields(entry, ['disputed', 'node']) && entry.disputed === true && isNode(entry.node) ? entry.node : null;
}

function commentDispute(entry: unknown): string | null {
  return isRecord(entry) && hasFields(entry, ['disputed', 'id']) && entry.disputed === true && isNode(entry.id) ? entry.id : null;
}

function walkPages<T>(
  pages: unknown,
  issueId: string,
  listKey: 'values' | 'comments',
  readItem: (value: unknown) => T | null,
  copyItem: (item: T) => T,
  identity: (item: T) => string,
  same: (left: T, right: T) => boolean,
  source: GitHubRepositoryIdentity,
  collection: GitHubCollection,
  disputeOf: (entry: unknown) => string | null,
): Walk<T> | 'refused' {
  const rawPages = denseEntries(pages);
  if (rawPages === null) return 'refused';
  const items: T[] = [];
  const evidence: unknown[] = [];
  const seen = new Map<string, T>();
  const disputed = new Set<string>();
  const slots = new Map<string, { list: unknown[]; index: number }[]>();
  let repository: GitHubRepositoryIdentity | null = null;
  const requested = new Set<string | null>();
  const seenCursors = new Set<string>();
  let problem: GitHubPageCoverage | null = null;
  let previous: { returned: string | null; hasNext: boolean } | null = null;
  let startedAtHead = false;
  let saw = false;
  let lastHasNext = false;
  let expectedTotal: number | null = null;
  let maxContinuedCount: number | null = null;
  let walkObservation: string | null = null;
  let sawMissingObservation = false;
  const note = (coverage: GitHubPageCoverage) => {
    if (problem === null) problem = coverage;
  };
  const marker = (id: string) => (listKey === 'comments' ? { disputed: true, id } : { disputed: true, node: id });
  const drop = (id: string) => {
    seen.delete(id);
    disputed.add(id);
    const index = items.findIndex((kept) => identity(kept) === id);
    if (index >= 0) items.splice(index, 1);
    const recorded = slots.get(id);
    if (recorded !== undefined) {
      for (const slot of recorded) slot.list[slot.index] = marker(id);
      slots.delete(id);
    }
    if (problem === null || problem === 'repeated') problem = 'failed';
  };
  const markFailed = () => {
    evidence.push({ failed: true });
    note('failed');
  };

  for (let index = 0; index < rawPages.length; index += 1) {
    const page = rawPages[index];
    if (!isRecord(page)) {
      markFailed();
      break;
    }
    if (hasFields(page, ['rejected']) && page.rejected === true) {
      evidence.push({ rejected: true });
      note('parent');
      continue;
    }
    if ((hasFields(page, ['failed']) && page.failed === true) || hasFields(page, FAILED_PAGE_FIELDS)) {
      markFailed();
      break;
    }
    // 1. Page identity: reject proven off-subject pages before inspecting content or cursors.
    const subject = pageSubject(page, collection, source, issueId);
    if (subject === 'rejected') {
      evidence.push({ rejected: true });
      note('parent');
      continue;
    }
    if (subject === 'failed') {
      markFailed();
      break;
    }
    // 2. Content and cursors: require plain data descriptors and dense own-indexed entries.
    const fields = listKey === 'values' ? MEMBER_PAGE_FIELDS : COMMENT_PAGE_FIELDS;
    if (!pageData(page, fields)) {
      markFailed();
      break;
    }
    const asked = cursorOf(page.requested);
    const returned = cursorOf(page.returned);
    const rawList = denseEntries(page[listKey]);
    if (asked === undefined || returned === undefined || typeof page.has_next_page !== 'boolean' || rawList === null) {
      markFailed();
      break;
    }
    const pageRepository = page.repository as GitHubRepositoryIdentity;
    // 3. Progression and membership: enforce cursor continuity, advancement, and totals.
    if (requested.has(asked)) {
      evidence.push({ failed: true });
      note('repeated');
      break;
    }
    saw = true;
    lastHasNext = page.has_next_page;
    const storedEntries: unknown[] = [];
    for (let entryIndex = 0; entryIndex < rawList.length; entryIndex += 1) {
      const entry = rawList[entryIndex];
      const marked = disputeOf(entry);
      if (marked !== null) {
        drop(marked);
        storedEntries.push(marker(marked));
        continue;
      }
      const item = readItem(entry);
      if (item === null) {
        storedEntries.push({ failed: true });
        note('failed');
        continue;
      }
      const id = identity(item);
      if (disputed.has(id)) continue;
      const prior = seen.get(id);
      if (prior === undefined) {
        seen.set(id, item);
        items.push(copyItem(item));
        storedEntries.push(copyItem(item));
        slots.set(id, [{ list: storedEntries, index: storedEntries.length - 1 }]);
        continue;
      }
      if (!same(prior, item)) {
        drop(id);
        storedEntries.push(marker(id));
        continue;
      }
      storedEntries.push(copyItem(item));
      slots.get(id)?.push({ list: storedEntries, index: storedEntries.length - 1 });
      note('repeated');
    }
    const stored: Record<string, unknown> = {
      collection,
      type: 'issue',
      repository: copyRepository(pageRepository),
      issue: page.issue,
      requested: asked,
      returned,
      has_next_page: page.has_next_page,
      [listKey]: storedEntries,
    };
    if (Object.hasOwn(page, 'total_count')) stored.total_count = page.total_count;
    if (Object.hasOwn(page, 'observation') && isObservation(page.observation)) {
      stored.observation = page.observation;
      if (walkObservation === null) {
        if (sawMissingObservation) note('failed');
        else walkObservation = page.observation;
      } else if (walkObservation !== page.observation) {
        note('failed');
      }
    } else {
      sawMissingObservation = true;
      if (walkObservation !== null) note('failed');
    }
    evidence.push(stored);
    if (repository === null) repository = copyRepository(pageRepository);
    if (rawList.length === 0 && (previous !== null || asked !== null || page.has_next_page || returned !== null)) note('failed');
    if (page.has_next_page) {
      maxContinuedCount = maxContinuedCount === null ? items.length : Math.max(maxContinuedCount, items.length);
    }
    if (Object.hasOwn(page, 'total_count') && isCount(page.total_count)) {
      if (expectedTotal === null) expectedTotal = page.total_count;
      else if (expectedTotal !== page.total_count) note('failed');
    }
    if (expectedTotal !== null) {
      if (items.length > expectedTotal) note('failed');
      if (maxContinuedCount !== null && maxContinuedCount >= expectedTotal) note('failed');
    }
    requested.add(asked);
    if (asked !== null) seenCursors.add(asked);
    if (previous === null) startedAtHead = asked === null;
    else if (previous.hasNext !== true || previous.returned === null || previous.returned !== asked) note('gap');
    if (returned !== null) {
      if (seenCursors.has(returned)) note('failed');
      else seenCursors.add(returned);
    }
    if (page.has_next_page && returned === null) note('failed');
    previous = { returned, hasNext: page.has_next_page };
    if (page.has_next_page && returned === null) break;
  }

  if (problem === null && startedAtHead && !lastHasNext && expectedTotal !== null && items.length !== expectedTotal) note('failed');
  const finish = (coverage: GitHubPageCoverage) => ({
    coverage,
    items,
    repository,
    pages: evidence,
    observation: coverage === 'complete' ? walkObservation : null,
  });
  if (!saw) return finish(problem ?? 'partial');
  if (problem !== null) return finish(problem);
  if (!startedAtHead) return finish(lastHasNext ? 'resumed' : 'tail');
  if (lastHasNext) return finish('partial');
  return finish('complete');
}

function actorOf(value: unknown): GitHubActor | null {
  return isGitHubActor(value) ? copyActor(value) : null;
}

function labelOf(value: unknown): GitHubLabel | null {
  return isGitHubLabel(value) ? copyLabel(value) : null;
}

function commentOf(value: unknown): GitHubIssueComment | null {
  if (!isRecord(value) || !hasFields(value, GITHUB_COMMENT_FIELDS) || !isNode(value.id)) return null;
  const body = normalizedBody(value.body, true);
  return body === null ? null : { id: value.id, body };
}

function sameActor(left: GitHubActor, right: GitHubActor): boolean {
  return left.node === right.node && left.login === right.login;
}

function sameLabel(left: GitHubLabel, right: GitHubLabel): boolean {
  return left.node === right.node && left.name === right.name;
}

function snapshotFrom(payload: Record<string, unknown>, repository: GitHubRepositoryIdentity): GitHubIssueSnapshot | null {
  if (!isNode(payload.id) || !isIssueNumber(payload.number) || !isTitle(payload.title)) return null;
  const description = normalizedBody(payload.description, true);
  const state = stateValue(payload.state, payload.close_reason);
  if (description === null || state === null) return null;
  const assignees = walkPages(payload.assignees, payload.id, 'values', actorOf, copyActor, (actor) => actor.node, sameActor, repository, 'assignees', actorDispute);
  const labels = walkPages(payload.labels, payload.id, 'values', labelOf, copyLabel, (label) => label.node, sameLabel, repository, 'labels', actorDispute);
  if (assignees === 'refused' || labels === 'refused') return null;
  const issue: GitHubIssueSnapshot = {
    id: payload.id,
    number: payload.number,
    title: payload.title,
    description,
    url: issueUrl(repository.repository, payload.number),
    state: state.state,
    close_reason: state.close_reason,
    repository: copyRepository(repository),
    assignees: { coverage: assignees.coverage, values: assignees.items, pages: assignees.pages },
    labels: { coverage: labels.coverage, values: labels.items, pages: labels.pages },
  };
  return isGitHubIssueSnapshot(issue) && payload.url === issue.url ? issue : null;
}

// A read the connection has already normalized. A null or a lost response is
// unavailable: it is not an empty issue and it is not gone. `gone` is only the
// explicit signal the connection can defend. A number that belongs to a pull
// request, or to no issue, is neither. An unfinished page walk still keeps
// the members it did read.
export function readIssue(pin: unknown, held: unknown, payload: unknown): GitHubIssueRead {
  if (!isGitHubRepository(pin)) return { kind: 'unavailable' };
  const known = heldIdentity(held);
  if (known === 'invalid' || !isRecord(payload) || !dataField(payload, 'kind') || typeof payload.kind !== 'string') return { kind: 'unavailable' };
  if (payload.kind === 'unavailable') return { kind: 'unavailable' };
  if (payload.kind === 'gone') {
    if (!hasFields(payload, ['kind', 'id', 'repository']) || !isNode(payload.id) || known === null || known.id !== payload.id) return { kind: 'unavailable' };
    const observed = readRepository(payload.repository);
    if (observed === null || observed.visibility !== 'PRIVATE' || observed.id !== pin.id || observed.node !== pin.node) return { kind: 'unavailable' };
    return { kind: 'gone', id: payload.id };
  };
  if (payload.kind !== 'issue' && payload.kind !== 'pull_request' && payload.kind !== 'number_empty') return { kind: 'unavailable' };
  const fields: readonly string[] = payload.kind === 'issue' ? ISSUE_READ_FIELDS : ['kind', 'number', 'repository'];
  if (payload.kind !== 'issue' && !hasFields(payload, fields)) return { kind: 'unavailable' };
  if (payload.kind === 'issue' && !Reflect.ownKeys(payload).every((key) => typeof key === 'string' && fields.includes(key))) return { kind: 'unavailable' };
  if (!dataField(payload, 'repository') || !dataField(payload, 'number')) return { kind: 'unavailable' };
  const repository = readRepository(payload.repository);
  if (repository === null || !isIssueNumber(payload.number)) return { kind: 'unavailable' };
  const identity = { repository: repository.repository, id: repository.id, node: repository.node };
  if (identity.id !== pin.id || identity.node !== pin.node) return { kind: 'foreign_destination' };
  if (repository.visibility !== 'PRIVATE') return { kind: 'unavailable' };
  if (payload.kind === 'pull_request') {
    if (known !== null && known.number !== payload.number) return { kind: 'unavailable' };
    return { kind: 'pull_request', number: payload.number, repository: copyRepository(identity) };
  }
  if (payload.kind === 'number_empty') {
    if (known !== null && known.number !== payload.number) return { kind: 'unavailable' };
    return { kind: 'not_an_issue', number: payload.number };
  }
  if (!dataField(payload, 'id') || !dataField(payload, 'url')) return { kind: 'unavailable' };
  if (!isNode(payload.id) || payload.url !== issueUrl(identity.repository, payload.number)) return { kind: 'unavailable' };
  if (known !== null && known.id !== payload.id) {
    if (known.number !== payload.number) return { kind: 'unavailable' };
    return { kind: 'stale_number', held_id: known.id, found_id: payload.id, number: payload.number };
  }
  if (!hasFields(payload, ISSUE_READ_FIELDS)) return { kind: 'unavailable' };
  const issue = snapshotFrom(payload, identity);
  if (issue === null) return { kind: 'unavailable' };
  return {
    kind: 'issue',
    issue,
    renamed: pin.repository.toLowerCase() !== identity.repository.toLowerCase(),
    number_moved: known !== null && known.number !== issue.number,
  };
}

function confirmMemberSet<T extends { node: string }>(
  set: GitHubMemberSet<T>,
  secondPages: unknown,
  hasSecond: boolean,
  issueId: string,
  repository: GitHubRepositoryIdentity,
  collection: 'assignees' | 'labels',
  readItem: (value: unknown) => T | null,
  copyItem: (item: T) => T,
  same: (left: T, right: T) => boolean,
): GitHubMemberSet<T> | null {
  const first = walkPages(set.pages, issueId, 'values', readItem, copyItem, (item) => item.node, same, repository, collection, actorDispute);
  if (first === 'refused') return null;
  if (hasSecond) {
    if (first.coverage !== 'complete' || !sameListed(first.items, set.values, (item) => item.node, same)) return null;
    const second = walkPages(secondPages, issueId, 'values', readItem, copyItem, (item) => item.node, same, repository, collection, actorDispute);
    if (second === 'refused' || second.coverage !== 'complete') return null;
    if (!distinctObservations(first, second)) return null;
    if (!sameListed(second.items, first.items, (item) => item.node, same)) return null;
    return { coverage: 'complete', values: first.items, pages: first.pages, confirmed: second.pages };
  }
  const values = (denseEntries(set.values) as T[]).map(copyItem);
  const next: GitHubMemberSet<T> = { coverage: set.coverage, values, pages: first.pages };
  if (Object.hasOwn(set, 'confirmed')) {
    const existing = walkPages(set.confirmed, issueId, 'values', readItem, copyItem, (item) => item.node, same, repository, collection, actorDispute);
    if (existing === 'refused') return null;
    next.confirmed = existing.pages;
  }
  return next;
}

// Attaches a verified second independent observation to an issue snapshot's
// member collection(s). Returned evidence holds flat normalized page records
// that cannot nest recursively and is revalidated from plain JSON on use.
export function confirmIssue(pin: unknown, snapshot: unknown, confirmation: unknown): GitHubIssueConfirmation {
  if (!isGitHubRepository(pin) || !isGitHubIssueSnapshot(snapshot) || !sameDestination(pin, snapshot.repository)) {
    return { kind: 'refused' };
  }
  if (!isRecord(confirmation) || !onlyFields(confirmation, CONFIRMATION_FIELDS)) return { kind: 'refused' };
  const hasAssignees = dataField(confirmation, 'assignees');
  const hasLabels = dataField(confirmation, 'labels');
  if (!hasAssignees && !hasLabels) return { kind: 'refused' };
  const assignees = confirmMemberSet(
    snapshot.assignees,
    hasAssignees ? confirmation.assignees : undefined,
    hasAssignees,
    snapshot.id,
    snapshot.repository,
    'assignees',
    actorOf,
    copyActor,
    sameActor,
  );
  const labels = confirmMemberSet(
    snapshot.labels,
    hasLabels ? confirmation.labels : undefined,
    hasLabels,
    snapshot.id,
    snapshot.repository,
    'labels',
    labelOf,
    copyLabel,
    sameLabel,
  );
  if (assignees === null || labels === null) return { kind: 'refused' };
  const issue: GitHubIssueSnapshot = {
    id: snapshot.id,
    number: snapshot.number,
    title: snapshot.title,
    description: snapshot.description,
    url: snapshot.url,
    state: snapshot.state,
    close_reason: snapshot.close_reason,
    repository: copyRepository(snapshot.repository),
    assignees,
    labels,
  };
  return isGitHubIssueSnapshot(issue) ? { kind: 'confirmed', issue } : { kind: 'refused' };
}

export function assembleComments(pin: unknown, issue: unknown, pages: unknown): GitHubCommentAssembly {
  if (!isGitHubRepository(pin) || !isNode(issue)) return { kind: 'refused' };
  const listed = walkPages(pages, issue, 'comments', commentOf, copyComment, (comment) => comment.id, (left, right) => left.body === right.body, pin, 'comments', commentDispute);
  if (listed === 'refused') return { kind: 'refused' };
  return {
    kind: 'comments',
    repository: listed.repository === null ? copyRepository(pin) : copyRepository(listed.repository),
    issue,
    coverage: listed.coverage,
    comments: listed.items,
    pages: listed.pages,
  };
}

// Attaches a verified second independent observation to a comment assembly.
// Returned evidence holds flat normalized page records that cannot nest
// recursively and is revalidated from plain JSON on use.
export function confirmComments(pin: unknown, assembly: unknown, pages: unknown): GitHubCommentAssembly {
  if (!isGitHubRepository(pin)) return { kind: 'refused' };
  const observed = commentAssembly(assembly);
  if (observed === null || !sameDestination(pin, observed.repository)) return { kind: 'refused' };
  const first = walkPages(observed.pages, observed.issue, 'comments', commentOf, copyComment, (comment) => comment.id, (left, right) => left.body === right.body, pin, 'comments', commentDispute);
  if (first === 'refused' || first.coverage !== 'complete') return { kind: 'refused' };
  if (!sameListed(first.items, observed.comments, (comment) => comment.id, (left, right) => left.body === right.body)) return { kind: 'refused' };
  const second = walkPages(pages, observed.issue, 'comments', commentOf, copyComment, (comment) => comment.id, (left, right) => left.body === right.body, pin, 'comments', commentDispute);
  if (second === 'refused' || second.coverage !== 'complete') return { kind: 'refused' };
  if (!distinctObservations(first, second)) return { kind: 'refused' };
  if (!sameListed(second.items, first.items, (comment) => comment.id, (left, right) => left.body === right.body)) return { kind: 'refused' };
  return {
    kind: 'comments',
    repository: copyRepository(second.repository ?? first.repository ?? observed.repository),
    issue: observed.issue,
    coverage: 'complete',
    comments: first.items,
    pages: first.pages,
    confirmed: second.pages,
  };
}

function commentAssembly(value: unknown): {
  repository: GitHubRepositoryIdentity;
  issue: string;
  pages: readonly unknown[];
  confirmed?: readonly unknown[];
  comments: readonly GitHubIssueComment[];
} | null {
  if (!isRecord(value) || !onlyFields(value, COMMENT_ASSEMBLY_OPTIONAL_FIELDS)) return null;
  if (!COMMENT_ASSEMBLY_FIELDS.every((field) => dataField(value, field))) return null;
  if (value.kind !== 'comments' || !isGitHubRepository(value.repository) || !isNode(value.issue) || !isCoverage(value.coverage)) return null;
  const rawComments = denseEntries(value.comments);
  const rawPages = denseEntries(value.pages);
  if (rawComments === null || rawPages === null) return null;
  let rawConfirmed: unknown[] | undefined;
  if (Object.hasOwn(value, 'confirmed')) {
    const entries = denseEntries(value.confirmed);
    if (entries === null) return null;
    rawConfirmed = entries;
  }
  const seen = new Set<string>();
  const comments: GitHubIssueComment[] = [];
  for (let index = 0; index < rawComments.length; index += 1) {
    const entry = rawComments[index];
    if (!isGitHubIssueComment(entry) || seen.has(entry.id)) return null;
    seen.add(entry.id);
    comments.push(copyComment(entry));
  }
  return rawConfirmed === undefined
    ? { repository: copyRepository(value.repository), issue: value.issue, pages: rawPages, comments }
    : { repository: copyRepository(value.repository), issue: value.issue, pages: rawPages, confirmed: rawConfirmed, comments };
}

function sameListed<T>(walked: readonly T[], displayed: readonly T[], identity: (item: T) => string, same: (left: T, right: T) => boolean): boolean {
  const shownItems = denseEntries(displayed) as T[] | null;
  if (shownItems === null || walked.length !== shownItems.length) return false;
  const byId = new Map<string, T>();
  for (let index = 0; index < shownItems.length; index += 1) {
    const item = shownItems[index]!;
    const id = identity(item);
    if (byId.has(id)) return false;
    byId.set(id, item);
  }
  for (let index = 0; index < walked.length; index += 1) {
    const item = walked[index]!;
    const shown = byId.get(identity(item));
    if (shown === undefined || !same(shown, item)) return false;
  }
  return true;
}

// Absence is a list of ids only when both lists are complete walks for this
// same repository and issue, with a second confirming walk whenever a list
// spans multiple pages. A loose id, a partial walk, an unconfirmed multi-page
// walk, or another issue's list cannot show that a comment disappeared. The
// same words are not the same comment.
function completeComments(
  pages: readonly unknown[],
  confirmedPages: readonly unknown[] | undefined,
  issue: string,
  pin: GitHubRepositoryIdentity,
  displayed: readonly GitHubIssueComment[],
): readonly GitHubIssueComment[] | null {
  const walked = walkPages(pages, issue, 'comments', commentOf, copyComment, (comment) => comment.id, (left, right) => left.body === right.body, pin, 'comments', commentDispute);
  if (walked === 'refused' || walked.coverage !== 'complete') return null;
  if (!sameListed(walked.items, displayed, (comment) => comment.id, (left, right) => left.body === right.body)) return null;
  if (walked.pages.length > 1 || confirmedPages !== undefined) {
    if (confirmedPages === undefined) return null;
    const confirmed = walkPages(confirmedPages, issue, 'comments', commentOf, copyComment, (comment) => comment.id, (left, right) => left.body === right.body, pin, 'comments', commentDispute);
    if (confirmed === 'refused' || confirmed.coverage !== 'complete') return null;
    if (!distinctObservations(walked, confirmed)) return null;
    if (!sameListed(confirmed.items, walked.items, (comment) => comment.id, (left, right) => left.body === right.body)) return null;
  }
  return walked.items;
}

export function commentsAbsent(pin: unknown, issue: unknown, before: unknown, after: unknown): readonly string[] | 'unknown' | 'refused' {
  if (!isGitHubRepository(pin) || !isNode(issue)) return 'refused';
  const earlier = commentAssembly(before);
  const later = commentAssembly(after);
  if (earlier === null || later === null) return 'refused';
  if (earlier.issue !== issue || later.issue !== issue || !sameDestination(pin, earlier.repository) || !sameDestination(pin, later.repository)) return 'unknown';
  const beforeComments = completeComments(earlier.pages, earlier.confirmed, issue, pin, earlier.comments);
  const afterComments = completeComments(later.pages, later.confirmed, issue, pin, later.comments);
  if (beforeComments === null || afterComments === null) return 'unknown';
  const present = new Set(afterComments.map((comment) => comment.id));
  return beforeComments.map((comment) => comment.id).filter((id, index, ids) => !present.has(id) && ids.indexOf(id) === index);
}

function actorsOf(values: unknown): readonly GitHubActor[] | null {
  const entries = denseEntries(values);
  if (entries === null) return null;
  const seen = new Set<string>();
  const actors: GitHubActor[] = [];
  for (let index = 0; index < entries.length; index += 1) {
    const actor = actorOf(entries[index]);
    if (actor === null || seen.has(actor.node)) return null;
    seen.add(actor.node);
    actors.push(actor);
  }
  return actors;
}

function labelsOf(values: unknown): readonly GitHubLabel[] | null {
  const entries = denseEntries(values);
  if (entries === null) return null;
  const seen = new Set<string>();
  const labels: GitHubLabel[] = [];
  for (let index = 0; index < entries.length; index += 1) {
    const label = labelOf(entries[index]);
    if (label === null || seen.has(label.node)) return null;
    seen.add(label.node);
    labels.push(label);
  }
  return labels;
}

type ParsedMemberEdit<T> =
  | { kind: 'replace'; values: readonly T[] }
  | { kind: 'change'; add: readonly T[]; remove: readonly string[] };

type ParsedIssueEdit = {
  title?: string;
  description?: string;
  assignees?: ParsedMemberEdit<GitHubActor>;
  labels?: ParsedMemberEdit<GitHubLabel>;
  state?: GitHubIssueStateRequest;
};

function nodeIdsOf(values: unknown): readonly string[] | null {
  const entries = denseEntries(values);
  if (entries === null) return null;
  const seen = new Set<string>();
  const ids: string[] = [];
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    if (!isNode(entry) || seen.has(entry)) return null;
    seen.add(entry);
    ids.push(entry);
  }
  return ids;
}

function memberEditOf<T extends { node: string }>(
  value: unknown,
  readValues: (entries: unknown) => readonly T[] | null,
): ParsedMemberEdit<T> | null {
  if (Array.isArray(value)) {
    const values = readValues(value);
    return values === null ? null : { kind: 'replace', values };
  }
  if (!isRecord(value) || !onlyFields(value, MEMBER_CHANGE_FIELDS)) return null;
  const hasAdd = dataField(value, 'add');
  const hasRemove = dataField(value, 'remove');
  if (!hasAdd && !hasRemove) return null;
  const add = hasAdd ? readValues(value.add) : [];
  const remove = hasRemove ? nodeIdsOf(value.remove) : [];
  if (add === null || remove === null || (add.length === 0 && remove.length === 0)) return null;
  const added = new Set<string>();
  for (let index = 0; index < add.length; index += 1) added.add(add[index]!.node);
  for (let index = 0; index < remove.length; index += 1) {
    if (added.has(remove[index]!)) return null;
  }
  return { kind: 'change', add, remove };
}

function parseEdit(value: unknown): ParsedIssueEdit | null {
  if (!isRecord(value) || !onlyFields(value, GITHUB_ISSUE_EDIT_FIELDS)) return null;
  const edit: ParsedIssueEdit = {};
  if (dataField(value, 'title')) {
    if (!isTitle(value.title)) return null;
    edit.title = value.title;
  }
  if (dataField(value, 'description')) {
    const description = normalizedBody(value.description, true);
    if (description === null) return null;
    edit.description = description;
  }
  if (dataField(value, 'assignees')) {
    const assignees = memberEditOf(value.assignees, actorsOf);
    if (assignees === null) return null;
    edit.assignees = assignees;
  }
  if (dataField(value, 'labels')) {
    const labels = memberEditOf(value.labels, labelsOf);
    if (labels === null) return null;
    edit.labels = labels;
  }
  if (dataField(value, 'state')) {
    if (!isRecord(value.state) || !hasFields(value.state, ['state', 'close_reason'])) return null;
    const state = stateRequest(value.state.state, value.state.close_reason);
    if (state === null) return null;
    edit.state = state;
  }
  return edit;
}

function sameNodes(left: readonly { node: string }[], right: readonly { node: string }[]): boolean {
  const leftItems = denseEntries(left) as { node: string }[] | null;
  const rightItems = denseEntries(right) as { node: string }[] | null;
  if (leftItems === null || rightItems === null || leftItems.length !== rightItems.length) return false;
  const nodes = new Set<string>();
  for (let index = 0; index < leftItems.length; index += 1) nodes.add(leftItems[index]!.node);
  for (let index = 0; index < rightItems.length; index += 1) {
    if (!nodes.has(rightItems[index]!.node)) return false;
  }
  return true;
}

function compareValue<T>(present: boolean, proposed: T | undefined, original: T, remote: T, same: (left: T, right: T) => boolean, copy: (value: T) => T): GitHubFieldDisposition<T> {
  const remoteMoved = !same(remote, original);
  if (!present) return remoteMoved ? { kind: 'remote', value: copy(remote) } : { kind: 'unchanged' };
  const local = proposed as T;
  if (same(local, original)) return remoteMoved ? { kind: 'remote', value: copy(remote) } : { kind: 'unchanged' };
  if (same(local, remote)) return { kind: 'echo' };
  if (!remoteMoved) return { kind: 'local', value: copy(local) };
  return { kind: 'conflict', local: copy(local), remote: copy(remote) };
}

function completeMembers<T extends { node: string }>(
  set: GitHubMemberSet<T>,
  issueId: string,
  repository: GitHubRepositoryIdentity,
  collection: 'assignees' | 'labels',
  readItem: (value: unknown) => T | null,
  copyItem: (item: T) => T,
  same: (left: T, right: T) => boolean,
): readonly T[] | null {
  const walked = walkPages(set.pages, issueId, 'values', readItem, copyItem, (item) => item.node, same, repository, collection, actorDispute);
  if (walked === 'refused' || walked.coverage !== 'complete') return null;
  if (!sameListed(walked.items, set.values, (item) => item.node, same)) return null;
  const confirmedPages = Object.hasOwn(set, 'confirmed') ? set.confirmed : undefined;
  if (walked.pages.length > 1 || confirmedPages !== undefined) {
    if (confirmedPages === undefined) return null;
    const confirmed = walkPages(confirmedPages, issueId, 'values', readItem, copyItem, (item) => item.node, same, repository, collection, actorDispute);
    if (confirmed === 'refused' || confirmed.coverage !== 'complete') return null;
    if (!distinctObservations(walked, confirmed)) return null;
    if (!sameListed(confirmed.items, walked.items, (item) => item.node, same)) return null;
  }
  return walked.items;
}

type MemberDelta = { addIds: readonly string[]; removeIds: readonly string[] };
type MemberComparison<T> = {
  disposition: GitHubFieldDisposition<readonly T[]>;
  unchangedIntent: boolean;
  delta?: MemberDelta;
};

function compareMemberChange<T extends { node: string }>(
  change: { add: readonly T[]; remove: readonly string[] },
  earlier: readonly T[],
  later: readonly T[],
  copyItem: (item: T) => T,
): MemberComparison<T> {
  const earlierNodes = new Set<string>();
  for (let index = 0; index < earlier.length; index += 1) earlierNodes.add(earlier[index]!.node);
  const laterNodes = new Set<string>();
  for (let index = 0; index < later.length; index += 1) laterNodes.add(later[index]!.node);
  const removeNodes = new Set<string>(change.remove);

  const merged: T[] = [];
  for (let index = 0; index < later.length; index += 1) {
    const item = later[index]!;
    if (!removeNodes.has(item.node)) merged.push(copyItem(item));
  }
  for (let index = 0; index < change.add.length; index += 1) {
    const item = change.add[index]!;
    if (!laterNodes.has(item.node)) merged.push(copyItem(item));
  }

  const contested = change.add.some((item) => earlierNodes.has(item.node) && !laterNodes.has(item.node)) ||
    change.remove.some((id) => !earlierNodes.has(id) && laterNodes.has(id));
  if (contested) {
    return {
      disposition: { kind: 'conflict', local: merged, remote: later.map(copyItem) },
      unchangedIntent: false,
    };
  }

  const addIds: string[] = [];
  for (let index = 0; index < change.add.length; index += 1) {
    const id = change.add[index]!.node;
    if (!laterNodes.has(id)) addIds.push(id);
  }
  const removeIds: string[] = [];
  for (let index = 0; index < change.remove.length; index += 1) {
    const id = change.remove[index]!;
    if (laterNodes.has(id)) removeIds.push(id);
  }
  if (addIds.length === 0 && removeIds.length === 0) {
    const satisfiedOnOriginal = change.add.every((item) => earlierNodes.has(item.node)) &&
      change.remove.every((id) => !earlierNodes.has(id));
    if (satisfiedOnOriginal) {
      const remoteMoved = !sameNodes(later, earlier);
      return {
        disposition: remoteMoved ? { kind: 'remote', value: later.map(copyItem) } : { kind: 'unchanged', value: later.map(copyItem) },
        unchangedIntent: false,
      };
    }
    return {
      disposition: { kind: 'echo', value: later.map(copyItem) },
      unchangedIntent: false,
    };
  }
  return {
    disposition: { kind: 'local', value: merged },
    unchangedIntent: false,
    delta: { addIds, removeIds },
  };
}

function withLatestNames<T extends { node: string }>(
  values: readonly T[],
  later: readonly T[],
  copyItem: (item: T) => T,
): T[] {
  const current = new Map<string, T>();
  for (let index = 0; index < later.length; index += 1) current.set(later[index]!.node, later[index]!);
  return values.map((item) => copyItem(current.get(item.node) ?? item));
}

function compareMembers<T extends { node: string }>(
  present: boolean,
  proposed: ParsedMemberEdit<T> | undefined,
  original: GitHubMemberSet<T>,
  remote: GitHubMemberSet<T>,
  issueId: string,
  originalRepository: GitHubRepositoryIdentity,
  remoteRepository: GitHubRepositoryIdentity,
  collection: 'assignees' | 'labels',
  readItem: (value: unknown) => T | null,
  copyItem: (item: T) => T,
  same: (left: T, right: T) => boolean,
): MemberComparison<T> {
  const earlier = completeMembers(original, issueId, originalRepository, collection, readItem, copyItem, same);
  const unchangedIntent = present && earlier !== null && proposed !== undefined && proposed.kind === 'replace' && sameNodes(proposed.values, earlier);
  const later = completeMembers(remote, issueId, remoteRepository, collection, readItem, copyItem, same);
  if (earlier === null || later === null) return { disposition: { kind: 'uncomparable' }, unchangedIntent };
  if (present && proposed !== undefined && proposed.kind === 'change') {
    return compareMemberChange(proposed, earlier, later, copyItem);
  }
  const disposition = compareValue(present, proposed?.kind === 'replace' ? proposed.values : undefined, earlier, later, sameNodes, (values) => values.map(copyItem));
  if (disposition.kind === 'local') {
    return {
      disposition: { kind: 'local', value: withLatestNames(disposition.value, later, copyItem) },
      unchangedIntent,
    };
  }
  return { disposition, unchangedIntent };
}

function copyState(value: GitHubIssueStateValue): GitHubIssueStateValue {
  return { state: value.state, close_reason: value.close_reason };
}

function stateExact(left: GitHubIssueStateValue, right: GitHubIssueStateValue): boolean {
  return left.state === right.state && left.close_reason === right.close_reason;
}

function openObserved(value: GitHubIssueStateValue): boolean {
  return value.state === 'open' && (value.close_reason === null || value.close_reason === 'reopened');
}

function sameObserved(left: GitHubIssueStateValue, right: GitHubIssueStateValue): boolean {
  if (openObserved(left) && openObserved(right)) return true;
  return stateExact(left, right);
}

function satisfiesIntent(observed: GitHubIssueStateValue, intent: GitHubIssueStateRequest): boolean {
  if (intent.state === 'open') return openObserved(observed);
  if (intent.close_reason === null) return observed.state === 'closed';
  return observed.state === 'closed' && observed.close_reason === intent.close_reason;
}

function compareState(
  present: boolean,
  proposed: GitHubIssueStateRequest | undefined,
  original: GitHubIssueStateValue,
  remote: GitHubIssueStateValue,
): GitHubFieldDisposition<GitHubIssueStateValue> {
  const remoteMoved = !sameObserved(remote, original);
  if (!present) {
    return remoteMoved ? { kind: 'remote', value: copyState(remote) } : { kind: 'unchanged', value: copyState(remote) };
  }
  const intent = proposed as GitHubIssueStateRequest;
  if (satisfiesIntent(original, intent)) {
    return remoteMoved ? { kind: 'remote', value: copyState(remote) } : { kind: 'unchanged', value: copyState(remote) };
  }
  if (satisfiesIntent(remote, intent)) return { kind: 'echo', value: copyState(remote) };
  if (!remoteMoved) return { kind: 'local', value: copyState(intent) };
  return { kind: 'conflict', local: copyState(intent), remote: copyState(remote) };
}

type DetailedComparison = {
  comparison: GitHubIssueComparison;
  unchangedMembers: { assignees: boolean; labels: boolean };
  memberDeltas: { assignees?: MemberDelta; labels?: MemberDelta };
};

function compareDetailed(pin: unknown, original: unknown, remote: unknown, edit: ParsedIssueEdit | null): DetailedComparison {
  const none = { assignees: false, labels: false };
  const noDeltas: { assignees?: MemberDelta; labels?: MemberDelta } = {};
  if (!isGitHubRepository(pin) || !isGitHubIssueSnapshot(original) || !isGitHubIssueSnapshot(remote)) return { comparison: { kind: 'refused' }, unchangedMembers: none, memberDeltas: noDeltas };
  if (!sameDestination(pin, original.repository) || !sameDestination(pin, remote.repository)) return { comparison: { kind: 'identity', identity: 'foreign' }, unchangedMembers: none, memberDeltas: noDeltas };
  if (original.id !== remote.id) {
    return { comparison: original.number === remote.number ? { kind: 'identity', identity: 'stale_number' } : { kind: 'refused' }, unchangedMembers: none, memberDeltas: noDeltas };
  }
  if (edit === null) return { comparison: { kind: 'refused' }, unchangedMembers: none, memberDeltas: noDeltas };
  const originalState = { state: original.state, close_reason: original.close_reason };
  const remoteState = { state: remote.state, close_reason: remote.close_reason };
  const assignees = compareMembers(edit.assignees !== undefined, edit.assignees, original.assignees, remote.assignees, original.id, original.repository, remote.repository, 'assignees', actorOf, copyActor, sameActor);
  const labels = compareMembers(edit.labels !== undefined, edit.labels, original.labels, remote.labels, original.id, original.repository, remote.repository, 'labels', labelOf, copyLabel, sameLabel);
  const memberDeltas: { assignees?: MemberDelta; labels?: MemberDelta } = {};
  if (assignees.delta !== undefined) memberDeltas.assignees = assignees.delta;
  if (labels.delta !== undefined) memberDeltas.labels = labels.delta;
  return {
    comparison: {
      kind: 'compared',
      id: remote.id,
      identity: original.repository.repository.toLowerCase() === remote.repository.repository.toLowerCase() ? 'same' : 'renamed',
      number: original.number === remote.number ? 'same' : 'moved',
      title: compareValue(edit.title !== undefined, edit.title, original.title, remote.title, (left, right) => left === right, (value) => value),
      description: compareValue(edit.description !== undefined, edit.description, original.description, remote.description, (left, right) => left === right, (value) => value),
      assignees: assignees.disposition,
      labels: labels.disposition,
      state: compareState(edit.state !== undefined, edit.state, originalState, remoteState),
    },
    unchangedMembers: { assignees: assignees.unchangedIntent, labels: labels.unchangedIntent },
    memberDeltas,
  };
}

// Order is not a change for assignees or labels. The same node ids are the
// same set, and neither side's order replaces the other. A selection equal to
// the first read leaves a remote change alone. Member-level `{ add, remove }`
// intent affects only those node ids while preserving unrelated remote changes
// and current names. Both snapshots have to be the selected repository.
// Another destination returns no field values.
export function compareIssue(pin: unknown, original: unknown, remote: unknown, proposed: unknown): GitHubIssueComparison {
  return compareDetailed(pin, original, remote, parseEdit(proposed)).comparison;
}

function selected(edit: ParsedIssueEdit): readonly (keyof ParsedIssueEdit)[] {
  const names: (keyof ParsedIssueEdit)[] = [];
  if (edit.title !== undefined) names.push('title');
  if (edit.description !== undefined) names.push('description');
  if (edit.assignees !== undefined) names.push('assignees');
  if (edit.labels !== undefined) names.push('labels');
  if (edit.state !== undefined) names.push('state');
  return names;
}

// The request names the selected repository and the issue node, and only the
// fields that are solely local. A matching remote is not written again.
// Repeating the first-read value does not contest a remote change and does
// not block another field. A real disagreement or an unfinished set refuses
// the whole request, so one safe field cannot carry a contested one. Nothing
// here is a lock, a sign-in, or a client mutation id.
export function issueWrite(pin: unknown, original: unknown, remote: unknown, proposed: unknown): GitHubIssueWriteResult {
  if (!isGitHubRepository(pin)) return { kind: 'refused', reason: 'identity' };
  if (!isGitHubIssueSnapshot(original) || !isGitHubIssueSnapshot(remote)) return { kind: 'refused', reason: 'edit' };
  const edit = parseEdit(proposed);
  const { comparison: compared, unchangedMembers, memberDeltas } = compareDetailed(pin, original, remote, edit);
  if (compared.kind === 'identity' || original.id !== remote.id) return { kind: 'refused', reason: 'identity' };
  if (compared.kind !== 'compared' || edit === null) return { kind: 'refused', reason: 'edit' };
  const names = selected(edit);
  if (names.some((name) => compared[name].kind === 'conflict')) return { kind: 'refused', reason: 'conflict' };
  if (names.some((name) => compared[name].kind === 'uncomparable' && !(name === 'assignees' && unchangedMembers.assignees) && !(name === 'labels' && unchangedMembers.labels))) {
    return { kind: 'refused', reason: 'uncomparable' };
  }
  const request: GitHubIssueWrite = { repository: copyRepository(remote.repository), id: compared.id };
  let wrote = false;
  if (compared.title.kind === 'local' && edit.title !== undefined) {
    request.title = compared.title.value;
    wrote = true;
  }
  if (compared.description.kind === 'local' && edit.description !== undefined) {
    request.body = compared.description.value;
    wrote = true;
  }
  if (compared.assignees.kind === 'local' && edit.assignees !== undefined) {
    if (memberDeltas.assignees !== undefined) {
      if (memberDeltas.assignees.addIds.length > 0) request.addAssigneeIds = [...memberDeltas.assignees.addIds];
      if (memberDeltas.assignees.removeIds.length > 0) request.removeAssigneeIds = [...memberDeltas.assignees.removeIds];
    } else {
      request.assigneeIds = compared.assignees.value.map((actor) => actor.node);
    }
    wrote = true;
  }
  if (compared.labels.kind === 'local' && edit.labels !== undefined) {
    if (memberDeltas.labels !== undefined) {
      if (memberDeltas.labels.addIds.length > 0) request.addLabelIds = [...memberDeltas.labels.addIds];
      if (memberDeltas.labels.removeIds.length > 0) request.removeLabelIds = [...memberDeltas.labels.removeIds];
    } else {
      request.labelIds = compared.labels.value.map((label) => label.node);
    }
    wrote = true;
  }
  if (compared.state.kind === 'local' && edit.state !== undefined) {
    request.state = compared.state.value.state;
    request.closeReason = compared.state.value.close_reason;
    wrote = true;
  }
  return wrote ? { kind: 'edit', request } : { kind: 'unchanged' };
}

// Builds a comment for the selected issue. It does not sign in, and it does
// not decide that an id is an issue by the shape of the id. The caller names
// the type. A pull request, another repository, or a different issue is refused.
export function issueCommentRequest(pin: unknown, issue: unknown, request: unknown): GitHubCommentRequestResult {
  if (!isGitHubRepository(pin) || !isRecord(issue) || !hasFields(issue, ['type', 'id', 'repository'])) return { kind: 'refused' };
  if (issue.type !== 'issue' || !isNode(issue.id) || !isGitHubRepository(issue.repository) || !sameDestination(pin, issue.repository)) return { kind: 'refused' };
  if (!isRecord(request) || !hasFields(request, ['issue', 'body']) || request.issue !== issue.id) return { kind: 'refused' };
  const body = normalizedBody(request.body, false);
  if (body === null) return { kind: 'refused' };
  return { kind: 'comment', request: { repository: copyRepository(issue.repository), issue: issue.id, body } };
}
