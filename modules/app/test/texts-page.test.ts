// S7 Texts and Capture screens on the stand-in page: the screen's own script
// on its own HTML, against a running test install with synthetic texts, lines,
// capture devices and a matter linked to a kept text.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, before, test } from 'node:test';
import type { Link } from '../../../contracts/link.ts';
import type { Matter } from '../../../contracts/matter.ts';
import { newMatterId, newMatterWrites } from '../../brief/src/brief.ts';
import { cookieOf, hostedSms } from '../../host/test/helpers/assembly-sms.ts';
import { madeUp, startInstall } from '../../host/test/helpers/local-install.ts';
import type { Install } from '../../host/test/helpers/local-install.ts';
import { post, screen } from '../../host/test/helpers/ways.ts';
import type { Screen } from '../../host/test/helpers/ways.ts';
import { linkWrite, newLinkId } from '../../links/src/links.ts';
import { openPage } from './helpers/stand-in-page.ts';
import type { PageNode, StandInPage } from './helpers/stand-in-page.ts';

const publicFolder = path.join(import.meta.dirname, '..', 'public');
const script = pathToFileURL(path.join(publicFolder, 'app.js'));
let install: Install;
let person: Screen;
let html: string;
const password = madeUp('password');

const q = (page: StandInPage, selector: string): PageNode => {
  const found = page.document.querySelector(selector);
  assert.ok(found !== null, `the page has ${selector}`);
  return found;
};

async function withScreen(
  hash: string,
  options: { wide: boolean; split?: boolean; activeScreen?: Screen; window?: Record<string, unknown> },
  body: (page: StandInPage) => Promise<void>,
): Promise<void> {
  const caller = options.activeScreen ?? person;
  const page = await openPage({
    html,
    script,
    hash,
    origin: install.origin,
    headers: () => ({
      origin: install.origin,
      'sec-fetch-site': 'same-origin',
      cookie: Array.from(caller.cookies, ([name, value]) => `${name}=${value}`).join('; '),
    }),
    media: (query) =>
      query === '(min-width: 1000px)'
        ? options.wide
        : query === '(min-width: 1024px)'
          ? (options.split ?? options.wide)
          : query === '(max-width: 600px)'
            ? !options.wide
            : false,
    window: options.window,
  });
  let failed: { error: unknown } | null = null;
  try {
    await body(page);
    await page.idle();
    assert.deepEqual(page.failures, [], 'nothing the script did failed');
  } catch (error) {
    failed = { error };
  }
  try {
    await page.close();
  } catch (closing) {
    if (failed === null) throw closing;
  }
  if (failed !== null) throw failed.error;
}

before(async () => {
  install = await startInstall();
  person = screen(install);
  html = await readFile(path.join(publicFolder, 'index.html'), 'utf8');
  assert.equal((await person.call('password_set', { code: install.setupCode, password })).result, 'set');
});

after(async () => {
  await install?.close();
});

test('same-tab sign-in after idle expiry restores Reply by text without another focus event', async (t) => {
  const f = await hostedSms(t);
  await f.seed('fictional-conversation');
  const [{ id }] = (await f.db.prepare('SELECT id FROM sources_messages WHERE account = ? AND thread = ?')
    .bind(f.line, 'fictional-conversation').all<{ id: string }>()).results;
  const hash = `#/texts/${f.line}/${id}`;
  const page = await openPage({
    html, script, hash, origin: f.install.origin,
    headers: () => ({ origin: f.install.origin, 'sec-fetch-site': 'same-origin', cookie: cookieOf(f.owner) }),
    cookies: (headers) => {
      for (const header of headers) {
        const [pair] = header.split(';');
        const [name, value] = pair!.split('=');
        f.owner.cookies.set(name!, value!);
      }
    },
    media: (query) => query === '(min-width: 1000px)',
  });
  try {
    const button = () => page.document.querySelector('.sms-reply button');
    const editor = () => page.document.querySelector('.sms-composer textarea');
    await page.until(() => button() !== null, 'the original Reply by text control');
    const oldButton = button()!;
    await oldButton.fire('click');
    await page.until(() => editor() !== null, 'the original editor');
    editor()!.value = 'Synthetic unsaved words.';
    await editor()!.fire('input');
    await f.db.prepare("UPDATE access_sessions SET used_at = '2000-01-01T00:00:00.000Z'").run();
    const priorCookie = cookieOf(f.owner);
    await page.windowEvent('focus', {});
    const form = q(page, '[data-step="signin"] form[data-operation="sign_in"]');
    await page.until(() => form.closest('[hidden]') === null, 'sign-in after idle expiry');
    assert.equal(editor(), null);
    form.querySelector('input[name="password"]')!.value = f.password;
    await form.fire('submit');
    await page.until(() => cookieOf(f.owner) !== priorCookie && !q(page, '[data-view="brief"]').hidden, 'fresh sign-in in the same tab');
    page.go(hash);
    await page.until(() => button() !== null && button() !== oldButton, 'the new Reply by text control');
    const previews = () => page.requests.filter(({ operation }) => operation === 'text_send_preview').length;
    const before = previews();
    await oldButton.fire('click');
    assert.equal(previews(), before);
    await button()!.fire('click');
    assert.equal(previews(), before + 1, 'the new control starts a preview without another focus event');
    await page.until(() => editor() !== null, 'the new editor');
    assert.equal(editor()!.value, '');
    assert.deepEqual(page.failures, []);
  } finally {
    await page.close();
  }
});

