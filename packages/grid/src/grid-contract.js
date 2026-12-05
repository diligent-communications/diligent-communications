// Grid host contract: shared metadata validation and storage
// for owner custom fields, values and saved views, independent of any host.
// It holds no Brief, contact, customer, project or financial knowledge. A
// host supplies a table spec (defineGridTable), an entity validator, an
// optional alias resolver and a storage adapter with fixed prepared SQL.
// Hosts can use gridDocumentStorage with the package's metadata tables.
//
// Every accepted command writes the document compare-and-swap, guards on the
// documents it depends on and one immutable receipt in a single atomic
// batch: a receipt never survives a failed change and a change never commits
// without its receipt. Merged identities (Brief contacts) keep value
// documents under their ORIGINAL id; a canonical identity is always read as
// its complete alias group, and disagreement is an explicit conflict.
import {
  GRID_LIMITS, GRID_PROTOCOL, GRID_SCHEMA_VERSION, GRID_VIEW_SCHEMA_VERSION, GridError, PERSON_ID_PATTERN, applyDefinitionPatch, canonicalJson,
  commandFingerprint, emptyCatalog, emptyValues, emptyViews, mergedScope, sha256Hex, utf8Bytes, validContext, validateCommand,
  validateDefinitionInput, validateRef, validateResolveChoice, validateValue, validateView, validateResumeLayout
} from './grid-fields.js';

const fail = (code, status = 422, extra) => { throw new GridError(code, status, extra); };
const WITNESS_FORMAT = 1;
export const GRID_REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{8,100}$/;

/** Scope comes from the verified host principal only; the raw id never enters a key. */
export async function gridOwnerScope(principalId) {
  if (typeof principalId !== 'string' || !principalId) fail('grid_owner_required', 403);
  return (await sha256Hex('dilli-grid-owner:' + principalId)).slice(0, 32);
}

/** Hosts without merged identities: every id is its own complete group. */
const NO_ALIASES = Object.freeze({ fingerprint: 'none', raw: null, guards: [], resolve: id => id, members: id => [id] });

const b64url = text => btoa(String.fromCharCode(...new TextEncoder().encode(text))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64url = text => new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0)));

// ---- storage for new hosts -------------------------------------------------
/**
 * Additive schema for hosts without the Brief tables. Table names are fixed;
 * a request can never name a table. Hosts copy these statements into their
 * own reviewed migration for its database.
 */
export const DILLI_GRID_SCHEMA_SQL = Object.freeze([
  'CREATE TABLE dilli_grid_documents (\n  owner_scope TEXT NOT NULL CHECK(length(owner_scope)=32),\n  table_id TEXT NOT NULL CHECK(length(table_id) BETWEEN 2 AND 64),\n'
    + '  document_key TEXT NOT NULL CHECK(length(document_key) BETWEEN 1 AND 200),\n  value_json TEXT NOT NULL CHECK(json_valid(value_json)),\n'
    + '  updated_at TEXT NOT NULL,\n  PRIMARY KEY(owner_scope,table_id,document_key)\n)',
  'CREATE TABLE dilli_grid_mutations (\n  sequence INTEGER PRIMARY KEY AUTOINCREMENT,\n  owner_scope TEXT NOT NULL CHECK(length(owner_scope)=32),\n'
    + '  table_id TEXT NOT NULL CHECK(length(table_id) BETWEEN 2 AND 64),\n  request_id TEXT NOT NULL CHECK(length(request_id) BETWEEN 8 AND 100),\n'
    + "  source TEXT NOT NULL CHECK(source IN ('write')),\n  receipt_json TEXT NOT NULL CHECK(json_valid(receipt_json)),\n  recorded_at TEXT NOT NULL,\n"
    + '  UNIQUE(owner_scope,table_id,request_id)\n)',
  'CREATE INDEX dilli_grid_mutations_owner_sequence ON dilli_grid_mutations(owner_scope,table_id,sequence)',
  "CREATE TRIGGER dilli_grid_mutations_no_update BEFORE UPDATE ON dilli_grid_mutations\nBEGIN SELECT RAISE(ABORT,'dilli grid mutation audit is append-only');\nEND",
  "CREATE TRIGGER dilli_grid_mutations_no_delete BEFORE DELETE ON dilli_grid_mutations\nBEGIN SELECT RAISE(ABORT,'dilli grid mutation audit is append-only');\nEND"
]);

/**
 * Storage adapter contract (all SQL fixed; keys are opaque strings):
 * keys {catalog, views, values}; requireSchema(); read(key); readMany(keys);
 * scan(after, upper, limit); watermark(); receipt(requestId); history(before,
 * limit); write({key, previous, json, stamp, guards, receipt}). `write` is one
 * atomic batch that raises if the CAS or any guard no longer holds.
 */
