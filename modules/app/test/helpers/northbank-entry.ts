import { program } from '../../../host/src/worker.ts';
import { OPERATION_PATH, SESSION_COOKIE } from '../../../host/src/addresses.ts';
import { originalAddress } from '../../../connections/src/google.ts';
import { gmailReader } from '../../../sources/src/reader.ts';
import { pretendGmail } from '../../../connections/test/helpers/pretend-gmail.ts';
import { PRETEND_ACCOUNTS, pretendGoogle } from '../../../connections/test/helpers/pretend-google.ts';
import type { Answer } from '../../../../contracts/operation.ts';
import { northbank, northbankMailboxAddress, northbankMorning } from '../fixtures/northbank.ts';

const gmail = pretendGmail({ minimal: 'everything', fields: 'ignored' });
const app = program(gmailReader, pretendGoogle({ gmail }));
let filled = false;

type SampleEnv = Env & { NORTHBANK_COOKIE_SCOPE?: string; NORTHBANK_MORNING?: string };

// Use the first request's clock, as the runtime has no wall clock at import.
export default {
  async fetch(request, env, ctx): Promise<Response> {
    if (!filled) {
      const morning = env.NORTHBANK_MORNING === undefined ? northbankMorning() : Number(env.NORTHBANK_MORNING);
      const mailbox = gmail.mailbox(PRETEND_ACCOUNTS.work);
      for (const mail of northbank.mail) {
        mailbox.add({
          id: mail.id, thread: mail.id, labels: ['INBOX'], at: morning - mail.minutesAgo * 60_000, says: mail.subject,
          words: { sender: `${mail.sender} <${mail.address}>`, subject: mail.subject, body: mail.body },
          headers: [{ name: 'Message-ID', value: `<${mail.id}@northbank-workshop.example>` }],
        });
      }
      filled = true;
    }
    const scope = env.NORTHBANK_COOKIE_SCOPE;
    const sampleCookie = scope === undefined ? SESSION_COOKIE : `northbank_${scope}`;
    if (scope !== undefined && request.headers.has('cookie')) {
      // Browsers share cookies across ports on one host. The sample consumes
      // only its own cookie and leaves other local Diligent sessions alone.
      const cookie = request.headers.get('cookie')!.split(';').map((part) => part.trim())
        .find((part) => part.startsWith(`${sampleCookie}=`));
      const headers = new Headers(request.headers);
      headers.delete('cookie');
      if (cookie !== undefined) headers.set('cookie', SESSION_COOKIE + cookie.slice(sampleCookie.length));
      request = new Request(request, { headers });
    }
    let response = await app.fetch!(request, env, ctx);
    const cookie = response.headers.get('set-cookie');
    if (scope !== undefined && cookie?.startsWith(`${SESSION_COOKIE}=`)) {
      response = new Response(response.body, response);
      response.headers.set('set-cookie', sampleCookie + cookie.slice(SESSION_COOKIE.length));
    }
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
} satisfies ExportedHandler<SampleEnv>;
