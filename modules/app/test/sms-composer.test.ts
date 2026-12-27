import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PageNode } from './helpers/stand-in-page.ts';

const key = 'source-key';
const notFound = { result: 'not_found' };
const statusOf = (intent: string, state = 'queued', can_cancel = state === 'queued') =>
  ({ key, intent, attempt: 'attempt-' + intent, result: 'found', state, can_cancel });

const { mountSmsComposer } = await import(new URL('../public/sms-composer.js', import.meta.url).href);

test('review freezes an exact saved version and disposal clears a delayed approval', async () => {
  const document = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { createElement: (tag: string) => new PageNode(tag) } });
  try {
    const section = new PageNode('div');
    const calls: { operation: string; input: Record<string, unknown> }[] = [];
    const started = Promise.withResolvers<void>();
    const approved = Promise.withResolvers<object>();
    const mounted = mountSmsComposer(section, {
      source: { origin: 'conversation', thread: 't', source_line: 'source' },
      preview: { key, choices: [{ line: 'line', phone: 'phone', lineName: 'Fictional line',
        sender_binding: 'binding', revision: 'source-version', to: '+13605550131' }] },
      draft: notFound, isCurrent: () => true, onClose: () => {}, openOriginal: () => {},
      async call(operation: string, input: Record<string, unknown>) {
        calls.push({ operation, input });
        if (operation === 'text_draft_save') return { result: 'saved', id: 'draft', version: 1, digest: 'exact' };
        started.resolve();
        return approved.promise;
      },
    });
    await mounted.ready;
    const byLabel = (label: string) => section.querySelectorAll('button').find((button) => button.textContent === label)!;
    const select = section.querySelector('select')!;
    select.value = '0';
    await select.fire('change');
    const text = section.querySelector('textarea')!;
    text.value = 'First draft';
    await text.fire('input');
    await byLabel('Review text').fire('click');
    assert.deepEqual(calls.map((call) => call.operation), ['text_draft_save']);
    assert.ok(section.querySelectorAll('p').some((paragraph) => paragraph.textContent.includes('First draft')));
    text.value = 'Exact approved draft';
    await text.fire('input');
    assert.equal(byLabel('Confirm and queue').hidden, true);
    await byLabel('Review text').fire('click');
    const confirm = byLabel('Confirm and queue').fire('click');
    await started.promise;
    assert.deepEqual(Object.keys(calls.at(-1)!.input).sort(), ['confirm', 'digest', 'id', 'request_id', 'version']);
    assert.equal(calls.at(-2)!.input.text, 'Exact approved draft');
    mounted.destroy();
    approved.resolve({ result: 'accepted', intent: 'draft', attempt: 'attempt', description: 'queued' });
    await confirm;
    assert.equal(text.value, '');
    assert.equal(section.textContent, '');
  } finally {
    if (document) Object.defineProperty(globalThis, 'document', document);
    else Reflect.deleteProperty(globalThis, 'document');
  }
});

test('approving a proposal keeps the open personal draft and its reviewed version', async () => {
  const prior = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { createElement: (tag: string) => new PageNode(tag) } });
  try {
    const section = new PageNode('div');
    const requests: { operation: string; input: Record<string, unknown> }[] = [];
    const mounted = mountSmsComposer(section, {
      source: { origin: 'conversation', thread: 'sample', source_line: 'line' },
      preview: { key, choices: [{ line: 'line', phone: 'phone', lineName: 'Fictional line', to: '+13605550131' }] },
      draft: notFound, isCurrent: () => true, onClose: () => {}, openOriginal: () => {},
      async call(operation: string, input: Record<string, unknown>) {
        requests.push({ operation, input });
        switch (operation) {
          case 'text_draft_save': return { result: 'saved', id: 'personal', version: requests.filter((r) => r.operation === operation).length, digest: 'personal-digest' };
          case 'text_action_list': return { result: 'listed', actions: [{ action: 'proposal', made_by_name: 'Bob' }] };
          case 'text_action_get': return { result: 'action', action: { key, id: 'proposal', version: 1, digest: 'proposal-digest',
            text: 'Proposed words', to: '+13605550131', line: 'line' } };
          case 'text_action_decide': return { result: 'approved', description: 'Proposal queued.', intent: 'proposal', attempt: 'first' };
          case 'text_send_status': return statusOf('proposal');
          case 'text_draft_get': return { ...notFound, blocker: { intent: 'proposal' } };
          default: throw new Error(operation);
        }
      },
    });
    await mounted.ready;
    const button = (label: string) => section.querySelectorAll('button').find((item) => item.textContent === label)!;
    const words = section.querySelector('textarea')!;
    words.value = 'Personal words';
    await words.fire('input');
    await button('Review text').fire('click');
    await button('Review proposed texts').fire('click');
    await button('Review text from Bob').fire('click');
    const namedLine = section.querySelectorAll('p').some((p) => p.textContent === 'From Fictional line to +13605550131: Proposed words');
    await button('Approve and queue').fire('click');
    assert.equal(words.value, 'Personal words');
    assert.equal(button('Confirm and queue').hidden, false);
    assert.equal(namedLine, true);
    assert.equal((button('Confirm and queue') as PageNode & { disabled: boolean }).disabled, true);
    await button('Check send status').fire('click');
    assert.deepEqual(requests.at(-1), { operation: 'text_draft_get', input: { key } });
    words.value = 'An unsaved addition';
    await words.fire('input');
    await button('Save draft').fire('click');
    assert.deepEqual(
      { id: requests.at(-1)?.input.id, version: requests.at(-1)?.input.version, text: requests.at(-1)?.input.text },
      { id: 'personal', version: 1, text: 'An unsaved addition' },
    );
  } finally {
    if (prior) Object.defineProperty(globalThis, 'document', prior);
    else Reflect.deleteProperty(globalThis, 'document');
  }
});

test('an approval that lands while typing keeps the new words for a fresh draft', async () => {
  const prior = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { createElement: (tag: string) => new PageNode(tag) } });
  try {
    const section = new PageNode('div');
    const calls: { operation: string; input: Record<string, unknown> }[] = [];
    const started = Promise.withResolvers<void>();
    const accepted = Promise.withResolvers<object>();
    const mounted = mountSmsComposer(section, {
      source: { origin: 'conversation', thread: 'sample', source_line: 'line' },
      preview: { key, choices: [{ line: 'line', phone: 'phone', lineName: 'Fictional line', to: '+13605550131' }] },
      draft: notFound, isCurrent: () => true, onClose: () => {}, openOriginal: () => {},
      async call(operation: string, input: Record<string, unknown>) {
        calls.push({ operation, input });
        switch (operation) {
          case 'text_draft_save':
            if (calls.length === 1) return { result: 'saved', id: 'consumed', version: 3, digest: 'reviewed-digest' };
            if ('id' in input || 'version' in input) return { result: 'changed_since', description: 'The original draft was approved.' };
            return { result: 'saved', id: 'fresh', version: 1, digest: 'fresh-digest', description: 'New draft saved.' };
          case 'text_send': started.resolve(); return accepted.promise;
          case 'text_send_status': return statusOf('consumed');
          case 'text_draft_get': return { ...notFound, blocker: { intent: 'consumed' } };
          default: throw new Error(operation);
        }
      },
    });
    await mounted.ready;
    const button = (label: string) => section.querySelectorAll('button').find((item) => item.textContent === label)!;
    const status = () => section.querySelector('.sms-composer-status')!.textContent;
    const words = section.querySelector('textarea')!;
    words.value = 'Reviewed words';
    await words.fire('input');
    await button('Review text').fire('click');
    const confirm = button('Confirm and queue').fire('click');
    await started.promise;
    assert.deepEqual({ ...calls.at(-1)!.input, request_id: undefined },
      { id: 'consumed', version: 3, digest: 'reviewed-digest', confirm: true, request_id: undefined });
    words.value = 'Newer unsaved words';
    await words.fire('input');
    accepted.resolve({ result: 'accepted', description: 'The reviewed text is queued.', intent: 'consumed', attempt: 'first' });
    await confirm;
    assert.equal(words.value, 'Newer unsaved words');
    assert.equal(status(), 'The text is queued. The phone has not sent it yet.');
    assert.equal(button('Confirm and queue').hidden, true);
    assert.equal(button('Check send status').hidden, false);
    await button('Check send status').fire('click');
    assert.deepEqual(calls.at(-1), { operation: 'text_draft_get', input: { key } });
    await button('Save draft').fire('click');
    assert.equal(calls.at(-1)!.input.text, 'Newer unsaved words');
    assert.ok(!('id' in calls.at(-1)!.input) && !('version' in calls.at(-1)!.input));
    assert.equal(status(), 'The text is queued. The phone has not sent it yet.');
  } finally {
    if (prior) Object.defineProperty(globalThis, 'document', prior);
    else Reflect.deleteProperty(globalThis, 'document');
  }
});

test('a refused submit and lost cancel responses retain the verified blocker and preserve the second draft', async () => {
  const prior = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { createElement: (tag: string) => new PageNode(tag) } });
  try {
    const section = new PageNode('div');
    let blocker: string | undefined;
    let own: string | undefined;
    let attempt = 0;
    let statusMissing = false;
    let commit = false;
    const lookups: unknown[] = [];
    const mounted = mountSmsComposer(section, {
      source: { origin: 'conversation', thread: 'sample', source_line: 'line' },
      preview: { key, choices: [{ line: 'line', phone: 'phone', lineName: 'Fictional line', to: '+13605550131' }] },
      draft: notFound, isCurrent: () => true, onClose: () => {}, openOriginal: () => {},
      async call(operation: string, input: Record<string, unknown>) {
        switch (operation) {
          case 'text_draft_get': return { ...notFound, blocker: blocker && { intent: blocker }, latest: own && { intent: own } };
          case 'text_draft_save': return { result: 'saved', id: 'B', version: ++attempt, digest: 'reviewed-B' };
          case 'text_send':
            if (commit) blocker = own = 'B';
            else {
              blocker = own = 'A';
              return { result: 'unresolved', description: 'A text is still unresolved.' };
            }
            throw new Error('Lost submit response after commit');
          case 'text_send_cancel':
            if (commit) blocker = undefined;
            statusMissing = commit;
            throw new Error('Lost cancel response');
          case 'text_send_status':
            lookups.push(input.intent);
            if (statusMissing) return { result: 'unavailable' };
            if (input.intent === blocker) return statusOf(String(input.intent));
            if (input.intent === own) return statusOf(String(input.intent), 'cancelled');
            return notFound;
          default: throw new Error(operation);
        }
      },
    });
    await mounted.ready;
    const button = (label: string) => section.querySelectorAll('button').find((item) => item.textContent === label)! as PageNode & { disabled: boolean };
    const words = section.querySelector('textarea')!;
    const enter = async (text: string) => {
      words.value = text;
      await words.fire('input');
      await button('Review text').fire('click');
    };
    await enter('Original B');
    await button('Confirm and queue').fire('click');
    assert.deepEqual(lookups, ['B', 'A']);
    assert.equal(words.value, 'Original B');
    assert.equal(button('Cancel queued text').hidden, false);
    assert.equal(button('Confirm and queue').disabled, true);
    assert.match(section.textContent, /Resolve the previous text before sending another\./);

    await enter('Edited B');
    await button('Cancel queued text').fire('click'); // reply lost before commit
    assert.equal(button('Cancel queued text').hidden, false);
    assert.equal(words.value, 'Edited B');
    commit = true;
    await button('Cancel queued text').fire('click'); // commit landed but its reply and first proof were lost
    assert.equal(button('Cancel queued text').hidden, false);
    assert.equal(button('Confirm and queue').disabled, true);
    assert.equal(words.value, 'Edited B');
    statusMissing = false;
    await button('Check send status').fire('click');
    assert.equal(button('Cancel queued text').hidden, true);
    assert.equal(button('Confirm and queue').disabled, false);

    await button('Confirm and queue').fire('click'); // B committed before losing its reply
    assert.equal(lookups.at(-1), 'B');
    assert.equal(words.value, '');
    assert.equal(button('Cancel queued text').hidden, false);
    assert.match(section.textContent, /queued.*phone has not sent/);
  } finally {
    if (prior) Object.defineProperty(globalThis, 'document', prior);
    else Reflect.deleteProperty(globalThis, 'document');
  }
});

