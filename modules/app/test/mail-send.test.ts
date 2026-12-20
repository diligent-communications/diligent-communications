import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { parse } from '@babel/parser';
import type { Node } from '@babel/types';
import { mailSetUp, newSub, you } from '../../sources/test/helpers/mail-install.ts';
import type { MailSetup } from '../../sources/test/helpers/mail-install.ts';
import { standInIndexedDB } from './helpers/stand-in-indexeddb.ts';

const script = (name: string) => import(pathToFileURL(path.resolve(import.meta.dirname, '../public', name)).href);
const { mailSender } = await script('mail-send.js');
const { deviceBackend, mailCache, memoryBackend } = await script('mail.js');

type Reply = { result: string; [key: string]: unknown };
type Input = { account?: string; draft?: string; request_id?: string; [key: string]: unknown };
type Ask = (operation: string, input: Input) => Promise<Reply>;

class Part {
  children: Part[] = [];
  hidden = false;
  open = false;
  disabled = false;
  closeListener: (() => void) | null = null;
  readonly attrs: Record<string, unknown>;
  constructor(attrs: Record<string, unknown> = {}, ...children: (Part | null)[]) {
    this.attrs = attrs;
    this.replaceChildren(...children);
    this.disabled = attrs.disabled === true;
  }
  replaceChildren(...children: (Part | null)[]) { this.children = children.filter((child) => child !== null); }
  append(child: Part) { this.children.push(child); }
  showModal() { this.open = true; }
  close() { this.open = false; this.closeListener?.(); }
  remove() {}
  addEventListener(name: string, listener: () => void) { if (name === 'close') this.closeListener = listener; }
  get words(): string { return [this.attrs.text, ...this.children.map((child) => child.words)].filter(Boolean).join(' '); }
  find(key: string): Part | undefined { return Object.hasOwn(this.attrs, key) ? this : this.children.map((child) => child.find(key)).find(Boolean); }
  async click() {
    assert.equal(this.disabled, false);
    const action = this.attrs.onclick;
    if (typeof action === 'function') await action();
  }
}

function makeScreen(ask: Ask, cache = mailCache(memoryBackend()), account = '0123456789abcdef') {
  const requests: { operation: string; input: Input }[] = [];
  const spot = new Part();
  const dialogs = new Part();
  let wall = 0;
  let mono = 0;
  let next: (() => void) | undefined;
  let nextDelay = 0;
  let valid = true;
  let visible = true;
  let hidden = 0;
  let restored = 0;
  let drawn = () => {};
  const area = { account, cache, valid: () => valid, visible: () => valid && visible };
  const words = { subject: 'Paint sample', text: 'At the desk', to: 'kim@example.test', cc: '' };
  const copies: unknown[] = [];
  const sender = mailSender({
    el: (_tag: string, attrs: Record<string, unknown>, ...children: Part[]) => new Part(attrs, ...children),
    call: async (operation: string, input: Input) => { requests.push({ operation, input }); return ask(operation, input); },
    host: () => spot, reopen: () => undefined, copy: (_entry: unknown, values: unknown) => copies.push(values),
    updated: () => undefined, changed: () => drawn(), dialogHost: () => dialogs,
    clock: { wall: () => wall, mono: () => mono, set: (callback: () => void, ms: number) => { nextDelay = ms; next = callback; return 1; }, clear: () => { next = undefined; } },
  });
  return {
    sender, spot, requests, copies, dialogs, cache, account,
    visit: () => sender.visit(area, 'drafts'),
    open: (id = 'r-1') => sender.checkOpenedDraft(area, id, words),
    gone: (id = 'r-1') => sender.checkGone(area, id),
    tap(id = 'r-1', version = 'version-1') { sender.start({ area, id, version, values: words }, () => { restored += 1; }, () => { hidden += 1; }); },
    tick(w = nextDelay, m = w) { wall += w; mono += m; const run = next; next = undefined; run?.(); },
    scheduled: () => next === undefined ? null : nextDelay,
    onDraw(notify: () => void) { drawn = notify; },
    leave() { visible = false; sender.leave(); },
    suspend() { sender.suspend(); valid = false; },
    counts: () => ({ hidden, restored }),
  };
}

