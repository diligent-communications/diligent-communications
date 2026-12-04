// The Mail tab's reads: a page of a place, what changed, the labels and one
// conversation, opened in the test's own process over a test install's
// database, with the real Gmail client against the pretend Google and the
// pretend Gmail. Nothing is sent anywhere: both are functions.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { bytesOfLetters, fileOf, lettersFor } from '../../../contracts/operation.ts';
import type { Answer } from '../../../contracts/operation.ts';
import type { Matter } from '../../../contracts/matter.ts';
import type { Link } from '../../../contracts/link.ts';
import { newMatterId, newMatterWrites } from '../../brief/src/brief.ts';
import { WORDS, pretendFileBytes } from '../../connections/test/helpers/pretend-gmail.ts';
import type { PretendMailbox } from '../../connections/test/helpers/pretend-gmail.ts';
import { linkWrite, newLinkId } from '../../links/src/links.ts';
import { MAIL_READ_LIMITS, safeFileName } from '../src/mail-read.ts';
import { newMessageId, noticeWrite } from '../src/sources.ts';
import { hoursAgo, mailSetUp, newSub, reader, sorter, you } from './helpers/mail-install.ts';
import type { MailSetup } from './helpers/mail-install.ts';
import { wholeDatabase } from './helpers/pretend-mailbox.ts';

let it: MailSetup;
let account: string;
let box: PretendMailbox;
let sub: string;
let jobs: string;
let hidden: string;
// Every answer given in this file, for the search at its end.
const answers: Answer[] = [];

async function read(caller: Parameters<MailSetup['run']>[0], operation: string, input: Record<string, unknown> = {}): Promise<Answer> {
  const answer = await it.run(caller, operation, { account, ...input });
  answers.push(answer);
  return answer;
}

type Row = { thread: string; history_id: string; from: string[]; subject: string; snippet: string; at: string; count: number; labels: string[]; unread: boolean };

test('Drafts joins once on the draft message and thread, including for a known conversation', async () => {
  const sub = newSub();
  const account = await it.connect(sub);
  const box = it.gmail.mailbox(sub);
  const saved = await it.run(you, 'draft_save', { account, kind: 'new', to: '', subject: 'Loose hinge', text: '' });
  assert.equal(saved.result, 'saved');
  const unmatched = box.add({ id: 'without-draft', thread: 'without-draft-thread', labels: ['DRAFT'], at: Date.now() });
  const start = it.gmail.requests.length;
  const first = await it.run(sorter, 'mail_list', { account, place: 'drafts' });
  assert.equal(first.result, 'listed');
  const rows = first.rows as (Row & { draft?: string })[];
  const matched = rows.find((row) => row.thread === saved.thread)!;
  assert.equal(matched.draft, saved.draft);
  assert.equal(rows.find((row) => row.thread === unmatched.thread)?.draft, undefined);
  const lookup = it.gmail.requests.slice(start).map((one) => new URL(one.url)).filter((url) => url.pathname.endsWith('/drafts'));
  assert.equal(lookup.length, 1);
  assert.equal(lookup[0]!.searchParams.get('maxResults'), '500');
  assert.equal(lookup[0]!.searchParams.get('pageToken'), null);
  assert.equal(lookup[0]!.searchParams.get('fields'), 'drafts(id,message(id,threadId))');
  it.gmailBehaves((one, url) => one.method === 'GET' && url.pathname.endsWith('/drafts') ? {
    status: 200,
    body: { drafts: [{ id: saved.draft, message: { id: 'another-version', threadId: saved.thread } }], nextPageToken: 'pretend-page-500' },
  } : 'answer');
  try {
    const before = it.gmail.requests.length;
    const next = await it.run(you, 'mail_list', { account, place: 'drafts', known: `${matched.thread}:${matched.history_id}` });
    assert.equal((next.rows as (Row & { draft?: string })[]).find((row) => row.thread === matched.thread)?.draft, undefined);
    assert.deepEqual(next.same, []);
    assert.equal(it.gmail.requests.slice(before).filter((one) => new URL(one.url).pathname.endsWith('/drafts')).length, 1);
  } finally { it.gmailBehaves(() => 'answer'); }
});

test('the conversation gives Reply-To by its headers before any full read', async () => {
  const sub = newSub();
  const account = await it.connect(sub);
  const box = it.gmail.mailbox(sub);
  box.add({ id: 'with-reply-to', thread: 'reply-addresses', at: hoursAgo(2), headers: [
    { name: 'Reply-To', value: 'Robin <robin@reply.example>' },
    { name: 'Bcc', value: 'never@copy.example' },
  ] });
  box.add({ id: 'without-reply-to', thread: 'reply-addresses', at: hoursAgo(1) });
  const seen = await it.run(sorter, 'thread_get', { account, thread: 'reply-addresses', open: 'without-reply-to' });
  const [withAddress, without] = seen.messages as Record<string, unknown>[];
  assert.equal(withAddress?.read, 'not_asked');
  assert.equal(withAddress?.reply_to, 'Robin <robin@reply.example>');
  assert.equal(without?.reply_to, undefined);
  assert.doesNotMatch(JSON.stringify(seen), /never@copy/);
});

