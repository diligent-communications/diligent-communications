import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { PageNode } from './helpers/stand-in-page.ts';
import { KEPT_FINGERPRINT, openDoor } from '../../operations/src/door.ts';
import { checkInput } from '../../../contracts/operation.ts';
import type { SmsStatus } from '../../../contracts/sms-send.ts';
import { smsOperations, smsOutbox } from '../../effects/src/sms.ts';
import { smsBriefOrigin, smsExample, smsFixture, smsOwner, smsStartTime } from '../../effects/test/helpers/sms.ts';

const { mountSmsComposer } = await import(new URL('../public/sms-composer.js', import.meta.url).href);
const conversation = { kind: 'conversation', thread: smsExample.thread } as const;
const brief = { kind: 'brief_text', matter: smsBriefOrigin.matter, message: smsBriefOrigin.message,
  thread: smsBriefOrigin.thread } as const;
const callOrigin = { kind: 'call', matter: 'callmatter', call: 'call1' } as const;
type Origin = typeof conversation | { kind: 'brief_text'; matter: string; message: string; thread: string | null } |
  typeof callOrigin | { kind: 'conversation'; message: string };
type OriginalRoute = Origin & { line?: string };
type Scope = { key: string; origin: Origin; sourceLine?: string };
type Input = Record<string, unknown> & { intent?: string; text?: string };
type Call = (operation: string, input: Input) => Promise<unknown>;
const recipient = {
  party: 'reader1', name: 'Quinn Moss', to: smsExample.to, method: 'Text counterpart',
  line: smsExample.line, lineName: 'Studio line', from: '+12025550135', phone: smsExample.phone,
  sender_binding: smsExample.sender_binding, revision: smsExample.revision,
};
const secondNumber = { ...recipient, to: '+12025550181', method: 'Saved number' };
const secondLine = { ...recipient, line: 'line2', lineName: 'Field line',
  from: '+12025550136', sender_binding: 'binding2' };
const textScope = { key: 'verified conversation on line one', origin: conversation, sourceLine: recipient.line };
const briefScope = { key: textScope.key, origin: brief };
const callScope = { key: 'verified call original', origin: callOrigin };

const eligible = (scope: Scope, choices = [recipient]) => ({ result: 'eligible', ...scope,
  source: scope.origin.kind === 'call' ? 'Call on January 2 at 3:04 AM' : scope.origin.kind === 'brief_text'
    ? 'Brief text on January 2 at 3:04 AM' : 'Text conversation', choices });

type Simulator = Awaited<ReturnType<Awaited<ReturnType<typeof smsFixture>>['start']>>;

async function readFixtureKeptSms(simulated: Simulator, input: Input) {
  const send = smsOperations.find(({ name }) => name === 'text_send')!;
  const checked = checkInput(send, input);
  assert.ok(checked.ok);
  const id = String(input.request_id);
  const work = simulated.outbox.work.text_send;
  const sendWork = work as typeof work & { [KEPT_FINGERPRINT]: (key: string, checked: string) => Promise<string | null> };
  const fields = Object.entries(checked.input).filter(([field]) => field !== 'request_id').sort(([a], [b]) => a < b ? -1 : 1);
  const fingerprint = await sendWork[KEPT_FINGERPRINT](id, JSON.stringify(['text_send', 'you', fields]));
  const [kept] = await simulated.store.rows<{ fingerprint: string; answer: string }>(
    'SELECT fingerprint, answer FROM operations_requests WHERE request_id = ?', id);
  assert.equal(kept?.fingerprint, fingerprint);
  return JSON.parse(kept.answer);
}

function withAlternateLine(simulated: Simulator, alternate: typeof recipient) {
  // Keep the fixture's source and commit guards. Supply a second checked pair
  // to the actual Effects operations over the same simulated install store.
  const check: Simulator['simulation']['check'] = async (selection, approved) => {
    const checked = await simulated.simulation.check(selection, approved);
    if (selection.line !== alternate.line || checked.result !== 'eligible') return checked;
    const { line, phone, sender_binding, to } = alternate;
    return { ...checked, sender: { line, phone, sender_binding }, to };
  };
  const work = smsOutbox(simulated.store, { ...simulated.simulation, check }).work;
  return openDoor({ store: simulated.store, operations: smsOperations, work, now: simulated.simulation.clock.now });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((done, failed) => { resolve = done; reject = failed; });
  return { promise, resolve, reject };
}

function sortedRecord(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortedRecord);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).sort(([left], [right]) => left.localeCompare(right))
    .map(([key, item]) => [key, sortedRecord(item)]));
}

function rig({ sortFields = false, guardedRelease = true, guardedFamily = true, proposals = false } = {}) {
  type Slot = string | { text: string; version: string | null; conflicts: { id: string; text: string }[] };
  type RecordValue = { drafts: Record<string, Slot>; active: { input: Input; dispatch?: { input: Input; version: string | null } } | null;
    attachments?: Record<string, unknown[]> };
  const records = new Map<string, RecordValue>();
  const copy = (record: RecordValue | null) => sortFields ? sortedRecord(record) as RecordValue | null : structuredClone(record);
  let writing: Promise<void> | undefined;
  let rejectWrites = false;
  let rejectCommit = false;
  let sessionOpen = true;
  type Hold = { reached: ReturnType<typeof deferred<RecordValue | null>>; release: ReturnType<typeof deferred<void>> };
  let holdRead: Hold | undefined;
  let holdUpdate: Hold | undefined;
  let holdInspect: Hold | undefined;
  let holdFinalize: Hold | undefined;
  function holdNext(which: 'read' | 'update' | 'inspect' | 'finalize') {
    const hold = { reached: deferred<RecordValue | null>(), release: deferred<void>() };
    if (which === 'read') holdRead = hold;
    else if (which === 'update') holdUpdate = hold;
    else if (which === 'inspect') holdInspect = hold;
    else holdFinalize = hold;
    return hold;
  }
  let inspecting = false;
  type OriginProof = { mounted: OriginalRoute; leaf: OriginalRoute; alias?: string };
  type FamilyProof = { input: Input; purpose: 'status' | 'route' | 'historical-route' | 'pending-route';
    path: { intent: string; answer: { replaced_by?: string | null; result: string } }[]; origin: Origin | null; mount?: Scope };
  type LandingProof = { scope: Scope; path: FamilyProof['path']; source: OriginProof; choice: typeof recipient };
  let familyGuard = (_proof: FamilyProof) => true;
  // The fixture keeps its original Texts source on Studio unless the test
  // supplies separate provenance. Do not take the line from the approval.
  const fixtureTarget = (origin: Origin | null): OriginalRoute | null => origin?.kind === 'conversation'
    ? { ...origin, line: recipient.line } : origin;
  let routeFor = ({ origin }: FamilyProof) => fixtureTarget(origin);
  function inputOrigin(input: Input): Origin {
    const { origin, thread, message, matter, call } = input;
    if (origin === 'conversation') return (thread === undefined ? { kind: origin, message } : { kind: origin, thread }) as Origin;
    if (origin === 'brief_text') return { kind: origin, matter, message, thread: thread ?? null } as Origin;
    return { kind: origin, matter, call } as Origin;
  }
  let replacementFor = ({ mount, input, origin }: FamilyProof): OriginProof | null => {
    if (!mount) return null;
    const mounted = mount.origin.kind === 'conversation' ? { ...mount.origin, line: mount.sourceLine } : mount.origin;
    const leaf = fixtureTarget(origin ?? inputOrigin(input));
    return leaf && { mounted, leaf };
  };
  let releaseGuard = (_expected: { input: Input; terminal: { status: { intent: string; version: number; state: string } } }) => true;
  type Disposition = { result: 'unknown' } | { result: 'not_admitted'; input: Input } |
    { result: 'kept'; input: Input; answer: unknown };
  let disposition = async (_key: string, _input: Input): Promise<Disposition> => ({ result: 'unknown' });
  const recoveryReads: Input[] = [];
  const store = {
    async read(key: string) {
      const current = copy(records.get(key) ?? null);
      const hold = holdRead;
      holdRead = undefined;
      if (hold) { hold.reached.resolve(current); await hold.release.promise; }
      return current;
    },
    async update(key: string, change: (old: RecordValue | null) => RecordValue, committed?: () => void) {
      if (writing) await writing;
      if (!sessionOpen || rejectWrites) throw new Error('Draft storage unavailable');
      const next = change(copy(records.get(key) ?? null));
      if (rejectCommit) throw new Error('Draft commit failed');
      const saved = copy(next)!;
      records.set(key, saved);
      committed?.();
      const hold = holdUpdate;
      holdUpdate = undefined;
      if (hold) { hold.reached.resolve(copy(saved)); await hold.release.promise; }
      return copy(saved);
    },
    async inspect<T>(key: string, observe: (current: RecordValue | null) => T) {
      const hold = holdInspect;
      holdInspect = undefined;
      if (hold) { hold.reached.resolve(copy(records.get(key) ?? null)); await hold.release.promise; }
      inspecting = true;
      try { return observe(copy(records.get(key) ?? null)); }
      finally { inspecting = false; }
    },
    // The external simulator drives edge changes in tests. This stand-in
    // models a host sealing the current family and routing in the same turn.
    inspectSms: guardedFamily ? async (key: string, proof: FamilyProof,
      observe: (current: RecordValue | null, target?: OriginalRoute | null, source?: OriginProof | null) => boolean) => {
      if (proof.purpose === 'status') return familyGuard(proof) && observe(copy(records.get(key) ?? null), null, replacementFor(proof));
      return store.inspect(key, (current) => {
        if ((proof.purpose === 'route' || proof.purpose === 'pending-route') && !familyGuard(proof)) return false;
        return observe(current, routeFor(proof));
      });
    } : undefined,
    async sendSmsReplacement(key: string, input: Input, expected: LandingProof) {
      const active = records.get(key)?.active;
      if (!sessionOpen || !isDeepStrictEqual(active?.input, input)) return { result: 'unavailable' };
      const claimed = active as typeof active & { rollback?: { input: Input } };
      if (!claimed.rollback || !isDeepStrictEqual(expected.source, replacementFor({
        mount: expected.scope, input: claimed.rollback.input, origin: expected.source.leaf, path: expected.path, purpose: 'status',
      }))) return { result: 'unavailable' };
      return call('text_send', input);
    },
    async readSmsReplacementDisposition(key: string, input: Input) {
      if (!sessionOpen || !isDeepStrictEqual(records.get(key)?.active?.input, input)) return { result: 'unknown' };
      recoveryReads.push(structuredClone(input));
      return disposition(key, input);
    },
    // Test-only seam for unit cases that model a host authorizing release.
    finalizeSms: guardedRelease ? async (key: string, expected: Parameters<typeof releaseGuard>[0],
      change: (current: RecordValue | null) => RecordValue | null) => {
      const hold = holdFinalize;
      holdFinalize = undefined;
      if (hold) { hold.reached.resolve(copy(records.get(key) ?? null)); await hold.release.promise; }
      let released = false;
      await store.update(key, (current) => {
        const next = releaseGuard(expected) ? change(current) : current;
        released = next !== current;
        return next ?? { active: null, drafts: {} };
      });
      return released;
    } : undefined,
  };
  const requests: { operation: string; input: Input }[] = [];
  const sent = () => requests.filter(({ operation }) => operation === 'text_send').map(({ input }) => input);
  const saved = new Map<string, Input>();
  let state = 'queued';
  let version = 1;
  let hold: unknown = null;
  let closure: unknown = null;
  let retry: unknown = null;
  let failStatus = false;
  let source = async (scope: Scope): Promise<unknown> => eligible(scope);
  const answerFor = (input: Input) => ({ intent: input.intent, line: input.line, phone: input.phone,
    sender_binding: input.sender_binding, state, version, expires_at: '2026-01-02T03:19:00.000Z',
    accepted_at: '2026-01-02T03:04:00.000Z', at: '2026-01-02T03:04:00.000Z', pickup: null });
  let operation: Call = async (name, input) => {
    if (name === 'text_action_list') return { result: 'listed', actions: waitingList };
    if (name === 'text_action_get') return typeof waitingDetail === 'function'
      ? waitingDetail(input) : waitingDetail ?? { result: 'unknown_action' };
    if (name === 'text_action_decide') {
      decisions.push(structuredClone(input));
      const intent = typeof decideAnswer.status === 'object' && decideAnswer.status !== null
        ? (decideAnswer.status as Input).intent : undefined;
      if (decideAnswer.result === 'accepted' && typeof intent === 'string') {
        saved.set(intent, { intent, line: recipient.line, phone: recipient.phone, sender_binding: recipient.sender_binding });
      }
      return decideAnswer;
    }
    assert.ok(input.intent);
    if (name === 'text_send') {
      saved.set(input.intent, input);
      return { result: 'accepted', status: answerFor(input) };
    }
    if (name === 'text_send_origin') return { result: 'found', origin: brief };
    if (name === 'text_send_cancel') {
      const approval = saved.get(input.intent);
      if (!approval) return { result: 'not_found' };
      if (state !== 'queued') {
        return { result: 'found', status: answerFor(approval), approval_closure: closure, deadline_elapsed: false,
          retry_window_closed: false, replaced_by: null, hold, retry };
      }
      state = 'cancelled';
      version += 1;
      return { result: 'cancelled', description: 'The unclaimed text was cancelled. The phone cannot pick it up.',
        status: answerFor(approval) };
    }
    assert.equal(name, 'text_send_status');
    const approval = saved.get(input.intent);
    return failStatus ? { result: 'unavailable' } : approval
      ? { result: 'found', status: answerFor(approval), approval_closure: closure, deadline_elapsed: false,
        retry_window_closed: false, replaced_by: null, hold, retry }
      : { result: 'not_found' };
  };
  let waitingList: Input[] = [];
  let waitingDetail: Input | ((input: Input) => Input) | null = null;
  let decideAnswer: Input = { result: 'accepted', description: 'The owner approved this exact text and it was queued.' };
  const decisions: Input[] = [];

  function call(name: string, input: Input) {
    requests.push({ operation: name, input: structuredClone(input) });
    return operation(name, input);
  }

  async function open(view: 'Rows' | 'Bubbles' | 'Brief text' | 'Brief call', scope: Scope = textScope) {
    const document = new PageNode('#document');
    class FocusNode extends PageNode {
      setSelectionRange() {}

      contains(target: PageNode | null) {
        for (let node = target; node; node = node.parent) if (node === this) return true;
        return false;
      }
    }
    const host = Object.assign(new PageNode('div'), { ownerDocument: {
      createElement: (tag: string) => new FocusNode(tag), get activeElement() { return document.activeElement; },
    } });
    host.setAttribute('aria-label', view);
    document.append(host);
    let current = true;
    const returned: Origin[] = [];
    const routes: (OriginalRoute | undefined)[] = [];
    const routed: { intent: string | undefined; guarded: boolean }[] = [];
    const openButton = new PageNode('button');
    document.append(openButton);
    const mountScope = scope.origin.kind === 'conversation' && !scope.sourceLine ? { ...scope, sourceLine: recipient.line } : scope;
    const mount = mountSmsComposer(host, { scope: mountScope,
      resolve: (target: Scope) => source(target), store,
      call,
      proposals,
      isCurrent: () => current && sessionOpen, onClose: () => openButton.focus(), openOriginal: (origin: Origin, route?: OriginalRoute) => {
        returned.push(origin);
        routes.push(route);
        routed.push({ intent: records.get(scope.key)?.active?.input.intent, guarded: inspecting });
      },
    });
    await mount.ready;
    const find = (name: string) => host.querySelectorAll('button').find((node) => node.textContent === name);
    const button = (name: string) => { const node = find(name); assert.ok(node, `Missing ${name} in ${host.textContent}`); return node; };
    const input = () => { const box = host.querySelector('textarea'); assert.ok(box, host.textContent); return box; };
    return { document, host, returned, routes, routed, openButton, mount, find, button, input,
      select: async (name: string, label: string) => {
        const select = host.querySelector(`select[aria-label="${name}"]`);
        assert.ok(select);
        const option = select.querySelectorAll('option').find((node) => node.textContent.includes(label));
        assert.ok(option, label);
        select.value = option.value;
        await select.fire('change');
      },
      type: async (words: string) => { const box = input(); box.value = words; await box.fire('input'); },
      press: (name: string) => { const node = button(name); node.focus(); return node.fire('click'); },
      notice: () => host.querySelector('[role="status"]')!.textContent,
      leave: () => { current = false; mount.destroy(); },
    };
  }

  return { sent, open, holdNext, recoveryReads, operations: () => structuredClone(requests), disposition: (next: typeof disposition) => { disposition = next; },
    waiting: (list: Input[], detail: Input | ((input: Input) => Input) | null) => { waitingList = list; waitingDetail = detail; },
    files: (scope: Scope, choice: typeof recipient, files: unknown[]) => {
      const record = records.get(scope.key) ?? { active: null, drafts: {} };
      const slot = JSON.stringify([choice.party, choice.to, choice.line]);
      records.set(scope.key, { ...record, attachments: { ...(record.attachments ?? {}), [slot]: structuredClone(files) } });
    },
    decides: () => structuredClone(decisions),
    decideAnswer: (next: Input) => { decideAnswer = next; },
    omitReplacementProof: (scope: Scope) => {
      const active = records.get(scope.key)?.active as { replacementProof?: LandingProof } | undefined;
      if (active) delete active.replacementProof;
    },
    delayWrites: (gate: Promise<void>) => { writing = gate; }, endSession: () => { sessionOpen = false; },
    restore: (scope: Scope, text: string | null, active: RecordValue['active'] = null) => records.set(scope.key, { active,
      drafts: text === null ? {} : { [JSON.stringify([recipient.party, recipient.to, recipient.line])]: text } }),
    draft: (scope: Scope, choice: typeof recipient, namespace: string | null, value: Slot) => {
      const record = records.get(scope.key) ?? { active: null, drafts: {} };
      const main = JSON.stringify([choice.party, choice.to, choice.line]);
      record.drafts[namespace ? JSON.stringify([namespace, main]) : main] = structuredClone(value);
      records.set(scope.key, record);
    },
    changeApproval: (scope: Scope, mutate: (input: Input) => void) => {
      const input = records.get(scope.key)?.active?.input;
      assert.ok(input);
      mutate(input);
    },
    failWrites: (fail: boolean) => { rejectWrites = fail; },
    failCommit: (fail: boolean) => { rejectCommit = fail; },
    releaseGuard: (guard: typeof releaseGuard) => { releaseGuard = guard; },
    familyGuard: (guard: typeof familyGuard) => { familyGuard = guard; },
    routeFor: (resolve: typeof routeFor) => { routeFor = resolve; },
    replacementFor: (proof: typeof replacementFor) => { replacementFor = proof; },
    current: (scope: Scope) => copy(records.get(scope.key) ?? null),
    source: (next: typeof source) => { source = next; },
    operation: (next: Call) => { operation = next; },
    getOperation: () => operation,
    state: (next: string, nextVersion = version + 1) => { state = next; version = nextVersion; },
    hold: (next: unknown) => { hold = next; },
    retry: (next: unknown) => { retry = next; },
    closure: (next: unknown) => { closure = next; },
    failStatus: (next: boolean) => { failStatus = next; },
  };
}

test('Rows, Bubbles and the exact linked Brief text share typing, with no send authority carried between views', async () => {
  const r = rig();
  const rows = await r.open('Rows');
  rows.mount.focus();
  assert.equal(rows.document.activeElement?.tag, 'h2');
  await rows.type('  Bring the samples.\r\nSecond line. ');
  await rows.press('Review text');
  const departedSend = rows.button('Send');
  rows.leave();
  await departedSend.fire('click');
  const bubbles = await r.open('Bubbles');
  assert.equal(bubbles.input().value, '  Bring the samples.\nSecond line. ');
  assert.equal(bubbles.find('Send'), undefined);
  await bubbles.type('Same words from Bubbles.');
  bubbles.leave();
  const fromBrief = await r.open('Brief text', briefScope);
  assert.equal(fromBrief.input().value, 'Same words from Bubbles.');
  await fromBrief.press('Review text');
  assert.match(fromBrief.host.textContent, /Quinn Moss · \+12025550101/);
  assert.match(fromBrief.host.textContent, /Studio line · \+12025550135 · Paired phone/);
  assert.match(fromBrief.host.textContent, /Brief text on January 2/);
  assert.equal(fromBrief.document.activeElement?.textContent, 'Review text');
  assert.equal(r.sent().length, 0);
  const tapped = fromBrief.button('Send');
  await Promise.all([tapped.fire('click'), tapped.fire('click')]);
  assert.equal(r.sent().length, 1);
  assert.deepEqual(r.sent()[0], { ...smsBriefOrigin, line: recipient.line, phone: recipient.phone,
    sender_binding: recipient.sender_binding, to: recipient.to, revision: recipient.revision,
    text: 'Same words from Bubbles.', confirm: true, intent: r.sent()[0].intent, request_id: r.sent()[0].request_id });
  assert.match(fromBrief.notice(), /Queued/);
  fromBrief.leave();
  const afterSend = await r.open('Rows');
  assert.match(afterSend.notice(), /Queued/);
  await afterSend.press('Open original');
  assert.deepEqual(afterSend.returned, [brief]);
  assert.equal(r.sent().length, 1);
  await afterSend.press('Close');
  assert.equal(afterSend.document.activeElement, afterSend.openButton);
  assert.equal(afterSend.host.children.length, 0);
});

test('Brief calls require exact number and line choices, and isolate drafts by sending line and party', async () => {
  const r = rig();
  r.source(async (scope) => eligible(scope, [recipient, secondNumber, secondLine, { ...secondLine, to: secondNumber.to,
    method: secondNumber.method }]));
  const screen = await r.open('Brief call', callScope);
  assert.match(screen.host.textContent, /New text/);
  assert.equal(screen.find('Review text'), undefined);
  await screen.select('To', secondNumber.to);
  assert.equal(screen.find('Review text'), undefined);
  await screen.select('From', 'Field line');
  await screen.type('Use the side door.');
  await screen.press('Review text');
  await screen.press('Edit');
  assert.equal(screen.document.activeElement?.tag, 'textarea');
  await screen.select('From', 'Studio line');
  assert.equal(screen.input().value, '');
  await screen.type('Different line, different words.');
  await screen.select('From', 'Field line');
  assert.equal(screen.input().value, 'Use the side door.');
  await screen.select('To', recipient.to);
  await screen.select('From', 'Field line');
  assert.equal(screen.input().value, '');
  await screen.select('To', secondNumber.to);
  await screen.select('From', 'Field line');
  await screen.press('Review text');
  assert.match(screen.host.textContent, /Field line · \+12025550136/);
  await screen.press('Send');
  const approval = r.sent()[0];
  assert.equal(approval.origin, 'call');
  assert.equal(approval.matter, callOrigin.matter);
  assert.equal(approval.call, callOrigin.call);
  assert.equal(approval.to, secondNumber.to);
  assert.equal(approval.line, secondLine.line);
  assert.equal(approval.text, 'Use the side door.');
  screen.leave();
  r.source(async (scope) => eligible(scope, [{ ...recipient, party: 'reader2', to: '+12025550191' }]));
  const other = await r.open('Brief call', { ...callScope, key: 'different call and same name' });
  assert.equal(other.input().value, '');
  assert.match(other.host.textContent, /Quinn Moss · \+12025550191/);
});

test('a Brief editor preserves independently selected destination and sender through review', async () => {
  const r = rig();
  const saved = { ...secondNumber, line: secondLine.line, lineName: secondLine.lineName,
    sender_binding: secondLine.sender_binding, revision: 'savedrevision' };
  r.source(async (scope) => ({ ...eligible(scope, [secondLine, saved]), explicitChoice: true }));
  const editor = await r.open('Brief text', briefScope);
  assert.equal(editor.find('Review text'), undefined);
  await editor.select('From', secondLine.lineName);
  assert.equal(editor.find('Review text'), undefined);
  await editor.select('To', saved.to);
  await editor.type('Keep the selected saved number.');
  await editor.press('Review text');
  assert.match(editor.host.textContent, /Saved number/);
  await editor.press('Edit');
  assert.equal(editor.input().value, 'Keep the selected saved number.');
  await editor.press('Review text');
  await editor.press('Send');
  assert.equal(r.sent().length, 1);
  assert.equal(r.sent()[0].to, saved.to);
  assert.equal(r.sent()[0].line, saved.line);
  assert.equal(r.sent()[0].revision, saved.revision);
});

test('a newly mounted alias waits for typing still being written by the previous view', async () => {
  const r = rig();
  const screen = await r.open('Rows');
  const gate = deferred<void>();
  r.delayWrites(gate.promise);
  await screen.type('Keep the last keystroke across a fast tab change.');
  screen.leave();
  let mounted = false;
  const pending = r.open('Brief text', briefScope).then((editor) => { mounted = true; return editor; });
  await new Promise<void>((done) => setImmediate(done));
  assert.equal(mounted, false);
  gate.resolve();
  const reopened = await pending;
  assert.equal(reopened.input().value, 'Keep the last keystroke across a fast tab change.');
  assert.equal(r.sent().length, 0);
});

test('simultaneous aliases preserve both edits and require a choice before approval', async () => {
  const r = rig();
  const original = await r.open('Rows');
  await original.type('Gate');
  const bubbles = await r.open('Bubbles');
  const stale = await r.open('Brief text', briefScope);
  await original.type('North gate');
  const clean = await r.open('Rows');
  assert.equal(clean.input().value, 'North gate');
  await bubbles.input().fire('focus');
  assert.equal(bubbles.input().value, 'North gate');
  await stale.type('Gate at 3');
  const next = await r.open('Bubbles');
  assert.equal(stale.input().value, 'Gate at 3');
  assert.equal(next.input().value, 'North gate');
  assert.match(next.host.textContent, /Saved draftNorth gate.*Other editGate at 3/);
  await next.press('Review text');
  assert.equal(next.find('Send'), undefined);
  await next.press('Use this edit');
  assert.equal(next.input().value, 'Gate at 3');
  await next.press('Review text');
  assert.equal(next.host.querySelector('.sms-composer-words')?.textContent, 'Gate at 3');
  assert.equal(r.sent().length, 0);
});

async function persistedConflict() {
  const r = rig();
  const rows = await r.open('Rows');
  await rows.type('Gate');
  const briefText = await r.open('Brief text', briefScope);
  const independent = await r.open('Bubbles');
  await rows.type('North gate');
  await briefText.type('Gate at 3');
  const choosing = await r.open('Bubbles');
  assert.match(choosing.host.textContent, /Saved draftNorth gate.*Other editGate at 3/);
  assert.ok(briefText.find('Use this edit'));
  await choosing.press('Keep saved draft');
  return { r, briefText, independent };
}

test('a losing conflict producer reloads the chosen draft before Review and the next keystroke', async () => {
  for (const next of ['review', 'type']) {
    const { r, briefText } = await persistedConflict();
    await briefText.press('Use this edit');
    assert.equal(briefText.input().value, 'North gate');
    assert.equal(briefText.find('Use this edit'), undefined);
    if (next === 'type') await briefText.type('North gate before lunch');
    await briefText.press('Review text');
    const expected = next === 'type' ? 'North gate before lunch' : 'North gate';
    assert.equal(briefText.host.querySelector('.sms-composer-words')?.textContent, expected);
    const reopened = await r.open('Rows');
    assert.equal(reopened.input().value, expected);
    assert.equal(reopened.find('Use this edit'), undefined);
    assert.equal(r.sent().length, 0);
  }
});

test('a stale conflict choice retains a new independent conflict without restoring its consumed local edit', async () => {
  const { r, briefText, independent } = await persistedConflict();
  await independent.type('Use the new side entrance');
  await briefText.press('Use this edit');
  assert.equal(briefText.input().value, 'North gate');
  assert.match(briefText.host.textContent, /Use the new side entrance/);
  assert.doesNotMatch(briefText.host.textContent, /Gate at 3/);
  assert.equal(Reflect.get(briefText.button('Review text'), 'disabled'), true);
  await briefText.press('Use this edit');
  await briefText.press('Review text');
  assert.equal(briefText.host.querySelector('.sms-composer-words')?.textContent, 'Use the new side entrance');
  assert.equal(r.sent().length, 0);
});

test('a stale conflict choice preserves a later write or failed copy from the same editor', { timeout: 5000 }, async () => {
  for (const reject of [false, true]) {
    const { r, briefText } = await persistedConflict();
    const gate = deferred<void>();
    r.delayWrites(gate.promise);
    r.failWrites(reject);
    await briefText.type('Use another entrance at 4');
    const change = briefText.press('Use this edit');
    gate.resolve();
    await change;
    assert.equal(briefText.input().value, 'Use another entrance at 4');
    assert.match(briefText.host.textContent, /Use another entrance at 4/);
    assert.equal(Reflect.get(briefText.button('Review text'), 'disabled'), true);
    r.failWrites(false);
    const reopened = await r.open('Rows');
    assert.match(reopened.host.textContent, /Use another entrance at 4/);
    assert.equal(r.sent().length, 0);
  }
});

async function failedCopyConflict({ settle = true } = {}) {
  const r = rig();
  const base = await r.open('Rows');
  await base.type('Gate A');
  const failing = await r.open('Rows');
  const independent = await r.open('Bubbles');
  r.failWrites(true);
  await failing.type('Failed gate B');
  const saver = await r.open('Bubbles');
  assert.ok(saver.find('Save draft'));
  r.failWrites(false);
  await base.type('Committed gate C');
  const winner = await r.open('Bubbles');
  const loser = await r.open('Brief text', briefScope);
  assert.equal(loser.input().value, 'Failed gate B');
  assert.match(loser.host.textContent, /Saved draftCommitted gate C.*Other editFailed gate B/);
  if (settle) await winner.press('Keep saved draft');
  return { r, failing, independent, loser, winner, saver };
}

async function failedCopyWithSavers() {
  const r = rig();
  const rows = await r.open('Rows');
  await rows.type('Gate A');
  const writer = await r.open('Brief text', briefScope);
  r.failWrites(true);
  await writer.type('Failed gate B');
  const saver = await r.open('Bubbles');
  const alias = await r.open('Brief text', briefScope);
  r.failWrites(false);
  assert.ok(saver.find('Save draft'));
  return { r, rows, writer, saver, alias };
}

test('a rejected or rolled-back alias Save leaves one exact recoverable failed edit', async () => {
  for (const fail of ['before-comparison', 'at-commit']) {
    const { r, saver, alias } = await failedCopyWithSavers();
    if (fail === 'at-commit') r.failCommit(true);
    else r.failWrites(true);
    await saver.press('Save draft');
    assert.match(saver.notice(), /could not be saved/);
    const reopened = await r.open('Rows');
    assert.equal(reopened.input().value, 'Failed gate B');
    assert.ok(reopened.find('Save draft'), fail);
    assert.equal(reopened.host.querySelector('[aria-label="Draft versions"]'), null);
    assert.equal(Reflect.get(reopened.button('Review text'), 'disabled'), true);
    await saver.press('Save draft');
    assert.equal(saver.host.querySelector('[aria-label="Draft versions"]'), null);
    r.failCommit(false);
    r.failWrites(false);
    // This peer still holds the object captured before the failed alias retry.
    const recovering = fail === 'at-commit' ? saver : alias;
    await recovering.press('Save draft');
    await recovering.press('Review text');
    assert.equal(recovering.host.querySelector('.sms-composer-words')?.textContent, 'Failed gate B');
    const saved = await r.open('Bubbles');
    assert.equal(saved.input().value, 'Failed gate B');
    assert.equal(Boolean(saved.find('Save draft')), false);
    assert.equal(saved.host.querySelector('[aria-label="Draft versions"]'), null);
    assert.equal(r.sent().length, 0);
  }
});

test('genuine failed input after an alias retry stays distinct from the recovered copy', async () => {
  const { r, saver } = await failedCopyWithSavers();
  r.failWrites(true);
  await saver.press('Save draft');
  await saver.type('Distinct new words.');
  const reopened = await r.open('Rows');
  const variants = reopened.host.querySelector('[aria-label="Draft versions"]');
  assert.ok(variants);
  assert.deepEqual(variants.querySelectorAll('.sms-composer-words').map((node) => node.textContent),
    ['Gate A', 'Failed gate B', 'Distinct new words.']);
  assert.equal(r.sent().length, 0);
});

test('stale Save draft cannot revive a same-ID failure superseded without settlement', async () => {
  for (const newWords of ['New failed gate C', 'Failed gate B']) {
    const { r, writer, saver } = await failedCopyWithSavers();
    r.failWrites(true);
    await writer.type(newWords);
    await r.open('Rows');
    r.failWrites(false);
    await saver.press('Save draft');
    assert.equal(saver.input().value, newWords);
    assert.ok(saver.find('Save draft'));
    await saver.press('Review text');
    assert.equal(saver.find('Send'), undefined);
    await saver.press('Save draft');
    await saver.type(saver.input().value + '!');
    await saver.press('Review text');
    assert.equal(saver.host.querySelector('.sms-composer-words')?.textContent, newWords + '!');
    const reopened = await r.open('Rows');
    assert.equal(reopened.input().value, newWords + '!');
    assert.equal(Boolean(reopened.find('Use this edit')), false);
    assert.equal(r.sent().length, 0);
  }
});

