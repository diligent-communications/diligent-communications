// One row for a mailbox and a draft. It is the fence before it is a claim.
//
// A save of an existing draft, a discard and a send each first take the row
// as `held`, in one statement, so Diligent never changes a draft under its
// own send and never sends one while a save of its own is on its way. A send
// turns its own hold into the open claim, and from then on the row is never
// held again: a draft is sent at most once, ever.
//
// A hold may be taken over once it is 60 seconds old, for a program that
// stopped while holding. That is the one place a clock is read. It applies to
// the state `held` only, never to a claim, and it cannot cause a send: a hold
// has no send behind it, and a holder that lost its hold cannot turn it into
// a claim.
import { GMAIL_MESSAGE_ID_LOCAL, GMAIL_MESSAGE_ID_SUFFIX } from '../../connections/src/google.ts';
import type { Store, Tables } from '../../store/src/store.ts';

export const HOLD_LAPSE_MS = 60_000;

const ID_FORM = "NOT GLOB '*[^A-Za-z0-9_-]*'";
const time = (column: string) => `${column} TEXT CHECK (${column} IS NULL OR length(${column}) = 24)`;
export const REASONS = ['refused', 'rate_limited', 'domain_policy'] as const;
export type Reason = (typeof REASONS)[number];
export const HOLD_KINDS = ['save', 'discard', 'send'] as const;
export type HoldKind = (typeof HOLD_KINDS)[number];

// Every column is an ID Gmail or Diligent made, the caller's request ID, a
// state, a kind or a reason from a fixed list, or a time, and the table
// refuses anything else, so it has nowhere to put a word of a mail. A held
// row has a kind, its holder's token and a time, and nothing of a claim. A
// claim has the request ID that opened it, the draft's version and the
// draft's Message-ID. `withdrawing_at`
// is when a withdrawal was started. It stays on the row after the claim
// closes; it is not itself a confirmed delete. `deleted_at` is when Gmail
// confirmed the owner's withdrawal of the draft.
const LEGACY_MESSAGE_ID_CHECK = "length(message_id) = 55 AND message_id GLOB '<*@diligent.invalid>' AND substr(message_id, 2, 36) NOT GLOB '*[^0-9a-f-]*'";
const localLength = `length(message_id) - ${GMAIL_MESSAGE_ID_SUFFIX.length + 1}`;
const GMAIL_MESSAGE_ID_CHECK = `
        instr(message_id, char(0)) = 0 AND ${localLength} > 0 AND substr(message_id, 1, 1) = '<'
        AND substr(message_id, -${GMAIL_MESSAGE_ID_SUFFIX.length}) = '${GMAIL_MESSAGE_ID_SUFFIX}'
        AND substr(message_id, 2, ${localLength}) NOT GLOB '*[^${GMAIL_MESSAGE_ID_LOCAL}]*'`;
const WITHDRAWING = time('withdrawing_at');

function claimTable(name: string, messageIdCheck: string, extraColumns = ''): string {
  return `CREATE TABLE ${name} (
      account TEXT NOT NULL CHECK (length(account) = 16 AND account NOT GLOB '*[^0-9a-f]*'),
      draft TEXT NOT NULL CHECK (length(draft) BETWEEN 1 AND 200 AND draft ${ID_FORM}),
      state TEXT NOT NULL CHECK (state IN ('held', 'open', 'sent', 'not_sent', 'withdrawn')),
      kind TEXT CHECK (kind IS NULL OR kind IN (${HOLD_KINDS.map((kind) => `'${kind}'`).join(', ')})),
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
      sent_thread TEXT CHECK (sent_thread IS NULL OR (length(sent_thread) BETWEEN 1 AND 200 AND sent_thread ${ID_FORM})),${extraColumns}
      PRIMARY KEY (account, draft),
      CHECK ((state = 'held') = (kind IS NOT NULL AND holder IS NOT NULL AND held_at IS NOT NULL)),
      CHECK (state <> 'held' OR (request_id IS NULL AND version IS NULL AND message_id IS NULL AND claimed_at IS NULL AND deleted_at IS NULL AND closed_at IS NULL AND reason IS NULL AND sent_message IS NULL AND sent_thread IS NULL)),
      CHECK (state = 'held' OR (kind IS NULL AND holder IS NULL AND held_at IS NULL AND request_id IS NOT NULL AND version IS NOT NULL AND message_id IS NOT NULL AND claimed_at IS NOT NULL)),
      CHECK ((state IN ('sent', 'not_sent', 'withdrawn')) = (closed_at IS NOT NULL)),
      CHECK ((state = 'not_sent') = (reason IS NOT NULL)),
      CHECK (state = 'sent' OR (sent_message IS NULL AND sent_thread IS NULL))
    ) STRICT`;
}

export const effectsTables: Tables = {
  part: 'effects',
  steps: [
    claimTable('effects_send_claims', LEGACY_MESSAGE_ID_CHECK),
    // A later step. An install that already has the table gains the column and
    // keeps the rows it already has. It is a time or nothing, and the table
    // still has nowhere to put a word.
    `ALTER TABLE effects_send_claims ADD COLUMN ${WITHDRAWING}`,
    // Only the Message-ID constraint changes. The copy, table swap and
    // upgrade record all land in the store's one D1 batch transaction.
    [
      claimTable('effects_send_claims_next', `(${LEGACY_MESSAGE_ID_CHECK}) OR (${GMAIL_MESSAGE_ID_CHECK})`, `\n      ${WITHDRAWING},`),
      'INSERT INTO effects_send_claims_next SELECT * FROM effects_send_claims',
      'DROP TABLE effects_send_claims',
      'ALTER TABLE effects_send_claims_next RENAME TO effects_send_claims',
    ],
  ],
};

export type Row = {
  account: string;
  draft: string;
  state: 'held' | 'open' | 'sent' | 'not_sent' | 'withdrawn';
  holder: string | null;
  request_id: string | null;
  message_id: string | null;
  reason: Reason | null;
  claimed_at: string | null;
  deleted_at: string | null;
  sent_message: string | null;
  sent_thread: string | null;
};
const COLUMNS = 'account, draft, state, holder, request_id, message_id, reason, claimed_at, deleted_at, sent_message, sent_thread';

export async function rowOf(store: Store, account: string, draft: string): Promise<Row | undefined> {
  return (await store.rows<Row>(`SELECT ${COLUMNS} FROM effects_send_claims WHERE account = ? AND draft = ?`, account, draft))[0];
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
