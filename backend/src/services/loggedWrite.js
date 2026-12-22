import { randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import { AppError } from '../middleware/AppError.js';
import { Change, ChangeCounter } from '../models/changeLogModel.js';

// #39 slice 3: the ONE way to write a synced collection. In one transaction it takes the
// owner's next revision, runs the caller's writes, and appends the full post-write documents
// to the change log. All of it commits, or none of it does.

export const MAX_ATTEMPTS = 5;
export const MAX_MS = 10_000;
export const MAX_DOCS_PER_REVISION = 3;
const DUPLICATE_KEY = 11000;

// A transaction that creates a collection implicitly races Mongoose's own startup index build
// ("namespace already in use"), and a retry can lose the same race. So before the first write
// every registered model is initialised: its collection and indexes exist. Cached per process.
let ready = null;
function ensureModelsReady() {
  ready ??= Promise.all(Object.values(mongoose.models).map((Model) => Model.init())).catch((err) => {
    ready = null;
    throw err;
  });
  return ready;
}

/** Test seam: forget that the models were initialised, so a test can make initialisation slow. */
export function resetModelsReadyForTests() {
  ready = null;
}

const hasLabel = (err, label) => typeof err?.hasErrorLabel === 'function' && err.hasErrorLabel(label);

export const BACKOFF_BASE_MS = 10;
/** The longest a retry may wait after the given attempt (1 = after the first). Full jitter below this. */
export const backoffCeilingMs = (attempt) => BACKOFF_BASE_MS * 2 ** attempt;
export const backoffMs = (attempt, random = Math.random) => random() * backoffCeilingMs(attempt);
const realSleep = (ms) => new Promise((done) => setTimeout(done, ms));

async function takeRevision(ownerId, session) {
  try {
    // One atomic pipeline update: the next revision, and the log's epoch if it has none yet (a new
    // counter, or one that predates epochs). An epoch that exists is never touched here.
    const counter = await ChangeCounter.findOneAndUpdate(
      { _id: ownerId },
      [{ $set: { rev: { $add: [{ $ifNull: ['$rev', 0] }, 1] }, epoch: { $ifNull: ['$epoch', randomUUID()] } } }],
      { session, upsert: true, new: true, updatePipeline: true }
    ).lean();
    return counter.rev;
  } catch (err) {
    // Two first-ever writes can race to create the counter; the loser simply tries again.
    if (err?.code === DUPLICATE_KEY) err.retryCounter = true;
    throw err;
  }
}

/**
 * @param {string} ownerId
 * @param {(session) => Promise<{ result: any, changed?: Array<[import('mongoose').Model, string]> }>} work
 *   Performs the writes, passing `session` to every operation, and names the documents it
 *   changed. An empty or missing `changed` means "nothing happened": the transaction is
 *   aborted, so no revision is consumed and nothing `work` wrote survives. `work` may run
 *   more than once, so it must read whatever it depends on itself.
 * @param {{ maxAttempts?: number, maxMs?: number, sleep?: (ms: number) => Promise<void>, now?: () => number }} [options]
 *   `maxMs` counts from the moment the writes start, after the models are ready. `sleep` and
 *   `now` exist so tests can control time; callers leave them alone.
 * @returns {Promise<any>} `result`
 * @throws {AppError} INTERNAL_ERROR when the attempts or the time run out. If a COMMIT outcome
 *   was unknown at that point, the write may or may not have happened (never partly);
 *   resubmitting is safe because every caller is idempotent.
 */
export async function runLoggedWrite(
  ownerId,
  work,
  { maxAttempts = MAX_ATTEMPTS, maxMs = MAX_MS, sleep = realSleep, now = Date.now } = {}
) {
  // A cold start may spend seconds creating collections and indexes. That must not eat the
  // time this write is allowed, so the clock starts only once the models are ready.
  await ensureModelsReady();
  const deadline = now() + maxMs;
  let attempts = 0;
  let lastError;
  const mayRetry = () => attempts < maxAttempts && now() < deadline;
  const pause = (attempt) => sleep(backoffMs(attempt));

  const session = await mongoose.startSession();
  try {
    while (mayRetry()) {
      attempts += 1;
      try {
        session.startTransaction({
          readConcern: { level: 'snapshot' },
          writeConcern: { w: 'majority' },
          maxCommitTimeMS: Math.max(1, deadline - now())
        });
        const rev = await takeRevision(ownerId, session);
        const { result, changed = [] } = await work(session);
        if (changed.length === 0) {
          await session.abortTransaction();
          return result;
        }
        if (changed.length > MAX_DOCS_PER_REVISION) {
          throw new Error(`A revision holds at most ${MAX_DOCS_PER_REVISION} documents.`);
        }
        const docs = [];
        for (const [Model, id] of changed) {
          const doc = await Model.findOne({ _id: id, ownerId }, null, { session }).lean();
          if (!doc) throw new Error('A changed document could not be read back.');
          docs.push({ kind: Model.collection.collectionName, docId: id, doc });
        }
        await Change.create([{ ownerId, rev, docs }], { session });
        await commit();
        return result;
      } catch (err) {
        if (session.inTransaction()) await session.abortTransaction().catch(() => {});
        const retryable =
          hasLabel(err, 'TransientTransactionError') || hasLabel(err, 'UnknownTransactionCommitResult') || err.retryCounter;
        if (!retryable) throw err;
        lastError = err;
        if (mayRetry()) await pause(attempts);
      }
    }
  } finally {
    await session.endSession();
  }

  console.error(`[ShopStock backend] Write gave up after ${attempts} attempts:`, lastError);
  throw new AppError('INTERNAL_ERROR', 'The write could not be completed. Please try again.');

  // An unknown commit result is retried as a COMMIT, within the same limits; running the
  // work again could apply it twice.
  async function commit() {
    for (;;) {
      try {
        await session.commitTransaction();
        return;
      } catch (err) {
        if (!hasLabel(err, 'UnknownTransactionCommitResult') || !mayRetry()) throw err;
        attempts += 1;
        await pause(1);
      }
    }
  }
}
