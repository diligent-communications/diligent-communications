// A paired phone suggests contacts through its contacts door (slice P6, its
// server side), on a running install: `contact_suggest_in` is open to a
// capture device through `contacts_in`, the door answers `door_off` while
// that door is off, and nothing the phone sends becomes a person until the
// signed-in owner accepts it. Every name, number and address is made up:
// numbers are in the reserved 555-01xx range, and addresses are at example.com.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { CaptureDevice } from '../../../contracts/capture-device.ts';
import { ANY_OPERATION_RESULTS } from '../../../contracts/operation.ts';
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
let sorter: AgentConnection;
let sorterId: string;
let phone: CaptureDevice;
let phoneToken: string;
let store: Store;

const AVERY = { name: 'Made-up Avery Fixture', reach: '+1 360 555 0181\navery.fixture@example.com' };
// Ways the suggested values could be written down, none of which may be kept.
const AVERY_VALUES = ['555 0181', '5550181', '555-0181', 'avery.fixture'];

const fromPhone = async (operation: string, input: unknown) => (await post(install, operation, input, { authorization: `Bearer ${phoneToken}` })).answer;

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

async function lines(operation: string) {
  return store.rows<{ who: string; on_what: string | null; result: string }>('SELECT who, on_what, result FROM activity WHERE operation = ? ORDER BY id', operation);
}

async function keptCount(): Promise<number> {
  const [row] = await store.rows<{ count: number }>('SELECT COUNT(*) AS count FROM operations_requests');
  return row!.count;
}

async function contactsDoor(on: boolean) {
  const changed = await onScreen.call('capture_set', { device: phone.id, contacts_in: on });
  assert.equal(changed.result, 'changed');
  assert.equal((changed.device as CaptureDevice).doors.contacts_in, on);
}

// Nothing the install keeps of a change, its kept answers and its lines,
// holds a suggested value.
async function keptHoldsNone(values: readonly string[]) {
  const kept = JSON.stringify(await store.rows('SELECT * FROM operations_requests')) + JSON.stringify(await store.rows('SELECT * FROM activity'));
  for (const value of values) {
    assert.equal(kept.includes(value), false, `${value} is in no kept answer or line`);
  }
}

before(async () => {
  install = await startInstall();
  onScreen = screen(install);
  atCommandLine = commandLine(install);
  const password = madeUp('password');
  assert.equal((await onScreen.call('password_set', { code: install.setupCode, password })).result, 'set');
  assert.equal((await atCommandLine.call('sign_in', { password })).result, 'signed_in');
  const sortAgent = await onScreen.call('agent_create', { name: 'Sorting agent', level: 'prepare' });
  sorterId = String((sortAgent.agent as { id: string }).id);
  sorter = await agentConnection(install, String(sortAgent.token));
  const pairing = await onScreen.call('capture_pair_start', { name: 'Made-up phone', kind: 'phone' });
  assert.equal(pairing.result, 'pair_this');
  phone = pairing.device as CaptureDevice;
  const { answer: paired } = await post(install, 'capture_pair_finish', { code: pairing.code });
  assert.equal(paired.result, 'paired');
  phoneToken = String(paired.token);
  store = await openStore((await install.database()) as unknown as D1Database, PART_TABLES);
});

after(async () => {
  await sorter?.close();
  await install?.close();
});

