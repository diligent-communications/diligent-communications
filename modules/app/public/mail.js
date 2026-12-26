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
let timeToday;
let dayThisYear;
let dayPastYear;

export function mailWhen(at, now) {
  if (typeof at !== 'string') {
    return '';
  }
  const when = new Date(at);
  if (Number.isNaN(when.getTime())) {
    return '';
  }
  if (when.toDateString() === now.toDateString()) {
    timeToday ??= new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' });
    return timeToday.format(when);
  }
  if (when.getFullYear() === now.getFullYear()) {
    dayThisYear ??= new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short' });
    return dayThisYear.format(when);
  }
  dayPastYear ??= new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
  return dayPastYear.format(when);
}

// The names of the person's own labels on a row, by their names in Gmail,
// in the order of the label list; Gmail's own labels are not named.
export function rowLabels(row, labels) {
  const names = new Map((labels ?? []).filter((label) => label.kind === 'label').map((label) => [label.id, label.name]));
  return row.labels.filter((id) => names.has(id)).map((id) => names.get(id));
}

// The words of one conversation, from its list row and the known label names.
// Every word is set as text.
export function mailRowWords(row, now, labels) {
  const draft = row.labels.includes('DRAFT');
  const who = draft ? 'Draft' : row.from.length > 0 ? row.from.join(', ') : '(no sender)';
  return {
    thread: row.thread,
    who,
    count: row.count > 1 ? ` (${row.count})` : '',
    subject: row.subject === '' ? '(no subject)' : row.subject,
    snippet: row.snippet,
    when: mailWhen(row.at, now),
    at: row.at ?? '',
    labels: rowLabels(row, labels),
    unread: row.unread,
    draft,
    initial: [...(draft ? 'Draft' : row.from[0]?.trim() || '?')][0].toLocaleUpperCase(),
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
export const MAIL_BOUNDS = { place: 100, row: 3_000, thread: 60, threadBytes: 15_000_000, draft: 20, 'draft-context': 20, send: 20 };
export const MAIL_DB = 'diligent-mail';

// The kinds of record kept, each by its mailbox and its own key: a place's
// first page (the order of its conversations), a row, a conversation read
// (its messages, those read whole with their text and HTML), the labels and
// their counts, the mailbox's change number, and the conversations opened,
// newest first.
const KINDS = new Set(['place', 'row', 'thread', 'labels', 'mark', 'opened', 'draft', 'draft-context', 'compose', 'send']);

function recordId(kind, account, key) {
  return `${kind}\u0000${account}\u0000${key}`;
}

// The store's own records, apart from mail: the sign-in it belongs to, and the
// mark a wipe leaves before it deletes the store, so a delete that did not
// happen still leaves nothing that is read again.
const OWNER = recordId('meta', '', 'owner');
const CONDEMNED = recordId('meta', '', 'condemned');
// The mailboxes disconnected: nothing of them is written while they are.
const BARRED = recordId('meta', '', 'barred');

// What a store says when it is no longer this page's to use: it belongs to
// another sign-in, or it was deleted. The cache then keeps and shows nothing.
export const STORE_LOST = 'store_lost';

function lost() {
  const error = new Error('This store is no longer this sign-in\'s.');
  error.code = STORE_LOST;
  return error;
}

// A store kept in memory only: for a browser that keeps nothing, and for tests.
export function memoryBackend() {
  const records = new Map();
  const barred = new Set();
  return {
    kind: 'memory',
    async claim() {
      return true;
    },
    async get(id) {
      return records.get(id) ?? null;
    },
    async put(record) {
      if (!barred.has(record.account)) {
        records.set(record.id, record);
      }
    },
    async putAll(list) {
      for (const record of list) {
        if (!barred.has(record.account)) {
          records.set(record.id, record);
        }
      }
    },
    async removeAccount(account, bar) {
      for (const [id, record] of records) {
        if (record.account === account) {
          records.delete(id);
        }
      }
      if (bar) {
        barred.add(account);
      }
    },
    async unbar(account) {
      barred.delete(account);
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
      return [...records.values()].filter((record) => record.kind !== 'meta');
    },
    async wipe() {
      records.clear();
      return true;
    },
  };
}

// The browser's own IndexedDB, one database named MAIL_DB with one store of
// records, belonging to one sign-in, `signin`. Each call opens it, does its
// one thing, and closes it, so another tab's wipe is never held up by this
// one. Only `claim` may make the database: any other call that finds none
// makes none, so a store deleted is never made again by a read or a write
// still on its way. Every read and write first checks, in its own
// transaction, that the store belongs to `signin`, and does nothing when it
// does not. Null when the browser has none.
export function indexedBackend(idb, signin = null) {
  if (idb === undefined || idb === null || typeof idb.open !== 'function') {
    return null;
  }
  const open = (make) =>
    new Promise((resolve, reject) => {
      const request = idb.open(MAIL_DB, 1);
      request.onupgradeneeded = () => {
        if (!make) {
          // No database: none is made.
          request.transaction.abort();
          return;
        }
        request.result.createObjectStore('records', { keyPath: 'id' });
      };
      request.onsuccess = () => {
        const db = request.result;
        // Another tab wiping the cache closes this one at once.
        db.onversionchange = () => db.close();
        resolve(db);
      };
      request.onerror = () => reject(make ? request.error : lost());
      request.onblocked = () => reject(new Error('blocked'));
    });
  // One transaction: the owner checked first, then the work, or nothing.
  const run = async (mode, work, { make = false, owned = true } = {}) => {
    const db = await open(make);
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction('records', mode);
        const store = tx.objectStore('records');
        let result;
        let refused = null;
        const done = (value) => {
          result = value;
        };
        if (owned) {
          const check = store.get(OWNER);
          const dead = store.get(CONDEMNED);
          const bar = store.get(BARRED);
          bar.onsuccess = () => {
            // Another sign-in's store, or one marked for deletion: nothing is read or written.
            if (check.result?.data !== signin || signin === null || dead.result !== undefined) {
              refused = lost();
              tx.abort();
              return;
            }
            work(store, done, new Set(bar.result?.data ?? []));
          };
        } else {
          work(store, done, new Set());
        }
        tx.oncomplete = () => resolve(result);
        tx.onerror = () => reject(refused ?? tx.error);
        tx.onabort = () => reject(refused ?? tx.error);
      });
    } finally {
      db.close();
    }
  };
  function deleteDatabase() {
    return new Promise((resolve) => {
      const request = idb.deleteDatabase(MAIL_DB);
      request.onsuccess = () => resolve(true);
      request.onerror = () => resolve(false);
      request.onblocked = () => resolve(false);
    });
  }
  async function wipeOwned(expected) {
    try {
      const result = await run('readwrite', (store, done) => {
        const owner = store.get(OWNER);
        owner.onsuccess = () => {
          if ((owner.result?.data ?? null) !== expected) {
            done(null);
            return;
          }
          store.put({ id: CONDEMNED, kind: 'meta', account: '', key: 'condemned', read_at: Infinity, used_at: 0, size: 0, data: true });
          // Queue deletion while this transaction still holds the owner
          // check. An open for a new store queues behind this deletion.
          done({ deleted: deleteDatabase() });
        };
      }, { owned: false });
      return result === null ? 'changed' : (await result.deleted) ? 'deleted' : 'blocked';
    } catch (error) {
      return error?.code === STORE_LOST ? 'missing' : 'blocked';
    }
  }
  async function observeOwner() {
    try {
      return await run('readonly', (store, done) => {
        const owner = store.get(OWNER);
        const condemned = store.get(CONDEMNED);
        condemned.onsuccess = () => done({ owner: owner.result?.data ?? null, condemned: condemned.result !== undefined });
      }, { owned: false });
    } catch (error) {
      if (error?.code === STORE_LOST) return null;
      throw error;
    }
  }
  const backend = {
    kind: 'indexeddb',
    observeOwner,
    // Makes this sign-in's store: a store of another sign-in, one a wipe
    // marked, or one from before stores had owners is deleted first. False
    // when that delete did not happen: nothing of it is read.
    async claim() {
      const found = await observeOwner();
      if (found !== null && found.owner === signin && !found.condemned) {
        return true;
      }
      if (found !== null) {
        const wiped = await wipeOwned(found.owner);
        if (wiped !== 'deleted' && wiped !== 'missing') return false;
      }
      return run('readwrite', (store, done) => {
        const owner = store.get(OWNER);
        const condemned = store.get(CONDEMNED);
        condemned.onsuccess = () => {
          if (condemned.result !== undefined || (owner.result !== undefined && owner.result.data !== signin)) return done(false);
          store.put({ id: OWNER, kind: 'meta', account: '', key: 'owner', read_at: Infinity, used_at: 0, size: 0, data: signin });
          done(true);
        };
      }, { make: true, owned: false });
    },
    get: (id) =>
      run('readonly', (store, done) => {
        const request = store.get(id);
        request.onsuccess = () => done(request.result ?? null);
      }),
    // A disconnected mailbox's record is not written: checked in the
    // write's own transaction, so a write still on its way when the mailbox
    // was disconnected writes nothing after its records were taken away.
    put: (record) =>
      run('readwrite', (store, done, barred) => {
        if (!barred.has(record.account)) {
          store.put(record);
        }
      }),
    putAll: (list) =>
      run('readwrite', (store, done, barred) => {
        for (const record of list) {
          if (!barred.has(record.account)) {
            store.put(record);
          }
        }
      }),
    // Every record of one mailbox, taken away in one transaction; with `bar`,
    // the mailbox is barred in the same one, so no write after it lands.
    removeAccount: (account, bar) =>
      run('readwrite', (store, done, barred) => {
        const request = store.getAll();
        request.onsuccess = () => {
          for (const record of request.result ?? []) {
            if (record.account === account) {
              store.delete(record.id);
            }
          }
          if (bar) {
            store.put({ id: BARRED, kind: 'meta', account: '', key: 'barred', read_at: Infinity, used_at: 0, size: 0, data: [...new Set([...barred, account])] });
          }
        };
      }),
    // A mailbox connected again may be written again.
    unbar: (account) =>
      run('readwrite', (store, done, barred) => {
        if (barred.has(account)) {
          store.put({ id: BARRED, kind: 'meta', account: '', key: 'barred', read_at: Infinity, used_at: 0, size: 0, data: [...barred].filter((one) => one !== account) });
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
    // Nothing to take away opens nothing.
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
        request.onsuccess = () => done((request.result ?? []).filter((record) => record.kind !== 'meta'));
      }),
    // Deletes the store, after marking it, so that if the delete fails or
    // is blocked by another tab, the store is still never read again and is
    // deleted at its next claim. A different owner's store is already safe.
    async wipe(expected = signin) {
      return (await wipeOwned(expected)) !== 'blocked';
    },
  };
  return backend;
}

