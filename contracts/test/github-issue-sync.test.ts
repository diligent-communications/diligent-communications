import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  GITHUB_COMMENT_FIELDS,
  GITHUB_ISSUE_EDIT_FIELDS,
  GITHUB_ISSUE_FIELDS,
  GITHUB_ISSUE_STATES,
  GITHUB_LABEL_NAME_LIMIT,
  GITHUB_PAGE_COVERAGE,
  GITHUB_REPOSITORY_FIELDS,
  GITHUB_STATE_REASONS,
  assembleComments,
  commentsAbsent,
  compareIssue,
  confirmComments,
  confirmIssue,
  isGitHubIssueSnapshot,
  isGitHubRepository,
  issueCommentRequest,
  issueWrite,
  readIssue,
} from '../github-issue-sync.ts';
import type { GitHubIssueSnapshot, GitHubRepositoryIdentity } from '../github-issue-sync.ts';

const pin = { repository: 'northbank/repairs', id: 4815162342, node: 'R_northbank_repairs' };
const held = { id: 'I_side_door', number: 14 };
const joiner = { login: 'nb-joiner', node: 'U_nb_joiner' };
const lead = { login: 'nb-lead', node: 'U_nb_lead' };
const latch = { login: 'nb-latch', node: 'U_nb_latch' };
const bot = { login: 'nb-latch[bot]', node: 'U_nb_latch_bot' };
const repair = { name: 'repair', node: 'L_repair' };
const door = { name: 'side door', node: 'L_side_door' };
const description = [
  'The latch does not catch.',
  'It started after the rain.',
  'The voicemail says the side door still sticks, and this whole note stays.',
].join('\n');
const privateNote = 'Owner note: call the harbour office back.';
const rawText = 'Text from the job: the door sticks.';
const access = 'ghs_not_a_real_token';
const subject = { type: 'issue' as const, id: held.id, repository: pin };

function repository(name = pin.repository, id: number | string = pin.id, node = pin.node, visibility = 'PRIVATE') {
  return { repository: name, id, node, visibility };
}

function memberPage(issue: string, requested: string | null, returned: string | null, hasNext: boolean, values: unknown[], source = pin, collection: 'assignees' | 'labels' = 'assignees') {
  return { collection, type: 'issue' as const, repository: source, issue, requested, returned, has_next_page: hasNext, values };
}

function commentPage(issue: string, requested: string | null, returned: string | null, hasNext: boolean, comments: unknown[], source = pin) {
  return { collection: 'comments' as const, type: 'issue' as const, repository: source, issue, requested, returned, has_next_page: hasNext, comments };
}

function verifiedComments(issue: string, comments: { id: string; body: string }[]) {
  return assembleComments(pin, issue, [commentPage(issue, null, null, false, comments)]);
}

function people(values: unknown[], collection: 'assignees' | 'labels' = 'assignees') {
  return [memberPage(held.id, null, null, false, values, pin, collection)];
}

function observed<T extends Record<string, unknown>>(pages: readonly T[], observation: string): (T & { observation: string })[] {
  return pages.map((page) => ({ ...page, observation }));
}

function issuePayload(overrides: Record<string, unknown> = {}) {
  return {
    kind: 'issue',
    id: held.id,
    number: held.number,
    title: 'Latch on the side door',
    description,
    url: `https://github.com/${pin.repository}/issues/${held.number}`,
    state: 'open',
    close_reason: null,
    repository: repository(),
    assignees: observed([
      memberPage(held.id, null, 'assignees-1', true, [joiner, lead]),
      memberPage(held.id, 'assignees-1', null, false, [latch, bot]),
    ], 'obs-default-a1'),
    labels: [memberPage(held.id, null, null, false, [repair, door], pin, 'labels')],
    ...overrides,
  };
}

function read(payload: unknown, known: unknown = held) {
  return readIssue(pin, known, payload);
}

function issueOf(payload: unknown, known: unknown = null): GitHubIssueSnapshot {
  const result = read(payload, known);
  assert.equal(result.kind, 'issue');
  if (result.kind !== 'issue') throw new Error('expected an issue');
  return result.issue;
}

function confirmIssueOf(snapshot: GitHubIssueSnapshot, confirmation: { assignees?: readonly unknown[]; labels?: readonly unknown[] }, target = pin): GitHubIssueSnapshot {
  const result = confirmIssue(target, snapshot, confirmation);
  assert.equal(result.kind, 'confirmed');
  if (result.kind !== 'confirmed') throw new Error('expected confirmed issue');
  return result.issue;
}

function confirmCommentsOf(assembly: ReturnType<typeof assembleComments>, pages: readonly unknown[], target = pin) {
  const result = confirmComments(target, assembly, pages);
  assert.equal(result.kind, 'comments');
  if (result.kind !== 'comments') throw new Error('expected confirmed comments');
  return result;
}

function destination(repository: GitHubRepositoryIdentity) {
  return { repository: repository.repository, id: repository.id, node: repository.node };
}

test('a complete private issue keeps its identity, text, and every assignee and label', () => {
  const renamed = read(issuePayload({
    repository: repository('northbank/field-repairs'),
    url: 'https://github.com/northbank/field-repairs/issues/14',
  }));
  assert.equal(renamed.kind, 'issue');
  if (renamed.kind !== 'issue') return;
  assert.equal(renamed.renamed, true);
  assert.equal(renamed.number_moved, false);
  assert.equal(renamed.issue.repository.repository, 'northbank/field-repairs');
  assert.equal(renamed.issue.repository.id, pin.id);
  assert.equal(renamed.issue.repository.node, pin.node);
  assert.equal(renamed.issue.url, 'https://github.com/northbank/field-repairs/issues/14');
  assert.deepEqual(renamed.issue.assignees.values, [joiner, lead, latch, bot]);
  assert.equal(renamed.issue.assignees.coverage, 'complete');
  assert.deepEqual(renamed.issue.labels.values, [repair, door]);
  assert.equal(renamed.issue.description, description);
  assert.deepEqual([...GITHUB_ISSUE_FIELDS], Object.keys(renamed.issue));
  assert.deepEqual([...GITHUB_REPOSITORY_FIELDS], Object.keys(renamed.issue.repository));
  assert.deepEqual([...GITHUB_ISSUE_STATES], ['open', 'closed']);
  assert.deepEqual([...GITHUB_STATE_REASONS], ['completed', 'not_planned', 'duplicate', 'reopened']);
  assert.deepEqual([...GITHUB_PAGE_COVERAGE], ['complete', 'partial', 'tail', 'gap', 'parent', 'repeated', 'failed', 'resumed']);

  const spelling = read(issuePayload({
    repository: repository('Northbank/Repairs'),
    url: 'https://github.com/Northbank/Repairs/issues/14',
  }));
  assert.equal(spelling.kind, 'issue');
  if (spelling.kind === 'issue') assert.equal(spelling.renamed, false);

  const moved = read(issuePayload({
    number: 19,
    url: 'https://github.com/northbank/repairs/issues/19',
  }));
  assert.equal(moved.kind, 'issue');
  if (moved.kind === 'issue') {
    assert.equal(moved.number_moved, true);
    assert.equal(moved.issue.id, held.id);
    assert.equal(moved.issue.number, 19);
  }
  const unrelatedNumber = read(issuePayload({
    id: 'I_other_door',
    number: 19,
    url: 'https://github.com/northbank/repairs/issues/19',
    title: 'Other door at another number',
  }));
  assert.deepEqual(unrelatedNumber, { kind: 'unavailable' });
  assert.equal(JSON.stringify(unrelatedNumber).includes('I_other_door'), false);
  assert.equal(JSON.stringify(unrelatedNumber).includes('Other door'), false);

  const repeated = read(issuePayload({
    assignees: [
      memberPage(held.id, null, 'assignees-1', true, [joiner]),
      memberPage(held.id, 'assignees-1', null, false, [joiner, lead]),
    ],
  }));
  assert.equal(repeated.kind, 'issue');
  if (repeated.kind === 'issue') {
    assert.equal(repeated.issue.assignees.coverage, 'repeated');
    assert.deepEqual(repeated.issue.assignees.values, [joiner, lead]);
    assert.deepEqual(issueWrite(pin, renamed.issue, repeated.issue, { assignees: [] }), { kind: 'refused', reason: 'uncomparable' });
    assert.deepEqual(issueWrite(pin, renamed.issue, repeated.issue, { title: 'Latch inspected' }), {
      kind: 'edit', request: { repository: pin, id: held.id, title: 'Latch inspected' },
    });
  }

  const stringId = read(issuePayload({ repository: repository(pin.repository, String(pin.id)) }));
  assert.equal(stringId.kind, 'issue');
  if (stringId.kind === 'issue') assert.equal(stringId.issue.repository.id, pin.id);

  const windows = issueOf(issuePayload({ description: 'Checked.\r\nStill sticks.\rAnd this.' }));
  assert.equal(windows.description, 'Checked.\nStill sticks.\nAnd this.');
  assert.equal(read(issuePayload({ title: 'Side\rdoor' })).kind, 'unavailable');
});

test('a pull request, another destination, a stale number, and a missing number are not the issue', () => {
  assert.deepEqual(read({ kind: 'pull_request', number: 14, repository: repository() }), {
    kind: 'pull_request', number: 14, repository: { repository: pin.repository, id: pin.id, node: pin.node },
  });
  assert.equal(read({ kind: 'pull_request', number: 14, repository: repository(), title: 'Not an issue' }).kind, 'unavailable');

  const foreignTitle = 'This belongs to another repository and must not be kept.';
  const foreign = read(issuePayload({
    title: foreignTitle,
    repository: repository('cedar-mill/tasks', 7, 'R_cedar_mill'),
    url: 'https://github.com/cedar-mill/tasks/issues/14',
  }));
  assert.deepEqual(foreign, { kind: 'foreign_destination' });
  assert.equal(JSON.stringify(foreign).includes(foreignTitle), false);
  assert.equal(read({ kind: 'pull_request', number: 14, repository: repository(pin.repository, pin.id, 'R_other_node') }).kind, 'foreign_destination');
  assert.equal(read({ kind: 'number_empty', number: 14, repository: repository(pin.repository, 7, 'R_cedar_mill') }).kind, 'foreign_destination');

  assert.equal(read(issuePayload({ repository: repository(pin.repository, pin.id, pin.node, 'PUBLIC') })).kind, 'unavailable');
  assert.deepEqual(read({ kind: 'number_empty', number: 14, repository: repository() }), { kind: 'not_an_issue', number: 14 });
  const renamedRepo = { repository: 'northbank/field-repairs', id: pin.id, node: pin.node };
  const numberLookupTable: readonly { name: string; known: unknown; payload: unknown; expected: unknown }[] = [
    { name: 'held #14 + empty #19 -> unavailable', known: held, payload: { kind: 'number_empty', number: 19, repository: repository() }, expected: { kind: 'unavailable' } },
    { name: 'held #14 + PR #19 -> unavailable', known: held, payload: { kind: 'pull_request', number: 19, repository: repository() }, expected: { kind: 'unavailable' } },
    { name: 'held #14 + empty #14 renamed -> not_an_issue', known: held, payload: { kind: 'number_empty', number: 14, repository: repository(renamedRepo.repository) }, expected: { kind: 'not_an_issue', number: 14 } },
    { name: 'held #14 + PR #14 renamed -> pull_request', known: held, payload: { kind: 'pull_request', number: 14, repository: repository(renamedRepo.repository) }, expected: { kind: 'pull_request', number: 14, repository: renamedRepo } },
    { name: 'unheld + empty #19 -> not_an_issue', known: null, payload: { kind: 'number_empty', number: 19, repository: repository() }, expected: { kind: 'not_an_issue', number: 19 } },
    { name: 'unheld + PR #19 -> pull_request', known: null, payload: { kind: 'pull_request', number: 19, repository: repository() }, expected: { kind: 'pull_request', number: 19, repository: pin } },
    { name: 'held #14 + foreign empty #19 -> foreign_destination', known: held, payload: { kind: 'number_empty', number: 19, repository: repository('cedar-mill/tasks', 7, 'R_cedar_mill') }, expected: { kind: 'foreign_destination' } },
    { name: 'unheld + foreign PR #19 -> foreign_destination', known: null, payload: { kind: 'pull_request', number: 19, repository: repository('cedar-mill/tasks', 7, 'R_cedar_mill') }, expected: { kind: 'foreign_destination' } },
    { name: 'held #14 + public empty #14 -> unavailable', known: held, payload: { kind: 'number_empty', number: 14, repository: repository(pin.repository, pin.id, pin.node, 'PUBLIC') }, expected: { kind: 'unavailable' } },
    { name: 'unheld + public PR #19 -> unavailable', known: null, payload: { kind: 'pull_request', number: 19, repository: repository(pin.repository, pin.id, pin.node, 'PUBLIC') }, expected: { kind: 'unavailable' } },
  ];
  for (const row of numberLookupTable) {
    assert.deepEqual(read(row.payload, row.known), row.expected, row.name);
  }
  const movedVerified = read(issuePayload({ number: 19, url: `https://github.com/${pin.repository}/issues/19` }), held);
  assert.equal(movedVerified.kind, 'issue');
  if (movedVerified.kind === 'issue') {
    assert.equal(movedVerified.issue.id, held.id);
    assert.equal(movedVerified.issue.number, 19);
    assert.equal(movedVerified.number_moved, true);
  }
  assert.deepEqual(read(issuePayload({ id: 'I_other_door', title: 'A newer issue at the old number' })), {
    kind: 'stale_number', held_id: held.id, found_id: 'I_other_door', number: 14,
  });
  assert.equal(JSON.stringify(read(issuePayload({ id: 'I_other_door' }))).includes('newer'), false);

  const gonePayload = { kind: 'gone', id: held.id, repository: repository() };
  const gone = read(gonePayload);
  assert.deepEqual(gone, { kind: 'gone', id: held.id });
  assert.equal(JSON.stringify(gone).includes('assignees'), false);
  assert.equal(read({ kind: 'gone', id: 'I_other_door', repository: repository() }).kind, 'unavailable');
  assert.equal(read({ kind: 'gone', id: held.id, repository: repository(), token: access }).kind, 'unavailable');
  assert.equal(read({ kind: 'gone', id: held.id }).kind, 'unavailable');
  assert.equal(read({ kind: 'gone', number: held.number, repository: repository() }).kind, 'unavailable');
  assert.equal(readIssue(pin, null, gonePayload).kind, 'unavailable');
  assert.equal(readIssue({ repository: 'cedar-mill/tasks', id: 7, node: 'R_cedar_mill' }, held, gonePayload).kind, 'unavailable');
  assert.equal(read({ kind: 'gone', id: held.id, repository: repository('cedar-mill/tasks', 7, 'R_cedar_mill') }).kind, 'unavailable');
  assert.equal(read({ kind: 'gone', id: held.id, repository: repository(pin.repository, pin.id, pin.node, 'PUBLIC') }).kind, 'unavailable');
  const renamedGone = read({ kind: 'gone', id: held.id, repository: repository('northbank/field-repairs') });
  assert.deepEqual(renamedGone, { kind: 'gone', id: held.id });
  for (const payload of [null, { kind: 'unavailable' }, { kind: 'unavailable', token: access }, issuePayload({ token: access })]) {
    const result = read(payload);
    assert.equal(result.kind, 'unavailable');
    assert.equal(JSON.stringify(result).includes(access), false);
  }
  assert.equal(read(issuePayload(), { id: held.id, number: 14, matter: 'm-harbour-door' }).kind, 'unavailable');
  assert.equal(readIssue({ ...pin, token: access }, held, issuePayload()).kind, 'unavailable');
  assert.equal(read(issuePayload({ repository: repository('northbank/..') })).kind, 'unavailable');
  assert.equal(read(issuePayload({ state: 'open', close_reason: 'completed' })).kind, 'unavailable');
  assert.equal(read(issuePayload({ state: 'closed', close_reason: 'reopened' })).kind, 'unavailable');
  assert.equal(read(issuePayload({ state: 'CLOSED', close_reason: null })).kind, 'unavailable');
  assert.equal(read(issuePayload({ assignees: { values: [joiner], has_next_page: false } })).kind, 'unavailable');
});

test('only a head-to-tail walk is complete, and a partial walk keeps what it saw', () => {
  const partial = issueOf(issuePayload({
    assignees: [memberPage(held.id, null, 'assignees-1', true, [joiner])],
  }));
  assert.equal(partial.assignees.coverage, 'partial');
  assert.deepEqual(partial.assignees.values, [joiner]);

  const tail = issueOf(issuePayload({
    assignees: [memberPage(held.id, 'assignees-9', null, false, [lead])],
  }));
  assert.equal(tail.assignees.coverage, 'tail');
  assert.deepEqual(tail.assignees.values, [lead]);
  assert.equal(JSON.stringify(tail.assignees).includes('U_nb_joiner'), false);
  assert.deepEqual(issueWrite(pin, tail, tail, { assignees: [] }), { kind: 'refused', reason: 'uncomparable' });

  const resumed = issueOf(issuePayload({
    assignees: [memberPage(held.id, 'assignees-1', 'assignees-2', true, [lead])],
  }));
  assert.equal(resumed.assignees.coverage, 'resumed');
  assert.deepEqual(resumed.assignees.values, [lead]);

  const gap = issueOf(issuePayload({
    assignees: [
      memberPage(held.id, null, 'assignees-1', true, [joiner]),
      memberPage(held.id, 'assignees-9', null, false, [lead]),
    ],
  }));
  assert.equal(gap.assignees.coverage, 'gap');
  assert.deepEqual(gap.assignees.values, [joiner, lead]);

  const afterEnd = issueOf(issuePayload({
    assignees: [
      memberPage(held.id, null, null, false, [joiner]),
      memberPage(held.id, 'assignees-2', null, false, [lead]),
    ],
  }));
  assert.equal(afterEnd.assignees.coverage, 'gap');
  assert.deepEqual(afterEnd.assignees.values, [joiner, lead]);

  const noCursor = issueOf(issuePayload({
    assignees: [memberPage(held.id, null, null, true, [joiner])],
  }));
  assert.equal(noCursor.assignees.coverage, 'failed');
  assert.deepEqual(noCursor.assignees.values, [joiner]);

  const parented = issueOf(issuePayload({
    assignees: [memberPage('I_other_door', null, null, false, [joiner])],
  }));
  assert.equal(parented.assignees.coverage, 'parent');
  assert.deepEqual(parented.assignees.values, []);

  const repeatedPage = issueOf(issuePayload({
    assignees: [
      memberPage(held.id, null, 'assignees-1', true, [joiner]),
      memberPage(held.id, null, null, false, [lead]),
    ],
  }));
  assert.equal(repeatedPage.assignees.coverage, 'repeated');
  assert.deepEqual(repeatedPage.assignees.values, [joiner]);

  const failed = issueOf(issuePayload({
    assignees: [
      memberPage(held.id, null, 'assignees-1', true, [joiner]),
      { issue: held.id, requested: 'assignees-1', failed: true },
    ],
  }));
  assert.equal(failed.assignees.coverage, 'failed');
  assert.deepEqual(failed.assignees.values, [joiner]);

  const clash = issueOf(issuePayload({
    assignees: [memberPage(held.id, null, null, false, [joiner, { ...joiner, login: 'nb-other' }, lead])],
  }));
  assert.equal(clash.assignees.coverage, 'failed');
  assert.deepEqual(clash.assignees.values, [lead]);
  assert.equal(JSON.stringify(clash.assignees).includes('nb-other'), false);

  const unread = issueOf(issuePayload({ assignees: [] }));
  assert.equal(unread.assignees.coverage, 'partial');
  const none = issueOf(issuePayload({ assignees: [memberPage(held.id, null, null, false, [])] }));
  assert.equal(none.assignees.coverage, 'complete');
  assert.deepEqual(none.assignees.values, []);

  const longName = 'r'.repeat(GITHUB_LABEL_NAME_LIMIT);
  const long = issueOf(issuePayload({
    labels: [memberPage(held.id, null, null, false, [{ name: longName, node: 'L_long' }], pin, 'labels')],
  }));
  assert.equal(long.labels.coverage, 'complete');
  assert.equal(long.labels.values[0]?.name, longName);
  const tooLong = issueOf(issuePayload({
    labels: [memberPage(held.id, null, null, false, [{ name: `${longName}x`, node: 'L_too_long' }], pin, 'labels')],
  }));
  assert.equal(tooLong.labels.coverage, 'failed');
  assert.deepEqual(tooLong.labels.values, []);
  assert.equal(JSON.stringify(tooLong.labels).includes(`${longName}x`), false);

  const renamedAway = issueOf(issuePayload({
    assignees: [
      memberPage(held.id, null, 'next', true, [joiner]),
      memberPage('I_other_door', 'next', null, false, [{ login: 'nb-carpenter', node: joiner.node }]),
    ],
  }));
  assert.equal(renamedAway.assignees.coverage, 'parent');
  assert.deepEqual(renamedAway.assignees.values, [joiner]);
  assert.deepEqual(issueWrite(pin, renamedAway, renamedAway, { assignees: [] }), { kind: 'refused', reason: 'uncomparable' });

  const repeatedAway = issueOf(issuePayload({
    assignees: [
      memberPage(held.id, null, 'assignees-1', true, [joiner]),
      memberPage(held.id, null, null, false, [{ ...joiner, login: 'nb-other' }]),
    ],
  }));
  assert.equal(repeatedAway.assignees.coverage, 'repeated');
  assert.deepEqual(repeatedAway.assignees.values, [joiner]);

  const returned = issueOf(issuePayload({
    assignees: [memberPage(held.id, null, null, false, [joiner, { ...joiner, login: 'nb-other' }, joiner])],
  }));
  assert.equal(returned.assignees.coverage, 'failed');
  assert.deepEqual(returned.assignees.values, []);

  const across = issueOf(issuePayload({
    assignees: [
      memberPage(held.id, null, 'assignees-1', true, [joiner]),
      memberPage(held.id, 'assignees-1', 'assignees-2', true, [{ ...joiner, login: 'nb-other' }]),
      memberPage(held.id, 'assignees-2', null, false, [joiner, lead]),
    ],
  }));
  assert.equal(across.assignees.coverage, 'failed');
  assert.deepEqual(across.assignees.values, [lead]);

  const labelReturned = issueOf(issuePayload({
    labels: [memberPage(held.id, null, null, false, [repair, { ...repair, name: 'repair work' }, repair], pin, 'labels')],
  }));
  assert.equal(labelReturned.labels.coverage, 'failed');
  assert.deepEqual(labelReturned.labels.values, []);
});

test('comments stay on the selected issue, and only a full walk can say one is gone', () => {
  const long = `${'The latch was checked again. '.repeat(20)}End.`;
  const commentPages = (obs: string) => observed([
    commentPage(held.id, null, 'comments-1', true, [{ id: 'C_rain', body: description }]),
    commentPage(held.id, 'comments-1', null, false, [{ id: 'C_follow', body: long }]),
  ], obs);
  const pages = assembleComments(pin, held.id, commentPages('obs-c1'));
  assert.equal(pages.kind, 'comments');
  if (pages.kind === 'comments') {
    assert.deepEqual(pages.repository, pin);
    assert.equal(pages.issue, held.id);
    assert.equal(pages.coverage, 'complete');
    assert.deepEqual(pages.comments, [{ id: 'C_rain', body: description }, { id: 'C_follow', body: long }]);
    assert.equal(pages.pages.length, 2);
  }
  const earlier = verifiedComments(held.id, [
    { id: 'C_old', body: 'Earlier.' },
    { id: 'C_follow', body: 'Still here.' },
  ]);
  assert.equal(commentsAbsent(pin, held.id, earlier, pages), 'unknown');
  assert.deepEqual(confirmComments(pin, pages, commentPages('obs-c1')), { kind: 'refused' });
  const confirmedPages = confirmCommentsOf(pages, commentPages('obs-c2'));
  assert.deepEqual(commentsAbsent(pin, held.id, earlier, confirmedPages), ['C_old']);
  const overlappedComments = assembleComments(pin, held.id, [
    commentPage(held.id, null, 'comments-1', true, [{ id: 'C_rain', body: description }]),
    commentPage(held.id, 'comments-1', null, false, [
      { id: 'C_rain', body: description },
      { id: 'C_follow', body: long },
    ]),
  ]);
  assert.equal(overlappedComments.kind, 'comments');
  if (overlappedComments.kind === 'comments') {
    assert.equal(overlappedComments.coverage, 'repeated');
    assert.deepEqual(overlappedComments.comments, [{ id: 'C_rain', body: description }, { id: 'C_follow', body: long }]);
  }
  assert.equal(commentsAbsent(pin, held.id, earlier, overlappedComments), 'unknown');
  assert.equal(commentsAbsent(pin, held.id, [{ id: 'C_old' }], pages), 'refused');
  assert.deepEqual([...GITHUB_COMMENT_FIELDS], ['id', 'body']);

  const sameWords = assembleComments(pin, held.id, [
    commentPage(held.id, null, null, false, [
      { id: 'C_rain', body: 'Checked.' },
      { id: 'C_follow', body: 'Checked.' },
    ]),
  ]);
  assert.equal(sameWords.kind, 'comments');
  if (sameWords.kind === 'comments') assert.equal(sameWords.comments.length, 2);

  const short = assembleComments(pin, held.id, [
    commentPage(held.id, null, 'comments-1', true, [{ id: 'C_rain', body: description }]),
  ]);
  assert.equal(short.kind, 'comments');
  if (short.kind === 'comments') {
    assert.equal(short.coverage, 'partial');
    assert.equal(short.comments.length, 1);
  }
  assert.equal(commentsAbsent(pin, held.id, earlier, short), 'unknown');
  assert.equal(commentsAbsent(pin, held.id, short, pages), 'unknown');

  const tail = assembleComments(pin, held.id, [
    commentPage(held.id, 'comments-1', null, false, [{ id: 'C_last', body: 'Checked.' }]),
  ]);
  assert.equal(tail.kind, 'comments');
  if (tail.kind === 'comments') assert.equal(tail.coverage, 'tail');
  assert.equal(commentsAbsent(pin, held.id, earlier, tail), 'unknown');

  const unread = assembleComments(pin, held.id, []);
  assert.equal(unread.kind, 'comments');
  if (unread.kind === 'comments') assert.equal(unread.coverage, 'partial');
  assert.equal(commentsAbsent(pin, held.id, earlier, unread), 'unknown');

  const gap = assembleComments(pin, held.id, [
    commentPage(held.id, null, 'comments-1', true, [{ id: 'C_rain', body: 'First.' }]),
    commentPage(held.id, 'comments-9', null, false, [{ id: 'C_follow', body: 'Second.' }]),
  ]);
  assert.equal(gap.kind, 'comments');
  if (gap.kind === 'comments') {
    assert.equal(gap.coverage, 'gap');
    assert.deepEqual(gap.comments.map((comment) => comment.id), ['C_rain', 'C_follow']);
  }
  assert.equal(commentsAbsent(pin, held.id, earlier, gap), 'unknown');

  const resumed = assembleComments(pin, held.id, [
    commentPage(held.id, 'comments-1', 'comments-2', true, [{ id: 'C_mid', body: 'Middle.' }]),
  ]);
  assert.equal(resumed.kind, 'comments');
  if (resumed.kind === 'comments') assert.equal(resumed.coverage, 'resumed');

  const repeated = assembleComments(pin, held.id, [
    commentPage(held.id, null, 'comments-1', true, [{ id: 'C_rain', body: 'First.' }]),
    commentPage(held.id, null, null, false, [{ id: 'C_follow', body: 'Second.' }]),
  ]);
  assert.equal(repeated.kind, 'comments');
  if (repeated.kind === 'comments') {
    assert.equal(repeated.coverage, 'repeated');
    assert.deepEqual(repeated.comments.map((comment) => comment.id), ['C_rain']);
  }

  const failed = assembleComments(pin, held.id, [
    commentPage(held.id, null, 'comments-1', true, [{ id: 'C_rain', body: 'Kept.' }]),
    { issue: held.id, requested: 'comments-1', failed: true },
  ]);
  assert.equal(failed.kind, 'comments');
  if (failed.kind === 'comments') {
    assert.equal(failed.coverage, 'failed');
    assert.deepEqual(failed.comments, [{ id: 'C_rain', body: 'Kept.' }]);
  }

  const clash = assembleComments(pin, held.id, [
    commentPage(held.id, null, null, false, [{ id: 'C_rain', body: 'First.' }, { id: 'C_rain', body: 'Changed.' }]),
  ]);
  assert.equal(clash.kind, 'comments');
  if (clash.kind === 'comments') {
    assert.equal(clash.coverage, 'failed');
    assert.deepEqual(clash.comments, []);
  }
  assert.equal(JSON.stringify(clash).includes('Changed'), false);

  const damaged = assembleComments(pin, held.id, [
    commentPage(held.id, null, null, false, [{ id: 'C_rain', body: 'Kept.' }, { id: 'C_bad', body: 'Bad\u0007' }]),
  ]);
  assert.equal(damaged.kind, 'comments');
  if (damaged.kind === 'comments') {
    assert.equal(damaged.coverage, 'failed');
    assert.deepEqual(damaged.comments, [{ id: 'C_rain', body: 'Kept.' }]);
  }
  assert.equal(JSON.stringify(damaged).includes('Bad'), false);

  const otherIssue = assembleComments(pin, 'I_other_door', [
    commentPage('I_other_door', null, null, false, [{ id: 'C_other', body: 'Elsewhere.' }]),
  ]);
  assert.equal(otherIssue.kind, 'comments');
  if (otherIssue.kind === 'comments') assert.equal(otherIssue.coverage, 'complete');
  assert.equal(commentsAbsent(pin, held.id, earlier, otherIssue), 'unknown');
  assert.equal(commentsAbsent(pin, held.id, otherIssue, pages), 'unknown');
  assert.equal(JSON.stringify(commentsAbsent(pin, held.id, otherIssue, pages)).includes('C_other'), false);

  const otherPage = assembleComments(pin, held.id, [
    commentPage('I_other_door', null, null, false, [{ id: 'C_other', body: 'Elsewhere.' }]),
  ]);
  assert.equal(otherPage.kind, 'comments');
  if (otherPage.kind === 'comments') {
    assert.equal(otherPage.coverage, 'parent');
    assert.deepEqual(otherPage.comments, []);
  }

  const windows = assembleComments(pin, held.id, [
    commentPage(held.id, null, null, false, [{ id: 'C_rain', body: 'Checked.\r\nStill sticks.' }]),
  ]);
  assert.equal(windows.kind, 'comments');
  if (windows.kind === 'comments') {
    assert.deepEqual(windows.repository, pin);
    assert.equal(windows.issue, held.id);
    assert.equal(windows.coverage, 'complete');
    assert.deepEqual(windows.comments, [{ id: 'C_rain', body: 'Checked.\nStill sticks.' }]);
    assert.equal(windows.pages.length, 1);
  }

  const commentReturned = assembleComments(pin, held.id, [
    commentPage(held.id, null, null, false, [
      { id: 'C_latch', body: 'First.' },
      { id: 'C_latch', body: 'Changed.' },
      { id: 'C_latch', body: 'First.' },
    ]),
  ]);
  assert.equal(commentReturned.kind, 'comments');
  if (commentReturned.kind === 'comments') {
    assert.equal(commentReturned.coverage, 'failed');
    assert.deepEqual(commentReturned.comments, []);
  }
  const commentLater = assembleComments(pin, held.id, [
    commentPage(held.id, null, 'comments-1', true, [{ id: 'C_latch', body: 'First.' }]),
    commentPage(held.id, 'comments-1', 'comments-2', true, [{ id: 'C_latch', body: 'Changed.' }]),
    commentPage(held.id, 'comments-2', null, false, [
      { id: 'C_latch', body: 'First.' },
      { id: 'C_follow', body: 'Kept.' },
    ]),
  ]);
  assert.equal(commentLater.kind, 'comments');
  if (commentLater.kind === 'comments') {
    assert.equal(commentLater.coverage, 'failed');
    assert.deepEqual(commentLater.comments, [{ id: 'C_follow', body: 'Kept.' }]);
  }
  const foreignComment = assembleComments(pin, held.id, [
    commentPage(held.id, null, 'comments-1', true, [{ id: 'C_latch', body: 'First.' }]),
    commentPage('I_other_door', 'comments-1', null, false, [{ id: 'C_latch', body: 'Changed.' }]),
  ]);
  assert.equal(foreignComment.kind, 'comments');
  if (foreignComment.kind === 'comments') {
    assert.equal(foreignComment.coverage, 'parent');
    assert.deepEqual(foreignComment.comments, [{ id: 'C_latch', body: 'First.' }]);
  }

  assert.equal(assembleComments(pin, held.id, 'no').kind, 'refused');
  assert.equal(commentsAbsent(pin, held.id, [{ id: 'C_rain', body: 'extra' }], pages), 'refused');
  assert.equal(commentsAbsent({ ...pin, id: null }, held.id, earlier, pages), 'refused');
  assert.equal(commentsAbsent({ ...pin, node: 'R_cedar_mill' }, held.id, earlier, pages), 'unknown');
});

test('an edit names only the chosen fields, and a clear is explicit', () => {
  const unconfirmed = issueOf(issuePayload());
  const opened = { state: 'open' as const, close_reason: null };
  const closed = { state: 'closed' as const, close_reason: 'completed' as const };
  assert.deepEqual(issueWrite(pin, unconfirmed, unconfirmed, {
    title: 'Side door latch',
    description: '',
    assignees: [],
    labels: [],
    state: closed,
  }), { kind: 'refused', reason: 'uncomparable' });
  const original = confirmIssueOf(unconfirmed, {
    assignees: observed([
      memberPage(held.id, null, 'assignees-1', true, [joiner, lead]),
      memberPage(held.id, 'assignees-1', null, false, [latch, bot]),
    ], 'obs-default-a2'),
  });
  const write = issueWrite(pin, original, original, {
    title: 'Side door latch',
    description: '',
    assignees: [],
    labels: [],
    state: closed,
  });
  assert.deepEqual(write, {
    kind: 'edit',
    request: {
      repository: pin,
      id: held.id,
      title: 'Side door latch',
      body: '',
      assigneeIds: [],
      labelIds: [],
      state: 'closed',
      closeReason: 'completed',
    },
  });
  assert.equal(JSON.stringify(write).includes('clientMutationId'), false);
  assert.equal(JSON.stringify(write).includes(access), false);

  const refused = issueWrite(pin, original, original, {
    title: 'Side door latch',
    notes: privateNote,
    message: rawText,
    token: access,
    matter: 'm-harbour-door',
    done: true,
    comment: 'This is not a comment field.',
  });
  assert.deepEqual(refused, { kind: 'refused', reason: 'edit' });
  const encoded = JSON.stringify(refused);
  assert.equal(encoded.includes(privateNote), false);
  assert.equal(encoded.includes(rawText), false);
  assert.equal(encoded.includes(access), false);
  for (const word of ['notes', 'message', 'token', 'matter', 'done', 'comment', 'clientMutationId']) {
    assert.equal((GITHUB_ISSUE_EDIT_FIELDS as readonly string[]).includes(word), false, word);
  }
  assert.equal(issueWrite(pin, original, original, { title: '   ' }).kind, 'refused');
  assert.equal(issueWrite(pin, original, original, { title: 'Side\rdoor' }).kind, 'refused');
  assert.equal(issueWrite(pin, original, original, { state: { state: 'open', close_reason: 'completed' } }).kind, 'refused');
  assert.equal(issueWrite(pin, original, original, { state: opened }).kind, 'unchanged');
  assert.deepEqual(issueWrite(pin, original, original, { description: 'Checked.\r\nStill sticks.' }), {
    kind: 'edit',
    request: { repository: pin, id: held.id, body: 'Checked.\nStill sticks.' },
  });
  assert.deepEqual(issueCommentRequest(pin, subject, {
    issue: held.id,
    body: 'The latch still sticks.\nChecked after lunch.',
  }), {
    kind: 'comment',
    request: { repository: pin, issue: held.id, body: 'The latch still sticks.\nChecked after lunch.' },
  });
  assert.deepEqual(issueCommentRequest(pin, { ...subject, repository: { ...pin, repository: 'northbank/field-repairs' } }, {
    issue: held.id,
    body: 'Checked.\r\nStill sticks.',
  }), {
    kind: 'comment',
    request: {
      repository: { ...pin, repository: 'northbank/field-repairs' },
      issue: held.id,
      body: 'Checked.\nStill sticks.',
    },
  });
  const comment = issueCommentRequest(pin, subject, { issue: held.id, body: 'Checked.', notes: privateNote, token: access });
  assert.deepEqual(comment, { kind: 'refused' });
  assert.equal(JSON.stringify(comment).includes(privateNote), false);
  assert.equal(JSON.stringify(comment).includes('Checked.'), false);
  assert.equal(issueCommentRequest(pin, subject, { issue: held.id, body: '   ' }).kind, 'refused');

  const inheritedNote = 'Owner note — call the site office';
  const inherited = Object.assign(Object.create({
    description: inheritedNote,
    assignees: [],
    labels: [],
    state: { state: 'closed', close_reason: 'completed' },
  }), { title: 'Latch inspected' });
  const carried = issueWrite(pin, original, original, inherited);
  assert.deepEqual(carried, { kind: 'edit', request: { repository: pin, id: held.id, title: 'Latch inspected' } });
  assert.equal(JSON.stringify(carried).includes(inheritedNote), false);
  assert.equal(JSON.stringify(carried).includes('assigneeIds'), false);
  assert.equal(JSON.stringify(carried).includes('labelIds'), false);
  assert.equal(JSON.stringify(carried).includes('closeReason'), false);
  const inheritedCompared = compareIssue(pin, original, original, inherited);
  assert.equal(inheritedCompared.kind, 'compared');
  if (inheritedCompared.kind === 'compared') {
    assert.equal(inheritedCompared.description.kind, 'unchanged');
    assert.equal(inheritedCompared.assignees.kind, 'unchanged');
    assert.equal(inheritedCompared.labels.kind, 'unchanged');
    assert.equal(inheritedCompared.state.kind, 'unchanged');
  }
  assert.equal(JSON.stringify(inheritedCompared).includes(inheritedNote), false);
  const parsed = JSON.parse('{"title":"Latch inspected"}') as { title: string };
  assert.deepEqual(issueWrite(pin, original, original, parsed), {
    kind: 'edit', request: { repository: pin, id: held.id, title: 'Latch inspected' },
  });
  const explicit = JSON.parse('{"title":"Latch inspected","description":"Checked the strike."}') as { title: string; description: string };
  assert.deepEqual(issueWrite(pin, original, original, explicit), {
    kind: 'edit',
    request: { repository: pin, id: held.id, title: 'Latch inspected', body: 'Checked the strike.' },
  });
});

