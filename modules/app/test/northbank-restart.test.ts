import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import type { ActivityEntry } from '../../../contracts/activity.ts';
import type { Matter } from '../../../contracts/matter.ts';
import { isAnswer } from '../../../contracts/operation.ts';
import { SMS_PICKUP_WINDOW_MS } from '../../../contracts/sms-send.ts';
import type { SmsStatus } from '../../../contracts/sms-send.ts';
import { REQUEST_WAIT_MS } from '../../connections/src/google.ts';
import type { PretendGmail } from '../../connections/test/helpers/pretend-gmail.ts';
import { newFolder, REPOSITORY, sendHere } from '../../host/test/helpers/local-install.ts';
import { agentConnection, commandLine, post, screen } from '../../host/test/helpers/ways.ts';
import type { Way } from '../../host/test/helpers/ways.ts';
import { SIMULATED_PHONE_PATH } from '../../host/test/helpers/assembly-sms.ts';
import { northbank, northbankMissingSource } from './fixtures/northbank.ts';
import { standInIndexedDB } from './helpers/stand-in-indexeddb.ts';
import { openPage } from './helpers/stand-in-page.ts';
import { standInWebLocks } from './helpers/stand-in-web-locks.ts';

const launcher = 'modules/app/test/helpers/northbank-engineering-entry.ts';
const publicFolder = path.join(REPOSITORY, 'modules/app/public');

function launch(t: TestContext, folder: string, ...args: string[]) {
  const child = spawn(process.execPath, [launcher, ...args], {
    cwd: REPOSITORY, env: { ...process.env, TEMP: folder, TMP: folder, TMPDIR: folder },
    stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
  });
  const started = Promise.withResolvers<{ phase: string; expiry: string; origin: string; password: string; revision: string }>();
  const finished = Promise.withResolvers<{ code: number | null; signal: NodeJS.Signals | null }>();
  let output = '';
  let errors = '';
  const redacted = () => output.replace(/^northbank-[0-9a-f-]+\r?$/gm, '[sample password omitted]');
  child.stdout.on('data', (data: Buffer) => {
    output += data.toString();
    const banner = /^(New|Reopened) workspace\. Expires (\S+)\.\r?\nOpen (http:\/\/127\.0\.0\.1:\d+)\/\r?\n[^\r\n]+\r?\n([^\r\n]+)\r?\n/m.exec(output);
    const revision = /^Revision (.*)\r?$/m.exec(output)?.[1]?.trim();
    if (banner && revision && output.includes('Reopen from this checkout')) {
      const [, phase, expiry, origin, password] = banner;
      started.resolve({ phase: phase!, expiry: expiry!, origin: origin!, password: password!, revision });
    }
  });
  child.stderr.on('data', (data: Buffer) => { errors += data.toString(); });
  child.stdin.on('error', () => {});
  child.on('error', (error) => started.reject(error));
  child.on('close', (code, signal) => {
    started.reject(new Error(`Northbank exited before its banner (${code ?? signal}).\nstdout:\n${redacted()}\nstderr:\n${errors}`));
    finished.resolve({ code, signal });
  });
  // A deliberately refused launch never produces a startup banner.
  void started.promise.catch(() => {});
  async function stop() {
    if (!child.stdin.destroyed && !child.stdin.writableEnded) child.stdin.end('\n');
    return finished.promise;
  }
  t.after(stop);
  return { ready: started.promise, finished: finished.promise, stop, redacted, pid: child.pid };
}

function at(origin: string) {
  return { origin, fetch: (target: string, init?: RequestInit) => sendHere(new URL(target, origin), init) };
}

function retainedFile(folder: string, table: string) {
  for (const entry of readdirSync(folder, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.sqlite') || !entry.parentPath.split(path.sep).includes('d1')) continue;
    const file = path.join(entry.parentPath, entry.name);
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      if (db.prepare('SELECT name FROM sqlite_schema WHERE name = ?').get(table)) return file;
    } finally {
      db.close();
    }
  }
  throw new Error(`No local sample database has ${table}.`);
}

function radioReceipts(file: string) {
  const radio = new DatabaseSync(file, { readOnly: true });
  try {
    return radio.prepare('SELECT intent, attempt, phone FROM assembly_sms_radio').all().map((row) => ({ ...row }));
  } finally {
    radio.close();
  }
}

function githubRequests(file: string) {
  const provider = new DatabaseSync(file, { readOnly: true });
  try {
    return provider.prepare('SELECT operation, payload FROM northbank_github_requests ORDER BY id').all();
  } finally {
    provider.close();
  }
}

async function checkedOriginal(owner: Way, matter: Matter) {
  const [dispatch] = northbank.mail;
  const detail = await owner.call('matter_get', { matter: matter.id });
  assert.equal(detail.result, 'matter', detail.description);
  const message = (detail.messages as { sender: string; link: string; message: string }[])
    .find(({ sender }) => sender === dispatch.sender);
  assert.ok(message);
  const source = await owner.call('source_open', { message: message.message });
  assert.equal(source.result, 'offline_copy');
  assert.equal(source.description, `${dispatch.subject}. ${dispatch.body}`);
  const context = await owner.call('reply_context', {
    matter: matter.id, version: (detail.matter as Matter).version, link: message.link, source: message.message,
  });
  assert.deepEqual([context.result, context.thread, context.parent], ['mail_parent', dispatch.id, dispatch.id]);
  const thread = await owner.call('thread_get', { account: context.account, thread: context.thread, open: context.parent });
  assert.equal(thread.result, 'thread');
  const original = (thread.messages as { id: string; text: string }[]).find(({ id }) => id === context.parent);
  assert.equal(original?.text, dispatch.body);
  return { link: message.link, message: message.message, account: context.account, thread: context.thread, original: context.parent };
}

function issueIdentity(issue: Awaited<ReturnType<Way['call']>>) {
  assert.equal(issue.result, 'issue_read', issue.description);
  assert.deepEqual([issue.issue_id, issue.number, issue.state], [northbank.issue.id, northbank.issue.number, 'open']);
  return { id: issue.issue_id, number: issue.number, state: issue.state, details: issue.details, comments: issue.comments };
}

