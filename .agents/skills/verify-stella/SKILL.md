---
name: verify-stella
description: Prove a Stella change in the real product with isolated Rune desktop copies, HTML Views and Drive files, dev cloud turns, iOS Simulator or Android Emulator. Includes phone UI fallbacks and the boundary between feature proof and release gates.
---

# Verify Stella

Use a development checkout, **never** an installed app or a worktree sharing its Git directory. Run from repo root; `V=.agents/skills/verify-stella`. For desktop, `bun run deps desktop` plus the checkout's private `workers/cloud-builder/.dev.vars` (mode 600). Use only synthetic fixtures and dev accounts. Save evidence outside the run under `~/.stella/outputs/verify-stella/`. No unit tests: exercise the changed path and check the result, plus relevant typecheck, lint and build. Read the matching `areas/stella-verify*.md` notes for machine specifics. A script's header/source is authoritative; some scripts run a real operation even with `--help`.

## Desktop

Read the command index atop `packages/desktop-rune/scripts/session.ts`. On Mac put the whole start → proof → stop script inside one `swarm-bench run -- bash <script>` lease. One copy per task, at most two test windows total alongside the user's. Use app shots, not Mac screen recording. Never stop other runs or the installed app.

```sh
set -eu
export STELLA_RUNE_RUN="v-$$"  # keep the same short unique name for every command, including backend-call
s() { bun packages/desktop-rune/scripts/session.ts "$@"; }
s start --account pro
trap 's stop' EXIT
run=$(s dir)
s info
s elements
# Exercise the UI here, then wait for the changed content and inspect the shot.
s settle
s shot "$HOME/.stella/outputs/verify-stella/$STELLA_RUNE_RUN.png"
```

