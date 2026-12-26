import { reachKey } from './reach.ts';
import { hasFields, isRecord, isText, isUtcTime } from './record-fields.ts';
import { isProviderId } from './source-message.ts';
import { isId } from './who.ts';

export const SMS_PICKUP_WINDOW_MS = 15 * 60 * 1_000;
export const SMS_MAX_TEXT_BYTES = 2_048;
export const SMS_MAX_PARTS = 32;
// A picture text carries at most this many files, each and all together no
// larger than this. The door reads a 65,536-byte body, so the base64url form of
// the largest allowed set, with the longest text beside it, must fit there.
export const SMS_MAX_FILES = 2;
export const SMS_MAX_FILE_BYTES = 16_384;
export const SMS_MAX_FILES_BYTES = 32_768;
export const SMS_FILE_MIME = 'application/pdf';
// The longest base64url of the files allowed together, and room for their
// JSON names, digests, MIME and size fields.
export const SMS_MAX_ATTACHMENTS_TEXT = 44_800;

export type SmsSendingIdentity = Readonly<{
  line: string;
  phone: string;
  sender_binding: string;
}>;

const SENDING_IDENTITY_FIELDS = ['line', 'phone', 'sender_binding'] as const;

function hasSendingIdentity(value: Record<string, unknown>): value is Record<string, unknown> & SmsSendingIdentity {
  return isId(value.line) && isId(value.phone) && isId(value.sender_binding);
}

// Compare approved work with the current, separately enabled identity provided
// by the caller. Historical receipt checks use the originally accepted identity.
export function matchesSmsSendingIdentity(confirmed: SmsSendingIdentity, current: unknown): boolean {
  return isRecord(current) && hasFields(current, SENDING_IDENTITY_FIELDS) && hasSendingIdentity(current) &&
    confirmed.line === current.line && confirmed.phone === current.phone && confirmed.sender_binding === current.sender_binding;
}

export type SmsOrigin =
  | Readonly<{ kind: 'conversation'; thread: string; message?: never }>
  | Readonly<{ kind: 'conversation'; message: string; thread?: never }>
  | Readonly<{ kind: 'brief_text'; matter: string; message: string; thread: string | null }>
  | Readonly<{ kind: 'call'; matter?: string; call: string }>;

export type SmsIntent = Readonly<SmsSendingIdentity & {
  id: string;
  to: string;
  text: string;
  origin: SmsOrigin;
  revision: string;
  // The ordered files of a picture text, absent when there are none, so an
  // earlier approval of words alone keeps its exact fingerprint.
  attachments?: readonly SmsFile[];
}>;

export function isSmsOrigin(value: unknown): value is SmsOrigin {
  if (!isRecord(value)) {
    return false;
  }
  if (hasFields(value, ['kind', 'matter', 'call'])) {
    return value.kind === 'call' && isId(value.matter) && isId(value.call);
  }
  if (hasFields(value, ['kind', 'call'])) {
    return value.kind === 'call' && isId(value.call);
  }
  if (hasFields(value, ['kind', 'matter', 'message', 'thread'])) {
    return value.kind === 'brief_text' && isId(value.matter) && isId(value.message) &&
      (value.thread === null || isProviderId(value.thread));
  }
  if (hasFields(value, ['kind', 'thread'])) {
    return value.kind === 'conversation' && isProviderId(value.thread);
  }
  return hasFields(value, ['kind', 'message']) && value.kind === 'conversation' && isId(value.message);
}

// Like checked many-line text with keep_space, after line endings are normalised.
const SMS_TEXT_CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f]/;
const utf8 = new TextEncoder();

export function isSmsText(value: unknown): value is string {
  return isText(value) && value.length <= SMS_MAX_TEXT_BYTES && utf8.encode(value).length <= SMS_MAX_TEXT_BYTES &&
    value.trim() !== '' && !SMS_TEXT_CONTROL.test(value);
}

// One ordered attachment of an approved text. `data` is the exact bytes, as
// unpadded base64url; `digest` is their SHA-256 in lowercase hex and `size`
// their count. Only a PDF travels, and `smsFileBytes` checks that it reads as
// one, at its start and end, without trusting the name or MIME alone.
export type SmsFile = Readonly<{
  name: string;
  mime: typeof SMS_FILE_MIME;
  size: number;
  digest: string;
  data: string;
}>;

const FILE_FIELDS = ['name', 'mime', 'size', 'digest', 'data'] as const;
const BASE64URL = /^[A-Za-z0-9_-]*$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;

// The exact bytes of a checked file, or null when it is not one.
export function smsFileBytes(value: unknown): Uint8Array | null {
  if (!isRecord(value) || !hasFields(value, FILE_FIELDS) || value.mime !== SMS_FILE_MIME ||
      typeof value.name !== 'string' || value.name.length === 0 || value.name.length > 120 ||
      /[\u0000-\u001f\u007f]/.test(value.name) ||
      typeof value.size !== 'number' || !Number.isSafeInteger(value.size) || value.size <= 0 ||
      value.size > SMS_MAX_FILE_BYTES ||
      typeof value.digest !== 'string' || !SHA256_HEX.test(value.digest) ||
      typeof value.data !== 'string' || !BASE64URL.test(value.data) ||
      value.data.length !== Math.ceil((value.size * 4) / 3)) {
    return null;
  }
  let binary: string;
  try {
    const plain = value.data.replaceAll('-', '+').replaceAll('_', '/');
    binary = atob(plain + '='.repeat((4 - (plain.length % 4)) % 4));
  } catch {
    return null;
  }
  if (binary.length !== value.size) {
    return null;
  }
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  const head = new TextDecoder().decode(bytes.subarray(0, 5));
  const tail = new TextDecoder().decode(bytes.subarray(Math.max(0, bytes.length - 64)));
  return head === '%PDF-' && tail.includes('%%EOF') ? bytes : null;
}

