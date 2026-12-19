// Ways to reach a person, through the three ways in, on a running install.
// Every name, number and address is made up: numbers are in the reserved
// 555-01xx range, and addresses are at example.com.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { isActivityEntry } from '../../../contracts/activity.ts';
import type { ActivityEntry } from '../../../contracts/activity.ts';
import type { Answer } from '../../../contracts/operation.ts';
import type { Person } from '../../../contracts/person.ts';
import { PART_TABLES } from '../../host/src/parts.ts';
import { madeUp, startInstall } from '../../host/test/helpers/local-install.ts';
import type { Install } from '../../host/test/helpers/local-install.ts';
import { agentConnection, commandLine, post, screen } from '../../host/test/helpers/ways.ts';
import type { AgentConnection, CommandLine, Screen } from '../../host/test/helpers/ways.ts';
import { openStore } from '../../store/src/store.ts';
import type { Store } from '../../store/src/store.ts';
import { FIND_LIMIT, peopleByReach } from '../src/people.ts';

let install: Install;
let onScreen: Screen;
let atCommandLine: CommandLine;
let reader: AgentConnection;
let sorter: AgentConnection;
let agentsWho: { reader: string; sorter: string };
let phone: { line: string; token: string };
let store: Store;

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
type Match = { kind: string | null; key: string; people: Person[] };
const matchesOf = (answer: Answer) => answer.matches as Match[];

async function addPerson(name: string): Promise<Person> {
  const added = await onScreen.call('person_add', { name });
  assert.equal(added.result, 'added');
  return added.person as Person;
}

async function activity(): Promise<ActivityEntry[]> {
  return (await onScreen.call('activity_list', { limit: 200 })).entries as ActivityEntry[];
}

// The lines the agents' refused changes leave: each is a whole activity line,
// exactly one per agent and change, naming the agent and the operation, on
// nothing, and neither line nor any field of it holds the number they tried.
// Whole lines are compared, not searched for digits, because a line's time
// (`.555Z`) or an agent's ID (`agent:3fa5559c…`) may hold any digits.
const REFUSED_CHANGES = ['person_add', 'person_reach_add', 'person_reach_remove'] as const;
const TRIED = ['(360) 555-0199', '3605550199'] as const;

function assertRefusalLines(lines: unknown[], agents: readonly string[]): void {
  for (const line of lines) {
    assert.ok(isActivityEntry(line), `a whole activity line with a UTC time: ${JSON.stringify(line)}`);
    for (const tried of TRIED) {
      assert.ok(!JSON.stringify(line).includes(tried), `no line holds ${tried}`);
    }
  }
  const order = (one: { who: string; operation: string }, other: { who: string; operation: string }) =>
    `${one.who} ${one.operation}`.localeCompare(`${other.who} ${other.operation}`);
  assert.deepEqual(
    (lines as ActivityEntry[]).map((line) => ({ ...line, at: 'a time' })).sort(order),
    agents.flatMap((who) => REFUSED_CHANGES.map((operation) => ({ at: 'a time', who, operation, on: null, result: 'not_allowed' }))).sort(order),
  );
}

before(async () => {
  install = await startInstall();
  onScreen = screen(install);
  atCommandLine = commandLine(install);
  const password = madeUp('password');
  assert.equal((await onScreen.call('password_set', { code: install.setupCode, password })).result, 'set');
  assert.equal((await atCommandLine.call('sign_in', { password })).result, 'signed_in');
  const readAgent = await onScreen.call('agent_create', { name: 'Made-up reader', level: 'read' });
  const sortAgent = await onScreen.call('agent_create', { name: 'Made-up sorter', level: 'prepare' });
  reader = await agentConnection(install, String(readAgent.token));
  sorter = await agentConnection(install, String(sortAgent.token));
  agentsWho = { reader: `agent:${(readAgent.agent as { id: string }).id}`, sorter: `agent:${(sortAgent.agent as { id: string }).id}` };
  const pairing = await onScreen.call('capture_pair_start', { name: 'Made-up phone', kind: 'phone' });
  assert.equal(pairing.result, 'pair_this');
  const { answer: paired } = await post(install, 'capture_pair_finish', { code: pairing.code });
  assert.equal(paired.result, 'paired');
  phone = { line: String(paired.line), token: String(paired.token) };
  store = await openStore((await install.database()) as unknown as D1Database, PART_TABLES);
});

