import assert from 'node:assert/strict';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { Answer } from '../../../contracts/operation.ts';
import { signedInScreen } from '../../connections/test/helpers/connect.ts';
import { PART_TABLES } from '../../host/src/parts.ts';
import { madeUp, startInstall } from '../../host/test/helpers/local-install.ts';
import { agentConnection, commandLine, post, screen } from '../../host/test/helpers/ways.ts';
import { callV2Steps, directVoicemailSteps } from '../../sources/src/call-add.ts';
import { sourcesTables } from '../../sources/src/sources.ts';
import { openStore } from '../../store/src/store.ts';

const id = () => crypto.randomUUID();
const talk = 'Fixture transcript QCALLWORDS';
const party = 'Fixture caller QCALLPARTY';
const producer = 'Fixture transcriber QCALLPRODUCER';
const bearer = (token: unknown) => ({ authorization: `Bearer ${String(token)}` });
const runOf = (answer: Answer) => (answer.run as { id: string }).id;
type Offered = { id: string; kind: string; account: string; hints: string[]; call?: { words: string; revision: number } };
const offered = (answer: Answer) => answer.messages as Offered[];

async function fixture(t: TestContext) {
  const install = await startInstall();
  t.after(() => install.close());
  const person = await signedInScreen(install);
  assert.equal((await person.call('settings_set', { handover_level: 'reference' })).result, 'changed');
  async function pair(name: string, kind = 'feeder') {
    const start = await person.call('capture_pair_start', { name, kind });
    assert.equal(start.result, 'pair_this');
    const { answer } = await post(install, 'capture_pair_finish', { code: start.code });
    assert.deepEqual([answer.result, answer.line], ['paired', start.line]);
    return { device: answer.device, line: String(answer.line), token: answer.token };
  }
  const feeder = await pair('Fixture feeder');
  const agent = await person.call('agent_create', { name: 'Fixture sorter', level: 'prepare' });
  assert.equal(agent.result, 'created');
  const sorter = await agentConnection(install, String(agent.token));
  t.after(() => sorter.close());
  const db = await install.database();
  const query = (sql: string, ...args: unknown[]) => db.prepare(sql).bind(...args);
  const input = (extra: Record<string, unknown> = {}) => ({
    request_id: id(), line: feeder.line, provider_id: id(), direction: 'in', via: 'voicemail',
    with: party, happened_at: new Date().toISOString(), ...extra,
  });
  const part = (provider_id: string, extra: Record<string, unknown> = {}) => ({
    line: feeder.line, provider_id, request_id: id(), revision: 1, part: 1, last: false, words: talk, words_by: producer, ...extra,
  });
  async function send(operation: string, fields: Record<string, unknown>, token = feeder.token) {
    return (await post(install, operation, fields, bearer(token))).answer;
  }
  return { install, person, feeder, sorter, pair, input, part, send, query };
}

