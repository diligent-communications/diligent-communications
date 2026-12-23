// One row for a mailbox and a draft. It is the fence before it is a claim.
//
// A save of an existing draft, a discard and a send each first take the row
// as `held`, in one statement, so Diligent never changes a draft under its
// own send and never sends one while a save of its own is on its way. A send
// turns its own hold into the open claim. A cancel closes a row that never
// had a claim. Neither a claim nor a cancelled row can be held again.
//
// A hold may be taken over once it is 60 seconds old, for a program that
// stopped while holding. That is the one place a clock is read. It applies to
// the state `held` only, never to a claim, and it cannot cause a send: a hold
// has no send behind it, and a holder that lost its hold cannot turn it into
// a claim.
import type { Store, Tables } from '../../store/src/store.ts';
import { stillTrue } from '../../store/src/store.ts';
import type { Write } from '../../../contracts/operation.ts';
import { GMAIL_MESSAGE_ID_LOCAL, GMAIL_MESSAGE_ID_MAX, GMAIL_MESSAGE_ID_SUFFIX } from '../../connections/src/google.ts';
import { preparedStep } from './prepared.ts';
import { textActionStep } from './text-actions.ts';
import { calendarStep } from './calendar.ts';
import { smsClosureStep, smsContinuityStep, smsElapsedStep, smsRecoveryStep, smsStep } from './sms.ts';
import { githubCommentRecoveryStep, githubExistingLinkStep, githubIssueProposalRefusalStep, githubIssueProposalStep, githubIssueStep, githubRecoveryStep, githubSyncStep } from './github-issues.ts';
import { agentMailStep } from './agent-mail.ts';
import { replyRecoveryRollbackStep, replyRecoveryStep } from './reply-recovery.ts';

export const HOLD_LAPSE_MS = 60_000;

const ID_FORM = "NOT GLOB '*[^A-Za-z0-9_-]*'";
const time = (column: string) => `${column} TEXT CHECK (${column} IS NULL OR length(${column}) = 24)`;
export const REASONS = ['refused', 'rate_limited', 'domain_policy'] as const;
export type Reason = (typeof REASONS)[number];
export const HOLD_KINDS = ['save', 'discard', 'send'] as const;
export type HoldKind = (typeof HOLD_KINDS)[number];

// Every column is an ID Gmail or Diligent made, the caller's request ID, a
// state, a kind or a reason from a fixed list, or a time. A held
// row has a kind, its holder's token and a time, and nothing of a claim. A
// claim has the request ID that opened it, the draft's version and the
// draft's Message-ID. `withdrawing_at`
// is when a withdrawal was started. It stays on the row after the claim
// closes; it is not itself a confirmed delete. `deleted_at` is when Gmail
// confirmed the owner's withdrawal of the draft.
const KEY_COLUMNS = `account TEXT NOT NULL CHECK (length(account) = 16 AND account NOT GLOB '*[^0-9a-f]*'),
      draft TEXT NOT NULL CHECK (length(draft) BETWEEN 1 AND 200 AND draft ${ID_FORM})`;
const LEGACY_MESSAGE_ID_CHECK = "length(message_id) = 55 AND message_id GLOB '<*@diligent.invalid>' AND substr(message_id, 2, 36) NOT GLOB '*[^0-9a-f-]*'";
const localLength = `length(message_id) - ${GMAIL_MESSAGE_ID_SUFFIX.length + 1}`;
const GMAIL_MESSAGE_ID_CHECK = `
        instr(message_id, char(0)) = 0 AND ${localLength} > 0 AND substr(message_id, 1, 1) = '<'
        AND length(message_id) <= ${GMAIL_MESSAGE_ID_MAX}
        AND substr(message_id, -${GMAIL_MESSAGE_ID_SUFFIX.length}) = '${GMAIL_MESSAGE_ID_SUFFIX}'
        AND substr(message_id, 2, ${localLength}) NOT GLOB '*[^${GMAIL_MESSAGE_ID_LOCAL}]*'`;