async function mountedCustomer(install: ReturnType<typeof at>, owner: ReturnType<typeof screen>, matter: string, notes: string,
  { missingOriginal = false, width = 390 } = {}) {
  const shell = await install.fetch('/');
  assert.equal(shell.status, 200);
  const html = await shell.text();
  for (const asset of ['app.js', 'contacts.js', 'mail-write.js']) {
    const response = await install.fetch(`/${asset}`);
    assert.equal(response.status, 200);
    assert.equal(await response.text(), readFileSync(path.join(publicFolder, asset), 'utf8'), `mounted ${asset}`);
  }
  const page = await openPage({
    html, script: pathToFileURL(path.join(publicFolder, 'app.js')), hash: '#/contacts', origin: install.origin,
    media: (query) => matchesWidth(query, width),
    headers: () => ({
      origin: install.origin, 'sec-fetch-site': 'same-origin',
      cookie: Array.from(owner.cookies, ([name, value]) => `${name}=${value}`).join('; '),
    }),
  });
  const q = (selector: string) => {
    const node = page.document.querySelector(selector);
    assert.ok(node, selector);
    return node;
  };
  const query = async (words: string) => {
    q('[data-contacts-query]').value = words;
    await q('[data-contacts-search]').fire('submit');
  };
  const rows = () => page.document.querySelectorAll('[data-contact-row]');
  const history = () => page.document.querySelectorAll('[data-history-row]');
  const findHistory = (words: string) => history().find((row) => row.textContent.includes(words));

  try {
    await page.until(() => rows().length === 2, 'the saved directory');
    await query(northbank.contact.name.toUpperCase());
    await page.until(() => rows().length === 2, 'two distinct results for the same name');
    const contact = rows().find((row) => row.textContent.includes(northbank.contact.email));
    const other = rows().find((row) => row.textContent.includes(northbank.contact.sameNameEmail));
    assert.ok(contact && other);
    const contactHref = contact.getAttribute('href')!;
    const otherHref = other.getAttribute('href')!;
    assert.notEqual(contactHref, otherHref);
    page.go(otherHref);
    await page.until(() => q('[data-contact-state]').textContent.includes('No currently linked history'), 'unlinked same-name contact');
    page.go('#/contacts');
    await page.until(() => !q('[data-contacts-list]').hidden, 'directory return');
    await query(northbank.contact.email);
    await page.until(() => rows().length === 1, 'exact saved email');
    assert.equal(rows()[0]!.getAttribute('href'), contactHref);

    const person = contactHref.split('/').at(-1)!;
    let historyAnswer: Record<string, unknown> | undefined;
    page.rewrite('person_history', (answer) => { historyAnswer = answer; return answer; }, { when: (input) => input.person === person });
    page.go(contactHref);
    await page.until(() => findHistory('Voicemail') !== undefined, 'the linked contact voicemail');
    assert.equal(historyAnswer?.result, 'listed');
    assert.ok(!JSON.stringify(historyAnswer).includes(notes));
    assert.ok(!q('[data-contact-detail]').textContent.includes(notes));
    const missing = history().filter((row) => row.getAttribute('data-history-row')?.startsWith(`${matter}:${northbankMissingSource.message}:`));
    assert.equal(missing.length, Number(missingOriginal));
    if (missingOriginal) {
      assert.match(missing[0]!.textContent, /Original record could not be found\./);
      assert.equal(missing[0]!.querySelector('button'), null);
      assert.equal(missing[0]!.querySelector('a[data-contact-focus="original"]'), null);
      assert.equal(missing[0]!.querySelector('.contacts-matter-link')?.getAttribute('href'), `#/matter/${matter}`);
    }

    const voicemail = findHistory('Voicemail')!;
    assert.equal(voicemail.querySelector('.contacts-matter-link')?.getAttribute('href'), `#/matter/${matter}`);
    await voicemail.querySelector('button')!.fire('click');
    const originalLink = () => voicemail.querySelector('a[data-contact-focus="original"]');
    await page.until(() => originalLink() !== null, 'checked Contacts original');
    const href = originalLink()!.getAttribute('href')!;
    const checked = /^#\/calls\/([a-z0-9]+)\?revision=1$/.exec(href);
    assert.ok(checked);
    const message = checked[1]!;
    assert.ok(voicemail.getAttribute('data-history-row')?.startsWith(`${matter}:${message}:`));
    page.go(href);
    await page.until(() => q('[data-view="calls"]').querySelector('.calls-transcript')?.textContent === northbank.voicemail.body, 'the exact checked transcript');
    assert.deepEqual(page.requests.findLast(({ operation }) => operation === 'call_get')?.input, { message, revision: 1 });

    const readIssue = async (launchIssue: () => Promise<void>) => {
      let found: ReturnType<typeof issueIdentity> | undefined;
      page.rewrite('github_issue_read', (answer) => {
        found = issueIdentity(answer as Awaited<ReturnType<Way['call']>>);
        return answer;
      }, { when: (input) => input.matter === matter });
      await launchIssue();
      await page.until(() => found !== undefined && q('[data-github-sync]').textContent.includes('Open on GitHub'), 'the exact linked issue');
      assert.equal(q('[data-github-status] a').textContent, `GitHub issue #${northbank.issue.number}`);
      assert.ok(!q('[id="github-issue"]').textContent.includes(notes));
      await q('[data-github-close]').fire('click');
      return found!;
    };

    page.go(contactHref);
    await page.until(() => findHistory('Voicemail') !== undefined, 'back at the contact');
    const toMatter = findHistory('Voicemail')!.querySelector('.contacts-matter-link')!;
    await toMatter.fire('click');
    page.go(toMatter.getAttribute('href')!);
    const box = matchesWidth('(min-width: 1152px)', width) ? '[data-panel-matter]' : '[data-matter]';
    await page.until(() => q(box).getAttribute('data-shows') === matter &&
      q(box).querySelector('[data-more-anchor]') !== null, 'the linked matter in the Brief shell');
    if (box === '[data-matter]') assert.equal(q('[data-matter-back]').getAttribute('href'), contactHref);
    assert.ok(q(box).textContent.includes(notes));
    const detail = await owner.call('matter_get', { matter });
    const messages = detail.messages as { link: string; message: string }[];
    assert.equal(messages.length, missingOriginal ? 4 : 3);
    const absent = messages.filter((row) => row.message === northbankMissingSource.message);
    assert.equal(absent.length, Number(missingOriginal));
    if (missingOriginal) {
      assert.equal(absent[0]!.link, northbankMissingSource.link);
      assert.ok(q(box).textContent.includes(northbankMissingSource.quote));
      const unavailable = () => q(`${box} [data-message-source="${northbankMissingSource.link}"]`);
      assert.equal(unavailable().querySelector('a'), null);
      await unavailable().querySelector('button')!.fire('click');
      await page.until(() => unavailable().textContent.includes('The record of where this message came from could not be found.'),
        'Brief reports the missing source');
      assert.equal(unavailable().querySelector('a'), null);
    }
    const source = messages.find((row) => row.message === message);
    assert.ok(source);
    const space = () => q(`${box} [data-message-source="${source.link}"]`);
    await space().querySelector('button')!.fire('click');
    await page.until(() => space().querySelector(`a[href="${href}"]`) !== null, 'the same checked Brief original');
    const openedSources = missingOriginal ? [{ message }, { message: northbankMissingSource.message }, { message }] : [{ message }, { message }];
    assert.deepEqual(page.requests.filter(({ operation }) => operation === 'source_open').map(({ input }) => input), openedSources);
    const fromContact = await readIssue(async () => {
      await q(`${box} [data-more-anchor]`).fire('click');
      await q('[id="more"]').fire('click', { target: q('[data-more="github"]') });
    });
    page.go(space().querySelector('a')!.getAttribute('href')!);
    await page.until(() => q('[data-view="calls"]').querySelector('.calls-transcript')?.textContent === northbank.voicemail.body,
      'the exact transcript opened from Brief');
    assert.deepEqual(page.requests.findLast(({ operation }) => operation === 'call_get')?.input, { message, revision: 1 });
    page.go('#/');
    const issueRow = `[data-row-issue="${matter}"] .row-issue`;
    await page.until(() => page.document.querySelector(issueRow) !== null, 'the saved issue on the Brief row');
    const fromBrief = await readIssue(() => q(issueRow).fire('click'));
    assert.deepEqual(fromContact, fromBrief);
    await page.idle();
    assert.deepEqual(page.failures, []);
    return { person, sameNamePerson: otherHref.split('/').at(-1), matter, message, link: source.link, href,
      issue: { fromContact: fromContact.id, fromBrief: fromBrief.id, number: fromBrief.number },
      missingSource: missingOriginal ? northbankMissingSource : null };
  } finally {
    await page.close();
  }
}

