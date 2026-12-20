// Pure formatting, routing and capture-health helpers for the Texts tab,
// status-bar capture freshness and Settings > Capture (S7).
// No network calls, no browser storage, no HTML construction.

export const TEXT_VIEWS = ['rows', 'bubbles'];

// Kept for one year; S4 clean-out timestamp is not yet returned by any operation,
// so no "last cleaned" date is claimed here.
export const TEXT_RETENTION_NOTE = 'Kept for one year. Texts past their one-year limit are not shown.';

export const TEXT_SEARCH_NOTE = 'Searches every kept text in scope within one year. Letters A to Z match either case.';

const LOCAL_ID = /^[a-z0-9]{1,64}$/;

// Accepts only the exact local text address `source_open` returns:
// `/#/texts/<line>/<message>`, where both segments are valid install IDs.
export function textOriginal(address) {
  if (typeof address !== 'string' || !address.startsWith('/#/texts/')) {
    return null;
  }
  const parts = address.slice('/#/texts/'.length).split('/');
  if (parts.length !== 2) {
    return null;
  }
  const [line, message] = parts;
  if (!LOCAL_ID.test(line) || !LOCAL_ID.test(message)) {
    return null;
  }
  const rebuilt = `/#/texts/${line}/${message}`;
  if (rebuilt !== address) {
    return null;
  }
  return { line, message, href: `#/texts/${line}/${message}` };
}

// Parse `#/texts` or `#/texts/<line>/<message>` and query parameters.
// `line` is the list filter (empty for all lines); `openLine` is the selected
// conversation's line (which falls back to `line` when `open_line` is omitted).
// `view` defaults deterministically to `'rows'` whenever `?view=bubbles` is not
// present, so switching back to Rows and browser Back both reverse cleanly.
export function parseTextsRoute(path, params) {
  const viewMode = params.get('view') === 'bubbles' ? 'bubbles' : 'rows';
  const search = (params.get('search') ?? '').trim();
  if (path.startsWith('/texts/')) {
    const parts = path.slice('/texts/'.length).split('/');
    const valid = parts.length === 2 && LOCAL_ID.test(parts[0]) && LOCAL_ID.test(parts[1]);
    return {
      view: viewMode,
      line: '',
      openLine: valid ? parts[0] : '',
      search,
      thread: '',
      message: valid ? parts[1] : '',
      direct: valid,
    };
  }
  const line = params.get('line') ?? '';
  const openLine = params.get('open_line') ?? line;
  return {
    view: viewMode,
    line,
    openLine,
    search,
    thread: params.get('thread') ?? '',
    message: params.get('message') ?? '',
    direct: false,
  };
}

// Build a hash route for the Texts tab.
export function textsHref({ view = 'rows', line = '', openLine = '', search = '', thread = '', message = '' } = {}) {
  const params = new URLSearchParams();
  if (view === 'bubbles') {
    params.set('view', 'bubbles');
  }
  if (line !== '') {
    params.set('line', line);
  }
  if (search !== '') {
    params.set('search', search);
  }
  const hasSelection = thread !== '' || message !== '';
  if (hasSelection && openLine !== '' && openLine !== line) {
    params.set('open_line', openLine);
  }
  if (thread !== '') {
    params.set('thread', thread);
  } else if (message !== '') {
    params.set('message', message);
  }
  const query = params.toString();
  return query === '' ? '#/texts' : `#/texts?${query}`;
}

export function directionLabel(direction) {
  return direction === 'out' ? 'Outgoing' : 'Incoming';
}

export function attachmentsLabel(count) {
  if (!Number.isInteger(count) || count <= 0) {
    return '';
  }
  return count === 1 ? '1 attachment (not kept)' : `${count} attachments (not kept)`;
}

export function textInitial(party) {
  if (typeof party !== 'string') {
    return '?';
  }
  const trimmed = party.trim();
  const letter = /[A-Za-z0-9]/.exec(trimmed);
  return letter ? letter[0].toUpperCase() : '#';
}

