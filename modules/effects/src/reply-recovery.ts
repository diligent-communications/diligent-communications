import type { Operation, Work, Write } from '../../../contracts/operation.ts';
import { stillTrue } from '../../store/src/store.ts';
import type { Store } from '../../store/src/store.ts';

// The install has one owner and one workspace database. A normal password
// sign-in renews the session. Setup-code recovery can change custody.
export const replyRecoveryStep = [
  `CREATE TABLE effects_reply_recovery (
    receipt TEXT PRIMARY KEY, account TEXT NOT NULL, thread TEXT NOT NULL, parent TEXT NOT NULL,
    draft TEXT NOT NULL, version TEXT NOT NULL, words TEXT NOT NULL, quote_patch TEXT,
    quote_omitted INTEGER NOT NULL CHECK (quote_omitted IN (0, 1)),
    expires_at TEXT NOT NULL, replacement TEXT
  ) STRICT`,
  'CREATE INDEX effects_reply_recovery_expiry ON effects_reply_recovery (expires_at)',
] as const;

// The previous Worker's schedule prunes prepared replies even when there is
// no other work. Give each kept edit a text-free expiry marker in that sweep.
// Neither the account nor the action ID is in the prepared-reply ID space.
const expiryAccount = "'!reply-recovery'";
const expiryPrefix = "'!reply-recovery:'";
const expiryMarker = `INSERT INTO effects_prepared_replies
  (id, account, thread, message, kind, who, words, made_at, expires_at)`;
const expiryFields = (row: string) => `${expiryPrefix} || ${row}.receipt, ${expiryAccount}, ${row}.receipt,
  '', 'reply', '', 'Expiry marker', ${row}.expires_at, ${row}.expires_at`;

export const replyRecoveryRollbackStep = [
  `CREATE TRIGGER effects_reply_recovery_arm_expiry AFTER INSERT ON effects_reply_recovery
    BEGIN ${expiryMarker} VALUES (${expiryFields('NEW')}); END`,
  `CREATE TRIGGER effects_reply_recovery_expire AFTER DELETE ON effects_prepared_replies
    WHEN OLD.account = ${expiryAccount} AND substr(OLD.id, 1, length(${expiryPrefix})) = ${expiryPrefix}
    BEGIN DELETE FROM effects_reply_recovery WHERE receipt = substr(OLD.id, length(${expiryPrefix}) + 1); END`,
  `CREATE TRIGGER effects_reply_recovery_disarm_expiry AFTER DELETE ON effects_reply_recovery
    BEGIN DELETE FROM effects_prepared_replies WHERE id = ${expiryPrefix} || OLD.receipt AND account = ${expiryAccount}; END`,
  `${expiryMarker} SELECT ${expiryFields('recovery')} FROM effects_reply_recovery AS recovery`,
] as const;

// The Host only installs these after assembling Connections, Access and
// Effects. The previous Worker's door makes the same custody changes.
export const replyRecoveryPrivacyStep = [
  `CREATE TRIGGER IF NOT EXISTS effects_reply_recovery_disconnect AFTER UPDATE OF state ON connections_accounts
    WHEN NEW.state = 'disconnected'
    BEGIN DELETE FROM effects_reply_recovery WHERE account = NEW.id; END`,
  `CREATE TRIGGER IF NOT EXISTS effects_reply_recovery_reset AFTER INSERT ON access_setup_codes
    BEGIN DELETE FROM effects_reply_recovery; END`,
] as const;

export const REPLY_CLOCK = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";
const LIFETIME = 24 * 60 * 60_000;
const VALID = `FROM effects_reply_recovery AS recovery
  JOIN effects_send_claims AS sent ON sent.account = recovery.account AND sent.draft = recovery.draft
    AND sent.version = recovery.version AND sent.request_id = recovery.receipt
    AND sent.reply_parent = recovery.parent AND sent.sent_thread = recovery.thread
    AND sent.state = 'sent' AND sent.sent_message IS NOT NULL
  JOIN connections_accounts AS mailbox ON mailbox.id = recovery.account AND mailbox.state = 'connected'
  JOIN access_sessions AS owner ON owner.id = ?
  WHERE recovery.receipt = ? AND recovery.account = ? AND recovery.thread = ? AND recovery.parent = ?`;

