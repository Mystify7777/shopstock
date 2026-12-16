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
import { backfillChanges, SYNCED_MODELS } from '../scripts/backfillChanges.js';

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
    attempts -= 0;
    times.sort((a, b) => a - b);
    const result = {
      writers, total, failed,
      p50Ms: Math.round(percentile(times, 0.5)), p95Ms: Math.round(percentile(times, 0.95)), maxMs: Math.round(times.at(-1)),
      attemptsPerCommit: +(attempts / total).toFixed(2),
      consistent: (await state(ownerId)).counter === (await state(ownerId)).entries
    };
    return result;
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

/** Backfill legacy documents while live writes hit the same documents; then check the log. */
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
  const totals = await backfillChanges([Product], { only: ownerId });
  running = false;
  await live;

  const entries = await Change.find({ ownerId }).sort({ rev: 1 }).lean();
  const latest = new Map();
  for (const entry of entries) for (const d of entry.docs) latest.set(d.docId, d.doc);
  let stale = 0;
  let unlogged = 0;
  for await (const stored of Product.find({ ownerId }).lean().cursor()) {
    const logged = latest.get(stored._id);
    if (!logged) unlogged += 1;
    else if (!isDeepStrictEqual(normalise(logged), normalise(stored))) stale += 1;
  }
  const counter = (await ChangeCounter.findById(ownerId).lean())?.rev ?? 0;
  const gapFree = entries.every((e, i) => e.rev === i + 1) && counter === entries.length;
  await cleanup(ownerId);
  return { documents, backfill: totals, liveWrites, liveFailed, entries: entries.length, stale, unlogged, gapFree };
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
  router.post('/backfill-race', run((q) => backfillRace({ documents: Math.min(Number(q.documents) || 150, 500) })));
  return router;
}
