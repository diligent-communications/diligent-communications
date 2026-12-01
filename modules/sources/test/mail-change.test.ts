// Organising mail against a pretend Gmail: each change and the labels it
// moves on every message of a conversation, one conversation alone and many in
// one bundle, what came of each, a whole change that failed, a change never
// made twice, a mailbox signed in only to read, and what is refused before
// Gmail is asked. The parts run in this process over a test install's
// database; the pretend Google and Gmail are functions, and nothing is sent
// anywhere.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { GMAIL_READ } from '../../connections/src/connections.ts';
import { WORDS } from '../../connections/test/helpers/pretend-gmail.ts';
import type { PretendMailbox } from '../../connections/test/helpers/pretend-gmail.ts';
import { hoursAgo, mailSetUp, newSub, nobody, reader, sorter, you } from './helpers/mail-install.ts';
import type { MailSetup } from './helpers/mail-install.ts';
import { wholeDatabase } from './helpers/pretend-mailbox.ts';

let it: MailSetup;

before(async () => {
  it = await mailSetUp();
});

after(async () => {
  await it?.close();
});

type Each = { thread: string; outcome: string; reason?: string };

// A mailbox of `count` conversations of two messages each, `c0001` on, in the
// Inbox and unread, with one label of the person's own.
async function mailbox(count = 3): Promise<{ account: string; box: PretendMailbox; threads: string[]; label: string }> {
  const sub = newSub();
  const box = it.gmail.mailbox(sub);
  const label = box.addLabel('Porch job');
  const threads: string[] = [];
  for (let index = 1; index <= count; index += 1) {
    const thread = `c${String(index).padStart(4, '0')}`;
    threads.push(thread);
    box.add({ id: `${thread}a`, thread, at: hoursAgo(index + 1) });
    box.add({ id: `${thread}b`, thread, at: hoursAgo(index), labels: ['INBOX', 'UNREAD', 'IMPORTANT'] });
  }
  return { account: await it.connect(sub), box, threads, label };
}

function labelsOf(box: PretendMailbox, thread: string): string[][] {
  return box.messages.filter((message) => message.thread === thread).map((message) => [...message.labels].sort());
}

test('each change moves its labels on every message of each conversation, and asks Gmail exactly this', async () => {
  const { account, box, label } = await mailbox(1);
  const cases: [string, Record<string, unknown>, (labels: string[]) => boolean][] = [
    ['archive', {}, (labels) => !labels.includes('INBOX') && labels.includes('UNREAD')],
    ['inbox', {}, (labels) => labels.includes('INBOX')],
    ['read', {}, (labels) => !labels.includes('UNREAD')],
    ['unread', {}, (labels) => labels.includes('UNREAD')],
    ['star', {}, (labels) => labels.includes('STARRED')],
    ['unstar', {}, (labels) => !labels.includes('STARRED')],
    ['label_add', { label }, (labels) => labels.includes(label)],
    ['label_remove', { label }, (labels) => !labels.includes(label)],
    ['spam', {}, (labels) => labels.includes('SPAM') && !labels.includes('INBOX')],
    ['not_spam', {}, (labels) => !labels.includes('SPAM') && labels.includes('INBOX')],
    ['trash', {}, (labels) => labels.includes('TRASH')],
    ['untrash', {}, (labels) => !labels.includes('TRASH')],
  ];
  for (const [change, more, holds] of cases) {
    const from = it.gmail.requests.length;
    const answer = await it.run(you, 'mail_change', { account, threads: 'c0001', change, ...more });
    assert.equal(answer.result, 'changed', `${change}: ${JSON.stringify(answer)}`);
    assert.equal(answer.change, change);
    assert.deepEqual(answer.threads, [{ thread: 'c0001', outcome: 'done' }], change);
    for (const labels of labelsOf(box, 'c0001')) {
      assert.ok(holds(labels), `${change}: ${labels.join(' ')}`);
    }
    // One conversation is one request of its own, a POST, never a bundle:
    // after the renewal of the sign-in, the change and nothing else.
    const sent = it.gmail.requests.slice(from);
    assert.equal(sent.length, 1, change);
    const address = new URL(sent[0]!.url);
    assert.equal(sent[0]!.method, 'POST');
    const call = change === 'trash' || change === 'untrash' ? change : 'modify';
    assert.equal(address.pathname, `/gmail/v1/users/me/threads/c0001/${call}`);
    assert.equal(address.searchParams.get('fields'), 'id,historyId');
  }
  // What each change asked of Gmail, in the order made: archive marks nothing read.
  assert.deepEqual(
    box.changed.map(({ how, add, remove }) => ({ how, add, remove })),
    [
      { how: 'modify', add: [], remove: ['INBOX'] },
      { how: 'modify', add: ['INBOX'], remove: [] },
      { how: 'modify', add: [], remove: ['UNREAD'] },
      { how: 'modify', add: ['UNREAD'], remove: [] },
      { how: 'modify', add: ['STARRED'], remove: [] },
      { how: 'modify', add: [], remove: ['STARRED'] },
      { how: 'modify', add: [label], remove: [] },
      { how: 'modify', add: [], remove: [label] },
      { how: 'modify', add: ['SPAM'], remove: ['INBOX'] },
      { how: 'modify', add: ['INBOX'], remove: ['SPAM'] },
      { how: 'trash', add: ['TRASH'], remove: [] },
      { how: 'untrash', add: [], remove: ['TRASH'] },
    ],
  );
});

