import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, before, test } from 'node:test';
import { ANY_OPERATION_RESULTS } from '../../../contracts/operation.ts';
import type { InputField } from '../../../contracts/operation.ts';
import { OPERATION_PATH, RETURN_PATH } from '../../host/src/addresses.ts';
import { startInstall } from '../../host/test/helpers/local-install.ts';
import type { Install } from '../../host/test/helpers/local-install.ts';
import { PASSWORD_LENGTH } from '../../access/src/limits.ts';
import { replyRecoveryOperations } from '../../effects/src/reply-recovery.ts';
import { operationList } from '../../operations/src/list.ts';
import { cssRules } from './helpers/css-rules.ts';

type StatusItem = { key: string; name: string; short: string; attention: boolean; lines: { kind: string; text: string; heldText?: string; run?: string }[] };

type ScreenScript = {
  OPERATION_PATH: string;
  ADVICE: Record<string, string>;
  requestFor(operation: string, input: unknown): { path: string; init: { method: string; headers: Record<string, string>; body: string } };
  inputOf(fields: { name: string; value: string; kind: string; sendsEmpty?: boolean; trims?: boolean }[]): Record<string, unknown>;
  CHANGES: string[];
  MAIN_ACTION_NAMES: Record<string, string>;
  MAIN_ACTION_LATER: Record<string, string>;
  laneName(lane: string): string;
  laneOf(typed: string): string;
  snoozeTimes(now: Date): Record<string, string>;
  snoozeOnDay(day: string): string | null;
  undoInput(matter: { state: string; snoozed_until: string | null }, now: Date): { to: string; until?: string };
  offersUndo(matter: { state: string; snoozed_until: string | null }, answer: { result: string }, made: { to: string; until?: string }, now: Date): boolean;
  agentNamesFor(whos: string[], kept: Map<string, string> | null, load: () => Promise<Map<string, string> | null>): Promise<Map<string, string> | null>;
  pageState(matter: { state: string; snoozed_until: string | null }, now: Date): { badge: string; kind: string; main: string; offerBack: boolean };
  emptyLine(waiting: boolean): string;
  personName(found: Record<string, unknown>): string;
  whoName(who: string, agents: Map<string, string> | null): string;
  freshnessLines(status: Record<string, unknown>, agents: Map<string, string> | null, labels?: Map<string, string>): { kind: string; text: string; held?: number; heldText?: string; run?: string }[];
  heldLine(message: Record<string, unknown>, agents: Map<string, string> | null): { title: string; reason: string; by: string };
  keepDraft(drafts: Map<string, { value: string; version: number }>, key: string, value: string, version: number): void;
  draftNote(draft: { value: string; version: number } | undefined, version: number): string | null;
  rebaseDrafts(drafts: Map<string, { value: string; version: number }>, matter: string, from: number, to: number): void;
  settleDraft(drafts: Map<string, { value: string; version: number }>, key: string, sent: { draft: { value: string; version: number } | undefined; value: string }, result: string, version: number): void;
  fromWords(from: { kind: string; account: string } | null, labels?: Map<string, string>, lane?: string): string;
  SOURCE_WORDS: Record<string, string>;
  RETURN_PATH: string;
  RETURNED_LINES: Record<string, string>;
  accountLine(account: Record<string, unknown>, check?: Record<string, unknown>): { title: string; address: string; state: string; since: string; checked: string | null; tried: string | null; readOnly: string | null; calendar: string | null; controls: string[] };
  mailLines(status: Record<string, unknown>, mailboxes: Record<string, unknown>[] | null): { kind: string; text: string; id: string; label: string; short: string }[];
  statusItems(status: Record<string, unknown>, mailboxes: Record<string, unknown>[] | null, agents: Map<string, string> | null, labels?: Map<string, string>): StatusItem[];
  statusTitle(item: StatusItem): string;
  settingWords(answer: Record<string, unknown>): Record<string, string> | null;
  mailCheckNotice(answer: Record<string, unknown>, labels: Map<string, string>): string;
  MAIL_TRIES: Record<string, string>;
  MAIL_ADVICE: Record<string, string>;
  returnedLine(name: string): string | null;
  googlePage(address: string, here: string): string | null;
  gmailOriginal(address: unknown): string | null;
  startSteps(accounts: Record<string, unknown>, agents: Record<string, unknown>, settings: Record<string, unknown>, status: Record<string, unknown>): { step: string; title: string; state: string; done: boolean; attention: boolean; href: string; link: string }[];
  laneChoices(picked: string[], inUse: string[]): string[];
  bridgeCommands(origin: string, name?: string): { keep: string; serve: string };
  SIGN_IN_FIRST: string;
  WALK_STEPS: string[];
};

const publicFolder = path.join(import.meta.dirname, '..', 'public');
let script: ScreenScript;
let page: string;
let install: Install;

type Form = { operation: string; takesRequestId: boolean; fields: { name: string; kind: string; required: boolean; sendsEmpty: boolean }[] };

// The forms on the page, read from its HTML.
function formsOf(html: string): Form[] {
  const forms: Form[] = [];
  for (const [, attributes, body] of html.matchAll(/<form([^>]*)>([\s\S]*?)<\/form>/g)) {
    const operation = /data-operation="([^"]+)"/.exec(attributes!)?.[1];
    assert.ok(operation, 'every form names its operation');
    const entries = Array.from(body!.matchAll(/<(?:input|select|textarea)\s([^>]*)>/g), ([, field]) => field!);
    const fields = entries.filter((field) => operation !== 'call_add' || !/\bdata-calls-file\b/.test(field)).map((field) => ({
      name: /name="([^"]+)"/.exec(field!)?.[1] ?? '',
      kind: /data-kind="([^"]+)"/.exec(field!)?.[1] ?? 'text',
      required: /\srequired/.test(` ${field}`),
      sendsEmpty: /\sdata-empty/.test(` ${field}`),
    }));
    forms.push({ operation, takesRequestId: attributes!.includes('data-request-id'), fields });
  }
  return forms;
}

function kindOnScreen(field: InputField): string {
  return field.kind === 'yes_no' || field.kind === 'count' ? field.kind : 'text';
}

before(async () => {
  script = (await import(pathToFileURL(path.join(publicFolder, 'app.js')).href)) as ScreenScript;
  page = await readFile(path.join(publicFolder, 'index.html'), 'utf8');
  install = await startInstall();
});

after(async () => {
  await install?.close();
});

// The operations the script calls by name, read from its source.
function calledByScript(source: string): Set<string> {
  // The Mail tab's reads go through mailRead, which paces them and then calls.
  return new Set(Array.from(source.matchAll(/\b(?:call|change|send|mailRead|scoped|invoke)\('([a-z_]+)'/g), ([, name]) => name!));
}

test('every operation for the screen has a caller, and each form takes inputs its operation takes', async () => {
  const forms = formsOf(page);
  const source = await readFile(path.join(publicFolder, 'app.js'), 'utf8');
  const mainCalls = calledByScript(source);
  // Calls is drawn by calls.js, Projects & Goals and a matter's project by
  // projects.js, and a matter's event proposal by calendar.js.
  const viewScripts = await Promise.all(['mail-write.js', 'mail-send.js', 'calls.js', 'contacts.js', 'projects.js', 'calendar.js', 'sms-composer.js', 'sms-drafts.js'].map((file) => readFile(path.join(publicFolder, file), 'utf8')));
  const called = new Set([...mainCalls, ...viewScripts.flatMap((file) => [...calledByScript(file)])]);
  // Google's return reaches account_connect_finish: the browser is sent back
  // to the return address, which the screen shows the person to give Google.
  assert.equal(script.RETURN_PATH, RETURN_PATH);
  const reachedByReturn = new Set(['account_connect_finish']);
  const withoutScreenEntry = new Set([
    // Only named agents use the grant to read file bytes. The owner uses Download.
    'attachment_read_allowed',
    // Agents use the versioned Done contract. The owner screen uses its normal disposition control.
    'matter_done',
    'matter_undo_done',
    // An agent reads the saved receipt. The owner screen can refresh the issue.
    'github_issue_link_status',
    // An agent prepares an issue proposal. The owner inspects, edits, dismisses
    // or approves it in the Brief GitHub issue dialog.
    'github_issue_propose',
    // An agent proposes a reply. The screen can read and discard it.
    'action_prepare',
    // An agent suggests a dated step. The person accepts or declines it on
    // the project or goal, with step_accept and step_decline.
    'step_suggest',
    // An agent proposes a calendar event. The person edits, dismisses or adds
    // it on the matter, with event_edit, event_dismiss and event_add.
    'event_propose',
    // An agent suggests a contact. The person accepts or dismisses it under
    // Settings > People, with contact_suggestion_accept and _dismiss.
    'contact_suggest',
    // Capture operations with a server entry only.
    'call_words_add',
    'capture_pair_finish',
    'capture_report',
    'contact_suggest_in',
    'text_add',
    // The paired phone carries out approved texts through its own device calls.
    'text_send_pending',
    'text_send_reserve',
    'text_send_read',
    'text_send_ack',
    'text_send_claim',
    'text_send_handoff',
    'text_send_settle',
    'text_send_disposition',
    // An agent proposes a text and the owner decides it; no screen draws the
    // waiting proposal yet.
    'text_action_prepare',
    'text_action_get',
    'text_action_list',
    'text_action_decide',
    'text_send_attempt_status',
  ]);
  for (const operation of operationList) {
    const mine = forms.filter((form) => form.operation === operation.name);
    const reached = mine.length >= 1 || called.has(operation.name) || reachedByReturn.has(operation.name);
    assert.equal(reached, !withoutScreenEntry.has(operation.name), `${operation.name} screen entry`);
    for (const form of mine) {
      assert.equal(form.takesRequestId, operation.request_id, `${operation.name} request ID`);
      for (const field of form.fields) {
        const input = operation.input[field.name];
        assert.ok(input, `${operation.name} takes ${field.name}`);
        assert.equal(field.kind, kindOnScreen(input), `${operation.name}.${field.name} kind`);
      }
      // Every input the operation requires can be given.
      // A required text that may be empty, such as the value that clears a
      // field, is sent even when it is left empty.
      for (const [name, input] of Object.entries(operation.input)) {
        // The issue form binds these to the selected matter, the displayed
        // destination from the install, and activation of its confirm button.
        if (form.operation === 'github_issue_create' && ['matter', 'repository', 'repository_id', 'confirm'].includes(name)) continue;
        if (input.required) {
          const mayBeEmpty = input.kind === 'text' && input.min === 0;
          assert.ok(form.fields.some((field) => field.name === name && (mayBeEmpty ? field.sendsEmpty : field.required)), `${operation.name} asks for ${name}`);
        }
      }
    }
  }
  for (const form of forms) {
    assert.ok(operationList.some((operation) => operation.name === form.operation), `${form.operation} is an operation`);
  }
  // The Host installs these only for the authenticated same-origin screen.
  assert.deepEqual(replyRecoveryOperations.map(({ name, level, changes, request_id }) => [name, level, changes, request_id]), [
    ['brief_reply_recovery', 'you', false, false],
    ['brief_reply_recovery_discard', 'you', true, true],
  ]);
  const ownerReplyCalls = new Set(replyRecoveryOperations.map(({ name }) => name));
  for (const name of ownerReplyCalls) {
    assert.ok(called.has(name), `${name} has a screen caller`);
    assert.ok(!operationList.some((operation) => operation.name === name), `${name} stays outside the shared catalog`);
  }
  for (const name of called) {
    assert.ok(operationList.some((operation) => operation.name === name) || ownerReplyCalls.has(name) ||
      ['local_sms_inspect', 'local_sms_replace'].includes(name), `${name} is a shared, owner-screen or simulator operation`);
  }
  // Settings keeps its prepared ID on the save attempt instead of using the
  // main script's operation table. Disposition sends also carry a prepared ID.
  // The Reply writer uses the main call helper for the owner-only discard.
  assert.deepEqual(
    [...script.CHANGES].sort(),
    [
      ...operationList.filter((operation) => operation.request_id && mainCalls.has(operation.name) && operation.name !== 'settings_set'),
      ...replyRecoveryOperations.filter((operation) => operation.request_id),
    ].map((operation) => operation.name).sort(),
  );
  // A new password's shortest length is the one access sets.
  const lengths = Array.from(page.matchAll(/autocomplete="new-password" minlength="(\d+)"/g), ([, length]) => Number(length));
  assert.deepEqual(lengths, [PASSWORD_LENGTH.min, PASSWORD_LENGTH.min, PASSWORD_LENGTH.min]);
  // A secret is typed into a field that hides it.
  for (const [, field] of page.matchAll(/<input\s([^>]*)>/g)) {
    const name = /name="([^"]+)"/.exec(field!)?.[1];
    if (name === 'password' || name === 'code' || name === 'current' || name === 'client_secret') {
      assert.ok(field!.includes('type="password"'), `${name} is hidden as it is typed`);
    }
  }
});

