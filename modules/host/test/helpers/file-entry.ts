// A test-only entry file for downloading an attachment: the same program, with
// the real Gmail reader and the pretend Google and pretend Gmail, holding the
// pretend mail of the work and home accounts. Every pretend message carries
// the pretend Gmail's own file. One more message, in the work account only,
// carries the files a download must cope with: an ordinary one, an empty one,
// one with a name no system should save as given, one of the full 25 MB, one
// a byte over, and three whose answer gives every letter and then fails:
// with more after the data, cut off before its end, or never ending. A test,
// or the script that shows the screen, names this file as the entry. Nothing a
// running install can be given swaps it for the real one.
import { RETURN_PATH } from '../../src/addresses.ts';
import { program } from '../../src/worker.ts';
import { gmailReader } from '../../../sources/src/reader.ts';
import { HOME, MAILS, WORK, bodyOf, senderOf, subjectOf } from '../../../sources/test/helpers/pretend-mails.ts';
import { ATTACHMENT_FILE_LIMIT } from '../../../connections/src/google.ts';
import { pretendGmail } from '../../../connections/test/helpers/pretend-gmail.ts';
import type { PretendMailbox } from '../../../connections/test/helpers/pretend-gmail.ts';
import { PRETEND_ACCOUNTS, PRETEND_PAGE, pretendGoogle, pretendPage } from '../../../connections/test/helpers/pretend-google.ts';

// The message with the files, its conversation, and each file by its part.
const FILES_MESSAGE = 'pw-files-0001';
const FILES_THREAD = 'pt-work-files';
const FILES = {
  ordinary: { part: '1', name: 'site-plan.pdf', type: 'application/pdf', size: 48_213, answer: 'whole' },
  empty: { part: '2', name: 'empty.txt', type: 'text/plain', size: 0, answer: 'whole' },
  unsafe: { part: '3', name: '..\\..\\CON<"rota">:|?*.txt. ', type: 'text/plain', size: 1_000, answer: 'whole' },
  largest: { part: '4', name: 'survey-scan.tif', type: 'image/tiff', size: ATTACHMENT_FILE_LIMIT, answer: 'whole' },
  over: { part: '5', name: 'too-big.zip', type: 'application/zip', size: ATTACHMENT_FILE_LIMIT + 1, answer: 'whole' },
  more_after: { part: '6', name: 'more-after.pdf', type: 'application/pdf', size: 30_000, answer: 'more_after' },
  cut_short: { part: '7', name: 'cut-short.pdf', type: 'application/pdf', size: 30_000, answer: 'cut_short' },
  no_end: { part: '8', name: 'no-end.pdf', type: 'application/pdf', size: 30_000, answer: 'no_end' },
} as const;
type FileKind = keyof typeof FILES;

// The client's wait for each chunk of an answer here, so a test of an
// answer that never ends ends in seconds.
const FILE_WAIT_MS = 3_000;

type FileHold = { phase: 'armed' | 'claimed' | 'waiting' | 'released' };
let ordinaryFileHold: FileHold | undefined;

