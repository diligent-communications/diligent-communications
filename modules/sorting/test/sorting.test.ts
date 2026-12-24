// Sorting the pretend mailbox, through a running install: an agent on the
// agent connection, the person on the screen and at the command line.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import type { Link } from '../../../contracts/link.ts';
import type { HistoryLine, Matter } from '../../../contracts/matter.ts';
import { isReceipt } from '../../../contracts/sort-run.ts';
import type { Receipt, ReceiptCounts } from '../../../contracts/sort-run.ts';
import type { SourceMessage } from '../../../contracts/source-message.ts';
import { agentConnection, post } from '../../host/test/helpers/ways.ts';
import { loadGoneMessage, wholeDatabase } from '../../sources/test/helpers/pretend-mailbox.ts';
import { AWAY, HOME, LATER, MAILS, MARKER, SENDER_MARK, SUBJECT_MARK, MARKER_WORDS, WORK, bodyOf } from '../../sources/test/helpers/pretend-mails.ts';
import { BATCH, HELD_LIMIT, MAIL_QUOTE_LIMIT, RECORD_LIMITS } from '../src/operations.ts';
import { GONE_REASON } from '../src/sorting.ts';
import { newAgent, recordFor, recordOne, sortAll } from './helpers/pretend-agent.ts';
import type { Handed } from './helpers/pretend-agent.ts';
import { assertOutcomesMatchHistory, startSortingInstall } from './helpers/sorting-install.ts';
import type { SortingInstall } from './helpers/sorting-install.ts';

const installs: SortingInstall[] = [];

after(async () => {
  await Promise.all(installs.map((install) => install.close()));
});

async function fresh(): Promise<SortingInstall> {
  const install = await startSortingInstall();
  installs.push(install);
  return install;
}

const mail = (label: string) => MAILS.find((one) => one.label === label)!;

async function messages(it: SortingInstall): Promise<SourceMessage[]> {
  return (await it.database.prepare('SELECT * FROM sources_messages ORDER BY happened_at, id').all<SourceMessage>()).results;
}

type Page = { matter: Matter; history: HistoryLine[]; messages: { link: string; message: string; quote: string; sender: string }[]; people: { link: string; person: string; state: string }[] };

async function page(it: SortingInstall, matter: string): Promise<Page> {
  const got = await it.onScreen.call('matter_get', { matter });
  assert.equal(got.result, 'matter');
  return got as unknown as Page;
}

async function matterCount(it: SortingInstall): Promise<number> {
  const [row] = (await it.database.prepare('SELECT COUNT(*) AS matters FROM brief_matters').all<{ matters: number }>()).results;
  return row!.matters;
}

function countsFor(receipt: Receipt, account: string): ReceiptCounts {
  return receipt.accounts.find((counts) => counts.account === account)!;
}

type Status = {
  accounts: { account: string; waiting: number; held: number; last_complete_sort: { at: string; by: string; run: string } | null; last_attempt: { at: string; ended: string; complete: boolean; by: string; run: string } | null }[];
  run: { id: string; by: string } | null;
};

async function status(it: SortingInstall): Promise<Status> {
  const answer = await it.reader.call('sort_status');
  assert.equal(answer.result, 'status');
  return answer as unknown as Status;
}

test("a full sort leaves every message with exactly one outcome, the same record twice makes one matter, and the body, the sender and the subject the reader returned are not kept by the program's own paths, while what the agent wrote from them is", async () => {
  const it = await fresh();
  const ids = await it.notice(MAILS);
  const agent = newAgent();
  const requestIdFor = (message: string) => `record-${message}`;
  const sorted = await sortAll(agent, it.sorter, { requestIdFor });
  const who = `agent:${it.sorterAgent.id}`;

  // Handed over oldest first, each with its words at the `full` level: the
  // sender, the subject and the body, each carrying its mark.
  assert.deepEqual(sorted.handed.map((handed) => handed.id), MAILS.map((one) => ids[one.label]));
  assert.equal(sorted.handed.every((handed) => handed.words?.body.includes(MARKER)), true);
  assert.equal(sorted.handed.every((handed) => handed.words?.sender.endsWith(`${SENDER_MARK}>`) && handed.words.subject.endsWith(`[${SUBJECT_MARK}]`)), true);

  // The receipt accounts for all eight, and is complete.
  const receipt = sorted.receipt!;
  assert.equal(isReceipt(receipt), true);
  assert.equal(receipt.complete, true);
  assert.deepEqual(countsFor(receipt, WORK), { account: WORK, offered: 5, no_action: 0, linked: 4, held: 1, gone: 0, left_waiting: 0, not_offered: 0 });
  assert.deepEqual(countsFor(receipt, HOME), { account: HOME, offered: 3, no_action: 1, linked: 2, held: 0, gone: 0, left_waiting: 0, not_offered: 0 });
  assert.deepEqual([receipt.run.by, receipt.run.ended, receipt.run.ended_by], [who, 'finished', who]);

  // Every message has one outcome, recorded by the agent in that run.
  const rows = await messages(it);
  assert.equal(rows.length, 8);
  for (const row of rows) {
    assert.ok(row.outcome !== null, row.id);
    assert.deepEqual([row.outcome_by, row.run], [who, receipt.run.id]);
  }
  assert.deepEqual(rows.map((row) => row.outcome), ['linked', 'linked', 'no_action', 'linked', 'linked', 'held', 'linked', 'linked']);
  await assertOutcomesMatchHistory(it.database);

  // Four matters: two mails joined the matter an earlier one made.
  assert.equal(await matterCount(it), 4);
  const stone = await page(it, agent.matters.get('stone')!);
  assert.equal(stone.messages.length, 2);
  assert.equal(stone.matter.latest_update, 'A reminder came in: it is due this Friday.');
  assert.equal(stone.matter.timing, 'by Friday');
  assert.ok(stone.history.some((line) => line.who === who && line.what === 'This matter was made.'));
  assert.ok(stone.history.some((line) => line.who === who && line.what === 'A sort changed the latest update, timing.'));
  // A message link made by sorting is in force at once. A proposed person is
  // unconfirmed, and is proposed once however many mails name them.
  const fence = await page(it, agent.matters.get('fence')!);
  assert.equal(fence.messages.length, 2);
  assert.deepEqual(fence.people.map((person) => person.state), ['proposed']);
  assert.equal(agent.answers.get(ids.deposit!)!.person, 'proposed');
  assert.equal(agent.answers.get(ids.sent!)!.person, 'already_on');
  const named = await it.onScreen.call('person_get', { person: fence.people[0]!.person });
  assert.deepEqual(named.person, { id: fence.people[0]!.person, name: 'Odalys Ferrant', confirmed: 'no' });

  // The same record again with the same request ID: the same answer, and
  // nothing is made twice.
  // Everything but access's own note of when each sign-in was last used.
  const notAccess = (table: string) => !table.startsWith('access_');
  const first = agent.answers.get(ids.invoice!)!;
  const before = await wholeDatabase(it.database, notAccess);
  const again = await it.sorter.call('sort_record', { ...recordFor(newAgent(), mail('invoice'), ids.invoice!), request_id: requestIdFor(ids.invoice!) });
  assert.deepEqual(again, first);
  assert.equal(await wholeDatabase(it.database, notAccess), before, 'the repeat changed nothing and recorded nothing');
  // The same ID with a different outcome is refused, and changes nothing.
  const other = await it.sorter.call('sort_record', { message: ids.invoice, outcome: 'no_action', request_id: requestIdFor(ids.invoice!) });
  assert.equal(other.result, 'request_id_reused');
  assert.equal(await matterCount(it), 4);
  assert.deepEqual((await messages(it)).map((row) => row.outcome), rows.map((row) => row.outcome));
  const whole = await wholeDatabase(it.database);

  // The program's own paths keep none of the three things a reader returns.
  // A reader returns a body, a sender and a subject, and every mail's went through `sort_next` to the
  // agent, each with a mark: a sentence deep in the body, an address beside
  // the sender's name, and a reference in the subject. No mark is in any
  // table, kept answer or activity line, which are all in the database, or in
  // anything the program logged. This does not show that no agent could put a
  // mail's words into a field: an agent's own quote is stored, and so is the
  // sender's name as the agent wrote it down, and the search finds both. The
  // limits are what bound that.
  for (const [where, text] of [['the database', whole], ['what the program logged', it.install.logs()]] as const) {
    for (const mark of [MARKER, MARKER_WORDS, 'lanterns', SENDER_MARK, 'pretend-mail', SUBJECT_MARK, 'QH-7731']) {
      assert.equal(text.includes(mark), false, `${mark} is not in ${where}`);
    }
  }
  assert.equal(whole.includes(mail('invoice').sender), true);
  assert.equal(whole.includes(MARKER), false);
  assert.equal(whole.includes(MARKER_WORDS), false);
  assert.equal(whole.includes('lanterns'), false);
  assert.equal(whole.includes(bodyOf(mail('invoice'))), false);
  assert.equal(whole.includes('Attached is invoice 318 for the flagstone delivered Tuesday.'), true);

  // What is recorded: the start, each record and the finish, under the
  // agent, each on what it changed. `sort_next` is a read and leaves no line.
  const activity = (await it.activity()).filter((entry) => entry.operation.startsWith('sort_') && entry.result !== 'request_id_reused');
  assert.deepEqual([...new Set(activity.map((entry) => entry.who))], [who]);
  assert.deepEqual(activity.map((entry) => entry.operation).reverse(), ['sort_start', ...Array.from({ length: 8 }, () => 'sort_record'), 'sort_finish']);
  assert.equal(activity.at(-1)!.on, `run:${receipt.run.id}`);
  assert.equal(activity[0]!.on, `run:${receipt.run.id}`);
  const recordedOn = activity.filter((entry) => entry.operation === 'sort_record').map((entry) => entry.on).reverse();
  assert.deepEqual(recordedOn, [
    `matter:${agent.matters.get('stone')}`,
    `matter:${agent.matters.get('fence')}`,
    `message:${ids.survey}`,
    `matter:${agent.matters.get('stone')}`,
    `matter:${agent.matters.get('gala')}`,
    `message:${ids.unclear}`,
    `matter:${agent.matters.get('energy')}`,
    `matter:${agent.matters.get('fence')}`,
  ]);
});

