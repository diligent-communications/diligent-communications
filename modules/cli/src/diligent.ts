import { chmod, mkdir, open, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { FILE_FRAME_TYPE, REQUEST_ID_FIELD, bytesOfLetters, isAnswer, readFileFrame } from '../../../contracts/operation.ts';
import type { InputField, Operation } from '../../../contracts/operation.ts';
import { OPERATION_PATH, SESSION_COOKIE, THIS_PC } from '../../host/src/addresses.ts';
import { findOperation, operationList } from '../../operations/src/list.ts';
import { answerCall, callInstall, chosenAgent, forgetToken, keepToken, serve } from './bridge.ts';
import type { BridgeSurroundings } from './bridge.ts';

const SESSION_FILE = 'session.json';

// Everything the command line touches outside itself. The real ones are in
// bin.ts. A test hands in its own, so it never touches a real home folder.
export type Surroundings = {
  args: readonly string[];
  // The folder that holds the session file.
  home: string;
  // Asks for one secret without showing it.
  ask(question: string): Promise<string>;
  // Prints what the operation returned.
  print(text: string): void;
  // Says something of the command line's own.
  say(text: string): void;
  fetch: typeof fetch;
  // The agent protocol's way in and out for `diligent mcp`. Standard input
  // and output unless a test hands in its own.
  stdin?: NodeJS.ReadableStream;
  stdout?: NodeJS.WritableStream;
  // The operations the command line serves. The running program gives none,
  // so it serves the operations list. A test may give its own, to put an
  // operation of its own beside the list's, as the install it calls may.
  operations?: readonly Operation[];
};

// The one command that is not an operation: the local bridge an agent starts.
// No operation may have this name.
export const BRIDGE_COMMAND = 'mcp';

const VIEW_SESSION_HEADER = 'x-diligent-view-session';
type Kept = { install?: string; session?: string; view?: string };

async function readKept(home: string): Promise<Kept> {
  try {
    const kept: unknown = JSON.parse(await readFile(path.join(home, SESSION_FILE), 'utf8'));
    if (typeof kept !== 'object' || kept === null) {
      return {};
    }
    const { install, session, view } = kept as Record<string, unknown>;
    return {
      ...(typeof install === 'string' ? { install } : {}),
      ...(typeof session === 'string' ? { session } : {}),
      ...(typeof session === 'string' && typeof view === 'string' ? { view } : {}),
    };
  } catch {
    return {};
  }
}

// The session file is readable by this PC account only, where the system
// supports that.
async function writeKept(home: string, kept: Kept): Promise<void> {
  await mkdir(home, { recursive: true, mode: 0o700 });
  const file = path.join(home, SESSION_FILE);
  await writeFile(file, `${JSON.stringify(kept, null, 2)}\n`, { mode: 0o600 });
  await chmod(file, 0o600);
}

function usage(operations: readonly Operation[]): string {
  const lines = [
    'Usage: diligent [--install <address>] [--agent <name>] <operation> [--<input> <value> ...]',
    '',
    'A secret is never typed as an argument. Name it without a value, such as --code, and it is asked for.',
    '--agent <name> calls as the agent the bridge keeps under that name. Its token goes only to the install it was kept with.',
    'For call_add, --words-file <path> reads a local UTF-8 transcript instead of --words.',
    '',
    'An operation that hands over a file, such as attachment_get, saves it with --save <file>, a file not there yet. It is saved only when it came whole.',
    '',
    "The local bridge an agent starts, which keeps that agent's own sign-in:",
    "  diligent [--install <address>] mcp --token   Ask for an agent's token and keep it for the bridge.",
    '  diligent mcp [--agent <name>]                Speak the agent protocol on standard input and output, as that agent.',
    "  diligent mcp --forget <name>                 Stop keeping that agent's token.",
    '',
    'Operations:',
    ...operations.map((operation) => `  ${operation.name}  ${operation.meaning}`),
  ];
  return lines.join('\n');
}

function valueOf(field: InputField, text: string): unknown {
  if (field.kind === 'yes_no' && (text === 'true' || text === 'false')) {
    return text === 'true';
  }
  if (field.kind === 'count' && /^\d+$/.test(text)) {
    return Number(text);
  }
  return text;
}

// A selector before the command is distinct from an operation's agent input.
type Parsed = { install?: string; save?: string | null; operation?: string; given: Map<string, string | null>; selectedAgent?: string | null };

// The longest file frame read: a 25 MB file's letters and its answer, with room.
const FILE_FRAME_LIMIT = 36 * 1024 * 1024;

const NOT_AN_ADDRESS = '--install needs the address of the install, such as https://diligent.example or http://localhost:8787.';

// The address of an install: its scheme, name and port, and nothing after.
// A plain `http://` address is refused unless it is this PC's own, so a
// session or a typed password never travels where others can read it.
function addressOf(text: string): { address: string } | { refused: string } {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return { refused: NOT_AN_ADDRESS };
  }
  const plain = url.protocol === 'http:';
  if ((!plain && url.protocol !== 'https:') || url.username !== '' || url.password !== '' || url.pathname !== '/' || url.search !== '' || url.hash !== '') {
    return { refused: NOT_AN_ADDRESS };
  }
  if (plain && !THIS_PC.includes(url.hostname)) {
    return { refused: "A plain http:// address is refused unless it is this PC's own. Give the install's https:// address." };
  }
  return { address: url.origin };
}

