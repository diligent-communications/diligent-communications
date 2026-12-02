// Capture devices: pairing one, managing it, and what its token may call.
//
// Most of this goes through a running install by the ways in. Two things
// cannot: a clock that moves, and an operation a device may call, since no
// operation in the list is open to one yet. For those the parts are opened
// here in Node over the install's own database, as the overlap tests do, with
// the real access and the real door, a clock the test moves, and one
// test-only operation that carries the device mark beside the list's own.
//
// After every test, every pairing code and token any of them made is searched
// for: in every cell of every table, in every answer, in the activity record
// and in the install's log.
import assert from 'node:assert/strict';
import { after, afterEach, before, test } from 'node:test';
import type { ActivityEntry } from '../../../contracts/activity.ts';
import type { Agent } from '../../../contracts/agent.ts';
import { isCaptureDevice } from '../../../contracts/capture-device.ts';
import type { CaptureDevice } from '../../../contracts/capture-device.ts';
import { ANY_OPERATION_RESULTS } from '../../../contracts/operation.ts';
import type { Answer, Operation, Work, Write } from '../../../contracts/operation.ts';
import type { Caller } from '../../../contracts/who.ts';
import { PART_TABLES, partsWork } from '../../host/src/parts.ts';
import { madeUp, startInstall } from '../../host/test/helpers/local-install.ts';
import type { Install } from '../../host/test/helpers/local-install.ts';
import { agentConnection, commandLine, post, screen } from '../../host/test/helpers/ways.ts';
import type { AgentConnection, CommandLine, Screen } from '../../host/test/helpers/ways.ts';
import { openDoor } from '../../operations/src/door.ts';
import type { Door } from '../../operations/src/door.ts';
import { operationList } from '../../operations/src/list.ts';
import { noReaderYet } from '../../sources/src/sources.ts';
import { openStore } from '../../store/src/store.ts';
import type { Store } from '../../store/src/store.ts';
import { openAccess } from '../src/access.ts';
import type { Access } from '../src/access.ts';
import { PAIRING_MINUTES } from '../src/limits.ts';
import { fingerprint } from '../src/secrets.ts';

let install: Install;
let person: Screen;
let terminal: CommandLine;
let reader: { agent: Agent; token: string; connection: AgentConnection };
let preparer: { agent: Agent; token: string; connection: AgentConnection };
const password = madeUp('password');

// Every answer any test was given, and every secret any test made.
const answers: Answer[] = [];
const secrets: { kind: 'code' | 'token'; value: string }[] = [];

function noted(answer: Answer): Answer {
  answers.push(answer);
  if (typeof answer.code === 'string') {
    secrets.push({ kind: 'code', value: answer.code });
  }
  if (typeof answer.token === 'string' && answer.result === 'paired') {
    secrets.push({ kind: 'token', value: answer.token });
  }
  return answer;
}

const asPerson = async (operation: string, input: Record<string, unknown> = {}): Promise<Answer> => noted(await person.call(operation, input));
const atTerminal = async (operation: string, input: Record<string, unknown> = {}): Promise<Answer> => noted(await terminal.call(operation, input));
const asNobody = async (operation: string, input: Record<string, unknown> = {}): Promise<Answer> => noted((await post(install, operation, input)).answer);
const withToken = async (token: string, operation: string, input: Record<string, unknown> = {}): Promise<Answer> =>
  noted((await post(install, operation, input, { authorization: `Bearer ${token}` })).answer);

async function activity(): Promise<ActivityEntry[]> {
  return (await person.call('activity_list', { limit: 200 })).entries as ActivityEntry[];
}

// The lines the record gained since `before`, oldest first.
async function added(before: number): Promise<[string, string, string | null, string][]> {
  const lines = await rows<{ who: string; operation: string; on_what: string | null; result: string }>('SELECT who, operation, on_what, result FROM activity ORDER BY id');
  return lines.slice(before).map((line) => [line.who, line.operation, line.on_what, line.result]);
}

async function lineCount(): Promise<number> {
  return (await rows<{ n: number }>('SELECT COUNT(*) AS n FROM activity'))[0]!.n;
}

async function rows<Row>(sql: string): Promise<Row[]> {
  return (await (await install.database()).prepare(sql).all<Row>()).results;
}

let names = 0;
const newName = (label: string): string => `${label} ${(names += 1)}`;

// Starts pairing a device as the person, on the screen.
async function start(kind: 'phone' | 'feeder' = 'phone', name = newName(kind)): Promise<{ device: CaptureDevice; code: string; expires_at: string }> {
  const answer = await asPerson('capture_pair_start', { name, kind });
  assert.equal(answer.result, 'pair_this');
  return { device: answer.device as CaptureDevice, code: String(answer.code), expires_at: String(answer.expires_at) };
}

// Finishes pairing as the device would: with the code and no sign-in.
async function finish(code: string): Promise<string> {
  const answer = await asNobody('capture_pair_finish', { code });
  assert.equal(answer.result, 'paired');
  return String(answer.token);
}

async function paired(kind: 'phone' | 'feeder' = 'phone'): Promise<{ device: CaptureDevice; code: string; token: string }> {
  const { device, code } = await start(kind);
  return { device, code, token: await finish(code) };
}

async function listed(): Promise<CaptureDevice[]> {
  const answer = await asPerson('capture_list');
  assert.equal(answer.result, 'listed');
  return answer.devices as CaptureDevice[];
}

