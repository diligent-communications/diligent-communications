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
