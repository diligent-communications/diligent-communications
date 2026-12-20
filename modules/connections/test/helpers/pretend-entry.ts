// A test-only entry file: the same program, with the real Gmail reader and the
// pretend Google as its way to Google, its sign-in and its mail, and with the
// pretend Google page on the install itself. The pretend Gmail behind it holds
// the pretend mailbox's mail, with its words, for the work and home pretend
// accounts, and three it leaves out: an old one, spam and a draft. The third
// pretend account holds one message of each shape the body's rule names. It
// answers each message whole, its subject, sender and body included, and
// ignores `fields`, so a mail's words reach the program and a search can show
// none is kept. A test, or the script that shows the screen, names this file
// as the entry. The real entry is modules/host/src/worker.ts,
// which the settings file at the root names, and nothing a running install can
// be given swaps one for the other.
import { RETURN_PATH } from '../../../host/src/addresses.ts';
import { program } from '../../../host/src/worker.ts';
import { REPLY_CLOCK } from '../../../effects/src/reply-recovery.ts';
import { gmailReader } from '../../../sources/src/reader.ts';
import { HOME, MAILS, WORK, bodyOf, senderOf, subjectOf } from '../../../sources/test/helpers/pretend-mails.ts';
import { GMAIL_BODY_LIMIT } from '../../src/google.ts';
import { NATIVE_DRAFT_SHAPES, WORDS, addNativeDraft, pretendGmail } from './pretend-gmail.ts';
import type { PretendMailbox } from './pretend-gmail.ts';
import { PRETEND_ACCOUNTS, PRETEND_PAGE, pretendGoogle, pretendPage } from './pretend-google.ts';

let loseCopyReply = false;
let copyHold: { stage: 'read' | 'send'; reached: boolean; released: boolean } | null = null;
let nextReplySave: 'gone' | 'refused' | 'late' | null = null;
let joinedReads: { path: string; format: string | null }[] | null = null;

