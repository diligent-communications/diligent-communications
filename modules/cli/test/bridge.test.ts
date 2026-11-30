// The local bridge, `diligent mcp`, against a test install on this PC. The
// bridge runs as its own program, started by a real client of the agent
// protocol, as an agent starts it. Nothing here reaches beyond this PC.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/client/stdio';
import { ANY_OPERATION_RESULTS, isAnswer } from '../../../contracts/operation.ts';
import type { Answer } from '../../../contracts/operation.ts';
import type { Agent } from '../../../contracts/agent.ts';
import { REPOSITORY, newFolder, sendHere } from '../../host/test/helpers/local-install.ts';
import { toolList } from '../../mcp/src/tools.ts';
import { findOperation, operationList } from '../../operations/src/list.ts';
import { newAgent, sortAll } from '../../sorting/test/helpers/pretend-agent.ts';
import { startSortingInstall } from '../../sorting/test/helpers/sorting-install.ts';
import type { SortingInstall } from '../../sorting/test/helpers/sorting-install.ts';
import { MAILS } from '../../sources/test/helpers/pretend-mails.ts';
import { BRIDGE_FILE, CALL_WAIT_MS } from '../src/bridge.ts';
import { BRIDGE_COMMAND, run } from '../src/diligent.ts';
import type { Surroundings } from '../src/diligent.ts';

const BIN = path.join(REPOSITORY, 'modules/cli/src/bin.ts');

let it: SortingInstall;

before(async () => {
  it = await startSortingInstall();
});

after(async () => {
  await it?.close();
});

type Sent = { url: string; headers: Record<string, string> };

// The command line with what it asks, says, prints and sends kept for the
// test. `answer` is what is typed when it asks.
function watched(home: string, answer: string): { said: string[]; printed: string[]; sent: Sent[]; asked: string[]; run(args: string[]): Promise<number> } {
  const said: string[] = [];
  const printed: string[] = [];
  const sent: Sent[] = [];
  const asked: string[] = [];
  const surroundings = (args: string[]): Surroundings => ({
    args,
    home,
    ask: async (question) => {
      asked.push(question);
      return answer;
    },
    print: (text) => void printed.push(text),
    say: (text) => void said.push(text),
    fetch: (async (url: string, init: RequestInit) => {
      sent.push({ url, headers: { ...(init.headers as Record<string, string>) } });
      // Sent with redirects not followed, as every request a test sends is.
      return sendHere(url, init);
    }) as typeof fetch,
  });
  return { said, printed, sent, asked, run: (args) => run(surroundings(args)) };
}

type KeptFile = { agents: Record<string, { install: string; token: string }> };

async function keptAgents(home: string): Promise<KeptFile> {
  return JSON.parse(await readFile(path.join(home, BRIDGE_FILE), 'utf8')) as KeptFile;
}

// Keeps an agent's token for the bridge in a new home folder, as the person
// does with `diligent --install <address> mcp --token`.
async function homeWith(token: string): Promise<string> {
  const home = newFolder('bridge-home');
  const terminal = watched(home, token);
  assert.equal(await terminal.run(['--install', it.install.origin, 'mcp', '--token']), 0, terminal.said.join(' '));
  return home;
}

type Bridge = { call(operation: string, input?: Record<string, unknown>): Promise<Answer>; client: Client; stderr(): string; close(): Promise<void> };

// A real client of the agent protocol that starts the bridge as an agent
// does: the command and its arguments, with the bridge's folder in
// DILIGENT_HOME. What the bridge says on standard error is kept.
async function startBridge(home: string, args: string[] = []): Promise<Bridge> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [BIN, BRIDGE_COMMAND, ...args],
    env: { ...getDefaultEnvironment(), DILIGENT_HOME: home },
    stderr: 'pipe',
  });
  let said = '';
  transport.stderr?.on('data', (chunk) => (said += String(chunk)));
  const client = new Client({ name: 'test-agent', version: '1' });
  await client.connect(transport);
  return {
    client,
    async call(operation, input = {}) {
      const withId = findOperation(operation)?.request_id === true && input.request_id === undefined ? { ...input, request_id: crypto.randomUUID() } : input;
      const result = await client.callTool({ name: operation, arguments: withId });
      assert.ok(isAnswer(result.structuredContent), `Not an answer: ${JSON.stringify(result)}`);
      // The words an agent reads are the same answer.
      assert.deepEqual(JSON.parse((result.content as { text: string }[])[0]!.text), result.structuredContent);
      return result.structuredContent;
    },
    stderr: () => said,
    close: () => client.close(),
  };
}

