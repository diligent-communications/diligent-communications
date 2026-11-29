import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';

// The grid component is a pinned copy: each file must be the one its record
// names, by size and SHA-256. The expected values are the record's, written
// when the copy was taken, not anything the program computes.
const folder = path.join(import.meta.dirname, '..', 'public', 'grid');
const RECORD = 'PINNED.md';

type Pinned = { file: string; bytes: number; sha256: string };

function pinnedFiles(record: string): Pinned[] {
  return Array.from(record.matchAll(/^\| `([^`]+)` \| [^|]+ \| (\d+) \| `([0-9a-f]{64})` \|$/gm), ([, file, bytes, sha256]) => ({
    file: file!,
    bytes: Number(bytes),
    sha256: sha256!,
  }));
}

test('each copied grid file is the pinned file, by size and SHA-256', async () => {
  const record = (await readFile(path.join(folder, RECORD), 'utf8')).replaceAll('\r\n', '\n');
  const pinned = pinnedFiles(record);
  assert.deepEqual(
    pinned.map((one) => one.file).sort(),
    ['LICENSE-tabulator', 'dilli-grid.browser.js', 'dilli-grid.css', 'tabulator.min.css', 'tabulator.min.js'],
    'the record lists the five copied files',
  );
  for (const one of pinned) {
    const bytes = await readFile(path.join(folder, one.file));
    assert.equal(bytes.length, one.bytes, `${one.file} has the recorded size`);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), one.sha256, `${one.file} has the recorded SHA-256`);
  }
});

test('the grid folder holds only the copied files and their record', async () => {
  const record = (await readFile(path.join(folder, RECORD), 'utf8')).replaceAll('\r\n', '\n');
  const listed = [...pinnedFiles(record).map((one) => one.file), RECORD].sort();
  const entries = await readdir(folder, { withFileTypes: true });
  assert.deepEqual(entries.map((entry) => entry.name).sort(), listed);
  assert.ok(entries.every((entry) => entry.isFile()), 'every entry is a plain file');
});

test("Tabulator's licence notice is beside the copy", async () => {
  const notice = await readFile(path.join(folder, 'LICENSE-tabulator'), 'utf8');
  assert.match(notice, /MIT License/);
  assert.match(notice, /Permission is hereby granted, free of charge/);
});
