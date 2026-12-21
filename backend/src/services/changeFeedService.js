import { AppError } from '../middleware/AppError.js';
import { Change, ChangeCounter } from '../models/changeLogModel.js';

// #39 slice 3: the read side of the change log. A page holds whole entries only.

export const MAX_ENTRIES = 500;
export const MAX_PAGE_BYTES = 1_000_000;

function revisionParam(value, name) {
  if (typeof value !== 'string' || !/^\d{1,15}$/.test(value)) {
    throw new AppError('VALIDATION_ERROR', `${name} must be a whole number, 0 or more.`);
  }
  return Number(value);
}

/**
 * Order of the checks matters, and a client relies on it:
 *   1. syntax and ranges of every parameter                      -> 400
 *   2. since > until (a request that contradicts itself)         -> 400
 *   3. since or until beyond the current revision                -> 409
 * A 409 means this log is behind what the client believes it has read: the log was replaced or
 * restored. It is the one signal a client may answer with a full re-pull; a 400 never is.
 */
export async function readChanges(ownerId, query = {}) {
  const since = revisionParam(query.since, 'since');
  const limit =
    query.limit === undefined ? MAX_ENTRIES : Math.min(revisionParam(query.limit, 'limit'), MAX_ENTRIES);
  if (limit < 1) throw new AppError('VALIDATION_ERROR', 'limit must be at least 1.');
  const until = query.until === undefined ? undefined : revisionParam(query.until, 'until');
  if (until !== undefined && since > until) {
    throw new AppError('VALIDATION_ERROR', 'since must not be greater than until.');
  }

  const counter = await ChangeCounter.findById(ownerId).lean();
  const current = counter?.rev ?? 0;
  if (since > current || (until !== undefined && until > current)) {
    throw new AppError(
      'CONFLICT',
      'The change log is behind the revision requested. Read it again from revision 0.'
    );
  }
  // A counter without an epoch is a log nobody has stamped yet (backfill:changes does that). Guessing
  // "no epoch" for a log that has entries would let a client treat any later epoch as a continuation.
  if (counter && !counter.epoch) {
    console.error('[ShopStock backend] A change counter has no epoch. Run backfill:changes.');
    throw new AppError('INTERNAL_ERROR', 'The change log is not ready. Please try again later.');
  }
  const epoch = counter?.epoch ?? null; // null only when no revision has ever been committed (head 0)
  const head = until ?? current;

  const cursor = Change.find({ ownerId, rev: { $gt: since, $lte: head } })
    .sort({ rev: 1 })
    .limit(limit + 1) // one extra, to know whether more remain
    .select({ _id: 0, rev: 1, docs: 1 })
    .lean()
    .cursor();

  const entries = [];
  let bytes = 0;
  let more = false;
  for await (const entry of cursor) {
    const size = Buffer.byteLength(JSON.stringify(entry));
    if (entries.length === limit || (entries.length > 0 && bytes + size > MAX_PAGE_BYTES)) {
      more = true;
      break;
    }
    entries.push(entry);
    bytes += size;
  }

  const nextSince = more ? entries.at(-1).rev : head;
  return { entries, nextSince, head, hasMore: more, epoch };
}
