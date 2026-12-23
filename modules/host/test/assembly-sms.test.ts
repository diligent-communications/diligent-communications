import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { URL } from 'node:url';
import { SMS_PICKUP_WINDOW_MS, acknowledgeSmsJob, isSmsReservedJob } from '../../../contracts/sms-send.ts';
import type { SmsFile, SmsReservedJob } from '../../../contracts/sms-send.ts';
import { standInIndexedDB } from '../../app/test/helpers/stand-in-indexeddb.ts';
import { openPage } from '../../app/test/helpers/stand-in-page.ts';
import { standInWebLocks } from '../../app/test/helpers/stand-in-web-locks.ts';
import { madeUp, newFolder, startInstall, startInstallOnDisk } from './helpers/local-install.ts';
import { opensAsPdf, sha256Hex, testPdf } from './helpers/pdf.ts';
import { post, screen } from './helpers/ways.ts';
import { agentConnection } from './helpers/ways.ts';

const recipient = '+13605550131';
const assemblyEntry = 'modules/host/test/helpers/assembly-sms-entry.ts';

test('the local host keeps exact SMS approvals and receipts across one paired simulator', async (t) => {
  const install = await startInstall({ testEntry: assemblyEntry });
  t.after(() => install.close());
  const owner = screen(install);
  const password = madeUp('password');
  assert.equal((await owner.call('password_set', { code: install.setupCode, password })).result, 'set');
  const db = await install.database();
  await db.prepare('CREATE TABLE assembly_sms_clock (epoch TEXT NOT NULL, elapsed INTEGER NOT NULL) STRICT').run();
  await db.prepare("INSERT INTO assembly_sms_clock VALUES ('sampleepoch', 0)").run();
  await db.prepare('CREATE TABLE assembly_sms_radio (intent TEXT NOT NULL, attempt TEXT NOT NULL, phone TEXT NOT NULL, receipt TEXT NOT NULL, PRIMARY KEY (intent, attempt)) STRICT').run();
  const started = await owner.call('capture_pair_start', { name: 'Sample simulator', kind: 'phone' });
  assert.equal(started.result, 'pair_this');
  const { answer: paired } = await post(install, 'capture_pair_finish', { code: started.code });
  assert.equal(paired.result, 'paired');
  const line = String(paired.line);
  const [{ device: phone }] = (await db.prepare('SELECT device FROM sources_lines WHERE id = ?').bind(line).all<{ device: string }>()).results as [{ device: string }];
  const device = screen(install, String(paired.token));
  const happened_at = new Date(Date.now() - 1_000).toISOString();
  const seed = await device.call('text_add', {
    line, provider_id: 'assembly-source-01', thread: 'sample-thread', via: 'sms', direction: 'in',
    happened_at, with: recipient, sender: recipient, words: 'Is the sample ready?', attachments: 0,
  });
  assert.equal(seed.result, 'added');
  const preview = await owner.call('text_send_preview', { origin: 'conversation', thread: 'sample-thread', line });
  assert.equal(preview.result, 'eligible');
  const choices = preview.choices as { revision: string; to: string; line: string }[];
  assert.equal(choices[0]?.to, recipient);
  const phoneCall = async (input: { intent: string; attempt?: string; replay?: boolean; interrupt?: boolean }) => {
    const reply = await install.fetch('/_assembly_sms_phone', {
      method: 'POST', headers: { authorization: `Bearer ${String(paired.token)}`, 'content-type': 'application/json' },
      body: JSON.stringify(input),
    });
    assert.equal(reply.status, 200);
    return await reply.json() as { result: string; attempt?: string };
  };
  const approval = (intent: string) => ({
    request_id: `approval-${intent}`, intent, line, phone, sender_binding: 'assemblysimulator',
    origin: 'conversation', thread: 'sample-thread', revision: choices[0]!.revision,
    to: recipient, text: 'The sample is ready.', confirm: true,
  });
  const first = approval('firstsample');
  const second = approval('secondsample');
  assert.equal((await device.call('text_send', first)).result, 'not_allowed');
  assert.equal((await owner.call('text_send', { ...first, to: '+13605550132' })).result, 'refused');
  const acceptedFirst = await owner.call('text_send', { ...first, request_id: 'accepted-firstsample' });
  assert.equal(acceptedFirst.result, 'accepted');
  await db.prepare('UPDATE assembly_sms_clock SET elapsed = 60000').run();
  const acceptedSecond = await owner.call('text_send', second);
  assert.equal(acceptedSecond.result, 'accepted');
  assert.deepEqual(await owner.call('text_send', second), acceptedSecond);
  assert.equal((await owner.call('text_send', { ...second, text: 'A different text.' })).result, 'request_id_reused');
  const cookie = Array.from(owner.cookies, ([name, value]) => `${name}=${value}`).join('; ');
  const bound = await post(install, 'text_send_status', { intent: second.intent }, { cookie, 'x-diligent-view-session': 'read' });
  const oldView = bound.response.headers.get('x-diligent-view-session');
  assert.ok(oldView);
  const mount = { origin: preview.origin, key: preview.key, sourceLine: preview.sourceLine };
  const inspect = async (approval: object, purpose: 'status' | 'route', observed?: object, scope = mount, pending = false) =>
    (await post(install, 'local_sms_inspect', { proof: JSON.stringify({ approval, purpose, observed, mount: scope, pending }) },
      { cookie, 'x-diligent-view-session': oldView })).answer;
  const queued = await inspect(second, 'status');
  assert.equal(queued.result, 'verified');
  assert.equal((queued.snapshot as { status: { state: string } }).status.state, 'queued');
  assert.equal((await inspect({ ...second, request_id: 'wrong-decided-request' }, 'status')).result, 'changed_since');
  assert.equal((await inspect(second, 'status', undefined, { ...mount, sourceLine: 'unrelatedline' })).result, 'not_allowed');
  assert.equal((await inspect(approval('unansweredfixture'), 'status')).result, 'unavailable');
  const unadmitted = await inspect(approval('unansweredfixture'), 'status', undefined, mount, true);
  assert.equal(unadmitted.result, 'verified');
  assert.equal((unadmitted.snapshot as { result: string }).result, 'not_found');
  assert.deepEqual(unadmitted.source, { pending: true });
  assert.equal((await inspect({ ...approval('unansweredfixture'), to: '+13605550138' },
    'status', undefined, mount, true)).result, 'not_allowed');

  await db.prepare('UPDATE assembly_sms_clock SET elapsed = ?').bind(SMS_PICKUP_WINDOW_MS).run();
  const expired = await owner.call('text_send_status', { intent: first.intent });
  assert.equal(expired.result, 'found');
  assert.equal((expired.approval_closure as { reason: string }).reason, 'elapsed');
  assert.deepEqual(await phoneCall({ intent: first.intent }), { result: 'not_found' });
  assert.equal((await inspect({ ...first, request_id: 'accepted-firstsample' }, 'route', expired)).result, 'changed_since');
  const replacement = { ...approval('replacementsample'), replaces: first.intent };
  const predecessor = { ...first, request_id: 'accepted-firstsample' };
  const closed = await inspect(predecessor, 'status', expired);
  assert.equal(closed.result, 'verified');
  assert.deepEqual(closed.source, {
    mounted: { kind: 'conversation', thread: 'sample-thread', line },
    leaf: { kind: 'conversation', thread: 'sample-thread', line },
  });
  const evidence = { session: oldView, scope: mount, approval: predecessor, input: replacement, observed: expired,
    source: closed.source, choice: choices[0]!, draft: { version: 'draft-version', text: replacement.text } };
  const envelope = (value: object) => ({ request_id: replacement.request_id, proof: JSON.stringify(value) });
  const headers = { cookie, 'x-diligent-view-session': oldView };
  const prepare = (value: object) => post(install, 'local_sms_replace', envelope(value), headers);
  const disposition = (value: object, input = replacement) => post(install, 'local_sms_inspect',
    { proof: JSON.stringify({ purpose: 'disposition', approval: input, request: envelope(value) }) }, headers);
  assert.equal((await owner.call('text_send', replacement)).result, 'not_allowed');
  assert.equal((await disposition(evidence)).answer.result, 'unavailable');
  const wrongLine = { ...evidence, input: { ...replacement, request_id: 'wrong-line-request', line: 'wrongline' } };
  assert.equal((await post(install, 'local_sms_replace', {
    request_id: wrongLine.input.request_id, proof: JSON.stringify(wrongLine),
  }, headers)).answer.result, 'invalid_input');
  const stale = { ...evidence, observed: { ...expired, status: { ...(expired.status as object), version: 1 } } };
  const staleLine = { ...evidence, scope: { ...mount, sourceLine: 'wrong-original-line' },
    input: { ...replacement, request_id: 'wrong-original-line-request' } };
  assert.equal((await post(install, 'local_sms_replace', {
    request_id: staleLine.input.request_id, proof: JSON.stringify(staleLine),
  }, headers)).answer.result, 'refused');
  const staleRequest = 'stale-approval-request';
  const { answer: staleAnswer } = await post(install, 'local_sms_replace', {
    request_id: staleRequest, proof: JSON.stringify({ ...stale, input: { ...replacement, request_id: staleRequest } }),
  }, headers);
  assert.equal(staleAnswer.result, 'refused');
  const replacementAnswer = (await prepare(evidence)).answer;
  assert.equal(replacementAnswer.result, 'accepted');
  assert.deepEqual((await prepare(evidence)).answer, replacementAnswer);
  assert.equal((await disposition({ ...evidence, draft: { ...evidence.draft, version: 'changed-version' } })).answer.result, 'unavailable');
  assert.deepEqual((await disposition(evidence)).answer.kept, replacementAnswer);
  assert.equal((await inspect(replacement, 'status')).result, 'verified');
  assert.equal((await inspect({ ...first, request_id: 'accepted-firstsample' }, 'status')).result, 'changed_since');
  const original = await owner.call('text_send_origin', { intent: second.intent });
  assert.deepEqual(original.origin, { kind: 'conversation', thread: 'sample-thread' });
  const submitted = await phoneCall({ intent: second.intent, interrupt: true });
  assert.equal(submitted.result, 'receipt_saved');
  assert.ok(submitted.attempt);
  assert.equal((await inspect(second, 'route', queued.snapshot as object)).result, 'changed_since');
  await install.changeSetupCode(madeUp('changed-fixture-code'));
  assert.equal((await phoneCall({ intent: second.intent, attempt: submitted.attempt, replay: true })).result, 'ok');
  const receipt = await owner.call('text_send_attempt_status', { intent: second.intent, attempt: submitted.attempt });
  assert.equal(receipt.result, 'found');
  assert.equal((receipt.attempt_status as { state: string }).state, 'sent');
  assert.deepEqual(await phoneCall({ intent: second.intent }), { result: 'not_found' });
  await phoneCall({ intent: second.intent, attempt: submitted.attempt, replay: true });
  assert.deepEqual(await owner.call('text_send_attempt_status', { intent: second.intent, attempt: submitted.attempt }), receipt);
  let reopened = await install.database();
  assert.deepEqual((await reopened.prepare('SELECT intent, attempt FROM assembly_sms_radio').all()).results,
    [{ intent: second.intent, attempt: submitted.attempt }]);
  const sent = await inspect(second, 'status');
  assert.equal(sent.result, 'verified');
  assert.equal((sent.snapshot as { status: { state: string } }).status.state, 'sent');
  assert.deepEqual((await inspect(second, 'route', sent.snapshot as object)).target,
    { kind: 'conversation', thread: 'sample-thread', line });
  assert.deepEqual(await owner.call('text_send_attempt_status', { intent: second.intent, attempt: submitted.attempt }), receipt);
  assert.deepEqual(await owner.call('text_send', second), acceptedSecond);
  assert.deepEqual(await phoneCall({ intent: second.intent }), { result: 'not_found' });
  await reopened.prepare('UPDATE assembly_sms_clock SET elapsed = ?').bind(SMS_PICKUP_WINDOW_MS + 1000).run();
  await install.changeSetupCode(madeUp('reload-before-replacement-pickup'));
  reopened = await install.database();
  const replacementPickup = await phoneCall({ intent: replacement.intent });
  assert.equal(replacementPickup.result, 'ok', JSON.stringify(replacementPickup));
  assert.equal((await phoneCall({ intent: replacement.intent, attempt: replacementPickup.attempt, replay: true })).result, 'ok');
  assert.deepEqual(await phoneCall({ intent: replacement.intent }), { result: 'not_found' });
  assert.deepEqual((await reopened.prepare('SELECT intent FROM assembly_sms_radio ORDER BY intent').all()).results,
    [{ intent: replacement.intent }, { intent: second.intent }]);

  const uncertain = approval('uncertainsample');
  assert.equal((await owner.call('text_send', uncertain)).result, 'accepted');
  await reopened.prepare("UPDATE assembly_sms_clock SET epoch = 'replacementepoch', elapsed = 0").run();
  const lostTiming = await owner.call('text_send_status', { intent: uncertain.intent });
  assert.equal((lostTiming.approval_closure as { reason: string }).reason, 'time_unverified');
  assert.deepEqual(await phoneCall({ intent: uncertain.intent }), { result: 'not_found' });

  const recoveryThread = 'browser-recovery-thread';
  assert.equal((await device.call('text_add', { line, thread: recoveryThread, provider_id: 'browser-recovery-source',
    via: 'sms', direction: 'in', happened_at, with: recipient, sender: recipient, words: 'Ready for a fictional reply?', attachments: 0 })).result, 'added');
  const otherThread = 'browser-unrelated-thread';
  assert.equal((await device.call('text_add', { line, thread: otherThread, provider_id: 'browser-unrelated-source',
    via: 'sms', direction: 'in', happened_at, with: recipient, sender: recipient, words: 'This is a separate fictional reply.', attachments: 0 })).result, 'added');
  const hash = `#/texts?open_line=${line}&thread=${recoveryThread}`;
  const indexedDB = standInIndexedDB();
  const page = await openPage({
    html: await readFile(new URL('../../app/public/index.html', import.meta.url), 'utf8'),
    script: new URL('../../app/public/app.js', import.meta.url), origin: install.origin, hash,
    window: { indexedDB, navigator: { locks: standInWebLocks() } },
    media: (query) => !query.includes('max-width'),
    headers: () => ({ origin: install.origin, 'sec-fetch-site': 'same-origin', cookie }),
  });
  try {
    const button = (label: string) => page.document.querySelectorAll('.sms-composer button')
      .find((node) => node.textContent === label && (!('disabled' in node) || !node.disabled));
    const press = async (label: string) => {
      await page.until(() => button(label) !== undefined, label);
      await button(label)!.fire('click');
    };
    const open = async () => {
      const selector = '[data-view="texts"] .sms-reply button';
      await page.until(() => page.document.querySelector(selector) !== null, 'exact Texts reply action');
      await page.document.querySelector(selector)!.fire('click');
    };
    const reopen = async () => {
      page.go('#/texts');
      await page.until(() => page.document.querySelector('.sms-composer') === null, 'old Texts editor retired');
      page.go(hash);
      await open();
    };
    const smsRequests = (operation: string) => page.requests.filter((call) => call.operation === operation).map((call) => call.input);
    const records = () => [...indexedDB.databases.get('diligent-simulated-sms-drafts')!.values()] as {
      data: { drafts: Record<string, { text: string; version: string; conflicts: unknown[] }>;
        completed?: { approval: { input: { intent: string; text: string } }; terminal: { status: { receipt: { attempt: string } } } }[] };
    }[];
    const checkedRoute = async (label: string, purpose: string, expected: Record<string, unknown>) => {
      const before = page.requests.length;
      await press(label);
      assert.ok(page.document.querySelector('.sms-composer') === null, 'the verified original closes the recovery composer');
      const calls = page.requests.slice(before);
      const proofs = calls.filter(({ operation }) => operation === 'local_sms_inspect').map(({ input }) =>
        JSON.parse((input as { proof: string }).proof));
      assert.deepEqual(proofs.map((proof) => proof.purpose), [purpose]);
      assert.deepEqual(proofs[0].approval, expected);
      assert.deepEqual(proofs[0].origin, { kind: 'conversation', thread: recoveryThread });
      assert.equal(proofs[0].mount.sourceLine, line);
      assert.equal(calls.some(({ operation }) => ['text_send', 'local_sms_replace', 'text_send_status', 'text_send_origin'].includes(operation)), false);
      await open();
      const previewInput = page.requests.findLast(({ operation }) => operation === 'text_send_preview')?.input;
      assert.deepEqual(previewInput, { origin: 'conversation', line, thread: recoveryThread });
      return proofs[0];
    };
    const toSelector = '.sms-composer select[aria-label="To"]';
    const choose = async () => {
      await page.until(() => page.document.querySelector(toSelector) !== null, 'the explicit recipient');
      const to = page.document.querySelector(toSelector)!;
      to.value = to.querySelectorAll('option').find((option) => option.textContent.includes(recipient))!.value;
      await to.fire('change');
      const from = page.document.querySelector('.sms-composer select[aria-label="From"]')!;
      from.value = line;
      await from.fire('change');
    };
    await open();
    await choose();
    const words = 'The fictional browser reply is ready.';
    const draft = page.document.querySelector('.sms-composer textarea')!;
    draft.value = words;
    await draft.fire('input');
    await press('Review text');
    page.rewrite('text_send', () => ({ result: 'unavailable' }), { unsent: true });
    await press('Send');
    const [initial] = smsRequests('text_send') as (Record<string, unknown> & { intent: string })[];
    assert.equal((await owner.call('text_send_status', { intent: initial!.intent })).result, 'not_found');
    await reopen();
    await press('Review original request');
    page.rewrite('text_send', () => ({ result: 'unavailable' }));
    await press('Send same request');
    assert.deepEqual(smsRequests('text_send'), [initial, initial]);
    const firstStatus = await owner.call('text_send_status', { intent: initial!.intent });
    assert.equal((firstStatus.status as { state: string }).state, 'queued');

    const stalled = page.hold('local_sms_inspect', 5000, (input) => JSON.parse(input.proof).purpose === 'status');
    const checking = press('Check status');
    try {
      await stalled.reached;
      page.go(`#/texts?open_line=${line}&thread=${otherThread}`);
      await page.until(() => page.document.querySelector('.sms-composer') === null, 'the pending status view unmounted');
      await open();
      await choose();
      const other = page.document.querySelector('.sms-composer textarea')!;
      other.value = 'Independent text typed while status waits.';
      await other.fire('input');
      await page.until(() => records().some(({ data }) => Object.values(data.drafts).some(({ text }) => text === other.value)),
        'the unrelated draft committed before the stalled status reply');
    } finally {
      stalled.release();
      await checking;
    }
    await reopen();

    await reopened.prepare('UPDATE assembly_sms_clock SET elapsed = ?').bind(SMS_PICKUP_WINDOW_MS).run();
    const [saved] = records();
    const savedSlot = Object.keys(saved!.data.drafts)[0]!;
    const beforeEdit = saved!.data.drafts[savedSlot]!;
    saved!.data.drafts[savedSlot] = { ...beforeEdit, version: 'later-retained-words' };
    await press('Check status');
    await press('Edit retained draft');
    assert.equal(page.document.querySelector('.sms-composer textarea')?.value, words);
    const earlierRoute = await checkedRoute('Open earlier original', 'historical-route', initial!);
    const wrongLine = await post(install, 'local_sms_inspect', {
      proof: JSON.stringify({ ...earlierRoute, mount: { ...earlierRoute.mount, sourceLine: 'wrongline' } }),
    }, { cookie, 'x-diligent-view-session': oldView });
    assert.equal(wrongLine.answer.result, 'not_allowed');
    records()[0]!.data.drafts[savedSlot] = beforeEdit;
    await press('Check status');
    await press('Review again');
    page.rewrite('local_sms_replace', () => ({ result: 'unavailable' }), { unsent: true });
    await press('Send');
    const [pending] = smsRequests('local_sms_replace') as { proof: string }[];
    const proof = JSON.parse(pending!.proof) as { input: Record<string, unknown> & { intent: string }; choice: { party: string; to: string; line: string } };
    const candidate = proof.input;
    assert.equal((await owner.call('text_send_status', { intent: candidate.intent })).result, 'not_found');
    await reopen();
    await press('Edit draft');
    const pendingRoute = await checkedRoute('Open original', 'pending-route', candidate);
    const wrongOrigin = await post(install, 'local_sms_inspect', {
      proof: JSON.stringify({ ...pendingRoute, origin: { kind: 'conversation', thread: otherThread } }),
    }, { cookie, 'x-diligent-view-session': oldView });
    assert.equal(wrongOrigin.answer.result, 'not_allowed');
    assert.equal((await owner.call('text_send_status', { intent: candidate.intent })).result, 'not_found');
    await press('Review original request');
    page.rewrite('local_sms_replace', () => ({ result: 'unavailable' }));
    await press('Send same request');
    assert.deepEqual(smsRequests('local_sms_replace'), [pending, pending]);
    const picked = await phoneCall({ intent: candidate.intent });
    assert.equal(picked.result, 'ok');
    assert.equal((await phoneCall({ intent: candidate.intent, replay: true, attempt: picked.attempt })).result, 'ok');
    await press('Check status');
    const [record] = records();
    const slot = JSON.stringify([proof.choice.party, proof.choice.to, proof.choice.line]);
    assert.equal(record!.data.drafts[slot]?.text, words);
    const newer = 'A different fictional draft saved by a second tab.';
    record!.data.drafts[slot] = { text: newer, version: 'newer-browser-draft', conflicts: [] };
    await press('Write another text');
    assert.equal(button('Write another text'), undefined);
    if (page.document.querySelector('.sms-composer textarea') === null) await choose();
    assert.equal(page.document.querySelector('.sms-composer textarea')?.value, newer);
    const [archived] = records()[0]!.data.completed ?? [];
    assert.equal(archived?.approval.input.intent, candidate.intent);
    assert.equal(archived.approval.input.text, words);
    assert.equal(archived.terminal.status.receipt.attempt, picked.attempt);
    const kept = await owner.call('text_send_attempt_status', { intent: candidate.intent, attempt: picked.attempt });
    assert.equal((kept.attempt_status as { state: string }).state, 'sent');

    // Another approval can be queued before a later callback contradicts the
    // completed text. That callback has to fence both pickup and fresh approval.
    const { replaces: _previous, ...followup } = candidate as Record<string, unknown>;
    const another = { ...followup, intent: 'nextbrowsertext', request_id: 'nextbrowsertextapproval', text: newer };
    assert.equal((await owner.call('text_send', another)).result, 'accepted');
    const [radio] = (await reopened.prepare('SELECT receipt FROM assembly_sms_radio WHERE intent = ? AND attempt = ?')
      .bind(candidate.intent, picked.attempt).all<{ receipt: string }>()).results;
    assert.ok(radio);
    const receipt = JSON.parse(radio.receipt);
    receipt.parts[0] = { index: 0, send: 'not_sent', delivery: false };
    await reopened.prepare('UPDATE assembly_sms_radio SET receipt = ? WHERE intent = ? AND attempt = ?')
      .bind(JSON.stringify(receipt), candidate.intent, picked.attempt).run();
    await phoneCall({ intent: candidate.intent, replay: true, attempt: picked.attempt });
    const held = await owner.call('text_send_status', { intent: candidate.intent });
    assert.equal((held.hold as { intent: string }).intent, candidate.intent);
    const blocked = await owner.call('text_send_status', { intent: another.intent });
    assert.equal((blocked.hold as { intent: string }).intent, candidate.intent);
    assert.deepEqual(await phoneCall({ intent: another.intent }), { result: 'not_found' });
    assert.equal((await owner.call('text_send', { ...another, intent: 'blockedbrowsertext',
      request_id: 'blockedbrowsertextapproval' })).result, 'refused');

    await reopen();
    await press('Check previous text');
    assert.match(page.document.querySelector('.sms-composer')?.textContent ?? '', /on hold/);
    assert.equal(button('Write another text'), undefined);
    assert.equal(records()[0]?.data.drafts[slot]?.text, newer);
    assert.deepEqual((await reopened.prepare('SELECT intent FROM assembly_sms_radio WHERE intent = ?').bind(candidate.intent).all()).results,
      [{ intent: candidate.intent }]);
    assert.deepEqual(page.failures, []);
  } finally {
    await page.close();
  }

  await reopened.prepare("UPDATE sources_words SET remove_after = '2000-01-01T00:00:00.000Z' WHERE message = ?").bind(seed.message).run();
  assert.deepEqual((await inspect(second, 'status')).snapshot, sent.snapshot);
  assert.equal((await inspect(second, 'route', sent.snapshot as object)).result, 'not_allowed');
  assert.equal((await owner.call('sign_out')).result, 'signed_out');
  assert.equal((await inspect(second, 'status')).result, 'not_allowed');
  assert.equal((await post(install, 'text_send_origin', { intent: second.intent }, {
    cookie, 'x-diligent-view-session': oldView,
  })).answer.result, 'not_signed_in');
  assert.equal((await owner.call('sign_in', { password })).result, 'signed_in');
  assert.deepEqual(await owner.call('text_send_attempt_status', { intent: second.intent, attempt: submitted.attempt }), receipt);
  const nextCookie = Array.from(owner.cookies, ([name, value]) => `${name}=${value}`).join('; ');
  const nextView = (await post(install, 'text_send_status', { intent: replacement.intent },
    { cookie: nextCookie, 'x-diligent-view-session': 'read' })).response.headers.get('x-diligent-view-session');
  assert.ok(nextView && nextView !== oldView);
  assert.equal((await post(install, 'local_sms_replace', envelope(evidence),
    { cookie: nextCookie, 'x-diligent-view-session': nextView })).answer.result, 'not_allowed');
});

