// Organising mail, apart from drawing: what each change does to a row on
// the screen, which rows it takes out of the place shown, the changes
// offered, the turns of 50, the line that says what came of a change, and
// Undo's opposite change.
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';

type Row = { thread: string; labels: string[]; unread: boolean };
type Organising = {
  MAIL_CHANGE_MOST: number;
  MAIL_CHANGES: string[];
  changedRow(row: Row, change: string, label?: string | null): Row;
  leavesPlace(place: string, change: string, label?: string | null): boolean;
  mailActions(place: string, rows: Row[]): { change: string; name: string; key: string }[];
  labelChoices(labels: unknown, rows: Row[]): { id: string; name: string; on: boolean }[];
  changeTurns(threads: string[]): string[][];
  changeLine(change: string, counts: { done: number; not_done: number; gone: number; unknown?: number }): string;
  oppositeChange(change: string): string;
  rowsItChanged(before: Row[], change: string, label?: string | null): Row[];
  orderPutBack(current: string[], before: string[], back: string[]): string[];
  rowFromThread(read: unknown): Record<string, unknown>;
};

const mail = (await import(pathToFileURL(path.join(import.meta.dirname, '..', 'public', 'mail.js')).href)) as Organising;

const row = (thread: string, labels: string[]): Row => ({ thread, labels, unread: labels.includes('UNREAD') });

test('each change moves the labels the install asks Gmail to move, and unread follows UNREAD; archive marks nothing read', () => {
  const inbox = row('t1', ['INBOX', 'UNREAD', 'Label_1']);
  const cases: [string, string[]][] = [
    ['archive', ['UNREAD', 'Label_1']],
    ['inbox', ['INBOX', 'UNREAD', 'Label_1']],
    ['read', ['INBOX', 'Label_1']],
    ['unread', ['INBOX', 'UNREAD', 'Label_1']],
    ['star', ['INBOX', 'UNREAD', 'Label_1', 'STARRED']],
    ['unstar', ['INBOX', 'UNREAD', 'Label_1']],
    ['spam', ['UNREAD', 'Label_1', 'SPAM']],
    ['not_spam', ['INBOX', 'UNREAD', 'Label_1']],
    ['trash', ['INBOX', 'UNREAD', 'Label_1', 'TRASH']],
    ['untrash', ['INBOX', 'UNREAD', 'Label_1']],
  ];
  for (const [change, labels] of cases) {
    assert.deepEqual(mail.changedRow(inbox, change).labels, labels, change);
  }
  assert.equal(mail.changedRow(inbox, 'archive').unread, true, 'archive marks nothing read');
  assert.equal(mail.changedRow(inbox, 'read').unread, false);
  assert.deepEqual(mail.changedRow(inbox, 'label_add', 'Label_2').labels, ['INBOX', 'UNREAD', 'Label_1', 'Label_2']);
  assert.deepEqual(mail.changedRow(inbox, 'label_remove', 'Label_1').labels, ['INBOX', 'UNREAD']);
  assert.deepEqual([...mail.MAIL_CHANGES].sort(), ['archive', 'inbox', 'label_add', 'label_remove', 'not_spam', 'read', 'spam', 'star', 'trash', 'unread', 'unstar', 'untrash']);
});

test('a change takes its conversations out of the place shown only when it takes off what that place lists by, or moves them to or from Spam or Trash', () => {
  const leaves = (place: string, change: string, label?: string) => mail.leavesPlace(place, change, label ?? null);
  for (const tab of ['primary', 'updates', 'promotions']) {
    assert.equal(leaves(tab, 'archive'), true, tab);
  }
  assert.equal(leaves('all', 'archive'), false);
  assert.equal(leaves('label:Label_1', 'archive'), false);
  assert.equal(leaves('', 'archive'), false, 'a search keeps what is archived');
  assert.equal(leaves('starred', 'unstar'), true);
  assert.equal(leaves('primary', 'unstar'), false);
  assert.equal(leaves('label:Label_1', 'label_remove', 'Label_1'), true);
  assert.equal(leaves('label:Label_1', 'label_remove', 'Label_2'), false);
  for (const place of ['primary', 'all', 'starred', 'label:Label_1', '']) {
    assert.equal(leaves(place, 'trash'), true, place);
    assert.equal(leaves(place, 'spam'), true, place);
  }
  assert.equal(leaves('trash', 'trash'), false);
  assert.equal(leaves('spam', 'spam'), false);
  assert.equal(leaves('trash', 'untrash'), true);
  assert.equal(leaves('spam', 'not_spam'), true);
  for (const change of ['inbox', 'read', 'unread', 'star', 'label_add']) {
    assert.equal(leaves('primary', change, 'Label_1'), false, change);
  }
});

test('the changes offered follow the rows picked and the place: Archive or Move to Inbox, Mark read or unread, Star or Unstar; Spam and Trash have their own', () => {
  const names = (place: string, rows: Row[]) => mail.mailActions(place, rows).map((action) => action.change);
  assert.deepEqual(names('primary', [row('a', ['INBOX', 'UNREAD']), row('b', ['INBOX'])]), ['archive', 'read', 'star', 'label', 'trash', 'spam']);
  assert.deepEqual(names('all', [row('a', ['INBOX']), row('b', [])]), ['inbox', 'unread', 'star', 'label', 'trash', 'spam']);
  assert.deepEqual(names('starred', [row('a', ['STARRED']), row('b', ['STARRED', 'INBOX'])]), ['inbox', 'unread', 'unstar', 'label', 'trash', 'spam']);
  assert.deepEqual(names('spam', [row('a', ['SPAM'])]), ['not_spam', 'trash']);
  assert.deepEqual(names('trash', [row('a', ['TRASH'])]), ['untrash']);
  const keys = Object.fromEntries(mail.mailActions('primary', [row('a', ['INBOX', 'UNREAD'])]).map((action) => [action.change, action.key]));
  assert.deepEqual(keys, { archive: 'e', read: 'Shift+I', star: 's', label: 'l', trash: '#', spam: '!' });
});

