// Start a disposable Northbank Workshop sample with the real app and local
// source doubles. No application entry point can load these records.
import assert from 'node:assert/strict';
import { THIS_PC } from '../../host/src/addresses.ts';
import { madeUp, startInstall } from '../../host/test/helpers/local-install.ts';
import { agentConnection, post, screen } from '../../host/test/helpers/ways.ts';
import { returnFromGoogle } from '../../connections/test/helpers/connect.ts';
import { PRETEND_ACCOUNTS, pretendAllow, pretendSetup } from '../../connections/test/helpers/pretend-google.ts';
import { passReachEnds } from '../../sources/test/helpers/mail-install.ts';
import { northbank, northbankMailboxAddress, northbankMorning } from './fixtures/northbank.ts';

export async function startNorthbank() {
  const install = await startInstall({ pretendGoogle: true, testEntry: 'modules/app/test/helpers/northbank-entry.ts' });
  try {
    assert.ok(THIS_PC.includes(new URL(install.origin).hostname), 'The demo must listen on loopback.');
    const password = madeUp('northbank');
    const person = screen(install);
    assert.equal((await person.call('password_set', { code: install.setupCode, password })).result, 'set');

    const mailbox = await person.call('account_connect_start', { label: northbank.mailbox, ...pretendSetup('northbank') });
    assert.equal(mailbox.result, 'open_this');
    const returned = await returnFromGoogle(install, pretendAllow(String(mailbox.address), {
      as: PRETEND_ACCOUNTS.work, email: northbankMailboxAddress,
    }));
    assert.equal(returned.location, '/#/accounts?returned=connected', 'The sample mailbox could not connect.');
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
    const morning = northbankMorning();
    const arrived = (minutes: number) => new Date(morning - minutes * 60_000).toISOString();
    const { text, voicemail } = northbank;
    const sms = await person.call('text_add', {
      line, provider_id: text.id, thread: text.id, via: 'sms', happened_at: arrived(text.minutesAgo), direction: 'in',
      with: `${text.sender} ${text.number}`, sender: text.sender, words: text.body, attachments: 0,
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
          ...(matter === undefined ? northbank.matters[source.matter] : { matter }),
        });
        assert.equal(recorded.result, 'recorded', recorded.description);
        matters.set(source.matter, (recorded.matter as { id: string }).id);
      }
      assert.equal((await sorter.call('sort_finish', { run })).result, 'receipt');
    } finally {
      await sorter.close();
    }
    return { install, password, matters };
  } catch (error) {
    await install.close();
    throw error;
  }
}

if (import.meta.main) {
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