test('a run stopped after 3 of 8 offers the other 5 on resume, makes no second matter, and its receipt accounts for all 8; a second agent is told a run is open', async () => {
  const it = await fresh();
  const ids = await it.notice(MAILS);
  const agent = newAgent();
  const interrupted = await sortAll(agent, it.sorter, { recordAtMost: 3 });
  assert.equal(interrupted.handed.length, 8);
  const run = (interrupted.started.run as { id: string }).id;

  // A second agent that tries to start meanwhile is told a run is open, and
  // can do nothing in it or to it.
  const elsewhere = await it.second.call('sort_start');
  assert.equal(elsewhere.result, 'run_open_elsewhere');
  assert.equal((elsewhere.run as { id: string }).id, run);
  assert.equal((await it.second.call('sort_next')).result, 'run_ended');
  assert.equal((await it.second.call('sort_record', { message: ids.reminder, outcome: 'no_action' })).result, 'run_ended');
  assert.equal((await it.second.call('sort_finish')).result, 'run_ended');
  assert.equal((await it.second.call('sort_stop')).result, 'run_ended');
  assert.equal((await status(it)).run?.id, run);

  // The agent comes back to its own open run: the other five are offered
  // again, oldest first, and the three it recorded are not.
  const resumed = await it.sorter.call('sort_start');
  assert.equal(resumed.result, 'resumed');
  assert.equal((resumed.run as { id: string }).id, run);
  const others = MAILS.slice(3).map((one) => ids[one.label]);
  const again = await it.sorter.call('sort_next');
  assert.deepEqual((again.messages as Handed[]).map((handed) => handed.id), others);
  // Asked once more without recording, it hands over the same five: an answer
  // that was lost loses nothing.
  assert.deepEqual(((await it.sorter.call('sort_next')).messages as Handed[]).map((handed) => handed.id), others);

  // The person stops it. The receipt accounts for all eight: three with
  // outcomes and five left waiting. It is partial.
  const stopped = await it.onScreen.call('sort_stop');
  assert.equal(stopped.result, 'receipt');
  const receipt = stopped.receipt as Receipt;
  assert.equal(isReceipt(receipt), true);
  assert.deepEqual([receipt.run.id, receipt.run.ended, receipt.run.ended_by, receipt.complete], [run, 'stopped', 'you', false]);
  assert.deepEqual(countsFor(receipt, WORK), { account: WORK, offered: 5, no_action: 0, linked: 2, held: 0, gone: 0, left_waiting: 3, not_offered: 0 });
  assert.deepEqual(countsFor(receipt, HOME), { account: HOME, offered: 3, no_action: 1, linked: 0, held: 0, gone: 0, left_waiting: 2, not_offered: 0 });

  // A partial run does not move "last complete sort" for any account.
  const partial = await status(it);
  assert.equal(partial.run, null);
  for (const account of partial.accounts) {
    assert.equal(account.last_complete_sort, null, account.account);
    assert.deepEqual([account.last_attempt?.ended, account.last_attempt?.complete, account.last_attempt?.run], ['stopped', false, run]);
  }
  assert.deepEqual(partial.accounts.map((account) => [account.account, account.waiting, account.held]), [[HOME, 2, 0], [WORK, 3, 0]]);
  // A record sent to the stopped run finds no open run.
  assert.equal((await it.sorter.call('sort_record', { message: ids.reminder, outcome: 'no_action' })).result, 'run_ended');

  // Picking up after the stop opens a new run, which is offered only the
  // other five. No second matter is made for a mail that joins an earlier one.
  const finished = await sortAll(agent, it.sorter);
  assert.equal(finished.started.result, 'started');
  assert.deepEqual(finished.handed.map((handed) => handed.id), others);
  assert.equal(finished.receipt!.complete, true);
  assert.deepEqual(finished.receipt!.accounts.map((counts) => [counts.account, counts.offered]), [[HOME, 2], [WORK, 3]]);
  assert.equal(await matterCount(it), 4);
  assert.equal((await messages(it)).every((row) => row.outcome !== null), true);
  await assertOutcomesMatchHistory(it.database);

  // A receipt never changes once given: the stopped run's is the same again.
  const kept = await it.reader.call('sort_receipt', { run });
  assert.deepEqual(kept.receipt, receipt);
  assert.equal((await it.reader.call('sort_receipt', { run: 'abcdef0123456789' })).result, 'unknown_run');

  // Now the complete sort moved it, for both accounts, under the agent.
  const complete = await status(it);
  for (const account of complete.accounts) {
    assert.deepEqual([account.last_complete_sort?.by, account.last_complete_sort?.run], [`agent:${it.sorterAgent.id}`, finished.receipt!.run.id], account.account);
    assert.equal(account.last_complete_sort?.at, finished.receipt!.run.ended_at);
  }
});

test('"last complete sort" stays honest: mail that arrives after a complete sort shows as waiting, and held messages are counted apart', async () => {
  const it = await fresh();
  await it.notice(MAILS);
  const agent = newAgent();
  const first = await sortAll(agent, it.sorter);
  const before = await status(it);
  assert.deepEqual(before.accounts.map((account) => [account.account, account.waiting, account.held]), [[HOME, 0, 0], [WORK, 0, 1]]);

  // Mail arrives for the work account.
  await it.notice([LATER.landed]);
  const arrived = await status(it);
  assert.deepEqual(arrived.accounts.map((account) => [account.account, account.waiting, account.held]), [[HOME, 0, 0], [WORK, 1, 1]]);
  // "Last complete sort" has not moved: it still names the run that was complete.
  assert.deepEqual(arrived.accounts.map((account) => account.last_complete_sort), before.accounts.map((account) => account.last_complete_sort));

  // A run that leaves the work account's new mail unsorted is partial. It
  // moves "last complete sort" for the home account, which has nothing left
  // waiting, and not for the work account.
  assert.equal((await it.sorter.call('sort_start')).result, 'started');
  const receipt = (await it.sorter.call('sort_finish')).receipt as Receipt;
  assert.equal(receipt.complete, false);
  assert.deepEqual(receipt.accounts, [{ account: WORK, offered: 0, no_action: 0, linked: 0, held: 0, gone: 0, left_waiting: 0, not_offered: 1 }]);
  const after = await status(it);
  const work = after.accounts.find((account) => account.account === WORK)!;
  const home = after.accounts.find((account) => account.account === HOME)!;
  assert.equal(work.last_complete_sort?.run, first.receipt!.run.id);
  assert.deepEqual([work.last_attempt?.run, work.last_attempt?.complete], [receipt.run.id, false]);
  assert.equal(home.last_complete_sort?.run, receipt.run.id);

  // With nothing waiting, no run is opened, and nothing moves.
  await sortAll(agent, it.sorter);
  const settled = await status(it);
  assert.equal((await it.sorter.call('sort_start')).result, 'nothing_waiting');
  assert.deepEqual(await status(it), settled);
  await assertOutcomesMatchHistory(it.database);
});

