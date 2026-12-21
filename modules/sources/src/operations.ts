import type { Operation, Work } from '../../../contracts/operation.ts';
import { REFERENCE_LEVEL_DESCRIPTION, referenceRefusal } from '../../connections/src/connections.ts';
import type { Connections } from '../../connections/src/connections.ts';
import type { Store } from '../../store/src/store.ts';
import { attachmentPermissionOperations } from './attachment-permission.ts';
import { callAddOperation, callWordsOperation } from './call-add.ts';
import { captureHealthOperations } from './capture-health.ts';
import { checkMail } from './mail-check.ts';
import { availableCallRevision, goneMarkWrite, linkedSources, messageById, stillReturnableCalls, stillReturnableTexts } from './sources.ts';
import { callReadOperations } from './call-read.ts';
import type { Entry, EntryResult } from './mail-check.ts';
import { mailChangeOperations, mailChangeWork } from './mail-change.ts';
import { mailReadOperations, mailReadWork } from './mail-read.ts';
import { lineOperations, lineWork } from './lines.ts';
import { textAddOperation, textIntake } from './text-add.ts';
import { textReadOperations, textReadWork } from './text-read.ts';

// The operations sources offers in this slice, as the operations list shows them.
export const sourcesOperations: readonly Operation[] = [
  callAddOperation,
  callWordsOperation,
  ...callReadOperations,
  {
    name: 'mail_check',
    part: 'sources',
    meaning:
      'Look for new mail in one mailbox, or in every mailbox that is not disconnected. New messages are noticed, by their IDs only, to wait to be sorted. A first check looks back as far as mail_look_back_days says.',
    level: 'you',
    // It takes no request ID and keeps no answer: each account's check lands
    // by itself, apart from the door, so a kept answer could disagree with the
    // work. A check is safe to repeat by itself, because a message is noticed
    // once and one check of an account runs at a time.
    changes: true,
    request_id: false,
    input: {
      account: { kind: 'text', meaning: 'The ID of one mailbox to check. Every mailbox that is not disconnected, when not given.', required: false, max: 64 },
    },
    results: {
      checked: 'The mailboxes were looked at. Each entry says what was found for one of them.',
      unknown_account: 'No account has that ID.',
    },
  },
  {
    name: 'source_open',
    part: 'sources',
    meaning:
      "Where to open one message. Mail is checked live at Gmail. A text's address is inside this install and is given while its kept words are available. When a message is marked gone, its matter keeps its summary, quote and history.",
    level: 'read',
    // A read: it takes no request ID and keeps no answer. It may mark a
    // message gone, which is Diligent's own bookkeeping.
    changes: false,
    bookkeeping: true,
    request_id: false,
    input: {
      message: { kind: 'text', meaning: "The ID of the message, as a matter's messages give it.", required: true, max: 64 },
    },
    results: {
      open_this: "The source is available. The address is in Gmail's web mail for mail or in this install for a text or the checked revision of a call.",
      gone: 'The source no longer has the message.',
      not_reachable: 'The source could not be asked about the message now.',
      unknown_message: 'No message has that ID.',
      reference_level: REFERENCE_LEVEL_DESCRIPTION,
    },
  },
  ...captureHealthOperations,
  ...mailReadOperations,
  ...attachmentPermissionOperations,
  ...mailChangeOperations,
  ...lineOperations,
  textAddOperation,
  ...textReadOperations,
];

// What each entry's result means, in words that name what was found.
export const ENTRY_WORDS: Readonly<Record<EntryResult, string>> = {
  checked: 'checked',
  needs_sign_in: 'Google rejected its sign-in, so it needs to be signed in again',
  setup_refused: 'Google refused its Google set-up',
  unreadable: "this install's key cannot open its sign-in",
  not_reachable: 'Gmail could not be reached',
  refused_address: 'Gmail answered with an address elsewhere, which was not followed',
  rate_limited: 'Gmail asked for a wait before more requests',
  domain_policy: "its organisation's administrator does not let this app reach Gmail",
  already_checking: 'another check of it is under way',
  later: 'it was not checked this time',
  disconnected: 'it is disconnected',
};

