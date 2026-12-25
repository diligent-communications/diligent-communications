import { DOOR_OFF } from '../../../contracts/operation.ts';
import type { KeptAnswerCheck, Operation, Work } from '../../../contracts/operation.ts';
import { SMS_MAX_PARTS } from '../../../contracts/sms-send.ts';
import type { SmsReservedJob } from '../../../contracts/sms-send.ts';
import { isId } from '../../../contracts/who.ts';
import type { Caller } from '../../../contracts/who.ts';
import { stillTrue } from '../../store/src/store.ts';
import type { smsOutbox } from './sms.ts';

type SmsOutbox = ReturnType<typeof smsOutbox>;

// The paired phone is the caller: its token names the device, so no operation
// takes a phone ID from input. Every one is open to a capture device through
// the texts door, and each answer says only what the install decided.

const intent = { kind: 'text', meaning: 'The approved intent ID from pending.', required: false, max: 64 } as const;
const attempt = { kind: 'text', meaning: 'The attempt ID from pending.', required: false, max: 64 } as const;
const pair = { intent: { ...intent, required: true }, attempt: { ...attempt, required: true } } as const;
const doorOff = { [DOOR_OFF]: 'The texts door is off for this device.' } as const;

export const textSendPendingOperation = {
  name: 'text_send_pending', part: 'effects', level: 'you', device: true, door: 'texts',
  changes: false, request_id: false, bookkeeping: true,
  meaning: 'List the approved texts waiting for this phone, oldest first.',
  input: {},
  results: {
    listed: 'The waiting texts were listed.',
    refused: 'This phone cannot list text work now.',
    unavailable: 'The install cannot list text work now.',
    ...doorOff,
  },
  refusals: ['refused'],
} as const satisfies Operation;

export const textSendReserveOperation = {
  name: 'text_send_reserve', part: 'effects', level: 'you', device: true, door: 'texts',
  changes: true, request_id: true,
  meaning: 'Reserve the exact payload of one waiting text for this phone.',
  input: {
    ...pair,
    parts: { kind: 'text', meaning: 'The phone split of the words as a JSON list, when known.', required: false, max: 4_096 },
  },
  results: {
    reserved: 'The exact payload was reserved. Read it back before acknowledging it.',
    refused: 'The text is not this phone\'s to reserve now.',
    not_found: 'No waiting text has that intent and attempt.',
    changed_since: 'The text changed while it was reserved. Try again.',
    too_many_parts: 'The words split into more parts than a text may carry.',
    unavailable: 'The install cannot reserve text work now.',
    ...doorOff,
  },
  refusals: ['refused'],
  not_kept: ['unavailable', 'changed_since'],
} as const satisfies Operation;

export const textSendReadOperation = {
  name: 'text_send_read', part: 'effects', level: 'you', device: true, door: 'texts',
  changes: false, request_id: false,
  meaning: 'Read back the exact reserved payload, files included, before acknowledging it.',
  input: pair,
  results: {
    read: 'The exact reserved payload was read.',
    refused: 'This phone has no live reservation for that attempt.',
    not_found: 'No saved payload has that intent and attempt.',
    unavailable: 'The install cannot read text work now.',
    ...doorOff,
  },
} as const satisfies Operation;

export const textSendAckOperation = {
  name: 'text_send_ack', part: 'effects', level: 'you', device: true, door: 'texts',
  changes: true, request_id: true,
  meaning: 'Acknowledge the saved payload by its exact digest, adopting it for this phone.',
  input: { ...pair, digest: { kind: 'text', meaning: 'The digest of the saved payload.', required: true, max: 64 } },
  results: {
    adopted: 'The saved payload was adopted. The carrier handoff may be claimed.',
    refused: 'The acknowledged payload is not the reserved one.',
    not_found: 'No reserved payload has that intent and attempt.',
    changed_since: 'The text changed while it was adopted. Try again.',
    unavailable: 'The install cannot adopt text work now.',
    ...doorOff,
  },
  refusals: ['refused'],
  not_kept: ['unavailable', 'changed_since'],
} as const satisfies Operation;

export const textSendClaimOperation = {
  name: 'text_send_claim', part: 'effects', level: 'you', device: true, door: 'texts',
  changes: true, request_id: true,
  meaning: 'Claim the submission journal of the adopted text before handing it to the carrier.',
  input: pair,
  results: {
    claimed: 'The submission journal was claimed and saved by the phone.',
    refused: 'This phone cannot claim that attempt now.',
    not_found: 'No adopted attempt has that intent and attempt.',
    changed_since: 'The text changed while it was claimed. Try again.',
    unavailable: 'The install cannot claim text work now.',
    ...doorOff,
  },
  refusals: ['refused'],
  not_kept: ['unavailable', 'changed_since'],
} as const satisfies Operation;