test('normal identical saves and both direct retry controls retire the copy behind a peer Save draft', { timeout: 5000 }, async () => {
  for (const path of ['normal', 'writer', 'alias', 'held-normal']) {
    const { r, rows, writer, saver, alias } = await failedCopyWithSavers();
    r.draft(textScope, recipient, 'another', 'An unrelated draft.');
    const peer = path === 'writer' ? writer : path === 'alias' ? alias : rows;
    if (path === 'held-normal') {
      const held = r.holdNext('update');
      await peer.type('Failed gate B');
      let staleSave;
      try {
        assert.ok(await held.reached.promise);
        await peer.type('Committed gate C');
        staleSave = saver.press('Save draft');
      } finally { held.release.resolve(); await staleSave; }
    } else {
      if (path === 'normal') await peer.type('Failed gate B');
      else await peer.press('Save draft');
      await peer.type('Committed gate C');
      await saver.press('Save draft');
    }
    assert.equal(saver.input().value, 'Committed gate C', path);
    assert.equal(Boolean(saver.find('Use this edit')), false);
    await saver.press('Review text');
    assert.equal(saver.host.querySelector('.sms-composer-words')?.textContent, 'Committed gate C');
    await saver.press('Edit');
    await saver.type(saver.input().value + '!');
    const reopened = await r.open('Rows');
    assert.equal(reopened.input().value, 'Committed gate C!');
    assert.equal(Boolean(reopened.find('Use this edit')), false);
    await reopened.select('Draft', 'An unrelated draft.');
    assert.equal(reopened.input().value, 'An unrelated draft.');
    assert.equal(r.sent().length, 0);
  }
});

test('a committed alias Save permits actual close, reopen and new typing before its acknowledgement', async (t) => {
  for (const outcome of ['late acknowledgement', 'late rejection', 'session change before late rejection']) {
    await t.test(outcome, async () => {
      const { r, saver } = await failedCopyWithSavers();
      r.draft(textScope, recipient, 'another', 'Independent saved words.');
      const independent = await r.open('Rows');
      await independent.select('Draft', 'Independent saved words.');
      r.failWrites(true);
      await independent.type('Independent unsaved words.');
      await r.open('Rows');
      r.failWrites(false);
      const held = r.holdNext('update');
      const saving = saver.press('Save draft');
      let reopening;
      let newSession;
      try {
        assert.match(JSON.stringify(await held.reached.promise), /Failed gate B/);
        await saver.press('Close');
        assert.equal(saver.document.activeElement, saver.openButton);
        assert.equal(saver.host.querySelector('textarea'), null);
        let ready = false;
        reopening = r.open('Brief text', briefScope).then((editor) => { ready = true; return editor; });
        await new Promise<void>((done) => setImmediate(done));
        assert.equal(ready, true, 'The committed draft is readable while its reply is held.');
        const reopened = await reopening;
        assert.equal(reopened.input().value, 'Failed gate B');
        assert.equal(reopened.find('Save draft'), undefined);
        await reopened.type(reopened.input().value + '!');
        await reopened.type(reopened.input().value + '?');
        const after = await r.open('Rows');
        assert.equal(after.input().value, 'Failed gate B!?');
        assert.equal(after.find('Use this edit'), undefined);
        await after.select('Draft', 'Independent unsaved words.');
        assert.equal(after.input().value, 'Independent unsaved words.');
        assert.ok(after.find('Save draft'));
        if (outcome === 'session change before late rejection') {
          r.endSession();
          after.leave();
          newSession = rig();
          const current = await newSession.open('Rows');
          assert.equal(current.input().value, '');
          await current.type('New session words.');
        }
      } finally {
        if (outcome === 'late acknowledgement') held.release.resolve();
        else held.release.reject(new Error('Lost reply after commit'));
        await saving;
        await reopening;
      }
      const final = await (newSession ?? r).open('Rows');
      assert.equal(final.input().value, newSession ? 'New session words.' : 'Failed gate B!?');
      assert.equal(final.find('Save draft'), undefined);
      assert.equal(final.find('Use this edit'), undefined);
      assert.equal(r.sent().length, 0);
    });
  }
});

test('queued saves retain ordering across rollback and an ended adapter session', async (t) => {
  for (const endingSession of [false, true]) {
    await t.test(endingSession ? 'session end' : 'rollback', async () => {
      const { r, saver } = await failedCopyWithSavers();
      const gate = deferred<void>();
      r.delayWrites(gate.promise);
      const saving = saver.press('Save draft');
      let mounted = false;
      const reopening = r.open('Rows').then((editor) => { mounted = true; return editor; });
      await new Promise<void>((done) => setImmediate(done));
      assert.equal(mounted, false);
      assert.match(JSON.stringify(r.current(textScope)), /Gate A/);
      if (endingSession) { r.endSession(); saver.leave(); }
      else r.failCommit(true);
      gate.resolve();
      await saving;
      const reopened = await reopening;
      assert.match(JSON.stringify(r.current(textScope)), /Gate A/);
      if (endingSession) {
        assert.equal(reopened.host.querySelector('textarea'), null);
        const newSession = await rig().open('Rows');
        assert.equal(newSession.input().value, '');
        assert.equal(newSession.find('Save draft'), undefined);
      } else {
        assert.equal(reopened.input().value, 'Failed gate B');
        assert.ok(reopened.find('Save draft'));
        r.failCommit(false);
        await reopened.press('Save draft');
        assert.match(JSON.stringify(r.current(textScope)), /Failed gate B/);
      }
      assert.equal(r.sent().length, 0);
    });
  }
});

test('an aborted normal matching save leaves the failed copy available to retry', async () => {
  const { r, rows, saver } = await failedCopyWithSavers();
  r.failCommit(true);
  await rows.type('Failed gate B');
  await r.open('Rows');
  r.failCommit(false);
  await saver.press('Save draft');
  const reopened = await r.open('Rows');
  assert.equal(reopened.input().value, 'Failed gate B');
  await reopened.press('Review text');
  assert.equal(reopened.host.querySelector('.sms-composer-words')?.textContent, 'Failed gate B');
  assert.equal(r.sent().length, 0);
});

test('a stale Save draft reconciles before Review and typing with either settlement reply order', { timeout: 5000 }, async () => {
  for (const acknowledged of [false, true]) {
    const { r, winner, saver } = await failedCopyConflict({ settle: false });
    const held = r.holdNext('update');
    const keeping = winner.press('Keep saved draft');
    try {
      assert.ok(await held.reached.promise);
      if (acknowledged) { held.release.resolve(); await keeping; }
      await saver.press('Save draft');
      assert.equal(saver.input().value, 'Committed gate C');
      assert.equal(Boolean(saver.find('Use this edit')), false);
      await saver.press('Review text');
      assert.equal(saver.host.querySelector('.sms-composer-words')?.textContent, 'Committed gate C');
      await saver.press('Edit');
      await saver.type(saver.input().value + '!');
      const reopened = await r.open('Rows');
      assert.equal(reopened.input().value, 'Committed gate C!');
      assert.equal(reopened.host.querySelector('[aria-label="Draft versions"]'), null);
    } finally { held.release.resolve(); await keeping; }
    assert.equal(r.sent().length, 0);
  }
});

test('a retired Save draft preserves an independent conflict and a newer same-ID failure', async () => {
  const { r, failing, independent, saver } = await failedCopyConflict();
  await independent.type('Independent location');
  await r.open('Rows');
  r.failWrites(true);
  await failing.type('New failed location');
  await r.open('Rows');
  r.failWrites(false);
  await saver.press('Save draft');
  assert.match(saver.host.textContent, /Independent location/);
  assert.match(saver.host.textContent, /New failed location/);
  assert.doesNotMatch(saver.host.textContent, /Failed gate B/);
  assert.equal(r.sent().length, 0);
});

test('a Save draft copy remains usable after a settlement commit fails', async () => {
  const { r, winner, saver } = await failedCopyConflict({ settle: false });
  r.failCommit(true);
  await winner.press('Keep saved draft');
  assert.match(winner.notice(), /could not be saved/);
  r.failCommit(false);
  await saver.press('Save draft');
  const reopened = await r.open('Rows');
  assert.match(reopened.host.textContent, /Committed gate C.*Failed gate B/);
  assert.equal(r.sent().length, 0);
});

test('input made while an obsolete Save draft remains visible is kept as a new competing edit', async () => {
  const { r, saver } = await failedCopyConflict();
  assert.ok(saver.find('Save draft'));
  await saver.type('Genuine later words.');
  const reopened = await r.open('Rows');
  assert.match(reopened.host.textContent, /Committed gate C.*Genuine later words/);
  assert.doesNotMatch(reopened.host.textContent, /Failed gate B/);
  assert.equal(r.sent().length, 0);
});

test('a committed failed-copy choice takes effect independently of reply order', { timeout: 5000 }, async () => {
  for (const acknowledgement of ['before-choice', 'before-follow-up', 'after-follow-up']) {
    const { r, loser, winner } = await failedCopyConflict({ settle: false });
    const held = r.holdNext('update');
    const choosing = winner.press('Keep saved draft');
    try {
      assert.ok(await held.reached.promise);
      if (acknowledgement === 'before-choice') { held.release.resolve(); await choosing; }
      await loser.press('Use this edit');
      assert.equal(loser.input().value, 'Committed gate C');
      assert.equal(Boolean(loser.find('Use this edit')), false);
      if (acknowledgement === 'before-follow-up') { held.release.resolve(); await choosing; }
      await loser.press('Review text');
      assert.equal(loser.host.querySelector('.sms-composer-words')?.textContent, 'Committed gate C');
      await loser.press('Edit');
      await loser.type(loser.input().value + '!');
      await loser.press('Review text');
      assert.equal(loser.host.querySelector('.sms-composer-words')?.textContent, 'Committed gate C!');
    } finally { held.release.resolve(); await choosing; }
    const reopened = await r.open('Rows');
    assert.equal(reopened.input().value, 'Committed gate C!');
    assert.equal(Boolean(reopened.find('Use this edit')), false);
    assert.equal(r.sent().length, 0);
  }
});

test('a held settlement preserves a distinct failed copy and an independent persisted conflict', { timeout: 5000 }, async () => {
  const { r, failing, independent, loser, winner } = await failedCopyConflict({ settle: false });
  const held = r.holdNext('update');
  const choosing = winner.press('Keep saved draft');
  try {
    assert.ok(await held.reached.promise);
    await independent.type('Independent location');
    await r.open('Rows');
    r.failWrites(true);
    await failing.type('New failed location');
    await r.open('Rows');
    r.failWrites(false);
    await loser.press('Use this edit');
    assert.equal(loser.input().value, 'New failed location');
    assert.match(loser.host.textContent, /Independent location/);
    assert.match(loser.host.textContent, /New failed location/);
    assert.doesNotMatch(loser.host.textContent, /Failed gate B/);
  } finally { held.release.resolve(); await choosing; }
  const reopened = await r.open('Rows');
  assert.match(reopened.host.textContent, /New failed location/);
  assert.doesNotMatch(reopened.host.textContent, /Failed gate B/);
  assert.equal(r.sent().length, 0);
});

test('a failed transaction leaves the exact failed copy recoverable after comparison', async () => {
  const { r, loser, winner } = await failedCopyConflict({ settle: false });
  r.failCommit(true);
  await winner.press('Keep saved draft');
  assert.match(winner.notice(), /could not be saved/);
  r.failCommit(false);
  const current = await r.open('Rows');
  assert.match(current.host.textContent, /Saved draftCommitted gate C.*Other editFailed gate B/);
  await loser.press('Use this edit');
  await loser.press('Review text');
  assert.equal(loser.host.querySelector('.sms-composer-words')?.textContent, 'Failed gate B');
  assert.equal(r.sent().length, 0);
});

test('the deciding chooser can type from its commit before either acknowledgement outcome', { timeout: 5000 }, async (t) => {
  for (const choice of ['Keep saved draft', 'Use this edit']) {
    for (const reject of [true, false]) await t.test(`${choice}, ${reject ? 'lost reply' : 'late success'}`, async () => {
      const { r, loser: deciding } = await failedCopyConflict({ settle: false });
      const expected = choice === 'Keep saved draft' ? 'Committed gate C' : 'Failed gate B';
      const held = r.holdNext('update');
      const choosing = deciding.press(choice);
      let complete = false;
      void choosing.then(() => { complete = true; });
      try {
        await held.reached.promise;
        await new Promise<void>((done) => setImmediate(done));
        assert.equal(complete, true, 'The deciding view can edit again at commit.');
        assert.equal(deciding.input().value, expected);
        assert.equal(deciding.find('Use this edit'), undefined);
        await deciding.type(deciding.input().value + '!');
        const peer = await r.open('Rows');
        assert.equal(peer.input().value, expected + '!');
        assert.equal(peer.find('Use this edit'), undefined);
      } finally {
        if (reject) held.release.reject(new Error('Lost conflict-choice reply after commit'));
        else held.release.resolve();
        await choosing;
      }
      assert.equal(deciding.input().value, expected + '!');
      assert.doesNotMatch(deciding.notice(), /could not be saved/);
      assert.equal(r.sent().length, 0);
    });
  }
});

test('session denial or rollback before a choice commits leaves the saved and failed words intact', async () => {
  for (const deny of [true, false]) {
    const { r, loser: deciding } = await failedCopyConflict({ settle: false });
    const before = r.current(textScope);
    if (deny) r.endSession();
    else r.failCommit(true);
    await deciding.press('Use this edit');
    assert.deepEqual(r.current(textScope), before);
    if (!deny) {
      r.failCommit(false);
      const peer = await r.open('Rows');
      assert.match(peer.host.textContent, /Saved draftCommitted gate C.*Other editFailed gate B/);
    }
    assert.equal(r.sent().length, 0);
  }
});

test('a losing failed-copy chooser reviews and extends the peer’s committed version', async () => {
  for (const typeNext of [false, true]) {
    const { r, loser } = await failedCopyConflict();
    await loser.press('Use this edit');
    assert.equal(loser.input().value, 'Committed gate C');
    assert.equal(loser.find('Use this edit'), undefined);
    if (typeNext) await loser.type(loser.input().value + '!');
    await loser.press('Review text');
    const expected = typeNext ? 'Committed gate C!' : 'Committed gate C';
    assert.equal(loser.host.querySelector('.sms-composer-words')?.textContent, expected);
    const check = await r.open('Rows');
    assert.equal(check.input().value, expected);
    assert.equal(check.find('Use this edit'), undefined);
    assert.equal(r.sent().length, 0);
  }
});

test('a stale chooser reloads the exact superseding failed copy and advances its baseline', async () => {
  for (const newer of ['Failed gate D', 'Failed gate B']) {
    const { r, failing, loser, independent } = await failedCopyConflict({ settle: false });
    if (newer !== 'Failed gate B') await independent.type('Independent location');
    r.failWrites(true);
    await failing.type(newer);
    await r.open('Rows');
    r.failWrites(false);
    await loser.press('Use this edit');
    assert.match(loser.notice(), /draft changed again/);
    assert.equal(loser.input().value, newer);
    if (newer === 'Failed gate D') {
      assert.match(loser.host.textContent, /Independent location/);
      assert.doesNotMatch(loser.host.textContent, /Failed gate B/);
      r.failCommit(true);
      await loser.host.querySelectorAll('button').filter((node) => node.textContent === 'Use this edit').at(-1)!.fire('click');
      assert.match(loser.notice(), /could not be saved/);
      r.failCommit(false);
      const restored = await r.open('Bubbles');
      assert.equal(restored.input().value, newer);
      assert.match(restored.host.textContent, /Independent location/);
    }
    await loser.host.querySelectorAll('button').filter((node) => node.textContent === 'Use this edit').at(-1)!.fire('click');
    const reopened = await r.open('Rows');
    assert.equal(reopened.input().value, newer);
    assert.equal(loser.input().value, newer);
    await loser.type(loser.input().value + '!');
    await loser.press('Review text');
    assert.equal(loser.host.querySelector('.sms-composer-words')?.textContent, newer + '!');
    const latest = await r.open('Rows');
    assert.equal(latest.input().value, newer + '!');
    assert.equal(latest.find('Use this edit'), undefined);
    assert.equal(r.sent().length, 0);
  }
});

test('input after the stale chooser opened remains a distinct edit', async () => {
  const { r, failing, independent, loser } = await failedCopyConflict({ settle: false });
  await independent.type('Independent location');
  r.failWrites(true);
  await failing.type('Failed gate D');
  await r.open('Rows');
  r.failWrites(false);
  const staleChoice = loser.button('Use this edit');
  await loser.type('My genuine later words.');
  await staleChoice.fire('click');
  assert.equal(loser.input().value, 'My genuine later words.');
  const reopened = await r.open('Bubbles');
  assert.match(reopened.host.textContent, /Independent location/);
  assert.match(reopened.host.textContent, /My genuine later words/);
  assert.match(reopened.host.textContent, /Failed gate D/);
  assert.doesNotMatch(reopened.host.textContent, /Failed gate B/);
  assert.equal(r.sent().length, 0);
});

test('a consumed failed copy stays gone when a newer failed write and independent conflict arrive', async () => {
  const { r, failing, independent, loser } = await failedCopyConflict();
  await independent.type('Independent location');
  await r.open('Rows');
  r.failWrites(true);
  await failing.type('New failed location');
  await r.open('Rows');
  r.failWrites(false);
  await loser.press('Use this edit');
  assert.equal(loser.input().value, 'New failed location');
  assert.match(loser.host.textContent, /Independent location/);
  assert.match(loser.host.textContent, /New failed location/);
  assert.doesNotMatch(loser.host.textContent, /Failed gate B/);
  assert.equal(Reflect.get(loser.button('Review text'), 'disabled'), true);
  assert.equal(r.sent().length, 0);
});

test('a consumed failed copy does not retire a newer pending local edit', { timeout: 5000 }, async () => {
  const { r, loser, winner } = await failedCopyConflict({ settle: false });
  const held = r.holdNext('update');
  const keeping = winner.press('Keep saved draft');
  const saving = deferred<void>();
  try {
    assert.ok(await held.reached.promise);
    r.delayWrites(saving.promise);
    await loser.type('New edit while the chooser is visible');
    const choosing = loser.press('Use this edit');
    saving.resolve();
    await choosing;
  } finally { saving.resolve(); held.release.resolve(); await keeping; }
  assert.equal(loser.input().value, 'New edit while the chooser is visible');
  assert.match(loser.host.textContent, /New edit while the chooser is visible/);
  assert.doesNotMatch(loser.host.textContent, /Failed gate B/);
  assert.equal(Reflect.get(loser.button('Review text'), 'disabled'), true);
  assert.equal(r.sent().length, 0);
});

test('a failed save keeps its words across remount and can be saved after storage recovers', async () => {
  const r = rig();
  const rows = await r.open('Rows');
  await rows.type('Earlier committed words.');
  const bubbles = await r.open('Bubbles');
  r.failWrites(true);
  await bubbles.type('Keep my failed write.');
  bubbles.leave();
  const fromBrief = await r.open('Brief text', briefScope);
  assert.equal(fromBrief.input().value, 'Keep my failed write.');
  assert.ok(fromBrief.find('Save draft'));
  await fromBrief.press('Review text');
  assert.equal(fromBrief.find('Send'), undefined);
  r.failWrites(false);
  await fromBrief.press('Save draft');
  fromBrief.leave();
  const reopened = await r.open('Rows');
  assert.equal(reopened.input().value, 'Keep my failed write.');
});

test('Rows, Bubbles and Brief retain their original baselines after sharing a failed save', async () => {
  const r = rig();
  const initial = await r.open('Rows');
  await initial.type('Gate');
  const failed = await r.open('Rows');
  r.failWrites(true);
  await failed.type('East gate');
  await failed.press('Close');
  const rows = await r.open('Rows');
  const bubbles = await r.open('Bubbles');
  const fromBrief = await r.open('Brief text', briefScope);
  for (const view of [rows, bubbles, fromBrief]) assert.equal(view.input().value, 'East gate');
  r.failWrites(false);
  await rows.type('East gate after lunch');
  const committed = await r.open('Rows');
  assert.equal(committed.input().value, 'East gate after lunch');
  await bubbles.type('East gate at 3');
  await fromBrief.type('East gate at 4');
  bubbles.leave();
  fromBrief.leave();
  const reopened = await r.open('Brief text', briefScope);
  assert.equal(reopened.input().value, 'East gate after lunch');
  const versions = reopened.host.querySelector('[aria-label="Draft versions"]');
  assert.ok(versions);
  assert.match(versions.textContent, /East gate after lunch/);
  assert.match(versions.textContent, /East gate at 3/);
  assert.match(versions.textContent, /East gate at 4/);
  await reopened.press('Review text');
  assert.equal(reopened.find('Send'), undefined);
  await reopened.press('Keep saved draft');
  await reopened.press('Review text');
  assert.equal(reopened.host.querySelector('.sms-composer-words')?.textContent, 'East gate after lunch');
});

test('the same recovered words converge across editors and remain ready for review', async () => {
  const r = rig();
  const first = await r.open('Rows');
  await first.type('Gate');
  const failed = await r.open('Rows');
  r.failWrites(true);
  await failed.type('Use the east gate');
  await failed.press('Close');
  const rows = await r.open('Rows');
  const bubbles = await r.open('Bubbles');
  r.failWrites(false);
  await rows.press('Save draft');
  await bubbles.press('Save draft');
  assert.equal(bubbles.host.querySelector('[aria-label="Draft versions"]'), null);
  await bubbles.press('Review text');
  assert.equal(bubbles.host.querySelector('.sms-composer-words')?.textContent, 'Use the east gate');
});

test('a successful save retires a failed copy of the exact same draft', async () => {
  const r = rig();
  const rows = await r.open('Rows');
  const bubbles = await r.open('Bubbles');
  const text = 'Use gate A at 12:45.\n  Bring the keys. ';
  r.failWrites(true);
  await rows.type(text);
  const recovered = await r.open('Brief text', briefScope);
  assert.equal(recovered.input().value, text);
  assert.ok(recovered.find('Save draft'));

  r.failWrites(false);
  await bubbles.type(text);
  await rows.press('Close');
  await bubbles.press('Close');
  const reopened = await r.open('Rows');
  assert.equal(reopened.input().value, text);
  assert.ok(!reopened.host.querySelector('[aria-label="Draft versions"]'), 'The same words should need no conflict choice');
  assert.equal(reopened.find('Save draft'), undefined);
  await reopened.press('Close');
  const review = await r.open('Bubbles');
  await review.press('Review text');
  assert.equal(review.host.querySelector('.sms-composer-words')?.textContent, text);
  await review.press('Close');

  // The recovered alias still has its own pre-save baseline.
  const later = 'Use gate B at 12:45.';
  await recovered.type(later);
  await recovered.press('Close');
  const divergent = await r.open('Brief text', briefScope);
  const versions = divergent.host.querySelector('[aria-label="Draft versions"]');
  assert.ok(versions);
  assert.deepEqual(versions.querySelectorAll('.sms-composer-words').map((node) => node.textContent), [text, later]);
  await divergent.press('Review text');
  assert.equal(divergent.find('Send'), undefined);
  await divergent.press('Use this edit');
  assert.equal(divergent.input().value, later);
  assert.equal(r.sent().length, 0);
});

test('two successful identical writes leave one reviewable draft', async () => {
  const r = rig();
  const rows = await r.open('Rows');
  const bubbles = await r.open('Bubbles');
  await rows.type('Use the front gate.');
  await bubbles.type('Use the front gate.');
  const reopened = await r.open('Brief text', briefScope);
  assert.equal(reopened.host.querySelector('[aria-label="Draft versions"]'), null);
  await reopened.press('Review text');
  assert.equal(reopened.host.querySelector('.sms-composer-words')?.textContent, 'Use the front gate.');
  assert.equal(r.sent().length, 0);
});

test('a failed write of already committed words needs no extra write or choice', async () => {
  const r = rig();
  const rows = await r.open('Rows');
  const bubbles = await r.open('Bubbles');
  await rows.type('Use the front gate.');
  const committed = await r.open('Brief text', briefScope);
  assert.equal(committed.input().value, 'Use the front gate.');

  r.failWrites(true);
  await bubbles.type('Use the front gate.');
  const reopened = await r.open('Rows');
  assert.equal(reopened.host.querySelector('[aria-label="Draft versions"]'), null);
  assert.equal(reopened.find('Save draft'), undefined);
  await reopened.press('Review text');
  assert.equal(reopened.host.querySelector('.sms-composer-words')?.textContent, 'Use the front gate.');
  assert.equal(r.sent().length, 0);
});

test('a delayed conflict choice preserves a subsequent failed edit under the same local edit ID', { timeout: 5000 }, async () => {
  const r = rig();
  const rows = await r.open('Rows');
  const bubbles = await r.open('Bubbles');
  r.failWrites(true);
  await rows.type('Try the first gate.');
  await bubbles.type('Try the second gate.');
  const briefView = await r.open('Brief text', briefScope);
  assert.match(briefView.host.textContent, /first gate.*second gate/);
  r.failWrites(false);
  const held = r.holdNext('update');
  const choice = briefView.press('Keep saved draft');
  try {
    assert.ok(await held.reached.promise);
    r.failWrites(true);
    await bubbles.type('Use the loading entrance instead.');
    await bubbles.press('Close');
    const stillHeld = await r.open('Rows');
    assert.match(stillHeld.host.textContent, /Use the loading entrance instead\./);
  } finally {
    held.release.resolve();
    await choice;
  }
  const reopened = await r.open('Bubbles');
  assert.equal(reopened.input().value, 'Use the loading entrance instead.');
  assert.equal(r.sent().length, 0);
});

test('two failed writes retain distinct words, including whitespace, within their sending line', async () => {
  const r = rig();
  r.source(async (scope) => eligible(scope, [recipient, secondLine]));
  const rows = await r.open('Rows');
  const bubbles = await r.open('Bubbles');
  await rows.select('From', 'Studio line');
  await bubbles.select('From', 'Studio line');
  r.failWrites(true);
  await rows.type('Use the gate.');
  await bubbles.type('Use the gate. ');
  const remount = await r.open('Brief text', briefScope);
  await remount.select('From', 'Studio line');
  const failurePanel = remount.host.querySelector('[aria-label="Draft versions"]');
  assert.ok(failurePanel);
  assert.deepEqual(failurePanel.querySelectorAll('.sms-composer-words').map((node) => node.textContent),
    ['(Empty draft)', 'Use the gate.', 'Use the gate. ']);

  r.failWrites(false);
  await remount.select('From', 'Field line');
  assert.equal(remount.input().value, '');
  await remount.type('Use the gate.');
  const reopened = await r.open('Rows');
  await reopened.select('From', 'Studio line');
  const originals = reopened.host.querySelector('[aria-label="Draft versions"]');
  assert.ok(originals);
  assert.deepEqual(originals.querySelectorAll('.sms-composer-words').map((node) => node.textContent),
    ['(Empty draft)', 'Use the gate.', 'Use the gate. ']);
  await originals.querySelectorAll('button').at(-1)!.fire('click');
  assert.equal(reopened.input().value, 'Use the gate. ');
  await reopened.select('From', 'Field line');
  assert.equal(reopened.input().value, 'Use the gate.');
  assert.equal(r.sent().length, 0);
});

test('missing, denied, transcript-only, ambiguous and unverified sources show no send action', async () => {
  const r = rig();
  for (const [result, note] of [['missing', /no longer available/], ['denied', /denied/], ['unavailable', /could not be checked/],
    ['no_number', /no verified number/], ['group', /one verified counterpart/], ['no_line', /no verified paired phone/]] as const) {
    r.source(async () => ({ result }));
    const screen = await r.open('Brief call', callScope);
    assert.match(screen.notice(), note);
    assert.equal(screen.find('Review text'), undefined);
    screen.leave();
  }
  r.source(async (scope) => eligible(scope, [recipient, secondNumber]));
  const mixedText = await r.open('Rows');
  assert.match(mixedText.notice(), /one verified counterpart/);
  mixedText.leave();
  r.source(async (scope) => eligible(scope, [{ ...recipient, to: 'Look for 202-555-0101 in the transcript' }]));
  const transcript = await r.open('Brief call', callScope);
  assert.match(transcript.notice(), /could not be checked/);
  transcript.leave();
  r.source(async (scope) => eligible({ ...scope, origin: { ...brief, message: 'anothertext' } }));
  const different = await r.open('Brief text', briefScope);
  assert.match(different.notice(), /changed/);
  assert.equal(r.sent().length, 0);
});

test('revision change, denied recheck and known operation refusal preserve the local draft', async () => {
  const r = rig();
  const screen = await r.open('Brief text', briefScope);
  await screen.type('A draft to keep.');
  await screen.press('Review text');
  r.source(async (scope) => eligible(scope, [{ ...recipient, revision: 'changed' }]));
  await screen.press('Send');
  assert.match(screen.notice(), /changed/);
  assert.equal(screen.input().value, 'A draft to keep.');
  await screen.press('Review text');
  r.source(async () => ({ result: 'denied' }));
  await screen.press('Send');
  assert.match(screen.notice(), /denied/);
  assert.equal(r.sent().length, 0);
  r.source(async (scope) => eligible(scope));
  await screen.press('Check original');
  assert.equal(screen.input().value, 'A draft to keep.');
  r.operation(async () => ({ result: 'refused' }));
  await screen.press('Review text');
  await screen.press('Send');
  assert.match(screen.notice(), /refused.*draft is kept/);
  assert.equal(screen.input().value, 'A draft to keep.');
});

test('stale confirmation is fenced on navigation and a concurrent mount cannot approve a second intent', async () => {
  const r = rig();
  const rows = await r.open('Rows');
  await rows.type('A verified draft.');
  await rows.press('Review text');
  const pending = deferred<unknown>();
  r.source(() => pending.promise);
  const result = rows.press('Send');
  rows.leave();
  pending.resolve(eligible(textScope));
  await result;
  assert.equal(r.sent().length, 0);
  assert.equal(rows.host.children.length, 0);
  r.source(async (scope) => eligible(scope));
  const a = await r.open('Rows');
  const b = await r.open('Bubbles');
  await a.press('Review text');
  await b.press('Review text');
  await Promise.all([a.press('Send'), b.press('Send')]);
  assert.equal(r.sent().length, 1);
});

test('a committed approval survives navigation while the store response and recovery acceptance are delayed', { timeout: 5000 }, async () => {
  for (const acceptedFirst of [true, false]) {
    const r = rig();
    const normal = r.getOperation();
    const called = deferred<Input>();
    const accept = deferred<void>();
    r.operation(async (name, input) => {
      if (name === 'text_send') { called.resolve(input); await accept.promise; }
      return normal(name, input);
    });
    const rows = await r.open('Rows');
    await rows.type('A committed approval.');
    await rows.press('Review text');
    const held = r.holdNext('update');
    const departing = rows.press('Send');
    const committed = await held.reached.promise;
    rows.leave();
    const bubbles = await r.open('Bubbles');
    await bubbles.press('Review original request');
    const sending = bubbles.press('Send same request');
    try {
      assert.deepEqual(await called.promise, committed?.active?.input);
      if (acceptedFirst) { accept.resolve(); await sending; }
      held.release.resolve();
      await departing;
      if (!acceptedFirst) { accept.resolve(); await sending; }
      const reopened = await r.open('Rows');
      assert.match(reopened.notice(), /Queued/);
      assert.equal(reopened.find('Review text'), undefined);
      assert.equal(r.sent().length, 1);
    } finally { accept.resolve(); held.release.resolve(); }
  }
});

test('a held submission can close and reopen without a second approval', { timeout: 5000 }, async () => {
  const r = rig();
  const normal = r.getOperation();
  const accepted = deferred<void>();
  const release = deferred<void>();
  r.operation(async (name, input) => {
    const answer = await normal(name, input);
    if (name === 'text_send') { accepted.resolve(); await release.promise; }
    return answer;
  });
  const rows = await r.open('Rows');
  await rows.type('Check this after reopening.');
  await rows.press('Review text');
  const sending = rows.press('Send');
  try {
    await accepted.promise;
    await rows.press('Close');
    assert.equal(rows.host.children.length, 0);
    assert.equal(rows.document.activeElement, rows.openButton);
    const bubbles = await r.open('Bubbles');
    assert.match(bubbles.notice(), /Queued/);
    assert.equal(r.sent().length, 1);
  } finally { release.resolve(); await sending; }
});

