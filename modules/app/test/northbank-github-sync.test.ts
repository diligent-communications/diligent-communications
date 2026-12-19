import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import type { Matter } from '../../../contracts/matter.ts';
import { isAnswer } from '../../../contracts/operation.ts';
import type { Answer } from '../../../contracts/operation.ts';
import { madeUp, madeUpKey, newFolder, REPOSITORY, startInstall, startInstallOnDisk } from '../../host/test/helpers/local-install.ts';
import type { Database } from '../../host/test/helpers/local-install.ts';
import { agentConnection, commandLine, screen } from '../../host/test/helpers/ways.ts';
import type { Reachable, Screen } from '../../host/test/helpers/ways.ts';
import { northbank } from './fixtures/northbank.ts';
import { openPage } from './helpers/stand-in-page.ts';
import type { PageNode } from './helpers/stand-in-page.ts';
import { seedNorthbank } from './try-diligent.ts';

const publicFolder = path.join(REPOSITORY, 'modules/app/public');
const providerPath = '/__test/github';
const actions = '[data-github-issue-actions]';
const { repository_id, number, id: issueId, title: issueTitle } = northbank.issue;
const privateNote = 'Private Northbank note: use code FICTION-471 at the site.';
const comment = 'The site team will coordinate the schedule.';
const approved = { title: 'Coordinate a fictional gate assignment', body: 'Record the agreed gate when confirmed.' };
const incoming = { id: 'IC_remote_2', body: comment, direction: 'in' };
const outgoing = { id: 'IC_synthetic_1', body: comment, direction: 'out' };