const claimColumns = (messageIdCheck: string) => `kind TEXT CHECK (kind IS NULL OR kind IN (${HOLD_KINDS.map((kind) => `'${kind}'`).join(', ')})),
      holder TEXT CHECK (holder IS NULL OR (length(holder) = 32 AND holder NOT GLOB '*[^0-9a-f]*')),
      ${time('held_at')},
      request_id TEXT CHECK (request_id IS NULL OR (length(request_id) BETWEEN 8 AND 100 AND request_id NOT GLOB '*[^A-Za-z0-9._:-]*')),
      version TEXT CHECK (version IS NULL OR (length(version) BETWEEN 1 AND 200 AND version ${ID_FORM})),
      message_id TEXT CHECK (message_id IS NULL OR (${messageIdCheck})),
      reason TEXT CHECK (reason IS NULL OR reason IN (${REASONS.map((reason) => `'${reason}'`).join(', ')})),
      ${time('claimed_at')},
      ${time('deleted_at')},
      ${time('closed_at')},
      sent_message TEXT CHECK (sent_message IS NULL OR (length(sent_message) BETWEEN 1 AND 200 AND sent_message ${ID_FORM})),
      sent_thread TEXT CHECK (sent_thread IS NULL OR (length(sent_thread) BETWEEN 1 AND 200 AND sent_thread ${ID_FORM}))`;
const LEGACY_CLAIM_COLUMNS = claimColumns(LEGACY_MESSAGE_ID_CHECK);
const HOLD_CHECK = "CHECK ((state = 'held') = (kind IS NOT NULL AND holder IS NOT NULL AND held_at IS NOT NULL))";
const OUTCOME_CHECKS = `CHECK ((state = 'not_sent') = (reason IS NOT NULL)),
      CHECK (state = 'sent' OR (sent_message IS NULL AND sent_thread IS NULL))`;
const WITHDRAWING_COLUMN = 'withdrawing_at TEXT CHECK (withdrawing_at IS NULL OR length(withdrawing_at) = 24)';

const rebuildWithCancel = (columns: string) => `CREATE TABLE effects_send_claims_next (
      ${KEY_COLUMNS},
      state TEXT NOT NULL CHECK (state IN ('held', 'open', 'sent', 'not_sent', 'withdrawn', 'cancelled')),
      ${columns},
      ${WITHDRAWING_COLUMN},
      PRIMARY KEY (account, draft),
      ${HOLD_CHECK},
      CHECK (state = 'held' OR (kind IS NULL AND holder IS NULL AND held_at IS NULL)),
      CHECK ((state = 'held') = (request_id IS NULL)),
      CHECK (state IN ('held', 'cancelled') OR (version IS NOT NULL AND message_id IS NOT NULL AND claimed_at IS NOT NULL)),
      CHECK (state NOT IN ('held', 'cancelled') OR (version IS NULL AND message_id IS NULL AND claimed_at IS NULL AND deleted_at IS NULL)),
      CHECK (state <> 'cancelled' OR withdrawing_at IS NULL),
      CHECK ((state IN ('sent', 'not_sent', 'withdrawn', 'cancelled')) = (closed_at IS NOT NULL)),
      ${OUTCOME_CHECKS}
    ) STRICT`;
const SWAP_CLAIM_TABLE = [
  'INSERT INTO effects_send_claims_next SELECT * FROM effects_send_claims',
  'DROP TABLE effects_send_claims',
  'ALTER TABLE effects_send_claims_next RENAME TO effects_send_claims',
] as const;

