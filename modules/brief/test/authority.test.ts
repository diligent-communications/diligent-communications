// The owner's Brief authority for one named Act agent: it may dismiss,
// restore or reopen a matter and edit it, and nothing more. The authority is
// per agent, guarded by its revision, and checked again when a change lands and
// when a kept answer is given.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import type { HistoryLine, Matter } from '../../../contracts/matter.ts';
import type { Answer, Write } from '../../../contracts/operation.ts';
import type { Caller } from '../../../contracts/who.ts';
import { openAccess } from '../../access/src/access.ts';
import type { Access } from '../../access/src/access.ts';
import { PART_TABLES, partsKeptChecks, partsWork } from '../../host/src/parts.ts';
import { madeUp, startInstall } from '../../host/test/helpers/local-install.ts';
import type { Install } from '../../host/test/helpers/local-install.ts';
import { screen } from '../../host/test/helpers/ways.ts';
import { openDoor } from '../../operations/src/door.ts';
import type { Door } from '../../operations/src/door.ts';
import { noReaderYet } from '../../sources/src/sources.ts';
import { openStore } from '../../store/src/store.ts';
import type { Store } from '../../store/src/store.ts';
import { loadMadeUpBrief } from './helpers/made-up.ts';
import type { MadeUpBrief } from './helpers/made-up.ts';

const installs: Install[] = [];

after(async () => {
  await Promise.all(installs.map((install) => install.close()));
});

const you: Caller = { kind: 'you', session: 'ab12' };

type Named = {
  id: string;
  token: string;
  call: (door: Door, name: string, input: Record<string, unknown>) => Promise<{ answer: Answer }>;
};

type Setup = {
  brief: MadeUpBrief;
  door: Door;
  held: Door;
  hold(): { reached: Promise<void>; release(): void };
  store: Store;
  install: Install;
  access: Access;
  owner: ReturnType<typeof screen>;
};

async function setUp(): Promise<Setup> {
  const install = await startInstall();
  installs.push(install);
  const database = await install.database();
  const store = await openStore(database as unknown as D1Database, PART_TABLES);
  const access = openAccess({ store, setupCode: install.setupCode });
  const work = partsWork(store, access, noReaderYet);
  const keptChecks = partsKeptChecks(store);
  const brief = await loadMadeUpBrief(database, 'diligent');

  let waiting: { arrive(): void; gate: Promise<void> } | undefined;
  const gated: Store = {
    rows: (sql, ...values) => store.rows(sql, ...values),
    landOne: (write) => store.landOne(write),
    async land(writes: readonly Write[]) {
      const mine = waiting;
      if (mine !== undefined && writes.length > 0) {
        waiting = undefined;
        mine.arrive();
        await mine.gate;
      }
      return store.land(writes);
    },
  };
  return {
    brief,
    store,
    install,
    access,
    owner: screen(install),
    door: openDoor({ store, work, keptChecks }),
    held: openDoor({ store: gated, work, keptChecks }),
    hold() {
      let arrive!: () => void;
      let release!: () => void;
      const reached = new Promise<void>((resolve) => (arrive = resolve));
      const gate = new Promise<void>((resolve) => (release = resolve));
      waiting = { arrive, gate };
      return { reached, release };
    },
  };
}

function id(): string {
  return crypto.randomUUID();
}

async function detail(setup: Setup, matterId: string): Promise<{ matter: Matter; history: HistoryLine[] }> {
  const ran = await setup.door.run(you, 'matter_get', { matter: matterId });
  return ran.answer as never;
}

// The owner signs in and makes named Act agents the ordinary way, then each is
// identified here as a real request would be.
async function actAgents(setup: Setup, names: readonly string[]): Promise<Named[]> {
  const owner = setup.owner;
  assert.equal((await owner.call('password_set', { code: setup.install.setupCode, password: madeUp('password') })).result, 'set');
  const agents: Named[] = [];
  for (const name of names) {
    const created = await owner.call('agent_create', { name, level: 'prepare' });
    assert.equal(created.result, 'created');
    const { id: agent } = created.agent as { id: string };
    const granted = await owner.call('agent_set', { agent, level: 'act' });
    assert.equal(granted.result, 'act_granted');
    const token = String(granted.token);
    const { caller, standing } = await setup.access.identify({ token, session: null });
    assert.equal(caller.kind, 'agent');
    assert.ok(standing);
    agents.push({ id: agent, token, call: (door, name, input) => door.run(caller, name, input, [], standing) });
  }
  return agents;
}