function matchesWidth(query: string, width: number) {
  const match = /\((min|max)-width:\s*(\d+)px\)/.exec(query);
  return match !== null && (match[1] === 'min' ? width >= Number(match[2]) : width <= Number(match[2]));
}

async function servedAssets(install: ReturnType<typeof at>) {
  const files = readdirSync(publicFolder, { recursive: true, withFileTypes: true })
    .filter((file) => file.isFile() && file.name !== '_headers')
    .map((file) => path.relative(publicFolder, path.join(file.parentPath, file.name)).split(path.sep).join('/')).sort();
  const manifest = await Promise.all(files.map(async (file) => {
    const route = file === 'index.html' ? '/' : `/${file.replace(/\.html$/, '')}`;
    const response = await install.fetch(route);
    assert.equal(response.status, 200, file);
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.ok(bytes.equals(readFileSync(path.join(publicFolder, file))), `served bytes for ${file}`);
    return [file, createHash('sha256').update(bytes).digest('hex')];
  }));
  const headers = await install.fetch('/_headers');
  assert.equal(headers.status, 404);
  await headers.body?.cancel();
  return { files: files.length, sha256: createHash('sha256').update(JSON.stringify(manifest)).digest('hex') };
}

type Approval = { origin: string; matter: string; call: string; to: string; line: string; phone: string;
  text: string; confirm: boolean; intent: string; request_id: string; replaces?: string };

async function mountedCallsRenewal(install: ReturnType<typeof at>, owner: ReturnType<typeof screen>,
  customer: Awaited<ReturnType<typeof mountedCustomer>>, file: string, width: number) {
  const { message, matter, href } = customer;
  const devices = (await owner.call('capture_list')).devices as { id: string }[];
  assert.equal(devices.length, 1);
  const phone = devices[0]!.id;
  const pair = await owner.call('capture_pair_start', { device: phone });
  assert.equal(pair.result, 'pair_this');
  const paired = (await post(install, 'capture_pair_finish', { code: pair.code })).answer;
  assert.deepEqual([paired.result, paired.device, paired.line], ['paired', phone, pair.line]);
  const line = String(pair.line);
  const receiver = async (here: ReturnType<typeof at>, input: { intent: string; attempt?: string; replay?: boolean }) => {
    const response = await here.fetch(SIMULATED_PHONE_PATH, {
      method: 'POST', headers: { authorization: `Bearer ${String(paired.token)}`, 'content-type': 'application/json' },
      body: JSON.stringify(input),
    });
    assert.equal(response.status, 200);
    return await response.json() as { result: string; attempt?: string };
  };
  const shell = await install.fetch('/');
  assert.equal(shell.status, 200);
  const page = await openPage({
    html: await shell.text(), script: pathToFileURL(path.join(publicFolder, 'app.js')), hash: href, origin: install.origin,
    media: (query) => matchesWidth(query, width),
    headers: () => ({ origin: install.origin, 'sec-fetch-site': 'same-origin', cookie: [...owner.cookies].map(([name, value]) => `${name}=${value}`).join('; ') }),
    window: { indexedDB: standInIndexedDB(), navigator: { locks: standInWebLocks() } },
  });
  const q = (selector: string) => {
    const node = page.document.querySelector(selector);
    assert.ok(node, selector);
    return node;
  };
  const press = async (label: string) => {
    const button = () => page.document.querySelectorAll('.sms-composer button')
      .find((node) => node.textContent === label && (!('disabled' in node) || !node.disabled));
    await page.until(() => button() !== undefined, label);
    await button()!.fire('click');
  };
  const status = async (intent: string) => {
    const answer = await owner.call('text_send_status', { intent });
    assert.equal(answer.result, 'found', answer.description);
    return answer.status as SmsStatus;
  };

  const db = new DatabaseSync(file);
  try {
    // Enable the existing simulator's directed elapsed counter in this one disposable
    // database. Leave both wall time and the editor's running origin alone.
    const epoch = 'northbankelapsed';
    db.exec('CREATE TABLE assembly_sms_clock (epoch TEXT NOT NULL, elapsed INTEGER NOT NULL) STRICT');
    db.prepare('INSERT INTO assembly_sms_clock VALUES (?, 0)').run(epoch);
    const approvals = () => db.prepare('SELECT intent, request_id FROM effects_sms_attempts ORDER BY rowid').all().map((row) => ({ ...row }));
    const reply = '[data-view="calls"] .sms-reply button';
    await page.until(() => page.document.querySelector(reply) !== null, 'the Calls reply control');
    assert.equal(q('[data-view="calls"] .calls-transcript').textContent, northbank.voicemail.body);
    await q(reply).fire('click');
    const toPicker = '.sms-composer select[aria-label="To"]';
    await page.until(() => page.document.querySelector(toPicker) !== null, 'the explicit Calls recipient');
    const to = q(toPicker);
    assert.equal(to.value, '');
    const recipient = to.querySelectorAll('option').find((item) => item.textContent.includes(northbank.voicemail.number));
    assert.ok(recipient);
    to.value = recipient.value;
    await to.fire('change');
    const from = q('.sms-composer select[aria-label="From"]');
    assert.equal(from.value, '');
    assert.ok(from.querySelectorAll('option').some((item) => item.value === line && item.textContent.includes(northbank.line)));
    from.value = line;
    await from.fire('change');
    const words = 'We will wait for the fictional inspection clearance.';
    const draft = q('.sms-composer textarea');
    draft.value = words;
    await draft.fire('input');
    await press('Close');
    await page.until(() => page.document.querySelector('.sms-composer') === null, 'the closed call reply');
    await q(reply).fire('click');
    await page.until(() => page.document.querySelector(toPicker) !== null, 'the reopened Call reply choices');
    const reopenedTo = q(toPicker);
    reopenedTo.value = recipient.value;
    await reopenedTo.fire('change');
    const reopenedFrom = q('.sms-composer select[aria-label="From"]');
    reopenedFrom.value = line;
    await reopenedFrom.fire('change');
    await page.until(() => page.document.querySelector('.sms-composer textarea')?.value === words, 'the exact unsent call draft body');
    assert.deepEqual(approvals(), []);
    assert.deepEqual(radioReceipts(file), []);
    const reviewed = () => {
      assert.equal(q('.sms-composer h2').textContent, 'Review text');
      assert.deepEqual(q('.sms-composer-details').querySelectorAll('dd').map((field) => field.textContent), [
        `${northbank.voicemail.number} · ${northbank.voicemail.number} · Captured number`, `${northbank.line} · Paired phone`, 'Captured call',
      ]);
      assert.equal(q('.sms-composer-words').textContent, words);
    };

    await press('Review text');
    reviewed();
    assert.deepEqual(approvals(), []);
    assert.deepEqual(radioReceipts(file), []);
    await press('Send');
    const originalCalls = () => page.requests.filter(({ operation }) => operation === 'text_send');
    assert.equal(originalCalls().length, 1);
    const original = originalCalls()[0]!.input as Approval;
    assert.deepEqual([original.origin, original.matter, original.call, original.to, original.line, original.phone, original.text, original.confirm, original.replaces],
      ['call', matter, message, northbank.voicemail.number, line, phone, words, true, undefined]);
    const origin = await owner.call('text_send_origin', { intent: original.intent });
    assert.deepEqual(origin.origin, { kind: 'call', call: message, matter });
    const queued = await status(original.intent);
    assert.deepEqual([queued.state, queued.pickup, queued.receipt], ['queued', null, null]);
    assert.deepEqual(approvals(), [{ intent: original.intent, request_id: original.request_id }]);
    assert.deepEqual(radioReceipts(file), []);

    assert.equal(db.prepare('UPDATE assembly_sms_clock SET elapsed = ? WHERE epoch = ?').run(SMS_PICKUP_WINDOW_MS, epoch).changes, 1);
    await press('Check status');
    assert.match(q('.sms-composer-status').textContent, /expir|elapsed/i);
    const closed = await status(original.intent);
    assert.deepEqual([closed.state, closed.approval_closure?.reason, closed.pickup, closed.receipt], ['expired', 'elapsed', null, null]);
    assert.deepEqual(await receiver(install, { intent: original.intent }), { result: 'not_found' });
    const replaces = () => page.requests.filter(({ operation }) => operation === 'local_sms_replace');
    await press('Review again');
    reviewed();
    assert.equal(originalCalls().length, 1);
    assert.deepEqual(replaces(), []);
    assert.deepEqual(approvals(), [{ intent: original.intent, request_id: original.request_id }]);
    assert.deepEqual(radioReceipts(file), []);

    await press('Send');
    assert.equal(replaces().length, 1);
    assert.equal(originalCalls().length, 1);
    const { input: renewed } = JSON.parse((replaces()[0]!.input as { proof: string }).proof) as { input: Approval };
    assert.notEqual(renewed.intent, original.intent);
    assert.notEqual(renewed.request_id, original.request_id);
    assert.deepEqual(renewed, { ...original, intent: renewed.intent, request_id: renewed.request_id, replaces: original.intent });
    const approvalRows = [original, renewed].map(({ intent, request_id }) => ({ intent, request_id }));
    assert.deepEqual(approvals(), approvalRows);
    const replaced = await owner.call('text_send_status', { intent: original.intent });
    assert.equal(replaced.replaced_by, renewed.intent);
    assert.deepEqual(replaced.status, closed);
    assert.equal((await status(renewed.intent)).state, 'queued');
    assert.deepEqual(radioReceipts(file), []);

    const submitted = await receiver(install, { intent: renewed.intent });
    assert.equal(submitted.result, 'ok');
    assert.ok(submitted.attempt);
    const attempt = { intent: renewed.intent, attempt: submitted.attempt };
    const receipt = await owner.call('text_send_attempt_status', attempt);
    assert.equal((receipt.attempt_status as { state: string }).state, 'sent');
    assert.deepEqual(await receiver(install, { ...attempt, replay: true }), submitted);
    assert.deepEqual(await receiver(install, { intent: renewed.intent }), { result: 'not_found' });
    assert.deepEqual(radioReceipts(file), [{ ...attempt, phone }]);
    await page.idle();
    assert.deepEqual(page.failures, []);
    return { receiver, original, renewed, closed, attempt, receipt, submitted };
  } finally {
    db.close();
    await page.close();
  }
}

