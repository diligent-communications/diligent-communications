import type { Operation, Outcome, Work, Write } from '../../../contracts/operation.ts';
import type { Connections } from '../../connections/src/connections.ts';
import { stillTrue } from '../../store/src/store.ts';
import type { Store } from '../../store/src/store.ts';

const modes = ['never', 'approved', 'free'] as const;
type Mode = (typeof modes)[number];
type Policy = { mode: Mode; name: string | null; revision: number };

export const agentMailStep = [
  `CREATE TABLE effects_agent_mail_policies (
    account TEXT PRIMARY KEY,
    mode TEXT NOT NULL CHECK (mode IN ('never', 'approved', 'free')),
    name TEXT CHECK (name IS NULL OR length(name) BETWEEN 1 AND 120),
    revision INTEGER NOT NULL CHECK (revision >= 1),
    CHECK (mode = 'never' OR name IS NOT NULL)
  ) STRICT`,
  `CREATE TABLE effects_agent_mail_approvals (
    account TEXT NOT NULL REFERENCES effects_agent_mail_policies(account),
    draft TEXT NOT NULL,
    version TEXT NOT NULL,
    policy_revision INTEGER NOT NULL CHECK (policy_revision >= 1),
    PRIMARY KEY (account, draft)
  ) STRICT`,
] as const;

const defaultPolicy: Policy = { mode: 'approved', name: null, revision: 0 };
const account = { kind: 'text', required: true, max: 16, meaning: 'The mailbox ID from account_list.' } as const;
const draft = { kind: 'text', required: true, max: 200, meaning: 'The draft ID from draft_get.' } as const;
const version = { kind: 'text', required: true, max: 200, meaning: 'The exact draft version the owner reviewed.' } as const;
const policyRevision = { kind: 'count', required: true, min: 0, max: Number.MAX_SAFE_INTEGER, meaning: 'The last mailbox policy revision the owner saw.' } as const;
const results = {
  mail_policy: 'The mailbox policy and any requested exact draft approval.',
  mail_policy_saved: 'The owner saved the mailbox’s agent sending policy.',
  mail_policy_changed: 'The mailbox policy changed first. Read it again.',
  mail_account_unavailable: 'No eligible writable mailbox has that identity.',
  mail_approval_unavailable: 'This mailbox has no active policy for approving a draft.',
  mail_draft_changed: 'The exact draft version could not be confirmed. Read the draft again.',
  mail_approved: 'The owner approved this exact version for the current mailbox policy.',
  mail_approval_revoked: 'That exact version has no approval under the current mailbox policy.',
} as const;
type Result = keyof typeof results;

function meanings(...names: Result[]): Record<string, string> {
  return Object.fromEntries(names.map((name) => [name, results[name]]));
}

export const agentMailOperations: readonly Operation[] = [
  {
    name: 'agent_mail_get', part: 'effects', level: 'you', changes: false, request_id: false,
    meaning: 'Show the owner the mailbox’s agent sending policy and optional exact approval state.',
    input: { account, draft: { ...draft, required: false }, version: { ...version, required: false } },
    results: meanings('mail_policy', 'mail_account_unavailable'),
  },
  {
    name: 'agent_mail_set', part: 'effects', level: 'you', changes: true, request_id: true,
    meaning: 'Set the mailbox’s agent sending policy. This changes no draft and sends nothing.',
    input: {
      account, policy_revision: policyRevision,
      mode: { kind: 'choice', required: true, choices: modes, meaning: 'Whether the designated mailbox allows agent send: never, approved or free.' },
      name: { kind: 'text', required: false, max: 120, meaning: 'The person or business named by the required On behalf of signature.' },
    },
    results: meanings('mail_policy_saved', 'mail_policy_changed', 'mail_account_unavailable'),
    not_kept: ['mail_policy_changed', 'mail_account_unavailable'],
  },
  {
    name: 'agent_mail_approval', part: 'effects', level: 'you', changes: true, request_id: true,
    meaning: 'Approve or revoke the exact reviewed draft version for the current mailbox policy. This never sends.',
    input: {
      account, draft, version, policy_revision: policyRevision,
      approved: { kind: 'yes_no', required: true, meaning: 'Approve this version or revoke its approval.' },
    },
    results: meanings('mail_approved', 'mail_approval_revoked', 'mail_policy_changed', 'mail_account_unavailable',
      'mail_approval_unavailable', 'mail_draft_changed'),
    not_kept: ['mail_policy_changed', 'mail_account_unavailable', 'mail_approval_unavailable', 'mail_draft_changed'],
  },
];

