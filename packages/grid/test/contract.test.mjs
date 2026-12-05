// Dilli grid host contract: table specs, a second synthetic host on dilli_grid_documents with its own
// identities, endpoint and defaults, the HTTP surface, the "no dead columns"
// adapter gate, the export payload. Local
// SQLite and a local page only; synthetic data; no network or live profile.
// Usage: node --test test/contract.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { TestD1 } from './test-d1.mjs';
import { BRIEF_GRID_TABLE, GRID_BUILTIN_COLUMNS, GRID_SCOPES, GRID_TABLE, GRID_TYPES, MY_PRIORITY_ID, defineGridTable, emptyCatalog, validateDefinitionInput, validateView } from '../src/grid-fields.js';
import { DILLI_GRID_SCHEMA_SQL, checkGridAdapter, createGridEngine, gridDocumentStorage, gridOwnerScope, gridRouteResponse } from '../src/grid-contract.js';
import { buildDilliGridPayload } from '../build.mjs';

test('sheet view v2 persists declared header filters and search while v1 views remain readable', () => {
  const spec = defineGridTable({ id: 'sheet-fixture', scopes: [], columns: ['name', 'amount', 'status'], required: ['name'], groups: [''],
    builtinFilters: [{ key: 'status', values: ['Open', 'Paid'] }],
    headerFilters: [{ key: 'name', kind: 'text' }, { key: 'amount', kind: 'number' }, { key: 'status', kind: 'choice', values: ['Open', 'Paid'] }] });
  const base = { id: 'v-sheet', name: 'Sheet', columns: [{ key: 'name' }, { key: 'amount' }, { key: 'status' }], sort: [], group: '', filters: [{ key: 'status', op: 'eq', value: 'Open' }] };
  const old = validateView(base, emptyCatalog(), spec);
  assert.equal(Object.hasOwn(old, 'schemaVersion'), false);
  const v2 = validateView({ ...base, schemaVersion: 2, headerFilters: [{ key: 'name', op: 'contains', value: 'harbor' }, { key: 'amount', op: 'gte', value: 1000 }], search: 'invoice' }, emptyCatalog(), spec);
  assert.equal(v2.schemaVersion, 2);
  assert.deepEqual(v2.headerFilters, [{ key: 'name', op: 'contains', value: 'harbor' }, { key: 'amount', op: 'gte', value: 1000 }]);
  assert.equal(v2.search, 'invoice');
  assert.throws(() => validateView({ ...base, schemaVersion: 2, headerFilters: [{ key: 'amount', op: 'gte', value: '1000' }] }, emptyCatalog(), spec));
  assert.throws(() => validateView({ ...base, schemaVersion: 2, headerFilters: [{ key: 'missing', op: 'eq', value: 'x' }] }, emptyCatalog(), spec));
  assert.throws(() => validateView({ ...base, schemaVersion: 1, search: 'invoice' }, emptyCatalog(), spec));
});

test('sheet view v2 cannot be overwritten by an older view client', async () => {
  const spec = defineGridTable({ id: 'sheet-guard', scopes: [], columns: ['name'], required: ['name'], groups: [''], headerFilters: [{ key: 'name', kind: 'text' }] });
  const { db, store } = await jobsHost({ table: spec, validate: null });
  try {
    const old = { id: 'v-sheet', name: 'Sheet', columns: [{ key: 'name' }], sort: [], group: '', filters: [] };
    const current = { ...old, schemaVersion: 2, headerFilters: [{ key: 'name', op: 'contains', value: 'harbor' }], search: 'invoice' };
    assert.equal((await store.command(cmd('view.save', 0, { view: current }))).document.revision, 1);
    await reject(store.command(cmd('view.save', 1, { view: old })), 'grid_view_client_outdated', 409);
    assert.deepEqual((await store.snapshot()).views.views[old.id].headerFilters, current.headerFilters);
  } finally { db.close(); }
  const resumeHost = await jobsHost({ table: spec, validate: null, resumeEnabled: true });
  try {
    const layout = { schemaVersion: 2, columns: [{ key: 'name' }], sort: [], group: '', filters: [], headerFilters: [{ key: 'name', op: 'contains', value: 'harbor' }], search: 'invoice' };
    assert.equal((await resumeHost.store.command(cmd('view.resume', 0, { selected: null, layout }))).document.revision, 1);
    const { schemaVersion, headerFilters, search, ...oldLayout } = layout;
    await reject(resumeHost.store.command(cmd('view.resume', 1, { selected: null, layout: oldLayout })), 'grid_view_client_outdated', 409);
    assert.deepEqual((await resumeHost.store.snapshot()).views.lastUsed.layout.headerFilters, layout.headerFilters);
  } finally { resumeHost.db.close(); }
});

const realFetch = globalThis.fetch;
globalThis.fetch = async () => { throw Error('Grid contract tests forbid network'); };
const T = Date.parse('2026-10-24T18:00:00Z');
const owner = { id: 'synthetic-owner', name: 'Synthetic Owner', owner: true, role: 'admin' };
const reject = (promise, code, status) => assert.rejects(promise, error => { if (error.code === code && (!status || error.status === status)) return true; throw new Error('expected ' + code + ' got ' + error.code + ' ' + error.status); });

// ---- the second synthetic host -------------------------------------------------
// A synthetic job list: one section, its own identities and endpoint,
// ungrouped by default, no contacts, no merged identities.
const JOBS_SPEC = defineGridTable({ id: 'fixture-jobs', scopes: [{ kind: 'job' }], columns: ['name', 'status', 'amount', 'open', 'updated', 'open-job'],
  required: ['name'], unsortable: ['open-job'], groups: ['', 'status'], defaultGroup: '' });
const JOB_COLUMNS = [
  { key: 'name', title: 'Job', type: 'text', width: 220, required: true, binding: { mode: 'editor', summary: 'Job record → name', detail: 'job.name; renamed only in the existing job settings.' } },
  { key: 'status', title: 'Status', type: 'enum', width: 120, binding: { mode: 'editor', summary: 'Job record → status', detail: 'job.status; changed only in the existing job settings.' } },
  { key: 'amount', title: 'Contract', type: 'cents', width: 130, binding: { mode: 'calculated', summary: 'Approved estimate total', detail: 'Existing estimate projection; not editable here.' } },
  { key: 'open', title: 'Still owed', type: 'cents', width: 130, binding: { mode: 'calculated', summary: 'Unpaid draw balance', detail: 'Existing draw projection; zero is a real balance.' } },
  { key: 'updated', title: 'Updated', type: 'instant', width: 170, hidden: true, binding: { mode: 'source', summary: 'Job record → last saved time', detail: 'job.updatedAt from the existing job record.' } },
  { key: 'open-job', title: 'Open', type: 'action', width: 80, sortable: false, binding: { mode: 'action', summary: 'Opens the existing job page' } }
];
const JOB_ROWS = [
  { key: 'job:j1', kind: 'job', id: 'j1', values: { name: 'Synthetic Job One', status: 'active', amount: 12500000, open: 0, updated: '2026-10-20T16:00:00Z' } },
  { key: 'job:j2', kind: 'job', id: 'j2', values: { name: 'Synthetic Job Two', status: 'bidding', amount: 4810050, open: 1250000, updated: null } },
  { key: 'job:j3', kind: 'job', id: 'j3', values: { name: 'Synthetic Job Three', status: null, amount: null, open: null, updated: '2026-10-22T09:30:00Z' } },
  // A projection row without a durable job identity: custom values are refused here.
  { key: 'rollup:archived', kind: 'rollup', id: '', ineligible: 'Archived-job rollup has no single job identity; custom values are disabled.', values: { name: 'Archived jobs (rollup)', status: 'archived', amount: 900000, open: 0, updated: null } }
];
const JOBS = new Set(['j1', 'j2', 'j3']);

async function jobsHost({ principal = owner, db = null, table = JOBS_SPEC, validate, resumeEnabled = false } = {}) {
  db = db || (() => { const d = new TestD1(); for (const sql of DILLI_GRID_SCHEMA_SQL) d.db.exec(sql); return d; })();
  let now = T;
  const scope = await gridOwnerScope(principal.id);
  const store = createGridEngine({ spec: table, storage: gridDocumentStorage(db, { scope, table: table.id }), actor: principal, now: () => now++, resumeEnabled,
    validateEntityRef: validate === undefined ? async ref => ref.kind === 'job' && JOBS.has(ref.id) : validate });
  return { db, store, scope };
}
let seq = 0;
const rid = () => 'req-' + String(++seq).padStart(6, '0');
const cmd = (operation, baseRevision, payload, requestId = rid()) => ({ requestId, schemaVersion: 1, protocol: 2, operation, baseRevision, payload });

test('table specs: Brief is the original allowlist; hosts are validated and cannot enable contacts without merged identities', () => {
  assert.equal(BRIEF_GRID_TABLE.id, GRID_TABLE);
  assert.deepEqual([...BRIEF_GRID_TABLE.columns], GRID_BUILTIN_COLUMNS);
  assert.deepEqual(BRIEF_GRID_TABLE.scopes.map(s => s.kind), GRID_SCOPES);
  assert.deepEqual([...BRIEF_GRID_TABLE.types], GRID_TYPES);
  assert.equal(BRIEF_GRID_TABLE.defaultGroup, 'contact');
  assert.deepEqual(emptyCatalog().order, [MY_PRIORITY_ID]);
  assert.deepEqual(emptyCatalog(JOBS_SPEC), { schemaVersion: 1, revision: 0, updatedAt: 0, actor: null, definitions: {}, order: [] });
  assert.deepEqual([...JOBS_SPEC.types], ['text', 'number', 'date', 'choice']);
  const base = { id: 'fixture-x', scopes: [{ kind: 'row' }], columns: ['a'] };
  // A views-only table (no verifiable row identity) declares scopes: [] — no types, no system fields.
  const viewsOnly = defineGridTable({ ...base, scopes: [] });
  assert.deepEqual([...viewsOnly.types], []);
  assert.equal(validateView({ id: 'v', name: 'x', columns: [{ key: 'a' }] }, emptyCatalog(viewsOnly), viewsOnly).columns[0].key, 'a');
  assert.throws(() => validateDefinitionInput({ id: 'f-x', label: 'X', type: 'text', scope: 'row' }, viewsOnly), { code: 'grid_invalid_type' });
  for (const bad of [{ ...base, scopes: [], types: ['text'] }, { ...base, scopes: [], system: [{ id: 'my-priority' }] }, { ...base, scopes: undefined }])
    assert.throws(() => defineGridTable(bad), { code: 'grid_invalid_table' });
  for (const bad of [{ ...base, id: 'Bad Id' }, { ...base, columns: ['field:a'] }, { ...base, required: ['b'] }, { ...base, groups: ['', 'b'] },
    { ...base, defaultGroup: 'a' }, { ...base, types: ['contact'] }, { ...base, scopes: [{ kind: 'row', sql: 'x' }] }, { ...base, columns: ['a', 'a'] }, { ...base, extra: 1 }])
    assert.throws(() => defineGridTable(bad), { code: 'grid_invalid_table' });
  // A Brief layout is not a jobs layout: built-in keys and groups are per table.
  const catalog = emptyCatalog(JOBS_SPEC);
  assert.throws(() => validateView({ id: 'v', name: 'x', columns: [{ key: 'task' }] }, catalog, JOBS_SPEC), { code: 'grid_invalid_column_key' });
  assert.throws(() => validateView({ id: 'v', name: 'x', columns: [], group: 'contact' }, catalog, JOBS_SPEC), { code: 'grid_invalid_group' });
  assert.throws(() => validateView({ id: 'v', name: 'x', columns: [{ key: 'name', hidden: true }] }, catalog, JOBS_SPEC), { code: 'grid_identity_column_required' });
  assert.throws(() => validateView({ id: 'v', name: 'x', columns: [], sort: [{ key: 'open-job', dir: 'asc' }] }, catalog, JOBS_SPEC), { code: 'grid_invalid_sort' });
  assert.equal(validateView({ id: 'v', name: 'x', columns: [] }, catalog, JOBS_SPEC).group, '');
  assert.equal(validateView({ id: 'v', name: 'x', columns: [] }, emptyCatalog()).group, 'contact');
});

test('an optional built-in filter admits one exact source value and omitted hosts keep their view contract', () => {
  const plain = defineGridTable({ id: 'fixture-register', scopes: [], columns: ['name', 'type'], required: ['name'] });
  const filtered = defineGridTable({ id: 'fixture-register', scopes: [], columns: ['name', 'type'], required: ['name'],
    builtinFilters: [{ key: 'type', values: ['Draw', 'Change order'] }] });
  const view = { id: 'v-register', name: 'Draws', columns: [{ key: 'name' }], filters: [{ key: 'type', op: 'eq', value: 'Draw' }] };
  assert.equal(Object.hasOwn(plain, 'builtinFilters'), false, 'omitting the option does not change the normalized table spec');
  assert.deepEqual(validateView({ ...view, filters: [] }, emptyCatalog(plain), plain),
    validateView({ ...view, filters: [] }, emptyCatalog(filtered), filtered), 'an unfiltered persisted view is byte-for-byte equivalent');
  assert.deepEqual(validateView(view, emptyCatalog(filtered), filtered).filters, view.filters);
  for (const bad of [
    { ...view, filters: [{ key: 'type', op: 'eq', value: 'Invoice' }] },
    { ...view, filters: [{ key: 'type', op: 'contains', value: 'Draw' }] },
    { ...view, filters: [...view.filters, { key: 'type', op: 'eq', value: 'Change order' }] }
  ]) assert.throws(() => validateView(bad, emptyCatalog(filtered), filtered));
  assert.throws(() => validateView(view, emptyCatalog(plain), plain), { code: 'grid_invalid_filter' },
    'a saved view cannot silently drop a built-in filter when the host did not opt in');
  for (const builtinFilters of [[{ key: 'type', values: ['Draw', 'Draw'] }], [{ key: 'missing', values: ['Draw'] }], [{ key: 'type', values: [''] }]])
    assert.throws(() => defineGridTable({ id: 'fixture-register', scopes: [], columns: ['name', 'type'], builtinFilters }), { code: 'grid_invalid_table' });
});

test('omitted built-in filters preserve persisted view documents and receipts', async () => {
  const base = { id: 'fixture-no-builtin', scopes: [], columns: ['name', 'type'], required: ['name'] };
  const run = async table => {
    const { db, store } = await jobsHost({ table: defineGridTable(table) });
    const result = await store.command(cmd('view.save', 0, { view: { id: 'v-plain', name: 'Plain', columns: [{ key: 'name' }], sort: [{ key: 'type', dir: 'asc' }] } }, 'same-request-id'));
    const documents = db.db.prepare('SELECT document_key, value_json FROM dilli_grid_documents ORDER BY document_key').all();
    const mutations = db.db.prepare('SELECT request_id, receipt_json FROM dilli_grid_mutations ORDER BY request_id').all();
    db.close(); return { result, documents, mutations };
  };
  assert.deepEqual(await run(base), await run({ ...base, builtinFilters: [] }),
    'an opt-in with no values leaves the old view result and persisted state byte-identical');
});

test('second host: its own table, identities, defaults and storage; definition/value/view reload from a second device', async () => {
  const { db, store, scope } = await jobsHost();
  const first = await store.snapshot();
  assert.equal(first.table, 'fixture-jobs');
  assert.deepEqual(first.catalog.order, [], 'no Brief system field in another table');
  await reject(store.command(cmd('definition.create', 0, { definition: { id: 'f-who', label: 'Who', type: 'contact', scope: 'job' } })), 'grid_invalid_type');
  await reject(store.command(cmd('definition.create', 0, { definition: { id: 'f-x', label: 'X', type: 'text', scope: 'task' } })), 'grid_invalid_scope');
  const created = await store.command(cmd('definition.create', 0, { definition: { id: 'f-inspect', label: 'Inspection note', type: 'text', scope: 'job', description: 'Owner note' } }));
  assert.equal(created.document.revision, 1);
  await store.command(cmd('definition.create', 1, { definition: { id: 'f-risk', label: 'Risk', type: 'choice', scope: 'job', options: [{ id: 'low', label: 'Low', color: 'green' }, { id: 'high', label: 'High', color: 'red' }] } }));
  const set = await store.command(cmd('value.set', 0, { target: { kind: 'job', id: 'j1' }, definitionId: 'f-inspect', definitionRevision: 1, value: 'Framing passed' }));
  assert.deepEqual(set.document.ref, { kind: 'job', id: 'j1' });
  await store.command(cmd('value.set', 0, { target: { kind: 'job', id: 'j2' }, definitionId: 'f-risk', definitionRevision: 1, value: 'high' }));
  await store.command(cmd('value.set', 1, { target: { kind: 'job', id: 'j1' }, definitionId: 'f-risk', definitionRevision: 1, value: 'low' }));
  // Zero and empty text are values; null clears.
  await store.command(cmd('definition.create', 2, { definition: { id: 'f-count', label: 'Count', type: 'number', scope: 'job' } }));
  await store.command(cmd('value.set', 0, { target: { kind: 'job', id: 'j3' }, definitionId: 'f-count', definitionRevision: 1, value: 0 }));
  const view = await store.command(cmd('view.save', 0, { view: { id: 'v-flat', name: 'Flat', columns: [{ key: 'name', pin: 'left', width: 240 }, { key: 'field:f-risk' }], sort: [{ key: 'open', dir: 'desc' }] } }));
  assert.equal(view.document.views['v-flat'].group, '', 'a host view without a group stays ungrouped');
  await store.command(cmd('view.select', 1, { id: 'v-flat' }));
  // A second device: a new store over the same database and owner.
  const again = createGridEngine({ spec: JOBS_SPEC, storage: gridDocumentStorage(db, { scope, table: 'fixture-jobs' }), actor: owner, validateEntityRef: async ref => JOBS.has(ref.id) });
  const read = await again.snapshot();
  const byJob = Object.fromEntries(read.values.map(v => [v.ref.id, v.values]));
  assert.deepEqual(byJob, { j1: { 'f-inspect': 'Framing passed', 'f-risk': 'low' }, j2: { 'f-risk': 'high' }, j3: { 'f-count': 0 } });
  assert.equal(read.views.selected, 'v-flat');
  assert.deepEqual(read.catalog.order, ['f-inspect', 'f-risk', 'f-count']);
  // Rename does not rebind; archive keeps values.
  await again.command(cmd('definition.update', 3, { id: 'f-inspect', patch: { label: 'Site inspection' } }));
  await again.command(cmd('definition.archive', 4, { id: 'f-risk', archived: true }));
  const after = await again.snapshot();
  assert.equal(after.catalog.definitions['f-inspect'].label, 'Site inspection');
  assert.equal(after.values.find(v => v.ref.id === 'j1').values['f-inspect'], 'Framing passed');
  assert.equal(after.values.find(v => v.ref.id === 'j2').values['f-risk'], 'high');
  // Only the fixed tables exist; nothing reached Brief storage.
  assert.deepEqual(db.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(r => r.name), ['dilli_grid_documents', 'dilli_grid_mutations']);
  assert.ok(db.db.prepare('SELECT count(*) n FROM dilli_grid_documents WHERE owner_scope=? AND table_id=?').get(scope, 'fixture-jobs').n >= 5);
});

