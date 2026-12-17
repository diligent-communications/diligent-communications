// Contact suggestions, the core (slice S9): suggest, accept and dismiss on a
// test install's database. Every name, number and address is made up: numbers
// are in the reserved 555-01xx range, and addresses are at example.com.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { loadMadeUpBrief } from '../../brief/test/helpers/made-up.ts';
import type { MadeUpBrief } from '../../brief/test/helpers/made-up.ts';
import { PART_TABLES } from '../../host/src/parts.ts';
import { startInstall } from '../../host/test/helpers/local-install.ts';
import type { Install } from '../../host/test/helpers/local-install.ts';
import { openStore } from '../../store/src/store.ts';
import type { Store } from '../../store/src/store.ts';
import type { Write } from '../../../contracts/operation.ts';
import type { Who } from '../../../contracts/who.ts';
import {
  SUGGESTION_VALUE_LIMIT,
  pendingSuggestions,
  planAccept,
  planDismiss,
  planSuggest,
  reachAddedBy,
  suggestionById,
  suggestionMatches,
} from '../src/contact-suggestions.ts';
import type { AcceptTo, Receipt, Suggestion } from '../src/contact-suggestions.ts';
import { holdersOf, newPersonId, peopleWork, personWrite } from '../src/people.ts';

// The door lands a plan and, after a clash, runs it once more, reading again.
// These do the same for the core's plans, without an activity line.
async function landPlan(plan: () => Promise<{ receipt: Receipt; writes: Write[] }>): Promise<Receipt> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const planned = await plan();
    if (planned.writes.length === 0 || (await store.land(planned.writes)) === 'landed') {
      return planned.receipt;
    }
  }
  return { result: 'unavailable', description: 'It could not be saved just now. Nothing changed.' };
}
const suggestContact = (_store: Store, input: { by: Who; name: string; values: readonly string[] }, now: Date) => landPlan(() => planSuggest(store, input, now));
const acceptSuggestion = (_store: Store, id: string, to: AcceptTo, now: Date) => landPlan(() => planAccept(store, id, to, now));
const dismissSuggestion = (_store: Store, id: string, now: Date) => landPlan(() => planDismiss(store, id, now));

let install: Install;
let store: Store;
let brief: MadeUpBrief;

const agent = 'agent:5a1e0c0ffee00001' as const;
const phone = 'device:5a1e0c0ffee00002' as const;
const at = (minute: number) => new Date(Date.UTC(2026, 11, 4, 9, minute));

// Every row of the people tables and of the links, to show what did not change.
async function snapshot(): Promise<Record<string, unknown[]>> {
  const out: Record<string, unknown[]> = {};
  for (const table of ['people', 'people_reach', 'links']) {
    out[table] = await store.rows(`SELECT * FROM ${table} ORDER BY id`);
  }
  return out;
}

async function addPerson(name: string, confirmed: 'yes' | 'no' = 'yes'): Promise<string> {
  const id = newPersonId();
  assert.equal(await store.land([personWrite({ id, name, confirmed }, at(0))]), 'landed');
  return id;
}

// The owner's own `person_reach_add`, as its work runs.
async function giveNumber(person: string, value: string): Promise<string> {
  const work = peopleWork(store).person_reach_add!;
  const outcome = await work({
    caller: { kind: 'you', session: '0123456789abcdef' },
    input: { person, value },
    now: at(1),
  });
  assert.equal(outcome.answer.result, 'added', value);
  assert.equal(await store.land(outcome.writes ?? []), 'landed');
  return (outcome.answer.reach as { id: string }).id;
}

async function suggest(by: typeof agent | typeof phone, name: string, values: string[], minute = 2): Promise<Suggestion> {
  const receipt = await suggestContact(store, { by, name, values }, at(minute));
  assert.equal(receipt.result, 'suggested', receipt.description);
  return receipt.suggestion!;
}

before(async () => {
  install = await startInstall();
  store = await openStore((await install.database()) as unknown as D1Database, PART_TABLES);
  brief = await loadMadeUpBrief(await install.database(), 'diligent');
});

after(async () => {
  await install?.close();
});