async function allow(setup: Setup, agent: string, allowed: boolean, revision: number, request = id()): Promise<Answer> {
  return (await setup.door.run(you, 'brief_authority_set', { agent, allowed, revision, request_id: request })).answer;
}

test('the owner gives and takes away one agent\'s Brief authority on the revision shown', async () => {
  const setup = await setUp();
  const [actor] = await actAgents(setup, ['Fixture actor']);
  assert.ok(actor);

  const listed = async () => (await setup.door.run(you, 'brief_authority_list', {})).answer as Answer & { authorities: unknown[] };
  assert.deepEqual((await listed()).authorities, []);

  const request = id();
  const first = await allow(setup, actor.id, true, 0, request);
  assert.equal(first.result, 'saved');
  const authority = first.authority as { agent: string; allowed: boolean; revision: number; set_at: string };
  assert.deepEqual([authority.agent, authority.allowed, authority.revision], [actor.id, true, 1]);
  assert.equal(new Date(authority.set_at).toISOString(), authority.set_at);

  // The same request again is the kept answer: no second revision.
  assert.deepEqual(await allow(setup, actor.id, true, 0, request), first);
  assert.deepEqual((await listed()).authorities, [first.authority]);

  // A stale revision changes nothing, and gives the authority as it is now.
  const stale = await allow(setup, actor.id, false, 0);
  assert.equal(stale.result, 'changed_since');
  assert.equal((stale.authority as { revision: number }).revision, 1);
  assert.equal((await listed()).authorities.length, 1);

  // Taking it away is another revision, and asking for what is already so says so.
  const revoked = await allow(setup, actor.id, false, 1);
  assert.equal(revoked.result, 'saved');
  assert.equal((revoked.authority as { revision: number }).revision, 2);
  assert.equal((await allow(setup, actor.id, false, 2)).result, 'already_so');
  assert.equal((await allow(setup, actor.id, true, 2)).result, 'saved');

  // Each change the owner made is recorded under the owner, on the agent.
  const activity = (await setup.door.run(you, 'activity_list', { limit: 50 })).answer as Answer & { entries: { operation: string; who: string; on: string | null; result: string }[] };
  const saved = activity.entries.filter(({ operation, result }) => operation === 'brief_authority_set' && result === 'saved');
  assert.deepEqual(saved.map(({ who, on }) => ({ who, on })), [
    { who: 'you', on: `agent:${actor.id}` },
    { who: 'you', on: `agent:${actor.id}` },
    { who: 'you', on: `agent:${actor.id}` },
  ]);
});