async function when(condition: () => boolean, about: string) {
  const until = Date.now() + 8_000;
  while (!condition()) {
    assert.ok(Date.now() < until, about);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test('Undo and closing the page cancel the in-memory wait; a late wall or monotonic clock sends nothing', async () => {
  for (const ending of ['undo', 'pagehide', 'late wall', 'late monotonic', 'stopped monotonic', 'wall clock set back']) {
    const screen = makeScreen(async () => ({ result: 'listed', claims: [] }));
    await screen.visit();
    screen.tap();
    screen.tap();
    assert.equal(screen.counts().hidden, 1);
    assert.match(screen.spot.words, /Sending… Undo/);
    assert.deepEqual(await screen.cache.entries('send', screen.account), []);
    if (ending === 'undo') await screen.spot.find('data-mail-send-undo')!.click();
    if (ending === 'pagehide') screen.suspend();
    if (ending === 'late wall') screen.tick(11_001, 10_000);
    else if (ending === 'late monotonic') screen.tick(10_000, 11_001);
    else if (ending === 'stopped monotonic') screen.tick(10_000, 700);
    else if (ending === 'wall clock set back') screen.tick(-1_000, 10_000);
    else screen.tick();
    if (!['undo', 'pagehide'].includes(ending)) assert.match(screen.spot.words, /wait ended late\. Nothing was sent/);
    assert.equal(screen.counts().restored, ending === 'undo' ? 1 : 0);
    assert.equal(screen.requests.some((request) => request.operation === 'mail_send'), false, ending);
  }
});

test('Undo remains available away from Mail and signing out or disconnecting cancels a wait visibly', async () => {
  for (const action of ['undo', 'forget', 'disconnect']) {
    const screen = makeScreen(async () => ({ result: 'listed', claims: [] }));
    await screen.visit();
    screen.tap();
    screen.leave();
    assert.ok(screen.spot.find('data-mail-send-undo'));
    if (action === 'undo') await screen.spot.find('data-mail-send-undo')!.click();
    if (action === 'forget') screen.sender.forget();
    if (action === 'disconnect') screen.sender.disconnect(screen.account);
    screen.tick();
    assert.equal(screen.spot.find('data-mail-send-undo'), undefined);
    assert.equal(screen.counts().restored, action === 'undo' ? 1 : 0);
    if (action !== 'undo') assert.match(screen.spot.words, /Nothing was sent/);
    assert.equal(screen.requests.some(({ operation }) => operation === 'mail_send'), false);
  }
});

test('opening a saved draft checks its claim before enabling Send, including after a locally cancelled wait', async () => {
  let read = Promise.withResolvers<Reply>();
  const screen = makeScreen(async (_operation, input) => input.draft ? read.promise : { result: 'listed', claims: [] });
  await screen.visit();
  screen.open();
  assert.equal(screen.sender.available(screen.account, 'r-1'), false);
  read.resolve({ result: 'no_send' });
  await when(() => screen.sender.available(screen.account, 'r-1'), 'opening ordinary saved draft');
  screen.tap();
  screen.tick(11_001);
  read = Promise.withResolvers<Reply>();
  screen.open();
  assert.equal(screen.sender.available(screen.account, 'r-1'), false);
  read.resolve({ result: 'no_send' });
  await when(() => screen.sender.available(screen.account, 'r-1'), 'reopening after locally cancelled wait');
  assert.equal(screen.requests.some(({ operation }) => operation === 'mail_send'), false);
});

test('an unanswered call repeats the tapped input once, and another tap has a new ID', async () => {
  let asks = 0;
  const screen = makeScreen(async (operation, input) => {
    if (operation === 'mail_send') return { result: ++asks === 1 ? 'unavailable' : 'no_recipient' };
    return input.draft ? { result: 'no_send' } : { result: 'listed', claims: [] };
  });
  await screen.visit();
  screen.tap();
  screen.tick();
  await when(() => screen.spot.words.includes('Add at least one address'), 'checked refusal');
  const pair = screen.requests.filter((request) => request.operation === 'mail_send');
  assert.equal(pair.length, 2);
  assert.deepEqual(pair[0]!.input, pair[1]!.input);
  assert.equal(pair[0]!.input.version, 'version-1');
  assert.equal(typeof pair[0]!.input.request_id, 'string');
  screen.tap();
  screen.tick();
  await when(() => asks === 3, 'new tap');
  assert.notEqual(screen.requests.filter((request) => request.operation === 'mail_send').at(-1)!.input.request_id, pair[0]!.input.request_id);
});

test('a kept refusal cannot show failure or a copy before the claim read, and sent supersedes it', async () => {
  const rowRead = Promise.withResolvers<Reply>();
  const screen = makeScreen(async (operation, input) => {
    if (operation === 'mail_send') return { result: 'not_sent' };
    return input.draft ? rowRead.promise : { result: 'listed', claims: [] };
  });
  await screen.visit();
  screen.tap();
  screen.tick();
  await when(() => screen.requests.some((request) => request.operation === 'send_status' && request.input.draft !== undefined), 'status read');
  assert.doesNotMatch(screen.spot.words, /refused|new draft/);
  rowRead.resolve({ result: 'sent' });
  await when(() => screen.spot.words.includes('Gmail took the mail'), 'sent status');
  assert.equal(screen.spot.find('data-mail-send-copy'), undefined);
});

test('cancel appears after repeats stop, asks once, keeps busy available and clears the marker on success', async () => {
  const send = Promise.withResolvers<Reply>();
  let attempts = 0;
  let cancels = 0;
  const screen = makeScreen(async (operation, input) => {
    if (operation === 'mail_send') return ++attempts === 1 ? send.promise : { result: 'unavailable' };
    if (operation === 'send_cancel') return { result: ++cancels === 1 ? 'draft_busy' : 'cancelled' };
    return input.draft ? { result: 'no_send' } : { result: 'listed', claims: [] };
  });
  const control = 'data-mail-send-cancel';
  const reply = { kind: 'reply', parent: { thread: 'thread-1', message: 'message-1' }, originalSubject: 'Paint sample', version: 'version-1', thread: 'thread-1' };
  await screen.visit();
  await screen.cache.put('draft-context', screen.account, 'r-1', reply);
  screen.tap();
  assert.equal(screen.spot.find(control), undefined, 'Undo is not cancellation on the server');
  screen.tick();
  await when(() => attempts === 1, 'first send reached');
  assert.equal(screen.spot.find(control), undefined, 'the first call is still pending');
  send.resolve({ result: 'unavailable' });
  for (const delay of [15_000, 20_000, 30_000]) {
    await when(() => screen.scheduled() === delay, `replay scheduled for ${delay}`);
    assert.equal(screen.spot.find(control), undefined, 'a replay is still scheduled');
    screen.tick();
  }
  await when(() => Boolean(screen.spot.find(control)), 'cancel offered after the last status found no claim');
  assert.equal(attempts, 5);
  assert.equal(cancels, 0, 'cancel is never automatic');
  const actions = screen.spot.children[0]?.children.find((part) => part.attrs.class === 'mail-send-check-actions');
  assert.deepEqual(actions?.children.map((part) => part.attrs.text), ['Check', 'Cancel this send']);
  await screen.spot.find(control)!.click();
  assert.match(screen.dialogs.words, /Cancel this send\?.*Paint sample.*To kim@example\.test/);
  assert.equal(cancels, 0, 'opening the dialog does not cancel');
  await screen.dialogs.find('data-mail-send-confirm-cancel')!.click();
  assert.equal(cancels, 1);
  assert.match(screen.spot.words, /Diligent is still checking this send/);
  assert.ok(screen.spot.find(control));
  assert.deepEqual(await screen.cache.entries('send', screen.account), ['r-1']);
  await screen.spot.find(control)!.click();
  await screen.dialogs.children.at(-1)!.find('data-mail-send-confirm-cancel')!.click();
  assert.equal(cancels, 2);
  const ids = screen.requests.filter((request) => request.operation === 'send_cancel').map((request) => request.input.request_id);
  assert.notEqual(ids[0], ids[1], 'a fresh confirmation after busy uses a new ID');
  assert.match(screen.spot.words, /Nothing was sent\. Diligent will not send this draft again/);
  assert.equal(screen.spot.find(control), undefined);
  assert.equal(screen.spot.find('data-mail-send-check'), undefined);
  assert.equal(screen.sender.available(screen.account, 'r-1'), false);
  assert.deepEqual(await screen.cache.entries('send', screen.account), []);
  assert.deepEqual((await screen.cache.get('draft-context', screen.account, 'r-1'))?.data, reply, 'the original reply context is available after a reload');
  const copy = screen.spot.find('data-mail-send-copy');
  assert.ok(copy, 'the owner can make a new draft after cancellation');
  await copy.click();
  assert.equal(screen.copies.length, 1);
});

test('manual cancel after reload checks a claim that won and keeps the ID of a lost cancel answer', async () => {
  let status = { result: 'no_send', in_drafts: false };
  let cancels = 0;
  const screen = makeScreen(async (operation, input) => {
    if (operation === 'send_cancel') {
      if (++cancels === 1) return { result: 'unavailable' };
      status = { result: 'outcome_unknown', in_drafts: true };
      return { result: 'outcome_unknown' };
    }
    return input.draft ? status : { result: 'listed', claims: [] };
  });
  await screen.cache.put('send', screen.account, 'r-1', { name: { subject: 'Paint sample', to: 'kim@example.test', cc: '' } });
  await screen.visit();
  await screen.spot.find('data-mail-send-cancel')!.click();
  await screen.dialogs.children.at(-1)!.find('data-mail-send-confirm-cancel')!.click();
  assert.match(screen.spot.words, /could not confirm the cancellation/);
  assert.deepEqual(await screen.cache.entries('send', screen.account), ['r-1']);
  await screen.spot.find('data-mail-send-cancel')!.click();
  await screen.dialogs.children.at(-1)!.find('data-mail-send-confirm-cancel')!.click();
  const ids = screen.requests.filter((request) => request.operation === 'send_cancel').map((request) => request.input.request_id);
  assert.equal(ids[0], ids[1]);
  assert.equal(cancels, 2);
  assert.match(screen.spot.words, /The draft is still in Drafts/);
  assert.ok(screen.spot.find('data-mail-send-check'));
  assert.ok(screen.spot.find('data-mail-send-withdraw'));
  assert.equal(screen.spot.find('data-mail-send-cancel'), undefined);
  assert.equal(screen.requests.some((request) => request.operation === 'mail_send'), false);
});

test('the owner sees a checked outcome and only the actions supported by that claim', async () => {
  const cases = [
    ['sent', 'sent', /Gmail took the mail/, false, false],
    ['outcome_unknown', 'outcome_unknown', /could not tell whether this mail went/, true, false],
    ['draft_gone', 'draft_gone', /no longer in Drafts and was not found in Sent.*start a new draft/, true, false],
    ['not_sent', 'not_sent', /Gmail refused to send/, false, true],
    ['withdrawn', 'withdrawn', /Gmail deleted the draft/, false, true],
    ['draft_busy', 'no_send', /saving, discarding or sending this draft.*No send of that draft is recorded/, false, false],
    ['draft_changed', 'no_send', /draft changed since it was saved/, false, false],
    ['gone', 'no_send', /Gmail no longer has this draft/, false, false],
    ['no_recipient', 'no_send', /Add at least one address/, false, false],
    ['has_bcc', 'no_send', /has a Bcc address/, false, false],
    ['not_own_draft', 'no_send', /Gmail-form Message-ID/, false, false],
    ['not_reachable', 'no_send', /Gmail could not be reached/, false, false],
    ['needs_sign_in', 'no_send', /Sign in to Google again/, false, false],
    ['needs_wider_permission', 'no_send', /let Diligent change this mailbox/, false, false],
    ['not_sent', 'not_reachable', /could not tell whether this mail went.*Gmail could not be reached/, true, false],
  ] as const;
  for (const [raw, row, words, check, copy] of cases) {
    const screen = makeScreen(async (operation, input) => {
      if (operation === 'mail_send') return { result: raw };
      return input.draft ? { result: row } : { result: 'listed', claims: [] };
    });
    await screen.visit();
    screen.tap();
    screen.tick();
    await when(() => words.test(screen.spot.words), `${raw}/${row}`);
    assert.equal(Boolean(screen.spot.find('data-mail-send-check')), check, `${raw}/${row}`);
    assert.equal(Boolean(screen.spot.find('data-mail-send-withdraw')), ['outcome_unknown', 'draft_gone'].includes(row), `${raw}/${row}`);
    assert.equal(Boolean(screen.spot.find('data-mail-send-copy')), copy, `${raw}/${row}`);
    if (copy) {
      await screen.spot.find('data-mail-send-copy')!.click();
      assert.equal(screen.copies.length, 1);
    }
    assert.ok(screen.requests.findIndex((request) => request.operation === 'mail_send') < screen.requests.findIndex((request) => request.operation === 'send_status' && request.input.draft !== undefined));
  }
});

test('Withdraw asks before deleting and reads the claim before offering a new draft', async () => {
  let withdrawn = false;
  const screen = makeScreen(async (operation, input) => {
    if (operation === 'draft_get') return { result: 'draft', subject: 'A sample', text: 'A note', to: 'kim@example.test', cc: '' };
    if (operation === 'send_withdraw') { withdrawn = true; return { result: 'withdrawn' }; }
    return input.draft ? { result: withdrawn ? 'withdrawn' : 'outcome_unknown' } : { result: 'listed', claims: [{ draft: 'r-8' }, { draft: 'r-other-device' }] };
  });
  await screen.cache.put('send', screen.account, 'r-8', { name: { subject: 'A sample', to: 'kim@example.test', cc: '' } });
  await screen.visit();
  assert.match(screen.spot.words, /A sample · To kim@example\.test/);
  assert.match(screen.spot.words, /This device has no saved subject or recipients/);
  await screen.spot.find('data-mail-send-withdraw')!.click();
  assert.match(screen.dialogs.words, /A sample · To kim@example\.test/);
  assert.match(screen.dialogs.words, /delete this unsent draft for good/);
  assert.equal(withdrawn, false);
  await screen.dialogs.find('data-mail-send-confirm-withdraw')!.click();
  assert.match(screen.spot.words, /Gmail deleted the draft/);
  assert.deepEqual(screen.requests.map((r) => r.operation), ['send_status', 'draft_get', 'send_withdraw', 'send_status']);
  assert.ok(screen.spot.find('data-mail-send-copy'));
});

test('a send of an exact copy leaves the draft in place and offers no destructive withdrawal', async () => {
  const screen = makeScreen(async (_operation, input) => input.draft
    ? { result: 'sent', gmail_draft_kept: true }
    : { result: 'listed', claims: [{ draft: 'r-1', gmail_draft_kept: true }] });
  await screen.visit();
  assert.match(screen.spot.words, /Diligent left the Gmail draft in place/);
  assert.equal(screen.spot.find('data-mail-send-withdraw'), undefined);
  await screen.spot.find('data-mail-send-check')!.click();
  await when(() => screen.spot.words.includes('Gmail took the mail'), 'the copy settled');
  assert.match(screen.spot.words, /Gmail took the mail.*Diligent left the Gmail draft in place/);
  assert.equal(screen.spot.find('data-mail-send-withdraw'), undefined);
});

test('opening a missing draft reads its actual claim before giving a reason', async () => {
  for (const result of ['sent', 'no_send']) {
    const status = Promise.withResolvers<Reply>();
    const screen = makeScreen(async (_operation, input) => input.draft ? status.promise : { result: 'listed', claims: [] });
    await screen.visit();
    const read = screen.gone();
    await when(() => screen.requests.some(({ input }) => input.draft === 'r-1'), 'read requested');
    assert.doesNotMatch(screen.spot.words, /no longer has|Gmail took/);
    status.resolve({ result });
    await read;
    assert.match(screen.spot.words, result === 'sent' ? /Gmail took the mail/ : /Gmail no longer has this draft/);
  }
});

let install: MailSetup;
before(async () => { install = await mailSetUp({ waitMs: 20_000, fields: 'honoured' }); });
after(async () => { await install?.close(); });

async function preparedDraft() {
  const account = await install.connect(newSub());
  const saved = await install.run(you, 'draft_save', { account, kind: 'new', to: 'kim@example.test', subject: 'Paint sample', text: 'A note' });
  assert.equal(saved.result, 'saved');
  return { account, id: String(saved.draft), version: String(saved.version) };
}

function holdGmail(id: string, holdRead: boolean) {
  const atRead = Promise.withResolvers<void>();
  const releaseRead = Promise.withResolvers<void>();
  const atSend = Promise.withResolvers<void>();
  const releaseSend = Promise.withResolvers<void>();
  let reads = 0;
  let sends = 0;
  install.gmailBehaves(async (request, url) => {
    if (holdRead && request.method === 'GET' && url.pathname.endsWith(`/drafts/${id}`) && url.searchParams.get('format') === 'metadata' && ++reads === 1) {
      atRead.resolve();
      await releaseRead.promise;
    }
    if (request.method === 'POST' && url.pathname.endsWith('/drafts/send')) {
      sends += 1;
      atSend.resolve();
      await releaseSend.promise;
    }
    return 'answer' as const;
  });
  return { atRead, releaseRead, atSend, releaseSend, sends: () => sends,
    close() { releaseRead.resolve(); releaseSend.resolve(); install.gmailBehaves(() => 'answer'); } };
}

function uncertain(screen: ReturnType<typeof makeScreen>, id: string) {
  assert.match(screen.spot.words, /could not tell whether this mail went|Diligent is still trying this send/);
  assert.doesNotMatch(screen.spot.words, /No send of that draft is recorded|Open draft|Make a new draft/);
  assert.ok(screen.spot.find('data-mail-send-check'));
  assert.equal(screen.sender.available(screen.account, id), false);
}

test('an unanswered first run is still the sender after its replay sees busy and Check sees no claim yet', async () => {
  const { account, id, version } = await preparedDraft();
  const gmail = holdGmail(id, true);
  let original: Promise<Reply> | undefined;
  const results: string[] = [];
  try {
    const screen = makeScreen(async (operation, input) => {
      if (operation === 'mail_send' && !original) {
        original = install.run(you, operation, input);
        await gmail.atRead.promise;
        return { result: 'unavailable' };
      }
      const answer = await install.run(you, operation, input);
      if (input.draft) results.push(answer.result);
      return answer;
    }, undefined, account);
    await screen.visit();
    screen.tap(id, version);
    screen.tick();
    await when(() => screen.scheduled() === 15_000, 'same-ID replay and initial Check');
    assert.deepEqual(results, ['draft_busy', 'no_send']);
    assert.equal(gmail.sends(), 0);
    uncertain(screen, id);
    assert.equal((await screen.cache.get('send', account, id)).data.name.subject, 'Paint sample');
    gmail.releaseRead.resolve();
    await gmail.atSend.promise;
    uncertain(screen, id);
    gmail.releaseSend.resolve();
    assert.equal((await original!).result, 'sent');
    await screen.spot.find('data-mail-send-check')!.click();
    await when(() => screen.spot.words.includes('Gmail took the mail'), 'Check reads Gmail took it');
    assert.equal(gmail.sends(), 1);
    assert.equal((await screen.cache.entries('send', account)).length, 0);
    const calls = screen.requests.filter(({ operation }) => operation === 'mail_send');
    assert.deepEqual(calls[1]!.input, calls[0]!.input);
    screen.tick();
    assert.equal(screen.requests.filter(({ operation }) => operation === 'mail_send').length, 2);
  } finally { gmail.close(); await original; }
});

test('when the first request stops before its hold, its immediate same-ID replay sends once and shows the checked outcome', async () => {
  const { account, id, version } = await preparedDraft();
  const gmail = holdGmail(id, false);
  let attempts = 0;
  try {
    const screen = makeScreen(async (operation, input) => {
      if (operation === 'mail_send' && ++attempts === 1) return { result: 'unavailable' };
      if (operation === 'mail_send') assert.equal(screen.spot.find('data-mail-send-undo'), undefined);
      return install.run(you, operation, input);
    }, undefined, account);
    await screen.visit();
    screen.tap(id, version);
    screen.tick();
    await gmail.atSend.promise;
    uncertain(screen, id);
    gmail.releaseSend.resolve();
    await when(() => screen.spot.words.includes('Gmail took the mail'), 'replay sent and Check caught it');
    const calls = screen.requests.filter(({ operation }) => operation === 'mail_send');
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1]!.input, calls[0]!.input);
    assert.equal(gmail.sends(), 1);
  } finally { gmail.close(); }
});