function defaultWhen(at) {
  return new Date(at).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

function defaultDay(at) {
  const date = new Date(at);
  return {
    key: `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`,
    label: date.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' }),
  };
}

// Names for numbers the screens show (Texts and Calls). The page never
// normalises a number: it asks `person_find`, which says who holds each value
// by its whole identity. A value shows a name only when exactly one person
// holds it; no holder, several, or a lookup that did not answer `found` keeps
// the label the phone or feeder sent.

// The most lines one `person_find` takes, and the longest value it reads.
export const NAME_LOOKUP_BATCH = 100;
const NAME_VALUE_LIMIT = 254;

// A value can be asked about when it is one party on one line: a group's list
// of numbers keeps its label.
export function canAskName(value) {
  return typeof value === 'string'
    && value !== ''
    && value === value.trim()
    && value.length <= NAME_VALUE_LIMIT
    && !value.includes(',')
    && !/[\u0000-\u001f\u007f]/.test(value);
}

// The values to ask about, once each, leaving out any already known.
export function nameLookupValues(values, known = new Map()) {
  const asked = [];
  for (const value of values) {
    if (canAskName(value) && !known.has(value) && !asked.includes(value)) {
      asked.push(value);
    }
  }
  return asked;
}

// The asked values in batches that one `person_find` each can take.
export function nameBatches(values) {
  const batches = [];
  for (let start = 0; start < values.length; start += NAME_LOOKUP_BATCH) {
    batches.push(values.slice(start, start + NAME_LOOKUP_BATCH));
  }
  return batches;
}

// What one `person_find` answer says of a batch: each value's name when one
// person alone holds it, and `null` when it was answered with no one or
// several. A value is left out when the answer cannot be read, so it keeps
// its label and may be asked again.
export function soleHolderNames(batch, answer) {
  const names = new Map();
  if (answer?.result !== 'found' || !Array.isArray(answer.matches) || answer.matches.length !== batch.length) {
    return names;
  }
  batch.forEach((value, index) => {
    const people = answer.matches[index]?.people;
    if (!Array.isArray(people)) return;
    const only = people.length === 1 ? people[0] : null;
    names.set(value, typeof only?.name === 'string' && only.name !== '' ? only.name : null);
  });
  return names;
}

// The name a shown value has, or nothing.
export function nameOf(names, value) {
  return canAskName(value) ? names.get(value) ?? null : null;
}

// The values a page of conversations or texts shows: each one-party
// conversation's party and sender. A group's are not asked about.
export function textNameValues(items) {
  return items.flatMap((item) => (typeof item.with === 'string' && !item.with.includes(',') ? [item.with, item.sender] : []));
}

export function conversationKey(row) {
  return `${row.line}:${row.thread !== null && row.thread !== '' ? `t:${row.thread}` : `m:${row.message}`}`;
}

// One conversation row from `text_threads`, prepared for both Rows and Bubbles
// lists. `names` holds the names `person_find` gave: a one-party conversation
// whose number one person holds shows that name, with the number it came in
// as kept beside it as `partyNumber`.
export function textRowWords(row, lineLabels = new Map(), whenFn = defaultWhen, names = new Map()) {
  const name = row.with.includes(',') ? null : nameOf(names, row.with);
  const party = name ?? row.with;
  const partyNumber = name === null ? '' : row.with;
  const sender = row.sender;
  const isOut = row.direction === 'out';
  const directionText = directionLabel(row.direction);
  const attach = attachmentsLabel(row.attachments);
  const body = row.words === ''
    ? attach
    : `${row.words}${row.words_cut ? '…' : ''}${attach === '' ? '' : ` · ${attach}`}`;
  const prefix = isOut ? 'You: ' : sender !== '' && sender !== row.with ? `${sender}: ` : '';
  const preview = `${prefix}${body}`;
  const lineLabel = lineLabels.get(row.line) ?? row.line;
  const when = whenFn(row.happened_at);
  return {
    key: conversationKey(row),
    line: row.line,
    lineLabel,
    thread: row.thread,
    message: row.message,
    party,
    partyNumber,
    sender,
    direction: row.direction,
    directionText,
    isOut,
    words: row.words,
    wordsCut: row.words_cut === true,
    attachments: row.attachments,
    attachmentsText: attach,
    preview,
    when,
    happenedAt: row.happened_at,
    initial: textInitial(party),
    ariaLabel: `${party}${partyNumber === '' ? '' : ` (${partyNumber})`}, ${directionText.toLowerCase()}, ${when}: ${preview}`,
  };
}

// Columns for the desktop grid component in Texts > Rows mode.
// Widths sum to 630 px with Line shown (534 px single-line) so important columns
// fit inside the desktop list pane alongside an open conversation.
export const TEXT_GRID_COLUMNS = [
  { key: 'conversation', title: 'Conversation', type: 'text', width: 152, binding: { mode: 'source', summary: 'who the conversation is with' } },
  { key: 'direction', title: 'Direction', type: 'text', width: 82, binding: { mode: 'source', summary: 'whether the latest text is incoming or outgoing' } },
  { key: 'last', title: 'Last message', type: 'text', width: 196, sortable: false, binding: { mode: 'source', summary: 'the latest kept text in the conversation' } },
  { key: 'line', title: 'Line', type: 'text', width: 96, binding: { mode: 'source', summary: 'the capture line for the conversation' } },
  { key: 'when', title: 'When', type: 'text', width: 104, binding: { mode: 'source', summary: 'when the latest text happened' } },
];

export function textGridValues(words) {
  return {
    conversation: words.party,
    direction: words.directionText,
    last: words.preview,
    line: words.lineLabel,
    when: words.happenedAt,
  };
}

export function textDefaultView(showLine = false) {
  return {
    columns: TEXT_GRID_COLUMNS.map((column) => ({
      key: column.key,
      width: column.width,
      ...(column.key === 'line' && !showLine ? { hidden: true } : {}),
      ...(column.key === 'conversation' ? { pin: 'left' } : {}),
    })),
    sort: [],
    group: '',
  };
}

// Group a `text_thread` page (already oldest first) into calendar days for
// Bubbles or message rows. An incoming text in a one-party conversation whose
// sender one person holds is labelled with that name; `senderNumber` keeps
// what it came in as.
export function textBubbleGroups(texts, whenFn = defaultWhen, dayFn = defaultDay, names = new Map()) {
  const groups = [];
  for (const text of texts) {
    const day = dayFn(text.happened_at);
    let group = groups.at(-1);
    if (group === undefined || group.dayKey !== day.key) {
      group = { dayKey: day.key, dayLabel: day.label, items: [] };
      groups.push(group);
    }
    const isOut = text.direction === 'out';
    const directionText = directionLabel(text.direction);
    const came = text.sender || text.with;
    const name = isOut || text.with.includes(',') ? null : nameOf(names, came);
    const senderLabel = isOut ? 'You' : name ?? came;
    const senderNumber = name === null ? '' : came;
    const timeText = whenFn(text.happened_at);
    const attach = attachmentsLabel(text.attachments);
    group.items.push({
      message: text.message,
      happenedAt: text.happened_at,
      direction: text.direction,
      directionText,
      isOut,
      with: text.with,
      sender: text.sender,
      senderLabel,
      senderNumber,
      timeText,
      words: text.words,
      attachments: text.attachments,
      attachmentsText: attach,
      accessiblePrefix: isOut ? 'Sent by you' : `Received from ${senderLabel}${senderNumber === '' ? '' : ` (${senderNumber})`}`,
    });
  }
  return groups;
}

// Plain-English explanations for every capture state landed in S5.
export const CAPTURE_STATE_LABELS = {
  fresh: 'Fresh',
  behind: 'Behind',
  silent: 'Not checking in',
  no_permission: 'No permission',
  held_back: 'Held back',
  off: 'Off',
  never_paired: 'Waiting to pair',
};

const ATTENTION_STATES = new Set(['behind', 'silent', 'no_permission', 'held_back']);

function plural(count, one, many) {
  return `${count} ${count === 1 ? one : many}`;
}

// Explain one entry of `capture_status`, keeping check-in and intake separate.
export function captureLineInfo(entry, lineMap = new Map(), whenFn = defaultWhen) {
  const meta = lineMap.get(entry.line);
  const label = meta?.label ?? entry.line;
  const number = meta?.number ?? null;
  const state = Object.hasOwn(CAPTURE_STATE_LABELS, entry.state) ? entry.state : 'unknown';
  const badge = CAPTURE_STATE_LABELS[state] ?? 'Unknown state';
  const attention = ATTENTION_STATES.has(state);
  const lastTryAt = entry.last_try?.at ? whenFn(entry.last_try.at) : null;
  const lastCompleteAt = entry.last_check_in?.at ? whenFn(entry.last_check_in.at) : null;
  const textFeed = entry.feeds?.texts;
  const callFeed = entry.feeds?.calls;
  const storedTextAt = entry.stored_text_at ? whenFn(entry.stored_text_at) : null;
  const reportedTextAt = entry.newest_text_at ? whenFn(entry.newest_text_at) : null;

  let short;
  let explanation;
  if (state === 'fresh') {
    short = lastTryAt ? `seen ${lastTryAt}` : 'fresh';
    explanation = lastTryAt
      ? `${label} is checking in normally (last seen ${lastTryAt}).`
      : `${label} is fresh.`;
  } else if (state === 'behind') {
    const count = typeof entry.queue === 'number' ? entry.queue : 0;
    short = `${count} unsent`;
    const oldest = entry.oldest_unsent_at ? `, oldest from ${whenFn(entry.oldest_unsent_at)}` : '';
    explanation = `${label} is behind: ${plural(count, 'item', 'items')} left to send${oldest}.`;
  } else if (state === 'silent') {
    short = 'not checking in';
    explanation = lastTryAt
      ? `${label} has not checked in since ${lastTryAt}.`
      : `${label} has not checked in yet.`;
  } else if (state === 'no_permission') {
    short = 'no permission';
    const missing = [
      textFeed !== false && entry.sms_permission === false ? 'SMS' : null,
      callFeed !== false && entry.call_log_permission === false ? 'call log' : null,
    ].filter(Boolean);
    const what = missing.length > 0 ? `${missing.join(' and ')} permission` : 'a required permission';
    explanation = `${label} lost ${what} on the phone. Allow it in the phone app to resume capture.`;
  } else if (state === 'held_back') {
    short = 'held back';
    const reasons = [
      entry.battery === 'optimized' || entry.battery === 'restricted' ? `battery is ${entry.battery}` : null,
      entry.standby === 'restricted' ? 'Android standby bucket is restricted' : null,
    ].filter(Boolean);
    const detail = reasons.length > 0 ? ` (${reasons.join('; ')})` : '';
    explanation = `Android is holding the phone app back on ${label}${detail}. Set battery use to Unrestricted on the phone.`;
  } else if (state === 'off') {
    short = 'off';
    explanation = `Capture is off for ${label} (device switched off, removed, or its doors are closed).`;
  } else if (state === 'never_paired') {
    short = 'waiting to pair';
    explanation = `${label} has not finished pairing yet. Start or finish pairing in Settings under Capture.`;
  } else {
    short = 'state not known';
    explanation = `${label} is in a state this screen does not recognise.`;
  }

  const checkInParts = [];
  if (lastTryAt !== null) {
    checkInParts.push(`Last check-in: ${lastTryAt}`);
  } else {
    checkInParts.push('Last check-in: never');
  }
  if (lastCompleteAt !== null) {
    checkInParts.push(`Last complete check-in: ${lastCompleteAt}`);
  } else {
    checkInParts.push('Last complete check-in: never');
  }
  if (typeof entry.queue === 'number') {
    checkInParts.push(`Queue: ${entry.queue}`);
  }
  const checkInText = `${checkInParts.join(' · ')}.`;

  const newestParts = [];
  const feeds = [textFeed === true ? 'Texts' : null, callFeed === true ? 'Calls and voicemail' : null].filter(Boolean);
  if (feeds.length > 0) newestParts.push(`Feeds: ${feeds.join(', ')}`);
  if (textFeed === true || (textFeed === undefined && (storedTextAt || reportedTextAt))) {
    newestParts.push(storedTextAt ? `Newest kept text: ${storedTextAt}` : 'Newest kept text: none');
    if (reportedTextAt) newestParts.push(`Device newest text: ${reportedTextAt}`);
  }
  if (callFeed === true || (callFeed === undefined && (entry.stored_call_at || entry.newest_call_at))) {
    newestParts.push(entry.stored_call_at ? `Newest kept call or voicemail: ${whenFn(entry.stored_call_at)}` : 'Newest kept call or voicemail: none');
    if (entry.newest_call_at) newestParts.push(`Device newest call or voicemail: ${whenFn(entry.newest_call_at)}`);
  }
  if (typeof entry.repaired === 'number' && entry.repaired > 0) {
    newestParts.push(`Caught up: ${plural(entry.repaired, 'item', 'items')}`);
  }
  if (entry.app_version) {
    newestParts.push(`App ${entry.app_version}`);
  }
  const newestText = newestParts.length > 0 ? `${newestParts.join(' · ')}.` : '';

  const lines = [
    { kind: attention ? 'capture-attention' : 'capture', text: explanation },
    { kind: 'capture-meta', text: checkInText },
    ...(newestText === '' ? [] : [{ kind: 'capture-meta', text: newestText }]),
  ];

  return {
    line: entry.line,
    label,
    number,
    state,
    badge,
    attention,
    short,
    explanation,
    checkInText,
    newestText,
    lines,
  };
}

// Build a single compact Texts capture-health summary, scoped to `selectedLine`
// when one is chosen. Detailed per-line check-in/device metadata lives in the
// status bar popover and Settings > Capture.
export function captureHealthSummary(captureStatus, lineMap = new Map(), selectedLine = '', whenFn = defaultWhen) {
  if (captureStatus === null || captureStatus === undefined) {
    return null;
  }
  if (captureStatus.result !== 'status') {
    return {
      state: 'unknown',
      attention: true,
      badge: 'Capture',
      text: 'Capture status could not be loaded.',
      count: 0,
    };
  }
  const all = Array.isArray(captureStatus.lines) ? captureStatus.lines : [];
  const scoped = all.filter((entry) =>
    (selectedLine === '' || entry.line === selectedLine) && entry.feeds?.texts !== false);
  if (scoped.length === 0) {
    return null;
  }
  if (scoped.length === 1) {
    const info = captureLineInfo(scoped[0], lineMap, whenFn);
    return {
      state: info.state,
      attention: info.attention,
      badge: info.badge,
      text: info.explanation,
      count: 1,
    };
  }
  const infos = scoped.map((entry) => captureLineInfo(entry, lineMap, whenFn));
  const attentionInfos = infos.filter((info) => info.attention);
  if (attentionInfos.length > 0) {
    const names = attentionInfos.map((info) => `${info.label} (${info.short})`).join(', ');
    return {
      state: 'attention',
      attention: true,
      badge: attentionInfos.length === 1 ? '1 line needs attention' : `${attentionInfos.length} lines need attention`,
      text: `${names}.`,
      count: infos.length,
    };
  }
  if (infos.every((info) => info.state === 'fresh')) {
    return {
      state: 'fresh',
      attention: false,
      badge: 'Fresh',
      text: `All ${infos.length} capture lines are checking in normally.`,
      count: infos.length,
    };
  }
  const counts = new Map();
  for (const info of infos) {
    counts.set(info.state, (counts.get(info.state) ?? 0) + 1);
  }
  const summaryParts = [];
  for (const [state, label] of Object.entries(CAPTURE_STATE_LABELS)) {
    const count = counts.get(state) ?? 0;
    if (count > 0) {
      summaryParts.push(`${count} ${label.toLowerCase()}`);
    }
  }
  return {
    state: 'mixed',
    attention: false,
    badge: 'Capture',
    text: `${summaryParts.join(' · ')}.`,
    count: infos.length,
  };
}

// Maximum display lifetime for a one-time pairing code (matches PAIRING_MINUTES = 10).
export const CAPTURE_PAIRING_MAX_MS = 10 * 60_000;

// Remaining display lifetime in ms for a pairing code. Fails closed (returns 0)
// when `expiresAt` is missing, malformed, or already past `now`, and caps any
// clock-skewed future timestamp to CAPTURE_PAIRING_MAX_MS.
export function captureCodeLifetimeMs(expiresAt, now = Date.now()) {
  if (typeof expiresAt !== 'string' || !Number.isFinite(now)) {
    return 0;
  }
  const parsed = Date.parse(expiresAt);
  if (!Number.isFinite(parsed)) {
    return 0;
  }
  const remaining = parsed - now;
  if (remaining <= 0) {
    return 0;
  }
  return Math.min(remaining, CAPTURE_PAIRING_MAX_MS);
}

// Build status-bar items for capture lines from `capture_status` and `line_list`.
export function captureStatusItems(captureStatus, lineList = null, whenFn = defaultWhen) {
  if (captureStatus === null || captureStatus === undefined) {
    return [];
  }
  if (captureStatus.result !== 'status') {
    return [{
      key: 'capture:unknown',
      name: 'Capture',
      short: 'not known',
      attention: true,
      lines: [{ kind: 'unknown', text: 'Capture status could not be loaded.' }],
    }];
  }
  const entries = Array.isArray(captureStatus.lines) ? captureStatus.lines : [];
  if (entries.length === 0) {
    return [];
  }
  const lineMap = new Map((lineList?.result === 'listed' && Array.isArray(lineList.lines) ? lineList.lines : []).map((one) => [one.id, one]));
  return entries.map((entry) => {
    const info = captureLineInfo(entry, lineMap, whenFn);
    return {
      key: `capture:${info.line}`,
      name: info.label,
      short: info.short,
      attention: info.attention,
      lines: info.lines,
      captureState: info.state,
    };
  });
}

export const CAPTURE_KIND_WORDS = {
  phone: 'Phone app',
  feeder: 'Feeder',
};

export const CAPTURE_DOOR_WORDS = {
  texts: 'Texts',
  calls: 'Calls',
  contacts_in: 'Contacts',
};

export function captureDeviceSummary(device, whenFn = defaultWhen) {
  const kind = CAPTURE_KIND_WORDS[device.kind] ?? device.kind;
  const openDoors = ['texts', 'calls', 'contacts_in'].filter((door) => device.doors?.[door] === true).map((door) => CAPTURE_DOOR_WORDS[door]);
  const doorsText = openDoors.length === 0 ? 'No doors on' : `Doors on: ${openDoors.join(', ')}`;
  const seenText = device.last_seen_at === null || device.last_seen_at === undefined ? 'never' : whenFn(device.last_seen_at);
  const madeText = device.made_at ? whenFn(device.made_at) : '';
  return {
    kind,
    status: device.on ? 'On' : 'Off',
    doorsText,
    seenText,
    madeText,
  };
}
