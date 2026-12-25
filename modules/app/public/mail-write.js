// Plain-text writing and unsent drafts.
import { bindMailPanel } from './mail-panel.js';
import { mailSender } from './mail-send.js';
const SAVE_AFTER = 3_000;
const FIELDS = ['to', 'cc', 'subject', 'text'];
const RECIPIENT_NEEDED = 'Add at least one address in To or Cc.';
const SEND_AGAIN = 'The draft changed. Press Send again.';
const DROP_NOTICE_KEY = 'diligent-compose-send-notice';
const NOT_SENT = 'Mail was not sent by this press.';
const PREPARED_LOCAL = 'Not saved to Gmail';
const PREPARED_UNKNOWN = 'Gmail may have saved this draft. Check Drafts.';
const RECOVERY_WORD_LIMIT = 40_000;
const STOP_SAVE = ['draft_changed', 'send_closed', 'send_open', 'prepared_create_unknown', 'prepared_unavailable',
  'reply_save_unknown', 'reply_original_unavailable', 'reply_discarded', 'reply_discard_pending', 'reply_retired', 'reply_sent'];
const REPLY_NOT_CREATED = ['invalid_input', 'too_long', 'refused', 'gone', 'rate_limited', 'domain_policy'];
const REPLY_DISCARD_UNCONFIRMED = 'The discard is unconfirmed. Open Drafts to check the reply.';
const DROP_NOTICES = {
  retry: `${NOT_SENT} Press Send again.`,
  stopped: NOT_SENT,
  conversation: `${NOT_SENT} This reply will start a new conversation. Press Send again.`,
};
const ACTIONS = {
  reply: ['Reply', 'r', 'M6 3 2 7l4 4M2 7h7a4 4 0 0 1 4 4v2'],
  reply_all: ['Reply all', 'a', 'M5 3 1 7l4 4M8 3 4 7l4 4M4 7h6a4 4 0 0 1 4 4v2'],
  forward: ['Forward', 'f', 'm10 3 4 4-4 4m4-4H7a4 4 0 0 0-4 4v2'],
};

const WHY = {
  invalid_input: 'Check the addresses and subject.',
  too_long: 'Use up to 100 addresses and 40,000 bytes of text.',
  refused: 'Gmail refused the draft.',
  draft_changed: 'This draft changed elsewhere.',
  draft_read_only: 'Diligent cannot save over this draft without losing its original content.',
  gone: 'Gmail no longer has this draft or its original message.',
  needs_sign_in: 'Sign in to Google again.',
  disconnected: 'This mailbox is disconnected.',
  unknown_account: 'This mailbox could not be found.',
  setup_refused: 'Google refused the mailbox setup.',
  unreadable: 'Diligent could not read this mailbox.',
  not_reachable: 'Gmail could not confirm the save.',
  refused_address: 'The Gmail request was refused.',
  rate_limited: 'Gmail is limiting requests. Try again later.',
  domain_policy: 'Your Google administrator has blocked access.',
  unavailable: 'Diligent could not confirm the save.',
  not_allowed: 'This sign-in cannot change drafts.',
  request_id_reused: 'Diligent could not identify this save.',
  prepared_create_unknown: PREPARED_UNKNOWN,
  prepared_unavailable: 'This prepared reply is no longer waiting here.',
  reply_save_unknown: 'Gmail may have saved this reply. Your words are kept here while you check Drafts.',
  reply_original_unavailable: 'Could not verify the original email. Your words are kept on this device.',
};

// Split addresses outside quoted names, and take the address from angle
// brackets. Unfamiliar syntax stays visible so it can be corrected in To/Cc.
function addresses(line = '') {
  return (line.match(/(?:"(?:[^"\\]|\\.)*"|<[^<>]*>|[^,"<])+/g) ?? [])
    .map((part) => (/<([^<>]+)>\s*$/.exec(part)?.[1] ?? part).trim())
    .filter(Boolean);
}

function hasRecipient(draft) {
  // Every address the install accepts has an @. It still validates the full address.
  return draft.to.value.includes('@') || draft.cc.value.includes('@');
}

export function replyByline(message) {
  const stamp = new Date(message.at ?? message.date);
  if (Number.isNaN(stamp.getTime())) return message.from ? `${message.from} wrote:\n` : '';
  const date = new Intl.DateTimeFormat('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' }).format(stamp);
  const time = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit' }).format(stamp);
  return `On ${date} at ${time}${message.from ? ` ${message.from}` : ''} wrote:\n`;
}

