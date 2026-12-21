import mongoose from 'mongoose';

// #39 slice 3: the per-owner revision counter and the append-only change log.
//
// One committed write transaction = one `rev` = one entry holding the full post-write
// documents. Entries are never updated or deleted.

// `epoch` names this log's generation. It is set once, when the counter is created (or the first time a
// counter that predates it is written), and changes only through scripts/rotateChangeEpoch.js. A client
// that remembers an epoch and sees a different one knows the log was replaced.
const counterSchema = new mongoose.Schema(
  { _id: { type: String, required: true }, rev: { type: Number, required: true }, epoch: { type: String } },
  { _id: false, versionKey: false }
);

const loggedDocSchema = new mongoose.Schema(
  {
    kind: { type: String, required: true }, // the collection name
    docId: { type: String, required: true },
    doc: { type: mongoose.Schema.Types.Mixed, required: true }
  },
  { _id: false, id: false, minimize: false }
);

const changeSchema = new mongoose.Schema(
  {
    ownerId: { type: String, required: true },
    rev: { type: Number, required: true },
    docs: { type: [loggedDocSchema], required: true }
  },
  { versionKey: false, minimize: false } // keep empty objects such as fieldTimestamps: {}
);
// Serves the paged read, and guarantees one entry per revision.
changeSchema.index({ ownerId: 1, rev: 1 }, { unique: true });
// Serves the backfill's "is this document already logged?" lookup ($elemMatch on both keys).
changeSchema.index({ ownerId: 1, 'docs.kind': 1, 'docs.docId': 1 });

export const ChangeCounter = mongoose.model('ChangeCounter', counterSchema, 'changeCounters');
export const Change = mongoose.model('Change', changeSchema, 'changes');