test('a change is seen by the next mail check as label changes, and the mailbox keeps both messages', async () => {
  const { account, box } = await mailbox(1);
  const start = box.history;
  assert.equal((await it.run(you, 'mail_change', { account, threads: 'c0001', change: 'archive' })).result, 'changed');
  assert.ok(box.history > start);
  assert.deepEqual(
    box.changes.filter((change) => change.history > start).map((change) => [change.id, change.kind, change.labels.join(',')]),
    [
      ['c0001a', 'labelRemoved', 'INBOX'],
      ['c0001b', 'labelRemoved', 'INBOX'],
    ],
  );
  assert.equal(box.messages.filter((message) => message.thread === 'c0001' && !message.deleted).length, 2);
});

test('50 conversations are changed in one bundle of 50 requests; 51 are refused before Gmail is asked', async () => {
  const { account, box, threads } = await mailbox(50);
  const from = it.gmail.requests.length;
  const calls = it.gmail.calls.length;
  const answer = await it.run(you, 'mail_change', { account, threads: threads.join(','), change: 'read' });
  assert.equal(answer.result, 'changed');
  assert.equal((answer.threads as Each[]).length, 50);
  assert.ok((answer.threads as Each[]).every((each, index) => each.thread === threads[index] && each.outcome === 'done'));
  assert.deepEqual(
    it.gmail.requests.slice(from).map((request) => new URL(request.url).pathname),
    ['/batch'],
  );
  assert.equal(it.gmail.calls.length - calls, 50);
  assert.ok(it.gmail.calls.slice(calls).every((call) => call.method === 'POST'));
  assert.ok(threads.every((thread) => labelsOf(box, thread).every((labels) => !labels.includes('UNREAD'))));

  const before = it.sent();
  const over = await it.run(you, 'mail_change', { account, threads: [...threads, 'c0051'].join(','), change: 'read' });
  assert.equal(over.result, 'invalid_input');
  assert.equal(it.sent(), before);
});

