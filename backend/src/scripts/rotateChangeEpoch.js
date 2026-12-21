#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import mongoose from 'mongoose';
import { connectFailureMessage } from './connectFailure.js';

// #39 P1: give one owner's change log a NEW epoch. Read docs/CHANGE_EPOCH_RUNBOOK.md first.
//
//   node --env-file=<file> src/scripts/rotateChangeEpoch.js \
//        --confirm-database <name> --owner <id> --expect-epoch <current epoch | none> [--dry-run]
//
// The epoch names a generation of the log. A device that remembers one epoch and is served another
// throws its remembered state away and reads the whole log again. Rotate when a database was
// restored from a backup (the restore brings back the old epoch, and the revisions written after it
// would reuse numbers a device already applied). Never rotate for any other reason.
//
// Safe by construction:
//   - It is a script, never imported by the application, and nothing runs it at startup.
//   - The target must be named twice: MONGODB_URI chooses the database, and --confirm-database must
//     equal the name of the database that URI actually connected to.
//   - It is a compare-and-set. --expect-epoch must equal the epoch stored now (`none` for a counter
//     that has none), so running it again with the same arguments is rejected and changes nothing.
//   - It never creates a counter, never touches `rev`, and never touches the log entries.
//   - It prints the database name, the owner and the two epochs, never the connection string.

export class RotationRefused extends Error {}

const NONE = 'none';

/**
 * @param {{ owner: string, expectEpoch: string, dryRun?: boolean }} args
 * @returns {Promise<{ rotated: boolean, dryRun: boolean, oldEpoch: string | null, newEpoch: string | null }>}
 * @throws {RotationRefused} nothing was changed
 */
export async function rotateChangeEpoch({ owner, expectEpoch, dryRun = false }) {
  if (typeof owner !== 'string' || !owner) throw new RotationRefused('--owner is required.');
  if (typeof expectEpoch !== 'string' || !expectEpoch) {
    throw new RotationRefused(`--expect-epoch is required (the current epoch, or "${NONE}" if the counter has none).`);
  }
  const counters = mongoose.connection.db.collection('changeCounters');
  const counter = await counters.findOne({ _id: owner });
  if (!counter) throw new RotationRefused('That owner has no change counter, so there is no log to rotate.');

  const oldEpoch = counter.epoch ?? null;
  const expected = expectEpoch === NONE ? null : expectEpoch;
  if (oldEpoch !== expected) {
    throw new RotationRefused(
      `The epoch is ${oldEpoch ?? NONE}, not the expected ${expectEpoch}. Already rotated? Nothing was changed.`
    );
  }
  if (dryRun) return { rotated: false, dryRun: true, oldEpoch, newEpoch: null };

  const newEpoch = randomUUID();
  // The filter repeats the expectation, so a rotation that raced this one cannot be overwritten.
  const result = await counters.updateOne({ _id: owner, epoch: expected }, { $set: { epoch: newEpoch } });
  if (result.modifiedCount !== 1) {
    throw new RotationRefused('The epoch changed while this ran. Nothing was changed. Check it and try again.');
  }
  return { rotated: true, dryRun: false, oldEpoch, newEpoch };
}

const flag = (args, name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);

async function main() {
  const args = process.argv.slice(2);
  const confirmDatabase = flag(args, '--confirm-database');
  const owner = flag(args, '--owner');
  const expectEpoch = flag(args, '--expect-epoch');
  if (!confirmDatabase || !owner || !expectEpoch) {
    console.error('Usage: rotateChangeEpoch.js --confirm-database <name> --owner <id> --expect-epoch <epoch|none> [--dry-run]');
    process.exit(2);
  }
  if (!process.env.MONGODB_URI) {
    console.error('MONGODB_URI is not set.');
    process.exit(2);
  }
  mongoose.set('autoIndex', false); // never build anything on the database being changed
  mongoose.set('autoCreate', false);
  try {
    await mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 10_000 });
  } catch (err) {
    console.error(connectFailureMessage(err));
    process.exit(2);
  }
  let code = 0;
  try {
    if (mongoose.connection.name !== confirmDatabase) {
      console.error(`Connected to database "${mongoose.connection.name}", but --confirm-database says "${confirmDatabase}". Nothing was changed.`);
      code = 2;
    } else {
      const r = await rotateChangeEpoch({ owner, expectEpoch, dryRun: args.includes('--dry-run') });
      console.log(`Database: ${confirmDatabase}\nOwner:    ${owner}\nOld epoch: ${r.oldEpoch ?? NONE}`);
      console.log(r.dryRun ? 'Dry run: nothing was changed.' : `New epoch: ${r.newEpoch}`);
    }
  } catch (err) {
    if (!(err instanceof RotationRefused)) throw err;
    console.error(err.message);
    code = 1;
  }
  await mongoose.disconnect();
  process.exit(code);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
