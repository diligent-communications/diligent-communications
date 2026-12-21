// A test-only command line entry: the same program, with the disposable
// attachment fixture's operation beside the shared catalog. Only the fixture
// test starts it, as an agent's bridge; the production entry names no such
// operation, and nothing an install is given can add one.
import path from 'node:path';
import { run } from '../../../cli/src/diligent.ts';
import { operationList } from '../../../operations/src/list.ts';
import { fixtureAttachmentReadOperation } from '../../../sources/src/fixture-attachment-read.ts';

const home = process.env.DILIGENT_HOME;
if (home === undefined || home === '') {
  throw new Error('The test entry needs DILIGENT_HOME.');
}

process.exitCode = await run({
  args: process.argv.slice(2),
  home: path.resolve(home),
  ask: async () => {
    throw new Error('The fixture bridge asks for no secret.');
  },
  print: (text) => process.stdout.write(`${text}\n`),
  say: (text) => process.stderr.write(`${text}\n`),
  // The runtime's fetch, as the production entry uses it: this is the command
  // line, so it is the command that sends its own requests.
  fetch,
  operations: [...operationList, fixtureAttachmentReadOperation],
});