test('a suggestion from an agent or a phone changes no person, number or link, and is normalised by the one normaliser', async () => {
  const before = await snapshot();
  const fromAgent = await suggest(agent, ' Made-up Avery Fixture ', ['(360) 555-0111', 'Avery@Example.com', '360.555.0111']);
  assert.equal(fromAgent.name, 'Made-up Avery Fixture');
  assert.deepEqual(fromAgent.reach, [
    { kind: 'phone', shown: '(360) 555-0111', key: 'e164:+13605550111' },
    { kind: 'mail', shown: 'Avery@Example.com', key: 'mail:avery@example.com' },
  ]);
  assert.equal(fromAgent.state, 'pending');
  const fromPhone = await suggest(phone, 'Made-up Avery Fixture', ['+1 360 555 0111']);
  assert.equal(fromPhone.made_by, phone);
  assert.deepEqual(await snapshot(), before, 'no person, number or link changed');
  assert.ok((await pendingSuggestions(store)).some((one) => one.id === fromAgent.id));

  // Refused input writes nothing either.
  for (const [input, why] of [
    [{ by: agent, name: '', values: ['3605550111'] }, 'no name'],
    [{ by: agent, name: 'Made-up', values: [] }, 'no values'],
    [{ by: agent, name: 'Made-up', values: ['3605550111', '   '] }, 'a value with no identity'],
    [{ by: agent, name: 'Made-up', values: Array.from({ length: SUGGESTION_VALUE_LIMIT + 1 }, (_, index) => `+1 360 555 01${String(index).padStart(2, '0')}`) }, 'too many values'],
    [{ by: 'somebody' as never, name: 'Made-up', values: ['3605550111'] }, 'no suggester'],
  ] as const) {
    assert.equal((await suggestContact(store, input, at(3))).result, 'invalid_input', why);
  }
  assert.deepEqual(await snapshot(), before);
});

test('the same suggestion while it waits is answered with the waiting one, and two at once make one', async () => {
  const first = await suggest(agent, 'Made-up Blake Fixture', ['3605550112', 'blake@example.com']);
  const again = await suggestContact(store, { by: agent, name: 'made-up blake fixture', values: ['blake@example.com', '+1 (360) 555-0112'] }, at(4));
  assert.equal(again.result, 'already_suggested');
  assert.equal(again.suggestion!.id, first.id);
  // Two at once: one lands, the other finds it.
  const both = await Promise.all([0, 1].map(() => suggestContact(store, { by: phone, name: 'Made-up Cass Fixture', values: ['3605550113'] }, at(5))));
  assert.deepEqual(both.map((one) => one.result).sort(), ['already_suggested', 'suggested']);
  assert.equal(new Set(both.map((one) => one.suggestion!.id)).size, 1);
  // Another suggester's is its own suggestion.
  assert.equal((await suggestContact(store, { by: phone, name: 'Made-up Blake Fixture', values: ['3605550112', 'blake@example.com'] }, at(6))).result, 'suggested');
});

test('accepting as a new person adds a confirmed person with the numbers, records which rows it added, keeps no values, and touches no link', async () => {
  const suggestion = await suggest(agent, 'Made-up Drew Fixture', ['(360) 555-0114', 'drew@example.com']);
  const before = await snapshot();
  const receipt = await acceptSuggestion(store, suggestion.id, { kind: 'new' }, at(10));
  assert.equal(receipt.result, 'accepted', receipt.description);
  const person = receipt.person!;
  assert.deepEqual(person, { id: person.id, name: 'Made-up Drew Fixture', confirmed: 'yes' });
  assert.deepEqual((await holdersOf(store, 'e164:+13605550114')).map((one) => one.person), [person.id]);
  assert.deepEqual((await holdersOf(store, 'mail:drew@example.com')).map((one) => one.person), [person.id]);
  // Made by the owner's tap, and traceable to this suggestion.
  assert.deepEqual((await store.rows<{ made_by: string }>('SELECT made_by FROM people_reach WHERE person = ?', person.id)).map((row) => row.made_by), ['you', 'you']);
  assert.deepEqual((await reachAddedBy(store, suggestion.id)).map((reach) => reach.id).sort(), [...receipt.added!].sort());
  const stored = (await suggestionById(store, suggestion.id))!;
  assert.deepEqual([stored.state, stored.person, stored.made_person, stored.reach], ['accepted', person.id, true, []]);
  const after = await snapshot();
  assert.deepEqual(after.links, before.links, 'no link changed');
  assert.deepEqual(
    after.people.filter((row) => (row as { id: string }).id !== person.id),
    before.people,
    'no other person changed',
  );
  // Its values are kept nowhere but on the person.
  const text = JSON.stringify(await store.rows('SELECT * FROM people_suggestions WHERE id = ?', suggestion.id));
  assert.ok(!text.includes('5550114') && !text.includes('drew@'), text);
});

