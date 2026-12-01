// A test-only entry file that times the Mail tab's reads, and a change of 50
// conversations, inside the local
// runtime (workerd), where, as Cloudflare's page on timers says, "timers will
// increment regardless of whether I/O happens or not". It is not the program:
// it runs the real Gmail client and the real work of each read against
// answers made up here, of the sizes Gmail's would be, handed back at once by
// a way of sending that never sends. What it times is the processing the
// Worker does: building the requests, reading the answers, the rows, and the
// answer as JSON. Waiting on Gmail is not processing time, and is not here.
// `time-mail-read.ts` starts it and prints what it finds.
import type { Caller } from '../../../../contracts/who.ts';
import type { Connections, Mailbox } from '../../../connections/src/connections.ts';
import { googleSignIn } from '../../../connections/src/google.ts';
import type { Send } from '../../../connections/src/google.ts';
import { draftsWork } from '../../../effects/src/drafts.ts';
import { sendWork } from '../../../effects/src/send.ts';
import { openDoor } from '../../../operations/src/door.ts';
import { operationList } from '../../../operations/src/list.ts';
import type { Store } from '../../../store/src/store.ts';
import { mailChangeWork } from '../../src/mail-change.ts';
import { mailReadWork } from '../../src/mail-read.ts';

const you: Caller = { kind: 'you', session: 'timing' };
const RUNS = 200;

