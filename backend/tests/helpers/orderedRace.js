// Runs two writes against the same owner in one fixed interleaving, driven by events, not time:
//
//   1. `first` starts and runs until it has taken the owner's counter and read what it needs,
//      then is held just before it appends to the log (it still holds the counter).
//   2. `second` starts and loses a write conflict on that counter. The helper SEES the conflict.
//   3. From then on, `second`'s further attempts wait until `first` has fully finished, so
//      `second` cannot use up its retry budget while `first` commits, however slow that is.
//   4. `first` is released. `second` retries once, after `first`'s commit.
//
// Nothing here sleeps or counts attempts, so the outcome is the same on a slow database.

import { Change, ChangeCounter } from '../../src/models/changeLogModel.js';

const deferred = () => {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
};
const within = (promise, label, ms = 15_000) =>
  Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), ms))]);

/** @returns {Promise<{ firstResult: any, secondResult: any }>} */
export async function orderedRace(t, { first, second }) {
  const paused = deferred();
  const release = deferred();
  const conflicted = deferred();
  const firstDone = deferred();
  let held = false;
  let sawConflict = false;

  const realCreate = Change.create.bind(Change);
  const realTake = ChangeCounter.findOneAndUpdate.bind(ChangeCounter);

  t.mock.method(Change, 'create', async (...args) => {
    if (!held) { held = true; paused.resolve(); await release.promise; }
    return realCreate(...args);
  });
  t.mock.method(ChangeCounter, 'findOneAndUpdate', (...args) => {
    const query = realTake(...args);
    const then = query.then.bind(query);
    query.then = (ok, fail) => {
      const run = () => then(ok, (err) => {
        if (held && !sawConflict) { sawConflict = true; conflicted.resolve(); }
        return fail ? fail(err) : Promise.reject(err);
      });
      return sawConflict ? firstDone.promise.then(run) : run(); // after the one conflict: wait for `first`
    };
    return query;
  });

  const firstRun = first();
  firstRun.then(() => firstDone.resolve(), () => firstDone.resolve());
  await within(paused.promise, 'the first write to reach its append');
  const secondRun = second();
  await within(conflicted.promise, 'the second write to lose a conflict on the counter');
  release.resolve();
  const [firstResult, secondResult] = await Promise.all([firstRun, secondRun]);
  return { firstResult, secondResult };
}