after(async () => {
  await reader?.close();
  await sorter?.close();
  await install?.close();
});

test('a number the person adds is found, written another way, from the screen, the command line and an agent at Read and at Prepare', async () => {
  const dana = await addPerson('Made-up Dana Fixture');
  assert.equal(dana.confirmed, 'yes', 'a person the person adds is confirmed');
  const added = await onScreen.call('person_reach_add', { person: dana.id, value: '(360) 555-0142' });
  assert.equal(added.result, 'added');
  assert.deepEqual(added.reach, { id: (added.reach as { id: string }).id, person: dana.id, kind: 'phone', shown: '(360) 555-0142', key: 'e164:+13605550142' });

  const expected = { result: 'found', description: '1 of 1 held by someone on record.', matches: [{ kind: 'phone', key: 'e164:+13605550142', people: [dana] }] };
  for (const [way, answer] of [
    ['screen', await onScreen.call('person_find', { reach: '+13605550142' })],
    ['command line', await atCommandLine.call('person_find', { reach: '360.555.0142' })],
    ['agent at Read', await reader.call('person_find', { reach: '1-360-555-0142' })],
    ['agent at Prepare', await sorter.call('person_find', { reach: 'tel:+1 360 555 0142' })],
  ] as const) {
    assert.deepEqual(answer, expected, way);
  }
  // Each line has its own match, in order, and a line no one holds is not refused.
  const several = await reader.call('person_find', { reach: '3605550142\nnot a number\n\n+443605550142' });
  assert.deepEqual(matchesOf(several), [
    { kind: 'phone', key: 'e164:+13605550142', people: [dana] },
    { kind: 'phone', key: 'sender:not a number', people: [] },
    { kind: null, key: '', people: [] },
    { kind: 'phone', key: 'e164:+443605550142', people: [] },
  ]);
  // person_get at Read is as it was: the name, and nothing of the numbers.
  assert.deepEqual(await reader.call('person_get', { person: dana.id }), { result: 'person', description: `The person "${dana.name}".`, person: dana });
});

test('only the person lists or changes numbers: a device, an agent and a caller with no sign-in are refused, and person_find is a plain read', async () => {
  const kim = await addPerson('Made-up Kim Fixture');
  assert.equal((await onScreen.call('person_reach_add', { person: kim.id, value: 'kim@example.com' })).result, 'added');
  const listed = await atCommandLine.call('person_reach_list', { person: kim.id });
  assert.equal(listed.result, 'listed');
  const [row] = listed.reach as { id: string }[];
  const before = (await activity()).length;
  for (const agent of [reader, sorter]) {
    for (const [operation, input] of [
      ['person_add', { name: 'Made-up agent person', request_id: crypto.randomUUID() }],
      ['person_reach_list', { person: kim.id }],
      ['person_reach_add', { person: kim.id, value: '(360) 555-0199' }],
      ['person_reach_remove', { person: kim.id, reach: row!.id, request_id: crypto.randomUUID() }],
    ] as const) {
      assert.equal((await agent.call(operation, input)).result, 'not_allowed', operation);
    }
  }
  // A capture device reads nothing, and no sign-in is no sign-in.
  assert.equal((await post(install, 'person_find', { reach: 'kim@example.com' }, bearer(phone.token))).answer.result, 'not_allowed');
  assert.equal((await post(install, 'person_reach_list', { person: kim.id }, bearer(phone.token))).answer.result, 'not_allowed');
  assert.equal((await post(install, 'person_find', { reach: 'kim@example.com' })).answer.result, 'not_signed_in');
  assert.equal((await post(install, 'person_reach_add', { person: kim.id, value: '(360) 555-0199' })).answer.result, 'not_signed_in');
  // Nothing changed: Kim still has the one address.
  assert.deepEqual((await onScreen.call('person_reach_list', { person: kim.id })).reach, listed.reach);
  // A find leaves no line; each refused change leaves one, naming nothing of the value.
  await onScreen.call('person_find', { reach: 'kim@example.com' });
  const lines = (await activity()).slice(0, (await activity()).length - before);
  assert.ok(lines.every((line) => line.operation !== 'person_find'));
  assertRefusalLines(lines, [agentsWho.reader, agentsWho.sorter]);
});