function initialWords(kind, ownAddress, message, signature) {
  const sign = signature === '' ? '' : `-- \n${signature}`;
  const values = { to: '', cc: '', subject: '', text: sign === '' ? '' : `\n\n${sign}` };
  if (message === null) return values;
  const seen = new Set([ownAddress.toLowerCase()]);
  const add = (list) => list.filter((address) => {
    const key = address.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const authored = addresses(message.from).some((address) => seen.has(address.toLowerCase()));
  const original = message.text ?? '';
  const details = [message.from && `From: ${message.from}`, message.date && `Date: ${message.date}`,
    message.subject && `Subject: ${message.subject}`, message.to && `To: ${message.to}`].filter(Boolean).join('\n');
  let quote;
  if (kind === 'forward') {
    values.subject = /^fwd:/i.test(message.subject) ? message.subject : `Fwd: ${message.subject}`;
    quote = `---------- Forwarded message ----------\n${details}\n\n${original}`;
  } else {
    const primary = authored ? addresses(message.to) : addresses(message.reply_to || message.from);
    const others = kind === 'reply_all' && !authored ? addresses(message.to) : [];
    values.to = add([...primary, ...others]).join(', ');
    if (kind === 'reply_all') values.cc = add(addresses(message.cc)).join(', ');
    values.subject = /^re:/i.test(message.subject) ? message.subject : `Re: ${message.subject}`;
    quote = `${replyByline(message)}${original.split('\n').map((line) => `> ${line}`).join('\n')}`;
  }
  values.text += `\n\n${quote}`;
  return values;
}

async function quoteDigest(quote) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(quote));
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function lineEdit(before, after, line) {
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start += 1;
  let end = before.length;
  let afterEnd = after.length;
  while (end > start && afterEnd > start && before[end - 1] === after[afterEnd - 1]) {
    end -= 1;
    afterEnd -= 1;
  }
  return [line, start, end, after.slice(start, afterEnd)];
}

function unsentCopy(kept, sending, original) {
  if (kept === undefined || original === undefined || kept === sending) return undefined;
  const split = (body) => {
    const marker = `\n\n${original.byline}`;
    const at = body.indexOf(marker);
    if (at >= 0 && at === body.lastIndexOf(marker)) return { words: body.slice(0, at), quote: body.slice(at + 2) };
    if (!/^>\s/m.test(body) && !body.includes(original.byline.trimEnd())) return { words: body, quote: '' };
    return null;
  };
  const previous = split(sending);
  const newer = split(kept);
  if (newer === null || previous === null) return { recovery_words: '', recovery_quote: 'omitted' };
  const words = lineEdit(previous.words, newer.words, 0)[3];
  const encoder = new TextEncoder();
  if (!words.isWellFormed() || /[\u0000-\u0008\u000b-\u001f\u007f]/.test(words) ||
      encoder.encode(words).length > RECOVERY_WORD_LIMIT || encoder.encode(JSON.stringify(words)).length > 60_000) {
    return { recovery_words: '', recovery_quote: 'omitted' };
  }
  if (newer.quote === '' && previous.quote !== '') return { recovery_words: words, recovery_quote: 'omitted' };
  if (newer.quote === original.quote || newer.quote === previous.quote || newer.quote === '') {
    return words === '' ? undefined : { recovery_words: words };
  }
  const lines = original.quote.split('\n');
  const changed = newer.quote.split('\n');
  if (lines.length !== changed.length || changed.slice(1).some((line) => !line.startsWith('> '))) {
    return { recovery_words: words, recovery_quote: 'omitted' };
  }
  const sentLines = previous.quote.split('\n');
  let omitted = false;
  const edits = changed.flatMap((line, index) => {
    if (line === lines[index] || line === sentLines[index]) return [];
    const edit = lineEdit(lines[index], line, index);
    const [, start, end, inserted] = edit;
    const replaced = lines[index].slice(start, end);
    // Pure additions and deletions, or one changed word, can be kept as
    // edits. A mixed passage could contain unchanged quoted text.
    if ((sentLines[index] !== undefined && sentLines[index] !== lines[index]) ||
        (replaced !== '' && inserted !== '' && /\s/.test(replaced + inserted))) {
      omitted = true;
      return [];
    }
    return [edit];
  });
  const patch = JSON.stringify({ basis: original.basis, edits });
  if (encoder.encode(patch + words).length > RECOVERY_WORD_LIMIT ||
      encoder.encode(JSON.stringify([patch, words])).length > 60_000) return { recovery_words: words, recovery_quote: 'omitted' };
  if (words === '' && edits.length === 0 && !omitted) return undefined;
  return { recovery_words: words, ...(edits.length === 0 ? {} : { recovery_patch: patch }),
    ...(omitted ? { recovery_quote: 'omitted' } : {}) };
}

async function recoveredQuote(quote, patch) {
  if (patch === null || patch === undefined) return quote;
  let parsed;
  try { parsed = JSON.parse(patch); } catch { return null; }
  if (parsed?.basis !== await quoteDigest(quote) || !Array.isArray(parsed.edits)) return null;
  const lines = quote.split('\n');
  let last = 0;
  for (const edit of parsed.edits) {
    if (!Array.isArray(edit)) return null;
    const [line, start, end, words] = edit;
    if (!Number.isInteger(line) || line <= last || line >= lines.length || !Number.isInteger(start) ||
        !Number.isInteger(end) || start < 2 || end < start || end > lines[line].length || typeof words !== 'string' || /[\r\n]/.test(words)) return null;
    lines[line] = lines[line].slice(0, start) + words + lines[line].slice(end);
    last = line;
  }
  return lines.join('\n');
}

const copyStartsConversation = 'This copy will start a new conversation.';

export function mailWriter({ el, icon, call, scope, readParent, notice, readOnly, updated, expiryChanged, draftsHref, returnToMail, returnToAdoptedReply }) {
  const editors = new Map();
  const preparedWrites = new Map();
  let front = null;
  let opening = null;
  let restoring = null;
  let sendPress = null;
  let preparedView = null;
  let preparedDialog = null;
  const compact = globalThis.window?.matchMedia?.('(max-width: 600px)');

  const host = (name) => document.querySelector(`[data-mail-write-${name}]`);
  const button = (text, onclick, attrs = {}, drawing = null) => el('button', {
    type: 'button', class: 'button button-quiet', onclick, ...attrs,
  }, drawing, text);

  const sender = mailSender({ el, call, updated, host: () => document.querySelector('[data-mail-send-notices]'),
    reopen: (id) => void openDraftRow(id, null, null), copy: (entry, values) => void copyFromSend(entry, values),
    changed: drawEditors });
  const isOpen = (draft) => editors.get(draft.slot) === draft;
  const waitingForFirstSave = (draft) => draft.prepared !== null && draft.id === null;
  const firstReply = (draft) => draft.id === null && draft.kind === 'reply' && draft.parent !== null &&
    draft.prepared === null && !draft.copyReply;
  const canRecoverReplacement = (draft, attempt = draft.attempt) =>
    attempt !== null && attempt.input?.guard_reply === 'guard' &&
    (attempt.replacement === true || draft.sharedReply?.verifySent !== undefined);
  const hostNotReachableFirstReply = (draft, attempt = draft.attempt) =>
    attempt?.hostNotReachable === true && attempt.input?.guard_reply === 'guard' && !canRecoverReplacement(draft, attempt);
  const savedReply = (draft) => ({ kind: draft.kind, parent: draft.parent, originalSubject: draft.originalSubject, thread: draft.thread });
  const replyKey = (kind, thread, message) => `compose:${kind}:${thread}:${message}`;
  const sharedKey = (thread, message) => `brief-reply:${thread}:${message}`;
  const valuesOf = (answer) => ({ to: addresses(answer.to).join(', '), cc: addresses(answer.cc).join(', '), subject: answer.subject, text: answer.text });
  const sameFields = (a, b) => FIELDS.every((field) => a[field] === b[field]);
  let recoveryDialog = null;

  function frontOf(draft) {
    front = draft;
    for (const editor of editors.values()) {
      editor.editor.setAttribute('data-mail-write-stack', editors.size === 1 ? '' : editor === draft ? 'front' : 'behind');
    }
  }

  // Only the front compact editor fills the screen. A native confirmation
  // has its own focus boundary, including when it opens outside the editor.
  function compactEditor() {
    if (!compact?.matches || front === null || !isOpen(front) || !front.editor.isConnected ||
        document.querySelector('dialog[open]')) return null;
    return front.editor;
  }

  function compactStops(editor) {
    return [...editor.querySelectorAll('a[href], button, input, select, textarea, summary, [tabindex]')].filter((node) => {
      const details = node.closest('details');
      const summary = details?.querySelector('summary');
      // A native summary is a Tab stop even without an explicit tabindex.
      if (node.tabIndex < 0 && (node !== summary || node.hasAttribute('tabindex'))) return false;
      return !node.disabled && !node.closest('[hidden], [inert]') && node.getClientRects().length > 0 &&
        (!details || details.open || summary?.contains(node));
    });
  }

  function keepCompactFocus() {
    const editor = compactEditor();
    if (editor === null) return;
    const active = document.activeElement;
    if (!editor.contains(active) || active.getClientRects().length === 0) compactStops(editor)[0]?.focus();
  }

  globalThis.document?.addEventListener('focusin', keepCompactFocus);
  compact?.addEventListener?.('change', keepCompactFocus);
  globalThis.document?.addEventListener('keydown', (event) => {
    if (event.key !== 'Tab' || event.defaultPrevented || event.ctrlKey || event.altKey || event.metaKey) return;
    const editor = compactEditor();
    if (editor === null) return;
    const stops = compactStops(editor);
    const first = stops[0];
    const last = stops.at(-1);
    if (first === undefined) return;
    const active = document.activeElement;
    if (editor.contains(active) && active !== (event.shiftKey ? first : last)) return;
    event.preventDefault();
    (event.shiftKey ? last : first).focus();
  });

  function drawEditors() {
    for (const draft of editors.values()) drawStatus(draft);
  }

  function showDropNotice(kind) {
    const box = host('drop');
    box.hidden = kind === null;
    host('drop-text').textContent = kind === null ? '' : DROP_NOTICES[kind];
    // A reload may keep the notice of a completed cancellation. It keeps no
    // draft, words, Send press or information that could resume the send.
    try {
      const storage = window.sessionStorage;
      if (kind === null) storage?.removeItem(DROP_NOTICE_KEY);
      else storage?.setItem(DROP_NOTICE_KEY, kind);
    } catch {
      // The notice still stays on this page when tab storage is unavailable.
    }
  }

  function initDropNotice() {
    host('drop-dismiss').addEventListener('click', () => showDropNotice(null));
    try {
      const kind = window.sessionStorage?.getItem(DROP_NOTICE_KEY);
      if (Object.hasOwn(DROP_NOTICES, kind)) showDropNotice(kind);
    } catch {
      // Tab storage is optional.
    }
  }

  function dropPress(draft = sendPress?.draft, why = 'retry') {
    if (sendPress === null || sendPress.draft !== draft) return;
    sendPress = null;
    if (why === 'changed') showSendHint(draft, SEND_AGAIN);
    else showDropNotice(why);
    drawEditors();
  }

  function showSendHint(draft, words) {
    for (const hint of draft.sendHints) hint.textContent = words;
  }

  function canSend(draft) {
    return isOpen(draft) && draft.area.visible() && !draft.readOnly && !draft.closing && !draft.confirming &&
      draft.area.sendHere(draft.slot === 'inline' ? draft.parent?.thread : null) &&
      draft.block === null && sender.available(draft.area.account, draft.id);
  }

  function sendDraft(draft) {
    if (!isOpen(draft) || draft.readOnly || sendPress !== null) return;
    showDropNotice(null);
    if (!hasRecipient(draft)) {
      draft.recipientHint.textContent = RECIPIENT_NEEDED;
      draft.to.focus();
      return;
    }
    // Autofill can change a field before its input event reaches the editor.
    for (const name of FIELDS) {
      const value = draft[name].value;
      if (value !== draft.values[name]) edited(draft, name, value);
    }
    if (!canSend(draft)) return;
    showSendHint(draft, '');
    if (!draft.dirty && draft.pending === null && draft.id !== null && draft.version !== null) {
      startUndo(draft);
      return;
    }
    if (draft.prepared !== null || firstReply(draft)) draft.dirty = true;
    if (!draft.dirty && draft.pending === null) return;
    const replyThread = !draft.copyReply && draft.kind.startsWith('reply') ? draft.thread ?? draft.parent?.thread : undefined;
    sendPress = { draft, revision: draft.revision, values: { ...draft.values }, reply: pressReply(draft), replyThread };
    drawEditors();
    void save(draft, true);
  }

  // The original parent is part of the press. Gmail assigns the saved thread
  // and version when it answers, including for a draft that has no ID yet.
  function pressReply(draft) {
    return [draft.kind, draft.parent?.thread, draft.parent?.message, draft.originalSubject, draft.copyReply];
  }

  function finishPress(draft, attempt, answer) {
    const press = sendPress;
    if (press?.draft !== draft) return;
    if (press.replyThread !== undefined && answer.thread !== press.replyThread) {
      dropPress(draft, 'conversation');
      return;
    }
    if (!canSend(draft)) {
      dropPress(draft);
      return;
    }
    if (press.revision !== draft.revision || !pressReply(draft).every((part, index) => part === press.reply[index]) ||
      !FIELDS.every((name) => draft[name].value === press.values[name] && draft.values[name] === press.values[name])) {
      dropPress(draft, 'changed');
      return;
    }
    if (draft.pending !== null) return true;
    // A save already on its way at the press may be for an older revision.
    // The follow-up save must answer before this press can start Undo.
    if (draft.dirty) {
      void save(draft);
      return true;
    }
    const matches = attempt.revision === press.revision && FIELDS.every((name) => attempt.input[name] === press.values[name]) &&
      draft.id === answer.draft && draft.version === answer.version && draft.thread === answer.thread;
    if (matches) {
      sendPress = null;
      startUndo(draft);
      return true;
    }
    dropPress(draft, 'changed');
  }

  function startUndo(draft) {
    const snapshot = { id: draft.id, version: draft.version, ...savedReply(draft),
      values: { ...draft.values }, note: draft.note, origin: draft.origin, status: 'Saved' };
    const restore = () => {
      const thread = draft.slot === 'inline' ? draft.parent?.thread ?? null : null;
      if (draft.sharedReply !== undefined && draft.area.visible() && draft.area.sendHere(thread)) {
        park(editors.get(draft.slot));
        mount(draft.area, { ...snapshot, slot: draft.slot, sharedReply: draft.sharedReply, pendingKey: draft.pendingKey,
          keptWords: draft.keptWords, recoveryOriginal: draft.recoveryOriginal });
        return true;
      }
      const show = (openThread) => {
        const slot = openThread !== null && openThread === thread ? 'inline' : 'dock';
        if (draft.sharedReply !== undefined) {
          if (slot === 'inline') void beginSharedReply(thread, draft.sharedReply.message, draft.origin, draft.sharedReply.exact);
          else void openDraftRow(draft.id, draft.sharedReply.thread, null);
          return;
        }
        park(editors.get(slot));
        mount(draft.area, { ...snapshot, slot });
      };
      if (draft.area.visible() && draft.sharedReply === undefined) show(draft.area.thread());
      else {
        restoring = { account: draft.area.account, show };
        returnToMail(draft.area.account, thread);
      }
    };
    const kept = unsentCopy(draft.keptWords?.text, draft.values.text, draft.recoveryOriginal);
    sender.start(draft, restore, () => dismiss(draft, draft.sharedReply === undefined), draft.sharedReply?.release, kept);
  }

  function canWrite() {
    const area = scope();
    if (area?.canChange === false) readOnly(area.account);
    return area?.canChange ? area : null;
  }

  function approvalKey(draft) {
    return isOpen(draft) && draft.area.visible() && draft.id !== null && draft.version !== null &&
      !draft.readOnly && !draft.dirty && draft.pending === null && draft.block === null
      ? `${draft.id}/${draft.version}` : null;
  }

  function draftApproval(draft) {
    const output = el('p', { class: 'mail-write-state', role: 'status' });
    const action = button('Approve this version', null, { hidden: true, 'data-agent-mail-approval': '' });
    const detail = el('details', { 'data-agent-draft-approval': '', hidden: true },
      el('summary', { class: 'button button-quiet', text: 'Agent mail approval' }), output, action);
    let generation = 0;
    detail.addEventListener('toggle', async () => {
      const turn = ++generation;
      const key = approvalKey(draft);
      if (!detail.open || key === null) return;
      const exact = { account: draft.area.account, draft: draft.id, version: draft.version };
      const current = () => turn === generation && detail.open && approvalKey(draft) === key;
      action.hidden = true;
      output.textContent = 'Checking draft approval…';
      const policy = await call('agent_mail_get', exact);
      if (!current()) return;
      if (policy.result !== 'mail_policy' || policy.active !== true || policy.mode !== 'approved') {
        output.textContent = policy.result === 'mail_policy'
          ? 'This mailbox does not use individual draft approvals. See Mailboxes.'
          : 'Draft approval could not be checked.';
        return;
      }
      let approved = policy.approved === true;
      const draw = () => {
        action.textContent = approved ? 'Revoke this version’s approval' : 'Approve this version';
        action.disabled = false;
        action.hidden = false;
      };
      output.textContent = approved ? 'This saved version is approved.' : `Approval for this saved version · ${policy.signature}`;
      action.onclick = async () => {
        if (!current() || action.disabled) return;
        action.disabled = true;
        const answer = await call('agent_mail_approval', {
          ...exact, policy_revision: policy.policy_revision, approved: !approved, request_id: crypto.randomUUID(),
        });
        if (!current()) return;
        if (answer.result === 'mail_approved' || answer.result === 'mail_approval_revoked') {
          approved = answer.result === 'mail_approved';
          output.textContent = answer.description;
          draw();
        } else {
          output.textContent = [answer.description, 'Close and reopen this control to check again.'].filter(Boolean).join(' ');
        }
      };
      draw();
    });
    return detail;
  }

  function drawStatus(draft) {
    if (!isOpen(draft)) return;
    draft.title.textContent = draft.values.subject.trim() || 'New mail';
    const queued = sendPress?.draft === draft;
    draft.state.textContent = queued ? 'Saving, then sending…' : draft.status;
    draft.discard.hidden = draft.id === null || draft.sharedReply?.adopted === true;
    draft.discard.disabled = draft.pending !== null;
    const key = approvalKey(draft);
    draft.approval.hidden = key === null;
    if (draft.approvalKey !== key) {
      draft.approvalKey = key;
      draft.approval.open = false;
    }
    if (draft.savePrepared !== null) {
      draft.savePrepared.hidden = draft.prepared === null;
      draft.savePrepared.disabled = draft.pending !== null || draft.confirming || STOP_SAVE.includes(draft.block);
    }
    const canPromptForRecipient = (draft.block === null || draft.block === 'invalid_input') &&
      sender.available(draft.area.account, draft.id) && !hasRecipient(draft);
    for (const control of draft.sendButtons) {
      control.disabled = sendPress !== null || (!canSend(draft) && !canPromptForRecipient);
      control.setAttribute('aria-busy', String(queued));
      control.textContent = queued ? 'Saving…' : 'Send';
    }
    if (draft.externalCopy !== null) draft.externalCopy.disabled = !sender.available(draft.area.account, draft.id);
    const recovering = draft.recover.contains(document.activeElement);
    draft.recover.replaceChildren(...[
      draft.block === 'draft_changed' ? button('Load draft from Gmail', () => void openDraft(draft.id, draft.origin, true, draft.sharedReply)) : null,
      draft.block === 'unavailable' ? button('Retry save', () => void save(draft, true)) : null,
      draft.block === 'reply_saved_edits' ? button('Save edits', () => void save(draft, true)) : null,
      firstReply(draft) && draft.block !== null && !STOP_SAVE.includes(draft.block) &&
        draft.block !== 'unavailable' && draft.block !== 'needs_sign_in' ? button('Retry save', () => void save(draft, true)) : null,
      draft.block === 'reply_save_unknown' && draft.attempt !== null && !hostNotReachableFirstReply(draft)
        ? button(draft.attempt.input.guard_reply ? 'Resume save' : 'Check save', () => void resumeSharedReply(draft, true)) : null,
      ['reply_discarded', 'reply_retired', 'reply_sent'].includes(draft.block) ? button('Save as new draft', () => {
        if (draft.confirming) return;
        const replacement = draft.block === 'reply_sent' && draft.recoveryCopy === undefined;
        draft.block = null;
        draft.dirty = true;
        void save(draft, true, replacement);
      }, { 'data-mail-write-save-new': '' }) : null,
      draft.block === 'reply_sent' && draft.recoveryCopy !== undefined ? button('Discard kept edits', () => void discardRecovery(draft),
        { 'data-brief-recovery-discard': '' }) : null,
      draft.block === 'needs_sign_in' ? el('a', { href: '#/accounts', class: 'button button-quiet', text: 'Sign in again' }) : null,
      (draft.block === 'prepared_create_unknown' || ['reply_save_unknown', 'reply_discard_pending'].includes(draft.block) ||
        (draft.prepared !== null && draft.block === 'unavailable'))
        ? el('a', { href: draftsHref(draft.area.account, draft.block === 'reply_save_unknown' && draft.sharedReply !== undefined ? draft.parent : undefined),
          class: 'button button-quiet', text: 'Open Drafts' }) : null,
    ].filter(Boolean));
    if (recovering) draft.text.focus({ preventScroll: true });
  }

  function remember(draft, removed = false) {
    if (draft.recoveryCopy !== undefined) return draft.local;
    const key = draft.id ?? draft.pendingKey;
    const old = draft.key;
    const data = {
      id: draft.id, version: draft.version, kind: draft.kind, parent: draft.parent, originalSubject: draft.originalSubject, values: { ...draft.values },
      revision: draft.revision, attempt: draft.attempt, block: draft.block, note: draft.note, status: draft.status,
      pendingKey: draft.pendingKey, copyReply: draft.copyReply, prepared: draft.prepared,
    };
    const keep = draft.dirty || draft.attempt !== null;
    draft.key = key;
    draft.local = draft.local.then(async () => {
      if (!draft.area.valid()) return;
      const { cache, account } = draft.area;
      if (keep) await cache.put('draft', account, key, data);
      else {
        await cache.remove('draft', account, key);
        if (removed) await cache.remove('draft-context', account, key);
        else if (draft.id !== null && draft.kind.startsWith('reply') && draft.parent !== null) {
          await cache.put('draft-context', account, key, { version: draft.version, ...savedReply(draft) });
        }
      }
      if (old !== key) await cache.remove('draft', account, old);
    });
    // Reopening or discarding a proposal waits for its last device write.
    const proposalKey = draft.pendingKey;
    if (proposalKey.startsWith('prepared:') && (key === proposalKey || old === proposalKey)) {
      const write = draft.local;
      preparedWrites.set(proposalKey, write);
      void write.finally(() => {
        if (preparedWrites.get(proposalKey) === write) preparedWrites.delete(proposalKey);
      });
    }
    return draft.local;
  }

  function later(draft, delay = SAVE_AFTER) {
    clearTimeout(draft.timer);
    if (waitingForFirstSave(draft)) return;
    draft.timer = setTimeout(() => void save(draft), delay);
  }

  function edited(draft, name, value) {
    if (draft.readOnly) return;
    if (value === draft.values[name]) return;
    draft.values[name] = value;
    if ((name === 'to' || name === 'cc') && hasRecipient(draft)) draft.recipientHint.textContent = '';
    draft.dirty = true;
    draft.revision += 1;
    const localOnly = waitingForFirstSave(draft);
    if (!STOP_SAVE.includes(draft.block) && !(localOnly && draft.block === 'unavailable')) {
      draft.block = null;
      draft.status = localOnly && draft.pending === null ? PREPARED_LOCAL : 'Saving…';
      later(draft);
    }
    if (sendPress?.draft === draft && value !== sendPress.values[name]) dropPress(draft, 'changed');
    drawStatus(draft);
    void remember(draft);
  }

  function save(draft, explicit = false, replacement = false) {
    clearTimeout(draft.timer);
    if (lostSaveScope(draft) || draft.readOnly || draft.confirming) return;
    if (expireRecovery(draft)) return;
    if (draft.pending !== null) return draft.pending;
    if ((waitingForFirstSave(draft) || draft.recoveryCopy !== undefined) && !explicit) return;
    if (!draft.dirty) {
      if (draft.closing) dismiss(draft);
      return;
    }
    if (STOP_SAVE.includes(draft.block)) return;
    const { account } = draft.area;
    const input = draft.id === null ? (draft.kind.startsWith('reply') ? draft.parent ?? {} : {}) : { draft: draft.id, version: draft.version };
    const prepared = draft.prepared === null ? {} : { prepared: draft.prepared };
    const guard = firstReply(draft) ? { guard_reply: 'guard' } : {};
    const recovery = draft.recoveryCopy === undefined ? {} : { recovery_receipt: draft.recoveryCopy.key.receipt };
    draft.attempt ??= { revision: draft.revision, ...(replacement ? { replacement } : {}),
      input: { account, kind: draft.kind, ...input, ...prepared, ...guard, ...recovery, ...draft.values, request_id: crypto.randomUUID() } };
    draft.pending = saveAttempt(draft, draft.attempt);
    drawStatus(draft);
    return draft.pending;
  }

  function copyConversationNote(draft) {
    draft.note = copyStartsConversation;
    draft.editorNote.textContent = draft.note;
    draft.editorNote.hidden = false;
  }

  function lostSaveScope(draft) {
    if (draft.area.valid()) return false;
    draft.pending = null;
    dropPress(draft);
    return true;
  }

  async function saveAttempt(draft, attempt, recovering = false, explicitResume = false) {
    const recovery = draft.recoveryCopy;
    if (!recovering) draft.block = null;
    draft.status = 'Saving…';
    await remember(draft);
    if (lostSaveScope(draft) || recovery !== draft.recoveryCopy) return;
    const answer = firstReply(draft)
      ? await saveFirstReply(draft, attempt, recovering, explicitResume)
      : await call('draft_save', attempt.input);
    draft.pending = null;
    if (lostSaveScope(draft) || recovery !== draft.recoveryCopy || expireRecovery(draft)) return;
    if (answer.result !== 'saved') dropPress(draft, answer.result === 'draft_busy' ? 'retry' : 'stopped');
    if (answer.result === 'needs_wider_permission') {
      if (firstReply(draft)) {
        draft.attempt = null;
        await remember(draft);
      }
      dismiss(draft);
      if (draft.area.visible()) readOnly(draft.area.account);
      return;
    }
    if (answer.result === 'saved') {
      if (draft.recoveryCopy !== undefined) {
        draft.recoveryCopy = undefined;
        for (const name of FIELDS) draft[name].readOnly = false;
      }
      // An initial reply uses its parent's subject. A subsequent replacement
      // can save the owner's edited subject without rebuilding its headers.
      const editSubject = draft.id === null && draft.originalSubject !== undefined && attempt.input.subject !== draft.originalSubject;
      const changed = draft.id === null || draft.thread !== answer.thread;
      const oldThread = draft.thread;
      draft.id = answer.draft;
      draft.version = answer.version;
      draft.thread = answer.thread;
      if (draft.prepared !== null) {
        draft.prepared = null;
        updatePreparedFor(draft);
      }
      if (draft.copyReply && draft.parent?.thread !== answer.thread) copyConversationNote(draft);
      draft.attempt = null;
      draft.dirty = attempt.revision !== draft.revision || editSubject;
      const keptEdits = answer.reconciled === true && draft.dirty;
      draft.block = keptEdits ? 'reply_saved_edits' : null;
      draft.status = keptEdits ? 'Draft saved in Gmail. Newer edits are kept here.' : draft.dirty ? 'Saving…' : 'Saved';
      await remember(draft);
      if (lostSaveScope(draft)) return;
      updated(draft.area, changed ? oldThread : null);
      if (keptEdits) return drawStatus(draft);
      if (sendPress?.draft === draft) {
        if (draft.copyReply && draft.parent?.thread !== answer.thread) dropPress(draft, 'changed');
        else if (finishPress(draft, attempt, answer)) return;
      }
      if (draft.dirty) {
        if (draft.closing || editSubject) return save(draft);
        later(draft);
      } else if (draft.closing) dismiss(draft);
    } else if (answer.result === 'recovery_unavailable') {
      clearRecovery(draft, 'Your kept reply edits are unavailable or have expired.');
    } else if (draft.recoveryCopy !== undefined && REPLY_NOT_CREATED.includes(answer.result)) {
      draft.attempt = null;
      draft.block = 'reply_sent';
      draft.status = `Not saved · ${WHY[answer.result] ?? 'Gmail refused the draft.'} You can try again while your kept edits are available.`;
    } else if (answer.result === 'reply_discarded') {
      draft.attempt = null;
      draft.block = 'reply_discarded';
      draft.status = 'Gmail discarded the draft. Your unsent words are kept here.';
      await remember(draft);
    } else if (answer.result === 'draft_busy' && !waitingForFirstSave(draft)) {
      if (attempt.revision !== draft.revision) draft.attempt = null;
      later(draft);
    } else if (answer.result === 'send_closed' || answer.result === 'send_open') {
      draft.attempt = null;
      draft.block = answer.result;
      draft.status = 'Not saved · See send status';
      void remember(draft);
      sender.inspect(draft.area, draft.id, { ...draft.values }, savedReply(draft));
      if (draft.closing) dismiss(draft);
    } else if (answer.result === 'prepared_create_unknown' || answer.result === 'prepared_unavailable') {
      draft.attempt = null;
      draft.block = answer.result;
      draft.status = `Not saved · ${WHY[answer.result]}`;
      draft.closing = false;
      void remember(draft);
      updatePreparedFor(draft);
    } else if (draft.copyReply && draft.id === null && ['gone', 'refused'].includes(answer.result)) {
      draft.kind = 'new';
      draft.parent = null;
      draft.originalSubject = undefined;
      draft.copyReply = false;
      copyConversationNote(draft);
      draft.attempt = null;
      return save(draft);
    } else {
      // A busy first save may still finish on the install. Keep the original
      // request for a deliberate retry, just as when no answer came back.
      const result = answer.result === 'draft_busy' ? 'unavailable' : answer.result;
      if (result !== 'unavailable' && result !== 'reply_save_unknown') draft.attempt = null;
      draft.block = result;
      const reason = result === 'prepared_preflight_failed' ? answer.reason : result;
      const why = draft.prepared !== null && result === 'unavailable' ? PREPARED_UNKNOWN : WHY[reason];
      draft.status = result === 'reply_save_unknown' ? WHY.reply_save_unknown : `Not saved · ${why ?? 'This draft could not be saved.'}`;
      const closing = draft.closing;
      draft.closing = false;
      if (result === 'reply_save_unknown') {
        await remember(draft);
        if (lostSaveScope(draft)) return;
      } else void remember(draft);
      if (closing && isOpen(draft)) {
        dismiss(draft);
        notice(draft.status);
      } else if (draft.attempt === null && attempt.revision !== draft.revision && !STOP_SAVE.includes(draft.block)) later(draft);
    }
    drawStatus(draft);
  }

  function resumeSharedReply(draft, explicit = false) {
    if (!isOpen(draft) || draft.attempt === null || draft.pending !== null || lostSaveScope(draft) || expireRecovery(draft)) return;
    draft.pending = saveAttempt(draft, draft.attempt, true, explicit);
    drawStatus(draft);
    return draft.pending;
  }

  async function saveFirstReply(draft, attempt, recovering, explicitResume) {
    const { input } = attempt;
    const { cache, account } = draft.area;
    const { thread, message } = draft.parent;
    const shared = draft.sharedReply;
    const unknown = { result: 'reply_save_unknown' };
    if (input.account !== account || input.kind !== 'reply' || input.thread !== thread || input.message !== message ||
      input.draft !== undefined || input.prepared !== undefined || typeof input.request_id !== 'string') return unknown;
    const inspect = input.guard_reply !== 'guard';
    if (draft.recoveryCopy !== undefined) {
      if (!draft.area.sendHere(thread)) return unknown;
      const answer = await call('draft_save', input);
      if (!draft.area.valid()) return unknown;
      if (answer.result === 'recovery_unavailable') return answer;
      if (answer.result === 'saved' && answer.joined && answer.thread === thread &&
          answer.reply_origin?.account === account && answer.reply_origin.parent === message) {
        shared.attempt = input.request_id;
        shared.bound = true;
        await cache.put('compose', account, shared.key, { draft: answer.draft, attempt: input.request_id, bound: true });
        return answer;
      }
      if (REPLY_NOT_CREATED.includes(answer.result)) return { ...answer, result: answer.reason ?? answer.result };
      return unknown;
    }
    let entry;
    if (shared !== undefined) {
      if (!draft.area.sendHere(thread)) return unknown;
      const persisted = await cache.get('draft', account, draft.pendingKey);
      if (persisted?.data.attempt?.input.request_id !== input.request_id) return unknown;
      entry = (await cache.get('compose', account, shared.key))?.data;
      if (entry?.attempt !== undefined && entry.attempt !== input.request_id && !entry.discarded) return unknown;
      if (entry?.discard) {
        const answer = await call('draft_discard', { ...entry.discard, inspect_reply: 'check' });
        if (await recordDiscard(draft.area, shared, entry, answer)) return { result: 'reply_discarded' };
        return unknown;
      }
      if (entry?.draft !== undefined && !recovering) return unknown;
      if (entry === undefined || entry.discarded) {
        await cache.put('compose', account, shared.key, { attempt: input.request_id });
        entry = (await cache.get('compose', account, shared.key))?.data;
        if (entry?.attempt !== input.request_id) return unknown;
      }
      if (!draft.area.valid() || !draft.area.sendHere(thread)) return unknown;
    }
    // Older clients had no durable create reservation. Read their exact
    // receipt with the original input, even when no receipt has landed yet.
    const replacementResume = recovering && shared !== undefined && !inspect &&
      (attempt.replacement === true || shared.verifySent !== undefined);
    const answer = await call('draft_save', inspect || replacementResume
      ? { ...input, inspect_reply: replacementResume && explicitResume ? 'recover' : 'check' } : input);
    if (!draft.area.valid()) return unknown;
    if (entry?.draft !== undefined && (answer.result !== 'saved' || entry.draft !== answer.draft)) return unknown;
    if (answer.result === 'saved' && answer.joined && answer.thread === thread) {
      const bound = answer.reply_origin?.account === account && answer.reply_origin.parent === message;
      if (answer.reconciled === true) {
        if (shared === undefined || !bound) return unknown;
        const saved = await call('draft_get', { account, draft: answer.draft, thread, parent: message, reply_attempt: input.request_id });
        const [marker, persisted] = await Promise.all([cache.get('compose', account, shared.key), cache.get('draft', account, draft.pendingKey)]);
        if (!isOpen(draft) || !draft.area.valid() || !draft.area.sendHere(thread) || !cache.shared ||
            marker?.data.attempt !== input.request_id || marker?.data.discard || marker?.data.discarded || marker?.data.adopted ||
            persisted?.data.attempt?.input.request_id !== input.request_id || saved.result !== 'draft' || saved.draft !== answer.draft ||
            saved.thread !== thread || saved.version !== answer.version || !saved.can_edit || saved.bcc) return unknown;
      } else if (recovering) {
        if (shared !== undefined) {
          await cache.put('compose', account, shared.key, { attempt: input.request_id, receipt: { draft: answer.draft, version: answer.version, bound } });
        }
        const saved = await call('draft_get', { account, draft: answer.draft, thread, parent: message });
        if (!draft.area.valid() || saved.result !== 'draft' || saved.draft !== answer.draft || saved.version !== answer.version ||
            !saved.can_edit || saved.bcc || !sameFields(draft.values, valuesOf(saved))) return unknown;
      }
      if (shared !== undefined) {
        shared.attempt = input.request_id;
        shared.bound = bound;
        await cache.put('compose', account, shared.key, { draft: answer.draft, attempt: input.request_id, bound });
      }
      return answer;
    }
    if (answer.result === 'saved' && !shared?.exact) {
      // Gmail can save an ordinary reply in a different conversation. Keep
      // that draft open and leave the original's shared slot available.
      if (shared !== undefined) await cache.remove('compose', account, shared.key);
      return answer;
    }
    // Older saves did not require a matching Gmail error body. Only an
    // exact kept result for a missing original or size limit can clear one.
    const unproven = inspect && !['gone', 'too_long'].includes(answer.result);
    if (REPLY_NOT_CREATED.includes(answer.result) && !unproven) {
      if (shared !== undefined) await cache.remove('compose', account, shared.key);
      // A guarded preflight refusal can carry a more specific reason.
      return { ...answer, result: answer.result === 'refused' ? answer.reason ?? answer.result : answer.result };
    }
    if (answer.result === 'not_reachable' && !inspect && !canRecoverReplacement(draft, attempt)) {
      attempt.hostNotReachable = true;
    }
    return unknown;
  }

  function dismiss(draft, release = true) {
    clearTimeout(draft.timer);
    if (!isOpen(draft)) return;
    dropPress(draft);
    editors.delete(draft.slot);
    draft.releasePanel?.();
    draft.dialog?.close();
    if (release && draft.sharedReply !== undefined) {
      void Promise.all([draft.pending, draft.discardPending]).then(() => draft.local).finally(draft.sharedReply.release);
    }
    host(draft.slot).replaceChildren();
    frontOf(front === draft ? editors.values().next().value ?? null : front);
    const origin = draft.origin;
    const reply = draft.sharedReply;
    if (reply !== undefined && origin?.getAttribute('data-mail-write-reply') === 'reply') {
      // Drawing the conversation again can replace the invoking Reply button.
      const current = host('actions').querySelector('[data-mail-write-reply="reply"]');
      if (draft.area.visible() && draft.area.sendHere(reply.thread) && current?.isConnected &&
        current.getAttribute('data-mail-write-reply-parent') === reply.message &&
        !current.closest('[hidden], [inert]') && current.checkVisibility?.({ visibilityProperty: true }) !== false) {
        // A resize can leave Reply below the compact reading area's scroll position.
        current.focus({ preventScroll: !compact?.matches });
      }
      return;
    }
    if (origin?.isConnected) origin.focus({ preventScroll: true });
    else if (draft.pendingKey.startsWith('prepared:') && draft.area.visible()) host('actions').querySelector('button')?.focus({ preventScroll: true });
  }

  function close(draft = front) {
    if (draft === null) return;
    dropPress(draft);
    if (draft.readOnly || !draft.dirty || draft.block !== null || (waitingForFirstSave(draft) && draft.pending === null)) dismiss(draft);
    else {
      draft.closing = true;
      void save(draft);
    }
  }

  function leave(thread = null, account = null) {
    opening = null;
    if (recoveryDialog !== null && !recoveryDialog.here()) recoveryDialog.close();
    if (preparedView !== null && (thread !== preparedView.thread || account !== preparedView.area.account)) clearPrepared();
    if (account === null) {
      dropPress();
      sender.leave();
    }
    for (const draft of editors.values()) {
      if (draft.area.account !== account || (draft.slot === 'inline' && draft.parent?.thread !== thread)) park(draft);
    }
  }

  function park(draft) {
    if (draft === undefined) return;
    dismiss(draft);
    if (draft.sharedReply === undefined && draft.dirty && !draft.readOnly && !waitingForFirstSave(draft)) {
      draft.closing = true;
      draft.confirming = false;
      void save(draft);
    }
  }

  function forget(switching = false) {
    opening = null;
    recoveryDialog?.close();
    clearPrepared();
    for (const draft of editors.values()) dismiss(draft);
    host('actions').replaceChildren();
    if (switching) sender.leave();
    else { restoring = null; sender.forget(); }
  }

  function confirmDiscard(draft) {
    if (draft.confirming || draft.pending !== null || draft.id === null || draft.sharedReply?.adopted === true) return;
    dropPress(draft);
    clearTimeout(draft.timer);
    draft.confirming = true;
    const finish = () => {
      draft.confirming = false;
      if (draft.dirty && isOpen(draft) && !STOP_SAVE.includes(draft.block)) later(draft);
      draft.discard.focus();
    };
    const cancel = button('Cancel', () => dialog.close(), { autofocus: true });
    const discard = async () => {
      cancel.disabled = remove.disabled = true;
      draft.discardRequest ??= crypto.randomUUID();
      const shared = draft.sharedReply;
      const exact = shared === undefined ? {} : { ordinary_reply: 'confirm', thread: shared.thread, parent: shared.message, version: draft.version };
      const input = { account: draft.area.account, draft: draft.id, request_id: draft.discardRequest, ...exact };
      let marker;
      if (shared !== undefined) {
        await draft.local;
        marker = (await draft.area.cache.get('compose', input.account, shared.key))?.data;
        if (!isOpen(draft) || !draft.area.valid() || !draft.area.cache.shared || marker?.draft !== input.draft ||
            marker.attempt !== shared.attempt || (marker.discard && marker.discard.version !== input.version)) {
          output.textContent = 'This reply changed. Open it again to check the draft.';
          cancel.disabled = remove.disabled = false;
          return;
        }
        marker = { ...marker, discard: marker.discard ?? input };
        await draft.area.cache.put('compose', input.account, shared.key, marker);
        if (!isOpen(draft) || !draft.area.valid() || !draft.area.cache.shared) return;
        draft.block = 'reply_discard_pending';
        draft.status = REPLY_DISCARD_UNCONFIRMED;
        drawStatus(draft);
      }
      const answer = await call('draft_discard', marker?.discard ?? input);
      const discarded = shared === undefined ? ['discarded', 'gone'].includes(answer.result)
        : await recordDiscard(draft.area, shared, marker, answer);
      if (shared !== undefined && ['draft_changed', 'draft_parent_changed', 'draft_read_only', 'send_open', 'send_closed'].includes(answer.result) &&
          draft.area.valid()) {
        // These refusals are returned before Gmail is asked to delete anything.
        const { discard: _request, ...saved } = marker;
        await draft.area.cache.put('compose', input.account, shared.key, saved);
        draft.discardRequest = null;
        draft.block = ['send_open', 'send_closed'].includes(answer.result) ? answer.result : 'draft_changed';
        draft.status = `Not saved · ${WHY[draft.block] ?? 'See send status'}`;
        drawStatus(draft);
      }
      if (!isOpen(draft) || !draft.area.valid()) return;
      if (discarded) {
        draft.dirty = false;
        draft.attempt = null;
        if (shared === undefined) await remember(draft, true);
        dismiss(draft);
        updated(draft.area, draft.thread);
      } else if (answer.result === 'needs_wider_permission') {
        dismiss(draft);
        readOnly(draft.area.account);
      } else if (answer.result === 'send_open') {
        dialog.close();
        sender.inspect(draft.area, draft.id, { ...draft.values }, savedReply(draft));
      } else {
        if (shared === undefined && answer.result !== 'unavailable' && answer.result !== 'draft_busy') draft.discardRequest = null;
        output.textContent = answer.result === 'draft_busy' ? 'This draft is busy. Try again in a moment.' : WHY[answer.result] ?? 'Diligent could not confirm the discard.';
        cancel.disabled = remove.disabled = false;
      }
    };
    const remove = button('Discard draft', () => { draft.discardPending = discard(); },
      { class: 'button button-main', 'data-mail-write-confirm-discard': '' });
    const output = el('p', { role: 'status', class: 'mail-write-state' });
    const dialog = el('dialog', { class: 'mail-write-discard-dialog', 'aria-labelledby': 'mail-discard-title' },
      el('h2', { id: 'mail-discard-title', text: 'Discard this draft?' }),
      el('div', { class: 'mail-write-confirm-row' }, el('p', { text: 'Gmail will delete this unsent draft for good.' }), cancel, remove), output);
    dialog.addEventListener('close', finish, { once: true });
    dialog.addEventListener('cancel', (event) => { if (remove.disabled) event.preventDefault(); });
    draft.dialog?.remove();
    draft.dialog = dialog;
    draft.editor.append(dialog);
    dialog.showModal();
  }

  function mount(area, options) {
    const slot = options.slot ?? 'dock';
    const draft = {
      id: null, version: null, thread: null, kind: 'new', parent: null, readOnly: false, dirty: false,
      attempt: null, pending: null, block: null, status: '', note: '', revision: 0, local: Promise.resolve(),
      timer: 0, closing: false, confirming: false, copyReply: false, prepared: null, pendingKey: 'pending', ...options, area, slot,
    };
    draft.key = draft.id ?? draft.pendingKey;
    const titleId = `mail-write-title-${slot}`;
    draft.title = el('h2', { id: titleId });
    draft.state = el('span', { class: 'mail-write-state', role: 'status', 'data-mail-write-status': '' });
    draft.recover = el('div', { class: 'mail-write-recover' });
    draft.sendButtons = [];
    const makeSend = (className) => {
      const control = button('Send', () => sendDraft(draft), { class: `button button-main ${className}`, 'data-mail-write-send': '' });
      draft.sendButtons.push(control);
      return control;
    };
    const closeButton = button('', () => close(draft), { class: 'button button-quiet mail-write-icon', title: 'Close', 'aria-label': 'Close' }, icon('close', 'M4 4l8 8M12 4l-8 8'));
    const minimise = button('', () => {
      const was = draft.editor.classList.contains('mail-write-minimised');
      draft.editor.classList.toggle('mail-write-minimised', !was);
      minimise.setAttribute('aria-label', was ? 'Minimise' : 'Expand');
      minimise.setAttribute('title', was ? 'Minimise' : 'Expand');
      minimise.setAttribute('aria-expanded', String(was));
      if (was) draft.text.focus();
    }, { class: 'button button-quiet mail-write-icon mail-write-minimise', title: 'Minimise', 'aria-label': 'Minimise', 'aria-expanded': 'true' }, icon('minimise', 'M3 10h10'));
    const expand = button('', null, { class: 'button button-quiet mail-write-icon mail-write-expand', title: 'Open full size in Mail', 'aria-label': 'Open full size in Mail', 'aria-pressed': 'false' }, icon('expand', 'M3 7V3h4m2 10h4V9M3 3l4 4m2 2 4 4'));
    draft.discard = button('Discard', () => confirmDiscard(draft), { 'data-mail-write-discard': '' });
    draft.savePrepared = draft.prepared === null ? null : button('Save draft', () => {
      draft.dirty = true;
      void save(draft, true);
    }, { 'data-mail-write-save-prepared': '' });
    const [to, cc, subject, text] = FIELDS.map((name) => {
      const body = name === 'text';
      const label = { to: 'To', cc: 'Cc', subject: 'Subject', text: 'Message' }[name];
      const field = el(body ? 'textarea' : 'input', {
        type: body ? null : 'text', name, 'aria-label': label, readOnly: draft.readOnly || draft.recoveryCopy !== undefined,
        class: body ? 'mail-write-text' : null, autocomplete: 'off',
        inputmode: name === 'to' || name === 'cc' ? 'email' : null,
        maxlength: name === 'subject' ? 500 : null,
        oninput: () => edited(draft, name, field.value),
      });
      field.value = draft.values[name];
      draft[name] = field;
      return body ? field : el('label', { class: 'mail-write-field' }, el('span', { text: label }), field);
    });
    draft.recipientHint = el('p', { class: 'mail-write-state', role: 'status', 'data-mail-write-recipient': '' });
    draft.sendHints = ['phone', 'wide'].map((layout) => el('p', { class: 'mail-write-state mail-write-send-hint', role: 'status', 'data-mail-write-send-hint': layout }));
    const [phoneSendHint, wideSendHint] = draft.sendHints;
    draft.stage = el('p', { class: 'mail-write-state', role: 'status', 'data-mail-write-stage': '' });
    draft.approval = draftApproval(draft);
    draft.externalCopy = draft.readOnly ? button('Make a Diligent draft from this', () => void copyDraft(draft), { class: 'button button-main' }) : null;
    const docked = slot === 'dock';
    const bar = el('header', { class: 'mail-write-bar', tabindex: docked ? '0' : null, 'aria-label': docked ? 'Move compose panel with arrow keys' : null }, draft.title, draft.state,
      draft.readOnly ? null : makeSend('mail-write-phone-send'), phoneSendHint, docked ? minimise : null, expand, closeButton);
    const handles = docked ? ['n', 'e', 's', 'w', 'nw', 'ne', 'sw', 'se'].map((edge) => [edge, el(edge === 'se' ? 'button' : 'span', {
      type: edge === 'se' ? 'button' : null, class: `mail-write-grip mail-write-grip-${edge}`,
      'aria-label': edge === 'se' ? 'Resize compose panel with arrow keys' : null,
      'aria-hidden': edge === 'se' ? null : 'true',
    })]) : [];
    draft.editorNote = el('p', { class: 'mail-write-note', text: draft.note, hidden: !draft.note });
    draft.editor = el('section', { class: `mail-write-editor mail-write-${slot}`, 'data-mail-write-editor': '', 'aria-labelledby': titleId, onfocusin: () => frontOf(draft) },
      bar,
      el('div', { class: 'mail-write-body' }, to, cc, draft.recipientHint, subject, text,
        draft.editorNote,
        draft.keptWords === undefined ? null : el('details', {}, el('summary', { text: 'Your kept edits' }),
          recoveryFields('Kept', draft.keptWords)), draft.recover, draft.stage, draft.approval,
        el('div', { class: 'mail-write-controls' }, draft.externalCopy ?? makeSend('mail-write-wide-send'), draft.savePrepared, draft.discard, wideSendHint)), ...handles.map(([, handle]) => handle),
    );
    editors.set(slot, draft);
    frontOf(draft);
    host(slot).replaceChildren(draft.editor);
    draft.releasePanel = bindMailPanel({ editor: draft.editor, bar, expand, handles, docked, area });
    if (draft.id !== null && ['send_closed', 'send_open'].includes(draft.block)) {
      draft.status = 'Not saved · See send status';
      sender.inspect(area, draft.id, { ...draft.values }, savedReply(draft));
    } else if (options.checkSend) void sender.checkOpenedDraft(area, draft.id, { ...draft.values }, savedReply(draft));
    drawStatus(draft);
    if (draft.recoveryCopy !== undefined) expiryChanged?.();
    (draft.readOnly ? closeButton : options.kind === 'new' || options.kind === 'forward' ? draft.to : draft.text).focus();
    if (!draft.readOnly) draft.text.setSelectionRange?.(0, 0);
    if (draft.dirty && draft.block === null) later(draft);
    return draft;
  }

  async function begin(kind, thread, message, origin, sharedReply, pendingReply) {
    const slot = message === null ? 'dock' : 'inline';
    const editor = editors.get(slot);
    if (editor || opening !== null) {
      editor?.text.focus();
      return;
    }
    const area = canWrite();
    if (area === null) return;
    const token = opening = {};
    try {
      const pendingKey = pendingReply?.key ?? sharedReply?.key ?? (message === null ? 'pending' : replyKey(kind, thread, message.id));
      const kept = pendingReply?.kept ?? await area.cache.get('draft', area.account, pendingKey);
      const here = () => token === opening && area.visible() && (sharedReply === undefined || area.sendHere(thread));
      if (!here()) return;
      const confirmSent = async () => {
        const sent = await sharedReply.verifySent();
        if (sent === null && here()) notice('Could not verify the sent reply’s original. Choose it again from the Brief.');
        return here() ? sent : null;
      };
      if (kept !== null && (sharedReply?.verifySent === undefined || kept.data.attempt || sharedReply.unresolved)) {
        const options = { ...kept.data, dirty: true, origin, slot, pendingKey, sharedReply };
        if (sharedReply !== undefined || (kind === 'reply' && kept.data.attempt)) {
          if (kept.data.parent?.thread !== thread || kept.data.parent?.message !== message.id) {
            notice('Could not verify which email these kept words reply to.');
            return;
          }
          const parent = await readParent(thread, message.id);
          if (!here()) return;
          if (parent?.read !== 'read') {
            options.block = 'reply_original_unavailable';
          } else if (sharedReply?.discarded && (!kept.data.attempt || kept.data.attempt.input.request_id === sharedReply.discarded)) {
            options.attempt = null;
            options.block = 'reply_discarded';
            options.status = 'Gmail discarded the draft. Your unsent words are kept here.';
          } else if (kept.data.attempt || sharedReply?.unresolved) {
            options.block = 'reply_save_unknown';
          } else if (options.block === 'reply_sent') {
            options.block = 'reply_original_unavailable';
          } else if (options.block === 'reply_original_unavailable') {
            options.block = null;
          }
          if (options.block === 'reply_original_unavailable' || options.block === 'reply_save_unknown') options.status = WHY[options.block];
        }
        const draft = mount(area, options);
        if (options.block === 'reply_save_unknown' && draft.attempt !== null && !hostNotReachableFirstReply(draft)) void resumeSharedReply(draft);
        return draft;
      }
      const [answer, parent] = await Promise.all([call('settings_get'), message === null ? null : readParent(thread, message.id)]);
      if (!here()) return;
      if (message !== null && parent?.read !== 'read') {
        notice('Could not read the original mail. Try again.');
        return;
      }
      const values = initialWords(kind, area.address, parent, answer.settings?.mail_signature ?? '');
      const dirty = message !== null && kind !== 'reply' && !sharedReply?.exact;
      const options = { kind, values, origin, slot, pendingKey, sharedReply, dirty,
        parent: message === null ? null : { thread, message: message.id },
        originalSubject: kind === 'reply' || kind === 'reply_all' ? values.subject : undefined,
        status: dirty ? 'Saving…' : '',
        note: kind === 'forward' && parent.attachments?.length ? 'Forwarding attachments comes in a later slice.' : '' };
      if (sharedReply?.discarded) {
        options.block = 'reply_discarded';
        options.status = 'Gmail discarded the draft. Save when your reply is ready.';
      } else if (sharedReply?.verifySent !== undefined) {
        const sent = await confirmSent();
        if (sent === null) return;
        options.block = 'reply_sent';
        options.status = 'A reply was sent. No unsent edits are available.';
        if (sent.copy.result === 'recovery' && performance.now() < sent.deadline) {
          const originalText = values.text;
          const quote = initialWords(kind, area.address, parent, '').text.slice(2);
          const patched = await recoveredQuote(quote, sent.copy.quote_patch);
          if (!here()) return;
          if (performance.now() < sent.deadline) {
            values.text = `${sent.copy.words}\n\n${patched ?? quote}`;
            options.recoveryCopy = { key: sent.key, originalText, deadline: sent.deadline };
            options.status = sent.copy.words !== '' || (patched !== null && patched !== quote)
              ? 'A reply was sent. Your unsent edits are available.' : 'A reply was sent. No unsent words could be kept.';
            if (sent.copy.quote_omitted || patched === null) options.status += ' The original quote was restored where edits could not be kept.';
          }
        } else if (!['recovery_unavailable', 'recovery'].includes(sent.copy.result)) {
          options.status = 'A reply was sent. Diligent could not check for unsent edits. Reopen Reply to try again.';
        }
      }
      const draft = mount(area, options);
      if (draft.dirty) void remember(draft);
      return draft;
    } finally { if (opening === token) opening = null; }
  }

  function clearRecovery(draft, status) {
    draft.values.text = draft.recoveryCopy.originalText;
    draft.text.value = draft.values.text;
    draft.attempt = null;
    draft.dirty = false;
    draft.recoveryCopy = undefined;
    draft.block = 'reply_sent';
    draft.status = status;
    for (const name of FIELDS) draft[name].readOnly = false;
    drawStatus(draft);
  }

  function expireRecovery(draft) {
    if (draft.recoveryCopy === undefined || performance.now() < draft.recoveryCopy.deadline) return false;
    clearRecovery(draft, 'Your kept reply edits have expired.');
    return true;
  }

  async function discardRecovery(draft) {
    if (draft.pending !== null || draft.confirming || expireRecovery(draft)) return;
    draft.confirming = true;
    const answer = await call('brief_reply_recovery_discard', draft.recoveryCopy.key);
    if (!isOpen(draft) || !draft.area.valid()) return;
    draft.confirming = false;
    if (answer.result === 'discarded' || answer.result === 'recovery_unavailable') clearRecovery(draft, answer.description);
    else {
      draft.status = 'Diligent could not confirm that your kept edits were discarded.';
      drawStatus(draft);
    }
  }

  function recoveryFields(label, values) {
    const words = el('textarea', { readOnly: true, rows: 5, 'aria-label': `${label} message` });
    words.value = values.text;
    return el('div', { class: 'mail-write-body' }, el('p', { text: `${label} · ${values.subject}` }),
      el('p', { text: `To: ${values.to}${values.cc ? ` · Cc: ${values.cc}` : ''}${values.bcc ? ` · Bcc: ${values.bcc}` : ''}` }), words);
  }

  // A positive versioned delete receipt settles even if the page left while
  // it was in flight. Inspecting the kept answer never sends another DELETE.
  async function recordDiscard(area, shared, marker, answer) {
    const request = marker.discard;
    if (request.account !== area.account || request.thread !== shared.thread || request.parent !== shared.message ||
        (marker.draft !== undefined && request.draft !== marker.draft) || answer.result !== 'discarded' || answer.draft !== request.draft ||
        answer.version !== request.version) return false;
    return retireSavedReply(area, shared, marker, true);
  }

  // Callers hold the original Reply lock. Compare the saved pointer again after
  // the network read, before moving any text or changing its disposition.
  async function retireSavedReply(area, shared, marker, discarded = false, recoveryRequested = false) {
    const { account, cache } = area;
    const { key, thread, message } = shared;
    const draft = marker.draft ?? marker.discard?.draft;
    const still = () => area.valid() && cache.shared;
    const current = (await cache.get('compose', account, key))?.data;
    if (!still() || typeof draft !== 'string' || typeof marker.attempt !== 'string' || current?.attempt !== marker.attempt ||
        current.draft !== marker.draft || current.discard?.request_id !== marker.discard?.request_id) return false;
    const legacy = replyKey('reply', thread, message);
    const [saved, pending, older] = await Promise.all([cache.get('draft', account, draft),
      cache.get('draft', account, key), cache.get('draft', account, legacy)]);
    if (!still()) return false;
    const matches = (entry) => entry?.data.parent?.thread === thread && entry.data.parent.message === message;
    const savedWords = matches(saved) ? saved.data : null;
    const kept = [pending, older].find(matches)?.data ?? savedWords;
    if (recoveryRequested) {
      if (matches(pending)) await cache.remove('draft', account, key);
      if (matches(older)) await cache.remove('draft', account, legacy);
    } else if (kept !== null) {
      const oldAttempt = kept.attempt?.input.request_id === marker.attempt || kept.id === draft;
      const other = savedWords !== null && !sameFields(kept.values, savedWords.values) ? savedWords.values : kept.keptWords;
      const data = { ...kept, keptWords: other };
      if (oldAttempt || !kept.attempt) Object.assign(data, { id: null, version: null, attempt: null, block: 'reply_retired',
        status: 'Your unsent words are kept here. Save when your reply is ready.' });
      await cache.put('draft', account, key, { ...data, pendingKey: key });
    }
    if (!still()) return false;
    if (cache.shared && older?.data === kept) await cache.remove('draft', account, legacy);
    if (cache.shared && savedWords !== null) await cache.remove('draft', account, draft);
    if (cache.shared) await cache.remove('draft-context', account, draft);
    if (!still()) return false;
    if (discarded) await cache.put('compose', account, key, { attempt: marker.attempt, discarded: true });
    else await cache.remove('compose', account, key);
    return still();
  }

  async function replyRecovery(area, parent, id, origin) {
    const { account, cache } = area;
    const { thread, message } = parent;
    const key = sharedKey(thread, message);
    const locks = window.navigator?.locks;
    const here = () => {
      const route = area.recovery();
      return area.visible() && route?.thread === thread && route?.message === message;
    };
    if (!cache.shared || locks === undefined) return notice('This browser could not open shared reply recovery.');
    await locks.request(`${account}:${key}`, { ifAvailable: true }, async (lock) => {
      if (!here()) return;
      if (lock === null) return notice('This reply is open in another tab.');
      const load = async () => {
        let marker = (await cache.get('compose', account, key))?.data;
        const kept = (await cache.get('draft', account, key) ?? await cache.get('draft', account, replyKey('reply', thread, message)))?.data;
        const input = kept?.attempt?.input;
        if (!cache.shared || marker === undefined || marker.adopted || marker.discarded || marker.discard ||
            !input || input.request_id !== marker.attempt || input.account !== account || input.kind !== 'reply' ||
            input.thread !== thread || input.message !== message || input.draft !== undefined || input.prepared !== undefined) return null;
        if (marker.receipt === undefined && marker.draft === undefined) {
          const receipt = await call('draft_save', { ...input, inspect_reply: 'check' });
          if (!here()) return null;
          if (receipt.result === 'saved' && receipt.joined && receipt.thread === thread) {
            const bound = receipt.reply_origin?.account === account && receipt.reply_origin.parent === message;
            marker = { ...marker, receipt: { draft: receipt.draft, version: receipt.version, bound } };
            await cache.put('compose', account, key, marker);
          }
        }
        const known = marker.receipt?.draft ?? marker.draft;
        if (known !== undefined ? known !== id : input.guard_reply !== 'guard') return null;
        const proof = { account, draft: id, thread, parent: message,
          ...(known === undefined ? { reply_attempt: marker.attempt } : {}) };
        return { marker, kept, proof };
      };
      const candidate = await load();
      if (!here()) return;
      if (candidate === null) return notice('This draft could not be matched to the held reply. Reopen Reply to check the save.');
      const found = await call('draft_get', candidate.proof);
      if (!here() || recoveryDialog !== null) return;
      if (found.result !== 'draft' || found.draft !== id || found.thread !== thread || typeof found.version !== 'string') {
        return notice(found.result === 'draft_parent_changed' ? found.description : 'Could not verify this draft for the held reply.');
      }
      const gmail = valuesOf(found);
      const different = !sameFields(candidate.kept.values, gmail) || Boolean(found.bcc) || found.can_edit !== true;
      const output = el('p', { role: 'status' });
      let pending = Promise.resolve();
      let working = false;
      let release;
      const closed = new Promise((resolve) => { release = resolve; });
      const view = { here, account, close: () => {
        if (recoveryDialog !== view) return;
        recoveryDialog = null;
        dialog.close();
        dialog.remove();
        if (here() && origin?.isConnected) origin.focus({ preventScroll: true });
        void pending.finally(release);
      } };
      const cancel = button('Cancel', view.close, { autofocus: true });
      const use = button('Use Gmail draft', () => { pending = choose(); }, { 'data-mail-recovery-use': '' });
      const dialog = el('dialog', { class: 'mail-write-discard-dialog', 'aria-labelledby': 'mail-recovery-title', 'data-mail-recovery': '' },
        el('h2', { id: 'mail-recovery-title', text: 'Use this reply draft?' }),
        recoveryFields('Gmail', { ...gmail, bcc: found.bcc }), different ? recoveryFields('Kept', candidate.kept.values) : null,
        different ? el('p', { text: 'Your kept edits will be available when you reopen this reply.' }) : null,
        el('div', { class: 'mail-write-confirm-row' }, cancel, use), output);
      async function choose() {
        if (working || !here() || recoveryDialog !== view) return;
        working = true;
        use.disabled = true;
        const still = () => here() && recoveryDialog === view && cache.shared;
        const current = await load();
        if (!still()) return;
        if (current === null || current.marker.attempt !== candidate.marker.attempt ||
            current.kept.revision !== candidate.kept.revision || !sameFields(current.kept.values, candidate.kept.values)) {
          output.textContent = 'The kept reply changed. Close and review the draft again.';
          return;
        }
        const latest = await call('draft_get', current.proof);
        if (!still()) return;
        if (latest.result !== 'draft' || latest.draft !== id || latest.thread !== thread || latest.version !== found.version) {
          output.textContent = 'The draft changed or could not be verified. Close and review the draft again.';
          return;
        }
        await cache.put('compose', account, key, { attempt: current.marker.attempt, draft: id, version: found.version, adopted: true,
          bound: current.marker.bound ?? current.marker.receipt?.bound });
        if (still()) {
          view.close();
          notice('Draft recovered.', () => {
            if (here()) returnToAdoptedReply(account, thread, message, { draft: id, attempt: current.marker.attempt });
          }, null, false, 'Continue reply');
          updated(area, thread);
        }
      }
      recoveryDialog = view;
      document.body.append(dialog);
      dialog.addEventListener('close', view.close, { once: true });
      dialog.showModal();
      await closed;
    });
  }

  async function openDraftRow(id, thread, origin) {
    const area = canWrite();
    if (area === null || recoveryDialog !== null) return;
    const recovery = area.recovery();
    if (recovery !== null) {
      if (thread !== recovery.thread) return notice('Choose a draft from the reply’s conversation.');
      return replyRecovery(area, recovery, id, origin);
    }
    const { cache, account } = area;
    if (sender.offerUndo(account, id)) return;
    const here = () => area.visible() && area.sendHere(null) && origin?.isConnected !== false;
    const prefix = thread === null ? 'brief-reply:' : `brief-reply:${thread}:`;
    const keys = (await cache.entries('compose', account)).filter((key) => key.startsWith(prefix));
    const markers = await cache.getMany('compose', account, keys);
    const draftKeys = (await cache.entries('draft', account)).filter((key) => key.startsWith(prefix) || key.startsWith(`compose:reply:${thread}:`));
    const pending = await cache.getMany('draft', account, draftKeys);
    if (!here()) return;
    if ([...markers.values()].some(({ data }) => data.draft === undefined && !data.discarded) ||
        [...pending.values()].some(({ data }) => data.attempt && ![...markers.values()].some((marker) =>
          marker.data.attempt === data.attempt.input.request_id && (marker.data.adopted || marker.data.discarded)))) {
      return notice('A reply save is still held. Open Reply, then use its Open Drafts link to review the draft.');
    }
    const matches = [...markers.entries()].filter(([, { data }]) => data.draft === id);
    if (matches.length === 0) return openDraft(id, origin);
    if (matches.length !== 1) return notice('Could not verify which reply owns this draft.');
    const [[key, entry]] = matches;
    const [, replyThread, message] = key.split(':');
    const locks = window.navigator?.locks;
    if (locks === undefined || !cache.shared) return notice('This browser could not open the shared reply.');
    await locks.request(`${account}:${key}`, { ifAvailable: true }, async (lock) => {
      if (!here()) return;
      if (lock === null) {
        const editor = [...editors.values()].find((draft) => draft.area.account === account && draft.id === id);
        if (editor) editor.text.focus();
        else notice('This reply is open in another tab.');
        return;
      }
      const marker = (await cache.get('compose', account, key))?.data;
      if (!cache.shared || marker?.draft !== id || marker.attempt !== entry.data.attempt) {
        return notice('This reply changed. Refresh Drafts and open it again.');
      }
      let release;
      const closed = new Promise((resolve) => { release = resolve; });
      const shared = { key, thread: replyThread, message, attempt: marker.attempt, bound: marker.bound, adopted: marker.adopted, docked: true, release };
      if (await checkReplyDiscard(area, shared, marker)) return updated(area, replyThread);
      if (!here()) return;
      const opened = await openDraft(id, origin, false, shared, marker);
      if (opened === 'retired') updated(area, replyThread);
      else if (opened !== undefined) await closed;
    });
  }

  async function checkReplyDiscard(area, shared, marker) {
    if (!marker.discard) return false;
    const answer = await call('draft_discard', { ...marker.discard, inspect_reply: 'check' });
    return recordDiscard(area, shared, marker, answer);
  }

  async function openDraft(id, origin, reload = false, sharedReply, savedMarker, preferPending = false) {
    const area = canWrite();
    if (area === null) return;
    if (sender.offerUndo(area.account, id)) return;
    const slot = sharedReply === undefined || sharedReply.docked ? 'dock' : 'inline';
    const editor = [...editors.values()].find((draft) => draft.id === id) ?? editors.get(slot);
    if (opening !== null || (editor && !reload)) {
      editor?.text.focus();
      return;
    }
    const token = opening = {};
    try {
      const expected = sharedReply === undefined ? {} : { thread: sharedReply.thread, parent: sharedReply.message };
      const [answer, kept, context] = await Promise.all([call('draft_get', { account: area.account, draft: id, ...expected }),
        area.cache.get('draft', area.account, id), area.cache.get('draft-context', area.account, id)]);
      if (token !== opening || !area.visible() || sender.offerUndo(area.account, id)) return;
      if (sharedReply !== undefined && !area.sendHere(slot === 'inline' ? sharedReply.thread : null)) return;
      if (sharedReply !== undefined && answer.result === 'gone') {
        const status = await call('send_status', { account: area.account, draft: id });
        if (savedMarker && status.draft === id && status.gmail_draft_kept !== true &&
            ['sent', 'withdrawn'].includes(status.result) && await retireSavedReply(area, sharedReply, savedMarker, false,
              status.result === 'sent' && savedMarker.recoveryRequested === true)) return 'retired';
        if (token !== opening || !area.visible()) return;
        notice('Could not verify this saved reply. Check Drafts in this mailbox.');
        return;
      }
      if (sharedReply !== undefined && (answer.result !== 'draft' ||
        answer.draft !== id || answer.thread !== sharedReply.thread)) {
        notice(answer.result === 'draft_parent_changed' ? answer.description : 'Could not verify this saved reply. Check Drafts in this mailbox.');
        return;
      }
      if (answer.result === 'needs_wider_permission') return readOnly(area.account);
      if (answer.result !== 'draft') {
        if (answer.result === 'gone') {
          await sender.checkGone(area, id);
          updated(area);
        } else notice('Could not read this draft from Gmail.');
        return;
      }
      if (preferPending) return 'pending';
      const values = valuesOf(answer);
      const editable = answer.can_edit === true && !(sharedReply?.adopted && answer.bcc);
      let options = { id, version: answer.version, thread: answer.thread, values, origin,
        readOnly: !editable, status: editable ? 'Saved' : 'Read-only',
        note: editable ? '' : 'Copy the text into a new draft to edit it here.' };
      if (sharedReply !== undefined) options = { ...options, kind: 'reply',
        parent: { thread: sharedReply.thread, message: sharedReply.message }, pendingKey: sharedReply.key };
      const matchesParent = (data) => sharedReply === undefined ||
        (data.parent?.thread === sharedReply.thread && data.parent.message === sharedReply.message);
      if (editable && context && context.data.version === answer.version && matchesParent(context.data)) {
        options = { ...options, ...savedReply(context.data) };
      }
      if (reload) {
        await area.cache.remove('draft', area.account, id);
        if (token !== opening || !area.visible()) return;
        if (editor) dismiss(editor, sharedReply === undefined);
      } else if (editable && kept !== null && matchesParent(kept.data)) {
        const conflict = kept.data.version !== answer.version;
        options = { ...options, ...kept.data, dirty: true, origin, thread: answer.thread };
        if (conflict) {
          options.block = 'draft_changed';
          options.status = `Not saved · ${WHY.draft_changed}`;
        }
      }
      const backup = sharedReply?.keptWords ?? options.keptWords;
      if (sharedReply?.exact && sharedReply.bound && backup !== undefined && backup.text !== options.values.text) {
        const parent = await readParent(sharedReply.thread, sharedReply.message);
        if (token !== opening || !area.visible() || !area.sendHere(sharedReply.thread)) return;
        if (parent?.read === 'read') {
          const quote = initialWords('reply', area.address, parent, '').text.slice(2);
          const basis = await quoteDigest(quote);
          if (token !== opening || !area.visible() || !area.sendHere(sharedReply.thread)) return;
          options.recoveryOriginal = { quote, basis, byline: replyByline(parent) };
        }
      }
      if (savedMarker?.discard) Object.assign(options, { block: 'reply_discard_pending', status: REPLY_DISCARD_UNCONFIRMED });
      return mount(area, { ...options, slot: reload ? editor?.slot ?? slot : slot,
        checkSend: true, sharedReply, keptWords: backup !== undefined && !sameFields(options.values, backup) ? backup : undefined });
    } finally { if (opening === token) opening = null; }
  }

  async function beginSharedReply(thread, message, origin, exact = false, adoption, verifySent) {
    const area = canWrite();
    if (area === null || !area.sendHere(thread)) return;
    const inline = editors.get('inline');
    if (inline !== undefined) {
      inline.text.focus();
      return;
    }
    const locks = window.navigator?.locks;
    const key = sharedKey(thread, message);
    if (locks === undefined || !area.cache.shared) {
      if (exact) notice('This browser could not open a shared reply draft.');
      else if (await area.cache.get('compose', area.account, key) !== null) {
        if (area.visible() && area.sendHere(thread)) notice('This browser could not reopen the shared reply. Check Drafts in this mailbox.');
      } else if (area.visible() && area.sendHere(thread)) await begin('reply', thread, { id: message }, origin);
      return;
    }
    await locks.request(`${area.account}:${key}`, { ifAvailable: true }, async (lock) => {
      if (!area.visible() || !area.sendHere(thread)) return;
      if (lock === null) {
        notice('This reply is open in another tab.');
        return;
      }
      const legacy = replyKey('reply', thread, message);
      let [marker, current, older] = await Promise.all([
        area.cache.get('compose', area.account, key),
        area.cache.get('draft', area.account, key),
        area.cache.get('draft', area.account, legacy),
      ]);
      if (!area.visible() || !area.sendHere(thread)) return;
      if (adoption !== undefined && (!marker?.data.adopted || marker.data.draft !== adoption.draft ||
          marker.data.attempt !== adoption.attempt || (await readParent(thread, message))?.read !== 'read')) {
        if (area.visible() && area.sendHere(thread)) notice('Could not verify the adopted draft and its original email.');
        return;
      }
      if (!area.visible() || !area.sendHere(thread)) return;
      const refresh = async () => {
        [marker, current, older] = await Promise.all([area.cache.get('compose', area.account, key),
          area.cache.get('draft', area.account, key), area.cache.get('draft', area.account, legacy)]);
      };
      if (marker?.data.discard && await checkReplyDiscard(area, { key, thread, message }, marker.data)) await refresh();
      if (!area.visible() || !area.sendHere(thread)) return;
      let kept = current ?? older;
      if (marker !== null && typeof marker.data.draft !== 'string' && kept === null && !marker.data.discarded) {
        notice('Gmail may have saved this reply. Check Drafts in this mailbox.');
        return;
      }
      let release;
      const closed = new Promise((resolve) => { release = resolve; });
      const sharedReply = { key, thread, message, exact, release, verifySent, attempt: marker?.data.attempt, bound: marker?.data.bound,
        unresolved: marker !== null && !marker.data.discarded,
        discarded: marker?.data.discarded ? marker.data.attempt : undefined, adopted: marker?.data.adopted === true,
        keptWords: marker?.data.adopted && kept !== null ? kept.data.values : undefined };
      let draft;
      if (typeof marker?.data.draft === 'string') {
        const preferPending = kept !== null && !marker.data.adopted && !marker.data.discard;
        draft = await openDraft(marker.data.draft, origin, false, sharedReply, marker.data, preferPending);
        if (draft === 'retired') {
          if (adoption !== undefined) return notice('The adopted draft is no longer in Drafts.');
          await refresh();
          kept = current ?? older;
          Object.assign(sharedReply, { attempt: undefined, bound: false, adopted: false, unresolved: false, keptWords: undefined });
        } else if (draft !== 'pending') {
          if (draft !== undefined) await closed;
          return;
        }
      } else if (adoption !== undefined) return notice('Could not verify the adopted draft.');
      const pendingReply = kept === null ? undefined : { key: current === null ? legacy : key, kept };
      draft = await begin('reply', thread, { id: message }, origin, sharedReply, pendingReply);
      if (draft !== undefined) await closed;
    });
  }

  async function copyDraft(draft) {
    const { area, values, origin } = draft;
    if (!sender.available(area.account, draft.id)) return;
    const kept = await area.cache.get('draft', area.account, 'pending');
    if (!isOpen(draft) || !area.visible()) return;
    if (kept !== null) {
      draft.stage.textContent = 'Finish the unsaved draft from Compose before making a copy.';
      return;
    }
    dismiss(draft);
    const copy = mount(area, { values: { ...values }, origin, dirty: true, status: 'Saving…' });
    void remember(copy);
  }

  async function copyFromSend(entry, words) {
    const area = canWrite();
    if (area === null || area.account !== entry.area.account) return;
    const original = [...editors.values()].find((draft) => draft.id === entry.id);
    const slot = original?.slot ?? 'dock';
    if (editors.get(slot) !== original) return notice('Close the current draft before making a copy.');
    const pendingKey = slot === 'dock' ? 'pending' : `copy:${entry.id}`;
    const pending = await area.cache.get('draft', area.account, pendingKey);
    if (editors.get(slot) !== original || !area.visible()) return;
    if (pending !== null) return notice('Finish the unsaved draft from Compose before making a copy.');
    if (original) dismiss(original);
    const values = { ...words, to: addresses(words.to).join(', '), cc: addresses(words.cc).join(', ') };
    const context = entry.context;
    const copyReply = context?.kind?.startsWith('reply') && context.parent;
    const reply = copyReply ? { kind: context.kind, parent: context.parent, originalSubject: context.originalSubject, copyReply: true } : {};
    const draft = mount(area, { ...reply, values, slot, pendingKey, dirty: true, status: 'Saving…',
      note: copyReply || ['new', 'forward'].includes(context?.kind) ? '' : copyStartsConversation });
    void remember(draft);
  }

  function clearPrepared() {
    preparedView = null;
    preparedDialog?.close();
    host('prepared')?.replaceChildren();
  }

  const preparedHere = (view) => preparedView === view && view.area.visible() && view.area.sendHere(view.thread);

  function updatePreparedFor(draft) {
    if (preparedView?.area.account === draft.area.account && preparedView.thread === draft.parent?.thread && preparedHere(preparedView)) {
      void loadPrepared(preparedView);
    }
  }

  function refreshPrepared(thread) {
    const area = scope();
    if (area === null || !area.canChange || thread === null || !area.sendHere(thread)) {
      clearPrepared();
      return;
    }
    if (preparedView?.thread !== thread || preparedView.area.account !== area.account) {
      clearPrepared();
      preparedView = { area, thread, request: null, shown: null };
    }
    void loadPrepared(preparedView);
  }

  async function loadPrepared(view) {
    const token = view.request = {};
    const current = () => preparedHere(view) && view.request === token;
    const { area, thread } = view;
    const list = await call('action_list', { account: area.account, thread });
    if (!current() || list.result !== 'listed') return;
    const id = list.actions[0];
    const action = id === undefined ? null : await call('action_get', { action: id });
    if (!current() || preparedDialog !== null || (action !== null && !['action', 'unknown_action'].includes(action.result))) return;
    if (action?.result !== 'action' || action.account !== area.account || action.thread !== thread) {
      view.shown = null;
      host('prepared').replaceChildren();
      return;
    }
    const uncertain = action.save_uncertain === true;
    if (view.shown?.id === id && view.shown.uncertain === uncertain) return;
    const agents = action.by === 'you' ? null : await call('agent_list');
    if (!current() || preparedDialog !== null) return;
    const agent = agents?.agents?.find((one) => `agent:${one.id}` === action.by);
    const attribution = action.by === 'you' ? 'Prepared by you' : agent?.name ? `Prepared by ${agent.name}` : 'Prepared by an agent';
    view.shown = { id, uncertain };
    const stamp = new Date(action.prepared_at);
    const when = Number.isNaN(stamp.getTime()) ? '' : new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(stamp);
    const edit = uncertain ? null : button('Edit', () => void editPrepared(view, action, edit), { 'data-mail-prepared-edit': '' });
    const discard = button('Discard', () => discardPrepared(view, action, discard), { 'data-mail-prepared-discard': '' });
    const changedFocus = Boolean(document.activeElement?.closest('[data-mail-prepared-card]'));
    host('prepared').replaceChildren(el('section', { class: 'mail-message mail-prepared', 'data-mail-prepared-card': '', 'aria-label': 'Prepared reply' },
      el('div', { class: 'mail-message-head' },
        el('h3', { class: 'mail-message-from', text: action.kind === 'forward' ? 'Prepared forward' : 'Prepared reply' }),
        el('span', { class: 'mail-message-meta', text: [attribution, when].filter(Boolean).join(' · ') })),
      el('p', { class: 'mail-text', text: action.words }),
      uncertain ? el('p', { class: 'mail-write-state', role: 'status', text: PREPARED_UNKNOWN }) : null,
      el('div', { class: 'mail-message-actions' }, edit,
        uncertain ? el('a', { href: draftsHref(area.account), class: 'button button-quiet', text: 'Open Drafts' }) : null, discard),
    ));
    if (changedFocus) (edit ?? discard).focus();
  }

  async function editPrepared(view, action, origin) {
    if (!preparedHere(view)) return;
    if (editors.has('inline') || opening !== null) {
      const editor = editors.get('inline');
      if (editor?.prepared === action.action) editor.text.focus();
      else notice('Close the current reply before editing this one.');
      return;
    }
    const token = opening = {};
    const { area, thread } = view;
    const pendingKey = `prepared:${action.action}`;
    origin.disabled = true;
    try {
      const [settings, parent, kept] = await Promise.all([
        call('settings_get'), readParent(thread, action.message),
        Promise.resolve(preparedWrites.get(pendingKey)).then(() => area.cache.get('draft', area.account, pendingKey)),
      ]);
      if (opening !== token || !preparedHere(view) || view.shown?.id !== action.action || view.shown.uncertain) return;
      if (parent?.read !== 'read') return notice('Could not read the original mail. Try again.');
      const values = initialWords(action.kind, area.address, parent, settings.settings?.mail_signature ?? '');
      if (action.kind === 'forward') values.to = action.to ?? '';
      values.text = action.words + values.text;
      const local = kept?.data;
      const interrupted = local?.status === 'Saving…';
      const uncertain = interrupted && local.attempt !== null;
      mount(area, { kind: action.kind, values, status: 'Not saved',
        parent: { thread, message: action.message }, originalSubject: action.kind === 'forward' ? undefined : values.subject,
        note: action.kind === 'forward' && parent.attachments?.length ? 'Forwarding attachments comes in a later slice.' : '',
        ...(local === undefined ? {} : { ...local, dirty: true }),
        ...(uncertain ? { block: 'unavailable', status: `Not saved · ${PREPARED_UNKNOWN}` } : interrupted ? { status: PREPARED_LOCAL } : {}),
        prepared: action.action, slot: 'inline', pendingKey, origin,
      });
    } finally {
      if (opening === token) opening = null;
      origin.disabled = false;
    }
  }

  function discardPrepared(view, action, origin) {
    if (!preparedHere(view) || preparedDialog !== null) return;
    const editor = editors.get('inline');
    const draft = editor?.prepared === action.action ? editor : null;
    if (draft?.pending) return notice('Wait for the save to finish before discarding this prepared reply.');
    if (draft !== null) {
      clearTimeout(draft.timer);
      draft.confirming = true;
      dropPress(draft);
      drawStatus(draft);
    }
    const status = el('p', { class: 'mail-write-state', role: 'status' });
    const request_id = crypto.randomUUID();
    const cancel = button('Cancel', () => dialog.close(), { autofocus: true });
    const remove = button('Discard prepared reply', async () => {
      cancel.disabled = remove.disabled = true;
      const answer = await call('action_discard', { action: action.action, request_id });
      if (!preparedHere(view) || dialog !== preparedDialog) return;
      if (answer.result !== 'discarded' && answer.result !== 'unknown_action') {
        status.textContent = 'Could not discard this prepared reply. Try again.';
        cancel.disabled = remove.disabled = false;
        return;
      }
      if (draft !== null) {
        draft.dirty = false;
        draft.attempt = null;
        await remember(draft, true);
        dismiss(draft);
      } else {
        const pendingKey = `prepared:${action.action}`;
        await preparedWrites.get(pendingKey);
        await view.area.cache.remove('draft', view.area.account, pendingKey);
      }
      if (!preparedHere(view) || dialog !== preparedDialog) return;
      view.shown = null;
      dialog.close();
      host('prepared').replaceChildren();
      host('actions').querySelector('button')?.focus();
    }, { class: 'button button-main', 'data-mail-prepared-confirm': '' });
    const dialog = el('dialog', { class: 'mail-write-discard-dialog', 'aria-labelledby': 'mail-prepared-discard-title' },
      el('h2', { id: 'mail-prepared-discard-title', text: 'Discard this prepared reply?' }),
      el('div', { class: 'mail-write-confirm-row' }, el('p', { text: 'This removes the proposal. Any draft in Gmail stays in Drafts.' }), cancel, remove), status);
    preparedDialog = dialog;
    dialog.addEventListener('close', () => {
      preparedDialog = null;
      dialog.remove();
      if (draft !== null && isOpen(draft)) {
        draft.confirming = false;
        drawStatus(draft);
      }
      if (origin.isConnected) origin.focus({ preventScroll: true });
    }, { once: true });
    dialog.addEventListener('cancel', (event) => { if (remove.disabled) event.preventDefault(); });
    host('prepared').append(dialog);
    dialog.showModal();
  }

  function threadActions(conversation) {
    refreshPrepared(conversation?.thread ?? null);
    const message = conversation?.messages.findLast((one) => !one.labels.includes('DRAFT') && !['gone', 'too_large'].includes(one.read));
    host('actions').replaceChildren(...(message === undefined ? [] : Object.entries(ACTIONS).map(([kind, [label, key, drawing]]) => {
      const control = button(label, () => {
        if (kind === 'reply') void beginSharedReply(conversation.thread, message.id, control);
        else void begin(kind, conversation.thread, message, control);
      },
        { 'data-mail-write-reply': kind, 'aria-keyshortcuts': key }, icon(kind, drawing));
      if (kind === 'reply') control.setAttribute('data-mail-write-reply-parent', message.id);
      return control;
    })));
  }

  return {
    begin, beginBriefReply: (thread, message, origin, adoption, verifySent) => beginSharedReply(thread, message, origin, true, adoption, verifySent),
    openDraftRow, threadActions, leave, forget, initDropNotice,
    recoveryDeadline: () => Math.min(...[...editors.values()].map((draft) => draft.recoveryCopy?.deadline ?? Infinity)),
    expireRecovery() {
      for (const draft of editors.values()) expireRecovery(draft);
    },
    invalidate(account) {
      if (recoveryDialog?.account === account) recoveryDialog.close();
      if (preparedView?.area.account === account) clearPrepared();
      for (const draft of editors.values()) {
        if (draft.area.account === account) dismiss(draft);
      }
    },
    enter(place, thread = null) {
      const area = scope();
      if (area === null) return;
      void sender.visit(area, place);
      if (preparedView !== null) refreshPrepared(preparedView.thread);
      if (restoring?.account === area.account) {
        const undo = restoring;
        restoring = null;
        undo.show(thread);
      }
    },
    disconnect(account) {
      if (preparedView?.area.account === account) clearPrepared();
      if (restoring?.account === account) restoring = null;
      if (sendPress?.draft.area.account === account) dropPress();
      sender.disconnect(account);
    },
    cancelWait(account) {
      if (account === undefined || sendPress?.draft.area.account === account) dropPress();
      sender.cancelWait(account);
    },
    suspend() {
      dropPress();
      sender.suspend();
    },
    escape() {
      if (front === null) return false;
      close();
      return true;
    },
  };
}
