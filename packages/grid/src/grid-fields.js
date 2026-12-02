// Grid metadata: pure schema and validation for owner annotations and
// saved table views. Nothing here is canonical Brief state: no status, notes,
// contact, promise, project or financial value can be written through it.
export const GRID_SCHEMA_VERSION = 1;
export const GRID_VIEW_SCHEMA_VERSION = 2;
// Merge protocol 2: complete canonical contact groups, context-bound person
// writes, explicit resolution and the append-only audit table. Older clients
// cannot read a writable snapshot or issue new commands.
export const GRID_PROTOCOL = 2;
export const GRID_CONFLICT_FILTER = '__conflict__';
export const GRID_TABLE = 'brief-main';
export const GRID_LIMITS = Object.freeze({
  definitions: 50, choices: 50, views: 20, label: 100, description: 400, text: 4000,
  commandBytes: 64 * 1024, rowBytes: 64 * 1024, documentBytes: 256 * 1024, pageBytes: 1024 * 1024,
  // A receipt must be returnable inside one response with envelope room.
  receiptBytes: 768 * 1024, groupMembers: 500, historyEvents: 100,
  columns: 80, sorts: 3, filters: 10, pageDocuments: 200
});
export const GRID_TYPES = Object.freeze(['text', 'number', 'date', 'choice', 'contact']);
export const GRID_SCOPES = Object.freeze(['task', 'person']);
// Palette tokens map to host CSS; a stored value is never raw CSS.
export const GRID_COLORS = Object.freeze(['gray', 'red', 'orange', 'yellow', 'green', 'teal', 'blue', 'purple', 'pink', 'brown']);
export const GRID_BUILTIN_COLUMNS = Object.freeze(['done', 'source', 'contact', 'task', 'secondary', 'origin', 'due', 'type']);
export const GRID_OPERATIONS = Object.freeze(['definition.create', 'definition.update', 'definition.archive',
  'view.save', 'view.archive', 'view.select', 'view.resume', 'value.set', 'value.resolve']);
export const MY_PRIORITY_ID = 'my-priority';

export class GridError extends Error {
  constructor(code, status = 422, extra = {}) { super(code); this.code = code; this.status = status; Object.assign(this, extra); }
}
const fail = (code, status = 422, extra) => { throw new GridError(code, status, extra); };
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const FORBIDDEN = new Set(['__proto__', 'constructor', 'prototype']);
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;
const PERSON_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const REQUEST_ID = /^[A-Za-z0-9._:-]{8,100}$/;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TABLE_ID = /^[a-z0-9][a-z0-9-]{1,63}$/;
const COLUMN_KEY = /^[a-z][a-z0-9_-]{0,63}$/;

/**
 * A host table: the server allowlist every view and value is checked against.
 * Static data supplied by the host, never by a request. `scopes` are the row
 * identities custom values may attach to; a `merged` scope resolves through
 * the host's alias resolver (Brief contacts). `columns` are the host's
 * built-in column keys; `required` cannot be hidden; `unsortable` cannot be a
 * sort key; `groups` are the built-in group keys ('' is no grouping).
 * `builtinFilters` is an optional finite equality allowlist over projected
 * source values, declared by the host rather than supplied by a request.
 */
