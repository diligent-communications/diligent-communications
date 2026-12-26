import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { madeUp, newFolder, REPOSITORY, sendHere } from '../../../host/test/helpers/local-install.ts';
import type { Database } from '../../../host/test/helpers/local-install.ts';
import { screen } from '../../../host/test/helpers/ways.ts';
import { northbank } from '../fixtures/northbank.ts';
import type { NorthbankInstall } from '../try-diligent.ts';
import { northbankFolder, openNorthbankWorkspace } from './northbank-workspace.ts';
import type { Sample } from './northbank-workspace.ts';

async function startHost(data: string, cookieScope: string, sample: Sample, revision: string, reopen: boolean, lateReplacement: boolean) {
  const { experimental_readRawConfig, getPlatformProxy, unstable_startWorker } = await import('wrangler');
  const { compatibility_date, compatibility_flags, assets } = experimental_readRawConfig({
    config: path.join(REPOSITORY, 'wrangler.jsonc'),
  }).rawConfig;
  // Read the app's runtime and asset settings. Give the sample its own config
  // root with no account, remote bindings, local secrets files or triggers.
  const config = path.join(newFolder('northbank-host'), 'wrangler.json');
  writeFileSync(config, JSON.stringify({
    name: 'diligent-northbank',
    main: path.join(import.meta.dirname, 'northbank-entry.ts'),
    compatibility_date,
    compatibility_flags,
    assets: { ...assets, directory: path.join(REPOSITORY, assets!.directory!) },
    d1_databases: [
      { binding: 'DB', database_name: 'northbank', database_id: 'northbank-sample' },
      { binding: 'NORTHBANK_MAIL', database_name: 'northbank-mail', database_id: 'northbank-fictional-mail' },
    ],
  }));
  const envFiles = [path.join(path.dirname(config), 'no-secrets.env')];
  const setupCode = madeUp('northbank-setup');
  const host = await unstable_startWorker({
    config,
    envFiles,
    bindings: {
      SETUP_CODE: { type: 'secret_text', value: setupCode },
      SIGN_IN_KEY: { type: 'secret_text', value: sample.signInKey },
      NORTHBANK_COOKIE_SCOPE: { type: 'plain_text', value: cookieScope },
      NORTHBANK_MORNING: { type: 'plain_text', value: String(sample.morning) },
      NORTHBANK_MAIL_SAMPLE: { type: 'plain_text', value: createHash('sha256')
        .update(JSON.stringify([cookieScope, revision, sample.signInKey, sample.morning, sample.expiresAt])).digest('hex') },
      HOSTED_SMS: { type: 'plain_text', value: 'on' },
      NORTHBANK_MAIL_MODE: { type: 'plain_text', value: reopen ? 'reopen' : 'fresh' },
      ...(lateReplacement ? { NORTHBANK_LATE_REPLACEMENT: { type: 'plain_text', value: 'armed' } } : {}),
    },
    dev: {
      persist: data, server: { hostname: '127.0.0.1', port: 0 },
      logLevel: 'none', watch: false, inspector: false, remote: false, enableContainers: false,
    },
  });
  let seedDatabase: Awaited<ReturnType<typeof getPlatformProxy<{ DB: Database }>>> | undefined;
  async function closeSeedDatabase() {
    await seedDatabase?.dispose();
    seedDatabase = undefined;
  }
  try {
    await host.ready;
    const url = await host.url;
    assert.equal(url.hostname, '127.0.0.1', 'The Northbank Host must listen on IPv4 loopback.');
    return {
      origin: url.origin,
      setupCode,
      fetch: (target: string, init?: RequestInit) => sendHere(new URL(target, url), init),
      async database() {
        // Used only during initial seeding. Both runtimes open the same local
        // D1 file. Seed operations are sent and awaited one at a time.
        seedDatabase ??= await getPlatformProxy<{ DB: Database }>({
          configPath: config, envFiles, persist: { path: path.join(data, 'v3') }, remoteBindings: false,
        });
        return seedDatabase.env.DB;
      },
      closeSeedDatabase,
      async close() {
        try {
          await closeSeedDatabase();
        } finally {
          await host.dispose();
        }
      },
    };
  } catch (error) {
    await host.dispose();
    throw error;
  }
}

const signals = ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK'] as const;