export function gridDocumentStorage(db, { scope, table }) {
  const DOCS = 'dilli_grid_documents', AUDIT = 'dilli_grid_mutations';
  const where = 'owner_scope=? AND table_id=?';
  let schemaChecked = false;
  const exists = (key, json) => json === null
    ? db.prepare("SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM " + DOCS + " WHERE " + where + " AND document_key=?) THEN 1 ELSE json('grid_guard_changed') END").bind(scope, table, key)
    : db.prepare("SELECT CASE WHEN EXISTS(SELECT 1 FROM " + DOCS + " WHERE " + where + " AND document_key=? AND value_json=?) THEN 1 ELSE json('grid_guard_changed') END").bind(scope, table, key, json);
  return {
    keys: { catalog: 'catalog', views: 'views', values: 'values/' },
    async requireSchema() {
      if (schemaChecked) return;
      let found;
      try { found = (await db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN (?,?)").bind(DOCS, AUDIT).all()).results || []; }
      catch { fail('grid_storage_unavailable', 503); }
      if (found.length !== 2) fail('grid_schema_unavailable', 503);
      schemaChecked = true;
    },
    read: key => db.prepare('SELECT value_json FROM ' + DOCS + ' WHERE ' + where + ' AND document_key=?').bind(scope, table, key).first(),
    async readMany(keyList) {
      const found = new Map();
      for (let i = 0; i < keyList.length; i += 80) {
        const group = keyList.slice(i, i + 80);
        const rows = (await db.prepare('SELECT document_key AS key,value_json FROM ' + DOCS + ' WHERE ' + where + ' AND document_key IN (' + group.map(() => '?').join(',') + ')')
          .bind(scope, table, ...group).all()).results || [];
        for (const row of rows) found.set(row.key, row);
      }
      return found;
    },
    async scan(after, upper, limit) {
      return (await db.prepare('SELECT document_key AS key,value_json FROM ' + DOCS + ' WHERE ' + where + ' AND document_key>? AND document_key<? ORDER BY document_key LIMIT ?')
        .bind(scope, table, after, upper, limit).all()).results || [];
    },
    watermark: async () => Number((await db.prepare('SELECT COALESCE(MAX(sequence),0) AS w FROM ' + AUDIT + ' WHERE ' + where).bind(scope, table).first())?.w || 0),
    async receipt(requestId) {
      const row = await db.prepare('SELECT sequence,source,receipt_json FROM ' + AUDIT + ' WHERE ' + where + ' AND request_id=?').bind(scope, table, requestId).first();
      return row ? { ...JSON.parse(row.receipt_json), sequence: row.sequence, source: row.source } : null;
    },
    async history(before, limit) {
      return (await db.prepare('SELECT sequence,source,receipt_json,recorded_at FROM ' + AUDIT + ' WHERE ' + where + (before ? ' AND sequence<?' : '') + ' ORDER BY sequence DESC LIMIT ?')
        .bind(scope, table, ...(before ? [before] : []), limit).all()).results || [];
    },
    async write({ key, previous, json, stamp, guards, receipt }) {
      await db.batch([
        previous
          ? db.prepare('UPDATE ' + DOCS + ' SET value_json=?,updated_at=? WHERE ' + where + ' AND document_key=? AND value_json=?').bind(json, stamp, scope, table, key, previous.value_json)
          : db.prepare('INSERT INTO ' + DOCS + ' (owner_scope,table_id,document_key,value_json,updated_at) SELECT ?,?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM ' + DOCS + ' WHERE ' + where + ' AND document_key=?)')
            .bind(scope, table, key, json, stamp, scope, table, key),
        exists(key, json),
        ...guards.map(guard => exists(guard.key, guard.row ? guard.row.value_json : null)),
        db.prepare('INSERT INTO ' + AUDIT + " (owner_scope,table_id,request_id,source,receipt_json,recorded_at) VALUES (?,?,?,'write',?,?)")
          .bind(scope, table, receipt.requestId, receipt.json, stamp)
      ]);
    }
  };
}

// ---- the store ---------------------------------------------------------------
/**
 * One owner's metadata for one table. `validateEntityRef(ref)` resolves a
 * non-merged row identity (true = exists and belongs to this host/owner).
 * `aliases` (required for merged scopes) supplies load() -> {fingerprint,
 * raw, guards, resolve, members} and exists(id).
 */
export function createGridEngine(options) {
  const { spec, storage, actor, now = () => Date.now(), validateEntityRef, aliases = null, resumeEnabled = false } = options;
  if (!storage) fail('grid_storage_unavailable', 503);
  if (spec.scopes.some(scope => scope.merged) && !aliases) fail('grid_target_unavailable', 503);
  const keys = storage.keys;
  const valueKey = async ref => keys.values + ref.kind + '/' + (await sha256Hex(ref.kind + '\u0000' + ref.id)).slice(0, 40);
  const decode = (row, empty) => {
    if (!row) return empty;
    const doc = JSON.parse(row.value_json);
    // A future schema is read-only here rather than reinterpreted.
    if (doc.schemaVersion !== GRID_SCHEMA_VERSION) fail('grid_schema_unsupported', 409);
    return doc;
  };
  const actorRecord = { id: String(actor?.id || ''), name: String(actor?.name || '').slice(0, 200) };
  const loadAliases = () => aliases ? aliases.load() : NO_ALIASES;

  // ---- merged groups ---------------------------------------------------------
  const fieldVersion = async (doc, field) => {
    if (Number.isSafeInteger(doc.fieldVersions?.[field])) return 'v' + doc.fieldVersions[field];
    // Untouched legacy document: a deterministic fingerprint of what it holds.
    return 'l:' + (await sha256Hex(canonicalJson({ present: Object.prototype.hasOwnProperty.call(doc.values, field),
      value: doc.values[field] ?? null, changedAt: doc.changedAt?.[field] ?? null, revision: doc.revision }))).slice(0, 24);
  };
  const contribution = (doc, field) => Object.prototype.hasOwnProperty.call(doc.values, field) ? { state: 'value', value: doc.values[field] }
    : doc.changedAt && Object.prototype.hasOwnProperty.call(doc.changedAt, field) ? { state: 'cleared' } : null;
  const valueTag = c => c.state === 'value' ? 'v:' + canonicalJson(c.value) : 'clear';

  /** Complete alias group for a canonical identity: every original member, its document, and the survivor. */
  async function loadGroup(merges, kind, canonical) {
    const members = merges.members(canonical);
    if (members.length > GRID_LIMITS.groupMembers) fail('grid_group_too_large', 413);
    const keyed = await Promise.all(members.map(async id => ({ id, key: await valueKey({ kind, id }) })));
    const rows = await storage.readMany(keyed.map(entry => entry.key));
    const docs = {};
    for (const entry of keyed) {
      const row = rows.get(entry.key);
      if (!row) continue;
      const doc = JSON.parse(row.value_json);
      if (doc.schemaVersion !== GRID_SCHEMA_VERSION) fail('grid_schema_unsupported', 409);
      docs[entry.id] = { doc, row, key: entry.key };
    }
    const anchor = keyed.map(entry => entry.key).filter(key => rows.has(key)).sort()[0] || null;
    return { kind, canonical, members, keyed, docs, anchor };
  }

  async function fieldState(group, definition) {
    const field = definition.id, survivor = group.docs[group.canonical]?.doc;
    const contributors = [];
    for (const id of group.members) {
      const doc = group.docs[id]?.doc, c = doc && contribution(doc, field);
      if (!c) continue;
      contributors.push({ id, ...c, version: await fieldVersion(doc, field), actor: doc.fieldActors?.[field] || doc.actor || null,
        at: doc.changedAt?.[field] ?? null, revision: doc.revision });
    }
    const witness = survivor?.resolutions?.[field] || null;
    // The witness keeps a fingerprint of each reviewed value, not the value itself.
    const reviewed = [];
    for (const c of contributors) if (c.id !== group.canonical) reviewed.push({ id: c.id, state: c.state, fp: (await sha256Hex(valueTag(c))).slice(0, 32), version: c.version });
    const survivorVersion = contributors.find(c => c.id === group.canonical)?.version || null;
    let state, resolution = null;
    if (witness && witness.format !== WITNESS_FORMAT) state = 'unsupported';
    else if (!contributors.length) state = 'absent';
    else if (new Set(contributors.map(valueTag)).size === 1) state = contributors[0].state;
    else if (witness && canonicalJson(witness.members) === canonicalJson(group.members)
      && canonicalJson(witness.contributors) === canonicalJson(reviewed) && witness.resultVersion === survivorVersion) {
      // Still exactly what the owner reviewed: the survivor's chosen result stands.
      const own = contributors.find(c => c.id === group.canonical);
      state = own.state; resolution = witness;
    } else state = 'conflict';
    const value = state === 'value' ? (resolution ? contributors.find(c => c.id === group.canonical).value : contributors[0].value) : null;
    const context = await sha256Hex(canonicalJson({ p: GRID_PROTOCOL, t: group.canonical, f: field, r: definition.revision, m: group.members,
      c: contributors.map(c => ({ id: c.id, s: c.state, v: c.state === 'value' ? c.value : null, n: c.version })), w: witness }));
    return { state, value, contributors, resolution, context, reviewed, survivorVersion, witness };
  }

  /** Public form of a group: resolved values plus per-field provenance and context. */
  async function groupEntry(group, catalog, { allFields = false } = {}) {
    const survivor = group.docs[group.canonical]?.doc;
    const values = {}, fields = {};
    for (const id of catalog.order) {
      const definition = catalog.definitions[id];
      if (definition.scope !== group.kind) continue;
      const s = await fieldState(group, definition);
      if (s.state === 'value') values[id] = s.value;
      if (s.state === 'absent' && !allFields) continue;
      fields[id] = { state: s.state, ...(s.state === 'value' ? { value: s.value } : {}), context: s.context,
        contributors: s.contributors.map(({ revision, ...c }) => c), ...(s.resolution ? { resolution: { at: s.resolution.at, actor: s.resolution.actor, requestId: s.resolution.requestId } } : {}) };
    }
    return { ref: { kind: group.kind, id: group.canonical }, revision: survivor ? survivor.revision : 0, members: group.members, values, fields };
  }

  function assertGroupResponseBound(group) {
    if (utf8Bytes({ ok: true, protocol: GRID_PROTOCOL, group }) > GRID_LIMITS.pageBytes) fail('grid_group_too_large', 413);
    return group;
  }

  async function resolveMerged(merges, id) {
    const canonical = merges.resolve(id);
    if (!await aliases.exists(canonical)) fail('grid_target_not_found', 404);
    return canonical;
  }

  async function resolveEntity(ref) {
    if (typeof validateEntityRef !== 'function') fail('grid_target_unavailable', 503);
    let found;
    try { found = await validateEntityRef(ref); } catch { fail('grid_target_unavailable', 503); }
    if (!found) fail('grid_target_not_found', 404);
    return ref;
  }

  // One atomic write: the document CAS, a post-write assertion, guards on every
  // document the command depends on (exact bytes, or absence), and the receipt.
  async function commit({ key, previous, next, receiptDoc, guards = [] }) {
    await storage.write({ key, previous, json: JSON.stringify(next), stamp: new Date(now()).toISOString(), guards,
      receipt: { requestId: receiptDoc.requestId, json: JSON.stringify(receiptDoc) } });
  }

  async function catalogState() {
    const row = await storage.read(keys.catalog);
    return { row, doc: decode(row, emptyCatalog(spec)) };
  }

  async function plan(command) {
    const { operation, payload, baseRevision, requestId } = command;
    const at = now();
    const bump = (doc, change) => ({ ...doc, ...change, schemaVersion: GRID_SCHEMA_VERSION, revision: doc.revision + 1, updatedAt: at, actor: actorRecord });
    const checkBase = doc => { if (doc.revision !== baseRevision) fail('grid_revision_conflict', 409, { current: doc }); };
    if (operation.startsWith('definition.')) {
      const { row, doc } = await catalogState();
      checkBase(doc);
      let next, before = null, after;
      if (operation === 'definition.create') {
        const definition = validateDefinitionInput(payload.definition, spec);
        if (Object.keys(payload).join() !== 'definition') fail('grid_invalid_payload', 400);
        if (doc.definitions[definition.id]) fail('grid_definition_exists', 409, { current: doc });
        if (doc.order.length >= GRID_LIMITS.definitions) fail('grid_definition_limit', 413);
        next = bump(doc, { definitions: { ...doc.definitions, [definition.id]: definition }, order: [...doc.order, definition.id] });
        after = definition;
      } else {
        const allowed = operation === 'definition.update' ? ['id', 'patch'] : ['id', 'archived'];
        if (Object.keys(payload).some(key => !allowed.includes(key))) fail('grid_invalid_payload', 400);
        const previous = doc.definitions[payload.id];
        if (!previous) fail('grid_definition_not_found', 404);
        before = previous;
        if (operation === 'definition.update') after = applyDefinitionPatch(previous, payload.patch);
        else {
          if (typeof payload.archived !== 'boolean') fail('grid_invalid_payload', 400);
          after = { ...previous, revision: previous.revision + 1 };
          if (payload.archived) after.archived = true; else delete after.archived;
        }
        next = bump(doc, { definitions: { ...doc.definitions, [after.id]: after } });
      }
      if (utf8Bytes(next) > GRID_LIMITS.documentBytes) fail('grid_document_too_large', 413);
      return { key: keys.catalog, previous: row, next, target: { doc: 'catalog', id: after.id }, before, after };
    }
    if (operation.startsWith('view.')) {
      const row = await storage.read(keys.views);
      const doc = decode(row, emptyViews());
      checkBase(doc);
      const selectedBefore = Object.hasOwn(doc, 'selected') ? doc.selected : doc.default || null;
      let change, before = null, after, guards = [];
      if (operation === 'view.save') {
        if (Object.keys(payload).join() !== 'view') fail('grid_invalid_payload', 400);
        const view = validateView(payload.view, (await catalogState()).doc, spec);
        before = doc.views[view.id] || null;
        if (before?.schemaVersion === GRID_VIEW_SCHEMA_VERSION && view.schemaVersion !== GRID_VIEW_SCHEMA_VERSION) fail('grid_view_client_outdated', 409);
        if (!before && doc.order.length >= GRID_LIMITS.views) fail('grid_view_limit', 413);
        after = view;
        change = { views: { ...doc.views, [view.id]: view }, order: before ? doc.order : [...doc.order, view.id] };
        // An explicit save supersedes the older resume layout of this selection.
        if (selectedBefore === view.id && doc.lastUsed?.selected === view.id) change.lastUsed = null;
      } else if (operation === 'view.resume') {
        if (Object.keys(payload).some(key => !['selected', 'layout'].includes(key)) || !Object.hasOwn(payload, 'selected') || !Object.hasOwn(payload, 'layout')) fail('grid_invalid_payload', 400);
        const selected = selectedBefore !== null && (!doc.views[selectedBefore] || doc.views[selectedBefore].archived) ? null : selectedBefore;
        if (payload.selected !== selected) fail('grid_view_changed', 409);
        const catalog = await catalogState();
        const layout = validateResumeLayout(payload.layout, catalog.doc, spec);
        if (doc.lastUsed?.layout?.schemaVersion === GRID_VIEW_SCHEMA_VERSION && layout.schemaVersion !== GRID_VIEW_SCHEMA_VERSION) fail('grid_view_client_outdated', 409);
        guards = [{ key: keys.catalog, row: catalog.row }];
        before = doc.lastUsed || null; after = { selected, layout };
        change = { lastUsed: after, ...(selected !== selectedBefore ? { selected: null } : {}) };
      } else if (operation === 'view.archive') {
        if (Object.keys(payload).join() !== 'id' || !doc.views[payload.id]) fail('grid_view_not_found', 404);
        before = doc.views[payload.id]; after = { ...before, archived: true };
        change = { views: { ...doc.views, [payload.id]: after },
          selected: doc.selected === payload.id ? null : doc.selected, default: doc.default === payload.id ? null : doc.default,
          ...(Object.hasOwn(doc, 'lastUsed') ? { lastUsed: selectedBefore === payload.id ? null : doc.lastUsed } : {}) };
      } else {
        if (Object.keys(payload).some(key => !['id', 'makeDefault'].includes(key))) fail('grid_invalid_payload', 400);
        if (payload.id !== null && (!doc.views[payload.id] || doc.views[payload.id].archived)) fail('grid_view_not_found', 404);
        if (payload.makeDefault !== undefined && typeof payload.makeDefault !== 'boolean') fail('grid_invalid_payload', 400);
        before = { selected: doc.selected, default: doc.default };
        after = { selected: payload.id, default: payload.makeDefault ? payload.id : doc.default };
        change = { ...after, ...(Object.hasOwn(doc, 'lastUsed') ? { lastUsed: payload.makeDefault && payload.id === selectedBefore ? doc.lastUsed : null } : {}) };
      }
      const next = bump(doc, change);
      if (utf8Bytes(next) > GRID_LIMITS.documentBytes) fail('grid_document_too_large', 413);
      return { key: keys.views, previous: row, next, target: { doc: 'views', id: payload.id ?? payload.selected ?? null }, before, after, guards };
    }
    // value.set / value.resolve: one owner annotation on one canonical row identity.
    const resolving = operation === 'value.resolve';
    const allowed = resolving ? ['target', 'definitionId', 'definitionRevision', 'context', 'choice'] : ['target', 'definitionId', 'definitionRevision', 'context', 'value'];
    if (Object.keys(payload).some(key => !allowed.includes(key)) || (!resolving && !('value' in payload)) || (resolving && !('choice' in payload))) fail('grid_invalid_payload', 400);
    const catalog = await catalogState();
    const definition = catalog.doc.definitions[payload.definitionId];
    if (!definition) fail('grid_definition_not_found', 404);
    if (payload.definitionRevision !== definition.revision) fail('grid_definition_changed', 409, { definition });
    if (definition.archived) fail('grid_definition_archived', 409, { definition });
    const requested = validateRef(payload.target, spec);
    if (requested.kind !== definition.scope) fail('grid_scope_mismatch');
    const merged = mergedScope(spec, requested.kind);
    const merges = merged || definition.type === 'contact' ? await loadAliases() : null;
    const field = definition.id;
    const guards = [{ key: keys.catalog, row: catalog.row }];
    if (merges) guards.push(...merges.guards);
    const versionNumber = doc => Number.isSafeInteger(doc.fieldVersions?.[field]) ? doc.fieldVersions[field] : 0;

    if (!merged) {
      if (resolving) fail('grid_resolution_not_needed', 409);
      let value = validateValue(definition, payload.value);
      if (definition.type === 'contact' && value !== null) value = await resolveMerged(merges, value);
      const target = await resolveEntity(requested);
      const key = await valueKey(target), row = await storage.read(key);
      const doc = decode(row, emptyValues(target));
      checkBase(doc);
      const before = Object.prototype.hasOwnProperty.call(doc.values, field) ? doc.values[field] : null;
      const values = { ...doc.values };
      if (value === null) delete values[field]; else values[field] = value;
      const next = bump(doc, { ref: target, values, changedAt: { ...(doc.changedAt || {}), [field]: at },
        fieldVersions: { ...(doc.fieldVersions || {}), [field]: versionNumber(doc) + 1 }, fieldActors: { ...(doc.fieldActors || {}), [field]: actorRecord } });
      if (utf8Bytes(next) > GRID_LIMITS.rowBytes) fail('grid_row_too_large', 413);
      return { key, previous: row, next, target: { doc: 'values', ref: target, definitionId: field, definitionRevision: definition.revision }, before, after: value, guards };
    }

    // Merged identity: the complete alias group is recomputed here,
    // independent of whichever snapshot pages the client happened to load.
    if (!validContext(payload.context)) fail('grid_context_required', 428);
    const kind = requested.kind;
    const canonical = await resolveMerged(merges, requested.id);
    const group = await loadGroup(merges, kind, canonical);
    const state = await fieldState(group, definition);
    const current = assertGroupResponseBound(await groupEntry(group, catalog.doc, { allFields: true }));
    if (state.context !== payload.context) fail('grid_context_stale', 409, { group: current });
    if (state.state === 'unsupported') fail('grid_resolution_unsupported', 409, { group: current });
    if (resolving && state.state !== 'conflict') fail('grid_resolution_not_needed', 409, { group: current });
    if (!resolving && state.state === 'conflict') fail('grid_resolution_required', 409, { group: current });
    const own = group.docs[canonical];
    const doc = own ? own.doc : emptyValues({ kind, id: canonical });
    checkBase(doc);
    let result;
    if (resolving) {
      const choice = validateResolveChoice(definition, payload.choice);
      if (choice.kind === 'existing') {
        const picked = state.contributors.find(c => c.id === choice.fromId);
        if (!picked) fail('grid_invalid_resolution');
        result = picked.state === 'value' ? { state: 'value', value: picked.value } : { state: 'cleared' };
      } else if (choice.kind === 'clear') result = { state: 'cleared' };
      else result = { state: 'value', value: definition.type === 'contact' ? await resolveMerged(merges, choice.value) : choice.value };
    } else {
      let value = validateValue(definition, payload.value);
      if (definition.type === 'contact' && value !== null) value = await resolveMerged(merges, value);
      result = value === null ? { state: 'cleared' } : { state: 'value', value };
    }
    const nextVersion = versionNumber(doc) + 1;
    const values = { ...doc.values };
    if (result.state === 'value') values[field] = result.value; else delete values[field];
    const resolutions = { ...(doc.resolutions || {}) };
    if (resolving || (group.members.length > 1 && !state.resolution)) {
      // The witness records the contributors the owner reviewed and the
      // survivor version it produced, so it never invalidates itself. An
      // ordinary edit of an agreeing merged group is also an explicit owner
      // choice; without this witness, unchanged aliases would immediately
      // turn the successful edit into a conflict.
      resolutions[field] = { format: WITNESS_FORMAT, members: group.members, contributors: state.reviewed, resultVersion: 'v' + nextVersion,
        requestId, at, actor: actorRecord };
    } else if (state.resolution) {
      // A later ordinary edit supersedes a still-valid resolution, keeping its lineage.
      resolutions[field] = { ...state.resolution, resultVersion: 'v' + nextVersion, supersededBy: [...(state.resolution.supersededBy || []), requestId].slice(-20) };
    }
    const next = bump(doc, { ref: { kind, id: canonical }, values, changedAt: { ...(doc.changedAt || {}), [field]: at },
      fieldVersions: { ...(doc.fieldVersions || {}), [field]: nextVersion }, fieldActors: { ...(doc.fieldActors || {}), [field]: actorRecord },
      ...(Object.keys(resolutions).length ? { resolutions } : {}) });
    if (utf8Bytes(next) > GRID_LIMITS.rowBytes) fail('grid_row_too_large', 413);
    for (const entry of group.keyed) if (entry.id !== canonical) guards.push({ key: entry.key, row: group.docs[entry.id]?.row || null });
    const ownKey = group.keyed.find(entry => entry.id === canonical).key;
    return { key: ownKey, previous: own ? own.row : null, next,
      target: { doc: 'values', ref: { kind, id: canonical }, requested: requested.id, definitionId: field, definitionRevision: definition.revision },
      before: resolving ? { state: 'conflict', members: group.members, mergeFingerprint: merges.fingerprint, contributors: state.contributors.map(({ revision, ...c }) => c) }
        : (state.state === 'value' ? state.value : null),
      after: resolving ? { choice: payload.choice, result, fieldVersion: 'v' + nextVersion } : (result.state === 'value' ? result.value : null),
      guards, conflictCode: 'grid_context_stale' };
  }

  async function command(input) {
    // A pre-protocol request is only ever an exact replay of a committed
    // receipt; it can never create a new write.
    if (input && typeof input === 'object' && !Array.isArray(input) && input.protocol === undefined && typeof input.requestId === 'string') {
      const prior = GRID_REQUEST_ID_PATTERN.test(input.requestId) ? await receipt(input.requestId) : null;
      if (prior && prior.fingerprint === await commandFingerprint(input)) return { ...prior.result, idempotent: true };
      fail('grid_protocol_required', 409);
    }
    const cmd = validateCommand(input);
    if (cmd.operation === 'view.resume' && !resumeEnabled) fail('grid_resume_unsupported', 422);
    // A views-only table refuses every custom definition or value command before any read or write.
    if (!spec.scopes.length && !cmd.operation.startsWith('view.')) fail('grid_views_only', 422);
    if (utf8Bytes(cmd) > GRID_LIMITS.commandBytes) fail('grid_command_too_large', 413);
    await storage.requireSchema();
    const fingerprint = await commandFingerprint(cmd);
    const replay = async () => {
      const prior = await receipt(cmd.requestId);
      if (!prior) return null;
      if (prior.fingerprint !== fingerprint) fail('grid_request_identity_conflict', 409);
      return { ...prior.result, idempotent: true };
    };
    const earlier = await replay();
    if (earlier) return earlier;
    let step;
    // An identical request that committed meanwhile is a replay, not a conflict.
    try { step = await plan(cmd); } catch (error) { const again = error.status === 409 && await replay(); if (again) return again; throw error; }
    const result = { ok: true, protocol: GRID_PROTOCOL, requestId: cmd.requestId, operation: cmd.operation, revision: step.next.revision, target: step.target, document: step.next };
    const receiptDoc = { schemaVersion: GRID_SCHEMA_VERSION, protocol: GRID_PROTOCOL, requestId: cmd.requestId, fingerprint, operation: cmd.operation,
      target: step.target, before: step.before, after: step.after, actor: actorRecord, at: now(), result };
    // Refused before any change, so the receipt can always be returned whole.
    if (utf8Bytes(receiptDoc) > GRID_LIMITS.receiptBytes) fail('grid_receipt_too_large', 413);
    try {
      await commit({ key: step.key, previous: step.previous, next: step.next, receiptDoc, guards: step.guards });
    } catch (error) {
      // Concurrent identical request, or another writer won the CAS or a guard.
      const again = await replay();
      if (again) return again;
      const current = await storage.read(step.key);
      if ((current?.value_json ?? null) !== (step.previous?.value_json ?? null)) fail('grid_revision_conflict', 409, { current: current ? JSON.parse(current.value_json) : null });
      for (const guard of step.guards || []) {
        const latest = await storage.read(guard.key);
        if ((latest?.value_json ?? null) !== (guard.row?.value_json ?? null)) fail(guard.key === keys.catalog ? 'grid_definition_changed' : step.conflictCode || 'grid_revision_conflict', 409);
      }
      throw Object.assign(new GridError('grid_storage_unavailable', 503), { cause: error });
    }
    return result;
  }

  async function receipt(requestId) {
    await storage.requireSchema();
    return storage.receipt(requestId);
  }

  // ---- reads -------------------------------------------------------------------
  const encodeCursor = state => 'c2.' + b64url(JSON.stringify(state));
  function decodeCursor(cursor) {
    if (typeof cursor !== 'string' || !cursor.startsWith('c2.') || cursor.length > 1000) fail('grid_invalid_cursor', 400);
    let state;
    try { state = JSON.parse(unb64url(cursor.slice(3))); } catch { fail('grid_invalid_cursor', 400); }
    if (!state || typeof state.k !== 'string' || !state.k.startsWith(keys.values) || !Number.isSafeInteger(state.w) || typeof state.m !== 'string') fail('grid_invalid_cursor', 400);
    return state;
  }

  /**
   * One bounded page. Value documents are scanned in key order (at most 200);
   * a merged document emits its COMPLETE canonical group only when it is the
   * group's anchor (smallest existing member key), so a group appears exactly
   * once across all pages regardless of where its members' keys fall. The
   * cursor is bound to the alias state and the audit watermark: any change
   * between pages is 409 grid_snapshot_changed, never a mixed result.
   */
  async function snapshot({ cursor = '' } = {}) {
    await storage.requireSchema();
    const merges = await loadAliases(), mark = await storage.watermark();
    const state = cursor ? decodeCursor(cursor) : null;
    if (state && (state.w !== mark || state.m !== merges.fingerprint)) fail('grid_snapshot_changed', 409);
    const catalog = (await catalogState()).doc;
    const views = decode(await storage.read(keys.views), emptyViews());
    if (resumeEnabled && views.lastUsed !== undefined && views.lastUsed !== null) {
      const entry = views.lastUsed;
      if (!entry || typeof entry !== 'object' || Array.isArray(entry) || Object.keys(entry).some(k => !['selected','layout'].includes(k)) || !Object.hasOwn(entry,'selected') || !Object.hasOwn(entry,'layout')) fail('grid_invalid_resume', 409);
      if (entry.selected !== null && (typeof entry.selected !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,99}$/.test(entry.selected))) fail('grid_invalid_resume', 409);
      const layout = validateResumeLayout(entry.layout, catalog, spec);
      views.lastUsed = { selected: entry.selected, layout };
    }
    const rows = await storage.scan(state ? state.k : keys.values, keys.values + '￿', GRID_LIMITS.pageDocuments + 1);
    const scanned = rows.slice(0, GRID_LIMITS.pageDocuments);
    const envelope = { ok: true, protocol: GRID_PROTOCOL, schemaVersion: GRID_SCHEMA_VERSION, table: spec.id, watermark: mark, catalog, views, values: [],
      next: encodeCursor({ k: keys.values + '￿'.repeat(40), w: mark, m: merges.fingerprint }) };
    let bytes = utf8Bytes(envelope), consumed = state ? state.k : null, deferred = false;
    const values = [], groupCache = new Map();
    for (const row of scanned) {
      const doc = JSON.parse(row.value_json);
      let unit = null;
      if (doc.schemaVersion !== GRID_SCHEMA_VERSION) fail('grid_schema_unsupported', 409);
      if (doc.ref && mergedScope(spec, doc.ref.kind)) {
        const kind = doc.ref.kind, canonical = merges.resolve(doc.ref.id), members = merges.members(canonical);
        // An identity with no aliases is its own complete group: no extra read.
        let group;
        if (members.length === 1 && canonical === doc.ref.id)
          group = { kind, canonical, members, keyed: [{ id: canonical, key: row.key }], docs: { [canonical]: { doc, row, key: row.key } }, anchor: row.key };
        else {
          group = groupCache.get(kind + '\u0000' + canonical);
          if (!group) { group = await loadGroup(merges, kind, canonical); groupCache.set(kind + '\u0000' + canonical, group); }
        }
        if (group.anchor === row.key) unit = await groupEntry(group, catalog);
      } else unit = { ref: doc.ref, revision: doc.revision, values: doc.values };
      if (unit) {
        const size = utf8Bytes(unit) + 1;
        if (bytes + size > GRID_LIMITS.pageBytes) {
          if (!values.length) fail('grid_group_too_large', 413);
          deferred = true; break;
        }
        bytes += size; values.push(unit);
      }
      consumed = row.key;
    }
    const more = deferred || rows.length > GRID_LIMITS.pageDocuments;
    const after = await loadAliases(), mark2 = await storage.watermark();
    if (after.fingerprint !== merges.fingerprint || mark2 !== mark) fail('grid_snapshot_changed', 409);
    const page = { ...envelope, values, next: more ? encodeCursor({ k: consumed ?? keys.values, w: mark, m: merges.fingerprint }) : null };
    if (utf8Bytes(page) > GRID_LIMITS.pageBytes) fail('grid_group_too_large', 413);
    return page;
  }

  /** The complete current group for one merged identity, with context for every field of its scope. */
  async function context({ kind, id }) {
    if (!spec.scopes.length) fail('grid_views_only', 422);
    await storage.requireSchema();
    if (!mergedScope(spec, kind) || !PERSON_ID_PATTERN.test(id || '')) fail('grid_invalid_target', 400);
    const merges = await loadAliases();
    const canonical = await resolveMerged(merges, id);
    const catalog = (await catalogState()).doc;
    const group = assertGroupResponseBound(await groupEntry(await loadGroup(merges, kind, canonical), catalog, { allFields: true }));
    return { ok: true, protocol: GRID_PROTOCOL, group };
  }

  /** Audit history, newest first, in sequence order with an exact UTF-8 budget. */
  async function history({ before = '', limit = 50 } = {}) {
    await storage.requireSchema();
    if (!Number.isInteger(limit) || limit < 1 || limit > GRID_LIMITS.historyEvents) fail('grid_invalid_query', 400);
    if (before && !/^[1-9]\d{0,15}$/.test(String(before))) fail('grid_invalid_query', 400);
    const rows = await storage.history(before ? Number(before) : 0, limit + 1);
    const events = [];
    let bytes = utf8Bytes({ ok: true, events: [], next: '9'.repeat(16) }), cut = false;
    for (const row of rows.slice(0, limit)) {
      const { result, fingerprint, ...event } = JSON.parse(row.receipt_json);
      // Imported rows keep their original time; sequence is only storage order.
      const entry = { ...event, sequence: row.sequence, source: row.source, recordedAt: row.recorded_at };
      const size = utf8Bytes(entry) + 1;
      if (bytes + size > GRID_LIMITS.pageBytes) { cut = true; break; }
      bytes += size; events.push(entry);
    }
    const more = cut || rows.length > limit;
    return { events, next: more && events.length ? String(events[events.length - 1].sequence) : null };
  }

  return { command, snapshot, context, receipt, history, keys, watermark: () => storage.watermark() };
}

// ---- HTTP for new hosts --------------------------------------------------------
const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: {
  'content-type': 'application/json', 'cache-control': 'private, no-store', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff'
} });

