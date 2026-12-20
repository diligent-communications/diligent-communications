// Gmail holds every draft. Only IDs and fixed result information go back to
// the door for a save, which keeps its answer and records the change.
import { Buffer } from 'node:buffer';
import type { Answer, Call, Operation, Outcome, Work, Write } from '../../../contracts/operation.ts';
import { REFERENCE_LEVEL_DESCRIPTION, referenceRefusal } from '../../connections/src/connections.ts';
import type { Connections } from '../../connections/src/connections.ts';
import type { MailAnswer } from '../../connections/src/google.ts';
import { stillTrue } from '../../store/src/store.ts';
import type { Store } from '../../store/src/store.ts';
import { confirmHold, holderOf, releaseHold, rowOf, takeHold } from './fence.ts';
import type { Row } from './fence.ts';
import { DRAFT_LIMITS, draftAddress, draftAddresses, draftRaw, editableDraftText, isHeaderText, replyAttemptDigest, replyHeaders, savedReplyHeaders } from './message.ts';
import { DRAFT_BUSY, sentReplyReceipt } from './send.ts';
import { finishPreparedReply, preparedId, preparedReply, reservePreparedReply } from './prepared.ts';
import { clearReplyRecovery, RECOVERY_UNAVAILABLE, replyRecovery } from './reply-recovery.ts';

const ACCOUNT_ID = /^[0-9a-f]{16}$/;
const MAIL_ID = /^[A-Za-z0-9_-]{1,200}$/;
const REPLY_REQUEST = /^[A-Za-z0-9._:-]{8,100}$/;
const KEPT_FINGERPRINT = Symbol.for('diligent.operations.keptFingerprint');
const KEPT_REPLAY = Symbol.for('diligent.operations.keptReplay');
const REPLY_DRAFT_SCAN_LIMIT = 20;
const account = { kind: 'text', required: true, max: 64, meaning: 'The mailbox ID, as account_list gives it.' } as const;
const draft = { kind: 'text', required: false, max: 200, meaning: 'The draft ID, as draft_save gives it.' } as const;
const addressList = { kind: 'text', required: false, min: 0, max: 25_600, meaning: 'Bare mail addresses separated by commas.' } as const;
const kinds = ['new', 'reply', 'reply_all', 'forward'] as const;
const replyProofFields = {
  thread: { kind: 'text', required: false, max: 200, meaning: 'The expected conversation of the reply.' },
  parent: { kind: 'text', required: false, max: 200, meaning: 'The expected original email of the reply.' },
  reply_attempt: { kind: 'text', required: false, max: 100, meaning: 'The guarded first save request to verify in the draft.' },
} as const;
const inspectReply = { kind: 'choice', required: false, choices: ['check'], meaning: 'Read the exact kept answer without writing to Gmail.' } as const;

const common = {
  gone: 'Gmail no longer has the draft or the message being replied to.',
  needs_wider_permission: 'The mailbox was signed in only to read its mail. The draft needs a mailbox signed in to organise mail.',
  unknown_account: 'No mailbox has the ID given.',
  disconnected: 'The mailbox is disconnected.',
  needs_sign_in: 'Google rejected the mailbox sign-in.',
  setup_refused: 'Google refused the mailbox set-up.',
  unreadable: 'The install could not open the mailbox sign-in.',
  not_reachable: 'A usable answer from Gmail was not available for the draft.',
  refused_address: 'The address was refused by the Google client.',
  rate_limited: 'Gmail asked for a wait before more requests.',
  domain_policy: 'The administrator of the mailbox does not let this app reach Gmail.',
  too_long: 'The draft is over the size or recipient limit.',
} as const;
// A draft Gmail was asked to send is left as it is until what came of the
// send is known: a check looks at that draft.
const send_open = 'Gmail was asked to send this draft, and whether it did is not known. The draft was left as it is.';
// A draft is sent once, ever. One whose send has closed, as sent, refused or
// withdrawn, is never sent again, so a save of it would be a draft that
// cannot go.
const send_closed = 'A send of this draft was already asked for and has closed. Diligent sends a draft once, so this draft will not be sent. The draft was left as it is.';

