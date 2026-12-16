# Dispatch, media and billing archives — generation 9

`OwnerGate` retains live work and synchronous settlement checks. A single
`ArchiveCatalog` per owner indexes immutable R2 records; the cost ledger keeps
its own compact expiring index in the gate. The two SQLite budgets are separate.

## Release fence

1. The standalone offer sweep can ship and roll back alone. The key lookup and
   outbox fixes are also independent: an old server's 404 is **no answer**.
2. Ship **all readers first**, retaining v15–17, appending v18. Keep the
   `ArchiveCatalog` export, `ARCHIVE_CATALOGS` binding, migration and readers
   forever after v18. Never delete the class to undo a rollout. This isolated
   feature branch must be integrated with history, events and Drive before
   deployment. Do not deploy a partial generation-9 image.
3. The reader creates route, media high-water and cost manifest tables without
   an import, R2 scan or floor increase. After every serving location and
   rollback image has the complete readers and floors 6–8 have activated,
   enable `archive.3-enable`. Floor 9 and the `archive.copy` seed are recorded
   in the same transaction. Fresh accounts also get the seed in the snapshot.
   Enable cost writes in `ledger-format.ts` **last**. Its migration arms old
   ledgers; new cost writes arm it too.
4. Roll back writers in reverse order, **only to the complete generation-9
   reader**. Keep all floors and schemas. The reader preserves guards, cleanup,
   reporting, erasure and restart cursors without rehydration. A pre-reader
   could duplicate costs or placements, miss old media, or leak R2 on deletion;
   the floor refuses its writes.

## Lifetimes and replay

- Keep offers for live claims, returns and failover. The standalone sweep
  visits 256 rowids at a time and removes only closed, released offers after
  24 h. The mover also keeps returned offers a full day for hand-back acks.
  Late device completions check executor and session. A durable `archive.report`
  obligation records the previous state before notification. A crash either
  side of notification retries against the same fire or agent attempt:
  `schedules.runSettled` updates only an unset outcome; `agentThreads.deviceSettled`
  checks the attempt and existing terminal state.
- Cloud receipts are first-wins. An agent can finish before start binds its
  ID. A retried legacy chat start can still return a new ID; current chat
  handoffs bind before start. Binding queues convergence without a polling
  client. The sweep repairs it after a crash. Only a receipt with no possible
  earlier start is collectible. A closed dispatch takes its result with it;
  only its last reference frees the receipt. Released handoff and turn-map KV
  go with the source, never with a live admission.
- Move only closed, released and fully reported dispatches after six hours.
  Keep full replay including routing fingerprint for at least 180 days since
  update (one UTC day of expiry granularity per conversation). Atomically
  retire dispatch IDs and client keys to a permanent `WITHOUT ROWID` set.
  Use separate SHA-256 domains, 17 bytes for IDs and 16 for client keys; a
  key may literally be another ID. Every reader, including rollback, needs
  this format before the first import. No link between keys or original text survives
  there. This includes withdrawals. Conversation erasure retires its packs;
  reset keeps guards. Only account deletion destroys them.
- Client UUIDs have no trustworthy age. Desktop submit retries (10 min),
  status polling (24 h), mobile proof freshness (5 min) and fire leases
  (5 min) do not bound an old installed outbox or a reclaimed fire. A retired
  hit returns protocol 1 `completed`, `fallbackReason: dispatch-retired` and,
  for submit, `replayed: true`. Key-only replies use `dsp:retired:<digest>`,
  also resolved by status and cancel. No new execution or old result is
  claimed. A 404, block, cancellation or failure could reroute the work.
  - `browser-execution-placement.ts` / `use-conversation.ts` settle the send
    without a new message or error. The Rune phone bundles this same web path
    (`mobile-rune/js/build.ts` on `rune/mobile-p2p`). Runtime `host/index.ts`
    ends placement. `desktop-send-outbox.ts` reconciles an old offered send.
    The web outbox asks `dispatchKnown` about ambiguous sends after 24 hours:
    known (including withdrawn/retired) clears, false offers Retry, and no
    answer checks again. Neither submits a stale send automatically.
  - `scheduled-turn.ts` and `gate-host.ts` accept the dispatch, not a retryable
    refusal. `orchestrator/turn-start.ts` unfollows; `pi.ts` and the legacy
    lookup recover the ID without rerouting. Lookup failures propagate.
