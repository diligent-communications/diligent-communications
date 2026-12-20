import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { Caller } from '../../../contracts/who.ts';
import { briefMatterEnds, briefTables, briefWork, newMatterWrites } from '../../brief/src/brief.ts';
import { briefOperations } from '../../brief/src/operations.ts';
import { githubIssues } from '../../connections/src/github.ts';
import fake, { fictionalGitHubBindings } from '../../host/test/helpers/github-entry.ts';
import { newFolder } from '../../host/test/helpers/local-install.ts';
import { linksTables } from '../../links/src/links.ts';
import { openDoor, operationsTables } from '../../operations/src/door.ts';
import { storeTables } from '../../store/src/activity.ts';
import { openStore } from '../../store/src/store.ts';
import { effectsTables } from '../src/fence.ts';
import { classifyGitHubIssueLinks, githubIssueOperations, githubIssueWork } from '../src/github-issues.ts';

// Use the shipped Store and SQL against an on-disk database with no listener.
function databaseFor(sqlite: DatabaseSync): D1Database {
  function prepare(sql: string, values: (number | string | null)[] = []) {
    return {
      bind: (...bound: typeof values) => prepare(sql, bound),
      all: () => ({ results: sqlite.prepare(sql).all(...values) }),
    };
  }
  return {
    prepare,
    batch(statements: ReturnType<typeof prepare>[]) {
      sqlite.exec('BEGIN');
      try {
        const results = statements.map((statement) => statement.all());
        sqlite.exec('COMMIT');
        return results;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
  } as unknown as D1Database;
}

test('Unlinked follows explicit owner links, Brief Done and a fresh process', async (t) => {
  const endpoint = 'http://fixture.invalid/__test/github';
  // Call the existing fictional endpoint in-process. No fetch or credentials leave the test.
  const serve = (request: Request) => Promise.resolve(fake.fetch(request as Parameters<typeof fake.fetch>[0], {} as Env, {} as ExecutionContext));
  const github = githubIssues(fictionalGitHubBindings, (request) => serve(new Request(`${endpoint}/provider`, request)));
  assert.ok(github);
  const file = join(newFolder('unlinked-issues'), 'customer.sqlite');
  let sqlite: DatabaseSync | undefined;
  function stop() {
    sqlite?.close();
    sqlite = undefined;
  }
  t.after(stop);
  const now = new Date();
  const owner: Caller = { kind: 'you', session: 'synthetic-owner' };
  const agent: Caller = { kind: 'agent', id: 'syntheticagent', name: 'Fixture agent', level: 'act', on: true };
  async function start() {
    sqlite = new DatabaseSync(file);
    const store = await openStore(databaseFor(sqlite), [storeTables, operationsTables, briefTables, linksTables, effectsTables]);
    const door = openDoor({ store, now: () => now, operations: [...briefOperations, ...githubIssueOperations],
      work: { ...briefWork(store), ...githubIssueWork(store, briefMatterEnds(store), github) } });
    return { store, door };
  }

  let { store, door } = await start();
  const ids = ['gatetexts', 'gatevoicemail'];
  const privateNote = 'Private gate fixture note PINE-617';
  assert.equal(await store.land(ids.flatMap((id) => newMatterWrites({ id, title: 'Fictional gate repair', version: 1,
    kind: 'reply', lane: 'work', next_action: '', owed_by: '', summary: '', latest_update: '', timing: '', state: 'open',
    snoozed_until: null, main_action: 'reply', notes: privateNote, due: null, set_by_you: [] }, 'you', now))), 'landed');
  for (const number of [41, 42, 43]) {
    assert.equal((await serve(new Request(endpoint, { method: 'POST', body: `remote issue ${number} Fictional gate repair` }))).status, 204);
  }
  assert.equal((await serve(new Request(endpoint, { method: 'POST', body: 'remote closed 42' }))).status, 204);
  const pinned = await github.repository();
  assert.ok(pinned);
  const repository = pinned;
  async function verify(number: number) {
    const { answer } = await door.run(owner, 'github_issue_lookup', { matter: ids[0], number, repository_id: repository.id });
    assert.equal(answer.result, 'issue_found');
    assert.equal(answer.number, number);
    assert.equal(answer.repository_id, repository.id);
    assert.ok(typeof answer.issue_id === 'string');
    return { id: answer.issue_id, number, repository, title: answer.title };
  }
  const [first, second, third] = await Promise.all([verify(41), verify(42), verify(43)]);
  const inventory = { kind: 'complete', repository, issues: [first, first, second, third] } as const;
  const classify = () => classifyGitHubIssueLinks(store, inventory);
  const results = (firstLink: string, secondLink: string, thirdLink: string) => ({ kind: 'classified', issues: [
    { id: first.id, number: first.number, link: firstLink },
    { id: second.id, number: second.number, link: secondLink },
    { id: third.id, number: third.number, link: thirdLink },
  ] });
  assert.deepEqual(await classify(), results('unlinked', 'unlinked', 'unlinked'));

  const inventoryInput = { repository_id: repository.id };
  const readInventory = () => door.run(owner, 'github_issue_inventory', inventoryInput);
  assert.equal((await door.run(agent, 'github_issue_inventory', inventoryInput)).answer.result, 'not_allowed');
  assert.equal((await door.run(owner, 'github_issue_inventory', { repository_id: 995 })).answer.result, 'issue_destination_changed');
  const firstList = (await readInventory()).answer;
  assert.equal(firstList.result, 'issue_inventory');
  assert.equal(firstList.repository_id, repository.id);
  assert.deepEqual(firstList.issues, [
    { id: first.id, number: 41, title: 'Fictional gate repair', state: 'open', link: 'unlinked' },
    { id: second.id, number: 42, title: 'Fictional gate repair', state: 'closed', link: 'unlinked' },
    { id: third.id, number: 43, title: 'Fictional gate repair', state: 'open', link: 'unlinked' },
  ]);
  assert.equal((await serve(new Request(endpoint, { method: 'POST', body: 'inventory_incomplete' }))).status, 204);
  const incomplete = (await readInventory()).answer;
  assert.equal(incomplete.result, 'issue_inventory_incomplete');
  assert.equal(incomplete.issues, undefined);

  const lookup = { matter: ids[0], number: first.number, repository_id: repository.id };
  assert.equal((await door.run(agent, 'github_issue_lookup', lookup)).answer.result, 'not_allowed');
  assert.equal((await door.run(owner, 'github_issue_lookup', lookup)).answer.issue_id, first.id);
  const attach = { ...lookup, issue_id: first.id, confirm: true, request_id: 'attach-first' };
  assert.equal((await door.run(agent, 'github_issue_attach', attach)).answer.result, 'not_allowed');
  assert.equal((await door.run(owner, 'github_issue_attach', { ...attach, issue_id: second.id })).answer.result, 'issue_unverified');
  assert.deepEqual(await classify(), results('unlinked', 'unlinked', 'unlinked'));
  assert.equal((await door.run(owner, 'github_issue_attach', attach)).answer.result, 'issue_attached');
  assert.deepEqual(await classify(), results('linked', 'unlinked', 'unlinked'));
  assert.equal((await door.run(owner, 'github_issue_attach', { ...attach, matter: ids[1], request_id: 'attach-second' })).answer.result, 'issue_attached');
  assert.equal((await door.run(owner, 'matter_set_state', { matter: ids[0], to: 'done', request_id: 'handle-texts' })).answer.result, 'changed');
  assert.deepEqual(await classify(), results('linked', 'unlinked', 'unlinked'));
  stop();

  const readFresh = `
    import { DatabaseSync } from 'node:sqlite';
    const [file, effects, inventory] = process.argv.slice(1);
    const { classifyGitHubIssueLinks } = await import(effects);
    const sqlite = new DatabaseSync(file, { readOnly: true });
    try {
      const store = { rows: async (sql, ...values) => sqlite.prepare(sql).all(...values) };
      console.log(JSON.stringify(await classifyGitHubIssueLinks(store, JSON.parse(inventory))));
    } finally { sqlite.close(); }
  `;
  const effects = new URL('../src/github-issues.ts', import.meta.url).href;
  const output = execFileSync(process.execPath, ['--input-type=module', '--eval', readFresh, file, effects, JSON.stringify(inventory)],
    { encoding: 'utf8', timeout: 10_000 });
  assert.deepEqual(JSON.parse(output), results('linked', 'unlinked', 'unlinked'));

  ({ store, door } = await start());
  assert.deepEqual(await classify(), results('linked', 'unlinked', 'unlinked'));
  assert.equal((await serve(new Request(endpoint, { method: 'POST', body: 'normal' }))).status, 204);
  const reopenedList = (await readInventory()).answer;
  assert.equal(reopenedList.result, 'issue_inventory');
  assert.deepEqual(reopenedList.issues, (firstList.issues as Record<string, unknown>[]).map((issue) =>
    issue.id === first.id ? { ...issue, link: 'linked' } : issue));
  const saved = (await door.run(owner, 'github_issue_status', {})).answer.issues as { matter: string; number: number }[];
  assert.deepEqual(saved.map(({ matter, number }) => [matter, number]).sort(), [[ids[0], first.number], [ids[1], first.number]]);
  const resumed = (await door.run(owner, 'matter_get', { matter: ids[0] })).answer.matter as { state: string; notes: string };
  assert.equal(resumed.state, 'done');
  assert.equal(resumed.notes, privateNote);

  const receipt = `INSERT INTO effects_github_issues (matter, repository, repository_id, repository_node, issue_node, number,
    created_at, attempt, claimed_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'fixture', ?)`;
  const at = now.toISOString();
  assert.equal(await store.land([
    { sql: receipt, values: ['foreignreceipt', repository.repository, 995, 'R_other', third.id, third.number, at, at] },
    { sql: receipt, values: ['legacyreceipt', repository.repository, repository.id, null, null, second.number, at, at] },
  ]), 'landed');
  assert.deepEqual(await classify(), results('linked', 'unknown', 'unlinked'));
  const sameIssueRenumbered = { ...first, number: 44, repository: { ...repository, repository: 'example-org/renamed-tasks' } };
  const reusedNumber = { ...first, id: 'I_replacement' };
  assert.deepEqual(await classifyGitHubIssueLinks(store, { ...inventory, issues: [sameIssueRenumbered, reusedNumber] }), {
    kind: 'classified', issues: [{ id: first.id, number: 44, link: 'linked' }, { id: 'I_replacement', number: first.number, link: 'unknown' }],
  });

  for (const issues of [[first, reusedNumber], [first, sameIssueRenumbered],
    [first, { ...second, repository: { ...repository, id: 995 } }], [first, { ...second, repository: { ...repository, node: 'R_other' } }]]) {
    assert.deepEqual(await classifyGitHubIssueLinks(store, { ...inventory, issues }), { kind: 'unverified' });
  }
  assert.deepEqual(await classifyGitHubIssueLinks(store, { ...inventory, issues: [] }), { kind: 'classified', issues: [] });
  assert.deepEqual(await classifyGitHubIssueLinks(store, { ...inventory, kind: 'incomplete' }), { kind: 'incomplete' });
  assert.equal((await serve(new Request(endpoint, { method: 'POST', body: 'denied' }))).status, 204);
  assert.equal(await github.repository(), null);
  assert.deepEqual(await classifyGitHubIssueLinks(store, { kind: 'unavailable' }), { kind: 'unavailable' });

  assert.equal(await store.land([{ sql: receipt, values: ['openclaim', repository.repository, repository.id, repository.node, null, null, null, at] }]), 'landed');
  assert.deepEqual(await classify(), results('linked', 'unknown', 'unknown'));
  stop();
  assert.deepEqual(await classify(), { kind: 'unavailable' });

  const observed = await (await serve(new Request(endpoint))).json() as { requests: { operation: string }[] };
  assert.ok(observed.requests.every(({ operation }) => ['Destination', 'Receipt', 'Inventory'].includes(operation)));
  assert.doesNotMatch(JSON.stringify(observed), /PINE-617|gatetexts|gatevoicemail|Fictional gate repair/);
});
