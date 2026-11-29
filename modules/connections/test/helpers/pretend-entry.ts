// A test-only entry file: the same program, with the pretend mail provider as
// its reader and the pretend Google as its way to Google, its sign-in and its
// mail, and with the pretend Google page on the install itself. The pretend
// Gmail behind it holds the pretend mailbox's mail for each of the two pretend
// accounts, and three it leaves out: an old one, spam and a draft. It answers
// each message whole, its subject, sender and body included, and ignores
// `fields`, so a mail's words reach the program and a search can show none is
// kept. A test, or the script that shows the screen,
// names this file as the entry. The real entry is modules/host/src/worker.ts,
// which the settings file at the root names, and nothing a running install can
// be given swaps one for the other.
import { RETURN_PATH } from '../../../host/src/addresses.ts';
import { program } from '../../../host/src/worker.ts';
import { HOME, MAILS, WORK, pretendReader } from '../../../sources/test/helpers/pretend-mails.ts';
import { pretendGmail } from './pretend-gmail.ts';
import type { PretendMailbox } from './pretend-gmail.ts';
import { PRETEND_ACCOUNTS, PRETEND_PAGE, pretendGoogle, pretendPage } from './pretend-google.ts';

const gmail = pretendGmail({ minimal: 'everything', fields: 'ignored' });

// The runtime reads the clock as 1970 while a module loads, so the mail is
// put in on the first request, with times before that request.
let filled = false;
function fill(): void {
  if (filled) {
    return;
  }
  filled = true;
  const hour = 3_600_000;
  const now = Date.now();
  const boxes: Record<string, PretendMailbox> = { [WORK]: gmail.mailbox(PRETEND_ACCOUNTS.work), [HOME]: gmail.mailbox(PRETEND_ACCOUNTS.home) };
  for (const mail of MAILS) {
    boxes[mail.account]?.add({ id: mail.provider_id, ...(mail.thread === null ? {} : { thread: mail.thread }), labels: mail.hints, at: now - mail.hoursAgo * hour, says: mail.says });
  }
  boxes[WORK]!.add({ id: 'pw-old-0001', at: now - 20 * 24 * hour, says: 'An old quote from last month.' });
  boxes[WORK]!.add({ id: 'pw-spam-0001', at: now - 2 * hour, labels: ['SPAM'], says: 'You have won a cruise.' });
  boxes[HOME]!.add({ id: 'ph-draft-0001', at: now - 1 * hour, labels: ['DRAFT'], says: 'A note not yet sent.' });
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
