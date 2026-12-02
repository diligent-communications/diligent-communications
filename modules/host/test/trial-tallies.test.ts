import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { GOOGLE_CALLS } from '../../connections/src/google.ts';
import { connect, returnFromGoogle } from '../../connections/test/helpers/connect.ts';
import { MARKS, PRETEND_ACCOUNTS, pretendAllow, pretendSetup } from '../../connections/test/helpers/pretend-google.ts';
import { operationList } from '../../operations/src/list.ts';
import { trialTallies } from '../src/trial-tallies.ts';
import { madeUp, startInstall } from './helpers/local-install.ts';
import { agentConnection, screen } from './helpers/ways.ts';

test('trial tallies allow only fixed values and bound a summary', () => {
  const tally = trialTallies('request');
  const marked = 'marked-private-value';
  tally.operation(marked);
  tally.google(marked as never, 'direct', 'ok', 200, 6, 0);
  tally.google('full', marked as never, 'ok', 200, 6, 0);
  tally.google('full', 'direct', marked as never, 200, 6, 0);
  tally.google('full', 'direct', 'ok', marked as never, 6, 0);
  tally.google('full', 'direct', 'ok', 200, marked as never, 0);
  tally.google('full', 'direct', 'ok', 200, 6, marked as never);
  assert.deepEqual(tally.line(), {
    event: 'trial_tallies', trigger: 'request', kind: 'other', bundle_band: 0, notice_band: 0, returned_band: 0, gmail: [], sent_message_id_agree: 0, sent_message_id_differ: 0, overflow: 0,
  });
  for (let code = 400; code < 550; code += 1) tally.google('full', 'direct', 'other_4xx', code, 0, 0);
  assert.equal(tally.line().gmail.length, 128);
  assert.equal(tally.line().overflow, 22);
});

test("the host contract names every call the tallies count, the send and the search of Sent among them", async () => {
  const contract = await readFile(path.join(import.meta.dirname, '..', 'CONTEXT.md'), 'utf8');
  const step = contract.slice(contract.indexOf('**Trial measurements.**'), contract.indexOf('### Outputs'));
  for (const call of GOOGLE_CALLS) {
    assert.ok(step.includes(`\`${call}\``), `the contract does not name ${call}`);
  }
  assert.ok(GOOGLE_CALLS.includes('draft_send') && GOOGLE_CALLS.includes('sent_find'));
  // A value outside the fixed list is dropped, so a call left off it would go uncounted.
  const tally = trialTallies('request');
  for (const call of GOOGLE_CALLS) tally.google(call, 'direct', 'ok', 200, 1, 0);
  assert.deepEqual(tally.line().gmail.map((row) => row[0]), [...GOOGLE_CALLS]);
});

