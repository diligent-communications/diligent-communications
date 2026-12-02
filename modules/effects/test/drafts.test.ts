import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { after, before, test } from 'node:test';
import MailComposer from 'nodemailer/lib/mail-composer';
import { GMAIL_READ } from '../../connections/src/connections.ts';
import { DRAFT_RAW_LIMIT, googleSignIn } from '../../connections/src/google.ts';
import { NATIVE_DRAFT_SHAPES, addNativeDraft } from '../../connections/test/helpers/pretend-gmail.ts';
import { mailSetUp, newSub, nobody, sorter, you } from '../../sources/test/helpers/mail-install.ts';
import type { MailSetup } from '../../sources/test/helpers/mail-install.ts';
import { wholeDatabase } from '../../sources/test/helpers/pretend-mailbox.ts';

const body = '  DRAFTBODYMARK <b title="x"> & \'quoted\' > café\n\n\tsecond line\n';
const subject = `DRAFTSUBJECTMARK ${'é🧰'.repeat(55)}`;
const recipient = 'draft-to@draft-address-mark.example';
const cc = 'draft-cc@draft-address-mark.example';
const input = { kind: 'new', to: recipient, cc, subject, text: body };
let it: MailSetup;

before(async () => { it = await mailSetUp({ waitMs: 1_500, fields: 'honoured' }); });
after(async () => { await it?.close(); });

async function mailbox(grant?: string) {
  const sub = newSub();
  return { account: await it.connect(sub, undefined, grant), box: it.gmail.mailbox(sub) };
}

function calls(from: number) {
  return it.gmail.calls.slice(from).map(({ method, url, redirect }) => {
    const parsed = new URL(url);
    assert.equal(parsed.origin, 'https://gmail.googleapis.com');
    assert.equal(redirect, 'manual');
    return [method, parsed.pathname.replace('/gmail/v1/users/me/', ''), parsed.searchParams.get('format')];
  });
}

test('owner creates, reads and replaces a draft by its live version; a repeat makes no call', async () => {
  const { account, box } = await mailbox();
  const from = it.gmail.calls.length;
  const first = { ...input, account, request_id: 'draft-save-repeat-01' };
  const saved = await it.run(you, 'draft_save', first);
  assert.equal(saved.result, 'saved');
  assert.equal(saved.joined, false);
  assert.deepEqual(await it.run(you, 'draft_save', first), saved);
  assert.equal((await it.run(you, 'draft_save', { ...first, text: 'Different text' })).result, 'request_id_reused');
  const draft = String(saved.draft);
  const draftHeader = () => box.drafts.get(draft)!.payload.headers.find(({ name }) => name.toLowerCase() === 'message-id')!.value;
  const firstId = draftHeader();
  assert.match(firstId, /^<CA\+pretend_\d+=@mail\.gmail\.com>$/);
  const read = await it.run(you, 'draft_get', { account, draft });
  assert.deepEqual({ ...read, description: undefined }, {
    result: 'draft', description: undefined, draft, version: saved.version, thread: saved.thread, to: recipient, cc, bcc: '', subject, text: body, can_send: true, can_edit: true,
  });
  const change = { ...input, account, draft, version: saved.version, text: 'Replacement' };
  const replaced = await it.run(you, 'draft_save', change);
  assert.equal(replaced.result, 'saved');
  assert.equal(replaced.draft, draft);
  assert.notEqual(replaced.version, saved.version);
  assert.match(draftHeader(), /^<CA\+pretend_\d+=@mail\.gmail\.com>$/);
  assert.notEqual(draftHeader(), firstId);
  assert.equal((await it.run(you, 'draft_save', change)).result, 'draft_changed');
  assert.equal((await it.run(you, 'draft_get', { account, draft })).text, 'Replacement');
  assert.equal(box.drafts.size, 1);
  assert.deepEqual(calls(from), [
    ['POST', 'drafts', null], ['GET', `drafts/${draft}`, 'full'], ['GET', `drafts/${draft}`, 'full'],
    ['PUT', `drafts/${draft}`, null], ['GET', `drafts/${draft}`, 'full'], ['GET', `drafts/${draft}`, 'full'],
  ]);
});

