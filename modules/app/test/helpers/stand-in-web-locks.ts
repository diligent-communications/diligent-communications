// Share one instance across fixture tabs to serialize callbacks by lock name.
export function standInWebLocks() {
  const queues = new Map<string, Promise<unknown>>();
  return {
    request<T>(name: string, work: () => T): Promise<T> {
      const next = (queues.get(name) ?? Promise.resolve()).then(work);
      const settled = next.catch(() => undefined);
      queues.set(name, settled);
      void settled.then(() => {
        if (queues.get(name) === settled) queues.delete(name);
      });
      return next;
    },
  };
}
