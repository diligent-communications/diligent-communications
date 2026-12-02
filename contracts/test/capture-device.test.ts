import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CAPTURE_DEVICE_FIELDS, CAPTURE_KINDS, CAPTURE_NAME_LENGTH, doorsWhenMade, isCaptureDevice, isCaptureKind } from '../capture-device.ts';
import { isDoors } from '../who.ts';

const device = {
  id: '9c41',
  name: 'Kitchen phone',
  kind: 'phone',
  on: true,
  doors: { texts: true, calls: true, contacts_in: true, people_out: false },
  made_at: '2026-01-02T03:04:05.006Z',
  last_seen_at: null,
};

test('a capture device has exactly its seven fields, and none for its token or its pairing code', () => {
  assert.deepEqual([...CAPTURE_DEVICE_FIELDS], ['id', 'name', 'kind', 'on', 'doors', 'made_at', 'last_seen_at']);
  assert.equal(isCaptureDevice(device), true);
  assert.equal(isCaptureDevice({ ...device, last_seen_at: '2026-01-03T00:00:00.000Z' }), true);
  assert.equal(isCaptureDevice({ ...device, kind: 'feeder', on: false }), true);
  for (const extra of ['token', 'code', 'fingerprint', 'expires_at']) {
    assert.equal(isCaptureDevice({ ...device, [extra]: 'anything' }), false, extra);
  }
  const { last_seen_at: _seen, ...six } = device;
  for (const value of [
    six,
    { ...device, id: 'Not An ID' },
    { ...device, name: '' },
    { ...device, name: ' Kitchen phone' },
    { ...device, name: 'Kitchen\nphone' },
    { ...device, name: 'x'.repeat(CAPTURE_NAME_LENGTH.max + 1) },
    { ...device, kind: 'tablet' },
    { ...device, on: 1 },
    { ...device, doors: { ...device.doors, people_out: true } },
    { ...device, doors: { texts: true, calls: true, contacts_in: true } },
    { ...device, made_at: 'yesterday' },
    { ...device, last_seen_at: '' },
    null,
  ]) {
    assert.equal(isCaptureDevice(value), false, JSON.stringify(value));
  }
  assert.equal(isCaptureDevice({ ...device, name: 'x'.repeat(CAPTURE_NAME_LENGTH.max) }), true);
});

test('a capture device is a phone or a feeder: a phone is made with its three doors on, a feeder with calls only, and neither with the fourth', () => {
  assert.deepEqual([...CAPTURE_KINDS], ['phone', 'feeder']);
  assert.equal(isCaptureKind('phone'), true);
  assert.equal(isCaptureKind('feeder'), true);
  for (const value of ['', 'Phone', 'tablet', null, 1]) {
    assert.equal(isCaptureKind(value), false);
  }
  assert.deepEqual(doorsWhenMade('phone'), { texts: true, calls: true, contacts_in: true, people_out: false });
  assert.deepEqual(doorsWhenMade('feeder'), { texts: false, calls: true, contacts_in: false, people_out: false });
  for (const kind of CAPTURE_KINDS) {
    assert.equal(isDoors(doorsWhenMade(kind)), true);
  }
});
