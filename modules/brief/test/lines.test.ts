// The line `brief_list` gives beside each matter: where it came from and who
// it is with. Since when it has waited is in `order.test.ts`, beside the
// order it is read from. Every name, business and message is made up.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { isBriefLine } from '../../../contracts/brief-line.ts';
import type { BriefLine } from '../../../contracts/brief-line.ts';
import type { Link } from '../../../contracts/link.ts';
import type { Answer } from '../../../contracts/operation.ts';
import type { SourceMessage } from '../../../contracts/source-message.ts';
import { PART_TABLES } from '../../host/src/parts.ts';
import { linkWrite, newLinkId } from '../../links/src/links.ts';
import { newPersonId, personWrite } from '../../people/src/people.ts';
import { newMessageId, noticeWrite } from '../../sources/src/sources.ts';
import { openStore } from '../../store/src/store.ts';
import type { Store } from '../../store/src/store.ts';
import { briefWork } from '../src/brief.ts';
import { startBriefInstall } from './helpers/brief-install.ts';
import type { BriefInstall } from './helpers/brief-install.ts';

let it: BriefInstall;

before(async () => {
  it = await startBriefInstall();
});

after(async () => {
  await it?.close();
});

async function lines(answer?: Answer): Promise<Record<string, BriefLine>> {
  const listed = answer ?? (await it.onScreen.call('brief_list'));
  assert.equal(listed.result, 'brief');
  return listed.lines as Record<string, BriefLine>;
}

// One source message of this kind and account, noticed and linked in force to
// the matter, as having happened `hoursAgo`. Written straight into the test
// install's database, as the made-up Brief is.
async function linkedMessage(matter: string, kind: SourceMessage['kind'], account: string, hoursAgo: number, words: { quote: string; sender: string }, hints: string[] = [], reachable: SourceMessage['reachable'] = 'yes'): Promise<{ message: string; link: string }> {
  const database = await it.install.database();
  const at = new Date(Date.now() - hoursAgo * 3_600_000).toISOString();
  const message: SourceMessage = {
    id: newMessageId(),
    kind,
    account,
    provider_id: `made-up-${newMessageId()}`,
    thread: null,
    happened_at: at,
    noticed_at: at,
    hints,
    reachable,
    outcome: null,
    reason: null,
    outcome_by: null,
    outcome_at: null,
    run: null,
  };
  const link: Link = {
    id: newLinkId(),
    kind: 'message',
    matter,
    message: message.id,
    person: null,
    state: 'active',
    made_by: 'you',
    made_at: at,
    accepted_by: null,
    accepted_at: null,
    removed_by: null,
    removed_at: null,
    quote: words.quote,
    sender: words.sender,
    sent_at: at,
  };
  for (const write of [noticeWrite(message), linkWrite(link)]) {
    await database.prepare(write.sql).bind(...write.values).run();
  }
  return { message: message.id, link: link.id };
}

test("each matter's line says where it came from: the kind and account of its newest message in force, and no word of any message", async () => {
  const { matters } = it.brief;
  const before = await lines();
  // Every matter shown has a line, and only those.
  const shown = ((await it.onScreen.call('brief_list')).groups as { matters: { id: string }[] }[]).flatMap((group) => group.matters.map((matter) => matter.id));
  assert.deepEqual(Object.keys(before).sort(), [...shown].sort());
  for (const line of Object.values(before)) {
    assert.equal(isBriefLine(line), true, JSON.stringify(line));
  }
  // The made-up messages are not in sources' list, so nothing is known of where they came from.
  assert.equal(before[matters.lumber!]!.from, null);

  // A mail, then a later text: the newest message in force says where it came from.
  await linkedMessage(matters.lumber!, 'mail', 'work1', 50, { quote: 'MARK-quote-mail', sender: 'MARK-sender-mail' });
  assert.deepEqual((await lines())[matters.lumber!]!.from, { kind: 'mail', account: 'work1' });
  const text = await linkedMessage(matters.lumber!, 'text', 'phone1', 2, { quote: 'MARK-quote-text', sender: 'MARK-sender-text' });
  assert.deepEqual((await lines())[matters.lumber!]!.from, { kind: 'text', account: 'phone1' });
  // A call that happened earlier does not change it: the newest is by when it happened.
  await linkedMessage(matters.lumber!, 'call', 'phone1', 80, { quote: 'MARK-quote-call', sender: 'MARK-sender-call' });
  assert.deepEqual((await lines())[matters.lumber!]!.from, { kind: 'text', account: 'phone1' });

  // The text moved to another matter is no longer in force on this one.
  assert.equal((await it.onScreen.call('link_move_message', { request_id: crypto.randomUUID(), link: text.link, to: matters.water })).result, 'moved');
  const moved = await lines();
  assert.deepEqual(moved[matters.lumber!]!.from, { kind: 'mail', account: 'work1' });
  assert.deepEqual(moved[matters.water!]!.from, { kind: 'text', account: 'phone1' });

  // No line holds a word of a message: no quote, no sender, no provider's ID.
  const written = JSON.stringify(moved);
  for (const word of ['MARK-', 'made-up-', 'Pellworth', 'billing']) {
    assert.equal(written.includes(word), false, word);
  }
  // The same from every way in, an agent at either level included.
  assert.deepEqual(await lines(await it.atCommandLine.call('brief_list')), moved);
  assert.deepEqual(await lines(await it.reader.call('brief_list')), moved);
  assert.deepEqual(await lines(await it.preparer.call('brief_list')), moved);
});

