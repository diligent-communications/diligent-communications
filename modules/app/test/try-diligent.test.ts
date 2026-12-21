import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { URL } from 'node:url';
import type { Account } from '../../../contracts/account.ts';
import type { Matter } from '../../../contracts/matter.ts';
import { pretendFileBytes } from '../../connections/test/helpers/pretend-gmail.ts';
import { agentConnection, screen } from '../../host/test/helpers/ways.ts';
import { northbank } from './fixtures/northbank.ts';
import { openPage } from './helpers/stand-in-page.ts';
import { startNorthbank } from './try-diligent.ts';

test('Back to Search restores the exact matter link unless focus moved while results loaded', async (t) => {
  const { install, password, matters } = await startNorthbank();
  t.after(() => install.close());
  const owner = screen(install);
  assert.equal((await owner.call('sign_in', { password })).result, 'signed_in');
  const matter = matters.get('pour')!;
  const search = '#/search?words=Northbank';
  const detail = `#/matter/${matter}`;
  const page = await openPage({
    html: await readFile(new URL('../public/index.html', import.meta.url), 'utf8'),
    hash: search,
    origin: install.origin,
    script: new URL('../public/app.js', import.meta.url),
    headers: () => ({
      origin: install.origin,
      'sec-fetch-site': 'same-origin',
      cookie: Array.from(owner.cookies, ([name, value]) => `${name}=${value}`).join('; '),
    }),
    media: (query) => ['(min-width: 1000px)', '(min-width: 1024px)', '(min-width: 1152px)'].includes(query),
  });
  t.after(() => page.close());
  const link = () => page.document.querySelector(`[data-found] a[href="${detail}"]`);
  const query = page.document.querySelector('[id="search-words"]')!;
  async function openMatter() {
    await page.until(() => link() !== null, 'the exact Search result');
    const opening = link()!;
    opening.focus();
    await opening.fire('click');
    page.go(detail);
    await page.until(() => page.document.querySelector('[data-panel-matter]')?.getAttribute('data-shows') === matter, 'the selected matter');
  }

  await openMatter();
  page.go(search);
  await page.until(() => link() !== null, 'the rebuilt Search result');
  assert.equal(query.value, 'Northbank');
  assert.equal(page.document.activeElement, link(), 'Back focuses the exact Search result');

  await openMatter();
  const pending = page.hold('matter_search', 10_000);
  try {
    page.go(search);
    await pending.reached;
    query.focus();
  } finally {
    pending.release();
  }
  await page.until(() => link() !== null, 'the delayed Search result');
  assert.equal(page.document.activeElement, query, 'a late result leaves the newer focus in place');
  assert.deepEqual(page.failures, []);
});

