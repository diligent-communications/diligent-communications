// A named Act agent's Done and Undo across a real restart of the local Host.
//
// The existing Act replay test (modules/cli/test/bridge.test.ts) keeps one
// runtime up for the whole replay, and the upgrade checks open an older store
// without an agent acting through it. Between those, nothing proved that the
// kept answer to an Act request, the matter's version, its history and its
// actor are read back from the same database file after the runtime has
// actually stopped and started again. This test does: it runs the real local
// runtime on a folder of its own, stops it, starts it again on that folder,
// and compares the same database across the close and reopen. An in-memory
// install would lose every one of these, so it cannot stand in.
//
// The made-up Brief is written between runs, while the runtime is stopped,
// through this test's own handle on the database file. It is the same rows
// modules/brief/test/helpers/made-up.ts writes, and a real install has no way
// to do it. The Act grant itself is made the normal way, by the owner on the
// screen, and the agent is reached the normal ways: the command line's own
// bridge and a real client of the agent protocol.
import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/client/stdio';
import type { ActivityEntry } from '../../../contracts/activity.ts';
import type { Agent } from '../../../contracts/agent.ts';
import type { HistoryLine, Matter } from '../../../contracts/matter.ts';
import type { Answer } from '../../../contracts/operation.ts';
import { isAnswer } from '../../../contracts/operation.ts';
import { loadMadeUpBrief } from '../../brief/test/helpers/made-up.ts';
import { madeUp, newFolder, REPOSITORY, sendHere, startInstallOnDisk } from '../../host/test/helpers/local-install.ts';
import type { Database } from '../../host/test/helpers/local-install.ts';
import { agentConnection, screen } from '../../host/test/helpers/ways.ts';
import { BRIDGE_COMMAND, run } from '../src/diligent.ts';

const BIN = path.join(REPOSITORY, 'modules/cli/src/bin.ts');

type Running = Awaited<ReturnType<typeof startInstallOnDisk>>;

// One call that may be closed both by the test and, if it fails first, by its
// own clean-up. The second close does nothing.
function closeLater(t: { after(step: () => Promise<void>): void }, close: () => Promise<void>): () => Promise<void> {
  let closed = false;
  const once = async () => {
    if (closed) return;
    closed = true;
    await close();
  };
  t.after(once);
  return once;
}

// Keeps an agent's token for the bridge, as the person does with
// `diligent --install <address> mcp --token`, in a folder the test names so the
// same kept token serves the run before the restart and the one after it.
async function keepToken(origin: string, home: string, token: string): Promise<void> {
  const said: string[] = [];
  const code = await run({
    args: ['--install', origin, 'mcp', '--token'],
    home,
    ask: async () => token,
    print: () => {},
    say: (text) => void said.push(text),
    fetch: sendHere,
  });
  assert.equal(code, 0, said.join(' '));
}

// Forgets a kept agent, as `diligent mcp --forget <name>` does. Each restart
// answers on a new address, and the bridge keeps one address per name, so the
// named entry is forgotten and kept again for the address now running.
async function forgetToken(home: string, name: string): Promise<void> {
  const said: string[] = [];
  const code = await run({
    args: ['mcp', '--forget', name],
    home,
    ask: async () => '',
    print: () => {},
    say: (text) => void said.push(text),
    fetch: sendHere,
  });
  assert.equal(code, 0, said.join(' '));
}

type Bridge = { call(operation: string, input?: Record<string, unknown>): Promise<Answer>; close(): Promise<void> };