// What a device's token answers on an operation that is not open to a device.
// It is the answer of a caller the install knows: a token the install does
// not know answers `not_signed_in`.
const NOT_OPEN = (name: string): Answer => ({ result: 'not_allowed', description: `${ANY_OPERATION_RESULTS.not_allowed} \`${name}\` is not open to a capture device.` });

before(async () => {
  install = await startInstall();
  person = screen(install);
  terminal = commandLine(install);
  assert.equal((await person.call('password_set', { code: install.setupCode, password })).result, 'set');
  assert.equal((await terminal.call('sign_in', { password })).result, 'signed_in');
  const make = async (name: string, level: 'read' | 'prepare') => {
    const created = await person.call('agent_create', { name, level });
    assert.equal(created.result, 'created');
    const token = String(created.token);
    return { agent: created.agent as Agent, token, connection: await agentConnection(install, token) };
  };
  reader = await make('reader', 'read');
  preparer = await make('preparer', 'prepare');
});

after(async () => {
  await reader?.connection.close();
  await preparer?.connection.close();
  await install?.close();
});

// No pairing code or token, and no fingerprint of either outside its own
// column, is in any table, kept answer, activity line or log line. A code is
// in the one answer that first showed it, and a token in the one that made it.
async function searchForSecrets(): Promise<void> {
  const database = await install.database();
  const tables = (await database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'").all<{ name: string }>()).results.map((row) => row.name);
  const cells: { where: string; text: string }[] = [];
  for (const table of tables) {
    for (const row of (await database.prepare(`SELECT * FROM "${table}"`).all<Record<string, unknown>>()).results) {
      for (const [column, value] of Object.entries(row)) {
        cells.push({ where: `${table}.${column}`, text: String(value) });
      }
    }
  }
  // The search reads the tables a secret could be in, kept answers included.
  for (const table of ['access_devices', 'access_pairings', 'activity', 'operations_requests']) {
    assert.ok(tables.includes(table), table);
  }
  const record = JSON.stringify(await activity());
  const log = install.logs();
  assert.ok(log.includes('trial_tallies'), 'the log holds what the install logged');
  const own = { code: 'access_pairings.fingerprint', token: 'access_devices.fingerprint' } as const;
  for (const { kind, value } of secrets) {
    assert.ok(value.length >= 47, `a ${kind} is 32 random bytes behind its mark`);
    const kept = await fingerprint(value);
    for (const cell of cells) {
      assert.equal(cell.text.includes(value), false, `a ${kind} is in ${cell.where}`);
      if (cell.text.includes(kept)) {
        assert.equal(cell.where, own[kind], `the fingerprint of a ${kind} is in ${cell.where}`);
      }
    }
    for (const [name, text] of [['the activity record', record], ['the log', log]] as const) {
      assert.equal(text.includes(value), false, `a ${kind} is in ${name}`);
      assert.equal(text.includes(kept), false, `the fingerprint of a ${kind} is in ${name}`);
    }
    assert.equal(answers.filter((answer) => JSON.stringify(answer).includes(value)).length, 1, `a ${kind} is in exactly one answer`);
    assert.equal(answers.filter((answer) => JSON.stringify(answer).includes(kept)).length, 0, `the fingerprint of a ${kind} is in an answer`);
  }
}

afterEach(searchForSecrets);

test('the person pairs, lists, changes and removes a capture device from the screen and from the command line, with the same answers, and each change leaves one line', async () => {
  const before = await lineCount();
  const request = { request_id: madeUp('request'), name: 'Kitchen phone', kind: 'phone' };
  const first = await asPerson('capture_pair_start', request);
  assert.equal(first.result, 'pair_this');
  const device = first.device as CaptureDevice;
  assert.equal(isCaptureDevice(device), true);
  assert.deepEqual({ ...device, id: '', made_at: '' }, {
    id: '',
    name: 'Kitchen phone',
    kind: 'phone',
    on: true,
    doors: { texts: true, calls: true, contacts_in: true, people_out: false },
    made_at: '',
    last_seen_at: null,
  });
  // The code is good for ten minutes from when the device was made.
  assert.equal(PAIRING_MINUTES, 10);
  assert.equal(new Date(String(first.expires_at)).getTime() - new Date(device.made_at).getTime(), 10 * 60_000);
  assert.match(String(first.code), /^dlp_[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(Object.keys(first).sort(), ['code', 'description', 'device', 'expires_at', 'result']);
  // A repeat gives the same answer without the code, and makes no second device.
  const { code: _code, ...rest } = first;
  assert.deepEqual(await asPerson('capture_pair_start', request), rest);

  // From the command line: a feeder, made with only the calls door on.
  const second = await atTerminal('capture_pair_start', { name: 'Voicemail service', kind: 'feeder' });
  const feeder = second.device as CaptureDevice;
  assert.deepEqual(feeder.doors, { texts: false, calls: true, contacts_in: false, people_out: false });
  assert.equal(terminal.printed.join('\n').split(String(second.code)).length - 1, 1, 'the command line printed the code once');
  // A name is taken whatever its case, and a kind is one of the two.
  assert.equal((await asPerson('capture_pair_start', { name: 'KITCHEN PHONE', kind: 'feeder' })).result, 'name_taken');
  assert.equal((await asPerson('capture_pair_start', { name: 'A tablet', kind: 'tablet' })).result, 'invalid_input');
  assert.equal((await asPerson('capture_pair_start', { name: 'x'.repeat(61), kind: 'phone' })).result, 'invalid_input');

  // Both ways list the same devices, and a device has no field for a secret.
  const onScreen = await asPerson('capture_list');
  assert.deepEqual(await atTerminal('capture_list'), onScreen);
  assert.deepEqual(onScreen.devices, [device, feeder]);
  assert.equal(onScreen.description, 'This install has 2 capture devices.');
  for (const one of onScreen.devices as CaptureDevice[]) {
    assert.deepEqual(Object.keys(one).sort(), ['doors', 'id', 'kind', 'last_seen_at', 'made_at', 'name', 'on']);
  }

  // The command line finishes a pairing too: the code is asked for, never an
  // argument, and the token is printed once.
  const pairedAtTerminal = await atTerminal('capture_pair_finish', { code: String(second.code) });
  assert.deepEqual([pairedAtTerminal.result, pairedAtTerminal.device], ['paired', feeder.id]);
  assert.equal(terminal.printed.join('\n').split(String(pairedAtTerminal.token)).length - 1, 1);
  assert.equal(await terminal.run(['--install', install.origin, 'capture_pair_finish', '--code', String(first.code)]), 1);
  assert.equal(terminal.said.at(-1), '`code` is a secret. Name it without a value and it is asked for.');

  // Switching off, renaming and the doors, each from either way.
  const off = await atTerminal('capture_set', { device: device.id, on: false });
  assert.deepEqual([off.result, (off.device as CaptureDevice).on], ['changed', false]);
  assert.equal(off.description, 'The capture device "Kitchen phone" is now switched off, with the doors texts, calls, contacts_in on.');
  const renamed = await asPerson('capture_set', { device: device.id, name: 'Shop phone', texts: false, contacts_in: false });
  assert.deepEqual(renamed.device, { ...device, name: 'Shop phone', on: false, doors: { texts: false, calls: true, contacts_in: false, people_out: false } });
  assert.equal(renamed.description, 'The capture device "Shop phone" is now switched off, with the door calls on.');
  const none = await asPerson('capture_set', { device: device.id, calls: false });
  assert.equal(none.description, 'The capture device "Shop phone" is now switched off, with no door on.');
  // Only the fields given are written: the name and the switch stayed.
  assert.deepEqual((await listed())[0], { ...device, name: 'Shop phone', on: false, doors: { texts: false, calls: false, contacts_in: false, people_out: false } });
  assert.equal((await asPerson('capture_set', { device: device.id, name: 'voicemail SERVICE' })).result, 'name_taken');
  // A device may be given its own name again, in another case.
  assert.equal((await asPerson('capture_set', { device: device.id, name: 'SHOP PHONE' })).result, 'changed');
  assert.equal((await asPerson('capture_set', { device: device.id })).result, 'invalid_input');
  assert.equal((await asPerson('capture_set', { device: 'nosuchdevice', on: true })).result, 'unknown_device');
  // The fourth door is reserved: no input switches it, and none is kept.
  assert.equal((await asPerson('capture_set', { device: device.id, people_out: true })).result, 'invalid_input');
  assert.equal((await rows<{ name: string }>("SELECT name FROM pragma_table_info('access_devices')")).some((column) => column.name === 'people_out'), false);

  // Removing, with a repeat that removes nothing more.
  const removal = { request_id: madeUp('request'), device: feeder.id };
  const removed = await atTerminal('capture_remove', removal);
  assert.equal(removed.result, 'removed');
  assert.deepEqual(await asPerson('capture_remove', removal), removed);
  assert.equal((await asPerson('capture_remove', { device: feeder.id })).result, 'unknown_device');
  assert.deepEqual((await listed()).map((one) => one.id), [device.id]);
  assert.equal((await asPerson('capture_remove', { device: device.id })).result, 'removed');
  assert.equal((await asPerson('capture_list')).description, 'This install has 0 capture devices.');

  // One line for each change and each refused change, under the person, and
  // none for a read or a repeat. An input the door refused names no device.
  const on = (id: string): string => `device:${id}`;
  assert.deepEqual(await added(before), [
    ['you', 'capture_pair_start', on(device.id), 'pair_this'],
    ['you', 'capture_pair_start', on(feeder.id), 'pair_this'],
    ['you', 'capture_pair_start', null, 'name_taken'],
    ['you', 'capture_pair_start', null, 'invalid_input'],
    ['you', 'capture_pair_start', null, 'invalid_input'],
    // The person's own finish, from a session, is the person's.
    ['you', 'capture_pair_finish', on(feeder.id), 'paired'],
    ['you', 'capture_set', on(device.id), 'changed'],
    ['you', 'capture_set', on(device.id), 'changed'],
    ['you', 'capture_set', on(device.id), 'changed'],
    ['you', 'capture_set', null, 'name_taken'],
    ['you', 'capture_set', on(device.id), 'changed'],
    ['you', 'capture_set', null, 'invalid_input'],
    ['you', 'capture_set', null, 'unknown_device'],
    ['you', 'capture_set', null, 'invalid_input'],
    ['you', 'capture_remove', on(feeder.id), 'removed'],
    ['you', 'capture_remove', null, 'unknown_device'],
    ['you', 'capture_remove', on(device.id), 'removed'],
  ]);
});

test("an agent at Read and at Prepare, and a caller with no sign-in, are refused the person's capture operations, and an agent is not_allowed on capture_pair_finish", async () => {
  const { device, code } = await start();
  const levels = new Map(operationList.map((operation) => [operation.name, operation.level]));
  const persons: [string, Record<string, unknown>][] = [
    ['capture_pair_start', { name: 'Made by a stranger', kind: 'phone' }],
    ['capture_list', {}],
    ['capture_set', { device: device.id, on: false }],
    ['capture_remove', { device: device.id }],
  ];
  for (const [name] of persons) {
    assert.equal(levels.get(name), 'you', name);
  }
  assert.equal(levels.get('capture_pair_finish'), 'none');
  const before = await lineCount();
  const refusals: [string, string, string | null, string][] = [];
  for (const { agent, token, connection } of [reader, preparer]) {
    // On the agent connection, and with the agent's token on the operation address.
    for (const [name, input] of [...persons, ['capture_pair_finish', { code }] as [string, Record<string, unknown>]]) {
      assert.equal(noted(await connection.call(name, input)).result, 'not_allowed', `${agent.level} ${name}`);
      assert.equal((await withToken(token, name, { ...input, ...(name === 'capture_list' || name === 'capture_pair_finish' ? {} : { request_id: crypto.randomUUID() }) })).result, 'not_allowed', `${agent.level} ${name}`);
      if (name !== 'capture_list') {
        refusals.push([`agent:${agent.id}`, name, null, 'not_allowed'], [`agent:${agent.id}`, name, null, 'not_allowed']);
      }
    }
  }
  // A caller with no sign-in is refused the four that are the person's. The
  // fifth is the one it may call, and a code that is not one is refused there.
  for (const [name, input] of persons) {
    assert.equal((await asNobody(name, { ...input, ...(name === 'capture_list' ? {} : { request_id: crypto.randomUUID() }) })).result, 'not_signed_in', name);
  }
  assert.equal((await asNobody('capture_pair_finish', { code: 'not a code' })).result, 'refused');
  // Each refused change by an agent is recorded under that agent. A stranger
  // leaves no line. Nothing was changed: the device is as it was, and the
  // code an agent sent was not used up.
  assert.deepEqual(await added(before), refusals);
  assert.deepEqual((await listed()).find((one) => one.id === device.id), device);
  await finish(code);
});

test("a caller with no sign-in may call capture_pair_finish, and the access contract's list of such operations is the list's own", async () => {
  assert.deepEqual(
    operationList.filter((operation) => operation.level === 'none').map((operation) => operation.name).sort(),
    ['account_connect_finish', 'capture_pair_finish', 'password_set', 'sign_in'],
  );
});

test('a good code pairs its device once: the token is in that answer only, and it is the sign-in of that device', async () => {
  const { device, code } = await start();
  const before = await lineCount();
  const answer = await asNobody('capture_pair_finish', { code });
  assert.deepEqual(Object.keys(answer).sort(), ['description', 'device', 'result', 'token']);
  assert.deepEqual([answer.result, answer.device], ['paired', device.id]);
  assert.match(String(answer.token), /^dld_[A-Za-z0-9_-]{43}$/);
  const token = String(answer.token);
  // The pairing is recorded as the device's own doing, and no answer of it is kept.
  assert.deepEqual(await added(before), [[`device:${device.id}`, 'capture_pair_finish', `device:${device.id}`, 'paired']]);
  assert.equal((await rows<{ answer: string }>('SELECT answer FROM operations_requests')).some((kept) => kept.answer.includes('paired')), false);
  // The device has not called yet, so it has not been seen.
  assert.equal((await listed()).find((one) => one.id === device.id)!.last_seen_at, null);

  // The token is that device's sign-in: its refused change is recorded under
  // the device, and it is seen from then on.
  assert.deepEqual(await withToken(token, 'whoami'), NOT_OPEN('whoami'));
  assert.deepEqual(await withToken(token, 'sign_out'), NOT_OPEN('sign_out'));
  assert.deepEqual((await added(before)).at(-1), [`device:${device.id}`, 'sign_out', null, 'not_allowed']);
  const seen = (await listed()).find((one) => one.id === device.id)!.last_seen_at;
  assert.ok(typeof seen === 'string' && seen >= device.made_at);
  // A token this install did not make is no sign-in.
  assert.equal((await withToken(`dld_${'a'.repeat(43)}`, 'whoami')).result, 'not_signed_in');
  assert.equal((await withToken(token.slice(0, -1), 'whoami')).result, 'not_signed_in');
  // The token does not run out by itself: with the device last seen a year
  // and more ago, it is still that device's sign-in.
  const database = await install.database();
  await database.prepare('UPDATE access_devices SET made_at = ?, last_seen_at = ? WHERE id = ?').bind('2020-01-01T00:00:00.000Z', '2020-01-02T00:00:00.000Z', device.id).run();
  assert.deepEqual(await withToken(token, 'whoami'), NOT_OPEN('whoami'));
});

test('a wrong code is refused however often it is tried, never locks, and leaves no line', async () => {
  const { device, code } = await start();
  const before = await lineCount();
  const wrong = [
    `dlp_${'a'.repeat(43)}`,
    // The right code with its last character changed, and with one more.
    code.slice(0, -1) + (code.endsWith('A') ? 'B' : 'A'),
    `${code}A`,
    code.slice('dlp_'.length),
    code.toUpperCase(),
    ` ${code}`,
    // Another kind of sign-in is not a pairing code.
    reader.token,
    'x',
  ];
  for (let round = 0; round < 4; round += 1) {
    for (const tried of wrong) {
      assert.deepEqual(await asNobody('capture_pair_finish', { code: tried }), { result: 'refused', description: 'That is not a pairing code of this install that can still be used.' });
    }
  }
  assert.equal((await asNobody('capture_pair_finish', {})).result, 'invalid_input');
  assert.equal((await asNobody('capture_pair_finish', { code, request_id: madeUp('request') })).result, 'invalid_input');
  // A stranger's wrong tries leave nothing in the record, and lock nothing.
  assert.deepEqual(await added(before), []);
  assert.deepEqual(await rows('SELECT * FROM access_tries'), []);
  assert.equal(typeof (await finish(code)), 'string');
  assert.equal((await listed()).some((one) => one.id === device.id), true);
});

test('a code that has run out is refused: a stored time moved past its ten minutes refuses it, and the next start removes it', async () => {
  const { device, code, expires_at } = await start();
  const database = await install.database();
  const moveTo = (time: string) => database.prepare('UPDATE access_pairings SET expires_at = ? WHERE device = ?').bind(time, device.id).run();
  // As if the ten minutes had just ended, and long ago.
  for (const past of [new Date(Date.now() - 1000).toISOString(), '2020-01-01T00:00:00.000Z']) {
    await moveTo(past);
    assert.equal((await asNobody('capture_pair_finish', { code })).result, 'refused', past);
  }
  // Only the time decided: put back, the same code pairs.
  await moveTo(expires_at);
  const token = await finish(code);
  // Run out again, with its device not yet seen, the row is removed by the
  // next start, so the started pairings do not grow without end.
  await moveTo('2020-01-01T00:00:00.000Z');
  assert.equal((await rows<{ device: string }>('SELECT device FROM access_pairings')).some((row) => row.device === device.id), true);
  await start();
  assert.equal((await rows<{ device: string }>('SELECT device FROM access_pairings')).some((row) => row.device === device.id), false);
  assert.equal((await asNobody('capture_pair_finish', { code })).result, 'refused');
  // The token it made before it ran out is still the device's sign-in.
  assert.deepEqual(await withToken(token, 'whoami'), NOT_OPEN('whoami'));
});

test("a code used twice: before the device's first call with its token it makes a new token and stops the earlier one, and after that call it is used up", async () => {
  const { device, code } = await start();
  const first = await finish(code);
  // The answer was lost. The same code, inside its ten minutes, again.
  const second = await finish(code);
  assert.notEqual(second, first);
  // The first token stopped, and a call with a stopped token uses nothing up.
  assert.equal((await withToken(first, 'whoami')).result, 'not_signed_in');
  const third = await finish(code);
  assert.equal((await withToken(second, 'whoami')).result, 'not_signed_in');
  // On the agent connection a device's token is no sign-in, so a request
  // there is not the device's first call either.
  const list = { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) };
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${third}` };
  assert.equal((await install.fetch('/mcp', { ...list, headers })).status, 401);
  assert.equal((await listed()).find((one) => one.id === device.id)!.last_seen_at, null);
  const fourth = await finish(code);
  assert.equal((await withToken(third, 'whoami')).result, 'not_signed_in');

  // The device's first call with its token, whatever that call answers.
  assert.deepEqual(await withToken(fourth, 'whoami'), NOT_OPEN('whoami'));
  // The code is used up, and stays so. The token goes on working.
  for (let again = 0; again < 3; again += 1) {
    assert.equal((await asNobody('capture_pair_finish', { code })).result, 'refused');
  }
  assert.deepEqual(await rows("SELECT device FROM access_pairings WHERE device = '" + device.id + "'"), []);
  assert.deepEqual(await withToken(fourth, 'whoami'), NOT_OPEN('whoami'));
  // One device, with one token, however often its code was used.
  assert.equal((await listed()).filter((one) => one.name === device.name).length, 1);
});

test('two devices: each code pairs its own device, each token is its own device, and one changes nothing of the other', async () => {
  const one = await start('phone');
  const two = await start('feeder');
  assert.notEqual(one.code, two.code);
  assert.notEqual(one.device.id, two.device.id);
  const tokenOne = await finish(one.code);
  const tokenTwo = await finish(two.code);
  assert.equal(answers.find((answer) => answer.token === tokenOne)!.device, one.device.id);
  assert.equal(answers.find((answer) => answer.token === tokenTwo)!.device, two.device.id);
  // Each token's refused change is recorded under its own device.
  const before = await lineCount();
  await withToken(tokenOne, 'sign_out');
  await withToken(tokenTwo, 'sign_out');
  assert.deepEqual(await added(before), [
    [`device:${one.device.id}`, 'sign_out', null, 'not_allowed'],
    [`device:${two.device.id}`, 'sign_out', null, 'not_allowed'],
  ]);
  // Both codes are used up, each by its own device's call.
  assert.equal((await asNobody('capture_pair_finish', { code: one.code })).result, 'refused');
  assert.equal((await asNobody('capture_pair_finish', { code: two.code })).result, 'refused');
  // Switching one off, then removing it, leaves the other as it was.
  assert.equal((await asPerson('capture_set', { device: one.device.id, on: false })).result, 'changed');
  assert.equal((await withToken(tokenOne, 'whoami')).result, 'switched_off');
  assert.deepEqual(await withToken(tokenTwo, 'whoami'), NOT_OPEN('whoami'));
  assert.equal((await asPerson('capture_remove', { device: one.device.id })).result, 'removed');
  assert.equal((await withToken(tokenOne, 'whoami')).result, 'not_signed_in');
  assert.deepEqual(await withToken(tokenTwo, 'whoami'), NOT_OPEN('whoami'));
  const left = (await listed()).find((device) => device.id === two.device.id)!;
  assert.deepEqual({ ...left, last_seen_at: null }, two.device);
});

test("a removed device's token is refused on its next call, and so is its code", async () => {
  const { device, code, token } = await paired();
  // Not yet seen, so its code could still be used: removal ends that too.
  const before = await lineCount();
  assert.equal((await asPerson('capture_remove', { device: device.id })).result, 'removed');
  assert.deepEqual(await withToken(token, 'whoami'), { result: 'not_signed_in', description: `${ANY_OPERATION_RESULTS.not_signed_in} \`whoami\` needs a sign-in.` });
  assert.equal((await withToken(token, 'sign_out', {})).result, 'not_signed_in');
  assert.equal((await asNobody('capture_pair_finish', { code })).result, 'refused');
  // It is nobody now, so its calls leave no line: only the removal did.
  assert.deepEqual(await added(before), [['you', 'capture_remove', `device:${device.id}`, 'removed']]);
  assert.deepEqual(await rows(`SELECT * FROM access_devices WHERE id = '${device.id}'`), []);
  assert.deepEqual(await rows(`SELECT * FROM access_pairings WHERE device = '${device.id}'`), []);
  // Its name is free again, for a new device with a new code and token.
  const again = await start('phone', device.name);
  assert.notEqual(again.device.id, device.id);
  await finish(again.code);
  assert.equal((await withToken(token, 'whoami')).result, 'not_signed_in');
});