for (const scenario of ['refused', 'dropped personal', 'dropped proposal', 'hung', 'commit first']) {
  test(`fix02: Check reconciles a ${scenario} approval and never resubmits it`, async (t) => {
    const prior = Object.getOwnPropertyDescriptor(globalThis, 'document');
    Object.defineProperty(globalThis, 'document', { configurable: true, value: { createElement: (tag: string) => new PageNode(tag) } });
    t.after(() => {
      if (prior) Object.defineProperty(globalThis, 'document', prior);
      else Reflect.deleteProperty(globalThis, 'document');
    });
    const section = new PageNode('div');
    const started = Promise.withResolvers<void>();
    const transport = Promise.withResolvers<{ result: string }>();
    t.after(() => transport.resolve({ result: 'unavailable' }));
    const trace: { operation: string; input: Record<string, unknown> }[] = [];
    const proposal = scenario === 'dropped proposal';
    const approval = proposal ? 'text_action_decide' : 'text_send';
    let blocker = '';
    let approved = false;
    let submissions = 0;
    const composer = mountSmsComposer(section, {
      source: { origin: 'conversation', thread: 'sample', source_line: 'line' },
      preview: { key, choices: [{ line: 'line', phone: 'phone', lineName: 'Fictional line', to: '+13605550131' }] },
      draft: notFound, isCurrent: () => true, onClose: () => {}, openOriginal: () => {},
      async call(operation: string, input: Record<string, unknown>) {
        trace.push({ operation, input });
        switch (operation) {
          case 'text_draft_save': return { result: 'saved', id: 'B', version: 2, digest: 'B-exact' };
          case 'text_action_list': return { result: 'listed', actions: [{ action: 'B', made_by_name: 'Bob' }] };
          case 'text_action_get': return { result: 'action', action: { key, id: 'B', version: 2, digest: 'B-exact',
            text: 'Proposed B', to: '+13605550131', line: 'line' } };
          case 'text_send':
          case 'text_action_decide':
            assert.equal(operation, approval);
            submissions += 1;
            started.resolve();
            if (submissions > 1) {
              approved = true;
              return { result: proposal ? 'approved' : 'accepted', intent: 'B', attempt: 'attempt-B' };
            }
            if (scenario === 'refused') blocker = 'queued';
            if (scenario === 'hung') return transport.promise;
            throw new Error('The approval reply was lost.');
          case 'text_send_status':
            if (input.intent === 'A' && blocker) return statusOf('A', blocker);
            return input.intent === 'B' && approved ? statusOf('B') : notFound;
          case 'text_draft_get':
            return { ...notFound, blocker: approved ? { intent: 'B' } : blocker === 'queued' ? { intent: 'A' } : undefined };
          case 'text_send_resolve':
            if (scenario === 'refused') return { result: 'resolved', key, intent: 'B', outcome: 'unresolved' };
            if (scenario === 'commit first') {
              approved = true;
              return { result: 'resolved', key, intent: 'B', outcome: 'accepted', attempt: 'attempt-B' };
            }
            return { result: 'retired', key, intent: 'B' };
          default: throw new Error(operation);
        }
      },
    });
    t.after(() => composer.destroy());
    await composer.ready;
    const button = (label: string) => section.querySelectorAll('button').find((item) => item.textContent === label)! as PageNode & { disabled: boolean };
    const label = proposal ? 'Approve and queue' : 'Confirm and queue';
    const words = section.querySelector('textarea')!;
    words.value = 'Original B';
    await words.fire('input');
    await button('Review text').fire('click');
    if (proposal) {
      await button('Review proposed texts').fire('click');
      await button('Review text from Bob').fire('click');
    }
    const sending = button(label).fire('click');
    await started.promise;
    if (scenario !== 'hung') await sending;
    assert.equal(button(label).disabled, true);
    if (scenario === 'refused') {
      assert.equal(button('Cancel queued text').hidden, false);
      blocker = 'cancelled';
    }
    words.value = 'Newer B words';
    await words.fire('input');
    assert.equal(trace.some(({ operation }) => operation === 'text_send_resolve'), false);
    if (scenario === 'hung') assert.equal(button('Check send status').disabled, false);
    await button('Check send status').fire('click');
    const original = trace.find(({ operation }) => operation === approval)!;
    const recovery = trace.filter(({ operation }) => operation === 'text_send_resolve');
    assert.deepEqual(recovery, [{ operation: 'text_send_resolve',
      input: { approval, approval_id: original.input.request_id, intent: 'B', key, version: 2, digest: 'B-exact' } }]);
    assert.equal(words.value, 'Newer B words');
    assert.equal(submissions, 1);
    if (scenario === 'commit first') {
      assert.match(section.textContent, /The text is queued/);
      assert.equal(button('Cancel queued text').hidden, false);
      assert.equal(button(label).disabled, true);
    } else {
      assert.equal(button('Cancel queued text').hidden, true);
      assert.doesNotMatch(section.textContent, /Resolve the previous text/);
      await button('Review text').fire('click');
      assert.equal(button(label).disabled, false);
      await button(label).fire('click');
      assert.equal(submissions, 2);
      assert.notEqual(trace.filter(({ operation }) => operation === approval)[1]!.input.request_id, original.input.request_id);
    }
    if (scenario === 'hung') {
      transport.resolve({ result: 'accepted' });
      await sending;
      assert.equal(submissions, 2);
    }
  });
}

for (const first of ['text_send', 'text_action_decide']) {
  test(`fix01: ${first} stays fenced while both reconciliation reads miss the paused handler`, async (t) => {
    const prior = Object.getOwnPropertyDescriptor(globalThis, 'document');
    Object.defineProperty(globalThis, 'document', { configurable: true, value: { createElement: (tag: string) => new PageNode(tag) } });
    t.after(() => {
      if (prior) Object.defineProperty(globalThis, 'document', prior);
      else Reflect.deleteProperty(globalThis, 'document');
    });
    const section = new PageNode('div');
    const trace: { operation: string; input: Record<string, unknown> }[] = [];
    const release = Promise.withResolvers<void>();
    const intent = first === 'text_send' ? 'reviewed' : 'proposal';
    let originalSettled = false;
    let aState = '';
    let version = 0;
    const composer = mountSmsComposer(section, {
      source: { origin: 'conversation', thread: 'sample', source_line: 'line' },
      preview: { key, choices: [{ line: 'line', phone: 'phone', lineName: 'Fictional line', to: '+13605550131' }] },
      draft: notFound, isCurrent: () => true, onClose: () => {}, openOriginal: () => {},
      async call(operation: string, input: Record<string, unknown>) {
        trace.push({ operation, input });
        switch (operation) {
          case 'text_draft_save':
            return { result: 'saved', id: ++version === 1 ? 'reviewed' : 'new-edit', version, digest: 'exact' };
          case 'text_action_list':
            return { result: 'listed', actions: [
              { action: 'proposal', made_by_name: 'Bob' }, { action: 'another-proposal', made_by_name: 'Taylor' },
            ] };
          case 'text_action_get':
            return { result: 'action', action: { key, id: input.action, version: 1, digest: 'proposal-digest',
              text: 'Proposed words', to: '+13605550131', line: 'line' } };
          case 'text_send':
          case 'text_action_decide':
            assert.equal(operation, first);
            void release.promise.then(() => { originalSettled = true; });
            return { result: 'unavailable', description: 'The reply was lost.' };
          case 'text_send_status':
            if (input.intent === 'A' && aState) return statusOf('A', aState);
            return originalSettled && input.intent === intent ? statusOf(intent, 'sent') : notFound;
          case 'text_send_resolve':
            return originalSettled
              ? { result: 'resolved', key, intent, outcome: first === 'text_send' ? 'accepted' : 'approved',
                attempt: 'attempt-' + intent }
              : { result: 'unavailable' };
          case 'text_draft_get':
            return { ...notFound, blocker: aState === 'queued' ? { intent: 'A' } : undefined };
          case 'text_send_cancel':
            assert.equal(input.intent, 'A');
            aState = 'cancelled';
            return { result: 'cancelled' };
          default: throw new Error(operation);
        }
      },
    });
    t.after(() => composer.destroy());
    await composer.ready;
    const button = (label: string) => section.querySelectorAll('button').find((item) => item.textContent === label)! as PageNode & { disabled: boolean };
    const click = (label: string) => button(label).fire('click');
    const words = section.querySelector('textarea')!;
    const review = async (text: string) => {
      words.value = text;
      await words.fire('input');
      await click('Review text');
    };
    await review('Originally reviewed words');
    await click('Review proposed texts');
    await click('Review text from Bob');
    await click(first === 'text_send' ? 'Confirm and queue' : 'Approve and queue');
    assert.deepEqual(trace.slice(-3).map(({ operation, input }) => [operation, input.intent ?? input.key ?? null]),
      [[first, null], ['text_send_status', intent], ['text_draft_get', key]]);
    assert.equal(originalSettled, false);

    await review('New unsent B words');
    await click('Review proposed texts');
    await click('Review text from Taylor');
    assert.deepEqual([button('Confirm and queue').disabled, button('Approve and queue').disabled], [true, true]);
    await click('Confirm and queue');
    await click('Approve and queue');
    assert.equal(trace.filter(({ operation }) => operation === 'text_send' || operation === 'text_action_decide').length, 1);

    aState = 'queued';
    await click('Check send status');
    assert.equal(button('Cancel queued text').hidden, false);
    assert.equal(button('Cancel queued text').disabled, false);
    assert.match(section.textContent, /Resolve the previous text before sending another\./);
    await click('Cancel queued text');
    assert.equal(aState, 'cancelled');
    assert.equal(words.value, 'New unsent B words');
    assert.deepEqual([button('Confirm and queue').disabled, button('Approve and queue').disabled], [true, true]);

    release.resolve();
    await release.promise;
    await click('Check send status');
    assert.equal(words.value, 'New unsent B words');
    assert.deepEqual([button('Confirm and queue').disabled, button('Approve and queue').disabled], [false, false]);
    assert.match(section.textContent, /The phone reported that the text was sent\./);
    assert.equal(trace.filter(({ operation }) => operation === 'text_send' || operation === 'text_action_decide').length, 1);
  });
}

