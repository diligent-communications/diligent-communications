import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { GMAIL_READ } from '../../connections/src/connections.ts';
import { openDoor } from '../../operations/src/door.ts';
import { mailSetUp, newSub, nobody, sorter, you } from '../../sources/test/helpers/mail-install.ts';
import type { MailSetup } from '../../sources/test/helpers/mail-install.ts';
import { wholeDatabase } from '../../sources/test/helpers/pretend-mailbox.ts';
import { preparedOperations, preparedWork, prunePreparedReplies } from '../src/prepared.ts';

let it: MailSetup;
const forwardTo = 'prepared-address@example.test';
const words = 'PreparedWordsMarker\nA plain <b>example</b>.';
const proposal = { thread: 'prepared-thread', message: 'prepared-parent', kind: 'forward', words, to: forwardTo };
const reader = { ...sorter, level: 'read' } as const;
const actor = { ...sorter, level: 'act' } as const;
const table = 'effects_prepared_replies';
const creates = () => it.gmail.calls.filter(({ method, url }) => method === 'POST' && new URL(url).pathname.endsWith('/drafts')).length;
const sends = () => it.gmail.calls.filter(({ method, url }) => method === 'POST' && new URL(url).pathname.endsWith('/drafts/send')).length;

before(async () => { it = await mailSetUp({ waitMs: 500 }); });
after(async () => { await it?.close(); });

async function mailbox() {
  const sub = newSub();
  return { account: await it.connect(sub), box: it.gmail.mailbox(sub) };
}

async function propose(account: string, extra: Record<string, unknown> = {}) {
  const answer = await it.run(sorter, 'action_prepare', { ...proposal, account, ...extra });
  assert.equal(answer.result, 'prepared');
  return String(answer.action);
}

function saveInput(account: string, prepared: string) {
  return { account, prepared, request_id: crypto.randomUUID(), kind: 'forward', to: forwardTo, subject: 'Edited subject', text: 'OwnerEditedMarker' };
}

test('Read gets IDs only, Prepare inherits up to Act, and only the owner changes Gmail or discards', async () => {
  const [{ account }, { account: other }] = await Promise.all([mailbox(), mailbox()]);
  const readOnly = await it.connect(newSub(), undefined, `openid email ${GMAIL_READ}`);
  const provider = () => it.gmail.calls.length + it.google.forms.length;
  const before = provider();
  const input = { account, ...proposal };
  assert.equal((await it.run(reader, 'action_prepare', input)).result, 'not_allowed');
  assert.equal((await it.run(nobody, 'action_list')).result, 'not_signed_in');
  assert.equal((await it.run(sorter, 'action_prepare', { ...input, account: readOnly })).result, 'mailbox_unavailable');
  assert.equal((await it.run(sorter, 'action_prepare', { ...input, account: '0123456789abcdef' })).result, 'mailbox_unavailable');
  assert.equal((await it.run(sorter, 'action_prepare', { ...input, kind: 'reply' })).result, 'invalid_input');
  assert.equal((await it.run(sorter, 'action_prepare', { ...input, words: '😀'.repeat(10_001) })).result, 'too_long');
  assert.equal((await it.run(sorter, 'action_prepare', { ...input, to: 'bad address' })).result, 'invalid_input');
  assert.equal((await it.run(sorter, 'action_prepare', { ...input, to: Array(101).fill(forwardTo).join(',') })).result, 'too_long');
  const action = await propose(account);
  const second = await propose(other);
  assert.equal((await it.run(sorter, 'action_prepare', input)).result, 'already_prepared');
  const listed = await it.run(reader, 'action_list', { account, thread: proposal.thread });
  assert.deepEqual(Object.keys(listed).sort(), ['actions', 'description', 'result']);
  assert.deepEqual(listed.actions, [action]);
  assert.equal((await it.run(reader, 'action_get', { action })).result, 'not_allowed');
  for (const caller of [sorter, actor, you]) {
    const found = await it.run(caller, 'action_get', { action });
    assert.deepEqual([found.result, found.account, found.thread, found.message, found.by, found.words, found.to, found.save_uncertain],
      ['action', account, proposal.thread, proposal.message, 'agent:a1b2c3', words, forwardTo, false]);
    assert.equal(Object.hasOwn(found, 'subject'), false);
  }
  assert.equal((await it.run(actor, 'action_discard', { action })).result, 'not_allowed');
  assert.equal((await it.run(actor, 'draft_save', saveInput(account, action))).result, 'not_allowed');
  assert.equal((await it.run(you, 'draft_save', saveInput(other, action))).result, 'prepared_unavailable');
  assert.equal(provider(), before, 'proposing, reading and refused calls never reach Google');
  const db = await wholeDatabase(it.database, (name) => name !== table);
  assert.doesNotMatch(db, /PreparedWordsMarker|prepared-address@example\.test|OwnerEditedMarker/);
  assert.equal((await it.run(you, 'action_discard', { action })).result, 'discarded');
  assert.equal((await it.run(you, 'action_get', { action })).result, 'unknown_action');
  assert.equal((await it.run(you, 'action_get', { action: second })).result, 'action');
  assert.equal(provider(), before, 'discard did not reach Google');
});

