# World storage, format 8

This is a **two-release** storage change. The desktop storage manifest does not
version the independently deployed cloud-builder database. It must remain current
(`bun scripts/storage-formats/manifest.ts --check`); no desktop disk format or
sandbox upload protocol changes. As in scripts/storage-formats/README.md, ship
readers first for a format the previous version cannot read.

1. Deploy only the reader on `release/world-reader-batch`. Let all previous workers
   and live objects drain. This installs nullable `pack_offset` and empty tables,
   can serve and erase archived versions and ranges, and still writes the legacy
   file layout. **Roll out the batched-download executor bundle and drain older
   sandboxes before enabling the writer.** Old readers are byte-compatible but
   issue one R2 GET per small file. In a real sandbox a 520-file pull went from
   9.2 s in SQLite to 42 s in packs on the old client, versus 0.8 s on either
   layout on the batched client. The new client can run against an older server:
   it falls back when the response lacks the batch header.
2. **Before activation, certify a maintenance-only rollback build.** The first
   reader is format-compatible but is NOT a safe rollback floor once erasures
   can be pending in hot or archived packs. The floor must also contain the
   hash fences, forced erasure rewrites, quarantine and deferred-restore leases
   below. Exercise a rollback during a blocked scrub and verify both the denied
   read and eventual physical removal. Do not deploy a writer without this
   proof, including on self-hosts. Keep the batched client and updated restore
   binary installed on rollback. Reset the file backfill cursor on rollback so
   re-upgrade checks files made during the rollback too.

### Release gate (read-only)

The Docker image digest is **not** the client version. `world-sync.ts` ships in
`sandboxCode.sha256` (see `DEPLOY.md`). Record the bundle hash containing the
batch client. Confirm that only reader+batch versions serve traffic and old
Worker isolates have drained; record that UTC cutoff as `SAFE_AFTER`. Check that
fresh and snapshot `sandbox_container_started` events have the expected
`codeBundle` using `scripts/worker-logs.mjs --worker <script> --search
sandbox_container_started --json` from the repo root. Do not infer that old
instances disappeared merely because the recent logs all look good.

From `workers/cloud-builder`, set `SANDBOX_APP` to the target environment's
Sandbox application name from `wrangler.jsonc`. Enumerate **all** instance pages:

```sh
node --input-type=module <<'JS'
import { createWranglerReader } from './scripts/sandbox-inventory-lib.mjs';
const cutoff = Date.parse(process.env.SAFE_AFTER);
const api = createWranglerReader();
const app = api.listApplications().find(a => a.name === process.env.SANDBOX_APP);
if (!app || !Number.isFinite(cutoff)) throw Error('Missing application or UTC cutoff');
const pending = api.listInstances(app.id).filter(i => Date.parse(i.created) <= cutoff);
console.log(pending.map(({id, state, created}) => ({id, state, created})));
if (pending.length) process.exitCode = 1;
JS
```

Require zero old or unknown live instances, including warm spares. If the cutoff
is inconclusive, verify the actual installed bundle (`readlink
/run/stella-code/current`) or wait for natural retirement and recheck. Don't
kill a turn to satisfy the gate. Idle superseded instances recycle between
sessions; recovery snapshots install current code on boot. A straggler can
still read exact file-relative bytes via `/blob`; there is no automatic batching
for it, and a long pull may hit a timeout. Rollback does not undo stored packs.

### Storage and maintenance
A pack is a private immutable concatenation. Keys are scoped to the owning
world. Every new key is durably journaled before PUT. The transaction publishing
its index removes the journal entry. Unpublished keys are retried for cleanup
by the alarm; replaced objects are queued in that same transaction. Range
requests use logical offsets only. A fair read queue includes maintenance. Four
wide streams or sixteen combined small-object batches share the same budget;
the latter prefetch up to six files at once. A receiver stalled for 60 seconds
gets a truncated response and retries. Tar exports hold the current 512-entry
page's R2 keys and SQLite hashes across network waits, not a global GC lock.
If a migration changes the live locator, GC keeps the old chunks or object
until the last page using them advances. Only a tar idle for 30 minutes is
explicitly closed; an actively pulled tar can run for hours. `defer=r2` defers
only conventional standalone objects. During the lifetime of the restore
capability a released R2 hash gets a durable 30-minute grace period. Later
exports never extend a retired hash; explicit erasure still wins. Existing
unscoped `blobs/<sha>` objects may be shared and are never deleted as one owner's.

The durable small-write journal is limited to 8 MiB / 1,024 blobs. Under pressure
or for larger batches, saves wait for checksum-verified R2. When R2 is unavailable
and this buffer fills, new uploads fail, not succeed without durability. Alarm
retry resumes with the old ranges still intact. Sweep status: `world_meta` key
`packs_swept` walks live paths, then rowids, then `done`. An inactive world starts
on its next wake. No global enumerate-and-rewrite operation is needed.

Cold path intervals and manifests retain their generation and id. The hot SQL
root points at copy-on-write R2 directories and sorted leaves, with a separate SHA directory
and reverse index for cold compaction. A path scrub first installs a read fence,
then clears cold versions and rewrites affected cold packs. Cold hash lookups
are unavailable until surviving references are proven. Explicit erasure removes
upload pins on unlinked files and marks touched hot packs for a rewrite even
above the usual density threshold. The journal also survives an unsuccessful
metadata PUT or a restart. No deletion of older
checkpoints to meet a size budget. The archive trigger is 512 generations past
the previous floor, leaving the newest 256 untouched per pass. Archive
work prefetches and rewrites up to 34 records at once with six R2 lanes; index
pages require R2's SHA-256 acknowledgement or a full read-back. Moved file
bytes always get the full read-back. Old full-copy
pre-generation snapshots remain in their native indexed layout.

A bad migration source logs `world_blob_quarantined` and stays on its original
locator, including its SQL history. Neither compaction nor archival retries the
same poisoned hash on the next page. If another member of a damaged pack
must be erased, copy only remaining ranges, verify the redaction byte for
byte and retain the quarantine. Temporary bucket errors stay retryable.
The three alarm operations (GC, pack move, archive) fail independently.

Watch `world_storage_retry` and `world_index_pressure`, notably sustained retries
or pressure after `packs_swept=done`. The latter warns at 6 GiB of active SQLite
pages. Last-resort admission headroom: 8 GiB for a migrated index, 9 GiB while
backfill is still running (also the hard legacy multipart staging ceiling). Stop
new growth before the platform limit, not reads, garbage collection, evacuation,
deletes or smaller replacements. The push ID is not an admission criterion.
Above 8 GiB, unlinked uploads and pins have an additional 262,144-entry cap.
The remaining index is not infinite: live paths/links, a sparse root per history
directory, and transient pins, receipt, change and upload windows still require space.