before(async () => {
  it = await mailSetUp();
  sub = newSub();
  account = await it.connect(sub);
  box = it.gmail.mailbox(sub);
  jobs = box.addLabel('Jobs/Harbour Street');
  hidden = box.addLabel('Old receipts', true);
  // A conversation of two in Primary, one in Promotions, one in Updates, one
  // in Social, one sent, one in Spam, and one under the person's label.
  box.add({ id: 'pa1', thread: 'tPrimary', labels: ['INBOX', 'CATEGORY_PERSONAL'], at: hoursAgo(5), words: { sender: `Hollis Brandt <hollis@${WORDS.sender}>`, subject: `Porch steps ${WORDS.subject}`, body: `First note. ${WORDS.body}` } });
  box.add({ id: 'pa2', thread: 'tPrimary', labels: ['INBOX', 'UNREAD', 'CATEGORY_PERSONAL'], at: hoursAgo(1), body: 'both', words: { sender: `"Ines Varga" <ines@${WORDS.sender}>`, subject: `Re: Porch steps ${WORDS.subject}`, body: `Second note. ${WORDS.body}` } });
  box.add({ id: 'pp1', thread: 'tPromo', labels: ['INBOX', 'CATEGORY_PROMOTIONS'], at: hoursAgo(2) });
  box.add({ id: 'pu1', thread: 'tUpdate', labels: ['INBOX', 'UNREAD', 'CATEGORY_UPDATES'], at: hoursAgo(3) });
  box.add({ id: 'ps1', thread: 'tSocial', labels: ['INBOX', 'CATEGORY_SOCIAL'], at: hoursAgo(4) });
  box.add({ id: 'pt1', thread: 'tSent', labels: ['SENT'], at: hoursAgo(6) });
  box.add({ id: 'pj1', thread: 'tSpam', labels: ['SPAM'], at: hoursAgo(1) });
  box.add({ id: 'pl1', thread: 'tJob', labels: [jobs, 'UNREAD'], at: hoursAgo(7), words: { sender: `kit@${WORDS.sender}`, subject: `Harbour Street ${WORDS.subject}`, body: `Job note. ${WORDS.body}` } });
});

after(async () => {
  await it?.close();
});