test('accepting onto a person on record adds only what they lack, leaves their row and links, and shares a mail address but not a number', async () => {
  // A person a sort made, with a link to a matter in the made-up Brief.
  const existing = Object.values(brief.people)[0]!;
  const [row] = await store.rows<{ name: string; confirmed: string }>('SELECT name, confirmed FROM people WHERE id = ?', existing);
  assert.equal(row!.confirmed, 'no');
  const linksBefore = await store.rows("SELECT * FROM links WHERE kind = 'person' ORDER BY id");
  assert.ok(linksBefore.length > 0);
  await giveNumber(existing, '3605550115');
  // A shared office mailbox someone else holds already.
  const colleague = await addPerson('Made-up Colleague Fixture');
  await giveNumber(colleague, 'office@example.com');

  const suggestion = await suggest(phone, 'Made-up Someone Else', ['+13605550115', '3605550116', 'office@example.com']);
  const receipt = await acceptSuggestion(store, suggestion.id, { kind: 'person', person: existing }, at(11));
  assert.equal(receipt.result, 'accepted', receipt.description);
  assert.equal(receipt.added!.length, 2, 'the new number and the shared address; the number they had is not added twice');
  assert.match(receipt.description, /2 new ways to reach them \(1 they already had\)/);
  assert.deepEqual(await store.rows('SELECT name, confirmed FROM people WHERE id = ?', existing), [row], 'not renamed, not confirmed');
  assert.deepEqual(await store.rows("SELECT * FROM links WHERE kind = 'person' ORDER BY id"), linksBefore);
  assert.deepEqual((await holdersOf(store, 'mail:office@example.com')).map((one) => one.person).sort(), [colleague, existing].sort());
  assert.equal((await suggestionById(store, suggestion.id))!.made_person, false);
});

test('a phone number someone holds is never given to a second person: the accept changes nothing and the suggestion waits until the owner frees it', async () => {
  const holder = await addPerson('Made-up Holder Fixture');
  const reach = await giveNumber(holder, '(360) 555-0117');
  const other = await addPerson('Made-up Other Fixture');
  const suggestion = await suggest(agent, 'Made-up Newcomer', ['360-555-0117', 'newcomer@example.com']);
  const matches = await suggestionMatches(store, suggestion);
  assert.deepEqual(matches.map((match) => match.people.map((person) => person.id)), [[holder], []], 'the review shows who holds it');

  const before = await snapshot();
  for (const to of [{ kind: 'new' } as const, { kind: 'person', person: other } as const]) {
    const refused = await acceptSuggestion(store, suggestion.id, to, at(12));
    assert.equal(refused.result, 'number_taken');
    assert.deepEqual(refused.holders!.map((person) => person.id), [holder]);
    assert.match(refused.description, /Made-up Holder Fixture/);
    assert.ok(!refused.description.includes('555'));
  }
  assert.deepEqual(await snapshot(), before, 'nothing changed');
  assert.equal((await suggestionById(store, suggestion.id))!.state, 'pending');

  // Accepting onto the holder is fine: they have it already.
  const ontoHolder = await planAccept(store, suggestion.id, { kind: 'person', person: holder }, at(13));
  assert.equal(ontoHolder.receipt.result, 'accepted');
  // Once the owner takes it off the holder, it may go to another person.
  const removed = await peopleWork(store).person_reach_remove!({ input: { person: holder, reach }, now: at(14) } as never);
  assert.equal(await store.land(removed.writes ?? []), 'landed');
  assert.equal((await acceptSuggestion(store, suggestion.id, { kind: 'person', person: other }, at(15))).result, 'accepted');
  assert.deepEqual((await holdersOf(store, 'e164:+13605550117')).map((one) => one.person), [other]);
});

