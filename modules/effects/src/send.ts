// The one place mail leaves from, and only on the owner's own call.
//
// A draft is sent at most once for one claim, and a draft has one open claim.
// The order, which the contract gives with its reasons:
//   1. read the claim row for the mailbox and draft;
//   2. read the draft from Gmail, which changes nothing;
//   3. write the claim, whole, in a landing of its own;
//   4. ask Gmail to send, at once, with nothing between 3 and 4;
//   5. write what came of it, at once, in a landing of its own.
// A request that finds a claim at 1, or meets one at 3, never reaches 4. It
// answers from the claim and from what Gmail shows. Nothing here retries a
// send, and nothing but `mail_send` asks for one.
import type { Operation, Outcome, Work } from '../../../contracts/operation.ts';
import type { Connections, Mailbox } from '../../connections/src/connections.ts';
import { OWN_MESSAGE_ID } from '../../connections/src/google.ts';
import type { MailAnswer } from '../../connections/src/google.ts';
import type { Store, Tables } from '../../store/src/store.ts';

// How long after a claim Gmail must still show the draft unsent before the
// claim closes as not sent: two minutes, the owner's decision.
export const UNSENT_AFTER_MS = 120_000;
// The most open claims one listing gives.
export const LISTED_CLAIMS = 100;

const ID_FORM = "NOT GLOB '*[^A-Za-z0-9_-]*'";
const REASONS = ['refused', 'rate_limited', 'gone', 'domain_policy', 'still_in_drafts'] as const;
type Reason = (typeof REASONS)[number];

// The send claim: one row for a mailbox and draft. Every column is an ID
// Gmail or Diligent made, the caller's request ID, a state, a reason from a
// fixed list or a time, and the table refuses anything else, so it has
// nowhere to put a word of a mail. `serial` goes up each time the owner's new
// tap opens a claim on the same draft again. `message_id` is the draft's own
// Message-ID when it is one Diligent wrote, and null otherwise.
export const effectsTables: Tables = {
  part: 'effects',
  steps: [
    `CREATE TABLE effects_send_claims (
      account TEXT NOT NULL CHECK (length(account) = 16 AND account NOT GLOB '*[^0-9a-f]*'),
      draft TEXT NOT NULL CHECK (length(draft) BETWEEN 1 AND 200 AND draft ${ID_FORM}),
      serial INTEGER NOT NULL CHECK (serial >= 1),
      request_id TEXT NOT NULL CHECK (length(request_id) BETWEEN 8 AND 100 AND request_id NOT GLOB '*[^A-Za-z0-9._:-]*'),
      version TEXT NOT NULL CHECK (length(version) BETWEEN 1 AND 200 AND version ${ID_FORM}),
      message_id TEXT CHECK (message_id IS NULL OR (length(message_id) = 55 AND message_id GLOB '<*@diligent.invalid>' AND substr(message_id, 2, 36) NOT GLOB '*[^0-9a-f-]*')),
      state TEXT NOT NULL CHECK (state IN ('open', 'sent', 'not_sent')),
      reason TEXT CHECK (reason IS NULL OR reason IN (${REASONS.map((reason) => `'${reason}'`).join(', ')})),
      claimed_at TEXT NOT NULL CHECK (length(claimed_at) = 24),
      closed_at TEXT CHECK (closed_at IS NULL OR length(closed_at) = 24),
      sent_message TEXT CHECK (sent_message IS NULL OR (length(sent_message) BETWEEN 1 AND 200 AND sent_message ${ID_FORM})),
      sent_thread TEXT CHECK (sent_thread IS NULL OR (length(sent_thread) BETWEEN 1 AND 200 AND sent_thread ${ID_FORM})),
      PRIMARY KEY (account, draft),
      CHECK ((state = 'open') = (closed_at IS NULL)),
      CHECK ((state = 'not_sent') = (reason IS NOT NULL)),
      CHECK (state = 'sent' OR (sent_message IS NULL AND sent_thread IS NULL))
    ) STRICT`,
  ],
};

