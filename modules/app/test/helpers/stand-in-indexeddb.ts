// A stand-in for the browser's IndexedDB, for the Mail tab's tests. It is test
// code, and it is not a browser.
import assert from 'node:assert/strict';

// A stand-in for the browser's IndexedDB, as far as the cache uses it: one
// database at a time, its one store of records by `id`, requests that answer
// on the next turn, and transactions that complete after their requests, or
// abort. An open that finds no database makes one only when its upgrade is
// not aborted, as the browser does. `deleted` lists each database deleted,
// `opened` counts the opens, and `deleting` makes the next deletes fail
// (`error`) or wait on another tab forever (`blocked`), each leaving the
// database as it was. `pause` holds every open until it is released.
export function standInIndexedDB() {
  const databases = new Map<string, Map<string, unknown>>();
  const deleted: string[] = [];
  const later = (work: () => void) => queueMicrotask(work);
  const stand = {
    databases,
    deleted,
    opened: 0,
    deleting: null as 'error' | 'blocked' | null,
    paused: null as null | { arrive(): void; gate: Promise<void> },
    pause() {
      let arrive!: () => void;
      let release!: () => void;
      const reached = new Promise<void>((resolve) => (arrive = resolve));
      const gate = new Promise<void>((resolve) => (release = resolve));
      stand.paused = { arrive, gate };
      return {
        reached,
        release() {
          stand.paused = null;
          release();
        },
      };
    },
    open(name: string, version: number) {
      assert.equal(version, 1);
      stand.opened += 1;
      const request: Record<string, any> = {};
      const paused = stand.paused;
      paused?.arrive();
      const start = paused === null ? Promise.resolve() : paused.gate;
      void start.then(() => later(() => {
        const fresh = !databases.has(name);
        const store = databases.get(name) ?? new Map<string, unknown>();
        const records = store;
        const made: string[] = [];
        const db = {
          onversionchange: null,
          close() {},
          createObjectStore(storeName: string, options: { keyPath: string }) {
            made.push(`${storeName}:${options.keyPath}`);
          },
          transaction(storeName: string) {
            assert.equal(storeName, 'records');
            const tx: Record<string, any> = {};
            let ended = false;
            const answer = (value: () => unknown) => {
              const asked: Record<string, any> = {};
              later(() => {
                if (ended) {
                  return;
                }
                asked.result = value();
                asked.onsuccess?.();
              });
              return asked;
            };
            tx.objectStore = () => ({
              get: (id: string) => answer(() => structuredClone(records.get(id))),
              getAll: () => answer(() => [...records.values()].map((one) => structuredClone(one))),
              put: (record: { id: string }) => {
                assert.equal(ended, false, 'a put on an ended transaction');
                records.set(record.id, structuredClone(record));
              },
              delete: (id: string) => {
                assert.equal(ended, false, 'a delete on an ended transaction');
                records.delete(id);
              },
            });
            tx.abort = () => {
              if (!ended) {
                ended = true;
                tx.error = new Error('AbortError');
                later(() => tx.onabort?.());
              }
            };
            setTimeout(() => {
              if (!ended) {
                ended = true;
                tx.oncomplete?.();
              }
            }, 0);
            return tx;
          },
        };
        request.result = db;
        if (fresh) {
          // The browser makes the database for the upgrade; an aborted upgrade leaves none.
          let aborted = false;
          request.transaction = {
            abort() {
              aborted = true;
            },
          };
          request.onupgradeneeded?.();
          if (aborted) {
            request.error = new Error('AbortError');
            request.onerror?.();
            return;
          }
          assert.deepEqual(made, ['records:id'], 'one store of records, by id');
          databases.set(name, store);
        }
        request.onsuccess?.();
      }));
      return request;
    },
    deleteDatabase(name: string) {
      const request: Record<string, any> = {};
      later(() => {
        if (stand.deleting === 'error') {
          request.error = new Error('UnknownError');
          request.onerror?.();
          return;
        }
        if (stand.deleting === 'blocked') {
          request.onblocked?.();
          return;
        }
        deleted.push(name);
        databases.delete(name);
        request.onsuccess?.();
      });
      return request;
    },
  };
  return stand;
}