test('a Read agent cannot start, record, finish or stop; a Prepare agent cannot do what is the person\'s; a switched-off agent is refused', async () => {
  const it = await fresh();
  const ids = await it.notice(MAILS.slice(0, 2));
  const before = (await it.activity()).length;

  // Read: every sorting operation that changes something, and `sort_next`,
  // which hands over mail, is refused. Each refused change leaves its line.
  const readerWho = `agent:${it.readerAgent.id}`;
  for (const [operation, input] of [
    ['sort_start', {}],
    ['sort_next', {}],
    ['sort_record', { message: ids.invoice, outcome: 'no_action' }],
    ['sort_finish', {}],
    ['sort_stop', {}],
    ['held_release', { message: ids.invoice }],
    ['settings_set', { handover_level: 'reference' }],
  ] as const) {
    assert.equal((await it.reader.call(operation, input)).result, 'not_allowed', operation);
  }
  const refused = (await it.activity()).slice(0, -before || undefined);
  assert.deepEqual(
    refused.map((entry) => [entry.who, entry.operation, entry.on, entry.result]).reverse(),
    ['sort_start', 'sort_record', 'sort_finish', 'sort_stop', 'held_release', 'settings_set'].map((operation) => [readerWho, operation, null, 'not_allowed']),
  );
  // What a Read agent may see.
  for (const operation of ['sort_status', 'held_list', 'settings_get']) {
    assert.notEqual((await it.reader.call(operation)).result, 'not_allowed', operation);
  }
  assert.equal((await status(it)).run, null);

  // Prepare: it sorts, and is refused everything that is the person's.
  const agent = newAgent();
  assert.equal((await it.sorter.call('sort_start')).result, 'started');
  const next = await it.sorter.call('sort_next');
  await recordOne(agent, it.sorter, (next.messages as Handed[])[0]!);
  const matter = agent.matters.get('stone')!;
  const fence = await recordOne(agent, it.sorter, (next.messages as Handed[])[1]!);
  for (const [operation, input] of [
    ['held_release', { message: ids.invoice }],
    ['settings_set', { handover_level: 'reference' }],
    ['matter_edit', { matter, version: 1, title: 'A title an agent wanted' }],
    ['matter_set_state', { matter, to: 'done' }],
    ['link_accept_person', { link: fence.person_link }],
    ['link_remove_person', { link: fence.person_link }],
    ['link_move_message', { link: fence.link, to: matter }],
    ['agent_create', { name: 'another', level: 'prepare' }],
  ] as const) {
    assert.equal((await it.sorter.call(operation, input)).result, 'not_allowed', operation);
  }
  assert.equal((await it.sorter.call('activity_list')).result, 'listed');
  // The proposed person stays unconfirmed: only the person accepts.
  assert.deepEqual((await page(it, agent.matters.get('fence')!)).people.map((person) => person.state), ['proposed']);
  assert.equal((await page(it, matter)).matter.title, 'Brannock Stone invoice 318');

  // Switched off: refused at once, as slice 1 defines, on the operation's
  // address and on the agent connection. Its open run and its matters stay.
  assert.equal((await it.onScreen.call('agent_set', { agent: it.sorterAgent.id, on: false })).result, 'changed');
  const off = await post(it.install, 'sort_finish', { request_id: crypto.randomUUID() }, { authorization: `Bearer ${it.tokens.sorter}` });
  assert.equal(off.answer.result, 'switched_off');
  const onConnection = await it.install.fetch('/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${it.tokens.sorter}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'sort_record', arguments: { message: ids.invoice, outcome: 'no_action' } } }),
  });
  assert.equal(onConnection.status, 403);
  assert.equal(((await onConnection.json()) as { result: string }).result, 'switched_off');
  assert.equal((await status(it)).run?.by, `agent:${it.sorterAgent.id}`);
  assert.equal(await matterCount(it), 2);
  // The person may stop any run.
  assert.equal((await it.atCommandLine.call('sort_stop')).result, 'receipt');
  await assertOutcomesMatchHistory(it.database);
});

test('a quote of a long mail over 120 characters or a summary over 1,200 is refused as too_long, and so is any other text over its limit; nothing is recorded', async () => {
  const it = await fresh();
  const ids = await it.notice(MAILS.slice(0, 1));
  assert.equal((await it.sorter.call('sort_start')).result, 'started');
  await it.sorter.call('sort_next');
  const good = recordFor(newAgent(), mail('invoice'), ids.invoice!);
  const body = bodyOf(mail('invoice'));
  assert.ok(body.length > RECORD_LIMITS.summary);

  // A whole body pasted as the quote, or as the summary, is refused.
  const pasted = await it.sorter.call('sort_record', { ...good, quote: body.replaceAll('\n', ' ') });
  assert.deepEqual([pasted.result, pasted.field, pasted.limit], ['too_long', 'quote', MAIL_QUOTE_LIMIT]);
  const summary = await it.sorter.call('sort_record', { ...good, summary: body.replaceAll('\n', ' ') });
  assert.deepEqual([summary.result, summary.field, summary.limit], ['too_long', 'summary', 1_200]);
  // One character over is over. At the limit it is not.
  // The quote of this long mail has the limit a mail's quote has.
  for (const [field, limit] of Object.entries({ ...RECORD_LIMITS, quote: MAIL_QUOTE_LIMIT })) {
    if (field === 'reason') {
      continue;
    }
    const answer = await it.sorter.call('sort_record', { ...good, [field]: 'a'.repeat(limit + 1) });
    assert.deepEqual([answer.result, answer.field, answer.limit], ['too_long', field, limit], field);
  }
  const reason = await it.sorter.call('sort_record', { message: ids.invoice, outcome: 'held', reason: 'a'.repeat(RECORD_LIMITS.reason + 1) });
  assert.deepEqual([reason.result, reason.field], ['too_long', 'reason']);

  // Nothing was recorded: the message still waits, no matter was made, and
  // none of the refused words is in the database.
  assert.equal((await messages(it))[0]!.outcome, null);
  assert.equal(await matterCount(it), 0);
  const whole = await wholeDatabase(it.database);
  assert.equal(whole.includes(MARKER_WORDS), false);
  assert.equal(whole.includes('aaaaaaaaaa'), false);
  // Each refusal is recorded under the agent, naming nothing.
  const lines = (await it.activity()).filter((entry) => entry.result === 'too_long');
  assert.equal(lines.length, Object.keys(RECORD_LIMITS).length + 2);
  assert.equal(lines.every((entry) => entry.on === null && entry.operation === 'sort_record'), true);

  // At its limit a text is recorded.
  const atLimit = await it.sorter.call('sort_record', { ...good, quote: 'q'.repeat(120), summary: 's'.repeat(1_200) });
  assert.equal(atLimit.result, 'recorded');
  // What a record takes is as the operation says: a held message needs its
  // reason, and a field of a matter is given with linked only.
  const waiting = (await it.notice(MAILS.slice(1, 2))).deposit;
  assert.equal((await it.sorter.call('sort_next')).result, 'messages');
  for (const input of [
    { message: waiting, outcome: 'held' },
    { message: waiting, outcome: 'no_action', title: 'A title' },
    { message: waiting, outcome: 'linked', quote: 'A quote.' },
    { message: waiting, outcome: 'linked', quote: 'A quote.', sender: 'A sender', reason: 'A reason.' },
    { message: waiting, outcome: 'linked', quote: 'A quote.', sender: 'A sender', title: 'No kind or lane' },
    { message: waiting, outcome: 'linked', quote: 'A quote.', sender: 'A sender', title: 'A title', kind: 'money', lane: 'Not A Lane' },
    { message: waiting, outcome: 'linked', quote: 'A quote.', sender: 'A sender', title: 'A title', kind: 'money', lane: 'work', person: 'abc', person_name: 'A name' },
  ]) {
    assert.equal((await it.sorter.call('sort_record', input)).result, 'invalid_input', JSON.stringify(input));
  }
  // A lane, or an ID, over its length is not what the operation takes at all.
  assert.equal((await it.sorter.call('sort_record', { ...good, message: waiting, lane: 'a'.repeat(41) })).result, 'invalid_input');
  assert.equal((await it.sorter.call('sort_record', { ...good, message: waiting, matter: 'a'.repeat(65) })).result, 'invalid_input');
  await assertOutcomesMatchHistory(it.database);
});