test('a late accepted reply reloads the released slot and its latest draft versions', { timeout: 5000 }, async () => {
  for (const variant of ['consumed', 'retained-slot', 'saved', 'unsaved', 'conflicting']) {
    const r = rig();
    const normal = r.getOperation();
    const accepted = deferred<void>();
    const release = deferred<void>();
    r.operation(async (name, input) => {
      const answer = await normal(name, input);
      if (name === 'text_send') { accepted.resolve(); await release.promise; }
      return answer;
    });
    if (variant === 'retained-slot') {
      r.restore(textScope, 'Keep the separate main draft.');
      r.draft(textScope, recipient, 'retained', 'Earlier replacement words.');
    }
    const rows = await r.open('Rows');
    if (variant === 'retained-slot') await rows.select('Draft', 'Earlier replacement words.');
    await rows.type('Words already submitted.');
    await rows.press('Review text');
    const sending = rows.press('Send');
    let patch = '';
    try {
      await accepted.promise;
      const peer = await r.open('Brief text', briefScope);
      assert.match(peer.notice(), /Queued/);
      r.state('sent');
      await peer.press('Check status');
      await peer.press('Write another text');
      assert.equal(peer.input().value, variant === 'retained-slot' ? 'Keep the separate main draft.' : '');
      if (variant !== 'consumed' && variant !== 'retained-slot') {
        const competing = variant === 'conflicting' ? await r.open('Bubbles') : null;
        patch = 'A later draft.';
        if (variant === 'unsaved') r.failWrites(true);
        await peer.type(patch);
        if (variant === 'unsaved') {
          await peer.press('Close');
          await r.open('Bubbles');
          r.failWrites(false);
        }
        if (competing) await competing.type('A separate competing edit.');
      }
      rows.button('Close').focus();
    } finally { release.resolve(); await sending; }
    assert.equal(rows.input().value, patch, variant);
    assert.equal(Reflect.get(rows.input(), 'disabled'), false);
    assert.equal(rows.document.activeElement, rows.button('Close'));
    assert.doesNotMatch(rows.host.textContent, /Words already submitted/);
    if (variant === 'retained-slot') assert.equal(rows.host.querySelector('select[aria-label="Draft"]')?.value, 'retained');
    if (variant === 'conflicting') {
      assert.match(rows.host.textContent, /A separate competing edit/);
      assert.equal(Reflect.get(rows.button('Review text'), 'disabled'), true);
      await rows.press('Keep saved draft');
    }
    if (variant === 'unsaved') assert.ok(rows.find('Save draft'));
    await rows.type('A clean follow-up draft.');
    await rows.press('Review text');
    assert.equal(rows.host.querySelector('.sms-composer-words')?.textContent, 'A clean follow-up draft.');
    if (variant === 'retained-slot') {
      const reopened = await r.open('Bubbles');
      assert.equal(reopened.input().value, 'Keep the separate main draft.');
    }
    assert.equal(r.sent().length, 1);
  }
});

async function interruptedRows() {
  const r = rig();
  const normal = r.getOperation();
  r.operation(async (name, input) => {
    if (name === 'text_send_origin' && input.intent === r.sent()[0]?.intent) return { result: 'found', origin: conversation };
    if (name === 'text_send' && r.sent().length === 1) return { result: 'unavailable' };
    return normal(name, input);
  });
  const rows = await r.open('Rows');
  await rows.type('Original Texts words.');
  await rows.press('Review text');
  await rows.press('Send');
  return { r, rows };
}

test('terminal release consumes the exact version admitted by an identical exact resend', async () => {
  for (const later of ['none', 'same-text', 'conflict']) {
    const { r, rows } = await interruptedRows();
    const request = r.sent()[0];
    r.draft(textScope, recipient, 'another', 'An unrelated successor draft.');
    const draft = await r.open('Bubbles');
    await draft.press('Edit draft');
    await draft.type('Intermediate words.');
    await draft.type(request.text!);
    await rows.press('Check status');
    await rows.press('Review original request');
    const dispatch = r.holdNext('update');
    const sending = rows.press('Send same request');
    let consumed: string | null | undefined;
    try {
      const committed = await dispatch.reached.promise;
      consumed = committed?.active?.dispatch?.version;
      assert.equal(typeof consumed, 'string');
      assert.deepEqual(committed?.active?.dispatch?.input, request);
    } finally { dispatch.release.resolve(); await sending; }
    assert.deepEqual(r.sent(), [request, request]);
    if (later !== 'none') r.draft(textScope, recipient, null, {
      text: request.text!, version: later === 'same-text' ? 'newer-version' : consumed!,
      conflicts: later === 'conflict' ? [{ id: 'independent', text: 'Unrelated conflict.' }] : [],
    });
    r.state('sent');
    await rows.press('Check status');
    await rows.press('Write another text');
    assert.equal(rows.input().value, later === 'same-text' ? request.text : '');
    if (later === 'conflict') assert.match(rows.host.textContent, /Unrelated conflict/);
    await rows.select('Draft', 'An unrelated successor draft.');
    assert.equal(rows.input().value, 'An unrelated successor draft.');
  }
});

test('a failed or unresolved exact resend leaves its matching draft version intact', async () => {
  for (const result of ['refused', 'unavailable']) {
    const { r, rows } = await interruptedRows();
    const original = r.sent()[0];
    const normal = r.getOperation();
    r.operation(async (name, input) => name === 'text_send' ? { result } : normal(name, input));
    await rows.press('Review original request');
    await rows.press('Send same request');
    assert.deepEqual(r.sent(), [original, original]);
    assert.equal(Boolean(rows.find('Write another text')), false);
    if (result === 'unavailable') await rows.press('Edit draft');
    assert.equal(rows.input().value, original.text);
  }
});

async function peerRecovers(r: ReturnType<typeof rig>, queueBrief: boolean) {
  const bubbles = await r.open('Bubbles');
  await bubbles.press('Review original request');
  await bubbles.press('Send same request');
  assert.deepEqual(r.sent()[1], r.sent()[0]);
  const alias = await r.open('Brief text', briefScope);
  r.state('sent');
  await alias.press('Check status');
  await alias.press('Write another text');
  await alias.type('The current Brief draft.');
  if (queueBrief) {
    r.state('queued');
    await alias.press('Review text');
    await alias.press('Send');
    assert.equal(r.sent()[2].origin, 'brief_text');
    assert.match(alias.notice(), /Queued/);
  }
}

test('Back to status from exact recovery review reconciles a released draft or the current Brief approval', async () => {
  for (const queueBrief of [false, true]) {
    const { r, rows } = await interruptedRows();
    await rows.press('Review original request');
    await peerRecovers(r, queueBrief);
    await rows.press('Back to status');
    assert.equal(rows.find('Send same request'), undefined);
    if (queueBrief) {
      assert.match(rows.notice(), /Queued/);
      assert.match(rows.host.textContent, /Brief text on January 2/);
      await rows.press('Open original');
      assert.deepEqual(rows.returned, [brief]);
    } else {
      assert.equal(Boolean(rows.find('Open original')), false);
      assert.equal(rows.input().value, 'The current Brief draft.');
      assert.equal(rows.document.activeElement, rows.input());
    }
    assert.equal(r.sent().length, queueBrief ? 3 : 2);
  }
});

test('an unresolved or pending-edit original action reconciles before opening anything', async () => {
  for (const fromDraft of [false, true]) {
    for (const queueBrief of [false, true]) {
      const { r, rows } = await interruptedRows();
      if (fromDraft) await rows.press('Edit draft');
      await rows.press('Open original');
      assert.deepEqual(rows.returned, [conversation]);
      assert.equal(r.sent().length, 1);
      await peerRecovers(r, queueBrief);
      await rows.press('Open original');
      if (queueBrief) assert.deepEqual(rows.returned, [conversation, brief]);
      else {
        assert.deepEqual(rows.returned, [conversation]);
        assert.equal(rows.input().value, 'The current Brief draft.');
      }
      assert.equal(r.sent().length, queueBrief ? 3 : 2);
    }
  }
});

test('a stale earlier-original action stays put after another view replaces the approval', async () => {
  const r = rig();
  const rows = await r.open('Rows');
  await rows.type('Earlier Texts words.');
  await rows.press('Review text');
  await rows.press('Send');
  closedSuccessor(r, recipient, 'sent', brief);
  await rows.press('Check status');
  await rows.press('Edit earlier draft');
  await rows.press('Open earlier original');
  assert.deepEqual(rows.returned, [conversation]);
  const peer = await r.open('Brief text', briefScope);
  await peer.press('Write another text');
  await peer.type('New exact Brief approval.');
  await peer.press('Review text');
  await peer.press('Send');
  await rows.press('Open earlier original');
  assert.deepEqual(rows.returned, [conversation]);
  assert.match(rows.notice(), /approval changed/);
  assert.equal(r.sent().length, 2);
});

test('Close remains usable during a shared check before an admitted original opens', { timeout: 5000 }, async () => {
  const { r, rows } = await interruptedRows();
  const check = r.holdNext('read');
  const opening = rows.press('Open original');
  try {
    await check.reached.promise;
    await rows.press('Close');
    assert.equal(rows.document.activeElement, rows.openButton);
  } finally {
    check.release.resolve();
    await opening;
  }
  assert.deepEqual(rows.returned, []);
  assert.equal(r.sent().length, 1);
});

async function originalGesture(kind: 'unresolved' | 'earlier' | 'accepted') {
  if (kind === 'unresolved') return interruptedRows();
  const r = rig();
  const normal = r.getOperation();
  r.operation(async (name, input) => name === 'text_send_origin' && input.intent === r.sent()[0]?.intent
    ? { result: 'found', origin: conversation } : normal(name, input));
  const rows = await r.open('Rows');
  await rows.type('The approved Texts draft.');
  await rows.press('Review text');
  await rows.press('Send');
  if (kind === 'earlier') {
    closedSuccessor(r, recipient, 'sent', brief);
    await rows.press('Check status');
    await rows.press('Edit earlier draft');
  }
  return { r, rows };
}

async function peerReleasesOriginal(r: ReturnType<typeof rig>, queueBrief: boolean) {
  const peer = await r.open('Brief text', briefScope);
  r.state('sent');
  await peer.press('Check status');
  await peer.press('Write another text');
  await peer.type('Peer words after release.');
  if (queueBrief) {
    r.state('queued');
    await peer.press('Review text');
    await peer.press('Send');
    assert.equal(r.sent().at(-1)?.origin, 'brief_text');
  }
}

test('a held original read honors a peer release or replacement for each original action', { timeout: 5000 }, async () => {
  for (const kind of ['unresolved', 'earlier', 'accepted'] as const) {
    for (const queueBrief of [false, true]) {
      const { r, rows } = await originalGesture(kind);
      const original = r.sent()[0];
      const check = r.holdNext('read');
      const opening = rows.press(kind === 'earlier' ? 'Open earlier original' : 'Open original');
      try {
        assert.deepEqual((await check.reached.promise)?.active?.input, original);
        if (kind === 'unresolved') await peerRecovers(r, queueBrief);
        else await peerReleasesOriginal(r, queueBrief);
        if (queueBrief) rows.openButton.focus();
        else rows.button('Close').focus();
        assert.deepEqual(rows.returned, []);
      } finally {
        check.release.resolve();
        await opening;
      }
      if (queueBrief) {
        if (kind === 'earlier') {
          assert.deepEqual(rows.returned, []);
          assert.deepEqual(rows.routed, []);
          assert.match(rows.notice(), /approval changed/);
        } else {
          assert.deepEqual(rows.returned, [brief], kind);
          assert.deepEqual(rows.routed, [{ intent: r.sent().at(-1)?.intent, guarded: true }]);
          assert.match(rows.notice(), /Queued/);
        }
        assert.equal(rows.document.activeElement, rows.openButton);
      } else {
        assert.deepEqual(rows.returned, [], kind);
        assert.equal(rows.input().value, kind === 'unresolved' ? 'The current Brief draft.' : 'Peer words after release.');
        assert.equal(rows.document.activeElement, rows.button('Close'));
      }
      assert.equal(r.sent().length, (kind === 'unresolved' ? 2 : 1) + Number(queueBrief));
    }
  }
});

test('the original callback runs under the guard and observes a peer commit that wins before it', { timeout: 5000 }, async () => {
  for (const kind of ['unresolved', 'accepted'] as const) {
    const { r, rows } = await originalGesture(kind);
    await rows.press('Open original');
    assert.deepEqual(rows.returned, [conversation]);
    assert.deepEqual(rows.routed, [{ intent: r.sent()[0].intent, guarded: true }]);
    const guard = r.holdNext('inspect');
    const opening = rows.press('Open original');
    try {
      assert.deepEqual((await guard.reached.promise)?.active?.input, r.sent()[0]);
      if (kind === 'unresolved') await peerRecovers(r, true);
      else await peerReleasesOriginal(r, true);
      assert.deepEqual(rows.returned, [conversation]);
    } finally { guard.release.resolve(); await opening; }
    assert.deepEqual(rows.returned, [conversation, brief]);
    assert.deepEqual(rows.routed, [
      { intent: r.sent()[0].intent, guarded: true }, { intent: r.sent().at(-1)?.intent, guarded: true },
    ]);
    assert.equal(r.sent().length, kind === 'unresolved' ? 3 : 2);
  }
});

test('exact Texts routes distinguish equal thread IDs on the current and historical source lines', async () => {
  const { r, rows } = await originalGesture('accepted');
  const admitted = r.sent()[0];
  // The leaf sends from Field, but the two proven originals are on Studio
  // and Field respectively. Sending line and original line are independent.
  const successor = closedSuccessor(r, secondLine, 'queued');
  const leafRoute = { ...conversation, line: recipient.line };
  const earlierRoute = { ...conversation, line: secondLine.line };
  r.routeFor(({ purpose, path, origin, input }) => {
    assert.deepEqual(origin, conversation);
    assert.deepEqual(input, admitted);
    if (purpose === 'historical-route') {
      assert.deepEqual(path, []);
      return earlierRoute;
    }
    assert.equal(path.at(-1)?.intent, 'firstleaf');
    return leafRoute;
  });
  successor.hold(admitted.intent!);
  await rows.press('Check status');
  assert.match(rows.notice(), /on hold/);
  assert.equal(rows.find('Write another text'), undefined);
  await rows.press('Open original');
  await rows.press('Edit earlier draft');
  await rows.press('Open earlier original');
  assert.deepEqual(rows.returned, [conversation, conversation]);
  assert.deepEqual(rows.routes, [leafRoute, earlierRoute]);
  assert.ok(rows.routed.every(({ guarded }) => guarded));
  await rows.press('Back to status');
  const saved = r.current(textScope);
  const guard = r.holdNext('inspect');
  const opening = rows.press('Open original');
  try {
    await guard.reached.promise;
    r.routeFor(() => null);
  } finally { guard.release.resolve(); await opening; }
  assert.deepEqual(rows.routes, [leafRoute, earlierRoute]);
  assert.match(rows.notice(), /original.*could not be verified/i);
  assert.deepEqual(r.current(textScope), saved);
  assert.deepEqual(r.sent(), [admitted]);
});

test('an unresolved Texts original needs a verified matching source-line route', async () => {
  const { r, rows } = await originalGesture('unresolved');
  const admitted = r.sent()[0];
  const saved = r.current(textScope);
  const exact = { ...conversation, line: secondLine.line };
  for (const route of [null, { ...conversation }, { ...exact, thread: 'unrelated.thread' } as OriginalRoute]) {
    r.routeFor(() => route);
    await rows.press('Open original');
    assert.deepEqual(rows.returned, []);
    assert.match(rows.notice(), /original.*could not be verified/i);
    assert.deepEqual(r.current(textScope), saved);
  }
  r.routeFor(({ path, purpose, input }) => {
    assert.equal(purpose, 'route');
    assert.deepEqual(path, [{ intent: admitted.intent, answer: { result: 'not_found' } }]);
    assert.deepEqual(input, admitted);
    return exact;
  });
  await rows.press('Open original');
  assert.deepEqual(rows.routes, [exact]);
  assert.deepEqual(rows.routed, [{ guarded: true, intent: admitted.intent }]);
  assert.deepEqual(r.current(textScope), saved);
  assert.deepEqual(r.sent(), [admitted]);
});

test('guarded routes retain a message-only Texts original and a Brief call original', async () => {
  const message = { kind: 'conversation', message: 'singletext' } as const;
  for (const origin of [message, callOrigin]) {
    const r = rig();
    const normal = r.getOperation();
    r.operation((name, input) => name === 'text_send_origin'
      ? Promise.resolve({ result: 'found', origin }) : normal(name, input));
    const screen = await r.open(origin.kind === 'call' ? 'Brief call' : 'Rows', { key: 'exact original', origin });
    await screen.type('Fictional words for this original.');
    await screen.press('Review text');
    await screen.press('Send');
    await screen.press('Open original');
    assert.deepEqual(screen.returned, [origin]);
    assert.deepEqual(screen.routes, [origin.kind === 'conversation' ? { ...origin, line: recipient.line } : origin]);
    assert.equal(screen.routed[0].guarded, true);
    assert.equal(r.sent().length, 1);
  }
});

test('a dismissed view’s late permission denial cannot clear another view’s recovery in flight', { timeout: 5000 }, async () => {
  const r = rig();
  const normal = r.getOperation();
  const started = deferred<void>();
  const denied = deferred<void>();
  const replaying = deferred<void>();
  const accept = deferred<void>();
  let firstAttempt = true;
  r.operation(async (name, input) => {
    if (name !== 'text_send') return normal(name, input);
    if (firstAttempt) {
      firstAttempt = false;
      started.resolve();
      await denied.promise;
      return { result: 'not_allowed' };
    }
    replaying.resolve();
    await accept.promise;
    return normal(name, input);
  });
  const rows = await r.open('Rows');
  await rows.type('Use the reviewed gate.');
  await rows.press('Review text');
  const sending = rows.press('Send');
  await started.promise;
  await rows.press('Close');
  const bubbles = await r.open('Bubbles');
  await bubbles.press('Review original request');
  const replay = bubbles.press('Send same request');
  try {
    await replaying.promise;
    denied.resolve();
    await sending;
    const reopened = await r.open('Rows');
    assert.match(reopened.notice(), /approval remains unresolved/);
    assert.equal(reopened.find('Review text'), undefined);
    accept.resolve();
    await replay;
    await reopened.press('Check status');
    assert.match(reopened.notice(), /Queued/);
    assert.equal(r.sent().length, 2);
    assert.deepEqual(r.sent()[1], r.sent()[0]);
  } finally { denied.resolve(); accept.resolve(); }
});

test('a held status read can close and its late result cannot replace the reopened status', { timeout: 5000 }, async () => {
  const r = rig();
  const rows = await r.open('Rows');
  await rows.type('Check after closing.');
  await rows.press('Review text');
  await rows.press('Send');
  const normal = r.getOperation();
  const started = deferred<void>();
  const release = deferred<void>();
  let holdOnce = true;
  r.operation(async (name, input) => {
    const answer = await normal(name, input);
    if (name === 'text_send_status' && holdOnce) {
      holdOnce = false;
      started.resolve();
      await release.promise;
    }
    return answer;
  });
  const checking = rows.press('Check status');
  try {
    await started.promise;
    await rows.press('Close');
    assert.equal(rows.host.children.length, 0);
    r.state('sent');
    const reopened = await r.open('Brief text', briefScope);
    assert.match(reopened.notice(), /confirmed submission/);
    release.resolve();
    await checking;
    assert.match(reopened.notice(), /confirmed submission/);
    assert.equal(rows.host.children.length, 0);
    assert.equal(r.sent().length, 1);
  } finally { release.resolve(); await checking; }
});

test('pending Send and Check status keep a keyboard target and respect focus outside the editor', { timeout: 5000 }, async () => {
  const r = rig();
  const normal = r.getOperation();
  const sending = deferred<void>();
  const releaseSend = deferred<void>();
  const checking = deferred<void>();
  const releaseCheck = deferred<void>();
  let holdCheck = false;
  r.operation(async (name, input) => {
    if (name === 'text_send') { sending.resolve(); await releaseSend.promise; }
    if (name === 'text_send_status' && holdCheck) { checking.resolve(); await releaseCheck.promise; }
    return normal(name, input);
  });
  const rows = await r.open('Rows');
  await rows.type('Check the gate.');
  await rows.press('Review text');
  const send = rows.press('Send');
  try {
    await sending.promise;
    assert.equal(rows.document.activeElement?.tag, 'h2');
    rows.openButton.focus();
  } finally { releaseSend.resolve(); await send; }
  assert.equal(rows.document.activeElement, rows.openButton);
  holdCheck = true;
  const check = rows.press('Check status');
  try {
    await checking.promise;
    assert.equal(rows.document.activeElement?.tag, 'h2');
    rows.openButton.focus();
  } finally { releaseCheck.resolve(); await check; }
  assert.equal(rows.document.activeElement, rows.openButton);
  await rows.press('Close');
  assert.equal(rows.document.activeElement, rows.openButton);
});

test('a delayed Send or Check status leaves keyboard focus on Close', { timeout: 5000 }, async () => {
  for (const action of ['Send', 'Check status']) {
    const r = rig();
    const normal = r.getOperation();
    const reached = deferred<void>();
    const release = deferred<void>();
    const screen = await r.open('Rows');
    await screen.type('Meet by the gate.');
    await screen.press('Review text');
    if (action === 'Check status') await screen.press('Send');
    r.operation(async (name, input) => {
      if (name === (action === 'Send' ? 'text_send' : 'text_send_status')) {
        reached.resolve();
        await release.promise;
      }
      return normal(name, input);
    });
    const pending = screen.press(action);
    try {
      await reached.promise;
      assert.equal(screen.document.activeElement?.tag, 'h2');
      screen.button('Close').focus();
    } finally { release.resolve(); await pending; }
    assert.equal(screen.document.activeElement?.textContent, 'Close');
    await screen.press('Close');
    assert.equal(screen.document.activeElement, screen.openButton);
  }
});

test('draft action focus reveals the outline and notice without overriding a newer scroll', { timeout: 5000 }, async () => {
  const { r, rows, pending } = await linkedWithoutAnswer();
  await rows.press('Edit draft');
  r.familyGuard(({ purpose }) => purpose !== 'pending-route');
  const heading = rows.host.querySelector('h2')!;
  const status = rows.host.querySelector('[role="status"]')!;
  const originalFocus = heading.focus.bind(heading);
  const focusOptions: ({ preventScroll: boolean } | undefined)[] = [];
  const style = { scrollMarginTop: '', scrollMarginBottom: '' };
  const options = { block: 'nearest', inline: 'nearest', behavior: 'instant' };
  const reveals: { margins: typeof style; options: typeof options }[] = [];
  let top = 0;
  let barRight = 390;
  Object.assign(heading, {
    style,
    focus(options?: { preventScroll: boolean }) { focusOptions.push(options); originalFocus(); },
    getBoundingClientRect: () => ({ top, bottom: top + 24, left: 28, right: 347 }),
    scrollIntoView(options: typeof reveals[number]['options']) { reveals.push({ margins: { ...style }, options }); },
  });
  Object.assign(status, { getBoundingClientRect: () => ({ bottom: top + 53 }) });
  const bar = { getBoundingClientRect: () => ({ left: 0, right: barRight, bottom: 61 }) };
  Object.assign(rows.host.ownerDocument, {
    querySelector: (selector: string) => { assert.equal(selector, 'body > .bar'); return bar; },
    defaultView: { getComputedStyle: (node: unknown) => node === bar ? { position: 'sticky' }
      : { outlineWidth: '2px', outlineOffset: '2px' } },
  });

  await rows.press('Open original');
  assert.equal(rows.document.activeElement, heading);
  assert.match(rows.notice(), /saved original could not be verified/);
  assert.deepEqual(reveals, [{ margins: { scrollMarginTop: '66px', scrollMarginBottom: '34px' }, options }]);
  assert.deepEqual(style, { scrollMarginTop: '', scrollMarginBottom: '' });

  const guard = r.holdNext('inspect');
  const opening = rows.press('Open original');
  try { await guard.reached.promise; top = -120; }
  finally { guard.release.resolve(); await opening; }
  assert.equal(rows.document.activeElement, heading);
  assert.deepEqual(focusOptions.at(-1), { preventScroll: true });
  assert.equal(reveals.length, 1);
  assert.equal(rows.input().value, pending.text);

  barRight = 27;
  await rows.press('Back to status');
  assert.deepEqual(reveals.at(-1), { margins: { scrollMarginTop: '5px', scrollMarginBottom: '34px' }, options });
  assert.deepEqual(rows.routes, []);
  assert.equal(r.sent().length, 2);
});

test('an absent approval stays locked through changed and unavailable selection until the exact intent is accepted', async () => {
  const r = rig();
  const normal = r.getOperation();
  r.operation(async (name, input) => {
    if (name === 'text_send') throw new Error('Request unanswered');
    return normal(name, input);
  });
  let screen = await r.open('Rows');
  await screen.type('One immutable request.');
  await screen.press('Review text');
  await screen.press('Send');
  assert.match(screen.notice(), /approval remains unresolved/);
  screen.leave();
  r.source(async () => ({ result: 'unavailable' }));
  screen = await r.open('Brief text', briefScope);
  await screen.press('Open original');
  assert.deepEqual(screen.returned, [conversation]);
  await screen.press('Edit draft');
  assert.match(screen.notice(), /could not be checked/);
  assert.equal(screen.input().value, 'One immutable request.');
  assert.equal(screen.find('Review text'), undefined);
  await screen.type('Keep my newer words.');
  r.source(async (scope) => eligible(scope, [{ ...recipient, revision: 'newrevision' }]));
  await screen.press('Check original');
  assert.equal(screen.input().value, 'Keep my newer words.');
  await screen.press('Back to status');
  assert.equal(screen.find('Send'), undefined);
  assert.equal(screen.find('Review request again'), undefined);
  assert.equal(r.sent().length, 1);
  const original = r.sent()[0];
  assert.equal(original.text, 'One immutable request.');
  await normal('text_send', original);
  await screen.press('Check status');
  assert.match(screen.notice(), /Queued/);
  r.state('sent');
  await screen.press('Check status');
  await screen.press('Write another text');
  assert.equal(screen.input().value, 'Keep my newer words.');
  screen.leave();
  screen = await r.open('Rows');
  assert.equal(screen.input().value, 'Keep my newer words.');
  assert.equal(r.sent().length, 1);
});

test('recovery rechecks purpose, recipient, and saved words before reissuing the immutable approval', async () => {
  const r = rig();
  const normal = r.getOperation();
  r.operation(async (name, input) => name === 'text_send' ? { result: 'unavailable' } : normal(name, input));
  let screen = await r.open('Rows');
  await screen.type('The earlier words.');
  await screen.press('Review text');
  await screen.press('Send');
  await screen.press('Review original request');
  assert.match(screen.host.textContent, /The earlier words\./);
  r.source(async (scope) => eligible({ ...scope, origin: brief }));
  await screen.press('Send same request');
  assert.match(screen.notice(), /original.*changed/);
  r.source(async (scope) => eligible(scope, [secondNumber]));
  await screen.press('Review original request');
  assert.match(screen.notice(), /changed/);
  assert.equal(screen.find('Send same request'), undefined);
  r.source(async (scope) => eligible(scope, [secondLine]));
  await screen.press('Review original request');
  assert.match(screen.notice(), /changed/);
  assert.equal(screen.find('Send same request'), undefined);
  r.source(async (scope) => eligible(scope));
  await screen.press('Review original request');
  const other = await r.open('Bubbles');
  await other.press('Edit draft');
  await other.type('Changed words for a future approval.');
  await screen.press('Send same request');
  assert.equal(r.sent().length, 1);
  assert.equal(screen.find('Review original request'), undefined);
  screen = await r.open('Rows');
  await screen.press('Edit draft');
  assert.equal(screen.input().value, 'Changed words for a future approval.');
});

test('a stale recovery read cannot reissue words superseded before the atomic check', { timeout: 5000 }, async () => {
  const r = rig();
  const normal = r.getOperation();
  r.operation(async (name, input) => name === 'text_send' ? { result: 'unavailable' } : normal(name, input));
  const rows = await r.open('Rows');
  await rows.type('Earlier draft words.');
  await rows.press('Review text');
  await rows.press('Send');
  const bubbles = await r.open('Bubbles');
  await bubbles.press('Edit draft');
  await rows.press('Review original request');
  const preparing = deferred<ReturnType<typeof r.holdNext>>();
  let armed = false;
  r.source(async (scope) => {
    if (!armed) { armed = true; preparing.resolve(r.holdNext('read')); }
    return eligible(scope);
  });
  const confirm = rows.press('Send same request');
  const held = await preparing.promise;
  try {
    await held.reached.promise;
    await bubbles.type('Newer committed words.');
    const newer = await r.open('Brief text', briefScope);
    await newer.press('Edit draft');
    assert.equal(newer.input().value, 'Newer committed words.');
  } finally { held.release.resolve(); await confirm; }
  assert.equal(r.sent().length, 1);
  assert.match(rows.notice(), /draft changed/);
});

test('a committed exact recovery stays visible while its store reply is held and later words are saved', { timeout: 5000 }, async () => {
  const r = rig();
  const normal = r.getOperation();
  let lost = true;
  r.operation(async (name, input) => {
    if (name === 'text_send' && lost) { lost = false; return { result: 'unavailable' }; }
    return normal(name, input);
  });
  const rows = await r.open('Rows');
  await rows.type('The original words.');
  await rows.press('Review text');
  await rows.press('Send');
  const bubbles = await r.open('Bubbles');
  await bubbles.press('Edit draft');
  await rows.press('Review original request');
  const held = r.holdNext('update');
  const sending = rows.press('Send same request');
  try {
    const decided = await held.reached.promise;
    assert.deepEqual(decided?.active?.dispatch?.input, r.sent()[0]);
    assert.equal(typeof decided?.active?.dispatch?.version, 'string');
    await bubbles.type('New words for later.');
    assert.equal(r.sent().length, 1);
    const third = await r.open('Rows');
    assert.match(third.host.textContent, /approved for dispatch/);
    await third.press('Review original request');
    assert.equal(third.host.querySelector('.sms-composer-words')?.textContent, 'The original words.');
    await third.press('Back to status');
    await third.press('Edit draft');
    assert.equal(third.input().value, 'New words for later.');
  } finally { held.release.resolve(); await sending; }
  assert.deepEqual(r.sent(), [r.sent()[0], r.sent()[0]]);
  assert.match(rows.notice(), /Queued/);
});

test('the later kept refusal cannot label a newer queued approval as refused in either response order', { timeout: 5000 }, async () => {
  for (const firstWins of [true, false]) {
    const r = rig();
    const normal = r.getOperation();
    const held = [deferred<void>(), deferred<void>()];
    const called = [deferred<Input>(), deferred<Input>()];
    let calls = 0;
    r.operation(async (name, input) => {
      if (name !== 'text_send' || input.text !== 'First words.') return normal(name, input);
      const index = calls++;
      called[index].resolve(input);
      await held[index].promise;
      return { result: 'refused' };
    });
    const rows = await r.open('Rows');
    await rows.type('First words.');
    await rows.press('Review text');
    const first = rows.press('Send');
    await called[0].promise;
    const bubbles = await r.open('Bubbles');
    await bubbles.press('Review original request');
    const second = bubbles.press('Send same request');
    try {
      assert.deepEqual(await called[1].promise, await called[0].promise);
      const winner = firstWins ? 0 : 1;
      const views = [rows, bubbles];
      const sends = [first, second];
      held[winner].resolve();
      await sends[winner];
      assert.match(views[winner].notice(), /refused/);
      await views[winner].type('A different new draft.');
      await views[winner].press('Review text');
      await views[winner].press('Send');
      held[1 - winner].resolve();
      await sends[1 - winner];
      assert.match(views[1 - winner].notice(), /Queued/);
      assert.doesNotMatch(views[1 - winner].notice(), /refused/);
      assert.equal(r.sent().length, 3);
    } finally { for (const reply of held) reply.resolve(); }
  }
});

test('current status distinguishes pickup, uncertainty, partial evidence, holds and submission', async () => {
  const r = rig();
  const screen = await r.open('Rows');
  await screen.type('Check the real outcome.');
  await screen.press('Review text');
  await screen.press('Send');
  for (const [state, expected] of [['sending', /picked up/], ['unknown', /uncertain/], ['partial', /some parts.*unconfirmed/],
    ['awaiting_send_confirmation', /Waiting.*submission/], ['sent', /confirmed submission of all parts/]] as const) {
    r.state(state);
    await screen.press('Check status');
    assert.match(screen.notice(), expected);
    assert.equal(screen.find('Review again'), undefined);
  }
  assert.doesNotMatch(screen.notice(), /deliver/i);
  r.state('partial');
  r.hold({ reason: 'receipt contradiction' });
  await screen.press('Check status');
  assert.match(screen.notice(), /on hold/);
  assert.doesNotMatch(screen.notice(), /reported evidence|confirmed submission/);
  assert.equal(screen.find('Review again'), undefined);
  assert.equal(screen.find('Write another text'), undefined);
  r.hold(null);
  r.failStatus(true);
  await screen.press('Check status');
  assert.match(screen.notice(), /could not be checked/);
  assert.equal(screen.find('Write another text'), undefined);
  assert.equal(r.sent().length, 1);
});

