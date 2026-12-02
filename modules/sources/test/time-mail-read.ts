// Times the Mail tab's reads, and a change of 50 conversations, inside the local runtime, workerd, and prints
// what it finds: `node modules/sources/test/time-mail-read.ts`. It is not one
// of the tests, which do not time anything. Pass `draft-save` to time the
// 40,000-byte reply replacement alone, or `mail-send` to time one send of a
// draft with 100 recipients. The runtime is started the way the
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
  const alone = process.argv[2] === 'draft-save' || process.argv[2] === 'mail-send' ? process.argv[2] : null;
  const response = await sendHere(alone === null ? url : new URL(`/${alone}`, url));
  console.log(JSON.stringify(await response.json(), null, 2));
} finally {
  await server.close();
}