test('what the person set stays theirs: an agent\'s new title is left, the rest of the record still lands, and the answer is owner_field', async () => {
  const it = await fresh();
  const ids = await it.notice([mail('invoice'), mail('reminder')]);
  const agent = newAgent();
  await sortAll(agent, it.sorter, { recordAtMost: 1 });
  const matter = agent.matters.get('stone')!;

  // The person edits the title and the lane.
  const edited = await it.onScreen.call('matter_edit', { matter, version: 1, title: 'Pay Brannock for the flagstone', lane: 'ferrant-job' });
  assert.equal(edited.result, 'changed');

  // The agent's next record gives a new title and lane, and more besides.
  const before = (await it.activity()).length;
  const answer = await it.sorter.call('sort_record', {
    ...recordFor(agent, mail('reminder'), ids.reminder!),
    title: 'Brannock Stone invoice 318, reminder',
    lane: 'work',
    kind: 'money',
    summary: 'Invoice 318 for the flagstone. A reminder says it is due Friday.',
  });
  assert.equal(answer.result, 'owner_field');
  assert.deepEqual(answer.left, ['title', 'lane']);
  // The description says plainly that the outcome was recorded and what was left.
  assert.ok(answer.description.startsWith("The message's outcome was recorded: it was linked to the matter \"Pay Brannock for the flagstone\"."));
  assert.ok(answer.description.endsWith("These fields are the person's and were left as they were: title, lane."));

  // What the person set stays. Everything else of the record landed: the
  // outcome, the link with its quote, and the other sorted fields.
  const now = await page(it, matter);
  assert.deepEqual([now.matter.title, now.matter.lane], ['Pay Brannock for the flagstone', 'ferrant-job']);
  assert.deepEqual(now.matter.set_by_you, ['title', 'lane']);
  assert.equal(now.matter.summary, 'Invoice 318 for the flagstone. A reminder says it is due Friday.');
  assert.equal(now.matter.latest_update, 'A reminder came in: it is due this Friday.');
  assert.equal(now.matter.timing, 'by Friday');
  assert.deepEqual(answer.matter, now.matter);
  assert.equal(now.messages.length, 2);
  assert.equal(now.messages.some((message) => message.message === ids.reminder && message.quote === 'A friendly reminder that invoice 318 is due this Friday.'), true);
  assert.equal((await messages(it)).find((row) => row.id === ids.reminder)!.outcome, 'linked');
  assert.ok(now.history.some((line) => line.what === 'A sort changed the summary, latest update, timing.'));
  assert.equal(now.history.some((line) => line.what.includes('title') && line.who !== 'you'), false);

  // It is recorded as the change it is: one line, under the agent, on the matter.
  const added = (await it.activity()).slice(0, -before || undefined);
  assert.deepEqual(added.map((entry) => [entry.who, entry.operation, entry.on, entry.result]), [[`agent:${it.sorterAgent.id}`, 'sort_record', `matter:${matter}`, 'owner_field']]);

  // A field given the value the person set is not a change, and not refused.
  await it.notice([LATER.landed]);
  await it.sorter.call('sort_next');
  const waiting = (await messages(it)).find((row) => row.outcome === null)!;
  const same = await it.sorter.call('sort_record', { message: waiting.id, outcome: 'linked', matter, title: 'Pay Brannock for the flagstone', quote: 'One more thing.', sender: 'Odalys Ferrant' });
  assert.equal(same.result, 'recorded');
  assert.deepEqual(same.left, []);
  await assertOutcomesMatchHistory(it.database);
});

test('an agent may close a matter and one operation by the person reopens it; a later linked message reopens a done matter, an earlier one does not; a dismissed matter is not changed', async () => {
  const it = await fresh();
  const soon = new Date(Date.now() + 3_600_000);
  const who = `agent:${it.sorterAgent.id}`;
  // The energy bill, and then the mail that says it was paid.
  const ids = await it.notice([mail('energy'), LATER.settled]);
  const agent = newAgent();
  await sortAll(agent, it.sorter);
  const matter = agent.matters.get('energy')!;
  const closing = agent.answers.get(ids.settled!)!;
  assert.deepEqual([closing.result, closing.closed, closing.reopened], ['recorded', true, false]);

  // The agent's close shows in the history, under the agent.
  const closed = await page(it, matter);
  assert.equal(closed.matter.state, 'done');
  assert.deepEqual({ ...closed.history.find((line) => line.what === 'Marked done.'), at: '' }, { at: '', who, what: 'Marked done.' });
  // The link that carried the close did not reopen it.
  assert.equal(closed.messages.length, 2);

  // One operation by the person reopens it.
  const reopened = await it.onScreen.call('matter_set_state', { matter, to: 'open' });
  assert.equal(reopened.result, 'changed');
  assert.equal((await page(it, matter)).matter.state, 'open');

  // A message that happened before the person reopened it cannot close it
  // again. The rest of that record still lands.
  const older = await it.notice([mail('survey'), mail('gala')]);
  assert.equal((await it.sorter.call('sort_start')).result, 'started');
  await it.sorter.call('sort_next');
  const tried = await it.sorter.call('sort_record', { message: older.survey, outcome: 'linked', matter, quote: 'Tell us how we did.', sender: 'Tidewell Garden Centre', close: true, latest_update: 'An older mail.' });
  assert.deepEqual([tried.result, tried.closed], ['recorded', false]);
  assert.ok(tried.description.includes('The matter was not closed: it was put back on the Brief after this message happened.'));
  const still = await page(it, matter);
  assert.deepEqual([still.matter.state, still.matter.latest_update, still.messages.length], ['open', 'An older mail.', 3]);

  // The person marks it done. A linked message that happened before that
  // does not reopen it.
  assert.equal((await it.atCommandLine.call('matter_set_state', { matter, to: 'done' })).result, 'changed');
  const earlier = await it.sorter.call('sort_record', { message: older.gala, outcome: 'linked', matter, quote: 'The gala is on the 14th.', sender: 'Swim club' });
  assert.deepEqual([earlier.result, earlier.reopened], ['recorded', false]);
  assert.equal((await page(it, matter)).matter.state, 'done');

  // One that happened after it was closed reopens it, as part of the record
  // that links it, under its caller.
  // These two happened an hour from now, later than any close so far. They
  // are noticed now, as mail is.
  const later = await it.notice([LATER.landed, mail('invoice')], soon, new Date());
  await it.sorter.call('sort_next');
  const after = await it.sorter.call('sort_record', { message: later.landed, outcome: 'linked', matter, quote: 'One more thing.', sender: 'Odalys Ferrant' });
  assert.deepEqual([after.result, after.reopened], ['recorded', true]);
  const open = await page(it, matter);
  assert.equal(open.matter.state, 'open');
  assert.deepEqual({ ...open.history.find((line) => line.what === 'Reopened.' && line.who === who), at: '' }, { at: '', who, what: 'Reopened.' });
  // The person dismisses it.
  assert.equal((await it.onScreen.call('matter_set_state', { matter, to: 'dismissed' })).result, 'changed');

  // A dismissed matter is never changed by an agent: nothing of the record lands.
  const dismissed = await page(it, matter);
  const refused = await it.sorter.call('sort_record', { message: later.invoice, outcome: 'linked', matter, quote: 'Attached is invoice 318.', sender: 'Brannock Stone accounts', latest_update: 'A way around.', close: false });
  assert.equal(refused.result, 'matter_dismissed');
  assert.deepEqual(await page(it, matter), dismissed);
  assert.equal((await messages(it)).find((row) => row.id === later.invoice)!.outcome, null);
  // Only the person reopens it.
  assert.equal((await it.sorter.call('matter_set_state', { matter, to: 'open' })).result, 'not_allowed');
  await assertOutcomesMatchHistory(it.database);
});

