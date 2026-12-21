// A test-only entry file for the disposable attachment fixture: the same
// program, with the pretend Google and pretend Gmail holding two invented
// messages that each carry one file, and the fixture operation added beside
// the shared catalog from one Host binding, ATTACHMENT_FIXTURE. Nothing a
// running install can be given adds it, and the real settings file names no
// such binding: only a test starts this entry, and only a test gives it that
// value. The added operation is served by the same door as every other one,
// on the operation address and on the agent connection alike.
import { RETURN_PATH } from '../../src/addresses.ts';
import { program } from '../../src/worker.ts';
import { gmailReader } from '../../../sources/src/reader.ts';
import { fixtureAttachmentReadOperation, fixtureAttachmentReadWork, fixtureScope } from '../../../sources/src/fixture-attachment-read.ts';
import { pretendGmail } from '../../../connections/test/helpers/pretend-gmail.ts';
import { PRETEND_PAGE, PRETEND_ACCOUNTS, pretendGoogle, pretendPage } from '../../../connections/test/helpers/pretend-google.ts';

const HERE_PATH = '/__test/fixture';

// The two invented messages, their conversations, and the one part each file
// is at. The first is the bound original; the second is another original, so a
// read that names one can be told from a read of the other.
const MESSAGE = 'fixture-original-0001';
const OTHER = 'fixture-other-0001';
const THREAD = 'fixture-original-thread';
const OTHER_THREAD = 'fixture-other-thread';
const PART = '1';
const BYTES = Uint8Array.of(0, 1, 2, 10, 13, 127, 128, 255, 20);
const OTHER_BYTES = Uint8Array.of(9, 8, 7, 0, 255);

function lettersOf(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

const ENCODED = lettersOf(BYTES);
const OTHER_ENCODED = lettersOf(OTHER_BYTES);

async function revisionOf(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

// Gmail's answer for one of the two messages: its parts, or one attachment's data.
function file() {
  return { partId: PART, filename: 'fixture-original.bin', mimeType: 'application/octet-stream', body: { attachmentId: 'fixture-file', size: BYTES.length } };
}

function otherFile() {
  return { partId: PART, filename: 'fixture-other.bin', mimeType: 'application/octet-stream', body: { attachmentId: 'fixture-other-file', size: OTHER_BYTES.length } };
}

const gmail = pretendGmail({ minimal: 'everything' });

async function send(request: Request): Promise<Response> {
  const path = new URL(request.url).pathname;
  if (path.endsWith(`/messages/${MESSAGE}`)) return Response.json({ id: MESSAGE, payload: { parts: [file()] } });
  if (path.endsWith(`/messages/${OTHER}`)) return Response.json({ id: OTHER, payload: { parts: [otherFile()] } });
  if (path.endsWith(`/messages/${MESSAGE}/attachments/fixture-file`)) return Response.json({ data: ENCODED });
  if (path.endsWith(`/messages/${OTHER}/attachments/fixture-other-file`)) return Response.json({ data: OTHER_ENCODED });
  return gmail.send(request);
}

let filled = false;
function fill(): void {
  if (filled) return;
  filled = true;
  const now = Date.now();
  const hour = 3_600_000;
  const box = gmail.mailbox(PRETEND_ACCOUNTS.work);
  box.add({ id: MESSAGE, thread: THREAD, labels: ['INBOX'], at: now - 2 * hour, says: 'Fixture original.',
    words: { sender: 'Fixture sender <fixture@example.test>', subject: 'Fixture original', body: 'The fixture original.' } });
  box.add({ id: OTHER, thread: OTHER_THREAD, labels: ['INBOX'], at: now - hour, says: 'Fixture other.',
    words: { sender: 'Fixture sender <fixture@example.test>', subject: 'Fixture other', body: 'Another fixture original.' } });
}

// One pretend Google for both the ordinary program and the fixture operation:
// a sign-in renewed through one is the same account the other connected.
const google = pretendGoogle({ gmail: { ...gmail, send } });
type FixtureEnv = Env & { ATTACHMENT_FIXTURE?: string };

// The binding as the Host was given it: one scope, or nothing, which refuses.
function bound(env: FixtureEnv) {
  try {
    return fixtureScope(env.ATTACHMENT_FIXTURE === undefined ? null : JSON.parse(env.ATTACHMENT_FIXTURE));
  } catch {
    return null;
  }
}

const inner = program(gmailReader, google, undefined, undefined, undefined, undefined, undefined, {
  operations: [fixtureAttachmentReadOperation],
  work: (store, connections, env) => fixtureAttachmentReadWork(store, connections, bound(env as FixtureEnv)),
});

export default {
  async fetch(request, env, ctx): Promise<Response> {
    fill();
    const url = new URL(request.url);
    // What a test knows before it starts: the message IDs, the part, and each
    // original's letters and revision.
    if (url.pathname === HERE_PATH && request.method === 'GET') {
      return Response.json({
        message: MESSAGE, other: OTHER, thread: THREAD, other_thread: OTHER_THREAD, part: PART,
        encoded: ENCODED, revision: await revisionOf(BYTES), other_encoded: OTHER_ENCODED, other_revision: await revisionOf(OTHER_BYTES),
      });
    }
    // Every request the pretend Gmail was sent, for a test to check that only
    // the named originals were asked for and nothing reached a live provider.
    if (url.pathname === '/__test/gmail-requests' && request.method === 'GET') {
      return Response.json(gmail.requests.map(({ url }) => url));
    }
    if (url.pathname === PRETEND_PAGE && request.method === 'GET') return pretendPage(url, RETURN_PATH);
    return inner.fetch!(request, env, ctx);
  },
  async scheduled(controller, env, ctx): Promise<void> {
    fill();
    await inner.scheduled!(controller, env, ctx);
  },
} satisfies ExportedHandler<Env>;