test('fix01: closing a composer during Cancel leaves no unsaved words in the shared pending map', async (t) => {
  const prior = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { createElement: (tag: string) => new PageNode(tag) } });
  t.after(() => {
    if (prior) Object.defineProperty(globalThis, 'document', prior);
    else Reflect.deleteProperty(globalThis, 'document');
  });
  const section = new PageNode('div');
  const unresolved = new Map<string, unknown>();
  const cancelStarted = Promise.withResolvers<void>();
  const cancelReply = Promise.withResolvers<{ result: string }>();
  t.after(() => cancelReply.resolve({ result: 'cancelled' }));
  let state = 'queued';
  const open = () => mountSmsComposer(section, {
    source: { origin: 'conversation', thread: 'sample', source_line: 'line' },
    preview: { key, choices: [{ line: 'line', phone: 'phone', lineName: 'Fictional line', to: '+13605550131' }] },
    draft: { ...notFound, latest: { intent: 'A' } }, unresolved,
    isCurrent: () => true, onClose: () => {}, openOriginal: () => {},
    async call(operation: string) {
      if (operation === 'text_send_status') return statusOf('A', state);
      if (operation === 'text_draft_get') return { ...notFound, latest: { intent: 'A' } };
      if (operation === 'text_send_cancel') {
        cancelStarted.resolve();
        const answer = await cancelReply.promise;
        state = 'cancelled';
        return answer;
      }
      throw new Error(operation);
    },
  });
  const mounted = open();
  await mounted.ready;
  const click = (label: string) => section.querySelectorAll('button').find((item) => item.textContent === label)!.fire('click');
  const words = section.querySelector('textarea')!;
  const secret = 'UNSAVED B ONLY IN THE EDITOR';
  words.value = secret;
  await words.fire('input');
  const cancelling = click('Cancel queued text');
  await cancelStarted.promise;
  await click('Close');
  assert.equal(words.value, '');
  assert.equal(section.textContent, '');
  assert.equal(unresolved.size, 1);
  assert.doesNotMatch(JSON.stringify([...unresolved]), new RegExp(secret));

  const reopened = open();
  assert.equal(section.querySelector('textarea')!.value, '');
  cancelReply.resolve({ result: 'cancelled' });
  await Promise.all([cancelling, reopened.ready]);
  assert.equal(section.querySelector('textarea')!.value, '');
  assert.match(section.textContent, /The queued text was cancelled\./);
  assert.equal(unresolved.size, 0);
  reopened.destroy();
});

for (const committed of [true, false]) {
  test(`item1085: Check stays usable when Cancel hangs ${committed ? 'after server commit' : 'after drop before commit'}`, async (t) => {
    const prior = Object.getOwnPropertyDescriptor(globalThis, 'document');
    Object.defineProperty(globalThis, 'document', { configurable: true, value: { createElement: (tag: string) => new PageNode(tag) } });
    t.after(() => {
      if (prior) Object.defineProperty(globalThis, 'document', prior);
      else Reflect.deleteProperty(globalThis, 'document');
    });
    const section = new PageNode('div');
    const unresolved = new Map<string, unknown>();
    const cancelStarted = Promise.withResolvers<void>();
    const hungCancel = Promise.withResolvers<{ result: string; intent?: string }>();
    t.after(() => hungCancel.resolve({ result: 'unavailable' }));
    const trace: { operation: string; input: Record<string, unknown> }[] = [];
    const unexpected: string[] = [];
    const countOf = (op: string) => trace.filter(({ operation }) => operation === op).length;
    let aState = 'queued';
    let cancelCalls = 0;
    const composer = mountSmsComposer(section, {
      source: { origin: 'conversation', thread: 'sample', source_line: 'line' },
      preview: { key, choices: [{ line: 'line', phone: 'phone', lineName: 'Fictional line', to: '+13605550131' }] },
      draft: { ...notFound, blocker: { intent: 'A' }, latest: { intent: 'A' } }, unresolved,
      isCurrent: () => true, onClose: () => {}, openOriginal: () => {},
      async call(operation: string, input: Record<string, unknown>) {
        trace.push({ operation, input });
        switch (operation) {
          case 'text_draft_save':
            return { result: 'saved', id: 'B', version: 1, digest: 'B-exact' };
          case 'text_action_list':
            return { result: 'listed', actions: [{ action: 'P', made_by_name: 'Bob' }] };
          case 'text_action_get':
            return { result: 'action', action: { key, id: 'P', version: 1, digest: 'P-exact',
              text: 'Proposed B', to: '+13605550131', line: 'line' } };
          case 'text_send_status':
            return input.intent === 'A' ? statusOf('A', aState) : notFound;
          case 'text_draft_get':
            return { ...notFound, blocker: aState === 'queued' ? { intent: 'A' } : undefined, latest: { intent: 'A' } };
          case 'text_send_cancel':
            cancelCalls += 1;
            if (cancelCalls === 1) {
              if (committed) aState = 'cancelled';
              cancelStarted.resolve();
              return hungCancel.promise;
            }
            aState = 'cancelled';
            return { result: 'cancelled' };
          default:
            unexpected.push(operation);
            return { result: 'unavailable' };
        }
      },
    });
    t.after(() => composer.destroy());
    await composer.ready;
    const button = (label: string) => section.querySelectorAll('button').find((item) => item.textContent === label)! as PageNode & { disabled: boolean };
    const words = section.querySelector('textarea')!;
    words.value = 'Draft B words';
    await words.fire('input');
    await button('Review text').fire('click');
    await button('Review proposed texts').fire('click');
    await button('Review text from Bob').fire('click');
    assert.deepEqual([button('Confirm and queue').disabled, button('Approve and queue').disabled], [true, true]);
    assert.equal(button('Cancel queued text').hidden, false);
    assert.equal(button('Cancel queued text').disabled, false);

    const cancelling = button('Cancel queued text').fire('click');
    await cancelStarted.promise;

    // While Cancel is hung, Check send status must stay enabled, both approvals stay fenced, draft B stays editable.
    assert.equal(button('Check send status').hidden, false);
    assert.equal(button('Check send status').disabled, false);
    assert.deepEqual([button('Confirm and queue').disabled, button('Approve and queue').disabled], [true, true]);
    assert.equal(words.value, 'Draft B words');

    await button('Check send status').fire('click');
    assert.equal(cancelCalls, 1);
    assert.equal(words.value, 'Draft B words');

    if (committed) {
      assert.equal(unresolved.size, 0);
      assert.match(section.textContent, /The queued text was cancelled\./);
      assert.equal(button('Cancel queued text').hidden, true);
      assert.deepEqual([button('Confirm and queue').disabled, button('Approve and queue').disabled], [false, false]);
      assert.doesNotMatch(section.textContent, /Resolve the previous text before sending another\./);
      assert.deepEqual(
        { cancel: countOf('text_send_cancel'), send: countOf('text_send'), decide: countOf('text_action_decide'),
          status: countOf('text_send_status'), draftGet: countOf('text_draft_get') },
        { cancel: 1, send: 0, decide: 0, status: 2, draftGet: 1 },
      );
    } else {
      assert.match(section.textContent, /The text is queued\. The phone has not sent it yet\./);
      assert.match(section.textContent, /Resolve the previous text before sending another\./);
      assert.equal(button('Cancel queued text').hidden, false);
      assert.equal(button('Cancel queued text').disabled, false);
      assert.deepEqual([button('Confirm and queue').disabled, button('Approve and queue').disabled], [true, true]);
      // Zero automatic retries until an explicit user click.
      assert.equal(cancelCalls, 1);
      await button('Cancel queued text').fire('click');
      assert.equal(cancelCalls, 2);
      const cancelRequests = trace.filter(({ operation }) => operation === 'text_send_cancel');
      assert.equal(cancelRequests[1]!.input.request_id, cancelRequests[0]!.input.request_id);
      assert.equal(unresolved.size, 0);
      assert.match(section.textContent, /The queued text was cancelled\./);
      assert.equal(button('Cancel queued text').hidden, true);
      assert.deepEqual([button('Confirm and queue').disabled, button('Approve and queue').disabled], [false, false]);
      assert.equal(words.value, 'Draft B words');
      assert.deepEqual(
        { cancel: countOf('text_send_cancel'), send: countOf('text_send'), decide: countOf('text_action_decide'),
          status: countOf('text_send_status'), draftGet: countOf('text_draft_get') },
        { cancel: 2, send: 0, decide: 0, status: 3, draftGet: 2 },
      );
    }
    hungCancel.resolve({ result: 'unavailable' });
    await cancelling;
    assert.deepEqual(unexpected, []);
  });
}