test('the refusal-line check takes digits in a time or an agent ID, and refuses a line holding the number or any other line', () => {
  const agents = ['agent:3fa5559c0d1e2b47', 'agent:c53f07059fc0bc92'];
  const line = (who: string, operation: string, at = '2026-12-04T16:13:23.117Z') => ({ at, who, operation, on: null, result: 'not_allowed' });
  const valid = agents.flatMap((who) => REFUSED_CHANGES.map((operation) => line(who, operation, '2026-12-04T16:13:23.555Z')));
  // Both lines a search for a bare 555 refused: a time at .555Z, and an agent ID holding 555.
  assert.ok(valid.every((one) => JSON.stringify(one).includes('555')));
  assertRefusalLines(valid, agents);
  assertRefusalLines([...valid].reverse(), agents);
  // The number in any field, written either way, is refused.
  assert.throws(() => assertRefusalLines([...valid.slice(1), { ...valid[0]!, on: 'reach:3605550199' }], agents));
  assert.throws(() => assertRefusalLines([...valid.slice(1), { ...valid[0]!, value: '(360) 555-0199' }], agents));
  // A missing, extra, repeated or changed line, or one that is not a time, is refused.
  assert.throws(() => assertRefusalLines(valid.slice(1), agents));
  assert.throws(() => assertRefusalLines([...valid, line(agents[0]!, 'person_find')], agents));
  assert.throws(() => assertRefusalLines([...valid.slice(1), valid[1]!], agents));
  assert.throws(() => assertRefusalLines([...valid.slice(1), { ...valid[0]!, result: 'added' }], agents));
  assert.throws(() => assertRefusalLines([...valid.slice(1), { ...valid[0]!, at: 'yesterday' }], agents));
});

test('a number never matches by its last digits, and a short code, a lettered sender or a local number matches only itself', async () => {
  const lee = await addPerson('Made-up Lee Fixture');
  for (const value of ['+1 206 555 0123', '22395', 'CedarFixture', '555-0177']) {
    assert.equal((await onScreen.call('person_reach_add', { person: lee.id, value })).result, 'added', value);
  }
  const found = await reader.call('person_find', {
    reach: ['+44 206 555 0123', '2065550123', '+1 206 555 0123', '1 22395', '22395', 'cedarfixture', 'CedarFixture2', '5550177', '206 555 0177'].join('\n'),
  });
  assert.deepEqual(
    matchesOf(found).map((match) => match.people.map((person) => person.id)),
    [[], [lee.id], [lee.id], [], [lee.id], [lee.id], [], [lee.id], []],
  );
});

test('a phone number belongs to one person: a second person is refused with the first one named, and both are left as they were, even when both claims come at once', async () => {
  const first = await addPerson('Made-up Rowan Fixture');
  const second = await addPerson('Made-up Sky Fixture');
  assert.equal((await onScreen.call('person_reach_add', { person: first.id, value: '(503) 555-0110' })).result, 'added');
  const before = { first: await onScreen.call('person_reach_list', { person: first.id }), second: await onScreen.call('person_reach_list', { person: second.id }) };

  const taken = await atCommandLine.call('person_reach_add', { person: second.id, value: '+1 503 555 0110' });
  assert.equal(taken.result, 'number_taken');
  assert.deepEqual(taken.person, first);
  assert.match(taken.description, /Made-up Rowan Fixture/);
  assert.deepEqual(await onScreen.call('person_reach_list', { person: first.id }), before.first);
  assert.deepEqual(await onScreen.call('person_reach_list', { person: second.id }), before.second);
  // The same number again for its holder changes nothing.
  assert.equal((await onScreen.call('person_reach_add', { person: first.id, value: '503-555-0110' })).result, 'already_have');
  // A mail address may be shared, as a shared mailbox is: both are found.
  for (const person of [first, second]) {
    assert.equal((await onScreen.call('person_reach_add', { person: person.id, value: 'office@example.com' })).result, 'added');
  }
  assert.deepEqual(matchesOf(await reader.call('person_find', { reach: 'Office@Example.com' }))[0]!.people, [first, second]);

  // Two people claim one new number at the same moment, again and again.
  for (let round = 0; round < 6; round += 1) {
    const value = `(971) 555-01${String(20 + round)}`;
    const answers = await Promise.all([
      onScreen.call('person_reach_add', { person: first.id, value }),
      atCommandLine.call('person_reach_add', { person: second.id, value }),
    ]);
    assert.deepEqual(answers.map((answer) => answer.result).sort(), ['added', 'number_taken'], `round ${round}`);
    const holder = answers.find((answer) => answer.result === 'added')!.reach as { person: string };
    const refused = answers.find((answer) => answer.result === 'number_taken')!;
    assert.equal((refused.person as Person).id, holder.person);
    const held = await store.rows<{ person: string }>('SELECT person FROM people_reach WHERE key = ?', `e164:+19715550${120 + round}`);
    assert.deepEqual(held, [{ person: holder.person }], `round ${round}`);
  }
});

