// One joined candidate: the disposable attachment fixture beside the ordinary
// owner Source path, on the real Host, through the web, the named command line
// bridge and the agent connection. The fixture is installed from one Host
// binding only, is bound to one named agent, one source message, part and
// revision, and refuses everything else. `attachment_get` stays the person's
// alone. The synthetic mailbox, files and agents are invented; the provider is
// the inert pretend Gmail, so nothing reaches a live service.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/client/stdio';
import { FILE_FRAME_TYPE, bytesOfLetters, isAnswer, readFileFrame } from '../../../contracts/operation.ts';
import type { Answer } from '../../../contracts/operation.ts';
import type { Agent } from '../../../contracts/agent.ts';
import { connect } from '../../connections/test/helpers/connect.ts';
import { PRETEND_ACCOUNTS, pretendSetup } from '../../connections/test/helpers/pretend-google.ts';
import { BRIDGE_COMMAND } from '../../cli/src/diligent.ts';
import { operationList } from '../../operations/src/list.ts';
import { fixtureAttachmentReadOperation } from '../../sources/src/fixture-attachment-read.ts';
import { PART_TABLES } from '../src/parts.ts';
import { openStore } from '../../store/src/store.ts';
import { noticeWrite } from '../../sources/src/sources.ts';
import { REPOSITORY, madeUp, startInstall } from './helpers/local-install.ts';
import type { Install } from './helpers/local-install.ts';
import { agentConnection, commandLine, screen } from './helpers/ways.ts';
import type { Screen } from './helpers/ways.ts';

const ENTRY = 'modules/host/test/helpers/fixture-entry.ts';
const BIN = path.join(REPOSITORY, 'modules/cli/src/bin.ts');
// The command line entry that serves the fixture operation beside the shared
// catalog. Only this test starts it; the production entry has no such
// operation, and nothing an install is given can add one.
const FIXTURE_BIN = path.join(REPOSITORY, 'modules/host/test/helpers/fixture-cli.ts');
// A Diligent source message ID: lowercase letters and digits.
const SOURCE = 'fixtureoriginalsource';

type FixtureSpec = {
  message: string; other: string; thread: string; other_thread: string; part: string;
  encoded: string; revision: string; other_encoded: string; other_revision: string;
};

type FixtureScope = {
  agent: string; message: string; account: string; provider_id: string;
  part: string; revision: string; expires_at: string;
};

let install: Install;
let person: Screen;
let password: string;
let work: string;
let designated: { id: string; name: string; token: string };
let peer: { id: string; name: string; token: string };
let spec: FixtureSpec;
let scope: FixtureScope;
let binding: string;

async function sha256(letters: string): Promise<string> {
  return sha256Bytes(bytesOfLetters(letters));
}

async function sha256Bytes(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function cookieOf(way: Screen): string {
  return Array.from(way.cookies, ([name, value]) => `${name}=${value}`).join('; ');
}

// The file an answer hands over beside it, read whole.
async function fileOfResponse(response: Response): Promise<{ answer: Answer; letters: string }> {
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), FILE_FRAME_TYPE);
  assert.equal(response.headers.get('content-disposition'), 'attachment');
  const frame = readFileFrame(new Uint8Array(await response.arrayBuffer()));
  assert.ok(frame !== null);
  return frame;
}

async function download(account: string, message: string, part: string): Promise<{ answer: Answer; letters: string }> {
  const response = await install.fetch('/api/attachment_get', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: install.origin, cookie: cookieOf(person) },
    body: JSON.stringify({ account, message, part }),
  });
  if (response.headers.get('content-type') === FILE_FRAME_TYPE) return fileOfResponse(response);
  return { answer: (await response.json()) as Answer, letters: '' };
}

type Bridge = {
  call(operation: string, input?: Record<string, unknown>): Promise<Answer>;
  toolNames(): Promise<string[]>;
  close(): Promise<void>;
};

