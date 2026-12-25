import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { FILE_FRAME_TYPE, bytesOfLetters, isAnswer, readFileFrame } from '../../../contracts/operation.ts';
import type { Answer } from '../../../contracts/operation.ts';
import { connect } from '../../connections/test/helpers/connect.ts';
import { pretendFileBytes } from '../../connections/test/helpers/pretend-gmail.ts';
import { PRETEND_ACCOUNTS, pretendSetup } from '../../connections/test/helpers/pretend-google.ts';
import { AGENT_CONNECTION_PATH } from '../../mcp/src/address.ts';
import { OPERATION_PATH, SESSION_COOKIE } from '../src/addresses.ts';
import { readdirSync } from 'node:fs';
import { REPOSITORY, installSettings, madeUp, startInstall, testFolder } from './helpers/local-install.ts';
import type { Install } from './helpers/local-install.ts';
import { agentConnection, newerCall, post, screen } from './helpers/ways.ts';

let install: Install;

before(async () => {
  install = await startInstall();
});

after(async () => {
  await install?.close();
});

test('an operation is called with a POST of JSON to its own address, and anything else is refused before the door', async () => {
  assert.equal(OPERATION_PATH, '/api/');
  assert.equal(AGENT_CONNECTION_PATH, '/mcp');
  assert.equal(SESSION_COOKIE, 'diligent_session');

  const get = await install.fetch('/api/whoami');
  assert.equal(get.status, 405);
  assert.equal(((await get.json()) as { result: string }).result, 'invalid_input');

  const notJson = await install.fetch('/api/whoami', { method: 'POST', headers: { 'content-type': 'application/json' }, body: 'not json {' });
  assert.equal(notJson.status, 400);
  assert.equal(((await notJson.json()) as { result: string }).result, 'invalid_input');

  const asForm = await install.fetch('/api/sign_in', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'password=anything' });
  assert.equal(asForm.status, 400);

  const tooBig = await install.fetch('/api/sign_in', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'x'.repeat(70_000) }) });
  assert.equal(tooBig.status, 400);

  // The limit is on what arrives, not on what a request says: a stream with
  // no declared length is refused the same way, and one within the limit is read.
  const stream = (text: string): RequestInit & { duplex: 'half' } => ({
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    duplex: 'half',
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        const bytes = new TextEncoder().encode(text);
        controller.enqueue(bytes.slice(0, 10));
        controller.enqueue(bytes.slice(10));
        controller.close();
      },
    }) as unknown as BodyInit,
  });
  const streamedTooBig = await install.fetch('/api/sign_in', stream(JSON.stringify({ password: 'x'.repeat(70_000) })));
  assert.equal(streamedTooBig.status, 400);
  assert.equal(((await streamedTooBig.json()) as { description: string }).description.includes('at most 65,536 bytes'), true);
  const streamed = await install.fetch('/api/whoami', stream('{}'));
  assert.equal(streamed.status, 200);
  assert.equal(((await streamed.json()) as { result: string }).result, 'not_signed_in');

  const unknown = await post(install, 'no_such_operation', {});
  assert.equal(unknown.status, 200);
  assert.equal(unknown.answer.result, 'invalid_input');

  const elsewhere = await install.fetch('/somewhere-else', { method: 'POST', body: '{}' });
  assert.equal(elsewhere.status, 404);
});

test('every answer is a named result with a description, and is never stored by a browser or a go-between', async () => {
  const { response, answer } = await post(install, 'whoami', {});
  assert.equal(isAnswer(answer), true);
  assert.equal(answer.result, 'not_signed_in');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.ok((response.headers.get('content-type') ?? '').startsWith('application/json'));
});