/**
 * The grid route surface for one table, after the HOST has admitted the
 * request: verified owner session, product grant, same-origin/CSRF on writes
 * and any host write guard. `route` is the path below the table prefix ('/',
 * '/context', '/command', '/receipt/<id>', '/history'). `store` comes from
 * createGridEngine with a scope derived from the verified principal only.
 * Content, values and labels are never logged.
 */
export async function gridRouteResponse(request, store, route, { log = console.log, event = 'dilli_grid_error' } = {}) {
  const url = new URL(request.url), method = request.method;
  try {
    const single = allowed => [...url.searchParams.keys()].some(key => !allowed.includes(key) || url.searchParams.getAll(key).length !== 1);
    if (route === '/' && method === 'GET') {
      if (single(['cursor', 'protocol'])) throw new GridError('grid_invalid_query', 400);
      if (url.searchParams.get('protocol') !== String(GRID_PROTOCOL)) throw new GridError('grid_protocol_required', 409);
      return json(await store.snapshot({ cursor: url.searchParams.get('cursor') || '' }));
    }
    if (route === '/context' && method === 'GET') {
      if (single(['kind', 'id', 'protocol'])) throw new GridError('grid_invalid_query', 400);
      if (url.searchParams.get('protocol') !== String(GRID_PROTOCOL)) throw new GridError('grid_protocol_required', 409);
      return json(await store.context({ kind: url.searchParams.get('kind') || '', id: url.searchParams.get('id') || '' }));
    }
    if (route === '/command') {
      if (method !== 'POST') return json({ ok: false, code: 'grid_method_not_allowed' }, 405);
      if ((request.headers.get('content-type') || '').split(';')[0].trim() !== 'application/json') return json({ ok: false, code: 'grid_json_required' }, 415);
      const declared = Number(request.headers.get('content-length'));
      if (Number.isFinite(declared) && declared > GRID_LIMITS.commandBytes) throw new GridError('grid_command_too_large', 413);
      const text = await request.text();
      if (new TextEncoder().encode(text).byteLength > GRID_LIMITS.commandBytes) throw new GridError('grid_command_too_large', 413);
      let input; try { input = JSON.parse(text); } catch { throw new GridError('grid_invalid_json', 400); }
      return json(await store.command(input));
    }
    const receipt = route.match(/^\/receipt\/([A-Za-z0-9._:-]{8,100})$/);
    if (receipt && method === 'GET') {
      const found = await store.receipt(receipt[1]);
      return found ? json({ ok: true, found: true, result: found.result, operation: found.operation, at: found.at })
        : json({ ok: true, found: false }, 404);
    }
    if (route === '/history' && method === 'GET') {
      if (single(['before', 'limit'])) throw new GridError('grid_invalid_query', 400);
      const limit = Number(url.searchParams.get('limit') || 50);
      if (!Number.isInteger(limit) || limit < 1 || limit > GRID_LIMITS.historyEvents) throw new GridError('grid_invalid_query', 400);
      return json({ ok: true, ...await store.history({ before: url.searchParams.get('before') || '', limit }) });
    }
    return json({ ok: false, code: 'grid_not_found' }, 404);
  } catch (error) {
    const status = [400, 404, 409, 413, 415, 422, 428].includes(error.status) ? error.status : 503;
    if (status === 503) log(JSON.stringify({ event, code: error.code || 'grid_storage_unavailable', route: route.split('/')[1] || 'snapshot' }));
    return json({ ok: false, code: status === 503 ? 'grid_storage_unavailable' : error.code || 'grid_invalid_request', schemaVersion: GRID_SCHEMA_VERSION,
      ...(error.current ? { current: error.current } : {}), ...(error.definition ? { definition: error.definition } : {}), ...(error.group ? { group: error.group } : {}),
      ...(status === 503 && method === 'POST' ? { uncertain: true } : {}) }, status);
  }
}