test('bounded replays keep Check and the marker through a stopped run’s held row, then take over the expired hold', async () => {
  const { account, id, version } = await preparedDraft();
  const gmail = holdGmail(id, true);
  let stopped: Promise<Reply> | undefined;
  const busy: string[] = [];
  try {
    const screen = makeScreen(async (operation, input) => {
      if (operation === 'mail_send' && !stopped) {
        stopped = install.run(you, operation, input);
        await gmail.atRead.promise;
        return { result: 'unavailable' };
      }
      const answer = await install.run(you, operation, input);
      if (operation === 'mail_send') busy.push(answer.result);
      return answer;
    }, undefined, account);
    await screen.visit();
    screen.tap(id, version);
    screen.tick();
    for (const delay of [15_000, 20_000, 30_000]) {
      await when(() => screen.scheduled() === delay, `next replay at ${delay}`);
      uncertain(screen, id);
      assert.match(screen.spot.words, /Diligent is still trying this send/);
      assert.doesNotMatch(screen.spot.words, /will not be sent again by itself/);
      assert.deepEqual(await screen.cache.entries('send', account), [id]);
      assert.equal(gmail.sends(), 0);
      if (delay === 30_000) await install.database.prepare(
        'UPDATE effects_send_claims SET held_at = ? WHERE account = ? AND draft = ? AND state = ?',
      ).bind(new Date(Date.now() - 65_000).toISOString(), account, id, 'held').run();
      screen.tick();
    }
    await gmail.atSend.promise;
    assert.deepEqual(busy, ['draft_busy', 'draft_busy', 'draft_busy']);
    uncertain(screen, id);
    // Even if the first run resumes now, the replacement run owns the claim.
    gmail.releaseRead.resolve();
    await stopped;
    gmail.releaseSend.resolve();
    await when(() => screen.spot.words.includes('Gmail took the mail'), 'final replay sent');
    const calls = screen.requests.filter(({ operation }) => operation === 'mail_send');
    assert.equal(calls.length, 5);
    assert.ok(calls.every(({ input }) => input.request_id === calls[0]!.input.request_id));
    assert.equal(gmail.sends(), 1);
    assert.equal(screen.scheduled(), null);
  } finally { gmail.close(); await stopped; }
});

