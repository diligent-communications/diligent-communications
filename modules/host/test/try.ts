// Starts an empty local install to try Diligent from the very start: set the
// password, connect a pretend mailbox, make an agent, and have your own agent
// sort made-up mail. It is not a test and not part of the program: run it
// from the repository root with
//
//   node modules/host/test/try.ts
//
// The install is empty: no password, no mailbox, no agent, no matter. Its
// entry file is the test-only one in `helpers/try-entry.ts`, whose Google is
// the pretend Google, with its page on the install itself, and whose Gmail is
// a pretend Gmail holding ordinary made-up mail. Nothing reaches Google, and
// no model is called.
//
// It prints the address, a set-up code made for this run, and a made-up Google
// set-up to type into the connect form. The install answers on this PC's own
// address only. Its database lives in memory and its files in one temporary
// folder, which is removed when it stops, if it can be. Stop it with Ctrl+C. It
// also stops by itself after an hour, so a forgotten one does not keep running.
import path from 'node:path';
import { THIS_PC } from '../src/addresses.ts';
import { pretendSetup } from '../../connections/test/helpers/pretend-google.ts';
// Importing this sets up the safety the tests keep: one temporary folder, and
// the local tooling's records, reports and network look-ups switched off.
import { REPOSITORY, madeUp, madeUpKey, newFolder } from './helpers/local-install.ts';

const ENTRY = 'modules/host/test/helpers/try-entry.ts';

// The repository's own settings, with this entry file and the two secrets made
// for this run, and nothing else, as a test install is given them. The root is
// an empty folder, so the checkout's own secrets file is never read.
const { createTestHarness, experimental_readRawConfig } = await import('wrangler');
const raw = experimental_readRawConfig({ config: path.join(REPOSITORY, 'wrangler.jsonc') }).rawConfig as Record<string, unknown> & { assets: { directory: string } };
const { secrets: _declared, ...settings } = raw;
const setupCode = madeUp('try-setup-code');
const server = createTestHarness({
  root: newFolder('try-root'),
  workers: [
    {
      config: {
        ...settings,
        main: path.join(REPOSITORY, ENTRY),
        assets: { directory: path.join(REPOSITORY, settings.assets.directory) },
        vars: { SETUP_CODE: setupCode, SIGN_IN_KEY: madeUpKey() },
      },
    },
  ],
} as never);

let stopping = false;
async function stop(code: number): Promise<never> {
  if (!stopping) {
    stopping = true;
    try {
      await server.close();
    } finally {
      process.exit(code);
    }
  }
  return new Promise(() => {});
}

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK'] as const) {
  process.on(signal, () => void stop(0));
}
setTimeout(() => void stop(0), 60 * 60_000).unref();

try {
  const { url } = await server.listen();
  if (!THIS_PC.includes(url.hostname)) {
    throw new Error("The install is not on this PC's own address.");
  }
  const setup = pretendSetup('try');
  process.stdout.write(
    [
      `An empty install is at ${url.origin}/`,
      '',
      'The set-up code, made for this run only:',
      setupCode,
      '',
      'A made-up Google set-up, for the form that connects a Gmail mailbox:',
      `  Client ID:     ${setup.client_id}`,
      `  Client secret: ${setup.client_secret}`,
      'The pretend Google page that opens offers a work and a home account. Nothing there is Google.',
      '',
      'This runtime does not run the schedule: press Check now on Mailboxes to notice the made-up mail.',
      'The set-up guide, guides/set-up.md, walks through every step. Stop with Ctrl+C.',
      '',
    ].join('\n'),
  );
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : 'The install did not start.'}\n`);
  await stop(1);
}
