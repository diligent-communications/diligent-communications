// Nothing Diligent can do deletes mail for good. Gmail's pages say each call
// that does (`threads.delete`, `messages.delete`, `messages.batchDelete`)
// requires the permission `https://mail.google.com/`, and that
// `gmail.modify` "does not allow immediate, permanent deletion of threads and
// messages". So: the permission is never asked for; no request Diligent makes
// of Gmail is a DELETE, or goes to an address of those calls; no code of the
// app holds one; and the pretend Gmail stops any test that sends one.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { GMAIL_MODIFY, GMAIL_READ, SCOPES } from '../src/connections.ts';
import { BATCH_ADDRESS, bodyOf, gmailAddress, methodOf } from '../src/google.ts';
import type { MailCall } from '../src/google.ts';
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

test('every request Diligent can make of Gmail is a GET or a POST, and none goes to a call that deletes', () => {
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
});

// The app's own code, with its comments taken out, as a running install has it.
function sourceFiles(folder: string): string[] {
  return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const path = join(folder, entry.name);
    return entry.isDirectory() ? sourceFiles(path) : /\.(ts|js)$/.test(entry.name) ? [path] : [];
  });
}

test("no code of the app holds a DELETE request, a call that deletes, or the permission that can", () => {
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
    assert.equal(/['"`]DELETE['"`]/.test(code), false, `${file} holds a DELETE method`);
    assert.equal(/batchDelete|\/(threads|messages)\/[^'"`\s]*\/delete\b/.test(code), false, `${file} holds a call that deletes`);
    assert.equal(/['"`]https:\/\/mail\.google\.com\/['"`]/.test(code), false, `${file} holds the permission that can delete`);
  }
});

test('the pretend Gmail stops a test that sends it a DELETE, alone or in a bundle', async () => {
  const gmail = pretendGmail();
  await assert.rejects(
    gmail.send(new Request('https://gmail.googleapis.com/gmail/v1/users/me/threads/t1', { method: 'DELETE', headers: { authorization: 'Bearer pretend-short.1.x.y' } })),
    /never deletes/,
  );
  const boundary = 'b1';
  const body = `--${boundary}\r\nContent-Type: application/http\r\nContent-ID: <p0>\r\n\r\nDELETE /gmail/v1/users/me/threads/t1 HTTP/1.1\r\n\r\n--${boundary}--\r\n`;
  await assert.rejects(
    gmail.send(new Request('https://gmail.googleapis.com/batch', { method: 'POST', body, headers: { authorization: 'Bearer pretend-short.1.x.y', 'content-type': `multipart/mixed; boundary=${boundary}` } })),
    /never deletes/,
  );
});
