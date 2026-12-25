import type { Operation, Outcome, Work, Write } from '../../../contracts/operation.ts';
import { areSmsFiles, isSmsText, SMS_MAX_ATTACHMENTS_TEXT, SMS_MAX_TEXT_BYTES, smsFileDigestMatches } from '../../../contracts/sms-send.ts';
import type { SmsFile } from '../../../contracts/sms-send.ts';
import { isRecord } from '../../../contracts/record-fields.ts';
import { isId } from '../../../contracts/who.ts';
import { stillTrue } from '../../store/src/store.ts';
import type { Store } from '../../store/src/store.ts';
import { smsSendOperation } from './sms.ts';
import type { smsOutbox } from './sms.ts';
import type { LocalSms } from './sms-preview.ts';

type SmsOutbox = ReturnType<typeof smsOutbox>;

// One agent proposes the exact text; the owner decides on the exact digest.
// The proposal is private and expires, and the decision is the only submission.
export const TEXT_ACTION_WAITING_MS = 15 * 60 * 1_000;
export const TEXT_ACTION_LIMIT = 20;

export const textActionStep = [
  `CREATE TABLE effects_text_actions (
    id TEXT PRIMARY KEY NOT NULL, made_by TEXT NOT NULL, made_by_name TEXT NOT NULL,
    payload TEXT NOT NULL, digest TEXT NOT NULL,
    made_at TEXT NOT NULL, expires_at TEXT NOT NULL,
    decision TEXT CHECK (decision IS NULL OR decision IN ('approved', 'denied')),
    decided_at TEXT, submitted_intent TEXT
  ) STRICT`,
  'CREATE INDEX effects_text_actions_expiry ON effects_text_actions (expires_at)',
] as const;

const SCRUBBED_PAYLOAD = '{}';
const DATABASE_NOW = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";
const ACTION_ID = /^[0-9a-f-]{36}$/;
const actionId = { kind: 'text', required: true, max: 36, meaning: 'The proposed text ID from text_action_prepare or text_action_list.' } as const;
const origin = { kind: 'choice', required: true, choices: ['conversation', 'brief_text', 'call'],
  meaning: 'Where the text comes from: a Texts conversation, a Brief text, or a call.' } as const;
const optionalId = (meaning: string) => ({ kind: 'text', required: false, max: 200, meaning } as const);

const results = {
  prepared: 'The exact text is waiting for the owner. Nothing was sent.',
  listed: 'The proposed text IDs waiting, without their words.',
  action: 'One proposed text waiting for the owner.',
  approved: 'The owner approved this exact text and it was queued.',
  denied: 'The owner denied this exact text. Nothing was sent.',
  already_decided: 'The owner already decided this proposed text.',
  changed_since: 'The proposal or the decision is not the one displayed. Read it again.',
  unknown_action: 'No waiting proposed text has that ID.',
  missing: 'The exact original is unavailable.',
  group: 'The original has no single verified counterpart. Choose the exact line and recipient.',
  no_line: 'No verified paired sending line matches that original, line and number.',
  too_long: 'The words are longer than a text may be.',
  attachments_refused: 'An attachment is not an allowed PDF, or the set is over its count or size limit.',
  too_many: 'Too many proposed texts are waiting. Decide or let some expire.',
  unavailable: 'Outbound text sending is unavailable on this install.',
} as const;

