// A pretend agent: it sorts the pretend mailbox the way a careful agent
// would, by following the sorting guide's loop through any of the ways in. It
// decides nothing by itself: each pretend mail says how it is to be sorted.
// It is test code, and no model is called anywhere.
import assert from 'node:assert/strict';
import type { Answer } from '../../../../contracts/operation.ts';
import type { Receipt } from '../../../../contracts/sort-run.ts';
import type { SourceMessage } from '../../../../contracts/source-message.ts';
import type { Way } from '../../../host/test/helpers/ways.ts';
import { MARKER, bodyOf, mailOf } from '../../../sources/test/helpers/pretend-mails.ts';
import type { PretendMail } from '../../../sources/test/helpers/pretend-mails.ts';

// What `sort_next` hands over for one message.
export type Handed = Pick<SourceMessage, 'id' | 'kind' | 'account' | 'provider_id' | 'thread' | 'happened_at' | 'hints'> & {
  words?: { sender: string; subject: string; body: string };
};

export type Agent = {
  // The matters this agent has made or found, by the pretend mailbox's own label.
  matters: Map<string, string>;
  // Every request this agent made to the mail provider through a connection
  // of its own, which is how an agent reads at the `reference` level.
  ownReads: Handed[];
  // The answers `sort_record` gave, by the message's ID.
  answers: Map<string, Answer>;
};

export function newAgent(): Agent {
  return { matters: new Map(), ownReads: [], answers: new Map() };
}

// The input of the record a careful agent makes for one pretend mail.
export function recordFor(agent: Agent, mail: PretendMail, message: string): Record<string, unknown> {
  const { sort } = mail;
  if (sort.outcome !== 'linked') {
    return { message, outcome: sort.outcome, ...(sort.reason === undefined ? {} : { reason: sort.reason }) };
  }
  const { outcome, matter: label, ...rest } = sort;
  const known = agent.matters.get(label);
  return { message, outcome, sender: mail.sender, ...rest, ...(known === undefined ? {} : { matter: known }) };
}

// Records one handed message. At the `full` level the words came with it. At
// `reference` the agent reads them through its own connection to the
// provider, which is noted in `ownReads`.
export async function recordOne(agent: Agent, way: Way, handed: Handed, requestId?: string): Promise<Answer> {
  const mail = mailOf(handed);
  assert.ok(mail, `the pretend provider has ${handed.provider_id}`);
  if (handed.words === undefined) {
    agent.ownReads.push(handed);
  } else {
    assert.equal(handed.words.body, bodyOf(mail));
    assert.ok(handed.words.body.includes(MARKER));
  }
  const input = recordFor(agent, mail, handed.id);
  const answer = await way.call('sort_record', requestId === undefined ? input : { ...input, request_id: requestId });
  agent.answers.set(handed.id, answer);
  if (mail.sort.outcome === 'linked' && (answer.result === 'recorded' || answer.result === 'owner_field')) {
    agent.matters.set(mail.sort.matter, (answer.matter as { id: string }).id);
  }
  return answer;
}

export type Sorted = {
  started: Answer;
  // Every message handed over, in the order it was first handed over.
  handed: Handed[];
  // The receipt, when the agent finished the run. Null when it stopped early.
  receipt: Receipt | null;
};

// Sorts until nothing is left: start, then next and record in turn, then
// finish. With `recordAtMost`, it records only that many messages and then
// leaves the run open, as an agent that was interrupted would.
export async function sortAll(agent: Agent, way: Way, options: { recordAtMost?: number; requestIdFor?: (message: string) => string } = {}): Promise<Sorted> {
  const started = await way.call('sort_start');
  assert.ok(started.result === 'started' || started.result === 'resumed', `sort_start answered ${started.result}`);
  const handed: Handed[] = [];
  let recorded = 0;
  for (let batch = 0; batch < 100; batch += 1) {
    const next = await way.call('sort_next');
    if (next.result === 'none_left') {
      const finished = await way.call('sort_finish');
      assert.equal(finished.result, 'receipt');
      return { started, handed, receipt: finished.receipt as Receipt };
    }
    assert.equal(next.result, 'messages');
    for (const message of next.messages as Handed[]) {
      if (!handed.some((one) => one.id === message.id)) {
        handed.push(message);
      }
      if (options.recordAtMost !== undefined && recorded >= options.recordAtMost) {
        continue;
      }
      const answer = await recordOne(agent, way, message, options.requestIdFor?.(message.id));
      assert.ok(answer.result === 'recorded' || answer.result === 'owner_field', `sort_record answered ${answer.result}: ${answer.description}`);
      recorded += 1;
    }
    if (options.recordAtMost !== undefined && recorded >= options.recordAtMost) {
      return { started, handed, receipt: null };
    }
  }
  throw new Error('The sort did not come to an end.');
}
