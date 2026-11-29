// The words of one message, as the real Gmail client reads them from the
// pretend Gmail's answers in the `full` and `metadata` formats: which part is
// the body, how its bytes become text, the cuts, and a message too large to
// read whole. The pretend Gmail is a function: nothing is sent anywhere.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { googleSignIn } from '../src/google.ts';
import { PART_WALK, htmlToText, wordsOfFull } from '../src/mail-words.ts';
import type { MailAnswer, Send } from '../src/google.ts';
import { HTML_ONLY, WORDS, pretendGmail } from './helpers/pretend-gmail.ts';
import type { BodyShape, PretendWords } from './helpers/pretend-gmail.ts';

const ACCOUNT = '104729000000000000077';
const BEARER = `pretend-short.${ACCOUNT}.short-mark.r1`;

function client(options: Parameters<typeof pretendGmail>[0] = {}) {
  const gmail = pretendGmail(options);
  return { gmail, google: googleSignIn(gmail.send), box: gmail.mailbox(ACCOUNT) };
}

async function wordsOf(body: BodyShape, words: PretendWords, says?: string): Promise<MailAnswer> {
  const { google, box } = client();
  box.add({ id: 'w1', at: Date.UTC(2026, 10, 20, 9), body, words, ...(says === undefined ? {} : { says }) });
  return google.mail(BEARER, { call: 'full', id: 'w1' });
}

const plainWords = { sender: 'Marta Quill <marta@quill-roofing.example>', subject: 'Gutter quote for the barn', body: 'First line.\n\nSecond, with <b> & "quotes".' };

test("the body's rule: plain text first, else HTML turned into text, else nothing, in the part's own character set, cut at 6,000 with nothing added", async () => {
  // Plain text only.
  assert.deepEqual(await wordsOf('plain', plainWords), { kind: 'words', id: 'w1', words: plainWords });
  // Plain text and HTML: the plain text, and nothing that is only in the HTML.
  assert.deepEqual(await wordsOf('both', plainWords), { kind: 'words', id: 'w1', words: plainWords });
  // HTML only: its text, with the head, the comment and the script dropped,
  // a paragraph a line of its own, entities decoded and spaces tidied.
  assert.deepEqual(await wordsOf('html', plainWords), {
    kind: 'words',
    id: 'w1',
    words: { ...plainWords, body: `First line.\n\nSecond, with <b> & "quotes".\n\n${HTML_ONLY}` },
  });
  // Neither: no text the program can read. The mail is still read, its body empty.
  assert.deepEqual(await wordsOf('neither', plainWords), { kind: 'words', id: 'w1', words: { ...plainWords, body: '' } });
  // Another character set, which the part's own Content-Type names.
  const latin = { ...plainWords, body: 'Café crème, à côté du dépôt.' };
  assert.deepEqual(await wordsOf('latin1', latin), { kind: 'words', id: 'w1', words: { ...plainWords, body: 'Café crème, à côté du dépôt.' } });
  // Longer than 6,000 characters: the first 6,000, and nothing added.
  const long = 'Order 40 sheets of plywood. '.repeat(250);
  assert.equal(long.length, 7_000);
  const cut = (await wordsOf('plain', { ...plainWords, body: long })) as Extract<MailAnswer, { kind: 'words' }>;
  assert.equal(cut.words.body, 'Order 40 sheets of plywood. '.repeat(214) + 'Order 40');
  assert.equal(cut.words.body.length, 6_000);
  // A cut that would split a pair of surrogates is one shorter.
  const paired = 'a'.repeat(5_999) + '🪵' + 'b';
  const split = (await wordsOf('plain', { ...plainWords, body: paired })) as Extract<MailAnswer, { kind: 'words' }>;
  assert.equal(split.words.body, 'a'.repeat(5_999));
  // A sender and a subject are cut at 500.
  const wide = (await wordsOf('plain', { ...plainWords, sender: 's'.repeat(700), subject: 't'.repeat(501) })) as Extract<MailAnswer, { kind: 'words' }>;
  assert.deepEqual([wide.words.sender, wide.words.subject], ['s'.repeat(500), 't'.repeat(500)]);
  // Windows line endings become plain ones.
  const crlf = (await wordsOf('plain', { ...plainWords, body: 'One.\r\nTwo.' })) as Extract<MailAnswer, { kind: 'words' }>;
  assert.equal(crlf.words.body, 'One.\nTwo.');
  // A tag ends at the first `>` outside a quoted attribute value, and the
  // contents of script, style and head end only at their own closing tag.
  // Each is written out, and MARKER is never in what is handed on.
  const html: [string, string][] = [
    ['<a title="x > y">Pay</a> now', 'Pay now'],
    ["<img alt='a>b'>Hi", 'Hi'],
    ['<p data-x=">MARKER">Shown', 'Shown'],
    ['<p data-x = "a>MARKER" class=b>Shown', 'Shown'],
    ['<script>var s = "</scripts>"; MARKER</script>After', 'After'],
    ['<style>p{}</styles>MARKER</style>Shown', 'Shown'],
    ['<head><title>MARKER</title></headx></head>Body', 'Body'],
    ['<script>MARKER</script\n>After', 'After'],
    ['<script>MARKER</script title=">MARKER">After', 'After'],
    ['<a title="never closed>MARKER', ''],
    ['Before<script>MARKER', 'Before'],
  ];
  for (const [page, text] of html) {
    assert.equal(htmlToText(page), text, page);
  }
});

