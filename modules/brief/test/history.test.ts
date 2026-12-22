import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isBriefLine } from '../../../contracts/brief-line.ts';
import type { BriefLine } from '../../../contracts/brief-line.ts';
import { isMatter } from '../../../contracts/matter.ts';
import type { HistoryLine, Matter } from '../../../contracts/matter.ts';
import type { Answer } from '../../../contracts/operation.ts';
import { screen } from '../../host/test/helpers/ways.ts';
import { noticeWrite } from '../../sources/src/sources.ts';
import { startBriefInstall } from './helpers/brief-install.ts';

type Group = { kind: string; count: number; matters: Matter[] };

function listed(answer: Answer): Matter[] {
  assert.equal(answer.result, 'brief');
  return (answer.groups as Group[]).flatMap(({ matters }) => matters);
}

const history = { show: 'history' };

test('History lists only Done and Dismissed in the existing groups, with the same reads and lane filtering', async (t) => {
  const it = await startBriefInstall();
  t.after(() => it.close());
  const { onScreen, atCommandLine, reader, preparer, brief: { matters, people } } = it;
  const before = await onScreen.call('brief_list');
  const deposit = listed(before).find(({ id }) => id === matters.deposit)!;
  const detailBefore = await onScreen.call('matter_get', { matter: deposit.id });
  const [original] = detailBefore.messages as { message: string; sent_at: string; quote: string }[];
  assert.ok(original);
  const source = noticeWrite({
    id: original.message, kind: 'mail', account: 'fixturebox', provider_id: 'fixture-original', thread: null,
    happened_at: original.sent_at, noticed_at: original.sent_at, hints: [], reachable: 'yes',
    outcome: null, reason: null, outcome_by: null, outcome_at: null, run: null,
  });
  const database = await it.install.database();
  await database.prepare(source.sql).bind(...source.values).run();
  const moved = await onScreen.call('matter_edit', { matter: deposit.id, version: deposit.version, lane: 'closed-job' });
  assert.equal(moved.result, 'changed');
  const done = await onScreen.call('matter_done', { matter: deposit.id, version: (moved.matter as Matter).version });
  assert.equal(done.result, 'changed');
  const current = await onScreen.call('brief_list');
  const active = await it.activity();

  const found = await onScreen.call('brief_list', history);
  assert.equal(found.result, 'brief');
  assert.equal(found.show, 'history');
  assert.deepEqual(found.counts, current.counts);
  assert.deepEqual(current.lanes, before.lanes);
  assert.deepEqual(found.lanes, ['closed-job', 'home', 'work']);
  assert.deepEqual((found.groups as Group[]).map(({ kind, count }) => [kind, count]), [['money', 2], ['do', 0], ['reply', 1]]);
  const shown = listed(found);
  assert.deepEqual(shown.map(({ id, state }) => [id, state]), [[deposit.id, 'done'], [matters.permit, 'done'], [matters.newsletter, 'dismissed']]);
  assert.deepEqual(shown[0], done.matter);
  assert.ok(shown.every(isMatter));

  const lines = found.lines as Record<string, BriefLine>;
  assert.deepEqual(Object.keys(lines).sort(), shown.map(({ id }) => id).sort());
  assert.ok(Object.values(lines).every(isBriefLine));
  const detail = await reader.call('matter_get', { matter: deposit.id });
  const marked = (detail.history as HistoryLine[]).find(({ what }) => what === 'Marked done.');
  assert.deepEqual(lines[deposit.id], {
    since: marked?.at,
    from: { kind: 'mail', account: 'fixturebox' },
    person: { id: people.halvik, name: 'Teodor Halvik', state: 'proposed', more: 0 },
  });
  const response = JSON.stringify(found);
  assert.equal(response.includes('fixture-original'), false);
  assert.equal(response.includes(original.quote), false);
  assert.ok(lines[deposit.id]!.since > lines[matters.permit!]!.since);
  for (const entry of shown) {
    assert.deepEqual((await reader.call('matter_get', { matter: entry.id })).matter, entry);
  }
  for (const way of [atCommandLine, reader, preparer]) {
    assert.deepEqual(await way.call('brief_list', history), found);
  }
  assert.deepEqual(await it.activity(), active);

  const narrowed = await onScreen.call('brief_list', { ...history, lane: 'closed-job' });
  assert.deepEqual(listed(narrowed), [shown[0]]);
  assert.deepEqual(narrowed.lanes, found.lanes);
  assert.deepEqual(narrowed.counts, { brief: 0, waiting: 0 });
  assert.deepEqual(listed(await onScreen.call('brief_list', { ...history, lane: 'missing' })), []);
  assert.equal((await onScreen.call('brief_list', { ...history, lane: 'Bad Lane' })).result, 'invalid_input');
  assert.equal((await screen(it.install).call('brief_list', history)).result, 'not_signed_in');
});

