import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { connectDb, disconnectDb } from '../config/db.js';
import { Change, ChangeCounter } from '../models/changeLogModel.js';
import { Product } from '../models/productModel.js';
import { StockEvent } from '../models/stockEventModel.js';
import { ProductChangeEvent } from '../models/productChangeEventModel.js';
import { Category, Location, Tag, Unit } from '../models/classificationModel.js';
import { runLoggedWrite } from '../services/loggedWrite.js';
import { connectFailureMessage } from './connectFailure.js';

// #39 slice 3: give every document that predates the change log one entry.
//
// ONLY run this once every instance that can write to this database logs its writes. An older
// instance writing without the counter leaves the backfilled entry stale, and a second run
// skips documents that are already logged, so it would NOT repair that.
//
// Epochs: the COMMAND (this script run as a program) stamps every counter that has no epoch before
// it backfills. Calling backfillChanges() directly does not; use stampMissingEpochs() as well.

export const SYNCED_MODELS = [Category, Location, Tag, Unit, Product, StockEvent, ProductChangeEvent];
export const CONFIRM_FLAG = '--all-writers-log-changes';

/**
 * Give every counter that has no epoch one. A counter written before epochs existed gets its epoch
 * from its next write, but a log that is already complete would otherwise never get one, and
 * GET /api/changes refuses to serve a counter without it. Takes no revision. Safe beside live
 * writers: both this and a write set the epoch only while it is missing.
 * @param {string} [only] limit to one owner
 * @returns {Promise<number>} how many counters were stamped
 */
export async function stampMissingEpochs(only) {
  const missing = { epoch: null }; // matches a missing field as well as null
  let stamped = 0;
  for await (const { _id } of ChangeCounter.find(only ? { ...missing, _id: only } : missing, { _id: 1 }).lean().cursor()) {
    stamped += (await ChangeCounter.updateOne({ _id, ...missing }, { $set: { epoch: randomUUID() } })).modifiedCount;
  }
  return stamped;
}

/** One document, one transaction. @returns {Promise<boolean>} true if an entry was appended. */
export async function backfillDocument(Model, ownerId, id, limits) {
  const kind = Model.collection.collectionName;
  const isLogged = (session) => Change.exists({ ownerId, docs: { $elemMatch: { kind, docId: id } } }).session(session ?? null);

  // Cheap pre-check, outside any transaction. Entries are never changed or deleted, so a document
  // that is logged now stays logged: a positive answer is final. (A negative one proves nothing,
  // which is why the same check is repeated inside the transaction below.) This keeps a rerun
  // from taking the owner's counter once per already-logged document.
  if (await isLogged()) return false;

  return runLoggedWrite(
    ownerId,
    async (session) => {
      // The check that matters: inside the transaction, after the counter is taken.
      if ((await isLogged(session)) || !(await Model.exists({ _id: id, ownerId }).session(session))) return { result: false };
      // runLoggedWrite reads the document itself, inside this same transaction.
      return { result: true, changed: [[Model, id]] };
    },
    limits
  );
}

/**
 * @param {{ only?: string, onFailure?: (kind: string, id: string, err: Error) => void }} [options]
 *   `only` limits the run to one owner; `onFailure` is told about each document that was given up on.
 *   A document that fails is left unlogged and reported; running the backfill again completes it.
 */
export async function backfillChanges(models = SYNCED_MODELS, { only, onFailure } = {}) {
  await Promise.all([Change.init(), ChangeCounter.init()]); // the lookup index must exist
  const totals = { appended: 0, skipped: 0, failed: 0 };
  for (const Model of models) {
    for await (const { _id, ownerId } of Model.find(only ? { ownerId: only } : {}, { _id: 1, ownerId: 1 }).lean().cursor()) {
      try {
        totals[(await backfillDocument(Model, ownerId, _id)) ? 'appended' : 'skipped'] += 1;
      } catch (err) {
        totals.failed += 1;
        onFailure?.(Model.collection.collectionName, _id, err);
        console.error(`[backfill] ${Model.collection.collectionName} ${_id}: ${err.message}`);
      }
    }
  }
  return totals;
}

async function main() {
  if (!process.argv.includes(CONFIRM_FLAG)) {
    console.error(`Refusing to run without ${CONFIRM_FLAG}. Read the note at the top of this script.`);
    process.exit(2);
  }
  const { default: dotenv } = await import('dotenv');
  dotenv.config();
  if (!process.env.MONGODB_URI) {
    console.error('MONGODB_URI is not set.');
    process.exit(2);
  }
  try {
    await connectDb(process.env.MONGODB_URI);
  } catch (err) {
    console.error(connectFailureMessage(err));
    process.exit(2);
  }
  console.log('[backfill] epochs stamped:', await stampMissingEpochs());
  const totals = await backfillChanges();
  console.log('[backfill]', totals);
  await disconnectDb();
  process.exit(totals.failed ? 1 : 0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