export const textActionOperations: readonly Operation[] = [
  {
    name: 'text_action_prepare', part: 'effects', level: 'prepare', changes: true, request_id: true,
    meaning: 'Propose one exact text, with any PDFs, for the owner to approve. Nothing is sent.',
    input: {
      origin,
      line: optionalId('The exact sending line, when more than one is verified.'),
      to: { kind: 'text', required: false, max: 16, meaning: 'The exact recipient number, when more than one is verified.' },
      thread: optionalId('The exact Texts thread for a conversation.'),
      message: optionalId('The exact captured text for a conversation or Brief text.'),
      matter: optionalId('The Brief matter the text is linked to.'),
      call: optionalId('The exact captured call.'),
      text: { kind: 'text', required: false, min: 0, max: SMS_MAX_TEXT_BYTES, lines: 'many', keep_space: true,
        meaning: 'The exact words. Empty is allowed only with a PDF.' },
      attachments: { kind: 'text', required: false, max: SMS_MAX_ATTACHMENTS_TEXT,
        meaning: 'The ordered PDF attachments as a JSON list, when any.' },
    },
    results: { prepared: results.prepared, missing: results.missing, group: results.group, no_line: results.no_line,
      too_long: results.too_long, attachments_refused: results.attachments_refused,
      too_many: results.too_many, unavailable: results.unavailable },
  },
  {
    name: 'text_action_list', part: 'effects', level: 'read', changes: false, request_id: false,
    meaning: 'List the proposed text IDs waiting. An agent sees only its own.',
    input: {},
    results: { listed: results.listed },
  },
  {
    name: 'text_action_get', part: 'effects', level: 'prepare', changes: false, request_id: false,
    meaning: 'Read one waiting proposed text exactly. An agent reads only its own.',
    input: { action: actionId },
    results: { action: results.action, unknown_action: results.unknown_action },
  },
  {
    name: 'text_action_decide', part: 'effects', level: 'you', changes: true, request_id: true,
    meaning: 'Approve or deny one exact proposed text. Approval sends it through the shared outbox.',
    input: {
      action: actionId,
      digest: { kind: 'text', required: true, max: 64, meaning: 'The digest text_action_get showed with this proposal.' },
      decision: { kind: 'choice', required: true, choices: ['approve', 'deny'], meaning: 'Approve exactly this payload, or deny it.' },
    },
    results: { denied: results.denied, already_decided: results.already_decided, changed_since: results.changed_since,
      unknown_action: results.unknown_action, ...smsSendOperation.results },
    refusals: smsSendOperation.refusals,
    not_kept: ['unavailable', 'changed_since'],
  },
];

type Row = {
  id: string; made_by: string; made_by_name: string; payload: string; digest: string;
  made_at: string; expires_at: string; decision: string | null; decided_at: string | null; submitted_intent: string | null;
};

type Payload = {
  origin: string;
  line: string;
  phone: string;
  sender_binding: string;
  to: string;
  revision: string;
  text: string;
  thread?: string;
  message?: string;
  matter?: string;
  call?: string;
  attachments?: SmsFile[];
};

function says(result: string, fields: Record<string, unknown> = {}, writes?: Write[]): Outcome {
  const description = (results as Record<string, string>)[result] ?? 'The install answered.';
  return { answer: { result, description, ...fields }, ...(writes === undefined ? {} : { writes }) };
}

function sha256(text: string): Promise<string> {
  return crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)).then((hash) =>
    [...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, '0')).join(''));
}

function filesOf(value: unknown): SmsFile[] | null {
  if (value === undefined) return [];
  if (typeof value !== 'string') return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return areSmsFiles(parsed)
      ? parsed.map(({ name, mime, size, digest, data }) => ({ name, mime, size, digest, data }))
      : null;
  } catch {
    return null;
  }
}

function waiting(row: Row | undefined, now: Date): boolean {
  return row !== undefined && row.decision === null && row.expires_at > now.toISOString();
}

// Clear every private payload that is decided or past its 15-minute window.
// The row stays as history with valid JSON, so later json_extract reads are safe.
export function textActionSweepWrite(at: string): Write {
  return {
    sql: `UPDATE effects_text_actions SET payload = ? WHERE payload <> ? AND (decision IS NOT NULL OR expires_at <= ?)`,
    values: [SCRUBBED_PAYLOAD, SCRUBBED_PAYLOAD, at],
  };
}

export async function sweepTextActions(store: Store, now: Date): Promise<void> {
  await store.land([textActionSweepWrite(now.toISOString())]);
}