test('second host: identity, owner and table isolation; unknown, unavailable and ineligible rows are refused', async () => {
  const { db, store } = await jobsHost();
  await store.command(cmd('definition.create', 0, { definition: { id: 'f-note', label: 'Note', type: 'text', scope: 'job' } }));
  await reject(store.command(cmd('value.set', 0, { target: { kind: 'job', id: 'j9' }, definitionId: 'f-note', definitionRevision: 1, value: 'x' })), 'grid_target_not_found', 404);
  await reject(store.command(cmd('value.set', 0, { target: { kind: 'rollup', id: 'archived' }, definitionId: 'f-note', definitionRevision: 1, value: 'x' })), 'grid_invalid_target');
  await reject(store.command(cmd('value.set', 0, { target: { kind: 'job', id: ' j1' }, definitionId: 'f-note', definitionRevision: 1, value: 'x' })), 'grid_invalid_target');
  const down = await jobsHost({ db, validate: async () => { throw new Error('source offline'); } });
  await reject(down.store.command(cmd('value.set', 0, { target: { kind: 'job', id: 'j1' }, definitionId: 'f-note', definitionRevision: 1, value: 'x' })), 'grid_target_unavailable', 503);
  const none = await jobsHost({ db, validate: null });
  await reject(none.store.command(cmd('value.set', 0, { target: { kind: 'job', id: 'j1' }, definitionId: 'f-note', definitionRevision: 1, value: 'x' })), 'grid_target_unavailable', 503);
  await store.command(cmd('value.set', 0, { target: { kind: 'job', id: 'j1' }, definitionId: 'f-note', definitionRevision: 1, value: 'mine' }));
  // Another owner and another table in the same database see none of it.
  const other = await jobsHost({ db, principal: { ...owner, id: 'other-owner' } });
  assert.deepEqual((await other.store.snapshot()).values, []);
  assert.deepEqual((await other.store.snapshot()).catalog.order, []);
  const sibling = await jobsHost({ db, table: defineGridTable({ id: 'fixture-tasks', scopes: [{ kind: 'job' }], columns: ['name'] }) });
  assert.deepEqual((await sibling.store.snapshot()).values, []);
  await reject(other.store.command(cmd('value.set', 0, { target: { kind: 'job', id: 'j1' }, definitionId: 'f-note', definitionRevision: 1, value: 'x' })), 'grid_definition_not_found', 404);
  // A merged scope needs an alias resolver; there is no silent fallback.
  assert.throws(() => createGridEngine({ spec: defineGridTable({ id: 'fixture-people', scopes: [{ kind: 'person', merged: true }], columns: ['name'] }), storage: gridDocumentStorage(db, { scope: 'a'.repeat(32), table: 'fixture-people' }) }), { code: 'grid_target_unavailable' });
});

test('second host: CAS, missing revision, lost response replay, reused request id, atomic rollback, append-only audit, absent schema', async () => {
  const { db, store } = await jobsHost();
  await store.command(cmd('definition.create', 0, { definition: { id: 'f-note', label: 'Note', type: 'text', scope: 'job' } }));
  const set = v => cmd('value.set', 0, { target: { kind: 'job', id: 'j1' }, definitionId: 'f-note', definitionRevision: 1, value: v });
  await reject(store.command({ ...set('a'), baseRevision: undefined }), 'grid_base_revision_required', 428);
  const firstWrite = set('device A');
  await store.command(firstWrite);
  // Device B saw revision 0: refused, never overwritten.
  await reject(store.command(set('device B')), 'grid_revision_conflict', 409);
  // The response was lost: the identical command replays its receipt once.
  const replay = await store.command(firstWrite);
  assert.equal(replay.idempotent, true);
  assert.equal(replay.document.values['f-note'], 'device A');
  assert.equal((await store.receipt(firstWrite.requestId)).result.document.values['f-note'], 'device A');
  await reject(store.command({ ...firstWrite, payload: { ...firstWrite.payload, value: 'changed intent' } }), 'grid_request_identity_conflict', 409);
  // A failed receipt insert rolls the document back; the same request then succeeds once.
  db.db.exec("CREATE TRIGGER fixture_fail_audit BEFORE INSERT ON dilli_grid_mutations BEGIN SELECT RAISE(ABORT,'synthetic audit fault'); END");
  const next = cmd('value.set', 1, { target: { kind: 'job', id: 'j1' }, definitionId: 'f-note', definitionRevision: 1, value: 'second' });
  await reject(store.command(next), 'grid_storage_unavailable', 503);
  assert.equal((await store.snapshot()).values[0].values['f-note'], 'device A', 'document unchanged after a failed receipt');
  db.db.exec('DROP TRIGGER fixture_fail_audit');
  assert.equal((await store.command(next)).document.values['f-note'], 'second');
  assert.equal((await store.command(next)).idempotent, true);
  assert.equal(db.db.prepare("SELECT count(*) n FROM dilli_grid_mutations WHERE request_id=?").get(next.requestId).n, 1);
  // A definition changed meanwhile refuses the stale cell write.
  await store.command(cmd('definition.update', 1, { id: 'f-note', patch: { label: 'Note 2' } }));
  await reject(store.command(cmd('value.set', 2, { target: { kind: 'job', id: 'j1' }, definitionId: 'f-note', definitionRevision: 1, value: 'stale' })), 'grid_definition_changed', 409);
  assert.throws(() => db.db.exec("UPDATE dilli_grid_mutations SET source='write'"), /append-only/);
  assert.throws(() => db.db.exec('DELETE FROM dilli_grid_mutations'), /append-only/);
  // Prototype keys and unknown payload keys never reach storage.
  await reject(store.command(JSON.parse('{"requestId":"req-proto-1","schemaVersion":1,"protocol":2,"operation":"value.set","baseRevision":2,"payload":{"__proto__":{"x":1}}}')), 'grid_forbidden_key');
  const bare = new TestD1();
  const missing = createGridEngine({ spec: JOBS_SPEC, storage: gridDocumentStorage(bare, { scope: 'b'.repeat(32), table: 'fixture-jobs' }), validateEntityRef: async () => true });
  await reject(missing.snapshot(), 'grid_schema_unavailable', 503);
});

test('views-only table: views save, reload, conflict and replay; every custom definition, value and context request is refused without a write', async () => {
  const TOTALS = defineGridTable({ id: 'fixture-totals', scopes: [], columns: ['account', 'balance'], required: ['account'], groups: [''] });
  const { db, store, scope } = await jobsHost({ table: TOTALS, validate: null });
  const view = cmd('view.save', 0, { view: { id: 'v-wide', name: 'Wide', columns: [{ key: 'account', width: 260 }, { key: 'balance' }], sort: [{ key: 'balance', dir: 'desc' }] } });
  assert.equal((await store.command(view)).document.revision, 1);
  assert.equal((await store.command(view)).idempotent, true, 'an identical retry replays its receipt');
  await reject(store.command(cmd('view.save', 0, { view: { id: 'v-other', name: 'Other', columns: [] } })), 'grid_revision_conflict', 409);
  await store.command(cmd('view.select', 1, { id: 'v-wide' }));
  const again = createGridEngine({ spec: TOTALS, storage: gridDocumentStorage(db, { scope, table: 'fixture-totals' }), actor: owner });
  const read = await again.snapshot();
  assert.equal(read.views.selected, 'v-wide'); assert.deepEqual(read.catalog.order, []); assert.deepEqual(read.values, []);
  const before = [db.db.prepare('SELECT count(*) n FROM dilli_grid_documents').get().n, db.db.prepare('SELECT count(*) n FROM dilli_grid_mutations').get().n];
  for (const refused of [cmd('definition.create', 0, { definition: { id: 'f-x', label: 'X', type: 'text', scope: 'row' } }), cmd('definition.update', 0, { id: 'f-x', patch: { label: 'Y' } }),
    cmd('definition.archive', 0, { id: 'f-x', archived: true }), cmd('value.set', 0, { target: { kind: 'row', id: 'r1' }, definitionId: 'f-x', definitionRevision: 1, value: 'x' }),
    cmd('value.resolve', 0, { anything: true }), cmd('value.set', 0, {})])
    await reject(store.command(refused), 'grid_views_only', 422);
  await reject(store.context({ kind: 'row', id: 'r1' }), 'grid_views_only', 422);
  assert.deepEqual([db.db.prepare('SELECT count(*) n FROM dilli_grid_documents').get().n, db.db.prepare('SELECT count(*) n FROM dilli_grid_mutations').get().n], before, 'refusals wrote nothing');
  const http = (method, route, body) => gridRouteResponse(new Request('https://host.test/api/grid/fixture-totals' + route, { method, headers: body ? { 'content-type': 'application/json' } : {}, body }), store, route.split('?')[0]);
  assert.equal((await http('POST', '/command', JSON.stringify(cmd('definition.create', 0, { definition: { id: 'f-y', label: 'Y', type: 'text', scope: 'row' } })))).status, 422);
  assert.equal((await http('GET', '/context?kind=row&id=r1&protocol=2')).status, 422);
  assert.equal((await http('GET', '/?protocol=2')).status, 200);
});

test('second host: more than 200 value documents page completely, each identity once, and a change between pages restarts', async () => {
  const { db, store } = await jobsHost({ validate: async ref => /^j\d+$/.test(ref.id) });
  await store.command(cmd('definition.create', 0, { definition: { id: 'f-n', label: 'N', type: 'number', scope: 'job' } }));
  for (let i = 0; i < 205; i++) await store.command(cmd('value.set', 0, { target: { kind: 'job', id: 'j' + i }, definitionId: 'f-n', definitionRevision: 1, value: i }));
  const seen = new Set(); let cursor = '', pages = 0;
  for (;;) { const p = await store.snapshot({ cursor }); pages++; for (const v of p.values) { assert.ok(!seen.has(v.ref.id)); seen.add(v.ref.id); } if (!p.next) break; cursor = p.next; }
  assert.equal(seen.size, 205); assert.equal(pages, 2);
  const firstPage = await store.snapshot();
  await store.command(cmd('value.set', 1, { target: { kind: 'job', id: 'j0' }, definitionId: 'f-n', definitionRevision: 1, value: -1 }));
  await reject(store.snapshot({ cursor: firstPage.next }), 'grid_snapshot_changed', 409);
  assert.ok(db.db.prepare('SELECT count(*) n FROM dilli_grid_documents').get().n >= 206);
});

test('host HTTP surface: protocol, JSON, size, receipts, history, unknown routes and content-free 503 diagnostics', async () => {
  const { store } = await jobsHost();
  const logs = [];
  const call = (method, route, { body, type = 'application/json', query = '' } = {}) => gridRouteResponse(new Request('https://host.test/api/grid/fixture-jobs' + route + query, {
    method, headers: body === undefined ? {} : { 'content-type': type }, body }), store, route, { log: line => logs.push(line) }).then(async r => ({ status: r.status, body: await r.json(), headers: r.headers }));
  assert.equal((await call('GET', '/')).status, 409);
  const ok = await call('GET', '/', { query: '?protocol=2' });
  assert.equal(ok.status, 200); assert.equal(ok.body.table, 'fixture-jobs'); assert.equal(ok.headers.get('cache-control'), 'private, no-store');
  assert.equal((await call('GET', '/', { query: '?protocol=2&protocol=2' })).status, 400);
  assert.equal((await call('GET', '/command')).status, 405);
  assert.equal((await call('POST', '/command', { body: '{}', type: 'text/plain' })).status, 415);
  assert.equal((await call('POST', '/command', { body: 'x'.repeat(70 * 1024) })).status, 413);
  assert.equal((await call('POST', '/command', { body: '{not json' })).status, 400);
  const command = cmd('definition.create', 0, { definition: { id: 'f-note', label: 'Secret label text', type: 'text', scope: 'job' } });
  assert.equal((await call('POST', '/command', { body: JSON.stringify(command) })).status, 200);
  const receipt = await call('GET', '/receipt/' + command.requestId);
  assert.equal(receipt.body.found, true); assert.equal(receipt.body.result.requestId, command.requestId);
  assert.equal((await call('GET', '/receipt/req-none-0000')).status, 404);
  assert.equal((await call('GET', '/history', { query: '?limit=5' })).body.events.length, 1);
  assert.equal((await call('GET', '/history', { query: '?limit=500' })).status, 400);
  assert.equal((await call('GET', '/context', { query: '?kind=job&id=j1&protocol=2' })).status, 400, 'no merged scope, no context route');
  assert.equal((await call('GET', '/elsewhere')).status, 404);
  const broken = { snapshot: async () => { throw Object.assign(new Error('boom Secret label text'), { code: 'grid_storage_unavailable', status: 503 }); } };
  const failed = await gridRouteResponse(new Request('https://host.test/x?protocol=2'), broken, '/', { log: line => logs.push(line) });
  assert.equal(failed.status, 503);
  assert.ok(logs.length === 1 && !logs[0].includes('Secret'), 'diagnostics carry code and route only');
});

test('no dead columns: the adapter gate accepts complete bindings and names every missing mapping', () => {
  assert.deepEqual(checkGridAdapter({ spec: JOBS_SPEC, columns: JOB_COLUMNS, rows: JOB_ROWS }), []);
  // The Brief adapter's built-in columns state every binding (field registry 03).
  const broken = JOB_COLUMNS.map(c => c.key === 'status' ? { ...c, binding: undefined } : c).concat([{ key: 'guess', title: 'Guess', type: 'text', binding: { mode: 'source', summary: 'x' } }]);
  const rows = JOB_ROWS.map(r => ({ ...r, values: { ...r.values, open: 5 } })).concat([{ key: 'job:j1', kind: 'job', id: 'j1', values: { name: 'dup' } }]);
  assert.deepEqual(checkGridAdapter({ spec: JOBS_SPEC, columns: broken, rows }).sort(), ['column_not_allowlisted:guess', 'missing_binding:status', 'no_empty_value_fixture:guess', 'no_empty_value_fixture:open', 'no_real_value_fixture:guess', 'row_key_not_unique:job:j1'].sort());
  const groupable = defineGridTable({ ...JOBS_SPEC, groups: ['', 'open-job'], scopes: [...JOBS_SPEC.scopes], columns: [...JOBS_SPEC.columns], required: [...JOBS_SPEC.required], unsortable: [...JOBS_SPEC.unsortable], types: [...JOBS_SPEC.types], system: [] });
  assert.deepEqual(checkGridAdapter({ spec: groupable, columns: JOB_COLUMNS }), ['action_groupable:open-job']);
  assert.deepEqual(checkGridAdapter({ spec: JOBS_SPEC, columns: JOB_COLUMNS.map(c => c.key === 'open-job' ? { ...c, type: 'text' } : c) }), ['action_mode_mismatch:open-job']);
});

test('emptyPolicy never: a source-backed always-valid value needs no empty example, but zero and positive evidence, no gaps, and a stated empty meaning', () => {
  // A synthetic count where zero is genuine data: open punch items per job (a finished job has 0).
  const SPEC = defineGridTable({ id: 'fixture-counts', scopes: [], columns: ['name', 'bills'], required: ['name'] });
  const name = { key: 'name', title: 'Job', type: 'text', required: true, binding: { mode: 'source', summary: 'Job name' } };
  const bills = { key: 'bills', title: 'Open punch items', type: 'number', empty: 'No valid empty state; an unavailable count is shown as unavailable, never as zero.',
    emptyPolicy: { kind: 'never', reason: 'The job projection counts open punch items for every job; a finished job reports 0.' },
    binding: { mode: 'calculated', summary: 'Open punch items on this job' } };
  const row = (id, count, extra) => ({ key: 'j:' + id, kind: 'job', id, values: { name: 'Job ' + id, ...(count === undefined ? {} : { bills: count }), ...extra } });
  assert.deepEqual(checkGridAdapter({ spec: SPEC, columns: [name, bills], rows: [row('a', 0), row('b', 3)] }), [], 'genuine zero and positive counts pass');
  assert.deepEqual(checkGridAdapter({ spec: SPEC, columns: [name, { ...bills, emptyPolicy: undefined }], rows: [row('a', 0), row('b', 3)] }), ['no_empty_value_fixture:bills'], 'without the declaration the default rule is unchanged');
  assert.deepEqual(checkGridAdapter({ spec: SPEC, columns: [name, bills], rows: [row('a', 1), row('b', 3)] }), ['no_zero_fixture:bills']);
  assert.deepEqual(checkGridAdapter({ spec: SPEC, columns: [name, bills], rows: [row('a', 0), row('b', 0)] }), ['no_positive_fixture:bills']);
  assert.deepEqual(checkGridAdapter({ spec: SPEC, columns: [name, bills], rows: [row('a', 0), row('b', 3), row('c', null)] }), ['empty_policy_violation:bills'], 'a supplied null contradicts the declaration');
  assert.deepEqual(checkGridAdapter({ spec: SPEC, columns: [name, bills], rows: [row('a', 0), row('b', 3), row('c', undefined, { bills: undefined })] }), ['empty_policy_violation:bills'], 'a supplied undefined contradicts it');
  // A row that does not supply the key at all stays a visible mapping gap (Unavailable), not a value.
  assert.deepEqual(checkGridAdapter({ spec: SPEC, columns: [name, bills], rows: [row('a', 0), row('b', 3), row('c')] }), []);
  for (const policy of [{ kind: 'always', reason: 'x' }, { kind: 'never' }, { kind: 'never', reason: ' ' }, { kind: 'never', reason: 'x', extra: 1 }, 'never', true])
    assert.deepEqual(checkGridAdapter({ spec: SPEC, columns: [name, { ...bills, emptyPolicy: policy }] }), ['invalid_empty_policy:bills'], JSON.stringify(policy));
  assert.deepEqual(checkGridAdapter({ spec: SPEC, columns: [name, { ...bills, empty: '' }] }), ['missing_empty_semantics:bills']);
  // Brief keeps today\u2019s descriptors and default rule.
});

