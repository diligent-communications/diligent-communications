// A test-only entry file: the same program, with the pretend mail provider as
// its reader. A test names this file as the entry when it needs the words of
// a pretend mail to come out of a running install. The real entry is
// modules/host/src/worker.ts, which the settings file at the root names, and
// nothing a running install can be given swaps one for the other.
import { program } from '../../../host/src/worker.ts';
import { pretendReader } from './pretend-mails.ts';

const reader = pretendReader();

export default program(() => reader);