test('idle time ages approvals on the disposable Host clock without a scripted counter', async (t) => {
  const install = await startInstall({ testEntry: assemblyEntry });
  t.after(() => install.close());
  const owner = screen(install);
  assert.equal((await owner.call('password_set', { code: install.setupCode, password: madeUp('password') })).result, 'set');
  const pairing = await owner.call('capture_pair_start', { name: 'Automatic clock fixture', kind: 'phone' });
  const { answer: paired } = await post(install, 'capture_pair_finish', { code: pairing.code });
  assert.equal(paired.result, 'paired');
  const line = String(paired.line);
  const thread = 'automatic-clock-thread';
  const phone = screen(install, String(paired.token));
  assert.equal((await phone.call('text_add', { line, thread, provider_id: 'automatic-clock-source', via: 'sms',
    direction: 'in', happened_at: new Date(Date.now() - 1000).toISOString(), with: recipient, sender: recipient,
    words: 'The fictional clock fixture.', attachments: 0 })).result, 'added');
  const original = { origin: 'conversation', line, thread };
  const preview = await owner.call('text_send_preview', original);
  const [choice] = preview.choices as { phone: string; sender_binding: string; to: string; revision: string }[];
  assert.ok(choice);
  const input = { ...original, phone: choice.phone, sender_binding: choice.sender_binding, to: choice.to, revision: choice.revision,
    intent: 'idleclockfixture', request_id: 'idleclockfixtureapproval', confirm: true, text: 'Fictional approval.' };
  assert.equal((await owner.call('text_send', input)).result, 'accepted');
  const db = await install.database();
  // Start this disposable approval close to its cutoff. Do not move the
  // actual clock, its epoch, or its live counter between the two reads.
  await db.prepare('UPDATE effects_sms_outbox SET approval_elapsed_ms = approval_elapsed_ms - ? WHERE intent = ?')
    .bind(SMS_PICKUP_WINDOW_MS - 2000, input.intent).run();
  const status = () => owner.call('text_send_status', { intent: input.intent });
  assert.equal(((await status()).status as { state: string }).state, 'queued');
  await new Promise((resolve) => setTimeout(resolve, 2100));
  const elapsed = await status();
  assert.equal((elapsed.status as { state: string }).state, 'expired');
  assert.equal((elapsed.approval_closure as { reason: string }).reason, 'elapsed');
  await install.changeSetupCode(madeUp('clock-restart'));
  const second = { ...input, intent: 'newclockfixture', request_id: 'newclockfixtureapproval' };
  assert.equal((await owner.call('text_send', second)).result, 'accepted');
  await install.changeSetupCode(madeUp('clock-restart'));
  const restarted = await owner.call('text_send_status', { intent: second.intent });
  assert.equal((restarted.status as { state: string }).state, 'confirmation_needed');
  assert.equal((restarted.approval_closure as { reason: string }).reason, 'time_unverified');

  const third = { ...input, intent: 'jumpclockfixture', request_id: 'jumpclockfixtureapproval' };
  assert.equal((await owner.call('text_send', third)).result, 'accepted');
  const sameHost = await install.database();
  const [{ epoch: beforeJump }] = (await sameHost.prepare('SELECT epoch FROM assembly_sms_runtime_clock').all<{ epoch: string }>()).results;
  // Model a step relative to the measured wall-time anchor. Keep this Host
  // and the monotonic clock running and let the real runtime sampler detect it.
  await sameHost.prepare('UPDATE assembly_sms_runtime_clock SET wall = wall + 5000').bind().run();
  const jumped = await owner.call('text_send_status', { intent: third.intent });
  assert.equal((jumped.status as { state: string }).state, 'confirmation_needed');
  assert.equal((jumped.approval_closure as { reason: string }).reason, 'time_unverified');
  const [{ epoch: afterJump }] = (await sameHost.prepare('SELECT epoch FROM assembly_sms_runtime_clock').all<{ epoch: string }>()).results;
  assert.notEqual(afterJump, beforeJump);

  const fresh = { ...input, intent: 'freshclockfixture', request_id: 'freshclockfixtureapproval' };
  assert.equal((await owner.call('text_send', fresh)).result, 'accepted');
  const freshStatus = await owner.call('text_send_status', { intent: fresh.intent });
  assert.equal((freshStatus.status as { state: string }).state, 'queued');
  const oldStatus = await owner.call('text_send_status', { intent: third.intent });
  assert.equal((oldStatus.status as { state: string }).state, 'confirmation_needed');
});

