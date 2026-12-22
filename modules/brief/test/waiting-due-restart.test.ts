import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';
import { madeUp, newFolder, startInstallOnDisk } from '../../host/test/helpers/local-install.ts';
import { screen } from '../../host/test/helpers/ways.ts';

type Running = Awaited<ReturnType<typeof startInstallOnDisk>>;

let running: Running | undefined;

async function stop(): Promise<void> {
  const install = running;
  running = undefined;
  await install?.close();
}

after(stop);

async function filesIn(folder: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    const full = path.join(folder, entry.name);
    if (entry.isDirectory()) found.push(...(await filesIn(full)));
    else if (entry.isFile()) found.push(full);
  }
  return found;
}

async function databaseFile(folder: string): Promise<string> {
  const matches = (await filesIn(folder)).filter((file) => file.includes(`${path.sep}d1${path.sep}`) && file.endsWith('.sqlite'));
  assert.equal(matches.length >= 1, true, 'the local D1 sqlite file exists');
  return matches[0]!;
}

function seedFictionalMatter(databasePath: string): { id: string; title: string; due: string } {
  const id = 'aa11bb22cc33dd44';
  const title = 'Fictional porch deposit';
  const due = '2026-12-15';
  const madeAt = '2026-12-01T08:00:00.000Z';
  const db = new DatabaseSync(databasePath);
  try {
    db.prepare(
      `INSERT INTO brief_matters (
        id, version, kind, lane, title, next_action, owed_by, summary, latest_update, timing,
        state, snoozed_until, main_action, notes, due, set_by_you, made_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      1,
      'money',
      'work',
      title,
      'Follow up on the deposit',
      'You',
      'Fictional matter for a restart regression.',
      '',
      '',
      'open',
      null,
      'none',
      '',
      null,
      '[]',
      madeAt,
    );
    db.prepare('INSERT INTO brief_history (matter, at, who, what) VALUES (?, ?, ?, ?)').run(id, madeAt, 'you', 'This matter was made.');
  } finally {
    db.close();
  }
  return { id, title, due };
}

test('Waiting and due date survive an actual local Host restart and reopen returns with the same due date and one correct history transition', async () => {
  const folder = newFolder('brief-waiting-restart');
  const setupCode = madeUp('setup-code');
  const password = madeUp('password');

  // First run: create the install's tables and set up the owner sign-in.
  running = await startInstallOnDisk(folder, setupCode);
  const first = screen(running);
  assert.equal((await first.call('password_set', { code: setupCode, password })).result, 'set');
  assert.equal((await first.call('sign_in', { password })).result, 'signed_in');
  // One plain read to be sure the install is fully up and its tables exist.
  assert.equal((await first.call('brief_list')).result, 'brief');
  await stop();

  // Seed one fictional matter directly into the disposable local store.
  const seeded = seedFictionalMatter(await databaseFile(folder));

  // Second run: set an ordinary due date and mark Waiting using existing owner operations.
  running = await startInstallOnDisk(folder, setupCode);
  const second = screen(running);
  assert.equal((await second.call('sign_in', { password })).result, 'signed_in');

  const beforeEdit = await second.call('matter_get', { matter: seeded.id });
  assert.equal(beforeEdit.result, 'matter');
  const edited = await second.call('matter_edit', { matter: seeded.id, version: (beforeEdit.matter as { version: number }).version, due: seeded.due });
  assert.equal(edited.result, 'changed');
  assert.equal((edited.matter as { due: string | null }).due, seeded.due);

  const waited = await second.call('matter_set_state', { matter: seeded.id, to: 'waiting' });
  assert.equal(waited.result, 'changed');
  assert.equal((waited.matter as { state: string; due: string | null }).state, 'waiting');
  assert.equal((waited.matter as { due: string | null }).due, seeded.due);

  const contact = await second.call('person_add', { name: 'Fictional follow-up contact' });
  assert.equal(contact.result, 'added');
  const followup = await second.call('matter_waiting_followup', {
    matter: seeded.id, version: (waited.matter as { version: number }).version,
    person: (contact.person as { id: string }).id, check_back: '2001-03-02',
  });
  assert.equal(followup.result, 'changed');

  const waitingBeforeRestart = await second.call('brief_list', { show: 'waiting' });
  const activeBeforeRestart = await second.call('brief_list');
  const waitingGroupsBefore = waitingBeforeRestart.groups as { matters: { id: string; due: string | null }[] }[];
  const activeGroupsBefore = activeBeforeRestart.groups as { matters: { id: string }[] }[];
  assert.equal(waitingGroupsBefore.flatMap((g) => g.matters).some((m) => m.id === seeded.id && m.due === seeded.due), true);
  assert.equal(activeGroupsBefore.flatMap((g) => g.matters).some((m) => m.id === seeded.id), false);

  // Observed restart boundary: stop the real local Host, then start it again against the same disposable store.
  await stop();
  running = await startInstallOnDisk(folder, setupCode);
  const third = screen(running);
  assert.equal((await third.call('sign_in', { password })).result, 'signed_in');

  const waitingAfterRestart = await third.call('brief_list', { show: 'waiting' });
  const activeAfterRestart = await third.call('brief_list');
  const waitingGroupsAfter = waitingAfterRestart.groups as { matters: { id: string; due: string | null; title: string }[] }[];
  const activeGroupsAfter = activeAfterRestart.groups as { matters: { id: string }[] }[];

  assert.equal(activeGroupsAfter.flatMap((g) => g.matters).some((m) => m.id === seeded.id), false, 'waiting matter must not appear in active Brief after restart');
  const waitingMatter = waitingGroupsAfter.flatMap((g) => g.matters).find((m) => m.id === seeded.id);
  assert.ok(waitingMatter, 'waiting matter appears in Waiting list after restart');
  assert.equal(waitingMatter!.due, seeded.due);
  assert.equal(waitingMatter!.title, seeded.title);

  const gotAfterRestart = await third.call('matter_get', { matter: seeded.id });
  assert.equal(gotAfterRestart.result, 'matter');
  assert.equal((gotAfterRestart.matter as { state: string; due: string | null }).state, 'waiting');
  assert.equal((gotAfterRestart.matter as { due: string | null }).due, seeded.due);
  assert.deepEqual(gotAfterRestart.waiting_followup, followup.waiting_followup);
  assert.deepEqual(waitingAfterRestart.waiting_followups, waitingBeforeRestart.waiting_followups);

  // Reopen explicitly and prove it returns with the same due date and one correct history transition.
  const reopened = await third.call('matter_set_state', { matter: seeded.id, to: 'open' });
  assert.equal(reopened.result, 'changed');
  assert.equal((reopened.matter as { state: string; due: string | null }).state, 'open');
  assert.equal((reopened.matter as { due: string | null }).due, seeded.due);

  const gotAfterReopen = await third.call('matter_get', { matter: seeded.id });
  assert.equal((gotAfterReopen.matter as { state: string; due: string | null }).state, 'open');
  assert.equal((gotAfterReopen.matter as { due: string | null }).due, seeded.due);

  const history = gotAfterReopen.history as { who: string; what: string }[];
  const waitingLines = history.filter((line) => line.what === 'Marked waiting.');
  const reopenLines = history.filter((line) => line.what === 'Back on the Brief.');
  assert.equal(waitingLines.length, 1);
  assert.equal(reopenLines.length, 1);
  assert.equal(history.filter((line) => line.what === 'Waiting follow-up set for 2001-03-02.').length, 1);
  assert.equal(gotAfterReopen.waiting_followup, undefined);
  // Newest first: reopen is the latest transition.
  assert.equal(history[0]?.what, 'Back on the Brief.');
  assert.equal(history[0]?.who, 'you');

  const activeAfterReopen = await third.call('brief_list');
  const activeGroupsAfterReopen = activeAfterReopen.groups as { matters: { id: string; due: string | null }[] }[];
  const reopenedInActive = activeGroupsAfterReopen.flatMap((g) => g.matters).find((m) => m.id === seeded.id);
  assert.ok(reopenedInActive, 'reopened matter returns to active Brief');
  assert.equal(reopenedInActive!.due, seeded.due);

  await stop();
});