export function textActionWork(store: Store, outbox: SmsOutbox, sms?: LocalSms): Readonly<Record<string, Work>> {
  return {
    async text_action_prepare({ caller, input, now }) {
      await sweepTextActions(store, now);
      if (sms === undefined) return says('unavailable');
      const text = typeof input.text === 'string' ? input.text : '';
      const files = filesOf(input.attachments);
      if (files === null) return says('attachments_refused');
      for (const file of files) {
        if (!await smsFileDigestMatches(file)) return says('attachments_refused');
      }
      if (new TextEncoder().encode(text).length > SMS_MAX_TEXT_BYTES) return says('too_long');
      if (!(files.length > 0 ? text === '' || isSmsText(text) : isSmsText(text))) return says('missing');
      const at = now.toISOString();
      const [active] = await store.rows<{ count: number }>(
        'SELECT COUNT(*) AS count FROM effects_text_actions WHERE decision IS NULL AND expires_at > ?', at);
      if ((active?.count ?? 0) >= TEXT_ACTION_LIMIT) return says('too_many');
      const previewInput: Record<string, unknown> = { origin: input.origin };
      for (const field of ['line', 'thread', 'message', 'matter', 'call'] as const) {
        if (input[field] !== undefined) previewInput[field] = input[field];
      }
      const previewed = await sms.preview({ caller, now, input: previewInput });
      const preview = previewed.answer;
      if (preview.result !== 'eligible') {
        return says(preview.result === 'group' ? 'group' : preview.result === 'no_line' ? 'no_line' : 'missing');
      }
      const choices = Array.isArray(preview.choices) ? preview.choices.filter(isRecord) : [];
      const line = typeof input.line === 'string' ? input.line : undefined;
      const to = typeof input.to === 'string' ? input.to : undefined;
      const possible = choices.filter((choice) => (line === undefined || choice.line === line) && (to === undefined || choice.to === to));
      if (possible.length === 0) return says('no_line');
      if (possible.length > 1) return says('group');
      const chosen = possible[0];
      if (typeof preview.key !== 'string' || typeof preview.sourceLine !== 'string' ||
          !isId(chosen.line) || !isId(chosen.phone) || !isId(chosen.sender_binding) ||
          typeof chosen.to !== 'string' || !isId(chosen.revision) || !isRecord(preview.origin) ||
          typeof preview.origin.kind !== 'string') {
        return says('group');
      }
      const payload: Payload = {
        origin: preview.origin.kind,
        line: chosen.line,
        phone: chosen.phone,
        sender_binding: chosen.sender_binding,
        to: chosen.to,
        revision: chosen.revision,
        text,
      };
      // The original, exactly as text_send names it, in one fixed order.
      const source = preview.origin;
      if (source.kind === 'conversation') {
        if (typeof source.thread === 'string') payload.thread = source.thread;
        else if (typeof source.message === 'string') payload.message = source.message;
      } else if (source.kind === 'brief_text') {
        if (typeof source.matter === 'string') payload.matter = source.matter;
        if (typeof source.message === 'string') payload.message = source.message;
        if (typeof source.thread === 'string') payload.thread = source.thread;
      } else if (source.kind === 'call') {
        if (typeof source.call === 'string') payload.call = source.call;
        if (typeof source.matter === 'string') payload.matter = source.matter;
      }
      if (files.length > 0) payload.attachments = files;
      const payloadJson = JSON.stringify(payload);
      const digest = await sha256(payloadJson);
      const id = crypto.randomUUID();
      const expiresAt = new Date(now.getTime() + TEXT_ACTION_WAITING_MS).toISOString();
      const madeBy = caller.kind === 'agent' ? caller.id : 'you';
      const madeByName = caller.kind === 'agent' ? caller.name : 'you';
      return says('prepared', { action: id, digest }, [
        stillTrue('SELECT 1 WHERE (SELECT COUNT(*) FROM effects_text_actions WHERE decision IS NULL AND expires_at > ?) < ?', [at, TEXT_ACTION_LIMIT]),
        { sql: `INSERT INTO effects_text_actions (id, made_by, made_by_name, payload, digest, made_at, expires_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)`, values: [id, madeBy, madeByName, payloadJson, digest, at, expiresAt] },
      ]);
    },

    async text_action_list({ caller, now }) {
      await sweepTextActions(store, now);
      const mine = caller.kind === 'agent';
      const rows = await store.rows<Pick<Row, 'id' | 'made_at' | 'expires_at' | 'digest' | 'made_by_name'> & {
        origin: string | null; line: string | null; to: string | null; thread: string | null;
        message: string | null; matter: string | null; call: string | null }>(
        `SELECT id, made_at, expires_at, digest, made_by_name,
           json_extract(CASE WHEN json_valid(payload) THEN payload ELSE '{}' END, '$.origin') AS origin,
           json_extract(CASE WHEN json_valid(payload) THEN payload ELSE '{}' END, '$.line') AS line,
           json_extract(CASE WHEN json_valid(payload) THEN payload ELSE '{}' END, '$.to') AS "to",
           json_extract(CASE WHEN json_valid(payload) THEN payload ELSE '{}' END, '$.thread') AS thread,
           json_extract(CASE WHEN json_valid(payload) THEN payload ELSE '{}' END, '$.message') AS message,
           json_extract(CASE WHEN json_valid(payload) THEN payload ELSE '{}' END, '$.matter') AS matter,
           json_extract(CASE WHEN json_valid(payload) THEN payload ELSE '{}' END, '$.call') AS call
         FROM effects_text_actions
         WHERE expires_at > ? AND decision IS NULL AND (made_by = ? OR ? = 0)
         ORDER BY made_at, id LIMIT ?`,
        now.toISOString(), mine ? caller.id : '', mine ? 1 : 0, TEXT_ACTION_LIMIT);
      return says('listed', { actions: rows.map(({ id, made_at, expires_at, digest, made_by_name, origin, line, to,
        thread, message, matter, call }) => ({ action: id, made_at, expires_at, digest, by: made_by_name,
        origin, line, to, thread, message, matter, call })) });
    },

    async text_action_get({ caller, input, now }) {
      await sweepTextActions(store, now);
      if (typeof input.action !== 'string' || !ACTION_ID.test(input.action)) return says('unknown_action');
      const [row] = await store.rows<Row>('SELECT * FROM effects_text_actions WHERE id = ?', input.action);
      if (!waiting(row, now) || (caller.kind === 'agent' && row!.made_by !== caller.id)) return says('unknown_action');
      let payload: Payload;
      try {
        payload = JSON.parse(row!.payload) as Payload;
      } catch {
        return says('unknown_action');
      }
      return says('action', {
        action: row!.id, made_at: row!.made_at, expires_at: row!.expires_at, digest: row!.digest, by: row!.made_by_name,
        origin: payload.origin, line: payload.line, to: payload.to, text: payload.text,
        attachments: (payload.attachments ?? []).map(({ name, mime, size, digest }) => ({ name, mime, size, digest })),
      });
    },

    async text_action_decide({ caller, input, now }) {
      if (caller.kind !== 'you') {
        return { answer: { result: 'not_allowed', description: 'Only the person decides a proposed text.' } };
      }
      await sweepTextActions(store, now);
      if (typeof input.action !== 'string' || !ACTION_ID.test(input.action)) return says('unknown_action');
      if (typeof input.digest !== 'string' || (input.decision !== 'approve' && input.decision !== 'deny')) {
        return { answer: { result: 'invalid_input', description: 'Give the displayed digest and approve or deny.' } };
      }
      const [row] = await store.rows<Row>('SELECT * FROM effects_text_actions WHERE id = ?', input.action);
      if (row === undefined) return says('unknown_action');
      if (row.decision !== null) return says('already_decided', { decision: row.decision });
      if (row.expires_at <= now.toISOString()) return says('unknown_action');
      // The displayed proposal is the one decided: a changed payload is not approved by habit.
      if (row.digest !== input.digest) return says('changed_since');
      const at = now.toISOString();
      if (input.decision === 'deny') {
        return says('denied', { action: row.id }, [
          stillTrue(`SELECT 1 FROM effects_text_actions WHERE id = ? AND decision IS NULL AND payload = ? AND expires_at > ${DATABASE_NOW}`, [row.id, row.payload]),
          { sql: 'UPDATE effects_text_actions SET decision = ?, decided_at = ?, payload = ? WHERE id = ? AND decision IS NULL',
            values: ['denied', at, SCRUBBED_PAYLOAD, row.id] },
        ]);
      }
      let payload: Payload;
      try {
        payload = JSON.parse(row.payload) as Payload;
      } catch {
        return says('changed_since');
      }
      // One intent and one request ID for this proposal: a repeated decision
      // finds the same attempt instead of sending a second text.
      // text_send takes attachments as the same JSON list the owner reviewed.
      const intent = `textaction${row.id.replaceAll('-', '')}`;
      const sendInput: Record<string, unknown> = { ...payload, intent, request_id: `text-action.${row.id}`, confirm: true };
      if (payload.attachments !== undefined) sendInput.attachments = JSON.stringify(payload.attachments);
      const send = await outbox.work.text_send!({ caller, now, input: sendInput });
      if (send.answer.result !== 'accepted') return send;
      // The outbox writes land with the decision, in one transaction: the
      // text is never queued without its decision nor decided without it.
      return { ...send, writes: [
        ...(send.writes ?? []),
        stillTrue(`SELECT 1 FROM effects_text_actions WHERE id = ? AND decision IS NULL AND payload = ? AND expires_at > ${DATABASE_NOW}`, [row.id, row.payload]),
        { sql: 'UPDATE effects_text_actions SET decision = ?, decided_at = ?, submitted_intent = ?, payload = ? WHERE id = ? AND decision IS NULL',
          values: ['approved', at, intent, SCRUBBED_PAYLOAD, row.id] },
      ] };
    },
  };
}