type Claim = {
  account: string;
  draft: string;
  serial: number;
  request_id: string;
  message_id: string | null;
  state: 'open' | 'sent' | 'not_sent';
  reason: Reason | null;
  claimed_at: string;
  sent_message: string | null;
  sent_thread: string | null;
};
const CLAIM_COLUMNS = 'account, draft, serial, request_id, message_id, state, reason, claimed_at, sent_message, sent_thread';

// The claim, in one statement, so two requests cannot both take a draft. A
// draft with no row is claimed. A draft whose claim closed as not sent is
// claimed again only while the row is still the one this request read, by
// its serial: `mail_send` hands that serial over only for a row another
// request held, which is the owner's new tap, and 0 when it read no row,
// which no row has. A row that is open or sent is never taken. When the
// claim is not taken, nothing comes back.
const CLAIM = `INSERT INTO effects_send_claims (account, draft, serial, request_id, version, message_id, state, claimed_at)
  VALUES (?, ?, 1, ?, ?, ?, 'open', ?)
  ON CONFLICT (account, draft) DO UPDATE SET
    serial = effects_send_claims.serial + 1, request_id = excluded.request_id, version = excluded.version, message_id = excluded.message_id,
    state = 'open', reason = NULL, claimed_at = excluded.claimed_at, closed_at = NULL, sent_message = NULL, sent_thread = NULL
  WHERE effects_send_claims.state = 'not_sent' AND effects_send_claims.serial = ?
  RETURNING serial`;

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

const outcomes = {
  sent: 'Gmail took the mail. That does not say it arrived.',
  not_sent: 'The draft was not sent. `reason` says what was found.',
  outcome_unknown: 'Diligent could not tell whether Gmail sent this mail. It has not been sent again.',
  draft_gone: 'Diligent could not tell whether Gmail sent this mail. It is no longer in Drafts and was not found in Sent. It has not been sent again.',
} as const;

const sendResults = {
  ...outcomes,
  draft_changed: 'The draft in Gmail has a different version. Gmail was not asked to send.',
  gone: 'Gmail no longer has the draft, and no send of it is recorded. Gmail was not asked to send.',
  no_recipient: 'The draft has no address in To or Cc. Gmail was not asked to send.',
  has_bcc: 'The draft names a Bcc address, and Bcc is off. Gmail was not asked to send.',
  ...mailbox,
} as const;

const statusResults = {
  ...outcomes,
  no_send: 'No send of that draft is recorded.',
  listed: 'The sends of this mailbox whose outcome is not known, oldest first.',
  ...mailbox,
} as const;

const notSent: Readonly<Record<Reason, string>> = {
  refused: 'Gmail refused to send the draft. It was not sent.',
  rate_limited: 'Gmail asked for a wait before it sends more mail. The draft was not sent.',
  gone: 'Gmail no longer had the draft when it was asked to send it. This request sent nothing.',
  domain_policy: 'The administrator of the mailbox does not let this app send. The draft was not sent.',
  still_in_drafts: 'Gmail still held the draft unsent two minutes or more after it was asked to send it. It was not sent.',
};

export const sendOperations: readonly Operation[] = [
  {
    name: 'mail_send', part: 'effects', level: 'you', changes: true, request_id: true,
    meaning: 'Send one draft Gmail holds, as it is, while it is still the version given. One draft is sent once.',
    input: { account, draft, version: { kind: 'text', required: true, max: 200, meaning: 'The version of the draft the owner saw, as draft_save or draft_get gave it.' } },
    results: sendResults,
    // An advisory wait is for this response. The kept answer holds the
    // result, the reason and Gmail's IDs.
    shown_once: ['wait_seconds'],
  },
  {
    name: 'send_status', part: 'effects', level: 'you', changes: false, request_id: false, bookkeeping: true,
    meaning: 'What came of a send, read from Gmail. It never sends. With no draft, the sends of the mailbox whose outcome is not known.',
    input: { account, draft: { ...draft, required: false } },
    results: statusResults,
  },
];

