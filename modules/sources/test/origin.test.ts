// Where a message came from, as sources gives it to the Brief: its kind and
// account, and nothing else of it.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { SourceMessage } from '../../../contracts/source-message.ts';
import { PART_TABLES } from '../../host/src/parts.ts';
import { startInstall } from '../../host/test/helpers/local-install.ts';
import type { Install } from '../../host/test/helpers/local-install.ts';
import { openStore } from '../../store/src/store.ts';
import type { Store } from '../../store/src/store.ts';
import { originOf } from '../src/origin.ts';
import { newMessageId, noticeWrite } from '../src/sources.ts';

let install: Install;
let store: Store;

before(async () => {
  install = await startInstall();
  store = await openStore((await install.database()) as unknown as D1Database, PART_TABLES);
});

after(async () => {
  await install?.close();
});

function message(kind: SourceMessage['kind'], account: string): SourceMessage {
  return {
    id: newMessageId(),
    kind,
    account,
    provider_id: `made-up-${newMessageId()}`,
    thread: 'made-up-thread',
    happened_at: '2026-11-20T09:00:00.000Z',
    noticed_at: '2026-11-20T09:05:00.000Z',
    hints: kind === 'mail' ? ['INBOX'] : ['in'],
    reachable: 'yes',
    outcome: null,
    reason: null,
    outcome_by: null,
    outcome_at: null,
    run: null,
  };
}

test("where each message came from is its kind and account, read in one query, and nothing else of it; a message the list does not have is left out", async () => {
  const mail = message('mail', 'work1');
  const text = message('text', 'phone1');
  const call = message('call', 'phone1');
  assert.equal(await store.land([noticeWrite(mail), noticeWrite(text), noticeWrite(call)]), 'landed');

  let queries = 0;
  const counted: Store = { ...store, rows: (...args) => ((queries += 1), store.rows(...args)) };
  const found = await originOf(counted, [mail.id, text.id, call.id, mail.id, 'ffffffffffffffff']);
  assert.equal(queries, 1, 'one query, whatever the number of IDs');
  assert.deepEqual(
    [...found].sort(([a], [b]) => (a < b ? -1 : 1)),
    [
      [mail.id, { kind: 'mail', account: 'work1' }],
      [text.id, { kind: 'text', account: 'phone1' }],
      [call.id, { kind: 'call', account: 'phone1' }],
    ].sort(([a], [b]) => (String(a) < String(b) ? -1 : 1)),
  );
  // Nothing of the message but its kind and account: not the provider's IDs, its times or its labels.
  const written = JSON.stringify([...found.values()]);
  for (const word of ['made-up-', 'INBOX', '2026-11-20']) {
    assert.equal(written.includes(word), false, word);
  }
  // No IDs, no query.
  queries = 0;
  assert.equal((await originOf(counted, [])).size, 0);
  assert.equal(queries, 0);
});
