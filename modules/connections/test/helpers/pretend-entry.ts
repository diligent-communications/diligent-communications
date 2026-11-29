// A test-only entry file: the same program, with the pretend mail provider as
// its reader and the pretend Google as its way to Google, its sign-in and its
// mail, and with the pretend Google page on the install itself. The pretend
// Gmail behind it holds a few invented messages for each of the two pretend
// accounts. A test, or the script that shows the screen, names this file as
// the entry. The real entry is modules/host/src/worker.ts, which the settings
// file at the root names, and nothing a running install can be given swaps
// one for the other.
import { RETURN_PATH } from '../../../host/src/addresses.ts';
import { program } from '../../../host/src/worker.ts';
import { pretendReader } from '../../../sources/test/helpers/pretend-mails.ts';
import { pretendGmail } from './pretend-gmail.ts';
import { PRETEND_ACCOUNTS, PRETEND_PAGE, pretendGoogle, pretendPage } from './pretend-google.ts';

const gmail = pretendGmail();

// The runtime reads the clock as 1970 while a module loads, so the invented
// mail is put in on the first request, with times before that request.
let filled = false;
function fill(): void {
  if (filled) {
    return;
  }
  filled = true;
  const hour = 3_600_000;
  const now = Date.now();
  const work = gmail.mailbox(PRETEND_ACCOUNTS.work);
  work.add({ id: 'pw00000001', at: now - 30 * hour, labels: ['INBOX', 'CATEGORY_UPDATES'], says: 'The flagstone for the Ferrant job is ready to collect from the yard.' });
  work.add({ id: 'pw00000002', at: now - 6 * hour, labels: ['SENT'], says: 'We can start the deck on Monday if the weather holds.' });
  work.add({ id: 'pw00000003', at: now - 20 * 24 * hour, says: 'An old quote from last month.' });
  work.add({ id: 'pw00000004', at: now - 2 * hour, labels: ['SPAM'], says: 'You have won a cruise.' });
  const home = gmail.mailbox(PRETEND_ACCOUNTS.home);
  home.add({ id: 'ph00000001', at: now - 3 * hour, says: 'The water bill for November is ready to view.' });
  home.add({ id: 'ph00000002', at: now - 1 * hour, labels: ['DRAFT'], says: 'A note not yet sent.' });
}

const inner = program(pretendReader(), pretendGoogle({ gmail }));

export default {
  async fetch(request, env, ctx): Promise<Response> {
    fill();
    const url = new URL(request.url);
    if (url.pathname === PRETEND_PAGE && request.method === 'GET') {
      return pretendPage(url, RETURN_PATH);
    }
    return inner.fetch!(request, env, ctx);
  },
  async scheduled(controller, env, ctx): Promise<void> {
    fill();
    await inner.scheduled!(controller, env, ctx);
  },
} satisfies ExportedHandler<Env>;