test('the joined host cannot attest a legacy pending original from a duplicate thread or its sending line', async (t) => {
  const install = await startInstall({ testEntry: assemblyEntry });
  t.after(() => install.close());
  const owner = screen(install);
  assert.equal((await owner.call('password_set', { code: install.setupCode, password: madeUp('password') })).result, 'set');
  async function pair(name: string) {
    const started = await owner.call('capture_pair_start', { name, kind: 'phone' });
    const { answer } = await post(install, 'capture_pair_finish', { code: started.code });
    assert.equal(answer.result, 'paired');
    return { line: String(answer.line), device: screen(install, String(answer.token)) };
  }
  const source = await pair('Admitted original line');
  const duplicate = await pair('Duplicate thread line');
  const sender = await pair('Independent sender line');
  const thread = 'duplicated-sample-thread';
  const happened_at = new Date(Date.now() - 1000).toISOString();
  async function capture(phone: Awaited<ReturnType<typeof pair>>, words: string) {
    const result = await phone.device.call('text_add', { line: phone.line, provider_id: 'same-fixture-id',
      thread, via: 'sms', direction: 'in', happened_at, with: recipient, sender: recipient, words, attachments: 0 });
    assert.equal(result.result, 'added');
    return String(result.message);
  }
  const original = await capture(source, 'The exact admitted text');
  const other = await capture(duplicate, 'Different text with the same provider thread and number');
  const originalAddress = await owner.call('source_open', { message: original });
  assert.equal(originalAddress.address, `/#/texts/${source.line}/${original}`);
  const duplicateAddress = await owner.call('source_open', { message: other });
  assert.equal(duplicateAddress.address, `/#/texts/${duplicate.line}/${other}`);
  assert.equal((await owner.call('text_thread', { line: duplicate.line, message: original })).result, 'unknown_thread');
  assert.equal((await owner.call('text_thread', { line: sender.line, message: original })).result, 'unknown_thread');

  const onLine = (line: string) => owner.call('text_send_preview', { origin: 'conversation', thread, line });
  const first = await onLine(source.line);
  const second = await onLine(duplicate.line);
  assert.deepEqual([first.result, second.result], ['eligible', 'eligible']);
  assert.deepEqual(first.origin, second.origin);
  assert.notEqual(first.key, second.key);
  assert.equal((await onLine(sender.line)).result, 'no_line');

  // A thread-only legacy pending request carries its sending line and no
  // independently saved source line. Projection cannot supply that proof.
  const pending = { request_id: 'legacy-pending-fixture', intent: 'legacypending',
    replaces: 'legacyprior', origin: 'conversation', thread, line: sender.line, text: 'Keep these fixture words.' };
  const approval = await owner.call('text_send_origin', { intent: pending.intent });
  assert.equal(approval.result, 'not_found');
  assert.equal(approval.origin, undefined);
  const database = await install.database();
  await database.prepare('UPDATE sources_words SET remove_after = ? WHERE message = ?')
    .bind('2000-01-01T00:00:00.000Z', original).run();
  assert.equal((await owner.call('source_open', { message: original })).result, 'gone');
  assert.equal((await onLine(duplicate.line)).result, 'eligible');
  assert.deepEqual(await owner.call('text_send_origin', { intent: pending.intent }), approval);
  assert.deepEqual((await database.prepare('SELECT intent FROM effects_sms_outbox').all()).results, []);
  assert.deepEqual((await database.prepare('SELECT request_id FROM operations_requests WHERE request_id = ?')
    .bind(pending.request_id).all()).results, []);
});

