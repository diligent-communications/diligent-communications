const UNDO_MS = 10_000;
// A delayed callback is allowed one second of browser scheduling. Either
// clock can catch a suspended page, including platforms that pause one.
const LATE_MS = 1_000;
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
const KEY = (account, id) => `${account}:${id}`;

export function mailSender({ el, call, host, reopen, copy, updated, changed, clock = CLOCK, dialogHost = () => document.body }) {
  let wait = null;
  let showing = null;
  let confirmation = null;
  let page = 0;
  const records = new Map();
  const button = (text, click, attr = {}) => el('button', { type: 'button', class: 'button button-quiet', onclick: click, ...attr, text });

  function draw() {
    const spot = host();
    if (spot === null) return;
    const account = showing?.account;
    const rows = [];
    if (wait !== null && wait.area.account === account) rows.push(el('article', { class: 'mail-send-row', 'data-mail-send-wait': '' },
      el('span', { role: 'status', text: 'Sending…' }), button('Undo', undo, { 'data-mail-send-undo': '' })));
    for (const entry of records.values()) {
      if (entry.area.account !== account || entry.dismissed || entry.quiet) continue;
      const controls = [];
      if (entry.check) controls.push(button('Check', () => void check(entry), { disabled: entry.busy, 'data-mail-send-check': '' }));
      if (entry.withdraw) controls.push(button('Withdraw', () => confirm(entry), { disabled: entry.busy, 'data-mail-send-withdraw': '' }));
      if (entry.reopen) controls.push(button('Open draft', () => reopen(entry.id), { disabled: entry.busy }));
      if (entry.copy) controls.push(button('Make a new draft from this', () => { if (entry.copy && !entry.busy) copy(entry, entry.words); }, { disabled: entry.busy, 'data-mail-send-copy': '' }));
      if (entry.signIn) controls.push(el('a', { href: '#/accounts', class: 'button button-quiet', text: 'Sign in again' }));
      if (!entry.check && !entry.busy) controls.push(button('Dismiss', () => { entry.dismissed = true; draw(); }));
      rows.push(el('article', { class: 'mail-send-row', 'data-mail-send-claim': entry.id },
        el('div', { class: 'mail-send-description', role: 'status' },
          el('p', { class: 'mail-send-line', text: entry.line }),
          entry.detail ? el('p', { class: 'mail-send-detail', text: entry.detail }) : null), ...controls));
    }
    spot.replaceChildren(...rows);
    spot.hidden = rows.length === 0;
    changed();
  }

  function find(area, id, words = null) {
    const key = KEY(area.account, id);
    let entry = records.get(key);
    if (entry === undefined) {
      entry = { id, area, words, blocked: true, line: UNKNOWN, detail: '', check: true, withdraw: true, busy: false, raw: null };
      records.set(key, entry);
    } else if (words !== null && entry.words === null) entry.words = words;
    return entry;
  }

  function live(entry) {
    return entry.area.valid() && records.get(KEY(entry.area.account, entry.id)) === entry;
  }

  function available(account, id) {
    return wait === null && !records.get(KEY(account, id))?.blocked;
  }

  function start(draft, restore, hide) {
    if (!draft.area.valid() || !available(draft.area.account, draft.id)) return;
    const ticket = {
      area: draft.area, id: draft.id, thread: draft.thread, words: { ...draft.values }, restore,
      input: { account: draft.area.account, draft: draft.id, version: draft.version, request_id: crypto.randomUUID() },
      wall: clock.wall(), mono: clock.mono(), page,
    };
    wait = ticket;
    ticket.timer = clock.set(() => void finishSend(ticket), UNDO_MS);
    hide();
    draw();
  }

  function undo() {
    if (wait === null) return;
    const ticket = wait;
    stopWaiting();
    if (ticket.area.visible()) ticket.restore();
  }

  function stopWaiting() {
    if (wait !== null) clock.clear(wait.timer);
    wait = null;
    draw();
  }

  async function finishSend(ticket) {
    if (wait !== ticket) return;
    wait = null;
    if (!ticket.area.valid()) return draw();
    const wall = clock.wall() - ticket.wall;
    const mono = clock.mono() - ticket.mono;
    if (wall < UNDO_MS - LATE_MS || mono < UNDO_MS - LATE_MS || Math.max(wall, mono) > UNDO_MS + LATE_MS) {
      Object.assign(find(ticket.area, ticket.id), { line: 'The send wait ended late. Nothing was sent.', detail: 'The draft is still in Drafts.',
        check: false, withdraw: false, blocked: false, reopen: true, dismissed: false, quiet: false, locallyCancelled: true });
      return draw();
    }
    const entry = find(ticket.area, ticket.id, ticket.words);
    Object.assign(entry, { busy: true, blocked: true, dismissed: false, quiet: false, locallyCancelled: false, check: false, withdraw: false, reopen: false, copy: false, signIn: false,
      line: 'Sending…', detail: '', words: ticket.words, raw: null, thread: ticket.thread });
    // Only after Undo expires may a reload marker exist. It can only Check.
    void entry.area.cache.put('send', entry.area.account, entry.id, {});
    draw();
    const ask = () => call('mail_send', ticket.input);
    const first = await ask();
    if (!live(entry) || ticket.page !== page) return;
    entry.raw = first.result === 'unavailable' ? await ask() : first;
    if (!live(entry) || ticket.page !== page) return;
    await readClaim(entry);
  }

  async function readClaim(entry) {
    const { account } = entry.area;
    const answer = await call('send_status', { account, draft: entry.id });
    if (!live(entry)) return;
    const result = answer.result;
    if (result === 'no_send' && entry.quiet) {
      Object.assign(entry, { busy: false, blocked: false, check: false, withdraw: false });
      return draw();
    }
    entry.quiet = false;
    Object.assign(entry, { busy: false, blocked: true, locallyCancelled: false, detail: '', check: true, withdraw: true, reopen: false, copy: false, signIn: SIGN_IN.has(result) });
    if (Object.hasOwn(CLAIM_WORDS, result)) {
      entry.line = CLAIM_WORDS[result];
      entry.check = entry.withdraw = false;
      // The copy affordance is derived from this read of the row only.
      if (result !== 'sent' && entry.words === null) await readWords(entry);
      if (!live(entry)) return;
      entry.copy = result !== 'sent' && entry.words !== null;
      if (result !== 'sent' && entry.words === null) entry.detail = 'The draft text is unavailable.';
      void entry.area.cache.remove('send', account, entry.id);
      updated(entry.area, result === 'sent' || result === 'withdrawn' ? entry.thread ?? null : null);
    } else if (result === 'no_send') {
      const preClaim = entry.raw?.result;
      const known = Object.hasOwn(BEFORE_CLAIM, preClaim);
      entry.line = known ? BEFORE_CLAIM[preClaim] : NO_SEND;
      entry.detail = known ? NO_SEND : UNKNOWN;
      entry.signIn = SIGN_IN.has(preClaim);
      entry.reopen = known && REOPEN.has(preClaim);
      entry.blocked = !entry.reopen;
      entry.check = !known;
      entry.withdraw = false;
      if (known) void entry.area.cache.remove('send', account, entry.id);
    } else {
      entry.line = UNKNOWN;
      entry.detail = result === 'draft_gone' ? 'The draft is no longer in Drafts and was not found in Sent.'
        : answer.in_drafts ? 'The draft is still in Drafts.' : BEFORE_CLAIM[result] ?? '';
    }
    draw();
  }

  async function readWords(entry) {
    const answer = await call('draft_get', { account: entry.area.account, draft: entry.id });
    if (live(entry) && answer.result === 'draft') {
      entry.words = { to: answer.to, cc: answer.cc, subject: answer.subject, text: answer.text };
      entry.thread = answer.thread;
    }
  }

  async function check(entry) {
    if (entry.busy || !live(entry)) return;
    entry.busy = true;
    draw();
    await readClaim(entry);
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
      await readClaim(entry);
      dialog.close();
    }, { class: 'button button-main', 'data-mail-send-confirm-withdraw': '' });
    const dialog = el('dialog', { class: 'mail-write-discard-dialog', 'aria-labelledby': 'mail-withdraw-title' },
      el('h2', { id: 'mail-withdraw-title', text: 'Withdraw this draft?' }),
      el('div', { class: 'mail-write-confirm-row' }, el('p', { text: 'If the send is still open, Gmail will delete this unsent draft for good.' }), cancel, withdraw));
    confirmation = dialog;
    dialog.addEventListener('cancel', (event) => { if (withdraw.disabled) event.preventDefault(); });
    dialog.addEventListener('close', () => { dialog.remove(); confirmation = null; });
    dialogHost().append(dialog);
    dialog.showModal();
  }

  function inspect(area, id, words) {
    const entry = find(area, id, words);
    entry.dismissed = false;
    entry.quiet = false;
    void check(entry);
  }

  function checkOpenedDraft(area, id, words) {
    const newEntry = !records.has(KEY(area.account, id));
    const entry = find(area, id, words);
    if (newEntry || entry.locallyCancelled) entry.quiet = true;
    entry.blocked = true;
    void check(entry);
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
      const entry = find(area, claim.draft);
      if (!entry.busy) Object.assign(entry, { blocked: true, quiet: false, dismissed: false, line: UNKNOWN, detail: '', check: true, withdraw: true, copy: false, reopen: false });
    }
    draw();
    for (const id of retained) {
      if (view !== showing || !area.visible()) return;
      if (!ids.has(id) && wait?.id !== id) await check(find(area, id));
    }
  }

  return {
    available, start, visit, inspect, checkOpenedDraft,
    suspend() { page += 1; records.clear(); showing = null; confirmation?.close(); stopWaiting(); },
    leave() { showing = null; confirmation?.close(); },
    forget() { records.clear(); confirmation?.close(); stopWaiting(); showing = null; draw(); },
  };
}