async function decisionActivity(owner: Way, agent: string) {
  const activity = await owner.call('activity_list', { who: `agent:${agent}` });
  assert.equal(activity.result, 'listed');
  return (activity.entries as ActivityEntry[]).filter(({ operation }) => operation === 'matter_done' || operation === 'matter_undo_done');
}

async function agentDecision(install: ReturnType<typeof at>, owner: Way, matter: Matter, notes: string) {
  const name = 'Northbank follow-up sample';
  const created = await owner.call('agent_create', { name, level: 'prepare' });
  assert.equal(created.result, 'created');
  const { id } = created.agent as { id: string };
  const refusalInput = { matter: matter.id, version: matter.version, request_id: crypto.randomUUID() };
  const prepare = await agentConnection(install, String(created.token));
  try {
    assert.deepEqual((await prepare.call('whoami')).agent, { id, name, level: 'prepare' });
    assert.equal((await prepare.call('person_list')).result, 'not_allowed');
    assert.equal((await prepare.call('matter_done', refusalInput)).result, 'not_allowed');
    assert.deepEqual((await owner.call('matter_get', { matter: matter.id })).matter, matter);
  } finally {
    await prepare.close();
  }

  const grant = await owner.call('agent_set', { agent: id, level: 'act' });
  assert.equal(grant.result, 'act_granted');
  const token = String(grant.token);
  const cli = commandLine(install);
  assert.equal(await cli.run(['--install', install.origin, 'mcp', '--token'], [token]), 0);
  const actor = { id, name, level: 'act' };
  assert.deepEqual(JSON.parse(cli.printed.at(-1)!), { result: 'agent', agent: actor });
  const bridge = new Client({ name: 'northbank-restart-test', version: '1' });
  const transport = new StdioClientTransport({
    command: process.execPath, args: [path.join(REPOSITORY, 'modules/cli/src/bin.ts'), 'mcp', '--agent', name],
    env: { ...getDefaultEnvironment(), DILIGENT_HOME: cli.home },
  });
  const direct = await agentConnection(install, token);
  try {
    await bridge.connect(transport);
    const bridgeCall = async (tool: string, args: Record<string, unknown> = {}) => {
      const response = await bridge.callTool({ name: tool, arguments: args });
      assert.ok(isAnswer(response.structuredContent));
      return response.structuredContent;
    };
    assert.deepEqual(await bridgeCall('whoami'), await direct.call('whoami'));
    assert.equal((await direct.call('person_list')).result, 'not_allowed');
    const link = await direct.call('github_issue_link_status', { matter: matter.id });
    assert.equal(link.result, 'issue_link_status');
    assert.equal(link.state, 'open');
    assert.deepEqual(await bridgeCall('github_issue_link_status', { matter: matter.id }), link);

    const doneInput = { matter: matter.id, version: matter.version, request_id: crypto.randomUUID() };
    const done = await direct.call('matter_done', doneInput);
    assert.equal(done.result, 'changed');
    assert.deepEqual(await bridgeCall('matter_done', doneInput), done);
    const marked = (await owner.call('matter_get', { matter: matter.id })).matter as Matter;
    assert.deepEqual([marked.state, marked.version, marked.notes], ['done', done.done_version, notes]);
    assert.deepEqual(await direct.call('github_issue_link_status', { matter: matter.id }), link);

    const undoInput = { matter: matter.id, done_version: done.done_version, request_id: crypto.randomUUID() };
    const undone = await bridgeCall('matter_undo_done', undoInput);
    assert.equal(undone.result, 'changed');
    assert.deepEqual(await direct.call('matter_undo_done', undoInput), undone);
    const restored = (await owner.call('matter_get', { matter: matter.id })).matter as Matter;
    assert.deepEqual([restored.state, restored.version, restored.notes], [matter.state, marked.version + 1, notes]);
    assert.deepEqual(await bridgeCall('github_issue_link_status', { matter: matter.id }), link);

    const decisions = await decisionActivity(owner, id);
    assert.deepEqual(decisions.map(({ operation, result }) => [operation, result]), [
      ['matter_undo_done', 'changed'], ['matter_done', 'changed'], ['matter_done', 'not_allowed'],
    ]);
    assert.ok(decisions.filter(({ result }) => result === 'changed').every(({ on }) => on === `matter:${matter.id}`));
    return { actor, link, decisions, restored, refusal: refusalInput.request_id, bridgePid: transport.pid,
      done: { request: doneInput.request_id, result: done.result, version: done.done_version },
      undo: { request: undoInput.request_id, result: undone.result, version: restored.version } };
  } finally {
    try { await bridge.close(); } finally { await direct.close(); }
    assert.equal(await cli.run(['mcp', '--forget', name]), 0);
  }
}

