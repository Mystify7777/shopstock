// A fake LockManager with the Web Locks semantics that matter to sync: one holder per name at a
// time, granted first-come first-served, released when the holder's callback settles (resolves OR
// throws). `failWith` makes every request be rejected, as a browser can (for example when the page's
// origin does not allow locks).
export function createFakeLocks() {
  const tails = new Map();
  const held = new Set();
  const state = {
    granted: [], // names, in the order locks were granted
    held, // names held right now
    maxHeld: 0, // the most locks (of any name) held at once
    failWith: null,
    request(name, callback) {
      if (state.failWith) return Promise.reject(state.failWith);
      const tail = tails.get(name) ?? Promise.resolve();
      const run = tail.then(async () => {
        held.add(name);
        state.granted.push(name);
        state.maxHeld = Math.max(state.maxHeld, held.size);
        try {
          return await callback({ name });
        } finally {
          held.delete(name);
        }
      });
      tails.set(name, run.catch(() => {}));
      return run;
    },
  };
  return state;
}