test('when the install is unreachable, replays end and the marker and Check survive reload and restart', async () => {
  const { account, id, version } = await preparedDraft();
  const gmail = holdGmail(id, false);
  const idb = standInIndexedDB();
  const device = () => mailCache(deviceBackend({ indexedDB: idb }, 'send-test-session'));
  const ask: Ask = async () => ({ result: 'unavailable' });
  try {
    const cache = device();
    assert.equal(await cache.claim(), true);
    const screen = makeScreen(ask, cache, account);
    await screen.visit();
    screen.tap(id, version);
    screen.tick();
    for (const delay of [15_000, 20_000, 30_000]) {
      await when(() => screen.scheduled() === delay, `bounded replay at ${delay}`);
      uncertain(screen, id);
      screen.tick();
    }
    await when(() => screen.spot.words.includes('will not be sent again by itself') && !screen.spot.words.includes('still trying'), 'replays exhausted');
    const calls = screen.requests.filter(({ operation }) => operation === 'mail_send');
    assert.equal(calls.length, 5);
    assert.ok(calls.every(({ input }) => input.request_id === calls[0]!.input.request_id));
    screen.suspend();
    for (const _ of ['reload', 'restart']) {
      const store = device();
      assert.equal(await store.claim(), true);
      const page = makeScreen(ask, store, account);
      await page.visit();
      uncertain(page, id);
      assert.deepEqual(await store.entries('send', account), [id]);
      assert.equal(page.requests.some(({ operation }) => operation === 'mail_send'), false);
      page.suspend();
    }
    assert.equal(gmail.sends(), 0);
  } finally { gmail.close(); }
});