export function defineGridTable(spec) {
  onlyKeys(spec, ['id', 'scopes', 'columns', 'required', 'unsortable', 'groups', 'defaultGroup', 'types', 'system', 'builtinFilters', 'headerFilters'], 'grid_invalid_table');
  if (!TABLE_ID.test(spec.id || '')) fail('grid_invalid_table');
  const list = (value, test) => Array.isArray(value) && value.every(test) && new Set(value).size === value.length;
  // No scopes: a table whose rows have no verifiable identity yet; views only, no custom values.
  if (!Array.isArray(spec.scopes) || !list(spec.scopes.map(s => s?.kind), kind => ID.test(kind || ''))) fail('grid_invalid_table');
  for (const scope of spec.scopes) onlyKeys(scope, ['kind', 'merged'], 'grid_invalid_table');
  if (!list(spec.columns, key => typeof key === 'string' && COLUMN_KEY.test(key))) fail('grid_invalid_table');
  const required = spec.required || [], unsortable = spec.unsortable || [], groups = spec.groups || [''];
  if (!list(required, key => spec.columns.includes(key)) || !list(unsortable, key => spec.columns.includes(key))) fail('grid_invalid_table');
  if (!list(groups, key => key === '' || spec.columns.includes(key))) fail('grid_invalid_table');
  const defaultGroup = spec.defaultGroup === undefined ? '' : spec.defaultGroup;
  if (!groups.includes(defaultGroup)) fail('grid_invalid_table');
  // A views-only table (explicit scopes: []) has no custom fields: no types and no system definitions.
  const viewsOnly = !spec.scopes.length;
  const types = spec.types || (viewsOnly ? [] : GRID_TYPES.filter(type => type !== 'contact'));
  if (!list(types, type => GRID_TYPES.includes(type)) || (viewsOnly && types.length)) fail('grid_invalid_table');
  // A contact value names a person, which only an alias-resolving host can validate.
  if (types.includes('contact') && !spec.scopes.some(scope => scope.merged)) fail('grid_invalid_table');
  const system = spec.system || [];
  if (!Array.isArray(system) || !list(system.map(d => d?.id), id => ID.test(id || '')) || (viewsOnly && system.length)) fail('grid_invalid_table');
  const builtinFilters = validateBuiltinFilters(spec.builtinFilters, spec.columns);
  const headerFilters = validateHeaderFilters(spec.headerFilters, spec.columns);
  return Object.freeze({ id: spec.id, scopes: Object.freeze(spec.scopes.map(s => Object.freeze({ kind: s.kind, merged: s.merged === true }))),
    columns: Object.freeze([...spec.columns]), required: Object.freeze([...required]), unsortable: Object.freeze([...unsortable]),
    groups: Object.freeze([...groups]), defaultGroup, types: Object.freeze([...types]), system: Object.freeze(system.map(d => Object.freeze(structuredClone(d)))),
    ...(builtinFilters === undefined ? {} : { builtinFilters }), ...(headerFilters === undefined ? {} : { headerFilters }) });
}
function validateHeaderFilters(input, columns) {
  if (input === undefined) return undefined;
  if (!Array.isArray(input) || input.length > GRID_LIMITS.columns) fail('grid_invalid_table');
  const keys = new Set();
  return Object.freeze(input.map(filter => {
    const prototype = filter && typeof filter === 'object' ? Object.getPrototypeOf(filter) : null;
    if (!plain(filter) || (prototype !== Object.prototype && prototype !== null)) fail('grid_invalid_table');
    for (const key of Object.keys(filter)) if (FORBIDDEN.has(key)) fail('grid_invalid_table');
    onlyKeys(filter, ['key', 'kind', 'values'], 'grid_invalid_table');
    if (typeof filter.key !== 'string' || !columns.includes(filter.key) || keys.has(filter.key) || !['text', 'number', 'date', 'choice'].includes(filter.kind)) fail('grid_invalid_table');
    keys.add(filter.key);
    if (filter.kind === 'choice') {
      if (!Array.isArray(filter.values) || !filter.values.length || filter.values.length > GRID_LIMITS.choices || new Set(filter.values).size !== filter.values.length
        || filter.values.some(value => typeof value !== 'string' || !value || value.length > GRID_LIMITS.label || /[\u0000-\u001f\u007f]/.test(value))) fail('grid_invalid_table');
    } else if (filter.values !== undefined) fail('grid_invalid_table');
    return Object.freeze({ key: filter.key, kind: filter.kind, ...(filter.values ? { values: Object.freeze([...filter.values]) } : {}) });
  }));
}
function validateBuiltinFilters(input, columns) {
  if (input === undefined) return undefined;
  if (!Array.isArray(input) || input.length > GRID_LIMITS.columns) fail('grid_invalid_table');
  const keys = new Set();
  return Object.freeze(input.map(filter => {
    const prototype = filter && typeof filter === 'object' ? Object.getPrototypeOf(filter) : null;
    if (!plain(filter) || (prototype !== Object.prototype && prototype !== null)) fail('grid_invalid_table');
    for (const key of Object.keys(filter)) if (FORBIDDEN.has(key)) fail('grid_invalid_table');
    onlyKeys(filter, ['key', 'values'], 'grid_invalid_table');
    if (typeof filter.key !== 'string' || !COLUMN_KEY.test(filter.key) || !columns.includes(filter.key) || keys.has(filter.key)) fail('grid_invalid_table');
    keys.add(filter.key);
    if (!Array.isArray(filter.values) || !filter.values.length || filter.values.length > GRID_LIMITS.choices) fail('grid_invalid_table');
    const values = new Set();
    for (const value of filter.values) {
      if (typeof value !== 'string' || !value || value !== value.trim() || value.length > GRID_LIMITS.label || /[\u0000-\u001f\u007f]/.test(value) || values.has(value)) fail('grid_invalid_table');
      values.add(value);
    }
    return Object.freeze({ key: filter.key, values: Object.freeze([...filter.values]) });
  }));
}
const scopeKinds = spec => spec.scopes.map(scope => scope.kind);
export const mergedScope = (spec, kind) => spec.scopes.some(scope => scope.kind === kind && scope.merged);

