import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { Answer } from '../../../contracts/operation.ts';
import { signedInScreen } from '../../connections/test/helpers/connect.ts';
import { startInstall } from '../../host/test/helpers/local-install.ts';
import { agentConnection, post } from '../../host/test/helpers/ways.ts';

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
  const linked = await f.sorter.call('sort_record', {
    run, message: added.message, call_revision: 1, outcome: 'linked', kind: 'do', lane: 'work', title: 'Return the fixture call',
    quote: 'Fixture quote', sender: 'Fixture voice',
  });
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
  assert.deepEqual(read.messages, [{ link: linked.link, message: added.message, quote: 'Fixture quote', sender: 'Fixture voice',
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
