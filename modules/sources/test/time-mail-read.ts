// Times the Mail tab's reads, and a change of 50 conversations, inside the local runtime, workerd, and prints
// what it finds: `node modules/sources/test/time-mail-read.ts`. It is not one
// of the tests, which do not time anything. Pass `draft-save` to time the
// 40,000-byte reply replacement alone. The runtime is started the way the
// test installs are, with its logs and records inside a test folder, and
// stopped when the timings are back. See `helpers/timing-entry.ts`.
import path from 'node:path';
import { REPOSITORY, newFolder, sendHere } from '../../host/test/helpers/local-install.ts';

const { createTestHarness } = await import('wrangler');
const server = createTestHarness({
  root: newFolder('timing-root'),
  workers: [{ config: { name: 'diligent-timing', main: path.join(REPOSITORY, 'modules/sources/test/helpers/timing-entry.ts'), compatibility_date: '2026-11-27', send_metrics: false } }],
} as never);
try {
  const { url } = await server.listen();
  const response = await sendHere(process.argv[2] === 'draft-save' ? new URL('/draft-save', url) : url);
  console.log(JSON.stringify(await response.json(), null, 2));
} finally {
  await server.close();
}
