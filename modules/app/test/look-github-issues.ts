// Opens the real Brief on loopback with made-up matters and a fake GitHub.
import { loadMadeUpBrief } from '../../brief/test/helpers/made-up.ts';
import { madeUp, startInstall } from '../../host/test/helpers/local-install.ts';
import { screen } from '../../host/test/helpers/ways.ts';

const install = await startInstall({
  testEntry: 'modules/host/test/helpers/github-entry.ts',
  vars: {
    GITHUB_ISSUE_REPOSITORY: 'example-org/private-tasks',
    GITHUB_ISSUE_REPOSITORY_ID: '994',
    GITHUB_ISSUE_TOKEN: 'synthetic-provider-secret',
    GITHUB_ISSUE_CREATION_ENABLED: process.argv.includes('--creation-off') ? 'false' : 'true',
  },
});
let stopping = false;
async function stop(code: number) {
  if (stopping) return;
  stopping = true;
  try {
    await install.close();
  } finally {
    process.exitCode = code;
  }
}
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK'] as const) {
  process.on(signal, () => void stop(0));
}
setTimeout(() => void stop(0), 60 * 60_000).unref();

try {
  const password = madeUp('look');
  const owner = screen(install);
  const set = await owner.call('password_set', { code: install.setupCode, password });
  if (set.result !== 'set') throw new Error('The synthetic owner password could not be set.');
  await loadMadeUpBrief(await install.database(), 'you');
  console.log(`The made-up Brief is at ${install.origin}/\nSynthetic password: ${password}\nStop with Ctrl+C.`);
} catch (error) {
  console.error(error);
  await stop(1);
}