test('an edit and a comment stay on the selected repository and issue', () => {
  const original = issueOf(issuePayload());
  for (const id of [null, 0, -3]) {
    assert.equal(isGitHubRepository({ ...pin, id }), false);
    assert.equal(isGitHubIssueSnapshot({ ...original, repository: { ...pin, id } }), false);
  }
  assert.equal(isGitHubRepository({ ...pin, id: String(pin.id) }), false);
  const nulled = { ...original, repository: { ...pin, id: null } };
  const nulledWrite = issueWrite(pin, nulled, nulled, { title: 'Side door latch' });
  assert.deepEqual(nulledWrite, { kind: 'refused', reason: 'edit' });
  assert.equal(JSON.stringify(nulledWrite).includes('Side door latch'), false);
  assert.deepEqual(issueWrite({ ...pin, id: null }, original, original, { title: 'Side door latch' }), { kind: 'refused', reason: 'identity' });

  const transferred = {
    ...original,
    repository: { repository: 'cedar-mill/tasks', id: 7, node: 'R_cedar_mill' },
    url: 'https://github.com/cedar-mill/tasks/issues/14',
  };
  assert.equal(isGitHubIssueSnapshot(transferred), true);
  const cedarUpdate = 'Cedar Mill update for the side door.';
  const leaked = compareIssue(pin, transferred, { ...transferred, description: cedarUpdate }, { title: 'Other title' });
  assert.deepEqual(leaked, { kind: 'identity', identity: 'foreign' });
  assert.equal(JSON.stringify(leaked).includes(cedarUpdate), false);
  assert.equal(JSON.stringify(leaked).includes('Other title'), false);
  const cedarPin = { repository: 'cedar-mill/tasks', id: 7, node: 'R_cedar_mill' };
  assert.equal(compareIssue(cedarPin, transferred, transferred, { title: 'Other title' }).kind, 'compared');
  const wrongParent = issueWrite(pin, transferred, transferred, { title: 'Other title' });
  assert.deepEqual(wrongParent, { kind: 'refused', reason: 'identity' });
  assert.equal(JSON.stringify(wrongParent).includes('Other title'), false);

  const pullRequest = issueCommentRequest(
    pin,
    { type: 'pull_request', id: 'I_looks_like_issue', repository: pin },
    { issue: 'I_looks_like_issue', body: 'Checked.' },
  );
  assert.deepEqual(pullRequest, { kind: 'refused' });
  assert.equal(JSON.stringify(pullRequest).includes('Checked'), false);
  const prefixed = issueCommentRequest(
    pin,
    { type: 'pull_request', id: 'PR_side_door', repository: pin },
    { issue: 'PR_side_door', body: 'Checked.' },
  );
  assert.deepEqual(prefixed, { kind: 'refused' });
  const cedar = { repository: 'cedar-mill/tasks', id: 7, node: 'R_cedar_mill' };
  const foreignComment = issueCommentRequest(pin, { type: 'issue', id: held.id, repository: cedar }, { issue: held.id, body: 'Checked.' });
  assert.deepEqual(foreignComment, { kind: 'refused' });
  assert.equal(JSON.stringify(foreignComment).includes('Checked'), false);
  const otherIssue = issueCommentRequest(pin, subject, { issue: 'I_other_door', body: 'Checked.' });
  assert.deepEqual(otherIssue, { kind: 'refused' });
  assert.equal(JSON.stringify(otherIssue).includes('Checked'), false);
});

test('assignee and label pages stay on the selected repository', () => {
  const cedar = { repository: 'cedar-mill/tasks', id: 7, node: 'R_cedar_mill' };
  const renamed = { ...pin, repository: 'northbank/field-repairs' };
  const outsider = { login: 'cm-hand', node: 'U_cm_hand' };
  const foreignLabel = { name: 'cedar mark', node: 'L_cedar_mark' };
  const continued = issueOf(issuePayload({
    assignees: [
      memberPage(held.id, null, 'page-2', true, [joiner], renamed),
      memberPage(held.id, 'page-2', null, false, [outsider], cedar),
    ],
    labels: [
      memberPage(held.id, null, 'labels-2', true, [repair], renamed, 'labels'),
      memberPage(held.id, 'labels-2', null, false, [foreignLabel], cedar, 'labels'),
    ],
  }));
  assert.equal(continued.assignees.coverage, 'parent');
  assert.deepEqual(continued.assignees.values, [joiner]);
  assert.equal(continued.labels.coverage, 'parent');
  assert.deepEqual(continued.labels.values, [repair]);
  assert.equal(continued.repository.repository, pin.repository);
  const continuedText = JSON.stringify(continued);
  assert.equal(continuedText.includes(outsider.login), false);
  assert.equal(continuedText.includes(foreignLabel.name), false);
  assert.equal(continuedText.includes(cedar.repository), false);
  const replacement = issueWrite(pin, continued, continued, { assignees: [lead], labels: [door], title: 'Latch inspected' });
  assert.deepEqual(replacement, { kind: 'refused', reason: 'uncomparable' });
  assert.equal(JSON.stringify(replacement).includes('Latch inspected'), false);
  assert.deepEqual(issueWrite(pin, continued, continued, { assignees: [], labels: [] }), { kind: 'refused', reason: 'uncomparable' });

  const onlyForeign = issueOf(issuePayload({
    assignees: [memberPage(held.id, null, null, false, [outsider], cedar)],
    labels: [memberPage(held.id, null, null, false, [foreignLabel], cedar, 'labels')],
  }));
  assert.equal(onlyForeign.assignees.coverage, 'parent');
  assert.deepEqual(onlyForeign.assignees.values, []);
  assert.equal(onlyForeign.labels.coverage, 'parent');
  assert.deepEqual(onlyForeign.labels.values, []);
  assert.deepEqual(issueWrite(pin, onlyForeign, onlyForeign, { assignees: [] }), { kind: 'refused', reason: 'uncomparable' });
  const pullPage = { ...memberPage(held.id, 'page-2', null, false, [outsider]), type: 'pull_request' };
  const wrongType = issueOf(issuePayload({
    assignees: [memberPage(held.id, null, 'page-2', true, [joiner]), pullPage],
    labels: [memberPage(held.id, null, null, false, [repair], pin, 'labels')],
  }));
  assert.equal(wrongType.assignees.coverage, 'parent');
  assert.deepEqual(wrongType.assignees.values, [joiner]);
  assert.equal(JSON.stringify(wrongType).includes(outsider.login), false);
});

test('comparison keeps both sides of a real overlap and leaves a restored selection alone', () => {
  const original = issueOf(issuePayload({
    assignees: people([joiner, lead]),
    labels: people([repair], 'labels'),
  }));
  const remoteTitle = issueOf(issuePayload({
    title: 'Latch replaced',
    assignees: people([joiner, lead]),
    labels: people([repair], 'labels'),
  }));
  const echoed = issueOf(issuePayload({
    title: 'Side door latch',
    assignees: people([lead, joiner]),
    labels: people([repair], 'labels'),
  }));
  const remotePeople = issueOf(issuePayload({
    assignees: people([joiner, latch]),
    labels: people([repair], 'labels'),
  }));
  const remoteState = issueOf(issuePayload({
    state: 'closed',
    close_reason: 'not_planned',
    assignees: people([joiner, lead]),
    labels: people([repair], 'labels'),
  }));
  const cleared = issueOf(issuePayload({
    assignees: people([]),
    labels: people([repair], 'labels'),
  }));
  const partial = issueOf(issuePayload({
    assignees: [memberPage(held.id, null, 'assignees-1', true, [joiner])],
    labels: people([repair], 'labels'),
  }), held);

  assert.equal(compareIssue(pin, original, original, {}).kind, 'compared');
  const local = compareIssue(pin, original, original, { title: 'Side door latch' });
  assert.equal(local.kind, 'compared');
  if (local.kind === 'compared') assert.deepEqual(local.title, { kind: 'local', value: 'Side door latch' });
  assert.deepEqual(issueWrite(pin, original, original, { title: 'Side door latch' }), {
    kind: 'edit', request: { repository: pin, id: held.id, title: 'Side door latch' },
  });
  assert.deepEqual(issueWrite(pin, original, original, { assignees: [latch] }), {
    kind: 'edit', request: { repository: pin, id: held.id, assigneeIds: [latch.node] },
  });

  const remote = compareIssue(pin, original, remoteTitle, {});
  assert.equal(remote.kind, 'compared');
  if (remote.kind === 'compared') assert.deepEqual(remote.title, { kind: 'remote', value: 'Latch replaced' });
  assert.equal(issueWrite(pin, original, remoteTitle, {}).kind, 'unchanged');

  const echo = compareIssue(pin, original, echoed, { title: 'Side door latch', assignees: [lead, joiner] });
  assert.equal(echo.kind, 'compared');
  if (echo.kind === 'compared') {
    assert.equal(echo.title.kind, 'echo');
    assert.equal(echo.assignees.kind, 'unchanged');
  }
  assert.equal(issueWrite(pin, original, echoed, { title: 'Side door latch', assignees: [lead, joiner] }).kind, 'unchanged');

  const restored = compareIssue(pin, original, remotePeople, { assignees: [joiner, lead], title: 'Side door latch' });
  assert.equal(restored.kind, 'compared');
  if (restored.kind === 'compared') {
    assert.deepEqual(restored.assignees, { kind: 'remote', value: [joiner, latch] });
    assert.deepEqual(restored.title, { kind: 'local', value: 'Side door latch' });
  }
  assert.deepEqual(issueWrite(pin, original, remotePeople, { assignees: [lead, joiner], title: 'Side door latch' }), {
    kind: 'edit', request: { repository: pin, id: held.id, title: 'Side door latch' },
  });
  assert.equal(JSON.stringify(issueWrite(pin, original, remotePeople, { assignees: [joiner, lead] })).includes('assigneeIds'), false);

  const overlap = compareIssue(pin, original, remotePeople, { assignees: [lead], title: 'Side door latch' });
  assert.equal(overlap.kind, 'compared');
  if (overlap.kind === 'compared') {
    assert.deepEqual(overlap.assignees, {
      kind: 'conflict',
      local: [lead],
      remote: [joiner, latch],
    });
  }
  const refused = issueWrite(pin, original, remotePeople, { assignees: [joiner, bot], title: 'Side door latch' });
  assert.deepEqual(refused, { kind: 'refused', reason: 'conflict' });
  assert.equal(JSON.stringify(refused).includes('Side door latch'), false);
  const clearedAgainst = compareIssue(pin, original, remotePeople, { assignees: [] });
  assert.equal(clearedAgainst.kind, 'compared');
  if (clearedAgainst.kind === 'compared') {
    assert.deepEqual(clearedAgainst.assignees, { kind: 'conflict', local: [], remote: [joiner, latch] });
  }
  assert.deepEqual(issueWrite(pin, original, remotePeople, { assignees: [] }), { kind: 'refused', reason: 'conflict' });
  assert.equal(issueWrite(pin, original, cleared, { assignees: [] }).kind, 'unchanged');

  const states = compareIssue(pin, original, remoteState, { state: { state: 'closed', close_reason: 'completed' } });
  assert.equal(states.kind, 'compared');
  if (states.kind === 'compared') {
    assert.deepEqual(states.state, {
      kind: 'conflict',
      local: { state: 'closed', close_reason: 'completed' },
      remote: { state: 'closed', close_reason: 'not_planned' },
    });
  }
  const wasClosed = issueOf(issuePayload({
    state: 'closed',
    close_reason: 'completed',
    assignees: people([joiner, lead]),
    labels: people([repair], 'labels'),
  }));
  const nowOpen = issueOf(issuePayload({
    state: 'open',
    close_reason: 'reopened',
    assignees: people([joiner, lead]),
    labels: people([repair], 'labels'),
  }));
  const reopen = compareIssue(pin, wasClosed, nowOpen, { state: { state: 'open', close_reason: null }, title: 'Latch repaired' });
  assert.equal(reopen.kind, 'compared');
  if (reopen.kind === 'compared') {
    assert.deepEqual(reopen.state, { kind: 'echo', value: { state: 'open', close_reason: 'reopened' } });
    assert.deepEqual(reopen.title, { kind: 'local', value: 'Latch repaired' });
  }
  const reopenWrite = issueWrite(pin, wasClosed, nowOpen, { state: { state: 'open', close_reason: null }, title: 'Latch repaired' });
  assert.deepEqual(reopenWrite, { kind: 'edit', request: { repository: pin, id: held.id, title: 'Latch repaired' } });
  assert.equal(JSON.stringify(reopenWrite).includes('reopened'), false);
  assert.equal(JSON.stringify(reopenWrite).includes('"state"'), false);
  assert.deepEqual(issueWrite(pin, wasClosed, nowOpen, { title: 'Latch repaired' }), {
    kind: 'edit', request: { repository: pin, id: held.id, title: 'Latch repaired' },
  });
  assert.deepEqual(issueWrite(pin, wasClosed, original, { state: { state: 'open', close_reason: 'reopened' }, description: 'Done.' }), {
    kind: 'edit', request: { repository: pin, id: held.id, body: 'Done.' },
  });
  assert.deepEqual(issueWrite(pin, wasClosed, wasClosed, { state: { state: 'open', close_reason: null }, title: 'Latch repaired' }), {
    kind: 'edit',
    request: { repository: pin, id: held.id, title: 'Latch repaired', state: 'open', closeReason: null },
  });
  const reasonConflict = issueWrite(pin, wasClosed, remoteState, { state: { state: 'closed', close_reason: 'duplicate' }, title: 'Latch repaired' });
  assert.deepEqual(reasonConflict, { kind: 'refused', reason: 'conflict' });
  assert.equal(JSON.stringify(reasonConflict).includes('Latch repaired'), false);

  const unfinished = compareIssue(pin, original, partial, { assignees: [], title: 'Side door latch' });
  assert.equal(unfinished.kind, 'compared');
  if (unfinished.kind === 'compared') assert.equal(unfinished.assignees.kind, 'uncomparable');
  assert.deepEqual(issueWrite(pin, original, partial, { assignees: [] }), { kind: 'refused', reason: 'uncomparable' });
  assert.deepEqual(issueWrite(pin, original, partial, { title: 'Side door latch' }), {
    kind: 'edit', request: { repository: pin, id: held.id, title: 'Side door latch' },
  });
  const unchangedOnPartial = compareIssue(pin, original, partial, { title: 'Latch inspected', assignees: [lead, joiner] });
  assert.equal(unchangedOnPartial.kind, 'compared');
  if (unchangedOnPartial.kind === 'compared') {
    assert.equal(unchangedOnPartial.assignees.kind, 'uncomparable');
    assert.deepEqual(unchangedOnPartial.title, { kind: 'local', value: 'Latch inspected' });
  }
  assert.deepEqual(issueWrite(pin, original, partial, { title: 'Latch inspected', assignees: [lead, joiner] }), {
    kind: 'edit', request: { repository: pin, id: held.id, title: 'Latch inspected' },
  });
  assert.deepEqual(issueWrite(pin, original, partial, { assignees: [lead, joiner] }), { kind: 'unchanged' });
  assert.equal(JSON.stringify(issueWrite(pin, original, partial, { assignees: [] })).includes('U_nb_joiner'), false);
});

test('a renamed repository can still be edited, and the wrong issue or repository cannot', () => {
  const original = issueOf(issuePayload());
  const renamed = issueOf(issuePayload({
    repository: repository('northbank/field-repairs'),
    url: 'https://github.com/northbank/field-repairs/issues/14',
  }), null);
  const moved = issueOf(issuePayload({
    number: 19,
    url: 'https://github.com/northbank/repairs/issues/19',
  }), null);
  const reused = issueOf(issuePayload({
    id: 'I_other_door',
    number: held.number,
    url: `https://github.com/northbank/repairs/issues/${held.number}`,
    title: 'Reused number',
  }), null);
  const other = issueOf(issuePayload({
    id: 'I_other_door',
    number: 15,
    url: 'https://github.com/northbank/repairs/issues/15',
    title: 'Other door',
  }), null);
  const transferred = {
    ...original,
    repository: { repository: 'cedar-mill/tasks', id: 7, node: 'R_cedar_mill' },
    url: 'https://github.com/cedar-mill/tasks/issues/14',
  };
  assert.equal(isGitHubIssueSnapshot(transferred), true);
  assert.equal(isGitHubIssueSnapshot({ ...original, notes: privateNote }), false);
  assert.equal(isGitHubIssueSnapshot({ ...original, description: description.slice(0, 40) }), true);

  const sameIssue = compareIssue(pin, original, renamed, { description: '' });
  assert.equal(sameIssue.kind, 'compared');
  if (sameIssue.kind === 'compared') assert.equal(sameIssue.identity, 'renamed');
  assert.deepEqual(issueWrite(pin, original, renamed, { description: '' }), {
    kind: 'edit', request: { repository: destination(renamed.repository), id: held.id, body: '' },
  });

  const numberMoved = compareIssue(pin, original, moved, { title: 'Side door latch' });
  assert.equal(numberMoved.kind, 'compared');
  if (numberMoved.kind === 'compared') assert.equal(numberMoved.number, 'moved');
  const movedWrite = issueWrite(pin, original, moved, { title: 'Side door latch' });
  assert.deepEqual(movedWrite, { kind: 'edit', request: { repository: pin, id: held.id, title: 'Side door latch' } });
  assert.equal(JSON.stringify(movedWrite).includes('"number"'), false);

  assert.deepEqual(compareIssue(pin, original, reused, { title: 'Side door latch' }), { kind: 'identity', identity: 'stale_number' });
  assert.deepEqual(compareIssue(pin, original, other, { title: 'Side door latch' }), { kind: 'refused' });
  assert.deepEqual(compareIssue(pin, original, transferred, { title: 'Side door latch' }), { kind: 'identity', identity: 'foreign' });
  assert.deepEqual(issueWrite(pin, original, reused, { title: 'Side door latch' }), { kind: 'refused', reason: 'identity' });
  assert.deepEqual(issueWrite(pin, original, other, { title: 'Side door latch' }), { kind: 'refused', reason: 'identity' });
  assert.deepEqual(issueWrite(pin, original, transferred, { title: 'Side door latch' }), { kind: 'refused', reason: 'identity' });
  const closed = issueOf(issuePayload({ state: 'closed', close_reason: 'duplicate' }));
  assert.equal(closed.state, 'closed');
  assert.equal(closed.close_reason, 'duplicate');
  const reopened = issueOf(issuePayload({ state: 'open', close_reason: 'reopened' }));
  assert.equal(reopened.close_reason, 'reopened');
});

test('a padded node stays opaque across read, comparison, edit, and comment', () => {
  const issueId = 'MDU6SXNzdWU0Mg==';
  const repoNode = 'MDQ6UmVwb3NpdG9yeQ==';
  const actorNode = 'MDQ6VXNlcjE=';
  const labelNode = 'TEFiZWw=';
  const commentId = 'Q29tbWVudDE=';
  const paddedPin = { repository: pin.repository, id: pin.id, node: repoNode };
  const actor = { login: 'nb-joiner', node: actorNode };
  const label = { name: 'repair', node: labelNode };
  const payload = issuePayload({
    id: issueId,
    repository: repository(pin.repository, pin.id, repoNode),
    assignees: [memberPage(issueId, null, null, false, [actor], paddedPin)],
    labels: [memberPage(issueId, null, null, false, [label], paddedPin, 'labels')],
  });
  const read = readIssue(paddedPin, { id: issueId, number: held.number }, payload);
  assert.equal(read.kind, 'issue');
  if (read.kind !== 'issue') return;
  assert.equal(read.issue.id, issueId);
  assert.equal(read.issue.repository.node, repoNode);
  assert.equal(read.issue.assignees.values[0]?.node, actorNode);
  assert.equal(read.issue.labels.values[0]?.node, labelNode);
  assert.equal(readIssue(paddedPin, null, payload).kind, 'issue');
  const stale = readIssue(paddedPin, { id: 'MDU6SXNzdWU0Mg=', number: held.number }, payload);
  assert.equal(stale.kind, 'stale_number');
  if (stale.kind === 'stale_number') {
    assert.equal(stale.held_id, 'MDU6SXNzdWU0Mg=');
    assert.equal(stale.found_id, issueId);
  }
  assert.equal(readIssue(paddedPin, { id: issueId, number: held.number }, { ...payload, id: '' }).kind, 'unavailable');
  assert.equal(compareIssue(paddedPin, read.issue, read.issue, { title: 'Latch repaired' }).kind, 'compared');
  assert.deepEqual(issueWrite(paddedPin, read.issue, read.issue, { title: 'Latch repaired' }), {
    kind: 'edit', request: { repository: paddedPin, id: issueId, title: 'Latch repaired' },
  });
  assert.deepEqual(issueWrite(paddedPin, read.issue, read.issue, { title: 'Latch repaired', notes: privateNote }), { kind: 'refused', reason: 'edit' });
  assert.deepEqual(issueCommentRequest(paddedPin, { type: 'issue', id: issueId, repository: paddedPin }, { issue: issueId, body: 'Checked.' }), {
    kind: 'comment', request: { repository: paddedPin, issue: issueId, body: 'Checked.' },
  });
  assert.equal(issueCommentRequest(paddedPin, { type: 'pull_request', id: issueId, repository: paddedPin }, { issue: issueId, body: 'Checked.' }).kind, 'refused');
  assert.equal(issueWrite({ ...paddedPin, node: pin.node }, read.issue, read.issue, { title: 'Latch repaired' }).kind, 'refused');
  const comments = assembleComments(paddedPin, issueId, [
    commentPage(issueId, null, null, false, [{ id: commentId, body: 'Checked.' }], paddedPin),
  ]);
  assert.equal(comments.kind, 'comments');
  if (comments.kind === 'comments') {
    assert.deepEqual(comments.repository, paddedPin);
    assert.equal(comments.issue, issueId);
    assert.equal(comments.coverage, 'complete');
    assert.equal(comments.comments[0]?.id, commentId);
  }

  // Opaque baseline-accepted IDs outside the old base64 alphabet (dotted and >200 chars) work identically.
  for (const variant of [
    {
      issue: 'I.side-door',
      wrongCase: 'I.Side-Door',
      repo: 'R.northbank.repairs',
      actor: 'U.nb.joiner',
      label: 'L.side.door',
      comment: 'IC.comment.1',
    },
    {
      issue: `I_${'a'.repeat(240)}`,
      wrongCase: `I_${'A'.repeat(240)}`,
      repo: `R_${'b'.repeat(240)}`,
      actor: `U_${'c'.repeat(240)}`,
      label: `L_${'d'.repeat(240)}`,
      comment: `IC_${'e'.repeat(240)}`,
    },
  ]) {
    const opaquePin = { repository: pin.repository, id: pin.id, node: variant.repo };
    const opaqueActor = { login: 'nb-joiner', node: variant.actor };
    const opaqueLabel = { name: 'repair', node: variant.label };
    const opaquePayload = issuePayload({
      id: variant.issue,
      repository: repository(pin.repository, pin.id, variant.repo),
      assignees: [memberPage(variant.issue, null, null, false, [opaqueActor], opaquePin)],
      labels: [memberPage(variant.issue, null, null, false, [opaqueLabel], opaquePin, 'labels')],
    });
    const opaqueRead = readIssue(opaquePin, { id: variant.issue, number: held.number }, opaquePayload);
    assert.equal(opaqueRead.kind, 'issue');
    if (opaqueRead.kind !== 'issue') return;
    assert.equal(opaqueRead.issue.id, variant.issue);
    assert.equal(opaqueRead.issue.repository.node, variant.repo);
    assert.equal(opaqueRead.issue.assignees.values[0]?.node, variant.actor);
    assert.equal(opaqueRead.issue.labels.values[0]?.node, variant.label);
    const caseMismatch = readIssue(opaquePin, { id: variant.wrongCase, number: held.number }, opaquePayload);
    assert.deepEqual(caseMismatch, {
      kind: 'stale_number',
      held_id: variant.wrongCase,
      found_id: variant.issue,
      number: held.number,
    });
    assert.equal(readIssue(opaquePin, { id: ` ${variant.issue} `, number: held.number }, opaquePayload).kind, 'stale_number');
    assert.equal(readIssue(opaquePin, { id: '', number: held.number }, opaquePayload).kind, 'unavailable');
    assert.equal(readIssue(opaquePin, { id: variant.issue, number: held.number }, { ...opaquePayload, id: '' }).kind, 'unavailable');
    assert.equal(readIssue(opaquePin, { id: variant.issue, number: held.number }, { ...opaquePayload, id: '\uD800' }).kind, 'unavailable');
    assert.deepEqual(issueWrite(opaquePin, opaqueRead.issue, opaqueRead.issue, { title: 'Latch repaired' }), {
      kind: 'edit', request: { repository: opaquePin, id: variant.issue, title: 'Latch repaired' },
    });
    assert.deepEqual(issueWrite(opaquePin, opaqueRead.issue, opaqueRead.issue, { title: 'Latch repaired', notes: privateNote }), {
      kind: 'refused', reason: 'edit',
    });
    assert.deepEqual(issueCommentRequest(opaquePin, { type: 'issue', id: variant.issue, repository: opaquePin }, { issue: variant.issue, body: 'Checked.' }), {
      kind: 'comment', request: { repository: opaquePin, issue: variant.issue, body: 'Checked.' },
    });
    assert.equal(issueCommentRequest(opaquePin, { type: 'pull_request', id: variant.issue, repository: opaquePin }, { issue: variant.issue, body: 'Checked.' }).kind, 'refused');
    assert.equal(issueCommentRequest(opaquePin, { type: 'issue', id: variant.wrongCase, repository: opaquePin }, { issue: variant.issue, body: 'Checked.' }).kind, 'refused');
    const opaqueComments = assembleComments(opaquePin, variant.issue, [
      commentPage(variant.issue, null, null, false, [{ id: variant.comment, body: 'Checked.' }], opaquePin),
    ]);
    assert.equal(opaqueComments.kind, 'comments');
    if (opaqueComments.kind === 'comments') {
      assert.equal(opaqueComments.issue, variant.issue);
      assert.equal(opaqueComments.comments[0]?.id, variant.comment);
    }
    const emptyComments = assembleComments(opaquePin, variant.issue, [
      commentPage(variant.issue, null, null, false, [], opaquePin),
    ]);
    assert.deepEqual(commentsAbsent(opaquePin, variant.issue, opaqueComments, emptyComments), [variant.comment]);
    assert.equal(commentsAbsent(opaquePin, variant.wrongCase, opaqueComments, emptyComments), 'unknown');
  }

  assert.equal(readIssue(pin, held, issuePayload()).kind, 'issue');
});

test('open selections and plain close intent behave consistently across all 216 state triples', () => {
  const base = issueOf(issuePayload({ assignees: people([joiner]), labels: people([repair], 'labels') }));
  const statuses = [
    { state: 'open' as const, close_reason: null },
    { state: 'open' as const, close_reason: 'reopened' as const },
    { state: 'closed' as const, close_reason: null },
    { state: 'closed' as const, close_reason: 'completed' as const },
    { state: 'closed' as const, close_reason: 'not_planned' as const },
    { state: 'closed' as const, close_reason: 'duplicate' as const },
  ];
  const observedKey = (status: (typeof statuses)[number]) => status.state === 'open' ? 'open' : `closed:${status.close_reason}`;
  const matchesIntent = (observed: (typeof statuses)[number], intent: (typeof statuses)[number]) => {
    if (intent.state === 'open') return observed.state === 'open';
    if (intent.close_reason === null) return observed.state === 'closed';
    return observed.state === 'closed' && observed.close_reason === intent.close_reason;
  };
  const withState = (status: (typeof statuses)[number]) => ({ ...base, state: status.state, close_reason: status.close_reason });
  for (const original of statuses) {
    for (const remote of statuses) {
      for (const proposed of statuses) {
        const write = issueWrite(pin, withState(original), withState(remote), { title: 'Latch inspected', state: proposed });
        const stateOnly = issueWrite(pin, withState(original), withState(remote), { state: proposed });
        const compared = compareIssue(pin, withState(original), withState(remote), { title: 'Latch inspected', state: proposed });
        const originalSatisfies = matchesIntent(original, proposed);
        const remoteSatisfies = matchesIntent(remote, proposed);
        const remoteMoved = observedKey(remote) !== observedKey(original);
        assert.equal(compared.kind, 'compared');
        if (compared.kind !== 'compared') throw new Error('expected a comparison');
        assert.notEqual(write.kind, 'unchanged');
        if (!originalSatisfies && !remoteSatisfies && remoteMoved) {
          assert.deepEqual(compared.state, { kind: 'conflict', local: proposed, remote });
          assert.deepEqual(write, { kind: 'refused', reason: 'conflict' });
          assert.deepEqual(stateOnly, { kind: 'refused', reason: 'conflict' });
          assert.equal(JSON.stringify(write).includes('Latch inspected'), false);
        } else if (!originalSatisfies && !remoteMoved) {
          assert.deepEqual(compared.state, { kind: 'local', value: proposed });
          assert.deepEqual(write, {
            kind: 'edit',
            request: { repository: pin, id: held.id, title: 'Latch inspected', state: proposed.state, closeReason: proposed.close_reason },
          });
          assert.deepEqual(stateOnly, {
            kind: 'edit',
            request: { repository: pin, id: held.id, state: proposed.state, closeReason: proposed.close_reason },
          });
        } else {
          const expectedKind = originalSatisfies ? (remoteMoved ? 'remote' : 'unchanged') : 'echo';
          assert.deepEqual(compared.state, { kind: expectedKind, value: remote });
          assert.deepEqual(write, {
            kind: 'edit',
            request: { repository: pin, id: held.id, title: 'Latch inspected' },
          });
          assert.deepEqual(stateOnly, { kind: 'unchanged' });
        }
      }
    }
  }
  const openBase = withState({ state: 'open', close_reason: null });
  const keptOpen = withState({ state: 'open', close_reason: 'reopened' });
  const closedCompleted = withState({ state: 'closed', close_reason: 'completed' });
  const closedSince = withState({ state: 'closed', close_reason: 'not_planned' });

  // Open -> remote closed:completed + local plain close (null) + title/clears: preserves completed, emits only other fields.
  const plainCloseEcho = compareIssue(pin, openBase, closedCompleted, { title: 'Latch inspected', state: { state: 'closed', close_reason: null } });
  assert.equal(plainCloseEcho.kind, 'compared');
  if (plainCloseEcho.kind === 'compared') {
    assert.deepEqual(plainCloseEcho.state, { kind: 'echo', value: { state: 'closed', close_reason: 'completed' } });
  }
  assert.deepEqual(
    issueWrite(pin, openBase, closedCompleted, {
      title: 'Latch inspected',
      description: '',
      assignees: [],
      labels: [],
      state: { state: 'closed', close_reason: null },
    }),
    { kind: 'edit', request: { repository: pin, id: held.id, title: 'Latch inspected', body: '', assigneeIds: [], labelIds: [] } },
  );
  assert.deepEqual(issueWrite(pin, openBase, closedCompleted, { state: { state: 'closed', close_reason: null } }), { kind: 'unchanged' });

  // Competing unrelated title edit still conflicts even when plain close echoes.
  const remoteRetitledClosed = { ...closedCompleted, title: 'Latch replaced remotely' };
  assert.deepEqual(
    issueWrite(pin, openBase, remoteRetitledClosed, { title: 'Latch inspected', state: { state: 'closed', close_reason: null } }),
    { kind: 'refused', reason: 'conflict' },
  );

  // Already closed -> remote reopened + folded display plain close (null) + title: does not reverse reopen.
  const foldedCloseVsReopen = compareIssue(pin, closedCompleted, keptOpen, { title: 'Latch inspected', state: { state: 'closed', close_reason: null } });
  assert.equal(foldedCloseVsReopen.kind, 'compared');
  if (foldedCloseVsReopen.kind === 'compared') {
    assert.deepEqual(foldedCloseVsReopen.state, { kind: 'remote', value: { state: 'open', close_reason: 'reopened' } });
  }
  assert.deepEqual(
    issueWrite(pin, closedCompleted, keptOpen, { title: 'Latch inspected', state: { state: 'closed', close_reason: null } }),
    { kind: 'edit', request: { repository: pin, id: held.id, title: 'Latch inspected' } },
  );
  assert.deepEqual(issueWrite(pin, closedCompleted, keptOpen, { state: { state: 'closed', close_reason: null } }), { kind: 'unchanged' });

  // Open -> still open + plain close: closes with closeReason: null.
  assert.deepEqual(
    issueWrite(pin, openBase, openBase, { state: { state: 'closed', close_reason: null } }),
    { kind: 'edit', request: { repository: pin, id: held.id, state: 'closed', closeReason: null } },
  );

  // Explicit reason vs different remote reason still holds conflict and blocks title.
  assert.deepEqual(
    issueWrite(pin, openBase, closedSince, { title: 'Latch inspected', state: { state: 'closed', close_reason: 'completed' } }),
    { kind: 'refused', reason: 'conflict' },
  );

  const inverse = issueWrite(pin, keptOpen, closedSince, { title: 'Latch inspected', state: { state: 'open', close_reason: null } });
  assert.deepEqual(inverse, { kind: 'edit', request: { repository: pin, id: held.id, title: 'Latch inspected' } });
  const inverseCompared = compareIssue(pin, keptOpen, closedSince, { title: 'Latch inspected', state: { state: 'open', close_reason: null } });
  assert.equal(inverseCompared.kind, 'compared');
  if (inverseCompared.kind === 'compared') assert.deepEqual(inverseCompared.state, { kind: 'remote', value: { state: 'closed', close_reason: 'not_planned' } });
});

test('a comment keeps the repository it was read from', () => {
  const body = 'From repository A.';
  const other = { repository: 'cedar-mill/tasks', id: 7, node: 'R_cedar_mill' };
  const renamed = { ...pin, repository: 'northbank/field-repairs' };
  const sourcePage = commentPage(held.id, null, null, false, [{ id: 'C_rain', body }]);
  const moved = assembleComments(other, held.id, [sourcePage]);
  assert.equal(moved.kind, 'comments');
  if (moved.kind === 'comments') {
    assert.deepEqual(moved.repository, other);
    assert.equal(moved.issue, held.id);
    assert.equal(moved.coverage, 'parent');
    assert.deepEqual(moved.comments, []);
  }
  assert.equal(JSON.stringify(moved).includes(body), false);
  assert.equal(JSON.stringify(moved).includes(pin.repository), false);
  const kept = assembleComments(pin, held.id, [sourcePage]);
  assert.equal(kept.kind, 'comments');
  if (kept.kind === 'comments') {
    assert.deepEqual(kept.repository, pin);
    assert.equal(kept.issue, held.id);
    assert.equal(kept.coverage, 'complete');
    assert.deepEqual(kept.comments, [{ id: 'C_rain', body }]);
    assert.equal(kept.pages.length, 1);
  }
  const afterRename = assembleComments(pin, held.id, [
    commentPage(held.id, null, null, false, [{ id: 'C_rain', body }], renamed),
  ]);
  assert.equal(afterRename.kind, 'comments');
  if (afterRename.kind === 'comments') {
    assert.deepEqual(afterRename.repository, renamed);
    assert.equal(afterRename.coverage, 'complete');
    assert.equal(afterRename.comments[0]?.body, body);
  }
  const mixed = assembleComments(pin, held.id, [
    sourcePage,
    commentPage(held.id, 'comments-1', null, false, [{ id: 'C_other', body: 'From repository B.' }], other),
  ]);
  assert.equal(mixed.kind, 'comments');
  if (mixed.kind === 'comments') {
    assert.equal(mixed.coverage, 'parent');
    assert.deepEqual(mixed.comments, [{ id: 'C_rain', body }]);
    assert.deepEqual(mixed.repository, pin);
  }
  assert.equal(JSON.stringify(mixed).includes('From repository B.'), false);
  assert.equal(JSON.stringify(mixed).includes(other.repository), false);
  const pullRequest = assembleComments(pin, held.id, [{
    collection: 'comments',
    type: 'pull_request',
    repository: pin,
    issue: held.id,
    requested: null,
    returned: null,
    has_next_page: false,
    comments: [{ id: 'C_pr', body: 'Not an issue comment.' }],
  }]);
  assert.equal(pullRequest.kind, 'comments');
  if (pullRequest.kind === 'comments') {
    assert.equal(pullRequest.coverage, 'parent');
    assert.deepEqual(pullRequest.comments, []);
  }
  assert.equal(JSON.stringify(pullRequest).includes('Not an issue comment.'), false);
  const empty = assembleComments(pin, held.id, []);
  assert.equal(empty.kind, 'comments');
  if (empty.kind === 'comments') assert.equal(empty.coverage, 'partial');
  const partial = assembleComments(pin, held.id, [
    commentPage(held.id, null, 'comments-1', true, [{ id: 'C_rain', body }]),
  ]);
  assert.equal(commentsAbsent(pin, held.id, kept, partial), 'unknown');
  assert.equal(commentsAbsent(pin, held.id, moved, kept), 'unknown');
  const foreignIssue = read(issuePayload({
    title: 'This belongs to another repository and must not be kept.',
    repository: repository('cedar-mill/tasks', 7, 'R_cedar_mill'),
    url: 'https://github.com/cedar-mill/tasks/issues/14',
    assignees: [memberPage(held.id, null, null, false, [joiner])],
  }));
  assert.equal(foreignIssue.kind, 'foreign_destination');
  assert.equal(JSON.stringify(foreignIssue).includes(joiner.login), false);
});

