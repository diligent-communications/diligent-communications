import { draftInput, smsWordsFit, SMS_UNKNOWN } from './sms-drafts.js';

const BLOCKED = 'Resolve the previous text before sending another.';
const CHECK_AGAIN = 'The install could not answer. Check the saved status before sending again.';
const blocking = (status) => ['queued', 'claimed', 'unknown'].includes(status?.state);
const approvalRefusals = new Map([
  ['changed_since', 'The text or its reviewed source changed. Review it again.'],
  ['unknown_action', 'No waiting proposal has that ID.'],
  ['unresolved', 'A text from this original still has an unresolved send status.'],
  ['expired', 'The earlier approval expired. Review the text again.'],
  ['denied', 'The proposal was denied.'],
  ['not_found', 'No saved text matched.'],
  ['invalid_input', 'Review the text before sending again.'],
  ['request_id_reused', 'Review the text before sending again.'],
  ['not_allowed', 'This session cannot approve the text.'],
  ['switched_off', 'Text approval is switched off.'],
]);

function node(tag, words, type) {
  const element = document.createElement(tag);
  if (words) element.textContent = words;
  if (type) element.setAttribute('type', type);
  return element;
}

export function smsProposalWords(action, fallbackLine) {
  return `From ${action.lineName ?? fallbackLine ?? 'selected line'} to ${action.to}: ${action.text}`;
}

export function drawSmsProposalList(where, actions, addButton, read) {
  if (actions.length === 0) where.append(node('p', 'No proposed texts are waiting.'));
  for (const { action, made_by_name } of actions) {
    addButton(where, `Review text from ${made_by_name}`, () => read(action));
  }
}

function statusWords(answer) {
  return {
    queued: 'The text is queued. The phone has not sent it yet.',
    sent: 'The phone reported that the text was sent.',
    not_sent: 'The phone did not submit the text.',
    expired: 'The queued text expired before the phone claimed it.',
    revoked: 'The approval was revoked.',
    cancelled: 'The queued text was cancelled.',
    unknown: SMS_UNKNOWN,
    claimed: SMS_UNKNOWN,
  }[answer.state] ?? answer.description;
}