test('empty Texts screen links to Capture in Settings and states one-year retention', async () => {
  await withScreen('#/texts', { wide: true }, async (page) => {
    await page.until(() => !q(page, '[data-texts-empty]').hidden, 'empty Texts message');
    const empty = q(page, '[data-texts-empty]');
    assert.match(empty.textContent, /No kept texts yet/);
    assert.equal(empty.querySelector('a')?.getAttribute('href'), '#/settings?part=capture');
    assert.match(q(page, '[data-texts-foot]').textContent, /one year/i);
    assert.doesNotMatch(q(page, '[data-texts-foot]').textContent, /last cleaned/i);
  });
});

test('Texts tab handles Rows/Bubbles switch, pagination, search, unavailable replies, narrow Back nav and source_open', async () => {
  const pairA = await person.call('capture_pair_start', { name: 'Synthetic Phone A', kind: 'phone' });
  assert.equal(pairA.result, 'pair_this');
  const finishA = (await post(install, 'capture_pair_finish', { code: pairA.code })).answer;
  assert.equal(finishA.result, 'paired');
  const lineA = String(pairA.line);
  const authA = { authorization: `Bearer ${String(finishA.token)}` };

  const pairB = await person.call('capture_pair_start', { name: 'Synthetic Phone B', kind: 'phone' });
  assert.equal(pairB.result, 'pair_this');
  const lineB = String(pairB.line);

  // Record a real check-in on line A so capture_status sees it as fresh.
  const now = Date.now();
  const ago = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
  const checkedIn = (await post(install, 'capture_report', {
    number: '+1 555-0101',
    queue: 0,
    newest_text_at: ago(2),
    sms_permission: true,
    call_log_permission: true,
    battery: 'unrestricted',
    standby: 'active',
    repaired: 0,
    app_version: '0.1.0',
  }, authA)).answer;
  assert.equal(checkedIn.result, 'noted');

  // Seed 26 synthetic conversations (to trigger real Show more pagination over 25)
  // plus a multi-message thread and one text linked to a matter.
  const addText = async (label: string, fields: Record<string, unknown>) => {
    const answer = await person.call('text_add', {
      via: 'sms',
      provider_id: `s7-${label}`,
      direction: 'in',
      sender: '',
      attachments: 0,
      ...fields,
    });
    assert.equal(answer.result, 'added', label);
    return String(answer.message);
  };

  const linkedMessageId = await addText('roof-1', {
    line: lineA,
    thread: 'th-roof',
    happened_at: ago(1600),
    direction: 'in',
    with: 'Cedar Roofing',
    sender: 'Cedar Roofing',
    words: 'Synthetic quote for shingle replacement is ready.',
  });
  await addText('roof-2', {
    line: lineA,
    thread: 'th-roof',
    happened_at: ago(10),
    direction: 'out',
    with: 'Cedar Roofing',
    sender: 'You',
    words: 'Thanks, we will review the roof quote today.',
    attachments: 1,
  });

  // One conversation on line B to verify multi-line picker and all-lines opening.
  await addText('lineb-1', {
    line: lineB,
    thread: 'th-studio',
    happened_at: ago(15),
    direction: 'in',
    with: 'Maple Studio',
    sender: 'Jordan',
    words: 'Synthetic pottery pickup at noon.',
  });

  // 25 more synthetic conversations so total = 27 (> 25 default page size).
  for (let i = 1; i <= 25; i += 1) {
    await addText(`bulk-${i}`, {
      line: lineA,
      thread: `th-bulk-${i}`,
      happened_at: ago(30 + i),
      direction: i % 2 === 0 ? 'out' : 'in',
      with: `Synthetic Contact ${String(i).padStart(2, '0')}`,
      sender: i % 2 === 0 ? 'You' : `Synthetic Contact ${String(i).padStart(2, '0')}`,
      words: `Synthetic update number ${i}.`,
    });
  }

  // Link the first Cedar Roofing message to a real matter for source_open verification.
  const matter: Matter = {
    id: newMatterId(),
    version: 1,
    kind: 'reply',
    lane: 'home',
    title: 'Review synthetic roof quote',
    next_action: 'Confirm schedule',
    owed_by: 'you',
    summary: 'Synthetic quote arrived by text.',
    latest_update: 'Quote ready.',
    timing: 'This week',
    state: 'open',
    snoozed_until: null,
    main_action: 'reply',
    notes: '',
    due: null,
    set_by_you: [],
  };
  const link: Link = {
    id: newLinkId(),
    kind: 'message',
    matter: matter.id,
    message: linkedMessageId,
    person: null,
    state: 'active',
    made_by: 'you',
    made_at: new Date(now).toISOString(),
    accepted_by: null,
    accepted_at: null,
    removed_by: null,
    removed_at: null,
    quote: 'Synthetic quote for shingle replacement is ready.',
    sender: 'Cedar Roofing',
    sent_at: ago(1600),
  };
  const database = await install.database();
  for (const write of [...newMatterWrites(matter, 'you', new Date(now)), linkWrite(link)]) {
    await database.prepare(write.sql).bind(...write.values).run();
  }

  // 1. Desktop: Rows & Bubbles switch, Show more pagination, Load older messages, Search & unavailable reply.
  await withScreen('#/texts', { wide: true, split: true }, async (page) => {
    await page.until(() => page.document.querySelectorAll('[data-text-row]').length === 25, 'first page of 25 conversations');
    assert.equal(q(page, '[data-texts-mode="rows"]').getAttribute('aria-pressed'), 'true');
    assert.equal(q(page, '[data-texts-mode="bubbles"]').getAttribute('aria-pressed'), 'false');
    assert.equal(q(page, '[data-texts-more]').hidden, false, 'Show more is offered when next page exists');
    assert.equal(q(page, '[data-texts-line-row]').hidden, false, 'line selector shows when >1 line');

    // Click Show more to load remaining 2 conversations.
    await q(page, '[data-texts-more]').fire('click');
    await page.until(() => page.document.querySelectorAll('[data-text-row]').length === 27, 'second page appended');
    assert.equal(q(page, '[data-texts-more]').hidden, true, 'Show more hides when no next page');

    // Open Cedar Roofing conversation from All lines (verifies open_line routing!).
    const cedarLink = page.document.querySelectorAll('[data-texts-row-key]').find((node) => node.textContent.includes('Cedar Roofing'));
    assert.ok(cedarLink !== undefined, 'Cedar Roofing row link exists');
    const href = cedarLink.getAttribute('href')!;
    assert.match(href, /open_line=/);
    page.go(href);
    await page.until(() => page.document.querySelectorAll('[data-text-message]').length === 2, 'Cedar Roofing thread loaded');
    assert.equal(q(page, '[data-texts-reading-title]').textContent, 'Cedar Roofing');
    assert.equal(q(page, '[data-texts-back-label]').textContent, 'Close');
    // Rows view renders message rows with accessible direction badges.
    assert.equal(page.document.querySelectorAll('.texts-msg-row').length, 2);
    assert.match(q(page, '[data-texts-messages]').textContent, /Incoming/);
    assert.match(q(page, '[data-texts-messages]').textContent, /Outgoing/);
    assert.match(q(page, '[data-texts-messages]').textContent, /1 attachment \(not kept\)/);

    // Switch to Bubbles view and verify chat bubbles + accessible prefixes preserve open conversation.
    const bubblesBtn = q(page, '[data-texts-mode="bubbles"]');
    await q(page, '[data-texts-switch]').fire('click', { target: bubblesBtn });
    await page.until(() => q(page, '[data-texts-mode="bubbles"]').getAttribute('aria-pressed') === 'true' && page.document.querySelectorAll('.texts-bubble-item').length === 2, 'Bubbles view rendered');
    assert.equal(page.document.querySelectorAll('.texts-bubble-in').length, 1);
    assert.equal(page.document.querySelectorAll('.texts-bubble-out').length, 1);
    assert.match(q(page, '[data-texts-messages]').textContent, /Received from Cedar Roofing/);
    assert.match(q(page, '[data-texts-messages]').textContent, /Sent by you/);

    // Switch back from Bubbles to Rows via Rows button, then back to Bubbles and return via default route (simulating browser Back).
    const rowsBtn = q(page, '[data-texts-mode="rows"]');
    await q(page, '[data-texts-switch]').fire('click', { target: rowsBtn });
    await page.until(
      () =>
        q(page, '[data-texts-mode="rows"]').getAttribute('aria-pressed') === 'true' &&
        q(page, '[data-texts-mode="bubbles"]').getAttribute('aria-pressed') === 'false' &&
        page.document.querySelectorAll('.texts-msg-row').length === 2,
      'switched back from Bubbles to Rows',
    );
    await q(page, '[data-texts-switch]').fire('click', { target: bubblesBtn });
    await page.until(() => q(page, '[data-texts-mode="bubbles"]').getAttribute('aria-pressed') === 'true', 'back in Bubbles before Back check');
    page.go(`#/texts?open_line=${lineA}&thread=th-roof`);
    await page.until(
      () =>
        q(page, '[data-texts-mode="rows"]').getAttribute('aria-pressed') === 'true' &&
        page.document.querySelectorAll('.texts-msg-row').length === 2,
      'browser Back to default route restores Rows',
    );

    // Compact capture-health summary renders one line and scopes to the selected line.
    assert.equal(page.document.querySelectorAll('[data-texts-health-state]').length, 1, 'compact single summary line in Texts health');
    page.go(`#/texts?line=${lineA}`);
    await page.until(
      () =>
        page.document.querySelectorAll('[data-texts-health-state]').length === 1 &&
        q(page, '[data-texts-health-state]').getAttribute('data-texts-health-state') === 'fresh',
      'Texts health scopes to selected fresh line',
    );

    // Verify Load older messages pagination using a rewritten paged response on text_thread.
    const pageNext = page.rewrite('text_thread', (answer) => ({
      ...answer,
      texts: answer.texts.slice(1),
      next: `${ago(10)}/${linkedMessageId}`,
    }), { times: 1 });
    page.go(`#/texts?view=bubbles&open_line=${lineA}&thread=th-roof&search=roof`);
    await page.until(() => !q(page, '[data-texts-older]').hidden && page.document.querySelectorAll('[data-text-message]').length === 1, 'Load older messages shown');
    pageNext.stop();
    const olderResp = page.rewrite('text_thread', (answer) => ({
      ...answer,
      texts: answer.texts.slice(0, 1),
      next: null,
    }), { times: 1 });
    await q(page, '[data-texts-older]').fire('click');
    await page.until(() => page.document.querySelectorAll('[data-text-message]').length === 2 && q(page, '[data-texts-older]').hidden, 'older message prepended');
    olderResp.stop();

    // Search with no matches shows honest empty search message and Clear restores list.
    q(page, '[data-texts-words]').value = 'zzznomatchzzz';
    await q(page, '[data-texts-search]').fire('submit');
    await page.until(() => !q(page, '[data-texts-empty]').hidden && q(page, '[data-texts-empty]').textContent === 'No kept text matches those words.', 'empty search state');
    assert.equal(q(page, '[data-texts-clear]').hidden, false);
    await q(page, '[data-texts-clear]').fire('click');
    await page.until(() => page.document.querySelectorAll('[data-text-row]').length === 25, 'Clear restored conversations');

    // Unavailable thread answer shows clear retention message.
    page.go(`#/texts?open_line=${lineA}&thread=does-not-exist`);
    await page.until(() => !q(page, '[data-texts-reading-state]').hidden && /no longer available/i.test(q(page, '[data-texts-reading-state]').textContent), 'unknown_thread message');

    // Server error on text_threads shows unavailable message + Retry button.
    const failList = page.rewrite('text_threads', () => ({ result: 'not_reachable', description: 'Texts could not be read.' }), { times: 1 });
    page.go('#/texts?search=retrycheck');
    await page.until(() => !q(page, '[data-texts-retry]').hidden && /Texts could not be read/.test(q(page, '[data-texts-state]').textContent), 'list failure with retry');
    failList.stop();
  });

  // 2. Narrow phone viewport: Back link says "Texts" and returns to list.
  await withScreen(`#/texts?open_line=${lineA}&thread=th-roof`, { wide: false, split: false }, async (page) => {
    await page.until(() => page.document.querySelectorAll('[data-text-message]').length === 2, 'narrow thread loaded');
    assert.equal(q(page, '[data-texts-back-label]').textContent, 'Texts');
    const backHref = q(page, '[data-texts-back]').getAttribute('href')!;
    assert.equal(backHref, '#/texts');
    page.go(backHref);
    await page.until(() => q(page, '[data-texts-reading]').hidden, 'back returned to conversation list');
  });

  // 3. Matter Source link opens kept text in Texts with focused message.
  await withScreen(`#/matter/${matter.id}`, { wide: true, split: true }, async (page) => {
    await page.until(() => page.document.querySelector(`[data-message-source="${link.id}"] button`) !== null, 'matter Source button drawn');
    await q(page, `[data-message-source="${link.id}"] button`).fire('click');
    await page.until(() => page.document.querySelector(`[data-message-source="${link.id}"] a`) !== null, 'Open in Texts link drawn');
    const openLink = q(page, `[data-message-source="${link.id}"] a`);
    assert.equal(openLink.textContent, 'Open in Texts');
    const expectedHref = `#/texts/${lineA}/${linkedMessageId}`;
    assert.equal(openLink.getAttribute('href'), expectedHref);

    page.go(expectedHref);
    await page.until(() => page.document.querySelector(`[data-text-message="${linkedMessageId}"]`)?.getAttribute('data-text-focus') === 'yes', 'linked message focused in Texts');
  });
});