test('a page of each place lists its conversations, newest first, with a row for each, read in one bundle', async () => {
  const sentBefore = it.gmail.requests.length;
  const primary = await read(you, 'mail_list', { place: 'primary' });
  assert.equal(primary.result, 'listed');
  assert.deepEqual(primary.order, ['tPrimary']);
  const [row] = primary.rows as Row[];
  assert.equal(row!.thread, 'tPrimary');
  assert.deepEqual(row!.from, ['Hollis Brandt', 'Ines Varga']);
  assert.equal(row!.subject, `Porch steps ${WORDS.subject}`);
  assert.equal(row!.count, 2);
  assert.equal(row!.unread, true);
  assert.deepEqual([...row!.labels].sort(), ['CATEGORY_PERSONAL', 'INBOX', 'UNREAD']);
  // The conversation's metadata answer has no internal date, so the time is
  // the newest message's Date header, which has whole seconds.
  assert.equal(row!.at, new Date(new Date(box.messages.find((message) => message.id === 'pa2')!.at).toUTCString()).toISOString());
  assert.match(row!.snippet, new RegExp(WORDS.snippet));
  assert.deepEqual(primary.same, []);
  assert.deepEqual(primary.not_read, []);
  // The page, and its one row asked for alone.
  const sent = it.gmail.requests.slice(sentBefore);
  assert.deepEqual(sent.map((one) => [one.method, new URL(one.url).pathname]), [
    ['GET', '/gmail/v1/users/me/threads'],
    ['GET', '/gmail/v1/users/me/threads/tPrimary'],
  ]);
  const listing = new URL(sent[0]!.url);
  assert.deepEqual(listing.searchParams.getAll('labelIds'), ['INBOX']);
  assert.equal(listing.searchParams.get('q'), 'category:primary');
  assert.equal(listing.searchParams.get('includeSpamTrash'), 'false');
  assert.equal(listing.searchParams.get('maxResults'), String(MAIL_READ_LIMITS.size));
  const thread = new URL(sent[1]!.url);
  assert.equal(thread.searchParams.get('format'), 'metadata');
  // Several rows are read in one bundle: two requests to Gmail, the second a bundle.
  const bundled = it.gmail.requests.length;
  const all = await read(you, 'mail_list', { place: 'all' });
  assert.equal((all.rows as Row[]).length, 6);
  assert.deepEqual(it.gmail.requests.slice(bundled).map((one) => [one.method, new URL(one.url).pathname]), [
    ['GET', '/gmail/v1/users/me/threads'],
    ['POST', '/batch'],
  ]);
  const inside = it.gmail.calls.filter((call) => call.redirect === 'inside a bundle').slice(-6);
  assert.deepEqual(inside.map((call) => new URL(call.url).pathname), ['tPrimary', 'tPromo', 'tUpdate', 'tSocial', 'tSent', 'tJob'].map((one) => `/gmail/v1/users/me/threads/${one}`));
  assert.ok(inside.every((call) => new URL(call.url).searchParams.get('format') === 'metadata'));

  // Updates takes in Social and Forums.
  assert.deepEqual((await read(you, 'mail_list', { place: 'updates' })).order, ['tUpdate', 'tSocial']);
  assert.deepEqual((await read(you, 'mail_list', { place: 'promotions' })).order, ['tPromo']);
  assert.deepEqual((await read(you, 'mail_list', { place: 'sent' })).order, ['tSent']);
  assert.deepEqual((await read(you, 'mail_list', { place: 'spam' })).order, ['tSpam']);
  assert.deepEqual((await read(you, 'mail_list', { place: 'all' })).order, ['tPrimary', 'tPromo', 'tUpdate', 'tSocial', 'tSent', 'tJob']);
  assert.deepEqual((await read(you, 'mail_list', { label: jobs })).order, ['tJob']);
  assert.deepEqual((await read(you, 'mail_list', { search: 'harbour' })).order, ['tJob']);
  // A page carries on where the last ended.
  const first = await read(you, 'mail_list', { place: 'all', size: 4 });
  assert.equal((first.order as string[]).length, 4);
  assert.deepEqual((await read(you, 'mail_list', { place: 'all', size: 4, page: first.next })).order, ['tSent', 'tJob']);
});

test('a page names each conversation already held at the same change number, and reads again only what moved', async () => {
  const held = await read(you, 'mail_list', { place: 'all' });
  const known = (held.rows as Row[]).map((row) => `${row.thread}:${row.history_id}`).join(',');
  const before = it.gmail.requests.length;
  const again = await read(you, 'mail_list', { place: 'all', known });
  assert.deepEqual(again.rows, []);
  assert.deepEqual([...(again.same as string[])].sort(), [...(held.order as string[])].sort());
  // The page alone: no bundle.
  assert.deepEqual(it.gmail.requests.slice(before).map((one) => new URL(one.url).pathname), ['/gmail/v1/users/me/threads']);
  // A label added to one message moves its conversation's change number.
  box.relabel('pp1', ['STARRED']);
  const moved = await read(you, 'mail_list', { place: 'all', known });
  assert.deepEqual((moved.rows as Row[]).map((row) => row.thread), ['tPromo']);
  assert.ok((moved.rows as Row[])[0]!.labels.includes('STARRED'));
});

test('what changed since a change number names the conversations and labels, and says when Gmail no longer keeps it', async () => {
  const start = await read(you, 'mail_changes');
  assert.equal(start.result, 'start');
  const since = String(start.history_id);
  box.add({ id: 'pn1', thread: 'tNew', labels: ['INBOX', 'UNREAD', 'CATEGORY_PERSONAL'], at: hoursAgo(0) });
  box.relabel('pa1', ['STARRED']);
  const changes = await read(you, 'mail_changes', { since });
  assert.equal(changes.result, 'changes');
  assert.deepEqual([...(changes.threads as string[])].sort(), ['tNew', 'tPrimary']);
  assert.deepEqual(changes.labels, ['STARRED']);
  assert.equal(changes.unplaced, false);
  assert.equal(changes.next, null);
  assert.equal(changes.history_id, String(box.history));
  // The history is asked for by its four types, the thread of each change included.
  const asked = new URL(it.gmail.calls.at(-1)!.url);
  assert.equal(asked.pathname, '/gmail/v1/users/me/history');
  assert.deepEqual(asked.searchParams.getAll('historyTypes'), ['messageAdded', 'messageDeleted', 'labelAdded', 'labelRemoved']);
  assert.match(asked.searchParams.get('fields')!, /messagesDeleted\(message\(id,threadId\)\)/);
  assert.equal((await read(you, 'mail_changes', { since: String(box.history) })).threads instanceof Array, true);
  box.forgetHistory();
  assert.equal((await read(you, 'mail_changes', { since })).result, 'too_old');
});

