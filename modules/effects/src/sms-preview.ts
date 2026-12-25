import type { Operation, Work } from '../../../contracts/operation.ts';
import type { SmsSimulation } from './sms.ts';

export type LocalSms = SmsSimulation & { preview: Work };

const idField = (meaning: string, max = 64) => ({ kind: 'text', meaning, max, required: false } as const);
export const smsPreviewOperation = {
  name: 'text_send_preview', part: 'effects', level: 'you', changes: false, request_id: false,
  meaning: 'Check the exact recipient and line for a reply on a paired sending phone.',
  input: {
    origin: { kind: 'choice', meaning: 'The source of this reply.', required: true, choices: ['conversation', 'brief_text', 'call'] },
    line: idField('The original Texts line.'), thread: idField('The exact Texts thread.', 200),
    message: idField('The exact captured text.'), matter: idField('The originating matter.'), call: idField('The exact captured call.'),
  },
  results: {
    eligible: 'The original, recipient and paired line were verified.',
    missing: 'The exact original is unavailable.', group: 'The original has no single verified counterpart.',
    no_line: 'This original has no verified paired sending line.',
  },
} as const satisfies Operation;

export const previewSms: Work = async () => ({
  answer: { result: 'unavailable', description: 'Outbound text sending is unavailable on this install.' },
});