// ---- adapter descriptors -------------------------------------------------------
export const GRID_SOURCE_TYPES = Object.freeze(['text', 'id', 'enum', 'bool', 'date', 'instant', 'cents', 'amount', 'number', 'refs', 'action']);
export const GRID_BINDING_MODES = Object.freeze(['source', 'editor', 'calculated', 'action']);
const emptyValue = value => value === null || value === '' || (Array.isArray(value) && !value.length);
// emptyPolicy is exactly { kind: 'never', reason: <nonblank source-backed invariant> }, optionally
// with domain: 'positive-integer' (09) for a number column whose source never emits zero.
const neverEmpty = column => { const p = column.emptyPolicy;
  if (!p || typeof p !== 'object' || Array.isArray(p) || p.kind !== 'never' || typeof p.reason !== 'string' || !p.reason.trim() || p.reason.length > 300) return false;
  const keys = Object.keys(p).sort().join();
  return keys === 'kind,reason' || (keys === 'domain,kind,reason' && p.domain === 'positive-integer' && column.type === 'number'); };
const positiveOnly = column => neverEmpty(column) && column.emptyPolicy.domain === 'positive-integer';

/**
 * The "no dead columns" gate for a host adapter, runnable in its own tests.
 * Every built-in column must be allowlisted by the server spec and say what
 * it binds to; action columns are controls, never groupable information.
 * With fixture rows, every selectable column must show a real value and (unless
 * required) a meaningful empty value, and every row needs a stable key. A column
 * whose source invariant guarantees a value declares
 * emptyPolicy: { kind: 'never', reason } plus its `empty` meaning; only the
 * empty-example rule is waived. Supplied null/empty/undefined values then fail,
 * and a numeric column must show a genuine zero and a positive value, unless it
 * declares domain: 'positive-integer' (a count whose source never emits zero):
 * then every value must be a positive safe integer, with fixtures at 1 and > 1.
 * Returns a list of problems; an empty list passes.
 */
