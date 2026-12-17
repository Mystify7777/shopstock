// #39 slice 3, Atlas verification gate. DO NOT MERGE: deploy from a throwaway branch, run it,
// record the numbers, delete it. Mounted only when ATLAS_GATE=on, and it refuses to run unless
// the database name looks disposable. Every run uses its own synthetic owner and removes it.

import { isDeepStrictEqual } from 'node:util';
import { Router } from 'express';
import mongoose from 'mongoose';
import { requireAuth } from '../middleware/requireAuth.js';
import { AppError } from '../middleware/AppError.js';
import { Change, ChangeCounter } from '../models/changeLogModel.js';
import { Product } from '../models/productModel.js';
import { Unit } from '../models/classificationModel.js';
import { createClassificationService } from '../services/classificationService.js';
import { createProductService } from '../services/productService.js';
import { backfillChanges, backfillDocument, SYNCED_MODELS } from '../scripts/backfillChanges.js';

const owner = (label) => `gate-${label}-${Date.now()}`;
const normalise = (doc) => JSON.parse(JSON.stringify(doc));
const percentile = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];

function assertDisposableDatabase() {
  const name = mongoose.connection.name ?? '';
  if (!/gate|test|scratch/i.test(name)) {
    throw new AppError('FORBIDDEN', `Refusing to run on database "${name}": its name must contain gate, test or scratch.`);
  }
}

async function cleanup(ownerId) {
  for (const Model of SYNCED_MODELS) await Model.deleteMany({ ownerId });
  await Change.deleteMany({ ownerId });
  await ChangeCounter.deleteOne({ _id: ownerId });
}

const state = async (ownerId) => ({
  counter: (await ChangeCounter.findById(ownerId).lean())?.rev ?? 0,
  entries: await Change.countDocuments({ ownerId }),
  units: await Unit.countDocuments({ ownerId })
});

/** Counter-plus-append contention through the real write path. */
export async function contention({ writers, total = 200 }) {
  const ownerId = owner('contention');
  const units = createClassificationService(Unit);
  await units.upsert(ownerId, 'warm', { name: 'warm' }); // creates the counter
  let attempts = 0;
  const real = ChangeCounter.findOneAndUpdate.bind(ChangeCounter);
  ChangeCounter.findOneAndUpdate = (...args) => { attempts += 1; return real(...args); };
  const times = [];
  let failed = 0;
  try {
    const one = async (i) => {
      const started = performance.now();
      try { await units.upsert(ownerId, `u${i}`, { name: `n${i}` }); } catch { failed += 1; }
      times.push(performance.now() - started);
    };
    for (let i = 0; i < total; i += writers) {
      await Promise.all(Array.from({ length: Math.min(writers, total - i) }, (_, k) => one(i + k)));
    }
    times.sort((a, b) => a - b);
    const after = await state(ownerId);
    return {
      writers, total, failed,
      p50Ms: Math.round(percentile(times, 0.5)), p95Ms: Math.round(percentile(times, 0.95)), maxMs: Math.round(times.at(-1)),
      attemptsPerCommit: +(attempts / total).toFixed(2),
      // Correctness, whatever the timing: every request either committed completely or changed
      // nothing, and the counter, the documents and the log agree.
      consistent: after.counter === after.entries,
      everyRequestCommittedOrChangedNothing: after.units === total - failed + 1 // +1: the warm-up write
    };
  } finally {
    ChangeCounter.findOneAndUpdate = real;
    await cleanup(ownerId);
  }
}

/** Another transaction holds the counter, so every attempt conflicts: the write must give up cleanly. */
export async function exhaustion() {
  const ownerId = owner('exhaustion');
  const units = createClassificationService(Unit);
  await units.upsert(ownerId, 'warm', { name: 'warm' });
  const before = await state(ownerId);
  const holder = await mongoose.startSession();
  holder.startTransaction();
  await ChangeCounter.findOneAndUpdate({ _id: ownerId }, { $inc: { rev: 1 } }, { session: holder });
  const started = Date.now();
  let outcome;
  try {
    await units.upsert(ownerId, 'blocked', { name: 'blocked' });
    outcome = { code: 'NO ERROR (unexpected)' };
  } catch (err) {
    outcome = { code: err.code ?? err.name, status: err.status };
  }
  const elapsedMs = Date.now() - started;
  await holder.abortTransaction();
  await holder.endSession();
  const after = await state(ownerId);
  await cleanup(ownerId);
  return { ...outcome, elapsedMs, before, after, unchanged: isDeepStrictEqual(before, after) };
}