test('a missing list entry is refused before it can match or throw', () => {
  const original = issueOf(issuePayload({ assignees: people([joiner]), labels: people([repair], 'labels') }));
  const hole = { ...original, assignees: { coverage: 'complete' as const, values: new Array(1) } };
  assert.equal(isGitHubIssueSnapshot(hole), false);
  const write = issueWrite(pin, original, hole, { assignees: [lead] });
  assert.deepEqual(write, { kind: 'refused', reason: 'edit' });
  assert.equal(JSON.stringify(write).includes('unchanged'), false);
  assert.equal(issueWrite(pin, original, original, { assignees: new Array(1) }).kind, 'refused');
  const earlier = verifiedComments(held.id, [{ id: 'C_rain', body: 'Checked.' }]);
  const sparse = { kind: 'comments' as const, repository: pin, issue: held.id, coverage: 'complete' as const, comments: new Array(1) };
  assert.equal(commentsAbsent(pin, held.id, earlier, sparse), 'refused');
  assert.equal(commentsAbsent(pin, held.id, sparse, earlier), 'refused');
});

test('a complete list is the pages again, not a coverage word', () => {
  const baseline = issueOf(issuePayload({
    assignees: [memberPage(held.id, null, null, false, [joiner, lead])],
    labels: [memberPage(held.id, null, null, false, [repair], pin, 'labels')],
  }));
  const latest = issueOf(issuePayload({
    assignees: [memberPage(held.id, null, 'assignees-2', true, [joiner, lead])],
    labels: [memberPage(held.id, null, null, false, [repair], pin, 'labels')],
  }));
  const relabeled = JSON.parse(JSON.stringify(latest)) as GitHubIssueSnapshot;
  relabeled.assignees.coverage = 'complete';
  assert.equal(isGitHubIssueSnapshot(relabeled), true);
  const cleared = issueWrite(pin, baseline, relabeled, { assignees: [] });
  assert.deepEqual(cleared, { kind: 'refused', reason: 'uncomparable' });
  assert.equal(JSON.stringify(cleared).includes('assigneeIds'), false);
  assert.deepEqual(issueWrite(pin, baseline, relabeled, { title: 'Latch inspected' }), {
    kind: 'edit', request: { repository: pin, id: held.id, title: 'Latch inspected' },
  });
  const restarted = JSON.parse(JSON.stringify(relabeled)) as GitHubIssueSnapshot;
  const restartedBaseline = JSON.parse(JSON.stringify(baseline)) as GitHubIssueSnapshot;
  assert.deepEqual(issueWrite(pin, restartedBaseline, restarted, { assignees: [] }), { kind: 'refused', reason: 'uncomparable' });
  const bare = { ...latest, assignees: { coverage: 'complete' as const, values: [joiner, lead] } };
  assert.equal(isGitHubIssueSnapshot(bare), false);
  const bareWrite = issueWrite(pin, baseline, bare, { assignees: [], title: 'Latch inspected' });
  assert.deepEqual(bareWrite, { kind: 'refused', reason: 'edit' });
  assert.equal(JSON.stringify(bareWrite).includes('assigneeIds'), false);
  assert.equal(JSON.stringify(bareWrite).includes('Latch inspected'), false);

  const swapped = issueOf(issuePayload({
    labels: [memberPage(held.id, null, null, false, [])],
  }));
  assert.equal(swapped.labels.coverage, 'failed');
  assert.deepEqual(swapped.labels.values, []);
  assert.deepEqual(issueWrite(pin, baseline, swapped, { labels: [] }), { kind: 'refused', reason: 'uncomparable' });
  const middle = issueOf(issuePayload({
    labels: [
      memberPage(held.id, null, 'labels-2', true, [repair], pin, 'labels'),
      memberPage(held.id, 'labels-2', null, false, [], pin, 'assignees'),
    ],
  }));
  assert.equal(middle.labels.coverage, 'failed');
  assert.deepEqual(middle.labels.values, [repair]);
  assert.deepEqual(issueWrite(pin, baseline, middle, { labels: [] }), { kind: 'refused', reason: 'uncomparable' });
  const counted = issueOf(issuePayload({
    assignees: [Object.assign(memberPage(held.id, null, null, false, [joiner, lead]), { total_count: 4 })],
  }));
  assert.equal(counted.assignees.coverage, 'failed');
  assert.deepEqual(counted.assignees.values, [joiner, lead]);
  const exact = issueOf(issuePayload({
    assignees: [Object.assign(memberPage(held.id, null, null, false, [joiner, lead]), { total_count: 2 })],
  }));
  assert.equal(exact.assignees.coverage, 'complete');
  assert.deepEqual(issueWrite(pin, exact, exact, { assignees: [] }), {
    kind: 'edit', request: { repository: pin, id: held.id, assigneeIds: [] },
  });
  const saved = JSON.parse(JSON.stringify(exact)) as GitHubIssueSnapshot;
  assert.equal(compareIssue(pin, saved, saved, { title: 'Latch inspected' }).kind, 'compared');
  assert.deepEqual(issueWrite(pin, saved, saved, { assignees: [], title: 'Latch inspected' }), {
    kind: 'edit',
    request: { repository: pin, id: held.id, title: 'Latch inspected', assigneeIds: [] },
  });
  const starred = issueOf(issuePayload({
    assignees: [
      memberPage(held.id, null, '*', true, [joiner]),
      memberPage(held.id, '*', null, false, [lead]),
    ],
  }));
  assert.equal(starred.assignees.coverage, 'complete');
  assert.deepEqual(starred.assignees.values, [joiner, lead]);

  const earlier = verifiedComments(held.id, [{ id: 'C_rain', body: 'Checked.' }]);
  const partial = assembleComments(pin, held.id, [commentPage(held.id, null, 'comments-1', true, [])]);
  const lied = JSON.parse(JSON.stringify(partial)) as { coverage: string };
  lied.coverage = 'complete';
  assert.equal(commentsAbsent(pin, held.id, earlier, lied), 'unknown');
  assert.equal(commentsAbsent(pin, held.id, JSON.parse(JSON.stringify(earlier)), JSON.parse(JSON.stringify(lied))), 'unknown');
  assert.equal(JSON.stringify(commentsAbsent(pin, held.id, earlier, lied)).includes('C_rain'), false);
});

test('saved pages agree with the displayed list and keep neither disputed value', () => {
  const title = { kind: 'edit' as const, request: { repository: pin, id: held.id, title: 'Latch inspected' } };
  const current = issueOf(issuePayload({
    assignees: [memberPage(held.id, null, null, false, [joiner, lead, latch])],
    labels: [memberPage(held.id, null, null, false, [repair, door], pin, 'labels')],
  }));
  const previous = issueOf(issuePayload({
    assignees: [memberPage(held.id, null, null, false, [joiner, lead])],
    labels: [memberPage(held.id, null, null, false, [repair], pin, 'labels')],
  }));
  const split = JSON.parse(JSON.stringify(current)) as GitHubIssueSnapshot;
  split.assignees.pages = JSON.parse(JSON.stringify(previous.assignees.pages));
  split.labels.pages = JSON.parse(JSON.stringify(previous.labels.pages));
  assert.equal(isGitHubIssueSnapshot(split), true);
  const replacement = issueWrite(pin, current, split, { assignees: [joiner] });
  assert.deepEqual(replacement, { kind: 'refused', reason: 'uncomparable' });
  assert.equal(JSON.stringify(replacement).includes('U_nb_joiner'), false);
  assert.deepEqual(issueWrite(pin, current, split, { labels: [door] }), { kind: 'refused', reason: 'uncomparable' });
  assert.deepEqual(issueWrite(pin, current, split, { title: 'Latch inspected' }), title);
  const blank = JSON.parse(JSON.stringify(current)) as GitHubIssueSnapshot;
  blank.assignees.values = [];
  blank.labels.values = [];
  assert.deepEqual(issueWrite(pin, current, blank, { assignees: [], labels: [] }), { kind: 'refused', reason: 'uncomparable' });
  assert.deepEqual(issueWrite(pin, current, blank, { title: 'Latch inspected' }), title);
  const empty = issueOf(issuePayload({
    assignees: [memberPage(held.id, null, null, false, [])],
    labels: [memberPage(held.id, null, null, false, [], pin, 'labels')],
  }));
  const shown = JSON.parse(JSON.stringify(empty)) as GitHubIssueSnapshot;
  shown.assignees.values = [joiner];
  const shownCompared = compareIssue(pin, empty, shown, { assignees: [] });
  assert.equal(shownCompared.kind, 'compared');
  if (shownCompared.kind === 'compared') assert.equal(shownCompared.assignees.kind, 'uncomparable');
  assert.deepEqual(issueWrite(pin, empty, shown, { assignees: [] }), { kind: 'unchanged' });
  assert.deepEqual(issueWrite(pin, empty, shown, { assignees: [lead] }), { kind: 'refused', reason: 'uncomparable' });
  assert.deepEqual(issueWrite(pin, shown, empty, { assignees: [] }), { kind: 'refused', reason: 'uncomparable' });
  assert.equal(empty.assignees.coverage, 'complete');
  assert.deepEqual(empty.assignees.values, []);
  assert.deepEqual(issueWrite(pin, empty, empty, { assignees: [], labels: [] }), { kind: 'unchanged' });

  const both = verifiedComments(held.id, [
    { id: 'C_rain', body: 'Checked.' },
    { id: 'C_next', body: 'Next.' },
  ]);
  const dropped = JSON.parse(JSON.stringify(both)) as typeof both;
  if (dropped.kind === 'comments') dropped.comments = dropped.comments.filter((comment) => comment.id !== 'C_next');
  const pagesOmit = verifiedComments(held.id, [{ id: 'C_rain', body: 'Checked.' }]);
  const displayKeeps = JSON.parse(JSON.stringify(pagesOmit)) as typeof pagesOmit;
  if (displayKeeps.kind === 'comments') displayKeeps.comments = [{ id: 'C_rain', body: 'Checked.' }, { id: 'C_next', body: 'Next.' }];
  assert.equal(commentsAbsent(pin, held.id, both, dropped), 'unknown');
  assert.equal(commentsAbsent(pin, held.id, dropped, both), 'unknown');
  assert.equal(commentsAbsent(pin, held.id, both, displayKeeps), 'unknown');
  assert.equal(JSON.stringify(commentsAbsent(pin, held.id, both, displayKeeps)).includes('C_next'), false);
  assert.deepEqual(commentsAbsent(pin, held.id, both, pagesOmit), ['C_next']);

  const secrets = ['Private owner note', 'I_cedar_door', 'cursor-secret', 'Elsewhere.', 'cedar-mill', 'R_cedar_mill', 'cm-hand', 'U_cm_hand', 'bad cursor'];
  const absent = (value: unknown) => {
    const text = JSON.stringify(value);
    for (const secret of secrets) assert.equal(text.includes(secret), false);
  };
  const malformed = {
    collection: { note: 'Private owner note' },
    type: 'issue',
    repository: repository('cedar-mill/tasks', 7, 'R_cedar_mill'),
    issue: 'I_cedar_door',
    requested: 'cursor-secret',
    returned: 'cursor-secret',
    has_next_page: false,
    comments: [{ id: 'C_else', body: 'Elsewhere.' }],
  };
  const hiddenComments = assembleComments(pin, held.id, [
    commentPage(held.id, null, 'comments-1', true, [{ id: 'C_keep', body: 'Kept.' }]),
    malformed,
  ]);
  assert.equal(hiddenComments.kind, 'comments');
  if (hiddenComments.kind === 'comments') {
    assert.equal(hiddenComments.coverage, 'failed');
    assert.deepEqual(hiddenComments.comments, [{ id: 'C_keep', body: 'Kept.' }]);
    assert.deepEqual(hiddenComments.pages[1], { failed: true });
  }
  absent(hiddenComments);
  const foreignPage = assembleComments(pin, held.id, [
    commentPage(held.id, null, 'comments-1', true, [{ id: 'C_keep', body: 'Kept.' }]),
    commentPage('I_cedar_door', 'comments-1', null, false, [{ id: 'C_else', body: 'Elsewhere.' }], { repository: 'cedar-mill/tasks', id: 7, node: 'R_cedar_mill' }),
  ]);
  if (foreignPage.kind === 'comments') assert.deepEqual(foreignPage.pages[1], { rejected: true });
  absent(foreignPage);
  const badCursor = assembleComments(pin, held.id, [
    commentPage(held.id, null, 'comments-1', true, [{ id: 'C_keep', body: 'Kept.' }]),
    { ...commentPage(held.id, 'comments-1', null, false, [{ id: 'C_else', body: 'Elsewhere.' }]), requested: 'bad cursor' },
  ]);
  if (badCursor.kind === 'comments') assert.deepEqual(badCursor.pages[1], { failed: true });
  absent(badCursor);
  const pullRequest = assembleComments(pin, held.id, [{
    collection: 'comments',
    type: 'pull_request',
    repository: repository('cedar-mill/tasks', 7, 'R_cedar_mill'),
    issue: 'I_cedar_door',
    requested: 'cursor-secret',
    returned: null,
    has_next_page: false,
    comments: [{ id: 'C_else', body: 'Elsewhere.' }],
  }]);
  if (pullRequest.kind === 'comments') assert.deepEqual(pullRequest.pages, [{ rejected: true }]);
  absent(pullRequest);
  const hiddenIssue = readIssue(pin, held, issuePayload({ assignees: [{ ...malformed, values: [{ login: 'cm-hand', node: 'U_cm_hand' }], comments: undefined }] }));
  assert.equal(hiddenIssue.kind, 'issue');
  if (hiddenIssue.kind === 'issue') {
    assert.equal(hiddenIssue.issue.assignees.coverage, 'failed');
    assert.deepEqual(hiddenIssue.issue.assignees.pages, [{ failed: true }]);
    assert.deepEqual(hiddenIssue.issue.assignees.values, []);
  }
  absent(hiddenIssue);

  const replayComments = (pages: unknown[]) => {
    const first = assembleComments(pin, held.id, pages);
    const second = assembleComments(pin, held.id, JSON.parse(JSON.stringify(first.kind === 'comments' ? first.pages : [])));
    const third = assembleComments(pin, held.id, JSON.parse(JSON.stringify(second.kind === 'comments' ? second.pages : [])));
    for (const result of [first, second, third]) {
      assert.equal(result.kind, 'comments');
      if (result.kind !== 'comments') continue;
      assert.equal(result.coverage, 'failed');
      assert.deepEqual(result.comments.map((comment) => comment.id), ['C_keep']);
      assert.equal(JSON.stringify(result).includes('First.'), false);
      assert.equal(JSON.stringify(result).includes('Changed.'), false);
    }
  };
  replayComments([
    commentPage(held.id, null, null, false, [
      { id: 'C_keep', body: 'Kept.' },
      { id: 'C_latch', body: 'First.' },
      { id: 'C_latch', body: 'Changed.' },
    ]),
  ]);
  replayComments([
    commentPage(held.id, null, 'comments-1', true, [{ id: 'C_keep', body: 'Kept.' }, { id: 'C_latch', body: 'First.' }]),
    commentPage(held.id, 'comments-1', null, false, [{ id: 'C_latch', body: 'Changed.' }]),
  ]);
  replayComments([
    commentPage(held.id, null, 'comments-1', true, [{ id: 'C_latch', body: 'First.' }]),
    commentPage(held.id, 'comments-1', 'comments-2', true, [{ id: 'C_latch', body: 'Changed.' }]),
    commentPage(held.id, 'comments-2', null, false, [{ id: 'C_latch', body: 'First.' }, { id: 'C_keep', body: 'Kept.' }]),
  ]);

  const replayMembers = (collection: 'assignees' | 'labels', pages: unknown[], kept: string) => {
    const field = collection === 'assignees' ? 'assignees' : 'labels';
    let stored: unknown = pages;
    for (let read = 0; read < 3; read += 1) {
      const issue = issueOf(issuePayload({ [field]: stored }));
      const list = issue[field];
      assert.equal(list.coverage, 'failed');
      assert.deepEqual(list.values.map((item) => item.node), [kept]);
      const text = JSON.stringify(list);
      assert.equal(text.includes('"nb-other"'), false);
      assert.equal(text.includes('"nb-joiner"'), false);
      assert.equal(text.includes('"repair"'), false);
      assert.equal(text.includes('repair work'), false);
      stored = JSON.parse(JSON.stringify(list.pages));
    }
  };
  replayMembers('assignees', [memberPage(held.id, null, null, false, [joiner, { ...joiner, login: 'nb-other' }, lead])], lead.node);
  replayMembers('assignees', [
    memberPage(held.id, null, 'assignees-1', true, [joiner]),
    memberPage(held.id, 'assignees-1', null, false, [{ ...joiner, login: 'nb-other' }, lead]),
  ], lead.node);
  replayMembers('assignees', [
    memberPage(held.id, null, 'assignees-1', true, [joiner]),
    memberPage(held.id, 'assignees-1', 'assignees-2', true, [{ ...joiner, login: 'nb-other' }]),
    memberPage(held.id, 'assignees-2', null, false, [{ ...joiner, login: 'nb-joiner' }, lead]),
  ], lead.node);
  replayMembers('labels', [memberPage(held.id, null, null, false, [repair, { ...repair, name: 'repair work' }, door], pin, 'labels')], door.node);
  replayMembers('labels', [
    memberPage(held.id, null, 'labels-1', true, [repair], pin, 'labels'),
    memberPage(held.id, 'labels-1', null, false, [{ ...repair, name: 'repair work' }, door], pin, 'labels'),
  ], door.node);
  replayMembers('labels', [
    memberPage(held.id, null, 'labels-1', true, [repair], pin, 'labels'),
    memberPage(held.id, 'labels-1', 'labels-2', true, [{ ...repair, name: 'repair work' }], pin, 'labels'),
    memberPage(held.id, 'labels-2', null, false, [repair, door], pin, 'labels'),
  ], door.node);

  const renamed = JSON.parse(JSON.stringify(current)) as GitHubIssueSnapshot;
  renamed.repository = { ...renamed.repository, repository: 'northbank/field-repairs' };
  renamed.url = 'https://github.com/northbank/field-repairs/issues/14';
  const once = JSON.parse(JSON.stringify(renamed)) as GitHubIssueSnapshot;
  const twice = JSON.parse(JSON.stringify(once)) as GitHubIssueSnapshot;
  assert.deepEqual(issueWrite(pin, twice, twice, { assignees: [joiner, lead, latch] }), { kind: 'unchanged' });
  assert.deepEqual(issueWrite(pin, twice, twice, { assignees: [] }), {
    kind: 'edit', request: { repository: twice.repository, id: held.id, assigneeIds: [] },
  });
  const conflicting = JSON.parse(JSON.stringify(twice)) as GitHubIssueSnapshot;
  conflicting.title = 'Latch replaced';
  assert.deepEqual(issueWrite(pin, twice, conflicting, { title: 'Latch inspected' }), { kind: 'refused', reason: 'conflict' });
  const partial = issueOf(issuePayload({ assignees: [memberPage(held.id, null, 'assignees-1', true, [joiner])] }));
  assert.deepEqual(issueWrite(pin, partial, partial, { title: 'Latch inspected' }), title);
  assert.deepEqual(issueWrite(pin, partial, partial, { assignees: [] }), { kind: 'refused', reason: 'uncomparable' });
  const counted = issueOf(issuePayload({
    assignees: [Object.assign(memberPage(held.id, null, null, false, [joiner, lead]), { total_count: 2 })],
  }));
  const countedAgain = JSON.parse(JSON.stringify(JSON.parse(JSON.stringify(counted)))) as GitHubIssueSnapshot;
  assert.deepEqual(issueWrite(pin, countedAgain, countedAgain, { assignees: [] }), {
    kind: 'edit', request: { repository: pin, id: held.id, assigneeIds: [] },
  });
  assert.deepEqual(readIssue(pin, held, { kind: 'gone', id: held.id, repository: repository() }), { kind: 'gone', id: held.id });
  const repeated = issueOf(issuePayload({
    assignees: [
      memberPage(held.id, null, 'assignees-1', true, [joiner]),
      memberPage(held.id, null, null, false, [lead]),
    ],
  }));
  assert.equal(repeated.assignees.coverage, 'repeated');
  assert.equal(JSON.stringify(repeated.assignees).includes('"nb-lead"'), false);
  assert.deepEqual(issueWrite(pin, repeated, repeated, { assignees: [] }), { kind: 'refused', reason: 'uncomparable' });
  assert.deepEqual(issueWrite(pin, repeated, repeated, { title: 'Latch inspected' }), title);
});

test('editing a displayed or incoming object in memory does not alter the saved pages', () => {
  const title = { kind: 'edit' as const, request: { repository: pin, id: held.id, title: 'Latch inspected' } };
  const isPlainObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

  const original = issueOf(issuePayload({
    assignees: people([joiner]),
    labels: people([repair], 'labels'),
  }));
  const latest = issueOf(issuePayload({
    assignees: people([lead]),
    labels: people([repair], 'labels'),
  }));
  assert.deepEqual(issueWrite(pin, original, latest, { assignees: [] }), { kind: 'refused', reason: 'conflict' });
  const latestPage0 = latest.assignees.pages[0];
  assert.equal(isPlainObject(latestPage0) && Array.isArray(latestPage0.values), true);
  if (isPlainObject(latestPage0) && Array.isArray(latestPage0.values)) {
    assert.notEqual(latest.assignees.values[0], latestPage0.values[0]);
  }
  latest.assignees.values[0]!.node = joiner.node;
  const afterNodeEdit = issueWrite(pin, original, latest, { assignees: [] });
  assert.deepEqual(afterNodeEdit, { kind: 'refused', reason: 'uncomparable' });
  assert.equal(JSON.stringify(afterNodeEdit).includes('assigneeIds'), false);
  const comparedNodeEdit = compareIssue(pin, original, latest, { assignees: [], title: 'Latch inspected' });
  assert.equal(comparedNodeEdit.kind, 'compared');
  if (comparedNodeEdit.kind === 'compared') {
    assert.equal(comparedNodeEdit.assignees.kind, 'uncomparable');
    assert.deepEqual(comparedNodeEdit.title, { kind: 'local', value: 'Latch inspected' });
  }
  assert.deepEqual(issueWrite(pin, original, latest, { title: 'Latch inspected' }), title);
  assert.deepEqual(issueWrite(pin, original, latest, { labels: [] }), {
    kind: 'edit', request: { repository: pin, id: held.id, labelIds: [] },
  });
  const reopenedLatest = JSON.parse(JSON.stringify(latest)) as GitHubIssueSnapshot;
  assert.deepEqual(issueWrite(pin, original, reopenedLatest, { assignees: [] }), { kind: 'refused', reason: 'uncomparable' });

  const loginEdited = issueOf(issuePayload({
    assignees: people([joiner]),
    labels: people([repair], 'labels'),
  }));
  assert.deepEqual(issueWrite(pin, original, loginEdited, { assignees: [] }), {
    kind: 'edit', request: { repository: pin, id: held.id, assigneeIds: [] },
  });
  loginEdited.assignees.values[0]!.login = 'nb-other';
  assert.deepEqual(issueWrite(pin, original, loginEdited, { assignees: [] }), { kind: 'refused', reason: 'uncomparable' });
  assert.deepEqual(issueWrite(pin, original, loginEdited, { title: 'Latch inspected' }), title);

  const twoAssigneePages = (obs: string) => observed([
    memberPage(held.id, null, 'assignees-1', true, [joiner]),
    memberPage(held.id, 'assignees-1', null, false, [lead]),
  ], obs);
  const unconfirmedPagedOriginal = issueOf(issuePayload({
    assignees: twoAssigneePages('obs-a1'),
    labels: people([repair], 'labels'),
  }));
  const unconfirmedPagedLatest = issueOf(issuePayload({
    assignees: twoAssigneePages('obs-a3'),
    labels: people([repair], 'labels'),
  }));
  assert.deepEqual(issueWrite(pin, unconfirmedPagedOriginal, unconfirmedPagedLatest, { assignees: [] }), { kind: 'refused', reason: 'uncomparable' });
  const pagedOriginal = confirmIssueOf(unconfirmedPagedOriginal, { assignees: twoAssigneePages('obs-a2') });
  const pagedLatest = confirmIssueOf(unconfirmedPagedLatest, { assignees: twoAssigneePages('obs-a4') });
  assert.deepEqual(issueWrite(pin, pagedOriginal, pagedLatest, { assignees: [] }), {
    kind: 'edit', request: { repository: pin, id: held.id, assigneeIds: [] },
  });
  assert.deepEqual(
    issueWrite(pin, JSON.parse(JSON.stringify(pagedOriginal)), JSON.parse(JSON.stringify(pagedLatest)), { assignees: [] }),
    { kind: 'edit', request: { repository: pin, id: held.id, assigneeIds: [] } },
  );
  pagedOriginal.assignees.values[1]!.node = latch.node;
  assert.deepEqual(issueWrite(pin, pagedOriginal, pagedLatest, { assignees: [] }), { kind: 'refused', reason: 'uncomparable' });
  assert.deepEqual(issueWrite(pin, pagedOriginal, pagedLatest, { title: 'Latch inspected' }), title);

  const freshPagedOriginal = confirmIssueOf(issueOf(issuePayload({
    assignees: twoAssigneePages('obs-a5'),
    labels: people([repair], 'labels'),
  })), { assignees: twoAssigneePages('obs-a6') });
  pagedLatest.assignees.values[1]!.login = 'nb-other';
  assert.deepEqual(issueWrite(pin, freshPagedOriginal, pagedLatest, { assignees: [] }), { kind: 'refused', reason: 'uncomparable' });

  const labelOriginal = issueOf(issuePayload({
    assignees: people([joiner]),
    labels: people([repair], 'labels'),
  }));
  const labelLatest = issueOf(issuePayload({
    assignees: people([joiner]),
    labels: people([door], 'labels'),
  }));
  assert.deepEqual(issueWrite(pin, labelOriginal, labelLatest, { labels: [] }), { kind: 'refused', reason: 'conflict' });
  labelLatest.labels.values[0]!.node = repair.node;
  assert.deepEqual(issueWrite(pin, labelOriginal, labelLatest, { labels: [] }), { kind: 'refused', reason: 'uncomparable' });
  assert.deepEqual(issueWrite(pin, labelOriginal, labelLatest, { title: 'Latch inspected' }), title);
  assert.deepEqual(issueWrite(pin, labelOriginal, labelLatest, { assignees: [] }), {
    kind: 'edit', request: { repository: pin, id: held.id, assigneeIds: [] },
  });
  const labelNameEdited = issueOf(issuePayload({
    assignees: people([joiner]),
    labels: people([repair], 'labels'),
  }));
  assert.deepEqual(issueWrite(pin, labelOriginal, labelNameEdited, { labels: [] }), {
    kind: 'edit', request: { repository: pin, id: held.id, labelIds: [] },
  });
  assert.deepEqual(
    issueWrite(pin, JSON.parse(JSON.stringify(labelOriginal)), JSON.parse(JSON.stringify(labelNameEdited)), { labels: [] }),
    { kind: 'edit', request: { repository: pin, id: held.id, labelIds: [] } },
  );
  labelNameEdited.labels.values[0]!.name = 'other label';
  assert.deepEqual(issueWrite(pin, labelOriginal, labelNameEdited, { labels: [] }), { kind: 'refused', reason: 'uncomparable' });

  const evidenceEdited = issueOf(issuePayload({
    assignees: people([joiner]),
    labels: people([repair], 'labels'),
  }));
  const evidencePage0 = evidenceEdited.assignees.pages[0];
  if (isPlainObject(evidencePage0) && Array.isArray(evidencePage0.values) && isPlainObject(evidencePage0.values[0])) {
    evidencePage0.values[0].node = lead.node;
  }
  assert.equal(evidenceEdited.assignees.values[0]?.node, joiner.node);
  assert.deepEqual(issueWrite(pin, original, evidenceEdited, { assignees: [] }), { kind: 'refused', reason: 'uncomparable' });
  assert.deepEqual(issueWrite(pin, original, evidenceEdited, { title: 'Latch inspected' }), title);

  const earlier = verifiedComments(held.id, [{ id: 'C_rain', body: description }]);
  const later = verifiedComments(held.id, [{ id: 'C_rain', body: description }]);
  assert.deepEqual(commentsAbsent(pin, held.id, earlier, later), []);
  assert.equal(later.kind, 'comments');
  if (later.kind === 'comments') {
    const commentPage0 = later.pages[0];
    assert.equal(isPlainObject(commentPage0) && Array.isArray(commentPage0.comments), true);
    if (isPlainObject(commentPage0) && Array.isArray(commentPage0.comments)) {
      assert.notEqual(later.comments[0], commentPage0.comments[0]);
    }
    later.comments[0]!.id = 'C_other';
  }
  assert.equal(commentsAbsent(pin, held.id, earlier, later), 'unknown');
  assert.equal(commentsAbsent(pin, held.id, JSON.parse(JSON.stringify(earlier)), JSON.parse(JSON.stringify(later))), 'unknown');

  const multiCommentPages = (obs: string) => observed([
    commentPage(held.id, null, 'comments-1', true, [{ id: 'C_rain', body: 'First.' }]),
    commentPage(held.id, 'comments-1', null, false, [{ id: 'C_follow', body: 'Second.' }]),
  ], obs);
  const unconfirmedMultiBefore = assembleComments(pin, held.id, multiCommentPages('obs-mc1'));
  const unconfirmedMultiAfter = assembleComments(pin, held.id, multiCommentPages('obs-mc3'));
  const onlyFirst = verifiedComments(held.id, [{ id: 'C_rain', body: 'First.' }]);
  assert.equal(commentsAbsent(pin, held.id, unconfirmedMultiBefore, onlyFirst), 'unknown');
  const multiBefore = confirmCommentsOf(unconfirmedMultiBefore, multiCommentPages('obs-mc2'));
  const multiAfter = confirmCommentsOf(unconfirmedMultiAfter, multiCommentPages('obs-mc4'));
  assert.deepEqual(commentsAbsent(pin, held.id, multiBefore, onlyFirst), ['C_follow']);
  assert.deepEqual(
    commentsAbsent(pin, held.id, JSON.parse(JSON.stringify(multiBefore)), JSON.parse(JSON.stringify(onlyFirst))),
    ['C_follow'],
  );
  multiAfter.comments[1]!.body = 'Edited in memory.';
  assert.equal(commentsAbsent(pin, held.id, multiBefore, multiAfter), 'unknown');
  assert.equal(commentsAbsent(pin, held.id, multiAfter, onlyFirst), 'unknown');
  multiBefore.comments[0]!.id = 'C_changed';
  assert.equal(commentsAbsent(pin, held.id, multiBefore, onlyFirst), 'unknown');
  const earlierBodyEdited = verifiedComments(held.id, [{ id: 'C_rain', body: 'First.' }]);
  if (earlierBodyEdited.kind === 'comments') earlierBodyEdited.comments[0]!.body = 'Altered earlier.';
  assert.equal(commentsAbsent(pin, held.id, earlierBodyEdited, onlyFirst), 'unknown');

  const incomingPin = { repository: pin.repository, id: pin.id, node: pin.node };
  const incomingActor = { login: joiner.login, node: joiner.node };
  const incomingLabel = { name: repair.name, node: repair.node };
  const incomingComment = { id: 'C_rain', body: 'Checked.' };
  const incomingPageRepo = { repository: pin.repository, id: pin.id, node: pin.node };
  const incomingIssueRepo = repository();
  const incomingAssigneeValues = [incomingActor];
  const incomingLabelValues = [incomingLabel];
  const incomingCommentValues = [incomingComment];
  const incomingPayload = issuePayload({
    repository: incomingIssueRepo,
    assignees: [memberPage(held.id, null, null, false, incomingAssigneeValues, incomingPageRepo)],
    labels: [memberPage(held.id, null, null, false, incomingLabelValues, incomingPageRepo, 'labels')],
  });
  const incomingCommentPages = [commentPage(held.id, null, null, false, incomingCommentValues, incomingPageRepo)];
  const readBack = readIssue(incomingPin, held, incomingPayload);
  const assembled = assembleComments(incomingPin, held.id, incomingCommentPages);
  assert.equal(readBack.kind, 'issue');
  assert.equal(assembled.kind, 'comments');
  incomingPin.repository = 'cedar-mill/tasks';
  incomingPin.node = 'R_cedar_mill';
  incomingIssueRepo.repository = 'cedar-mill/tasks';
  incomingIssueRepo.node = 'R_cedar_mill';
  incomingPageRepo.repository = 'cedar-mill/tasks';
  incomingPageRepo.node = 'R_cedar_mill';
  incomingActor.login = 'cm-hand';
  incomingActor.node = 'U_cm_hand';
  incomingLabel.name = 'cedar mark';
  incomingLabel.node = 'L_cedar_mark';
  incomingComment.id = 'C_other';
  incomingComment.body = 'Changed outside.';
  incomingAssigneeValues.push(lead);
  incomingLabelValues.push(door);
  incomingCommentValues.push({ id: 'C_extra', body: 'Extra.' });
  if (readBack.kind === 'issue') {
    assert.deepEqual(readBack.issue.repository, pin);
    assert.deepEqual(readBack.issue.assignees.values, [joiner]);
    assert.deepEqual(readBack.issue.labels.values, [repair]);
    assert.deepEqual(issueWrite(pin, readBack.issue, readBack.issue, { assignees: [], labels: [] }), {
      kind: 'edit', request: { repository: pin, id: held.id, assigneeIds: [], labelIds: [] },
    });
    const repoPage = readBack.issue.assignees.pages[0];
    assert.equal(isPlainObject(repoPage) && isPlainObject(repoPage.repository), true);
    if (isPlainObject(repoPage) && isPlainObject(repoPage.repository)) {
      assert.notEqual(readBack.issue.repository, repoPage.repository);
    }
    readBack.issue.repository.repository = 'northbank/field-repairs';
    readBack.issue.url = 'https://github.com/northbank/field-repairs/issues/14';
    if (isPlainObject(repoPage) && isPlainObject(repoPage.repository)) {
      assert.equal(repoPage.repository.repository, pin.repository);
    }
    const compared = compareIssue(pin, original, readBack.issue, { title: 'Latch inspected' });
    assert.equal(compared.kind, 'compared');
    if (compared.kind === 'compared' && compared.assignees.kind === 'unchanged') {
      assert.equal(compared.identity, 'renamed');
    }
    const built = issueWrite(pin, original, readBack.issue, { title: 'Latch inspected' });
    assert.equal(built.kind, 'edit');
    if (built.kind === 'edit') {
      built.request.repository.node = 'R_cedar_mill';
      assert.equal(readBack.issue.repository.node, pin.node);
    }
  }
  if (assembled.kind === 'comments') {
    assert.deepEqual(assembled.repository, pin);
    assert.deepEqual(assembled.comments, [{ id: 'C_rain', body: 'Checked.' }]);
    assert.deepEqual(commentsAbsent(pin, held.id, assembled, verifiedComments(held.id, [])), ['C_rain']);
    const commentRepoPage = assembled.pages[0];
    if (isPlainObject(commentRepoPage) && isPlainObject(commentRepoPage.repository)) {
      assert.notEqual(assembled.repository, commentRepoPage.repository);
      assembled.repository.repository = 'northbank/field-repairs';
      assert.equal(commentRepoPage.repository.repository, pin.repository);
    }
  }
  const commentReq = issueCommentRequest(pin, subject, { issue: held.id, body: 'Checked.' });
  assert.equal(commentReq.kind, 'comment');
  if (commentReq.kind === 'comment') {
    commentReq.request.repository.node = 'R_cedar_mill';
    assert.equal(subject.repository.node, pin.node);
  }
});