for (const committed of [true, false]) {
  test(`item1085: reopen in same sign-in reconciles immediately while Cancel hangs ${committed ? 'after server commit' : 'after drop before commit'}`, async (t) => {
    const prior = Object.getOwnPropertyDescriptor(globalThis, 'document');
    Object.defineProperty(globalThis, 'document', { configurable: true, value: { createElement: (tag: string) => new PageNode(tag) } });
    t.after(() => {
      if (prior) Object.defineProperty(globalThis, 'document', prior);
      else Reflect.deleteProperty(globalThis, 'document');
    });
    const section = new PageNode('div');
    const unresolved = new Map<string, unknown>();
    const cancelStarted = Promise.withResolvers<void>();
    const hungCancel = Promise.withResolvers<{ result: string; intent?: string }>();
    t.after(() => hungCancel.resolve({ result: 'unavailable' }));
    const trace: { operation: string; input: Record<string, unknown> }[] = [];
    const unexpected: string[] = [];
    const countOf = (op: string) => trace.filter(({ operation }) => operation === op).length;
    let aState = 'queued';
    let cancelCalls = 0;
    const savedB = {
      result: 'found', id: 'B', version: 1, digest: 'B-exact',
      draft: { to: '+13605550131', line: 'line', phone: 'phone', text: 'Saved B words' },
    };
    const open = () => mountSmsComposer(section, {
      source: { origin: 'conversation', thread: 'sample', source_line: 'line' },
      preview: { key, choices: [{ line: 'line', phone: 'phone', lineName: 'Fictional line', to: '+13605550131' }] },
      draft: { ...savedB, blocker: aState === 'queued' ? { intent: 'A' } : undefined, latest: { intent: 'A' } },
      unresolved, isCurrent: () => true, onClose: () => {}, openOriginal: () => {},
      async call(operation: string, input: Record<string, unknown>) {
        trace.push({ operation, input });
        switch (operation) {
          case 'text_draft_save':
            return { result: 'saved', id: 'B', version: 2, digest: 'B-exact-2' };
          case 'text_action_list':
            return { result: 'listed', actions: [{ action: 'P', made_by_name: 'Bob' }] };
          case 'text_action_get':
            return { result: 'action', action: { key, id: 'P', version: 1, digest: 'P-exact',
              text: 'Proposed B', to: '+13605550131', line: 'line' } };
          case 'text_send_status':
            return input.intent === 'A' ? statusOf('A', aState) : notFound;
          case 'text_draft_get':
            return { ...savedB, blocker: aState === 'queued' ? { intent: 'A' } : undefined, latest: { intent: 'A' } };
          case 'text_send_cancel':
            cancelCalls += 1;
            if (cancelCalls === 1) {
              if (committed) aState = 'cancelled';
              cancelStarted.resolve();
              return hungCancel.promise;
            }
            aState = 'cancelled';
            return { result: 'cancelled' };
          default:
            unexpected.push(operation);
            return { result: 'unavailable' };
        }
      },
    });
    const first = open();
    t.after(() => first.destroy());
    await first.ready;
    const button = (label: string) => section.querySelectorAll('button').find((item) => item.textContent === label)! as PageNode & { disabled: boolean };
    const cancelling = button('Cancel queued text').fire('click');
    await cancelStarted.promise;
    await button('Close').fire('click');
    assert.equal(unresolved.size, 1);

    const reopened = open();
    t.after(() => reopened.destroy());
    let readySettled = false;
    void reopened.ready.then(() => { readySettled = true; });
    for (let i = 0; i < 25 && !readySettled; i += 1) await Promise.resolve();
    assert.equal(readySettled, true, 'reopened.ready must not await the hung Cancel promise');
    await reopened.ready;

    assert.equal(section.querySelector('textarea')!.value, 'Saved B words');
    assert.equal(cancelCalls, 1);
    await button('Review text').fire('click');
    await button('Review proposed texts').fire('click');
    await button('Review text from Bob').fire('click');

    if (committed) {
      assert.equal(unresolved.size, 0);
      assert.match(section.textContent, /The queued text was cancelled\./);
      assert.equal(button('Cancel queued text').hidden, true);
      assert.deepEqual([button('Confirm and queue').disabled, button('Approve and queue').disabled], [false, false]);
      assert.deepEqual(
        { cancel: countOf('text_send_cancel'), send: countOf('text_send'), decide: countOf('text_action_decide'),
          status: countOf('text_send_status'), draftGet: countOf('text_draft_get') },
        { cancel: 1, send: 0, decide: 0, status: 2, draftGet: 1 },
      );
    } else {
      assert.match(section.textContent, /The text is queued\. The phone has not sent it yet\./);
      assert.equal(button('Cancel queued text').hidden, false);
      assert.equal(button('Cancel queued text').disabled, false);
      assert.deepEqual([button('Confirm and queue').disabled, button('Approve and queue').disabled], [true, true]);
      await button('Cancel queued text').fire('click');
      assert.equal(cancelCalls, 2);
      const cancelRequests = trace.filter(({ operation }) => operation === 'text_send_cancel');
      assert.equal(cancelRequests[1]!.input.request_id, cancelRequests[0]!.input.request_id);
      assert.equal(unresolved.size, 0);
      assert.match(section.textContent, /The queued text was cancelled\./);
      assert.deepEqual([button('Confirm and queue').disabled, button('Approve and queue').disabled], [false, false]);
      assert.deepEqual(
        { cancel: countOf('text_send_cancel'), send: countOf('text_send'), decide: countOf('text_action_decide'),
          status: countOf('text_send_status'), draftGet: countOf('text_draft_get') },
        { cancel: 2, send: 0, decide: 0, status: 3, draftGet: 2 },
      );
    }
    hungCancel.resolve({ result: 'unavailable' });
    await cancelling;
    assert.deepEqual(unexpected, []);
  });
}

for (const settlement of ['resolve', 'reject'] as const) {
  for (const timing of ['after-reconcile', 'after-second-cancel'] as const) {
    test(`item1085: late ${settlement} of hung Cancel ${timing} is completely ignored`, async (t) => {
      const prior = Object.getOwnPropertyDescriptor(globalThis, 'document');
      Object.defineProperty(globalThis, 'document', { configurable: true, value: { createElement: (tag: string) => new PageNode(tag) } });
      t.after(() => {
        if (prior) Object.defineProperty(globalThis, 'document', prior);
        else Reflect.deleteProperty(globalThis, 'document');
      });
      const section = new PageNode('div');
      const unresolved = new Map<string, unknown>();
      const firstStarted = Promise.withResolvers<void>();
      const firstCancel = Promise.withResolvers<{ result: string }>();
      const secondStarted = Promise.withResolvers<void>();
      const secondCancel = Promise.withResolvers<{ result: string }>();
      t.after(() => {
        firstCancel.resolve({ result: 'unavailable' });
        secondCancel.resolve({ result: 'cancelled' });
      });
      const trace: { operation: string; input: Record<string, unknown> }[] = [];
      const unexpected: string[] = [];
      const countOf = (op: string) => trace.filter(({ operation }) => operation === op).length;
      let aState = 'queued';
      let cancelCalls = 0;
      const composer = mountSmsComposer(section, {
        source: { origin: 'conversation', thread: 'sample', source_line: 'line' },
        preview: { key, choices: [{ line: 'line', phone: 'phone', lineName: 'Fictional line', to: '+13605550131' }] },
        draft: { ...notFound, blocker: { intent: 'A' }, latest: { intent: 'A' } }, unresolved,
        isCurrent: () => true, onClose: () => {}, openOriginal: () => {},
        async call(operation: string, input: Record<string, unknown>) {
          trace.push({ operation, input });
          switch (operation) {
            case 'text_draft_save':
              return { result: 'saved', id: 'B', version: 1, digest: 'B-exact' };
            case 'text_send_status':
              return input.intent === 'A' ? statusOf('A', aState) : notFound;
            case 'text_draft_get':
              return { ...notFound, blocker: aState === 'queued' ? { intent: 'A' } : undefined, latest: { intent: 'A' } };
            case 'text_send_cancel':
              cancelCalls += 1;
              if (cancelCalls === 1) {
                if (timing === 'after-reconcile') aState = 'cancelled';
                firstStarted.resolve();
                return firstCancel.promise;
              }
              secondStarted.resolve();
              const answer = await secondCancel.promise;
              aState = 'cancelled';
              return answer;
            default:
              unexpected.push(operation);
              return { result: 'unavailable' };
          }
        },
      });
      t.after(() => composer.destroy());
      await composer.ready;
      const button = (label: string) => section.querySelectorAll('button').find((item) => item.textContent === label)! as PageNode & { disabled: boolean };
      const words = section.querySelector('textarea')!;
      words.value = 'Keep B safe';
      await words.fire('input');
      await button('Review text').fire('click');

      const firstClick = button('Cancel queued text').fire('click');
      await firstStarted.promise;
      assert.equal(button('Check send status').disabled, false);
      await button('Check send status').fire('click');

      let secondClick: Promise<unknown> | undefined;
      if (timing === 'after-second-cancel') {
        assert.equal(button('Cancel queued text').hidden, false);
        assert.equal(button('Cancel queued text').disabled, false);
        secondClick = button('Cancel queued text').fire('click');
        await secondStarted.promise;
        assert.equal(unresolved.size, 1);
      } else {
        assert.equal(unresolved.size, 0);
        assert.equal(button('Confirm and queue').disabled, false);
      }

      const callsBeforeLate = trace.length;
      const statusBeforeLate = section.querySelector('.sms-composer-status')!.textContent;
      const textBeforeLate = section.textContent;
      if (settlement === 'resolve') firstCancel.resolve({ result: 'not_found' });
      else firstCancel.reject(new Error('Late hung cancel failure'));
      await firstClick;
      for (let i = 0; i < 10; i += 1) await Promise.resolve();

      assert.equal(trace.length, callsBeforeLate, 'late settlement must trigger zero extra requests');
      assert.equal(words.value, 'Keep B safe');
      assert.equal(section.querySelector('.sms-composer-status')!.textContent, statusBeforeLate);
      assert.equal(section.textContent, textBeforeLate);

      if (timing === 'after-second-cancel') {
        assert.equal(unresolved.size, 1, 'late settlement must not clear the newer pending Cancel');
        assert.equal(button('Confirm and queue').disabled, true);
        secondCancel.resolve({ result: 'cancelled' });
        await secondClick;
        assert.equal(unresolved.size, 0);
        assert.match(section.textContent, /The queued text was cancelled\./);
        assert.equal(button('Confirm and queue').disabled, false);
        assert.deepEqual(
          { cancel: countOf('text_send_cancel'), send: countOf('text_send'), decide: countOf('text_action_decide'),
            status: countOf('text_send_status'), draftGet: countOf('text_draft_get') },
          { cancel: 2, send: 0, decide: 0, status: 3, draftGet: 2 },
        );
      } else {
        assert.equal(unresolved.size, 0);
        assert.equal(button('Confirm and queue').disabled, false);
        assert.deepEqual(
          { cancel: countOf('text_send_cancel'), send: countOf('text_send'), decide: countOf('text_action_decide'),
            status: countOf('text_send_status'), draftGet: countOf('text_draft_get') },
          { cancel: 1, send: 0, decide: 0, status: 2, draftGet: 1 },
        );
      }
      assert.deepEqual(unexpected, []);
    });
  }
}

