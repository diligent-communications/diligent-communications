// The three ways in, as a test uses them. Each one goes through the real
// thing: the screen's own request code, the command line's own program, and a
// real client of the agent protocol, in either of the protocol's two forms.
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { isAnswer } from '../../../../contracts/operation.ts';
import type { Answer, Operation } from '../../../../contracts/operation.ts';
import { run } from '../../../cli/src/diligent.ts';
import { AGENT_CONNECTION_PATH } from '../../../mcp/src/address.ts';
import { findOperation, operationList } from '../../../operations/src/list.ts';
import { newFolder, sendHere } from './local-install.ts';
import type { Install } from './local-install.ts';

type Input = Record<string, unknown>;

// What a way in needs from an install: where it is, and how to reach it.
export type Reachable = Pick<Install, 'origin' | 'fetch'>;

export type Way = { call(operation: string, input?: Input): Promise<Answer> };

type ScreenScript = { requestFor(operation: string, input: Input): { path: string; init: RequestInit } };

const screenScript: Promise<ScreenScript> = import(new URL('../../../app/public/app.js', import.meta.url).href);

function withRequestId(operation: string, input: Input, operations: readonly Operation[] = operationList): Input {
  return findOperation(operation, operations)?.request_id === true && input.request_id === undefined
    ? { ...input, request_id: crypto.randomUUID() }
    : input;
}

async function answerOf(response: Response): Promise<Answer> {
  const answer: unknown = await response.json();
  if (!isAnswer(answer)) {
    throw new Error(`Not an answer: ${JSON.stringify(answer)}`);
  }
  return answer;
}

export type Screen = Way & {
  // The cookies the browser would hold, by name.
  cookies: Map<string, string>;
  // Each Set-Cookie header the install sent, as sent.
  setCookies: string[];
};

// The screen: the page's own request code, plus what a browser adds by itself
// to a request from the install's own page: its origin and its cookies.
// A test can give the same request an agent sign-in as a bearer.
export function screen(install: Reachable, token?: string): Screen {
  const cookies = new Map<string, string>();
  const setCookies: string[] = [];
  let view: string | null = null;
  return {
    cookies,
    setCookies,
    async call(operation, input = {}) {
      if (token === undefined && cookies.size > 0 && view === null &&
          (operation === 'sign_out' || findOperation(operation)?.request_scope === 'sms_v2')) {
        await this.call('whoami');
      }
      const { requestFor } = await screenScript;
      const { path, init } = requestFor(operation, withRequestId(operation, input));
      const response = await install.fetch(path, {
        ...init,
        headers: {
          ...(init.headers as Record<string, string>),
          origin: install.origin,
          'sec-fetch-site': 'same-origin',
          ...(view === null || (operation !== 'sign_out' && findOperation(operation)?.request_scope !== 'sms_v2')
            ? {} : { 'x-diligent-view-session': view }),
          ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
          ...(cookies.size === 0 ? {} : { cookie: Array.from(cookies, ([name, value]) => `${name}=${value}`).join('; ') }),
        },
      });
      if (operation === 'whoami') view = response.headers.get('x-diligent-view-session');
      for (const header of response.headers.getSetCookie()) {
        view = null;
        setCookies.push(header);
        const [pair, ...attributes] = header.split(';').map((part) => part.trim());
        const [name, ...value] = (pair ?? '').split('=');
        if (attributes.some((attribute) => attribute.toLowerCase() === 'max-age=0')) {
          cookies.delete(name!);
        } else {
          cookies.set(name!, value.join('='));
        }
      }
      return answerOf(response);
    },
  };
}

export type CommandLine = Way & {
  // The folder that holds this command line's session file.
  home: string;
  // Everything the command line printed, and everything it said itself.
  printed: string[];
  said: string[];
  // Runs the program with these arguments and secrets and returns its exit code.
  run(args: string[], secrets?: string[]): Promise<number>;
};