// This device's store for one sign-in: the browser's IndexedDB, or memory
// alone when it has none. The one place the screen names IndexedDB.
export function deviceBackend(win, signin) {
  return indexedBackend(win?.indexedDB, signin) ?? memoryBackend();
}

// Deletes what this device keeps of mail, store and all, when no cache of
// this page holds it: a store an earlier page kept. True when it was
// deleted, or there was none to delete.
export async function wipeDevice(win, signin, confirmSignedOut) {
  const backend = indexedBackend(win?.indexedDB, signin);
  if (backend === null) return true;
  if (signin !== null) return backend.wipe();
  try {
    // For a freshly loaded signed-out page, observe the old owner before
    // asking the install again. A new sign-in or a new owner vetoes the wipe.
    const observed = await backend.observeOwner();
    return observed === null || (await confirmSignedOut() && await backend.wipe(observed.owner));
  } catch {
    return false;
  }
}

// When a record, or a part of one, was read from Gmail, and whether that is
// longer ago than MAIL_KEEP_MS.
export function tooOld(read_at, now) {
  return typeof read_at !== 'number' || now - read_at > MAIL_KEEP_MS;
}

// The cache over a store. Every read first takes away what has been kept
// longer than MAIL_KEEP_MS, so nothing older is ever used. A store that
// fails is taken as one that keeps nothing: the Mail tab then reads each
// place from Gmail when it is shown, and says so. A store that is no longer
// this sign-in's, or was deleted, keeps nothing more, and `onLost` is told,
// once.
export function mailCache(backend, now = () => Date.now(), onLost = () => {}) {
  let working = backend !== null;
  let told = false;
  const guard = async (work, fallback) => {
    if (!working) {
      return fallback;
    }
    try {
      return await work();
    } catch (error) {
      working = false;
      if (error?.code === STORE_LOST && !told) {
        told = true;
        onLost();
      }
      return fallback;
    }
  };
  const old = (record) => record.kind !== 'compose' && tooOld(record.read_at, now());
  const cache = {
    get keeps() {
      return working;
    },
    get shared() {
      return working && backend?.kind === 'indexeddb';
    },
    // Makes the store this sign-in's, deleting any other first. False, and
    // the cache keeps nothing, when that could not be done.
    async claim() {
      const claimed = await guard(() => backend.claim(), false);
      if (!claimed) {
        working = false;
      }
      return claimed;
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
        if (Object.hasOwn(MAIL_BOUNDS, kind)) {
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
    async entries(kind, account) {
      return guard(async () => (await backend.all()).filter((record) => record.kind === kind && record.account === account && !old(record)).map((record) => record.key), []);
    },
    // Takes away every record of one kind and mailbox: every conversation of
    // a mailbox whose changes could not all be followed.
    async removeKind(kind, account) {
      return guard(async () => {
        await backend.remove((await backend.all()).filter((record) => record.kind === kind && record.account === account).map((record) => record.id));
      }, undefined);
    },
    // Takes away every record kept longer than MAIL_KEEP_MS. Run when a
    // signed-in screen starts, every 15 minutes while it is open, and before
    // every read.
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
    // Every record of one mailbox: for a mailbox signed in as another
    // address, and, with `bar`, for one disconnected, which is then written
    // no more until `unbar`.
    async wipeAccount(account, bar = false) {
      return guard(async () => {
        await backend.removeAccount(account, bar);
      }, undefined);
    },
    // A mailbox connected again.
    async unbar(account) {
      return guard(async () => {
        await backend.unbar(account);
      }, undefined);
    },
    // Keeps and reads nothing more, and leaves the store as it is: for a
    // store another tab deleted, or that another sign-in now owns.
    drop() {
      working = false;
    },
    // Everything, the store itself included: at sign-out, and when the
    // install answers that no one is signed in. A cache wiped keeps nothing
    // more, so a read still on its way then writes nothing after the wipe.
    // True only when the store was deleted; a delete that failed or was
    // blocked leaves it marked, so it is deleted at its next claim.
    async wipe() {
      working = false;
      try {
        return (await backend?.wipe()) !== false;
      } catch {
        return false;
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
// A conversation's parts, each with when it was read from Gmail.

// A conversation as `thread_get` gave it now: each message carries when it
// was read, now.
export function stampThread(read, at) {
  return { ...read, read_at: at, messages: read.messages.map((message) => ({ ...message, read_at: at })) };
}

// A conversation read again, joined with what was shown: the conversation
// and its messages as Gmail gave them now, except that a message read whole
// before, which Gmail did not send whole this time (`not_asked` or
// `not_read`), keeps its body and when that was read, while that is less
// than a day ago. Reading one message never makes another younger; a body
// a day old is never put back; and a message Gmail says is `gone` stays gone.
export function joinThread(shown, read, at) {
  const now = stampThread(read, at);
  const before = new Map((shown?.messages ?? []).map((one) => [one.id, one]));
  return {
    ...now,
    messages: now.messages.map((one) => {
      const old = before.get(one.id);
      return (one.read === 'not_asked' || one.read === 'not_read') && old?.read === 'read' && !tooOld(old.read_at, at) ? old : one;
    }),
  };
}

// When a conversation was read, for keeping it: its oldest part. A record
// is taken away when that part is a day old, so no part is used longer.
export function threadReadAt(thread) {
  const times = [thread.read_at, ...(thread.messages ?? []).map((one) => one.read_at)].filter((one) => typeof one === 'number');
  return times.length === 0 ? 0 : Math.min(...times);
}

// ---------------------------------------------------------------------------
// What changed in a mailbox.

// How many calls of `mail_changes`, each of up to three pages of Gmail's
// history, one look at what changed may make before it gives up.
export const MAIL_CHANGE_CALLS = 5;

// Follows what changed in a mailbox since the change number this device
// keeps, page after page, and moves the number on only past what it read.
// `read` asks `mail_changes` and gives its answer, or null when the view it
// was asked for has gone; `holds` says whether that view still stands, and
// nothing is written once it does not. The answer is the mark the places are
// compared with, and the conversations that changed, or `all` when every
// conversation kept must be read again; null when nothing could be said.
// - The changes read to their end: the conversations named are dropped from
//   this device, and the number moves to Gmail's number now.
// - More changes than MAIL_CHANGE_CALLS calls read: every conversation of
//   the mailbox is dropped from this device, since a change not read could
//   have altered any of them, and only then does the number move; every
//   place is read again.
// - A number Gmail no longer keeps (`too_old`): the same, from Gmail's
//   number now.
export async function followChanges(cache, account, read, holds = () => true, calls = MAIL_CHANGE_CALLS) {
  const kept = await cache.get('mark', account, 'mark');
  const since = kept?.data.history_id ?? null;
  if (since === null) {
    // No number kept: what changed since the conversations kept were read is
    // not known, so they go.
    const start = await read({ account });
    if (start === null || start.result !== 'start' || !holds()) {
      return null;
    }
    await cache.removeKind('thread', account);
    if (!holds()) {
      return null;
    }
    await cache.put('mark', account, 'mark', { history_id: start.history_id });
    return { mark: start.history_id, changed: 'all' };
  }
  const changed = new Set();
  let unplaced = false;
  let history = since;
  let page = null;
  for (let call = 0; call < calls; call += 1) {
    const asked = await read(page === null ? { account, since } : { account, since, page });
    if (asked === null) {
      return null;
    }
    if (asked.result === 'too_old') {
      return startAgain(cache, account, read, holds);
    }
    if (asked.result !== 'changes') {
      return null;
    }
    asked.threads.forEach((thread) => changed.add(thread));
    unplaced ||= asked.unplaced;
    history = asked.history_id;
    page = asked.next;
    if (page === null) {
      break;
    }
  }
  if (!holds()) {
    return null;
  }
  if (page !== null) {
    // Not read to the end: nothing kept of the mailbox's conversations can be trusted.
    await cache.removeKind('thread', account);
    if (!holds()) {
      return null;
    }
    await cache.put('mark', account, 'mark', { history_id: history });
    return { mark: `${history}!`, changed: 'all' };
  }
  for (const thread of changed) {
    await cache.remove('thread', account, thread);
  }
  if (!holds()) {
    return null;
  }
  // Finding nothing does not make the number younger.
  await cache.put('mark', account, 'mark', { history_id: history }, kept.read_at);
  return { mark: unplaced ? `${history}?` : history, changed };
}

async function startAgain(cache, account, read, holds) {
  if (!holds()) {
    return null;
  }
  await cache.removeKind('thread', account);
  await cache.remove('mark', account, 'mark');
  const start = await read({ account });
  if (start === null || start.result !== 'start' || !holds()) {
    return null;
  }
  await cache.put('mark', account, 'mark', { history_id: start.history_id });
  return { mark: `${start.history_id}!`, changed: 'all' };
}

// ---------------------------------------------------------------------------
// How fast Gmail is asked.

// Gmail's own costs, in its quota units, of what each read asks for (Gmail's
// page on quotas): a page 10, a conversation's headers 40, a message read
// whole 60, the labels 1 and each label's counts 1, an estimate 10, a page of
// changes 2. A mailbox may use 6,000 a minute, shared with the mail check.
export const MAIL_UNITS_A_MINUTE = 4_500;

export function mailCost(operation, answer, input = {}) {
  if (operation === 'mail_list') {
    return 10 + (input.place === 'drafts' ? 5 : 0) + 40 * (Array.isArray(answer?.rows) ? answer.rows.length : 0);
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
// held back, each with the one-time value the frame was made with. Anything
// else is not read.
export function frameReport(data) {
  if (data === null || typeof data !== 'object' || data.from !== 'diligent-mail-frame' || typeof data.nonce !== 'string' || !/^[0-9a-f-]{36}$/.test(data.nonce)) {
    return null;
  }
  const whole = (value) => (Number.isInteger(value) && value >= 0 && value <= 1_000_000 ? value : 0);
  if (data.kind === 'ready') {
    return { kind: 'ready', nonce: data.nonce };
  }
  if (data.kind === 'escape') {
    return { kind: 'escape', nonce: data.nonce };
  }
  if (data.kind === 'shown') {
    return { kind: 'shown', nonce: data.nonce, height: Math.min(whole(data.height), 20_000), pictures: whole(data.pictures), blocked: whole(data.blocked) };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Organising mail: what each change does to a row on screen, which rows it
// takes out of the place shown, which changes to offer, and the lines that
// say what came of one. `mail_change` makes the change in Gmail; the screen
// shows it at once and puts back what Gmail did not change.

// The most conversations one `mail_change` takes. More are sent in turn, 50 at a time.
export const MAIL_CHANGE_MOST = 50;

// The labels each change adds to and takes off a conversation, as the
// install's `mail_change` asks Gmail to. A label of the person's own is
// added or taken off by its ID.
const CHANGE_LABELS = {
  archive: { add: [], remove: ['INBOX'] },
  inbox: { add: ['INBOX'], remove: [] },
  read: { add: [], remove: ['UNREAD'] },
  unread: { add: ['UNREAD'], remove: [] },
  star: { add: ['STARRED'], remove: [] },
  unstar: { add: [], remove: ['STARRED'] },
  spam: { add: ['SPAM'], remove: ['INBOX'] },
  not_spam: { add: ['INBOX'], remove: ['SPAM'] },
  trash: { add: ['TRASH'], remove: [] },
  untrash: { add: [], remove: ['TRASH'] },
};

export const MAIL_CHANGES = [...Object.keys(CHANGE_LABELS), 'label_add', 'label_remove'];

function labelsOf(change, label) {
  if (change === 'label_add') {
    return { add: [label], remove: [] };
  }
  if (change === 'label_remove') {
    return { add: [], remove: [label] };
  }
  return CHANGE_LABELS[change];
}

// A row as the change leaves it: its labels moved, and unread exactly when
// it then has UNREAD.
export function changedRow(row, change, label = null) {
  const { add, remove } = labelsOf(change, label);
  const labels = [...row.labels.filter((one) => !remove.includes(one)), ...add.filter((one) => !row.labels.includes(one))];
  return { ...row, labels, unread: labels.includes('UNREAD') };
}

// Whether a change takes its conversations out of the place shown: the label
// the place lists by taken off, or the conversation moved to Spam or Trash,
// or out of them. A search (`''`) loses what goes to Spam or Trash only.
// A change that brings a conversation into a place does not add it: the next
// refresh lists the place again.
export function leavesPlace(place, change, label = null) {
  const tabs = ['primary', 'updates', 'promotions'];
  if (change === 'spam') {
    return place !== 'spam';
  }
  if (change === 'trash') {
    return place !== 'trash';
  }
  if (change === 'not_spam') {
    return place === 'spam';
  }
  if (change === 'untrash') {
    return place === 'trash';
  }
  if (change === 'archive') {
    return tabs.includes(place);
  }
  if (change === 'unstar') {
    return place === 'starred';
  }
  if (change === 'label_remove') {
    return place === `label:${label}`;
  }
  return false;
}

// The changes offered for the conversations picked, from their rows' labels,
// in their order: in Spam, Not spam and Trash; in Trash, Restore; elsewhere
// Archive, or Move to Inbox when one is out of it; Mark read, or Mark unread
// when none is unread; Star, or Unstar when all are starred; Label; Trash;
// Spam. Each with the key Gmail gives it.
export function mailActions(place, rows) {
  const all = (label) => rows.length > 0 && rows.every((row) => row.labels.includes(label));
  const any = (label) => rows.some((row) => row.labels.includes(label));
  if (place === 'spam') {
    return [
      { change: 'not_spam', name: 'Not spam', key: '' },
      { change: 'trash', name: 'Trash', key: '#' },
    ];
  }
  if (place === 'trash') {
    return [{ change: 'untrash', name: 'Restore', key: '' }];
  }
  return [
    all('INBOX') ? { change: 'archive', name: 'Archive', key: 'e' } : { change: 'inbox', name: 'Move to Inbox', key: '' },
    any('UNREAD') ? { change: 'read', name: 'Mark read', key: 'Shift+I' } : { change: 'unread', name: 'Mark unread', key: 'Shift+U' },
    all('STARRED') ? { change: 'unstar', name: 'Unstar', key: 's' } : { change: 'star', name: 'Star', key: 's' },
    { change: 'label', name: 'Label', key: 'l' },
    { change: 'trash', name: 'Trash', key: '#' },
    { change: 'spam', name: 'Spam', key: '!' },
  ];
}

// The person's own labels to offer in the label picker, by name, each with
// whether every conversation picked has it already, which takes it off.
export function labelChoices(labelsAnswer, rows) {
  return (labelsAnswer?.labels ?? [])
    .filter((label) => label.kind === 'label')
    .map((label) => ({ id: label.id, name: label.name, on: rows.length > 0 && rows.every((row) => row.labels.includes(label.id)) }));
}

// Conversations in turns of at most MAIL_CHANGE_MOST, in their order.
export function changeTurns(threads) {
  const turns = [];
  for (let from = 0; from < threads.length; from += MAIL_CHANGE_MOST) {
    turns.push(threads.slice(from, from + MAIL_CHANGE_MOST));
  }
  return turns;
}

const DONE_WORDS = {
  archive: ['Archived', 'archive'],
  inbox: ['Moved to the Inbox', 'move to the Inbox'],
  read: ['Marked read', 'mark read'],
  unread: ['Marked unread', 'mark unread'],
  star: ['Starred', 'star'],
  unstar: ['Unstarred', 'unstar'],
  label_add: ['Labelled', 'label'],
  label_remove: ['Took the label off', 'take the label off'],
  trash: ['Moved to Trash', 'move to Trash'],
  untrash: ['Restored', 'restore'],
  spam: ['Marked as spam', 'mark as spam'],
  not_spam: ['Marked as not spam', 'mark as not spam'],
};

const conversations = (count) => `${count} conversation${count === 1 ? '' : 's'}`;

// The one plain line that says what came of a change: how many were done,
// how many Gmail did not change and are back as they were, how many are no
// longer in Gmail and are gone from the list, and how many Diligent could not
// tell, which are read again.
export function changeLine(change, counts) {
  const [done, todo] = DONE_WORDS[change];
  const parts = [];
  if (counts.done > 0) {
    parts.push(`${done} ${conversations(counts.done)}.`);
  }
  if (counts.not_done > 0) {
    parts.push(`Gmail did not ${todo} ${conversations(counts.not_done)}; ${counts.not_done === 1 ? 'it is' : 'they are'} back as ${counts.not_done === 1 ? 'it was' : 'they were'}.`);
  }
  if (counts.gone > 0) {
    parts.push(`${counts.gone === 1 ? '1 conversation is' : `${counts.gone} conversations are`} no longer in Gmail, so ${counts.gone === 1 ? 'it has' : 'they have'} gone from the list.`);
  }
  if ((counts.unknown ?? 0) > 0) {
    parts.push(`Diligent could not tell whether Gmail made this change to ${conversations(counts.unknown)}; ${counts.unknown === 1 ? 'it is' : 'they are'} being read again from Gmail.`);
  }
  return parts.join(' ');
}

// A conversation's row from `thread_get`'s answer, as `mail_list` makes one:
// who wrote in it, its subject, the snippet of its newest message, when that
// came, how many messages, the labels of any of them, and whether it is
// unread. Messages are put in order by their time, as the install does.
export function rowFromThread(read) {
  const time = (message) => {
    const at = typeof message.at === 'string' ? Date.parse(message.at) : Number.NaN;
    return Number.isNaN(at) ? 0 : at;
  };
  const messages = [...read.messages].sort((a, b) => time(a) - time(b));
  const from = [];
  for (const message of messages) {
    const match = /^\s*"?([^"<]*?)"?\s*<([^>]*)>\s*$/.exec(message.from ?? '');
    const name = (match === null ? (message.from ?? '').trim() : match[1].trim() !== '' ? match[1].trim() : match[2].trim()).slice(0, 200);
    if (name !== '' && !from.includes(name) && from.length < 3) {
      from.push(name);
    }
  }
  const labels = [...new Set(messages.flatMap((message) => message.labels ?? []))];
  const newest = messages.at(-1);
  return {
    thread: read.thread,
    history_id: read.history_id ?? null,
    from,
    subject: read.subject ?? '',
    snippet: newest?.snippet ?? '',
    at: newest?.at ?? null,
    count: messages.length,
    labels,
    unread: labels.includes('UNREAD'),
  };
}

// The opposite of a change, which Undo makes on the conversations it changed.
const OPPOSITES = { archive: 'inbox', inbox: 'archive', read: 'unread', unread: 'read', star: 'unstar', unstar: 'star', label_add: 'label_remove', label_remove: 'label_add', trash: 'untrash', untrash: 'trash', spam: 'not_spam', not_spam: 'spam' };

export function oppositeChange(change) {
  return OPPOSITES[change];
}

// Which of the rows before a change it changed: those whose labels it moved.
// Undo is made on these alone, so it never changes a conversation the change left as it was.
export function rowsItChanged(before, change, label = null) {
  return before.filter((row) => {
    const after = changedRow(row, change, label);
    return after.labels.length !== row.labels.length || after.labels.some((one) => !row.labels.includes(one));
  });
}

// The order of a place with conversations a change took out put back where
// they were: the order before the change, keeping only what is still there
// or comes back, then anything listed since that was not there before.
export function orderPutBack(current, before, back) {
  const wanted = new Set([...current, ...back]);
  return [...before.filter((thread) => wanted.has(thread)), ...current.filter((thread) => !before.includes(thread))];
}

// ---------------------------------------------------------------------------
// Files.

// The largest file the install hands over, and the type of its file frame.
export const MAIL_FILE_LIMIT = 25 * 1024 * 1024;
export const FILE_FRAME_TYPE = 'text/plain; charset=us-ascii';
// What a file's bytes are carried under, beside its answer.
export const FILE_BYTES = Symbol('file bytes');

// Whether a file named in a message can be downloaded: it has a part to ask
// for it by, and a size within the limit.
export function canDownload(file) {
  return typeof file?.part === 'string' && Number.isSafeInteger(file.size) && file.size >= 0 && file.size <= MAIL_FILE_LIMIT;
}

// A file's size in words, as a person reads it.
export function fileSizeWords(size) {
  if (!Number.isSafeInteger(size) || size < 0) return '';
  if (size < 1024) return `${size} ${size === 1 ? 'byte' : 'bytes'}`;
  if (size < 1024 * 1024) return `${Math.max(1, Math.round(size / 1024))} KB`;
  return `${(size / 1024 / 1024).toFixed(1).replace(/\.0$/, '')} MB`;
}

// The answer and bytes of a whole file frame, or null when it is not one: the
// file's base64url letters, one line break, then the answer, which names the
// file's size, so the letters must be exactly as many as that size needs. A
// frame that stopped short, or does not end in that answer, is no file.
const LETTERS = /^[A-Za-z0-9_-]*$/;

export function fileFrameOf(frame) {
  const end = frame.indexOf(0x0a);
  if (end < 0) return null;
  let letters;
  let answer;
  try {
    const strict = new TextDecoder('utf-8', { fatal: true });
    letters = strict.decode(frame.subarray(0, end));
    answer = JSON.parse(strict.decode(frame.subarray(end + 1)));
  } catch {
    return null;
  }
  if (typeof answer !== 'object' || answer === null || answer.result !== 'file' || typeof answer.description !== 'string' || !LETTERS.test(letters)) return null;
  if (!Number.isSafeInteger(answer.size) || answer.size < 0 || letters.length !== Math.ceil((answer.size * 4) / 3)) return null;
  const plain = letters.replaceAll('-', '+').replaceAll('_', '/');
  const binary = atob(plain + '='.repeat((4 - (plain.length % 4)) % 4));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  if (bytes.length !== answer.size) return null;
  return { answer, bytes };
}