test('a draft read reports sendability separately from editability', async () => {
  const { account, box } = await mailbox();
  const saved = await it.run(you, 'draft_save', { ...input, account });
  const draft = String(saved.draft);
  const header = box.drafts.get(draft)!.payload.headers.find(({ name }) => name.toLowerCase() === 'message-id')!;
  header.value = '<Native+abc=_-9.2@mail.gmail.com>';
  assert.equal((await it.run(you, 'draft_get', { account, draft })).can_send, true);
  header.value = '<other@example.test>';
  const other = await it.run(you, 'draft_get', { account, draft });
  assert.deepEqual([other.can_send, other.can_edit], [false, true]);
  assert.doesNotMatch(JSON.stringify(other), /other@example/);
});

test('native draft content is read only and a direct save never replaces it', async (t) => {
  const { account, box } = await mailbox();
  for (const shape of NATIVE_DRAFT_SHAPES) await t.test(shape, async () => {
    const { id: draft, version } = addNativeDraft(box, shape);
    const before = structuredClone(box.drafts.get(draft)!.payload);
    const from = it.gmail.calls.length;
    const read = await it.run(you, 'draft_get', { account, draft });
    assert.deepEqual([read.result, read.can_send, read.can_edit], ['draft', true, false]);
    const refused = await it.run(you, 'draft_save', { ...input, account, draft, version });
    assert.equal(refused.result, 'draft_read_only');
    assert.deepEqual(calls(from), [['GET', `drafts/${draft}`, 'full'], ['GET', `drafts/${draft}`, 'full']]);
    assert.deepEqual(box.drafts.get(draft)?.payload, before);
    assert.deepEqual(await it.store.rows('SELECT state FROM effects_send_claims WHERE account = ? AND draft = ?', account, draft), []);
  });
});

test('parentless replacement preserves the live reply headers and uses the supplied subject', async () => {
  const { account, box } = await mailbox();
  const parent = box.add({ id: 'subject-parent', thread: 'subject-thread', at: Date.now(), words: { sender: 'parent@example.test', subject: 'Porch', body: 'Original' }, headers: [
    { name: 'Message-ID', value: '<parent@example.test>' }, { name: 'References', value: '<earlier@example.test>' },
  ] });
  const saved = await it.run(you, 'draft_save', { ...input, account, kind: 'reply', message: parent.id, thread: parent.thread });
  assert.equal(saved.joined, true);
  const draft = String(saved.draft);
  const replacement = { account, draft, version: saved.version, kind: 'reply_all', to: recipient, text: 'Changed text' };
  const before = it.gmail.calls.length;
  const same = await it.run(you, 'draft_save', replacement);
  assert.equal(same.joined, true);
  assert.deepEqual(calls(before), [['GET', `drafts/${draft}`, 'full'], ['PUT', `drafts/${draft}`, null]]);
  assert.equal((await it.run(you, 'draft_get', { account, draft })).subject, 'Re: Porch');
  const edited = await it.run(you, 'draft_save', { ...replacement, version: same.version, subject: 'A different subject' });
  assert.equal(edited.result, 'saved');
  assert.equal(edited.joined, false);
  const mime = Buffer.from(box.drafts.get(draft)!.raw, 'base64url').toString().replace(/\r\n[ \t]+/g, ' ');
  assert.match(mime, /^In-Reply-To: <parent@example\.test>$/m);
  assert.match(mime, /^References: <earlier@example\.test> <parent@example\.test>$/m);
  assert.match(mime, /^Subject: A different subject$/m);
});

test('a parentless replacement holds through the build and releases on a kept refusal', async (t) => {
  const { account } = await mailbox();
  const saved = await it.run(you, 'draft_save', { ...input, account });
  const draft = String(saved.draft);
  const contents = { ...input, account, draft, version: saved.version, subject: 'Paused build', request_id: 'paused-build' };
  const { promise: entered, resolve: building } = Promise.withResolvers<void>();
  const { promise: resume, resolve: finish } = Promise.withResolvers<void>();
  const compile = MailComposer.prototype.compile;
  t.mock.method(MailComposer.prototype, 'compile', function (this: MailComposer) {
    const compiled = compile.call(this);
    t.mock.method(compiled, 'build', async () => {
      building();
      await resume;
      throw new Error('synthetic build refusal');
    });
    return compiled;
  });
  const from = it.gmail.calls.length;
  const saving = it.run(you, 'draft_save', contents);
  try {
    assert.equal(await Promise.race([entered.then(() => 'building'), saving.then((answer) => answer.result)]), 'building');
    assert.equal((await it.run(you, 'mail_send', { account, draft, version: saved.version })).result, 'draft_busy');
  } finally { finish(); }
  const refused = await saving;
  assert.equal(refused.result, 'refused');
  assert.deepEqual(await it.store.rows('SELECT state FROM effects_send_claims WHERE account = ? AND draft = ?', account, draft), []);
  assert.deepEqual(await it.run(you, 'draft_save', contents), refused);
  assert.deepEqual(calls(from), [['GET', `drafts/${draft}`, 'full']]);
});

