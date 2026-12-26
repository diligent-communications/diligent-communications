import { DOOR_OFF } from '../../../contracts/operation.ts';
import type { KeptAnswerCheck, Operation, Work } from '../../../contracts/operation.ts';
import { SMS_MAX_PARTS } from '../../../contracts/sms-send.ts';
import { stillTrue } from '../../store/src/store.ts';
import { smsUnavailable } from './sms.ts';
import type { smsOutbox } from './sms.ts';
import { field, smsScope } from './sms-preview.ts';

const device = { ...smsScope, level: 'you', device: true, door: 'texts' } as const;
const protocol = { kind: 'count', meaning: 'Hosted SMS protocol version 2.', required: true, min: 2, max: 2 } as const;
const pair = { protocol, intent: field('The queued intent ID.'), attempt: field('The exact attempt ID.') } as const;
const read = { ...device, changes: false, request_id: false, bookkeeping: true } as const;
const write = { ...device, changes: true, request_id: true, refusals: ['refused'], not_kept: ['unavailable'] } as const;
const shared = { unavailable: smsUnavailable, [DOOR_OFF]: 'The Texts door is off for this phone.',
  not_found: 'No waiting text matched.', refused: 'This text does not belong to this phone or payload.' } as const;

export const textSendPendingOperation = {
  ...read, name: 'text_send_pending', meaning: 'List approved texts waiting for this phone.',
  input: { protocol }, results: { listed: 'The waiting texts were listed.', ...shared },
} as const satisfies Operation;
export const textSendReadOperation = {
  ...read, name: 'text_send_read', meaning: 'Read the exact saved text before requesting a claim.',
  input: pair, results: { read: 'The exact queued text was read.', ...shared },
} as const satisfies Operation;
export const textSendClaimOperation = {
  ...write, name: 'text_send_claim', meaning: 'Claim the exact saved text once before calling the carrier.',
  input: { ...pair, digest: field('The exact saved job digest.', 64),
    part_count: { kind: 'count', meaning: 'Number of planned carrier SMS parts.', required: true, min: 1, max: SMS_MAX_PARTS } },
  results: { claimed: 'This phone holds the one grant to submit this text.', already_claimed: 'The one claim was taken.',
    expired: 'The pickup window ended.', revoked: 'The approved sign-in or pairing ended.', cancelled: 'The owner cancelled this text.', ...shared },
} as const satisfies Operation;
export const textSendDispositionOperation = {
  ...read, name: 'text_send_disposition', meaning: 'Reconcile one saved attempt without granting permission to send.',
  input: pair, results: { kept: 'The attempt is queued or awaiting evidence.', retired: 'The attempt has closed.', ...shared },
} as const satisfies Operation;
export const textSendSettleOperation = {
  ...write, name: 'text_send_settle', meaning: 'Settle the first evidence for one claimed attempt.',
  input: { ...pair, evidence: field('The exact carrier evidence JSON, omitted when unknown.', 16_384, false) },
  results: { settled: 'The attempt evidence is settled.', conflict: 'Different evidence was already settled for this attempt.', ...shared },
} as const satisfies Operation;

export const smsDeviceOperations: readonly Operation[] = [
  textSendPendingOperation, textSendReadOperation, textSendClaimOperation, textSendDispositionOperation, textSendSettleOperation,
];

export function smsDeviceKeptChecks(outbox: ReturnType<typeof smsOutbox>, enabled = false): Readonly<Record<string, KeptAnswerCheck>> {
  return Object.fromEntries(smsDeviceOperations.filter(({ request_id }) => request_id).map(({ name }) => [
    name,
    async (call, kept) => enabled && name === 'text_send_settle' ? outbox.settleReplay(call, kept) : ({
      guard: stillTrue('SELECT 1', []),
      ...(!enabled ? { refusal: { result: 'unavailable', description: smsUnavailable } }
        : name === 'text_send_claim' && kept?.result === 'claimed'
          ? { refusal: { result: 'already_claimed', description: textSendClaimOperation.results.already_claimed } } : {}),
    }),
  ] satisfies [string, KeptAnswerCheck]));
}

export function smsDeviceWork(outbox: ReturnType<typeof smsOutbox>): Record<string, Work> {
  return {
    text_send_pending: outbox.enabled((call) => outbox.deviceRead(call, 'pending', textSendPendingOperation.results)),
    text_send_read: outbox.enabled((call) => outbox.deviceRead(call, 'read', textSendReadOperation.results)),
    text_send_claim: outbox.enabled((call) => outbox.claim(call, textSendClaimOperation.results)),
    text_send_disposition: outbox.enabled((call) => outbox.deviceRead(call, 'disposition', textSendDispositionOperation.results)),
    text_send_settle: outbox.enabled((call) => outbox.settle(call, textSendSettleOperation.results)),
  };
}