test('a granted Act agent dismisses, restores, reopens and edits a matter, and its history names it', async () => {
  const setup = await setUp();
  const [actor] = await actAgents(setup, ['Fixture actor']);
  assert.ok(actor);
  assert.equal((await allow(setup, actor.id, true, 0)).result, 'saved');
  const target = setup.brief.matters.water!;

  const before = await detail(setup, target);
  const dismissed = (await actor.call(setup.door, 'matter_set_state', { matter: target, to: 'dismissed', version: before.matter.version, request_id: id() })).answer;
  assert.equal(dismissed.result, 'changed');
  assert.equal((dismissed.matter as Matter).state, 'dismissed');
  const afterDismiss = await detail(setup, target);
  assert.equal(afterDismiss.matter.version, before.matter.version + 1);
  assert.deepEqual(afterDismiss.history[0], { at: afterDismiss.history[0]!.at, who: `agent:${actor.id}`, what: 'Dismissed.' });

  // Restored by the ordinary open, which says it reopened a dismissed matter.
  // A stale version is answered as changed, and changes nothing.
  const stale = (await actor.call(setup.door, 'matter_set_state', { matter: target, to: 'open', version: before.matter.version, request_id: id() })).answer;
  assert.equal(stale.result, 'changed_since');
  const reopened = (await actor.call(setup.door, 'matter_set_state', { matter: target, to: 'open', version: afterDismiss.matter.version, request_id: id() })).answer;
  assert.equal(reopened.result, 'changed');
  assert.equal((reopened.matter as Matter).state, 'open');
  const afterReopen = await detail(setup, target);
  assert.deepEqual(afterReopen.history[0], { at: afterReopen.history[0]!.at, who: `agent:${actor.id}`, what: 'Reopened.' });

  const edited = (await actor.call(setup.door, 'matter_edit', { matter: target, version: afterReopen.matter.version, title: 'A title the agent set', notes: '', due: '', lane: 'agent-lane', request_id: id() })).answer;
  assert.equal(edited.result, 'changed');
  const afterEdit = await detail(setup, target);
  assert.equal(afterEdit.matter.title, 'A title the agent set');
  assert.equal(afterEdit.matter.notes, '');
  assert.equal(afterEdit.matter.due, null);
  assert.equal(afterEdit.matter.lane, 'agent-lane');
  for (const field of ['title', 'lane'] as const) {
    assert.ok(afterEdit.matter.set_by_you.includes(field), field);
  }
  assert.ok(afterEdit.history.length >= afterReopen.history.length + 2);
  assert.ok(afterEdit.history.slice(0, afterEdit.history.length - afterReopen.history.length).every((line) => line.who === `agent:${actor.id}`));

  // The ordinary owner paths are as before: no version is needed to set a state.
  assert.equal((await setup.door.run(you, 'matter_set_state', { matter: target, to: 'waiting', request_id: id() })).answer.result, 'changed');
  assert.equal((await setup.door.run(you, 'matter_set_state', { matter: target, to: 'open', request_id: id() })).answer.result, 'changed');

  // Each delegated change is one line under the agent, on the matter.
  const activity = (await setup.door.run(you, 'activity_list', { limit: 100 })).answer as Answer & { entries: { operation: string; who: string; on: string | null; result: string }[] };
  assert.deepEqual(
    activity.entries.filter(({ who }) => who === `agent:${actor.id}`).map(({ operation, on, result }) => ({ operation, on, result })),
    [
      { operation: 'matter_edit', on: `matter:${target}`, result: 'changed' },
      { operation: 'matter_set_state', on: `matter:${target}`, result: 'changed' },
      { operation: 'matter_set_state', on: `matter:${target}`, result: 'changed_since' },
      { operation: 'matter_set_state', on: `matter:${target}`, result: 'changed' },
    ],
  );
});

test('a granted agent may not wait, snooze or mark Done through matter_set_state, and needs the version', async () => {
  const setup = await setUp();
  const [actor] = await actAgents(setup, ['Fixture actor']);
  assert.ok(actor);
  assert.equal((await allow(setup, actor.id, true, 0)).result, 'saved');
  const target = setup.brief.matters.water!;
  const version = (await detail(setup, target)).matter.version;

  for (const input of [
    { matter: target, to: 'waiting', version },
    { matter: target, to: 'snoozed', until: new Date(Date.now() + 86_400_000).toISOString(), version },
    { matter: target, to: 'done', version },
  ]) {
    const answer = (await actor.call(setup.door, 'matter_set_state', { ...input, request_id: id() })).answer;
    assert.equal(answer.result, 'not_allowed', `${input.to} is not the agent's`);
  }
  const noVersion = (await actor.call(setup.door, 'matter_set_state', { matter: target, to: 'dismissed', request_id: id() })).answer;
  assert.equal(noVersion.result, 'invalid_input');
  assert.match(noVersion.description, /version/);
  // Nothing changed.
  const after = await detail(setup, target);
  assert.equal(after.matter.version, version);
});

