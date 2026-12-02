import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

const script = (name: string) => import(pathToFileURL(path.resolve(import.meta.dirname, '../public', name)).href);
const { bindMailPanel, changePanel, fitPanel } = await script('mail-panel.js');
const { replyByline } = await script('mail-write.js');
const { mailCache, memoryBackend } = await script('mail.js');

const room = { left: 200, top: 65, width: 900, height: 670 };
const initial = { left: 600, top: 240, width: 480, height: 460 };

test('move and resize preserve usable geometry inside Mail', () => {
  assert.deepEqual(changePanel(initial, 'move', -900, 900, room), { ...initial, left: 200, top: 275 });
  assert.deepEqual(changePanel(initial, 'se', -900, -900, room), { ...initial, width: 340, height: 350 });
  assert.deepEqual(changePanel(initial, 'nw', -900, -900, room), { left: 200, top: 65, width: 880, height: 635 });
  assert.deepEqual(changePanel(initial, 'se', 900, 900, room), { ...initial, width: 500, height: 495 });
  const small = { ...room, width: 300, height: 280 };
  assert.deepEqual(fitPanel(initial, small), small);
});

class Part {
  attrs = new Map<string, string>();
  properties = new Map<string, string>();
  listeners = new Map<string, (event: any) => void>();
  classes = new Set<string>();
  captures: number[] = [];
  readonly rect: typeof initial;
  constructor(rect = initial) { this.rect = rect; }
  classList = { toggle: (name: string, yes: boolean) => yes ? this.classes.add(name) : this.classes.delete(name), remove: (name: string) => this.classes.delete(name) };
  style = { setProperty: (name: string, value: string) => this.properties.set(name, value) };
  setAttribute(name: string, value: string) { this.attrs.set(name, value); }
  removeAttribute(name: string) { this.attrs.delete(name); }
  addEventListener(name: string, callback: (event: any) => void) { this.listeners.set(name, callback); }
  removeEventListener(name: string) { this.listeners.delete(name); }
  querySelector() { return null; }
  getBoundingClientRect() { return { ...this.rect, right: this.rect.left + this.rect.width, bottom: this.rect.top + this.rect.height }; }
  setPointerCapture(id: number) { this.captures.push(id); }
  get placed() { return ['left', 'top', 'width', 'height'].map((key) => this.properties.get(`--mail-panel-${key}`)); }
  fire(name: string, fields: Record<string, unknown> = {}) {
    let prevented = false;
    this.listeners.get(name)?.({ target: this, currentTarget: this, preventDefault: () => { prevented = true; }, ...fields });
    return prevented;
  }
}

test('pointer and keyboard changes are remembered, and full size restores the floating panel', async (t) => {
  const layout = new Part(room);
  const splitList = new Part({ ...room, left: 360 });
  let list = splitList;
  const reading = new Part(room);
  const footer = new Part({ ...room, top: room.top + room.height });
  const owner = { count: 0, focus() { this.count += 1; } };
  const win = new Part();
  const window = Object.assign(win, { innerWidth: 1100, innerHeight: 760, matchMedia: () => ({ matches: true }) });
  const doc = { activeElement: owner, querySelector: (selector: string) => ({ '[data-mail-layout]': layout, '[data-mail-list]': list, '[data-mail-reading]': reading, '[data-status-bar]': footer })[selector] };
  const unset = ['window', 'document'].map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  Object.defineProperty(globalThis, 'window', { configurable: true, value: window });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: doc });
  t.after(() => { for (const [key, prior] of unset) { if (prior) Object.defineProperty(globalThis, key, prior); else Reflect.deleteProperty(globalThis, key); } });
  const cache = mailCache(memoryBackend());
  const area = { cache, valid: () => true };
  const editor = Object.assign(new Part(), { contains: (node: unknown) => node === owner });
  const bar = new Part();
  const expand = new Part();
  const grip = new Part();
  const clear = bindMailPanel({ editor, bar, expand, handles: [['se', grip]], docked: true, area });
  assert.equal(bar.fire('pointerdown', { button: 0, pointerId: 3, clientX: 700, clientY: 250, target: { closest: () => null } }), true);
  assert.deepEqual(bar.captures, [3]);
  bar.fire('pointermove', { pointerId: 3, clientX: 630, clientY: 190 });
  bar.fire('lostpointercapture');
  assert.equal(owner.count, 1);
  assert.deepEqual(editor.placed, ['530px', '180px', '480px', '460px']);
  assert.equal(grip.fire('keydown', { key: 'ArrowRight', shiftKey: true }), true);
  assert.equal(bar.fire('keydown', { key: 'ArrowUp' }), true);
  assert.deepEqual(editor.placed, ['530px', '172px', '512px', '460px']);
  expand.fire('click');
  assert.equal(expand.attrs.get('aria-label'), 'Restore floating panel');
  assert.deepEqual(editor.placed, ['360px', '65px', '740px', '670px']);
  // At 1000–1023 px the conversation stays visible and the list has no box.
  list = new Part({ left: 0, top: 0, width: 0, height: 0 });
  for (const width of [1000, 1023]) {
    window.innerWidth = width;
    win.fire('resize');
    assert.deepEqual(editor.placed, ['200px', '65px', `${width - room.left}px`, '670px']);
  }
  list = splitList;
  window.innerWidth = 1024;
  win.fire('resize');
  assert.deepEqual(editor.placed, ['360px', '65px', '664px', '670px']);
  window.innerWidth = 1100;
  expand.fire('click');
  assert.deepEqual(editor.placed, ['530px', '172px', '512px', '460px']);
  assert.equal(expand.attrs.get('aria-label'), 'Open full size in Mail');
  await new Promise((resolve) => setImmediate(resolve));
  clear();
  const reopened = new Part();
  const close = bindMailPanel({ editor: reopened, bar: new Part(), expand: new Part(), handles: [], docked: true, area });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(reopened.placed, ['530px', '172px', '512px', '460px']);
  window.innerWidth = 920;
  win.fire('resize');
  assert.deepEqual(reopened.placed, ['408px', '172px', '512px', '460px']);
  close();
  await cache.wipe();
  assert.equal(await cache.get('compose', '', 'panel'), null);
});

test('the reply byline uses the local date and time in familiar words', () => {
  assert.equal(replyByline({ at: '2026-12-02T16:27:24', from: 'Sam Lane <sam@example.test>' }), 'On Wed, Dec 2, 2026 at 4:27 PM Sam Lane <sam@example.test> wrote:\n');
});
