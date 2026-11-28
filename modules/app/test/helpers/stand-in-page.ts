// A stand-in for the browser's page, so a test can run the screen's own script
// on the screen's own HTML and let it draw. It is test code, and it is not a
// browser: it keeps nodes, their children, attributes, classes, values and
// listeners, and it answers the few forms of selector the script uses. It has
// no layout, no focus and no real events. A selector it does not know makes it
// fail, so it never answers "no such node" for a question it cannot read.
//
// The script runs as it runs in a browser: this sets `document`, `window`,
// `location` and `fetch` for it, imports it, and the script then draws by
// itself. Its requests go where the test sends them.

type Listener = (event: PageEvent) => unknown;
export type PageEvent = { type: string; target: PageNode; preventDefault(): void };

const VOID = new Set(['meta', 'link', 'input', 'br', 'hr', 'img']);

type Compound = { tag: string | null; classes: string[]; attributes: [string, string | null][] };

function compoundOf(text: string): Compound {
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
  // How many times this node's children were replaced whole: a view is drawn
  // by replacing the children of its box, so this counts its drawings.
  replaced = 0;
  #value: string | undefined;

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
  // with. A list of choices holds its chosen option.
  get value(): string {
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

  get classList(): { add(name: string): void; contains(name: string): boolean } {
    const names = (): string[] => (this.attributes.get('class') ?? '').split(/\s+/).filter(Boolean);
    return {
      add: (name) => void this.attributes.set('class', [...new Set([...names(), name])].join(' ')),
      contains: (name) => names().includes(name),
    };
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, String(value));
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
      if (typeof item !== 'string') {
        item.remove();
        item.parent = this;
      }
      this.children.push(item);
    }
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

  focus(): void {}

  scrollIntoView(): void {}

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
    const chain = selector.trim().split(/\s+(?![^[]*\])/).map(compoundOf);
    const found: PageNode[] = [];
    const visit = (node: PageNode): void => {
      for (const child of node.children) {
        if (typeof child === 'string') {
          continue;
        }
        if (child.#matches(chain.at(-1)!)) {
          let above: PageNode | null = child.parent;
          let left = chain.length - 2;
          while (left >= 0 && above !== null && above !== this.parent) {
            if (above.#matches(chain[left]!)) {
              left -= 1;
            }
            above = above.parent;
          }
          if (left < 0) {
            found.push(child);
          }
        }
        visit(child);
      }
    };
    visit(this);
    return found;
  }

  querySelector(selector: string): PageNode | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  // What a test does to a node: every listener for the event is called, as a
  // tap or a keystroke would call it, and what they return is waited for.
  async fire(type: string): Promise<void> {
    const event: PageEvent = { type, target: this, preventDefault: () => {} };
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
  // Waits until `check` holds, looking again every few milliseconds. It waits
  // for the thing itself and never for a length of time: if the thing has not
  // come in 60 seconds it fails, saying what it waited for.
  until(check: () => boolean, what: string): Promise<void>;
  // Makes the answer to the script's next call of `operation` wait.
  hold(operation: string): { reached: Promise<void>; release(): void };
  // What the script threw outside any call the test made, such as a redraw that failed.
  failures: unknown[];
  close(): void;
};

let opened = 0;

// Opens the page: the screen's HTML, with the screen's script run on it. The
// script's requests are handed to `send`, with the path and what the script
// built, as a browser would send them to the page's own install.
export async function openPage(options: { html: string; script: URL; hash: string; send(path: string, init: RequestInit): Promise<Response> }): Promise<StandInPage> {
  const root = parse(options.html);
  const body = root.querySelector('body')!;
  const document = Object.assign(root, {
    body,
    createElement: (tag: string) => new PageNode(tag),
    createElementNS: (_space: string, tag: string) => new PageNode(tag),
    getElementById: (id: string) => root.querySelector(`[id="${id}"]`),
  });

  const hashListeners: (() => unknown)[] = [];
  let hash = options.hash;
  const failures: unknown[] = [];
  const location = {
    get hash() {
      return hash;
    },
    set hash(next: string) {
      if (next !== hash) {
        hash = next;
        for (const listener of hashListeners) {
          listener();
        }
      }
    },
  };
  const window = {
    location,
    scrollTo: () => {},
    addEventListener: (type: string, listener: () => unknown) => {
      if (type === 'hashchange') {
        hashListeners.push(listener);
      }
    },
  };

  let waiting: { operation: string; arrive(): void; gate: Promise<void> } | undefined;
  const realFetch = globalThis.fetch;
  const realSetTimeout = globalThis.setTimeout;
  const timers: ReturnType<typeof setTimeout>[] = [];
  const scriptPath = options.script.href;
  const pageFetch = (async (target: unknown, init?: RequestInit) => {
    // Only the page's own requests, which are paths. Anything else is not the script's.
    if (typeof target !== 'string' || !target.startsWith('/')) {
      return realFetch(target as Parameters<typeof fetch>[0], init);
    }
    const response = await options.send(target, init ?? {});
    const mine = waiting;
    if (mine !== undefined && target.endsWith(`/${mine.operation}`)) {
      waiting = undefined;
      mine.arrive();
      await mine.gate;
    }
    return response;
  }) as typeof fetch;
  const onRejection = (reason: unknown): void => void failures.push(reason);

  Object.assign(globalThis, { document, window, location, fetch: pageFetch });
  // A timer the script sets is ended when the page closes, so a notice that
  // would hide itself in a few seconds does not keep the test waiting.
  // Everything a caller hands a timer is handed on: other code in this
  // process sets timers too, with more than a handler and a delay.
  globalThis.setTimeout = ((...all: unknown[]) => {
    const timer = (realSetTimeout as (...given: unknown[]) => ReturnType<typeof setTimeout>)(...all);
    if ((new Error().stack ?? '').includes(scriptPath)) {
      timers.push(timer);
    }
    return timer;
  }) as typeof setTimeout;
  process.on('unhandledRejection', onRejection);

  async function until(check: () => boolean, what: string): Promise<void> {
    const started = Date.now();
    while (!check()) {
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
    until,
    go(next) {
      location.hash = next;
    },
    hold(operation) {
      let arrive!: () => void;
      let release!: () => void;
      const reached = new Promise<void>((resolve) => (arrive = resolve));
      const gate = new Promise<void>((resolve) => (release = resolve));
      waiting = { operation, arrive, gate };
      return { reached, release };
    },
    close() {
      for (const timer of timers) {
        clearTimeout(timer);
      }
      process.off('unhandledRejection', onRejection);
      globalThis.fetch = realFetch;
      globalThis.setTimeout = realSetTimeout;
      for (const name of ['document', 'window', 'location']) {
        delete (globalThis as unknown as Record<string, unknown>)[name];
      }
    },
  };
}