test('an Act agent without the owner\'s authority, or a lower-level one, changes nothing', async () => {
  const setup = await setUp();
  const [actor, peer] = await actAgents(setup, ['Fixture actor', 'Fixture peer']);
  assert.ok(actor && peer);
  assert.equal((await allow(setup, actor.id, true, 0)).result, 'saved');

  const target = setup.brief.matters.water!;
  const before = await detail(setup, target);
  // A grant for one agent is not a grant for the other.
  assert.equal((await peer.call(setup.door, 'matter_set_state', { matter: target, to: 'dismissed', version: before.matter.version, request_id: id() })).answer.result, 'not_allowed');
  assert.equal((await peer.call(setup.door, 'matter_edit', { matter: target, version: before.matter.version, title: 'Not allowed', request_id: id() })).answer.result, 'not_allowed');
  assert.deepEqual(await detail(setup, target), before);

  // Read and Prepare agents are below the operations, with or without a grant.
  for (const level of ['read', 'prepare'] as const) {
    const made = await setup.owner.call('agent_create', { name: `Fixture ${level}`, level });
    const { id: agentId } = made.agent as { id: string };
    assert.equal((await allow(setup, agentId, true, 0)).result, 'saved');
    const { caller, standing } = await setup.access.identify({ token: String(made.token), session: null });
    const ran = await setup.door.run(caller, 'matter_set_state', { matter: target, to: 'dismissed', version: before.matter.version, request_id: id() }, [], standing);
    assert.equal(ran.answer.result, 'not_allowed', level);
  }
  assert.deepEqual(await detail(setup, target), before);
});

test('authority taken away while a change is in flight stops it', async () => {
  const setup = await setUp();
  const [actor] = await actAgents(setup, ['Fixture actor']);
  assert.ok(actor);
  assert.equal((await allow(setup, actor.id, true, 0)).result, 'saved');
  const target = setup.brief.matters.water!;
  const before = await detail(setup, target);

  const hold = setup.hold();
  const changing = actor.call(setup.held, 'matter_edit', { matter: target, version: before.matter.version, title: 'Held edit', request_id: id() });
  await hold.reached;
  assert.equal((await allow(setup, actor.id, false, 1)).result, 'saved');
  hold.release();
  const answer = (await changing).answer;
  assert.equal(answer.result, 'not_allowed');
  assert.deepEqual(await detail(setup, target), before);
});

test('a saved answer is not given again once the authority is taken away', async () => {
  const setup = await setUp();
  const [actor] = await actAgents(setup, ['Fixture actor']);
  assert.ok(actor);
  assert.equal((await allow(setup, actor.id, true, 0)).result, 'saved');
  const target = setup.brief.matters.water!;
  const version = (await detail(setup, target)).matter.version;
  const change = { matter: target, to: 'dismissed', version, request_id: id() };
  const made = (await actor.call(setup.door, 'matter_set_state', change)).answer;
  assert.equal(made.result, 'changed');
  const after = await detail(setup, target);

  assert.equal((await allow(setup, actor.id, false, 1)).result, 'saved');
  const refused = (await actor.call(setup.door, 'matter_set_state', change)).answer;
  assert.equal(refused.result, 'not_allowed');
  // The refusal changed nothing, and the kept answer is still the one from before.
  assert.deepEqual(await detail(setup, target), after);

  // Allowed again, the same request is its kept answer, not a second change.
  assert.equal((await allow(setup, actor.id, true, 2)).result, 'saved');
  assert.deepEqual((await actor.call(setup.door, 'matter_set_state', change)).answer, made);
  assert.deepEqual(await detail(setup, target), after);
});

