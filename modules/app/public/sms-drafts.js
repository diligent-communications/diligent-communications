// The SMS composer's private draft store. It keeps drafts and the active
// approval envelope; the Host verifies every observation through its custody
// operations. The Web Lock orders cooperating tabs through the IndexedDB
// commit observer.
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
}

const exact = (left, right) => JSON.stringify(canonical(left)) === JSON.stringify(canonical(right));

export const SMS_DRAFT_DATABASE = 'diligent-sms-drafts';
export const SIMULATED_SMS_DRAFT_DATABASE = 'diligent-simulated-sms-drafts';
// The pending marker holds only that cleanup is needed, never message content.
export const SMS_DRAFT_WIPE_MARKER = 'diligent-sms-drafts-wipe:';

const markerKey = (databaseName) => `${SMS_DRAFT_WIPE_MARKER}${databaseName}`;
const storageOf = (win) => {
  try {
    return win?.localStorage ?? null;
  } catch {
    return null;
  }
};
const markPending = (win, databaseName) => {
  try {
    storageOf(win)?.setItem(markerKey(databaseName), 'pending');
  } catch {
    // No local marker: the best-effort clear below still runs.
  }
};
const clearPending = (win, databaseName) => {
  try {
    storageOf(win)?.removeItem(markerKey(databaseName));
  } catch {
    // Nothing else can be done if the browser refuses storage.
  }
};

export function pendingSmsDraftWipes(win) {
  return [SMS_DRAFT_DATABASE, SIMULATED_SMS_DRAFT_DATABASE].filter((name) => {
    try {
      return storageOf(win)?.getItem(markerKey(name)) === 'pending';
    } catch {
      return false;
    }
  });
}

function deleteSmsDatabase(win, databaseName) {
  const indexedDB = win?.indexedDB;
  if (!indexedDB) return Promise.resolve(true);
  return new Promise((resolve) => {
    try {
      const request = indexedDB.deleteDatabase(databaseName);
      request.onsuccess = () => resolve(true);
      request.onerror = () => resolve(false);
      request.onblocked = () => resolve(false);
    } catch {
      resolve(false);
    }
  });
}

// Best effort to remove saved words, recipients and file bytes when
// deleteDatabase reports an error.
function clearSmsDatabase(win, databaseName) {
  const indexedDB = win?.indexedDB;
  if (!indexedDB) return Promise.resolve(true);
  return new Promise((resolve) => {
    let request;
    try {
      request = indexedDB.open(databaseName, 1);
    } catch {
      resolve(false);
      return;
    }
    request.onupgradeneeded = () => {
      try {
        request.result.createObjectStore('records', { keyPath: 'id' });
      } catch {
        // The store already exists.
      }
    };
    request.onerror = () => resolve(false);
    request.onblocked = () => resolve(false);
    request.onsuccess = () => {
      const database = request.result;
      const fail = () => {
        try { database.close(); } catch { /* already closed */ }
        resolve(false);
      };
      try {
        const tx = database.transaction('records', 'readwrite');
        const store = tx.objectStore('records');
        const all = store.getAll();
        all.onsuccess = () => {
          for (const record of all.result ?? []) store.delete(record.id);
        };
        tx.oncomplete = () => {
          try { database.close(); } catch { /* already closed */ }
          resolve(true);
        };
        tx.onerror = fail;
        tx.onabort = fail;
      } catch {
        fail();
      }
    };
  });
}

// Remove a whole SMS draft database, including records from a prior sign-in
// whose in-memory store handle no longer exists in this tab. A failed delete
// keeps a cleanup marker and clears the records where possible for retry.
export async function wipeSmsDrafts(win, databaseName = SMS_DRAFT_DATABASE) {
  markPending(win, databaseName);
  const deleted = await deleteSmsDatabase(win, databaseName);
  if (!deleted) await clearSmsDatabase(win, databaseName);
  if (deleted) clearPending(win, databaseName);
  return deleted;
}

export async function wipeAllSmsDrafts(win) {
  const results = await Promise.all([
    wipeSmsDrafts(win, SMS_DRAFT_DATABASE),
    wipeSmsDrafts(win, SIMULATED_SMS_DRAFT_DATABASE),
  ]);
  return results.every(Boolean);
}

