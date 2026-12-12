# Release verify

One command the release task runs before `assemble --promote`. It takes the staged candidate through the paths
users take, on real launcher installs, and writes a proof folder with a PASS/FAIL verdict.

```sh
# From a checkout of the candidate's source (the release line), after staging and building bundles:
bun scripts/release-verify/verify.ts                       # candidate = refs/stella/staged/rune on real Artifacts
bun scripts/release-verify/verify.ts --legs fresh,jump     # a subset
bun scripts/release-verify/verify.ts --help
```

It runs on Linux (omarchy), macOS and Windows, each with that OS's published launcher (`stella-launcher-linux-<arch>`,
`Stella-macos.zip` unpacked with `ditto`, `Stella.exe`) or `--launcher` (a file; on macOS also a `.app` or a `.zip` of
one), and that OS's bundle platform (`linux-x64`, `darwin-arm64`, `win-x64`, …). Scratch goes under `/var/tmp/stella-rv`
(Linux), `/private/tmp/stella-rv` (macOS) or `C:\stella-scratch\stella-rv` / `%TEMP%\stella-rv` (Windows). Legs that need
the Linux C launcher (`aged-transition`, `c-plain`, and `jump`/`rollback`/`skip-five` on the supervisor unless
`--old-launcher <file>`) or an aged `.git` that isn't there are reported as skipped on macOS and Windows.

Exit 0 = PASS (promote), 1 = FAIL (don't), 2 = couldn't run. The last line is
`RELEASE-VERIFY <PASS|FAIL|ERROR> <out>/summary.json`; `summary.md` beside it lists every step, with screenshots and
logs per leg. Default proof folder: `~/.stella/outputs/release-verify/<time>/`. A full run takes about 10 minutes.

## What each leg proves

| Leg | What happens | Passes when |
| --- | --- | --- |
| `fresh` | Empty launcher root; the bootstrap offers the candidate's linux-x64 app bundle (its published staged catalog, or one built here with `publish-app-bundle.mjs build`). Nothing is installed beforehand: the launcher's bundle-first path, with hydration after start. Then a cold relaunch. | It reaches `supervisor: ready` with no `Cannot find module`, hydrates, HEAD is the candidate, Starter answers "ok" on the first boot and again after the relaunch, in the same chat. |
| `jump` | An install of the release three back (N-3), from that release's own published (signed) bundle, answers a turn and goes known-good. The candidate is then published to it (its upstream's `rune` moves) and Stella is opened again. | The launch takes the candidate through the real update path (sync, prepare, apply, restart or swap), the old chat is open, Starter answers in it, and the launcher marks the candidate known-good. |
| `rollback` | A fresh install of the known-good release (default: the live release) gets an aged install's real `.git` and data dir (copies). It answers in a chat; the candidate arrives and answers in that chat; the candidate's engine is then killed twice before it is known-good, and the launcher goes back to the known-good release. | The rollback happens, the known-good release opens the chat the candidate answered in and answers in it, again after a cold relaunch, and doesn't take the candidate again. This is the #103→#101 failure (#101 couldn't read the chat #103 had written). |
| `fetch` | Two reflink copies of a real install's `.git` (default Rahul's omarchy install), rolled back to N-3's upstream refs, fetch the candidate's staged ref from real Cloudflare Artifacts (read-only bootstrap token): once as installs on the previous code fetch (every ref a negotiation tip, protocol v2), once as the candidate's code fetches (upstream-only negotiation tips, v2, then v1 if Artifacts fails). | Both bring exactly the staged commit. Slow fetches (>90 s; installs give up at 300 s) are noted. This is #103's HTTP 500 class. |
| `old-reader` | G1's `scripts/storage-formats/old-reader-check.ts` in the candidate's source, against the releases N-1..N-3. | Each of those releases reads every store the candidate writes (under storage probation where needed). |

### #105 and later (with `--launcher` = the Rust supervisor, `launcher/linux/build.sh`; skipped otherwise)

