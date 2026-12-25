import { checkInput } from '../../../contracts/operation.ts';
import type { Call, Operation, Work, Write } from '../../../contracts/operation.ts';
import { BODY_LIMIT } from './body.ts';
import { isRecord } from '../../../contracts/record-fields.ts';
import { isId } from '../../../contracts/who.ts';
import { smsOutbox, smsSendOperation } from '../../effects/src/sms.ts';
import { smsPreviewOperation } from '../../effects/src/sms-preview.ts';
import type { LocalSms } from '../../effects/src/sms-preview.ts';
import { fingerprintInput, KEPT_FINGERPRINT, readExactKeptAnswer, refusal } from '../../operations/src/door.ts';
import { stillTrue } from '../../store/src/store.ts';
import type { Store } from '../../store/src/store.ts';

export const LOCAL_SMS_INSPECT = 'local_sms_inspect';
export const LOCAL_SMS_REPLACE = 'local_sms_replace';
export const SMS_INSPECT = 'sms_inspect';
export const SMS_REPLACE = 'sms_replace';
// The editor record can carry one full set of approved PDFs, so it may be as
// large as the Host's request body limit allows.
const proofInput = { proof: { kind: 'text', required: true, max: BODY_LIMIT, meaning: 'The exact editor record as JSON.' } } as const;
const inspectFields = {
  part: 'effects', level: 'you', changes: false, request_id: false, bookkeeping: true,
  input: proofInput,
  results: { verified: 'The approval was verified at the time of the check.', changed_since: 'The approval or source changed.' },
} as const;
const inspectOperation = {
  ...inspectFields, name: SMS_INSPECT,
  meaning: 'Verify an approved text or read its exact replacement receipt.',
} as const satisfies Operation;
const replaceOperation = {
  ...smsSendOperation, name: SMS_REPLACE, input: proofInput,
  meaning: 'Record a separately confirmed text for the exact closed approval.',
} satisfies Operation;
const localInspectOperation = {
  ...inspectFields, name: LOCAL_SMS_INSPECT,
  meaning: 'Verify the local simulated approval or read its exact replacement receipt.',
} as const satisfies Operation;
const localReplaceOperation = {
  ...smsSendOperation, name: LOCAL_SMS_REPLACE, input: proofInput,
  meaning: 'Record a separately confirmed simulated text for the exact closed approval.',
} satisfies Operation;
export const smsCustodyOperations = [inspectOperation, replaceOperation] as const;
export const localSmsOperations = [localInspectOperation, localReplaceOperation] as const;

function parseProof(value: unknown) {
  try {
    const proof: unknown = JSON.parse(String(value));
    return isRecord(proof) ? proof : null;
  } catch {
    return null;
  }
}

export function localSmsReplacementSession(input: unknown, session: string | null): boolean {
  return session !== null && isRecord(input) && parseProof(input.proof)?.session === session;
}

function same(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((item, index) => same(item, right[index]));
  }
  return isRecord(left) && isRecord(right) && Object.keys(left).length === Object.keys(right).length &&
    Object.keys(left).every((key) => Object.hasOwn(right, key) && same(left[key], right[key]));
}

const destinationFields = ['line', 'phone', 'sender_binding', 'to', 'revision'] as const;