test('the Google scope and all five notice topics precede connection controls in Mailboxes and the walk', async () => {
  const view = /<section data-view="accounts"[\s\S]*?\n      <\/section>/.exec(page)?.[0] ?? '';
  const walk = /<section data-step="mailbox"[\s\S]*?\n            <\/section>/.exec(page)?.[0] ?? '';
  const noticeIn = (screen: string) => {
    const notice = /<section class="google-notice" data-google-notice aria-labelledby="[^"]+">([\s\S]*?)<\/section>/.exec(screen);
    assert.ok(notice, 'the notice is a visible section');
    assert.doesNotMatch(screen.slice(0, notice.index), /<details\b/, 'the notice has no disclosure ancestor');
    assert.equal(Array.from(notice[1]!.matchAll(/<div class="settings-row"/g)).length, 5);
    return notice;
  };
  const notice = noticeIn(view);
  const walkNotice = noticeIn(walk);
  const summary = /<ul class="mailbox-summary" data-google-summary>([\s\S]*?)<\/ul>/.exec(notice[1]!);
  assert.ok(summary, 'Mailboxes keeps the short disclosure visible');
  assert.ok(summary.index < notice[1]!.indexOf('<details'), 'the short disclosure is outside Details');
  assert.doesNotMatch(summary[0], /<details\b|\shidden\b/);
  const topics = Array.from(summary[1]!.matchAll(/<li>(.*?)<\/li>/g), ([, text]) => text);
  assert.equal(topics.length, 5);
  assert.match(topics[0]!, /your own Google account/);
  assert.match(topics[1]!, /identify the mailbox, read and organise mail, draft and send.*only when you ask.*Calendar access is separate/);
  assert.match(topics[2]!, /summaries, short quotes and links.*this device.*24 hours/);
  assert.match(topics[3]!, /Full handover.*full mail.*Reference.*IDs/);
  assert.match(topics[4]!, /Disconnect.*Google account/);
  assert.doesNotMatch(walkNotice[1]!, /<details\b|\shidden\b/, 'first-run guidance stays visible');
  assert.ok(notice.index + notice[0].length < view.indexOf('data-accounts>'), 'before the list, with its Sign in again and Enter Google set-up again');
  assert.ok(notice.index + notice[0].length < view.indexOf('data-connect'), 'before the connect form');
  assert.ok(walkNotice.index + walkNotice[0].length < walk.indexOf('https://console.cloud.google.com/'), 'before the walk’s Google link');
  assert.ok(walkNotice.index + walkNotice[0].length < walk.indexOf('Continue to Mailboxes'), 'before continuing to Mailboxes');
  const rows = (noticeBody: string) => Object.fromEntries(Array.from(noticeBody.matchAll(/<p class="settings-description" data-says="([a-z]+)">([^<]+)<\/p>/g), ([, key, text]) => [key!, text!]));
  const says = rows(notice[1]!);
  assert.deepEqual(rows(walkNotice[1]!), says);
  assert.deepEqual(Object.keys(says), ['own', 'asks', 'keeps', 'agent', 'disconnect']);
  assert.match(says.own!, /Google set-up is your own/);
  assert.match(says.asks!, /which account this is and its address, and to read and organise its mail: archive, label, mark read or unread, star, move to Trash and mark as spam\./);
  assert.match(says.asks!, /can also compose and send mail\. Diligent sends a draft only when the owner asks it to, and never permanently deletes sent or received mail\. The owner's Discard permanently deletes only the owner's unsent draft\./);
  assert.match(says.keeps!, /server keeps a summary, a short quote and a link.*this device.*24 hours/);
  assert.match(says.keeps!, /Signing out removes these copies from this device\. Disconnecting removes that mailbox's copy\./);
  assert.match(says.agent!, /handed a mail's words when the handover level is full/);
  assert.match(says.disconnect!, /Disconnect/);
  // Only this view starts the Mail connection: no Settings form does, and the
  // script calls it in one place, which the controls below the notice use.
  assert.equal(formsOf(page).filter((form) => form.operation === 'account_connect_start').length, 1);
  assert.equal(view.includes('data-operation="account_connect_start"'), true);
  const source = await readFile(path.join(publicFolder, 'app.js'), 'utf8');
  assert.equal(source.match(/call\('account_connect_start'/g)?.length, 1);
  // The Mail controls start through that one helper, each with only its input
  // and output: the calendar grant, a sign-in again, a mailbox's set-up again,
  // and the connect form.
  assert.deepEqual(
    Array.from(source.matchAll(/startConnect\((\{[^}]*\}|inputOf\(fields\)), output\)/g), ([, input]) => input),
    [
      "{ grant: 'calendar', account: account.id }",
      '{ account: account.id }',
      '{ account: accountId, client_id: clientId.value, client_secret: secret.value }',
      'inputOf(fields)',
    ],
  );
  // Settings' Contacts connection is the one started from a view that can be
  // retired while its answer is on the way: it uses the same helper, and gives
  // it the guard that stops a retired view drawing the answer.
  assert.equal(source.match(/startConnect\(\{ grant: 'contacts', client_id: clientId\.value\.trim\(\), client_secret: secret\.value \}, output, current\)/g)?.length, 1);
  assert.ok(source.includes('const current = () => latest(token) && state.isConnected;'));
  // Grant calendar is one of those controls: it names the calendar grant and
  // the mailbox, and nothing else.
  assert.equal(source.match(/startConnect\(\{ grant: 'calendar', account: account\.id \}, output\)/g)?.length, 1);
});

test('a mailbox line shows its state and offers only what fits it', () => {
  const at = '2026-11-20T09:15:00.000Z';
  assert.deepEqual(script.accountLine({ id: 'a1', label: 'Work', state: 'connected', state_at: at }).controls, ['disconnect']);
  assert.deepEqual(script.accountLine({ id: 'a1', label: 'Work', state: 'needs-sign-in', state_at: at }).controls, ['sign_in_again', 'disconnect']);
  assert.deepEqual(script.accountLine({ id: 'a1', label: 'Work', state: 'disconnected', state_at: at }).controls, ['sign_in_again']);
  const line = script.accountLine({ id: 'a1', label: 'Work', address: 'office@harbour-joinery.example', state: 'needs-sign-in', state_at: at });
  assert.equal(line.title, 'Work');
  assert.equal(line.address, 'office@harbour-joinery.example');
  assert.equal(line.state, 'Needs sign-in');
  assert.deepEqual(script.accountLine({ id: 'a1', label: 'Work', state: 'odd', state_at: at }).controls, []);
  // Signed in only to read: it is offered Sign in again, and says why.
  const narrow = script.accountLine({ id: 'a1', label: 'Work', state: 'connected', state_at: at, can_change: false });
  assert.deepEqual(narrow.controls, ['sign_in_again', 'disconnect']);
  assert.match(narrow.readOnly ?? '', /^Signed in only to read its mail\. Sign in again/);
  assert.equal(script.accountLine({ id: 'a1', label: 'Work', state: 'connected', state_at: at, can_change: true }).readOnly, null);
  assert.deepEqual(script.accountLine({ id: 'a1', label: 'Work', state: 'disconnected', state_at: at, can_change: false }).controls, ['sign_in_again']);
});

test('a mailbox line offers Grant calendar while its calendar is not granted, and says when it is', () => {
  const at = '2026-11-20T09:15:00.000Z';
  const line = (account: Record<string, unknown>, check?: Record<string, unknown>) => script.accountLine({ id: 'a1', label: 'Work', state_at: at, ...account }, check);
  // A Gmail-only mailbox: its mail controls as before, and Grant calendar
  // before Disconnect.
  const gmailOnly = line({ state: 'connected', can_change: true, can_calendar: false });
  assert.deepEqual(gmailOnly.controls, ['grant_calendar', 'disconnect']);
  assert.equal(gmailOnly.calendar, null);
  assert.equal(gmailOnly.readOnly, null);
  // Signed in only to read: Sign in again stays first.
  assert.deepEqual(line({ state: 'connected', can_change: false, can_calendar: false }).controls, ['sign_in_again', 'grant_calendar', 'disconnect']);
  // Granted: no Grant calendar, and a line that says so.
  const granted = line({ state: 'connected', can_change: true, can_calendar: true });
  assert.deepEqual(granted.controls, ['disconnect']);
  assert.equal(granted.calendar, 'Calendar granted: events you add go to its primary calendar.');
  assert.deepEqual(line({ state: 'connected', can_change: false, can_calendar: true }).controls, ['sign_in_again', 'disconnect']);
  // A mailbox that needs signing in keeps its grant, and is not offered one
  // until its sign-in works; a disconnected mailbox has none.
  const needs = line({ state: 'needs-sign-in', can_change: true, can_calendar: true });
  assert.deepEqual(needs.controls, ['sign_in_again', 'disconnect']);
  assert.match(needs.calendar ?? '', /^Calendar granted/);
  assert.deepEqual(line({ state: 'needs-sign-in', can_change: true, can_calendar: false }).controls, ['sign_in_again', 'disconnect']);
  const gone = line({ state: 'disconnected', can_change: true, can_calendar: false });
  assert.deepEqual(gone.controls, ['sign_in_again']);
  assert.equal(gone.calendar, null);
  // A set-up to enter again comes first: the grant uses that same set-up.
  const refused = line({ state: 'connected', can_change: true, can_calendar: false }, { account: 'a1', waiting: 0, held: 0, last_mail_check: null, last_mail_attempt: { at, result: 'setup_refused', complete: false } });
  assert.deepEqual(refused.controls, ['enter_setup', 'disconnect']);
  // An account from an install that does not say: no calendar control or line.
  assert.deepEqual(line({ state: 'connected', can_change: true }).controls, ['disconnect']);
  assert.equal(line({ state: 'connected', can_change: true }).calendar, null);
});

test('a mailbox that cannot be checked says why on the Mailboxes screen, with the advice beside it, and the Brief says when mail was last checked', () => {
  const at = '2026-11-20T09:15:00.000Z';
  const later = '2026-11-20T09:45:00.000Z';
  const connected = { id: 'a1', label: 'Work', address: 'office@harbour-joinery.example', state: 'connected', state_at: at };
  const check = (attempt: Record<string, unknown> | null, last: Record<string, unknown> | null = { at, by: 'you' }) => ({ account: 'a1', waiting: 0, held: 0, last_mail_check: last, last_mail_attempt: attempt });
  // Every result an entry can have has words, and every one that needs the
  // person, or says to wait, has advice.
  assert.deepEqual(Object.keys(script.MAIL_TRIES).sort(), ['already_checking', 'checked', 'disconnected', 'domain_policy', 'later', 'needs_sign_in', 'not_reachable', 'rate_limited', 'refused_address', 'setup_refused', 'unreadable']);
  for (const result of ['needs_sign_in', 'setup_refused', 'unreadable', 'domain_policy', 'not_reachable', 'rate_limited']) {
    assert.ok(script.MAIL_ADVICE[result], `${result} has advice`);
  }
  // The words say what was found; the advice is apart from them.
  for (const words of Object.values(script.MAIL_TRIES)) {
    assert.doesNotMatch(words, /\b(sign it in|check the|ask the|try again)\b/i);
  }
  // A check that finished: when, and nothing more.
  const fine = script.accountLine(connected, check({ at, result: 'checked', complete: true, by: 'you' }));
  assert.match(fine.checked!, /^Mail last checked /);
  assert.equal(fine.tried, null);
  // Each of the three reasons a mailbox cannot be checked, shown as what it is.
  const shown = (result: string) => script.accountLine(connected, check({ at: later, result, complete: false, by: 'diligent' })).tried;
  assert.match(shown('setup_refused')!, /^Last try .+: Google refused its Google set-up\. Enter its Google set-up again: the client ID and client secret from your own Google project\.$/);
  assert.match(shown('unreadable')!, /^Last try .+: this install's key cannot open its sign-in\. Enter its Google set-up again, as when it was first connected\./);
  assert.match(shown('needs_sign_in')!, /^Last try .+: Google rejected its sign-in\. Sign it in again\.$/);
  assert.match(shown('domain_policy')!, /organisation does not let Diligent reach Gmail\. Ask the organisation's administrator/);
  assert.match(shown('checked')!, /^Last try .+: checked in part, with more to come\.$/);
  // A mailbox whose set-up was refused, or whose sign-in will not open, would
  // fail the same way with its kept set-up: it is offered its Google set-up to
  // enter again, and not Sign in again, which a mailbox needing sign-in keeps.
  const controlsAfter = (result: string) => script.accountLine(connected, check({ at: later, result, complete: false, by: 'diligent' })).controls;
  assert.deepEqual(controlsAfter('setup_refused'), ['enter_setup', 'disconnect']);
  assert.deepEqual(controlsAfter('unreadable'), ['enter_setup', 'disconnect']);
  assert.deepEqual(script.accountLine({ ...connected, state: 'needs-sign-in' }, check({ at: later, result: 'needs_sign_in', complete: false, by: 'diligent' })).controls, ['sign_in_again', 'disconnect']);
  for (const result of ['not_reachable', 'rate_limited', 'domain_policy', 'checked']) {
    assert.deepEqual(controlsAfter(result), ['disconnect'], result);
  }
  // Once a later check finished, the control goes with the try.
  assert.deepEqual(script.accountLine(connected, check({ at, result: 'setup_refused', complete: false, by: 'you' }, { at: later, by: 'you' })).controls, ['disconnect']);
  // A try older than the last complete check is not shown.
  assert.equal(script.accountLine(connected, check({ at, result: 'not_reachable', complete: false, by: 'you' }, { at: later, by: 'you' })).tried, null);
  // While a look back is under way, and only then, the line says so and how far back it has got.
  const looking = { ...check({ at, result: 'checked', complete: true, by: 'you' }), look_back: { reached: '2026-11-18T09:15:00.000Z', reaches: '2026-10-21T09:15:00.000Z' } };
  assert.match(script.accountLine(connected, looking).checked!, /^Mail last checked [^;]+; still looking back, so far to .+$/);
  assert.doesNotMatch(fine.checked!, /looking back/);
  // Never checked, and a disconnected mailbox, which is not checked.
  assert.equal(script.accountLine(connected).checked, 'Mail not checked yet');
  assert.deepEqual([script.accountLine({ ...connected, state: 'disconnected' }, check(null)).checked, script.accountLine({ ...connected, state: 'disconnected' }).tried], [null, null]);

  // At the top of the Brief: one line for one mailbox, a line each for more,
  // and the last try beside it only when that try did not finish.
  const status = (accounts: unknown[]) => ({ result: 'status', accounts, run: null });
  const one = script.mailLines(status([check({ at, result: 'checked', complete: true, by: 'you' })]), [connected]);
  assert.deepEqual(one.map((line) => line.kind), ['mail']);
  assert.match(one[0]!.text, /^Mail last checked [^;]+$/);
  const two = script.mailLines(status([check({ at: later, result: 'not_reachable', complete: false, by: 'diligent' }), { ...check(null, null), account: 'a2' }]), [
    connected,
    { ...connected, id: 'a2', label: 'Home' },
    { ...connected, id: 'a3', label: 'Old', state: 'disconnected' },
  ]);
  assert.deepEqual(two.map((line) => line.kind), ['mail-try', 'mail']);
  assert.match(two[0]!.text, /^Work: mail last checked .+; last try .+: Gmail could not be reached$/);
  assert.equal(two[1]!.text, 'Home: mail not checked yet');
  const still = script.mailLines(status([looking]), [connected]);
  assert.match(still[0]!.text, /^Mail last checked [^;]+; still looking back, so far to .+$/);
  assert.deepEqual(script.mailLines({ result: 'unavailable' }, [connected]), []);
  assert.deepEqual(script.mailLines(status([]), []), []);
});

test('what Check now says afterwards: how many mailboxes were checked and how many could not be, the new messages, and what was found for each one not checked to the end', () => {
  const labels = new Map([['a1', 'Work'], ['a2', 'Home'], ['a3', 'Shop']]);
  const entry = (account: string, result: string, over: Record<string, unknown> = {}) => ({ account, result, noticed: 0, complete: false, wait_seconds: null, ...over });
  assert.equal(script.mailCheckNotice({ result: 'checked', entries: [entry('a1', 'checked', { noticed: 3, complete: true })] }, labels), 'The mailbox was checked. New messages: 3.');
  assert.equal(
    script.mailCheckNotice({ result: 'checked', entries: [entry('a1', 'checked', { noticed: 2, complete: true }), entry('a2', 'rate_limited', { wait_seconds: 40 }), entry('a3', 'checked', { noticed: 17 })] }, labels),
    '2 of 3 mailboxes were checked. New messages: 19. Home: Gmail asked for a wait. It asked for 40 seconds. The next check tries again. Shop: checked in part, with more to come on the next check.',
  );
  assert.equal(script.mailCheckNotice({ result: 'checked', entries: [entry('a1', 'checked', { complete: true }), entry('a3', 'checked', { complete: true })] }, labels), 'All 2 mailboxes were checked. New messages: 0.');
  // When none was checked, it never says mail was checked.
  const none = script.mailCheckNotice({ result: 'checked', entries: [entry('a1', 'not_reachable'), entry('a2', 'setup_refused')] }, labels);
  assert.match(none, /^No mailbox could be checked, of 2\. Work: Gmail could not be reached\. /);
  assert.doesNotMatch(none, /were checked|was checked|New messages/);
  assert.equal(script.mailCheckNotice({ result: 'checked', entries: [] }, labels), 'No mailbox is connected.');
  assert.match(script.mailCheckNotice({ result: 'unavailable', description: 'The install did not answer.' }, labels), /^The install did not answer\. Try again in a moment\.$/);
});

test('the Mailboxes screen has one Check now, for every mailbox, and the Brief has none', async () => {
  assert.equal(page.match(/data-check-now/g)?.length, 1);
  const accounts = page.slice(page.indexOf('<section data-view="accounts"'), page.indexOf('</section>', page.indexOf('data-accounts>')));
  assert.ok(accounts.includes('data-check-now'), 'it is on the Mailboxes screen');
  const source = await readFile(path.join(publicFolder, 'app.js'), 'utf8');
  // Its one call checks every mailbox: no account is named.
  assert.deepEqual(source.match(/(?:call|change)\('mail_check'[^)]*\)/g), ["call('mail_check', {})"]);
  // It takes no request ID, so the script makes up none for it.
  assert.equal(script.CHANGES.includes('mail_check'), false);
});

test('after Google\'s return, the address picks one line from a fixed set and never the words', () => {
  assert.deepEqual(Object.keys(script.RETURNED_LINES).sort(), ['connected', 'invalid_input', 'refused', 'unavailable']);
  for (const name of Object.keys(script.RETURNED_LINES)) {
    assert.equal(script.returnedLine(name), script.RETURNED_LINES[name]);
  }
  // The line for a connect does not say connected: the list shows what is true.
  assert.equal(/\bis connected\b/.test(script.RETURNED_LINES.connected!), false);
  for (const name of ['', 'Your mailbox is connected', '<b>x</b>', 'toString', '__proto__', 'constructor']) {
    assert.equal(script.returnedLine(name), null, name);
  }
});

test("a message's original is opened only at Gmail's own address for one message", () => {
  const real = 'https://mail.google.com/mail/?authuser=box123456%40harbour-joinery.example#all/opn0001';
  assert.equal(script.gmailOriginal(real), real);
  // A spelling the install's connections never build is not opened, even one a browser reads as the same.
  assert.equal(script.gmailOriginal('https://mail.google.com:443/mail/?authuser=a%40b.example#all/A-b_9'), null);
  assert.equal(script.gmailOriginal('https://mail.google.com/mail/?authuser=a@b.example#all/A-b_9'), null);
  assert.equal(script.gmailOriginal('HTTPS://MAIL.GOOGLE.COM/mail/?authuser=a%40b.example#all/A-b_9'), null);
  // The account is a mailbox's mail address, by the shared account shape's rule.
  for (const mailbox of ['not-a-mailbox', 'a%20b%40c.example', 'a%40b', '%40b.example', 'a%40%40b.example', `${'a'.repeat(250)}%40b.example`]) {
    assert.equal(script.gmailOriginal(`https://mail.google.com/mail/?authuser=${mailbox}#all/opn0001`), null, mailbox);
  }
  for (const address of [
    'http://mail.google.com/mail/?authuser=a%40b.example#all/opn0001',
    'https://mail.google.com.evil.example/mail/?authuser=a%40b.example#all/opn0001',
    'https://evil.example/mail/?authuser=a%40b.example#all/opn0001',
    'https://mail.google.com:8443/mail/?authuser=a%40b.example#all/opn0001',
    'https://someone@mail.google.com/mail/?authuser=a%40b.example#all/opn0001',
    'https://someone:secret@mail.google.com/mail/?authuser=a%40b.example#all/opn0001',
    'https://mail.google.com/mail/u/0/?authuser=a%40b.example#all/opn0001',
    'https://mail.google.com/mail?authuser=a%40b.example#all/opn0001',
    'https://mail.google.com/mail/?authuser=a%40b.example&next=https://evil.example#all/opn0001',
    'https://mail.google.com/mail/?authuser=a%40b.example&authuser=c%40d.example#all/opn0001',
    'https://mail.google.com/mail/?authuser=#all/opn0001',
    'https://mail.google.com/mail/?other=a#all/opn0001',
    'https://mail.google.com/mail/#all/opn0001',
    'https://mail.google.com/mail/?authuser=a%40b.example',
    'https://mail.google.com/mail/?authuser=a%40b.example#inbox/opn0001',
    'https://mail.google.com/mail/?authuser=a%40b.example#all/opn0001/more',
    'https://mail.google.com/mail/?authuser=a%40b.example#all/opn%200001',
    `https://mail.google.com/mail/?authuser=a%40b.example#all/${'a'.repeat(201)}`,
    'javascript:alert(1)//https://mail.google.com/mail/?authuser=a#all/x',
    'data:text/html,<p>x</p>',
    '/mail/?authuser=a%40b.example#all/opn0001',
    '',
    null,
    7,
  ]) {
    assert.equal(script.gmailOriginal(address), null, String(address));
  }
});

test("a message's original is accepted exactly when it is an address the install's connections build: from any mailbox address and Gmail message ID they take, and never from one they refuse", async () => {
  const { originalAddress } = await import('../../connections/src/google.ts');
  const { isAccountAddress } = await import('../../../contracts/account.ts');
  const mailboxes = ['office@harbour-joinery.example', 'box1@b.example', 'a.b+c@d.e.example', 'ünïcode@dömain.example', `${'a'.repeat(240)}@b.example`, 'not-a-mailbox', 'a@b', '@b.example', 'a@@b.example', 'a b@c.example', `${'a'.repeat(250)}@b.example`];
  const ids = ['opn0001', '18c2f0a1b7d3e9f4', 'A-b_9', 'inbox', 'pm-work-0006', 'a'.repeat(200), 'a'.repeat(201), 'a/b', 'a b', 'a.b', ''];
  let built = 0;
  for (const mailbox of mailboxes) {
    for (const id of ids) {
      const address = originalAddress(mailbox, id);
      const takes = isAccountAddress(mailbox) && /^[A-Za-z0-9_-]{1,200}$/.test(id);
      assert.equal(address !== null, takes, `connections take ${mailbox} and ${id}`);
      if (address !== null) {
        built += 1;
        assert.equal(script.gmailOriginal(address), address, `${mailbox} ${id}`);
      } else {
        // The same shape, made by hand from what connections refuse, is refused here too.
        const url = new URL('https://mail.google.com/mail/');
        url.searchParams.set('authuser', mailbox);
        url.hash = `all/${id}`;
        assert.equal(script.gmailOriginal(url.href), null, `${mailbox} ${id}`);
      }
    }
  }
  assert.ok(built > 20);
});

test("a message's Source opens only a validated Gmail, Texts or matching Calls address, in a link", async () => {
  const source = (await readFile(path.join(publicFolder, 'app.js'), 'utf8')).replaceAll('\r\n', '\n');
  const messageSource = source.slice(source.indexOf('function messageSource('), source.indexOf('export const SOURCE_WORDS'));
  assert.equal(Array.from(messageSource.matchAll(/answer\.address/g)).length, 3);
  assert.ok(messageSource.includes('const address = gmailOriginal(answer.address);\n      const localText = address === null ? textOriginal(answer.address) : null;'));
  assert.ok(messageSource.includes('callOriginal(answer.address, message.message)'));
  assert.deepEqual(Array.from(messageSource.matchAll(/kind: 'open'/g)).length, 1, 'an external Gmail address to open is set in one place');
  assert.deepEqual(Array.from(messageSource.matchAll(/kind: 'open-text'/g)).length, 1, 'a local text address to open is set in one place');
  assert.deepEqual(Array.from(messageSource.matchAll(/kind: 'open-call'/g)).length, 1);
  const anchors = Array.from(messageSource.matchAll(/\bel\('a', \{([^}]+)\}\)/g), ([, attributes]) => [
    /\bhref: ([^,]+)/.exec(attributes!)?.[1],
    /\btext: '([^']+)'/.exec(attributes!)?.[1],
  ]);
  assert.deepEqual(anchors, [
    ['state.address', 'Open in Gmail'],
    ['state.address', 'Open in Texts'],
    ['state.address', 'Open in Calls'],
  ]);
  assert.ok(messageSource.includes("target: '_blank', rel: 'noopener noreferrer', referrerpolicy: 'no-referrer'"));
  assert.equal(/window\.open\b|location\.(assign|href|replace)/.test(messageSource), false);
});

