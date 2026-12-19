import { program } from '../../../host/src/worker.ts';
import { OPERATION_PATH, SESSION_COOKIE } from '../../../host/src/addresses.ts';
import { originalAddress } from '../../../connections/src/google.ts';
import { gmailReader } from '../../../sources/src/reader.ts';
import { pretendGoogle } from '../../../connections/test/helpers/pretend-google.ts';
import { simulate, simulatedPhone, SIMULATED_PHONE_PATH, SIMULATED_RADIO_SCHEMA } from '../../../host/test/helpers/assembly-sms.ts';
import type { Answer } from '../../../../contracts/operation.ts';
import { northbank, northbankMailboxAddress } from '../fixtures/northbank.ts';
import { openNorthbankGitHub } from './northbank-github.ts';
import { openNorthbankMail } from './northbank-mail.ts';

type SampleEnv = Env & {
  NORTHBANK_COOKIE_SCOPE?: string;
  NORTHBANK_MORNING?: string;
  NORTHBANK_MAIL?: D1Database;
  NORTHBANK_MAIL_SAMPLE?: string;
  NORTHBANK_MAIL_MODE?: string;
  NORTHBANK_LATE_REPLACEMENT?: string;
};

// Use the first request's clock, as the runtime has no wall clock at import.
async function openSample(env: SampleEnv) {
  const { NORTHBANK_MAIL: db, NORTHBANK_MAIL_SAMPLE: sample, NORTHBANK_MAIL_MODE: mode, NORTHBANK_LATE_REPLACEMENT: late } = env;
  const morning = env.NORTHBANK_MORNING === undefined ? undefined : Number(env.NORTHBANK_MORNING);
  if (db === undefined && sample === undefined && mode === undefined && late === undefined) {
    const gmail = await openNorthbankMail(morning);
    return { app: program(gmailReader, pretendGoogle({ gmail })), phone: false, mailWrites: undefined };
  }
  if (db === undefined || sample === undefined || morning === undefined || (mode !== 'fresh' && mode !== 'reopen') ||
      (late !== undefined && late !== 'armed')) {
    throw new Error('Incomplete Northbank launcher settings.');
  }
  const gmail = await openNorthbankMail(morning, { db, sample, reopen: mode === 'reopen', lateReplacement: late === 'armed' });
  const github = await openNorthbankGitHub(db);
  if (mode === 'fresh') await env.DB.prepare(SIMULATED_RADIO_SCHEMA).run();
  else await env.DB.prepare('SELECT intent, attempt, phone, receipt FROM assembly_sms_radio LIMIT 0').all();
  return { app: program(gmailReader, pretendGoogle({ gmail }), undefined, () => github, simulate), phone: true, mailWrites: gmail.mailWrites };
}

let opened: ReturnType<typeof openSample> | undefined;

export default {
  async fetch(request, env, ctx): Promise<Response> {
    let sample;
    try {
      sample = await (opened ??= openSample(env));
    } catch {
      return Response.json({ result: 'unavailable', description: 'The fictional Northbank state could not be opened.' }, { status: 503 });
    }
    const path = new URL(request.url).pathname;
    if (sample.phone && path === SIMULATED_PHONE_PATH) return simulatedPhone(request, env);
    if (sample.mailWrites && path === '/_northbank_mail_writes' && request.method === 'GET') return Response.json(sample.mailWrites());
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
    let response = await sample.app.fetch!(request, env, ctx);
    const cookie = response.headers.get('set-cookie');
    if (scope !== undefined && cookie?.startsWith(`${SESSION_COOKIE}=`)) {
      response = new Response(response.body, response);
      response.headers.set('set-cookie', sampleCookie + cookie.slice(SESSION_COOKIE.length));
    }
    if (!response.ok || path !== `${OPERATION_PATH}source_open`) return response;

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
