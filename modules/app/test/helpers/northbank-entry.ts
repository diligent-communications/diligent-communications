import { program } from '../../../host/src/worker.ts';
import { OPERATION_PATH } from '../../../host/src/addresses.ts';
import { originalAddress } from '../../../connections/src/google.ts';
import { gmailReader } from '../../../sources/src/reader.ts';
import { pretendGmail } from '../../../connections/test/helpers/pretend-gmail.ts';
import { PRETEND_ACCOUNTS, pretendGoogle } from '../../../connections/test/helpers/pretend-google.ts';
import type { Answer } from '../../../../contracts/operation.ts';
import { northbank, northbankMailboxAddress, northbankMorning } from '../fixtures/northbank.ts';

const gmail = pretendGmail({ minimal: 'everything', fields: 'ignored' });
const app = program(gmailReader, pretendGoogle({ gmail }));
let filled = false;

// Use the first request's clock, as the runtime has no wall clock at import.
export default {
  async fetch(request, env, ctx): Promise<Response> {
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
    const response = await app.fetch!(request, env, ctx);
    if (!response.ok || new URL(request.url).pathname !== `${OPERATION_PATH}source_open`) return response;

    // Keep the normal sign-in and reachability checks. Show the complete seeded
    // email in the Source slot instead of handing out a Gmail URL for it.
    const answer = await response.clone().json<Answer>();
    if (answer.result !== 'open_this') return response;
    const mail = northbank.mail.find((one) => originalAddress(northbankMailboxAddress, one.id) === answer.address);
    if (mail === undefined) return response;
    return Response.json({ result: 'offline_copy', description: `${mail.subject}. ${mail.body}` } satisfies Answer, {
      status: response.status,
      headers: response.headers,
    });
  },
} satisfies ExportedHandler<Env>;
