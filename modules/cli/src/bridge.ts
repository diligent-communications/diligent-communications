import { chmod, lstat, mkdir, open, readFile, realpath, rename, stat, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Server } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { ANY_OPERATION_RESULTS, isAnswer } from '../../../contracts/operation.ts';
import type { Answer, Operation } from '../../../contracts/operation.ts';
import { isAgentLevel } from '../../../contracts/who.ts';
import { OPERATION_PATH } from '../../host/src/addresses.ts';
import { toolList } from '../../mcp/src/tools.ts';
import { refusal } from '../../operations/src/door.ts';
import { findOperation, operationList } from '../../operations/src/list.ts';

// The local bridge, `diligent mcp`: an agent that starts a command, rather
// than holding a token, starts this. It keeps one agent sign-in per agent, in
// its own file in the command line's folder, and uses nothing else: never the
// person's session, never the password.

export const BRIDGE_FILE = 'agents.json';
const LOCK_FILE = 'agents.json.lock';

// How long one call to the install may take before it is answered
// `unavailable` (a proposal).
export const CALL_WAIT_MS = 30_000;

// How long a change to the bridge's file waits for another to finish, and
// after how long a lock left behind by a stopped program is taken over
// (proposals).
const LOCK_WAIT_MS = 10_000;
const LOCK_STALE_MS = 60_000;

// An agent token is `dla_` and 43 characters of base64url. Anything else is
// refused before it is sent anywhere.
const TOKEN_FORM = /^dla_[A-Za-z0-9_-]{43}$/;

// A name that can be written into a command as it is.
const PLAIN_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

// What the install's agent connection answers a request whose token it does
// not know, before it reads the request. The bridge answers the same.
export const NOT_AN_AGENT: Answer = refusal('not_signed_in', 'The agent connection needs an agent sign-in on every request.');

const UNAVAILABLE: Answer = { result: 'unavailable', description: ANY_OPERATION_RESULTS.unavailable };

export type KeptAgent = { name: string; install: string; token: string };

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
  // The operations the bridge serves. The running program gives none, so it
  // serves the operations list. A test may give its own, to put an operation
  // of its own beside the list's, as the install it calls may.
  operations?: readonly Operation[];
};

// A problem with the bridge's folder or file. Its words are the bridge's own.
class Refused extends Error {}

function missing(error: unknown): boolean {
  return (error as { code?: string }).code === 'ENOENT';
}

// The folder the bridge keeps tokens in must be this PC account's alone. On
// Windows that is a folder inside the account's own profile folder, which
// only that account can reach unless someone changed it. Elsewhere it is a
// folder this account owns that nobody else may read, write or enter. A
// folder the bridge would have to share is refused before any token is asked
// for or written.
// A path as the system holds it, with every part that exists read through
// the system's own long name and links, and the rest added as written. On
// Windows the same folder can be written with a short name, such as
// `RUNNER~1`, which only this makes the same as its long one.
async function realOf(target: string): Promise<string> {
  try {
    return await realpath(target);
  } catch (error) {
    const parent = path.dirname(target);
    if (!missing(error) || parent === target) {
      throw error;
    }
    return path.join(await realOf(parent), path.basename(target));
  }
}

export async function checkFolder(home: string): Promise<void> {
  const folder = path.resolve(home);
  if (process.platform === 'win32') {
    const inside = path.relative((await realOf(os.homedir())).toLowerCase(), (await realOf(folder)).toLowerCase());
    if (inside === '' || inside.startsWith('..') || path.isAbsolute(inside)) {
      throw new Refused("On Windows the bridge keeps tokens only in a folder inside this PC account's own profile folder. Set DILIGENT_HOME to one, or leave it unset.");
    }
  }
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const found = await lstat(folder);
  if (!found.isDirectory() || found.isSymbolicLink()) {
    throw new Refused('The bridge keeps tokens only in a real folder, not a link.');
  }
  if (process.platform !== 'win32') {
    if (found.uid !== process.getuid?.() || (found.mode & 0o077) !== 0) {
      throw new Refused('The bridge keeps tokens only in a folder this PC account owns and nobody else can reach. Nothing was kept or read.');
    }
  }
}