test('a granted agent\'s stale edit and state change answer changed_since with the current matter, and a kept replay repeats it', async () => {
  const setup = await setUp();
  const [actor] = await actAgents(setup, ['Fixture actor']);
  assert.ok(actor);
  assert.equal((await allow(setup, actor.id, true, 0)).result, 'saved');
  const target = setup.brief.matters.water!;
  const before = await detail(setup, target);
  assert.equal((await setup.door.run(you, 'matter_edit', { matter: target, version: before.matter.version, title: 'Owner moved it first', request_id: id() })).answer.result, 'changed');
  const current = await detail(setup, target);
  assert.equal(current.matter.version, before.matter.version + 1);

  const staleEdit = { matter: target, version: before.matter.version, title: 'Stale title', request_id: id() };
  const edit = (await actor.call(setup.door, 'matter_edit', staleEdit)).answer;
  assert.equal(edit.result, 'changed_since');
  assert.deepEqual(edit.matter, current.matter);
  assert.deepEqual((await actor.call(setup.door, 'matter_edit', staleEdit)).answer, edit);

  const staleState = { matter: target, to: 'dismissed', version: before.matter.version, request_id: id() };
  const state = (await actor.call(setup.door, 'matter_set_state', staleState)).answer;
  assert.equal(state.result, 'changed_since');
  assert.deepEqual(state.matter, current.matter);
  assert.deepEqual((await actor.call(setup.door, 'matter_set_state', staleState)).answer, state);
  assert.deepEqual(await detail(setup, target), current);

  // The owner's stale reads keep their ordinary answers.
  assert.equal((await setup.door.run(you, 'matter_edit', { matter: target, version: before.matter.version, title: 'Owner stale', request_id: id() })).answer.result, 'changed_since');
  assert.equal((await setup.door.run(you, 'matter_set_state', { matter: target, to: 'dismissed', version: before.matter.version, request_id: id() })).answer.result, 'changed_since');

  // One line under the agent for each stale answer, on the matter.
  const activity = (await setup.door.run(you, 'activity_list', { limit: 100 })).answer as Answer & { entries: { operation: string; who: string; on: string | null; result: string }[] };
  assert.deepEqual(
    activity.entries.filter(({ who }) => who === `agent:${actor.id}`).map(({ operation, on, result }) => ({ operation, on, result })),
    [
      { operation: 'matter_set_state', on: `matter:${target}`, result: 'changed_since' },
      { operation: 'matter_edit', on: `matter:${target}`, result: 'changed_since' },
    ],
  );
});

test('authority taken away while a stale edit or state change is in flight stops it', async () => {
  const setup = await setUp();
  const [actor] = await actAgents(setup, ['Fixture actor']);
  assert.ok(actor);
  assert.equal((await allow(setup, actor.id, true, 0)).result, 'saved');
  const target = setup.brief.matters.water!;
  const before = await detail(setup, target);
  assert.equal((await setup.door.run(you, 'matter_edit', { matter: target, version: before.matter.version, title: 'Owner moved it first', request_id: id() })).answer.result, 'changed');
  const current = await detail(setup, target);

  let revision = 1;
  const cases = [
    { operation: 'matter_edit', input: { matter: target, version: before.matter.version, title: 'Held stale edit', request_id: id() } },
    { operation: 'matter_set_state', input: { matter: target, to: 'dismissed', version: before.matter.version, request_id: id() } },
  ] as const;
  for (const one of cases) {
    const hold = setup.hold();
    const held = actor.call(setup.held, one.operation, one.input);
    await hold.reached;
    const revoked = await allow(setup, actor.id, false, revision);
    assert.equal(revoked.result, 'saved');
    revision += 1;
    hold.release();
    assert.equal((await held).answer.result, 'not_allowed', one.operation);
    assert.deepEqual(await detail(setup, target), current);
    const again = await allow(setup, actor.id, true, revision);
    assert.equal(again.result, 'saved');
    revision += 1;
  }

  // Only the two refusals were recorded under the agent, with no stale answer.
  const activity = (await setup.door.run(you, 'activity_list', { limit: 100 })).answer as Answer & { entries: { operation: string; who: string; on: string | null; result: string }[] };
  assert.deepEqual(
    activity.entries.filter(({ who }) => who === `agent:${actor.id}`).map(({ operation, on, result }) => ({ operation, on, result })),
    [
      { operation: 'matter_set_state', on: null, result: 'not_allowed' },
      { operation: 'matter_edit', on: null, result: 'not_allowed' },
    ],
  );
});

