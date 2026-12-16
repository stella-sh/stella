# World storage, format 8

This is a **two-release** storage change. The desktop storage manifest does not
version the independently deployed cloud-builder database. It must remain current
(`bun scripts/storage-formats/manifest.ts --check`); no desktop disk format or
sandbox upload protocol changes. As in scripts/storage-formats/README.md, ship
readers first for a format the previous version cannot read.

1. Deploy only the reader (the parent of the writer). Let all previous workers
   and live objects drain. This installs nullable `pack_offset` and empty tables,
   can serve and erase archived versions and ranges, and still writes the legacy
   file layout. **Roll out the batched-download executor image and drain older
   sandboxes before enabling the writer.** Old readers are byte-compatible but
   issue one R2 GET per small file. In a real sandbox a 520-file pull went from
   9.2 s in SQLite to 42 s in packs on the old client, versus 0.8 s on either
   layout on the batched client. The new client can run against an older server:
   it falls back when the response lacks the batch header.
2. Record the reader as the oldest permitted rollback target. Then and only then
   deploy the writer. No feature flag or write-format negotiation. Never roll
   cloud-builder back below the reader once the writer has run, including on
   self-hosts. A rollback can read mixed worlds and scrub history; it clears the
   file backfill cursor so re-upgrade also checks files made during the rollback.
   Keep the batched client installed on rollback: existing packs stay packed.

A pack is a private immutable concatenation. Keys are scoped to the owning
world. Every new key is durably journaled before PUT. The transaction publishing
its index removes the journal entry. Unpublished keys are retried for cleanup
by the alarm; replaced objects are queued in that same transaction. Range
requests use logical offsets only. During an export all pointer replacement and
collection waits. `defer=r2` defers only conventional standalone objects. Existing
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
then clears cold versions and rewrites affected cold packs. No deletion of older
checkpoints to meet a size budget. The archive trigger is 512 generations past
the previous floor, leaving the newest 256 untouched per pass. Old full-copy
pre-generation snapshots remain in their native indexed layout.

Watch `world_storage_retry` and `world_index_pressure`, notably sustained retries
or pressure after `packs_swept=done`. The latter warns at 6 GiB of active SQLite
pages. Last-resort admission headroom: 8 GiB for a migrated index, 9 GiB while
backfill is still running (also the hard legacy multipart staging ceiling). Stop
new growth before the platform limit, not reads, garbage collection or evacuation.
The remaining index is not infinite: live paths/links, a sparse root per history
directory, and transient pins, receipt, change and upload windows still require space.