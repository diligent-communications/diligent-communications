import { program } from '../../../host/src/worker.ts';
import { gmailReader } from '../../../sources/src/reader.ts';
import { pretendGmail } from '../../../connections/test/helpers/pretend-gmail.ts';
import { PRETEND_ACCOUNTS, pretendGoogle } from '../../../connections/test/helpers/pretend-google.ts';
import { northbank, northbankMorning } from '../fixtures/northbank.ts';

const gmail = pretendGmail({ minimal: 'everything', fields: 'ignored' });
const app = program(gmailReader, pretendGoogle({ gmail }));
let filled = false;

// Use the first request's clock, as the runtime has no wall clock at import.
export default {
  fetch(request, env, ctx): Response | Promise<Response> {
    if (!filled) {
      const morning = northbankMorning();
      const mailbox = gmail.mailbox(PRETEND_ACCOUNTS.work);
      for (const mail of northbank.mail) {
        mailbox.add({
          id: mail.id, thread: mail.id, labels: ['INBOX'], at: morning - mail.minutesAgo * 60_000, says: mail.subject,
          words: { sender: `${mail.sender} <${mail.address}>`, subject: mail.subject, body: mail.body },
        });
      }
      filled = true;
    }
    return app.fetch!(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
