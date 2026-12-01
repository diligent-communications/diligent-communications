// Gmail holds every draft. Only IDs and fixed result information go back to
// the door for a save, which keeps its answer and records the change.
import { Buffer } from 'node:buffer';
import type { Operation, Outcome, Work } from '../../../contracts/operation.ts';
import type { Connections } from '../../connections/src/connections.ts';
import type { MailAnswer } from '../../connections/src/google.ts';
import type { Store } from '../../store/src/store.ts';
import { DRAFT_LIMITS, draftAddress, draftAddresses, draftRaw, isHeaderText, replyHeaders } from './message.ts';
import { hasOpenSend } from './send.ts';

const ACCOUNT_ID = /^[0-9a-f]{16}$/;
const MAIL_ID = /^[A-Za-z0-9_-]{1,200}$/;
const account = { kind: 'text', required: true, max: 64, meaning: 'The mailbox ID, as account_list gives it.' } as const;
const draft = { kind: 'text', required: false, max: 200, meaning: 'The draft ID, as draft_save gives it.' } as const;
const addressList = { kind: 'text', required: false, min: 0, max: 25_600, meaning: 'Bare mail addresses separated by commas.' } as const;
const kinds = ['new', 'reply', 'reply_all', 'forward'] as const;

const common = {
  gone: 'Gmail no longer has the draft or the message being replied to.',
  needs_wider_permission: 'The mailbox was signed in only to read its mail. The draft needs a mailbox signed in to organise mail.',
  unknown_account: 'No mailbox has the ID given.',
  disconnected: 'The mailbox is disconnected.',
  needs_sign_in: 'Google rejected the mailbox sign-in.',
  setup_refused: 'Google refused the mailbox set-up.',
  unreadable: 'The install could not open the mailbox sign-in.',
  not_reachable: 'A usable answer from Gmail was not available for the draft.',
  refused_address: 'The address was refused by the Google client.',
  rate_limited: 'Gmail asked for a wait before more requests.',
  domain_policy: 'The administrator of the mailbox does not let this app reach Gmail.',
  too_long: 'The draft is over the size or recipient limit.',
} as const;
// A draft Gmail was asked to send is left as it is until what came of the
// send is known: a check looks at that draft.
const send_open = 'Gmail was asked to send this draft, and whether it did is not known. The draft was left as it is.';

const saveResults = {
  saved: 'Gmail saved a draft. joined says whether Gmail named the requested conversation.',
  draft_changed: 'The draft in Gmail has a different version.',
  refused: 'Gmail refused the draft or the reply headers could not be used.',
  send_open,
  ...common,
} as const;

const getResults = { draft: 'The draft in Gmail, with its version and plain text.', ...common } as const;
const { too_long: _size, ...discardFailures } = common;
const discardResults = { discarded: 'Gmail permanently discarded the unsent draft.', send_open, ...discardFailures } as const;

export const draftOperations: readonly Operation[] = [
  {
    name: 'draft_save', part: 'effects', level: 'you', changes: true, request_id: true,
    meaning: 'Save an unsent draft in Gmail. For a replacement, provide the draft and the version last read.',
    input: {
      account,
      draft,
      version: { kind: 'text', required: false, max: 200, meaning: 'The version last read for that draft.' },
      kind: { kind: 'choice', required: true, choices: kinds, meaning: 'What is being drafted.' },
      thread: { kind: 'text', required: false, max: 200, meaning: 'The conversation to reply to.' },
      message: { kind: 'text', required: false, max: 200, meaning: 'The message in that conversation to reply to.' },
      to: { ...addressList, required: true },
      cc: addressList,
      bcc: { ...addressList, meaning: 'Reserved. Bcc is off.' },
      subject: { kind: 'text', required: false, min: 0, max: DRAFT_LIMITS.subject, meaning: 'The subject for a new mail or forward. A reply uses the parent subject.' },
      text: { kind: 'text', required: true, lines: 'many', keep_space: true, min: 0, max: 65_536, meaning: 'The draft text, up to 40,000 UTF-8 bytes.' },
    },
    results: saveResults,
    // An advisory wait is for this response. The kept answer holds the fixed
    // result and, on success, the Gmail identifiers and join result.
    shown_once: ['wait_seconds'],
  },
  {
    name: 'draft_get', part: 'effects', level: 'you', changes: false, request_id: false, bookkeeping: true,
    meaning: 'Read an unsent draft and its current version from Gmail.',
    input: { account, draft: { ...draft, required: true } },
    results: getResults,
  },
  {
    name: 'draft_discard', part: 'effects', level: 'you', changes: true, request_id: true,
    meaning: 'Permanently discard one unsent draft in Gmail.',
    input: { account, draft: { ...draft, required: true } },
    results: discardResults,
    shown_once: ['wait_seconds'],
  },
];

type Result = keyof typeof saveResults | keyof typeof getResults | keyof typeof discardResults;
const descriptions = { ...saveResults, ...getResults, ...discardResults };

function says(result: Result, fields: Record<string, unknown> = {}, on?: string): Outcome {
  return { answer: { ...fields, result, description: descriptions[result] }, ...(on === undefined ? {} : { on }) };
}

function invalid(field: string, rule: string): Outcome {
  return { answer: { result: 'invalid_input', description: `\`${field}\` ${rule}.` } };
}

