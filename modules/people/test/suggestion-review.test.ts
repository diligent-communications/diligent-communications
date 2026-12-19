// Contact suggestions through the door, on a running install: an agent at
// Prepare suggests, and only the person lists, accepts and dismisses, from the
// screen, the command line or an agent connection. Every name, number and
// address is made up: numbers are in the reserved 555-01xx range, and
// addresses are at example.com.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { ActivityEntry } from '../../../contracts/activity.ts';
import type { Person } from '../../../contracts/person.ts';
import { PART_TABLES } from '../../host/src/parts.ts';
import { madeUp, startInstall } from '../../host/test/helpers/local-install.ts';
import type { Install } from '../../host/test/helpers/local-install.ts';
import { agentConnection, commandLine, post, screen } from '../../host/test/helpers/ways.ts';
import type { AgentConnection, CommandLine, Screen } from '../../host/test/helpers/ways.ts';
import { openStore } from '../../store/src/store.ts';
import type { Store } from '../../store/src/store.ts';
import type { ListedSuggestion } from '../src/contact-suggestions.ts';

let install: Install;
let onScreen: Screen;
let atCommandLine: CommandLine;
let reader: AgentConnection;
let sorter: AgentConnection;
let sorterId: string;
let phone: { token: string };
let store: Store;

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

async function peopleRows() {
  return {
    people: await store.rows('SELECT * FROM people ORDER BY id'),
    reach: await store.rows('SELECT * FROM people_reach ORDER BY id'),
    links: await store.rows("SELECT * FROM links WHERE kind = 'person' ORDER BY id"),
  };
}

async function waiting(): Promise<ListedSuggestion[]> {
  const listed = await onScreen.call('contact_suggestion_list');
  assert.equal(listed.result, 'listed');
  return listed.suggestions as ListedSuggestion[];
}

async function activity(): Promise<ActivityEntry[]> {
  return (await onScreen.call('activity_list', { limit: 200 })).entries as ActivityEntry[];
}

before(async () => {
  install = await startInstall();
  onScreen = screen(install);
  atCommandLine = commandLine(install);
  const password = madeUp('password');
  assert.equal((await onScreen.call('password_set', { code: install.setupCode, password })).result, 'set');
  assert.equal((await atCommandLine.call('sign_in', { password })).result, 'signed_in');
  const readAgent = await onScreen.call('agent_create', { name: 'Made-up reader', level: 'read' });
  const sortAgent = await onScreen.call('agent_create', { name: 'Sorting agent', level: 'prepare' });
  sorterId = String((sortAgent.agent as { id: string }).id);
  reader = await agentConnection(install, String(readAgent.token));
  sorter = await agentConnection(install, String(sortAgent.token));
  const pairing = await onScreen.call('capture_pair_start', { name: 'Made-up phone', kind: 'phone' });
  const { answer: paired } = await post(install, 'capture_pair_finish', { code: pairing.code });
  assert.equal(paired.result, 'paired');
  phone = { token: String(paired.token) };
  store = await openStore((await install.database()) as unknown as D1Database, PART_TABLES);
});

after(async () => {
  await reader?.close();
  await sorter?.close();
  await install?.close();
});