test('a part with ten thousand children has only the children the walk can look at taken up', () => {
  // Every child is an empty part, and the plain text comes last: past the
  // 100 parts the walk looks at, so the body is empty.
  const children: Record<string, unknown>[] = Array.from({ length: 10_000 }, () => ({ mimeType: 'text/plain', filename: '', body: { size: 0 } }));
  children.push({ mimeType: 'text/plain', filename: '', body: { size: 5, data: 'SGVsbG8' } });
  const read = new Set<number>();
  const watched = new Proxy(children, {
    get(target, name, receiver) {
      if (typeof name === 'string' && /^[0-9]+$/.test(name)) {
        read.add(Number(name));
      }
      return Reflect.get(target, name, receiver);
    },
  });
  const words = wordsOfFull({ mimeType: 'multipart/mixed', filename: '', headers: [{ name: 'From', value: 'Marta Quill' }], body: { size: 0 }, parts: watched });
  assert.deepEqual(words, { sender: 'Marta Quill', subject: '', body: '' });
  // The payload is one of the 100, so 99 of its children are taken up.
  assert.equal(read.size, PART_WALK.parts - 1);
  assert.equal(Math.max(...read), PART_WALK.parts - 2);
  // Within the bound, a body among the children is still found.
  const few = [...children.slice(0, 50), children.at(-1)!];
  assert.equal(wordsOfFull({ mimeType: 'multipart/mixed', filename: '', body: { size: 0 }, parts: few }).body, 'Hello');
});