function answer(result: Result, fields: Record<string, unknown> = {}, accountId?: string, writes?: readonly Write[]): Outcome {
  return {
    answer: { result, description: results[result], ...fields },
    ...(accountId === undefined ? {} : { on: `account:${accountId}` }),
    ...(writes === undefined ? {} : { writes }),
  };
}

const idPattern = /^[A-Za-z0-9_-]{1,200}$/;
const policyWhere = 'FROM effects_agent_mail_policies WHERE account = ?';
const approvalWhere = 'FROM effects_agent_mail_approvals WHERE account = ? AND draft = ? AND version = ? AND policy_revision = ?';

export async function agentMailGrant(store: Store, account: string, draft: string, version: string) {
  const [policy] = await store.rows<Policy>(`SELECT mode, name, revision ${policyWhere}`, account);
  if (policy === undefined || policy.mode === 'never' || policy.name === null) return { result: 'agent_mail_disabled' } as const;
  const checks = [
    stillTrue(`SELECT 1 ${policyWhere} AND revision = ?`, [account, policy.revision]),
  ];
  if (policy.mode === 'approved') {
    const exact = [account, draft, version, policy.revision] as const;
    if ((await store.rows(`SELECT 1 ${approvalWhere}`, ...exact)).length !== 1) return { result: 'agent_mail_approval_required' } as const;
    checks.push(stillTrue(`SELECT 1 ${approvalWhere}`, exact));
  }
  return { result: 'granted', signature: `On behalf of ${policy.name}`, checks } as const;
}