test('a delayed replay stops on either clock running late or back, and keeps Check and the marker', async () => {
  for (const [wall, mono] of [[16_001, 15_000], [15_000, 16_001], [13_999, 15_000], [15_000, 13_999], [7_200_000, 7_200_000]] as const) {
    const screen = makeScreen(async (operation, input) => operation === 'mail_send' ? { result: 'unavailable' }
      : input.draft ? { result: 'no_send' } : { result: 'listed', claims: [] });
    await screen.visit();
    screen.tap();
    screen.tick();
    await when(() => screen.scheduled() === 15_000, 'the next replay is scheduled');
    assert.match(screen.spot.words, /Diligent is still trying this send/);
    assert.doesNotMatch(screen.spot.words, /will not be sent again by itself/);
    screen.tick(wall, mono);
    await when(() => screen.spot.words.includes('because this device was away'), 'the late replay stopped');
    assert.match(screen.spot.words, /will not be sent again by itself/);
    uncertain(screen, 'r-1');
    assert.deepEqual(await screen.cache.entries('send', screen.account), ['r-1']);
    assert.equal(screen.scheduled(), null);
    await screen.spot.find('data-mail-send-check')!.click();
    await when(() => screen.spot.words.includes('An earlier request may still finish'), 'Check explains why no claim settles nothing');
    assert.match(screen.spot.words, /because this device was away/);
    assert.equal(screen.requests.filter(({ operation }) => operation === 'mail_send').length, 2);
  }
});

