import assert from 'node:assert/strict';
import { test } from 'node:test';
import { VIEW_LIMITS, isColumnKey, isView, isViewLayout } from '../view.ts';
import type { View, ViewLayout } from '../view.ts';

const layout: ViewLayout = {
  columns: [{ key: 'matter', width: 260, pin: 'left' }, { key: 'wait' }, { key: 'f-0123456789abcdef', width: 120, hidden: true }],
  sort: [{ key: 'wait', dir: 'asc' }],
  group: 'lane',
};
const view: View = { id: 'a1b2c3d4e5f60718', version: 1, name: 'Money first', layout };

test('a view is a name and a layout: columns, at most one sort and a grouping, each within its rule', () => {
  assert.equal(isView(view), true);
  assert.equal(isViewLayout({ columns: [], sort: [], group: '' }), true);
  assert.equal(isViewLayout({ ...layout, group: 'f-0123456789abcdef' }), true);
  assert.equal(isView({ ...view, name: 'a'.repeat(VIEW_LIMITS.name) }), true);

  for (const value of [
    { ...layout, extra: 'no' },
    { columns: layout.columns, sort: layout.sort },
    { ...layout, columns: [{ key: 'matter' }, { key: 'matter' }] },
    { ...layout, columns: [{ key: 'matter', width: 39 }] },
    { ...layout, columns: [{ key: 'matter', width: 1_201 }] },
    { ...layout, columns: [{ key: 'matter', width: 100.5 }] },
    { ...layout, columns: [{ key: 'matter', width: '100' }] },
    { ...layout, columns: [{ key: 'matter', hidden: false }] },
    { ...layout, columns: [{ key: 'matter', pin: 'middle' }] },
    { ...layout, sort: [{ key: 'wait', dir: 'asc' }, { key: 'lane', dir: 'desc' }] },
    { ...layout, sort: [{ key: 'wait', dir: 'up' }] },
    { ...layout, group: null },
    // A layout holds no row, no filter words and no word of a matter.
    { ...layout, filters: [] },
    { ...layout, rows: [{ id: 'm1' }] },
    { ...layout, columns: [{ key: 'matter', label: 'A made-up title' }] },
    { ...layout, sort: [{ key: 'wait', dir: 'asc', value: 'A made-up title' }] },
    { ...layout, columns: [{ key: 'A made-up title' }] },
    { ...layout, columns: [{ key: 'f-short' }] },
    { ...layout, group: 'lane words' },
  ]) {
    assert.equal(isViewLayout(value), false, JSON.stringify(value));
  }
  for (const value of [
    { ...view, extra: 1 },
    { ...view, id: 'A1' },
    { ...view, version: 0 },
    { ...view, name: '' },
    { ...view, name: ' Money' },
    { ...view, name: 'Money\tfirst' },
    { ...view, name: 'a'.repeat(VIEW_LIMITS.name + 1) },
    { ...view, layout: { ...layout, columns: Array.from({ length: 200 }, (_, n) => ({ key: `f-${n.toString(16).padStart(16, '0')}`, width: 1_000 })) } },
  ]) {
    assert.equal(isView(value), false, JSON.stringify(value).slice(0, 120));
  }
});

test('a column key is one of the grid\'s own words or a field\'s ID, and holds no other word', () => {
  for (const key of ['matter', 'next', 'f-0123456789abcdef']) {
    assert.equal(isColumnKey(key), true, key);
  }
  for (const key of ['', 'Matter', 'next step', 'f-0123456789ABCDEF', 'f-0123456789abcdef0', 'field:1', 'a'.repeat(21), 7]) {
    assert.equal(isColumnKey(key), false, String(key));
  }
});
