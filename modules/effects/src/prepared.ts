import type { Operation, Outcome, Work, Write } from '../../../contracts/operation.ts';
import { whoOf } from '../../../contracts/who.ts';
import type { Connections } from '../../connections/src/connections.ts';
import { stillTrue } from '../../store/src/store.ts';
import type { Store } from '../../store/src/store.ts';
import { DRAFT_LIMITS, draftAddresses } from './message.ts';

export const PREPARED_WORDS_LIMIT = 10_000;
const WAITING_LIMIT = 100;
const WAITING_MS = 30 * 24 * 60 * 60_000;
const KINDS = ['reply', 'reply_all', 'forward'] as const;
const ACCOUNT = /^[0-9a-f]{16}$/;
const MAIL_ID = /^[A-Za-z0-9_-]{1,200}$/;
const ACTION_ID = /^[0-9a-f-]{36}$/;
const account = { kind: 'text', required: true, max: 64, meaning: 'The mailbox ID from account_list.' } as const;
const thread = { kind: 'text', required: true, max: 200, meaning: 'The conversation ID from Mail.' } as const;
export const preparedId = { kind: 'text', required: true, max: 36, meaning: 'The prepared reply ID from action_list or action_prepare.' } as const;

const results = {
  prepared: 'A reply or forward is waiting for the owner.',
  listed: 'The IDs of the prepared replies waiting for the owner.',
  action: 'A prepared reply or forward waiting for the owner.',
  discarded: 'The prepared reply was erased. No Gmail draft was changed.',
  unknown_action: 'No waiting prepared reply has that ID.',
  already_prepared: 'A prepared reply is already waiting in this conversation.',
  too_many: 'This mailbox already has 100 waiting prepared replies.',
  too_long: 'Use up to 10,000 characters and 100 forward addresses.',
  mailbox_unavailable: 'This mailbox is not connected for composing mail.',
} as const;

export const preparedOperations: readonly Operation[] = [
  {
    name: 'action_prepare', part: 'effects', level: 'prepare', changes: true, request_id: true,
    meaning: 'Propose a reply or forward for the owner. Nothing is written to Gmail.',
    input: {
      account, thread, message: { ...thread, meaning: 'The message ID from that conversation.' },
      kind: { kind: 'choice', required: true, choices: KINDS, meaning: 'Reply, reply all, or forward.' },
      words: { kind: 'text', required: true, max: 65_536, lines: 'many', keep_space: true, meaning: 'Only the new words, up to 10,000 characters.' },
      to: { kind: 'text', required: false, max: 25_600, meaning: 'Only for a forward. Bare mail addresses separated by commas.' },
    },
    results: { prepared: results.prepared, too_long: results.too_long, too_many: results.too_many, already_prepared: results.already_prepared, mailbox_unavailable: results.mailbox_unavailable },
  },
  {
    name: 'action_list', part: 'effects', level: 'read', changes: false, request_id: false,
    meaning: 'List waiting prepared reply IDs, optionally for one mailbox or conversation.',
    input: { account: { ...account, required: false }, thread: { ...thread, required: false } },
    results: { listed: results.listed },
  },
  {
    name: 'action_get', part: 'effects', level: 'prepare', changes: false, request_id: false,
    meaning: 'Read a waiting prepared reply or forward.',
    input: { action: preparedId },
    results: { action: results.action, unknown_action: results.unknown_action },
  },
  {
    name: 'action_discard', part: 'effects', level: 'you', changes: true, request_id: true,
    meaning: 'Erase a prepared reply without changing any draft already in Gmail.',
    input: { action: preparedId },
    results: { discarded: results.discarded, unknown_action: results.unknown_action },
  },
];

// Only waiting replies are stored here. The operation door's saved answer
// is the receipt, and lands in the same transaction that erases this row.
export const preparedStep = [
  `CREATE TABLE effects_prepared_replies (
    id TEXT PRIMARY KEY, account TEXT NOT NULL, thread TEXT NOT NULL, message TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('reply', 'reply_all', 'forward')),
    who TEXT NOT NULL, words TEXT NOT NULL CHECK (length(words) BETWEEN 1 AND 10000),
    forward_to TEXT CHECK (forward_to IS NULL OR (kind = 'forward' AND length(forward_to) <= 25600)),
    made_at TEXT NOT NULL, expires_at TEXT NOT NULL, attempt TEXT,
    UNIQUE (account, thread)
  ) STRICT`,
  'CREATE INDEX effects_prepared_expiry ON effects_prepared_replies (expires_at)',
] as const;

type Prepared = {
  id: string; account: string; thread: string; message: string;
  kind: (typeof KINDS)[number]; who: string; words: string; forward_to: string | null;
  made_at: string; attempt: string | null;
};

function says(result: keyof typeof results, fields: Record<string, unknown> = {}, writes?: Write[]): Outcome {
  return { answer: { ...fields, result, description: results[result] }, ...(writes === undefined ? {} : { writes }) };
}

function invalid(description: string): Outcome {
  return { answer: { result: 'invalid_input', description } };
}

export async function preparedReply(store: Store, id: string, now: Date): Promise<Prepared | undefined> {
  if (!ACTION_ID.test(id)) return undefined;
  return (await store.rows<Prepared>('SELECT * FROM effects_prepared_replies WHERE id = ? AND expires_at > ?', id, now.toISOString()))[0];
}