test('stored page entries stay unknown until checked, and bad entries only affect their collection', () => {
  const title = { kind: 'edit' as const, request: { repository: pin, id: held.id, title: 'Latch inspected' } };
  const original = issueOf(issuePayload({
    assignees: people([joiner]),
    labels: people([repair], 'labels'),
  }));
  const empty = issueOf(issuePayload({
    assignees: people([]),
    labels: people([], 'labels'),
  }));
  const readObjectKeys = (entries: readonly unknown[]): string[][] => {
    const keys: string[][] = [];
    for (const entry of entries) {
      if (typeof entry === 'object' && entry !== null && !Array.isArray(entry)) {
        keys.push(Object.keys(entry));
      }
    }
    return keys;
  };

  const wrongPages: readonly unknown[][] = [
    [null],
    ['not-a-page'],
    [42],
    [[]],
    [{ wrong: true }],
    [original.assignees.pages[0], null],
  ];
  for (const pages of wrongPages) {
    const candidate: unknown = JSON.parse(JSON.stringify(original));
    if (typeof candidate === 'object' && candidate !== null && 'assignees' in candidate) {
      (candidate as { assignees: { pages: unknown[] } }).assignees.pages = pages;
    }
    assert.equal(isGitHubIssueSnapshot(candidate), true);
    if (isGitHubIssueSnapshot(candidate)) {
      // @ts-expect-error stored page entries are unknown until narrowed by a consumer
      const _unsafeKeys = () => Object.keys(candidate.assignees.pages[0]);
      // @ts-expect-error stored page entries are unknown until narrowed by a consumer
      const _unsafeObject = (): object => candidate.assignees.pages[0];
      void _unsafeKeys;
      void _unsafeObject;
      assert.doesNotThrow(() => readObjectKeys(candidate.assignees.pages));
    }
    const compared = compareIssue(pin, original, candidate, { title: 'Latch inspected', assignees: [], labels: [] });
    assert.equal(compared.kind, 'compared');
    if (compared.kind === 'compared') {
      assert.equal(compared.assignees.kind, 'uncomparable');
      assert.deepEqual(compared.title, { kind: 'local', value: 'Latch inspected' });
      assert.deepEqual(compared.labels, { kind: 'local', value: [] });
    }
    assert.deepEqual(issueWrite(pin, original, candidate, { assignees: [] }), { kind: 'refused', reason: 'uncomparable' });
    assert.deepEqual(issueWrite(pin, original, candidate, { assignees: [lead] }), { kind: 'refused', reason: 'uncomparable' });
    assert.deepEqual(issueWrite(pin, original, candidate, { title: 'Latch inspected' }), title);
    assert.deepEqual(issueWrite(pin, original, candidate, { labels: [] }), {
      kind: 'edit', request: { repository: pin, id: held.id, labelIds: [] },
    });
  }

  const badEmptyDisplay = JSON.parse(JSON.stringify(empty)) as GitHubIssueSnapshot;
  badEmptyDisplay.assignees.pages = [null];
  assert.equal(isGitHubIssueSnapshot(badEmptyDisplay), true);
  assert.deepEqual(issueWrite(pin, original, badEmptyDisplay, { assignees: [] }), { kind: 'refused', reason: 'uncomparable' });
  assert.deepEqual(issueWrite(pin, empty, badEmptyDisplay, { assignees: [lead] }), { kind: 'refused', reason: 'uncomparable' });
  assert.deepEqual(issueWrite(pin, badEmptyDisplay, empty, { assignees: [] }), { kind: 'refused', reason: 'uncomparable' });
  const badEmptyCompared = compareIssue(pin, empty, badEmptyDisplay, { assignees: [] });
  assert.equal(badEmptyCompared.kind, 'compared');
  if (badEmptyCompared.kind === 'compared') assert.equal(badEmptyCompared.assignees.kind, 'uncomparable');
  assert.deepEqual(issueWrite(pin, empty, badEmptyDisplay, { assignees: [] }), { kind: 'unchanged' });
  assert.deepEqual(issueWrite(pin, empty, badEmptyDisplay, { title: 'Latch inspected', assignees: [] }), title);
  assert.deepEqual(issueWrite(pin, original, badEmptyDisplay, { title: 'Latch inspected' }), title);

  const badLabels = JSON.parse(JSON.stringify(original)) as GitHubIssueSnapshot;
  badLabels.labels.pages = [null];
  assert.equal(isGitHubIssueSnapshot(badLabels), true);
  assert.deepEqual(issueWrite(pin, original, badLabels, { labels: [] }), { kind: 'refused', reason: 'uncomparable' });
  assert.deepEqual(issueWrite(pin, original, badLabels, { title: 'Latch inspected' }), title);
  assert.deepEqual(issueWrite(pin, original, badLabels, { assignees: [] }), {
    kind: 'edit', request: { repository: pin, id: held.id, assigneeIds: [] },
  });

  const foreignBad = JSON.parse(JSON.stringify(badEmptyDisplay)) as GitHubIssueSnapshot;
  foreignBad.repository = { repository: 'cedar-mill/tasks', id: 7, node: 'R_cedar_mill' };
  foreignBad.url = 'https://github.com/cedar-mill/tasks/issues/14';
  assert.deepEqual(compareIssue(pin, original, foreignBad, { title: 'Latch inspected' }), { kind: 'identity', identity: 'foreign' });
  assert.deepEqual(issueWrite(pin, original, foreignBad, { title: 'Latch inspected' }), { kind: 'refused', reason: 'identity' });
  const staleBad = JSON.parse(JSON.stringify(badEmptyDisplay)) as GitHubIssueSnapshot;
  staleBad.id = 'I_other_door';
  assert.deepEqual(compareIssue(pin, original, staleBad, { title: 'Latch inspected' }), { kind: 'identity', identity: 'stale_number' });
  assert.deepEqual(issueWrite(pin, original, staleBad, { title: 'Latch inspected' }), { kind: 'refused', reason: 'identity' });
  assert.deepEqual(issueWrite(pin, original, badEmptyDisplay, { title: 'Latch inspected', notes: privateNote, token: access, done: true }), {
    kind: 'refused', reason: 'edit',
  });

  const sparsePage = new Array(1);
  const trailingHole = [original.assignees.pages[0], ,];
  for (const pages of [sparsePage, trailingHole]) {
    const holeSnapshot = { ...original, assignees: { ...original.assignees, pages } };
    assert.equal(isGitHubIssueSnapshot(holeSnapshot), false);
    assert.deepEqual(compareIssue(pin, original, holeSnapshot, { title: 'Latch inspected' }), { kind: 'refused' });
    assert.deepEqual(issueWrite(pin, original, holeSnapshot, { title: 'Latch inspected' }), { kind: 'refused', reason: 'edit' });
  }
  const holeLabels = { ...original, labels: { ...original.labels, pages: new Array(1) } };
  assert.equal(isGitHubIssueSnapshot(holeLabels), false);
  assert.deepEqual(issueWrite(pin, original, holeLabels, { title: 'Latch inspected' }), { kind: 'refused', reason: 'edit' });
  const holeValues = { ...original, assignees: { ...original.assignees, values: new Array(1) } };
  assert.equal(isGitHubIssueSnapshot(holeValues), false);
  assert.deepEqual(issueWrite(pin, original, holeValues, { title: 'Latch inspected' }), { kind: 'refused', reason: 'edit' });

  const badIncomingIssue = issueOf(issuePayload({ assignees: [null], labels: people([repair], 'labels') }));
  assert.equal(badIncomingIssue.assignees.coverage, 'failed');
  assert.deepEqual(badIncomingIssue.assignees.values, []);
  assert.deepEqual(badIncomingIssue.assignees.pages, [{ failed: true }]);
  assert.deepEqual(issueWrite(pin, original, badIncomingIssue, { assignees: [] }), { kind: 'refused', reason: 'uncomparable' });
  assert.deepEqual(issueWrite(pin, original, badIncomingIssue, { title: 'Latch inspected' }), title);

  const earlier = verifiedComments(held.id, [{ id: 'C_rain', body: 'Checked.' }]);
  assert.equal(earlier.kind, 'comments');
  if (earlier.kind === 'comments') {
    // @ts-expect-error stored comment page entries are unknown until narrowed by a consumer
    const _unsafeCommentKeys = () => Object.keys(earlier.pages[0]);
    // @ts-expect-error stored comment page entries are unknown until narrowed by a consumer
    const _unsafeCommentObject = (): object => earlier.pages[0];
    void _unsafeCommentKeys;
    void _unsafeCommentObject;
    assert.deepEqual(readObjectKeys(earlier.pages), [['collection', 'type', 'repository', 'issue', 'requested', 'returned', 'has_next_page', 'comments']]);
  }
  const badCommentPages: readonly unknown[][] = [
    [null],
    ['not-a-page'],
    [42],
    [[]],
    [{ wrong: true }],
    [earlier.kind === 'comments' ? earlier.pages[0] : null, null],
  ];
  for (const pages of badCommentPages) {
    const damaged = JSON.parse(JSON.stringify(earlier)) as { comments: unknown[]; pages: unknown[] };
    damaged.pages = pages;
    assert.equal(commentsAbsent(pin, held.id, earlier, damaged), 'unknown');
    assert.equal(commentsAbsent(pin, held.id, damaged, earlier), 'unknown');
    const emptyDamaged = { ...damaged, comments: [] };
    assert.equal(commentsAbsent(pin, held.id, earlier, emptyDamaged), 'unknown');
    assert.equal(commentsAbsent(pin, held.id, emptyDamaged, earlier), 'unknown');
  }
  if (earlier.kind === 'comments') {
    const holeComments = { ...earlier, pages: new Array(1) };
    assert.equal(commentsAbsent(pin, held.id, earlier, holeComments), 'refused');
    assert.equal(commentsAbsent(pin, held.id, holeComments, earlier), 'refused');
  }
  const badIncomingComments = assembleComments(pin, held.id, [null]);
  assert.equal(badIncomingComments.kind, 'comments');
  if (badIncomingComments.kind === 'comments') {
    assert.equal(badIncomingComments.coverage, 'failed');
    assert.deepEqual(badIncomingComments.comments, []);
    assert.deepEqual(badIncomingComments.pages, [{ failed: true }]);
  }
  assert.equal(commentsAbsent(pin, held.id, earlier, badIncomingComments), 'unknown');
});

test('a rejected off-subject page leaves cursor progress to accepted pages and keeps later valid entries', () => {
  const cedar = { repository: 'cedar-mill/tasks', id: 7, node: 'R_cedar_mill' };
  const title = { kind: 'edit' as const, request: { repository: pin, id: held.id, title: 'Latch inspected' } };
  const foreignSecrets = [
    'C_foreign_issue', 'C_foreign_repo', 'C_foreign_pr',
    'Foreign issue comment.', 'Foreign repo comment.', 'Pull request comment.',
    'cm-hand', 'U_cm_hand', 'pr-actor', 'U_pr_actor',
    'foreign label', 'L_foreign', 'pr label', 'L_pr_label',
    'cedar-mill', 'R_cedar_mill', 'I_other_door', 'foreign-cursor',
  ];
  const noForeignText = (value: unknown) => {
    const encoded = JSON.stringify(value);
    for (const secret of foreignSecrets) assert.equal(encoded.includes(secret), false, secret);
  };

  // 1. Comments: baseline valid two-page walk vs. rejected page first, between (same cursor & bad-end), at a repeated cursor, and at the end.
  const commentP1 = commentPage(held.id, null, 'c1', true, [{ id: 'C_first', body: 'First.' }]);
  const commentP2 = commentPage(held.id, 'c1', null, false, [{ id: 'C_second', body: 'Second.' }]);
  const validComments = assembleComments(pin, held.id, [commentP1, commentP2]);
  assert.equal(validComments.kind, 'comments');
  if (validComments.kind !== 'comments') return;
  assert.equal(validComments.coverage, 'complete');
  assert.deepEqual(validComments.comments, [
    { id: 'C_first', body: 'First.' },
    { id: 'C_second', body: 'Second.' },
  ]);

  const rejectedComments = {
    wrongIssue: (requested: string | null, returned: string | null = null, hasNext = false) =>
      commentPage('I_other_door', requested, returned, hasNext, [{ id: 'C_foreign_issue', body: 'Foreign issue comment.' }]),
    foreignRepo: (requested: string | null, returned: string | null = null, hasNext = false) =>
      commentPage(held.id, requested, returned, hasNext, [{ id: 'C_foreign_repo', body: 'Foreign repo comment.' }], cedar),
    pullRequest: (requested: string | null, returned: string | null = null, hasNext = false) => ({
      ...commentPage(held.id, requested, returned, hasNext, [{ id: 'C_foreign_pr', body: 'Pull request comment.' }]),
      type: 'pull_request',
    }),
  };

  const commentPlacements: readonly { pages: unknown[]; markerIndex: number }[] = [
    { pages: [rejectedComments.wrongIssue(null, 'foreign-cursor', true), commentP1, commentP2], markerIndex: 0 },
    { pages: [rejectedComments.foreignRepo(null, null, false), commentP1, commentP2], markerIndex: 0 },
    { pages: [rejectedComments.pullRequest(null, null, true), commentP1, commentP2], markerIndex: 0 },
    { pages: [commentP1, rejectedComments.wrongIssue('c1', null, false), commentP2], markerIndex: 1 },
    { pages: [commentP1, rejectedComments.foreignRepo('c1', 'foreign-cursor', true), commentP2], markerIndex: 1 },
    { pages: [commentP1, rejectedComments.pullRequest('c1', null, true), commentP2], markerIndex: 1 },
    { pages: [commentP1, rejectedComments.wrongIssue(null, 'foreign-cursor', true), commentP2], markerIndex: 1 },
    { pages: [commentP1, rejectedComments.foreignRepo(null, null, false), commentP2], markerIndex: 1 },
    { pages: [commentP1, rejectedComments.pullRequest(null, null, true), commentP2], markerIndex: 1 },
    { pages: [commentP1, commentP2, rejectedComments.wrongIssue('c1', null, false)], markerIndex: 2 },
    { pages: [commentP1, commentP2, rejectedComments.foreignRepo('foreign-cursor', null, false)], markerIndex: 2 },
    { pages: [commentP1, commentP2, rejectedComments.pullRequest(null, null, true)], markerIndex: 2 },
  ];

  const singleComment = verifiedComments(held.id, [{ id: 'C_first', body: 'First.' }]);
  for (const { pages, markerIndex } of commentPlacements) {
    const initial = assembleComments(pin, held.id, pages);
    assert.equal(initial.kind, 'comments');
    if (initial.kind !== 'comments') continue;
    assert.equal(initial.coverage, 'parent');
    assert.deepEqual(initial.comments, validComments.comments);
    assert.equal(initial.pages.length, 3);
    assert.deepEqual(initial.pages[markerIndex], { rejected: true });
    noForeignText(initial);
    assert.equal(commentsAbsent(pin, held.id, validComments, initial), 'unknown');
    assert.equal(commentsAbsent(pin, held.id, initial, singleComment), 'unknown');

    const roundTripped = JSON.parse(JSON.stringify(initial)) as typeof initial;
    assert.equal(commentsAbsent(pin, held.id, validComments, roundTripped), 'unknown');
    assert.equal(commentsAbsent(pin, held.id, roundTripped, singleComment), 'unknown');
    const replayed = assembleComments(pin, held.id, roundTripped.pages);
    assert.equal(replayed.kind, 'comments');
    if (replayed.kind !== 'comments') continue;
    assert.equal(replayed.coverage, 'parent');
    assert.deepEqual(replayed.comments, validComments.comments);
    assert.deepEqual(replayed.pages, initial.pages);
    noForeignText(replayed);
  }

  // 2. Assignees and labels: baseline valid two-page walks vs. rejected pages in every placement and off-subject kind.
  const assigneeP1 = memberPage(held.id, null, 'a1', true, [joiner], pin, 'assignees');
  const assigneeP2 = memberPage(held.id, 'a1', null, false, [lead], pin, 'assignees');
  const labelP1 = memberPage(held.id, null, 'l1', true, [repair], pin, 'labels');
  const labelP2 = memberPage(held.id, 'l1', null, false, [door], pin, 'labels');
  const validIssue = issueOf(issuePayload({
    assignees: observed([assigneeP1, assigneeP2], 'obs-va1'),
    labels: observed([labelP1, labelP2], 'obs-vl1'),
  }));
  assert.equal(validIssue.assignees.coverage, 'complete');
  assert.equal(validIssue.labels.coverage, 'complete');
  assert.deepEqual(validIssue.assignees.values, [joiner, lead]);
  assert.deepEqual(validIssue.labels.values, [repair, door]);

  const rejectedAssignees = {
    wrongIssue: (requested: string | null, returned: string | null = null, hasNext = false) =>
      memberPage('I_other_door', requested, returned, hasNext, [{ login: 'cm-hand', node: 'U_cm_hand' }], pin, 'assignees'),
    foreignRepo: (requested: string | null, returned: string | null = null, hasNext = false) =>
      memberPage(held.id, requested, returned, hasNext, [{ login: 'cm-hand', node: 'U_cm_hand' }], cedar, 'assignees'),
    pullRequest: (requested: string | null, returned: string | null = null, hasNext = false) => ({
      ...memberPage(held.id, requested, returned, hasNext, [{ login: 'pr-actor', node: 'U_pr_actor' }], pin, 'assignees'),
      type: 'pull_request',
    }),
  };
  const rejectedLabels = {
    wrongIssue: (requested: string | null, returned: string | null = null, hasNext = false) =>
      memberPage('I_other_door', requested, returned, hasNext, [{ name: 'foreign label', node: 'L_foreign' }], pin, 'labels'),
    foreignRepo: (requested: string | null, returned: string | null = null, hasNext = false) =>
      memberPage(held.id, requested, returned, hasNext, [{ name: 'foreign label', node: 'L_foreign' }], cedar, 'labels'),
    pullRequest: (requested: string | null, returned: string | null = null, hasNext = false) => ({
      ...memberPage(held.id, requested, returned, hasNext, [{ name: 'pr label', node: 'L_pr_label' }], pin, 'labels'),
      type: 'pull_request',
    }),
  };

  const assigneePlacements: readonly { pages: unknown[]; markerIndex: number }[] = [
    { pages: [rejectedAssignees.wrongIssue(null, 'foreign-cursor', true), assigneeP1, assigneeP2], markerIndex: 0 },
    { pages: [assigneeP1, rejectedAssignees.wrongIssue('a1', null, false), assigneeP2], markerIndex: 1 },
    { pages: [assigneeP1, rejectedAssignees.foreignRepo('a1', null, true), assigneeP2], markerIndex: 1 },
    { pages: [assigneeP1, rejectedAssignees.pullRequest(null, 'foreign-cursor', true), assigneeP2], markerIndex: 1 },
    { pages: [assigneeP1, assigneeP2, rejectedAssignees.foreignRepo('a1', null, false)], markerIndex: 2 },
  ];
  const confirmedValidIssue = confirmIssueOf(validIssue, {
    assignees: observed([assigneeP1, assigneeP2], 'obs-va2'),
    labels: observed([labelP1, labelP2], 'obs-vl2'),
  });
  for (const { pages, markerIndex } of assigneePlacements) {
    const initial = issueOf(issuePayload({ assignees: pages, labels: observed([labelP1, labelP2], 'obs-il1') }));
    assert.equal(initial.assignees.coverage, 'parent');
    assert.deepEqual(initial.assignees.values, validIssue.assignees.values);
    assert.equal(initial.assignees.pages.length, 3);
    assert.deepEqual(initial.assignees.pages[markerIndex], { rejected: true });
    noForeignText(initial);
    assert.deepEqual(issueWrite(pin, confirmedValidIssue, initial, { assignees: [] }), { kind: 'refused', reason: 'uncomparable' });
    assert.deepEqual(issueWrite(pin, confirmedValidIssue, initial, { assignees: [latch] }), { kind: 'refused', reason: 'uncomparable' });
    assert.deepEqual(issueWrite(pin, confirmedValidIssue, initial, { title: 'Latch inspected' }), title);
    assert.deepEqual(issueWrite(pin, confirmedValidIssue, initial, { labels: [] }), { kind: 'refused', reason: 'uncomparable' });
    const confirmedInitialLabels = confirmIssueOf(initial, { labels: observed([labelP1, labelP2], 'obs-il2') });
    assert.deepEqual(issueWrite(pin, confirmedValidIssue, confirmedInitialLabels, { labels: [] }), {
      kind: 'edit', request: { repository: pin, id: held.id, labelIds: [] },
    });

    const reopened = JSON.parse(JSON.stringify(initial)) as GitHubIssueSnapshot;
    assert.deepEqual(issueWrite(pin, confirmedValidIssue, reopened, { assignees: [] }), { kind: 'refused', reason: 'uncomparable' });
    assert.deepEqual(issueWrite(pin, confirmedValidIssue, reopened, { title: 'Latch inspected' }), title);
    const replayed = issueOf(issuePayload({ assignees: reopened.assignees.pages, labels: [labelP1, labelP2] }));
    assert.equal(replayed.assignees.coverage, 'parent');
    assert.deepEqual(replayed.assignees.values, validIssue.assignees.values);
    assert.deepEqual(replayed.assignees.pages, initial.assignees.pages);
    noForeignText(replayed);
  }

  const labelPlacements: readonly { pages: unknown[]; markerIndex: number }[] = [
    { pages: [rejectedLabels.pullRequest(null, null, true), labelP1, labelP2], markerIndex: 0 },
    { pages: [labelP1, rejectedLabels.wrongIssue('l1', null, false), labelP2], markerIndex: 1 },
    { pages: [labelP1, rejectedLabels.foreignRepo('l1', 'foreign-cursor', true), labelP2], markerIndex: 1 },
    { pages: [labelP1, rejectedLabels.pullRequest(null, null, false), labelP2], markerIndex: 1 },
    { pages: [labelP1, labelP2, rejectedLabels.wrongIssue('l1', null, false)], markerIndex: 2 },
  ];
  for (const { pages, markerIndex } of labelPlacements) {
    const initial = issueOf(issuePayload({ assignees: observed([assigneeP1, assigneeP2], 'obs-ia1'), labels: pages }));
    assert.equal(initial.labels.coverage, 'parent');
    assert.deepEqual(initial.labels.values, validIssue.labels.values);
    assert.equal(initial.labels.pages.length, 3);
    assert.deepEqual(initial.labels.pages[markerIndex], { rejected: true });
    noForeignText(initial);
    assert.deepEqual(issueWrite(pin, confirmedValidIssue, initial, { labels: [] }), { kind: 'refused', reason: 'uncomparable' });
    assert.deepEqual(issueWrite(pin, confirmedValidIssue, initial, { title: 'Latch inspected' }), title);
    assert.deepEqual(issueWrite(pin, confirmedValidIssue, initial, { assignees: [] }), { kind: 'refused', reason: 'uncomparable' });
    const confirmedInitialAssignees = confirmIssueOf(initial, { assignees: observed([assigneeP1, assigneeP2], 'obs-ia2') });
    assert.deepEqual(issueWrite(pin, confirmedValidIssue, confirmedInitialAssignees, { assignees: [] }), {
      kind: 'edit', request: { repository: pin, id: held.id, assigneeIds: [] },
    });

    const reopened = JSON.parse(JSON.stringify(initial)) as GitHubIssueSnapshot;
    const replayed = issueOf(issuePayload({ assignees: [assigneeP1, assigneeP2], labels: reopened.labels.pages }));
    assert.equal(replayed.labels.coverage, 'parent');
    assert.deepEqual(replayed.labels.values, validIssue.labels.values);
    assert.deepEqual(replayed.labels.pages, initial.labels.pages);
    noForeignText(replayed);
  }

  // 3. Preserved behavior for genuine failures, repeated accepted cursors, gaps, same-node disputes, and ordinary multi-page coverage.
  const repeatedAcceptedAfterRejected = assembleComments(pin, held.id, [
    commentP1,
    rejectedComments.wrongIssue('c1', null, false),
    commentPage(held.id, null, null, false, [{ id: 'C_dup', body: 'Should not load.' }]),
  ]);
  assert.equal(repeatedAcceptedAfterRejected.kind, 'comments');
  if (repeatedAcceptedAfterRejected.kind === 'comments') {
    assert.equal(repeatedAcceptedAfterRejected.coverage, 'parent');
    assert.deepEqual(repeatedAcceptedAfterRejected.comments, [{ id: 'C_first', body: 'First.' }]);
    assert.deepEqual(repeatedAcceptedAfterRejected.pages[1], { rejected: true });
    assert.deepEqual(repeatedAcceptedAfterRejected.pages[2], { failed: true });
    assert.equal(JSON.stringify(repeatedAcceptedAfterRejected).includes('C_dup'), false);
  }

  const genuineFailureStops = assembleComments(pin, held.id, [
    commentP1,
    { issue: held.id, requested: 'c1', failed: true },
    commentP2,
  ]);
  assert.equal(genuineFailureStops.kind, 'comments');
  if (genuineFailureStops.kind === 'comments') {
    assert.equal(genuineFailureStops.coverage, 'failed');
    assert.deepEqual(genuineFailureStops.comments, [{ id: 'C_first', body: 'First.' }]);
    assert.deepEqual(genuineFailureStops.pages[1], { failed: true });
    assert.equal(genuineFailureStops.pages.length, 2);
  }

  const disputeAcrossRejected = issueOf(issuePayload({
    assignees: [
      assigneeP1,
      memberPage('I_other_door', 'a1', null, false, [{ ...joiner, login: 'nb-foreign-dispute' }], pin, 'assignees'),
      memberPage(held.id, 'a1', 'a2', true, [lead], pin, 'assignees'),
      memberPage(held.id, 'a2', null, false, [{ ...joiner, login: 'nb-changed' }, latch], pin, 'assignees'),
    ],
  }));
  assert.equal(disputeAcrossRejected.assignees.coverage, 'parent');
  assert.deepEqual(disputeAcrossRejected.assignees.values, [lead, latch]);
  assert.equal(JSON.stringify(disputeAcrossRejected.assignees).includes('nb-foreign-dispute'), false);
  assert.equal(JSON.stringify(disputeAcrossRejected.assignees).includes('nb-joiner'), false);
  assert.equal(JSON.stringify(disputeAcrossRejected.assignees).includes('nb-changed'), false);

  const foreignNotDisputing = issueOf(issuePayload({
    assignees: [
      assigneeP1,
      memberPage('I_other_door', 'a1', null, false, [{ ...joiner, login: 'nb-foreign-dispute' }], pin, 'assignees'),
      assigneeP2,
    ],
  }));
  assert.equal(foreignNotDisputing.assignees.coverage, 'parent');
  assert.deepEqual(foreignNotDisputing.assignees.values, [joiner, lead]);
  assert.equal(JSON.stringify(foreignNotDisputing.assignees).includes('nb-foreign-dispute'), false);

  // Ordinary multi-page coverage decisions without rejected pages remain exact.
  const threeAssigneePages = [
    Object.assign(memberPage(held.id, null, 'a1', true, [joiner]), { total_count: 3 }),
    Object.assign(memberPage(held.id, 'a1', 'a2', true, [lead]), { total_count: 3 }),
    Object.assign(memberPage(held.id, 'a2', null, false, [latch]), { total_count: 3 }),
  ];
  const threePageComplete = issueOf(issuePayload({ assignees: observed(threeAssigneePages, 'obs-3p1') }));
  assert.equal(threePageComplete.assignees.coverage, 'complete');
  assert.deepEqual(threePageComplete.assignees.values, [joiner, lead, latch]);
  assert.deepEqual(issueWrite(pin, threePageComplete, threePageComplete, { assignees: [] }), { kind: 'refused', reason: 'uncomparable' });
  const confirmedThreePage = confirmIssueOf(threePageComplete, { assignees: observed(threeAssigneePages, 'obs-3p2') });
  assert.deepEqual(issueWrite(pin, confirmedThreePage, confirmedThreePage, { assignees: [] }), {
    kind: 'edit', request: { repository: pin, id: held.id, assigneeIds: [] },
  });

  const multiTail = issueOf(issuePayload({
    assignees: [
      memberPage(held.id, 'a1', 'a2', true, [lead]),
      memberPage(held.id, 'a2', null, false, [latch]),
    ],
  }));
  assert.equal(multiTail.assignees.coverage, 'tail');
  assert.deepEqual(multiTail.assignees.values, [lead, latch]);

  const multiResumed = issueOf(issuePayload({
    assignees: [
      memberPage(held.id, 'a1', 'a2', true, [lead]),
      memberPage(held.id, 'a2', 'a3', true, [latch]),
    ],
  }));
  assert.equal(multiResumed.assignees.coverage, 'resumed');
  assert.deepEqual(multiResumed.assignees.values, [lead, latch]);

  const multiPartial = issueOf(issuePayload({
    assignees: [
      memberPage(held.id, null, 'a1', true, [joiner]),
      memberPage(held.id, 'a1', 'a2', true, [lead]),
    ],
  }));
  assert.equal(multiPartial.assignees.coverage, 'partial');
  assert.deepEqual(multiPartial.assignees.values, [joiner, lead]);

  const multiGap = issueOf(issuePayload({
    assignees: [
      memberPage(held.id, null, 'a1', true, [joiner]),
      memberPage(held.id, 'a9', null, false, [lead]),
    ],
  }));
  assert.equal(multiGap.assignees.coverage, 'gap');
  assert.deepEqual(multiGap.assignees.values, [joiner, lead]);
});

test('duplicate nodes across or within pages stay incomplete and preserve evidence across serialization', () => {
  const title = { kind: 'edit' as const, request: { repository: pin, id: held.id, title: 'Latch inspected' } };
  const original = issueOf(issuePayload({
    assignees: [memberPage(held.id, null, null, false, [joiner, lead])],
    labels: [memberPage(held.id, null, null, false, [repair, door], pin, 'labels')],
  }));

  // 1. Cross-page assignee overlap (A, A, B with no total_count while C shifts ahead of A) cannot clear unseen C.
  const overlappedAssignees = issueOf(issuePayload({
    assignees: [
      memberPage(held.id, null, 'c1', true, [joiner]),
      memberPage(held.id, 'c1', 'c2', true, [joiner]),
      memberPage(held.id, 'c2', null, false, [lead]),
    ],
    labels: [memberPage(held.id, null, null, false, [repair, door], pin, 'labels')],
  }));
  assert.equal(overlappedAssignees.assignees.coverage, 'repeated');
  assert.deepEqual(overlappedAssignees.assignees.values, [joiner, lead]);
  assert.deepEqual(issueWrite(pin, original, overlappedAssignees, { assignees: [] }), { kind: 'refused', reason: 'uncomparable' });
  assert.deepEqual(issueWrite(pin, original, overlappedAssignees, { assignees: [latch] }), { kind: 'refused', reason: 'uncomparable' });
  assert.deepEqual(issueWrite(pin, original, overlappedAssignees, { title: 'Latch inspected' }), title);
  assert.deepEqual(issueWrite(pin, original, overlappedAssignees, { labels: [] }), {
    kind: 'edit', request: { repository: pin, id: held.id, labelIds: [] },
  });

  // Preserved after JSON serialization, even if a caller relabels coverage to 'complete'.
  const reopenedOverlap = JSON.parse(JSON.stringify(overlappedAssignees)) as GitHubIssueSnapshot;
  reopenedOverlap.assignees.coverage = 'complete';
  assert.deepEqual(issueWrite(pin, original, reopenedOverlap, { assignees: [] }), { kind: 'refused', reason: 'uncomparable' });
  const replayedOverlap = issueOf(issuePayload({ assignees: reopenedOverlap.assignees.pages }));
  assert.equal(replayedOverlap.assignees.coverage, 'repeated');
  assert.deepEqual(replayedOverlap.assignees.values, [joiner, lead]);

  // Prior incomplete walk as original never authorizes a destructive clear even when latest is fresh and complete.
  const freshStable = issueOf(issuePayload({
    assignees: observed([
      memberPage(held.id, null, 'f1', true, [joiner]),
      memberPage(held.id, 'f1', null, false, [lead]),
    ], 'obs-fs1'),
    labels: [memberPage(held.id, null, null, false, [repair, door], pin, 'labels')],
  }));
  assert.equal(freshStable.assignees.coverage, 'complete');
  assert.deepEqual(issueWrite(pin, overlappedAssignees, freshStable, { assignees: [] }), { kind: 'refused', reason: 'uncomparable' });
  assert.deepEqual(issueWrite(pin, overlappedAssignees, freshStable, { title: 'Latch inspected' }), title);

  // Repeated delivery triggering verified fresh complete reads of a stable collection restores safe editing.
  const freshAgainPages = (obs: string) => observed([
    memberPage(held.id, null, 'g1', true, [joiner]),
    memberPage(held.id, 'g1', null, false, [lead]),
  ], obs);
  const freshAgain = issueOf(issuePayload({
    assignees: freshAgainPages('obs-fs3'),
    labels: [memberPage(held.id, null, null, false, [repair, door], pin, 'labels')],
  }));
  assert.deepEqual(issueWrite(pin, freshStable, freshAgain, { assignees: [] }), { kind: 'refused', reason: 'uncomparable' });
  const confirmedFreshStable = confirmIssueOf(freshStable, { assignees: freshAgainPages('obs-fs2') });
  const confirmedFreshAgain = confirmIssueOf(freshAgain, { assignees: freshAgainPages('obs-fs4') });
  assert.deepEqual(issueWrite(pin, confirmedFreshStable, confirmedFreshAgain, { assignees: [] }), {
    kind: 'edit', request: { repository: pin, id: held.id, assigneeIds: [] },
  });

  // 2. Within-page and across-page duplicates across all three collections (assignees, labels, comments).
  const samePageAssignees = issueOf(issuePayload({
    assignees: [memberPage(held.id, null, null, false, [joiner, joiner, lead])],
  }));
  assert.equal(samePageAssignees.assignees.coverage, 'repeated');
  assert.deepEqual(samePageAssignees.assignees.values, [joiner, lead]);
  assert.deepEqual(issueWrite(pin, original, samePageAssignees, { assignees: [] }), { kind: 'refused', reason: 'uncomparable' });
  assert.equal(issueOf(issuePayload({ assignees: JSON.parse(JSON.stringify(samePageAssignees.assignees.pages)) })).assignees.coverage, 'repeated');

  const samePageLabels = issueOf(issuePayload({
    labels: [memberPage(held.id, null, null, false, [repair, repair, door], pin, 'labels')],
  }));
  const crossPageLabels = issueOf(issuePayload({
    labels: [
      memberPage(held.id, null, 'l1', true, [repair], pin, 'labels'),
      memberPage(held.id, 'l1', null, false, [repair, door], pin, 'labels'),
    ],
  }));
  for (const candidate of [samePageLabels, crossPageLabels]) {
    assert.equal(candidate.labels.coverage, 'repeated');
    assert.deepEqual(candidate.labels.values, [repair, door]);
    assert.deepEqual(issueWrite(pin, original, candidate, { labels: [] }), { kind: 'refused', reason: 'uncomparable' });
    assert.deepEqual(issueWrite(pin, original, candidate, { title: 'Latch inspected' }), title);
    const replayed = issueOf(issuePayload({ labels: JSON.parse(JSON.stringify(candidate.labels.pages)) }));
    assert.equal(replayed.labels.coverage, 'repeated');
    assert.deepEqual(replayed.labels.values, [repair, door]);
  }

  const cleanComments = verifiedComments(held.id, [
    { id: 'C_old', body: 'Old.' },
    { id: 'C_rain', body: 'Checked.' },
  ]);
  const samePageComments = assembleComments(pin, held.id, [
    commentPage(held.id, null, null, false, [
      { id: 'C_rain', body: 'Checked.' },
      { id: 'C_rain', body: 'Checked.' },
      { id: 'C_follow', body: 'Next.' },
    ]),
  ]);
  const crossPageComments = assembleComments(pin, held.id, [
    commentPage(held.id, null, 'c1', true, [{ id: 'C_rain', body: 'Checked.' }]),
    commentPage(held.id, 'c1', null, false, [
      { id: 'C_rain', body: 'Checked.' },
      { id: 'C_follow', body: 'Next.' },
    ]),
  ]);
  for (const candidate of [samePageComments, crossPageComments]) {
    assert.equal(candidate.kind, 'comments');
    if (candidate.kind !== 'comments') continue;
    assert.equal(candidate.coverage, 'repeated');
    assert.deepEqual(candidate.comments, [
      { id: 'C_rain', body: 'Checked.' },
      { id: 'C_follow', body: 'Next.' },
    ]);
    assert.equal(commentsAbsent(pin, held.id, cleanComments, candidate), 'unknown');
    assert.equal(commentsAbsent(pin, held.id, candidate, cleanComments), 'unknown');
    const reopened = JSON.parse(JSON.stringify(candidate)) as typeof candidate;
    reopened.coverage = 'complete';
    assert.equal(commentsAbsent(pin, held.id, cleanComments, reopened), 'unknown');
    const replayed = assembleComments(pin, held.id, reopened.pages);
    assert.equal(replayed.kind, 'comments');
    if (replayed.kind === 'comments') {
      assert.equal(replayed.coverage, 'repeated');
      assert.deepEqual(replayed.comments, candidate.comments);
    }
  }

  // 3. Optional total_count, contradictions, repeat-then-conflict, untrusted page, and distinct nodes with equal text.
  const overlapWithMatchingTotal = issueOf(issuePayload({
    assignees: [
      Object.assign(memberPage(held.id, null, 'c1', true, [joiner]), { total_count: 2 }),
      Object.assign(memberPage(held.id, 'c1', null, false, [joiner, lead]), { total_count: 2 }),
    ],
  }));
  assert.equal(overlapWithMatchingTotal.assignees.coverage, 'repeated');
  assert.deepEqual(issueWrite(pin, original, overlapWithMatchingTotal, { assignees: [] }), { kind: 'refused', reason: 'uncomparable' });

  const contradictoryTotals = issueOf(issuePayload({
    assignees: [
      Object.assign(memberPage(held.id, null, 'c1', true, [joiner]), { total_count: 2 }),
      Object.assign(memberPage(held.id, 'c1', null, false, [lead]), { total_count: 3 }),
    ],
  }));
  assert.equal(contradictoryTotals.assignees.coverage, 'failed');
  assert.deepEqual(issueWrite(pin, original, contradictoryTotals, { assignees: [] }), { kind: 'refused', reason: 'uncomparable' });

  // Identical repeat followed by conflicting value removes all prior copies so neither value survives serialization.
  const repeatThenConflict = issueOf(issuePayload({
    assignees: [
      memberPage(held.id, null, 'c1', true, [joiner]),
      memberPage(held.id, 'c1', 'c2', true, [joiner]),
      memberPage(held.id, 'c2', null, false, [{ ...joiner, login: 'nb-other' }, lead]),
    ],
  }));
  assert.equal(repeatThenConflict.assignees.coverage, 'failed');
  assert.deepEqual(repeatThenConflict.assignees.values, [lead]);
  assert.equal(JSON.stringify(repeatThenConflict.assignees).includes('nb-joiner'), false);
  assert.equal(JSON.stringify(repeatThenConflict.assignees).includes('nb-other'), false);
  const replayedConflict = issueOf(issuePayload({ assignees: JSON.parse(JSON.stringify(repeatThenConflict.assignees.pages)) }));
  assert.equal(replayedConflict.assignees.coverage, 'failed');
  assert.deepEqual(replayedConflict.assignees.values, [lead]);
  assert.equal(JSON.stringify(replayedConflict.assignees).includes('nb-joiner'), false);

  const repeatCommentThenConflict = assembleComments(pin, held.id, [
    commentPage(held.id, null, 'c1', true, [{ id: 'C_latch', body: 'First.' }]),
    commentPage(held.id, 'c1', 'c2', true, [{ id: 'C_latch', body: 'First.' }]),
    commentPage(held.id, 'c2', null, false, [
      { id: 'C_latch', body: 'Changed.' },
      { id: 'C_keep', body: 'Kept.' },
    ]),
  ]);
  assert.equal(repeatCommentThenConflict.kind, 'comments');
  if (repeatCommentThenConflict.kind === 'comments') {
    assert.equal(repeatCommentThenConflict.coverage, 'failed');
    assert.deepEqual(repeatCommentThenConflict.comments, [{ id: 'C_keep', body: 'Kept.' }]);
    assert.equal(JSON.stringify(repeatCommentThenConflict).includes('First.'), false);
    assert.equal(JSON.stringify(repeatCommentThenConflict).includes('Changed.'), false);
  }

  // Distinct nodes with equal text stay complete across labels and comments.
  const equalLabelPages = [
    memberPage(held.id, null, 'l1', true, [{ name: 'repair', node: 'L_repair_1' }], pin, 'labels'),
    memberPage(held.id, 'l1', null, false, [{ name: 'repair', node: 'L_repair_2' }], pin, 'labels'),
  ];
  const equalTextLabels = issueOf(issuePayload({ labels: observed(equalLabelPages, 'obs-el1') }));
  assert.equal(equalTextLabels.labels.coverage, 'complete');
  assert.equal(equalTextLabels.labels.values.length, 2);
  assert.deepEqual(issueWrite(pin, equalTextLabels, equalTextLabels, { labels: [] }), { kind: 'refused', reason: 'uncomparable' });
  const confirmedEqualLabels = confirmIssueOf(equalTextLabels, { labels: observed(equalLabelPages, 'obs-el2') });
  assert.deepEqual(issueWrite(pin, confirmedEqualLabels, confirmedEqualLabels, { labels: [] }), {
    kind: 'edit', request: { repository: pin, id: held.id, labelIds: [] },
  });

  const equalCommentPages = [
    commentPage(held.id, null, 'c1', true, [{ id: 'C_rain', body: 'Checked.' }]),
    commentPage(held.id, 'c1', null, false, [{ id: 'C_follow', body: 'Checked.' }]),
  ];
  const equalTextComments = assembleComments(pin, held.id, observed(equalCommentPages, 'obs-ec1'));
  assert.equal(equalTextComments.kind, 'comments');
  if (equalTextComments.kind === 'comments') {
    assert.equal(equalTextComments.coverage, 'complete');
    assert.equal(equalTextComments.comments.length, 2);
    assert.equal(commentsAbsent(pin, held.id, cleanComments, equalTextComments), 'unknown');
    const confirmedEqualComments = confirmCommentsOf(equalTextComments, observed(equalCommentPages, 'obs-ec2'));
    assert.deepEqual(commentsAbsent(pin, held.id, cleanComments, confirmedEqualComments), ['C_old']);
  }
});