// A real client of the agent protocol that starts a command line bridge as an
// agent does: the command and its arguments, with the bridge's folder in
// DILIGENT_HOME. The production entry is started unless the test names the
// fixture's own, which serves the fixture operation beside the shared catalog.
async function startBridge(home: string, options: { bin?: string; args?: string[] } = {}): Promise<Bridge> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [options.bin ?? BIN, BRIDGE_COMMAND, ...(options.args ?? [])],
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
    async toolNames() {
      return (await client.listTools()).tools.map((tool) => tool.name);
    },
    close: () => client.close(),
  };
}

before(async () => {
  install = await startInstall({ pretendGoogle: true, testEntry: ENTRY });
  person = screen(install);
  password = madeUp('password');
  assert.equal((await person.call('password_set', { code: install.setupCode, password })).result, 'set');
  await connect(install, person, { label: 'Work', ...pretendSetup(madeUp('secret')) }, PRETEND_ACCOUNTS.work);
  const accounts = (await person.call('account_list')).accounts as { id: string; label: string }[];
  work = accounts.find((one) => one.label === 'Work')!.id;
  spec = (await (await install.fetch('/__test/fixture')).json()) as FixtureSpec;

  async function agent(name: string): Promise<{ id: string; name: string; token: string }> {
    const made = await person.call('agent_create', { name, level: 'prepare' });
    assert.equal(made.result, 'created');
    return { id: (made.agent as Agent).id, name, token: String(made.token) };
  }
  designated = await agent('Designated fixture agent');
  peer = await agent('Other Prepare fixture agent');

  // The bound source message, noticed as the mail check would have left it.
  const store = await openStore((await install.database()) as unknown as D1Database, PART_TABLES);
  const at = new Date().toISOString();
  assert.equal(await store.land([noticeWrite({
    id: SOURCE, kind: 'mail', account: work, provider_id: spec.message, thread: spec.thread,
    happened_at: at, noticed_at: at, hints: [], reachable: 'yes',
    outcome: null, reason: null, outcome_by: null, outcome_at: null, run: null,
  })]), 'landed');

  // The one disposable binding: this agent, this source message, this part, this
  // revision, until long after the test. Nothing else is set.
  scope = {
    agent: designated.id, message: SOURCE, account: work, provider_id: spec.message,
    part: spec.part, revision: spec.revision, expires_at: '2099-01-01T00:00:00.000Z',
  };
  binding = JSON.stringify(scope);
  await install.changeVars({ ATTACHMENT_FIXTURE: binding });
});

after(async () => install?.close());

test('the owner reads each selected original whole from the web and saves it from the command line', async () => {
  const thread = await person.call('thread_get', { account: work, thread: spec.thread });
  assert.equal(thread.result, 'thread');
  const shown = (thread.messages as { attachments: Record<string, unknown>[] }[])[0]!.attachments;
  assert.deepEqual(shown.map((one) => Object.keys(one).sort().join(' ')), ['name part size type']);
  assert.equal(shown[0]!.part, spec.part);

  // The bound message and the other one each read back as themselves.
  const bound = await download(work, spec.message, spec.part);
  assert.equal(bound.answer.result, 'file');
  assert.equal(await sha256(bound.letters), spec.revision);
  const other = await download(work, spec.other, spec.part);
  assert.equal(other.answer.result, 'file');
  assert.equal(await sha256(other.letters), spec.other_revision);

  // The command line is the person's way too, signed in once on this PC, and a
  // file operation saves a whole frame to a new file.
  const cli = commandLine(install);
  assert.equal((await cli.call('sign_in', { password })).result, 'signed_in');
  const saved = path.join(cli.home, 'saved-original.bin');
  assert.equal(await cli.run(['--install', install.origin, 'attachment_get', '--account', work, '--message', spec.message, '--part', spec.part, '--save', saved]), 0, cli.said.join(' '));
  const printed = JSON.parse(cli.printed.at(-1)!) as Answer;
  assert.equal(printed.result, 'file');
  assert.equal(await sha256Bytes(new Uint8Array(await readFile(saved))), spec.revision);
  // The usage names the owner-only file operation.
  assert.equal(await cli.run(['--help']), 0);
  assert.match(cli.said.at(-1)!, /attachment_get/);
  // The shared catalog names no fixture operation.
  assert.doesNotMatch(cli.said.at(-1)!, /fixture_attachment_read/);
});