test('the Northbank command keeps its customer decision, Mail and one simulated radio receipt across Hosts',
  { timeout: 150_000 }, async (t) => {
    const folder = newFolder('northbank-command');
    const first = launch(t, folder);
    const started = await first.ready;
    assert.equal(started.phase, 'New');
    assert.match(first.redacted(), /local paired-phone simulator/);
    assert.match(first.redacted(), /Resume save checks for the exact Gmail draft after a replacement save times out/);
    const install = at(started.origin);
    const page = await install.fetch('/');
    assert.equal(page.status, 200);
    assert.ok((await page.text()).includes('<title>Diligent</title>'), 'The running Host serves the Diligent page.');
    const owner = screen(install);
    assert.equal((await owner.call('sign_in', { password: started.password })).result, 'signed_in');
    const brief = await owner.call('brief_list');
    const groups = brief.groups as { matters: Matter[] }[];
    const matter = groups.flatMap(({ matters }) => matters).find(({ title }) => title === northbank.matters.pour.title);
    assert.ok(matter);
    const notes = 'Keep the fictional pump and crew available until noon.';
    const due = started.expiry.slice(0, 10);
    assert.equal((await owner.call('matter_edit', { matter: matter.id, version: matter.version, notes, due })).result, 'changed');
    const original = await checkedOriginal(owner, matter);
    const issue = issueIdentity(await owner.call('github_issue_read', { matter: matter.id }));
    const mounted = await mountedCustomer(install, owner, matter.id, notes);
    const githubFile = retainedFile(folder, 'northbank_github_requests');
    const beforeDecision = githubRequests(githubFile);
    assert.ok(beforeDecision.some(({ operation }) => operation === 'ReadIssue'));
    const open = (await owner.call('matter_get', { matter: matter.id })).matter as Matter;
    const decision = await agentDecision(install, owner, open, notes);
    assert.deepEqual(githubRequests(githubFile), beforeDecision);

    const accounts = (await owner.call('account_list')).accounts as { id: string; label: string }[];
    assert.equal(accounts.length, 1);
    assert.equal(accounts[0]?.label, northbank.mailbox);
    const account = accounts[0]!.id;
    const draftText = 'Fictional draft for the Northbank crew.';
    const sentText = 'Fictional confirmation for the dispatch desk.';
    const compose = { account, kind: 'new', to: northbank.mail[0].address };
    const [draft, outgoing] = await Promise.all([
      owner.call('draft_save', { ...compose, subject: 'Northbank draft', text: draftText }),
      owner.call('draft_save', { ...compose, subject: 'Northbank sent', text: sentText }),
    ]);
    assert.equal(draft.result, 'saved', draft.description);
    assert.equal(outgoing.result, 'saved', outgoing.description);
    assert.notEqual(draft.draft, outgoing.draft);
    const sent = await owner.call('mail_send', { account, draft: outgoing.draft, version: outgoing.version });
    assert.equal(sent.result, 'sent', sent.description);

    const devices = (await owner.call('capture_list')).devices as { id: string }[];
    assert.equal(devices.length, 1);
    const phone = devices[0]!.id;
    // Recover the token for the one existing fictional phone before approving
    // anything. The normal pairing operations keep its device and line IDs.
    const pair = await owner.call('capture_pair_start', { device: phone });
    assert.equal(pair.result, 'pair_this');
    const paired = (await post(install, 'capture_pair_finish', { code: pair.code })).answer;
    assert.deepEqual([paired.result, paired.device, paired.line], ['paired', phone, pair.line]);
    const detail = await owner.call('matter_get', { matter: matter.id });
    const text = (detail.messages as { sender: string; message: string }[]).find(({ sender }) => sender.includes(northbank.text.sender));
    assert.ok(text);
    const origin = { origin: 'brief_text', matter: matter.id, message: text.message };
    const preview = await owner.call('text_send_preview', origin);
    assert.equal(preview.result, 'eligible', preview.description);
    const choices = preview.choices as { revision: string; to: string; line: string; phone: string; sender_binding: string }[];
    assert.equal(choices.length, 1);
    const { revision, to, line, sender_binding } = choices[0]!;
    assert.deepEqual([to, line, choices[0]!.phone], [northbank.text.number, pair.line, phone]);
    const intent = 'northbankrestart';
    const accepted = await owner.call('text_send', {
      ...origin, thread: (preview.origin as { thread: string }).thread, revision, to, line, phone, sender_binding,
      intent, text: 'Keep the fictional crew on standby.', confirm: true,
    });
    assert.equal(accepted.result, 'accepted', accepted.description);
    const simulate = async (here: ReturnType<typeof at>, input: object) => {
      const reply = await here.fetch('/_assembly_sms_phone', {
        method: 'POST', headers: { authorization: `Bearer ${String(paired.token)}`, 'content-type': 'application/json' },
        body: JSON.stringify(input),
      });
      assert.equal(reply.status, 200);
      return await reply.json() as { result: string; attempt: string };
    };
    const submitted = await simulate(install, { intent });
    assert.equal(submitted.result, 'ok', JSON.stringify(submitted));
    assert.ok(submitted.attempt);
    const attempt = { intent, attempt: submitted.attempt };
    const receipt = await owner.call('text_send_attempt_status', attempt);
    assert.equal((receipt.attempt_status as { state: string }).state, 'sent');
    assert.deepEqual(await first.stop(), { code: 0, signal: null });
    assert.match(first.redacted(), /Northbank stopped/);
    await assert.rejects(() => install.fetch('/'));
    const radioFile = retainedFile(folder, 'assembly_sms_radio');
    const firstReceipts = radioReceipts(radioFile);
    assert.deepEqual(firstReceipts, [{ ...attempt, phone }]);

    const second = launch(t, folder);
    const reopened = await second.ready;
    assert.equal(reopened.phase, 'Reopened');
    assert.equal(reopened.expiry, started.expiry);
    assert.equal(reopened.revision, started.revision);
    assert.notEqual(second.pid, first.pid);
    const freshHost = at(reopened.origin);
    const visitor = screen(freshHost);
    assert.equal((await visitor.call('sign_in', { password: reopened.password })).result, 'signed_in');
    const restored = (await visitor.call('matter_get', { matter: matter.id })).matter as Matter;
    assert.deepEqual([restored.id, restored.title, restored.notes, restored.due], [matter.id, matter.title, notes, due]);
    assert.deepEqual(restored, decision.restored);
    assert.deepEqual(await checkedOriginal(visitor, restored), original);
    const reopenedLink = await visitor.call('github_issue_link_status', { matter: matter.id });
    assert.deepEqual(reopenedLink, decision.link);
    assert.deepEqual(issueIdentity(await visitor.call('github_issue_read', { matter: matter.id })), issue);
    assert.deepEqual(await mountedCustomer(freshHost, visitor, matter.id, notes), mounted);
    assert.deepEqual(await decisionActivity(visitor, decision.actor.id), decision.decisions);
    const drafts = await visitor.call('mail_list', { account, place: 'drafts' });
    const sentItems = await visitor.call('mail_list', { account, place: 'sent' });
    assert.equal(drafts.result, 'listed', drafts.description);
    assert.equal(sentItems.result, 'listed', sentItems.description);
    assert.deepEqual((drafts.rows as { draft: string; thread: string }[]).map((row) => [row.draft, row.thread]), [[draft.draft, draft.thread]]);
    assert.deepEqual(sentItems.order, [sent.thread]);
    const keptDraft = await visitor.call('draft_get', { account, draft: draft.draft });
    assert.deepEqual([keptDraft.result, keptDraft.draft, keptDraft.version, keptDraft.text], ['draft', draft.draft, draft.version, draftText]);
    const sentThread = await visitor.call('thread_get', { account, thread: sent.thread, open: sent.message });
    assert.equal(sentThread.result, 'thread', sentThread.description);
    const [sentMessage] = sentThread.messages as { id: string; text: string }[];
    assert.deepEqual([sentMessage?.id, sentMessage?.text], [sent.message, sentText]);
    assert.deepEqual(await simulate(freshHost, { ...attempt, replay: true }), submitted);
    assert.deepEqual(await visitor.call('text_send_attempt_status', attempt), receipt);
    assert.deepEqual(await second.stop(), { code: 0, signal: null });
    assert.match(second.redacted(), /Northbank stopped/);
    await assert.rejects(() => freshHost.fetch('/'));

    const replayedReceipts = radioReceipts(radioFile);
    assert.deepEqual(replayedReceipts, firstReceipts);
    const providerFile = retainedFile(folder, 'northbank_provider');
    assert.notEqual(providerFile, radioFile);
    assert.equal(githubFile, providerFile);
    const outbound = githubRequests(githubFile);
    assert.deepEqual(outbound.slice(0, beforeDecision.length), beforeDecision);
    assert.ok(outbound.length > beforeDecision.length);
    assert.ok(outbound.every(({ payload }) => (JSON.parse(String(payload)) as { query: string }).query.startsWith('query ')));
    assert.ok(outbound.every(({ payload }) => !String(payload).includes(notes)));
    const refusedPids = [];
    for (const field of ['sample', 'snapshot'] as const) {
      const provider = new DatabaseSync(providerFile);
      const query = `UPDATE northbank_provider SET ${field} = ? WHERE slot = 1`;
      const previous = provider.prepare(`SELECT ${field} FROM northbank_provider WHERE slot = 1`).get()![field];
      try {
        assert.equal(provider.prepare(query).run(field === 'sample' ? 'mismatched-sample' : '{}').changes, 1);
      } finally {
        provider.close();
      }
      const refused = launch(t, folder);
      await assert.rejects(refused.ready, /fictional Northbank state could not be opened/);
      assert.deepEqual(await refused.finished, { code: 1, signal: null });
      assert.doesNotMatch(refused.redacted(), /^Open http:/m);
      refusedPids.push(refused.pid);
      const repair = new DatabaseSync(providerFile);
      try {
        assert.equal(repair.prepare(query).run(previous!).changes, 1);
      } finally {
        repair.close();
      }
    }
    t.diagnostic(JSON.stringify({
      command: `node ${launcher}`, revision: reopened.revision, launches: [first.pid, second.pid],
      origins: [started.origin, reopened.origin], expiry: reopened.expiry, matter: restored.id, notes, due,
      original, issue: { id: issue.id, number: issue.number, repositoryId: northbank.issue.repository_id, state: issue.state },
      mounted: { ...mounted, phases: ['New', 'Reopened'], privateNotes: 'owner matter only in mounted views and absent from provider requests' },
      actor: decision.actor, receipts: { denied: decision.refusal, done: decision.done, undo: decision.undo, activity: decision.decisions },
      github: { beforeDecision: beforeDecision.length, afterDecision: beforeDecision.length, afterReopen: outbound.length,
        operations: outbound.map(({ operation }) => operation), mutations: 0, privateNoteMatches: 0 },
      draft: { id: draft.draft, thread: draft.thread, version: draft.version }, sent: { id: sent.message, thread: sent.thread },
      sms: { phone, line, ...attempt, receiptReplays: 1, radioRowsBefore: firstReceipts.length, radioRowsAfter: replayedReceipts.length },
      shutdown: { exited: [first.pid, second.pid, ...refusedPids], bridgePid: decision.bridgePid, portsClosed: 2,
        retained: ['Brief and radio', 'fictional Mail and GitHub request record'] },
      invalidProviderStartup: ['mismatched sample refused', 'corrupt snapshot refused'],
    }));
  });