test('a change whose thread Gmail leaves out is said to be unplaced', async () => {
  const without = await mailSetUp({ historyThreads: 'missing' });
  try {
    const own = newSub();
    const id = await without.connect(own);
    const start = await without.run(you, 'mail_changes', { account: id });
    without.gmail.mailbox(own).add({ id: 'pw1', thread: 'tW', at: hoursAgo(0) });
    const changes = await without.run(you, 'mail_changes', { account: id, since: String(start.history_id) });
    assert.deepEqual([changes.result, changes.unplaced, changes.threads], ['changes', true, []]);
  } finally {
    await without.close();
  }
});

test("the labels: the folders in their order, the person's labels by name, counts, a hidden one named and not counted, and the tabs' estimates", async () => {
  const labels = await read(you, 'mail_labels');
  assert.equal(labels.result, 'labels');
  const named = labels.labels as { id: string; name: string; kind: string; shown: boolean; threads: number | null; unread: number | null }[];
  assert.deepEqual(named.map((label) => label.id), ['INBOX', 'STARRED', 'IMPORTANT', 'SENT', 'DRAFT', 'SPAM', 'TRASH', jobs, hidden]);
  const job = named.find((label) => label.id === jobs)!;
  assert.deepEqual([job.kind, job.shown, job.threads, job.unread], ['label', true, 1, 1]);
  const old = named.find((label) => label.id === hidden)!;
  assert.deepEqual([old.shown, old.threads, old.unread], [false, null, null]);
  assert.equal(named.find((label) => label.id === 'SENT')!.kind, 'folder');
  assert.deepEqual(labels.tabs, [
    { place: 'primary', unread_about: 2 },
    { place: 'updates', unread_about: 1 },
    { place: 'promotions', unread_about: 0 },
  ]);
  assert.equal(labels.next, null);
});

test('one conversation: every message by its headers, the newest and the unread read whole, its HTML for the person only', async () => {
  const thread = await read(you, 'thread_get', { thread: 'tPrimary', formatted: true });
  assert.equal(thread.result, 'thread');
  const messages = thread.messages as Record<string, unknown>[];
  assert.deepEqual(messages.map((message) => [message.id, message.read]), [['pa1', 'not_asked'], ['pa2', 'read']]);
  assert.equal(messages[0]!.from, `Hollis Brandt <hollis@${WORDS.sender}>`);
  assert.equal(messages[1]!.text, `Second note. ${WORDS.body}`);
  const html = messages[1]!.html as { data: string; charset: string };
  assert.equal(html.charset, 'UTF-8');
  assert.match(Buffer.from(html.data, 'base64url').toString('utf8'), new RegExp(WORDS.html));
  assert.deepEqual(messages[1]!.attachments, [{ name: `quote-${WORDS.attachment}.pdf`, type: 'application/pdf', size: 48_213, part: '1' }]);
  // The messages asked for, and only those of this conversation.
  const callsBefore = it.gmail.calls.length;
  const asked = await read(you, 'thread_get', { thread: 'tPrimary', open: 'pa1,pp1' });
  // A message of another conversation is not even asked for.
  assert.deepEqual(
    it.gmail.calls.slice(callsBefore).map((call) => new URL(call.url).pathname).filter((one) => one.includes('/messages/')),
    ['/gmail/v1/users/me/messages/pa1'],
  );
  assert.deepEqual((asked.messages as Record<string, unknown>[]).map((message) => message.read), ['read', 'not_asked']);
  assert.equal('html' in (asked.messages as Record<string, unknown>[])[0]!, false);
  // An agent is given text, never HTML, whatever it asks for.
  const agents = await read(sorter, 'thread_get', { thread: 'tPrimary', formatted: true });
  const agentRead = (agents.messages as Record<string, unknown>[]).find((message) => message.read === 'read')!;
  assert.equal(agentRead.text, `Second note. ${WORDS.body}`);
  assert.equal('html' in agentRead, false);
  assert.equal((await read(you, 'thread_get', { thread: 'tNothing' })).result, 'gone');
});

