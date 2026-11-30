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
// The trial is kept apart from anything of the person's own. It prints the
// commands to use, each naming this install: a command-line folder of its
// own, so the person's own session and kept agents are never read or
// replaced; agent names and an agent-tool name of its own; folders of its own
// for Claude Code's and Codex's settings; and a private browser window.
//
// The install answers on this PC's own address only. Its database lives in
// memory and its files, the trial's folders among them, in one temporary
// folder, which is removed when it stops, if it can be. Stop it with Ctrl+C.
// It also stops by itself after an hour, so a forgotten one does not keep
// running.
import path from 'node:path';
import { THIS_PC } from '../src/addresses.ts';
import { pretendSetup } from '../../connections/test/helpers/pretend-google.ts';
// Importing this sets up the safety the tests keep: one temporary folder, and
// the local tooling's records, reports and network look-ups switched off.
import { REPOSITORY, madeUp, madeUpKey, newFolder } from './helpers/local-install.ts';

const ENTRY = 'modules/host/test/helpers/try-entry.ts';

// The agent's name and the agent-tool name the trial uses, so it replaces
// nothing a recipe made.
export const TRIAL_AGENT = 'try-sorter';
export const TRIAL_TOOL = 'diligent-try';

// What the trial prints: where it is, and every command to use, each kept
// apart from the person's own.
export function trialLines(options: { origin: string; setupCode: string; setup: { client_id: string; client_secret: string }; cliHome: string; clientHome: string; repository: string }): string[] {
  const { origin, setupCode, setup, cliHome, clientHome, repository } = options;
  const bin = `node "${path.join(repository, 'modules/cli/src/bin.ts').replaceAll('\\', '/')}"`;
  const claudeHome = path.join(clientHome, 'claude');
  const codexHome = path.join(clientHome, 'codex');
  return [
    `An empty install is at ${origin}/`,
    '',
    'Open it in a private window, or a browser profile of its own, so its sign-in is kept apart from any other Diligent install\'s.',
    '',
    'The set-up code, made for this run only:',
    setupCode,
    '',
    'A made-up Google set-up, for the form that connects a Gmail mailbox:',
    `  Client ID:     ${setup.client_id}`,
    `  Client secret: ${setup.client_secret}`,
    'The pretend Google page that opens offers a work and a home account. Nothing there is Google.',
    'This runtime does not run the schedule: press Check now on Mailboxes to notice the made-up mail.',
    '',
    "At a command line, first use the trial's own folder, so your own session and kept agents are never read or replaced.",
    'In PowerShell:',
    `  $env:DILIGENT_HOME = '${cliHome}'`,
    'Or in another shell:',
    `  export DILIGENT_HOME='${cliHome}'`,
    'Then each command names this install:',
    `  ${bin} --install ${origin} password_set --code`,
    `  ${bin} --install ${origin} agent_create --name ${TRIAL_AGENT} --level prepare`,
    `  ${bin} --install ${origin} mcp --token`,
    '',
    "To have Claude Code sort, keep its settings in the trial's own folder for this shell, then add the bridge:",
    `  $env:CLAUDE_CONFIG_DIR = '${claudeHome}'   (or: export CLAUDE_CONFIG_DIR='${claudeHome}')`,
    `  claude mcp add --transport stdio --scope user ${TRIAL_TOOL} --env "DILIGENT_HOME=${cliHome}" -- ${bin} mcp --agent ${TRIAL_AGENT}`,
    "Or Codex, with its settings in the trial's own folder:",
    `  $env:CODEX_HOME = '${codexHome}'   (or: export CODEX_HOME='${codexHome}')`,
    `  codex mcp add ${TRIAL_TOOL} --env "DILIGENT_HOME=${cliHome}" -- ${bin} mcp --agent ${TRIAL_AGENT}`,
    'Each signs in again in its own folder. Then ask it to sort, following guides/sorting.md.',
    '',
    "The trial adds no Orca bot tool, because a bot's tools belong to a real bot.",
    "When this stops, the trial's folders go with it. Stop with Ctrl+C.",
    '',
  ];
}

async function main(): Promise<void> {
  // The repository's own settings, with this entry file and the two secrets
  // made for this run, and nothing else, as a test install is given them. The
  // root is an empty folder, so the checkout's own secrets file is never read.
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
    const lines = trialLines({ origin: url.origin, setupCode, setup: pretendSetup('try'), cliHome: newFolder('try-cli'), clientHome: newFolder('try-clients'), repository: REPOSITORY });
    process.stdout.write(lines.join('\n'));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : 'The install did not start.'}\n`);
    await stop(1);
  }
}

if (import.meta.main) {
  await main();
}
