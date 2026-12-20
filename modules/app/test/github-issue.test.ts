import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { madeUpBrief } from '../../brief/test/helpers/made-up.ts';
import { githubIssues } from '../../connections/src/github.ts';
import { githubCommentRecoveryStep } from '../../effects/src/github-issues.ts';
import { PART_TABLES } from '../../host/src/parts.ts';
import { madeUp, startInstall } from '../../host/test/helpers/local-install.ts';
import { screen } from '../../host/test/helpers/ways.ts';
import { openStore } from '../../store/src/store.ts';
import type { Store } from '../../store/src/store.ts';
import type { Matter } from '../../../contracts/matter.ts';

const entry = 'modules/host/test/helpers/github-entry.ts';
const path = '/__test/github';
const repository = 'example-org/private-tasks';
const repoNode = 'R_synthetic';
const bindings = { GITHUB_ISSUE_REPOSITORY: repository, GITHUB_ISSUE_REPOSITORY_ID: '994', GITHUB_ISSUE_TOKEN: 'synthetic-provider-secret' };
const approved = { title: '  Approved issue title  ', body: 'Approved body only\n\n    Keep indentation.\n' };
const confirmation = { repository, repository_id: 994, ...approved, confirm: true };

async function fixture(t: TestContext, vars: Readonly<Record<string, string>> = { GITHUB_ISSUE_CREATION_ENABLED: 'true' },
    beforeCommentRecovery?: (store: Store, matter: string) => Promise<void>) {
  const install = await startInstall({ testEntry: entry, vars: { ...bindings, ...vars } });
  t.after(() => install.close());
  const database = await install.database();
  // Start with the reviewed schema, then let the normal request path upgrade it.
  const previous = PART_TABLES.map((part) => part.part === 'effects' ? {
    ...part, steps: part.steps.slice(0, beforeCommentRecovery === undefined ? -1 : part.steps.indexOf(githubCommentRecoveryStep)),
  } : part);
  const store = await openStore(database as unknown as D1Database, previous);
  const brief = madeUpBrief('you', new Date());
  assert.equal(await store.land(brief.writes), 'landed');
  await beforeCommentRecovery?.(store, brief.matters.lumber!);
  const person = screen(install);
  const password = madeUp('owner');
  assert.equal((await person.call('password_set', { code: install.setupCode, password })).result, 'set');
  const observed = async () => (await install.fetch(path)).json() as Promise<{ created: number; requests: { operation: string; variables: unknown }[] }>;
  const mode = async (name: string) => assert.equal((await install.fetch(path, { method: 'POST', body: name })).status, 204);
  const reloaded = async () => {
    const again = screen(install);
    assert.equal((await again.call('sign_in', { password })).result, 'signed_in');
    return again;
  };
  return { install, person, store, matters: brief.matters, observed, mode, reloaded };
}

