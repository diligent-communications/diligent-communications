import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { standInIndexedDB } from './helpers/stand-in-indexeddb.ts';
import { standInWebLocks } from './helpers/stand-in-web-locks.ts';

const { smsDraftStore } = await import(new URL('../public/sms-drafts.js', import.meta.url).href);

test('a stalled Host request releases other SMS drafts and cannot publish after approval changes', async (t) => {
  for (const method of ['status', 'route', 'finalize', 'disposition', 'replace'] as const) {
    await t.test(method, async () => {
      const win = { indexedDB: standInIndexedDB(), navigator: { locks: standInWebLocks() } };
      const started = Promise.withResolvers<void>();
      const reply = Promise.withResolvers<object>();
      const waiting = () => { started.resolve(); return reply.promise; };
      const tab = smsDraftStore(win, 'owner-session', () => true, waiting, waiting);
      const peer = smsDraftStore(win, 'owner-session', () => true, waiting, waiting);
      const choice = { party: 'sampleparty', to: '+13605550131', line: 'sampleline' };
      const mount = { key: 'original', sourceLine: choice.line, origin: { kind: 'conversation', thread: 'samplethread' } };
      const input = { intent: 'intentnew', request_id: 'requestnew', replaces: 'intentprevious', text: 'Exact fictional reply.' };
      const terminal = { result: 'found', status: { state: 'sent', intent: input.intent }, hold: null, replaced_by: null, retry: null };
      const replacementProof = { scope: mount, choice, path: [{ intent: input.replaces, answer: {} }], source: {} };
      const approval = { input, choice, accepted: method === 'finalize', draftVersion: 'draftversion', replacementProof,
        rollback: { accepted: true, input: { intent: input.replaces } } };
      const draft = { version: approval.draftVersion, text: input.text, conflicts: [] };
      const slot = JSON.stringify([choice.party, choice.to, choice.line]);
      const record = { active: approval, drafts: { [slot]: draft } };
      await tab.update(mount.key, () => record);
      let published = false;
      const observe = () => { published = true; return true; };
      const operations = {
        status: () => tab.readSmsStatus(mount.key, mount, input.intent),
        route: () => tab.inspectSms(mount.key, { input, mount, purpose: 'route', path: [{ intent: input.intent, answer: terminal }] }, observe),
        finalize: () => tab.finalizeSms(mount.key, { input, terminal, mount }, () => observe()),
        disposition: () => tab.readSmsReplacementDisposition(mount.key, input),
        replace: () => tab.sendSmsReplacement(mount.key, input, replacementProof, () => true),
      };
      const operation = operations[method]();
      const controller = new AbortController();
      let result;
      try {
        await Promise.race([started.promise, setTimeout(2000, undefined, { signal: controller.signal }).then(() => assert.fail('Host request never started'))]);
        await Promise.race([
          peer.update('other-conversation', () => ({ drafts: { [slot]: { ...draft, text: 'Independent draft.' } } })),
          setTimeout(2000, undefined, { signal: controller.signal }).then(() => assert.fail('The stalled Host request blocked another draft')),
        ]);
        await peer.update(mount.key, () => ({ ...record, active: { ...approval, input: { ...input, request_id: 'differentrequest' } } }));
      } finally {
        controller.abort();
        reply.resolve(method === 'replace' ? { result: 'accepted' } :
          { result: 'verified', snapshot: terminal, kept: { result: 'accepted' }, target: mount.origin });
        result = await operation;
      }
      assert.equal(published, false);
      if (method === 'route' || method === 'finalize') assert.equal(result, false);
      else assert.equal(result.result, 'unavailable');
      assert.equal((await tab.read('other-conversation')).drafts[slot].text, 'Independent draft.');
      assert.equal((await tab.read(mount.key)).active.input.request_id, 'differentrequest');
    });
  }
});

test('replacement proofs name the predecessor by identity and keep only the new bytes', async () => {
  const win = { indexedDB: standInIndexedDB(), navigator: { locks: standInWebLocks() } };
  const calls: { kind: 'inspect' | 'replace'; data: Record<string, unknown> }[] = [];
  const inspect = async (data: Record<string, unknown>) => {
    calls.push({ kind: 'inspect', data });
    return { result: 'verified', snapshot: { status: { state: 'sent' } }, kept: { result: 'accepted' }, target: mount.origin };
  };
  const replace = async (data: Record<string, unknown>) => {
    calls.push({ kind: 'replace', data });
    return { result: 'accepted' };
  };
  const tab = smsDraftStore(win, 'owner-session', () => true, inspect, replace);
  const choice = { party: 'sampleparty', to: '+13605550131', line: 'sampleline' };
  const mount = { key: 'original', sourceLine: choice.line, origin: { kind: 'conversation', thread: 'samplethread' } };
  const huge = 'a'.repeat(43_000);
  const predecessorInput = {
    intent: 'intentprevious', request_id: 'requestprevious', line: choice.line, phone: 'samplephone',
    sender_binding: 'samplebinding', to: choice.to, revision: 'samplerevision', confirm: true,
    text: 'Old text.', attachments: huge,
  };
  const input = {
    intent: 'intentnew', request_id: 'requestnew', replaces: predecessorInput.intent, line: choice.line,
    phone: 'samplephone', sender_binding: 'samplebinding', to: choice.to, revision: 'samplerevision',
    confirm: true, text: 'New text.', attachments: huge,
  };
  const replacementProof = { scope: mount, choice, path: [{ intent: input.replaces, answer: {} }], source: {} };
  const approval = {
    input, choice, accepted: false, draftVersion: 'draftversion', replacementProof,
    rollback: { accepted: true, input: predecessorInput },
  };
  const slot = JSON.stringify([choice.party, choice.to, choice.line]);
  await tab.update(mount.key, () => ({
    active: approval, drafts: { [slot]: { version: approval.draftVersion, text: input.text, conflicts: [] } },
  }));

  assert.equal((await tab.sendSmsReplacement(mount.key, input, replacementProof, () => true)).result, 'accepted');
  const sent = calls.find((one) => one.kind === 'replace')!.data;
  const sentProof = JSON.parse(String(sent.proof));
  assert.deepEqual(sentProof.approval, { intent: predecessorInput.intent, request_id: predecessorInput.request_id });
  assert.equal(sentProof.approval.attachments, undefined);
  assert.ok(Buffer.byteLength(JSON.stringify(sent)) < 65_536);

  calls.length = 0;
  assert.equal((await tab.readSmsReplacementDisposition(mount.key, input)).result, 'kept');
  const inspectData = calls.find((one) => one.kind === 'inspect')!.data;
  assert.equal(inspectData.approval, undefined);
  assert.ok(Buffer.byteLength(JSON.stringify({ proof: JSON.stringify(inspectData) })) < 65_536);
});
