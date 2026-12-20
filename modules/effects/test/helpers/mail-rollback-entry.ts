import { pretendGmail } from '../../../connections/test/helpers/pretend-gmail.ts';

// The archived Worker runs its own program and Google adapter. Keep the same
// pretend provider across Worker swaps by transferring its mailbox snapshot.
export function mailRollbackProvider(account: string) {
  let lose: 'copy' | 'draft' | undefined;
  const gmail = pretendGmail({
    minimal: 'everything', fields: 'ignored',
    behave({ method }, url) {
      if (method === 'POST' && lose === 'copy' && url.pathname.endsWith('/messages/send')) {
        lose = undefined;
        return { status: 503, sendBeforeAnswer: true };
      }
      if (method === 'POST' && lose === 'draft' && url.pathname.endsWith('/drafts/send')) {
        lose = undefined;
        return { status: 503 };
      }
      return 'answer';
    },
  });

  function entry<Bindings>(worker: ExportedHandler<Bindings>): ExportedHandler<Bindings> {
    return {
      ...worker,
      async fetch(request, env, ctx) {
        const { pathname } = new URL(request.url);
        if (pathname === '/__test/mail-state') {
          if (request.method === 'GET') return Response.json(gmail.snapshot(account));
          gmail.restore(account, await request.json());
          return new Response(null, { status: 204 });
        }
        if (pathname === '/__test/mail-writes') {
          return Response.json(gmail.requests.filter(({ method, url }) =>
            method === 'DELETE' || (method === 'POST' && url.endsWith('/send')),
          ).map(({ method, url }) => [method, new URL(url).pathname]));
        }
        if (pathname === '/__test/lose-copy' || pathname === '/__test/lose-draft') {
          lose = pathname === '/__test/lose-copy' ? 'copy' : 'draft';
          return new Response(null, { status: 204 });
        }
        if (pathname === '/__test/mail-seed') {
          const box = gmail.mailbox(account);
          for (const id of ['expiry-original', 'disconnect-original', 'reset-original', 'prepared-original']) {
            box.add({ id, thread: id, at: Date.now(), labels: ['INBOX'], says: 'Fictional order',
              words: { sender: 'Yard <orders@example.test>', subject: 'Fictional order', body: 'Ready.' },
              headers: [{ name: 'Message-ID', value: `<${id}@example.test>` }] });
          }
          return new Response(null, { status: 204 });
        }
        return worker.fetch!(request, env, ctx);
      },
    };
  }
  return { entry, gmail };
}