export const RECOVERY_UNAVAILABLE = 'The kept reply edits are unavailable or have expired.';
const absent = { result: 'recovery_unavailable', description: RECOVERY_UNAVAILABLE };
const id = { kind: 'text', required: true, max: 200, meaning: 'The verified reply identifier.' } as const;
const input = { receipt: { ...id, max: 100 }, account: { ...id, max: 64 }, thread: id, parent: id };
export const replyRecoveryOperations: readonly Operation[] = [
  { name: 'brief_reply_recovery', part: 'effects', level: 'you', changes: false, request_id: false, input,
    meaning: 'Read the owner’s kept edits for this exact sent Brief reply.',
    results: { recovery: 'Your unsent words were kept.', recovery_unavailable: RECOVERY_UNAVAILABLE } },
  { name: 'brief_reply_recovery_discard', part: 'effects', level: 'you', changes: true, request_id: true, input,
    meaning: 'Discard the owner’s kept edits for this exact sent Brief reply.',
    results: { discarded: 'Your kept reply edits were discarded.', recovery_unavailable: RECOVERY_UNAVAILABLE } },
];

type Key = { receipt: string; account: string; thread: string; parent: string };
type Copy = { words: string; quote_patch: string | null; quote_omitted: number; expires_at: string; replacement: string | null; checked_at: string };

export function recoveryKey(input: Record<string, unknown>): Key {
  return { receipt: String(input.receipt), account: String(input.account), thread: String(input.thread), parent: String(input.parent) };
}

export function replyRecovery(store: Store, clock = REPLY_CLOCK) {
  const active = `${VALID} AND recovery.expires_at > (${clock})`;
  const values = (session: string, key: Key) => [session, key.receipt, key.account, key.thread, key.parent];
  const read = async (session: string, key: Key): Promise<Copy | undefined> => (await store.rows<Copy>(
    `SELECT recovery.words, recovery.quote_patch, recovery.quote_omitted, recovery.expires_at, recovery.replacement,
      (${clock}) AS checked_at ${active}`, ...values(session, key),
  ))[0];
  const check = (session: string, key: Key, replacement: string | null) => stillTrue(
    `SELECT 1 ${active} AND recovery.replacement IS ?`, [...values(session, key), replacement],
  );
  return {
    read,
    check,
    async prune() {
      await store.land([{ sql: `DELETE FROM effects_reply_recovery WHERE expires_at <= (${clock})`, values: [] }]);
    },
    stage(session: string, key: Key, draft: string, version: string, words: string, quotePatch: string | null, quoteOmitted: boolean): Write {
      // This write lands with the send claim. The words stay invisible
      // until that same claim settles for this conversation.
      return { sql: `WITH captured(at) AS (SELECT (${clock}))
          INSERT INTO effects_reply_recovery (receipt, account, thread, parent, draft, version, words, quote_patch, quote_omitted, expires_at)
          SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', at, '+${LIFETIME / 1000} seconds')
          FROM captured WHERE EXISTS (SELECT 1 FROM access_sessions WHERE id = ?)`,
        values: [key.receipt, key.account, key.thread, key.parent, draft, version, words, quotePatch, Number(quoteOmitted), session] };
    },
    work: {
      async brief_reply_recovery({ caller, input }) {
        if (caller.kind !== 'you') return { answer: absent };
        const key = recoveryKey(input);
        const row = await read(caller.session, key);
        if (row === undefined) return { answer: absent };
        return { answer: { result: 'recovery', description: 'The kept reply edits are available.', words: row.words,
          quote_patch: row.quote_patch, quote_omitted: row.quote_omitted === 1, expires_at: row.expires_at,
          remaining_ms: Date.parse(row.expires_at) - Date.parse(row.checked_at) },
          finalCheck: stillTrue(`SELECT 1 ${active}`, values(caller.session, key)) };
      },
      async brief_reply_recovery_discard({ caller, input }) {
        if (caller.kind !== 'you') return { answer: absent };
        const key = recoveryKey(input);
        if (await read(caller.session, key) === undefined) return { answer: absent };
        return { answer: { result: 'discarded', description: 'Your kept reply edits were discarded.' }, writes: [
          stillTrue(`SELECT 1 ${active}`, values(caller.session, key)), clearReplyRecovery(key.receipt),
        ] };
      },
    } satisfies Readonly<Record<string, Work>>,
  };
}

export function clearReplyRecovery(receipt: string): Write {
  return { sql: 'DELETE FROM effects_reply_recovery WHERE receipt = ?', values: [receipt] };
}

export const eraseRecoveryForMailbox = (account: string): Write =>
  ({ sql: 'DELETE FROM effects_reply_recovery WHERE account = ?', values: [account] });

export const eraseAllRecovery: Write = { sql: 'DELETE FROM effects_reply_recovery', values: [] };
