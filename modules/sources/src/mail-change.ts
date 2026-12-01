// Organising mail for the Mail tab: one change, on up to MAIL_CHANGE_LIMITS.threads
// conversations of one mailbox at once. Every request goes to Gmail through
// connections' open mailbox, each on one whole conversation, and nothing of a
// mail is kept: the door keeps the answer, which names the conversations by
// their IDs and what came of each, and no subject, sender, snippet or label
// name. Nothing here can delete anything for good. The rules are the sources
// contract's, slice "organising mail".
import type { Answer, Operation, Outcome, Work } from '../../../contracts/operation.ts';
import type { Connections, Mailbox } from '../../connections/src/connections.ts';
import { BATCH_PARTS, LABEL_ID } from '../../connections/src/google.ts';
import type { MailAnswer, MailCall } from '../../connections/src/google.ts';
import { COMMON_RESULTS, failed, idsOf } from './mail-read.ts';
import type { Failure } from './mail-read.ts';

// The bounds of one change (a proposal): as many conversations as one bundle carries.
export const MAIL_CHANGE_LIMITS = { threads: BATCH_PARTS } as const;

// The changes, each as the requests it makes of one conversation. Labels are
// Gmail's own, which its page on labels says "Can be manually applied".
// Archiving takes the conversation out of the Inbox and marks nothing read.
const CHANGES = {
  archive: { remove: ['INBOX'], add: [] },
  inbox: { add: ['INBOX'], remove: [] },
  read: { remove: ['UNREAD'], add: [] },
  unread: { add: ['UNREAD'], remove: [] },
  star: { add: ['STARRED'], remove: [] },
  unstar: { remove: ['STARRED'], add: [] },
  spam: { add: ['SPAM'], remove: ['INBOX'] },
  not_spam: { remove: ['SPAM'], add: ['INBOX'] },
  label_add: 'label',
  label_remove: 'label',
  trash: 'trash',
  untrash: 'untrash',
} as const;

type Change = keyof typeof CHANGES;

// What became of one conversation: changed, gone from Gmail, or not changed,
// with the app's own reason, never Gmail's words.
// `refused` is Gmail answering that it would not make the change, as for a
// label deleted since it was listed. `unclear` is an answer inside a bundle
// that could not be told for certain, so it is not taken as done.
type Reason = 'refused' | 'unclear' | 'rate_limited' | 'not_reachable' | 'domain_policy' | 'refused_address';
type Each = { thread: string; outcome: 'done' | 'gone' } | { thread: string; outcome: 'not_done'; reason: Reason };

const account = { kind: 'text', meaning: 'The ID of the mailbox, as account_list gives it.', required: true, max: 64 } as const;

// The form of this install's own ID for a mailbox: 16 lowercase hexadecimal
// characters, as connections makes it. Anything else is refused unread, so
// nothing typed in its place reaches an answer, a kept answer or a line.
const ACCOUNT_ID = /^[0-9a-f]{16}$/;
const { reference_level: _reference, ...MAILBOX_RESULTS } = COMMON_RESULTS;

export const mailChangeOperations: readonly Operation[] = [
  {
    name: 'mail_change',
    part: 'sources',
    meaning:
      "Organises conversations of one mailbox in Gmail: out of the Inbox or back, read or unread, starred or not, a label added or taken off, to Trash or back, spam or not. Each change is on whole conversations, at most 50 at once. Nothing is ever deleted for good, and nothing of a mail is kept: the answer names the conversations by their IDs and what came of each. A mailbox signed in only to read answers needs_wider_permission.",
    level: 'you',
    changes: true,
    request_id: true,
    input: {
      account,
      threads: { kind: 'text', meaning: `The conversations' IDs, as mail_list gives them, separated by commas, at most ${MAIL_CHANGE_LIMITS.threads}.`, required: true, max: MAIL_CHANGE_LIMITS.threads * 201 },
      change: { kind: 'choice', meaning: 'What to do to each conversation.', required: true, choices: Object.keys(CHANGES) },
      label: { kind: 'text', meaning: "For label_add and label_remove only: the ID of one of the person's own labels, as mail_labels gives it.", required: false, max: 100 },
    },
    results: {
      changed: "What came of each conversation: done, gone (Gmail no longer has it) or not_done, with the app's own reason.",
      needs_wider_permission: 'The mailbox was signed in only to read. Signing it in to Google again lets Diligent change it.',
      ...MAILBOX_RESULTS,
    },
  },
];

function says(result: string, description: string, fields: Record<string, unknown> = {}): Outcome {
  return { answer: { result, description, ...fields } as Answer };
}

function invalid(about: string): Outcome {
  return says('invalid_input', `The input is not what this operation takes. For \`mail_change\`, ${about}`);
}

// A label of the person's own: of its form, and not one of Gmail's system
// labels, whose IDs are capitals, such as INBOX or CATEGORY_SOCIAL. Those are
// changed by the named changes only.
function isOwnLabel(label: unknown): label is string {
  return typeof label === 'string' && LABEL_ID.test(label) && !/^[A-Z][A-Z_]*$/.test(label);
}

