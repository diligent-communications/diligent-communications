// Diligent can only delete one unsent draft by its draft ID. Gmail's pages say
// each call that permanently deletes sent or received mail
// (`threads.delete`, `messages.delete`, `messages.batchDelete`)
// requires the permission `https://mail.google.com/`, and that
// `gmail.modify` "does not allow immediate, permanent deletion of threads and
// messages". No request goes to one of those calls and no bundle can delete.
//
// Both sends are rooted in an existing Gmail draft. The owner may consume it;
// the authorized agent submits its exact MIME copy. Neither uses an upload
// endpoint or a mail transport.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { GMAIL_MODIFY, GMAIL_READ, SCOPES } from '../src/connections.ts';
import { operationList } from '../../operations/src/list.ts';
import { BATCH_ADDRESS, bodyOf, gmailAddress, methodOf } from '../src/google.ts';
import type { DraftCall, MailCall } from '../src/google.ts';
import { pretendGmail } from './helpers/pretend-gmail.ts';

const ANYTHING = 'https://mail.google.com/';

// One draft request of each kind there is, typed so that a kind added later
// is tested here too.
const DRAFT_KINDS: { [K in DraftCall['call']]: Extract<DraftCall, { call: K }> } = {
  drafts: { call: 'drafts' },
  draft_create: { call: 'draft_create', raw: 'YWJj', thread: null },
  draft_update: { call: 'draft_update', id: 'r-1', raw: 'YWJj', thread: null },
  draft_get: { call: 'draft_get', id: 'r-1', format: 'full' },
  reply_parent: { call: 'reply_parent', id: 'm-1' },
  draft_delete: { call: 'draft_delete', id: 'r-1' },
  draft_send: { call: 'draft_send', id: 'r-1' },
  message_send: { call: 'message_send', raw: 'YWJj', thread: 't-1' },
  sent_header: { call: 'sent_header', id: 'm-1', expected: '<CA+pretend_1=@mail.gmail.com>' },
  sent_find: { call: 'sent_find', message_id: '<0f8fad5b-d9cb-469f-a165-70867728950e@diligent.invalid>' },
};

// One request of each kind there is. The record's type makes leaving a kind
// out an error, so a kind added later is tested here.
const EVERY_KIND: { [K in MailCall['call']]: Extract<MailCall, { call: K }> } = {
  profile: { call: 'profile' },
  list: { call: 'list', after: 1, before: 2, page: null, size: 10 },
  history: { call: 'history', start: '100', page: null, size: 10 },
  notice: { call: 'notice', id: 'a1' },
  message: { call: 'message', id: 'a1' },
  full: { call: 'full', id: 'a1' },
  headers: { call: 'headers', id: 'a1' },
  threads: { call: 'threads', labels: ['INBOX'], q: null, spam_trash: false, page: null, size: 10 },
  estimate: { call: 'estimate', labels: ['INBOX'], q: null },
  thread: { call: 'thread', id: 't1' },
  body: { call: 'body', id: 'a1' },
  labels: { call: 'labels' },
  label: { call: 'label', id: 'Label_1' },
  changes: { call: 'changes', start: '100', page: null },
  modify: { call: 'modify', id: 't1', add: ['STARRED'], remove: ['INBOX'] },
  trash: { call: 'trash', id: 't1' },
  untrash: { call: 'untrash', id: 't1' },
};

test('the permission that can delete mail for good is never asked for; the one asked for cannot', () => {
  assert.deepEqual([...SCOPES], ['openid', 'email', GMAIL_MODIFY]);
  assert.equal((SCOPES as readonly string[]).some((scope) => scope.startsWith(ANYTHING)), false);
  assert.equal(GMAIL_MODIFY, 'https://www.googleapis.com/auth/gmail.modify');
  assert.equal(GMAIL_READ, 'https://www.googleapis.com/auth/gmail.readonly');
});