// Each fake request polls its own timer so no Worker request awaits another
// request's IO objects.
async function waitForCopy(condition: () => boolean): Promise<boolean> {
  const until = Date.now() + 7_000;
  while (!condition()) {
    if (Date.now() >= until) return false;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return true;
}
const gmail = pretendGmail({
  minimal: 'everything',
  fields: 'ignored',
  async behave(request, url) {
    if (joinedReads !== null && request.method === 'GET' && /\/(messages|threads)\/[^/]+$/.test(url.pathname)) {
      joinedReads.push({ path: url.pathname, format: url.searchParams.get('format') });
    }
    if (nextReplySave === 'gone' && request.method === 'GET' && url.searchParams.getAll('metadataHeaders').includes('References')) {
      nextReplySave = null;
      return { status: 404, body: { error: { code: 404 } } };
    }
    if (nextReplySave !== null && nextReplySave !== 'gone' && request.method === 'POST' && url.pathname.endsWith('/drafts')) {
      const result = nextReplySave;
      nextReplySave = null;
      return result === 'late' ? 'late' : { status: 400, body: { error: { code: 400 } } };
    }
    const reading = request.method === 'GET' && url.searchParams.get('format') === 'raw' && /\/drafts\/[^/]+$/.test(url.pathname);
    const sending = request.method === 'POST' && /\/(?:messages|drafts)\/send$/.test(url.pathname);
    if (copyHold !== null && (copyHold.stage === 'read' ? reading : sending)) {
      const held = copyHold;
      held.reached = true;
      if (!await waitForCopy(() => held.released)) throw new Error('The simulated draft copy request was not released.');
    }
    if (loseCopyReply && sending) {
      loseCopyReply = false;
      return { status: 503, sendBeforeAnswer: true };
    }
    return 'answer';
  },
});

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
    const words = { sender: senderOf(mail), subject: subjectOf(mail), body: bodyOf(mail) };
    boxes[mail.account]?.add({ id: mail.provider_id, ...(mail.thread === null ? {} : { thread: mail.thread }), labels: mail.hints, at: now - mail.hoursAgo * hour, says: mail.says, words });
  }
  boxes[WORK]!.add({ id: 'pw-old-0001', at: now - 20 * 24 * hour, says: 'An old quote from last month.' });
  // A newsletter laid out as its sender laid it out, with an outside picture
  // and the parts the Mail tab's locked frame holds back. It is older than the
  // look back, so no check notices it and no sort is handed it: only the Mail
  // tab, which reads the mailbox live, shows it.
  boxes[WORK]!.add({ id: 'pw-pictures-0001', thread: 'pt-work-timber', labels: ['INBOX', 'CATEGORY_PERSONAL', 'Label_billing'], at: now - 16 * 24 * hour, body: 'pictures', words: { sender: 'Timber Yard <orders@pretend-pictures.example>', subject: 'Your timber order is confirmed', body: 'Your order for the porch steps ships on Tuesday.' }, says: 'Your order for the porch steps ships on Tuesday.', headers: [{ name: 'Message-ID', value: '<timber-order@example.test>' }] });
  // The person's own label the pretend mail carries.
  boxes[WORK]!.labels.push({ id: 'Label_billing', name: 'Billing', type: 'user', labelListVisibility: 'labelShow' });
  boxes[WORK]!.add({ id: 'pw-spam-0001', at: now - 2 * hour, labels: ['SPAM'], says: 'You have won a cruise.' });
  boxes[HOME]!.add({ id: 'ph-draft-0001', at: now - 1 * hour, labels: ['DRAFT'], says: 'A note not yet sent.' });
  // One message of each shape the body's rule names, in a mailbox of its own.
  const shapes = gmail.mailbox(PRETEND_ACCOUNTS.shapes);
  const drafts = gmail.mailbox(PRETEND_ACCOUNTS.drafts);
  for (const shape of NATIVE_DRAFT_SHAPES) addNativeDraft(drafts, shape);
  const sender = `Ines Varga <ines@${WORDS.sender}>`;
  for (const [index, [id, body, text]] of ([
    ['ps-both', 'both', `The lime delivery is on Tuesday. ${WORDS.body}`],
    ['ps-html', 'html', 'Bring the ladder.\n\nThe gate code is 4471.'],
    ['ps-none', 'neither', 'No words at all.'],
    ['ps-latin', 'latin1', 'Café crème, à côté du dépôt.'],
    ['ps-huge', 'huge', 'The price list is below.'],
  ] as const).entries()) {
    shapes.add({ id, at: now - (3 + index) * hour, body, words: { sender, subject: `Yard note ${index} ${WORDS.subject}`, body: text }, says: "Here's the price list you asked for, with this year's rates." });
  }
  const agentReads = gmail.mailbox(PRETEND_ACCOUNTS.agentReads);
  agentReads.add({ id: 'source-for-agent', at: now - hour });
  // A draft made in Gmail may have Bcc even though Diligent cannot save one with Bcc.
  for (const [id, version, bcc] of [
    ['draft-with-bcc', 'draft-version', 'hidden-one@example.test, hidden-two@example.test'],
    ['draft-with-long-bcc', 'long-draft-version', 'a'.repeat(GMAIL_BODY_LIMIT) + '@example.test'],
  ] as const) {
    const message = agentReads.add({ id: version, labels: ['DRAFT'], at: now - hour });
    agentReads.drafts.set(id, { raw: '', message, payload: {
      mimeType: 'multipart/alternative',
      headers: [
        { name: 'To', value: 'visible@example.test' },
        { name: 'Cc', value: 'copied@example.test' },
        { name: 'Bcc', value: bcc },
        { name: 'Subject', value: 'A draft subject' },
        { name: 'Message-ID', value: '<agent-read-draft@mail.gmail.com>' },
      ],
      parts: [{ mimeType: 'text/plain', body: { data: btoa('A draft body'), size: 12 } }],
    } });
  }
}

