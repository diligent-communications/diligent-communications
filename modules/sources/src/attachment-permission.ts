import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import type { InputField, Operation, Outcome, Work, Write } from '../../../contracts/operation.ts';
import { isId } from '../../../contracts/who.ts';
import type { Access } from '../../access/src/access.ts';
import { newId } from '../../access/src/secrets.ts';
import { readAttachment } from '../../connections/src/attachments.ts';
import { REFERENCE_LEVEL_DESCRIPTION, referenceRefusal } from '../../connections/src/connections.ts';
import type { Connections } from '../../connections/src/connections.ts';
import { MESSAGE_ID } from '../../connections/src/google.ts';
import { isPartId, PART_ID_LIMIT } from '../../connections/src/mail-words.ts';
import { settingsOf, stillFullHandover } from '../../store/src/settings.ts';
import { stillTrue } from '../../store/src/store.ts';
import type { Store, Tables } from '../../store/src/store.ts';

const NOW = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";
const ACTIVE = `revoked_at IS NULL AND expires_at > ${NOW}`;
const FIELDS = 'id, agent, account, message, part, revision, expires_at';

export const attachmentPermissionTables: Tables = {
  part: 'attachment_permissions',
  steps: [[
    'CREATE TABLE attachment_permissions (id TEXT PRIMARY KEY, agent TEXT NOT NULL, account TEXT NOT NULL, message TEXT NOT NULL, part TEXT NOT NULL, revision TEXT NOT NULL, expires_at TEXT NOT NULL, revoked_at TEXT) STRICT',
    'CREATE INDEX attachment_permissions_agent ON attachment_permissions (agent, expires_at)',
    'CREATE INDEX attachment_permissions_original ON attachment_permissions (account, message, part, expires_at)',
  ]],
};

const account = { kind: 'text', required: true, max: 64, meaning: 'The mailbox holding the selected original.' } as const;
const message = { kind: 'text', required: true, max: 200, meaning: 'The original message ID returned by Mail.' } as const;
const part = { kind: 'text', required: true, min: 0, max: PART_ID_LIMIT, meaning: 'The exact attachment part returned by Mail.' } as const;
const permission = { kind: 'text', required: true, max: 64, meaning: 'The ID of one exact attachment permission.' } as const;
const filters: Readonly<Record<string, InputField>> = {
  account: { ...account, required: false }, message: { ...message, required: false }, part: { ...part, required: false },
};

const readResults = {
  missing: 'The mailbox, original or attachment part is no longer available.',
  unsupported: 'The attachment cannot be returned within the original attachment size limit.',
  reference_level: REFERENCE_LEVEL_DESCRIPTION,
  not_reachable: 'The original could not be read whole from its mailbox.',
  needs_sign_in: 'This mailbox needs signing in again.',
  rate_limited: 'The mailbox asked Diligent to wait before reading the original.',
};

export const attachmentPermissionOperations: readonly Operation[] = [
  {
    name: 'attachment_allow', part: 'sources', level: 'you', changes: true, request_id: true,
    meaning: 'Allow one named agent to read the verified revision of one exact Mail attachment until the supplied time.',
    input: {
      account, message, part,
      agent: { kind: 'text', required: true, max: 64, meaning: 'The designated agent ID.' },
      expires_at: { kind: 'text', required: true, max: 24, meaning: 'The future UTC expiry, as an ISO timestamp with milliseconds.' },
    },
    not_kept: ['needs_sign_in', 'not_reachable', 'rate_limited'],
    results: { allowed: 'The exact attachment permission was recorded.', ...readResults },
  },
  {
    name: 'attachment_permissions', part: 'sources', level: 'prepare', agent_standing: true, changes: false, request_id: false,
    meaning: 'List current exact attachment permissions. Agents see only the permissions issued to them.',
    input: filters,
    results: { listed: 'The current matching attachment permissions.', reference_level: REFERENCE_LEVEL_DESCRIPTION },
  },
  {
    name: 'attachment_revoke', part: 'sources', level: 'you', changes: true, request_id: true,
    meaning: 'Revoke one exact attachment permission.',
    input: { permission },
    results: { revoked: 'The permission was revoked.', unknown_permission: 'No attachment permission has that ID.' },
  },
  {
    name: 'attachment_read_allowed', part: 'sources', level: 'prepare', agent_standing: true, changes: false, request_id: false,
    meaning: 'Read the exact Mail attachment revision the owner allowed for this named agent.',
    input: { permission },
    results: {
      original: 'The permitted original is returned as base64url with its exact revision.',
      expired: 'This exact attachment permission has expired.',
      stale_revision: 'The original no longer matches the revision the owner allowed.',
      ...readResults,
    },
  },
];

