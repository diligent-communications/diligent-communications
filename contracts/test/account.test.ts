import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ACCOUNT_FIELDS, ACCOUNT_LABEL_LIMIT, ACCOUNT_STATES, isAccount } from '../account.ts';
import type { Account } from '../account.ts';

const account: Account = { id: '4f2a9c01d3e5b7a9', label: 'Work', state: 'connected', state_at: '2026-11-20T09:15:00.000Z' };

test('an account has exactly its four fields, and none for a sign-in, a set-up or the provider ID', () => {
  assert.equal(isAccount(account), true);
  assert.deepEqual([...ACCOUNT_FIELDS].sort(), Object.keys(account).sort());
  assert.deepEqual([...ACCOUNT_STATES], ['connected', 'needs-sign-in', 'disconnected']);
  for (const state of ACCOUNT_STATES) {
    assert.equal(isAccount({ ...account, state }), true);
  }
  for (const word of ['token', 'sign_in', 'refresh', 'secret', 'client_id', 'client_secret', 'provider_id', 'sub', 'address', 'email']) {
    assert.equal((ACCOUNT_FIELDS as readonly string[]).includes(word), false, word);
  }
  const { label: _label, ...missing } = account;
  for (const value of [
    missing,
    { ...account, token: 'anything' },
    // The account ID is this install's own, never a mail address.
    { ...account, id: 'someone@example.com' },
    { ...account, label: '' },
    { ...account, label: 'a'.repeat(ACCOUNT_LABEL_LIMIT + 1) },
    { ...account, state: 'needs_sign_in' },
    { ...account, state: 'expired' },
    { ...account, state_at: 'yesterday' },
    null,
  ]) {
    assert.equal(isAccount(value), false, JSON.stringify(value));
  }
});
