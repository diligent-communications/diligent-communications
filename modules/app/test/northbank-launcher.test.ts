import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { newFolder } from '../../host/test/helpers/local-install.ts';
import { NORTHBANK_LIFETIME, openNorthbankWorkspace } from './helpers/northbank-workspace.ts';

function workspace(root: string, revision: string) {
  const opened = openNorthbankWorkspace(root, revision);
  assert.ok(opened);
  return opened;
}

test('the Northbank workspace has one writer and reopens before its original expiry', () => {
  const folder = newFolder('northbank-reopen');
  const revision = 'sample-revision';
  const now = Date.UTC(2026, 11, 17, 19, 0);
  const first = workspace(folder, revision);
  const sample = first.newSample(now);
  try {
    assert.equal(first.resume(now), undefined);
    writeFileSync(path.join(first.data, 'saved-note'), 'Fictional backup plan');
    first.save(sample, now);
    assert.equal(openNorthbankWorkspace(folder, revision), null);
  } finally {
    first.close();
  }

  const reopened = workspace(folder, revision);
  try {
    assert.equal(reopened.cookieScope, first.cookieScope);
    const saved = reopened.resume(now + NORTHBANK_LIFETIME - 1);
    assert.equal(saved?.password, sample.password);
    assert.equal(saved?.signInKey, sample.signInKey);
    assert.equal(saved?.morning, sample.morning);
    assert.equal(saved?.expiresAt, now + NORTHBANK_LIFETIME);
    assert.equal(readFileSync(path.join(reopened.data, 'saved-note'), 'utf8'), 'Fictional backup plan');
  } finally {
    reopened.close();
  }
});

test('an expired workspace, an interrupted seed and a changed revision each start fresh', () => {
  const folder = newFolder('northbank-freshness');
  const revision = 'sample-revision';
  const now = Date.UTC(2026, 11, 17, 19, 0);
  const first = workspace(folder, revision);
  const marker = path.join(first.data, 'old-note');
  const other = path.join(folder, 'neighbor');
  try {
    first.resume(now);
    writeFileSync(marker, 'Fictional backup plan');
    writeFileSync(other, 'Kept');
    first.save(first.newSample(now), now);
  } finally {
    first.close();
  }

  const expired = workspace(folder, revision);
  try {
    assert.equal(expired.resume(now + NORTHBANK_LIFETIME), undefined);
    assert.equal(existsSync(marker), false);
    writeFileSync(marker, 'Seed interrupted before committing the workspace');
  } finally {
    expired.close();
  }

  const recovered = workspace(folder, revision);
  try {
    assert.equal(recovered.resume(now), undefined);
    assert.equal(existsSync(marker), false);
    writeFileSync(marker, 'Fictional backup plan');
    recovered.save(recovered.newSample(now), now);
  } finally {
    recovered.close();
  }

  const changed = workspace(folder, 'next-revision');
  try {
    assert.equal(changed.resume(now), undefined);
    assert.equal(existsSync(marker), false);
    assert.equal(readFileSync(other, 'utf8'), 'Kept');
  } finally {
    changed.close();
  }
});