test('the database is the only thing the program is bound to, besides its two secrets, and the schedule wakes it every five minutes', async () => {
  // Read from the settings file as written. Comments are whole lines there.
  const text = await readFile(path.join(REPOSITORY, 'wrangler.jsonc'), 'utf8');
  const settings = JSON.parse(text.split('\n').filter((line) => !line.trim().startsWith('//')).join('\n')) as Record<string, unknown>;
  assert.deepEqual(Object.keys(settings).sort(), ['$schema', 'assets', 'compatibility_date', 'd1_databases', 'main', 'name', 'observability', 'secrets', 'send_metrics', 'triggers']);
  assert.deepEqual(settings.triggers, { crons: ['*/5 * * * *'] });
  // On Cloudflare no invocation log keeps a request's address.
  assert.deepEqual(settings.observability, { logs: { enabled: true, invocation_logs: false } });
  assert.deepEqual(settings.d1_databases, [{ binding: 'DB', database_name: 'diligent' }]);
  assert.deepEqual(settings.secrets, { required: ['SETUP_CODE', 'SIGN_IN_KEY'] });
  assert.deepEqual(settings.assets, { directory: 'modules/app/public' });
  assert.equal(settings.send_metrics, false);
});

test('a test install is handed its secrets by the test alone, and reads no secrets file of the checkout', async () => {
  // What the helper hands the runtime: the settings rooted in an empty folder
  // the test made, with no list of secrets to look for, and the values given.
  const handed = installSettings('modules/host/src/worker.ts', { SETUP_CODE: 'a-made-up-code' });
  assert.equal(path.dirname(handed.root), testFolder);
  assert.deepEqual(readdirSync(handed.root), []);
  const config = handed.workers[0].config;
  assert.equal('secrets' in config, false);
  assert.deepEqual(config.vars, { SETUP_CODE: 'a-made-up-code' });
  assert.equal(config.main, path.join(REPOSITORY, 'modules', 'host', 'src', 'worker.ts'));
  // The install started from the real entry is bound to the database and the
  // set-up code the test gave, and to no key.
  assert.deepEqual((await install.bindingNames()).filter((name) => name !== 'ASSETS'), ['DB', 'SETUP_CODE']);
  const pretend = await startInstall({ pretendGoogle: true });
  try {
    assert.deepEqual((await pretend.bindingNames()).filter((name) => name !== 'ASSETS'), ['DB', 'SETUP_CODE', 'SIGN_IN_KEY']);
  } finally {
    await pretend.close();
  }
});

test('the binding types file matches the settings file', async () => {
  const { experimental_generateTypes } = await import('wrangler');
  const generated = await experimental_generateTypes({ config: path.join(REPOSITORY, 'wrangler.jsonc'), includeRuntime: false });
  const committed = await readFile(path.join(REPOSITORY, 'worker-configuration.d.ts'), 'utf8');
  // The line that says how the file was generated names the command used,
  // which differs here. Everything else must be the same.
  const plain = (text: string): string =>
    text
      .replaceAll('\r\n', '\n')
      .split('\n')
      .filter((line) => !line.startsWith('// Generated by Wrangler'))
      .join('\n')
      .trim();
  assert.equal(plain(committed), plain(generated.content), 'Run `npx wrangler types --include-runtime=false` and commit the result.');
});

test('when the install cannot finish, it answers unavailable and says nothing about what failed', async () => {
  const broken = await startInstall();
  try {
    const person = screen(broken);
    const password = madeUp('password');
    await person.call('password_set', { code: broken.setupCode, password });
    await person.call('sign_in', { password });
    // The database loses a table it needs, as if it had been damaged.
    const database = await broken.database();
    await database.prepare('DROP TABLE access_agents').run();

    const cookie = person.setCookies.at(-1)!.split(';')[0]!;
    const response = await broken.fetch('/api/agent_list', { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: '{}' });
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { result: 'unavailable', description: 'The install could not finish this now.' });
  } finally {
    await broken.close();
  }
});