test('measured expiry and unverified time demand a separate linked fresh approval', async () => {
  for (const [stage, reason, expected] of [['expired', 'elapsed', /15-minute pickup window elapsed/],
    ['confirmation_needed', 'time_unverified', /could not be verified/]] as const) {
    const r = rig();
    const screen = await r.open('Rows');
    await screen.type('Keep the approved words.');
    await screen.press('Review text');
    await screen.press('Send');
    r.state(stage);
    r.closure({ reason, at: smsStartTime });
    await screen.press('Check status');
    assert.match(screen.notice(), expected);
    await screen.press('Review again');
    assert.equal(r.sent().length, 1);
    assert.equal(screen.host.querySelector('.sms-composer-words')?.textContent, 'Keep the approved words.');
    await screen.press('Send');
    assert.equal(r.sent().length, 2);
    assert.equal(r.sent()[1].replaces, r.sent()[0].intent);
    assert.notEqual(r.sent()[1].intent, r.sent()[0].intent);
    assert.notEqual(r.sent()[1].request_id, r.sent()[0].request_id);
  }
});

test('an accepted retry blocks replacement and a later status can close that retry at the same version', async () => {
  const r = rig();
  const screen = await r.open('Rows');
  await screen.type('My earlier words.');
  await screen.press('Review text');
  await screen.press('Send');
  r.state('not_sent', 2);
  await screen.press('Check status');
  assert.equal(screen.notice(), 'No part of the text was sent.');
  r.retry({ attempt: 'try2', retry_of: 'try1', state: 'waiting' });
  await screen.press('Check status');
  assert.match(screen.notice(), /approved retry is queued/);
  assert.equal(screen.find('Review again'), undefined);
  r.retry({ attempt: 'try2', retry_of: 'try1', state: 'confirmation_needed' });
  await screen.press('Check status');
  assert.match(screen.notice(), /could not be verified/);
  assert.ok(screen.find('Review again'));
  assert.equal(r.sent().length, 1);
});

test('a terminal successor releases its predecessor while preserving exact origin and unrelated words', async () => {
  const r = rig();
  r.source(async (scope) => eligible(scope, [recipient, secondLine]));
  const screen = await r.open('Rows');
  await screen.select('From', 'Field line');
  await screen.type('A different line’s draft.');
  await screen.select('From', 'Studio line');
  await screen.type('Earlier approval.');
  await screen.press('Review text');
  await screen.press('Send');
  const first = r.sent()[0].intent;
  const queried: string[] = [];
  const normal = r.getOperation();
  let nextState = 'sending';
  let nextHold: unknown = null;
  r.operation(async (name, input) => {
    if (name === 'text_send_origin') {
      assert.equal(input.intent, 'successor');
      return { result: 'found', origin: brief };
    }
    if (name !== 'text_send_status') return normal(name, input);
    assert.ok(input.intent);
    queried.push(input.intent);
    const prior = input.intent === first;
    return { result: 'found', status: { intent: input.intent, line: prior ? recipient.line : secondLine.line,
      phone: recipient.phone, sender_binding: prior ? recipient.sender_binding : secondLine.sender_binding,
      version: 2, state: prior ? 'expired' : nextState }, hold: prior ? null : nextHold, retry: null,
      replaced_by: prior ? 'successor' : null };
  });
  await screen.press('Check status');
  assert.deepEqual(queried, [first, 'successor']);
  assert.match(screen.notice(), /newer approval.*picked up/);
  assert.equal(screen.host.querySelector('h2')?.textContent, 'Replacement text approval');
  assert.match(screen.host.textContent, /Sending line.*line2/);
  assert.match(screen.host.textContent, /SourceBrief text/);
  assert.doesNotMatch(screen.host.textContent, /Studio line|Quinn Moss|Text conversation/);
  assert.equal(screen.find('Review again'), undefined);
  assert.equal(screen.find('Write another text'), undefined);
  await screen.press('Open original');
  assert.deepEqual(screen.returned, [brief]);
  nextState = 'expired';
  await screen.press('Check status');
  assert.match(screen.notice(), /15-minute pickup window elapsed/);
  assert.equal(screen.find('Review again'), undefined);
  await screen.press('Edit earlier draft');
  assert.equal(screen.input().value, 'Earlier approval.');
  assert.equal(screen.find('Review text'), undefined);
  await screen.press('Back to status');
  nextState = 'sent';
  nextHold = { reason: 'receipt contradiction' };
  await screen.press('Check status');
  assert.match(screen.notice(), /on hold/);
  assert.equal(screen.find('Write another text'), undefined);
  nextHold = null;
  await screen.press('Check status');
  await screen.press('Write another text');
  assert.equal(screen.input().value, 'Earlier approval.');
  const reopened = await r.open('Rows');
  await reopened.select('From', 'Field line');
  assert.equal(reopened.input().value, 'A different line’s draft.');
  await reopened.select('From', 'Studio line');
  assert.equal(reopened.input().value, 'Earlier approval.');
  await reopened.type('Separate new draft.');
  await reopened.press('Review text');
  assert.equal(reopened.host.querySelector('.sms-composer-words')?.textContent, 'Separate new draft.');
  assert.equal(r.sent().length, 1);
});

test('same-origin unclaimed successors can renew the verified leaf with a separate fresh draft', async () => {
  for (const leafState of ['expired', 'confirmation_needed']) {
    const r = rig();
    r.source(async (scope) => eligible(scope, [recipient, secondLine]));
    const rows = await r.open('Rows');
    await rows.select('From', 'Studio line');
    await rows.type('Keep the earlier approval’s words.');
    await rows.press('Review text');
    await rows.press('Send');
    const original = r.sent()[0].intent;
    const normal = r.getOperation();
    r.operation(async (name, input) => {
      if (name === 'text_send_origin' && input.intent === 'leafintent') return { result: 'found', origin: conversation };
      if (name !== 'text_send_status' || (input.intent !== original && input.intent !== 'leafintent')) return normal(name, input);
      const leaf = input.intent === 'leafintent';
      return { result: 'found', status: { intent: input.intent, state: leaf ? leafState : 'expired', version: 2, pickup: null,
        line: leaf ? secondLine.line : recipient.line, phone: recipient.phone,
        sender_binding: leaf ? secondLine.sender_binding : recipient.sender_binding },
      replaced_by: leaf ? null : 'leafintent', hold: null, retry: null };
    });
    r.draft(textScope, recipient, 'leafintent', 'Independent Studio words for this successor.');
    await rows.press('Close');
    const reopened = await r.open('Bubbles');
    await reopened.press('Review again');
    await reopened.select('From', 'Studio line');
    assert.equal(reopened.input().value, 'Independent Studio words for this successor.');
    await reopened.select('From', 'Field line');
    assert.match(reopened.host.textContent, /Field line/);
    assert.equal(reopened.input().value, '');
    await reopened.type('Fresh confirmation words.');
    await reopened.press('Back to status');
    await reopened.press('Edit earlier draft');
    assert.equal(reopened.input().value, 'Keep the earlier approval’s words.');
    await reopened.press('Back to status');
    await reopened.press('Review again');
    await reopened.select('From', 'Field line');
    await reopened.press('Review text');
    assert.equal(reopened.host.querySelector('.sms-composer-words')?.textContent, 'Fresh confirmation words.');
    assert.equal(r.sent().length, 1);
    await reopened.press('Send');
    const renewal = r.sent()[1];
    assert.equal(renewal.replaces, 'leafintent');
    assert.equal(renewal.line, secondLine.line);
    assert.equal(renewal.sender_binding, secondLine.sender_binding);
    assert.equal(renewal.to, recipient.to);
    assert.equal(renewal.text, 'Fresh confirmation words.');
    assert.match(reopened.notice(), /Queued/);
  }
});

for (const scenario of ['measured cutoff', 'unproved closure', 'still-unproved clock', 'late family hold', 'advanced leaf']) {
  test(`real Effects reapproves unclaimed closures on the only verified alternate line: ${scenario}`, { timeout: 45_000 }, async (t) => {
    const simulated = await (await smsFixture(t)).start();
    const alternate = { ...secondLine, revision: 'revision2' };
    const door = withAlternateLine(simulated, alternate);
    const r = rig();
    let beforeLanding: (() => Promise<void>) | undefined;
    let landing: string | undefined;
    r.operation(async (name, input) => {
      if (name === 'text_send' && input.replaces === 'unclaimedleaf') await beforeLanding?.();
      const { answer } = await door.run(smsOwner, name, input);
      if (name === 'text_send' && input.replaces === 'unclaimedleaf') landing = answer.result;
      return answer;
    });
    let rows = await r.open('Rows');
    await rows.type('Original anchor words.');
    await rows.press('Review text');
    await rows.press('Send');
    const anchor = r.sent()[0];
    const reserved = await simulated.outbox.reserve(anchor.intent!, anchor.intent!, recipient.phone);
    assert.equal(reserved.result, 'ok');
    const adopted = await simulated.outbox.adopt(await simulated.saveOnPhone(reserved.value), recipient.phone);
    assert.equal(adopted.result, 'ok');
    const pickup = adopted.value;
    assert.equal(await simulated.savePickup(pickup), true);
    assert.equal((await simulated.outbox.settle(pickup.intent, pickup.attempt, pickup.phone, { kind: 'close_unsubmitted' })).result, 'ok');
    const leaf = { ...anchor, intent: 'unclaimedleaf', request_id: 'fixture-unclaimed-leaf', replaces: anchor.intent };
    assert.equal((await door.run(smsOwner, 'text_send', leaf)).answer.result, 'accepted');
    const unproved = scenario === 'unproved closure' || scenario === 'still-unproved clock';
    if (unproved) simulated.setContinuity('null');
    else await simulated.advanceElapsed(15 * 60_000);
    const status = (intent: string) => door.run(smsOwner, 'text_send_status', { intent });
    const { answer: closed } = await status(leaf.intent);
    assert.equal((closed.status as { state: string }).state, unproved ? 'confirmation_needed' : 'expired');
    assert.equal((closed.status as { pickup: unknown }).pickup, null);
    assert.equal(closed.hold, null);
    assert.equal(closed.retry, null);
    if (scenario !== 'still-unproved clock') simulated.setContinuity('verified');
    await simulated.source('eligible', alternate.revision, alternate.phone, alternate.sender_binding);
    r.source(async (scope) => eligible(scope, [alternate]));
    r.draft(textScope, recipient, leaf.intent, 'Keep the old line draft.');

    await rows.press('Check status');
    await rows.press('Review again');
    assert.equal(rows.host.querySelector('textarea'), null);
    await rows.select('From', 'Field line');
    assert.equal(rows.input().value, '');
    await rows.type('Fresh draft for the alternate line.');
    if (scenario === 'measured cutoff' || scenario === 'unproved closure') {
      await rows.press('Back to status');
      await rows.press('Close');
      r.source(async () => ({ result: 'no_line' }));
      rows = await r.open('Bubbles');
      await rows.press('Check status');
      await rows.press('Review again');
      assert.equal(rows.host.querySelector('textarea'), null);
      assert.match(rows.notice(), /no verified paired phone sending line/);
      const studio = { ...recipient, revision: alternate.revision, sender_binding: alternate.sender_binding };
      r.source(async (scope) => eligible(scope, [studio, alternate]));
      await rows.press('Check original');
      await rows.select('From', 'Studio line');
      assert.equal(rows.input().value, 'Keep the old line draft.');
      await rows.select('From', 'Field line');
      assert.equal(rows.input().value, 'Fresh draft for the alternate line.');
    }
    await rows.press('Review text');
    assert.equal(rows.host.querySelector('.sms-composer-words')?.textContent, 'Fresh draft for the alternate line.');
    assert.equal(r.sent().length, 1);
    if (scenario === 'advanced leaf') {
      const winner = { ...leaf, line: alternate.line, revision: alternate.revision, sender_binding: alternate.sender_binding,
        intent: 'winningleaf', request_id: 'fixture-winning-leaf', replaces: leaf.intent };
      assert.equal((await door.run(smsOwner, 'text_send', winner)).answer.result, 'accepted');
    }
    if (scenario === 'late family hold') beforeLanding = async () => {
      assert.equal((await simulated.outbox.settle(pickup.intent, pickup.attempt, pickup.phone, { kind: 'receipt', evidence: {
        intent: pickup.intent, attempt: pickup.attempt, line: pickup.line, phone: pickup.phone,
        parts: [{ index: 0, send: 'sent', delivery: false }],
      } })).result, 'ok');
    };
    await rows.press('Send');
    if (scenario === 'advanced leaf') {
      assert.equal(r.sent().length, 1);
      assert.equal((await status(leaf.intent)).answer.replaced_by, 'winningleaf');
      assert.match(rows.notice(), /Queued/);
    } else {
      assert.equal(r.sent().length, 2);
      const renewal = r.sent()[1];
      assert.equal(renewal.replaces, leaf.intent);
      assert.equal(renewal.line, alternate.line);
      assert.equal(renewal.to, alternate.to);
      assert.equal(renewal.sender_binding, alternate.sender_binding);
      assert.equal(renewal.text, 'Fresh draft for the alternate line.');
      assert.notEqual(renewal.intent, leaf.intent);
      assert.notEqual(renewal.request_id, leaf.request_id);
      if (scenario === 'late family hold' || scenario === 'still-unproved clock') {
        assert.equal(landing, scenario === 'late family hold' ? 'refused' : 'unavailable');
        assert.equal((await status(leaf.intent)).answer.replaced_by, null);
        if (scenario === 'late family hold') assert.match(rows.notice(), /on hold/);
        await rows.press('Check status');
        assert.equal(r.sent().length, 2);
        assert.equal(rows.find('Write another text'), undefined);
      } else {
        assert.equal(landing, 'accepted');
        assert.equal((await status(leaf.intent)).answer.replaced_by, renewal.intent);
        assert.match(rows.notice(), /Queued/);
        await rows.press('Open original');
        assert.deepEqual(rows.routes, [{ ...conversation, line: recipient.line }]);
        assert.equal(rows.routed[0].guarded, true);
        assert.equal(r.sent().length, 2);
      }
    }
    const drafts = Object.values(r.current(textScope)!.drafts).map((draft) => typeof draft === 'string' ? draft : draft.text);
    for (const words of ['Original anchor words.', 'Keep the old line draft.', 'Fresh draft for the alternate line.']) {
      assert.ok(drafts.includes(words), words);
    }
    assert.deepEqual(simulated.radio, []);
  });
}

test('losing the reviewed line requires new selection and a newly waiting retry blocks the alternate review', async () => {
  const r = rig();
  const rows = await r.open('Rows');
  await rows.type('Original approval words.');
  await rows.press('Review text');
  await rows.press('Send');
  closedSuccessor(r, recipient, 'expired');
  r.draft(textScope, recipient, 'firstleaf', 'Reviewed only on the old line.');
  await rows.press('Check status');
  await rows.press('Review again');
  assert.equal(rows.host.querySelector('.sms-composer-words')?.textContent, 'Reviewed only on the old line.');
  r.source(async (scope) => eligible(scope, [secondLine]));
  await rows.press('Send');
  assert.equal(r.sent().length, 1);
  assert.equal(rows.host.querySelector('textarea'), null);
  await rows.select('From', 'Field line');
  assert.equal(rows.input().value, '');
  await rows.type('Distinct words on the alternate line.');
  await rows.press('Review text');
  const normal = r.getOperation();
  r.operation(async (name, input) => {
    const answer = await normal(name, input);
    if (name !== 'text_send_status' || input.intent !== 'firstleaf') return answer;
    const current = answer as { status: object };
    return { ...current, status: { ...current.status, state: 'not_sent' }, retry: { state: 'waiting' } };
  });
  await rows.press('Send');
  assert.equal(r.sent().length, 1);
  assert.match(rows.notice(), /retry is queued/);
  assert.equal(rows.find('Review again'), undefined);
  assert.equal(rows.find('Write another text'), undefined);
  await rows.press('Edit retained draft');
  await rows.select('Saved drafts', 'Distinct words on the alternate line.');
  assert.equal(rows.input().value, 'Distinct words on the alternate line.');
  assert.equal(rows.find('Review text'), undefined);
  assert.equal(r.sent().length, 1);
});

test('a line verified for a different call number does not hide the alternate pair', async () => {
  const r = rig();
  const call = await r.open('Brief call', callScope);
  await call.type('Original call words.');
  await call.press('Review text');
  await call.press('Send');
  closedSuccessor(r, recipient, 'confirmation_needed', callOrigin);
  r.source(async (scope) => eligible(scope, [secondNumber, secondLine]));
  await call.press('Check status');
  await call.press('Review again');
  await call.select('To', secondLine.to);
  assert.equal(call.host.querySelector('textarea'), null);
  await call.select('From', 'Field line');
  assert.equal(call.input().value, '');
  await call.type('New words for the explicitly chosen pair.');
  await call.press('Review text');
  assert.equal(r.sent().length, 1);
  await call.press('Send');
  assert.equal(r.sent()[1].to, secondLine.to);
  assert.equal(r.sent()[1].line, secondLine.line);
  assert.equal(r.sent()[1].replaces, 'firstleaf');
});

test('a definitely stopped or unsent leaf can start a new review with an explicit current line', async () => {
  for (const state of ['stopped', 'not_sent']) {
    const r = rig();
    const rows = await r.open('Rows');
    await rows.type('Earlier approval words.');
    await rows.press('Review text');
    await rows.press('Send');
    const anchor = r.sent()[0].intent;
    const normal = r.getOperation();
    let current = state;
    let exactOrigin: Origin = conversation;
    let retry: unknown = null;
    let hold: unknown = null;
    r.operation(async (name, input) => {
      if (name === 'text_send_origin' && input.intent === 'closedleaf') return { result: 'found', origin: exactOrigin };
      if (name !== 'text_send_status' || ![anchor, 'closedleaf'].includes(input.intent)) return normal(name, input);
      const leaf = input.intent === 'closedleaf';
      return { result: 'found', status: { intent: input.intent, state: leaf ? current : 'expired', version: 2,
        pickup: leaf && state === 'not_sent' ? { attempt: 'finishedattempt' } : null,
        line: leaf ? secondLine.line : recipient.line, phone: recipient.phone,
        sender_binding: leaf ? secondLine.sender_binding : recipient.sender_binding },
      replaced_by: leaf ? null : 'closedleaf', hold, retry: leaf ? retry : null, retry_window_closed: false };
    });
    r.source(async (scope) => eligible(scope, [recipient, secondLine]));
    for (const blocked of ['sending', 'unknown']) {
      current = blocked;
      await rows.press('Check status');
      assert.equal(rows.find('Review again'), undefined);
    }
    current = state;
    exactOrigin = brief;
    await rows.press('Check status');
    assert.equal(rows.find('Review again'), undefined);
    exactOrigin = conversation;
    hold = { intent: anchor, handed_off: false };
    await rows.press('Check status');
    assert.equal(rows.find('Review again'), undefined);
    hold = null;
    retry = { state: 'waiting' };
    await rows.press('Check status');
    assert.equal(rows.find('Review again'), undefined);
    retry = null;
    r.familyGuard(() => false);
    await rows.press('Check status');
    assert.equal(rows.find('Review again'), undefined);
    r.familyGuard(() => true);
    await rows.press('Check status');
    await rows.press('Review again');
    assert.equal(rows.host.querySelector('textarea'), null);
    await rows.select('From', 'Field line');
    await rows.type('Fresh confirmation words.');
    await rows.press('Review text');
    assert.equal(r.sent().length, 1);
    if (state === 'stopped') exactOrigin = brief;
    else current = 'sending';
    await rows.press('Send');
    assert.equal(r.sent().length, 1);
    assert.equal(rows.find('Review again'), undefined);
    exactOrigin = conversation;
    current = state;
    await rows.press('Check status');
    await rows.press('Review again');
    await rows.select('From', 'Field line');
    assert.equal(rows.input().value, 'Fresh confirmation words.');
    await rows.press('Review text');
    assert.equal(r.sent().length, 1);
    await rows.press('Send');
    assert.equal(r.sent().length, 2);
    assert.equal(r.sent()[1].replaces, 'closedleaf');
    assert.equal(r.sent()[1].line, secondLine.line);
    assert.equal(r.sent()[1].to, recipient.to);
  }
});

test('real Effects admits alternate-line replacement after stop and unsent replacement on either side of cutoff', { timeout: 45_000 }, async (t) => {
  for (const scenario of ['stopped', 'before cutoff', 'after cutoff', 'waiting retry wins']) {
    const simulated = await (await smsFixture(t)).start();
    const alternate = { ...secondLine, revision: 'revision2' };
    const door = withAlternateLine(simulated, alternate);
    const r = rig();
    let landing: unknown;
    r.operation(async (name, input) => {
      if (scenario === 'waiting retry wins' && name === 'text_send' && input.replaces === 'currentleaf') {
        const { result } = (await simulated.door.run(smsOwner, name, { ...r.sent()[0], intent: 'currentleaf',
          attempt: 'waitingretry', retry_of: 'currentleaf', request_id: 'fixture-waiting-retry' })).answer;
        assert.equal(result, 'accepted');
      }
      const { answer } = await door.run(smsOwner, name, input);
      if (name === 'text_send' && input.replaces === 'currentleaf') landing = answer;
      return answer;
    });
    const rows = await r.open('Rows');
    await rows.type('Earlier approved fixture words.');
    await rows.press('Review text');
    await rows.press('Send');
    const original = r.sent()[0];
    await simulated.advanceElapsed(15 * 60_000);
    const leaf = { ...original, intent: 'currentleaf', request_id: 'fixture-current-leaf', replaces: original.intent };
    assert.equal((await simulated.door.run(smsOwner, 'text_send', leaf)).answer.result, 'accepted');
    if (scenario === 'stopped') {
      await simulated.source('revoked', 'revocation1');
      assert.equal((await simulated.outbox.reserve(leaf.intent, leaf.intent, recipient.phone)).result, 'refused');
      await simulated.source('eligible', alternate.revision, alternate.phone, alternate.sender_binding);
      r.source(async () => ({ result: 'no_line' }));
    } else {
      const reserved = await simulated.outbox.reserve(leaf.intent, leaf.intent, recipient.phone);
      assert.equal(reserved.result, 'ok');
      const adopted = await simulated.outbox.adopt(await simulated.saveOnPhone(reserved.value), recipient.phone);
      assert.equal(adopted.result, 'ok');
      const pickup = adopted.value;
      assert.equal(await simulated.savePickup(pickup), true);
      assert.equal((await simulated.outbox.settle(leaf.intent, pickup.attempt, pickup.phone, { kind: 'close_unsubmitted' })).result, 'ok');
      if (scenario === 'after cutoff') await simulated.advanceElapsed(15 * 60_000);
    }
    const parent = (await simulated.door.run(smsOwner, 'text_send_status', { intent: leaf.intent })).answer;
    assert.equal((parent.status as { state: string }).state, scenario === 'stopped' ? 'stopped' : 'not_sent');
    assert.equal(parent.retry_window_closed, scenario === 'after cutoff');
    await rows.press('Check status');
    await rows.press('Review again');
    assert.equal(rows.host.querySelector('textarea'), null);
    if (scenario === 'stopped') {
      assert.equal(rows.host.querySelector('select[aria-label="From"]'), null);
      r.source(async (scope) => eligible(scope, [alternate]));
      await rows.press('Check original');
    }
    await rows.select('From', scenario === 'stopped' ? 'Field line' : 'Studio line');
    await rows.type('Deliberate fresh fixture words.');
    await rows.press('Review text');
    assert.equal(r.sent().length, 1);
    await rows.press('Send');
    assert.equal(r.sent().length, 2);
    assert.equal(r.sent()[1].replaces, leaf.intent);
    assert.notEqual(r.sent()[1].intent, leaf.intent);
    assert.notEqual(r.sent()[1].request_id, leaf.request_id);
    assert.equal(r.sent()[1].line, scenario === 'stopped' ? alternate.line : recipient.line);
    assert.equal(r.sent()[1].sender_binding, scenario === 'stopped' ? alternate.sender_binding : recipient.sender_binding);
    const leafNow = (await simulated.door.run(smsOwner, 'text_send_status', { intent: leaf.intent })).answer;
    if (scenario === 'waiting retry wins') {
      assert.equal((landing as { result: string }).result, 'refused');
      assert.equal(leafNow.replaced_by, null);
      assert.match(rows.notice(), /retry is queued.*refused/);
      await rows.press('Edit retained draft');
      assert.equal(rows.input().value, 'Deliberate fresh fixture words.');
    } else {
      assert.match(rows.notice(), /Queued/);
      assert.equal(leafNow.replaced_by, r.sent()[1].intent);
    }
    assert.deepEqual(simulated.radio, []);
  }
});

function closedSuccessor(r: ReturnType<typeof rig>, choice = recipient, state = 'expired', origin: Origin = conversation) {
  const initial = r.sent()[0].intent;
  const normal = r.getOperation();
  const originalForLeaf = { result: 'found', origin };
  let advancedTo: string | null = null;
  let hold: { intent: string } | null = null;
  let retry: { state: string } | null = null;
  r.operation(async (name, input) => {
    if (name === 'text_send_origin' && [initial, 'firstleaf', advancedTo].includes(input.intent)) return originalForLeaf;
    if (name !== 'text_send_status' || ![initial, 'firstleaf', advancedTo].includes(input.intent)) return normal(name, input);
    const { line, phone, sender_binding } = input.intent === initial ? recipient : choice;
    return { result: 'found', status: { intent: input.intent, line, phone, sender_binding, pickup: null,
      version: 2, state }, hold, retry: input.intent === initial ? null : retry,
      replaced_by: input.intent === initial ? 'firstleaf' : input.intent === 'firstleaf' ? advancedTo : null };
  });
  return { advance: () => { advancedTo = 'laterleaf'; }, hold: (intent: string) => { hold = { intent }; },
    queueRetry: () => { retry = { state: 'waiting' }; } };
}

test('equally named Texts threads need exact source or alias proof through replacement landing', { timeout: 5000 }, async () => {
  const { r, rows } = await originalGesture('accepted');
  const anchor = r.sent()[0];
  closedSuccessor(r, secondLine, 'stopped');
  const mounted = { ...conversation, line: recipient.line };
  const leaf = { ...conversation, line: secondLine.line };
  let alias: string | undefined;
  let missing = false;
  r.replacementFor(() => missing ? null : { mounted, leaf, ...(alias && { alias }) });
  r.routeFor(({ purpose }) => purpose === 'historical-route' ? mounted : leaf);
  r.source(async (scope) => eligible(scope, [secondLine]));
  const old = r.current(textScope);
  await rows.press('Check status');
  assert.equal(rows.find('Review again'), undefined);
  assert.match(rows.host.textContent, /original for this replacement could not be verified/);
  await rows.press('Open original');
  await rows.press('Edit earlier draft');
  await rows.press('Open earlier original');
  assert.deepEqual(rows.routes, [leaf, mounted]);
  await rows.press('Back to status');
  assert.deepEqual(r.current(textScope), old);
  assert.deepEqual(r.sent(), [anchor]);

  alias = 'authorized-source-alias-1';
  await rows.press('Check status');
  await rows.press('Review again');
  await rows.select('From', 'Field line');
  await rows.type('Words for the verified alias.');
  await rows.press('Review text');
  alias = 'a-different-source-binding';
  await rows.press('Send');
  assert.deepEqual(r.sent(), [anchor]);
  assert.deepEqual(r.current(textScope)?.active?.input, anchor);

  await rows.press('Review again');
  await rows.select('From', 'Field line');
  assert.equal(rows.input().value, 'Words for the verified alias.');
  await rows.press('Review text');
  const gate = r.holdNext('update');
  const sending = rows.press('Send');
  try {
    const claim = await gate.reached.promise;
    assert.equal(claim?.active?.input.replaces, 'firstleaf');
    missing = true;
  } finally { gate.release.resolve(); await sending; }
  assert.deepEqual(r.sent(), [anchor]);
  assert.equal(r.current(textScope)?.active?.input.replaces, 'firstleaf');
  assert.equal(rows.find('Review again'), undefined);
  assert.ok(Object.values(r.current(textScope)!.drafts).some((slot) => typeof slot !== 'string' && slot.text === 'Words for the verified alias.'));
});

test('a closed local draft survives unavailable Texts line or call number alongside an exact alternate', async () => {
  for (const scenario of ['Texts', 'call']) {
    const r = rig();
    const isText = scenario === 'Texts';
    const scope = isText ? textScope : callScope;
    const first = await r.open(isText ? 'Rows' : 'Brief call', scope);
    const words = 'Words saved on the old pair.';
    await first.type(words);
    await first.press('Review text');
    await first.press('Send');
    const anchor = r.sent()[0];
    const normal = r.getOperation();
    r.operation((name, input) => name === 'text_send_origin' ? Promise.resolve({ result: 'found', origin: scope.origin }) : normal(name, input));
    r.state(isText ? 'expired' : 'stopped');
    const alternate = isText ? secondLine : secondNumber;
    r.source(async (scope) => eligible(scope, [alternate]));
    r.draft(scope, alternate, null, { text: words, version: 'distinct alternate', conflicts: [] });
    const before = r.current(scope);
    await first.press('Close');
    const alias = await r.open(isText ? 'Bubbles' : 'Brief call', scope);
    await alias.press('Edit retained draft');
    assert.equal(alias.input().value, words);
    assert.match(alias.host.textContent, isText ? /Sending line is not verified/ : /Recipient number is not verified/);
    assert.equal(alias.find('Review text'), undefined);
    assert.deepEqual(r.current(scope), before);
    await alias.press('Open earlier original');
    assert.deepEqual(alias.routes, [isText ? { ...conversation, line: recipient.line } : callOrigin]);
    await alias.type(words + ' Later edit.');
    await alias.press('Back to status');
    await alias.press('Open original');
    assert.deepEqual(alias.routes, [isText ? { ...conversation, line: recipient.line } : callOrigin,
      isText ? { ...conversation, line: recipient.line } : callOrigin]);
    await alias.press('Review again');
    assert.equal(alias.host.querySelector('textarea'), null);
    if (!isText) await alias.select('To', alternate.to);
    await alias.select('From', alternate.lineName);
    assert.equal(alias.input().value, words);
    await alias.press('Review text');
    assert.equal(alias.host.querySelector('.sms-composer-words')?.textContent, words);
    assert.deepEqual(r.sent(), [anchor]);
    assert.ok(Object.values(r.current(scope)!.drafts).some((slot) => typeof slot !== 'string' && slot.text === words + ' Later edit.'));
  }
});

test('an ambiguous linked replacement stays editable and uses only exact disposition reads after remount', async () => {
  const { r, rows } = await originalGesture('accepted');
  const anchor = r.sent()[0];
  r.state('expired');
  const normal = r.getOperation();
  let interrupted = false;
  r.operation(async (name, input) => {
    if (name === 'text_send' && input.replaces && !interrupted) {
      interrupted = true;
      return { result: 'unavailable' };
    }
    return normal(name, input);
  });
  await rows.press('Check status');
  await rows.press('Review again');
  await rows.press('Send');
  const replacement = r.sent()[1];
  assert.equal(replacement.replaces, anchor.intent);
  assert.equal(Object.hasOwn(replacement, 'replacementProof'), false);
  const alias = await r.open('Bubbles');
  assert.equal(alias.find('Review original request'), undefined);
  assert.equal(alias.find('Write another text'), undefined);
  assert.match(alias.notice(), /remains unresolved/);
  await alias.press('Edit draft');
  assert.equal(alias.input().value, replacement.text);
  assert.deepEqual(r.sent(), [anchor, replacement]);
  await alias.press('Back to status');
  assert.ok(r.recoveryReads.length >= 2);
  assert.ok(r.recoveryReads.every((input) => isDeepStrictEqual(input, replacement)));
  assert.deepEqual(r.sent(), [anchor, replacement]);
  assert.deepEqual(r.current(textScope)?.active?.input, replacement);
});