// The kept agents. A file that is not there is no agent. A file that is
// there and cannot be read, or is not what the bridge writes, is a problem,
// never an empty list, so no change is made on top of it.
async function readAgents(home: string): Promise<KeptAgent[]> {
  const file = path.join(path.resolve(home), BRIDGE_FILE);
  let text: string;
  try {
    const found = await lstat(file);
    if (!found.isFile()) {
      throw new Refused("The bridge's file is not a plain file. Nothing was changed.");
    }
    text = await readFile(file, 'utf8');
  } catch (error) {
    if (missing(error)) {
      return [];
    }
    throw error instanceof Refused ? error : new Refused("The bridge's file could not be read. Nothing was changed.");
  }
  let kept: unknown;
  try {
    kept = JSON.parse(text);
  } catch {
    throw new Refused("The bridge's file could not be read. Nothing was changed.");
  }
  const agents = (kept as { agents?: unknown } | null)?.agents;
  if (!Array.isArray(agents) || !agents.every((one) => typeof one?.name === 'string' && typeof one?.install === 'string' && typeof one?.token === 'string')) {
    throw new Refused("The bridge's file is not one the bridge wrote. Nothing was changed.");
  }
  return agents.map(({ name, install, token }) => ({ name, install, token }));
}

// Writes the whole list to a new file of this account's alone, then puts it
// in place of the old one in one step, so a reader sees one or the other.
async function writeAgents(home: string, agents: readonly KeptAgent[]): Promise<void> {
  const folder = path.resolve(home);
  const file = path.join(folder, BRIDGE_FILE);
  const fresh = path.join(folder, `${BRIDGE_FILE}.${crypto.randomUUID()}.new`);
  const handle = await open(fresh, 'wx', 0o600);
  try {
    await handle.writeFile(`${JSON.stringify({ agents }, null, 2)}\n`);
  } finally {
    await handle.close();
  }
  if (process.platform !== 'win32') {
    await chmod(fresh, 0o600);
  }
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(fresh, file);
      return;
    } catch (error) {
      // On Windows a file a reader holds open for a moment cannot be replaced.
      if (attempt >= 20) {
        await unlink(fresh).catch(() => {});
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
}

// One change to the kept list at a time, across every program on this PC
// that keeps or forgets: each waits for the lock file, reads the list as it
// is then, and writes it whole before letting go.
async function changeAgents<T>(home: string, change: (agents: KeptAgent[]) => { agents: KeptAgent[] | null; result: T }): Promise<T> {
  const lock = path.join(path.resolve(home), LOCK_FILE);
  const started = Date.now();
  for (;;) {
    try {
      await (await open(lock, 'wx', 0o600)).close();
      break;
    } catch (error) {
      const code = (error as { code?: string }).code;
      // On Windows, making the lock file can fail for a moment with EPERM
      // while another program closes or scans it. It is waited for as an
      // existing lock is, and a permission denial that stays is a failure.
      // Elsewhere EPERM is a real denial, so only EEXIST is waited for.
      if (code !== 'EEXIST' && !(code === 'EPERM' && process.platform === 'win32')) {
        throw error;
      }
      const held = await stat(lock).catch(() => null);
      if (held !== null && Date.now() - held.mtimeMs > LOCK_STALE_MS) {
        await unlink(lock).catch(() => {});
        continue;
      }
      if (Date.now() - started > LOCK_WAIT_MS) {
        throw new Refused("Another change to the bridge's file did not finish. Nothing was changed.");
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  try {
    const { agents, result } = change(await readAgents(home));
    if (agents !== null) {
      await writeAgents(home, agents);
    }
    return result;
  } finally {
    await unlink(lock).catch(() => {});
  }
}

type Called = { answer: Answer; ok: boolean } | undefined;

// One call to the install's operation address, with the agent's token. A
// redirect is an error, never followed, so the token goes to no other
// address. No answer, one that is not Diligent's, or one that holds the
// token itself, is `undefined`: the bridge never passes its own token on.
export async function callInstall(surroundings: Pick<BridgeSurroundings, 'fetch'>, agent: Pick<KeptAgent, 'install' | 'token'>, name: string, input: unknown): Promise<Called> {
  try {
    const response = await surroundings.fetch(`${agent.install}${OPERATION_PATH}${name}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${agent.token}` },
      body: JSON.stringify(input ?? {}),
      redirect: 'error',
      signal: AbortSignal.timeout(CALL_WAIT_MS),
    });
    const text = await response.text();
    if (text.includes(agent.token)) {
      return undefined;
    }
    const answer: unknown = JSON.parse(text);
    return isAnswer(answer) ? { answer, ok: response.ok } : undefined;
  } catch {
    return undefined;
  }
}

// What `whoami` says of an agent, when it says that and nothing odd.
function agentOf(called: Called): { id: string; name: string; level: string } | undefined {
  if (called === undefined || !called.ok || called.answer.result !== 'agent') {
    return undefined;
  }
  const agent = (called.answer as { agent?: unknown }).agent as Record<string, unknown> | undefined;
  const { id, name, level } = agent ?? {};
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(id) || typeof name !== 'string' || name.length === 0 || name.length > 64 || !isAgentLevel(level)) {
    return undefined;
  }
  return { id, name, level };
}

// `diligent --install <address> mcp --token`: asks for an agent's token, and
// keeps it for the bridge only once the install has answered that it is an
// agent's.
export async function keepToken(surroundings: BridgeSurroundings, install: string): Promise<number> {
  try {
    await checkFolder(surroundings.home);
  } catch (error) {
    surroundings.say(error instanceof Refused ? error.message : 'The bridge cannot use its folder. Nothing was kept.');
    return 1;
  }
  const token = (await surroundings.ask('token: ')).trim();
  if (token === '') {
    surroundings.say('Nothing was typed. Nothing was sent and nothing was kept.');
    return 1;
  }
  if (!TOKEN_FORM.test(token)) {
    surroundings.say('That is not an agent token. Nothing was sent and nothing was kept.');
    return 1;
  }
  const called = await callInstall(surroundings, { install, token }, 'whoami', {});
  const agent = agentOf(called);
  if (agent === undefined) {
    surroundings.say(
      called === undefined ? `The install at ${install} did not answer as Diligent does. Nothing was kept.` : 'The install did not answer that this is an agent. Nothing was kept.',
    );
    if (called !== undefined && called.answer.result !== 'agent') {
      // The refusal's name only: its words came from the install.
      surroundings.print(JSON.stringify({ result: called.answer.result }, null, 2));
    }
    return 1;
  }
  // It prints the fields it allows, and no others.
  surroundings.print(JSON.stringify({ result: 'agent', agent }, null, 2));
  let kept: 'kept' | 'replaced' | 'elsewhere';
  try {
    kept = await changeAgents(surroundings.home, (agents) => {
      const same = agents.find((one) => one.name === agent.name);
      if (same !== undefined && same.install !== install) {
        return { agents: null, result: 'elsewhere' as const };
      }
      const rest = agents.filter((one) => one.name !== agent.name);
      return { agents: [...rest, { name: agent.name, install, token }], result: same === undefined ? ('kept' as const) : ('replaced' as const) };
    });
  } catch (error) {
    surroundings.say(error instanceof Refused ? error.message : "The bridge's file could not be written. Nothing was kept.");
    return 1;
  }
  const plain = PLAIN_NAME.test(agent.name);
  if (kept === 'elsewhere') {
    surroundings.say(
      plain
        ? `The bridge already keeps an agent named ${agent.name} for another install. Nothing was kept. To replace it, forget it first: diligent mcp --forget ${agent.name}`
        : 'The bridge already keeps an agent of that name for another install. Nothing was kept. Forget that one first with mcp --forget.',
    );
    return 1;
  }
  surroundings.say(
    plain
      ? `${kept === 'replaced' ? 'Kept again' : 'Kept'} for the bridge as ${agent.name}. Start it with: diligent mcp --agent ${agent.name}`
      : `${kept === 'replaced' ? 'Kept again' : 'Kept'} for the bridge. Its name cannot be written into a command as it is: start it with --agent and the agent's name, quoted.`,
  );
  return 0;
}

// `diligent mcp --forget <name>`. A bridge already running keeps the token it
// read until it stops.
export async function forgetToken(surroundings: BridgeSurroundings, name: string): Promise<number> {
  let forgot: boolean;
  try {
    await checkFolder(surroundings.home);
    forgot = await changeAgents(surroundings.home, (agents) => {
      const rest = agents.filter((one) => one.name !== name);
      return rest.length === agents.length ? { agents: null, result: false } : { agents: rest, result: true };
    });
  } catch (error) {
    surroundings.say(error instanceof Refused ? error.message : "The bridge's file could not be written. Nothing was changed.");
    return 1;
  }
  surroundings.say(forgot ? 'The bridge no longer keeps that agent.' : 'The bridge keeps no agent of that name.');
  return forgot ? 0 : 1;
}

// Which kept agent to serve as: the one named, or the only one kept.
export async function chosenAgent(surroundings: BridgeSurroundings, name: string | undefined): Promise<KeptAgent | string> {
  let agents: KeptAgent[];
  try {
    await checkFolder(surroundings.home);
    agents = await readAgents(surroundings.home);
  } catch (error) {
    return error instanceof Refused ? error.message : "The bridge's file could not be read.";
  }
  if (name !== undefined) {
    const matching = agents.filter((one) => one.name === name);
    if (matching.length > 1) {
      return 'The bridge keeps more than one agent of that name. Forget all but one, then try again.';
    }
    return matching[0] ?? 'The bridge keeps no agent of that name. Keep one first with: diligent --install <address> mcp --token';
  }
  if (agents.length === 1) {
    return agents[0]!;
  }
  return agents.length === 0
    ? 'The bridge keeps no agent yet. Keep one first with: diligent --install <address> mcp --token'
    : 'The bridge keeps more than one agent. Name one with --agent.';
}

// One tool call, answered as the install's agent connection answers it for
// this token, whatever state the token is in. The bridge sends the
// install only what the agent connection would let reach it:
// - An operation that needs a level is sent to its address. An answer that no
//   one is signed in means the install does not know the token, and is the
//   agent connection's own refusal.
// - An operation that is the person's, which needs no sign-in, and a name that
//   is no operation, are never sent: the bridge asks `whoami`, a read, and
//   answers from that, as the agent connection and the door answer an agent.
export async function answerCall(surroundings: Pick<BridgeSurroundings, 'fetch'> & { operations?: readonly Operation[] }, agent: KeptAgent, name: string, input: unknown): Promise<Answer> {
  const operation = findOperation(name, surroundings.operations ?? operationList);
  if (operation !== undefined && operation.level !== 'none') {
    const called = await callInstall(surroundings, agent, name, input);
    if (called === undefined) {
      return UNAVAILABLE;
    }
    return called.answer.result === 'not_signed_in' ? NOT_AN_AGENT : called.answer;
  }
  const asked = await callInstall(surroundings, agent, 'whoami', {});
  if (asked === undefined) {
    return UNAVAILABLE;
  }
  if (asked.answer.result === 'not_signed_in') {
    return NOT_AN_AGENT;
  }
  if (asked.answer.result === 'switched_off') {
    return asked.answer;
  }
  if (agentOf(asked) === undefined) {
    return UNAVAILABLE;
  }
  return operation === undefined
    ? refusal('invalid_input', 'There is no operation with that name.')
    : refusal('not_allowed', `\`${name}\` is the person's.`);
}

// `diligent mcp`: speaks the agent protocol on standard input and output,
// with the protocol's own maintained server, until standard input closes.
// Its tools are the agent connection's own list.
export async function serve(surroundings: BridgeSurroundings, agent: KeptAgent): Promise<number> {
  const server = new Server({ name: 'diligent', version: '1' }, { capabilities: { tools: {} } });
  server.setRequestHandler('tools/list', () => ({ tools: toolList(surroundings.operations ?? operationList) }));
  server.setRequestHandler('tools/call', async (call) => {
    const answer = await answerCall(surroundings, agent, call.params.name, call.params.arguments ?? {});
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
