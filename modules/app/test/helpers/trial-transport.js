// Fictional operation results for this file. All mutable state lives in this page.
const sampleClock = Date.UTC(2026, 0, 15, 14, 50); // Thursday, 6:50 a.m. Pacific
const kinds = { mail: 'Email', text: 'Text', call: 'Voicemail' };
const sources = [
  ...northbank.mail.map((message) => ['mail', message]),
  ['text', northbank.text],
  ['call', northbank.voicemail],
].map(([kind, message]) => ({
  ...message,
  kind,
  account: kind === 'mail' ? 'northbank-office' : 'northbank-site',
  sent_at: new Date(sampleClock - message.minutesAgo * 60_000).toISOString(),
  trial_time: '6:' + (50 - message.minutesAgo) + ' a.m.',
}));
const matters = new Map(Object.entries(northbank.matters).map(([key, matter]) => [
  key, {
    id: key, version: 1, summary: '', latest_update: '', state: 'open',
    snoozed_until: null, main_action: null, notes: '', due: null, set_by_you: [],
    ...matter,
    next_action: key === 'pour' ? matter.next_action : matter.next_action + ' ' + matter.timing,
  },
]));
const matterHistory = new Map([...matters.keys()].map((id) => [id, []]));
const layout = new Map();
const trialStorage = {
  getItem: (key) => layout.get(key) ?? null,
  setItem: (key, value) => layout.set(key, value),
  removeItem: (key) => layout.delete(key),
};
const replies = new Map();
let sequence = 0;
const trialRequest = () => 'offline-' + (++sequence);
const readOnly = { result: 'offline_only', description: 'Unavailable in this offline sample.' };

function trialRoute(hash) {
  return /^(?:|#\/(?:matter\/(?:pour|steel|change))?)(?:\?(?:show=waiting(?:&at=messages)?|at=messages))?$/.test(hash);
}

function trialCounts() {
  const all = [...matters.values()];
  return {
    brief: all.filter((matter) => matter.state === 'open').length,
    waiting: all.filter((matter) => matter.state === 'waiting').length,
  };
}

function drawTrialCounts() {
  for (const [view, count] of Object.entries(trialCounts())) {
    const badge = document.querySelector(`[data-nav-count="${view}"]`);
    const value = String(count);
    if (badge.textContent !== value) badge.textContent = value;
  }
}

function getBrief(waiting) {
  const shown = [...matters.values()].filter((matter) => matter.state === (waiting ? 'waiting' : 'open'));
  return {
    result: 'brief', fields: [], lanes: ['work'], values: {},
    counts: trialCounts(),
    groups: [{ kind: 'do', matters: shown }],
    lines: Object.fromEntries(shown.map(({ id }) => {
      const last = sources.findLast((message) => message.matter === id);
      return [id, { from: { kind: last.kind, account: last.account }, person: null }];
    })),
  };
}

function getMatter(matter) {
  return {
    result: 'matter', matter, history: matterHistory.get(matter.id), people: [], fields: [], values: {},
    messages: sources.filter((message) => message.matter === matter.id).map((message) => ({
      message: message.id, link: message.id, sender: message.sender,
      quote: message.quote, sent_at: message.sent_at, trial_time: message.trial_time,
      trial_channel: kinds[message.kind],
    })),
  };
}

function updateMatter(operation, input, matter) {
  if (!matter) return { result: 'unknown_matter', description: 'This sample matter was not found.' };
  if (operation === 'matter_edit') {
    if (typeof input.notes !== 'string' || input.notes.length > 2000) return readOnly;
    if (input.version !== matter.version) return { result: 'changed_since', matter };
    if (input.notes === matter.notes) return { result: 'already_so', matter };
    matter.notes = input.notes;
  } else {
    if (!['open', 'waiting', 'done', 'dismissed'].includes(input.to)) return readOnly;
    if (input.version !== undefined && input.version !== matter.version) return { result: 'changed_since', matter };
    if (input.to === matter.state) return { result: 'already_so', matter };
    matter.state = input.to;
  }
  matter.version += 1;
  matterHistory.get(matter.id).push({
    at: new Date(sampleClock).toISOString(),
    who: 'you',
    what: operation === 'matter_edit' ? 'Edited notes in the sample.'
      : { open: 'Returned to the Brief.', waiting: 'Moved to Waiting.', done: 'Marked done.', dismissed: 'Dismissed.' }[input.to],
  });
  // The narrow detail does not render the Brief again. Paint the same counts
  // the list would read as soon as a state change (including Undo) commits.
  if (operation === 'matter_set_state') drawTrialCounts();
  return { result: 'changed', matter };
}

function trialOperation(operation, input) {
  const matter = matters.get(input.matter);
  switch (operation) {
    case 'brief_list': return getBrief(input.show === 'waiting');
    case 'matter_get': return matter ? getMatter(matter) : { result: 'unknown_matter' };
    case 'matter_edit':
    case 'matter_set_state': {
      if (typeof input.request_id !== 'string') return readOnly;
      if (!replies.has(input.request_id)) {
        replies.set(input.request_id, structuredClone(updateMatter(operation, input, matter)));
      }
      return replies.get(input.request_id);
    }
    case 'source_open': {
      const source = sources.find((message) => message.id === input.message);
      if (!source) return { result: 'unknown_message' };
      const byline = source.subject ?? (source.kind === 'call' ? 'Voicemail transcript' : 'Site text');
      return { result: 'offline_copy', description: byline + ' — ' + source.body };
    }
    case 'account_list': return { result: 'listed', accounts: [{ id: 'northbank-office', label: northbank.mailbox }] };
    case 'line_list': return { result: 'listed', lines: [{ id: 'northbank-site', label: northbank.line }] };
    case 'agent_list': return { result: 'listed', agents: [] };
    case 'settings_get': return { result: 'settings', settings: { lanes: ['work'] } };
    default: return readOnly;
  }
}

function trialResponse(path, init) {
  const operation = path.startsWith('/api/') ? path.slice('/api/'.length) : '';
  return new Response(JSON.stringify(trialOperation(operation, JSON.parse(init.body))), {
    headers: { 'Content-Type': 'application/json' },
  });
}

// Direct file open starts the trial. Other routes cannot expose inactive app sections.
if (!trialRoute(location.hash)) historyReplace();
document.addEventListener('click', guardLink, true);
document.addEventListener('auxclick', guardLink, true);
function guardLink(event) {
  const link = event.target.closest('a[href]');
  if (link && !trialRoute(link.getAttribute('href'))) event.preventDefault();
}
function historyReplace() {
  window.history.replaceState(null, '', '#/');
}
document.querySelector('[data-trial-reset]').addEventListener('click', () => {
  historyReplace();
  location.reload();
});