test("a file of a message is the person's alone: handed over with a name safe to save it under, its letters never in the answer an agent or a log could see", async () => {
  const file = await read(you, 'attachment_get', { message: 'pa2', part: '1' });
  assert.equal(file.result, 'file');
  const { description: _description, ...fields } = JSON.parse(JSON.stringify(file)) as Answer;
  assert.deepEqual(fields, { result: 'file', account, message: 'pa2', part: '1', name: `quote-${WORDS.attachment}.pdf`, save_as: `quote-${WORDS.attachment}.pdf`, type: 'application/pdf', size: 48_213 });
  const letters = fileOf(file)!;
  assert.equal(letters.length, lettersFor(48_213));
  const bytes = bytesOfLetters(new TextDecoder().decode(await new Response(letters.letters).arrayBuffer()));
  assert.deepEqual(bytes, pretendFileBytes('pa2'));
  // The letters travel beside the answer, never in it.
  assert.equal(JSON.stringify(file).includes('data'), false);
  assert.equal((await read(you, 'attachment_get', { message: 'pa2', part: '0' })).result, 'gone');
  assert.equal((await read(you, 'attachment_get', { message: 'no-such', part: '1' })).result, 'gone');
  assert.equal((await read(you, 'attachment_get', { message: 'a/b', part: '1' })).result, 'invalid_input');
  // An agent is never given the file, at any level, and Gmail is not asked.
  const before = it.gmail.requests.length;
  assert.equal((await read(sorter, 'attachment_get', { message: 'pa2', part: '1' })).result, 'not_allowed');
  assert.equal((await read(reader, 'attachment_get', { message: 'pa2', part: '1' })).result, 'not_allowed');
  assert.equal(it.gmail.requests.length, before);
});

test('a name to save a file under keeps what it can of the name the message gives, and no folder, device or mark a system refuses', () => {
  assert.equal(safeFileName('site-plan.pdf'), 'site-plan.pdf');
  assert.equal(safeFileName('..\\..\\CON<"rota">:|?*.txt. '), '_.._CON__rota______.txt');
  assert.equal(safeFileName('../../etc/passwd'), '_.._etc_passwd');
  assert.equal(safeFileName('nul.txt'), '_nul.txt');
  assert.equal(safeFileName('\u0000\u001f'), '__');
  assert.equal(safeFileName(' . '), 'attachment');
  assert.equal(safeFileName(''), 'attachment');
  assert.equal([...safeFileName('é'.repeat(300))].length, 200);
});

test('a file whose name hides its extension is shown and saved under one name, ending in the extension it is saved with, and its bytes and part are unchanged', async () => {
  // Gmail is made to name pa2's file `invoice` + RIGHT-TO-LEFT OVERRIDE +
  // `fdp.exe`, which shows as `invoiceexe.pdf`. Only the name changes.
  const given = `quote-${WORDS.attachment}.pdf`;
  const spoof = `invoice${String.fromCharCode(0x202e)}fdp.exe`;
  let inner = false;
  it.gmailBehaves(async (one, url) => {
    if (inner || one.method !== 'GET' || !url.pathname.endsWith('/messages/pa2')) return 'answer';
    inner = true;
    try {
      const real = await it.gmail.send(new Request(one.url, { headers: one.authorization === null ? {} : { authorization: one.authorization } }));
      const text = await real.text();
      return { status: real.status, body: JSON.parse(text.replaceAll(given, JSON.stringify(spoof).slice(1, -1))) };
    } finally {
      inner = false;
    }
  });
  try {
    const thread = await read(you, 'thread_get', { thread: 'tPrimary', open: 'pa2' });
    const message = (thread.messages as { id: string; attachments?: { name: string; part: string | null; size: number | null; type: string }[] }[]).find((one) => one.id === 'pa2')!;
    assert.equal(message.attachments!.length, 1);
    const shown = message.attachments![0]!;
    assert.equal(shown.name, 'invoicefdp.exe');
    assert.ok(shown.name.endsWith('.exe'));
    assert.equal(shown.part, '1');
    assert.equal(shown.type, 'application/pdf');
    const file = await read(you, 'attachment_get', { message: 'pa2', part: shown.part! });
    assert.equal(file.result, 'file');
    assert.equal(file.name, spoof);
    assert.equal(file.save_as, shown.name);
    const letters = fileOf(file)!;
    assert.deepEqual(bytesOfLetters(new TextDecoder().decode(await new Response(letters.letters).arrayBuffer())), pretendFileBytes('pa2'));
    // An agent is shown the same name.
    const agents = await read(sorter, 'thread_get', { thread: 'tPrimary', open: 'pa2' });
    assert.equal((agents.messages as { id: string; attachments?: { name: string }[] }[]).find((one) => one.id === 'pa2')!.attachments![0]!.name, 'invoicefdp.exe');
  } finally {
    it.gmailBehaves(() => 'answer');
  }
  // An ordinary name is shown as the message gives it.
  const plain = await read(you, 'thread_get', { thread: 'tPrimary', open: 'pa2' });
  assert.equal((plain.messages as { id: string; attachments?: { name: string }[] }[]).find((one) => one.id === 'pa2')!.attachments![0]!.name, given);
});