test("a paired phone's suggestion is refused door_off while its contacts door is off, and once it is on the phone suggests, and the same suggestion again is the one waiting", async () => {
  const start = await peopleRows();
  // A phone is paired with contacts_in on. The owner switches it off first.
  assert.equal(phone.doors.contacts_in, true);
  await contactsDoor(false);
  const keptBefore = await keptCount();
  const shut = await fromPhone('contact_suggest_in', AVERY);
  assert.deepEqual(shut, { result: 'door_off', description: "This device's contacts door is off, so nothing was suggested." });
  assert.deepEqual(await store.rows('SELECT id FROM people_suggestions'), [], 'no suggestion was made');
  assert.deepEqual(await waiting(), []);
  assert.deepEqual(await lines('contact_suggest_in'), [{ who: `device:${phone.id}`, on_what: null, result: 'door_off' }]);

  assert.equal(await keptCount(), keptBefore, 'door_off keeps no answer');

  // Switched on, the same input is a suggestion that waits, as the phone's.
  await contactsDoor(true);
  const keptOn = await keptCount();
  const suggested = await fromPhone('contact_suggest_in', AVERY);
  assert.equal(suggested.result, 'suggested');
  const suggestion = suggested.suggestion as { id: string; made_by: string; state: string; name: string };
  assert.deepEqual(
    { made_by: suggestion.made_by, state: suggestion.state, name: suggestion.name },
    { made_by: `device:${phone.id}`, state: 'pending', name: AVERY.name },
  );
  assert.equal('reach' in suggestion, false, 'the answer carries no value');

  // The exact input again while it waits is the same suggestion: one waits.
  const again = await fromPhone('contact_suggest_in', AVERY);
  assert.equal(again.result, 'already_suggested');
  assert.deepEqual(again.suggestion, suggested.suggestion);
  const listed = await waiting();
  assert.equal(listed.length, 1);
  assert.deepEqual(
    { id: listed[0]!.id, made_by: listed[0]!.made_by, keys: listed[0]!.reach.map((one) => [one.key, one.holders]) },
    { id: suggestion.id, made_by: `device:${phone.id}`, keys: [['e164:+13605550181', []], ['mail:avery.fixture@example.com', []]] },
  );
  assert.deepEqual(await store.rows("SELECT id FROM people_suggestions WHERE state = 'pending'"), [{ id: suggestion.id }]);

  // It takes no request ID, so no answer of it is kept; its lines name the
  // suggestion and the phone, and nothing holds a value.
  assert.equal(await keptCount(), keptOn, 'no answer of the phone is kept');
  assert.deepEqual(await lines('contact_suggest_in'), [
    { who: `device:${phone.id}`, on_what: null, result: 'door_off' },
    { who: `device:${phone.id}`, on_what: `suggestion:${suggestion.id}`, result: 'suggested' },
    { who: `device:${phone.id}`, on_what: `suggestion:${suggestion.id}`, result: 'already_suggested' },
  ]);
  await keptHoldsNone(AVERY_VALUES);
  assert.deepEqual(await peopleRows(), start, 'a suggestion changes no person, number or link');

  // Another caller's same suggestion is its own, with its own provenance, as
  // before: the phone's is not taken for the agent's, nor the agent's for the
  // phone's.
  const byAgent = await sorter.call('contact_suggest', AVERY);
  assert.equal(byAgent.result, 'suggested');
  const agentSuggestion = byAgent.suggestion as { id: string; made_by: string };
  assert.notEqual(agentSuggestion.id, suggestion.id);
  assert.equal(agentSuggestion.made_by, `agent:${sorterId}`);
  assert.equal((await sorter.call('contact_suggest', AVERY)).result, 'already_suggested');
  assert.equal(((await fromPhone('contact_suggest_in', AVERY)).suggestion as { id: string }).id, suggestion.id);
  assert.deepEqual((await waiting()).map((one) => [one.id, one.made_by]), [
    [suggestion.id, `device:${phone.id}`],
    [agentSuggestion.id, `agent:${sorterId}`],
  ]);
  assert.equal((await onScreen.call('contact_suggestion_dismiss', { suggestion: agentSuggestion.id })).result, 'dismissed');
  assert.deepEqual((await waiting()).map((one) => one.id), [suggestion.id]);
});

