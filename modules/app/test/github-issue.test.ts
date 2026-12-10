import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { madeUpBrief } from '../../brief/test/helpers/made-up.ts';
import { githubIssues } from '../../connections/src/github.ts';
import { PART_TABLES } from '../../host/src/parts.ts';
import { madeUp, startInstall } from '../../host/test/helpers/local-install.ts';
import { screen } from '../../host/test/helpers/ways.ts';
import { openStore } from '../../store/src/store.ts';
import type { Matter } from '../../../contracts/matter.ts';

const entry = 'modules/host/test/helpers/github-entry.ts';
const path = '/__test/github';
const repository = 'example-org/private-tasks';
const repoNode = 'R_synthetic';
const bindings = { GITHUB_ISSUE_REPOSITORY: repository, GITHUB_ISSUE_REPOSITORY_ID: '994', GITHUB_ISSUE_TOKEN: 'synthetic-provider-secret' };
const approved = { title: '  Approved issue title  ', body: 'Approved body only\n\n    Keep indentation.\n' };
const confirmation = { repository, repository_id: 994, ...approved, confirm: true };

async function fixture(t: TestContext, vars: Readonly<Record<string, string>> = { GITHUB_ISSUE_CREATION_ENABLED: 'true' }) {
  const install = await startInstall({ testEntry: entry, vars: { ...bindings, ...vars } });
  t.after(() => install.close());
  const database = await install.database();
  // Start with the reviewed schema, then let the normal request path upgrade it.
  const previous = PART_TABLES.map((part) => part.part === 'effects' ? { ...part, steps: part.steps.slice(0, -1) } : part);
  const store = await openStore(database as unknown as D1Database, previous);
  const brief = madeUpBrief('you', new Date());
  assert.equal(await store.land(brief.writes), 'landed');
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