test('a held message is listed with its reason, and the person sends it back to be sorted; its earlier outcomes stay in its history', async () => {
  const it = await fresh();
  const ids = await it.notice([mail('unclear'), mail('survey')]);
  const agent = newAgent();
  await sortAll(agent, it.sorter);
  const who = `agent:${it.sorterAgent.id}`;

  const listed = await it.reader.call('held_list');
  assert.equal(listed.result, 'listed');
  const held = listed.held as { id: string; account: string; provider_id: string; reason: string; held_by: string }[];
  assert.deepEqual(held.map((message) => [message.id, message.account, message.provider_id, message.reason, message.held_by]), [
    [ids.unclear, WORK, 'pm-work-0004', 'It does not say which job or what was discussed.', who],
  ]);
  // The list holds IDs and the reason, and none of the mail's words.
  assert.equal(JSON.stringify(listed).includes('thing we discussed on site'), false);

  // Only the person releases. An agent is refused, and the message stays held.
  assert.equal((await it.sorter.call('held_release', { message: ids.unclear })).result, 'not_allowed');
  assert.equal((await status(it)).accounts.find((account) => account.account === WORK)!.held, 1);
  const released = await it.onScreen.call('held_release', { message: ids.unclear });
  assert.deepEqual([released.result, released.message], ['released', ids.unclear]);
  assert.deepEqual((await status(it)).accounts.map((account) => [account.account, account.waiting, account.held]), [[HOME, 0, 0], [WORK, 1, 0]]);
  assert.deepEqual((await it.reader.call('held_list')).held, []);
  // Releasing it again, or a message that is not held, or one that is unknown.
  assert.equal((await it.atCommandLine.call('held_release', { message: ids.unclear })).result, 'not_held');
  assert.equal((await it.onScreen.call('held_release', { message: ids.survey })).result, 'not_held');
  assert.equal((await it.onScreen.call('held_release', { message: 'abcdef0123456789' })).result, 'not_held');
  const line = (await it.activity()).find((entry) => entry.operation === 'held_release' && entry.result === 'released')!;
  assert.deepEqual([line.who, line.on], ['you', `message:${ids.unclear}`]);

  // It is sorted again, and its history keeps every outcome it had.
  assert.equal((await it.sorter.call('sort_start')).result, 'started');
  const next = await it.sorter.call('sort_next');
  assert.deepEqual((next.messages as Handed[]).map((handed) => handed.id), [ids.unclear]);
  assert.equal((await it.sorter.call('sort_record', { message: ids.unclear, outcome: 'no_action', reason: 'The person said it needs nothing.' })).result, 'recorded');
  const history = (await it.database.prepare('SELECT what, who FROM sorting_history WHERE message = ? ORDER BY id').bind(ids.unclear).all<{ what: string; who: string }>()).results;
  assert.deepEqual(history, [
    { what: 'held', who },
    { what: 'released', who: 'you' },
    { what: 'no_action', who },
  ]);
  await assertOutcomesMatchHistory(it.database);

  // A message held in a run that is still open, and released, is that run's
  // to sort again: the run's receipt counts it as it ends up.
  const more = await it.notice([mail('invoice')]);
  await it.sorter.call('sort_next');
  assert.equal((await it.sorter.call('sort_record', { message: more.invoice, outcome: 'held', reason: 'Not sure.' })).result, 'recorded');
  assert.equal((await it.onScreen.call('held_release', { message: more.invoice })).result, 'released');
  const receipt = (await it.sorter.call('sort_finish')).receipt as Receipt;
  assert.deepEqual(countsFor(receipt, WORK), { account: WORK, offered: 2, no_action: 1, linked: 0, held: 0, gone: 0, left_waiting: 1, not_offered: 0 });
  await assertOutcomesMatchHistory(it.database);
});

test('a message gone before sorting is recorded as no action by Diligent, and one whose mailbox cannot be read is left waiting and counted so', async () => {
  const it = await fresh();
  const ids = await it.notice([mail('invoice'), LATER.away]);
  const vanished = await loadGoneMessage(it.database, WORK);
  assert.equal((await it.sorter.call('sort_start')).result, 'started');
  const kept = await it.keptAnswers();
  const lines = (await it.activity()).length;

  const next = await it.sorter.call('sort_next');
  assert.equal(next.result, 'messages');
  assert.deepEqual((next.messages as Handed[]).map((handed) => handed.id), [ids.invoice]);
  assert.deepEqual(next.gone, [vanished]);
  // Not reachable is never gone: the message stays, waiting.
  assert.deepEqual(next.left, [{ message: ids.away, account: AWAY, why: 'not_reachable' }]);
  // `sort_next` is a read: no answer of it is kept, and it leaves no line.
  assert.equal(await it.keptAnswers(), kept);
  assert.equal((await it.activity()).length, lines);

  const rows = await messages(it);
  const gone = rows.find((row) => row.id === vanished)!;
  assert.deepEqual([gone.outcome, gone.reason, gone.outcome_by, gone.reachable], ['no_action', GONE_REASON, 'diligent', 'gone']);
  const away = rows.find((row) => row.id === ids.away)!;
  assert.deepEqual([away.outcome, away.reachable], [null, 'yes']);

  // A message the run was told it could not read was not handed over: it
  // cannot be recorded, whatever the agent knows of it.
  assert.equal((await it.sorter.call('sort_record', { message: ids.away, outcome: 'no_action' })).result, 'not_in_run');
  assert.equal((await it.sorter.call('sort_record', { message: vanished, outcome: 'held', reason: 'It is gone.' })).result, 'not_in_run');
  await recordOne(newAgent(), it.sorter, (next.messages as Handed[])[0]!);
  // The run is handed no more of the account it could not read.
  const none = await it.sorter.call('sort_next');
  assert.deepEqual([none.result, none.unread_accounts], ['none_left', [AWAY]]);
  const receipt = (await it.sorter.call('sort_finish')).receipt as Receipt;
  assert.equal(receipt.complete, false);
  assert.deepEqual(countsFor(receipt, WORK), { account: WORK, offered: 2, no_action: 0, linked: 1, held: 0, gone: 1, left_waiting: 0, not_offered: 0 });
  assert.deepEqual(countsFor(receipt, AWAY), { account: AWAY, offered: 1, no_action: 0, linked: 0, held: 0, gone: 0, left_waiting: 1, not_offered: 0 });
  // "Last complete sort" moves account by account.
  const now = await status(it);
  assert.equal(now.accounts.find((account) => account.account === WORK)!.last_complete_sort?.run, receipt.run.id);
  assert.equal(now.accounts.find((account) => account.account === AWAY)!.last_complete_sort, null);
  await assertOutcomesMatchHistory(it.database);
});