test('a name to save a file under drops every hidden mark, so the name a person sees ends in the extension it is saved with', () => {
  // `invoice` + RIGHT-TO-LEFT OVERRIDE + `fdp.exe` shows as `invoiceexe.pdf`.
  const spoof = 'invoice\u202efdp.exe';
  const saved = safeFileName(spoof);
  assert.equal(saved, 'invoicefdp.exe');
  assert.ok(saved.endsWith('.exe'));
  // Every direction mark, override and isolate, the other invisible format
  // marks, the C1 controls and the line and paragraph separators.
  const hidden = ['\u061c', '\u200b', '\u200e', '\u200f', '\u202a', '\u202b', '\u202c', '\u202d', '\u202e', '\u2066', '\u2067', '\u2068', '\u2069', '\u2060', '\u00ad', '\ufeff', '\u0080', '\u0085', '\u009f', '\u2028', '\u2029'];
  for (const mark of hidden) {
    const name = safeFileName(`photo${mark}gpj.${mark}scr${mark}`);
    assert.equal(name, 'photogpj.scr', `U+${mark.codePointAt(0)!.toString(16)}`);
    assert.doesNotMatch(name, /[\u0080-\u009f\u2028\u2029\p{Cf}]/u);
  }
  // A name of hidden marks only falls back, and one in front cannot hide a device name.
  assert.equal(safeFileName('\u202e\u2066\u0085'), 'attachment');
  assert.equal(safeFileName('\u200bcon.txt'), '_con.txt');
  // International names stay as they are, joiners where a script or emoji needs them included.
  assert.equal(safeFileName('Préstamo – 2026.pdf'), 'Préstamo – 2026.pdf');
  assert.equal(safeFileName('تقرير السنة.pdf'), 'تقرير السنة.pdf');
  assert.equal(safeFileName('می\u200cخواهم.docx'), 'می\u200cخواهم.docx');
  assert.equal(safeFileName('\u{1f468}\u200d\u{1f469}.png'), '\u{1f468}\u200d\u{1f469}.png');
  assert.equal(safeFileName('見積書.xlsx'), '見積書.xlsx');
  assert.equal(safeFileName('a\u200d.exe'), 'a.exe');
});

test('the two reads that carry a mail\'s words are refused to an agent at Read; the counts and the changes are not', async () => {
  assert.equal((await read(reader, 'mail_list', { place: 'primary' })).result, 'not_allowed');
  assert.equal((await read(reader, 'thread_get', { thread: 'tPrimary' })).result, 'not_allowed');
  assert.equal((await read(reader, 'mail_labels')).result, 'labels');
  assert.equal((await read(reader, 'mail_changes')).result, 'start');
  assert.equal((await read(sorter, 'mail_list', { place: 'primary' })).result, 'listed');
});

test('at reference, an agent is answered reference_level and nothing is asked of Google, a sign-in renewal included', async () => {
  assert.equal((await it.run(you, 'settings_set', { handover_level: 'reference' })).result, 'changed');
  try {
    const before = it.sent();
    for (const [operation, input] of [
      ['mail_labels', {}],
      ['mail_changes', {}],
      ['mail_list', { place: 'primary' }],
      ['thread_get', { thread: 'tPrimary' }],
    ] as const) {
      const answer = await read(sorter, operation, input);
      assert.equal(answer.result, 'reference_level', operation);
    }
    assert.equal(it.sent(), before, 'no request to Google');
    // The person is answered as before.
    assert.equal((await read(you, 'mail_list', { place: 'primary' })).result, 'listed');
  } finally {
    assert.equal((await it.run(you, 'settings_set', { handover_level: 'full' })).result, 'changed');
  }
});

test('answers inside a bundle are matched to their requests by their Content-ID, whatever their order', async () => {
  const turned = await mailSetUp({ bundleOrder: 'reversed' });
  try {
    const own = newSub();
    const id = await turned.connect(own);
    const ownBox = turned.gmail.mailbox(own);
    for (const [index, name] of ['A', 'B', 'C'].entries()) {
      ownBox.add({ id: `pr${name}`, thread: `t${name}`, labels: ['INBOX'], at: hoursAgo(index + 1), words: { sender: `${name} Person <p@${WORDS.sender}>`, subject: `Subject ${name}`, body: 'Words.' } });
    }
    const listed = await turned.run(you, 'mail_list', { account: id, place: 'inbox' });
    assert.deepEqual((listed.rows as Row[]).map((row) => [row.thread, row.subject]), [['tA', 'Subject A'], ['tB', 'Subject B'], ['tC', 'Subject C']]);
  } finally {
    await turned.close();
  }
});