test('each conversation says what came of it: done, gone from Gmail, or not done with the app\'s own reason', async () => {
  const { account, threads } = await mailbox(6);
  const missing = 'c9999';
  it.gmailBehaves((request, url) => {
    if (url.pathname.endsWith('/c0002/modify')) {
      return { status: 429, headers: { 'retry-after': '20' }, body: { error: { code: 429, message: 'Too many concurrent requests for user' } } };
    }
    if (url.pathname.endsWith('/c0003/modify')) {
      return { status: 500, body: { error: { code: 500, message: 'Backend Error' } } };
    }
    if (url.pathname.endsWith('/c0004/modify')) {
      return { status: 403, body: { error: { code: 403, errors: [{ reason: 'domainPolicy' }], message: 'Domain policy' } } };
    }
    // A good answer about another conversation is not taken as this one done.
    if (url.pathname.endsWith('/c0005/modify')) {
      return { status: 200, body: { id: 'c0001', historyId: '5000' } };
    }
    return 'answer';
  });
  try {
    const answer = await it.run(you, 'mail_change', { account, threads: [...threads, missing].join(','), change: 'star' });
    assert.equal(answer.result, 'changed', JSON.stringify(answer));
    assert.deepEqual(answer.threads, [
      { thread: 'c0001', outcome: 'done' },
      { thread: 'c0002', outcome: 'not_done', reason: 'rate_limited' },
      { thread: 'c0003', outcome: 'not_done', reason: 'not_reachable' },
      { thread: 'c0004', outcome: 'not_done', reason: 'domain_policy' },
      { thread: 'c0005', outcome: 'not_done', reason: 'not_reachable' },
      { thread: 'c0006', outcome: 'done' },
      { thread: missing, outcome: 'gone' },
    ]);
    assert.equal(answer.wait_seconds, 20);
    // Gmail's own words are never handed on.
    for (const words of ['Too many', 'Backend Error', 'Domain policy', 'not found']) {
      assert.equal(JSON.stringify(answer).includes(words), false, words);
    }
  } finally {
    it.gmailBehaves(() => 'answer');
  }
});

test('a label deleted in Gmail since it was listed is refused by Gmail, and that is said as refused', async () => {
  const { account, box, label } = await mailbox(2);
  box.labels.splice(box.labels.findIndex((one) => one.id === label), 1);
  const answer = await it.run(you, 'mail_change', { account, threads: 'c0001,c0002', change: 'label_add', label });
  assert.equal(answer.result, 'changed');
  assert.deepEqual(answer.threads, [
    { thread: 'c0001', outcome: 'not_done', reason: 'refused' },
    { thread: 'c0002', outcome: 'not_done', reason: 'refused' },
  ]);
  assert.equal(JSON.stringify(answer).includes('Invalid label'), false);
});

test('when every conversation failed for one reason, that is the answer, as for a read', async () => {
  const { account, threads } = await mailbox(3);
  for (const [behaviour, result, wait] of [
    [{ status: 429, headers: { 'retry-after': '30' }, body: { error: { code: 429 } } }, 'rate_limited', 30],
    [{ status: 403, body: { error: { code: 403, errors: [{ reason: 'userRateLimitExceeded' }] } } }, 'rate_limited', null],
    [{ status: 503 }, 'not_reachable', undefined],
    [{ status: 403, body: { error: { code: 403, errors: [{ reason: 'domainPolicy' }] } } }, 'domain_policy', undefined],
  ] as const) {
    // Each request inside the bundle, and one asked alone.
    it.gmailBehaves((request) => (request.method === 'POST' && request.redirect === 'inside a bundle' ? behaviour : 'answer'));
    const many = await it.run(you, 'mail_change', { account, threads: threads.join(','), change: 'archive' });
    it.gmailBehaves((request) => (request.method === 'POST' ? behaviour : 'answer'));
    const one = await it.run(you, 'mail_change', { account, threads: 'c0001', change: 'archive' });
    // The bundle as a whole refused.
    it.gmailBehaves((_, url) => (url.pathname === '/batch' ? behaviour : 'answer'));
    const whole = await it.run(you, 'mail_change', { account, threads: threads.join(','), change: 'archive' });
    it.gmailBehaves(() => 'answer');
    for (const answer of [many, one, whole]) {
      assert.equal(answer.result, result, JSON.stringify(answer));
      assert.equal('threads' in answer, false);
      if (wait !== undefined) {
        assert.equal(answer.wait_seconds, wait);
      }
    }
  }
});