type Result = keyof typeof sendResults | keyof typeof statusResults;
const descriptions = { ...sendResults, ...statusResults };

function says(result: Result, fields: Record<string, unknown> = {}, on?: string): Outcome {
  return { answer: { ...fields, result, description: descriptions[result] }, ...(on === undefined ? {} : { on }) };
}

function invalid(field: string, rule: string): Outcome {
  return { answer: { result: 'invalid_input', description: `\`${field}\` ${rule}.` } };
}

function onAccount(id: string): string {
  return `account:${id}`;
}

// What a claim that has closed says, from its row alone.
function closed(claim: Claim, wait?: number | null): Outcome {
  if (claim.state === 'sent') {
    return says('sent', { draft: claim.draft, message: claim.sent_message, thread: claim.sent_thread }, onAccount(claim.account));
  }
  const reason = claim.reason ?? 'refused';
  return {
    answer: { draft: claim.draft, reason, ...(wait === undefined ? {} : { wait_seconds: wait }), result: 'not_sent', description: notSent[reason] },
    on: onAccount(claim.account),
  };
}

// What Gmail's answer to a read means for the caller.
function gmailFailure(reply: MailAnswer): Outcome {
  switch (reply.kind) {
    case 'refused_address': case 'domain_policy': return says(reply.kind);
    case 'rate_limited': return says('rate_limited', { wait_seconds: reply.wait_seconds });
    default: return says('not_reachable');
  }
}

// Whether a draft has a send whose outcome is not known. A save or a discard
// of such a draft is refused, so the draft a check will look at stays as it
// was when Gmail was asked to send it.
export async function hasOpenSend(store: Store, accountId: string, draftId: string): Promise<boolean> {
  return (await store.rows("SELECT 1 FROM effects_send_claims WHERE account = ? AND draft = ? AND state = 'open'", accountId, draftId)).length === 1;
}