test('when the install cannot finish a tool call, the agent gets unavailable and nothing about what failed', async () => {
  const broken = await startInstall();
  const person = screen(broken);
  await person.call('password_set', { code: broken.setupCode, password: madeUp('password') });
  const created = await person.call('agent_create', { name: 'caller', level: 'read' });
  const token = String(created.token);
  const connection = await agentConnection(broken, token);
  const inNewerForm = await agentConnection(broken, token, 'newer');
  try {
    assert.equal((await connection.call('agent_set', { agent: 'abc', on: true })).result, 'not_allowed');
    assert.equal((await inNewerForm.call('agent_set', { agent: 'abc', on: true })).result, 'not_allowed');
    // The database loses the table the record is kept in, as if damaged, so
    // recording the next refused change fails inside the door.
    const database = await broken.database();
    await database.prepare('DROP TABLE activity').run();

    const expected = { result: 'unavailable', description: 'The install could not finish this now.' };
    assert.deepEqual(await connection.call('agent_set', { agent: 'abc', on: true }), expected);
    assert.deepEqual(await inNewerForm.call('agent_set', { agent: 'abc', on: true }), expected);

    // The whole reply, as sent, says nothing of the failure, in either form
    // of the protocol.
    const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}` };
    const input = { request_id: crypto.randomUUID(), agent: 'abc', on: true };
    const newer = newerCall(2, 'agent_set', input);
    const calls = [
      { headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'agent_set', arguments: input } }) },
      { headers: { ...headers, ...newer.headers }, body: newer.body },
    ];
    for (const call of calls) {
      const response = await broken.fetch('/mcp', { method: 'POST', ...call });
      assert.equal(response.status, 200);
      const sent = await response.text();
      assert.ok(sent.includes('unavailable'));
      for (const leaked of ['D1_ERROR', 'no such table', 'activity', 'SQLITE', 'INSERT']) {
        assert.equal(sent.includes(leaked), false, leaked);
      }
    }
    // The same call on the operation address answers the same.
    const onAddress = await post(broken, 'agent_set', { request_id: crypto.randomUUID(), agent: 'abc', on: true }, { authorization: `Bearer ${token}` });
    assert.deepEqual(onAddress.answer, expected);
  } finally {
    await connection.close();
    await inNewerForm.close();
    await broken.close();
  }
});

test('the host reads a request body in one place only, the reader that stops at the limit', async () => {
  // Whether a read stopped early cannot be seen from outside the program, so
  // this checks the code: no other way of reading a body is used in the host.
  const source = async (file: string): Promise<string> => readFile(path.join(REPOSITORY, 'modules', 'host', 'src', file), 'utf8');
  const worker = await source('worker.ts');
  for (const other of ['.text()', '.json()', '.arrayBuffer()', '.formData()', '.blob()', '.bytes()', 'getReader', 'request.body']) {
    assert.equal(worker.includes(other), false, `worker.ts reads a body with ${other}`);
  }
  assert.equal(worker.split('readBody(request)').length - 1, 2);
  assert.ok((await source('body.ts')).includes('received > limit'));
});

// The test files that send a request with a fetch of their own, each with the
// reason, which is also written beside the call. Every other test file sends
// through `sendHere` in helpers/send-here.ts, which never follows a
// redirect, or through an install's own `fetch`, which uses it.
const OWN_FETCH: Readonly<Record<string, string>> = {
  'modules/host/test/helpers/send-here.ts': 'it is the helper, `sendHere` itself',
  'modules/app/test/helpers/stand-in-page.ts': "while a page is open, its fetch stands in for the runtime's, so it keeps the runtime's own and sends with redirects not followed",
  'modules/app/test/stand-in-network.test.ts': "it calls the stand-in page's fetch, which is what it tests",
  'modules/host/test/helpers/fixture-cli.ts': "it is a test command line entry: the command line sends its own requests, and it is the command, not a test, that sends them",
  'modules/host/test/hosted-sms-screen.test.ts': "it bridges the stand-in page's requests to the production entry's non-local https origin through the test harness, so the real Worker sees https://diligent.example",
};

// A file's code with its comments and the insides of its strings taken out,
// so that a word in a comment or a string is not taken for code.
// The code inside a template string's `${...}` is kept. A regular expression
// is taken out too: a slash starts one where a value is expected, after one
// of the marks or words below.
const BEFORE_VALUE = /(^|[(,=:[!&|?{};+\-*%<>~^]|\b(return|typeof|case|do|else|in|of|new|delete|void|throw|yield|await))\s*$/;

function codeOnly(text: string): string {
  let code = '';
  // For each `${` still open, how many braces of its own are open inside it.
  const open: number[] = [];
  let at = 0;
  const template = (): void => {
    // Inside a template string, up to its end or the next `${`.
    for (; at < text.length; at += 1) {
      if (text[at] === '\\') {
        at += 1;
      } else if (text[at] === '`') {
        at += 1;
        return;
      } else if (text.startsWith('${', at)) {
        open.push(0);
        at += 2;
        return;
      }
    }
  };
  while (at < text.length) {
    const char = text[at]!;
    if (text.startsWith('//', at)) {
      const end = text.indexOf('\n', at);
      at = end === -1 ? text.length : end;
    } else if (text.startsWith('/*', at)) {
      const end = text.indexOf('*/', at + 2);
      at = end === -1 ? text.length : end + 2;
    } else if (char === "'" || char === '"') {
      const start = at;
      for (at += 1; at < text.length && text[at] !== char; at += 1) {
        if (text[at] === '\\') {
          at += 1;
        }
      }
      at += 1;
      // A string that is exactly the name is kept, so a member written with
      // brackets, such as globalThis['fetch'], is still seen.
      code += text.slice(start + 1, at - 1) === NAME ? `${char}${NAME}${char}` : `${char}${char}`;
    } else if (char === '/' && BEFORE_VALUE.test(code.slice(-40))) {
      // A regular expression, up to the slash that ends it outside a class.
      let inClass = false;
      for (at += 1; at < text.length && (inClass || text[at] !== '/') && text[at] !== '\n'; at += 1) {
        if (text[at] === '\\') {
          at += 1;
        } else if (text[at] === '[') {
          inClass = true;
        } else if (text[at] === ']') {
          inClass = false;
        }
      }
      at += 1;
      code += '0';
    } else if (char === '`') {
      at += 1;
      code += '``';
      template();
    } else if (char === '}' && open.length > 0 && open.at(-1) === 0) {
      open.pop();
      at += 1;
      template();
    } else {
      if (open.length > 0 && (char === '{' || char === '}')) {
        open[open.length - 1]! += char === '{' ? 1 : -1;
      }
      code += char;
      at += 1;
    }
  }
  return code;
}