test('a parentless replacement releases its hold on invalid addresses or size', async () => {
  const { account } = await mailbox();
  const saved = await it.run(you, 'draft_save', { ...input, account });
  const draft = String(saved.draft);
  const replacement = { ...input, account, draft, version: saved.version };
  const from = it.gmail.calls.length;
  for (const fields of [{ request_id: 'bad-address', to: 'no-at-sign' }, { request_id: 'too-many-bytes', text: 'é'.repeat(20_001) }]) {
    const request = { ...replacement, ...fields };
    const answer = await it.run(you, 'draft_save', request);
    assert.equal(answer.result, fields.to === undefined ? 'too_long' : 'invalid_input');
    assert.deepEqual(await it.store.rows('SELECT state FROM effects_send_claims WHERE account = ? AND draft = ?', account, draft), []);
    assert.deepEqual(await it.run(you, 'draft_save', request), answer);
  }
  assert.deepEqual(calls(from), []);
});

test('the built message folds and encodes its headers and has matching plain and escaped HTML parts', async () => {
  const { account, box } = await mailbox();
  const saved = await it.run(you, 'draft_save', { ...input, account });
  const raw = box.drafts.get(String(saved.draft))?.raw ?? '';
  assert.match(raw, /^[A-Za-z0-9_-]+$/);
  const mime: string = Buffer.from(raw, 'base64url').toString();
  assert.doesNotMatch(mime, /(?<!\r)\n|\r(?!\n)/);
  assert.ok(mime.split('\r\n').every((line) => line.length <= 998));
  const [headers] = mime.split('\r\n\r\n');
  assert.match(headers!, /^Message-ID: <[a-f0-9-]{36}@diligent\.invalid>$/m);
  assert.match(headers!, /^Date: .* \+0000$/m);
  assert.match(headers!, /^From: box\d+@harbour-joinery\.example$/m);
  assert.match(headers!, /^MIME-Version: 1\.0$/m);
  assert.doesNotMatch(headers!, /^Bcc:/m);
  const folded = /^Subject: (.+(?:\r\n[ \t].+)*)/m.exec(headers!)?.[1] ?? '';
  assert.ok(`Subject: ${folded}`.split('\r\n').every((line) => line.length <= 76));
  const words = [...folded.matchAll(/=\?UTF-8\?B\?([A-Za-z0-9+/=]+)\?=/gi)];
  assert.ok(words.length > 1 && words.every((word) => word[0].length <= 75));
  // Folded encoded words carry the exact non-ASCII text. The composer can
  // leave an initial ASCII token outside the encoded words.
  const decoded = folded.replace(/\r\n[ \t](?==\?)/g, '').replace(/=\?UTF-8\?B\?([A-Za-z0-9+/=]+)\?=/gi, (_, data: string) => Buffer.from(data, 'base64').toString());
  assert.equal(decoded, subject);
  const parts = [...mime.matchAll(/Content-Type: text\/(plain|html); charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n([A-Za-z0-9+/=\r\n]*?)\r\n--/gi)];
  assert.deepEqual(parts.map((part) => part[1]), ['plain', 'html']);
  for (const part of parts) assert.ok(part[2]!.split('\r\n').every((line) => line.length <= 76));
  const [plain, html] = parts.map((part) => Buffer.from(part[2]!, 'base64').toString());
  assert.equal(plain, body.replaceAll('\n', '\r\n'));
  assert.equal(html, '<div style="white-space: pre-wrap">  DRAFTBODYMARK &lt;b title=&quot;x&quot;&gt; &amp; &#39;quoted&#39; &gt; café\r\n\r\n\tsecond line\r\n</div>');
});