test('brief_authority_set accepts only a registered agent and leaves historical rows as recorded', async () => {
  const setup = await setUp();
  const [actor] = await actAgents(setup, ['Fixture actor']);
  assert.ok(actor);
  const rows = async () => setup.store.rows<{ agent: string; allowed: number; revision: number; set_at: string }>('SELECT agent, allowed, revision, set_at FROM brief_agent_authority ORDER BY agent');
  const listed = async () => (await setup.door.run(you, 'brief_authority_list', {})).answer as Answer & { authorities: { agent: string; allowed: boolean; revision: number; set_at: string }[] };
  assert.deepEqual(await rows(), []);

  // Malformed IDs and absent registered records are refused without a row.
  for (const bad of ['Not an agent ID', 'agent:abcdef0123456789', '../abcdef0123456789', 'ABCDEF0123456789']) {
    assert.equal((await allow(setup, bad, true, 0)).result, 'invalid_input', bad);
    assert.deepEqual(await rows(), [], bad);
  }
  const absent = 'abcdef0123456789';
  const absentRequest = id();
  const first = await allow(setup, absent, true, 0, absentRequest);
  assert.equal(first.result, 'unknown_agent');
  assert.equal(first.description, 'No agent has that ID.');
  assert.deepEqual(await allow(setup, absent, true, 0, absentRequest), first);
  assert.equal((await allow(setup, absent, false, 4)).result, 'unknown_agent');
  assert.deepEqual(await rows(), []);

  // Historical rows stay readable and are never rewritten for an absent or malformed target.
  const at = '2026-01-02T03:04:05.000Z';
  await setup.store.land([
    { sql: 'INSERT INTO brief_agent_authority (agent, allowed, revision, set_at) VALUES (?, ?, ?, ?)', values: [absent, 1, 2, at] },
    { sql: 'INSERT INTO brief_agent_authority (agent, allowed, revision, set_at) VALUES (?, ?, ?, ?)', values: ['legacy target!', 0, 3, at] },
  ]);
  const historical = [
    { agent: absent, allowed: true, revision: 2, set_at: at },
    { agent: 'legacy target!', allowed: false, revision: 3, set_at: at },
  ];
  assert.deepEqual((await listed()).authorities, historical);
  assert.deepEqual(await rows(), [
    { agent: absent, allowed: 1, revision: 2, set_at: at },
    { agent: 'legacy target!', allowed: 0, revision: 3, set_at: at },
  ]);
  assert.equal((await allow(setup, absent, false, 2)).result, 'unknown_agent');
  assert.equal((await allow(setup, 'legacy target!', true, 3)).result, 'invalid_input');
  assert.deepEqual((await listed()).authorities, historical);

  // A valid registered agent keeps the ordinary grant, conflict, repeat and revoke behavior.
  const grantRequest = id();
  const saved = await allow(setup, actor.id, true, 0, grantRequest);
  assert.equal(saved.result, 'saved');
  assert.equal((saved.authority as { revision: number }).revision, 1);
  assert.deepEqual(await allow(setup, actor.id, true, 0, grantRequest), saved);
  assert.equal((await allow(setup, actor.id, true, 0)).result, 'changed_since');
  assert.equal((await allow(setup, actor.id, true, 1)).result, 'already_so');
  const revoked = await allow(setup, actor.id, false, 1);
  assert.equal(revoked.result, 'saved');
  assert.equal((await allow(setup, actor.id, false, 2)).result, 'already_so');
  const stored = await rows();
  assert.deepEqual(stored.filter(({ agent }) => agent !== actor.id), [
    { agent: absent, allowed: 1, revision: 2, set_at: at },
    { agent: 'legacy target!', allowed: 0, revision: 3, set_at: at },
  ]);
  const actorRow = stored.find(({ agent }) => agent === actor.id);
  assert.ok(actorRow);
  assert.deepEqual([actorRow.allowed, actorRow.revision], [0, 2]);
});