type Permission = { id: string; agent: string; account: string; message: string; part: string; revision: string; expires_at: string };
type Original = { name: string; type: string; size: number; letters: string; revision: string; connected: Write };

function answer(result: string, description: string, fields: Record<string, unknown> = {}): Outcome {
  return { answer: { ...fields, result, description } };
}

function denied(): Outcome {
  return answer('not_allowed', 'This exact attachment permission is not available to the caller.');
}

async function original(connections: Connections, account: string, message: string, part: string): Promise<Original | Outcome> {
  const open = await connections.openMailbox(account);
  if (open.kind !== 'ready') {
    switch (open.kind) {
      case 'unknown_account':
      case 'disconnected': return answer('missing', readResults.missing);
      case 'needs_sign_in': return answer('needs_sign_in', readResults.needs_sign_in);
      default: return answer('not_reachable', readResults.not_reachable);
    }
  }
  const file = await readAttachment(open.mailbox, message, part);
  if (file.kind !== 'attachment') {
    switch (file.kind) {
      case 'gone': return answer('missing', readResults.missing);
      case 'too_large': return answer('unsupported', readResults.unsupported);
      case 'domain_policy': return denied();
      case 'rate_limited': return answer('rate_limited', readResults.rate_limited, { wait_seconds: file.wait_seconds });
      default: return answer('not_reachable', readResults.not_reachable);
    }
  }
  try {
    // readAttachment bounds and validates the stream using Mail's existing
    // attachment limit. Compare the entire revision before returning any data.
    const letters = await new Response(file.letters).text();
    const bytes = Buffer.from(letters, 'base64url');
    if (bytes.length !== file.size || letters.length !== file.length || bytes.toString('base64url') !== letters) {
      return answer('not_reachable', readResults.not_reachable);
    }
    return {
      name: file.name, type: file.type, size: file.size, letters,
      revision: createHash('sha256').update(bytes).digest('hex'), connected: open.mailbox.stillConnected,
    };
  } catch {
    return answer('not_reachable', readResults.not_reachable);
  }
}

