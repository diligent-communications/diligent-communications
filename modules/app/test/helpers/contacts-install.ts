import assert from 'node:assert/strict';
import type { Link } from '../../../../contracts/link.ts';
import type { Matter } from '../../../../contracts/matter.ts';
import { newMatterWrites } from '../../../brief/src/brief.ts';
import { PART_TABLES } from '../../../host/src/parts.ts';
import { madeUp, startInstall } from '../../../host/test/helpers/local-install.ts';
import { post, screen } from '../../../host/test/helpers/ways.ts';
import { linkWrite } from '../../../links/src/links.ts';
import { personWrite } from '../../../people/src/people.ts';
import { noticeWrite } from '../../../sources/src/sources.ts';
import { openStore } from '../../../store/src/store.ts';

export const first = 'contactalpha';
export const second = 'contactbeta';
export const subject = 'Workshop pickup';
export const otherSubject = 'Sample delivery';
export const workshop = 'contactworkshop';
export const expired = 'contactexpired';
export const otherMatter = 'contactdelivery';
export const firstNumber = '+1 360 555 0137';
export const secondNumber = '+1 360 555 0186';
export const sharedEmail = 'shared@example.invalid';

export async function contactsInstall() {
  const install = await startInstall();
  try {
    const owner = screen(install);
    const password = madeUp('password');
    assert.equal((await owner.call('password_set', { code: install.setupCode, password })).result, 'set');
    const store = await openStore(await install.database() as unknown as D1Database, PART_TABLES);
    const now = new Date();
    const recent = new Date(now.getTime() - 60_000).toISOString();
    const older = new Date(now.getTime() - 366 * 24 * 60 * 60 * 1000).toISOString();
    const morePeople = Array.from({ length: 21 }, (_, i) => ({
      id: `contactfiller${i}`, name: `Test contact ${String(i + 1).padStart(2, '0')}`, confirmed: 'yes' as const,
    }));
    const matter = (id: string, title: string, state: Matter['state'] = 'open'): Matter => ({
      id, version: 1, kind: 'do', state, lane: 'home', title, summary: '', next_action: '',
      owed_by: '', latest_update: '', timing: '', main_action: 'none', notes: '',
      due: null, snoozed_until: null, set_by_you: [],
    });
    function link(id: string, target: string, person: string | null, message: string | null, at: string): Link {
      return {
        id, kind: message === null ? 'person' : 'message', matter: target, person, message, state: 'active',
        made_by: 'you', made_at: at, accepted_by: null, accepted_at: null, removed_by: null, removed_at: null,
        quote: message === null ? null : '', sender: message === null ? null : 'Fictional sender', sent_at: message === null ? null : at,
      };
    }
    const paired = await owner.call('capture_pair_start', { name: 'Fictional fixture line', kind: 'phone' });
    const { answer } = await post(install, 'capture_pair_finish', { code: paired.code });
    assert.equal(answer.result, 'paired');
    const line = String(answer.line);
    const text = await owner.call('text_add', {
      line, happened_at: recent, with: firstNumber, sender: firstNumber, direction: 'in', via: 'sms',
      words: 'The sample is ready for pickup.', provider_id: 'contacts-text', thread: 'fixture-contact-thread', attachments: 0,
    });
    const phoneCall = await owner.call('call_add', {
      line, happened_at: recent, with: firstNumber, number: firstNumber, direction: 'in',
      words: 'The workshop is open.', words_by: 'Fixture transcript', provider_id: 'contacts-voicemail', via: 'voicemail',
    });
    assert.equal(text.result, 'added');
    assert.equal(phoneCall.result, 'added');
    const textId = String(text.message);
    const callId = String(phoneCall.message);
    const historyTail = Array.from({ length: 19 }, (_, i) => matter(`contacthistory${i}`, `Earlier matter ${i + 1}`));
    const missingMatter = 'contactmissingmatter';
    assert.equal(await store.land([
      personWrite({ id: first, name: 'Morgan Reed', confirmed: 'yes' }, now),
      personWrite({ id: second, name: 'Morgan Reed', confirmed: 'no' }, now),
      ...morePeople.map((person) => personWrite(person, now)),
      ...[
        matter(workshop, subject), matter(expired, 'Resolved collection', 'done'), matter(otherMatter, otherSubject), ...historyTail,
      ].flatMap((record) => newMatterWrites(record, 'you', now)),
      noticeWrite({
        id: 'expiredcontacttext', kind: 'text', account: line, reachable: 'gone', provider_id: 'expired-text',
        thread: null, hints: [], happened_at: older, noticed_at: older,
        outcome: null, reason: null, outcome_by: null, outcome_at: null, run: null,
      }),
      ...[
        link('contacttoworkshop', workshop, first, null, recent),
        link('contacttoresolved', expired, first, null, older),
        link('secondtoresolved', expired, second, null, older),
        link('contacttodelivery', otherMatter, second, null, recent),
        link('contacttomissing', missingMatter, first, null, older),
        link('contactworkshoptext', workshop, null, textId, recent),
        link('contactworkshopcall', workshop, null, callId, recent),
        link('contactoldtextlink', expired, null, 'expiredcontacttext', older),
        link('contactmissinglink', missingMatter, null, 'missingcontactmessage', older),
        ...historyTail.map(({ id }, i) => link(`contactearlier${i}`, id, first, null, new Date(Date.parse(older) - 60_000 * i).toISOString())),
      ].map(linkWrite),
    ]), 'landed');
    for (const [person, number] of [[first, firstNumber], [second, secondNumber]] as const) {
      assert.equal((await owner.call('person_reach_add', { person, value: number })).result, 'added');
      assert.equal((await owner.call('person_reach_add', { person, value: sharedEmail })).result, 'added');
    }
    return { install, owner, password, line, textId, callId };
  } catch (error) {
    await install.close();
    throw error;
  }
}