export const textSendHandoffOperation = {
  name: 'text_send_handoff', part: 'effects', level: 'you', device: true, door: 'texts',
  changes: true, request_id: true,
  meaning: 'Hand the saved claimed text to the carrier once. A lost answer is never retried by the phone.',
  input: pair,
  results: {
    handed_off: 'The one carrier handoff was recorded.',
    refused: 'The handoff was already taken, or this phone cannot take it.',
    not_found: 'No claimed attempt has that intent and attempt.',
    changed_since: 'The text changed while it was handed off. The outcome is not proven.',
    unavailable: 'The install cannot hand off text work now.',
    ...doorOff,
  },
  refusals: ['refused'],
  not_kept: ['unavailable', 'changed_since'],
} as const satisfies Operation;

export const textSendSettleOperation = {
  name: 'text_send_settle', part: 'effects', level: 'you', device: true, door: 'texts',
  changes: true, request_id: true,
  meaning: 'Offer what the carrier proved for the handed-off text, or record that its outcome is unknown.',
  input: {
    ...pair,
    evidence: { kind: 'text', meaning: 'The exact receipt evidence as JSON, or absent when the outcome is unknown.', required: false, max: 16_384 },
  },
  results: {
    settled: 'The evidence was settled and the status saved.',
    refused: 'The evidence does not belong to that attempt.',
    not_found: 'No handed-off attempt has that intent and attempt.',
    changed_since: 'The install could not settle it yet. Offer the same evidence again.',
    unavailable: 'The install cannot settle text work now.',
    ...doorOff,
  },
  refusals: ['refused'],
  not_kept: ['unavailable', 'changed_since'],
} as const satisfies Operation;

export const textSendDispositionOperation = {
  name: 'text_send_disposition', part: 'effects', level: 'you', device: true, door: 'texts',
  changes: false, request_id: false, bookkeeping: true,
  meaning: 'Ask whether this phone may keep or must retire its saved copy of one attempt.',
  input: pair,
  results: {
    kept: 'The saved copy is still useful. Keep it.',
    retired: 'The saved copy is no longer useful. Remove it.',
    refused: 'This phone has no saved copy of that attempt.',
    not_found: 'No saved attempt has that intent and attempt.',
    changed_since: 'The install could not decide yet. Ask again.',
    unavailable: 'The install cannot read text work now.',
    ...doorOff,
  },
} as const satisfies Operation;

export const smsDeviceOperations: readonly Operation[] = [
  textSendPendingOperation, textSendReserveOperation, textSendReadOperation, textSendAckOperation,
  textSendClaimOperation, textSendHandoffOperation, textSendSettleOperation, textSendDispositionOperation,
];

// A kept handoff answer is a receipt of the one irreversible handoff, not
// another authorization. A repeat with the same request ID is explicitly
// refused; the install's status and attempt status remain readable.
export function smsDeviceKeptChecks(): Readonly<Record<string, KeptAnswerCheck>> {
  return {
    text_send_handoff: async () => ({
      guard: stillTrue('SELECT 1', []),
      refusal: {
        result: 'refused',
        description: 'The one carrier handoff was already recorded. This reply is its kept receipt, not a new handoff.',
      },
    }),
  };
}

function answer(operation: Operation, result: string, extra: Record<string, unknown> = {}) {
  const description = (operation.results as Record<string, string>)[result] ?? 'The install answered.';
  return { answer: { result, description, ...extra } };
}

// The result name the phone reads for one outbox result.
function named(operation: Operation, outcome: { result: string }, names: Record<string, string>) {
  return answer(operation, names[outcome.result] ?? outcome.result);
}

function phoneOf(caller: Caller): string | null {
  return caller.kind === 'device' ? caller.id : null;
}

function readParts(value: unknown): string[] | undefined | null {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) && parsed.length > 0 && parsed.length <= SMS_MAX_PARTS &&
      parsed.every((part) => typeof part === 'string' && part.length > 0) ? parsed : null;
  } catch {
    return null;
  }
}

