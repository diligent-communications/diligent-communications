import { bytesOfLetters } from '../../../contracts/operation.ts';
import type { Operation, Work } from '../../../contracts/operation.ts';
import { isId } from '../../../contracts/who.ts';
import { readAttachment } from '../../connections/src/attachments.ts';
import { referenceRefusal } from '../../connections/src/connections.ts';
import type { Connections } from '../../connections/src/connections.ts';
import { isPartId, PART_ID_LIMIT } from '../../connections/src/mail-words.ts';
import { stillTrue } from '../../store/src/store.ts';
import type { Store } from '../../store/src/store.ts';
import { messageById } from './sources.ts';

// The most of one file this disposable fixture reads. It is far below Gmail's
// own limit so a test's invented original is small and exact.
const MAX_BYTES = 4096;
const REVISION = /^[0-9a-f]{64}$/;
const BEFORE_EXPIRY = `strftime('%Y-%m-%dT%H:%M:%fZ', 'now') < ?`;

// This operation is only installed by a disposable fixture. Its fixed binding
// belongs to that fixture, outside request input and the application registry.
export const fixtureAttachmentReadOperation = {
  name: 'fixture_attachment_read', part: 'sources',
  meaning: 'Read the exact attachment bound to this disposable fixture and agent.',
  level: 'prepare', changes: false, request_id: false,
  input: {
    message: { kind: 'text', max: 64, required: true, meaning: "Diligent's exact source message ID." },
    part: { kind: 'text', min: 0, max: PART_ID_LIMIT, required: true, meaning: 'The exact attachment part ID.' },
    revision: { kind: 'text', min: 64, max: 64, required: true, meaning: 'The expected SHA-256 of the complete original bytes, in lowercase hexadecimal.' },
  },
  results: {
    original: 'The bound revision was verified and is returned as base64url.',
    stale_revision: 'The requested or retrieved revision does not match.',
    missing: 'The bound original or attachment part is gone.',
    expired: 'The fixture scope has expired.',
    unsupported: 'The fixture cannot return this attachment.',
  },
} as const satisfies Operation;

// One disposable binding: the one agent, source message, mailbox, provider
// message, part and revision it may read, until it expires. It is never taken
// from a request, and nothing of it is kept.
export type FixtureAttachmentScope = Readonly<{
  agent: string;
  message: string;
  account: string;
  provider_id: string;
  part: string;
  revision: string;
  expires_at: string;
}>;

const FIELDS = ['agent', 'message', 'account', 'provider_id', 'part', 'revision', 'expires_at'] as const;

// The binding a Host gives this fixture, read from one value outside every
// request: an object with exactly these fields, or nothing at all. A value
// that is not exactly one scope is no binding, so the read is refused.
export function fixtureScope(value: unknown): FixtureAttachmentScope | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const given = value as Record<string, unknown>;
  if (Object.keys(given).length !== FIELDS.length || !FIELDS.every((field) => typeof given[field] === 'string')) return null;
  const scope = given as Record<(typeof FIELDS)[number], string>;
  if (![scope.agent, scope.message, scope.account].every(isId)) return null;
  if (scope.provider_id === '' || scope.provider_id.length > 200 || !isPartId(scope.part)) return null;
  if (!REVISION.test(scope.revision)) return null;
  const expires = new Date(scope.expires_at);
  return Number.isNaN(expires.getTime()) ? null : { ...scope, expires_at: expires.toISOString() };
}

const denied = { result: 'not_allowed', description: 'This call is outside the fixture scope.' };
const stale = { result: 'stale_revision', description: 'The requested or retrieved revision does not match.' };
const missing = { result: 'missing', description: 'The bound original or attachment part is gone.' };
const expired = { result: 'expired', description: 'The fixture scope has expired.' };
const unsupported = { result: 'unsupported', description: `The fixture needs a file with a known size of at most ${MAX_BYTES} bytes.` };
const unavailable = { result: 'unavailable', description: 'The fixture could not read the complete original.' };

// The SHA-256 of some bytes, in the lowercase hexadecimal the binding names.
async function revisionOf(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

// The work behind the fixture operation, bound to one scope or to none. With
// none it refuses every call: the operation is installed but does nothing.
export function fixtureAttachmentReadWork(store: Store, connections: Connections, binding: FixtureAttachmentScope | null): { fixture_attachment_read: Work } {
  const scope = binding === null ? null : { ...binding, expires_at: new Date(binding.expires_at).toISOString() };
  return {
    async fixture_attachment_read({ caller, input }) {
      const { message, part, revision } = input;
      if (!isId(message) || !isPartId(part) || typeof revision !== 'string' || !REVISION.test(revision)) {
        return { answer: { result: 'invalid_input', description: 'Give a source ID, attachment part and SHA-256 revision.' } };
      }
      if (scope === null || caller.kind !== 'agent' || !caller.on || caller.id !== scope.agent || scope.message !== message || scope.part !== part) {
        return { answer: denied };
      }
      if (revision !== scope.revision) return { answer: stale };
      if ((await store.rows(`SELECT 1 WHERE ${BEFORE_EXPIRY}`, scope.expires_at)).length === 0) return { answer: expired };

      const source = await messageById(store, scope.message);
      if (source === undefined || source.reachable === 'gone') return { answer: missing };
      if (source.kind !== 'mail') return { answer: unsupported };
      if (source.account !== scope.account || source.provider_id !== scope.provider_id) return { answer: denied };
      if (await referenceRefusal(store, caller, scope.account)) return { answer: denied };
      const opened = await connections.openMailbox(scope.account);
      if (opened.kind !== 'ready') return { answer: unavailable };
      const { mailbox } = opened;
      const attachment = await readAttachment({
        async ask(request) {
          const answer = await mailbox.ask(request);
          if (answer.kind === 'parts' && answer.attachments.some((file) => file.part === part && (file.size === null || file.size > MAX_BYTES))) {
            return { kind: 'too_large' };
          }
          return answer;
        },
      }, scope.provider_id, scope.part);
      if (attachment.kind === 'gone') return { answer: missing };
      if (attachment.kind === 'too_large' || attachment.kind === 'invalid') return { answer: unsupported };
      if (attachment.kind === 'domain_policy') return { answer: denied };
      if (attachment.kind !== 'attachment') return { answer: unavailable };

      let letters: string;
      try {
        letters = await new Response(attachment.letters).text();
      } catch {
        return { answer: unavailable };
      }
      const bytes = new Uint8Array(bytesOfLetters(letters));
      const digest = await revisionOf(bytes);
      if (digest !== scope.revision) return { answer: stale };
      return {
        answer: { result: 'original', description: 'The fixture verified the complete original.', encoding: 'base64url', data: letters, size: bytes.length, revision },
        writes: [mailbox.stillConnected],
        // No payload leaves the door if the source or fixture expires while
        // the bytes are in flight. A retry sees the current underlying facts.
        finalCheck: stillTrue(`SELECT 1 FROM sources_messages WHERE id = ? AND kind = 'mail'
          AND account = ? AND provider_id = ? AND reachable <> 'gone' AND ${BEFORE_EXPIRY}`,
        [scope.message, scope.account, scope.provider_id, scope.expires_at]),
      };
    },
  };
}
