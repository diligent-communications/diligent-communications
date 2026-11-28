import { hasFields, isRecord, isUtcTime } from './record-fields.ts';
import { isId, isWho } from './who.ts';
import type { Who } from './who.ts';

// How a sort run ended.
export const RUN_ENDS = ['finished', 'stopped', 'timed_out'] as const;
export type RunEnd = (typeof RUN_ENDS)[number];

// One sort run: who owns it, its times, and how it ended. `ended_at`, `ended`
// and `ended_by` are null while it is open.
export type SortRun = {
  id: string;
  by: Who;
  started_at: string;
  // When the run was last used.
  active_at: string;
  ended_at: string | null;
  ended: RunEnd | null;
  // Who ended it: its owner, the person, or `diligent` for a run that timed out.
  ended_by: Who | null;
};

export const SORT_RUN_FIELDS = ['id', 'by', 'started_at', 'active_at', 'ended_at', 'ended', 'ended_by'] as const;

export function isSortRun(value: unknown): value is SortRun {
  if (!isRecord(value) || !hasFields(value, SORT_RUN_FIELDS)) {
    return false;
  }
  const open = value.ended_at === null && value.ended === null && value.ended_by === null;
  const ended = isUtcTime(value.ended_at) && RUN_ENDS.some((end) => end === value.ended) && isWho(value.ended_by);
  return isId(value.id) && isWho(value.by) && isUtcTime(value.started_at) && isUtcTime(value.active_at) && (open || ended);
}

// A run's counts for one account. A message is offered to a run when it is
// handed over to be sorted, or found gone, or left because it could not be
// read. Every message the run was offered is in exactly one of the five
// counts after `offered`. `not_offered` counts the messages that were waiting
// when the run ended and were never offered to it.
export type ReceiptCounts = {
  account: string;
  offered: number;
  no_action: number;
  linked: number;
  held: number;
  gone: number;
  left_waiting: number;
  not_offered: number;
};

export const RECEIPT_COUNT_FIELDS = ['account', 'offered', 'no_action', 'linked', 'held', 'gone', 'left_waiting', 'not_offered'] as const;

function isCount(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 0;
}

export function isReceiptCounts(value: unknown): value is ReceiptCounts {
  return (
    isRecord(value) &&
    hasFields(value, RECEIPT_COUNT_FIELDS) &&
    isId(value.account) &&
    RECEIPT_COUNT_FIELDS.slice(1).every((field) => isCount(value[field])) &&
    // Every message the run was offered is accounted for.
    value.offered === (value.no_action as number) + (value.linked as number) + (value.held as number) + (value.gone as number) + (value.left_waiting as number)
  );
}

// The receipt of a run that has ended. It holds counts only, and never
// changes once given. `complete` is true only when no account has a message
// left waiting or not offered.
export type Receipt = { run: SortRun; complete: boolean; accounts: ReceiptCounts[] };

export const RECEIPT_FIELDS = ['run', 'complete', 'accounts'] as const;

// Whether these counts leave nothing waiting for their account.
export function nothingWaiting(counts: ReceiptCounts): boolean {
  return counts.left_waiting === 0 && counts.not_offered === 0;
}

export function isReceipt(value: unknown): value is Receipt {
  if (!isRecord(value) || !hasFields(value, RECEIPT_FIELDS)) {
    return false;
  }
  const { run, accounts } = value;
  return (
    isSortRun(run) &&
    run.ended !== null &&
    Array.isArray(accounts) &&
    accounts.every((counts) => isReceiptCounts(counts)) &&
    new Set(accounts.map((counts: ReceiptCounts) => counts.account)).size === accounts.length &&
    value.complete === accounts.every((counts: ReceiptCounts) => nothingWaiting(counts))
  );
}