test('up to a hundred values are answered in one query, and one more line is refused', async () => {
  let queries = 0;
  const counted: Store = { ...store, rows: (...args) => ((queries += 1), store.rows(...args)) };
  const values = Array.from({ length: FIND_LIMIT }, (_, index) => `(360) 555-${String(index).padStart(4, '0')}`);
  const matches = await peopleByReach(counted, values);
  assert.equal(queries, 1);
  assert.equal(matches.length, FIND_LIMIT);
  assert.equal(matches[42]?.key, 'e164:+13605550042');
  queries = 0;
  assert.deepEqual(await peopleByReach(counted, ['', ' ']), [{ kind: null, key: '', people: [] }, { kind: null, key: '', people: [] }]);
  assert.equal(queries, 0, 'no identity, no query');
  const tooMany = await onScreen.call('person_find', { reach: [...values, '3605550142'].join('\n') });
  assert.equal(tooMany.result, 'invalid_input');
});

test('a text from the command line, a text from a paired phone in another thread, and a call reach the same person through an agent, and the Brief names that person', async () => {
  const ana = await addPerson('Made-up Ana Fixture');
  assert.equal((await onScreen.call('person_reach_add', { person: ana.id, value: '(360) 555-0160' })).result, 'added');
  const now = () => new Date().toISOString();
  const text = (extra: Record<string, unknown>) => ({
    line: phone.line, provider_id: crypto.randomUUID(), via: 'sms', direction: 'in', sender: '', happened_at: now(), words: 'Made-up words about a fixture.', attachments: 0, ...extra,
  });
  assert.equal((await atCommandLine.call('text_add', text({ with: '3605550160', thread: 'fixture-thread-one' }))).result, 'added');
  const { answer: fromPhone } = await post(install, 'text_add', { ...text({ with: '+1 360 555 0160', thread: 'fixture-thread-two' }), request_id: crypto.randomUUID() }, bearer(phone.token));
  assert.equal(fromPhone.result, 'added');
  const { answer: call } = await post(
    install,
    'call_add',
    { request_id: crypto.randomUUID(), line: phone.line, provider_id: crypto.randomUUID(), direction: 'in', with: '1 (360) 555-0160', happened_at: now(), words: 'Made-up call words.', words_by: 'Made-up transcriber' },
    bearer(phone.token),
  );
  assert.equal(call.result, 'added');

  // The agent sorts as the guide says: it asks who holds the party, and gives
  // the person when exactly one does.
  const run = (((await sorter.call('sort_start')).run) as { id: string }).id;
  const next = await sorter.call('sort_next', { run });
  type Offered = { id: string; kind: string; text?: { with: string; sender: string }; call?: { with: string; revision: number } };
  const offered = (next.messages as Offered[]).filter((message) => message.kind !== 'mail');
  assert.equal(offered.length, 3);
  const matters: string[] = [];
  for (const message of offered) {
    const party = message.text ?? message.call!;
    // One value to a line, and an empty sender left out, as the guide says.
    const values = [party.with, 'sender' in party ? party.sender : ''].filter((value) => value !== '');
    const found = matchesOf(await sorter.call('person_find', { reach: values.join('\n') }));
    assert.deepEqual(found[0]!.people, [ana], message.kind);
    const recorded = await sorter.call('sort_record', {
      run, message: message.id, outcome: 'linked', kind: 'reply', lane: 'work', title: 'Answer the made-up fixture', quote: 'Made-up quote', sender: 'Made-up sender',
      person: found[0]!.people[0]!.id, ...(message.call === undefined ? {} : { call_revision: message.call.revision }),
    });
    assert.equal(recorded.result, 'recorded', JSON.stringify(recorded));
    matters.push((recorded.matter as { id: string }).id);
  }
  const brief = await onScreen.call('brief_list');
  const lines = brief.lines as Record<string, { person: { id: string; name: string } | null }>;
  for (const matter of matters) {
    assert.deepEqual([lines[matter]?.person?.id, lines[matter]?.person?.name], [ana.id, ana.name]);
    const got = await reader.call('matter_get', { matter });
    assert.deepEqual((got.people as { person: string }[]).map((link) => link.person), [ana.id]);
  }
  // Each text kept its own conversation and its party as reported.
  const threads = await store.rows<{ thread: string }>("SELECT thread FROM sources_messages WHERE kind = 'text' AND thread IN ('fixture-thread-one', 'fixture-thread-two') ORDER BY thread");
  assert.deepEqual(threads.map((row) => row.thread), ['fixture-thread-one', 'fixture-thread-two']);

  const unknown = await atCommandLine.call('text_add', text({ with: 'Fixture Åsa', thread: 'fixture-thread-three' }));
  assert.equal(unknown.result, 'added');
  const again = await sorter.call('sort_next', { run });
  assert.ok((again.messages as Offered[]).some(({ id }) => id === unknown.message));
  const recorded = await sorter.call('sort_record', {
    run, message: unknown.message, outcome: 'linked', kind: 'reply', lane: 'work', title: 'Answer the new fixture', quote: 'Made-up quote',
    sender: 'Fixture Åsa', person_name: 'Fixture Åsa',
  });
  assert.equal(recorded.result, 'recorded');
  const indexed = await onScreen.call('person_list', { search: 'fixture åsa' });
  assert.equal(indexed.result, 'listed');
  const people = indexed.people as Person[];
  assert.deepEqual(people.map(({ name, confirmed }) => ({ name, confirmed })), [{ name: 'Fixture Åsa', confirmed: 'no' }]);
  assert.deepEqual((await reader.call('person_get', { person: people[0]!.id })).person, people[0]);
});