test('two accepts at once never make two holders of one number: the second is read again and refused, with nothing written', async () => {
  const one = await suggest(agent, 'Made-up First Claim', ['3605550118']);
  const two = await suggest(phone, 'Made-up Second Claim', ['+1 360 555 0118']);
  const ann = await addPerson('Made-up Ann Fixture');
  const ben = await addPerson('Made-up Ben Fixture');
  // Both read before either lands.
  const [first, second] = await Promise.all([
    planAccept(store, one.id, { kind: 'person', person: ann }, at(20)),
    planAccept(store, two.id, { kind: 'person', person: ben }, at(20)),
  ]);
  assert.deepEqual([first.receipt.result, second.receipt.result], ['accepted', 'accepted']);
  assert.equal(await store.land(first.writes), 'landed');
  const before = await snapshot();
  assert.equal(await store.land(second.writes), 'clash', 'the table refuses a second holder');
  assert.deepEqual(await snapshot(), before, 'nothing of the second landed');
  // Run as a whole, the second is read again and refused.
  const again = await acceptSuggestion(store, two.id, { kind: 'person', person: ben }, at(21));
  assert.equal(again.result, 'number_taken');
  assert.deepEqual(again.holders!.map((person) => person.id), [ann]);
  assert.equal((await suggestionById(store, two.id))!.state, 'pending');

  // Truly at once, through the whole accept, as new people.
  const three = await suggest(agent, 'Made-up Third Claim', ['3605550119']);
  const four = await suggest(phone, 'Made-up Fourth Claim', ['3605550119']);
  const peopleBefore = (await store.rows('SELECT id FROM people')).length;
  const both = await Promise.all([acceptSuggestion(store, three.id, { kind: 'new' }, at(22)), acceptSuggestion(store, four.id, { kind: 'new' }, at(22))]);
  assert.deepEqual(both.map((receipt) => receipt.result).sort(), ['accepted', 'number_taken']);
  assert.equal((await holdersOf(store, 'e164:+13605550119')).length, 1);
  assert.equal((await store.rows('SELECT id FROM people')).length, peopleBefore + 1, 'the refused accept made no person');
});

test('a decision is made once: a repeated, stale or conflicting accept or dismiss keeps the state and says what it was', async () => {
  const kept = await suggest(agent, 'Made-up Repeat Fixture', ['3605550120']);
  const accepted = await acceptSuggestion(store, kept.id, { kind: 'new' }, at(30));
  assert.equal(accepted.result, 'accepted');
  const before = await snapshot();
  const replay = await acceptSuggestion(store, kept.id, { kind: 'new' }, at(31));
  assert.equal(replay.result, 'already_decided');
  assert.equal(replay.suggestion!.person, accepted.person!.id);
  assert.match(replay.description, /already accepted/);
  assert.equal((await dismissSuggestion(store, kept.id, at(31))).result, 'already_decided');
  assert.deepEqual(await snapshot(), before);

  // Two decisions at once on one waiting suggestion: one lands.
  const contested = await suggest(phone, 'Made-up Contested Fixture', ['3605550121']);
  const [accept, dismiss] = await Promise.all([acceptSuggestion(store, contested.id, { kind: 'new' }, at(32)), dismissSuggestion(store, contested.id, at(32))]);
  const results = [accept.result, dismiss.result];
  assert.ok(results.includes('already_decided') && (results.includes('accepted') || results.includes('dismissed')), results.join(','));
  const final = (await suggestionById(store, contested.id))!;
  assert.equal((await holdersOf(store, 'e164:+13605550121')).length, final.state === 'accepted' ? 1 : 0);

  // A plan read while it waited, landed after it was decided, writes nothing.
  const stale = await suggest(agent, 'Made-up Stale Fixture', ['3605550122']);
  const plan = await planAccept(store, stale.id, { kind: 'new' }, at(33));
  assert.equal((await dismissSuggestion(store, stale.id, at(34))).result, 'dismissed');
  const beforeStale = await snapshot();
  assert.equal(await store.land(plan.writes), 'clash');
  assert.deepEqual(await snapshot(), beforeStale);

  assert.equal((await acceptSuggestion(store, 'ffffffffffffffff', { kind: 'new' }, at(35))).result, 'unknown_suggestion');
  const waiting = await suggest(agent, 'Made-up Waiting Fixture', ['3605550123']);
  assert.equal((await acceptSuggestion(store, waiting.id, { kind: 'person', person: 'ffffffffffffffff' }, at(35))).result, 'unknown_person');
  assert.equal((await suggestionById(store, waiting.id))!.state, 'pending');
});

test('dismissing changes no person, number or link, and keeps no value', async () => {
  const suggestion = await suggest(phone, 'Made-up Dismissed Fixture', ['3605550124', 'dismissed@example.com']);
  const before = await snapshot();
  const receipt = await dismissSuggestion(store, suggestion.id, at(40));
  assert.equal(receipt.result, 'dismissed');
  assert.deepEqual(await snapshot(), before);
  const text = JSON.stringify(await store.rows('SELECT * FROM people_suggestions WHERE id = ?', suggestion.id));
  assert.ok(!text.includes('5550124') && !text.includes('dismissed@'), text);
  assert.deepEqual(await reachAddedBy(store, suggestion.id), []);
  // The same suggestion may be made again later, as a new one.
  assert.equal((await suggestContact(store, { by: phone, name: 'Made-up Dismissed Fixture', values: ['3605550124', 'dismissed@example.com'] }, at(41))).result, 'suggested');
});
