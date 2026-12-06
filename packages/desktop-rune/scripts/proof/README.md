# Sub-100 MB proof harness

One harness for the whole project: paired, interleaved runs of 2+ arms on real isolated Stella test copies
(`packages/desktop-rune/scripts/session.ts`), one JSON per run, a summary and the proof View's data.
Two arms run ABBA; more arms rotate through a balanced Latin square (every arm in every position, 3 arms → 6 blocks).
The first arm is the reference every other arm is compared with.

```sh
cd ~/.stella/outputs/sub100mb-architecture/proof/harness
CC='"CLAUDE_CONFIG_DIR":"/home/alex/.stella/claude-accounts/137de318db89"'
BASE='"checkout":"<master d1a1a529d5 checkout>","engine":"pinned"'
INT='"checkout":"<feat/sub100mb-hermes checkout>","engine":"<its stella-engine built with --features hermes,jsc>"'
ARMS="[{\"label\":\"today\",$BASE,\"env\":{$CC}},
       {\"label\":\"bun\",$INT,\"env\":{$CC}},
       {\"label\":\"hermes\",$INT,\"env\":{$CC,\"STELLA_JS_HOST\":\"hermes\"}},
       {\"label\":\"jsc\",$INT,\"env\":{$CC,\"STELLA_JS_HOST\":\"jsc\"}},
       {\"label\":\"jsc-nosleep\",$INT,\"env\":{$CC,\"STELLA_JS_HOST\":\"jsc\",\"STELLA_RUNTIME_SLEEP\":\"0\"}}]"
bun abba.ts --arms "$ARMS" --n 5 --suites memory --hidden-long 330 --out <series>   # 25 runs, ~11 min each, no lock
bun abba.ts --arms "$ARMS" --n 5 --suites timing --out <series>                     # 25 runs, swarm-bench per measured window
for a in today bun hermes jsc; do bun parity.ts --arm "$(echo "$ARMS" | jq -c ".[]|select(.label==\"$a\")")" --out <series>/parity; done
bun summarize.ts <series>                         # summary.md / summary.json: medians, each arm vs the first, conditions
bun view-data.ts --platform linux --series <series> \
  --arm "today|Today|today" --arm "bun|Bun host|bun" --arm "hermes|Hermes|hermes" --arm "jsc|JSC|jsc" --arm "jsc-nosleep|JSC, worker awake|jsc-nosleep" \
  --parity today=<series>/parity/parity-today.json --parity bun=<series>/parity/parity-bun.json \
  --parity hermes=<series>/parity/parity-hermes.json --parity jsc=<series>/parity/parity-jsc.json
```
With 5 arms, `--n 5` runs one Latin square (each arm once in every position); `--n 10` completes the Williams design.
The sleep-off column goes on whichever backend becomes the default. Runtime sleep is on by default on the integration
branch (`STELLA_RUNTIME_SLEEP=0` turns it off); unset `STELLA_JS_HOST` = the Bun host.

`--a "$A" --b "$B"` is the two-arm shorthand. A series resumes: existing `run-NN-p<block>-<letter>.json` files are kept.
Mode switches reach the copy only if `session.ts` forwards them (its env allow-list).
- `prepare.ts` runs before every run: current boot bundles + the shared AOT executable (host part + worker), so each
  arm runs what an installed Stella runs after an update settles. `"prepare": false` in an arm skips it.
- `run.ts` suites. **memory**: a signed-in copy (idle with the window visible 60 s after settling, closed 60 s), then a
  signed-out copy with local chat: idle → busy (60-message markdown chat, 12×512² PNGs mounted then scrolled away,
  6+4 1024² image previews, a live inline View; peak of the samples) → settled 60 s after → closed 60 s and 330 s
  (past the 5-minute GPU release). Every process under the engine is counted by role; Linux Pss + SwapPss with
  private dirty/clean and anon/file, macOS phys_footprint, Windows private working set + private bytes.
  **timing** (one copy; swarm-bench is taken around each measured window, never while seeding or settling): 3 restarts (first content frame / composer drawn / first key echoed, from the
  engine's spawn), 3 warm reopens of the closed window, 10 real `ui/` edits to StarterChips.tsx timed to the element
  and the engine's hot_swap frame (first one reported apart), then at `STELLA_VERIFY_HZ` (120 by default, GPU-composited
  private sway on Linux): 10k-message chat scroll ×2, models + settings popover morph open/close, a 500-row live View
  ticking, a real reply rendering (Claude Code on Haiku). Frame interval p50/p95/max, missed vsyncs (gaps ≥ 50 ms
  are idle, not misses), frame CPU p50/p95, CPU per process role.