test('status bar and Settings > Capture explain all 7 S5 capture states in plain words', async () => {
  const now = new Date().toISOString();
  const states = ['fresh', 'behind', 'silent', 'no_permission', 'held_back', 'off', 'never_paired'] as const;
  const fakeLines = states.map((state, idx) => ({ id: `line0${idx + 1}`, label: `Line ${state}`, number: `+1555010${idx + 1}` }));
  const fakeStatus = {
    result: 'status',
    description: 'Capture status.',
    lines: states.map((state, idx) => ({
      line: `line0${idx + 1}`,
      state,
      last_check_in: state === 'never_paired' ? null : { at: now, outcome: 'complete' },
      last_try: state === 'never_paired' ? null : { at: now, outcome: 'complete' },
      queue: state === 'behind' ? 4 : 0,
      oldest_unsent_at: state === 'behind' ? now : null,
      newest_text_at: state === 'never_paired' ? null : now,
      stored_text_at: state === 'never_paired' ? null : now,
      sms_permission: state === 'no_permission' ? false : true,
      call_log_permission: true,
      battery: state === 'held_back' ? 'restricted' : 'unrestricted',
      standby: state === 'held_back' ? 'restricted' : 'active',
      repaired: 0,
      app_version: '0.1.0',
    })),
  };

  await withScreen('#/settings?part=capture', { wide: true }, async (page) => {
    const rwLines = page.rewrite('line_list', () => ({ result: 'listed', description: 'Lines.', lines: fakeLines }), { times: 10, unsent: true });
    const rwStatus = page.rewrite('capture_status', () => fakeStatus, { times: 10, unsent: true });
    try {
      page.go('#/settings?part=capture&refresh=1');
      await page.until(
        () =>
          page.document.querySelectorAll('[data-capture-line]').length === 7 &&
          page.document.querySelectorAll('[data-status-item]').some((btn) => btn.textContent.includes('Line behind')),
        'all 7 capture lines drawn in Settings and status bar',
      );
      for (const state of states) {
        assert.ok(page.document.querySelector(`[data-capture-state-value="${state}"]`) !== null, `Settings shows ${state}`);
      }
      // Status bar also has all 7 capture items and clicking one opens its plain-English detail.
      const statusItems = page.document.querySelectorAll('[data-status-item]');
      const behindBtn = statusItems.find((btn) => btn.textContent.includes('Line behind'));
      assert.ok(behindBtn !== undefined, 'status bar includes capture line item');
      await behindBtn.fire('click');
      assert.match(q(page, '[data-status-detail]').textContent, /4 items left to send/);
      assert.match(q(page, '[data-status-detail]').textContent, /Open Capture in Settings/);
    } finally {
      rwLines.stop();
      rwStatus.stop();
    }
  });
});