test('owner creation checks visibility immediately before the ID-bound mutation and keeps the same-matter receipt', async (t) => {
  const { install, person, store, matters, observed, mode, reloaded } = await fixture(t);
  const agent = await person.call('agent_create', { name: 'synthetic agent', level: 'prepare' });
  assert.equal(agent.result, 'created');
  const agentScreen = screen(install, String(agent.token));
  const anonymous = screen(install);
  const matter = matters.lumber!;
  const before = await person.call('matter_get', { matter });
  assert.equal((before.matter as Matter).title, 'Pellworth Lumber invoice 2093');
  assert.equal((await person.call('github_issue_status')).can_create, true);
  assert.deepEqual((await person.call('github_issue_status')).issues, []);
  const input = { ...confirmation, matter, request_id: 'issue-confirm-01' };

  for (const [client, refusal] of [[anonymous, 'not_signed_in'], [agentScreen, 'not_allowed']] as const) {
    assert.equal((await client.call('github_issue_create', input)).result, refusal);
    assert.equal((await client.call('github_issue_status')).result, refusal);
    assert.equal((await client.call('github_issue_lookup', { matter })).result, refusal);
    assert.equal((await client.call('github_issue_attach', { matter, number: 1, issue_id: 'I_fake', confirm: true })).result, refusal);
    assert.equal((await client.call('github_issue_read', { matter })).result, refusal);
    assert.equal((await client.call('github_issue_update', { matter, state: 'closed', confirm: true, request_id: 'agent-update' })).result, refusal);
    assert.equal((await client.call('github_issue_edit_details', { matter, issue_id: 'I_synthetic_1', original_title: 'Old', title: 'New',
      confirm: true, request_id: 'agent-details' })).result, refusal);
    const pick = { matter, issue_id: 'I_synthetic_1', collection: 'assignees', action: 'add' };
    assert.equal((await client.call('github_issue_member_choices', pick)).result, refusal);
    assert.equal((await client.call('github_issue_change_member', { ...pick, node: 'U_anja', name: 'anja-sample',
      confirm: true, request_id: 'agent-member' })).result, refusal);
    assert.equal((await client.call('github_issue_comment', { matter, body: 'An agent comment', confirm: true, request_id: 'agent-comment' })).result, refusal);
  }
  assert.equal((await person.call('github_issue_create', { ...input, confirm: false, request_id: 'no-confirmation' })).result, 'invalid_input');
  assert.equal((await person.call('github_issue_create', { ...input, source: 'https://example.invalid/source' })).result, 'invalid_input');
  assert.equal((await person.call('github_issue_create', { ...input, repository_id: 995 })).result, 'issue_destination_changed');
  assert.equal((await person.call('github_issue_create', { ...input, repository: 'example-org/other-tasks' })).result, 'issue_destination_changed');
  assert.equal((await person.call('github_issue_create', { ...input, matter: 'missing', request_id: 'missing-matter' })).result, 'unknown_matter');
  assert.deepEqual(await observed(), { created: 0, requests: [] });

  for (const invalid of ['wrong_id', 'wrong_name', 'public', 'internal', 'disabled', 'redirect', 'denied']) {
    await mode(invalid);
    const result = await person.call('github_issue_create', input);
    assert.equal(result.result, 'issue_destination_unverified', invalid);
    assert.doesNotMatch(JSON.stringify(result), /synthetic-provider-secret/);
  }
  assert.equal((await observed()).requests.some(({ operation }) => operation === 'Create'), false);
  for (const changed of ['public_at_preflight', 'other_node_at_preflight', 'wrong_id_at_preflight', 'disabled_at_preflight', 'unreadable_at_preflight']) {
    await mode(changed);
    const beforeCount = (await observed()).requests.length;
    assert.equal((await person.call('github_issue_create', input)).result, 'issue_destination_unverified', changed);
    assert.deepEqual((await observed()).requests.slice(beforeCount).map(({ operation }) => operation), ['Destination', 'Preflight']);
    assert.deepEqual((await person.call('github_issue_status', { matter })).issues, []);
  }
  await mode('refused');
  const refused = await person.call('github_issue_create', input);
  assert.equal(refused.result, 'issue_refused');
  assert.equal((await observed()).created, 0);
  assert.doesNotMatch(JSON.stringify(refused), /synthetic-provider-secret/);
  assert.deepEqual((await person.call('github_issue_status', { matter })).issues, []);
  assert.equal((await person.call('github_issue_create', { ...input, matter: matters.water })).result, 'request_id_reused');

  await mode('hold');
  const first = person.call('github_issue_create', input);
  try {
    const held = await install.fetch(path + '?wait', { signal: AbortSignal.timeout(12_000) });
    assert.equal((await held.json() as { created: number }).created, 1);
    const overlap = await Promise.all([
      person.call('github_issue_create', input),
      person.call('github_issue_create', { ...input, request_id: 'issue-confirm-02' }),
    ]);
    assert.deepEqual(overlap.map((answer) => answer.result), ['issue_unknown', 'issue_unknown']);
    assert.equal((await person.call('github_issue_attach', { matter, number: 1, issue_id: 'I_synthetic_1', confirm: true })).result, 'issue_in_progress');
  } finally {
    await install.fetch(path + '?release', { method: 'POST' });
  }
  const receipt = await first;
  assert.equal(receipt.result, 'issue_created');
  assert.deepEqual(await person.call('github_issue_create', input), receipt);
  assert.deepEqual(await person.call('github_issue_create', { ...input, request_id: 'issue-confirm-02' }), receipt);
  const writes = (await observed()).requests.filter(({ operation }) => operation === 'Create');
  assert.deepEqual(writes, Array.from({ length: 2 }, () => ({ operation: 'Create', variables: { input: { repositoryId: repoNode, ...approved } } })));
  assert.equal((await observed()).created, 1);
  const again = await reloaded();
  assert.deepEqual((await again.call('github_issue_status')).issues, [{ matter, repository, repository_id: 994, number: 1 }]);
  assert.equal((await again.call('github_issue_lookup', { matter })).url, `https://github.com/${repository}/issues/1`);
  assert.deepEqual(await again.call('matter_get', { matter }), before);
  assert.doesNotMatch(install.logs(), /Approved issue title|Approved body only|synthetic-provider-secret/);
  const kept = await store.rows('SELECT * FROM effects_github_issues');
  assert.equal(kept.length, 1);
  assert.doesNotMatch(JSON.stringify(kept), /Approved issue title|Approved body only|synthetic-provider-secret/);
});

test('overlapping approvals with one request ID can mutate only one matter', async (t) => {
  const { person, matters, mode, observed } = await fixture(t);
  await mode('race');
  const input = { ...confirmation, request_id: 'cross-matter-reused' };
  const outcomes = await Promise.all([
    person.call('github_issue_create', { ...input, matter: matters.lumber }),
    person.call('github_issue_create', { ...input, matter: matters.water }),
  ]);
  assert.deepEqual(outcomes.map(({ result }) => result).sort(), ['issue_created', 'request_id_reused']);
  const observedAt = await observed();
  assert.equal(observedAt.requests.filter(({ operation }) => operation === 'Destination').length, 2);
  assert.equal(observedAt.requests.filter(({ operation }) => operation === 'Create').length, 1);
  const won = outcomes.find(({ result }) => result === 'issue_created')!;
  assert.deepEqual(await person.call('github_issue_create', { ...input, matter: won.matter }), won);
  assert.deepEqual(await observed(), observedAt);
});

test('an owner can recover a lost issue without mutating GitHub, even after rename and reuse of the old name', async (t) => {
  const { person, store, matters, mode, observed, reloaded } = await fixture(t);
  const matter = matters.water!;
  const input = { ...confirmation, matter, request_id: 'lost-issue-confirm' };
  await mode('lost');
  const lost = await person.call('github_issue_create', input);
  assert.equal(lost.result, 'issue_unknown');
  assert.equal(lost.recoverable, true);
  assert.doesNotMatch(JSON.stringify(lost), /synthetic-provider-secret/);
  await mode('rename');
  assert.equal((await person.call('github_issue_lookup', { matter, number: 2 })).result, 'issue_unverified');
  const found = await person.call('github_issue_lookup', { matter, number: 1 });
  assert.equal(found.result, 'issue_found');
  assert.equal(found.title, approved.title);
  assert.equal(found.url, 'https://github.com/example-org/renamed-tasks/issues/1');
  const attach = { matter, number: 1, issue_id: found.issue_id, confirm: true };
  assert.equal((await person.call('github_issue_attach', { ...attach, confirm: false })).result, 'invalid_input');
  assert.equal((await person.call('github_issue_attach', { ...attach, issue_id: 'I_not_reviewed' })).result, 'issue_unverified');
  await mode('changed_issue');
  assert.equal((await person.call('github_issue_attach', attach)).result, 'issue_unverified');
  await mode('public');
  assert.equal((await person.call('github_issue_attach', attach)).result, 'issue_unverified');
  await mode('rename');
  assert.equal((await person.call('github_issue_attach', attach)).result, 'issue_attached');
  assert.equal((await person.call('github_issue_create', input)).result, 'issue_created');
  const again = await reloaded();
  assert.deepEqual((await again.call('github_issue_status')).issues, [{ matter, repository, repository_id: 994, number: 1 }]);
  assert.equal((await again.call('github_issue_lookup', { matter })).url, found.url);
  await mode('changed_issue');
  assert.equal((await again.call('github_issue_lookup', { matter })).result, 'issue_unverified');
  await mode('other_node');
  assert.equal((await again.call('github_issue_lookup', { matter })).result, 'issue_unverified');

  const legacy = matters.lumber!;
  await store.land([{ sql: 'INSERT INTO effects_github_issues (matter,repository,repository_id,attempt,number,claimed_at,created_at) VALUES (?,?,994,?,1,?,?)',
    values: [legacy, repository, 'older-claim', new Date().toISOString(), new Date().toISOString()] }]);
  await mode('normal');
  assert.equal((await again.call('github_issue_lookup', { matter: legacy })).url, `https://github.com/${repository}/issues/1`);
  await mode('rename');
  assert.equal((await again.call('github_issue_lookup', { matter: legacy })).result, 'issue_unverified');
  assert.equal((await observed()).requests.filter(({ operation }) => operation === 'Create').length, 1);
});