export function mountSmsComposer(slot, {
  source, preview, draft, unresolved = new Map(), isCurrent, canAct = () => true, call, onClose, openOriginal,
}) {
  const key = preview.key;
  const choices = preview.choices ?? [];
  const saved = draft?.result === 'found' ? draft : null;
  const savedChoice = saved === null ? 0 : choices.findIndex((choice) => choice.to === saved.draft.to &&
    choice.line === saved.draft.line && choice.phone === saved.draft.phone && choice.revision === saved.draft.revision);
  const mount = Symbol();
  const draftState = {
    recipient: choices[savedChoice] ? String(savedChoice) : '',
    words: saved?.draft.text ?? '',
    saved, review: null, proposal: null, revision: 0,
    error: savedChoice < 0 ? 'The saved recipient or sending line changed. Review the current choices.' : '',
  };
  // Cancel can reconcile independently while an earlier approval is uncertain.
  const pending = unresolved.get(key) ?? { approval: null, cancel: null, cancelIds: Object.create(null) };
  pending.cancelIds ??= Object.create(null);
  const hasPending = () => pending.approval !== null || pending.cancel !== null;
  const prunePending = () => {
    if (!hasPending() && Object.keys(pending.cancelIds).length === 0 && unresolved.get(key) === pending) {
      unresolved.delete(key);
    }
  };
  const syncCancelId = (intent, status) => {
    if (!intent || !Object.hasOwn(pending.cancelIds, intent)) return;
    if (status?.result === 'not_found' || (status?.result === 'found' && status.can_cancel !== true)) {
      delete pending.cancelIds[intent];
      prunePending();
    }
  };
  let serverLatest = null;
  let originChecked = false;
  let active = true;
  let busy = false;
  let recheck = false;
  const live = () => active && isCurrent() && canAct();

  const shell = node('section');
  shell.setAttribute('class', 'sms-composer');
  const body = node('div');
  body.setAttribute('class', 'sms-composer-body');
  const recipient = node('select');
  recipient.setAttribute('aria-label', 'Recipient and sending line');
  const words = node('textarea');
  words.setAttribute('aria-label', 'Text message');
  words.rows = 4;
  const status = node('p');
  status.setAttribute('role', 'status');
  status.setAttribute('class', 'sms-composer-status');
  const notice = node('p');
  notice.setAttribute('role', 'status');
  const error = node('p');
  error.setAttribute('role', 'status');
  const controls = node('div');
  controls.setAttribute('class', 'sms-composer-actions');
  const proposals = node('div');
  const review = node('p');
  review.setAttribute('class', 'sms-composer-words');

  const run = async (operation, input = {}) => {
    try { return await call(operation, input); }
    catch { return { result: 'unavailable', description: CHECK_AGAIN }; }
  };
  const act = (handler) => async () => {
    if (!live() || busy) return;
    busy = true;
    sync();
    try {
      await handler();
    } finally {
      busy = false;
      if (live()) {
        sync();
        if (recheck) {
          recheck = false;
          void act(reconcile)();
        }
      }
    }
  };
  const button = (where, text, handler, independent = false) => {
    const item = node('button', text, 'button');
    item.setAttribute('class', 'button button-quiet');
    const perform = independent ? handler : act(handler);
    item.addEventListener('click', () => {
      if (!item.disabled && !item.hidden) return perform();
    });
    where.append(item);
    return item;
  };

  const select = () => draftState.recipient === '' ? undefined : choices[Number(draftState.recipient)];
  const clearReview = () => {
    draftState.review = null;
    review.textContent = '';
  };
  const fieldChanged = () => {
    draftState.words = words.value;
    draftState.recipient = recipient.value;
    draftState.revision += 1;
    clearReview();
    sync();
  };

  function verified(answer, intent) {
    return answer?.result === 'found' && answer.key === key && answer.intent === intent &&
      typeof answer.attempt === 'string' && typeof answer.can_cancel === 'boolean' && typeof answer.state === 'string';
  }

  async function readStatus(intent) {
    const answer = await run('text_send_status', { intent });
    if (!live()) return null;
    const checked = verified(answer, intent) || answer?.result === 'not_found' ? answer : null;
    if (checked !== null) syncCancelId(intent, checked);
    return checked;
  }

  async function refreshOrigin({ exact = null, initial } = {}) {
    if (!live()) return false;
    const origin = initial ?? await run('text_draft_get', { key });
    if (!live() || !['found', 'not_found'].includes(origin?.result)) return false;
    const keepCancelId = origin.blocker?.intent ?? pending.cancel?.intent;
    for (const id of Object.keys(pending.cancelIds)) {
      if (id !== keepCancelId) delete pending.cancelIds[id];
    }
    prunePending();
    const intent = origin.blocker?.intent ?? exact?.intent ?? origin.latest?.intent ?? serverLatest?.intent;
    const staleBlocker = exact?.intent === intent && blocking(exact) && origin.blocker?.intent !== intent;
    if (intent !== undefined) {
      const status = exact?.intent === intent && !staleBlocker ? exact : await readStatus(intent);
      if (!live() || !status || status.result !== 'found') return false;
      serverLatest = status;
    }
    originChecked = true;
    return true;
  }

  async function reconcile(resolveApproval = false) {
    if (!hasPending()) {
      originChecked = false;
      const exact = serverLatest && await readStatus(serverLatest.intent);
      if (!live()) return;
      if (exact?.result === 'found') serverLatest = exact;
      if (!(await refreshOrigin({ exact: exact?.result === 'found' ? exact : null })) && live()) {
        draftState.error = CHECK_AGAIN;
      }
      return;
    }
    const cancelError = pending.cancel === null ? '' : await reconcilePending('cancel', resolveApproval);
    const approvalError = !live() || pending.approval === null ? '' : await reconcilePending('approval', resolveApproval);
    if (live()) draftState.error = approvalError || cancelError;
  }

  function rememberExact(write, exact) {
    if (exact?.result !== 'found') return;
    if (!blocking(serverLatest) || serverLatest.intent === write.intent) serverLatest = exact;
    if (write.kind === 'text_send') {
      if (draftState.saved?.id === write.intent) draftState.saved = null;
      if (draftState.review?.id === write.intent) clearReview();
      if (mount === write.mount && draftState.revision === write.revision) draftState.words = words.value = '';
    }
    if (write.kind === 'text_action_decide' && draftState.proposal?.id === write.intent) {
      draftState.proposal = proposalSend = null;
      proposals.replaceChildren();
    }
  }

  async function reconcilePending(channel, resolveApproval = false) {
    const write = pending[channel];
    const current = () => live() && unresolved.get(key) === pending && pending[channel] === write;
    const settledBeforeRead = write.result !== undefined;
    let exact = await readStatus(write.intent);
    if (!current()) return '';
    rememberExact(write, exact);
    let refreshed = await refreshOrigin({ exact: exact?.result === 'found' ? exact : null });
    if (!current()) return '';
    if (serverLatest?.intent === write.intent) exact = serverLatest;
    const approval = channel === 'approval';
    if (!approval && !settledBeforeRead && write.result !== undefined && exact?.result === 'found' && exact.can_cancel) {
      exact = await readStatus(write.intent);
      if (!current()) return '';
      rememberExact(write, exact);
      refreshed = await refreshOrigin({ exact: exact?.result === 'found' ? exact : null });
      if (!current()) return '';
      if (serverLatest?.intent === write.intent) exact = serverLatest;
    }
    const accepted = write.kind === 'text_send' ? 'accepted' : 'approved';
    let refusal = approval ? approvalRefusals.get(write.result)
      : write.result === 'not_found' ? 'No saved text matched.' : undefined;
    let committed = approval ? write.result === accepted && exact?.result === 'found'
      : exact?.result === 'found';
    if (approval && resolveApproval && !refusal && !committed) {
      const recovered = await run('text_send_resolve', { approval: write.kind, approval_id: write.requestId,
        intent: write.intent, key, version: write.version, digest: write.digest });
      if (!current()) return '';
      if (recovered.key !== key || recovered.intent !== write.intent) return CHECK_AGAIN;
      if (recovered.result === 'retired') {
        refusal = 'The earlier approval was stopped. Confirm again to queue the text.';
      } else if (recovered.result === 'resolved') {
        refusal = approvalRefusals.get(recovered.outcome);
        if (recovered.outcome === accepted && typeof recovered.attempt === 'string') {
          exact = await readStatus(write.intent);
          if (!current()) return '';
          committed = exact?.result === 'found' && exact.attempt === recovered.attempt;
          if (!committed) return CHECK_AGAIN;
          rememberExact(write, exact);
        }
      }
      refreshed = await refreshOrigin({ exact: exact?.result === 'found' ? exact : null });
      if (!current()) return '';
    }
    if (!refreshed || !(committed || refusal)) return CHECK_AGAIN;
    if (!approval && refusal) delete pending.cancelIds[write.intent];
    pending[channel] = null;
    prunePending();
    return committed ? '' : refusal;
  }

  async function submit(kind, input, intent) {
    const channel = kind === 'text_send_cancel' ? 'cancel' : 'approval';
    const write = pending[channel] = {
      kind, intent, requestId: input.request_id, version: input.version, digest: input.digest,
      mount, revision: draftState.revision, result: undefined,
    };
    unresolved.set(key, pending);
    sync();
    const answer = await run(kind, input);
    if (unresolved.get(key) === pending && pending[channel] === write) write.result = answer?.result;
    if (!live() || unresolved.get(key) !== pending) return;
    if (pending[channel] === write) {
      const finish = async () => {
        if (unresolved.get(key) !== pending || pending[channel] !== write) return;
        const error = await reconcilePending(channel);
        if (live()) draftState.error = error;
      };
      if (busy) recheck = true;
      else await act(finish)();
      return;
    }
    if (
      channel === 'cancel' &&
      pending.cancel === null &&
      (answer?.result === 'cancelled' || answer?.result === 'found') &&
      (answer.intent === undefined || answer.intent === write.intent) &&
      pending.cancelIds[write.intent] === write.requestId &&
      serverLatest?.intent === write.intent &&
      blocking(serverLatest)
    ) {
      const refresh = async () => {
        if (!live() || unresolved.get(key) !== pending || pending.cancel !== null ||
            pending.cancelIds[write.intent] !== write.requestId || serverLatest?.intent !== write.intent) return;
        originChecked = false;
        const exact = await readStatus(write.intent);
        if (!live() || pending.cancel !== null || (unresolved.has(key) && unresolved.get(key) !== pending)) return;
        if (exact?.result === 'found') serverLatest = exact;
        if (!(await refreshOrigin({ exact: exact?.result === 'found' ? exact : null })) && live()) {
          draftState.error = CHECK_AGAIN;
        } else if (live()) {
          draftState.error = '';
        }
      };
      if (busy) recheck = true;
      else await act(refresh)();
    }
  }

  async function save() {
    const choice = select();
    if (!choice || !smsWordsFit(draftState.words)) return null;
    const input = draftInput(source, choice, draftState.words, draftState.saved);
    const answer = await run('text_draft_save', { ...input, request_id: crypto.randomUUID() });
    if (!live()) return null;
    draftState.error = answer.description ?? '';
    if (answer.result !== 'saved') return null;
    draftState.saved = answer;
    return { id: answer.id, version: answer.version, digest: answer.digest };
  }

  choices.forEach((choice, index) => {
    const option = node('option', [choice.name, choice.to, choice.lineName].filter(Boolean).join(' · '));
    option.value = String(index);
    recipient.append(option);
  });
  recipient.value = draftState.recipient;
  words.value = draftState.words;
  body.append(recipient, words, review, notice, controls, status, error, proposals);
  shell.append(body);
  words.addEventListener('input', fieldChanged);
  recipient.addEventListener('change', fieldChanged);
  const saveButton = button(controls, 'Save draft', save);
  const reviewButton = button(controls, 'Review text', async () => {
    const { revision, words: text } = draftState;
    const choice = select();
    const exact = await save();
    if (!live() || !exact || revision !== draftState.revision) return;
    draftState.review = { ...exact, confirm: true };
    review.textContent = `Send to ${choice.to} from ${choice.lineName}: ${text}`;
  });
  const sendButton = button(controls, 'Confirm and queue', async () => {
    const input = draftState.review;
    if (input && live() && !busy && !submissionBlocked()) {
      await submit('text_send', { ...input, request_id: crypto.randomUUID() }, input.id);
    }
  }, true);
  const discardButton = button(controls, 'Discard draft', async () => {
    if (draftState.saved === null) return;
    const { id, version, digest } = draftState.saved;
    const revision = draftState.revision;
    const answer = await run('text_draft_discard', { id, version, digest, request_id: crypto.randomUUID() });
    if (!live()) return;
    draftState.error = answer.description ?? '';
    if (answer.result === 'cancelled') {
      draftState.saved = null;
      if (revision === draftState.revision) draftState.words = words.value = '';
      clearReview();
    }
  });
  const checkButton = button(controls, 'Check send status', () => reconcile(true));
  const cancelButton = button(controls, 'Cancel queued text', async () => {
    if (!live() || busy || pending.cancel !== null || serverLatest?.can_cancel !== true) return;
    const { intent } = serverLatest;
    const request_id = Object.hasOwn(pending.cancelIds, intent)
      ? pending.cancelIds[intent]
      : (pending.cancelIds[intent] = crypto.randomUUID());
    await submit('text_send_cancel', { intent, request_id }, intent);
  }, true);
  const originalButton = button(controls, 'Open original', async () => {
    if (!serverLatest) return;
    const { intent } = serverLatest;
    const answer = await run('text_send_origin', { intent });
    if (!live()) return;
    if (answer.result === 'found' && answer.key === key && answer.intent === intent && answer.origin) {
      openOriginal({ ...answer.origin, line: answer.source_line });
    } else {
      draftState.error = answer.description ?? CHECK_AGAIN;
    }
  });

  let proposalSend = null;
  async function readProposal(action) {
    const answer = await run('text_action_get', { action });
    if (!live()) return;
    if (answer.result !== 'action' || answer.action?.id !== action) {
      draftState.error = answer.description ?? CHECK_AGAIN;
      return;
    }
    const picked = answer.action;
    draftState.proposal = picked;
    proposals.replaceChildren(node('p', smsProposalWords(picked, choices.find(({ line }) => line === picked.line)?.lineName)));
    if (picked.key !== key) {
      if (picked.origin) button(proposals, 'Open proposal original', () => openOriginal({ ...picked.origin, line: picked.source_line }));
      return;
    }
    const exact = { action, version: picked.version, digest: picked.digest };
    proposalSend = button(proposals, 'Approve and queue', async () => {
      if (draftState.proposal === picked && live() && !busy && !submissionBlocked()) {
        await submit('text_action_decide', { ...exact, decision: 'approve', request_id: crypto.randomUUID() }, action);
      }
    }, true);
    button(proposals, 'Deny', async () => {
      const denied = await run('text_action_decide', { ...exact, decision: 'deny', request_id: crypto.randomUUID() });
      if (!live()) return;
      draftState.error = denied.description ?? CHECK_AGAIN;
      if (denied.result === 'denied') {
        draftState.proposal = null;
        proposals.replaceChildren();
      }
    });
  }

  button(controls, 'Review proposed texts', async () => {
    const list = await run('text_action_list');
    if (!live()) return;
    proposals.replaceChildren();
    draftState.proposal = proposalSend = null;
    if (list.result !== 'listed') {
      draftState.error = list.description ?? CHECK_AGAIN;
      return;
    }
    drawSmsProposalList(proposals, list.actions, button, readProposal);
  });
  button(controls, 'Close', () => { destroy(); onClose(); }, true);

  function submissionBlocked() {
    return blocking(serverLatest) || !originChecked || hasPending();
  }

  function sync() {
    const ready = Boolean(select()) && smsWordsFit(draftState.words);
    saveButton.disabled = reviewButton.disabled = busy || !ready;
    discardButton.disabled = busy || draftState.saved === null;
    review.hidden = sendButton.hidden = draftState.review === null;
    sendButton.disabled = busy || submissionBlocked();
    if (proposalSend !== null) proposalSend.disabled = sendButton.disabled;
    status.hidden = serverLatest === null;
    status.textContent = serverLatest === null ? '' : statusWords(serverLatest);
    notice.hidden = !blocking(serverLatest) && pending.approval === null;
    notice.textContent = notice.hidden ? '' : BLOCKED;
    error.hidden = draftState.error === '';
    error.textContent = draftState.error;
    checkButton.hidden = serverLatest === null && !hasPending() && originChecked;
    cancelButton.hidden = serverLatest?.can_cancel !== true;
    originalButton.hidden = serverLatest === null;
    checkButton.disabled = originalButton.disabled = busy;
    cancelButton.disabled = busy || pending.cancel !== null;
  }

  function destroy() {
    active = false;
    draftState.saved = draftState.review = draftState.proposal = proposalSend = serverLatest = null;
    draftState.words = words.value = '';
    review.textContent = '';
    proposals.replaceChildren();
    slot.replaceChildren();
  }

  slot.replaceChildren(shell);
  sync();
  const ready = act(async () => {
    if (hasPending()) await reconcile();
    else if (!(await refreshOrigin({ initial: draft })) && live()) draftState.error = CHECK_AGAIN;
  })();
  return {
    ready,
    destroy,
    focus: () => words.focus(),
    conceal: () => slot.replaceChildren(),
    reveal: () => {
      if (!live()) return;
      slot.replaceChildren(shell);
      if (busy) recheck = true;
      else void act(reconcile)();
    },
  };
}