test('reply reads its parent, uses its Message-ID, References and Subject, and reports the thread Gmail answers', async () => {
  const { account, box } = await mailbox();
  const parent = { id: 'original-message', thread: 'original-thread', at: Date.now(), words: { sender: 'parent@example.test', subject: 'Porch steps', body: 'Original mail' }, headers: [
    { name: 'message-id', value: '<parent@example.test>' },
    { name: 'References', value: '<first@example.test>\r\n <second@example.test>' },
  ] };
  box.add(parent);
  const reply = { ...input, account, kind: 'reply_all', thread: parent.thread, message: parent.id };
  const from = it.gmail.calls.length;
  const saved = await it.run(you, 'draft_save', reply);
  assert.equal(saved.result, 'saved');
  assert.equal(saved.joined, true);
  assert.equal(saved.thread, parent.thread);
  assert.deepEqual(calls(from), [['GET', `messages/${parent.id}`, 'metadata'], ['POST', 'drafts', null]]);
  assert.deepEqual(new URL(it.gmail.calls[from]!.url).searchParams.getAll('metadataHeaders'), ['Message-ID', 'References', 'Subject']);
  const mime = Buffer.from(box.drafts.get(String(saved.draft))!.raw, 'base64url').toString().replace(/\r\n[ \t]+/g, ' ');
  assert.match(mime, /^In-Reply-To: <parent@example\.test>$/m);
  assert.match(mime, /^References: <first@example\.test> <second@example\.test> <parent@example\.test>$/m);
  assert.match(mime, /^Subject: Re: Porch steps$/m);
  assert.match(mime, /^To: draft-to@draft-address-mark\.example$/m);
  assert.doesNotMatch(mime, /^To: .*parent@example\.test/m);
  assert.equal((await it.run(you, 'draft_save', { ...reply, thread: 'other-thread' })).result, 'invalid_input');
  assert.equal((await it.run(you, 'draft_save', { ...reply, message: 'missing-parent' })).result, 'gone');
  box.add({ ...parent, id: 'bad-parent', headers: [{ name: 'Message-ID', value: '<parent@example.test>\r\nBcc: hidden@example.test' }] });
  assert.equal((await it.run(you, 'draft_save', { ...reply, message: 'bad-parent' })).result, 'refused');
  assert.equal(box.drafts.size, 1);
  it.gmailBehaves((one) => one.method === 'POST' ? { status: 200, body: { id: 'r-moved', message: { id: 'new-version', threadId: 'other-thread' } } } : 'answer');
  try {
    const answer = await it.run(you, 'draft_save', { ...reply, kind: 'reply' });
    assert.equal(answer.result, 'saved');
    assert.equal(answer.joined, false);
    assert.equal(answer.thread, 'other-thread');
  } finally { it.gmailBehaves(() => 'answer'); }
  const forwarded = await it.run(you, 'draft_save', { ...input, account, kind: 'forward', subject: 'Porch steps' });
  assert.equal(forwarded.result, 'saved');
  assert.equal(forwarded.joined, false);
  assert.match(Buffer.from(box.drafts.get(String(forwarded.draft))!.raw, 'base64url').toString(), /^Subject: Fwd: Porch steps$/m);
});

test('address, header, input pairs, Bcc and size refusals ask Google nothing', async () => {
  const { account, box } = await mailbox();
  const from = it.sent();
  const recipients = Array.from({ length: 100 }, (_, index) => `r${index}@example.test`).join(', ');
  for (const [fields, field, result] of [
    [{ to: 'first@domain, valid@example.test' }, 'to', 'invalid_input'],
    [{ to: 'ø@example.test' }, 'to', 'invalid_input'],
    [{ to: 'one@@example.test' }, 'to', 'invalid_input'],
    [{ to: 'Name <one@example.test>' }, 'to', 'invalid_input'],
    [{ to: 'one@example.test\r\nCc: injected@example.test' }, 'to', 'invalid_input'],
    [{ cc: 'one@example..test' }, 'cc', 'invalid_input'],
    [{ bcc: 'one@example.test' }, 'bcc', 'invalid_input'],
    [{ draft: 'r-1' }, 'version', 'invalid_input'],
    [{ kind: 'reply', message: 'm1' }, 'thread', 'invalid_input'],
    [{ subject: 'SUBJECTVALUE\r\nBcc: injected@example.test' }, 'subject', 'invalid_input'],
    [{ subject: 'SUBJECTVALUE\u2028Bcc: injected@example.test' }, 'subject', 'invalid_input'],
    [{ text: 'é'.repeat(20_001) }, '', 'too_long'],
    [{ to: recipients }, '', 'too_long'],
  ] as const) {
    const refused = await it.run(you, 'draft_save', { ...input, account, ...fields });
    assert.equal(refused.result, result, field);
    if (field !== '') assert.ok(refused.description.includes(`\`${field}\``));
    assert.doesNotMatch(refused.description, /injected@example|SUBJECTVALUE|one@example/);
  }
  assert.equal(it.sent(), from);
  const exact = await it.run(you, 'draft_save', { ...input, account, to: recipients, cc: '', text: 'é'.repeat(20_000) });
  assert.equal(exact.result, 'saved');
  const empty = await it.run(you, 'draft_save', { account, kind: 'new', to: '', subject: '', text: '' });
  assert.equal(empty.result, 'saved');
  assert.equal(box.drafts.get(String(empty.draft))?.payload.parts.length, 2);
  assert.equal((await it.run(you, 'draft_get', { account, draft: empty.draft })).text, '');
});