test('mail reads and organising use GET or POST; only a draft ID can be the target of DELETE', () => {
  for (const [kind, request] of Object.entries(EVERY_KIND) as [string, MailCall][]) {
    const method = methodOf(request);
    assert.ok(method === 'GET' || method === 'POST', kind);
    const address = gmailAddress(request);
    assert.ok(address !== null, kind);
    assert.equal(/\/delete$|batchDelete/i.test(address.pathname), false, `${kind}: ${address.pathname}`);
    // A GET carries no body; a POST is one of the three changes, and only modify carries labels.
    assert.equal(bodyOf(request) !== null, kind === 'modify', kind);
    assert.equal(method === 'POST', kind === 'modify' || kind === 'trash' || kind === 'untrash', kind);
  }
  // Bundles are a POST to Gmail's bundle address, which carries the parts above.
  assert.equal(new URL(BATCH_ADDRESS).pathname, '/batch');
  const draftCalls = DRAFT_KINDS;
  for (const request of Object.values(draftCalls)) {
    assert.equal(methodOf(request) === 'DELETE', request.call === 'draft_delete');
  }
  assert.equal(gmailAddress(draftCalls.draft_delete)?.href, 'https://gmail.googleapis.com/gmail/v1/users/me/drafts/r-1');
  assert.equal(bodyOf(draftCalls.draft_delete), null);
  for (const id of ['', '.', '../messages/m-1', 'r-1?other', '/threads/t1']) {
    assert.equal(gmailAddress({ call: 'draft_delete', id }), null, id);
  }
});

// The app's own code, with its comments taken out, as a running install has it.
function sourceFiles(folder: string): string[] {
  return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const path = join(folder, entry.name);
    return entry.isDirectory() ? sourceFiles(path) : /\.(ts|js)$/.test(entry.name) ? [path] : [];
  });
}

