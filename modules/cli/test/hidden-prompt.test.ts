// Deterministic unit and subprocess checks for the hidden secret prompt
// (`modules/cli/src/bin.ts`) and empty-input reporting in `mcp --token`.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { REPOSITORY, newFolder, sendHere } from '../../host/test/helpers/local-install.ts';
import { BRIDGE_FILE } from '../src/bridge.ts';
import { createAsk } from '../src/bin.ts';
import type { PromptInput } from '../src/bin.ts';
import { run } from '../src/diligent.ts';

const BIN = path.join(REPOSITORY, 'modules/cli/src/bin.ts');

// A synthetic token of the exact agent-token form (`dla_` + 43 base64url chars).
function syntheticToken(seed = 'A'): string {
  return `dla_${seed.repeat(43)}`;
}

type FakeTty = {
  stream: PromptInput;
  rawModes: boolean[];
  resumed: number;
  paused: number;
  stderr: string[];
  pushChunk(text: string | Buffer): void;
  endStream(): void;
  destroyStream(error?: Error): void;
  ask(question?: string): Promise<string>;
};

function makeFakeTty(options?: { throwOnRestoreRawMode?: boolean }): FakeTty {
  const pass = new PassThrough();
  const rawModes: boolean[] = [];
  let resumed = 0;
  let paused = 0;
  const stderr: string[] = [];
  const origResume = pass.resume.bind(pass);
  const origPause = pass.pause.bind(pass);
  const stream: PromptInput = Object.assign(pass, {
    isTTY: true,
    setRawMode(mode: boolean): void {
      rawModes.push(mode);
      if (!mode && options?.throwOnRestoreRawMode === true) {
        throw new Error('EBADF: tty closed');
      }
    },
    resume(): PassThrough {
      resumed += 1;
      return origResume();
    },
    pause(): PassThrough {
      paused += 1;
      return origPause();
    },
  });
  const askFn = createAsk(stream, { write: (chunk: string) => void stderr.push(chunk) });
  return {
    stream,
    rawModes,
    get resumed() {
      return resumed;
    },
    get paused() {
      return paused;
    },
    stderr,
    pushChunk(text: string | Buffer) {
      pass.write(typeof text === 'string' ? Buffer.from(text, 'utf8') : text);
    },
    endStream() {
      pass.end();
    },
    destroyStream(error?: Error) {
      pass.destroy(error);
    },
    ask: (question = 'token: ') => askFn(question),
  };
}

