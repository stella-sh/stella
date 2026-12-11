# Release verify

One command the release task runs before `assemble --promote`. It takes the staged candidate through the paths
users take, on real launcher installs, and writes a proof folder with a PASS/FAIL verdict.

```sh
# On omarchy (Linux), from a checkout of the candidate's source (the release line), after staging and building bundles:
bun scripts/release-verify/verify.ts                       # candidate = refs/stella/staged/rune on real Artifacts
bun scripts/release-verify/verify.ts --legs fresh,jump     # a subset
bun scripts/release-verify/verify.ts --help
```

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

## How the installs are real

- The launcher is the published stable one (`dl.stella.sh/launcher/stable`), or `--launcher <file>` for a candidate
  launcher. Each install has its own root, HOME, D-Bus session, unlocked private keyring and private headless Wayland
  display (sway), and runs jailed (`bwrap`: `/home` and `/run/user` hidden), so it can never reach the user's own
  Stella, `~/.stella`, session bus or keyring. Every process is found by the install's private HOME and stopped by PID.
- The backend is real prod (Starter AI replies are real). One answer is changed: the launcher's own call to the public
  bootstrap (it uses `curl`) goes through a `curl` wrapper first on the install's PATH to a local stand-in
  (`lib/standin.ts`) that returns prod's bootstrap with the app bundle manifest the scenario needs. The app itself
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

- Linux only. Windows (`test` laptop) and macOS have their own launchers (C++, Swift): their fresh/jump/rollback still
  need the per-OS gates in `stella-release-recipes-rune-gates.md`. The verifier's legs are the checklist for those.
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
`--out`, `--work`, `--keep` (keep the scratch installs under /var/tmp/stella-rv).