// The request one change makes of one conversation.
function callOf(change: Change, thread: string, label: string | null): MailCall {
  const made = CHANGES[change];
  if (made === 'trash' || made === 'untrash') {
    return { call: made, id: thread };
  }
  if (made === 'label') {
    return change === 'label_add' ? { call: 'modify', id: thread, add: [label!], remove: [] } : { call: 'modify', id: thread, add: [], remove: [label!] };
  }
  return { call: 'modify', id: thread, add: made.add, remove: made.remove };
}

// What one of Gmail's answers came to for its conversation.
function eachOf(thread: string, answer: MailAnswer): Each {
  if (answer.kind === 'changed') {
    return { thread, outcome: 'done' };
  }
  if (answer.kind === 'gone') {
    return { thread, outcome: 'gone' };
  }
  const reason: Reason =
    answer.kind === 'change_refused' ? 'refused' : answer.kind === 'change_unclear' ? 'unclear' : answer.kind === 'rate_limited' || answer.kind === 'domain_policy' || answer.kind === 'refused_address' ? answer.kind : 'not_reachable';
  return { thread, outcome: 'not_done', reason };
}

// Asks for the changes, one alone and more in one bundle each of up to
// BATCH_PARTS. A bundle whose answer was too long to read is not asked for
// again: its changes are not done, and a new request makes them.
async function askAll(mailbox: Mailbox, requests: readonly MailCall[]): Promise<MailAnswer[]> {
  if (requests.length === 1) {
    return [await mailbox.ask(requests[0]!)];
  }
  const answers: MailAnswer[] = [];
  for (let from = 0; from < requests.length; from += BATCH_PARTS) {
    answers.push(...(await mailbox.askAll(requests.slice(from, from + BATCH_PARTS))));
  }
  return answers;
}

export function mailChangeWork(connections: Connections): Readonly<Record<string, Work>> {
  return {
    async mail_change({ input }) {
      if (typeof input.account !== 'string' || !ACCOUNT_ID.test(input.account)) {
        return invalid('account must be the ID of a mailbox, as account_list gives it.');
      }
      const id = input.account;
      const threads = idsOf(input.threads, MAIL_CHANGE_LIMITS.threads);
      if (threads === null) {
        return invalid(`threads must be up to ${MAIL_CHANGE_LIMITS.threads} conversation IDs separated by commas.`);
      }
      const change = String(input.change) as Change;
      if (!Object.hasOwn(CHANGES, change)) {
        return invalid(`change must be one of ${Object.keys(CHANGES).join(', ')}.`);
      }
      const labelled = change === 'label_add' || change === 'label_remove';
      if (labelled !== (input.label !== undefined)) {
        return invalid('label is given with label_add and label_remove, and with no other change.');
      }
      if (labelled && !isOwnLabel(input.label)) {
        return invalid("label must be the ID of one of the person's own labels, as mail_labels gives it.");
      }
      const label = labelled ? String(input.label) : null;
      // A mailbox signed in only to read is told so before anything is asked of Google.
      const readOnly = await connections.readOnly(id);
      if (readOnly === null) {
        return says('unknown_account', 'No mailbox has the ID given.');
      }
      if (readOnly) {
        return says('needs_wider_permission', `The mailbox ${id} was signed in only to read its mail. Sign it in to Google again, from Mailboxes, to let Diligent change it.`);
      }
      const open = await connections.openMailbox(id);
      if (open.kind !== 'ready') {
        return failed(open.kind, id);
      }
      const answers = await askAll(
        open.mailbox,
        threads.map((thread) => callOf(change, thread, label)),
      );
      const each = threads.map((thread, index) => eachOf(thread, answers[index]!));
      // When nothing was done, and every conversation failed for the one
      // reason, that is the answer, as it is for a read.
      const reasons = new Set(each.map((one) => (one.outcome === 'not_done' ? one.reason : one.outcome)));
      const only = [...reasons][0];
      const wait = answers.reduce<number | null>((most, answer) => (answer.kind === 'rate_limited' && answer.wait_seconds !== null ? Math.max(most ?? 0, answer.wait_seconds) : most), null);
      if (reasons.size === 1 && only !== 'done' && only !== 'gone' && only !== 'refused' && only !== 'unclear') {
        return { ...failed(only as Failure, id, wait), on: `account:${id}` };
      }
      const done = each.filter((one) => one.outcome === 'done').length;
      const gone = each.filter((one) => one.outcome === 'gone').length;
      const notDone = each.length - done - gone;
      return {
        answer: {
          result: 'changed',
          description: `${change} on ${each.length} conversation${each.length === 1 ? '' : 's'} of the mailbox ${id}: ${done} done, ${gone} gone from Gmail, ${notDone} not done.`,
          change,
          threads: each,
          ...(wait === null ? {} : { wait_seconds: wait }),
        } as Answer,
        on: `account:${id}`,
      };
    },
  };
}