test('Brief and Calls separate the saved destination from the paired sender across a lost answer and disk restart', async (t) => {
  const folder = newFolder('sms-disk-restart');
  const setupCode = madeUp('setup-code');
  const password = madeUp('password');
  const savedNumber = '+13605550133';
  const matter = 'smsfixturematter';
  const person = 'smsfixtureperson';
  let running: Awaited<ReturnType<typeof startInstallOnDisk>> | undefined;
  const stop = async () => {
    const install = running;
    running = undefined;
    await install?.close();
  };
  t.after(stop);
  const start = async () => running = await startInstallOnDisk(folder, setupCode, assemblyEntry);

  const seeded = await start();
  const initial = screen(seeded);
  assert.equal((await initial.call('password_set', { code: setupCode, password })).result, 'set');
  const sessionCookie = initial.cookies.get('diligent_session')!;
  assert.ok(sessionCookie);
  async function pair(name: string, kind: 'phone' | 'feeder') {
    const started = await initial.call('capture_pair_start', { name, kind });
    assert.equal(started.result, 'pair_this');
    const { answer } = await post(seeded, 'capture_pair_finish', { code: started.code });
    assert.equal(answer.result, 'paired');
    return { line: String(answer.line), token: String(answer.token), device: screen(seeded, String(answer.token)) };
  }
  const feeder = await pair('Calls-only fixture', 'feeder');
  const sender = await pair('Paired sender fixture', 'phone');
  const capture = await pair('Text capture fixture', 'phone');
  const happenedAt = new Date(Date.now() - 1000).toISOString();
  const call = await feeder.device.call('call_add', {
    line: feeder.line, provider_id: 'fixture-call-id', happened_at: happenedAt, direction: 'in',
    via: 'missed', number: recipient,
  });
  assert.equal(call.result, 'added');
  const textInput = { line: capture.line, thread: 'restart-fixture-thread', via: 'sms', direction: 'in', happened_at: happenedAt, attachments: 0 };
  const captured = await capture.device.call('text_add', {
    ...textInput, provider_id: 'before-restart', with: recipient, sender: recipient, words: 'Is the fixture ready?',
  });
  assert.equal(captured.result, 'added');
  const unlinked = await initial.call('text_send_preview', { origin: 'call', call: call.message });
  assert.equal(unlinked.result, 'eligible');
  assert.deepEqual(unlinked.origin, { kind: 'call', call: call.message });
  await stop();

  const files = await readdir(folder, { recursive: true, withFileTypes: true });
  const file = files.find((entry) => entry.name.endsWith('.sqlite') && entry.parentPath.split(path.sep).includes('d1'));
  assert.ok(file, 'the SMS Host has a persistent D1 file');
  const databasePath = path.join(file.parentPath, file.name);
  const disk = new DatabaseSync(databasePath);
  try {
    disk.exec(`CREATE TABLE assembly_sms_clock (epoch TEXT NOT NULL, elapsed INTEGER NOT NULL) STRICT;
      INSERT INTO assembly_sms_clock VALUES ('diskfixtureepoch', 0);
      CREATE TABLE assembly_sms_radio (intent TEXT NOT NULL, attempt TEXT NOT NULL, phone TEXT NOT NULL, receipt TEXT NOT NULL,
        PRIMARY KEY (intent, attempt)) STRICT;
      INSERT INTO brief_matters (id, version, kind, lane, title, next_action, owed_by, summary, latest_update, timing, state, main_action, notes, set_by_you, made_at)
        VALUES ('${matter}', 1, 'reply', 'Fixture', 'Reply to the fixture', '', '', '', '', '', 'open', 'reply', '', '[]', '${happenedAt}');`);
    disk.prepare("INSERT INTO people (id, name, confirmed, made_at) VALUES (?, 'Sage Example', 'yes', ?)").run(person, happenedAt);
    const link = disk.prepare(`INSERT INTO links (id, kind, matter, message, person, state, made_by, made_at, quote)
      VALUES (?, ?, ?, ?, ?, 'active', 'you', ?, ?)`);
    link.run('callfixturelink', 'message', matter, String(call.message), null, happenedAt, '');
    link.run('textfixturelink', 'message', matter, String(captured.message), null, happenedAt, '');
    link.run('personfixturelink', 'person', matter, null, person, happenedAt, null);
  } finally {
    disk.close();
  }

  const pending = await start();
  const owner = screen(pending);
  owner.cookies.set('diligent_session', sessionCookie);
  assert.equal((await owner.call('matter_get', { matter })).result, 'matter');
  const detail = await owner.call('call_get', { message: call.message });
  assert.equal(detail.result, 'call');
  assert.equal((detail.call as { line: string }).line, feeder.line);
  const ownedReach = await owner.call('person_reach_add', { person, value: savedNumber });
  assert.equal(ownedReach.result, 'added');
  const briefInput = { origin: 'brief_text', matter, message: captured.message };
  type Choice = { party: string; line: string; phone: string; sender_binding: string; to: string; revision: string; method: string };
  const previewBrief = () => owner.call('text_send_preview', briefInput);
  const brief = await previewBrief();
  const calls = await owner.call('text_send_preview', { origin: 'call', call: call.message, matter });
  assert.equal(brief.sourceLine, capture.line);
  assert.equal(calls.sourceLine, feeder.line);
  for (const preview of [brief, calls]) {
    assert.equal(preview.result, 'eligible');
    assert.equal(preview.explicitChoice, true);
    assert.deepEqual((preview.choices as Choice[]).filter(({ line }) => line === sender.line).map(({ method, to }) => [method, to]),
      [['Captured number', recipient], ['Saved number', savedNumber]]);
    assert.ok((preview.choices as Choice[]).every(({ line }) => line !== feeder.line));
  }
  function approval(preview: typeof brief, id: string) {
    const { line, phone, sender_binding, to, revision } = (preview.choices as Choice[])
      .find((choice) => choice.line === sender.line && choice.to === savedNumber)!;
    return { ...briefInput, thread: textInput.thread, line, phone, sender_binding, to, revision, intent: id,
      request_id: `approved-${id}`, confirm: true, text: 'The synthetic fixture is ready.' };
  }
  const stale = approval(brief, 'stalesavedfixture');
  assert.equal((await owner.call('person_reach_remove', { person, reach: (ownedReach.reach as { id: string }).id })).result, 'removed');
  assert.equal((await owner.call('person_reach_add', { person, value: savedNumber })).result, 'added');
  assert.equal((await owner.call('text_send', stale)).result, 'refused');
  const input = approval(await previewBrief(), 'persistentsmsfixture');
  // The test drops the accepted response at the browser boundary.
  await owner.call('text_send', input);
  const phoneCall = async (install: typeof pending, token: string, args: Record<string, unknown>) => {
    const reply = await install.fetch('/_assembly_sms_phone', { method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ intent: input.intent, ...args }) });
    return { status: reply.status, answer: reply.status === 200 ? await reply.json() as { result: string; attempt?: string } : null };
  };
  assert.equal((await phoneCall(pending, feeder.token, {})).status, 403);
  assert.equal((await phoneCall(pending, capture.token, {})).answer?.result, 'not_found');
  const pickup = (await phoneCall(pending, sender.token, { interrupt: true })).answer;
  assert.equal(pickup?.result, 'receipt_saved');
  assert.ok(pickup.attempt);
  const changed = await screen(pending, capture.token).call('text_add', {
    ...textInput, provider_id: 'changed-thread', with: '+13605550134', sender: '+13605550134', words: 'Different fixture party.',
  });
  assert.equal(changed.result, 'added');
  assert.equal((await previewBrief()).result, 'no_line');
  await stop();

  const reopened = await start();
  const browser = screen(reopened);
  browser.cookies.set('diligent_session', sessionCookie);
  const cookie = `diligent_session=${sessionCookie}`;
  const view = (await post(reopened, 'text_send_status', { intent: input.intent },
    { cookie, 'x-diligent-view-session': 'read' })).response.headers.get('x-diligent-view-session');
  assert.ok(view);
  const mount = { key: brief.key, sourceLine: brief.sourceLine, origin: brief.origin };
  const inspect = async (approval: object, purpose = 'status', observed?: unknown) => (await post(reopened, 'local_sms_inspect',
    { proof: JSON.stringify({ mount, approval, purpose, observed }) }, { cookie, 'x-diligent-view-session': view })).answer;
  assert.equal((await inspect(input)).result, 'verified');
  assert.equal((await inspect({ ...input, to: recipient })).result, 'changed_since');
  assert.equal((await browser.call('text_send', input)).result, 'accepted');
  assert.equal((await browser.call('text_send', { ...input, intent: 'newstaleintent', request_id: 'newstaleid' })).result, 'refused');
  assert.equal((await phoneCall(reopened, sender.token, { attempt: pickup.attempt, replay: true })).answer?.result, 'ok');
  assert.equal((await phoneCall(reopened, sender.token, { attempt: pickup.attempt, replay: true })).answer?.result, 'ok');
  assert.equal((await phoneCall(reopened, sender.token, {})).answer?.result, 'not_found');
  const snapshot = await inspect(input);
  assert.equal(snapshot.result, 'verified');
  const receipt = (await browser.call('text_send_attempt_status', { intent: input.intent, attempt: pickup.attempt })).attempt_status;
  assert.deepEqual((snapshot.snapshot as { status: { receipt: unknown } }).status.receipt, (receipt as { receipt: unknown }).receipt);
  assert.equal((receipt as { pickup: { line: string }; state: string }).pickup.line, sender.line);
  assert.equal((receipt as { state: string }).state, 'sent');
  assert.equal((await inspect(input, 'route', snapshot.snapshot)).result, 'not_allowed');
  const directCall = await screen(reopened, feeder.token).call('call_add', {
    line: feeder.line, provider_id: 'unlinked-fixture-call', happened_at: happenedAt, direction: 'in', via: 'missed', number: recipient,
  });
  assert.equal(directCall.result, 'added');
  const textConversation = { ...textInput, thread: 'separate-screen-thread', provider_id: 'separate-screen-source',
    with: recipient, sender: recipient, words: 'A second fictional conversation.' };
  assert.equal((await screen(reopened, capture.token).call('text_add', textConversation)).result, 'added');
  const storage = { indexedDB: standInIndexedDB(), navigator: { locks: {
    request<T>(_name: string, work: () => T) { return Promise.resolve().then(work); },
  } } };
  const choice = (brief.choices as Choice[]).find(({ line, to }) => line === input.line && to === input.to)!;
  const savedSlot = ({ party, to, line }: Choice) => JSON.stringify([party, to, line]);
  const keptWords = 'Newer fixture words saved independently of the approval.';
  // This is the browser's local record before the dropped acknowledgement.
  const draftKey = `${view}:${brief.key}`;
  const draftRecords = new Map<string, unknown>([[draftKey, { id: draftKey, data: {
    drafts: { [savedSlot(choice)]: { version: 'newer-version', text: keptWords, conflicts: [] } }, active: {
    input, choice, source: 'Captured text', origin: { ...briefInput, thread: textInput.thread },
    draftVersion: null, rollback: null, accepted: false,
  } } }]]);
  storage.indexedDB.databases.set('diligent-simulated-sms-drafts', draftRecords);
  const page = await openPage({
    html: await readFile(new URL('../../app/public/index.html', import.meta.url), 'utf8'),
    script: new URL('../../app/public/app.js', import.meta.url), origin: reopened.origin,
    hash: `#/calls/${directCall.message}`, window: storage,
    media: (query) => !query.includes('max-width'),
    headers: () => ({ origin: reopened.origin, 'sec-fetch-site': 'same-origin', cookie }),
  });
  try {
    const press = async (label: string) => {
      const button = () => page.document.querySelectorAll('.sms-composer button').find((node) => node.textContent === label);
      await page.until(() => button() !== undefined, label);
      await button()!.fire('click');
    };
    const latestRouteProof = () => JSON.parse((page.requests.findLast(({ operation }) => operation === 'local_sms_inspect')?.input as { proof: string }).proof);
    const callsButton = '[data-view="calls"] .sms-reply button';
    await page.until(() => page.document.querySelector(callsButton) !== null, 'unlinked Calls offers SMS');
    await page.document.querySelector(callsButton)!.fire('click');
    assert.ok(page.document.querySelector('.sms-composer'), page.document.querySelector('.sms-reply')?.textContent);
    await page.until(() => page.document.querySelector('.sms-composer')?.textContent.includes('Choose a sending line') === true,
      'the unlinked Calls composer offers a paired sender');
    assert.deepEqual(page.requests.findLast(({ operation }) => operation === 'text_send_preview')?.input,
      { origin: 'call', call: directCall.message });

    page.go(`#/calls/${call.message}`);
    await page.until(() => page.document.querySelector(callsButton) !== null && page.document.querySelector('.sms-composer') === null,
      'linked Calls offers a new SMS mount');
    await page.document.querySelector(callsButton)!.fire('click');
    assert.ok(page.document.querySelector('.sms-composer'), page.document.querySelector('.sms-reply')?.textContent);
    await page.until(() => page.document.querySelector('.sms-composer')?.textContent.includes('Choose a number') === true,
      'linked Calls offers the captured and saved choices');
    assert.deepEqual(page.requests.findLast(({ operation }) => operation === 'text_send_preview')?.input,
      { origin: 'call', call: call.message, matter });

    const currentCall = await browser.call('text_send_preview', { origin: 'call', call: call.message, matter });
    const callChoice = (currentCall.choices as Choice[]).find(({ line, to }) => line === sender.line && to === savedNumber)!;
    const { line: callLine, phone, sender_binding, to: callTo, revision } = callChoice;
    const earlierCall = { origin: 'call', call: call.message, matter, line: callLine, phone, sender_binding, to: callTo, revision,
      intent: 'savedcallapproval', request_id: 'savedcallrequest', confirm: true, text: 'Earlier fictional call words.' };
    assert.equal((await browser.call('text_send', earlierCall)).result, 'accepted');
    const callKey = `${view}:${currentCall.key}`;
    draftRecords.set(callKey, { id: callKey, data: { drafts: { [savedSlot(callChoice)]: { version: 'kept-version', text: keptWords, conflicts: [] } },
      active: { input: earlierCall, choice: callChoice, source: currentCall.source,
        origin: { origin: 'call', call: call.message, matter }, draftVersion: null, accepted: true, rollback: null } } });
    await press('Close');
    await page.document.querySelector(callsButton)!.fire('click');
    await press('Edit retained draft');
    assert.equal(page.document.querySelector('.sms-composer textarea')?.value, keptWords);
    await press('Open earlier original');
    assert.ok(page.document.querySelector('.sms-composer') === null, 'the earlier Calls original closes the recovery composer');
    const callRoute = latestRouteProof();
    assert.equal(callRoute.purpose, 'historical-route');
    assert.equal(callRoute.mount.sourceLine, feeder.line);
    assert.deepEqual(callRoute.origin, { kind: 'call', call: call.message, matter });

    page.go(`#/matter/${matter}?at=messages`);
    const textReply = '[data-message-source="textfixturelink"]';
    await page.until(() => page.document.querySelector(textReply)?.closest('.message')?.querySelector('.sms-reply button') != null,
      'the Brief offers the exact text reply');
    const reply = page.document.querySelector(textReply)!.closest('.message')!.querySelector('.sms-reply button')!;
    await reply.fire('click');
    assert.ok(page.document.querySelector('.sms-composer'), reply.closest('.sms-reply')?.textContent);
    await page.until(() => page.document.querySelector('.sms-composer-status')?.textContent.includes('submission') === true,
      'the no-line Brief mount inspects the exact saved approval and receipt');
    assert.ok(page.requests.some(({ operation }) => operation === 'local_sms_inspect'));
    await press('Edit retained draft');
    await press('Open earlier original');
    assert.equal(latestRouteProof().purpose, 'historical-route');
    assert.match(page.document.querySelector('.sms-composer-status')!.textContent, /original could not be verified/);
    assert.equal(page.document.querySelector('.sms-composer textarea')?.value, keptWords);
    assert.equal(page.requests.some(({ operation }) => operation === 'local_sms_replace' || operation === 'text_send'), false);
    page.go(`#/texts?open_line=${capture.line}&thread=${textConversation.thread}`);
    const textsButton = '[data-view="texts"] .sms-reply button';
    await page.until(() => page.document.querySelector(textsButton) !== null && page.document.querySelector('.sms-composer') === null,
      'Texts offers the same composer for the exact selected conversation');
    await page.document.querySelector(textsButton)!.fire('click');
    const textsComposer = '[data-view="texts"] .sms-composer';
    await page.until(() => page.document.querySelector(textsComposer)?.textContent.includes('Choose a sending line') === true,
      'the Texts composer offers the simulated sender');
    assert.deepEqual(page.requests.findLast(({ operation }) => operation === 'text_send_preview')?.input,
      { origin: 'conversation', line: capture.line, thread: textConversation.thread });
    const to = page.document.querySelector(`${textsComposer} select[aria-label="To"]`)!;
    const fromSelector = `${textsComposer} select[aria-label="From"]`;
    assert.equal(to.value, '');
    assert.equal(page.document.querySelector(fromSelector)?.value, '');
    assert.equal(page.document.querySelector(`${textsComposer} textarea`), null);
    const number = to.querySelectorAll('option').find((option) => option.textContent.includes(recipient));
    assert.ok(number, 'Texts shows the verified recipient');
    to.value = number.value;
    await to.fire('change');
    const from = page.document.querySelector(fromSelector)!;
    assert.equal(from.value, '');
    from.value = capture.line;
    await from.fire('change');
    assert.ok(page.document.querySelector(`${textsComposer} textarea`));
    assert.match(page.document.querySelector(textsComposer)!.textContent, /Text capture fixture/);
    assert.ok(!page.requests.some(({ operation }) => operation === 'text_send' || operation === 'local_sms_replace'));
    assert.deepEqual(page.failures, []);
  } finally {
    await page.close();
  }
  assert.equal((await browser.call('capture_set', { device: input.phone, texts: false })).result, 'changed');
  assert.equal((await inspect(input)).result, 'not_allowed');
  await stop();
  const readback = new DatabaseSync(databasePath, { readOnly: true });
  try {
    assert.deepEqual(readback.prepare('SELECT intent, attempt FROM assembly_sms_radio').all().map((row) => ({ ...row })),
      [{ intent: input.intent, attempt: pickup.attempt }]);
  } finally {
    readback.close();
  }
});

