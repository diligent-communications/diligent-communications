// A pretend mailbox: made-up mail, and a pretend mail provider that hands
// out its words.
//
// Every business, person and message here is invented. This file is test
// code: no program code imports it, and it adds no operation, route or door.
// It imports nothing that needs Node.js, because the test-only entry file
// beside it runs it inside the local runtime.
import type { MainAction, MatterKind } from '../../../../contracts/matter.ts';
import type { Reader, SourceMessage } from '../../../../contracts/source-message.ts';

// The sentence every pretend mail carries deep in its body, for a test to
// search the database for after a sort.
export const MARKER = 'The heron counted nine blue lanterns behind the quarry before the tide turned.';
// A few words of it, to search for as well.
export const MARKER_WORDS = 'nine blue lanterns';
// The pretend provider returns a sender and a subject as a real one does: the
// sender's name with an address beside it, and the subject with a reference
// in it. No pretend sort writes either mark, so a search can tell what the
// reader returned from the name an agent wrote down.
export const SENDER_MARK = '@pretend-mail.example';
export const SUBJECT_MARK = 'ref QH-7731-TIDE';

// How a careful agent would sort one pretend mail. A linked mail names its
// matter by a label of this file's own, so a later mail can join the matter an
// earlier one made.
export type PretendSort =
  | { outcome: 'no_action'; reason?: string }
  | { outcome: 'held'; reason: string }
  | {
      outcome: 'linked';
      matter: string;
      quote: string;
      // Given when this mail makes the matter. A later mail gives only what it adds.
      title?: string;
      kind?: MatterKind;
      lane?: string;
      next_action?: string;
      owed_by?: string;
      summary?: string;
      latest_update?: string;
      timing?: string;
      main_action?: MainAction;
      person_name?: string;
      close?: boolean;
    };

export type PretendMail = {
  label: string;
  account: string;
  provider_id: string;
  thread: string | null;
  hoursAgo: number;
  hints: string[];
  sender: string;
  subject: string;
  // What the mail says, before the padding and the marker are added.
  says: string;
  // The whole body, for a test that needs one of an exact length, in place of
  // the padded one.
  body?: string;
  sort: PretendSort;
};

// The two pretend accounts, by this install's own IDs for them, and a third
// whose mailbox cannot be reached.
export const WORK = 'work';
export const HOME = 'home';
export const AWAY = 'away';

const PADDING = [
  'Thank you for your patience while we looked into this.',
  'Our office is open on weekdays from eight until half past four.',
  'Please keep this message for your records.',
  'If anything here looks wrong, a short reply is the quickest way to reach us.',
];

// The whole body of one pretend mail: what it says, then padding, then the
// marker sentence, then more padding. The marker is deep in the body, well
// past the 300 characters any quote may hold, and the whole body is longer than
// the 1,200 a summary may.
export function bodyOf(mail: PretendMail): string {
  return mail.body ?? [mail.says, ...PADDING, ...PADDING, ...PADDING, MARKER, ...PADDING, ...PADDING, `Regards, ${mail.sender}`].join('\n\n');
}

// The sender and the subject of one pretend mail, as the pretend provider
// returns them.
export function senderOf(mail: PretendMail): string {
  return `${mail.sender} <${mail.label}${SENDER_MARK}>`;
}

export function subjectOf(mail: PretendMail): string {
  return `${mail.subject} [${SUBJECT_MARK}]`;
}