test('the Northbank sample keeps three readable sources on one follow-up and supports the Waiting exercise', async (t) => {
  const { install, password, matters } = await startNorthbank();
  t.after(() => install.close());
  const visitor = screen(install);
  const matter = matters.get('pour')!;
  assert.ok(matter);
  assert.equal((await visitor.call('matter_get', { matter })).result, 'not_signed_in');
  assert.equal((await visitor.call('sign_in', { password })).result, 'signed_in');

  async function titles(show: 'brief' | 'waiting') {
    const result = await visitor.call('brief_list', { show });
    assert.equal(result.result, 'brief');
    return (result.groups as { matters: Matter[] }[]).flatMap((one) => one.matters.map((row) => row.title)).sort();
  }
  const all = Object.values(northbank.matters).map((one) => one.title).sort();
  assert.deepEqual(await titles('brief'), all);
  assert.deepEqual(await titles('waiting'), []);

  const gathered = await visitor.call('matter_get', { matter });
  const details = gathered.matter as Matter;
  const messages = gathered.messages as { sender: string; quote: string; message: string }[];
  assert.equal(details.next_action, northbank.matters.pour.next_action);
  assert.equal(details.notes, '');
  const [dispatch] = northbank.mail;
  const { text, voicemail } = northbank;
  assert.deepEqual(messages.map((one) => [one.sender, one.quote]).sort(),
    [dispatch, text, voicemail].map((one) => [one.sender, one.quote]).sort());

  const accounts = (await visitor.call('account_list')).accounts as Account[];
  assert.equal(accounts.length, 1);
  assert.equal(accounts[0]!.state, 'connected');
  const capture = await visitor.call('capture_status');
  assert.equal(capture.result, 'status');
  assert.deepEqual((capture.lines as { state: string }[]).map((one) => one.state), ['fresh']);
  const email = await visitor.call('thread_get', { account: accounts[0]!.id, thread: dispatch.id });
  assert.equal(email.result, 'thread');
  assert.ok(JSON.stringify(email).includes(dispatch.body));
  for (const { message } of messages) {
    const denied = await screen(install).call('source_open', { message });
    assert.equal(denied.result, 'not_signed_in');
    assert.equal(denied.address, undefined);
  }

  const hash = `#/matter/${matter}`;
  const notes = 'Backup plan: keep the crew and pump until noon, pending dispatch and inspection clearance.';
  const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
  for (const wide of [true, false]) {
    const page = await openPage({
      html, hash, origin: install.origin, script: new URL('../public/app.js', import.meta.url),
      headers: () => ({
        origin: install.origin,
        'sec-fetch-site': 'same-origin',
        cookie: Array.from(visitor.cookies, ([name, value]) => `${name}=${value}`).join('; '),
      }),
      media: (query) => ['(min-width: 1000px)', '(min-width: 1024px)', '(min-width: 1152px)'].includes(query) ? wide : query === '(max-width: 600px)' && !wide,
    });
    try {
      // The Calls screen uses HTMLFormControlsCollection.namedItem.
      const callsForm = page.document.querySelector('[data-calls-form]')!;
      const controls = callsForm.elements;
      Object.defineProperty(callsForm, 'elements', { value: Object.assign(controls, {
        namedItem: (name: string) => controls.find((control) => control.name === name) ?? null,
      }) });
      const button = (sender: string) => page.document.querySelector(`button[aria-label="Source: message from ${sender}"]`);
      await page.until(() => button(dispatch.sender) !== null, 'the pour’s Source buttons');
      const dispatchPlace = button(dispatch.sender)!.closest('[data-message-source]')!.getAttribute('data-message-source');
      await button(dispatch.sender)!.fire('click');
      const inline = page.document.querySelector(`[data-message-source="${dispatchPlace}"]`)!;
      assert.equal(inline.querySelector('[role="status"]')!.textContent, `${dispatch.subject}. ${dispatch.body}`);
      assert.equal(inline.querySelector('a'), null, 'the complete sample email stays in the matter');

      for (const [source, label, route] of [[text, 'Open in Texts', '#/texts/'], [voicemail, 'Open in Calls', '#/calls/']] as const) {
        const choose = button(source.sender)!;
        const link = choose.closest('[data-message-source]')!.getAttribute('data-message-source');
        await choose.fire('click');
        const open = page.document.querySelector(`[data-message-source="${link}"] a`)!;
        assert.equal(open.textContent, label);
        const destination = new URL(open.getAttribute('href')!, install.origin);
        const message = messages.find((one) => one.sender === source.sender)!.message;
        assert.equal(destination.origin, install.origin);
        if (source === voicemail) {
          assert.equal(destination.hash, `${route}${message}?revision=1`, 'the link opens the checked voicemail revision');
        } else {
          assert.ok(destination.hash.startsWith(route) && destination.hash.endsWith(`/${message}`), 'the link opens this original on the local install');
        }
        page.go(destination.hash);
        await page.until(() => page.document.textContent.includes(source.body), `the full source from ${source.sender}`);
        page.go(hash);
        await page.until(() => button(source.sender) !== null, 'the same matter after going back');
      }
      assert.deepEqual(page.requests.filter((one) => one.operation === 'source_open').map((one) => one.input),
        [dispatch, text, voicemail].map(({ sender }) => ({ message: messages.find((one) => one.sender === sender)!.message })));

      if (!wide) {
        const choose = async (state: 'waiting' | 'open') => {
          await page.document.querySelector('button[aria-label="More for this matter"]')!.fire('click');
          const menu = page.document.querySelector('[id="more"]')!;
          const item = menu.querySelector(`[data-more="${state}"]`)!;
          assert.equal(item.textContent, state === 'waiting' ? 'Mark waiting' : 'Back on the Brief');
          await menu.fire('click', { target: item });
        };
        await page.document.querySelector('button[aria-label="Edit notes"]')!.fire('click');
        const input = page.document.querySelector('textarea[aria-label="Notes"]')!;
        input.value = notes;
        await input.fire('input');
        await input.closest('form')!.fire('submit');
        await page.until(() => page.document.textContent.includes(notes), 'the saved note');
        await choose('waiting');
        await page.until(() => page.document.querySelector('[data-notice-text]')!.textContent.startsWith('Marked waiting:'), 'the Waiting confirmation');
        page.go(page.document.querySelector('[data-nav="waiting"]')!.getAttribute('href')!);
        const waitingRow = () => page.document.querySelectorAll('[data-fallback] a.row-title')
          .find((row) => row.textContent === northbank.matters.pour.title);
        await page.until(() => waitingRow() !== undefined, 'the pour in Waiting');
        page.go(waitingRow()!.getAttribute('href')!);
        await page.until(() => button(dispatch.sender) !== null, 'the pour reopened from Waiting');
        assert.ok(page.document.textContent.includes(notes));
        await choose('open');
        await page.until(() => page.document.querySelector('[data-notice-text]')!.textContent.startsWith('Back on the Brief:'), 'the open confirmation');
      }
      assert.deepEqual(page.failures, []);
    } finally {
      await page.close();
    }
  }

  assert.deepEqual(await titles('brief'), all);
  assert.deepEqual(await titles('waiting'), []);
  assert.equal(((await visitor.call('matter_get', { matter })).matter as Matter).notes, notes);
});

