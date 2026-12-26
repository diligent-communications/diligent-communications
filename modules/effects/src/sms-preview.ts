import type { Operation, Work, Write } from '../../../contracts/operation.ts';
import type { SmsOrigin, SmsSendingIdentity } from '../../../contracts/sms-send.ts';

export type SmsSelection = SmsSendingIdentity & { origin: SmsOrigin; source_line: string; revision: string; to: string };
type Choice = SmsSendingIdentity & {
  party: string; to: string; name: string; method: string; lineName: string; from: string | null; revision: string;
};
export type SmsResolution = {
  choices(input: Record<string, unknown>): Promise<{
    origin: SmsOrigin; source_line: string; key: string; choices: { choice: Choice; guards: readonly Write[] }[];
  } | null>;
  recheck(selection: SmsSelection): Promise<readonly Write[] | null>;
  pairing(phone?: string): Promise<Write & { current: Write }>;
};

export const smsScope = { part: 'effects', request_scope: 'sms_v2' } as const;
export const field = (meaning: string, max = 100, required = true) => ({ kind: 'text', meaning, max, required } as const);
export const sourceFields = {
  origin: { kind: 'choice', meaning: 'The source of this reply.', required: true, choices: ['conversation', 'brief_text', 'call'] },
  source_line: field('The original Texts line.', 100, false), thread: field('The exact Texts thread.', 200, false),
  message: field('The exact captured text.', 100, false), matter: field('The originating matter.', 100, false),
  call: field('The exact captured call.', 100, false),
} as const;

export const smsPreviewOperation = {
  ...smsScope, name: 'text_send_preview', level: 'you', changes: false, request_id: false,
  meaning: 'Check the exact recipient and paired line for a text reply.',
  input: { ...sourceFields, line: field('The original Texts line.', 100, false) },
  results: {
    eligible: 'The original, recipient and paired line were verified.',
    missing: 'The exact original is unavailable.',
    no_line: 'This original has no verified paired sending line and recipient.',
    unavailable: 'Outbound text sending is unavailable on this install.',
  },
} as const satisfies Operation;

export const previewSms = (resolution?: SmsResolution): Work => async ({ input }) => {
  const results = smsPreviewOperation.results;
  if (!resolution) return { answer: { result: 'unavailable', description: results.unavailable } };
  const found = await resolution.choices(input);
  if (!found) return { answer: { result: 'missing', description: results.missing } };
  const { origin, source_line, key, choices } = found;
  if (choices.length === 0) return { answer: { result: 'no_line', description: results.no_line, origin, source_line, key } };
  return {
    answer: {
      result: 'eligible', description: results.eligible, origin, source_line, key,
      source: origin.kind === 'call' ? 'Captured call' : 'Captured text',
      choices: choices.map(({ choice }) => choice),
    },
    writes: choices.flatMap(({ guards }) => guards),
  };
};