export async function reservePreparedReply(store: Store, id: string, account: string, attempt: string, now: Date, connected: Write): Promise<boolean> {
  const available = 'FROM effects_prepared_replies WHERE id = ? AND account = ? AND attempt IS NULL AND expires_at > ?';
  return (await store.land([
    connected,
    stillTrue(`SELECT 1 ${available}`, [id, account, now.toISOString()]),
    { sql: 'UPDATE effects_prepared_replies SET attempt = ? WHERE id = ? AND account = ?', values: [attempt, id, account] },
  ])) === 'landed';
}

export function finishPreparedReply(id: string, account: string, attempt: string, created: boolean): Write {
  return {
    sql: `${created ? 'DELETE FROM effects_prepared_replies' : 'UPDATE effects_prepared_replies SET attempt = NULL'} WHERE id = ? AND account = ? AND attempt = ?`,
    values: [id, account, attempt],
  };
}

export async function prunePreparedReplies(store: Store, now: Date): Promise<void> {
  await store.land([{ sql: 'DELETE FROM effects_prepared_replies WHERE expires_at <= ?', values: [now.toISOString()] }]);
}

export function preparedWork(store: Store, connections: Connections): Readonly<Record<string, Work>> {
  return {
    async action_prepare({ caller, input, now }) {
      const account = String(input.account);
      const thread = String(input.thread);
      const message = String(input.message);
      const kind = String(input.kind);
      const words = String(input.words);
      if (!ACCOUNT.test(account) || !MAIL_ID.test(thread) || !MAIL_ID.test(message)) return invalid('Give the mailbox, conversation and message IDs.');
      if (kind !== 'forward' && input.to !== undefined) return invalid('Only a forward can take addresses.');
      if (words.trim() === '') return invalid('Give the new words of the prepared reply.');
      const addresses = input.to === undefined ? [] : draftAddresses(String(input.to));
      if (addresses === null) return invalid('Forward addresses must be bare ASCII mail addresses.');
      if (Array.from(words).length > PREPARED_WORDS_LIMIT || addresses.length > DRAFT_LIMITS.recipients) return says('too_long');
      const eligible = await connections.draftAccounts();
      if (!eligible.ids.includes(account)) return says('mailbox_unavailable');
      const at = now.toISOString();
      const sameThread = 'account = ? AND thread = ?';
      const waiting = 'FROM effects_prepared_replies WHERE account = ? AND expires_at > ?';
      const [row] = await store.rows<{ total: number; in_thread: number }>(`SELECT COUNT(*) AS total, COUNT(CASE WHEN thread = ? THEN 1 END) AS in_thread ${waiting}`, thread, account, at);
      if (row!.in_thread > 0) return says('already_prepared');
      if (row!.total >= WAITING_LIMIT) return says('too_many');
      const id = crypto.randomUUID();
      return says('prepared', { action: id }, [
        eligible.check(account),
        stillTrue(`SELECT 1 WHERE (SELECT COUNT(*) ${waiting}) < ?`, [account, at, WAITING_LIMIT]),
        { sql: `DELETE FROM effects_prepared_replies WHERE ${sameThread} AND expires_at <= ?`, values: [account, thread, at] },
        { sql: 'INSERT INTO effects_prepared_replies (id, account, thread, message, kind, who, words, forward_to, made_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          values: [id, account, thread, message, kind, whoOf(caller), words,
            input.to === undefined ? null : addresses.join(', '), at, new Date(now.getTime() + WAITING_MS).toISOString()] },
      ]);
    },
    async action_list({ input, now }) {
      const { account, thread } = input as { account?: string; thread?: string };
      if (account !== undefined && !ACCOUNT.test(account)) return invalid('Give a mailbox ID.');
      if (thread !== undefined && (account === undefined || !MAIL_ID.test(thread))) return invalid('Give a conversation ID with its mailbox.');
      const { ids } = await connections.draftAccounts();
      const eligible = account === undefined ? new Set(ids) : new Set(ids.filter((id) => id === account));
      if (eligible.size === 0) return says('listed', { actions: [] });
      const rows = await store.rows<{ id: string; account: string }>(
        `SELECT id, account FROM effects_prepared_replies WHERE expires_at > ? AND (account = ? OR ? IS NULL)
         AND (thread = ? OR ? IS NULL) ORDER BY made_at, id`,
        now.toISOString(), account ?? null, account ?? null, thread ?? null, thread ?? null,
      );
      return says('listed', { actions: rows.filter((row) => eligible.has(row.account)).map((row) => row.id) });
    },
    async action_get({ input, now }) {
      const row = await preparedReply(store, String(input.action), now);
      if (row === undefined || !(await connections.draftAccounts()).ids.includes(row.account)) return says('unknown_action');
      const { id, words, who, account, thread, message, kind, forward_to, made_at, attempt } = row;
      return says('action', { action: id, account, thread, message, kind, words, by: who, prepared_at: made_at,
        ...(forward_to === null ? {} : { to: forward_to }), save_uncertain: attempt !== null });
    },
    async action_discard({ input, now }) {
      const row = await preparedReply(store, String(input.action), now);
      if (row === undefined) return says('unknown_action');
      return says('discarded', { action: row.id }, [
        stillTrue('SELECT 1 FROM effects_prepared_replies WHERE id = ?', [row.id]),
        { sql: 'DELETE FROM effects_prepared_replies WHERE id = ?', values: [row.id] },
      ]);
    },
  };
}