test('a Calls original must be the exact internal address of the current source', async () => {
  const { callOriginal } = await import(pathToFileURL(path.join(publicFolder, 'calls.js')).href);
  assert.equal(callOriginal('/#/calls/currentcall?revision=0', 'currentcall'), '#/calls/currentcall?revision=0');
  for (const address of ['/#/calls/othercall?revision=1', '/#/calls/currentcall', '/#/calls/currentcall?revision=01', '/#/calls/currentcall?revision=%31', '/#/calls/currentcall?revision=1&revision=2', '/#/calls/currentcall?x=1', 'https://example.test/#/calls/currentcall',
    '/#/calls/currentcall/extra', '/#/texts/line/currentcall', '/#/calls/%63urrentcall', undefined]) {
    assert.equal(callOriginal(address, 'currentcall'), null);
  }
});

test('only Google\'s own permission page, or a page of this install, is opened', () => {
  const here = 'http://127.0.0.1:8787';
  assert.equal(script.googlePage('https://accounts.google.com/o/oauth2/v2/auth?state=x', here), 'https://accounts.google.com/o/oauth2/v2/auth?state=x');
  assert.equal(script.googlePage(`${here}/pretend-google/allow?state=x`, here), `${here}/pretend-google/allow?state=x`);
  for (const address of [
    'https://accounts.google.com.example/o/oauth2/v2/auth',
    'http://accounts.google.com/o/oauth2/v2/auth',
    'https://accounts.google.com/other',
    'https://somewhere.example/',
    'javascript:alert(1)',
    'not an address',
  ]) {
    assert.equal(script.googlePage(address, here), null, address);
  }
});