test('draft changes are refused to an agent, and neither a read-only mailbox nor an unsigned caller reaches Google for drafts', async () => {
  const { account } = await mailbox(`openid email ${GMAIL_READ}`);
  const from = it.sent();
  for (const [operation, fields] of [['draft_save', input], ['draft_get', { draft: 'r-9' }], ['draft_discard', { draft: 'r-9' }]] as const) {
    assert.equal((await it.run(sorter, operation, { account, ...fields })).result, operation === 'draft_get' ? 'needs_wider_permission' : 'not_allowed');
    assert.equal((await it.run(nobody, operation, { account, ...fields })).result, 'not_signed_in');
    assert.equal((await it.run(you, operation, { account, ...fields })).result, 'needs_wider_permission');
  }
  assert.equal((await it.run(you, 'settings_set', { handover_level: 'reference' })).result, 'changed');
  assert.equal((await it.run(sorter, 'draft_get', { account, draft: 'r-9' })).result, 'reference_level');
  assert.equal((await it.run(you, 'draft_get', { account, draft: 'r-9' })).result, 'needs_wider_permission');
  assert.equal((await it.run(you, 'settings_set', { handover_level: 'full' })).result, 'changed');
  assert.equal(it.sent(), from);
});

test('discard targets one draft ID, can be repeated safely and never reaches sent or received mail', async () => {
  const { account, box } = await mailbox();
  const saved = await it.run(you, 'draft_save', { ...input, account });
  const draft = String(saved.draft);
  box.add({ id: draft, at: Date.now(), labels: ['SENT'] });
  box.add({ id: 'received-message', at: Date.now(), labels: ['INBOX'] });
  const from = it.gmail.calls.length;
  const request = { account, draft, request_id: 'draft-discard-repeat-01' };
  const discarded = await it.run(you, 'draft_discard', request);
  assert.equal(discarded.result, 'discarded');
  assert.deepEqual(await it.run(you, 'draft_discard', request), discarded);
  assert.equal((await it.run(you, 'draft_discard', { account, draft })).result, 'gone');
  assert.equal((await it.run(you, 'draft_discard', { account, draft: 'received-message' })).result, 'gone');
  assert.deepEqual(calls(from), [['DELETE', `drafts/${draft}`, null], ['DELETE', `drafts/${draft}`, null], ['DELETE', 'drafts/received-message', null]]);
  assert.ok(box.messages.some((message) => message.id === draft && !message.deleted && message.labels.includes('SENT')));
  assert.ok(box.messages.some((message) => message.id === 'received-message' && !message.deleted));
  assert.equal((await it.run(you, 'draft_get', { account, draft })).result, 'gone');
});

test('a disconnect during the draft version read prevents the replacement', async () => {
  const { account, box } = await mailbox();
  const saved = await it.run(you, 'draft_save', { ...input, account });
  assert.equal(saved.result, 'saved');
  const from = it.gmail.calls.length;
  it.gmailBehaves(async (request) => {
    if (request.method === 'GET') assert.equal((await it.run(you, 'account_disconnect', { account })).result, 'disconnected');
    return 'answer' as const;
  });
  try {
    const refused = await it.run(you, 'draft_save', { ...input, account, draft: saved.draft, version: saved.version });
    assert.equal(refused.result, 'not_reachable');
    assert.deepEqual(calls(from), [['GET', `drafts/${String(saved.draft)}`, 'full']]);
    assert.equal(box.drafts.get(String(saved.draft))?.message.id, saved.version);
  } finally { it.gmailBehaves(() => 'answer'); }
});