test('a paired feeder sends a synthetic voicemail through Calls to an MCP sort and the Brief', async (t) => {
  const f = await fixture(t);
  const payload = f.input({ words: talk, words_by: producer });
  const added = await f.send('call_add', payload);
  assert.equal(added.result, 'added');
  assert.deepEqual(await f.send('call_add', payload), added);
  assert.equal((await f.send('call_add', { ...payload, words: 'Different words' })).result, 'request_id_reused');
  assert.equal((await f.send('call_add', { ...payload, request_id: id() })).result, 'already_have');
  assert.equal((await f.send('call_add', { ...payload, request_id: id(), with: 'Different party' })).result, 'id_in_use');
  const run = runOf(await f.sorter.call('sort_start'));
  const next = await f.sorter.call('sort_next', { run });
  assert.equal(next.handover_level, 'reference');
  assert.deepEqual(offered(next), [{ id: added.message, kind: 'call', account: f.feeder.line, provider_id: payload.provider_id,
    thread: null, happened_at: payload.happened_at, hints: ['in', 'voicemail'],
    call: { with: party, direction: 'in', words: talk, words_by: producer, revision: 1 } }]);
  // A call's quote keeps the limit of 300, however short its words are.
  const quote = 'Fixture quote '.padEnd(300, 'x');
  const linking = {
    run, message: added.message, call_revision: 1, outcome: 'linked', kind: 'do', lane: 'work', title: 'Return the fixture call',
    sender: 'Fixture voice',
  };
  assert.equal((await f.sorter.call('sort_record', linking)).result, 'invalid_input');
  const over = await f.sorter.call('sort_record', { ...linking, quote: `${quote}x` });
  assert.deepEqual([over.result, over.field, over.limit], ['too_long', 'quote', 300]);
  const linked = await f.sorter.call('sort_record', { ...linking, quote });
  assert.equal(linked.result, 'recorded');
  const matter = (linked.matter as { id: string }).id;
  const brief = await f.person.call('brief_list');
  assert.ok(JSON.stringify(brief.lines).includes(matter));
  assert.deepEqual(offered(await f.person.call('matter_get', { matter }))[0]?.call, offered(next)[0]?.call);
  assert.deepEqual(offered(await f.sorter.call('matter_get', { matter }))[0]?.call, offered(next)[0]?.call);
  const readAgent = await f.person.call('agent_create', { name: 'Fixture reader', level: 'read' });
  assert.equal(readAgent.result, 'created');
  const reader = await agentConnection(f.install, String(readAgent.token));
  t.after(() => reader.close());
  const read = await reader.call('matter_get', { matter });
  assert.equal(read.result, 'matter');
  assert.deepEqual(read.messages, [{ link: linked.link, message: added.message, quote, sender: 'Fixture voice',
    sent_at: payload.happened_at, reachable: 'yes' }]);
  for (const marker of [talk, party, producer]) assert.equal(JSON.stringify(read).includes(marker), false);

  const other = await f.pair('Other fixture feeder');
  const later = f.part(payload.provider_id, { last: true, revision: 2 });
  const attempt = f.input();
  assert.equal((await post(f.install, 'call_add', attempt)).answer.result, 'not_signed_in');
  assert.equal((await f.sorter.call('call_add', attempt)).result, 'not_allowed');
  assert.equal((await f.send('call_add', attempt, other.token)).result, 'unknown_line');
  assert.equal((await f.send('call_words_add', later, other.token)).result, 'unknown_call');
  assert.equal((await f.send('sort_next', { run })).result, 'not_allowed');
  assert.equal((await f.send('matter_get', { matter })).result, 'not_allowed');
  const manual = f.input();
  assert.equal((await f.person.call('call_add', manual)).result, 'added');
  assert.equal((await f.send('call_words_add', f.part(manual.provider_id))).result, 'unknown_call');
  assert.equal((await f.person.call('capture_set', { device: f.feeder.device, calls: false })).result, 'changed');
  assert.equal((await f.send('call_add', payload)).result, 'door_off');
  assert.equal((await f.send('call_words_add', later)).result, 'door_off');
  assert.equal((await f.person.call('capture_set', { device: f.feeder.device, calls: true })).result, 'changed');
  assert.deepEqual(await f.send('call_add', payload), added);
  const count = await f.query("SELECT count(*) AS count FROM sources_messages WHERE kind = 'call' AND provider_id = ?", payload.provider_id).all();
  assert.deepEqual(count.results, [{ count: 1 }]);
});