test('a fenced unlanded replacement reveals the latest leaf after alias revocation or successor advance', { timeout: 5000 }, async () => {
  for (const race of ['revoked alias', 'advanced leaf']) {
    const { r, rows } = await originalGesture('accepted');
    const anchor = r.sent()[0];
    const chain = closedSuccessor(r, secondLine, 'stopped');
    const mounted = { ...conversation, line: recipient.line };
    const leaf = { ...conversation, line: secondLine.line };
    let valid = true;
    r.replacementFor(() => valid ? { mounted, leaf, alias: 'approved-link' } : null);
    r.source(async (scope) => eligible(scope, [secondLine]));
    await rows.press('Check status');
    await rows.press('Review again');
    await rows.select('From', 'Field line');
    await rows.type('Exact successor draft.');
    await rows.press('Review text');
    const gate = r.holdNext('update');
    const sending = rows.press('Send');
    let published: Input | undefined;
    try {
      published = (await gate.reached.promise)?.active?.input;
      assert.equal(published?.replaces, 'firstleaf');
      valid = false;
      if (race === 'advanced leaf') {
        chain.advance();
        chain.hold(anchor.intent!);
      } else chain.queueRetry();
    } finally { gate.release.resolve(); await sending; }
    assert.deepEqual(r.current(textScope)?.active?.input, published);
    const ambiguous = await r.open('Bubbles');
    assert.equal(ambiguous.find('Review original request'), undefined);
    r.disposition(async (_key, input) => ({ result: 'not_admitted', input }));
    await ambiguous.press('Check status');
    assert.deepEqual(r.current(textScope)?.active?.input, anchor);
    assert.match(ambiguous.notice(), race === 'advanced leaf' ? /newer approval.*on hold/ : /newer approval.*retry is queued/);
    assert.match(ambiguous.notice(), /never accepted/);
    await ambiguous.press('Edit retained draft');
    assert.equal(ambiguous.input().value, 'Exact successor draft.');
    assert.equal(ambiguous.find('Review text'), undefined);
    await ambiguous.type('Exact successor draft. Later words.');
    const reopened = await r.open('Rows');
    await reopened.press('Edit retained draft');
    assert.equal(reopened.input().value, 'Exact successor draft. Later words.');
    assert.ok(r.recoveryReads.every((input) => isDeepStrictEqual(input, published)));
    assert.deepEqual(r.sent(), [anchor]);
  }
});

test('a lost kept Effects refusal is read exactly after choices change, without dispatch', { timeout: 30000 }, async (t) => {
  const simulated = await (await smsFixture(t)).start();
  const r = rig();
  let lost: Input | undefined;
  let calls = 0;
  r.operation(async (name, input) => {
    if (name === 'text_send') calls++;
    if (name === 'text_send' && input.replaces) {
      await simulated.source('refused');
      const { answer } = await simulated.door.run(smsOwner, name, input);
      assert.equal(answer.result, 'refused');
      lost = input;
      return { result: 'unavailable' };
    }
    return (await simulated.door.run(smsOwner, name, input)).answer;
  });
  const rows = await r.open('Rows');
  await rows.type('Anchor approved on Studio.');
  await rows.press('Review text');
  await rows.press('Send');
  const original = r.sent()[0];
  await simulated.advanceElapsed(15 * 60_000);
  await rows.press('Check status');
  await rows.press('Review again');
  await rows.press('Edit');
  await rows.type('Replacement with its own words.');
  await rows.press('Review text');
  await rows.press('Send');
  assert.ok(lost);
  await rows.press('Edit draft');
  await rows.type('Newer words after the lost receipt.');
  r.source(async () => ({ result: 'no_line' }));
  // The simulator has the real durable answer. This fixture lookup verifies
  // the same owner/operation/fingerprint and never runs the Operations door.
  r.disposition(async (_key, input) => {
    assert.deepEqual(input, lost);
    return { result: 'kept', input, answer: await readFixtureKeptSms(simulated, input) };
  });
  r.omitReplacementProof(textScope);
  const alias = await r.open('Bubbles');
  assert.deepEqual(r.current(textScope)?.active?.input, original);
  assert.match(alias.notice(), /pickup window elapsed.*refused/);
  await alias.press('Edit retained draft');
  assert.equal(alias.input().value, 'Newer words after the lost receipt.');
  assert.deepEqual(r.sent(), [original, lost]);
  assert.equal(calls, 2);
  assert.deepEqual(simulated.radio, []);
});

test('a delayed exact disposition cannot roll back a newer linked approval', { timeout: 5000 }, async () => {
  const { r, rows } = await originalGesture('accepted');
  const anchor = r.sent()[0];
  r.state('expired');
  const normal = r.getOperation();
  let firstLinked = true;
  r.operation(async (name, input) => {
    if (name === 'text_send' && input.replaces) {
      if (firstLinked) { firstLinked = false; return { result: 'unavailable' }; }
      r.state('queued');
    }
    return normal(name, input);
  });
  await rows.press('Check status');
  await rows.press('Review again');
  await rows.press('Send');
  const lost = r.sent()[1];
  r.disposition(async (_key, input) => ({ result: 'not_admitted', input: { ...input, request_id: 'unrelated-request' } }));
  await rows.press('Check status');
  assert.deepEqual(r.current(textScope)?.active?.input, lost);
  const started = deferred<void>();
  const release = deferred<void>();
  let firstRead = true;
  r.disposition(async (_key, input) => {
    if (firstRead) {
      firstRead = false;
      started.resolve();
      await release.promise;
    }
    return { result: 'not_admitted', input };
  });
  const stale = rows.press('Check status');
  let winner;
  try {
    await started.promise;
    const peer = await r.open('Bubbles');
    assert.deepEqual(r.current(textScope)?.active?.input, anchor);
    await peer.press('Review again');
    await peer.press('Edit');
    await peer.type('A new explicit replacement.');
    await peer.press('Review text');
    await peer.press('Send');
    winner = r.sent()[2];
    assert.equal(winner.text, 'A new explicit replacement.');
  } finally { release.resolve(); await stale; }
  assert.deepEqual(r.current(textScope)?.active?.input, winner);
  assert.match(rows.notice(), /Queued/);
  assert.doesNotMatch(rows.notice(), /never accepted/);
  assert.deepEqual(r.sent(), [anchor, lost, winner]);
});

test('closed Texts and call drafts remain edit-only when no sending choice is verified', async () => {
  for (const isText of [true, false]) {
    const r = rig();
    const scope = isText ? textScope : callScope;
    const view = isText ? 'Bubbles' : 'Brief call';
    const first = await r.open(isText ? 'Rows' : view, scope);
    await first.type('Exact closed draft.');
    await first.press('Review text');
    await first.press('Send');
    const anchor = r.sent()[0];
    const prior = r.current(scope);
    r.state(isText ? 'expired' : 'stopped');
    r.replacementFor(() => null);
    r.source(async () => ({ result: isText ? 'no_line' : 'no_number' }));
    const alias = await r.open(view, scope);
    assert.equal(alias.find('Review again'), undefined);
    await alias.press('Edit retained draft');
    assert.equal(alias.input().value, 'Exact closed draft.');
    assert.equal(alias.document.activeElement, alias.input());
    assert.match(alias.notice(), isText ? /pickup window elapsed/ : /stopped before pickup/);
    assert.equal(alias.find('Review text'), undefined);
    assert.deepEqual(r.current(scope), prior);
    await alias.type('Exact closed draft. Added text.');
    await alias.press('Close');
    const remounted = await r.open(view, scope);
    await remounted.press('Edit retained draft');
    assert.equal(remounted.input().value, 'Exact closed draft. Added text.');
    await remounted.press('Open earlier original');
    assert.deepEqual(remounted.routes, [isText ? { ...conversation, line: recipient.line } : callOrigin]);
    await remounted.press('Back to status');
    const exact = isText ? { ...conversation, line: recipient.line } : callOrigin;
    r.replacementFor(() => ({ mounted: exact, leaf: exact }));
    const alternate = isText ? secondLine : secondNumber;
    r.source(async (scope) => eligible(scope, [alternate]));
    await remounted.press('Check status');
    await remounted.press('Review again');
    assert.equal(remounted.host.querySelector('textarea'), null);
    if (!isText) await remounted.select('To', alternate.to);
    await remounted.select('From', alternate.lineName);
    assert.equal(remounted.input().value, '');
    assert.deepEqual(r.sent(), [anchor]);
  }
});

test('a verified closed slot remains editable without independently current provenance or choices', async (t) => {
  for (const gap of ['attestation', 'choice lookup']) await t.test(gap, async () => {
    const { r, rows } = await originalGesture('accepted');
    const anchor = r.sent()[0];
    const saved = r.current(textScope);
    r.state('expired');
    const exact = { ...conversation, line: recipient.line };
    if (gap === 'attestation') r.replacementFor(() => null);
    else r.source(async () => ({ result: 'unavailable' }));
    await rows.press('Close');
    const alias = await r.open('Bubbles');
    assert.equal(alias.find('Review again'), undefined);
    await alias.press('Edit retained draft');
    assert.equal(alias.input().value, anchor.text);
    assert.equal(alias.document.activeElement, alias.input());
    assert.match(alias.notice(), /pickup window elapsed/);
    assert.equal(alias.find('Review text'), undefined);
    assert.deepEqual(r.current(textScope), saved);
    await alias.type('Newer closed-slot words.');
    r.draft(textScope, secondLine, null, 'Separate Field words.');
    await alias.press('Close');
    const reopened = await r.open('Rows');
    await reopened.press('Edit retained draft');
    assert.equal(reopened.input().value, 'Newer closed-slot words.');
    await reopened.press('Open earlier original');
    assert.deepEqual(reopened.routes, [exact]);
    assert.equal(reopened.routed[0].guarded, true);
    await reopened.press('Back to status');
    r.replacementFor(() => ({ mounted: exact, leaf: exact }));
    r.source(async (scope) => eligible(scope, [secondLine]));
    await reopened.press('Check status');
    await reopened.press('Review again');
    assert.equal(reopened.host.querySelector('textarea'), null);
    await reopened.select('From', 'Field line');
    assert.equal(reopened.input().value, 'Separate Field words.');
    await reopened.press('Review text');
    assert.deepEqual(r.sent(), [anchor]);
  });
});

async function linkedWithoutAnswer() {
  const { r, rows } = await originalGesture('accepted');
  const anchor = r.sent()[0];
  r.state('expired');
  const normal = r.getOperation();
  r.operation((name, input) => name === 'text_send' && input.replaces
    ? Promise.resolve({ result: 'unavailable' }) : normal(name, input));
  await rows.press('Check status');
  await rows.press('Review again');
  await rows.press('Edit');
  await rows.type('Exact replacement words.');
  await rows.press('Review text');
  await rows.press('Send');
  return { r, rows, anchor, pending: r.sent()[1] };
}

test('same-intent status cannot settle linked custody after unknown, thrown or mismatched proof', async (t) => {
  for (const gap of ['unknown', 'thrown', 'mismatched']) await t.test(gap, async () => {
    const { r, rows, anchor, pending } = await linkedWithoutAnswer();
    const exact = r.current(textScope);
    const normal = r.getOperation();
    const status = { intent: pending.intent, line: pending.line, phone: pending.phone, sender_binding: pending.sender_binding,
      state: 'sent', version: 2 };
    r.operation((name, input) => name === 'text_send_status' && input.intent === pending.intent
      ? Promise.resolve({ result: 'found', status, hold: null, retry: null, replaced_by: null }) : normal(name, input));
    r.disposition(async (_key, input) => {
      if (gap === 'thrown') throw Error('Disposition transport failed');
      return gap === 'mismatched' ? { result: 'kept', input: { ...input, request_id: 'another-request' },
        answer: { result: 'accepted', status } } : { result: 'unknown' };
    });
    // The thrown case denies the family path as well. The other cases let the
    // family guard attest the projection, without attesting this request.
    r.familyGuard(() => gap !== 'thrown');
    await rows.press('Check status');
    assert.deepEqual(r.current(textScope), exact);
    const alias = await r.open('Bubbles');
    assert.deepEqual(r.current(textScope), exact);
    assert.match(alias.notice(), /remains unresolved/);
    for (const action of ['Review original request', 'Review again', 'Write another text']) assert.equal(alias.find(action), undefined);
    assert.ok(r.recoveryReads.every((input) => isDeepStrictEqual(input, pending)));
    assert.deepEqual(r.sent(), [anchor, pending]);
    assert.ok(r.operations().some(({ operation, input }) => operation === 'text_send_status' && input.intent === pending.intent));

    if (gap === 'unknown') {
      r.disposition(async (_key, input) => ({ result: 'kept', input, answer: { result: 'accepted', status } }));
      // An exact acceptance may settle custody even when the final family
      // guard refuses to publish the projection and its controls.
      let guardReads = 0;
      r.familyGuard(() => ++guardReads === 1);
      await alias.press('Check status');
      assert.equal(guardReads, 2);
      assert.deepEqual(r.current(textScope)?.active?.input, pending);
      assert.equal(Reflect.get(r.current(textScope)!.active!, 'accepted'), true);
      assert.equal(Reflect.get(r.current(textScope)!.active!, 'rollback'), null);
      assert.equal(alias.find('Write another text'), undefined);
    } else {
      const chain = closedSuccessor(r, recipient, 'stopped');
      chain.advance();
      chain.hold(anchor.intent!);
      r.familyGuard(() => true);
      r.disposition(async (_key, input) => gap === 'thrown' ? { result: 'kept', input, answer: { result: 'refused' } } :
        { result: 'not_admitted', input });
      await alias.press('Check status');
      assert.deepEqual(r.current(textScope)?.active?.input, anchor);
      assert.match(alias.notice(), /newer approval.*on hold/);
      assert.equal(alias.find('Review again'), undefined);
    }
    assert.deepEqual(r.sent(), [anchor, pending]);
  });
});

test('a legacy linked settlement restores only a missing slot atomically from the exact envelope', { timeout: 5000 }, async (t) => {
  for (const slotState of ['missing', 'empty', 'newer']) await t.test(slotState, async () => {
    const { r, rows, anchor, pending } = await linkedWithoutAnswer();
    r.omitReplacementProof(textScope);
    const legacy = r.current(textScope)?.active;
    assert.ok(legacy);
    r.restore(textScope, null, legacy);
    r.draft(textScope, secondLine, null, 'Independent Field draft.');
    const saved = slotState === 'empty' ? '' : 'Newer Studio draft.';
    if (slotState !== 'missing') r.draft(textScope, recipient, null, { text: saved, version: 'saved-version', conflicts: [] });
    r.disposition(async (_key, input) => slotState === 'missing' ? { result: 'kept', input, answer: { result: 'refused' } } :
      { result: 'not_admitted', input });
    const prior = r.current(textScope);
    r.failCommit(true);
    await rows.press('Check status');
    assert.deepEqual(r.current(textScope), prior);
    r.failCommit(false);
    const held = r.holdNext('update');
    const check = rows.press('Check status');
    try {
      const committed = await held.reached.promise;
      assert.deepEqual(committed?.active?.input, anchor);
      const slot = committed!.drafts[JSON.stringify([recipient.party, recipient.to, recipient.line])];
      assert.ok(typeof slot === 'object');
      assert.equal(slot.text, slotState === 'missing' ? pending.text : saved);
      if (slotState !== 'missing') assert.equal(slot.version, 'saved-version');
      assert.equal(committed!.drafts[JSON.stringify([secondLine.party, secondLine.to, secondLine.line])], 'Independent Field draft.');
    } finally { held.release.resolve(); await check; }
    assert.deepEqual(r.sent(), [anchor, pending]);
  });
});

test('a real kept linked acceptance restores the consumed draft through verified completion', { timeout: 30000 }, async (t) => {
  const simulated = await (await smsFixture(t)).start();
  const r = rig();
  r.operation(async (name, input) => {
    const { answer } = await simulated.door.run(smsOwner, name, input);
    if (name !== 'text_send' || !input.replaces) return answer;
    assert.equal(answer.result, 'accepted');
    return { result: 'unavailable' };
  });
  const rows = await r.open('Rows');
  await rows.type('Original on the verified line.');
  await rows.press('Review text');
  await rows.press('Send');
  const original = r.sent()[0];
  await simulated.advanceElapsed(15 * 60_000);
  await rows.press('Check status');
  await rows.press('Review again');
  await rows.press('Edit');
  await rows.type('Replacement that lands once.');
  await rows.press('Review text');
  await rows.press('Send');
  const pending = r.sent()[1];
  const legacy = r.current(textScope)!.active!;
  const projection = await simulated.door.run(smsOwner, 'text_send_status', { intent: pending.intent });
  assert.equal(projection.answer.result, 'found');
  assert.equal(Reflect.get(legacy, 'accepted'), false);
  assert.deepEqual(Reflect.get(legacy, 'rollback').input, original);
  r.omitReplacementProof(textScope);
  r.restore(textScope, null, r.current(textScope)!.active);
  const alias = await r.open('Bubbles');
  assert.match(alias.notice(), /remains unresolved/);
  r.disposition(async (_key, input) => {
    assert.deepEqual(input, pending);
    return { result: 'kept', input, answer: await readFixtureKeptSms(simulated, input) };
  });
  await alias.press('Check status');
  const accepted = r.current(textScope)!;
  assert.deepEqual(accepted.active?.input, pending);
  assert.equal(Reflect.get(accepted.active!, 'accepted'), true);
  assert.equal(Reflect.get(accepted.active!, 'rollback'), null);
  assert.equal(Reflect.get(accepted.drafts[JSON.stringify([recipient.party, recipient.to, recipient.line])] as object, 'text'), pending.text);
  assert.match(alias.notice(), /Queued/);
  await alias.press('Close');
  const reopened = await r.open('Rows');
  assert.match(reopened.notice(), /Queued/);
  const intent = pending.intent!;
  const reserved = await simulated.outbox.reserve(intent, intent, recipient.phone);
  assert.equal(reserved.result, 'ok');
  const ack = await simulated.saveOnPhone(reserved.value);
  assert.ok(ack);
  const adopted = await simulated.outbox.adopt(ack, recipient.phone);
  assert.equal(adopted.result, 'ok');
  const pickup = adopted.value;
  assert.equal(await simulated.savePickup(pickup), true);
  assert.equal(await simulated.submit(pickup), true);
  await simulated.callback(pickup, { intent, attempt: pickup.attempt, line: pickup.line, phone: pickup.phone,
    parts: reserved.value.parts.map((_, index) => ({ index, send: 'sent', delivery: false })) });
  const terminal = (await simulated.door.run(smsOwner, 'text_send_status', { intent })).answer;
  assert.equal((terminal.status as SmsStatus).pickup?.attempt, pickup.attempt);
  const exactAttempt = (await simulated.door.run(smsOwner, 'text_send_attempt_status', { intent, attempt: pickup.attempt })).answer;
  assert.equal(exactAttempt.result, 'found');
  assert.deepEqual((exactAttempt.attempt_status as { pickup: typeof pickup }).pickup, pickup);
  let mayRelease = false;
  let finalizerChecks = 0;
  r.releaseGuard((expected) => {
    finalizerChecks++;
    assert.deepEqual(expected.input, pending);
    assert.deepEqual(expected.terminal, terminal);
    return mayRelease;
  });
  await reopened.press('Check status');
  assert.match(reopened.notice(), /confirmed submission/);
  await reopened.press('Write another text');
  assert.deepEqual(r.current(textScope)?.active?.input, pending);
  mayRelease = true;
  await reopened.press('Write another text');
  assert.equal(reopened.input().value, '');
  assert.equal(r.current(textScope)?.active, null);
  assert.equal(finalizerChecks, 2);
  assert.equal(r.operations().filter(({ operation }) => operation === 'text_send_status').length, 12);
  assert.deepEqual(r.sent(), [original, pending]);
  assert.equal(r.recoveryReads.length, 3);
  assert.deepEqual(simulated.radio.map((entry) => entry.intent), [intent]);
});

test('namespace completion consumes only an accepted legacy copy and leaves independent drafts intact', async (t) => {
  for (const saved of ['missing', 'viewed', 'edited', 'competing', 'empty', 'newer']) await t.test(saved, async () => {
    const { r, rows } = await originalGesture('accepted');
    const original = r.sent()[0];
    closedSuccessor(r, recipient, 'stopped');
    const normal = r.getOperation();
    r.operation((name, input) => name === 'text_send' && input.replaces
      ? Promise.resolve({ result: 'unavailable' }) : normal(name, input));
    await rows.press('Check status');
    await rows.press('Review again');
    await rows.select('From', 'Studio line');
    await rows.type('Message in the successor namespace.');
    await rows.press('Review text');
    await rows.press('Send');
    const pending = r.sent()[1];
    assert.equal(pending.replaces, 'firstleaf');
    r.omitReplacementProof(textScope);
    const legacy = r.current(textScope)!.active!;
    const consumedVersion = Reflect.get(legacy, 'draftVersion');
    r.restore(textScope, null, legacy);
    const main = saved === 'missing' ? '' : 'Independent next message.';
    if (main) r.draft(textScope, recipient, null, main);
    r.draft(textScope, secondLine, 'otherleaf', 'Unrelated Field draft.');
    const newer = { version: 'independent-version', text: saved === 'empty' ? '' : 'Newer successor words.', conflicts: [] };
    if (saved === 'empty' || saved === 'newer') r.draft(textScope, recipient, 'firstleaf', newer);
    const terminal = { result: 'found', status: { intent: pending.intent, phone: pending.phone, line: pending.line,
      sender_binding: pending.sender_binding, state: 'delivered', version: 3 }, hold: null, retry: null, replaced_by: null };
    r.operation((name, input) => name === 'text_send_status' && input.intent === pending.intent
      ? Promise.resolve(terminal) : normal(name, input));
    const alias = await r.open('Bubbles');
    assert.match(alias.notice(), /remains unresolved/);
    const slot = JSON.stringify(['firstleaf', JSON.stringify([recipient.party, recipient.to, recipient.line])]);
    if (saved === 'viewed' || saved === 'edited') {
      await alias.press('Edit draft');
      assert.equal(alias.input().value, pending.text);
      if (saved === 'edited') await alias.type('Independent edit while the receipt was missing.');
      // Viewing the envelope creates no independent draft. Real input does.
      else assert.ok(!Object.hasOwn(r.current(textScope)!.drafts, slot));
    }
    const independent = r.current(textScope)!.drafts[slot];
    r.disposition(async (_key, input) => ({ result: 'kept', input,
      answer: { result: 'accepted', status: { ...terminal.status, state: 'queued', version: 1 } } }));
    await alias.press(saved === 'viewed' || saved === 'edited' ? 'Back to status' : 'Check status');
    const conflict = { id: 'fixture-independent-edit', text: 'Competing successor words.' };
    if (saved === 'competing') {
      const admitted = r.current(textScope)!.drafts[slot];
      assert.ok(typeof admitted !== 'string');
      r.draft(textScope, recipient, 'firstleaf', { ...admitted, conflicts: [conflict] });
    }
    const reopened = await r.open('Rows');
    assert.match(reopened.notice(), /confirmed delivery/);
    r.releaseGuard((expected) => isDeepStrictEqual(expected.input, pending) && isDeepStrictEqual(expected.terminal, terminal));
    await reopened.press('Write another text');
    assert.equal(reopened.input().value, main);
    const after = r.current(textScope)!;
    assert.equal(after.active, null);
    assert.equal(after.drafts[JSON.stringify(['otherleaf', JSON.stringify([secondLine.party, secondLine.to, secondLine.line])])], 'Unrelated Field draft.');
    if (independent) assert.deepEqual(after.drafts[slot], independent);
    else {
      const cleared = after.drafts[slot];
      assert.ok(typeof cleared !== 'string');
      assert.equal(cleared.text, '');
      assert.notEqual(cleared.version, consumedVersion);
      assert.deepEqual(cleared.conflicts, saved === 'competing' ? [conflict] : []);
    }
    assert.deepEqual(r.sent(), [original, pending]);
    assert.equal(r.recoveryReads.length, 3);
  });
});

test('an unproven linked status can open only the independently guarded pending original', { timeout: 5000 }, async (t) => {
  for (const disposition of ['unknown', 'thrown', 'mismatched']) await t.test(disposition, async () => {
    const { r, rows, anchor, pending } = await linkedWithoutAnswer();
    const normal = r.getOperation();
    const initial = r.current(textScope);
    const projection = { result: 'found', status: { intent: pending.intent, line: pending.line, phone: pending.phone,
      sender_binding: pending.sender_binding, state: 'sent', version: 2 }, hold: null, retry: null, replaced_by: null };
    r.operation((name, input) => name === 'text_send_status' && input.intent === pending.intent
      ? Promise.resolve(projection) : normal(name, input));
    r.disposition(async (_key, input) => {
      if (disposition === 'thrown') throw Error('Lost disposition reply');
      return disposition === 'unknown' ? { result: 'unknown' } : { result: 'kept', input: { ...input, request_id: 'other-request' },
        answer: { result: 'accepted', status: projection.status } };
    });
    const route = { ...conversation, line: recipient.line };
    let target = route;
    let access = true;
    r.familyGuard(({ purpose }) => purpose !== 'pending-route' || access);
    r.routeFor(({ purpose, input, path, origin }) => {
      assert.equal(purpose, 'pending-route');
      assert.deepEqual(input, pending);
      assert.deepEqual(path, []);
      assert.deepEqual(origin, conversation);
      return target;
    });
    await rows.press('Check status');
    assert.match(rows.notice(), /exact request.*remains unresolved/);
    assert.equal(rows.find('Write another text'), undefined);
    const operations = r.operations();
    const reads = r.recoveryReads.length;
    await rows.press('Open original');
    assert.deepEqual(rows.routes, [route]);
    assert.deepEqual(rows.routed, [{ intent: pending.intent, guarded: true }]);
    assert.deepEqual(r.current(textScope), initial);
    assert.deepEqual(r.operations(), operations);
    assert.equal(r.recoveryReads.length, reads);
    await rows.press('Edit draft');
    assert.equal(rows.input().value, pending.text);
    assert.equal(rows.find('Review text'), undefined);
    target = { ...route, line: secondLine.line };
    await rows.press('Open original');
    assert.match(rows.notice(), /saved original could not be verified/);
    target = route;
    access = false;
    await rows.press('Open original');
    assert.match(rows.notice(), /saved original could not be verified/);
    access = true;
    const held = r.holdNext('inspect');
    const navigating = rows.press('Open original');
    try {
      await held.reached.promise;
      rows.leave();
      const replacement = await r.open('Bubbles');
      assert.match(replacement.notice(), /remains unresolved/);
    } finally { held.release.resolve(); await navigating; }
    assert.deepEqual(rows.routes, [route]);
    assert.deepEqual(r.current(textScope), initial);
    assert.deepEqual(r.sent(), [anchor, pending]);
  });
});

test('a verified missing linked status still requires the independent pending original guard', { timeout: 5000 }, async (t) => {
  for (const view of ['status', 'edit-only']) {
    for (const outcome of ['late projection', 'denied', 'wrong line']) await t.test(`${view}: ${outcome}`, async () => {
      const { r, rows, anchor, pending } = await linkedWithoutAnswer();
      const normal = r.getOperation();
      const exact = r.current(textScope);
      assert.ok(exact?.active);
      assert.ok(Reflect.get(exact.active, 'rollback'));
      const missing = { result: 'not_found' };
      let projection: unknown = missing;
      r.operation((name, input) => name === 'text_send_status' && input.intent === pending.intent
        ? Promise.resolve(projection) : normal(name, input));
      const guardedPurposes: string[] = [];
      r.familyGuard(({ purpose, input, path }) => {
        assert.deepEqual(input, pending);
        guardedPurposes.push(purpose);
        if (purpose === 'pending-route') {
          assert.deepEqual(path, []);
          return outcome !== 'denied';
        }
        return isDeepStrictEqual(path, [{ intent: pending.intent, answer: projection }]);
      });
      const savedRoute = { ...conversation, line: recipient.line };
      r.routeFor(({ purpose, origin }) => {
        assert.deepEqual(origin, conversation);
        return outcome === 'wrong line' && purpose === 'pending-route' ? { ...savedRoute, line: secondLine.line } : savedRoute;
      });
      await rows.press('Check status');
      assert.match(rows.notice(), /no status for this request.*remains unresolved/);
      if (view === 'edit-only') {
        await rows.press('Edit draft');
        assert.equal(rows.input().value, pending.text);
        assert.equal(rows.find('Review text'), undefined);
      }
      guardedPurposes.length = 0;
      const operations = r.operations();
      const dispositionReads = [...r.recoveryReads];
      if (outcome === 'late projection') {
        const guard = r.holdNext('inspect');
        const opening = rows.press('Open original');
        try {
          await guard.reached.promise;
          projection = { result: 'found', status: { intent: pending.intent, line: pending.line, phone: pending.phone,
            sender_binding: pending.sender_binding, state: 'queued', version: 1 }, hold: null, retry: null, replaced_by: null };
        } finally { guard.release.resolve(); await opening; }
        assert.deepEqual(rows.routes, [savedRoute]);
        assert.deepEqual(rows.routed, [{ intent: pending.intent, guarded: true }]);
      } else {
        await rows.press('Open original');
        assert.deepEqual(rows.routes, []);
        assert.match(rows.notice(), /saved original could not be verified/);
      }
      assert.deepEqual(guardedPurposes, ['pending-route']);
      assert.deepEqual(r.current(textScope), exact);
      assert.deepEqual(r.operations(), operations);
      assert.deepEqual(r.recoveryReads, dispositionReads);
      assert.deepEqual(r.sent(), [anchor, pending]);
    });
  }
});

test('a linked edit-only original stays with its displayed approval after a peer replaces it', { timeout: 5000 }, async (t) => {
  for (const view of ['Rows', 'Bubbles', 'Brief text'] as const) await t.test(view, async () => {
    const { r } = await originalGesture('accepted');
    const anchor = r.sent()[0];
    const normal = r.getOperation();
    r.state('expired');
    r.operation((name, input) => name === 'text_send' && input.replaces
      ? Promise.resolve({ result: 'unavailable' }) : normal(name, input));
    const studio = { ...conversation, line: recipient.line };
    r.replacementFor(({ mount }) => ({ mounted: mount?.origin.kind === 'brief_text' ? brief : studio,
      leaf: studio, ...(mount?.origin.kind === 'brief_text' && { alias: 'approved-brief-alias' }) }));
    const fromBrief = view === 'Brief text';
    const earlier = await r.open(view, fromBrief ? briefScope : textScope);

    async function claim(screen: typeof earlier, choice: typeof recipient, words: string) {
      r.source(async (scope) => eligible(scope, [choice]));
      await screen.press('Check status');
      await screen.press('Review again');
      if (screen.find('Edit')) await screen.press('Edit');
      if (screen.host.querySelector('select[aria-label="From"]')) await screen.select('From', choice.lineName);
      await screen.type(words);
      await screen.press('Review text');
      await screen.press('Send');
      return r.sent().at(-1)!;
    }

    const old = await claim(earlier, secondLine, 'Previously approved Field words.');
    assert.equal(old.replaces, anchor.intent);
    assert.equal(old.origin, fromBrief ? 'brief_text' : 'conversation');
    await earlier.press('Edit draft');
    const localWords = 'Independent words in the earlier Field draft.';
    await earlier.type(localWords);
    const attempted: Input[] = [];
    r.familyGuard(({ purpose, input, path }) => {
      if (purpose !== 'pending-route') return true;
      attempted.push(input);
      assert.deepEqual(path, []);
      return isDeepStrictEqual(r.current(textScope)?.active?.input, input);
    });
    r.routeFor(({ origin }) => origin?.kind === 'conversation' ? studio : origin);
    await earlier.press('Open original');
    const oldTarget = fromBrief ? brief : studio;
    assert.deepEqual(earlier.routes, [oldTarget]);

    const guard = r.holdNext('inspect');
    const staleOpen = earlier.press('Open original');
    let winner: Input;
    try {
      assert.deepEqual((await guard.reached.promise)?.active?.input, old);
      r.disposition(async (_key, input) => isDeepStrictEqual(input, old)
        ? { result: 'not_admitted', input } : { result: 'unknown' });
      const peer = await r.open(fromBrief ? 'Bubbles' : 'Brief text', fromBrief ? textScope : briefScope);
      assert.deepEqual(r.current(textScope)?.active?.input, anchor);
      winner = await claim(peer, recipient, 'Different Studio words in the current approval.');
      assert.equal(winner.origin, fromBrief ? 'conversation' : 'brief_text');
      assert.equal(winner.replaces, anchor.intent);
    } finally { guard.release.resolve(); await staleOpen; }
    assert.deepEqual(earlier.routes, [oldTarget]);
    assert.match(earlier.notice(), /saved original could not be verified/);
    assert.equal(earlier.input().value, localWords);
    const saved = r.current(textScope)!;
    assert.deepEqual(saved.active?.input, winner);
    assert.deepEqual(Reflect.get(saved.active!, 'rollback').input, anchor);
    assert.equal(Reflect.get(saved.drafts[JSON.stringify([secondLine.party, secondLine.to, secondLine.line])] as object, 'text'), localWords);
    const operations = r.operations();
    const dispositionReads = [...r.recoveryReads];
    r.source(async () => ({ result: 'denied' }));
    await earlier.press('Open original');
    assert.deepEqual(earlier.routes, [oldTarget]);
    assert.equal(earlier.input().value, localWords);
    assert.deepEqual(attempted, [old, old, old]);
    assert.deepEqual(r.current(textScope), saved);
    assert.deepEqual(r.operations(), operations);
    assert.deepEqual(r.recoveryReads, dispositionReads);

    await earlier.press('Back to status');
    assert.equal(earlier.host.querySelector('textarea'), null);
    assert.match(earlier.notice(), /remains unresolved/);
    assert.deepEqual(r.recoveryReads, [...dispositionReads, winner]);
    await earlier.press('Open original');
    assert.deepEqual(attempted, [old, old, old, winner]);
    assert.deepEqual(earlier.routes, [oldTarget, fromBrief ? studio : brief]);
    assert.deepEqual(earlier.routed, [{ intent: old.intent, guarded: true }, { intent: winner.intent, guarded: true }]);
    assert.deepEqual(r.current(textScope), saved);
    assert.deepEqual(r.sent(), [anchor, old, winner]);
  });
});