const saveResults = {
  saved: 'Gmail saved a draft. joined says whether Gmail named the requested conversation.',
  draft_changed: 'The draft in Gmail has a different version.',
  draft_read_only: 'Diligent cannot replace this draft without losing its original content.',
  refused: 'Gmail refused the draft or the reply headers could not be used.',
  send_open,
  send_closed,
  draft_busy: DRAFT_BUSY,
  prepared_unavailable: 'This prepared reply is no longer waiting here.',
  prepared_preflight_failed: 'This attempt could not reach the prepared reply’s draft creation step.',
  prepared_create_unknown: 'Gmail may have saved this draft. Check Drafts before writing another one.',
  ...common,
} as const;

const getResults = {
  draft: 'The draft in Gmail, with its version, plain text, can_send and can_edit.',
  draft_parent_changed: 'The saved draft no longer replies to the selected email.',
  draft_attempt_unproven: 'This draft cannot be verified as the result of this save.',
  reference_level: REFERENCE_LEVEL_DESCRIPTION,
  ...common,
} as const;
const { too_long: _size, ...discardFailures } = common;
const discardResults = {
  discarded: 'Gmail permanently discarded the unsent draft.', send_open, send_closed, draft_busy: DRAFT_BUSY,
  draft_changed: saveResults.draft_changed, draft_read_only: saveResults.draft_read_only,
  draft_parent_changed: getResults.draft_parent_changed, draft_attempt_unproven: getResults.draft_attempt_unproven,
  ...discardFailures,
} as const;

// Results answered only before a hold is taken and with no Gmail write in this
// run, beside `draft_busy`. `not_reachable`, `refused_address` and the reply-
// parent results are left out because the same names can follow a Gmail write,
// and those must stay kept.
const preHoldUnkept = [
  'draft_busy',
  'needs_wider_permission', 'unknown_account', 'disconnected',
  'needs_sign_in', 'setup_refused', 'unreadable',
] as const;

export const draftOperations: readonly Operation[] = [
  {
    name: 'draft_save', part: 'effects', level: 'you', changes: true, request_id: true,
    meaning: 'Save an unsent draft in Gmail. For a replacement, provide the draft and the version last read.',
    input: {
      account,
      draft,
      prepared: { ...preparedId, required: false, meaning: 'The prepared reply being saved for the first time. Omit on ordinary saves and replacements.' },
      version: { kind: 'text', required: false, max: 200, meaning: 'The version last read for that draft.' },
      kind: { kind: 'choice', required: true, choices: kinds, meaning: 'What is being drafted.' },
      thread: { kind: 'text', required: false, max: 200, meaning: 'The conversation of an explicit reply parent. Omit along with message to keep a replacement draft in its conversation.' },
      message: { kind: 'text', required: false, max: 200, meaning: 'The message to reply to. Omit on a replacement to keep the draft’s own reply headers.' },
      to: { ...addressList, required: true },
      cc: addressList,
      bcc: { ...addressList, meaning: 'Reserved. Bcc is off.' },
      guard_reply: { kind: 'choice', required: false, choices: ['guard'], meaning: 'Reserve a first Reply request before asking Gmail to create it.' },
      inspect_reply: { ...inspectReply, choices: ['check', 'recover'], meaning: 'Read the exact kept answer. The owner may recover an unanswered replacement reply with provider readback.' },
      subject: { kind: 'text', required: false, min: 0, max: DRAFT_LIMITS.subject, meaning: 'The subject to save. A new reply uses its parent subject. A replacement without a parent or subject keeps the draft’s subject.' },
      text: { kind: 'text', required: true, lines: 'many', keep_space: true, min: 0, max: 65_536, meaning: 'The draft text, up to 40,000 UTF-8 bytes.' },
    },
    results: saveResults,
    // An advisory wait is for this response. The kept answer holds the fixed
    // result and, on success, the Gmail identifiers and join result.
    shown_once: ['wait_seconds'],
    not_kept: [...preHoldUnkept, 'prepared_unavailable', 'prepared_preflight_failed', 'prepared_create_unknown'],
  },
  {
    name: 'draft_get', part: 'effects', level: 'prepare', changes: false, request_id: false, bookkeeping: true,
    meaning: 'Read an unsent draft and its current version from Gmail.',
    input: {
      account, draft: { ...draft, required: true },
      ...replyProofFields,
    },
    results: getResults,
  },
  {
    name: 'draft_discard', part: 'effects', level: 'you', changes: true, request_id: true,
    meaning: 'Permanently discard one unsent draft in Gmail.',
    input: {
      account, draft: { ...draft, required: true }, ...replyProofFields,
      version: { kind: 'text', required: false, max: 200, meaning: 'The verified ordinary reply version or the version in a prior discard receipt.' },
      ordinary_reply: { kind: 'choice', required: false, choices: ['confirm'], meaning: 'Confirms discard from the ordinary reply editor.' },
      inspect_reply: inspectReply,
    },
    results: discardResults,
    shown_once: ['wait_seconds'],
    not_kept: preHoldUnkept,
  },
];

