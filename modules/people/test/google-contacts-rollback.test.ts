import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { symlinkSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import type { Account } from '../../../contracts/account.ts';
import { loadMadeUpBrief } from '../../brief/test/helpers/made-up.ts';
import { connect } from '../../connections/test/helpers/connect.ts';
import { PRETEND_ACCOUNTS, pretendAllow, pretendSetup } from '../../connections/test/helpers/pretend-google.ts';
import { madeUp, newFolder, REPOSITORY, startInstall } from '../../host/test/helpers/local-install.ts';
import type { Install } from '../../host/test/helpers/local-install.ts';
import { screen } from '../../host/test/helpers/ways.ts';
import type { Screen } from '../../host/test/helpers/ways.ts';
import type { ListedSuggestion } from '../src/contact-suggestions.ts';

const directoryWorker = { commit: 'd8ccb7d99d792b3a1cd3a919fbb93a51ada1508b', tree: 'ca8022481b03e0bd72953a2a3198a7093b584694' };
const historicalWorker = { commit: '41e51425ef6f4f07e1a8e9010c5cc1c35afc2e36', tree: '85602d88341ae76ed83548a114e062b3deb3be18' };
const previousWorkers = [
  { commit: 'ae907cd3668641d308250d9cdcec40633e69685b', tree: '78d87f02c81cc22be47d1bdc1525c24b33501aec' },
  { commit: 'f9ee34b9016694d8f49342c35026d2b54c755fd8', tree: '7a9ddec74a51c6460ad81d85c58f94af22248140' },
  directoryWorker,
] as const;
const currentWorker = 'modules/host/test/helpers/contacts-entry.ts';
const entry = 'modules/host/src/worker.ts';
const recordedCalendarEntry = 'modules/host/test/helpers/calendar-entry.ts';
const gitOptions = { cwd: REPOSITORY, env: { ...process.env, GIT_NO_LAZY_FETCH: '1' }, encoding: 'utf8' } as const;
const existingTables = [
  'connections_accounts', 'connections_calendar', 'effects_calendar_proposals', 'effects_calendar_claims',
  'effects_send_claims', 'people_suggestions', 'people', 'people_reach', 'people_suggestion_reach',
  'operations_requests', 'store_upgrades',
];
const contactsTables = ['connections_contacts', 'people_google_contact_revisions'];

function extractWorker({ commit, tree }: { commit: string; tree: string }, lock: string): string {
  assert.equal(execFileSync('git', ['show', '-s', '--format=%H %T', commit], gitOptions).trim(), `${commit} ${tree}`);
  assert.equal(execFileSync('git', ['rev-parse', `${commit}:package-lock.json`], gitOptions).trim(), lock, 'the archived Worker uses the installed dependency lock');
  const folder = newFolder('previous-contacts-worker');
  const archive = path.join(folder, 'source.tar');
  execFileSync('git', ['archive', '--format=tar', `--output=${archive}`, commit, 'modules', 'contracts', 'package.json'], gitOptions);
  execFileSync('tar', ['-xf', archive, '-C', folder]);
  return folder;
}

async function snapshot(install: Install, tables = [...existingTables, ...contactsTables]) {
  const db = await install.database();
  return Object.fromEntries(await Promise.all(tables.map(async (table) =>
    [table, (await db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()).results] as const)));
}

async function connectContacts(install: Install, owner: Screen) {
  const start = await owner.call('account_connect_start', { grant: 'contacts', ...pretendSetup('rollback') });
  assert.equal(start.result, 'open_this');
  const page = new URL(String(start.address));
  const callback = new URL(page.searchParams.get('redirect_uri')!);
  callback.search = new URLSearchParams(pretendAllow(page.href, { as: PRETEND_ACCOUNTS.work })).toString();
  assert.equal((await install.fetch(callback.pathname + callback.search)).headers.get('location'), '/#/settings?part=people&contacts=connected');
}

test('a populated recorded Worker upgrades, earlier Workers hold Google decisions, and the successor resumes them', async (t) => {
  if (previousWorkers.some(({ commit }) => spawnSync('git', ['cat-file', '-e', `${commit}^{commit}`], gitOptions).status !== 0)) {
    assert.equal(execFileSync('git', ['rev-parse', '--is-shallow-repository'], gitOptions).trim(), 'true');
    t.skip('The pinned pre-Contacts commits are absent from this shallow checkout.');
    return;
  }
  const lock = execFileSync('git', ['rev-parse', 'HEAD:package-lock.json'], gitOptions).trim();
  const versions = previousWorkers.map((pin) => ({ ...pin, folder: extractWorker(pin, lock) }));
  // Both archived sources have the same dependency lock as this checkout.
  // Use those installed packages without installing into either snapshot.
  const dependencyLinks: string[] = [];
  let install: Install | undefined;
  try {
    for (const { folder } of versions) {
      const link = path.join(folder, 'node_modules');
      symlinkSync(path.join(REPOSITORY, 'node_modules'), link, 'junction');
      dependencyLinks.push(link);
    }
    // The archived fixture runs the recorded Worker's real door with its own
    // pretend Google and Calendar so the old install can acquire both grants.
    install = await startInstall({ pretendGoogle: true, testEntry: path.join(versions[0]!.folder, recordedCalendarEntry) });
    const owner = screen(install);
    assert.equal((await owner.call('password_set', { code: install.setupCode, password: madeUp('password') })).result, 'set');
    const mail = await connect(install, owner, { label: 'Fixture mailbox', ...pretendSetup('rollback-mail') }, PRETEND_ACCOUNTS.work);
    assert.equal(mail.location, '/#/accounts?returned=connected');
    const [account] = (await owner.call('account_list')).accounts as Account[];
    const calendar = await connect(install, owner, { grant: 'calendar', account: account!.id }, PRETEND_ACCOUNTS.work);
    assert.equal(calendar.location, '/#/accounts?returned=connected');
    const accounts = await owner.call('account_list');
    assert.equal((accounts.accounts as Account[])[0]?.can_calendar, true);
    assert.equal((await owner.call('mail_labels', { account: account!.id })).result, 'labels');
    const brief = await loadMadeUpBrief(await install.database(), 'you', new Date(), (person, at) => ({
      sql: 'INSERT INTO people (id, name, confirmed, made_at) VALUES (?, ?, ?, ?)',
      values: [person.id, person.name, person.confirmed, at.toISOString()],
    }));
    const plan = {
      matter: Object.values(brief.matters)[0]!, account: account!.id, calendar: 'primary', title: 'Fixture meeting',
      start: '2027-12-09T09:00', end: '2027-12-09T10:00', time_zone: 'America/Los_Angeles', request_id: 'prior-event-proposal',
    };
    const proposed = await owner.call('event_propose', plan);
    assert.equal(proposed.result, 'proposed');
    const event = await owner.call('event_get', { proposal: proposed.proposal });

    const priorPerson = { name: 'Fixture Existing Person', request_id: 'prior-person-add' };
    const existing = await owner.call('person_add', priorPerson);
    assert.equal(existing.result, 'added');
    const existingId = (existing.person as { id: string }).id;
    assert.equal((await owner.call('person_reach_add', { person: existingId, value: 'original-person@example.com' })).result, 'added');
    const ordinary = await owner.call('contact_suggest_in', { name: 'Fixture Before Upgrade', reach: 'before-upgrade@example.com' });
    assert.equal(ordinary.result, 'suggested');
    const preUpgrade = await snapshot(install, existingTables);
    const beforeTables = (await (await install.database()).prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()).results;
    for (const table of contactsTables) assert.ok(!beforeTables.some((row) => (row as { name: string }).name === table));

    await install.changeWorker(currentWorker, { useTestSignIn: true });
    assert.deepEqual(await owner.call('account_list'), accounts);
    const migrated = await snapshot(install);
    for (const table of existingTables.filter((name) => name !== 'store_upgrades')) {
      assert.deepEqual(migrated[table], preUpgrade[table], table);
    }
    for (const table of contactsTables) assert.deepEqual(migrated[table], []);
    assert.deepEqual(migrated.store_upgrades!.slice(0, preUpgrade.store_upgrades!.length), preUpgrade.store_upgrades);
    assert.deepEqual(
      (migrated.store_upgrades!.slice(preUpgrade.store_upgrades!.length) as { part: string; step: number }[])
        .filter(({ part }) => ['operations', 'people', 'connections'].includes(part))
        .map(({ part, step }) => [part, step]),
      [['operations', 3], ['people', 4], ['people', 5], ['people', 6], ['connections', 5]],
    );
    assert.equal((await owner.call('mail_labels', { account: account!.id })).result, 'labels');
    assert.deepEqual(await owner.call('event_get', { proposal: proposed.proposal }), event);
    assert.deepEqual(await owner.call('event_propose', plan), proposed);
    assert.equal((await owner.call('event_propose', { ...plan, request_id: 'post-upgrade-calendar-check' })).result, 'already_proposed');
    assert.deepEqual(await owner.call('person_add', priorPerson), existing);
    const ordinaryId = (ordinary.suggestion as { id: string }).id;
    assert.equal((await owner.call('contact_suggestion_dismiss', { suggestion: ordinaryId })).result, 'dismissed');
    await connectContacts(install, owner);
    const preview = await owner.call('contacts_preview');
    assert.equal((await owner.call('contacts_stage', { preview: preview.preview })).staged, 3);
    const waiting = (await owner.call('contact_suggestion_list')).suggestions as ListedSuggestion[];
    const create = waiting.find((one) => one.name === 'Fixture New Name')!;
    const attach = waiting.find((one) => one.name === 'Fixture Shared Address')!;
    const dismiss = waiting.find((one) => one.name === 'Fixture New Person')!;
    const forward = await snapshot(install);

    const upgrades = forward.store_upgrades!;
    for (const { commit, tree, folder } of versions) {
      await install.changeWorker(path.join(folder, entry));
      assert.ok(!(await install.bindingNames()).includes('SIGN_IN_KEY'));
      assert.deepEqual((await owner.call('contact_suggestion_list')).suggestions, waiting, commit);
      const before = await snapshot(install);
      assert.deepEqual(before.store_upgrades!.slice(0, upgrades.length), upgrades);
      assert.deepEqual(before.store_upgrades, upgrades);
      const suffix = commit.slice(0, 7);
      const oldAccept = { suggestion: create.id, to: 'new_person', request_id: `old-accept-${suffix}` };
      const oldDismiss = { suggestion: dismiss.id, request_id: `old-dismiss-${suffix}` };
      const oldRefusal = { suggestion: attach.id, to: 'person', person: '1111111111111111', request_id: `old-refusal-${suffix}` };
      assert.equal((await owner.call('contact_suggestion_accept', oldAccept)).result, 'unavailable', commit);
      assert.equal((await owner.call('contact_suggestion_dismiss', oldDismiss)).result, 'unavailable', commit);
      assert.equal((await owner.call('contact_suggestion_accept', oldRefusal)).result, 'unavailable', commit);
      assert.equal((await owner.call('contact_suggestion_accept', oldAccept)).result, 'unavailable', commit);
      assert.deepEqual(await snapshot(install), before, 'the old operations leave no partial People, reach, revision or receipt writes');

      const ordinaryAccept = await owner.call('contact_suggest_in', { name: `Fixture Ordinary ${suffix}`, reach: `${suffix}@example.com` });
      const ordinaryDismiss = await owner.call('contact_suggest_in', { name: `Fixture Dismiss ${suffix}`, reach: `dismiss-${suffix}@example.com` });
      assert.equal(ordinaryAccept.result, 'suggested', commit);
      assert.equal(ordinaryDismiss.result, 'suggested', commit);
      const accept = { suggestion: (ordinaryAccept.suggestion as { id: string }).id, to: 'new_person', request_id: `ordinary-accept-${suffix}` };
      const reject = { suggestion: (ordinaryDismiss.suggestion as { id: string }).id, request_id: `ordinary-dismiss-${suffix}` };
      const accepted = await owner.call('contact_suggestion_accept', accept);
      assert.equal(accepted.result, 'accepted', commit);
      assert.equal((accepted.person as { name: string }).name, `Fixture Ordinary ${suffix}`);
      assert.deepEqual(await owner.call('contact_suggestion_accept', accept), accepted);
      assert.equal((await owner.call('contact_suggestion_dismiss', reject)).result, 'dismissed', commit);
      await install.changeWorker(currentWorker, { useTestSignIn: true });
      assert.deepEqual((await owner.call('contact_suggestion_list')).suggestions, waiting, commit);
      assert.equal((await owner.call('contacts_status')).result, 'contacts_ready', commit);
      assert.deepEqual((await snapshot(install, ['store_upgrades'])).store_upgrades, upgrades, commit);
      t.diagnostic(`Exercised original Worker ${commit} / ${tree} and restored Contacts on the populated D1`);
    }
    const accept = { suggestion: create.id, to: 'new_person', request_id: 'current-accept-new' };
    const accepted = await owner.call('contact_suggestion_accept', accept);
    assert.equal(accepted.result, 'accepted');
    const { id: personId } = accepted.person as { id: string };
    assert.deepEqual(accepted.person, { id: personId, confirmed: 'yes' });
    assert.equal(accepted.description, 'A new person was added, with 2 new ways to reach them.');
    assert.deepEqual(await owner.call('contact_suggestion_accept', accept), accepted);
    const person = await owner.call('person_get', { person: personId });
    assert.deepEqual(person.person, { id: personId, name: create.name, confirmed: 'yes' });
    const attachInput = { suggestion: attach.id, to: 'person', person: existingId, request_id: 'current-accept-existing' };
    const attached = await owner.call('contact_suggestion_accept', attachInput);
    assert.equal(attached.result, 'accepted');
    assert.deepEqual(await owner.call('contact_suggestion_accept', attachInput), attached);
    const dismissInput = { suggestion: dismiss.id, request_id: 'current-dismiss' };
    const dismissed = await owner.call('contact_suggestion_dismiss', dismissInput);
    assert.equal(dismissed.result, 'dismissed');
    assert.deepEqual(await owner.call('contact_suggestion_dismiss', dismissInput), dismissed);

    const final = await snapshot(install);
    for (const table of ['connections_accounts', 'connections_calendar', 'effects_calendar_proposals', 'effects_calendar_claims', ...contactsTables]) {
      assert.deepEqual(final[table], forward[table], table);
    }
    assert.deepEqual(await owner.call('account_list'), accounts);
    assert.deepEqual(await owner.call('event_get', { proposal: proposed.proposal }), event);
    assert.equal((await owner.call('mail_labels', { account: account!.id })).result, 'labels');
    assert.deepEqual(await owner.call('person_add', priorPerson), existing);
    assert.deepEqual(final.store_upgrades, upgrades);
    const acceptedMethods = (final.people_reach as { id: string; shown: string; person: string }[]).filter((one) => one.person === personId);
    assert.deepEqual(acceptedMethods.map((one) => one.shown).sort(), create.reach.map((one) => one.shown).sort());
    assert.deepEqual(acceptedMethods.map((one) => one.id).sort(), (accepted.added as string[]).slice().sort());
    assert.deepEqual((await owner.call('contact_suggestion_list')).suggestions, []);
    const receipts = final.operations_requests as { request_id: string; answer: string }[];
    const stored = receipts.filter((one) => one.request_id.startsWith('current-'));
    assert.deepEqual(stored.map((one) => JSON.parse(one.answer)), [accepted, attached, dismissed]);
    for (const { name, reach } of waiting) {
      assert.ok(!JSON.stringify(receipts).includes(name), 'no stored receipt contains a proposed name');
      for (const { shown, key } of reach) {
        assert.ok(!JSON.stringify(receipts).includes(shown), 'no stored receipt contains a proposed method');
        assert.ok(!JSON.stringify(receipts).includes(key), 'no stored receipt contains a normalized method');
      }
    }
    const decided = (final.people_suggestions as { made_by: string; name: string; reach: string; state: string }[]).filter((one) => one.made_by === 'diligent');
    assert.equal(decided.length, 3);
    assert.ok(decided.every((one) => one.name === 'Google Contacts' && one.reach === '[]' && one.state !== 'pending'));
  } finally {
    try {
      await install?.close();
    } finally {
      for (const link of dependencyLinks) unlinkSync(link);
    }
  }
});

for (const previous of [historicalWorker, directoryWorker]) {
  const hasContacts = previous === historicalWorker;
  const history = hasContacts ? 'historical Contacts step 4' : 'candidate directory step 4';
  test(`a populated ${history} survives an interrupted upgrade and a rollback`, async (t) => {
    if (spawnSync('git', ['cat-file', '-e', `${previous.commit}^{commit}`], gitOptions).status !== 0) {
      assert.equal(execFileSync('git', ['rev-parse', '--is-shallow-repository'], gitOptions).trim(), 'true');
      t.skip('The pinned Worker is absent from this shallow checkout.');
      return;
    }
    const lock = execFileSync('git', ['rev-parse', 'HEAD:package-lock.json'], gitOptions).trim();
    const folder = extractWorker(previous, lock);
    const oldEntry = path.join(folder, hasContacts ? currentWorker : 'modules/connections/test/helpers/pretend-entry.ts');
    const dependencyLink = path.join(folder, 'node_modules');
    symlinkSync(path.join(REPOSITORY, 'node_modules'), dependencyLink, 'junction');
    let running: Install | undefined;
    t.after(async () => {
      try {
        await running?.close();
      } finally {
        unlinkSync(dependencyLink);
      }
    });
    const install = running = await startInstall({ pretendGoogle: true, testEntry: oldEntry });
    const owner = screen(install);
    assert.equal((await owner.call('password_set', { code: install.setupCode, password: madeUp('password') })).result, 'set');

    const mail = await connect(install, owner, { label: 'Fixture mailbox', ...pretendSetup('kept-mail') }, PRETEND_ACCOUNTS.work);
    assert.equal(mail.location, '/#/accounts?returned=connected');
    const [account] = (await owner.call('account_list')).accounts as Account[];
    const draftInput = {
      account: account!.id, kind: 'new', to: 'keep-draft@example.com', subject: 'Fixture kept draft',
      text: 'Fictional draft text', request_id: 'kept-draft-before-upgrade',
    };
    const draft = await owner.call('draft_save', draftInput);
    assert.equal(draft.result, 'saved', draft.description);
    const claim = async () => {
      const db = await install.database();
      return (await db.prepare('SELECT account, draft, state, request_id, version, message_id, claimed_at FROM effects_send_claims ORDER BY draft').all()).results;
    };
    await (await install.database()).prepare(`INSERT INTO effects_send_claims
      (account, draft, state, request_id, version, message_id, claimed_at) VALUES (?, ?, 'open', ?, ?, ?, ?)`)
      .bind(account!.id, 'fixture-pending-draft', 'fixture-pending-send', 'fixture-version',
        '<00000000-0000-4000-8000-000000000843@diligent.invalid>', new Date().toISOString()).run();
    const pendingClaim = await claim();
    assert.equal(pendingClaim.length, 1);

    const name = 'Fixture Same Name';
    const methods = ['same-one@example.com', 'same-two@example.com'];
    const people: string[] = [];
    for (const reach of methods) {
      const added = await owner.call('person_add', { name });
      assert.equal(added.result, 'added');
      const { id } = added.person as { id: string };
      people.push(id);
      assert.equal((await owner.call('person_reach_add', { person: id, value: reach })).result, 'added');
    }
    const directoryTables = ['people_directory', 'people_directory_walk'];
    if (hasContacts) {
      await connectContacts(install, owner);
      const preview = await owner.call('contacts_preview');
      assert.equal((await owner.call('contacts_stage', { preview: preview.preview })).staged, 3);
      const staged = (await owner.call('contact_suggestion_list')).suggestions as ListedSuggestion[];
      const decided = staged.find((suggestion) => suggestion.name === 'Fixture New Name')!;
      assert.equal((await owner.call('contact_suggestion_dismiss', { suggestion: decided.id, request_id: 'historical-dismiss' })).result, 'dismissed');
    }
    const baseline = await snapshot(install, [
      ...existingTables, ...(hasContacts ? contactsTables : directoryTables),
    ]);
    const schema = async () => {
      const db = await install.database();
      return (await db.prepare("SELECT name, sql FROM sqlite_master WHERE name LIKE 'people_%' OR name LIKE 'operations_google_%' ORDER BY name").all()).results;
    };
    const schemaBefore = await schema();

    await (await install.database()).prepare(`CREATE TRIGGER test_interrupt_people_upgrade
      BEFORE INSERT ON store_upgrades WHEN NEW.part = 'people' AND NEW.step = 6
      BEGIN SELECT RAISE(ABORT, 'fictional interruption'); END`).run();
    await install.changeWorker(currentWorker, { useTestSignIn: true });
    assert.equal((await owner.call('whoami')).result, 'unavailable');
    assert.deepEqual(await snapshot(install, Object.keys(baseline)), baseline);
    assert.deepEqual(await schema(), schemaBefore, 'the failed upgrade left no new People schema or reply guard');
    await (await install.database()).prepare('DROP TRIGGER test_interrupt_people_upgrade').run();

    assert.equal((await owner.call('person_directory_prepare')).result, 'ready');
    if (hasContacts) {
      assert.equal((await owner.call('contacts_status')).result, 'contacts_ready');
      await install.fetch('/__test/contacts?mode=reopened', { method: 'POST' });
      const preview = await owner.call('contacts_preview');
      assert.equal(preview.result, 'contacts_preview', preview.description);
      assert.equal(preview.preview, null, 'the historical decision and pending revisions still cover the page');
    } else {
      assert.deepEqual(await snapshot(install, directoryTables), Object.fromEntries(directoryTables.map((table) => [table, baseline[table]])));
      await connectContacts(install, owner);
      const preview = await owner.call('contacts_preview');
      assert.equal((await owner.call('contacts_stage', { preview: preview.preview })).staged, 3);
    }
    const directory = await owner.call('person_list', { search: name });
    assert.equal(directory.result, 'listed');
    assert.deepEqual((directory.people as { id: string }[]).map(({ id }) => id).sort(), [...people].sort());
    const exact = await owner.call('person_find', { reach: methods.join('\n') });
    assert.deepEqual((exact.matches as { people: { id: string }[] }[]).map(({ people: matches }) => matches.map(({ id }) => id)), people.map((id) => [id]));
    assert.deepEqual(await owner.call('draft_save', draftInput), draft);
    assert.deepEqual(await claim(), pendingClaim);

    const staged = (await owner.call('contact_suggestion_list')).suggestions as ListedSuggestion[];
    const toAccept = staged.find((suggestion) => suggestion.name === 'Fixture Shared Address')!;
    const toDismiss = staged.find((suggestion) => suggestion.name === 'Fixture New Person')!;
    const accept = { suggestion: toAccept.id, to: 'new_person', request_id: 'successor-accept' };
    const dismiss = { suggestion: toDismiss.id, request_id: 'successor-dismiss' };
    const accepted = await owner.call('contact_suggestion_accept', accept);
    const dismissed = await owner.call('contact_suggestion_dismiss', dismiss);
    assert.equal(accepted.result, 'accepted');
    assert.equal(dismissed.result, 'dismissed');
    const protectedTables = [...existingTables, ...contactsTables, ...directoryTables];
    const after = await snapshot(install, protectedTables);
    assert.deepEqual(after.store_upgrades!.slice(0, baseline.store_upgrades!.length), baseline.store_upgrades);
    if (hasContacts) {
      for (const table of contactsTables) assert.deepEqual(after[table], baseline[table]);
    }

    await install.changeWorker(oldEntry, { useTestSignIn: hasContacts });
    assert.deepEqual(await owner.call('contact_suggestion_accept', accept), accepted);
    assert.deepEqual(await owner.call('contact_suggestion_dismiss', dismiss), dismissed);
    assert.deepEqual(await owner.call('draft_save', draftInput), draft);
    assert.deepEqual(await claim(), pendingClaim);
    assert.deepEqual(await snapshot(install, protectedTables), after);
    await install.changeWorker(currentWorker, { useTestSignIn: true });
    assert.equal((await owner.call('contacts_status')).result, 'contacts_ready');
    assert.deepEqual(await owner.call('person_list', { search: name }), directory);
    assert.deepEqual(await owner.call('contact_suggestion_accept', accept), accepted);
    assert.deepEqual(await owner.call('contact_suggestion_dismiss', dismiss), dismissed);
    assert.deepEqual(await owner.call('draft_save', draftInput), draft);
    assert.deepEqual(await claim(), pendingClaim);
    assert.deepEqual(await snapshot(install, protectedTables), after);
    const receipts = JSON.stringify((after.operations_requests as { request_id: string }[])
      .filter(({ request_id }) => request_id.startsWith('successor-')));
    for (const suggestion of [toAccept, toDismiss]) {
      assert.ok(!receipts.includes(suggestion.name));
      for (const { shown, key } of suggestion.reach) {
        assert.ok(!receipts.includes(shown));
        assert.ok(!receipts.includes(key));
      }
    }
    t.diagnostic(`Reopened ${previous.commit} / ${previous.tree} and the successor with the same ledger, grant and replay receipts`);
  });
}
