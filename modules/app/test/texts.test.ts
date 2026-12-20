import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

const publicFolder = path.join(import.meta.dirname, '..', 'public');
const mod = (await import(pathToFileURL(path.join(publicFolder, 'texts.js')).href)) as Record<string, any>;
const {
  CAPTURE_DOOR_WORDS,
  CAPTURE_KIND_WORDS,
  CAPTURE_PAIRING_MAX_MS,
  CAPTURE_STATE_LABELS,
  TEXT_GRID_COLUMNS,
  TEXT_RETENTION_NOTE,
  TEXT_SEARCH_NOTE,
  TEXT_VIEWS,
  NAME_LOOKUP_BATCH,
  attachmentsLabel,
  canAskName,
  captureCodeLifetimeMs,
  captureDeviceSummary,
  captureHealthSummary,
  captureLineInfo,
  captureStatusItems,
  conversationKey,
  directionLabel,
  nameBatches,
  nameLookupValues,
  nameOf,
  parseTextsRoute,
  soleHolderNames,
  textBubbleGroups,
  textDefaultView,
  textGridValues,
  textInitial,
  textNameValues,
  textOriginal,
  textRowWords,
  textsHref,
} = mod;
const fixedWhen = (at: string) => `at(${at.slice(0, 16)})`;
const fixedDay = (at: string) => ({ key: at.slice(0, 10), label: `Day ${at.slice(0, 10)}` });

test('textOriginal accepts only local /#/texts/<line>/<message> install IDs', () => {
  assert.deepEqual(textOriginal('/#/texts/abc123/def456'), {
    line: 'abc123',
    message: 'def456',
    href: '#/texts/abc123/def456',
  });
  for (const bad of [
    '',
    null,
    undefined,
    'https://example.com/#/texts/abc123/def456',
    'javascript:alert(1)',
    '/#/texts/abc123',
    '/#/texts/abc123/def456/extra',
    '/#/texts/abc123/def456?x=1',
    '/#/texts/ABC/def456',
    '/#/texts/abc-1/def456',
    '/#/texts/abc123/..',
    '/#/texts//def456',
  ]) {
    assert.equal(textOriginal(bad), null, `rejects ${JSON.stringify(bad)}`);
  }
});

test('parseTextsRoute and textsHref preserve list filter, open line, view switch, search and direct links', () => {
  assert.deepEqual(TEXT_VIEWS, ['rows', 'bubbles']);
  assert.equal(textsHref(), '#/texts');
  assert.equal(
    textsHref({ view: 'bubbles', line: '', openLine: 'line1', search: 'roof', thread: 'sms:9' }),
    '#/texts?view=bubbles&search=roof&open_line=line1&thread=sms%3A9',
  );
  // When openLine matches the list filter line, open_line is omitted.
  assert.equal(
    textsHref({ view: 'rows', line: 'line1', openLine: 'line1', thread: 'sms:9' }),
    '#/texts?line=line1&thread=sms%3A9',
  );
  // Single-message conversation without a thread uses `message`.
  assert.equal(
    textsHref({ view: 'rows', line: '', openLine: 'line1', message: 'msg1' }),
    '#/texts?open_line=line1&message=msg1',
  );

  // Parse query route with open_line distinct from all-lines filter.
  const allLinesOpen = parseTextsRoute('/texts', new URLSearchParams('view=bubbles&search=%20roof%20&open_line=line1&thread=sms%3A9'));
  assert.deepEqual(allLinesOpen, {
    view: 'bubbles',
    line: '',
    openLine: 'line1',
    search: 'roof',
    thread: 'sms:9',
    message: '',
    direct: false,
  });

  // Parse query route where openLine falls back to line filter, and omitted view deterministically resolves to 'rows'.
  const filteredOpen = parseTextsRoute('/texts', new URLSearchParams('line=line1&thread=sms%3A9'));
  assert.deepEqual(filteredOpen, {
    view: 'rows',
    line: 'line1',
    openLine: 'line1',
    search: '',
    thread: 'sms:9',
    message: '',
    direct: false,
  });

  // Default route with no params resolves deterministically to 'rows' (reversible via Rows button or browser Back).
  assert.equal(parseTextsRoute('/texts', new URLSearchParams()).view, 'rows');
  assert.equal(parseTextsRoute('/texts', new URLSearchParams('view=rows')).view, 'rows');
  assert.equal(parseTextsRoute('/texts', new URLSearchParams('view=unknown')).view, 'rows');

  // Direct link from source_open: keeps list unfiltered and focuses the target message.
  const direct = parseTextsRoute('/texts/line1/msg9', new URLSearchParams('view=bubbles'));
  assert.deepEqual(direct, {
    view: 'bubbles',
    line: '',
    openLine: 'line1',
    search: '',
    thread: '',
    message: 'msg9',
    direct: true,
  });
  assert.equal(parseTextsRoute('/texts/line1/msg9', new URLSearchParams()).view, 'rows');

  // Invalid direct path segments are rejected cleanly.
  const badDirect = parseTextsRoute('/texts/BAD/msg9', new URLSearchParams());
  assert.equal(badDirect.direct, false);
  assert.equal(badDirect.openLine, '');
  assert.equal(badDirect.message, '');
});

