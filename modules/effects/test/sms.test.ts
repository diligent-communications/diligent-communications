import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { hostedSmsStep, SMS_NOW_MS, smsOperations } from '../src/sms.ts';
import { effectsTables } from '../src/fence.ts';
import { isOperation } from '../../../contracts/operation.ts';

test('SMS adds one strict Effects migration and exposes scoped v2 operations', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE access_sessions (id TEXT PRIMARY KEY) STRICT');
    for (const sql of hostedSmsStep) db.exec(sql);
    const schema = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'effects_sms_items'").get();
    assert.match(String(schema?.sql), /STRICT$/);
    assert.equal(effectsTables.steps.includes(hostedSmsStep), false);
    const now = db.prepare(`SELECT (${SMS_NOW_MS}) AS now`).get()?.now;
    assert.equal(typeof now, 'number');
    assert.ok(Number.isInteger(now));
    assert.ok(smsOperations.every((operation) => isOperation(operation) && operation.request_scope === 'sms_v2'));
  } finally {
    db.close();
  }
});