export function agentMailWork(
  store: Store,
  connections: Pick<Connections, 'accountStates' | 'draftAccounts' | 'openMailbox'>,
  sessionHolds: (session: string) => Write,
): Readonly<Record<string, Work>> {
  async function policyOf(id: string): Promise<Policy> {
    return (await store.rows<Policy>(`SELECT mode, name, revision ${policyWhere}`, id))[0] ?? defaultPolicy;
  }
  const policyHolds = (id: string, revision: number) => stillTrue(
    `SELECT 1 WHERE coalesce((SELECT revision ${policyWhere}), 0) = ?`, [id, revision],
  );
  const signedOut: Outcome = { answer: { result: 'not_signed_in', description: 'The owner’s session is required.' } };
  const invalid = (description: string): Outcome => ({ answer: { result: 'invalid_input', description } });
  async function knowsMailbox(id: string): Promise<boolean> {
    return (await connections.accountStates()).some(({ id: accountId }) => accountId === id);
  }

  return {
    async agent_mail_get({ caller, input }) {
      if (caller.kind !== 'you') return signedOut;
      const id = String(input.account);
      if (!await knowsMailbox(id)) return answer('mail_account_unavailable');
      const draftId = input.draft === undefined ? null : String(input.draft);
      const draftVersion = input.version === undefined ? null : String(input.version);
      if ((draftId === null) !== (draftVersion === null) ||
          (draftId !== null && (!idPattern.test(draftId) || !idPattern.test(draftVersion!)))) {
        return invalid('Give both the draft ID and its exact version, or leave both out.');
      }
      const policy = await policyOf(id);
      const active = policy.mode !== 'never' && policy.name !== null && (await connections.draftAccounts()).ids.includes(id);
      const approved = draftId !== null && active && policy.mode === 'approved' &&
        (await store.rows(`SELECT 1 ${approvalWhere}`, id, draftId, draftVersion, policy.revision)).length === 1;
      const signature = policy.name === null ? null : `On behalf of ${policy.name}`;
      return answer('mail_policy', { account: id, mode: policy.mode, name: policy.name, signature, active, policy_revision: policy.revision,
        ...(draftId === null ? {} : { draft: draftId, version: draftVersion, approved }),
      });
    },

    async agent_mail_set({ caller, input }) {
      if (caller.kind !== 'you') return signedOut;
      const id = String(input.account);
      const mode = input.mode as Mode;
      const name = mode === 'never' || input.name === undefined ? null : String(input.name);
      if (mode !== 'never' && name === null) return invalid('Name the person or business for the agent’s signature.');
      const eligible = mode === 'never' ? null : await connections.draftAccounts();
      if (eligible === null ? !await knowsMailbox(id) : !eligible.ids.includes(id)) return answer('mail_account_unavailable');
      const policy = await policyOf(id);
      if (input.policy_revision !== policy.revision) return answer('mail_policy_changed', { policy_revision: policy.revision }, id);
      const same = policy.mode === mode && policy.name === name;
      const writes: Write[] = [sessionHolds(caller.session), policyHolds(id, policy.revision)];
      if (eligible !== null) writes.push(eligible.check(id));
      if (!same) writes.push({
        sql: `INSERT INTO effects_agent_mail_policies (account, mode, name, revision) VALUES (?, ?, ?, ?)
          ON CONFLICT (account) DO UPDATE SET mode = excluded.mode, name = excluded.name, revision = excluded.revision`,
        values: [id, mode, name, policy.revision + 1],
      });
      return answer('mail_policy_saved', { account: id, mode, policy_revision: policy.revision + Number(!same) }, id, writes);
    },

    async agent_mail_approval({ caller, input }) {
      if (caller.kind !== 'you') return signedOut;
      const id = String(input.account);
      const draftId = String(input.draft);
      const draftVersion = String(input.version);
      if (!idPattern.test(draftId) || !idPattern.test(draftVersion)) return invalid('Give the draft ID and its exact version.');
      const policy = await policyOf(id);
      if (policy.revision !== input.policy_revision) return answer('mail_policy_changed', { policy_revision: policy.revision }, id);
      if (!await knowsMailbox(id)) return answer('mail_account_unavailable');
      const exact = [id, draftId, draftVersion, policy.revision] as const;
      const fields = { account: id, draft: draftId, version: draftVersion, policy_revision: policy.revision };
      const guards = [sessionHolds(caller.session), policyHolds(id, policy.revision)];
      if (input.approved === false) return answer('mail_approval_revoked', fields, id, [
        ...guards,
        { sql: `DELETE ${approvalWhere}`, values: exact },
      ]);
      if (policy.mode !== 'approved' || policy.name === null) return answer('mail_approval_unavailable', {}, id);
      const mailbox = await connections.openMailbox(id, 'change');
      if (mailbox.kind !== 'ready') return answer('mail_account_unavailable');
      const metadata = await mailbox.mailbox.ask({ call: 'draft_get', id: draftId, format: 'metadata' });
      if (metadata.kind !== 'draft_headers' || metadata.version !== draftVersion) return answer('mail_draft_changed', {}, id);
      return answer('mail_approved', fields, id, [
        ...guards, mailbox.mailbox.stillConnected,
        { sql: `INSERT INTO effects_agent_mail_approvals (account, draft, version, policy_revision) VALUES (?, ?, ?, ?)
          ON CONFLICT (account, draft) DO UPDATE SET version = excluded.version, policy_revision = excluded.policy_revision`,
        values: exact },
      ]);
    },
  };
}
