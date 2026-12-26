import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { connect } from '../../connections/test/helpers/connect.ts';
import { PRETEND_ACCOUNTS, pretendSetup } from '../../connections/test/helpers/pretend-google.ts';
import { madeUp, newFolder, REPOSITORY, startInstall } from '../../host/test/helpers/local-install.ts';
import { screen } from '../../host/test/helpers/ways.ts';
import { PART_TABLES } from '../../host/src/parts.ts';

const deployed = { commit: '41e51425ef6f4f07e1a8e9010c5cc1c35afc2e36', tree: '85602d88341ae76ed83548a114e062b3deb3be18' };
const candidate = { commit: '606574b6fcd1d61d6e241d31e4a9a87cfe59706f', tree: '7287513c6e4a8333b2e99bd4a5f09af1f36c6008' };
const gitOptions = { cwd: REPOSITORY, env: { ...process.env, GIT_NO_LAZY_FETCH: '1' }, encoding: 'utf8' } as const;
const fixtureImport = JSON.stringify(path.resolve(import.meta.dirname, 'helpers/mail-rollback-entry.ts').replaceAll('\\', '/'));
const accountId = PRETEND_ACCOUNTS.work;

function fixtureSource(root: string, historical: boolean) {
  const from = (file: string) => JSON.stringify(`${root}/modules/${file}`);
  return `import { program } from ${from('host/src/worker.ts')};
import { gmailReader } from ${from('sources/src/reader.ts')};
import { pretendGoogle } from ${from('connections/test/helpers/pretend-google.ts')};
import { mailRollbackProvider } from ${fixtureImport};
const sub = ${JSON.stringify(accountId)};
const fixture = mailRollbackProvider(sub);
const google = pretendGoogle({ gmail: fixture.gmail, behave(form) {
  // One synthetic mailbox with the same modify grant across isolate swaps.
  if (form.grant_type === 'refresh_token' && form.refresh_token?.startsWith('pretend-lasting.' + sub + '.')) {
    return { fields: { access_token: 'pretend-short.' + sub + '.rollback-fixture', expires_in: 3599,
      scope: 'https://www.googleapis.com/auth/gmail.modify', token_type: 'Bearer' } };
  }
  return 'answer';
} });
export default fixture.entry(program(gmailReader, google, undefined, undefined, ${historical ? 'undefined, ' : ''}'(SELECT at FROM fixture_clock)'));
`;
}

function historicalEntry(pin: typeof candidate, dependencies: string[]) {
  assert.equal(execFileSync('git', ['show', '-s', '--format=%H %T', pin.commit], gitOptions).trim(), `${pin.commit} ${pin.tree}`);
  const lock = execFileSync('git', ['rev-parse', 'HEAD:package-lock.json'], gitOptions).trim();
  assert.equal(execFileSync('git', ['rev-parse', `${pin.commit}:package-lock.json`], gitOptions).trim(), lock);
  const folder = newFolder('mail-rollback-source');
  const archive = path.join(folder, 'source.tar');
  execFileSync('git', ['archive', '--format=tar', `--output=${archive}`, pin.commit, 'modules', 'contracts', 'package.json'], gitOptions);
  execFileSync('tar', ['-xf', archive, '-C', folder]);
  const link = path.join(folder, 'node_modules');
  symlinkSync(path.join(REPOSITORY, 'node_modules'), link, 'junction');
  dependencies.push(link);
  const entry = path.join(folder, 'fixture.ts');
  writeFileSync(entry, fixtureSource('.', true));
  return entry;
}