test('the client secret is typed into a hidden field, cleared once sent, and kept nowhere', async () => {
  const field = /<input\b[^>]*\bname="client_secret"[^>]*>/.exec(page)?.[0] ?? '';
  assert.match(field, /type="password"/);
  assert.match(field, /autocomplete="off"/);
  const source = await readFile(path.join(publicFolder, 'app.js'), 'utf8');
  for (const keeper of ['sessionStorage', 'indexedDB', 'document.cookie', 'history.pushState', 'history.replaceState']) {
    assert.equal(source.includes(keeper), false, keeper);
  }
  // IndexedDB is named in one place only, the Mail tab's cache in mail.js,
  // which keeps mail this device has shown for a day at most: its own tests
  // say what it keeps. Nothing else of the screen keeps anything there.
  const mailSource = await readFile(path.join(publicFolder, 'mail.js'), 'utf8');
  assert.equal(mailSource.match(/indexedDB/g)?.length, 2, 'mail.js names IndexedDB in deviceBackend and wipeDevice only');
  for (const keeper of ['sessionStorage', 'localStorage', 'document.cookie']) {
    assert.equal(mailSource.includes(keeper), false, keeper);
  }
  // The browser's own storage keeps the grid's layout and nothing else: it is
  // used only in the layout's one keeper, which the grid's tests read.
  const keeper = source.slice(source.indexOf('function layoutStore('), source.indexOf('function screenIs('));
  assert.equal(source.replace(keeper, '').includes('localStorage'), false, 'localStorage outside the layout keeper');
  const submitConnect = /async function submitConnect[\s\S]*?\n}/.exec(source)?.[0] ?? '';
  assert.match(submitConnect, /querySelector\('\[name="client_secret"\]'\)\.value = ''/);
  assert.equal(/location|hash|drafts/.test(submitConnect), false);
  // The set-up entered again for one mailbox: the same hidden field, cleared once sent.
  const setupForm = /function setupForm[\s\S]*?\n}/.exec(source)?.[0] ?? '';
  assert.match(setupForm, /name: 'client_secret', type: 'password', autocomplete: 'off'/);
  assert.match(setupForm, /secret\.value = ''/);
  assert.equal(/location|hash|drafts/.test(setupForm), false);
});

test("a message's Source gives exact wording for unavailable sources and invalid original addresses", () => {
  assert.deepEqual(script.SOURCE_WORDS, {
    gone: 'Source no longer available',
    gone_now: 'Gmail no longer has this message. The matter keeps its summary, quote and history.',
    invalid_address: 'The install returned an invalid original address. Nothing was opened.',
    // source_open's unknown_message: no record of the message's source has that ID. It says nothing of the link.
    unknown_message: 'The record of where this message came from could not be found.',
  });
});

