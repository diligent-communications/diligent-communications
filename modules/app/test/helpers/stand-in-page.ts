// A stand-in for the browser's page, so a test can run the screen's own script
// on the screen's own HTML and let it draw. It is test code, and it is not a
// browser: it keeps nodes, their children, attributes, classes, values and
// listeners, a form's controls and their values when the page loaded, a
// form's reset, whether a popover or dialog is open, and a node's `data-` attributes, and it
// answers the few forms of selector the script uses. It has
// no layout or real events. Focus records which attached node was focused.
// A selector it does not know makes it
// fail, so it never answers "no such node" for a question it cannot read.
// It does not apply the browser's own checks on a form, such as refusing to
// send one whose required field is empty, so what an empty required field
// does is not covered by a test that uses it.
//
// The script runs as it runs in a browser: this sets `document`, `window`,
// `location` and `fetch` for it, imports it, and the script then draws by
// itself.
//
// While a page is open, every request made through `fetch` in this process
// goes to the one test install the page was opened for, or is refused before
// anything is sent. A redirect in an answer is never followed: it is refused
// too. A refusal fails the test, while it waits for the page and again when
// the page is closed. Closing first waits until every request the page
// started has been answered or refused, body included, and until the script's
// turn after that read has run, so a draw the answer starts still has the
// page. The page's own requests carry the person's session, so this is what
// keeps that session from leaving the test install.

type Listener = (event: PageEvent) => unknown;
export type PageEvent = { type: string; target: PageNode; preventDefault(): void };

const VOID = new Set(['meta', 'link', 'input', 'br', 'hr', 'img']);

type Compound = { tag: string | null; classes: string[]; attributes: [string, string | null][] };

function compoundOf(text: string): Compound {
  // A selector with nothing in it would match every node. It is an error.
  if (text === '') {
    throw new Error('The stand-in page was given an empty selector.');
  }
  const compound: Compound = { tag: null, classes: [], attributes: [] };
  let rest = text;
  const tag = /^[a-zA-Z][a-zA-Z0-9-]*/.exec(rest);
  if (tag !== null) {
    compound.tag = tag[0].toLowerCase();
    rest = rest.slice(tag[0].length);
  }
  while (rest !== '') {
    const named = /^\.([\w-]+)/.exec(rest);
    const attribute = /^\[([\w-]+)(?:="([^"]*)")?\]/.exec(rest);
    if (named !== null) {
      compound.classes.push(named[1]!);
      rest = rest.slice(named[0].length);
    } else if (attribute !== null) {
      compound.attributes.push([attribute[1]!, attribute[2] ?? null]);
      rest = rest.slice(attribute[0].length);
    } else {
      throw new Error(`The stand-in page cannot read the selector "${text}".`);
    }
  }
  return compound;
}

export class PageNode {
  tag: string;
  attributes = new Map<string, string>();
  children: (PageNode | string)[] = [];
  parent: PageNode | null = null;
  listeners = new Map<string, Listener[]>();
  onclick: Listener | null = null;
  scrollTop = 0;
  // How many times this node's children were replaced whole: a view is drawn
  // by replacing the children of its box, so this counts its drawings.
  replaced = 0;
  #value: string | undefined;
  #focused: PageNode | null = null;

  constructor(tag: string) {
    this.tag = tag.toLowerCase();
  }

  get textContent(): string {
    return this.children.map((child) => (typeof child === 'string' ? child : child.textContent)).join('');
  }

  set textContent(text: string) {
    this.replaceChildren(String(text));
  }

  get hidden(): boolean {
    return this.attributes.has('hidden');
  }

  set hidden(hidden: boolean) {
    if (hidden) {
      this.attributes.set('hidden', '');
    } else {
      this.attributes.delete('hidden');
    }
  }

  // What a control holds: what was typed into it, or else what it was made
  // with. A list of choices holds its chosen option. A date control holds a
  // date only as a browser's does, a real day from the year 1, and is empty
  // given anything else.
  get value(): string {
    if (this.tag === 'input' && this.attributes.get('type') === 'date') {
      const held = this.#value ?? this.attributes.get('value') ?? '';
      const day = new Date(`${held}T00:00:00Z`);
      const real = /^\d{4}-\d{2}-\d{2}$/.test(held) && !held.startsWith('0000-') && !Number.isNaN(day.getTime()) && day.toISOString().slice(0, 10) === held;
      return real ? held : '';
    }
    if (this.#value !== undefined) {
      return this.#value;
    }
    if (this.tag === 'select') {
      const options = this.querySelectorAll('option');
      return (options.find((option) => option.attributes.has('selected')) ?? options[0])?.attributes.get('value') ?? '';
    }
    return this.attributes.get('value') ?? '';
  }