export const utf8Bytes = value => new TextEncoder().encode(typeof value === 'string' ? value : JSON.stringify(value)).byteLength;

/** Rejects prototype keys at any depth, so a parsed body can never smuggle them. */
export function assertSafeJson(value, depth = 0) {
  if (depth > 8) fail('grid_input_too_deep');
  if (Array.isArray(value)) { for (const item of value) assertSafeJson(item, depth + 1); return; }
  if (!plain(value)) return;
  if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) fail('grid_invalid_input');
  for (const key of Object.keys(value)) {
    if (FORBIDDEN.has(key)) fail('grid_forbidden_key');
    assertSafeJson(value[key], depth + 1);
  }
}
function onlyKeys(value, allowed, code) {
  if (!plain(value)) fail(code);
  for (const key of Object.keys(value)) if (!allowed.includes(key)) fail(code, 422, { key });
}
function text(value, max, code, { required = true } = {}) {
  if (value === undefined && !required) return undefined;
  if (typeof value !== 'string') fail(code);
  const trimmed = value.trim();
  if ((required && !trimmed) || trimmed.length > max || /[\u0000-\u001f\u007f]/.test(trimmed)) fail(code);
  return trimmed;
}

export function validDateOnly(value) {
  const match = typeof value === 'string' && DATE.exec(value);
  if (!match) return false;
  const [y, m, d] = [Number(match[1]), Number(match[2]), Number(match[3])];
  if (y < 1900 || y > 2200 || m < 1 || m > 12 || d < 1) return false;
  const days = [31, (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0 ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1];
  return d <= days;
}

function options(input, previous = []) {
  if (!Array.isArray(input) || input.length < 1 || input.length > GRID_LIMITS.choices) fail('grid_invalid_choices');
  const seen = new Set();
  const out = input.map(option => {
    onlyKeys(option, ['id', 'label', 'color', 'archived'], 'grid_invalid_choice');
    if (!ID.test(option.id || '') || seen.has(option.id)) fail('grid_invalid_choice_id');
    seen.add(option.id);
    if (!GRID_COLORS.includes(option.color)) fail('grid_invalid_color');
    if (option.archived !== undefined && typeof option.archived !== 'boolean') fail('grid_invalid_choice');
    return { id: option.id, label: text(option.label, GRID_LIMITS.label, 'grid_invalid_choice_label'), color: option.color,
      ...(option.archived ? { archived: true } : {}) };
  });
  // Option ids are stable: an existing option can be renamed or archived, never removed.
  for (const old of previous) if (!seen.has(old.id)) fail('grid_choice_removal_refused');
  return out;
}

/** The system priority annotation: separate from reviewed urgency and actual state. */
export function defaultMyPriority() {
  return { id: MY_PRIORITY_ID, label: 'My priority', type: 'choice', scope: 'task', system: true, revision: 1,
    options: [
      { id: 'low', label: 'Low', color: 'gray' }, { id: 'normal', label: 'Normal', color: 'blue' },
      { id: 'high', label: 'High', color: 'orange' }, { id: 'urgent', label: 'Urgent', color: 'red' }
    ] };
}
/** The original Brief table: its keys, scopes and defaults are unchanged. */
export const BRIEF_GRID_TABLE = defineGridTable({
  id: GRID_TABLE, scopes: [{ kind: 'task' }, { kind: 'person', merged: true }], columns: [...GRID_BUILTIN_COLUMNS],
  required: ['task', 'contact'], unsortable: ['done'], groups: ['', 'contact', 'source', 'type'], defaultGroup: 'contact',
  types: [...GRID_TYPES], system: [defaultMyPriority()]
});
export function emptyCatalog(spec = BRIEF_GRID_TABLE) {
  const definitions = {};
  for (const definition of spec.system) definitions[definition.id] = structuredClone(definition);
  return { schemaVersion: GRID_SCHEMA_VERSION, revision: 0, updatedAt: 0, actor: null,
    definitions, order: spec.system.map(definition => definition.id) };
}
export function emptyViews() {
  return { schemaVersion: GRID_SCHEMA_VERSION, revision: 0, updatedAt: 0, actor: null, views: {}, order: [], selected: null, default: null };
}
export function emptyValues(ref) {
  return { schemaVersion: GRID_SCHEMA_VERSION, revision: 0, updatedAt: 0, actor: null, ref, values: {} };
}

export function validateDefinitionInput(input, spec = BRIEF_GRID_TABLE) {
  onlyKeys(input, ['id', 'label', 'type', 'scope', 'description', 'options'], 'grid_invalid_definition');
  if (!ID.test(input.id || '') || spec.system.some(definition => definition.id === input.id)) fail('grid_invalid_definition_id');
  if (!spec.types.includes(input.type)) fail('grid_invalid_type');
  if (!scopeKinds(spec).includes(input.scope)) fail('grid_invalid_scope');
  if (input.type !== 'choice' && input.options !== undefined) fail('grid_invalid_definition');
  const description = text(input.description, GRID_LIMITS.description, 'grid_invalid_description', { required: false });
  return { id: input.id, label: text(input.label, GRID_LIMITS.label, 'grid_invalid_label'), type: input.type, scope: input.scope,
    ...(description ? { description } : {}), ...(input.type === 'choice' ? { options: options(input.options) } : {}), revision: 1 };
}

/** Rename, describe or extend choices. Id, type and scope never change. */
export function applyDefinitionPatch(previous, patch) {
  onlyKeys(patch, ['label', 'description', 'options'], 'grid_invalid_definition_patch');
  if (!Object.keys(patch).length) fail('grid_invalid_definition_patch');
  if (patch.options !== undefined && previous.type !== 'choice') fail('grid_invalid_definition_patch');
  const next = { ...previous, revision: previous.revision + 1 };
  if (patch.label !== undefined) next.label = text(patch.label, GRID_LIMITS.label, 'grid_invalid_label');
  if (patch.description !== undefined) {
    const description = text(patch.description, GRID_LIMITS.description, 'grid_invalid_description', { required: false });
    if (description) next.description = description; else delete next.description;
  }
  if (patch.options !== undefined) next.options = options(patch.options, previous.options || []);
  return next;
}

const columnKey = (key, catalog, spec) => spec.columns.includes(key)
  || (typeof key === 'string' && key.startsWith('field:') && !!catalog.definitions[key.slice(6)]);
const groupKey = (key, catalog, spec) => spec.groups.includes(key)
  || (typeof key === 'string' && key.startsWith('field:') && catalog.definitions[key.slice(6)]?.type === 'choice');

/** A saved view is declarative layout only: no functions, formatters or code. */
export function validateView(input, catalog, spec = BRIEF_GRID_TABLE) {
  const sheet = input?.schemaVersion === GRID_VIEW_SCHEMA_VERSION;
  if (input?.schemaVersion !== undefined && !sheet) fail('grid_view_schema_unsupported', 422);
  onlyKeys(input, sheet ? ['id', 'name', 'columns', 'sort', 'group', 'filters', 'schemaVersion', 'headerFilters', 'search'] : ['id', 'name', 'columns', 'sort', 'group', 'filters'], 'grid_invalid_view');
  if (!ID.test(input.id || '')) fail('grid_invalid_view_id');
  const name = text(input.name, GRID_LIMITS.label, 'grid_invalid_view_name');
  if (!Array.isArray(input.columns) || input.columns.length > GRID_LIMITS.columns) fail('grid_invalid_columns');
  const seen = new Set();
  const columns = input.columns.map(column => {
    onlyKeys(column, ['key', 'width', 'hidden', 'pin'], 'grid_invalid_column');
    if (!columnKey(column.key, catalog, spec) || seen.has(column.key)) fail('grid_invalid_column_key');
    seen.add(column.key);
    if (column.width !== undefined && !(Number.isInteger(column.width) && column.width >= 40 && column.width <= 1200)) fail('grid_invalid_width');
    if (column.hidden !== undefined && typeof column.hidden !== 'boolean') fail('grid_invalid_column');
    if (column.pin !== undefined && !['left', 'right'].includes(column.pin)) fail('grid_invalid_pin');
    if (column.hidden && spec.required.includes(column.key)) fail('grid_identity_column_required');
    return { key: column.key, ...(column.width ? { width: column.width } : {}), ...(column.hidden ? { hidden: true } : {}), ...(column.pin ? { pin: column.pin } : {}) };
  });
  const sort = input.sort === undefined ? [] : input.sort;
  if (!Array.isArray(sort) || sort.length > GRID_LIMITS.sorts) fail('grid_invalid_sort');
  for (const entry of sort) {
    onlyKeys(entry, ['key', 'dir'], 'grid_invalid_sort');
    if (!columnKey(entry.key, catalog, spec) || spec.unsortable.includes(entry.key) || !['asc', 'desc'].includes(entry.dir)) fail('grid_invalid_sort');
  }
  const group = input.group === undefined ? spec.defaultGroup : input.group;
  if (!groupKey(group, catalog, spec)) fail('grid_invalid_group');
  const filters = input.filters === undefined ? [] : input.filters;
  if (!Array.isArray(filters) || filters.length > GRID_LIMITS.filters) fail('grid_invalid_filters');
  let hasBuiltinFilter = false;
  for (const filter of filters) {
    onlyKeys(filter, ['key', 'op', 'value'], 'grid_invalid_filter');
    const builtin = (spec.builtinFilters || []).find(candidate => candidate.key === filter.key);
    if (builtin) {
      hasBuiltinFilter = true;
      if (filter.op !== 'eq' || typeof filter.value !== 'string' || !builtin.values.includes(filter.value)) fail('grid_invalid_filter');
      continue;
    }
    const definition = filter.key?.startsWith?.('field:') ? catalog.definitions[filter.key.slice(6)] : null;
    if (filter.op !== 'eq' || !definition || definition.type !== 'choice') fail('grid_invalid_filter');
    if (filter.value !== '' && filter.value !== GRID_CONFLICT_FILTER && !definition.options.some(option => option.id === filter.value)) fail('grid_invalid_filter');
  }
  if (hasBuiltinFilter && filters.length !== 1) fail('grid_invalid_filters');
  const headerFilters = sheet ? input.headerFilters === undefined ? [] : input.headerFilters : [];
  if (!Array.isArray(headerFilters) || headerFilters.length > GRID_LIMITS.filters) fail('grid_invalid_header_filters');
  const headerKeys = new Set();
  const checkedHeaders = headerFilters.map(filter => {
    const prototype = filter && typeof filter === 'object' ? Object.getPrototypeOf(filter) : null;
    if (!plain(filter) || (prototype !== Object.prototype && prototype !== null)) fail('grid_invalid_header_filter');
    for (const key of Object.keys(filter)) if (FORBIDDEN.has(key)) fail('grid_invalid_header_filter');
    onlyKeys(filter, ['key', 'op', 'value'], 'grid_invalid_header_filter');
    const declaration = (spec.headerFilters || []).find(entry => entry.key === filter.key);
    if (!declaration || headerKeys.has(filter.key)) fail('grid_invalid_header_filter');
    headerKeys.add(filter.key);
    const validOp = declaration.kind === 'text' ? ['contains', 'eq'].includes(filter.op)
      : declaration.kind === 'choice' ? filter.op === 'eq' : ['eq', 'gte', 'lte'].includes(filter.op);
    if (!validOp) fail('grid_invalid_header_filter');
    if (declaration.kind === 'text') {
      if (typeof filter.value !== 'string' || !filter.value || filter.value.length > GRID_LIMITS.label || /[\u0000-\u001f\u007f]/.test(filter.value)) fail('grid_invalid_header_filter');
    } else if (declaration.kind === 'choice') {
      if (!declaration.values.includes(filter.value)) fail('grid_invalid_header_filter');
    } else if (declaration.kind === 'number') {
      if (typeof filter.value !== 'number' || !Number.isFinite(filter.value)) fail('grid_invalid_header_filter');
    } else if (!validDateOnly(filter.value)) fail('grid_invalid_header_filter');
    return { key: filter.key, op: filter.op, value: filter.value };
  });
  const search = sheet ? input.search === undefined ? '' : input.search : '';
  if (typeof search !== 'string' || search.length > 200 || /[\u0000-\u001f\u007f]/.test(search)) fail('grid_invalid_search');
  return { id: input.id, name, columns, sort: sort.map(({ key, dir }) => ({ key, dir })), group,
    filters: filters.map(({ key, op, value }) => ({ key, op, value })),
    ...(sheet ? { schemaVersion: GRID_VIEW_SCHEMA_VERSION, headerFilters: checkedHeaders, search } : {}) };
}

export function validateResumeLayout(input, catalog, spec = BRIEF_GRID_TABLE) {
  onlyKeys(input, input?.schemaVersion === GRID_VIEW_SCHEMA_VERSION ? ['columns', 'sort', 'group', 'filters', 'schemaVersion', 'headerFilters', 'search'] : ['columns', 'sort', 'group', 'filters'], 'grid_invalid_view');
  const { id, name, ...layout } = validateView({ ...input, id: 'resume', name: 'Resume' }, catalog, spec);
  return layout;
}

export function validateRef(ref, spec = BRIEF_GRID_TABLE) {
  onlyKeys(ref, ['kind', 'id'], 'grid_invalid_target');
  if (!scopeKinds(spec).includes(ref.kind)) fail('grid_invalid_target');
  if (mergedScope(spec, ref.kind) ? !PERSON_ID.test(ref.id || '')
    : typeof ref.id !== 'string' || !ref.id || ref.id.trim() !== ref.id || ref.id.length > 600 || /[\u0000-\u001f\u007f]/.test(ref.id)) fail('grid_invalid_target');
  return { kind: ref.kind, id: ref.id };
}

/** Blank is distinct from zero: null clears, 0 is a stored number. */
export function validateValue(definition, value) {
  if (value === null) return null;
  switch (definition.type) {
    case 'text': {
      if (typeof value !== 'string' || value.length > GRID_LIMITS.text || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)) fail('grid_invalid_text');
      return value;
    }
    case 'number': if (typeof value !== 'number' || !Number.isFinite(value)) fail('grid_invalid_number'); return value;
    case 'date': if (!validDateOnly(value)) fail('grid_invalid_date'); return value;
    case 'choice': {
      const option = (definition.options || []).find(item => item.id === value);
      if (!option || option.archived) fail('grid_invalid_choice_value');
      return value;
    }
    case 'contact': if (typeof value !== 'string' || !PERSON_ID.test(value)) fail('grid_invalid_contact'); return value;
    default: return fail('grid_invalid_type');
  }
}

