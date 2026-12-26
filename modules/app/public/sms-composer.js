import { draftInput, smsWordsFit, SMS_UNKNOWN } from './sms-drafts.js';

function node(tag, words, type) {
  const element = document.createElement(tag);
  if (words) element.textContent = words;
  if (type) element.setAttribute('type', type);
  return element;
}

export function mountSmsComposer(slot, { source, preview, draft, isCurrent, canAct = () => true, call, onClose, openOriginal }) {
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
  const controls = node('div');
  controls.setAttribute('class', 'sms-composer-actions');
  const proposals = node('div');
  const review = node('p');
  review.setAttribute('class', 'sms-composer-words');
  let current = true;
  let busy = false;
  let saved = draft?.result === 'found' ? draft : null;
  let approved = draft?.latest ?? null;
  let reviewed = null;
  const choices = preview.choices ?? [];

  const live = () => current && isCurrent();
  const run = (operation, input = {}) => call(operation, input);
  const act = (handler) => async () => {
    if (!live() || !canAct() || busy) return;
    busy = true;
    try {
      await handler();
    } catch {
      if (live()) status.textContent = 'The install could not answer. Check the saved status before sending again.';
    } finally {
      busy = false;
    }
  };
  const button = (where, text, handler) => {
    const item = node('button', text, 'button');
    item.setAttribute('class', 'button button-quiet');
    item.addEventListener('click', act(handler));
    where.append(item);
    return item;
  };
  const description = (answer) => answer.state === 'unknown' ? SMS_UNKNOWN : ({
      queued: 'Waiting for the paired phone.', sent: 'The phone reported submission.', not_sent: 'The phone did not submit the text.',
      expired: 'The pickup window ended.', revoked: 'The approval was revoked.', cancelled: 'The queued text was cancelled.',
  }[answer.state] ?? answer.description);
  const tell = (answer) => {
    if (live()) status.textContent = description(answer);
  };
  const showApproval = (answer, clearWords) => {
    approved = { intent: answer.intent, attempt: answer.attempt };
    saved = null;
    reviewed = null;
    if (clearWords) words.value = '';
    review.textContent = '';
    tell(answer);
    sync();
  };
  const fieldChanged = () => {
    reviewed = null;
    review.textContent = '';
    sync();
  };
  const selection = () => recipient.value === '' ? undefined : choices[Number(recipient.value)];
  const save = async () => {
    if (!selection() || !smsWordsFit(words.value)) return null;
    const input = draftInput(source, selection(), words.value, saved);
    const answer = await run('text_draft_save', { ...input, request_id: crypto.randomUUID() });
    if (!live()) return null;
    tell(answer);
    if (answer.result !== 'saved') return null;
    saved = answer;
    return { id: answer.id, version: answer.version, digest: answer.digest };
  };

  choices.forEach((choice, index) => {
    const option = node('option', [choice.name, choice.to, choice.lineName].filter(Boolean).join(' · '));
    option.value = String(index);
    recipient.append(option);
  });
  recipient.value = choices.length === 0 ? '' : '0';
  if (saved) {
    words.value = saved.draft.text;
    const index = choices.findIndex((choice) => choice.to === saved.draft.to && choice.line === saved.draft.line &&
      choice.phone === saved.draft.phone && choice.revision === saved.draft.revision);
    recipient.value = index < 0 ? '' : String(index);
    if (index < 0) status.textContent = 'The saved recipient or sending line changed. Review the current choices.';
  }
  body.append(recipient, words, review, controls, status, proposals);
  shell.append(body);
  words.addEventListener('input', fieldChanged);
  recipient.addEventListener('change', fieldChanged);
  const saveButton = button(controls, 'Save draft', async () => { await save(); sync(); });
  const reviewButton = button(controls, 'Review text', async () => {
    const text = words.value;
    const choice = selection();
    const exact = await save();
    if (!live() || !exact || words.value !== text || selection() !== choice) return;
    reviewed = { input: { ...exact, confirm: true, request_id: crypto.randomUUID() }, text };
    review.textContent = `Send to ${choice.to} from ${choice.lineName}: ${text}`;
    sync();
  });
  const sendButton = button(controls, 'Confirm and queue', async () => {
    if (!reviewed) return;
    const confirming = reviewed;
    const answer = await run('text_send', confirming.input);
    if (!live()) return;
    if (answer.result === 'accepted') showApproval(answer, reviewed === confirming);
    else if (reviewed === confirming) tell(answer);
  });
  const discardButton = button(controls, 'Discard draft', async () => {
    if (!saved) return;
    const { id, version, digest } = saved;
    const answer = await run('text_draft_discard', { id, version, digest, request_id: crypto.randomUUID() });
    tell(answer);
    if (live() && answer.result === 'cancelled') {
      saved = null;
      words.value = '';
      fieldChanged();
    }
  });
  const queuedControls = (where, currentApproval, update, proposal = false) => [
    button(where, proposal ? 'Check proposal send status' : 'Check send status', async () => {
      const approval = currentApproval();
      if (approval) update(await run('text_send_status', { intent: approval.intent }));
    }),
    button(where, proposal ? 'Cancel queued proposal' : 'Cancel queued text', async () => {
      const approval = currentApproval();
      if (approval) update(await run('text_send_cancel', { intent: approval.intent, request_id: crypto.randomUUID() }));
    }),
    button(where, proposal ? 'Open proposal original' : 'Open original', async () => {
      const approval = currentApproval();
      if (!approval) return;
      const answer = await run('text_send_origin', { intent: approval.intent });
      if (live() && answer.result === 'found') openOriginal({ ...answer.origin, line: answer.source_line });
      else update(answer);
    }),
  ];
  const personalControls = queuedControls(controls, () => approved, tell);
  button(controls, 'Review proposed texts', async () => {
    const list = await run('text_action_list');
    if (!live()) return;
    proposals.replaceChildren();
    if (list.result !== 'listed') return tell(list);
    if (list.actions.length === 0) return proposals.append(node('p', 'No proposed texts are waiting.'));
    for (const item of list.actions) {
      button(proposals, `Review text from ${item.made_by_name}`, async () => {
        const answer = await run('text_action_get', { action: item.action });
        if (!live() || answer.result !== 'action') return tell(answer);
        const { id, version, digest, text, to, line, lineName } = answer.action;
        const label = lineName ?? choices.find((choice) => choice.line === line)?.lineName ?? 'selected line';
        proposals.replaceChildren(node('p', `From ${label} to ${to}: ${text}`));
        for (const [decision, label] of [['approve', 'Approve and queue'], ['deny', 'Deny']]) {
          const request_id = crypto.randomUUID();
          button(proposals, label, async () => {
            const decided = await run('text_action_decide', { action: id, version, digest, decision, request_id });
            if (!live()) return;
            const update = node('p', description(decided));
            update.setAttribute('role', 'status');
            if (['approved', 'denied'].includes(decided.result)) proposals.replaceChildren(update);
            else proposals.append(update);
            if (decided.result === 'approved') queuedControls(proposals, () => decided, (answer) => {
              if (live()) update.textContent = description(answer);
            }, true);
          });
        }
      });
    }
  });
  button(controls, 'Close', () => { destroy(); onClose(); });
  function sync() {
    const ready = Boolean(selection()) && smsWordsFit(words.value);
    saveButton.disabled = !ready;
    reviewButton.disabled = !ready;
    discardButton.disabled = saved === null;
    review.hidden = sendButton.hidden = reviewed === null;
    personalControls.forEach((item) => { item.hidden = approved === null; });
  }
  function destroy() {
    current = false;
    saved = approved = reviewed = null;
    words.value = '';
    review.textContent = '';
    proposals.replaceChildren();
    slot.replaceChildren();
  }
  slot.replaceChildren(shell);
  sync();
  return {
    destroy,
    focus: () => words.focus(),
    conceal: () => slot.replaceChildren(),
    reveal: () => { if (live()) slot.replaceChildren(shell); },
  };
}