for (const via of ['check', 'reopen'] as const) {
  test(`item1085-fix01: Cancel committing between text_send_status and text_draft_get reconciles via ${via}`, async (t) => {
    const prior = Object.getOwnPropertyDescriptor(globalThis, 'document');
    Object.defineProperty(globalThis, 'document', { configurable: true, value: { createElement: (tag: string) => new PageNode(tag) } });
    t.after(() => {
      if (prior) Object.defineProperty(globalThis, 'document', prior);
      else Reflect.deleteProperty(globalThis, 'document');
    });
    const section = new PageNode('div');
    const unresolved = new Map<string, unknown>();
    const cancelStarted = Promise.withResolvers<void>();
    const hungCancel = Promise.withResolvers<{ result: string; intent?: string }>();
    t.after(() => hungCancel.resolve({ result: 'unavailable' }));
    const trace: { operation: string; input: Record<string, unknown> }[] = [];
    const unexpected: string[] = [];
    const countOf = (op: string) => trace.filter(({ operation }) => operation === op).length;
    let aState = 'queued';
    let commitOnNextOriginRead = false;
    const savedB = {
      result: 'found', id: 'B', version: 1, digest: 'B-exact',
      draft: { to: '+13605550131', line: 'line', phone: 'phone', text: 'Draft B words' },
    };
    const open = () => mountSmsComposer(section, {
      source: { origin: 'conversation', thread: 'sample', source_line: 'line' },
      preview: { key, choices: [{ line: 'line', phone: 'phone', lineName: 'Fictional line', to: '+13605550131' }] },
      draft: { ...savedB, blocker: aState === 'queued' ? { intent: 'A' } : undefined, latest: { intent: 'A' } },
      unresolved, isCurrent: () => true, onClose: () => {}, openOriginal: () => {},
      async call(operation: string, input: Record<string, unknown>) {
        trace.push({ operation, input });
        switch (operation) {
          case 'text_draft_save':
            return { result: 'saved', id: 'B', version: 2, digest: 'B-exact-2' };
          case 'text_action_list':
            return { result: 'listed', actions: [{ action: 'P', made_by_name: 'Bob' }] };
          case 'text_action_get':
            return { result: 'action', action: { key, id: 'P', version: 1, digest: 'P-exact',
              text: 'Proposed B', to: '+13605550131', line: 'line' } };
          case 'text_send_cancel':
            cancelStarted.resolve();
            return hungCancel.promise;
          case 'text_send_status':
            return input.intent === 'A' ? statusOf('A', aState) : notFound;
          case 'text_draft_get':
            if (commitOnNextOriginRead) {
              commitOnNextOriginRead = false;
              aState = 'cancelled';
            }
            return { ...savedB, blocker: aState === 'queued' ? { intent: 'A' } : undefined, latest: { intent: 'A' } };
          default:
            unexpected.push(operation);
            return { result: 'unavailable' };
        }
      },
    });
    const first = open();
    t.after(() => first.destroy());
    await first.ready;
    const button = (label: string) => section.querySelectorAll('button').find((item) => item.textContent === label)! as PageNode & { disabled: boolean };
    await button('Review text').fire('click');
    await button('Review proposed texts').fire('click');
    await button('Review text from Bob').fire('click');
    assert.deepEqual([button('Confirm and queue').disabled, button('Approve and queue').disabled], [true, true]);

    const cancelling = button('Cancel queued text').fire('click');
    await cancelStarted.promise;
    const callsBeforeReconcile = trace.length;
    commitOnNextOriginRead = true;

    if (via === 'check') {
      assert.equal(button('Check send status').disabled, false);
      await button('Check send status').fire('click');
    } else {
      await button('Close').fire('click');
      const reopened = open();
      t.after(() => reopened.destroy());
      let readySettled = false;
      void reopened.ready.then(() => { readySettled = true; });
      for (let i = 0; i < 25 && !readySettled; i += 1) await Promise.resolve();
      assert.equal(readySettled, true, 'reopened.ready must settle without awaiting the hung Cancel promise');
      await reopened.ready;
      await button('Review text').fire('click');
      await button('Review proposed texts').fire('click');
      await button('Review text from Bob').fire('click');
    }

    assert.deepEqual(
      trace.slice(callsBeforeReconcile, callsBeforeReconcile + 3).map(({ operation }) => operation),
      ['text_send_status', 'text_draft_get', 'text_send_status'],
    );
    assert.match(section.textContent, /The queued text was cancelled\./);
    assert.doesNotMatch(section.textContent, /Resolve the previous text before sending another\./);
    assert.equal(button('Cancel queued text').hidden, true);
    assert.deepEqual([button('Confirm and queue').disabled, button('Approve and queue').disabled], [false, false]);
    assert.equal(section.querySelector('textarea')!.value, 'Draft B words');
    assert.equal(unresolved.size, 0);
    assert.deepEqual(
      { cancel: countOf('text_send_cancel'), send: countOf('text_send'), decide: countOf('text_action_decide'),
        status: countOf('text_send_status'), draftGet: countOf('text_draft_get') },
      { cancel: 1, send: 0, decide: 0, status: 3, draftGet: 1 },
    );

    const callsBeforeLate = trace.length;
    hungCancel.resolve({ result: 'cancelled' });
    await cancelling;
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
    assert.equal(trace.length, callsBeforeLate);
    assert.deepEqual(unexpected, []);
  });
}

for (const order of ['first-commits-while-second-pending', 'second-commits-before-first-resumes'] as const) {
  test(`item1085-fix01: explicit retry reuses the same Cancel request_id (${order})`, async (t) => {
    const prior = Object.getOwnPropertyDescriptor(globalThis, 'document');
    Object.defineProperty(globalThis, 'document', { configurable: true, value: { createElement: (tag: string) => new PageNode(tag) } });
    t.after(() => {
      if (prior) Object.defineProperty(globalThis, 'document', prior);
      else Reflect.deleteProperty(globalThis, 'document');
    });
    const section = new PageNode('div');
    const unresolved = new Map<string, unknown>();
    const firstStarted = Promise.withResolvers<void>();
    const firstGate = Promise.withResolvers<void>();
    const secondStarted = Promise.withResolvers<void>();
    const secondGate = Promise.withResolvers<void>();
    t.after(() => {
      firstGate.resolve();
      secondGate.resolve();
    });
    const trace: { operation: string; input: Record<string, unknown> }[] = [];
    const unexpected: string[] = [];
    const countOf = (op: string) => trace.filter(({ operation }) => operation === op).length;
    let aState = 'queued';
    let cancelCalls = 0;
    const keptCancelAnswer = new Map<string, { result: string; intent: string }>();
    const composer = mountSmsComposer(section, {
      source: { origin: 'conversation', thread: 'sample', source_line: 'line' },
      preview: { key, choices: [{ line: 'line', phone: 'phone', lineName: 'Fictional line', to: '+13605550131' }] },
      draft: { ...notFound, blocker: { intent: 'A' }, latest: { intent: 'A' } }, unresolved,
      isCurrent: () => true, onClose: () => {}, openOriginal: () => {},
      async call(operation: string, input: Record<string, unknown>) {
        trace.push({ operation, input });
        switch (operation) {
          case 'text_draft_save':
            return { result: 'saved', id: 'B', version: 1, digest: 'B-exact' };
          case 'text_action_list':
            return { result: 'listed', actions: [{ action: 'P', made_by_name: 'Bob' }] };
          case 'text_action_get':
            return { result: 'action', action: { key, id: 'P', version: 1, digest: 'P-exact',
              text: 'Proposed B', to: '+13605550131', line: 'line' } };
          case 'text_send_status':
            return input.intent === 'A' ? statusOf('A', aState) : notFound;
          case 'text_draft_get':
            return { ...notFound, blocker: aState === 'queued' ? { intent: 'A' } : undefined, latest: { intent: 'A' } };
          case 'text_send_cancel': {
            cancelCalls += 1;
            const reqId = String(input.request_id);
            if (cancelCalls === 1) {
              firstStarted.resolve();
              await firstGate.promise;
            } else {
              secondStarted.resolve();
              await secondGate.promise;
            }
            const replay = keptCancelAnswer.get(reqId);
            if (replay) return replay;
            aState = 'cancelled';
            const answer = { result: 'cancelled', intent: String(input.intent) };
            keptCancelAnswer.set(reqId, answer);
            return answer;
          }
          default:
            unexpected.push(operation);
            return { result: 'unavailable' };
        }
      },
    });
    t.after(() => composer.destroy());
    await composer.ready;
    const button = (label: string) => section.querySelectorAll('button').find((item) => item.textContent === label)! as PageNode & { disabled: boolean };
    const words = section.querySelector('textarea')!;
    words.value = 'Draft B preserved';
    await words.fire('input');
    await button('Review text').fire('click');
    await button('Review proposed texts').fire('click');
    await button('Review text from Bob').fire('click');

    const firstClick = button('Cancel queued text').fire('click');
    await firstStarted.promise;
    assert.equal(button('Check send status').disabled, false);
    assert.deepEqual([button('Confirm and queue').disabled, button('Approve and queue').disabled], [true, true]);

    await button('Check send status').fire('click');
    assert.equal(cancelCalls, 1);
    assert.equal(button('Cancel queued text').hidden, false);
    assert.equal(button('Cancel queued text').disabled, false);
    assert.deepEqual([button('Confirm and queue').disabled, button('Approve and queue').disabled], [true, true]);

    const secondClick = button('Cancel queued text').fire('click');
    await secondStarted.promise;
    assert.equal(cancelCalls, 2);
    const cancelRequests = trace.filter(({ operation }) => operation === 'text_send_cancel');
    assert.equal(cancelRequests[1]!.input.request_id, cancelRequests[0]!.input.request_id,
      'explicit retry for the same queued intent must reuse the exact same request_id');
    assert.deepEqual([button('Confirm and queue').disabled, button('Approve and queue').disabled], [true, true]);

    if (order === 'first-commits-while-second-pending') {
      const callsBeforeFirstResumes = trace.length;
      firstGate.resolve();
      await firstClick;
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
      assert.equal(trace.length, callsBeforeFirstResumes, 'late first Cancel must not trigger extra requests while second is pending');
      assert.equal(unresolved.size, 1);
      assert.deepEqual([button('Confirm and queue').disabled, button('Approve and queue').disabled], [true, true]);

      secondGate.resolve();
      await secondClick;
    } else {
      secondGate.resolve();
      await secondClick;
      assert.equal(unresolved.size, 0);
      assert.match(section.textContent, /The queued text was cancelled\./);
      assert.deepEqual([button('Confirm and queue').disabled, button('Approve and queue').disabled], [false, false]);

      const callsBeforeLateFirst = trace.length;
      firstGate.resolve();
      await firstClick;
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
      assert.equal(trace.length, callsBeforeLateFirst, 'late first Cancel must trigger zero extra requests after second reconciled');
    }

    assert.equal(keptCancelAnswer.size, 1, 'backend must observe only one logical Cancel request_id');
    assert.match(section.textContent, /The queued text was cancelled\./);
    assert.equal(button('Cancel queued text').hidden, true);
    assert.deepEqual([button('Confirm and queue').disabled, button('Approve and queue').disabled], [false, false]);
    assert.equal(words.value, 'Draft B preserved');
    assert.equal(unresolved.size, 0);
    assert.deepEqual(
      { cancel: countOf('text_send_cancel'), send: countOf('text_send'), decide: countOf('text_action_decide'),
        status: countOf('text_send_status'), draftGet: countOf('text_draft_get') },
      { cancel: 2, send: 0, decide: 0, status: 3, draftGet: 2 },
    );
    assert.deepEqual(unexpected, []);
  });
}