// Eight mails, oldest first: five to the work account and three to the home one.
export const MAILS: readonly PretendMail[] = [
  {
    label: 'invoice',
    account: WORK,
    provider_id: 'pm-work-0001',
    thread: 'pt-work-stone',
    hoursAgo: 50,
    hints: ['INBOX', 'Label_billing'],
    sender: 'Brannock Stone accounts',
    subject: 'Invoice 318',
    says: 'Attached is invoice 318 for the flagstone delivered Tuesday. Terms are net 15.',
    sort: {
      outcome: 'linked',
      matter: 'stone',
      title: 'Brannock Stone invoice 318',
      kind: 'money',
      lane: 'work',
      next_action: 'Pay the invoice',
      owed_by: 'you',
      summary: 'Invoice 318 for the flagstone delivered to the Ferrant job, net 15.',
      timing: 'net 15',
      main_action: 'reply',
      quote: 'Attached is invoice 318 for the flagstone delivered Tuesday. Terms are net 15.',
    },
  },
  {
    label: 'deposit',
    account: WORK,
    provider_id: 'pm-work-0002',
    thread: 'pt-work-fence',
    hoursAgo: 40,
    hints: ['INBOX'],
    sender: 'Odalys Ferrant',
    subject: 'Fence estimate',
    says: 'We are happy with the estimate. Where should we send the deposit?',
    sort: {
      outcome: 'linked',
      matter: 'fence',
      title: 'Deposit for the Ferrant fence',
      kind: 'money',
      lane: 'work',
      next_action: 'Send the deposit request',
      owed_by: 'you',
      summary: 'The fence is agreed. The deposit is a third of the estimate.',
      latest_update: 'She asked where to send the deposit.',
      timing: 'this week',
      main_action: 'contact',
      quote: 'We are happy with the estimate. Where should we send the deposit?',
      person_name: 'Odalys Ferrant',
    },
  },
  {
    label: 'survey',
    account: HOME,
    provider_id: 'pm-home-0001',
    thread: null,
    hoursAgo: 30,
    hints: ['INBOX', 'CATEGORY_PROMOTIONS'],
    sender: 'Tidewell Garden Centre',
    subject: 'How did we do?',
    says: 'Tell us how we did on your last visit and you could win a gift card.',
    sort: { outcome: 'no_action', reason: 'A survey from a shop.' },
  },
  {
    label: 'reminder',
    account: WORK,
    provider_id: 'pm-work-0003',
    thread: 'pt-work-stone',
    hoursAgo: 20,
    hints: ['INBOX', 'Label_billing'],
    sender: 'Brannock Stone accounts',
    subject: 'Re: Invoice 318',
    says: 'A friendly reminder that invoice 318 is due this Friday.',
    sort: {
      outcome: 'linked',
      matter: 'stone',
      latest_update: 'A reminder came in: it is due this Friday.',
      timing: 'by Friday',
      quote: 'A friendly reminder that invoice 318 is due this Friday.',
    },
  },
  {
    label: 'gala',
    account: HOME,
    provider_id: 'pm-home-0002',
    thread: 'pt-home-gala',
    hoursAgo: 15,
    hints: ['INBOX'],
    sender: 'Swim club',
    subject: 'Gala volunteers',
    says: 'The gala is on the 14th. Which session can you help at?',
    sort: {
      outcome: 'linked',
      matter: 'gala',
      title: 'Swim club gala: which session?',
      kind: 'reply',
      lane: 'home',
      next_action: 'Say which session works',
      owed_by: 'you',
      summary: 'The swim club gala is on the 14th and they ask which session you can help at.',
      timing: 'by Sunday',
      main_action: 'reply',
      quote: 'The gala is on the 14th. Which session can you help at?',
    },
  },
  {
    label: 'unclear',
    account: WORK,
    provider_id: 'pm-work-0004',
    thread: null,
    hoursAgo: 10,
    hints: ['INBOX'],
    sender: 'Jory Penhale',
    subject: 'That thing we discussed',
    says: 'Can we go ahead with the thing we discussed on site? Let me know today if you can.',
    sort: { outcome: 'held', reason: 'It does not say which job or what was discussed.' },
  },
  {
    label: 'energy',
    account: HOME,
    provider_id: 'pm-home-0003',
    thread: null,
    hoursAgo: 6,
    hints: ['INBOX'],
    sender: 'Harrowgate Energy',
    subject: 'Your November statement',
    says: 'Your November statement is ready. Amount due by December 3.',
    sort: {
      outcome: 'linked',
      matter: 'energy',
      title: 'Energy bill for November',
      kind: 'money',
      lane: 'home',
      next_action: 'Pay online',
      owed_by: 'you',
      summary: 'The November energy bill is ready to pay online.',
      timing: 'due Dec 3',
      quote: 'Your November statement is ready. Amount due by December 3.',
    },
  },
  {
    label: 'sent',
    account: WORK,
    provider_id: 'pm-work-0005',
    thread: 'pt-work-fence',
    hoursAgo: 3,
    hints: ['INBOX'],
    sender: 'Odalys Ferrant',
    subject: 'Re: Fence estimate',
    says: 'The deposit went out by transfer this morning. Can you confirm when it lands?',
    sort: {
      outcome: 'linked',
      matter: 'fence',
      next_action: 'Confirm the deposit arrived',
      latest_update: 'She sent the deposit by transfer and asks for a confirmation.',
      quote: 'The deposit went out by transfer this morning. Can you confirm when it lands?',
      person_name: 'Odalys Ferrant',
    },
  },
];