function base64url(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

const SNIPPET = 'Could you send the measurements for the porch steps before Friday? We would like to order the timber this week if &amp; when';

// One conversation of `messages` messages, as `threads.get` in the metadata format answers.
function threadAnswer(id: string, messages: number): string {
  return JSON.stringify({
    id,
    historyId: '90001',
    messages: Array.from({ length: messages }, (_, index) => ({
      id: `${id}m${index}`,
      labelIds: ['INBOX', 'UNREAD', 'CATEGORY_PERSONAL', 'IMPORTANT'],
      internalDate: String(1_764_000_000_000 + index * 60_000),
      snippet: SNIPPET,
      payload: {
        headers: [
          { name: 'From', value: `"Hollis Brandt" <hollis.brandt@harbour-joinery.example>` },
          { name: 'To', value: 'Robin Ashdown <robin@mailbox.example>, Kit <kit@mailbox.example>' },
          { name: 'Cc', value: 'Office <office@harbour-joinery.example>' },
          { name: 'Subject', value: 'Re: Porch steps at 14 Harbour Street, and the timber order' },
          { name: 'Date', value: 'Tue, 24 Nov 2026 09:30:00 +0000' },
        ],
      },
    })),
  });
}

function listAnswer(count: number): string {
  return JSON.stringify({ threads: Array.from({ length: count }, (_, index) => ({ id: `t${index}`, historyId: `9${String(index).padStart(4, '0')}`, snippet: SNIPPET })), nextPageToken: 'pretend-page-25', resultSizeEstimate: 812 });
}

function bundle(parts: string[]): string {
  return `${parts.map((body, index) => `--batch_t\r\nContent-Type: application/http\r\nContent-ID: <response-p${index}>\r\n\r\nHTTP/1.1 200 OK\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${body}\r\n`).join('')}--batch_t--\r\n`;
}

function bodyAnswer(id: string, htmlBytes: number): string {
  const paragraph = '<p style="font-family:Arial;color:#333">The timber for the porch steps is ordered, with the rails and the posts, for delivery on Tuesday.</p>\n';
  const html = `<html><head><style>p{margin:0 0 8px}</style></head><body>${paragraph.repeat(Math.ceil(htmlBytes / paragraph.length))}</body></html>`;
  const text = 'The timber for the porch steps is ordered.\n'.repeat(40);
  return JSON.stringify({
    id,
    labelIds: ['INBOX', 'UNREAD'],
    internalDate: '1764000000000',
    payload: {
      mimeType: 'multipart/mixed',
      headers: [
        { name: 'From', value: 'Hollis Brandt <hollis@harbour-joinery.example>' },
        { name: 'Subject', value: 'Porch steps' },
      ],
      parts: [
        {
          mimeType: 'multipart/alternative',
          parts: [
            { mimeType: 'text/plain', headers: [{ name: 'Content-Type', value: 'text/plain; charset=UTF-8' }], body: { data: base64url(text) } },
            { mimeType: 'text/html', headers: [{ name: 'Content-Type', value: 'text/html; charset=UTF-8' }], body: { data: base64url(html) } },
          ],
        },
        { mimeType: 'application/pdf', filename: 'quote.pdf', body: { attachmentId: 'a1', size: 48_213 } },
      ],
    },
  });
}

function historyAnswer(records: number): string {
  return JSON.stringify({
    history: Array.from({ length: records }, (_, index) => ({ labelsAdded: [{ message: { id: `m${index}`, threadId: `t${index % 120}` }, labelIds: ['STARRED'] }] })),
    historyId: '99999',
  });
}

// A way of sending that hands back the answer made for each address, at once.
function replay(answers: { bundle: string | null; list: string | null; one: string | null; body?: string }): Send {
  return async (request) => {
    const url = new URL(request.url);
    if (url.pathname === '/batch') {
      return new Response(answers.bundle, { status: 200, headers: { 'content-type': 'multipart/mixed; boundary=batch_t' } });
    }
    const body = url.pathname.endsWith('/threads') ? answers.list : url.pathname.includes('/messages/') ? (answers.body ?? null) : answers.one;
    return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
  };
}

function connectionsWith(send: Send): Connections {
  const google = googleSignIn(send);
  const mailbox: Mailbox = {
    address: 'timing@example.test',
    ask: (request) => google.mail('timing-sign-in', request),
    askAll: (requests) => google.batch('timing-sign-in', requests),
    stillConnected: { sql: 'SELECT 1', values: [] },
    isStillConnected: async () => true,
    original: () => null,
  };
  return { openMailbox: async () => ({ kind: 'ready', mailbox, queries: 0 }), readOnly: async () => false } as unknown as Connections;
}

// No read here asks the store anything: the caller is the person.
const store = {} as Store;

// The runtime's clock moves in whole milliseconds here, so the runs are timed
// in blocks of BLOCK, and each block's time divided by BLOCK is one mean. The
// slowest single run is given too, in whole milliseconds, for a spike a mean
// would hide.
const BLOCK = 10;
type Timing = { mean_ms: number; p50_block_ms: number; max_block_ms: number; max_single_ms: number; answer_bytes: number };

async function timed(run: () => Promise<unknown>): Promise<Timing> {
  let bytes = 0;
  const once = async (): Promise<number> => {
    const start = performance.now();
    const answer = await run();
    // The door hands the answer on as JSON: that is the Worker's work too.
    bytes = JSON.stringify(answer).length;
    return performance.now() - start;
  };
  for (let index = 0; index < 20; index += 1) {
    await once();
  }
  const blocks: number[] = [];
  let single = 0;
  for (let block = 0; block < RUNS / BLOCK; block += 1) {
    let total = 0;
    for (let index = 0; index < BLOCK; index += 1) {
      const took = await once();
      single = Math.max(single, took);
      total += took;
    }
    blocks.push(total / BLOCK);
  }
  blocks.sort((a, b) => a - b);
  const round = (ms: number) => Math.round(ms * 100) / 100;
  return { mean_ms: round(blocks.reduce((sum, one) => sum + one, 0) / blocks.length), p50_block_ms: round(blocks[Math.floor(blocks.length / 2)]!), max_block_ms: round(blocks.at(-1)!), max_single_ms: round(single), answer_bytes: bytes };
}

async function measure(): Promise<Record<string, Timing>> {
  const results: Record<string, Timing> = {};
  const cold25 = mailReadWork(store, connectionsWith(replay({ bundle: bundle(Array.from({ length: 25 }, (_, index) => threadAnswer(`t${index}`, 3))), list: listAnswer(25), one: null })));
  results['mail_list, a page of 25 read cold, 3 messages each'] = await timed(() => cold25.mail_list!({ caller: you, input: { account: 'a1', place: 'primary' }, now: new Date() }).then((outcome) => outcome.answer));

  const known = Array.from({ length: 22 }, (_, index) => `t${index}:9${String(index).padStart(4, '0')}`).join(',');
  const warm = mailReadWork(store, connectionsWith(replay({ bundle: bundle(['t22', 't23', 't24'].map((id) => threadAnswer(id, 3))), list: listAnswer(25), one: null })));
  results['mail_list, a page of 25 with 22 known, 3 read'] = await timed(() => warm.mail_list!({ caller: you, input: { account: 'a1', place: 'primary', known }, now: new Date() }).then((outcome) => outcome.answer));

  const cold50 = mailReadWork(store, connectionsWith(replay({ bundle: bundle(Array.from({ length: 50 }, (_, index) => threadAnswer(`t${index}`, 3))), list: listAnswer(50), one: null })));
  results['mail_list, a page of 50 read cold, one bundle of 50'] = await timed(() => cold50.mail_list!({ caller: you, input: { account: 'a1', place: 'primary', size: 50 }, now: new Date() }).then((outcome) => outcome.answer));

  const long = mailReadWork(store, connectionsWith(replay({ bundle: bundle(Array.from({ length: 25 }, (_, index) => threadAnswer(`t${index}`, 20))), list: listAnswer(25), one: null })));
  results['mail_list, a page of 25 read cold, 20 messages each'] = await timed(() => long.mail_list!({ caller: you, input: { account: 'a1', place: 'primary' }, now: new Date() }).then((outcome) => outcome.answer));

  for (const [name, size] of [['thread_get, one message read whole with 100 KB of HTML', 100_000], ['thread_get, one message read whole with 700 KB of HTML', 700_000]] as const) {
    const one = mailReadWork(store, connectionsWith(replay({ bundle: null, list: null, one: threadAnswer('tA', 3), body: bodyAnswer('tAm2', size) })));
    results[name] = await timed(() => one.thread_get!({ caller: you, input: { account: 'a1', thread: 'tA', open: 'tAm2', formatted: true }, now: new Date() }).then((outcome) => outcome.answer));
  }

  const changes = mailReadWork(store, connectionsWith(replay({ bundle: null, list: null, one: historyAnswer(500) })));
  results['mail_changes, one page of 500 records'] = await timed(() => changes.mail_changes!({ caller: you, input: { account: 'a1', since: '90000' }, now: new Date() }).then((outcome) => outcome.answer));

  // A change of 50 conversations: one bundle of 50 POSTs, each answered with
  // the conversation's ID and change number, as `fields=id,historyId` asks.
  const ids = Array.from({ length: 50 }, (_, index) => `18c${String(index).padStart(13, '0')}`);
  const change = mailChangeWork(connectionsWith(replay({ bundle: bundle(ids.map((id) => JSON.stringify({ id, historyId: '90002' }))), list: null, one: null })));
  const labelled = mailChangeWork(connectionsWith(replay({ bundle: bundle(ids.map((id) => JSON.stringify({ id, historyId: '90003' }))), list: null, one: null })));
  for (const [name, work, action] of [
    ['mail_change, 50 conversations in one bundle', change, { change: 'archive' }],
    ['mail_change, 50 conversations, a label added', labelled, { change: 'label_add', label: 'Label_12' }],
  ] as const) {
    const run = async () => (await work.mail_change!({
      caller: you, input: { account: '1234567890abcdef', threads: ids.join(','), ...action }, now: new Date(),
    })).answer;
    const answer = await run();
    if (answer.result !== 'changed' || !Array.isArray(answer.threads) || answer.threads.length !== ids.length ||
        !answer.threads.every((thread, index) => thread.thread === ids[index] && thread.outcome === 'done')) {
      throw new Error(`The mail change timing probe did not complete all 50 changes (${answer.result}).`);
    }
    results[name] = await timed(run);
  }

  // The floor: an answer made with no work at all.
  results['nothing: an empty answer, for the floor'] = await timed(async () => ({ result: 'x', description: 'x' }));
  return results;
}

async function timeDraftSave(): Promise<Timing> {
  const parent = JSON.stringify({ id: 'parent', threadId: 'conversation', payload: { headers: [
    { name: 'Subject', value: 'Porch steps' }, { name: 'Message-ID', value: '<parent@example.test>' },
  ] } });
  const replies: Record<string, string> = {
    'GET /gmail/v1/users/me/messages/parent': parent,
    'GET /gmail/v1/users/me/drafts/r-1': JSON.stringify({ id: 'r-1', message: { id: 'old-version' } }),
    'PUT /gmail/v1/users/me/drafts/r-1': JSON.stringify({ id: 'r-1', message: { id: 'new-version', threadId: 'conversation' } }),
  };
  const connections = connectionsWith(async (request) => {
    const body = replies[`${request.method} ${new URL(request.url).pathname}`];
    return new Response(body, { status: body === undefined ? 404 : 200, headers: { 'content-type': 'application/json' } });
  });
  // Real door and draft work, with immediate replies from D1 and the three
  // Gmail endpoints. The counted test separately measures actual D1 and the
  // token renewal. This reading excludes provider and database wait time.
  // The store answers at once: no row for the draft, and the save's hold
  // taken, confirmed and let go.
  const memory: Store = { rows: async () => [], land: async () => 'landed', landOne: async <Row>() => [{ holder: 'timing' }] as Row[] };
  const work = Object.fromEntries(operationList.map(({ name }) => [name, async () => { throw new Error('Unexpected operation in the timing probe.'); }]));
  const door = openDoor({ store: memory, work: { ...work, ...draftsWork(memory, connections) } });
  const input = { account: '1234567890abcdef', kind: 'reply', thread: 'conversation', message: 'parent', draft: 'r-1', version: 'old-version', to: 'recipient@example.test', text: '&'.repeat(40_000) };
  return timed(async () => {
    const { answer } = await door.run(you, 'draft_save', { ...input, request_id: crypto.randomUUID() });
    if (answer.result !== 'saved' || answer.joined !== true) throw new Error(`The draft timing probe answered ${answer.result}.`);
    return answer;
  });
}

// One send of a draft with 100 recipients: the real door and the real send
// work, the real Gmail client reading a draft's headers and the answer to the
// send, and a store that answers at once: no row found, the hold taken, the
// claim made of it, the outcome written and read back. Waiting on Gmail and
// the database is not here.
async function timeMailSend(): Promise<Timing> {
  const recipients = Array.from({ length: 100 }, (_, index) => `recipient-${index}@harbour-joinery.example`).join(', ');
  const replies: Record<string, string> = {
    'GET /gmail/v1/users/me/drafts/r-1': JSON.stringify({ id: 'r-1', message: { id: 'version-1', threadId: 'conversation', payload: { headers: [
      { name: 'From', value: 'timing@example.test' }, { name: 'To', value: recipients }, { name: 'Subject', value: 'Re: Porch steps' },
      { name: 'Message-ID', value: '<0f8fad5b-d9cb-469f-a165-70867728950e@diligent.invalid>' }, { name: 'In-Reply-To', value: '<parent@example.test>' },
      { name: 'References', value: Array.from({ length: 40 }, (_, index) => `<earlier-${index}@example.test>`).join(' ') },
    ] } } }),
    'POST /gmail/v1/users/me/drafts/send': JSON.stringify({ id: 'sent-1', threadId: 'conversation', labelIds: ['SENT'] }),
  };
  const connections = connectionsWith(async (request) => {
    const body = replies[`${request.method} ${new URL(request.url).pathname}`];
    return new Response(body, { status: body === undefined ? 404 : 200, headers: { 'content-type': 'application/json' } });
  });
  // The one row, as the three writes of a send leave it.
  let state: 'none' | 'held' | 'open' | 'sent' = 'none';
  const memory: Store = {
    rows: async <Row>(sql: string) => (sql.includes('effects_send_claims') && state !== 'none' ? [{ account: '1234567890abcdef', draft: 'r-1', state, holder: null, request_id: 'timing', message_id: null, reason: null, claimed_at: null, deleted_at: null, sent_message: 'sent-1', sent_thread: 'conversation' }] : []) as Row[],
    land: async () => 'landed',
    landOne: async <Row>(write: { sql: string }) => {
      state = write.sql.startsWith('INSERT') ? 'held' : write.sql.includes("state = 'open'") ? 'open' : 'sent';
      return [{ draft: 'r-1', holder: 'timing' }] as Row[];
    },
  };
  const work = Object.fromEntries(operationList.map(({ name }) => [name, async () => { throw new Error('Unexpected operation in the timing probe.'); }]));
  const door = openDoor({ store: memory, work: { ...work, ...sendWork(memory, connections) } });
  return timed(async () => {
    state = 'none';
    const { answer } = await door.run(you, 'mail_send', { account: '1234567890abcdef', draft: 'r-1', version: 'version-1', request_id: crypto.randomUUID() });
    if (answer.result !== 'sent') throw new Error(`The send timing probe answered ${answer.result}.`);
    return answer;
  });
}

export default {
  async fetch(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    return Response.json(pathname === '/draft-save' ? await timeDraftSave() : pathname === '/mail-send' ? await timeMailSend() : await measure());
  },
} satisfies ExportedHandler;
