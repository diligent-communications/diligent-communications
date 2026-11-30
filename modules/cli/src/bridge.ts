import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Server } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { ANY_OPERATION_RESULTS, isAnswer } from '../../../contracts/operation.ts';
import type { Answer } from '../../../contracts/operation.ts';
import { OPERATION_PATH } from '../../host/src/addresses.ts';
import { toolList } from '../../mcp/src/tools.ts';
import { refusal } from '../../operations/src/door.ts';
import { findOperation } from '../../operations/src/list.ts';

// The local bridge, `diligent mcp`: an agent that starts a command, rather
// than holding a token, starts this. It keeps one agent sign-in per agent, in
// its own file in the command line's folder, and uses nothing else: never the
// person's session, never the password.

export const BRIDGE_FILE = 'agents.json';

// How long one call to the install may take before it is answered
// `unavailable` (a proposal).
export const CALL_WAIT_MS = 30_000;

// An agent token is `dla_` and 43 characters of base64url. Anything else is
// refused before it is sent anywhere.
const TOKEN_FORM = /^dla_[A-Za-z0-9_-]{43}$/;

type KeptAgent = { install: string; token: string };
type Kept = Record<string, KeptAgent>;

export type BridgeSurroundings = {
  home: string;
  ask(question: string): Promise<string>;
  print(text: string): void;
  say(text: string): void;
  fetch: typeof fetch;
  // The protocol's own way in and out. The real ones are standard input and
  // output; a test may hand in its own.
  stdin?: NodeJS.ReadableStream;
  stdout?: NodeJS.WritableStream;
};

async function readAgents(home: string): Promise<Kept> {
  let kept: unknown;
  try {
    kept = JSON.parse(await readFile(path.join(home, BRIDGE_FILE), 'utf8'));
  } catch {
    return {};
  }
  const agents = (kept as { agents?: unknown } | null)?.agents;
  if (typeof agents !== 'object' || agents === null) {
    return {};
  }
  const result: Kept = {};
  for (const [name, value] of Object.entries(agents as Record<string, unknown>)) {
    const { install, token } = (value ?? {}) as Record<string, unknown>;
    if (typeof install === 'string' && typeof token === 'string') {
      result[name] = { install, token };
    }
  }
  return result;
}

// The bridge file is readable by this PC account only, where the system
// supports that, as the session file is.
async function writeAgents(home: string, agents: Kept): Promise<void> {
  await mkdir(home, { recursive: true, mode: 0o700 });
  const file = path.join(home, BRIDGE_FILE);
  await writeFile(file, `${JSON.stringify({ agents }, null, 2)}\n`, { mode: 0o600 });
  await chmod(file, 0o600);
}

// One call to the install's operation address, with the agent's token. A
// redirect is an error, never followed, so the token goes to no other
// address. No answer, or one that is not Diligent's, is `undefined`.
async function callInstall(surroundings: Pick<BridgeSurroundings, 'fetch'>, agent: KeptAgent, name: string, input: unknown): Promise<Answer | undefined> {
  try {
    const response = await surroundings.fetch(`${agent.install}${OPERATION_PATH}${name}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${agent.token}` },
      body: JSON.stringify(input ?? {}),
      redirect: 'error',
      signal: AbortSignal.timeout(CALL_WAIT_MS),
    });
    const answer: unknown = await response.json();
    return isAnswer(answer) ? answer : undefined;
  } catch {
    return undefined;
  }
}

const UNAVAILABLE: Answer = { result: 'unavailable', description: ANY_OPERATION_RESULTS.unavailable };

// `diligent mcp --token`: asks for an agent's token, and keeps it for the
// bridge only once the install has answered that it is an agent's.
export async function keepToken(surroundings: BridgeSurroundings, install: string): Promise<number> {
  const token = (await surroundings.ask('token: ')).trim();
  if (!TOKEN_FORM.test(token)) {
    surroundings.say('That is not an agent token. Nothing was sent and nothing was kept.');
    return 1;
  }
  const answer = await callInstall(surroundings, { install, token }, 'whoami', {});
  if (answer === undefined) {
    surroundings.say(`The install at ${install} did not answer as Diligent does. Nothing was kept.`);
    return 1;
  }
  // It prints what the operation returned and adds nothing of its own.
  surroundings.print(JSON.stringify(answer, null, 2));
  const name = (answer as { agent?: { name?: unknown } }).agent?.name;
  if (answer.result !== 'agent' || typeof name !== 'string') {
    surroundings.say('The install did not answer that this is an agent. Nothing was kept.');
    return 1;
  }
  const agents = await readAgents(surroundings.home);
  agents[name] = { install, token };
  await writeAgents(surroundings.home, agents);
  surroundings.say(`Kept for the bridge as ${name}. Start it with: diligent mcp --agent ${name}`);
  return 0;
}

// `diligent mcp --forget <name>`.
export async function forgetToken(surroundings: BridgeSurroundings, name: string): Promise<number> {
  const agents = await readAgents(surroundings.home);
  if (!Object.hasOwn(agents, name)) {
    surroundings.say('The bridge keeps no agent of that name.');
    return 1;
  }
  delete agents[name];
  await writeAgents(surroundings.home, agents);
  surroundings.say(`The bridge no longer keeps ${name}.`);
  return 0;
}

// Which kept agent to serve as: the one named, or the only one kept.
export async function chosenAgent(surroundings: BridgeSurroundings, name: string | undefined): Promise<KeptAgent | string> {
  const agents = await readAgents(surroundings.home);
  const names = Object.keys(agents);
  if (name !== undefined) {
    return Object.hasOwn(agents, name) ? agents[name]! : 'The bridge keeps no agent of that name. Keep one first with: diligent mcp --token';
  }
  if (names.length === 1) {
    return agents[names[0]!]!;
  }
  return names.length === 0
    ? 'The bridge keeps no agent yet. Keep one first with: diligent --install <address> mcp --token'
    : `The bridge keeps more than one agent. Name one with --agent: ${names.join(', ')}`;
}

// `diligent mcp`: speaks the agent protocol on standard input and output,
// with the protocol's own maintained server, until standard input closes.
// Its tools are the agent connection's own list. Each call goes to the
// install, as this agent, and its answer comes back unchanged.
export async function serve(surroundings: BridgeSurroundings, agent: KeptAgent): Promise<number> {
  const server = new Server({ name: 'diligent', version: '1' }, { capabilities: { tools: {} } });
  server.setRequestHandler('tools/list', () => ({ tools: toolList() }));
  server.setRequestHandler('tools/call', async (call) => {
    const name = call.params.name;
    // Only an operation's own name becomes part of an address. Any other is
    // answered as the install answers a name it does not know.
    const answer =
      findOperation(name) === undefined
        ? refusal('invalid_input', 'There is no operation with that name.')
        : ((await callInstall(surroundings, agent, name, call.params.arguments ?? {})) ?? UNAVAILABLE);
    return server.projectCallToolResult({ content: [{ type: 'text', text: JSON.stringify(answer) }], structuredContent: answer }, undefined);
  });
  const transport = new StdioServerTransport(surroundings.stdin as never, surroundings.stdout as never);
  const closed = new Promise<void>((resolve) => {
    server.onclose = () => resolve();
  });
  await server.connect(transport);
  await closed;
  return 0;
}
