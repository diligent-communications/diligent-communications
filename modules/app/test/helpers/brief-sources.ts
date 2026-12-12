// Additional synthetic rows for look.ts brief-sources. Use the real capture
// operations for Calls and Texts; write only the test matters and their links.
import assert from 'node:assert/strict';
import { newMatterId, newMatterWrites } from '../../../brief/src/brief.ts';
import type { Install } from '../../../host/test/helpers/local-install.ts';
import { post } from '../../../host/test/helpers/ways.ts';
import type { Screen } from '../../../host/test/helpers/ways.ts';
import { linkWrite, newLinkId } from '../../../links/src/links.ts';
import { noticeWrite } from '../../../sources/src/sources.ts';
import { messageOf } from '../../../sources/test/helpers/pretend-mailbox.ts';
import { LATER } from '../../../sources/test/helpers/pretend-mails.ts';

export async function loadBriefSources(install: Install, person: Screen, mailbox: string): Promise<void> {
  const pair = await person.call('capture_pair_start', { name: 'Fixture dispatch', kind: 'phone' });
  assert.equal(pair.result, 'pair_this');
  const { answer: paired } = await post(install, 'capture_pair_finish', { code: pair.code });
  assert.equal(paired.result, 'paired');
  const line = String(paired.line);
  const now = new Date();
  const ago = (hours: number) => new Date(now.getTime() - hours * 3_600_000).toISOString();
  const database = await install.database();
  type Seed = { message: string; sent: string; quote: string };

  async function call(label: string, hours: number, via?: 'missed' | 'voicemail'): Promise<Seed> {
    const sent = ago(hours);
    const result = await person.call('call_add', {
      request_id: crypto.randomUUID(), line, provider_id: `brief-${label}`,
      happened_at: sent, direction: 'in', via, with: 'Fixture dispatch',
      ...(via === 'voicemail' ? { words: 'Synthetic voice message.', words_by: 'Fixture transcriber' } : {}),
    });
    assert.equal(result.result, 'added', label);
    return { message: String(result.message), sent, quote: 'A fixture call was logged.' };
  }

  const sms = await person.call('text_add', {
    line, provider_id: 'brief-sms', thread: 'brief-sms', happened_at: ago(5),
    via: 'sms', direction: 'in', with: 'Fixture dispatch', sender: 'Fixture dispatch',
    words: 'Synthetic SMS.', attachments: 0,
  });
  assert.equal(sms.result, 'added');

  async function email(label: string, hours: number, gone = false): Promise<Seed> {
    const mail = messageOf({
      ...LATER.landed, account: mailbox, provider_id: `brief-${label}`, hoursAgo: hours,
      hints: ['INBOX', 'voicemail'],
    }, now);
    const write = noticeWrite({ ...mail, reachable: gone ? 'gone' : 'yes' });
    await database.prepare(write.sql).bind(...write.values).run();
    return { message: mail.id, sent: mail.happened_at, quote: 'An email copy of a synthetic voicemail.' };
  }

  const cases = [
    { links: [await call('voicemail', 6, 'voicemail')] },
    { links: [await email('copy', 6)] },
    { links: [await call('ordinary', 6)] },
    { links: [{ message: String(sms.message), sent: ago(5), quote: 'Synthetic SMS.' }] },
    { links: [] },
    { links: [await call('missed', 6, 'missed')] },
    { links: [await call('older-vm', 9, 'voicemail'), await email('gone', 4, true)] },
    { links: [await email('older-copy', 9), await call('newest-vm', 4, 'voicemail')] },
    { links: [await call('waiting-vm', 6, 'voicemail')], waiting: true },
  ];
  for (const [index, { links, waiting }] of cases.entries()) {
    const id = newMatterId();
    const at = new Date(ago(500 - index));
    const writes = newMatterWrites({
      id, version: 1, kind: 'do', lane: 'fixture-sources', title: 'Check the site update',
      next_action: 'Ask for confirmation', owed_by: 'you', summary: '', latest_update: '',
      timing: 'This week', state: waiting ? 'waiting' : 'open', snoozed_until: null,
      main_action: 'none', notes: '', due: null, set_by_you: [],
    }, 'you', at);
    for (const source of links) {
      writes.push(linkWrite({
        id: newLinkId(), kind: 'message', matter: id, message: source.message, person: null,
        state: 'active', made_by: 'you', made_at: at.toISOString(), accepted_by: null,
        accepted_at: null, removed_by: null, removed_at: null, quote: source.quote,
        sender: 'Fixture dispatch', sent_at: source.sent,
      }));
    }
    for (const write of writes) {
      await database.prepare(write.sql).bind(...write.values).run();
    }
  }
}