test('parts are invisible until complete, first words undo no-action, and later revisions stay on a linked matter', async (t) => {
  const f = await fixture(t);
  const input = f.input();
  const { message, result } = await f.send('call_add', input);
  assert.equal(result, 'added');
  const beforeRun = runOf(await f.sorter.call('sort_start'));
  assert.deepEqual(offered(await f.sorter.call('sort_next', { run: beforeRun }))[0]?.call,
    { with: party, direction: 'in', words: '', words_by: '', revision: 0 });
  const noAction = { run: beforeRun, message, outcome: 'no_action', call_revision: 0, request_id: id() };
  assert.equal((await f.sorter.call('sort_record', noAction)).result, 'recorded');
  const receipt = await f.sorter.call('sort_finish', { run: beforeRun });
  assert.equal(receipt.result, 'receipt');

  const first = f.part(input.provider_id, { words: `${talk}\n` });
  const last = f.part(input.provider_id, { part: 2, last: true, words: 'Second fixture part.  ' });
  assert.equal((await f.send('call_words_add', last)).result, 'out_of_order');
  const stage = await f.send('call_words_add', first);
  assert.equal(stage.result, 'part_kept');
  assert.deepEqual(await f.send('call_words_add', first), stage);
  assert.equal((await f.send('call_words_add', { ...first, request_id: id() })).result, 'already_have');
  assert.equal((await f.send('call_words_add', { ...first, request_id: id(), words: 'Conflicting part' })).result, 'out_of_order');
  assert.equal((await f.sorter.call('sort_start')).result, 'nothing_waiting');
  assert.equal((await f.query('SELECT words FROM sources_words WHERE message = ?', message).all<{ words: string }>()).results[0]?.words, '');

  const completed = await f.send('call_words_add', last);
  assert.deepEqual([completed.result, completed.message, completed.revision], ['words_added', message, 1]);
  assert.deepEqual(await f.send('call_words_add', last), completed);
  assert.deepEqual((await f.query('SELECT what, who, run FROM sorting_history WHERE message = ? ORDER BY id', message).all()).results, [
    { what: 'no_action', who: (receipt.receipt as { run: { by: string } }).run.by, run: beforeRun },
    { what: 'released', who: 'diligent', run: beforeRun },
  ]);
  assert.deepEqual((await f.query('SELECT outcome FROM sorting_offers WHERE message = ? AND run = ?', message, beforeRun).all()).results, [{ outcome: 'no_action' }]);
  assert.deepEqual(await f.sorter.call('sort_record', noAction), { result: 'recorded', description: 'The message was recorded as no action.', message, outcome: 'no_action' });
  assert.deepEqual((await f.query('SELECT parts FROM sources_call_parts WHERE message = ?', message).all()).results, []);

  const activeRun = runOf(await f.sorter.call('sort_start'));
  const next = () => f.sorter.call('sort_next', { run: activeRun });
  assert.equal(offered(await next())[0]?.call?.words, `${first.words}${last.words}`);
  const replace = f.part(input.provider_id, { revision: 2, last: true, words: 'Replacement while the call still waits' });
  assert.equal((await f.send('call_words_add', replace)).result, 'words_replaced');
  const stale = { run: activeRun, message, call_revision: 1, outcome: 'no_action' };
  assert.equal((await f.sorter.call('sort_record', stale)).result, 'not_in_run');
  assert.equal(offered(await next())[0]?.call?.revision, 2);
  assert.equal((await f.sorter.call('sort_record', stale)).result, 'call_changed');
  const linked = await f.sorter.call('sort_record', { run: activeRun, message, call_revision: 2, outcome: 'linked',
    title: 'Synthetic follow-up', kind: 'do', lane: 'work', quote: 'Fixture quote', sender: 'Fixture caller' });
  assert.equal(linked.result, 'recorded');
  const matter = (linked.matter as { id: string }).id;
  const latest = f.part(input.provider_id, { revision: 3, last: true, words: 'Replacement for the linked call' });
  assert.equal((await f.send('call_words_add', latest)).result, 'words_replaced');
  assert.equal((await f.send('call_words_add', { ...replace, request_id: id() })).result, 'out_of_order');
  assert.equal((await next()).result, 'none_left');
  assert.equal(offered(await f.person.call('matter_get', { matter }))[0]?.call?.words, latest.words);
  assert.equal((await f.query('SELECT outcome FROM sources_messages WHERE id = ?', message).all<{ outcome: string }>()).results[0]?.outcome, 'linked');

  const unfinished = f.input();
  const heldInput = f.input();
  const ignored = (await f.send('call_add', unfinished)).message;
  const held = (await f.send('call_add', heldInput)).message;
  assert.equal(offered(await next()).length, 2);
  assert.equal((await f.sorter.call('sort_record', { run: activeRun, message: ignored, outcome: 'no_action', call_revision: 0 })).result, 'recorded');
  assert.equal((await f.sorter.call('sort_record', { run: activeRun, message: held, outcome: 'held', reason: 'Await context', call_revision: 0 })).result, 'recorded');
  for (const item of [unfinished, heldInput]) {
    assert.equal((await f.send('call_words_add', f.part(item.provider_id, { last: true }))).result, 'words_added');
  }
  assert.deepEqual(offered(await next()).map(({ id, call }) => [id, call?.revision]), [[ignored, 1]]);
  assert.equal((await f.person.call('held_release', { message: held })).result, 'released');
  assert.ok(offered(await next()).some(({ id, call }) => id === held && call?.revision === 1));
  assert.equal((await f.sorter.call('sort_record', { run: activeRun, message: held, outcome: 'no_action', call_revision: 1 })).result, 'recorded');
  assert.equal((await f.sorter.call('sort_finish', { run: activeRun })).result, 'receipt');

  const kept = await f.query('SELECT answer FROM operations_requests').all();
  const audit = await f.query('SELECT * FROM activity').all();
  for (const marker of [talk, producer, party, latest.words]) {
    assert.equal(JSON.stringify([kept.results, audit.results]).includes(marker), false);
    assert.equal(f.install.logs().includes(marker), false);
  }
});