async function mount(install: Reachable, owner: Screen) {
  const shell = await install.fetch('/');
  assert.equal(shell.status, 200);
  const html = await shell.text();
  for (const file of ['app.js', 'contacts.js']) {
    const asset = await install.fetch(`/${file}`);
    assert.equal(asset.status, 200);
    assert.equal(await asset.text(), readFileSync(path.join(publicFolder, file), 'utf8'), file);
  }
  const page = await openPage({
    html, script: pathToFileURL(path.join(publicFolder, 'app.js')), hash: '#/contacts', origin: install.origin,
    media: (query) => {
      const breakpoint = /\((min|max)-width:\s*(\d+)px\)/.exec(query);
      return breakpoint !== null && (breakpoint[1] === 'min' ? 390 >= Number(breakpoint[2]) : 390 <= Number(breakpoint[2]));
    },
    headers: () => ({ origin: install.origin, 'sec-fetch-site': 'same-origin',
      cookie: Array.from(owner.cookies, ([name, value]) => `${name}=${value}`).join('; ') }),
  });
  const find = (selector: string) => page.document.querySelector(selector);
  const q = (selector: string) => {
    const node = find(selector);
    assert.ok(node, selector);
    return node;
  };
  const click = (selector: string) => q(selector).fire('click');
  const watch = (operation: string, matter: string) => {
    // Observe the mounted request and truthful Host answer without changing either.
    let answer: Answer | undefined;
    page.rewrite(operation, (received) => {
      assert.ok(isAnswer(received));
      answer = received;
      return received;
    }, { when: (input) => input.matter === matter, times: Infinity });
    return () => {
      const input = page.requests.findLast((request) => request.operation === operation)?.input as Record<string, unknown>;
      assert.equal(input.matter, matter);
      assert.ok(answer, operation);
      return { input, answer };
    };
  };
  const action = (label: string) => {
    const button = q(actions).querySelectorAll('button').find((one) => one.textContent === label);
    assert.ok(button, label);
    return button.fire('click');
  };
  async function openMatterIssue(matter: string) {
    const detail = `[data-matter][data-shows="${matter}"]`;
    await page.until(() => find(`${detail} [data-more-anchor]`) !== null, 'the selected Brief matter');
    await click(`${detail} [data-more-anchor]`);
    await q('[id="more"]').fire('click', { target: q('[data-more="github"]') });
  }
  async function openRowIssue(matter: string) {
    page.go('#/');
    const row = `[data-row-issue="${matter}"] .row-issue`;
    await page.until(() => find(row) !== null, 'the linked issue on the Brief row');
    await click(row);
    await page.until(() => find(actions) !== null, 'the verified issue actions');
  }
  async function traceCustomer(matter: string) {
    page.go('#/contacts');
    const rows = () => page.document.querySelectorAll('[data-contact-row]');
    await page.until(() => rows().length === 2, 'the two Northbank contact entries');
    const other = rows().find((row) => row.textContent.includes(northbank.contact.sameNameEmail));
    assert.ok(other);
    q('[data-contacts-query]').value = northbank.contact.email;
    await q('[data-contacts-search]').fire('submit');
    await page.until(() => rows().length === 1, 'the exact saved contact email');
    assert.ok(rows()[0]!.textContent.includes(northbank.contact.email));
    const contact = rows()[0]!.getAttribute('href')!;
    assert.notEqual(contact, other.getAttribute('href'));
    page.go(contact);
    const history = () => page.document.querySelectorAll('[data-history-row]').find((row) => row.textContent.includes('Voicemail'));
    await page.until(() => history() !== undefined, 'the assigned inspector voicemail');
    assert.ok(!q('[data-contact-detail]').textContent.includes(privateNote));
    await history()!.querySelector('button')!.fire('click');
    const original = () => history()!.querySelector('a[data-contact-focus="original"]');
    await page.until(() => original() !== null, 'the checked Contacts original');
    const href = original()!.getAttribute('href')!;
    const checked = /^#\/calls\/([a-z0-9]+)\?revision=1$/.exec(href);
    assert.ok(checked, href);
    const message = checked[1]!;
    assert.ok(history()!.getAttribute('data-history-row')?.startsWith(`${matter}:${message}:`));
    const matterHref = history()!.querySelector('.contacts-matter-link')!.getAttribute('href')!;
    assert.equal(matterHref, `#/matter/${matter}`);
    page.go(href);
    await page.until(() => find('.calls-transcript')?.textContent === northbank.voicemail.body, 'the checked transcript');
    assert.deepEqual(page.requests.findLast(({ operation }) => operation === 'call_get')?.input, { message, revision: 1 });

    page.go(contact);
    await page.until(() => history() !== undefined, 'the contact history on return');
    await history()!.querySelector('.contacts-matter-link')!.fire('click');
    page.go(matterHref);
    const detail = `[data-matter][data-shows="${matter}"]`;
    await page.until(() => find(detail)?.textContent.includes(privateNote) === true, 'the linked Brief matter and its private note');
    assert.ok(q(detail).textContent.includes(northbank.matters.pour.title));
    const read = await owner.call('matter_get', { matter });
    assert.equal(read.result, 'matter');
    const source = (read.messages as { message: string; link: string }[]).find((one) => one.message === message);
    assert.ok(source);
    const space = `${detail} [data-message-source="${source.link}"]`;
    await click(`${space} button`);
    await page.until(() => find(`${space} a[href="${href}"]`) !== null, 'the same checked Brief original');
    return { contact, matter, message, revision: 1, link: source.link, href };
  }
  return { page, q, find, click, watch, action, openMatterIssue, openRowIssue, traceCustomer };
}