test('Gmail failures are bounded and named without putting draft words in errors, activity or any row', async () => {
  const { account } = await mailbox();
  const saved = await it.run(you, 'draft_save', { ...input, account });
  assert.equal(saved.result, 'saved');
  assert.equal((await it.run(you, 'draft_get', { account, draft: saved.draft })).text, body);
  const mark = 'DRAFTPROVIDERERRORMARK';
  const cases = [
    [{ status: 400, body: { error: { message: mark } } }, 'refused'],
    [{ status: 302, headers: { Location: 'https://redirect.example/draft' }, body: { message: mark } }, 'refused_address'],
    [{ status: 503, body: { error: { message: mark } } }, 'not_reachable'],
    ['no_answer', 'not_reachable'],
    [{ status: 200, body: { message: mark.repeat(5_000) } }, 'not_reachable'],
  ] as const;
  try {
    for (const [behaviour, result] of cases) {
      it.gmailBehaves(() => behaviour);
      const from = it.gmail.calls.length;
      const failure = await it.run(you, 'draft_save', { ...input, account });
      assert.equal(failure.result, result);
      assert.doesNotMatch(JSON.stringify(failure), /DRAFT.*MARK|draft-address-mark/);
      assert.deepEqual(calls(from), [['POST', 'drafts', null]]);
    }
    it.gmailBehaves(() => ({ status: 200, body: { message: mark.repeat(80_000) } }));
    assert.equal((await it.run(you, 'draft_get', { account, draft: saved.draft })).result, 'too_long');
  } finally { it.gmailBehaves(() => 'answer'); }
  assert.doesNotMatch(await wholeDatabase(it.database), /DRAFT.*?MARK|draft-address-mark/);
  const ledger = await it.store.rows<{ answer: string }>('SELECT answer FROM operations_requests');
  assert.ok(ledger.some(({ answer }) => JSON.parse(answer).draft === saved.draft));
  assert.ok(ledger.every(({ answer }) => JSON.parse(answer).result !== 'draft'));
});

test('the Google client refuses an oversized or malformed raw draft before sending', async () => {
  let sent = 0;
  const client = googleSignIn(async () => {
    sent += 1;
    return new Response('{}', { status: 200 });
  });
  for (const raw of ['A'.repeat(DRAFT_RAW_LIMIT + 2), 'YW=Jj', 'YW/Jj', 'A']) {
    assert.deepEqual(await client.mail('unused', { call: 'draft_create', thread: null, raw }), { kind: 'refused_address' });
  }
  assert.equal(sent, 0);
});

test('the Google client bounds the wait for an unanswered draft call', async () => {
  const client = googleSignIn(async () => new Promise<Response>(() => {}), 30);
  const request = client.mail('unused', { call: 'draft_get', id: 'r-1', format: 'full' });
  let timer: NodeJS.Timeout | undefined;
  try {
    const deadline = new Promise((resolve) => { timer = setTimeout(() => resolve('still waiting'), 400); });
    assert.deepEqual(await Promise.race([request, deadline]), { kind: 'not_reachable' });
  } finally { clearTimeout(timer); }
});

test('a discard succeeds only on an empty success response', async () => {
  const request = { call: 'draft_delete', id: 'r-1' } as const;
  for (const [response, result] of [
    [new Response('{}'), 'draft_deleted'],
    [new Response(null, { status: 204 }), 'draft_deleted'],
    [new Response('{"message":"PROVIDERERRORMARK"}'), 'not_reachable'],
  ] as const) {
    const client = googleSignIn(async () => response);
    assert.deepEqual(await client.mail('unused', request), { kind: result });
  }
});

test('40,000 bytes in a reply replacement fit the outgoing and database budgets', async (t) => {
  const { account, box } = await mailbox();
  const parent = { id: 'budget-parent', thread: 'budget-thread', at: Date.now(), headers: [{ name: 'Message-ID', value: '<budget@example.test>' }] };
  box.add(parent);
  const first = await it.run(you, 'draft_save', { ...input, account });
  const counted = await it.counted('draft_save', { ...input, account, kind: 'reply', message: parent.id, thread: parent.thread, draft: first.draft, version: first.version, text: '&'.repeat(40_000) });
  assert.equal(counted.answer.result, 'saved');
  assert.equal(counted.requests, 4);
  assert.ok(counted.queries < 50);
  t.diagnostic(`${counted.requests} Google requests, ${counted.queries} D1 queries for one full-size reply replacement`);
});