test('a change is never made twice: the same request ID is given the kept answer and Gmail is not asked again', async () => {
  const { account, box } = await mailbox(2);
  const request_id = crypto.randomUUID();
  const first = await it.run(you, 'mail_change', { account, threads: 'c0001,c0002', change: 'trash', request_id });
  assert.equal(first.result, 'changed');
  const made = box.changed.length;
  const sent = it.sent();
  // Untrashed in Gmail since, by the person: a repeat must not trash it again.
  box.relabelTogether(['c0001a', 'c0001b'], [], ['TRASH']);
  const again = await it.run(you, 'mail_change', { account, threads: 'c0001,c0002', change: 'trash', request_id });
  assert.equal(JSON.stringify(again), JSON.stringify(first));
  assert.equal(box.changed.length, made);
  assert.equal(it.sent(), sent);
  assert.ok(labelsOf(box, 'c0001').every((labels) => !labels.includes('TRASH')));
  // The same ID with another change is refused.
  assert.notEqual((await it.run(you, 'mail_change', { account, threads: 'c0001', change: 'untrash', request_id })).result, 'changed');
  assert.equal(box.changed.length, made);
});

test('a mailbox signed in only to read answers needs_wider_permission before Google is asked; signed in again with the wider permission, it changes', async () => {
  const sub = newSub();
  const box = it.gmail.mailbox(sub);
  box.add({ id: 'r0001a', thread: 'r0001', at: hoursAgo(1) });
  const account = await it.connect(sub, 'Narrow', `openid email ${GMAIL_READ}`);
  // Reading still works.
  assert.equal((await it.run(you, 'mail_list', { account, place: 'inbox' })).result, 'listed');
  const before = it.sent();
  const narrow = await it.run(you, 'mail_change', { account, threads: 'r0001', change: 'archive' });
  assert.equal(narrow.result, 'needs_wider_permission');
  assert.equal(it.sent(), before, 'nothing was sent to Google');
  assert.equal(box.changed.length, 0);
  const row = (await it.database.prepare('SELECT can_change FROM connections_accounts WHERE id = ?').bind(account).all<{ can_change: number }>()).results[0];
  assert.equal(row?.can_change, 0);

  // Signing it in again, granting all that is asked: the same account, now able to change.
  const start = await it.run(you, 'account_connect_start', { account });
  assert.equal(start.result, 'open_this');
  const { pretendAllow } = await import('../../connections/test/helpers/pretend-google.ts');
  const again = await it.door.run(nobody, 'account_connect_finish', pretendAllow(String(start.address), { as: sub, email: `box${sub.slice(-6)}@harbour-joinery.example` }));
  assert.equal(again.answer.result, 'connected');
  const wide = await it.run(you, 'mail_change', { account, threads: 'r0001', change: 'archive' });
  assert.equal(wide.result, 'changed');
  assert.deepEqual(wide.threads, [{ thread: 'r0001', outcome: 'done' }]);

  // Signed in again granting only reading, it reads only again.
  const narrowAgain = await it.run(you, 'account_connect_start', { account });
  assert.equal(
    (await it.door.run(nobody, 'account_connect_finish', pretendAllow(String(narrowAgain.address), { as: sub, email: `box${sub.slice(-6)}@harbour-joinery.example`, grant: `openid email ${GMAIL_READ}` }))).answer.result,
    'connected',
  );
  assert.equal((await it.run(you, 'mail_change', { account, threads: 'r0001', change: 'inbox' })).result, 'needs_wider_permission');
});