test('Settings > Capture pairs, renames, toggles, removes devices and never leaks pairing codes into form output or across sign-out', async () => {
  const freshPerson = screen(install);
  assert.equal((await freshPerson.call('sign_in', { password })).result, 'signed_in');

  await withScreen('#/settings?part=capture', { wide: true, activeScreen: freshPerson }, async (page) => {
    await page.until(() => q(page, '[data-capture-devices]').replaced > 0, 'Capture section loaded');

    // Open Pair a device modal and submit.
    await q(page, '[data-capture-new]').fire('click');
    const dialog = q(page, '[data-capture-dialog]');
    assert.equal(dialog.open, true);
    const form = q(page, '[data-capture-pair-form]');
    q(page, '[id="new-capture-name"]').value = 'Synthetic Pixel';
    q(page, '[id="new-capture-kind"]').value = 'phone';
    await form.fire('submit');

    await page.until(() => !q(page, '[data-capture-paired]').hidden && q(page, '[data-capture-code]').textContent.length > 0, 'pairing code shown');
    const code = q(page, '[data-capture-code]').textContent;
    assert.ok(code.length >= 6, 'non-empty pairing code');
    // Code must NEVER appear in any <output> element!
    for (const out of page.document.querySelectorAll('output')) {
      assert.equal(out.textContent.includes(code), false, 'pairing code never enters <output>');
    }
    // Dismiss clears the code from DOM immediately.
    await q(page, '[data-capture-done]').fire('click');
    assert.equal(dialog.open, false);
    assert.equal(q(page, '[data-capture-code]').textContent, '');

    // Wait for Synthetic Pixel device row to appear in Settings > Capture.
    await page.until(() => page.document.querySelectorAll('[data-capture-device]').some((row) => row.textContent.includes('Synthetic Pixel')), 'new device listed');
    const deviceRow = page.document.querySelectorAll('[data-capture-device]').find((row) => row.textContent.includes('Synthetic Pixel'))!;
    const deviceId = deviceRow.getAttribute('data-capture-device')!;

    // Switch device off and save.
    const switchBtn = deviceRow.querySelector('.agent-switch')!;
    const saveBtn = deviceRow.querySelector('[data-capture-save]')!;
    assert.equal(switchBtn.getAttribute('aria-checked'), 'true');
    await switchBtn.fire('click');
    assert.equal(switchBtn.getAttribute('aria-checked'), 'false');
    assert.equal(saveBtn.hidden, false);
    await saveBtn.fire('click');
    await page.until(
      () =>
        deviceRow.textContent.includes('Phone app · Off') &&
        (deviceRow.querySelector('[role="status"]')?.textContent ?? '').length > 0 &&
        deviceRow.querySelector('[role="status"]')?.textContent !== 'Waiting for the install…',
      'capture_set receipt shown',
    );

    // Rename its capture line.
    const lineRow = page.document.querySelectorAll('[data-capture-line]').find((row) => row.textContent.includes('Synthetic Pixel'))!;
    const lineInput = lineRow.querySelector('input')!;
    const renameBtn = lineRow.querySelector('button')!;
    lineInput.value = 'Work Synthetic Line';
    await lineInput.fire('input');
    await renameBtn.fire('click');
    await page.until(() => page.document.querySelectorAll('[data-capture-line]').some((row) => row.textContent.includes('Work Synthetic Line')), 'line renamed');

    // Pair again redraw preservation: door checkboxes must NOT be wiped during an in-flight Pair again redraw,
    // and Save must remain hidden once Pair again resolves.
    const updatedRow = q(page, `[data-capture-device="${deviceId}"]`);
    const reEnableSwitch = updatedRow.querySelector('.agent-switch')!;
    const reEnableSave = updatedRow.querySelector('[data-capture-save]')!;
    await reEnableSwitch.fire('click');
    await reEnableSave.fire('click');
    await page.until(() => updatedRow.textContent.includes('Phone app · On'), 'device switched back on');

    const heldPairAgain = page.hold('capture_pair_start');
    const pairAgainBtn = updatedRow.querySelector('[data-capture-repair]')!;
    void pairAgainBtn.fire('click');
    await heldPairAgain.reached;
    // Trigger a Settings redraw while Pair again is in flight.
    page.go('#/settings?part=capture&redraw=pair');
    await page.until(() => page.document.querySelector(`[data-capture-device="${deviceId}"]`) !== updatedRow, 'Settings redrawn during Pair again');
    const redrawnDuringPair = q(page, `[data-capture-device="${deviceId}"]`);
    const doorsDuringPair = redrawnDuringPair.querySelectorAll('input[type="checkbox"]').map((box) => (box as unknown as { checked?: boolean }).checked ?? box.hasAttribute('checked'));
    assert.deepEqual(doorsDuringPair, [true, true, true], 'saved doors preserved through Pair again redraw');
    // While Pair again is in flight, Pair a device must not open the dialog concurrently.
    await q(page, '[data-capture-new]').fire('click');
    assert.equal(dialog.open, false, 'Pair a device blocked while Pair again is in flight');
    heldPairAgain.release();
    await page.until(() => dialog.open && q(page, '[data-capture-code]').textContent.length > 0, 'pair again code shown');
    assert.equal(redrawnDuringPair.querySelector('[data-capture-save]')!.hidden, true, 'Save stays hidden after Pair again finishes');
    await q(page, '[data-capture-done]').fire('click');
    assert.equal(q(page, '[data-capture-code]').textContent, '');

    // Expired pairing response fails closed: never shows code and disables Copy.
    const expiredRw = page.rewrite('capture_pair_start', (answer) => ({
      ...answer,
      expires_at: new Date(Date.now() - 60_000).toISOString(),
    }), { times: 1 });
    await q(page, `[data-capture-device="${deviceId}"] [data-capture-repair]`).fire('click');
    await page.until(() => dialog.open && !q(page, '[data-capture-paired]').hidden, 'fail-closed dialog opened for expired code');
    expiredRw.stop();
    assert.equal(q(page, '[data-capture-code]').textContent, '', 'expired code never written to DOM');
    assert.equal((q(page, '[data-capture-copy]') as unknown as { disabled?: boolean }).disabled, true, 'Copy disabled when expired');
    await q(page, '[data-capture-done]').fire('click');

    // Coordinate Pair a device and Pair again: while Pair a device is in flight, Pair again refuses to send
    // a second request, and closing the dialog before the answer arrives drops the late code without reopening.
    await q(page, '[data-capture-new]').fire('click');
    assert.equal(dialog.open, true);
    q(page, '[id="new-capture-name"]').value = 'Synthetic Race Phone';
    q(page, '[id="new-capture-kind"]').value = 'phone';
    const heldPairNew = page.hold('capture_pair_start');
    const reqsBeforeRace = page.requests.filter((r) => r.operation === 'capture_pair_start').length;
    void form.fire('submit');
    await heldPairNew.reached;
    await q(page, `[data-capture-device="${deviceId}"] [data-capture-repair]`).fire('click');
    assert.equal(
      page.requests.filter((r) => r.operation === 'capture_pair_start').length,
      reqsBeforeRace + 1,
      'Pair again sends no overlapping capture_pair_start while Pair a device is in flight',
    );
    // Externally closing the dialog while in flight must discard the late code and not reopen.
    dialog.close();
    await dialog.fire('close');
    heldPairNew.release();
    await page.idle();
    assert.equal(dialog.open, false, 'late pairing result never reopens closed dialog');
    assert.equal(q(page, '[data-capture-code]').textContent, '', 'late pairing code discarded');

    // Failed removal redraw preserves saved doors and leaves Save hidden.
    const rowBeforeFailedRemove = q(page, `[data-capture-device="${deviceId}"]`);
    const failRemoveRw = page.rewrite('capture_remove', () => ({ result: 'unavailable', description: 'Could not remove right now.' }), { times: 2, unsent: true });
    const heldRemove = page.hold('capture_remove');
    await rowBeforeFailedRemove.querySelector('[data-capture-remove]')!.fire('click');
    void rowBeforeFailedRemove.querySelector('[data-capture-confirm-remove]')!.fire('click');
    await heldRemove.reached;
    page.go('#/settings?part=capture&redraw=remove');
    await page.until(() => page.document.querySelector(`[data-capture-device="${deviceId}"]`) !== rowBeforeFailedRemove, 'Settings redrawn during Remove');
    const redrawnDuringRemove = q(page, `[data-capture-device="${deviceId}"]`);
    const doorsDuringRemove = redrawnDuringRemove.querySelectorAll('input[type="checkbox"]').map((box) => (box as unknown as { checked?: boolean }).checked ?? box.hasAttribute('checked'));
    assert.deepEqual(doorsDuringRemove, [true, true, true], 'saved doors preserved through Remove redraw');
    heldRemove.release();
    await page.until(() => (redrawnDuringRemove.querySelector('[role="status"]')?.textContent ?? '').includes('Could not remove'), 'failed removal receipt shown');
    failRemoveRw.stop();
    assert.equal(redrawnDuringRemove.querySelector('[data-capture-save]')!.hidden, true, 'Save stays hidden after failed removal');

    // Inline remove confirmation deletes device and shows notice.
    const rowForRemove = q(page, `[data-capture-device="${deviceId}"]`);
    const removeBtn = rowForRemove.querySelector('[data-capture-remove]')!;
    const confirmBtn = rowForRemove.querySelector('[data-capture-confirm-remove]')!;
    await removeBtn.fire('click');
    assert.equal(confirmBtn.hidden, false);
    await confirmBtn.fire('click');
    await page.until(
      () =>
        page.document.querySelector(`[data-capture-device="${deviceId}"]`) === null &&
        /removed/i.test(q(page, '[data-notice-text]').textContent),
      'device removed from list with notice',
    );

    // Signing out clears Texts, Capture rows and any open pairing code.
    await q(page, 'form[data-operation="sign_out"]').fire('submit');
    await page.until(() => page.document.querySelectorAll('[data-capture-device]').length === 0 && page.document.querySelectorAll('[data-capture-line]').length === 0, 'sign out cleared Capture rows');
    assert.equal(q(page, '[data-capture-code]').textContent, '');
    assert.equal(q(page, '[data-texts-rows]').children.length, 0);
  });
});