// Retry any wipe a failed delete left pending on the next app start.
export async function retrySmsDraftsWipe(win) {
  const pending = pendingSmsDraftWipes(win);
  if (pending.length === 0) return true;
  const results = await Promise.all(pending.map((name) => wipeSmsDrafts(win, name)));
  return results.every(Boolean);
}

export function smsDraftStore(win, viewSession, isCurrent, inspect, replace, databaseName = SIMULATED_SMS_DRAFT_DATABASE) {
  const indexedDB = win.indexedDB;
  const locks = win.navigator?.locks;
  if (!indexedDB || !locks) return null;

  const prefix = `${viewSession}:`;
  let retired = false;
  const active = () => !retired && isCurrent();
  const open = () => new Promise((resolve, reject) => {
    const request = indexedDB.open(databaseName, 1);
    request.onupgradeneeded = () => request.result.createObjectStore('records', { keyPath: 'id' });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error('The SMS draft store is busy.'));
  });

  async function transaction(mode, work, afterCommit, allowRetired = false) {
    if (!allowRetired && !active()) throw new Error('The SMS draft session has ended.');
    const database = await open();
    try {
      return await new Promise((resolve, reject) => {
        const tx = database.transaction('records', mode);
        let value;
        let failed;
        tx.onabort = () => reject(failed ?? tx.error ?? new Error('The SMS draft transaction was interrupted.'));
        tx.onerror = () => reject(failed ?? tx.error);
        tx.oncomplete = () => {
          if (!allowRetired && !active()) { reject(new Error('The SMS draft session has ended.')); return; }
          try {
            afterCommit?.(value);
            resolve(value);
          } catch (error) {
            reject(error);
          }
        };
        work(tx.objectStore('records'), (result) => {
          if (!allowRetired && !active()) {
            tx.abort();
            return;
          }
          value = result;
        }, (error) => {
          failed = error;
          tx.abort();
        });
      });
    } finally {
      database.close();
    }
  }

  const transact = (...args) => locks.request(databaseName, () => transaction(...args));
  const read = (key) => (records, done) => {
    const request = records.get(prefix + key);
    request.onsuccess = () => done(request.result?.data ?? null);
  };
  const unavailable = { result: 'unavailable', description: 'The current approval could not be verified.' };

  async function approvalAt(key) {
    if (!active() || typeof inspect !== 'function') return null;
    return (await transact('readonly', read(key)))?.active ?? null;
  }

  function observeApproval(key, approval, observe) {
    return locks.request(databaseName, async () => {
      const record = await transaction('readonly', read(key));
      if (!active() || !exact(record?.active, approval)) return false;
      return observe(record);
    });
  }

  function replacementRequest(approval) {
    const proof = approval.replacementProof;
    const predecessor = approval.rollback;
    if (!proof || !predecessor?.accepted || proof.path.length !== 1 ||
        proof.path[0].intent !== predecessor.input.intent || predecessor.input.intent !== approval.input.replaces ||
        !exact(proof.choice, approval.choice)) return null;
    const draft = { version: approval.draftVersion ?? null, text: approval.input.text };
    // The predecessor is named by its durable identity, never by resending its
    // attachment bytes. The install looks the approval up and verifies freshness.
    const evidence = { session: viewSession, scope: proof.scope, input: approval.input,
      approval: { intent: predecessor.input.intent, request_id: predecessor.input.request_id },
      observed: proof.path[0].answer, source: proof.source, choice: proof.choice, draft };
    return { request_id: approval.input.request_id, proof: JSON.stringify(canonical(evidence)) };
  }

  return {
    read(key) {
      return transact('readonly', read(key));
    },
    async readSmsStatus(key, mount, intent) {
      const approval = await approvalAt(key);
      if (!approval?.input || approval.input.intent !== intent) return unavailable;
      const answer = await inspect({ mount, approval: approval.input, purpose: 'status', pending: !approval.accepted });
      return answer.result === 'verified' && await observeApproval(key, approval, () => true) ? answer.snapshot : unavailable;
    },
    async inspectSms(key, proof, observe) {
      const { purpose, path, mount, origin } = proof;
      const savedRoute = purpose === 'historical-route' || purpose === 'pending-route';
      if (savedRoute ? path.length !== 0 : !['status', 'route'].includes(purpose) || path.length !== 1 ||
          !['found', 'not_found'].includes(path[0].answer.result)) return false;
      const approval = await approvalAt(key);
      if (!approval?.input || !exact(proof.input, approval.input)) return false;
      if (purpose === 'pending-route' && (approval.accepted || !approval.input.replaces || !approval.rollback?.accepted)) return false;
      if (!savedRoute && path[0].intent !== approval.input.intent) return false;
      const answer = await inspect({ mount, approval: approval.input, purpose,
        ...(savedRoute ? { origin, predecessor: approval.rollback?.input } :
          { observed: path[0].answer, pending: !approval.accepted }) });
      if (answer.result !== 'verified') return false;
      // The Host proves its own snapshot. Recheck the local approval after
      // the request and keep the lock only for synchronous publication.
      return await observeApproval(key, approval, (record) => observe(record, answer.target, answer.source)) === true;
    },
    async finalizeSms(key, { input, terminal, mount }, change) {
      const approval = await approvalAt(key);
      if (!approval?.accepted || !exact(approval.input, input) || terminal.status?.intent !== input.intent ||
          !['sent', 'delivered'].includes(terminal.status.state) || terminal.hold !== null ||
          terminal.replaced_by !== null || terminal.retry !== null) return false;
      const checked = await inspect({ mount, approval: input, purpose: 'status', observed: terminal });
      if (!active() || checked.result !== 'verified' || !exact(checked.snapshot, terminal)) return false;
      let released = false;
      await locks.request(databaseName, () => write(key, (current) => {
        if (!exact(current?.active, approval)) return current;
        const next = change(current);
        if (!next?.completed?.some((kept) => exact(kept.approval, approval) && exact(kept.terminal, terminal))) return current;
        released = next !== current;
        return next;
      }));
      return released;
    },
    async sendSmsReplacement(key, input, proof, current) {
      const approval = await approvalAt(key);
      if (!approval?.input) return unavailable;
      let dispatch;
      await observeApproval(key, approval, (record) => {
        if (!current() || !exact(approval.input, input) || approval.accepted || !exact(approval.replacementProof, proof) ||
            proof.scope.key !== key) return;
        const choice = approval.choice;
        const pair = JSON.stringify([choice.party, choice.to, choice.line]);
        const slot = approval.draftFor ? JSON.stringify([approval.draftFor, pair]) : pair;
        const saved = record.drafts[slot];
        const draft = typeof saved === 'string' ? { text: saved, version: null } : saved;
        const request = replacementRequest(approval);
        if (!request || !draft || draft.conflicts?.length || draft.version !== (approval.draftVersion ?? null) ||
            draft.text !== input.text) return;
        // Start only the still-current envelope. The durable local approval
        // holds its identity while the Host independently checks admission.
        dispatch = replace(request, current);
      });
      if (!dispatch) return unavailable;
      const answer = await dispatch;
      return active() && current() && await observeApproval(key, approval, () => true) ? answer : unavailable;
    },
    async readSmsReplacementDisposition(key, input) {
      const approval = await approvalAt(key);
      if (!approval || approval.accepted || !exact(approval.input, input)) return unavailable;
      const request = replacementRequest(approval);
      if (!request) return unavailable;
      const answer = await inspect({ purpose: 'disposition', request });
      return answer.result === 'verified' && await observeApproval(key, approval, () => true)
        ? { result: 'kept', input, answer: answer.kept } : unavailable;
    },
    update(key, change, onCommit) {
      return locks.request(databaseName, () => write(key, change, onCommit));
    },
    retire() {
      retired = true;
      return transact('readwrite', (records, done) => {
        const request = records.getAll();
        request.onsuccess = () => {
          for (const { id } of request.result) {
            if (id.startsWith(prefix)) records.delete(id);
          }
          done(null);
        };
      }, null, true);
    },
  };

  function write(key, change, onCommit) {
    return transaction('readwrite', (records, done, abort) => {
      const id = prefix + key;
      const request = records.get(id);
      request.onsuccess = () => {
        if (!active()) { abort(new Error('The SMS draft session has ended.')); return; }
        try {
          const current = request.result?.data ?? null;
          const next = change(current);
          if (next !== current) records.put({ id, data: next });
          done(next);
        } catch (error) {
          abort(error);
        }
      };
    }, onCommit);
  }
}
