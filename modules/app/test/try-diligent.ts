// Start a disposable Northbank Workshop sample with the real app and local
// source doubles. No application entry point can load these records.
import assert from 'node:assert/strict';
import { RETURN_PATH, THIS_PC } from '../../host/src/addresses.ts';
import { madeUp, startInstall } from '../../host/test/helpers/local-install.ts';
import type { Install } from '../../host/test/helpers/local-install.ts';
import { agentConnection, post, screen } from '../../host/test/helpers/ways.ts';
import { PRETEND_ACCOUNTS, pretendAllow, pretendSetup } from '../../connections/test/helpers/pretend-google.ts';
import { passReachEnds } from '../../sources/test/helpers/mail-install.ts';
import { linkWrite } from '../../links/src/links.ts';
import { northbank, northbankMailboxAddress, northbankMissingSource, northbankMorning } from './fixtures/northbank.ts';

export async function startNorthbank() {
  const install = await startInstall({ pretendGoogle: true, testEntry: 'modules/app/test/helpers/northbank-entry.ts' });
  const password = madeUp('northbank');
  try {
    return { install, password, matters: await seedNorthbank(install, password, { customer: false }) };
  } catch (error) {
    await install.close();
    throw error;
  }
}

export type NorthbankInstall = Pick<Install, 'origin' | 'fetch' | 'setupCode' | 'database'>;