test('the paired phone receives two exact PDFs and the receiving fixture recovers both', async (t) => {
  const install = await startInstall({ testEntry: assemblyEntry });
  t.after(() => install.close());
  const owner = screen(install);
  const password = madeUp('password');
  assert.equal((await owner.call('password_set', { code: install.setupCode, password })).result, 'set');
  const db = await install.database();
  await db.prepare('CREATE TABLE assembly_sms_clock (epoch TEXT NOT NULL, elapsed INTEGER NOT NULL) STRICT').run();
  await db.prepare("INSERT INTO assembly_sms_clock VALUES ('pdfepoch', 0)").run();
  await db.prepare(`CREATE TABLE assembly_sms_radio (
    intent TEXT NOT NULL, attempt TEXT NOT NULL, phone TEXT NOT NULL, receipt TEXT NOT NULL, PRIMARY KEY (intent, attempt)
  ) STRICT`).run();
  await db.prepare(`CREATE TABLE assembly_sms_files (
    intent TEXT NOT NULL, attempt TEXT NOT NULL, position INTEGER NOT NULL,
    name TEXT NOT NULL, mime TEXT NOT NULL, size INTEGER NOT NULL, digest TEXT NOT NULL, data TEXT NOT NULL,
    PRIMARY KEY (intent, attempt, position)
  ) STRICT`).run();
  const started = await owner.call('capture_pair_start', { name: 'PDF simulator', kind: 'phone' });
  assert.equal(started.result, 'pair_this');
  const { answer: paired } = await post(install, 'capture_pair_finish', { code: started.code });
  assert.equal(paired.result, 'paired');
  const line = String(paired.line);
  const [{ device: phone }] = (await db.prepare('SELECT device FROM sources_lines WHERE id = ?').bind(line).all<{ device: string }>()).results as [{ device: string }];
  const device = screen(install, String(paired.token));
  const happened_at = new Date(Date.now() - 1_000).toISOString();
  const seed = await device.call('text_add', {
    line, provider_id: 'pdf-source-01', thread: 'pdf-thread', via: 'sms', direction: 'in',
    happened_at, with: recipient, sender: recipient, words: 'Send the plans?', attachments: 0,
  });
  assert.equal(seed.result, 'added');
  const preview = await owner.call('text_send_preview', { origin: 'conversation', thread: 'pdf-thread', line });
  assert.equal(preview.result, 'eligible');
  const choices = preview.choices as { revision: string; to: string; line: string }[];
  assert.equal(choices[0]?.to, recipient);
  const north = testPdf('north-elevation.pdf', ['North elevation', 'Sheet 1 of 2']);
  const south = testPdf('south-elevation.pdf', ['South elevation', 'Sheet 2 of 2']);
  assert.ok(opensAsPdf(north.bytes), 'the invented north PDF opens');
  assert.ok(opensAsPdf(south.bytes), 'the invented south PDF opens');
  assert.notEqual(north.digest, south.digest);
  const asAttachments = (files: { name: string; data: string; digest: string; size: number }[]) => JSON.stringify(files.map(
    ({ name, data, digest, size }) => ({ name, mime: 'application/pdf', size, digest, data })));
  const phoneCall = async (input: { intent: string; attempt?: string; replay?: boolean; interrupt?: boolean }) => {
    const reply = await install.fetch('/_assembly_sms_phone', {
      method: 'POST', headers: { authorization: `Bearer ${String(paired.token)}`, 'content-type': 'application/json' },
      body: JSON.stringify(input),
    });
    assert.equal(reply.status, 200);
    return await reply.json() as { result: string; attempt?: string };
  };
  const approval = (intent: string, files = [north, south]) => ({
    request_id: `pdf-approval-${intent}`, intent, line, phone, sender_binding: 'assemblysimulator',
    origin: 'conversation', thread: 'pdf-thread', revision: choices[0]!.revision,
    to: recipient, text: 'The plans are attached.', confirm: true,
    attachments: asAttachments(files),
  });

  const approved = approval('pdffirst');
  assert.equal((await device.call('text_send', approved)).result, 'not_allowed');
  assert.equal((await owner.call('text_send', { ...approved, request_id: 'pdf-wrong-mime-01',
    attachments: JSON.stringify([{ ...JSON.parse(asAttachments([north]))[0], mime: 'image/png' }]) })).result, 'attachments_refused');
  assert.equal((await owner.call('text_send', { ...approved, request_id: 'pdf-three-files-1',
    attachments: asAttachments([north, south, north]) })).result, 'attachments_refused');
  assert.equal((await owner.call('text_send', { ...approved, request_id: 'pdf-lying-digest-1',
    attachments: asAttachments([{ ...north, digest: '0'.repeat(64) }]) })).result, 'attachments_refused');
  assert.equal((await owner.call('text_send', { ...approval('pdfotherline'), line: 'otherline' })).result, 'refused');
  const accepted = await owner.call('text_send', approved);
  assert.equal(accepted.result, 'accepted');
  // The same request ID with one changed file is a different approval.
  assert.equal((await owner.call('text_send', { ...approved, attachments: asAttachments([north, { ...south, name: 'changed.pdf' }]) })).result,
    'request_id_reused');

  const picked = await phoneCall({ intent: approved.intent });
  assert.equal(picked.result, 'ok', JSON.stringify(picked));
  const kept = (await db.prepare('SELECT position, name, mime, size, digest, data FROM assembly_sms_files WHERE intent = ? ORDER BY position')
    .bind(approved.intent).all<{ position: number; name: string; mime: string; size: number; digest: string; data: string }>()).results;
  assert.deepEqual(kept.map(({ position, name }) => [position, name]), [[0, north.name], [1, south.name]]);
  for (const [index, row] of kept.entries()) {
    const expected = [north, south][index]!;
    const bytes = Buffer.from(row.data, 'base64url');
    assert.equal(row.mime, 'application/pdf');
    assert.equal(row.size, expected.size);
    assert.equal(row.digest, expected.digest);
    assert.equal(sha256Hex(bytes), expected.digest);
    assert.deepEqual(new Uint8Array(bytes), expected.bytes);
    assert.ok(opensAsPdf(bytes), `${row.name} opens as a PDF`);
  }
  const receipt = await owner.call('text_send_attempt_status', { intent: approved.intent });
  assert.equal(receipt.result, 'found');
  assert.equal((receipt.attempt_status as { state: string }).state, 'sent');
  assert.equal(JSON.stringify(receipt).includes(north.data.slice(0, 40)), false);
  assert.deepEqual((await db.prepare('SELECT payload, job FROM effects_sms_attempts WHERE intent = ? AND (payload IS NOT NULL OR job IS NOT NULL)')
    .bind(approved.intent).all()).results, []);

  const expiring = approval('pdfexpiring');
  assert.equal((await owner.call('text_send', expiring)).result, 'accepted');
  await db.prepare('UPDATE assembly_sms_clock SET elapsed = ?').bind(SMS_PICKUP_WINDOW_MS).run();
  const expired = await owner.call('text_send_status', { intent: expiring.intent });
  assert.equal((expired.approval_closure as { reason: string }).reason, 'elapsed');
  assert.deepEqual(await phoneCall({ intent: expiring.intent }), { result: 'not_found' });

  const durable = approval('pdfdurable');
  assert.equal((await owner.call('text_send', durable)).result, 'accepted');
  await install.changeSetupCode(madeUp('changed-pdf-fixture-code'));
  const reopened = await install.database();
  const afterRestart = await phoneCall({ intent: durable.intent, interrupt: true });
  assert.equal(afterRestart.result, 'receipt_saved');
  assert.ok(afterRestart.attempt);
  assert.equal((await phoneCall({ intent: durable.intent, attempt: afterRestart.attempt, replay: true })).result, 'ok');
  const [savedFiles] = (await reopened.prepare('SELECT COUNT(*) AS n FROM assembly_sms_files WHERE intent = ?')
    .bind(durable.intent).all<{ n: number }>()).results;
  assert.equal(savedFiles!.n, 2);
});

