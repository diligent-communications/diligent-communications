import { githubIssues } from '../../../connections/src/github.ts';
import { pretendGoogle } from '../../../connections/test/helpers/pretend-google.ts';
import { program } from '../../../host/src/worker.ts';
import { fictionalGitHubBindings } from '../../../host/test/helpers/github-entry.ts';
import { sendHere } from '../../../host/test/helpers/send-here.ts';
import { gmailReader } from '../../../sources/src/reader.ts';
import { openNorthbankMail } from './northbank-mail.ts';

let app: ReturnType<typeof program> | undefined;

export default {
  async fetch(request, env, ctx) {
    if (new URL(request.url).pathname === '/__test/northbank-github-provider' && request.method === 'POST') {
      const origin = await request.text();
      if (app !== undefined || !/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) return new Response(null, { status: 400 });
      const provider = new URL('/__test/github/provider', origin);
      const gmail = await openNorthbankMail();
      app = program(gmailReader, pretendGoogle({ gmail }), undefined, (currentEnv) => githubIssues({
        ...fictionalGitHubBindings,
        ...(currentEnv.GITHUB_ISSUE_DIRECT_AGENT_IDS === undefined ? {} : { GITHUB_ISSUE_DIRECT_AGENT_IDS: currentEnv.GITHUB_ISSUE_DIRECT_AGENT_IDS }),
        ...(currentEnv.GITHUB_ISSUE_WORKSPACE_ORIGIN === undefined ? {} : { GITHUB_ISSUE_WORKSPACE_ORIGIN: currentEnv.GITHUB_ISSUE_WORKSPACE_ORIGIN }),
      }, (outbound) => sendHere(new Request(provider, outbound))));
      return new Response(null, { status: 204 });
    }
    if (app === undefined) return new Response(null, { status: 503 });
    return app.fetch!(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