export function isSmsFile(value: unknown): value is SmsFile {
  return smsFileBytes(value) !== null;
}

// An ordered set of files, none over the limits of all of them together.
export function areSmsFiles(value: unknown): value is readonly SmsFile[] {
  return Array.isArray(value) && value.length <= SMS_MAX_FILES && value.every(isSmsFile) &&
    value.reduce((total, file) => total + file.size, 0) <= SMS_MAX_FILES_BYTES;
}

// The exact ordered files, byte for byte and in order.
export function sameSmsFiles(first: readonly SmsFile[], next: readonly SmsFile[]): boolean {
  return first.length === next.length && first.every((file, index) => {
    const other = next[index]!;
    return file.name === other.name && file.mime === other.mime && file.size === other.size &&
      file.digest === other.digest && file.data === other.data;
  });
}

// The bytes must be the ones the approval named, not merely some PDF.
export async function smsFileDigestMatches(file: SmsFile): Promise<boolean> {
  const bytes = smsFileBytes(file);
  if (bytes === null) {
    return false;
  }
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(hash, (byte) => byte.toString(16).padStart(2, '0')).join('') === file.digest;
}

const NANP_DIAL_STRING = /^(?:(?:\+|(?:011|00) ?)?1[ .-]?)?(?:\d{10}|\d{3}([ .-])\d{3}\1\d{4}|\(\d{3}\) ?\d{3}[ .-]?\d{4})$/;
const INTERNATIONAL_DIAL_STRING = /^(?:\+|(?:011|00) ?)[1-9]\d{7,14}$/;
const LONDON_DIAL_STRING = /^(?:\+|(?:011|00) ?)44 20 \d{4} \d{4}$/;

// Pass one number from verified recipient evidence. A group label or list of
// participants has no number here.
export function smsNumberOf(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const number = value.trim().replace(/^tel:/i, '').trim();
  if (!NANP_DIAL_STRING.test(number) && !INTERNATIONAL_DIAL_STRING.test(number) && !LONDON_DIAL_STRING.test(number)) {
    return null;
  }
  const key = reachKey(number);
  if (!key.startsWith('e164:')) {
    return null;
  }
  const canonical = key.slice('e164:'.length);
  return canonical.startsWith('+1') && !/^\+1[2-9]\d{9}$/.test(canonical) ? null : canonical;
}

const INTENT_FIELDS = ['id', ...SENDING_IDENTITY_FIELDS, 'to', 'text', 'origin', 'revision'] as const;

export function isSmsIntent(value: unknown): value is SmsIntent {
  if (!isRecord(value) ||
      !hasFields(value, Object.hasOwn(value, 'attachments') ? [...INTENT_FIELDS, 'attachments'] : INTENT_FIELDS) ||
      !isId(value.id) || !hasSendingIdentity(value) || !isId(value.revision) ||
      typeof value.to !== 'string' || smsNumberOf(value.to) !== value.to || !isSmsOrigin(value.origin)) {
    return false;
  }
  const files = value.attachments ?? [];
  return areSmsFiles(files) && (files.length > 0 || !Object.hasOwn(value, 'attachments')) &&
    (isSmsText(value.text) || (value.text === '' && files.length > 0));
}

// Compare two checked intents. The original request ID is checked at the door.
export function isSameSmsIntent(first: SmsIntent, next: SmsIntent): boolean {
  if (first.id !== next.id || first.line !== next.line || first.phone !== next.phone ||
      first.sender_binding !== next.sender_binding || first.to !== next.to ||
      first.text !== next.text || first.revision !== next.revision ||
      !sameSmsFiles(first.attachments ?? [], next.attachments ?? [])) {
    return false;
  }
  const a = first.origin;
  const b = next.origin;
  if (a.kind === 'call') {
    return b.kind === 'call' && a.matter === b.matter && a.call === b.call;
  }
  if (a.kind === 'brief_text') {
    return b.kind === 'brief_text' && a.matter === b.matter && a.message === b.message && a.thread === b.thread;
  }
  return b.kind === 'conversation' && a.thread === b.thread && a.message === b.message;
}

export type SmsAcceptance = Readonly<SmsSendingIdentity & {
  intent: string;
  accepted_at: string;
}>;

export type SmsSenderRevocation = Readonly<SmsSendingIdentity & {
  state: 'revoked';
  source_revision: string;
}>;

type SmsPreAdoptionStop = Readonly<{ at: string; source_revision: string }>;

// A trusted read of the acceptance and its durable pre-adoption stop, if any.
export type SmsAdoptionFence = Readonly<SmsAcceptance & { stop: SmsPreAdoptionStop | null }>;

// Read both from the same committed install state before reserving or adopting.
export type SmsHandoffState = Readonly<{ fence: SmsAdoptionFence; status: SmsStatus; findRetiredAttempt?: SmsAttemptLookup }>;

function sameAcceptance(first: SmsAcceptance, next: SmsAcceptance): boolean {
  return first.intent === next.intent && first.line === next.line && first.phone === next.phone &&
    first.sender_binding === next.sender_binding && first.accepted_at === next.accepted_at;
}

export type SmsJobPart = string | SmsFile;

export type SmsReservedJob = Readonly<SmsAcceptance & {
  attempt: string;
  retry_of: string | null;
  claimed_at: string;
  expires_at: string;
  to: string;
  parts: readonly [SmsJobPart, ...SmsJobPart[]];
}>;

const RESERVED_JOB_FIELDS = [
  'intent', ...SENDING_IDENTITY_FIELDS, 'accepted_at', 'attempt', 'retry_of', 'claimed_at', 'expires_at', 'to', 'parts',
] as const;

