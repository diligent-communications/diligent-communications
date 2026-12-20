// The one place mail leaves from. An Act agent submits an eligible copy under
// its mailbox policy. The owner can send the draft itself.
//
// A draft is sent at most once, ever: one row for a mailbox and a draft, and
// no state of it allows a second send request, by this request or any other.
// The order of one send, which the contract gives with its reasons:
//   1. read the row: any claim answers from the row alone, and nothing more;
//   2. take the row as held, in one statement (`fence.ts`);
//   3. read the draft from Gmail, inside the hold;
//   4. turn the hold into the open claim, in one statement that takes nothing
//      unless the hold is still this run's own;
//   5. ask Gmail to send, at once, with nothing between 4 and 5;
//   6. write what came of it, at once, in a landing of its own.
// A claim closes on evidence only: Gmail's answer to its one request, a mail
// in Sent with its Message-ID, or the owner's withdrawal confirmed by Gmail.
// No clock is read for a claim. Nothing here retries a send, and nothing but
// `mail_send` asks for one.
import type { Operation, Outcome, Work, Write } from '../../../contracts/operation.ts';
import { REFERENCE_LEVEL_DESCRIPTION, referenceRefusal } from '../../connections/src/connections.ts';
import type { Connections, Mailbox } from '../../connections/src/connections.ts';
import type { Listed, MailAnswer } from '../../connections/src/google.ts';
import type { Store } from '../../store/src/store.ts';
import { activityWrite } from '../../store/src/activity.ts';
import { stillTrue } from '../../store/src/store.ts';
import { agentMailGrant } from './agent-mail.ts';
import { cancelFence, holderOf, releaseHold, rowOf, takeHold } from './fence.ts';
import type { Reason, Row } from './fence.ts';
import { editableDraftText, replyAttemptDigest, replyHeaders, savedReplyHeaders } from './message.ts';
import { replyRecovery } from './reply-recovery.ts';

// The most open claims one listing gives.
export const LISTED_CLAIMS = 100;

const ACCOUNT_ID = /^[0-9a-f]{16}$/;
const MAIL_ID = /^[A-Za-z0-9_-]{1,200}$/;
const account = { kind: 'text', required: true, max: 64, meaning: 'The mailbox ID, as account_list gives it.' } as const;
const draft = { kind: 'text', required: true, max: 200, meaning: 'The draft ID, as draft_save gives it.' } as const;

// What a mailbox that could not be used answers. In `mail_send` each of these
// is found before any claim, so Gmail was not asked to send.
const mailbox = {
  needs_wider_permission: 'The mailbox was signed in only to read its mail. Sending needs a mailbox signed in to organise mail.',
  unknown_account: 'No mailbox has the ID given.',
  disconnected: 'The mailbox is disconnected.',
  needs_sign_in: 'Google rejected the mailbox sign-in.',
  setup_refused: 'Google refused the mailbox set-up.',
  unreadable: 'The install could not open the mailbox sign-in.',
  not_reachable: 'A usable answer from Gmail was not available.',
  refused_address: 'The address was refused by the Google client.',
  rate_limited: 'Gmail asked for a wait before more requests.',
  domain_policy: 'The administrator of the mailbox does not let this app reach Gmail.',
} as const;

const UNKNOWN = 'Diligent could not tell whether Gmail sent this mail.';
const NOT_AGAIN = 'It has not been sent again.';
const outcomes = {
  sent: 'Gmail took the mail. That does not say it arrived.',
  not_sent: 'Gmail refused to send this draft. It was not sent, and Diligent will not send this draft again.',
  withdrawn: 'Gmail deleted the draft, and it was not in Sent.',
  cancelled: 'Nothing was sent. Diligent will not send this draft again.',
  outcome_unknown: `${UNKNOWN} ${NOT_AGAIN}`,
  draft_gone: `${UNKNOWN} It is no longer in Drafts and was not found in Sent. ${NOT_AGAIN}`,
} as const;
const STILL_IN_DRAFTS = `${UNKNOWN} It is still in Drafts. ${NOT_AGAIN}`;
export const DRAFT_BUSY = 'Diligent is saving, discarding or sending this draft right now.';