export async function launchNorthbank(
  seed: (install: NorthbankInstall, password: string, morning: number) => Promise<Map<string, string>>, lateReplacement = false,
) {
  const git = (args: string[]) => execFileSync('git', args, { cwd: REPOSITORY, encoding: 'utf8' }).trim();
  const revision = git(['rev-parse', 'HEAD']);
  const dirty = git(['status', '--porcelain']).length > 0;
  // The restart suite gives each fixture a private TEMP. Use a short name
  // there to leave room for Miniflare's D1 database and journal filenames.
  const folder = process.env.NORTHBANK_RESTART_FIXTURE === '1'
    ? path.join(realpathSync(tmpdir()), 'nb')
    : northbankFolder();
  const workspace = openNorthbankWorkspace(folder, revision);
  if (workspace === null) {
    console.log('Northbank is already running or starting in this checkout. Use the URL in the original terminal.');
    return;
  }

  // Set the stop handlers before the Host starts. Even an early stop waits
  // for its owned runtime to dispose before releasing the workspace lock.
  const stopped = Promise.withResolvers<'manual' | 'expired'>();
  const stop = () => stopped.resolve('manual');
  for (const signal of signals) process.on(signal, stop);
  let host: Awaited<ReturnType<typeof startHost>> | undefined;
  let deadline: NodeJS.Timeout | undefined;
  let discard = false;
  try {
    const now = Date.now();
    const saved = workspace.resume(now);
    const sample = saved ?? workspace.newSample(now);
    discard = saved === undefined;
    host = await startHost(workspace.data, workspace.cookieScope, sample, revision, saved !== undefined, lateReplacement);
    if (saved === undefined) {
      const matters = await seed(host, sample.password, sample.morning);
      await host.closeSeedDatabase();
      const owner = screen(host);
      assert.equal((await owner.call('sign_in', { password: sample.password })).result, 'signed_in');
      const matter = matters.get('pour');
      assert.ok(matter);
      const { repository_id, number, id } = northbank.issue;
      const target = { matter, repository_id, number };
      const checked = await owner.call('github_issue_lookup', target);
      assert.equal(checked.result, 'issue_found', checked.description);
      assert.equal(checked.issue_id, id);
      const linked = await owner.call('github_issue_attach', { ...target, issue_id: id, confirm: true });
      assert.equal(linked.result, 'issue_attached', linked.description);
      workspace.save(sample);
    } else {
      const check = await screen(host).call('sign_in', { password: sample.password });
      assert.equal(check.result, 'signed_in', `The saved Northbank workspace could not sign in. ${check.description ?? ''}`);
    }

    const remaining = sample.expiresAt - Date.now();
    discard = remaining <= 0;
    if (discard) {
      console.log('Northbank expired while reopening. Run the same command for a fresh sample.');
      return;
    }
    deadline = setTimeout(() => stopped.resolve('expired'), remaining);
    console.log([
      'Diligent Communications · Northbank Workshop development sample',
      `Revision ${revision}${dirty ? ' (with local changes)' : ''}`,
      'Fictional Brief, mail, texts and voicemail. Mail and capture are simulated. Use only made-up data.',
      'SMS approvals stay in the local hosted SMS outbox.',
      'Resume save checks for the exact Gmail draft after a replacement save times out.',
      ...(lateReplacement ? ['Late replacement armed once for the fictional concrete dispatch reply.'] : []),
      `${saved === undefined ? 'New workspace' : 'Reopened workspace'}. Expires ${new Date(sample.expiresAt).toISOString()}.`,
      `Open ${host.origin}/`,
      'Choose Already set up and use this temporary sample password:',
      sample.password,
      'Press Enter to stop, or Ctrl+C. Close the sample tab.',
      'Reopen from this checkout using the same regression runner options.',
    ].join('\n'));
    process.stdin.once('data', stop);
    process.stdin.resume();
    discard = (await stopped.promise) === 'expired' || Date.now() >= sample.expiresAt;
  } finally {
    try {
      await host?.close();
      if (discard) workspace.discard();
    } finally {
      clearTimeout(deadline);
      process.stdin.off('data', stop);
      process.stdin.pause();
      for (const signal of signals) process.off(signal, stop);
      workspace.close();
    }
  }
  console.log(discard ? 'Northbank expired. Run the same command to start fresh.' : 'Northbank stopped. Reopen before the displayed expiry.');
}