test('held node and held number are distinguished across read, compare, and write', () => {
  const cedar = { repository: 'cedar-mill/tasks', id: 7, node: 'R_cedar_mill' };
  const original = issueOf(issuePayload());
  const renamedRepo = repository('northbank/field-repairs');

  // Four combinations inside the pinned private repository (original name and verified rename).
  const sameNodeSameNumber = read(issuePayload());
  assert.equal(sameNodeSameNumber.kind, 'issue');
  if (sameNodeSameNumber.kind === 'issue') {
    assert.equal(sameNodeSameNumber.renamed, false);
    assert.equal(sameNodeSameNumber.number_moved, false);
  }
  const sameNodeMoved = read(issuePayload({
    number: 19,
    repository: renamedRepo,
    url: 'https://github.com/northbank/field-repairs/issues/19',
  }));
  assert.equal(sameNodeMoved.kind, 'issue');
  if (sameNodeMoved.kind === 'issue') {
    assert.equal(sameNodeMoved.renamed, true);
    assert.equal(sameNodeMoved.number_moved, true);
    const comparedMoved = compareIssue(pin, original, sameNodeMoved.issue, { title: 'Side door latch' });
    assert.equal(comparedMoved.kind, 'compared');
    if (comparedMoved.kind === 'compared') {
      assert.equal(comparedMoved.identity, 'renamed');
      assert.equal(comparedMoved.number, 'moved');
    }
    assert.deepEqual(issueWrite(pin, original, sameNodeMoved.issue, { title: 'Side door latch' }), {
      kind: 'edit', request: { repository: destination(sameNodeMoved.issue.repository), id: held.id, title: 'Side door latch' },
    });
  }

  // Different node at held number -> genuine stale_number.
  const reusedHeldNumber = read(issuePayload({
    id: 'I_other_door',
    number: held.number,
    repository: renamedRepo,
    url: `https://github.com/northbank/field-repairs/issues/${held.number}`,
    title: 'Reused number title',
  }));
  assert.deepEqual(reusedHeldNumber, {
    kind: 'stale_number', held_id: held.id, found_id: 'I_other_door', number: held.number,
  });
  const reusedSnap = issueOf(issuePayload({
    id: 'I_other_door',
    number: held.number,
    url: `https://github.com/northbank/repairs/issues/${held.number}`,
    title: 'Reused number title',
  }), null);
  assert.deepEqual(compareIssue(pin, original, reusedSnap, { title: 'Side door latch' }), {
    kind: 'identity', identity: 'stale_number',
  });
  assert.deepEqual(issueWrite(pin, original, reusedSnap, { title: 'Side door latch' }), {
    kind: 'refused', reason: 'identity',
  });

  // Different node at another number -> unavailable / refused (never stale_number).
  const crossNumber = read(issuePayload({
    id: 'I_other_door',
    number: 19,
    url: 'https://github.com/northbank/repairs/issues/19',
    title: 'Unrelated issue',
  }));
  assert.deepEqual(crossNumber, { kind: 'unavailable' });
  assert.equal(JSON.stringify(crossNumber).includes('I_other_door'), false);
  assert.equal(JSON.stringify(crossNumber).includes('Unrelated issue'), false);
  const crossNumberRenamed = read(issuePayload({
    id: 'I_other_door',
    number: 19,
    repository: renamedRepo,
    url: 'https://github.com/northbank/field-repairs/issues/19',
    title: 'Unrelated renamed issue',
  }));
  assert.deepEqual(crossNumberRenamed, { kind: 'unavailable' });
  const crossNumberSnap = issueOf(issuePayload({
    id: 'I_other_door',
    number: 19,
    url: 'https://github.com/northbank/repairs/issues/19',
    title: 'Unrelated issue',
  }), null);
  assert.deepEqual(compareIssue(pin, original, crossNumberSnap, { title: 'Side door latch' }), { kind: 'refused' });
  const crossNumberWrite = issueWrite(pin, original, crossNumberSnap, { title: 'Side door latch' });
  assert.deepEqual(crossNumberWrite, { kind: 'refused', reason: 'identity' });
  assert.equal(JSON.stringify(crossNumberWrite).includes('Side door latch'), false);
  assert.equal(JSON.stringify(crossNumberWrite).includes('Unrelated issue'), false);

  // Same number in another repository (both same node and different node) -> foreign_destination / foreign / identity.
  for (const id of [held.id, 'I_other_door']) {
    const foreignRead = read(issuePayload({
      id,
      number: held.number,
      repository: repository(cedar.repository, cedar.id, cedar.node),
      url: `https://github.com/${cedar.repository}/issues/${held.number}`,
      title: 'Cedar same number',
    }));
    assert.deepEqual(foreignRead, { kind: 'foreign_destination' });
    assert.equal(JSON.stringify(foreignRead).includes('Cedar same number'), false);
    const foreignSnap = readIssue(cedar, null, issuePayload({
      id,
      number: held.number,
      repository: repository(cedar.repository, cedar.id, cedar.node),
      url: `https://github.com/${cedar.repository}/issues/${held.number}`,
      assignees: [memberPage(id, null, null, false, [joiner], cedar)],
      labels: [memberPage(id, null, null, false, [repair], cedar, 'labels')],
    }));
    assert.equal(foreignSnap.kind, 'issue');
    if (foreignSnap.kind === 'issue') {
      assert.deepEqual(compareIssue(pin, original, foreignSnap.issue, { title: 'Side door latch' }), {
        kind: 'identity', identity: 'foreign',
      });
      assert.deepEqual(issueWrite(pin, original, foreignSnap.issue, { title: 'Side door latch' }), {
        kind: 'refused', reason: 'identity',
      });
    }
  }

  // PR and public access protection remain intact.
  assert.deepEqual(read({ kind: 'pull_request', number: held.number, repository: repository() }), {
    kind: 'pull_request', number: held.number, repository: pin,
  });
  assert.deepEqual(read(issuePayload({
    id: 'I_other_door',
    number: 19,
    repository: repository(pin.repository, pin.id, pin.node, 'PUBLIC'),
    url: 'https://github.com/northbank/repairs/issues/19',
  })), { kind: 'unavailable' });
  assert.deepEqual(read(issuePayload({
    repository: repository(pin.repository, pin.id, pin.node, 'PUBLIC'),
  })), { kind: 'unavailable' });
});

test('a promised continuation must advance and agree with any supplied total across serialization', () => {
  const title = { kind: 'edit' as const, request: { repository: pin, id: held.id, title: 'Latch inspected' } };
  const withTotal = <T extends Record<string, unknown>>(page: T, total?: number) =>
    total === undefined ? page : Object.assign(page, { total_count: total });
  const original = issueOf(issuePayload({
    assignees: [memberPage(held.id, null, null, false, [joiner])],
    labels: [memberPage(held.id, null, null, false, [repair], pin, 'labels')],
  }));
  const earlierComments = verifiedComments(held.id, [
    { id: 'C_old', body: 'Old.' },
    { id: 'C_keep', body: 'Keep.' },
  ]);

  // 1. Exhausted total with continuation + trailing empty page across assignees, labels, and comments.
  const assigneeContradictions: readonly { pages: unknown[]; expectedValues: readonly typeof joiner[] }[] = [
    // Head exhausts total 1 with more=true, then trailing empty page.
    {
      pages: [
        withTotal(memberPage(held.id, null, 'p2', true, [joiner]), 1),
        withTotal(memberPage(held.id, 'p2', null, false, []), 1),
      ],
      expectedValues: [joiner],
    },
    // Non-initial page exhausts total 2 with more=true, then trailing empty page.
    {
      pages: [
        memberPage(held.id, null, 'p2', true, [joiner]),
        withTotal(memberPage(held.id, 'p2', 'p3', true, [lead]), 2),
        withTotal(memberPage(held.id, 'p3', null, false, []), 2),
      ],
      expectedValues: [joiner, lead],
    },
    // Total on page 1 (2), omitted on page 2 which reaches 2 with more=true.
    {
      pages: [
        withTotal(memberPage(held.id, null, 'p2', true, [joiner]), 2),
        memberPage(held.id, 'p2', 'p3', true, [lead]),
      ],
      expectedValues: [joiner, lead],
    },
    // Total omitted on page 1 (more=true, 1 item), first appears as 1 on page 2.
    {
      pages: [
        memberPage(held.id, null, 'p2', true, [joiner]),
        withTotal(memberPage(held.id, 'p2', null, false, []), 1),
      ],
      expectedValues: [joiner],
    },
    // Leading empty page with continuation followed by populated page.
    {
      pages: [
        memberPage(held.id, null, 'p2', true, []),
        memberPage(held.id, 'p2', null, false, [joiner]),
      ],
      expectedValues: [joiner],
    },
    // Trailing empty page after continuation with no total_count.
    {
      pages: [
        memberPage(held.id, null, 'p2', true, [joiner]),
        memberPage(held.id, 'p2', null, false, []),
      ],
      expectedValues: [joiner],
    },
    // Middle empty page in a three-page walk.
    {
      pages: [
        memberPage(held.id, null, 'p2', true, [joiner]),
        memberPage(held.id, 'p2', 'p3', true, []),
        memberPage(held.id, 'p3', null, false, [lead]),
      ],
      expectedValues: [joiner, lead],
    },
    // Zero total with continuation.
    {
      pages: [withTotal(memberPage(held.id, null, 'p2', true, []), 0)],
      expectedValues: [],
    },
    // Empty page at a non-head cursor.
    {
      pages: [memberPage(held.id, 'p2', null, false, [])],
      expectedValues: [],
    },
  ];
  for (const { pages, expectedValues } of assigneeContradictions) {
    const snap = issueOf(issuePayload({
      assignees: pages,
      labels: [memberPage(held.id, null, null, false, [repair], pin, 'labels')],
    }));
    assert.equal(snap.assignees.coverage, 'failed');
    assert.deepEqual(snap.assignees.values, expectedValues);
    assert.deepEqual(issueWrite(pin, original, snap, { assignees: [] }), { kind: 'refused', reason: 'uncomparable' });
    assert.deepEqual(issueWrite(pin, original, snap, { assignees: [latch] }), { kind: 'refused', reason: 'uncomparable' });
    assert.deepEqual(issueWrite(pin, original, snap, { title: 'Latch inspected' }), title);
    assert.deepEqual(issueWrite(pin, original, snap, { labels: [] }), {
      kind: 'edit', request: { repository: pin, id: held.id, labelIds: [] },
    });
    const reopened = JSON.parse(JSON.stringify(snap)) as GitHubIssueSnapshot;
    reopened.assignees.coverage = 'complete';
    assert.deepEqual(issueWrite(pin, original, reopened, { assignees: [] }), { kind: 'refused', reason: 'uncomparable' });
    assert.deepEqual(issueWrite(pin, original, reopened, { title: 'Latch inspected' }), title);
    const replayed = issueOf(issuePayload({ assignees: reopened.assignees.pages }));
    assert.equal(replayed.assignees.coverage, 'failed');
    assert.deepEqual(replayed.assignees.values, expectedValues);
  }

  // Labels: exhausted total and leading/trailing empty pages.
  const labelCases: readonly { pages: unknown[]; expectedValues: readonly typeof repair[] }[] = [
    {
      pages: [
        withTotal(memberPage(held.id, null, 'l2', true, [repair], pin, 'labels'), 1),
        withTotal(memberPage(held.id, 'l2', null, false, [], pin, 'labels'), 1),
      ],
      expectedValues: [repair],
    },
    {
      pages: [
        memberPage(held.id, null, 'l2', true, [], pin, 'labels'),
        memberPage(held.id, 'l2', null, false, [repair], pin, 'labels'),
      ],
      expectedValues: [repair],
    },
    {
      pages: [
        memberPage(held.id, null, 'l2', true, [repair], pin, 'labels'),
        memberPage(held.id, 'l2', null, false, [], pin, 'labels'),
      ],
      expectedValues: [repair],
    },
  ];
  for (const { pages, expectedValues } of labelCases) {
    const snap = issueOf(issuePayload({
      assignees: [memberPage(held.id, null, null, false, [joiner])],
      labels: pages,
    }));
    assert.equal(snap.labels.coverage, 'failed');
    assert.deepEqual(snap.labels.values, expectedValues);
    assert.deepEqual(issueWrite(pin, original, snap, { labels: [] }), { kind: 'refused', reason: 'uncomparable' });
    assert.deepEqual(issueWrite(pin, original, snap, { title: 'Latch inspected' }), title);
    assert.deepEqual(issueWrite(pin, original, snap, { assignees: [] }), {
      kind: 'edit', request: { repository: pin, id: held.id, assigneeIds: [] },
    });
    const reopened = JSON.parse(JSON.stringify(snap)) as GitHubIssueSnapshot;
    reopened.labels.coverage = 'complete';
    assert.deepEqual(issueWrite(pin, original, reopened, { labels: [] }), { kind: 'refused', reason: 'uncomparable' });
    const replayed = issueOf(issuePayload({ labels: reopened.labels.pages }));
    assert.equal(replayed.labels.coverage, 'failed');
    assert.deepEqual(replayed.labels.values, expectedValues);
  }

  // Comments: exhausted total, non-initial contradiction, leading/trailing empty pages never infer C_old absent.
  const commentCases: readonly { pages: unknown[]; expectedIds: readonly string[] }[] = [
    {
      pages: [
        withTotal(commentPage(held.id, null, 'c2', true, [{ id: 'C_keep', body: 'Keep.' }]), 1),
        withTotal(commentPage(held.id, 'c2', null, false, []), 1),
      ],
      expectedIds: ['C_keep'],
    },
    {
      pages: [
        commentPage(held.id, null, 'c2', true, [{ id: 'C_keep', body: 'Keep.' }]),
        withTotal(commentPage(held.id, 'c2', 'c3', true, [{ id: 'C_next', body: 'Next.' }]), 2),
        withTotal(commentPage(held.id, 'c3', null, false, []), 2),
      ],
      expectedIds: ['C_keep', 'C_next'],
    },
    {
      pages: [
        commentPage(held.id, null, 'c2', true, []),
        commentPage(held.id, 'c2', null, false, [{ id: 'C_keep', body: 'Keep.' }]),
      ],
      expectedIds: ['C_keep'],
    },
    {
      pages: [
        commentPage(held.id, null, 'c2', true, [{ id: 'C_keep', body: 'Keep.' }]),
        commentPage(held.id, 'c2', null, false, []),
      ],
      expectedIds: ['C_keep'],
    },
    {
      pages: [withTotal(commentPage(held.id, null, 'c2', true, []), 0)],
      expectedIds: [],
    },
  ];
  for (const { pages, expectedIds } of commentCases) {
    const assembled = assembleComments(pin, held.id, pages);
    assert.equal(assembled.kind, 'comments');
    if (assembled.kind !== 'comments') continue;
    assert.equal(assembled.coverage, 'failed');
    assert.deepEqual(assembled.comments.map((c) => c.id), expectedIds);
    assert.equal(commentsAbsent(pin, held.id, earlierComments, assembled), 'unknown');
    assert.equal(commentsAbsent(pin, held.id, assembled, earlierComments), 'unknown');
    const reopened = JSON.parse(JSON.stringify(assembled)) as typeof assembled;
    reopened.coverage = 'complete';
    assert.equal(commentsAbsent(pin, held.id, earlierComments, reopened), 'unknown');
    const replayed = assembleComments(pin, held.id, reopened.pages);
    assert.equal(replayed.kind, 'comments');
    if (replayed.kind === 'comments') {
      assert.equal(replayed.coverage, 'failed');
      assert.deepEqual(replayed.comments.map((c) => c.id), expectedIds);
    }
  }

  // 2. Valid sole empty head (with and without total 0), valid partial, ordinary two-page (total on page 1, page 2, both, or neither), and fresh full read.
  for (const emptyPages of [
    [memberPage(held.id, null, null, false, [])],
    [withTotal(memberPage(held.id, null, null, false, []), 0)],
  ]) {
    const emptySnap = issueOf(issuePayload({ assignees: emptyPages }));
    assert.equal(emptySnap.assignees.coverage, 'complete');
    assert.deepEqual(emptySnap.assignees.values, []);
    assert.deepEqual(issueWrite(pin, original, emptySnap, { assignees: [] }), { kind: 'unchanged' });
    const reopenedEmpty = JSON.parse(JSON.stringify(emptySnap)) as GitHubIssueSnapshot;
    assert.deepEqual(issueWrite(pin, original, reopenedEmpty, { assignees: [] }), { kind: 'unchanged' });
  }
  const emptyComments = assembleComments(pin, held.id, [withTotal(commentPage(held.id, null, null, false, []), 0)]);
  assert.equal(emptyComments.kind, 'comments');
  if (emptyComments.kind === 'comments') assert.equal(emptyComments.coverage, 'complete');
  assert.deepEqual(commentsAbsent(pin, held.id, earlierComments, emptyComments), ['C_old', 'C_keep']);

  const validPartial = issueOf(issuePayload({
    assignees: [withTotal(memberPage(held.id, null, 'p2', true, [joiner]), 2)],
  }));
  assert.equal(validPartial.assignees.coverage, 'partial');
  assert.deepEqual(validPartial.assignees.values, [joiner]);
  assert.deepEqual(issueWrite(pin, original, validPartial, { assignees: [] }), { kind: 'refused', reason: 'uncomparable' });
  assert.deepEqual(issueWrite(pin, original, validPartial, { title: 'Latch inspected' }), title);

  for (const twoPage of [
    [memberPage(held.id, null, 'p2', true, [joiner]), memberPage(held.id, 'p2', null, false, [lead])],
    [withTotal(memberPage(held.id, null, 'p2', true, [joiner]), 2), memberPage(held.id, 'p2', null, false, [lead])],
    [memberPage(held.id, null, 'p2', true, [joiner]), withTotal(memberPage(held.id, 'p2', null, false, [lead]), 2)],
    [withTotal(memberPage(held.id, null, 'p2', true, [joiner]), 2), withTotal(memberPage(held.id, 'p2', null, false, [lead]), 2)],
  ]) {
    const fresh = issueOf(issuePayload({ assignees: observed(twoPage, 'obs-tp1') }));
    assert.equal(fresh.assignees.coverage, 'complete');
    assert.deepEqual(fresh.assignees.values, [joiner, lead]);
    assert.deepEqual(issueWrite(pin, fresh, fresh, { assignees: [] }), { kind: 'refused', reason: 'uncomparable' });
    const confirmedFresh = confirmIssueOf(fresh, { assignees: observed(twoPage, 'obs-tp2') });
    assert.deepEqual(issueWrite(pin, confirmedFresh, confirmedFresh, { assignees: [] }), {
      kind: 'edit', request: { repository: pin, id: held.id, assigneeIds: [] },
    });
  }
});

test('unchanged verified original membership does not block independent edits on an incomplete latest list', () => {
  const title = { kind: 'edit' as const, request: { repository: pin, id: held.id, title: 'Latch inspected' } };
  const original = issueOf(issuePayload({
    assignees: people([joiner, lead]),
    labels: people([repair, door], 'labels'),
  }));
  const emptyOriginal = issueOf(issuePayload({
    assignees: people([]),
    labels: people([], 'labels'),
  }));
  const partialAssignees = issueOf(issuePayload({
    assignees: [memberPage(held.id, null, 'assignees-1', true, [joiner])],
    labels: people([repair, door], 'labels'),
  }));
  const invalidAssignees = JSON.parse(JSON.stringify(original)) as GitHubIssueSnapshot;
  invalidAssignees.assignees.pages = [null];
  const partialLabels = issueOf(issuePayload({
    assignees: people([joiner, lead]),
    labels: [memberPage(held.id, null, 'labels-1', true, [repair], pin, 'labels')],
  }));
  const invalidLabels = JSON.parse(JSON.stringify(original)) as GitHubIssueSnapshot;
  invalidLabels.labels.pages = [null];
  const renamedPartial = issueOf(issuePayload({
    repository: repository('northbank/field-repairs'),
    url: 'https://github.com/northbank/field-repairs/issues/14',
    assignees: [memberPage(held.id, null, 'assignees-1', true, [joiner], { ...pin, repository: 'northbank/field-repairs' })],
    labels: people([repair, door], 'labels'),
  }));

  const unchangedAssigneesCases = [
    [joiner, lead],
    [lead, joiner],
    [{ login: 'nb-lead-renamed', node: lead.node }, { login: 'nb-joiner-renamed', node: joiner.node }],
  ];
  for (const latest of [partialAssignees, invalidAssignees, JSON.parse(JSON.stringify(partialAssignees)) as GitHubIssueSnapshot]) {
    for (const proposedAssignees of unchangedAssigneesCases) {
      const compared = compareIssue(pin, original, latest, { title: 'Latch inspected', assignees: proposedAssignees });
      assert.equal(compared.kind, 'compared');
      if (compared.kind === 'compared') {
        assert.equal(compared.assignees.kind, 'uncomparable');
        assert.deepEqual(compared.title, { kind: 'local', value: 'Latch inspected' });
      }
      assert.deepEqual(issueWrite(pin, original, latest, { title: 'Latch inspected', assignees: proposedAssignees }), title);
      assert.deepEqual(issueWrite(pin, original, latest, { assignees: proposedAssignees }), { kind: 'unchanged' });
    }
    // Real changes (clear or replacement) still require complete comparable evidence on both lists.
    assert.deepEqual(issueWrite(pin, original, latest, { title: 'Latch inspected', assignees: [] }), { kind: 'refused', reason: 'uncomparable' });
    assert.deepEqual(issueWrite(pin, original, latest, { title: 'Latch inspected', assignees: [joiner, latch] }), { kind: 'refused', reason: 'uncomparable' });
    // Conflicting title still refuses even when assignees are unchanged.
    const retitled = { ...latest, title: 'Latch replaced remotely' };
    assert.deepEqual(issueWrite(pin, original, retitled, { title: 'Latch inspected', assignees: [lead, joiner] }), { kind: 'refused', reason: 'conflict' });
  }

  // Verified empty original allows unchanged [] on incomplete latest, while refusing a real addition.
  for (const latest of [partialAssignees, invalidAssignees]) {
    const compared = compareIssue(pin, emptyOriginal, latest, { title: 'Latch inspected', assignees: [] });
    assert.equal(compared.kind, 'compared');
    if (compared.kind === 'compared') assert.equal(compared.assignees.kind, 'uncomparable');
    assert.deepEqual(issueWrite(pin, emptyOriginal, latest, { title: 'Latch inspected', assignees: [] }), title);
    assert.deepEqual(issueWrite(pin, emptyOriginal, latest, { assignees: [] }), { kind: 'unchanged' });
    assert.deepEqual(issueWrite(pin, emptyOriginal, latest, { title: 'Latch inspected', assignees: [joiner] }), { kind: 'refused', reason: 'uncomparable' });
  }

  // Labels: same order, reordered, renamed display name, and empty original, both in-memory and after JSON round-trip.
  const unchangedLabelsCases = [
    [repair, door],
    [door, repair],
    [{ name: 'door latch', node: door.node }, { name: 'repair work', node: repair.node }],
  ];
  for (const latest of [partialLabels, invalidLabels, JSON.parse(JSON.stringify(partialLabels)) as GitHubIssueSnapshot]) {
    for (const proposedLabels of unchangedLabelsCases) {
      const compared = compareIssue(pin, original, latest, { title: 'Latch inspected', labels: proposedLabels });
      assert.equal(compared.kind, 'compared');
      if (compared.kind === 'compared') assert.equal(compared.labels.kind, 'uncomparable');
      assert.deepEqual(issueWrite(pin, original, latest, { title: 'Latch inspected', labels: proposedLabels }), title);
      assert.deepEqual(issueWrite(pin, original, latest, { labels: proposedLabels }), { kind: 'unchanged' });
    }
    assert.deepEqual(issueWrite(pin, original, latest, { title: 'Latch inspected', labels: [] }), { kind: 'refused', reason: 'uncomparable' });
    assert.deepEqual(issueWrite(pin, original, latest, { title: 'Latch inspected', labels: [door] }), { kind: 'refused', reason: 'uncomparable' });
  }
  assert.deepEqual(issueWrite(pin, emptyOriginal, partialLabels, { title: 'Latch inspected', labels: [] }), title);
  assert.deepEqual(issueWrite(pin, emptyOriginal, partialLabels, { labels: [] }), { kind: 'unchanged' });

  // Verified repository rename keeps unchanged membership non-blocking and targets the renamed repository.
  assert.deepEqual(issueWrite(pin, original, renamedPartial, { title: 'Latch inspected', assignees: [lead, joiner] }), {
    kind: 'edit', request: { repository: destination(renamedPartial.repository), id: held.id, title: 'Latch inspected' },
  });

  // A partial original alone cannot prove the selection unchanged.
  assert.deepEqual(issueWrite(pin, partialAssignees, original, { title: 'Latch inspected', assignees: [joiner] }), { kind: 'refused', reason: 'uncomparable' });
  assert.deepEqual(issueWrite(pin, partialAssignees, partialAssignees, { title: 'Latch inspected', assignees: [joiner] }), { kind: 'refused', reason: 'uncomparable' });
  assert.deepEqual(issueWrite(pin, partialLabels, original, { title: 'Latch inspected', labels: [repair] }), { kind: 'refused', reason: 'uncomparable' });

  // Identity and write-scope guards still apply.
  const foreignPartial = {
    ...partialAssignees,
    repository: { repository: 'cedar-mill/tasks', id: 7, node: 'R_cedar_mill' },
    url: 'https://github.com/cedar-mill/tasks/issues/14',
  };
  assert.deepEqual(issueWrite(pin, original, foreignPartial, { title: 'Latch inspected', assignees: [lead, joiner] }), { kind: 'refused', reason: 'identity' });
  assert.deepEqual(issueWrite(pin, original, partialAssignees, { title: 'Latch inspected', assignees: [lead, joiner], notes: privateNote }), { kind: 'refused', reason: 'edit' });
});

test('throwing own property getters on unknown pages are never invoked and only fail their collection', () => {
  const title = { kind: 'edit' as const, request: { repository: pin, id: held.id, title: 'Latch inspected' } };
  const original = issueOf(issuePayload({
    assignees: people([joiner, lead]),
    labels: people([repair], 'labels'),
  }));
  const earlierComments = verifiedComments(held.id, [{ id: 'C_rain', body: 'Checked.' }]);

  let invoked = 0;
  const withGetter = <T extends Record<string, unknown>>(base: T, prop: string): T => {
    const copy = { ...base };
    Object.defineProperty(copy, prop, {
      enumerable: true,
      configurable: true,
      get() {
        invoked += 1;
        throw new Error(`getter-invoked:${prop}`);
      },
    });
    return copy;
  };

  for (const prop of ['requested', 'returned', 'values', 'collection', 'type', 'repository', 'issue', 'has_next_page', 'total_count']) {
    const basePage = prop === 'total_count'
      ? Object.assign(memberPage(held.id, null, null, false, [joiner, lead]), { total_count: 2 })
      : memberPage(held.id, null, null, false, [joiner, lead]);
    const getterPage = withGetter(basePage, prop);
    const snap = JSON.parse(JSON.stringify(original)) as GitHubIssueSnapshot;
    snap.assignees.pages = [getterPage];
    assert.equal(isGitHubIssueSnapshot(snap), true);
    const compared = compareIssue(pin, original, snap, { title: 'Latch inspected' });
    assert.equal(compared.kind, 'compared');
    if (compared.kind === 'compared') {
      assert.equal(compared.assignees.kind, 'uncomparable');
      assert.deepEqual(compared.title, { kind: 'local', value: 'Latch inspected' });
    }
    assert.deepEqual(issueWrite(pin, original, snap, { title: 'Latch inspected' }), title);
    assert.deepEqual(issueWrite(pin, original, snap, { title: 'Latch inspected', assignees: [lead, joiner] }), title);
    assert.deepEqual(issueWrite(pin, original, snap, { assignees: [] }), { kind: 'refused', reason: 'uncomparable' });
    assert.deepEqual(issueWrite(pin, original, snap, { labels: [] }), {
      kind: 'edit', request: { repository: pin, id: held.id, labelIds: [] },
    });

    const readResult = readIssue(pin, held, issuePayload({
      assignees: [memberPage(held.id, null, 'p2', true, [joiner]), getterPage],
      labels: people([repair], 'labels'),
    }));
    assert.equal(readResult.kind, 'issue');
    if (readResult.kind === 'issue') {
      assert.equal(readResult.issue.assignees.coverage, 'failed');
      assert.deepEqual(readResult.issue.assignees.values, [joiner]);
      assert.deepEqual(readResult.issue.assignees.pages[1], { failed: true });
    }
  }

  // Labels page with throwing getter leaves title and assignees editable.
  const badLabelSnap = JSON.parse(JSON.stringify(original)) as GitHubIssueSnapshot;
  badLabelSnap.labels.pages = [withGetter(memberPage(held.id, null, null, false, [repair], pin, 'labels'), 'values')];
  assert.deepEqual(issueWrite(pin, original, badLabelSnap, { title: 'Latch inspected' }), title);
  assert.deepEqual(issueWrite(pin, original, badLabelSnap, { assignees: [] }), {
    kind: 'edit', request: { repository: pin, id: held.id, assigneeIds: [] },
  });
  assert.deepEqual(issueWrite(pin, original, badLabelSnap, { labels: [] }), { kind: 'refused', reason: 'uncomparable' });

  // Comment pages with throwing getters never invoke the getter in assembleComments or commentsAbsent.
  for (const prop of ['requested', 'returned', 'comments', 'collection', 'type', 'repository', 'issue', 'has_next_page', 'total_count']) {
    const basePage = prop === 'total_count'
      ? Object.assign(commentPage(held.id, null, null, false, [{ id: 'C_rain', body: 'Checked.' }]), { total_count: 1 })
      : commentPage(held.id, null, null, false, [{ id: 'C_rain', body: 'Checked.' }]);
    const getterPage = withGetter(basePage, prop);
    const assembled = assembleComments(pin, held.id, [
      commentPage(held.id, null, 'c2', true, [{ id: 'C_rain', body: 'Checked.' }]),
      getterPage,
    ]);
    assert.equal(assembled.kind, 'comments');
    if (assembled.kind === 'comments') {
      assert.equal(assembled.coverage, 'failed');
      assert.deepEqual(assembled.comments, [{ id: 'C_rain', body: 'Checked.' }]);
      assert.deepEqual(assembled.pages[1], { failed: true });
    }
    const stored = JSON.parse(JSON.stringify(earlierComments)) as { pages: unknown[] };
    stored.pages = [getterPage];
    assert.equal(commentsAbsent(pin, held.id, earlierComments, stored), 'unknown');
    assert.equal(commentsAbsent(pin, held.id, stored, earlierComments), 'unknown');
  }

  // Array-index getters inside page entries or pages array, and payload.kind getter, are never invoked.
  const getterList: unknown[] = [];
  Object.defineProperty(getterList, 0, {
    enumerable: true,
    configurable: true,
    get() {
      invoked += 1;
      throw new Error('getter-invoked:list[0]');
    },
  });
  getterList.length = 1;
  const listGetterSnap = JSON.parse(JSON.stringify(original)) as GitHubIssueSnapshot;
  listGetterSnap.assignees.pages = [memberPage(held.id, null, null, false, getterList)];
  assert.deepEqual(issueWrite(pin, original, listGetterSnap, { title: 'Latch inspected' }), title);
  assert.deepEqual(issueWrite(pin, original, listGetterSnap, { assignees: [] }), { kind: 'refused', reason: 'uncomparable' });

  const getterPages: unknown[] = [];
  Object.defineProperty(getterPages, 0, {
    enumerable: true,
    configurable: true,
    get() {
      invoked += 1;
      throw new Error('getter-invoked:pages[0]');
    },
  });
  getterPages.length = 1;
  const pagesGetterSnap = { ...original, assignees: { ...original.assignees, pages: getterPages } };
  assert.equal(isGitHubIssueSnapshot(pagesGetterSnap), false);
  assert.deepEqual(issueWrite(pin, original, pagesGetterSnap, { title: 'Latch inspected' }), { kind: 'refused', reason: 'edit' });

  const kindGetterPayload = withGetter(issuePayload(), 'kind');
  assert.deepEqual(readIssue(pin, held, kindGetterPayload), { kind: 'unavailable' });
  assert.equal(invoked, 0);
});

test('caller array iterators, overridden methods, and species cannot hide entries or throw', () => {
  let invoked = 0;
  const tamper = <T>(items: readonly T[], mode: 'empty-iterator' | 'throwing-iterator' | 'lying-methods'): T[] => {
    const arr = [...items];
    if (mode === 'empty-iterator') {
      Object.defineProperty(arr, Symbol.iterator, {
        configurable: true,
        value: function* () {},
      });
    } else if (mode === 'throwing-iterator') {
      Object.defineProperty(arr, Symbol.iterator, {
        configurable: true,
        get() {
          invoked += 1;
          throw new Error('iterator-invoked');
        },
      });
    } else {
      for (const method of ['every', 'map', 'filter', 'slice'] as const) {
        Object.defineProperty(arr, method, {
          configurable: true,
          value() {
            invoked += 1;
            if (method === 'every') return true;
            throw new Error(`method-invoked:${method}`);
          },
        });
      }
      const fakeCtor = {};
      Object.defineProperty(fakeCtor, Symbol.species, {
        configurable: true,
        get() {
          invoked += 1;
          throw new Error('species-invoked');
        },
      });
      Object.defineProperty(arr, 'constructor', { configurable: true, value: fakeCtor });
    }
    return arr;
  };

  const modes = ['empty-iterator', 'throwing-iterator', 'lying-methods'] as const;
  const baseline = issueOf(issuePayload({
    assignees: people([joiner]),
    labels: people([repair], 'labels'),
  }));
  const earlierComments = verifiedComments(held.id, [{ id: 'C_rain', body: 'Still here.' }]);

  for (const mode of modes) {
    // 1. Page values (assignees & labels) and pages arrays on readIssue.
    const readBack = readIssue(pin, held, issuePayload({
      assignees: tamper([memberPage(held.id, null, null, false, tamper([joiner], mode))], mode),
      labels: tamper([memberPage(held.id, null, null, false, tamper([repair], mode), pin, 'labels')], mode),
    }));
    assert.equal(readBack.kind, 'issue');
    if (readBack.kind !== 'issue') continue;
    assert.equal(readBack.issue.assignees.coverage, 'complete');
    assert.deepEqual(readBack.issue.assignees.values, [joiner]);
    assert.equal(readBack.issue.labels.coverage, 'complete');
    assert.deepEqual(readBack.issue.labels.values, [repair]);
    // Adding lead replaces [joiner] with [lead] only when proposed; repeating [joiner] is unchanged (never empty!).
    assert.deepEqual(issueWrite(pin, readBack.issue, readBack.issue, { assignees: tamper([joiner], mode) }), { kind: 'unchanged' });
    assert.deepEqual(issueWrite(pin, readBack.issue, readBack.issue, { assignees: tamper([lead], mode) }), {
      kind: 'edit', request: { repository: pin, id: held.id, assigneeIds: [lead.node] },
    });
    assert.deepEqual(issueWrite(pin, readBack.issue, readBack.issue, { labels: tamper([repair], mode) }), { kind: 'unchanged' });
    assert.deepEqual(issueWrite(pin, readBack.issue, readBack.issue, { labels: tamper([door], mode) }), {
      kind: 'edit', request: { repository: pin, id: held.id, labelIds: [door.node] },
    });

    // 2. Snapshot display values and saved pages arrays in isGitHubIssueSnapshot, compareIssue, and issueWrite.
    const tamperedSnap = {
      ...baseline,
      assignees: {
        ...baseline.assignees,
        values: tamper(baseline.assignees.values, mode),
        pages: tamper(baseline.assignees.pages, mode),
      },
      labels: {
        ...baseline.labels,
        values: tamper(baseline.labels.values, mode),
        pages: tamper(baseline.labels.pages, mode),
      },
    };
    assert.equal(isGitHubIssueSnapshot(tamperedSnap), true);
    assert.deepEqual(issueWrite(pin, tamperedSnap, tamperedSnap, { assignees: tamper([joiner], mode) }), { kind: 'unchanged' });
    assert.deepEqual(issueWrite(pin, tamperedSnap, tamperedSnap, { title: 'Latch inspected' }), {
      kind: 'edit', request: { repository: pin, id: held.id, title: 'Latch inspected' },
    });

    // Invalid element inside values is still caught even when .every is overridden to return true.
    const invalidElementSnap = {
      ...baseline,
      assignees: { ...baseline.assignees, values: tamper([{ login: 'bad login!', node: 'U_bad' }], mode) },
    };
    assert.equal(isGitHubIssueSnapshot(invalidElementSnap), false);

    // 3. Comments pages and assembly arrays in assembleComments and commentsAbsent.
    const laterComments = assembleComments(pin, held.id, tamper([
      commentPage(held.id, null, null, false, tamper([{ id: 'C_rain', body: 'Still here.' }], mode)),
    ], mode));
    assert.equal(laterComments.kind, 'comments');
    if (laterComments.kind === 'comments') {
      assert.equal(laterComments.coverage, 'complete');
      assert.deepEqual(laterComments.comments, [{ id: 'C_rain', body: 'Still here.' }]);
      const tamperedAssembly = {
        ...laterComments,
        comments: tamper(laterComments.comments, mode),
        pages: tamper(laterComments.pages, mode),
      };
      assert.deepEqual(commentsAbsent(pin, held.id, earlierComments, tamperedAssembly), []);
      assert.deepEqual(commentsAbsent(pin, held.id, tamperedAssembly, earlierComments), []);
    }
  }
  assert.equal(invoked, 0);
});