// A temporary pause inside an ordinary fixture response. Each request owns
// its timer, and the separate release request changes only this test's flag.
async function waitForFile(predicate: () => boolean): Promise<boolean> {
  const until = Date.now() + FILE_WAIT_MS;
  while (!predicate()) {
    if (Date.now() >= until) return false;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return true;
}

// The bytes of each file: made up, the same each time, different for each file.
function fileByte(kind: FileKind, index: number): number {
  const seed = Object.keys(FILES).indexOf(kind) + 1;
  return (index * 31 + seed * 7 + (index >> 8)) & 0xff;
}

function fileBytes(kind: FileKind, from = 0, to: number = FILES[kind].size): Uint8Array {
  return Uint8Array.from({ length: to - from }, (_, offset) => fileByte(kind, from + offset));
}

const encoder = new TextEncoder();

function lettersOf(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

// Gmail's answer for one file, made as it is read, in chunks: its data as
// base64url, then, by the file's answer, its proper end, more after it, an
// end cut off, or nothing more, ever, until the reader lets it go.
function fileAnswer(kind: FileKind, signal: AbortSignal, hold?: FileHold): Response {
  const { size, answer } = FILES[kind];
  const step = 3 * 16_384;
  let at = 0;
  let stage: 'head' | 'data' | 'tail' | 'done' = 'head';
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(stream) {
        if (stage === 'head') {
          stage = 'data';
          stream.enqueue(encoder.encode('{"data":"'));
          return;
        }
        if (stage === 'data') {
          const to = Math.min(size, at + step);
          stream.enqueue(encoder.encode(lettersOf(fileBytes(kind, at, to))));
          at = to;
          if (at >= size) stage = 'tail';
          if (size === 0) stage = 'tail';
          return;
        }
        if (stage === 'tail') {
          stage = 'done';
          if (hold !== undefined) {
            hold.phase = 'waiting';
            if (!(await waitForFile(() => hold.phase === 'released' || signal.aborted)) || signal.aborted) {
              stream.error(new Error('The held fixture file was not released.'));
              return;
            }
          }
          if (answer === 'no_end') {
            await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
            stream.error(new Error('Let go.'));
            return;
          }
          stream.enqueue(encoder.encode(answer === 'more_after' ? '","size":30000}' : answer === 'cut_short' ? '"' : '"}'));
          stream.close();
        }
      },
    },
    { highWaterMark: 0 },
  );
  return new Response(body, { status: 200, headers: { 'content-type': 'application/json; charset=UTF-8' } });
}

// The message with the files, in Gmail's full format.
function filesMessage(at: number): unknown {
  const text = 'The site files for the Ferrant job are attached.';
  return {
    id: FILES_MESSAGE,
    threadId: FILES_THREAD,
    labelIds: ['INBOX', 'CATEGORY_PERSONAL'],
    internalDate: String(at),
    payload: {
      partId: '',
      mimeType: 'multipart/mixed',
      filename: '',
      headers: [
        { name: 'From', value: 'Ferrant Surveys <files@pretend-files.example>' },
        { name: 'To', value: 'office@harbour-joinery.example' },
        { name: 'Subject', value: 'Site files for the Ferrant job' },
        { name: 'Date', value: new Date(at).toUTCString() },
        { name: 'Message-ID', value: '<ferrant-files@example.test>' },
      ],
      body: { size: 0 },
      parts: [
        { partId: '0', mimeType: 'text/plain', filename: '', headers: [{ name: 'Content-Type', value: 'text/plain; charset="UTF-8"' }], body: { size: text.length, data: lettersOf(encoder.encode(text)) } },
        ...Object.entries(FILES).map(([kind, file]) => ({
          partId: file.part,
          mimeType: file.type,
          filename: file.name,
          headers: [{ name: 'Content-Disposition', value: 'attachment' }],
          body: { attachmentId: `files.${kind}.v1`, size: file.size },
        })),
      ],
    },
  };
}

// It honours the `fields` a request asks for, as Gmail does: an attachment's
// answer is its data alone.
const gmail = pretendGmail({ minimal: 'everything' });
let filesAt = 0;

// What was asked of the message with the files, kept for a test to read.
const asked = { parts: 0, attachments: {} as Record<string, number> };

// The pretend Gmail, with the message with the files answered here, in the
// work account only. Which account a request is for is in the short-lived
// sign-in the pretend Google gave, `pretend-short.<account>.`; any other
// account is answered by the pretend Gmail, which holds no such message.
async function send(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const account = /^Bearer pretend-short\.([0-9]{1,30})\./.exec(request.headers.get('authorization') ?? '')?.[1];
  const path = /\/gmail\/v1\/users\/me\/messages\/([^/]+)(?:\/attachments\/([^/]+))?$/.exec(url.pathname);
  if (request.method === 'GET' && account === PRETEND_ACCOUNTS.work && path?.[1] === FILES_MESSAGE) {
    if (path[2] === undefined) {
      asked.parts += 1;
      return Response.json(filesMessage(filesAt));
    }
    const kind = /^files\.([a-z_]+)\.v1$/.exec(decodeURIComponent(path[2]))?.[1];
    asked.attachments[kind ?? 'unknown'] = (asked.attachments[kind ?? 'unknown'] ?? 0) + 1;
    if (kind === undefined || !Object.hasOwn(FILES, kind)) {
      return Response.json({ error: { code: 400, message: 'Invalid attachment token' } }, { status: 400 });
    }
    const hold = kind === 'ordinary' && ordinaryFileHold?.phase === 'armed' ? ordinaryFileHold : undefined;
    if (hold !== undefined) hold.phase = 'claimed';
    return fileAnswer(kind as FileKind, request.signal, hold);
  }
  return gmail.send(request);
}