// The command line: the real program, with its session file in a folder
// inside the test folder. A secret input is asked for, never an argument.
// `operations` is the catalog it serves: the shared one unless a test gives
// its own, as the install it calls may be given the same one.
export function commandLine(install: Reachable, operations: readonly Operation[] = operationList): CommandLine {
  const home = newFolder('command-line-home');
  const printed: string[] = [];
  const said: string[] = [];
  const way: CommandLine = {
    home,
    printed,
    said,
    async run(args, secrets = []) {
      const waiting = [...secrets];
      return run({
        args,
        home,
        ask: async () => waiting.shift() ?? '',
        print: (text) => void printed.push(text),
        say: (text) => void said.push(text),
        // A redirect is never followed.
        fetch: sendHere,
        operations,
      });
    },
    async call(operation, input = {}) {
      const described = findOperation(operation, operations);
      const args = ['--install', install.origin, operation];
      const secrets: string[] = [];
      // Secrets are asked for in the order the operation lists them.
      for (const [name, field] of Object.entries(described?.input ?? {})) {
        if (field.kind === 'text' && field.secret === true && input[name] !== undefined) {
          secrets.push(String(input[name]));
          if (!field.required) {
            args.push(`--${name}`);
          }
        }
      }
      for (const [name, value] of Object.entries(input)) {
        const field = described?.input[name];
        if (!(field?.kind === 'text' && field.secret === true)) {
          args.push(`--${name}`, String(value));
        }
      }
      const before = printed.length;
      const code = await way.run(args, secrets);
      if (code !== 0 || printed.length !== before + 1) {
        throw new Error(`The command line gave no answer: ${said.join(' ')}`);
      }
      const answer: unknown = JSON.parse(printed[before]!);
      if (!isAnswer(answer)) {
        throw new Error(`Not an answer: ${printed[before]}`);
      }
      return answer;
    },
  };
  return way;
}

export type AgentConnection = Way & {
  toolNames(): Promise<string[]>;
  close(): Promise<void>;
};

// The agent protocol has two forms, and the pinned handler runs each on its
// own path. The older one begins with a handshake. In the newer one, protocol
// revision 2026-07-28, every request says which revision it is in, in its
// body and in its headers. The pinned client speaks the older form unless it
// is told to use the newer.
export type Form = 'older' | 'newer';
export const NEWER_FORM = '2026-07-28';
const ENVELOPE = {
  'io.modelcontextprotocol/protocolVersion': NEWER_FORM,
  'io.modelcontextprotocol/clientInfo': { name: 'test-agent', version: '1' },
  'io.modelcontextprotocol/clientCapabilities': {},
};

// A real client of the agent protocol that speaks one form and no other.
export function agentClient(form: Form): Client {
  return new Client({ name: 'test-agent', version: '1' }, form === 'newer' ? { versionNegotiation: { mode: { pin: NEWER_FORM } } } : {});
}

// One tool call in the newer form, built by hand: the body and the headers
// that go with it.
export function newerCall(id: number, name: string, input: Input): { body: string; headers: Record<string, string> } {
  return {
    body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: input, _meta: ENVELOPE } }),
    headers: { 'mcp-protocol-version': NEWER_FORM, 'mcp-method': 'tools/call', 'mcp-name': name },
  };
}

// Whether a request is in the newer form: its body and its headers both say so.
export function isNewerForm(sent: { body: string; headers: Record<string, string> }): boolean {
  const body = JSON.parse(sent.body) as { params?: { _meta?: Record<string, unknown> } };
  const inBody = body.params?._meta?.['io.modelcontextprotocol/protocolVersion'] === NEWER_FORM;
  const inHeaders = sent.headers['mcp-protocol-version'] === NEWER_FORM && sent.headers['mcp-method'] !== undefined;
  if (inBody !== inHeaders) {
    throw new Error('The request is half in one form and half in the other.');
  }
  return inBody;
}

// The agent connection: a real client of the agent protocol, presenting the
// agent's token on every request.
export async function agentConnection(install: Reachable, token: string, form: Form = 'older'): Promise<AgentConnection> {
  const client = agentClient(form);
  const transport = new StreamableHTTPClientTransport(new URL(AGENT_CONNECTION_PATH, install.origin), {
    authProvider: { token: async () => token },
    // A redirect is never followed.
    fetch: sendHere,
    requestInit: { redirect: 'manual' },
  });
  await client.connect(transport);
  if ((client.getNegotiatedProtocolVersion() === NEWER_FORM) !== (form === 'newer')) {
    await client.close();
    throw new Error(`The client did not connect in the ${form} form.`);
  }
  return {
    async call(operation, input = {}) {
      const result = await client.callTool({ name: operation, arguments: withRequestId(operation, input) });
      if (!isAnswer(result.structuredContent)) {
        throw new Error(`Not an answer: ${JSON.stringify(result)}`);
      }
      return result.structuredContent;
    },
    async toolNames() {
      return (await client.listTools()).tools.map((tool) => tool.name);
    },
    close: () => client.close(),
  };
}

// A plain call to an operation's address, for a caller that is none of the
// three: a stranger, another site's page, or an agent's token sent directly.
export async function post(install: Reachable, operation: string, input: unknown, headers: Record<string, string> = {}): Promise<{ status: number; answer: Answer; response: Response }> {
  const response = await install.fetch(`/api/${operation}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(input),
  });
  return { status: response.status, answer: await answerOf(response), response };
}