test('a linked edit-only original refusal survives access loss and an ended session', { timeout: 5000 }, async () => {
  const { r, rows, pending } = await linkedWithoutAnswer();
  await rows.press('Edit draft');
  const saved = r.current(textScope);
  const submissions = r.sent();
  const operations = r.operations();
  const dispositionReads = [...r.recoveryReads];
  let allowed = false;
  r.familyGuard(({ purpose }) => purpose !== 'pending-route' || allowed);
  await rows.press('Open original');
  assert.match(rows.notice(), /saved original could not be verified/);
  assert.equal(rows.input().value, pending.text);
  allowed = true;
  const guard = r.holdNext('inspect');
  const stale = rows.press('Open original');
  try {
    await guard.reached.promise;
    r.endSession();
    const next = rig();
    const reopened = await next.open('Bubbles');
    assert.equal(reopened.input().value, '');
    assert.equal(reopened.find('Open original'), undefined);
  } finally { guard.release.resolve(); await stale; }
  assert.deepEqual(rows.routes, []);
  assert.deepEqual(r.current(textScope), saved);
  assert.deepEqual(r.operations(), operations);
  assert.deepEqual(r.recoveryReads, dispositionReads);
  assert.deepEqual(r.sent(), submissions);
});

test('a linked pending draft stays edit-only after a peer releases the approval', { timeout: 5000 }, async (t) => {
  for (const eligiblePair of [recipient, secondLine]) await t.test(eligiblePair.lineName, async () => {
    const { r, rows, anchor, pending } = await linkedWithoutAnswer();
    const editor = eligiblePair === recipient ? rows : await r.open('Brief text', briefScope);
    await editor.press('Edit draft');
    const newer = 'Newer words in the exact pending slot.';
    await editor.type(newer);
    r.draft(textScope, secondLine, null, 'Independent Field slot.');
    const originalAttempts: Input[] = [];
    r.familyGuard(({ purpose, input }) => {
      if (purpose !== 'pending-route') return true;
      originalAttempts.push(input);
      return isDeepStrictEqual(r.current(textScope)?.active?.input, input);
    });
    const guard = r.holdNext('inspect');
    const opening = editor.press('Open original');
    let sourceReads = 0;
    let calls: ReturnType<typeof r.operations>;
    let dispositions: Input[];
    let released: ReturnType<typeof r.current>;
    try {
      assert.deepEqual((await guard.reached.promise)?.active?.input, pending);
      const status = { intent: pending.intent, line: pending.line, phone: pending.phone, sender_binding: pending.sender_binding,
        state: 'sent', version: 4 };
      const answer = { result: 'accepted', status };
      const terminal = { result: 'found', status, hold: null, retry: null, replaced_by: null };
      const normal = r.getOperation();
      r.operation((name, input) => name === 'text_send_status' && input.intent === pending.intent
        ? Promise.resolve(terminal) : normal(name, input));
      r.disposition(async (_key, input) => isDeepStrictEqual(input, pending)
        ? { result: 'kept', input, answer } : { result: 'unknown' });
      const peer = await r.open('Bubbles');
      assert.match(peer.notice(), /confirmed submission/);
      await peer.press('Write another text');
      released = r.current(textScope);
      assert.equal(released?.active, null);
      assert.equal(peer.input().value, newer);
      r.source(async (scope) => { sourceReads++; return eligible(scope, [eligiblePair]); });
      calls = r.operations();
      dispositions = [...r.recoveryReads];
    } finally { guard.release.resolve(); await opening; }

    assert.match(editor.notice(), /saved original could not be verified/);
    assert.equal(editor.input().value, newer);
    assert.equal(editor.find('Review text'), undefined);
    assert.ok(editor.find('Back to status'));
    await editor.press('Open original');
    assert.match(editor.notice(), /saved original could not be verified/);
    assert.equal(editor.input().value, newer);
    assert.deepEqual(originalAttempts, [pending, pending]);
    assert.deepEqual(editor.routes, []);
    assert.deepEqual(r.current(textScope), released);
    assert.deepEqual(r.operations(), calls);
    assert.deepEqual(r.recoveryReads, dispositions);
    assert.equal(sourceReads, 0);

    const later = `${newer} A later edit.`;
    await editor.type(later);
    await editor.press('Back to status');
    assert.equal(editor.input().value, eligiblePair === recipient ? later : 'Independent Field slot.');
    assert.ok(editor.find('Review text'));
    const slot = JSON.stringify([recipient.party, recipient.to, recipient.line]);
    assert.equal(Reflect.get(r.current(textScope)!.drafts[slot] as object, 'text'), later);
    assert.deepEqual(r.sent(), [anchor, pending]);
  });
});

test('a retained draft opens only its own historical original after a peer approval', { timeout: 5000 }, async (t) => {
  for (const view of ['Rows', 'Brief text'] as const) await t.test(view, async () => {
    const r = rig();
    const normal = r.getOperation();
    const fromBrief = view === 'Brief text';
    const editor = await r.open(view, fromBrief ? briefScope : textScope);
    const studio = { ...conversation, line: recipient.line };
    const oldTarget = fromBrief ? brief : studio;
    const newTarget = fromBrief ? studio : brief;
    r.operation((name, input) => name === 'text_send_origin'
      ? Promise.resolve({ result: 'found', origin: newTarget }) : normal(name, input));
    await editor.type('Early approved Studio words.');
    await editor.press('Review text');
    await editor.press('Send');
    const first = r.sent()[0];
    r.state('expired');
    r.replacementFor(() => null);
    await editor.press('Check status');
    await editor.press('Edit retained draft');
    let access = false;
    const historicalReads: Input[] = [];
    r.routeFor(({ purpose, input, origin, path }) => {
      if (purpose !== 'historical-route') return newTarget;
      assert.deepEqual(path, []);
      assert.deepEqual(input, first);
      assert.deepEqual(origin, fromBrief ? brief : conversation);
      historicalReads.push(input);
      return access ? oldTarget : null;
    });
    await editor.press('Open earlier original');
    assert.match(editor.notice(), /original.*could not be verified/);
    assert.deepEqual(editor.routes, []);
    access = true;
    await editor.press('Open earlier original');
    assert.deepEqual(editor.routes, [oldTarget]);
    const newer = 'Independent edit in the retained Studio slot.';
    await editor.type(newer);

    r.replacementFor(() => ({ mounted: newTarget, leaf: oldTarget, alias: 'verified-alias' }));
    r.source(async (scope) => eligible(scope, [secondLine]));
    const peer = await r.open(fromBrief ? 'Bubbles' : 'Brief text', fromBrief ? textScope : briefScope);
    await peer.press('Review again');
    await peer.select('From', secondLine.lineName);
    await peer.type('Separate words for the new Field approval.');
    await peer.press('Review text');
    const beforeSend = r.getOperation();
    r.operation((name, input) => {
      if (name === 'text_send' && input.replaces) r.state('queued');
      return beforeSend(name, input);
    });
    await peer.press('Send');
    const winner = r.sent()[1];
    assert.equal(winner.origin, fromBrief ? 'conversation' : 'brief_text');
    assert.equal(winner.replaces, first.intent);
    const saved = r.current(textScope);
    const calls = r.operations();
    const dispositions = [...r.recoveryReads];
    r.failStatus(fromBrief);
    access = false;
    for (let i = 0; i < 2; i++) {
      await editor.press('Open earlier original');
      assert.deepEqual(editor.routes, [oldTarget]);
      assert.match(editor.notice(), /original.*could not be verified/);
      assert.equal(editor.input().value, newer);
      assert.equal(editor.find('Review text'), undefined);
      assert.deepEqual(r.operations(), calls);
      assert.deepEqual(r.recoveryReads, dispositions);
      assert.deepEqual(r.current(textScope), saved);
    }
    assert.deepEqual(historicalReads, [first, first, first, first]);
    r.failStatus(false);
    await editor.press('Back to status');
    assert.equal(editor.host.querySelector('textarea'), null);
    await editor.press('Open original');
    assert.deepEqual(editor.routes, [oldTarget, newTarget]);
    assert.deepEqual(r.current(textScope), saved);
    assert.deepEqual(r.sent(), [first, winner]);
  });
});

test('a late successor original cannot publish actions after the shared approval is released or replaced', { timeout: 5000 }, async () => {
  for (const beginNew of [false, true]) {
    const r = rig();
    const rows = await r.open('Rows');
    await rows.type('A previous approval.');
    await rows.press('Review text');
    await rows.press('Send');
    closedSuccessor(r, secondLine, 'sent', brief);
    const peer = await r.open('Brief text', briefScope);
    const normal = r.getOperation();
    const reached = deferred<void>();
    const released = deferred<void>();
    let held = false;
    r.operation(async (name, input) => {
      if (name === 'text_send_origin' && input.intent === 'firstleaf' && !held) {
        held = true;
        reached.resolve();
        await released.promise;
      }
      return normal(name, input);
    });
    const pending = rows.press('Check status');
    let earlyActions = false;
    try {
      await reached.promise;
      const open = rows.find('Open original');
      earlyActions = !!rows.find('Write another text') || (!!open && !Reflect.get(open, 'disabled')) ||
        rows.notice().includes('newer approval');
      if (beginNew) rows.openButton.focus();
      else rows.button('Close').focus();
      await peer.press('Write another text');
      await peer.type('The peer’s current words.');
      if (beginNew) {
        await peer.press('Review text');
        await peer.press('Send');
        assert.match(peer.notice(), /Queued/);
      }
    } finally { released.resolve(); await pending; }
    assert.equal(Boolean(rows.find('Write another text')), false);
    assert.equal(Boolean(rows.find('Open original')), false);
    assert.doesNotMatch(rows.notice(), /confirmed submission of all parts/);
    assert.equal(earlyActions, false);
    if (beginNew) {
      assert.equal(rows.document.activeElement, rows.openButton);
      assert.equal(rows.host.querySelector('textarea'), null);
      await rows.press('Check status');
      assert.match(rows.notice(), /Queued/);
      await rows.press('Open original');
      assert.deepEqual(rows.returned, [brief]);
    } else {
      assert.equal(rows.document.activeElement, rows.button('Close'));
      assert.equal(rows.input().value, 'The peer’s current words.');
    }
    assert.equal(r.sent().length, beginNew ? 2 : 1);
  }
});

test('renewal completion leaves newer drafts and competing versions reachable in both mounts and after reopening', { timeout: 5000 }, async () => {
  const r = rig();
  r.source(async (scope) => eligible(scope, [recipient, secondLine]));
  const rows = await r.open('Rows');
  await rows.select('From', 'Field line');
  await rows.type('Separate line draft.');
  await rows.select('From', 'Studio line');
  await rows.type('Earlier ordinary words.');
  await rows.press('Review text');
  await rows.press('Send');
  closedSuccessor(r);
  await rows.press('Check status');
  await rows.press('Review again');
  await rows.type('Reviewed renewal.');
  await rows.press('Review text');
  const normal = r.getOperation();
  const reached = deferred<void>();
  const release = deferred<void>();
  r.operation(async (name, input) => {
    if (name === 'text_send' && input.replaces) { reached.resolve(); await release.promise; }
    return normal(name, input);
  });
  const pending = rows.press('Send');
  try {
    await reached.promise;
    const bubbles = await r.open('Bubbles');
    const briefText = await r.open('Brief text', briefScope);
    await bubbles.press('Edit draft');
    await briefText.press('Edit draft');
    await bubbles.type('Newer saved words.');
    await briefText.type('Competing newer words.');
    await briefText.press('Back to status');
    assert.equal(bubbles.input().value, 'Newer saved words.');
    bubbles.leave();
    briefText.leave();
  } finally { release.resolve(); await pending; }
  r.state('sent');
  await rows.press('Check status');
  const completion = r.holdNext('update');
  const writeAnother = rows.press('Write another text');
  try {
    assert.equal((await completion.reached.promise)?.active, null);
    const concurrent = await r.open('Bubbles');
    await concurrent.select('From', 'Studio line');
    await concurrent.select('Draft', 'Newer saved words.');
    await concurrent.type('Edited after completion committed.');
    concurrent.leave();
  } finally { completion.release.resolve(); await writeAnother; }
  await rows.select('From', 'Studio line');
  assert.equal(rows.input().value, 'Earlier ordinary words.');
  await rows.select('Draft', 'Edited after completion committed.');
  assert.equal(rows.input().value, 'Edited after completion committed.');
  assert.match(rows.host.textContent, /Competing newer words/);
  assert.equal(Reflect.get(rows.button('Review text'), 'disabled'), true);
  await rows.press('Close');
  const reopened = await r.open('Bubbles');
  await reopened.select('From', 'Field line');
  assert.equal(reopened.input().value, 'Separate line draft.');
  assert.equal(reopened.host.querySelector('select[aria-label="Draft"]'), null);
  await reopened.select('From', 'Studio line');
  await reopened.select('Draft', 'Edited after completion committed.');
  assert.match(reopened.host.textContent, /Competing newer words/);
  await reopened.press('Use this edit');
  await reopened.press('Review text');
  assert.equal(reopened.host.querySelector('.sms-composer-words')?.textContent, 'Competing newer words.');
  assert.equal(r.sent().length, 2);
  r.source(async (scope) => eligible(scope, [{ ...recipient, party: 'anotherperson' }]));
  const anotherParty = await r.open('Rows');
  assert.equal(anotherParty.input().value, '');
  assert.equal(anotherParty.host.querySelector('select[aria-label="Draft"]'), null);
});

test('an unapproved replacement draft stays reachable after another approval advances the chain', async () => {
  const r = rig();
  r.source(async (scope) => eligible(scope, [recipient, secondLine]));
  const rows = await r.open('Rows');
  await rows.select('From', 'Studio line');
  await rows.type('Keep the original draft.');
  await rows.press('Review text');
  await rows.press('Send');
  const chain = closedSuccessor(r, secondLine);
  await rows.press('Check status');
  await rows.press('Review again');
  await rows.type('Keep the parked draft.');
  await rows.press('Back to status');
  chain.advance();
  await rows.press('Check status');
  await rows.press('Review again');
  assert.equal(rows.input().value, '');
  await rows.press('Back to status');
  await rows.press('Close');
  const reopened = await r.open('Bubbles');
  await reopened.press('Edit earlier draft');
  await reopened.select('From', 'Field line');
  await reopened.select('Draft', 'Keep the parked draft.');
  assert.equal(reopened.input().value, 'Keep the parked draft.');
  assert.equal(reopened.find('Review text'), undefined);
  assert.equal(r.sent().length, 1);
});

test('same-origin expiry and unproved time can renew a re-enabled line only with a freshly reviewed binding', async () => {
  for (const state of ['expired', 'confirmation_needed']) {
    const r = rig();
    const rows = await r.open('Rows');
    await rows.type('Original words.');
    await rows.press('Review text');
    await rows.press('Send');
    closedSuccessor(r, recipient, state);
    const renewed = { ...recipient, from: '+12025550138', lineName: 'Studio re-enabled',
      sender_binding: 'renewedbinding', revision: 'renewedrevision' };
    const changedBack = { ...recipient, sender_binding: 'changedbackbinding', revision: 'changedbackrevision' };
    r.source(async () => ({ result: 'unavailable' }));
    await rows.press('Check status');
    assert.match(rows.notice(), state === 'expired' ? /15-minute/ : /could not be verified/);
    await rows.press('Review again');
    assert.equal(rows.find('Review text'), undefined);
    r.source(async () => ({ result: 'no_line' }));
    await rows.press('Check original');
    assert.match(rows.notice(), /no verified paired phone sending line/);
    r.source(async (scope) => eligible(scope, [renewed, secondLine]));
    await rows.press('Check original');
    assert.match(rows.host.textContent, /Studio re-enabled · \+12025550138/);
    await rows.type('Newly reviewed words.');
    await rows.press('Review text');
    r.source(async (scope) => eligible(scope, [changedBack, secondLine]));
    await rows.press('Send');
    assert.equal(r.sent().length, 1);
    assert.equal(rows.input().value, 'Newly reviewed words.');
    assert.match(rows.host.textContent, /Studio line · \+12025550135/);
    assert.match(rows.notice(), /sending choices changed/);
    await rows.press('Review text');
    await rows.press('Send');
    assert.equal(r.sent().length, 2);
    assert.equal(r.sent()[1].replaces, 'firstleaf');
    assert.equal(r.sent()[1].sender_binding, changedBack.sender_binding);
    assert.equal(r.sent()[1].revision, changedBack.revision);
  }
});

test('an explicitly refused replacement restores its predecessor and keeps the draft', async () => {
  const r = rig();
  const normal = r.getOperation();
  r.operation(async (name, input) => {
    if (name === 'text_send' && input.replaces) return { result: 'refused' };
    return normal(name, input);
  });
  let screen = await r.open('Rows');
  await screen.type('Keep these words after a lost request.');
  await screen.press('Review text');
  await screen.press('Send');
  r.state('expired');
  await screen.press('Check status');
  await screen.press('Review again');
  await screen.press('Send');
  assert.match(screen.notice(), /refused/);
  screen.leave();
  screen = await r.open('Bubbles');
  await screen.press('Check status');
  assert.match(screen.notice(), /15-minute pickup window elapsed/);
  await screen.press('Review again');
  assert.equal(screen.host.querySelector('.sms-composer-words')?.textContent, 'Keep these words after a lost request.');
  assert.equal(r.sent().length, 2);
});

test('kept refusal leaves typing in the retained replacement draft and protects Main', async () => {
  const r = rig();
  r.restore(textScope, 'Main stays put.');
  r.draft(textScope, recipient, 'parked', { version: 'parked-version', text: 'Replacement words.', conflicts: [] });
  r.operation(async () => ({ result: 'refused', answer_kept: true }));
  const rows = await r.open('Rows');
  await rows.select('Draft', 'Replacement words.');
  await rows.press('Review text');
  await rows.press('Send');
  assert.match(rows.notice(), /refused/);
  assert.equal(rows.input().value, 'Replacement words.');
  assert.equal(rows.host.querySelector('select[aria-label="Draft"]')?.value, 'parked');
  await rows.type('Replacement words. New edit.');
  const reopened = await r.open('Bubbles');
  assert.equal(reopened.input().value, 'Main stays put.');
  await reopened.select('Draft', 'New edit.');
  assert.equal(reopened.input().value, 'Replacement words. New edit.');
  assert.equal(r.sent().length, 1);
});

test('a held kept refusal reloads the retained replacement version and its new conflict together', { timeout: 5000 }, async () => {
  const r = rig();
  r.restore(textScope, 'Keep the Main draft.');
  r.draft(textScope, recipient, 'parked', 'Originally reviewed replacement.');
  const normal = r.getOperation();
  const reached = deferred<void>();
  const reply = deferred<void>();
  r.operation(async (name, input) => {
    if (name !== 'text_send') return normal(name, input);
    reached.resolve();
    await reply.promise;
    return { result: 'refused', answer_kept: true };
  });
  const rows = await r.open('Rows');
  await rows.select('Draft', 'Originally reviewed replacement.');
  await rows.press('Review text');
  const pending = rows.press('Send');
  try {
    await reached.promise;
    const bubbles = await r.open('Bubbles');
    const briefText = await r.open('Brief text', briefScope);
    await bubbles.press('Edit draft');
    await briefText.press('Edit draft');
    await bubbles.type('New replacement version.');
    await briefText.type('Competing replacement version.');
    await briefText.press('Back to status');
  } finally { reply.resolve(); await pending; }
  assert.equal(rows.host.querySelector('select[aria-label="Draft"]')?.value, 'parked');
  assert.equal(rows.input().value, 'New replacement version.');
  assert.match(rows.host.textContent, /Competing replacement version/);
  assert.equal(Reflect.get(rows.button('Review text'), 'disabled'), true);
  await rows.press('Use this edit');
  await rows.type('Competing replacement version. Follow-up words.');
  const reopened = await r.open('Bubbles');
  assert.equal(reopened.input().value, 'Keep the Main draft.');
  await reopened.select('Draft', 'Follow-up words.');
  assert.equal(reopened.input().value, 'Competing replacement version. Follow-up words.');
  assert.equal(r.sent().length, 1);
});

test('Back to status reconciles a retained draft after another mount releases the approval', async () => {
  const r = rig();
  r.restore(textScope, 'Main stays put.');
  r.draft(textScope, recipient, 'parked', 'Held replacement words.');
  const normal = r.getOperation();
  r.operation(async (name, input) => name === 'text_send' ? { result: 'unavailable' } : normal(name, input));
  const rows = await r.open('Rows');
  await rows.select('Draft', 'Held replacement words.');
  await rows.press('Review text');
  await rows.press('Send');
  const alias = await r.open('Bubbles');
  await rows.press('Edit draft');
  await rows.type('Held replacement words. Keep this change.');
  await normal('text_send', r.sent()[0]);
  r.state('sent');
  await alias.press('Check status');
  await alias.press('Write another text');
  assert.equal(alias.input().value, 'Main stays put.');
  await rows.press('Back to status');
  assert.equal(rows.host.querySelector('select[aria-label="Draft"]')?.value, 'parked');
  assert.equal(rows.input().value, 'Held replacement words. Keep this change.');
  await rows.type('Held replacement words. One more edit.');
  const reopened = await r.open('Bubbles');
  assert.equal(reopened.input().value, 'Main stays put.');
  await reopened.select('Draft', 'One more edit.');
  assert.equal(reopened.input().value, 'Held replacement words. One more edit.');
  assert.equal(r.sent().length, 1);
});

test('a losing replacement opens only the newly accepted Brief original', { timeout: 5000 }, async () => {
  const r = rig();
  r.replacementFor(({ mount, origin }) => {
    if (mount?.key !== textScope.key) return null;
    const texts = { ...conversation, line: recipient.line };
    if (mount.origin.kind === 'conversation') return { mounted: texts, leaf: texts };
    if (!isDeepStrictEqual(mount.origin, brief)) return null;
    // The fixture explicitly links these two originals. The shared draft key
    // alone is not authority to replace the Texts approval from Brief.
    return origin?.kind === 'brief_text' ? { mounted: brief, leaf: brief } :
      { mounted: brief, leaf: texts, alias: 'fixture-exact-linked-brief' };
  });
  const rows = await r.open('Rows');
  await rows.type('Original Texts words.');
  await rows.press('Review text');
  await rows.press('Send');
  const first = r.sent()[0].intent;
  r.state('expired');
  await rows.press('Check status');
  const briefText = await r.open('Brief text', briefScope);
  await rows.press('Review again');
  await briefText.press('Review again');
  const checked = deferred<void>();
  const reply = deferred<void>();
  r.source(async (scope) => {
    if (scope.origin.kind === 'conversation') { checked.resolve(); await reply.promise; }
    return eligible(scope);
  });
  const normal = r.getOperation();
  r.operation(async (name, input) => {
    if (name === 'text_send_origin' && input.intent === first) return { result: 'found', origin: conversation };
    if (name === 'text_send' && input.replaces) r.state('queued');
    return normal(name, input);
  });
  const losing = rows.press('Send');
  try {
    await checked.promise;
    await briefText.press('Send');
    assert.match(briefText.notice(), /Queued/);
  } finally { reply.resolve(); await losing; }
  assert.equal(r.sent().length, 2);
  assert.equal(r.sent()[1].origin, 'brief_text');
  if (!rows.find('Open original')) await rows.press('Check status');
  await rows.press('Open original');
  assert.deepEqual(rows.returned, [brief]);
});

test('a parked call draft and conflicts remain accessible when the only verified recipient changes', async () => {
  for (const current of [secondNumber, { ...secondNumber, party: 'otherparty' }]) {
    const r = rig();
    const call = await r.open('Brief call', callScope);
    await call.type('Earlier call draft.');
    await call.press('Review text');
    await call.press('Send');
    const chain = closedSuccessor(r, current, 'expired', callOrigin);
    r.source(async (scope) => eligible(scope, [current]));
    await call.press('Check status');
    await call.press('Review again');
    const peer = await r.open('Brief call', callScope);
    await peer.press('Review again');
    await call.type('Parked for the verified number.');
    await peer.type('Competing words for the verified number.');
    await peer.press('Back to status');
    await call.press('Back to status');
    chain.advance();
    await call.press('Close');
    const reopened = await r.open('Brief call', callScope);
    await reopened.press('Edit earlier draft');
    assert.equal(reopened.input().value, 'Earlier call draft.');
    await reopened.select('To', current.to);
    await reopened.select('Draft', 'Parked for the verified number.');
    assert.equal(reopened.input().value, 'Parked for the verified number.');
    assert.match(reopened.host.textContent, /Competing words for the verified number/);
    assert.doesNotMatch(reopened.host.textContent, /Earlier call draft\./);
    assert.equal(reopened.find('Review text'), undefined);
    assert.equal(r.sent().length, 1);
    r.source(async (scope) => eligible(scope, [recipient]));
    const earlier = await r.open('Brief call', callScope);
    await earlier.press('Edit earlier draft');
    assert.equal(earlier.input().value, 'Earlier call draft.');
    assert.equal(earlier.host.querySelector('select[aria-label="Draft"]'), null);
  }
});

test('unapproved call drafts for a removed number and line remain in their own private slots', async () => {
  const r = rig();
  r.source(async (scope) => eligible(scope, [recipient, secondLine, secondNumber]));
  const call = await r.open('Brief call', callScope);
  await call.select('To', secondNumber.to);
  await call.type('Words for the former number.');
  await call.select('To', recipient.to);
  await call.select('From', 'Field line');
  await call.type('Words for the former line.');
  await call.press('Close');
  r.source(async (scope) => eligible(scope, [recipient]));
  const reopened = await r.open('Brief call', callScope);
  assert.equal(reopened.input().value, '');
  await reopened.select('Saved drafts', 'Words for the former number.');
  assert.equal(reopened.input().value, 'Words for the former number.');
  assert.match(reopened.host.textContent, /Recipient number.*not verified/);
  assert.equal(reopened.find('Review text'), undefined);
  await reopened.type('Revised words for the former number.');
  await reopened.select('Saved drafts', 'Words for the former line.');
  assert.equal(reopened.input().value, 'Words for the former line.');
  assert.match(reopened.host.textContent, /Sending line.*not verified/);
  const otherScope = await r.open('Brief call', { ...callScope, key: 'different call draft scope' });
  const otherSession = await rig().open('Brief call', callScope);
  for (const isolated of [otherScope, otherSession]) {
    assert.equal(isolated.input().value, '');
    assert.equal(isolated.host.querySelector('select[aria-label="Saved drafts"]'), null);
  }
  r.source(async () => ({ result: 'no_line' }));
  const noLine = await r.open('Brief call', callScope);
  await noLine.select('Saved drafts', 'Words for the former line.');
  assert.match(noLine.host.textContent, /no verified paired phone sending line/);
  assert.doesNotMatch(noLine.host.textContent, /Recipient number is not verified/);
  assert.equal(noLine.input().value, 'Words for the former line.');
  r.source(async (scope) => eligible(scope, [recipient]));
  const remount = await r.open('Brief call', callScope);
  await remount.select('Saved drafts', 'Revised words for the former number.');
  assert.equal(remount.input().value, 'Revised words for the former number.');
  await remount.press('Back to editor');
  assert.equal(remount.host.querySelector('textarea'), null);
  await remount.select('To', recipient.to);
  await remount.select('From', 'Studio line');
  assert.equal(remount.input().value, '');
  await remount.type('Separate words for the current number and line.');
  await remount.press('Review text');
  assert.equal(r.sent().length, 0);
  await remount.press('Send');
  assert.equal(r.sent().length, 1);
  assert.equal(r.sent()[0].text, 'Separate words for the current number and line.');
  assert.equal(r.sent()[0].to, recipient.to);
  assert.equal(r.sent()[0].line, recipient.line);
  assert.equal(Object.values(r.current(callScope)!.drafts).length, 3);
});

test('sorted adapter round-trips preserve exact Brief recovery and settle a kept Call refusal', async () => {
  for (const [view, scope, outcome] of [
    ['Brief text', briefScope, 'accepted'], ['Brief call', callScope, 'refused'],
  ] as const) {
    const r = rig({ sortFields: true });
    const normal = r.getOperation();
    r.operation(async (name, input) => {
      if (name === 'text_send' && r.sent().length === 1) return { result: 'unavailable' };
      return name === 'text_send' && outcome === 'refused' ? { result: 'refused', answer_kept: true } : normal(name, input);
    });
    const first = await r.open(view, scope);
    await first.type('  Keep these exact words.\nThank you. ');
    await first.press('Review text');
    await first.press('Send');
    await first.press('Close');
    const reopened = await r.open(view, scope);
    await reopened.press('Review original request');
    await reopened.press('Send same request');
    assert.equal(r.sent().length, 2);
    assert.deepEqual(r.sent()[1], r.sent()[0]);
    assert.match(reopened.notice(), outcome === 'accepted' ? /Queued/ : /refused/);
    if (outcome === 'refused') assert.equal(reopened.input().value, r.sent()[0].text);
  }
});

test('recovery checks changed values and optional-field presence under an ordered adapter', async () => {
  for (const mutate of [(input: Input) => { delete input.thread; }, (input: Input) => { input.text += '!'; },
    (input: Input) => { input.replaces = undefined; }]) {
    const r = rig({ sortFields: true });
    const normal = r.getOperation();
    r.operation(async (name, input) => name === 'text_send' ? { result: 'unavailable' } : normal(name, input));
    const screen = await r.open('Brief text', briefScope);
    await screen.type('Keep the immutable request.');
    await screen.press('Review text');
    await screen.press('Send');
    await screen.press('Review original request');
    r.changeApproval(briefScope, mutate);
    await screen.press('Send same request');
    assert.equal(r.sent().length, 1);
  }
});

test('a restored CRLF draft reviews and sends LF without another typed edit', async () => {
  const r = rig();
  r.restore(textScope, '  First line.\r\nSecond line. ');
  const rows = await r.open('Rows');
  await rows.press('Review text');
  assert.equal(rows.host.querySelector('.sms-composer-words')?.textContent, '  First line.\nSecond line. ');
  await rows.press('Send');
  assert.equal(r.sent().length, 1);
  assert.equal(r.sent()[0].text, '  First line.\nSecond line. ');
});

test('an admitted CRLF envelope retains exact words and IDs during recovery', async () => {
  const r = rig({ sortFields: true });
  const text = '  First line.\r\nSecond line. ';
  const input = { ...smsExample, text };
  const active = { input, choice: recipient, source: 'Text conversation',
    origin: { origin: 'conversation', thread: conversation.thread }, draftVersion: null, rollback: null, accepted: false };
  r.restore(textScope, text, active);
  const rows = await r.open('Rows');
  await rows.press('Review original request');
  assert.equal(rows.host.querySelector('.sms-composer-words')?.textContent, text);
  await rows.press('Send same request');
  assert.deepEqual(r.sent(), [input]);
  assert.match(rows.notice(), /Queued/);
});

test('the first reconstruction validates displayed CRLF words and keeps genuine later input', async () => {
  const r = rig();
  const text = 'Legacy first line.\r\nSecond line.';
  const input = { ...smsExample, text };
  const active = { input, choice: recipient, source: 'Text conversation',
    origin: { origin: 'conversation', thread: conversation.thread }, draftVersion: null, rollback: null, accepted: false };
  const slot = JSON.stringify([recipient.party, recipient.to, recipient.line]);
  r.restore(textScope, null, active);
  const rows = await r.open('Rows');
  await rows.press('Edit draft');
  assert.equal(rows.notice(), '');
  assert.equal(rows.input().value, 'Legacy first line.\nSecond line.');
  const drafts = r.current(textScope)!.drafts;
  assert.deepEqual(Object.keys(drafts), [slot]);
  const draft = drafts[slot];
  assert.ok(typeof draft !== 'string' && draft.text === text && !draft.conflicts.length);
  await rows.press('Back to status');
  await rows.press('Review original request');
  assert.equal(rows.host.querySelector('.sms-composer-words')?.textContent, text);
  await rows.press('Back to status');
  await rows.press('Edit draft');
  const edited = '  Legacy first line.\nSecond line. 🧰 ';
  await rows.type(edited);
  const alias = await r.open('Bubbles');
  await alias.press('Edit draft');
  assert.equal(alias.input().value, edited);
  assert.equal(alias.notice(), '');
  await alias.press('Back to status');
  assert.equal(alias.find('Review original request'), undefined);
  assert.deepEqual(r.current(textScope)?.active?.input, input);
  assert.equal(r.sent().length, 0);
});

