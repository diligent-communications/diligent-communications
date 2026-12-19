import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { madeUp, madeUpKey, REPOSITORY } from '../../../host/test/helpers/local-install.ts';
import { northbankMorning } from '../fixtures/northbank.ts';

export const NORTHBANK_LIFETIME = 60 * 60_000;

export type Sample = {
  password: string;
  signInKey: string;
  morning: number;
  expiresAt: number;
};

export function northbankFolder(): string {
  const checkout = realpathSync(REPOSITORY);
  const id = createHash('sha256').update(checkout).digest('hex').slice(0, 24);
  return path.join(realpathSync(tmpdir()), `diligent-northbank-${id}`);
}

// Hold a local SQLite file lock while the Host is running. The OS releases it
// if the launcher is interrupted. A second command never takes over a process
// or opens the same D1 store for writing.
export function openNorthbankWorkspace(root: string, revision: string) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  if (realpathSync(root) !== root) throw new Error('The Northbank folder must be a local directory.');
  const lock = new DatabaseSync(path.join(root, 'launcher.sqlite'), { timeout: 0 });
  try {
    lock.exec('BEGIN IMMEDIATE');
  } catch (error) {
    lock.close();
    if ((error as { errcode?: unknown }).errcode === 5) return null; // SQLITE_BUSY
    throw error;
  }
  let metadata: DatabaseSync | undefined;
  try {
    metadata = new DatabaseSync(path.join(root, 'sample.sqlite'));
    metadata.exec(`PRAGMA secure_delete = ON;
      CREATE TABLE IF NOT EXISTS sample (
        id INTEGER PRIMARY KEY CHECK (id = 1), revision TEXT NOT NULL,
        password TEXT NOT NULL, signInKey TEXT NOT NULL, morning INTEGER NOT NULL, expiresAt INTEGER NOT NULL
      )`);
  } catch (error) {
    metadata?.close();
    lock.close();
    throw error;
  }
  const state = metadata;

  const data = path.join(root, 'workspace');
  const cookieScope = createHash('sha256').update(root).digest('hex').slice(0, 24);
  function discard() {
    // Only the fixed sample subfolder can be removed. Refuse a redirected
    // directory so a misplaced link cannot delete another workspace's files.
    const entry = lstatSync(data, { throwIfNoEntry: false });
    if (entry !== undefined) {
      if (!entry.isDirectory() || realpathSync(data) !== data || path.dirname(data) !== root) {
        throw new Error('The Northbank data folder is not the launcher’s workspace.');
      }
      rmSync(data, { recursive: true, maxRetries: 5, retryDelay: 100 });
    }
    state.exec('DELETE FROM sample');
  }

  return {
    data,
    cookieScope,
    resume(now: number): Sample | undefined {
      const saved = state.prepare('SELECT revision, password, signInKey, morning, expiresAt FROM sample WHERE id = 1')
        .get() as (Sample & { revision: string }) | undefined;
      if (saved !== undefined && (typeof saved.revision !== 'string' || !saved.revision ||
          typeof saved.password !== 'string' || !saved.password.startsWith('northbank-') ||
          typeof saved.signInKey !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(saved.signInKey) ||
          !Number.isSafeInteger(saved.morning) || saved.morning <= 0 ||
          !Number.isSafeInteger(saved.expiresAt) || saved.expiresAt - NORTHBANK_LIFETIME < saved.morning)) {
        throw new Error('The saved Northbank launcher metadata is malformed.');
      }
      if (saved !== undefined && saved.revision === revision && saved.expiresAt > now) {
        if (realpathSync(data) !== data) throw new Error('The Northbank data folder must be a local directory.');
        return saved;
      }
      discard();
      mkdirSync(data, { mode: 0o700 });
    },
    newSample(now: number): Sample {
      return {
        password: madeUp('northbank'), signInKey: madeUpKey(), morning: northbankMorning(new Date(now)),
        expiresAt: now + NORTHBANK_LIFETIME,
      };
    },
    save(sample: Sample) {
      state.prepare('INSERT INTO sample VALUES (1, ?, ?, ?, ?, ?)')
        .run(revision, sample.password, sample.signInKey, sample.morning, sample.expiresAt);
    },
    discard,
    close() {
      try {
        state.close();
      } finally {
        lock.close();
      }
    },
  };
}
