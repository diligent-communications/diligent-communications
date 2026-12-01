// Diligent can only delete one unsent draft by its draft ID. Gmail's pages say
// each call that permanently deletes sent or received mail
// (`threads.delete`, `messages.delete`, `messages.batchDelete`)
// requires the permission `https://mail.google.com/`, and that
// `gmail.modify` "does not allow immediate, permanent deletion of threads and
// messages". No request goes to one of those calls and no bundle can delete.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { GMAIL_MODIFY, GMAIL_READ, SCOPES } from '../src/connections.ts';
import { BATCH_ADDRESS, bodyOf, gmailAddress, methodOf } from '../src/google.ts';
import type { DraftCall, MailCall } from '../src/google.ts';
import { pretendGmail } from './helpers/pretend-gmail.ts';

const ANYTHING = 'https://mail.google.com/';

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
  const draftCalls: { [K in DraftCall['call']]: Extract<DraftCall, { call: K }> } = {
    draft_create: { call: 'draft_create', raw: 'YWJj', thread: null },
    draft_update: { call: 'draft_update', id: 'r-1', raw: 'YWJj', thread: null },
    draft_get: { call: 'draft_get', id: 'r-1', format: 'full' },
    reply_parent: { call: 'reply_parent', id: 'm-1' },
    draft_delete: { call: 'draft_delete', id: 'r-1' },
  };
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

test('no Gmail send call or send operation exists in app code', () => {
  const modules = join(import.meta.dirname, '..', '..');
  for (const entry of readdirSync(modules, { withFileTypes: true }).filter((entry) => entry.isDirectory())) {
    const root = join(modules, entry.name, entry.name === 'app' ? 'public' : 'src');
    let files: string[];
    try { files = sourceFiles(root); } catch { continue; }
    for (const file of files) {
      const code = readFileSync(file, 'utf8').split(/\r?\n/).filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line)).join('\n');
      assert.doesNotMatch(code, /\b(?:drafts|messages)(?:\.send\b|\/send\b)|\b(?:draft_send|mail_send|send_status)\b/, file);
    }
  }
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