const sendResults = {
  ...outcomes,
  draft_busy: DRAFT_BUSY,
  draft_changed: 'The draft in Gmail has a different version. Gmail was not asked to send.',
  draft_parent_changed: 'The draft could not be matched to its saved original. Gmail was not asked to send.',
  gone: 'Gmail no longer has the draft, and no send of it is recorded. Gmail was not asked to send.',
  no_recipient: 'The draft has no address in To or Cc. Gmail was not asked to send.',
  has_bcc: 'The draft names a Bcc address, and Bcc is off. Gmail was not asked to send.',
  not_own_draft: 'This draft does not carry a Gmail-form Message-ID. Gmail was not asked to send.',
  reference_level: REFERENCE_LEVEL_DESCRIPTION,
  agent_mail_disabled: 'This mailbox is unavailable for agent sends.',
  agent_mail_approval_required: 'The owner needs to approve this exact draft version.',
  agent_mail_signature_required: 'Put the current agency signature on the final line of the draft.',
  agent_mail_draft_unusable: 'This draft cannot be submitted as an exact copy from the designated mailbox.',
  agent_mail_changed: 'The authority, mailbox, policy or draft approval changed before the send was claimed.',
  ...mailbox,
} as const;

const statusResults = {
  ...outcomes,
  no_send: 'No send of that draft is recorded.',
  listed: 'The sends of this mailbox whose outcome is not known, oldest first.',
  reference_level: REFERENCE_LEVEL_DESCRIPTION,
  ...mailbox,
} as const;

const withdrawResults = {
  ...outcomes,
  no_send: 'No send of that draft is recorded, so there is nothing to withdraw.',
  copy_cannot_withdraw: 'Deleting the draft cannot withdraw a send of its copy. The Gmail draft was kept.',
  ...mailbox,
} as const;

const cancelResults = {
  cancelled: outcomes.cancelled,
  sent: outcomes.sent,
  not_sent: outcomes.not_sent,
  withdrawn: outcomes.withdrawn,
  outcome_unknown: outcomes.outcome_unknown,
  draft_busy: DRAFT_BUSY,
} as const;

export const sendOperations: readonly Operation[] = [
  {
    name: 'mail_send', part: 'effects', level: 'act', changes: true, request_id: true,
    meaning: 'Send the exact version of a Gmail draft once. An authorized agent sends a copy under the mailbox policy and keeps the Gmail draft.',
    input: { account, draft, version: { kind: 'text', required: true, max: 200, meaning: 'The version of the draft the owner saw, as draft_save or draft_get gave it.' },
      reply_attempt: { kind: 'text', required: false, max: 100, meaning: 'The exact guarded first save of this owner reply.' } },
    results: sendResults,
    // An advisory wait is for this response. The kept answer holds the
    // result, the reason and Gmail's IDs.
    shown_once: ['wait_seconds'],
    // Results that say no send was made and depend on the moment: none of
    // these nine can ever be returned once the claim is written or the send is
    // issued, and the two that can also follow a hold (`not_reachable`,
    // `refused_address`) happen before any Gmail write and let the hold go
    // first. Leaving them unkept stops a transient repeat failure from taking
    // the place of the sending run's kept answer.
    not_kept: [
      'draft_busy',
      'needs_wider_permission', 'unknown_account', 'disconnected',
      'needs_sign_in', 'setup_refused', 'unreadable', 'not_reachable', 'refused_address',
      'reference_level', 'agent_mail_disabled', 'agent_mail_approval_required', 'agent_mail_signature_required',
      'agent_mail_draft_unusable', 'agent_mail_changed',
    ],
    refusals: ['reference_level', 'agent_mail_disabled', 'agent_mail_approval_required', 'agent_mail_signature_required',
      'agent_mail_draft_unusable', 'agent_mail_changed'],
  },
  {
    name: 'send_status', part: 'effects', level: 'read', changes: false, request_id: false, bookkeeping: true,
    meaning: 'What came of a send, read from Gmail. It never sends. With no draft, the sends of the mailbox whose outcome is not known.',
    input: { account, draft: { ...draft, required: false } },
    results: statusResults,
  },
  {
    name: 'send_withdraw', part: 'effects', level: 'you', changes: true, request_id: true,
    meaning: 'Withdraw an uncertain draft send by deleting that draft. An uncertain send of a copy cannot be withdrawn by deleting the draft.',
    input: { account, draft },
    results: withdrawResults,
    shown_once: ['wait_seconds'],
  },
  {
    name: 'send_cancel', part: 'effects', level: 'you', changes: true, request_id: true,
    meaning: 'Cancel an unanswered send before it has a claim. If it has a claim, answer from the record. Gmail is never asked.',
    input: { account, draft },
    results: cancelResults,
  },
];

