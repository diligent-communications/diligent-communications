// The Mail tab's own logic, apart from drawing: its places, the words of a
// row, what is read ahead and when, how fast Gmail is asked, and the short
// cache this device keeps of mail it has shown. The screen's script,
// `app.js`, imports it and draws with it. Nothing here asks the install
// anything: `app.js` sends every request. The rules are the app contract's,
// item 16.

// ---------------------------------------------------------------------------
// Places.

// The three inbox tabs, then the folders, each with the label whose counts it
// shows. All Mail has no count of its own.
export const MAIL_TABS = [
  { key: 'primary', name: 'Primary' },
  { key: 'updates', name: 'Updates' },
  { key: 'promotions', name: 'Promotions' },
];
export const MAIL_FOLDERS = [
  { key: 'starred', name: 'Starred', label: 'STARRED' },
  { key: 'important', name: 'Important', label: 'IMPORTANT' },
  { key: 'sent', name: 'Sent', label: 'SENT' },
  { key: 'drafts', name: 'Drafts', label: 'DRAFT' },
  { key: 'all', name: 'All Mail', label: null },
  { key: 'spam', name: 'Spam', label: 'SPAM' },
  { key: 'trash', name: 'Trash', label: 'TRASH' },
];
const FIXED = new Map([...MAIL_TABS, ...MAIL_FOLDERS].map((one) => [one.key, one]));

// A place's key, as the address and the cache name it: a tab or folder by its
// own word, a label as `label:` and its ID.
const LABEL_ID = /^[A-Za-z0-9_-]{1,100}$/;
export function isPlaceKey(key) {
  return FIXED.has(key) || (typeof key === 'string' && key.startsWith('label:') && LABEL_ID.test(key.slice('label:'.length)));
}

// What `mail_list` is asked for one place.
export function placeInput(key) {
  return key.startsWith('label:') ? { label: key.slice('label:'.length) } : { place: key };
}

// A place's name, for a heading: its own word, or the label's name as
// `mail_labels` gave it.
export function placeName(key, labels) {
  if (FIXED.has(key)) {
    return FIXED.get(key).name;
  }
  return labels?.find((label) => `label:${label.id}` === key)?.name ?? 'Label';
}

// The places of the column beside the list, in their order: the tabs, then
// the folders, then the person's own labels that are shown in Gmail, by name.
// Each with its count to show: unread for a tab ("about", as Gmail calls it
// an estimate), unread for a label, Inbox, Starred and Important, and every
// conversation for Drafts, Sent, Spam and Trash, as Gmail shows them.
export function placeList(answer) {
  const labels = answer?.labels ?? [];
  const byId = new Map(labels.map((label) => [label.id, label]));
  const tabs = new Map((answer?.tabs ?? []).map((tab) => [tab.place, tab.unread_about]));
  const count = (value) => (Number.isInteger(value) && value > 0 ? String(value) : '');
  return [
    ...MAIL_TABS.map((tab) => ({ key: tab.key, name: tab.name, kind: 'tab', count: count(tabs.get(tab.key)), about: true })),
    ...MAIL_FOLDERS.map((folder) => {
      const label = folder.label === null ? undefined : byId.get(folder.label);
      const shown = ['DRAFT', 'SENT', 'SPAM', 'TRASH'].includes(folder.label) ? label?.threads : label?.unread;
      return { key: folder.key, name: folder.name, kind: 'folder', count: count(shown), about: false };
    }),
    ...labels
      .filter((label) => label.kind === 'label' && label.shown)
      .map((label) => ({ key: `label:${label.id}`, name: label.name, kind: 'label', count: count(label.unread), about: false })),
  ];
}

// ---------------------------------------------------------------------------
// The words of a row.