test('once a number is removed it is in no table, kept answer or activity line, and adding it left a line that names only the person', async () => {
  const sam = await addPerson('Made-up Sam Fixture');
  const added = await onScreen.call('person_reach_add', { person: sam.id, value: '(425) 555-0187' });
  assert.equal(added.result, 'added');
  const removed = await atCommandLine.call('person_reach_remove', { person: sam.id, reach: (added.reach as { id: string }).id });
  assert.deepEqual(removed, { result: 'removed', description: 'The phone number was taken off the person.', reach: (added.reach as { id: string }).id });
  assert.deepEqual((await onScreen.call('person_reach_list', { person: sam.id })).reach, []);
  assert.deepEqual(matchesOf(await reader.call('person_find', { reach: '4255550187' }))[0]!.people, []);

  const lines = (await activity()).filter((line) => line.on === `person:${sam.id}`);
  assert.deepEqual(lines.map((line) => [line.operation, line.result]).sort(), [['person_add', 'added'], ['person_reach_add', 'added'], ['person_reach_remove', 'removed']]);

  const tables = await store.rows<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'");
  let text = '';
  for (const { name } of tables) {
    text += JSON.stringify(await store.rows(`SELECT * FROM "${name}"`));
  }
  assert.ok(text.includes(sam.id), 'the scan reads the person');
  for (const form of ['5550187', '555-0187', '4255550187', '(425) 555-0187', '+14255550187']) {
    assert.equal(text.includes(form), false, `${form} is in the database`);
  }
});
