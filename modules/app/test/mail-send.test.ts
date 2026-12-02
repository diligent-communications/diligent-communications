import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { mailSetUp, newSub, you } from '../../sources/test/helpers/mail-install.ts';
import type { MailSetup } from '../../sources/test/helpers/mail-install.ts';

const script = (name: string) => import(pathToFileURL(path.resolve(import.meta.dirname, '../public', name)).href);
const { mailSender } = await script('mail-send.js');
const { mailCache, memoryBackend } = await script('mail.js');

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
  let valid = true;
  let hidden = 0;
  let restored = 0;
  const area = { account, cache, valid: () => valid, visible: () => valid };
  const words = { subject: 'Paint sample', text: 'At the desk', to: 'kim@example.test', cc: '' };
  const copies: unknown[] = [];
  const sender = mailSender({
    el: (_tag: string, attrs: Record<string, unknown>, ...children: Part[]) => new Part(attrs, ...children),
    call: async (operation: string, input: Input) => { requests.push({ operation, input }); return ask(operation, input); },
    host: () => spot, reopen: () => undefined, copy: (_entry: unknown, values: unknown) => copies.push(values),
    updated: () => undefined, changed: () => undefined, dialogHost: () => dialogs,
    clock: { wall: () => wall, mono: () => mono, set: (callback: () => void, ms: number) => { assert.equal(ms, 10_000); next = callback; return 1; }, clear: () => { next = undefined; } },
  });
  return {
    sender, spot, requests, copies, dialogs, cache, account,
    visit: () => sender.visit(area, 'drafts'),
    open: (id = 'r-1') => sender.checkOpenedDraft(area, id, words),
    tap(id = 'r-1', version = 'version-1') { sender.start({ area, id, version, values: words }, () => { restored += 1; }, () => { hidden += 1; }); },
    tick(w = 10_000, m = w) { wall += w; mono += m; const run = next; next = undefined; run?.(); },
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
  for (const ending of ['undo', 'pagehide', 'late wall', 'late monotonic', 'stopped monotonic']) {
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
    else screen.tick();
    if (ending.includes('late') || ending === 'stopped monotonic') assert.match(screen.spot.words, /wait ended late\. Nothing was sent/);
    assert.equal(screen.counts().restored, ending === 'undo' ? 1 : 0);
    assert.equal(screen.requests.some((request) => request.operation === 'mail_send'), false, ending);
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

test('the owner sees a checked outcome and only the actions supported by that claim', async () => {
  const cases = [
    ['sent', 'sent', /Gmail took the mail/, false, false],
    ['outcome_unknown', 'outcome_unknown', /could not tell whether this mail went/, true, false],
    ['draft_gone', 'draft_gone', /no longer in Drafts and was not found in Sent/, true, false],
    ['not_sent', 'not_sent', /Gmail refused to send/, false, true],
    ['withdrawn', 'withdrawn', /Gmail deleted the draft/, false, true],
    ['draft_busy', 'no_send', /saving, discarding or sending this draft.*No send of that draft is recorded/, false, false],
    ['draft_changed', 'no_send', /draft changed since it was saved/, false, false],
    ['gone', 'no_send', /Gmail no longer has this draft/, false, false],
    ['no_recipient', 'no_send', /Add at least one address/, false, false],
    ['has_bcc', 'no_send', /has a Bcc address/, false, false],
    ['not_own_draft', 'no_send', /only drafts it wrote/, false, false],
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
    assert.equal(Boolean(screen.spot.find('data-mail-send-withdraw')), check, `${raw}/${row}`);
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
    return input.draft ? { result: withdrawn ? 'withdrawn' : 'outcome_unknown' } : { result: 'listed', claims: [{ draft: 'r-8' }] };
  });
  await screen.visit();
  await screen.spot.find('data-mail-send-withdraw')!.click();
  assert.match(screen.dialogs.words, /delete this unsent draft for good/);
  assert.equal(withdrawn, false);
  await screen.dialogs.find('data-mail-send-confirm-withdraw')!.click();
  assert.match(screen.spot.words, /Gmail deleted the draft/);
  assert.deepEqual(screen.requests.map((r) => r.operation), ['send_status', 'draft_get', 'send_withdraw', 'send_status']);
  assert.ok(screen.spot.find('data-mail-send-copy'));
});

let install: MailSetup;
before(async () => { install = await mailSetUp({ waitMs: 20_000, fields: 'honoured' }); });
after(async () => { await install?.close(); });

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

test('the only page call to send is inside the Undo expiry started by a tap', () => {
  const folder = path.resolve(import.meta.dirname, '../public');
  const uses = globSync('*.js', { cwd: folder }).flatMap((file) => {
    const source = readFileSync(path.join(folder, file), 'utf8');
    return source.match(/['"]mail_send['"]/g)?.map(() => file) ?? [];
  });
  assert.deepEqual(uses, ['mail-send.js']);
  const source = readFileSync(path.join(folder, 'mail-send.js'), 'utf8');
  assert.match(source, /function start\([\s\S]*?clock\.set\(\(\) => void finishSend\(ticket\), UNDO_MS\)/);
  assert.equal([...source.matchAll(/finishSend\(/g)].length, 2);
  assert.match(source, /async function finishSend\(ticket\)\s*\{\s*if \(wait !== ticket\) return;[\s\S]*?call\('mail_send', ticket\.input\)/);
});