type Result = keyof typeof saveResults | keyof typeof getResults | keyof typeof discardResults;
const descriptions = { ...saveResults, ...getResults, ...discardResults };

function says(result: Result, fields: Record<string, unknown> = {}, on?: string): Outcome {
  return { answer: { ...fields, result, description: descriptions[result] }, ...(on === undefined ? {} : { on }) };
}

function invalid(field: string, rule: string): Outcome {
  return { answer: { result: 'invalid_input', description: `\`${field}\` ${rule}.` } };
}

function draftContent(input: Record<string, unknown>) {
  const to = draftAddresses(String(input.to));
  const cc = draftAddresses(String(input.cc ?? ''));
  if (to === null) return invalid('to', 'must contain bare ASCII mail addresses');
  if (cc === null) return invalid('cc', 'must contain bare ASCII mail addresses');
  if (input.bcc !== undefined && input.bcc !== '') return invalid('bcc', 'is off');
  const text = String(input.text);
  if (to.length + cc.length > DRAFT_LIMITS.recipients || Buffer.byteLength(text) > DRAFT_LIMITS.text) return says('too_long');
  const subject = input.subject === undefined ? undefined : String(input.subject);
  if (subject !== undefined && !isHeaderText(subject)) return invalid('subject', 'must be on one line without control characters');
  return { to, cc, text, subject };
}

function gmailFailure(reply: MailAnswer): Outcome {
  switch (reply.kind) {
    case 'gone': case 'refused_address': case 'domain_policy': return says(reply.kind);
    case 'too_large': return says('too_long');
    case 'draft_refused': return says('refused');
    case 'rate_limited': return says('rate_limited', { wait_seconds: reply.wait_seconds });
    default: return says('not_reachable');
  }
}

// The door supplies its normalized fingerprint input, including the caller.
// Inspecting an attempt uses that same fingerprint and can only read its answer.
async function draftFingerprint(_request: string, canonical: string): Promise<string> {
  const [name, who, fields] = JSON.parse(canonical) as [string, string, [string, unknown][]];
  const writeFields = fields.filter(([key]) => key !== 'inspect_reply');
  return replyAttemptDigest(writeFields.length === fields.length ? canonical : JSON.stringify([name, who, writeFields]));
}

type Mailbox = Extract<Awaited<ReturnType<Connections['openMailbox']>>, { kind: 'ready' }>['mailbox'];
type DraftWords = Extract<MailAnswer, { kind: 'draft_words' }>;

async function verifyReply(mailbox: Mailbox, found: DraftWords, thread: string, parent: string, attempt?: string, checkSubject = false): Promise<Outcome | null> {
  if (found.thread !== thread) return says('draft_parent_changed');
  if (attempt !== undefined && found.reply_attempt !== await replyAttemptDigest(attempt)) return says('draft_attempt_unproven');
  const original = await mailbox.ask({ call: 'reply_parent', id: parent });
  if (original.kind !== 'reply_parent') return gmailFailure(original);
  const headers = replyHeaders(original);
  if (headers === null || original.thread !== thread || headers.message !== savedReplyHeaders(found.in_reply_to, found.references)?.message) {
    return says('draft_parent_changed');
  }
  if (checkSubject && found.words.subject !== headers.subject) return says('draft_attempt_unproven');
  return null;
}