test('malformed off-subject pages are skipped without touching their content while selected-subject failures stop', () => {
  const cedar = { repository: 'cedar-mill/tasks', id: 7, node: 'R_cedar_mill' };
  const title = { kind: 'edit' as const, request: { repository: pin, id: held.id, title: 'Latch inspected' } };
  let invoked = 0;
  const withGetters = (base: Record<string, unknown>, props: readonly string[]) => {
    const copy = { ...base };
    for (const prop of props) {
      Object.defineProperty(copy, prop, {
        enumerable: true,
        configurable: true,
        get() {
          invoked += 1;
          throw new Error(`getter-invoked:${prop}`);
        },
      });
    }
    return copy;
  };
  const foreignSecrets = ['Foreign secret', 'bad cursor', 'I_other_door', 'cedar-mill', 'R_cedar_mill', 'cm-hand', 'foreign label'];
  const noForeignText = (value: unknown) => {
    const text = JSON.stringify(value);
    for (const secret of foreignSecrets) assert.equal(text.includes(secret), false, secret);
  };

  // 1. Comments: two valid pages around malformed off-subject pages (wrong issue, foreign repo, PR).
  const cP1 = commentPage(held.id, null, 'c1', true, [{ id: 'C_first', body: 'First.' }]);
  const cP2 = commentPage(held.id, 'c1', null, false, [{ id: 'C_second', body: 'Second.' }]);
  const validComments = assembleComments(pin, held.id, [cP1, cP2]);
  assert.equal(validComments.kind, 'comments');
  const malformedOffSubjectComments: unknown[] = [
    // Foreign issue with comments: null.
    { collection: 'comments', type: 'issue', repository: pin, issue: 'I_other_door', requested: 'c1', returned: null, has_next_page: false, comments: null },
    // Missing comments, missing cursors, missing has_next_page on foreign repository.
    { collection: 'comments', type: 'issue', repository: cedar, issue: held.id },
    // Malformed cursor and extra foreign text on PR page.
    { collection: 'comments', type: 'pull_request', repository: pin, issue: held.id, requested: 'bad cursor', returned: 'bad cursor', comments: 'Foreign secret', extra: 'Foreign secret' },
    // Throwing getters on comments, requested, returned, has_next_page, and total_count on an off-subject page.
    withGetters(commentPage('I_other_door', 'c1', null, false, []), ['comments', 'requested', 'returned']),
    withGetters(Object.assign(commentPage(held.id, 'c1', null, false, [], cedar), { total_count: 1 }), ['has_next_page', 'total_count']),
  ];
  for (const offPage of malformedOffSubjectComments) {
    const assembled = assembleComments(pin, held.id, [cP1, offPage, cP2]);
    assert.equal(assembled.kind, 'comments');
    if (assembled.kind !== 'comments') continue;
    assert.equal(assembled.coverage, 'parent');
    assert.deepEqual(assembled.comments, [
      { id: 'C_first', body: 'First.' },
      { id: 'C_second', body: 'Second.' },
    ]);
    assert.equal(assembled.pages.length, 3);
    assert.deepEqual(assembled.pages[1], { rejected: true });
    noForeignText(assembled);
    assert.equal(commentsAbsent(pin, held.id, validComments, assembled), 'unknown');
    assert.equal(commentsAbsent(pin, held.id, assembled, validComments), 'unknown');
    const replayed = assembleComments(pin, held.id, JSON.parse(JSON.stringify(assembled.pages)));
    assert.equal(replayed.kind, 'comments');
    if (replayed.kind === 'comments') {
      assert.equal(replayed.coverage, 'parent');
      assert.deepEqual(replayed.comments, assembled.comments);
      assert.deepEqual(replayed.pages, assembled.pages);
    }
  }

  // 2. Assignees and labels: two valid pages around malformed off-subject pages.
  const aP1 = memberPage(held.id, null, 'a1', true, [joiner]);
  const aP2 = memberPage(held.id, 'a1', null, false, [lead]);
  const lP1 = memberPage(held.id, null, 'l1', true, [repair], pin, 'labels');
  const lP2 = memberPage(held.id, 'l1', null, false, [door], pin, 'labels');
  const validIssue = issueOf(issuePayload({
    assignees: observed([aP1, aP2], 'obs-ma1'),
    labels: observed([lP1, lP2], 'obs-ml1'),
  }));
  const confirmedValidIssue = confirmIssueOf(validIssue, {
    assignees: observed([aP1, aP2], 'obs-ma2'),
    labels: observed([lP1, lP2], 'obs-ml2'),
  });

  for (const offAssignee of [
    { collection: 'assignees', type: 'issue', repository: pin, issue: 'I_other_door', requested: 'a1', returned: null, has_next_page: false, values: null },
    { collection: 'assignees', type: 'issue', repository: cedar, issue: held.id, requested: 'bad cursor' },
    withGetters({ collection: 'assignees', type: 'pull_request', repository: pin, issue: held.id }, ['values']),
  ]) {
    const snap = issueOf(issuePayload({ assignees: [aP1, offAssignee, aP2], labels: observed([lP1, lP2], 'obs-sl1') }));
    assert.equal(snap.assignees.coverage, 'parent');
    assert.deepEqual(snap.assignees.values, [joiner, lead]);
    assert.equal(snap.assignees.pages.length, 3);
    assert.deepEqual(snap.assignees.pages[1], { rejected: true });
    noForeignText(snap);
    assert.deepEqual(issueWrite(pin, validIssue, snap, { title: 'Latch inspected', assignees: [lead, joiner] }), { kind: 'refused', reason: 'uncomparable' });
    assert.deepEqual(issueWrite(pin, confirmedValidIssue, snap, { assignees: [] }), { kind: 'refused', reason: 'uncomparable' });
    assert.deepEqual(issueWrite(pin, confirmedValidIssue, snap, { title: 'Latch inspected' }), title);
    assert.deepEqual(issueWrite(pin, confirmedValidIssue, snap, { title: 'Latch inspected', assignees: [lead, joiner] }), title);
    assert.deepEqual(issueWrite(pin, confirmedValidIssue, snap, { labels: [] }), { kind: 'refused', reason: 'uncomparable' });
    const confirmedSnapLabels = confirmIssueOf(snap, { labels: observed([lP1, lP2], 'obs-sl2') });
    assert.deepEqual(issueWrite(pin, confirmedValidIssue, confirmedSnapLabels, { labels: [] }), {
      kind: 'edit', request: { repository: pin, id: held.id, labelIds: [] },
    });
    const replayed = issueOf(issuePayload({ assignees: JSON.parse(JSON.stringify(snap.assignees.pages)), labels: [lP1, lP2] }));
    assert.equal(replayed.assignees.coverage, 'parent');
    assert.deepEqual(replayed.assignees.values, [joiner, lead]);
  }

  for (const offLabel of [
    { collection: 'labels', type: 'issue', repository: pin, issue: 'I_other_door', values: null },
    { collection: 'labels', type: 'issue', repository: cedar, issue: held.id, requested: 'bad cursor' },
    withGetters({ collection: 'labels', type: 'pull_request', repository: pin, issue: held.id }, ['requested']),
  ]) {
    const snap = issueOf(issuePayload({ assignees: observed([aP1, aP2], 'obs-sa1'), labels: [lP1, offLabel, lP2] }));
    assert.equal(snap.labels.coverage, 'parent');
    assert.deepEqual(snap.labels.values, [repair, door]);
    assert.equal(snap.labels.pages.length, 3);
    assert.deepEqual(snap.labels.pages[1], { rejected: true });
    noForeignText(snap);
    assert.deepEqual(issueWrite(pin, confirmedValidIssue, snap, { labels: [] }), { kind: 'refused', reason: 'uncomparable' });
    assert.deepEqual(issueWrite(pin, confirmedValidIssue, snap, { title: 'Latch inspected' }), title);
    assert.deepEqual(issueWrite(pin, confirmedValidIssue, snap, { assignees: [] }), { kind: 'refused', reason: 'uncomparable' });
    const confirmedSnapAssignees = confirmIssueOf(snap, { assignees: observed([aP1, aP2], 'obs-sa2') });
    assert.deepEqual(issueWrite(pin, confirmedValidIssue, confirmedSnapAssignees, { assignees: [] }), {
      kind: 'edit', request: { repository: pin, id: held.id, assigneeIds: [] },
    });
  }

  // 3. Selected-subject failures, wrong collections, and unknown identities still fail and stop (never skip a required cursor).
  const stoppingCommentPages: unknown[] = [
    // Malformed list on selected subject.
    { collection: 'comments', type: 'issue', repository: pin, issue: held.id, requested: 'c1', returned: null, has_next_page: false, comments: null },
    // Missing fields on selected subject.
    { collection: 'comments', type: 'issue', repository: pin, issue: held.id },
    // Malformed cursor on selected subject.
    { ...commentPage(held.id, 'bad cursor', null, false, []), requested: 'bad cursor' },
    // Wrong collection even when pointing at another issue/repo.
    { collection: 'assignees', type: 'issue', repository: cedar, issue: 'I_other_door', requested: 'c1', returned: null, has_next_page: false, values: [] },
    // Unknown identity (null repository, invalid issue node, unknown type, missing envelope, getter on identity).
    { collection: 'comments', type: 'issue', repository: null, issue: 'I_other_door', requested: 'c1', returned: null, has_next_page: false, comments: [] },
    { collection: 'comments', type: 'issue', repository: cedar, issue: '', requested: 'c1', returned: null, has_next_page: false, comments: [] },
    { collection: 'comments', type: 'discussion', repository: cedar, issue: 'I_other_door', requested: 'c1', returned: null, has_next_page: false, comments: [] },
    withGetters(commentPage('I_other_door', 'c1', null, false, []), ['repository']),
    withGetters(commentPage('I_other_door', 'c1', null, false, []), ['issue']),
    withGetters(commentPage('I_other_door', 'c1', null, false, []), ['type']),
    withGetters(commentPage('I_other_door', 'c1', null, false, []), ['collection']),
  ];
  for (const badPage of stoppingCommentPages) {
    const assembled = assembleComments(pin, held.id, [cP1, badPage, cP2]);
    assert.equal(assembled.kind, 'comments');
    if (assembled.kind !== 'comments') continue;
    assert.equal(assembled.coverage, 'failed');
    assert.deepEqual(assembled.comments, [{ id: 'C_first', body: 'First.' }]);
    assert.equal(assembled.pages.length, 2);
    assert.deepEqual(assembled.pages[1], { failed: true });
    assert.equal(commentsAbsent(pin, held.id, validComments, assembled), 'unknown');
  }

  for (const badAssigneePage of [
    { collection: 'assignees', type: 'issue', repository: pin, issue: held.id, requested: 'a1', returned: null, has_next_page: false, values: null },
    { collection: 'assignees', type: 'issue', repository: pin, issue: held.id, requested: 'bad cursor', returned: null, has_next_page: false, values: [] },
    { collection: 'labels', type: 'issue', repository: cedar, issue: 'I_other_door', requested: 'a1', returned: null, has_next_page: false, values: [] },
    { collection: 'assignees', type: 'issue', repository: null, issue: 'I_other_door', values: [] },
  ]) {
    const snap = issueOf(issuePayload({ assignees: [aP1, badAssigneePage, aP2], labels: [lP1, lP2] }));
    assert.equal(snap.assignees.coverage, 'failed');
    assert.deepEqual(snap.assignees.values, [joiner]);
    assert.equal(snap.assignees.pages.length, 2);
    assert.deepEqual(snap.assignees.pages[1], { failed: true });
    assert.deepEqual(issueWrite(pin, validIssue, snap, { assignees: [] }), { kind: 'refused', reason: 'uncomparable' });
    assert.deepEqual(issueWrite(pin, validIssue, snap, { title: 'Latch inspected' }), title);
  }
  assert.equal(invoked, 0);
});

test('missing-field entries keep readable values while saved disputes stay distinct across JSON reads', () => {
  const title = { kind: 'edit' as const, request: { repository: pin, id: held.id, title: 'Latch inspected' } };
  const baseline = issueOf(issuePayload({
    assignees: people([joiner, lead]),
    labels: people([repair, door], 'labels'),
  }));
  const earlierComments = verifiedComments(held.id, [
    { id: 'C_rain', body: 'Checked.' },
    { id: 'C_next', body: 'Next.' },
  ]);

  const checkAssigneeReplay = (pages: unknown[], expectedValues: readonly typeof joiner[], forbidden: readonly string[] = []) => {
    let currentPages: unknown = pages;
    for (let pass = 0; pass < 3; pass += 1) {
      const snap = issueOf(issuePayload({ assignees: currentPages, labels: people([repair, door], 'labels') }));
      assert.equal(snap.assignees.coverage, 'failed');
      assert.deepEqual(snap.assignees.values, expectedValues);
      assert.deepEqual(issueWrite(pin, baseline, snap, { assignees: [] }), { kind: 'refused', reason: 'uncomparable' });
      assert.deepEqual(issueWrite(pin, baseline, snap, { title: 'Latch inspected' }), title);
      const serialized = JSON.stringify(snap.assignees);
      for (const word of forbidden) assert.equal(serialized.includes(word), false, word);
      currentPages = JSON.parse(JSON.stringify(snap.assignees.pages));
    }
    return currentPages as unknown[];
  };

  const checkLabelReplay = (pages: unknown[], expectedValues: readonly typeof repair[], forbidden: readonly string[] = []) => {
    let currentPages: unknown = pages;
    for (let pass = 0; pass < 3; pass += 1) {
      const snap = issueOf(issuePayload({ assignees: people([joiner, lead]), labels: currentPages }));
      assert.equal(snap.labels.coverage, 'failed');
      assert.deepEqual(snap.labels.values, expectedValues);
      assert.deepEqual(issueWrite(pin, baseline, snap, { labels: [] }), { kind: 'refused', reason: 'uncomparable' });
      assert.deepEqual(issueWrite(pin, baseline, snap, { title: 'Latch inspected' }), title);
      const serialized = JSON.stringify(snap.labels);
      for (const word of forbidden) assert.equal(serialized.includes(word), false, word);
      currentPages = JSON.parse(JSON.stringify(snap.labels.pages));
    }
    return currentPages as unknown[];
  };

  const checkCommentReplay = (pages: unknown[], expectedComments: readonly { id: string; body: string }[], forbidden: readonly string[] = []) => {
    let currentPages: unknown = pages;
    for (let pass = 0; pass < 3; pass += 1) {
      const assembled = assembleComments(pin, held.id, currentPages);
      assert.equal(assembled.kind, 'comments');
      if (assembled.kind !== 'comments') throw new Error('expected comments');
      assert.equal(assembled.coverage, 'failed');
      assert.deepEqual(assembled.comments, expectedComments);
      assert.equal(commentsAbsent(pin, held.id, earlierComments, assembled), 'unknown');
      assert.equal(commentsAbsent(pin, held.id, assembled, earlierComments), 'unknown');
      const serialized = JSON.stringify(assembled);
      for (const word of forbidden) assert.equal(serialized.includes(word), false, word);
      currentPages = JSON.parse(JSON.stringify(assembled.pages));
    }
    return currentPages as unknown[];
  };

  // 1. Good entry then missing-field entry: preserves both readable entries and stores { failed: true }, never a dispute.
  const aGoodThenMissing = checkAssigneeReplay([
    memberPage(held.id, null, 'a1', true, [joiner]),
    memberPage(held.id, 'a1', null, false, [{ node: joiner.node }, lead]),
  ], [joiner, lead]);
  assert.deepEqual((aGoodThenMissing[1] as { values: unknown[] }).values, [{ failed: true }, lead]);

  const lGoodThenMissing = checkLabelReplay([
    memberPage(held.id, null, 'l1', true, [repair], pin, 'labels'),
    memberPage(held.id, 'l1', null, false, [{ node: repair.node }, door], pin, 'labels'),
  ], [repair, door]);
  assert.deepEqual((lGoodThenMissing[1] as { values: unknown[] }).values, [{ failed: true }, door]);

  const cGoodThenMissing = checkCommentReplay([
    commentPage(held.id, null, 'c1', true, [{ id: 'C_rain', body: 'Checked.' }]),
    commentPage(held.id, 'c1', null, false, [{ id: 'C_rain' }, { id: 'C_next', body: 'Next.' }]),
  ], [{ id: 'C_rain', body: 'Checked.' }, { id: 'C_next', body: 'Next.' }]);
  assert.deepEqual((cGoodThenMissing[1] as { comments: unknown[] }).comments, [{ failed: true }, { id: 'C_next', body: 'Next.' }]);

  // 2. Missing-field entry then good entry: preserves the later readable entry.
  checkAssigneeReplay([
    memberPage(held.id, null, 'a1', true, [{ node: joiner.node }]),
    memberPage(held.id, 'a1', null, false, [joiner, lead]),
  ], [joiner, lead]);
  checkLabelReplay([
    memberPage(held.id, null, 'l1', true, [{ node: repair.node }], pin, 'labels'),
    memberPage(held.id, 'l1', null, false, [repair, door], pin, 'labels'),
  ], [repair, door]);
  checkCommentReplay([
    commentPage(held.id, null, 'c1', true, [{ id: 'C_rain' }]),
    commentPage(held.id, 'c1', null, false, [{ id: 'C_rain', body: 'Checked.' }, { id: 'C_next', body: 'Next.' }]),
  ], [{ id: 'C_rain', body: 'Checked.' }, { id: 'C_next', body: 'Next.' }]);

  // 3. Valid -> missing-field -> valid equal: retains the undisputed value once.
  checkAssigneeReplay([
    memberPage(held.id, null, 'a1', true, [joiner]),
    memberPage(held.id, 'a1', 'a2', true, [{ node: joiner.node }]),
    memberPage(held.id, 'a2', null, false, [joiner, lead]),
  ], [joiner, lead]);
  checkLabelReplay([
    memberPage(held.id, null, 'l1', true, [repair], pin, 'labels'),
    memberPage(held.id, 'l1', 'l2', true, [{ node: repair.node }], pin, 'labels'),
    memberPage(held.id, 'l2', null, false, [repair, door], pin, 'labels'),
  ], [repair, door]);
  checkCommentReplay([
    commentPage(held.id, null, 'c1', true, [{ id: 'C_rain', body: 'Checked.' }]),
    commentPage(held.id, 'c1', 'c2', true, [{ id: 'C_rain' }]),
    commentPage(held.id, 'c2', null, false, [{ id: 'C_rain', body: 'Checked.' }, { id: 'C_next', body: 'Next.' }]),
  ], [{ id: 'C_rain', body: 'Checked.' }, { id: 'C_next', body: 'Next.' }]);

  // 4. Valid -> missing-field -> valid different: real conflict drops both readable values and uses explicit disputed markers.
  const aDisputed = checkAssigneeReplay([
    memberPage(held.id, null, 'a1', true, [joiner]),
    memberPage(held.id, 'a1', 'a2', true, [{ node: joiner.node }]),
    memberPage(held.id, 'a2', null, false, [{ ...joiner, login: 'nb-other' }, lead]),
  ], [lead], ['nb-joiner', 'nb-other']);
  assert.deepEqual((aDisputed[0] as { values: unknown[] }).values, [{ disputed: true, node: joiner.node }]);
  assert.deepEqual((aDisputed[1] as { values: unknown[] }).values, [{ failed: true }]);
  assert.deepEqual((aDisputed[2] as { values: unknown[] }).values, [{ disputed: true, node: joiner.node }, lead]);

  const lDisputed = checkLabelReplay([
    memberPage(held.id, null, 'l1', true, [repair], pin, 'labels'),
    memberPage(held.id, 'l1', 'l2', true, [{ node: repair.node }], pin, 'labels'),
    memberPage(held.id, 'l2', null, false, [{ ...repair, name: 'repair work' }, door], pin, 'labels'),
  ], [door], ['"repair"', 'repair work']);
  assert.deepEqual((lDisputed[0] as { values: unknown[] }).values, [{ disputed: true, node: repair.node }]);
  assert.deepEqual((lDisputed[1] as { values: unknown[] }).values, [{ failed: true }]);
  assert.deepEqual((lDisputed[2] as { values: unknown[] }).values, [{ disputed: true, node: repair.node }, door]);

  const cDisputed = checkCommentReplay([
    commentPage(held.id, null, 'c1', true, [{ id: 'C_rain', body: 'First.' }]),
    commentPage(held.id, 'c1', 'c2', true, [{ id: 'C_rain' }]),
    commentPage(held.id, 'c2', null, false, [{ id: 'C_rain', body: 'Changed.' }, { id: 'C_next', body: 'Kept.' }]),
  ], [{ id: 'C_next', body: 'Kept.' }], ['First.', 'Changed.']);
  assert.deepEqual((cDisputed[0] as { comments: unknown[] }).comments, [{ disputed: true, id: 'C_rain' }]);
  assert.deepEqual((cDisputed[1] as { comments: unknown[] }).comments, [{ failed: true }]);
  assert.deepEqual((cDisputed[2] as { comments: unknown[] }).comments, [{ disputed: true, id: 'C_rain' }, { id: 'C_next', body: 'Kept.' }]);

  // 5. Actual disagreement followed by a valid repeat stays unresolved across repeated JSON reads.
  checkAssigneeReplay([
    memberPage(held.id, null, 'a1', true, [joiner]),
    memberPage(held.id, 'a1', 'a2', true, [{ ...joiner, login: 'nb-other' }]),
    memberPage(held.id, 'a2', null, false, [joiner, lead]),
  ], [lead], ['nb-joiner', 'nb-other']);
  checkLabelReplay([
    memberPage(held.id, null, 'l1', true, [repair], pin, 'labels'),
    memberPage(held.id, 'l1', 'l2', true, [{ ...repair, name: 'repair work' }], pin, 'labels'),
    memberPage(held.id, 'l2', null, false, [repair, door], pin, 'labels'),
  ], [door], ['"repair"', 'repair work']);
  checkCommentReplay([
    commentPage(held.id, null, 'c1', true, [{ id: 'C_rain', body: 'First.' }]),
    commentPage(held.id, 'c1', 'c2', true, [{ id: 'C_rain', body: 'Changed.' }]),
    commentPage(held.id, 'c2', null, false, [{ id: 'C_rain', body: 'First.' }, { id: 'C_next', body: 'Kept.' }]),
  ], [{ id: 'C_next', body: 'Kept.' }], ['First.', 'Changed.']);
});

test('accepted page cursors must advance without recurrence, including terminal and empty pages', () => {
  const cedar = { repository: 'cedar-mill/tasks', id: 7, node: 'R_cedar_mill' };
  const title = { kind: 'edit' as const, request: { repository: pin, id: held.id, title: 'Latch inspected' } };
  const withTotal = <T extends Record<string, unknown>>(page: T, total?: number) =>
    total === undefined ? page : Object.assign(page, { total_count: total });
  const baseline = issueOf(issuePayload({
    assignees: people([joiner, lead]),
    labels: people([repair, door], 'labels'),
  }));
  const earlierComments = verifiedComments(held.id, [
    { id: 'C_old', body: 'Old.' },
    { id: 'C_first', body: 'First.' },
  ]);

  // 1. Contradictory terminal/middle/empty cursors across assignees (with and without counts).
  const badAssigneeWalks: readonly { pages: unknown[]; expectedValues: readonly typeof joiner[] }[] = [
    // Terminal returned repeats its own exclusive start cursor (a1 -> a1), without and with total_count.
    {
      pages: [
        memberPage(held.id, null, 'a1', true, [joiner]),
        memberPage(held.id, 'a1', 'a1', false, [lead]),
      ],
      expectedValues: [joiner, lead],
    },
    {
      pages: [
        withTotal(memberPage(held.id, null, 'a1', true, [joiner]), 2),
        withTotal(memberPage(held.id, 'a1', 'a1', false, [lead]), 2),
      ],
      expectedValues: [joiner, lead],
    },
    // Three-page walk whose terminal returned recurs to an earlier cursor (a1), without and with total_count.
    {
      pages: [
        memberPage(held.id, null, 'a1', true, [joiner]),
        memberPage(held.id, 'a1', 'a2', true, [lead]),
        memberPage(held.id, 'a2', 'a1', false, [latch]),
      ],
      expectedValues: [joiner, lead, latch],
    },
    {
      pages: [
        withTotal(memberPage(held.id, null, 'a1', true, [joiner]), 3),
        withTotal(memberPage(held.id, 'a1', 'a2', true, [lead]), 3),
        withTotal(memberPage(held.id, 'a2', 'a1', false, [latch]), 3),
      ],
      expectedValues: [joiner, lead, latch],
    },
    // Non-terminal page returns an earlier cursor (a2 -> a1, has_next_page: true).
    {
      pages: [
        memberPage(held.id, null, 'a1', true, [joiner]),
        memberPage(held.id, 'a1', 'a2', true, [lead]),
        memberPage(held.id, 'a2', 'a1', true, [latch]),
      ],
      expectedValues: [joiner, lead, latch],
    },
    // Non-head tail/resumed page self-loops (a1 -> a1).
    {
      pages: [memberPage(held.id, 'a1', 'a1', false, [lead])],
      expectedValues: [lead],
    },
    {
      pages: [memberPage(held.id, 'a1', 'a1', true, [lead])],
      expectedValues: [lead],
    },
    // Empty head claiming a non-null edge cursor, without and with total_count: 0.
    {
      pages: [memberPage(held.id, null, 'a1', false, [])],
      expectedValues: [],
    },
    {
      pages: [withTotal(memberPage(held.id, null, 'a1', false, []), 0)],
      expectedValues: [],
    },
  ];
  for (const { pages, expectedValues } of badAssigneeWalks) {
    const snap = issueOf(issuePayload({ assignees: pages, labels: people([repair, door], 'labels') }));
    assert.equal(snap.assignees.coverage, 'failed');
    assert.deepEqual(snap.assignees.values, expectedValues);
    assert.deepEqual(issueWrite(pin, baseline, snap, { assignees: [] }), { kind: 'refused', reason: 'uncomparable' });
    assert.deepEqual(issueWrite(pin, baseline, snap, { title: 'Latch inspected' }), title);
    assert.deepEqual(issueWrite(pin, baseline, snap, { labels: [] }), {
      kind: 'edit', request: { repository: pin, id: held.id, labelIds: [] },
    });
    const reopened = JSON.parse(JSON.stringify(snap)) as GitHubIssueSnapshot;
    reopened.assignees.coverage = 'complete';
    assert.deepEqual(issueWrite(pin, baseline, reopened, { assignees: [] }), { kind: 'refused', reason: 'uncomparable' });
    const replayed = issueOf(issuePayload({ assignees: reopened.assignees.pages }));
    assert.equal(replayed.assignees.coverage, 'failed');
    assert.deepEqual(replayed.assignees.values, expectedValues);
  }

  // Labels: terminal loop and empty head with non-null cursor.
  for (const pages of [
    [memberPage(held.id, null, 'l1', true, [repair], pin, 'labels'), memberPage(held.id, 'l1', 'l1', false, [door], pin, 'labels')],
    [withTotal(memberPage(held.id, null, 'l1', false, [], pin, 'labels'), 0)],
  ]) {
    const snap = issueOf(issuePayload({ assignees: people([joiner, lead]), labels: pages }));
    assert.equal(snap.labels.coverage, 'failed');
    assert.deepEqual(issueWrite(pin, baseline, snap, { labels: [] }), { kind: 'refused', reason: 'uncomparable' });
    assert.deepEqual(issueWrite(pin, baseline, snap, { title: 'Latch inspected' }), title);
    const reopened = JSON.parse(JSON.stringify(snap)) as GitHubIssueSnapshot;
    reopened.labels.coverage = 'complete';
    assert.deepEqual(issueWrite(pin, baseline, reopened, { labels: [] }), { kind: 'refused', reason: 'uncomparable' });
  }

  // Comments: terminal loop, 3-page recurrence, and empty head with non-null cursor never report C_old or C_first absent.
  for (const { pages, expectedIds } of [
    {
      pages: [
        commentPage(held.id, null, 'c1', true, [{ id: 'C_first', body: 'First.' }]),
        commentPage(held.id, 'c1', 'c1', false, [{ id: 'C_second', body: 'Second.' }]),
      ],
      expectedIds: ['C_first', 'C_second'],
    },
    {
      pages: [
        withTotal(commentPage(held.id, null, 'c1', true, [{ id: 'C_first', body: 'First.' }]), 2),
        withTotal(commentPage(held.id, 'c1', 'c1', false, [{ id: 'C_second', body: 'Second.' }]), 2),
      ],
      expectedIds: ['C_first', 'C_second'],
    },
    {
      pages: [
        commentPage(held.id, null, 'c1', true, [{ id: 'C_first', body: 'First.' }]),
        commentPage(held.id, 'c1', 'c2', true, [{ id: 'C_second', body: 'Second.' }]),
        commentPage(held.id, 'c2', 'c1', false, [{ id: 'C_third', body: 'Third.' }]),
      ],
      expectedIds: ['C_first', 'C_second', 'C_third'],
    },
    {
      pages: [commentPage(held.id, null, 'c1', false, [])],
      expectedIds: [],
    },
    {
      pages: [withTotal(commentPage(held.id, null, 'c1', false, []), 0)],
      expectedIds: [],
    },
  ]) {
    const assembled = assembleComments(pin, held.id, pages);
    assert.equal(assembled.kind, 'comments');
    if (assembled.kind !== 'comments') continue;
    assert.equal(assembled.coverage, 'failed');
    assert.deepEqual(assembled.comments.map((c) => c.id), expectedIds);
    assert.equal(commentsAbsent(pin, held.id, earlierComments, assembled), 'unknown');
    const reopened = JSON.parse(JSON.stringify(assembled)) as typeof assembled;
    reopened.coverage = 'complete';
    assert.equal(commentsAbsent(pin, held.id, earlierComments, reopened), 'unknown');
    const replayed = assembleComments(pin, held.id, reopened.pages);
    assert.equal(replayed.kind, 'comments');
    if (replayed.kind === 'comments') {
      assert.equal(replayed.coverage, 'failed');
      assert.deepEqual(replayed.comments.map((c) => c.id), expectedIds);
    }
  }

  // 2. Valid fresh distinct terminal cursors, terminal null, and empty head with null returned stay complete.
  for (const validAssigneePages of [
    [memberPage(held.id, null, 'a1', false, [joiner])],
    [withTotal(memberPage(held.id, null, 'a1', false, [joiner]), 1)],
    [memberPage(held.id, null, 'a1', true, [joiner]), memberPage(held.id, 'a1', 'a2', false, [lead])],
    [withTotal(memberPage(held.id, null, 'a1', true, [joiner]), 2), withTotal(memberPage(held.id, 'a1', 'a2', false, [lead]), 2)],
    [memberPage(held.id, null, 'a1', true, [joiner]), memberPage(held.id, 'a1', null, false, [lead])],
    [memberPage(held.id, null, 'a1', true, [joiner]), memberPage(held.id, 'a1', 'a2', true, [lead]), memberPage(held.id, 'a2', 'a3', false, [latch])],
  ]) {
    const snap = issueOf(issuePayload({ assignees: validAssigneePages.length === 1 ? validAssigneePages : observed(validAssigneePages, 'obs-tc1') }));
    assert.equal(snap.assignees.coverage, 'complete');
    if (validAssigneePages.length === 1) {
      assert.deepEqual(issueWrite(pin, snap, snap, { assignees: [] }), {
        kind: 'edit', request: { repository: pin, id: held.id, assigneeIds: [] },
      });
      const reopened = JSON.parse(JSON.stringify(snap)) as GitHubIssueSnapshot;
      assert.deepEqual(issueWrite(pin, reopened, reopened, { assignees: [] }), {
        kind: 'edit', request: { repository: pin, id: held.id, assigneeIds: [] },
      });
    } else {
      assert.deepEqual(issueWrite(pin, snap, snap, { assignees: [] }), { kind: 'refused', reason: 'uncomparable' });
      const confirmed = confirmIssueOf(snap, { assignees: observed(validAssigneePages, 'obs-tc2') });
      assert.deepEqual(issueWrite(pin, confirmed, confirmed, { assignees: [] }), {
        kind: 'edit', request: { repository: pin, id: held.id, assigneeIds: [] },
      });
      const reopened = JSON.parse(JSON.stringify(confirmed)) as GitHubIssueSnapshot;
      assert.deepEqual(issueWrite(pin, reopened, reopened, { assignees: [] }), {
        kind: 'edit', request: { repository: pin, id: held.id, assigneeIds: [] },
      });
    }
  }
  const emptyNullEnd = assembleComments(pin, held.id, [withTotal(commentPage(held.id, null, null, false, []), 0)]);
  assert.equal(emptyNullEnd.kind, 'comments');
  if (emptyNullEnd.kind === 'comments') assert.equal(emptyNullEnd.coverage, 'complete');
  assert.deepEqual(commentsAbsent(pin, held.id, earlierComments, emptyNullEnd), ['C_old', 'C_first']);

  const distinctEndCommentPages = [
    withTotal(commentPage(held.id, null, 'c1', true, [{ id: 'C_first', body: 'First.' }]), 2),
    withTotal(commentPage(held.id, 'c1', 'c2', false, [{ id: 'C_second', body: 'Second.' }]), 2),
  ];
  const distinctEndComments = assembleComments(pin, held.id, observed(distinctEndCommentPages, 'obs-dc1'));
  assert.equal(distinctEndComments.kind, 'comments');
  if (distinctEndComments.kind === 'comments') assert.equal(distinctEndComments.coverage, 'complete');
  assert.equal(commentsAbsent(pin, held.id, earlierComments, distinctEndComments), 'unknown');
  const confirmedDistinctEnd = confirmCommentsOf(distinctEndComments, observed(distinctEndCommentPages, 'obs-dc2'));
  assert.deepEqual(commentsAbsent(pin, held.id, earlierComments, confirmedDistinctEnd), ['C_old']);

  // 3. A rejected foreign page carrying 'a1'/'a2'/'c1'/'c2' cannot poison those cursors for later accepted pages.
  const foreignBefore = issueOf(issuePayload({
    assignees: [
      memberPage(held.id, 'a1', 'a2', false, [{ login: 'cm-hand', node: 'U_cm_hand' }], cedar),
      memberPage(held.id, null, 'a1', true, [joiner]),
      memberPage(held.id, 'a1', 'a2', false, [lead]),
    ],
  }));
  assert.equal(foreignBefore.assignees.coverage, 'parent');
  assert.deepEqual(foreignBefore.assignees.values, [joiner, lead]);
  assert.deepEqual(foreignBefore.assignees.pages[0], { rejected: true });
  const foreignBeforeReplayed = issueOf(issuePayload({ assignees: JSON.parse(JSON.stringify(foreignBefore.assignees.pages)) }));
  assert.equal(foreignBeforeReplayed.assignees.coverage, 'parent');
  assert.deepEqual(foreignBeforeReplayed.assignees.values, [joiner, lead]);

  const foreignBetweenComments = assembleComments(pin, held.id, [
    commentPage(held.id, null, 'c1', true, [{ id: 'C_first', body: 'First.' }]),
    commentPage('I_other_door', 'c1', 'c2', false, [{ id: 'C_foreign', body: 'Elsewhere.' }]),
    commentPage(held.id, 'c1', 'c2', false, [{ id: 'C_second', body: 'Second.' }]),
  ]);
  assert.equal(foreignBetweenComments.kind, 'comments');
  if (foreignBetweenComments.kind === 'comments') {
    assert.equal(foreignBetweenComments.coverage, 'parent');
    assert.deepEqual(foreignBetweenComments.comments, [
      { id: 'C_first', body: 'First.' },
      { id: 'C_second', body: 'Second.' },
    ]);
    assert.deepEqual(foreignBetweenComments.pages[1], { rejected: true });
  }
});