// When a conversation's newest message came: the time for today, the day and
// month for this year, and the day, month and year before, in the person's
// own calendar. Nothing when no time is known.
export function mailWhen(at, now) {
  if (typeof at !== 'string') {
    return '';
  }
  const when = new Date(at);
  if (Number.isNaN(when.getTime())) {
    return '';
  }
  if (when.toDateString() === now.toDateString()) {
    return when.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  }
  const sameYear = when.getFullYear() === now.getFullYear();
  return when.toLocaleDateString(undefined, sameYear ? { day: 'numeric', month: 'short' } : { day: 'numeric', month: 'short', year: 'numeric' });
}

// The names of the person's own labels on a row, by their names in Gmail,
// in the order of the label list; Gmail's own labels are not named.
export function rowLabels(row, labels) {
  const names = new Map((labels ?? []).filter((label) => label.kind === 'label').map((label) => [label.id, label.name]));
  return row.labels.filter((id) => names.has(id)).map((id) => names.get(id));
}

// The words of one row: who wrote, with how many messages; the subject; the
// snippet; when; the person's labels; whether it is unread; and the matter on
// the Brief it belongs to, when there is one. Every word is set as text.
export function mailRowWords(row, now, labels, matters) {
  const who = row.from.length > 0 ? row.from.join(', ') : '(no sender)';
  const matter = matters?.get(row.thread) ?? null;
  return {
    thread: row.thread,
    who: row.count > 1 ? `${who} (${row.count})` : who,
    subject: row.subject === '' ? '(no subject)' : row.subject,
    snippet: row.snippet,
    when: mailWhen(row.at, now),
    at: row.at ?? '',
    labels: rowLabels(row, labels),
    unread: row.unread,
    matter: matter === null ? null : { id: matter.matter, title: matter.title },
  };
}

// ---------------------------------------------------------------------------
// What is kept on this device, and for how long.

// Mail this device has shown is kept for at most a day from when it was read
// from Gmail. Asking Gmail what changed, and finding nothing, does not make it
// younger. What has been kept for 20 hours is read again in the background,
// so a day of use never shows a list that has gone. The bounds are proposals.
export const MAIL_KEEP_MS = 24 * 3_600_000;
export const MAIL_REREAD_MS = 20 * 3_600_000;
export const MAIL_BOUNDS = { place: 100, row: 3_000, thread: 60, threadBytes: 15_000_000 };
export const MAIL_DB = 'diligent-mail';

// The kinds of record kept, each by its mailbox and its own key: a place's
// first page (the order of its conversations), a row, a conversation read
// (its messages, those read whole with their text and HTML), the labels and
// their counts, the mailbox's change number, and the conversations opened,
// newest first.
const KINDS = new Set(['place', 'row', 'thread', 'labels', 'mark', 'opened']);

function recordId(kind, account, key) {
  return `${kind}\u0000${account}\u0000${key}`;
}

// A store kept in memory only: for a browser that keeps nothing, and for tests.
export function memoryBackend() {
  const records = new Map();
  return {
    kind: 'memory',
    async get(id) {
      return records.get(id) ?? null;
    },
    async put(record) {
      records.set(record.id, record);
    },
    async putAll(list) {
      for (const record of list) {
        records.set(record.id, record);
      }
    },
    async getMany(ids) {
      return ids.map((id) => records.get(id) ?? null);
    },
    async remove(ids) {
      for (const id of ids) {
        records.delete(id);
      }
    },
    async all() {
      return [...records.values()];
    },
    async wipe() {
      records.clear();
    },
  };
}