test('a complete read configuration defaults to off and refuses a create without contacting the provider', async (t) => {
  const { person, matters, observed } = await fixture(t, {});
  const status = await person.call('github_issue_status');
  assert.deepEqual(status.destination, { repository, id: 994 });
  assert.equal(status.can_create, false);
  assert.equal((await person.call('github_issue_create', { ...confirmation, matter: matters.lumber })).result, 'issue_creation_held');
  assert.deepEqual(await observed(), { created: 0, requests: [] });
});

test('the adapter requires an exact opt-in and the real entry stays off with incomplete bindings', async (t) => {
  let sent = 0;
  const transport = async () => { sent += 1; throw new Error('unexpected provider request'); };
  for (const flag of [undefined, 'false', 'TRUE', ' true ', '1']) {
    const adapter = githubIssues({ ...bindings, ...(flag === undefined ? {} : { GITHUB_ISSUE_CREATION_ENABLED: flag }) }, transport)!;
    assert.equal(adapter.canCreate, false);
    assert.deepEqual(await adapter.create({ id: 994, repository, node: repoNode }, approved.title, approved.body), { kind: 'held' });
  }
  assert.equal(githubIssues({ ...bindings, GITHUB_ISSUE_CREATION_ENABLED: 'true' }, transport)?.canCreate, true);
  assert.equal(githubIssues({ ...bindings, GITHUB_ISSUE_CREATION_ENABLED: 'true', GITHUB_ISSUE_TOKEN: '' }, transport), null);
  assert.equal(sent, 0);
  const install = await startInstall({ vars: { GITHUB_ISSUE_CREATION_ENABLED: 'true', GITHUB_ISSUE_REPOSITORY: repository, GITHUB_ISSUE_REPOSITORY_ID: '994' } });
  t.after(() => install.close());
  const person = screen(install);
  assert.equal((await person.call('password_set', { code: install.setupCode, password: madeUp('owner') })).result, 'set');
  const status = await person.call('github_issue_status');
  assert.equal(status.destination, null);
  assert.equal(status.can_create, false);
  assert.equal((await person.call('github_issue_create', { ...confirmation, matter: 'fake1' })).result, 'issue_unconfigured');
});

test('the real entry exposes the deployment opt-in to an owner', async (t) => {
  const install = await startInstall({ vars: { ...bindings, GITHUB_ISSUE_CREATION_ENABLED: 'true' } });
  t.after(() => install.close());
  const person = screen(install);
  assert.equal((await person.call('password_set', { code: install.setupCode, password: madeUp('owner') })).result, 'set');
  const status = await person.call('github_issue_status');
  assert.deepEqual(status.destination, { repository, id: 994 });
  assert.equal(status.can_create, true);
});

test('a synthetic visibility flip during mutation demonstrates the remaining provider boundary', async (t) => {
  const { person, matters, mode, observed } = await fixture(t);
  await mode('public_at_mutation');
  const matter = matters.lumber!;
  assert.equal((await person.call('github_issue_create', { ...confirmation, matter })).result, 'issue_unknown');
  const trace = await observed();
  assert.deepEqual(trace.requests.map(({ operation }) => operation), ['Destination', 'Preflight', 'Create']);
  assert.equal(trace.created, 1, 'the fake can accept a create despite a private preflight');
  assert.deepEqual((await person.call('github_issue_status', { matter })).issues, [
    { matter, repository, repository_id: 994, number: null, recoverable: true },
  ]);
  assert.equal((await person.call('github_issue_create', { ...confirmation, matter })).result, 'issue_unknown');
  assert.deepEqual(await observed(), trace);
});

