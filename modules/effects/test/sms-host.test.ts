import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Store } from '../../store/src/store.ts';
import { hostedSmsClock } from '../src/sms-host.ts';

function readingStore(elapsed: () => number): Store {
  return {
    async rows() {
      return [{ elapsed: elapsed() }];
    },
  } as unknown as Store;
}

test('hosted SMS clock fails closed when the database wall clock steps backwards in one request', async () => {
  let elapsed = Date.now();
  const clock = hostedSmsClock(readingStore(() => elapsed));
  assert.ok(clock.continuity);
  const first = await clock.continuity();
  assert.ok(first, 'a normal database reading is usable');
  assert.equal(first.elapsedMs, elapsed);
  elapsed -= 60_000;
  assert.equal(await clock.continuity(), null,
    'a backwards database clock step must not keep the approval window alive');
});

test('hosted SMS clock fails closed when a fresh request sees the database clock behind the Worker clock', async () => {
  const elapsed = Date.now() - 4 * 60_000;
  const clock = hostedSmsClock(readingStore(() => elapsed));
  assert.ok(clock.continuity);
  assert.equal(await clock.continuity(), null,
    'a database clock four minutes behind the Worker clock is not trusted');
});

test('hosted SMS clock fails closed when the database clock is ahead of the Worker clock', async () => {
  const elapsed = Date.now() + 4 * 60_000;
  const clock = hostedSmsClock(readingStore(() => elapsed));
  assert.ok(clock.continuity);
  assert.equal(await clock.continuity(), null,
    'a database clock four minutes ahead of the Worker clock must not persist a future approval baseline');
});

test('hosted SMS clock does not treat overlapping reads of one database as a rollback', async () => {
  const base = Date.now();
  let resolveFirst!: (rows: { elapsed: number }[]) => void;
  const waiting = new Promise<{ elapsed: number }[]>((resolve) => { resolveFirst = resolve; });
  let calls = 0;
  const store: Store = {
    rows() {
      calls += 1;
      return calls === 1 ? waiting : Promise.resolve([{ elapsed: base }]);
    },
  } as unknown as Store;
  const ownerClock = hostedSmsClock(store);
  const phoneClock = hostedSmsClock(store);
  assert.ok(ownerClock.continuity && phoneClock.continuity);
  const ownerRead = ownerClock.continuity();
  const phoneRead = await phoneClock.continuity();
  assert.ok(phoneRead, 'the newer phone read is trusted');
  resolveFirst([{ elapsed: base - 10 }]);
  const ownerResult = await ownerRead;
  assert.ok(ownerResult, 'the earlier owner read arriving later is still trusted, not a rollback');
});