test('expiry hides words before scheduled cleanup and discards stale parts without losing call identity', async (t) => {
  const f = await fixture(t);
  const old = new Date(Date.now() - 365 * 86_400_000 - 60_000).toISOString();
  const soon = new Date(Date.now() + 10 * 60_000).toISOString();
  assert.equal((await f.send('call_add', f.input({ happened_at: old }))).result, 'too_old');
  assert.equal((await f.send('call_add', f.input({ happened_at: soon }))).result, 'dated_ahead');
  const input = f.input();
  const added = await f.send('call_add', input);
  assert.equal(added.result, 'added');
  const run = runOf(await f.sorter.call('sort_start'));
  await f.sorter.call('sort_next', { run });
  const linked = await f.sorter.call('sort_record', { run, message: added.message, call_revision: 0, outcome: 'linked',
    title: 'Synthetic follow-up', kind: 'do', lane: 'work', quote: 'Fixture quote', sender: 'Fixture caller' });
  assert.equal(linked.result, 'recorded');
  const matter = (linked.matter as { id: string }).id;
  const part = f.part(input.provider_id);
  assert.equal((await f.send('call_words_add', part)).result, 'part_kept');
  await f.query('UPDATE sources_call_parts SET expires_at = ? WHERE message = ?', old, added.message).run();
  assert.equal((await f.send('call_words_add', { ...part, request_id: id(), part: 2, last: true })).result, 'out_of_order');
  const fresh = { ...part, request_id: id(), last: true, words: 'A new complete fixture transcript' };
  assert.equal((await f.send('call_words_add', fresh)).result, 'words_added');
  await f.query('UPDATE sources_words SET remove_after = ? WHERE message = ?', old, added.message).run();
  await f.query('UPDATE sources_calls SET remove_after = ? WHERE message = ?', old, added.message).run();
  const expired = (await f.person.call('matter_get', { matter })).messages as { reachable: string; call?: unknown }[];
  assert.equal(expired[0]?.reachable, 'gone');
  assert.equal(expired[0]?.call, undefined);
  assert.equal((await f.send('call_words_add', { ...fresh, request_id: id(), revision: 2 })).result, 'unknown_call');
  assert.equal((await f.send('call_add', { ...input, request_id: id() })).result, 'id_in_use');
  assert.deepEqual(await f.send('call_add', input), added);
  const pending = f.input();
  const staged = await f.send('call_add', pending);
  assert.equal((await f.send('call_words_add', f.part(pending.provider_id))).result, 'part_kept');
  await f.query('UPDATE sources_call_parts SET expires_at = ? WHERE message = ?', old, staged.message).run();
  await f.install.scheduled(new Date());
  assert.deepEqual((await f.query('SELECT words FROM sources_words WHERE message = ?', added.message).all()).results, []);
  assert.deepEqual((await f.query('SELECT parts FROM sources_call_parts WHERE message = ?', staged.message).all()).results, []);
  assert.deepEqual((await f.query('SELECT id FROM sources_messages WHERE id = ?', added.message).all()).results, [{ id: added.message }]);
});