test('the handover level is the person\'s setting: at reference only IDs are handed over, and a change holds from the next batch', async () => {
  const it = await fresh();
  // Eleven mails: one more than a batch holds.
  const ids = await it.notice([...MAILS, ...Object.values(LATER)]);
  assert.equal(Object.keys(ids).length, BATCH + 1);
  const before = (await it.activity()).length;

  const others = { mail_look_back_days: 14, mail_check_minutes: 15, lanes: [] };
  assert.deepEqual((await it.reader.call('settings_get')).settings, { handover_level: 'full', ...others, mail_signature: '' });
  const changed = await it.onScreen.call('settings_set', { handover_level: 'reference' });
  assert.deepEqual([changed.result, changed.settings], ['changed', { handover_level: 'reference', ...others }]);
  assert.equal((await it.atCommandLine.call('settings_set', { handover_level: 'reference' })).result, 'already_so');
  // A setting it does not know is refused, and so is no setting at all.
  assert.equal((await it.onScreen.call('settings_set', { check_minutes: 5 })).result, 'invalid_input');
  assert.equal((await it.onScreen.call('settings_set', {})).result, 'invalid_input');
  assert.equal((await it.onScreen.call('settings_set', { handover_level: 'everything' })).result, 'invalid_input');
  assert.equal((await it.sorter.call('settings_set', { handover_level: 'full' })).result, 'not_allowed');
  // It is recorded like any change, whatever the answer.
  const added = (await it.activity()).slice(0, -before || undefined);
  assert.deepEqual(added.map((entry) => [entry.who, entry.operation, entry.result]).reverse(), [
    ['you', 'settings_set', 'changed'],
    ['you', 'settings_set', 'already_so'],
    ['you', 'settings_set', 'invalid_input'],
    ['you', 'settings_set', 'invalid_input'],
    ['you', 'settings_set', 'invalid_input'],
    [`agent:${it.sorterAgent.id}`, 'settings_set', 'not_allowed'],
  ]);
  for (const way of [it.onScreen, it.atCommandLine, it.sorter, it.reader]) {
    assert.deepEqual(await way.call('settings_get'), {
      result: 'settings',
      description: 'The settings: handover_level is reference, mail_look_back_days is 14, mail_check_minutes is 15, and no lanes are picked.',
      settings: { handover_level: 'reference', ...others, mail_signature: '' },
    });
  }

  // At reference, a batch is the message's IDs and nothing of its words.
  const agent = newAgent();
  assert.equal((await it.sorter.call('sort_start')).result, 'started');
  const first = await it.sorter.call('sort_next');
  assert.equal(first.handover_level, 'reference');
  const handed = first.messages as Handed[];
  assert.equal(handed.length, BATCH);
  assert.deepEqual(Object.keys(handed[0]!), ['id', 'kind', 'account', 'provider_id', 'thread', 'happened_at', 'hints']);
  assert.deepEqual([handed[0]!.id, handed[0]!.account, handed[0]!.provider_id, handed[0]!.thread], [ids.invoice, WORK, 'pm-work-0001', 'pt-work-stone']);
  assert.equal(JSON.stringify(first).includes('lanterns'), false);
  for (const message of handed.slice(0, 4)) {
    await recordOne(agent, it.sorter, message);
  }
  // The agent read each of those through a connection of its own.
  assert.equal(agent.ownReads.length, 4);

  // The person changes it back while the run is open: the next batch comes
  // with its words.
  assert.equal((await it.onScreen.call('settings_set', { handover_level: 'full' })).result, 'changed');
  const second = await it.sorter.call('sort_next');
  assert.equal(second.handover_level, 'full');
  assert.equal((second.messages as Handed[]).length, 6);
  assert.equal((second.messages as Handed[]).every((message) => message.words?.body.includes(MARKER)), true);
  // At full the one mailbox that cannot be reached is found out, and its mail stays waiting.
  assert.deepEqual((second.left as { account: string }[]).map((left) => left.account), [AWAY]);
  await assertOutcomesMatchHistory(it.database);
});

test('a run with no activity for 30 minutes ends as timed out, by Diligent: a Read agent\'s sort_status closes it once, with no activity line and no kept answer', async () => {
  const it = await fresh();
  const ids = await it.notice(MAILS.slice(0, 3));
  const agent = newAgent();
  const interrupted = await sortAll(agent, it.sorter, { recordAtMost: 1 });
  const run = (interrupted.started.run as { id: string }).id;

  // Time is moved on by moving what is stored back, as if it had all happened
  // that much earlier: when the mail was noticed, and then the run's own times.
  const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
  await it.database.prepare('UPDATE sources_messages SET noticed_at = ?').bind(minutesAgo(40)).run();
  // 29 minutes without activity: still open.
  await it.database.prepare('UPDATE sorting_runs SET active_at = ?, floor_at = ? WHERE id = ?').bind(minutesAgo(29), minutesAgo(29), run).run();
  assert.equal((await status(it)).run?.id, run);

  // 31 minutes: the next sorting operation to look closes it, a read included.
  const quietSince = minutesAgo(31);
  await it.database.prepare('UPDATE sorting_runs SET active_at = ?, floor_at = ? WHERE id = ?').bind(quietSince, quietSince, run).run();
  const kept = await it.keptAnswers();
  const activity = await it.activity();
  const [first, second] = await Promise.all([it.reader.call('sort_status'), it.reader.call('sort_status')]);
  assert.deepEqual(first, second);
  assert.equal(first.run, null);
  const seen = first as unknown as Status;
  const timedOutAt = new Date(new Date(quietSince).getTime() + 30 * 60_000).toISOString();
  for (const account of seen.accounts) {
    assert.deepEqual([account.last_attempt?.ended, account.last_attempt?.run, account.last_attempt?.at, account.last_complete_sort], ['timed_out', run, timedOutAt, null]);
  }

  // It ended once, as timed out, by Diligent, as of the moment its time ran out.
  const receipt = (await it.reader.call('sort_receipt', { run })).receipt as Receipt;
  assert.equal(isReceipt(receipt), true);
  assert.deepEqual([receipt.run.ended, receipt.run.ended_by, receipt.run.ended_at, receipt.complete], ['timed_out', 'diligent', timedOutAt, false]);
  assert.deepEqual(receipt.accounts.map((counts) => [counts.account, counts.offered, counts.linked, counts.left_waiting]), [[HOME, 1, 0, 1], [WORK, 2, 1, 1]]);
  const runs = (await it.database.prepare('SELECT id, ended, ended_by FROM sorting_runs').all()).results;
  assert.deepEqual(runs, [{ id: run, ended: 'timed_out', ended_by: 'diligent' }]);
  // The reads that caused it left no activity line and no kept answer.
  assert.deepEqual(await it.activity(), activity);
  assert.equal(await it.keptAnswers(), kept);

  // Its owner finds no open run, and what it recorded stays.
  assert.equal((await it.sorter.call('sort_record', { message: ids.deposit, outcome: 'no_action' })).result, 'run_ended');
  assert.equal((await it.sorter.call('sort_next')).result, 'run_ended');
  assert.equal((await messages(it)).filter((row) => row.outcome !== null).length, 1);
  // The receipt never changes.
  await sortAll(agent, it.sorter);
  assert.deepEqual((await it.reader.call('sort_receipt', { run })).receipt, receipt);
  await assertOutcomesMatchHistory(it.database);
});

// One walk through every sorting operation, by one way in. The answers are
// returned with the IDs, times and names that differ from walk to walk taken out.
async function walk(it: SortingInstall, way: 'screen' | 'commandLine' | 'agent'): Promise<unknown[]> {
  const sorter = way === 'screen' ? it.onScreen : way === 'commandLine' ? it.atCommandLine : it.sorter;
  const ids = await it.notice([mail('invoice'), mail('survey'), mail('unclear')]);
  const agent = newAgent();
  const answers: Record<string, unknown>[] = [];
  const call = async (operation: string, input: Record<string, unknown> = {}) => {
    const answer = await sorter.call(operation, input);
    answers.push({ operation, ...answer });
    return answer;
  };
  await call('settings_get');
  await call('sort_status');
  const started = await call('sort_start');
  await call('sort_start');
  const next = await call('sort_next');
  for (const handed of next.messages as Handed[]) {
    answers.push({ operation: 'sort_record', ...(await recordOne(agent, sorter, handed)) });
  }
  await call('sort_record', { message: ids.invoice, outcome: 'no_action' });
  await call('sort_next');
  await call('held_list');
  await call('sort_status');
  await call('sort_finish');
  await call('sort_finish');
  await call('sort_stop');
  await call('sort_receipt', { run: (started.run as { id: string }).id });
  await call('sort_status');
  // A second run, stopped by the caller that owns it.
  await it.notice([LATER.landed]);
  await call('sort_start');
  await call('sort_stop');
  await call('sort_status');
  // What is the person's: an agent is refused, the same from every way in.
  await call('held_release', { message: ids.unclear });
  await call('settings_set', { handover_level: 'reference' });
  await call('sort_status');
  const text = JSON.stringify(answers)
    .replace(/"(agent:[0-9a-f]+|you)"/g, '"WHO"')
    .replace(/[0-9a-f]{16}/g, 'ID')
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/g, 'TIME');
  return JSON.parse(text) as unknown[];
}

