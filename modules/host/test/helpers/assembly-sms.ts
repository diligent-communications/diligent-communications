import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { madeUp, startInstall } from './local-install.ts';
import { post, screen } from './ways.ts';

export const assemblyEntry = 'modules/host/test/helpers/assembly-sms-entry.ts';
export const recipient = '+13605550131';
export const cookieOf = (owner: ReturnType<typeof screen>) => [...owner.cookies].map(([key, value]) => `${key}=${value}`).join('; ');

export async function hostedSms(t: TestContext, enabled = true) {
  const install = await startInstall({ testEntry: assemblyEntry, vars: enabled ? { HOSTED_SMS: 'on' } : {} });
  t.after(() => install.close());
  const owner = screen(install);
  const password = madeUp('password');
  assert.equal((await owner.call('password_set', { code: install.setupCode, password })).result, 'set');
  const second = async () => {
    const way = screen(install);
    assert.equal((await way.call('sign_in', { password })).result, 'signed_in');
    return way;
  };
  const paired = await owner.call('capture_pair_start', { name: 'Fictional phone', kind: 'phone' });
  assert.equal(paired.result, 'pair_this');
  const { answer } = await post(install, 'capture_pair_finish', { code: paired.code });
  assert.equal(answer.result, 'paired');
  const line = String(answer.line);
  const token = String(answer.token);
  const phone = screen(install, token);
  const db = await install.database();
  const seed = async (thread: string) => {
    const added = await phone.call('text_add', { line, provider_id: thread, thread, via: 'sms', direction: 'in',
      happened_at: new Date(Date.now() - 1000).toISOString(), with: recipient, sender: recipient, words: 'Is the sample ready?', attachments: 0 });
    assert.equal(added.result, 'added', added.description);
    return { origin: 'conversation', thread, source_line: line };
  };
  const draft = async (source: Awaited<ReturnType<typeof seed>>, way = owner, text = 'The sample is ready.') => {
    const preview = await way.call('text_send_preview', source);
    assert.equal(preview.result, 'eligible', JSON.stringify(preview));
    const { revision, to, line, phone, sender_binding } = (preview.choices as Record<string, string>[])[0]!;
    const saved = await way.call('text_draft_save', { ...source, revision, to, line, phone, sender_binding, text });
    assert.equal(saved.result, 'saved', JSON.stringify(saved));
    return { id: saved.id, version: saved.version, digest: saved.digest };
  };
  const queue = async (source: Awaited<ReturnType<typeof seed>>, way = owner) => {
    const input = { ...await draft(source, way), confirm: true };
    const accepted = await way.call('text_send', input);
    assert.equal(accepted.result, 'accepted', JSON.stringify(accepted));
    return { protocol: 2, intent: String(accepted.intent), attempt: String(accepted.attempt) };
  };
  const claimInput = async (pair: Awaited<ReturnType<typeof queue>>, part_count = 1) => {
    const read = await phone.call('text_send_read', pair);
    assert.equal(read.result, 'read', JSON.stringify(read));
    return { ...pair, digest: read.digest, part_count };
  };
  return { install, db, owner, second, phone, token, line, password, seed, draft, queue, claimInput };
}