test('Restore from History uses the displayed version, preserves a newer decision, and survives a fresh read and replay', async (t) => {
  const it = await startBriefInstall();
  t.after(() => it.close());
  const { onScreen, atCommandLine, reader, preparer, brief: { matters } } = it;
  const current = (await onScreen.call('matter_get', { matter: matters.permit })).matter as Matter;
  const dated = await onScreen.call('matter_edit', { matter: current.id, version: current.version, due: '2099-01-15' });
  assert.equal(dated.result, 'changed');

  const selection = listed(await onScreen.call('brief_list', history));
  const staleSelection = listed(await atCommandLine.call('brief_list', history));
  assert.deepEqual(staleSelection, selection);
  assert.deepEqual(selection.map(({ state }) => state), ['done', 'dismissed']);
  const [done, dismissed] = selection;
  const restore = (matter: Matter) => ({ request_id: crypto.randomUUID(), matter: matter.id, version: matter.version, to: 'open' });
  const doneRequest = restore(done!);
  const dismissalRequest = restore(dismissed!);
  for (const agent of [reader, preparer]) {
    assert.equal((await agent.call('matter_set_state', restore(done!))).result, 'not_allowed');
  }
  const restoredDone = await onScreen.call('matter_set_state', doneRequest);
  assert.equal(restoredDone.result, 'changed');
  assert.deepEqual(restoredDone.matter, { ...done, state: 'open', version: done!.version + 1 });
  assert.deepEqual(listed(await onScreen.call('brief_list', history)), [dismissed]);
  const restoredDismissed = await onScreen.call('matter_set_state', dismissalRequest);
  assert.equal(restoredDismissed.result, 'changed');
  assert.deepEqual(restoredDismissed.matter, { ...dismissed, state: 'open', version: dismissed!.version + 1 });
  const active = listed(await onScreen.call('brief_list'));
  assert.deepEqual(active.find(({ id }) => id === done!.id), restoredDone.matter);
  assert.deepEqual(active.find(({ id }) => id === dismissed!.id), restoredDismissed.matter);

  const waiting = await onScreen.call('matter_set_state', { matter: done!.id, to: 'waiting', version: (restoredDone.matter as Matter).version });
  assert.equal(waiting.result, 'changed');
  const staleRequest = restore(staleSelection[0]!);
  const refused = await atCommandLine.call('matter_set_state', staleRequest);
  assert.equal(refused.result, 'changed_since');
  assert.deepEqual(refused.matter, waiting.matter);

  // A new request client with the same sign-in cookies, as on page reload.
  const reloaded = screen(it.install);
  for (const [name, value] of onScreen.cookies) reloaded.cookies.set(name, value);
  assert.deepEqual(await reloaded.call('matter_set_state', doneRequest), restoredDone);
  assert.deepEqual(await reloaded.call('matter_set_state', dismissalRequest), restoredDismissed);
  assert.deepEqual(await atCommandLine.call('matter_set_state', staleRequest), refused);
  const after = await reloaded.call('brief_list', history);
  assert.deepEqual(listed(after), []);
  assert.deepEqual(after.lines, {});
  assert.deepEqual(after.lanes, []);
  for (const expected of [waiting.matter, restoredDismissed.matter] as Matter[]) {
    const saved = await reloaded.call('matter_get', { matter: expected.id });
    assert.deepEqual(saved.matter, expected);
    assert.equal((saved.history as HistoryLine[]).filter(({ what }) => what === 'Reopened.').length, 1);
  }
  const stillWaiting = listed(await reloaded.call('brief_list', { show: 'waiting' })).find(({ id }) => id === done!.id);
  assert.equal(stillWaiting?.due, '2099-01-15');
});

test('a named check-back stays in Waiting, preserves Due and survives an exact replay and Done undo', async (t) => {
  const it = await startBriefInstall();
  t.after(() => it.close());
  const matter = it.brief.matters.deposit!;
  const before = (await it.onScreen.call('matter_get', { matter })).matter as Matter;
  const due = await it.onScreen.call('matter_edit', { matter, version: before.version, due: '2099-01-15' });
  const version = (due.matter as Matter).version;
  const person = it.brief.people.halvik;
  const payload = { matter, person, check_back: '2001-03-02', version, request_id: crypto.randomUUID() };
  assert.equal((await it.reader.call('matter_waiting_followup', payload)).result, 'not_allowed');
  assert.equal((await it.onScreen.call('matter_waiting_followup', { ...payload, request_id: crypto.randomUUID(), version: before.version })).result, 'changed_since');
  assert.equal((await it.onScreen.call('matter_waiting_followup', { ...payload, request_id: crypto.randomUUID(), check_back: '2026-02-30' })).result, 'invalid_input');
  const saved = await it.onScreen.call('matter_waiting_followup', payload);
  assert.equal(saved.result, 'changed');
  assert.deepEqual(await it.onScreen.call('matter_waiting_followup', payload), saved);
  assert.deepEqual(saved.waiting_followup, { person, name: 'Teodor Halvik', check_back: '2001-03-02' });
  const after = saved.matter as Matter;
  assert.equal(after.state, 'waiting');
  assert.equal(after.due, '2099-01-15');
  assert.equal(after.snoozed_until, null);
  const waiting = await it.reader.call('brief_list', { show: 'waiting' });
  assert.ok(listed(waiting).some(({ id }) => id === matter));
  assert.deepEqual((waiting.waiting_followups as Record<string, unknown>)[matter], saved.waiting_followup);
  assert.ok(!listed(await it.reader.call('brief_list')).some(({ id }) => id === matter));
  const history = async () => await it.reader.call('matter_get', { matter });
  assert.equal(((await history()).history as HistoryLine[]).filter(({ what }) => what === 'Waiting follow-up set for 2001-03-02.').length, 1);
  const done = await it.onScreen.call('matter_done', { matter, version: after.version });
  assert.equal((await history()).waiting_followup, undefined);
  assert.equal((await it.onScreen.call('matter_undo_done', { matter, done_version: done.done_version })).result, 'changed');
  assert.deepEqual((await history()).waiting_followup, saved.waiting_followup);
  await it.onScreen.call('matter_set_state', { matter, to: 'open' });
  await it.onScreen.call('matter_set_state', { matter, to: 'waiting' });
  assert.equal((await history()).waiting_followup, undefined, 'an ordinary new Waiting cycle does not reuse an old check-back');
});
