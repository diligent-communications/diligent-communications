import { newMatterWrites } from '../../../brief/src/brief.ts';
import { githubIssues } from '../../../connections/src/github.ts';
import { fictionalGitHubBindings } from '../../../host/test/helpers/github-entry.ts';
import { sendHere } from '../../../host/test/helpers/send-here.ts';
import { program } from '../../../host/src/worker.ts';
import { linkWrite } from '../../../links/src/links.ts';
import { gmailReader } from '../../../sources/src/reader.ts';

let provider: URL | undefined;
const worker = program(gmailReader, undefined, undefined, () => githubIssues(fictionalGitHubBindings, async (request) => {
  if (provider === undefined) throw new Error('The fictional provider has not started.');
  return sendHere(new Request(provider, request));
}));

export default {
  async fetch(request, env, ctx) {
    const path = new URL(request.url).pathname;
    if (request.method === 'POST' && path === '/__test/customer-provider') {
      const origin = await request.text();
      if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) return new Response(null, { status: 400 });
      provider = new URL('/__test/github/provider', origin);
      return new Response(null, { status: 204 });
    }
    if (request.method === 'POST' && path === '/__test/customer-matters') {
      const now = new Date();
      const at = now.toISOString();
      const matters = [
        { id: 'gatetexts', title: 'Mira Sample: gate repair texts', messages: ['The gate sticks.', 'Use the north entrance.'] },
        { id: 'gatevoicemail', title: 'Mira Sample: gate repair voicemail', messages: ['Please call when the gate is ready.'] },
        { id: 'unrelatedquote', title: 'Mira Sample: separate fence quote', messages: [] },
      ];
      const writes = matters.flatMap(({ id, title, messages }) => [
        ...newMatterWrites({ id, title, version: 1, kind: 'reply', lane: 'work', next_action: '', owed_by: '',
          summary: '', latest_update: '', timing: '', state: 'open', snoozed_until: null, main_action: 'reply', notes: '', due: null, set_by_you: [] }, 'you', now),
        ...messages.map((quote, index) => linkWrite({ id: `${id}link${index}`, kind: 'message', matter: id,
          message: `${id}message${index}`, person: null, state: 'active', made_by: 'you', made_at: at,
          accepted_by: null, accepted_at: null, removed_by: null, removed_at: null, quote, sender: 'Mira Sample', sent_at: at })),
      ]);
      await env.DB.batch(writes.map(({ sql, values }) => env.DB.prepare(sql).bind(...values)));
      return new Response(null, { status: 204 });
    }
    return worker.fetch!(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