test('no code deletes sent or received mail or adds a second DELETE method', () => {
  const modules = join(import.meta.dirname, '..', '..');
  const files = readdirSync(modules, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .flatMap((entry) => {
      const src = join(modules, entry.name, 'src');
      try {
        return sourceFiles(src);
      } catch {
        return [];
      }
    });
  const app = join(modules, 'app', 'public');
  files.push(...sourceFiles(app));
  assert.ok(files.length > 20, `${files.length} files`);
  for (const file of files) {
    const code = readFileSync(file, 'utf8')
      .split(/\r?\n/)
      .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
      .join('\n');
    // The client's one literal is tied to the typed draft-delete call. Every
    // other literal, including on a message or thread route, is refused.
    const deleteMethods = code.match(/['"`]DELETE['"`]/g) ?? [];
    assert.equal(deleteMethods.length, file === join(modules, 'connections', 'src', 'google.ts') ? 1 : 0, `${file} holds a DELETE method`);
    assert.equal(/batchDelete|\b(?:threads|messages)\.delete\b|\/(threads|messages)\/[^'"`\s]*\/delete\b/.test(code), false, `${file} holds a call that deletes`);
    assert.equal(/['"`]https:\/\/mail\.google\.com\/['"`]/.test(code), false, `${file} holds the permission that can delete`);
  }
});

test('the send addresses accept the draft ID or the exact copy separately', () => {
  const send = DRAFT_KINDS.draft_send;
  assert.equal(methodOf(send), 'POST');
  const address = gmailAddress(send)!;
  // Gmail's metadata address for the call, never its upload address.
  assert.equal(`${address.origin}${address.pathname}`, 'https://gmail.googleapis.com/gmail/v1/users/me/drafts/send');
  assert.deepEqual([...address.searchParams.keys()], ['fields']);
  // The body is the draft's ID and nothing else: no `message`, no `raw`.
  assert.equal(bodyOf(send), '{"id":"r-1"}');
  for (const id of ['', '.', '../messages/m-1', 'r-1?other', '/threads/t1', 'r 1']) {
    assert.equal(gmailAddress({ call: 'draft_send', id }), null, id);
  }
  const copy = DRAFT_KINDS.message_send;
  assert.equal(methodOf(copy), 'POST');
  assert.equal(gmailAddress(copy)?.href, 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send?fields=id%2CthreadId');
  assert.deepEqual(JSON.parse(bodyOf(copy)!), { raw: 'YWJj', threadId: 't-1' });
  assert.equal(gmailAddress({ ...copy, thread: '../t-1' }), null);
  assert.equal(gmailAddress({ ...copy, raw: 'not base64' }), null);
  const readCopy = gmailAddress({ call: 'draft_get', id: 'r-1', format: 'raw' });
  assert.equal(readCopy?.searchParams.get('format'), 'raw');
  assert.equal(readCopy?.searchParams.get('fields'), 'id,message(id,threadId,raw)');
  // The two sends use fixed addresses. Only saves and the copy carry message bytes.
  for (const [kind, request] of [...Object.entries(EVERY_KIND), ...Object.entries(DRAFT_KINDS)] as [string, MailCall | DraftCall][]) {
    const body = bodyOf(request);
    if (kind !== 'draft_send' && kind !== 'message_send') {
      assert.equal(/send|upload|import|insert/i.test(gmailAddress(request)!.pathname), false, kind);
    }
    assert.equal(body !== null && /"(?:message|raw)"/.test(body), kind === 'draft_create' || kind === 'draft_update' || kind === 'message_send', kind);
  }
  // The Sent search reads: a GET for a claim's Message-ID, in Sent only.
  const find = gmailAddress(DRAFT_KINDS.sent_find)!;
  assert.equal(methodOf(DRAFT_KINDS.sent_find), 'GET');
  assert.equal(find.pathname, '/gmail/v1/users/me/messages');
  assert.equal(find.searchParams.get('q'), 'rfc822msgid:<0f8fad5b-d9cb-469f-a165-70867728950e@diligent.invalid>');
  const gmailId = '<CA+pretend_1=@mail.gmail.com>';
  const gmailFind = gmailAddress({ call: 'sent_find', message_id: gmailId })!;
  assert.equal(gmailFind.searchParams.get('q'), `rfc822msgid:${gmailId}`);
  assert.match(gmailFind.search, /CA%2Bpretend_1%3D%40mail\.gmail\.com/);
  const header = gmailAddress(DRAFT_KINDS.sent_header)!;
  assert.equal(methodOf(DRAFT_KINDS.sent_header), 'GET');
  assert.equal(header.searchParams.get('format'), 'metadata');
  assert.deepEqual(header.searchParams.getAll('metadataHeaders'), ['Message-ID']);
  assert.deepEqual(find.searchParams.getAll('labelIds'), ['SENT']);
  assert.equal(find.searchParams.get('includeSpamTrash'), 'true');
  // Two are asked for, so more than one match is told from exactly one.
  assert.equal(find.searchParams.get('maxResults'), '2');
  // Two is a most, so the token for a next page is asked for too: a page that
  // carries one is not the whole search.
  assert.equal(find.searchParams.get('fields'), 'messages(id,threadId),nextPageToken,resultSizeEstimate');
  for (const id of ['<someone@example.test>', '0f8fad5b-d9cb-469f-a165-70867728950e@diligent.invalid', '<0f8fad5b-d9cb-469f-a165-70867728950e@diligent.invalid> is:unread', '<x@diligent.invalid>']) {
    assert.equal(gmailAddress({ call: 'sent_find', message_id: id }), null, id);
  }
});

test('only Effects invokes the two Gmail send calls, and send operations keep their access levels', () => {
  const modules = join(import.meta.dirname, '..', '..');
  const client = join(modules, 'connections', 'src', 'google.ts');
  const sender = join(modules, 'effects', 'src', 'send.ts');
  let files = 0;
  let asked = 0;
  for (const entry of readdirSync(modules, { withFileTypes: true }).filter((entry) => entry.isDirectory())) {
    const root = join(modules, entry.name, entry.name === 'app' ? 'public' : 'src');
    let found: string[];
    try { found = sourceFiles(root); } catch { continue; }
    for (const file of found) {
      files += 1;
      const code = readFileSync(file, 'utf8').split(/\r?\n/).filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line)).join('\n');
      // Each address that sends is written once, in the client.
      assert.equal(code.split('drafts/send').length - 1, file === client ? 1 : 0, `${file}: the address that sends a draft`);
      assert.equal(code.split('messages/send').length - 1, file === client ? 1 : 0, `${file}: the address that sends a copy`);
      // The request that sends is asked for in one place, in effects. The
      // client names it besides: once as its type, and where it reads it.
      const asks = [...code.matchAll(/\.ask\(\{ call: '(?:draft_send|message_send)'/g)].length;
      asked += asks;
      assert.equal(asks, file === sender ? 2 : 0, `${file}: asks Gmail to send`);
      for (const name of ['draft_send', 'message_send']) {
        assert.equal([...code.matchAll(new RegExp(`\\{ call: '${name}',`, 'g'))].length, file === sender ? 1 : 0, `${file}: makes a ${name} request`);
        assert.equal(new RegExp(`\\b${name}\\b`).test(code), file === client || file === sender, `${file}: names ${name}`);
      }
      assert.doesNotMatch(code, /\/upload\/|messages\s*[./]\s*(?:import|insert)\b|uploadType/, file);
      // No mail transport: the one mail package is used for its composer alone.
      for (const [, from, dynamic] of code.matchAll(/from\s+['"]([^'"]*nodemailer[^'"]*)['"]|import\(\s*['"]([^'"]*nodemailer[^'"]*)['"]/g)) {
        assert.equal(from ?? dynamic, 'nodemailer/lib/mail-composer', `${file}: imports ${from ?? dynamic}`);
      }
      assert.doesNotMatch(code, /createTransport|sendMail\b|\bsmtps?\b|node:net|node:tls|cloudflare:sockets/i, file);
    }
  }
  assert.ok(files > 20, `${files} files`);
  assert.equal(asked, 2);
  // The body of the one send is built in one place, from the draft's ID alone.
  const built = readFileSync(client, 'utf8');
  assert.equal(built.split("if (request.call === 'draft_send') return JSON.stringify({ id: request.id });").length - 1, 1);
  // Gmail status is at Read and send at Act. Gmail withdrawal and
  // cancellation and the simulated text operations require You.
  const sending = operationList.filter((operation) => /send/.test(operation.name)).map((operation) => [operation.name, operation.part, operation.level, operation.changes]);
  assert.deepEqual(sending, [
    ['mail_send', 'effects', 'act', true],
    ['send_status', 'effects', 'read', false],
    ['send_withdraw', 'effects', 'you', true],
    ['send_cancel', 'effects', 'you', true],
    ['text_send', 'effects', 'you', true],
    ['text_send_status', 'effects', 'you', false],
    ['text_send_origin', 'effects', 'you', false],
    ['text_send_attempt_status', 'effects', 'you', false],
    ['text_send_cancel', 'effects', 'you', true],
    ['text_send_preview', 'effects', 'you', false],
    ['text_send_pending', 'effects', 'you', false],
    ['text_send_reserve', 'effects', 'you', true],
    ['text_send_read', 'effects', 'you', false],
    ['text_send_ack', 'effects', 'you', true],
    ['text_send_claim', 'effects', 'you', true],
    ['text_send_handoff', 'effects', 'you', true],
    ['text_send_settle', 'effects', 'you', true],
    ['text_send_disposition', 'effects', 'you', false],
  ]);
});

test('the pretend Gmail rejects a mixed send body, imports and uploads', async () => {
  const gmail = pretendGmail();
  const headers = { authorization: 'Bearer pretend-short.1.x.y', 'content-type': 'application/json' };
  const at = (path: string) => `https://gmail.googleapis.com/gmail/v1/users/me/${path}`;
  for (const body of ['{"id":"r-1","message":{"raw":"YWJj"}}', '{"message":{"raw":"YWJj"}}', '{}', 'not json']) {
    await assert.rejects(gmail.send(new Request(at('drafts/send'), { method: 'POST', headers, body })), /more than a draft ID in the body/);
  }
  const copyWithDraftId = await gmail.send(new Request(at('messages/send'), {
    method: 'POST', headers, body: '{"id":"r-1","raw":"YWJj"}',
  }));
  assert.equal(copyWithDraftId.status, 400);
  for (const path of ['messages/import', 'messages']) {
    await assert.rejects(gmail.send(new Request(at(path), { method: 'POST', headers, body: '{"raw":"YWJj"}' })), /sends only through the mailbox API/);
  }
  await assert.rejects(gmail.send(new Request('https://gmail.googleapis.com/upload/gmail/v1/users/me/drafts/send', { method: 'POST', headers, body: '{"id":"r-1"}' })), /sends only through the mailbox API/);
  // A draft it does not have is answered 404, and nothing is sent.
  const missing = await gmail.send(new Request(at('drafts/send'), { method: 'POST', headers, body: '{"id":"r-1"}' }));
  assert.equal(missing.status, 404);
  assert.deepEqual(gmail.mailbox('1').sent, []);
});

test('the pretend Gmail refuses permanent deletion of messages or threads and deletion in any bundle', async () => {
  const gmail = pretendGmail();
  for (const path of ['threads/t1', 'messages/m1', 'drafts', 'drafts/bad/next']) {
    await assert.rejects(
      gmail.send(new Request(`https://gmail.googleapis.com/gmail/v1/users/me/${path}`, { method: 'DELETE', headers: { authorization: 'Bearer pretend-short.1.x.y' } })),
      /only discards individual unsent drafts/,
    );
  }
  const boundary = 'b1';
  const body = `--${boundary}\r\nContent-Type: application/http\r\nContent-ID: <p0>\r\n\r\nDELETE /gmail/v1/users/me/drafts/r-1 HTTP/1.1\r\n\r\n--${boundary}--\r\n`;
  await assert.rejects(
    gmail.send(new Request('https://gmail.googleapis.com/batch', { method: 'POST', body, headers: { authorization: 'Bearer pretend-short.1.x.y', 'content-type': `multipart/mixed; boundary=${boundary}` } })),
    /no bundle can delete/,
  );
});