test('handling a Brief matter preserves its linked issue without changing GitHub', async (t) => {
  const { person, store, matters, observed, reloaded } = await fixture(t);
  const matter = matters.deposit!;
  const matterRow = await person.call('matter_get', { matter });
  assert.equal(matterRow.result, 'matter');
  const detail = matterRow.matter as Matter;
  assert.equal(detail.title, 'Deposit for the Halvik porch');
  const [linkedPerson] = matterRow.people as { person: string }[];
  assert.ok(linkedPerson);
  const contact = await person.call('person_get', { person: linkedPerson.person });
  assert.equal(contact.result, 'person');
  assert.equal((contact.person as { name: string }).name, 'Teodor Halvik');
  const privateQuote = 'We are happy with the estimate. Where should we send the deposit?';
  const messages = matterRow.messages as { quote: string }[];
  assert.ok(messages.some(({ quote }) => quote === privateQuote));

  const notes = 'Private fixture note about the porch. Keep this in Comms.';
  const edited = await person.call('matter_edit', { matter, version: detail.version, notes });
  assert.equal(edited.result, 'changed');
  const noted = await person.call('matter_get', { matter });
  assert.equal((noted.matter as Matter).notes, notes);

  const createInput = { ...confirmation, matter, request_id: 'issue-775-proof-01' };
  const created = await person.call('github_issue_create', createInput);
  const heldIssue = { matter, repository, repository_id: 994, number: 1 };
  assert.equal(created.result, 'issue_created');
  for (const [key, value] of Object.entries(heldIssue)) assert.equal(created[key], value);

  const before = await observed();
  assert.equal(before.created, 1);
  assert.deepEqual(before.requests.filter(({ operation }) => operation === 'Create'), [
    { operation: 'Create', variables: { input: { repositoryId: repoNode, ...approved } } },
  ]);

  assert.equal((await person.call('matter_set_state', { matter, to: 'done' })).result, 'changed');
  const handled = await person.call('matter_get', { matter });
  assert.equal((handled.matter as Matter).state, 'done');
  assert.equal((handled.matter as Matter).notes, notes);
  assert.ok((handled.messages as { quote: string }[]).some(({ quote }) => quote === privateQuote));
  const status = await person.call('github_issue_status', { matter });
  assert.deepEqual(status.issues, [heldIssue]);
  assert.deepEqual(await observed(), before, 'handling the matter does not contact GitHub');

  const lookup = await person.call('github_issue_lookup', { matter });
  assert.equal(lookup.result, 'issue_found');
  assert.equal(lookup.number, 1);
  assert.equal(lookup.url, `https://github.com/${repository}/issues/1`);
  assert.deepEqual((await observed()).requests.slice(before.requests.length).map(({ operation }) => operation), ['Receipt']);

  assert.equal((await person.call('matter_set_state', { matter, to: 'open' })).result, 'changed');
  assert.deepEqual(await person.call('github_issue_create', createInput), created);
  assert.equal((await observed()).created, 1);

  const again = await reloaded();
  assert.deepEqual((await again.call('github_issue_status', { matter })).issues, [heldIssue]);
  const reopened = await again.call('matter_get', { matter });
  assert.equal((reopened.matter as Matter).state, 'open');
  assert.equal((reopened.matter as Matter).notes, notes);
  const kept = await store.rows('SELECT matter, repository, repository_id, number, issue_node FROM effects_github_issues WHERE matter = ?', matter);
  assert.deepEqual(kept, [{ ...heldIssue, issue_node: 'I_synthetic_1' }]);
});

test('a deliberate link to an existing private issue verifies the exact choice and never replaces a receipt', async (t) => {
  const { person, matters, observed, mode, reloaded } = await fixture(t, {});
  const id = matters.deposit!;
  await mode('remote issue 25 Existing fictional estimate');
  await mode('remote issue 26 Another fictional job');
  const repo = { matter: id, repository_id: 994 };
  const wanted = { ...repo, number: 25 };
  assert.equal((await person.call('github_issue_status', { matter: id })).can_create, false);
  assert.equal((await person.call('github_issue_lookup', { matter: id, number: 25 })).result, 'issue_no_claim');
  assert.equal((await person.call('github_issue_lookup', { ...wanted, repository_id: 995 })).result, 'issue_destination_changed');
  assert.equal((await person.call('github_issue_lookup', { ...wanted, matter: 'missing' })).result, 'unknown_matter');
  const preview = await person.call('github_issue_lookup', wanted);
  assert.equal(preview.result, 'issue_found');
  assert.equal(preview.repository_id, 994);
  assert.equal(preview.title, 'Existing fictional estimate');
  const attach = { ...wanted, issue_id: preview.issue_id, confirm: true, request_id: 'explicit-existing-link' };
  assert.equal((await person.call('github_issue_attach', { ...attach, request_id: 'link-without-confirmation', confirm: false })).result, 'invalid_input');
  assert.equal((await person.call('github_issue_attach', { ...attach, request_id: 'link-wrong-issue', issue_id: 'I_other' })).result, 'issue_unverified');
  await mode('changed_issue');
  assert.equal((await person.call('github_issue_attach', attach)).result, 'issue_unverified');
  await mode('public');
  assert.equal((await person.call('github_issue_attach', attach)).result, 'issue_unverified');
  await mode('normal');
  assert.deepEqual((await person.call('github_issue_status', { matter: id })).issues, []);

  const linked = await person.call('github_issue_attach', attach);
  assert.equal(linked.result, 'issue_attached');
  assert.equal(linked.issue_id, 'I_synthetic_25');
  const again = await reloaded();
  assert.deepEqual(await again.call('github_issue_attach', attach), linked);
  assert.equal((await again.call('github_issue_attach', { ...repo, number: 26, issue_id: 'I_synthetic_26', confirm: true })).result,
    'issue_already_attached');
  assert.equal((await again.call('github_issue_create', { ...confirmation, matter: id })).result, 'issue_already_attached');
  assert.equal((await again.call('github_issue_lookup', { matter: id })).issue_id, 'I_synthetic_25');

  const other = matters.lumber!;
  const competing = await Promise.all([25, 26].map((number) => again.call('github_issue_attach', {
    ...repo, matter: other, number, issue_id: `I_synthetic_${number}`, confirm: true,
  })));
  assert.deepEqual(competing.map(({ result }) => result).sort(), ['issue_already_attached', 'issue_attached']);
  assert.equal((await again.call('github_issue_lookup', { matter: other })).issue_id,
    competing.find(({ result }) => result === 'issue_attached')?.issue_id);
  assert.equal((await observed()).requests.some(({ operation }) => ['Create', 'EditIssue', 'AddComment'].includes(String(operation))), false);
});