// A stand-in for the grid component that keeps the rows it was last handed,
// by section, so a test can read the cells the screen built.
function keepingRowsGrid(): { drawn: Record<string, any[]>; window: Record<string, unknown> } {
  const drawn: Record<string, any[]> = {};
  const create = () => ({
    mount: async () => true,
    render: async (sections: Record<string, any[]>) => {
      Object.assign(drawn, sections);
      return true;
    },
    destroy() {},
  });
  return { drawn, window: { DilliGrid: { create } } };
}

// Two things the Calls view uses that the stand-in page lacks, given here for
// this test only: a form's controls looked up by name, as a browser's form
// does, and an empty fragment, which an empty element stands in for.
function nameCallsForm(page: StandInPage): void {
  const form = q(page, '[data-calls-form]');
  const controls = form.elements;
  Object.defineProperty(form, 'elements', { value: Object.assign(controls, { namedItem: (name: string) => controls.find((control) => control.getAttribute('name') === name) ?? null }) });
  Object.assign(page.document, { createDocumentFragment: () => (page.document as unknown as { createElement(tag: string): PageNode }).createElement('span') });
}

const cellText = (nodes: (PageNode | null)[] | undefined): string[] => (nodes ?? []).filter((node) => node !== null).flatMap((node) => node!.children.map((child: PageNode | string) => (typeof child === 'string' ? child : child.textContent)));