test('row formatting, direction labels, attachments, initials and grid columns stay honest and accessible', () => {
  assert.equal(directionLabel('in'), 'Incoming');
  assert.equal(directionLabel('out'), 'Outgoing');
  assert.equal(attachmentsLabel(0), '');
  assert.equal(attachmentsLabel(1), '1 attachment (not kept)');
  assert.equal(attachmentsLabel(3), '3 attachments (not kept)');
  assert.equal(textInitial('Jordan'), 'J');
  assert.equal(textInitial('+1 555 0100'), '1');
  assert.equal(textInitial('  ... '), '#');

  const lines = new Map([['line1', 'Work phone']]);
  const incoming = textRowWords(
    {
      line: 'line1',
      thread: 't1',
      message: 'm1',
      happened_at: '2026-12-01T14:20:00.000Z',
      direction: 'in',
      with: 'Project crew',
      sender: 'Sam',
      words: 'Roof quote is ready',
      words_cut: true,
      attachments: 1,
    },
    lines,
    fixedWhen,
  );
  assert.equal(incoming.key, 'line1:t:t1');
  assert.equal(incoming.directionText, 'Incoming');
  assert.equal(incoming.preview, 'Sam: Roof quote is ready… · 1 attachment (not kept)');
  assert.equal(incoming.lineLabel, 'Work phone');
  assert.ok(incoming.ariaLabel.includes('incoming'));

  const outgoingAttachmentOnly = textRowWords(
    {
      line: 'line1',
      thread: null,
      message: 'm2',
      happened_at: '2026-12-01T15:00:00.000Z',
      direction: 'out',
      with: 'Alex',
      sender: 'You',
      words: '',
      words_cut: false,
      attachments: 2,
    },
    lines,
    fixedWhen,
  );
  assert.equal(outgoingAttachmentOnly.key, 'line1:m:m2');
  assert.equal(outgoingAttachmentOnly.preview, 'You: 2 attachments (not kept)');

  assert.deepEqual(TEXT_GRID_COLUMNS.map((c: { key: string }) => c.key), ['conversation', 'direction', 'last', 'line', 'when']);
  const totalMultiWidth = TEXT_GRID_COLUMNS.reduce((sum: number, c: { width: number }) => sum + c.width, 0);
  const totalSingleWidth = TEXT_GRID_COLUMNS.filter((c: { key: string }) => c.key !== 'line').reduce((sum: number, c: { width: number }) => sum + c.width, 0);
  assert.ok(totalMultiWidth <= 640, `multi-line columns fit desktop split list pane (${totalMultiWidth}px)`);
  assert.ok(totalSingleWidth <= 540, `single-line columns fit desktop split list pane (${totalSingleWidth}px)`);
  assert.deepEqual(textGridValues(incoming), {
    conversation: 'Project crew',
    direction: 'Incoming',
    last: incoming.preview,
    line: 'Work phone',
    when: '2026-12-01T14:20:00.000Z',
  });
  assert.equal(textDefaultView(false).columns.find((c: { key: string }) => c.key === 'line')?.hidden, true);
  assert.equal(textDefaultView(true).columns.find((c: { key: string }) => c.key === 'line')?.hidden, undefined);
  assert.equal(conversationKey({ line: 'l1', thread: 'th1', message: 'm1' }), 'l1:t:th1');
  assert.equal(conversationKey({ line: 'l1', thread: null, message: 'm1' }), 'l1:m:m1');
});