| Leg | What happens | Passes when |
| --- | --- | --- |
| `fresh` (on the supervisor) | **Zero injection**: the launcher under test runs with nothing set for it (no namespace, no test key, no rehearsal setting; asserted for a signed run). On one install: a fresh install of a release from its own signed bundle; a modify-stella draft made exactly as the skill says (worktree in `$STELLA_DRAFTS_DIR`, `draft-deps.ts`, a "Personal Draft (rv)" label in `FullWindow.tsx`, commit, rebase, `remove-draft.ts`) lands by itself; a cold relaunch; then the next published release arrives. When the candidate is the newest release this runs twice: the candidate's own install (fresh → draft → relaunch) and the release before it (fresh → draft → relaunch → the candidate). An older candidate goes to the release after it on one install; an unsigned one to its next local release. | `slots.json` starts `releases/<release>` (no hydration, no `bun install`); `app-release-state` names a namespace and the checkout is real (commits, `stella-upstream` remote in that namespace, packages, clean, signed), with 0 "no history source" and 0 undecided lines; `app-source.git-watch` is logged at the first start; the draft goes in (exit 75, `slots.json` custom/`app`) and the window shows its label; after the relaunch Starter answers in the same chat with the draft still on; the next release is merged onto the draft (both in HEAD's history), stays custom, shows the label, answers, and starts cleanly after another relaunch. |
| `aged-transition` | An aged install (real `.git` + data copies; a 0-byte `.git/packed-refs.lock` from 10 minutes ago before the launcher publish, which pre-#105 code never clears and which blocks every update by git, so the supervisor must clear it at its start; a dirty tracked edit and a stray file under the supervisor, since the C launcher refuses to start over them until they're accepted, which makes an install customized) on the last C launcher and the live release takes the candidate by git; a launcher publish (staging `launcher/stable` signed with `sign-launcher-release.ts`) hands it to the candidate launcher by `--trial` (C 302 does so in the start that stages it; a launcher that only stages, at the next start); the candidate is killed twice before known-good and the supervisor goes back to the live release; a fixed release (`<n>.1`) arrives by git under the supervisor; then `<n>.2` (main + runtime) and `<n>.3` (interface only) arrive as finished bundles. | The handover promotes the candidate launcher (`refused: 0`, `slots.json` migrated from `app`); going back reaches the live release (`refs/stella/returned-from`), which opens and answers in the conversation the candidate answered in; `slots.json` follows the checkout the old code moved; `<n>.2` restarts from `app/` into its slot (exit 75 → ready timed) and `<n>.3` is swapped slot to slot into the open window (no restart), with no `bun install` and no build; Starter answers in the aged conversation at every step; the checkout ends on `<n>.3` with the lock cleared and the edit and stray set aside. |
| `c-plain` | An install on the last C launcher (no launcher publish reached it) takes the candidate by git, then `<n>.2` arrives as a finished bundle while a stray file and a repository of someone's own (its own `.git` and history) appear in `app/` as Stella runs. | The bundle is mirrored into `app/` (no `bun install`, no build), C signs the release before the write and the new HEAD after it, exit 75, and C starts it again with `verify: HEAD signed and clean` (0 "changed outside Stella"); the stray is in `.git/stella-set-aside/`, the repository stays at its commit (in `.git/info/exclude`), `git status` is empty, and Starter answers in the earlier chat. |
| `custom-fallback` | A fresh #105 install applies a modify-stella draft (mode `custom`) whose host throws before ready. | The supervisor tries it once more (rung 1), then starts the clean `releases/<base>` (rung 2: mode `slot`, `customFallbackFrom`, `refs/stella/returned-from`), the draft branch is kept, and Starter answers in the earlier chat. |
| `skip-five` | An install five releases back (`--skip-back`) takes the candidate at once, then the candidate launcher. | The old chat opens and Starter answers in it, on the candidate and again on the supervisor (`slots.json` mode `slot`). |

`fresh` part (2) before the promote (every G4): the release before the candidate goes fresh → draft → relaunch → the candidate arrives and keeps the draft.
After the promote (prod's `app-bundle-rune.json` already names the candidate): that release takes the candidate by itself at its first start (slot → slot, exit 75 → ready, chat kept), then the draft goes onto the candidate and survives a cold relaunch.

The releases after the candidate are made from its source on a local release line (`lib/rehearsal.ts`: the release's
own `publish-app-source.mjs` onto a local copy of the real upstream), every bundle signed with a rehearsal app key in
the `stella-app-rvtest` namespace and served by the stand-in beside a moving channel manifest. Pre-#105 installs run
the last C source (`launcher/linux/stella-launcher.c` before the supervisor replaced it) built with a rehearsal
launcher key, so a launcher/stable signed with it is a real launcher publish; nothing goes to prod R2 or Artifacts.
To rehearse a release before it is staged: `--candidate local --release <n>` publishes this checkout's source
(`--candidate-source`, default HEAD) as the candidate on that local line. `--unpinned` builds the local bundles of a
tree whose `launcher.json` engine pin isn't built for its engine source yet (the pinned engine runs); a published
bundle always keeps the pin check (`publish-app-bundle.mjs` refuses `--unpinned` with `--upload`).

## How the installs are real

- Signed-out Starter turns don't use up prod's trial cap (50 new signed-out trials per IP per day, every new device
  key counts): the first install that answers is kept as the gate identity (its machine id, keyring and device key
  files, in `~/.local/state/stella-release-verify/identity`; `identity-mac` on macOS, which may also be a hand-kept
  `test.keychain-db` + `stella-home/device*.json`; `identity-win` on Windows), and every later install, in this run and later runs, is
  seeded with it before its first start, so they all use that one existing trial. When it is used up ($0.20 or 30
  days) its refusal retires it and the next install keeps a new one. `--identity <dir>` picks another folder;
  `--fresh-identity` gives every install a trial of its own (the old behaviour). Mac and Windows gates do the same by
  hand: keep one test root's device files (`device.json`, `device-pq.*.json` under its stella-home) with what sealed
  them (Windows: the same user, DPAPI; Mac: the same scratch keychain file) and copy them into each new test root.
- The launcher is the published stable one (`dl.stella.sh/launcher/stable`), or `--launcher <file>` for a candidate
  launcher. Each install has its own root, HOME, D-Bus session, unlocked private keyring and private headless Wayland
  display (sway), and runs jailed (`bwrap`: `/home` and `/run/user` hidden), so it can never reach the user's own
  Stella, `~/.stella`, session bus or keyring. Every process is found by the install's private HOME and stopped by PID.
- The backend is real prod (Starter AI replies are real). One answer is changed: the launcher's own call to the public
  bootstrap (it uses `curl`) goes through a `curl` wrapper first on the install's PATH to a local stand-in
  (`lib/standin.ts`) that returns prod's bootstrap with the app bundle manifest the scenario needs. For a rehearsal
  release (a manifest in `stella-app-rvtest`) it also offers the upstream in that namespace, so every install finds its
  namespace from the bootstrap as real ones do: no install is ever given `STELLA_APP_RELEASE_NAMESPACE` or
  `STELLA_LAUNCHER_APP_NAMESPACE`. The app itself
  keeps prod's backend URL, so its UI boot key and everything it calls are what users get.
- The upstream is the real one, mirrored (`/var/tmp/stella-rv/mirror.git`, fetched from Artifacts). Each install
  fetches through a `url.insteadOf` in its own `~/.gitconfig` from a small bare repo whose `rune` is what that moment
  needs, so the install's remote URL, namespace and release-signature checks stay the real ones.
- Releases and their bundles are the published ones: N-3 and the known-good release install from their own signed
  per-commit manifests (`dl.stella.sh/app-bundles/stella-app-prod/<commit>/app-bundle.json`).
- The aged install is a copy (`cp --reflink`) of a real long-lived install: `--aged-git` (default
  `~/.local/share/stella/app/.git`) and `--aged-data` (default `~/.stella`). Credentials, device identity and bulky
  folders are left out (`DATA_LEFT_OUT` in `lib/aged.ts`); the copy is signed out. Its HEAD is the known-good release
  (its own commits stay in its history), so it updates by fast-forward like an unmodified install. Its update record
  (`stella-update-intent.json`: versions already auto-taken) and take-back ref (`refs/stella/runtime-started`) are
  wound back to that release too; left as they are, it would never auto-take a release it already took once.

## Limits (what it does not prove)

- Schedules, watches and restart continuations of the aged data dir are never copied (they would fire in the jail).
- The published stable C launcher pins the release launcher key, so a rehearsal launcher publish can't hand it over;
  the handover legs run the same C source built with the rehearsal key (`--old-launcher stable` runs the real binary
  and skips the handover).
- On macOS and Windows the installs aren't jailed: each has its own HOME (Windows: `USERPROFILE`, `APPDATA`,
  `LOCALAPPDATA`, `TEMP` under it), a launcher key file instead of the OS key store (`STELLA_LAUNCHER_KEY_FILE`), and on
  macOS a scratch keychain file (`STELLA_RUNE_KEYCHAIN`, unlocked and set never to lock; the search list is never
  touched), and draws its window in the person's session. Its processes are the launcher it started (PID and birth
  time), their descendants and what names or holds files under its root (`process-table.ts`); only those are stopped.
  The bootstrap's `curl` wrapper is a `curl.exe` on Windows, compiled once per run with the system's `csc.exe`.