test("each matter's line says who it is with: its person record, accepted before proposed, with how many more; never a sender's name", async () => {
  const { matters, personLinks, people } = it.brief;
  const before = await lines();
  // A matter with no person is with no one, whoever sent its messages.
  assert.equal(before[matters.lumber!]!.person, null);
  assert.equal(before[matters.water!]!.person, null);
  // One proposed person, and one accepted.
  assert.deepEqual(before[matters.deposit!]!.person, { id: people.halvik, name: 'Teodor Halvik', state: 'proposed', more: 0 });
  assert.deepEqual(before[matters.sealant!]!.person, { id: people.marrow, name: 'Ines Marrow', state: 'active', more: 0 });
  // Two proposed: the oldest first, and one more.
  assert.deepEqual(before[matters.inspection!]!.person, { id: people.inspector, name: 'Della Prewitt', state: 'proposed', more: 1 });

  // The second is accepted: an accepted person comes before a proposed one.
  const [inspector, okafor] = personLinks.inspection!;
  assert.equal((await it.onScreen.call('link_accept_person', { request_id: crypto.randomUUID(), link: okafor })).result, 'accepted');
  assert.deepEqual((await lines())[matters.inspection!]!.person, { id: people.okafor, name: 'Bram Okafor', state: 'active', more: 1 });
  // The other is taken off: no more.
  assert.equal((await it.onScreen.call('link_remove_person', { request_id: crypto.randomUUID(), link: inspector })).result, 'removed');
  assert.deepEqual((await lines())[matters.inspection!]!.person, { id: people.okafor, name: 'Bram Okafor', state: 'active', more: 0 });
  // Both taken off: with no one, though both sent its messages.
  assert.equal((await it.onScreen.call('link_remove_person', { request_id: crypto.randomUUID(), link: okafor })).result, 'removed');
  assert.equal((await lines())[matters.inspection!]!.person, null);
  const written = JSON.stringify(await lines());
  for (const sender of ['Della Prewitt', 'Bram Okafor', 'Pellworth Lumber billing', 'Lower Tamsin Water District']) {
    assert.equal(written.includes(sender), false, sender);
  }
});

test('the voicemail flag belongs only to the selected source, even when a newer link is gone or moved', async () => {
  const { registration, sealant } = it.brief.matters;
  const matter = registration!;
  const words = { quote: 'MARK-voicemail words', sender: 'MARK-voicemail sender' };
  const mail = { kind: 'mail', account: 'work1' };
  const call = { kind: 'call', account: 'phone1' };
  await linkedMessage(matter, 'call', 'phone1', 8, words, ['in']);
  assert.deepEqual((await lines())[matter]!.from, call);
  await linkedMessage(matter, 'call', 'phone1', 7, words, ['in', 'missed']);
  assert.deepEqual((await lines())[matter]!.from, call);
  await linkedMessage(matter, 'call', 'phone1', 6, words, ['in', 'voicemail']);
  assert.deepEqual((await lines())[matter]!.from, { ...call, via: 'voicemail' });
  const copy = await linkedMessage(matter, 'mail', 'work1', 5, words, ['INBOX', 'voicemail'], 'gone');
  assert.deepEqual((await lines())[matter]!.from, mail, 'a known but gone source still supplies the origin');
  assert.equal((await it.onScreen.call('link_move_message', { request_id: crypto.randomUUID(), link: copy.link, to: sealant })).result, 'moved');
  const afterMove = await lines();
  assert.deepEqual(afterMove[matter]!.from, { ...call, via: 'voicemail' });
  assert.deepEqual(afterMove[sealant!]!.from, mail);
  assert.equal(JSON.stringify(afterMove).includes('MARK-voicemail'), false);
});