type Result = keyof typeof sendResults | keyof typeof statusResults | keyof typeof withdrawResults;
const descriptions = { ...sendResults, ...statusResults, ...withdrawResults };

function says(result: Result, fields: Record<string, unknown> = {}, on?: string): Outcome {
  return { answer: { ...fields, result, description: descriptions[result] }, ...(on === undefined ? {} : { on }) };
}

function invalid(field: string, rule: string): Outcome {
  return { answer: { result: 'invalid_input', description: `\`${field}\` ${rule}.` } };
}

function onAccount(id: string): string {
  return `account:${id}`;
}

// What a claim says, from its row alone. An open claim is not known.
function fromRow(row: Row, wait?: number | null): Outcome {
  const on = onAccount(row.account);
  const keptDraft = row.transport === 'copy' ? { gmail_draft_kept: true } : {};
  switch (row.state) {
    case 'sent': return says('sent', { draft: row.draft, message: row.sent_message, thread: row.sent_thread, ...keptDraft }, on);
    case 'not_sent': return says('not_sent', { draft: row.draft, reason: row.reason ?? 'refused', ...(wait === undefined ? {} : { wait_seconds: wait }) }, on);
    case 'withdrawn': return says('withdrawn', { draft: row.draft }, on);
    case 'cancelled': return says('cancelled', { draft: row.draft }, on);
    default: return says('outcome_unknown', { draft: row.draft, ...keptDraft }, on);
  }
}

// What Gmail's answer to a read or a delete means for the caller, when it is
// not what was asked for.
function gmailFailure(reply: MailAnswer): Outcome {
  switch (reply.kind) {
    case 'refused_address': case 'domain_policy': return says(reply.kind);
    case 'rate_limited': return says('rate_limited', { wait_seconds: reply.wait_seconds });
    default: return says('not_reachable');
  }
}

// What one search of Sent proves about a claim's Message-ID. Only a whole
// result is evidence: exactly one mail, or none. A page Gmail says has more
// to come, and more than one match, prove nothing.
type Found = { failed: MailAnswer } | { proof: 'one'; mail: Listed } | { proof: 'none' } | { proof: 'nothing' };

export async function sentReplyReceipt(store: Store, { account, thread, parent }: { account: string; thread: string; parent: string }): Promise<string | undefined> {
  const [sent] = await store.rows<{ request_id: string }>(`SELECT request_id FROM effects_send_claims
    WHERE account = ? AND reply_parent = ? AND sent_thread = ? AND state = 'sent'
      AND sent_message IS NOT NULL ORDER BY closed_at DESC, request_id DESC LIMIT 1`, account, parent, thread);
  return sent?.request_id;
}