  set value(value: string) {
    this.#value = String(value);
  }

  // What a control holds when the page loads: its `value` attribute, or a
  // text area's own text.
  get defaultValue(): string {
    return this.tag === 'textarea' ? this.textContent : (this.attributes.get('value') ?? '');
  }

  // A form's reset, as in a browser: each of its controls holds again what it
  // held when the page loaded. A list of choices holds its chosen option.
  reset(): void {
    for (const control of this.elements) {
      control.#value = undefined;
    }
  }

  // A popover, such as the sheet of "more": whether it is open is all that is kept.
  popoverOpen = false;

  showPopover(): void {
    this.popoverOpen = true;
  }

  hidePopover(): void {
    this.popoverOpen = false;
  }

  get open(): boolean {
    return this.attributes.has('open');
  }

  set open(open: boolean) {
    if (open) {
      this.attributes.set('open', '');
    } else {
      this.attributes.delete('open');
    }
  }

  showModal(): void {
    this.open = true;
  }

  close(): void {
    this.open = false;
  }

  get classList(): { add(name: string): void; contains(name: string): boolean } {
    const names = (): string[] => (this.attributes.get('class') ?? '').split(/\s+/).filter(Boolean);
    return {
      add: (name) => void this.attributes.set('class', [...new Set([...names(), name])].join(' ')),
      contains: (name) => names().includes(name),
    };
  }

  // A node's `data-` attributes by their names in camel case, as in a browser.
  get dataset(): Record<string, string | undefined> {
    const name = (key: string): string => `data-${key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`;
    return new Proxy({} as Record<string, string | undefined>, {
      get: (_kept, key) => (typeof key === 'string' ? this.attributes.get(name(key)) : undefined),
      set: (_kept, key, value) => {
        this.attributes.set(name(String(key)), String(value));
        return true;
      },
      has: (_kept, key) => typeof key === 'string' && this.attributes.has(name(key)),
    });
  }

  // The controls of a form, as a form's `elements` holds them. A control's
  // name and type are its attributes here.
  get elements(): PageNode[] & { namedItem(name: string): PageNode | null } {
    const controls = ['input', 'select', 'textarea', 'button'].flatMap((tag) => this.querySelectorAll(tag));
    return Object.assign(controls, {
      namedItem: (name: string) => controls.find((control) => control.name === name || control.getAttribute('id') === name) ?? null,
    });
  }

  get name(): string {
    return this.attributes.get('name') ?? '';
  }