test('textBubbleGroups groups messages by calendar day and provides accessible direction prefixes', () => {
  const groups = textBubbleGroups(
    [
      {
        message: 'm1',
        happened_at: '2026-11-30T18:00:00.000Z',
        direction: 'in',
        with: 'Jordan',
        sender: 'Jordan',
        words: 'Can we meet Tuesday?',
        attachments: 0,
      },
      {
        message: 'm2',
        happened_at: '2026-12-01T09:15:00.000Z',
        direction: 'out',
        with: 'Jordan',
        sender: 'You',
        words: 'Tuesday at 10 works.',
        attachments: 1,
      },
    ],
    fixedWhen,
    fixedDay,
  );
  assert.equal(groups.length, 2);
  assert.equal(groups[0]!.dayKey, '2026-11-30');
  assert.equal(groups[0]!.items[0]!.accessiblePrefix, 'Received from Jordan');
  assert.equal(groups[0]!.items[0]!.directionText, 'Incoming');
  assert.equal(groups[1]!.dayKey, '2026-12-01');
  assert.equal(groups[1]!.items[0]!.senderLabel, 'You');
  assert.equal(groups[1]!.items[0]!.accessiblePrefix, 'Sent by you');
  assert.equal(groups[1]!.items[0]!.attachmentsText, '1 attachment (not kept)');
});

test('retention wording states the one-year limit and never fabricates a last-cleaned timestamp', () => {
  assert.match(TEXT_RETENTION_NOTE, /one year/i);
  assert.doesNotMatch(TEXT_RETENTION_NOTE, /last cleaned/i);
  assert.match(TEXT_SEARCH_NOTE, /one year/i);
});

