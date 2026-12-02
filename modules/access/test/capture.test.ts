// Capture devices: pairing one, managing it, and what its token may call.
//
// Most of this goes through a running install by the ways in. Three things
// cannot: a clock that moves, a landing held while something else lands, and
// an operation a device may call, since no operation in the list is open to
// one yet. For those the parts are opened here in Node over the install's own
// database, as the overlap tests do, with the real access and the real door,
// a clock the test moves, and one test-only operation that carries the
// device mark beside the list's own and writes one real row.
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
import { RETURN_PATH } from '../../host/src/addresses.ts';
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
  assert.deepEqual(Object.keys(first).sort(), ['code', 'description', 'device', 'expires_at', 'line', 'result']);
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

test('a caller with no sign-in may call capture_pair_finish: the door lets it through to the work, which answers a good code paired and a wrong one refused', async () => {
  assert.deepEqual(
    operationList.filter((operation) => operation.level === 'none').map((operation) => operation.name).sort(),
    ['account_connect_finish', 'capture_pair_finish', 'password_set', 'sign_in'],
  );
  // On a running install, with no cookie and no token.
  const { device, code } = await start();
  const wrong = await asNobody('capture_pair_finish', { code: `dlp_${'a'.repeat(43)}` });
  const good = await asNobody('capture_pair_finish', { code });
  assert.deepEqual([wrong.result, good.result, good.device], ['refused', 'paired', device.id]);
  // Through a door opened here the work can be watched. It ran once for each
  // call: it was the work that answered, not the door's check of who may
  // call, whose own refusals are the results any operation can return.
  const here = await openHere();
  let ran = 0;
  const assembled = partsWork(here.store, here.access, noReaderYet);
  const watched = openDoor({
    store: here.store,
    work: {
      ...assembled,
      capture_pair_finish: async (call) => {
        ran += 1;
        return assembled.capture_pair_finish!(call);
      },
    },
  });
  const second = await start();
  const nobody: Caller = { kind: 'nobody' };
  const refused = noted((await watched.run(nobody, 'capture_pair_finish', { code: `dlp_${'b'.repeat(43)}` })).answer);
  const paired = noted((await watched.run(nobody, 'capture_pair_finish', { code: second.code })).answer);
  assert.deepEqual(
    [ran, refused.result, paired.result, paired.device, ...[wrong, good, refused, paired].map((answer) => Object.hasOwn(ANY_OPERATION_RESULTS, answer.result))],
    [2, 'refused', 'paired', second.device.id, false, false, false, false],
  );
});

test('a good code pairs its device once: the token is in that answer only, and it is the sign-in of that device', async () => {
  const { device, code } = await start();
  const before = await lineCount();
  const answer = await asNobody('capture_pair_finish', { code });
  assert.deepEqual(Object.keys(answer).sort(), ['description', 'device', 'line', 'result', 'token']);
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
  const moveTo = (time: string, id = device.id) => database.prepare('UPDATE access_pairings SET expires_at = ? WHERE device = ?').bind(time, id).run();
  // As if the ten minutes had just ended, and long ago.
  for (const past of [new Date(Date.now() - 1000).toISOString(), '2020-01-01T00:00:00.000Z']) {
    await moveTo(past);
    assert.equal((await asNobody('capture_pair_finish', { code })).result, 'refused', past);
  }
  // Only the time decided: put back, the same code pairs.
  await moveTo(expires_at);
  const token = await finish(code);
  assert.deepEqual(await withToken(token, 'whoami'), NOT_OPEN('whoami'));

  // A code that ran out and was never used is removed by the next start, so
  // the started pairings do not grow without end.
  const other = await start();
  // A start for the first device, made while the other's code is still good:
  // its answer is kept, for the repeat below.
  const repeated = { request_id: madeUp('request'), device: device.id };
  assert.equal((await asPerson('capture_pair_start', repeated)).result, 'pair_this');
  await moveTo('2020-01-01T00:00:00.000Z', other.device.id);
  const stillThere = async (): Promise<boolean> => (await rows<{ device: string }>('SELECT device FROM access_pairings')).some((row) => row.device === other.device.id);
  assert.equal(await stillThere(), true);
  // A start that is refused, and a repeat answered from its kept answer, make
  // no code and remove none. The row stays, and it still cannot pair.
  assert.equal((await asPerson('capture_pair_start', { name: other.device.name, kind: 'phone' })).result, 'name_taken');
  assert.equal((await asPerson('capture_pair_start', { device: 'nosuchdevice' })).result, 'unknown_device');
  const again = await asPerson('capture_pair_start', repeated);
  assert.deepEqual([again.result, 'code' in again], ['pair_this', false]);
  assert.equal(await stillThere(), true);
  assert.equal((await asNobody('capture_pair_finish', { code: other.code })).result, 'refused');
  // The next start that makes a code removes it.
  await start();
  assert.equal(await stillThere(), false);
  assert.equal((await asNobody('capture_pair_finish', { code: other.code })).result, 'refused');
});

test('a code is used once: a second finish of it is refused as a wrong code is, at once and later, whoever asks, and the token it made stands', async () => {
  const { device, code } = await start();
  const before = await lineCount();
  const token = await finish(code);
  // The code was used up in the landing that made the token.
  assert.deepEqual(await rows(`SELECT device FROM access_pairings WHERE device = '${device.id}'`), []);
  const refused = { result: 'refused', description: 'That is not a pairing code of this install that can still be used.' };
  // At once, before the device has ever called with its token.
  for (let again = 0; again < 3; again += 1) {
    assert.deepEqual(await asNobody('capture_pair_finish', { code }), refused);
  }
  assert.equal((await listed()).find((one) => one.id === device.id)!.last_seen_at, null);
  // From the person's own session too.
  assert.deepEqual(await atTerminal('capture_pair_finish', { code }), refused);
  // The token was not replaced, and after the device has called it is the same.
  assert.deepEqual(await withToken(token, 'whoami'), NOT_OPEN('whoami'));
  assert.deepEqual(await asNobody('capture_pair_finish', { code }), refused);
  assert.deepEqual(await withToken(token, 'whoami'), NOT_OPEN('whoami'));
  // One token was ever made for this device.
  assert.equal(answers.filter((answer) => answer.result === 'paired' && answer.device === device.id).length, 1);
  // The one pairing, and the person's refused try. A stranger's leave no line.
  assert.deepEqual(await added(before), [
    [`device:${device.id}`, 'capture_pair_finish', `device:${device.id}`, 'paired'],
    ['you', 'capture_pair_finish', null, 'refused'],
  ]);
});

