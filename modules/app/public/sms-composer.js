// Mount in a dedicated inline slot. Include sms-composer.css with the app styles.
// Call destroy() before changing routes, source, or session. isCurrent() must
// also go false as soon as the host's selection or signed-in session changes.
//
// scope = { key, origin, sourceLine? }, with origin in the text_send_origin
// answer shape and sourceLine naming the mounted conversation's source line.
// key is the caller's verified draft scope: share it between a conversation
// and its exact linked Brief text, never across unrelated sources or lines.
// An unverified alias must not be given an existing key. The component further
// partitions the words by stable party, canonical number and sending line.
//
// resolve(scope) must read current source and sending evidence independently
// of what the user sees. It returns { result: 'eligible', key, origin, source,
// choices } or a refusal (missing, changed, denied, group, no_number,
// no_line, unavailable). source is the visible original label. Each choice
// is one verified recipient/sender pair, with { party, name, to, method, line,
// lineName, from, phone, sender_binding, revision }. Never supply a guessed
// recipient, a transcript match, or a line without current send authority.
// The revision must be the install's for that exact pair and origin.
//
// store.read(key) returns the private session record or null. store.update(key,
// change) atomically reads and replaces that record under a shared lock. change
// is synchronous, returns the next record, and may return the same one unchanged.
// update resolves to the committed record. The host owns storage, session
// fencing, retention, and clearing on sign-out. Reject writes from ended
// sessions, and share store transactions across all mounts using the same key.
// update(key, change, onCommit) optionally calls onCommit once, synchronously
// after successfully committing the exact result of change and before peers
// observe it. Release the serialization boundary after commit even if the
// reply is held, so the committed record is available to other mounts.
// Do not call it for an uncommitted, rolled-back, or failed transaction.
// Current SMS status and original routing need store.inspectSms(key, proof,
// observe). proof contains the exact local input and purpose ('status',
// 'route', 'historical-route' or 'pending-route'),
// the observed path of { intent, answer } from the local intent through the
// current Effects leaf (or exact not_found), and an optional typed origin to
// verify for that leaf. Publish a successor only with its typed origin. For a route
// with not_found, verify the absence and use the exact locally admitted origin.
// A historical route has an empty path and a typed origin. Verify the exact
// saved local approval and its original without asserting the current leaf.
// A pending-route has an empty path. Verify the exact pending linked request's
// saved origin and source line independently under current owner/session/mount
// access. Do not use the Effects projection, settle the request or publish a
// family. Return false if this route authority is unavailable.
// Compare the full path, including current edges, hold, retry and status, and
// verify the typed origin and access in the current session. For routing, pass
// observe(current, target), where target is the exact typed origin with a verified
// source line added for conversation origins. Bind the source line to the exact
// leaf or admitted original. The sending line is usable only if independently
// verified as the source line. Check the Host outside the local write lock,
// then compare the exact stored approval under that lock before synchronous
// publication or route commitment. Return false if proof or authority changed.
// Status proof also names mount (the scope). To authorize replacement, pass
// observe(current, null, { mounted, leaf, alias? }) under the same guard.
// mounted and leaf are verified typed route targets. A different target
// requires alias, a stable identity for the current authorized source link.
// Check both targets and the alias against authoritative source data. Omit
// this attestation if unavailable; the status may still be shown.
// store.sendSmsReplacement(key, input, proof, isCurrent) is the only linked send path.
// Persist active.replacementProof with the admitted record. It contains scope, the
// observed family path, source attestation and the reviewed recipient/sender
// choice. At Effects admission, jointly verify the current session, exact
// admitted input and rollback predecessor, unchanged family/leaf and source
// attestation, and currently eligible choice. The guard must survive to the
// Effects write. Do not pass proof into the text_send envelope or infer a
// source line from a sending line.
// readSmsReplacementDisposition(key, input) is optional, read-only recovery
// for an exact pending linked input, including older records without proof.
// Use current owner/session and approval-scope access and the exact request
// identity and fingerprint. Return { result: 'kept', input, answer } for a
// matching durable answer even if fresh sending is no longer authorized.
// Return { result: 'not_admitted', input } only with a durable fence proving
// no Effects admission occurred and no in-flight copy can still land. An
// absent intent or receipt is insufficient. Otherwise return unknown. This
// lookup must never dispatch, retry, or fall through to the operations door.
// An intent status projection alone cannot settle linked request custody.
// The component compares the exact pending local input again in the rollback
// transaction. A missing adapter or uncertain result leaves custody in place.
// Write another text uses store.finalizeSms(key, { input, terminal }, change).
// The Host verifies the displayed snapshot, which can become stale. Atomically
// move the exact accepted approval into the same local record's completed list
// before opening an empty editor. The archived approval remains checkable
// against the Host. Effects independently fences new approval and pickup when
// conflicting evidence is present for the same original.
// Keep one store adapter object per session so mounts share queued writes and
// snapshots of words held in memory after a failed write. Each mount keeps
// its own edit baseline. Drop that adapter on sign-out.
// Draft slots retain a version and competing edits. Earlier string slots are
// still readable. Store the whole record, including changes to just one slot.
// Object property order can change. Preserve field presence, types and values,
// including the exact strings in each admitted input and dispatch.
// Preserve active.retainedOnRefusal, including in rollback records. When true,
// the approval's exact consumed draft also has edit-only access after refusal.
// A fresh review of a closed successor keeps its own draft namespace. Preserve
// the approval's draftFor field and the draft keys. Ordinary keys encode
// [party, number, line]. Successor keys encode [predecessor intent, ordinary key]
// and remain discoverable without an active approval. Completion clears only
// the consumed version in its exact slot, atomically with releasing approval.
//
// call(operation, input) returns the app's operation answer. openOriginal(origin,
// target), when provided, receives the saved typed origin and the verified route
// target. Commit routing synchronously under inspectSms. The destination can
// load asynchronously using target, including target.line for text_thread.
// onClose restores the host's opening control. Neither cleanup nor mount sends.
// An unanswered approval keeps its exact envelope and IDs. An unlinked approval
// may reissue that same request only after a status check and deliberate review
// on the unchanged original. Linked approvals use the read-only disposition
// above. The store transaction commits active.dispatch with the exact input and
// the reviewed draft version. Its commit orders recovery against competing edits,
// even if its reply arrives later. Persist that decision with the approval. New
// edits can follow the commit and are kept separately from the dispatch. Once saved,
// the approval outlives its view, including when a store reply is delayed.
// Changed drafts or selections need authoritative disposition first. A linked
// successor's status supplies its sending line but not its destination or words.

const ID = /^[a-z0-9]{1,64}$/;
const THREAD = /^[A-Za-z0-9_.:@+=-]{1,200}$/;
const NUMBER = /^\+(?:1[2-9]\d{9}|[2-9]\d{7,14})$/;
const TEXT_CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f]/;
const MAX_BYTES = 2048;
const EMPTY = { drafts: {}, active: null };
const EMPTY_DRAFT = { version: null, text: '', conflicts: [] };
const sessionDrafts = new WeakMap();
const KEPT_REFUSAL = new Set(['refused', 'text_too_large', 'attachments_refused']);
const REPLACEABLE = new Set(['expired', 'confirmation_needed', 'stopped', 'cancelled', 'not_sent']);
const COMPLETE = new Set(['sent', 'delivered']);

const SOURCE_NOTE = {
  missing: 'The exact original is no longer available.',
  changed: 'The original or sending choices changed. Review the current selection again.',
  denied: 'Access to this original or its sending choices was denied.',
  group: 'This text does not have one verified counterpart.',
  no_number: 'There is no verified number for this original.',
  no_line: 'There is no verified paired phone sending line for this original.',
  unavailable: 'The original and sending choices could not be checked.',
};
const ORIGIN_LABEL = { conversation: 'Text conversation', brief_text: 'Brief text', call: 'Call' };

const STATUS_NOTE = {
  queued: 'Queued. Waiting for your paired phone to pick up the text.',
  sending: 'Your paired phone picked up the text. Waiting for its submission result.',
  not_sent: 'No part of the text was sent.',
  unknown: 'Submission is uncertain. Check the status for more evidence.',
  partial: 'The phone reported evidence for some parts. The full text is unconfirmed.',
  awaiting_send_confirmation: 'Waiting for the phone to confirm submission of all parts.',
  sent: 'The phone confirmed submission of all parts.',
  delivered: 'The phone confirmed delivery of all parts.',
  conflict: 'The phone reported conflicting results. Sending is on hold.',
  stopped: 'Sending stopped before pickup.',
  expired: 'The 15-minute pickup window elapsed.',
  confirmation_needed: 'The time remaining for pickup could not be verified.',
  cancelled: 'This unclaimed text was cancelled. The phone cannot pick it up.',
};

function originInput(origin) {
  if (origin?.kind === 'conversation') {
    if (typeof origin.thread === 'string' && THREAD.test(origin.thread) &&
        origin.message === undefined) return { origin: origin.kind, thread: origin.thread };
    if (origin.thread === undefined && id(origin.message)) return { origin: origin.kind, message: origin.message };
  }
  if (origin?.kind === 'brief_text' && id(origin.matter) && id(origin.message) &&
      (origin.thread === null || typeof origin.thread === 'string' && THREAD.test(origin.thread))) {
    return { origin: origin.kind, matter: origin.matter, message: origin.message,
      ...(origin.thread === null ? {} : { thread: origin.thread }) };
  }
  if (origin?.kind === 'call' && (origin.matter === undefined || id(origin.matter)) && id(origin.call)) {
    return { origin: origin.kind, ...(origin.matter === undefined ? {} : { matter: origin.matter }), call: origin.call };
  }
  return null;
}

// The waiting proposal the list row names belongs to this editor's exact
// original. A conversation includes its captured line boundary; callers and
// Brief texts may still name an independently chosen outgoing line.
export function sameProposalScope(scope, one) {
  const origin = scope?.origin;
  if (!origin || !one || one.origin !== origin.kind) return false;
  if (origin.kind === 'conversation') {
    if (!id(scope.sourceLine) || one.line !== scope.sourceLine) return false;
    return (one.thread != null && origin.thread === one.thread) || (one.message != null && origin.message === one.message);
  }
  if (origin.kind === 'brief_text') return one.matter === origin.matter && one.message === origin.message;
  return one.call === origin.call;
}

const id = (value) => typeof value === 'string' && ID.test(value);
export function smsPreviewScope(answer, input) {
  if (!['eligible', 'no_line', 'group'].includes(answer.result) || !id(answer.key) || !id(answer.sourceLine)) return null;
  const origin = originInput(answer.origin);
  if (origin?.origin !== input.origin) return null;
  if (input.origin === 'conversation' && answer.sourceLine !== input.line) return null;
  for (const field of ['thread', 'message', 'matter', 'call']) {
    // The Brief request names the exact message; its stored thread comes from the host.
    if (field === 'thread' && input.origin === 'brief_text') continue;
    if (origin[field] !== input[field]) return null;
  }
  return { key: answer.key, sourceLine: answer.sourceLine, origin: answer.origin };
}