test('a disconnected mailbox says so, and an unknown one is unknown, before Google is asked', async () => {
  const { account } = await mailbox(1);
  const before = it.sent();
  assert.equal((await it.run(you, 'mail_change', { account: '0123456789abcdef', threads: 'c0001', change: 'archive' })).result, 'unknown_account');
  assert.equal((await it.run(you, 'account_disconnect', { account })).result, 'disconnected');
  assert.equal((await it.run(you, 'mail_change', { account, threads: 'c0001', change: 'archive' })).result, 'disconnected');
  assert.equal(it.sent(), before);
  // One signed in only to read, disconnected, is disconnected too, not short of a permission.
  const narrow = await it.connect(newSub(), 'Narrow gone', `openid email ${GMAIL_READ}`);
  assert.equal((await it.run(you, 'account_disconnect', { account: narrow })).result, 'disconnected');
  const from = it.sent();
  assert.equal((await it.run(you, 'mail_change', { account: narrow, threads: 'c0001', change: 'archive' })).result, 'disconnected');
  assert.equal(it.sent(), from);
});

test('what is not a change is refused before Gmail is asked: a system label, a label with another change, no label, a bad ID', async () => {
  const { account, label } = await mailbox(1);
  const before = it.sent();
  for (const input of [
    { change: 'label_add', label: 'INBOX' },
    { change: 'label_remove', label: 'CATEGORY_SOCIAL' },
    { change: 'label_add', label: 'TRASH' },
    { change: 'label_add' },
    { change: 'archive', label },
    { change: 'delete' },
    { change: 'archive', threads: 'c0001/../x' },
    { change: 'archive', threads: '' },
  ]) {
    const answer = await it.run(you, 'mail_change', { account, threads: 'c0001', ...input });
    assert.equal(answer.result, 'invalid_input', JSON.stringify(input));
  }
  assert.equal(it.sent(), before);
});

test('only the person may change mail: an agent at any level is not allowed, and nobody signed in is not either', async () => {
  const { account, box } = await mailbox(1);
  const before = it.sent();
  for (const caller of [sorter, reader]) {
    assert.equal((await it.run(caller, 'mail_change', { account, threads: 'c0001', change: 'archive' })).result, 'not_allowed');
  }
  assert.notEqual((await it.run(nobody, 'mail_change', { account, threads: 'c0001', change: 'archive' })).result, 'changed');
  assert.equal(it.sent(), before);
  assert.equal(box.changed.length, 0);
});

test('a change of 50 conversations stays within the free plan: one request for the sign-in, one bundle, and few queries', async () => {
  const { account, threads } = await mailbox(50);
  const { answer, requests, queries } = await it.counted('mail_change', { account, threads: threads.join(','), change: 'star' });
  assert.equal(answer.result, 'changed');
  assert.equal(requests, 2, 'the renewal and the bundle');
  assert.ok(queries <= 12, `${queries} queries`);
});

test('after the changes, no word of a pretend mail is in the database, and each change left one line naming its mailbox', async () => {
  const everything = await wholeDatabase(it.database);
  for (const [kind, marker] of Object.entries(WORDS)) {
    assert.equal(everything.includes(marker), false, `the ${kind} marker`);
  }
  const activity = await it.run(you, 'activity_list', { limit: 200 });
  const lines = (activity.entries as { operation: string; on: string | null; result: string }[]).filter((entry) => entry.operation === 'mail_change');
  assert.ok(lines.length > 10);
  assert.ok(lines.every((line) => line.on === null || /^account:[0-9a-f]{16}$/.test(line.on)), JSON.stringify(lines.slice(0, 3)));
  assert.equal(JSON.stringify(activity).includes('Porch job'), false);
});

