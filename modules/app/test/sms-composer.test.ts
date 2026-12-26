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