export const effectsTables: Tables = {
  part: 'effects',
  steps: [
    `CREATE TABLE effects_send_claims (
      ${KEY_COLUMNS},
      state TEXT NOT NULL CHECK (state IN ('held', 'open', 'sent', 'not_sent', 'withdrawn')),
      ${LEGACY_CLAIM_COLUMNS},
      PRIMARY KEY (account, draft),
      ${HOLD_CHECK},
      CHECK (state <> 'held' OR (request_id IS NULL AND version IS NULL AND message_id IS NULL AND claimed_at IS NULL AND deleted_at IS NULL AND closed_at IS NULL AND reason IS NULL AND sent_message IS NULL AND sent_thread IS NULL)),
      CHECK (state = 'held' OR (kind IS NULL AND holder IS NULL AND held_at IS NULL AND request_id IS NOT NULL AND version IS NOT NULL AND message_id IS NOT NULL AND claimed_at IS NOT NULL)),
      CHECK ((state IN ('sent', 'not_sent', 'withdrawn')) = (closed_at IS NOT NULL)),
      ${OUTCOME_CHECKS}
    ) STRICT`,
    // A later step. An install that already has the table gains the column and
    // keeps the rows it already has. It is a time or nothing, and the table
    // still has nowhere to put a word.
    `ALTER TABLE effects_send_claims ADD COLUMN ${WITHDRAWING_COLUMN}`,
    // The key and every existing column are copied in the same upgrade
    // transaction. A cancel keeps a request ID and a closing time only.
    rebuildWithCancel(LEGACY_CLAIM_COLUMNS),
    ...SWAP_CLAIM_TABLE,
    // Step 7 keeps the earlier definitions and accepts Gmail IDs as well.
    // The copy, swap and upgrade record share the existing transaction.
    [rebuildWithCancel(claimColumns(`(${LEGACY_MESSAGE_ID_CHECK}) OR (${GMAIL_MESSAGE_ID_CHECK})`)), ...SWAP_CLAIM_TABLE],
    preparedStep,
    // Calendar proposals and their claims: two new tables, no row of another changes.
    calendarStep,
    githubIssueStep,
    githubRecoveryStep,
    // Issue sync: the agreed, seen and pending state, shared comments and one
    // outbound comment attempt. No row of another table changes.
    githubSyncStep,
    githubCommentRecoveryStep,
    githubExistingLinkStep,
    agentMailStep,
    "ALTER TABLE effects_send_claims ADD COLUMN transport TEXT NOT NULL DEFAULT 'draft' CHECK (transport IN ('draft', 'copy'))",
    smsStep,
    smsRecoveryStep,
    smsContinuityStep,
    smsElapsedStep,
    smsClosureStep,
    // A guarded first Reply keeps only the request ID until its disposition is known.
    'CREATE TABLE effects_reply_saves (request_id TEXT PRIMARY KEY) STRICT',
    `ALTER TABLE effects_send_claims ADD COLUMN reply_parent TEXT CHECK (reply_parent IS NULL OR
      (transport = 'draft' AND state NOT IN ('held', 'cancelled') AND length(reply_parent) BETWEEN 1 AND 200 AND reply_parent ${ID_FORM}))`,
    `CREATE INDEX effects_sent_reply ON effects_send_claims (account, reply_parent, sent_thread)
      WHERE state = 'sent' AND reply_parent IS NOT NULL`,
    replyRecoveryStep,
    // The previous Worker deletes a draft only after this UPDATE returns its
    // row. Decline the mark for a copy while keeping its open claim intact.
    `CREATE TRIGGER effects_copy_cannot_withdraw
      BEFORE UPDATE OF withdrawing_at ON effects_send_claims
      WHEN OLD.transport = 'copy' AND NEW.withdrawing_at IS NOT NULL
      BEGIN SELECT RAISE(IGNORE); END`,
    replyRecoveryRollbackStep,
    // The Host assembly in `modules/host/src/parts.ts` inserts the Host-only
    // `replyRecoveryPrivacyStep` immediately after `replyRecoveryRollbackStep`
    // at `effects:28`. Steps appended below land at `effects:29+` on the Host
    // while standalone `effectsTables` stays free of Access/Connections tables.
    githubIssueProposalStep,
    githubIssueProposalRefusalStep,
    // An agent proposes one exact text and the owner decides on its digest.
    // One new table; no row of another changes.
    textActionStep,
  ],
};

export type Row = {
  account: string;
  draft: string;
  state: 'held' | 'open' | 'sent' | 'not_sent' | 'withdrawn' | 'cancelled';
  holder: string | null;
  request_id: string | null;
  version: string | null;
  reply_parent: string | null;
  message_id: string | null;
  reason: Reason | null;
  claimed_at: string | null;
  deleted_at: string | null;
  sent_message: string | null;
  sent_thread: string | null;
  transport: 'draft' | 'copy';
};
const COLUMNS = 'account, draft, state, holder, request_id, version, reply_parent, message_id, reason, claimed_at, deleted_at, sent_message, sent_thread, transport';

export async function rowOf(store: Store, account: string, draft: string): Promise<Row | undefined> {
  return (await store.rows<Row>(`SELECT ${COLUMNS} FROM effects_send_claims WHERE account = ? AND draft = ?`, account, draft))[0];
}