function parse(args: readonly string[], operations: readonly Operation[]): Parsed | string {
  const parsed: Parsed = { given: new Map() };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (!arg.startsWith('--')) {
      if (parsed.operation !== undefined) {
        // Nothing typed on the line is said back: it could be a secret.
        return 'There is a word too many. A command is one operation, then its inputs as --name value.';
      }
      parsed.operation = arg;
      continue;
    }
    const [name, ...rest] = arg.slice(2).split('=');
    let value: string | null = rest.length > 0 ? rest.join('=') : null;
    const next = args[index + 1];
    if (value === null && next !== undefined && !next.startsWith('--') && (parsed.operation !== undefined || name === 'install' || name === 'agent')) {
      value = next;
      index += 1;
    }
    if (name === 'install') {
      if (value === null) {
        return NOT_AN_ADDRESS;
      }
      parsed.install = value;
    } else if (name === 'save' && parsed.operation !== undefined && findOperation(parsed.operation, operations)?.file === true) {
      // Where a file an operation hands over is saved. It is the command
      // line's own, so it is taken only after an operation that hands one over.
      parsed.save = value;
    } else if (name === 'agent' && parsed.operation === undefined) {
      if (parsed.selectedAgent !== undefined) return 'Name one agent with --agent.';
      parsed.selectedAgent = value;
    } else {
      if (name === 'agent' && parsed.given.has(name)) return 'Give --agent once after the command.';
      parsed.given.set(name!, value);
    }
  }
  return parsed;
}

// The input for one call. A secret is asked for, never taken from an argument.
async function inputFor(operation: Operation, given: Map<string, string | null>, surroundings: Surroundings): Promise<Record<string, unknown> | string> {
  const input: Record<string, unknown> = {};
  for (const [name, value] of given) {
    const field = operation.input[name];
    if (operation.name === 'call_add' && name === 'words-file') {
      if (value === null || given.has('words')) return 'Give either --words or --words-file <path>.';
      const words = await transcriptFile(value);
      if (words === null) return 'Choose a readable UTF-8 transcript file up to 20,000 characters.';
      input.words = words;
    } else if (name === REQUEST_ID_FIELD && operation.request_id && value !== null) {
      input[name] = value;
    } else if (field === undefined) {
      return `An input given is not one \`${operation.name}\` takes. Run diligent --help for the list.`;
    } else if (field.kind === 'text' && field.secret === true) {
      if (value !== null) {
        return `\`${name}\` is a secret. Name it without a value and it is asked for.`;
      }
    } else if (value === null) {
      return `--${name} needs a value.`;
    } else {
      input[name] = valueOf(field, value);
    }
  }
  for (const [name, field] of Object.entries(operation.input)) {
    if (field.kind === 'text' && field.secret === true && (field.required || given.has(name))) {
      input[name] = await surroundings.ask(`${name}: `);
    }
  }
  if (operation.request_id && input[REQUEST_ID_FIELD] === undefined) {
    input[REQUEST_ID_FIELD] = crypto.randomUUID();
  }
  return input;
}