test('the paired phone carries one approved text through the ordinary door operations', async (t) => {
  const install = await startInstall({ testEntry: assemblyEntry });
  t.after(() => install.close());
  const owner = screen(install);
  const password = madeUp('password');
  assert.equal((await owner.call('password_set', { code: install.setupCode, password })).result, 'set');
  const db = await install.database();
  await db.prepare('CREATE TABLE assembly_sms_clock (epoch TEXT NOT NULL, elapsed INTEGER NOT NULL) STRICT').run();
  await db.prepare("INSERT INTO assembly_sms_clock VALUES ('joinedepoch', 0)").run();
  const started = await owner.call('capture_pair_start', { name: 'Joined phone', kind: 'phone' });
  assert.equal(started.result, 'pair_this');
  const { answer: paired } = await post(install, 'capture_pair_finish', { code: started.code });
  assert.equal(paired.result, 'paired');
  const line = String(paired.line);
  const [{ device: phone }] = (await db.prepare('SELECT device FROM sources_lines WHERE id = ?').bind(line).all<{ device: string }>()).results as [{ device: string }];
  const device = screen(install, String(paired.token));
  const happened_at = new Date(Date.now() - 1_000).toISOString();
  assert.equal((await device.call('text_add', {
    line, provider_id: 'joined-source-01', thread: 'joined-thread', via: 'sms', direction: 'in',
    happened_at, with: recipient, sender: recipient, words: 'Send the joined plans?', attachments: 0,
  })).result, 'added');
  const preview = await owner.call('text_send_preview', { origin: 'conversation', thread: 'joined-thread', line });
  assert.equal(preview.result, 'eligible');
  const choices = preview.choices as { revision: string; to: string; line: string }[];
  const north = testPdf('joined-north.pdf', ['Joined north', 'Sheet 1']);
  const south = testPdf('joined-south.pdf', ['Joined south', 'Sheet 2']);
  const asAttachments = (files: { name: string; data: string; digest: string; size: number }[]) => JSON.stringify(files.map(
    ({ name, data, digest, size }) => ({ name, mime: 'application/pdf', size, digest, data })));
  const approved = {
    request_id: 'joined-approval-1', intent: 'joinedintent', line, phone, sender_binding: 'assemblysimulator',
    origin: 'conversation', thread: 'joined-thread', revision: choices[0]!.revision, to: recipient,
    text: 'The joined plans are attached.', confirm: true, attachments: asAttachments([north, south]),
  };
  assert.equal((await device.call('text_send', approved)).result, 'not_allowed');
  assert.equal((await owner.call('text_send', approved)).result, 'accepted');

  const pending = await device.call('text_send_pending', {});
  assert.equal(pending.result, 'listed');
  const job = (pending.jobs as { intent: string; attempt: string; accepted_at: string }[]).find(({ intent }) => intent === 'joinedintent');
  assert.ok(job, JSON.stringify(pending));
  assert.equal(job.accepted_at.length > 0, true);

  // Another paired phone cannot take over this phone's job.
  const otherStarted = await owner.call('capture_pair_start', { name: 'Other phone', kind: 'phone' });
  const { answer: otherPaired } = await post(install, 'capture_pair_finish', { code: otherStarted.code });
  const otherDevice = screen(install, String(otherPaired.token));
  assert.equal((await otherDevice.call('text_send_reserve', { intent: job.intent, attempt: job.attempt, request_id: 'other-reserve-1' })).result, 'refused');

  const reserved = await device.call('text_send_reserve', { intent: job.intent, attempt: job.attempt, request_id: 'joined-reserve-1' });
  assert.equal(reserved.result, 'reserved', JSON.stringify(reserved));
  assert.deepEqual(await device.call('text_send_reserve', { intent: job.intent, attempt: job.attempt, request_id: 'joined-reserve-1' }), reserved);
  assert.equal((await otherDevice.call('text_send_read', { intent: job.intent, attempt: job.attempt })).result, 'refused');

  const read = await device.call('text_send_read', { intent: job.intent, attempt: job.attempt });
  assert.equal(read.result, 'read', JSON.stringify(read).slice(0, 200));
  const saved = read.job as SmsReservedJob;
  assert.equal(isSmsReservedJob(saved), true);
  const carried = saved.parts.filter((part) => typeof part !== 'string') as SmsFile[];
  assert.deepEqual(carried.map(({ name }) => name), [north.name, south.name]);
  for (const [index, file] of carried.entries()) {
    const expected = [north, south][index]!;
    const bytes = Buffer.from(file.data, 'base64url');
    assert.equal(sha256Hex(bytes), expected.digest);
    assert.deepEqual(new Uint8Array(bytes), expected.bytes);
    assert.ok(opensAsPdf(bytes));
  }

  const ack = await acknowledgeSmsJob(saved);
  assert.ok(ack);
  assert.equal((await device.call('text_send_ack', { intent: job.intent, attempt: job.attempt, digest: ack.digest,
    request_id: 'joined-ack-1' })).result, 'adopted');
  assert.equal((await device.call('text_send_ack', { intent: job.intent, attempt: job.attempt, digest: 'f'.repeat(64),
    request_id: 'joined-ack-wrong-1' })).result, 'refused');

  assert.equal((await device.call('text_send_claim', { intent: job.intent, attempt: job.attempt, request_id: 'joined-claim-1' })).result, 'claimed');
  assert.equal((await device.call('text_send_handoff', { intent: job.intent, attempt: job.attempt, request_id: 'joined-handoff-1' })).result, 'handed_off');
  // The one handoff is gone: a second ask is refused, so the phone never sends twice.
  assert.equal((await device.call('text_send_handoff', { intent: job.intent, attempt: job.attempt, request_id: 'joined-handoff-2' })).result, 'refused');

  const receipt = { intent: job.intent, line, attempt: job.attempt, phone,
    parts: saved.parts.map((_, index) => ({ index, send: 'sent', delivery: false })) };
  const settled = await device.call('text_send_settle', { intent: job.intent, attempt: job.attempt,
    evidence: JSON.stringify(receipt), request_id: 'joined-settle-1' });
  assert.equal(settled.result, 'settled', JSON.stringify(settled));
  assert.equal(settled.state, 'sent');
  assert.deepEqual(await device.call('text_send_settle', { intent: job.intent, attempt: job.attempt,
    evidence: JSON.stringify(receipt), request_id: 'joined-settle-1' }), settled);

  const status = await owner.call('text_send_status', { intent: job.intent });
  assert.equal((status.status as { state: string }).state, 'sent');
  const attempt = await owner.call('text_send_attempt_status', { intent: job.intent, attempt: job.attempt });
  assert.equal(attempt.result, 'found');
  assert.equal((await device.call('text_send_disposition', { intent: job.intent, attempt: job.attempt })).result, 'retired');

  // A door switched off stops the phone before any outbox work.
  assert.equal((await owner.call('capture_set', { device: phone, texts: false })).result, 'changed');
  assert.equal((await device.call('text_send_pending', {})).result, 'door_off');

  // A broken timing proof cannot reserve a fresh approval.
  assert.equal((await owner.call('capture_set', { device: phone, texts: true })).result, 'changed');
  const expiring = { ...approved, request_id: 'joined-approval-2', intent: 'joinedintent2' };
  assert.equal((await owner.call('text_send', expiring)).result, 'accepted');
  const next = (await device.call('text_send_pending', {})).jobs as { intent: string; attempt: string }[];
  const expiringJob = next.find(({ intent }) => intent === 'joinedintent2');
  assert.ok(expiringJob);
  await db.prepare("UPDATE assembly_sms_clock SET epoch = 'replacedjoinedepoch', elapsed = 0").run();
  assert.notEqual((await device.call('text_send_reserve', { intent: expiringJob.intent, attempt: expiringJob.attempt,
    request_id: 'joined-reserve-2' })).result, 'reserved');
});