test('direct Save clears failure feedback for a recovered CRLF draft and keeps the exact approval', async () => {
  const r = rig();
  const text = 'Legacy first line.\r\nSecond line.';
  const input = { ...smsExample, text };
  const active = { input, choice: recipient, source: 'Text conversation',
    origin: { origin: 'conversation', thread: conversation.thread }, draftVersion: null, rollback: null, accepted: false };
  const operation = r.getOperation();
  const calls: string[] = [];
  r.operation((name, envelope) => { calls.push(name); return operation(name, envelope); });
  r.restore(textScope, null, active);
  const rows = await r.open('Rows');
  r.failWrites(true);
  await rows.press('Edit draft');
  assert.match(rows.host.textContent, /available in this session/);
  await rows.press('Save draft');
  assert.match(rows.notice(), /could not be saved/);
  r.failWrites(false);
  await rows.press('Save draft');
  assert.equal(rows.notice(), '');
  assert.equal(rows.find('Save draft'), undefined);
  assert.equal(rows.input().value, 'Legacy first line.\nSecond line.');
  const drafts = Object.values(r.current(textScope)!.drafts);
  assert.equal(drafts.length, 1);
  assert.ok(typeof drafts[0] !== 'string' && drafts[0].text === text && !drafts[0].conflicts.length);
  const alias = await r.open('Bubbles');
  await alias.press('Edit draft');
  assert.equal(alias.input().value, rows.input().value);
  assert.equal(alias.find('Save draft'), undefined);
  assert.equal(alias.notice(), '');
  await alias.press('Back to status');
  await alias.press('Review original request');
  assert.equal(alias.host.querySelector('.sms-composer-words')?.textContent, text);
  await alias.press('Back to status');
  await alias.press('Review original request');
  assert.deepEqual(calls, Array(6).fill('text_send_status'));
  await alias.press('Send same request');
  assert.deepEqual(calls, [...Array(7).fill('text_send_status'), 'text_send', 'text_send_status']);
  assert.deepEqual(r.sent(), [input]);
  assert.match(alias.notice(), /Queued/);
  await alias.press('Close');
  assert.equal(alias.document.activeElement, alias.openButton);
});

test('a reconstructed draft with an actual unsupported control still warns', async () => {
  const r = rig();
  const input = { ...smsExample, text: 'Legacy first line.\r\nSecond\u000bline.' };
  const active = { input, choice: recipient, source: 'Text conversation',
    origin: { origin: 'conversation', thread: conversation.thread }, draftVersion: null, rollback: null, accepted: false };
  r.restore(textScope, null, active);
  const rows = await r.open('Rows');
  await rows.press('Edit draft');
  assert.match(rows.notice(), /unsupported control characters/);
  assert.deepEqual(r.current(textScope)?.active?.input, input);
  assert.equal(r.sent().length, 0);
});

test('a missing legacy CRLF draft retries one failed reconstruction and replays its original envelope', async () => {
  for (const rejection of ['before-comparison', 'rollback']) {
    const r = rig();
    const text = 'Legacy first line.\r\nSecond line.';
    const input = { ...smsExample, text };
    const active = { input, choice: recipient, source: 'Text conversation',
      origin: { origin: 'conversation', thread: conversation.thread }, draftVersion: null, rollback: null, accepted: false };
    r.restore(textScope, null, active);
    const rows = await r.open('Rows');
    r.failWrites(true);
    await rows.press('Edit draft');
    const alias = await r.open('Bubbles');
    await alias.press('Edit draft');
    assert.equal(alias.input().value, 'Legacy first line.\nSecond line.');
    r.failWrites(rejection === 'before-comparison');
    r.failCommit(rejection === 'rollback');
    await alias.press('Save draft');
    const remount = await r.open('Rows');
    await remount.press('Edit draft');
    assert.ok(remount.find('Save draft'), rejection);
    assert.equal(remount.host.querySelector('[aria-label="Draft versions"]'), null);
    assert.equal(r.sent().length, 0);
    r.failWrites(false);
    r.failCommit(false);
    await remount.press('Save draft');
    await remount.press('Back to status');
    await remount.press('Review original request');
    assert.equal(remount.host.querySelector('.sms-composer-words')?.textContent, text);
    await remount.press('Send same request');
    assert.deepEqual(r.sent(), [input]);
  }
});

test('a retired legacy CRLF retry cannot write its normalized words over a peer choice', async () => {
  const r = rig();
  const input = { ...smsExample, text: 'Legacy first line.\r\nSecond line.' };
  const active = { input, choice: recipient, source: 'Text conversation',
    origin: { origin: 'conversation', thread: conversation.thread }, draftVersion: null, rollback: null, accepted: false };
  r.restore(textScope, null, active);
  const rows = await r.open('Rows');
  r.failWrites(true);
  await rows.press('Edit draft');
  const alias = await r.open('Bubbles');
  await alias.press('Edit draft');
  r.failWrites(false);
  await rows.type('A genuinely newer draft.');
  await alias.press('Save draft');
  assert.equal(alias.input().value, 'A genuinely newer draft.');
  await alias.type(alias.input().value + '!');
  const reopened = await r.open('Rows');
  await reopened.press('Edit draft');
  assert.equal(reopened.input().value, 'A genuinely newer draft.!');
  assert.equal(reopened.host.querySelector('[aria-label="Draft versions"]'), null);
  assert.deepEqual(r.current(textScope)?.active?.input, input);
  assert.equal(r.sent().length, 0);
});

test('CRLF normalization rejects a newer draft written after its atomic comparison snapshot', { timeout: 5000 }, async () => {
  const r = rig();
  r.draft(textScope, recipient, null, { version: 'legacy-draft', text: 'Old\r\nwords.', conflicts: [] });
  const first = await r.open('Rows');
  const peer = await r.open('Bubbles');
  assert.equal(Reflect.get(first.button('Review text'), 'disabled'), false);
  const read = r.holdNext('read');
  const reviewing = first.press('Review text');
  try {
    await read.reached.promise;
    await peer.type('Newer words.');
    await peer.press('Review text');
  } finally { read.release.resolve(); await reviewing; }
  assert.equal(first.find('Send'), undefined);
  assert.equal(first.input().value, 'Newer words.');
  assert.equal(r.sent().length, 0);
});

test('the UTF-8 limit does not truncate the draft and a threadless text sends its exact message ID', async () => {
  const r = rig();
  const screen = await r.open('Rows', { key: 'threadless text', origin: { kind: 'conversation', message: 'text42' } });
  const over = '🪁'.repeat(513);
  await screen.type(over);
  assert.equal(screen.input().value, over);
  assert.match(screen.notice(), /2,048-byte limit/);
  await screen.press('Review text');
  assert.equal(screen.find('Send'), undefined);
  await screen.type('🪁'.repeat(512));
  await screen.press('Review text');
  await screen.press('Send');
  assert.equal(r.sent()[0].message, 'text42');
  assert.equal(Object.hasOwn(r.sent()[0], 'thread'), false);
  assert.equal(r.sent()[0].text, '🪁'.repeat(512));
});

test('an ill-formed legacy draft stays editable without creating an approval until corrected', async () => {
  const r = rig();
  r.restore(textScope, 'Restore \ud800 and correct.');
  const rows = await r.open('Rows');
  assert.equal(rows.input().value, 'Restore \ud800 and correct.');
  assert.match(rows.notice(), /invalid Unicode/);
  await rows.press('Review text');
  assert.equal(rows.find('Send'), undefined);
  assert.equal(r.sent().length, 0);
  await rows.type('Corrected — café 🪁.');
  await rows.press('Review text');
  await rows.press('Send');
  assert.equal(r.sent()[0].text, 'Corrected — café 🪁.');
  assert.match(rows.notice(), /Queued/);
});

test('an older ambiguous malformed request can only reissue its exact input and remains unresolved on input error', async () => {
  const r = rig();
  const text = 'Legacy \ud800.';
  const input = { ...smsExample, text };
  const active = { input, choice: recipient, source: 'Text conversation', origin: { origin: 'conversation', thread: conversation.thread },
    draftVersion: null, rollback: null, accepted: false };
  r.restore(textScope, text, active);
  const normal = r.getOperation();
  r.operation(async (name, payload) => name === 'text_send' ? { result: 'invalid_input' } : normal(name, payload));
  const rows = await r.open('Rows');
  await rows.press('Review original request');
  await rows.press('Send same request');
  assert.deepEqual(r.sent(), [input]);
  assert.match(rows.notice(), /approval remains unresolved/);
  assert.equal(rows.find('Review text'), undefined);
});

for (const outcome of ['hold', 'waiting-retry']) {
  for (const unchanged of [true, false]) test(`kept ${outcome} refusal retains ${unchanged ? 'unchanged' : 'revised'} replacement words`, { timeout: 30000 }, async (t) => {
    const simulated = await (await smsFixture(t)).start();
    const r = rig();
    const ready = deferred<Input>();
    const release = deferred<void>();
    const refused = deferred<unknown>();
    r.operation(async (name, input) => {
      if (name === 'text_send' && input.replaces) { ready.resolve(input); await release.promise; }
      const { answer } = await simulated.door.run(smsOwner, name, input);
      if (name === 'text_send' && input.replaces) refused.resolve(answer);
      return answer;
    });
    const rows = await r.open('Rows');
    await rows.type('The original fictional approval.');
    await rows.press('Review text');
    await rows.press('Send');
    const original = r.sent()[0];
    assert.ok(original.text);
    const intent = original.intent!;
    const reserved = await simulated.outbox.reserve(intent, intent, recipient.phone);
    assert.equal(reserved.result, 'ok');
    const ack = await simulated.saveOnPhone(reserved.value);
    assert.ok(ack);
    const adopted = await simulated.outbox.adopt(ack, recipient.phone);
    assert.equal(adopted.result, 'ok');
    const pickup = adopted.value;
    assert.equal(await simulated.savePickup(pickup), true);
    assert.equal(await simulated.submit(pickup), true);
    const evidence = { intent, attempt: pickup.attempt, line: pickup.line, phone: pickup.phone };
    await simulated.callback(pickup, { ...evidence, parts: [{ index: 0, send: 'not_sent', delivery: false }] });
    await rows.press('Check status');
    await rows.press('Review again');
    const words = unchanged ? original.text : 'Keep these reviewed replacement words.';
    if (!unchanged) {
      await rows.press('Edit');
      await rows.type(words);
      await rows.press('Review text');
    }
    assert.equal(rows.host.querySelector('.sms-composer-words')?.textContent, words);
    r.draft(textScope, secondLine, null, 'Keep the alternate line draft.');
    const saved = r.current(textScope)?.drafts;
    const pending = rows.press('Send');
    let losing;
    try {
      losing = await ready.promise;
      if (outcome === 'hold') {
        await simulated.callback(pickup, { ...evidence, parts: [{ index: 0, send: 'sent', delivery: false }] });
      } else {
        const retry = { ...original, attempt: 'waitingretry', retry_of: pickup.attempt, request_id: 'fictional-waiting-retry' };
        assert.equal((await simulated.door.run(smsOwner, 'text_send', retry)).answer.result, 'accepted');
      }
    } finally { release.resolve(); await pending; }
    const receipt = (await simulated.door.run(smsOwner, 'text_send', losing!)).answer;
    assert.equal(receipt.result, 'refused');
    assert.deepEqual(receipt, await refused.promise);
    const expected = outcome === 'hold' ? /Sending is on hold/ : /approved retry is queued/;
    assert.match(rows.notice(), expected, outcome);
    assert.match(rows.notice(), /approval was refused.*draft is kept/);
    assert.equal(Boolean(rows.find('Review again')), false);
    assert.equal(Boolean(rows.find('Write another text')), false);
    assert.deepEqual(r.current(textScope)?.active?.input, original);
    assert.deepEqual(r.current(textScope)?.drafts, saved);
    await rows.press('Edit retained draft');
    assert.equal(rows.input().value, words);
    assert.match(rows.notice(), expected);
    await rows.press('Back to status');
    await rows.press('Check status');
    assert.match(rows.notice(), expected);
    assert.doesNotMatch(rows.notice(), /approval was refused/);
    const alias = await r.open('Brief text', briefScope);
    await alias.press('Edit retained draft');
    assert.equal(alias.input().value, words);
    assert.match(alias.notice(), expected);
    for (const control of ['Review text', 'Review again', 'Send', 'Write another text']) assert.equal(alias.find(control), undefined);
    await alias.type(words + '!');
    await alias.press('Open earlier original');
    assert.deepEqual(alias.returned, [conversation]);
    await alias.press('Back to status');
    assert.match(alias.notice(), expected);
    await rows.press('Edit retained draft');
    assert.equal(rows.input().value, words + '!');
    await rows.select('Saved drafts', 'Keep the alternate line draft.');
    assert.equal(rows.input().value, 'Keep the alternate line draft.');
    assert.equal(r.sent().length, 2);
  });
}

test('a still-current successor refusal preserves its own feedback and edited draft', async () => {
  for (const blocker of ['hold', 'retry']) {
    const r = rig();
    const rows = await r.open('Rows');
    await rows.type('Earlier anchor words.');
    await rows.press('Review text');
    await rows.press('Send');
    const anchor = r.sent()[0].intent;
    const normal = r.getOperation();
    let blocked = false;
    r.operation(async (name, input) => {
      if (name === 'text_send' && input.replaces === 'refusedleaf') { blocked = true; return { result: 'refused' }; }
      if (name === 'text_send_origin' && [anchor, 'refusedleaf'].includes(input.intent)) return { result: 'found', origin: conversation };
      if (name !== 'text_send_status' || ![anchor, 'refusedleaf'].includes(input.intent)) return normal(name, input);
      const leaf = input.intent === 'refusedleaf';
      return { result: 'found', status: { intent: input.intent, line: recipient.line, phone: recipient.phone,
        sender_binding: recipient.sender_binding, state: leaf && blocked ? 'not_sent' : 'expired', pickup: null, version: 2 },
      replaced_by: leaf ? null : 'refusedleaf', hold: blocked && blocker === 'hold' ? { intent: anchor } : null,
      retry: leaf && blocked && blocker === 'retry' ? { state: 'waiting' } : null };
    });
    await rows.press('Check status');
    await rows.press('Review again');
    await rows.type('Separate words for the successor.');
    await rows.press('Review text');
    await rows.press('Send');
    assert.match(rows.notice(), /approval was refused.*draft is kept/);
    const alias = await r.open('Brief text', briefScope);
    await alias.press('Edit retained draft');
    assert.equal(alias.input().value, 'Separate words for the successor.');
    assert.match(alias.notice(), blocker === 'hold' ? /on hold/ : /retry is queued/);
    assert.equal(alias.find('Review text'), undefined);
    await alias.type('Separate revised successor words.');
    await alias.press('Open earlier original');
    assert.deepEqual(alias.returned, [conversation]);
    await rows.press('Edit retained draft');
    assert.equal(rows.input().value, 'Separate revised successor words.');
    assert.equal(r.sent().length, 2);
  }
});

test('an alternate replacement draft survives real Effects refusal and remains in its exact private slot', { timeout: 35_000 }, async (t) => {
  for (const blocker of ['hold', 'retry']) {
    const simulated = await (await smsFixture(t)).start();
    const r = rig();
    const alternate = blocker === 'hold' ? secondLine : { ...secondLine, to: secondNumber.to, method: secondNumber.method };
    const scope = blocker === 'hold' ? textScope : callScope;
    const surface = blocker === 'hold' ? 'Rows' : 'Brief call';
    const aliasScope = blocker === 'hold' ? briefScope : callScope;
    const aliasSurface = blocker === 'hold' ? 'Brief text' : 'Brief call';
    if (scope === callScope) await simulated.relinkCall(callOrigin.matter);
    r.source(async (scope) => eligible(scope, [recipient, alternate]));
    const door = withAlternateLine(simulated, alternate);
    let race: (() => Promise<void>) | undefined;
    let refused: unknown;
    r.operation(async (name, input) => {
      if (name === 'text_send' && input.replaces) await race?.();
      const { answer } = await door.run(smsOwner, name, input);
      if (name === 'text_send' && input.replaces) refused = answer;
      return answer;
    });
    const editor = await r.open(surface, scope);
    if (scope === callScope) await editor.select('To', recipient.to);
    else await editor.select('From', 'Studio line');
    await editor.type('Original A words.');
    await editor.press('Review text');
    await editor.press('Send');
    const original = r.sent()[0];
    const intent = original.intent!;
    const reservation = await simulated.outbox.reserve(intent, intent, recipient.phone);
    assert.equal(reservation.result, 'ok');
    const adopted = await simulated.outbox.adopt(await simulated.saveOnPhone(reservation.value), recipient.phone);
    assert.equal(adopted.result, 'ok');
    const pickup = adopted.value;
    assert.equal(await simulated.savePickup(pickup), true);
    assert.equal(await simulated.submit(pickup), true);
    const evidence = { intent, attempt: pickup.attempt, line: pickup.line, phone: pickup.phone };
    await simulated.callback(pickup, { ...evidence, parts: [{ index: 0, send: 'not_sent', delivery: false }] });
    r.draft(scope, alternate, 'olderleaf', 'Separately parked words.');
    await editor.press('Check status');
    await editor.press('Review again');
    await editor.press('Edit');
    if (blocker === 'hold') await editor.type('Newer A words.');
    if (scope === callScope) await editor.select('To', alternate.to);
    else await editor.select('From', 'Field line');
    assert.equal(editor.input().value, '');
    await editor.type('Different B words.');
    await editor.press('Review text');
    race = async () => {
      if (blocker === 'hold') {
        await simulated.callback(pickup, { ...evidence, parts: [{ index: 0, send: 'sent', delivery: false }] });
      } else {
        assert.equal((await simulated.door.run(smsOwner, 'text_send', { ...original, attempt: 'lostbrrace',
          retry_of: pickup.attempt, request_id: 'fictional-winning-retry' })).answer.result, 'accepted');
      }
    };
    assert.equal(r.sent().length, 1);
    await editor.press('Send');
    assert.equal((refused as { result: string }).result, 'refused');
    const expected = blocker === 'hold' ? /on hold/ : /retry is queued/;
    assert.match(editor.notice(), expected);
    assert.match(editor.notice(), /approval was refused/);
    assert.equal(r.sent()[1].to, alternate.to);
    assert.equal(r.sent()[1].line, alternate.line);
    const alias = await r.open(aliasSurface, aliasScope);
    await alias.press('Edit retained draft');
    await alias.select('Saved drafts', 'Different B words.');
    assert.equal(alias.input().value, 'Different B words.');
    await alias.type('Different revised B words.');
    await alias.select('Saved drafts', 'Separately parked words.');
    assert.equal(alias.input().value, 'Separately parked words.');
    if (blocker === 'hold') {
      await alias.select('Saved drafts', 'Newer A words.');
      assert.equal(alias.input().value, 'Newer A words.');
    }
    await alias.press('Back to status');
    await alias.press('Close');
    r.source(async (scope) => eligible(scope, [recipient]));
    const reopened = await r.open(surface, scope);
    await reopened.press('Edit retained draft');
    await reopened.select('Saved drafts', 'Different revised B words.');
    assert.equal(reopened.input().value, 'Different revised B words.');
    assert.match(reopened.host.textContent, /not verified/);
    assert.match(reopened.notice(), expected);
    for (const action of ['Review text', 'Send', 'Review again', 'Write another text']) assert.equal(reopened.find(action), undefined);
    await reopened.press('Open earlier original');
    assert.deepEqual(reopened.returned, [scope.origin]);
    assert.deepEqual(r.current(scope)?.active?.input, original);
    assert.equal(r.sent().length, 2);
    assert.equal(simulated.radio.length, 1);
  }
});

test('an Effects-only successor invalidates a held current-original answer', { timeout: 30000 }, async (t) => {
  const simulated = await (await smsFixture(t)).start();
  const r = rig();
  const started = deferred<void>();
  const release = deferred<void>();
  let delayed = false;
  r.operation(async (name, input) => {
    const { answer } = await simulated.door.run(smsOwner, name, input);
    if (name === 'text_send_origin' && delayed) {
      delayed = false;
      started.resolve();
      await release.promise;
    }
    return answer;
  });
  const rows = await r.open('Rows');
  await rows.type('Fictional original words.');
  await rows.press('Review text');
  await rows.press('Send');
  const original = r.sent()[0];
  await simulated.advanceElapsed(15 * 60_000);
  await rows.press('Check status');
  delayed = true;
  const opening = rows.press('Open original');
  const winner = { ...original, intent: 'newbrief', request_id: 'fictional-new-brief', origin: 'brief_text',
    matter: brief.matter, message: brief.message, thread: brief.thread, replaces: original.intent };
  try {
    await started.promise;
    assert.equal((await simulated.door.run(smsOwner, 'text_send', winner)).answer.result, 'accepted');
    r.familyGuard(({ path, origin }) => path[0].answer.replaced_by === winner.intent &&
      path.at(-1)?.intent === winner.intent && isDeepStrictEqual(origin, brief));
    assert.deepEqual(r.current(textScope)?.active?.input, original);
  } finally { release.resolve(); await opening; }
  assert.equal(rows.returned.length, 0);
  assert.equal(Boolean(rows.find('Review again')), false);
  assert.equal(Boolean(rows.find('Open original')), false);
  await rows.press('Check status');
  assert.match(rows.notice(), /Queued/);
  await rows.press('Open original');
  assert.deepEqual(rows.returned, [brief]);
  await rows.press('Edit earlier draft');
  await rows.press('Open earlier original');
  assert.deepEqual(rows.returned, [brief, conversation]);
  assert.equal(r.sent().length, 1);
});

test('a real late family hold keeps the winning leaf current and the ancestor historical', { timeout: 30_000 }, async (t) => {
  const simulated = await (await smsFixture(t)).start();
  const r = rig();
  const heldOrigin = deferred<void>();
  const releaseOrigin = deferred<void>();
  const operations: string[] = [];
  let waitForOrigin = false;
  r.operation(async (name, input) => {
    operations.push(name);
    const { answer } = await simulated.door.run(smsOwner, name, input);
    if (name === 'text_send_origin' && waitForOrigin) {
      waitForOrigin = false;
      heldOrigin.resolve();
      await releaseOrigin.promise;
    }
    return answer;
  });
  const rows = await r.open('Rows');
  await rows.type('Earlier approval words.');
  await rows.press('Review text');
  await rows.press('Send');
  const original = r.sent()[0];
  const intent = original.intent!;
  const reservation = await simulated.outbox.reserve(intent, intent, recipient.phone);
  assert.equal(reservation.result, 'ok');
  const adopted = await simulated.outbox.adopt(await simulated.saveOnPhone(reservation.value), recipient.phone);
  assert.equal(adopted.result, 'ok');
  const pickup = adopted.value;
  assert.equal(await simulated.savePickup(pickup), true);
  const closed = await simulated.outbox.settle(intent, pickup.attempt, pickup.phone, { kind: 'close_unsubmitted' });
  assert.equal(closed.result, 'ok');
  assert.equal(closed.value.state, 'not_sent');
  const winner = { ...original, intent: 'heldbrief', request_id: 'fictional-held-brief', origin: 'brief_text',
    matter: brief.matter, message: brief.message, thread: brief.thread, replaces: intent };
  assert.equal((await simulated.door.run(smsOwner, 'text_send', winner)).answer.result, 'accepted');
  const status = async (intent: string) => ({ intent, answer: (await simulated.door.run(smsOwner, 'text_send_status', { intent })).answer });
  let currentPath = [await status(intent), await status(winner.intent)];
  r.familyGuard(({ path, origin }) => isDeepStrictEqual(path, currentPath) && isDeepStrictEqual(origin, brief));
  await rows.press('Check status');
  assert.match(rows.notice(), /Queued/);
  waitForOrigin = true;
  const opening = rows.press('Open original');
  try {
    await heldOrigin.promise;
    assert.equal((await simulated.outbox.settle(intent, pickup.attempt, pickup.phone, { kind: 'receipt', evidence: {
      intent, attempt: pickup.attempt, line: pickup.line, phone: pickup.phone,
      parts: [{ index: 0, send: 'sent', delivery: false }],
    } })).result, 'ok');
    currentPath = [await status(intent), await status(winner.intent)];
    assert.equal(currentPath[0].answer.replaced_by, winner.intent);
    assert.equal(currentPath[1].answer.replaced_by, null);
    for (const { answer } of currentPath) assert.deepEqual(answer.hold, { intent, handed_off: false });
    assert.ok((await simulated.outbox.history(intent)).some(({ status }) => status.pickup?.attempt === pickup.attempt));
  } finally { releaseOrigin.resolve(); await opening; }
  assert.deepEqual(rows.returned, []);
  assert.match(rows.notice(), /could not be verified/);
  const readsBefore = operations.length;
  await rows.press('Check status');
  assert.deepEqual(operations.slice(readsBefore), ['text_send_status', 'text_send_status', 'text_send_origin']);
  assert.match(rows.notice(), /newer approval.*on hold/);
  assert.match(rows.host.textContent, /SourceBrief text/);
  for (const name of ['Review again', 'Write another text', 'Send']) assert.equal(rows.find(name), undefined);
  await rows.press('Open original');
  await rows.press('Edit earlier draft');
  await rows.press('Open earlier original');
  assert.deepEqual(rows.returned, [brief, conversation]);
  assert.ok(rows.routed.every(({ guarded, intent: local }) => guarded && local === intent));
  assert.deepEqual(r.current(textScope)?.active?.input, original);
  assert.equal(rows.input().value, 'Earlier approval words.');
  assert.deepEqual(r.sent(), [original]);
  assert.deepEqual(simulated.radio, []);
});

test('an incomplete held family stays unverified until a retry proves its typed leaf', async () => {
  const r = rig();
  const rows = await r.open('Rows');
  await rows.type('Held words.');
  await rows.press('Review text');
  await rows.press('Send');
  const first = r.sent()[0].intent!;
  let length = 33;
  let hasOrigin = false;
  const queried: string[] = [];
  r.operation(async (name, { intent }) => {
    if (name === 'text_send_origin') return hasOrigin ? { result: 'found', origin: brief } : { result: 'not_found' };
    assert.equal(name, 'text_send_status');
    assert.ok(intent);
    queried.push(intent);
    const index = intent === first ? 0 : Number(intent.slice(4));
    return { result: 'found', status: { intent, state: 'sent', version: 2, line: recipient.line, phone: recipient.phone,
      sender_binding: recipient.sender_binding }, hold: index === 0 ? { intent: first, handed_off: false } : null,
    retry: null, replaced_by: index === length - 1 ? null : 'leaf' + (index + 1) };
  });
  await rows.press('Check status');
  assert.equal(queried.length, 32);
  assert.match(rows.notice(), /could not be verified/);
  assert.equal(rows.find('Open original'), undefined);
  length = 2;
  await rows.press('Check status');
  assert.match(rows.notice(), /could not be verified/);
  assert.equal(rows.find('Write another text'), undefined);
  hasOrigin = true;
  await rows.press('Check status');
  assert.match(rows.notice(), /on hold/);
  assert.equal(rows.find('Write another text'), undefined);
  await rows.press('Open original');
  assert.deepEqual(rows.returned, [brief]);
  assert.equal(r.sent().length, 1);
});

test('a successor committed during a kept-refusal refresh invalidates stale leaf status and actions', { timeout: 30000 }, async (t) => {
  const simulated = await (await smsFixture(t)).start();
  const r = rig();
  const replacementReached = deferred<void>();
  const releaseReplacement = deferred<void>();
  const laterOriginReached = deferred<void>();
  const releaseOrigin = deferred<void>();
  r.operation(async (name, input) => {
    if (name === 'text_send' && input.replaces) { replacementReached.resolve(); await releaseReplacement.promise; }
    const { answer } = await simulated.door.run(smsOwner, name, input);
    if (name === 'text_send_origin' && input.intent === 'middleleaf') {
      laterOriginReached.resolve();
      await releaseOrigin.promise;
    }
    return answer;
  });
  const rows = await r.open('Rows');
  await rows.type('Fictional original and retained words.');
  await rows.press('Review text');
  await rows.press('Send');
  const original = r.sent()[0];
  await simulated.advanceElapsed(15 * 60_000);
  await rows.press('Check status');
  await rows.press('Review again');
  const sending = rows.press('Send');
  try {
    await replacementReached.promise;
    const middle = { ...original, intent: 'middleleaf', request_id: 'fictional-middle-leaf', replaces: original.intent };
    assert.equal((await simulated.door.run(smsOwner, 'text_send', middle)).answer.result, 'accepted');
    await simulated.advanceElapsed(15 * 60_000);
    releaseReplacement.resolve();
    await laterOriginReached.promise;
    const end = { ...middle, intent: 'winningbrief', request_id: 'fictional-winning-brief', origin: 'brief_text',
      matter: brief.matter, message: brief.message, thread: brief.thread, replaces: middle.intent };
    assert.equal((await simulated.door.run(smsOwner, 'text_send', end)).answer.result, 'accepted');
    r.familyGuard(({ path, origin }) => path[0].answer.replaced_by === middle.intent &&
      path[1]?.answer.replaced_by === end.intent && path.at(-1)?.intent === end.intent && isDeepStrictEqual(origin, brief));
    assert.deepEqual(r.current(textScope)?.active?.input, original);
  } finally { releaseReplacement.resolve(); releaseOrigin.resolve(); await sending; }
  assert.doesNotMatch(rows.notice(), /pickup window elapsed/);
  assert.equal(Boolean(rows.find('Review again')), false);
  assert.equal(Boolean(rows.find('Open original')), false);
  await rows.press('Check status');
  assert.match(rows.notice(), /Queued/);
  await rows.press('Open original');
  assert.deepEqual(rows.returned, [brief]);
  assert.equal(r.sent().length, 2);
  assert.ok(Object.values(r.current(textScope)!.drafts).some((draft) => typeof draft !== 'string' && draft.text === original.text));
});

test('a family change after status comparison still blocks its final render', async () => {
  const r = rig();
  const rows = await r.open('Rows');
  await rows.type('Fictional approval words.');
  await rows.press('Review text');
  await rows.press('Send');
  r.state('expired');
  let checks = 0;
  r.familyGuard(() => ++checks === 1);
  await rows.press('Check status');
  assert.equal(checks, 2);
  assert.doesNotMatch(rows.notice(), /pickup window elapsed/);
  assert.match(rows.notice(), /could not be verified/);
  assert.equal(rows.find('Review again'), undefined);
  assert.equal(rows.find('Open original'), undefined);
  assert.equal(r.sent().length, 1);
});

test('a missing family guard keeps the approval and words without publishing current actions', async () => {
  const r = rig({ guardedFamily: false });
  const rows = await r.open('Rows');
  const text = 'Fictional retained words.';
  await rows.type(text);
  await rows.press('Review text');
  await rows.press('Send');
  r.state('sent');
  await rows.press('Check status');
  assert.match(rows.notice(), /could not be verified/);
  assert.equal(rows.find('Open original'), undefined);
  assert.equal(rows.find('Write another text'), undefined);
  assert.deepEqual(r.current(textScope)?.active?.input, r.sent()[0]);
  assert.ok(Object.values(r.current(textScope)!.drafts).some((draft) => typeof draft !== 'string' && draft.text === text));
  assert.equal(r.sent().length, 1);
});

