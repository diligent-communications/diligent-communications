import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { effectsTables } from '../src/fence.ts';

test('the numbered claim upgrades keep their exact SQL', () => {
  // Hash the computed SQL (and the order within a grouped step), so edits
  // to shared constants cannot silently rewrite an earlier migration.
  const hashes = effectsTables.steps.slice(0, 7).map((step) => createHash('sha256').update(JSON.stringify(step)).digest('hex'));
  assert.deepEqual(hashes, [
    'fdc410729d47636e27c8504faac454eb9b492d892418ec97d4448703ffb15f5e',
    '6e2fda46991d9fba5adeb00404643dd33fe8cc92f39cf2a51c9f9e9d9223a984',
    '959578c5a386777181e8f521467ec5ece56177b43788c7edf86d3abca52d4425',
    '617f6d73d125ff533bdebf1c764b6b420eaa9ea12ab2484e76d5ce30d14255bd',
    '7af170b6a8d0899ccb225c6423563f6df75c11375f8474aedbc3491b6bcd0e29',
    '494edb9c1493663726054266bed3a240d221d0172f63512230ce05d4699eba68',
    'ab764bb2f563f0e8db8029a497f549a1e19712d46f73a2a91f822aaba2cd415e',
  ]);
});