test('every request goes through one place, and that one place ends the session on every answer that no one is signed in or that this device signed out', async () => {
  const source = (await readFile(path.join(publicFolder, 'app.js'), 'utf8')).replaceAll('\r\n', '\n');
  const send = source.slice(source.indexOf('async function send('), source.indexOf('async function call('));
  // The only request the script makes, and it is in `send`.
  assert.deepEqual(Array.from(source.matchAll(/\bfetch\(/g)).length, 1);
  assert.ok(send.includes('const { path, init } = requestFor(operation, input);'));
  assert.ok(send.includes('await fetch(path, signal === undefined ? init : { ...init, signal });'));
  // `call`, and through it `change`, every view and control, and Settings'
  // and Mailboxes' forms all send through it.
  assert.ok(source.includes('  return send(operation, sent);\n}'));
  assert.ok(source.includes('const attempt = () => send(operation, sent, timeout === undefined ? undefined : AbortSignal.timeout(timeout));'));
  assert.ok(source.includes('const answer = await send(form.dataset.operation, input);'));
  // One shared start, and an answer for a view that has been left is not drawn.
  assert.ok(/async function startConnect\(input, output, current = \(\) => true\) \{\s+const answer = await call\('account_connect_start', input\);\s+if \(endedAnswer\(answer\) \|\| !current\(\)\) \{\s+return;\s+\}/.test(source));
  // A refusal and an acknowledged sign-out both return to sign-in. Only
  // the acknowledgement is broadcast as confirmed. A successful sign-in
  // retires the previous session without redirecting to sign-in. A refusal in
  // a session already ended only shows sign-in: it must not end the session a
  // sign-in is beginning.
  assert.match(send, /if \(answer\?\.result === 'not_signed_in'\) \{/);
  assert.match(send, /if \(drawn\.ended === session && beginning > 0\) \{\s*refusedWhileBeginning = true;\s*location\.hash = SIGN_IN_FIRST;\s*\} else \{\s*signInFirst\(\);/);
  assert.match(send, /else if \(answer\?\.result === 'signed_out'\) \{\s*signInFirst\(\{ confirmedSignOut: true \}\);/);
  assert.match(send, /else if \(beginsSession\(operation, input, answer\)\) \{\s*forgetSession\(\{ began: true \}\);/);
  // A refused sign-in or password form proves no session, and does not revive
  // the one the screen already ended.
  assert.match(send, /if \(!SESSION_OPERATIONS\.includes\(operation\)\) drawn\.ended = -1;/);
  const signIn = source.slice(source.indexOf('function signInFirst('), source.indexOf('export const SIGN_IN_FIRST'));
  assert.match(signIn, /forgetSession\(options\);\s*location\.hash = SIGN_IN_FIRST;/);
  // What forgetting takes away includes the list of lanes made from an answer.
  const forget = source.slice(source.indexOf('function forgetSession('), source.indexOf('function signInFirst('));
  assert.ok(forget.includes("document.getElementById('lanes-in-use')?.remove();"));
  // The session it took away is kept, except when a new session began.
  assert.match(forget, /drawn\.ended = began \? -1 : drawn\.session;/);
});

test('nothing an operation returns is written into the page as HTML', async () => {
  const source = await readFile(path.join(publicFolder, 'app.js'), 'utf8');
  for (const way of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'createContextualFragment', 'DOMParser', 'srcdoc']) {
    assert.equal(source.includes(way), false, `app.js uses ${way}`);
  }
});

test('a lane is shown with a capital and stored in lowercase, and each main action has its word', () => {
  // A row's words, its timing or due date and who owes it are in test/grid.test.ts.
  assert.equal(script.laneName('job-114'), 'Job 114');
  assert.equal(script.laneName('work'), 'Work');
  assert.equal(script.laneOf(' Home Office '), 'home-office');
  // The three main actions have a button, and none has no word for later.
  assert.deepEqual(Object.keys(script.MAIN_ACTION_NAMES).sort(), ['contact', 'reply', 'schedule']);
  assert.deepEqual(Object.keys(script.MAIN_ACTION_LATER).sort(), ['contact', 'reply', 'schedule']);
});

test('Undo puts a matter back as it was, a snooze still to come included, and is never offered when it would change nothing', () => {
  const now = new Date('2026-12-02T12:00:00Z');
  const later = '2026-12-03T08:00:00Z';
  const gone = '2026-12-01T08:00:00Z';
  assert.deepEqual(script.undoInput({ state: 'open', snoozed_until: null }, now), { to: 'open' });
  assert.deepEqual(script.undoInput({ state: 'waiting', snoozed_until: null }, now), { to: 'waiting' });
  // Back on the Brief from a snooze still to come: Undo puts the same snooze back.
  assert.deepEqual(script.undoInput({ state: 'snoozed', snoozed_until: later }, now), { to: 'snoozed', until: later });
  // A snooze whose time has come had put it on the Brief: Undo leaves it open.
  assert.deepEqual(script.undoInput({ state: 'snoozed', snoozed_until: gone }, now), { to: 'open' });

  const changed = { result: 'changed' };
  const snoozed = { state: 'snoozed', snoozed_until: later };
  assert.equal(script.offersUndo(snoozed, changed, { to: 'open' }, now), true);
  assert.equal(script.offersUndo({ state: 'open', snoozed_until: null }, changed, { to: 'done' }, now), true);
  // Nothing changed, or Undo would ask for what was just set: no Undo.
  assert.equal(script.offersUndo({ state: 'open', snoozed_until: null }, { result: 'already_so' }, { to: 'done' }, now), false);
  assert.equal(script.offersUndo({ state: 'snoozed', snoozed_until: gone }, changed, { to: 'open' }, now), false);
  assert.equal(script.offersUndo(snoozed, changed, { to: 'snoozed', until: later }, now), false);
});

test('an agent name the kept list lacks is loaded again once, and if it is still missing the name could not be loaded', async () => {
  const loads: number[] = [];
  const fresh = new Map([['agent:a1', 'sorter'], ['agent:a2', 'reader']]);
  const load = async () => {
    loads.push(1);
    return fresh;
  };
  const kept = new Map([['agent:a1', 'sorter']]);
  // The kept list holds every name: nothing is loaded.
  assert.equal(await script.agentNamesFor(['you', 'agent:a1'], kept, load), kept);
  assert.equal(loads.length, 0);
  // A name is missing: the list is loaded once more.
  assert.equal(await script.agentNamesFor(['agent:a2', 'agent:a1'], kept, load), fresh);
  assert.equal(loads.length, 1);
  // Nothing kept: loaded. A failed load is null, and names then say so.
  assert.equal(await script.agentNamesFor(['agent:a1'], null, async () => null), null);
  assert.equal(script.whoName('agent:a3', fresh), 'An agent whose name could not be loaded');
});

test("a matter's page has Done unless the matter is done or dismissed, and never shows a snooze whose time has gone", () => {
  const now = new Date('2026-12-02T12:00:00Z');
  const later = '2026-12-03T08:00:00Z';
  const gone = '2026-12-01T08:00:00Z';
  for (const state of ['open', 'waiting'] as const) {
    assert.equal(script.pageState({ state, snoozed_until: null }, now).main, 'done', state);
  }
  assert.equal(script.pageState({ state: 'open', snoozed_until: null }, now).offerBack, false);
  assert.equal(script.pageState({ state: 'waiting', snoozed_until: null }, now).offerBack, true);
  const snoozed = script.pageState({ state: 'snoozed', snoozed_until: later }, now);
  assert.deepEqual([snoozed.main, snoozed.offerBack], ['done', true]);
  assert.match(snoozed.badge, /^Snoozed until /);
  // Its time has come: it is on the Brief, and the page says so.
  assert.deepEqual(script.pageState({ state: 'snoozed', snoozed_until: gone }, now), { badge: 'On the Brief', kind: 'open', main: 'done', offerBack: false });
  for (const state of ['done', 'dismissed'] as const) {
    const shown = script.pageState({ state, snoozed_until: null }, now);
    assert.deepEqual([shown.main, shown.offerBack], ['reopen', false], state);
  }
});

test('an empty Brief says so, and so does an empty Waiting', async () => {
  assert.equal(script.emptyLine(false), 'Nothing needs you right now.');
  assert.equal(script.emptyLine(true), 'Nothing is marked waiting.');
  // It is the line the Brief shows when brief_list returned no matter.
  const source = (await readFile(path.join(publicFolder, 'app.js'), 'utf8')).replaceAll('\r\n', '\n');
  assert.ok(source.includes("if (total === 0) {\n    state.textContent = view.show === 'history' ? 'No completed or dismissed matters.' : emptyLine(view.show === 'waiting');"));
});

test('a name that could not be loaded is not shown as gone', () => {
  assert.equal(script.personName({ result: 'person', person: { id: 'p1', name: 'A made-up neighbour', confirmed: 'no' } }), 'A made-up neighbour');
  assert.equal(script.personName({ result: 'unknown_person' }), 'A person no longer on record');
  for (const result of ['unavailable', 'not_signed_in', 'not_allowed']) {
    assert.equal(script.personName({ result }), 'A name that could not be loaded', result);
  }
  const agents = new Map([['agent:a1', 'sorter']]);
  assert.equal(script.whoName('agent:a1', agents), 'Agent sorter');
  assert.equal(script.whoName('agent:a2', agents), 'An agent whose name could not be loaded');
  assert.equal(script.whoName('agent:a1', null), 'An agent whose name could not be loaded');
  assert.equal(script.whoName('you', null), 'You');
});

test('the freshness lines say how fresh each account is, count to sort and held by account, and never show a status that could not be loaded as nothing', () => {
  const agents = new Map([['agent:a1', 'sorter']]);
  const at = '2026-12-02T14:10:00.000Z';
  const sorted = { at, by: 'agent:a1', run: 'r1' };
  const account = (name: string, over: Record<string, unknown> = {}) => ({ account: name, waiting: 0, held: 0, last_complete_sort: sorted, last_attempt: { at, ended: 'finished', complete: true, by: 'agent:a1', run: 'r1' }, ...over });
  const lines = (accounts: unknown[], run: unknown = null) => script.freshnessLines({ result: 'status', accounts, run }, agents);

  // Every account was last sorted by the same run: one line, and the counts.
  const fresh = lines([account('home'), account('work')]);
  assert.deepEqual(fresh.map((line) => line.kind), ['sorted', 'counts']);
  assert.match(fresh[0]!.text, /^Last complete sort .+ \(Agent sorter\)$/);
  assert.deepEqual([fresh[1]!.text, fresh[1]!.held, fresh[1]!.heldText], ['To sort 0', 0, 'Held 0']);

  // What is still to sort is counted by account, and so is what is held.
  // The word is "To sort": Waiting is the chip above, for matters the person
  // marked waiting.
  const counted = lines([account('home', { waiting: 1, held: 2 }), account('work', { waiting: 2, held: 1 })]);
  assert.deepEqual([counted[1]!.text, counted[1]!.held, counted[1]!.heldText], ['To sort 3: Home 1, Work 2', 3, 'Held 3: Home 2, Work 1']);
  const oneSide = lines([account('home', { held: 1 }), account('work', { waiting: 2 })]);
  assert.deepEqual([oneSide[1]!.text, oneSide[1]!.heldText], ['To sort 2: Work 2', 'Held 1: Home 1']);
  // A mailbox with a label is named by it; one without, by its ID.
  const named = script.freshnessLines({ result: 'status', accounts: [account('a1b2', { waiting: 1 }), account('c3d4', { waiting: 2, last_complete_sort: null })], run: null }, agents, new Map([['a1b2', 'Shop mail']]));
  assert.deepEqual(named.map((line) => line.text.replace(/sort .+\)$/, 'sort')), ['Shop mail: last complete sort', 'C3d4: never completely sorted', 'To sort 3: Shop mail 1, C3d4 2']);
  assert.equal(fresh.concat(counted, oneSide).some((line) => /Waiting/.test(`${line.text} ${line.heldText ?? ''}`)), false);

  // Accounts that differ each get a line, and one never completely sorted says so.
  const mixed = lines([account('home', { last_complete_sort: null, last_attempt: null }), account('work')]);
  assert.deepEqual(mixed.map((line) => line.kind), ['sorted', 'sorted', 'counts']);
  assert.equal(mixed[0]!.text, 'Home: never completely sorted');
  assert.match(mixed[1]!.text, /^Work: last complete sort /);
  assert.equal(lines([account('home', { last_complete_sort: null })])[0]!.text, 'Never completely sorted');
  assert.deepEqual(lines([account('home', { last_complete_sort: null }), account('work', { last_complete_sort: null })]).map((line) => line.kind), ['sorted', 'counts']);

  // Two accounts share a line only when it is the same sort. Two different
  // sorts whose times print alike, to the minute, keep a line each: a later
  // run in the same minute, another caller, or another run at the same time.
  const sameMinute = { at: '2026-12-02T14:10:40.000Z', by: 'agent:a1', run: 'r2' };
  assert.equal(script.freshnessLines({ result: 'status', accounts: [account('home')], run: null }, agents)[0]!.text.replace(/^Last/, 'last'), script.freshnessLines({ result: 'status', accounts: [account('home', { last_complete_sort: sameMinute })], run: null }, agents)[0]!.text.replace(/^Last/, 'last'));
  for (const other of [sameMinute, { ...sorted, run: 'r9' }, { ...sorted, by: 'you' }]) {
    const apart = lines([account('home'), account('work', { last_complete_sort: other })]);
    assert.deepEqual(apart.map((line) => line.kind), ['sorted', 'sorted', 'counts'], JSON.stringify(other));
    assert.match(apart[0]!.text, /^Home: last complete sort /);
    assert.match(apart[1]!.text, /^Work: last complete sort /);
  }

  // A last attempt that left mail to sort is said, so a partial sort never
  // reads as a finished one.
  const partial = lines([account('work', { waiting: 4, last_attempt: { at, ended: 'timed_out', complete: false, by: 'agent:a1', run: 'r2' } })]);
  assert.deepEqual(partial.map((line) => line.kind), ['sorted', 'counts', 'attempt']);
  assert.match(partial[2]!.text, /^Work: the last sort timed out .+ and left mail to sort$/);
  assert.equal(lines([account('work', { last_attempt: { at, ended: 'stopped', complete: false, by: 'you', run: 'r2' } })]).some((line) => line.kind === 'attempt'), false);

  // A running sort is shown, with its run, so that Stop stops that run and no other.
  const running = lines([account('work', { waiting: 1 })], { id: 'r3', by: 'agent:a1', started_at: at });
  assert.deepEqual([running.at(-1)!.kind, running.at(-1)!.run], ['run', 'r3']);
  assert.match(running.at(-1)!.text, /^A sort is running \(Agent sorter\), since /);

  // No mail yet, and a status that could not be loaded, each say so.
  assert.deepEqual(lines([]), [{ kind: 'none', text: 'No mail is known to this install yet.' }]);
  for (const result of ['unavailable', 'not_allowed']) {
    assert.deepEqual(script.freshnessLines({ result }, agents), [{ kind: 'unknown', text: 'How fresh the Brief is could not be loaded.' }]);
  }
});

test('the status bar has an item for each mailbox and one for sorting, each with a short word, in the attention colour when it needs the person, and its lines in full', () => {
  const agents = new Map([['agent:a1', 'sorter']]);
  const at = '2026-12-02T14:10:00.000Z';
  const later = '2026-12-02T14:40:00.000Z';
  const sorted = { at, by: 'agent:a1', run: 'r1' };
  const finished = { at, ended: 'finished', complete: true, by: 'agent:a1', run: 'r1' };
  const work = { id: 'a1', label: 'Work', address: 'office@harbour-joinery.example', state: 'connected', state_at: at };
  const home = { ...work, id: 'a2', label: 'Home', address: 'robin@mailbox.example' };
  const account = (id: string, over: Record<string, unknown> = {}) => ({ account: id, waiting: 0, held: 0, last_complete_sort: sorted, last_attempt: finished, last_mail_check: { at, by: 'you' }, last_mail_attempt: null, ...over });
  const status = (accounts: unknown[], run: unknown = null) => ({ result: 'status', accounts, run });
  const labels = new Map([['a1', 'Work'], ['a2', 'Home']]);
  const shape = (items: StatusItem[]) => items.map((item) => [item.key, item.name, item.attention]);

  // Two mailboxes and sorting, each an item. A mailbox whose last try did not
  // finish needs the person; one still looking back does not.
  const refused = { at: later, result: 'setup_refused', complete: false, by: 'diligent' };
  const looking = { reached: '2026-11-30T14:10:00.000Z', reaches: '2026-11-02T14:10:00.000Z' };
  const two = script.statusItems(status([account('a1', { waiting: 1, last_mail_attempt: refused }), account('a2', { look_back: looking })]), [work, home], agents, labels);
  assert.deepEqual(shape(two), [['mail:a1', 'Work', true], ['mail:a2', 'Home', false], ['sorting', 'Sorting', false]]);
  assert.deepEqual(two.map((item) => item.short), ['last try did not finish', 'still looking back', 'to sort 1 · held 0']);
  // On hover each item says its lines in full: a mailbox its mail line, and
  // sorting its freshness lines, the held count beside the count to sort.
  assert.match(script.statusTitle(two[0]!), /^Work: mail last checked .+; last try .+: Google refused its Google set-up$/);
  assert.match(script.statusTitle(two[1]!), /^Home: mail last checked .+; still looking back, so far to .+$/);
  assert.match(script.statusTitle(two[2]!), /^Last complete sort .+ \(Agent sorter\)\nTo sort 1: Work 1 · Held 0$/);
  assert.deepEqual(two[2]!.lines.map((line) => line.kind), ['sorted', 'counts']);

  // Checked to the end, and never checked: what the short word says.
  const plain = script.statusItems(status([account('a1'), account('a2', { last_mail_check: null })]), [work, home], agents, labels);
  assert.match(plain[0]!.short, /^checked .+/);
  assert.equal(plain[1]!.short, 'not checked yet');
  assert.deepEqual(shape(plain).map(([, , attention]) => attention), [false, false, false]);

  // A held message, a sort that left mail to sort, and a status that could
  // not be loaded each put sorting in the attention colour.
  const held = script.statusItems(status([account('a1', { held: 2 })]), [work], agents, labels).at(-1)!;
  assert.deepEqual([held.attention, held.short], [true, 'to sort 0 · held 2']);
  const left = script.statusItems(status([account('a1', { waiting: 3, last_attempt: { ...finished, ended: 'stopped', complete: false } })]), [work], agents, labels).at(-1)!;
  assert.equal(left.attention, true);
  assert.ok(left.lines.some((line) => line.kind === 'attempt'));
  const unknown = script.statusItems({ result: 'unavailable' }, [work], agents, labels);
  assert.deepEqual(shape(unknown), [['sorting', 'Sorting', true]]);
  assert.equal(unknown[0]!.short, 'not known');
  // A running sort is said in the short word, and its line keeps its run for Stop.
  const running = script.statusItems(status([account('a1', { waiting: 1 })], { id: 'r3', by: 'agent:a1', started_at: at }), [work], agents, labels).at(-1)!;
  assert.equal(running.short, 'to sort 1 · held 0 · a sort is running');
  assert.equal(running.lines.at(-1)!.run, 'r3');

  // No mailbox connected, none or only disconnected ones: the bar starts with
  // an item that says so and needs the person. Mailboxes that could not be
  // loaded say nothing of the kind.
  for (const mailboxes of [[], [{ ...work, state: 'disconnected' }]]) {
    const none = script.statusItems(status([]), mailboxes, agents, labels);
    assert.deepEqual(shape(none), [['setup', 'No mailbox is connected yet.', true], ['sorting', 'Sorting', false]]);
  }
  assert.deepEqual(shape(script.statusItems(status([account('a1')]), null, agents, labels)).map(([key]) => key), ['mail:a1', 'sorting']);
});

test('each setting says what it is now in words, and that it could not be loaded when the settings could not be', () => {
  const words = script.settingWords({ result: 'settings', settings: { handover_level: 'full', mail_check_minutes: 15, lanes: ['work', 'home-jobs'], mail_look_back_days: 14 } });
  assert.deepEqual(words, { handover_level: 'full: the words of each message', mail_check_minutes: 'every 15 minutes', lanes: 'Work, Home jobs', mail_look_back_days: '14 days' });
  assert.deepEqual(script.settingWords({ result: 'settings', settings: { handover_level: 'reference', mail_check_minutes: 60, lanes: [], mail_look_back_days: 1 } }), {
    handover_level: 'reference: only its IDs',
    mail_check_minutes: 'every hour',
    lanes: 'none picked',
    mail_look_back_days: '1 day',
  });
  for (const result of ['unavailable', 'not_allowed', 'session_ended']) {
    assert.equal(script.settingWords({ result }), null);
  }
  // Each setting the page shows beside its control is one these words name,
  // and each sits in the form that changes that setting.
  const shown = Array.from(page.matchAll(/<form\b[^>]*\bdata-operation="settings_set"[^>]*>([\s\S]*?)<\/form>/g), ([, body]) => [
    /data-setting-now="([a-z_]+)"/.exec(body!)?.[1],
    /<(?:input|select)\b[^>]*\bname="([a-z_]+)"/.exec(body!)?.[1],
  ]);
  assert.deepEqual(shown, [...Object.keys(words!).map((name) => [name, name]), ['lanes', 'lanes']]);
});

test('Stop names the run its line showed, so a stale Stop can never stop a later run', async () => {
  const source = (await readFile(path.join(publicFolder, 'app.js'), 'utf8')).replaceAll('\r\n', '\n');
  // The button is made with the run of the line it stands on, and the call
  // sends that run and nothing kept from elsewhere.
  assert.ok(source.includes("onclick: () => void stopRun(line.run) }));"));
  const stop = source.slice(source.indexOf('async function stopRun(run) {'), source.indexOf('// The held list:'));
  assert.ok(stop.includes("const answer = await change('sort_stop', { run });"));
  assert.equal(Array.from(source.matchAll(/'sort_stop'/g)).length, 2, 'sort_stop is called in one place, and listed once among the changes');
  // The operation takes the run, and needs it.
  const operation = operationList.find((one) => one.name === 'sort_stop')!;
  assert.deepEqual([Object.keys(operation.input), operation.input.run!.required], [['run'], true]);
});

test('a held message is shown by its account, its time, its reason and who held it', () => {
  const agents = new Map([['agent:a1', 'sorter']]);
  const line = script.heldLine({ account: 'work', kind: 'mail', happened_at: '2026-12-02T14:10:00.000Z', reason: 'It does not say which job.', held_by: 'agent:a1', held_at: '2026-12-02T15:00:00.000Z' }, agents);
  assert.match(line.title, /^Work mail from /);
  assert.equal(line.reason, 'It does not say which job.');
  assert.match(line.by, /^Held by Agent sorter, /);
});

test('what the person is typing is kept across a redraw, and the control says when the matter changed underneath', async () => {
  const drafts = new Map<string, { value: string; version: number }>();
  script.keepDraft(drafts, 'm1:title', 'A title half ty', 3);
  script.keepDraft(drafts, 'm1:title', 'A title half typed', 3);
  assert.deepEqual(drafts.get('m1:title'), { value: 'A title half typed', version: 3 });
  // The matter is still at the version the draft was begun on: nothing to say.
  assert.equal(script.draftNote(drafts.get('m1:title'), 3), null);
  // The page was redrawn on a newer version. The draft keeps the version it
  // was begun on, however much more is typed, so the control says so.
  script.keepDraft(drafts, 'm1:title', 'A title half typed, and more', 4);
  assert.deepEqual(drafts.get('m1:title'), { value: 'A title half typed, and more', version: 3 });
  assert.equal(script.draftNote(drafts.get('m1:title'), 4), 'This matter changed while you were typing. What you typed is kept.');
  assert.equal(script.draftNote(undefined, 4), null);

  // A change the page made itself moves that matter's drafts on with it, so
  // the control speaks up only for a change made elsewhere: by an agent, or
  // on another device. A draft that was already behind stays behind.
  const mine = new Map([
    ['m1:notes', { value: 'Typing notes', version: 5 }],
    ['m1:title', { value: 'Begun earlier', version: 4 }],
    ['m2:notes', { value: 'Another matter', version: 5 }],
  ]);
  // A change that landed further on than the next version, such as Done
  // made after someone else's edit, or one that changed nothing on a matter
  // that moved on, moves no draft: the control says the matter changed.
  script.rebaseDrafts(mine, 'm1', 5, 7);
  assert.deepEqual([...mine.values()].map((draft) => draft.version), [5, 4, 5]);
  assert.equal(script.draftNote(mine.get('m1:notes'), 7), 'This matter changed while you were typing. What you typed is kept.');
  script.rebaseDrafts(mine, 'm1', 5, 5);
  assert.deepEqual([...mine.values()].map((draft) => draft.version), [5, 4, 5]);
  script.rebaseDrafts(mine, 'm1', 5, 4);
  assert.deepEqual([...mine.values()].map((draft) => draft.version), [5, 4, 5]);
  // Across exactly the one change the page made, it moves on.
  script.rebaseDrafts(mine, 'm1', 5, 6);
  assert.deepEqual([...mine.values()].map((draft) => draft.version), [6, 4, 5]);
  assert.equal(script.draftNote(mine.get('m1:notes'), 6), null);
  assert.notEqual(script.draftNote(mine.get('m1:title'), 6), null);

  // The page's own code: a field's control keeps a draft as it is typed and
  // opens again with it on a redraw, and Cancel lets it go.
  const source = (await readFile(path.join(publicFolder, 'app.js'), 'utf8')).replaceAll('\r\n', '\n');
  const editable = source.slice(source.indexOf('function editable('), source.indexOf('async function renderMatter('));
  assert.match(editable, /field\.addEventListener\('input', \(\) => \{\s+if \(session !== drawn\.session\) return;\s+keepDraft\(view\.drafts, key, field\.value, draftVersion\(\)\);/);
  assert.ok(editable.includes('const kept = view.drafts.get(key);') && editable.includes('open(kept);'));
  // The one place a draft is dropped outright is Cancel.
  assert.equal(Array.from(source.matchAll(/view\.drafts\.delete\(/g)).length, 1);
  assert.ok(/cancel\.addEventListener\('click', \(\) => \{\s+view\.drafts\.delete\(key\);/.test(editable));
  const save = source.slice(source.indexOf('async function save(field, value, sent)'), source.indexOf('async function setState('));
  // A conflict belongs to the current matter and draft. Say it by the
  // editor when replacing the notice would discard another action's feedback.
  assert.match(save, /answer\.result === 'changed_since'\) \{\s+if \(box\.getAttribute\('data-shows'\) === matter\.id && view\.drafts\.get\(key\) === sent\.draft\)/);
  assert.match(save, /const description = answer\.field === undefined \? 'Someone changed this matter first\. What you typed is kept\.' :/);
  assert.match(save, /if \(document\.querySelector\('\[data-notice\]'\)\.hidden\) showNotice\(description\);\s+else sent\.draft\.refusal = \{ description \};/);
  // Saves rebase on their own. All disposition changes share one confirmation path.
  const rebase = 'rebaseDrafts(view.drafts, matter.id, matter.version, answer.matter.version);';
  assert.ok(save.includes(rebase));
  const other = source.slice(source.indexOf('function otherMatterChange('), source.indexOf('export function pageState('));
  assert.ok(other.includes('write.confirmed = confirmed;') && other.includes('return runMatterWrite(write);'));
  assert.match(source, /await otherMatterChange\(matter, input, owner, \(answer, predecessor\) => \{\s+showMatterNotice\(answer\.result === 'changed' \? words : answer\.description, matter, answer, input, owner, predecessor\);/);
  assert.ok(source.includes("await otherMatterChange(matter, input, box.closest('[data-scroll]'));"));
  // The bounded write rebases and draws counts only from its confirmed change.
  const write = source.slice(source.indexOf('async function runMatterWrite('), source.indexOf('function markDone('));
  assert.match(write, /const changed = answer\.result === 'changed';\s+if \(changed\) \{[\s\S]*?rebaseDrafts\(view\.drafts, id, base\.version, answer\.matter\.version\);\s+advanceMatterEditors\(id, base\.version, answer\.matter\.version\);/);
  const fitConfirmedRetry = /if \(retry && changed && action === 'Done' && noticeUndoes\(id\) && focus\.intent === briefScrollIntent && focus\.route === location\.hash\) \{\s+const undo = document\.querySelector\('\[data-notice-undo\]'\);\s+const active = document\.activeElement;\s+fitRecoveryAction\(active\?\.closest\('\[data-recovery-request\]'\) \? active : undo, undo\);\s+\}/;
  // The receipt releases the write before the guarded focus fit and before drawing.
  assert.match(write, new RegExp([
    /const counts = confirmedBriefCounts\(write, answer, observed\);[\s\S]*?releaseMatterWrite\(write\);\s+/.source,
    fitConfirmedRetry.source,
    /\s+const drawing = rerender\(counts, \{ stateRefresh: true, keepMatter, afterBrief \}\);/.source,
  ].join('')));
  const undo = source.slice(source.indexOf('function showMatterNotice('), source.indexOf('function otherMatterChange('));
  assert.ok(undo.includes("newMatterWrite(answer.matter, null, 'Undo', owner)"));
  assert.ok(undo.includes('return runMatterWrite(write);'));
});

test('a save that was made lets a draft go only when nothing more was typed while it was on its way', async () => {
  // The control stays open while a save is on its way. The person types more.
  const drafts = new Map<string, { value: string; version: number }>();
  script.keepDraft(drafts, 'm1:notes', 'Ring her', 3);
  const draft = drafts.get('m1:notes')!;
  const sent = { draft, value: draft.value };
  script.keepDraft(drafts, 'm1:notes', 'Ring her before Friday', 3);
  // A draft is one object from its first keystroke until it is let go.
  assert.equal(drafts.get('m1:notes'), draft);
  // The save of "Ring her" comes back, made, as version 4. What was typed
  // since is kept, and counts as begun on the version the save made, so the
  // control does not say the matter changed elsewhere.
  script.settleDraft(drafts, 'm1:notes', sent, 'changed', 4);
  assert.deepEqual(drafts.get('m1:notes'), { value: 'Ring her before Friday', version: 4 });
  assert.equal(script.draftNote(drafts.get('m1:notes'), 4), null);
  // Saved again with nothing typed since: now it is let go.
  script.settleDraft(drafts, 'm1:notes', { draft, value: 'Ring her before Friday' }, 'changed', 5);
  assert.equal(drafts.has('m1:notes'), false);
  // A save with no draft at all changes nothing.
  script.settleDraft(drafts, 'm1:notes', { draft: undefined, value: 'anything' }, 'changed', 6);
  assert.equal(drafts.size, 0);

  // The page's own code: a save settles the very draft it was sent from,
  // against what that draft held when the save was sent, and each field
  // hands that over.
  const source = (await readFile(path.join(publicFolder, 'app.js'), 'utf8')).replaceAll('\r\n', '\n');
  const save = source.slice(source.indexOf('async function save(field, value, sent)'), source.indexOf('async function setState('));
  assert.ok(save.includes('settleDraft(view.drafts, key, sent, answer.result, answer.matter.version);'));
  assert.equal(save.includes('view.drafts.delete'), false);
  assert.equal(Array.from(source.matchAll(/save: \(value, sent\) => save\('(title|kind|lane|due|notes)', [^)]*\)?, sent\),/g)).length, 5);
  const editable = source.slice(source.indexOf('function editable('), source.indexOf('async function renderMatter('));
  assert.match(editable, /keepDraft\(view\.drafts, key, field\.value, draftVersion\(\)\);\s+const draft = view\.drafts\.get\(key\);[\s\S]*?if \(olderDisposition\(matter\) \|\| draft\.saving === true\) return;[\s\S]*?void save\(field\.value, \{ draft, value: field\.value \}\);/);
});

test('a late save settles only the draft it was sent from: a draft begun afresh is left, and a save that changed nothing moves no draft on', () => {
  // A save is on its way. The person cancels, opens the field again and
  // types the very same words: that is a new draft, and the save's answer
  // leaves it.
  const drafts = new Map<string, { value: string; version: number }>();
  script.keepDraft(drafts, 'm1:title', 'Pay the yard', 3);
  const first = { draft: drafts.get('m1:title'), value: 'Pay the yard' };
  drafts.delete('m1:title');
  script.keepDraft(drafts, 'm1:title', 'Pay the yard', 3);
  const again = drafts.get('m1:title')!;
  script.settleDraft(drafts, 'm1:title', first, 'changed', 4);
  assert.equal(drafts.get('m1:title'), again, 'the draft begun afresh is kept');
  assert.deepEqual(again, { value: 'Pay the yard', version: 3 });
  // With other words typed afresh, the same.
  script.keepDraft(drafts, 'm1:title', 'Pay the yard today', 3);
  script.settleDraft(drafts, 'm1:title', first, 'changed', 4);
  assert.deepEqual(drafts.get('m1:title'), { value: 'Pay the yard today', version: 3 });

  // A draft begun on version 2, sent from a page drawn at version 3 with the
  // value the matter already has, and more typed while the save was on its
  // way. The save changed nothing: the draft is not moved on, so its control
  // still says the matter changed while the person was typing.
  const stale = new Map<string, { value: string; version: number }>();
  script.keepDraft(stale, 'm2:title', 'Brannock Stone invoice 318', 2);
  const sent = { draft: stale.get('m2:title'), value: 'Brannock Stone invoice 318' };
  script.keepDraft(stale, 'm2:title', 'Brannock Stone invoice 318, paid', 3);
  script.settleDraft(stale, 'm2:title', sent, 'already_so', 3);
  assert.deepEqual(stale.get('m2:title'), { value: 'Brannock Stone invoice 318, paid', version: 2 });
  assert.equal(script.draftNote(stale.get('m2:title'), 3), 'This matter changed while you were typing. What you typed is kept.');
  // With nothing more typed, the draft holds what the matter already has: it is let go.
  script.keepDraft(stale, 'm2:title', 'Brannock Stone invoice 318', 3);
  script.settleDraft(stale, 'm2:title', sent, 'already_so', 3);
  assert.equal(stale.has('m2:title'), false);
});

test('a control with no note holds no stray text', async () => {
  // A native append turns a null into the word "null". Only the notes there
  // are are appended.
  const source = (await readFile(path.join(publicFolder, 'app.js'), 'utf8')).replaceAll('\r\n', '\n');
  const editable = source.slice(source.indexOf('function editable('), source.indexOf('async function renderMatter('));
  assert.ok(editable.includes('.filter((one) => one !== null);'));
  assert.ok(editable.includes("const messages = notes.map((note) => el('p', { class: 'field-note', role: 'status', text: note }));"));
  assert.match(editable, /if \(feedback\) \{\s*if \(multiline\) messages\.unshift\(feedback\);\s*else messages\.push\(feedback\);\s*\}/);
  for (const [, call] of source.matchAll(/\.(?:append|prepend|replaceChildren)\(([^;]*?)\);/gs)) {
    assert.equal(/\? null :|: null[,)]/.test(call!), false, `a native call is handed a null: ${call!.slice(0, 80)}`);
  }
});

test('a title link in Search takes a tap at least 44 px tall, and a row of the grid on a phone is at least 44 px tall', async () => {
  const css = await readFile(path.join(publicFolder, 'app.css'), 'utf8');
  const rule = css.slice(css.indexOf('.line-title::after {'), css.indexOf('}', css.indexOf('.line-title::after {')));
  assert.ok(rule.length > 0, 'the title has a tap area');
  assert.ok(rule.includes('position: absolute'));
  assert.ok(rule.includes('inset-block: min(0px, calc((100% - var(--base-size-44)) / 2))'));
  assert.ok(/\.line-title \{[^}]*position: relative/.test(css));
  // A tap anywhere on a row of the grid opens its matter. On a phone, or with
  // a thumb, the component makes every row at least 44 px tall, from the row
  // height this program sets.
  const component = await readFile(path.join(publicFolder, 'grid', 'dilli-grid.css'), 'utf8');
  assert.ok(component.includes('@media(max-width:600px),(pointer:coarse){[data-grid-host] .tabulator-row:not(.tabulator-group),[data-grid-host] .tabulator-row .tabulator-cell{min-height:max(44px,var(--dg-row-min-height,40px))}'));
  // The controls in a row are made smaller only with a mouse, on a wide screen.
  assert.ok(/@media \(min-width: 601px\) and \(pointer: fine\) \{\s+\.cell \.button \{/.test(css));
  assert.equal(Array.from(css.matchAll(/\.cell \.button \{/g)).length, 1);
  const source = await readFile(path.join(publicFolder, 'app.js'), 'utf8');
  assert.ok(source.includes("const row = event.target.closest('.tabulator-row');"));
});

test("Mail's targets are 44 px to a thumb: a place, the toolbar picker, a phone's row, and its buttons and links", async () => {
  const css = (await readFile(path.join(publicFolder, 'app.css'), 'utf8')).replaceAll('\r\n', '\n');
  const ruleOf = (selector: string) => {
    const at = css.indexOf(`\n${selector} {`);
    assert.ok(at >= 0, `a rule for ${selector}`);
    return css.slice(at, css.indexOf('}', at));
  };
  assert.ok(ruleOf('.mail-place').includes('min-height: var(--base-size-44);'));
  // Smaller only with a mouse on a screen wider than a phone's.
  const placeRules = cssRules(css).filter((rule) => rule.selectors.includes('.mail-place') && rule.declarations.has('min-height'));
  assert.deepEqual(placeRules.map((rule) => [rule.media, rule.declarations.get('min-height')]), [
    ['', 'var(--base-size-44)'],
    ['(min-width: 601px) and (hover: hover) and (pointer: fine)', 'var(--control-small-size)'],
  ]);
  const html = await readFile(path.join(publicFolder, 'index.html'), 'utf8');
  assert.match(html, /<button[^>]+class="button mail-places-toggle"[^>]+aria-controls="mail-places"/);
  assert.match(css, /@media \(max-width: 600px\) \{\s+\.mail-row \{\s+--mail-row-control: var\(--base-size-44\);/);
  const coarseRow = cssRules(css).find((rule) => rule.media === '(min-width: 601px) and (pointer: coarse)' && rule.selectors.includes('.mail-row'));
  assert.ok(coarseRow, 'desktop touch has a row size rule');
  for (const property of ['--mail-row-control', 'min-height']) {
    assert.equal(coarseRow.declarations.get(property), 'var(--base-size-44)', `${property} keeps desktop touch controls 44 px tall`);
  }
  assert.match(css, /\.mail-row-button \{[^}]*height: var\(--mail-row-control\);/);
  assert.ok(ruleOf('.mail-row > .mail-pick').includes('min-height: var(--mail-row-control);'));
  // Its buttons and links are the shared ones, each 44 by 44 px.
  for (const selector of ['.button', '.back']) {
    assert.ok(ruleOf(selector).includes('min-height: var(--base-size-44);'), `${selector} is 44 px tall`);
  }
  const source = (await readFile(path.join(publicFolder, 'app.js'), 'utf8')).replaceAll('\r\n', '\n');
  const mailPart = source.slice(source.indexOf('function drawThread('), source.indexOf('function heardFromFrame('));
  for (const words of ["'data-mail-show': message", "'data-mail-pictures-on': message.id", "text: 'Open in Gmail'"]) {
    const at = mailPart.indexOf(words);
    assert.ok(at >= 0, words);
    assert.ok(mailPart.slice(mailPart.lastIndexOf('el(', at), at).includes("class: 'button"), `${words} is a .button`);
  }
  assert.ok(/<button type="button" class="button button-quiet" data-mail-more hidden>/.test(page));
  assert.ok(/<a class="back" href="#\/mail" data-mail-back>/.test(page));
});

test('a snooze comes back at 8 in the morning, tomorrow, on the next Monday, or on a day picked', () => {
  // A Wednesday afternoon.
  const now = new Date(2026, 11, 2, 15, 30);
  const times = script.snoozeTimes(now);
  assert.equal(new Date(times.tomorrow).getTime(), new Date(2026, 11, 3, 8).getTime());
  assert.equal(new Date(times['next-week']).getTime(), new Date(2026, 11, 7, 8).getTime());
  // On a Monday, the next Monday is a week on.
  assert.equal(new Date(script.snoozeTimes(new Date(2026, 11, 7, 9))['next-week']).getTime(), new Date(2026, 11, 14, 8).getTime());
  assert.equal(script.snoozeOnDay('2026-12-20'), new Date(2026, 11, 20, 8).toISOString());
  assert.equal(script.snoozeOnDay('2027-03-14'), new Date(2027, 2, 14, 8).toISOString());
  assert.equal(script.snoozeOnDay('2100-01-01'), new Date(2100, 0, 1, 8).toISOString());
  for (const invalid of ['', '2026-2-01', '2026-02-29', '2026-13-01', '0000-01-01']) {
    assert.equal(script.snoozeOnDay(invalid), null, invalid);
  }
});

test('the screen calls an operation at its address, as JSON, and never runs anything else', () => {
  assert.equal(script.OPERATION_PATH, OPERATION_PATH);
  assert.deepEqual(script.requestFor('agent_set', { agent: 'abc', on: false }), {
    path: '/api/agent_set',
    init: {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      credentials: 'same-origin',
      body: '{"agent":"abc","on":false}',
    },
  });
  // No script in the page itself, and no handler attribute: the page's rules
  // for its own content allow only its one script file.
  assert.equal(/<script(?![^>]*\ssrc=)/.test(page), false);
  assert.equal(/\son[a-z]+=/.test(page), false);
});

test('a form sends each filled field as the kind its operation takes and leaves an empty one out', () => {
  assert.deepEqual(
    script.inputOf([
      { name: 'agent', value: 'abc', kind: 'text' },
      { name: 'level', value: '', kind: 'text' },
      { name: 'on', value: 'false', kind: 'yes_no' },
      { name: 'limit', value: '20', kind: 'count' },
      { name: '', value: 'ignored', kind: 'text' },
    ]),
    { agent: 'abc', on: false, limit: 20 },
  );
  assert.deepEqual(script.inputOf([{ name: 'on', value: 'true', kind: 'yes_no' }]), { on: true });
  // A field sent empty, such as the value that clears a field on a matter, is kept when empty; any other is left out.
  assert.deepEqual(script.inputOf([{ name: 'value', value: '', kind: 'text', sendsEmpty: true }, { name: 'note', value: '', kind: 'text' }]), { value: '' });
});

test('the advice beside a result is the screen\'s own, and every result that refuses has some', () => {
  const named = new Set<string>(Object.keys(ANY_OPERATION_RESULTS));
  for (const operation of operationList) {
    for (const result of Object.keys(operation.results)) {
      named.add(result);
    }
  }
  for (const result of Object.keys(script.ADVICE)) {
    assert.ok(named.has(result), `${result} is a result some operation returns`);
  }
  const needsAdvice = [
    ...Object.keys(ANY_OPERATION_RESULTS),
    'no_google_setup',
    'no_key',
    'refused',
    'unknown_account',
    'wrong_code',
    'wrong_password',
    'locked_out',
    'name_taken',
    'unknown_agent',
    'created',
    'set',
    'unknown_matter',
    'unknown_link',
    'unknown_person',
    'same_matter',
    'run_open_elsewhere',
    'run_ended',
    'not_in_run',
    'owner_field',
    'matter_dismissed',
    'too_long',
    'unknown_run',
    'not_held',
    'unknown_message',
    'not_reachable',
    'gone',
  ];
  for (const result of needsAdvice) {
    assert.ok(script.ADVICE[result], `${result} has advice`);
  }
});

test('the install serves the screen to anyone, with rules that let it load only its own files', async () => {
  const served = await install.fetch('/');
  assert.equal(served.status, 200);
  // The file is served as it is on disk, whatever line endings a checkout gave it.
  assert.equal(await served.text(), page);
  const rules = served.headers.get('content-security-policy') ?? '';
  for (const rule of ["default-src 'none'", "script-src 'self'", "style-src 'self'", "connect-src 'self'", "frame-ancestors 'none'", "form-action 'none'"]) {
    assert.ok(rules.includes(rule), rule);
  }
  assert.equal(served.headers.get('x-content-type-options'), 'nosniff');
  // The page sets no cookie and says nothing about the install.
  assert.deepEqual(served.headers.getSetCookie(), []);

  const files = [
    ['/app.js', 'text/javascript'],
    ['/app.css', 'text/css'],
    ['/grid/tabulator.min.js', 'text/javascript'],
    ['/grid/dilli-grid.browser.js', 'text/javascript'],
    ['/grid/tabulator.min.css', 'text/css'],
    ['/grid/dilli-grid.css', 'text/css'],
  ] as const;
  for (const [file, type] of files) {
    const response = await install.fetch(file);
    assert.equal(response.status, 200, file);
    assert.ok((response.headers.get('content-type') ?? '').startsWith(type), file);
    // Each file the page loads carries the page's own rules.
    assert.equal(response.headers.get('content-security-policy'), rules, file);
  }
});

test("the mark is the pigeon with its cape and the conversation bubbles: the page, the tab and the manifest use files of this install, served as what they are, with the page's rules", async () => {
  const served = await install.fetch('/');
  const rules = served.headers.get('content-security-policy') ?? '';
  assert.ok(rules.includes("img-src 'self'") && rules.includes("manifest-src 'self'"));
  const files = [
    ['/icon.svg', 'image/svg+xml'],
    ['/icon-small.svg', 'image/svg+xml'],
    ['/favicon.ico', 'image/'],
    ['/icon-192.png', 'image/png'],
    ['/icon-512.png', 'image/png'],
    ['/apple-touch-icon.png', 'image/png'],
    ['/manifest.webmanifest', 'application/'],
  ] as const;
  for (const [file, type] of files) {
    const response = await install.fetch(file);
    assert.equal(response.status, 200, file);
    assert.ok((response.headers.get('content-type') ?? '').startsWith(type), `${file} is ${response.headers.get('content-type')}`);
    assert.equal(response.headers.get('content-security-policy'), rules, file);
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.ok(bytes.equals(await readFile(path.join(publicFolder, file.slice(1)))), `${file} is served as it is on disk`);
  }
  // The pictures are the pigeon's: PNG and icon signatures, and the two SVGs draw paths, no text, script or link.
  const png = await readFile(path.join(publicFolder, 'icon-512.png'));
  assert.deepEqual([...png.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [512, 512]);
  // The touch icon is opaque and full-bleed: iOS fills transparency with black and applies its own mask. Colour type 2 is RGB, with no alpha.
  const touch = await readFile(path.join(publicFolder, 'apple-touch-icon.png'));
  assert.deepEqual([touch.readUInt32BE(16), touch.readUInt32BE(20), touch[25]], [180, 180, 2]);
  const ico = await readFile(path.join(publicFolder, 'favicon.ico'));
  assert.deepEqual([ico.readUInt16LE(0), ico.readUInt16LE(2), ico.readUInt16LE(4)], [0, 1, 3]);
  for (const name of ['icon.svg', 'icon-small.svg']) {
    const svg = await readFile(path.join(publicFolder, name), 'utf8');
    assert.match(svg, /<svg [^>]*viewBox="0 0 500 500"/);
    assert.ok(svg.includes('fill="#fb0113"'), `${name} has the red cape`);
    assert.ok(svg.includes('fill="#49a9eb"'), `${name} has the bubbles`);
    assert.equal(/<script|<text|<image|href=|\son\w+=/.test(svg), false, name);
  }
  // The page's mark is the small-size art, named for the link around it; the D is gone.
  assert.match(page, /<a class="home" href="#\/"><img class="home-mark" src="\/icon-small\.svg" alt="" width="24" height="24">Diligent<\/a>/);
  assert.equal(page.includes('>D</span>'), false);
  // The manifest names the app as the page does, shows icons that are served, and does not ask to be installed as an app.
  const manifest = JSON.parse(await readFile(path.join(publicFolder, 'manifest.webmanifest'), 'utf8')) as { name: string; short_name: string; display: string; icons: { src: string }[] };
  assert.equal(manifest.name, 'Diligent');
  assert.equal(manifest.short_name, 'Diligent');
  assert.equal(manifest.display, 'browser');
  for (const icon of manifest.icons) {
    assert.equal((await install.fetch(icon.src)).status, 200, icon.src);
  }
});

test('the sign-in step shows the same mark at 600 CSS px and narrower, and a phone still hides the header mark', async () => {
  const signin = /<section data-step="signin"[\s\S]*?<\/section>/.exec(page)?.[0] ?? '';
  assert.match(signin, /<h2 class="settings-group-title" id="step-signin"><img class="signin-mark" src="\/icon-small\.svg" alt="" width="24" height="24">Your password/);
  assert.equal(page.slice(0, page.indexOf('data-step="signin"')).includes('signin-mark'), false);
  const css = (await readFile(path.join(publicFolder, 'app.css'), 'utf8')).replaceAll('\r\n', '\n');
  const rules = cssRules(css);
  const declared = (media: string, selector: string, property: string) =>
    rules
      .filter((rule) => rule.media === media && rule.selectors.includes(selector))
      .map((rule) => rule.declarations.get(property))
      .findLast((value) => value !== undefined);
  assert.equal(declared('', '.signin-mark', 'display'), 'none');
  assert.equal(declared('(max-width: 600px)', '.signin-mark', 'display'), 'block');
  assert.equal(declared('(max-width: 600px)', '.signin-mark', 'width'), declared('', '.home-mark', 'width'));
  assert.equal(declared('(max-width: 600px)', '.home', 'display'), 'none');
});

test("every entry of the navigation has a name a screen reader says, on a phone too, where the Brief's is its short name", async () => {
  const css = await readFile(path.join(publicFolder, 'app.css'), 'utf8');
  // On a phone the Brief's long name is not shown, and its short one is.
  assert.ok(css.includes('.nav-link:has(.nav-short) .nav-name {\n    display: none;\n  }') || css.includes('.nav-link:has(.nav-short) .nav-name {\r\n    display: none;\r\n  }'));
  const links = Array.from(page.matchAll(/<a class="nav-link[^"]*"[^>]*>([\s\S]*?)<\/a>/g), ([, inner]) => inner!);
  assert.equal(links.length, 13);
  for (const inner of links) {
    // Each has a name as words, and no name is hidden from a screen reader.
    assert.match(inner, /<span class="nav-name">[^<]+<\/span>/);
    assert.equal(/<span class="nav-(?:name|short)"[^>]*aria-hidden/.test(inner), false, inner);
  }
  assert.match(page, /<span class="nav-short">Brief<\/span>/);
});

test('the stylesheet uses the Primer tokens and carries its licence notice beside it', async () => {
  const css = await readFile(path.join(publicFolder, 'app.css'), 'utf8');
  assert.ok(css.includes('@primer/primitives 11.10.0'));
  const notice = await readFile(path.join(publicFolder, '..', 'LICENSE-PRIMER'), 'utf8');
  assert.ok(notice.includes('The MIT License (MIT)') && notice.includes('GitHub Inc.'));
  // Every colour is a token: none is written straight into a rule.
  const rules = css.slice(css.indexOf('body {'));
  assert.equal(/#[0-9a-f]{3,8}\b/i.test(rules), false);
  assert.equal(/\brgb|hsl\(/.test(rules), false);
});

test('the walk says what each step has from what the install answered, and a read it could not have says so', () => {
  const none = script.startSteps(
    { result: 'listed', accounts: [] },
    { result: 'listed', agents: [] },
    { result: 'settings', settings: { lanes: [] } },
    { result: 'status', accounts: [], run: null },
  );
  assert.deepEqual(
    none.map((line) => [line.step, line.state, line.done, line.href]),
    [
      ['mailbox', 'No mailbox is connected yet.', false, '#/start/mailbox'],
      ['agent', 'No agent is made yet.', false, '#/start/agent'],
      ['lanes', 'No lanes are picked yet.', false, '#/start/lanes'],
      ['sorting', 'To sort: 0. Held: 0.', false, '#/'],
    ],
  );
  const some = script.startSteps(
    { result: 'listed', accounts: [{ label: 'Work', state: 'connected' }, { label: 'Old', state: 'disconnected' }, { label: 'Home', state: 'needs-sign-in' }] },
    { result: 'listed', agents: [{ name: 'sorter', on: true }] },
    { result: 'settings', settings: { lanes: ['work', 'home'] } },
    { result: 'status', accounts: [{ waiting: 3, held: 1 }, { waiting: 0, held: 0 }], run: null },
  );
  assert.deepEqual(
    some.map((line) => [line.state, line.done]),
    [
      // A mailbox that needs signing in again is not done: it needs attention.
      ['1 mailbox connected: Work. Needs signing in again: Home.', false],
      ['1 agent: sorter.', true],
      ['Picked: Work, Home.', true],
      ['To sort: 3. Held: 1.', false],
    ],
  );
  assert.deepEqual(some.map((line) => line.attention), [true, false, false, false]);
  assert.deepEqual([some[0]!.href, some[0]!.link], ['#/accounts', 'Sign in again on Mailboxes']);
  // A switched-off agent needs attention too, and every mailbox needing a sign-in is not done.
  const attention = script.startSteps(
    { result: 'listed', accounts: [{ label: 'Home', state: 'needs-sign-in' }] },
    { result: 'listed', agents: [{ name: 'sorter', on: false }, { name: 'reader', on: true }] },
    { result: 'settings', settings: { lanes: [] } },
    { result: 'status', accounts: [], run: null },
  );
  assert.deepEqual(
    attention.slice(0, 2).map((line) => [line.state, line.done, line.attention, line.href]),
    [
      ['Needs signing in again: Home.', false, true, '#/accounts'],
      ['1 agent: reader. Switched off: sorter.', false, true, '#/settings'],
    ],
  );
  // A read that could not be answered is said, never shown as nothing.
  const failed = { result: 'unavailable', description: 'x' };
  assert.deepEqual(
    script.startSteps(failed, failed, failed, failed).map((line) => [line.state, line.done]),
    [
      ['The mailboxes could not be loaded.', false],
      ['The agents could not be loaded.', false],
      ['The lanes could not be loaded.', false],
      ['How the sorting stands could not be loaded.', false],
    ],
  );
});

test('the walk asks a signed-out caller nothing: it is sent to a first step that offers the first password and signing in', async () => {
  assert.equal(script.SIGN_IN_FIRST, '#/start?signin=1');
  assert.deepEqual(script.WALK_STEPS, ['signin', 'overview', 'mailbox', 'agent', 'lanes']);
  const source = await readFile(path.join(publicFolder, 'app.js'), 'utf8');
  // The first step's branch of the walk calls nothing.
  const walk = /async function renderStart\([\s\S]*?\r?\n}\r?\n/.exec(source)?.[0] ?? '';
  assert.ok(walk.length > 0);
  assert.equal(/if \(step === 'signin'\)/.test(walk), false, 'the first step has no branch that asks the install anything');
  // Every step but the password is left for later by a link, and skipping writes nothing.
  const start = /<section data-view="start"[\s\S]*?\r?\n      <\/section>/.exec(page)?.[0] ?? '';
  for (const [step, next] of [['mailbox', '#/start/agent'], ['agent', '#/start/lanes'], ['lanes', '#/start']]) {
    const section = new RegExp(`<section data-step="${step}"[\\s\\S]*?\\r?\\n {12}</section>`).exec(start)?.[0] ?? '';
    assert.ok(section.includes(`href="${next}"`), `${step} can be left for later`);
  }
  // The walk's two session forms are its first step's only forms.
  const signin = /<section data-step="signin"[\s\S]*?<\/section>/.exec(start)?.[0] ?? '';
  assert.deepEqual(Array.from(signin.matchAll(/data-operation="([a-z_]+)"/g), ([, name]) => name), ['password_set', 'sign_in']);
});

test("the lanes a matter's Lane offers are the picked ones first, then the others in use, each once", async () => {
  assert.deepEqual(script.laneChoices(['home', 'work'], ['family', 'work']), ['home', 'work', 'family']);
  assert.deepEqual(script.laneChoices([], ['family']), ['family']);
  const source = await readFile(path.join(publicFolder, 'app.js'), 'utf8');
  assert.ok(source.includes("...laneChoices(view.picked, view.lanes).map((name) => el('option', { value: laneName(name) }))"));
});

test("the walk's commands keep a token for the bridge at this install's own address, and hold no token", () => {
  const commands = script.bridgeCommands('http://127.0.0.1:8787', 'sorter');
  assert.deepEqual(commands, { keep: 'node modules/cli/src/bin.ts --install http://127.0.0.1:8787 mcp --token', serve: 'node modules/cli/src/bin.ts mcp --agent sorter' });
  assert.equal(/dla_/.test(JSON.stringify(commands)), false);
  // A name that cannot be written into a command as it is is not written into one.
  assert.equal(script.bridgeCommands('http://127.0.0.1:8787', 'x; rm -rf ~').serve, 'node modules/cli/src/bin.ts mcp --agent <its name>');
});

test('a field marked to be trimmed, the lanes, is sent without spaces at either end', () => {
  assert.deepEqual(script.inputOf([{ name: 'lanes', value: '  work, home  ', kind: 'text', sendsEmpty: true, trims: true }]), { lanes: 'work, home' });
  assert.deepEqual(script.inputOf([{ name: 'lanes', value: '   ', kind: 'text', sendsEmpty: true, trims: true }]), { lanes: '' });
  assert.deepEqual(script.inputOf([{ name: 'title', value: ' kept ', kind: 'text' }]), { title: ' kept ' });
  // Both lanes fields are marked so, in the walk and in Settings.
  assert.equal(Array.from(page.matchAll(/<input\b[^>]*\bname="lanes"[^>]*>/g)).filter(([field]) => field!.includes('data-trim')).length, 2);
});