export function checkGridAdapter({ spec, columns, rows = null }) {
  const problems = [], keys = columns.map(c => c && c.key);
  const add = (code, key) => problems.push(key === undefined ? code : code + ':' + key);
  for (const key of spec.columns) if (!keys.includes(key)) add('allowlisted_column_missing', key);
  for (const c of columns) {
    if (!c || typeof c.key !== 'string') { add('invalid_column'); continue; }
    if (!spec.columns.includes(c.key)) add('column_not_allowlisted', c.key);
    if (keys.filter(k => k === c.key).length > 1) add('duplicate_column', c.key);
    if (typeof c.title !== 'string' || !c.title.trim()) add('missing_title', c.key);
    if (!GRID_SOURCE_TYPES.includes(c.type)) add('invalid_type', c.key);
    const b = c.binding;
    if (!b || !GRID_BINDING_MODES.includes(b.mode) || typeof b.summary !== 'string' || !b.summary.trim() || b.summary.length > 200) { add('missing_binding', c.key); continue; }
    if ((b.mode === 'action') !== (c.type === 'action')) add('action_mode_mismatch', c.key);
    if (c.emptyPolicy !== undefined && !neverEmpty(c)) add('invalid_empty_policy', c.key);
    else if (neverEmpty(c) && (typeof c.empty !== 'string' || !c.empty.trim())) add('missing_empty_semantics', c.key);
    if (b.mode === 'action' && spec.groups.includes(c.key)) add('action_groupable', c.key);
  }
  if (rows) {
    const seen = new Set();
    const walk = list => list.forEach(row => {
      if (typeof row.key !== 'string' || !row.key || seen.has(row.key)) add('row_key_not_unique', row.key);
      seen.add(row.key);
      walk(row.children || []);
    });
    walk(rows);
    const flat = []; const collect = list => list.forEach(row => { flat.push(row); collect(row.children || []); }); collect(rows);
    for (const c of columns) {
      if (!c || !c.binding || c.binding.mode === 'action') continue;
      const supplied = flat.filter(row => row.values && Object.prototype.hasOwnProperty.call(row.values, c.key));
      if (!supplied.some(row => !emptyValue(row.values[c.key]))) add('no_real_value_fixture', c.key);
      if (neverEmpty(c)) {
        if (supplied.some(row => row.values[c.key] === undefined || emptyValue(row.values[c.key]))) add('empty_policy_violation', c.key);
        if (positiveOnly(c)) {
          // Every supplied value is a positive safe integer; fixtures show exactly 1 and more than 1.
          if (supplied.some(row => !emptyValue(row.values[c.key]) && row.values[c.key] !== undefined && !(Number.isSafeInteger(row.values[c.key]) && row.values[c.key] > 0))) add('positive_integer_violation', c.key);
          if (!supplied.some(row => row.values[c.key] === 1)) add('no_one_fixture', c.key);
          if (!supplied.some(row => Number.isSafeInteger(row.values[c.key]) && row.values[c.key] > 1)) add('no_many_fixture', c.key);
        } else if (['number', 'cents', 'amount'].includes(c.type)) {
          if (!supplied.some(row => row.values[c.key] === 0)) add('no_zero_fixture', c.key);
          if (!supplied.some(row => typeof row.values[c.key] === 'number' && row.values[c.key] > 0)) add('no_positive_fixture', c.key);
        }
      } else if (!spec.required.includes(c.key) && !supplied.some(row => emptyValue(row.values[c.key]))) add('no_empty_value_fixture', c.key);
    }
  }
  return problems;
}