test('a message too large to read whole is not parsed, and is read from its two headers and the snippet', async () => {
  const { gmail, google, box } = client();
  box.add({ id: 'big1', at: Date.UTC(2026, 10, 20, 9), body: 'huge', words: plainWords, says: "Here's the price list you asked for, with this year's rates." });
  assert.deepEqual(await google.mail(BEARER, { call: 'full', id: 'big1' }), { kind: 'too_large' });
  // The pretend Gmail did answer whole, over 256 KB.
  assert.ok(gmail.answered.at(-1)!.length > 262_144);
  assert.deepEqual(await google.mail(BEARER, { call: 'headers', id: 'big1' }), {
    kind: 'words',
    id: 'big1',
    words: { sender: plainWords.sender, subject: plainWords.subject, body: `Here's the price list you asked for, with this year's rates. ${WORDS.snippet}` },
  });
  // A snippet Gmail leaves out is no body, and the words are still read.
  const bare = googleSignIn(async () => Response.json({ id: 'big1', payload: { headers: [{ name: 'From', value: 'Marta Quill' }] } }));
  assert.deepEqual(await bare.mail(BEARER, { call: 'headers', id: 'big1' }), { kind: 'words', id: 'big1', words: { sender: 'Marta Quill', subject: '', body: '' } });
  // That second answer has its own limit, 64 KB: over it, not reachable,
  // never an empty mail.
  const huge = googleSignIn(async () => Response.json({ id: 'big1', snippet: 'x'.repeat(70_000) }));
  assert.deepEqual(await huge.mail(BEARER, { call: 'headers', id: 'big1' }), { kind: 'not_reachable' });
  // An answer just at the limit of a full message is read.
  const fill = (length: number): Send => async () => {
    const head = JSON.stringify({ id: 'big1', payload: { mimeType: 'text/plain', body: { data: '' } }, pad: '' });
    return new Response(head.slice(0, -2) + 'x'.repeat(length - head.length) + '"}');
  };
  assert.equal((await googleSignIn(fill(262_144)).mail(BEARER, { call: 'full', id: 'big1' })).kind, 'words');
  assert.deepEqual(await googleSignIn(fill(262_145)).mail(BEARER, { call: 'full', id: 'big1' }), { kind: 'too_large' });
});

test('a full read asks exactly this of Gmail, never for an attachment, and hands on the three words only', async () => {
  const { gmail, google, box } = client({ fields: 'ignored' });
  box.add({ id: 'w2', at: Date.UTC(2026, 10, 20, 9), body: 'both', words: plainWords });
  const answer = await google.mail(BEARER, { call: 'full', id: 'w2' });
  // Gmail answered more than was asked: the snippet, the raw message, the
  // labels and more. Only the ID and the three words are handed on.
  for (const more of ['raw', 'snippet', 'classificationLabelValues', 'sizeEstimate', 'historyId']) {
    assert.ok(gmail.answered.at(-1)!.includes(`"${more}"`), `Gmail sent ${more}`);
  }
  assert.deepEqual(answer, { kind: 'words', id: 'w2', words: plainWords });
  await google.mail(BEARER, { call: 'headers', id: 'w2' });
  assert.deepEqual(
    gmail.requests.map((request) => [request.method, request.url, request.redirect]),
    [
      ['GET', 'https://gmail.googleapis.com/gmail/v1/users/me/messages/w2?format=full&fields=id%2Cpayload', 'manual'],
      ['GET', 'https://gmail.googleapis.com/gmail/v1/users/me/messages/w2?format=metadata&metadataHeaders=From&metadataHeaders=Subject&fields=id%2Csnippet%2Cpayload%2Fheaders', 'manual'],
    ],
  );
  assert.equal(gmail.requests.some((request) => request.url.includes('attachments')), false);
  // An ID that would make another address is refused before anything is sent.
  assert.deepEqual(await google.mail(BEARER, { call: 'full', id: '../w2' }), { kind: 'refused_address' });
  assert.equal(gmail.requests.length, 2);
});