export function sendWork(store: Store, connections: Connections, seeSentMessageId?: (agrees: boolean) => void, recoveryClock?: string): Readonly<Record<string, Work>> {
  // What the row says now, for a request whose own write of it did not land
  // because another wrote first.
  async function asItStands(accountId: string, draftId: string): Promise<Outcome> {
    const now = await rowOf(store, accountId, draftId);
    return now === undefined || now.state === 'held' ? says('outcome_unknown', { draft: draftId }, onAccount(accountId)) : fromRow(now);
  }

  // Searches Sent once for a claim's Message-ID, and says what that proves.
  async function inSent(box: Mailbox, row: Row): Promise<Found> {
    const found = await box.ask({ call: 'sent_find', message_id: row.message_id ?? '' });
    if (found.kind !== 'sent_found') return { failed: found };
    if (found.more || found.messages.length > 1) return { proof: 'nothing' };
    return found.messages.length === 1 ? { proof: 'one', mail: found.messages[0]! } : { proof: 'none' };
  }

  // A mail in Sent with the claim's Message-ID is proof of a send, and stands
  // over every other state. Nothing stands over it.
  async function closeSent(row: Row, mail: { id: string; thread: string | null }): Promise<Outcome> {
    await store.landOne({
      sql: "UPDATE effects_send_claims SET state = 'sent', reason = NULL, closed_at = ?, sent_message = ?, sent_thread = ? WHERE account = ? AND draft = ? AND state IN ('open', 'not_sent', 'withdrawn') RETURNING draft",
      values: [new Date().toISOString(), mail.id, mail.thread, row.account, row.draft],
    });
    return asItStands(row.account, row.draft);
  }

  // A refusal closes an open claim as not sent whether or not a withdrawal
  // has started. A withdrawal closes as withdrawn only over `open` or
  // `not_sent`, and only once its own mark is set and Gmail's confirmation
  // of the delete is on the row. `sent` is a different statement and still
  // stands over every other state. A row already `sent` is not written.
  async function closeUnsent(row: Row, to: 'not_sent' | 'withdrawn', reason: Reason | null, wait?: number | null): Promise<Outcome> {
    const open = to === 'not_sent'
      ? "state = 'open'"
      : "state IN ('open', 'not_sent') AND withdrawing_at IS NOT NULL AND deleted_at IS NOT NULL";
    const shut = await store.landOne<{ draft: string }>({
      sql: `UPDATE effects_send_claims SET state = ?, reason = ?, closed_at = ? WHERE account = ? AND draft = ? AND ${open} RETURNING draft`,
      values: [to, reason, new Date().toISOString(), row.account, row.draft],
    });
    return shut.length === 1 ? fromRow({ ...row, state: to, reason }, wait) : asItStands(row.account, row.draft);
  }

  // The draft is not in Drafts. Exactly one mail in Sent with the claim's
  // Message-ID says it was sent. None says so only when Gmail confirmed the
  // owner's delete of that draft: then it was withdrawn. Otherwise Diligent
  // cannot tell, and the claim stays open. More than one match, and a search
  // that is not whole, prove nothing.
  async function afterGone(box: Mailbox, row: Row, deleted: boolean): Promise<Outcome | { failed: MailAnswer }> {
    const found = await inSent(box, row);
    if ('failed' in found) return found;
    if (found.proof === 'one') return closeSent(row, found.mail);
    if (found.proof === 'nothing') return says('outcome_unknown', { draft: row.draft }, onAccount(row.account));
    if (deleted || row.deleted_at !== null) return closeUnsent(row, 'withdrawn', null);
    const now = await rowOf(store, row.account, row.draft);
    return now !== undefined && now.state !== 'open' && now.state !== 'held' ? fromRow(now) : says('draft_gone', { draft: row.draft }, onAccount(row.account));
  }

  // What Gmail shows of a claim. It reads, and never sends. `failed` is a
  // read that gave no usable answer: nothing is closed. No clock is read.
  async function check(box: Mailbox, row: Row): Promise<Outcome | { failed: MailAnswer }> {
    if (row.transport === 'copy') {
      const found = await inSent(box, row);
      if ('failed' in found) return found;
      return found.proof === 'one' ? closeSent(row, found.mail) : fromRow(row);
    }
    if (row.state !== 'open') {
      // A mail found in Sent since stands over a claim closed as not sent or
      // withdrawn. A not-sent claim whose withdrawal already recorded the
      // delete is closed as withdrawn when a whole search finds no such mail.
      // A search that fails or is not whole leaves the row as it is.
      const found = await inSent(box, row);
      if ('proof' in found && found.proof === 'one') return closeSent(row, found.mail);
      if ('proof' in found && found.proof === 'none' && row.deleted_at !== null) return closeUnsent(row, 'withdrawn', null);
      return fromRow(row);
    }
    const current = await box.ask({ call: 'draft_get', id: row.draft, format: 'minimal' });
    if (current.kind === 'draft_version') {
      // Gmail's draft guide says sending deletes the draft. A request may
      // still be on its way, however long ago it was asked, so nothing closes.
      return { answer: { draft: row.draft, in_drafts: true, result: 'outcome_unknown', description: STILL_IN_DRAFTS }, on: onAccount(row.account) };
    }
    return current.kind === 'gone' ? afterGone(box, row, false) : { failed: current };
  }

  return {
    async mail_send({ caller, input, run, authority, now }) {
      const accountId = String(input.account);
      const draftId = String(input.draft);
      const version = String(input.version);
      const requestId = String(input.request_id);
      if (!ACCOUNT_ID.test(accountId)) return invalid('account', 'must be a mailbox ID');
      if (!MAIL_ID.test(draftId)) return invalid('draft', 'must be a draft ID');
      if (!MAIL_ID.test(version)) return invalid('version', 'must be a message ID');
      const on = onAccount(accountId);
      const reference = await referenceRefusal(store, caller, accountId);
      if (reference !== undefined) return reference;
      const attempt = input.reply_attempt === undefined ? null : String(input.reply_attempt);
      const recoveryWords = typeof input.recovery_words === 'string' ? input.recovery_words : undefined;
      if (recoveryWords !== undefined && (caller.kind !== 'you' || attempt === null)) {
        return invalid('recovery_words', 'requires the owner’s guarded reply');
      }
      let origin: { parent: string; thread: string } | undefined;
      if (attempt !== null) {
        if (caller.kind !== 'you' || !/^[A-Za-z0-9._:-]{8,100}$/.test(attempt)) {
          return invalid('reply_attempt', 'must be the owner’s guarded reply request ID');
        }
        [origin] = await store.rows<{ parent: string; thread: string }>(`SELECT
            json_extract(answer, '$.reply_origin.parent') AS parent, json_extract(answer, '$.thread') AS thread
          FROM operations_requests WHERE request_id = ? AND json_extract(answer, '$.result') = 'saved'
            AND json_extract(answer, '$.reply_origin.account') = ? AND json_extract(answer, '$.draft') = ?`,
          attempt, accountId, draftId);
        if (origin === undefined || typeof origin.parent !== 'string' || typeof origin.thread !== 'string' ||
            !MAIL_ID.test(origin.parent) || !MAIL_ID.test(origin.thread)) {
          return says('draft_parent_changed', { draft: draftId }, on);
        }
      }
      const existing = (row: Row): Outcome => {
        if (origin === undefined || row.state === 'cancelled') return fromRow(row);
        if (row.version !== version) return says('draft_changed', { draft: draftId }, on);
        return row.reply_parent === origin.parent ? fromRow(row) : says('draft_parent_changed', { draft: draftId }, on);
      };

      // 1. The row. A claim, open or closed, answers from the row alone: this
      // asks Gmail nothing and writes nothing, whoever made the claim, this
      // same request included.
      const found = await rowOf(store, accountId, draftId);
      if (found !== undefined && found.state !== 'held') return existing(found);
      const grant = caller.kind === 'agent' ? await agentMailGrant(store, accountId, draftId, version) : null;
      if (grant !== null && grant.result !== 'granted') return says(grant.result, { draft: draftId }, on);
      if (grant !== null && authority === undefined) return says('agent_mail_changed', { draft: draftId }, on);
      // The sign-in is renewed here, before the hold and the claim, so
      // nothing that can fail stands between a claim and its send.
      const opened = await connections.openMailbox(accountId, 'change');
      if (opened.kind !== 'ready') return says(opened.kind);
      const box = opened.mailbox;

      // 2. The hold. Another run's hold refuses this one, a run of this same
      // request ID included. Only this run, when the door runs its work
      // again, finds the hold its own.
      const holder = await holderOf('send', run);
      if (!await takeHold(store, accountId, draftId, 'send', holder)) {
        const met = await rowOf(store, accountId, draftId);
        return met === undefined || met.state === 'held' ? says('draft_busy', { draft: draftId }, on) : existing(met);
      }
      // A refusal lets the hold go. A holder whose hold was taken over
      // meanwhile answers from the claim that followed, when there is one.
      const refuse = async (outcome: Outcome): Promise<Outcome> => {
        if (await releaseHold(store, accountId, draftId, holder)) return outcome;
        const met = await rowOf(store, accountId, draftId);
        return met === undefined || met.state === 'held' ? outcome : existing(met);
      };

      // 3. The draft, from Gmail, inside the hold: the hold refuses every other
      // save and discard of Diligent's (Open names the lapsed and unanswered
      // cases). The read changes nothing, so a refusal found here leaves no
      // claim, and lets the hold go.
      let expectedReply: { attempt: string; thread: string; header: string } | undefined;
      if (origin !== undefined && attempt !== null) {
        const parent = await box.ask({ call: 'reply_parent', id: origin.parent });
        if (parent.kind !== 'reply_parent' && parent.kind !== 'gone') return refuse(gmailFailure(parent));
        const headers = parent.kind === 'reply_parent' && parent.thread === origin.thread ? replyHeaders(parent) : null;
        if (headers?.message === undefined) return refuse(says('draft_parent_changed', { draft: draftId }, on));
        expectedReply = { attempt: await replyAttemptDigest(attempt), thread: origin.thread, header: headers.message };
      }
      const head = await box.ask({ call: 'draft_get', id: draftId, format: 'metadata', ...(expectedReply === undefined ? {} : { reply_proof: true }) });
      if (head.kind === 'gone') return refuse(says('gone', { draft: draftId }, on));
      if (head.kind !== 'draft_headers') return refuse(gmailFailure(head));
      if (head.version !== version) return refuse(says('draft_changed', { draft: draftId }, on));
      if (head.has_bcc) return refuse(says('has_bcc', { draft: draftId }, on));
      if (!head.has_to && !head.has_cc) return refuse(says('no_recipient', { draft: draftId }, on));
      if (head.message_id === null) return refuse(says('not_own_draft', { draft: draftId }, on));
      if (expectedReply !== undefined) {
        const proof = head.reply_proof;
        if (head.thread !== expectedReply.thread || proof === undefined || proof.attempt !== expectedReply.attempt ||
            expectedReply.header !== savedReplyHeaders(proof.in_reply_to, proof.references)?.message) {
          return refuse(says('draft_parent_changed', { draft: draftId }, on));
        }
      }
      let copy: { raw: string; thread: string | null } | null = null;
      if (grant !== null) {
        const full = await box.ask({ call: 'draft_get', id: draftId, format: 'full', bcc: 'presence', editableText: editableDraftText });
        if (full.kind !== 'draft_words') return refuse(says('agent_mail_draft_unusable', { draft: draftId }, on));
        if (full.version !== version) return refuse(says('draft_changed', { draft: draftId }, on));
        if (full.has_bcc) return refuse(says('has_bcc', { draft: draftId }, on));
        const thread = full.in_reply_to === '' ? null : full.thread;
        if (!full.words.can_edit || full.from.trim().toLowerCase() !== box.address.toLowerCase() ||
            (full.in_reply_to !== '' && thread === null)) return refuse(says('agent_mail_draft_unusable', { draft: draftId }, on));
        if (full.words.text.trimEnd().split('\n').at(-1) !== grant.signature) {
          return refuse(says('agent_mail_signature_required', { draft: draftId }, on));
        }
        const raw = await box.ask({ call: 'draft_get', id: draftId, format: 'raw' });
        if (raw.kind !== 'draft_raw') return refuse(says('agent_mail_draft_unusable', { draft: draftId }, on));
        if (raw.version !== version || raw.thread !== full.thread) return refuse(says('draft_changed', { draft: draftId }, on));
        copy = { raw: raw.raw, thread };
      } else if (origin === undefined && !await box.isStillConnected()) return refuse(says('not_reachable'));

      // 4. The claim: this run's own hold becomes the open claim, in one
      // statement in a landing of its own. A holder that lost its hold takes
      // nothing here, and never sends.
      const transport = copy === null ? 'draft' : 'copy';
      const ownHold = "WHERE account = ? AND draft = ? AND state = 'held' AND holder = ?";
      const claim: Write = {
        sql: `UPDATE effects_send_claims SET state = 'open', kind = NULL, holder = NULL, held_at = NULL, request_id = ?, version = ?, message_id = ?, claimed_at = ?, transport = ?, reply_parent = ? ${ownHold}`,
        values: [requestId, version, head.message_id, new Date().toISOString(), transport, origin?.parent ?? null, accountId, draftId, holder],
      };
      if (grant !== null && caller.kind === 'agent' && authority !== undefined) {
        const claimed = await store.land([
          authority, box.stillConnected, ...grant.checks,
          stillTrue("SELECT 1 WHERE COALESCE((SELECT value FROM store_settings WHERE name = 'handover_level'), 'full') = 'full'", []),
          stillTrue(`SELECT 1 FROM effects_send_claims ${ownHold}`, [accountId, draftId, holder]),
          claim,
          activityWrite({ at: now.toISOString(), who: `agent:${caller.id}`, operation: 'mail_send', on, result: 'copy_claimed' }),
        ]);
        if (claimed !== 'landed') return refuse(says('agent_mail_changed', { draft: draftId }, on));
      } else if (origin !== undefined) {
        const writes = [
          box.stillConnected, stillTrue(`SELECT 1 FROM effects_send_claims ${ownHold}`, [accountId, draftId, holder]), claim,
        ];
        let claimed: 'landed' | 'clash';
        if (caller.kind === 'you' && recoveryWords !== undefined) {
          const stage = replyRecovery(store, recoveryClock).stage(caller.session,
            { ...origin, receipt: requestId, account: accountId }, draftId, version, recoveryWords,
            typeof input.recovery_patch === 'string' ? input.recovery_patch : null, input.recovery_quote === 'omitted');
          try {
            claimed = await store.land([...writes, stage]);
          } catch {
            claimed = 'clash';
          }
          // Optional storage may fail. The same hold guard prevents a
          // second claim if the first landing's reply is missing.
          if (claimed === 'clash') claimed = await store.land(writes);
        } else claimed = await store.land(writes);
        if (claimed !== 'landed') return refuse(says('not_reachable', { draft: draftId }, on));
      } else if ((await store.landOne<{ draft: string }>({ ...claim, sql: `${claim.sql} RETURNING draft` })).length !== 1) {
        const met = await rowOf(store, accountId, draftId);
        return met === undefined || met.state === 'held' ? says('draft_busy', { draft: draftId }, on) : fromRow(met);
      }
      const mine: Row = { account: accountId, draft: draftId, state: 'open', holder: null, request_id: requestId, version, reply_parent: origin?.parent ?? null, message_id: head.message_id, reason: null, claimed_at: null, deleted_at: null, sent_message: null, sent_thread: null, transport };

      // 5. The one request, at once.
      const reply = copy === null ? await box.ask({ call: 'draft_send', id: draftId }) : await box.ask({ call: 'message_send', ...copy });

      // 6. What came of it, at once, in a landing of its own.
      if (reply.kind === 'draft_sent' || reply.kind === 'message_sent') {
        // Gmail's own word that it took the mail stands over anything written meanwhile.
        const closed = await closeSent(mine, { id: reply.id, thread: reply.thread });
        if (seeSentMessageId !== undefined) {
          // Trial observation only. The claim is already closed, even if
          // this read fails or the two headers differ.
          try {
            const header = await box.ask({ call: 'sent_header', id: reply.id, expected: head.message_id });
            if (header.kind === 'sent_header') seeSentMessageId(header.agrees);
          } catch {
            // A failed observation cannot change the send's answer.
          }
        }
        return closed;
      }
      if (reply.kind === 'gone') {
        // The draft was not there. That proves only that it is gone.
        const after = await afterGone(box, mine, false);
        return 'failed' in after ? says('outcome_unknown', { draft: draftId }, on) : after;
      }
      const reason: Reason | null = reply.kind === 'rate_limited' || reply.kind === 'domain_policy' ? reply.kind : reply.kind === 'send_refused' ? 'refused' : null;
      if (reason === null) {
        // No answer, a redirect, a failure on Gmail's side, a status its page
        // does not list, an answer that does not read: the claim stays open.
        return fromRow(mine);
      }
      // Gmail's documented refusal. A match in Sent still wins. A whole
      // empty search needs Gmail to still hold the version this run claimed.
      const sent = await inSent(box, mine);
      if ('failed' in sent || sent.proof === 'nothing') return says('outcome_unknown', { draft: draftId }, on);
      if (sent.proof === 'one') return closeSent(mine, sent.mail);
      if (copy !== null) return closeUnsent(mine, 'not_sent', reason, reply.kind === 'rate_limited' ? reply.wait_seconds : undefined);
      const current = await box.ask({ call: 'draft_get', id: draftId, format: 'minimal' });
      if (current.kind !== 'draft_version' || current.version !== version) return says('outcome_unknown', { draft: draftId }, on);
      return closeUnsent(mine, 'not_sent', reason, reply.kind === 'rate_limited' ? reply.wait_seconds : undefined);
    },

    async send_status({ caller, input }) {
      const accountId = String(input.account);
      if (!ACCOUNT_ID.test(accountId)) return invalid('account', 'must be a mailbox ID');
      if (input.draft === undefined) {
        const open = await store.rows<Pick<Row, 'draft' | 'claimed_at' | 'transport'>>(
          `SELECT draft, claimed_at, transport FROM effects_send_claims WHERE account = ? AND state = 'open' ORDER BY claimed_at, draft LIMIT ${LISTED_CLAIMS}`,
          accountId,
        );
        return says('listed', { claims: open.map((claim) => ({
          draft: claim.draft, claimed_at: claim.claimed_at, ...(claim.transport === 'copy' ? { gmail_draft_kept: true } : {}),
        })) });
      }
      const draftId = String(input.draft);
      if (!MAIL_ID.test(draftId)) return invalid('draft', 'must be a draft ID');
      const row = await rowOf(store, accountId, draftId);
      if (row === undefined || row.state === 'held') return says('no_send', { draft: draftId });
      if (row.state === 'sent' || row.state === 'cancelled') return fromRow(row);
      const refused = await referenceRefusal(store, caller, accountId);
      if (refused) return refused;
      const opened = await connections.openMailbox(accountId, 'change');
      // A claim that has closed says what it said when Gmail cannot be asked.
      if (opened.kind !== 'ready') return row.state === 'open' ? says(opened.kind) : fromRow(row);
      const found = await check(opened.mailbox, row);
      return 'failed' in found ? gmailFailure(found.failed) : found;
    },

    async send_withdraw({ input }) {
      const accountId = String(input.account);
      const draftId = String(input.draft);
      if (!ACCOUNT_ID.test(accountId)) return invalid('account', 'must be a mailbox ID');
      if (!MAIL_ID.test(draftId)) return invalid('draft', 'must be a draft ID');
      const on = onAccount(accountId);
      // Only an open claim is withdrawn. Any other row answers what it says.
      const row = await rowOf(store, accountId, draftId);
      if (row === undefined || row.state === 'held') return { answer: { draft: draftId, result: 'no_send', description: withdrawResults.no_send } };
      if (row.state !== 'open') return fromRow(row);
      if (row.transport === 'copy') return says('copy_cannot_withdraw', { draft: draftId, gmail_draft_kept: true }, on);
      const opened = await connections.openMailbox(accountId, 'change');
      if (opened.kind !== 'ready') return says(opened.kind);
      const box = opened.mailbox;
      if (!await box.isStillConnected()) return says('not_reachable');

      // The delete goes out only while the claim is still open. One statement
      // marks the withdrawal as started, in the way the hold becomes the
      // claim. Nothing is awaited between that statement landing and the
      // delete. If it changes no row, the claim closed first: answer from the
      // row and delete nothing.
      const started = await store.landOne<{ draft: string }>({
        sql: "UPDATE effects_send_claims SET withdrawing_at = ? WHERE account = ? AND draft = ? AND state = 'open' RETURNING draft",
        values: [new Date().toISOString(), accountId, draftId],
      });
      if (started.length !== 1) return asItStands(accountId, draftId);
      const reply = await box.ask({ call: 'draft_delete', id: draftId });
      if (reply.kind !== 'draft_deleted' && reply.kind !== 'gone') return gmailFailure(reply);
      if (reply.kind === 'draft_deleted') {
        // Gmail confirmed the delete. That is kept at once, so a search of
        // Sent that fails now can still be made later.
        await store.landOne({
          sql: "UPDATE effects_send_claims SET deleted_at = ? WHERE account = ? AND draft = ? AND withdrawing_at IS NOT NULL AND state IN ('open', 'not_sent') RETURNING draft",
          values: [new Date().toISOString(), accountId, draftId],
        });
      }
      // Sent is searched after the delete. A delete answered "not found"
      // proves only that the draft is gone.
      const after = await afterGone(box, row, reply.kind === 'draft_deleted');
      return 'failed' in after ? says('outcome_unknown', { draft: draftId }, on) : after;
    },

    async send_cancel({ input }) {
      const accountId = String(input.account);
      const draftId = String(input.draft);
      if (!ACCOUNT_ID.test(accountId)) return invalid('account', 'must be a mailbox ID');
      if (!MAIL_ID.test(draftId)) return invalid('draft', 'must be a draft ID');
      const { row, writes } = await cancelFence(store, accountId, draftId, String(input.request_id));
      const on = onAccount(accountId);
      if (writes.length > 0) return { ...says('cancelled', { draft: draftId }, on), writes };
      return row?.state === 'held' ? says('draft_busy', { draft: draftId }, on) : fromRow(row!);
    },
  };
}
