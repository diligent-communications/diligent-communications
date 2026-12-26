import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { after, test } from 'node:test';
import type { Answer } from '../../../contracts/operation.ts';
import { loadMadeUpBrief } from '../../brief/test/helpers/made-up.ts';
import { MARKS, PRETEND_ACCOUNTS, pretendAllow, pretendSetup } from '../../connections/test/helpers/pretend-google.ts';
import { madeUp, startInstall } from '../../host/test/helpers/local-install.ts';
import type { Install } from '../../host/test/helpers/local-install.ts';
import { agentConnection, commandLine, post, screen } from '../../host/test/helpers/ways.ts';
import type { Way } from '../../host/test/helpers/ways.ts';

let install: Install | undefined;

after(async () => {
  await install?.close();
});

// Every row of every table, as text.
async function wholeDatabase(running: Install): Promise<{ text: string; tables: string[] }> {
  const database = await running.database();
  const tables = (await database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*'").all<{ name: string }>()).results.map((row) => row.name);
  const parts: string[] = [];
  for (const table of tables) {
    const rows = (await database.prepare(`SELECT * FROM "${table}"`).all<Record<string, unknown>>()).results;
    parts.push(JSON.stringify({ table, rows }));
  }
  return { text: parts.join('\n'), tables };
}

test('after every kind of sign-in has been made and used, none is in the database, a kept answer, a result or a record, except the one answer that first showed each token', async () => {
  install = await startInstall({ pretendGoogle: true, testEntry: 'modules/host/test/helpers/contacts-entry.ts' });
  const running = install;
  const answers: Answer[] = [];
  // Every answer any way in returns is kept for the search.
  const watched = (way: Way): Way => ({
    async call(operation, input) {
      const answer = await way.call(operation, input);
      answers.push(answer);
      return answer;
    },
  });

  const firstCode = running.setupCode;
  const firstPassword = madeUp('password');
  const secondPassword = madeUp('password');
  const thirdPassword = madeUp('password');
  const guess = madeUp('guess');
  const wrongCode = madeUp('wrong-code');

  const browser = screen(running);
  const onScreen = watched(browser);
  const terminal = commandLine(running);
  const atCommandLine = watched(terminal);

  // The first password, wrong tries, and two devices signed in.
  await onScreen.call('password_set', { code: wrongCode, password: firstPassword });
  assert.equal((await onScreen.call('password_set', { code: firstCode, password: firstPassword })).result, 'set');
  // Setting the password with the set-up code signed this device in.
  const setupSession = browser.cookies.get('diligent_session')!;
  await onScreen.call('sign_in', { password: guess });
  assert.equal((await onScreen.call('sign_in', { password: firstPassword })).result, 'signed_in');
  assert.equal((await atCommandLine.call('sign_in', { password: firstPassword })).result, 'signed_in');
  const firstSession = browser.cookies.get('diligent_session')!;
  const terminalSession = (JSON.parse(await readFile(path.join(terminal.home, 'session.json'), 'utf8')) as { session: string }).session;

  // Two agents, one made on the screen and one at the command line, a repeat
  // of each, and each agent used.
  const screenRequest = { request_id: madeUp('request'), name: 'made-on-screen', level: 'read' };
  const screenToken = String((await onScreen.call('agent_create', screenRequest)).token);
  await onScreen.call('agent_create', screenRequest);
  const terminalRequest = { request_id: madeUp('request'), name: 'made-at-command-line', level: 'prepare' };
  const terminalToken = String((await atCommandLine.call('agent_create', terminalRequest)).token);
  await atCommandLine.call('agent_create', terminalRequest);
  for (const token of [screenToken, terminalToken]) {
    const connection = await agentConnection(running, token);
    try {
      const asAgent = watched(connection);
      await asAgent.call('whoami');
      await asAgent.call('agent_list');
      await asAgent.call('sign_in', { password: firstPassword });
    } finally {
      await connection.close();
    }
    answers.push((await post(running, 'whoami', {}, { authorization: `Bearer ${token}` })).answer);
  }
  const [{ id: grantAgent }] = (await onScreen.call('agent_list')).agents as [{ id: string }];
  const grantRequest = { request_id: madeUp('request'), agent: grantAgent, level: 'act' };
  const grant = await onScreen.call('agent_set', grantRequest);
  assert.equal(grant.result, 'act_granted');
  assert.equal(typeof grant.token, 'string');
  await onScreen.call('agent_set', grantRequest);
  answers.push((await post(running, 'whoami', {}, { authorization: `Bearer ${String(grant.token)}` })).answer);
  const brief = await loadMadeUpBrief(await running.database(), 'you');
  const actConnection = await agentConnection(running, String(grant.token));
  try {
    const act = watched(actConnection);
    const matter = brief.matters.registration!;
    const done = await act.call('matter_done', { matter, version: 1 });
    assert.equal(done.result, 'changed');
    assert.equal((await act.call('matter_undo_done', { matter, done_version: done.done_version })).result, 'changed');
  } finally {
    await actConnection.close();
  }

  // Two capture devices, one paired from the screen and one at the command
  // line: a repeat of each start, a wrong code, a code tried a second time,
  // each device paired again with a second code, and each token used.
  const pairings: Record<string, string> = {};
  for (const [label, way] of [['Screen', onScreen], ['Terminal', atCommandLine]] as const) {
    const startRequest = { request_id: madeUp('request'), name: `Paired from the ${label}`, kind: label === 'Screen' ? 'phone' : 'feeder' };
    const started = await way.call('capture_pair_start', startRequest);
    assert.equal(started.result, 'pair_this');
    await way.call('capture_pair_start', startRequest);
    const code = String(started.code);
    answers.push((await post(running, 'capture_pair_finish', { code: `${code}x` })).answer);
    // A finish whose answer was lost. From the screen's side the device
    // finishes it itself, with no sign-in. At the command line the person
    // does, and the way keeps that answer.
    const lost = label === 'Screen' ? (await post(running, 'capture_pair_finish', { code })).answer : await way.call('capture_pair_finish', { code });
    if (label === 'Screen') {
      answers.push(lost);
    }
    // The code is used once, so the person starts pairing again for that
    // device, and the second code gives the token the device keeps.
    const second = (await post(running, 'capture_pair_finish', { code })).answer;
    answers.push(second);
    const againRequest = { request_id: madeUp('request'), device: (started.device as { id: string }).id };
    const again = await way.call('capture_pair_start', againRequest);
    await way.call('capture_pair_start', againRequest);
    assert.equal(again.result, 'pair_this');
    const kept = (await post(running, 'capture_pair_finish', { code: String(again.code) })).answer;
    answers.push(kept);
    assert.deepEqual([lost.result, second.result, kept.result], ['paired', 'refused', 'paired']);
    answers.push((await post(running, 'whoami', {}, { authorization: `Bearer ${String(lost.token)}` })).answer);
    answers.push((await post(running, 'sign_out', {}, { authorization: `Bearer ${String(kept.token)}` })).answer);
    const report = (await post(running, 'capture_report', { app_version: '1.0-synthetic-check-in', queue: 0, repaired: 0 },
      { authorization: `Bearer ${String(kept.token)}` })).answer;
    assert.equal(report.result, 'noted');
    answers.push(report);
    await way.call('capture_list');
    assert.equal((await way.call('capture_status')).result, 'status');
    pairings[`code${label}`] = code;
    pairings[`againCode${label}`] = String(again.code);
    pairings[`lostDeviceToken${label}`] = String(lost.token);
    pairings[`deviceToken${label}`] = String(kept.token);
  }

  // The password changed while signed in, then reset with a new set-up code.
  await onScreen.call('password_set', { current: guess, password: secondPassword });
  assert.equal((await onScreen.call('password_set', { current: firstPassword, password: secondPassword })).result, 'set');
  const secondCode = madeUp('setup-code');
  await running.changeSetupCode(secondCode);
  assert.equal((await onScreen.call('password_set', { code: secondCode, password: thirdPassword })).result, 'set');
  const resetSession = browser.cookies.get('diligent_session')!;
  assert.equal((await onScreen.call('sign_in', { password: thirdPassword })).result, 'signed_in');
  const secondSession = browser.cookies.get('diligent_session')!;
  assert.equal(new Set([setupSession, firstSession, resetSession, secondSession]).size, 4);
  await onScreen.call('agent_list');
  await onScreen.call('activity_list', { limit: 200 });
  await onScreen.call('sign_out');
  assert.equal((await onScreen.call('sign_in', { password: thirdPassword })).result, 'signed_in');
  const thirdSession = browser.cookies.get('diligent_session')!;

  // Leave an actual fictional Contacts grant in the database for the scan.
  const contactsSetup = pretendSetup(madeUp('contacts-secret'));
  const contacts = await onScreen.call('account_connect_start', { grant: 'contacts', ...contactsSetup });
  assert.equal(contacts.result, 'open_this');
  const returned = pretendAllow(String(contacts.address), { as: PRETEND_ACCOUNTS.work });
  assert.ok(returned.code);
  const consent = await running.fetch(`/connect/google/contacts?${new URLSearchParams(returned)}`);
  await consent.body?.cancel();
  assert.deepEqual([consent.status, consent.headers.get('location')], [303, '/#/settings?part=people&contacts=connected']);
  assert.equal((await onScreen.call('contacts_status')).result, 'contacts_ready');
  const record = await onScreen.call('activity_list', { limit: 200 });

  const secrets: Record<string, string> = {
    firstCode,
    secondCode,
    wrongCode,
    firstPassword,
    secondPassword,
    thirdPassword,
    guess,
    setupSession,
    firstSession,
    resetSession,
    secondSession,
    thirdSession,
    terminalSession,
    actToken: String(grant.token),
    screenToken,
    terminalToken,
    ...pairings,
  };
  for (const [name, secret] of Object.entries(secrets)) {
    assert.ok(secret.length >= 32, `${name} was made`);
  }

  // The database: every row of every table.
  const { text, tables } = await wholeDatabase(running);
  assert.deepEqual(tables.sort(), [
    'access_agents',
    'access_devices',
    'access_pairings',
    'access_password',
    'access_sessions',
    'access_setup_codes',
    'access_tries',
    'activity',
    'attachment_permissions',
    'brief_agent_authority',
    'brief_done_changes',
    'brief_field_values',
    'brief_fields',
    'brief_history',
    'brief_matters',
    'brief_views',
    'connections_accounts',
    'connections_calendar',
    'connections_contacts',
    'connections_pending',
    'effects_agent_mail_approvals',
    'effects_agent_mail_policies',
    'effects_calendar_claims',
    'effects_calendar_proposals',
    'effects_github_comment_attempts',
    'effects_github_comments',
    'effects_github_issue_proposals',
    'effects_github_issues',
    'effects_github_requests',
    'effects_prepared_replies',
    'effects_reply_recovery',
    'effects_reply_saves',
    'effects_send_claims',
    'effects_sms_attempts',
    'effects_sms_held_receipts',
    'effects_sms_history',
    'effects_sms_items',
    'effects_sms_outbox',
    'effects_sms_replacements',
    'effects_sms_seq',
    'effects_text_actions',
    'links',
    'links_projects',
    'operations_refusal_day',
    'operations_requests',
    'people',
    'people_directory',
    'people_directory_walk',
    'people_google_contact_revisions',
    'people_reach',
    'people_suggestion_reach',
    'people_suggestions',
    'plans',
    'plans_steps',
    'sorting_freshness',
    'sorting_history',
    'sorting_offers',
    'sorting_runs',
    'sources_call_parts',
    'sources_calls',
    'sources_capture_health',
    'sources_lines',
    'sources_mail_checks',
    'sources_messages',
    'sources_text_day',
    'sources_words',
    'store_guard',
    'store_settings',
    'store_upgrades',
  ]);
  // The guard table never holds a row.
  assert.ok(text.includes('{"table":"store_guard","rows":[]}'));
  assert.ok(text.includes('"app_version":"1.0-synthetic-check-in"'));
  assert.match(text, /"table":"connections_contacts","rows":\[\{[^\n]*"sign_in":"v1\./);
  // The search would find plain text: these are there.
  for (const present of ['made-on-screen', 'made-at-command-line', 'scrypt$N=32768,r=8,p=3$', screenRequest.request_id, '"result":"created"', 'Paired from the Screen', 'Paired from the Terminal', '"result":"pair_this"']) {
    assert.ok(text.includes(present), `${present} is in the database`);
  }
  for (const [name, secret] of Object.entries(secrets)) {
    assert.equal(text.includes(secret), false, `the ${name} is in the database`);
  }

  // Every result. A session or a password is in none. An agent's token, a
  // pairing code and a capture device's token are each in exactly one: the
  // answer that first showed it.
  const shown = (secret: string): number => answers.filter((answer) => JSON.stringify(answer).includes(secret)).length;
  for (const [name, secret] of Object.entries(secrets)) {
    const expected = ['screenToken', 'terminalToken', 'actToken'].includes(name) || Object.hasOwn(pairings, name) ? 1 : 0;
    assert.equal(shown(secret), expected, `the ${name} is in ${shown(secret)} answers`);
  }
  // Two initial agent tokens, one replacement, and two tokens for each device.
  assert.equal(answers.filter((answer) => 'token' in answer).length, 7);
  // A first code and a second for each of the two devices.
  assert.equal(answers.filter((answer) => 'code' in answer).length, 4);

  // Every record, as the person reads it.
  for (const [name, secret] of Object.entries(secrets)) {
    assert.equal(JSON.stringify(record).includes(secret), false, `the ${name} is in the activity record`);
  }
  for (const [name, secret] of Object.entries({
    contactsClientSecret: contactsSetup.client_secret, contactsCode: returned.code, ...MARKS,
  })) {
    assert.equal(text.includes(secret), false, `the ${name} is in the database`);
    assert.equal(shown(secret), 0, `the ${name} is in a returned answer`);
    assert.equal(JSON.stringify(record).includes(secret), false, `the ${name} is in the activity record`);
  }

  // The command line printed its new token once, and the pairing code and the
  // capture device's token it was answered with once each, and no other
  // sign-in, and it kept its session and never the password.
  const printed = terminal.printed.join('\n') + terminal.said.join('\n');
  assert.equal(printed.split(terminalToken).length - 1, 1);
  for (const name of ['codeTerminal', 'againCodeTerminal', 'lostDeviceTokenTerminal']) {
    assert.equal(printed.split(pairings[name]!).length - 1, 1, `the command line printed the ${name} once`);
  }
  for (const name of ['codeScreen', 'againCodeScreen', 'lostDeviceTokenScreen', 'deviceTokenScreen', 'deviceTokenTerminal']) {
    assert.equal(printed.includes(pairings[name]!), false, `the command line printed the ${name}`);
  }
  for (const name of ['firstPassword', 'terminalSession', 'firstCode']) {
    assert.equal(printed.includes(secrets[name]!), false, `the command line printed the ${name}`);
  }
  const kept = await readFile(path.join(terminal.home, 'session.json'), 'utf8');
  assert.equal(kept.includes(firstPassword), false);
});