// The browser's own IndexedDB, one database named MAIL_DB with one store of
// records. Each call opens it, does its one thing, and closes it, so another
// tab's wipe is never held up by this one. Null when the browser has none.
export function indexedBackend(idb) {
  if (idb === undefined || idb === null || typeof idb.open !== 'function') {
    return null;
  }
  const open = () =>
    new Promise((resolve, reject) => {
      const request = idb.open(MAIL_DB, 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore('records', { keyPath: 'id' });
      };
      request.onsuccess = () => {
        const db = request.result;
        // Another tab wiping the cache closes this one at once.
        db.onversionchange = () => db.close();
        resolve(db);
      };
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new Error('blocked'));
    });
  const run = async (mode, work) => {
    const db = await open();
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction('records', mode);
        const store = tx.objectStore('records');
        let result;
        work(store, (value) => {
          result = value;
        });
        tx.oncomplete = () => resolve(result);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  };
  return {
    kind: 'indexeddb',
    get: (id) =>
      run('readonly', (store, done) => {
        const request = store.get(id);
        request.onsuccess = () => done(request.result ?? null);
      }),
    put: (record) => run('readwrite', (store) => store.put(record)),
    putAll: (list) =>
      run('readwrite', (store) => {
        for (const record of list) {
          store.put(record);
        }
      }),
    getMany: (ids) =>
      run('readonly', (store, done) => {
        const found = ids.map(() => null);
        ids.forEach((id, index) => {
          const request = store.get(id);
          request.onsuccess = () => {
            found[index] = request.result ?? null;
          };
        });
        done(found);
      }),
    // Nothing to take away opens nothing, so a store just deleted is not made again.
    remove: (ids) =>
      ids.length === 0
        ? Promise.resolve()
        : run('readwrite', (store) => {
            for (const id of ids) {
              store.delete(id);
            }
          }),
    all: () =>
      run('readonly', (store, done) => {
        const request = store.getAll();
        request.onsuccess = () => done(request.result ?? []);
      }),
    wipe: () =>
      new Promise((resolve) => {
        const request = idb.deleteDatabase(MAIL_DB);
        request.onsuccess = () => resolve();
        request.onerror = () => resolve();
        request.onblocked = () => resolve();
      }),
  };
}

// This device's store: the browser's IndexedDB, or memory alone when it has
// none. The one place the screen names IndexedDB.
export function deviceBackend(win) {
  return indexedBackend(win?.indexedDB) ?? memoryBackend();
}

// Deletes what this device keeps of mail, store and all, when no cache of
// this page holds it: a store an earlier page kept.
export async function wipeDevice(win) {
  await indexedBackend(win?.indexedDB)?.wipe();
}