- Move only settled terminal media after six hours, with no active submission
  or pending poll, expiry, settlement or removal. Merge hot and cold jobs by
  ID, update time and ordinal under the existing limit, `since` and filters.
  A full recent page stays synchronous. Request/output metadata goes to R2
  without a spent callback token; links are re-signed as before. No age rule
  deletes a job or any `MEDIA` object. Explicit deletion rewrites the pack
  without that job and removes its own asset prefix, with a durable retry.
- **Receipts are unchanged**: exact ID, charge and 30-day retention. The cost
  mover keeps 12 h hot, 120 days of detail and 128-bit cost-ID guards, plus
  exceptions for cumulative GPU ticks, Vast corrections and hangup refunds.
  Ordinary costs and fixed infra check the guard. Daily and outcome totals,
  allowance, credit, refunds, disputes and D1 export retain their paths.
  Admin detail merges UTC-hour packs and hot rows by `(at,id)` using SQLite
  binary ordering. Missing/corrupt data fails the page, never partial totals.

## Transfer and recovery

The gate records a random incarnation before opening the child, enables
reads before import and advances a ticket before each mutation. Mutations
serialize in the child, not across network calls in the owner. A new placement
consults no archive on a hot hit or before first use. Later misses need one
catalog RPC, just index seeks unless a full record matches. An outage is
retryable, not permission to run or charge.

Journal cleanup intent, PUT, GET and verify SHA-256, publish the index and
clear intent atomically. Only an acknowledged unchanged source is retired.
A lost reply leaves overlapping copies; import is idempotent. Retirement
inserts guards and queues garbage before deleting obsolete objects. The ledger
uses the same intent/readback pattern, rechecks the complete source and commits
manifest, digest rows and SQL retirement together.

`archive.copy` walks at most 128 dispatches, eight conversation/day groups and
96 media jobs per pass, about 512 KiB per kind except a single oversized row.
A cost pass handles at most 512 rows, about 512 KiB in one UTC hour. Movers
share `owner.archiveWorking` with other domains. A 60 s watchdog is durable
before `waitUntil`; the serialized job drain never waits for pack writes.
On `owner_archive_retry`, check storage access, due jobs and garbage counts.
Restore access and let the cursor retry; never clear a route, guard or journal.

Account deletion waits for writers and drains the ledger and incarnation
prefixes (including unpublished packs). It erases the child, leaving only a
non-identifying fence. The gate forgets the route only after acknowledgement.
The final closed-account erase clears remaining SQL and KV in chunks. Nothing
in these archives belongs on the gate's keep list.

## Sizing (decimal, projected, not a hard quota)

At 10× the inventory's busy rate, allow seven hours for a six-hour cutoff
plus scans: roughly 5,525 dispatches (18 MB at 3.2 KB), 4,667 cloud receipts
(11 MB at 2.3 KB), 1,458 media jobs (2.5 MB at 1.7 KB). Even a full day of
all offers is ~6 MB. A 120-day ledger at 95k/day has ~11.4M guarded costs;
budget ~450 MB including ~52k hot details and manifests. At 223k/day the
unchanged 30-day receipt table is ~938 MB at the inventory's 140 B/receipt.
Local SQLite measured 132 B for media UUIDs, 150 B for container UUIDs and
209 B for gateway capability + request UUIDs (~1.4 GB all-gateway). Maximum
200-character caller IDs plus attempt suffix would make it ~3.9 GB if every
request used them. No production ID distribution was assumed available.

The child separately projects ~5.2 GB at five years with batching: 62.3M
retired digests × ~24.5 B, 3.4M current entries × ~125 B, 9.1M media entries
× 344 B, plus manifests (~294 B per dispatch pack). Singleton packs and long
identifiers use more. Guards and media keep growing with account lifetime.
Long outages, giant payloads, unresolved starts/settlements and unusual GPU
or refund workloads can exceed projections. Monitor both databases; shard or
move indexes before the child approaches its separate 10 GB cap.