const label = (value) => typeof value === 'string' && value.trim().length > 0;
function same(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && a.length !== b.length) return false;
  const fields = Object.keys(a);
  return fields.length === Object.keys(b).length && fields.every((key) => Object.hasOwn(b, key) && same(a[key], b[key]));
}

const sameDraft = (a, b) => a.version === b.version && a.text === b.text;
const recipientKey = ({ party, to }) => JSON.stringify([party, to]);
const draftSlot = ({ party, to, line }) => JSON.stringify([party, to, line]);
const namespacedSlot = (choice, namespace) => namespace ? JSON.stringify([namespace, draftSlot(choice)]) : draftSlot(choice);
const approvalSlot = (active) => namespacedSlot(active.choice, active.draftFor);
const exactText = (value) => value.replace(/\r\n?/g, '\n');
const restoredText = (value) => value.replaceAll('\r\n', '\n');

function storedDraftKey(slot) {
  try {
    const parts = JSON.parse(slot);
    if (!Array.isArray(parts)) return null;
    const namespace = parts.length === 2 && id(parts[0]) ? parts[0] : null;
    const pair = namespace ? JSON.parse(parts[1]) : parts;
    if (!Array.isArray(pair) || pair.length !== 3) return null;
    const [party, to, line] = pair;
    const choice = { party, to, line };
    return id(party) && id(line) && typeof to === 'string' && NUMBER.test(to) &&
      namespacedSlot(choice, namespace) === slot ? { choice, namespace } : null;
  } catch { return null; }
}

function draftIn(record, slot) {
  const draft = record.drafts[slot];
  return typeof draft === 'string' ? { ...EMPTY_DRAFT, text: draft } : draft ?? EMPTY_DRAFT;
}

function withDraft(record, slot, draft) {
  return { ...record, drafts: { ...record.drafts, [slot]: draft } };
}

// The exact files kept with one draft slot. They live in the same durable
// record as the words, beside them and never inside them.
function filesIn(record, slot) {
  const files = record?.attachments?.[slot];
  return Array.isArray(files) ? files : [];
}

function withFiles(record, slot, files) {
  const current = { ...(record?.attachments ?? {}) };
  if (files.length) current[slot] = files;
  else delete current[slot];
  const { attachments: _old, ...rest } = record ?? {};
  return Object.keys(current).length ? { ...rest, attachments: current } : rest;
}

function savedOrigin(input) {
  const { origin: kind, thread, message, matter, call } = input;
  if (kind === 'conversation') return thread === undefined ? { kind, message } : { kind, thread };
  if (kind === 'brief_text') return { kind, matter, message, thread: thread ?? null };
  return { kind, ...(matter === undefined ? {} : { matter }), call };
}

function verifiedTarget(original, target) {
  const expected = originInput(original);
  if (!expected || !same(originInput(target), expected)) return null;
  const typed = savedOrigin(expected);
  return typed.kind !== 'conversation' ? typed : id(target.line) ? { ...typed, line: target.line } : null;
}
const utf8 = new TextEncoder();
function textProblem(value) {
  if (!value.isWellFormed()) return 'The draft contains invalid Unicode. Edit the affected text before reviewing.';
  if (utf8.encode(value).length > MAX_BYTES) return 'The text is over the 2,048-byte limit. Your draft is kept.';
  if (TEXT_CONTROL.test(value)) return 'The text contains unsupported control characters. Your draft is kept.';
  return '';
}

const reviewable = (value) => value.trim() && !textProblem(value);

// Words alone need words; a picture text may have none beside its files.
const sendable = (value, held) => reviewable(value) || (held.length > 0 && value === '');

// A PDF attached to an approved text: the exact bytes and their identity.
// The limits are the install's, and the same in the companion.
export const PDF_MIME = 'application/pdf';
export const MAX_PDF_FILES = 2;
export const MAX_PDF_BYTES = 16_384;
export const MAX_PDFS_BYTES = 32_768;

// What is wrong with one chosen file, before its bytes are read.
export function pdfChoiceProblem(file, held) {
  if (!file || typeof file !== 'object') return 'Choose a PDF file.';
  if (file.type !== PDF_MIME) return 'Only a PDF can be attached.';
  if (!Number.isSafeInteger(file.size) || file.size <= 0 || file.size > MAX_PDF_BYTES) {
    return `Each PDF must be ${MAX_PDF_BYTES.toLocaleString('en-US')} bytes or fewer.`;
  }
  if (held.length >= MAX_PDF_FILES) return `At most ${MAX_PDF_FILES} PDFs travel with one text.`;
  if (held.reduce((total, one) => total + one.size, 0) + file.size > MAX_PDFS_BYTES) {
    return `The PDFs together must be ${MAX_PDFS_BYTES.toLocaleString('en-US')} bytes or fewer.`;
  }
  return null;
}

// The exact held file from the chosen bytes, or a sentence saying why not.
export async function readPdfChoice(file, held) {
  const problem = pdfChoiceProblem(file, held);
  if (problem) return { problem };
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes.length !== file.size) return { problem: 'The file changed while it was read.' };
  const head = new TextDecoder().decode(bytes.subarray(0, 5));
  const tail = new TextDecoder().decode(bytes.subarray(Math.max(0, bytes.length - 64)));
  if (head !== '%PDF-' || !tail.includes('%%EOF')) return { problem: 'That file does not read as a PDF.' };
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return {
    file: {
      name: file.name.slice(0, 120) || 'attachment.pdf',
      mime: PDF_MIME,
      size: bytes.length,
      digest: [...hash].map((byte) => byte.toString(16).padStart(2, '0')).join(''),
      data: btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, ''),
    },
  };
}

function checkedChoices(result, key, origin) {
  if (result?.result !== 'eligible') return { note: Object.hasOwn(SOURCE_NOTE, result?.result) ? result.result : 'unavailable' };
  if (result.key !== key || !same(originInput(result.origin), origin)) return { note: 'changed' };
  if (!label(result.source) || !Array.isArray(result.choices)) return { note: 'unavailable' };
  const choices = new Map();
  for (const choice of result.choices) {
    const { party, name, to, method, line, lineName, from, phone, sender_binding, revision } = choice ?? {};
    if (![party, line, phone, sender_binding, revision].every(id) ||
        ![name, method, lineName].every(label) || typeof to !== 'string' || !NUMBER.test(to) ||
        !(from === null || typeof from === 'string' && NUMBER.test(from))) {
      return { note: 'unavailable' };
    }
    const checked = { party, name, to, method, line, lineName, from, phone, sender_binding, revision };
    const slot = draftSlot(checked);
    if (choices.has(slot) && !same(choices.get(slot), checked)) return { note: 'unavailable' };
    choices.set(slot, checked);
  }
  const pairs = [...choices.values()];
  if (pairs.length === 0) return { note: 'no_number' };
  if (new Set(pairs.map(({ party }) => party)).size !== 1 ||
      (origin.origin === 'conversation' && new Set(pairs.map(recipientKey)).size !== 1)) return { note: 'group' };
  return { source: result.source, pairs, explicitChoice: result.explicitChoice === true };
}

function statusOf(answer, intent, identity) {
  const status = answer?.status;
  if (status?.intent !== intent || !Object.hasOwn(STATUS_NOTE, status?.state) ||
      !Number.isSafeInteger(status.version) || status.version < 1 ||
      ![status.line, status.phone, status.sender_binding].every(id) ||
      (identity && ['line', 'phone', 'sender_binding'].some((field) => status[field] !== identity[field]))) return null;
  return status;
}

function statusWords(answer) {
  const state = answer.status.state;
  if (answer.hold || state === 'conflict') return STATUS_NOTE.conflict;
  if (answer.retry?.state === 'waiting') return 'The approved retry is queued for phone pickup.';
  // Closure may coexist with a timely pickup or receipt. It cannot supersede
  // the committed submission projection.
  if (state === 'not_sent' && answer.retry?.state === 'elapsed') {
    return `${STATUS_NOTE.not_sent} ${STATUS_NOTE.expired}`;
  }
  if (state === 'not_sent' && (answer.retry?.state === 'confirmation_needed' || answer.retry_window_closed)) {
    const closure = answer.approval_closure?.reason === 'elapsed' ? 'expired' : 'confirmation_needed';
    return `${STATUS_NOTE.not_sent} ${STATUS_NOTE[closure]}`;
  }
  return STATUS_NOTE[state];
}

function canReplace(answer) {
  return answer?.replaced_by === null && answer.hold === null && REPLACEABLE.has(answer.status?.state) &&
    (answer.retry === null || ['elapsed', 'confirmation_needed'].includes(answer.retry?.state));
}

function completed(answer) {
  return answer?.hold === null && answer.replaced_by === null && answer.retry === null && COMPLETE.has(answer.status?.state);
}

function dispatchOf(active) {
  const decision = active?.dispatch;
  return decision && same(decision.input, active.input) ? decision : null;
}

function consumedDraft(active) {
  const decision = dispatchOf(active);
  return { text: active.input.text, version: decision ? decision.version : active.draftVersion ?? null };
}