test("the label picker offers the person's own labels only, each pressed when every conversation picked has it", () => {
  const labels = { labels: [{ id: 'INBOX', name: 'INBOX', kind: 'system' }, { id: 'Label_1', name: 'Billing', kind: 'label' }, { id: 'Label_2', name: 'Porch', kind: 'label' }] };
  assert.deepEqual(mail.labelChoices(labels, [row('a', ['Label_1']), row('b', ['Label_1', 'Label_2'])]), [
    { id: 'Label_1', name: 'Billing', on: true },
    { id: 'Label_2', name: 'Porch', on: false },
  ]);
  assert.deepEqual(mail.labelChoices(null, [row('a', [])]), []);
});

test('many conversations are sent in turns of at most 50, in their order', () => {
  assert.equal(mail.MAIL_CHANGE_MOST, 50);
  const threads = Array.from({ length: 123 }, (_, index) => `t${index}`);
  const turns = mail.changeTurns(threads);
  assert.deepEqual(turns.map((turn) => turn.length), [50, 50, 23]);
  assert.deepEqual(turns.flat(), threads);
  assert.deepEqual(mail.changeTurns([]), []);
});

test('one plain line says what came of a change', () => {
  assert.equal(mail.changeLine('archive', { done: 2, not_done: 0, gone: 0 }), 'Archived 2 conversations.');
  assert.equal(mail.changeLine('star', { done: 1, not_done: 0, gone: 0 }), 'Starred 1 conversation.');
  assert.equal(mail.changeLine('trash', { done: 0, not_done: 3, gone: 0 }), 'Gmail did not move to Trash 3 conversations; they are back as they were.');
  assert.equal(mail.changeLine('read', { done: 1, not_done: 1, gone: 2 }), 'Marked read 1 conversation. Gmail did not mark read 1 conversation; it is back as it was. 2 conversations are no longer in Gmail, so they have gone from the list.');
  assert.equal(mail.changeLine('archive', { done: 1, not_done: 0, gone: 0, unknown: 2 }), 'Archived 1 conversation. Diligent could not tell whether Gmail made this change to 2 conversations; they are being read again from Gmail.');
  for (const change of ['archive', 'inbox', 'read', 'unread', 'star', 'unstar', 'label_add', 'label_remove', 'trash', 'untrash', 'spam', 'not_spam']) {
    assert.ok(mail.changeLine(change, { done: 1, not_done: 1, gone: 0 }).length > 0, change);
  }
});

test("Undo is the opposite change, made only on the conversations the change changed", () => {
  const pairs = [['archive', 'inbox'], ['read', 'unread'], ['star', 'unstar'], ['label_add', 'label_remove'], ['trash', 'untrash'], ['spam', 'not_spam']];
  for (const [one, other] of pairs) {
    assert.equal(mail.oppositeChange(one!), other);
    assert.equal(mail.oppositeChange(other!), one);
  }
  const before = [row('a', ['INBOX', 'UNREAD']), row('b', ['INBOX']), row('c', ['UNREAD'])];
  assert.deepEqual(mail.rowsItChanged(before, 'read').map((one) => one.thread), ['a', 'c'], 'b was read already');
  assert.deepEqual(mail.rowsItChanged(before, 'archive').map((one) => one.thread), ['a', 'b'], 'c was archived already');
  assert.deepEqual(mail.rowsItChanged(before, 'label_add', 'Label_1').map((one) => one.thread), ['a', 'b', 'c']);
});

test('conversations put back take their places as they were; anything listed since keeps its place after them', () => {
  assert.deepEqual(mail.orderPutBack(['b', 'd'], ['a', 'b', 'c', 'd'], ['a', 'c']), ['a', 'b', 'c', 'd']);
  assert.deepEqual(mail.orderPutBack(['b', 'e'], ['a', 'b', 'c'], ['a']), ['a', 'b', 'e']);
  assert.deepEqual(mail.orderPutBack(['b'], ['a', 'b'], []), ['b']);
});

test("a conversation's row from thread_get is the row mail_list gives: senders in order, the newest snippet and time, the count, every label, unread", () => {
  const read = {
    thread: 't1',
    history_id: '77',
    subject: 'Porch steps',
    messages: [
      { id: 'm2', from: 'Kit <kit@example.com>', at: '2026-11-30T10:00:00.000Z', labels: ['INBOX', 'UNREAD'], snippet: 'Second' },
      { id: 'm1', from: '"Hollis Brandt" <h@example.com>', at: '2026-11-30T09:00:00.000Z', labels: ['INBOX', 'Label_1'], snippet: 'First' },
      { id: 'm3', from: '<only@example.com>', at: '2026-11-30T11:00:00.000Z', labels: ['INBOX'], snippet: 'Third' },
    ],
  };
  assert.deepEqual(mail.rowFromThread(read), {
    thread: 't1',
    history_id: '77',
    from: ['Hollis Brandt', 'Kit', 'only@example.com'],
    subject: 'Porch steps',
    snippet: 'Third',
    at: '2026-11-30T11:00:00.000Z',
    count: 3,
    labels: ['INBOX', 'Label_1', 'UNREAD'],
    unread: true,
  });
});
