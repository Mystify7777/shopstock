#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import mongoose from 'mongoose';
import { Change, ChangeCounter } from '../models/changeLogModel.js';
import { StockEvent } from '../models/stockEventModel.js';
import { SYNCED_MODELS } from './backfillChanges.js';
import { connectFailureMessage } from './connectFailure.js';

// #39 slice 3: READ-ONLY check of the change log, for after a backfill (on a copy, then on
// production) and for the Atlas gate. It never writes and never builds indexes.
//
//   node --env-file=.env.gate src/scripts/verifyChangeLog.js [--owner <id>] [--preflight]
//
// Per owner it checks:
//   - revisions run 1..n with no gap, and the counter equals the last revision (so `head` is reachable);
//   - the counter, if there is one, has an epoch (the log's generation, served by GET /api/changes);
//   - every entry holds 1 to 3 documents;
//   - every document has a log entry, and its NEWEST entry equals its current state (not stale).
// A mismatch is re-read once before it counts, because a live write can land between the reads.
// --preflight also checks that the required indexes exist and that no event has two reversals
// (two would make the unique (ownerId, reversalOf) index impossible to build).

const canonical = (value) => {
  const plain = JSON.parse(JSON.stringify(value));
  const sort = (v) => (Array.isArray(v) ? v.map(sort) : v && typeof v === 'object'
    ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sort(v[k])])) : v);
  return JSON.stringify(sort(plain));
};
const digest = (doc) => createHash('sha1').update(canonical(doc)).digest('hex');
const key = (kind, id) => `${kind}\u0000${id}`;

async function latestEntryDigest(ownerId, kind, docId) {
  const entry = await Change.findOne({ ownerId, docs: { $elemMatch: { kind, docId } } }).sort({ rev: -1 }).lean();
  const found = entry?.docs.find((d) => d.kind === kind && d.docId === docId);
  return found ? digest(found.doc) : null;
}

async function verifyOwner(ownerId) {
  const report = { ownerId, counter: null, epoch: null, noEpoch: 0, lastRev: 0, entries: 0, gaps: 0, badSize: 0, unlogged: 0, stale: 0, orphans: 0, examples: [] };
  const note = (text) => { if (report.examples.length < 10) report.examples.push(text); };

  const counterDoc = await ChangeCounter.findById(ownerId).lean();
  report.counter = counterDoc?.rev ?? null;
  report.epoch = counterDoc?.epoch ?? null;
  if (counterDoc && !counterDoc.epoch) { // GET /api/changes refuses to serve it; backfill:changes stamps it
    report.noEpoch = 1;
    note('the counter has no epoch');
  }
  const latest = new Map(); // kind+id -> digest of the newest logged version
  let expected = 1;
  for await (const entry of Change.find({ ownerId }).sort({ rev: 1 }).lean().cursor()) {
    report.entries += 1;
    if (entry.rev !== expected) { report.gaps += 1; note(`expected revision ${expected}, found ${entry.rev}`); }
    expected = entry.rev + 1;
    report.lastRev = entry.rev;
    if (entry.docs.length < 1 || entry.docs.length > 3) { report.badSize += 1; note(`revision ${entry.rev} holds ${entry.docs.length} documents`); }
    for (const d of entry.docs) latest.set(key(d.kind, d.docId), digest(d.doc));
  }
  if ((report.counter ?? 0) !== report.lastRev) {
    report.gaps += 1;
    note(`counter is ${report.counter} but the last logged revision is ${report.lastRev}`);
  }

  const seen = new Set();
  for (const Model of SYNCED_MODELS) {
    const kind = Model.collection.collectionName;
    const suspects = [];
    for await (const doc of Model.find({ ownerId }).lean().cursor()) {
      const k = key(kind, doc._id);
      seen.add(k);
      if (latest.get(k) !== digest(doc)) suspects.push(doc._id);
    }
    for (const id of suspects) { // re-read both sides once: a live write may have landed in between
      const current = await Model.findOne({ _id: id, ownerId }).lean();
      if (!current) continue;
      const logged = await latestEntryDigest(ownerId, kind, id);
      if (logged === null) { report.unlogged += 1; note(`${kind} ${id} has no log entry`); }
      else if (logged !== digest(current)) { report.stale += 1; note(`${kind} ${id}: newest log entry differs from the document`); }
    }
  }
  for (const k of latest.keys()) if (!seen.has(k)) report.orphans += 1; // logged, but the document is gone (informational)
  report.ok = report.noEpoch === 0 && report.gaps === 0 && report.badSize === 0 && report.unlogged === 0 && report.stale === 0;
  return report;
}