test('of a full answer only the ID is required, a message Gmail does not have is gone, and the walk of its parts has a bound', async () => {
  const answering = (body: unknown, status = 200): Send => async () => Response.json(body, { status });
  // Only the ID: the mail is read, every word empty.
  assert.deepEqual(await googleSignIn(answering({ id: 'w3' })).mail(BEARER, { call: 'full', id: 'w3' }), { kind: 'words', id: 'w3', words: { sender: '', subject: '', body: '' } });
  // Another ID, or none, is not reachable.
  assert.deepEqual(await googleSignIn(answering({ id: 'other' })).mail(BEARER, { call: 'full', id: 'w3' }), { kind: 'not_reachable' });
  assert.deepEqual(await googleSignIn(answering({ payload: {} })).mail(BEARER, { call: 'full', id: 'w3' }), { kind: 'not_reachable' });
  // Gmail's own answer that it does not have the message is gone, for both reads.
  const missing = { error: { code: 404, message: 'Requested entity was not found.', errors: [{ reason: 'notFound' }] } };
  assert.deepEqual(await googleSignIn(answering(missing, 404)).mail(BEARER, { call: 'full', id: 'w3' }), { kind: 'gone' });
  assert.deepEqual(await googleSignIn(answering(missing, 404)).mail(BEARER, { call: 'headers', id: 'w3' }), { kind: 'gone' });
  // Parts too deep, or past the hundredth, are not looked at.
  const text = { mimeType: 'text/plain', body: { data: 'SGVsbG8' } };
  let deep: unknown = text;
  for (let depth = 0; depth < 10; depth += 1) {
    deep = { mimeType: 'multipart/mixed', parts: [deep] };
  }
  const body = async (payload: unknown) => ((await googleSignIn(answering({ id: 'w3', payload })).mail(BEARER, { call: 'full', id: 'w3' })) as Extract<MailAnswer, { kind: 'words' }>).words.body;
  assert.equal(await body((deep as { parts: unknown[] }).parts[0]), 'Hello');
  assert.equal(await body(deep), '');
  const empties = Array.from({ length: 98 }, () => ({ mimeType: 'text/plain', body: {} }));
  assert.equal(await body({ mimeType: 'multipart/mixed', parts: [...empties, text] }), 'Hello');
  assert.equal(await body({ mimeType: 'multipart/mixed', parts: [...empties, {}, text] }), '');
  // A part with a file name or an attachment ID is passed over, its data
  // unread, and so is data that is not base64url.
  assert.equal(await body({ mimeType: 'multipart/mixed', parts: [{ ...text, filename: 'notes.txt' }, { mimeType: 'text/plain', body: { attachmentId: 'a1', data: 'SGVsbG8' } }, { mimeType: 'text/plain', body: { data: 'not base64!' } }] }), '');
  // An attachment's own parts are passed over with it, whether a file name
  // or an attachment ID marks it.
  const html = (words: string) => ({ mimeType: 'text/html', body: { data: Buffer.from(words).toString('base64url') } });
  for (const marked of [{ filename: 'forwarded.eml' }, { body: { attachmentId: 'a2' } }]) {
    assert.equal(await body({ mimeType: 'multipart/mixed', parts: [{ mimeType: 'message/rfc822', ...marked, parts: [text, html('<p>Inside</p>')] }] }), '', JSON.stringify(marked));
  }
  // Data that does not decode does not take the place of a later part of its
  // kind: plain text or HTML.
  const broken = (mimeType: string) => ({ mimeType, body: { data: 'SGVsbG8==' } });
  assert.equal(await body({ mimeType: 'multipart/mixed', parts: [broken('text/plain'), { mimeType: 'text/plain', body: { data: 'V29ybGQ' } }] }), 'World');
  assert.equal(await body({ mimeType: 'multipart/mixed', parts: [broken('text/html'), html('<p>The later one</p>')] }), 'The later one');
  // Base64url exactly: with no padding or exactly the padding its length
  // calls for, and of a length bytes can have.
  for (const [data, read] of [
    ['SGVsbG8', 'Hello'],
    ['SGVsbG8=', 'Hello'],
    ['SGVsbA', 'Hell'],
    ['SGVsbA==', 'Hell'],
    ['SGVs', 'Hel'],
    ['SGVsbG8==', ''],
    ['SGVsbA=', ''],
    ['SGVs=', ''],
    ['SGVsb', ''],
    ['SG=Vs', ''],
    ['SGVs+A', ''],
  ] as const) {
    assert.equal(await body({ mimeType: 'text/plain', body: { data } }), read, data);
  }
});
