import { hasFields, isRecord, isText } from './record-fields.ts';
import { isId } from './who.ts';

// The most of each a saved view may have. Proposals made while building.
export const VIEW_LIMITS = {
  // Views not removed, and every view row, removed ones included.
  live: 20,
  all: 100,
  name: 60,
  // The layout written as JSON text.
  layout: 4_000,
} as const;

// The width of a column, in CSS pixels.
export const COLUMN_WIDTH = { least: 40, most: 1_200 } as const;

// A column of the grid, by its key: one of the grid's own columns, written in
// lowercase letters, or one of the person's fields, `f-` and the field's ID.
// A key holds no word of a matter or a message.
const KEY = /^(?:[a-z]{1,20}|f-[0-9a-f]{16})$/;

export function isColumnKey(value: unknown): value is string {
  return typeof value === 'string' && KEY.test(value);
}

export type ViewColumn = { key: string; width?: number; hidden?: true; pin?: 'left' | 'right' };
export type ViewSort = { key: string; dir: 'asc' | 'desc' };

// A saved view's layout, and nothing else: the columns in their order, each
// with its width, whether it is hidden and where it is pinned; at most one
// sort; and the grouping, empty for none. It holds no row, no filter words
// and nothing about the install.
export type ViewLayout = { columns: ViewColumn[]; sort: ViewSort[]; group: string };

export const VIEW_LAYOUT_FIELDS = ['columns', 'sort', 'group'] as const;
const COLUMN_FIELDS = ['key', 'width', 'hidden', 'pin'] as const;

function isColumn(value: unknown): value is ViewColumn {
  if (!isRecord(value) || !isColumnKey(value.key)) {
    return false;
  }
  const keys = Reflect.ownKeys(value);
  if (!keys.every((key) => typeof key === 'string' && (COLUMN_FIELDS as readonly string[]).includes(key))) {
    return false;
  }
  return (
    hasFields(value, keys as string[]) &&
    (value.width === undefined || (Number.isInteger(value.width) && (value.width as number) >= COLUMN_WIDTH.least && (value.width as number) <= COLUMN_WIDTH.most)) &&
    (value.hidden === undefined || value.hidden === true) &&
    (value.pin === undefined || value.pin === 'left' || value.pin === 'right')
  );
}

function isSort(value: unknown): value is ViewSort {
  return isRecord(value) && hasFields(value, ['key', 'dir']) && isColumnKey(value.key) && (value.dir === 'asc' || value.dir === 'desc');
}

export function isViewLayout(value: unknown): value is ViewLayout {
  if (!isRecord(value) || !hasFields(value, VIEW_LAYOUT_FIELDS)) {
    return false;
  }
  const { columns, sort, group } = value;
  if (!Array.isArray(columns) || !columns.every(isColumn)) {
    return false;
  }
  if (new Set(columns.map((column) => column.key)).size !== columns.length) {
    return false;
  }
  return Array.isArray(sort) && sort.length <= 1 && sort.every(isSort) && (group === '' || isColumnKey(group));
}

// One saved view: a name the person gave and a layout.
export type View = { id: string; version: number; name: string; layout: ViewLayout };

export const VIEW_FIELDS = ['id', 'version', 'name', 'layout'] as const;

export function isViewName(value: unknown): value is string {
  return isText(value) && value.length <= VIEW_LIMITS.name && value === value.trim() && !/[\u0000-\u001f\u007f]/.test(value);
}

export function isView(value: unknown): value is View {
  return (
    isRecord(value) &&
    hasFields(value, VIEW_FIELDS) &&
    isId(value.id) &&
    Number.isInteger(value.version) &&
    (value.version as number) >= 1 &&
    isViewName(value.name) &&
    isViewLayout(value.layout) &&
    JSON.stringify(value.layout).length <= VIEW_LIMITS.layout
  );
}