test('trial tallies emit a summary on the two ways in, including failures, without mail or request words', async () => {
  const install = await startInstall({ pretendGoogle: true });
  const person = screen(install);
  const marker = 'MarkedPrivateTrial85';
  const at = new Date(Math.ceil((Date.now() + 3_600_000) / 900_000) * 900_000);
  try {
    await install.scheduled(at);
    await person.call('password_set', { code: install.setupCode, password: madeUp(marker) });
    await connect(install, person, { label: marker, ...pretendSetup(madeUp(marker)) }, PRETEND_ACCOUNTS.work);
    const account = ((await person.call('account_list')).accounts as { id: string }[])[0]!.id;
    await install.scheduled(at);
    await install.scheduled(new Date(at.getTime() + 5 * 60_000));
    const database = await install.database();
    // Give the next tick a steady-state mailbox without waiting for the look-back window to settle.
    await database.prepare('UPDATE sources_mail_checks SET look_after = NULL, look_before = NULL, look_lower = NULL').run();
    await install.scheduled(new Date(at.getTime() + 15 * 60_000));
    await person.call('mail_list', { account, place: 'primary' });
    await person.call('thread_get', { account, thread: 'pt-work-timber', formatted: true });
    await person.call('thread_get', { account, thread: marker, formatted: true });
    const agent = await person.call('agent_create', { name: marker, level: 'prepare' });
    const connection = await agentConnection(install, String(agent.token));
    try {
      const started = await connection.call('sort_start');
      const run = (started.run as { id: string }).id;
      assert.equal((await connection.call('sort_next', { run })).result, 'messages');
    } finally {
      await connection.close();
    }
    // The send paths: a draft saved and sent, a check of a claim whose
    // outcome is open, and a withdrawal. The open claim is written straight
    // into the database, as a send whose answer never came would leave it.
    const recipient = 'marked-private-trial-85@trial-recipient.example';
    const draft = { account, kind: 'new', to: recipient, subject: `${marker} subject`, text: `${marker} text` };
    const saved = await person.call('draft_save', draft);
    const sent = await person.call('mail_send', { account, draft: saved.draft, version: saved.version });
    assert.equal(sent.result, 'sent');
    const held = await person.call('draft_save', draft);
    const ownId = '<0f8fad5b-d9cb-469f-a165-70867728950e@diligent.invalid>';
    await database.prepare("INSERT INTO effects_send_claims (account, draft, state, request_id, version, message_id, claimed_at) VALUES (?, ?, 'open', 'trial-request-0001', ?, ?, ?)")
      .bind(account, held.draft, held.version, ownId, new Date().toISOString()).run();
    assert.equal((await person.call('send_status', { account, draft: held.draft })).result, 'outcome_unknown');
    assert.equal((await person.call('send_withdraw', { account, draft: held.draft })).result, 'withdrawn');
    const claimed = (await database.prepare('SELECT message_id FROM effects_send_claims WHERE draft = ?').bind(saved.draft).all<{ message_id: string }>()).results[0]!.message_id;
    const sendWords = [recipient, 'trial-recipient', String(saved.draft), String(saved.version), String(sent.message), String(held.draft), String(held.version), claimed, ownId, 'diligent.invalid', 'trial-request-0001'];
    assert.equal((await install.fetch(`/api/${marker}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ [marker]: marker }) })).status, 200);
    await database.prepare('DROP TABLE access_agents').run();
    const cookie = person.setCookies.at(-1)!.split(';')[0]!;
    assert.equal((await install.fetch('/api/agent_list', { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: '{}' })).status, 503);
    const logged = install.logs();
    for (const word of [marker, account, String(agent.token), cookie, 'Timber Yard', 'pt-work-timber', 'pretend-lasting', 'Your order for the porch steps ships on Tuesday', ...sendWords]) {
      assert.equal(logged.includes(word), false, 'private text reached the log');
    }
    const messages = (JSON.parse(logged) as { level: string; message: string }[])
      .filter((line) => line.level === 'log').map((line) => line.message.replace(/\s+/g, ' '));
    const header = /^\{ event: 'trial_tallies', trigger: '(request|schedule)', kind: '([a-z_]+)', bundle_band: [0-4], notice_band: [0-4], returned_band: [0-4], gmail: \[([\s\S]*)\], sent_message_id_agree: \d+, sent_message_id_differ: \d+, overflow: \d+ \}$/;
    const row = /\[ '(profile|list|history|notice|threads|thread|body|batch|full|draft_create|draft_get|draft_send|draft_delete|sent_header|sent_find)', '(direct|bundle_envelope|bundle_part)', '(ok|gone)', (200|204|404), \d+ \]/g;
    const kinds = messages.map((message) => {
      const matched = header.exec(message);
      assert.ok(matched, message);
      const [, trigger, kind, rows] = matched;
      const validKinds = trigger === 'schedule' ? ['idle', 'check', 'look_back', 'both'] : ['other', ...operationList.map(({ name }) => name)];
      assert.ok(validKinds.includes(kind!));
      assert.match(rows!.replace(row, ''), /^[ ,]*$/);
      return kind;
    });
    assert.deepEqual(kinds.filter((kind) => ['idle', 'both', 'look_back', 'check', 'mail_list', 'thread_get', 'sort_next', 'agent_list'].includes(kind!)),
      ['idle', 'both', 'look_back', 'check', 'mail_list', 'thread_get', 'thread_get', 'sort_next', 'agent_list']);
    assert.match(messages.find((message) => message.includes("kind: 'sort_next'"))!, /'full', 'direct', 'ok', 200/);
    assert.ok(messages.some((message) => message.includes("'thread', 'direct', 'gone', 404, 1")));
    // The send is counted under the client's own call names: the read of the
    // draft and the one send; a check's read; a withdrawal's delete and its search of Sent.
    const lineOf = (kind: string) => messages.find((message) => message.includes(`kind: '${kind}'`))!;
    assert.match(lineOf('mail_send'), /gmail: \[ \[ 'draft_get', 'direct', 'ok', 200, 1 \], \[ 'draft_send', 'direct', 'ok', 200, 1 \], \[ 'sent_header', 'direct', 'ok', 200, 1 \] \], sent_message_id_agree: 1, sent_message_id_differ: 0/);
    assert.match(lineOf('send_status'), /gmail: \[ \[ 'draft_get', 'direct', 'ok', 200, 1 \] \]/);
    assert.match(lineOf('send_withdraw'), /gmail: \[ \[ 'draft_delete', 'direct', 'ok', 204, 1 \], \[ 'sent_find', 'direct', 'ok', 200, 1 \] \]/);
  } finally {
    await install.close();
  }
});

test('requests carrying a query string leave no trial log', async (t) => {
  const install = await startInstall({ pretendGoogle: true });
  const person = screen(install);
  const startReturn = async () => {
    const start = await person.call('account_connect_start', { label: 'Trial', ...pretendSetup(madeUp('secret')) });
    const values = pretendAllow(String(start.address), { as: PRETEND_ACCOUNTS.work });
    // The real one-time state and the marked pretend code are both sensitive.
    assert.ok(values.state);
    assert.ok(values.code?.includes(MARKS.code));
    return values;
  };
  try {
    assert.equal((await person.call('password_set', { code: install.setupCode, password: madeUp('password') })).result, 'set');
    await t.test('a successful Google return', async () => {
      const values = await startReturn();
      const before = install.logs();
      assert.deepEqual(await returnFromGoogle(install, values), { status: 303, location: '/#/accounts?returned=connected' });
      assert.equal(install.logs(), before, 'the successful return added a log');
    });
    await t.test('another request with a query', async () => {
      const before = install.logs();
      const response = await install.fetch('/api/sort_status?mark=PrivateQueryMarker', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      assert.equal(response.status, 200);
      await response.json();
      assert.equal(install.logs(), before, 'the request with a query added a log');
    });
    await t.test('a refused request with a query', async () => {
      const before = install.logs();
      const response = await install.fetch('/api/sort_status?PrivateRefusalMarker', { method: 'GET' });
      assert.equal(response.status, 405);
      await response.text();
      assert.equal(install.logs(), before, 'the refusal added a log');
    });
    await t.test('a streamed request with a query', async () => {
      const agent = await person.call('agent_create', { name: 'Trial reader', level: 'read' });
      const before = install.logs();
      const response = await install.fetch('/mcp?PrivateStreamMarker', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${agent.token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'sort_status', arguments: {} } }),
      });
      assert.equal(response.status, 200);
      assert.match(response.headers.get('content-type') ?? '', /text\/event-stream/);
      assert.match(await response.text(), /sort_status|structuredContent/);
      assert.equal(install.logs(), before, 'the stream added a log');
    });
    await t.test('a request without a query still writes one line', async () => {
      const before = (JSON.parse(install.logs()) as unknown[]).length;
      await person.call('sort_status');
      const after = JSON.parse(install.logs()) as { level: string; message: string }[];
      assert.equal(after.length, before + 1);
      assert.equal(after.at(-1)?.level, 'log');
      assert.match(after.at(-1)?.message ?? '', /event: 'trial_tallies'[\s\S]*kind: 'sort_status'/);
    });
    await t.test('a Google return whose work throws', async () => {
      const values = await startReturn();
      await (await install.database()).prepare('DROP TABLE connections_pending').run();
      const before = install.logs();
      assert.deepEqual(await returnFromGoogle(install, values), { status: 303, location: '/#/accounts?returned=unavailable' });
      assert.equal(install.logs(), before, 'the failed return added a log');
    });
  } finally {
    await install.close();
  }
});
