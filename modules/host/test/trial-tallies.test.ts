import assert from 'node:assert/strict';
import { test } from 'node:test';
import { connect } from '../../connections/test/helpers/connect.ts';
import { PRETEND_ACCOUNTS, pretendSetup } from '../../connections/test/helpers/pretend-google.ts';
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
    event: 'trial_tallies', trigger: 'request', kind: 'other', bundle_band: 0, notice_band: 0, returned_band: 0, gmail: [], overflow: 0,
  });
  for (let code = 400; code < 550; code += 1) tally.google('full', 'direct', 'other_4xx', code, 0, 0);
  assert.equal(tally.line().gmail.length, 128);
  assert.equal(tally.line().overflow, 22);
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
    assert.equal((await install.fetch(`/api/${marker}?${marker}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ [marker]: marker }) })).status, 200);
    await database.prepare('DROP TABLE access_agents').run();
    const cookie = person.setCookies.at(-1)!.split(';')[0]!;
    assert.equal((await install.fetch(`/api/agent_list?${marker}`, { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: '{}' })).status, 503);
    const logged = install.logs();
    for (const word of [marker, account, String(agent.token), cookie, 'Timber Yard', 'pt-work-timber', 'pretend-lasting', 'Your order for the porch steps ships on Tuesday']) {
      assert.equal(logged.includes(word), false, 'private text reached the log');
    }
    const messages = (JSON.parse(logged) as { level: string; message: string }[])
      .filter((line) => line.level === 'log').map((line) => line.message.replace(/\s+/g, ' '));
    const header = /^\{ event: 'trial_tallies', trigger: '(request|schedule)', kind: '([a-z_]+)', bundle_band: [0-4], notice_band: [0-4], returned_band: [0-4], gmail: \[([\s\S]*)\], overflow: \d+ \}$/;
    const row = /\[ '(profile|list|history|notice|threads|thread|body|batch|full)', '(direct|bundle_envelope|bundle_part)', '(ok|gone)', (200|404), \d+ \]/g;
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
  } finally {
    await install.close();
  }
});