test('Calls reads and Brief Source bind a checked call to its retained revision', async (t) => {
  const f = await fixture(t);
  const original = await f.send('call_add', f.input({ direction: undefined, via: undefined, number: '+12025550105',
    duration_seconds: 93, words: talk, words_by: producer }));
  const voicemailInput = f.input();
  const voicemail = await f.send('call_add', voicemailInput);
  assert.equal(original.result, 'added');
  assert.equal(voicemail.result, 'added');
  const message = String(original.message);
  const run = runOf(await f.sorter.call('sort_start'));
  assert.deepEqual(offered(await f.sorter.call('sort_next', { run })).find((row) => row.id === message)?.hints, ['unknown']);
  const linked = await f.sorter.call('sort_record', { run, message, call_revision: 1, outcome: 'linked',
    title: 'Synthetic survey follow-up', kind: 'do', lane: 'work', quote: 'Fixture quote', sender: 'Fixture caller' });
  assert.equal(linked.result, 'recorded');
  const matter = (linked.matter as { id: string }).id;
  const linkedMatter = { id: matter, title: 'Synthetic survey follow-up' };
  const list = await f.sorter.call('call_list');
  assert.equal(list.result, 'listed');
  const calls = list.calls as { message: string; direction: string; via: string | null; preview: string; matter: unknown }[];
  const ordinary = calls.find((row) => row.message === message);
  assert.deepEqual([ordinary?.direction, ordinary?.via, ordinary?.preview, ordinary?.matter], ['unknown', null, talk, linkedMatter]);
  assert.equal(Object.hasOwn(ordinary!, 'words'), false);
  const inbound = calls.find((row) => row.message === voicemail.message);
  assert.deepEqual([inbound?.direction, inbound?.via, inbound?.preview], ['in', 'voicemail', '']);
  const read = await f.sorter.call('call_get', { message });
  const detail = read.call as Record<string, unknown>;
  assert.deepEqual([read.result, detail.words, detail.words_by, detail.number, detail.duration_seconds, detail.matter],
    ['call', talk, producer, '+12025550105', 93, linkedMatter]);
  assert.equal((offered(await f.person.call('matter_get', { matter }))[0]?.call as unknown as { direction: string }).direction, 'unknown');
  const open = await f.person.call('source_open', { message });
  assert.deepEqual([open.result, open.address], ['open_this', `/#/calls/${message}?revision=1`]);
  assert.equal(JSON.stringify(open).includes(talk), false);

  const readAgent = await f.person.call('agent_create', { name: 'Fixture reader', level: 'read' });
  const reader = await agentConnection(f.install, String(readAgent.token));
  t.after(() => reader.close());
  assert.equal((await reader.call('call_list')).result, 'not_allowed');
  assert.equal((await reader.call('call_get', { message })).result, 'not_allowed');
  assert.equal((await reader.call('source_open', { message })).address, open.address);
  assert.equal((await f.send('call_get', { message })).result, 'not_allowed');
  assert.equal((await f.person.call('call_get', { message: 'absentcall' })).result, 'unknown_call');
  // Open the checked voicemail at revision zero, then complete new words
  // through the capture door between the check and the read.
  const voicemailId = String(voicemail.message);
  const checked = await f.person.call('source_open', { message: voicemailId });
  assert.equal(checked.address, `/#/calls/${voicemailId}?revision=0`);
  assert.equal((await f.person.call('call_get', { message: voicemailId, revision: 0 })).result, 'call');
  const newWords = 'The revised fixture voicemail.';
  assert.equal((await f.send('call_words_add', { ...f.part(voicemailInput.provider_id), last: true, words: newWords })).result, 'words_added');
  const stale = await f.person.call('call_get', { message: voicemailId, revision: 0 });
  assert.equal(stale.result, 'revision_changed');
  assert.equal('call' in stale, false);
  assert.equal(JSON.stringify(stale).includes(newWords), false);
  assert.equal((await f.person.call('source_open', { message: voicemailId })).address, `/#/calls/${voicemailId}?revision=1`);
  for (const input of [{ message: voicemailId }, { message: voicemailId, revision: 1 }]) {
    const current = await f.person.call('call_get', input);
    assert.equal(current.result, 'call');
    assert.equal((current.call as { words: string }).words, newWords);
  }

  await f.query("UPDATE sources_words SET remove_after = '2000-01-01T00:00:00.000Z' WHERE message = ?", message).run();
  assert.equal((await f.person.call('call_get', { message })).result, 'gone');
  assert.equal((await f.person.call('source_open', { message })).result, 'gone');
  assert.equal(JSON.stringify(await f.person.call('call_list')).includes(message), false);
});