// Where a file's code reaches the runtime's own fetch: a call of it, or the
// bare name handed on as a value. A method named fetch, a key named fetch,
// `typeof fetch` and an object's own `.fetch` are not the runtime's.
const NAME = 'fetch';
const METHOD = new RegExp(`^\\s*(async\\s+)?${NAME}\\s*\\([^)]*\\)\\s*(:[^{\\n]*)?\\{`, 'gm');
const OF_TYPE = new RegExp(`typeof\\s+${NAME}\\b`, 'g');
const KEY = new RegExp(`(?<![.\\w$])${NAME}\\s*\\??:(?!:)`, 'g');
// The bare name, or a member of `globalThis`, `window` or `self` written with a
// dot or with brackets. A name inside a string is the name only in brackets.
const REACHED = new RegExp(`(?<![.\\w$'"\`])(?:(?:globalThis|window|self)\\s*(?:\\.\\s*|\\[\\s*['"\`]))?${NAME}(?![\\w$])`, 'g');

function runtimeFetches(text: string): string[] {
  const code = codeOnly(text).replace(METHOD, '').replace(OF_TYPE, '').replace(KEY, '');
  return [...code.matchAll(REACHED)].map((found) => found[0]);
}

test('no test sends a request with a fetch of its own, except the files listed with their reason', async () => {
  // A request a test sends must not follow a redirect off this PC, so every
  // test file sends through the one helper that refuses to follow one.
  const files: string[] = [];
  for (const folder of ['modules', 'contracts']) {
    for (const entry of readdirSync(path.join(REPOSITORY, folder), { recursive: true }) as string[]) {
      const parts = entry.split(path.sep);
      if (entry.endsWith('.ts') && parts.includes('test') && !parts.includes('node_modules')) {
        files.push([folder, ...parts].join('/'));
      }
    }
  }
  const reaching: string[] = [];
  for (const file of files) {
    if (runtimeFetches(await readFile(path.join(REPOSITORY, file), 'utf8')).length > 0) {
      reaching.push(file);
    }
  }
  assert.deepEqual(reaching.sort(), Object.keys(OWN_FETCH).sort());
  // The check finds each way a file could reach the runtime's fetch, and none
  // of the ways that are not it.
  for (const reaches of ['await fetch(url)', 'return fetch(url, init);', 'fetch: fetch,', '{ fetch }', 'globalThis.fetch(url)', 'const send = fetch;', 'transport({ fetch: window.fetch })', 'const text = `${await fetch(url)}`;', "globalThis['fetch'](url)", 'const send = self["fetch"];', "window[ 'fetch' ](url)"]) {
    assert.notDeepEqual(runtimeFetches(reaches), [], reaches);
  }
  for (const not of ['install.fetch(path)', 'fetch: (url, init) => sendHere(url, init),', 'fetch?: typeof fetch', '// fetch(url)', "'fetch(url)'", 'async fetch(request, env) {', "headers: { 'sec-fetch-site': 'none' }", "const said = /fetch('x')/.test(text);", 'const text = `${install.fetch(path)}`;', "install['fetch'](path)", "headers.get('fetch')", "const name = 'fetch';"]) {
    assert.deepEqual(runtimeFetches(not), [], not);
  }
});