// The cache over a store. Every read first takes away what has been kept
// longer than MAIL_KEEP_MS, so nothing older is ever shown. A store that
// fails is taken as one that keeps nothing: the Mail tab then reads each
// place from Gmail when it is shown, and says so.
export function mailCache(backend, now = () => Date.now()) {
  let working = backend !== null;
  const guard = async (work, fallback) => {
    if (!working) {
      return fallback;
    }
    try {
      return await work();
    } catch {
      working = false;
      return fallback;
    }
  };
  const old = (record) => now() - record.read_at > MAIL_KEEP_MS;
  const cache = {
    get keeps() {
      return working;
    },
    // The data of one record and when it was read from Gmail, or null when
    // there is none or it is too old, which is then taken away.
    async get(kind, account, key) {
      return guard(async () => {
        const record = await backend.get(recordId(kind, account, key));
        if (record === null) {
          return null;
        }
        if (old(record)) {
          await backend.remove([record.id]);
          return null;
        }
        return { data: record.data, read_at: record.read_at };
      }, null);
    },
    // Keeps one record, read from Gmail now, unless `read_at` says when it was.
    async put(kind, account, key, data, read_at = now()) {
      if (!KINDS.has(kind)) {
        throw new Error(`No such kind of record: ${kind}`);
      }
      return guard(async () => {
        const size = kind === 'thread' ? JSON.stringify(data).length * 2 : 0;
        await backend.put({ id: recordId(kind, account, key), kind, account, key, read_at, used_at: now(), size, data });
        if (kind === 'row' || kind === 'thread' || kind === 'place') {
          await cache.bound(kind);
        }
      }, undefined);
    },
    // Many records of one kind and mailbox, read from Gmail now, in one go,
    // and the bounds kept once after them.
    async putMany(kind, account, entries) {
      if (!KINDS.has(kind)) {
        throw new Error(`No such kind of record: ${kind}`);
      }
      return guard(async () => {
        const at = now();
        await backend.putAll(entries.map(([key, data]) => ({ id: recordId(kind, account, key), kind, account, key, read_at: at, used_at: at, size: 0, data })));
        await cache.bound(kind);
      }, undefined);
    },
    // Many records of one kind and mailbox, by key, in one go: a map from
    // each key held, and not too old, to its data and when it was read.
    async getMany(kind, account, keys) {
      return guard(async () => {
        const found = new Map();
        const records = await backend.getMany(keys.map((key) => recordId(kind, account, key)));
        const gone = [];
        records.forEach((record, index) => {
          if (record === null) {
            return;
          }
          if (old(record)) {
            gone.push(record.id);
          } else {
            found.set(keys[index], { data: record.data, read_at: record.read_at });
          }
        });
        if (gone.length > 0) {
          await backend.remove(gone);
        }
        return found;
      }, new Map());
    },
    // Takes away one record.
    async remove(kind, account, key) {
      return guard(async () => {
        await backend.remove([recordId(kind, account, key)]);
      }, undefined);
    },
    // Takes away every record kept longer than MAIL_KEEP_MS. Run when the page
    // starts, every 15 minutes while it is open, and before every read.
    async expire() {
      return guard(async () => {
        const gone = (await backend.all()).filter(old).map((record) => record.id);
        await backend.remove(gone);
        return gone.length;
      }, 0);
    },
    // Keeps each kind within its bounds, taking away the least recently used first.
    async bound(kind) {
      const most = MAIL_BOUNDS[kind];
      const records = (await backend.all()).filter((record) => record.kind === kind).sort((a, b) => b.used_at - a.used_at);
      let bytes = 0;
      const gone = [];
      for (const [index, record] of records.entries()) {
        bytes += record.size;
        if (index >= most || (kind === 'thread' && bytes > MAIL_BOUNDS.threadBytes)) {
          gone.push(record.id);
        }
      }
      if (gone.length > 0) {
        await backend.remove(gone);
      }
    },
    // Every record of one mailbox, for a mailbox disconnected or signed in as
    // another address.
    async wipeAccount(account) {
      return guard(async () => {
        await backend.remove((await backend.all()).filter((record) => record.account === account).map((record) => record.id));
      }, undefined);
    },
    // Everything, the store itself included: at sign-out, and when the
    // install answers that no one is signed in. A cache wiped keeps nothing
    // more, so a read still on its way then writes nothing after the wipe.
    async wipe() {
      working = false;
      try {
        await backend?.wipe();
      } catch {
        // Nothing more can be done: the next read finds nothing it can use.
      }
    },
    // The pairs `mail_list` is told this device holds, for a page whose
    // conversations were last `order`: each held row read less than
    // MAIL_REREAD_MS ago, so an older one is read again, at most `most`.
    async known(account, order, most = 50) {
      const held = await cache.getMany('row', account, order);
      const pairs = [];
      for (const thread of order) {
        const row = held.get(thread);
        if (pairs.length < most && row !== undefined && typeof row.data.history_id === 'string' && now() - row.read_at < MAIL_REREAD_MS) {
          pairs.push(`${thread}:${row.data.history_id}`);
        }
      }
      return pairs.join(',');
    },
  };
  return cache;
}

// ---------------------------------------------------------------------------
// How fast Gmail is asked.

// Gmail's own costs, in its quota units, of what each read asks for (Gmail's
// page on quotas): a page 10, a conversation's headers 40, a message read
// whole 60, the labels 1 and each label's counts 1, an estimate 10, a page of
// changes 2. A mailbox may use 6,000 a minute, shared with the mail check.
export const MAIL_UNITS_A_MINUTE = 4_500;

export function mailCost(operation, answer) {
  if (operation === 'mail_list') {
    return 10 + 40 * (Array.isArray(answer?.rows) ? answer.rows.length : 0);
  }
  if (operation === 'thread_get') {
    const messages = Array.isArray(answer?.messages) ? answer.messages : [];
    return 40 + 60 * messages.filter((message) => message.read === 'read').length;
  }
  if (operation === 'mail_labels') {
    return 1 + (Array.isArray(answer?.labels) ? answer.labels.length : 0) + 30;
  }
  return 2;
}