test('an unanswered first request cannot trigger an immediate replay past the bounded window', async () => {
  const first = Promise.withResolvers<Reply>();
  const screen = makeScreen(async (operation) => operation === 'mail_send' ? first.promise : { result: 'listed', claims: [] });
  await screen.visit();
  screen.tap();
  screen.tick();
  await when(() => screen.requests.some(({ operation }) => operation === 'mail_send'), 'first request started');
  screen.tick(90_000, 90_000);
  first.resolve({ result: 'unavailable' });
  await when(() => screen.spot.words.includes('because the send window ended'), 'the window ended');
  uncertain(screen, 'r-1');
  assert.equal(screen.scheduled(), null);
  assert.equal(screen.requests.filter(({ operation }) => operation === 'mail_send').length, 1);
});

test('a pause after observing silence also stops the immediate replay', async () => {
  const screen = makeScreen(async (operation) => operation === 'mail_send' ? { result: 'unavailable' } : { result: 'listed', claims: [] });
  await screen.visit();
  screen.onDraw(() => {
    if (screen.spot.words.includes('still trying this send')) screen.tick(20_000, 20_000);
  });
  screen.tap();
  screen.tick();
  await when(() => screen.spot.words.includes('because this device was away'), 'the immediate replay missed its schedule');
  uncertain(screen, 'r-1');
  assert.equal(screen.scheduled(), null);
  assert.equal(screen.requests.filter(({ operation }) => operation === 'mail_send').length, 1);
});