test('the phone cannot list suggestions, read People, accept or dismiss, on the operation address or the agent connection, and only the signed-in owner accepting makes the person', async () => {
  const [pending] = await waiting();
  assert.equal(pending?.made_by, `device:${phone.id}`);
  const casey = (await onScreen.call('person_add', { name: 'Made-up Casey Fixture' })).person as Person;
  const start = await peopleRows();
  const asked: [string, Record<string, unknown>][] = [
    ['contact_suggestion_list', {}],
    ['person_find', { reach: '(360) 555-0181' }],
    ['person_get', { person: casey.id }],
    ['person_reach_list', { person: casey.id }],
    ['contact_suggestion_accept', { suggestion: pending!.id, to: 'new_person', request_id: madeUp('request') }],
    ['contact_suggestion_dismiss', { suggestion: pending!.id, request_id: madeUp('request') }],
    // The agents' suggest is not open to a device: its door is the device's own.
    ['contact_suggest', { name: 'Made-up Other Fixture', reach: '(360) 555-0182' }],
  ];
  for (const [operation, input] of asked) {
    // The operation address: the install knows the phone and refuses it.
    assert.deepEqual(await fromPhone(operation, input), {
      result: 'not_allowed',
      description: `${ANY_OPERATION_RESULTS.not_allowed} \`${operation}\` is not open to a capture device.`,
    }, operation);
    // The agent connection: the phone's token is no sign-in there.
    const response = await install.fetch('/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${phoneToken}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: operation, arguments: input } }),
    });
    assert.equal(response.status, 401, operation);
    assert.equal(((await response.json()) as { result: string }).result, 'not_signed_in', operation);
  }
  assert.equal((await install.fetch('/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${phoneToken}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'contact_suggest_in', arguments: AVERY } }),
  })).status, 401, 'nor may it suggest there');
  assert.deepEqual(await peopleRows(), start, 'nothing the phone asked changed People');
  assert.deepEqual((await waiting()).map((one) => one.id), [pending!.id], 'the suggestion still waits');

  // The signed-in owner accepts: only now is there a person, confirmed, with
  // the values recorded as the owner's.
  const accepted = await atCommandLine.call('contact_suggestion_accept', { suggestion: pending!.id, to: 'new_person' });
  assert.equal(accepted.result, 'accepted');
  const avery = accepted.person as Person;
  assert.deepEqual({ name: avery.name, confirmed: avery.confirmed }, { name: AVERY.name, confirmed: 'yes' });
  assert.equal('reach' in (accepted.suggestion as object), false);
  assert.deepEqual(
    await store.rows('SELECT key, made_by FROM people_reach WHERE person = ? ORDER BY key', avery.id),
    [
      { key: 'e164:+13605550181', made_by: 'you' },
      { key: 'mail:avery.fixture@example.com', made_by: 'you' },
    ],
  );
  const now = await peopleRows();
  assert.equal(now.people.length, start.people.length + 1);
  assert.deepEqual(now.links, start.links, 'no link was made');
  assert.deepEqual(await waiting(), []);
  assert.deepEqual(await store.rows('SELECT state, made_by, reach FROM people_suggestions WHERE id = ?', pending!.id), [{ state: 'accepted', made_by: `device:${phone.id}`, reach: '[]' }]);
  await keptHoldsNone(AVERY_VALUES);
});

test("a number someone holds keeps its one holder: the phone's suggestion of it as a new person is refused naming the holder, and accepting it to the holder changes nothing of theirs", async () => {
  const holder = (await onScreen.call('person_add', { name: 'Made-up Morgan Fixture' })).person as Person;
  assert.equal((await onScreen.call('person_reach_add', { person: holder.id, value: '(360) 555-0183' })).result, 'added');
  const suggested = await fromPhone('contact_suggest_in', { name: 'Made-up Riley Fixture', reach: '+1 360 555 0183' });
  assert.equal(suggested.result, 'suggested');
  const id = (suggested.suggestion as { id: string }).id;
  const [listed] = await waiting();
  assert.deepEqual(listed!.reach[0]!.holders, [holder], 'the list names the holder');
  const start = await peopleRows();

  const refused = await onScreen.call('contact_suggestion_accept', { suggestion: id, to: 'new_person' });
  assert.equal(refused.result, 'number_taken');
  assert.deepEqual(refused.holders, [holder]);
  assert.deepEqual(await peopleRows(), start, 'nothing changed');

  const accepted = await onScreen.call('contact_suggestion_accept', { suggestion: id, to: 'person', person: holder.id });
  assert.equal(accepted.result, 'accepted');
  assert.deepEqual(accepted.person, holder);
  assert.deepEqual(accepted.added, []);
  assert.deepEqual(await peopleRows(), start, 'the holder keeps the name and the one number, and no one else is made');
  await keptHoldsNone(['555 0183', '5550183']);
});