test('Northbank seeds the missing original and renews the exact Calls approval in separate compact and wide samples',
  { timeout: 180_000 }, async (t) => {
    const previous = new Set<string>();
    for (const width of [390, 1440]) {
      await t.test(`${width}px mounted media queries`, async (sample) => {
        const folder = newFolder(`northbank-proofs-${width}`);
        const flag = '--missing-original';
        const first = launch(sample, folder, flag);
        const started = await first.ready;
        assert.equal(started.phase, 'New');
        const install = at(started.origin);
        const assets = await servedAssets(install);
        const owner = screen(install);
        assert.equal((await owner.call('sign_in', { password: started.password })).result, 'signed_in');
        const brief = await owner.call('brief_list');
        const matter = (brief.groups as { matters: Matter[] }[]).flatMap((group) => group.matters)
          .find(({ title }) => title === northbank.matters.pour.title);
        assert.ok(matter);
        const notes = 'Keep the fictional inspection decision with this matter.';
        assert.equal((await owner.call('matter_edit', { matter: matter.id, version: matter.version, notes })).result, 'changed');
        const customer = await mountedCustomer(install, owner, matter.id, notes, { missingOriginal: true, width });
        const file = retainedFile(folder, 'assembly_sms_radio');
        const sms = await mountedCallsRenewal(install, owner, customer, file, width);
        for (const id of [matter.id, customer.person, customer.sameNamePerson, customer.message, sms.original.phone, sms.original.line]) {
          assert.ok(id && !previous.has(id), 'Each size starts from independently seeded identities.');
          previous.add(id);
        }
        assert.deepEqual(await first.stop(), { code: 0, signal: null });
        assert.match(first.redacted(), /Northbank stopped/);
        await assert.rejects(() => install.fetch('/'));

        const next = launch(sample, folder, flag);
        const reopened = await next.ready;
        assert.equal(reopened.phase, 'Reopened');
        assert.deepEqual([reopened.revision, reopened.expiry], [started.revision, started.expiry]);
        assert.notEqual(next.pid, first.pid);
        const host = at(reopened.origin);
        assert.deepEqual(await servedAssets(host), assets);
        const visitor = screen(host);
        assert.equal((await visitor.call('sign_in', { password: reopened.password })).result, 'signed_in');
        assert.deepEqual(await mountedCustomer(host, visitor, matter.id, notes, { missingOriginal: true, width }), customer);
        const prior = await visitor.call('text_send_status', { intent: sms.original.intent });
        assert.equal(prior.replaced_by, sms.renewed.intent);
        assert.deepEqual(prior.status, sms.closed);
        assert.deepEqual(await sms.receiver(host, { intent: sms.original.intent }), { result: 'not_found' });
        assert.deepEqual(await sms.receiver(host, { ...sms.attempt, replay: true }), sms.submitted);
        assert.deepEqual(await visitor.call('text_send_attempt_status', sms.attempt), sms.receipt);
        assert.deepEqual(await next.stop(), { code: 0, signal: null });
        assert.match(next.redacted(), /Northbank stopped/);
        await assert.rejects(() => host.fetch('/'));
        assert.deepEqual(radioReceipts(file), [{ ...sms.attempt, phone: sms.renewed.phone }]);
        sample.diagnostic(JSON.stringify({
          command: `node ${launcher} ${flag}`, revision: reopened.revision, width, phases: [started.phase, reopened.phase],
          origins: [started.origin, reopened.origin], expiry: reopened.expiry, assets, customer,
          sms: { editor: started.origin, original: sms.original, renewed: sms.renewed, closed: sms.closed,
            receipt: sms.receipt.attempt_status, reviewOnlyNewApprovals: 0, radioRows: 1, receiptReplays: 2, elapsedMs: SMS_PICKUP_WINDOW_MS },
          shutdown: { exited: [first.pid, next.pid], portsClosed: 2 },
        }));
      });
    }
  });