test('two simultaneous proposals leave one row, and a 30-day expiry hides then erases the words', async () => {
  const { account } = await mailbox();
  const input = { account, ...proposal, thread: 'expiration' };
  const results = await Promise.all([it.run(sorter, 'action_prepare', input), it.run(sorter, 'action_prepare', input)]);
  assert.deepEqual(results.map((answer) => answer.result).sort(), ['already_prepared', 'prepared']);
  const action = String(results.find((answer) => answer.result === 'prepared')?.action);
  const [row] = await it.store.rows<{ made_at: string }>(`SELECT made_at FROM ${table} WHERE id = ?`, action);
  const deadline = new Date(Date.parse(row!.made_at) + 30 * 24 * 60 * 60_000);
  let now = new Date(deadline.getTime() - 1);
  const door = openDoor({ store: it.store, now: () => now, work: preparedWork(it.store, it.connections),
    operations: preparedOperations });
  assert.equal((await door.run(you, 'action_get', { action })).answer.result, 'action');
  now = deadline;
  assert.equal((await door.run(you, 'action_get', { action })).answer.result, 'unknown_action');
  assert.deepEqual((await door.run(reader, 'action_list', { account })).answer.actions, []);
  await prunePreparedReplies(it.store, deadline);
  assert.deepEqual(await it.store.rows(`SELECT id FROM ${table} WHERE id = ?`, action), []);
  assert.notEqual(await propose(account, { thread: input.thread }), action);
});