function sentence(entries: readonly Entry[]): string {
  if (entries.length === 0) {
    return 'No mailbox is connected, so none was checked.';
  }
  const noticed = entries.reduce((sum, one) => sum + one.noticed, 0);
  const each = entries.map((one) => {
    const words = one.result === 'checked' ? (one.complete ? 'checked to the end' : 'checked in part, with more to look at') : ENTRY_WORDS[one.result];
    return `${one.account}: ${words}`;
  });
  return `${entries.length === 1 ? '1 mailbox' : `${entries.length} mailboxes`} looked at. New messages noticed: ${noticed}. ${each.join('; ')}.`;
}

export function sourcesWork(store: Store, connections: Connections): Readonly<Record<string, Work>> {
  return {
    async mail_check({ input }) {
      const account = input.account as string | undefined;
      // Only the person reaches this operation: its level is the person's.
      const checked = await checkMail(store, connections, { ...(account === undefined ? {} : { account }), by: 'you' });
      if (checked === 'unknown_account') {
        return { answer: { result: 'unknown_account', description: 'No account has that ID.' } };
      }
      // Each account's check landed by itself, as it finished. This answer
      // and its activity line are the operation's own landing.
      return {
        answer: { result: 'checked', description: sentence(checked), entries: checked },
        ...(account === undefined ? {} : { on: `account:${account}` }),
      };
    },

    async source_open({ caller, input }) {
      const message = await messageById(store, String(input.message));
      if (message === undefined) {
        return { answer: { result: 'unknown_message', description: 'No message has that ID.' } };
      }
      const gone = { answer: { result: 'gone', description: `The source no longer has the message ${message.id}.` } };
      // Gone is final: a message marked gone is not asked about again.
      if (message.reachable === 'gone') {
        return gone;
      }
      if (message.kind === 'text') {
        if ((await linkedSources(store, [message.id])).get(message.id)?.reachable !== 'yes') {
          return { ...gone, writes: [goneMarkWrite(message.id)] };
        }
        return {
          answer: {
            result: 'open_this',
            description: `The source of the text ${message.id} is available.`,
            address: `/#/texts/${message.account}/${message.id}`,
          },
          finalCheck: stillReturnableTexts([message.id]),
        };
      }
      if (message.kind === 'call') {
        const revision = await availableCallRevision(store, message.id);
        if (revision === undefined) {
          return { ...gone, writes: [goneMarkWrite(message.id)] };
        }
        return {
          answer: { result: 'open_this', description: 'The call is available in Calls.', address: `/#/calls/${message.id}?revision=${revision}` },
          finalCheck: stillReturnableCalls(new Map([[message.id, { revision }]])),
        };
      }
      const notReachable = { answer: { result: 'not_reachable', description: `The source of the message ${message.id} could not be asked about it now.` } };
      const refused = await referenceRefusal(store, caller, message.account);
      if (refused) return refused;
      const opened = await connections.openMailbox(message.account);
      if (opened.kind !== 'ready') {
        return notReachable;
      }
      const found = await opened.mailbox.ask({ call: 'message', id: message.provider_id });
      if (found.kind === 'gone') {
        // Only Gmail's own answer that it does not have the message marks it
        // gone, once, and only while the mailbox is still as it was opened.
        return { ...gone, writes: [opened.mailbox.stillConnected, goneMarkWrite(message.id)] };
      }
      const address = found.kind === 'message' ? opened.mailbox.original(message.provider_id) : null;
      if (address === null) {
        return notReachable;
      }
      return { answer: { result: 'open_this', description: `The message ${message.id} is still at its source.`, address } };
    },

    ...mailReadWork(store, connections),
    ...mailChangeWork(connections),
    ...lineWork(store),
    text_add: textIntake(store).work,
    ...textReadWork(store),
  };
}