// What was spent in the last minute, and how long to wait before spending
// `cost` more, in milliseconds: none while the minute's units allow it.
export function pacer(now = () => Date.now(), limit = MAIL_UNITS_A_MINUTE) {
  const spent = [];
  let until = 0;
  const trim = () => {
    while (spent.length > 0 && now() - spent[0].at >= 60_000) {
      spent.shift();
    }
  };
  return {
    spend(cost) {
      spent.push({ at: now(), cost });
    },
    // A wait Gmail asked for, in seconds, holds every read until it has passed.
    hold(seconds) {
      until = Math.max(until, now() + Math.max(0, seconds ?? 60) * 1000);
    },
    waitFor(cost) {
      trim();
      const held = Math.max(0, until - now());
      const used = spent.reduce((sum, one) => sum + one.cost, 0);
      if (used + cost <= limit || spent.length === 0) {
        return held;
      }
      let freed = used;
      for (const one of spent) {
        freed -= one.cost;
        if (freed + cost <= limit) {
          return Math.max(held, 60_000 - (now() - one.at));
        }
      }
      return Math.max(held, 60_000);
    },
  };
}

// ---------------------------------------------------------------------------
// What is read ahead.

// The places read ahead when the Mail tab or any view opens, in order: the
// one on screen, the tabs, the folders, then the person's labels shown in
// Gmail with unread first, then by name; at most MAIL_BOUNDS.place.
export function warmOrder(current, labelsAnswer) {
  const labels = (labelsAnswer?.labels ?? []).filter((label) => label.kind === 'label' && label.shown).sort((a, b) => (b.unread ?? 0) - (a.unread ?? 0) || a.name.localeCompare(b.name));
  const keys = [current, ...MAIL_TABS.map((tab) => tab.key), ...MAIL_FOLDERS.map((folder) => folder.key), ...labels.map((label) => `label:${label.id}`)];
  return [...new Set(keys.filter((key) => isPlaceKey(key)))].slice(0, MAIL_BOUNDS.place);
}

// The conversations read whole ahead: the 20 newest unread of the inbox tabs,
// then the 20 last opened, each once.
export function bodiesAhead(tabRows, opened) {
  const unread = [...tabRows].filter((row) => row.unread).sort((a, b) => String(b.at ?? '').localeCompare(String(a.at ?? ''))).slice(0, 20).map((row) => row.thread);
  return [...new Set([...unread, ...opened.slice(0, 20)])];
}

// Whether a page must be asked of Gmail again: when it has never been listed
// here, when anything in the mailbox changed since it was, or when it was
// read long enough ago to be read again.
export function placeIsStale(place, mark, now) {
  return place === null || place.data.mark !== mark || now - place.read_at > MAIL_REREAD_MS;
}

// ---------------------------------------------------------------------------
// The locked frame.

// The two files the frame is loaded from: outside pictures off, and on, after
// the person's tap. Each has its own rules in `_headers`.
export const FRAME_PAGES = { off: '/mail-frame', on: '/mail-frame-pictures' };
export const FRAME_SANDBOX = 'allow-scripts allow-popups allow-popups-to-escape-sandbox';

// What the frame says back, read only from the frame this page made: that it
// is ready, its height, and how many outside pictures and scripts its rules
// held back. Anything else is not read.
export function frameReport(data) {
  if (data === null || typeof data !== 'object' || data.from !== 'diligent-mail-frame') {
    return null;
  }
  const whole = (value) => (Number.isInteger(value) && value >= 0 && value <= 1_000_000 ? value : 0);
  if (data.kind === 'ready') {
    return { kind: 'ready' };
  }
  if (data.kind === 'shown') {
    return { kind: 'shown', height: Math.min(whole(data.height), 20_000), pictures: whole(data.pictures), blocked: whole(data.blocked) };
  }
  return null;
}