test('a fresh Northbank launch starts with the pour open and blank Notes', async (t) => {
  const { install, password, matters } = await startNorthbank();
  t.after(() => install.close());
  const visitor = screen(install);
  assert.equal((await visitor.call('sign_in', { password })).result, 'signed_in');
  const { matter } = await visitor.call('matter_get', { matter: matters.get('pour')! });
  assert.deepEqual([(matter as Matter).state, (matter as Matter).notes], ['open', '']);
});

test('Northbank saves a fictional threaded reply to the exact Brief email', async (t) => {
  const { install, password, matters } = await startNorthbank();
  t.after(() => install.close());
  const visitor = screen(install);
  assert.equal((await visitor.call('sign_in', { password })).result, 'signed_in');

  const matter = matters.get('pour')!;
  const read = await visitor.call('matter_get', { matter });
  assert.equal(read.result, 'matter');
  const [dispatch] = northbank.mail;
  const messages = read.messages as { sender: string; link: string; message: string }[];
  const message = messages.find((one) => one.sender === dispatch.sender);
  assert.ok(message);
  const context = await visitor.call('reply_context', {
    matter, version: (read.matter as Matter).version, link: message.link, source: message.message,
  });
  assert.equal(context.result, 'mail_parent');
  assert.equal(context.thread, dispatch.id);
  assert.equal(context.parent, dispatch.id);

  const words = 'Please hold the fictional 10:00 slot.';
  const saved = await visitor.call('draft_save', {
    account: context.account, thread: context.thread, message: context.parent, kind: 'reply',
    to: dispatch.address, text: words, guard_reply: 'guard', request_id: crypto.randomUUID(),
  });
  assert.equal(saved.result, 'saved', saved.description);
  assert.equal(saved.joined, true);
  const reopened = await visitor.call('draft_get', {
    account: context.account, draft: saved.draft, thread: context.thread, parent: context.parent,
  });
  assert.equal(reopened.result, 'draft');
  assert.deepEqual([reopened.draft, reopened.thread, reopened.text], [saved.draft, dispatch.id, words]);
  const otherParent = await visitor.call('draft_get', {
    account: context.account, draft: saved.draft, thread: context.thread, parent: northbank.mail[1].id,
  });
  assert.equal(otherParent.result, 'draft_parent_changed');
});

test('Northbank lets the owner grant and revoke access to its exact Mail attachment', async (t) => {
  const { install, password } = await startNorthbank();
  t.after(() => install.close());
  const owner = screen(install);
  assert.equal((await owner.call('sign_in', { password })).result, 'signed_in');

  const listed = await owner.call('account_list');
  assert.equal(listed.result, 'listed');
  const mailbox = (listed.accounts as Account[]).find((entry) => entry.state === 'connected');
  assert.ok(mailbox);
  const [dispatch] = northbank.mail;
  const thread = await owner.call('thread_get', { account: mailbox.id, thread: dispatch.id });
  assert.equal(thread.result, 'thread');
  const messages = thread.messages as { id: string; attachments: { part: string; type: string }[] }[];
  const message = messages.find(({ id }) => id === dispatch.id);
  const file = message?.attachments.find(({ type }) => type === 'application/pdf');
  assert.ok(file);

  const made = await owner.call('agent_create', { name: 'Northbank attachment reader', level: 'prepare' });
  assert.equal(made.result, 'created');
  const agent = made.agent as { id: string };
  const allowed = await owner.call('attachment_allow', {
    account: mailbox.id, message: dispatch.id, part: file.part, agent: agent.id,
    expires_at: new Date(Date.now() + 60_000).toISOString(),
  });
  assert.equal(allowed.result, 'allowed', allowed.description);
  const grant = allowed.permission as { id: string; revision: string };
  const bytes = pretendFileBytes(dispatch.id);
  const revision = createHash('sha256').update(bytes).digest('hex');
  assert.equal(grant.revision, revision);

  const reader = await agentConnection(install, String(made.token));
  try {
    const input = { permission: grant.id };
    const original = await reader.call('attachment_read_allowed', input);
    assert.equal(original.result, 'original');
    assert.equal(original.revision, revision);
    assert.ok(Buffer.from(String(original.data), 'base64url').equals(bytes));
    assert.equal((await owner.call('attachment_revoke', input)).result, 'revoked');
    const refused = await reader.call('attachment_read_allowed', input);
    assert.equal(refused.result, 'not_allowed');
    assert.equal(refused.data, undefined);
  } finally {
    await reader.close();
  }
});