export function smsDeviceWork(outbox: SmsOutbox): Readonly<Record<string, Work>> {
  const unavailable = () => ({ answer: { result: 'not_allowed',
    description: 'This operation needs the paired phone.' } });

  return {
    text_send_pending: async ({ caller }) => {
      const phone = phoneOf(caller);
      if (phone === null) return unavailable();
      const listed = await outbox.pending(phone);
      return listed.result === 'ok'
        ? answer(textSendPendingOperation, 'listed', { jobs: listed.value })
        : named(textSendPendingOperation, listed, { unavailable: 'unavailable', refused: 'refused' });
    },

    text_send_reserve: async ({ caller, input }) => {
      const phone = phoneOf(caller);
      if (phone === null || !isId(input.intent) || !isId(input.attempt)) return unavailable();
      const parts = readParts(input.parts);
      if (parts === null) return answer(textSendReserveOperation, 'refused');
      const reserved = await outbox.reserve(input.intent, input.attempt, phone, parts);
      if (reserved.result !== 'ok') {
        return named(textSendReserveOperation, reserved, {
          refused: 'refused', not_found: 'not_found', changed_since: 'changed_since',
          too_many_parts: 'too_many_parts', unavailable: 'unavailable',
        });
      }
      // The payload itself is a read-back, never part of this kept answer.
      return answer(textSendReserveOperation, 'reserved', { expires_at: reserved.value.expires_at });
    },

    text_send_read: async ({ caller, input }) => {
      const phone = phoneOf(caller);
      if (phone === null || !isId(input.intent) || !isId(input.attempt)) return unavailable();
      const read = await outbox.activeJob(input.intent, input.attempt, phone);
      return read.result === 'ok'
        ? answer(textSendReadOperation, 'read', { job: read.value })
        : named(textSendReadOperation, read, { refused: 'refused', not_found: 'not_found', unavailable: 'unavailable' });
    },

    text_send_ack: async ({ caller, input }) => {
      const phone = phoneOf(caller);
      if (phone === null || !isId(input.intent) || !isId(input.attempt) || typeof input.digest !== 'string') {
        return unavailable();
      }
      const adopted = await outbox.adopt({ intent: input.intent, attempt: input.attempt, phone, digest: input.digest }, phone);
      return adopted.result === 'ok'
        ? answer(textSendAckOperation, 'adopted')
        : named(textSendAckOperation, adopted, {
          refused: 'refused', not_found: 'not_found', changed_since: 'changed_since', unavailable: 'unavailable',
        });
    },

    text_send_claim: async ({ caller, input }) => {
      const phone = phoneOf(caller);
      if (phone === null || !isId(input.intent) || !isId(input.attempt)) return unavailable();
      const claimed = await outbox.claim(input.intent, input.attempt, phone);
      return claimed.result === 'ok'
        ? answer(textSendClaimOperation, 'claimed')
        : named(textSendClaimOperation, claimed, {
          refused: 'refused', not_found: 'not_found', changed_since: 'changed_since', unavailable: 'unavailable',
        });
    },

    text_send_handoff: async ({ caller, input }) => {
      const phone = phoneOf(caller);
      if (phone === null || !isId(input.intent) || !isId(input.attempt)) return unavailable();
      const handed = await outbox.handoff(input.intent, input.attempt, phone);
      return handed.result === 'ok'
        ? answer(textSendHandoffOperation, 'handed_off')
        : named(textSendHandoffOperation, handed, {
          refused: 'refused', not_found: 'not_found', changed_since: 'changed_since', unavailable: 'unavailable',
        });
    },

    text_send_settle: async ({ caller, input }) => {
      const phone = phoneOf(caller);
      if (phone === null || !isId(input.intent) || !isId(input.attempt)) return unavailable();
      let evidence: unknown;
      if (input.evidence !== undefined) {
        if (typeof input.evidence !== 'string') return answer(textSendSettleOperation, 'refused');
        try {
          evidence = JSON.parse(input.evidence);
        } catch {
          return answer(textSendSettleOperation, 'refused');
        }
      }
      const observation = evidence === undefined ? { kind: 'indeterminate' as const }
        : { kind: 'receipt' as const, evidence };
      const settled = await outbox.settle(input.intent, input.attempt, phone, observation);
      return settled.result === 'ok'
        ? answer(textSendSettleOperation, 'settled', { state: settled.value.state })
        : named(textSendSettleOperation, settled, {
          refused: 'refused', not_found: 'not_found', changed_since: 'changed_since', unavailable: 'unavailable',
        });
    },

    text_send_disposition: async ({ caller, input }) => {
      const phone = phoneOf(caller);
      if (phone === null || !isId(input.intent) || !isId(input.attempt)) return unavailable();
      const fate = await outbox.phoneDisposition(input.intent, input.attempt, phone);
      return fate.result === 'ok'
        ? answer(textSendDispositionOperation, fate.value === 'keep' ? 'kept' : 'retired')
        : named(textSendDispositionOperation, fate, {
          refused: 'refused', not_found: 'not_found', changed_since: 'changed_since', unavailable: 'unavailable',
        });
    },
  };
}