- `parity.ts`: hot swap, stand-in chat turn, View inline + panel (real `view` tool via the stand-in), Settings, Files,
  Music, restart keeps the chat, one real local turn (Claude Code, Haiku) and one real cloud turn (signed-in dev
  account, Stella's model); pass/fail + screenshot per step.
- `make-fixtures.ts` writes the PNG fixtures (deterministic); `fixtures/*.view.tsx` are the Views the workload shows.
- What the after build must keep answering: INTERFACES.md, section "T4 proof harness".
- `parity.ts --hibernate a,b` (T5; default for arms with `STELLA_HOST_HIBERNATE=1`: chat_stand_in, settings, dormant_input): before each named step, moves keyboard focus to a second sway output and the pointer (seat and injected) off the window, then waits up to 4 min for `VM generation N hibernated`; the step then runs on a woken generation. Arm env needs `STELLA_HOST_HIBERNATE=1` (plus `STELLA_HOST_HIBERNATE_AFTER_MS`).
- `ui_throw` passes either way the app stays usable: since 5d9c68ecb5 a throwing swap is taken back and the running UI stays (note says "swap taken back"); older builds show the error screen and Reload brings the UI back.

## Final run (sub-100 MB after numbers)

Arms (6; `today` first, the reference). `<final>` is a worktree of the final commit with its engine built
`cargo build --release --features hermes,jsc`; `<today>` is a worktree of master d1a1a529d5 on its pinned engine.
All arms add `CLAUDE_CONFIG_DIR` (a signed-in Claude account folder) for the real-AI parity turn.

| arm | checkout | engine | env |
|---|---|---|---|
| today | `<today>` | `pinned` | – |
| bun | `<final>` | `<final>/packages/desktop-rune/engine/target/release/stella-engine` | – |
| hermes | `<final>` | same | `STELLA_JS_HOST=hermes` |
| jsc | `<final>` | same | `STELLA_JS_HOST=jsc` |
| hermes-hib | `<final>` | same | `STELLA_JS_HOST=hermes STELLA_HOST_HIBERNATE=1` (drop if hibernation is default-on at go) |
| jsc-hib | `<final>` | same | `STELLA_JS_HOST=jsc STELLA_HOST_HIBERNATE=1` (same) |

Phases per arm (signed-in copy, then the workload copy), each sample records `state` from the copy's logs
(`RUNE_IDLE_TRACE=1` window state, `VM generation N hibernated`, worker asleep/awake):

| phase | key | when |
|---|---|---|
| boot peak | `si_boot_peak` | max over the first 25 s |
| visible idle | `si_idle_visible` | window unfocused, pointer away, 60 s |
| settled | `si_idle_settled` | `PROOF_SETTLED_S` (330 Linux/macOS; 0 = skipped on Windows) |
| deep | `si_deep_60s`, `si_deep_300s` | +60 s / +300 s after the Host hibernates (waits up to `PROOF_DEEP_WAIT_S`, 300) |
| closed | `si_hidden_60s` | window closed 60 s |
| busy peak | `active` | workload copy, peak during the workload |
| post-burst | `post_burst` | 60 s after it |
| closed (workload) | `hidden_60s`, `hidden_330s` | |

Commands (from this folder; `--n 6` = one full 6×6 Williams square, every arm in every position):

    bun abba.ts --arms '[<today>, <bun>, <hermes>, <jsc>, <hermes-hib>, <jsc-hib>]' --n 1 --suites memory --parallel [--max k] --hidden-long 330 --out <out>
    STELLA_VERIFY_HZ=<display Hz> bun abba.ts --arms '[today, bun, hermes, jsc]' --n 1 --suites timing --out <out>   # quiet machine; swarm-bench per window
    PROOF_WAKE_CYCLES=2 bun run.ts --arm '<hermes-hib>' --suites wake --out <out>/timing/run-91-p1-W.json --name pwk91   # -hib arms: wake timing only
    bun parity-all.ts --arms '[…]' [--max k] --out <out>/parity   # every arm's walk side by side, each in its own worktree
    bun summarize.ts <out> && bun view-data.ts --platform <os> --series <out> --arm "today|Today|today" --arm "bun|Bun|bun" … --parity "hermes=<out>/parity/parity-hermes.json" …

Timing adds `hostSwap` (5 host swaps through the bench control port, VM arms), `wake` (`PROOF_WAKE_CYCLES`, default 2:
dormant copy, then paste + Enter: send → reply, takeover, worker back) and per-launch `graph` (`--graph-status`
before each cold launch; any miss is logged and counted in `cold.graphMisses`).
New parity steps: `dormant_input` (Linux, hibernating arms: `vptr` virtual pointer click + `wtype` typing into the
dormant window; build once: `cd vptr && cargo build --release && mkdir -p bin && cp target/release/vptr bin/`, or point `PROOF_VPTR` at a built one), `staged_update` (`staged.ts`: `--installed` copy from
a scratch clone, a commit touching packages/contracts, a UI file importing `@stella/*` and host/kernel/host-scope.ts is
applied through the app's own update service; VM arms pass when the first boot after the restart compiles 0 units),
`capture_stop_after_vm_death` (n/a on Linux; the macOS/Windows briefs walk it by hand).