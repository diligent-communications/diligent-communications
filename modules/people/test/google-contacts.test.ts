import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { CALENDAR_SCOPES, SCOPES } from '../../connections/src/connections.ts';
import { CONTACTS_SCOPES } from '../../connections/src/google-contacts.ts';
import { MARKS, PRETEND_ACCOUNTS, pretendAllow, pretendSetup } from '../../connections/test/helpers/pretend-google.ts';
import { madeUp, startInstall } from '../../host/test/helpers/local-install.ts';
import type { Install } from '../../host/test/helpers/local-install.ts';
import { agentConnection, commandLine, post, screen } from '../../host/test/helpers/ways.ts';
import type { Screen } from '../../host/test/helpers/ways.ts';
import type { ListedSuggestion } from '../src/contact-suggestions.ts';

let install: Install;
let owner: Screen;
let anotherSession: Screen;
const password = madeUp('contacts-password');
const setup = pretendSetup('contactsetup');
const startInput = { grant: 'contacts', ...setup };

before(async () => {
  install = await startInstall({ pretendGoogle: true, testEntry: 'modules/host/test/helpers/contacts-entry.ts' });
  owner = screen(install);
  anotherSession = screen(install);
  assert.equal((await owner.call('password_set', { code: install.setupCode, password })).result, 'set');
  assert.equal((await anotherSession.call('sign_in', { password })).result, 'signed_in');
});
after(async () => { await install?.close(); });

async function rows(table: string) {
  const db = await install.database();
  return (await db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()).results;
}

async function mode(value: string) {
  return (await install.fetch(`/__test/contacts?mode=${value}`, { method: 'POST' })).json() as Promise<{ reads: number }>;
}

async function start(input: Record<string, unknown> = startInput) {
  const answer = await owner.call('account_connect_start', input);
  assert.equal(answer.result, 'open_this', answer.description);
  return new URL(String(answer.address));
}

async function finish(page: URL, choice: Parameters<typeof pretendAllow>[1] = { as: PRETEND_ACCOUNTS.work }) {
  const url = new URL(page.searchParams.get('redirect_uri')!);
  url.search = new URLSearchParams(pretendAllow(page.href, choice)).toString();
  const response = await install.fetch(url.pathname + url.search);
  assert.equal(response.status, 303);
  return response.headers.get('location');
}

async function list() {
  return (await owner.call('contact_suggestion_list')).suggestions as ListedSuggestion[];
}