for (const inFlight of ['text_send_cancel', 'text_send_status', 'text_draft_get'] as const) {
  test(`item1085-fix01: view and session invalidation while ${inFlight} is in flight causes zero updates or leaks`, async (t) => {
    const prior = Object.getOwnPropertyDescriptor(globalThis, 'document');
    Object.defineProperty(globalThis, 'document', { configurable: true, value: { createElement: (tag: string) => new PageNode(tag) } });
    t.after(() => {
      if (prior) Object.defineProperty(globalThis, 'document', prior);
      else Reflect.deleteProperty(globalThis, 'document');
    });
    const oldSection = new PageNode('div');
    const newSection = new PageNode('div');
    const oldSessionPending = new Map<string, unknown>();
    const newSessionPending = new Map<string, unknown>();
    const cancelStarted = Promise.withResolvers<void>();
    const hungCancel = Promise.withResolvers<{ result: string; intent?: string }>();
    const readStarted = Promise.withResolvers<void>();
    const readGate = Promise.withResolvers<void>();
    t.after(() => {
      hungCancel.resolve({ result: 'unavailable' });
      readGate.resolve();
    });
    const oldTrace: { operation: string; input: Record<string, unknown> }[] = [];
    const newTrace: { operation: string; input: Record<string, unknown> }[] = [];
    const unexpected: string[] = [];
    let current = true;
    let holdRead = false;
    let aState = 'queued';

    const oldComposer = mountSmsComposer(oldSection, {
      source: { origin: 'conversation', thread: 'sample', source_line: 'line' },
      preview: { key, choices: [{ line: 'line', phone: 'phone', lineName: 'Fictional line', to: '+13605550131' }] },
      draft: { ...notFound, blocker: { intent: 'A' }, latest: { intent: 'A' } },
      unresolved: oldSessionPending, isCurrent: () => current, onClose: () => {}, openOriginal: () => {},
      async call(operation: string, input: Record<string, unknown>) {
        oldTrace.push({ operation, input });
        switch (operation) {
          case 'text_send_cancel':
            cancelStarted.resolve();
            return hungCancel.promise;
          case 'text_send_status':
            if (holdRead && inFlight === 'text_send_status') {
              readStarted.resolve();
              await readGate.promise;
              return statusOf('A', 'cancelled');
            }
            return input.intent === 'A' ? statusOf('A', aState) : notFound;
          case 'text_draft_get':
            if (holdRead && inFlight === 'text_draft_get') {
              readStarted.resolve();
              await readGate.promise;
              return { ...notFound, latest: { intent: 'A' } };
            }
            return { ...notFound, blocker: aState === 'queued' ? { intent: 'A' } : undefined, latest: { intent: 'A' } };
          default:
            unexpected.push(`old:${operation}`);
            return { result: 'unavailable' };
        }
      },
    });
    t.after(() => oldComposer.destroy());
    await oldComposer.ready;
    const oldButton = (label: string) => oldSection.querySelectorAll('button').find((item) => item.textContent === label)! as PageNode & { disabled: boolean };
    const cancelling = oldButton('Cancel queued text').fire('click');
    await cancelStarted.promise;

    let checking: Promise<unknown> | undefined;
    if (inFlight !== 'text_send_cancel') {
      holdRead = true;
      checking = oldButton('Check send status').fire('click');
      await readStarted.promise;
    }

    // Invalidate the view & sign out (clearing the old session's pending map) before the in-flight call settles.
    const oldTextBeforeInvalidation = oldSection.textContent;
    const oldCallsBeforeInvalidation = oldTrace.length;
    current = false;
    oldSessionPending.clear();

    // Open a fresh composer in a new view / new sign-in while old calls settle.
    const newComposer = mountSmsComposer(newSection, {
      source: { origin: 'conversation', thread: 'sample', source_line: 'line' },
      preview: { key, choices: [{ line: 'line', phone: 'phone', lineName: 'Fictional line', to: '+13605550131' }] },
      draft: { ...notFound, blocker: { intent: 'A' }, latest: { intent: 'A' } },
      unresolved: newSessionPending, isCurrent: () => true, onClose: () => {}, openOriginal: () => {},
      async call(operation: string, input: Record<string, unknown>) {
        newTrace.push({ operation, input });
        switch (operation) {
          case 'text_send_status':
            return input.intent === 'A' ? statusOf('A', 'queued') : notFound;
          case 'text_draft_get':
            return { ...notFound, blocker: { intent: 'A' }, latest: { intent: 'A' } };
          case 'text_send_cancel':
            return { result: 'cancelled', intent: String(input.intent) };
          default:
            unexpected.push(`new:${operation}`);
            return { result: 'unavailable' };
        }
      },
    });
    t.after(() => newComposer.destroy());
    await newComposer.ready;
    const newTextBeforeOldSettles = newSection.textContent;
    const newCallsBeforeOldSettles = newTrace.length;

    aState = 'cancelled';
    readGate.resolve();
    hungCancel.resolve({ result: 'cancelled' });
    await Promise.all([cancelling, checking ?? Promise.resolve()]);
    for (let i = 0; i < 10; i += 1) await Promise.resolve();

    assert.equal(oldSection.textContent, oldTextBeforeInvalidation, 'invalidated view must receive zero DOM updates');
    assert.equal(oldTrace.length, oldCallsBeforeInvalidation, 'invalidated view must issue zero follow-up requests');
    assert.equal(oldSessionPending.size, 0, 'cleared sign-in map must stay empty');
    assert.equal(newSection.textContent, newTextBeforeOldSettles, 'new view/session must not be affected by old settlement');
    assert.equal(newTrace.length, newCallsBeforeOldSettles, 'new view/session must issue zero extra requests');
    assert.deepEqual(unexpected, []);
  });
}

test('item1085-fix01: remembered Cancel request_id is scoped to (sign-in, origin, intent) and clears when no longer cancellable', async (t) => {
  const prior = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { createElement: (tag: string) => new PageNode(tag) } });
  t.after(() => {
    if (prior) Object.defineProperty(globalThis, 'document', prior);
    else Reflect.deleteProperty(globalThis, 'document');
  });
  const unexpected: string[] = [];
  const cancelLog: { session: string; origin: string; intent: string; request_id: string }[] = [];
  const mountFor = (sessionName: string, originKey: string, intentId: string, unresolved: Map<string, unknown>, getState: () => string, pauseCancel: () => Promise<{ result: string }> | null) => {
    const section = new PageNode('div');
    const composer = mountSmsComposer(section, {
      source: { origin: 'conversation', thread: originKey, source_line: 'line' },
      preview: { key: originKey, choices: [{ line: 'line', phone: 'phone', lineName: 'Fictional line', to: '+13605550131' }] },
      draft: { ...notFound, blocker: getState() === 'queued' ? { intent: intentId } : undefined, latest: { intent: intentId } },
      unresolved, isCurrent: () => true, onClose: () => {}, openOriginal: () => {},
      async call(operation: string, input: Record<string, unknown>) {
        switch (operation) {
          case 'text_send_status':
            return input.intent === intentId
              ? { key: originKey, intent: intentId, attempt: 'attempt-' + intentId, result: 'found',
                state: getState(), can_cancel: getState() === 'queued' }
              : notFound;
          case 'text_draft_get':
            return { ...notFound, blocker: getState() === 'queued' ? { intent: intentId } : undefined, latest: { intent: intentId } };
          case 'text_send_cancel': {
            cancelLog.push({ session: sessionName, origin: originKey, intent: String(input.intent), request_id: String(input.request_id) });
            const paused = pauseCancel();
            return paused ?? { result: 'cancelled' };
          }
          default:
            unexpected.push(`${sessionName}:${originKey}:${operation}`);
            return { result: 'unavailable' };
        }
      },
    });
    t.after(() => composer.destroy());
    return {
      section,
      composer,
      button: (label: string) => section.querySelectorAll('button').find((item) => item.textContent === label)! as PageNode & { disabled: boolean },
    };
  };

  const session1 = new Map<string, unknown>();
  const session2 = new Map<string, unknown>();
  const s1Gate = Promise.withResolvers<{ result: string }>();
  t.after(() => s1Gate.resolve({ result: 'unavailable' }));
  let stateO1A = 'queued';
  let stateO2A2 = 'queued';
  let stateO1C = 'queued';
  let stateS2A = 'queued';

  // 1) Sign-in 1, origin-1, intent A: first Cancel hangs before commit, Check sees still queued.
  const m1 = mountFor('s1', 'origin-1', 'A', session1, () => stateO1A, () => s1Gate.promise);
  await m1.composer.ready;
  const c1 = m1.button('Cancel queued text').fire('click');
  await m1.button('Check send status').fire('click');
  const reqS1O1A = cancelLog[0]!.request_id;

  // 2) Same sign-in, DIFFERENT origin (origin-2, intent A2): must NOT reuse reqS1O1A.
  const m2 = mountFor('s1', 'origin-2', 'A2', session1, () => stateO2A2, () => { stateO2A2 = 'cancelled'; return null; });
  await m2.composer.ready;
  await m2.button('Cancel queued text').fire('click');
  const reqS1O2A2 = cancelLog[1]!.request_id;
  assert.notEqual(reqS1O2A2, reqS1O1A, 'different origin must mint its own Cancel request_id');

  // 3) DIFFERENT sign-in (session2), same origin-1 & intent A: must NOT reuse reqS1O1A.
  const m4 = mountFor('s2', 'origin-1', 'A', session2, () => stateS2A, () => { stateS2A = 'cancelled'; return null; });
  await m4.composer.ready;
  await m4.button('Cancel queued text').fire('click');
  const reqS2O1A = cancelLog[2]!.request_id;
  assert.notEqual(reqS2O1A, reqS1O1A, 'different sign-in must mint its own Cancel request_id');

  // 4) Reopen (sign-in 1, origin-1, intent A) while still queued -> MUST reuse reqS1O1A, then clear once cancelled!
  m1.composer.destroy();
  const m1Retry = mountFor('s1', 'origin-1', 'A', session1, () => stateO1A, () => { stateO1A = 'cancelled'; return null; });
  await m1Retry.composer.ready;
  await m1Retry.button('Cancel queued text').fire('click');
  assert.equal(cancelLog[3]!.request_id, reqS1O1A, 'same (sign-in, origin, intent) must reuse its Cancel request_id');
  assert.equal(session1.size, 0, 'remembered Cancel request_id must clear once intent leaves queued/cancellable state');

  // 5) Same sign-in, same origin-1, DIFFERENT intent C -> must NOT reuse reqS1O1A; clears when sent/non-cancellable.
  const cGate = Promise.withResolvers<{ result: string }>();
  t.after(() => cGate.resolve({ result: 'unavailable' }));
  const m3 = mountFor('s1', 'origin-1', 'C', session1, () => stateO1C, () => cGate.promise);
  await m3.composer.ready;
  const c3 = m3.button('Cancel queued text').fire('click');
  const reqS1O1C = cancelLog[4]!.request_id;
  assert.notEqual(reqS1O1C, reqS1O1A, 'different intent on same origin must mint its own Cancel request_id');
  stateO1C = 'sent';
  await m3.button('Check send status').fire('click');
  assert.equal(session1.size, 0, 'remembered Cancel request_id must clear when intent becomes sent/non-cancellable');
  assert.equal(session2.size, 0);

  s1Gate.resolve({ result: 'unavailable' });
  cGate.resolve({ result: 'unavailable' });
  await Promise.all([c1, c3]);
  assert.deepEqual(unexpected, []);
});