test('multi-page collections require a second matching observation before replacing members or inferring absence', () => {
  const cedar = { repository: 'cedar-mill/tasks', id: 7, node: 'R_cedar_mill' };
  const renamedRepo = { repository: 'northbank/field-repairs', id: pin.id, node: pin.node };
  const withTotal = <T extends Record<string, unknown>>(page: T, total: number) => ({ ...page, total_count: total });
  const title = { kind: 'edit' as const, request: { repository: pin, id: held.id, title: 'Latch inspected' } };
  const labelA = repair;
  const labelB = door;
  const labelC = { name: 'urgent', node: 'L_urgent' };
  const labelX = { name: 'warranty', node: 'L_warranty' };

  // 1. Mixed two-page label trace: A is replaced by X behind c1 while fetching B (still total 2).
  const abPages = (obs: string) => observed([
    withTotal(memberPage(held.id, null, 'c1', true, [labelA], pin, 'labels'), 2),
    withTotal(memberPage(held.id, 'c1', 'c2', false, [labelB], pin, 'labels'), 2),
  ], obs);
  const xbPages = (obs: string) => observed([
    withTotal(memberPage(held.id, null, 'c1', true, [labelX], pin, 'labels'), 2),
    withTotal(memberPage(held.id, 'c1', 'c2', false, [labelB], pin, 'labels'), 2),
  ], obs);
  const unconfirmedOriginal = issueOf(issuePayload({
    assignees: people([joiner]),
    labels: abPages('obs-orig-1'),
  }));
  const mixedRemote = issueOf(issuePayload({
    assignees: people([joiner]),
    labels: abPages('obs-rem-1'),
  }));
  assert.equal(mixedRemote.labels.coverage, 'complete');
  assert.deepEqual(mixedRemote.labels.values, [labelA, labelB]);
  assert.equal(Object.hasOwn(mixedRemote.labels, 'confirmed'), false);

  // Without a second confirming walk, multi-page labels are display-only: no replacement, clear, or unchanged-base proof.
  assert.deepEqual(issueWrite(pin, unconfirmedOriginal, mixedRemote, { labels: [labelA, labelB, labelC] }), {
    kind: 'refused', reason: 'uncomparable',
  });
  assert.deepEqual(issueWrite(pin, unconfirmedOriginal, mixedRemote, { labels: [] }), {
    kind: 'refused', reason: 'uncomparable',
  });
  assert.deepEqual(issueWrite(pin, unconfirmedOriginal, mixedRemote, { title: 'Latch inspected', labels: [labelB, labelA] }), {
    kind: 'refused', reason: 'uncomparable',
  });
  assert.deepEqual(issueWrite(pin, unconfirmedOriginal, mixedRemote, { title: 'Latch inspected' }), title);

  // A verified confirmed original preserves unchanged-selection title edits even while remote is unconfirmed,
  // yet still refuses any actual label replacement or clear.
  const confirmedOriginal = confirmIssueOf(unconfirmedOriginal, { labels: abPages('obs-orig-2') });
  assert.deepEqual(issueWrite(pin, confirmedOriginal, mixedRemote, { title: 'Latch inspected', labels: [labelB, labelA] }), title);
  assert.deepEqual(issueWrite(pin, confirmedOriginal, mixedRemote, { labels: [labelA, labelB] }), { kind: 'unchanged' });
  assert.deepEqual(issueWrite(pin, confirmedOriginal, mixedRemote, { labels: [labelA, labelB, labelC] }), {
    kind: 'refused', reason: 'uncomparable',
  });
  assert.deepEqual(issueWrite(pin, confirmedOriginal, mixedRemote, { labels: [] }), {
    kind: 'refused', reason: 'uncomparable',
  });

  // Second read observes true [X, B]: confirmation refuses the mixed [A, B] walk even though total_count is still 2.
  assert.deepEqual(confirmIssue(pin, mixedRemote, { labels: xbPages('obs-rem-2') }), { kind: 'refused' });

  // Once the provider stabilizes on [X, B], two matching walks confirm remote and reveal the real conflict.
  const stableRemote = confirmIssueOf(
    issueOf(issuePayload({ assignees: people([joiner]), labels: xbPages('obs-xb-1') })),
    { labels: xbPages('obs-xb-2') },
  );
  const comparedConflict = compareIssue(pin, confirmedOriginal, stableRemote, { labels: [labelA, labelB, labelC] });
  assert.equal(comparedConflict.kind, 'compared');
  if (comparedConflict.kind === 'compared') {
    assert.deepEqual(comparedConflict.labels, {
      kind: 'conflict',
      local: [labelA, labelB, labelC],
      remote: [labelX, labelB],
    });
  }
  assert.deepEqual(issueWrite(pin, confirmedOriginal, stableRemote, { labels: [labelA, labelB, labelC] }), {
    kind: 'refused', reason: 'conflict',
  });

  // When stable on [A, B] across two confirmed reads, replacement and explicit clear succeed in memory and after JSON.
  const stableABRemote = confirmIssueOf(mixedRemote, { labels: abPages('obs-rem-2') });
  assert.deepEqual(issueWrite(pin, confirmedOriginal, stableABRemote, { labels: [labelA, labelB, labelC] }), {
    kind: 'edit', request: { repository: pin, id: held.id, labelIds: [labelA.node, labelB.node, labelC.node] },
  });
  assert.deepEqual(issueWrite(pin, confirmedOriginal, stableABRemote, { labels: [] }), {
    kind: 'edit', request: { repository: pin, id: held.id, labelIds: [] },
  });
  const reopenedOriginal = JSON.parse(JSON.stringify(confirmedOriginal)) as GitHubIssueSnapshot;
  const reopenedRemote = JSON.parse(JSON.stringify(stableABRemote)) as GitHubIssueSnapshot;
  assert.deepEqual(issueWrite(pin, reopenedOriginal, reopenedRemote, { labels: [] }), {
    kind: 'edit', request: { repository: pin, id: held.id, labelIds: [] },
  });
  // Repeated JSON rehydration stays valid.
  const reopenedTwice = JSON.parse(JSON.stringify(reopenedRemote)) as GitHubIssueSnapshot;
  assert.deepEqual(issueWrite(pin, reopenedOriginal, reopenedTwice, { labels: [labelA, labelB, labelC] }), {
    kind: 'edit', request: { repository: pin, id: held.id, labelIds: [labelA.node, labelB.node, labelC.node] },
  });

  // 2. Assignees multi-page confirmation and sequential confirmation of both collections without nesting.
  const assigneePages = (obs: string) => observed([
    withTotal(memberPage(held.id, null, 'a1', true, [joiner]), 2),
    withTotal(memberPage(held.id, 'a1', 'a2', false, [lead]), 2),
  ], obs);
  const bothPaged = issueOf(issuePayload({ assignees: assigneePages('obs-both-a1'), labels: abPages('obs-both-l1') }));
  assert.deepEqual(issueWrite(pin, bothPaged, bothPaged, { assignees: [] }), { kind: 'refused', reason: 'uncomparable' });
  assert.deepEqual(issueWrite(pin, bothPaged, bothPaged, { labels: [] }), { kind: 'refused', reason: 'uncomparable' });
  assert.deepEqual(issueWrite(pin, bothPaged, bothPaged, { title: 'Latch inspected' }), title);

  const labelsOnly = confirmIssueOf(bothPaged, { labels: abPages('obs-both-l2') });
  assert.deepEqual(issueWrite(pin, labelsOnly, labelsOnly, { labels: [] }), {
    kind: 'edit', request: { repository: pin, id: held.id, labelIds: [] },
  });
  assert.deepEqual(issueWrite(pin, labelsOnly, labelsOnly, { assignees: [] }), { kind: 'refused', reason: 'uncomparable' });

  const bothConfirmed = confirmIssueOf(labelsOnly, { assignees: assigneePages('obs-both-a2') });
  assert.deepEqual(issueWrite(pin, bothConfirmed, bothConfirmed, { assignees: [], labels: [] }), {
    kind: 'edit', request: { repository: pin, id: held.id, assigneeIds: [], labelIds: [] },
  });
  // Re-confirming an already-confirmed snapshot keeps flat page records with zero nesting.
  const reconfirmed = confirmIssueOf(bothConfirmed, {
    labels: observed([withTotal(memberPage(held.id, null, 'l-single', false, [labelB, labelA], renamedRepo, 'labels'), 2)], 'obs-both-l3'),
  });
  assert.equal(reconfirmed.labels.confirmed?.length, 1);
  assert.deepEqual(issueWrite(pin, reconfirmed, reconfirmed, { labels: [] }), {
    kind: 'edit', request: { repository: pin, id: held.id, labelIds: [] },
  });

  // Compile-time check: `confirmed` entries stay `unknown` until checked.
  if (reconfirmed.labels.confirmed !== undefined) {
    // @ts-expect-error stored confirmation page entries stay unknown until checked
    const _confirmedPage: object = reconfirmed.labels.confirmed[0];
    void _confirmedPage;
  }

  // 3. Comments multi-page confirmation and absence inference.
  const commentPages1 = (obs: string) => observed([
    withTotal(commentPage(held.id, null, 'cm1', true, [{ id: 'C_1', body: 'First.' }]), 2),
    withTotal(commentPage(held.id, 'cm1', 'cm2', false, [{ id: 'C_2', body: 'Second.' }]), 2),
  ], obs);
  const commentPagesAfter = (obs: string) => observed([
    withTotal(commentPage(held.id, null, 'cm1', true, [{ id: 'C_2', body: 'Second.' }]), 2),
    withTotal(commentPage(held.id, 'cm1', 'cm2', false, [{ id: 'C_3', body: 'Third.' }]), 2),
  ], obs);
  const unconfirmedCommentsBefore = assembleComments(pin, held.id, commentPages1('obs-cb1'));
  const unconfirmedCommentsAfter = assembleComments(pin, held.id, commentPagesAfter('obs-ca1'));
  const singleCommentAfter = verifiedComments(held.id, [{ id: 'C_2', body: 'Second.' }]);
  assert.equal(commentsAbsent(pin, held.id, unconfirmedCommentsBefore, singleCommentAfter), 'unknown');
  assert.equal(commentsAbsent(pin, held.id, singleCommentAfter, unconfirmedCommentsBefore), 'unknown');
  assert.equal(commentsAbsent(pin, held.id, unconfirmedCommentsBefore, unconfirmedCommentsAfter), 'unknown');

  // Mismatched second comment walk (swapped ID or edited body) is refused.
  assert.deepEqual(confirmComments(pin, unconfirmedCommentsBefore, commentPagesAfter('obs-cb2')), { kind: 'refused' });
  assert.deepEqual(confirmComments(pin, unconfirmedCommentsBefore, observed([
    withTotal(commentPage(held.id, null, 'cm1', true, [{ id: 'C_1', body: 'Edited body.' }]), 2),
    withTotal(commentPage(held.id, 'cm1', 'cm2', false, [{ id: 'C_2', body: 'Second.' }]), 2),
  ], 'obs-cb2')), { kind: 'refused' });

  const confirmedCommentsBefore = confirmCommentsOf(unconfirmedCommentsBefore, commentPages1('obs-cb2'));
  const confirmedCommentsAfter = confirmCommentsOf(unconfirmedCommentsAfter, commentPagesAfter('obs-ca2'));
  assert.equal(commentsAbsent(pin, held.id, confirmedCommentsBefore, unconfirmedCommentsAfter), 'unknown');
  assert.deepEqual(commentsAbsent(pin, held.id, confirmedCommentsBefore, confirmedCommentsAfter), ['C_1']);
  assert.deepEqual(commentsAbsent(pin, held.id, confirmedCommentsBefore, singleCommentAfter), ['C_1']);
  assert.deepEqual(
    commentsAbsent(pin, held.id, JSON.parse(JSON.stringify(confirmedCommentsBefore)), JSON.parse(JSON.stringify(confirmedCommentsAfter))),
    ['C_1'],
  );
  // Verified repository rename between read 1 and read 2 succeeds.
  const renamedConfirmedComments = confirmCommentsOf(unconfirmedCommentsBefore, observed([
    withTotal(commentPage(held.id, null, 'cm1', true, [{ id: 'C_1', body: 'First.' }], renamedRepo), 2),
    withTotal(commentPage(held.id, 'cm1', 'cm2', false, [{ id: 'C_2', body: 'Second.' }], renamedRepo), 2),
  ], 'obs-cb3'));
  assert.equal(renamedConfirmedComments.repository.repository, renamedRepo.repository);
  assert.deepEqual(commentsAbsent(pin, held.id, renamedConfirmedComments, singleCommentAfter), ['C_1']);

  // 4. Denial matrix: missing, mismatched, renamed member, partial, failed, gap, repeated, wrong-subject, nested.
  assert.deepEqual(confirmIssue(pin, unconfirmedOriginal, {}), { kind: 'refused' });
  assert.deepEqual(confirmIssue(pin, unconfirmedOriginal, { labels: undefined }), { kind: 'refused' });
  assert.deepEqual(confirmIssue(cedar, unconfirmedOriginal, { labels: abPages('obs-cedar-2') }), { kind: 'refused' });
  for (const badLabelConfirmation of [
    // Renamed display text on same node ID
    [
      withTotal(memberPage(held.id, null, 'c1', true, [{ name: 'renamed', node: labelA.node }], pin, 'labels'), 2),
      withTotal(memberPage(held.id, 'c1', 'c2', false, [labelB], pin, 'labels'), 2),
    ],
    // Partial
    [withTotal(memberPage(held.id, null, 'c1', true, [labelA], pin, 'labels'), 2)],
    // Gap
    [
      memberPage(held.id, null, 'c1', true, [labelA], pin, 'labels'),
      memberPage(held.id, 'c9', 'c2', false, [labelB], pin, 'labels'),
    ],
    // Repeated node
    [
      memberPage(held.id, null, 'c1', true, [labelA], pin, 'labels'),
      memberPage(held.id, 'c1', 'c2', false, [labelA, labelB], pin, 'labels'),
    ],
    // Failed page
    [{ failed: true }],
    // Wrong issue
    [
      memberPage('I_other_door', null, 'c1', true, [labelA], pin, 'labels'),
      memberPage('I_other_door', 'c1', 'c2', false, [labelB], pin, 'labels'),
    ],
    // Foreign repository
    [
      memberPage(held.id, null, 'c1', true, [labelA], cedar, 'labels'),
      memberPage(held.id, 'c1', 'c2', false, [labelB], cedar, 'labels'),
    ],
    // Pull request
    [
      { ...memberPage(held.id, null, 'c1', true, [labelA], pin, 'labels'), type: 'pull_request' },
      memberPage(held.id, 'c1', 'c2', false, [labelB], pin, 'labels'),
    ],
    // Wrong collection
    [
      memberPage(held.id, null, 'c1', true, [joiner], pin, 'assignees'),
      memberPage(held.id, 'c1', 'c2', false, [lead], pin, 'assignees'),
    ],
    // Nested confirmation field inside a page
    [
      { ...memberPage(held.id, null, 'c1', true, [labelA], pin, 'labels'), observation: 'obs-bad-n', confirmed: abPages('obs-bad-n2') },
      { ...memberPage(held.id, 'c1', 'c2', false, [labelB], pin, 'labels'), observation: 'obs-bad-n' },
    ],
    // Nested snapshot/member set instead of flat pages
    [confirmedOriginal.labels],
    confirmedOriginal,
  ] as unknown[]) {
    assert.deepEqual(confirmIssue(pin, unconfirmedOriginal, { labels: badLabelConfirmation }), { kind: 'refused' });
    if (Array.isArray(badLabelConfirmation)) {
      const injected = JSON.parse(JSON.stringify(unconfirmedOriginal)) as GitHubIssueSnapshot;
      injected.labels.confirmed = badLabelConfirmation;
      assert.deepEqual(issueWrite(pin, confirmedOriginal, injected, { labels: [] }), { kind: 'refused', reason: 'uncomparable' });
      assert.deepEqual(issueWrite(pin, confirmedOriginal, injected, { title: 'Latch inspected' }), title);
    }
  }

  for (const badCommentConfirmation of [
    [withTotal(commentPage(held.id, null, 'cm1', true, [{ id: 'C_1', body: 'First.' }]), 2)],
    [commentPage('I_other_door', null, null, false, [{ id: 'C_1', body: 'First.' }, { id: 'C_2', body: 'Second.' }])],
    [commentPage(held.id, null, null, false, [{ id: 'C_1', body: 'First.' }, { id: 'C_2', body: 'Second.' }], cedar)],
    [{ ...commentPage(held.id, null, null, false, [{ id: 'C_1', body: 'First.' }, { id: 'C_2', body: 'Second.' }]), type: 'pull_request' }],
    [{ ...commentPage(held.id, null, null, false, [{ id: 'C_1', body: 'First.' }, { id: 'C_2', body: 'Second.' }]), observation: 'obs-bad-cn', confirmed: commentPages1('obs-bad-cn2') }],
    [confirmedCommentsBefore],
  ] as unknown[]) {
    assert.deepEqual(confirmComments(pin, unconfirmedCommentsBefore, badCommentConfirmation), { kind: 'refused' });
    const injected = JSON.parse(JSON.stringify(unconfirmedCommentsBefore)) as typeof confirmedCommentsBefore;
    injected.confirmed = badCommentConfirmation as unknown[];
    assert.equal(commentsAbsent(pin, held.id, injected, singleCommentAfter), 'unknown');
  }

  // 5. Caller mutation independence, in-memory tampering, and descriptor-first getter protection.
  const mutableConfirmLabel = { name: labelA.name, node: labelA.node };
  const mutablePages = observed([
    withTotal(memberPage(held.id, null, 'c1', true, [mutableConfirmLabel], pin, 'labels'), 2),
    withTotal(memberPage(held.id, 'c1', 'c2', false, [labelB], pin, 'labels'), 2),
  ], 'obs-mut-2');
  const isolated = confirmIssueOf(unconfirmedOriginal, { labels: mutablePages });
  mutableConfirmLabel.node = 'L_mutated';
  assert.deepEqual(issueWrite(pin, isolated, isolated, { labels: [] }), {
    kind: 'edit', request: { repository: pin, id: held.id, labelIds: [] },
  });
  // Mutating confirmed in memory turns labels uncomparable without altering pages/values.
  const tamperedConfirmed = JSON.parse(JSON.stringify(isolated)) as GitHubIssueSnapshot;
  (tamperedConfirmed.labels.confirmed as { values: { node: string }[] }[])[0]!.values[0]!.node = 'L_tampered';
  assert.deepEqual(issueWrite(pin, isolated, tamperedConfirmed, { labels: [] }), { kind: 'refused', reason: 'uncomparable' });
  assert.deepEqual(issueWrite(pin, isolated, tamperedConfirmed, { title: 'Latch inspected' }), title);

  let invoked = 0;
  const throwingConfirmation = {};
  Object.defineProperty(throwingConfirmation, 'labels', {
    enumerable: true,
    get() {
      invoked += 1;
      throw new Error('should not invoke confirmation getter');
    },
  });
  assert.deepEqual(confirmIssue(pin, unconfirmedOriginal, throwingConfirmation), { kind: 'refused' });
  assert.equal(invoked, 0);

  const throwingPage = { collection: 'labels', type: 'issue', repository: pin, issue: held.id };
  Object.defineProperty(throwingPage, 'requested', {
    enumerable: true,
    get() {
      invoked += 1;
      throw new Error('should not invoke confirmed page getter');
    },
  });
  assert.deepEqual(confirmIssue(pin, unconfirmedOriginal, { labels: [throwingPage] }), { kind: 'refused' });
  const snapWithThrowingConfirmedPage = JSON.parse(JSON.stringify(unconfirmedOriginal)) as GitHubIssueSnapshot;
  snapWithThrowingConfirmedPage.labels.confirmed = [throwingPage];
  assert.deepEqual(issueWrite(pin, confirmedOriginal, snapWithThrowingConfirmedPage, { labels: [] }), {
    kind: 'refused', reason: 'uncomparable',
  });
  assert.deepEqual(issueWrite(pin, confirmedOriginal, snapWithThrowingConfirmedPage, { title: 'Latch inspected' }), title);
  assert.equal(invoked, 0);

  // 6. One-page controls remain directly usable without confirmation, while a tampered confirmed on 1-page is denied.
  const onePage = issueOf(issuePayload({ assignees: people([joiner]), labels: people([labelA, labelB], 'labels') }));
  assert.equal(Object.hasOwn(onePage.assignees, 'confirmed'), false);
  assert.equal(Object.hasOwn(onePage.labels, 'confirmed'), false);
  assert.deepEqual(issueWrite(pin, onePage, onePage, { assignees: [], labels: [] }), {
    kind: 'edit', request: { repository: pin, id: held.id, assigneeIds: [], labelIds: [] },
  });
  const tamperedOnePage = JSON.parse(JSON.stringify(onePage)) as GitHubIssueSnapshot;
  tamperedOnePage.labels.confirmed = [memberPage(held.id, null, null, false, [labelX], pin, 'labels')];
  assert.deepEqual(issueWrite(pin, onePage, tamperedOnePage, { labels: [] }), { kind: 'refused', reason: 'uncomparable' });
  assert.deepEqual(issueWrite(pin, onePage, tamperedOnePage, { title: 'Latch inspected' }), title);

  const onePageCommentsBefore = verifiedComments(held.id, [{ id: 'C_1', body: 'One.' }, { id: 'C_2', body: 'Two.' }]);
  const onePageCommentsAfter = verifiedComments(held.id, [{ id: 'C_2', body: 'Two.' }]);
  assert.deepEqual(commentsAbsent(pin, held.id, onePageCommentsBefore, onePageCommentsAfter), ['C_1']);
  const tamperedOnePageComments = JSON.parse(JSON.stringify(onePageCommentsAfter)) as typeof confirmedCommentsBefore;
  tamperedOnePageComments.confirmed = [commentPage(held.id, null, null, false, [{ id: 'C_other', body: 'Other.' }])];
  assert.equal(commentsAbsent(pin, held.id, onePageCommentsBefore, tamperedOnePageComments), 'unknown');
});

test('opaque provider node identities stay exact across multi-page confirmation and boundary checks', () => {
  const dottedPin = { repository: pin.repository, id: pin.id, node: 'R.northbank.repairs' };
  const dottedIssue = 'I.side-door';
  const dottedActorA = { login: 'nb-joiner', node: 'U.nb.joiner' };
  const dottedActorB = { login: 'nb-lead', node: 'U.nb.lead' };
  const longLabelA = { name: 'repair', node: `L.${'x'.repeat(230)}.a` };
  const longLabelB = { name: 'side door', node: `L.${'y'.repeat(230)}.b` };
  const longCommentA = { id: `IC.${'z'.repeat(230)}.1`, body: 'First note.' };
  const longCommentB = { id: `IC.${'z'.repeat(230)}.2`, body: 'Second note.' };

  const dottedAssigneePages = (obs: string) => observed([
    memberPage(dottedIssue, null, 'a1', true, [dottedActorA], dottedPin, 'assignees'),
    memberPage(dottedIssue, 'a1', 'a2', false, [dottedActorB], dottedPin, 'assignees'),
  ], obs);
  const dottedLabelPages = (obs: string) => observed([
    memberPage(dottedIssue, null, 'l1', true, [longLabelA], dottedPin, 'labels'),
    memberPage(dottedIssue, 'l1', 'l2', false, [longLabelB], dottedPin, 'labels'),
  ], obs);
  const dottedRead = readIssue(dottedPin, { id: dottedIssue, number: held.number }, issuePayload({
    id: dottedIssue,
    repository: repository(pin.repository, pin.id, dottedPin.node),
    assignees: dottedAssigneePages('obs-da1'),
    labels: dottedLabelPages('obs-dl1'),
  }));
  assert.equal(dottedRead.kind, 'issue');
  if (dottedRead.kind !== 'issue') return;

  assert.deepEqual(issueWrite(dottedPin, dottedRead.issue, dottedRead.issue, { labels: [] }), {
    kind: 'refused', reason: 'uncomparable',
  });
  const confirmedDotted = confirmIssueOf(dottedRead.issue, {
    assignees: dottedAssigneePages('obs-da2'),
    labels: dottedLabelPages('obs-dl2'),
  }, dottedPin);
  assert.deepEqual(issueWrite(dottedPin, confirmedDotted, confirmedDotted, { assignees: [dottedActorA], labels: [] }), {
    kind: 'edit',
    request: { repository: dottedPin, id: dottedIssue, assigneeIds: [dottedActorA.node], labelIds: [] },
  });

  // Case difference in repository node or issue node is never conflated.
  assert.deepEqual(confirmIssue({ ...dottedPin, node: 'R.Northbank.Repairs' }, dottedRead.issue, {
    labels: dottedLabelPages('obs-dl3'),
  }), { kind: 'refused' });
  assert.deepEqual(confirmIssue(dottedPin, dottedRead.issue, {
    labels: observed([
      memberPage('I.Side-Door', null, 'l1', true, [longLabelA], dottedPin, 'labels'),
      memberPage('I.Side-Door', 'l1', 'l2', false, [longLabelB], dottedPin, 'labels'),
    ], 'obs-dl4'),
  }), { kind: 'refused' });

  const dottedCommentPages = (obs: string) => observed([
    commentPage(dottedIssue, null, 'c1', true, [longCommentA], dottedPin),
    commentPage(dottedIssue, 'c1', 'c2', false, [longCommentB], dottedPin),
  ], obs);
  const assembled = assembleComments(dottedPin, dottedIssue, dottedCommentPages('obs-dc1'));
  const confirmed = confirmCommentsOf(assembled, dottedCommentPages('obs-dc2'), dottedPin);
  const later = assembleComments(dottedPin, dottedIssue, [commentPage(dottedIssue, null, null, false, [longCommentB], dottedPin)]);
  assert.deepEqual(commentsAbsent(dottedPin, dottedIssue, confirmed, later), [longCommentA.id]);
  assert.equal(commentsAbsent(dottedPin, 'I.Side-Door', confirmed, later), 'unknown');
  assert.equal(commentsAbsent(dottedPin, '', confirmed, later), 'refused');
  assert.deepEqual(confirmComments(dottedPin, assembled, [
    commentPage(dottedIssue, null, null, false, [{ id: '', body: 'Empty id.' }], dottedPin),
  ]), { kind: 'refused' });
});

test('member-level assignee and label intent preserves unrelated remote changes while keeping clears and conflicts strict', () => {
  const lee = { login: 'nb-lee', node: 'U_lee' };
  const leeRenamed = { login: 'nb-lee-shop', node: 'U_lee' };
  const rae = { login: 'nb-rae', node: 'U_rae' };
  const raeRenamed = { login: 'nb-rae-shop', node: 'U_rae' };
  const sam = { login: 'nb-sam', node: 'U_sam' };
  const pat = { login: 'nb-pat', node: 'U_pat' };
  const labelA = repair;
  const labelARenamed = { name: 'repair-shop', node: repair.node };
  const labelB = door;
  const labelC = { name: 'urgent', node: 'L_urgent' };
  const labelX = { name: 'warranty', node: 'L_warranty' };
  const snap = (assignees: unknown[], labels: unknown[] = [labelA, labelB], overrides: Record<string, unknown> = {}) =>
    issueOf(issuePayload({
      assignees: people(assignees),
      labels: people(labels, 'labels'),
      ...overrides,
    }));

  // 1. Lee, Rae, Sam: adding Rae preserves Sam and emits only addAssigneeIds (never whole-set assigneeIds).
  const originalLee = snap([lee]);
  const remoteLeeSam = snap([leeRenamed, sam]);
  const comparedAddRae = compareIssue(pin, originalLee, remoteLeeSam, { assignees: { add: [rae] } });
  assert.equal(comparedAddRae.kind, 'compared');
  if (comparedAddRae.kind === 'compared') {
    assert.deepEqual(comparedAddRae.assignees, { kind: 'local', value: [leeRenamed, sam, rae] });
  }
  const writeAddRae = issueWrite(pin, originalLee, remoteLeeSam, { assignees: { add: [rae] } });
  assert.deepEqual(writeAddRae, {
    kind: 'edit',
    request: { repository: pin, id: held.id, addAssigneeIds: [rae.node] },
  });
  assert.equal(JSON.stringify(writeAddRae).includes('assigneeIds":'), false);

  // Whole-set array [lee, rae] remains a conflict-aware whole selection.
  const wholeConflict = compareIssue(pin, originalLee, remoteLeeSam, { assignees: [lee, rae] });
  assert.equal(wholeConflict.kind, 'compared');
  if (wholeConflict.kind === 'compared') {
    assert.deepEqual(wholeConflict.assignees, { kind: 'conflict', local: [lee, rae], remote: [leeRenamed, sam] });
  }
  assert.deepEqual(issueWrite(pin, originalLee, remoteLeeSam, { assignees: [lee, rae] }), {
    kind: 'refused', reason: 'conflict',
  });

  // Explicit clear [] racing a remote addition still conflicts with both sides retained.
  const clearConflict = compareIssue(pin, originalLee, remoteLeeSam, { assignees: [] });
  assert.equal(clearConflict.kind, 'compared');
  if (clearConflict.kind === 'compared') {
    assert.deepEqual(clearConflict.assignees, { kind: 'conflict', local: [], remote: [leeRenamed, sam] });
  }
  assert.deepEqual(issueWrite(pin, originalLee, remoteLeeSam, { assignees: [] }), {
    kind: 'refused', reason: 'conflict',
  });

  // 2. Already-applied echo: remote already has [Lee, Sam, Rae] -> no write, title edit proceeds.
  const remoteLeeSamRae = snap([leeRenamed, sam, raeRenamed]);
  const comparedEcho = compareIssue(pin, originalLee, remoteLeeSamRae, {
    title: 'Side door latch',
    assignees: { add: [rae] },
  });
  assert.equal(comparedEcho.kind, 'compared');
  if (comparedEcho.kind === 'compared') {
    assert.deepEqual(comparedEcho.assignees, { kind: 'echo', value: [leeRenamed, sam, raeRenamed] });
    assert.deepEqual(comparedEcho.title, { kind: 'local', value: 'Side door latch' });
  }
  assert.deepEqual(issueWrite(pin, originalLee, remoteLeeSamRae, { assignees: { add: [rae] } }), { kind: 'unchanged' });
  assert.deepEqual(issueWrite(pin, originalLee, remoteLeeSamRae, {
    title: 'Side door latch',
    assignees: { add: [rae] },
  }), {
    kind: 'edit',
    request: { repository: pin, id: held.id, title: 'Side door latch' },
  });

  // Already satisfied on original (with or without remote addition) emits no write and keeps current names.
  const comparedUnchanged = compareIssue(pin, originalLee, snap([leeRenamed]), { assignees: { add: [lee] } });
  assert.equal(comparedUnchanged.kind, 'compared');
  if (comparedUnchanged.kind === 'compared') {
    assert.deepEqual(comparedUnchanged.assignees, { kind: 'unchanged', value: [leeRenamed] });
  }
  assert.deepEqual(issueWrite(pin, originalLee, snap([leeRenamed]), { assignees: { add: [lee] } }), { kind: 'unchanged' });
  const comparedRemoteOnly = compareIssue(pin, originalLee, remoteLeeSam, {
    title: 'Side door latch',
    assignees: { add: [lee] },
  });
  assert.equal(comparedRemoteOnly.kind, 'compared');
  if (comparedRemoteOnly.kind === 'compared') {
    assert.deepEqual(comparedRemoteOnly.assignees, { kind: 'remote', value: [leeRenamed, sam] });
  }
  assert.deepEqual(issueWrite(pin, originalLee, remoteLeeSam, {
    title: 'Side door latch',
    assignees: { add: [lee] },
  }), {
    kind: 'edit',
    request: { repository: pin, id: held.id, title: 'Side door latch' },
  });

  // 3. Removal and add+remove combinations on assignees (including reorder, partial echo, and full echo).
  const originalLeeRae = snap([lee, rae]);
  const remoteRaeLeeSam = snap([raeRenamed, leeRenamed, sam]);
  assert.deepEqual(issueWrite(pin, originalLeeRae, remoteRaeLeeSam, { assignees: { remove: [rae.node] } }), {
    kind: 'edit',
    request: { repository: pin, id: held.id, removeAssigneeIds: [rae.node] },
  });
  const comparedCombo = compareIssue(pin, originalLeeRae, remoteRaeLeeSam, {
    assignees: { add: [pat], remove: [rae.node] },
  });
  assert.equal(comparedCombo.kind, 'compared');
  if (comparedCombo.kind === 'compared') {
    assert.deepEqual(comparedCombo.assignees, { kind: 'local', value: [leeRenamed, sam, pat] });
  }
  assert.deepEqual(issueWrite(pin, originalLeeRae, remoteRaeLeeSam, {
    assignees: { add: [pat], remove: [rae.node] },
  }), {
    kind: 'edit',
    request: { repository: pin, id: held.id, addAssigneeIds: [pat.node], removeAssigneeIds: [rae.node] },
  });
  // Pat already added remotely -> emit only removeAssigneeIds.
  const remoteWithPat = snap([lee, rae, sam, pat]);
  assert.deepEqual(issueWrite(pin, originalLeeRae, remoteWithPat, {
    assignees: { add: [pat], remove: [rae.node] },
  }), {
    kind: 'edit',
    request: { repository: pin, id: held.id, removeAssigneeIds: [rae.node] },
  });
  // Rae already removed remotely -> emit only addAssigneeIds.
  const remoteWithoutRae = snap([lee, sam]);
  assert.deepEqual(issueWrite(pin, originalLeeRae, remoteWithoutRae, {
    assignees: { add: [pat], remove: [rae.node] },
  }), {
    kind: 'edit',
    request: { repository: pin, id: held.id, addAssigneeIds: [pat.node] },
  });
  // Both already satisfied remotely -> echo, no write, title passes.
  assert.deepEqual(issueWrite(pin, originalLeeRae, snap([lee, sam, pat]), {
    title: 'Side door latch',
    assignees: { add: [pat], remove: [rae.node] },
  }), {
    kind: 'edit',
    request: { repository: pin, id: held.id, title: 'Side door latch' },
  });

  // 4. Labels: remote replaces A with X while Comms adds C, removes B, or echoes already-present C.
  const originalLabelsAB = snap([lee], [labelA, labelB]);
  const remoteLabelsXB = snap([lee], [labelX, labelB]);
  const comparedLabelAdd = compareIssue(pin, originalLabelsAB, remoteLabelsXB, { labels: { add: [labelC] } });
  assert.equal(comparedLabelAdd.kind, 'compared');
  if (comparedLabelAdd.kind === 'compared') {
    assert.deepEqual(comparedLabelAdd.labels, { kind: 'local', value: [labelX, labelB, labelC] });
  }
  assert.deepEqual(issueWrite(pin, originalLabelsAB, remoteLabelsXB, { labels: { add: [labelC] } }), {
    kind: 'edit',
    request: { repository: pin, id: held.id, addLabelIds: [labelC.node] },
  });
  assert.deepEqual(issueWrite(pin, originalLabelsAB, remoteLabelsXB, { labels: { add: [labelC], remove: [labelB.node] } }), {
    kind: 'edit',
    request: { repository: pin, id: held.id, addLabelIds: [labelC.node], removeLabelIds: [labelB.node] },
  });
  assert.deepEqual(issueWrite(pin, originalLabelsAB, snap([lee], [labelX, labelB, labelC]), {
    title: 'Side door latch',
    labels: { add: [labelC] },
  }), {
    kind: 'edit',
    request: { repository: pin, id: held.id, title: 'Side door latch' },
  });
  // Explicit clear [] and whole-set replacement [A, B, C] still conflict on labels.
  assert.deepEqual(issueWrite(pin, originalLabelsAB, remoteLabelsXB, { labels: [] }), { kind: 'refused', reason: 'conflict' });
  assert.deepEqual(issueWrite(pin, originalLabelsAB, remoteLabelsXB, { labels: [labelA, labelB, labelC] }), { kind: 'refused', reason: 'conflict' });
  // Simultaneous assignees + labels + title emits only the selected changed fields.
  assert.deepEqual(issueWrite(pin, originalLabelsAB, snap([lee, sam], [labelARenamed, labelX, labelB]), {
    title: 'Side door latch',
    assignees: { add: [rae] },
    labels: { add: [labelC], remove: [labelB.node] },
  }), {
    kind: 'edit',
    request: {
      repository: pin,
      id: held.id,
      title: 'Side door latch',
      addAssigneeIds: [rae.node],
      addLabelIds: [labelC.node],
      removeLabelIds: [labelB.node],
    },
  });

  // 5. Same-node opposite-direction races and scalar disagreements still conflict and refuse the whole edit.
  const addRemovedRace = compareIssue(pin, originalLeeRae, snap([lee]), { assignees: { add: [rae] } });
  assert.equal(addRemovedRace.kind, 'compared');
  if (addRemovedRace.kind === 'compared') {
    assert.deepEqual(addRemovedRace.assignees, { kind: 'conflict', local: [lee, rae], remote: [lee] });
  }
  assert.deepEqual(issueWrite(pin, originalLeeRae, snap([lee]), { assignees: { add: [rae] } }), { kind: 'refused', reason: 'conflict' });

  const removeAddedRace = compareIssue(pin, originalLee, remoteLeeSam, { assignees: { remove: [sam.node] } });
  assert.equal(removeAddedRace.kind, 'compared');
  if (removeAddedRace.kind === 'compared') {
    assert.deepEqual(removeAddedRace.assignees, { kind: 'conflict', local: [leeRenamed], remote: [leeRenamed, sam] });
  }
  assert.deepEqual(issueWrite(pin, originalLee, remoteLeeSam, { assignees: { remove: [sam.node] } }), { kind: 'refused', reason: 'conflict' });

  assert.deepEqual(issueWrite(pin, originalLabelsAB, remoteLabelsXB, { labels: { add: [labelA] } }), { kind: 'refused', reason: 'conflict' });
  assert.deepEqual(issueWrite(pin, originalLabelsAB, remoteLabelsXB, { labels: { remove: [labelX.node] } }), { kind: 'refused', reason: 'conflict' });

  // Scalar conflict refuses the whole edit even when member-level intent is clean.
  assert.deepEqual(issueWrite(pin, originalLee, snap([lee, sam], [labelA, labelB], { title: 'Remote title' }), {
    title: 'Local title',
    assignees: { add: [rae] },
  }), { kind: 'refused', reason: 'conflict' });

  // 6. Full single-page or confirmed multi-page proof required on both sides, including across JSON storage.
  const partialRemote = issueOf(issuePayload({
    assignees: [memberPage(held.id, null, 'a1', true, [lee])],
    labels: people([labelA, labelB], 'labels'),
  }));
  assert.deepEqual(issueWrite(pin, originalLee, partialRemote, { assignees: { add: [rae] } }), { kind: 'refused', reason: 'uncomparable' });
  assert.deepEqual(issueWrite(pin, partialRemote, originalLee, { assignees: { add: [rae] } }), { kind: 'refused', reason: 'uncomparable' });
  assert.deepEqual(issueWrite(pin, originalLee, partialRemote, { title: 'Side door latch' }), {
    kind: 'edit', request: { repository: pin, id: held.id, title: 'Side door latch' },
  });

  const multiPagesOrig = (obs: string) => observed([
    memberPage(held.id, null, 'a1', true, [lee]),
    memberPage(held.id, 'a1', 'a2', false, [pat]),
  ], obs);
  const multiPagesRemote = (obs: string) => observed([
    memberPage(held.id, null, 'a1', true, [lee]),
    memberPage(held.id, 'a1', 'a2', true, [pat]),
    memberPage(held.id, 'a2', 'a3', false, [sam]),
  ], obs);
  const unconfirmedMultiOrig = issueOf(issuePayload({ assignees: multiPagesOrig('obs-mo1'), labels: people([labelA], 'labels') }));
  const unconfirmedMultiRemote = issueOf(issuePayload({ assignees: multiPagesRemote('obs-mr1'), labels: people([labelA], 'labels') }));
  assert.deepEqual(issueWrite(pin, unconfirmedMultiOrig, unconfirmedMultiRemote, { assignees: { add: [rae] } }), {
    kind: 'refused', reason: 'uncomparable',
  });
  const confirmedMultiOrig = confirmIssueOf(unconfirmedMultiOrig, { assignees: multiPagesOrig('obs-mo2') });
  assert.deepEqual(issueWrite(pin, confirmedMultiOrig, unconfirmedMultiRemote, { assignees: { add: [rae] } }), {
    kind: 'refused', reason: 'uncomparable',
  });
  const confirmedMultiRemote = confirmIssueOf(unconfirmedMultiRemote, { assignees: multiPagesRemote('obs-mr2') });
  assert.deepEqual(issueWrite(pin, unconfirmedMultiOrig, confirmedMultiRemote, { assignees: { add: [rae] } }), {
    kind: 'refused', reason: 'uncomparable',
  });
  assert.deepEqual(
    issueWrite(
      pin,
      JSON.parse(JSON.stringify(confirmedMultiOrig)),
      JSON.parse(JSON.stringify(confirmedMultiRemote)),
      { assignees: { add: [rae], remove: [pat.node] } },
    ),
    {
      kind: 'edit',
      request: { repository: pin, id: held.id, addAssigneeIds: [rae.node], removeAssigneeIds: [pat.node] },
    },
  );

  // 7. Ambiguous mixed intent, duplicates, contradictions, malformed/unrelated inputs, getters, and mutation isolation.
  const sparseAdd: unknown[] = [];
  sparseAdd[1] = rae;
  const sparseRemove: unknown[] = [];
  sparseRemove[1] = lee.node;
  const inheritedChange = Object.create({ add: [rae] }) as unknown;
  let invoked = 0;
  const getterChange = {};
  Object.defineProperty(getterChange, 'add', {
    enumerable: true,
    get() {
      invoked += 1;
      throw new Error('getter must not run');
    },
  });
  for (const badAssignees of [
    {},
    { add: [] },
    { remove: [] },
    { add: [], remove: [] },
    { add: undefined },
    { remove: undefined },
    { add: [rae], clear: true },
    { add: [rae], replace: [lee] },
    { add: [rae], values: [lee] },
    { add: [rae], notes: privateNote },
    { add: [rae, rae] },
    { add: [rae, raeRenamed] },
    { remove: [lee.node, lee.node] },
    { add: [lee], remove: [lee.node] },
    { remove: [lee] },
    { remove: [''] },
    { remove: ['\uD800'] },
    { add: [rae.node] },
    { add: sparseAdd },
    { remove: sparseRemove },
    inheritedChange,
    getterChange,
    null,
    'U_rae',
  ]) {
    assert.deepEqual(compareIssue(pin, originalLee, remoteLeeSam, { assignees: badAssignees }), { kind: 'refused' });
    assert.deepEqual(issueWrite(pin, originalLee, remoteLeeSam, { assignees: badAssignees }), { kind: 'refused', reason: 'edit' });
  }
  assert.equal(invoked, 0);

  // Dense own indices are read even when caller overrides Symbol.iterator.
  const disguisedAdd = [rae];
  Object.defineProperty(disguisedAdd, Symbol.iterator, { value: () => [][Symbol.iterator]() });
  assert.deepEqual(issueWrite(pin, originalLee, remoteLeeSam, { assignees: { add: disguisedAdd } }), {
    kind: 'edit',
    request: { repository: pin, id: held.id, addAssigneeIds: [rae.node] },
  });

  // Mutating caller input after compareIssue/issueWrite does not alter returned comparison or request.
  const mutableRae = { login: 'nb-rae', node: 'U_rae' };
  const mutableEdit = { assignees: { add: [mutableRae] } };
  const comparedIsolated = compareIssue(pin, originalLee, remoteLeeSam, mutableEdit);
  const writtenIsolated = issueWrite(pin, originalLee, remoteLeeSam, mutableEdit);
  mutableRae.login = 'nb-mutated';
  mutableRae.node = 'U_mutated';
  if (comparedIsolated.kind === 'compared' && comparedIsolated.assignees.kind === 'local') {
    assert.deepEqual(comparedIsolated.assignees.value[2], rae);
  }
  assert.deepEqual(writtenIsolated, {
    kind: 'edit',
    request: { repository: pin, id: held.id, addAssigneeIds: [rae.node] },
  });

  // Opaque dotted and >200-char node IDs work case-sensitively in add/remove.
  const dottedPin = { repository: pin.repository, id: pin.id, node: 'R.northbank.repairs' };
  const dottedIssue = 'I.side-door';
  const dottedLee = { login: 'nb-lee', node: 'U.lee.1' };
  const longRae = { login: 'nb-rae', node: `U.${'r'.repeat(230)}` };
  const dottedSam = { login: 'nb-sam', node: 'U.sam.1' };
  const dottedSnap = (members: unknown[]) => {
    const res = readIssue(dottedPin, null, issuePayload({
      id: dottedIssue,
      repository: repository(pin.repository, pin.id, dottedPin.node),
      assignees: [memberPage(dottedIssue, null, null, false, members, dottedPin)],
      labels: [memberPage(dottedIssue, null, null, false, [], dottedPin, 'labels')],
    }));
    assert.equal(res.kind, 'issue');
    if (res.kind !== 'issue') throw new Error('expected dotted issue');
    return res.issue;
  };
  assert.deepEqual(issueWrite(dottedPin, dottedSnap([dottedLee]), dottedSnap([dottedLee, dottedSam]), {
    assignees: { add: [longRae], remove: [dottedLee.node] },
  }), {
    kind: 'edit',
    request: { repository: dottedPin, id: dottedIssue, addAssigneeIds: [longRae.node], removeAssigneeIds: [dottedLee.node] },
  });
  // Case mismatch on remove node does not match dottedLee.
  assert.deepEqual(issueWrite(dottedPin, dottedSnap([dottedLee]), dottedSnap([dottedLee]), {
    assignees: { remove: ['U.LEE.1'] },
  }), { kind: 'unchanged' });
});