export function attachmentPermissionWork(
  store: Store,
  connections: Connections,
  access: Pick<Access, 'prepareAgent' | 'sessionStanding'>,
): Readonly<Record<string, Work>> {
  return {
    async attachment_allow({ caller, input, now }) {
      if (caller.kind !== 'you') return denied();
      const account = String(input.account), message = String(input.message), part = String(input.part);
      const agent = String(input.agent), expires_at = String(input.expires_at);
      const expiry = new Date(expires_at);
      if (!isId(account) || !isId(agent) || !MESSAGE_ID.test(message) || !isPartId(part) ||
          !Number.isFinite(expiry.getTime()) || expiry.toISOString() !== expires_at || expiry <= now) {
        return answer('invalid_input', 'Choose a mailbox, message, part, agent and future UTC expiry.');
      }
      const target = await access.prepareAgent(agent);
      if (target === null) return denied();
      if ((await settingsOf(store)).handover_level === 'reference') return answer('reference_level', REFERENCE_LEVEL_DESCRIPTION);
      const selected = await original(connections, account, message, part);
      if ('answer' in selected) return selected;
      const id = newId();
      const permission = { id, agent, account, message, part, revision: selected.revision, expires_at };
      return {
        ...answer('allowed', 'The exact attachment permission was recorded.', { permission }),
        on: `attachment:${id}`,
        writes: [
          access.sessionStanding(caller.session).check, target, selected.connected, stillFullHandover(),
          {
            sql: 'INSERT INTO attachment_permissions (id, agent, account, message, part, revision, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
            values: [id, agent, account, message, part, selected.revision, expires_at],
          },
        ],
        finalCheck: stillTrue(`SELECT 1 WHERE ? > ${NOW}`, [expires_at]),
      };
    },

    async attachment_permissions({ caller, input }) {
      if (caller.kind !== 'you' && caller.kind !== 'agent') return denied();
      const filter = [input.account ?? null, input.message ?? null, input.part ?? null] as (string | null)[];
      const agent = caller.kind === 'agent' ? caller.id : null;
      const asked = await referenceRefusal(store, caller, String(input.account ?? ''));
      if (asked !== undefined) return answer('reference_level', REFERENCE_LEVEL_DESCRIPTION);
      const permissions = await store.rows<Permission>(
        `SELECT ${FIELDS} FROM attachment_permissions WHERE ${ACTIVE}
         AND (?1 IS NULL OR agent = ?1) AND (?2 IS NULL OR account = ?2)
         AND (?3 IS NULL OR message = ?3) AND (?4 IS NULL OR part = ?4)
         ORDER BY expires_at, id`, agent, ...filter,
      );
      // If a permission became unavailable while listing it, retry the read.
      const expected = JSON.stringify(permissions.map(({ id }) => id));
      return {
        ...answer('listed', 'The current matching attachment permissions.', { permissions }),
        writes: [caller.kind === 'agent' ? stillFullHandover() : access.sessionStanding(caller.session).check],
        finalCheck: stillTrue(
          `SELECT 1 WHERE (SELECT json_group_array(id) FROM
            (SELECT id FROM attachment_permissions WHERE ${ACTIVE}
             AND (?1 IS NULL OR agent = ?1) AND (?2 IS NULL OR account = ?2)
             AND (?3 IS NULL OR message = ?3) AND (?4 IS NULL OR part = ?4) ORDER BY expires_at, id)) = ?5`,
          [agent, ...filter, expected],
        ),
      };
    },

    async attachment_revoke({ caller, input, now }) {
      if (caller.kind !== 'you') return denied();
      const id = String(input.permission);
      if (!isId(id)) return answer('invalid_input', 'Give an attachment permission ID.');
      if ((await store.rows('SELECT 1 FROM attachment_permissions WHERE id = ?', id)).length === 0) {
        return answer('unknown_permission', 'No attachment permission has that ID.');
      }
      return {
        ...answer('revoked', 'The permission was revoked.', { permission: id }),
        on: `attachment:${id}`,
        writes: [
          access.sessionStanding(caller.session).check,
          {
            sql: 'UPDATE attachment_permissions SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?',
            values: [now.toISOString(), id],
          },
        ],
      };
    },

    async attachment_read_allowed({ caller, input }) {
      if (caller.kind !== 'agent' || !caller.on) return denied();
      const id = String(input.permission);
      if (!isId(id)) return answer('invalid_input', 'Give an attachment permission ID.');
      const [allowed] = await store.rows<Permission & { current: number }>(
        `SELECT ${FIELDS}, expires_at > ${NOW} AS current FROM attachment_permissions
         WHERE id = ? AND agent = ? AND revoked_at IS NULL`, id, caller.id,
      );
      if (allowed === undefined) return denied();
      if (!allowed.current) return answer('expired', 'This exact attachment permission has expired.');
      const reference = await referenceRefusal(store, caller, allowed.account);
      if (reference !== undefined) return answer('reference_level', REFERENCE_LEVEL_DESCRIPTION);
      const selected = await original(connections, allowed.account, allowed.message, allowed.part);
      if ('answer' in selected) return selected;
      if (selected.revision !== allowed.revision) {
        return answer('stale_revision', 'The original no longer matches the revision the owner allowed.');
      }
      return {
        ...answer('original', 'The exact permitted attachment is available.', {
          name: selected.name, type: selected.type, size: selected.size, revision: selected.revision,
          encoding: 'base64url', data: selected.letters,
        }),
        writes: [selected.connected, stillFullHandover()],
        finalCheck: stillTrue(
          `SELECT 1 FROM attachment_permissions WHERE id = ? AND agent = ?
           AND account = ? AND message = ? AND part = ? AND revision = ? AND expires_at = ? AND ${ACTIVE}`,
          [id, caller.id, allowed.account, allowed.message, allowed.part, allowed.revision, allowed.expires_at],
        ),
      };
    },
  };
}