test('the bound original is read through MCP and the named CLI bridge, and only by the designated agent', async () => {
  const mcp = await agentConnection(install, designated.token);
  const peerMcp = await agentConnection(install, peer.token);
  // One bridge folder keeps both agents, each by its own name: the production
  // command line keeps them, and the fixture entry serves them.
  const cli = commandLine(install, [...operationList, fixtureAttachmentReadOperation]);
  for (const one of [designated, peer]) {
    assert.equal(await cli.run(['--install', install.origin, 'mcp', '--token'], [one.token]), 0, cli.said.join(' '));
  }
  const bridge = await startBridge(cli.home, { bin: FIXTURE_BIN, args: ['--agent', designated.name] });
  const peerBridge = await startBridge(cli.home, { bin: FIXTURE_BIN, args: ['--agent', peer.name] });
  try {
    // `attachment_get` is still the person's alone, on both agent ways.
    for (const way of [mcp, peerMcp, bridge]) {
      assert.ok((await way.toolNames()).includes('attachment_get'));
      assert.equal((await way.call('attachment_get', { account: work, message: spec.message, part: spec.part })).result, 'not_allowed');
    }

    const input = { message: SOURCE, part: spec.part, revision: spec.revision };
    // Both catalogs list the fixture operation, and both read the exact
    // established original: the same bytes and metadata the fixture served.
    for (const way of [mcp, bridge]) {
      assert.ok((await way.toolNames()).includes('fixture_attachment_read'));
    }
    const throughMcp = await mcp.call('fixture_attachment_read', input);
    const throughCli = await bridge.call('fixture_attachment_read', input);
    for (const answer of [throughMcp, throughCli]) {
      assert.equal(answer.result, 'original');
      assert.deepEqual(
        [answer.encoding, answer.data, answer.size, answer.revision],
        ['base64url', spec.encoded, bytesOfLetters(spec.encoded).length, spec.revision],
      );
      assert.deepEqual(bytesOfLetters(String(answer.data)), bytesOfLetters(spec.encoded));
    }
    assert.deepEqual(throughCli, throughMcp);

    // The joined ordinary named command uses the same saved agent and catalog
    // through the Host, without opening the owner's session.
    const ordinary = async (agent: string): Promise<Answer> => {
      assert.equal(await cli.run([
        '--agent', agent, 'fixture_attachment_read', '--message', input.message,
        '--part', input.part, '--revision', input.revision,
      ]), 0, cli.said.join(' '));
      const answer: unknown = JSON.parse(cli.printed.at(-1)!);
      assert.ok(isAnswer(answer));
      return answer;
    };
    assert.deepEqual(await ordinary(designated.name), throughMcp);
    const ordinaryPeer = await ordinary(peer.name);
    assert.equal(ordinaryPeer.result, 'not_allowed');
    assert.equal(ordinaryPeer.data, undefined);

    // The same request with a wrong revision reads no bytes, on both ways.
    for (const way of [mcp, bridge]) {
      const stale = await way.call('fixture_attachment_read', { ...input, revision: '0'.repeat(64) });
      assert.equal(stale.result, 'stale_revision');
      assert.equal(stale.data, undefined);
    }

    // The catalog is the install's, so it is listed for every agent; the door
    // and the binding refuse any agent but the one it names, and return no bytes.
    for (const wrong of [peerMcp, peerBridge]) {
      const refused = await wrong.call('fixture_attachment_read', input);
      assert.equal(refused.result, 'not_allowed');
      assert.equal(refused.data, undefined);
    }

    // The person's own command line may see the operation in the fixture
    // catalog, and is refused the original too: it is the designated agent's.
    const personCli = commandLine(install, [...operationList, fixtureAttachmentReadOperation]);
    assert.equal(await personCli.run(['--help']), 0);
    assert.match(personCli.said.at(-1)!, /fixture_attachment_read/);
    assert.equal((await personCli.call('sign_in', { password })).result, 'signed_in');
    const asPerson = await personCli.call('fixture_attachment_read', input);
    assert.equal(asPerson.result, 'not_allowed');
    assert.equal(asPerson.data, undefined);
  } finally {
    await mcp.close();
    await peerMcp.close();
    await bridge.close();
    await peerBridge.close();
  }

  // The only provider reached was the inert pretend Gmail, for the two invented
  // messages and their conversations.
  const asked = (await (await install.fetch('/__test/gmail-requests')).json()) as string[];
  assert.ok(asked.length > 0);
  for (const url of asked) {
    const one = new URL(url);
    assert.equal(one.origin, 'https://gmail.googleapis.com');
    assert.ok([spec.message, spec.other, spec.thread, spec.other_thread].some((id) => one.pathname.includes(id)), url);
  }
});