test('an agent at Prepare suggests a contact and nothing in People changes; only the person lists, accepts and dismisses, and no line or kept answer holds a value', async () => {
  const before = await peopleRows();
  const suggested = await sorter.call('contact_suggest', { name: 'Made-up Jordan Fixture', reach: '+1 360 555 0171\njordan.fixture@example.com' });
  assert.equal(suggested.result, 'suggested');
  const suggestion = suggested.suggestion as { id: string; made_by: string; state: string };
  assert.equal(suggestion.made_by, `agent:${sorterId}`);
  assert.equal(suggestion.state, 'pending');
  assert.equal('reach' in suggestion, false, 'the answer carries no value');
  // The same suggestion while it waits is the waiting one.
  const again = await sorter.call('contact_suggest', { name: 'made-up jordan fixture', reach: 'JORDAN.FIXTURE@example.com\n(360) 555-0171' });
  assert.equal(again.result, 'already_suggested');
  assert.equal((again.suggestion as { id: string }).id, suggestion.id);
  assert.deepEqual(await peopleRows(), before, 'a suggestion changes no person, number or link');

  // An agent at Read, a capture device and a caller with no sign-in cannot
  // suggest, and no agent, device or stranger lists, accepts or dismisses.
  assert.equal((await reader.call('contact_suggest', { name: 'Made-up Other Fixture', reach: '(360) 555-0172' })).result, 'not_allowed');
  for (const [operation, input] of [
    ['contact_suggest', { name: 'Made-up Other Fixture', reach: '(360) 555-0172' }],
    ['contact_suggestion_list', {}],
    ['contact_suggestion_accept', { suggestion: suggestion.id, to: 'new_person', request_id: 'request-0001' }],
    ['contact_suggestion_dismiss', { suggestion: suggestion.id, request_id: 'request-0002' }],
  ] as const) {
    if (operation !== 'contact_suggest') {
      assert.equal((await reader.call(operation, input)).result, 'not_allowed', `${operation}: an agent at Read`);
      assert.equal((await sorter.call(operation, input)).result, 'not_allowed', `${operation}: an agent at Prepare`);
    }
    assert.equal((await post(install, operation, input, bearer(phone.token))).answer.result, 'not_allowed', `${operation}: a capture device`);
    assert.equal((await post(install, operation, input)).answer.result, 'not_signed_in', `${operation}: no sign-in`);
  }

  // The person's list, from the screen and the command line alike: the
  // source, the name and each value with who holds it, nobody yet.
  const listed = await waiting();
  assert.deepEqual(listed, [
    {
      id: suggestion.id,
      made_by: `agent:${sorterId}`,
      name: 'Made-up Jordan Fixture',
      made_at: listed[0]!.made_at,
      reach: [
        { kind: 'phone', shown: '+1 360 555 0171', key: 'e164:+13605550171', holders: [] },
        { kind: 'mail', shown: 'jordan.fixture@example.com', key: 'mail:jordan.fixture@example.com', holders: [] },
      ],
    },
  ]);
  assert.deepEqual((await atCommandLine.call('contact_suggestion_list')).suggestions, listed);

  // Accepted from the command line as a new, confirmed person, with both values.
  const accepted = await atCommandLine.call('contact_suggestion_accept', { suggestion: suggestion.id, to: 'new_person' });
  assert.equal(accepted.result, 'accepted');
  const jordan = accepted.person as Person;
  assert.deepEqual({ name: jordan.name, confirmed: jordan.confirmed }, { name: 'Made-up Jordan Fixture', confirmed: 'yes' });
  assert.deepEqual((await onScreen.call('person_list', { search: 'jordan fixture' })).people, [jordan]);
  assert.equal((accepted.added as string[]).length, 2);
  assert.equal('reach' in (accepted.suggestion as object), false);
  assert.deepEqual(
    (await store.rows<{ person: string; key: string; made_by: string }>('SELECT person, key, made_by FROM people_reach WHERE person = ? ORDER BY key', jordan.id)),
    [
      { person: jordan.id, key: 'e164:+13605550171', made_by: 'you' },
      { person: jordan.id, key: 'mail:jordan.fixture@example.com', made_by: 'you' },
    ],
  );
  assert.deepEqual(await waiting(), []);
  assert.equal((await onScreen.call('contact_suggestion_accept', { suggestion: suggestion.id, to: 'new_person' })).result, 'already_decided');
  assert.deepEqual((await store.rows('SELECT * FROM links')).length, before.links.length, 'no link was made');

  // The lines name the suggestion and its caller, and never a value.
  const lines = (await activity()).filter((line) => line.on === `suggestion:${suggestion.id}`);
  assert.deepEqual(
    lines.map((line) => [line.who, line.operation, line.result]).sort(),
    [
      [`agent:${sorterId}`, 'contact_suggest', 'suggested'],
      [`agent:${sorterId}`, 'contact_suggest', 'already_suggested'],
      ['you', 'contact_suggestion_accept', 'accepted'],
      ['you', 'contact_suggestion_accept', 'already_decided'],
    ].sort(),
  );
  const kept = JSON.stringify(await store.rows('SELECT * FROM operations_requests')) + JSON.stringify(await store.rows('SELECT * FROM activity'));
  for (const value of ['555 0171', '5550171', 'jordan.fixture']) {
    assert.equal(kept.includes(value), false, `${value} is in no kept answer or line`);
  }
});