- `fetch` reads real Artifacts; the other legs fetch from a local mirror over `file://` (same objects and refs, not the
  same transport or server).
- The candidate's rollback is forced by killing its engine twice before known-good (the launcher's early-crash rule),
  with a 900 s stable window so the script's own pace never races the 60 s timer. A launcher that misses `ready` and
  kills a healthy app (the #103 Windows path) ends in the same rollback; that liveness bug itself is G2's.
- The aged install is signed out: account-scoped stores (a signed-in user's conversations) are copied and present, but
  the turns run in the signed-out store. `old-reader` covers the formats every store kind writes.
- An unsigned candidate (`--unsigned`, for a local stage before signing) installs every release in the run from its
  manifest without the release signature and serves no release notes, so the release ratchet stays off; a staged
  prod candidate runs fully signed.

## Options

`--candidate staged|<commit>` (default `staged`, the real Artifacts staged ref), `--candidate-git <bare repo>` (where
a local candidate lives, e.g. a stage made with `publish-app-source.mjs --namespace stella-app-rvtest --remote
file://… --stage`), `--release <n>` (else its `Stella-Release` trailer), `--unsigned`, `--known-good <n|commit>`
(rollback target; default the newest published ancestor of the candidate), `--jump-back <k>` / `--jump-from <n>`,
`--old-reader-back <k>`, `--candidate-source <dir|ref>`, `--build-bundle`, `--aged-git`, `--aged-data`, `--launcher`,
`--out`, `--work`, `--keep` (keep the scratch installs under /var/tmp/stella-rv), and for #105: `--candidate local`,
`--old-launcher build[:<ref>]|stable|<file>`, `--old-launcher-version <n>` (302), `--rehearsal-keys <dir>`, `--unpinned`, `--engine <dir>` (a local stella-engine build, e.g. a CI artifact with `stella-engine-linux-x64` and its `.json`: the stand-in serves it and the local release line pins it, so the bundles build pinned), `--skip-back <k>`, `--trial-capped` (prod caps new signed-out trials per IP per day; on a machine that started many installs today, a Starter refusal (`sign_in_required`) is recorded as a BLOCKED note and the leg goes on, so the reply is not proven there).