export async function seedNorthbank(install: NorthbankInstall, password: string, {
  morning = northbankMorning(), missingOriginal = false, customer = true,
}: { morning?: number; missingOriginal?: boolean; customer?: boolean } = {}) {
  assert.ok(THIS_PC.includes(new URL(install.origin).hostname), 'The demo must listen on loopback.');
  const person = screen(install);
  assert.equal((await person.call('password_set', { code: install.setupCode, password })).result, 'set');

  const mailbox = await person.call('account_connect_start', { label: northbank.mailbox, ...pretendSetup('northbank') });
  assert.equal(mailbox.result, 'open_this');
  const allowed = pretendAllow(String(mailbox.address), {
    as: PRETEND_ACCOUNTS.work, email: northbankMailboxAddress,
  });
  const returned = await install.fetch(`${RETURN_PATH}?${new URLSearchParams(allowed)}`, {
    headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate' },
  });
  await returned.body?.cancel();
  assert.equal(returned.headers.get('location'), '/#/accounts?returned=connected', 'The sample mailbox could not connect.');
  // A completed check can require several calls while the mailbox looks back.
  const database = await install.database();
  let complete = false;
  for (let check = 0; check < 10 && !complete; check += 1) {
    const checked = await person.call('mail_check');
    // Let the fake mailbox reach its look-back boundary without making the visitor wait an hour.
    await passReachEnds(database);
    const status = await person.call('sort_status');
    assert.equal(status.result, 'status');
    const accounts = status.accounts as { last_mail_attempt: { complete: boolean } | null; look_back: unknown }[];
    complete = accounts.length === 1 && accounts[0]!.last_mail_attempt?.complete === true && accounts[0]!.look_back === null;
    if (!complete && check === 9) {
      throw new Error(`The sample mailbox did not finish its first check (${checked.result}: ${checked.description}).`);
    }
  }

  const pair = await person.call('capture_pair_start', { name: northbank.line, kind: 'phone' });
  assert.equal(pair.result, 'pair_this');
  const paired = await post(install, 'capture_pair_finish', { code: pair.code });
  assert.equal(paired.answer.result, 'paired');
  const line = String(pair.line);
  const arrived = (minutes: number) => new Date(morning - minutes * 60_000).toISOString();
  const { text, voicemail } = northbank;
  const sms = await person.call('text_add', {
    line, provider_id: text.id, thread: text.id, via: 'sms', happened_at: arrived(text.minutesAgo), direction: 'in',
    with: customer ? text.number : `${text.sender} ${text.number}`,
    sender: customer ? text.number : text.sender, words: text.body, attachments: 0,
  });
  assert.equal(sms.result, 'added', sms.description);
  const call = await person.call('call_add', {
    line, provider_id: voicemail.id, direction: 'in', via: 'voicemail', happened_at: arrived(voicemail.minutesAgo),
    with: voicemail.sender, number: voicemail.number, words: voicemail.body, words_by: 'Sample transcript',
  });
  assert.equal(call.result, 'added', call.description);
  const checkIn = await screen(install, String(paired.answer.token)).call('capture_report', {
    app_version: 'Local sample', queue: 0, repaired: 0, newest_text_at: arrived(text.minutesAgo), newest_call_at: arrived(voicemail.minutesAgo),
    sms_permission: true, call_log_permission: true,
  });
  assert.equal(checkIn.result, 'noted', checkIn.description);

  let contact: string | undefined;
  if (customer) {
    const saved = await person.call('person_add', { name: northbank.contact.name });
    const sameName = await person.call('person_add', { name: northbank.contact.name });
    assert.equal(saved.result, 'added');
    assert.equal(sameName.result, 'added');
    contact = (saved.person as { id: string }).id;
    assert.equal((await person.call('person_reach_add', { person: contact, value: northbank.contact.email })).result, 'added');
    assert.equal((await person.call('person_reach_add', {
      person: (sameName.person as { id: string }).id, value: northbank.contact.sameNameEmail,
    })).result, 'added');
  }

  const agent = await person.call('agent_create', { name: 'Sample sorter', level: 'prepare' });
  assert.equal(agent.result, 'created');
  const sorter = await agentConnection(install, String(agent.token));
  const matters = new Map<string, string>();
  try {
    const started = await sorter.call('sort_start');
    assert.equal(started.result, 'started');
    const run = (started.run as { id: string }).id;
    const offered = await sorter.call('sort_next', { run });
    assert.equal(offered.result, 'messages');
    const messages = offered.messages as { id: string; provider_id: string; call?: { revision: number } }[];
    assert.equal(messages.length, northbank.mail.length + 2);
    for (const message of messages) {
      const source = message.id === sms.message ? text : message.id === call.message ? voicemail
        : northbank.mail.find((one) => one.id === message.provider_id);
      assert.ok(source, 'The run offered an unknown sample source.');
      const matter = matters.get(source.matter);
      const recorded = await sorter.call('sort_record', {
        run, message: message.id, outcome: 'linked', sender: source.sender, quote: source.quote,
        ...(message.call === undefined ? {} : { call_revision: message.call.revision }),
        ...(contact !== undefined && message.id === call.message ? { person: contact } : {}),
        ...(matter === undefined ? northbank.matters[source.matter] : { matter }),
      });
      assert.equal(recorded.result, 'recorded', recorded.description);
      matters.set(source.matter, (recorded.matter as { id: string }).id);
    }
    assert.equal((await sorter.call('sort_finish', { run })).result, 'receipt');
  } finally {
    await sorter.close();
  }
  const matter = matters.get('pour');
  assert.ok(matter);
  if (contact !== undefined) {
    const pour = await person.call('matter_get', { matter });
    const assignment = (pour.people as { person: string; link: string }[]).find(({ person }) => person === contact);
    assert.ok(assignment, 'The sorter proposed the exact sample contact.');
    assert.equal((await person.call('link_accept_person', { link: assignment.link })).result, 'accepted');
  }
  if (missingOriginal) {
    // A deliberately dangling history link on the customer's seeded matter.
    const { link: id, message, quote, sender } = northbankMissingSource;
    const at = arrived(10);
    const { sql, values } = linkWrite({
      id, message, matter, person: null, kind: 'message', state: 'active',
      made_by: 'you', made_at: at, accepted_by: null, accepted_at: null, removed_by: null, removed_at: null,
      quote, sender, sent_at: at,
    });
    await database.prepare(sql).bind(...values).run();
  }
  return matters;
}

if (import.meta.main) {
  if (process.argv.length > 2) throw new Error('Run the disposable sample without arguments.');
  const { install, password } = await startNorthbank();
  let stopping = false;
  async function stop() {
    if (stopping) return;
    stopping = true;
    await install.close();
  }
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK'] as const) {
    process.once(signal, () => void stop().catch(() => { process.exitCode = 1; }));
  }
  setTimeout(() => void stop().catch(() => { process.exitCode = 1; }), 60 * 60_000).unref();
  process.stdout.write([
    'Open this disposable sample only in a separate, clean browser profile. Keep the profile signed out of personal accounts.',
    'Browsers share sign-in cookies across ports on 127.0.0.1, so the sample can replace another local Diligent session in the same profile.',
    `Try Diligent at ${install.origin}/`,
    'Temporary sample password:',
    password,
    'Stop with Ctrl+C or wait for the server to stop after one hour, then close the sample tab.',
    'To start fresh, run the same command again and use its new URL and password in the separate sample profile.',
  ].join('\n') + '\n');
}