test('captureLineInfo and captureStatusItems explain all 7 S5 capture states in plain words', () => {
  assert.deepEqual(Object.keys(CAPTURE_STATE_LABELS).sort(), [
    'behind',
    'fresh',
    'held_back',
    'never_paired',
    'no_permission',
    'off',
    'silent',
  ]);
  const lineMap = new Map([
    ['l1', { id: 'l1', label: 'Primary phone', number: '+15550101' }],
  ]);
  const base = {
    line: 'l1',
    last_check_in: { at: '2026-12-02T10:00:00.000Z', outcome: 'complete' },
    last_try: { at: '2026-12-02T10:05:00.000Z', outcome: 'complete' },
    queue: 0,
    oldest_unsent_at: null,
    newest_text_at: '2026-12-02T09:50:00.000Z',
    stored_text_at: '2026-12-02T09:50:00.000Z',
    sms_permission: true,
    call_log_permission: true,
    battery: 'unrestricted',
    standby: 'active',
    repaired: 0,
    app_version: '0.1.0',
  };

  const cases: { state: string; attention: boolean; match: RegExp }[] = [
    { state: 'fresh', attention: false, match: /checking in normally/i },
    { state: 'behind', attention: true, match: /3 items left to send/i },
    { state: 'silent', attention: true, match: /has not checked in/i },
    { state: 'no_permission', attention: true, match: /SMS permission/i },
    { state: 'held_back', attention: true, match: /battery is restricted.*standby bucket is restricted/i },
    { state: 'off', attention: false, match: /Capture is off/i },
    { state: 'never_paired', attention: false, match: /not finished pairing/i },
  ];

  for (const c of cases) {
    const info = captureLineInfo(
      {
        ...base,
        state: c.state,
        ...(c.state === 'behind' ? { queue: 3, oldest_unsent_at: '2026-12-02T08:00:00.000Z' } : {}),
        ...(c.state === 'no_permission' ? { sms_permission: false } : {}),
        ...(c.state === 'held_back' ? { battery: 'restricted', standby: 'restricted' } : {}),
      },
      lineMap,
      fixedWhen,
    );
    assert.equal(info.state, c.state);
    assert.equal(info.attention, c.attention, c.state);
    assert.match(info.explanation, c.match, c.state);
    assert.match(info.checkInText, /Last check-in:/);
    assert.match(info.newestText, /Newest kept text:/);
  }

  // Error answer from capture_status surfaces an attention item rather than hiding silently.
  const failed = captureStatusItems({ result: 'not_reachable', description: 'offline' }, null, fixedWhen);
  assert.equal(failed.length, 1);
  assert.equal(failed[0]!.attention, true);
  assert.equal(failed[0]!.key, 'capture:unknown');

  // Empty lines list produces no status-bar items.
  assert.deepEqual(captureStatusItems({ result: 'status', lines: [] }, { result: 'listed', lines: [] }, fixedWhen), []);

  // Device summary formats kind and doors clearly.
  assert.equal(CAPTURE_KIND_WORDS.phone, 'Phone app');
  assert.equal(CAPTURE_DOOR_WORDS.contacts_in, 'Contacts');
  const summary = captureDeviceSummary(
    { kind: 'phone', on: true, doors: { texts: true, calls: false, contacts_in: true, people_out: false }, made_at: '2026-12-01T10:00:00.000Z', last_seen_at: null },
    fixedWhen,
  );
  assert.equal(summary.kind, 'Phone app');
  assert.equal(summary.status, 'On');
  assert.equal(summary.doorsText, 'Doors on: Texts, Contacts');
  assert.equal(summary.seenText, 'never');
  assert.equal(summary.madeText, 'at(2026-12-01T10:00)');
});

test('a Calls and voicemail feeder never appears as a second Texts feed', () => {
  const feeder = { line: 'calls', state: 'silent', feeds: { texts: false, calls: true },
    stored_call_at: '2026-12-02T10:00:00.000Z', stored_text_at: '2026-12-02T09:00:00.000Z' };
  const phone = { line: 'phone', state: 'fresh', feeds: { texts: true, calls: true } };
  const capture = { result: 'status', lines: [feeder, phone] };
  const [calls, textsAndCalls] = captureStatusItems(capture, null, fixedWhen);
  assert.equal(calls!.short, 'not checking in');
  const callDetails = calls!.lines.map(({ text }: { text: string }) => text).join(' ');
  assert.match(callDetails, /Feeds: Calls and voicemail.*Newest kept call or voicemail/);
  assert.doesNotMatch(callDetails, /text/i);
  assert.match(textsAndCalls!.lines.map(({ text }: { text: string }) => text).join(' '), /Feeds: Texts, Calls and voicemail/);
  assert.equal(captureHealthSummary(capture)?.count, 1);
  assert.equal(captureHealthSummary(capture, new Map(), feeder.line), null);
});