async function checkNamedAgent(install: Reachable, owner: Screen, matter: Matter, issueUrl: string) {
  const name = 'Northbank fictional issue follow-up';
  const created = await owner.call('agent_create', { name, level: 'prepare' });
  assert.equal(created.result, 'created');
  const { id } = created.agent as { id: string };
  const prepare = await agentConnection(install, String(created.token));
  try {
    assert.equal((await prepare.call('github_issue_link_status', { matter: matter.id })).result, 'not_allowed');
  } finally {
    await prepare.close();
  }
  const grant = await owner.call('agent_set', { agent: id, level: 'act' });
  assert.equal(grant.result, 'act_granted');
  const token = String(grant.token);
  const cli = commandLine(install);
  assert.equal(await cli.run(['--install', install.origin, 'mcp', '--token'], [token]), 0);
  const bridge = new Client({ name: 'northbank-github-sync-test', version: '1' });
  const transport = new StdioClientTransport({
    command: process.execPath, args: [path.join(REPOSITORY, 'modules/cli/src/bin.ts'), 'mcp', '--agent', name],
    env: { ...getDefaultEnvironment(), DILIGENT_HOME: cli.home },
  });
  const direct = await agentConnection(install, token);
  const bridgeCall = async (name: string, args: Record<string, unknown> = {}) => {
    const response = await bridge.callTool({ name, arguments: args });
    assert.ok(isAnswer(response.structuredContent));
    return response.structuredContent;
  };
  try {
    await bridge.connect(transport);
    assert.deepEqual((await direct.call('whoami')).agent, { id, name, level: 'act' });
    assert.deepEqual(await bridgeCall('whoami'), await direct.call('whoami'));
    const target = { matter: matter.id };
    const link = await direct.call('github_issue_link_status', target);
    assert.deepEqual([link.result, link.url, link.state], ['issue_link_status', issueUrl, 'closed']);
    assert.deepEqual(Object.keys(link).sort(), ['description', 'last_verified_at', 'matter', 'result', 'state', 'url']);
    assert.deepEqual(await bridgeCall('github_issue_link_status', target), link);
    const deniedPost = { ...target, body: 'Unauthorized fictional post.', confirm: true, request_id: crypto.randomUUID() };
    assert.equal((await direct.call('github_issue_comment', deniedPost)).result, 'not_allowed');
    assert.equal((await bridgeCall('github_issue_comment', deniedPost)).result, 'not_allowed');

    const doneInput = { ...target, version: matter.version, request_id: crypto.randomUUID() };
    const done = await direct.call('matter_done', doneInput);
    assert.equal(done.result, 'changed');
    assert.deepEqual(await bridgeCall('matter_done', doneInput), done);
    assert.equal(((await owner.call('matter_get', target)).matter as Matter).state, 'done');
    assert.deepEqual(await bridgeCall('github_issue_link_status', target), link);
    const undoInput = { ...target, done_version: done.done_version, request_id: crypto.randomUUID() };
    const undo = await bridgeCall('matter_undo_done', undoInput);
    assert.equal(undo.result, 'changed');
    assert.deepEqual(await direct.call('matter_undo_done', undoInput), undo);
    const restored = (await owner.call('matter_get', target)).matter as Matter;
    assert.deepEqual([restored.state, restored.version, restored.notes], [matter.state, matter.version + 2, privateNote]);
    assert.deepEqual(await direct.call('github_issue_link_status', target), link);
    return { pid: transport.pid, link, done: doneInput.request_id, undo: undoInput.request_id };
  } finally {
    try { await bridge.close(); } finally { await direct.close(); }
    assert.equal(await cli.run(['mcp', '--forget', name]), 0);
  }
}