const deferred = () => {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
};
const within = (promise, label, ms = 10_000) =>
  Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), ms))]);

/** The newest logged version of every document of the owner, and the documents' own current state. */
async function compareLogToState(ownerId, Model) {
  const entries = await Change.find({ ownerId }).sort({ rev: 1 }).lean();
  const latest = new Map();
  for (const entry of entries) for (const d of entry.docs) latest.set(d.docId, { rev: entry.rev, doc: d.doc });
  let stale = 0;
  let unlogged = 0;
  const unloggedIds = [];
  for await (const stored of Model.find({ ownerId }).lean().cursor()) {
    const logged = latest.get(stored._id);
    if (!logged) { unlogged += 1; unloggedIds.push(stored._id); }
    else if (!isDeepStrictEqual(normalise(logged.doc), normalise(stored))) stale += 1;
  }
  const counter = (await ChangeCounter.findById(ownerId).lean())?.rev ?? 0;
  const gapFree = entries.every((e, i) => e.rev === i + 1) && counter === entries.length;
  return { entries, stale, unlogged, unloggedIds, gapFree };
}

/**
 * One backfill and one live write on the SAME document, interleaved in a fixed order with no
 * timing: the party that goes first is held after its work and before its append (so it holds
 * the owner's counter); the other starts only then, and the first is released only once the
 * other has actually hit a write conflict on that counter.
 *
 * @param {{ first: 'backfill' | 'live' }} options
 */
export async function backfillRaceOrdered({ first }) {
  const ownerId = owner(`ordered-${first}`);
  const id = `${ownerId}-p`;
  const now = new Date();
  await Product.collection.insertOne({ _id: id, ownerId, name: 'Old', quantity: 0, archived: false, fieldTimestamps: {}, createdAt: now, updatedAt: now });
  const products = createProductService(Product);

  const paused = deferred();
  const release = deferred();
  const conflicted = deferred();
  let heldOnce = false;
  const realCreate = Change.create.bind(Change);
  const realTake = ChangeCounter.findOneAndUpdate.bind(ChangeCounter);
  // The first append of the run is the first party's: hold it there.
  Change.create = async (...args) => {
    if (!heldOnce) { heldOnce = true; paused.resolve(); await release.promise; }
    return realCreate(...args);
  };
  // Tell us when somebody's attempt to take the counter loses a write conflict.
  // After that one conflict, the loser's further attempts wait until the first party has fully
  // finished, so a slow commit cannot use up the loser's retry budget.
  const firstDone = deferred();
  let sawConflict = false;
  ChangeCounter.findOneAndUpdate = (...args) => {
    const query = realTake(...args);
    const then = query.then.bind(query);
    query.then = (ok, fail) => {
      const run = () => then(ok, (err) => {
        if (heldOnce && !sawConflict) { sawConflict = true; conflicted.resolve(); }
        return fail ? fail(err) : Promise.reject(err);
      });
      return sawConflict ? firstDone.promise.then(run) : run();
    };
    return query;
  };

  try {
    const backfill = () => backfillDocument(Product, ownerId, id);
    const live = () => products.upsert(ownerId, id, { notes: 'Live' });
    const firstRun = first === 'backfill' ? backfill() : live();
    firstRun.then(() => firstDone.resolve(), () => firstDone.resolve());
    await within(paused.promise, 'the first party to reach its append');
    const secondRun = first === 'backfill' ? live() : backfill();
    await within(conflicted.promise, 'the second party to hit a conflict on the counter');
    release.resolve();
    const [firstResult, secondResult] = await Promise.all([firstRun, secondRun]);

    const { entries, stale, unlogged, gapFree } = await compareLogToState(ownerId, Product);
    const versions = entries.flatMap((e) => e.docs).map((d) => d.doc.notes ?? null);
    return {
      first, backfillAppended: first === 'backfill' ? firstResult : secondResult,
      versions, entries: entries.length, stale, unlogged, gapFree
    };
  } finally {
    release.resolve();
    Change.create = realCreate;
    ChangeCounter.findOneAndUpdate = realTake;
    await cleanup(ownerId);
  }
}