test('captureHealthSummary stays compact and scopes to the selected line', () => {
  const lineMap = new Map([
    ['l1', { id: 'l1', label: 'Primary phone', number: '+15550101' }],
    ['l2', { id: 'l2', label: 'Work phone', number: '+15550102' }],
  ]);
  const status = {
    result: 'status',
    lines: [
      { line: 'l1', state: 'fresh', last_check_in: { at: '2026-12-02T10:00:00.000Z', by: 'device:d1', result: 'ok', complete: true }, last_try: { at: '2026-12-02T10:05:00.000Z', by: 'device:d1', result: 'ok', complete: true }, queue: 0, oldest_unsent_at: null, newest_text_at: null, stored_text_at: null, sms_permission: true, call_log_permission: true, battery: 'unrestricted', standby: 'active', repaired: 0, app_version: '0.1.0' },
      { line: 'l2', state: 'behind', last_check_in: null, last_try: { at: '2026-12-02T10:05:00.000Z', by: 'device:d2', result: 'ok', complete: false }, queue: 3, oldest_unsent_at: '2026-12-02T08:00:00.000Z', newest_text_at: null, stored_text_at: null, sms_permission: true, call_log_permission: true, battery: 'unrestricted', standby: 'active', repaired: 0, app_version: '0.1.0' },
    ],
  };
  // All-lines view summarizes attention lines in one line.
  const all = captureHealthSummary(status, lineMap, '', fixedWhen);
  assert.equal(all.attention, true);
  assert.equal(all.badge, '1 line needs attention');
  assert.match(all.text, /Work phone \(3 unsent\)/);
  assert.doesNotMatch(all.text, /Primary phone/);

  // Scoped to l1 (fresh) shows only l1's calm fresh summary.
  const onlyFresh = captureHealthSummary(status, lineMap, 'l1', fixedWhen);
  assert.equal(onlyFresh.attention, false);
  assert.equal(onlyFresh.state, 'fresh');
  assert.match(onlyFresh.text, /Primary phone is checking in normally/);

  // Scoped to l2 (behind) shows l2's explanation.
  const onlyBehind = captureHealthSummary(status, lineMap, 'l2', fixedWhen);
  assert.equal(onlyBehind.attention, true);
  assert.equal(onlyBehind.state, 'behind');
  assert.match(onlyBehind.text, /3 items left to send/);

  // Unavailable capture_status surfaces an attention summary.
  const err = captureHealthSummary({ result: 'unavailable' }, lineMap, '', fixedWhen);
  assert.equal(err.attention, true);
  assert.match(err.text, /could not be loaded/i);
});

test('captureCodeLifetimeMs fails closed on expired or malformed expiry and bounds to PAIRING_MINUTES', () => {
  const now = Date.parse('2026-12-03T10:00:00.000Z');
  assert.equal(CAPTURE_PAIRING_MAX_MS, 10 * 60_000);
  // Valid 5-minute remaining window passes through.
  assert.equal(captureCodeLifetimeMs('2026-12-03T10:05:00.000Z', now), 5 * 60_000);
  // Clock-skewed 60-minute future window is capped to 10 minutes.
  assert.equal(captureCodeLifetimeMs('2026-12-03T11:00:00.000Z', now), CAPTURE_PAIRING_MAX_MS);
  // Exact expiry, past expiry, missing, and malformed values fail closed (0).
  for (const bad of ['2026-12-03T10:00:00.000Z', '2026-12-03T09:59:59.000Z', '', null, undefined, 'not-a-date']) {
    assert.equal(captureCodeLifetimeMs(bad, now), 0, `fails closed for ${JSON.stringify(bad)}`);
  }
});