test('mounted Northbank customer issue sync recovers one marked comment after a Host restart', { timeout: 180_000 }, async (t) => {
  const provider = await startInstall({ testEntry: 'modules/host/test/helpers/github-entry.ts' });
  let host: Awaited<ReturnType<typeof startInstallOnDisk>> | undefined;
  let providerClosed = false;
  t.after(async () => {
    try { await host?.close(); } finally { if (!providerClosed) await provider.close(); }
  });
  assert.equal(new URL(provider.origin).hostname, '127.0.0.1');
  // The stand-in page only fetches from its Host. Provider controls use the
  // original fetch directly against this separately started loopback origin.
  const localFetch = globalThis.fetch;
  const providerRequest = (suffix = '', init?: RequestInit) => localFetch(new URL(providerPath + suffix, provider.origin), {
    ...init, redirect: 'manual', signal: AbortSignal.timeout(12_000),
  });
  type ProviderCall = { operation: string; variables: { input?: Record<string, unknown> } };
  const observed = async (suffix = '') => {
    const response = await providerRequest(suffix);
    assert.equal(response.status, 200);
    return (await response.json() as { requests: ProviderCall[] }).requests;
  };
  const remote = async (body: string, suffix = '') => {
    assert.equal((await providerRequest(suffix, { method: 'POST', body })).status, 204);
  };
  const mutationName = ({ operation }: ProviderCall) => ['Create', 'EditIssue', 'AddComment', 'ChangeIssueMember'].includes(operation);
  const mutations = async () => (await observed()).filter(mutationName);
  await remote(`remote issue ${number} ${issueTitle}`);

  const folder = newFolder('northbank-github-sync');
  const setupCode = madeUp('setup');
  const password = madeUp('password');
  const signInKey = madeUpKey();
  async function start() {
    host = await startInstallOnDisk(folder, setupCode, 'modules/app/test/helpers/northbank-github-sync-entry.ts', signInKey);
    assert.equal(new URL(host.origin).hostname, '127.0.0.1');
    assert.equal((await host.fetch('/__test/northbank-github-provider', { method: 'POST', body: provider.origin })).status, 204);
    return host;
  }
  async function proveClosed(origin: string) {
    await assert.rejects(localFetch(origin, { redirect: 'manual', signal: AbortSignal.timeout(2_000) }), (error: unknown) => {
      assert.ok(error instanceof TypeError);
      assert.equal((error.cause as NodeJS.ErrnoException).code, 'ECONNREFUSED');
      return true;
    });
  }
  async function stop() {
    assert.ok(host);
    const origin = host.origin;
    await host.close();
    host = undefined;
    await proveClosed(origin);
  }

  const first = await start();
  const { getPlatformProxy } = await import('wrangler');
  const seedDb = await getPlatformProxy<{ DB: Database }>({
    configPath: path.join(REPOSITORY, 'wrangler.jsonc'), envFiles: [path.join(newFolder('no-secrets'), '.env')],
    persist: { path: path.join(folder, 'v3') }, remoteBindings: false,
  });
  let matters: Map<string, string>;
  try {
    matters = await seedNorthbank({ ...first, database: async () => seedDb.env.DB }, password);
  } finally {
    await seedDb.dispose();
  }
  const matter = matters.get('pour')!;
  const createMatter = matters.get('steel')!;
  assert.ok(matter && createMatter && createMatter !== matter);
  const owner = screen(first);
  assert.equal((await owner.call('sign_in', { password })).result, 'signed_in');
  const detail = (await owner.call('matter_get', { matter })).matter as Matter;
  assert.equal((await owner.call('matter_edit', { matter, version: detail.version, notes: privateNote })).result, 'changed');
  assert.deepEqual((await owner.call('github_issue_status')).issues, []);

  const mounted = await mount(first, owner);
  let identity: Awaited<ReturnType<typeof mounted.traceCustomer>>;
  let attachment: { input: Record<string, unknown>; answer: Answer };
  let creation: { input: Record<string, unknown>; answer: Answer };
  let statusChange: { input: Record<string, unknown>; answer: Answer };
  let attemptedComment: { input: Record<string, unknown>; answer: Answer };
  try {
    const { page, q, find, click, watch, action, openMatterIssue, openRowIssue, traceCustomer } = mounted;
    const attach = watch('github_issue_attach', matter);
    const read = watch('github_issue_read', matter);
    const update = watch('github_issue_update', matter);
    const posted = watch('github_issue_comment', matter);
    identity = await traceCustomer(matter);
    await openMatterIssue(matter);
    await page.until(() => !q('[data-github-link-existing]').hidden, 'private destination and existing-issue choice');
    await click('[data-github-link-existing]');
    const issueNumber = q('[data-github-recovery] input') as PageNode & { oninput(): void };
    Object.defineProperties(issueNumber, {
      valueAsNumber: { get: () => Number(issueNumber.value) },
      reportValidity: { value: () => /^[1-9]\d*$/.test(issueNumber.value) },
    });
    await click('[data-github-check-unlinked]');
    await page.until(() => find('[data-github-unlinked] button')?.textContent === `#${number} · ${issueTitle} · Open`, 'the exact unlinked issue in the picker');
    await click('[data-github-unlinked] button');
    await page.until(() => !q('[data-github-confirm]').hidden, 'reviewed existing issue');
    issueNumber.value = String(number + 1);
    issueNumber.oninput();
    assert.equal(q('[data-github-confirm]').hidden, true);
    await click('[data-github-confirm]');
    assert.equal(page.requests.some(({ operation }) => operation === 'github_issue_attach'), false);
    assert.deepEqual((await owner.call('github_issue_status', { matter })).issues, []);
    await click('[data-github-unlinked] button');
    await page.until(() => !q('[data-github-confirm]').hidden, 'reviewed issue after reselecting');
    assert.equal(q('[data-github-confirm]').textContent, 'Link this issue');
    await click('[data-github-confirm]');
    await page.until(() => find(actions) !== null, 'the attached issue');
    attachment = attach();
    const { request_id: attachId, ...attachInput } = attachment.input;
    assert.equal(typeof attachId, 'string');
    assert.deepEqual(attachInput, { matter, number, issue_id: issueId, confirm: true, repository_id });
    assert.equal(attachment.answer.result, 'issue_attached');
    assert.deepEqual([read().answer.issue_id, read().answer.state], [issueId, 'open']);
    assert.deepEqual(await mutations(), []);
    await click('[data-github-close]');

    const create = watch('github_issue_create', createMatter);
    page.go(`#/matter/${createMatter}`);
    await openMatterIssue(createMatter);
    await page.until(() => !q('[data-github-confirm]').hidden, 'create confirmation for a separate unlinked matter');
    q('[id="github-issue"] [name="title"]').value = approved.title;
    q('[id="github-issue"] [name="body"]').value = approved.body;
    Object.defineProperty(q('[id="github-issue"] form'), 'reportValidity', { value: () => true });
    assert.deepEqual(await mutations(), []);
    await click('[data-github-confirm]');
    await page.until(() => find(actions) !== null, 'the new issue receipt');
    creation = create();
    const { request_id: createId, ...createInput } = creation.input;
    assert.equal(typeof createId, 'string');
    assert.deepEqual(createInput, { matter: createMatter, repository: 'example-org/private-tasks', repository_id, ...approved, confirm: true });
    assert.equal(creation.answer.result, 'issue_created');
    assert.equal(creation.answer.number, 26);
    const afterCreate = await observed();
    assert.deepEqual(await owner.call('github_issue_create', creation.input), creation.answer);
    assert.deepEqual(await observed(), afterCreate);
    await click('[data-github-close]');

    await openRowIssue(matter);
    await action('Change GitHub status');
    await action('Update issue on GitHub');
    assert.match(q(actions).textContent, /Choose a status first/);
    assert.equal(page.requests.some(({ operation }) => operation === 'github_issue_update'), false);
    q(`${actions} select`).value = '1';
    await action('Update issue on GitHub');
    statusChange = update();
    const { request_id: statusId, ...statusInput } = statusChange.input;
    assert.equal(typeof statusId, 'string');
    assert.deepEqual(statusInput, { matter, state: 'closed', reason: 'completed', confirm: true });
    assert.equal(statusChange.answer.result, 'issue_updated');
    assert.deepEqual([read().answer.state, read().answer.close_reason], ['closed', 'completed']);
    assert.match(q('[data-github-sync]').textContent, /Closed on GitHub/);

    await remote(`remote open ${number}`);
    await click('[data-github-close]');
    await openRowIssue(matter);
    assert.equal(read().answer.state, 'open');
    assert.match(q('[data-github-sync]').textContent, /Open on GitHub/);
    await action('Change GitHub status');
    q(`${actions} select`).value = '2';
    await remote(`remote closed ${number} duplicate`);
    const beforeConflict = await mutations();
    await action('Update issue on GitHub');
    assert.equal(update().answer.result, 'issue_conflict');
    assert.deepEqual(update().answer.local, { state: 'closed', close_reason: 'not_planned' });
    assert.deepEqual(update().answer.remote, { state: 'closed', close_reason: 'duplicate' });
    assert.match(q('[data-github-sync]').textContent, /Your change was closed as not planned\. GitHub shows closed as duplicate\./);
    assert.deepEqual(await mutations(), beforeConflict);

    await remote('hold_comment');
    await action('Add GitHub comment');
    q(`${actions} textarea`).value = comment;
    assert.deepEqual(await mutations(), beforeConflict);
    const posting = action('Post comment to GitHub');
    try {
      const held = (await observed('?wait')).filter(mutationName);
      assert.deepEqual(held.map(({ operation }) => operation), ['Create', 'EditIssue', 'AddComment']);
      assert.match(q(actions).textContent, /Checking GitHub/);
      // The fake saves on release, then deliberately loses the response.
      await remote('lost_comment');
    } finally {
      try { await remote('', '?release'); } finally { await posting; }
    }
    attemptedComment = posted();
    const { request_id: commentId, ...commentInput } = attemptedComment.input;
    assert.equal(typeof commentId, 'string');
    assert.deepEqual(commentInput, { matter, body: comment, confirm: true });
    assert.equal(attemptedComment.answer.result, 'comment_unknown');
    assert.equal(attemptedComment.answer.recoverable, true);
    assert.match(q(actions).textContent, /check again without posting/);

    await remote(`remote comment ${number} ${comment}`);
    await remote('hide_comments');
    await click('[data-github-close]');
    await openRowIssue(matter);
    assert.equal(read().answer.pending_comment, comment);
    assert.deepEqual(read().answer.comments, [incoming]);
    await action('Check pending comment');
    assert.equal(q(`${actions} textarea`).value, comment);
    await action('Check comment on GitHub');
    assert.equal(posted().input.recover_only, true);
    assert.equal(posted().answer.result, 'comment_unknown');
    assert.equal(posted().answer.recoverable, true);
    assert.equal((await mutations()).length, 3);
    await page.idle();
    assert.deepEqual(page.failures, []);
  } finally {
    await mounted.page.close();
  }

  const beforeStop = await observed();
  await stop();
  assert.deepEqual(await observed(), beforeStop, 'the provider and its request history survived the first Host shutdown');
  const second = await start();
  assert.notEqual(second.origin, first.origin);
  const resumed = screen(second);
  assert.equal((await resumed.call('sign_in', { password })).result, 'signed_in');
  const reopened = await mount(second, resumed);
  let recovery: { input: Record<string, unknown>; answer: Answer };
  try {
    const { page, q, click, watch, action, openRowIssue, traceCustomer } = reopened;
    const read = watch('github_issue_read', matter);
    const recovered = watch('github_issue_comment', matter);
    assert.deepEqual(await traceCustomer(matter), identity);
    await openRowIssue(matter);
    assert.equal(read().answer.pending_comment, comment);
    assert.deepEqual(read().answer.comments, [incoming]);
    await action('Check pending comment');
    assert.equal(q(`${actions} textarea`).value, comment);
    await remote('paged');
    await action('Check comment on GitHub');
    recovery = recovered();
    assert.deepEqual([recovery.answer.result, recovery.answer.comment_id, recovery.answer.reconciled], ['comment_added', outgoing.id, true]);
    assert.deepEqual([recovery.input.matter, recovery.input.body, recovery.input.confirm, recovery.input.recover_only], [matter, comment, true, true]);
    assert.notEqual(recovery.input.request_id, attemptedComment.input.request_id);
    assert.equal(read().answer.pending_comment, null);
    assert.equal(read().answer.issue_id, issueId);
    assert.deepEqual((read().answer.comments as typeof incoming[]).sort((a, b) => a.direction.localeCompare(b.direction)), [incoming, outgoing]);
    assert.deepEqual(q('[data-github-sync]').querySelectorAll('li').map((node) => node.textContent), [comment, comment]);
    assert.ok(!q('[id="github-issue"]').textContent.includes(privateNote));
    await click('[data-github-close]');
    await page.idle();
    assert.deepEqual(page.failures, []);
  } finally {
    await reopened.page.close();
  }

  const beforeReplay = await observed();
  assert.deepEqual(await resumed.call('github_issue_comment', recovery.input), recovery.answer);
  assert.deepEqual(await resumed.call('github_issue_create', creation.input), creation.answer);
  assert.deepEqual(await resumed.call('github_issue_attach', attachment.input), attachment.answer);
  assert.deepEqual(await resumed.call('github_issue_update', statusChange.input), statusChange.answer);
  const { repository, url } = attachment.answer;
  const receipt = { matter, number, repository_id, repository };
  assert.deepEqual((await resumed.call('github_issue_status', { matter })).issues, [receipt]);
  assert.equal(url, `https://github.com/${repository}/issues/${number}`);
  const current = (await resumed.call('matter_get', { matter })).matter as Matter;
  const agent = await checkNamedAgent(second, resumed, current, String(url));
  assert.ok(agent.pid);
  assert.throws(() => process.kill(agent.pid!, 0), { code: 'ESRCH' });
  assert.deepEqual(await observed(), beforeReplay, 'replay, denied operations, named link reads and Done/Undo never reached the provider');

  const providerCalls = await observed();
  const writes = providerCalls.filter(mutationName);
  assert.deepEqual(writes.map(({ operation }) => operation), ['Create', 'EditIssue', 'AddComment']);
  assert.deepEqual(writes[0]!.variables.input, { repositoryId: 'R_synthetic', ...approved });
  assert.deepEqual(writes[1]!.variables.input, { id: issueId, state: 'CLOSED', stateReason: 'COMPLETED' });
  const commentInput = writes[2]!.variables.input!;
  assert.equal(commentInput.subjectId, issueId);
  const marked = /^<!-- diligent-comment:([0-9a-f-]{36}) -->\n\n(.+)$/s.exec(String(commentInput.body));
  assert.ok(marked);
  assert.equal(marked[2], comment);
  assert.deepEqual(Object.keys(commentInput).sort(), ['body', 'subjectId']);
  const exported = JSON.stringify({ providerCalls, incoming, outgoing });
  for (const fragment of [privateNote, 'FICTION-471', northbank.contact.email, northbank.contact.sameNameEmail,
    ...[...northbank.mail, northbank.text, northbank.voicemail].flatMap(({ body, quote }) => [body, quote])]) {
    assert.ok(!exported.includes(fragment), `Private material reached the fictional issue: ${fragment}`);
  }
  await stop();
  await provider.close();
  providerClosed = true;
  await proveClosed(provider.origin);
  const confirmedRequests = { attach: attachment.input.request_id, create: creation.input.request_id, status: statusChange.input.request_id,
    post: attemptedComment.input.request_id, recover: recovery.input.request_id };
  t.diagnostic(JSON.stringify({ identity, issues: [number, creation.answer.number], attachment: receipt, confirmedRequests,
    providerRequests: providerCalls.length, mutations: writes.map(({ operation }) => operation),
    comments: [incoming.id, outgoing.id], agent, shutdown: 'both Hosts and the provider refused connections, CLI bridge exited' }));
});
