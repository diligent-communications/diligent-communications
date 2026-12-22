const UNDO_MS = 10_000;
// A delayed callback is allowed one second of browser scheduling. Either
// clock can catch a suspended page, including platforms that pause one.
const LATE_MS = 1_000;
// Cumulative delays put the last replay beyond a sixty-second server hold.
const REPLAY_DELAYS = [0, 15_000, 20_000, 30_000];
const REPLAY_WINDOW_MS = 90_000;
const CLOCK = { wall: () => Date.now(), mono: () => performance.now(), set: (run, ms) => setTimeout(run, ms), clear: (timer) => clearTimeout(timer) };

const UNKNOWN = 'Diligent could not tell whether this mail went. It will not be sent again by itself.';
const TRYING = 'Diligent is still trying this send.';
const AWAY = 'Diligent stopped trying because this device was away.';
const WINDOW_ENDED = 'Diligent stopped trying because the send window ended.';
const NO_CLAIM_YET = 'There is no send claim yet. An earlier request may still finish.';
const CANCEL_BUSY = 'Diligent is still checking this send.';
const NO_SEND = 'No send of that draft is recorded.';
const GMAIL_DRAFT_KEPT = 'Diligent left the Gmail draft in place.';
const CLAIM_WORDS = {
  sent: 'Gmail took the mail. That does not say it arrived.',
  not_sent: 'Gmail refused to send this draft. It was not sent, and Diligent will not send this draft again.',
  withdrawn: 'Gmail deleted the draft, and it was not in Sent.',
  cancelled: 'Nothing was sent. Diligent will not send this draft again.',
};
const BEFORE_CLAIM = {
  draft_busy: 'Diligent is saving, discarding or sending this draft right now.',
  draft_changed: 'The draft changed since it was saved.',
  draft_parent_changed: 'The draft could not be matched to its saved original.',
  gone: 'Gmail no longer has this draft.',
  no_recipient: 'Add at least one address in To or Cc.',
  has_bcc: 'This draft has a Bcc address.',
  not_own_draft: 'This draft does not carry a Gmail-form Message-ID.',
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
const REOPEN = new Set(['draft_busy', 'draft_changed', 'draft_parent_changed', 'no_recipient', 'has_bcc', 'not_own_draft', 'not_reachable', 'rate_limited']);
// Only kept refusals fixed by this draft can settle an unanswered request.
const DRAFT_REFUSALS = new Set(['draft_changed', 'draft_parent_changed', 'gone', 'no_recipient', 'has_bcc', 'not_own_draft']);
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
  const now = () => ({ wall: clock.wall(), mono: clock.mono() });
  const elapsed = (since) => [clock.wall() - since.wall, clock.mono() - since.mono];
  const onSchedule = (since, delay) => elapsed(since).every((ms) => Math.abs(ms - delay) <= LATE_MS);

  function replayWindow(ticket, delay) {
    const [wall, mono] = elapsed(ticket);
    if (Math.min(wall, mono) < 0 || Math.abs(wall - mono) > LATE_MS) return AWAY;
    return Math.max(wall, mono) + delay > REPLAY_WINDOW_MS ? WINDOW_ENDED : '';
  }

  function stopReplays(entry) {
    entry.replaying = false;
    entry.cancelReplay?.();
  }

  function waitForReplay(entry, delay) {
    return new Promise((resolve) => {
      const timer = clock.set(() => {
        entry.cancelReplay = null;
        resolve(true);
      }, delay);
      entry.cancelReplay = () => {
        clock.clear(timer);
        entry.cancelReplay = null;
        resolve(false);
      };
    });
  }

  function uncertain(entry, detail = '') {
    entry.line = entry.replaying ? TRYING : UNKNOWN;
    entry.detail = [entry.replayStopped, detail].filter(Boolean).join(' ');
  }

  function mayCancel(entry) {
    return entry.recovering && entry.noClaim && !entry.replaying && !entry.claimKnown && entry.check;
  }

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
      if (entry.check) {
        const checkButton = button('Check', () => void check(entry), { disabled: entry.busy, 'data-mail-send-check': '' });
        controls.push(mayCancel(entry) ? el('div', { class: 'mail-send-check-actions' }, checkButton,
          button('Cancel this send', () => confirm(entry, 'cancel'), { disabled: entry.busy, 'data-mail-send-cancel': '' })) : checkButton);
      }
      if (entry.withdraw) controls.push(button('Withdraw', () => confirm(entry, 'withdraw'), { disabled: entry.busy, 'data-mail-send-withdraw': '' }));
      if (entry.reopen) controls.push(button('Open draft', () => reopen(entry.id), { disabled: entry.busy }));
      if (entry.copy) controls.push(button('Make a new draft from this', () => { if (entry.copy && !entry.busy) copy(entry, entry.words); }, { disabled: entry.busy, 'data-mail-send-copy': '' }));
      if (entry.signIn) controls.push(el('a', { href: '#/accounts', class: 'button button-quiet', text: 'Sign in again' }));
      if (entry.sent && entry.matter) controls.push(el('a', { href: `#/matter/${encodeURIComponent(entry.matter)}`, class: 'button button-quiet', text: 'Follow up in Brief' }));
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

  function start(draft, restore, hide, release, recovery) {
    if (!draft.area.valid() || !available(draft.area.account, draft.id)) return;
    const ticket = {
      area: draft.area, id: draft.id, context: replyContext(draft), words: { ...draft.values }, restore, release,
      recoveryKey: recovery === undefined ? undefined : draft.sharedReply.key,
      matter: draft.sharedReply?.exact ? draft.sharedReply.matter : undefined,
      input: { account: draft.area.account, draft: draft.id, version: draft.version, request_id: crypto.randomUUID(),
        ...(draft.sharedReply?.bound ? { reply_attempt: draft.sharedReply.attempt, ...recovery } : {}) },
      ...now(), page,
    };
    cancellation = '';
    wait = ticket;
    ticket.timer = clock.set(() => void finishSend(ticket).finally(() => {
      const entry = records.get(KEY(ticket.area.account, ticket.id));
      if (entry !== undefined && entry.releaseReply === release) entry.releaseReply = undefined;
      release?.();
    }), UNDO_MS);
    hide();
    draw();
  }

  function undo() {
    if (wait === null) return;
    const ticket = wait;
    stopWaiting(false);
    if (!ticket.area.valid() || !ticket.restore()) ticket.release?.();
  }

  function stopWaiting(release = true) {
    if (wait !== null) {
      clock.clear(wait.timer);
      if (release) wait.release?.();
    }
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
    const onTime = () => onSchedule(ticket, UNDO_MS);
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
      localAttempt: true, recovering: false, replaying: false, replayStopped: '', claimKnown: false, noClaim: false,
      releaseReply: ticket.release, matter: ticket.matter, sent: false });
    const current = () => live(entry) && ticket.page === page;
    draw();
    // Finish the device write before the network call. A reload can Check,
    // but lacks both the request ID and the input needed to replay a send.
    await entry.area.cache.put('send', entry.area.account, entry.id, { name: entry.name, context: entry.context });
    if (ticket.recoveryKey !== undefined && current()) {
      const marker = (await entry.area.cache.get('compose', entry.area.account, ticket.recoveryKey))?.data;
      if (current() && marker?.draft === ticket.id && marker.attempt === ticket.input.reply_attempt) {
        await entry.area.cache.put('compose', entry.area.account, ticket.recoveryKey, { ...marker, recoveryRequested: true });
      }
    }
    if (!current()) return;
    if (!onTime()) {
      void entry.area.cache.remove('send', entry.area.account, entry.id);
      return late();
    }
    let firstAnswerAt;
    for (const [attempt, delay] of [0, ...REPLAY_DELAYS].entries()) {
      if (!current() || entry.claimKnown) break;
      if (attempt > 0) {
        const scheduled = now();
        let reason = delay === 0 && !onSchedule(firstAnswerAt, 0) ? AWAY : replayWindow(ticket, delay);
        if (!reason && delay > 0) {
          if (!await waitForReplay(entry, delay) || !current() || entry.claimKnown) break;
          reason = onSchedule(scheduled, delay) ? replayWindow(ticket, 0) : AWAY;
        }
        if (reason) {
          stopReplays(entry);
          entry.replayStopped = reason;
          uncertain(entry);
          return draw();
        }
      }
      entry.noClaim = false;
      const answer = await call('mail_send', ticket.input);
      if (attempt === 0) firstAnswerAt = now();
      if (!current() || entry.claimKnown) break;
      entry.raw = answer;
      if (answer.result === 'unavailable') entry.recovering = true;
      const retry = entry.recovering && !DRAFT_REFUSALS.has(answer.result) &&
        !Object.hasOwn(CLAIM_WORDS, answer.result) && !['outcome_unknown', 'draft_gone'].includes(answer.result);
      entry.replaying = retry && attempt < REPLAY_DELAYS.length;
      if (entry.recovering) {
        Object.assign(entry, { busy: false, check: true });
        uncertain(entry);
        draw();
      }
      // Replay immediately after silence. Subsequent reads and retries leave
      // Check available and use the same input from this tap.
      if (attempt !== 0 || !retry) await check(entry, true);
      if (!retry || entry.claimKnown) break;
    }
  }

  async function readClaim(entry, confirmed) {
    const { account } = entry.area;
    const answer = confirmed ?? await call('send_status', { account, draft: entry.id });
    if (!live(entry)) return;
    const result = answer.result;
    entry.draftKept ||= answer.gmail_draft_kept === true;
    if (result === 'no_send' && entry.quiet && !entry.recovering) {
      Object.assign(entry, { busy: false, blocked: false, check: false, withdraw: false });
      return draw();
    }
    entry.quiet = false;
    Object.assign(entry, { busy: false, blocked: true, locallyCancelled: false, detail: '', check: true, withdraw: false, reopen: false, copy: false, signIn: SIGN_IN.has(result), noClaim: false });
    if (Object.hasOwn(CLAIM_WORDS, result)) {
      entry.claimKnown = true;
      entry.settled = true;
      entry.sent = result === 'sent';
      stopReplays(entry);
      entry.line = CLAIM_WORDS[result];
      if (entry.draftKept) entry.detail = GMAIL_DRAFT_KEPT;
      entry.check = entry.withdraw = false;
      void entry.area.cache.remove('send', account, entry.id);
      if (result !== 'sent' && entry.words === null) await readWords(entry);
      if (!live(entry)) return;
      entry.copy = result !== 'sent' && entry.words !== null;
      if (result !== 'sent' && entry.words === null) entry.detail = 'The draft text is unavailable.';
      const leftDrafts = !entry.draftKept && (result === 'sent' || result === 'withdrawn');
      if (leftDrafts) void entry.area.cache.remove('draft-context', account, entry.id);
      updated(entry.area, leftDrafts ? entry.context?.thread ?? null : null);
    } else if (result === 'no_send') {
      const preClaim = entry.raw?.result;
      const gone = entry.gone && !entry.recovering && (!entry.localAttempt || entry.raw !== null);
      const known = gone || (Object.hasOwn(BEFORE_CLAIM, preClaim) && (!entry.recovering || DRAFT_REFUSALS.has(preClaim)));
      if (known) {
        entry.line = BEFORE_CLAIM[gone ? 'gone' : preClaim];
        entry.detail = NO_SEND;
      } else {
        // A held row also answers no_send. Its age only permits takeover;
        // the holder can still claim it, and a pre-hold run may yet arrive.
        uncertain(entry, entry.replaying ? '' : NO_CLAIM_YET);
      }
      entry.signIn = known && SIGN_IN.has(preClaim);
      entry.reopen = known && !entry.gone && REOPEN.has(preClaim);
      entry.blocked = !entry.reopen;
      entry.check = !known;
      entry.noClaim = !known;
      entry.withdraw = false;
      if (known) void entry.area.cache.remove('send', account, entry.id);
    } else {
      if (['outcome_unknown', 'draft_gone'].includes(result)) {
        entry.claimKnown = true;
        stopReplays(entry);
      }
      entry.withdraw = entry.claimKnown && !entry.settled && !entry.draftKept;
      uncertain(entry, result === 'draft_gone' ? 'The draft is no longer in Drafts and was not found in Sent. To send this mail, start a new draft.'
        : entry.draftKept ? GMAIL_DRAFT_KEPT : answer.in_drafts ? 'The draft is still in Drafts.' : entry.replaying ? '' : BEFORE_CLAIM[result]);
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

  function check(entry, fresh = false, confirmed) {
    if (entry.read && !fresh) return entry.read;
    const run = (entry.read ?? Promise.resolve()).then(async () => {
      try { if (live(entry)) await readClaim(entry, confirmed); }
      finally { if (entry.read === run) entry.read = null; }
    });
    entry.read = run;
    return run;
  }

  function confirm(entry, action) {
    const cancelling = action === 'cancel';
    const allowed = () => live(entry) && !entry.busy && (cancelling ? mayCancel(entry) : entry.withdraw);
    if (confirmation !== null || !allowed()) return;
    const close = button(cancelling ? 'Keep checking' : 'Cancel', () => dialog.close(), { autofocus: true });
    const accept = button(cancelling ? 'Cancel this send' : 'Withdraw', async () => {
      close.disabled = accept.disabled = true;
      if (cancelling && entry.read) {
        await entry.read;
        if (!allowed()) return dialog.close();
      }
      entry.busy = true;
      draw();
      if (cancelling) await cancelSend(entry);
      else {
        // The delete can remove the only copy available to the editor.
        if (entry.words === null) await readWords(entry);
        if (!live(entry)) return;
        entry.withdrawRequest ??= crypto.randomUUID();
        const answer = await call('send_withdraw', { account: entry.area.account, draft: entry.id, request_id: entry.withdrawRequest });
        if (!live(entry)) return;
        if (answer.result !== 'unavailable') entry.withdrawRequest = null;
        entry.raw = null;
        await check(entry, true);
      }
      dialog.close();
    }, { class: 'button button-main', [`data-mail-send-confirm-${action}`]: '' });
    const title = `mail-${action}-title`;
    const dialog = el('dialog', { class: 'mail-write-discard-dialog', 'aria-labelledby': title },
      el('h2', { id: title, text: cancelling ? 'Cancel this send?' : 'Withdraw this draft?' }),
      el('p', { class: 'mail-send-detail', text: draftName(entry.name) }),
      el('div', { class: 'mail-write-confirm-row' }, el('p', { text: cancelling
        ? 'If Diligent can cancel the send, this draft cannot be sent again.'
        : 'If the send is still open, Gmail will delete this unsent draft for good.' }), close, accept));
    confirmation = dialog;
    dialog.addEventListener('cancel', (event) => { if (accept.disabled) event.preventDefault(); });
    dialog.addEventListener('close', () => { dialog.remove(); confirmation = null; });
    dialogHost().append(dialog);
    dialog.showModal();
  }

  async function cancelSend(entry) {
    entry.cancelRequest ??= crypto.randomUUID();
    const answer = await call('send_cancel', { account: entry.area.account, draft: entry.id, request_id: entry.cancelRequest });
    if (!live(entry)) return;
    if (answer.result !== 'unavailable') entry.cancelRequest = null;
    if (answer.result === 'cancelled') return check(entry, true, answer);
    if (answer.result === 'outcome_unknown' || Object.hasOwn(CLAIM_WORDS, answer.result)) {
      entry.claimKnown = true;
      return check(entry, true);
    }
    entry.busy = false;
    entry.line = answer.result === 'draft_busy' ? CANCEL_BUSY : 'Diligent could not confirm the cancellation.';
    entry.detail = 'Check the send or try cancelling again.';
    draw();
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
      if (!entry.busy && !entry.settled) {
        stopReplays(entry);
        entry.draftKept ||= claim.gmail_draft_kept === true;
        Object.assign(entry, { claimKnown: true, blocked: true, quiet: false, dismissed: false, check: true, withdraw: !entry.draftKept, copy: false, reopen: false });
        uncertain(entry, entry.draftKept ? GMAIL_DRAFT_KEPT : '');
      }
    }
    draw();
    for (const id of retained) {
      if (view !== showing || !area.visible()) return;
      if (!ids.has(id) && wait?.id !== id) await check(await restoreMarker(area, id));
    }
  }

  function clearRecords(account) {
    for (const [key, entry] of records) {
      if (account !== undefined && entry.area.account !== account) continue;
      stopReplays(entry);
      records.delete(key);
      // The cleared record fences off the result even if its response is still on the way.
      entry.releaseReply?.();
    }
  }

  return {
    available, offerUndo, start, visit, inspect, checkOpenedDraft, checkGone, cancelWait,
    disconnect(account) {
      cancelWait(account);
      clearRecords(account);
      draw();
    },
    suspend() { page += 1; clearRecords(); showing = null; confirmation?.close(); stopWaiting(); },
    leave() { showing = null; confirmation?.close(); draw(); },
    forget() {
      if (wait !== null) cancellation = CANCELED;
      clearRecords(); confirmation?.close(); showing = null; stopWaiting();
    },
  };
}