test("a switched-off device's token is refused on its next call, on every operation, and works again when the device is switched on", async () => {
  const { device, token } = await paired();
  assert.deepEqual(await withToken(token, 'whoami'), NOT_OPEN('whoami'));
  assert.equal((await asPerson('capture_set', { device: device.id, on: false })).result, 'changed');
  const before = await lineCount();
  const off = { result: 'switched_off', description: "The caller's sign-in is switched off. This capture device is switched off." };
  for (const operation of ['whoami', 'capture_list', 'sign_in', 'capture_pair_finish', 'no_such_operation']) {
    assert.deepEqual(await withToken(token, operation), operation === 'no_such_operation' ? { result: 'invalid_input', description: `${ANY_OPERATION_RESULTS.invalid_input} There is no operation with that name.` } : off, operation);
  }
  // A refused change is recorded under the device. A refused read is not.
  assert.deepEqual(await added(before), [
    [`device:${device.id}`, 'sign_in', null, 'switched_off'],
    [`device:${device.id}`, 'capture_pair_finish', null, 'switched_off'],
  ]);
  // Switching it off erased nothing: it is listed, off, with its doors.
  assert.deepEqual({ ...(await listed()).find((one) => one.id === device.id)!, last_seen_at: null }, { ...device, on: false });
  // On again, the same token is its sign-in again.
  assert.equal((await asPerson('capture_set', { device: device.id, on: true })).result, 'changed');
  assert.deepEqual(await withToken(token, 'whoami'), NOT_OPEN('whoami'));
});