test('a kept refusal at Effects leaves its winning Brief replacement queued with the exact original', { timeout: 30000 }, async (t) => {
  const fixture = await smsFixture(t);
  const simulated = await fixture.start();
  const r = rig();
  const reached = deferred<Input>();
  const release = deferred<void>();
  const losingAnswer = deferred<Awaited<ReturnType<typeof simulated.door.run>>['answer']>();
  r.operation(async (name, input) => {
    if (name === 'text_send' && input.replaces) { reached.resolve(input); await release.promise; }
    const { answer } = await simulated.door.run(smsOwner, name, input);
    if (name === 'text_send' && input.replaces) losingAnswer.resolve(answer);
    return answer;
  });
  const rows = await r.open('Rows');
  await rows.type('The original Texts approval.');
  await rows.press('Review text');
  await rows.press('Send');
  assert.match(rows.notice(), /Queued/);
  const first = r.sent()[0];
  await simulated.advanceElapsed(15 * 60_000);
  await rows.press('Check status');
  await rows.press('Review again');
  const approving = rows.press('Send');
  const winner = { ...first, origin: 'brief_text', matter: brief.matter, message: brief.message,
    thread: brief.thread, intent: 'winningbrief', request_id: 'fictional-winning-brief', replaces: first.intent, text: 'A separately confirmed Brief replacement.' };
  let losing: Input | undefined;
  try {
    losing = await reached.promise;
    assert.equal(losing.replaces, first.intent);
    assert.equal(losing.origin, 'conversation');
    const peer = await r.open('Brief text', briefScope);
    assert.match(peer.notice(), /approval remains unresolved/);
    assert.ok(peer.find('Edit draft'));
    assert.equal((await simulated.door.run(smsOwner, 'text_send', winner)).answer.result, 'accepted');
  } finally { release.resolve(); await approving; }
  assert.ok(losing);
  const refused = await losingAnswer.promise;
  assert.equal(refused.result, 'refused');
  const replay = await simulated.door.run(smsOwner, 'text_send', losing);
  assert.deepEqual(replay.answer, refused);
  const pending = await simulated.outbox.pending(recipient.phone);
  assert.equal(pending.result, 'ok');
  assert.deepEqual(pending.value.map(({ intent }) => intent), [winner.intent]);
  assert.equal(r.sent().length, 2);
  assert.match(rows.notice(), /newer approval.*Queued/);
  await rows.press('Open original');
  assert.deepEqual(rows.returned, [brief]);
});

test('a contradictory simulator callback after a completed snapshot retains approval and draft custody', { timeout: 30_000 }, async (t) => {
  const simulated = await (await smsFixture(t)).start();
  const r = rig({ guardedRelease: false });
  const completedRead = deferred<void>();
  const release = deferred<void>();
  let holdStatus = false;
  r.operation(async (name, input) => {
    const { answer } = await simulated.door.run(smsOwner, name, input);
    if (holdStatus && name === 'text_send_status') {
      holdStatus = false;
      completedRead.resolve();
      await release.promise;
    }
    return answer;
  });
  const rows = await r.open('Rows');
  const approved = 'Keep custody when a late callback conflicts.';
  await rows.type(approved);
  await rows.press('Review text');
  await rows.press('Send');
  const intent = r.sent()[0].intent!;
  const reserved = await simulated.outbox.reserve(intent, intent, recipient.phone);
  assert.equal(reserved.result, 'ok');
  const ack = await simulated.saveOnPhone(reserved.value);
  assert.ok(ack);
  const adopted = await simulated.outbox.adopt(ack, recipient.phone);
  assert.equal(adopted.result, 'ok');
  const pickup = adopted.value;
  assert.equal(await simulated.savePickup(pickup), true);
  assert.equal(await simulated.submit(pickup), true);
  const evidence = { intent, attempt: pickup.attempt, line: pickup.line, phone: pickup.phone };
  await simulated.callback(pickup, { ...evidence, parts: [{ index: 0, send: 'sent', delivery: false }] });
  await rows.press('Check status');
  assert.match(rows.notice(), /confirmed submission/);
  holdStatus = true;
  const finishing = rows.press('Write another text');
  try {
    await completedRead.promise;
    await simulated.callback(pickup, { ...evidence, parts: [{ index: 0, send: 'not_sent', delivery: false }] });
    const status = (await simulated.door.run(smsOwner, 'text_send_status', { intent })).answer;
    assert.ok(status.hold);
    const attempt = (await simulated.door.run(smsOwner, 'text_send_attempt_status', { intent, attempt: pickup.attempt })).answer;
    assert.equal(attempt.result, 'found');
    const projection = attempt.attempt_status as { pickup: { attempt: string }; conflict: { parts: { send: string }[] } | null };
    assert.equal(projection.pickup.attempt, pickup.attempt);
    assert.equal(projection.conflict?.parts[0].send, 'not_sent');
  } finally { release.resolve(); await finishing; }
  const reopened = await r.open('Bubbles');
  assert.match(reopened.notice(), /on hold/);
  assert.equal(reopened.host.querySelector('textarea'), null);
  assert.equal(Boolean(reopened.find('Review again')), false);
  assert.equal(Boolean(reopened.find('Write another text')), false);
  const sameScope = await r.open('Brief text', briefScope);
  assert.match(sameScope.notice(), /on hold/);
  assert.deepEqual(r.current(textScope)?.active?.input, r.sent()[0]);
  assert.ok(Object.values(r.current(textScope)!.drafts).some((draft) => typeof draft !== 'string' && draft.text === approved));
  assert.equal(r.sent().length, 1);
});

test('the trusted release callback checks current authority at commit and permits a deliberate next draft', { timeout: 5000 }, async () => {
  for (const lateHold of [true, false]) {
    const r = rig();
    const rows = await r.open('Rows');
    await rows.type('Fictional approved words.');
    await rows.press('Review text');
    await rows.press('Send');
    const input = r.sent()[0];
    r.state('sent', 2);
    await rows.press('Check status');
    let blocked = false;
    r.releaseGuard((expected) => {
      assert.deepEqual(expected.input, input);
      assert.equal(expected.terminal.status.intent, input.intent);
      assert.equal(expected.terminal.status.version, 2);
      return !blocked;
    });
    const paused = r.holdNext('finalize');
    const finishing = rows.press('Write another text');
    try {
      assert.deepEqual((await paused.reached.promise)?.active?.input, input);
      if (lateHold) {
        blocked = true;
        r.hold({ intent: input.intent, handed_off: true });
      }
    } finally { paused.release.resolve(); await finishing; }
    if (lateHold) {
      assert.match(rows.notice(), /on hold/);
      assert.deepEqual(r.current(textScope)?.active?.input, input);
      assert.equal(rows.find('Review text'), undefined);
    } else {
      assert.equal(rows.input().value, '');
      await rows.type('A deliberately separate next message.');
      await rows.press('Review text');
      assert.equal(r.sent().length, 1);
      r.state('queued');
      await rows.press('Send');
      assert.notEqual(r.sent()[1].intent, input.intent);
      assert.equal(r.sent()[1].text, 'A deliberately separate next message.');
    }
    assert.equal(r.sent().length, lateHold ? 1 : 2);
  }
});

test('a completed snapshot alone cannot release the draft without a trusted finalizer', async () => {
  const r = rig({ guardedRelease: false });
  const rows = await r.open('Rows');
  await rows.type('Submitted fictional words.');
  await rows.press('Review text');
  await rows.press('Send');
  r.state('sent');
  await rows.press('Check status');
  await rows.press('Write another text');
  assert.match(rows.notice(), /confirmed submission.*remain in place/);
  assert.equal(rows.host.querySelector('textarea'), null);
  assert.deepEqual(r.current(textScope)?.active?.input, r.sent()[0]);
  assert.ok(Object.values(r.current(textScope)!.drafts).some((draft) => typeof draft !== 'string' && draft.text === r.sent()[0].text));
  assert.equal(r.sent().length, 1);
});

test('aggregate SMS status stays truthful from unresolved parts through delivery and send callbacks', { timeout: 30_000 }, async (t) => {
  const simulated = await (await smsFixture(t)).start();
  const r = rig();
  r.operation(async (name, input) => (await simulated.door.run(smsOwner, name, input)).answer);
  const rows = await r.open('Rows');
  const segments = ['Fictional first part. ', 'Fictional second part. ', 'Fictional final part.'];
  await rows.type(segments.join(''));
  await rows.press('Review text');
  await rows.press('Send');
  const intent = r.sent()[0].intent!;
  const reserved = await simulated.outbox.reserve(intent, intent, recipient.phone, segments);
  assert.equal(reserved.result, 'ok');
  const job = reserved.value;
  assert.ok(job.parts.length >= 3);
  const ack = await simulated.saveOnPhone(job);
  assert.ok(ack);
  const adopted = await simulated.outbox.adopt(ack, recipient.phone);
  assert.equal(adopted.result, 'ok');
  const pickup = adopted.value;
  assert.equal(await simulated.savePickup(pickup), true);
  assert.equal(await simulated.submit(pickup), true);

  async function observe(states: { send: 'sent' | 'unknown'; delivery: boolean }[], expected: RegExp) {
    const parts = job.parts.map((_, index) => ({ index, ...(states[index] ?? { send: 'unknown', delivery: false }) }));
    await simulated.callback(pickup, { intent, attempt: pickup.attempt, line: pickup.line, phone: pickup.phone, parts });
    await rows.press('Check status');
    assert.match(rows.notice(), expected);
    assert.equal(Boolean(rows.find('Review again')), false);
    assert.equal(r.sent().length, 1);
  }
  await observe([], /uncertain/);
  const deliveryOnly = { send: 'unknown', delivery: true } as const;
  const submitted = { send: 'sent', delivery: false } as const;
  const partial = /reported evidence for some parts.*unconfirmed/;
  await observe([deliveryOnly], partial);
  await observe([deliveryOnly, submitted], partial);
  await observe(job.parts.map((_, index) => index ? submitted : deliveryOnly), /Waiting.*submission/);
  await observe(job.parts.map(() => submitted), /confirmed submission of all parts/);
  assert.equal(simulated.radio.length, 1);
});

test('real simulated operations expire, replace, recover a timely pickup and hand off to the fake radio once', { timeout: 30_000 }, async (t) => {
  const fixture = await smsFixture(t);
  const simulated = await fixture.start();
  const r = rig({ sortFields: true });
  let sendCount = 0;
  const answers: string[] = [];
  let receipt: unknown;
  const landed = deferred<string>();
  const reply = deferred<void>();
  r.operation(async (name, input) => {
    if (name === 'text_send' && ++sendCount === 1) throw new Error('Original transport was interrupted');
    const { answer } = await simulated.door.run(smsOwner, name, input);
    if (name === 'text_send') {
      answers.push(answer.result);
      receipt = answer;
      if (sendCount === 3) {
        landed.resolve(answer.result);
        await reply.promise;
      }
    }
    return answer;
  });
  r.restore(briefScope, '  Use the north gate.\r\nThank you. ');
  let screen = await r.open('Brief text', briefScope);
  await screen.press('Review text');
  await screen.press('Send');
  assert.equal(r.sent()[0].text, '  Use the north gate.\nThank you. ');
  assert.match(screen.notice(), /approval remains unresolved/);
  await screen.press('Check status');
  assert.equal(r.sent().length, 1);
  simulated.setContinuity('null');
  const drafting = await r.open('Rows');
  await drafting.press('Edit draft');
  await screen.press('Review original request');
  assert.equal(r.sent().length, 1);
  const gate = r.holdNext('update');
  const firstRecovery = screen.press('Send same request');
  const newerWords = '  Use the north gate after lunch.\nThank you. ';
  try {
    const decision = await gate.reached.promise;
    assert.deepEqual(decision?.active?.dispatch?.input, r.sent()[0]);
    await drafting.type(newerWords);
    await drafting.press('Close');
    const none = await simulated.door.run(smsOwner, 'text_send_status', { intent: r.sent()[0].intent });
    assert.equal(none.answer.result, 'not_found');
  } finally { gate.release.resolve(); await firstRecovery; }
  assert.deepEqual(r.sent()[1], r.sent()[0]);
  assert.deepEqual(answers, ['unavailable']);
  assert.match(screen.notice(), /approval remains unresolved/);
  simulated.setContinuity('verified');
  await screen.press('Review original request');
  assert.equal(r.sent().length, 2);
  const confirming = screen.press('Send same request');
  const departing = screen;
  try {
    assert.equal(await Promise.race([landed.promise, confirming.then(() => 'no acceptance')]), 'accepted');
    await departing.press('Close');
    assert.equal(departing.host.children.length, 0);
    screen = await r.open('Brief text', briefScope);
    assert.match(screen.notice(), /Queued/);
    assert.equal(r.sent().length, 3);
  } finally {
    reply.resolve();
    await confirming;
  }
  assert.deepEqual(r.sent()[2], r.sent()[0]);
  assert.deepEqual(answers, ['unavailable', 'accepted']);
  assert.match(screen.notice(), /Queued/);
  const delayed = await simulated.door.run(smsOwner, 'text_send', r.sent()[0]);
  assert.deepEqual(delayed.answer, receipt);
  const pending = await simulated.outbox.pending(recipient.phone);
  assert.equal(pending.result, 'ok');
  assert.deepEqual(pending.value.map(({ intent }) => intent), [r.sent()[0].intent]);
  assert.equal(simulated.radio.length, 0);
  await simulated.time('2026-01-02T04:04:00.000Z', 0);
  await screen.press('Check status');
  assert.match(screen.notice(), /Queued/);
  assert.equal(screen.find('Review again'), undefined);
  await simulated.advanceElapsed(15 * 60_000);
  await screen.press('Check status');
  assert.match(screen.notice(), /15-minute pickup window elapsed/);
  const external = { ...r.sent()[0], intent: 'externalleaf', request_id: 'synthetic-external-leaf',
    replaces: r.sent()[0].intent, text: 'An externally approved successor.' };
  assert.equal((await simulated.door.run(smsOwner, 'text_send', external)).answer.result, 'accepted');
  await simulated.advanceElapsed(15 * 60_000);
  await screen.press('Check status');
  assert.match(screen.notice(), /newer approval.*15-minute pickup window elapsed/);
  await screen.press('Edit earlier draft');
  assert.equal(screen.input().value, newerWords);
  await screen.press('Back to status');
  const reenabled = { ...recipient, sender_binding: 'reboundone', revision: 'reboundrevisionone',
    from: '+12025550138', lineName: 'Re-enabled studio' };
  const current = { ...recipient, sender_binding: 'reboundtwo', revision: 'reboundrevisiontwo' };
  await simulated.source('revoked', 'revokedrevision');
  await simulated.source('eligible', reenabled.revision, reenabled.phone, reenabled.sender_binding);
  r.source(async (scope) => eligible(scope, [reenabled]));
  await screen.press('Review again');
  assert.equal(r.sent().length, 3);
  assert.equal(screen.input().value, '');
  assert.match(screen.host.textContent, /Re-enabled studio · \+12025550138/);
  const renewalWords = 'Use the verified original and the newly reviewed words.';
  await screen.type(renewalWords);
  await screen.press('Review text');
  assert.equal(screen.host.querySelector('.sms-composer-words')?.textContent, renewalWords);
  await simulated.source('eligible', current.revision, current.phone, current.sender_binding);
  r.source(async (scope) => eligible(scope, [current]));
  await screen.press('Send');
  assert.equal(r.sent().length, 3);
  assert.equal(screen.input().value, renewalWords);
  assert.match(screen.notice(), /sending choices changed/);
  await screen.press('Review text');
  await screen.press('Send');
  assert.match(screen.notice(), /Queued/);
  const second = r.sent()[3];
  assert.ok(second.intent);
  assert.equal(second.replaces, 'externalleaf');
  assert.equal(second.sender_binding, current.sender_binding);
  const reserved = await simulated.outbox.reserve(second.intent, second.intent, recipient.phone);
  assert.equal(reserved.result, 'ok');
  const ack = await simulated.saveOnPhone(reserved.value);
  assert.ok(ack);
  const first = await simulated.outbox.adopt(ack, recipient.phone);
  assert.equal(first.result, 'ok');
  assert.equal(await simulated.savePickup(first.value), true);
  await simulated.advanceElapsed(15 * 60_000);
  assert.deepEqual(await simulated.outbox.adopt(ack, recipient.phone), first);
  screen.leave();
  screen = await r.open('Rows');
  assert.match(screen.notice(), /picked up/);
  assert.equal(screen.find('Review again'), undefined);
  assert.equal(await simulated.submit(first.value), true);
  assert.equal(await simulated.submit(first.value), false);
  assert.equal(simulated.radio.length, 1);
  assert.equal(simulated.radio[0].parts.join(''), second.text);
  assert.equal(simulated.radio[0].sender_binding, current.sender_binding);
  await simulated.callback(first.value, { intent: first.value.intent, attempt: first.value.attempt, line: first.value.line,
    phone: first.value.phone, parts: [{ index: 0, send: 'sent', delivery: false }] });
  await screen.press('Check status');
  assert.match(screen.notice(), /confirmed submission of all parts/);
  assert.doesNotMatch(screen.notice(), /deliver/i);
  await simulated.callback(first.value, { intent: first.value.intent, attempt: first.value.attempt, line: first.value.line,
    phone: first.value.phone, parts: [{ index: 0, send: 'sent', delivery: true }] });
  await screen.press('Check status');
  assert.match(screen.notice(), /confirmed delivery of all parts/);
  await screen.press('Open original');
  assert.deepEqual(screen.returned, [brief]);
  await screen.press('Write another text');
  assert.equal(screen.input().value, newerWords);
  assert.equal(screen.host.querySelector('select[aria-label="Draft"]'), null);
  assert.equal(r.sent().length, 4);
});

test('an attached PDF is shown exactly, bound into the reviewed approval, and can be removed', async () => {
  const r = rig();
  const screen = await r.open('Rows');
  await screen.type('The plans are attached.');
  const bytes = new TextEncoder().encode('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n');
  const digest = createHash('sha256').update(bytes).digest('hex');
  const chooser = () => screen.host.querySelector('input[type="file"]')!;
  assert.ok(chooser(), 'the editor offers an attach control');
  const pdf = new File([bytes], 'plans.pdf', { type: 'application/pdf' });
  await chooser().fire('change', { target: { files: [pdf] } });
  assert.match(screen.host.textContent, /plans\.pdf · application\/pdf/);

  await chooser().fire('change', { target: { files: [new File([bytes], 'plans.png', { type: 'image/png' })] } });
  assert.match(screen.notice(), /Only a PDF can be attached/);
  await chooser().fire('change', { target: { files: [new File([new Uint8Array(16_385)], 'huge.pdf', { type: 'application/pdf' })] } });
  assert.match(screen.notice(), /16,384 bytes or fewer/);

  await screen.press('Review text');
  assert.match(screen.host.textContent, new RegExp(`plans\\.pdf · application/pdf · ${bytes.length} bytes · ${digest}`));
  const approved = screen.button('Send');
  await approved.fire('click');
  const sent = r.sent()[0];
  assert.ok(sent.attachments);
  const carried = JSON.parse(String(sent.attachments)) as { name: string; mime: string; size: number; digest: string; data: string }[];
  assert.deepEqual(carried.map(({ name, mime, size, digest: saved }) => [name, mime, size, saved]),
    [['plans.pdf', 'application/pdf', bytes.length, digest]]);
  assert.deepEqual(Buffer.from(carried[0].data, 'base64url'), Buffer.from(bytes));

  const r2 = rig();
  const second = await r2.open('Bubbles');
  await second.type('One more?');
  await second.host.querySelector('input[type="file"]')!.fire('change', { target: { files: [pdf] } });
  await second.button('Remove').fire('click');
  assert.equal(second.host.textContent.includes('plans.pdf'), false);
});

test('the chosen PDFs stay with the draft across views, and a removed one is not in the next approval', async () => {
  const r = rig();
  const bytes = new TextEncoder().encode('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n');
  const pdf = new File([bytes], 'retained.pdf', { type: 'application/pdf' });
  const rows = await r.open('Rows');
  await rows.type('Keep this file.');
  await rows.host.querySelector('input[type="file"]')!.fire('change', { target: { files: [pdf] } });
  assert.match(rows.host.textContent, /retained\.pdf/);
  rows.leave();

  // Another view of the same draft recovers the same file from the record.
  const bubbles = await r.open('Bubbles');
  assert.match(bubbles.host.textContent, /retained\.pdf/);
  await bubbles.press('Review text');
  assert.match(bubbles.host.textContent, /retained\.pdf · application\/pdf/);
  await bubbles.press('Edit');
  await bubbles.button('Remove').fire('click');
  assert.equal(bubbles.host.textContent.includes('retained.pdf'), false);
  await bubbles.press('Review text');
  assert.equal(bubbles.host.textContent.includes('retained.pdf'), false);
  await bubbles.press('Send');
  assert.equal(r.sent()[0].attachments, undefined);
});

test('a waiting agent proposal is shown exactly and only the owner decision submits it', async () => {
  const r = rig({ proposals: true });
  const action = 'a'.repeat(36);
  const digest = 'b'.repeat(64);
  const detail = { result: 'action', action, digest, by: 'Fixture preparer', origin: 'conversation',
    line: recipient.line, to: recipient.to, text: 'The prepared words.',
    attachments: [{ name: 'plans.pdf', mime: 'application/pdf', size: 617, digest: 'c'.repeat(64) }] };
  r.waiting([{ action, digest, origin: 'conversation', line: recipient.line, thread: smsExample.thread }], detail);
  const screen = await r.open('Rows');
  assert.match(screen.host.textContent, /Waiting for your approval/);
  assert.match(screen.host.textContent, /Fixture preparer proposes one exact text/);
  assert.ok(screen.host.textContent.includes(`To ${recipient.to} · sending line ID ${recipient.line}`));
  assert.match(screen.host.textContent, /plans\.pdf · application\/pdf · 617 bytes · c{64}/);
  assert.match(screen.host.textContent, /The prepared words\./);
  assert.equal(r.decides().length, 0);
  await screen.press('Approve text');
  assert.equal(r.decides().length, 1);
  assert.equal(r.decides()[0].action, action);
  assert.equal(r.decides()[0].digest, digest);
  assert.equal(r.decides()[0].decision, 'approve');
  assert.equal(typeof r.decides()[0].request_id, 'string');
  assert.equal(screen.host.textContent.includes('Waiting for your approval'), false);
});

test('a queued ordinary text and a named approval can be cancelled while unclaimed', async () => {
  const ordinary = rig();
  const editor = await ordinary.open('Rows');
  await editor.type('Please cancel this.');
  await editor.press('Review text');
  await editor.press('Send');
  const expectedApproved = new Date('2026-01-02T03:04:00.000Z').toLocaleString();
  assert.ok(editor.host.textContent.includes(expectedApproved));
  assert.ok(editor.find('Cancel text'));
  await editor.press('Cancel text');
  assert.match(editor.notice(), /cancelled/);
  assert.equal(editor.find('Cancel text'), undefined);

  const named = rig({ proposals: true });
  const action = 'a'.repeat(36);
  const digest = 'b'.repeat(64);
  const intent = 'namedqueuedintent';
  named.waiting([{ action, digest, origin: 'conversation', line: recipient.line, thread: smsExample.thread }], {
    result: 'action', action, digest, by: 'Fixture preparer', origin: 'conversation',
    line: recipient.line, to: recipient.to, text: 'The prepared words.',
  });
  named.decideAnswer({ result: 'accepted', description: 'The owner approved this exact text and it was queued.',
    status: { intent, state: 'queued' } });
  const screen = await named.open('Rows');
  await screen.press('Approve text');
  assert.match(screen.host.textContent, /Queued/);
  assert.ok(screen.host.textContent.includes(expectedApproved), 'named approval formats Approved time identically');
  assert.equal(screen.host.textContent.includes('2026-01-02T03:04:00.000Z'), false, 'raw ISO string is not mixed with local time');
  assert.ok(screen.find('Cancel text'));
  await screen.press('Cancel text');
  assert.match(screen.notice(), /cancelled/);
  named.state('sending');
  const claimed = rig();
  const claimedScreen = await claimed.open('Rows');
  await claimedScreen.type('Already claimed.');
  await claimedScreen.press('Review text');
  await claimedScreen.press('Send');
  claimed.state('sending');
  await claimedScreen.press('Check status');
  assert.equal(claimedScreen.find('Cancel text'), undefined);
  assert.match(claimedScreen.notice(), /picked up/);

  // PDF-only send without words is also admitted by the composer.
  const pdfOnly = rig();
  const pdfScreen = await pdfOnly.open('Rows');
  const bytes = new TextEncoder().encode('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n');
  const pdf = new File([bytes], 'only.pdf', { type: 'application/pdf' });
  await pdfScreen.host.querySelector('input[type="file"]')!.fire('change', { target: { files: [pdf] } });
  await pdfScreen.press('Review text');
  await pdfScreen.press('Send');
  assert.equal(pdfOnly.sent().length, 1);
  assert.equal(pdfOnly.sent()[0].text, '');
  assert.ok(pdfOnly.sent()[0].attachments);
});

test('starting a new message clears the sent draft attachments and preserves other drafts', async () => {
  const r = rig();
  r.source(async (scope) => eligible(scope, [recipient]));
  const firstBytes = new TextEncoder().encode('%PDF-1.4\nfirst\n%%EOF\n');
  const threadBytes = new TextEncoder().encode('%PDF-1.4\nthread\n%%EOF\n');
  const otherThread = { key: 'another verified conversation', origin: conversation, sourceLine: recipient.line };
  const elsewhere = await r.open('Bubbles', otherThread);
  await elsewhere.type('Other thread draft.');
  await elsewhere.host.querySelector('input[type="file"]')!.fire('change', {
    target: { files: [new File([threadBytes], 'thread.pdf', { type: 'application/pdf' })] },
  });
  assert.match(elsewhere.host.textContent, /thread\.pdf/);
  elsewhere.leave();

  const screen = await r.open('Rows');
  await screen.type('First attached text.');
  await screen.host.querySelector('input[type="file"]')!.fire('change', {
    target: { files: [new File([firstBytes], 'first.pdf', { type: 'application/pdf' })] },
  });
  assert.match(screen.host.textContent, /first\.pdf/);
  assert.match(screen.host.textContent, /Quinn Moss · \+12025550101/);
  await screen.press('Review text');
  await screen.press('Send');
  r.state('sent');
  await screen.press('Check status');
  await screen.press('Write another text');

  assert.equal(screen.input().value, '');
  assert.equal(screen.host.textContent.includes('first.pdf'), false);
  const attachments = (r.current(textScope) as unknown as {
    attachments?: Record<string, unknown[]>;
  }).attachments ?? {};
  const consumedSlot = JSON.stringify([recipient.party, recipient.to, recipient.line]);
  assert.equal(attachments[consumedSlot], undefined);

  screen.leave();
  const reopenedThread = await r.open('Bubbles', otherThread);
  assert.equal(reopenedThread.input().value, 'Other thread draft.');
  assert.match(reopenedThread.host.textContent, /thread\.pdf/);
});

test('a conversation proposal follows its exact line while an independent call line still matches', async () => {
  const r = rig({ proposals: true });
  r.source(async (scope) => eligible(scope, [recipient]));
  const other = {
    action: 'b'.repeat(36), digest: 'b'.repeat(64), origin: 'conversation', line: secondLine.line,
    thread: smsExample.thread, to: recipient.to, by: 'Fixture agent',
  };
  const mine = {
    action: 'a'.repeat(36), digest: 'a'.repeat(64), origin: 'conversation', line: recipient.line,
    thread: smsExample.thread, to: recipient.to, by: 'Fixture agent',
  };
  r.waiting([other, mine], (input) => input.action === mine.action
    ? { result: 'action', action: mine.action, digest: mine.digest, by: mine.by, origin: mine.origin,
      line: mine.line, to: mine.to, text: 'Mine on line one.' }
    : { result: 'action', action: other.action, digest: other.digest, by: other.by, origin: other.origin,
      line: other.line, to: other.to, text: 'Other on line two.' });
  const screen = await r.open('Rows');
  assert.deepEqual(r.operations().filter((one) => one.operation === 'text_action_get').map((one) => one.input.action),
    [mine.action]);
  assert.match(screen.host.textContent, /Mine on line one\./);
  assert.match(screen.host.textContent, new RegExp(`sending line ID ${recipient.line}`));
  assert.equal(screen.host.textContent.includes('Other on line two.'), false);
  screen.leave();

  // A call proposal can still carry an independently selected outgoing line.
  const r2 = rig({ proposals: true });
  r2.source(async (scope) => eligible(scope, [secondLine]));
  const callProposal = {
    action: 'c'.repeat(36), digest: 'c'.repeat(64), origin: 'call', call: callOrigin.call,
    line: secondLine.line, to: recipient.to, by: 'Fixture agent',
  };
  r2.waiting([callProposal], {
    result: 'action', action: callProposal.action, digest: callProposal.digest, by: callProposal.by,
    origin: 'call', line: secondLine.line, to: recipient.to, text: 'Call proposal on field line.',
  });
  const callScreen = await r2.open('Brief call', callScope);
  assert.deepEqual(r2.operations().filter((one) => one.operation === 'text_action_get').map((one) => one.input.action),
    [callProposal.action]);
  assert.match(callScreen.host.textContent, /Call proposal on field line\./);
  assert.match(callScreen.host.textContent, new RegExp(`sending line ID ${secondLine.line}`));
});

const pdfFile = (name: string, marker: string) =>
  new File([new TextEncoder().encode(`%PDF-1.4\n${marker}\n%%EOF\n`)], name, { type: 'application/pdf' });

test('an attachment change in another tab prevents stale confirmation and sends the current files', async () => {
  const r = rig();
  r.source(async (scope) => eligible(scope, [recipient]));
  const first = await r.open('Rows');
  await first.type('Keep both files.');
  await first.host.querySelector('input[type="file"]')!.fire('change', { target: { files: [pdfFile('first.pdf', 'first')] } });
  assert.match(first.host.textContent, /first\.pdf/);
  await first.press('Review text');
  assert.match(first.host.textContent, /first\.pdf · application\/pdf/);

  const second = await r.open('Bubbles');
  assert.equal(second.input().value, 'Keep both files.');
  await second.host.querySelector('input[type="file"]')!.fire('change', { target: { files: [pdfFile('second.pdf', 'second')] } });
  assert.match(second.host.textContent, /second\.pdf/);
  second.leave();

  // The first tab's review no longer matches the stored draft identity.
  await first.press('Send');
  assert.equal(r.sent().length, 0);
  assert.match(first.notice(), /changed/i);
  assert.match(first.host.textContent, /first\.pdf/);
  assert.match(first.host.textContent, /second\.pdf/);

  await first.press('Review text');
  await first.press('Send');
  assert.equal(r.sent().length, 1);
  assert.deepEqual(JSON.parse(String(r.sent()[0].attachments)).map((file: { name: string }) => file.name), ['first.pdf', 'second.pdf']);
});

test('starting a new message preserves attachments changed after the approval', async () => {
  const r = rig();
  r.source(async (scope) => eligible(scope, [recipient]));
  const screen = await r.open('Rows');
  await screen.type('The first approval.');
  await screen.host.querySelector('input[type="file"]')!.fire('change', { target: { files: [pdfFile('first.pdf', 'first')] } });
  await screen.press('Review text');
  await screen.press('Send');
  assert.equal(r.sent().length, 1);
  const newerFile = {
    name: 'newer.pdf', mime: 'application/pdf', size: 20, digest: 'd'.repeat(64), data: 'JVBERi0=',
  };
  r.files(textScope, recipient, [newerFile]);
  r.state('sent');
  await screen.press('Check status');
  await screen.press('Write another text');
  const record = r.current(textScope) as unknown as { attachments?: Record<string, unknown[]> };
  const slot = JSON.stringify([recipient.party, recipient.to, recipient.line]);
  assert.deepEqual(record.attachments?.[slot], [newerFile]);
  assert.match(screen.host.textContent, /newer\.pdf/);
  assert.equal(screen.input().value, 'The first approval.');
});

test('a PDF-only approval reviews and expires into a fresh confirmation with replacement files', async () => {
  const r = rig();
  r.source(async (scope) => eligible(scope, [recipient]));
  const screen = await r.open('Rows');
  await screen.host.querySelector('input[type="file"]')!.fire('change', { target: { files: [pdfFile('only.pdf', 'only')] } });
  assert.match(screen.host.textContent, /only\.pdf/);
  await screen.press('Review text');
  assert.match(screen.host.textContent, /only\.pdf · application\/pdf/);
  await screen.press('Send');
  assert.equal(r.sent().length, 1);
  assert.equal(r.sent()[0].text, '');
  assert.deepEqual(JSON.parse(String(r.sent()[0].attachments)).map((file: { name: string }) => file.name), ['only.pdf']);

  r.state('expired');
  await screen.press('Check status');
  await screen.press('Review again');
  assert.match(screen.host.textContent, /only\.pdf/);
  await screen.button('Remove').fire('click');
  await screen.host.querySelector('input[type="file"]')!.fire('change', { target: { files: [pdfFile('replacement.pdf', 'replacement')] } });
  assert.match(screen.host.textContent, /replacement\.pdf/);
  assert.equal(screen.host.textContent.includes('only.pdf'), false);
  await screen.press('Review text');
  assert.match(screen.host.textContent, /replacement\.pdf · application\/pdf/);
  await screen.press('Send');
  assert.equal(r.sent().length, 2);
  assert.equal(r.sent()[1].text, '');
  assert.deepEqual(JSON.parse(String(r.sent()[1].attachments)).map((file: { name: string }) => file.name), ['replacement.pdf']);
  assert.notEqual(r.sent()[0].request_id, r.sent()[1].request_id);
});