export type CancelFence = { row: Row | undefined; writes: readonly Write[] };

// Uses the same lapse as takeHold. The door lands the fence with the answer
// it keeps. If a hold or claim moved meanwhile, the whole landing clashes
// and the door can read again. An overlapping repeat cannot close a row
// after another answer for that request ID has already been kept.
export async function cancelFence(store: Store, account: string, draft: string, requestId: string): Promise<CancelFence> {
  const row = (await store.rows<Row & { held_at: string | null }>(
    `SELECT ${COLUMNS}, held_at FROM effects_send_claims WHERE account = ? AND draft = ?`, account, draft,
  ))[0];
  if (row !== undefined && row.state !== 'held') return { row, writes: [] };
  const at = Date.now();
  const lapsed = new Date(at - HOLD_LAPSE_MS).toISOString();
  if (row !== undefined && row.held_at! > lapsed) return { row, writes: [] };
  return { row, writes: [
    stillTrue(`SELECT 1 WHERE NOT EXISTS (
      SELECT 1 FROM effects_send_claims WHERE account = ? AND draft = ? AND (state <> 'held' OR held_at > ?)
    )`, [account, draft, lapsed]),
    {
      sql: `INSERT INTO effects_send_claims (account, draft, state, request_id, closed_at) VALUES (?, ?, 'cancelled', ?, ?)
        ON CONFLICT (account, draft) DO UPDATE SET state = excluded.state, request_id = excluded.request_id,
        closed_at = excluded.closed_at, kind = NULL, holder = NULL, held_at = NULL`,
      values: [account, draft, requestId, new Date(at).toISOString()],
    },
  ] };
}

// A holder's token belongs to one run of an operation, never to a request
// ID. It is made from the name the door gives that run, so only the door
// running that run's work again makes the same token and may carry on from
// its hold. Every other run, a repeat of the same request ID included, makes
// another, and finds the hold is not its own. A work the door did not call
// is a run of its own.
export async function holderOf(kind: HoldKind, run: string | undefined): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${kind}:${run ?? crypto.randomUUID()}`)));
  return Array.from(digest.subarray(0, 16), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

// Takes the row as held, in one statement, and says whether it was taken. A
// draft with no row is held. A row already held is taken only by the run
// that holds it, or once its hold has lapsed. A row that is a claim, open or
// closed, is never taken.
export async function takeHold(store: Store, account: string, draft: string, kind: HoldKind, holder: string): Promise<boolean> {
  const at = Date.now();
  const taken = await store.landOne<{ holder: string }>({
    sql: `INSERT INTO effects_send_claims (account, draft, state, kind, holder, held_at) VALUES (?, ?, 'held', ?, ?, ?)
      ON CONFLICT (account, draft) DO UPDATE SET kind = excluded.kind, holder = excluded.holder, held_at = excluded.held_at
      WHERE effects_send_claims.state = 'held' AND (effects_send_claims.holder = excluded.holder OR effects_send_claims.held_at <= ?)
      RETURNING holder`,
    values: [account, draft, kind, holder, new Date(at).toISOString(), new Date(at - HOLD_LAPSE_MS).toISOString()],
  });
  return taken.length === 1;
}

// Whether the hold is still this holder's, written as it is read, so the 60
// seconds start again just before a save or a discard asks Gmail.
export async function confirmHold(store: Store, account: string, draft: string, holder: string): Promise<boolean> {
  const mine = await store.landOne<{ holder: string }>({
    sql: "UPDATE effects_send_claims SET held_at = ? WHERE account = ? AND draft = ? AND state = 'held' AND holder = ? RETURNING holder",
    values: [new Date().toISOString(), account, draft, holder],
  });
  return mine.length === 1;
}

// Lets a hold go, and says whether it was still this holder's own. It removes
// nothing but that.
export async function releaseHold(store: Store, account: string, draft: string, holder: string): Promise<boolean> {
  const let_go = await store.landOne<{ holder: string }>({ sql: "DELETE FROM effects_send_claims WHERE account = ? AND draft = ? AND state = 'held' AND holder = ? RETURNING holder", values: [account, draft, holder] });
  return let_go.length === 1;
}