test('S7 static privacy, safety and frame wiring rules hold', async () => {
  const textsSource = await readFile(path.join(publicFolder, 'texts.js'), 'utf8');
  for (const forbidden of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'localStorage', 'sessionStorage', 'indexedDB', 'fetch(']) {
    assert.equal(textsSource.includes(forbidden), false, `texts.js must not use ${forbidden}`);
  }
  const appSource = (await readFile(path.join(publicFolder, 'app.js'), 'utf8')).replaceAll('\r\n', '\n');
  const cssSource = (await readFile(path.join(publicFolder, 'app.css'), 'utf8')).replaceAll('\r\n', '\n');

  // Texts hides inert Group control and phone status bar hides capture short text.
  assert.ok(cssSource.includes('[data-view="texts"] [data-grid-toolbar] [data-grid-group]'));
  assert.ok(cssSource.includes('[data-status-item^="capture:"] .status-short'));
  // Texts toolbar wired into Columns frame sizing and toggle labels.
  assert.ok(appSource.includes('trimTextsColumnsMenu'));
  assert.ok(appSource.includes("for (const viewName of ['brief', 'texts'])"));

  // Capture dialog handles pair_this directly and returns before show(output, ...)
  assert.ok(appSource.includes("const hasCaptureCode = captureDialog !== null && answer.result === 'pair_this' && typeof answer.code === 'string';"));
  assert.ok(appSource.includes('if (hasCaptureCode) {\n    showCaptureCode(captureDialog, answer, capturePairReq);'));
  // forgetSession clears capture dialog and texts view on sign-out.
  const forgetBody = appSource.slice(appSource.indexOf('function forgetSession('), appSource.indexOf('function signInFirst('));
  assert.ok(forgetBody.includes('closeCaptureDialog(false)'));
  assert.ok(forgetBody.includes('forgetTexts()'));
});