test('a named agent proposes one exact text and only the owner decides it', async (t) => {
  const install = await startInstall({ testEntry: assemblyEntry });
  t.after(() => install.close());
  const owner = screen(install);
  const password = madeUp('password');
  assert.equal((await owner.call('password_set', { code: install.setupCode, password })).result, 'set');
  const db = await install.database();
  await db.prepare('CREATE TABLE assembly_sms_clock (epoch TEXT NOT NULL, elapsed INTEGER NOT NULL) STRICT').run();
  await db.prepare("INSERT INTO assembly_sms_clock VALUES ('actionepoch', 0)").run();
  const started = await owner.call('capture_pair_start', { name: 'Action phone', kind: 'phone' });
  assert.equal(started.result, 'pair_this');
  const { answer: paired } = await post(install, 'capture_pair_finish', { code: started.code });
  assert.equal(paired.result, 'paired');
  const line = String(paired.line);
  const device = screen(install, String(paired.token));
  const [{ device: phone }] = (await db.prepare('SELECT device FROM sources_lines WHERE id = ?').bind(line).all<{ device: string }>()).results as [{ device: string }];
  const happened_at = new Date(Date.now() - 1_000).toISOString();
  assert.equal((await device.call('text_add', {
    line, provider_id: 'action-source-01', thread: 'action-thread', via: 'sms', direction: 'in',
    happened_at, with: recipient, sender: recipient, words: 'Any update?', attachments: 0,
  })).result, 'added');

  const created = await owner.call('agent_create', { name: 'Fictional text preparer', level: 'prepare' });
  assert.equal(created.result, 'created');
  const agentToken = String(created.token);
  const agentId = String((created.agent as { id: string }).id);
  const agent = screen(install, agentToken);
  const mcp = await agentConnection(install, agentToken);

  // The agent proposes exactly; nothing is sent and no outbox row exists yet.
  const prepared = await mcp.call('text_action_prepare', { origin: 'conversation', line, thread: 'action-thread', text: 'On my way.' });
  assert.equal(prepared.result, 'prepared', JSON.stringify(prepared));
  const action = String(prepared.action);
  const digest = String(prepared.digest);
  assert.deepEqual((await db.prepare('SELECT COUNT(*) AS n FROM effects_sms_outbox').all()).results, [{ n: 0 }]);
  // An agent can neither decide nor see another agent's proposal.
  assert.equal((await agent.call('text_action_decide', { action, digest, decision: 'approve' })).result, 'not_allowed');
  assert.equal((await agent.call('text_action_get', { action })).result, 'action');
  const other = await owner.call('agent_create', { name: 'Other text preparer', level: 'prepare' });
  const otherWay = screen(install, String(other.token));
  assert.equal((await otherWay.call('text_action_get', { action })).result, 'unknown_action');

  // The owner reads the exact proposal and decides on the shown digest only.
  const shown = await owner.call('text_action_get', { action });
  assert.equal(shown.result, 'action');
  assert.equal(shown.text, 'On my way.');
  assert.equal(shown.to, recipient);
  assert.equal(shown.line, line);
  assert.equal(shown.by, 'Fictional text preparer');
  assert.equal(((await owner.call('text_action_list', {})).actions as unknown[]).length, 1);
  assert.equal((await owner.call('text_action_decide', { action, digest: 'f'.repeat(64), decision: 'approve' })).result, 'changed_since');
  const decided = await owner.call('text_action_decide', { action, digest, decision: 'approve', request_id: 'decide-once-1' });
  assert.equal(decided.result, 'accepted', JSON.stringify(decided));
  const status = decided.status as { intent: string; state: string };
  assert.equal(status.state, 'queued');
  // A second decision neither changes the first nor queues a second text.
  assert.equal((await owner.call('text_action_decide', { action, digest, decision: 'approve', request_id: 'decide-twice-1' })).result, 'already_decided');
  assert.deepEqual(await owner.call('text_action_decide', { action, digest, decision: 'approve', request_id: 'decide-once-1' }), decided);
  assert.deepEqual((await db.prepare('SELECT COUNT(*) AS n FROM effects_sms_outbox').all()).results, [{ n: 1 }]);
  assert.deepEqual((await db.prepare('SELECT submitted_intent FROM effects_text_actions WHERE id = ?').bind(action).all()).results,
    [{ submitted_intent: status.intent }]);
  // The phone carries the decided text.
  const pending = await device.call('text_send_pending', {});
  assert.ok((pending.jobs as { intent: string }[]).some(({ intent }) => intent === status.intent));

  // A proposal made from a call keeps that exact origin.
  assert.equal((await owner.call('capture_set', { device: phone, calls: true })).result, 'changed');
  const addedCall = await device.call('call_add', { line, provider_id: 'action-call-01', happened_at,
    direction: 'in', with: recipient, number: recipient });
  assert.equal(addedCall.result, 'added', JSON.stringify(addedCall));
  const afterCall = await mcp.call('text_action_prepare', { origin: 'call', call: String(addedCall.message), text: 'After the call.' });
  assert.equal(afterCall.result, 'prepared', JSON.stringify(afterCall));
  const callShown = await owner.call('text_action_get', { action: String(afterCall.action) });
  assert.equal(callShown.origin, 'call');
  assert.equal((await owner.call('text_action_decide', { action: String(afterCall.action), digest: String(afterCall.digest), decision: 'deny' })).result, 'denied');

  // A denial is recorded on the exact proposal and sends nothing.
  const second = await mcp.call('text_action_prepare', { origin: 'conversation', line, thread: 'action-thread', text: 'A different idea.' });
  assert.equal(second.result, 'prepared');
  assert.equal((await owner.call('text_action_decide', { action: String(second.action), digest: String(second.digest), decision: 'deny' })).result, 'denied');
  assert.deepEqual((await db.prepare('SELECT COUNT(*) AS n FROM effects_sms_outbox').all()).results, [{ n: 1 }]);

  // The owner may propose too, and an expired proposal cannot be decided.
  const own = await owner.call('text_action_prepare', { origin: 'conversation', line, thread: 'action-thread', text: 'From the owner.' });
  assert.equal(own.result, 'prepared');
  await db.prepare("UPDATE effects_text_actions SET expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?").bind(String(own.action)).run();
  assert.equal((await owner.call('text_action_decide', { action: String(own.action), digest: String(own.digest), decision: 'approve' })).result, 'unknown_action');
  // It survives a restart as a record, and the decided first action is still decided.
  await install.changeSetupCode(madeUp('action-changed-code'));
  const reopened = await install.database();
  assert.deepEqual((await reopened.prepare('SELECT decision FROM effects_text_actions WHERE id = ?').bind(action).all()).results,
    [{ decision: 'approved' }]);
  assert.equal((await owner.call('text_action_decide', { action, digest, decision: 'approve', request_id: 'decide-restart-1' })).result, 'already_decided');
});