test('one customer issue keeps shared state and comments both ways without duplicates or private notes', async (t) => {
  const { person, store, matters, observed, mode, reloaded } = await fixture(t);
  const matter = matters.deposit!;
  assert.equal((await person.call('github_issue_read', { matter })).result, 'issue_no_claim');
  const created = await person.call('github_issue_create', { ...confirmation, matter, request_id: 'sync-create' });
  assert.equal(created.result, 'issue_created');
  const detail = await person.call('matter_get', { matter });
  const privateNote = 'Private note: the back gate code is 4411. Never send this.';
  assert.equal((await person.call('matter_edit', { matter, version: (detail.matter as Matter).version, notes: privateNote })).result, 'changed');

  const first = await person.call('github_issue_read', { matter });
  assert.equal(first.result, 'issue_read');
  assert.equal(first.state, 'open');
  assert.deepEqual(first.comments, []);
  assert.equal(first.sync, 'agreed');

  const closed = await person.call('github_issue_update', { matter, state: 'closed', reason: 'completed', confirm: true, request_id: 'sync-close' });
  assert.equal(closed.result, 'issue_updated');
  assert.equal(closed.state, 'closed');
  const afterClose = await person.call('github_issue_read', { matter });
  assert.equal(afterClose.state, 'closed');
  assert.equal(afterClose.close_reason, 'completed');

  await mode('remote open 1');
  const reopened = await person.call('github_issue_read', { matter });
  assert.equal(reopened.state, 'open');

  const commented = await person.call('github_issue_comment', { matter, body: 'The side gate is fixed.', confirm: true, request_id: 'sync-comment' });
  assert.equal(commented.result, 'comment_added');
  const withMine = await person.call('github_issue_read', { matter });
  assert.equal((withMine.comments as { body: string }[]).filter((one: { body: string }) => one.body === 'The side gate is fixed.').length, 1);

  await mode('remote comment 1 Please bring the invoice.');
  const withTheirs = await person.call('github_issue_read', { matter });
  assert.ok((withTheirs.comments as { body: string; direction: string }[]).some((one: { body: string; direction: string }) => one.body === 'Please bring the invoice.' && one.direction === 'in'));

  const writes = async () => (await observed()).requests.filter(({ operation }) => operation === 'AddComment').length;
  const before = await writes();
  const [posted] = (await observed()).requests.filter(({ operation }) => operation === 'AddComment');
  const sent = (posted?.variables as { input: { subjectId: string; body: string } }).input;
  assert.equal(sent.subjectId, 'I_synthetic_1');
  assert.match(sent.body, /^<!-- diligent-comment:[0-9a-f-]{36} -->\n\nThe side gate is fixed\.$/);
  assert.deepEqual(await person.call('github_issue_comment', { matter, body: 'The side gate is fixed.', confirm: true, request_id: 'sync-comment' }), commented);
  assert.equal(await writes(), before);

  const again = await reloaded();
  const afterRestart = await again.call('github_issue_read', { matter });
  assert.equal((afterRestart.comments as { body: string }[]).filter((one: { body: string }) => one.body === 'The side gate is fixed.').length, 1);
  assert.equal((afterRestart.comments as { body: string }[]).filter((one: { body: string }) => one.body === 'Please bring the invoice.').length, 1);

  assert.doesNotMatch(JSON.stringify((await observed()).requests), /4411|Private note|back gate/);
  const keptComments = await store.rows('SELECT * FROM effects_github_comments');
  assert.doesNotMatch(JSON.stringify(keptComments), /4411|Private note|back gate/);
  assert.equal(((await again.call('matter_get', { matter })).matter as Matter).notes, privateNote);
});

test('a state conflict keeps both sides and writes nothing until the owner chooses', async (t) => {
  const { person, matters, observed, mode } = await fixture(t);
  const matter = matters.deposit!;
  await person.call('github_issue_create', { ...confirmation, matter, request_id: 'conflict-create' });
  assert.equal((await person.call('github_issue_read', { matter })).state, 'open');

  await mode('remote closed 1 duplicate');
  const conflict = await person.call('github_issue_update', { matter, state: 'closed', reason: 'not_planned', confirm: true, request_id: 'conflict-one' });
  assert.equal(conflict.result, 'issue_conflict');
  assert.deepEqual(conflict.local, { state: 'closed', close_reason: 'not_planned' });
  assert.deepEqual(conflict.remote, { state: 'closed', close_reason: 'duplicate' });
  assert.equal((await observed()).requests.filter(({ operation }) => operation === 'EditIssue').length, 0);

  const read = await person.call('github_issue_read', { matter });
  assert.equal(read.state, 'closed');
  assert.deepEqual(read.pending, { state: 'closed', close_reason: 'not_planned' });
  assert.equal(read.sync, 'conflict');

  const accepted = await person.call('github_issue_update', { matter, state: 'closed', reason: 'duplicate', confirm: true, request_id: 'conflict-two' });
  assert.equal(accepted.result, 'issue_unchanged');
  assert.equal((await observed()).requests.filter(({ operation }) => operation === 'EditIssue').length, 0);
  const settled = await person.call('github_issue_read', { matter });
  assert.equal(settled.sync, 'agreed');
  assert.equal(settled.pending, null);

  await mode('lost_edit');
  const lost = await person.call('github_issue_update', { matter, state: 'open', confirm: true, request_id: 'conflict-three' });
  assert.equal(lost.result, 'issue_unknown');
  await mode('normal');
  const echoed = await person.call('github_issue_update', { matter, state: 'open', confirm: true, request_id: 'conflict-four' });
  assert.equal(echoed.result, 'issue_unchanged');
  assert.equal((await observed()).requests.filter(({ operation }) => operation === 'EditIssue').length, 1);
});

