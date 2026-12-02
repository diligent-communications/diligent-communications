import { GOOGLE_CALLS, GOOGLE_OUTCOMES, GOOGLE_TRANSPORTS } from '../../connections/src/google.ts';
import type { GoogleTally } from '../../connections/src/google.ts';
import { operationList } from '../../operations/src/list.ts';

const operations = new Map(operationList.map(({ name }) => [name, name]));
const calls = new Set<string>(GOOGLE_CALLS);
const transports = new Set<string>(GOOGLE_TRANSPORTS);
const outcomes = new Set<string>(GOOGLE_OUTCOMES);
const MAX_ROWS = 128;

function band(value: number, low: number, middle: number, high: number): number {
  return value === 0 ? 0 : value <= low ? 1 : value <= middle ? 2 : value <= high ? 3 : 4;
}

export function trialTallies(trigger: 'request' | 'schedule') {
  const rows = new Map<string, [string, string, string, number, number]>();
  let overflow = 0;
  let notices = 0;
  let largestBundle = 0;
  let returned = 0;
  let sentMessageIdAgree = 0;
  let sentMessageIdDiffer = 0;
  let operation: string | undefined;
  let check = false;
  let lookBack = false;
  const google: GoogleTally = (call, transport, outcome, status, size, parts) => {
    if (!calls.has(call) || !transports.has(transport) || !outcomes.has(outcome) ||
        !Number.isInteger(status) || (status !== 0 && (status < 100 || status > 599)) ||
        !Number.isSafeInteger(size) || size < 0 || !Number.isInteger(parts) || parts < 0 || parts > 50) {
      return;
    }
    if (call === 'notice' && transport === 'direct') notices += 1;
    largestBundle = Math.max(largestBundle, parts);
    if (call !== 'renewal' && call !== 'exchange') returned += size;
    const key = `${call}:${transport}:${outcome}:${status}`;
    const row = rows.get(key);
    if (row !== undefined) row[4] += 1;
    else if (rows.size < MAX_ROWS) rows.set(key, [call, transport, outcome, status, 1]);
    else overflow += 1;
  };
  return {
    google,
    sentMessageId(agrees: boolean) {
      if (agrees) sentMessageIdAgree += 1;
      else sentMessageIdDiffer += 1;
    },
    operation(name: string) {
      const known = operations.get(name) ?? 'other';
      operation = operation === undefined || operation === known ? known : 'other';
    },
    schedule(kind: 'check' | 'look_back') {
      if (kind === 'check') check = true;
      if (kind === 'look_back') lookBack = true;
    },
    line() {
      const kind = trigger === 'request' ? operation ?? 'other' :
        check ? lookBack ? 'both' : 'check' : lookBack ? 'look_back' : 'idle';
      return {
        event: 'trial_tallies',
        trigger,
        kind,
        bundle_band: band(largestBundle, 5, 25, 50),
        notice_band: band(notices, 5, 20, 45),
        returned_band: band(returned, 4096, 65_536, 262_144),
        gmail: [...rows.values()],
        sent_message_id_agree: sentMessageIdAgree,
        sent_message_id_differ: sentMessageIdDiffer,
        overflow,
      };
    },
  };
}