- **Other people's copies share the runs folder.** A run named `stella-live` is the user's own copy, not a test: never stop, replace, sweep or delete it, on any computer. `start` deletes only old copies that a Stella task's start marked as tests; whatever it lists as `leftRuns` stays, and is not yours to remove. A checkout from before that mark (its `scripts/run-dirs.ts` says `stella-rune-run/1`) deletes every copy left unused for 24 hours: before each `start` from one, set `STELLA_RUNE_RUNS_DIR` to a short folder of your own, the same for every command of the run.
- Pinned engine for TS host/main/UI. For compiled inputs (including sibling `p2p`), build with `cargo build --release` in `packages/desktop-rune/engine` through the machine's shared lane; start with `--engine build` or an explicit engine path. While iterating on `engine/`, use the quick build below instead. Check `info` for the actual engine, account, windows, `homeJail`, `winJail` and `homeShared`. A pinned build cannot prove a local native edit.
- **Quick engine build, for day-to-day engine edits:** `bun run --cwd packages/desktop-rune engine:quick`, then `s start --engine quick` (after later edits: `engine:quick`, then `s restart`). Edit to screen took 5–9 s against 27–38 s with the release build (Linux, busy machine); the first build takes minutes. Use it to see whether an engine change works or looks right. **Never judge performance on it:** `engine/`'s own code is unoptimised, so frame times, smoothness, CPU, memory and start-up are all wrong. Measure those, and do the final proof, on `cargo build --release`. Rust debug assertions and overflow checks are on in `engine/`'s own code, so it can panic where release wouldn't.
- Everything under `packages/desktop-rune/engine`, build profiles and docs included, is part of the engine's version key, so changing any of it asks for a newly published engine. The quick profile lives in `scripts/quick-engine.ts` for that reason.
- Normal checkout defaults to a Pro dev account. First run: `--account signed-out --first-run`, send and verify an actual Starter AI reply **without** connecting a plan. If the dev anonymous trial is capped, `--account signed-in --first-run` verifies the Free reply only; report the anonymous gap. Use `--email` with a fresh `@test.stella.local` address for multi-device proofs. Restart keeps data; stop deletes it unless `--keep-data` is used. Sign out before changing an existing run's account.
- A draft defaults to `--ai stand-in` (available in a checkout too). No sign-in or model call. Load `--stand-in <file>` or `s stand-in <file>` per `packages/contracts/stand-in.ts`. `--ai real` borrows the starting Stella's AI, initially a small model, and consumes real usage; it is not a dev account or Starter proof. Prefer `--claude-login fixture` for account UI. Never copy personal credentials into a run.
- Drive with `elements`, `tap --text …`, `type --text … --enter`, `key`, `input`, `wait --text …`, `settle`, `shot`; select `--window` from `info`. Check resulting content, not just that a control exists. `eval` accepts an async function body (`main`, `api`, `windows`; use dynamic import). For dictation use `--mic <audio-file>`; default mic is silence. Audio is muted by default; `--audible` on Linux uses the run's null sink.
- After changing a main screen, run `bun run --cwd packages/desktop-rune a11y` (inside the `swarm-bench` lease on Mac; add `--engine build` for your own engine). It opens the main screens in its own stand-in copy and fails on new accessibility problems: unnamed buttons, fields and pictures, press targets under 24 pt, names that don't start with the visible text. Fix them; `scripts/a11y-baseline.json` is only for deliberate choices, each with its reason. New main screens go in `scripts/a11y-screens.ts`. `--contrast` also lists pale text, without failing.
- **Never let a test show a system file window on a computer someone is using.** A copy started any other way than with `s` (a finished package, a script of your own) must get `STELLA_RUNE_EXTERNAL_OPEN=log` and `STELLA_VERIFY_FILE_DIALOG=<queue file>` in its environment. **Published versions up to 140 ignore both on macOS and Windows:** never press "Attach files…" or a save button in one of those on the user's computer. A file field inside a web page or View still opens the real window, so test those on another computer.
- Put files in the run's `home/Downloads` before `s desktop file-dialog <absolute-fixture-path>`. Linux normally uses bwrap, private /tmp and a private desktop; macOS uses sandbox-exec. Never disable the home jail. **Windows without the one-time account** warns and still runs as the user. Check on each machine: the test laptop lacked it at last check. Until isolated, limit that machine to controlled UI with stand-in AI and synthetic data, no agent file access or isolation claims. `s windows-account` needs a human administrator's UAC approval. With the account, startup probes access and uses a separate desktop.
- For updater work use a disposable independent clone (`--installed` may move it); `--app <unpacked-slot>` exercises a finished bundle. Copies strip inherited launcher variables. Test a launcher only with your own stand-in (`--launcher-pipe <name>` or Unix `--launcher-channel` on fd 3). Check the new engine after an in-app restart. Always use `s stop`, which tracks relaunches; never sweep PIDs.

## Choose the proof

- [Views, HTML, Drive and cloud](references/views-cloud.md): renderer screenshots, signed-in file paths, shared pages, dev accounts and cross-device history.
- [Phones](references/phones.md): iOS slim boot, SpringBoard and scene stalls, offscreen proof, desktop-hosted phone UI, Android emulator, OTA boundaries.
- Utilities under `scripts/`: `isolated-session.mjs [--keyring] -- <cmd>` for a separate session, not a home jail; `latency-bench.mjs`, `latency-task.mjs`, `latency-drive.ts` and `latency-web-prewarm.mjs` for targeted measurements; `install-stella-skill.sh` refreshes personal symlinks from the persistent checkout, never a disposable one. Shared helpers in `cli/`.

## Feature proof is not release approval

Prove the changed path on one relevant OS unless platform-specific. Push product fixes to master; don't publish from verification. For a release assignment follow the current release workflow, `DEPLOY.md` and `areas/stella-release.md`, not old all-platform checklists. On the **actual cut**, the personal web/phone renderer must build with the pinned Bun in a clean environment (`env -i HOME="$HOME" PATH=/usr/bin:/bin "$pinned_bun" packages/desktop-rune/web/build.ts --out "$fresh_dir"`); require success and populated output. Desktop app releases keep the last shipped engine pin even if master has caught up. A new engine requires explicit approval and real checks on each OS. Rehearse only startup/update risks (launcher, installer, pre-window native code, irreversible data migration or backend compatibility with older clients), on affected OSes only. Prove the risky transition, including old installs and recovery where relevant. Routine in-app work still needs product proof, not a release rehearsal. A skipped gate is not a pass.