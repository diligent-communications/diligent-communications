import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PageNode } from './helpers/stand-in-page.ts';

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
      preview: { choices: [{ line: 'line', phone: 'phone', lineName: 'Fictional line',
        sender_binding: 'binding', revision: 'source-version', to: '+13605550131' }] },
      isCurrent: () => true, onClose: () => {}, openOriginal: () => {},
      async call(operation: string, input: Record<string, unknown>) {
        calls.push({ operation, input });
        if (operation === 'text_draft_save') return { result: 'saved', id: 'draft', version: 1, digest: 'exact' };
        started.resolve();
        return approved.promise;
      },
    });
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
    mountSmsComposer(section, {
      source: { origin: 'conversation', thread: 'sample', source_line: 'line' },
      preview: { choices: [{ line: 'line', phone: 'phone', lineName: 'Fictional line', to: '+13605550131' }] },
      isCurrent: () => true, onClose: () => {}, openOriginal: () => {},
      async call(operation: string, input: Record<string, unknown>) {
        requests.push({ operation, input });
        switch (operation) {
          case 'text_draft_save': return { result: 'saved', id: 'personal', version: requests.filter((r) => r.operation === operation).length, digest: 'personal-digest' };
          case 'text_action_list': return { result: 'listed', actions: [{ action: 'proposal', made_by_name: 'Bob' }] };
          case 'text_action_get': return { result: 'action', action: { id: 'proposal', version: 1, digest: 'proposal-digest',
            text: 'Proposed words', to: '+13605550131', line: 'line' } };
          case 'text_action_decide': return { result: 'approved', description: 'Proposal queued.', intent: 'proposal', attempt: 'first' };
          case 'text_send_status': return { result: 'status', description: 'Proposal is queued.', state: 'queued' };
          default: throw new Error(operation);
        }
      },
    });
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
    await button('Check proposal send status').fire('click');
    assert.deepEqual(requests.at(-1), { operation: 'text_send_status', input: { intent: 'proposal' } });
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
    mountSmsComposer(section, {
      source: { origin: 'conversation', thread: 'sample', source_line: 'line' },
      preview: { choices: [{ line: 'line', phone: 'phone', lineName: 'Fictional line', to: '+13605550131' }] },
      isCurrent: () => true, onClose: () => {}, openOriginal: () => {},
      async call(operation: string, input: Record<string, unknown>) {
        calls.push({ operation, input });
        switch (operation) {
          case 'text_draft_save':
            if (calls.length === 1) return { result: 'saved', id: 'consumed', version: 3, digest: 'reviewed-digest' };
            if ('id' in input || 'version' in input) return { result: 'changed_since', description: 'The original draft was approved.' };
            return { result: 'saved', id: 'fresh', version: 1, digest: 'fresh-digest', description: 'New draft saved.' };
          case 'text_send': started.resolve(); return accepted.promise;
          case 'text_send_status': return { result: 'found', state: 'queued' };
          default: throw new Error(operation);
        }
      },
    });
    const button = (label: string) => section.querySelectorAll('button').find((item) => item.textContent === label)!;
    const status = () => section.querySelectorAll('p').find((p) => p.getAttribute('role') === 'status')!.textContent;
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
    assert.equal(status(), 'The reviewed text is queued.');
    assert.equal(button('Confirm and queue').hidden, true);
    assert.equal(button('Check send status').hidden, false);
    await button('Check send status').fire('click');
    assert.deepEqual(calls.at(-1), { operation: 'text_send_status', input: { intent: 'consumed' } });
    await button('Save draft').fire('click');
    assert.equal(calls.at(-1)!.input.text, 'Newer unsaved words');
    assert.ok(!('id' in calls.at(-1)!.input) && !('version' in calls.at(-1)!.input));
    assert.equal(status(), 'New draft saved.');
  } finally {
    if (prior) Object.defineProperty(globalThis, 'document', prior);
    else Reflect.deleteProperty(globalThis, 'document');
  }
});