test('a same-ID reply-parent failure before reservation cannot take the saved draft receipt', async () => {
  const { account, box } = await mailbox();
  const parent = box.add({ id: 'race-parent', thread: 'race-thread', at: Date.now(), words: { sender: 'parent@example.test', subject: 'Test', body: 'Original' },
    headers: [{ name: 'Message-ID', value: '<race-parent@example.test>' }] });
  const action = await propose(account, { kind: 'reply', to: undefined, thread: parent.thread, message: parent.id });
  const input = { ...saveInput(account, action), kind: 'reply', thread: parent.thread, message: parent.id };
  const before = creates();
  let parentReads = 0;
  it.gmailBehaves(({ method }, url) => method === 'GET' && url.pathname.endsWith(`/messages/${parent.id}`) && ++parentReads === 1
    ? { status: 503 } : 'answer');

  // Pause the first run's failed read at the door, then pause the second
  // run's acknowledged create at its final landing. Gmail itself can answer
  // immediately, so the test does not race the provider's request timeout.
  const failureReady = Promise.withResolvers<void>();
  const releaseFailure = Promise.withResolvers<void>();
  const successReady = Promise.withResolvers<void>();
  const releaseSuccess = Promise.withResolvers<void>();
  const failingStore = { ...it.store, async land(writes: Parameters<typeof it.store.land>[0]) {
    if (writes.some(({ sql }) => sql.startsWith('INSERT INTO activity'))) {
      failureReady.resolve();
      await releaseFailure.promise;
    }
    return it.store.land(writes);
  } };
  const savingStore = { ...it.store, async land(writes: Parameters<typeof it.store.land>[0]) {
    if (writes.some(({ sql }) => sql.startsWith(`DELETE FROM ${table} WHERE id = ? AND account`))) {
      assert.ok(writes.some(({ sql }) => sql.startsWith('INSERT INTO operations_requests')), 'erase and receipt share one landing');
      successReady.resolve();
      await releaseSuccess.promise;
    }
    return it.store.land(writes);
  } };
  const receipts = () => it.store.rows<{ answer: string }>('SELECT answer FROM operations_requests WHERE request_id = ?', input.request_id);
  const failing = it.runOn(failingStore)(you, 'draft_save', input);
  let saving: typeof failing | undefined;
  try {
    await Promise.race([failureReady.promise, failing.then((answer) => assert.fail(answer.result))]);
    saving = it.runOn(savingStore)(you, 'draft_save', input);
    await Promise.race([successReady.promise, saving.then((answer) => assert.fail(answer.result))]);
    assert.equal(box.drafts.size, 1);
    assert.equal((await it.run(you, 'action_get', { action })).words, words);
    releaseFailure.resolve();
    const failed = await failing;
    const beforeReceipt = await receipts();
    releaseSuccess.resolve();
    const saved = await saving;
    assert.equal(saved.result, 'saved');
    assert.deepEqual([failed.result, failed.reason], ['prepared_preflight_failed', 'not_reachable']);
    assert.deepEqual(beforeReceipt, [], 'preflight failure leaves the receipt slot empty');
    assert.equal(saved.draft, [...box.drafts.keys()][0]);
    assert.deepEqual((await receipts()).map(({ answer }) => JSON.parse(answer)), [saved]);
    assert.deepEqual(await it.store.rows(`SELECT words FROM ${table} WHERE id = ?`, action), []);
    assert.deepEqual(await it.run(you, 'draft_save', input), saved);
    assert.equal(parentReads, 2);
    assert.equal(creates() - before, 1);
  } finally {
    releaseFailure.resolve();
    releaseSuccess.resolve();
    await Promise.allSettled([failing, saving]);
    it.gmailBehaves(() => 'answer');
  }
});

test('an ordinary first reply still keeps the same parent-read failure', async () => {
  const { account, box } = await mailbox();
  const input = { account, request_id: crypto.randomUUID(), kind: 'reply', thread: 'ordinary-thread', message: 'ordinary-parent', to: forwardTo, text: 'Edited words' };
  it.gmailBehaves(({ method }, url) => method === 'GET' && url.pathname.endsWith(`/messages/${input.message}`) ? { status: 503 } : 'answer');
  try {
    const failed = await it.run(you, 'draft_save', input);
    assert.equal(failed.result, 'not_reachable');
    const calls = it.gmail.calls.length;
    assert.deepEqual(await it.run(you, 'draft_save', input), failed);
    assert.equal(it.gmail.calls.length, calls);
    assert.equal(box.drafts.size, 0);
  } finally { it.gmailBehaves(() => 'answer'); }
});