export function localSmsWork(store: Store, sms: LocalSms, session: string | null,
  names: { inspect: string; replace: string } = { inspect: LOCAL_SMS_INSPECT, replace: LOCAL_SMS_REPLACE }): Record<string, Work> {
  const outbox = smsOutbox(store, sms);
  function mountOf(scope: unknown) {
    if (!isRecord(scope) || !isRecord(scope.origin) || typeof scope.key !== 'string' || !isId(scope.sourceLine)) return null;
    const { kind, thread, message, matter, call: callId } = scope.origin;
    const input = checkInput(smsPreviewOperation, {
      origin: kind, ...(kind === 'conversation' && { line: scope.sourceLine }),
      ...(thread != null && { thread }), ...(message !== undefined && { message }),
      ...(matter !== undefined && { matter }), ...(callId !== undefined && { call: callId }),
    });
    if (!input.ok) return null;
    const target = kind === 'conversation' ? { ...scope.origin, line: scope.sourceLine } : scope.origin;
    return { input: input.input, original: { key: scope.key, line: scope.sourceLine }, target, origin: scope.origin };
  }

  type Mount = NonNullable<ReturnType<typeof mountOf>>;

  async function liveSource(call: Call, scope: Mount) {
    const { answer, writes } = await sms.preview({ ...call, input: scope.input });
    if (answer.result !== 'eligible' || answer.key !== scope.original.key || answer.sourceLine !== scope.original.line ||
        !same(answer.origin, scope.origin) || !writes?.length) return null;
    return { writes, choices: answer.choices };
  }

  function approvalIdentityOf(value: unknown): { intent: string; request_id: string } | null {
    return isRecord(value) && Object.keys(value).length === 2 &&
      typeof value.intent === 'string' && typeof value.request_id === 'string'
      ? { intent: value.intent, request_id: value.request_id } : null;
  }

  async function attest(call: Call, scope: Mount, approval: unknown, observed?: unknown, purpose: 'status' | 'route' | 'historical-route' = 'status',
    live?: NonNullable<Awaited<ReturnType<typeof liveSource>>>) {
    const identity = approvalIdentityOf(approval);
    const inspected = identity === null
      ? await outbox.inspectApproval(call, approval, scope.original, live?.writes ?? [], purpose, observed)
      : await outbox.inspectStoredApproval(call, identity, scope.original, live?.writes ?? [], purpose, observed);
    const leaf = inspected.answer.target;
    if (inspected.answer.result !== 'verified' || !isRecord(leaf)) return inspected;
    const exact = same(scope.target, leaf);
    if (exact) return { ...inspected, answer: { ...inspected.answer, source: { mounted: scope.target, leaf } } };
    // Status remains inspectable without a live alias. Navigation and a new
    // approval require both originals to still resolve to the same binding.
    const { line: _line, ...origin } = leaf;
    const leafMount = mountOf({ key: scope.original.key, sourceLine: scope.original.line, origin });
    const mounted = live ?? await liveSource(call, scope);
    const source = mounted && leafMount && await liveSource(call, leafMount);
    if (!source) return purpose === 'status' ? inspected : { answer: refusal('not_allowed') };
    return { ...inspected, writes: [...(inspected.writes ?? []), ...(live ? [] : mounted!.writes), ...source.writes],
      answer: { ...inspected.answer, source: { mounted: scope.target, leaf, alias: scope.original.key } } };
  }

  async function exactDisposition(call: Call, proof: Record<string, unknown>) {
    const envelope = checkInput(replaceOperation, proof.request);
    if (!envelope.ok) return { answer: refusal('invalid_input') };
    const evidence = parseProof(envelope.input.proof);
    const expected = proof.approval ?? evidence?.input;
    if (!evidence || evidence.session !== session || !isRecord(evidence.input) || !isRecord(expected) ||
        evidence.input.request_id !== envelope.input.request_id || !same(evidence.input, expected)) {
      return { answer: refusal('not_allowed') };
    }
    if (!mountOf(evidence.scope)) return { answer: refusal('not_allowed') };
    const request = String(envelope.input.request_id);
    const fingerprint = await outbox.keptFingerprint(request, fingerprintInput(names.replace, 'you', envelope.input));
    const kept = await readExactKeptAnswer(store, request, fingerprint);
    // An absent record is ambiguous. A dispatch may still be in flight,
    // so this read never calls the admission operation or releases custody.
    if (!kept) return { answer: refusal('unavailable') };
    const { line, phone, sender_binding } = evidence.input;
    const sender = isId(line) && isId(phone) && isId(sender_binding) &&
      await sms.checkSender?.({ line, phone, sender_binding });
    if (!sender || sender.result !== 'eligible' || !sender.guards.length) return { answer: refusal('not_allowed') };
    return {
      answer: { result: 'verified', description: 'The exact replacement receipt was read.', kept: kept.answer },
      writes: sender.guards,
      finalCheck: kept.check,
    };
  }

  async function pendingApproval(call: Call, scope: Mount, approval: unknown, observed: unknown): Promise<Awaited<ReturnType<typeof attest>>> {
    const checked = checkInput(smsSendOperation, approval);
    if (!checked.ok || !same(checked.input, approval)) return { answer: refusal('invalid_input') };
    const input = checked.input;
    const { kind, line: _sourceLine, ...origin } = scope.target;
    if (!isId(input.intent) || input.confirm !== true || input.origin !== kind ||
        input.attempt !== undefined || input.retry_of !== undefined ||
        !['thread', 'message', 'matter', 'call'].every((field) => (input[field] ?? null) === (origin[field] ?? null))) {
      return { answer: refusal('not_allowed') };
    }
    const status = await outbox.work.text_send_status!({ ...call, input: { intent: input.intent } });
    if (status.answer.result !== 'not_found' || (observed !== undefined && !same(observed, status.answer))) {
      return { answer: refusal('changed_since') };
    }
    const live = await liveSource(call, scope);
    if (!live || !Array.isArray(live.choices) || !live.choices.some((choice) =>
      isRecord(choice) && destinationFields.every((field) => choice[field] === input[field]))) {
      return { answer: refusal('not_allowed') };
    }
    // An absent intent can be in flight. This read only permits a person to
    // confirm the identical request again, which competes for the same ID.
    return { answer: { result: 'verified', description: 'No approval has landed for this exact request.',
      snapshot: status.answer, source: { pending: true } },
      writes: live.writes,
      finalCheck: stillTrue('SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM effects_sms_outbox WHERE intent = ?)', [input.intent]),
    };
  }

  async function pendingRoute(call: Call, scope: Mount, proof: Record<string, unknown>,
    live: NonNullable<Awaited<ReturnType<typeof liveSource>>>) {
    const checked = checkInput(smsSendOperation, proof.approval);
    if (!checked.ok || !same(checked.input, proof.approval)) return { answer: refusal('invalid_input') };
    const input = checked.input;
    const original = mountOf({ key: scope.original.key, sourceLine: scope.original.line, origin: proof.origin });
    if (!original || input.confirm !== true || !isId(input.intent) || !isId(input.replaces) ||
        input.retry_of !== undefined || input.attempt !== undefined || !isRecord(proof.predecessor) ||
        proof.predecessor.intent !== input.replaces || input.origin !== original.origin.kind ||
        !['thread', 'message', 'matter', 'call'].every((field) => (input[field] ?? null) === (original.origin[field] ?? null))) {
      return { answer: refusal('not_allowed') };
    }
    const previous = await attest(call, scope, proof.predecessor, undefined, 'historical-route', live);
    if (previous.answer.result !== 'verified' || !previous.finalCheck) return previous;
    const source = same(original.target, scope.target) ? live : await liveSource(call, original);
    const { line, phone, sender_binding } = input;
    const sender = isId(line) && isId(phone) && isId(sender_binding) && await sms.checkSender?.({ line, phone, sender_binding });
    if (!source || !sender || sender.result !== 'eligible' || !sender.guards.length) return { answer: refusal('not_allowed') };
    return {
      answer: { result: 'verified', description: 'The original of the exact local request was verified.', target: original.target },
      writes: [...(previous.writes ?? []), ...(source === live ? [] : source.writes), ...sender.guards],
      finalCheck: previous.finalCheck,
    };
  }

  const inspect: Work = async (call) => {
    const proof = parseProof(call.input.proof);
    if (!proof) return { answer: refusal('invalid_input') };
    if (proof.purpose === 'disposition') return exactDisposition(call, proof);
    const purpose = proof.purpose;
    if (purpose !== 'status' && purpose !== 'route' && purpose !== 'historical-route' && purpose !== 'pending-route') {
      return { answer: refusal('invalid_input') };
    }
    const scope = mountOf(proof.mount);
    if (!scope) return { answer: refusal('not_allowed') };
    const live = purpose === 'status' ? null : await liveSource(call, scope);
    if (purpose !== 'status' && !live) return { answer: refusal('not_allowed') };
    if (purpose === 'pending-route' && live) return pendingRoute(call, scope, proof, live);
    if (purpose === 'pending-route') return { answer: refusal('not_allowed') };
    const checked = await attest(call, scope, proof.approval, proof.observed, purpose, live ?? undefined);
    if (purpose === 'historical-route' && checked.answer.result === 'verified') {
      const saved = mountOf({ key: scope.original.key, sourceLine: scope.original.line, origin: proof.origin });
      if (!saved || !same(saved.target, checked.answer.target)) return { answer: refusal('changed_since') };
    }
    return purpose === 'status' && proof.pending === true && checked.answer.result === 'unavailable'
      ? pendingApproval(call, scope, proof.approval, proof.observed) : checked;
  };

  const replace: Work = async (call) => {
    const evidence = parseProof(call.input.proof);
    if (!evidence || evidence.session !== session || !isRecord(evidence.approval) || !isRecord(evidence.draft) ||
        !isRecord(evidence.observed) || !isRecord(evidence.choice)) return { answer: refusal('invalid_input') };
    const checked = checkInput(smsSendOperation, evidence.input);
    const choice = evidence.choice;
    const approval = evidence.approval;
    const draft = evidence.draft;
    if (!checked.ok || checked.input.request_id !== call.input.request_id || checked.input.replaces !== approval.intent ||
        !isId(approval.intent) || checked.input.confirm !== true || checked.input.attempt !== undefined ||
        checked.input.retry_of !== undefined || !same(checked.input, evidence.input) ||
        !(draft.version === null || typeof draft.version === 'string' && draft.version.length > 0 && draft.version.length <= 100) ||
        draft.text !== checked.input.text || !destinationFields.every((field) => checked.input[field] === choice[field])) {
      return { answer: refusal('invalid_input') };
    }
    const scope = mountOf(evidence.scope);
    const live = scope && await liveSource(call, scope);
    if (!scope || !live || !Array.isArray(live.choices) || !live.choices.some((current) => same(current, choice))) {
      return { answer: { result: 'refused', description: 'The original or sending choice changed. The draft is kept.' } };
    }
    const { kind, line: _sourceLine, ...origin } = scope.target;
    if (checked.input.origin !== kind || !['thread', 'message', 'matter', 'call'].every((field) =>
      (checked.input[field] ?? null) === (origin[field] ?? null))) {
      return { answer: { result: 'refused', description: 'The original changed. The draft is kept.' } };
    }
    const verified = await attest(call, scope, approval, evidence.observed, 'status', live);
    if (verified.answer.result === 'unavailable') return { answer: refusal('unavailable') };
    if (verified.answer.result !== 'verified' || !same(verified.answer.source, evidence.source) || !verified.finalCheck) {
      return { answer: { result: 'refused', description: 'The previous approval changed. The draft is kept.' } };
    }
    // Readback and the actual replacement share one Store landing. The
    // predecessor still has to be current before Effects writes its new edge.
    return outbox.sendReplacement({ ...call, input: checked.input },
      { original: scope.original, guards: [...(verified.writes ?? []), verified.finalCheck] });
  };

  return { [names.inspect]: inspect, [names.replace]: Object.assign(replace, { [KEPT_FINGERPRINT]: outbox.keptFingerprint }) };
}
