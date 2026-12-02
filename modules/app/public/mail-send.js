const UNDO_MS = 10_000;
// A delayed callback is allowed one second of browser scheduling. Either
// clock can catch a suspended page, including platforms that pause one.
const LATE_MS = 1_000;
// Cumulative delays put the last replay beyond a sixty-second server hold.
const REPLAY_DELAYS = [0, 15_000, 20_000, 30_000];
const CLOCK = { wall: () => Date.now(), mono: () => performance.now(), set: (run, ms) => setTimeout(run, ms), clear: (timer) => clearTimeout(timer) };

const UNKNOWN = 'Diligent could not tell whether this mail went. It will not be sent again by itself.';
const NO_SEND = 'No send of that draft is recorded.';
const CLAIM_WORDS = {
  sent: 'Gmail took the mail. That does not say it arrived.',
  not_sent: 'Gmail refused to send this draft. It was not sent, and Diligent will not send this draft again.',
  withdrawn: 'Gmail deleted the draft, and it was not in Sent.',
};
const BEFORE_CLAIM = {
  draft_busy: 'Diligent is saving, discarding or sending this draft right now.',
  draft_changed: 'The draft changed since it was saved.',
  gone: 'Gmail no longer has this draft.',
  no_recipient: 'Add at least one address in To or Cc.',
  has_bcc: 'This draft has a Bcc address.',
  not_own_draft: 'Diligent can send only drafts it wrote.',
  unknown_account: 'This mailbox could not be found.',
  disconnected: 'This mailbox is disconnected.',
  needs_sign_in: 'Sign in to Google again.',
  needs_wider_permission: 'Sign in to Google again to let Diligent change this mailbox.',
  not_reachable: 'Gmail could not be reached.',
  setup_refused: 'Google refused the mailbox setup.',
  unreadable: 'Diligent could not read this mailbox.',
  refused_address: 'The Gmail request was refused.',
  rate_limited: 'Gmail is limiting requests. Try again later.',
  domain_policy: 'Your Google administrator has blocked access.',
  not_allowed: 'This sign-in cannot send from this mailbox.',
  invalid_input: 'Diligent could not read the draft reference.',
  request_id_reused: 'Diligent could not identify this send.',
};
const SIGN_IN = new Set(['disconnected', 'needs_sign_in', 'needs_wider_permission']);
const REOPEN = new Set(['draft_busy', 'draft_changed', 'no_recipient', 'has_bcc', 'not_own_draft', 'not_reachable', 'rate_limited']);
// Only refusals kept by the door can settle an earlier unanswered request.
const KEPT_REFUSALS = new Set(['draft_changed', 'gone', 'no_recipient', 'has_bcc', 'not_own_draft', 'rate_limited', 'domain_policy']);
const CANCELED = 'The send was canceled. Nothing was sent.';
const KEY = (account, id) => `${account}:${id}`;
const replyContext = ({ kind, parent, originalSubject, thread }) => ({ kind, parent, originalSubject, thread });

function draftName(name) {
  if (!name) return 'This device has no saved subject or recipients for this draft.';
  const recipients = [name.to && `To ${name.to}`, name.cc && `Cc ${name.cc}`].filter(Boolean).join(' · ');
  return `${name.subject || 'No subject'} · ${recipients || 'No recipients'}`;
}

