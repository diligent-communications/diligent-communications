// A test-only entry file: the same program, with the pretend mail provider as
// its reader and the pretend Google as its way to Google's sign-in, and with
// the pretend Google page on the install itself. A test, or the script that
// shows the screen, names this file as the entry. The real entry is
// modules/host/src/worker.ts, which the settings file at the root names, and
// nothing a running install can be given swaps one for the other.
import { RETURN_PATH } from '../../../host/src/addresses.ts';
import { program } from '../../../host/src/worker.ts';
import { pretendReader } from '../../../sources/test/helpers/pretend-mails.ts';
import { PRETEND_PAGE, pretendGoogle, pretendPage } from './pretend-google.ts';

const inner = program(pretendReader(), pretendGoogle());

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === PRETEND_PAGE && request.method === 'GET') {
      return pretendPage(url, RETURN_PATH);
    }
    return inner.fetch!(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