function makeFakePipe(chunks: (string | Buffer)[]): { stderr: string[]; ask(question?: string): Promise<string> } {
  const pass = new PassThrough();
  const stderr: string[] = [];
  const stream = Object.assign(pass, { isTTY: false });
  for (const chunk of chunks) {
    pass.write(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
  }
  pass.end();
  const askFn = createAsk(stream, { write: (chunk: string) => void stderr.push(chunk) });
  return { stderr, ask: (question = 'token: ') => askFn(question) };
}

function withTimeout<T>(promise: Promise<T>, label: string, ms = 1_500): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function whoamiListener(expectedToken: string, agentName = 'synthetic-sorter'): Promise<{ origin: string; seen: number; close(): Promise<void> }> {
  let seen = 0;
  const server = createServer((request, response) => {
    seen += 1;
    request.resume();
    request.on('end', () => {
      const ok = request.url === '/api/whoami' && request.headers.authorization === `Bearer ${expectedToken}`;
      response.writeHead(ok ? 200 : 401, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify(
          ok
            ? { result: 'agent', description: 'Synthetic agent.', agent: { id: 'ag_synthetic1', name: agentName, level: 'prepare' } }
            : { result: 'not_signed_in', description: 'Not signed in.' },
        ),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  return {
    origin: `http://127.0.0.1:${address.port}`,
    get seen() {
      return seen;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

function runBin(args: string[], input: string, profile: string): Promise<{ code: number; stdout: string; stderr: string }> {
  const home = path.join(profile, 'diligent');
  return new Promise((resolve) => {
    const child = execFile(
      process.execPath,
      [BIN, ...args],
      {
        env: { ...process.env, DILIGENT_HOME: home, APPDATA: profile, XDG_CONFIG_HOME: profile, HOME: profile, USERPROFILE: profile },
        timeout: 30_000,
      },
      (error, stdout, stderr) => resolve({ code: typeof error?.code === 'number' ? error.code : error ? 1 : 0, stdout, stderr }),
    );
    child.stdin?.end(input);
  });
}

test('TTY hidden prompt ignores standalone leading CRLF, LF, and CR chunks before the token', async () => {
  const token = syntheticToken('L');
  for (const [label, leading] of [
    ['standalone CRLF', ['\r\n']],
    ['standalone LF', ['\n']],
    ['standalone CR', ['\r']],
    ['multiple leading line breaks', ['\r\n', '\n', '\r']],
  ] as const) {
    const tty = makeFakeTty();
    const pending = tty.ask('token: ');
    for (const chunk of leading) {
      tty.pushChunk(chunk);
    }
    // Deliver the actual token after the leftover line break(s).
    tty.pushChunk(`${token}\r\n`);
    const result = await withTimeout(pending, label);
    assert.equal(result, token, label);
    assert.deepEqual(tty.rawModes, [true, false], label);
    assert.equal(tty.paused, 1, label);
    assert.ok(tty.resumed >= 1, label);
    assert.equal(tty.stderr.join(''), 'token: \n', label);
    assert.equal(tty.stderr.join('').includes(token), false, label);
  }
});

test('TTY hidden prompt ignores leading CRLF, LF, and CR inside the first chunk before token characters', async () => {
  const token = syntheticToken('I');
  for (const [label, chunk] of [
    ['inline CRLF before token', `\r\n${token}\r\n`],
    ['inline LF before token', `\n${token}\n`],
    ['inline CR before token', `\r${token}\r`],
    ['inline multiple breaks before token', `\r\n\n\r${token}\r`],
  ] as const) {
    const tty = makeFakeTty();
    const pending = tty.ask('token: ');
    tty.pushChunk(chunk);
    const result = await withTimeout(pending, label);
    assert.equal(result, token, label);
    assert.deepEqual(tty.rawModes, [true, false], label);
    assert.equal(tty.paused, 1, label);
    assert.ok(tty.resumed >= 1, label);
    assert.equal(tty.stderr.join(''), 'token: \n', label);
    assert.equal(tty.stderr.join('').includes(token), false, label);
  }
});

test('TTY hidden prompt preserves typed chunks, paste chunks, and backspace after leading line breaks without echoing', async () => {
  const token = syntheticToken('B');
  const tty = makeFakeTty();
  const pending = tty.ask('token: ');
  tty.pushChunk('\r\n');
  tty.pushChunk(token.slice(0, 10));
  tty.pushChunk('ZZ');
  tty.pushChunk('\u007f\b');
  tty.pushChunk(token.slice(10));
  tty.pushChunk('\r');
  const result = await withTimeout(pending, 'backspace and multi-chunk paste');
  assert.equal(result, token);
  assert.deepEqual(tty.rawModes, [true, false]);
  assert.equal(tty.stderr.join(''), 'token: \n');
  assert.equal(tty.stderr.join('').includes(token), false);
});

test('TTY hidden prompt handles Ctrl+C, Ctrl+D, EOF, backspaced-to-empty Enter, and split CRLF across consecutive prompts', async () => {
  // Ctrl+C after leading CRLF and mid-typing rejects and restores raw mode without echoing.
  for (const [label, chunks] of [
    ['Ctrl+C after leading CRLF', ['\r\n', '\u0003']],
    ['Ctrl+C mid-typing', ['\r\ndla_secret', '\u0003']],
  ] as const) {
    const tty = makeFakeTty();
    const pending = tty.ask('token: ');
    for (const chunk of chunks) {
      tty.pushChunk(chunk);
    }
    await assert.rejects(withTimeout(pending, label), { message: 'Stopped.' });
    assert.deepEqual(tty.rawModes, [true, false], label);
    assert.equal(tty.stderr.join('').includes('dla_secret'), false, label);
  }

  // Ctrl+D before any key or after leading CRLF resolves empty.
  for (const [label, chunks] of [
    ['Ctrl+D empty', ['\u0004']],
    ['Ctrl+D after leading CRLF', ['\r\n', '\u0004']],
  ] as const) {
    const tty = makeFakeTty();
    const pending = tty.ask('token: ');
    for (const chunk of chunks) {
      tty.pushChunk(chunk);
    }
    assert.equal(await withTimeout(pending, label), '', label);
    assert.deepEqual(tty.rawModes, [true, false], label);
  }

  // Ctrl+D after typing submits what was typed.
  {
    const token = syntheticToken('D');
    const tty = makeFakeTty();
    const pending = tty.ask('token: ');
    tty.pushChunk(`\r\n${token}\u0004`);
    assert.equal(await withTimeout(pending, 'Ctrl+D with token'), token);
    assert.deepEqual(tty.rawModes, [true, false]);
  }

  // EOF (stream end) before any key or after leading CRLF resolves empty instead of hanging.
  {
    const tty = makeFakeTty();
    const pending = tty.ask('token: ');
    tty.pushChunk('\r\n');
    tty.endStream();
    assert.equal(await withTimeout(pending, 'EOF after leading CRLF'), '');
    assert.deepEqual(tty.rawModes, [true, false]);
  }

  // Typing then backspacing to empty and pressing Enter resolves empty.
  {
    const tty = makeFakeTty();
    const pending = tty.ask('token: ');
    tty.pushChunk('x\b\r');
    assert.equal(await withTimeout(pending, 'backspaced empty Enter'), '');
    assert.deepEqual(tty.rawModes, [true, false]);
  }

  // Consecutive prompts when Enter sends CR and LF in separate chunks: second prompt ignores leftover LF.
  {
    const tty = makeFakeTty();
    const first = tty.ask('current: ');
    tty.pushChunk('first-secret\r');
    assert.equal(await withTimeout(first, 'first prompt'), 'first-secret');
    const second = tty.ask('password: ');
    tty.pushChunk('\n');
    tty.pushChunk('second-secret\r');
    assert.equal(await withTimeout(second, 'second prompt'), 'second-secret');
    assert.deepEqual(tty.rawModes, [true, false, true, false]);
    assert.equal(tty.paused, 2);
    assert.ok(tty.resumed >= 2);
    assert.equal(tty.stderr.join(''), 'current: \npassword: \n');
  }
});

test('TTY hidden prompt cleans up on abrupt close or error even when restoring raw mode throws', async () => {
  // Abrupt close with setRawMode(false) throwing still pauses stdin, writes newline, and removes listeners.
  {
    const tty = makeFakeTty({ throwOnRestoreRawMode: true });
    const pending = tty.ask('token: ');
    tty.pushChunk('\r\n');
    tty.destroyStream();
    assert.equal(await withTimeout(pending, 'abrupt close'), '');
    assert.deepEqual(tty.rawModes, [true, false]);
    assert.equal(tty.paused, 1);
    assert.ok(tty.resumed >= 1);
    assert.equal(tty.stderr.join(''), 'token: \n');
    for (const event of ['data', 'end', 'close', 'error'] as const) {
      assert.equal(tty.stream.listenerCount(event), 0, `close cleanup left ${event} listener`);
    }
  }

  // Abrupt stream error with setRawMode(false) throwing preserves the stream error, cleans up, and never echoes.
  {
    const tty = makeFakeTty({ throwOnRestoreRawMode: true });
    const pending = tty.ask('token: ');
    tty.pushChunk('\r\ndla_partial_secret');
    tty.destroyStream(new Error('tty read failed'));
    await assert.rejects(withTimeout(pending, 'abrupt error'), { message: 'tty read failed' });
    assert.deepEqual(tty.rawModes, [true, false]);
    assert.equal(tty.paused, 1);
    assert.ok(tty.resumed >= 1);
    assert.equal(tty.stderr.join(''), 'token: \n');
    assert.equal(tty.stderr.join('').includes('dla_partial_secret'), false);
    for (const event of ['data', 'end', 'close', 'error'] as const) {
      assert.equal(tty.stream.listenerCount(event), 0, `error cleanup left ${event} listener`);
    }
  }
});

test('piped non-TTY stdin trims CRLF, LF, and CR and returns empty string on empty input', async () => {
  const token = syntheticToken('P');
  for (const [label, input, expected] of [
    ['CRLF token', `${token}\r\n`, token],
    ['LF token', `${token}\n`, token],
    ['CR token', `${token}\r`, token],
    ['empty pipe', '', ''],
    ['CRLF-only pipe', '\r\n', ''],
    ['LF-only pipe', '\n', ''],
  ] as const) {
    const pipe = makeFakePipe([input]);
    assert.equal(await pipe.ask('token: '), expected, label);
    assert.deepEqual(pipe.stderr, [], label);
  }

  // Multiple piped secrets stay in line order.
  const multi = makeFakePipe(['line-one\r\nline-two\r\n']);
  assert.equal(await multi.ask('current: '), 'line-one');
  assert.equal(await multi.ask('password: '), 'line-two');
});

test('mcp --token distinguishes empty input from a non-empty invalid token and never sends or keeps on empty input', async (t) => {
  const token = syntheticToken('K');
  const install = await whoamiListener(token);
  t.after(() => install.close());

  // Empty inputs: direct empty string, whitespace-only, TTY EOF after CRLF, TTY Ctrl+D, piped empty and CRLF-only.
  const emptyCases: [string, () => Promise<string>][] = [
    ['empty string', async () => ''],
    ['whitespace only', async () => '   \t  '],
    ['TTY Ctrl+D after leading CRLF', () => {
      const tty = makeFakeTty();
      const pending = tty.ask('token: ');
      tty.pushChunk('\r\n\u0004');
      return withTimeout(pending, 'mcp Ctrl+D');
    }],
    ['TTY EOF after leading CRLF', () => {
      const tty = makeFakeTty();
      const pending = tty.ask('token: ');
      tty.pushChunk('\r\n');
      tty.endStream();
      return withTimeout(pending, 'mcp EOF');
    }],
    ['TTY backspaced-to-empty Enter', () => {
      const tty = makeFakeTty();
      const pending = tty.ask('token: ');
      tty.pushChunk('a\u007f\r');
      return withTimeout(pending, 'mcp backspaced empty');
    }],
    ['piped empty', () => makeFakePipe(['']).ask('token: ')],
    ['piped CRLF-only', () => makeFakePipe(['\r\n']).ask('token: ')],
  ];

  for (const [label, ask] of emptyCases) {
    const home = newFolder('empty-token-home');
    const said: string[] = [];
    const printed: string[] = [];
    const code = await run({
      args: ['--install', install.origin, 'mcp', '--token'],
      home,
      ask,
      print: (text) => void printed.push(text),
      say: (text) => void said.push(text),
      fetch: sendHere,
    });
    assert.equal(code, 1, label);
    assert.deepEqual(printed, [], label);
    assert.equal(said.at(-1), 'Nothing was typed. Nothing was sent and nothing was kept.', label);
    assert.equal(said.join('\n').includes('That is not an agent token'), false, label);
  }
  assert.equal(install.seen, 0, 'empty inputs must send zero requests');

  // Non-empty invalid token still reports "That is not an agent token..." without echoing it.
  {
    const home = newFolder('bad-token-home');
    const said: string[] = [];
    const printed: string[] = [];
    const bad = 'not-a-valid-agent-token';
    const code = await run({
      args: ['--install', install.origin, 'mcp', '--token'],
      home,
      ask: async () => bad,
      print: (text) => void printed.push(text),
      say: (text) => void said.push(text),
      fetch: sendHere,
    });
    assert.equal(code, 1);
    assert.deepEqual(printed, []);
    assert.equal(said.at(-1), 'That is not an agent token. Nothing was sent and nothing was kept.');
    assert.equal(said.join('\n').includes(bad), false);
    assert.equal(install.seen, 0);
  }

  // Valid token after standalone leading CRLF on a TTY succeeds, keeps the token, and never echoes it.
  {
    const home = newFolder('tty-token-home');
    const tty = makeFakeTty();
    const said: string[] = [];
    const printed: string[] = [];
    const running = run({
      args: ['--install', install.origin, 'mcp', '--token'],
      home,
      ask: (question) => tty.ask(question),
      print: (text) => void printed.push(text),
      say: (text) => void said.push(text),
      fetch: sendHere,
    });
    // Wait a tick for checkFolder() to finish and prompt to open.
    await new Promise((resolve) => setImmediate(resolve));
    tty.pushChunk('\r\n');
    tty.pushChunk(`${token}\r\n`);
    const code = await withTimeout(running, 'TTY keepToken after leading CRLF');
    assert.equal(code, 0, said.join(' '));
    assert.equal(install.seen, 1);
    assert.equal([...said, ...printed, ...tty.stderr].join('\n').includes(token), false);
    const kept = JSON.parse(await readFile(path.join(home, BRIDGE_FILE), 'utf8')) as { agents: { name: string; token: string }[] };
    assert.deepEqual(kept.agents.map((a) => a.name), ['synthetic-sorter']);
    assert.equal(kept.agents[0]!.token, token);
  }
});

test('bin.ts subprocess reports empty piped input clearly and keeps valid piped CRLF token without echoing it', async (t) => {
  const token = syntheticToken('S');
  const install = await whoamiListener(token, 'pipe-sorter');
  t.after(() => install.close());

  for (const [label, input] of [
    ['empty piped stdin', ''],
    ['CRLF-only piped stdin', '\r\n'],
    ['whitespace-only piped stdin', '   \r\n'],
  ] as const) {
    const profile = newFolder('bin-empty-profile');
    const res = await runBin(['--install', install.origin, 'mcp', '--token'], input, profile);
    assert.equal(res.code, 1, label);
    assert.equal(res.stdout, '', label);
    assert.equal(res.stderr.trim(), 'Nothing was typed. Nothing was sent and nothing was kept.', label);
  }
  assert.equal(install.seen, 0);

  // Non-empty invalid piped token.
  {
    const profile = newFolder('bin-bad-profile');
    const res = await runBin(['--install', install.origin, 'mcp', '--token'], 'bogus-value\r\n', profile);
    assert.equal(res.code, 1);
    assert.equal(res.stdout, '');
    assert.equal(res.stderr.trim(), 'That is not an agent token. Nothing was sent and nothing was kept.');
    assert.equal(res.stderr.includes('bogus-value'), false);
    assert.equal(install.seen, 0);
  }

  // Valid piped token with Windows CRLF (as PowerShell Get-Clipboard | node ... sends).
  {
    const profile = newFolder('bin-valid-profile');
    const res = await runBin(['--install', install.origin, 'mcp', '--token'], `${token}\r\n`, profile);
    assert.equal(res.code, 0, res.stderr);
    assert.equal(install.seen, 1);
    assert.equal((JSON.parse(res.stdout) as { result: string; agent: { name: string } }).result, 'agent');
    assert.equal(res.stdout.includes(token), false);
    assert.equal(res.stderr.includes(token), false);
    const kept = JSON.parse(await readFile(path.join(profile, 'diligent', BRIDGE_FILE), 'utf8')) as { agents: { name: string; token: string }[] };
    assert.equal(kept.agents[0]!.name, 'pipe-sorter');
    assert.equal(kept.agents[0]!.token, token);
  }
});