test('manual paste and CLI UTF-8 file use one call receipt per request without a capture line', async (t) => {
  const install = await startInstall();
  t.after(() => install.close());
  const owner = screen(install);
  const password = madeUp('password');
  assert.equal((await owner.call('password_set', { code: install.setupCode, password })).result, 'set');
  const cli = commandLine(install);
  t.after(() => rm(cli.home, { recursive: true, force: true }));
  assert.equal((await cli.call('sign_in', { password })).result, 'signed_in');
  const filename = join(cli.home, 'synthetic transcript.txt');
  await writeFile(filename, 'Caller: Fixture file words\r\nOther: Fixture answer');
  const input = { request_id: id(), happened_at: new Date().toISOString(), 'words-file': filename };
  const receipt = await cli.call('call_add', input);
  assert.equal(receipt.result, 'added');
  assert.deepEqual(await cli.call('call_add', input), receipt);
  const read = await cli.call('call_get', { message: receipt.message });
  const call = read.call as Record<string, unknown>;
  assert.deepEqual([read.result, call.direction, call.words, call.words_by],
    ['call', 'unknown', 'Caller: Fixture file words\nOther: Fixture answer', 'Manual transcript']);
  assert.equal(JSON.stringify(read).includes(filename), false);
  assert.equal((await cli.call('call_words_add', { line: call.line, provider_id: call.provider_id, request_id: id(),
    revision: 2, part: 1, last: true, words: 'An updated fixture file', words_by: 'Fixture author' })).result, 'words_replaced');

  const pasted = await owner.call('call_add', { request_id: id(), happened_at: input.happened_at,
    with: 'Fixture paste caller', direction: 'out', words: 'Spoken fixture words' });
  assert.equal(pasted.result, 'added');
  const listed = await cli.call('call_list');
  assert.equal((listed.calls as unknown[]).length, 2);
  assert.equal((await owner.call('line_list')).lines instanceof Array, true);
  assert.deepEqual((await owner.call('line_list')).lines, []);
});

test('upgrading the V1 words table preserves existing calls and texts', async (t) => {
  const install = await startInstall();
  t.after(() => install.close());
  const database = (await install.database()) as unknown as D1Database;
  const beforeV2 = PART_TABLES.map((tables) => tables === sourcesTables
    ? { ...tables, steps: tables.steps.slice(0, -(callV2Steps.length + directVoicemailSteps.length)) } : tables);
  const old = await openStore(database, beforeV2);
  const at = new Date().toISOString();
  const ends = new Date(Date.now() + 86_400_000).toISOString();
  for (const [kind, direction] of [['text', 'out'], ['call', 'in']]) {
    assert.equal(await old.land([
      { sql: "INSERT INTO sources_messages (id, kind, account, provider_id, happened_at, noticed_at, hints, reachable) VALUES (?, ?, 'fixtureline', ?, ?, ?, '[]', 'yes')",
        values: [kind, kind, kind, at, at] },
      { sql: 'INSERT INTO sources_words VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)',
        values: [kind, party, 'Fixture sender', direction, talk, producer, 'you', ends] },
    ]), 'landed');
  }
  assert.equal(await old.land([{ sql: "INSERT INTO sources_calls VALUES ('call', 1, ?)", values: [ends] }]), 'landed');
  const before = await old.rows('SELECT * FROM sources_words ORDER BY message');
  const upgraded = await openStore(database, PART_TABLES);
  assert.deepEqual(await upgraded.rows('SELECT * FROM sources_words ORDER BY message'), before);
  assert.deepEqual(await upgraded.rows('SELECT * FROM sources_calls'), [{
    message: 'call', revision: 1, remove_after: ends, duration_seconds: null,
    automatic_direct_accepted_at: null, automatic_direct_transcript_at: null,
  }]);
});