// The bridge as an agent's own client starts it: the command and its words,
// with the bridge's folder in DILIGENT_HOME.
async function startBridge(home: string, agentName: string): Promise<Bridge> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [BIN, BRIDGE_COMMAND, '--agent', agentName],
    env: { ...getDefaultEnvironment(), DILIGENT_HOME: home },
    stderr: 'pipe',
  });
  const client = new Client({ name: 'test-agent', version: '1' });
  await client.connect(transport);
  return {
    async call(operation, input = {}) {
      const result = await client.callTool({ name: operation, arguments: input });
      assert.ok(isAnswer(result.structuredContent), `Not an answer: ${JSON.stringify(result)}`);
      // The words an agent reads are the same answer.
      assert.deepEqual(JSON.parse((result.content as { text: string }[])[0]!.text), result.structuredContent);
      return result.structuredContent;
    },
    close: () => client.close(),
  };
}

async function filesIn(folder: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    const full = path.join(folder, entry.name);
    if (entry.isDirectory()) {
      found.push(...(await filesIn(full)));
    } else if (entry.isFile()) {
      found.push(full);
    }
  }
  return found;
}

// The install's one database file, found by the Brief's own table, so a file
// left by something else cannot be taken for it.
async function databaseFile(folder: string): Promise<string> {
  const found: string[] = [];
  for (const file of (await filesIn(folder)).filter((one) => one.includes(`${path.sep}d1${path.sep}`) && one.endsWith('.sqlite'))) {
    const sqlite = new DatabaseSync(file);
    try {
      if (sqlite.prepare("SELECT 1 AS yes FROM sqlite_master WHERE type = 'table' AND name = 'brief_matters'").get() !== undefined) {
        found.push(file);
      }
    } finally {
      sqlite.close();
    }
  }
  assert.equal(found.length, 1, 'the install keeps one Brief database file');
  return found[0]!;
}

// The database file as the test harness's own handle would be: the same
// prepare, bind, all and run, over the stopped runtime's file.
function fileDatabase(sqlite: DatabaseSync): Database {
  const prepared = (sql: string) => {
    const statement = sqlite.prepare(sql);
    const withValues = (values: unknown[]) => ({
      async all<Row>(): Promise<{ results: Row[] }> {
        return { results: statement.all(...(values as Parameters<typeof statement.all>)) as Row[] };
      },
      async run(): Promise<unknown> {
        return statement.run(...(values as Parameters<typeof statement.run>));
      },
    });
    return { bind: (...values: unknown[]) => withValues(values), ...withValues([]) };
  };
  return { prepare: prepared };
}

function briefSnapshot(file: string, matter: string) {
  const sqlite = new DatabaseSync(file, { readOnly: true });
  try {
    const ledger = sqlite.prepare('SELECT step, applied_at FROM store_upgrades WHERE part = ? ORDER BY step').all('brief') as
      { step: number; applied_at: string }[];
    return {
      ledger,
      doneTable: sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'brief_done_changes'").get() !== undefined,
      followupTable: sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'brief_waiting_followups'").get() !== undefined,
      matter: sqlite.prepare('SELECT * FROM brief_matters WHERE id = ?').get(matter),
    };
  } finally {
    sqlite.close();
  }
}