test('suspension, signing out and disconnecting clear a pending replay timer', async () => {
  for (const action of ['suspend', 'forget', 'disconnect']) {
    const screen = makeScreen(async (operation, input) => operation === 'mail_send' ? { result: 'unavailable' }
      : input.draft ? { result: 'no_send' } : { result: 'listed', claims: [] });
    await screen.visit();
    screen.tap();
    screen.tick();
    await when(() => screen.scheduled() === 15_000, 'a pending replay');
    if (action === 'suspend') screen.suspend();
    if (action === 'forget') screen.sender.forget();
    if (action === 'disconnect') screen.sender.disconnect(screen.account);
    assert.equal(screen.scheduled(), null, action);
    screen.tick(15_000);
    await Promise.resolve();
    assert.equal(screen.requests.filter(({ operation }) => operation === 'mail_send').length, 2, action);
  }
});

test('a passing Gmail refusal during replay keeps the unanswered tap uncertain', async () => {
  for (const result of ['rate_limited', 'domain_policy']) {
    let sends = 0;
    const screen = makeScreen(async (operation, input) => operation === 'mail_send' ? { result: ++sends === 1 ? 'unavailable' : result }
      : input.draft ? { result: 'no_send' } : { result: 'listed', claims: [] });
    await screen.visit();
    screen.tap();
    screen.tick();
    await when(() => screen.scheduled() === 15_000, 'the earlier tap stays eligible for recovery');
    uncertain(screen, 'r-1');
    assert.match(screen.spot.words, /Diligent is still trying this send/);
    assert.deepEqual(await screen.cache.entries('send', screen.account), ['r-1']);
    screen.suspend();
  }
});

test('no claim after the retry window and the hold lapse cannot rule out a slow original run', async () => {
  const { account, id, version } = await preparedDraft();
  const gmail = holdGmail(id, true);
  let original: Promise<Reply> | undefined;
  try {
    const screen = makeScreen(async (operation, input) => {
      if (operation === 'mail_send' && !original) {
        original = install.run(you, operation, input);
        await gmail.atRead.promise;
        return { result: 'unavailable' };
      }
      return install.run(you, operation, input);
    }, undefined, account);
    await screen.visit();
    screen.tap(id, version);
    screen.tick();
    await when(() => screen.scheduled() === 15_000, 'the first replay found the hold busy');
    screen.tick(90_000, 90_000);
    await when(() => screen.spot.words.includes('because this device was away'), 'the delayed replay stopped');
    await install.database.prepare(
      'UPDATE effects_send_claims SET held_at = ? WHERE account = ? AND draft = ? AND state = ?',
    ).bind(new Date(Date.now() - 90_000).toISOString(), account, id, 'held').run();
    await screen.spot.find('data-mail-send-check')!.click();
    await when(() => screen.spot.words.includes('An earlier request may still finish'), 'no_send after the hold lapse still gives no assurance');
    uncertain(screen, id);
    assert.deepEqual(await screen.cache.entries('send', account), [id]);
    assert.equal(gmail.sends(), 0);
    gmail.releaseRead.resolve();
    await gmail.atSend.promise;
    assert.equal(gmail.sends(), 1);
    gmail.releaseSend.resolve();
    assert.equal((await original!).result, 'sent');
    await screen.spot.find('data-mail-send-check')!.click();
    await when(() => screen.spot.words.includes('Gmail took the mail'), 'Check sees the original completed');
    assert.equal(screen.requests.filter(({ operation }) => operation === 'mail_send').length, 2);
    assert.equal(gmail.sends(), 1);
    assert.equal(screen.scheduled(), null);
  } finally { gmail.close(); await original; }
});