export function draftsWork(store: Store, connections: Connections, recoveryClock?: string): Readonly<Record<string, Work>> {
  async function recoverReply({ caller, input, authority }: Call, answer: Answer): Promise<'ok' | { answer: Answer; checks: Write[] }> {
    // The door has already matched the complete save fingerprint. Only an
    // ambiguous create after a settled send of this exact reply can advance.
    if (input.inspect_reply !== 'recover' || answer.result !== 'not_reachable' || caller.kind !== 'you' ||
        authority === undefined || input.guard_reply !== 'guard' || input.kind !== 'reply' || input.draft !== undefined ||
        input.version !== undefined || input.prepared !== undefined || input.recovery_receipt !== undefined) return 'ok';
    const account = String(input.account);
    const thread = String(input.thread);
    const parent = String(input.message);
    const request = String(input.request_id);
    if (!ACCOUNT_ID.test(account) || !MAIL_ID.test(thread) || !MAIL_ID.test(parent) || !REPLY_REQUEST.test(request)) return 'ok';
    if (await sentReplyReceipt(store, { account, thread, parent }) === undefined) return 'ok';
    const opened = await connections.openMailbox(account, 'change');
    if (opened.kind !== 'ready') return 'ok';
    const { mailbox } = opened;
    const list = await mailbox.ask({ call: 'drafts', checkComplete: true });
    if (list.kind !== 'drafts' || !list.complete) return 'ok';
    const candidates = list.drafts.filter((draft) => draft.thread === thread);
    if (candidates.length === 0 || candidates.length > REPLY_DRAFT_SCAN_LIMIT) return 'ok';
    const digest = await replyAttemptDigest(request);
    const heads = await Promise.all(candidates.map(({ id }) => mailbox.ask({ call: 'draft_get', id, format: 'metadata', reply_proof: true })));
    const matches = heads.flatMap((head, index) => {
      const candidate = candidates[index]!;
      return head.kind === 'draft_headers' && head.version === candidate.version && head.thread === thread && head.reply_proof !== undefined
        ? [head] : [];
    });
    if (matches.length !== candidates.length) return 'ok';
    const matched = matches.filter((head) => head.reply_proof?.attempt === digest);
    if (matched.length !== 1) return 'ok';
    const head = matched[0]!;
    const found = await mailbox.ask({ call: 'draft_get', id: head.id, format: 'full', editableText: editableDraftText });
    const content = draftContent(input);
    if ('answer' in content || found.kind !== 'draft_words' || found.version !== head.version || !found.words.can_edit || found.has_bcc ||
        found.words.text !== content.text || draftAddresses(found.words.to)?.join(',') !== content.to.join(',') ||
        draftAddresses(found.words.cc)?.join(',') !== content.cc.join(',') ||
        await verifyReply(mailbox, found, thread, parent, request, true) !== null) return 'ok';

    return {
      answer: says('saved', { draft: found.id, version: found.version, thread, joined: true,
        reply_origin: { account, parent }, reconciled: true }).answer,
      checks: [mailbox.stillConnected, stillTrue(
        'SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM effects_send_claims WHERE account = ? AND draft = ?)', [account, found.id])],
    };
  }

  // What a draft's row refuses a save or a discard with, or null when it
  // refuses neither. Another's hold: Diligent is busy with the draft. An open
  // claim: nothing of Diligent's changes a draft under its own send. A closed
  // claim refuses a save, and lets a discard through: no send can follow it.
  function refusedBy(row: Row | undefined, account: string, id: string, saving: boolean): Outcome | null {
    if (row === undefined) return null;
    const on = `account:${account}`;
    if (row.state === 'held') return says('draft_busy', { draft: id }, on);
    if (row.state === 'open') return says('send_open', { draft: id }, on);
    return saving ? says('send_closed', { draft: id }, on) : null;
  }
  // A write Gmail gave no usable answer to may still be on its way, so its
  // hold is kept until it lapses.
  const unanswered = (reply: MailAnswer) => reply.kind === 'not_reachable' || reply.kind === 'refused_address';
  // What came of a run's one write to Gmail, by the run's name. When the door
  // runs that run's work again after a clash, it is answered this again:
  // Gmail is not asked a second time, and a run that has asked Gmail to
  // change a draft never answers that the draft is busy.
  const asked = new Map<string, Outcome>();
  const answeredAs = (run: string | undefined, outcome: Outcome): Outcome => {
    if (run !== undefined) {
      asked.set(run, outcome);
      // Only the second pass reads this, and the door makes it at once, so
      // the oldest are dropped: nothing here grows with the install's use.
      if (asked.size > 100) asked.delete(asked.keys().next().value!);
    }
    return outcome;
  };

  return {
    draft_save: Object.assign(async ({ caller, input, now, run }: Call) => {
      // A missing answer proves nothing about an older or in-flight save.
      // draft_busy is unkept, so inspection cannot take the original receipt's place.
      if (input.inspect_reply !== undefined) return says('draft_busy');
      const before = run === undefined ? undefined : asked.get(run);
      if (before !== undefined) return before;
      const account = String(input.account);
      if (!ACCOUNT_ID.test(account)) return invalid('account', 'must be a mailbox ID');
      const id = input.draft === undefined ? null : String(input.draft);
      const prepared = input.prepared === undefined ? null : String(input.prepared);
      const guarded = input.guard_reply !== undefined;
      const request = String(input.request_id);
      const receipt = typeof input.recovery_receipt === 'string' ? input.recovery_receipt : undefined;
      const recovery = replyRecovery(store, recoveryClock);
      const recoveryUnavailable = { answer: { result: 'recovery_unavailable', description: RECOVERY_UNAVAILABLE } };
      const releaseRecovery = (remove: boolean): Write[] => receipt === undefined ? [] : [remove ? clearReplyRecovery(receipt) :
        { sql: 'UPDATE effects_reply_recovery SET replacement = NULL WHERE receipt = ? AND replacement = ?', values: [receipt, request] }];
      const finishGuard = (outcome: Outcome, releaseCopy = true): Outcome => answeredAs(run, {
        ...outcome, writes: [...(outcome.writes ?? []),
          { sql: 'DELETE FROM effects_reply_saves WHERE request_id = ?', values: [request] },
          ...(releaseCopy ? releaseRecovery(outcome.answer.result === 'saved') : [])],
      });
      if (guarded && (id !== null || prepared !== null || input.kind !== 'reply')) {
        return invalid('guard_reply', 'can be used only on the first save of an ordinary reply');
      }
      if (prepared !== null && id !== null) return invalid('prepared', 'can be used only on the first save');
      // Another run of this request can reserve a prepared reply while this
      // run reads its parent or mailbox. A preflight failure must not occupy
      // the receipt that the reserving run needs to land its answer.
      const preflightFailure = (failure: Outcome): Outcome => {
        const { result, ...details } = failure.answer;
        // Keep a definite refusal with the reservation. The usual transient
        // results can be unkept or ambiguous after a provider write.
        if (guarded) return finishGuard({
          ...failure, answer: { ...details, result: 'refused', reason: result },
        });
        if (prepared === null || preHoldUnkept.some((name) => name === result)) return failure;
        return { ...failure, answer: { ...details, result: 'prepared_preflight_failed', reason: result } };
      };
      const version = input.version === undefined ? null : String(input.version);
      if (id !== null && !MAIL_ID.test(id)) return invalid('draft', 'must be a draft ID');
      if ((id === null) !== (version === null) || (version !== null && !MAIL_ID.test(version))) {
        return invalid('version', 'must be a message ID and be given with a draft ID');
      }
      const replying = input.kind === 'reply' || input.kind === 'reply_all';
      let thread = input.thread === undefined ? null : String(input.thread);
      const message = input.message === undefined ? null : String(input.message);
      const preserveReply = id !== null && message === null;
      const needsParent = replying && !preserveReply;
      if (needsParent ? thread === null || !MAIL_ID.test(thread) : thread !== null) return invalid('thread', 'must be a conversation ID, given only with a reply parent');
      if (needsParent ? message === null || !MAIL_ID.test(message) : message !== null) return invalid('message', 'must be a message ID, given only for a reply');
      const recoveryKey = receipt !== undefined && thread !== null && message !== null ? { receipt, account, thread, parent: message } : null;
      if (receipt !== undefined && (!guarded || recoveryKey === null || caller.kind !== 'you' || !REPLY_REQUEST.test(receipt))) {
        return invalid('recovery_receipt', 'requires the owner’s exact guarded reply');
      }

      if (prepared !== null) {
        const waiting = await preparedReply(store, prepared, now);
        if (waiting === undefined || waiting.account !== account || waiting.kind !== input.kind ||
          (replying && (waiting.thread !== thread || waiting.message !== message))) return says('prepared_unavailable');
        if (waiting.attempt !== null) return says('prepared_create_unknown');
      }

      const content = preserveReply ? null : draftContent(input);
      if (content !== null && 'answer' in content) return content;
      const session = caller.kind === 'you' ? caller.session : '';
      if (recoveryKey !== null) {
        const copy = await recovery.read(session, recoveryKey);
        if (copy === undefined) return recoveryUnavailable;
        if (copy.replacement !== null) return says('draft_busy');
        if (copy.words !== '' && !String(input.text).startsWith(`${copy.words}\n\n`)) return recoveryUnavailable;
      }
      if (guarded) {
        // A reservation never lapses into permission to create again. A
        // crash after reservation can leave provider custody unresolved.
        const claimed = await store.land([
          stillTrue(`SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM effects_reply_saves WHERE request_id = ?)
            AND NOT EXISTS (SELECT 1 FROM operations_requests WHERE request_id = ?)`, [request, request]),
          ...(recoveryKey === null ? [] : [recovery.check(session, recoveryKey, null),
            { sql: 'UPDATE effects_reply_recovery SET replacement = ? WHERE receipt = ?', values: [request, receipt!] }]),
          { sql: 'INSERT INTO effects_reply_saves (request_id) VALUES (?)', values: [request] },
        ]);
        if (claimed !== 'landed') return says('draft_busy');
      }
      if (id !== null) {
        const row = await rowOf(store, account, id);
        const refusal = row?.state === 'held' ? null : refusedBy(row, account, id, true);
        if (refusal !== null) return refusal;
      }

      const opened = await connections.openMailbox(account, 'change');
      if (opened.kind !== 'ready') return preflightFailure(says(opened.kind));
      const { mailbox } = opened;
      if (!draftAddress(mailbox.address)) return preflightFailure(says('refused'));
      let raw = null;
      if (content !== null) {
        let subject = content.subject ?? '';
        let reply: ReturnType<typeof replyHeaders> = null;
        if (message !== null) {
          const parent = await mailbox.ask({ call: 'reply_parent', id: message });
          if (parent.kind !== 'reply_parent') return preflightFailure(gmailFailure(parent));
          if (parent.thread !== thread) return preflightFailure(invalid('message', 'must be in the conversation given'));
          reply = replyHeaders(parent);
          if (reply === null) return preflightFailure(says('refused'));
          subject = id === null ? reply.subject : content.subject ?? reply.subject;
        } else if (input.kind === 'forward' && !/^fwd:/i.test(subject)) {
          subject = `Fwd: ${subject}`;
        }
        const replyAttempt = guarded ? await replyAttemptDigest(request) : undefined;
        raw = await draftRaw({ ...content, from: mailbox.address, subject, reply, replyAttempt }, now);
        if (raw === null) return preflightFailure(says('refused'));
      }

      // A new draft has no row: nothing can send it yet. A save of an
      // existing draft first takes the draft's row as held, so no send of
      // Diligent's and no other save or discard runs beside it.
      const holder = id === null ? null : await holderOf('save', run);
      if (id !== null && holder !== null && !await takeHold(store, account, id, 'save', holder)) {
        return refusedBy(await rowOf(store, account, id), account, id, true) ?? says('draft_busy', { draft: id }, `account:${account}`);
      }
      let keep = false;
      try {
        // Keep this read close to the replacement. Gmail gives no conditional
        // PUT here. An edit made in Gmail between the GET and the PUT can
        // still win or be lost.
        if (id !== null) {
          const replacement = preserveReply ? draftContent(input) : content;
          if (replacement !== null && 'answer' in replacement) return replacement;
          const current = await mailbox.ask({ call: 'draft_get', id, format: 'full', editableText: editableDraftText });
          if (current.kind !== 'draft_words') return gmailFailure(current);
          if (current.version !== version) return says('draft_changed', { draft: id }, `account:${account}`);
          if (!current.words.can_edit) return says('draft_read_only', { draft: id }, `account:${account}`);
          if (preserveReply && replacement !== null) {
            thread = current.thread;
            const reply = savedReplyHeaders(current.in_reply_to, current.references);
            if (reply === null || (thread === null && (reply.message !== undefined || reply.references !== undefined))) return says('refused');
            const replyAttempt = reply.message && /^[a-f0-9]{64}$/.test(current.reply_attempt) ? current.reply_attempt : undefined;
            raw = await draftRaw({ ...replacement, from: mailbox.address, subject: replacement.subject ?? current.words.subject, reply, replyAttempt }, now);
          }
        }
        if (raw === null) return says('refused');
        if (prepared !== null) {
          const attempt = run ?? crypto.randomUUID();
          if (!await reservePreparedReply(store, prepared, account, attempt, now, mailbox.stillConnected)) {
            const waiting = await preparedReply(store, prepared, now);
            if (waiting === undefined) return says('prepared_unavailable');
            return waiting.attempt === null ? preflightFailure(says('not_reachable')) : says('prepared_create_unknown');
          }
          const saved = await mailbox.ask({ call: 'draft_create', raw, thread, prepared: true });
          if (saved.kind === 'draft_saved') {
            return answeredAs(run, {
              ...says('saved', { draft: saved.id, version: saved.version, thread: saved.thread, joined: thread !== null && saved.thread === thread }, `account:${account}`),
              writes: [finishPreparedReply(prepared, account, attempt, true)],
            });
          }
          if (saved.kind === 'draft_refused' || saved.kind === 'rate_limited' || saved.kind === 'domain_policy') {
            return answeredAs(run, { ...gmailFailure(saved), writes: [finishPreparedReply(prepared, account, attempt, false)] });
          }
          return answeredAs(run, says('prepared_create_unknown'));
        }
        if (recoveryKey !== null) {
          const allowed = await store.land([mailbox.stillConnected, recovery.check(session, recoveryKey, request)]);
          if (allowed !== 'landed') return finishGuard(recoveryUnavailable);
        } else if (!await mailbox.isStillConnected()) return preflightFailure(says('not_reachable'));
        // The hold is still this save's own, said just before Gmail is asked.
        if (id !== null && holder !== null && !await confirmHold(store, account, id, holder)) return says('draft_busy', { draft: id }, `account:${account}`);
        // Guarded creates use the same strict Gmail error proof as prepared
        // creates before offering any retry under a new request.
        const saved = await mailbox.ask(id === null ? { call: 'draft_create', raw, thread, ...(guarded ? { prepared: true } : {}) }
          : { call: 'draft_update', id, raw, thread });
        keep = unanswered(saved);
        if (saved.kind !== 'draft_saved') {
          const failure = gmailFailure(saved);
          return guarded ? finishGuard(failure, !keep) : answeredAs(run, failure);
        }
        if (saved.version === version) return answeredAs(run, says('not_reachable'));
        const joined = thread !== null && saved.thread === thread;
        const reply_origin = guarded && joined ? { account, parent: message } : undefined;
        const result = says('saved', { draft: saved.id, version: saved.version, thread: saved.thread, joined,
          ...(reply_origin === undefined ? {} : { reply_origin }) }, `account:${account}`);
        return guarded ? finishGuard(result, recoveryKey === null || joined) : answeredAs(run, result);
      } finally {
        if (id !== null && holder !== null && !keep) await releaseHold(store, account, id, holder);
      }
    }, { [KEPT_FINGERPRINT]: draftFingerprint, [KEPT_REPLAY]: recoverReply }),
    // A read: no row of a draft refuses it, whatever its state.
    async draft_get({ caller, input }) {
      const account = String(input.account);
      const id = String(input.draft);
      if (!ACCOUNT_ID.test(account)) return invalid('account', 'must be a mailbox ID');
      if (!MAIL_ID.test(id)) return invalid('draft', 'must be a draft ID');
      const thread = input.thread === undefined ? null : String(input.thread);
      const parent = input.parent === undefined ? null : String(input.parent);
      const attempt = input.reply_attempt === undefined ? undefined : String(input.reply_attempt);
      if ((thread !== null || parent !== null || attempt !== undefined) && (caller.kind !== 'you' ||
        thread === null || parent === null || !MAIL_ID.test(thread) || !MAIL_ID.test(parent) ||
        (attempt !== undefined && !REPLY_REQUEST.test(attempt)))) {
        return invalid('parent', 'needs the owner and both the conversation and original email IDs');
      }
      const refused = await referenceRefusal(store, caller, account);
      if (refused) return refused;
      const opened = await connections.openMailbox(account, 'change');
      if (opened.kind !== 'ready') return says(opened.kind);
      const found = await opened.mailbox.ask({
        call: 'draft_get', id, format: 'full', editableText: editableDraftText,
        bcc: caller.kind === 'agent' ? 'presence' : undefined,
      });
      if (found.kind !== 'draft_words') return gmailFailure(found);
      if (thread !== null && parent !== null) {
        const failed = await verifyReply(opened.mailbox, found, thread, parent, attempt);
        if (failed !== null) return failed;
        if (!await opened.mailbox.isStillConnected()) return says('not_reachable');
      }
      const { bcc: _bcc, ...words } = found.words;
      const shown = caller.kind === 'agent' ? { ...words, has_bcc: found.has_bcc } : found.words;
      return says('draft', { draft: found.id, version: found.version, thread: found.thread, ...shown });
    },
    draft_discard: Object.assign(async ({ input, run }: Call) => {
      if (input.inspect_reply !== undefined) return says('draft_busy');
      const ordinaryReply = input.ordinary_reply === 'confirm';
      if (input.reply_attempt !== undefined || (!ordinaryReply && [input.version, input.thread, input.parent].some((field) => field !== undefined))) {
        return invalid('version', 'cannot be used to discard a draft in reply recovery');
      }
      const before = run === undefined ? undefined : asked.get(run);
      if (before !== undefined) return before;
      const account = String(input.account);
      const id = String(input.draft);
      if (!ACCOUNT_ID.test(account)) return invalid('account', 'must be a mailbox ID');
      if (!MAIL_ID.test(id)) return invalid('draft', 'must be a draft ID');
      const version = String(input.version ?? '');
      const thread = String(input.thread ?? '');
      const parent = String(input.parent ?? '');
      if (ordinaryReply && ![version, thread, parent].every((field) => MAIL_ID.test(field))) {
        return invalid('version', 'needs the version, conversation and original email IDs of the reply');
      }
      // A draft whose send is open is withdrawn with `send_withdraw`, never
      // discarded. A closed send leaves ordinary discard available.
      const row = await rowOf(store, account, id);
      if (row?.state === 'open') return says('send_open', { draft: id }, `account:${account}`);
      if (ordinaryReply && row !== undefined && row.state !== 'held') return says('send_closed', { draft: id }, `account:${account}`);
      const opened = await connections.openMailbox(account, 'change');
      if (opened.kind !== 'ready') return says(opened.kind);
      let holder: string | null = null;
      if (row === undefined || row.state === 'held') {
        const mine = await holderOf('discard', run);
        if (await takeHold(store, account, id, 'discard', mine)) {
          holder = mine;
        } else {
          // Another's hold, or a claim opened meanwhile, refuses. A claim
          // that has closed meanwhile lets an ordinary discard through.
          const met = await rowOf(store, account, id);
          const refusal = met === undefined ? says('draft_busy', { draft: id }, `account:${account}`) : refusedBy(met, account, id, ordinaryReply);
          if (refusal !== null) return refusal;
        }
      }
      let keep = false;
      try {
        if (ordinaryReply) {
          const found = await opened.mailbox.ask({ call: 'draft_get', id, format: 'full', editableText: editableDraftText });
          if (found.kind !== 'draft_words') return gmailFailure(found);
          if (found.version !== version) return says('draft_changed', { draft: id }, `account:${account}`);
          const failed = await verifyReply(opened.mailbox, found, thread, parent);
          if (failed !== null) return failed;
          if (!found.words.can_edit || found.has_bcc) return says('draft_read_only', { draft: id }, `account:${account}`);
        }
        if (!await opened.mailbox.isStillConnected()) return says('not_reachable');
        if (holder !== null && !await confirmHold(store, account, id, holder)) return says('draft_busy', { draft: id }, `account:${account}`);
        const discarded = await opened.mailbox.ask({ call: 'draft_delete', id });
        keep = unanswered(discarded);
        if (discarded.kind !== 'draft_deleted') return answeredAs(run, gmailFailure(discarded));
        return answeredAs(run, says('discarded', { draft: id, ...(ordinaryReply ? { version } : {}) }, `account:${account}`));
      } finally {
        if (holder !== null && !keep) await releaseHold(store, account, id, holder);
      }
    }, { [KEPT_FINGERPRINT]: draftFingerprint }),
  };
}