async function verifyActRestart(t: TestContext, fromRelease: boolean) {
  const folder = newFolder('pc-data');
  const setupCode = madeUp('setup-code');
  const password = madeUp('password');
  const home = newFolder('bridge-home');
  const actorName = 'Fictional restart agent';

  let running: Running | undefined;
  const stop = async () => {
    const install = running;
    running = undefined;
    await install?.close();
  };
  t.after(stop);

  let released: { file: string; id: string; snapshot: ReturnType<typeof briefSnapshot> } | undefined;
  if (fromRelease) {
    running = await startInstallOnDisk(folder, setupCode, 'modules/cli/test/helpers/released-brief-entry.ts');
    const seeded = await running.fetch('/_test_seed_brief', { method: 'POST' });
    assert.equal(seeded.status, 200);
    const { matter: id } = await seeded.json() as { matter: string };
    assert.ok(id);
    await stop();
    const file = await databaseFile(folder);
    const snapshot = briefSnapshot(file, id);
    assert.deepEqual(snapshot.ledger.map(({ step }) => step), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    assert.equal(snapshot.doneTable, false);
    assert.equal(snapshot.followupTable, false);
    assert.ok(snapshot.matter);
    released = { file, id, snapshot };
  }

  // First run: the owner sets the password and signs in, then makes the named
  // Act grant the normal way, on the screen.
  running = await startInstallOnDisk(folder, setupCode);
  const owner = screen(running);
  assert.equal((await owner.call('password_set', { code: setupCode, password })).result, 'set');
  assert.equal((await owner.call('sign_in', { password })).result, 'signed_in');
  const session = owner.cookies.get('diligent_session')!;

  async function makeAgent(name: string, level: 'act' | 'read' | 'prepare') {
    const created = await owner.call('agent_create', { name, level: level === 'act' ? 'prepare' : level });
    assert.equal(created.result, 'created');
    const agent = created.agent as Agent;
    const granted = level === 'act' ? await owner.call('agent_set', { agent: agent.id, level }) : created;
    assert.equal(granted.result, level === 'act' ? 'act_granted' : 'created');
    return { id: agent.id, name, who: `agent:${agent.id}`, token: String(granted.token) };
  }

  const actor = await makeAgent(actorName, 'act');
  const peer = await makeAgent('Fictional peer agent', 'act');
  const reader = await makeAgent('Fictional reader', 'read');
  const preparer = await makeAgent('Fictional preparer', 'prepare');
  await keepToken(running.origin, home, actor.token);
  await stop();

  const file = await databaseFile(folder);
  let matter: string;
  let upgraded: ReturnType<typeof briefSnapshot> | undefined;
  if (released) {
    assert.equal(file, released.file);
    matter = released.id;
    upgraded = briefSnapshot(file, matter);
    assert.deepEqual(upgraded.ledger.slice(0, 10), released.snapshot.ledger);
    assert.deepEqual(upgraded.ledger.slice(10).map(({ step }) => step), [11, 12]);
    assert.equal(upgraded.doneTable, true);
    assert.equal(upgraded.followupTable, true);
    assert.deepEqual(upgraded.matter, released.snapshot.matter);
  } else {
    // The fresh store gets its own matter in the file the stopped runtime left.
    const sqlite = new DatabaseSync(file);
    try {
      const brief = await loadMadeUpBrief(fileDatabase(sqlite), 'you');
      matter = brief.matters.registration!;
    } finally {
      sqlite.close();
    }
  }

  // Second run, same folder: the same named Act agent marks the matter Done.
  running = await startInstallOnDisk(folder, setupCode);
  const secondOwner = screen(running);
  secondOwner.cookies.set('diligent_session', session);
  assert.equal((await secondOwner.call('whoami')).result, 'you');
  await forgetToken(home, actorName);
  await keepToken(running.origin, home, actor.token);
  const bridge = await startBridge(home, actorName);
  const closeBridge = closeLater(t, () => bridge.close());
  const mcp = await agentConnection(running, actor.token);
  const closeMcp = closeLater(t, () => mcp.close());
  for (const [way, client] of [['bridge', bridge], ['mcp', mcp]] as const) {
    const who = (await client.call('whoami')).agent as Agent;
    assert.deepEqual({ id: who.id, name: who.name, level: who.level }, { id: actor.id, name: actorName, level: 'act' }, way);
  }

  assert.equal((await secondOwner.call('matter_set_state', { matter, to: 'waiting' })).result, 'changed');
  const detail = async () => {
    const answer = await secondOwner.call('matter_get', { matter });
    assert.equal(answer.result, 'matter');
    return { matter: answer.matter as Matter, history: answer.history as HistoryLine[] };
  };
  const before = await detail();
  const done = { matter, version: before.matter.version, request_id: madeUp('done-request') };

  // Read and Prepare may not act on it, and a refusal changes nothing.
  const readerWay = await agentConnection(running, reader.token);
  const closeReader = closeLater(t, () => readerWay.close());
  const preparerWay = await agentConnection(running, preparer.token);
  const closePreparer = closeLater(t, () => preparerWay.close());
  for (const client of [readerWay, preparerWay]) {
    assert.equal((await client.call('matter_done', done)).result, 'not_allowed');
    assert.equal((await client.call('matter_undo_done', { matter, done_version: before.matter.version + 1, request_id: madeUp('refused-undo') })).result, 'not_allowed');
  }
  assert.deepEqual(await detail(), before);

  // The CLI bridge makes the exact Done. Direct MCP replays its kept answer.
  const doneVersion = before.matter.version + 1;
  const receipt = await bridge.call('matter_done', done);
  assert.equal(receipt.result, 'changed');
  assert.equal(receipt.done_version, doneVersion);
  assert.deepEqual(await mcp.call('matter_done', done), receipt);
  const afterDone = await detail();
  assert.equal(afterDone.matter.state, 'done');
  assert.equal(afterDone.matter.version, doneVersion);
  assert.deepEqual(afterDone.history.slice(1), before.history);
  assert.deepEqual(afterDone.history[0], { at: afterDone.history[0]!.at, who: actor.who, what: 'Marked done.' });

  // A different Act agent cannot undo another's Done.
  const peerWay = await agentConnection(running, peer.token);
  const closePeer = closeLater(t, () => peerWay.close());
  assert.equal((await peerWay.call('matter_undo_done', { matter, done_version: doneVersion, request_id: madeUp('peer-undo') })).result, 'not_own_done');
  assert.deepEqual(await detail(), afterDone);

  await closeBridge();
  await closeMcp();
  await closeReader();
  await closePreparer();
  await closePeer();
  await stop();

  // Third run, same folder: a real stop and start. The named connection comes
  // back over the bridge and the agent protocol, and the database answers the
  // same as it did before the restart.
  running = await startInstallOnDisk(folder, setupCode);
  const thirdOwner = screen(running);
  thirdOwner.cookies.set('diligent_session', session);
  assert.equal((await thirdOwner.call('whoami')).result, 'you');
  await forgetToken(home, actorName);
  await keepToken(running.origin, home, actor.token);
  const bridgeAgain = await startBridge(home, actorName);
  const closeBridgeAgain = closeLater(t, () => bridgeAgain.close());
  const mcpAgain = await agentConnection(running, actor.token);
  const closeMcpAgain = closeLater(t, () => mcpAgain.close());
  for (const [way, client] of [['bridge', bridgeAgain], ['mcp', mcpAgain]] as const) {
    const who = (await client.call('whoami')).agent as Agent;
    assert.deepEqual({ id: who.id, name: who.name, level: who.level }, { id: actor.id, name: actorName, level: 'act' }, way);
  }
  const detailAgain = async () => {
    const answer = await thirdOwner.call('matter_get', { matter });
    assert.equal(answer.result, 'matter');
    return { matter: answer.matter as Matter, history: answer.history as HistoryLine[] };
  };

  // The kept exact receipt, from the same database, after the restart.
  assert.deepEqual(await bridgeAgain.call('matter_done', done), receipt);
  assert.deepEqual(await mcpAgain.call('matter_done', done), receipt);
  // The version, the history and its actor are the ones the Done left.
  assert.deepEqual(await detailAgain(), afterDone);

  // The named Read and Prepare agents, as they were made, come back on the
  // restarted install. Their exact Done and Undo attempts are still refused at
  // their floors, and neither changes the matter, its version or its history.
  const readerAgain = await agentConnection(running, reader.token);
  const closeReaderAgain = closeLater(t, () => readerAgain.close());
  const preparerAgain = await agentConnection(running, preparer.token);
  const closePreparerAgain = closeLater(t, () => preparerAgain.close());
  for (const [made, client, level] of [[reader, readerAgain, 'read'], [preparer, preparerAgain, 'prepare']] as const) {
    const who = (await client.call('whoami')).agent as Agent;
    assert.deepEqual({ id: who.id, name: who.name, level: who.level }, { id: made.id, name: made.name, level }, made.name);
    assert.equal((await client.call('matter_done', { matter, version: doneVersion, request_id: madeUp(`${made.name}-done`) })).result, 'not_allowed');
    assert.equal((await client.call('matter_undo_done', { matter, done_version: doneVersion, request_id: madeUp(`${made.name}-undo`) })).result, 'not_allowed');
  }
  assert.deepEqual(await detailAgain(), afterDone);
  // Exact Undo through the CLI bridge puts back the prior disposition once.
  const peerAgain = await agentConnection(running, peer.token);
  const closePeerAgain = closeLater(t, () => peerAgain.close());
  assert.equal((await peerAgain.call('matter_undo_done', { matter, done_version: doneVersion, request_id: madeUp('peer-undo-again') })).result, 'not_own_done');
  const undo = { matter, done_version: doneVersion, request_id: madeUp('undo-request') };
  const restored = await bridgeAgain.call('matter_undo_done', undo);
  assert.equal(restored.result, 'changed');
  assert.deepEqual(restored.matter, { ...before.matter, version: undo.done_version + 1 });
  assert.deepEqual(await mcpAgain.call('matter_undo_done', undo), restored);
  const afterUndo = await detailAgain();
  assert.deepEqual(afterUndo.matter, restored.matter);
  assert.deepEqual(afterUndo.history.slice(1), afterDone.history);
  assert.deepEqual(afterUndo.history[0], { at: afterUndo.history[0]!.at, who: actor.who, what: 'Undid Done. Marked waiting.' });
  assert.equal(afterUndo.history.length, afterDone.history.length + 1);
  assert.equal(afterUndo.matter.version, afterDone.matter.version + 1);

  // Both runs recorded the denied calls. Replays added no successful activity.
  const activity = await thirdOwner.call('activity_list', { limit: 100 });
  assert.equal(activity.result, 'listed');
  const actEntries = (activity.entries as ActivityEntry[])
    .filter(({ operation }) => operation === 'matter_done' || operation === 'matter_undo_done')
    .map(({ operation, who, result, on }) => ({ operation, who, result, on }));
  const matterTarget = `matter:${matter}`;
  assert.deepEqual(actEntries.filter(({ who }) => who === actor.who), [
    { operation: 'matter_undo_done', who: actor.who, result: 'changed', on: matterTarget },
    { operation: 'matter_done', who: actor.who, result: 'changed', on: matterTarget },
  ]);
  for (const { who } of [reader, preparer]) {
    const undoRefusal = { operation: 'matter_undo_done', who, result: 'not_allowed', on: null };
    const doneRefusal = { operation: 'matter_done', who, result: 'not_allowed', on: null };
    assert.deepEqual(actEntries.filter((entry) => entry.who === who), [
      undoRefusal, doneRefusal, undoRefusal, doneRefusal,
    ]);
  }
  const peerRefusal = { operation: 'matter_undo_done', who: peer.who, result: 'not_own_done', on: matterTarget };
  assert.deepEqual(actEntries.filter(({ who }) => who === peer.who), [peerRefusal, peerRefusal]);
  assert.equal(actEntries.length, 12);

  await closeBridgeAgain();
  await closeMcpAgain();
  await closePeerAgain();
  await closeReaderAgain();
  await closePreparerAgain();
  await stop();

  // Every run was the same database file, closed and reopened.
  assert.equal(await databaseFile(folder), file);
  if (upgraded) assert.deepEqual(briefSnapshot(file, matter).ledger, upgraded.ledger);
}

test('a named Act grant keeps exact Done and Undo across a real restart from a fresh store',
  (t) => verifyActRestart(t, false));
test('a released Brief store applies steps 11 and 12 once and keeps exact Act Done and Undo across a real restart',
  (t) => verifyActRestart(t, true));