async function transcriptFile(filename: string): Promise<string | null> {
  // A valid UTF-8 transcript takes at most three bytes per UTF-16 unit.
  // Leave room for the BOM and one byte to detect a file over the limit.
  const bytes = Buffer.alloc(60_004);
  try {
    const file = await open(filename, 'r');
    try {
      if (!(await file.stat()).isFile()) return null;
      let length = 0;
      while (length < bytes.length) {
        const { bytesRead } = await file.read(bytes, length, bytes.length - length, length);
        if (bytesRead === 0) {
          const words = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes.subarray(0, length)).replaceAll('\r\n', '\n');
          return words.length <= 20_000 ? words : null;
        }
        length += bytesRead;
      }
      return null;
    } finally {
      await file.close();
    }
  } catch {
    return null;
  }
}

// The session a response begins or ends, from its cookie. Nothing when the
// response leaves the session as it is.
function sessionChange(response: Response): { session: string | null } | undefined {
  for (const cookie of response.headers.getSetCookie()) {
    const [pair] = cookie.split(';');
    const [name, ...value] = (pair ?? '').split('=');
    if (name?.trim() === SESSION_COOKIE) {
      const session = value.join('=').trim();
      return { session: session === '' ? null : session };
    }
  }
  return undefined;
}

// Runs one command and returns the exit code: 0 when the install answered and
// the answer was printed, 1 when there is no answer to print.
export async function run(surroundings: Surroundings): Promise<number> {
  const operations = surroundings.operations ?? operationList;
  const parsed = parse(surroundings.args, operations);
  if (typeof parsed === 'string') {
    surroundings.say(parsed);
    return 1;
  }
  if (parsed.operation === undefined || parsed.given.has('help')) {
    surroundings.say(usage(operations));
    return parsed.operation === undefined && !parsed.given.has('help') ? 1 : 0;
  }
  if (parsed.operation === BRIDGE_COMMAND) {
    if (parsed.selectedAgent !== undefined) {
      if (parsed.given.has('agent')) {
        surroundings.say('Name one agent with --agent.');
        return 1;
      }
      parsed.given.set('agent', parsed.selectedAgent);
    }
    return bridge(parsed, surroundings);
  }
  const operation = findOperation(parsed.operation, operations);
  if (operation === undefined) {
    surroundings.say('There is no operation with that name. Run diligent --help for the list.');
    return 1;
  }
  // Resolve identity before reading the person's session. An operation with an
  // agent input keeps it after the command. Other operations accept a trailing
  // selector for compatibility.
  let name = parsed.selectedAgent;
  if (operation.input.agent === undefined && parsed.given.has('agent')) {
    if (name !== undefined) {
      surroundings.say('Name one agent with --agent.');
      return 1;
    }
    name = parsed.given.get('agent');
    parsed.given.delete('agent');
  }
  if (name !== undefined) {
    if (name === null || name === '') {
      surroundings.say('`--agent` needs the name of an agent the bridge keeps.');
      return 1;
    }
    return namedCall(name, parsed, surroundings, operation);
  }
  let kept = await readKept(surroundings.home);
  const where = parsed.install ?? kept.install;
  if (where === undefined) {
    surroundings.say('Say where the install is with --install <address>. It is remembered after that.');
    return 1;
  }
  const checked = addressOf(where);
  if ('refused' in checked) {
    surroundings.say(checked.refused);
    return 1;
  }
  const install = checked.address;
  // A session belongs to the address that issued it. When the address
  // changes the session is dropped, at once, and is never sent to the new
  // one. The new address is remembered only after it has answered as an
  // install does, so a mistyped one that fails is never the place a later
  // command sends a typed password.
  let remembered = kept;
  if (kept.install !== install) {
    if (kept.session !== undefined) {
      remembered = kept.install === undefined ? {} : { install: kept.install };
      await writeKept(surroundings.home, remembered);
    }
    kept = { install };
  }
  // A file is saved to a new file, named before anything is sent: one that is
  // already there is never written over.
  let saveTo: string | undefined;
  if (operation.file === true) {
    if (parsed.save === undefined || parsed.save === null) {
      surroundings.say(`\`${operation.name}\` hands over a file. Say where to save it with --save <file>.`);
      return 1;
    }
    saveTo = path.resolve(parsed.save);
    if (await exists(saveTo)) {
      surroundings.say('A file is already there. Nothing was asked for or saved; give a new name with --save.');
      return 1;
    }
  }
  const input = await inputFor(operation, parsed.given, surroundings);
  if (typeof input === 'string') {
    surroundings.say(input);
    return 1;
  }

  let response: Response;
  let answer: unknown;
  let file: Uint8Array | undefined;
  const cookie: Record<string, string> = kept.session === undefined ? {} : { cookie: `${SESSION_COOKIE}=${kept.session}` };
  const needsView = operation.name === 'sign_out' || operation.request_scope === 'sms_v2';
  try {
    if (needsView && kept.session !== undefined && kept.view === undefined) {
      const identity = await surroundings.fetch(`${install}${OPERATION_PATH}whoami`, {
        method: 'POST', headers: { ...cookie, 'content-type': 'application/json' }, body: '{}', redirect: 'error',
      });
      const who = await identity.json();
      const proof = identity.headers.get(VIEW_SESSION_HEADER);
      if (isAnswer(who) && who.result === 'you' && proof !== null) kept = { ...kept, view: proof };
    }
    response = await surroundings.fetch(`${install}${OPERATION_PATH}${operation.name}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...cookie,
        ...(needsView && kept.view !== undefined ? { [VIEW_SESSION_HEADER]: kept.view } : {}),
      },
      body: JSON.stringify(input),
      // A redirect would send the session and the input on to another
      // address. It is an error, never followed.
      redirect: 'error',
    });
    if (saveTo !== undefined && response.headers.get('content-type') === FILE_FRAME_TYPE) {
      // A file frame: whole, or no file at all. A frame that stopped short
      // or does not end in its answer was broken on its way, even when every
      // letter of the file came, so nothing of it is saved.
      const frame = response.status === 200 ? readFileFrame(await readAtMost(response, FILE_FRAME_LIMIT)) : null;
      if (frame === null) {
        surroundings.say('The file did not arrive whole, so nothing was saved. Ask for it again.');
        return 1;
      }
      answer = frame.answer;
      file = bytesOfLetters(frame.letters);
    } else {
      answer = await response.json();
    }
  } catch {
    if (saveTo !== undefined) {
      surroundings.say(`The install at ${install} did not answer whole, so nothing was saved.`);
      return 1;
    }
    surroundings.say(`The install at ${install} did not answer.`);
    return 1;
  }
  if (!isAnswer(answer)) {
    surroundings.say(`The install at ${install} did not answer as Diligent does.`);
    return 1;
  }

  // The session is kept on this PC and never printed. The password is not kept.
  const change = sessionChange(response);
  const next: Kept = { install };
  const session = change === undefined ? kept.session : (change.session ?? undefined);
  if (session !== undefined && answer.result !== 'not_signed_in' && answer.result !== 'signed_out') {
    next.session = session;
    if (session === kept.session) {
      const view = operation.name === 'whoami' && answer.result === 'you'
        ? response.headers.get(VIEW_SESSION_HEADER) : kept.view;
      if (view != null) next.view = view;
    }
  }
  if (next.install !== remembered.install || next.session !== remembered.session || next.view !== remembered.view) {
    const current = await readKept(surroundings.home);
    if (current.install === remembered.install && current.session === remembered.session) {
      await writeKept(surroundings.home, next);
    }
  }

  if (saveTo !== undefined && file !== undefined) {
    try {
      // `wx`: made new, never written over, even by one made since the check.
      await writeFile(saveTo, file, { flag: 'wx' });
    } catch {
      surroundings.say('The file came whole but could not be saved there. Nothing was written over.');
      return 1;
    }
    surroundings.say(`The file was saved, ${file.byteLength} bytes.`);
  }

  // It prints what the operation returned and adds nothing of its own.
  surroundings.print(JSON.stringify(answer, null, 2));
  return 0;
}

async function exists(file: string): Promise<boolean> {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
}

// A response's whole body, or an error when it is longer than `limit` or
// stops before the length it declared.
async function readAtMost(response: Response, limit: number): Promise<Uint8Array> {
  if (response.body === null) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > limit) {
      await reader.cancel().catch(() => undefined);
      throw new Error('The answer is too long.');
    }
    chunks.push(value);
  }
  const whole = new Uint8Array(length);
  let at = 0;
  for (const chunk of chunks) {
    whole.set(chunk, at);
    at += chunk.byteLength;
  }
  return whole;
}

// One operation called as a named agent the bridge keeps: the same kept
// identity, the same operation inputs and the same Host authorization as the
// bridge. Its token is sent only to the address it was kept with, and the
// person's session is never read, written or sent.
async function namedCall(name: string, parsed: Parsed, surroundings: Surroundings, operation: Operation): Promise<number> {
  const around: BridgeSurroundings = surroundings;
  if (operation.file === true && parsed.save !== undefined) {
    surroundings.say(`\`${operation.name}\` hands a file to the person only. A named agent does not save one.`);
    return 1;
  }
  const agent = await chosenAgent(around, name);
  if (typeof agent === 'string') {
    surroundings.say(agent);
    return 1;
  }
  // The address kept with the agent is the only one its token goes to.
  const checked = addressOf(agent.install);
  if ('refused' in checked || checked.address !== agent.install) {
    surroundings.say('The address kept with that agent is not one the command line sends a token to. Keep it again with --token.');
    return 1;
  }
  if (parsed.install !== undefined) {
    const given = addressOf(parsed.install);
    if ('refused' in given) {
      surroundings.say(given.refused);
      return 1;
    }
    if (given.address !== agent.install) {
      surroundings.say('The agent named was kept for another install. Its token is sent only to the address it was kept with.');
      return 1;
    }
  }
  // An operation at the person's level is refused by the install itself, so a
  // secret is never asked for it. A secret typed as an argument is still
  // refused first, as for any operation, and is never sent.
  const personOnly = operation.level === 'none' || operation.level === 'you';
  if (personOnly) {
    for (const [field, value] of parsed.given) {
      const spec = operation.input[field];
      if (spec?.kind === 'text' && spec.secret === true && value !== null) {
        surroundings.say(`\`${field}\` is a secret. Name it without a value and it is asked for.`);
        return 1;
      }
    }
  }
  if (operation.level === 'none') {
    // An operation that needs no sign-in would run for a token the install
    // does not know. The bridge checks the agent first; this does the same.
    const answer = await answerCall(around, agent, operation.name, {});
    surroundings.print(JSON.stringify(answer, null, 2));
    // `unavailable` is no answer from the install, so it ends as one.
    return answer.result === 'unavailable' ? 1 : 0;
  }
  const input = operation.level === 'you' ? {} : await inputFor(operation, parsed.given, surroundings);
  if (typeof input === 'string') {
    surroundings.say(input);
    return 1;
  }
  const called = await callInstall(around, agent, operation.name, input);
  if (called === undefined) {
    surroundings.say(`The install at ${agent.install} did not answer as Diligent does.`);
    return 1;
  }
  surroundings.print(JSON.stringify(called.answer, null, 2));
  return 0;
}