test('item1085-fix02: delayed Cancel success after Check cleared pending.cancel reconciles via guarded fresh read', async (t) => {
  const prior = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { createElement: (tag: string) => new PageNode(tag) } });
  t.after(() => {
    if (prior) Object.defineProperty(globalThis, 'document', prior);
    else Reflect.deleteProperty(globalThis, 'document');
  });
  const section = new PageNode('div');
  const unresolved = new Map<string, unknown>();
  const cancelStarted = Promise.withResolvers<void>();
  const cancelGate = Promise.withResolvers<void>();
  t.after(() => cancelGate.resolve());
  const trace: { operation: string; input: Record<string, unknown> }[] = [];
  const unexpected: string[] = [];
  const countOf = (op: string) => trace.filter(({ operation }) => operation === op).length;
  let aState = 'queued';
  const composer = mountSmsComposer(section, {
    source: { origin: 'conversation', thread: 'sample', source_line: 'line' },
    preview: { key, choices: [{ line: 'line', phone: 'phone', lineName: 'Fictional line', to: '+13605550131' }] },
    draft: { ...notFound, blocker: { intent: 'A' }, latest: { intent: 'A' } }, unresolved,
    isCurrent: () => true, onClose: () => {}, openOriginal: () => {},
    async call(operation: string, input: Record<string, unknown>) {
      trace.push({ operation, input });
      switch (operation) {
        case 'text_draft_save':
          return { result: 'saved', id: 'B', version: 1, digest: 'B-exact' };
        case 'text_action_list':
          return { result: 'listed', actions: [{ action: 'P', made_by_name: 'Bob' }] };
        case 'text_action_get':
          return { result: 'action', action: { key, id: 'P', version: 1, digest: 'P-exact',
            text: 'Proposed B', to: '+13605550131', line: 'line' } };
        case 'text_send_status':
          return input.intent === 'A' ? statusOf('A', aState) : notFound;
        case 'text_draft_get':
          return { ...notFound, blocker: aState === 'queued' ? { intent: 'A' } : undefined, latest: { intent: 'A' } };
        case 'text_send_cancel':
          cancelStarted.resolve();
          await cancelGate.promise;
          aState = 'cancelled';
          return { result: 'cancelled', intent: String(input.intent) };
        default:
          unexpected.push(operation);
          return { result: 'unavailable' };
      }
    },
  });
  t.after(() => composer.destroy());
  await composer.ready;
  const button = (label: string) => section.querySelectorAll('button').find((item) => item.textContent === label)! as PageNode & { disabled: boolean };
  const words = section.querySelector('textarea')!;
  words.value = 'Draft B intact';
  await words.fire('input');
  await button('Review text').fire('click');
  await button('Review proposed texts').fire('click');
  await button('Review text from Bob').fire('click');

  const cancelling = button('Cancel queued text').fire('click');
  await cancelStarted.promise;
  await button('Check send status').fire('click');

  // Check observed queued, cleared pending.cancel, retained R1, and kept approvals fenced.
  const entryAfterCheck = unresolved.get(key) as { cancel: unknown; cancelIds: Record<string, string> };
  assert.equal(entryAfterCheck.cancel, null);
  assert.equal(typeof entryAfterCheck.cancelIds.A, 'string');
  assert.equal(button('Cancel queued text').hidden, false);
  assert.equal(button('Cancel queued text').disabled, false);
  assert.deepEqual([button('Confirm and queue').disabled, button('Approve and queue').disabled], [true, true]);

  // With NO second click, Cancel #1 commits on server and delivers its successful response.
  const callsBeforeRelease = trace.length;
  cancelGate.resolve();
  await cancelling;

  assert.deepEqual(
    trace.slice(callsBeforeRelease).map(({ operation }) => operation),
    ['text_send_status', 'text_draft_get'],
  );
  assert.match(section.textContent, /The queued text was cancelled\./);
  assert.doesNotMatch(section.textContent, /Resolve the previous text before sending another\./);
  assert.equal(button('Cancel queued text').hidden, true);
  assert.deepEqual([button('Confirm and queue').disabled, button('Approve and queue').disabled], [false, false]);
  assert.equal(words.value, 'Draft B intact');
  assert.equal(unresolved.has(key), false);
  assert.equal(unresolved.size, 0);
  assert.deepEqual(
    { cancel: countOf('text_send_cancel'), send: countOf('text_send'), decide: countOf('text_action_decide'),
      status: countOf('text_send_status'), draftGet: countOf('text_draft_get') },
    { cancel: 1, send: 0, decide: 0, status: 3, draftGet: 2 },
  );
  assert.deepEqual(unexpected, []);
});

test('item1085-fix02: late Cancel rejection after Check cleared pending.cancel while still queued is ignored', async (t) => {
  const prior = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { createElement: (tag: string) => new PageNode(tag) } });
  t.after(() => {
    if (prior) Object.defineProperty(globalThis, 'document', prior);
    else Reflect.deleteProperty(globalThis, 'document');
  });
  const section = new PageNode('div');
  const unresolved = new Map<string, unknown>();
  const cancelStarted = Promise.withResolvers<void>();
  const cancelReply = Promise.withResolvers<{ result: string }>();
  t.after(() => cancelReply.resolve({ result: 'unavailable' }));
  const trace: { operation: string; input: Record<string, unknown> }[] = [];
  const unexpected: string[] = [];
  let aState = 'queued';
  const composer = mountSmsComposer(section, {
    source: { origin: 'conversation', thread: 'sample', source_line: 'line' },
    preview: { key, choices: [{ line: 'line', phone: 'phone', lineName: 'Fictional line', to: '+13605550131' }] },
    draft: { ...notFound, blocker: { intent: 'A' }, latest: { intent: 'A' } }, unresolved,
    isCurrent: () => true, onClose: () => {}, openOriginal: () => {},
    async call(operation: string, input: Record<string, unknown>) {
      trace.push({ operation, input });
      switch (operation) {
        case 'text_send_status':
          return input.intent === 'A' ? statusOf('A', aState) : notFound;
        case 'text_draft_get':
          return { ...notFound, blocker: aState === 'queued' ? { intent: 'A' } : undefined, latest: { intent: 'A' } };
        case 'text_send_cancel':
          cancelStarted.resolve();
          return cancelReply.promise;
        default:
          unexpected.push(operation);
          return { result: 'unavailable' };
      }
    },
  });
  t.after(() => composer.destroy());
  await composer.ready;
  const button = (label: string) => section.querySelectorAll('button').find((item) => item.textContent === label)! as PageNode & { disabled: boolean };
  const cancelling = button('Cancel queued text').fire('click');
  await cancelStarted.promise;
  await button('Check send status').fire('click');

  const callsBeforeLate = trace.length;
  const textBeforeLate = section.textContent;
  const remembered = (unresolved.get(key) as { cancelIds: Record<string, string> }).cancelIds.A;
  assert.equal(typeof remembered, 'string');

  cancelReply.reject(new Error('late transport failure'));
  await cancelling;
  for (let i = 0; i < 10; i += 1) await Promise.resolve();

  assert.equal(trace.length, callsBeforeLate, 'late rejection must trigger zero extra requests');
  assert.equal(section.textContent, textBeforeLate, 'late rejection must not clobber verified queued state');
  assert.equal((unresolved.get(key) as { cancelIds: Record<string, string> }).cancelIds.A, remembered);
  assert.equal(button('Cancel queued text').disabled, false);
  assert.deepEqual(unexpected, []);
});