test('an ordinary read that lands after a choice was reserved keeps the reservation and reports it', async (t) => {
  const { install, person, store, matters, mode } = await fixture(t);
  const matter = matters.deposit!;
  assert.equal((await person.call('github_issue_create', { ...confirmation, matter, request_id: 'reserve-create' })).result, 'issue_created');
  assert.equal((await person.call('github_issue_read', { matter })).state, 'open');

  // Park the next provider read, then reserve an owner choice while it is out.
  await mode('hold_read');
  const arrived = install.fetch(path + '?wait', { signal: AbortSignal.timeout(12_000) });
  const olderRead = person.call('github_issue_read', { matter });
  await arrived;
  // The owner's reserved choice, still unresolved: its edit answer was lost.
  await mode('lost_edit');
  const reserved = await person.call('github_issue_update', { matter, state: 'closed', reason: 'completed', confirm: true, request_id: 'reserve-one' });
  assert.equal(reserved.result, 'issue_unknown');
  assert.equal(reserved.recoverable, true);
  const saved = async () => (await store.rows<{ pending_state: string | null; pending_reason: string | null; sync_state: string | null }>(
    'SELECT pending_state, pending_reason, sync_state FROM effects_github_issues WHERE matter = ?', matter))[0];
  assert.deepEqual(await saved(), { pending_state: 'closed', pending_reason: 'completed', sync_state: 'unknown' });
  // GitHub does not have the choice: the edit's answer was lost, not its state.
  assert.equal((await install.fetch(path, { method: 'POST', body: 'remote open 1' })).status, 204);

  // The older read finishes after the reservation: it keeps it, saves
  // nothing, and says the saved state needs a refresh.
  await mode('normal');
  assert.equal((await install.fetch(path + '?release', { method: 'POST' })).status, 204);
  const after = await olderRead;
  assert.equal(after.result, 'issue_stale');
  assert.equal(after.state, 'open');
  assert.deepEqual(after.pending, { state: 'closed', close_reason: 'completed' });
  assert.equal(after.sync, 'unknown');
  assert.deepEqual(await saved(), { pending_state: 'closed', pending_reason: 'completed', sync_state: 'unknown' });

  // The reserved choice is still recoverable: its retry reaches GitHub once.
  await mode('normal');
  const recovered = await person.call('github_issue_update', { matter, state: 'closed', reason: 'completed', confirm: true, request_id: 'reserve-two' });
  assert.equal(recovered.result, 'issue_updated');
  assert.equal((await saved()).pending_state, null);
});

test('an ordinary read does not reapply its older observation over a newer confirmed choice', async (t) => {
  const { install, person, store, matters, mode } = await fixture(t);
  const matter = matters.deposit!;
  assert.equal((await person.call('github_issue_create', { ...confirmation, matter, request_id: 'apply-create' })).result, 'issue_created');
  assert.equal((await person.call('github_issue_read', { matter })).state, 'open');

  // The provider answers open, and that answer waits while the owner's close
  // is confirmed and saved.
  await mode('hold_read');
  const arrived = install.fetch(path + '?wait', { signal: AbortSignal.timeout(12_000) });
  const olderRead = person.call('github_issue_read', { matter });
  await arrived;
  assert.equal((await person.call('github_issue_update', { matter, state: 'closed', reason: 'completed', confirm: true, request_id: 'apply-one' })).result, 'issue_updated');

  await mode('normal');
  assert.equal((await install.fetch(path + '?release', { method: 'POST' })).status, 204);
  const after = await olderRead;
  assert.equal(after.result, 'issue_stale');
  assert.equal(after.state, 'closed');
  assert.equal(after.pending, null);
  assert.equal(after.sync, 'agreed');
  const [row] = await store.rows<{ agreed_state: string; seen_state: string; pending_state: string | null; sync_state: string }>(
    'SELECT agreed_state, seen_state, pending_state, sync_state FROM effects_github_issues WHERE matter = ?', matter);
  assert.deepEqual(row, { agreed_state: 'closed', seen_state: 'closed', pending_state: null, sync_state: 'agreed' });
});

test('editing verified issue details preserves disjoint changes, refuses conflicts and recovers a lost edit', async (t) => {
  const { person, matters, observed, mode, reloaded } = await fixture(t);
  const matter = matters.deposit!;
  assert.equal((await person.call('github_issue_create', { ...confirmation, title: 'Gate repair', body: 'Bring the latch.',
    matter, request_id: 'details-create' })).result, 'issue_created');
  const verify = await person.call('github_issue_read', { matter });
  const issueId = String(verify.issue_id);
  assert.deepEqual(verify.details, { title: 'Gate repair', description: 'Bring the latch.' });
  const edits = async () => (await observed()).requests.filter(({ operation }) => operation === 'EditIssue');
  const base = { matter, issue_id: issueId, confirm: true };
  assert.equal((await person.call('github_issue_edit_details', { ...base, issue_id: 'I_other', title: 'Missing issue',
    original_title: 'Gate repair' })).result, 'issue_unverified');
  assert.equal((await person.call('github_issue_edit_details', { ...base, description: 'No baseline.' })).result, 'invalid_input');

  await mode('remote description 1 Bring the hinge instead.');
  const rename = await person.call('github_issue_edit_details', { ...base, original_title: 'Gate repair', title: 'Gate follow-up', request_id: 'details-rename' });
  assert.equal(rename.result, 'issue_updated');
  assert.deepEqual(rename.details, { title: 'Gate follow-up', description: 'Bring the hinge instead.' });
  assert.deepEqual((await edits()).map(({ variables }) => variables), [{ input: { id: issueId, title: 'Gate follow-up' } }]);

  await mode('remote title 1 Gate collected');
  const conflict = await person.call('github_issue_edit_details', { ...base, original_title: 'Gate follow-up', title: 'Gate ready',
    original_description: 'Bring the hinge instead.', description: '', request_id: 'details-conflict' });
  assert.equal(conflict.result, 'issue_conflict');
  assert.deepEqual(conflict.local, { title: 'Gate ready', description: '' });
  assert.deepEqual(conflict.remote, { title: 'Gate collected', description: 'Bring the hinge instead.' });
  assert.equal((await edits()).length, 1);

  await mode('lost_edit');
  const approvedEdit = { ...base, original_title: 'Gate collected', title: 'Gate ready',
    original_description: 'Bring the hinge instead.', description: '', request_id: 'details-resolve' };
  assert.equal((await person.call('github_issue_edit_details', approvedEdit)).result, 'issue_details_unknown');
  await mode('normal');
  const again = await reloaded();
  const recovered = await again.call('github_issue_edit_details', approvedEdit);
  assert.equal(recovered.result, 'issue_details_unchanged');
  assert.deepEqual(recovered.details, { title: 'Gate ready', description: '' });
  assert.deepEqual(await again.call('github_issue_edit_details', approvedEdit), recovered);
  assert.deepEqual((await again.call('github_issue_read', { matter })).details, recovered.details);
  assert.deepEqual((await edits()).map(({ variables }) => variables), [
    { input: { id: issueId, title: 'Gate follow-up' } }, { input: { id: issueId, title: 'Gate ready', body: '' } },
  ]);
});