/**
 * Stress: backfill while a live writer hammers the same documents with no pause. Timing decides
 * how many documents the backfill gives up on after its bounded retries, so this asserts only
 * what must hold under ANY timing:
 *   - no document's newest log entry is older than its stored state (stale === 0);
 *   - revisions have no gaps;
 *   - every unlogged document is one the backfill reported as failed (none wrongly skipped).
 * Then, with the live writer stopped, a second backfill must complete the job.
 */
export async function backfillRace({ documents = 150 }) {
  const ownerId = owner('backfill');
  const now = new Date();
  await Product.collection.insertMany(Array.from({ length: documents }, (_, i) => ({
    _id: `${ownerId}-p${i}`, ownerId, name: `P${i}`, quantity: 0, archived: false, fieldTimestamps: {}, createdAt: now, updatedAt: now
  })));
  const products = createProductService(Product);
  let running = true;
  let liveWrites = 0;
  let liveFailed = 0;
  const live = (async () => {
    while (running) {
      const id = `${ownerId}-p${Math.floor(Math.random() * documents)}`;
      try { await products.upsert(ownerId, id, { notes: `live ${liveWrites}` }); liveWrites += 1; } catch { liveFailed += 1; }
    }
  })();
  const givenUp = new Set();
  const totals = await backfillChanges([Product], { only: ownerId, onFailure: (_kind, id) => givenUp.add(id) });
  running = false;
  await live;

  const underLoad = await compareLogToState(ownerId, Product);
  const wronglySkipped = underLoad.unloggedIds.filter((id) => !givenUp.has(id)).length;

  // backfill.failed counts documents given up on; givenUp is the same documents by id; unlogged is
  // the part of them that no live write logged afterwards. The rest were rescued: a live write to
  // that document committed after the backfill gave up. Prove it from the log: the first entry of
  // each rescued document must be a live write (the backfill never logged it).
  const stillUnlogged = new Set(underLoad.unloggedIds);
  const rescuedIds = [...givenUp].filter((id) => !stillUnlogged.has(id));
  const firstEntry = new Map();
  for (const entry of underLoad.entries) for (const d of entry.docs) if (!firstEntry.has(d.docId)) firstEntry.set(d.docId, d.doc);
  const rescuedByLiveWrite = rescuedIds.filter((id) => String(firstEntry.get(id)?.notes ?? '').startsWith('live')).length;

  const rerun = await backfillChanges([Product], { only: ownerId });
  const finished = await compareLogToState(ownerId, Product);
  await cleanup(ownerId);
  return {
    documents, backfill: totals, liveWrites, liveFailed, entries: underLoad.entries.length,
    stale: underLoad.stale, gapFree: underLoad.gapFree,
    unlogged: underLoad.unlogged, givenUp: givenUp.size, wronglySkipped,
    rescued: rescuedIds.length, rescuedByLiveWrite,
    rerun, finished: { stale: finished.stale, unlogged: finished.unlogged, gapFree: finished.gapFree }
  };
}

export function createGateRouter(authConfig) {
  const router = Router();
  router.use(requireAuth({ secret: authConfig.jwtAccessSecret }));
  const run = (fn) => async (req, res, next) => {
    try {
      assertDisposableDatabase();
      res.json(await fn(req.query));
    } catch (err) {
      next(err);
    }
  };
  router.post('/contention', run((q) => contention({ writers: Math.min(Number(q.writers) || 1, 50), total: Math.min(Number(q.total) || 200, 400) })));
  router.post('/exhaustion', run(() => exhaustion()));
  router.post('/backfill-ordered', run((q) => backfillRaceOrdered({ first: q.first === 'live' ? 'live' : 'backfill' })));
  router.post('/backfill-race', run((q) => backfillRace({ documents: Math.min(Number(q.documents) || 150, 500) })));
  return router;
}