test('item1085-fix02: refreshOrigin prunes stale remembered cancelIds when no current blocker exists', async (t) => {
  const prior = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { createElement: (tag: string) => new PageNode(tag) } });
  t.after(() => {
    if (prior) Object.defineProperty(globalThis, 'document', prior);
    else Reflect.deleteProperty(globalThis, 'document');
  });
  const section = new PageNode('div');
  const unresolved = new Map<string, unknown>();
  const cancelStarted = Promise.withResolvers<void>();
  const hungCancel = Promise.withResolvers<{ result: string; intent?: string }>();
  t.after(() => hungCancel.resolve({ result: 'unavailable' }));
  const trace: { operation: string; input: Record<string, unknown> }[] = [];
  const unexpected: string[] = [];
  const countOf = (op: string) => trace.filter(({ operation }) => operation === op).length;
  let blocker: { intent: string } | null = { intent: 'A' };
  let latest: { intent: string } = { intent: 'A' };
  const states: Record<string, string> = { A: 'queued', C: 'sent' };

  const open = () => mountSmsComposer(section, {
    source: { origin: 'conversation', thread: 'sample', source_line: 'line' },
    preview: { key, choices: [{ line: 'line', phone: 'phone', lineName: 'Fictional line', to: '+13605550131' }] },
    draft: { ...notFound, blocker, latest }, unresolved,
    isCurrent: () => true, onClose: () => {}, openOriginal: () => {},
    async call(operation: string, input: Record<string, unknown>) {
      trace.push({ operation, input });
      switch (operation) {
        case 'text_draft_save':
          return { result: 'saved', id: 'B', version: 1, digest: 'B-exact' };
        case 'text_action_list':
          return { result: 'listed', actions: [{ action: 'P', made_by_name: 'Bob' }] };
        case 'text_action_get':
          return { result: 'action', action: { key, id: 'P', version: 1, digest: 'P-exact',
            text: 'Proposed B', to: '+13605550131', line: 'line' } };
        case 'text_send_status': {
          const id = String(input.intent);
          return id in states ? statusOf(id, states[id]) : notFound;
        }
        case 'text_draft_get':
          return { ...notFound, blocker, latest };
        case 'text_send_cancel':
          cancelStarted.resolve();
          return hungCancel.promise;
        default:
          unexpected.push(operation);
          return { result: 'unavailable' };
      }
    },
  });

  const first = open();
  t.after(() => first.destroy());
  await first.ready;
  const button = (label: string) => section.querySelectorAll('button').find((item) => item.textContent === label)! as PageNode & { disabled: boolean };
  const cancelling = button('Cancel queued text').fire('click');
  await cancelStarted.promise;
  await button('Check send status').fire('click');

  const retained = unresolved.get(key) as { cancel: unknown; cancelIds: Record<string, string> };
  assert.equal(retained.cancel, null);
  assert.equal(typeof retained.cancelIds.A, 'string');

  await button('Close').fire('click');

  // A finishes on server and another tab approves and finishes terminal intent C on the same origin.
  states.A = 'sent';
  blocker = null;
  latest = { intent: 'C' };

  const reopened = open();
  t.after(() => reopened.destroy());
  await reopened.ready;
  const words = section.querySelector('textarea')!;
  words.value = 'Fresh draft after C';
  await words.fire('input');
  await button('Review text').fire('click');
  await button('Review proposed texts').fire('click');
  await button('Review text from Bob').fire('click');

  assert.match(section.textContent, /The phone reported that the text was sent\./);
  assert.equal(button('Cancel queued text').hidden, true);
  assert.deepEqual([button('Confirm and queue').disabled, button('Approve and queue').disabled], [false, false]);
  assert.equal(Object.keys(retained.cancelIds).length, 0, 'stale cancelIds must be pruned when origin has no blocker');
  assert.equal(unresolved.has(key), false, 'unresolved map entry must be pruned when empty');
  assert.equal(unresolved.size, 0);
  assert.deepEqual(
    { cancel: countOf('text_send_cancel'), send: countOf('text_send'), decide: countOf('text_action_decide'),
      status: countOf('text_send_status'), draftGet: countOf('text_draft_get') },
    { cancel: 1, send: 0, decide: 0, status: 3, draftGet: 1 },
  );

  hungCancel.resolve({ result: 'cancelled', intent: 'A' });
  await cancelling;
  assert.equal(unresolved.size, 0);
  assert.deepEqual(unexpected, []);
});

for (const failure of ['origin-unavailable', 'newer-blocker-status-unavailable'] as const) {
  test(`item1085-fix03: late Cancel reconciliation keeps approvals fenced when origin check fails (${failure})`, async (t) => {
    const prior = Object.getOwnPropertyDescriptor(globalThis, 'document');
    Object.defineProperty(globalThis, 'document', { configurable: true, value: { createElement: (tag: string) => new PageNode(tag) } });
    t.after(() => {
      if (prior) Object.defineProperty(globalThis, 'document', prior);
      else Reflect.deleteProperty(globalThis, 'document');
    });
    const section = new PageNode('div');
    const unresolved = new Map<string, unknown>();
    const cancelStarted = Promise.withResolvers<void>();
    const cancelGate = Promise.withResolvers<void>();
    t.after(() => cancelGate.resolve());
    const trace: { operation: string; input: Record<string, unknown> }[] = [];
    const reads: [string, string][] = [];
    const unexpected: string[] = [];
    const countOf = (op: string) => trace.filter(({ operation }) => operation === op).length;
    let aState = 'queued';
    let failNextOrigin = false;
    let cAvailable = false;
    const composer = mountSmsComposer(section, {
      source: { origin: 'conversation', thread: 'sample', source_line: 'line' },
      preview: { key, choices: [{ line: 'line', phone: 'phone', lineName: 'Fictional line', to: '+13605550131' }] },
      draft: { ...notFound, blocker: { intent: 'A' }, latest: { intent: 'A' } }, unresolved,
      isCurrent: () => true, onClose: () => {}, openOriginal: () => {},
      async call(operation: string, input: Record<string, unknown>) {
        trace.push({ operation, input });
        switch (operation) {
          case 'text_draft_save':
            return { result: 'saved', id: 'B', version: 1, digest: 'B-exact' };
          case 'text_action_list':
            return { result: 'listed', actions: [{ action: 'P', made_by_name: 'Bob' }] };
          case 'text_action_get':
            return { result: 'action', action: { key, id: 'P', version: 1, digest: 'P-exact',
              text: 'Proposed B', to: '+13605550131', line: 'line' } };
          case 'text_send_status':
            reads.push(['text_send_status', String(input.intent)]);
            if (input.intent === 'A') return statusOf('A', aState);
            if (failure === 'newer-blocker-status-unavailable' && input.intent === 'C') {
              return cAvailable ? statusOf('C', 'queued') : { result: 'unavailable' };
            }
            unexpected.push(`text_send_status:${String(input.intent)}`);
            return { result: 'unavailable' };
          case 'text_draft_get':
            reads.push(['text_draft_get', String(input.key)]);
            if (failNextOrigin) {
              failNextOrigin = false;
              if (failure === 'origin-unavailable') return { result: 'unavailable' };
              return { ...notFound, blocker: { intent: 'C' }, latest: { intent: 'C' } };
            }
            if (failure === 'newer-blocker-status-unavailable' && cAvailable) {
              return { ...notFound, blocker: { intent: 'C' }, latest: { intent: 'C' } };
            }
            return { ...notFound, blocker: aState === 'queued' ? { intent: 'A' } : undefined, latest: { intent: 'A' } };
          case 'text_send_cancel':
            cancelStarted.resolve();
            await cancelGate.promise;
            aState = 'cancelled';
            return { result: 'cancelled', intent: String(input.intent) };
          default:
            unexpected.push(operation);
            return { result: 'unavailable' };
        }
      },
    });
    t.after(() => composer.destroy());
    await composer.ready;
    assert.deepEqual(reads, [['text_send_status', 'A']]);
    const button = (label: string) => section.querySelectorAll('button').find((item) => item.textContent === label)! as PageNode & { disabled: boolean };
    const words = section.querySelector('textarea')!;
    words.value = 'Draft B preserved';
    await words.fire('input');
    await button('Review text').fire('click');
    await button('Review proposed texts').fire('click');
    await button('Review text from Bob').fire('click');

    const cancelling = button('Cancel queued text').fire('click');
    await cancelStarted.promise;
    const readsBeforeInitialCheck = reads.length;
    await button('Check send status').fire('click');
    assert.deepEqual(reads.slice(readsBeforeInitialCheck), [
      ['text_send_status', 'A'],
      ['text_draft_get', key],
    ]);

    // Check confirmed queued A (originChecked = true), cleared pending.cancel, retained R1.
    const retained = unresolved.get(key) as { cancel: unknown; cancelIds: Record<string, string> };
    assert.equal(retained.cancel, null);
    assert.equal(typeof retained.cancelIds.A, 'string');
    assert.deepEqual([button('Confirm and queue').disabled, button('Approve and queue').disabled], [true, true]);

    // Late successful Cancel reply arrives, exact status confirms A cancelled, but follow-up origin check fails.
    const readsBeforeLateCancel = reads.length;
    failNextOrigin = true;
    cancelGate.resolve();
    await cancelling;
    assert.deepEqual(
      reads.slice(readsBeforeLateCancel),
      failure === 'origin-unavailable'
        ? [['text_send_status', 'A'], ['text_draft_get', key]]
        : [['text_send_status', 'A'], ['text_draft_get', key], ['text_send_status', 'C']],
    );

    assert.match(section.textContent, /The install could not answer\. Check the saved status before sending again\./);
    assert.deepEqual([button('Confirm and queue').disabled, button('Approve and queue').disabled], [true, true],
      'both personal and proposal approvals must stay fenced when origin check fails');
    assert.equal(words.value, 'Draft B preserved');
    assert.equal(button('Check send status').hidden, false);
    assert.equal(button('Check send status').disabled, false);
    assert.deepEqual(
      { cancel: countOf('text_send_cancel'), send: countOf('text_send'), decide: countOf('text_action_decide') },
      { cancel: 1, send: 0, decide: 0 },
    );

    // Subsequent successful Check reconciles accurately.
    const readsBeforeRecoveryCheck = reads.length;
    if (failure === 'newer-blocker-status-unavailable') cAvailable = true;
    await button('Check send status').fire('click');
    assert.deepEqual(
      reads.slice(readsBeforeRecoveryCheck),
      failure === 'origin-unavailable'
        ? [['text_send_status', 'A'], ['text_draft_get', key]]
        : [['text_send_status', 'A'], ['text_draft_get', key], ['text_send_status', 'C']],
    );

    assert.equal(words.value, 'Draft B preserved');
    if (failure === 'origin-unavailable') {
      assert.match(section.textContent, /The queued text was cancelled\./);
      assert.equal(button('Cancel queued text').hidden, true);
      assert.deepEqual([button('Confirm and queue').disabled, button('Approve and queue').disabled], [false, false]);
      assert.equal(unresolved.size, 0);
    } else {
      assert.match(section.textContent, /The text is queued\. The phone has not sent it yet\./);
      assert.match(section.textContent, /Resolve the previous text before sending another\./);
      assert.equal(button('Cancel queued text').hidden, false);
      assert.equal(button('Cancel queued text').disabled, false);
      assert.deepEqual([button('Confirm and queue').disabled, button('Approve and queue').disabled], [true, true]);
    }
    assert.deepEqual(
      { cancel: countOf('text_send_cancel'), send: countOf('text_send'), decide: countOf('text_action_decide') },
      { cancel: 1, send: 0, decide: 0 },
    );
    assert.deepEqual(unexpected, []);
  });
}