export async function verifyChangeLog({ only } = {}) {
  const ids = new Set(only ? [only] : []);
  if (!only) {
    for (const id of await ChangeCounter.distinct('_id')) ids.add(id);
    for (const id of await Change.distinct('ownerId')) ids.add(id);
    for (const Model of SYNCED_MODELS) for (const id of await Model.distinct('ownerId')) ids.add(id);
  }
  const owners = [];
  for (const id of [...ids].sort()) owners.push(await verifyOwner(id));
  return { owners, ok: owners.every((o) => o.ok) };
}

const REQUIRED_INDEXES = [
  { collection: 'stockEvents', key: { ownerId: 1, reversalOf: 1 }, unique: true, partial: true },
  { collection: 'changes', key: { ownerId: 1, rev: 1 }, unique: true },
  { collection: 'changes', key: { ownerId: 1, 'docs.kind': 1, 'docs.docId': 1 } }
];

export async function checkIndexes() {
  const db = mongoose.connection.db;
  const indexes = [];
  for (const want of REQUIRED_INDEXES) {
    const existing = await db.collection(want.collection).indexes().catch(() => []); // a missing collection has none
    const found = existing.find((i) => JSON.stringify(i.key) === JSON.stringify(want.key));
    indexes.push({
      collection: want.collection, key: want.key, present: Boolean(found),
      uniqueOk: want.unique ? Boolean(found?.unique) : true,
      partialOk: want.partial ? Boolean(found?.partialFilterExpression) : true
    });
  }
  const duplicateReversals = await db.collection('stockEvents').aggregate([
    { $match: { reversalOf: { $type: 'string' } } },
    { $group: { _id: { ownerId: '$ownerId', reversalOf: '$reversalOf' }, n: { $sum: 1 }, ids: { $push: '$_id' } } },
    { $match: { n: { $gt: 1 } } },
    { $limit: 20 }
  ]).toArray();
  return {
    indexes, duplicateReversals,
    ok: indexes.every((i) => i.present && i.uniqueOk && i.partialOk) && duplicateReversals.length === 0
  };
}

/** Importing the models must not make Mongoose create collections or build indexes on the database being checked. */
export function makeReadOnly() {
  mongoose.set('autoIndex', false);
  mongoose.set('autoCreate', false);
}

async function main() {
  const args = process.argv.slice(2);
  const owner = args.includes('--owner') ? args[args.indexOf('--owner') + 1] : undefined;
  if (!process.env.MONGODB_URI) { console.error('MONGODB_URI is not set.'); process.exit(2); }
  makeReadOnly();
  try {
    await mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 10_000 });
  } catch (err) {
    console.error(connectFailureMessage(err));
    process.exit(2);
  }
  console.log(`Database: ${mongoose.connection.name}`);
  let ok = true;
  if (args.includes('--preflight')) {
    const pre = await checkIndexes();
    console.log('\nIndexes:');
    for (const i of pre.indexes) console.log(`  ${i.present && i.uniqueOk && i.partialOk ? 'ok     ' : 'MISSING'} ${i.collection} ${JSON.stringify(i.key)}`);
    console.log(`Events with more than one reversal: ${pre.duplicateReversals.length}`);
    for (const d of pre.duplicateReversals) console.log(`  ${JSON.stringify(d._id)} -> ${d.ids.join(', ')}`);
    ok = pre.ok;
  }
  const result = await verifyChangeLog({ only: owner });
  console.log('\nChange log:');
  for (const o of result.owners) {
    console.log(`  owner ${o.ownerId}: ${o.ok ? 'ok' : 'PROBLEM'} | revisions ${o.entries}, counter ${o.counter}, epoch ${o.counter === null ? 'n/a' : o.epoch ?? 'MISSING'}, gaps ${o.gaps}, unlogged ${o.unlogged}, stale ${o.stale}, orphans ${o.orphans}`);
    for (const line of o.examples) console.log(`      ${line}`);
  }
  console.log(`\nRESULT: ${ok && result.ok ? 'PASS' : 'FAIL'}`);
  await mongoose.disconnect();
  process.exit(ok && result.ok ? 0 : 1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