test('names for numbers: only a value one person alone holds gets a name, the number is kept, and groups keep their label', () => {
  // What can be asked: one party on one line, as `person_find` takes it.
  assert.equal(canAskName('+13605550142'), true);
  assert.equal(canAskName('(360) 555-0142'), true);
  assert.equal(canAskName(''), false);
  assert.equal(canAskName(' +13605550142'), false);
  assert.equal(canAskName('+13605550142, +13605550143'), false);
  assert.equal(canAskName('a\nb'), false);
  assert.equal(canAskName('x'.repeat(255)), false);
  assert.equal(canAskName(null), false);

  // Each value once, none already known, in batches `person_find` takes.
  const known = new Map([['+13605550199', null]]);
  assert.deepEqual(
    nameLookupValues(['+13605550142', '+13605550142', '+13605550199', 'Crew, +13605550143', '', 'Rowan'], known),
    ['+13605550142', 'Rowan'],
  );
  assert.equal(NAME_LOOKUP_BATCH, 100);
  const many = Array.from({ length: 205 }, (_, index) => `+1360555${String(index).padStart(4, '0')}`);
  assert.deepEqual(nameBatches(many).map((batch: string[]) => batch.length), [100, 100, 5]);
  assert.deepEqual(nameBatches([]), []);

  // One holder names it; none or several give null; an unreadable line is left out.
  const batch = ['+13605550142', '+13605550143', '+13605550144', '+13605550145'];
  const found = {
    result: 'found',
    matches: [
      { kind: 'phone', key: 'e164:+13605550142', people: [{ id: 'p1', name: 'Rowan Ashby (made up)', confirmed: true }] },
      { kind: 'phone', key: 'e164:+13605550143', people: [] },
      { kind: 'phone', key: 'e164:+13605550144', people: [{ id: 'p2', name: 'A' }, { id: 'p3', name: 'B' }] },
      { kind: 'none', key: '' },
    ],
  };
  assert.deepEqual([...soleHolderNames(batch, found)], [
    ['+13605550142', 'Rowan Ashby (made up)'],
    ['+13605550143', null],
    ['+13605550144', null],
  ]);
  // A refusal, a failure, or an answer that does not line up says nothing.
  assert.equal(soleHolderNames(batch, { result: 'not_allowed' }).size, 0);
  assert.equal(soleHolderNames(batch, null).size, 0);
  assert.equal(soleHolderNames(batch, { result: 'found', matches: found.matches.slice(1) }).size, 0);

  const names = new Map<string, string | null>([['+13605550142', 'Rowan Ashby (made up)'], ['+13605550143', null]]);
  assert.equal(nameOf(names, '+13605550142'), 'Rowan Ashby (made up)');
  assert.equal(nameOf(names, '+13605550143'), null);
  assert.equal(nameOf(names, '+13605550142, +13605550143'), null);
  assert.deepEqual(
    textNameValues([{ with: '+13605550142', sender: '+13605550142' }, { with: '+13605550143, +13605550144', sender: '+13605550143' }]),
    ['+13605550142', '+13605550142'],
  );

  const row = {
    line: 'line1', thread: 't1', message: 'm1', happened_at: '2026-12-01T14:20:00.000Z', direction: 'in',
    with: '+13605550142', sender: '+13605550142', words: 'Gate code?', words_cut: false, attachments: 0,
  };
  const lines = new Map([['line1', 'Work phone']]);
  // Named: the name leads, the number stays beside it, the key and the stored fields stay.
  const named = textRowWords(row, lines, fixedWhen, names);
  assert.equal(named.party, 'Rowan Ashby (made up)');
  assert.equal(named.partyNumber, '+13605550142');
  assert.equal(named.preview, 'Gate code?', 'no sender prefix: the sender is the party');
  assert.equal(named.initial, 'R');
  assert.equal(named.key, 'line1:t:t1');
  assert.ok(named.ariaLabel.startsWith('Rowan Ashby (made up) (+13605550142), incoming'));
  assert.equal(textGridValues(named).conversation, 'Rowan Ashby (made up)');
  // Without a name, as before.
  const plain = textRowWords(row, lines, fixedWhen);
  assert.equal(plain.party, '+13605550142');
  assert.equal(plain.partyNumber, '');
  assert.ok(plain.ariaLabel.startsWith('+13605550142, incoming'));
  assert.equal(textRowWords({ ...row, with: '+13605550143' }, lines, fixedWhen, names).party, '+13605550143', 'no holder keeps the number');
  // A group keeps its label even when a member is named.
  const group = textRowWords({ ...row, with: '+13605550142, +13605550143' }, lines, fixedWhen, names);
  assert.equal(group.party, '+13605550142, +13605550143');
  assert.equal(group.partyNumber, '');
  assert.equal(group.preview, '+13605550142: Gate code?', 'a group still says who sent it');

  const bubbles = textBubbleGroups(
    [
      { message: 'm1', happened_at: '2026-12-01T09:00:00.000Z', direction: 'in', with: '+13605550142', sender: '+13605550142', words: 'Gate code?', attachments: 0 },
      { message: 'm2', happened_at: '2026-12-01T09:05:00.000Z', direction: 'out', with: '+13605550142', sender: '', words: '4411', attachments: 0 },
      { message: 'm3', happened_at: '2026-12-01T09:06:00.000Z', direction: 'in', with: '+13605550142, +13605550143', sender: '+13605550142', words: 'Thanks', attachments: 0 },
      { message: 'm4', happened_at: '2026-12-01T09:07:00.000Z', direction: 'in', with: '+13605550143', sender: '+13605550143', words: 'Hi', attachments: 0 },
    ],
    fixedWhen,
    fixedDay,
    names,
  );
  const [incoming, outgoing, inGroup, unheld] = bubbles[0]!.items;
  assert.equal(incoming.senderLabel, 'Rowan Ashby (made up)');
  assert.equal(incoming.senderNumber, '+13605550142');
  assert.equal(incoming.accessiblePrefix, 'Received from Rowan Ashby (made up) (+13605550142)');
  assert.equal(incoming.with, '+13605550142');
  assert.equal(incoming.sender, '+13605550142');
  assert.equal(outgoing.senderLabel, 'You');
  assert.equal(outgoing.accessiblePrefix, 'Sent by you');
  assert.equal(inGroup.senderLabel, '+13605550142', 'a group keeps the sender as sent');
  assert.equal(inGroup.senderNumber, '');
  assert.equal(unheld.senderLabel, '+13605550143');
  assert.equal(unheld.accessiblePrefix, 'Received from +13605550143');
});