  get type(): string {
    return this.attributes.get('type') ?? '';
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, String(value));
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }

  remove(): void {
    if (this.parent !== null) {
      this.parent.children = this.parent.children.filter((child) => child !== this);
      this.parent = null;
    }
  }

  append(...items: (PageNode | string)[]): void {
    for (const item of items) {
      if (item instanceof PageNode && item.tag === '#document-fragment') {
        this.append(...item.children.splice(0));
        continue;
      }
      if (typeof item !== 'string') {
        item.remove();
        item.parent = this;
      }
      this.children.push(item);
    }
  }

  prepend(...items: (PageNode | string)[]): void {
    const after = this.children;
    this.children = [];
    this.append(...items);
    this.children.push(...after.filter((child) => !items.includes(child)));
  }

  replaceChildren(...items: (PageNode | string)[]): void {
    for (const child of this.children) {
      if (typeof child !== 'string') {
        child.parent = null;
      }
    }
    this.children = [];
    this.append(...items);
    this.replaced += 1;
  }

  // As in a browser, a node that is on no page has nothing put after it, and
  // what is put after a node goes before its first next sibling that is not
  // one of the items, each item first leaving the parent it had.
  after(...items: (PageNode | string)[]): void {
    const { parent } = this;
    if (parent === null) {
      return;
    }
    // As a browser moves each node as it gathers the items, a node given more
    // than once ends up only where it was given last. Words are each kept.
    const placed = items.filter((item, index) => typeof item === 'string' || items.lastIndexOf(item) === index);
    const nodes = placed.filter((item): item is PageNode => typeof item !== 'string');
    const moving = (child: PageNode | string) => typeof child !== 'string' && nodes.includes(child);
    let next = parent.children.indexOf(this) + 1;
    while (next < parent.children.length && moving(parent.children[next]!)) {
      next += 1;
    }
    // Where that sibling will be once the items have left this parent.
    const at = parent.children.slice(0, next).filter((child) => !moving(child)).length;
    for (const node of nodes) {
      node.remove();
    }
    parent.children.splice(at, 0, ...placed);
    for (const node of nodes) {
      node.parent = parent;
    }
  }

  // As in a browser, a node that is on no page is replaced by nothing.
  replaceWith(other: PageNode): void {
    const { parent } = this;
    if (parent === null) {
      return;
    }
    other.remove();
    parent.children = parent.children.map((child) => (child === this ? other : child));
    other.parent = parent;
    this.parent = null;
  }

  addEventListener(type: string, listener: Listener): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  get activeElement(): PageNode | null {
    let node = this.#focused;
    while (node?.parent) {
      node = node.parent;
    }
    return node === this ? this.#focused : null;
  }

  get isConnected(): boolean {
    let root: PageNode = this;
    while (root.parent) root = root.parent;
    return root.tag === '#document';
  }

  contains(node: PageNode | null): boolean {
    for (let current = node; current !== null; current = current.parent) {
      if (current === this) return true;
    }
    return false;
  }

  focus(): void {
    let root: PageNode = this;
    while (root.parent) {
      root = root.parent;
    }
    if (root.tag === '#document') {
      root.#focused = this;
    }
  }

  scrollIntoView(): void {}

  matches(selector: string): boolean {
    if (selector === ':popover-open') return this.popoverOpen;
    return selector.split(',').some((part) => this.#matches(compoundOf(part.trim())));
  }

  #matches(compound: Compound): boolean {
    return (
      (compound.tag === null || compound.tag === this.tag) &&
      compound.classes.every((name) => this.classList.contains(name)) &&
      compound.attributes.every(([name, value]) => this.attributes.has(name) && (value === null || this.attributes.get(name) === value))
    );
  }

  // Selectors of this form only: a tag, classes and attributes, written
  // together, and such parts with spaces between them for "somewhere inside".
  querySelectorAll(selector: string): PageNode[] {
    // A space inside the brackets of an attribute is part of its value.
    const chains = selector.split(/,(?![^[]*\])/).map((part) => part.trim().split(/\s+(?![^[]*\])/).map(compoundOf));
    const matches = (child: PageNode, chain: Compound[]): boolean => {
      if (!child.#matches(chain.at(-1)!)) return false;
      let above = child.parent;
      let left = chain.length - 2;
      while (left >= 0 && above !== null && above !== this.parent) {
        if (above.#matches(chain[left]!)) left -= 1;
        above = above.parent;
      }
      return left < 0;
    };
    const found: PageNode[] = [];
    const visit = (node: PageNode): void => {
      for (const child of node.children) {
        if (typeof child === 'string') continue;
        if (chains.some((chain) => matches(child, chain))) found.push(child);
        visit(child);
      }
    };
    visit(this);
    return found;
  }

  querySelector(selector: string): PageNode | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  // The nearest node, this one or one above it, that one of the selectors
  // names: each a tag, classes and attributes written together, with commas
  // between them.
  closest(selectors: string): PageNode | null {
    const any = selectors.split(',').map((one) => compoundOf(one.trim()));
    for (let node: PageNode | null = this; node !== null; node = node.parent) {
      const here = node;
      if (any.some((compound) => here.#matches(compound))) {
        return here;
      }
    }
    return null;
  }

  // What a test does to a node: every listener for the event is called, as a
  // tap or a keystroke would call it, and what they return is waited for.
  // `more` is what else the event carries, such as a key's `key`.
  async fire(type: string, more: Record<string, unknown> = {}): Promise<void> {
    const event: PageEvent = { preventDefault: () => {}, ...more, type, target: (more.target as PageNode | undefined) ?? this };
    const called = [...(this.listeners.get(type) ?? []), ...(type === 'click' && this.onclick !== null ? [this.onclick] : [])];
    await Promise.all(called.map((listener) => listener(event)));
  }
}

// The page's HTML as nodes. The page holds plain tags, attributes in double
// quotes, text and comments, and nothing else.
function parse(html: string): PageNode {
  const root = new PageNode('#document');
  const open: PageNode[] = [root];
  const token = /<!--[\s\S]*?-->|<!doctype[^>]*>|<\/([a-zA-Z0-9]+)\s*>|<([a-zA-Z0-9]+)((?:\s+[^\s=<>/]+(?:="[^"]*")?)*)\s*(\/?)>|([^<]+)/gi;
  let end = 0;
  for (const match of html.matchAll(token)) {
    if (match.index !== end) {
      throw new Error(`The stand-in page cannot read the HTML at ${end}.`);
    }
    end = match.index + match[0].length;
    const [, closed, opened, attributes, selfClosed, text] = match;
    if (closed !== undefined) {
      if (open.pop()?.tag !== closed.toLowerCase()) {
        throw new Error(`The stand-in page found </${closed}> where it was not open.`);
      }
    } else if (opened !== undefined) {
      const node = new PageNode(opened);
      for (const [, name, value] of (attributes ?? '').matchAll(/([^\s=]+)(?:="([^"]*)")?/g)) {
        node.attributes.set(name!, value ?? '');
      }
      open.at(-1)!.append(node);
      if (!VOID.has(node.tag) && selfClosed === '') {
        open.push(node);
      }
    } else if (text !== undefined && text.trim() !== '') {
      open.at(-1)!.append(text);
    }
  }
  if (end !== html.length || open.length !== 1) {
    throw new Error('The stand-in page could not read the HTML to its end.');
  }
  return root;
}

export type StandInPage = {
  document: PageNode;
  // Moves the page to another address after `#`, as a link or the address bar
  // would. The script then draws by itself: wait for that with `until`.
  go(hash: string): void;
  // Changes the address within one task, then delivers the queued hashchange events.
  goTogether(...hashes: string[]): void;
  // Tells the page its width changed, as a browser does when the screen
  // crosses a width the page asked about: each listener the script added to
  // what `matchMedia` gave it hears a change when its query now answers
  // otherwise than it did, and the promise settles when each has returned.
  // What the queries now answer is what `media` says.
  mediaChanged(): Promise<void>;
  // Waits until `check` holds, looking again every few milliseconds. It waits
  // for the thing itself and never for a length of time: if the thing has not
  // come in 60 seconds it fails, saying what it waited for. Requests still
  // finishing do not move that limit.
  until(check: () => boolean, what: string): Promise<void>;
  // Makes the answer to the script's next call of `operation` wait. `reached`
  // settles when that answer has arrived and is waiting. If no such call is
  // answered within `within` milliseconds, 60 seconds unless given, `reached`
  // fails, saying what it waited for, and nothing is held any more. Several
  // operations may be held at once; a second hold of one operation replaces
  // the first.
  // With `when`, only a call whose input it takes is held. Use 'before send'
  // to hold the original request before it reaches the install.
  hold(operation: string, within?: number, when?: (input: Record<string, any>) => boolean, timing?: 'reply' | 'before send'): { reached: Promise<void>; release(): void };
  // Changes the install's answer to the script's next call of `operation`,
  // once, before the script reads it: an answer the test install cannot be
  // made to give, such as a change Gmail reports or a conversation gone.
  // With `when`, only a call whose input it takes; with `times`, that many
  // calls, until `stop`. With `unsent`, the call is never sent to the
  // install: `change` is handed an empty answer and makes the whole of it,
  // as when Gmail made no change at all.
  rewrite(operation: string, change: (answer: Record<string, any>) => Record<string, any>, options?: { when?: (input: Record<string, any>) => boolean; times?: number; unsent?: boolean }): { stop(): void };
  // Hands the window's listeners of `type` this event, as the browser would,
  // and settles when each has returned.
  windowEvent(type: string, event: unknown): Promise<void>;
  // What the script threw outside any call the test made, such as a redraw that failed.
  failures: unknown[];
  // Each request that was refused: one that was not for the test install,
  // and one whose answer was a redirect. A test that waits with `until` fails
  // as soon as there is one.
  refused: string[];
  // How many requests were sent on to the test install.
  sent(): number;
  // Each call the script made, in order: the operation and what it sent.
  requests: { operation: string; input: unknown }[];
  // Waits until the page is quiet: no request it started is still in the
  // air, and none was started, for a tenth of a second, so what the script
  // does with its last answers is done. It is how a test sees that a late
  // answer was let go, which no drawing marks. It fails after 60 seconds,
  // counted from when the wait began. The limit does not move.
  idle(): Promise<void>;
  // Waits until every request the page started has been answered or refused,
  // body included, and the script's turn after that read has run, for at most
  // `within` milliseconds, 10 seconds unless given. Then it puts back what
  // the page set, and fails if a request was still unanswered, or if any
  // request was refused while the page was open, the ones refused during the
  // wait included.
  close(within?: number): Promise<void>;
};

let opened = 0;

// Where a request goes, when it goes to the install at `origin`: the address
// in full. Anything else is refused here, before a request is made. A request
// may be a path, as the screen's script sends, an address in full, a URL, or a
// `Request`. What counts is where it resolves, so a path that resolves to
// another host, such as one that starts with two slashes, is refused too.
export function ownRequest(target: unknown, origin: string): URL {
  const given = typeof target === 'string' ? target : target instanceof URL ? target.href : target instanceof Request ? target.url : null;
  let url: URL | null = null;
  if (given !== null) {
    try {
      url = new URL(given, origin);
    } catch {
      url = null;
    }
  }
  if (url === null || url.origin !== new URL(origin).origin || !['http:', 'https:'].includes(url.protocol)) {
    throw new Error(`The stand-in page refused a request to ${given === null ? 'something that is not an address' : JSON.stringify(given)}: it sends only to the test install at ${origin}.`);
  }
  return url;
}

// Opens the page: the screen's HTML, with the screen's script run on it,
// against the test install at `origin`. A request the script makes is a path.
// It is sent to that install with `headers` added, which is what a browser
// adds to a request from the install's own page: its origin and the cookie of
// the person's session.
//
// `cookies`, when given, keeps what each answer sets, as a browser would.
// `media`, when given, answers the screen's questions about its width, as
// `matchMedia` does in a browser: true when the query holds, and keeps the
// listeners the script adds for a change, which `mediaChanged` fires. Without
// it the page has no `matchMedia`, as the screen allows for. `window` adds anything
// else the page's window holds, such as a stand-in for the grid component.
export async function openPage(options: {
  html: string;
  script: URL;
  hash: string;
  origin: string;
  headers(): Record<string, string>;
  media?: (query: string) => boolean;
  window?: Record<string, unknown>;
  // Observe a full navigation without following it.
  navigate?: (address: string) => void;
  // Given, it is handed the cookies each answer to the script's own request
  // sets, as a browser keeps them for the page.
  cookies?: (setCookies: string[]) => void;
}): Promise<StandInPage> {
  const root = parse(options.html);
  const body = root.querySelector('body')!;
  const document = Object.assign(root, {
    body,
    documentElement: root.querySelector('html')!,
    createElement: (tag: string) => new PageNode(tag),
    createTextNode: (words: string) => words,
    createElementNS: (_space: string, tag: string) => new PageNode(tag),
    createDocumentFragment: () => new PageNode('#document-fragment'),
    getElementById: (id: string) => root.querySelector(`[id="${id}"]`),
  });

  const hashListeners: ((event: { oldURL: string; newURL: string }) => unknown)[] = [];
  // The window's other listeners, such as for a frame's message, which a test
  // hands an event with `windowEvent`.
  const windowListeners: { type: string; listener: (event?: unknown) => unknown }[] = [];
  let hash = options.hash;
  let queuedHashes: { oldURL: string; newURL: string }[] | null = null;
  const failures: unknown[] = [];
  const location = {
    ...(options.navigate === undefined ? {} : { origin: options.origin, assign: options.navigate }),
    replace(next: string) { this.hash = next; },
    get hash() {
      return hash;
    },
    set hash(next: string) {
      if (next !== hash) {
        const event = { oldURL: options.origin + '/' + hash, newURL: options.origin + '/' + next };
        hash = next;
        if (queuedHashes) queuedHashes.push(event);
        else for (const listener of hashListeners) listener(event);
      }
    },
  };
  // The listeners the script added to what `matchMedia` gave it, each with
  // its query and what that query answered when it last heard.
  const mediaListeners: { query: string; listener: () => unknown; was: boolean }[] = [];
  const window = {
    location,
    scrollTo: () => {},
    addEventListener: (type: string, listener: (event?: unknown) => unknown) => {
      if (type === 'hashchange') {
        hashListeners.push(listener);
      } else {
        windowListeners.push({ type, listener });
      }
    },
    ...(options.media === undefined
      ? {}
      : {
          matchMedia: (query: string) => ({
            get matches() {
              return options.media!(query);
            },
            addEventListener: (type: string, listener: () => unknown) => {
              if (type === 'change') {
                mediaListeners.push({ query, listener, was: options.media!(query) });
              }
            },
          }),
        }),
    ...options.window,
  };

  // The holds still waiting for their call: one for each operation at most.
  let waiting: { operation: string; when(input: Record<string, any>): boolean; timing: 'reply' | 'before send'; arrive(): void; gate: Promise<void> }[] = [];
  function takeHold(target: unknown, input: Record<string, any>, timing: 'reply' | 'before send', signal?: AbortSignal | null) {
    if (typeof target !== 'string' || !target.startsWith('/')) return undefined;
    const mine = waiting.find((one) => one.timing === timing && target.endsWith(`/${one.operation}`) && one.when(input));
    if (mine !== undefined) {
      waiting = waiting.filter((one) => one !== mine);
      mine.arrive();
    }
    if (mine === undefined || !signal) return mine?.gate;
    // A test hold delays delivery to the app, like an unanswered fetch.
    return new Promise<void>((resolve, reject) => {
      if (signal.aborted) {
        reject(signal.reason);
        return;
      }
      const abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      void mine.gate.then(() => {
        signal.removeEventListener('abort', abort);
        resolve();
      });
    });
  }
  // Answers the test changes, one each, before the script reads them.
  let rewrites: { operation: string; when(input: Record<string, any>): boolean; times: number; unsent: boolean; change(answer: Record<string, any>): Record<string, any> }[] = [];
  // A fetch of its own, listed in host's routes test: while the page is open,
  // the page's fetch stands in for the runtime's, so the runtime's is kept
  // here, and every request is sent with redirects not followed.
  const realFetch = globalThis.fetch;
  const realSetTimeout = globalThis.setTimeout;
  const realSetInterval = globalThis.setInterval;
  const pageIntervals: ReturnType<typeof setInterval>[] = [];
  const timers: ReturnType<typeof setTimeout>[] = [];
  const scriptPath = options.script.href;
  const refused: string[] = [];
  const requests: { operation: string; input: unknown }[] = [];
  let sent = 0;
  let pageOpen = true;
  // The script takes a failed request as an install that did not answer, so
  // each refusal is also noted, for the test to fail on.
  const refuse = (refusal: Error): never => {
    refused.push(refusal.message);
    throw refusal;
  };
  const send = async (target: unknown, init?: RequestInit): Promise<Response> => {
    // Every request goes to the test install or is refused, before anything
    // is sent.
    let url: URL;
    try {
      url = ownRequest(target, options.origin);
    } catch (refusal) {
      return refuse(refusal as Error);
    }
    // What is sent is the address that was checked, never what was given.
    // A path is the script's, and the person's session is added to it. A
    // request that is not a path is the test's own, to the same install: it
    // goes with what the test gave it. No redirect is followed.
    const given =
      typeof target === 'string' && target.startsWith('/')
        ? new Request(url, { ...init, headers: { ...(init?.headers as Record<string, string> | undefined), ...options.headers() } })
        : new Request(new Request(url, target instanceof Request ? target : undefined), init);
    sent += 1;
    if (typeof target === 'string' && target.startsWith('/')) {
      let input: unknown = null;
      try {
        input = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
      } catch {
        input = init?.body ?? null;
      }
      requests.push({ operation: url.pathname.split('/').pop() ?? '', input });
    }
    let asked: Record<string, any> = {};
    try {
      asked = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
    } catch {
      asked = {};
    }
    const before = takeHold(target, asked, 'before send', init?.signal);
    if (before !== undefined) await before;
    const unsent = typeof target === 'string' && target.startsWith('/') && rewrites.some((one) => one.unsent && target.endsWith(`/${one.operation}`) && one.when(asked));
    const response = unsent ? new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }) : await realFetch(new Request(given, { redirect: 'manual' }));
    // The app never redirects. A redirect is refused, and not followed. Here
    // a redirect not followed comes back as itself, with its own status.
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      await response.body?.cancel();
      return refuse(new Error(`The stand-in page refused to follow a redirect from ${url.href} to ${JSON.stringify(response.headers.get('location'))}: it never follows one.`));
    }
    if (typeof target !== 'string' || !target.startsWith('/')) {
      return response;
    }
    options.cookies?.(response.headers.getSetCookie());
    let answered = response;
    let input: Record<string, any> = {};
    try {
      input = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
    } catch {
      input = {};
    }
    const rewrite = rewrites.find((one) => target.endsWith(`/${one.operation}`) && one.when(input));
    if (rewrite !== undefined) {
      rewrite.times -= 1;
      if (rewrite.times <= 0) {
        rewrites = rewrites.filter((one) => one !== rewrite);
      }
      answered = new Response(JSON.stringify(rewrite.change(await response.json())), { status: response.status, headers: { 'content-type': 'application/json' } });
    } else if (response.body !== null) {
      // Read the body before the answer is handed to the script, and before a
      // hold, so a slow body is part of this request and a held answer is not
      // left unread. The script then reads a body that is already here.
      const text = await response.text();
      const headers = new Headers(response.headers);
      headers.delete('content-encoding');
      headers.delete('content-length');
      answered = new Response(text, { status: response.status, statusText: response.statusText, headers });
    }
    const reply = takeHold(target, input, 'reply', init?.signal);
    if (reply !== undefined) await reply;
    return answered;
  };
  // Every request the page started that has not yet been answered or
  // refused, with where it was going, and the turn after its body is read.
  // Closing the page waits for these.
  const inAir = new Map<Promise<unknown>, string>();
  const track = (work: Promise<unknown>, label: string): void => {
    inAir.set(work, label);
    const done = (): void => void inAir.delete(work);
    void work.then(done, done);
  };
  const labelOf = (target: unknown): string => (target instanceof Request ? target.url : target instanceof URL ? target.href : String(target));
  const pageFetch = ((target: unknown, init?: RequestInit) => {
    const label = labelOf(target);
    const fromScript = (new Error().stack ?? '').includes(scriptPath);
    // The turn after the answer is read is part of the request: the script
    // draws on that turn, and the page is still there for it. Once the page
    // is closed, a script that was still waiting is not resumed: its answer
    // would be drawn on whatever page this process opened next.
    const request = send(target, init).then(
      (response) => {
        if (!pageOpen) {
          if (fromScript) {
            // Teardown has started. This answer belongs to the closed page,
            // and it is that page's failure. The script is not resumed, so
            // it cannot draw on the page this process opens next.
            failures.push(new Error(`The stand-in page was already closed when an answer arrived for ${label}.`));
            return new Promise<Response>(() => {});
          }
          return response;
        }
        track(new Promise<void>((resolve) => realSetTimeout(resolve, 0)), label);
        return response;
      },
      (error: unknown) => {
        if (!pageOpen && fromScript) {
          failures.push(error instanceof Error ? error : new Error(String(error)));
          return new Promise<Response>(() => {});
        }
        throw error;
      },
    );
    track(request, label);
    return request;
  }) as typeof fetch;
  const onRejection = (reason: unknown): void => void failures.push(reason);

  Object.assign(globalThis, { document, window, location, fetch: pageFetch });
  // A timer the script sets is ended when the page closes, so a notice that
  // would hide itself in a few seconds does not keep the test waiting, and
  // one that does fire after the close does nothing. Everything a caller
  // hands a timer is handed on: other code in this process sets timers too,
  // with more than a handler and a delay.
  globalThis.setTimeout = ((...all: unknown[]) => {
    const fromScript = (new Error().stack ?? '').includes(scriptPath);
    if (fromScript && typeof all[0] === 'function') {
      const run = all[0] as (...args: unknown[]) => unknown;
      all[0] = (...args: unknown[]) => {
        if (pageOpen) {
          return run(...args);
        }
      };
    }
    const timer = (realSetTimeout as unknown as (...given: unknown[]) => ReturnType<typeof setTimeout>)(...all);
    if (fromScript) {
      timers.push(timer);
    }
    return timer;
  }) as unknown as typeof setTimeout;
  globalThis.setInterval = ((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
    if (!(new Error().stack ?? '').includes(scriptPath)) return realSetInterval(callback, delay, ...args);
    const interval = realSetInterval((...tickArgs: unknown[]) => {
      if (pageOpen) callback(...tickArgs);
    }, delay, ...args);
    pageIntervals.push(interval);
    return interval;
  }) as typeof setInterval;
  process.on('unhandledRejection', onRejection);

  async function until(check: () => boolean, what: string): Promise<void> {
    const started = Date.now();
    while (!check()) {
      if (refused.length > 0) {
        throw new Error(`${refused[0]} The test was waiting for ${what}.`);
      }
      if (failures.length > 0) {
        throw new Error(`The script failed while the test waited for ${what}.`, { cause: failures[0] });
      }
      if (Date.now() - started > 60_000) {
        throw new Error(`The stand-in page waited 60 seconds for ${what}.`);
      }
      await new Promise((resolve) => realSetTimeout(resolve, 5));
    }
  }

  opened += 1;
  await import(`${scriptPath}?page=${opened}`);

  return {
    document,
    failures,
    refused,
    requests,
    sent: () => sent,
    until,
    async idle() {
      const started = Date.now();
      let quiet = 0;
      let before = sent;
      while (quiet < 5) {
        if (Date.now() - started > 60_000) {
          throw new Error('The stand-in page waited 60 seconds for the page to be quiet.');
        }
        await new Promise((resolve) => realSetTimeout(resolve, 20));
        quiet = inAir.size === 0 && sent === before ? quiet + 1 : 0;
        before = sent;
      }
    },
    go(next) {
      location.hash = next;
    },
    goTogether(...hashes) {
      const events: NonNullable<typeof queuedHashes> = [];
      queuedHashes = events;
      try {
        for (const next of hashes) location.hash = next;
      } finally {
        queuedHashes = null;
      }
      for (const event of events) for (const listener of hashListeners) listener(event);
    },
    async windowEvent(type, event) {
      for (const one of windowListeners.filter((listener) => listener.type === type)) {
        await one.listener(event);
      }
    },
    async mediaChanged() {
      const changed = mediaListeners.filter((one) => options.media!(one.query) !== one.was);
      for (const one of changed) {
        one.was = !one.was;
      }
      await Promise.all(changed.map((one) => one.listener()));
    },
    rewrite(operation, change, { when = () => true, times = 1, unsent = false } = {}) {
      const mine = { operation, when, times, unsent, change };
      rewrites.push(mine);
      return {
        stop() {
          rewrites = rewrites.filter((one) => one !== mine);
        },
      };
    },
    hold(operation, within = 60_000, when = () => true, timing = 'reply') {
      let arrive!: () => void;
      let release!: () => void;
      const arrived = new Promise<void>((resolve) => (arrive = resolve));
      const gate = new Promise<void>((resolve) => (release = resolve));
      const mine = { operation, when, timing, arrive, gate };
      waiting = [...waiting.filter((one) => one.operation !== operation), mine];
      // The wait has a deadline. When it passes, the hold is taken away, so a
      // later call is not held by a wait that has already failed.
      const reached = new Promise<void>((resolve, reject) => {
        const deadline = realSetTimeout(() => {
          waiting = waiting.filter((one) => one !== mine);
          reject(new Error(`The stand-in page waited ${within} milliseconds for the answer to ${operation}.`));
        }, within);
        void arrived.then(() => {
          clearTimeout(deadline);
          resolve();
        });
      });
      return { reached, release };
    },
    async close(within = 10_000) {
      const stopTimers = (): void => {
        for (const timer of timers.splice(0)) {
          clearTimeout(timer);
        }
        for (const interval of pageIntervals.splice(0)) {
          clearInterval(interval);
        }
      };
      stopTimers();
      // Every request the page started is waited for until it is answered or
      // refused, body included, and the turn after that read has run, with
      // the page's own fetch still in place, so a redirect that comes back
      // after the close began is refused like any other. The wait has a deadline.
      const deadline = Date.now() + within;
      while (Date.now() < deadline) {
        if (inAir.size > 0) {
          let timer: ReturnType<typeof setTimeout> | undefined;
          await Promise.race([Promise.allSettled([...inAir.keys()]), new Promise((resolve) => (timer = realSetTimeout(resolve, Math.max(0, deadline - Date.now()))))]);
          clearTimeout(timer);
          continue;
        }
        const seen = sent;
        const pending = timers.length;
        await new Promise((resolve) => realSetTimeout(resolve, 0));
        if (inAir.size === 0 && sent === seen && timers.length === pending) {
          break;
        }
      }
      stopTimers();
      pageOpen = false;
      const unsettled = [...inAir.values()];
      process.off('unhandledRejection', onRejection);
      globalThis.fetch = realFetch;
      globalThis.setTimeout = realSetTimeout;
      globalThis.setInterval = realSetInterval;
      for (const name of ['document', 'window', 'location']) {
        delete (globalThis as unknown as Record<string, unknown>)[name];
      }
      if (unsettled.length > 0) {
        throw new Error(`The stand-in page waited ${within} milliseconds, when it was closed, for ${unsettled.length} request${unsettled.length === 1 ? '' : 's'} still in the air: ${unsettled.join(', ')}.`);
      }
      // A refusal fails the test even when the script turned it into an
      // ordinary answer and nothing waited while it happened.
      if (refused.length > 0) {
        throw new Error(`The stand-in page refused ${refused.length} request${refused.length === 1 ? '' : 's'} while it was open. The first: ${refused[0]}`);
      }
    },
  };
}