// Downloading an attachment, on an install with the real Gmail reader and the
// pretend Google, whose test entry adds a message in the work account with
// the files a download must cope with (helpers/file-entry.ts).
const FILE_ENTRY = 'modules/host/test/helpers/file-entry.ts';

type FileSpec = { part: string; name: string; size: number; answer: string; sha256: string };
type FilesSpec = { message: string; thread: string; files: Record<string, FileSpec> };

async function sha256(bytes: Uint8Array): Promise<string> {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

test('the owner downloads a file of a message as a whole frame, from the mailbox named only, and a frame cut short or never ended is no file', async () => {
  const files = await startInstall({ pretendGoogle: true, testEntry: FILE_ENTRY });
  try {
    const person = screen(files);
    await person.call('password_set', { code: files.setupCode, password: madeUp('password') });
    await connect(files, person, { label: 'Work', ...pretendSetup(madeUp('secret')) }, PRETEND_ACCOUNTS.work);
    await connect(files, person, { label: 'Home', ...pretendSetup(madeUp('secret')) }, PRETEND_ACCOUNTS.home);
    const accounts = (await person.call('account_list')).accounts as { id: string; label: string }[];
    const work = accounts.find((one) => one.label === 'Work')!.id;
    const home = accounts.find((one) => one.label === 'Home')!.id;
    const spec = (await (await files.fetch('/__test/files')).json()) as FilesSpec;
    const cookie = (): string => Array.from(person.cookies, ([name, value]) => `${name}=${value}`).join('; ');
    const ask = (input: Record<string, unknown>, init: RequestInit = {}): Promise<Response> =>
      files.fetch('/api/attachment_get', { method: 'POST', headers: { 'content-type': 'application/json', origin: files.origin, cookie: cookie() }, body: JSON.stringify(input), ...init });
    const asJson = async (response: Response): Promise<Answer> => {
      assert.ok((response.headers.get('content-type') ?? '').startsWith('application/json'));
      return (await response.json()) as Answer;
    };

    // The conversation names each file with its part; nothing of its data.
    const thread = await person.call('thread_get', { account: work, thread: spec.thread });
    const shown = (thread.messages as { attachments: Record<string, unknown>[] }[])[0]!.attachments;
    assert.deepEqual(shown.map((one) => Object.keys(one).sort().join(' ')), Object.values(spec.files).map(() => 'name part size type'));
    assert.deepEqual(shown.map((one) => one.part), Object.values(spec.files).map((one) => one.part));

    // Each whole file comes back as a whole frame, its bytes the file's own.
    const saved: Record<string, string> = {};
    for (const kind of ['ordinary', 'empty', 'unsafe', 'largest']) {
      const file = spec.files[kind]!;
      const response = await ask({ account: work, message: spec.message, part: file.part });
      assert.equal(response.status, 200, kind);
      assert.equal(response.headers.get('content-type'), FILE_FRAME_TYPE);
      assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(response.headers.get('cache-control'), 'no-store');
      assert.equal(response.headers.get('content-security-policy'), "default-src 'none'; sandbox");
      assert.equal(response.headers.get('content-disposition'), 'attachment');
      const frame = readFileFrame(new Uint8Array(await response.arrayBuffer()));
      assert.ok(frame !== null, kind);
      assert.equal(frame.answer.result, 'file');
      assert.equal(frame.answer.size, file.size);
      assert.equal(frame.answer.name, file.name);
      assert.equal(await sha256(bytesOfLetters(frame.letters)), file.sha256, kind);
      saved[kind] = String(frame.answer.save_as);
      if (kind === 'ordinary') saved.letters = frame.letters.slice(0, 64);
    }
    assert.equal(saved.unsafe, '_.._CON__rota______.txt');
    assert.equal(saved.empty, 'empty.txt');

    // Over the 25 MB is not asked for at all.
    assert.equal((await asJson(await ask({ account: work, message: spec.message, part: spec.files.over!.part }))).result, 'too_large');

    // A source that fails after its last letter, with more after the data or
    // its end cut off, gives no frame: the body is not one, so no caller
    // takes it for a file. One that never ends stops short of the declared
    // length, so the body fails before a frame is whole.
    for (const kind of ['more_after', 'cut_short']) {
      const response = await ask({ account: work, message: spec.message, part: spec.files[kind]!.part });
      assert.notEqual(response.headers.get('content-type'), FILE_FRAME_TYPE, kind);
      assert.equal(readFileFrame(new Uint8Array(await response.arrayBuffer())), null, kind);
    }
    const never = await ask({ account: work, message: spec.message, part: spec.files.no_end!.part });
    await assert.rejects(never.arrayBuffer());

    // A caller that goes away part of the way lets the file go, and the
    // next download is whole.
    const leaving = new AbortController();
    const large = await ask({ account: work, message: spec.message, part: spec.files.largest!.part }, { signal: leaving.signal });
    const reader = large.body!.getReader();
    assert.equal((await reader.read()).done, false);
    leaving.abort();
    await assert.rejects(reader.read());
    const again = await ask({ account: work, message: spec.message, part: spec.files.ordinary!.part });
    assert.ok(readFileFrame(new Uint8Array(await again.arrayBuffer())) !== null);

    // The mailbox named is the one read: a message of the work account is
    // gone in the home account, and each account's own message gives its own
    // file.
    assert.equal((await asJson(await ask({ account: home, message: spec.message, part: '1' }))).result, 'gone');
    assert.equal((await asJson(await ask({ account: home, message: 'pm-work-0001', part: '1' }))).result, 'gone');
    assert.equal((await asJson(await ask({ account: work, message: 'pm-home-0001', part: '1' }))).result, 'gone');
    for (const [account, message] of [[work, 'pm-work-0001'], [home, 'pm-home-0001']] as const) {
      const frame = readFileFrame(new Uint8Array(await (await ask({ account, message, part: '1' })).arrayBuffer()));
      assert.ok(frame !== null, message);
      assert.equal(await sha256(bytesOfLetters(frame.letters)), await sha256(pretendFileBytes(message)), message);
    }
    // A part that is not a file, and input that is not an ID, are refused.
    assert.equal((await asJson(await ask({ account: work, message: spec.message, part: '0' }))).result, 'gone');
    assert.equal((await asJson(await ask({ account: work, message: '../x', part: '1' }))).result, 'invalid_input');

    // Gmail was asked once for each file read, and never for the file over
    // the limit.
    const asked = (await (await files.fetch('/__test/file-requests')).json()) as { files_message: { attachments: Record<string, number> } };
    assert.equal(asked.files_message.attachments.over, undefined);

    // Nothing of a file is kept: no row of any table holds its data.
    const database = await files.database();
    const tables = (await database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'").all<{ name: string }>()).results.map((row) => row.name);
    for (const table of tables) {
      const rows = JSON.stringify((await database.prepare(`SELECT * FROM "${table}"`).all()).results);
      assert.equal(rows.includes(saved.letters!), false, table);
    }

    // An agent is given a file's name, type and size, and never the file: at
    // any level it is answered not_allowed, though the tool is listed.
    const token = String((await person.call('agent_create', { name: 'files', level: 'prepare' })).token);
    const agent = await agentConnection(files, token);
    try {
      assert.ok((await agent.toolNames()).includes('attachment_get'));
      const seen = await agent.call('thread_get', { account: work, thread: spec.thread });
      assert.equal(JSON.stringify(seen).includes(saved.letters!), false);
      assert.equal((await agent.call('attachment_get', { account: work, message: spec.message, part: '1' })).result, 'not_allowed');
      const onAddress = await post(files, 'attachment_get', { account: work, message: spec.message, part: '1' }, { authorization: `Bearer ${token}` });
      assert.equal(onAddress.answer.result, 'not_allowed');
    } finally {
      await agent.close();
    }
  } finally {
    await files.close();
  }
});