const inner = program(gmailReader, pretendGoogle({ gmail }));
// Use the synthetic Store clock that the Effects fixtures use for exact
// cutoffs. The value stays with this test store across a Host restart.
const timed = program(gmailReader, pretendGoogle({ gmail }), undefined, undefined, undefined,
  `COALESCE((SELECT at FROM fixture_clock), ${REPLY_CLOCK})`);
type PretendEnv = Env & { TEST_REPLY_RECOVERY_CLOCK?: 'scripted' };

export default {
  async fetch(request, env, ctx): Promise<Response> {
    fill();
    const url = new URL(request.url);
    if (url.pathname === '/__test/gmail-send-count' && request.method === 'GET') {
      return Response.json(gmail.requests.filter(({ method, url }) => method === 'POST' && /\/(?:drafts|messages)\/send$/.test(new URL(url).pathname)).length);
    }
    if (url.pathname === '/__test/gmail-create-count' && request.method === 'GET') {
      return Response.json(gmail.requests.filter(({ method, url }) => method === 'POST' && new URL(url).pathname.endsWith('/drafts')).length);
    }
    if (url.pathname === '/__test/reply-resume') {
      const box = gmail.mailbox(PRETEND_ACCOUNTS.work);
      if (request.method === 'GET') {
        return Response.json({
          drafts: [...box.drafts].filter(([, draft]) => !draft.message.deleted).map(([id, draft]) => ({ id, version: draft.message.id })),
          calls: gmail.requests.flatMap(({ method, url }) => {
            const { pathname, searchParams } = new URL(url);
            const draft = /\/drafts(?:\/[^/]+)?$/.exec(pathname)?.[0];
            return draft === undefined ? [] : [{ method, draft, format: searchParams.get('format') }];
          }),
        });
      }
      const draft = box.drafts.get(url.searchParams.get('draft') ?? '');
      if (request.method === 'POST' && draft !== undefined) {
        const result = url.searchParams.get('result');
        if (result === 'ambiguous') {
          box.drafts.set('resume-twin', { ...draft, message: { ...draft.message, id: 'resume-twin-version' } });
        } else if (result === 'clear') box.drafts.delete('resume-twin');
        else if (result === 'hide' || result === 'show') draft.message.deleted = result === 'hide';
        else if (result === 'wrong-parent' || result === 'restore-parent') {
          const header = draft.payload.headers.find(({ name }) => name.toLowerCase() === 'in-reply-to');
          if (header === undefined) return new Response(null, { status: 400 });
          header.value = result === 'wrong-parent' ? '<pw-exact-newer@example.test>' : '<pw-exact-older@example.test>';
        }
        else return new Response(null, { status: 400 });
        return new Response(null, { status: 204 });
      }
      return new Response(null, { status: 400 });
    }
    if (url.pathname === '/__test/next-reply-save' && request.method === 'POST') {
      const result = url.searchParams.get('result');
      if (result !== 'gone' && result !== 'refused' && result !== 'late') return new Response(null, { status: 400 });
      nextReplySave = result;
      return new Response(null, { status: 204 });
    }
    if (url.pathname === '/__test/lose-copy-send-reply' && request.method === 'POST') {
      loseCopyReply = true;
      return new Response(null, { status: 204 });
    }
    if (url.pathname === '/__test/hold-copy' && request.method === 'POST') {
      if (copyHold !== null) return new Response(null, { status: 409 });
      copyHold = { stage: url.searchParams.get('stage') === 'send' ? 'send' : 'read', reached: false, released: false };
      return new Response(null, { status: 204 });
    }
    if (url.pathname === '/__test/held-copy' && request.method === 'GET') {
      return Response.json(await waitForCopy(() => copyHold?.reached === true));
    }
    if (url.pathname === '/__test/release-copy' && request.method === 'POST') {
      if (copyHold !== null) copyHold.released = true;
      copyHold = null;
      return new Response(null, { status: 204 });
    }
    if (url.pathname === '/__test/replace-work-draft' && request.method === 'POST') {
      const { id, raw } = await request.json<{ id: string; raw: string }>();
      if (typeof id !== 'string' || !/^r-\d+$/.test(id)) return new Response(null, { status: 400 });
      return gmail.send(new Request(`https://gmail.googleapis.com/gmail/v1/users/me/drafts/${id}`, {
        method: 'PUT',
        headers: { authorization: `Bearer pretend-short.${PRETEND_ACCOUNTS.work}.fixture`, 'content-type': 'application/json' },
        body: JSON.stringify({ message: { raw } }),
      }));
    }
    if (url.pathname === '/__test/seed-separate-reply' && request.method === 'POST') {
      const thread = 'pt-reply-subject-spacing';
      // Removing the reply prefix and its spacing makes the outgoing Subject
      // differ from this parent's leading spaces, so it opens a new thread.
      gmail.mailbox(PRETEND_ACCOUNTS.work).add({ id: 'pw-reply-subject-spacing', thread, at: Date.now(), labels: [],
        says: 'The shelf is ready.', words: { sender: 'Kim <kim@example.test>', subject: '  Shelf note', body: 'The shelf is ready.' },
        headers: [{ name: 'Message-ID', value: '<shelf-note@example.test>' }] });
      return Response.json({ thread });
    }
    if (url.pathname === '/__test/seed-reply-originals' && request.method === 'POST') {
      if (url.searchParams.get('sample') === 'joined') {
        joinedReads = [];
        for (const [mailbox, words] of Object.entries({
          work: { sender: 'Cedar Workshop <workshop@example.test>', subject: 'Workshop delivery', body: 'The fictional cedar order arrives Tuesday.' },
          home: { sender: 'Orchard Club <orchard@example.test>', subject: 'Orchard volunteer shift', body: 'The fictional orchard shift starts Saturday.' },
        } as const)) {
          const id = `p-${mailbox}-joined-original`;
          gmail.mailbox(mailbox === 'work' ? PRETEND_ACCOUNTS.work : PRETEND_ACCOUNTS.home).add({
            id, thread: `pt-${mailbox}-joined`, at: Date.now(), labels: ['INBOX'],
            says: words.body, words, headers: [{ name: 'Message-ID', value: `<${id}@example.test>` }],
          });
        }
        return new Response(null, { status: 204 });
      }
      const thread = 'pt-exact-reply';
      const box = gmail.mailbox(PRETEND_ACCOUNTS.work);
      for (const [index, id] of ['pw-exact-older', 'pw-exact-newer'].entries()) {
        const body = `Fictional delivery message ${index + 1}.`;
        box.add({ id, thread, labels: ['INBOX'], at: Date.now() - (1 - index) * 3600_000, says: body,
          words: { sender: 'Timber Yard <orders@example.test>', subject: 'Fictional delivery', body },
          headers: [{ name: 'Message-ID', value: `<${id}@example.test>` }] });
      }
      return Response.json({ thread });
    }
    if (url.pathname === '/__test/joined-mailbox-reads' && request.method === 'GET' && joinedReads !== null) {
      return Response.json(joinedReads);
    }
    if (url.pathname === PRETEND_PAGE && request.method === 'GET') {
      return pretendPage(url, RETURN_PATH);
    }
    return (env.TEST_REPLY_RECOVERY_CLOCK === 'scripted' ? timed : inner).fetch!(request, env, ctx);
  },
  async scheduled(controller, env, ctx): Promise<void> {
    fill();
    await (env.TEST_REPLY_RECOVERY_CLOCK === 'scripted' ? timed : inner).scheduled!(controller, env, ctx);
  },
} satisfies ExportedHandler<PretendEnv>;