test('emptyPolicy positive-integer: a count whose source never emits zero needs 1 and more-than-1 evidence; zero, negatives, fractions, nonfinite and empty fail', () => {
  // Shaped like a vendor bill count: a vendor row exists only while iterating its bills, so the count is 1 or more.
  const SPEC = defineGridTable({ id: 'fixture-vendors', scopes: [], columns: ['vendor', 'bill-count'], required: ['vendor'] });
  const vendor = { key: 'vendor', title: 'Vendor', type: 'text', required: true, binding: { mode: 'source', summary: 'Vendor name' } };
  const count = { key: 'bill-count', title: 'Bills', type: 'number', empty: 'No valid empty state; a vendor row exists only with at least one bill.',
    emptyPolicy: { kind: 'never', reason: 'Vendor groups are created while iterating stored bills, so every emitted vendor has one or more bills.', domain: 'positive-integer' },
    binding: { mode: 'calculated', summary: 'Stored bills for this vendor' } };
  const row = (id, n) => ({ key: 'v:' + id, kind: 'vendor', id, values: { vendor: 'Vendor ' + id, 'bill-count': n } });
  const check = rows => checkGridAdapter({ spec: SPEC, columns: [vendor, count], rows });
  assert.deepEqual(check([row('a', 1), row('b', 3)]), [], 'one bill and several bills are genuine evidence; no zero is required');
  assert.deepEqual(check([row('a', 1), row('b', 1)]), ['no_many_fixture:bill-count']);
  assert.deepEqual(check([row('a', 2), row('b', 3)]), ['no_one_fixture:bill-count']);
  // Forged values are rejected (negative tests, not invented valid records).
  for (const forged of [0, -1, 1.5, Infinity, NaN])
    assert.deepEqual(check([row('a', 1), row('b', 3), row('x', forged)]), ['positive_integer_violation:bill-count'], 'forged ' + forged);
  assert.deepEqual(check([row('a', 1), row('b', 3), row('x', null)]), ['empty_policy_violation:bill-count']);
  assert.deepEqual(check([row('a', 1), row('b', 3), { key: 'v:x', kind: 'vendor', id: 'x', values: { vendor: 'X', 'bill-count': undefined } }]), ['empty_policy_violation:bill-count']);
  // The domain is strictly validated: number columns only, exact spelling, no extra keys.
  for (const policy of [{ ...count.emptyPolicy, domain: 'positive' }, { ...count.emptyPolicy, domain: 'positive-integer', extra: 1 }, { ...count.emptyPolicy, domain: '' }])
    assert.deepEqual(checkGridAdapter({ spec: SPEC, columns: [vendor, { ...count, emptyPolicy: policy }] }), ['invalid_empty_policy:bill-count'], JSON.stringify(policy));
  assert.deepEqual(checkGridAdapter({ spec: SPEC, columns: [vendor, { ...count, type: 'cents' }] }), ['invalid_empty_policy:bill-count'], 'not for cents or other types');
  // The two-property declaration keeps its zero/positive rule.
  assert.deepEqual(checkGridAdapter({ spec: SPEC, columns: [vendor, { ...count, emptyPolicy: { kind: 'never', reason: count.emptyPolicy.reason } }], rows: [row('a', 1), row('b', 3)] }), ['no_zero_fixture:bill-count']);
});