test('overlapping first saves with the same or a different request ID make one draft, and replay returns its ID', async () => {
  const { account, box } = await mailbox();
  const action = await propose(account);
  const input = saveInput(account, action);
  const receiptReady = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const before = creates();
  // Pause after Gmail has answered, while the reservation still blocks other
  // saves and before the receipt lands. The overlap cannot time out Gmail.
  const savingStore = { ...it.store, async land(writes: Parameters<typeof it.store.land>[0]) {
    if (writes.some(({ sql }) => sql.startsWith(`DELETE FROM ${table} WHERE id = ? AND account`))) {
      receiptReady.resolve();
      await resume.promise;
    }
    return it.store.land(writes);
  } };
  const saving = it.runOn(savingStore)(you, 'draft_save', input);
  try {
    await Promise.race([receiptReady.promise, saving.then((answer) => assert.fail(answer.result))]);
    assert.equal(box.drafts.size, 1);
    const [same, other] = await Promise.all([it.run(you, 'draft_save', input), it.run(you, 'draft_save', { ...input, request_id: crypto.randomUUID() })]);
    assert.deepEqual([same.result, other.result], ['prepared_create_unknown', 'prepared_create_unknown']);
    assert.equal((await it.run(you, 'action_get', { action })).save_uncertain, true);
    assert.equal(creates() - before, 1);
  } finally {
    resume.resolve();
    await Promise.allSettled([saving]);
  }
  const saved = await saving;
  assert.equal(saved.result, 'saved');
  assert.equal(box.drafts.size, 1);
  assert.deepEqual(await it.run(you, 'draft_save', input), saved);
  assert.equal((await it.run(you, 'draft_save', { ...input, request_id: crypto.randomUUID() })).result, 'prepared_unavailable');
  assert.equal(creates() - before, 1);
  const kept = await it.store.rows<{ answer: string }>('SELECT answer FROM operations_requests WHERE request_id = ?', input.request_id);
  assert.equal(JSON.parse(kept[0]!.answer).draft, saved.draft);
  assert.deepEqual(await it.store.rows(`SELECT id FROM ${table} WHERE id = ?`, action), []);
  assert.doesNotMatch(await wholeDatabase(it.database, (name) => name !== table), /PreparedWordsMarker|prepared-address@example\.test|OwnerEditedMarker|Edited subject/);
  assert.equal(sends(), 0);
});

test('a proven Gmail rejection releases the reservation only for a fresh attempt', async () => {
  const { account, box } = await mailbox();
  const action = await propose(account);
  const input = saveInput(account, action);
  const before = creates();
  it.gmailBehaves(({ method }, url) => method === 'POST' && url.pathname.endsWith('/drafts')
    ? { status: 400, body: { error: { code: 400, message: 'PrivateProviderMarker' } } } : 'answer');
  try {
    const refused = await it.run(you, 'draft_save', input);
    assert.equal(refused.result, 'refused');
    assert.doesNotMatch(JSON.stringify(refused), /PrivateProviderMarker/);
    assert.equal((await it.run(you, 'action_get', { action })).save_uncertain, false);
    assert.equal(box.drafts.size, 0);
    assert.deepEqual(await it.run(you, 'draft_save', input), refused);
  } finally { it.gmailBehaves(() => 'answer'); }
  assert.equal((await it.run(you, 'draft_save', { ...input, request_id: crypto.randomUUID() })).result, 'saved');
  assert.equal(box.drafts.size, 1);
  assert.equal(creates() - before, 2);
});

test('a lost or unproven answer blocks repeats, and discard never removes the potential Gmail draft', async (t) => {
  for (const mode of ['late', 'unproven'] as const) await t.test(mode, async () => {
    const { account, box } = await mailbox();
    const action = await propose(account);
    const input = saveInput(account, action);
    const before = creates();
    it.gmailBehaves(({ method }, url) => method === 'POST' && url.pathname.endsWith('/drafts')
      ? mode === 'late' ? 'late' : { status: 400, body: { error: { code: 500 } } } : 'answer');
    try {
      assert.equal((await it.run(you, 'draft_save', input)).result, 'prepared_create_unknown');
    } finally { it.gmailBehaves(() => 'answer'); }
    assert.equal(box.drafts.size, mode === 'late' ? 1 : 0);
    assert.equal((await it.run(you, 'draft_save', input)).result, 'prepared_create_unknown');
    assert.equal((await it.run(you, 'draft_save', { ...input, request_id: crypto.randomUUID() })).result, 'prepared_create_unknown');
    assert.equal((await it.run(you, 'action_discard', { action })).result, 'discarded');
    assert.equal((await it.run(you, 'draft_save', input)).result, 'prepared_unavailable');
    assert.equal(box.drafts.size, mode === 'late' ? 1 : 0);
    assert.equal(creates() - before, 1);
    assert.equal(sends(), 0);
  });
});

