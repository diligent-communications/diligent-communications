// Only the disposable SMS host enables this store. The Web Lock orders
// cooperating tabs through the IndexedDB commit observer.
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
}

const exact = (left, right) => JSON.stringify(canonical(left)) === JSON.stringify(canonical(right));

export function smsDraftStore(win, viewSession, isCurrent, inspect, replace) {
  const indexedDB = win.indexedDB;
  const locks = win.navigator?.locks;
  if (!indexedDB || !locks) return null;

  const prefix = `${viewSession}:`;
  const databaseName = 'diligent-simulated-sms-drafts';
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

  function withApproval(key, action) {
    return locks.request(databaseName, async () => {
      const record = await transaction('readonly', read(key));
      if (!active() || !record?.active?.input || typeof inspect !== 'function') return unavailable;
      return action(record);
    });
  }

  function replacementRequest(approval) {
    const proof = approval.replacementProof;
    const predecessor = approval.rollback;
    if (!proof || !predecessor?.accepted || proof.path.length !== 1 ||
        proof.path[0].intent !== predecessor.input.intent || predecessor.input.intent !== approval.input.replaces ||
        !exact(proof.choice, approval.choice)) return null;
    const draft = { version: approval.draftVersion ?? null, text: approval.input.text };
    const evidence = { session: viewSession, scope: proof.scope, input: approval.input, approval: predecessor.input,
      observed: proof.path[0].answer, source: proof.source, choice: proof.choice, draft };
    return { request_id: approval.input.request_id, proof: JSON.stringify(canonical(evidence)) };
  }

  return {
    read(key) {
      return transact('readonly', read(key));
    },
    async readSmsStatus(key, mount, intent) {
      return withApproval(key, async (record) => {
        if (record.active.input.intent !== intent) return unavailable;
        const answer = await inspect({ mount, approval: record.active.input, purpose: 'status', pending: !record.active.accepted });
        return active() && answer.result === 'verified' ? answer.snapshot : unavailable;
      });
    },
    async inspectSms(key, proof, observe) {
      if (!['status', 'route'].includes(proof.purpose) || proof.path.length !== 1 ||
          !['found', 'not_found'].includes(proof.path[0].answer.result)) return false;
      const inspected = await withApproval(key, async (record) => {
        if (proof.path[0].intent !== record.active.input.intent ||
            !exact(proof.input, record.active.input)) return false;
        const answer = await inspect({ mount: proof.mount, approval: record.active.input,
          purpose: proof.purpose, observed: proof.path[0].answer, pending: !record.active.accepted });
        // The host proved its own snapshot. The Web Lock orders only this
        // browser's draft record and the synchronous display or navigation.
        return active() && answer.result === 'verified' && observe(record, answer.target, answer.source);
      });
      return inspected === true;
    },
    async finalizeSms(key, { input, terminal, mount }, change) {
      const finalized = await withApproval(key, async (record) => {
        if (!record.active.accepted || !exact(record.active.input, input) || terminal.status?.intent !== input.intent ||
            !['sent', 'delivered'].includes(terminal.status.state) || terminal.hold !== null ||
            terminal.replaced_by !== null || terminal.retry !== null) return false;
        const checked = await inspect({ mount, approval: input, purpose: 'status', observed: terminal });
        if (!active() || checked.result !== 'verified' || !exact(checked.snapshot, terminal)) return false;
        let released = false;
        await write(key, (current) => {
          if (!exact(current, record)) return current;
          const next = change(current);
          // A successful snapshot read cannot authorize dropping custody.
          if (!next?.completed?.some((kept) => exact(kept.approval, current.active) &&
              exact(kept.terminal, terminal))) return current;
          released = next !== current;
          return next;
        });
        return released;
      });
      return finalized === true;
    },
    async sendSmsReplacement(key, input, proof, current) {
      return withApproval(key, (record) => {
        const approval = record.active;
        if (!current() || !exact(approval.input, input) || approval.accepted || !exact(approval.replacementProof, proof) ||
            proof.scope.key !== key) return unavailable;
        const choice = approval.choice;
        const pair = JSON.stringify([choice.party, choice.to, choice.line]);
        const slot = approval.draftFor ? JSON.stringify([approval.draftFor, pair]) : pair;
        const saved = record.drafts[slot];
        const draft = typeof saved === 'string' ? { text: saved, version: null } : saved;
        const request = replacementRequest(approval);
        if (!request || !draft || draft.conflicts?.length || draft.version !== (approval.draftVersion ?? null) ||
            draft.text !== input.text) return unavailable;
        // The same lock excludes cooperating draft writers until the exact
        // envelope is admitted under the server's source and family checks.
        return replace(request, current);
      });
    },
    async readSmsReplacementDisposition(key, input) {
      return withApproval(key, async (record) => {
        const approval = record.active;
        if (approval.accepted || !exact(approval.input, input)) return unavailable;
        const request = replacementRequest(approval);
        if (!request) return unavailable;
        const answer = await inspect({ purpose: 'disposition', approval: input, request });
        return active() && answer.result === 'verified' ? { result: 'kept', input, answer: answer.kept } : unavailable;
      });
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

  // A release already holds the same lock across its Host check and commit.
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