test('Contacts requests and keeps only its own verified grant, with owner-only operations and a single-use OAuth return', async () => {
  const mail = await start({ label: 'Fixture mailbox', ...pretendSetup('mailsetup') });
  assert.equal(mail.searchParams.get('scope'), SCOPES.join(' '));
  assert.equal(await finish(mail), '/#/accounts?returned=connected');
  const [mailbox] = (await owner.call('account_list')).accounts as { id: string }[];
  const calendar = await start({ account: mailbox!.id, grant: 'calendar' });
  assert.equal(calendar.searchParams.get('scope'), CALENDAR_SCOPES.join(' '));
  assert.equal(await finish(calendar), '/#/accounts?returned=connected');
  const mailBefore = await rows('connections_accounts');
  const calendarBefore = await rows('connections_calendar');

  const agent = await owner.call('agent_create', { name: 'Fixture agent', level: 'prepare' });
  const mcp = await agentConnection(install, String(agent.token));
  const pairing = await owner.call('capture_pair_start', { name: 'Fixture phone', kind: 'phone' });
  const { answer: phone } = await post(install, 'capture_pair_finish', { code: pairing.code });
  try {
    for (const [operation, input] of [
      ['account_connect_start', startInput], ['contacts_status', {}], ['contacts_preview', {}],
      ['contacts_stage', { preview: 'made-up-ticket' }], ['contacts_disconnect', {}],
    ] as const) {
      assert.equal((await post(install, operation, input)).answer.result, 'not_signed_in');
      assert.equal((await post(install, operation, input, { authorization: `Bearer ${phone.token}` })).answer.result, 'not_allowed');
      assert.equal((await mcp.call(operation, input)).result, 'not_allowed');
    }
  } finally {
    await mcp.close();
  }
  assert.equal((await owner.call('contacts_status')).result, 'not_granted');
  assert.equal((await owner.call('contacts_preview')).result, 'not_granted');
  assert.equal((await mode('normal')).reads, 0);
  const wrong = await start();
  assert.equal(wrong.searchParams.get('scope'), CONTACTS_SCOPES.join(' '));
  assert.equal(wrong.searchParams.get('include_granted_scopes'), 'false');
  assert.equal(new URL(wrong.searchParams.get('redirect_uri')!).pathname, '/connect/google/contacts');
  assert.equal(await finish(wrong, { as: PRETEND_ACCOUNTS.work, grant: `${CONTACTS_SCOPES.join(' ')} https://www.googleapis.com/auth/contacts` }), '/#/settings?part=people&contacts=refused');
  assert.equal(await finish(await start(), { as: PRETEND_ACCOUNTS.work, nonce: 'wrong' }), '/#/settings?part=people&contacts=refused');
  const superseded = await start();
  const valid = await start();
  assert.equal(await finish(superseded), '/#/settings?part=people&contacts=refused');
  const wrongPath = await post(install, 'account_connect_finish', pretendAllow(valid.href, { as: PRETEND_ACCOUNTS.work }));
  assert.equal(wrongPath.answer.result, 'refused');
  assert.equal(await finish(valid), '/#/settings?part=people&contacts=connected');
  assert.equal(await finish(valid), '/#/settings?part=people&contacts=refused');
  assert.equal((await owner.call('contacts_status')).result, 'contacts_ready');
  const [grant] = await rows('connections_contacts');
  const stored = JSON.stringify(grant);
  assert.match(stored, /"sign_in":"v1\./);
  for (const privateValue of [setup.client_secret, ...Object.values(MARKS), PRETEND_ACCOUNTS.work]) {
    assert.ok(!stored.includes(privateValue));
  }
  assert.deepEqual(await rows('connections_accounts'), mailBefore);
  assert.deepEqual(await rows('connections_calendar'), calendarBefore);
});

test('preview, paging, explicit staging and decisions preserve original People records', async () => {
  const add = async (name: string, reach: string) => {
    const result = await owner.call('person_add', { name });
    assert.equal(result.result, 'added');
    const { id } = result.person as { id: string };
    assert.equal((await owner.call('person_reach_add', { person: id, value: reach })).result, 'added');
    return id;
  };
  const original = await add('Fixture Original Person', '+1 360 555 0151');
  const holderOne = await add('Fixture Shared One', 'shared.fixture@example.com');
  const holderTwo = await add('Fixture Shared Two', 'shared.fixture@example.com');
  const peopleBefore = await rows('people');
  const reachBefore = await rows('people_reach');
  const linksBefore = await rows('links');
  const first = await owner.call('contacts_preview');
  assert.equal(first.result, 'contacts_preview');
  assert.deepEqual((first.contacts as { match: string; holders: { id: string }[] }[]).map((item) => [item.match, item.holders.map((one) => one.id).sort()]), [
    ['exact', [original]], ['ambiguous', [holderOne, holderTwo].sort()], ['unmatched', []],
  ]);
  assert.equal(first.skipped, 1);
  assert.equal(first.partial, false);
  assert.equal((await list()).length, 0);
  assert.equal((await rows('people_google_contact_revisions')).length, 0);
  assert.equal((await anotherSession.call('contacts_stage', { preview: first.preview })).result, 'page_expired');
  assert.equal((await owner.call('contacts_stage', { preview: first.next })).result, 'page_expired');
  await mode('page_failure');
  assert.equal((await owner.call('contacts_preview', { next: first.next })).result, 'not_reachable');
  assert.equal((await list()).length, 0);
  await mode('broken_cursor');
  const next = await owner.call('contacts_preview', { next: first.next });
  assert.equal(next.result, 'contacts_preview');
  assert.equal(next.partial, true);
  assert.equal(next.next, null);
  assert.equal((next.contacts as { name: string }[])[0]?.name, 'Fixture Second Page');
  await mode('changed');
  assert.equal((await owner.call('contacts_stage', { preview: first.preview })).result, 'page_changed');
  assert.equal((await list()).length, 0);
  await mode('normal');
  assert.equal((await owner.call('contacts_stage', { preview: first.preview })).staged, 3);
  assert.equal((await owner.call('contacts_stage', { preview: first.preview })).staged, 0);
  const waiting = await list();
  assert.equal(waiting.length, 3);
  assert.ok(waiting.every((one) => one.made_by === 'diligent'));
  assert.deepEqual(await rows('people'), peopleBefore);
  assert.deepEqual(await rows('people_reach'), reachBefore);
  assert.deepEqual(await rows('links'), linksBefore);

  await mode('changed');
  const changed = await owner.call('contacts_preview');
  assert.equal((changed.contacts as { disposition: string }[])[0]?.disposition, 'earlier_pending');
  const exact = waiting.find((one) => one.name === 'Fixture New Name')!.id;
  const shared = waiting.find((one) => one.name === 'Fixture Shared Address')!.id;
  assert.equal((await owner.call('contact_suggestion_accept', { suggestion: exact, to: 'new_person' })).result, 'number_taken');
  assert.equal((await owner.call('contact_suggestion_accept', { suggestion: exact, to: 'person', person: original })).result, 'accepted');
  assert.equal((await owner.call('contact_suggestion_dismiss', { suggestion: shared })).result, 'dismissed');
  assert.deepEqual(await rows('people'), peopleBefore);
  assert.deepEqual((await rows('people_reach')).slice(0, reachBefore.length), reachBefore);
  assert.deepEqual(await rows('links'), linksBefore);

  await mode('normal');
  const again = await owner.call('contacts_preview');
  assert.equal(again.preview, null);
  assert.deepEqual((again.contacts as { disposition: string }[]).map((item) => item.disposition), ['accepted', 'dismissed', 'pending']);
  const decisions = JSON.stringify((await rows('people_suggestions') as { state: string }[]).filter((one) => one.state !== 'pending'));
  assert.doesNotMatch(decisions, /Fixture New Name|Fixture Shared Address|shared\.fixture@example\.com|360 555-0151/);
  const history = JSON.stringify(await rows('people_google_contact_revisions'));
  assert.doesNotMatch(history, /example\.com|people\/fixture|Fixture/);
  assert.doesNotMatch(JSON.stringify(await rows('operations_requests')), /fixture@example\.com|Fixture New Name/);

  const cli = commandLine(install);
  assert.equal((await cli.call('sign_in', { password })).result, 'signed_in');
  await mode('changed');
  const newer = await cli.call('contacts_preview');
  assert.equal((newer.contacts as { disposition: string }[])[0]?.disposition, 'available');
  assert.equal((await cli.call('contacts_stage', { preview: newer.preview })).staged, 1);
  assert.equal((await list()).length, 2);
});

test('failed provider reads never stage; revocation and local disconnect are fenced from earlier previews and consent', async () => {
  await mode('normal');
  const first = await owner.call('contacts_preview');
  assert.equal(first.result, 'contacts_preview');
  const second = await owner.call('contacts_preview', { next: first.next });
  assert.equal(second.result, 'contacts_preview');
  for (const [failure, expected] of [['forbidden', 'access_refused'], ['redirect', 'not_reachable'], ['too_large', 'malformed_page']] as const) {
    await mode(failure);
    assert.equal((await owner.call('contacts_stage', { preview: second.preview })).result, expected);
    assert.equal((await owner.call('contacts_status')).result, 'contacts_ready');
  }
  const readCount = (await mode('revoked')).reads;
  assert.equal((await owner.call('contacts_stage', { preview: second.preview })).result, 'not_granted');
  assert.equal((await owner.call('contacts_status')).result, 'not_granted');
  assert.equal((await mode('normal')).reads, readCount);
  assert.equal((await rows('people_google_contact_revisions')).length, 4);
  assert.equal(await finish(await start()), '/#/settings?part=people&contacts=connected');
  const connectedAgain = await owner.call('contacts_preview');
  assert.equal((connectedAgain.contacts as { disposition: string }[])[0]?.disposition, 'accepted');
  assert.equal((await owner.call('contacts_stage', { preview: second.preview })).result, 'not_granted');
  await mode('broadened');
  assert.equal((await owner.call('contacts_preview')).result, 'not_granted');
  await mode('normal');
  const pending = await start();
  assert.equal((await owner.call('contacts_disconnect')).result, 'contacts_disconnected');
  assert.equal(await finish(pending), '/#/settings?part=people&contacts=refused');
  assert.equal((await owner.call('contacts_status')).result, 'not_granted');
  assert.equal((await list()).length, 2);
  assert.equal((await rows('connections_accounts')).length, 1);
  assert.equal((await rows('connections_calendar')).length, 1);
});

test('later pages carry forward the total, distinguish terminal pages and refuse malformed successes', async () => {
  assert.equal(await finish(await start()), '/#/settings?part=people&contacts=connected');
  for (const value of ['empty', 'empty_omitted']) {
    await mode(value);
    const empty = await owner.call('contacts_preview');
    assert.equal(empty.result, 'contacts_preview');
    assert.deepEqual({ contacts: empty.contacts, partial: empty.partial, next: empty.next, preview: empty.preview },
      { contacts: [], partial: false, next: null, preview: null });
  }
  for (const value of ['unrecognized', 'invalid_json', 'invalid_utf8', 'invalid_total', 'invalid_rows']) {
    await mode(value);
    assert.equal((await owner.call('contacts_preview')).result, 'malformed_page');
  }
  for (const [value, partial, count] of [['missing_later_cursor', true, 1], ['normal', false, 1], ['empty_terminal', false, 0]] as const) {
    await mode(value);
    const first = await owner.call('contacts_preview');
    assert.ok(first.next);
    const last = await owner.call('contacts_preview', { next: first.next });
    assert.equal(last.result, 'contacts_preview');
    assert.equal(last.partial, partial);
    assert.equal(last.next, null);
    assert.equal((last.contacts as unknown[]).length, count);
  }
});

test('malformed token renewals stop before any People request and retain the grant', async () => {
  await mode('normal');
  const first = await owner.call('contacts_preview');
  const second = await owner.call('contacts_preview', { next: first.next });
  const saved = await rows('connections_contacts');
  for (const value of ['missing_type', 'wrong_type', 'missing_lifetime', 'expired_token', 'invalid_lifetime', 'invalid_token']) {
    const counts = await mode(value);
    assert.equal((await owner.call('contacts_preview')).result, 'not_reachable', value);
    assert.equal((await owner.call('contacts_stage', { preview: second.preview })).result, 'not_reachable', value);
    assert.equal((await mode(value)).reads, counts.reads, value);
    assert.deepEqual(await rows('connections_contacts'), saved);
  }
  await mode('normal');
  assert.equal((await owner.call('contacts_preview')).result, 'contacts_preview');
});

test('creating a Person from Google keeps their approved details on the Person and out of the replay receipt', async () => {
  const name = 'Fixture New Person';
  const address = 'new-person.fixture@example.com';
  const suggestion = (await list()).find((one) => one.name === name)!;
  const input = { suggestion: suggestion.id, to: 'new_person', request_id: 'accept-google-new-person' };
  const accepted = await owner.call('contact_suggestion_accept', input);
  assert.equal(accepted.result, 'accepted');
  const { id } = accepted.person as { id: string };
  assert.deepEqual(accepted.person, { id, confirmed: 'yes' });
  assert.equal(accepted.description, 'A new person was added, with 1 new way to reach them.');
  assert.deepEqual(await owner.call('contact_suggestion_accept', input), accepted);
  assert.deepEqual((await owner.call('person_get', { person: id })).person, { id, name, confirmed: 'yes' });
  const methods = (await rows('people_reach') as { person: string; id: string; shown: string }[]).filter((row) => row.person === id);
  assert.deepEqual(methods.map((row) => row.shown), [address]);
  assert.deepEqual(accepted.added, methods.map((row) => row.id));
  assert.equal((await rows('people') as { name: string }[]).filter((row) => row.name === name).length, 1);
  const receipts = (await rows('operations_requests') as { request_id: string; answer: string }[])
    .filter((row) => row.request_id === input.request_id);
  assert.deepEqual(receipts.map((row) => JSON.parse(row.answer)), [accepted]);
  assert.ok(!receipts[0]!.answer.includes(name));
  assert.ok(!receipts[0]!.answer.includes(address));
  assert.ok(!(await list()).some((one) => one.id === suggestion.id));
});