test('a device can call nothing in the operations list: on the operation address its token is refused every operation, and nothing is changed', async () => {
  const { device, token } = await paired();
  const others = await listed();
  const agents = (await person.call('agent_list')).agents;
  const settings = await person.call('settings_get');
  const before = await lineCount();
  // The whole list, each operation by its own address.
  for (const operation of operationList) {
    assert.deepEqual(await withToken(token, operation.name), NOT_OPEN(operation.name), operation.name);
  }
  assert.deepEqual(
    await added(before),
    operationList.filter((operation) => operation.changes).map((operation) => [`device:${device.id}`, operation.name, null, 'not_allowed']),
  );
  // The calls a device must never reach, each with an input its operation
  // would take, so that it is the rule that refuses and not the input check.
  const cookie = person.setCookies.at(-1)!.split(';')[0]!;
  const second = await start();
  const reaching: [string, Record<string, unknown>][] = [
    ['sign_in', { password }],
    ['password_set', { code: install.setupCode, password: madeUp('password') }],
    ['password_set', { current: password, password: madeUp('password') }],
    ['capture_pair_finish', { code: second.code }],
    ['capture_pair_start', { request_id: madeUp('request'), name: 'Made by a device', kind: 'phone' }],
    ['capture_set', { request_id: madeUp('request'), device: device.id, texts: true, on: true }],
    ['capture_remove', { request_id: madeUp('request'), device: second.device.id }],
    ['agent_create', { request_id: madeUp('request'), name: 'made-by-a-device', level: 'prepare' }],
    ['agent_set', { request_id: madeUp('request'), agent: reader.agent.id, on: false }],
    ['settings_set', { request_id: madeUp('request') }],
    ['activity_list', { limit: 10 }],
    ['brief_list', {}],
    ['sort_next', {}],
  ];
  for (const [name, input] of reaching) {
    // With the person's own cookie beside the token, the token alone is read.
    for (const extra of [{}, { cookie }] as Record<string, string>[]) {
      const sent = await post(install, name, input, { authorization: `Bearer ${token}`, ...extra });
      assert.deepEqual(noted(sent.answer), NOT_OPEN(name), name);
      assert.deepEqual(sent.response.headers.getSetCookie(), [], name);
    }
  }
  // Nothing was changed by any of it.
  assert.deepEqual((await listed()).map((one) => ({ ...one, last_seen_at: null })), [...others, second.device].map((one) => ({ ...one, last_seen_at: null })));
  assert.deepEqual((await person.call('agent_list')).agents, agents);
  assert.deepEqual(await person.call('settings_get'), settings);
  assert.equal((await person.call('whoami')).result, 'you');
  assert.equal((await screen(install).call('sign_in', { password })).result, 'signed_in');
  // The code the device sent was not used: it still pairs its own device.
  await finish(second.code);
});