test('one verified assignee or label change keeps unrelated members and settles a lost reply', async (t) => {
  const { person, matters, observed, mode, reloaded } = await fixture(t);
  const matter = matters.deposit!;
  assert.equal((await person.call('github_issue_create', { ...confirmation, matter, request_id: 'members-create' })).result, 'issue_created');
  const base = { matter, issue_id: 'I_synthetic_1' };
  const add = { ...base, collection: 'assignees', action: 'add' };
  const labels = { ...base, collection: 'labels', action: 'add' };
  const counts = async () => (await observed()).requests.filter(({ operation }) => operation === 'ChangeIssueMember');
  await mode('remote assignee 1 U_lee');
  await mode('remote label 1 L_prio');
  const choices = await person.call('github_issue_member_choices', { ...add, query: 'an' });
  assert.equal(choices.result, 'issue_member_choices');
  assert.deepEqual(choices.members, [{ node: 'U_anja', name: 'anja-sample' }]);
  await mode('public_choices');
  assert.equal((await person.call('github_issue_member_choices', { ...add, query: 'an' })).result, 'issue_member_unavailable');
  await mode('normal');
  assert.equal((await person.call('github_issue_change_member', { ...add, node: 'U_anja', name: 'lee-sample', confirm: true })).result,
    'issue_member_unavailable');
  assert.equal((await person.call('github_issue_change_member', { ...labels, node: 'L_gate', name: 'gate repair', confirm: false })).result,
    'invalid_input');
  assert.equal((await person.call('github_issue_change_member', { ...labels, issue_id: 'I_other', node: 'L_gate', name: 'gate repair', confirm: true })).result,
    'issue_unverified');
  assert.equal((await counts()).length, 0);

  await mode('paged');
  const assign = { ...add, node: 'U_anja', name: 'anja-sample', confirm: true, request_id: 'members-assign' };
  const assigned = await person.call('github_issue_change_member', assign);
  assert.equal(assigned.result, 'issue_updated');
  assert.deepEqual(await person.call('github_issue_change_member', assign), assigned);
  assert.equal((await counts()).length, 1);
  const remove = { ...add, action: 'remove' };
  const removeChoices = await person.call('github_issue_member_choices', remove);
  assert.deepEqual(removeChoices.members, [{ node: 'U_lee', name: 'lee-sample' }, { node: 'U_anja', name: 'anja-sample' }]);
  assert.equal((await person.call('github_issue_change_member', { ...remove, node: 'U_anja', name: 'anja-sample', confirm: true,
    request_id: 'members-unassign' })).result, 'issue_updated');

  await mode('partial_labels');
  assert.equal((await person.call('github_issue_change_member', { ...labels, action: 'remove', node: 'L_prio', name: 'priority', confirm: true })).result,
    'issue_member_unavailable');
  assert.equal((await counts()).length, 2);
  const label = { ...labels, node: 'L_gate', name: 'gate repair', confirm: true, request_id: 'members-label' };
  await mode('lost_member');
  assert.equal((await person.call('github_issue_change_member', label)).result, 'issue_member_unknown');
  await mode('normal');
  const again = await reloaded();
  assert.equal((await again.call('github_issue_change_member', label)).result, 'issue_member_unchanged');
  assert.equal((await counts()).length, 3);
  await mode('remote label 1 L_held');
  assert.equal((await again.call('github_issue_change_member', { ...labels, action: 'remove', node: 'L_gate', name: 'gate repair', confirm: true })).result,
    'issue_updated');
  const read = await again.call('github_issue_read', { matter });
  assert.deepEqual(read.assignees, { complete: true, values: [{ login: 'lee-sample', node: 'U_lee' }] });
  assert.deepEqual(read.labels, { complete: true, values: [{ name: 'priority', node: 'L_prio' }, { name: 'waiting for pickup', node: 'L_held' }] });
  assert.deepEqual((await counts()).map(({ variables }) => variables), [
    { input: { assignableId: base.issue_id, assigneeIds: ['U_anja'] } },
    { input: { assignableId: base.issue_id, assigneeIds: ['U_anja'] } },
    { input: { labelableId: base.issue_id, labelIds: ['L_gate'] } },
    { input: { labelableId: base.issue_id, labelIds: ['L_gate'] } },
  ]);
});

test('a lost comment reply is reconciled by a later session read without a second comment', async (t) => {
  // Both calls reach the same live Host and its store; only the screen session
  // is new. A real process restart is not reproduced here, because the
  // synthetic endpoint keeps the issue in the Worker's memory.
  const { person, matters, observed, mode, reloaded } = await fixture(t);
  const matter = matters.deposit!;
  await person.call('github_issue_create', { ...confirmation, matter, request_id: 'lost-create' });
  await mode('lost_comment');
  const lost = await person.call('github_issue_comment', { matter, body: 'Second note: bring a latch.', confirm: true, request_id: 'lost-comment-one' });
  assert.equal(lost.result, 'comment_unknown');
  await mode('normal');

  const again = await reloaded();
  const recovered = await again.call('github_issue_comment', { matter, body: 'Second note: bring a latch.', confirm: true, request_id: 'lost-comment-two' });
  assert.equal(recovered.result, 'comment_added');
  assert.equal(recovered.reconciled, true);
  assert.equal((await observed()).requests.filter(({ operation }) => operation === 'AddComment').length, 1);
  const read = await again.call('github_issue_read', { matter });
  assert.equal((read.comments as { body: string }[]).filter((one: { body: string }) => one.body === 'Second note: bring a latch.').length, 1);
});