/** Envelope validation shared by the route and the store. */
export function validateCommand(input) {
  assertSafeJson(input);
  onlyKeys(input, ['requestId', 'schemaVersion', 'protocol', 'operation', 'baseRevision', 'payload'], 'grid_invalid_command');
  if (input.protocol !== GRID_PROTOCOL) fail('grid_protocol_required', 409);
  if (!REQUEST_ID.test(input.requestId || '')) fail('grid_request_id_required', 400);
  if (input.schemaVersion !== GRID_SCHEMA_VERSION) fail('grid_schema_unsupported', 422);
  if (!GRID_OPERATIONS.includes(input.operation)) fail('grid_unknown_operation', 400);
  if (input.baseRevision === undefined) fail('grid_base_revision_required', 428);
  if (!Number.isSafeInteger(input.baseRevision) || input.baseRevision < 0) fail('grid_invalid_base_revision', 400);
  if (!plain(input.payload)) fail('grid_invalid_payload', 400);
  return input;
}

export const PERSON_ID_PATTERN = PERSON_ID;
export const validContext = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

/** One explicit owner choice for a disagreeing merged field. */
export function validateResolveChoice(definition, choice) {
  if (!plain(choice) || !['existing', 'value', 'clear'].includes(choice.kind)) fail('grid_invalid_resolution');
  if (choice.kind === 'existing') { onlyKeys(choice, ['kind', 'fromId'], 'grid_invalid_resolution'); if (!PERSON_ID.test(choice.fromId || '')) fail('grid_invalid_resolution'); return { kind: 'existing', fromId: choice.fromId }; }
  if (choice.kind === 'clear') { onlyKeys(choice, ['kind'], 'grid_invalid_resolution'); return { kind: 'clear' }; }
  onlyKeys(choice, ['kind', 'value'], 'grid_invalid_resolution');
  if (choice.value === null || choice.value === undefined) fail('grid_invalid_resolution');
  return { kind: 'value', value: validateValue(definition, choice.value) };
}

export function canonicalJson(value) {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (plain(value)) return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonicalJson(value[key])).join(',') + '}';
  return JSON.stringify(value);
}
export async function sha256Hex(value) {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)));
  return [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('');
}
export const commandFingerprint = ({ requestId, ...rest }) => sha256Hex(canonicalJson(rest));