test('the Northbank launcher delays one exact replacement and Resume save keeps newer edits without writing',
  { timeout: 90_000 }, async (t) => {
    // The persisted D1 path already includes the launcher directory and long database filenames.
    const folder = newFolder('nb');
    const flag = '--late-replacement';
    const first = launch(t, folder, flag);
    const started = await first.ready;
    const { origin, revision, password, expiry } = started;
    assert.equal(started.phase, 'New');
    assert.match(first.redacted(), /Late replacement armed once/);
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: REPOSITORY, encoding: 'utf8' }).trim();
    assert.equal(revision.replace(/ \(with local changes\)$/, ''), head);
    const install = at(origin);
    const owner = screen(install);
    assert.equal((await owner.call('sign_in', { password })).result, 'signed_in');
    const brief = await owner.call('brief_list');
    const groups = brief.groups as { matters: Matter[] }[];
    const matter = groups.flatMap(({ matters }) => matters).find(({ title }) => title === northbank.matters.pour.title);
    assert.ok(matter);
    const { account, thread, original: parent, link, message } = await checkedOriginal(owner, matter);
    const selection = { matter: matter.id, version: matter.version, link, source: message };
    const reply = { account, kind: 'reply', thread, message: parent, to: northbank.mail[0].address, guard_reply: 'guard' };
    const writesPath = '/_northbank_mail_writes';
    const writes = async () => {
      const response = await install.fetch(writesPath);
      assert.equal(response.status, 200);
      return await response.json();
    };
    assert.deepEqual(await writes(), { armed: true, create: 0, update: 0, send: 0, delete: 0 });
    const attempt = crypto.randomUUID();
    const initial = await owner.call('draft_save', { ...reply, text: 'The first fictional dispatch reply.', request_id: attempt });
    assert.equal(initial.result, 'saved', initial.description);
    const send = await owner.call('mail_send', { account, draft: initial.draft, version: initial.version,
      reply_attempt: attempt, request_id: crypto.randomUUID() });
    assert.equal(send.result, 'sent', send.description);
    assert.equal((await owner.call('reply_context', selection)).reply_sent, true);
    assert.deepEqual(await writes(), { armed: true, create: 1, update: 0, send: 1, delete: 0 });

    const publicFolder = path.join(REPOSITORY, 'modules/app/public');
    const assets = ['index.html', 'app.js', 'mail-write.js', 'mail-send.js'];
    for (const asset of assets) {
      const response = await install.fetch(`/${asset === 'index.html' ? '' : asset}`);
      assert.equal(response.status, 200);
      assert.equal(await response.text(), readFileSync(path.join(publicFolder, asset), 'utf8'), `served ${asset}`);
    }
    const providerDb = new DatabaseSync(retainedFile(folder, 'northbank_provider'), { readOnly: true });
    const snapshot = (): ReturnType<PretendGmail['snapshot']> =>
      JSON.parse(String(providerDb.prepare('SELECT snapshot FROM northbank_provider WHERE slot = 1').get()!.snapshot));
    const hostDb = new DatabaseSync(retainedFile(folder, 'operations_requests'), { readOnly: true });
    const receipt = (request: string) => hostDb.prepare('SELECT answer, fingerprint, kept_at FROM operations_requests WHERE request_id = ?').get(request);
    const page = await openPage({
      html: readFileSync(path.join(publicFolder, 'index.html'), 'utf8'),
      script: pathToFileURL(path.join(publicFolder, 'app.js')), hash: `#/matter/${matter.id}`, origin,
      headers: () => ({ origin, 'sec-fetch-site': 'same-origin', cookie: [...owner.cookies].map(([name, value]) => `${name}=${value}`).join('; ') }),
      media: (query) => query === '(min-width: 1000px)',
      window: { indexedDB: standInIndexedDB(), navigator: { locks: {
        request: async (_name: string, options: { ifAvailable: boolean }, use: (lock: object) => Promise<void>) => {
          assert.equal(options.ifAvailable, true);
          await use({});
        },
      } } },
    });
    const q = (selector: string) => {
      const node = page.document.querySelector(selector);
      assert.ok(node, selector);
      return node;
    };
    const status = () => q('[data-mail-write-status]').textContent;
    const inline = '[data-mail-write-inline] textarea';
    const firstReply = `[data-brief-mail-reply="${link}"]`;
    let replacement: { id: string; version: string; request: string; text: string };
    let elapsed: number;
    let beforeResume: Awaited<ReturnType<typeof writes>>;
    let afterResume: Awaited<ReturnType<typeof writes>>;
    let interactionFailed = false;
    try {
      await page.until(() => page.document.querySelector(firstReply) !== null, 'the checked dispatch reply');
      await q(firstReply).fire('click');
      await page.until(() => page.document.querySelector('[data-mail-write-save-new]') !== null, 'the settled reply opens passively');
      assert.match(status(), /A reply was sent.*No unsent edits/);
      assert.equal(page.requests.filter(({ operation }) => operation === 'draft_save').length, 0);
      const quote = q(inline).value;
      assert.match(quote, /The first truck for the Northbank Workshop slab/);
      const text = `Please hold the fictional 10:00 slot.${quote}`;
      q(inline).value = text;
      await q(inline).fire('input');
      const start = performance.now();
      await q('[data-mail-write-save-new]').fire('click');
      await page.until(() => snapshot().mailbox.drafts.length === 1, 'the fictional provider keeps the replacement before it answers');
      const [id, draft] = snapshot().mailbox.drafts[0]!;
      const input = page.requests.find(({ operation }) => operation === 'draft_save')!.input as Record<string, unknown>;
      const request = String(input.request_id);
      assert.deepEqual([input.account, input.thread, input.message], [account, thread, parent]);
      assert.equal(receipt(request), undefined, 'the app still waits after the provider has kept the draft');
      assert.notEqual(id, initial.draft);
      assert.equal(draft.message.words?.body.replaceAll('\r\n', '\n'), text);
      assert.equal(draft.payload.headers.find(({ name }) => name.toLowerCase() === 'in-reply-to')?.value, `<${parent}@northbank-workshop.example>`);
      replacement = { id, version: draft.message.id, request, text };
      assert.deepEqual(await writes(), { armed: false, create: 2, update: 0, send: 1, delete: 0 });
      const unrelated = await owner.call('draft_save', { account, kind: 'new', to: northbank.mail[1].address,
        subject: 'A separate fictional draft', text: 'Use the north gate.' });
      assert.equal(unrelated.result, 'saved', unrelated.description);
      assert.equal(receipt(request), undefined, 'the separate draft answered while the replacement response was withheld');

      await page.until(() => status().includes('Gmail may have saved'), 'the real Gmail timeout');
      elapsed = Math.round(performance.now() - start);
      assert.ok(elapsed >= REQUEST_WAIT_MS, `the UI waited ${elapsed}ms for a ${REQUEST_WAIT_MS}ms provider timeout`);
      const pending = receipt(request);
      assert.ok(pending);
      assert.equal(JSON.parse(String(pending.answer)).result, 'not_reachable');
      const newer = `Also confirm the pump after inspection.${quote}`;
      q(inline).value = newer;
      await q(inline).fire('input');
      beforeResume = await writes();
      assert.deepEqual(beforeResume, { armed: false, create: 3, update: 0, send: 1, delete: 0 });
      const kept = snapshot();
      const resume = q('.mail-write-recover').querySelectorAll('button').find(({ textContent }) => textContent === 'Resume save');
      assert.ok(resume);
      await resume.fire('click');
      await page.until(() => status() === 'Draft saved in Gmail. Newer edits are kept here.', 'the exact replacement is reconciled');
      assert.equal(q(inline).value, newer);
      await page.idle();
      const saves = page.requests.filter(({ operation }) => operation === 'draft_save').map(({ input }) => input);
      assert.deepEqual(saves, [input, { ...input, inspect_reply: 'recover' }]);
      const settled = receipt(request);
      assert.ok(settled);
      assert.deepEqual([settled.fingerprint, settled.kept_at], [pending.fingerprint, pending.kept_at]);
      const answer = JSON.parse(String(settled.answer));
      assert.deepEqual([answer.result, answer.draft, answer.version, answer.thread, answer.reply_origin, answer.reconciled],
        ['saved', id, replacement.version, thread, { account, parent }, true]);
      afterResume = await writes();
      assert.deepEqual(afterResume, beforeResume);
      assert.deepEqual(snapshot(), kept);
      assert.deepEqual(page.failures, []);
    } catch (error) {
      interactionFailed = true;
      throw error;
    } finally {
      try {
        await page.close(REQUEST_WAIT_MS * 2);
      } catch (error) {
        if (!interactionFailed) throw error;
        t.diagnostic(String(error));
      } finally {
        hostDb.close();
        providerDb.close();
      }
    }

    const next = await owner.call('draft_save', { ...reply, text: 'A later independent fictional reply.', request_id: crypto.randomUUID() });
    assert.equal(next.result, 'saved', next.description);
    assert.deepEqual(await writes(), { ...beforeResume, create: 4 });
    assert.deepEqual(await first.stop(), { code: 0, signal: null });
    assert.match(first.redacted(), /Northbank stopped/);
    await assert.rejects(() => install.fetch('/'));

    const second = launch(t, folder);
    const reopened = await second.ready;
    assert.deepEqual([reopened.phase, reopened.expiry, reopened.revision], ['Reopened', expiry, revision]);
    assert.doesNotMatch(second.redacted(), /Late replacement armed/);
    const restored = at(reopened.origin);
    const visitor = screen(restored);
    assert.equal((await visitor.call('sign_in', { password: reopened.password })).result, 'signed_in');
    assert.notEqual((await restored.fetch(writesPath)).status, 200);
    const retained = await visitor.call('draft_get', { account, draft: replacement.id, thread, parent, reply_attempt: replacement.request });
    assert.deepEqual([retained.result, retained.draft, retained.version, retained.text],
      ['draft', replacement.id, replacement.version, replacement.text]);
    const ordinary = await visitor.call('draft_save', { ...reply, text: 'An ordinary reply after restart.', request_id: crypto.randomUUID() });
    assert.equal(ordinary.result, 'saved', ordinary.description);
    assert.deepEqual(await second.stop(), { code: 0, signal: null });
    assert.match(second.redacted(), /Northbank stopped/);
    await assert.rejects(() => restored.fetch('/'));
    t.diagnostic(JSON.stringify({ command: `node ${launcher} ${flag}`, revision, assets, parent, thread,
      draft: replacement.id, version: replacement.version, request: replacement.request, timeoutMs: elapsed,
      beforeResume, afterResume, reopenedDraft: retained.draft, origins: [origin, reopened.origin], launches: [first.pid, second.pid],
      shutdown: 'both exited 0 and closed their loopback ports' }));
  });