let filled = false;
function fill(): void {
  if (filled) return;
  filled = true;
  const hour = 3_600_000;
  const now = Date.now();
  filesAt = now - 2 * hour;
  const boxes: Record<string, PretendMailbox> = { [WORK]: gmail.mailbox(PRETEND_ACCOUNTS.work), [HOME]: gmail.mailbox(PRETEND_ACCOUNTS.home) };
  for (const mail of MAILS) {
    const words = { sender: senderOf(mail), subject: subjectOf(mail), body: bodyOf(mail) };
    boxes[mail.account]?.add({ id: mail.provider_id, ...(mail.thread === null ? {} : { thread: mail.thread }), labels: mail.hints, at: now - mail.hoursAgo * hour, says: mail.says, words });
  }
  // Listed by the pretend Gmail, so it is in the inbox and its conversation;
  // read whole, and its files, here.
  boxes[WORK]!.add({ id: FILES_MESSAGE, thread: FILES_THREAD, labels: ['INBOX', 'CATEGORY_PERSONAL'], at: filesAt, says: 'The site files are attached.',
    words: { sender: 'Ferrant Surveys <files@pretend-files.example>', subject: 'Site files for the Ferrant job', body: 'The site files for the Ferrant job are attached.' } });
}

let described: Promise<unknown> | undefined;

async function describeFiles(): Promise<unknown> {
  const files: Record<string, unknown> = {};
  for (const [kind, file] of Object.entries(FILES)) {
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', fileBytes(kind as FileKind)));
    files[kind] = { ...file, sha256: Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('') };
  }
  return { message: FILES_MESSAGE, thread: FILES_THREAD, wait_ms: FILE_WAIT_MS, files };
}

const inner = program(gmailReader, pretendGoogle({ gmail: { ...gmail, send }, waitMs: FILE_WAIT_MS }));

export default {
  async fetch(request, env, ctx): Promise<Response> {
    fill();
    const url = new URL(request.url);
    if (url.pathname === '/__test/hold-ordinary-file' && request.method === 'POST') {
      ordinaryFileHold = { phase: 'armed' };
      return new Response(null, { status: 204 });
    }
    if (url.pathname === '/__test/held-ordinary-file' && request.method === 'GET') {
      return Response.json(await waitForFile(() => ordinaryFileHold?.phase === 'waiting'));
    }
    if (url.pathname === '/__test/release-ordinary-file' && request.method === 'POST') {
      if (ordinaryFileHold?.phase === 'waiting') ordinaryFileHold.phase = 'released';
      return new Response(null, { status: 204 });
    }
    if (url.pathname === '/__test/gmail-send-count' && request.method === 'GET') {
      return Response.json(gmail.requests.filter(({ method, url }) => method === 'POST' && new URL(url).pathname.endsWith('/drafts/send')).length);
    }
    // The files and where they are, each with the SHA-256 of its bytes. An
    // entry's named exports are read as handlers, so a test learns them here.
    if (url.pathname === '/__test/files' && request.method === 'GET') {
      described ??= describeFiles();
      return Response.json(await described);
    }
    if (url.pathname === '/__test/file-requests' && request.method === 'GET') {
      const attachments = gmail.requests.filter(({ url }) => new URL(url).pathname.includes('/attachments/')).length;
      return Response.json({ files_message: asked, pretend_attachments: attachments });
    }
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