export function mailSender({ el, call, host, reopen, copy, updated, changed, clock = CLOCK, dialogHost = () => document.body }) {
  let wait = null;
  let showing = null;
  let confirmation = null;
  let cancellation = '';
  let page = 0;
  const records = new Map();
  const button = (text, click, attr = {}) => el('button', { type: 'button', class: 'button button-quiet', onclick: click, ...attr, text });

  function draw() {
    const spot = host();
    if (spot === null) return;
    const account = showing?.account;
    const rows = [];
    if (wait !== null) rows.push(el('article', { class: 'mail-send-row', 'data-mail-send-wait': '' },
      el('span', { role: 'status', text: 'Sending…' }), button('Undo', undo, { 'data-mail-send-undo': '' })));
    if (cancellation) rows.push(el('article', { class: 'mail-send-row' },
      el('span', { role: 'status', text: cancellation }),
      button('Dismiss', () => { cancellation = ''; draw(); })));
    for (const entry of records.values()) {
      if ((entry.area.account !== account && !(entry.busy && entry.line === 'Sending…')) || entry.dismissed || entry.quiet) continue;
      const controls = [];
      if (entry.check) controls.push(button('Check', () => void check(entry), { disabled: entry.busy, 'data-mail-send-check': '' }));
      if (entry.withdraw) controls.push(button('Withdraw', () => confirm(entry), { disabled: entry.busy, 'data-mail-send-withdraw': '' }));
      if (entry.reopen) controls.push(button('Open draft', () => reopen(entry.id), { disabled: entry.busy }));
      if (entry.copy) controls.push(button('Make a new draft from this', () => { if (entry.copy && !entry.busy) copy(entry, entry.words); }, { disabled: entry.busy, 'data-mail-send-copy': '' }));
      if (entry.signIn) controls.push(el('a', { href: '#/accounts', class: 'button button-quiet', text: 'Sign in again' }));
      if (!entry.check && !entry.busy) controls.push(button('Dismiss', () => { entry.dismissed = true; draw(); }));
      rows.push(el('article', { class: 'mail-send-row', 'data-mail-send-claim': entry.id },
        el('div', { class: 'mail-send-description', role: 'status' },
          entry.withdraw ? el('p', { class: 'mail-send-detail', text: draftName(entry.name) }) : null,
          el('p', { class: 'mail-send-line', text: entry.line }),
          entry.detail ? el('p', { class: 'mail-send-detail', text: entry.detail }) : null), ...controls));
    }
    spot.replaceChildren(...rows);
    spot.hidden = rows.length === 0;
    changed();
  }

  function find(area, id, words = null, context = null) {
    const key = KEY(area.account, id);
    let entry = records.get(key);
    if (entry === undefined) {
      entry = { id, area, words, blocked: true, line: UNKNOWN, detail: '', check: true, withdraw: true, busy: false, raw: null };
      records.set(key, entry);
    } else if (words !== null && entry.words === null) entry.words = words;
    if (context?.parent || entry.context === undefined) entry.context = context;
    return entry;
  }

  function live(entry) {
    return entry.area.valid() && records.get(KEY(entry.area.account, entry.id)) === entry;
  }

  function available(account, id) {
    return wait === null && !records.get(KEY(account, id))?.blocked;
  }

  function offerUndo(account, id) {
    if (wait?.area.account !== account || wait.id !== id) return false;
    host()?.querySelector?.('[data-mail-send-undo]')?.focus();
    return true;
  }

  function start(draft, restore, hide) {
    if (!draft.area.valid() || !available(draft.area.account, draft.id)) return;
    const ticket = {
      area: draft.area, id: draft.id, context: replyContext(draft), words: { ...draft.values }, restore,
      input: { account: draft.area.account, draft: draft.id, version: draft.version, request_id: crypto.randomUUID() },
      wall: clock.wall(), mono: clock.mono(), page,
    };
    cancellation = '';
    wait = ticket;
    ticket.timer = clock.set(() => void finishSend(ticket), UNDO_MS);
    hide();
    draw();
  }

  function undo() {
    if (wait === null) return;
    const ticket = wait;
    stopWaiting();
    if (ticket.area.valid()) ticket.restore();
  }

  function stopWaiting() {
    if (wait !== null) clock.clear(wait.timer);
    wait = null;
    draw();
  }

  function cancelWait(account) {
    if (wait === null || (account !== undefined && wait.area.account !== account)) return;
    cancellation = CANCELED;
    stopWaiting();
  }

  async function finishSend(ticket) {
    if (wait !== ticket) return;
    wait = null;
    if (!ticket.area.valid()) return draw();
    const onTime = () => [clock.wall() - ticket.wall, clock.mono() - ticket.mono]
      .every((elapsed) => elapsed >= UNDO_MS - LATE_MS && elapsed <= UNDO_MS + LATE_MS);
    const entry = find(ticket.area, ticket.id, ticket.words, ticket.context);
    const late = () => {
      Object.assign(entry, { line: 'The send wait ended late. Nothing was sent.', detail: 'The draft is still in Drafts.',
        busy: false, check: false, withdraw: false, blocked: false, reopen: true, dismissed: false, quiet: false, locallyCancelled: true, localAttempt: false });
      if (showing?.account !== ticket.area.account) cancellation = `${entry.line} ${entry.detail}`;
      draw();
    };
    if (!onTime()) return late();
    const { subject, to, cc } = ticket.words;
    Object.assign(entry, { busy: true, blocked: true, dismissed: false, quiet: false, locallyCancelled: false, check: false, withdraw: false, reopen: false, copy: false, signIn: false,
      line: 'Sending…', detail: '', words: ticket.words, name: { subject, to, cc }, raw: null,
      localAttempt: true, recovering: false, replaying: false, claimKnown: false });
    const current = () => live(entry) && ticket.page === page;
    draw();
    // Finish the device write before the network call. A reload can Check,
    // but lacks both the request ID and the input needed to replay a send.
    await entry.area.cache.put('send', entry.area.account, entry.id, { name: entry.name, context: entry.context });
    if (!current()) return;
    if (!onTime()) {
      void entry.area.cache.remove('send', entry.area.account, entry.id);
      return late();
    }
    for (const [attempt, delay] of [0, ...REPLAY_DELAYS].entries()) {
      if (delay > 0) await new Promise((resolve) => clock.set(resolve, delay));
      if (!current() || entry.claimKnown) break;
      const answer = await call('mail_send', ticket.input);
      if (!current() || entry.claimKnown) break;
      entry.raw = answer;
      if (answer.result === 'unavailable') entry.recovering = true;
      const retry = entry.recovering && !KEPT_REFUSALS.has(answer.result) &&
        !Object.hasOwn(CLAIM_WORDS, answer.result) && !['outcome_unknown', 'draft_gone'].includes(answer.result);
      entry.replaying = retry && attempt < REPLAY_DELAYS.length;
      if (entry.recovering) {
        Object.assign(entry, { busy: false, check: true, line: UNKNOWN, detail: entry.replaying ? 'Diligent is still finding out.' : '' });
        draw();
      }
      // Replay immediately after silence. Subsequent reads and retries leave
      // Check available and use the same input from this tap.
      if (attempt !== 0 || !retry) await check(entry, true);
      if (!retry || entry.claimKnown) break;
    }
  }

  async function readClaim(entry) {
    const { account } = entry.area;
    const answer = await call('send_status', { account, draft: entry.id });
    if (!live(entry)) return;
    const result = answer.result;
    if (result === 'no_send' && entry.quiet && !entry.recovering) {
      Object.assign(entry, { busy: false, blocked: false, check: false, withdraw: false });
      return draw();
    }
    entry.quiet = false;
    Object.assign(entry, { busy: false, blocked: true, locallyCancelled: false, detail: '', check: true, withdraw: false, reopen: false, copy: false, signIn: SIGN_IN.has(result) });
    if (Object.hasOwn(CLAIM_WORDS, result)) {
      entry.claimKnown = true;
      entry.settled = true;
      entry.replaying = false;
      entry.line = CLAIM_WORDS[result];
      entry.check = entry.withdraw = false;
      // The copy affordance is derived from this read of the row only.
      if (result !== 'sent' && entry.words === null) await readWords(entry);
      if (!live(entry)) return;
      entry.copy = result !== 'sent' && entry.words !== null;
      if (result !== 'sent' && entry.words === null) entry.detail = 'The draft text is unavailable.';
      void entry.area.cache.remove('send', account, entry.id);
      if (result !== 'not_sent') void entry.area.cache.remove('draft-context', account, entry.id);
      updated(entry.area, result === 'sent' || result === 'withdrawn' ? entry.context?.thread ?? null : null);
    } else if (result === 'no_send') {
      const preClaim = entry.raw?.result;
      const gone = entry.gone && !entry.recovering && (!entry.localAttempt || entry.raw !== null);
      const known = gone || (Object.hasOwn(BEFORE_CLAIM, preClaim) && (!entry.recovering || KEPT_REFUSALS.has(preClaim)));
      entry.line = known ? BEFORE_CLAIM[gone ? 'gone' : preClaim] : UNKNOWN;
      entry.detail = known ? NO_SEND : entry.replaying ? 'Diligent is still finding out.' : '';
      entry.signIn = known && SIGN_IN.has(preClaim);
      entry.reopen = known && !entry.gone && REOPEN.has(preClaim);
      entry.blocked = !entry.reopen;
      entry.check = !known;
      entry.withdraw = false;
      if (known) void entry.area.cache.remove('send', account, entry.id);
    } else {
      if (['outcome_unknown', 'draft_gone'].includes(result)) {
        entry.claimKnown = true;
        entry.replaying = false;
      }
      entry.withdraw = entry.claimKnown && !entry.settled;
      entry.line = UNKNOWN;
      entry.detail = result === 'draft_gone' ? 'The draft is no longer in Drafts and was not found in Sent.'
        : answer.in_drafts ? 'The draft is still in Drafts.' : entry.replaying ? 'Diligent is still finding out.' : BEFORE_CLAIM[result] ?? '';
    }
    draw();
  }

  async function readWords(entry) {
    const answer = await call('draft_get', { account: entry.area.account, draft: entry.id });
    if (live(entry) && answer.result === 'draft') {
      const saved = entry.context?.parent ? null : await entry.area.cache.get('draft-context', entry.area.account, entry.id);
      if (!live(entry)) return;
      if (saved && saved.data.version === answer.version) entry.context = replyContext(saved.data);
      entry.words = { to: answer.to, cc: answer.cc, subject: answer.subject, text: answer.text };
      entry.context = { ...entry.context, thread: answer.thread };
    }
  }

  function check(entry, fresh = false) {
    if (entry.read && !fresh) return entry.read;
    const run = (entry.read ?? Promise.resolve()).then(async () => {
      try { if (live(entry)) await readClaim(entry); }
      finally { if (entry.read === run) entry.read = null; }
    });
    entry.read = run;
    return run;
  }

  function confirm(entry) {
    if (confirmation !== null || !live(entry) || entry.busy || !entry.withdraw) return;
    const cancel = button('Cancel', () => dialog.close(), { autofocus: true });
    const withdraw = button('Withdraw', async () => {
      cancel.disabled = withdraw.disabled = true;
      entry.busy = true;
      draw();
      // The delete can remove the only copy available to the editor.
      if (entry.words === null) await readWords(entry);
      if (!live(entry)) return;
      entry.withdrawRequest ??= crypto.randomUUID();
      const answer = await call('send_withdraw', { account: entry.area.account, draft: entry.id, request_id: entry.withdrawRequest });
      if (!live(entry)) return;
      if (answer.result !== 'unavailable') entry.withdrawRequest = null;
      entry.raw = null;
      await check(entry, true);
      dialog.close();
    }, { class: 'button button-main', 'data-mail-send-confirm-withdraw': '' });
    const dialog = el('dialog', { class: 'mail-write-discard-dialog', 'aria-labelledby': 'mail-withdraw-title' },
      el('h2', { id: 'mail-withdraw-title', text: 'Withdraw this draft?' }),
      el('p', { class: 'mail-send-detail', text: draftName(entry.name) }),
      el('div', { class: 'mail-write-confirm-row' }, el('p', { text: 'If the send is still open, Gmail will delete this unsent draft for good.' }), cancel, withdraw));
    confirmation = dialog;
    dialog.addEventListener('cancel', (event) => { if (withdraw.disabled) event.preventDefault(); });
    dialog.addEventListener('close', () => { dialog.remove(); confirmation = null; });
    dialogHost().append(dialog);
    dialog.showModal();
  }

  function inspect(area, id, words, context) {
    const entry = find(area, id, words, context);
    entry.dismissed = false;
    entry.quiet = false;
    void check(entry);
  }

  async function checkOpenedDraft(area, id, words, context) {
    const newEntry = !records.has(KEY(area.account, id));
    const entry = find(area, id, words, context);
    if (newEntry || entry.locallyCancelled) entry.quiet = true;
    entry.blocked = true;
    await restoreMarker(area, id);
    if (live(entry)) return check(entry, true);
  }

  async function checkGone(area, id) {
    const entry = await restoreMarker(area, id);
    if (!live(entry)) return;
    entry.gone = true;
    entry.quiet = entry.dismissed = false;
    return check(entry);
  }

  async function restoreMarker(area, id) {
    const entry = find(area, id);
    const marker = await area.cache.get('send', area.account, id);
    if (!live(entry)) return entry;
    entry.name ??= marker?.data.name;
    entry.context ??= marker?.data.context;
    if (marker && !entry.localAttempt) {
      entry.recovering = true;
      entry.quiet = false;
    }
    return entry;
  }

  async function visit(area, place) {
    const prior = showing;
    if (prior?.account === area.account && (place !== 'drafts' || prior.place === 'drafts')) {
      prior.place = place;
      return draw();
    }
    showing = { account: area.account, place };
    const view = showing;
    draw();
    const [open, retained] = await Promise.all([call('send_status', { account: area.account }), area.cache.entries('send', area.account)]);
    if (view !== showing) return;
    if (!area.visible()) { showing = null; return; }
    const ids = new Set();
    for (const claim of open.result === 'listed' ? open.claims : []) {
      ids.add(claim.draft);
      const entry = await restoreMarker(area, claim.draft);
      if (view !== showing || !area.visible()) return;
      if (!entry.busy && !entry.settled) Object.assign(entry, { claimKnown: true, replaying: false, blocked: true, quiet: false, dismissed: false, line: UNKNOWN, detail: '', check: true, withdraw: true, copy: false, reopen: false });
    }
    draw();
    for (const id of retained) {
      if (view !== showing || !area.visible()) return;
      if (!ids.has(id) && wait?.id !== id) await check(await restoreMarker(area, id));
    }
  }

  return {
    available, offerUndo, start, visit, inspect, checkOpenedDraft, checkGone, cancelWait,
    disconnect(account) {
      cancelWait(account);
      for (const [key, entry] of records) if (entry.area.account === account) records.delete(key);
      draw();
    },
    suspend() { page += 1; records.clear(); showing = null; confirmation?.close(); stopWaiting(); },
    leave() { showing = null; confirmation?.close(); draw(); },
    forget() {
      if (wait !== null) cancellation = CANCELED;
      records.clear(); confirmation?.close(); showing = null; stopWaiting();
    },
  };
}