test('the person starts pairing again for a device there is: it gives a new code, the old token works until that code is finished, and then the device has a new token and the old one has stopped', async () => {
  const { device, code, token } = await paired();
  assert.deepEqual(await withToken(token, 'whoami'), NOT_OPEN('whoami'));
  const seen = (await listed()).find((one) => one.id === device.id)!;
  const before = await lineCount();

  const request = { request_id: madeUp('request'), device: device.id };
  const again = await asPerson('capture_pair_start', request);
  assert.equal(again.result, 'pair_this');
  assert.deepEqual(Object.keys(again).sort(), ['code', 'description', 'device', 'expires_at', 'line', 'result']);
  // The same device, as it is: no new one was made.
  assert.deepEqual(again.device, seen);
  assert.match(String(again.code), /^dlp_[A-Za-z0-9_-]{43}$/);
  assert.notEqual(again.code, code);
  assert.equal(again.description, `A new pairing code was made for the capture device "${device.name}". It is in this answer only the first time, and can be used until ${String(again.expires_at)}. The token the device has goes on working until this code is used.`);
  // A repeat is the same answer without the code, and makes no second code.
  const { code: _code, ...rest } = again;
  assert.deepEqual(await asPerson('capture_pair_start', request), rest);
  // The first code is not brought back by any of this.
  assert.equal((await asNobody('capture_pair_finish', { code })).result, 'refused');

  // While the new code waits, the device's token goes on working.
  assert.deepEqual(await withToken(token, 'whoami'), NOT_OPEN('whoami'));
  // Starting again once more, from the command line, replaces the code that
  // was waiting: a device has one pending code.
  const second = await atTerminal('capture_pair_start', { device: device.id });
  assert.equal(second.result, 'pair_this');
  assert.equal((await asNobody('capture_pair_finish', { code: String(again.code) })).result, 'refused');
  assert.deepEqual(await withToken(token, 'whoami'), NOT_OPEN('whoami'));
  assert.equal((await rows(`SELECT device FROM access_pairings WHERE device = '${device.id}'`)).length, 1);

  // The new code finished: the device has the new token, and the old one
  // stopped in the same landing.
  const fresh = await finish(String(second.code));
  assert.notEqual(fresh, token);
  assert.equal((await withToken(token, 'whoami')).result, 'not_signed_in');
  assert.deepEqual(await withToken(fresh, 'whoami'), NOT_OPEN('whoami'));
  assert.equal(answers.find((answer) => answer.token === fresh)!.device, device.id);
  // It is the same device still: one row, its name, kind and doors as they were.
  const after = (await listed()).filter((one) => one.name === device.name);
  assert.deepEqual(after.map((one) => ({ ...one, last_seen_at: null })), [device]);
  // And that code is used up like any other.
  assert.equal((await asNobody('capture_pair_finish', { code: String(second.code) })).result, 'refused');

  // What is not a start: no such device, both ways at once, and neither.
  assert.equal((await asPerson('capture_pair_start', { device: 'nosuchdevice' })).result, 'unknown_device');
  for (const input of [{ device: device.id, name: 'Another name' }, { device: device.id, kind: 'phone' }, {}, { name: 'A name alone' }, { kind: 'phone' }]) {
    assert.equal((await asPerson('capture_pair_start', input)).result, 'invalid_input', JSON.stringify(input));
  }
  assert.deepEqual(await added(before), [
    ['you', 'capture_pair_start', `device:${device.id}`, 'pair_this'],
    ['you', 'capture_pair_start', `device:${device.id}`, 'pair_this'],
    [`device:${device.id}`, 'capture_pair_finish', `device:${device.id}`, 'paired'],
    ['you', 'capture_pair_start', null, 'unknown_device'],
    ...Array.from({ length: 5 }, (): [string, string, null, string] => ['you', 'capture_pair_start', null, 'invalid_input']),
  ]);

  // A device whose first code ran out before it was ever used is paired the
  // same way: the person starts again, and nothing has to be removed.
  const never = await start();
  await (await install.database()).prepare('UPDATE access_pairings SET expires_at = ? WHERE device = ?').bind('2020-01-01T00:00:00.000Z', never.device.id).run();
  assert.equal((await asNobody('capture_pair_finish', { code: never.code })).result, 'refused');
  const renewed = await asPerson('capture_pair_start', { device: never.device.id });
  assert.equal(renewed.result, 'pair_this');
  assert.deepEqual(await withToken(await finish(String(renewed.code)), 'whoami'), NOT_OPEN('whoami'));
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

test("a removed device's token is no sign-in at all from its next call, and a code that was waiting for it is refused", async () => {
  const { device, token } = await paired();
  assert.deepEqual(await withToken(token, 'whoami'), NOT_OPEN('whoami'));
  // A code is waiting for it too: removal ends that as well.
  const pending = await asPerson('capture_pair_start', { device: device.id });
  const before = await lineCount();
  assert.equal((await asPerson('capture_remove', { device: device.id })).result, 'removed');
  // The caller is nobody now. An operation that needs a sign-in says so.
  assert.deepEqual(await withToken(token, 'whoami'), { result: 'not_signed_in', description: `${ANY_OPERATION_RESULTS.not_signed_in} \`whoami\` needs a sign-in.` });
  for (const operation of ['sign_out', 'capture_list', 'agent_list', 'brief_list']) {
    assert.equal((await withToken(token, operation)).result, 'not_signed_in', operation);
  }
  // And the four that need none answer it as they answer anyone with no
  // sign-in, by their own rules: word for word what a request with no token
  // at all is answered.
  const open: [string, Record<string, unknown>][] = [
    ['sign_in', {}],
    ['password_set', { password: madeUp('password') }],
    ['capture_pair_finish', { code: 'not a code' }],
    ['capture_pair_finish', { code: String(pending.code) }],
    ['account_connect_finish', {}],
  ];
  assert.deepEqual(open.map(([name]) => name).filter((name, at, all) => all.indexOf(name) === at).sort(), operationList.filter((operation) => operation.level === 'none').map((operation) => operation.name).sort());
  for (const [operation, input] of open) {
    assert.deepEqual(await withToken(token, operation, input), await asNobody(operation, input), operation);
  }
  assert.equal((await asNobody('capture_pair_finish', { code: String(pending.code) })).result, 'refused');
  // It is nobody, so its calls leave no line: only the removal did.
  assert.deepEqual(await added(before), [['you', 'capture_remove', `device:${device.id}`, 'removed']]);
  assert.deepEqual(await rows(`SELECT * FROM access_devices WHERE id = '${device.id}'`), []);
  assert.deepEqual(await rows(`SELECT * FROM access_pairings WHERE device = '${device.id}'`), []);
  // Its name is free again, for a new device with a new code and token.
  const again = await start('phone', device.name);
  assert.notEqual(again.device.id, device.id);
  await finish(again.code);
  assert.equal((await withToken(token, 'whoami')).result, 'not_signed_in');
});

test("a switched-off device's token is refused on its next call, on every operation, and works again when the device is switched on; a code that was waiting for it is ended, and none is made or finished while it is off", async () => {
  const { device, token } = await paired();
  assert.deepEqual(await withToken(token, 'whoami'), NOT_OPEN('whoami'));
  // A code is waiting for it when it is switched off.
  const pending = await asPerson('capture_pair_start', { device: device.id });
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
  // Switching it off ended the code that was waiting, and no code is made
  // for a device that is off.
  assert.deepEqual(await rows(`SELECT device FROM access_pairings WHERE device = '${device.id}'`), []);
  assert.equal((await asNobody('capture_pair_finish', { code: String(pending.code) })).result, 'refused');
  assert.deepEqual(await asPerson('capture_pair_start', { device: device.id }), {
    result: 'device_off',
    description: `The capture device "${device.name}" is switched off, and a device that is off is not paired.`,
  });
  assert.deepEqual(await rows(`SELECT device FROM access_pairings WHERE device = '${device.id}'`), []);
  // Switching it off erased nothing else: it is listed, off, with its doors.
  assert.deepEqual({ ...(await listed()).find((one) => one.id === device.id)!, last_seen_at: null }, { ...device, on: false });
  // On again, the same token is its sign-in again. The ended code stays ended.
  assert.equal((await asPerson('capture_set', { device: device.id, on: true })).result, 'changed');
  assert.deepEqual(await withToken(token, 'whoami'), NOT_OPEN('whoami'));
  assert.equal((await asNobody('capture_pair_finish', { code: String(pending.code) })).result, 'refused');

  // The finish refuses an off device by itself, whatever else would have
  // ended the code first: here a code is waiting, and the device's row is
  // switched off straight in the database, past `capture_set`.
  const waiting = await asPerson('capture_pair_start', { device: device.id });
  const database = await install.database();
  await database.prepare('UPDATE access_devices SET is_on = 0 WHERE id = ?').bind(device.id).run();
  assert.equal((await rows(`SELECT device FROM access_pairings WHERE device = '${device.id}'`)).length, 1);
  assert.equal((await asNobody('capture_pair_finish', { code: String(waiting.code) })).result, 'refused');
  assert.equal((await withToken(token, 'whoami')).result, 'switched_off');
  // Nothing was given: on again, the old token is still the device's, and
  // the code, which was never used or ended, now pairs.
  await database.prepare('UPDATE access_devices SET is_on = 1 WHERE id = ?').bind(device.id).run();
  assert.deepEqual(await withToken(token, 'whoami'), NOT_OPEN('whoami'));
  const fresh = await finish(String(waiting.code));
  assert.equal((await withToken(token, 'whoami')).result, 'not_signed_in');
  assert.deepEqual(await withToken(fresh, 'whoami'), NOT_OPEN('whoami'));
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

test("the Google return answers a request that carries a device's token exactly as it answers one without it", async () => {
  // The return is a browser's route. It reads no `Authorization` header, so
  // a device's token changes nothing of it, whichever way the return goes.
  const { device, token } = await paired();
  const before = await lineCount();
  const returns = [`${RETURN_PATH}?state=${'c'.repeat(43)}&code=a-made-up-code`, `${RETURN_PATH}?state=${'c'.repeat(43)}`, `${RETURN_PATH}?error=access_denied`, RETURN_PATH];
  const told = async (path: string, headers: Record<string, string>): Promise<unknown> => {
    const response = await install.fetch(path, { headers });
    return {
      status: response.status,
      location: response.headers.get('location'),
      store: response.headers.get('cache-control'),
      referrer: response.headers.get('referrer-policy'),
      cookies: response.headers.getSetCookie(),
      body: await response.text(),
    };
  };
  const presented = [{ authorization: `Bearer ${token}` }, { authorization: `Bearer dld_${'d'.repeat(43)}` }, { authorization: `Bearer ${reader.token}` }];
  for (const state of ['on', 'off']) {
    for (const path of returns) {
      const plain = (await told(path, {})) as { status: number; location: string };
      assert.equal(plain.status, 303, path);
      assert.ok(plain.location.startsWith('/#/accounts?returned='), path);
      for (const headers of presented) {
        assert.deepEqual(await told(path, headers), plain, `${state} ${path}`);
      }
    }
    // The same while the device is switched off: it is not refused there as
    // a device, because it is not read as one.
    await asPerson('capture_set', { device: device.id, on: state === 'on' ? false : true });
  }
  // The route did not read the token: the device was not noted as seen, and
  // nothing but the two switches was recorded.
  assert.equal((await listed()).find((one) => one.id === device.id)!.last_seen_at, null);
  assert.deepEqual((await added(before)).map((line) => line[1]), ['capture_set', 'capture_set']);
});

// Test-only operations that carry the device mark. No operation in the list
// carries it yet. They are served only by the door opened below, in this
// file, and no running install knows them. Each says which door a device's
// call comes through, as a marked operation must. The first comes through
// the texts door and writes one real row, into a table this file makes. The
// second comes through it too and writes nothing. The third comes through no
// door, as a check-in will, and writes nothing. Each answer carries a value
// only a device in good standing may be told.
const DOOR_OFF_WORDS = 'The texts door of this device is off, so nothing was taken in.';
const PROTECTED = 'a made-up value only a device in good standing is told';
const probe: Operation = {
  name: 'probe_add',
  part: 'probe',
  meaning: 'A test-only operation that a capture device may call. It comes through the texts door and writes a row.',
  level: 'you',
  changes: true,
  device: true,
  door: 'texts',
  request_id: true,
  input: { mark: { kind: 'text', meaning: 'A made-up mark to keep.', required: false, max: 64 } },
  results: { added: 'It was added.', door_off: DOOR_OFF_WORDS },
};
const probeAsk: Operation = {
  name: 'probe_ask',
  part: 'probe',
  meaning: 'A test-only operation that a capture device may call. It comes through the texts door and writes nothing.',
  level: 'you',
  changes: false,
  device: true,
  door: 'texts',
  request_id: false,
  input: {},
  results: { told: 'It was told.', door_off: DOOR_OFF_WORDS },
};
const probeCheckIn: Operation = {
  name: 'probe_check_in',
  part: 'probe',
  meaning: 'A test-only operation that a capture device may call. It comes through no door and writes nothing.',
  level: 'you',
  changes: false,
  device: true,
  door: 'none',
  request_id: false,
  input: {},
  results: { noted: 'It was noted.' },
};
const probes = [probe, probeAsk, probeCheckIn];
// How often the work that writes a row ran. No work here looks at a door:
// the door of operations does.
let probeRuns = 0;
const probesWork: Record<string, Work> = {
  probe_add: async ({ caller, input }) => {
    probeRuns += 1;
    return {
      answer: { result: 'added', description: 'A made-up thing was added.', value: PROTECTED },
      on: 'probe:1',
      writes: [{ sql: 'INSERT INTO probe_rows (mark, by) VALUES (?, ?)', values: [typeof input.mark === 'string' ? input.mark : 'unmarked', caller.kind] }],
    };
  },
  probe_ask: async () => ({ answer: { result: 'told', description: 'A made-up thing was told.', value: PROTECTED } }),
  probe_check_in: async () => ({ answer: { result: 'noted', description: 'A made-up check-in was noted.', value: PROTECTED } }),
};
const SUCCESS: Record<string, string> = { probe_add: 'added', probe_ask: 'told', probe_check_in: 'noted' };

async function probeRows(mark: string): Promise<number> {
  return (await rows<{ n: number }>(`SELECT COUNT(*) AS n FROM probe_rows WHERE mark = '${mark}'`))[0]!.n;
}

type Opened = {
  store: Store;
  access: Access;
  door: Door;
  // The time the door and access read.
  clock: { now: Date };
  // One call as the caller a token is, or as nobody with none, identified by
  // the real access at the clock's time, with the standing access gave.
  call(token: string | null, operation: string, input?: Record<string, unknown>): Promise<Answer>;
  asYou(operation: string, input?: Record<string, unknown>): Promise<Answer>;
};

// The parts, opened here over the install's own database: the real access
// and the real door, with the probes beside the list's operations. With
// `landing`, each landing of this door waits on it first.
async function openHere(landing?: (writes: readonly Write[]) => Promise<void>): Promise<Opened> {
  const database = await install.database();
  await database.prepare('CREATE TABLE IF NOT EXISTS probe_rows (id INTEGER PRIMARY KEY AUTOINCREMENT, mark TEXT NOT NULL, by TEXT NOT NULL) STRICT').run();
  const store = await openStore(database as unknown as D1Database, PART_TABLES);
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
  const door = openDoor({ store: waiting, now: () => clock.now, operations: [...operationList, ...probes], work: { ...partsWork(store, access, noReaderYet), ...probesWork } });
  const withId = (operation: string, input: Record<string, unknown>): Record<string, unknown> =>
    [...operationList, ...probes].find((one) => one.name === operation)?.request_id === true && input.request_id === undefined ? { ...input, request_id: crypto.randomUUID() } : input;
  const you: Caller = { kind: 'you', session: 'ab12' };
  return {
    store,
    access,
    door,
    clock,
    async call(token, operation, input = {}) {
      const { caller, seen, standing } = await access.identify({ session: null, token }, clock.now);
      return noted((await door.run(caller, operation, withId(operation, input), seen, standing)).answer);
    },
    async asYou(operation, input = {}) {
      return noted((await door.run(you, operation, withId(operation, input))).answer);
    },
  };
}

type Hold = { reached: Promise<void>; release(): void };

// A door whose first landings that hold anything each wait until let go:
// one of them, or as many as asked for, one after another.
async function openHeld(count = 1): Promise<{ here: Opened; reached: Promise<void>; release(): void; holds: Hold[] }> {
  const holds = Array.from({ length: count }, () => {
    let arrive!: () => void;
    let release!: () => void;
    const reached = new Promise<void>((resolve) => (arrive = resolve));
    const gate = new Promise<void>((resolve) => (release = resolve));
    return { reached, release, arrive, gate };
  });
  let next = 0;
  const here = await openHere(async (writes) => {
    if (next < holds.length && writes.length > 0) {
      const mine = holds[next]!;
      next += 1;
      mine.arrive();
      await mine.gate;
    }
  });
  return { here, reached: holds[0]!.reached, release: holds[0]!.release, holds };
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

  // At the moment the ten minutes end, and after, the code is refused, though
  // it was never used.
  for (const late of [tenMinutes, tenMinutes + 1, 24 * 60 * 60_000, 366 * 24 * 60 * 60_000]) {
    at(late);
    assert.equal((await here.call(null, 'capture_pair_finish', { code })).result, 'refused', String(late));
  }
  // The clock moved back inside them, it is good: only the time decided.
  at(tenMinutes - 1);
  const inTime = await here.call(null, 'capture_pair_finish', { code });
  assert.equal(inTime.result, 'paired');
  // And it was good once: the same moment again, it is used up.
  assert.equal((await here.call(null, 'capture_pair_finish', { code })).result, 'refused');
  // A year on, the token it made is still the device's sign-in.
  at(366 * 24 * 60 * 60_000);
  assert.equal((await here.call(String(inTime.token), 'probe_add')).result, 'added');
});

test('a device may call the operations that are marked for it, each through the door it names, and the person may call them too; an agent may not, nor a caller with no sign-in', async () => {
  const here = await openHere();
  const { device, token } = await paired();
  const before = await lineCount();
  // The device, identified from its token by the real access. Its row lands.
  assert.equal((await here.call(token, 'probe_add', { mark: device.id })).result, 'added');
  assert.equal(await probeRows(device.id), 1);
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
  // The two that write nothing, the same: a device and the person are given
  // the result, and nobody else is.
  for (const operation of ['probe_ask', 'probe_check_in']) {
    assert.deepEqual([await here.call(token, operation), await here.asYou(operation)].map((answer) => [answer.result, answer.value]), [[SUCCESS[operation], PROTECTED], [SUCCESS[operation], PROTECTED]], operation);
    for (const other of [reader.token, preparer.token, null, `dld_${'b'.repeat(43)}`]) {
      const refused = await here.call(other, operation);
      assert.equal(refused.result, other === null || other.startsWith('dld_') ? 'not_signed_in' : 'not_allowed', operation);
      assert.equal('value' in refused, false, operation);
    }
  }

  // The marked operations are the only ones: with the same token, through
  // the same door, every operation in the list is refused.
  for (const operation of operationList) {
    assert.equal((await here.call(token, operation.name)).result, 'not_allowed', operation.name);
  }

  // A door the person switched off answers `door_off` on the device's next
  // call, in the operation's own words, and its work does not run. Switched
  // on again it is open again. The person is asked no door, and an operation
  // that comes through no door is not asked one either.
  const ran = probeRuns;
  assert.equal((await asPerson('capture_set', { device: device.id, texts: false })).result, 'changed');
  const shut = { request_id: madeUp('request'), mark: device.id };
  assert.deepEqual(await here.call(token, 'probe_add', shut), { result: 'door_off', description: DOOR_OFF_WORDS });
  assert.deepEqual(await here.call(token, 'probe_ask'), { result: 'door_off', description: DOOR_OFF_WORDS });
  assert.equal((await here.call(token, 'probe_check_in')).result, 'noted');
  assert.equal(probeRuns, ran);
  assert.equal((await here.asYou('probe_add')).result, 'added');
  assert.equal((await asPerson('capture_set', { device: device.id, calls: false, contacts_in: false })).result, 'changed');
  assert.equal((await here.call(token, 'probe_add', { mark: device.id })).result, 'door_off');
  assert.equal(await probeRows(device.id), 1);
  assert.equal((await asPerson('capture_set', { device: device.id, texts: true })).result, 'changed');
  // The refusal for the door was a refused change, with its line, and no
  // answer of it was kept: the very same request, sent again now the door is
  // on, runs and adds.
  assert.deepEqual(await rows(`SELECT 1 FROM operations_requests WHERE request_id = 'device:${device.id}/${shut.request_id}'`), []);
  assert.equal((await here.call(token, 'probe_add', shut)).result, 'added');
  assert.equal(await probeRows(device.id), 2);
  assert.equal((await here.call(token, 'probe_ask')).result, 'told');

  // `whoami` tells nobody but the person that it is the person. The door
  // refuses a device before it, and its work refuses one by itself.
  const { caller, standing } = await here.access.identify({ session: null, token }, here.clock.now);
  assert.equal(caller.kind, 'device');
  await assert.rejects(here.access.work.whoami!({ caller, input: {}, now: here.clock.now }), /whoami reached access without the person or an agent/);
  await assert.rejects(here.access.work.whoami!({ caller: { kind: 'nobody' }, input: {}, now: here.clock.now }), /whoami reached access without the person or an agent/);
  // Access hands a device's standing with the device, and with no other
  // caller. A device let in without one is let no further: nothing runs.
  assert.ok(standing !== undefined);
  assert.equal((await here.access.identify({ session: null, token: reader.token }, here.clock.now)).standing, undefined);
  for (const operation of probes) {
    await assert.rejects(here.door.run(caller, operation.name, operation.request_id ? { request_id: madeUp('request'), mark: device.id } : {}), /let in with no standing/, operation.name);
  }
  assert.equal(await probeRows(device.id), 2);
  // A standing names only a door there is.
  assert.throws(() => standing.holds('people_out' as never), /no such door/);
  assert.throws(() => standing.holds('texts = 1 OR 1' as never), /no such door/);
  // A marked operation that does not say which door it comes through cannot
  // be served at all: the door does not open with it in its list.
  const { door: _door, ...noDoor } = probe;
  assert.throws(
    () => openDoor({ store: here.store, operations: [...operationList, noDoor as Operation], work: { ...partsWork(here.store, here.access, noReaderYet), probe_add: probesWork.probe_add! } }),
    /probe_add is marked for a capture device but does not say which door it comes through, or that it comes through none/,
  );

  // Switched off, then removed: refused on the next call, the marked ones too.
  assert.equal((await asPerson('capture_set', { device: device.id, on: false })).result, 'changed');
  assert.equal((await here.call(token, 'probe_add', { mark: device.id })).result, 'switched_off');
  assert.equal((await here.call(token, 'probe_check_in')).result, 'switched_off');
  assert.equal((await asPerson('capture_set', { device: device.id, on: true })).result, 'changed');
  assert.equal((await here.call(token, 'probe_add', { mark: device.id })).result, 'added');
  assert.equal((await asPerson('capture_remove', { device: device.id })).result, 'removed');
  assert.equal((await here.call(token, 'probe_add', { mark: device.id })).result, 'not_signed_in');
  assert.equal((await here.call(token, 'probe_check_in')).result, 'not_signed_in');
  assert.equal(await probeRows(device.id), 3);
});

// What the person may do while a device's call waits at its landing, and how
// the device's standing then is. `gone`: its token is no longer a sign-in.
// `off`: it is switched off. `door`: the texts door is off. `holds`: nothing
// the check asks about has changed as the landing lands.
type Overlap = { name: string; standing: 'holds' | 'gone' | 'off' | 'door'; meanwhile(device: CaptureDevice): Promise<void> };
const turn = async (device: CaptureDevice, input: Record<string, unknown>): Promise<void> => {
  assert.equal((await asPerson('capture_set', { device: device.id, ...input })).result, 'changed');
};
// The token a device was given when it was paired again in an overlap.
let pairedAgain = '';
const OVERLAPS: Overlap[] = [
  // Nothing happens, and a door it does not come through is closed: these
  // show the wait itself refuses nothing.
  { name: 'nothing', standing: 'holds', meanwhile: async () => {} },
  { name: 'another door closed', standing: 'holds', meanwhile: (device) => turn(device, { calls: false, contacts_in: false }) },
  { name: 'removed', standing: 'gone', meanwhile: async (device) => void assert.equal((await asPerson('capture_remove', { device: device.id })).result, 'removed') },
  { name: 'switched off', standing: 'off', meanwhile: (device) => turn(device, { on: false }) },
  {
    name: 'paired again',
    standing: 'gone',
    meanwhile: async (device) => {
      const again = await asPerson('capture_pair_start', { device: device.id });
      pairedAgain = await finish(String(again.code));
    },
  },
  { name: 'its door closed', standing: 'door', meanwhile: (device) => turn(device, { texts: false }) },
  // Closed and opened again before the landing: the door is on as it lands.
  {
    name: 'its door closed and opened again',
    standing: 'holds',
    meanwhile: async (device) => {
      await turn(device, { texts: false });
      await turn(device, { texts: true });
    },
  },
];
// What a new call of an operation is answered for a device whose standing is
// as given: the operation's own result while it holds, and otherwise the
// refusal. An operation that comes through no door is asked none.
function answerFor(operation: Operation, standing: Overlap['standing']): string {
  const refusals = { holds: SUCCESS[operation.name]!, gone: 'not_signed_in', off: 'switched_off', door: operation.door === 'none' ? SUCCESS[operation.name]! : 'door_off' };
  return refusals[standing];
}
const refusalLine = (device: CaptureDevice, result: string): [string, string, string | null, string][] =>
  result === 'switched_off' || result === 'door_off' ? [[`device:${device.id}`, 'probe_add', null, result]] : [];

test("a marked write that was let in lands nothing once its device is removed, switched off, paired again or has its door closed before the landing: the landing checks the device as it then is, and the answer is a new call's", async () => {
  for (const one of OVERLAPS) {
    const { device, token } = await paired();
    const { here, reached, release } = await openHeld();
    const request = { request_id: madeUp('request'), mark: device.id };
    const ran = probeRuns;
    // The device is let in, its work runs, and its landing waits.
    const calling = here.call(token, 'probe_add', request);
    await Promise.race([reached, calling]);
    assert.equal(probeRuns, ran + 1, one.name);
    assert.equal(await probeRows(device.id), 0, one.name);
    await one.meanwhile(device);
    const after = await lineCount();
    release();
    const answer = await calling;
    const expected = answerFor(probe, one.standing);
    const landed = expected === 'added' ? 1 : 0;
    assert.equal(answer.result, expected, one.name);
    // No row of the work landed, nor the line of an accepted call, nor a kept
    // answer. The work was not run a second time.
    assert.equal(await probeRows(device.id), landed, one.name);
    assert.equal(probeRuns, ran + 1, one.name);
    assert.deepEqual(await added(after), landed === 1 ? [[`device:${device.id}`, 'probe_add', 'probe:1', 'added']] : refusalLine(device, expected), one.name);
    const kept = await rows<{ answer: string }>(`SELECT answer FROM operations_requests WHERE request_id = 'device:${device.id}/${request.request_id}'`);
    assert.deepEqual(kept.map((row) => (JSON.parse(row.answer) as Answer).result), landed === 1 ? ['added'] : [], one.name);
    if (landed === 0) {
      assert.equal(JSON.stringify(answer).includes(PROTECTED), false, one.name);
    }
    // It is the answer a new call with the same token gets now.
    const plain = await openHere();
    assert.equal((await plain.call(token, 'probe_add', { mark: device.id })).result, expected, one.name);
    assert.equal(await probeRows(device.id), landed * 2, one.name);
    // A device paired again goes on with its new token.
    if (one.name === 'paired again') {
      assert.equal((await plain.call(pairedAgain, 'probe_add', { mark: device.id })).result, 'added');
      assert.equal(await probeRows(device.id), 1);
    }
  }
});

test('a kept answer is not given again to a device whose standing has gone: a repeat of a request ID held until the device is removed, switched off, paired again or has its door closed is answered as a new call would be, and never with the kept answer', async () => {
  for (const one of OVERLAPS) {
    const { device, token } = await paired();
    const plain = await openHere();
    const request = { request_id: madeUp('request'), mark: device.id };
    // The first call lands, and its answer is kept.
    const first = await plain.call(token, 'probe_add', request);
    assert.deepEqual([first.result, first.value, await probeRows(device.id)], ['added', PROTECTED, 1], one.name);
    const ran = probeRuns;
    // The same request again. The door finds the kept answer, and the
    // landing that would let it be given, which is the check alone, waits.
    const { here, reached, release } = await openHeld();
    const repeating = here.call(token, 'probe_add', request);
    await Promise.race([reached, repeating]);
    await one.meanwhile(device);
    const after = await lineCount();
    release();
    const answer = await repeating;
    const expected = answerFor(probe, one.standing);
    if (expected === 'added') {
      // Standing as it was: the kept answer, and no line for a repeat.
      assert.deepEqual(answer, first, one.name);
      assert.deepEqual(await added(after), [], one.name);
    } else {
      // Standing gone: what a new call is answered, with nothing of the
      // kept answer in it.
      assert.equal(answer.result, expected, one.name);
      assert.equal(JSON.stringify(answer).includes(PROTECTED), false, one.name);
      assert.deepEqual(await added(after), refusalLine(device, expected), one.name);
    }
    // Either way the change was made once, the work ran once, and the kept
    // answer is still the one that was kept.
    assert.equal(await probeRows(device.id), 1, one.name);
    assert.equal(probeRuns, ran, one.name);
    const kept = await rows<{ answer: string }>(`SELECT answer FROM operations_requests WHERE request_id = 'device:${device.id}/${request.request_id}'`);
    assert.deepEqual(kept.map((row) => JSON.parse(row.answer) as Answer), [first], one.name);
    // The same request once more, not held, is answered the same.
    assert.equal((await plain.call(token, 'probe_add', request)).result, expected, one.name);
    assert.equal(await probeRows(device.id), 1, one.name);
  }
});

test("on the door's second pass too: a call whose landing clashed because the same request landed first is given that kept answer only if its device still stands when it would be given", async () => {
  for (const one of OVERLAPS) {
    const { device, token } = await paired();
    const plain = await openHere();
    const request = { request_id: madeUp('request'), mark: device.id };
    // One call is let in, finds no kept answer, runs its work, and waits at
    // its landing.
    const { here, holds } = await openHeld(2);
    const calling = here.call(token, 'probe_add', request);
    await Promise.race([holds[0]!.reached, calling]);
    // The same request, sent again, lands first: its answer is the kept one.
    const first = await plain.call(token, 'probe_add', request);
    assert.deepEqual([first.result, await probeRows(device.id)], ['added', 1], one.name);
    // The waiting landing clashes on it. The door's second pass finds the
    // kept answer, and the landing that would let it be given waits in turn.
    holds[0]!.release();
    await Promise.race([holds[1]!.reached, calling]);
    await one.meanwhile(device);
    const after = await lineCount();
    holds[1]!.release();
    const answer = await calling;
    const expected = answerFor(probe, one.standing);
    if (expected === 'added') {
      assert.deepEqual(answer, first, one.name);
    } else {
      assert.equal(answer.result, expected, one.name);
      assert.equal(JSON.stringify(answer).includes(PROTECTED), false, one.name);
    }
    assert.deepEqual(await added(after), expected === 'added' ? [] : refusalLine(device, expected), one.name);
    // The change was made once.
    assert.equal(await probeRows(device.id), 1, one.name);
  }
});

test('a marked operation that writes nothing gives a device its result only after the same check: held until the device is removed, switched off, paired again or has its door closed, it is answered as a new call would be', async () => {
  for (const operation of [probeAsk, probeCheckIn]) {
    for (const one of OVERLAPS) {
      const about = `${operation.name}, ${one.name}`;
      const { device, token } = await paired();
      const { here, reached, release } = await openHeld();
      // The device is let in and the work runs. It hands back nothing to
      // write, and the landing that lets its result be given waits.
      const calling = here.call(token, operation.name);
      await Promise.race([reached, calling]);
      await one.meanwhile(device);
      const after = await lineCount();
      release();
      const answer = await calling;
      const expected = answerFor(operation, one.standing);
      assert.equal(answer.result, expected, about);
      // The result reaches the device only while its standing holds.
      assert.equal(JSON.stringify(answer).includes(PROTECTED), expected === SUCCESS[operation.name], about);
      if (expected === 'door_off') {
        assert.deepEqual(answer, { result: 'door_off', description: DOOR_OFF_WORDS }, about);
      }
      // A read leaves no line, refused or not, and nothing was written.
      assert.deepEqual(await added(after), [], about);
      // It is the answer a new call gets now.
      assert.equal((await (await openHere()).call(token, operation.name)).result, expected, about);
    }
  }
});

test('two finishes of one code at the same moment make one token, and a finish that was reading a good code while its device was switched off or removed makes none', async () => {
  // Two at once: the first to land uses the code up, and the other, which
  // read it as good, is refused in its landing.
  {
    const { device, code } = await start();
    const { here, reached, release } = await openHeld();
    const first = here.call(null, 'capture_pair_finish', { code });
    await Promise.race([reached, first]);
    const token = await finish(code);
    release();
    assert.equal((await first).result, 'refused');
    assert.deepEqual(await withToken(token, 'whoami'), NOT_OPEN('whoami'));
    assert.equal(answers.filter((answer) => answer.result === 'paired' && answer.device === device.id).length, 1);
    assert.equal((await asNobody('capture_pair_finish', { code })).result, 'refused');
  }
  // Switched off, or removed, between the read and the landing. For a device
  // that already has a token, that token is not replaced either.
  for (const ending of ['off', 'removed'] as const) {
    const { device, token } = await paired();
    const again = await asPerson('capture_pair_start', { device: device.id });
    const { here, reached, release } = await openHeld();
    const finishing = here.call(null, 'capture_pair_finish', { code: String(again.code) });
    await Promise.race([reached, finishing]);
    assert.equal((await asPerson(ending === 'off' ? 'capture_set' : 'capture_remove', { device: device.id, ...(ending === 'off' ? { on: false } : {}) })).result, ending === 'off' ? 'changed' : 'removed');
    release();
    assert.equal((await finishing).result, 'refused', ending);
    assert.equal(answers.filter((answer) => answer.result === 'paired' && answer.device === device.id).length, 1, ending);
    if (ending === 'off') {
      // On again, the device still has the token it had, and the code is gone.
      assert.equal((await asPerson('capture_set', { device: device.id, on: true })).result, 'changed');
      assert.deepEqual(await withToken(token, 'whoami'), NOT_OPEN('whoami'));
      assert.equal((await asNobody('capture_pair_finish', { code: String(again.code) })).result, 'refused');
    } else {
      assert.equal((await withToken(token, 'whoami')).result, 'not_signed_in');
    }
  }
  // The finish's landing checks that the device is on by itself, whatever
  // else would have ended the code: here the device's row is switched off
  // straight in the database, so the code is still waiting when it lands.
  {
    const { device, token } = await paired();
    const again = await asPerson('capture_pair_start', { device: device.id });
    const { here, reached, release } = await openHeld();
    const finishing = here.call(null, 'capture_pair_finish', { code: String(again.code) });
    await Promise.race([reached, finishing]);
    const database = await install.database();
    await database.prepare('UPDATE access_devices SET is_on = 0 WHERE id = ?').bind(device.id).run();
    assert.equal((await rows(`SELECT device FROM access_pairings WHERE device = '${device.id}'`)).length, 1);
    release();
    assert.equal((await finishing).result, 'refused');
    assert.equal(answers.filter((answer) => answer.result === 'paired' && answer.device === device.id).length, 1);
    await database.prepare('UPDATE access_devices SET is_on = 1 WHERE id = ?').bind(device.id).run();
    assert.deepEqual(await withToken(token, 'whoami'), NOT_OPEN('whoami'));
  }
  // A start for a device there is, overlapped by its switch-off, leaves no
  // code waiting for a device that is off: it answers as a new start would.
  {
    const { device } = await paired();
    const { here, reached, release } = await openHeld();
    const starting = here.asYou('capture_pair_start', { device: device.id });
    await Promise.race([reached, starting]);
    assert.equal((await asPerson('capture_set', { device: device.id, on: false })).result, 'changed');
    release();
    const answer = await starting;
    assert.deepEqual([answer.result, 'code' in answer], ['device_off', false]);
    assert.deepEqual(await rows(`SELECT device FROM access_pairings WHERE device = '${device.id}'`), []);
  }
});

test("a finish that was in flight when its code ran out gives no token: the landing that gives the token checks the ten minutes by its own clock, whenever the finish arrived, and the finish is refused in the words of a wrong code", async () => {
  const refused = { result: 'refused', description: 'That is not a pairing code of this install that can still be used.' };
  const database = await install.database();
  const runOut = (device: CaptureDevice) => database.prepare('UPDATE access_pairings SET expires_at = ? WHERE device = ?').bind(new Date(Date.now() - 1000).toISOString(), device.id).run();
  const tokenOf = async (device: CaptureDevice): Promise<string | null> => (await rows<{ fingerprint: string | null }>(`SELECT fingerprint FROM access_devices WHERE id = '${device.id}'`))[0]!.fingerprint;
  const pairedCount = (device: CaptureDevice): number => answers.filter((answer) => answer.result === 'paired' && answer.device === device.id).length;

  // A held finish whose code does not run out lands and pairs: the wait
  // itself refuses nothing.
  {
    const { device, code } = await start();
    const { here, reached, release } = await openHeld();
    const finishing = here.call(null, 'capture_pair_finish', { code });
    await Promise.race([reached, finishing]);
    release();
    const answer = await finishing;
    assert.deepEqual([answer.result, answer.device], ['paired', device.id]);
    assert.deepEqual(await withToken(String(answer.token), 'whoami'), NOT_OPEN('whoami'));
  }

  // The finish arrives while the code is good, reads it as good, and waits
  // at its landing. The ten minutes end while it waits. `arrived` is how long
  // ago the finish arrived by the door's clock: just now, and an hour ago. In
  // the second the code has still not run out by the time the finish
  // arrived, however often that is asked, so only a clock read as the
  // landing lands, and again when the work is run again, can refuse it.
  for (const arrived of [0, 60]) {
    const { device, code } = await start();
    const { here, reached, release } = await openHeld();
    here.clock.now = new Date(Date.now() - arrived * 60_000);
    const finishing = here.call(null, 'capture_pair_finish', { code });
    await Promise.race([reached, finishing]);
    assert.equal(await tokenOf(device), null);
    await runOut(device);
    release();
    assert.deepEqual(await finishing, refused, `arrived ${arrived} minutes ago`);
    // No token was given, and the code, still in its row, pairs nothing.
    assert.equal(await tokenOf(device), null, `arrived ${arrived} minutes ago`);
    assert.equal(pairedCount(device), 0);
    assert.equal((await rows(`SELECT device FROM access_pairings WHERE device = '${device.id}'`)).length, 1);
    assert.deepEqual(await asNobody('capture_pair_finish', { code }), refused);
    assert.deepEqual(await here.call(null, 'capture_pair_finish', { code }), refused);
  }

  // The same for a device that already has a token: the code that ran out in
  // flight does not replace it.
  {
    const { device, token } = await paired();
    const again = await asPerson('capture_pair_start', { device: device.id });
    const had = await tokenOf(device);
    const { here, reached, release } = await openHeld();
    here.clock.now = new Date(Date.now() - 60 * 60_000);
    const finishing = here.call(null, 'capture_pair_finish', { code: String(again.code) });
    await Promise.race([reached, finishing]);
    await runOut(device);
    release();
    assert.deepEqual(await finishing, refused);
    assert.equal(await tokenOf(device), had);
    assert.equal(pairedCount(device), 1);
    assert.deepEqual(await withToken(token, 'whoami'), NOT_OPEN('whoami'));
  }
});