test('an expired or absent binding refuses, and no original is kept anywhere', async () => {
  const mcp = await agentConnection(install, designated.token);
  const cli = commandLine(install);
  assert.equal(await cli.run(['--install', install.origin, 'mcp', '--token'], [designated.token]), 0, cli.said.join(' '));
  const bridge = await startBridge(cli.home, { bin: FIXTURE_BIN });
  const input = { message: SOURCE, part: spec.part, revision: spec.revision };
  try {
    // An expired scope gives no bytes, on both ways.
    await install.changeVars({ ATTACHMENT_FIXTURE: JSON.stringify({ ...scope, expires_at: '2000-01-01T00:00:00.000Z' }) });
    try {
      for (const way of [mcp, bridge]) {
        const expired = await way.call('fixture_attachment_read', input);
        assert.equal(expired.result, 'expired');
        assert.equal(expired.data, undefined);
      }
    } finally {
      await install.changeVars({ ATTACHMENT_FIXTURE: binding });
    }
    // Taking the binding away is the same as having none: the operation is still
    // listed, and refuses, on both ways.
    await install.changeVars({});
    for (const way of [mcp, bridge]) {
      const refused = await way.call('fixture_attachment_read', input);
      assert.equal(refused.result, 'not_allowed');
      assert.equal(refused.data, undefined);
    }
  } finally {
    await install.changeVars({ ATTACHMENT_FIXTURE: binding });
    await mcp.close();
    await bridge.close();
  }

  // No table holds the original's letters.
  const database = await install.database();
  const tables = (await database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'").all<{ name: string }>()).results.map((row) => row.name);
  for (const table of tables) {
    const rows = JSON.stringify((await database.prepare(`SELECT * FROM "${table}"`).all()).results);
    assert.equal(rows.includes(spec.encoded), false, table);
  }
});

test('the owner allows and revokes one exact original through the normal product catalog', async () => {
  await install.changeVars({});
  const grant = {
    account: work, message: spec.message, part: spec.part, agent: designated.id,
    expires_at: '2099-01-01T00:00:00.000Z', request_id: madeUp('allow-original'),
  };
  const opened = await person.call('attachment_allow', grant);
  assert.equal(opened.result, 'allowed');
  assert.deepEqual(await person.call('attachment_allow', grant), opened);
  const permission = opened.permission as { id: string; revision: string };
  assert.equal(permission.revision, spec.revision);
  assert.equal(opened.data, undefined);
  const named = commandLine(install);
  assert.equal(await named.run(['--install', install.origin, 'mcp', '--token'], [designated.token]), 0);
  const mcp = await agentConnection(install, designated.token);
  const peerMcp = await agentConnection(install, peer.token);
  try {
    assert.ok((await mcp.toolNames()).includes('attachment_read_allowed'));
    const listed = await mcp.call('attachment_permissions');
    assert.deepEqual(listed.permissions, [opened.permission]);
    assert.deepEqual((await peerMcp.call('attachment_permissions')).permissions, []);
    const request = { permission: permission.id };
    const throughMcp = await mcp.call('attachment_read_allowed', request);
    const throughPeer = await peerMcp.call('attachment_read_allowed', request);
    assert.equal(throughPeer.result, 'not_allowed');
    assert.equal(throughPeer.data, undefined);
    assert.equal(throughMcp.result, 'original');
    assert.equal(throughMcp.revision, spec.revision);
    assert.equal(throughMcp.data, spec.encoded);
    assert.equal((await mcp.call('attachment_revoke', { ...request, request_id: madeUp('revoke-as-agent') })).result, 'not_allowed');
    assert.equal(await named.run(['--agent', designated.name, 'attachment_read_allowed', '--permission', permission.id]), 0);
    assert.deepEqual(JSON.parse(named.printed.at(-1)!), throughMcp);

    assert.equal((await person.call('agent_set', { agent: designated.id, level: 'read' })).result, 'changed');
    const downgraded = await mcp.call('attachment_read_allowed', request);
    assert.equal(downgraded.result, 'not_allowed');
    assert.equal(downgraded.data, undefined);
    assert.equal((await person.call('agent_set', { agent: designated.id, level: 'prepare' })).result, 'changed');
    assert.deepEqual(await mcp.call('attachment_read_allowed', request), throughMcp);

    const database = await install.database();
    const kept = await database.prepare('SELECT * FROM attachment_permissions WHERE id = ?').bind(permission.id).all();
    assert.equal(JSON.stringify(kept.results).includes(spec.encoded), false);
    const before = await database.prepare('SELECT * FROM operations_requests').all();
    assert.equal(JSON.stringify(before.results).includes(spec.encoded), false);

    await database.prepare('UPDATE attachment_permissions SET revision = ? WHERE id = ?').bind('0'.repeat(64), permission.id).run();
    const stale = await mcp.call('attachment_read_allowed', request);
    assert.equal(stale.result, 'stale_revision');
    assert.equal(stale.data, undefined);
    await database.prepare('UPDATE attachment_permissions SET revision = ?, expires_at = ? WHERE id = ?')
      .bind(spec.revision, '2000-01-01T00:00:00.000Z', permission.id).run();
    assert.equal((await mcp.call('attachment_read_allowed', request)).result, 'expired');

    assert.equal(await person.call('attachment_revoke', { ...request, request_id: madeUp('revoke-original') }).then((answer) => answer.result), 'revoked');
    const revoked = await mcp.call('attachment_read_allowed', request);
    assert.equal(revoked.result, 'not_allowed');
    assert.equal(revoked.data, undefined);
    assert.deepEqual((await mcp.call('attachment_permissions')).permissions, []);
  } finally {
    await mcp.close();
    await peerMcp.close();
    await install.changeVars({ ATTACHMENT_FIXTURE: binding });
  }
});

test('the product attachment read withholds bytes when its grant is revoked before the file finishes', async (t) => {
  const files = await startInstall({ pretendGoogle: true, testEntry: 'modules/host/test/helpers/file-entry.ts' });
  t.after(() => files.close());
  const owner = screen(files);
  assert.equal((await owner.call('password_set', { code: files.setupCode, password: madeUp('password') })).result, 'set');
  await connect(files, owner, { label: 'Work', ...pretendSetup(madeUp('secret')) }, PRETEND_ACCOUNTS.work);
  const account = ((await owner.call('account_list')).accounts as { id: string }[])[0]!.id;
  const file = (await (await files.fetch('/__test/files')).json()) as {
    message: string; files: { ordinary: { part: string } };
  };
  const made = await owner.call('agent_create', { name: 'In-flight fixture reader', level: 'prepare' });
  assert.equal(made.result, 'created');
  const allowed = await owner.call('attachment_allow', {
    account, message: file.message, part: file.files.ordinary.part, agent: (made.agent as Agent).id,
    expires_at: '2099-01-01T00:00:00.000Z',
  });
  assert.equal(allowed.result, 'allowed');
  const permission = (allowed.permission as { id: string }).id;
  const mcp = await agentConnection(files, String(made.token));
  t.after(() => mcp.close());

  assert.equal((await files.fetch('/__test/hold-ordinary-file', { method: 'POST' })).status, 204);
  const pending = mcp.call('attachment_read_allowed', { permission });
  const settled = Promise.allSettled([pending]);
  try {
    assert.equal(await (await files.fetch('/__test/held-ordinary-file')).json(), true, 'the allowed file reached its tail');
    assert.equal((await owner.call('attachment_revoke', { permission })).result, 'revoked');
  } finally {
    await files.fetch('/__test/release-ordinary-file', { method: 'POST' });
    await settled;
  }
  const answer = await pending;
  assert.equal(answer.result, 'not_allowed');
  assert.equal(answer.data, undefined);
});