test('Waiting has a line for each matter marked waiting, and a read of the lines writes nothing', async () => {
  const waiting = await it.onScreen.call('brief_list', { show: 'waiting' });
  const shown = (waiting.groups as { matters: { id: string }[] }[]).flatMap((group) => group.matters.map((matter) => matter.id));
  assert.deepEqual(Object.keys(await lines(waiting)).sort(), [it.brief.matters.glass!, it.brief.matters.refund!].sort());
  assert.deepEqual(Object.keys(await lines(waiting)).sort(), [...shown].sort());
  const activity = (await it.activity()).length;
  await lines();
  await lines(await it.onScreen.call('brief_list', { show: 'waiting' }));
  assert.equal((await it.activity()).length, activity);
});

test("the Brief's lines take at most three reads however many people and messages its matters have, past 50 people, and skip a read with nothing to ask", async () => {
  const database = await it.install.database();
  const store = await openStore(database as unknown as D1Database, PART_TABLES);
  let queries = 0;
  const counted: Store = { ...store, rows: (...args) => ((queries += 1), store.rows(...args)) };
  const work = briefWork(counted);
  const reads = async (input: Record<string, unknown> = {}): Promise<Answer> => {
    queries = 0;
    return (await work.brief_list!({ caller: { kind: 'you', session: 'ab12' }, input, now: new Date() })).answer;
  };
  // An empty Brief: its own three reads, the matters, their counts with the
  // person's fields and values, and the lanes, and none for lines, as there
  // are no matters to ask about.
  assert.deepEqual((await reads({ lane: 'no-such-lane' })).lines, {});
  assert.equal(queries, 3, 'an empty Brief reads nothing for its lines');
  // Matters with messages and no people: the links and where the messages
  // came from, and no read of people.
  const home = await reads({ lane: 'home' });
  assert.ok(Object.values(home.lines as Record<string, BriefLine>).every((line) => line.person === null));
  assert.equal(queries, 5, 'no people, no read of people');
  // The Brief's own three reads, and three for the lines.
  await reads();
  const before = queries;
  assert.equal(before, 6, 'three reads of the Brief and three of its lines');

  // Sixty people on one matter, beside a message sources knows.
  const matter = it.brief.matters.lumber!;
  await linkedMessage(matter, 'mail', 'work1', 3, { quote: 'A made-up line.', sender: 'A made-up sender' });
  const at = new Date();
  const writes = Array.from({ length: 60 }, (_, index) => {
    const person = { id: newPersonId(), name: `Made-up neighbour ${index + 1}`, confirmed: 'no' as const };
    const link: Link = {
      id: newLinkId(),
      kind: 'person',
      matter,
      message: null,
      person: person.id,
      state: index === 0 ? 'active' : 'proposed',
      made_by: 'you',
      made_at: new Date(at.getTime() + index).toISOString(),
      accepted_by: index === 0 ? 'you' : null,
      accepted_at: index === 0 ? new Date(at.getTime() + index).toISOString() : null,
      removed_by: null,
      removed_at: null,
      quote: null,
      sender: null,
      sent_at: null,
    };
    return [personWrite(person, at), linkWrite(link)];
  }).flat();
  for (const write of writes) {
    await database.prepare(write.sql).bind(...write.values).run();
  }
  const answer = await reads();
  assert.equal(queries, before, 'the same reads with sixty more people');
  const line = (answer.lines as Record<string, BriefLine>)[matter]!;
  assert.deepEqual([line.person?.name, line.person?.state, line.from?.kind], ['Made-up neighbour 1', 'active', 'mail']);
  assert.ok(line.person!.more >= 59);
});