test("on the agent connection a device's token is no sign-in: every request is refused before the protocol handler reads it", async () => {
  const { device, token } = await paired();
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}` };
  const bodies = [
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test-device', version: '1' } } }),
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'whoami', arguments: {} } }),
    JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'capture_remove', arguments: { request_id: madeUp('request'), device: device.id } } }),
    'not json {{{',
  ];
  const before = await lineCount();
  for (const body of bodies) {
    const response = await install.fetch('/mcp', { method: 'POST', headers, body });
    assert.equal(response.status, 401, body.slice(0, 60));
    assert.deepEqual(noted((await response.json()) as Answer), { result: 'not_signed_in', description: `${ANY_OPERATION_RESULTS.not_signed_in} The agent connection needs an agent sign-in on every request.` });
  }
  // A real client of the agent protocol cannot connect with it.
  await assert.rejects(agentConnection(install, token));
  // Nothing was recorded, the device was not noted as seen there, and it is
  // still listed.
  assert.deepEqual(await added(before), []);
  assert.equal((await listed()).find((one) => one.id === device.id)!.last_seen_at, null);
  // The same holds while it is switched off: the answer there is the one a
  // caller with no sign-in gets, not the one a switched-off agent gets.
  await asPerson('capture_set', { device: device.id, on: false });
  assert.equal((await install.fetch('/mcp', { method: 'POST', headers, body: bodies[1]! })).status, 401);
});

// A test-only operation that carries the device mark. No operation in the
// list carries it yet. It is served only by the door opened below, in this
// file, and no running install knows it.
const probe: Operation = {
  name: 'probe_add',
  part: 'probe',
  meaning: 'A test-only operation that a capture device may call. It goes through the texts door.',
  level: 'you',
  changes: true,
  device: true,
  request_id: true,
  input: {},
  results: { added: 'It was added.', door_off: 'The door this goes through is off.' },
};
const probeWork: Work = async ({ caller }) => ({
  answer: caller.kind === 'device' && !caller.doors.texts ? { result: 'door_off', description: 'The texts door of this device is off.' } : { result: 'added', description: 'A made-up thing was added.' },
  on: 'probe:1',
});

type Opened = {
  store: Store;
  access: Access;
  door: Door;
  // The time the door and access read.
  clock: { now: Date };
  // One call as the caller a token is, or as nobody with none, identified by
  // the real access at the clock's time.
  call(token: string | null, operation: string, input?: Record<string, unknown>): Promise<Answer>;
  asYou(operation: string, input?: Record<string, unknown>): Promise<Answer>;
};

// The parts, opened here over the install's own database: the real access
// and the real door, with the probe beside the list's operations.
async function openHere(landing?: (writes: readonly Write[]) => Promise<void>): Promise<Opened> {
  const store = await openStore((await install.database()) as unknown as D1Database, PART_TABLES);
  const waiting: Store =
    landing === undefined
      ? store
      : {
          rows: (sql, ...values) => store.rows(sql, ...values),
          landOne: (write) => store.landOne(write),
          async land(writes) {
            await landing(writes);
            return store.land(writes);
          },
        };
  const access = openAccess({ store, setupCode: undefined });
  const clock = { now: new Date() };
  const door = openDoor({ store: waiting, now: () => clock.now, operations: [...operationList, probe], work: { ...partsWork(store, access, noReaderYet), probe_add: probeWork } });
  const withId = (operation: string, input: Record<string, unknown>): Record<string, unknown> =>
    [...operationList, probe].find((one) => one.name === operation)?.request_id === true && input.request_id === undefined ? { ...input, request_id: crypto.randomUUID() } : input;
  const you: Caller = { kind: 'you', session: 'ab12' };
  return {
    store,
    access,
    door,
    clock,
    async call(token, operation, input = {}) {
      const { caller, seen } = await access.identify({ session: null, token }, clock.now);
      return noted((await door.run(caller, operation, withId(operation, input), seen)).answer);
    },
    async asYou(operation, input = {}) {
      return noted((await door.run(you, operation, withId(operation, input))).answer);
    },
  };
}

test('with the clock moved: a code is good until its ten minutes end and not at the moment they do, and a token made in time outlasts them', async () => {
  const here = await openHere();
  const made = new Date('2027-03-04T05:06:07.008Z');
  here.clock.now = made;
  const started = await here.asYou('capture_pair_start', { name: newName('clock'), kind: 'phone' });
  assert.equal(started.result, 'pair_this');
  assert.equal(started.expires_at, '2027-03-04T05:16:07.008Z');
  const code = String(started.code);
  const at = (milliseconds: number): void => void (here.clock.now = new Date(made.getTime() + milliseconds));
  const tenMinutes = 10 * 60_000;

  at(tenMinutes - 1);
  const inTime = await here.call(null, 'capture_pair_finish', { code });
  assert.equal(inTime.result, 'paired');
  // At the moment the ten minutes end, and after, the code is refused, though
  // its device has still not called.
  for (const late of [tenMinutes, tenMinutes + 1, 24 * 60 * 60_000, 366 * 24 * 60 * 60_000]) {
    at(late);
    assert.equal((await here.call(null, 'capture_pair_finish', { code })).result, 'refused', String(late));
  }
  // The clock moved back inside them, it is good again: only the time decides.
  at(tenMinutes - 1);
  const again = await here.call(null, 'capture_pair_finish', { code });
  assert.equal(again.result, 'paired');
  // A year on, the token it made is still the device's sign-in.
  at(366 * 24 * 60 * 60_000);
  assert.equal((await here.call(String(again.token), 'probe_add')).result, 'added');
  assert.equal((await here.call(String(inTime.token), 'probe_add')).result, 'not_signed_in');
});

test('a device may call the one operation that is marked for it, through the doors the person set, and the person may call it too; an agent may not, nor a caller with no sign-in', async () => {
  const here = await openHere();
  const { device, token } = await paired();
  const before = await lineCount();
  // The device, identified from its token by the real access.
  assert.equal((await here.call(token, 'probe_add')).result, 'added');
  // The person, and the person's own session on the running install has no
  // such operation at all.
  assert.equal((await here.asYou('probe_add')).result, 'added');
  assert.equal((await asPerson('probe_add')).result, 'invalid_input');
  // An agent, at Read and at Prepare, and a caller with no sign-in.
  assert.equal((await here.call(reader.token, 'probe_add')).result, 'not_allowed');
  assert.equal((await here.call(preparer.token, 'probe_add')).result, 'not_allowed');
  assert.equal((await here.call(null, 'probe_add')).result, 'not_signed_in');
  assert.equal((await here.call(`dld_${'b'.repeat(43)}`, 'probe_add')).result, 'not_signed_in');
  assert.deepEqual(await added(before), [
    [`device:${device.id}`, 'probe_add', 'probe:1', 'added'],
    ['you', 'probe_add', 'probe:1', 'added'],
    [`agent:${reader.agent.id}`, 'probe_add', null, 'not_allowed'],
    [`agent:${preparer.agent.id}`, 'probe_add', null, 'not_allowed'],
  ]);

  // The marked operation is the only one: with the same token, through the
  // same door, every operation in the list is refused.
  for (const operation of operationList) {
    assert.equal((await here.call(token, operation.name)).result, 'not_allowed', operation.name);
  }

  // A door the person switched off answers `door_off` on the device's next
  // call, and switched on again it is open again. The person is asked no door.
  assert.equal((await asPerson('capture_set', { device: device.id, texts: false })).result, 'changed');
  assert.equal((await here.call(token, 'probe_add')).result, 'door_off');
  assert.equal((await here.asYou('probe_add')).result, 'added');
  assert.equal((await asPerson('capture_set', { device: device.id, calls: false, contacts_in: false })).result, 'changed');
  assert.equal((await here.call(token, 'probe_add')).result, 'door_off');
  assert.equal((await asPerson('capture_set', { device: device.id, texts: true })).result, 'changed');
  assert.equal((await here.call(token, 'probe_add')).result, 'added');

  // `whoami` tells nobody but the person that it is the person. The door
  // refuses a device before it, and its work refuses one by itself.
  const { caller } = await here.access.identify({ session: null, token }, here.clock.now);
  assert.equal(caller.kind, 'device');
  await assert.rejects(here.access.work.whoami!({ caller, input: {}, now: here.clock.now }), /whoami reached access without the person or an agent/);
  await assert.rejects(here.access.work.whoami!({ caller: { kind: 'nobody' }, input: {}, now: here.clock.now }), /whoami reached access without the person or an agent/);

  // Switched off, then removed: refused on the next call, the marked one too.
  assert.equal((await asPerson('capture_set', { device: device.id, on: false })).result, 'changed');
  assert.equal((await here.call(token, 'probe_add')).result, 'switched_off');
  assert.equal((await asPerson('capture_set', { device: device.id, on: true })).result, 'changed');
  assert.equal((await here.call(token, 'probe_add')).result, 'added');
  assert.equal((await asPerson('capture_remove', { device: device.id })).result, 'removed');
  assert.equal((await here.call(token, 'probe_add')).result, 'not_signed_in');
});

test("a second finish that overlaps the device's first call makes no token: the code was used up while it was being answered", async () => {
  // The held door's first landing waits until it is let go.
  let arrive!: () => void;
  let release!: () => void;
  const reached = new Promise<void>((resolve) => (arrive = resolve));
  const gate = new Promise<void>((resolve) => (release = resolve));
  let holding = true;
  const held = await openHere(async (writes) => {
    if (holding && writes.length > 0) {
      holding = false;
      arrive();
      await gate;
    }
  });
  const { device, code, token } = await paired();
  // A second finish of the same code reads the pairing, which is still good,
  // and stops just before it lands its new token.
  const finishing = held.call(null, 'capture_pair_finish', { code });
  await Promise.race([reached, finishing]);
  // Meanwhile the device calls with the token it has.
  assert.deepEqual(await withToken(token, 'whoami'), NOT_OPEN('whoami'));
  release();
  // The second finish finds the code used up, and the device's token stands.
  assert.equal((await finishing).result, 'refused');
  assert.deepEqual(await withToken(token, 'whoami'), NOT_OPEN('whoami'));
  assert.equal((await listed()).filter((one) => one.id === device.id).length, 1);
});