// A listener on this PC's own address, for a test to see what is sent to it.
async function listener(reply: (seen: number) => { status: number; headers?: Record<string, string>; body?: string }): Promise<{ origin: string; heard: string[]; close(): Promise<void> }> {
  const heard: string[] = [];
  const server = createServer((request, response) => {
    heard.push(`${request.method} ${request.url} ${request.headers.authorization ?? ''}`);
    request.resume();
    request.on('end', () => {
      const { status, headers, body } = reply(heard.length);
      response.writeHead(status, { 'content-type': 'application/json', ...headers });
      response.end(body ?? '');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  return {
    origin: `http://127.0.0.1:${address.port}`,
    heard,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

test('the bridge keeps an agent token only once the install answers that it is an agent, and never sends the person\'s session', async () => {
  const home = newFolder('bridge-home');
  // The person's command line keeps its session in the same folder.
  const session = `dls_${'B'.repeat(43)}`;
  await writeFile(path.join(home, 'session.json'), JSON.stringify({ install: it.install.origin, session }));

  const terminal = watched(home, it.tokens.sorter);
  assert.equal(await terminal.run(['--install', it.install.origin, 'mcp', '--token']), 0);
  assert.deepEqual(terminal.asked, ['token: ']);
  // It printed what whoami returned, and nothing else.
  assert.equal(terminal.printed.length, 1);
  const answer = JSON.parse(terminal.printed[0]!) as Answer & { agent?: Agent };
  assert.equal(answer.result, 'agent');
  assert.equal(answer.agent?.name, 'sorter');
  // One request, to whoami, with the token and no cookie.
  assert.deepEqual(
    terminal.sent.map((one) => one.url),
    [`${it.install.origin}/api/whoami`],
  );
  assert.equal(terminal.sent[0]!.headers.authorization, `Bearer ${it.tokens.sorter}`);
  assert.equal('cookie' in terminal.sent[0]!.headers, false);
  assert.equal(JSON.stringify(terminal.sent).includes(session), false);
  // Kept under the agent's own name, with the address it was checked at.
  assert.deepEqual(await keptAgents(home), { agents: { sorter: { install: it.install.origin, token: it.tokens.sorter } } });
  if (process.platform !== 'win32') {
    assert.equal((await stat(path.join(home, BRIDGE_FILE))).mode & 0o077, 0);
  }
  // Nothing it printed or said holds the token.
  assert.equal([...terminal.printed, ...terminal.said].join('\n').includes(it.tokens.sorter), false);

  // A token the install does not know is not kept.
  const stranger = watched(home, `dla_${'A'.repeat(43)}`);
  assert.equal(await stranger.run(['--install', it.install.origin, 'mcp', '--token']), 1);
  assert.equal((JSON.parse(stranger.printed[0]!) as Answer).result, 'not_signed_in');
  assert.deepEqual(Object.keys((await keptAgents(home)).agents), ['sorter']);

  // What is not an agent token is sent nowhere.
  const typo = watched(home, 'not a token at all');
  assert.equal(await typo.run(['--install', it.install.origin, 'mcp', '--token']), 1);
  assert.deepEqual(typo.sent, []);
  assert.equal(typo.said.join(' ').includes('not a token at all'), false);
});

test('a token is never an argument of the bridge: given as one, nothing is sent and it is not said back', async () => {
  const home = newFolder('bridge-home');
  for (const args of [
    ['--install', it.install.origin, 'mcp', '--token', it.tokens.sorter],
    ['--install', it.install.origin, 'mcp', `--token=${it.tokens.sorter}`],
  ]) {
    const terminal = watched(home, '');
    assert.equal(await terminal.run(args), 1);
    assert.deepEqual(terminal.sent, []);
    assert.deepEqual(terminal.asked, []);
    assert.equal(terminal.said.join(' ').includes(it.tokens.sorter), false);
  }
  assert.deepEqual(await readdir(home), []);
});

test('the bridge sends a token only to the address it was kept with, and follows no redirect', async () => {
  // A plain http address that is not this PC's is refused before the token is asked for.
  const home = newFolder('bridge-home');
  const far = watched(home, it.tokens.sorter);
  assert.equal(await far.run(['--install', 'http://diligent.example', 'mcp', '--token']), 1);
  assert.deepEqual(far.asked, []);
  assert.deepEqual(far.sent, []);

  // Serving takes no address: the kept one is the only one.
  const kept = await homeWith(it.tokens.sorter);
  const other = watched(kept, '');
  assert.equal(await other.run(['--install', 'https://diligent.example', 'mcp']), 1);
  assert.deepEqual(other.sent, []);

  // A kept address that the bridge would not send a token to is refused.
  const edited = newFolder('bridge-home');
  await writeFile(path.join(edited, BRIDGE_FILE), JSON.stringify({ agents: { sorter: { install: 'http://diligent.example', token: it.tokens.sorter } } }));
  const refused = watched(edited, '');
  assert.equal(await refused.run(['mcp']), 1);
  assert.deepEqual(refused.sent, []);

  // An install that answers with a redirect is never followed.
  const elsewhere = await listener(() => ({ status: 200, body: JSON.stringify({ result: 'agent', description: 'x' }) }));
  const redirecting = await listener(() => ({ status: 307, headers: { location: `${elsewhere.origin}/api/whoami` } }));
  try {
    const home2 = newFolder('bridge-home');
    await writeFile(path.join(home2, BRIDGE_FILE), JSON.stringify({ agents: { sorter: { install: redirecting.origin, token: it.tokens.sorter } } }));
    const bridge = await startBridge(home2);
    try {
      assert.equal((await bridge.call('whoami')).result, 'unavailable');
    } finally {
      await bridge.close();
    }
    assert.equal(redirecting.heard.length, 1);
    assert.deepEqual(elsewhere.heard, []);
    const keeping = watched(newFolder('bridge-home'), it.tokens.sorter);
    assert.equal(await keeping.run(['--install', redirecting.origin, 'mcp', '--token']), 1);
    assert.deepEqual(elsewhere.heard, []);
  } finally {
    await elsewhere.close();
    await redirecting.close();
  }
});

test('an agent client through the bridge is offered the agent connection\'s own tools and gets the same answers', async () => {
  const bridge = await startBridge(await homeWith(it.tokens.second));
  try {
    const { tools } = await bridge.client.listTools();
    assert.deepEqual(
      tools.map(({ name, description, inputSchema, annotations }) => ({ name, description, inputSchema, annotations })),
      toolList().map(({ name, description, inputSchema, annotations }) => ({ name, description, inputSchema, annotations })),
    );
    const who = await bridge.call('whoami');
    assert.equal(who.result, 'agent');
    assert.equal((who.agent as Agent).name, 'second-sorter');
    for (const [operation, input] of [
      ['brief_list', {}],
      ['settings_get', {}],
      ['sort_status', {}],
      ['matter_edit', { matter: 'm1', version: 1, title: 'x' }],
      ['agent_list', {}],
      ['no_such_operation', {}],
      // A name that would make another address, were it put into one.
      ['../mcp', {}],
      ['whoami/../../mcp', {}],
    ] as const) {
      const through = await bridge.call(operation, input);
      const direct = await it.second.call(operation, input);
      assert.deepEqual(through, direct, operation);
    }

    // A sort run, through the bridge, from start to receipt.
    await it.notice(MAILS.slice(0, 4));
    const sorted = await sortAll(newAgent(), bridge);
    assert.equal(sorted.receipt?.complete, true);
    assert.equal(sorted.handed.length, 4);
    const history = await it.onScreen.call('activity_list', { limit: 20 });
    assert.ok((history.entries as { who: string }[]).some((entry) => entry.who === `agent:${(it.secondAgent as Agent).id}`));
    // While it served, the bridge said nothing of its own: no input, no answer, no token.
    assert.equal(bridge.stderr(), '');
  } finally {
    await bridge.close();
  }
});

test('a switched-off agent is answered switched_off through the bridge, and its token stays kept until it is forgotten', async () => {
  const home = await homeWith(it.tokens.reader);
  const id = (it.readerAgent as Agent).id;
  assert.equal((await it.onScreen.call('agent_set', { agent: id, on: false })).result, 'changed');
  try {
    const bridge = await startBridge(home, ['--agent', 'reader']);
    try {
      assert.equal((await bridge.call('whoami')).result, 'switched_off');
    } finally {
      await bridge.close();
    }
    assert.deepEqual(Object.keys((await keptAgents(home)).agents), ['reader']);
    const terminal = watched(home, '');
    assert.equal(await terminal.run(['mcp', '--forget', 'reader']), 0);
    assert.deepEqual((await keptAgents(home)).agents, {});
    assert.equal(await terminal.run(['mcp']), 1);
    assert.match(terminal.said.at(-1)!, /keeps no agent yet/);
  } finally {
    await it.onScreen.call('agent_set', { agent: id, on: true });
  }
});

test('an install that does not answer is unavailable through the bridge, and nothing more', async () => {
  const silent = await listener(() => ({ status: 200, body: 'not json' }));
  const port = new URL(silent.origin).port;
  await silent.close();
  const home = newFolder('bridge-home');
  await writeFile(path.join(home, BRIDGE_FILE), JSON.stringify({ agents: { sorter: { install: `http://127.0.0.1:${port}`, token: it.tokens.sorter } } }));
  const bridge = await startBridge(home);
  try {
    assert.deepEqual(await bridge.call('whoami'), { result: 'unavailable', description: ANY_OPERATION_RESULTS.unavailable });
    assert.equal(bridge.stderr(), '');
  } finally {
    await bridge.close();
  }
  assert.ok(CALL_WAIT_MS <= 30_000);
});

test('the bridge ends when standard input closes', async () => {
  const home = await homeWith(it.tokens.sorter);
  const child = spawn(process.execPath, [BIN, BRIDGE_COMMAND], { env: { ...getDefaultEnvironment(), DILIGENT_HOME: home } as unknown as NodeJS.ProcessEnv, stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '';
  const answered = new Promise<void>((resolve) => {
    child.stdout.on('data', (chunk) => {
      out += String(chunk);
      if (out.includes('"id":2')) {
        resolve();
      }
    });
  });
  const ended = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)));
  // One call to the install first, as an agent makes, so a connection to the
  // install is open when its input closes. Three lines of the protocol, by hand.
  const lines = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test-agent', version: '1' } } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'whoami', arguments: {} } },
  ];
  child.stdin.write(lines.map((line) => `${JSON.stringify(line)}\n`).join(''));
  await Promise.race([answered, new Promise((resolve) => setTimeout(resolve, 10_000))]);
  assert.match(out, /"result":"agent"/);
  // It ends by itself, with nothing ending it from outside. How long it takes
  // is not held to the 300 ms Claude Code waits on Windows: see Open.
  const closedAt = Date.now();
  child.stdin.end();
  const code = await Promise.race([ended, new Promise<'still running'>((resolve) => setTimeout(() => resolve('still running'), 10_000))]);
  if (code === 'still running') {
    child.kill();
  }
  assert.equal(code, 0);
  assert.ok(Date.now() - closedAt < 2_000, `it took ${Date.now() - closedAt} ms`);
  // Standard output held the protocol and nothing else: every line is a message of it.
  for (const line of out.split('\n').filter((one) => one !== '')) {
    assert.equal((JSON.parse(line) as { jsonrpc: string }).jsonrpc, '2.0');
  }
  assert.equal(out.includes(it.tokens.sorter), false);
});

test('mcp is the one command that is not an operation, and no operation has its name', () => {
  assert.equal(BRIDGE_COMMAND, 'mcp');
  assert.equal(operationList.some((operation) => operation.name === BRIDGE_COMMAND), false);
});

test('the bridge commands each recipe gives run as written, and the agent it starts is that recipe\'s own', async () => {
  for (const recipe of ['claude-code', 'codex', 'orca']) {
    const text = await readFile(path.join(REPOSITORY, 'guides', 'recipes', `${recipe}.md`), 'utf8');
    // The words after `bin.ts` in each command the recipe gives.
    const commands = Array.from(text.matchAll(/<repo>\/modules\/cli\/src\/bin\.ts((?: [^\s"`]+)+)/g), ([, rest]) => rest!.trim().split(' '));
    const named = commands.find((words) => words[0] === 'agent_create')!;
    const name = named[named.indexOf('--name') + 1]!;
    const made = await it.onScreen.call('agent_create', { name, level: named[named.indexOf('--level') + 1]! });
    assert.equal(made.result, 'created', recipe);

    const home = newFolder('bridge-home');
    // Keeping the token, as written, with the install's address in place of <address>.
    const keep = commands.find((words) => words.includes('--token'))!.map((word) => (word === '<address>' ? it.install.origin : word));
    const terminal = watched(home, String(made.token));
    assert.equal(await terminal.run(keep), 0, `${recipe}: ${terminal.said.join(' ')}`);

    // Starting the bridge, as the agent's own command starts it.
    const serve = commands.find((words) => words[0] === BRIDGE_COMMAND && words[1] === '--agent')!;
    assert.equal(serve[2], name, `${recipe} starts the bridge as the agent it made`);
    const bridge = await startBridge(home, serve.slice(1));
    try {
      const who = await bridge.call('whoami');
      assert.equal(who.result, 'agent', recipe);
      assert.equal((who.agent as Agent).name, name, recipe);
    } finally {
      await bridge.close();
    }

    // Forgetting, as written.
    const forget = commands.find((words) => words[0] === BRIDGE_COMMAND && words[1] === '--forget')!;
    assert.equal(await watched(home, '').run(forget), 0, recipe);
    assert.deepEqual((await keptAgents(home)).agents, {});
  }
});
