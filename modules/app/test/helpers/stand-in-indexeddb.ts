// A stand-in for the browser's IndexedDB, for the Mail tab's tests. It is test
// code, and it is not a browser.
import assert from 'node:assert/strict';

// A stand-in for the browser's IndexedDB, as far as the cache uses it: one
// database at a time, its one store of records by `id`, requests that answer
// on the next turn, and transactions that complete after their requests.
// `deleted` lists each database deleted.
export function standInIndexedDB() {
  const databases = new Map<string, Map<string, unknown>>();
  const deleted: string[] = [];
  const later = (work: () => void) => queueMicrotask(work);
  return {
    databases,
    deleted,
    open(name: string, version: number) {
      assert.equal(version, 1);
      const request: Record<string, any> = {};
      later(() => {
        let store = databases.get(name);
        const fresh = store === undefined;
        if (store === undefined) {
          store = new Map();
          databases.set(name, store);
        }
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
            const answer = (value: () => unknown) => {
              const asked: Record<string, any> = {};
              later(() => {
                asked.result = value();
                asked.onsuccess?.();
              });
              return asked;
            };
            tx.objectStore = () => ({
              get: (id: string) => answer(() => structuredClone(records.get(id))),
              getAll: () => answer(() => [...records.values()].map((one) => structuredClone(one))),
              put: (record: { id: string }) => {
                records.set(record.id, structuredClone(record));
              },
              delete: (id: string) => {
                records.delete(id);
              },
            });
            setTimeout(() => tx.oncomplete?.(), 0);
            return tx;
          },
        };
        request.result = db;
        if (fresh) {
          request.onupgradeneeded?.();
          assert.deepEqual(made, ['records:id'], 'one store of records, by id');
        }
        request.onsuccess?.();
      });
      return request;
    },
    deleteDatabase(name: string) {
      const request: Record<string, any> = {};
      later(() => {
        deleted.push(name);
        databases.delete(name);
        request.onsuccess?.();
      });
      return request;
    },
  };
}