export function sendWork(store: Store, connections: Connections): Readonly<Record<string, Work>> {
  async function claimOf(accountId: string, draftId: string): Promise<Claim | undefined> {
    return (await store.rows<Claim>(`SELECT ${CLAIM_COLUMNS} FROM effects_send_claims WHERE account = ? AND draft = ?`, accountId, draftId))[0];
  }

  // What the claim's row says now, for a request whose own write of it did
  // not land because another request wrote first. An open row is still
  // unknown: this never sends and never asks again.
  async function asItStands(accountId: string, draftId: string): Promise<Outcome> {
    const now = await claimOf(accountId, draftId);
    return now === undefined || now.state === 'open' ? says('outcome_unknown', { draft: draftId }, onAccount(accountId)) : closed(now);
  }

  // What Gmail shows of a send whose outcome is not known. It reads, and never
  // sends. `failed` is a read that gave no usable answer: nothing is closed.
  async function check(box: Mailbox, claim: Claim, at: Date): Promise<Outcome | { failed: MailAnswer }> {
    const on = onAccount(claim.account);
    const which = [claim.account, claim.draft, claim.serial];
    const current = await box.ask({ call: 'draft_get', id: claim.draft, format: 'minimal' });
    if (current.kind === 'draft_version') {
      // Gmail deletes a draft when it sends it, so a draft still in Drafts
      // has not been sent yet. A send asked for a moment ago may still be on
      // its way, so nothing closes until two minutes have passed.
      const age = at.getTime() - Date.parse(claim.claimed_at);
      if (!(age >= UNSENT_AFTER_MS)) {
        return says('outcome_unknown', { draft: claim.draft }, on);
      }
      const shut = await store.landOne<{ serial: number }>({
        sql: "UPDATE effects_send_claims SET state = 'not_sent', reason = 'still_in_drafts', closed_at = ? WHERE account = ? AND draft = ? AND serial = ? AND state = 'open' RETURNING serial",
        values: [new Date().toISOString(), ...which],
      });
      return shut.length === 1 ? closed({ ...claim, state: 'not_sent', reason: 'still_in_drafts' }) : asItStands(claim.account, claim.draft);
    }
    if (current.kind !== 'gone') {
      return { failed: current };
    }
    // The draft is gone. Only a mail in Sent with the draft's own Message-ID
    // says it was sent. Without one to look for, or with none found, Diligent
    // cannot tell, and the claim stays open for a later check.
    if (claim.message_id === null) {
      return says('draft_gone', { draft: claim.draft }, on);
    }
    const found = await box.ask({ call: 'sent_find', message_id: claim.message_id });
    if (found.kind !== 'sent_found') {
      return { failed: found };
    }
    if (found.message === null) {
      return says('draft_gone', { draft: claim.draft }, on);
    }
    const shut = await store.landOne<{ serial: number }>({
      sql: "UPDATE effects_send_claims SET state = 'sent', closed_at = ?, sent_message = ?, sent_thread = ? WHERE account = ? AND draft = ? AND serial = ? AND state = 'open' RETURNING serial",
      values: [new Date().toISOString(), found.message.id, found.message.thread, ...which],
    });
    return shut.length === 1 ? closed({ ...claim, state: 'sent', sent_message: found.message.id, sent_thread: found.message.thread }) : asItStands(claim.account, claim.draft);
  }

  return {
    async mail_send({ input, now }) {
      const accountId = String(input.account);
      const draftId = String(input.draft);
      const version = String(input.version);
      const requestId = String(input.request_id);
      if (!ACCOUNT_ID.test(accountId)) return invalid('account', 'must be a mailbox ID');
      if (!MAIL_ID.test(draftId)) return invalid('draft', 'must be a draft ID');
      if (!MAIL_ID.test(version)) return invalid('version', 'must be a message ID');
      const on = onAccount(accountId);

      // 1. The claim row. A claim that closed as sent answers so. One that
      // closed as not sent answers so to the request that held it: the same
      // request again is not a new tap, so it never opens another.
      const prior = await claimOf(accountId, draftId);
      if (prior !== undefined && (prior.state === 'sent' || (prior.state === 'not_sent' && prior.request_id === requestId))) {
        return closed(prior);
      }
      // The sign-in is renewed here, before any claim, so nothing that can
      // fail stands between a claim and its send.
      const opened = await connections.openMailbox(accountId, 'change');
      if (prior !== undefined && prior.state === 'open') {
        // A request that finds an open claim never sends, whoever made the
        // claim, this same request included. It reads what Gmail shows.
        if (opened.kind !== 'ready') return says('outcome_unknown', { draft: draftId }, on);
        const found = await check(opened.mailbox, prior, now);
        return 'failed' in found ? says('outcome_unknown', { draft: draftId }, on) : found;
      }
      if (opened.kind !== 'ready') return says(opened.kind);
      const box = opened.mailbox;

      // 2. The draft, from Gmail. This read changes nothing, so a refusal
      // found here leaves no claim behind.
      const head = await box.ask({ call: 'draft_get', id: draftId, format: 'metadata' });
      if (head.kind === 'gone') return says('gone', { draft: draftId }, on);
      if (head.kind !== 'draft_headers') return gmailFailure(head);
      if (head.version !== version) return says('draft_changed', { draft: draftId }, on);
      if (head.bcc !== '') return says('has_bcc', { draft: draftId }, on);
      if (head.to === '' && head.cc === '') return says('no_recipient', { draft: draftId }, on);
      if (!await box.isStillConnected()) return says('not_reachable');

      // 3. The claim, whole, in a landing of its own. Its time is read as it
      // is written, so the two minutes start at the send.
      const claimed = await store.landOne<{ serial: number }>({
        sql: CLAIM,
        values: [accountId, draftId, requestId, version, OWN_MESSAGE_ID.test(head.message_id) ? head.message_id : null, new Date().toISOString(), prior?.serial ?? 0],
      });
      const mine = claimed[0];
      if (mine === undefined) {
        // Another request took the draft first. This one never sends.
        const held = await claimOf(accountId, draftId);
        if (held === undefined || held.state !== 'open') return held === undefined ? says('outcome_unknown', { draft: draftId }, on) : closed(held);
        const found = await check(box, held, now);
        return 'failed' in found ? says('outcome_unknown', { draft: draftId }, on) : found;
      }

      // 4. The one request, at once.
      const reply = await box.ask({ call: 'draft_send', id: draftId });

      // 5. What came of it, at once, in a landing of its own.
      const which = [accountId, draftId, mine.serial];
      if (reply.kind === 'draft_sent') {
        // Gmail's own word that it took the mail stands over anything a check
        // wrote meanwhile.
        await store.landOne({
          sql: "UPDATE effects_send_claims SET state = 'sent', reason = NULL, closed_at = ?, sent_message = ?, sent_thread = ? WHERE account = ? AND draft = ? AND serial = ? AND state <> 'sent' RETURNING serial",
          values: [new Date().toISOString(), reply.id, reply.thread, ...which],
        });
        return says('sent', { draft: draftId, message: reply.id, thread: reply.thread }, on);
      }
      // Only Gmail's refusal of this request says it did not send. No answer,
      // a redirect, a failure on Gmail's side and an answer that does not
      // read leave the claim open, and nothing sends again.
      const reason: Reason | null =
        reply.kind === 'gone' || reply.kind === 'rate_limited' || reply.kind === 'domain_policy' ? reply.kind : reply.kind === 'send_refused' || reply.kind === 'refused_address' ? 'refused' : null;
      if (reason === null) {
        return says('outcome_unknown', { draft: draftId }, on);
      }
      const shut = await store.landOne<{ serial: number }>({
        sql: "UPDATE effects_send_claims SET state = 'not_sent', reason = ?, closed_at = ? WHERE account = ? AND draft = ? AND serial = ? AND state = 'open' RETURNING serial",
        values: [reason, new Date().toISOString(), ...which],
      });
      if (shut.length !== 1) return asItStands(accountId, draftId);
      const row: Claim = { account: accountId, draft: draftId, serial: mine.serial, request_id: requestId, message_id: null, state: 'not_sent', reason, claimed_at: '', sent_message: null, sent_thread: null };
      return closed(row, reply.kind === 'rate_limited' ? reply.wait_seconds : undefined);
    },

    async send_status({ input, now }) {
      const accountId = String(input.account);
      if (!ACCOUNT_ID.test(accountId)) return invalid('account', 'must be a mailbox ID');
      if (input.draft === undefined) {
        const open = await store.rows<{ draft: string; claimed_at: string }>(
          `SELECT draft, claimed_at FROM effects_send_claims WHERE account = ? AND state = 'open' ORDER BY claimed_at, draft LIMIT ${LISTED_CLAIMS}`,
          accountId,
        );
        return says('listed', { claims: open.map((claim) => ({ draft: claim.draft, claimed_at: claim.claimed_at })) });
      }
      const draftId = String(input.draft);
      if (!MAIL_ID.test(draftId)) return invalid('draft', 'must be a draft ID');
      const claim = await claimOf(accountId, draftId);
      if (claim === undefined) return says('no_send', { draft: draftId });
      if (claim.state !== 'open') return closed(claim);
      const opened = await connections.openMailbox(accountId, 'change');
      if (opened.kind !== 'ready') return says(opened.kind);
      const found = await check(opened.mailbox, claim, now);
      return 'failed' in found ? gmailFailure(found.failed) : found;
    },
  };
}