test('a number someone holds is never moved: accept as a new person is refused naming the holder, and accepting to the holder keeps their name and number', async () => {
  const casey = (await onScreen.call('person_add', { name: 'Made-up Casey Fixture' })).person as Person;
  assert.equal((await onScreen.call('person_reach_add', { person: casey.id, value: '(360) 555-0158' })).result, 'added');
  const suggested = await sorter.call('contact_suggest', { name: 'Made-up Riley Fixture', reach: '+1 360 555 0158' });
  const id = (suggested.suggestion as { id: string }).id;
  const [listed] = await waiting();
  assert.deepEqual(listed!.reach[0]!.holders, [casey], 'the list names the holder');
  const before = await peopleRows();

  const refused = await onScreen.call('contact_suggestion_accept', { suggestion: id, to: 'new_person' });
  assert.equal(refused.result, 'number_taken');
  assert.deepEqual(refused.holders, [casey]);
  assert.equal('reach' in (refused.suggestion as object), false);
  assert.deepEqual(await peopleRows(), before, 'nothing changed');
  assert.equal((await waiting()).length, 1, 'the suggestion still waits');

  // The target is said, never guessed.
  assert.equal((await onScreen.call('contact_suggestion_accept', { suggestion: id, to: 'person' })).result, 'invalid_input');
  assert.equal((await onScreen.call('contact_suggestion_accept', { suggestion: id, to: 'new_person', person: casey.id })).result, 'invalid_input');
  assert.equal((await onScreen.call('contact_suggestion_accept', { suggestion: id, to: 'person', person: 'f00dfeedf00dfeed' })).result, 'unknown_person');

  const accepted = await onScreen.call('contact_suggestion_accept', { suggestion: id, to: 'person', person: casey.id });
  assert.equal(accepted.result, 'accepted');
  assert.deepEqual(accepted.person, casey);
  assert.deepEqual(accepted.added, []);
  assert.deepEqual(await peopleRows(), before, 'Casey keeps the name and the one number, and no one else is made');
  assert.deepEqual(await waiting(), []);
});

test('dismissing changes no person, number or link and keeps no value; an unknown suggestion is named', async () => {
  const suggested = await sorter.call('contact_suggest', { name: 'Made-up Morgan Fixture', reach: '(360) 555-0173' });
  const id = (suggested.suggestion as { id: string }).id;
  const before = await peopleRows();
  const dismissed = await onScreen.call('contact_suggestion_dismiss', { suggestion: id });
  assert.equal(dismissed.result, 'dismissed');
  assert.deepEqual(await peopleRows(), before);
  assert.deepEqual(await store.rows('SELECT state, reach FROM people_suggestions WHERE id = ?', id), [{ state: 'dismissed', reach: '[]' }]);
  assert.equal((await onScreen.call('contact_suggestion_dismiss', { suggestion: id })).result, 'already_decided');
  assert.equal((await onScreen.call('contact_suggestion_dismiss', { suggestion: 'f00dfeedf00dfeed' })).result, 'unknown_suggestion');
  assert.deepEqual(await waiting(), []);
});