test('each sorting operation gives the same result from the screen, the command line and an agent connection', async () => {
  const [onScreen, atCommandLine, asAgent] = await Promise.all([fresh(), fresh(), fresh()]);
  const fromScreen = await walk(onScreen, 'screen');
  const fromCommandLine = await walk(atCommandLine, 'commandLine');
  const fromAgent = await walk(asAgent, 'agent');
  assert.deepEqual(fromCommandLine, fromScreen);

  // An agent is refused the two that are the person's, and so its last
  // answers differ: everything before them is the same.
  const personal = (answers: unknown[]) => answers.findIndex((answer) => (answer as { operation: string }).operation === 'held_release');
  assert.deepEqual(fromAgent.slice(0, personal(fromAgent)), fromScreen.slice(0, personal(fromScreen)));
  const results = (answers: unknown[]) => answers.slice(personal(answers), -1).map((answer) => [(answer as { operation: string }).operation, (answer as { result: string }).result]);
  assert.deepEqual(results(fromScreen), [['held_release', 'released'], ['settings_set', 'changed']]);
  assert.deepEqual(results(fromAgent), [['held_release', 'not_allowed'], ['settings_set', 'not_allowed']]);
  // The walk met every sorting operation and every result a full sort gives.
  const met = new Set(fromScreen.map((answer) => `${(answer as { operation: string }).operation}:${(answer as { result: string }).result}`));
  for (const expected of [
    'settings_get:settings', 'sort_status:status', 'sort_start:started', 'sort_start:resumed', 'sort_next:messages', 'sort_next:none_left',
    'sort_record:recorded', 'sort_record:not_in_run', 'held_list:listed', 'sort_finish:receipt', 'sort_finish:run_ended', 'sort_stop:run_ended',
    'sort_receipt:receipt', 'sort_stop:receipt', 'held_release:released', 'settings_set:changed',
  ]) {
    assert.ok(met.has(expected), expected);
  }
  // Each of the three recorded its changes under its own caller.
  for (const [it, who] of [[onScreen, 'you'], [atCommandLine, 'you'], [asAgent, `agent:${asAgent.sorterAgent.id}`]] as const) {
    const lines = (await it.activity()).filter((entry) => entry.operation.startsWith('sort_'));
    assert.deepEqual([...new Set(lines.map((entry) => entry.who))], [who]);
    assert.deepEqual(lines.map((entry) => `${entry.operation}:${entry.result}`).reverse(), [
      'sort_start:started', 'sort_start:resumed', 'sort_record:recorded', 'sort_record:recorded', 'sort_record:recorded', 'sort_record:not_in_run',
      'sort_finish:receipt', 'sort_finish:run_ended', 'sort_stop:run_ended', 'sort_start:started', 'sort_stop:receipt',
    ]);
    await assertOutcomesMatchHistory(it.database);
  }
});

test('each sorting change is recorded on what it changed, and an answer that changed nothing names nothing', async () => {
  const it = await fresh();
  const ids = await it.notice([mail('invoice'), mail('survey'), mail('unclear')]);
  const who = `agent:${it.sorterAgent.id}`;
  const before = (await it.activity()).length;
  const agent = newAgent();

  // Nothing to stop or finish yet.
  await it.sorter.call('sort_finish');
  await it.sorter.call('sort_stop');
  const started = await it.sorter.call('sort_start');
  const run = (started.run as { id: string }).id;
  await it.sorter.call('sort_start');
  await it.second.call('sort_start');
  const next = await it.sorter.call('sort_next');
  for (const handed of next.messages as Handed[]) {
    await recordOne(agent, it.sorter, handed);
  }
  const matter = agent.matters.get('stone')!;
  await it.sorter.call('sort_record', { message: ids.invoice, outcome: 'no_action' });
  await it.sorter.call('sort_record', { message: ids.invoice, outcome: 'held' });
  await it.onScreen.call('held_release', { message: ids.unclear });
  await it.onScreen.call('held_release', { message: ids.unclear });
  await it.sorter.call('sort_next');
  await it.sorter.call('sort_record', { message: ids.unclear, outcome: 'linked', matter: 'abcdef0123456789', quote: 'A quote.', sender: 'Jory Penhale' });
  await it.sorter.call('sort_record', { message: ids.unclear, outcome: 'linked', matter, quote: 'A quote.', sender: 'Jory Penhale', person: 'abcdef0123456789' });
  await it.onScreen.call('sort_stop');

  const added = (await it.activity()).slice(0, -before || undefined).reverse();
  assert.deepEqual(added.map((entry) => [entry.who, entry.operation, entry.on, entry.result]), [
    [who, 'sort_finish', null, 'run_ended'],
    [who, 'sort_stop', null, 'run_ended'],
    [who, 'sort_start', `run:${run}`, 'started'],
    [who, 'sort_start', `run:${run}`, 'resumed'],
    [`agent:${it.secondAgent.id}`, 'sort_start', null, 'run_open_elsewhere'],
    [who, 'sort_record', `matter:${matter}`, 'recorded'],
    [who, 'sort_record', `message:${ids.survey}`, 'recorded'],
    [who, 'sort_record', `message:${ids.unclear}`, 'recorded'],
    [who, 'sort_record', null, 'not_in_run'],
    [who, 'sort_record', null, 'invalid_input'],
    ['you', 'held_release', `message:${ids.unclear}`, 'released'],
    ['you', 'held_release', null, 'not_held'],
    [who, 'sort_record', null, 'unknown_matter'],
    [who, 'sort_record', null, 'unknown_person'],
    ['you', 'sort_stop', `run:${run}`, 'receipt'],
  ]);
  // The reads among those calls left no line: `sort_next` is not in the record.
  assert.equal(added.some((entry) => entry.operation === 'sort_next'), false);
  await assertOutcomesMatchHistory(it.database);
});

test('a person the person took off a matter is not proposed for it again, one already on it is not proposed twice, and a person the person names is on it at once', async () => {
  const it = await fresh();
  const ids = await it.notice([mail('deposit'), mail('sent'), LATER.landed, mail('invoice'), mail('survey')]);
  const agent = newAgent();
  assert.equal((await it.sorter.call('sort_start')).result, 'started');
  const handed = (await it.sorter.call('sort_next')).messages as Handed[];
  const byId = (id: string) => handed.find((one) => one.id === id)!;
  const peopleRows = async () => (await it.database.prepare('SELECT id, name, confirmed FROM people ORDER BY name').all<{ id: string; name: string; confirmed: string }>()).results;

  // The first mail proposes her. She is unconfirmed until the person accepts.
  const first = await recordOne(agent, it.sorter, byId(ids.deposit!));
  assert.equal(first.person, 'proposed');
  const matter = agent.matters.get('fence')!;
  const proposed = (await page(it, matter)).people;
  assert.deepEqual(proposed.map((person) => person.state), ['proposed']);
  assert.deepEqual((await peopleRows()).map((person) => [person.name, person.confirmed]), [['Odalys Ferrant', 'no']]);

  // The person takes her off the matter.
  assert.equal((await it.onScreen.call('link_remove_person', { link: proposed[0]!.link })).result, 'removed');

  // The next mail names her again: by name, and then by her ID. She is not
  // proposed again, no second record of her is made, and the rest lands.
  const again = await recordOne(agent, it.sorter, byId(ids.sent!));
  assert.deepEqual([again.result, again.person, again.person_link], ['recorded', 'removed_earlier', null]);
  const byHerId = await it.sorter.call('sort_record', { ...recordFor(agent, LATER.landed, ids.landed!), person: proposed[0]!.person });
  assert.deepEqual([byHerId.result, byHerId.person], ['recorded', 'removed_earlier']);
  assert.deepEqual((await page(it, matter)).people, []);
  assert.equal((await peopleRows()).length, 1);
  assert.equal((await page(it, matter)).messages.length, 3);

  // Someone else is proposed as usual, and naming them twice proposes them once.
  const other = { message: ids.invoice, outcome: 'linked', matter, quote: 'Attached is invoice 318.', sender: 'Brannock Stone accounts', person_name: 'Quillon Marsh' };
  assert.equal((await it.sorter.call('sort_record', other)).person, 'proposed');
  const receipt = (await it.sorter.call('sort_finish')).receipt as Receipt;
  assert.equal(receipt.complete, false);

  // The person sorts the last one by hand and names the same person: already
  // on the matter. A person the person names themself is on it at once.
  assert.equal((await it.onScreen.call('sort_start')).result, 'started');
  await it.onScreen.call('sort_next');
  const byHand = await it.onScreen.call('sort_record', { message: ids.survey, outcome: 'linked', matter, quote: 'Tell us how we did.', sender: 'Tidewell Garden Centre', person_name: 'Quillon Marsh' });
  assert.deepEqual([byHand.result, byHand.person], ['recorded', 'already_on']);
  await it.notice([mail('energy')]);
  const more = ((await it.onScreen.call('sort_next')).messages as Handed[])[0]!;
  const added = await it.onScreen.call('sort_record', { message: more.id, outcome: 'linked', matter, quote: 'Your November statement is ready.', sender: 'Harrowgate Energy', person_name: 'Wynn Tolliver' });
  assert.deepEqual([added.result, added.person], ['recorded', 'added']);
  assert.deepEqual((await page(it, matter)).people.map((person) => person.state).sort(), ['active', 'proposed']);
  assert.deepEqual((await peopleRows()).map((person) => [person.name, person.confirmed]), [['Odalys Ferrant', 'no'], ['Quillon Marsh', 'no'], ['Wynn Tolliver', 'no']]);
  await assertOutcomesMatchHistory(it.database);
});