test('texts and calls show the name of a number one person alone holds, keep the number, and keep the label otherwise', async () => {
  const ROWAN = '+13605550142';
  const OTHER = '+13605550143';
  const NOBODY = '+13605550177';
  const NAME = 'Rowan Ashby (made up)';
  const FEEDER = 'Rowan A (feeder label)';
  const pair = await person.call('capture_pair_start', { name: 'Synthetic Phone Names', kind: 'phone' });
  assert.equal(pair.result, 'pair_this');
  const line = String(pair.line);
  const at = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
  const addText = async (label: string, fields: Record<string, unknown>) => {
    const answer = await person.call('text_add', { line, via: 'sms', provider_id: `names-${label}`, attachments: 0, ...fields });
    assert.equal(answer.result, 'added', label);
  };
  await addText('rowan-1', { thread: 'th-rowan', happened_at: at(9), direction: 'in', with: ROWAN, sender: ROWAN, words: 'Synthetic gutter visit on Thursday?' });
  await addText('rowan-2', { thread: 'th-rowan', happened_at: at(8), direction: 'out', with: ROWAN, sender: 'You', words: 'Thursday works.' });
  await addText('group-1', { thread: 'th-group', happened_at: at(7), direction: 'in', with: `${ROWAN}, ${OTHER}`, sender: ROWAN, words: 'Synthetic group note.' });
  await addText('nobody-1', { thread: 'th-nobody', happened_at: at(6), direction: 'in', with: NOBODY, sender: NOBODY, words: 'Synthetic note from no one known.' });
  const addCall = async (fields: Record<string, unknown>) => {
    const answer = await person.call('call_add', { request_id: crypto.randomUUID(), direction: 'in', ...fields });
    assert.equal(answer.result, 'added');
    return String(answer.message);
  };
  const rowanCall = await addCall({ happened_at: at(5), with: FEEDER, number: ROWAN, words: 'Synthetic voicemail about the gutters.' });
  const nobodyCall = await addCall({ happened_at: at(4), number: NOBODY, words: 'Synthetic voicemail from no one known.' });
  const textsHome = `#/texts?line=${line}`;
  const conversationRow = (drawn: Record<string, any[]>, label: string) => drawn.conversations?.find((row) => row.values.conversation === label);
  const callRow = (drawn: Record<string, any[]>, message: string) => drawn.calls?.find((row) => row.nodes.who[0]?.children?.[0]?.getAttribute?.('href')?.endsWith(`/${message}`));

  // Before anyone holds the number: the labels the phone and feeder sent.
  {
    const grid = keepingRowsGrid();
    await withScreen(textsHome, { wide: true, split: true, window: grid.window }, async (page) => {
      await page.until(() => grid.drawn.conversations?.length === 3, 'three conversations on the line');
      assert.deepEqual(cellText(conversationRow(grid.drawn, ROWAN)?.nodes.conversation), [ROWAN]);
      assert.ok(conversationRow(grid.drawn, `${ROWAN}, ${OTHER}`));
      nameCallsForm(page);
      page.go('#/calls');
      await page.until(() => callRow(grid.drawn, rowanCall) !== undefined, 'the calls drawn');
      assert.deepEqual(cellText(callRow(grid.drawn, rowanCall).nodes.who), [FEEDER, ROWAN]);
      assert.deepEqual(cellText(callRow(grid.drawn, nobodyCall).nodes.who), [NOBODY]);
    });
  }

  // The owner gives a person the number, written another way.
  const added = await person.call('person_add', { request_id: crypto.randomUUID(), name: NAME });
  assert.equal(added.result, 'added');
  assert.equal((await person.call('person_reach_add', { person: (added.person as { id: string }).id, value: '(360) 555-0142' })).result, 'added');

  // After: the name leads wherever the number was the label, with the number kept.
  {
    const grid = keepingRowsGrid();
    await withScreen(textsHome, { wide: true, split: true, window: grid.window }, async (page) => {
      await page.until(() => conversationRow(grid.drawn, NAME) !== undefined, 'the name in the grid');
      const named = conversationRow(grid.drawn, NAME);
      assert.deepEqual(cellText(named.nodes.conversation), [NAME, ROWAN]);
      assert.equal(named.nodes.conversation[0].children[1].getAttribute('class'), 'row-next', 'the number on the cell\'s second line');
      assert.ok(named.nodes.conversation[0].children[0].getAttribute('aria-label').startsWith(`${NAME} (${ROWAN}), outgoing`));
      assert.deepEqual(cellText(conversationRow(grid.drawn, `${ROWAN}, ${OTHER}`)?.nodes.conversation), [`${ROWAN}, ${OTHER}`], 'a group keeps its label');
      assert.deepEqual(cellText(conversationRow(grid.drawn, NOBODY)?.nodes.conversation), [NOBODY], 'no holder keeps the number');

      // The conversation: header, rows and bubbles.
      page.go(`${textsHome}&open_line=${line}&thread=th-rowan`);
      await page.until(() => page.document.querySelectorAll('[data-text-message]').length === 2, 'the conversation');
      assert.equal(q(page, '[data-texts-reading-title]').textContent, NAME);
      assert.ok(q(page, '[data-texts-reading-sub]').textContent.startsWith(`${ROWAN} · `));
      assert.deepEqual(page.document.querySelectorAll('.texts-msg-row-sender').map((node) => node.textContent), [NAME, 'You']);
      await q(page, '[data-texts-switch]').fire('click', { target: q(page, '[data-texts-mode="bubbles"]') });
      await page.until(() => page.document.querySelectorAll('.texts-bubble-item').length === 2, 'the bubbles');
      assert.equal(q(page, '.texts-bubble-in .texts-bubble-sender').textContent, NAME);
      assert.match(q(page, '[data-texts-messages]').textContent, /Received from Rowan Ashby \(made up\) \(\+13605550142\)/);

      // The group conversation keeps each sender as sent.
      page.go(`${textsHome}&open_line=${line}&thread=th-group`);
      await page.until(() => page.document.querySelectorAll('[data-text-message]').length === 1, 'the group');
      assert.equal(q(page, '[data-texts-reading-title]').textContent, `${ROWAN}, ${OTHER}`);
      assert.doesNotMatch(q(page, '[data-texts-messages]').textContent, /Rowan Ashby/);

      // A refused lookup keeps every label, and the list still draws.
      const refused = page.rewrite('person_find', () => ({ result: 'not_allowed', description: 'Not at this level.' }), { times: 10 });
      page.go(`${textsHome}&search=Synthetic`);
      await page.until(() => conversationRow(grid.drawn, ROWAN) !== undefined && conversationRow(grid.drawn, NAME) === undefined, 'labels kept on refusal');
      assert.deepEqual(cellText(conversationRow(grid.drawn, ROWAN)?.nodes.conversation), [ROWAN]);
      refused.stop();

      // Calls: list and detail.
      nameCallsForm(page);
      page.go('#/calls');
      await page.until(() => cellText(callRow(grid.drawn, rowanCall)?.nodes.who)[0] === NAME, 'the name in the calls grid');
      assert.deepEqual(cellText(callRow(grid.drawn, rowanCall).nodes.who), [NAME, ROWAN]);
      assert.deepEqual(cellText(callRow(grid.drawn, nobodyCall).nodes.who), [NOBODY]);
      page.go(`#/calls/${rowanCall}`);
      await page.until(() => page.document.querySelector('.calls-party')?.textContent === NAME, 'the call named');
      const meta = q(page, '.calls-detail-meta').textContent;
      assert.ok(meta.includes(` · ${ROWAN}`), meta);
      assert.ok(meta.includes(` · Sent as ${FEEDER}`), meta);

      // A name asked for a call no longer open is let go.
      const held = page.hold('person_find');
      page.go(`#/calls/${nobodyCall}`);
      await held.reached;
      page.go('#/calls');
      held.release();
      await page.until(() => callRow(grid.drawn, nobodyCall) !== undefined, 'the list again');
      await page.idle();
      assert.equal(page.document.querySelector('.calls-party'), null, 'the late call is not drawn');
    });
  }

  // On a phone: the number beside the name in the row's meta line and the call's row.
  await withScreen(textsHome, { wide: false }, async (page) => {
    await page.until(() => page.document.querySelectorAll('[data-text-row]').some((row) => row.textContent.includes(NAME)), 'the named phone row');
    const row = page.document.querySelectorAll('[data-text-row]').find((one) => one.textContent.includes(NAME))!;
    assert.ok(row.textContent.includes(ROWAN), row.textContent);
    nameCallsForm(page);
    page.go('#/calls');
    await page.until(() => page.document.querySelectorAll('.calls-row').some((one) => one.textContent.includes(NAME)), 'the named call row');
    const call = page.document.querySelectorAll('.calls-row').find((one) => one.textContent.includes(NAME))!;
    assert.ok(call.textContent.includes(` · ${ROWAN}`), call.textContent);
  });
});