function consumedFiles(active) {
  const value = active?.input?.attachments;
  if (typeof value !== 'string') return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function mountSmsComposer(host, { scope, resolve, store, call, isCurrent, onClose, openOriginal, proposals = false }) {
  const key = scope.key;
  const origin = originInput(scope.origin);
  const lookup = { key, origin: { ...scope.origin }, ...(id(scope.sourceLine) && { sourceLine: scope.sourceLine }) };
  const doc = host.ownerDocument ?? document;
  function el(tag, words, attrs = {}) {
    const node = doc.createElement(tag);
    if (words) node.textContent = words;
    for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value);
    return node;
  }
  const section = el('section', '', { class: 'sms-composer', 'aria-label': 'Text editor' });
  const title = el('h2', origin?.origin === 'call' ? 'New text' : 'Reply by text', { tabindex: '-1' });
  const statusLine = el('p', '', { class: 'sms-composer-status', role: 'status', 'aria-atomic': 'true' });
  const body = el('div', '', { class: 'sms-composer-body' });
  section.append(title, statusLine, body);
  host.append(section);
  if (!sessionDrafts.has(store)) {
    sessionDrafts.set(store, { writes: new Map(), failed: new Map(), resolvedCopies: new WeakSet() });
  }
  const { writes, failed, resolvedCopies } = sessionDrafts.get(store);

  let dead = false;
  let busy = false;
  let record = EMPTY;
  let verified = null;
  let recipient = '';
  let line = '';
  let words = '';
  let review = null;
  let replacement = null;
  let draftFor = null;
  let pendingEdit = null;
  let recoveredDraft = null;
  let chooseDestination = false;
  let chooseReplacementLine = false;
  let uncheckedDraft = null;
  let status = null;
  let displayedIntent = null;
  let successorOrigin = null;
  let familyPath = null;
  let familyOrigin = null;
  let familySource = null;
  let closedSelection = null;
  let statusRead = false;
  let approvalMissing = false;
  let closeButton = null;
  let save = Promise.resolve();
  const edits = new Map();
  const baselines = new Map();
  const fileBaselines = new Map();
  // The exact PDFs chosen for one draft slot are kept with the draft record,
  // so a reload, another tab or a reconnect recovers the same pending files.
  // They are part of the approval, never of the saved words.
  const filesFor = (slot) => filesIn(record, slot);
  let render = 0;
  let notice = 'Checking the original and sending choices…';
  // One exact agent proposal for this scope, read from the install. It is
  // never kept in this browser as an approval: only the install decides.
  let waiting = null;
  // After the owner approves a named proposal, the queued intent is kept so
  // this editor can show its status and cancel it while it is still unclaimed.
  let namedIntent = null;
  let namedStatus = null;

  const live = () => !dead && isCurrent();
  const update = (change, onCommit) => store.update(key, (current) => change(current ?? EMPTY), onCommit);
  async function read() {
    await writes.get(key);
    const copies = [...failed.values()].filter((copy) => copy.key === key);
    const current = await store.read(key) ?? EMPTY;
    retireSavedCopies(current, copies);
    return current;
  }
  const actionName = origin?.origin === 'call' ? 'New text' : 'Reply by text';
  const pair = () => verified?.pairs?.find((c) => recipientKey(c) === recipient && c.line === line);
  const slotFor = (choice) => namespacedSlot(choice, draftFor);
  const keyOf = (active) => active?.input.intent ?? null;
  const preferredReplacementLine = () => replacement && replacement !== keyOf(record.active) ? status?.status.line : null;
  const failedFor = (slot) => [...failed.values()].filter((edit) => edit.key === key && edit.slot === slot);

  function storedDrafts() {
    const copies = new Map([...failed.values()].filter((copy) => copy.key === key).map((copy) => [copy.slot, copy]));
    const keys = new Set([...Object.keys(record.drafts), ...Object.keys(record.attachments ?? {}), ...copies.keys()]);
    const options = [];
    for (const slot of keys) {
      const parsed = storedDraftKey(slot);
      if (!parsed) continue;
      const draft = draftIn(record, slot);
      const files = filesIn(record, slot);
      const copy = copies.get(slot);
      const savedWords = copy?.text || draft.text || draft.conflicts[0]?.text;
      if (savedWords || files.length || draft.conflicts.length || copy || parsed.namespace && parsed.namespace === draftFor) {
        const preview = savedWords?.trim().replace(/\s+/g, ' ').slice(0, 64)
          || (files.length ? `${files.length} PDF${files.length === 1 ? '' : 's'}` : '');
        options.push({ ...parsed, slot, preview });
      }
    }
    return options;
  }

  function replacementDrafts(choice) {
    const ordinary = draftSlot(choice);
    return storedDrafts().filter((draft) => draft.namespace && draftSlot(draft.choice) === ordinary)
      .map(({ namespace, preview }) => [namespace, preview ? `Replacement draft: ${preview}` : 'Replacement draft']);
  }

  function unavailableDrafts() {
    if (!verified || ['denied', 'changed', 'missing', 'group'].includes(verified.note)) return [];
    const available = new Set(verified.pairs?.map(draftSlot));
    return storedDrafts().filter((draft) => !available.has(draftSlot(draft.choice)));
  }

  function retainedDrafts() {
    const active = record.active;
    if (!active?.accepted || !statusRead) return [];
    const original = approvalSlot(active);
    const consumed = consumedDraft(active);
    // A refusal can leave replacement words on another pair or in an older
    // namespace. These slots belong to the same private source and open edit-only.
    return storedDrafts().filter(({ slot }) => {
      const draft = draftIn(record, slot);
      return draft.conflicts.length || failedFor(slot).length ||
        (draft.text && (slot !== original || closedDraftUnavailable(active) || active.retainedOnRefusal || !sameDraft(draft, consumed)));
    });
  }

  function closedDraftUnavailable(active) {
    // closedSelection is set only for the verified, closed local approval.
    // Its saved words remain editable when any fresh sending proof is missing.
    return closedSelection && (!canReviewReplacement() ||
      !closedSelection.pairs.some((pair) => draftSlot(pair) === draftSlot(active.choice)));
  }

  function retireSavedCopies(current, copies) {
    let retired = false;
    for (const copy of copies) {
      // Keep a later failed write and every draft in another slot. Retiring a
      // copy does not advance the baseline held by an already-open editor.
      if (failed.get(copy.id) !== copy || draftIn(current, copy.slot).text !== copy.text) continue;
      retireFailedCopy(copy);
      retired = true;
    }
    return retired;
  }

  function retireFailedCopy(copy) {
    resolvedCopies.add(copy);
    if (failed.get(copy.id) === copy) failed.delete(copy.id);
  }

  function loadWords(choice) {
    if (!choice) { words = ''; return; }
    loadSlot(slotFor(choice));
  }

  function loadSlot(slot) {
    const draft = draftIn(record, slot);
    baselines.set(slot, draft);
    fileBaselines.set(slot, filesIn(record, slot));
    let edit = edits.get(slot);
    // A recovered placeholder follows the exact failed copy, even when a
    // newer failure reuses its ID. Genuine input has its own edit baseline.
    if (edit?.recovered && edit.changes === 0 && !isCurrentFailure(edit.recovered)) {
      edits.delete(slot);
      edit = undefined;
    }
    const recovered = !edit && failedFor(slot).at(-1);
    if (recovered) {
      // A different mount may still show this failed version after another
      // mount saves. Its first write must compare against its original base.
      edit = { id: crypto.randomUUID(), key, slot, text: recovered.text, base: recovered.base, changes: 0, recovered };
    }
    if (edit) edits.set(slot, edit);
    words = restoredText(edit?.text ?? draft.text);
  }

  function chooseDefaults() {
    const pairs = verified?.pairs ?? [];
    const explicit = verified?.explicitChoice;
    const targets = [...new Set(pairs.map(recipientKey))];
    recipient = targets.includes(recipient) ? recipient : targets.length === 1 && !chooseDestination && !explicit ? targets[0] : '';
    const lines = explicit && !recipient ? pairs : pairs.filter((c) => recipientKey(c) === recipient);
    if (!lines.some((c) => c.line === line)) {
      const preferred = preferredReplacementLine();
      line = '';
      if (!chooseDestination && !chooseReplacementLine && !explicit) {
        line = preferred ? lines.find((c) => c.line === preferred)?.line ?? '' : lines.length === 1 ? lines[0].line : '';
      }
    }
    loadWords(pair() ?? uncheckedDraft?.choice);
  }

  async function invoke(operation, input) {
    try { return await call(operation, input); } catch { return null; }
  }

  async function fresh() {
    if (!origin || !label(key)) return { note: 'unavailable' };
    try { return checkedChoices(await resolve(lookup), key, origin); } catch { return { note: 'unavailable' }; }
  }

  function say(next) {
    if (recoveredDraft && record.active && statusRead) {
      const disposition = statusWords(status);
      next = next && !next.includes(disposition) ? `${disposition} ${next}` : next || disposition;
    }
    if (next !== statusLine.textContent) statusLine.textContent = next;
  }

  function restoreActionFocus(target, preserveScroll) {
    if (!target) return;
    const view = doc.defaultView;
    const reveal = target === title && view && !preserveScroll;
    target.focus({ preventScroll: preserveScroll || !!reveal });
    if (!reveal || doc.activeElement !== title) return;

    const heading = title.getBoundingClientRect();
    const nav = doc.querySelector('body > .bar');
    const bar = nav?.getBoundingClientRect();
    // The shell's .bar is above the editor on compact layouts and beside it
    // on desktop. Measure the rendered obstruction, including a wrapped bar.
    const barBottom = bar && bar.left < heading.right && bar.right > heading.left &&
      view.getComputedStyle(nav).position === 'sticky' ? Math.max(0, bar.bottom) : 0;
    const outline = view.getComputedStyle(title);
    const clearance = Math.max(0, parseFloat(outline.outlineWidth) + parseFloat(outline.outlineOffset)) + 1;
    const noticeDepth = statusLine.textContent ? statusLine.getBoundingClientRect().bottom - heading.bottom : 0;
    const { scrollMarginTop, scrollMarginBottom } = title.style;
    title.style.scrollMarginTop = `${barBottom + clearance}px`;
    title.style.scrollMarginBottom = `${Math.max(0, noticeDepth) + clearance}px`;
    try {
      title.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
    } finally {
      title.style.scrollMarginTop = scrollMarginTop;
      title.style.scrollMarginBottom = scrollMarginBottom;
    }
  }

  function act(work, focus = () => title) {
    return async () => {
      if (busy || !live()) return;
      busy = true;
      draw();
      const headingTop = title.getBoundingClientRect?.().top;
      try { await work(); } catch { notice = 'The draft or send status could not be saved on this device.'; }
      finally {
        let rendered = false;
        const renderResult = () => {
          rendered = true;
          busy = false;
          if (!live()) return true;
          const restoreFocus = section.contains(doc.activeElement) && doc.activeElement !== closeButton;
          const preserveScroll = headingTop !== title.getBoundingClientRect?.().top;
          draw();
          if (restoreFocus) restoreActionFocus(focus(), preserveScroll);
          return true;
        };
        try {
          if (live() && record.active && !review && !replacement && !pendingEdit && familyPath) {
            await inspectFamily(record.active, 'status', familyPath, familyOrigin, (approval, _target, source) => {
              familySource = checkedReplacementSource(source, familyOrigin ?? savedOrigin(approval.input));
              return renderResult();
            });
          }
        } finally {
          if (!rendered) renderResult();
        }
      }
    };
  }

  function button(name, run, primary = false, allowWhileBusy = false) {
    const stamp = render;
    const node = el('button', name, { type: 'button', class: primary ? 'button button-main' : 'button' });
    node.disabled = busy && !allowWhileBusy;
    node.addEventListener('click', () => { if (stamp === render && !node.disabled && live()) return run(); });
    return node;
  }

  function details(fields) {
    const list = el('dl', '', { class: 'sms-composer-details' });
    for (const [term, value] of fields) {
      list.append(el('dt', term), el('dd', value));
    }
    return list;
  }

  function sendingLine(choice) {
    return [choice.lineName, choice.from, 'Paired phone'].filter(Boolean).join(' · ');
  }

  function detail(choice, source) {
    return details([['To', `${choice.name} · ${choice.to} · ${choice.method}`],
      ['From', sendingLine(choice)], ['Source', source]]);
  }

  function picker(name, options, selected, change, emptyLabel) {
    const stamp = render;
    const field = el('label', name);
    const select = el('select', '', { 'aria-label': name });
    select.append(el('option', emptyLabel, { value: '' }));
    for (const [value, text] of options) select.append(el('option', text, { value }));
    select.value = selected;
    select.disabled = busy;
    select.addEventListener('change', () => {
      if (stamp !== render || busy || !live()) return;
      notice = '';
      change(select.value);
      draw();
      body.querySelector(`select[aria-label="${name}"]`)?.focus();
    });
    field.append(select);
    return field;
  }

  function drawDraft(actions) {
    const pairs = verified?.pairs ?? [];
    const explicit = verified?.explicitChoice;
    if (!pairs.length) actions.append(button('Check original', act(checkSource)));
    const targets = new Map(pairs.map((c) => [recipientKey(c), `${c.name} · ${c.to} · ${c.method}`]));
    const lines = new Map(pairs.filter((c) => (explicit && !recipient) || recipientKey(c) === recipient)
      .map((c) => [c.line, sendingLine(c)]));
    if (targets.size > 1 || ((explicit || chooseDestination) && targets.size) || (pendingEdit && targets.size && !targets.has(recipient))) body.append(picker('To', targets, recipient, (value) => {
      recipient = value;
      if (!explicit) line = '';
      if (!replacement) draftFor = null;
      uncheckedDraft = null;
      chooseDefaults();
    }, 'Choose a number'));
    const needsLineChoice = explicit || chooseDestination || chooseReplacementLine || (!line && preferredReplacementLine()) || (pendingEdit && !pair());
    if (lines.size > 1 || (needsLineChoice && lines.size)) body.append(picker('From', lines, line, (value) => {
      line = value;
      if (!replacement) draftFor = null;
      uncheckedDraft = null;
      loadWords(pair());
    }, 'Choose a sending line'));
    if (!record.active) drawSavedDraftPicker(unavailableDrafts());
    const choice = pair() ?? uncheckedDraft?.choice;
    if (!choice) return;
    body.append(detail(choice, pair() ? verified.source : uncheckedDraft.source));
    if (!replacement) {
      const drafts = replacementDrafts(choice);
      if (drafts.length) body.append(picker('Draft', drafts, draftFor ?? '', (value) => {
        draftFor = value || null;
        loadWords(choice);
      }, 'Main draft'));
    }
    drawMessage(actions, slotFor(choice), choice, !pendingEdit && !!pair());
  }

  function drawMessage(actions, slot, choice, canReview = false) {
    const stamp = render;
    const field = el('label', 'Message');
    const input = el('textarea', '', { 'aria-label': 'Message', rows: '3', autocomplete: 'off', placeholder: 'Write a text' });
    input.value = words;
    input.disabled = busy;
    field.append(input);
    body.append(field);
    const held = filesFor(slot);
    if (held.length) {
      const list = el('ul', '', { class: 'sms-attachments', 'aria-label': 'Attached PDFs' });
      held.forEach((file, index) => {
        const item = el('li', `${file.name} · application/pdf · ${file.size} bytes · ${file.digest.slice(0, 12)}…`);
        item.append(button('Remove', act(async () => {
          record = await update((current) => {
            const remaining = filesIn(current, slot).filter((_, position) => position !== index);
            return withFiles(current, slot, remaining);
          });
          fileBaselines.set(slot, filesIn(record, slot));
        })));
        list.append(item);
      });
      body.append(list);
    }
    const attachField = el('label', 'Attach PDF');
    const attach = el('input', '', { type: 'file', accept: PDF_MIME, 'aria-label': 'Attach PDF' });
    attach.disabled = busy;
    attach.addEventListener('change', async (event) => {
      if (stamp !== render || busy || !live()) return;
      const chosen = event?.target?.files?.[0];
      if (!chosen) return;
      const read = await readPdfChoice(chosen, filesFor(slot));
      if (!live() || stamp !== render) return;
      if (read.problem) {
        notice = read.problem;
        say(notice);
        return;
      }
      record = await update((current) => withFiles(current, slot, [...filesIn(current, slot), read.file]));
      fileBaselines.set(slot, filesIn(record, slot));
      notice = '';
      redrawDraft();
    });
    attachField.append(attach);
    body.append(attachField, el('p', 'PDF only: up to 2 files, 16,384 bytes each and 32,768 together.', { class: 'sms-attachment-limits' }));
    const check = canReview ? button('Review text', act(reviewDraft), true) : null;
    function enableReview() {
      if (check) check.disabled = busy || !sendable(words, filesFor(slot)) || competingEdits(slot).length > 0 || failedFor(slot).length > 0;
    }
    enableReview();
    input.addEventListener('focus', () => refreshCleanDraft(input, stamp, choice, slot));
    input.addEventListener('input', () => {
      if (stamp !== render || busy || !live()) return;
      words = exactText(input.value);
      notice = textProblem(words);
      say(notice);
      enableReview();
      persistDraft(slot, words);
    });
    if (check) actions.append(check);
    const variants = competingEdits(slot);
    if (variants.length) drawConflicts(slot, variants);
    else if (failedFor(slot).length) {
      body.append(el('p', 'These words are available in this session. Save the draft to keep them.'));
      const edit = edits.get(slot);
      const change = edit?.changes;
      const retry = edit && (failed.get(edit.id) ?? (edit.changes === 0 ? edit.recovered : null));
      actions.append(button('Save draft', act(async () => {
        const sameEdit = edits.get(slot) === edit && edit?.changes === change;
        const copy = sameEdit && retry && restoredText(retry.text) === words ? retry : null;
        persistDraft(slot, copy?.text ?? words, copy);
        await save;
      })));
    }
  }

  async function refreshCleanDraft(input, stamp, choice, slot) {
    if (stamp !== render || busy || edits.has(slot)) return;
    const baseline = baselines.get(slot);
    try {
      const current = await read();
      if (!live() || stamp !== render || busy || edits.has(slot) || baselines.get(slot) !== baseline || input.value !== words) return;
      const previous = draftIn(record, slot);
      const previousFiles = filesIn(record, slot);
      const earlier = choice && !replacement && replacementDrafts(choice);
      record = current;
      if (!same(previous, draftIn(record, slot)) || !same(previousFiles, filesIn(record, slot)) || failedFor(slot).length) {
        const oldWords = words;
        loadSlot(slot);
        if (words !== oldWords || !same(previousFiles, filesFor(slot))) notice = 'Loaded the latest draft from another view.';
        redrawDraft();
      } else if (earlier && !same(earlier, replacementDrafts(choice))) {
        redrawDraft();
      }
    } catch { if (live() && stamp === render) say('The latest saved draft could not be checked.'); }
  }

  function commitDraft(change, retireCopies) {
    return new Promise((resolve, reject) => {
      let next;
      let committed = false;
      function observe(record) {
        if (committed) return;
        committed = true;
        retireCopies();
        resolve(record);
      }
      // Use this write's committed baseline. Reopening peers read the store
      // after the queue advances, independent of this transport's reply.
      update((current) => {
        next = change(current);
        return next;
      }, () => observe(next)).then(observe, reject);
    });
  }

  function persistDraft(slot, text, retry = null) {
    const edit = edits.get(slot) ?? { id: crypto.randomUUID(), key, slot, base: baselines.get(slot) ?? draftIn(record, slot), changes: 0 };
    // Retrying the shown failure does not create a new local edit.
    const change = retry ? edit.changes : ++edit.changes;
    edit.text = text;
    edits.set(slot, edit);
    save = Promise.resolve(writes.get(key)).then(async () => {
      const before = competingEdits(slot);
      let discarded = false;
      let copiesToRetire = [];
      record = await commitDraft((current) => {
        // A presented Save draft retries an exact failed copy. Only genuine
        // input, or a copy still awaiting settlement, can create an edit.
        discarded = !!retry && !isCurrentFailure(retry);
        copiesToRetire = [];
        if (discarded) return current;
        const draft = draftIn(current, slot);
        const conflicts = draft.conflicts.filter((variant) => variant.id !== edit.id);
        // A successful draft write can settle its own retry and any exact
        // failed copies now represented by the saved text.
        const savesMain = draft.text === text || sameDraft(draft, edit.base);
        const savedText = savesMain ? text : draft.text;
        copiesToRetire = failedFor(slot).filter((copy) =>
          copy.id === edit.id || copy === edit.recovered || copy.text === savedText);
        if (savesMain) {
          const version = draft.text === text ? draft.version : crypto.randomUUID();
          return withDraft(current, slot, { version, text, conflicts: conflicts.filter((variant) => variant.text !== text) });
        }
        return withDraft(current, slot, { ...draft, conflicts: [...conflicts, { id: edit.id, text }] });
      }, () => {
        for (const copy of copiesToRetire) retireFailedCopy(copy);
      });
      if (discarded) {
        reloadDiscardedDraft(edit, change);
        return;
      }
      const draft = draftIn(record, slot);
      if (draft.conflicts.some((variant) => variant.id === edit.id)) {
        edit.conflictChange = change;
      } else {
        edit.conflictChange = null;
        edit.base = draft;
        baselines.set(slot, draft);
        if (edit.changes === change && edits.get(slot) === edit) edits.delete(slot);
      }
      const resolvedFailure = copiesToRetire.length > 0;
      if (resolvedFailure && !failedFor(slot).length && !competingEdits(slot).length) notice = textProblem(words);
      if (visibleSlot(slot) && (resolvedFailure || !same(before, competingEdits(slot)))) redrawDraft();
    }).catch(async () => {
      const { id, key, slot, text, base } = edit;
      if (retry && !isCurrentFailure(retry) && edit.changes === change) {
        try {
          record = await store.read(key) ?? EMPTY;
          reloadDiscardedDraft(edit, change);
          return;
        } catch {
          // Keep the read retryable without restoring the discarded copy.
        }
      } else if (!retry) {
        failed.set(id, { id, key, slot, text, base });
      }
      if (visibleSlot(slot)) {
        notice = 'This draft could not be saved. Your edit is kept here for this session.';
        redrawDraft();
      }
    });
    const pending = save;
    writes.set(key, pending);
    void pending.then(() => { if (writes.get(key) === pending) writes.delete(key); });
  }

  function isCurrentFailure(copy) {
    return failed.get(copy.id) === copy && !resolvedCopies.has(copy);
  }

  function reloadDiscardedDraft(edit, change) {
    if (edits.get(edit.slot) !== edit || edit.changes !== change) return;
    edits.delete(edit.slot);
    if (visibleSlot(edit.slot)) {
      loadSlot(edit.slot);
      notice = textProblem(words);
      redrawDraft();
    }
  }

  function visibleSlot(slot) {
    const choice = pair() ?? uncheckedDraft?.choice;
    return live() && (recoveredDraft ? recoveredDraft.slot === slot : choice && slotFor(choice) === slot) && body.querySelector('textarea');
  }

  function redrawDraft() {
    const input = body.querySelector('textarea');
    const focused = input && input === doc.activeElement;
    const caret = focused ? [input.selectionStart, input.selectionEnd, input.selectionDirection] : null;
    draw();
    if (focused) {
      const next = body.querySelector('textarea');
      next?.focus();
      next?.setSelectionRange(...caret);
    }
  }

  function competingEdits(slot, current = record) {
    const draft = draftIn(current, slot);
    const variants = new Map(draft.conflicts.map((edit) => [edit.id, edit]));
    const failures = failedFor(slot);
    for (const edit of failures) {
      if (variants.size || failures.length > 1 || !sameDraft(draft, edit.base)) {
        variants.set(edit.id, { id: edit.id, text: edit.text, failedCopy: edit });
      }
    }
    return [...variants.values()];
  }

  function drawConflicts(slot, variants) {
    const draft = draftIn(record, slot);
    const edit = edits.get(slot);
    const variant = edit && variants.find((entry) => entry.text === edit.text &&
      (entry.id === edit.id || (entry.failedCopy && entry.failedCopy === edit.recovered)));
    const local = variant ? { edit, change: edit.changes, variant } : null;
    const choices = el('div', '', { class: 'sms-composer-body', role: 'group', 'aria-label': 'Draft versions' });
    function option(label, text, action) {
      const actions = el('div', '', { class: 'sms-composer-actions' });
      actions.append(button(action, act(() => settleDraftConflict(slot, draft, variants, text, local))));
      choices.append(el('strong', label), el('p', text || '(Empty draft)', { class: 'sms-composer-words' }), actions);
    }
    choices.append(el('p', 'This draft has competing edits. Choose the words to keep before reviewing.'));
    option('Saved draft', draft.text, 'Keep saved draft');
    for (const edit of variants) option('Other edit', edit.text, 'Use this edit');
    body.append(choices);
  }

  async function settleDraftConflict(slot, draft, variants, text, local) {
    await read();
    let settled = false;
    await commitDraft((current) => {
      const currentVariants = competingEdits(slot, current);
      settled = live() && same(draftIn(current, slot), draft) && same(currentVariants, variants) &&
        variants.every((edit, index) => edit.failedCopy === currentVariants[index].failedCopy);
      return settled ? withDraft(current, slot, { version: crypto.randomUUID(), text, conflicts: [] }) : current;
    }, () => {
      if (!settled) return;
      for (const edit of variants) {
        if (!edit.failedCopy) continue;
        retireFailedCopy(edit.failedCopy);
      }
    });
    record = await read();
    if (!live()) return;
    if (local && edits.get(slot) === local.edit && local.edit.changes === local.change && !failed.has(local.edit.id)) {
      const { edit, change, variant } = local;
      // A peer may have consumed this exact version while the chooser was
      // open. Keep later keystrokes and failure objects from other writes.
      const consumed = variant.failedCopy
        ? resolvedCopies.has(variant.failedCopy)
        : edit.conflictChange === change && !draftIn(record, slot).conflicts.some((entry) => entry.id === edit.id);
      if (consumed) edits.delete(slot);
    }
    loadSlot(slot);
    notice = settled ? textProblem(words) : 'The draft changed again. Check the current versions.';
  }

  async function reviewDraft() {
    const choice = pair();
    if (!choice || pendingEdit) return;
    const slot = slotFor(choice);
    const text = words;
    const baseline = baselines.get(slot);
    record = await read();
    if (!live()) return;
    if (record.active && !replacement) {
      await refreshStatus();
      return;
    }
    const shownFiles = fileBaselines.get(slot);
    if (shownFiles === undefined) {
      fileBaselines.set(slot, filesFor(slot));
    } else if (!same(shownFiles, filesFor(slot))) {
      loadSlot(slot);
      notice = 'The saved draft changed. Check the current words and attached PDFs before reviewing.';
      redrawDraft();
      return;
    }
    let draft = draftIn(record, slot);
    let normalized = true;
    if (draft.text !== text && reviewable(text) && baseline && sameDraft(draft, baseline) && restoredText(draft.text) === text) {
      const expected = keyOf(record.active);
      const next = { version: crypto.randomUUID(), text, conflicts: [] };
      // The textarea displays LF even for a restored CRLF slot. Commit that
      // reviewed value under the original words and version before approving.
      await update((current) => {
        const saved = draftIn(current, slot);
        return live() && keyOf(current.active) === expected && sameDraft(saved, baseline) &&
          same(filesIn(current, slot), fileBaselines.get(slot) ?? []) &&
          !saved.conflicts.length && !failedFor(slot).length ? withDraft(current, slot, next) : current;
      });
      record = await read();
      if (!live()) return;
      draft = draftIn(record, slot);
      normalized = sameDraft(draft, next) && keyOf(record.active) === expected;
      if (normalized) baselines.set(slot, draft);
    }
    if (!normalized || draft.text !== text || competingEdits(slot).length || failedFor(slot).length) {
      edits.delete(slot);
      loadWords(choice);
      notice = 'The saved draft changed. Check the current words before reviewing.';
      return;
    }
    if (sendable(text, filesFor(slot))) {
      review = { choice, source: verified.source, text, origin, version: draft.version,
        attachments: filesFor(slot).map((file) => ({ ...file })),
        predecessor: replacement ? status : null, replacementSource: replacement ? familySource : null };
      notice = '';
    }
  }

  function drawSavedDraftPicker(drafts) {
    if (!drafts.length) return;
    const options = drafts.map(({ slot, choice, preview }) => [slot, `${choice.to} · ${choice.line}${preview ? ` · ${preview}` : ''}`]);
    body.append(picker('Saved drafts', options, recoveredDraft?.slot ?? '', (slot) => {
      const draft = drafts.find((entry) => entry.slot === slot);
      if (draft) openSavedDraft(draft, recoveredDraft?.approval ?? null);
    }, 'Choose a saved draft'));
  }

  function openSavedDraft(draft, approval) {
    recoveredDraft = { ...draft, approval };
    loadSlot(draft.slot);
    notice = textProblem(words);
  }

  async function editRetainedDraft() {
    const previous = record.active;
    const predecessor = displayedIntent;
    await refreshStatus();
    if (!live() || !same(record.active?.input, previous?.input) || displayedIntent !== predecessor) return;
    const drafts = retainedDrafts();
    const draft = (closedDraftUnavailable(previous) && drafts.find(({ slot }) => slot === approvalSlot(previous))) || drafts[0];
    if (!draft) return;
    const current = await fresh();
    if (!await reconcileApproval(previous)) return;
    verified = current;
    openSavedDraft(draft, previous);
  }

  async function closeSavedDraft() {
    const approval = recoveredDraft.approval;
    recoveredDraft = null;
    if (approval || record.active) { await backToStatus(); return; }
    chooseDestination = true;
    recipient = '';
    line = '';
    draftFor = null;
    await restoreDraft();
  }

  function drawSavedDraft(actions) {
    const { slot, choice, approval } = recoveredDraft;
    if (!approval) drawSavedDraftPicker(unavailableDrafts());
    else if (same(approval.input, record.active?.input)) drawSavedDraftPicker(retainedDrafts());
    body.append(details([['Saved number', choice.to], ['Saved sending line ID', choice.line]]));
    if (approval) {
      body.append(el('p', 'Editing this draft does not authorize another text.'));
      if (openOriginal) {
        actions.append(button('Open earlier original', act(() => openExactOriginal(approval, 'historical-route', true))));
      }
    }
    if (!verified?.pairs?.some((pair) => draftSlot(pair) === draftSlot(choice))) {
      const numberAvailable = verified?.pairs?.some((pair) => recipientKey(pair) === recipientKey(choice));
      const reason = verified?.note ? SOURCE_NOTE[verified.note] : numberAvailable
        ? 'Sending line is not verified for this number.' : 'Recipient number is not verified for this original.';
      body.append(el('p', reason));
    }
    drawMessage(actions, slot, null);
    actions.append(button(approval ? 'Back to status' : 'Back to editor', act(closeSavedDraft)));
  }

  // One exact agent proposal for this conversation or matter, read from the
  // install. It is never kept in this browser as an approval: only the install
  // decides, and the decision names the digest shown here.
  async function refreshProposals() {
    if (!proposals || !live()) return;
    const listed = await call('text_action_list', {});
    if (!live()) return;
    const actions = Array.isArray(listed?.actions) ? listed.actions : [];
    const matching = actions.find((one) => sameProposalScope(scope, one));
    if (!matching) {
      if (waiting !== null) {
        waiting = null;
        draw();
      }
      return;
    }
    if (waiting?.action === matching.action && waiting?.digest === matching.digest) return;
    const detail = await call('text_action_get', { action: matching.action });
    if (!live() || detail?.result !== 'action') return;
    waiting = detail;
    draw();
  }

  function drawWaiting() {
    if (!waiting) return;
    const box = el('section', '', { class: 'sms-waiting', 'aria-label': 'Text waiting for your approval' });
    box.append(el('h3', 'Waiting for your approval'));
    box.append(el('p', `${waiting.by} proposes one exact text.`));
    box.append(el('p', `To ${waiting.to} · sending line ID ${waiting.line}`));
    if (waiting.text) box.append(el('p', waiting.text, { class: 'sms-composer-words' }));
    for (const file of waiting.attachments ?? []) {
      box.append(el('p', `${file.name} · ${file.mime} · ${file.size} bytes · ${file.digest}`, { class: 'sms-attachment-reviewed' }));
    }
    box.append(el('p', 'Approving sends exactly this payload through the shared outbox. Denying sends nothing.'));
    const decide = (decision) => act(async () => {
      const proposal = waiting;
      const answer = await call('text_action_decide', {
        action: proposal.action, digest: proposal.digest, decision, request_id: crypto.randomUUID(),
      });
      notice = answer?.description ?? '';
      if (['accepted', 'denied', 'already_decided', 'changed_since', 'unknown_action'].includes(answer?.result)) waiting = null;
      if (answer?.result === 'accepted' && id(answer.status?.intent)) {
        namedIntent = answer.status.intent;
        record = await update((current) => ({ ...current, namedIntent }));
        await refreshNamedStatus();
      }
    });
    const row = el('div', '', { class: 'sms-composer-actions' });
    row.append(button('Approve text', decide('approve'), true), button('Deny text', decide('deny')));
    box.append(row);
    body.append(box);
  }

  async function refreshNamedStatus() {
    if (!namedIntent || !live()) return;
    const answer = await invoke('text_send_status', { intent: namedIntent });
    if (!live()) return;
    namedStatus = answer?.result === 'found' ? answer : null;
    if (namedStatus) notice = statusWords(namedStatus);
    else if (answer?.result === 'not_found') notice = 'The install could not find the status of this approved text.';
  }

  async function cancelIntent(intent) {
    const answer = await invoke('text_send_cancel', { intent, request_id: crypto.randomUUID() });
    notice = answer?.description ?? 'The text could not be cancelled.';
    return answer;
  }

  function canCancel(answer) {
    return answer?.status?.state === 'queued' && answer.status.pickup === null && answer.hold === null;
  }

  function formatTime(value) {
    if (typeof value !== 'string' || !value) return '';
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? value : parsed.toLocaleString();
  }

  function statusTimeFields(answer) {
    const current = answer?.status;
    if (!current) return [];
    const fields = [];
    if (current.accepted_at) fields.push(['Approved', formatTime(current.accepted_at)]);
    if (current.at) fields.push(['Last status change', formatTime(current.at)]);
    if (current.receipt) {
      fields.push(['Receipt recorded', formatTime(current.receipt.at)],
        ['Attempt ID', current.receipt.attempt], ['Phone outcome', statusWords(answer)]);
    }
    return fields;
  }

  function drawNamedQueued(actions) {
    if (!namedIntent || record.active) return;
    body.append(el('p', namedStatus ? statusWords(namedStatus) : 'Checking the approved text…'));
    if (namedStatus?.status) {
      body.append(details([['Sending line ID', namedStatus.status.line], ...statusTimeFields(namedStatus)]));
    }
    actions.append(button('Check status', act(refreshNamedStatus)));
    if (canCancel(namedStatus)) {
      actions.append(button('Cancel text', act(async () => {
        await cancelIntent(namedIntent);
        await refreshNamedStatus();
      })));
    }
  }

  function draw() {
    if (!live()) return;
    const closeFocused = closeButton && doc.activeElement === closeButton;
    const focusInBody = body.contains(doc.activeElement);
    render++;
    const active = record.active;
    const successor = displayedIntent && displayedIntent !== keyOf(active);
    title.textContent = recoveredDraft ? 'Saved draft' : review ? 'Review text' : successor ? replacement ? 'Replacement draft' :
      pendingEdit ? 'Earlier draft' : 'Replacement text approval' : actionName;
    say(notice);
    body.replaceChildren();
    drawWaiting();
    const actions = el('div', '', { class: 'sms-composer-actions' });
    if (!waiting && !review && !recoveredDraft) drawNamedQueued(actions);
    if (recoveredDraft) {
      drawSavedDraft(actions);
    } else if (review) {
      body.append(detail(review.choice, review.source), el('p', review.text, { class: 'sms-composer-words' }));
      const reviewed = review.attachments ?? (() => {
        try { return review.request?.attachments ? JSON.parse(review.request.attachments) : []; } catch { return []; }
      })();
      for (const file of reviewed) {
        body.append(el('p', `${file.name} · ${file.mime} · ${file.size} bytes · ${file.digest}`,
          { class: 'sms-attachment-reviewed' }));
      }
      const send = review.request ? 'Send same request' : 'Send';
      const back = review.request ? 'Back to status' : 'Edit';
      const backAction = review.request ? act(backToStatus, () => body.querySelector('textarea') ?? title) : () => {
        review = null;
        draw();
        (body.querySelector('textarea') ?? title).focus();
      };
      if (review.request) body.append(el('p', 'This sends the original request again with the same words and destination.'));
      actions.append(button(send, act(confirm), true), button(back, backAction));
    } else if (active && !replacement && !pendingEdit) {
      if (!successor) {
        body.append(detail(active.choice, active.source));
        if (statusRead) {
          const receipt = status.status.receipt;
          const saved = el('details', '', { class: 'sms-composer-saved-approval' });
          saved.append(el('summary', receipt ? 'Approved text and receipt' : 'Approved text'),
            el('p', active.input.text, { class: 'sms-composer-words' }));
          const timing = statusTimeFields(status);
          if (timing.length) saved.append(details(timing));
          body.append(saved);
        }
      }
      else if (statusRead) {
        const fields = [['Sending line ID', status.status.line]];
        if (successorOrigin?.intent === displayedIntent) fields.push(['Source', ORIGIN_LABEL[successorOrigin.kind]]);
        body.append(details(fields));
      }
      actions.append(button('Check status', act(refreshStatus)));
      if (statusRead && canCancel(status) && displayedIntent) {
        actions.append(button('Cancel text', act(async () => {
          await cancelIntent(displayedIntent);
          await refreshStatus();
        })));
      }
      if (!active.accepted) {
        body.append(el('p', dispatchOf(active)
          ? 'The original request was approved for dispatch. Later draft edits are kept separately.'
          : 'This approval is still unresolved. You can keep editing the draft.'));
        if (canReviewRequest(active)) actions.append(button('Review original request', act(reviewRequest), true));
        actions.append(button('Edit draft', act(editPendingDraft, () => body.querySelector('textarea') ?? title), true));
        if (openOriginal) actions.append(button('Open original', act(() => openAdmittedOriginal(active))));
      } else {
        if (canReviewReplacement()) actions.append(button('Review again', act(beginReplacement), true));
        else if (statusRead && canReplace(status) && !familySource) body.append(el('p', 'The original for this replacement could not be verified.'));
        if (retainedDrafts().length) actions.append(button('Edit retained draft', act(editRetainedDraft, () => body.querySelector('textarea') ?? title)));
        if (successor) {
          actions.append(button('Edit earlier draft', act(editPendingDraft, () => body.querySelector('textarea') ?? title)));
        }
        if (statusRead && completed(status)) actions.append(button('Write another text', act(finish), true));
        if (statusRead && displayedIntent && openOriginal) actions.append(button('Open original', act(returnToOriginal)));
      }
    } else {
      if (pendingEdit) {
        // Reconciliation and draft writes can refresh record while this
        // editor is still showing the words of a pending linked request.
        const approval = pendingEdit;
        const linkedPending = !approval.accepted && approval.input.replaces;
        const earlier = !linkedPending && !!successor;
        body.append(el('p', earlier ? 'This draft belongs to the earlier approval.' : 'Sending is paused until the earlier approval is resolved.'));
        if (openOriginal && linkedPending) {
          actions.append(button('Open original', act(() => openExactOriginal(approval, 'pending-route', true))));
        } else if (openOriginal && active) {
          actions.append(button(earlier ? 'Open earlier original' : 'Open original',
            act(() => openAdmittedOriginal(active, earlier))));
        }
      }
      drawDraft(actions);
      if (!active && record.completed?.length) {
        for (const kept of record.completed) {
          const label = record.completed.length === 1 ? 'Check previous text'
            : 'Check text from ' + new Date(kept.terminal.status.receipt.at).toLocaleString();
          actions.append(button(label, act(() => reopenCompleted(kept.approval))));
        }
      }
      if (replacement || pendingEdit) actions.append(button('Back to status', act(backToStatus)));
    }
    if (onClose) {
      closeButton = button('Close', () => { destroy(); onClose(); }, false, true);
      actions.append(closeButton);
    }
    body.append(actions);
    if (closeFocused) closeButton.focus({ preventScroll: true });
    else if (focusInBody && !section.contains(doc.activeElement)) title.focus();
  }

  async function checkSource() {
    const next = await fresh();
    if (!live()) return;
    showSource(next);
  }

  function showSource(next) {
    if (!pendingEdit) {
      verified = next;
      if (replacement && replacement === keyOf(record.active) && uncheckedDraft && next.pairs?.length &&
          !next.pairs.some((pair) => draftSlot(pair) === draftSlot(uncheckedDraft.choice))) {
        chooseDestination = !next.pairs.some((pair) => recipientKey(pair) === recipient);
        chooseReplacementLine = true;
        if (chooseDestination) recipient = '';
        line = '';
        uncheckedDraft = null;
      }
      chooseDefaults();
      if (pair()) uncheckedDraft = null;
    } else if (record.active?.accepted) {
      verified = next;
    }
    notice = next.note ? SOURCE_NOTE[next.note] : textProblem(words);
  }

  function clearStatus() {
    status = null;
    statusRead = false;
    approvalMissing = false;
    displayedIntent = null;
    successorOrigin = null;
    familyPath = null;
    familyOrigin = null;
    familySource = null;
    closedSelection = null;
  }

  function checkedReplacementSource(source, original) {
    const mounted = verifiedTarget(lookup.origin, source?.mounted);
    const leaf = verifiedTarget(original, source?.leaf);
    if (!mounted || !leaf || (mounted.kind === 'conversation' && mounted.line !== lookup.sourceLine)) return null;
    if (same(mounted, leaf)) return { mounted, leaf };
    return label(source.alias) ? { mounted, leaf, alias: source.alias } : null;
  }

  async function inspectFamily(active, purpose, path, exactOrigin, observe, keepDraft = false) {
    try {
      if (path && typeof store.inspectSms === 'function' && await store.inspectSms(key,
        { input: active.input, purpose, path, origin: exactOrigin, mount: lookup }, (current, target, source) => {
          if (!live() || !same(current?.active?.input, active.input)) return false;
          return observe(current.active, target, source);
        })) return true;
    } catch {
      // The host could not establish authority for this observation.
    }
    if (purpose === 'status' || purpose === 'route') clearStatus();
    if (purpose === 'status') notice = 'The current approval could not be verified. Check its status again.';
    else if (purpose === 'pending-route') notice = 'The saved original could not be verified.';
    else notice = 'The saved original could not be verified. Check the text status again.';
    if (keepDraft) return false;
    try { return await reconcileApproval(active); } catch { return live(); }
  }

  async function restoreDraft() {
    clearStatus();
    review = null;
    replacement = null;
    recoveredDraft = null;
    chooseReplacementLine = false;
    pendingEdit = null;
    const previousChoice = pair() ?? uncheckedDraft?.choice;
    const next = await fresh();
    if (!live()) return;
    // Keep the draft's slot and baseline together if the second read fails.
    loadWords(previousChoice);
    record = await read();
    if (!live()) return;
    if (record.active) notice = 'The text approval changed. Check its current status.';
    else showSource(next);
  }

  async function reconcileApproval(active) {
    if (!live()) return false;
    record = await read();
    if (!live()) return false;
    if (active && same(record.active?.input, active.input)) return true;
    clearStatus();
    if (record.active) notice = 'The text approval changed. Check its current status.';
    else await restoreDraft();
    return false;
  }

  async function backToStatus() {
    review = null;
    replacement = null;
    recoveredDraft = null;
    chooseReplacementLine = false;
    pendingEdit = null;
    await refreshStatus();
  }

  async function refreshStatus(settlement = null) {
    const previous = record.active;
    await save;
    record = await read();
    if (!live()) return;
    const pending = record.active;
    if (!pending?.accepted && pending?.input.replaces && typeof store.readSmsReplacementDisposition === 'function') {
      settlement = await recoverReplacement(pending) ?? settlement;
      if (!live()) return;
      record = await read();
      if (!live()) return;
    }
    if (!same(record.active?.input, previous?.input)) clearStatus();
    if (!record.active && settlement?.kind === 'refused' && !settlement.restored) {
      const { choice, source, draftFor: savedNamespace } = settlement.approval;
      recipient = recipientKey(choice);
      line = choice.line;
      draftFor = savedNamespace ?? null;
      uncheckedDraft = { choice, source };
    }
    await readStatus();
    if (!live() || !settlement || !same(record.active?.input ?? null, settlement.restored)) return;
    if (record.active && (!statusRead || (settlement.kind === 'refused' && displayedIntent !== settlement.approval.input.replaces))) return;
    const feedback = settlement.kind === 'refused' ? 'The text approval was refused. Your draft is kept.' :
      'The replacement was never accepted. Your draft is kept.';
    notice = record.active && notice ? `${notice} ${feedback}` : feedback;
  }

  async function readStatus() {
    const active = record.active;
    if (!active) { await restoreDraft(); return; }
    statusRead = false;
    approvalMissing = false;
    displayedIntent = null;
    familyPath = null;
    familyOrigin = null;
    familySource = null;
    closedSelection = null;
    const original = active.input.intent;
    let next = original;
    const seen = new Set();
    const path = [];
    let familyHold = null;
    while (live() && !seen.has(next) && seen.size < 32) {
      seen.add(next);
      const answer = await invoke('text_send_status', { intent: next });
      if (!await reconcileApproval(active)) return;
      const current = record;
      const projection = statusOf(answer, next, next === original ? active.input : null);
      if (answer?.result !== 'found' || !projection || !Object.hasOwn(answer, 'hold') ||
          !Object.hasOwn(answer, 'retry') || !Object.hasOwn(answer, 'replaced_by')) {
        const missing = next === original && answer?.result === 'not_found';
        if (missing && !current.active.accepted) {
          path.push({ intent: next, answer });
          await inspectFamily(active, 'status', path, null, (approval, _target, source) => {
            approvalMissing = approval.accepted ? false : source?.pending === true ? 'exact' : 'unresolved';
            familyPath = approvalMissing ? path : null;
            notice = approvalMissing ? 'The install has no status for this request yet. The approval remains unresolved.' :
              'The install could not find the status of this approved text.';
            return true;
          });
          return;
        }
        notice = missing ? 'The install could not find the status of this approved text.' :
          answer?.result === 'not_allowed' ? 'Access to text status was denied.' : 'The text status could not be checked.';
        return;
      }
      path.push({ intent: next, answer });
      familyHold ??= answer.hold;
      if (next === original && !current.active.accepted) {
        if (active.input.replaces) {
          notice = 'The status does not verify this exact request. The approval remains unresolved.';
          return;
        }
        await update((latest) => same(latest.active?.input, active.input)
          ? { ...latest, active: { ...latest.active, accepted: true, rollback: null } } : latest);
        if (!await reconcileApproval(active)) return;
      }
      if (id(answer.replaced_by)) {
        next = answer.replaced_by;
        continue;
      }
      if (answer.replaced_by !== null) break;
      if (status?.status.intent === next && status.status.version > projection.version) break;
      let exactOrigin = null;
      if (next !== original) {
        const source = await invoke('text_send_origin', { intent: next });
        if (!await reconcileApproval(active)) return;
        if (source?.result !== 'found' || !originInput(source.origin)) break;
        exactOrigin = source.origin;
      }
      const selection = next === original && REPLACEABLE.has(projection.state) ? await fresh() : null;
      if (!live()) return;
      await inspectFamily(active, 'status', path, exactOrigin, (approval, _target, source) => {
        successorOrigin = exactOrigin ? { intent: next, kind: exactOrigin.kind } : null;
        familySource = checkedReplacementSource(source, exactOrigin ?? savedOrigin(approval.input));
        closedSelection = selection;
        // Keep the observed status answers intact for the authority guard.
        status = familyHold && !answer.hold ? { ...answer, hold: familyHold } : answer;
        displayedIntent = next;
        statusRead = true;
        familyPath = path;
        familyOrigin = exactOrigin;
        notice = next === original ? statusWords(status) : `A newer approval replaced this text. ${statusWords(status)}`;
        return true;
      });
      return;
    }
    notice = 'The current text status could not be verified.';
  }

  function canReviewReplacement() {
    if (!statusRead || !familySource || typeof store.sendSmsReplacement !== 'function' || !canReplace(status)) return false;
    if (displayedIntent === keyOf(record.active)) return !!closedSelection?.pairs?.length;
    // Effects admits a fresh link after a definitive non-send when no retry
    // has won, and checks that race again when the replacement lands.
    return status.status.state === 'not_sent' || status.status.pickup === null;
  }

  async function beginReplacement() {
    const original = keyOf(record.active);
    const intent = displayedIntent;
    await refreshStatus();
    if (!live() || displayedIntent !== intent || keyOf(record.active) !== original || !canReviewReplacement()) return;
    const previous = record.active;
    const successor = intent !== original;
    chooseDestination = false;
    chooseReplacementLine = successor && ['stopped', 'not_sent'].includes(status.status.state);
    recipient = successor ? '' : recipientKey(previous.choice);
    line = chooseReplacementLine ? '' : successor ? status.status.line : previous.choice.line;
    replacement = intent;
    draftFor = successor ? intent : previous.draftFor ?? null;
    uncheckedDraft = successor ? null : { choice: previous.choice, source: previous.source };
    await checkSource();
    const choice = pair();
    if (!live() || !choice || !reviewable(words)) return;
    const competingLine = successor && verified.pairs.some((other) => recipientKey(other) === recipient && other.line !== choice.line);
    if (!competingLine) await reviewDraft();
  }

  async function editPendingDraft() {
    const active = record.active;
    const successor = displayedIntent && displayedIntent !== keyOf(active);
    if (!await reconcileApproval(active)) {
      if (live() && record.active) await backToStatus();
      return;
    }
    if (record.active.accepted && !successor) return;
    pendingEdit = active;
    draftFor = active.draftFor ?? null;
    verified = null;
    uncheckedDraft = { choice: active.choice, source: active.source };
    recipient = recipientKey(active.choice);
    line = active.choice.line;
    loadWords(active.choice);
    const slot = approvalSlot(active);
    if (!Object.hasOwn(record.drafts, slot) && !edits.has(slot)) {
      // A pending linked envelope already keeps the exact words. Let its
      // settlement reconstruct the missing version unless real input wins.
      words = restoredText(active.input.text);
      if (!active.input.replaces) persistDraft(slot, active.input.text);
    }
    await checkSource();
  }

  function canReviewRequest(active) {
    if (!active || active.accepted || !approvalMissing || !same(active.origin, origin)) return false;
    if (active.input.replaces && approvalMissing !== 'exact') return false;
    if (dispatchOf(active)) return true;
    const slot = approvalSlot(active);
    const draft = draftIn(record, slot);
    return draft.text === active.input.text && !draft.conflicts.length && !failedFor(slot).length;
  }

  async function eligibleRecovery(active) {
    await refreshStatus();
    if (!live() || !same(record.active?.input, active.input) || !canReviewRequest(record.active)) return null;
    const selection = await fresh();
    if (!live()) return null;
    const match = selection.pairs?.find((choice) => same(choice, active.choice));
    if (!match || selection.source !== active.source) {
      notice = SOURCE_NOTE[selection.note ?? 'changed'];
      return null;
    }
    record = await read();
    if (!live() || !same(record.active?.input, active.input) || !canReviewRequest(record.active)) return null;
    return dispatchOf(record.active) ?? draftIn(record, approvalSlot(active));
  }

  async function reviewRequest() {
    const active = record.active;
    if (!active) return;
    const draft = await eligibleRecovery(active);
    if (!draft) return;
    review = { choice: active.choice, source: active.source, text: active.input.text, version: draft.version, request: active.input };
    notice = '';
  }

  async function confirmRequest(snapshot) {
    const active = record.active;
    if (!same(active?.input, snapshot.request)) { review = null; return; }
    const draft = await eligibleRecovery(active);
    review = null;
    if (!draft) return;
    const slot = approvalSlot(active);
    record = await update((current) => {
      if (!live() || !same(current.active?.input, snapshot.request) || current.active.accepted || dispatchOf(current.active)) return current;
      const saved = draftIn(current, slot);
      if (!sameDraft(saved, snapshot) || saved.conflicts.length || failedFor(slot).length) return current;
      return { ...current, active: { ...current.active, dispatch: { input: snapshot.request, version: snapshot.version } } };
    });
    if (!live()) return;
    const decision = dispatchOf(record.active);
    if (record.active?.accepted || !decision || decision.version !== snapshot.version || !same(decision.input, snapshot.request)) {
      notice = 'The draft changed or the approval was resolved. Check before reviewing the original request again.';
      return;
    }
    await sendApproval(decision.input);
  }

  async function confirm() {
    const snapshot = review;
    if (!snapshot) return;
    if (snapshot.request) { await confirmRequest(snapshot); return; }
    if (!sendable(snapshot.text, snapshot.attachments ?? [])) return;
    const previous = record.active;
    if (replacement) {
      await refreshStatus();
      if (!live() || keyOf(record.active) !== keyOf(previous) ||
          displayedIntent !== replacement || !canReviewReplacement() || !same(status, snapshot.predecessor) ||
          !same(familySource, snapshot.replacementSource)) {
        if (live() && statusRead && canReplace(status)) notice = 'The approval or original changed. Check before reviewing again.';
        review = null;
        replacement = null;
        chooseReplacementLine = false;
        return;
      }
    }
    await writes.get(key);
    if (!live()) return;
    const received = await fresh();
    if (!live() || review !== snapshot) return;
    const renewingSuccessor = replacement && replacement !== keyOf(previous);
    const match = received.pairs?.find((choice) => draftSlot(choice) === draftSlot(snapshot.choice));
    if (!same(match, snapshot.choice) || received.source !== snapshot.source) {
      review = null;
      uncheckedDraft = renewingSuccessor ? null : { choice: snapshot.choice, source: snapshot.source };
      showSource(received);
      notice = SOURCE_NOTE[received.note ?? 'changed'];
      return;
    }
    const { line, phone, sender_binding, to, revision } = match;
    const slot = slotFor(match);
    const input = {
      ...snapshot.origin, line, phone, sender_binding, to, revision, text: snapshot.text, confirm: true,
      intent: crypto.randomUUID().replaceAll('-', ''), request_id: crypto.randomUUID(),
      ...(snapshot.attachments?.length ? { attachments: JSON.stringify(snapshot.attachments) } : {}),
      ...(replacement ? { replaces: replacement } : {}),
    };
    const active = { choice: match, source: snapshot.source, origin, input, draftVersion: snapshot.version, draftFor,
      rollback: replacement ? previous : null, accepted: false,
      ...(replacement && { replacementProof: { scope: lookup, path: familyPath, source: familySource, choice: match } }) };
    record = await update((current) => {
      const draft = draftIn(current, slot);
      const expected = replacement ? keyOf(previous) : null;
      if (!live() || keyOf(current.active) !== expected || (replacement && !same(current.active?.input, previous?.input)) ||
          draft.conflicts.length || failedFor(slot).length || !sameDraft(draft, snapshot) ||
          !same(filesIn(current, slot), snapshot.attachments ?? [])) return current;
      const { namedIntent: _oldNamed, ...rest } = current;
      return { ...rest, active };
    });
    const claimed = keyOf(record.active) === input.intent;
    if (claimed) {
      namedIntent = null;
      namedStatus = null;
    }
    review = null;
    replacement = null;
    chooseReplacementLine = false;
    if (!live()) return;
    if (!claimed) {
      const approvalChanged = keyOf(record.active) !== keyOf(previous);
      clearStatus();
      await refreshStatus();
      if (!live() || (approvalChanged && record.active)) return;
      notice = 'This draft or approval changed. Review the current text again.';
      return;
    }
    await sendApproval(input);
  }

  async function recoverReplacement(active) {
    let disposition;
    try { disposition = await store.readSmsReplacementDisposition(key, active.input); }
    catch { return null; }
    if (!live() || !same(disposition?.input, active.input)) return null;
    if (disposition.result === 'kept') {
      return settleApproval(active.input, disposition.answer);
    }
    return disposition.result === 'not_admitted' ? settleApproval(active.input, null, true) : null;
  }

  async function settleApproval(input, answer, unlanded = false) {
    const accepted = answer?.result === 'accepted' && !!statusOf(answer, input.intent, input);
    const refused = KEPT_REFUSAL.has(answer?.result) && answer.answer_kept !== false;
    if (!accepted && !refused && !unlanded) return null;
    let settlement = null;
    record = await update((current) => {
      settlement = null;
      const approval = current.active;
      if (!same(approval?.input, input) || approval.accepted) return current;
      const predecessor = approval.rollback;
      const anchor = approval.replacementProof?.path?.[0]?.intent;
      let retained = current;
      if (input.replaces) {
        if (!accepted && (!predecessor?.accepted || (anchor && predecessor.input.intent !== anchor))) return current;
        if (approval.choice?.line !== input.line || approval.choice?.to !== input.to) return current;
        const slot = approvalSlot(approval);
        if (!storedDraftKey(slot)) return current;
        // An older record may hold its only copy in the immutable input.
        // Preserve it in the same transaction as settlement, without reviving
        // an intentionally empty draft or overwriting a newer version. An
        // accepted copy belongs to the version that the request consumed.
        if (!Object.hasOwn(current.drafts, slot)) {
          if (typeof input.text !== 'string') return current;
          const version = accepted ? consumedDraft(approval).version : crypto.randomUUID();
          retained = withDraft(current, slot, { version, text: input.text, conflicts: [] });
        }
      }
      if (accepted) return { ...retained, active: { ...approval, accepted: true, rollback: null } };
      const reused = predecessor && predecessor.input.intent === input.replaces &&
        approvalSlot(predecessor) === approvalSlot(approval) && sameDraft(consumedDraft(predecessor), consumedDraft(approval));
      settlement = { kind: refused ? 'refused' : 'unlanded', approval, restored: predecessor?.input ?? null };
      return { ...retained, active: reused ? { ...predecessor, retainedOnRefusal: true } : predecessor };
    });
    return settlement;
  }

  async function sendApproval(input) {
    clearStatus();
    say('Recording your approval…');
    let answer;
    if (input.replaces) {
      const proof = record.active?.replacementProof;
      try {
        if (proof && typeof store.sendSmsReplacement === 'function') answer = await store.sendSmsReplacement(key, input, proof, live);
      } catch { /* Read the exact disposition if the dispatch reply was lost. */ }
    } else answer = await invoke('text_send', input);
    const settlement = await settleApproval(input, answer);
    if (!live()) return;
    await refreshStatus(settlement);
    if (live() && !record.active?.accepted && same(record.active?.input, input)) {
      if (answer?.result === 'not_allowed') notice = 'Permission was denied for this call. The approval remains unresolved.';
      if (answer?.result === 'invalid_input') notice = 'The install rejected this call’s input. The approval remains unresolved.';
    }
  }

  async function reopenCompleted(approval) {
    record = await update((current) => {
      const kept = current.completed?.find((one) => same(one.approval.input, approval.input));
      if (!live() || current.active || !kept) return current;
      return { ...current, active: kept.approval, completed: current.completed.filter((one) => one !== kept) };
    });
    if (live() && record.active) await backToStatus();
  }

  async function finish() {
    const active = record.active;
    const terminal = displayedIntent;
    await refreshStatus();
    if (!live() || !statusRead || displayedIntent !== terminal || keyOf(record.active) !== keyOf(active) || !completed(status)) return;
    const finalized = typeof store.finalizeSms === 'function' && await store.finalizeSms(key, { input: active.input, terminal: status, mount: lookup }, (current) => {
      const accepted = current?.active;
      if (!live() || !accepted?.accepted || !same(accepted.input, active.input)) return current;
      const slot = approvalSlot(accepted);
      const draft = draftIn(current, slot);
      const previous = (current.completed ?? []).filter(({ approval }) => keyOf(approval) !== keyOf(accepted));
      const next = { ...current, active: null, completed: [...previous, { approval: accepted, terminal: status }] };
      // A successor read does not reveal its words. Only clear the exact
      // consumed local draft and its files when this editor can identify its
      // own send and neither its words nor its attachments changed since.
      // Other drafts and threads keep their files untouched.
      const sentFiles = consumedFiles(accepted);
      if (terminal !== accepted.input.intent || sentFiles === null ||
          !sameDraft(draft, consumedDraft(accepted)) || !same(filesIn(current, slot), sentFiles)) return next;
      return withFiles(
        withDraft(next, slot, { version: crypto.randomUUID(), text: '', conflicts: draft.conflicts }),
        slot,
        [],
      );
    });
    if (!live()) return;
    if (!finalized) {
      await refreshStatus();
      if (live() && statusRead && completed(status)) {
        notice = `${notice} The approval and draft remain in place until release can be verified.`;
      }
      return;
    }
    record = await read();
    if (record.active) {
      await refreshStatus();
      return;
    }
    draftFor = null;
    await restoreDraft();
  }

  function openVerifiedOriginal(original, target, savedTarget) {
    const route = verifiedTarget(original, target);
    if (!route || (savedTarget && !same(route, savedTarget))) {
      notice = 'The saved original could not be verified.';
      return true;
    }
    openOriginal(savedOrigin(originInput(original)), route);
    return true;
  }

  function openExactOriginal(active, purpose, keepDraft = false) {
    // The edit-only action uses its captured approval without refreshing the
    // current family or leaving the draft on refusal.
    if (keepDraft) clearStatus();
    const original = savedOrigin(active.input);
    const pending = purpose === 'pending-route';
    return inspectFamily(active, purpose, [], original, (approval, target) =>
      (!pending || !approval.accepted) && openLocalOriginal(approval, original, target,
        pending ? approval.replacementProof?.source?.mounted : undefined), keepDraft);
  }

  function openLocalOriginal(approval, original, target, savedTarget) {
    if (same(originInput(original), approval.origin)) return openVerifiedOriginal(original, target, savedTarget);
    notice = 'The saved original could not be read.';
    return true;
  }

  async function openSavedOriginal() {
    const active = record.active;
    const intent = displayedIntent;
    const path = familyPath;
    const answer = await invoke('text_send_origin', { intent });
    if (!await reconcileApproval(active) || displayedIntent !== intent) return false;
    const original = answer?.result === 'found' ? answer.origin : null;
    const found = originInput(original);
    if (!found || (keyOf(active) === intent && !same(found, active.origin))) {
      notice = 'The saved original could not be read.';
      return true;
    }
    return inspectFamily(active, 'route', path, original, (_approval, target) => openVerifiedOriginal(original, target));
  }

  function openUnresolvedOriginal(active) {
    if (active.input.replaces) {
      // An earlier absence can change while the independently verified
      // original stays the same. Do not recheck it when rendering this result.
      if (approvalMissing) {
        clearStatus();
        notice = 'The approval remains unresolved.';
      }
      return openExactOriginal(active, 'pending-route');
    }
    const original = savedOrigin(active.input);
    return inspectFamily(active, 'route', familyPath, original, (approval, target) =>
      !approval.accepted && openLocalOriginal(approval, original, target));
  }

  async function reopenCurrentOriginal() {
    if (!live() || !record.active) return;
    await backToStatus();
    if (!live() || !record.active) return;
    let handled = true;
    if (statusRead && displayedIntent) handled = await openSavedOriginal();
    else if (approvalMissing) handled = await openUnresolvedOriginal(record.active);
    if (!handled && live() && record.active) await backToStatus();
  }

  async function returnToOriginal() {
    if (!await openSavedOriginal()) await reopenCurrentOriginal();
  }

  async function openAdmittedOriginal(active, earlier = false) {
    if (earlier) {
      if (await reconcileApproval(active)) await openExactOriginal(active, 'historical-route');
      return;
    }
    if (active.input.replaces && !active.accepted) {
      // Opening a pending original must never run disposition recovery, even
      // if the saved request or its authority changed since rendering.
      await openUnresolvedOriginal(active);
      return;
    }
    if (await reconcileApproval(active)) {
      if (approvalMissing && !record.active.accepted && await openUnresolvedOriginal(active)) return;
    }
    await reopenCurrentOriginal();
  }

  function destroy() {
    dead = true;
    section.remove();
  }

  draw();
  const ready = act(async () => {
    record = await read();
    if (!live()) return;
    namedIntent = id(record.namedIntent) ? record.namedIntent : null;
    if (record.active) await refreshStatus();
    else await checkSource();
    if (namedIntent && !record.active) await refreshNamedStatus();
    await refreshProposals();
  }, () => null)();
  return { ready, destroy, focus: () => { if (live()) title.focus(); } };
}