test('a conversation Gmail could not answer inside a bundle is named not read, and a wait asked for is given', async () => {
  it.gmailBehaves((_request, url) => (url.pathname.endsWith('/threads/tUpdate') ? { status: 500, body: { error: { code: 500 } } } : url.pathname.endsWith('/threads/tSocial') ? { status: 429, headers: { 'retry-after': '30' }, body: { error: { code: 429 } } } : 'answer'));
  try {
    const listed = await read(you, 'mail_list', { place: 'updates' });
    assert.equal(listed.result, 'listed');
    assert.deepEqual(listed.rows, []);
    assert.deepEqual(listed.not_read, ['tUpdate', 'tSocial']);
    assert.equal(listed.wait_seconds, 30);
    // A rate limit with no wait asked for gives none, not a wait of nothing.
    it.gmailBehaves((_request, url) => (url.pathname.endsWith('/threads/tUpdate') ? { status: 429, body: { error: { code: 429 } } } : url.pathname.endsWith('/threads/tSocial') ? { status: 403, body: { error: { code: 403, errors: [{ reason: 'userRateLimitExceeded' }] } } } : 'answer'));
    const noWait = await read(you, 'mail_list', { place: 'updates' });
    assert.deepEqual([noWait.not_read, noWait.wait_seconds], [['tUpdate', 'tSocial'], null]);
    // A bundle refused as a whole, with a wait: every conversation is not read.
    it.gmailBehaves((_request, url) => (url.pathname === '/batch' ? { status: 429, headers: { 'retry-after': '12' } } : 'answer'));
    const whole = await read(you, 'mail_list', { place: 'updates' });
    assert.deepEqual(whole.not_read, ['tUpdate', 'tSocial']);
    assert.equal(whole.wait_seconds, 12);
    // The page itself refused: the mail read is rate limited, with the wait.
    it.gmailBehaves((_request, url) => (url.pathname.endsWith('/threads') ? { status: 429, headers: { 'retry-after': '7' } } : 'answer'));
    const page = await read(you, 'mail_list', { place: 'updates' });
    assert.deepEqual([page.result, page.wait_seconds], ['rate_limited', 7]);
  } finally {
    it.gmailBehaves(() => 'answer');
  }
});

test('a bundle whose answer is too long to read is asked for again one at a time, at most ten, and the rest are not read', async () => {
  const many = await mailSetUp();
  try {
    const own = newSub();
    const id = await many.connect(own);
    const ownBox = many.gmail.mailbox(own);
    for (let index = 0; index < 12; index += 1) {
      ownBox.add({ id: `pm${index}`, thread: `tm${index}`, labels: ['INBOX'], at: hoursAgo(index + 1) });
    }
    many.gmailBehaves((_request, url) => (url.pathname === '/batch' ? { status: 200, headers: { 'content-type': 'multipart/mixed; boundary=over' }, body: 'x'.repeat(1_100_000) } : 'answer'));
    const before = many.gmail.requests.length;
    const listed = await many.run(you, 'mail_list', { account: id, place: 'inbox' });
    assert.equal((listed.rows as Row[]).length, MAIL_READ_LIMITS.alone);
    assert.deepEqual(listed.not_read, ['tm10', 'tm11']);
    // The page, the bundle, and ten alone.
    assert.equal(many.gmail.requests.length - before, 12);
  } finally {
    await many.close();
  }
});

test('a conversation whose messages carry neither an internal date nor a Date header has no time, and the rest keep theirs', async () => {
  const bare = await mailSetUp();
  try {
    const own = newSub();
    const id = await bare.connect(own);
    const ownBox = bare.gmail.mailbox(own);
    ownBox.add({ id: 'pd1', thread: 'tDated', labels: ['INBOX'], at: hoursAgo(2) });
    ownBox.add({ id: 'pn1', thread: 'tUndated', labels: ['INBOX'], at: hoursAgo(1), date: null });
    const listed = await bare.run(you, 'mail_list', { account: id, place: 'inbox' });
    const at = Object.fromEntries((listed.rows as Row[]).map((row) => [row.thread, row.at]));
    assert.deepEqual(at, { tUndated: null, tDated: new Date(new Date(ownBox.messages[0]!.at).toUTCString()).toISOString() });
    // Nothing of a conversation's metadata answer carried an internal date.
    assert.equal(bare.gmail.answered.filter((answer) => answer.includes('"messages"')).some((answer) => answer.includes('internalDate')), false);
  } finally {
    await bare.close();
  }
});

test('a page Gmail would not take is page_refused, for a place and for the changes', async () => {
  const listed = await read(you, 'mail_list', { place: 'all', page: 'not-a-page-gmail-gave' });
  assert.equal(listed.result, 'page_refused');
  const start = await read(you, 'mail_changes');
  const changes = await read(you, 'mail_changes', { since: String(start.history_id), page: 'not-a-page-gmail-gave' });
  assert.equal(changes.result, 'page_refused');
});