test('the held list holds at most 100 messages, the longest held first, and says when there are more', async () => {
  const it = await fresh();
  // 101 held messages, written as sorting writes them: the outcome on the
  // message's row and its line of history.
  const at = (minute: number) => new Date(Date.UTC(2026, 10, 20, 8, minute)).toISOString();
  for (let index = 0; index <= HELD_LIMIT; index += 1) {
    const id = `held${String(index).padStart(4, '0')}`;
    await it.database
      .prepare("INSERT INTO sources_messages (id, kind, account, provider_id, thread, happened_at, noticed_at, hints, reachable, outcome, reason, outcome_by, outcome_at, run) VALUES (?, 'mail', 'work', ?, NULL, ?, ?, '[]', 'yes', 'held', 'Not sure.', 'you', ?, 'a1b2c3d4')")
      .bind(id, `pm-${id}`, at(0), at(0), at(index))
      .run();
    await it.database.prepare("INSERT INTO sorting_history (message, what, reason, who, at, run) VALUES (?, 'held', 'Not sure.', 'you', ?, 'a1b2c3d4')").bind(id, at(index)).run();
  }
  const listed = await it.reader.call('held_list');
  const held = listed.held as { id: string }[];
  assert.equal(held.length, HELD_LIMIT);
  assert.deepEqual([held[0]!.id, held.at(-1)!.id], ['held0000', 'held0099']);
  assert.equal(listed.description, `More than ${HELD_LIMIT} messages are held. These are the ${HELD_LIMIT} held longest.`);
  assert.equal((await status(it)).accounts[0]!.held, HELD_LIMIT + 1);
  // One fewer, and it says how many.
  assert.equal((await it.onScreen.call('held_release', { message: 'held0100' })).result, 'released');
  assert.equal((await it.reader.call('held_list')).description, `Held messages: ${HELD_LIMIT}.`);
  await assertOutcomesMatchHistory(it.database);
});

test('a Stop for a run that has ended stops nothing, even when another run has opened since; a call names its run, and a read takes no request ID', async () => {
  const it = await fresh();
  await it.notice([mail('invoice'), mail('survey')]);
  // The person's screen shows run A.
  const first = ((await it.sorter.call('sort_start')).run as { id: string }).id;
  assert.equal(((await it.onScreen.call('sort_status')).run as { id: string }).id, first);
  // The agent finishes A and, with more mail in, opens run B.
  await it.sorter.call('sort_next', { run: first });
  assert.equal((await it.sorter.call('sort_finish', { run: first })).result, 'receipt');
  const second = ((await it.sorter.call('sort_start')).run as { id: string }).id;
  assert.notEqual(second, first);

  // The Stop the screen still shows names A. It stops nothing, from the
  // screen or the command line, and run B stays open.
  for (const way of [it.onScreen, it.atCommandLine]) {
    const stale = await way.call('sort_stop', { run: first });
    assert.equal(stale.result, 'run_ended');
    assert.equal(((await it.reader.call('sort_status')).run as { id: string }).id, second);
  }
  // The agent's own late calls for A do nothing in B either.
  assert.equal((await it.sorter.call('sort_next', { run: first })).result, 'run_ended');
  assert.equal((await it.sorter.call('sort_record', { run: first, message: 'abcdef0123456789', outcome: 'no_action' })).result, 'run_ended');
  assert.equal((await it.sorter.call('sort_finish', { run: first })).result, 'run_ended');
  // Another agent cannot stop B, though it names it.
  assert.equal((await it.second.call('sort_stop', { run: second })).result, 'run_ended');
  // A call that names no run is not what the operation takes.
  const bearer = { authorization: `Bearer ${it.tokens.sorter}` };
  for (const operation of ['sort_next', 'sort_finish', 'sort_stop']) {
    const input = operation === 'sort_next' ? {} : { request_id: crypto.randomUUID() };
    assert.equal((await post(it.install, operation, input, bearer)).answer.result, 'invalid_input', operation);
  }
  // A read takes no request ID: `sort_next` refuses one, and keeps no answer.
  const kept = await it.keptAnswers();
  assert.equal((await post(it.install, 'sort_next', { run: second, request_id: 'request-0001' }, bearer)).answer.result, 'invalid_input');
  assert.equal((await post(it.install, 'sort_next', { run: second }, bearer)).answer.result, 'messages');
  assert.equal(await it.keptAnswers(), kept);
  assert.equal(((await it.reader.call('sort_status')).run as { id: string }).id, second);

  // Named rightly, the person's Stop stops B.
  const stopped = await it.onScreen.call('sort_stop', { run: second });
  assert.deepEqual([stopped.result, (stopped.receipt as Receipt).run.id, (stopped.receipt as Receipt).run.ended_by], ['receipt', second, 'you']);
  assert.equal((await it.reader.call('sort_status')).run, null);
  await assertOutcomesMatchHistory(it.database);
});

test('an agent\'s allowed Brief actions keep the exact original a sort attached', async () => {
  const it = await fresh();
  const linked = MAILS.find((one) => one.sort.outcome === 'linked')!;
  const label = linked.sort.outcome === 'linked' ? linked.sort.matter : undefined;
  assert.ok(label);
  const ids = await it.notice([linked]);
  const sorter = newAgent();
  await sortAll(sorter, it.sorter);
  const matter = sorter.matters.get(label)!;
  assert.ok(matter);

  // The exact original, attached by the supported sorting route, as the owner
  // reads it back.
  const before = await page(it, matter);
  const original = before.messages.find((one) => one.message === ids[linked.label]);
  assert.ok(original, 'the sort attached the exact source message');

  // One named Act agent, allowed by the owner to use ordinary Brief actions.
  const created = await it.onScreen.call('agent_create', { name: 'Fictional Brief agent', level: 'prepare' });
  const made = created.agent as { id: string };
  const granted = await it.onScreen.call('agent_set', { agent: made.id, level: 'act' });
  assert.equal(granted.result, 'act_granted');
  assert.equal((await it.onScreen.call('brief_authority_set', {
    agent: made.id, allowed: true, revision: 0, request_id: crypto.randomUUID(),
  })).result, 'saved');
  const act = await agentConnection(it.install, String(granted.token), 'newer');
  try {
    let shown = await page(it, matter);
    assert.equal((await act.call('matter_set_state', { matter, to: 'dismissed', version: shown.matter.version, request_id: crypto.randomUUID() })).result, 'changed');
    shown = await page(it, matter);
    assert.equal((await act.call('matter_set_state', { matter, to: 'open', version: shown.matter.version, request_id: crypto.randomUUID() })).result, 'changed');
    shown = await page(it, matter);
    assert.equal((await act.call('matter_edit', { matter, version: shown.matter.version, notes: 'Held by the agent.', request_id: crypto.randomUUID() })).result, 'changed');

    // The ordinary actions changed the matter only: the original is the same
    // link to the same source message, still reachable.
    const after = await page(it, matter);
    assert.deepEqual(after.messages, before.messages);
    assert.deepEqual(after.people, before.people);
    assert.equal(after.matter.version, before.matter.version + 3);
    assert.deepEqual(after.matter.set_by_you, ['notes']);
    assert.equal(after.history.slice(0, 3).every((line) => line.who === `agent:${made.id}`), true);
  } finally {
    await act.close();
  }
});
