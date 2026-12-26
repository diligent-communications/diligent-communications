import type { Operation, Work } from '../../../contracts/operation.ts';
import { smsTextField, smsUnavailable } from './sms.ts';
import type { smsOutbox } from './sms.ts';
import { field, smsScope, sourceFields } from './sms-preview.ts';

// The released proposal table is retained as history. V2 proposals use the
// shared Effects outbox and acquire a session only when the owner approves.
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

const results = {
  prepared: 'The exact text is waiting for owner review.',
  listed: 'The waiting proposed texts were listed.',
  action: 'The exact waiting proposal was read.',
  approved: 'The exact proposed text was approved and queued.',
  denied: 'The proposed text was denied and scrubbed.',
  changed_since: 'The proposed text or its verified source changed. Review it again.',
  unknown_action: 'No waiting proposal has that ID.',
  no_line: 'Choose one verified original, recipient and paired line.',
  too_many: 'Twenty proposals are already waiting.',
  unresolved: 'A text from this original still has an unresolved send status.',
  unavailable: smsUnavailable,
} as const;
const decisionResults = { approved: results.approved, denied: results.denied, changed_since: results.changed_since,
  unknown_action: results.unknown_action, unresolved: results.unresolved, unavailable: smsUnavailable };
const action = field('The proposed text ID.');
const prepareRead = { ...smsScope, level: 'prepare', agent_standing: true, changes: false, request_id: false, bookkeeping: true } as const;

export const textActionOperations: readonly Operation[] = [
  { ...smsScope, name: 'text_action_prepare', level: 'prepare', agent_standing: true, changes: true, request_id: true,
    meaning: 'Propose one exact text for the owner to review.',
    input: { ...sourceFields, line: field('The selected sending line.', 100, false),
      to: field('The selected recipient.', 16, false), text: smsTextField },
    results: { prepared: results.prepared, no_line: results.no_line, too_many: results.too_many, unavailable: smsUnavailable },
    not_kept: ['unavailable'], refusals: ['too_many'] },
  { ...prepareRead, name: 'text_action_list', meaning: 'List proposals visible to this owner or maker.', input: {},
    results: { listed: results.listed, unavailable: smsUnavailable } },
  { ...prepareRead, name: 'text_action_get', meaning: 'Read an exact proposal visible to this owner or maker.', input: { action },
    results: { action: results.action, unknown_action: results.unknown_action, unavailable: smsUnavailable } },
  { ...smsScope, name: 'text_action_decide', level: 'you', changes: true, request_id: true,
    meaning: 'Approve or deny one exact version of a proposed text.',
    input: { action, digest: field('The reviewed proposal digest.', 64),
      version: { kind: 'count', meaning: 'The reviewed proposal version.', required: true, min: 1, max: 2_147_483_647 },
      decision: { kind: 'choice', required: true, choices: ['approve', 'deny'], meaning: 'Approve or deny the reviewed text.' } },
    results: decisionResults,
    not_kept: ['unavailable'] },
];

export function textActionWork(outbox: ReturnType<typeof smsOutbox>): Record<string, Work> {
  return {
    text_action_prepare: outbox.enabled((call) => outbox.prepare(call, results)),
    text_action_list: outbox.enabled((call) => outbox.listProposals(call, results)),
    text_action_get: outbox.enabled((call) => outbox.getProposal(call, results)),
    text_action_decide: outbox.enabled((call) => call.input.decision === 'approve'
      ? outbox.approve(call, true, decisionResults) : outbox.deny(call, decisionResults)),
  };
}