function isAttemptDecision(attempt: unknown, retryOf: unknown): boolean {
  return isId(attempt) && (retryOf === null || (isId(retryOf) && retryOf !== attempt));
}

export function isSmsReservedJob(value: unknown): value is SmsReservedJob {
  if (!isRecord(value) || !hasFields(value, RESERVED_JOB_FIELDS) || !hasSendingIdentity(value) ||
      !isId(value.intent) || !isAttemptDecision(value.attempt, value.retry_of) ||
      typeof value.to !== 'string' || smsNumberOf(value.to) !== value.to ||
      !isUtcTime(value.accepted_at) || !isUtcTime(value.claimed_at) || !isUtcTime(value.expires_at) ||
      !Array.isArray(value.parts) || !isPartCount(value.parts.length) || Reflect.ownKeys(value.parts).length !== value.parts.length + 1) {
    return false;
  }
  const accepted = Date.parse(value.accepted_at);
  const expires = Date.parse(value.expires_at);
  const claimed = Date.parse(value.claimed_at);
  if (expires !== accepted + SMS_PICKUP_WINDOW_MS || claimed < accepted) {
    return false;
  }
  let text = '';
  let files = 0;
  let fileBytes = 0;
  for (let index = 0; index < value.parts.length; index++) {
    const part = Object.getOwnPropertyDescriptor(value.parts, index);
    if (part === undefined || !Object.hasOwn(part, 'value')) {
      return false;
    }
    if (typeof part.value === 'string') {
      // The words come first; a file after one and words after a file would be
      // two orders of the same payload.
      if (files > 0 || !isText(part.value) || text.length + part.value.length > SMS_MAX_TEXT_BYTES) {
        return false;
      }
      text += part.value;
    } else {
      if (!isSmsFile(part.value) || files === SMS_MAX_FILES) {
        return false;
      }
      files++;
      fileBytes += part.value.size;
    }
  }
  return fileBytes <= SMS_MAX_FILES_BYTES && (files > 0 ? text === '' || isSmsText(text) : isSmsText(text));
}

// Effects supplies the stored approved intent, current handoff state and exact
// part plan. A retry names the closed attempt from the owner's retry decision.
export function reserveSmsJob(intent: SmsIntent, handoff: SmsHandoffState, attempt: string, claimed_at: string,
  parts: readonly string[], retry_of: string | null = null): SmsReservedJob | null {
  const { fence, status } = handoff;
  const { intent: acceptedIntent, line, phone, sender_binding, accepted_at } = fence;
  if (fence.stop !== null || !isSmsIntent(intent) || intent.id !== acceptedIntent || intent.line !== line || intent.phone !== phone ||
      intent.sender_binding !== sender_binding || !isStatusForAcceptance(status, fence) ||
      !canClaimAfter(status, attempt, retry_of, claimed_at, handoff.findRetiredAttempt)) {
    return null;
  }
  const expires_at = new Date(Date.parse(accepted_at) + SMS_PICKUP_WINDOW_MS).toISOString();
  // The phone supplies the split of the words it will hand to the carrier; the
  // approved files follow it in their exact order.
  const job = { intent: acceptedIntent, line, phone, sender_binding, accepted_at, attempt, retry_of, claimed_at,
    expires_at, to: intent.to, parts: [...parts, ...(intent.attachments ?? [])] };
  if (!isSmsReservedJob(job)) {
    return null;
  }
  const text = job.parts.filter((part): part is string => typeof part === 'string').join('');
  const files = job.parts.filter((part): part is SmsFile => typeof part !== 'string');
  return text === intent.text && sameSmsFiles(files, intent.attachments ?? []) ? job : null;
}

export type SmsJobAck = Readonly<{ intent: string; attempt: string; phone: string; digest: string }>;