test('readIssue classifies proven foreign repositories before walking issue contents while keeping envelope and visibility rules', () => {
  const cedarRepo = repository('cedar-mill/tasks', 7, 'R_cedar_mill');
  const foreignBase = issuePayload({
    repository: cedarRepo,
    url: 'https://github.com/cedar-mill/tasks/issues/14',
    title: 'Foreign issue title must not leak',
  });

  // Malformed assignees/labels on a proven foreign repository still classify as foreign_destination.
  for (const payload of [
    { ...foreignBase, assignees: null },
    { ...foreignBase, labels: null, assignees: 'not-a-list' },
    { kind: 'issue', id: held.id, number: 14, repository: cedarRepo },
    { kind: 'issue', number: 14, repository: cedarRepo },
    { ...foreignBase, repository: repository('cedar-mill/tasks', 7, 'R_cedar_mill', 'PUBLIC'), assignees: null },
  ]) {
    const result = read(payload);
    assert.deepEqual(result, { kind: 'foreign_destination' });
    assert.equal(JSON.stringify(result).includes('Foreign issue title'), false);
  }

  // Foreign issue getters on unrelated fields are never invoked.
  let invoked = 0;
  const foreignWithGetters: Record<string, unknown> = {
    kind: 'issue',
    number: 14,
    repository: cedarRepo,
  };
  for (const key of ['id', 'title', 'description', 'url', 'state', 'close_reason', 'assignees', 'labels']) {
    Object.defineProperty(foreignWithGetters, key, {
      enumerable: true,
      get() {
        invoked += 1;
        throw new Error(`foreign getter ${key} must not run`);
      },
    });
  }
  assert.deepEqual(read(foreignWithGetters), { kind: 'foreign_destination' });
  assert.equal(invoked, 0);

  // Closed envelope is retained: extra string or symbol keys on a foreign issue stay unavailable.
  assert.deepEqual(read({ ...foreignBase, assignees: null, token: access }), { kind: 'unavailable' });
  assert.deepEqual(read({ kind: 'issue', number: 14, repository: cedarRepo, extra: 'nope' }), { kind: 'unavailable' });
  const foreignWithSymbol: Record<PropertyKey, unknown> = { kind: 'issue', number: 14, repository: cedarRepo, [Symbol('extra')]: true };
  assert.deepEqual(read(foreignWithSymbol), { kind: 'unavailable' });

  // Unverified foreign destination (missing visibility / bad repo / bad number) stays unavailable.
  assert.deepEqual(read({ kind: 'issue', number: 14, repository: { repository: 'cedar-mill/tasks', id: 7, node: 'R_cedar_mill' } }), {
    kind: 'unavailable',
  });
  assert.deepEqual(read({ kind: 'issue', number: 0, repository: cedarRepo }), { kind: 'unavailable' });
  assert.deepEqual(read({ kind: 'issue', number: 14, repository: null }), { kind: 'unavailable' });

  // Pinned repository PUBLIC visibility and missing/malformed/getter fields stay unavailable without invoking getters.
  assert.deepEqual(read({ ...issuePayload({ repository: repository(pin.repository, pin.id, pin.node, 'PUBLIC') }), assignees: null }), {
    kind: 'unavailable',
  });
  assert.deepEqual(read({ kind: 'issue', number: 14, repository: repository() }), { kind: 'unavailable' });
  const pinnedWithGetter: Record<string, unknown> = { ...issuePayload() };
  Object.defineProperty(pinnedWithGetter, 'assignees', {
    enumerable: true,
    get() {
      invoked += 1;
      throw new Error('pinned getter must not run');
    },
  });
  assert.deepEqual(read(pinnedWithGetter), { kind: 'unavailable' });
  assert.equal(invoked, 0);
});

test('duplicate stored displayed membership isolates only its collection and whole-set local edits show latest retained names', () => {
  const lee = { login: 'nb-lee', node: 'U_lee' };
  const leeRenamed = { login: 'nb-lee-shop', node: 'U_lee' };
  const rae = { login: 'nb-rae', node: 'U_rae' };
  const sam = { login: 'nb-sam', node: 'U_sam' };
  const repairRenamed = { name: 'repair-shop', node: repair.node };
  const titleEdit = { kind: 'edit' as const, request: { repository: pin, id: held.id, title: 'Latch inspected' } };
  const base = issueOf(issuePayload({
    assignees: people([lee]),
    labels: people([repair], 'labels'),
  }));

  // 1. Duplicate displayed assignees on latest or original (with valid saved page) leave assignees uncomparable
  // while keeping title and label edits usable.
  for (const side of ['latest', 'original'] as const) {
    const dup = JSON.parse(JSON.stringify(base)) as GitHubIssueSnapshot;
    dup.assignees.values = [lee, lee];
    const orig = side === 'original' ? dup : base;
    const latest = side === 'latest' ? dup : base;
    assert.equal(isGitHubIssueSnapshot(dup), true);
    const compared = compareIssue(pin, orig, latest, { title: 'Latch inspected', assignees: [] });
    assert.equal(compared.kind, 'compared');
    if (compared.kind === 'compared') {
      assert.equal(compared.assignees.kind, 'uncomparable');
      assert.deepEqual(compared.title, { kind: 'local', value: 'Latch inspected' });
    }
    assert.deepEqual(issueWrite(pin, orig, latest, { assignees: [] }), { kind: 'refused', reason: 'uncomparable' });
    assert.deepEqual(issueWrite(pin, orig, latest, { assignees: [rae] }), { kind: 'refused', reason: 'uncomparable' });
    assert.deepEqual(issueWrite(pin, orig, latest, { assignees: { add: [rae] } }), { kind: 'refused', reason: 'uncomparable' });
    assert.deepEqual(issueWrite(pin, orig, latest, { assignees: { remove: [lee.node] } }), { kind: 'refused', reason: 'uncomparable' });
    if (side === 'original') {
      assert.deepEqual(issueWrite(pin, orig, latest, { assignees: [lee] }), { kind: 'refused', reason: 'uncomparable' });
    } else {
      assert.deepEqual(issueWrite(pin, orig, latest, { title: 'Latch inspected', assignees: [lee] }), titleEdit);
    }
    assert.deepEqual(issueWrite(pin, orig, latest, { title: 'Latch inspected' }), titleEdit);
    assert.deepEqual(issueWrite(pin, orig, latest, { labels: [repair, door] }), {
      kind: 'edit', request: { repository: pin, id: held.id, labelIds: [repair.node, door.node] },
    });
    assert.deepEqual(confirmIssue(pin, dup, { assignees: people([lee]) }), { kind: 'refused' });
  }

  // 2. Duplicate displayed labels on latest or original behave identically while keeping title and assignee edits usable.
  for (const side of ['latest', 'original'] as const) {
    const dup = JSON.parse(JSON.stringify(base)) as GitHubIssueSnapshot;
    dup.labels.values = [repair, repair];
    const orig = side === 'original' ? dup : base;
    const latest = side === 'latest' ? dup : base;
    assert.equal(isGitHubIssueSnapshot(dup), true);
    assert.deepEqual(issueWrite(pin, orig, latest, { labels: [] }), { kind: 'refused', reason: 'uncomparable' });
    assert.deepEqual(issueWrite(pin, orig, latest, { labels: [door] }), { kind: 'refused', reason: 'uncomparable' });
    assert.deepEqual(issueWrite(pin, orig, latest, { labels: { add: [door] } }), { kind: 'refused', reason: 'uncomparable' });
    assert.deepEqual(issueWrite(pin, orig, latest, { title: 'Latch inspected' }), titleEdit);
    assert.deepEqual(issueWrite(pin, orig, latest, { assignees: [lee, rae] }), {
      kind: 'edit', request: { repository: pin, id: held.id, assigneeIds: [lee.node, rae.node] },
    });
  }

  // 3. Structural validation still fails closed on bad actor/label entries, sparse holes, getters, and foreign snapshots.
  let invoked = 0;
  const getterActor = { node: lee.node };
  Object.defineProperty(getterActor, 'login', {
    enumerable: true,
    get() {
      invoked += 1;
      throw new Error('actor getter must not run');
    },
  });
  const sparseValues: unknown[] = [];
  sparseValues[1] = lee;
  for (const badValues of [[{ login: 'bad login!', node: 'U_bad' }], [null], sparseValues, [getterActor]]) {
    const damaged = { ...base, assignees: { ...base.assignees, values: badValues } };
    assert.equal(isGitHubIssueSnapshot(damaged), false);
    assert.deepEqual(issueWrite(pin, base, damaged, { title: 'Latch inspected' }), { kind: 'refused', reason: 'edit' });
  }
  assert.equal(invoked, 0);
  const cedar = { repository: 'cedar-mill/tasks', id: 7, node: 'R_cedar_mill' };
  const foreignDup = JSON.parse(JSON.stringify(base)) as GitHubIssueSnapshot;
  foreignDup.repository = cedar;
  foreignDup.url = 'https://github.com/cedar-mill/tasks/issues/14';
  foreignDup.assignees.values = [lee, lee];
  assert.deepEqual(compareIssue(pin, base, foreignDup, { title: 'Latch inspected' }), { kind: 'identity', identity: 'foreign' });

  // 4. Whole-set local edits show the confirmed latest display name for retained nodes,
  // while real conflicts preserve the original proposed values alongside remote values.
  const renamedRemote = issueOf(issuePayload({
    assignees: people([leeRenamed]),
    labels: people([repairRenamed], 'labels'),
  }));
  const comparedLocal = compareIssue(pin, base, renamedRemote, {
    assignees: [lee, rae],
    labels: [repair, door],
  });
  assert.equal(comparedLocal.kind, 'compared');
  if (comparedLocal.kind === 'compared') {
    assert.deepEqual(comparedLocal.assignees, { kind: 'local', value: [leeRenamed, rae] });
    assert.deepEqual(comparedLocal.labels, { kind: 'local', value: [repairRenamed, door] });
  }
  assert.deepEqual(issueWrite(pin, base, renamedRemote, { assignees: [lee, rae], labels: [repair, door] }), {
    kind: 'edit',
    request: { repository: pin, id: held.id, assigneeIds: [lee.node, rae.node], labelIds: [repair.node, door.node] },
  });

  const conflictRemote = issueOf(issuePayload({
    assignees: people([leeRenamed, sam]),
    labels: people([repairRenamed, door], 'labels'),
  }));
  const comparedConflict = compareIssue(pin, base, conflictRemote, {
    assignees: [lee, rae],
    labels: [repair, { name: 'urgent', node: 'L_urgent' }],
  });
  assert.equal(comparedConflict.kind, 'compared');
  if (comparedConflict.kind === 'compared') {
    assert.deepEqual(comparedConflict.assignees, { kind: 'conflict', local: [lee, rae], remote: [leeRenamed, sam] });
    assert.deepEqual(comparedConflict.labels, {
      kind: 'conflict',
      local: [repair, { name: 'urgent', node: 'L_urgent' }],
      remote: [repairRenamed, door],
    });
  }
  assert.deepEqual(issueWrite(pin, base, conflictRemote, { assignees: [lee, rae] }), {
    kind: 'refused', reason: 'conflict',
  });
});

test('readIssue verifies stale numbers before unrelated membership parsing while keeping refusal guards', () => {
  const staleMeta = { kind: 'stale_number' as const, held_id: held.id, found_id: 'I_other_door', number: held.number };
  const replacementBase = issuePayload({
    id: 'I_other_door',
    title: 'Replacement issue title must not leak',
  });

  // Replacement issue at held number in verified private repo reports stale_number even when members are unreadable/omitted.
  for (const payload of [
    { ...replacementBase, assignees: null },
    { ...replacementBase, assignees: null, labels: null },
    { kind: 'issue', id: 'I_other_door', number: held.number, url: `https://github.com/${pin.repository}/issues/${held.number}`, repository: repository() },
    {
      ...issuePayload({
        id: 'I_other_door',
        repository: repository('northbank/field-repairs'),
        url: 'https://github.com/northbank/field-repairs/issues/14',
      }),
      assignees: null,
    },
  ]) {
    const result = read(payload);
    assert.deepEqual(result, staleMeta);
    assert.equal(JSON.stringify(result).includes('Replacement issue title'), false);
  }

  // Unrelated fields and getters on a verified stale-number payload are never invoked.
  let invoked = 0;
  const staleWithGetters: Record<string, unknown> = {
    kind: 'issue',
    id: 'I_other_door',
    number: held.number,
    url: `https://github.com/${pin.repository}/issues/${held.number}`,
    repository: repository(),
  };
  for (const key of ['title', 'description', 'state', 'close_reason', 'assignees', 'labels']) {
    Object.defineProperty(staleWithGetters, key, {
      enumerable: true,
      get() {
        invoked += 1;
        throw new Error(`stale getter ${key} must not run`);
      },
    });
  }
  assert.deepEqual(read(staleWithGetters), staleMeta);
  assert.equal(invoked, 0);

  // Never label an unrelated number, bad URL, invalid identity, extra field, foreign response,
  // PUBLIC visibility, or unreadable same-issue read as stale_number.
  assert.deepEqual(read({
    ...replacementBase,
    number: 19,
    url: `https://github.com/${pin.repository}/issues/19`,
    assignees: null,
  }), { kind: 'unavailable' });
  assert.deepEqual(read({
    ...replacementBase,
    url: `https://github.com/${pin.repository}/issues/19`,
    assignees: null,
  }), { kind: 'unavailable' });
  assert.deepEqual(read({
    ...replacementBase,
    url: 'https://github.com/cedar-mill/tasks/issues/14',
    assignees: null,
  }), { kind: 'unavailable' });
  assert.deepEqual(read({ ...replacementBase, id: '', assignees: null }), { kind: 'unavailable' });
  assert.deepEqual(read({ ...replacementBase, id: '\uD800', assignees: null }), { kind: 'unavailable' });
  assert.deepEqual(read({ ...replacementBase, assignees: null, token: access }), { kind: 'unavailable' });
  assert.deepEqual(read({
    ...replacementBase,
    repository: repository('cedar-mill/tasks', 7, 'R_cedar_mill'),
    url: 'https://github.com/cedar-mill/tasks/issues/14',
    assignees: null,
  }), { kind: 'foreign_destination' });
  assert.deepEqual(read({
    ...replacementBase,
    repository: repository(pin.repository, pin.id, pin.node, 'PUBLIC'),
    assignees: null,
  }), { kind: 'unavailable' });
  // Same-issue read or no-held-id read with unreadable members stays unavailable.
  assert.deepEqual(read({ ...issuePayload(), assignees: null }), { kind: 'unavailable' });
  assert.deepEqual(readIssue(pin, null, { ...replacementBase, assignees: null }), { kind: 'unavailable' });

  // Throwing getter on id or url returns unavailable without invoking getters.
  for (const key of ['id', 'url'] as const) {
    const badIdentity: Record<string, unknown> = { ...replacementBase, assignees: null };
    Object.defineProperty(badIdentity, key, {
      enumerable: true,
      get() {
        invoked += 1;
        throw new Error(`identity getter ${key} must not run`);
      },
    });
    assert.deepEqual(read(badIdentity), { kind: 'unavailable' });
  }
  assert.equal(invoked, 0);
});

test('multi-page confirmation requires two distinct reader observation ids and refuses replayed, mixed, or untagged walks', () => {
  const cedar = { repository: 'cedar-mill/tasks', id: 7, node: 'R_cedar_mill' };
  const withTotal = <T extends Record<string, unknown>>(page: T, total: number) => ({ ...page, total_count: total });
  const title = { kind: 'edit' as const, request: { repository: pin, id: held.id, title: 'Latch inspected' } };
  const labelA = repair;
  const labelB = door;
  const labelC = { name: 'urgent', node: 'L_urgent' };

  const labelWalk = (obs?: string) => {
    const pages = [
      withTotal(memberPage(held.id, null, 'c1', true, [labelA], pin, 'labels'), 2),
      withTotal(memberPage(held.id, 'c1', 'c2', false, [labelB], pin, 'labels'), 2),
    ];
    return obs === undefined ? pages : observed(pages, obs);
  };
  const assigneeWalk = (obs?: string) => {
    const pages = [
      withTotal(memberPage(held.id, null, 'a1', true, [joiner], pin, 'assignees'), 2),
      withTotal(memberPage(held.id, 'a1', 'a2', false, [lead], pin, 'assignees'), 2),
    ];
    return obs === undefined ? pages : observed(pages, obs);
  };
  const commentWalk = (obs?: string) => {
    const pages = [
      withTotal(commentPage(held.id, null, 'cm1', true, [{ id: 'C_1', body: 'First.' }]), 2),
      withTotal(commentPage(held.id, 'cm1', 'cm2', false, [{ id: 'C_2', body: 'Second.' }]), 2),
    ];
    return obs === undefined ? pages : observed(pages, obs);
  };

  // 1. One-walk replay through saved pages, copied JSON, and direct manual injection is refused for labels, assignees, and comments.
  const orig = confirmIssueOf(
    issueOf(issuePayload({ assignees: assigneeWalk('obs-orig-a1'), labels: labelWalk('obs-orig-l1') })),
    { assignees: assigneeWalk('obs-orig-a2'), labels: labelWalk('obs-orig-l2') },
  );
  const latestOneWalk = issueOf(issuePayload({
    assignees: assigneeWalk('obs-latest-a1'),
    labels: labelWalk('obs-latest-l1'),
  }));
  assert.deepEqual(confirmIssue(pin, latestOneWalk, { labels: latestOneWalk.labels.pages }), { kind: 'refused' });
  assert.deepEqual(confirmIssue(pin, latestOneWalk, { labels: JSON.parse(JSON.stringify(latestOneWalk.labels.pages)) }), { kind: 'refused' });
  assert.deepEqual(confirmIssue(pin, latestOneWalk, { labels: labelWalk('obs-latest-l1') }), { kind: 'refused' });
  assert.deepEqual(confirmIssue(pin, latestOneWalk, { assignees: latestOneWalk.assignees.pages }), { kind: 'refused' });
  assert.deepEqual(confirmIssue(pin, latestOneWalk, { assignees: JSON.parse(JSON.stringify(latestOneWalk.assignees.pages)) }), { kind: 'refused' });

  // Manually injecting the same observation into saved JSON `confirmed` is still caught at comparison/write time.
  const forgedSameObs = JSON.parse(JSON.stringify(latestOneWalk)) as GitHubIssueSnapshot;
  forgedSameObs.labels.confirmed = JSON.parse(JSON.stringify(latestOneWalk.labels.pages)) as unknown[];
  forgedSameObs.assignees.confirmed = JSON.parse(JSON.stringify(latestOneWalk.assignees.pages)) as unknown[];
  assert.deepEqual(issueWrite(pin, orig, forgedSameObs, { labels: [] }), { kind: 'refused', reason: 'uncomparable' });
  assert.deepEqual(issueWrite(pin, orig, forgedSameObs, { labels: { add: [labelC] } }), { kind: 'refused', reason: 'uncomparable' });
  assert.deepEqual(issueWrite(pin, orig, forgedSameObs, { assignees: [] }), { kind: 'refused', reason: 'uncomparable' });
  assert.deepEqual(issueWrite(pin, orig, forgedSameObs, { assignees: { add: [latch] } }), { kind: 'refused', reason: 'uncomparable' });
  assert.deepEqual(issueWrite(pin, orig, forgedSameObs, { title: 'Latch inspected' }), title);

  // Same replay refusal for comments (direct saved pages, copied JSON, and manually forged `confirmed`).
  const earlierComments = verifiedComments(held.id, [
    { id: 'C_old', body: 'Earlier.' },
    { id: 'C_2', body: 'Second.' },
  ]);
  const oneWalkComments = assembleComments(pin, held.id, commentWalk('obs-cm-1'));
  assert.equal(oneWalkComments.kind, 'comments');
  if (oneWalkComments.kind === 'comments') {
    assert.deepEqual(confirmComments(pin, oneWalkComments, oneWalkComments.pages), { kind: 'refused' });
    assert.deepEqual(confirmComments(pin, oneWalkComments, JSON.parse(JSON.stringify(oneWalkComments.pages))), { kind: 'refused' });
    assert.deepEqual(confirmComments(pin, oneWalkComments, commentWalk('obs-cm-1')), { kind: 'refused' });
    const forgedComments = JSON.parse(JSON.stringify(oneWalkComments)) as typeof oneWalkComments;
    forgedComments.confirmed = JSON.parse(JSON.stringify(oneWalkComments.pages)) as unknown[];
    assert.equal(commentsAbsent(pin, held.id, earlierComments, forgedComments), 'unknown');
  }

  // 2. Saved multi-page data missing `observation` stays displayable, invents no observation ID, and cannot confirm or write.
  const untaggedIssue = issueOf(issuePayload({ assignees: assigneeWalk(), labels: labelWalk() }));
  assert.equal(untaggedIssue.labels.coverage, 'complete');
  assert.deepEqual(untaggedIssue.labels.values, [labelA, labelB]);
  assert.equal(JSON.stringify(untaggedIssue.labels.pages).includes('observation'), false);
  const reassembledUntagged = issueOf(issuePayload({ labels: JSON.parse(JSON.stringify(untaggedIssue.labels.pages)) }));
  assert.equal(JSON.stringify(reassembledUntagged.labels.pages).includes('observation'), false);
  assert.deepEqual(confirmIssue(pin, untaggedIssue, { labels: labelWalk('obs-fresh-2') }), { kind: 'refused' });
  assert.deepEqual(confirmIssue(pin, latestOneWalk, { labels: labelWalk() }), { kind: 'refused' });
  assert.deepEqual(issueWrite(pin, orig, untaggedIssue, { labels: [] }), { kind: 'refused', reason: 'uncomparable' });
  assert.deepEqual(issueWrite(pin, orig, untaggedIssue, { title: 'Latch inspected' }), title);

  const untaggedComments = assembleComments(pin, held.id, commentWalk());
  assert.equal(untaggedComments.kind, 'comments');
  if (untaggedComments.kind === 'comments') {
    assert.equal(untaggedComments.coverage, 'complete');
    assert.equal(JSON.stringify(untaggedComments.pages).includes('observation'), false);
    assert.deepEqual(confirmComments(pin, untaggedComments, commentWalk('obs-cm-2')), { kind: 'refused' });
    assert.equal(commentsAbsent(pin, held.id, earlierComments, untaggedComments), 'unknown');
  }

  // 3. Mixing observations within one walk (different IDs or tagged + untagged) fails the walk while keeping entries visible.
  const mixedLabelWalks = [
    [
      { ...withTotal(memberPage(held.id, null, 'c1', true, [labelA], pin, 'labels'), 2), observation: 'obs-1' },
      { ...withTotal(memberPage(held.id, 'c1', 'c2', false, [labelB], pin, 'labels'), 2), observation: 'obs-2' },
    ],
    [
      { ...withTotal(memberPage(held.id, null, 'c1', true, [labelA], pin, 'labels'), 2), observation: 'obs-1' },
      withTotal(memberPage(held.id, 'c1', 'c2', false, [labelB], pin, 'labels'), 2),
    ],
    [
      withTotal(memberPage(held.id, null, 'c1', true, [labelA], pin, 'labels'), 2),
      { ...withTotal(memberPage(held.id, 'c1', 'c2', false, [labelB], pin, 'labels'), 2), observation: 'obs-2' },
    ],
  ];
  for (const mixed of mixedLabelWalks) {
    const snap = issueOf(issuePayload({ assignees: people([joiner]), labels: mixed }));
    assert.equal(snap.labels.coverage, 'failed');
    assert.deepEqual(snap.labels.values, [labelA, labelB]);
    assert.deepEqual(confirmIssue(pin, snap, { labels: labelWalk('obs-3') }), { kind: 'refused' });
    assert.deepEqual(confirmIssue(pin, latestOneWalk, { labels: mixed }), { kind: 'refused' });
    assert.deepEqual(issueWrite(pin, orig, snap, { labels: [] }), { kind: 'refused', reason: 'uncomparable' });
    assert.deepEqual(issueWrite(pin, orig, snap, { title: 'Latch inspected' }), title);
    const replayed = issueOf(issuePayload({ labels: JSON.parse(JSON.stringify(snap.labels.pages)) }));
    assert.equal(replayed.labels.coverage, 'failed');
    assert.deepEqual(replayed.labels.values, [labelA, labelB]);
  }
  const mixedComments = assembleComments(pin, held.id, [
    { ...withTotal(commentPage(held.id, null, 'cm1', true, [{ id: 'C_1', body: 'First.' }]), 2), observation: 'obs-c1' },
    { ...withTotal(commentPage(held.id, 'cm1', 'cm2', false, [{ id: 'C_2', body: 'Second.' }]), 2), observation: 'obs-c2' },
  ]);
  assert.equal(mixedComments.kind, 'comments');
  if (mixedComments.kind === 'comments') {
    assert.equal(mixedComments.coverage, 'failed');
    assert.deepEqual(mixedComments.comments, [{ id: 'C_1', body: 'First.' }, { id: 'C_2', body: 'Second.' }]);
    assert.equal(commentsAbsent(pin, held.id, earlierComments, mixedComments), 'unknown');
  }

  // 4. Distinct legitimate observations with equal data and cursors succeed across JSON storage,
  // and `observation` stays separate from cursor values (even if a string coincides with a cursor) and case-sensitive.
  const confirmedDistinct = confirmIssueOf(latestOneWalk, {
    assignees: assigneeWalk('obs-latest-a2'),
    labels: labelWalk('obs-latest-l2'),
  });
  const storedOrig = JSON.parse(JSON.stringify(orig)) as GitHubIssueSnapshot;
  const storedLatest = JSON.parse(JSON.stringify(confirmedDistinct)) as GitHubIssueSnapshot;
  assert.deepEqual(issueWrite(pin, storedOrig, storedLatest, { labels: [] }), {
    kind: 'edit', request: { repository: pin, id: held.id, labelIds: [] },
  });
  assert.deepEqual(issueWrite(pin, storedOrig, storedLatest, { labels: { add: [labelC] }, assignees: { add: [latch] } }), {
    kind: 'edit', request: { repository: pin, id: held.id, addAssigneeIds: [latch.node], addLabelIds: [labelC.node] },
  });
  // Observation ID is separate from cursors (`'c1'` does not collide with cursor `'c1'`) and case-sensitive (`'obs-a'` !== `'OBS-A'`).
  const cursorCoincide = confirmIssueOf(
    issueOf(issuePayload({ assignees: people([joiner]), labels: labelWalk('c1') })),
    { labels: labelWalk('C1') },
  );
  assert.deepEqual(issueWrite(pin, storedOrig, cursorCoincide, { labels: [] }), {
    kind: 'edit', request: { repository: pin, id: held.id, labelIds: [] },
  });
  const confirmedDistinctComments = confirmCommentsOf(oneWalkComments, commentWalk('obs-cm-2'));
  assert.deepEqual(
    commentsAbsent(pin, held.id, earlierComments, JSON.parse(JSON.stringify(confirmedDistinctComments))),
    ['C_old'],
  );

  // 5. Malformed observations (empty, whitespace, control, >200 chars, null, getter) fail only their collection;
  // foreign rejected pages never leak or poison observation tracking; one-page sets work without observation or second read.
  let invoked = 0;
  const obsGetterPage = { ...memberPage(held.id, null, null, false, [labelA], pin, 'labels') };
  Object.defineProperty(obsGetterPage, 'observation', {
    enumerable: true,
    get() {
      invoked += 1;
      throw new Error('observation getter must not run');
    },
  });
  for (const badObsPage of [
    { ...memberPage(held.id, null, null, false, [labelA], pin, 'labels'), observation: '' },
    { ...memberPage(held.id, null, null, false, [labelA], pin, 'labels'), observation: 'obs 1' },
    { ...memberPage(held.id, null, null, false, [labelA], pin, 'labels'), observation: 'obs\n1' },
    { ...memberPage(held.id, null, null, false, [labelA], pin, 'labels'), observation: 'o'.repeat(201) },
    { ...memberPage(held.id, null, null, false, [labelA], pin, 'labels'), observation: null },
    obsGetterPage,
  ]) {
    const badSnap = issueOf(issuePayload({ assignees: people([joiner]), labels: [badObsPage] }));
    assert.equal(badSnap.labels.coverage, 'failed');
    assert.deepEqual(issueWrite(pin, storedOrig, badSnap, { labels: [] }), { kind: 'refused', reason: 'uncomparable' });
    assert.deepEqual(issueWrite(pin, storedOrig, badSnap, { title: 'Latch inspected' }), title);
  }
  assert.equal(invoked, 0);

  const foreignWithObs = issueOf(issuePayload({
    labels: [
      { ...memberPage(held.id, null, 'c1', true, [labelA], pin, 'labels'), observation: 'obs-keep' },
      { ...memberPage(held.id, 'c1', 'c2', false, [{ name: 'secret', node: 'L_secret' }], cedar, 'labels'), observation: 'obs-foreign-secret' },
      { ...memberPage(held.id, 'c1', 'c2', false, [labelB], pin, 'labels'), observation: 'obs-keep' },
    ],
  }));
  assert.equal(foreignWithObs.labels.coverage, 'parent');
  assert.deepEqual(foreignWithObs.labels.values, [labelA, labelB]);
  assert.equal(JSON.stringify(foreignWithObs).includes('obs-foreign-secret'), false);

  const singlePageUntagged = issueOf(issuePayload({
    assignees: people([joiner]),
    labels: people([labelA, labelB], 'labels'),
  }));
  assert.deepEqual(issueWrite(pin, singlePageUntagged, singlePageUntagged, { assignees: [], labels: [] }), {
    kind: 'edit', request: { repository: pin, id: held.id, assigneeIds: [], labelIds: [] },
  });
});
