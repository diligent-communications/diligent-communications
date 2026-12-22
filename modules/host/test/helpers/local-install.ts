// Starts the install on Cloudflare's local runtime for a test.
//
// Safety on the PC that runs the tests. Where a test may write is said once,
// in the root CONTEXT.md under "Code and tests". This file keeps to it:
// - It makes the one temporary folder a test writes to. Wrangler's own log
//   and registry files, which it would otherwise keep in the home folder,
//   are pointed there too.
// - The clean-up removes that one folder and nothing else. It refuses any
//   path that is not the folder made here.
// - No test reaches the network. Wrangler's usage reports and its look-up of
//   network details are switched off.
import { Buffer } from 'node:buffer';
import { lstatSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sendHere } from './send-here.ts';

export { sendHere } from './send-here.ts';

const PREFIX = 'diligent-test-';
const SYSTEM_TEMP = realpathSync(os.tmpdir());

// The one folder this test process may write to.
export const testFolder = mkdtempSync(path.join(SYSTEM_TEMP, PREFIX));

export const REPOSITORY = path.resolve(import.meta.dirname, '../../../..');

// These are read when wrangler loads, so they are set before it is imported.
process.env.WRANGLER_LOG_PATH = path.join(testFolder, 'wrangler-logs');
process.env.WRANGLER_REGISTRY_PATH = path.join(testFolder, 'wrangler-registry');
process.env.WRANGLER_SEND_METRICS = 'false';
process.env.CLOUDFLARE_CF_FETCH_ENABLED = 'false';
// A test install takes its secrets only from what the test hands it. With
// this, the tooling reads no `.env` file and nothing from this process's
// environment in place of a secrets file.
process.env.CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV = 'false';
// The local runtime records every request's full address for its Local
// Explorer unless this is set when it starts. Google's return carries its code
// and one-time value in its address, so no test install keeps that record.
process.env.X_LOCAL_OBSERVABILITY = 'false';
process.env.DO_NOT_TRACK = '1';