test('one held comment claim keeps a second claimant from sending', async (t) => {
  const { install, person, matters, observed, mode } = await fixture(t);
  const matter = matters.deposit!;
  await person.call('github_issue_create', { ...confirmation, matter, request_id: 'claim-create' });
  await mode('hold_comment');
  const first = person.call('github_issue_comment', { matter, body: 'Held note.', confirm: true, request_id: 'claim-one' });
  assert.equal((await install.fetch(path + '?wait', { signal: AbortSignal.timeout(12_000) })).status, 200);
  const second = await person.call('github_issue_comment', { matter, body: 'Held note.', confirm: true, request_id: 'claim-two' });
  assert.equal(second.result, 'issue_in_progress');
  await install.fetch(path + '?release', { method: 'POST' });
  assert.equal((await first).result, 'comment_added');
  assert.equal((await observed()).requests.filter(({ operation }) => operation === 'AddComment').length, 1);
});

test('only the marked comment settles a lost reply when an identical external comment is already visible', async (t) => {
  const { person, store, matters, observed, mode } = await fixture(t);
  const matter = matters.deposit!;
  await person.call('github_issue_create', { ...confirmation, matter, request_id: 'behind-create' });
  await mode('lost_comment');
  const lost = await person.call('github_issue_comment', { matter, body: 'May already be there.', confirm: true, request_id: 'behind-one' });
  assert.equal(lost.result, 'comment_unknown');
  const check = { matter, body: 'May already be there.', confirm: true, recover_only: true };
  const read = await person.call('github_issue_read', { matter });
  assert.equal(read.can_sync, true);
  assert.equal(read.pending_comment, check.body);
  assert.equal((await person.call('github_issue_comment', { ...check, body: 'Different words' })).recoverable, false);
  await mode(`remote comment 1 ${check.body}`);
  // The list is complete in shape but does not show the comment yet.
  await mode('hide_comments');
  const again = await person.call('github_issue_comment', { matter, body: 'May already be there.', confirm: true, request_id: 'behind-two' });
  assert.equal(again.result, 'comment_unknown');
  assert.equal((await observed()).requests.filter(({ operation }) => operation === 'AddComment').length, 1);
  const [attempt] = await store.rows<{ state: string }>('SELECT state FROM effects_github_comment_attempts');
  assert.equal(attempt!.state, 'uncertain');
  const lagging = await person.call('github_issue_read', { matter });
  assert.ok((lagging.comments as { id: string; body: string; direction: string }[])
    .some((entry) => entry.id.startsWith('IC_remote_') && entry.body === check.body && entry.direction === 'in'));
  await mode('paged');
  const recovered = await person.call('github_issue_comment', { ...check, request_id: 'behind-three' });
  assert.equal(recovered.result, 'comment_added');
  assert.equal(recovered.reconciled, true);
  assert.equal(recovered.comment_id, 'IC_synthetic_1');
  const final = await person.call('github_issue_read', { matter });
  assert.equal(final.pending_comment, null);
  const shared = final.comments as { id: string; body: string; direction: string }[];
  assert.equal(shared.length, 2);
  assert.ok(shared.every((entry) => entry.body === check.body));
  assert.deepEqual(shared.find(({ id }) => id === recovered.comment_id), { id: recovered.comment_id, body: check.body, direction: 'out' });
  assert.equal(shared.find(({ id }) => id.startsWith('IC_remote_'))?.direction, 'in');
  const alreadySettled = await person.call('github_issue_comment', { ...check, request_id: 'behind-four' });
  assert.equal(alreadySettled.result, 'comment_unknown');
  assert.equal(alreadySettled.recoverable, false);
  assert.equal((await observed()).requests.filter(({ operation }) => operation === 'AddComment').length, 1);
});

test('duplicated recovery IDs and older unmarked attempts stay pending without another post', async (t) => {
  const legacy = 'The earlier unmarked comment.';
  const { person, store, matters, observed, mode } = await fixture(t, undefined, async (before, matter) => {
    assert.equal((await before.rows<{ name: string }>('PRAGMA table_info(effects_github_comment_attempts)')).some(({ name }) => name === 'recovery_marker'), false);
    assert.equal(await before.land([{
      sql: `INSERT INTO effects_github_comment_attempts (matter, body, request_id, state, at, known)
        VALUES (?, ?, 'earlier-unmarked', 'uncertain', ?, '[]')`, values: [matter, legacy, '2026-12-01T12:00:00.000Z'],
    }]), 'landed');
  });
  const matter = matters.deposit!;
  const body = 'Bring a spare latch.';
  assert.equal((await person.call('github_issue_create', { ...confirmation, matter, request_id: 'duplicate-marker-create' })).result, 'issue_created');
  await mode('lost_comment');
  assert.equal((await person.call('github_issue_comment', { matter, body, confirm: true })).result, 'comment_unknown');
  const posts = async () => (await observed()).requests.filter(({ operation }) => operation === 'AddComment');
  const [post] = await posts();
  const raw = (post!.variables as { input: { body: string } }).input.body;
  await mode(`remote comment 1 ${raw}`);
  await mode('normal');
  const check = { matter, body, confirm: true, recover_only: true };
  assert.equal((await person.call('github_issue_comment', check)).result, 'comment_ambiguous');
  assert.equal((await person.call('github_issue_read', { matter })).pending_comment, body);

  const olderMatter = matters.lumber!;
  assert.equal((await person.call('github_issue_create', { ...confirmation, matter: olderMatter, request_id: 'older-marker-create' })).result, 'issue_created');
  await mode(`remote comment 2 ${legacy}`);
  const [kept] = await store.rows<{ body: string; request_id: string; recovery_marker: string | null }>(
    'SELECT body, request_id, recovery_marker FROM effects_github_comment_attempts WHERE matter = ?', olderMatter);
  assert.equal(kept?.recovery_marker, null);
  assert.equal(kept?.body, legacy);
  assert.equal(kept?.request_id, 'earlier-unmarked');
  const older = await person.call('github_issue_comment', { ...check, matter: olderMatter, body: legacy });
  assert.equal(older.result, 'comment_unknown');
  assert.equal(older.legacy_pending, true);
  assert.equal((await person.call('github_issue_read', { matter: olderMatter })).pending_comment, legacy);
  assert.equal((await posts()).length, 1);
});
