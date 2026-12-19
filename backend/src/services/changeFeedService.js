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

export async function readChanges(ownerId, query = {}) {
  const since = revisionParam(query.since, 'since');
  const limit =
    query.limit === undefined ? MAX_ENTRIES : Math.min(revisionParam(query.limit, 'limit'), MAX_ENTRIES);
  if (limit < 1) throw new AppError('VALIDATION_ERROR', 'limit must be at least 1.');

  const counter = await ChangeCounter.findById(ownerId).lean();
  const current = counter?.rev ?? 0;
  const head = query.until === undefined ? current : revisionParam(query.until, 'until');
  // A cursor ahead of the log means the log was replaced; answering "nothing new" would hide it.
  if (head > current || since > head) {
    throw new AppError('VALIDATION_ERROR', 'since and until must satisfy since <= until <= the current revision.');
  }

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
  return { entries, nextSince, head, hasMore: more };
}