function removeTestFolder(): void {
  try {
    const isOurs =
      path.dirname(testFolder) === SYSTEM_TEMP &&
      path.basename(testFolder).startsWith(PREFIX) &&
      lstatSync(testFolder).isDirectory() &&
      !lstatSync(testFolder).isSymbolicLink();
    if (isOurs) {
      rmSync(testFolder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  } catch {
    // A folder that cannot be removed is left in the system temporary folder.
  }
}

process.on('exit', removeTestFolder);

// A new empty folder inside the test folder.
export function newFolder(name: string): string {
  return mkdtempSync(path.join(testFolder, `${name}-`));
}

// A made-up secret for one test: a set-up code, a password. Each call makes a
// different one, so a search for it finds only what that test did.
export function madeUp(label: string): string {
  return `${label}-${crypto.randomUUID()}-${crypto.randomUUID()}`;
}

export type Database = {
  prepare(sql: string): {
    bind(...values: unknown[]): { all<Row>(): Promise<{ results: Row[] }>; run(): Promise<unknown> };
    all<Row>(): Promise<{ results: Row[] }>;
    run(): Promise<unknown>;
  };
};

export type Install = {
  // The address the install answers on, such as http://127.0.0.1:50123.
  origin: string;
  setupCode: string;
  // The key the install seals outside sign-ins with: made for the test, and
  // given only to an install with the pretend Google. Null for the real entry.
  signInKey: string | null;
  // Sends a request to the install. A redirect is never followed: the answer
  // comes back as it is, for the test to read where it points.
  fetch: (path: string, init?: RequestInit) => Promise<Response>;
  // Sends a request as if it had come in on another address, such as an
  // HTTPS one. It never leaves this PC.
  arriveAt(address: string, init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal }): Promise<Response>;
  // Puts a different set-up code in the install, as the person who controls
  // the hosting account would. The database stays as it is.
  changeSetupCode(setupCode: string): Promise<void>;
  // Swap the local Worker entry while keeping the test database and address.
  changeWorker(entry: string, options?: { useTestSignIn?: boolean }): Promise<void>;
  // Give the same install different settings values (its bindings), keeping
  // its database, address and entry.
  changeVars(vars: Readonly<Record<string, string>>): Promise<void>;
  // The database itself, for a test to read every row or to move a stored
  // time into the past. Nothing but a test reaches it this way.
  database(): Promise<Database>;
  // The names of everything the running program is bound to.
  bindingNames(): Promise<string[]>;
  // Everything the running program has logged so far, as one text.
  logs(): string;
  // Runs the program's schedule once, as if it had been scheduled for `at`.
  // The local runtime hands it on inside this PC.
  scheduled(at: Date): Promise<void>;
  close(): Promise<void>;
};

// The test-only entry file that starts the same program with the pretend
// mail provider as its reader.
const PRETEND_ENTRY = 'modules/sources/test/helpers/pretend-entry.ts';

// The test-only entry file that starts the same program with the pretend mail
// provider and the pretend Google.
const PRETEND_GOOGLE_ENTRY = 'modules/connections/test/helpers/pretend-entry.ts';

// A key for sealing sign-ins, made for one test: 32 random bytes as base64url.
export function madeUpKey(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
}

type Settings = { root: string; workers: [{ config: Record<string, unknown> }] };

// What a test install is handed: the repository's own settings, with the
// entry file the test names and the secrets the test gives, and nothing else.
// The tooling looks for a secrets file beside the settings' root, so the root
// is an empty folder made inside the test folder: the checkout's own secrets
// file is never beside it, and is never read.
export function installSettings(entry: string, secrets: Readonly<Record<string, string>>): Settings {
  const { secrets: _declared, ...settings } = rawSettings() as Record<string, unknown> & { assets: { directory: string } };
  return {
    root: newFolder('install-root'),
    workers: [
      {
        config: {
          ...settings,
          main: path.resolve(REPOSITORY, entry),
          assets: { directory: path.join(REPOSITORY, settings.assets.directory) },
          vars: { ...secrets },
        },
      },
    ],
  };
}

let raw: Record<string, unknown> | undefined;

function rawSettings(): Record<string, unknown> {
  if (raw === undefined) {
    throw new Error('The settings are read when an install starts.');
  }
  return raw;
}

// Starts the install from the repository's own settings file, with an empty
// database. The set-up code always comes from the test, never from a local
// secrets file. An empty one means "no set-up code".
//
// With `pretendMailbox`, the same settings are used with one difference: the
// entry file is the test-only one, whose reader is the pretend mail provider.
// That is the only way a pretend mail's words come out of a running install,
// and it exists for tests alone: a real install starts from the settings file
// as it is.
//
// With `pretendGoogle`, the entry file is the test-only one that also has the
// pretend Google, and the install is given a key made for the test. An install
// started from the real entry is given no key, so it can start no connection
// and has nothing to send to Google.
//
// With `localRecord`, the local tooling keeps its record of each request, as
// it does when the setting that turns it off is not given. Only the test that
// shows what that setting does starts one. Its record is kept inside the test
// folder, with the rest of that install.
export async function startInstall(
  options: { setupCode?: string; pretendMailbox?: boolean; pretendGoogle?: boolean; signInKey?: string; localRecord?: boolean; testEntry?: string; vars?: Readonly<Record<string, string>> } = {},
): Promise<Install> {
  const { createTestHarness, experimental_readRawConfig } = await import('wrangler');
  raw ??= experimental_readRawConfig({ config: path.join(REPOSITORY, 'wrangler.jsonc') }).rawConfig as Record<string, unknown>;
  const setupCode = options.setupCode ?? madeUp('setup-code');
  const signInKey = options.pretendGoogle === true ? (options.signInKey ?? madeUpKey()) : null;
  let entry = options.testEntry ?? (options.pretendGoogle === true ? PRETEND_GOOGLE_ENTRY : options.pretendMailbox === true ? PRETEND_ENTRY : String(rawSettings().main));
  let useTestSignIn = signInKey !== null;
  // Extra bindings come only from the test. Only the pretend Google gets a
  // sign-in key, so a real entry has nothing to send to Google.
  let vars = { ...options.vars };
  const settings = (code: string, main = entry, useKey = useTestSignIn) => installSettings(main, {
    ...vars, SETUP_CODE: code, ...(signInKey !== null && useKey ? { SIGN_IN_KEY: signInKey } : {}),
  });
  const server = createTestHarness(settings(setupCode) as never);
  // The tooling reads the setting when the install starts.
  process.env.X_LOCAL_OBSERVABILITY = options.localRecord === true ? 'true' : 'false';
  let url: URL;
  try {
    ({ url } = await server.listen());
  } finally {
    process.env.X_LOCAL_OBSERVABILITY = 'false';
  }
  const install: Install = {
    origin: url.origin,
    setupCode,
    signInKey,
    fetch: (target, init) => sendHere(new URL(target, url), init),
    arriveAt: (address, init) => server.fetch(address, { ...init, redirect: 'manual' }) as unknown as Promise<Response>,
    async changeSetupCode(code) {
      await server.update(settings(code) as never);
      install.setupCode = code;
    },
    async changeWorker(main, { useTestSignIn: useKey = false } = {}) {
      await server.update(settings(install.setupCode, main, useKey) as never);
      entry = main;
      useTestSignIn = useKey;
    },
    async changeVars(next) {
      vars = { ...next };
      await server.update(settings(install.setupCode) as never);
    },
    async database() {
      const env = await server.getWorker<{ DB: Database }>().getEnv();
      return env.DB;
    },
    async bindingNames() {
      return Object.keys(await server.getWorker().getEnv()).sort();
    },
    logs: () => JSON.stringify(server.getLogs()),
    async scheduled(at) {
      await server.getWorker().scheduled({ cron: '*/5 * * * *', scheduledTime: at });
    },
    close: () => server.close(),
  };
  return install;
}

// Starts the same install with its database kept as a file in `folder`, the
// way it runs on a PC. `unstable_startWorker` is wrangler's older call for
// this. It is documented but marked deprecated, and the call that replaces it
// for tests, `createTestHarness`, keeps the database in memory only. When a
// later wrangler drops the older call, this helper starts the local runtime
// as a child process with its data folder set, and stops it the same way.
export async function startInstallOnDisk(folder: string, setupCode: string, testEntry?: string,
  signInKey?: string, vars: Readonly<Record<string, string>> = {}): Promise<Pick<Install, 'origin' | 'setupCode' | 'fetch' | 'close'>> {
  if (!path.resolve(folder).startsWith(testFolder + path.sep)) {
    throw new Error('The database file must be kept inside the test folder.');
  }
  const { unstable_startWorker } = await import('wrangler');
  const plainBindings = Object.fromEntries(
    Object.entries(vars).map(([name, value]) => [name, { type: 'plain_text' as const, value }]),
  );
  const worker = await unstable_startWorker({
    config: path.join(REPOSITORY, 'wrangler.jsonc'),
    ...(testEntry === undefined ? {} : { entrypoint: path.join(REPOSITORY, testEntry) }),
    // Secrets only from what the test hands it: a secrets-file list that names
    // one file in the test folder that does not exist, so the checkout's own
    // secrets file is not read.
    envFiles: [path.join(newFolder('no-secrets'), '.env')],
    bindings: {
      ...plainBindings,
      SETUP_CODE: { type: 'secret_text', value: setupCode },
      ...(signInKey === undefined ? {} : { SIGN_IN_KEY: { type: 'secret_text', value: signInKey } }),
    },
    dev: { persist: folder, server: { hostname: '127.0.0.1', port: 0 }, logLevel: 'none', watch: false, inspector: false },
  });
  try {
    await worker.ready;
    const url = await worker.url;
    return {
      origin: url.origin,
      setupCode,
      fetch: (target, init) => sendHere(new URL(target, url), init),
      close: () => worker.dispose(),
    };
  } catch (error) {
    await worker.dispose();
    throw error;
  }
}