// ---- lifecycle without a browser ------------------------------------------------
// A minimal DOM and Tabulator stand-in: only mount/destroy state, listeners and the
// metadata transport are observed. Controlled promises hold assets and reads pending.
class StubNode {
  constructor() { this.attrs = {}; this.childNodes = []; this.style = {}; this.events = {}; this.value = ''; this.classList = { add() {}, contains() { return false; } }; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  removeAttribute(k) { delete this.attrs[k]; }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
  hasAttribute(k) { return k in this.attrs; }
  append(...items) { for (const n of items) { this.childNodes.push(n); if (n && typeof n === 'object') n.parentNode = this; } }
  replaceChildren(...items) { this.childNodes = []; this.append(...items); }
  remove() { this.parentNode = null; }
  querySelector() { return null; }
  querySelectorAll() { return []; }
  contains(n) { return this === n || this.childNodes.some(c => c && typeof c === 'object' && c.contains(n)); }
  addEventListener(k, fn) { (this.events[k] ??= new Set()).add(fn); }
  removeEventListener(k, fn) { this.events[k]?.delete(fn); }
}
function stubPage() {
  const doc = new StubNode(), win = new StubNode(), media = new StubNode();
  doc.documentElement = new StubNode(); doc.body = new StubNode(); doc.activeElement = doc.body; doc.defaultView = win;
  const created = [];
  doc.createElement = tag => { const n = new StubNode(); n.tagName = String(tag).toUpperCase(); created.push(n); return n; };
  win.setTimeout = setTimeout; win.clearTimeout = clearTimeout; media.matches = false; win.matchMedia = () => media;
  const tables = [], built = { hold: false, queue: [] };
  win.Tabulator = class {
    constructor(element, opts) { this.element = element; this.opts = opts; tables.push(this); const holder = this.holder = new StubNode(); element.querySelector = sel => sel === '.tabulator-tableholder' ? holder : null; }
    on(k, fn) { (this.events ??= {})[k] = fn; if (k === 'tableBuilt') { if (built.hold) built.queue.push(fn); else queueMicrotask(fn); } }
    destroy() {} redraw() { this.redraws = (this.redraws || 0) + 1; } setGroupBy(fn) { this.groupBy = fn; } setSort() {} clearSort() {} setColumns(columns) { this.columnsSet = columns; this.measuredWidths = new Map(); this.setColumnsCalls = (this.setColumnsCalls || 0) + 1; } getRows() { return []; } replaceData(list) { this.data = list; return Promise.resolve(); }
    getColumns() { const els = this.headerEls ??= {}, widths = this.measuredWidths ??= new Map(); return (this.columnsSet || this.opts.columns || []).map(d => ({ getDefinition: () => d, getField: () => d.field,
      getWidth: () => widths.get(d.field) ?? d.width, setWidth: width => widths.set(d.field, width),
      getElement: () => els[d.field] ??= Object.assign(new StubNode(), { field: d.field, clicks: 0, click() { this.clicks++; }, focus() { doc.activeElement = this; }, closest() { return null; } }) })); }
  };
  const count = (node, k) => node.events[k]?.size || 0;
  const listeners = () => ({ focus: count(win, 'focus'), pointerdown: count(doc, 'pointerdown'), keydown: count(doc, 'keydown'), focusin: count(doc, 'focusin'), media: count(media, 'change') });
  const retries = () => created.filter(n => n.textContent === 'Retry').length;
  return { doc, win, media, tables, created, listeners, retries, hold: v => { built.hold = v; }, releaseNext: () => built.queue.shift()(), flag: () => doc.documentElement.getAttribute('data-dilli-grid') };
}
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const settle = () => new Promise(r => setImmediate(r));
const LEGACY_COLUMNS = GRID_BUILTIN_COLUMNS.map(key => ({ key, title: key, width: 100 }));
const LIFE_OPTIONS = { table: 'fixture-life', columns: [{ key: 'name', title: 'Name', type: 'text', binding: { mode: 'source', summary: 'Fixture name' } }], sections: [{ name: 'main' }], groups: [], scopes: [] };
const LIFE_SNAPSHOT = { ok: true, status: 200, schemaVersion: 1, protocol: 2, catalog: { revision: 0, definitions: {}, order: [] }, views: { revision: 0, views: {}, order: [], selected: null }, values: [] };
const NO_LISTENERS = { focus: 0, pointerdown: 0, keydown: 0, focusin: 0, media: 0 };

test('initial dataSorted before tableBuilt cannot replace the saved sort', async () => {
  const { createDilliGrid } = await import('../src/dilli-grid.js');
  const page = stubPage(); page.hold(true);
  const grid = createDilliGrid(page.doc, { ...LIFE_OPTIONS, presentation: true,
    defaultView: { columns: [{ key: 'name' }], sort: [{ key: 'name', dir: 'asc' }], group: '' } });
  assert.equal(await grid.mount(), true);
  const table = page.tables[0];
  table.setSort = (...args) => { table.sortApplied = args; };
  table.clearSort = () => { table.sortCleared = true; };
  table.events.dataSorted([], []); // Tabulator's initial empty event before the first apply.
  page.releaseNext();
  await grid.render({ main: [{ key: 'synthetic:a', kind: 'source', id: 'a', values: { name: 'A' } }] });
  assert.equal(table.sortCleared, undefined, 'initial event did not clear the host default sort');
  assert.ok(table.sortApplied, 'the host default sort reaches Tabulator');
  grid.destroy();
});

test('opted-in filter uses only an exact row.values source key', async () => {
  const { createDilliGrid } = await import('../src/dilli-grid.js');
  const page = stubPage();
  const grid = createDilliGrid(page.doc, { ...LIFE_OPTIONS, presentation: false, transport: () => Promise.resolve(LIFE_SNAPSHOT),
    columns: [{ ...LIFE_OPTIONS.columns[0] }, { key: 'type', title: 'Type', type: 'text', binding: { mode: 'source', summary: 'Source type' } }],
    builtinFilters: [{ key: 'type', values: ['Draw', 'Change order'] }] });
  assert.equal(await grid.mount(), true);
  await grid.render({ main: [
    { key: 'row:draw', values: { name: 'Draw', type: 'Draw' } },
    { key: 'row:order', values: { name: 'Change', type: 'Change order' } },
    { key: 'row:sort-only', values: { name: 'Wrong source' }, sort: { type: 'Draw' } },
    { key: 'row:missing', values: { name: 'Missing' } },
    { key: 'row:case', values: { name: 'Case', type: 'draw' } }
  ] });
  const picker = page.created.filter(x => 'data-grid-filter' in x.attrs).pop();
  const option = picker.childNodes.find(x => x.textContent === 'Type: Draw');
  assert.ok(option, 'static host declaration creates an owner-visible choice');
  picker.value = option.value; for (const fn of picker.events.change || []) fn(); await settle(); await settle();
  assert.deepEqual(page.tables.at(-1).data.map(x => x._key), ['row:draw']);
  grid.destroy();
});

test('a saved built-in filter fails closed when its host omits the declaration', async () => {
  const { createDilliGrid } = await import('../src/dilli-grid.js');
  const saved = { id: 'v-draw', name: 'Draws', columns: [{ key: 'name' }], sort: [], group: '', filters: [{ key: 'type', op: 'eq', value: 'Draw' }] };
  const snapshot = { ...LIFE_SNAPSHOT, views: { revision: 1, views: { 'v-draw': saved }, order: ['v-draw'], selected: 'v-draw' } };
  const columns = [{ ...LIFE_OPTIONS.columns[0] }, { key: 'type', title: 'Type', type: 'text', binding: { mode: 'source', summary: 'Source type' } }];
  const page = stubPage();
  const grid = createDilliGrid(page.doc, { ...LIFE_OPTIONS, columns, transport: () => Promise.resolve(snapshot) });
  assert.equal(await grid.mount(), false);
  assert.equal(grid.diagnostics().code, 'grid_unsupported_saved_filter');
  assert.equal(page.tables.length, 0, 'a view that would omit an active filter never mounts an unfiltered grid');
  const opted = createDilliGrid(stubPage().doc, { ...LIFE_OPTIONS, columns, builtinFilters: [{ key: 'type', values: ['Draw'] }], transport: () => Promise.resolve(snapshot) });
  assert.equal(await opted.mount(), true);
  opted.destroy();
});

test('a malformed client filter declaration leaves the standard host visible', async () => {
  const { createDilliGrid } = await import('../src/dilli-grid.js');
  const page = stubPage();
  const grid = createDilliGrid(page.doc, { ...LIFE_OPTIONS, presentation: true,
    builtinFilters: [{ key: 'missing', values: ['Draw'] }] });
  assert.equal(await grid.mount(), false);
  assert.equal(grid.diagnostics().code, 'grid_invalid_builtin_filters');
  assert.equal(page.tables.length, 0);
});

test('Presentation grid ignores its initial sort event but retains a real layout sort', async () => {
  const { createDilliGrid } = await import('../src/dilli-grid.js');
  const page = stubPage(); page.hold(true);
  const grid = createDilliGrid(page.doc, { ...LIFE_OPTIONS, table: 'fixture-review', presentation: true,
    defaultView: { columns: [{ key: 'name' }], sort: [{ key: 'name', dir: 'asc' }], group: '' } });
  assert.equal(await grid.mount(), true);
  const table = page.tables[0], sorts = [];
  table.setSort = value => { sorts.push(value); };
  const dirty = () => page.created.some(node => 'data-grid-dirty' in node.attrs && node.parentNode?.childNodes.includes(node));
  table.events.dataSorted([]); page.releaseNext(); await grid.render({ main: [] });
  assert.equal(dirty(), false);
  assert.deepEqual(sorts.at(-1), [{ column: '_b_name', dir: 'asc' }]);
  table.events.dataSorted([{ field: '_b_name', dir: 'desc' }]);
  assert.equal(dirty(), true, 'a real presentation-mode sort changes only the transient layout');
  grid.destroy();
});

test('presentation savedLayout: restore is read-only, Reset layout is transient, and maximum height is opt-in', async () => {
  const { createDilliGrid } = await import('../src/dilli-grid.js');
  const columns = [{ key: 'name', title: 'Name', type: 'text', required: true, binding: { mode: 'source', summary: 'Fixture name' } },
    { key: 'note', title: 'Note', type: 'text', binding: { mode: 'source', summary: 'Fixture note' } }];
  const defaultView = { columns: [{ key: 'name' }, { key: 'note' }], sort: [], group: '' };
  const plain = stubPage();
  const transient = createDilliGrid(plain.doc, { ...LIFE_OPTIONS, columns, defaultView, presentation: true });
  assert.equal(await transient.mount(), true);
  assert.equal(plain.tables[0].opts.maxHeight, '520px', 'hosts that do not opt in keep the 520px box');
  transient.destroy();
  let stored = { columns: [{ key: 'note', width: 260 }, { key: 'name' }], sort: [{ key: 'name', dir: 'desc' }], group: '' };
  const saves = [];
  const page = stubPage(); page.hold(true);
  const grid = createDilliGrid(page.doc, { ...LIFE_OPTIONS, columns, defaultView, presentation: true, maxHeight: 'var(--fixture-height,600px)',
    savedLayout: { load: () => stored, save: layout => { saves.push(layout); stored = layout; } } });
  assert.equal(await grid.mount(), true);
  const table = page.tables[0], sorts = [];
  assert.equal(table.opts.maxHeight, 'var(--fixture-height,600px)');
  assert.deepEqual(table.opts.columns.map(column => column.field), ['_b_note', '_b_name'], 'the saved order is restored');
  assert.equal(table.opts.columns[0].width, 260, 'the saved width is restored');
  table.setSort = value => { sorts.push(value); };
  table.events.dataSorted([]); page.releaseNext(); await grid.render({ main: [] });
  assert.deepEqual(sorts.at(-1), [{ column: '_b_name', dir: 'desc' }], 'the saved sort is restored');
  assert.equal(saves.length, 0, 'a plain load writes nothing');
  const reset = () => page.created.filter(node => 'data-grid-reset-layout' in node.attrs && node.parentNode?.childNodes.includes(node)).at(-1);
  assert.ok(reset(), 'a saved layout offers Reset layout');
  assert.equal(page.created.some(node => node.textContent === 'Layout not saved; it resets when this page reloads' && node.parentNode?.childNodes.includes(node)), false);
  table.events.dataSorted([{ field: '_b_note', dir: 'asc' }]);
  assert.deepEqual(grid.getLayout().sort, [{ key: 'note', dir: 'asc' }], 'an owner sort updates the draft');
  for (const click of reset().events.click) click(); await settle(); await settle();
  assert.deepEqual(grid.getLayout().columns, defaultView.columns);
  assert.deepEqual(saves, [], 'sort and reset never write the previous stored layout');
  assert.deepEqual(stored.sort, [{ key: 'name', dir: 'desc' }]);
  assert.equal(reset(), undefined, 'the standard layout needs no Reset');
  grid.destroy();
  for (const broken of [{ columns: 'not-a-list' }, null, { columns: [{ key: 'gone' }], sort: [{ key: 'gone', dir: 'asc' }] }]) {
    const next = stubPage();
    const fallback = createDilliGrid(next.doc, { ...LIFE_OPTIONS, columns, defaultView, presentation: true, savedLayout: { load: () => broken, save: () => {} } });
    assert.equal(await fallback.mount(), true, 'an unusable saved layout never blocks the grid');
    assert.deepEqual(next.tables[0].opts.columns.map(column => column.field), ['_b_name', '_b_note'], JSON.stringify(broken));
    fallback.destroy();
  }
  const throwing = stubPage();
  const guarded = createDilliGrid(throwing.doc, { ...LIFE_OPTIONS, columns, defaultView, presentation: true,
    savedLayout: { load: () => { throw Error('storage denied'); }, save: () => { throw Error('storage denied'); } } });
  assert.equal(await guarded.mount(), true, 'a throwing host store falls back to the standard layout');
  guarded.destroy();
});

test('lifecycle: a pending render and resize do not touch Tabulator after sign-out destroys the grid', async () => {
  const { createDilliGrid } = await import('../src/dilli-grid.js');
  for (const phase of ['table-built', 'replace-data']) {
    const page = stubPage(), release = deferred(), errors = [], lateTouches = [];
    if (phase === 'table-built') page.hold(true);
    const grid = createDilliGrid(page.doc, { ...LIFE_OPTIONS, presentation: true });
    assert.equal(await grid.mount(), true);
    const table = page.tables.at(-1);
    let ended = false, replacementStarted = false;
    for (const name of ['setColumns', 'setGroupBy', 'replaceData', 'setSort', 'clearSort', 'redraw']) {
      const live = table[name].bind(table);
      table[name] = (...args) => {
        if (ended) { lateTouches.push(name); throw Error('Tabulator touched after destroy: ' + name); }
        if (phase === 'replace-data' && name === 'replaceData') { replacementStarted = true; live(...args); return release.promise; }
        return live(...args);
      };
    }
    const liveDestroy = table.destroy.bind(table);
    table.destroy = () => { ended = true; liveDestroy(); };
    const pending = grid.render({ main: [{ key: 'synthetic:1', kind: 'source', id: 'synthetic:1', values: { name: 'Synthetic row' } }] })
      .catch(error => { errors.push(error.message); return false; });
    if (phase === 'replace-data') { await settle(); assert.equal(replacementStarted, true); }
    // A width change may be queued during the same navigation that signs out.
    page.doc.documentElement.clientWidth = 800;
    const queuedResize = [...(page.win.events.resize || [])];
    grid.destroy();
    for (const resize of queuedResize) resize();
    if (phase === 'table-built') page.releaseNext(); else release.resolve();
    assert.equal(await pending, false, phase + ': an ended render reports false');
    assert.deepEqual(errors, [], phase + ': no uncaught page error');
    assert.deepEqual(lateTouches, [], phase + ': no detached Tabulator access');
    assert.equal(grid.active(), false);
  }
});

test('resize: a disappearing table is skipped before teardown, through deferred focus, and after teardown', async () => {
  const { createDilliGrid } = await import('../src/dilli-grid.js');
  const page = stubPage(); page.doc.documentElement.clientWidth = 390;
  const grid = createDilliGrid(page.doc, { ...LIFE_OPTIONS, presentation: true });
  assert.equal(await grid.mount(), true);
  const table = page.tables.at(-1), resize = [...page.win.events.resize][0];
  const originalElement = table.element;
  const redraw = table.redraw.bind(table);
  table.redraw = () => { if (!table.element) throw Error('detached Tabulator redraw'); redraw(); };
  const getColumns = table.getColumns.bind(table);
  table.getColumns = () => { if (!table.element || table._dgEnded) throw Error('detached Tabulator columns'); return getColumns(); };
  const lateColumnEvent = table.events.columnResized;
  const focusOut = [...page.doc.events.focusout][0];
  const box = Object.assign(new StubNode(), { matches: () => true, closest: () => null });
  table.element.append(box); page.doc.activeElement = box;
  page.doc.documentElement.clientWidth = 500; resize();
  page.doc.activeElement = page.doc.body; focusOut();
  // Tabulator can clear its element before the host's teardown removes this listener.
  table.element = null;
  page.doc.activeElement = box; page.doc.documentElement.clientWidth = 600;
  assert.doesNotThrow(() => resize(), 'typing detection tolerates a table with no element');
  page.doc.activeElement = page.doc.body; page.doc.documentElement.clientWidth = 700;
  assert.doesNotThrow(() => resize(), 'a live resize listener never redraws a table with no element');
  assert.doesNotThrow(() => lateColumnEvent(), 'a late column event ignores a table with no element');
  await settle();
  table.element = originalElement;
  let pendingTimer = null, timerCancelled = false;
  const setTimer = page.win.setTimeout, clearTimer = page.win.clearTimeout;
  page.win.setTimeout = (fn, delay) => { pendingTimer = setTimer(fn, delay); return pendingTimer; };
  page.win.clearTimeout = id => { if (id === pendingTimer) timerCancelled = true; clearTimer(id); };
  page.doc.activeElement = box; page.doc.documentElement.clientWidth = 800; resize();
  page.doc.activeElement = page.doc.body; focusOut();
  grid.destroy();
  assert.equal(timerCancelled, true, 'destroy cancels the pending focus-out resize timer');
  await settle();
  assert.doesNotThrow(() => resize(), 'a queued resize callback is inert after destroy');
  assert.doesNotThrow(() => lateColumnEvent(), 'a late Tabulator event is inert after destroy');
  assert.equal((table.holder.events.keydown || new Set()).size, 0, 'the table keyboard listener is removed');
  assert.equal((originalElement.events.keydown || new Set()).size, 0, 'host keyboard listeners are removed');
});

test('resize: a table waiting for tableBuilt is never redrawn, including during sign-out', async () => {
  const { createDilliGrid } = await import('../src/dilli-grid.js');
  const page = stubPage(); page.hold(true); page.doc.documentElement.clientWidth = 390;
  const grid = createDilliGrid(page.doc, { ...LIFE_OPTIONS, presentation: true });
  assert.equal(await grid.mount(), true);
  const table = page.tables.at(-1), resize = [...page.win.events.resize][0];
  table.redraw = () => { throw Error("Cannot read properties of null (reading 'offsetWidth')"); };
  page.doc.documentElement.clientWidth = 500;
  assert.doesNotThrow(() => resize(), 'resize before tableBuilt must not reach Tabulator internals');
  grid.destroy();
  page.doc.documentElement.clientWidth = 600;
  assert.doesNotThrow(() => resize(), 'a queued resize after sign-out must stay inert');
  page.releaseNext();
  await settle();
});

test('resize: page exit removes the listener and only an internal teardown null is held', async () => {
  const { createDilliGrid } = await import('../src/dilli-grid.js');
  const page = stubPage(); page.doc.documentElement.clientWidth = 390;
  const grid = createDilliGrid(page.doc, { ...LIFE_OPTIONS, presentation: true });
  assert.equal(await grid.mount(), true);
  await settle();
  const table = page.tables.at(-1), resize = [...page.win.events.resize][0];
  table.columnManager = { element: {} };
  table.redraw = () => { table.columnManager.element = null; throw Error("Cannot read properties of null (reading 'offsetWidth')"); };
  page.doc.documentElement.clientWidth = 500;
  assert.doesNotThrow(() => resize(), 'a Tabulator internal teardown between guard and redraw is held');
  assert.equal(grid.diagnostics().resizeInternalHolds, 1, 'the hold is observable exactly once');
  table.columnManager.element = {};
  table.redraw = () => { throw Error('unrelated live redraw failure'); };
  page.doc.documentElement.clientWidth = 600;
  assert.throws(() => resize(), /unrelated live redraw failure/, 'a live error is never hidden');
  let pendingTimer = null, timerCancelled = false;
  const setTimer = page.win.setTimeout, clearTimer = page.win.clearTimeout;
  page.win.setTimeout = (fn, delay) => { pendingTimer = setTimer(fn, delay); return pendingTimer; };
  page.win.clearTimeout = id => { if (id === pendingTimer) timerCancelled = true; clearTimer(id); };
  const editor = Object.assign(new StubNode(), { matches: () => true, closest: () => null });
  table.element.append(editor); page.doc.activeElement = editor;
  page.doc.documentElement.clientWidth = 650; resize();
  page.doc.activeElement = page.doc.body;
  [...page.doc.events.focusout][0]();
  [...page.win.events.pagehide][0]();
  assert.equal(timerCancelled, true, 'page exit cancels a pending focus-out resize');
  assert.equal(page.win.events.resize.size, 0, 'the resize listener is removed on actual page exit');
  page.doc.documentElement.clientWidth = 700;
  assert.doesNotThrow(() => resize(), 'a captured callback is inert during page exit');
  grid.destroy();
});

test('resize: cancelled navigation keeps width and narrow rebuild active; bfcache return restores resize', async () => {
  const { createDilliGrid } = await import('../src/dilli-grid.js');
  const page = stubPage(); page.doc.documentElement.clientWidth = 390;
  const grid = createDilliGrid(page.doc, { ...LIFE_OPTIONS, presentation: true });
  assert.equal(await grid.mount(), true);
  await settle();
  const table = page.tables.at(-1);
  let rebuilds = 0;
  const replaceData = table.replaceData.bind(table);
  table.replaceData = rows => { rebuilds++; return replaceData(rows); };
  await grid.render({ main: [{ key: 'synthetic:1', kind: 'source', id: 'synthetic:1', values: { name: 'Live row' } }] });
  const initialRebuilds = rebuilds;
  for (const listener of page.win.events.beforeunload || []) listener({ preventDefault() {} });
  page.doc.documentElement.clientWidth = 500;
  for (const listener of page.win.events.resize || []) listener();
  assert.equal(table.redraws, 1, 'a cancelled navigation leaves width redraw working');
  page.media.matches = true;
  for (const listener of page.media.events.change || []) listener();
  await settle();
  assert.ok(rebuilds > initialRebuilds, 'a cancelled navigation leaves narrow rebuild working');
  for (const listener of page.win.events.pagehide || []) listener({ persisted: true });
  assert.equal(page.win.events.resize.size, 0, 'pagehide suspends resize while away');
  for (const listener of page.win.events.pageshow || []) listener({ persisted: true });
  page.doc.documentElement.clientWidth = 600;
  for (const listener of page.win.events.resize || []) listener();
  assert.equal(table.redraws, 2, 'returning from bfcache restores width redraw');
  grid.destroy();
});

test('lifecycle: a live host may detach and reattach while its pending render takes the latest rows', async () => {
  const { createDilliGrid } = await import('../src/dilli-grid.js');
  const page = stubPage();
  page.hold(true);
  const grid = createDilliGrid(page.doc, { ...LIFE_OPTIONS, presentation: true });
  assert.equal(await grid.mount(), true);
  const table = page.tables.at(-1);
  const pending = grid.render({ main: [{ key: 'synthetic:latest', kind: 'source', id: 'synthetic:latest', values: { name: 'Latest row' } }] });
  table.element.isConnected = false;
  page.releaseNext();
  assert.equal(await pending, true, 'detachment alone does not end the render lifetime');
  table.element.isConnected = true;
  assert.equal(table.data[0]._key, 'synthetic:latest', 'the re-shown grid has current data');
  grid.destroy();
});

test('lifecycle: destroy cancels an unfinished mount (assets or metadata pending); nothing comes back, and every listener stays removed', async () => {
  const { createDilliGrid } = await import('../src/dilli-grid.js');
  // (a) Destroy before the assets resolve, in presentation and in metadata mode.
  for (const presentation of [true, false]) {
    const page = stubPage(), assets = deferred(); let reads = 0;
    const grid = createDilliGrid(page.doc, { ...LIFE_OPTIONS, presentation, transport: () => { reads++; return Promise.resolve(LIFE_SNAPSHOT); } });
    const pending = grid.mount(assets.promise);
    grid.destroy(); assets.resolve();
    assert.equal(await pending, false, 'a destroyed mount reports not mounted');
    assert.deepEqual([grid.active(), grid.failed(), page.flag(), page.tables.length, reads], [false, false, null, 0, 0], 'presentation ' + presentation + ': no table, flag or metadata read after destroy');
    assert.deepEqual(page.listeners(), NO_LISTENERS);
  }
  // (b) Destroy during a pending metadata read; the read later succeeds or fails.
  for (const outcome of [LIFE_SNAPSHOT, { ok: false, status: 503, code: 'grid_unavailable' }, 'reject']) {
    const page = stubPage(), read = deferred(); let reads = 0;
    const grid = createDilliGrid(page.doc, { ...LIFE_OPTIONS, transport: () => { reads++; return read.promise; } });
    const pending = grid.mount(); await settle(); assert.equal(reads, 1);
    grid.destroy();
    if (outcome === 'reject') read.resolve(Promise.reject(new Error('offline'))); else read.resolve(outcome);
    assert.equal(await pending, false);
    assert.deepEqual([grid.active(), grid.failed(), page.flag(), page.tables.length], [false, false, null, 0], 'late ' + JSON.stringify(outcome) + ' changes nothing');
    assert.notEqual(grid.diagnostics().stage, 'failed', 'no late failure notice');
    assert.deepEqual(page.listeners(), NO_LISTENERS);
    for (const fn of page.win.events.focus || []) fn();
    await settle(); assert.equal(reads, 1, 'no metadata read on focus after destroy');
  }
  // (c) A live sibling and a fresh replacement stay active while a stale completion arrives;
  // (d) repeated destroy is harmless and the last live grid clears the flag.
  {
    const page = stubPage(), read = deferred();
    const sibling = createDilliGrid(page.doc, { ...LIFE_OPTIONS, transport: () => Promise.resolve(LIFE_SNAPSHOT) });
    assert.equal(await sibling.mount(), true);
    const stale = createDilliGrid(page.doc, { ...LIFE_OPTIONS, transport: () => read.promise });
    const stalePending = stale.mount(); await settle();
    stale.destroy();
    const replacement = createDilliGrid(page.doc, { ...LIFE_OPTIONS, presentation: true });
    assert.equal(await replacement.mount(), true);
    const tablesBefore = page.tables.length, listenersBefore = page.listeners();
    read.resolve(LIFE_SNAPSHOT); assert.equal(await stalePending, false);
    assert.deepEqual([sibling.active(), replacement.active(), stale.active(), page.flag(), page.tables.length], [true, true, false, 'on', tablesBefore]);
    assert.deepEqual(page.listeners(), listenersBefore, 'the stale completion adds no listener');
    stale.destroy(); sibling.destroy(); sibling.destroy();
    assert.equal(page.flag(), 'on', 'the replacement still holds the flag');
    replacement.destroy();
    assert.equal(page.flag(), null, 'the last live grid clears the flag; the stale mount never counted');
    assert.deepEqual(page.listeners(), NO_LISTENERS);
  }
  // (e) An ordinary mount and destroy removes window, document and media-query listeners.
  {
    const page = stubPage();
    const grid = createDilliGrid(page.doc, { ...LIFE_OPTIONS, transport: () => Promise.resolve(LIFE_SNAPSHOT) });
    assert.equal(await grid.mount(), true);
    assert.deepEqual(page.listeners(), { focus: 1, pointerdown: 2, keydown: 1, focusin: 1, media: 1 });
    grid.destroy();
    assert.deepEqual(page.listeners(), NO_LISTENERS);
  }
  // A destroyed instance may mount again with its own lifetime; the old completion does not touch it.
  {
    const page = stubPage(), first = deferred(); let reads = 0;
    const grid = createDilliGrid(page.doc, { ...LIFE_OPTIONS, transport: () => { reads++; return reads === 1 ? first.promise : Promise.resolve(LIFE_SNAPSHOT); } });
    const old = grid.mount(); await settle();
    grid.destroy();
    assert.equal(await grid.mount(), true, 'a new mount after destroy works');
    first.resolve(LIFE_SNAPSHOT); assert.equal(await old, false);
    assert.deepEqual([grid.active(), page.flag(), page.listeners().focus, page.listeners().media], [true, 'on', 1, 1], 'one live mount, counted once');
    grid.destroy();
    assert.deepEqual([page.flag(), page.listeners()], [null, NO_LISTENERS]);
  }
});

test('lifecycle: a reload from an ended lifetime changes nothing (success, 503 or rejection; with or without a remount); a current reload failure still shows Retry', async () => {
  const { createDilliGrid } = await import('../src/dilli-grid.js');
  const outcomes = { snapshot: LIFE_SNAPSHOT, unavailable: { ok: false, status: 503, code: 'grid_unavailable' }, rejected: 'reject' };
  for (const [name, outcome] of Object.entries(outcomes)) for (const remount of [false, true]) {
    const page = stubPage(), held = deferred(); let reads = 0;
    // Read 1 mounts, read 2 is the focus reload held open, read 3 (if any) is the remount.
    const grid = createDilliGrid(page.doc, { ...LIFE_OPTIONS, transport: () => { reads++; return reads === 2 ? held.promise : Promise.resolve(LIFE_SNAPSHOT); } });
    assert.equal(await grid.mount(), true);
    for (const fn of page.win.events.focus) fn();
    await settle(); assert.equal(reads, 2, 'the focus reload is pending');
    grid.destroy();
    if (remount) { assert.equal(await grid.mount(), true); assert.equal(grid.diagnostics().stage, 'ready'); }
    const stageBefore = grid.diagnostics().stage;
    if (outcome === 'reject') held.resolve(Promise.reject(new Error('offline'))); else held.resolve(outcome);
    await settle(); await settle();
    const d = grid.diagnostics(), label = name + (remount ? ' after a remount' : ' after destroy');
    assert.deepEqual([d.stage, d.code, page.retries()], [stageBefore, '', 0], label + ': no stale notice or Retry from the old reload');
    assert.deepEqual([grid.active(), page.flag(), reads], [remount, remount ? 'on' : null, remount ? 3 : 2], label);
    assert.equal(page.listeners().focus, remount ? 1 : 0);
    grid.destroy();
  }
  // A reload failure in the current lifetime stays visible and retryable.
  for (const outcome of [outcomes.unavailable, 'reject']) {
    const page = stubPage(), held = deferred(); let reads = 0;
    const grid = createDilliGrid(page.doc, { ...LIFE_OPTIONS, transport: () => { reads++; return reads === 2 ? held.promise : Promise.resolve(LIFE_SNAPSHOT); } });
    assert.equal(await grid.mount(), true);
    for (const fn of page.win.events.focus) fn();
    await settle();
    if (outcome === 'reject') held.resolve(Promise.reject(new Error('offline'))); else held.resolve(outcome);
    await settle(); await settle();
    assert.deepEqual([grid.diagnostics().stage, grid.diagnostics().code, page.retries()], ['stale', 'grid_unavailable', 1], 'a genuine failure shows stale with Retry');
    assert.equal(grid.active(), true);
    grid.destroy();
  }
});

test('field panel: stale, unavailable or forbidden rows cannot be edited through the narrow-screen panel; loaded rows still save', async () => {
  const { createDilliGrid } = await import('../src/dilli-grid.js');
  const def = { id: 'f-note', label: 'Note', type: 'text', scope: 'job', revision: 1 };
  const snapshot = { ...LIFE_SNAPSHOT, catalog: { revision: 1, definitions: { 'f-note': def }, order: ['f-note'] } };
  const row = { key: 'job:j1', kind: 'job', id: 'j1', label: 'Job 1', values: { name: 'Job 1' } };
  for (const kind of ['stale', 'unavailable', 'forbidden', 'loaded']) {
    const page = stubPage(); let calls = 0;
    const grid = createDilliGrid(page.doc, { ...LIFE_OPTIONS, scopes: [{ key: 'job', label: 'On each job', noun: 'job', target: r => r.kind === 'job' ? { kind: 'job', id: r.id } : null }],
      transport: () => { calls++; return Promise.resolve(calls === 1 ? snapshot : { ok: false, status: 500, code: 'synthetic' }); } });
    assert.equal(await grid.mount(), true);
    await grid.render({ main: [row] }, { kind });
    page.tables[page.tables.length - 1].events.rowClick({ target: { closest: () => null } }, { getData: () => ({ _row: row }) });
    const box = page.created.filter(n => n.tagName === 'TEXTAREA').pop();
    assert.ok(box, kind + ': the panel shows the Note field');
    const blocked = kind !== 'loaded';
    assert.equal(!!box.disabled, blocked, kind + ': the panel input is ' + (blocked ? 'disabled' : 'enabled'));
    box.value = 'Typed while ' + kind;
    for (const fn of box.events.change || []) fn();
    await settle(); await settle();
    assert.equal(calls > 1, !blocked, kind + (blocked ? ': no save request is sent' : ': the save is sent'));
    grid.destroy();
  }
});

test('unavailable rows (a Brief display projection outage): cells and a newly opened panel refuse custom edits; a later loaded render restores editing', async () => {
  const { createDilliGrid } = await import('../src/dilli-grid.js');
  const def = { id: 'f-note', label: 'Note', type: 'text', scope: 'job', revision: 1 };
  const snapshot = { ...LIFE_SNAPSHOT, catalog: { revision: 1, definitions: { 'f-note': def }, order: ['f-note'] } };
  const row = { key: 'job:j1', kind: 'job', id: 'j1', label: 'Job 1', values: { name: 'Job 1' } };
  const page = stubPage(); let calls = 0;
  const grid = createDilliGrid(page.doc, { ...LIFE_OPTIONS, scopes: [{ key: 'job', label: 'On each job', noun: 'job', target: r => r.kind === 'job' ? { kind: 'job', id: r.id } : null }],
    transport: () => { calls++; return Promise.resolve(calls === 1 ? snapshot : { ok: false, status: 500, code: 'synthetic' }); } });
  assert.equal(await grid.mount(), true);
  const columnFor = () => { const t = page.tables[page.tables.length - 1]; const all = [...(t.columnsSet || []), ...((t.opts && t.opts.columns) || [])];
    return all.find(c => c.field === 'field:f-note'); };
  const cell = { getRow: () => ({ getData: () => ({ _row: row }) }), getField: () => 'field:f-note' };
  const panelBox = () => { page.tables[page.tables.length - 1].events.rowClick({ target: { closest: () => null } }, { getData: () => ({ _row: row }) });
    return page.created.filter(n => n.tagName === 'TEXTAREA').pop(); };
  // Outage: retained rows render, but neither the cell nor a newly opened panel can save.
  await grid.render({ main: [row] }, { kind: 'unavailable' });
  assert.equal(grid.active(), true, 'the grid stays ready with its retained rows');
  assert.equal(columnFor().editable(cell), false, 'the custom-field cell is not editable');
  const box = panelBox(); assert.equal(!!box.disabled, true, 'a newly opened panel is disabled');
  box.value = 'typed during the outage'; for (const fn of box.events.change || []) fn();
  await settle(); await settle(); assert.equal(calls, 1, 'no save request during the outage');
  // Recovery: the next loaded render restores cell and panel editing.
  await grid.render({ main: [row] });
  assert.equal(columnFor().editable(cell), true, 'the cell is editable again');
  const again = panelBox(); assert.equal(!!again.disabled, false, 'a newly opened panel is enabled again');
  again.value = 'after recovery'; for (const fn of again.events.change || []) fn();
  await settle(); await settle(); assert.ok(calls > 1, 'the save is sent after recovery');
  grid.destroy();
});

test('filtering at any depth (Draws: category > item > line): matching paths stay, collapsed paths open on one mounted grid and close again on clear, a matching item keeps its whole subtree, counts are leaf lines, host rows unchanged', async () => {
  const { createDilliGrid } = await import('../src/dilli-grid.js');
  const choice = (id, scope, options) => ({ id, label: id, type: 'choice', scope, revision: 1, options: options.map(o => ({ id: o, label: o, color: 'gray' })) });
  const status = choice('f-status', 'line', ['paid', 'open']), review = choice('f-review', 'item', ['flagged']);
  const val = (kind, id, field, v) => ({ ref: { kind, id }, revision: 1, values: { [field]: v } });
  const snapshot = { ...LIFE_SNAPSHOT, catalog: { revision: 1, definitions: { 'f-status': status, 'f-review': review }, order: ['f-status', 'f-review'] },
    values: [val('line', 'l1', 'f-status', 'paid'), val('line', 'l2', 'f-status', 'open'), val('line', 'l3', 'f-status', 'open'), val('line', 'l4', 'f-status', 'open'),
      val('line', 'l5', 'f-status', 'paid'), val('item', 'i1', 'f-review', 'flagged')] };
  const line = id => ({ key: 'line:' + id, kind: 'line', id, values: { name: 'Line ' + id } });
  // Framing (collapsed) > Walls > [l1 paid, l2 open]; Framing > Roof > [l3 open]; Electrical > Panel > [l4 open];
  // Site > Grading (collapsed) > [l5 paid]. Walls is flagged (an item-scoped field).
  const rows = [
    { key: 'cat:c1', kind: 'category', id: 'c1', expanded: false, values: { name: 'Framing' }, children: [
      { key: 'item:i1', kind: 'item', id: 'i1', values: { name: 'Walls' }, children: [line('l1'), line('l2')] },
      { key: 'item:i2', kind: 'item', id: 'i2', values: { name: 'Roof' }, children: [line('l3')] }] },
    { key: 'cat:c2', kind: 'category', id: 'c2', values: { name: 'Electrical' }, children: [
      { key: 'item:i3', kind: 'item', id: 'i3', values: { name: 'Panel' }, children: [line('l4')] }] },
    { key: 'cat:c3', kind: 'category', id: 'c3', values: { name: 'Site' }, children: [
      { key: 'item:i4', kind: 'item', id: 'i4', expanded: false, values: { name: 'Grading' }, children: [line('l5')] }] }];
  const before = JSON.stringify(rows);
  const page = stubPage();
  const grid = createDilliGrid(page.doc, { ...LIFE_OPTIONS, rowNoun: 'lines', transport: () => Promise.resolve(snapshot), scopes: [
    { key: 'line', label: 'On each line', noun: 'line', target: r => r.kind === 'line' ? { kind: 'line', id: r.id } : null },
    { key: 'item', label: 'On each item', noun: 'item', target: r => r.kind === 'item' ? { kind: 'item', id: r.id } : null }] });
  assert.equal(await grid.mount(), true);
  await grid.render({ main: rows });
  const shown = () => { const t = page.tables[page.tables.length - 1]; const walk = list => (list || []).map(d => d._children ? [d._key, d._expanded !== false, walk(d._children)] : d._key); return walk(t.data); };
  const count = () => { const n = page.created.filter(x => 'data-grid-count' in x.attrs && x.parentNode).pop(); return n ? n.textContent : ''; };
  const setFilter = async value => { const f = page.created.filter(x => 'data-grid-filter' in x.attrs).pop(); f.value = value; for (const fn of f.events.change || []) fn(); await settle(); await settle(); };
  const full = [['cat:c1', false, [['item:i1', true, ['line:l1', 'line:l2']], ['item:i2', true, ['line:l3']]]], ['cat:c2', true, [['item:i3', true, ['line:l4']]]],
    ['cat:c3', true, [['item:i4', false, ['line:l5']]]]];
  assert.deepEqual(shown(), full, 'unfiltered: the host tree with its own expansion flags');
  // A line-scoped match two levels down keeps its path; collapsed path rows open on the filtered copy.
  await setFilter('field:f-status=paid');
  assert.deepEqual(shown(), [['cat:c1', true, [['item:i1', true, ['line:l1']]]], ['cat:c3', true, [['item:i4', true, ['line:l5']]]]]);
  assert.equal(count(), 'Showing 2 of 5 lines');
  // A matching intermediate item keeps its whole subtree, including lines that do not match any filter.
  await setFilter('field:f-review=flagged');
  assert.deepEqual(shown(), [['cat:c1', true, [['item:i1', true, ['line:l1', 'line:l2']]]]]);
  assert.equal(count(), 'Showing 2 of 5 lines');
  // Clearing the filter on the same mounted grid returns the original branches and expansion flags.
  await setFilter('');
  assert.deepEqual(shown(), full, 'cleared: original branches and collapsed flags return');
  assert.equal(JSON.stringify(rows), before, 'the host row objects are never changed');
  grid.destroy();
});

test('filtering at any depth keeps scope and conflict rules: a merged-scope conflict matches only the conflict filter, never a value; rows without that identity never match on their own', async () => {
  const { createDilliGrid } = await import('../src/dilli-grid.js');
  const tier = { id: 'f-tier', label: 'Tier', type: 'choice', scope: 'person', revision: 1, options: [{ id: 'gold', label: 'Gold', color: 'yellow' }] };
  const snapshot = { ...LIFE_SNAPSHOT, catalog: { revision: 1, definitions: { 'f-tier': tier }, order: ['f-tier'] }, values: [
    { ref: { kind: 'person', id: 'p1' }, revision: 1, values: { 'f-tier': 'gold' }, fields: { 'f-tier': { state: 'conflict' } }, members: [] },
    { ref: { kind: 'person', id: 'p2' }, revision: 1, values: { 'f-tier': 'gold' }, fields: { 'f-tier': { state: 'value' } }, members: [] }] };
  const task = id => ({ key: 'task:' + id, kind: 'task', id, values: { name: 'Task ' + id } });
  const rows = [{ key: 'co:a', kind: 'company', id: 'a', expanded: false, values: { name: 'Acme' }, children: [
    { key: 'person:p1', kind: 'person', id: 'p1', values: { name: 'Pat' }, children: [task('t1'), task('t2')] },
    { key: 'person:p2', kind: 'person', id: 'p2', values: { name: 'Sam' }, children: [task('t3')] },
    { key: 'person:p3', kind: 'person', id: 'p3', values: { name: 'Lee' }, children: [task('t4')] }] }];
  const before = JSON.stringify(rows);
  const page = stubPage();
  const grid = createDilliGrid(page.doc, { ...LIFE_OPTIONS, rowNoun: 'tasks', transport: () => Promise.resolve(snapshot),
    scopes: [{ key: 'person', label: 'On each person', noun: 'person', merged: true, target: r => r.kind === 'person' ? { kind: 'person', id: r.id } : null }] });
  assert.equal(await grid.mount(), true);
  await grid.render({ main: rows });
  const shown = () => { const walk = list => (list || []).map(d => d._children ? [d._key, d._expanded !== false, walk(d._children)] : d._key); return walk(page.tables[page.tables.length - 1].data); };
  const filter = () => page.created.filter(x => 'data-grid-filter' in x.attrs).pop();
  const setFilter = async value => { const f = filter(); f.value = value; for (const fn of f.events.change || []) fn(); await settle(); await settle(); };
  assert.ok(filter().childNodes.some(o => o.value === 'field:f-tier=__conflict__'), 'a merged field offers the conflict filter');
  await setFilter('field:f-tier=__conflict__');
  assert.deepEqual(shown(), [['co:a', true, [['person:p1', true, ['task:t1', 'task:t2']]]]], 'only the conflicted person, with its whole subtree');
  await setFilter('field:f-tier=gold');
  assert.deepEqual(shown(), [['co:a', true, [['person:p2', true, ['task:t3']]]]], 'a value never matches a conflicted person');
  await setFilter('');
  assert.equal(shown()[0][1], false, 'the company is collapsed again');
  assert.equal(JSON.stringify(rows), before);
  grid.destroy();
});

test('keyboard sorting: sortable, non-action headers are tab stops; Enter and Space run the header sort action once and keep focus; Brief is unchanged', async () => {
  const { createDilliGrid } = await import('../src/dilli-grid.js');
  const columns = [
    { key: 'name', title: 'Name', type: 'text', binding: { mode: 'source', summary: 'Name' } },
    { key: 'amount', title: 'Amount', type: 'cents', binding: { mode: 'source', summary: 'Amount' } },
    { key: 'locked', title: 'Locked', type: 'text', sortable: false, binding: { mode: 'source', summary: 'Not sortable' } },
    { key: 'open', title: 'Open', type: 'text', binding: { mode: 'action', summary: 'Opens the record' } }];
  const page = stubPage();
  const grid = createDilliGrid(page.doc, { ...LIFE_OPTIONS, columns, transport: () => Promise.resolve(LIFE_SNAPSHOT) });
  assert.equal(await grid.mount(), true);
  await grid.render({ main: [{ key: 'r:1', kind: 'row', id: '1', values: { name: 'A', amount: 100 } }] });
  await settle();
  const table = page.tables[page.tables.length - 1], header = field => table.getColumns().find(c => c.getField() === field).getElement();
  assert.deepEqual(['_b_name', '_b_amount', '_b_locked', '_b_open'].map(f => header(f).getAttribute('tabindex')), ['0', '0', null, null],
    'only sortable, non-action headers are tab stops');
  const press = (field, key) => { let prevented = false; const e = { key, target: header(field), preventDefault() { prevented = true; } };
    for (const fn of table.element.events.keydown || []) fn(e); return prevented; };
  assert.equal(press('_b_amount', 'Enter'), true); assert.equal(header('_b_amount').clicks, 1, 'Enter runs the header sort action once');
  assert.equal(press('_b_amount', ' '), true); assert.equal(header('_b_amount').clicks, 2, 'Space runs it again (the next direction)');
  assert.equal(press('_b_amount', 'a'), false); assert.equal(header('_b_amount').clicks, 2, 'other keys do nothing');
  assert.equal(press('_b_locked', 'Enter'), false); assert.equal(header('_b_locked').clicks, 0, 'an unsortable header never sorts');
  assert.equal(press('_b_open', 'Enter'), false); assert.equal(header('_b_open').clicks, 0, 'an action header never sorts');
  await new Promise(r => setTimeout(r, 5));
  assert.equal(page.doc.activeElement, header('_b_amount'), 'focus stays on the sorted header');
  const tick = () => new Promise(r => setTimeout(r, 5));
  // A deliberate move before the deferred restore wins: focus is never pulled back.
  const elsewhere = Object.assign(new StubNode(), { isConnected: true });
  page.doc.activeElement = page.doc.body; press('_b_amount', 'Enter'); page.doc.activeElement = elsewhere; await tick();
  assert.equal(page.doc.activeElement, elsewhere, 'focus moved elsewhere stays there');
  // A header no longer in the page is never focused.
  page.doc.activeElement = page.doc.body; header('_b_amount').isConnected = false; press('_b_amount', 'Enter'); await tick();
  assert.equal(page.doc.activeElement, page.doc.body, 'a disconnected header is not focused');
  header('_b_amount').isConnected = true;
  // Destroy before the deferred restore: nothing is focused.
  page.doc.activeElement = page.doc.body; press('_b_amount', 'Enter'); grid.destroy(); await tick();
  assert.equal(page.doc.activeElement, page.doc.body, 'a destroyed mount restores nothing');
  // Destroy and remount before it: the old callback touches neither the old header nor the new mount.
  assert.equal(await grid.mount(), true); await grid.render({ main: [{ key: 'r:1', kind: 'row', id: '1', values: { name: 'A', amount: 100 } }] }); await settle();
  const fresh = page.tables[page.tables.length - 1]; assert.notEqual(fresh, table);
  const freshHeader = fresh.getColumns().find(c => c.getField() === '_b_amount').getElement();
  page.doc.activeElement = page.doc.body; for (const fn of fresh.element.events.keydown || []) fn({ key: 'Enter', target: freshHeader, preventDefault() {} });
  assert.equal(freshHeader.clicks, 1, 'the fresh header sorted'); grid.destroy(); assert.equal(await grid.mount(), true); await tick();
  assert.equal(page.doc.activeElement, page.doc.body, 'a remount is not focused by an earlier mount');
  assert.notEqual(page.doc.activeElement, freshHeader);
  grid.destroy();
  // Brief (legacy) keeps its headers as they are.
  const brief = stubPage();
  const legacy = createDilliGrid(brief.doc, { columns: LEGACY_COLUMNS, transport: () => Promise.resolve({ ...LIFE_SNAPSHOT, ownerScope: '0'.repeat(32), resumeCapability: 1, catalog: { revision: 0, definitions: {}, order: [] } }) });
  assert.equal(await legacy.mount(), true); await legacy.render({ current: [], waiting: [] }); await settle();
  for (const t of brief.tables) for (const c of t.getColumns()) assert.equal(c.getElement().getAttribute('tabindex'), null, 'Brief headers unchanged');
  legacy.destroy();
});

test('grouping by a custom field (Draws, items, merged people): each top row is labeled from its own scoped identity, else the first applicable identity on each branch; Conflict, genuine Unset and Mixed kept; built-in grouping unchanged', async () => {
  const { createDilliGrid } = await import('../src/dilli-grid.js');
  const choice = (id, scope, options, extra) => ({ id, label: id, type: 'choice', scope, revision: 1, options: options.map(o => ({ id: o, label: o[0].toUpperCase() + o.slice(1), color: 'gray' })), ...extra });
  const defs = { 'f-status': choice('f-status', 'line', ['paid', 'open']), 'f-review': choice('f-review', 'item', ['flagged']), 'f-tier': choice('f-tier', 'person', ['gold']) };
  const v = (kind, id, field, value, extra) => ({ ref: { kind, id }, revision: 1, values: value === undefined ? {} : { [field]: value }, ...extra });
  const snapshot = { ...LIFE_SNAPSHOT, catalog: { revision: 1, definitions: defs, order: Object.keys(defs) }, values: [
    v('line', 'l1', 'f-status', 'paid'), v('line', 'l2', 'f-status', 'open'), v('line', 'l3', 'f-status', 'open'), v('line', 'l4', 'f-status', 'open'), v('line', 'l5', 'f-status', 'paid'),
    v('item', 'i1', 'f-review', 'flagged'),
    v('person', 'p1', 'f-tier', 'gold', { fields: { 'f-tier': { state: 'conflict' } }, members: [] }),
    v('person', 'p2', 'f-tier', 'gold', { fields: { 'f-tier': { state: 'value' } }, members: [] }),
    v('person', 'p3', 'f-tier', undefined, { fields: {}, members: [] })] };
  const line = id => ({ key: 'line:' + id, kind: 'line', id, values: { name: 'Line ' + id } });
  const task = id => ({ key: 'task:' + id, kind: 'task', id, values: { name: 'Task ' + id } });
  const rows = [
    { key: 'cat:c1', kind: 'category', id: 'c1', values: { name: 'Framing', trade: 'carpentry' }, children: [
      { key: 'item:i1', kind: 'item', id: 'i1', values: { name: 'Walls', trade: 'carpentry' }, children: [line('l1'), line('l2')] },
      { key: 'item:i2', kind: 'item', id: 'i2', values: { name: 'Roof', trade: 'roofing' }, children: [line('l3')] }] },
    { key: 'cat:c2', kind: 'category', id: 'c2', values: { name: 'Electrical', trade: 'electrical' }, children: [{ key: 'item:i3', kind: 'item', id: 'i3', values: { name: 'Panel', trade: 'electrical' }, children: [line('l4')] }] },
    { key: 'cat:c3', kind: 'category', id: 'c3', values: { name: 'Site', trade: 'site' }, children: [{ key: 'item:i4', kind: 'item', id: 'i4', values: { name: 'Grading', trade: 'site' }, children: [line('l5')] }] },
    // A company (no identity) over people (merged identity) over tasks (no person identity of their own here).
    { key: 'co:a', kind: 'company', id: 'a', values: { name: 'Acme', trade: 'gc' }, children: [
      { key: 'person:p1', kind: 'person', id: 'p1', values: { name: 'Pat' }, children: [task('t1')] },
      { key: 'person:p2', kind: 'person', id: 'p2', values: { name: 'Sam' }, children: [task('t2')] }] },
    { key: 'co:b', kind: 'company', id: 'b', values: { name: 'Bolt', trade: 'gc' }, children: [{ key: 'person:p1b', kind: 'person', id: 'p1', values: { name: 'Pat' }, children: [] }] },
    // Top-level people: their own identity decides, whatever their children hold.
    { key: 'person:p2top', kind: 'person', id: 'p2', values: { name: 'Sam' }, children: [task('t3')] },
    { key: 'person:p3top', kind: 'person', id: 'p3', values: { name: 'Lee' }, children: [task('t4')] }];
  const before = JSON.stringify(rows);
  const page = stubPage();
  const grid = createDilliGrid(page.doc, { ...LIFE_OPTIONS, rowNoun: 'rows', transport: () => Promise.resolve(snapshot), groups: [{ key: 'trade', label: 'trade', empty: 'No trade' }], scopes: [
    { key: 'line', label: 'On each line', noun: 'line', target: r => r.kind === 'line' ? { kind: 'line', id: r.id } : null },
    { key: 'item', label: 'On each item', noun: 'item', target: r => r.kind === 'item' ? { kind: 'item', id: r.id } : null },
    { key: 'person', label: 'On each person', noun: 'person', merged: true, target: r => r.kind === 'person' ? { kind: 'person', id: r.id } : null }] });
  assert.equal(await grid.mount(), true);
  await grid.render({ main: rows });
  const pick = (attr, value) => { const n = page.created.filter(x => attr in x.attrs).pop(); n.value = value; for (const fn of n.events.change || []) fn(); };
  const labels = async (group, filter) => {
    pick('data-grid-filter', filter || ''); pick('data-grid-group', group); await settle(); await settle();
    const t = page.tables[page.tables.length - 1];
    return Object.fromEntries((t.data || []).map(d => [d._key, t.groupBy(d)]));
  };
  // Lines: a category takes its lines' values through items that have no line identity.
  const status = await labels('field:f-status');
  assert.deepEqual([status['cat:c1'], status['cat:c2'], status['cat:c3']], ['Mixed', 'Open', 'Paid']);
  assert.equal(status['co:a'], 'Unset', 'nothing on that branch carries a line identity');
  // Items: a category takes its items' values; an item without a value is a genuine Unset.
  const review = await labels('field:f-review');
  assert.deepEqual([review['cat:c1'], review['cat:c2'], review['cat:c3']], ['Mixed', 'Unset', 'Unset']);
  // Merged people: a company takes its people (structural company adds no Unset); a conflict stays Conflict and never
  // reads as its stored value; a top-level person uses its own identity, not its children.
  const tier = await labels('field:f-tier');
  assert.deepEqual([tier['co:a'], tier['co:b'], tier['person:p2top'], tier['person:p3top']], ['Mixed', 'Conflict', 'Gold', 'Unset']);
  // On the filtered tree: only the matching branch remains, so Framing is Paid, not Mixed.
  const filtered = await labels('field:f-status', 'field:f-status=paid');
  assert.deepEqual(filtered, { 'cat:c1': 'Paid', 'cat:c3': 'Paid' });
  // Built-in grouping is unchanged: a top row's direct children decide (Framing mixes carpentry and roofing).
  const trade = await labels('trade');
  assert.deepEqual([trade['cat:c1'], trade['cat:c2'], trade['co:a'], trade['person:p2top']], ['Mixed', 'electrical', 'No trade', 'No trade']);
  assert.equal(JSON.stringify(rows), before, 'grouping never changes the host rows');
  grid.destroy();
});

test('resize (phone keyboard): non-Brief grids ignore height-only viewport changes, redraw on width changes, wait while text entry has focus, and clean up; Brief keeps Tabulator autoResize', async () => {
  const { createDilliGrid } = await import('../src/dilli-grid.js');
  const tick = () => new Promise(r => setTimeout(r, 5));
  const row = { key: 'r:1', kind: 'row', id: '1', values: { name: 'A' } };
  const page = stubPage(); page.doc.documentElement.clientWidth = 390;
  const resize = width => { if (width) page.doc.documentElement.clientWidth = width; for (const fn of [...(page.win.events.resize || [])]) fn({}); };
  const focusOut = () => { for (const fn of [...(page.doc.events.focusout || [])]) fn({}); };
  const mountOne = async () => { const g = createDilliGrid(page.doc, { ...LIFE_OPTIONS, transport: () => Promise.resolve(LIFE_SNAPSHOT) }); assert.equal(await g.mount(), true); await g.render({ main: [row] }); await settle(); return g; };
  const grid = await mountOne(), table = page.tables[page.tables.length - 1];
  assert.equal(table.opts.autoResize, false, 'Tabulator autoResize is off for a non-Brief host');
  // Height-only change (the keyboard opening or closing): no redraw, so nothing is detached or blurred.
  resize(); resize(); assert.equal(table.redraws || 0, 0, 'height-only resizes do not redraw');
  // A width change (rotation, window width) still redraws the layout.
  resize(844); assert.equal(table.redraws, 1, 'a width change redraws');
  // While text entry inside the grid has focus, a width change waits; the control keeps focus.
  const box = Object.assign(new StubNode(), { matches: s => /textarea/.test(s), closest: () => null });
  table.element.append(box); page.doc.activeElement = box;
  resize(390); assert.equal(table.redraws, 1, 'no redraw while typing'); assert.equal(page.doc.activeElement, box);
  resize(); assert.equal(table.redraws, 1);
  // Once focus leaves the text entry, the pending width redraw runs once.
  page.doc.activeElement = page.doc.body; focusOut(); await tick();
  assert.equal(table.redraws, 2, 'the deferred width redraw runs after focus leaves');
  focusOut(); await tick(); assert.equal(table.redraws, 2, 'only once');
  // A checkbox or button in a cell does not hold the redraw.
  const check = Object.assign(new StubNode(), { matches: () => false, closest: () => null }); table.element.append(check); page.doc.activeElement = check;
  resize(600); assert.equal(table.redraws, 3);
  // Crossing the narrow-screen breakpoint while typing: the column rebuild waits, then runs once.
  page.doc.activeElement = box; const cols = table.setColumnsCalls || 0;
  page.media.matches = true; for (const fn of [...(page.media.events.change || [])]) fn({ matches: true }); await tick();
  assert.equal(table.setColumnsCalls || 0, cols, 'no column rebuild while typing');
  page.doc.activeElement = page.doc.body; focusOut(); await tick();
  assert.equal(table.setColumnsCalls, cols + 1, 'the narrow rebuild runs once focus leaves');
  page.media.matches = false; for (const fn of [...(page.media.events.change || [])]) fn({ matches: false }); await tick();
  assert.equal(table.setColumnsCalls, cols + 2, 'without typing, the breakpoint rebuilds at once');
  // Two grids on a page: each redraws on width only; destroying one removes only its listeners.
  page.doc.activeElement = page.doc.body;
  const second = await mountOne(), other = page.tables[page.tables.length - 1];
  resize(); assert.deepEqual([table.redraws, other.redraws || 0], [3, 0]);
  resize(700); assert.deepEqual([table.redraws, other.redraws], [4, 1]);
  const before = (page.win.events.resize || new Set()).size;
  second.destroy();
  assert.equal((page.win.events.resize || new Set()).size, before - 1, 'destroy removes its resize listener');
  // A pending width redraw never runs after destroy, and stale handlers are gone.
  page.doc.activeElement = box; resize(800); assert.equal(table.redraws, 4);
  grid.destroy(); page.doc.activeElement = page.doc.body; focusOut(); resize(900); await tick();
  assert.equal(table.redraws, 4, 'nothing redraws after destroy');
  assert.deepEqual([(page.win.events.resize || new Set()).size, (page.doc.events.focusout || new Set()).size], [0, 0], 'no resize or focusout listener remains');
  // Remount gets its own width baseline and listeners.
  page.doc.documentElement.clientWidth = 390;
  assert.equal(await grid.mount(), true); await grid.render({ main: [row] }); await settle();
  const again = page.tables[page.tables.length - 1];
  resize(); assert.equal(again.redraws || 0, 0); resize(844); assert.equal(again.redraws, 1);
  grid.destroy();
  // Brief (legacy) keeps Tabulator's own autoResize and gets no core resize listener.
  const brief = stubPage();
  const legacy = createDilliGrid(brief.doc, { columns: LEGACY_COLUMNS, transport: () => Promise.resolve({ ...LIFE_SNAPSHOT, ownerScope: '0'.repeat(32), resumeCapability: 1, catalog: { revision: 0, definitions: {}, order: [] } }) });
  assert.equal(await legacy.mount(), true); await legacy.render({ current: [], waiting: [] }); await settle();
  for (const t of brief.tables) assert.equal(t.opts.autoResize, undefined, 'Brief tables keep the Tabulator default');
  assert.equal((brief.win.events.resize || new Set()).size, 0, 'no core resize listener for Brief');
  legacy.destroy();
});

test('Home, End, PageUp and PageDown in a cell text box stay with the text box (Tabulator scroll keys are kept for cells); Brief unchanged', async () => {
  const { createDilliGrid } = await import('../src/dilli-grid.js');
  const page = stubPage();
  const grid = createDilliGrid(page.doc, { ...LIFE_OPTIONS, transport: () => Promise.resolve(LIFE_SNAPSHOT) });
  assert.equal(await grid.mount(), true); await grid.render({ main: [{ key: 'r:1', kind: 'row', id: '1', values: { name: 'A' } }] }); await settle();
  const holder = page.tables[page.tables.length - 1].holder;
  const press = (key, target) => { let stopped = false, prevented = false; const e = { key, target, currentTarget: holder, stopPropagation() { stopped = true; }, preventDefault() { prevented = true; } };
    for (const fn of holder.events.keydown || []) fn(e); return [stopped, prevented]; };
  const box = { matches: s => /textarea/.test(s), closest: () => null };
  const cell = { matches: () => false, closest: () => null };
  for (const key of ['Home', 'End', 'PageUp', 'PageDown']) {
    assert.deepEqual(press(key, box), [true, false], key + ' in a text box stops at the grid and keeps its default (caret)');
    assert.deepEqual(press(key, cell), [false, false], key + ' on a cell still reaches Tabulator');
  }
  // Typed characters never reach Tabulator's keybindings, which read a one-character key as its char code:
  // ! " # $ are 33-36, the same codes as PageUp, PageDown, End and Home, so they would be swallowed.
  for (const key of ['!', '"', '#', '$', '%', '&', 'a']) assert.deepEqual(press(key, box), [true, false], 'typed ' + key + ' stays with the text box');
  for (const key of ['!', '#', 'a']) assert.deepEqual(press(key, cell), [false, false], key + ' on a cell still reaches Tabulator');
  for (const key of ['ArrowLeft', 'Enter', 'Tab']) assert.deepEqual(press(key, box), [false, false], key + ' still reaches Tabulator');
  grid.destroy();
  const brief = stubPage();
  const legacy = createDilliGrid(brief.doc, { columns: LEGACY_COLUMNS, transport: () => Promise.resolve({ ...LIFE_SNAPSHOT, ownerScope: '0'.repeat(32), resumeCapability: 1, catalog: { revision: 0, definitions: {}, order: [] } }) });
  assert.equal(await legacy.mount(), true); await legacy.render({ current: [], waiting: [] }); await settle();
  for (const t of brief.tables) assert.equal((t.holder.events.keydown || new Set()).size, 0, 'Brief tables get no key guard');
  legacy.destroy();
});

test('caret-key guard lifecycle and nested editables: attaches only for the live mount and its current table, is removed on destroy, never attaches late after destroy or remount; nested editable content within the table counts, contenteditable=false and editing hosts outside the table do not', async () => {
  const { createDilliGrid } = await import('../src/dilli-grid.js');
  const page = stubPage();
  const grid = createDilliGrid(page.doc, { ...LIFE_OPTIONS, transport: () => Promise.resolve(LIFE_SNAPSHOT) });
  const keyListeners = t => (t.holder.events.keydown || new Set()).size;
  // Normal: one listener on this table's body; destroy removes it explicitly.
  assert.equal(await grid.mount(), true); await settle();
  const first = page.tables[page.tables.length - 1];
  assert.equal(keyListeners(first), 1); grid.destroy(); assert.equal(keyListeners(first), 0, 'destroy removes the listener');
  // Destroy before the table is built: the late readiness attaches nothing.
  page.hold(true);
  assert.equal(await grid.mount(), true); const early = page.tables[page.tables.length - 1];
  grid.destroy(); page.releaseNext(); await settle();
  assert.equal(keyListeners(early), 0, 'no listener after destroy-before-ready');
  // An old readiness arriving after a remount attaches to neither table; the new one attaches once.
  assert.equal(await grid.mount(), true); const old = page.tables[page.tables.length - 1];
  grid.destroy();
  assert.equal(await grid.mount(), true); const fresh = page.tables[page.tables.length - 1];
  page.releaseNext(); await settle();
  assert.deepEqual([keyListeners(old), keyListeners(fresh)], [0, 0], 'the old readiness attaches nothing');
  page.releaseNext(); await settle();
  assert.equal(keyListeners(fresh), 1, 'the current mount attaches once');
  page.hold(false);
  // Nested editable content: a descendant inheriting contenteditable inside the table counts.
  const holder = fresh.holder;
  const press = (key, target) => { let stopped = false; const e = { key, target, currentTarget: holder, stopPropagation() { stopped = true; }, preventDefault() {} };
    for (const fn of holder.events.keydown || []) fn(e); return stopped; };
  const node = (editable, parent) => { const n = Object.assign(new StubNode(), { isContentEditable: editable, matches: () => false, closest: () => null, parentElement: parent || null }); if (parent) parent.append(n); return n; };
  const cell = node(false, holder); cell.parentElement = holder; holder.parentElement = null; holder.isContentEditable = false;
  const editingHost = node(true, cell);
  const nested = node(true, editingHost), deeper = node(true, nested);
  assert.equal(press('End', nested), true, 'a nested editable descendant keeps End');
  assert.equal(press('Home', deeper), true, 'a deeper editable descendant keeps Home');
  const locked = node(false, editingHost);
  assert.equal(press('End', locked), false, 'contenteditable=false inside an editable host still reaches Tabulator');
  assert.equal(press('End', cell), false, 'an ordinary cell still reaches Tabulator');
  // An editing host outside the table (for example a page-wide editable region) does not count.
  const pageHost = Object.assign(new StubNode(), { isContentEditable: true, parentElement: null });
  holder.parentElement = pageHost; holder.isContentEditable = true; cell.isContentEditable = true;
  const inherited = node(true, cell);
  assert.equal(press('End', inherited), false, 'editability inherited from outside the table does not count');
  holder.parentElement = null; holder.isContentEditable = false; cell.isContentEditable = false;
  grid.destroy(); assert.equal(keyListeners(fresh), 0);
});

test('resize waits for every in-table text entry: nested editable descendants and contenteditable=""/plaintext-only hosts; not for contenteditable=false or editing hosts outside the table', async () => {
  const { createDilliGrid } = await import('../src/dilli-grid.js');
  const tick = () => new Promise(r => setTimeout(r, 5));
  const page = stubPage(); page.doc.documentElement.clientWidth = 390;
  const grid = createDilliGrid(page.doc, { ...LIFE_OPTIONS, transport: () => Promise.resolve(LIFE_SNAPSHOT) });
  assert.equal(await grid.mount(), true); await grid.render({ main: [{ key: 'r:1', kind: 'row', id: '1', values: { name: 'A' } }] }); await settle();
  const table = page.tables[page.tables.length - 1], el = table.element;
  const resize = w => { page.doc.documentElement.clientWidth = w; for (const fn of [...(page.win.events.resize || [])]) fn({}); };
  const breakpoint = m => { page.media.matches = m; for (const fn of [...(page.media.events.change || [])]) fn({ matches: m }); };
  const focusOut = () => { for (const fn of [...(page.doc.events.focusout || [])]) fn({}); };
  const node = (editable, parent) => { const n = Object.assign(new StubNode(), { isContentEditable: editable, matches: () => false, closest: () => null, parentElement: parent }); parent.append(n); return n; };
  el.isContentEditable = false; el.parentElement = null;
  const cell = node(false, el);
  const richHost = node(true, cell), nested = node(true, richHost);
  const plainHost = node(true, cell); // contenteditable="plaintext-only" or "": editable, but not [contenteditable="true"]
  const locked = node(false, richHost); // contenteditable="false" inside the rich host
  let width = 390;
  for (const [name, target] of [['nested descendant', nested], ['plaintext-only host', plainHost]]) {
    page.doc.activeElement = target; const redraws = table.redraws || 0, cols = table.setColumnsCalls || 0;
    width += 10; resize(width); breakpoint(!page.media.matches); await tick();
    assert.deepEqual([table.redraws || 0, table.setColumnsCalls || 0], [redraws, cols], name + ': no redraw or rebuild while typing');
    page.doc.activeElement = page.doc.body; focusOut(); await tick();
    assert.equal(table.setColumnsCalls || 0, cols + 1, name + ': the deferred rebuild runs once focus leaves');
  }
  // contenteditable=false inside an editable host is not text entry: a width change redraws at once.
  page.doc.activeElement = locked; let before = table.redraws || 0; width += 10; resize(width);
  assert.equal(table.redraws, before + 1, 'contenteditable=false does not hold the redraw');
  // Editability inherited from an editing host outside the table does not hold it either.
  const outside = Object.assign(new StubNode(), { isContentEditable: true, parentElement: null });
  el.parentElement = outside; el.isContentEditable = true; cell.isContentEditable = true;
  const inherited = node(true, cell);
  page.doc.activeElement = inherited; before = table.redraws || 0; width += 10; resize(width);
  assert.equal(table.redraws, before + 1, 'an editing host outside the table does not hold the redraw');
  el.parentElement = null; el.isContentEditable = false; cell.isContentEditable = false; page.doc.activeElement = page.doc.body;
  grid.destroy();
});

test('export payload: exact files and hashes, a working browser global, server modules that import only each other', () => {
  const built = buildDilliGridPayload();
  assert.deepEqual(Object.keys(built.files).sort(), ['LICENSE-tabulator', 'dilli-grid-styles.js', 'dilli-grid.browser.js', 'dilli-grid.css', 'dilli-grid.js', 'grid-contract.js', 'grid-fields.js', 'tabulator.min.css', 'tabulator.min.js']);
  for (const text of Object.values(built.files)) assert.ok(!text.includes('\r'), 'payload is LF only');
  const sandbox = { window: {} };
  vm.runInNewContext(built.files['dilli-grid.browser.js'], sandbox);
  assert.equal(typeof sandbox.window.DilliGrid.create, 'function');
  assert.equal(sandbox.window.DilliGrid.version, built.version);
  assert.ok(sandbox.window.DilliGrid.css.includes('data-dilli-grid'));
  const quotedString = /"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'/g;
  const withoutComments = source => source.replace(
    /"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|\/\*[\s\S]*?\*\/|(?<!\\)\/\/[^\n]*/g,
    token => token.startsWith('/') ? ' ' : token);
  const withoutStrings = source => source.replace(quotedString, token => ' '.repeat(token.length));
  for (const name of ['grid-contract.js', 'grid-fields.js']) {
    const source = withoutComments(built.files[name]);
    const code = withoutStrings(source);
    // Only named static imports are used. Account for every import keyword,
    // including those followed by a comment or a dynamic expression.
    const imports = [...code.matchAll(/\bimport\b/g)].map(({ index }) =>
      /^import\s+\{[\w\s,]+\}\s+from\s+(['"])([^'"\\]+)\1\s*;/.exec(source.slice(index))?.[2]);
    assert.deepEqual(imports, name === 'grid-contract.js' ? ['./grid-fields.js'] : [], name + ' imports only package modules');
    assert.doesNotMatch(code, /\brequire\b|\bexport\s*[*{]/, name + ' uses named imports and local export declarations');
  }
  // The storage adapter has a fixed query set. Check each complete prepare
  // argument, including its closing parenthesis, and the bindings it uses.
  const source = withoutComments(built.files['grid-contract.js']);
  const code = withoutStrings(source);
  assert.doesNotMatch(code, /\x60/, 'server SQL uses quoted strings instead of templates');
  const preparationForms = [
    `"SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM " + DOCS + " WHERE " + where + " AND document_key=?) THEN 1 ELSE json('grid_guard_changed') END"`,
    `"SELECT CASE WHEN EXISTS(SELECT 1 FROM " + DOCS + " WHERE " + where + " AND document_key=? AND value_json=?) THEN 1 ELSE json('grid_guard_changed') END"`,
    `"SELECT name FROM sqlite_master WHERE type='table' AND name IN (?,?)"`,
    `'SELECT value_json FROM ' + DOCS + ' WHERE ' + where + ' AND document_key=?'`,
    `'SELECT document_key AS key,value_json FROM ' + DOCS + ' WHERE ' + where + ' AND document_key IN (' + group.map(() => '?').join(',') + ')'`,
    `'SELECT document_key AS key,value_json FROM ' + DOCS + ' WHERE ' + where + ' AND document_key>? AND document_key<? ORDER BY document_key LIMIT ?'`,
    `'SELECT COALESCE(MAX(sequence),0) AS w FROM ' + AUDIT + ' WHERE ' + where`,
    `'SELECT sequence,source,receipt_json FROM ' + AUDIT + ' WHERE ' + where + ' AND request_id=?'`,
    `'SELECT sequence,source,receipt_json,recorded_at FROM ' + AUDIT + ' WHERE ' + where + (before ? ' AND sequence<?' : '') + ' ORDER BY sequence DESC LIMIT ?'`,
    `'UPDATE ' + DOCS + ' SET value_json=?,updated_at=? WHERE ' + where + ' AND document_key=? AND value_json=?'`,
    `'INSERT INTO ' + DOCS + ' (owner_scope,table_id,document_key,value_json,updated_at) SELECT ?,?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM ' + DOCS + ' WHERE ' + where + ' AND document_key=?)'`,
    `'INSERT INTO ' + AUDIT + " (owner_scope,table_id,request_id,source,receipt_json,recorded_at) VALUES (?,?,?,'write',?,?)"`
  ].map(argument => 'db.prepare(' + argument + ')');
  const dbForms = [
    `db, { scope, table }) {
  const DOCS = 'dilli_grid_documents', AUDIT = 'dilli_grid_mutations';
  const where = 'owner_scope=? AND table_id=?';`,
    'db.batch([',
    ...preparationForms
  ];
  const observed = [...code.matchAll(/\b(?:db(?:\.prepare)?|prepare)\b/g)].map(({ index }) =>
    dbForms.find(form => source.startsWith(form, index)));
  assert.ok(observed.every(Boolean), 'server SQL uses reviewed complete preparation forms');
  assert.deepEqual(observed.sort(), dbForms.sort(), 'server SQL prepares the reviewed statement set');
  const tableOperands = /\b(?:DOCS|AUDIT|where)\b/g;
  const reviewedCode = withoutStrings(dbForms.join('\n')) + '\n.bind(DOCS, AUDIT)';
  assert.deepEqual(code.match(tableOperands)?.sort(), reviewedCode.match(tableOperands).sort(),
    'server SQL table bindings are used only in their reviewed forms');

  // Check complete DDL too, including the index target and both trigger bodies.
  assert.deepEqual(DILLI_GRID_SCHEMA_SQL, [
    `CREATE TABLE dilli_grid_documents (
  owner_scope TEXT NOT NULL CHECK(length(owner_scope)=32),
  table_id TEXT NOT NULL CHECK(length(table_id) BETWEEN 2 AND 64),
  document_key TEXT NOT NULL CHECK(length(document_key) BETWEEN 1 AND 200),
  value_json TEXT NOT NULL CHECK(json_valid(value_json)),
  updated_at TEXT NOT NULL,
  PRIMARY KEY(owner_scope,table_id,document_key)
)`,
    `CREATE TABLE dilli_grid_mutations (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_scope TEXT NOT NULL CHECK(length(owner_scope)=32),
  table_id TEXT NOT NULL CHECK(length(table_id) BETWEEN 2 AND 64),
  request_id TEXT NOT NULL CHECK(length(request_id) BETWEEN 8 AND 100),
  source TEXT NOT NULL CHECK(source IN ('write')),
  receipt_json TEXT NOT NULL CHECK(json_valid(receipt_json)),
  recorded_at TEXT NOT NULL,
  UNIQUE(owner_scope,table_id,request_id)
)`,
    'CREATE INDEX dilli_grid_mutations_owner_sequence ON dilli_grid_mutations(owner_scope,table_id,sequence)',
    ...['UPDATE', 'DELETE'].map(event => `CREATE TRIGGER dilli_grid_mutations_no_${event.toLowerCase()} BEFORE ${event} ON dilli_grid_mutations
BEGIN SELECT RAISE(ABORT,'dilli grid mutation audit is append-only');
END`)
  ], 'server SQL uses reviewed complete schema statements');
  for (const name of ['dilli-grid.browser.js', 'dilli-grid.css', 'tabulator.min.js', 'tabulator.min.css']) {
    assert.equal(readFileSync(new URL('../dist/' + name, import.meta.url), 'utf8'), built.files[name]);
  }
});

test('sheet permissions: forbidden saved view entries fall back visibly without showing restricted columns', async () => {
  const { createDilliGrid } = await import('../src/dilli-grid.js');
  const saved = { id: 'v-status', name: 'Status', columns: [{ key: 'name' }, { key: 'status' }], sort: [{ key: 'status', dir: 'asc' }], group: 'status', filters: [], headerFilters: [{ key: 'status', op: 'contains', value: 'Secret' }], search: '' };
  const snapshot = { ...LIFE_SNAPSHOT, catalog: { revision: 1, definitions: { secret: { id: 'secret', label: 'Private field', type: 'text', scope: 'row', revision: 1 } }, order: ['secret'] },
    views: { revision: 1, views: { 'v-status': saved }, order: ['v-status'], selected: 'v-status' } };
  const page = stubPage();
  const options = { ...LIFE_OPTIONS, sheetContract: true, treeColumn: 'name',
    columns: [...LIFE_OPTIONS.columns, { key: 'status', title: 'Status', type: 'text', binding: { mode: 'source', summary: 'Private status' } }],
    groups: [{ key: 'status', label: 'status' }], headerFilters: [{ key: 'status', kind: 'text' }], builtinFilters: [{ key: 'status', values: ['Secret'] }],
    scopes: [{ key: 'row', label: 'row', target: row => ({ kind: 'row', id: row.id }) }], canReadColumn: key => key === 'name', transport: () => Promise.resolve(snapshot) };
  const grid = createDilliGrid(page.doc, options);
  assert.equal(await grid.mount(), true);
  await grid.render({ main: [{ key: 'row:1', kind: 'row', id: '1', values: { name: 'Visible', status: 'Secret' } }] });
  const visible = page.created.filter(node => node.parentNode && 'data-grid-view-narrowed' in node.attrs).at(-1);
  assert.match(visible?.textContent || '', /saved view is unavailable/);
  assert.deepEqual(page.tables.at(-1).opts.columns.map(column => column.field), ['_b_name']);
  const group = page.created.filter(node => 'data-grid-group' in node.attrs).at(-1);
  const filter = page.created.filter(node => 'data-grid-filter' in node.attrs).at(-1);
  assert.equal(group.childNodes.some(node => node.value === 'status'), false);
  assert.equal(filter.childNodes.some(node => /Secret/.test(node.textContent || '')), false);
  assert.deepEqual(page.tables.at(-1).data.map(row => row._key), ['row:1']);
  grid.destroy();
  const columnOnly = { ...saved, sort: [], group: '', headerFilters: [] };
  const columnSnapshot = { ...snapshot, views: { ...snapshot.views, views: { 'v-status': columnOnly } } };
  const another = stubPage();
  const columnGrid = createDilliGrid(another.doc, { ...options, transport: () => Promise.resolve(columnSnapshot) });
  assert.equal(await columnGrid.mount(), true);
  await columnGrid.render({ main: [] });
  assert.ok(another.created.some(node => node.parentNode && 'data-grid-view-narrowed' in node.attrs), 'a saved column alone also shows the fallback notice');
  columnGrid.destroy();
  const denied = createDilliGrid(stubPage().doc, { ...LIFE_OPTIONS, sheetContract: true, canReadColumn: () => false, transport: () => Promise.resolve(snapshot) });
  assert.equal(await denied.mount(), false);
  assert.equal(denied.diagnostics().code, 'grid_identity_column_forbidden');
});

test('sheet Retry restarts rejected assets and 503 metadata, then paints retained rows', async () => {
  const { createDilliGrid } = await import('../src/dilli-grid.js');
  for (const failure of ['assets', 'metadata']) {
    const page = stubPage(); let loads = 0, reads = 0;
    const grid = createDilliGrid(page.doc, { ...LIFE_OPTIONS, sheetContract: true, reloadAssets: () => { loads++; return Promise.resolve(); },
      transport: () => Promise.resolve(++reads === 1 && failure === 'metadata' ? { ok: false, status: 503, code: 'grid_unavailable' } : LIFE_SNAPSHOT) });
    const row = { key: 'row:retained', kind: 'row', id: 'retained', values: { name: 'Retained row' } };
    await grid.render({ main: [row] }, { kind: 'unavailable' });
    const assets = () => ++loads === 1 && failure === 'assets' ? Promise.reject(new Error('assets offline')) : Promise.resolve();
    assert.equal(await grid.mount(failure === 'assets' ? Promise.reject(new Error('assets offline')) : assets), false, failure + ': initial failure is visible');
    const retry = page.created.filter(node => node.textContent === 'Retry' && node.parentNode).at(-1);
    assert.ok(retry, failure + ': Retry is offered');
    for (const fn of retry.events.click || []) fn();
    await settle(); await settle();
    assert.equal(grid.active(), true, failure + ': Retry mounted ' + JSON.stringify(grid.diagnostics()));
    assert.deepEqual(page.tables.at(-1).data.map(data => data._key), ['row:retained'], failure + ': retained row repainted');
    assert.equal(loads, failure === 'assets' ? 1 : 2, failure + ': fresh asset loader called');
    assert.equal(reads, failure === 'metadata' ? 2 : 1);
    grid.destroy();
  }
});


test('responsive columns fill the Brief at 1920 without recording the allocated widths', async () => {
  const { createDilliGrid } = await import('../src/dilli-grid.js');
  const { columns, groups, wide } = JSON.parse(readFileSync(new URL('./brief-layouts.json', import.meta.url)));
  const page = stubPage();
  const grid = createDilliGrid(page.doc, { ...LIFE_OPTIONS, table: 'brief', columns, groups, defaultView: wide, presentation: true });
  assert.equal(await grid.mount(), true);
  const table = page.tables[0];
  table.holder.clientWidth = 1694;
  await grid.render({ main: [] });
  const width = key => table.getColumns().find(column => column.getField() === '_b_' + key).getWidth();
  assert.equal(table.getColumns().reduce((sum, column) => sum + column.getWidth(), 0), 1694);
  assert.ok(width('matter') > 260 && width('person') > 136 && width('owes') > 128);
  assert.deepEqual(grid.getLayout(), wide);
  const matter = table.getColumns()[0];
  matter.setWidth(420);
  table.events.columnResized(matter);
  await grid.render({ main: [] });
  assert.equal(width('matter'), 420, 'the dragged width holds after reflow');
  assert.deepEqual(grid.getLayout().columns, wide.columns.map(column => column.key === 'matter' ? { ...column, width: 420 } : column));
  grid.destroy();
});

test('the estimate text column keeps flexMinWidth while the other columns yield first', async () => {
  const { createDilliGrid } = await import('../src/dilli-grid.js');
  const columns = [
    { key: 'item', title: 'Estimate item', type: 'text', width: 340, minWidth: 80, flexible: true, flexMinWidth: 280 },
    { key: 'unit', title: 'Unit', type: 'text', width: 80, minWidth: 48 },
    { key: 'markup', title: 'Markup', type: 'number', width: 88, minWidth: 64 },
    { key: 'helper', title: 'Helper', type: 'text', width: 96, minWidth: 64 },
    { key: 'quantity', title: 'Quantity', type: 'number', width: 140, minWidth: 90 },
    { key: 'amount', title: 'Amount', type: 'number', width: 200, minWidth: 130 },
    { key: 'cost', title: 'Cost', type: 'number', width: 180, minWidth: 120 },
  ];
  const page = stubPage();
  const grid = createDilliGrid(page.doc, { ...LIFE_OPTIONS, columns, presentation: true });
  assert.equal(await grid.mount(), true);
  const table = page.tables[0], widths = () => table.getColumns().map(column => column.getWidth());
  table.holder.clientWidth = 881;
  await grid.render({ main: [] });
  assert.equal(widths()[0], 340, 'secondary columns give way before the flexible column');
  assert.ok(widths()[1] < 80 && widths()[2] < 88 && widths()[3] < 96);
  table.holder.clientWidth = 600;
  await grid.render({ main: [] });
  assert.deepEqual(widths(), [280, 48, 64, 64, 90, 130, 120], 'only the remainder overflows, with the flexible floor intact');
  assert.deepEqual(grid.getLayout().columns, columns.map(({ key }) => ({ key })));
  grid.destroy();
});

test('captured wide, narrow, and selected Brief layouts remain readable without storage writes', async () => {
  const { createDilliGrid } = await import('../src/dilli-grid.js');
  const { columns, groups, wide, narrow, saved, selectedNarrow } = JSON.parse(readFileSync(new URL('./brief-layouts.json', import.meta.url)));
  for (const [stored, defaults, phone] of [[wide, wide, false], [saved, wide, false], [narrow, narrow, true], [selectedNarrow, narrow, true]]) {
    const raw = JSON.stringify(stored), page = stubPage(), writes = [];
    page.media.matches = phone;
    const grid = createDilliGrid(page.doc, { ...LIFE_OPTIONS, table: 'brief', columns, groups, defaultView: defaults, presentation: true,
      savedLayout: { load: () => JSON.parse(raw), save: value => writes.push(value) } });
    assert.equal(await grid.mount(), true);
    const layout = grid.getLayout();
    assert.deepEqual(layout.columns.slice(0, stored.columns.length), stored.columns);
    assert.deepEqual(layout.sort, stored.sort);
    assert.equal(layout.group, stored.group);
    await grid.render({ main: [] });
    assert.deepEqual(writes, []);
    grid.destroy();
  }
});

test('column settings stay in the host visit draft until the person saves and reloads', async () => {
  const { createDilliGrid } = await import('../src/dilli-grid.js');
  const columns = [{ key: 'item', title: 'Item', width: 340, type: 'text' }, { key: 'note', title: 'Note', width: 160, type: 'text' }];
  let device = JSON.stringify({ columns: [{ key: 'item', pin: 'left' }, { key: 'note', width: 180 }], sort: [], group: '', filters: [] });
  const old = device;
  let current = JSON.parse(device);
  const hostVisit = {
    load: () => current,
    changed: () => JSON.stringify(current) !== device,
    save(value) { current = value; },
    saveView() { device = JSON.stringify(current); },
  };
  const page = stubPage();
  const grid = createDilliGrid(page.doc, { ...LIFE_OPTIONS, columns, presentation: true, savedLayout: hostVisit });
  assert.equal(await grid.mount(), true);
  await grid.render({ main: [] });
  const button = label => page.created.filter(n => n.getAttribute('aria-label') === label).at(-1);
  for (const click of button('Pin Note').events.click) click();
  await grid.render({ main: [] });
  const check = button('Show Note');
  check.checked = false;
  for (const change of check.events.change) change();
  await grid.render({ main: [] });
  assert.deepEqual(current.columns[1], { key: 'note', width: 180, pin: 'left', hidden: true });
  assert.equal(device, old);
  assert.equal(hostVisit.changed(), true);
  hostVisit.saveView();
  grid.destroy();
  current = JSON.parse(device);
  const next = stubPage();
  const reopened = createDilliGrid(next.doc, { ...LIFE_OPTIONS, columns, presentation: true, savedLayout: hostVisit });
  assert.equal(await reopened.mount(), true);
  assert.deepEqual(reopened.getLayout(), current);
  assert.equal(hostVisit.changed(), false);
  reopened.destroy();
});

test('only the last visible section exposes the scrollbar and its position drives every section', async () => {
  const { createDilliGrid } = await import('../src/dilli-grid.js');
  const page = stubPage();
  page.hold(true);
  page.win.requestAnimationFrame = setImmediate;
  page.win.cancelAnimationFrame = clearImmediate;
  const sections = [{ name: 'one' }, { name: 'two' }, { name: 'three' }];
  const grid = createDilliGrid(page.doc, { ...LIFE_OPTIONS, sections, presentation: true });
  assert.equal(await grid.mount(), true);
  const holders = page.tables.map(table => table.holder);
  for (const holder of holders) {
    const classes = new Set();
    holder.classList = { contains: name => classes.has(name), toggle: (name, on) => on ? classes.add(name) : classes.delete(name) };
    Object.assign(holder, { clientWidth: 500, scrollWidth: 800, scrollLeft: 0,
      getBoundingClientRect: () => ({ left: 0 }), getClientRects: () => [true] });
    page.releaseNext();
  }
  await grid.render({ one: [], two: [], three: [] });
  await settle();
  const followers = () => holders.map(holder => holder.classList.contains('dg-scroll-follower'));
  const scroll = holder => { for (const notify of holder.events.scroll) notify(); };
  assert.deepEqual(followers(), [true, true, false]);
  holders[2].scrollLeft = 123;
  scroll(holders[2]);
  scroll(holders[0]);
  await settle();
  assert.deepEqual(holders.map(holder => holder.scrollLeft), [123, 123, 123]);
  holders[2].clientWidth = 0;
  scroll(holders[2]);
  await settle();
  assert.equal(holders[1].classList.contains('dg-scroll-follower'), false);
  holders[1].scrollLeft = 48;
  scroll(holders[1]);
  await settle();
  assert.deepEqual(holders.slice(0, 2).map(holder => holder.scrollLeft), [48, 48]);
  grid.destroy();
  assert.ok(holders.every(holder => holder.events.scroll.size === 0));
});

test('a legacy kept layout opens without being rewritten by a session edit or flush', async () => {
  const { createDilliGrid } = await import('../src/dilli-grid.js');
  const page = stubPage();
  const kept = { columns: [{ key: 'task', width: 272 }, { key: 'contact', width: 180 }], sort: [], group: '', filters: [] };
  const writes = [];
  const grid = createDilliGrid(page.doc, { columns: LEGACY_COLUMNS, transport: (path, options) => {
    if (options.method === 'POST') writes.push(options.body);
    return Promise.resolve({ ...LIFE_SNAPSHOT, ownerScope: '0'.repeat(32), resumeCapability: 1,
      views: { ...LIFE_SNAPSHOT.views, lastUsed: { selected: null, layout: kept } } });
  } });
  assert.equal(await grid.mount(), true);
  await grid.render({ current: [], waiting: [] });
  assert.deepEqual(grid.getLayout().columns.slice(0, 2), kept.columns);
  const check = page.created.filter(node => node.getAttribute('aria-label') === 'Show type').at(-1);
  check.checked = false;
  for (const change of check.events.change) change();
  assert.equal(await grid.flush(), true);
  assert.equal(grid.getLayout().columns.find(column => column.key === 'type').hidden, true);
  assert.deepEqual(writes, []);
  grid.destroy();
});

test('field conflicts explicitly offer Reapply mine before and after a definition refresh retry', async () => {
  const { createDilliGrid } = await import('../src/dilli-grid.js');
  const ref = { kind: 'job', id: 'j1' };
  const row = { key: 'job:j1', ...ref, label: 'Synthetic job', values: { name: 'Synthetic job' } };
  const latest = { ref, revision: 2, values: { 'f-note': 'Latest value' } };
  for (const retry of [false, true]) {
    const page = stubPage(), writes = [];
    page.win.crypto = globalThis.crypto;
    let reads = 0;
    const snapshot = revision => ({ ...LIFE_SNAPSHOT, catalog: { revision, order: ['f-note'], definitions: {
      'f-note': { id: 'f-note', label: 'Note', type: 'text', scope: 'job', revision }
    } }, values: reads > 1 ? [latest] : [] });
    const grid = createDilliGrid(page.doc, { ...LIFE_OPTIONS,
      scopes: [{ key: 'job', label: 'Job', target: () => ref }],
      transport: (path, options) => {
        if (options.method !== 'POST') {
          reads++;
          return retry && reads === 2 ? { ok: false, status: 503, code: 'grid_unavailable' } : snapshot(reads > 1 ? 2 : 1);
        }
        writes.push(options.body);
        return writes.length === 1
          ? { ok: false, status: 409, code: retry ? 'grid_definition_changed' : 'grid_revision_conflict', current: latest }
          : { ok: true, document: { ref, revision: 3, values: { 'f-note': 'My value' } } };
      }
    });
    await grid.mount();
    await grid.render({ main: [row] });
    page.tables.at(-1).events.rowClick({ target: { closest: () => null } }, { getData: () => ({ _row: row }) });
    const input = page.created.findLast(node => node.tagName === 'TEXTAREA');
    input.value = 'My value';
    for (const change of input.events.change) change();
    await settle();
    const click = label => {
      const button = page.created.findLast(node => node.tagName === 'BUTTON' && node.textContent === label);
      assert.ok(button, 'the status offers ' + label);
      for (const listener of button.events.click) listener();
    };
    if (retry) {
      assert.equal(grid.diagnostics().stage, 'stale');
      click('Retry refresh');
      await settle();
    }
    assert.equal(grid.diagnostics().stage, 'conflict');
    assert.equal(writes.length, 1, 'refresh never reapplies the value');
    click('Reapply mine');
    await settle();
    assert.equal(writes.length, 2);
    assert.equal(writes[1].operation, 'value.set');
    assert.equal(writes[1].baseRevision, 2);
    assert.equal(writes[1].payload.definitionRevision, retry ? 2 : 1);
    assert.equal(writes[1].payload.value, 'My value');
    grid.destroy();
  }
});

test('explicit Save changes supersedes a same-view legacy layout immediately and on reopening', async () => {
  const { createDilliGrid } = await import('../src/dilli-grid.js');
  const tableSpec = defineGridTable({ id: GRID_TABLE, scopes: [], columns: GRID_BUILTIN_COLUMNS, groups: ['', 'contact'] });
  const { db, store, scope } = await jobsHost({ table: tableSpec, resumeEnabled: true });
  const name = 'Synthetic view', id = 'v-synthetic';
  const kept = { columns: [{ key: 'task', width: 260 }, { key: 'contact', pin: 'left' }], sort: [], group: '', filters: [] };
  try {
    await store.command(cmd('view.save', 0, { view: { ...kept, id, name } }));
    await store.command(cmd('view.select', 1, { id }));
    const lastUsed = { selected: id, layout: { ...kept, columns: [{ key: 'task', width: 330 }, { key: 'contact', pin: 'right' }] } };
    await store.command(cmd('view.resume', 2, lastUsed));
    await store.command(cmd('view.save', 3, { view: { ...kept, id: 'v-other', name: 'Another synthetic view' } }));
    assert.deepEqual((await store.snapshot()).views.lastUsed, lastUsed, 'saving another view leaves the remembered selection alone');
    const writes = [];
    let saveResult;
    const open = async () => {
      const page = stubPage();
      page.win.crypto = globalThis.crypto;
      const grid = createDilliGrid(page.doc, { columns: LEGACY_COLUMNS, transport: async (path, options) => {
        if (options.method === 'POST') {
          writes.push(options.body);
          const { expectedOwnerScope, ...payload } = options.body.payload;
          assert.equal(expectedOwnerScope, scope);
          saveResult = store.command({ ...options.body, payload });
          return saveResult;
        }
        return { ...await store.snapshot(), ownerScope: scope, resumeCapability: 1 };
      } });
      assert.equal(await grid.mount(), true);
      await grid.render({ current: [], waiting: [] });
      return { page, grid };
    };
    const column = (grid, key) => grid.getLayout().columns.find(c => c.key === key);
    const { page, grid } = await open();
    assert.equal(column(grid, 'task').width, 330, 'opening uses the older remembered layout');
    assert.equal(column(grid, 'contact').pin, 'right');
    const table = page.tables[0];
    const task = table.getColumns().find(c => c.getField() === '_b_task');
    task.setWidth(405);
    table.events.columnResized(task);
    const check = page.created.findLast(n => n.getAttribute('aria-label') === 'Show type');
    check.checked = false;
    for (const fn of check.events.change) fn();
    await grid.flush();
    assert.deepEqual(writes, []);
    const save = page.created.findLast(n => n.textContent === 'Save changes to “' + name + '”');
    for (const fn of save.events.click) fn();
    await settle();
    await saveResult;
    await settle();
    assert.deepEqual(writes.map(w => w.operation), ['view.save']);
    assert.equal((await store.snapshot()).views.lastUsed, null);
    assert.equal(column(grid, 'task').width, 405);
    assert.equal(column(grid, 'type').hidden, true);
    grid.destroy();
    const reopened = await open();
    assert.equal(column(reopened.grid, 'task').width, 405);
    assert.equal(column(reopened.grid, 'contact').pin, 'right');
    assert.equal(column(reopened.grid, 'type').hidden, true);
    assert.equal(writes.length, 1, 'reopening performs no write');
    reopened.grid.destroy();
  } finally { db.close(); }
});

test('a dragged flexible column retains its preferred width while filling wide holders across reopen', async () => {
  const { createDilliGrid } = await import('../src/dilli-grid.js');
  for (const secondary of [false, true]) {
    const columns = [
      { key: 'name', title: 'Name', width: 180, flexible: true },
      ...(secondary ? [{ key: 'label', title: 'Label', width: 120, growPriority: 1 }] : []),
      { key: 'source', title: 'Source', width: 80 }
    ];
    const options = { ...LIFE_OPTIONS, columns, presentation: true,
      defaultView: { columns: columns.map(({ key }) => key === 'source' ? { key, pin: 'right' } : { key }) } };
    const open = async stored => {
      const page = stubPage();
      const grid = createDilliGrid(page.doc, { ...options, savedLayout: { load: () => stored, save: () => assert.fail('implicit layout write') } });
      await grid.mount();
      const table = page.tables[0];
      table.holder.clientWidth = 820;
      await grid.render({ main: [] });
      return { page, grid, table };
    };
    const assertFilled = table => {
      const visible = table.getColumns().filter(c => c.getDefinition().visible);
      assert.equal(visible.reduce((width, c) => width + c.getWidth(), 0), 820);
      assert.equal(visible.at(-1).getField(), '_b_source');
      assert.equal(visible.at(-1).getDefinition().frozen, true);
    };
    const { page, grid, table } = await open(null);
    const name = table.getColumns()[0];
    name.setWidth(270);
    table.events.columnResized(name);
    if (secondary) {
      const check = page.created.findLast(n => n.getAttribute('aria-label') === 'Show Label');
      check.checked = false;
      for (const fn of check.events.change) fn();
    }
    await grid.render({ main: [] });
    assertFilled(table);
    const explicitlySaved = grid.getLayout();
    assert.equal(explicitlySaved.columns[0].width, 270);
    grid.destroy();
    const reopened = await open(explicitlySaved);
    assert.deepEqual(reopened.grid.getLayout(), explicitlySaved);
    assertFilled(reopened.table);
    reopened.grid.destroy();
  }
});

test('visible pinned cells bound chip clipping even with a hidden inner pin on either side', async () => {
  const { createDilliGrid } = await import('../src/dilli-grid.js');
  const page = stubPage();
  page.hold(true);
  page.win.requestAnimationFrame = setImmediate;
  page.win.cancelAnimationFrame = clearImmediate;
  const grid = createDilliGrid(page.doc, { ...LIFE_OPTIONS, presentation: true });
  await grid.mount();
  const holder = page.tables[0].holder;
  const cell = (side, left, right, hidden = false) => ({
    style: { [side]: '0px' },
    getBoundingClientRect: () => ({ left, right, width: right - left, height: hidden ? 0 : 20 })
  });
  const hiddenLeft = cell('left', 0, 0, true), hiddenRight = cell('right', 0, 0, true);
  const frozen = [cell('left', 0, 80), hiddenLeft, hiddenRight, cell('right', 420, 500)];
  const chip = (left, right, pinned = false) => ({
    classes: new Set(), left, right,
    closest: () => ({ classList: { contains: () => pinned } }),
    getBoundingClientRect() { return { left: this.left, right: this.right }; }
  });
  const chips = [chip(70, 100), chip(410, 440), chip(100, 130), chip(410, 440, true)];
  for (const one of chips) one.classList = { toggle: (name, on) => on ? one.classes.add(name) : one.classes.delete(name) };
  holder.classList.toggle = () => {};
  Object.assign(holder, { clientWidth: 500, scrollWidth: 700, scrollLeft: 0, getClientRects: () => [true],
    getBoundingClientRect: () => ({ left: 0 }),
    querySelector: () => ({ querySelectorAll: selector => selector === '.tabulator-frozen-left'
      ? [hiddenLeft] : selector === '.tabulator-frozen-right' ? [hiddenRight] : frozen }),
    querySelectorAll: () => chips
  });
  page.releaseNext();
  await grid.render({ main: [] });
  await settle();
  const covered = () => chips.map(one => one.classes.has('dg-covered-chip'));
  assert.deepEqual(covered(), [true, true, false, false]);
  chips[0].left = 100; chips[0].right = 130;
  holder.scrollLeft = 30;
  for (const scroll of holder.events.scroll) scroll();
  await settle();
  assert.deepEqual(covered(), [false, true, false, false], 'scrolling reveals a whole chip again');
  grid.destroy();
});