test('an answer inside a bundle that is not clear is never done: a Content-ID named twice, a part that cannot be read, or one not an HTTP answer; its clear siblings keep their own', async () => {
  const { account, box, threads } = await mailbox(6);
  const ok = (thread: string) => `HTTP/1.1 200 OK\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify({ id: thread, historyId: '9000' })}`;
  const part = (id: string, inner: string, type = 'Content-Type: application/http\r\n') => `--x9\r\n${type}Content-ID: <response-${id}>\r\n\r\n${inner}\r\n`;
  const answer = [
    // c0001: one clear part, done.
    part('p0', ok('c0001')),
    // c0002: named by two parts that each say done.
    part('p1', ok('c0002')),
    part('p1', ok('c0002')),
    // c0003: a part that cannot be read, then one that says done.
    part('p2', 'garbled'),
    part('p2', ok('c0003')),
    // c0004: a part that says done, but not as an HTTP answer.
    part('p3', ok('c0004'), 'Content-Type: text/plain\r\n'),
    // c0006: a part whose head runs into its body with no blank line, then
    // a good part that says done.
    `--x9\r\nContent-Type: application/http\r\nContent-ID: <response-p5>\r\nHTTP/1.1 200 OK\r\n${JSON.stringify({ id: 'c0006', historyId: '9000' })}\r\n`,
    part('p5', ok('c0006')),
    // c0005: one clear part, done.
    part('p4', ok('c0005')),
    '--x9--\r\n',
  ].join('');
  it.gmailBehaves((_, url) => (url.pathname === '/batch' ? { status: 200, headers: { 'content-type': 'multipart/mixed; boundary=x9' }, body: answer } : 'answer'));
  try {
    const changed = await it.run(you, 'mail_change', { account, threads: threads.join(','), change: 'star' });
    assert.equal(changed.result, 'changed', JSON.stringify(changed));
    assert.deepEqual(changed.threads, [
      { thread: 'c0001', outcome: 'done' },
      { thread: 'c0002', outcome: 'not_done', reason: 'unclear' },
      { thread: 'c0003', outcome: 'not_done', reason: 'unclear' },
      { thread: 'c0004', outcome: 'not_done', reason: 'unclear' },
      { thread: 'c0005', outcome: 'done' },
      { thread: 'c0006', outcome: 'not_done', reason: 'unclear' },
    ]);
  } finally {
    it.gmailBehaves(() => 'answer');
  }
  // The pretend Gmail was never reached: the answer was the test's alone.
  assert.equal(box.changed.length, 0);
});

test('what is typed where an ID goes, an address or a line of mail, is refused with fixed words, and kept nowhere', async () => {
  const { account } = await mailbox(1);
  const address = 'hollis.brandt@harbour-joinery.example';
  const line = 'Please send the porch measurements before Friday';
  const tries = [
    { account: address, threads: 'c0001', change: 'archive' },
    { account: line, threads: 'c0001', change: 'archive' },
    { account: 'ffffffffffffffff', threads: 'c0001', change: 'archive' },
    { account, threads: address, change: 'archive' },
    { account, threads: line, change: 'archive' },
    { account, threads: 'c0001', change: 'label_add', label: address },
    { account, threads: 'c0001', change: 'label_add', label: line },
  ];
  const before = it.sent();
  const answers = [];
  for (const input of tries) {
    const request_id = crypto.randomUUID();
    const answer = await it.run(you, 'mail_change', { ...input, request_id });
    assert.equal(answer.result, input.account === 'ffffffffffffffff' ? 'unknown_account' : 'invalid_input', JSON.stringify(answer));
    answers.push(answer);
    // Asked again with the same request ID, it is answered the same: kept, or refused again.
    assert.equal(JSON.stringify(await it.run(you, 'mail_change', { ...input, request_id })), JSON.stringify(answer));
  }
  assert.equal(it.sent(), before, 'nothing was sent to Google');
  const unknown = answers[2]!;
  assert.equal(unknown.result, 'unknown_account');
  assert.equal(unknown.description, 'No mailbox has the ID given.');
  const everything = [JSON.stringify(answers), await wholeDatabase(it.database), JSON.stringify(await it.run(you, 'activity_list', { limit: 200 }))].join('\n');
  for (const typed of [address, line, 'hollis.brandt', 'porch measurements']) {
    assert.equal(everything.includes(typed), false, typed);
  }
});