for (const original of [true, false]) {
  const name = original ? 'recorded candidate exposes both historical Mail rollback gaps' : 'Mail survives rollback to the deployed Worker and reopening the successor';
  test(name, async (t) => {
    if ([deployed, candidate].some(({ commit }) => spawnSync('git', ['cat-file', '-e', `${commit}^{commit}`], gitOptions).status !== 0)) {
      assert.equal(execFileSync('git', ['rev-parse', '--is-shallow-repository'], gitOptions).trim(), 'true');
      t.skip('The pinned Mail commits are absent from this shallow checkout.');
      return;
    }
    const dependencies: string[] = [];
    const old = historicalEntry(deployed, dependencies);
    const install = await startInstall({ pretendGoogle: true, testEntry: old });
    t.after(async () => {
      await install.close();
      for (const link of dependencies) unlinkSync(link);
    });
    const prior = historicalEntry(candidate, dependencies);
    const successor = path.join(newFolder('mail-rollback-successor'), 'fixture.ts');
    writeFileSync(successor, fixtureSource(REPOSITORY.replaceAll('\\', '/'), false));
    let db = await install.database();
    const first = new Date().toISOString();
    const cutoff = new Date(Date.parse(first) + 24 * 60 * 60_000);
    const beforeCutoff = new Date(cutoff.getTime() - 1);
    await db.prepare('CREATE TABLE fixture_clock (at TEXT NOT NULL) STRICT').run();
    await db.prepare('INSERT INTO fixture_clock VALUES (?)').bind(first).run();
    const fixture = (name: string, init?: RequestInit) => install.fetch(`/__test/${name}`, init);
    const swap = async (entry: string, state = fixture('mail-state').then((reply) => reply.text())) => {
      const body = await state;
      await install.changeWorker(entry, { useTestSignIn: true });
      assert.equal((await fixture('mail-state', { method: 'POST', body })).status, 204);
      db = await install.database();
    };
    const read = async <Row = Record<string, unknown>>(sql: string, ...values: unknown[]) =>
      (await db.prepare(sql).bind(...values).all<Row>()).results;
    const owner = screen(install);
    const password = madeUp('mail-rollback-password');
    assert.equal((await owner.call('password_set', { code: install.setupCode, password })).result, 'set');
    assert.equal((await connect(install, owner, { label: 'Fictional rollback mailbox', ...pretendSetup('rollback') }, accountId)).location,
      '/#/accounts?returned=connected');
    const [{ id: account }] = (await owner.call('account_list')).accounts as { id: string }[];
    assert.equal((await fixture('mail-seed', { method: 'POST' })).status, 204);
    const prepared = await owner.call('action_prepare', { account, thread: 'prepared-original', message: 'prepared-original', kind: 'reply', words: 'Ordinary prepared reply.' });
    assert.equal(prepared.result, 'prepared');
    const body = { account, kind: 'new', to: 'orders@example.test', subject: 'Fictional rollback order' };
    const existing = await owner.call('draft_save', { ...body, text: 'An unrelated owner draft.' });
    assert.equal(existing.result, 'saved');
    assert.equal((await fixture('lose-draft', { method: 'POST' })).status, 204);
    assert.equal((await owner.call('mail_send', { account, draft: existing.draft, version: existing.version })).result, 'outcome_unknown');
    const existingClaim = await read('SELECT * FROM effects_send_claims WHERE draft = ?', existing.draft);

    // Always write with the recorded candidate first. The successor has to
    // protect already-open copy claims and already-captured recovery text.
    await swap(prior);
    assert.equal((await owner.call('agent_mail_set', { account, name: 'Fictional Yard', mode: 'approved', policy_revision: 0 })).result, 'mail_policy_saved');
    const made = await owner.call('agent_create', { name: 'Fictional sending agent', level: 'prepare' });
    const agentId = (made.agent as { id: string }).id;
    const grant = await owner.call('agent_set', { agent: agentId, level: 'act' });
    assert.equal(grant.result, 'act_granted');
    const agent = screen(install, String(grant.token));
    const text = 'Keep this exact original draft.\n\nOn behalf of Fictional Yard';
    const copy = await owner.call('draft_save', { ...body, text });
    assert.equal(copy.result, 'saved');
    const where = { account, draft: copy.draft };
    const send = { ...where, version: copy.version, request_id: 'fixture-act-copy-send' };
    assert.equal((await owner.call('agent_mail_approval', { ...where, version: copy.version, policy_revision: 1, approved: true })).result, 'mail_approved');
    const policy = await owner.call('agent_mail_get', { ...where, version: copy.version });
    assert.equal(policy.approved, true);
    assert.equal((await fixture('lose-copy', { method: 'POST' })).status, 204);
    const unknown = await agent.call('mail_send', send);
    assert.deepEqual([unknown.result, unknown.gmail_draft_kept], ['outcome_unknown', true]);
    const claim = () => read('SELECT * FROM effects_send_claims WHERE draft = ?', copy.draft);
    const open = await claim();
    const history = () => owner.call('activity_list', { who: `agent:${agentId}` });
    const audit = await history();
    assert.equal((audit.entries as { operation: string; result: string }[]).filter(({ operation, result }) => operation === 'mail_send' && result === 'copy_claimed').length, 1);
    const recover = async (parent: string) => {
      const replyAttempt = `fixture-save-${parent}`;
      const receipt = `fixture-send-${parent}`;
      const key = { account, thread: parent, parent, receipt };
      const saved = await owner.call('draft_save', { account, kind: 'reply', thread: parent, message: parent, to: body.to,
        text: 'The original words to send.', guard_reply: 'guard', request_id: replyAttempt });
      assert.equal(saved.result, 'saved');
      const request = { account, draft: saved.draft, version: saved.version, reply_attempt: replyAttempt, request_id: receipt,
        recovery_words: `Private kept words for ${parent}`, recovery_patch: '{"fictional":"patch"}' };
      const sent = await owner.call('mail_send', request);
      assert.equal(sent.result, 'sent');
      assert.equal((await owner.call('brief_reply_recovery', key)).words, request.recovery_words);
      return { key, request, sent };
    };
    const expiring = await recover('expiry-original');
    const copies = () => read('SELECT receipt, words, quote_patch, expires_at FROM effects_reply_recovery ORDER BY receipt');
    const markers = () => read("SELECT words, expires_at FROM effects_prepared_replies WHERE account = '!reply-recovery' ORDER BY id");
    const captured = await copies();
    assert.deepEqual(captured, [{ receipt: expiring.key.receipt, words: expiring.request.recovery_words,
      quote_patch: expiring.request.recovery_patch, expires_at: cutoff.toISOString() }]);
    if (!original) {
      const installed = PART_TABLES.find(({ part }) => part === 'effects')!;
      for (const archive of [old, prior]) {
        const fence = pathToFileURL(path.join(path.dirname(archive), 'modules/effects/src/fence.ts'));
        const { effectsTables } = await import(fence.href) as { effectsTables: typeof installed };
        assert.equal(JSON.stringify(installed.steps.slice(0, effectsTables.steps.length)), JSON.stringify(effectsTables.steps),
          'every existing Effects ledger step has exactly the same SQL');
      }
      await swap(successor);
      assert.equal((await owner.call('whoami')).result, 'you');
      assert.deepEqual(await read("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'effects_%' ORDER BY name"), [
        { name: 'effects_copy_cannot_withdraw' },
        { name: 'effects_reply_recovery_arm_expiry' },
        { name: 'effects_reply_recovery_disarm_expiry' },
        { name: 'effects_reply_recovery_disconnect' },
        { name: 'effects_reply_recovery_expire' },
        { name: 'effects_reply_recovery_reset' },
        { name: 'effects_sms_items_end_session' },
      ]);
      assert.equal((await owner.call('brief_reply_recovery', expiring.key)).expires_at, cutoff.toISOString());
      assert.deepEqual(await copies(), captured);
      assert.deepEqual(await markers(), [{ words: 'Expiry marker', expires_at: cutoff.toISOString() }]);
      assert.deepEqual(await claim(), open);
    }
    await swap(old);
    assert.equal((await owner.call('action_get', { action: prepared.action })).words, 'Ordinary prepared reply.');
    assert.deepEqual((await owner.call('action_list')).actions, [prepared.action]);
    assert.equal((await owner.call('action_get', { action: `!reply-recovery:${expiring.key.receipt}` })).result, 'invalid_input');
    assert.equal((await owner.call('send_withdraw', { ...where, request_id: 'fixture-old-withdraw-copy' })).result,
      original ? 'sent' : 'outcome_unknown');
    const writes = await (await fixture('mail-writes')).json();
    assert.deepEqual(writes, original ? [['DELETE', `/gmail/v1/users/me/drafts/${copy.draft}`]] : []);
    assert.equal((await owner.call('draft_get', where)).text, original ? undefined : text);
    assert.deepEqual((await read('SELECT * FROM effects_send_claims WHERE draft = ?', existing.draft)).map(({ transport: _transport, reply_parent: _parent, ...row }) => row), existingClaim);
    assert.deepEqual(await history(), audit);

    await install.scheduled(beforeCutoff);
    assert.deepEqual(await copies(), captured);
    await install.scheduled(cutoff);
    assert.deepEqual(await copies(), original ? captured : []);
    if (original) {
      t.diagnostic(`${candidate.commit} → ${deployed.commit}: historical withdrawal deleted the original draft and the cutoff sweep retained the private recovery row`);
      return;
    }
    assert.deepEqual(await markers(), []);
    assert.deepEqual(await claim(), open);
    assert.equal((await owner.call('send_withdraw', { account, draft: existing.draft })).result, 'withdrawn');
    await db.prepare('UPDATE fixture_clock SET at = ?').bind(cutoff.toISOString()).run();
    await swap(successor);
    assert.deepEqual(await owner.call('agent_mail_get', { ...where, version: copy.version }), policy);
    assert.deepEqual(await agent.call('mail_send', send), unknown);
    assert.deepEqual(await history(), audit);
    assert.deepEqual(await owner.call('mail_send', expiring.request), expiring.sent);
    assert.equal((await owner.call('brief_reply_recovery', expiring.key)).result, 'recovery_unavailable');
    const status = await agent.call('send_status', where);
    assert.deepEqual([status.result, status.gmail_draft_kept], ['sent', true]);
    assert.deepEqual(await agent.call('mail_send', { ...send, request_id: 'fixture-copy-fresh-replay' }), status);
    assert.equal((await owner.call('draft_get', where)).text, text);
    assert.deepEqual(await (await fixture('mail-writes')).json(), []);

    const disconnect = await recover('disconnect-original');
    assert.equal((await markers()).length, 1);
    await swap(old);
    assert.equal((await owner.call('account_disconnect', { account })).result, 'disconnected');
    assert.deepEqual(await copies(), []);
    assert.deepEqual(await markers(), []);
    assert.equal((await connect(install, owner, { account, ...pretendSetup('reconnect') }, accountId)).location, '/#/accounts?returned=connected');
    await swap(successor);
    assert.equal((await owner.call('brief_reply_recovery', disconnect.key)).result, 'recovery_unavailable');
    const reset = await recover('reset-original');
    assert.equal((await markers()).length, 1);
    await swap(old);
    const state = await (await fixture('mail-state')).text();
    await install.changeSetupCode(madeUp('fixture-reset-code'));
    await swap(old, Promise.resolve(state));
    const replacementOwner = screen(install);
    assert.equal((await replacementOwner.call('password_set', { code: install.setupCode, password: madeUp('replacement-owner') })).result, 'set');
    assert.deepEqual(await copies(), []);
    assert.deepEqual(await markers(), []);
    await swap(successor);
    assert.equal((await replacementOwner.call('brief_reply_recovery', reset.key)).result, 'recovery_unavailable');
    assert.equal((await owner.call('brief_reply_recovery', reset.key)).result, 'not_signed_in');
    t.diagnostic(`${candidate.commit} → successor → ${deployed.commit} → successor: provider state, claim, approval and receipts read back across swaps`);
  });
}