test('the pretend Gmail holds one send across a page reload, and Check sees that Gmail took it', async () => {
  const account = await install.connect(newSub());
  const saved = await install.run(you, 'draft_save', { account, kind: 'new', to: 'kim@example.test', subject: 'A test note', text: 'A note' });
  assert.equal(saved.result, 'saved');
  const arrived = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const answered = Promise.withResolvers<void>();
  let sends = 0;
  install.gmailBehaves(async (request, url) => {
    if (request.method === 'POST' && url.pathname.endsWith('/drafts/send')) {
      sends += 1;
      arrived.resolve();
      await release.promise;
    }
    return 'answer' as const;
  });
  try {
    const ask: Ask = (operation, input) => install.run(you, operation, input);
    const first = makeScreen(async (operation, input) => {
      const answer = await ask(operation, input);
      if (operation === 'mail_send') answered.resolve();
      return answer;
    }, undefined, account);
    await first.visit();
    first.tap(String(saved.draft), String(saved.version));
    first.tap(String(saved.draft), String(saved.version));
    first.tick();
    await arrived.promise;
    first.suspend();
    const reloaded = makeScreen(ask, first.cache, account);
    await reloaded.visit();
    assert.match(reloaded.spot.words, /could not tell whether this mail went/);
    assert.ok(reloaded.spot.find('data-mail-send-withdraw'));
    release.resolve();
    await answered.promise;
    await reloaded.spot.find('data-mail-send-check')!.click();
    await when(() => reloaded.spot.words.includes('Gmail took the mail'), 'Check reads the settled claim');
    assert.match(reloaded.spot.words, /Gmail took the mail/);
    assert.equal(reloaded.requests.some((request) => request.operation === 'mail_send'), false);
    assert.equal(sends, 1);
  } finally { release.resolve(); install.gmailBehaves(() => 'answer'); }
});

function sendSites(source: string): number[] {
  const nodes: Node[] = [];
  function collect(value: unknown) {
    if (value === null || typeof value !== 'object') return;
    if (Array.isArray(value)) { value.forEach(collect); return; }
    if ('type' in value && typeof value.type === 'string') nodes.push(value as Node);
    Object.values(value).forEach(collect);
  }
  collect(parse(source, { sourceType: 'unambiguous' }));
  const names = new Map(nodes.flatMap((node) =>
    node.type === 'VariableDeclarator' && node.id.type === 'Identifier' && node.init ? [[node.id.name, node.init] as const] : []));
  function string(node: Node | null | undefined, seen = new Set<Node>()): string | undefined {
    if (!node || seen.has(node)) return;
    const next = new Set([...seen, node]);
    if (node.type === 'StringLiteral') return node.value;
    if (node.type === 'Identifier') return string(names.get(node.name), next);
    if (node.type === 'BinaryExpression' && node.operator === '+') {
      const left = string(node.left, next), right = string(node.right, next);
      if (left !== undefined && right !== undefined) return left + right;
    }
    if (node.type === 'TemplateLiteral') {
      const parts = node.expressions.map((part) => string(part, next));
      if (parts.every((part) => part !== undefined)) return node.quasis.map((part, index) => (part.value.cooked ?? '') + (parts[index] ?? '')).join('');
    }
    if (node.type === 'CallExpression' && node.callee.type === 'MemberExpression' && !node.callee.computed &&
      node.callee.property.type === 'Identifier' && node.callee.property.name === 'join') {
      const array = node.callee.object.type === 'Identifier' ? names.get(node.callee.object.name) : node.callee.object;
      if (array?.type !== 'ArrayExpression') return;
      const parts = array.elements.map((part) => string(part, next));
      const separator = node.arguments.length ? string(node.arguments[0], next) : ',';
      if (separator !== undefined && parts.every((part) => part !== undefined)) return parts.join(separator);
    }
  }
  return nodes.flatMap((node) => (node.type === 'CallExpression' || node.type === 'OptionalCallExpression') &&
    node.arguments.some((arg) => ['mail_send', '/api/mail_send'].includes(string(arg) ?? '')) ? [node.start ?? -1] : []);
}

test('the source check counts repeated calls, joined parts and constants', () => {
  assert.equal(sendSites("const action = 'mail_' + 'send'; call(action); call(['mail', 'send'].join('_'));").length, 2);
  assert.equal(sendSites("const parts = ['mail', 'send']; fetch('/api/' + parts.join('_'));").length, 1);
  assert.equal(sendSites("call('mail_send'); call('mail_send');").length, 2);
});

test('the only page call site for Send is inside the Undo expiry started by a tap', () => {
  const folder = path.resolve(import.meta.dirname, '../public');
  const uses = globSync(['**/*.js', '**/*.mjs'], { cwd: folder }).flatMap((file) => {
    const source = readFileSync(path.join(folder, file), 'utf8');
    return sendSites(source).map(() => file);
  });
  assert.deepEqual(uses, ['mail-send.js']);
  const source = readFileSync(path.join(folder, 'mail-send.js'), 'utf8');
  assert.match(source, /function start\([\s\S]*?ticket\.timer = clock\.set\(\(\) => void finishSend\(ticket\)\.finally\(\(\) => \{[\s\S]*?release\?\.\(\);\s*\}\), UNDO_MS\)/);
  assert.equal([...source.matchAll(/finishSend\(/g)].length, 2);
  assert.match(source, /async function finishSend\(ticket\)\s*\{\s*if \(wait !== ticket\) return;[\s\S]*?call\('mail_send', ticket\.input\)/);
});