test('a crash before the durable acknowledgement leaves the reservation closed to new writes', async () => {
  const { account, box } = await mailbox();
  const action = await propose(account);
  const input = saveInput(account, action);
  const before = creates();
  const interrupted = { ...it.store, async land(writes: Parameters<typeof it.store.land>[0]) {
    if (writes.some(({ sql }) => sql.startsWith(`DELETE FROM ${table} WHERE id = ? AND account`))) {
      assert.ok(writes.some(({ sql }) => sql.startsWith('INSERT INTO operations_requests')));
      throw new Error('Synthetic stop before landing');
    }
    return it.store.land(writes);
  } };
  await assert.rejects(it.runOn(interrupted)(you, 'draft_save', input), /Synthetic stop before landing/);
  assert.equal(box.drafts.size, 1);
  assert.equal((await it.run(you, 'draft_save', input)).result, 'prepared_create_unknown');
  assert.equal(creates() - before, 1);
});

test('discard wins over a first save that has read its parent but has no reservation yet', async () => {
  const { account, box } = await mailbox();
  const parent = box.add({ id: 'discard-parent', thread: 'discard-thread', at: Date.now(), words: { sender: 'parent@example.test', subject: 'Test', body: 'Original' },
    headers: [{ name: 'Message-ID', value: '<discard-parent@example.test>' }] });
  const prepared = await propose(account, { kind: 'reply', to: undefined, thread: parent.thread, message: parent.id });
  const input = { ...saveInput(account, prepared), kind: 'reply', thread: parent.thread, message: parent.id };
  // Pause at the reservation landing after the parent read finishes, so Gmail
  // answers immediately and the test does not race the provider's request timeout.
  const reserving = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const before = creates();
  const reservingStore = { ...it.store, async land(writes: Parameters<typeof it.store.land>[0]) {
    if (writes.some(({ sql }) => sql.startsWith(`UPDATE ${table} SET attempt = ?`))) {
      reserving.resolve();
      await resume.promise;
    }
    return it.store.land(writes);
  } };
  const saving = it.runOn(reservingStore)(you, 'draft_save', input);
  try {
    await Promise.race([reserving.promise, saving.then((answer) => assert.fail(answer.result))]);
    assert.equal((await it.run(you, 'action_discard', { action: prepared })).result, 'discarded');
  } finally {
    resume.resolve();
    await Promise.allSettled([saving]);
  }
  assert.equal((await saving).result, 'prepared_unavailable');
  assert.equal(creates(), before);
  assert.equal(box.drafts.size, 0);
});

test('a prepared reply uses its live reply parent and adds no provider call to a first save', async (t) => {
  const { account, box } = await mailbox();
  const parent = box.add({ id: 'reply-parent', thread: 'reply-thread', at: Date.now(), words: { sender: 'parent@example.test', subject: 'Test subject', body: 'Original' },
    headers: [{ name: 'Message-ID', value: '<test@example.test>' }] });
  const prepared = await propose(account, { kind: 'reply', to: undefined, thread: parent.thread, message: parent.id });
  const input = { ...saveInput(account, prepared), kind: 'reply', thread: parent.thread, message: parent.id };
  const wrong = await it.counted('draft_save', { ...input, message: 'different-parent', request_id: crypto.randomUUID() });
  assert.deepEqual([wrong.answer.result, wrong.requests], ['prepared_unavailable', 0]);
  const started = process.cpuUsage();
  const saved = await it.counted('draft_save', input);
  const cpu = process.cpuUsage(started);
  assert.deepEqual([saved.answer.result, saved.answer.joined, saved.requests], ['saved', true, 3]);
  assert.ok(saved.queries <= 12);
  t.diagnostic(`${saved.requests} Google requests, ${saved.queries} D1 queries; ${((cpu.user + cpu.system) / 1000).toFixed(2)} ms in the local Node process (includes test harness, excludes D1)`);
  const draft = await it.run(you, 'draft_get', { account, draft: saved.answer.draft });
  assert.deepEqual([draft.subject, draft.text], ['Re: Test subject', input.text]);
});