// `diligent mcp`, with `--token`, `--forget <name>`, or `--agent <name>`.
// It never reads or sends the person's session.
async function bridge(parsed: Parsed, surroundings: Surroundings): Promise<number> {
  const allowed = new Set(['token', 'agent', 'forget']);
  for (const [name, value] of parsed.given) {
    if (!allowed.has(name)) {
      surroundings.say('`mcp` takes --token, --agent <name> or --forget <name>. Run diligent --help.');
      return 1;
    }
    if (name === 'token' && value !== null) {
      surroundings.say('`token` is a secret. Name it without a value and it is asked for.');
      return 1;
    }
    if (name !== 'token' && value === null) {
      surroundings.say(`--${name} needs a value.`);
      return 1;
    }
  }
  if (parsed.given.size > 1) {
    surroundings.say('`mcp` takes one of --token, --agent <name> or --forget <name>.');
    return 1;
  }
  const around: BridgeSurroundings = surroundings;
  if (parsed.given.has('forget')) {
    return forgetToken(around, parsed.given.get('forget')!);
  }
  if (parsed.given.has('token')) {
    // The address is always given here, never taken from the session file,
    // so a token is kept for the install the person named and no other.
    const where = parsed.install;
    if (where === undefined) {
      surroundings.say('Say which install this agent is for with --install <address>. Nothing was asked for or kept.');
      return 1;
    }
    const checked = addressOf(where);
    if ('refused' in checked) {
      surroundings.say(checked.refused);
      return 1;
    }
    return keepToken(around, checked.address);
  }
  if (parsed.install !== undefined) {
    surroundings.say("The bridge sends each agent's token only to the address it was kept with. Give --install with --token.");
    return 1;
  }
  const agent = await chosenAgent(around, parsed.given.get('agent') ?? undefined);
  if (typeof agent === 'string') {
    surroundings.say(agent);
    return 1;
  }
  // The address is checked again, as it was when the token was kept.
  const checked = addressOf(agent.install);
  if ('refused' in checked || checked.address !== agent.install) {
    surroundings.say('The address kept with that agent is not one the bridge sends a token to. Keep it again with --token.');
    return 1;
  }
  return serve(around, agent);
}