test("mail_labels sends Google at most 13 requests, a bundle too long to read included, and a label's long name is cut, never dropped", async () => {
  const many = await mailSetUp();
  try {
    const own = newSub();
    const id = await many.connect(own);
    const ownBox = many.gmail.mailbox(own);
    for (let index = 0; index < 45; index += 1) {
      ownBox.addLabel(`Job ${String(index).padStart(2, '0')}`);
    }
    const long = ownBox.addLabel(`Z ${'long name '.repeat(60)}`);
    const plain = await many.run(you, 'mail_labels', { account: id });
    const named = plain.labels as { id: string; name: string; threads: number | null }[];
    assert.equal(named.find((label) => label.id === long)!.name.length, 500);
    assert.equal(plain.next, String(MAIL_READ_LIMITS.counted));
    // The counts' bundle answered too long to read: ten are asked alone, and the rest have no count.
    many.gmailBehaves((_request, url) => (url.pathname === '/batch' ? { status: 200, headers: { 'content-type': 'multipart/mixed; boundary=over' }, body: 'x'.repeat(1_100_000) } : 'answer'));
    const before = many.sent();
    const over = await many.run(you, 'mail_labels', { account: id });
    assert.equal(over.result, 'labels');
    assert.equal(many.sent() - before, 13, 'the renewal, the labels, the bundle and ten alone');
    assert.equal((over.labels as { threads: number | null }[]).filter((label) => label.threads !== null).length, MAIL_READ_LIMITS.alone);
  } finally {
    await many.close();
  }
});

test('the matter each conversation belongs to, through its linked messages, and only for that mailbox', async () => {
  const now = new Date();
  const matter: Matter = {
    id: newMatterId(),
    version: 1,
    kind: 'reply',
    lane: 'jobs',
    title: 'Step measurements',
    next_action: 'Send the measurements',
    owed_by: 'you',
    summary: 'Hollis needs the porch step measurements.',
    latest_update: 'Asked again.',
    timing: 'Before Friday',
    state: 'open',
    snoozed_until: null,
    main_action: 'reply',
    notes: '',
    due: null,
    set_by_you: [],
  };
  const message = (thread: string, owner: string) => ({
    id: newMessageId(),
    kind: 'mail' as const,
    account: owner,
    provider_id: `pv-${newMessageId()}`,
    thread,
    happened_at: now.toISOString(),
    noticed_at: now.toISOString(),
    hints: [],
    reachable: 'yes' as const,
    outcome: null,
    reason: null,
    outcome_by: null,
    outcome_at: null,
    run: null,
  });
  const linked = message('tPrimary', account);
  const removed = message('tPromo', account);
  const elsewhere = message('tSent', 'ffffffffffffffff');
  const link = (to: string, state: Link['state']): Link => ({
    id: newLinkId(),
    kind: 'message',
    matter: matter.id,
    message: to,
    person: null,
    state,
    made_by: 'you',
    made_at: now.toISOString(),
    accepted_by: null,
    accepted_at: null,
    removed_by: state === 'removed' ? 'you' : null,
    removed_at: state === 'removed' ? now.toISOString() : null,
    quote: 'The steps.',
    sender: 'Hollis',
    sent_at: now.toISOString(),
  });
  await it.store.land([...newMatterWrites(matter, 'you', now), noticeWrite(linked), noticeWrite(removed), noticeWrite(elsewhere), linkWrite(link(linked.id, 'active')), linkWrite(link(removed.id, 'removed')), linkWrite(link(elsewhere.id, 'active'))]);
  const found = await read(reader, 'matter_by_thread', { threads: 'tPrimary,tPromo,tSent,tNothing' });
  assert.equal(found.result, 'found');
  assert.deepEqual(found.matters, [{ thread: 'tPrimary', matter: matter.id, title: 'Step measurements', state: 'open' }]);
});

test('nothing of a mail is kept, and the reads leave no line and no kept answer', async () => {
  const everything = await wholeDatabase(it.database);
  for (const mark of [WORDS.subject, WORDS.sender, WORDS.body, WORDS.snippet, WORDS.html, WORDS.attachment, 'Porch steps', 'Harbour Street']) {
    assert.equal(everything.includes(mark), false, mark);
  }
  assert.ok(answers.some((answer) => JSON.stringify(answer).includes(WORDS.body)), 'the words did reach the answers');
  const lines = await it.store.rows<{ operation: string }>("SELECT operation FROM activity WHERE operation IN ('mail_labels', 'mail_changes', 'mail_list', 'thread_get', 'matter_by_thread')");
  assert.deepEqual(lines, []);
});