// Mail that a test adds by itself: a later mail to an existing thread, one
// that shows a matter is finished, and one whose mailbox cannot be reached.
export const LATER: Readonly<Record<'landed' | 'settled' | 'away', PretendMail>> = {
  landed: {
    label: 'landed',
    account: WORK,
    provider_id: 'pm-work-0006',
    thread: 'pt-work-fence',
    hoursAgo: 0,
    hints: ['INBOX'],
    sender: 'Odalys Ferrant',
    subject: 'Re: Fence estimate',
    says: 'One more thing: can the fence start a week later than we said?',
    sort: {
      outcome: 'linked',
      matter: 'fence',
      next_action: 'Answer about the start date',
      latest_update: 'She asks whether the fence can start a week later.',
      quote: 'One more thing: can the fence start a week later than we said?',
    },
  },
  settled: {
    label: 'settled',
    account: HOME,
    provider_id: 'pm-home-0004',
    thread: null,
    hoursAgo: 0,
    hints: ['INBOX'],
    sender: 'Harrowgate Energy',
    subject: 'Payment received',
    says: 'We received your payment for November. Nothing more is due.',
    sort: {
      outcome: 'linked',
      matter: 'energy',
      latest_update: 'The payment was received. Nothing more is due.',
      quote: 'We received your payment for November. Nothing more is due.',
      close: true,
    },
  },
  away: {
    label: 'away',
    account: AWAY,
    provider_id: 'pm-away-0001',
    thread: null,
    hoursAgo: 12,
    hints: ['INBOX'],
    sender: 'Morrow and Finch Glazing',
    subject: 'Quote',
    says: 'We will measure Thursday and send the quote after.',
    sort: { outcome: 'no_action' },
  },
};

// Mail whose whole body is exactly as long as its label says, for a test of
// what a quote of it may hold. The longer one is the older, so a batch hands
// them over in the order listed.
export const SIZED_LENGTHS = [600, 241, 240, 239, 89, 3, 1, 0] as const;
export const SIZED: readonly PretendMail[] = SIZED_LENGTHS.map((length, index) => ({
  label: `sized-${length}`,
  account: WORK,
  provider_id: `pm-work-sized-${length}`,
  thread: null,
  hoursAgo: SIZED_LENGTHS.length - index,
  hints: ['INBOX'],
  sender: 'Lindqvist Joinery',
  subject: 'Sized',
  says: '',
  body: 'walnut '.repeat(100).slice(0, length),
  sort: { outcome: 'no_action' },
}));

const EVERY: readonly PretendMail[] = [...MAILS, ...Object.values(LATER), ...SIZED];

// The mail a source message names, as the pretend provider has it, found by
// the provider's ID, which no two pretend mails share. So a pretend mail
// noticed under a connected mailbox's own ID is found too. A message the
// provider does not have is not here.
export function mailOf(message: Pick<SourceMessage, 'account' | 'provider_id'>): PretendMail | undefined {
  return EVERY.find((mail) => mail.provider_id === message.provider_id);
}

// The pretend mail provider, as a reader. It has every mail in this file. A
// message it does not have is gone. The `away` account cannot be reached at
// all. It notes each request it is sent in `requests`, when one is given.
export function pretendReader(requests?: SourceMessage[]): Reader {
  return async (message) => {
    requests?.push(message);
    if (message.account === AWAY) {
      return { result: 'not_reachable' };
    }
    const mail = mailOf(message);
    return mail === undefined ? { result: 'gone' } : { result: 'read', words: { sender: senderOf(mail), subject: subjectOf(mail), body: bodyOf(mail) } };
  };
}