function gmailFailure(reply: MailAnswer): Outcome {
  switch (reply.kind) {
    case 'gone': case 'refused_address': case 'domain_policy': return says(reply.kind);
    case 'too_large': return says('too_long');
    case 'draft_refused': return says('refused');
    case 'rate_limited': return says('rate_limited', { wait_seconds: reply.wait_seconds });
    default: return says('not_reachable');
  }
}

export function draftsWork(store: Store, connections: Connections): Readonly<Record<string, Work>> {
  return {
    async draft_save({ input, now }) {
      const account = String(input.account);
      if (!ACCOUNT_ID.test(account)) return invalid('account', 'must be a mailbox ID');
      const id = input.draft === undefined ? null : String(input.draft);
      const version = input.version === undefined ? null : String(input.version);
      if (id !== null && !MAIL_ID.test(id)) return invalid('draft', 'must be a draft ID');
      if ((id === null) !== (version === null) || (version !== null && !MAIL_ID.test(version))) {
        return invalid('version', 'must be a message ID and be given with a draft ID');
      }
      const replying = input.kind === 'reply' || input.kind === 'reply_all';
      const thread = input.thread === undefined ? null : String(input.thread);
      const message = input.message === undefined ? null : String(input.message);
      if (replying ? thread === null || !MAIL_ID.test(thread) : thread !== null) return invalid('thread', 'must be a conversation ID, given only for a reply');
      if (replying ? message === null || !MAIL_ID.test(message) : message !== null) return invalid('message', 'must be a message ID, given only for a reply');

      const to = draftAddresses(String(input.to));
      const cc = draftAddresses(String(input.cc ?? ''));
      if (to === null) return invalid('to', 'must contain bare ASCII mail addresses');
      if (cc === null) return invalid('cc', 'must contain bare ASCII mail addresses');
      if (input.bcc !== undefined && input.bcc !== '') return invalid('bcc', 'is off');
      const text = String(input.text);
      if (to.length + cc.length > DRAFT_LIMITS.recipients || Buffer.byteLength(text) > DRAFT_LIMITS.text) return says('too_long');
      let subject = String(input.subject ?? '');
      if (!isHeaderText(subject)) return invalid('subject', 'must be on one line without control characters');
      if (id !== null && await hasOpenSend(store, account, id)) return says('send_open', { draft: id }, `account:${account}`);

      const opened = await connections.openMailbox(account, 'change');
      if (opened.kind !== 'ready') return says(opened.kind);
      const { mailbox } = opened;
      if (!draftAddress(mailbox.address)) return says('refused');
      let reply: ReturnType<typeof replyHeaders> = null;
      if (message !== null) {
        const parent = await mailbox.ask({ call: 'reply_parent', id: message });
        if (parent.kind !== 'reply_parent') return gmailFailure(parent);
        if (parent.thread !== thread) return invalid('message', 'must be in the conversation given');
        reply = replyHeaders(parent);
        if (reply === null) return says('refused');
        subject = reply.subject;
      } else if (input.kind === 'forward' && !/^fwd:/i.test(subject)) {
        subject = `Fwd: ${subject}`;
      }
      const raw = await draftRaw({ from: mailbox.address, to, cc, subject, text, reply }, now);
      if (raw === null) return says('refused');

      // Keep this read close to the replacement. Gmail gives no conditional
      // PUT here. An edit between the GET and the PUT can still win or be lost.
      if (id !== null) {
        const current = await mailbox.ask({ call: 'draft_get', id, format: 'minimal' });
        if (current.kind !== 'draft_version') return gmailFailure(current);
        if (current.version !== version) return says('draft_changed', { draft: id }, `account:${account}`);
      }
      if (!await mailbox.isStillConnected()) return says('not_reachable');
      const saved = await mailbox.ask(id === null ? { call: 'draft_create', raw, thread } : { call: 'draft_update', id, raw, thread });
      if (saved.kind !== 'draft_saved') return gmailFailure(saved);
      if (saved.version === version) return says('not_reachable');
      return says('saved', { draft: saved.id, version: saved.version, thread: saved.thread, joined: thread !== null && saved.thread === thread }, `account:${account}`);
    },
    async draft_get({ input }) {
      const account = String(input.account);
      const id = String(input.draft);
      if (!ACCOUNT_ID.test(account)) return invalid('account', 'must be a mailbox ID');
      if (!MAIL_ID.test(id)) return invalid('draft', 'must be a draft ID');
      const opened = await connections.openMailbox(account, 'change');
      if (opened.kind !== 'ready') return says(opened.kind);
      const found = await opened.mailbox.ask({ call: 'draft_get', id, format: 'full' });
      if (found.kind !== 'draft_words') return gmailFailure(found);
      return says('draft', { draft: found.id, version: found.version, thread: found.thread, ...found.words });
    },
    async draft_discard({ input }) {
      const account = String(input.account);
      const id = String(input.draft);
      if (!ACCOUNT_ID.test(account)) return invalid('account', 'must be a mailbox ID');
      if (!MAIL_ID.test(id)) return invalid('draft', 'must be a draft ID');
      if (await hasOpenSend(store, account, id)) return says('send_open', { draft: id }, `account:${account}`);
      const opened = await connections.openMailbox(account, 'change');
      if (opened.kind !== 'ready') return says(opened.kind);
      if (!await opened.mailbox.isStillConnected()) return says('not_reachable');
      const discarded = await opened.mailbox.ask({ call: 'draft_delete', id });
      if (discarded.kind !== 'draft_deleted') return gmailFailure(discarded);
      return says('discarded', { draft: id }, `account:${account}`);
    },
  };
}
