import assert from 'node:assert/strict';
import { test } from 'node:test';
import { madeUpBrief } from '../../brief/test/helpers/made-up.ts';
import { PART_TABLES } from '../../host/src/parts.ts';
import { madeUp, startInstall } from '../../host/test/helpers/local-install.ts';
import { screen } from '../../host/test/helpers/ways.ts';
import { openStore } from '../../store/src/store.ts';
import type { Matter } from '../../../contracts/matter.ts';

const entry = 'modules/host/test/helpers/github-entry.ts';
const path = '/__test/github';
const repository = 'example-org/private-tasks';
const endpoint = `https://api.github.com/repos/${repository}`;

test('the owner confirms one private GitHub issue and its receipt survives a new screen session', async (t) => {
  const install = await startInstall({ testEntry: entry });
  t.after(() => install.close());
  const database = await install.database();
  const previous = PART_TABLES.map((part) => part.part === 'effects' ? { ...part, steps: part.steps.slice(0, -1) } : part);
  const store = await openStore(database as unknown as D1Database, previous);
  const brief = madeUpBrief('you', new Date());
  assert.equal(await store.land(brief.writes), 'landed');

  const person = screen(install);
  const password = madeUp('owner');
  assert.equal((await person.call('password_set', { code: install.setupCode, password })).result, 'set');
  const agent = await person.call('agent_create', { name: 'synthetic agent', level: 'prepare' });
  assert.equal(agent.result, 'created');
  const agentScreen = screen(install, String(agent.token));
  const anonymous = screen(install);
  const matter = brief.matters.lumber!;
  const before = await person.call('matter_get', { matter });
  assert.equal((before.matter as Matter).title, 'Pellworth Lumber invoice 2093');
  assert.deepEqual((await person.call('github_issue_status')).issues, []);
  assert.deepEqual((await person.call('github_issue_status')).destination, { repository, id: 994 });
  const input = { matter, repository, repository_id: 994, title: '  Approved issue title  ',
    body: 'Approved body only\n\n    Keep indentation.\n', confirm: true, request_id: 'issue-confirm-01' };
  const observed = async () => (await install.fetch(path)).json() as Promise<{ created: number; requests: { method: string; url: string; body?: unknown }[] }>;
  const mode = async (name: string) => assert.equal((await install.fetch(path, { method: 'POST', body: name })).status, 204);

  assert.equal((await anonymous.call('github_issue_create', input)).result, 'not_signed_in');
  assert.equal((await anonymous.call('github_issue_status')).result, 'not_signed_in');
  assert.equal((await agentScreen.call('github_issue_create', input)).result, 'not_allowed');
  assert.equal((await agentScreen.call('github_issue_status')).result, 'not_allowed');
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
  assert.deepEqual((await observed()).requests, Array.from({ length: 7 }, () => ({ method: 'GET', url: endpoint })));
  await mode('refused');
  const refused = await person.call('github_issue_create', input);
  assert.equal(refused.result, 'issue_refused');
  assert.doesNotMatch(JSON.stringify(refused), /synthetic-provider-secret/);
  assert.deepEqual((await person.call('github_issue_status', { matter })).issues, []);

  await mode('hold');
  const first = person.call('github_issue_create', input);
  try {
    const held = await install.fetch(path + '?wait', { signal: AbortSignal.timeout(10_000) });
    assert.equal(held.ok, true);
    assert.equal((await held.json() as { created: number }).created, 1);
    const overlap = await Promise.all([
      person.call('github_issue_create', input),
      person.call('github_issue_create', { ...input, request_id: 'issue-confirm-02' }),
    ]);
    assert.deepEqual(overlap.map((answer) => answer.result), ['issue_unknown', 'issue_unknown']);
  } finally {
    await install.fetch(path + '?release', { method: 'POST' });
  }
  const receipt = await first;
  assert.equal(receipt.result, 'issue_created');
  assert.deepEqual(await person.call('github_issue_create', input), receipt);
  assert.deepEqual(await person.call('github_issue_create', { ...input, request_id: 'issue-confirm-02' }), receipt);
  const posts = (await observed()).requests.filter((request) => request.method === 'POST');
  assert.deepEqual(posts, Array.from({ length: 2 }, () => ({ method: 'POST', url: `${endpoint}/issues`, body: { title: input.title, body: input.body } })));
  assert.equal((await observed()).created, 1);

  const reloaded = screen(install);
  assert.equal((await reloaded.call('sign_in', { password })).result, 'signed_in');
  assert.deepEqual((await reloaded.call('github_issue_status')).issues, [{ matter, repository, number: 1 }]);
  assert.deepEqual(await reloaded.call('matter_get', { matter }), before);
  assert.equal((await reloaded.call('brief_list')).result, 'brief');

  for (const [label, failure] of [['water', 'lost'], ['deposit', 'wrong_receipt']]) {
    const ambiguous = { ...input, matter: brief.matters[label!]!, request_id: `confirm-${failure}` };
    await mode(failure!);
    const answer = await person.call('github_issue_create', ambiguous);
    assert.equal(answer.result, 'issue_unknown');
    assert.doesNotMatch(JSON.stringify(answer), /synthetic-provider-secret/);
    assert.deepEqual((await reloaded.call('github_issue_status', { matter: ambiguous.matter })).issues, [
      { matter: ambiguous.matter, repository, number: null },
    ]);
    const at = await observed();
    await mode('normal');
    assert.deepEqual(await reloaded.call('github_issue_create', { ...ambiguous, request_id: `repeat-${failure}` }), answer);
    assert.deepEqual(await observed(), at);
  }
  assert.doesNotMatch(install.logs(), /Approved issue title|Approved body only|synthetic-provider-secret/);
  const kept = await store.rows('SELECT * FROM effects_github_issues');
  assert.equal(kept.length, 3);
  assert.doesNotMatch(JSON.stringify(kept), /Approved issue title|Approved body only|synthetic-provider-secret/);
});

test('the normal entry stays disabled when GitHub settings are absent', async (t) => {
  const install = await startInstall();
  t.after(() => install.close());
  const person = screen(install);
  assert.equal((await person.call('password_set', { code: install.setupCode, password: madeUp('owner') })).result, 'set');
  assert.equal((await person.call('github_issue_status')).destination, null);
  assert.equal((await person.call('github_issue_create', {
    matter: 'fake1', repository, repository_id: 994, title: 'Synthetic title', body: '', confirm: true,
  })).result, 'issue_unconfigured');
});