// The phone emits this only after saving the job. The digest compares saved
// data with the reservation. The caller still authenticates the phone.
export async function acknowledgeSmsJob(saved: unknown): Promise<SmsJobAck | null> {
  if (!isSmsReservedJob(saved)) {
    return null;
  }
  const encoded = utf8.encode(JSON.stringify(RESERVED_JOB_FIELDS.map((field) => saved[field])));
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', encoded));
  const digest = Array.from(hash, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return { intent: saved.intent, attempt: saved.attempt, phone: saved.phone, digest };
}

export type SmsPickup = Readonly<SmsSendingIdentity & {
  intent: string;
  attempt: string;
  retry_of: string | null;
  claimed_at: string;
  adopted_at: string;
  part_count: number;
}>;

// The install records adoption only after the phone has durably saved the job.
export function isSmsPickup(value: unknown, accepted: SmsAcceptance): value is SmsPickup {
  if (!isRecord(value) ||
      !hasFields(value, ['intent', ...SENDING_IDENTITY_FIELDS, 'attempt', 'retry_of', 'claimed_at', 'adopted_at', 'part_count']) ||
      !isId(value.intent) || value.intent !== accepted.intent || !hasSendingIdentity(value) ||
      value.line !== accepted.line || value.phone !== accepted.phone || value.sender_binding !== accepted.sender_binding ||
      !isAttemptDecision(value.attempt, value.retry_of) || !isPartCount(value.part_count) ||
      !isUtcTime(value.claimed_at) || !isUtcTime(value.adopted_at) || !isUtcTime(accepted.accepted_at)) {
    return false;
  }
  const claimTime = Date.parse(value.claimed_at);
  const adoptionTime = Date.parse(value.adopted_at);
  const acceptedTime = Date.parse(accepted.accepted_at);
  return claimTime >= acceptedTime && adoptionTime >= claimTime;
}

// Effects passes its retained reservation and any already committed pickup.
// The install conditionally commits a first pickup against its live clock.
export async function smsPickupForAck(job: unknown, ack: unknown, handoff: SmsHandoffState,
  at: string, committed: unknown): Promise<SmsPickup | null> {
  const { fence, status } = handoff;
  if (fence.stop !== null || !isSmsReservedJob(job) || !sameAcceptance(job, fence) || !isUtcTime(at) ||
      !isRecord(ack) || !hasFields(ack, ['intent', 'attempt', 'phone', 'digest']) ||
      ack.intent !== job.intent || ack.attempt !== job.attempt || ack.phone !== job.phone) {
    return null;
  }
  const { intent, line, phone, sender_binding, attempt, retry_of, claimed_at } = job;
  const part_count = job.parts.length;
  const digest = ack.digest;
  const expected = await acknowledgeSmsJob(job);
  if (expected === null || digest !== expected.digest) {
    return null;
  }
  if (committed !== null) {
    return isSmsPickup(committed, fence) && committed.attempt === attempt && committed.retry_of === retry_of && committed.claimed_at === claimed_at &&
      committed.part_count === part_count ? committed : null;
  }
  if (!isStatusForAcceptance(status, fence) || Date.parse(at) < Date.parse(status.at) ||
      !canClaimAfter(status, attempt, retry_of, claimed_at, handoff.findRetiredAttempt)) {
    return null;
  }
  const pickup = { intent, line, phone, sender_binding, attempt, retry_of, claimed_at, adopted_at: at, part_count };
  return isSmsPickup(pickup, fence) ? pickup : null;
}

type SmsPartEvidence = Readonly<{ index: number } & (
  | { send: 'unknown' | 'sent'; delivery: boolean }
  | { send: 'not_sent'; delivery: false }
)>;

export type SmsReceiptEvidence = Readonly<{
  intent: string;
  line: string;
  attempt: string;
  phone: string;
  parts: 'not_submitted' | readonly [SmsPartEvidence, ...SmsPartEvidence[]];
}>;

// Only the install stamps an authenticated observation.
export type SmsReceipt = Readonly<SmsReceiptEvidence & { at: string }>;

export type SmsJob = Readonly<SmsAcceptance & {
  protocol: 2;
  attempt: string;
  expires_at: string;
  to: string;
  text: string;
}>;

const JOB_FIELDS = ['protocol', 'intent', ...SENDING_IDENTITY_FIELDS, 'accepted_at', 'attempt', 'expires_at', 'to', 'text'] as const;

export function isSmsJob(value: unknown): value is SmsJob {
  return isRecord(value) && hasFields(value, JOB_FIELDS) && value.protocol === 2 && hasSendingIdentity(value) &&
    isId(value.intent) && isId(value.attempt) && typeof value.to === 'string' && smsNumberOf(value.to) === value.to &&
    isUtcTime(value.accepted_at) && isUtcTime(value.expires_at) &&
    Date.parse(value.expires_at) === Date.parse(value.accepted_at) + SMS_PICKUP_WINDOW_MS && isSmsText(value.text);
}

export async function smsHash(value: unknown): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', utf8.encode(JSON.stringify(value))));
  return Array.from(hash, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function smsJobDigest(job: SmsJob): Promise<string> {
  return smsHash(JOB_FIELDS.map((field) => job[field]));
}

export function checkSmsEvidence(input: unknown, identity: Pick<SmsReceiptEvidence, 'intent' | 'attempt' | 'line' | 'phone'>,
  count: number): { evidence: SmsReceiptEvidence; state: 'sent' | 'not_sent' | 'unknown' } | null {
  if (!isRecord(input) || !hasFields(input, RECEIPT_EVIDENCE_FIELDS) || !isPartCount(count) ||
      input.intent !== identity.intent || input.attempt !== identity.attempt || input.line !== identity.line || input.phone !== identity.phone) return null;
  if (input.parts === 'not_submitted') return { evidence: { ...identity, parts: input.parts }, state: 'not_sent' };
  if (!Array.isArray(input.parts) || input.parts.length !== count || Reflect.ownKeys(input.parts).length !== count + 1) return null;
  const parts: SmsPartEvidence[] = [];
  for (let index = 0; index < count; index++) {
    const field = Object.getOwnPropertyDescriptor(input.parts, index);
    if (field === undefined || !Object.hasOwn(field, 'value') || !isPartEvidence(field.value, index)) return null;
    const { send, delivery } = field.value;
    parts.push({ index, send, delivery } as SmsPartEvidence);
  }
  const [first, ...rest] = parts;
  if (first === undefined) return null;
  const state = parts.every(({ send }) => send === 'sent') ? 'sent' : parts.every(({ send }) => send === 'not_sent') ? 'not_sent' : 'unknown';
  return { evidence: { ...identity, parts: [first, ...rest] }, state };
}

const RECEIPT_EVIDENCE_FIELDS = ['intent', 'line', 'attempt', 'phone', 'parts'] as const;
const RECEIPT_FIELDS = [...RECEIPT_EVIDENCE_FIELDS, 'at'] as const;

function isPartCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= SMS_MAX_PARTS;
}

function isPartEvidence(value: unknown, index: number): value is SmsPartEvidence {
  return isRecord(value) && hasFields(value, ['index', 'send', 'delivery']) && value.index === index &&
    ((value.send === 'unknown' || value.send === 'sent') && typeof value.delivery === 'boolean' ||
      value.send === 'not_sent' && value.delivery === false);
}

type ReceiptState = 'unknown' | 'partial' | 'awaiting_send_confirmation' | 'not_sent' | 'sent' | 'delivered';

function readReceiptEvidence(value: Record<string, unknown>, pickup: SmsPickup): ReceiptState | null {
  if (value.intent !== pickup.intent || value.line !== pickup.line || value.attempt !== pickup.attempt || value.phone !== pickup.phone) {
    return null;
  }
  if (value.parts === 'not_submitted') {
    return 'not_sent';
  }
  const parts = value.parts;
  if (!Array.isArray(parts) || parts.length !== pickup.part_count || Reflect.ownKeys(parts).length !== parts.length + 1) {
    return null;
  }
  let failed = 0;
  let sent = 0;
  let delivered = 0;
  let positive = 0;
  for (let index = 0; index < parts.length; index++) {
    const part = Object.getOwnPropertyDescriptor(parts, index);
    if (part === undefined || !Object.hasOwn(part, 'value') || !isPartEvidence(part.value, index)) {
      return null;
    }
    if (part.value.send === 'not_sent') failed++;
    if (part.value.send === 'sent') sent++;
    if (part.value.delivery) delivered++;
    if (hasPositiveProof(part.value)) positive++;
  }
  if (failed === parts.length) {
    return 'not_sent';
  }
  if (sent === parts.length) {
    return delivered === parts.length ? 'delivered' : 'sent';
  }
  if (positive === parts.length) {
    return 'awaiting_send_confirmation';
  }
  return positive > 0 ? 'partial' : 'unknown';
}

// The caller has checked the pickup against the install's acceptance.
function readReceipt(value: unknown, pickup: SmsPickup): { state: ReceiptState; at: number } | null {
  if (!isRecord(value) || !hasFields(value, RECEIPT_FIELDS) || !isUtcTime(value.at)) {
    return null;
  }
  const at = Date.parse(value.at);
  const state = readReceiptEvidence(value, pickup);
  return state !== null && at >= Date.parse(pickup.adopted_at) ? { state, at } : null;
}

function isReceiptForPickup(value: unknown, pickup: SmsPickup): value is SmsReceipt {
  return readReceipt(value, pickup) !== null;
}

export function isSmsReceipt(value: unknown, pickup: unknown, accepted: SmsAcceptance): value is SmsReceipt {
  return isSmsPickup(pickup, accepted) && isReceiptForPickup(value, pickup);
}

export function observeSmsReceipt(evidence: unknown, pickup: unknown, accepted: SmsAcceptance, at: string): SmsReceipt | null {
  if (!isRecord(evidence) || !hasFields(evidence, RECEIPT_EVIDENCE_FIELDS)) {
    return null;
  }
  const observed = { ...evidence, at };
  return isSmsReceipt(observed, pickup, accepted) ? observed : null;
}

type SmsReceiptUpdate =
  | { result: 'invalid' }
  | { result: 'keep' | 'accepted'; receipt: SmsReceipt }
  | { result: 'conflict'; receipt: SmsReceipt; conflict: SmsReceipt };

function hasPositiveProof(part: SmsPartEvidence): boolean {
  return part.send === 'sent' || part.delivery;
}

function mergePart(before: SmsPartEvidence, after: SmsPartEvidence): SmsPartEvidence | null {
  if ((before.send === 'not_sent' && hasPositiveProof(after)) || (after.send === 'not_sent' && hasPositiveProof(before))) {
    return null;
  }
  const send = before.send === 'unknown' ? after.send : before.send;
  const delivery = before.delivery || after.delivery;
  if (send === before.send && delivery === before.delivery) {
    return before;
  }
  return send === 'not_sent' ? { index: before.index, send, delivery: false } : { index: before.index, send, delivery };
}

// Merge evidence for one adopted pickup. Only the caller can persist a hold
// and fence every attempt of the intent when the result is a conflict.
export function reconcileSmsReceipt(previous: unknown, next: unknown, pickup: unknown, accepted: SmsAcceptance): SmsReceiptUpdate {
  if (!isSmsPickup(pickup, accepted) || !isReceiptForPickup(next, pickup) ||
      (previous !== null && !isReceiptForPickup(previous, pickup))) {
    return { result: 'invalid' };
  }
  if (previous === null) {
    return { result: 'accepted', receipt: next };
  }
  if (previous.parts === 'not_submitted' || next.parts === 'not_submitted') {
    // Per-part evidence proves a claim. Only an open journal can close as never submitted.
    return previous.parts === next.parts ? { result: 'keep', receipt: previous } :
      { result: 'conflict', receipt: previous, conflict: next };
  }
  const at = Date.parse(next.at) > Date.parse(previous.at) ? next.at : previous.at;
  const first = mergePart(previous.parts[0], next.parts[0]);
  if (first === null) {
    return { result: 'conflict', receipt: previous, conflict: next };
  }
  const parts: [SmsPartEvidence, ...SmsPartEvidence[]] = [first];
  let changed = first !== previous.parts[0];
  for (let index = 1; index < previous.parts.length; index++) {
    const merged = mergePart(previous.parts[index], next.parts[index]);
    if (merged === null) {
      return { result: 'conflict', receipt: previous, conflict: next };
    }
    parts.push(merged);
    changed ||= merged !== previous.parts[index];
  }
  return changed ? { result: 'accepted', receipt: { ...previous, at, parts } } : { result: 'keep', receipt: previous };
}

export type SmsApprovalClosure = Readonly<{ reason: 'elapsed' | 'time_unverified'; at: string }>;

export type SmsStatus = Readonly<SmsAcceptance & {
  expires_at: string;
  at: string;
  version: number;
  approval_closure?: SmsApprovalClosure;
} & (
  | { state: 'queued' | 'expired' | 'confirmation_needed' | 'stopped' | 'cancelled'; pickup: null; receipt: null; conflict: null }
  | { state: 'sending'; pickup: SmsPickup; receipt: null; conflict: null }
  | { state: Exclude<ReceiptState, 'not_sent'>; pickup: SmsPickup; receipt: SmsReceipt; conflict: null }
  | { state: 'not_sent'; pickup: SmsPickup; receipt: SmsReceipt; conflict: null; closed_at: string }
  | { state: 'conflict'; pickup: SmsPickup; receipt: SmsReceipt; conflict: SmsReceipt }
)>;

const STATUS_FIELDS = [
  'intent', ...SENDING_IDENTITY_FIELDS, 'accepted_at', 'expires_at', 'at', 'version', 'state', 'pickup', 'receipt', 'conflict',
] as const;
const CLOSED_STATUS_FIELDS = [...STATUS_FIELDS, 'closed_at'] as const;

// Check one snapshot for internal consistency. Apply it through reconcileSmsStatus.
export function isSmsStatus(value: unknown): value is SmsStatus {
  if (!isRecord(value)) return false;
  const base = Object.hasOwn(value, 'closed_at') ? CLOSED_STATUS_FIELDS : STATUS_FIELDS;
  const hasClosure = Object.hasOwn(value, 'approval_closure');
  if (!hasFields(value, hasClosure ? [...base, 'approval_closure'] : base) ||
      !isId(value.intent) || !hasSendingIdentity(value) || !isUtcTime(value.accepted_at) || !isUtcTime(value.expires_at) ||
      !isUtcTime(value.at) || typeof value.version !== 'number' || !Number.isSafeInteger(value.version) || value.version < 1) {
    return false;
  }
  const at = Date.parse(value.at);
  const accepted = Date.parse(value.accepted_at);
  const expires = Date.parse(value.expires_at);
  const closure = value.approval_closure;
  if (hasClosure && (!isRecord(closure) || !hasFields(closure, ['reason', 'at']) || closure.at !== value.at ||
      !((value.state === 'expired' && closure.reason === 'elapsed') ||
        (value.state === 'confirmation_needed' && closure.reason === 'time_unverified')))) return false;
  if (expires !== accepted + SMS_PICKUP_WINDOW_MS || (!hasClosure && at < accepted) ||
      (Object.hasOwn(value, 'closed_at') !== (value.state === 'not_sent')) ||
      (value.state !== 'conflict' && value.conflict !== null)) {
    return false;
  }
  if (value.state === 'queued' || value.state === 'expired' || value.state === 'confirmation_needed' || value.state === 'stopped' ||
      value.state === 'cancelled') {
    return value.pickup === null && value.receipt === null &&
      (value.state === 'confirmation_needed' ? hasClosure : value.state !== 'expired' || hasClosure || at >= expires);
  }
  const bound = {
    intent: value.intent, line: value.line, phone: value.phone, sender_binding: value.sender_binding, accepted_at: value.accepted_at,
  };
  if (!isSmsPickup(value.pickup, bound) || Date.parse(value.pickup.adopted_at) > at) {
    return false;
  }
  if (value.state === 'conflict') {
    const update = reconcileSmsReceipt(value.receipt, value.conflict, value.pickup, bound);
    return update.result === 'conflict' && Date.parse(update.receipt.at) <= at && Date.parse(update.conflict.at) <= at;
  }
  if (value.receipt === null) {
    return value.state === 'sending';
  }
  if (value.state === 'not_sent' && (!isUtcTime(value.closed_at) ||
      Date.parse(value.closed_at) < Date.parse(value.pickup.adopted_at) || Date.parse(value.closed_at) > at)) {
    return false;
  }
  const evidence = readReceipt(value.receipt, value.pickup);
  return evidence !== null && evidence.at <= at && value.state === evidence.state;
}

type SmsStatusUpdate =
  | { result: 'invalid' | 'conflict' | 'refresh' }
  | { result: 'keep' | 'accepted'; status: SmsStatus };

// Effects emits this with the two exact projections of the durable change.
export type SmsStatusTransition = Readonly<{
  intent: string;
  kind: 'retry' | 'older_attempt_conflict';
  from_version: number;
  to_version: number;
  from_attempt: string;
  to_attempt: string;
}>;

type SmsClosedStatus = Extract<SmsStatus, { state: 'not_sent' }>;

// Return the final accepted non-send projection of an attempt retired through
// this version. Null is verified absence. Undefined means history is unavailable.
export type SmsAttemptLookup = (attempt: string, throughVersion: number) => SmsClosedStatus | null | undefined;

function isStatusForAcceptance(value: unknown, accepted: SmsAcceptance): value is SmsStatus {
  return isSmsStatus(value) && sameAcceptance(value, accepted);
}

export type SmsSubmissionJournal = Readonly<{ pickup: SmsPickup } & (
  | { state: 'open' | 'claimed' }
  | { state: 'closed'; receipt: SmsReceiptEvidence }
)>;

function isTerminalReceiptEvidence(value: unknown, pickup: SmsPickup): value is SmsReceiptEvidence {
  return isRecord(value) && hasFields(value, RECEIPT_EVIDENCE_FIELDS) && readReceiptEvidence(value, pickup) === 'not_sent';
}

function isJournalForPickup(journal: unknown, pickup: SmsPickup, accepted: SmsAcceptance): journal is SmsSubmissionJournal {
  if (!isRecord(journal) ||
      !hasFields(journal, Object.hasOwn(journal, 'receipt') ? ['state', 'pickup', 'receipt'] : ['state', 'pickup']) ||
      !isSmsPickup(journal.pickup, accepted) || !samePickup(pickup, journal.pickup)) {
    return false;
  }
  return journal.state === 'closed' ? isTerminalReceiptEvidence(journal.receipt, pickup) :
    (journal.state === 'open' || journal.state === 'claimed') && !Object.hasOwn(journal, 'receipt');
}

// Use a claimed journal here only when its submission outcome is indeterminate.
export function observeSmsJournal(journal: unknown, pickup: unknown, accepted: SmsAcceptance, at: string): SmsReceipt | null {
  if (!isSmsPickup(pickup, accepted) || !isJournalForPickup(journal, pickup, accepted)) {
    return null;
  }
  if (journal.state === 'closed') {
    return observeSmsReceipt(journal.receipt, pickup, accepted, at);
  }
  if (journal.state !== 'claimed') {
    return null;
  }
  const { intent, line, phone, attempt } = pickup;
  const parts = Array.from({ length: pickup.part_count }, (_, index) => ({ index, send: 'unknown', delivery: false }));
  return observeSmsReceipt({ intent, line, phone, attempt, parts }, pickup, accepted, at);
}

type SmsSubmissionAction =
  | { kind: 'claim'; sender: unknown }
  | { kind: 'close_unsubmitted' }
  | { kind: 'close_unsent'; receipt: unknown };

// Apply only to a trusted journal initialized at adoption. Commit against that
// same journal and the live handoff guards before submitting or emitting proof.
export function planSmsSubmission(journal: unknown, handoff: SmsHandoffState,
  action: SmsSubmissionAction): SmsSubmissionJournal | null {
  const { fence, status } = handoff;
  if (fence.stop !== null || !isStatusForAcceptance(status, fence) ||
      (status.state !== 'sending' && status.state !== 'unknown') || !isJournalForPickup(journal, status.pickup, fence)) {
    return null;
  }
  const { pickup } = journal;
  if (action.kind === 'claim') {
    return journal.state === 'open' && status.state === 'sending' && matchesSmsSendingIdentity(pickup, action.sender) ?
      { pickup, state: 'claimed' } : null;
  }
  if (action.kind === 'close_unsubmitted') {
    const { intent, line, phone, attempt } = pickup;
    const receipt = { intent, line, phone, attempt, parts: 'not_submitted' } satisfies SmsReceiptEvidence;
    return journal.state === 'open' && status.state === 'sending' ?
      { pickup, state: 'closed', receipt } : null;
  }
  const { receipt } = action;
  return journal.state === 'claimed' && isTerminalReceiptEvidence(receipt, pickup) && receipt.parts !== 'not_submitted' ?
    { pickup, state: 'closed', receipt } : null;
}

export type SmsPreAdoptionStopPlan = Readonly<{
  expected_version: number;
  fence: SmsAdoptionFence & { stop: SmsPreAdoptionStop };
  status: SmsStatus & { state: 'stopped' };
}>;

// Effects may publish the status only after committing both records against
// the exact Source revision, still-queued version and absence of adoption.
export function planSmsPreAdoptionStop(previous: unknown, fence: SmsAdoptionFence, source: unknown,
  at: string): SmsPreAdoptionStopPlan | null {
  if (fence.stop !== null || !isStatusForAcceptance(previous, fence) || previous.state !== 'queued' ||
      !isRecord(source) || !hasFields(source, [...SENDING_IDENTITY_FIELDS, 'state', 'source_revision']) ||
      source.state !== 'revoked' || !isId(source.source_revision) || source.line !== fence.line ||
      source.phone !== fence.phone || source.sender_binding !== fence.sender_binding || !isUtcTime(at) ||
      !Number.isSafeInteger(previous.version + 1)) {
    return null;
  }
  const stopped = Date.parse(at);
  if (stopped < Date.parse(previous.at)) {
    return null;
  }
  return {
    expected_version: previous.version,
    fence: { ...fence, stop: { at, source_revision: source.source_revision } },
    status: { ...previous, at, version: previous.version + 1, state: 'stopped' },
  };
}

// Intent, line, phone and binding already match the saved acceptance.
function samePickup(first: SmsPickup | null, next: SmsPickup | null): boolean {
  if (first === null || next === null) {
    return first === next;
  }
  return first.attempt === next.attempt && first.retry_of === next.retry_of && first.claimed_at === next.claimed_at &&
    first.adopted_at === next.adopted_at && first.part_count === next.part_count;
}

// Both receipts were checked against the same pickup, including part indices.
function sameReceipt(first: SmsReceipt | null, next: SmsReceipt | null): boolean {
  if (first === null || next === null) {
    return first === next;
  }
  if (first.at !== next.at) {
    return false;
  }
  if (first.parts === 'not_submitted' || next.parts === 'not_submitted') {
    return first.parts === next.parts;
  }
  for (let index = 0; index < first.parts.length; index++) {
    if (first.parts[index].send !== next.parts[index].send || first.parts[index].delivery !== next.parts[index].delivery) {
      return false;
    }
  }
  return true;
}

function canClaimAfter(status: SmsStatus, attempt: string, retryOf: string | null, claimedAt: string,
  findRetiredAttempt?: SmsAttemptLookup): boolean {
  return (status.state === 'queued' && retryOf === null) ||
    (status.state === 'not_sent' && retryOf === status.pickup.attempt && retryOf !== attempt &&
    Date.parse(claimedAt) >= Date.parse(status.closed_at) && findRetiredAttempt?.(attempt, status.version) === null);
}

function permitsAttemptChange(previous: SmsStatus, next: SmsStatus, transition: unknown,
  findRetiredAttempt?: SmsAttemptLookup): boolean {
  if (!isRecord(transition) || !hasFields(transition, ['intent', 'kind', 'from_version', 'to_version', 'from_attempt', 'to_attempt']) ||
      previous.pickup === null || next.pickup === null || previous.pickup.attempt === next.pickup.attempt ||
      previous.state === 'conflict' || transition.intent !== next.intent ||
      transition.from_version !== previous.version || transition.to_version !== next.version ||
      transition.from_attempt !== previous.pickup.attempt || transition.to_attempt !== next.pickup.attempt) {
    return false;
  }
  if (transition.kind === 'retry') {
    return previous.state === 'not_sent' && next.state === 'sending' &&
      Date.parse(next.pickup.adopted_at) >= Date.parse(previous.at) &&
      canClaimAfter(previous, next.pickup.attempt, next.pickup.retry_of, next.pickup.claimed_at, findRetiredAttempt);
  }
  if (transition.kind !== 'older_attempt_conflict' || next.state !== 'conflict') {
    return false;
  }
  const retired = findRetiredAttempt?.(next.pickup.attempt, previous.version);
  return isStatusForAcceptance(retired, next) && retired.state === 'not_sent' &&
    retired.version < previous.version && samePickup(retired.pickup, next.pickup) &&
    Date.parse(retired.closed_at) <= Date.parse(previous.pickup.claimed_at) &&
    Date.parse(retired.at) <= Date.parse(previous.pickup.adopted_at) && sameReceipt(retired.receipt, next.receipt);
}

// Ordinary progress, including the first adoption from queued to sending.
// A change between two pickups uses the retry or older-conflict edge above.
const STATUS_TRANSITIONS: Readonly<Record<SmsStatus['state'], readonly SmsStatus['state'][]>> = {
  queued: ['queued', 'expired', 'confirmation_needed', 'stopped', 'cancelled', 'sending'],
  expired: ['expired'],
  confirmation_needed: ['confirmation_needed'],
  stopped: ['stopped'],
  cancelled: ['cancelled'],
  sending: ['sending', 'unknown', 'not_sent', 'partial', 'awaiting_send_confirmation', 'sent', 'delivered', 'conflict'],
  unknown: ['unknown', 'not_sent', 'partial', 'awaiting_send_confirmation', 'sent', 'delivered', 'conflict'],
  not_sent: ['not_sent', 'conflict'],
  partial: ['partial', 'awaiting_send_confirmation', 'sent', 'delivered', 'conflict'],
  awaiting_send_confirmation: ['awaiting_send_confirmation', 'sent', 'delivered', 'conflict'],
  sent: ['sent', 'delivered', 'conflict'],
  delivered: ['delivered', 'conflict'],
  conflict: ['conflict'],
};

// Consume status projections from the install. Incoming receipt evidence goes
// through reconcileSmsReceipt before the install projects a status.
export function reconcileSmsStatus(previous: unknown, next: unknown, accepted: SmsAcceptance,
  transition?: unknown, findRetiredAttempt?: SmsAttemptLookup): SmsStatusUpdate {
  if (!isStatusForAcceptance(next, accepted) || (previous !== null && !isStatusForAcceptance(previous, accepted))) {
    return { result: 'invalid' };
  }
  if (previous === null) {
    return next.version === 1 && next.state === 'queued' && next.at === accepted.accepted_at && transition === undefined ?
      { result: 'accepted', status: next } : { result: 'refresh' };
  }
  if (next.version < previous.version) {
    return { result: 'keep', status: previous };
  }
  const sameAdoption = samePickup(previous.pickup, next.pickup);
  if (next.version === previous.version) {
    return sameAdoption && previous.expires_at === next.expires_at && previous.at === next.at && previous.state === next.state &&
      previous.approval_closure?.reason === next.approval_closure?.reason &&
      (previous.state !== 'not_sent' || (next.state === 'not_sent' && next.closed_at === previous.closed_at)) &&
      sameReceipt(previous.receipt, next.receipt) && sameReceipt(previous.conflict, next.conflict) ?
      { result: 'keep', status: previous } : { result: 'conflict' };
  }
  if ((next.approval_closure === undefined && Date.parse(next.at) < Date.parse(previous.at)) ||
      (next.state === 'not_sent' && previous.state === 'not_sent' && sameAdoption && next.closed_at !== previous.closed_at)) {
    return { result: 'conflict' };
  }
  if ((previous.state === 'expired' || previous.state === 'confirmation_needed') &&
      (next.state !== previous.state || next.at !== previous.at ||
        next.approval_closure?.reason !== previous.approval_closure?.reason)) {
    return { result: 'conflict' };
  }
  if (previous.state === 'stopped' && (next.state !== 'stopped' || next.at !== previous.at)) {
    return { result: 'conflict' };
  }
  if (previous.state === 'conflict' &&
      (!sameAdoption || !sameReceipt(previous.receipt, next.receipt) || !sameReceipt(previous.conflict, next.conflict))) {
    return { result: 'conflict' };
  }
  if (next.version !== previous.version + 1) {
    return { result: 'refresh' };
  }
  if (previous.pickup !== null && !sameAdoption) {
    return permitsAttemptChange(previous, next, transition, findRetiredAttempt) ?
      { result: 'accepted', status: next } : { result: 'conflict' };
  }
  if (transition !== undefined || !STATUS_TRANSITIONS[previous.state].includes(next.state) ||
      (previous.pickup === null && next.pickup !== null &&
        (next.pickup.retry_of !== null || Date.parse(next.pickup.adopted_at) < Date.parse(previous.at))) ||
      (next.state === 'not_sent' && previous.state !== 'not_sent' && next.closed_at !== next.at)) {
    return { result: 'conflict' };
  }
  if (previous.receipt !== null &&
      (next.receipt === null || Date.parse(next.receipt.at) < Date.parse(previous.receipt.at) ||
        (next.state === 'conflict' && !sameReceipt(previous.receipt, next.receipt)) ||
        reconcileSmsReceipt(next.receipt, previous.receipt, next.pickup, accepted).result !== 'keep')) {
    return { result: 'conflict' };
  }
  return { result: 'accepted', status: next };
}
