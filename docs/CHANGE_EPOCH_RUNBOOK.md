# Change-log epoch runbook

Applies to the per-owner change log behind `GET /api/changes` (#39).

## What the epoch is

Each owner's change counter carries an **epoch**: a random id that names one generation of
that owner's log. Every `/api/changes` response includes it. A device stores it with its cursor.
If the device is ever served a different epoch, it knows the log it was reading is gone, throws
away its record of what the server held, and reads the whole log again from revision 0 (its own
unsynced changes are kept). A response of `409` means the same thing from a different angle: the
device's cursor is beyond the end of the log.

`epoch: null` appears only when an owner has never committed a revision (head is 0). It is not a
state a device may treat as established.

Nothing in the application changes the epoch. It is set once, by whichever happens first: the
counter's creation, the counter's first write after upgrading, or `backfill:changes`.

## When rotation is mandatory

**After any restore of the database from a backup, or any point-in-time recovery.** A restore
brings back the old epoch together with an older log. The revisions written afterwards reuse
numbers that devices have already applied, with different contents, and no cursor or epoch check
can see it. Rotate the epoch of every owner immediately after the restore.

Order of work for a restore:

1. Stop, or accept the risk of, writes while the restore runs.
2. Restore.
3. `npm run verify:changes -- --preflight` against the restored database. Fix what it reports.
4. Rotate each owner (below).
5. Resume normal use. Devices rebuild from revision 0 on their next pull.

## When it is not needed

- The `changeCounters` and `changes` collections were dropped and recreated empty: the next
  write creates a new counter with a new epoch by itself.
- Ordinary deploys, rollbacks of application code, and index changes.
- Any other time. Rotating costs every device a full re-pull, so it is not a way to "refresh"
  anything.

Rotation is safe at any time. If it was run unnecessarily, the only cost is that re-pull.

## How to rotate

The script is `npm run rotate:changes-epoch` in `backend/`. It never runs at startup and nothing
in the application imports it. It needs the target database named twice and the current epoch
stated exactly, so a mistyped target or a repeated run changes nothing.

1. Read the current epoch. `verify:changes` prints each owner's full epoch.
2. Do a dry run (it checks everything and writes nothing):

   ```
   node --env-file=<file with MONGODB_URI> src/scripts/rotateChangeEpoch.js \
     --confirm-database <database name> --owner <owner id> --expect-epoch <current epoch> --dry-run
   ```
3. Run it again without `--dry-run`.

Output is the database name, the owner, the old epoch and the new epoch. The connection string
is never printed.

Behaviour to rely on:

- `--confirm-database` must equal the database the connection string really connected to,
  otherwise nothing is changed (exit 2).
- `--expect-epoch` must equal the stored epoch (`none` for a counter with no epoch), otherwise
  nothing is changed (exit 1). A second run with the same arguments is therefore rejected.
- It changes one field on one counter. It does not touch the revision number, the log entries,
  or any other owner.
- It refuses an owner that has no counter. It never creates one.

## Related checks

- `npm run backfill:changes -- --all-writers-log-changes` (the command) stamps an epoch on every
  counter that lacks one, before it backfills documents. The function `backfillChanges()` called
  on its own does not stamp; code that calls it must also call `stampMissingEpochs()`. Run the
  command only under the conditions in its header.
- `npm run verify:changes` fails an owner whose counter has no epoch. `GET /api/changes` answers
  `500` for such a counter instead of guessing; the next logged write or the backfill stamps it.
