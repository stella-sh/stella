# Deploying Stella (dev and prod)

Commit to `master`, `git fetch` + rebase before deploying, push after. Other
sessions deploy dev too. Never print secrets: pipe them into `wrangler secret put`.
Nothing user-facing deploys on push except the R2 asset workflows noted below.

**To test a backend change, don't deploy dev: start your own Preview**
(next section). Dev is one shared deployment, and every agent's test deploy
replaces the one before it. Deploy dev to ship what is on `master`, or when a
claim needs what a Preview lacks (containers, the desktop's own model calls).
That needs no go-ahead, but `deploy:dev` (cloud-builder, model-gateway) runs
`scripts/check-dev-deploy.mjs` first and refuses a dirty tree or a HEAD missing
commits from origin/master, which is how agents kept rolling back each other's
work. Push your commits right after, or the next deploy from master removes
them, and say in your report that you deployed dev. `STELLA_DEV_DEPLOY_FORCE=1`
skips the check; use it only to restore dev deliberately.

**Pushes that publish to every install, prod included**, with no further step:
`packages/native/` or its workflow file (native helpers); installs pick them up
at their next launcher prepare. Treat a master push touching them as a prod
release and get the go-ahead first; to validate a build without publishing, run
`build-native-helpers.yml` by hand with `publish=false`. stella-browser is
different: a push publishes it to the dev channel only (see Desktop, step 4),
and prod moves when someone runs `promote-stella-browser.yml`.

**Logins differ per machine and change; check instead of assuming.**
`env -u CLOUDFLARE_API_TOKEN bunx wrangler whoami` lists the scopes
(`artifacts (write)` for app-source publish; stored Workers Logs are read
with a separate token, see "Reading Worker logs"). When a login is
missing, hand the step to the computer that has it or ask the user to sign in
there; never copy credentials between machines. A secret only the user has
(such as a provider key) is collected with
`request_secure_input` (sensitive field) and written with `use_secure_value`
into `bunx wrangler secret put NAME`, never pasted into chat.

## Unfinished work

This repository is public, every ref included. Unfinished or sensitive branches and saved states go only to the private
repository `stella-sh/stella-unfinished`, as branches `saved/<area>/<name>`:

```bash
git push https://github.com/stella-sh/stella-unfinished.git <commit>:refs/heads/saved/<area>/<name>
git fetch https://github.com/stella-sh/stella-unfinished.git saved/<area>/<name>   # then FETCH_HEAD
```

A branch that needs GitHub's builds has to be here; keep its commit messages short and factual, and remove it when done.
The private repository runs no Actions and nothing is released from it: a release commit still goes to `release-only/*`
when it ships. Never put secrets, account ids or customer details in either.

## Previews: your own backend for testing

`bun run preview -- up` (from `workers/cloud-builder`) deploys your tree's
cloud-builder as a [Worker Preview](https://developers.cloudflare.com/workers/previews/)
and prints its URL. Every Preview is a separate copy of the backend, so it
cannot overwrite dev or another agent's Preview.

```bash
cd workers/cloud-builder
env -u CLOUDFLARE_API_TOKEN bun run preview -- up --name <short-name>   # ~1 min; rerun to update
export STELLA_BACKEND_URL=https://<short-name>-stella-v2-cloud-builder-preview.fromyou.workers.dev
bun ../../.agents/skills/verify-stella/cloud-turn.mjs --prompt "Reply with exactly: ok"
(cd ../../packages/desktop-rune && bun scripts/session.ts start --account pro)
env -u CLOUDFLARE_API_TOKEN bun run preview -- down --name <short-name>  # when finished
```

`--name` defaults to the git branch (at most 31 characters of `a-z0-9-`).
`bun run preview -- list` shows the Previews that exist. Delete yours when you
are done.

How it is isolated:

- Every Preview lives under its own Worker, `stella-v2-cloud-builder-preview`,
  never `stella-v2-cloud-builder-dev`. `up` cannot change dev's code, vars,
  secrets or routes.
- **Durable Objects** (conversations, owner gates, worlds, sessions) get a
  separate namespace per Preview from Cloudflare. They are deleted with the
  Preview.
- **D1**: `up` creates `stella-v2-preview-<name>`, applies this tree's
  migrations to it, and binds it. `down` deletes it. Test accounts, sessions
  and every other row exist only there.
- **R2 and KV**: Previews share test resources (`stella-v2-*-preview` buckets
  with 14-day expiry, KV `stella-v2-app-routes-preview`). Keys are
  per-owner, and owners are unique per Preview. `ASN_POLICY` is dev's,
  which is read-only. `CANVAS_SHARES` is the shared `stella-canvas-shares`,
  as in dev.
- **Secrets** come from the preview Worker's base config, so a new Preview
  has them with no setup: `BETTER_AUTH_SECRET`, `OWNER_SECRETS_KEK`,
  `OAUTH_STATE_SECRET` and `MEDIA_SIGNING_SECRET` are Preview-only random
  values, and `STELLA_ADMIN_API_SECRET` and `BUILDER_SERVICE_SECRET` equal
  dev's, so existing tooling works unchanged. `CAPABILITY_SIGNING_KEY` is the
  `builder-preview-1` key, which the dev model gateway trusts (its
  `CAPABILITY_JWKS`) for the Preview's cloud turns and desktop sessions; once
  the hybrid rollout reaches dev, `CAPABILITY_HYBRID_SIGNING_KEY` (kid
  `builder-preview-pq-1`) joins it. A Preview that needs hybrid session JWTs gets
  its own `SESSION_JWT_HYBRID_KEY` (`wrangler preview secret put … --name <name>`),
  never the base config's: each Preview is its own issuer. To give one Preview a third-party key (fal,
  Stripe test, …):
  `... | bunx wrangler preview secret put NAME --worker-name stella-v2-cloud-builder-preview --name <name>`.
- **Web search** needs no secret anywhere: every environment and Preview
  reaches Cloudflare's Web Search API through its `AI` binding and the
  account's `default` AI Gateway, billed to the account's AI Gateway credits
  (provider: var `WEB_SEARCH_PROVIDER`, Exa by default). If searches
  answer 402, the credit balance is empty: top it up under AI → AI Gateway →
  Credits.
- Configuration is the `previews` block of `wrangler.jsonc`. The Preview's own
  URL is passed as `CLOUD_BUILDER_PUBLIC_URL` (JWT issuer, turn broker), and
  `STELLA_AUTH_URL` is unset, so auth callbacks use that URL too.

What a Preview cannot do yet (Cloudflare limits, 2026-10):

- **No agent sandboxes.** Previews accept only fixed-image container apps.
  The `Sandbox` object picks its image and instance size per start
  (`scheduling_policy: "durable_object"`), which Wrangler refuses under
  `previews`. Chat turns, the orchestrator, auth, billing and every HTTP or RPC
  route work. Anything that starts a container (background agents, cloud
  shell) still needs dev.
- **Service bindings reach the dev Workers**: model gateway, browser gateway,
  telemetry. A Preview can't bind to another Worker's Preview, so a change
  that spans cloud-builder and the gateway still needs a dev gateway deploy.
  The gateway's calls back into cloud-builder (`BillingControl`: owner
  enforcement and usage) go to **dev** cloud-builder. For a Preview's owners,
  that means inert per-owner records in dev's `OwnerGate` namespace, under
  owner ids dev has never issued. No dev user is affected.
- **The desktop's own model calls go through the dev gateway.** The desktop
  exchanges its Preview sign-in at the dev gateway as usual. The dev gateway
  (var `PREVIEW_BACKEND_HOST_SUFFIX`, never set in production) verifies a
  token from `https://<name>-stella-v2-cloud-builder-preview.fromyou.workers.dev`
  against that Preview's own JWKS, runs its usual gates, and has the Preview
  issue the capability (`POST /api/gateway/preview-session-capability`,
  served only by a Worker that signs with `builder-preview-1`). The Preview's
  billing admits the session; usage settles into dev's `BillingControl`,
  which rejects it as an unknown grant (logged, never retried). If desktop
  turns show no reply, `electron.log` names the refused exchange.
- Cron Triggers, queue consumers and the `auth-dev.stella.sh` route don't run
  on Previews. `wrangler tail` doesn't support Previews either. Logs are
  persisted in full and traces at 5% (dev: 1%, prod: 5%) under the
  Preview's Observability tab in the dashboard, and `scripts/worker-logs.mjs`
  reads them. A Preview left running keeps logging: take it `down` when done.
- Each Preview's URL is public, like dev's. Test accounts are enabled on it.

One-time setup (already done; listed for rebuilding or rotating). Create the
buckets and KV namespace named in the `previews` block. Set the preview Worker's
`subdomain` to `{"enabled": false, "previews_enabled": true}` (API
`PATCH /accounts/<id>/workers/workers/stella-v2-cloud-builder-preview`;
without it the URL answers error 1042). Then put the base secrets:
`bun run preview -- setup-secrets --capability-key-file <pem>`. It reads
`STELLA_ADMIN_API_SECRET` and `BUILDER_SERVICE_SECRET` from the environment
or `.dev.vars`. To rotate the capability key, generate one with
`bun scripts/generate-capability-keys.mjs capability builder-preview-pq-1`, put
its public entry in the model gateway's dev `CAPABILITY_JWKS_PREVIEW`, deploy the
gateway, and put the secret on the base config as `CAPABILITY_HYBRID_SIGNING_KEY`. Base
secrets only reach Previews created afterwards.

## What ships how

| You changed | Ship it with | Users get it |
|---|---|---|
| Desktop app (interface, host, main services) and runtime (`packages/desktop*`, `packages/runtime`, …) | `app-source:publish` to `stella-app-dev` / `stella-app-prod` | Update pill; applies itself (restarts only while Stella is unfocused or left alone) or on Update |
| Backend, including prompts (`workers/cloud-builder`) | cloud-builder deploy | Immediately (desktops refetch prompts on their next turn) |
| Other workers | That worker's deploy | Immediately |
| Phone app (`packages/mobile-rune`, on `rune/mobile-p2p`) | JS: OTA (`scripts/ota.ts`); native: a store build (see its README) | JS on the next launch; native by store update |
| First-install app bundles (after each app-source publish) | `scripts/publish-app-bundle.mjs` / `publish-app-bundles.yml` | New installs open from them instead of cloning first |
| `launcher/` | `build-launchers.yml` with `publish=true` | Installed launchers self-update; new downloads |
| `packages/native/` | Push to master (workflow publishes to R2) | Next launcher prepare (see below) |
| `packages/stella-browser/cli` | Push to master (dev channel), then `promote-stella-browser.yml` | Next launcher prepare after promotion |
| Website / web chat (`packages/website`) | `deploy-stella.sh` to the website Worker | Immediately |
| Self-hosted servers | Prod backend deploy + its `server-*` tag (see "Release tags") | When the owner runs `bun scripts/selfhost.mjs update` |

There is no desktop build in CI and no installer to ship: the desktop app is
a git checkout run from source by the native launchers.

## What lives where

| Piece | Dev | Prod |
|---|---|---|
| Backend (cloud-builder) | `stella-v2-cloud-builder-dev.fromyou.workers.dev`, `auth-dev.stella.sh` | `stella-v2-cloud-builder-prod.fromyou.workers.dev`, `auth.stella.sh` |
| Stripe webhook (live mode; on the custom domain so a workers.dev rename can't break it) | `we_1ULz5EGxJob0lqtdxqfXfKaw` → `https://auth-dev.stella.sh/api/stripe/webhook` | `we_1UMkFSGxJob0lqtd8RWd9r1Q` → `https://auth.stella.sh/api/stripe/webhook` |
| GitHub App `stella-agent-cloud` (one app; only prod has its secrets) | callback `https://auth-dev.stella.sh/api/cloud/projects/github/callback` | callback/setup `https://auth.stella.sh/api/cloud/projects/github/callback`, webhook `https://auth.stella.sh/api/cloud/projects/github/webhook` |
| Model gateway | `stella-v2-model-gateway-dev` | `stella-v2-model-gateway` |
| D1 | `stella-v2-dev` | `stella-v2-prod` |
| D1 counts ledger (telemetry worker; anonymous counts only, never joined to accounts) | `stella-v2-counts-dev` | `stella-v2-counts` |
| App source (Artifacts) | `stella-app-dev` | `stella-app-prod` |
| Website + web chat | Worker `stella-website-dev` (`stella-website-dev.fromyou.workers.dev`) | Worker `stella-website-prod` on `stella.sh` (Vercel kept as fallback, see the cutover below) |
| Phone OTA channel (`dl.stella.sh/mobile-ota/<channel>/`) | `development` | `production` |
| Desktop | Source checkout / verify harness; dev-backend launchers read `stella-app-dev` | `stella-app-prod` upstream via launchers from R2 `launcher/stable/` |

Other workers: `telemetry`, `browser-gateway`, `sites-host` (dev and prod envs),
`canvas-share` (one deployment, `stellashare.app`), `device-relay` (paired devices' relay,
`relay.stella.sh`; `bun run deploy:production`; a deploy drops live device links, which reconnect). Which app-source namespace a
launcher reads is set by the backend it talks to (`ARTIFACTS` binding in
cloud-builder's `wrangler.jsonc`).

## Cloudflare workers

Run from each worker's directory. Use the Wrangler login, not the `.dev.vars`
token (it can't push containers): prefix with `env -u CLOUDFLARE_API_TOKEN`.
If wrangler fails with `Unknown argument: …/wrangler-dist/cli.js`, the `node`
on PATH is Stella's Electron shim from before the fix in
`packages/runtime/kernel/tools/shell/shims.ts`; drop `~/.stella/shell-shims`
from PATH for the command until that Stella updates.
cloud-builder builds its container image, so Docker must respond (`docker info`).
On the Mac, Docker is Colima (Docker Desktop is gone): `colima start` before a
cloud-builder deploy and `colima stop` after. Its Docker context is `colima`
(`~/.docker/config.json`), and its cache keeps the dev and prod sandbox images,
so an unchanged image rebuilds to the same digest. A Mac without the VM yet
creates it with `colima start --vm-type vz --vz-rosetta --arch aarch64 --cpu 4
--memory 6 --disk 40` (amd64 images build through Rosetta).

Install before deploying with `bun run deps backend` or a full
`bun install --frozen-lockfile`; every `deps` kind installs peers, so kinds
installed one after another in a checkout link the same copies a full install
does. Every cloud-builder deploy script runs
`scripts/check-patched-deps.mjs` before publishing: it refuses when an installed copy lacks
its patch or when workspaces link different copies of one patched package (two
copies of `@earendil-works/pi-durable` in one bundle fail every cloud chat turn
with "Not a Harness").

Register v15/v16 only via the release-only Worker with the previous sandbox image; keep both classes on every subsequent deploy, including dev.
Before deploying the production reader, set `STELLA_DEPLOYED_BUILDER_SHA` to the full Worker-or-later commit verified serving 100% of production. Stop on split traffic or unknown provenance.

From the v17/v18 owner reader onward, verify which cloud-builder source revision is
serving **100% of this environment**. Set `STELLA_DEPLOYED_BUILDER_SHA` for
this invocation to that full 40-hex Git commit (not the next build's SHA).
If traffic is split or provenance is unknown, stop. The rollout guard checks
its activated schema, not just the advertised writer generation. See
[owner storage](workers/cloud-builder/src/owner-store/HISTORY.md) for the
required floor, reader-first sequence, drain and rollback boundary. This is
a source compatibility gate, not live attestation. Before any manual fallback
or non-strict deploy run `node scripts/check-owner-rollout.mjs` from the root
with the same variable and `bun run schema:check` in cloud-builder.

The last storage stage, `dormant` (inactive helpers), must not start on any account
until "An erase also reaches helpers and chats that were put to sleep" is live in
cloud-builder. Before that an erase misses what is asleep.

Order: **D1 migrations → cloud-builder → model-gateway → the rest.** The gateway
refuses any model it has no price for, and it prices models from
cloud-builder's catalog. When a release adds or changes a model, deploy
cloud-builder, wait a couple of minutes for the gateway to refresh its price
list, then deploy the gateway; skipping the wait failed dev turns for 2–4
minutes. A deploy kills in-flight container agent turns.

model-gateway and telemetry verify desktop sign-ins with keys from
cloud-builder's `AuthKeys` entrypoint (service binding `AUTH_KEYS`), so
cloud-builder deploys before them. Each keeps the last keys it loaded and
serves with them for up to six hours while cloud-builder can't answer; past
that, or in a fresh isolate, sign-in checks answer 503 `jwks_unavailable` and
log `user_jwks_refresh_failed` with the cause.

```bash
# dev
cd workers/cloud-builder && bunx wrangler d1 migrations apply stella-v2-dev --remote
env -u CLOUDFLARE_API_TOKEN bun run deploy:dev            # cloud-builder
cd ../model-gateway && env -u CLOUDFLARE_API_TOKEN bun run deploy:dev
# then telemetry, browser-gateway, sites-host: bun run deploy:dev
#   telemetry's counts ledger first, from workers/telemetry:
#   bunx wrangler d1 migrations apply stella-v2-counts-dev --remote

# prod
cd workers/cloud-builder && bunx wrangler d1 migrations apply stella-v2-prod --env production --remote
env -u CLOUDFLARE_API_TOKEN bun run deploy:production
cd ../model-gateway && env -u CLOUDFLARE_API_TOKEN bun run deploy:production
# then telemetry, browser-gateway, sites-host: bun run deploy:production
#   telemetry's counts ledger first, from workers/telemetry:
#   bunx wrangler d1 migrations apply stella-v2-counts --env production --remote
# D1 read replication (dash: the database > Settings) stays on for stella-v2-dev and stella-v2-prod: sign-in
#   reads fall back to a replica while the primary is stuck. Logs: `d1_replica_answered` each time one answers,
#   `d1_replica_unavailable` when none could (replication off, or too new to have seen traffic).
# canvas-share: redeploy with every desktop release. It bundles the Views runtime, so a stale one can't open
#   newer Views (shared links and cloud first pictures say "This view couldn't load"), even when its own files
#   didn't change. Set VITE_STELLA_BACKEND_URL, VITE_STELLA_APPS_AUTH_HOST, VITE_CANVAS_SHARE_BASE_URL and
#   VITE_TURNSTILE_SITE_KEY to the production values, then: bun run deploy
```

New bindings, vars or secrets: add them to the `env.production` block of the
worker's `wrangler.jsonc` too (bindings and vars don't inherit), regenerate
types (`node scripts/generate-worker-types.mjs` in cloud-builder), and set prod
secrets before the prod deploy: `... | bunx wrangler secret put NAME --env production`.

### Release tags (prod backend)

Self-hosted servers follow our releases, and the apps judge a server by the
release it reports in `/.well-known/stella` (`version`, `releasedAt`,
`commit`; the phone app asks for a server update when it is more than 90 days
older than the app). The cloud-builder build bakes that release in from git
(`scripts/build-worker.mjs`): a `server-YYYY.MM.DD[.n]` tag on a clean `HEAD`
becomes the version, otherwise it reports `dev-YYYY.MM.DD-<sha>`. So every
prod backend deploy is tagged **before** it is built, and the tag is pushed
once the deploy succeeded:

```bash
git fetch origin --tags && git status --short   # deploy from a clean tree
d=$(date -u +%Y.%m.%d); TAG=server-$d; n=1
while git rev-parse -q --verify "refs/tags/$TAG" >/dev/null; do n=$((n+1)); TAG=server-$d.$n; done
git tag -a "$TAG" -m "Stella server $TAG"       # on the commit being deployed
cd workers/cloud-builder && env -u CLOUDFLARE_API_TOKEN bun run deploy:production
# only after the deploy succeeded; this repo is public, so a commit that isn't on master yet goes to the private one
if git fetch -q origin master && git merge-base --is-ancestor HEAD origin/master; then git push origin "$TAG"
else git push https://github.com/stella-sh/stella-unfinished.git "$TAG"; fi
curl -s https://auth.stella.sh/.well-known/stella | jq '{version, releasedAt, commit}'
```

If the deploy fails, drop the tag (`git tag -d "$TAG"`) and tag again when you
retry. Self-hosters run `bun scripts/selfhost.mjs update`, which deploys
`origin/master` (or `--ref server-…`) to their account in the same order
as above; a release that raises the minimum server API (`MIN_SUPPORTED_SERVER_API`
in `packages/contracts/self-host.ts`) says so in its notes.

### Pi tool detail rollback floor (cloud-builder)

Once a deployment can write Pi detail references, **never roll back to a
build without their readers and erasure paths**. Revert the unrelated change
and redeploy with chunk and hot-record support, sealed R2 detail parts,
thread scrub, and conversation prefix cleanup intact. Older builds can lose
track of those parts during deletion; the prefix sweep can recover orphans
only while the conversation still has its owner and ID.

### Pi's pre-upgrade copies (cloud-builder)

pi-durable 1.5 migrates pi's tables in each conversation's Durable Object
the first time it opens them, and 1.1.0 can't read the result. The way back is a
copy of those tables as 1.1.0 left them (`pi110_*`, taken on the first open,
logged `pi_tables_kept_before_upgrade`); a rollback build calls
`restorePiTables` (`workers/cloud-builder/src/pi-table-snapshot.ts`) only
when `durable_schema.version` is 2, once. The copy doesn't count toward a
conversation's storage-pressure size.

To end the way back for good, once 1.5 has run clean:

```bash
cd workers/cloud-builder
echo drop | env -u CLOUDFLARE_API_TOKEN bunx wrangler secret put PI_UPGRADE_COPIES --env production
```

Each conversation then drops its copy the next time it opens
(`pi_tables_copy_dropped`) and none takes a new one. After that a 1.1.0 build
can't open an upgraded conversation, so never deploy one again.

### Pi 1.8's storage change (desktop and cloud)

pi-durable 1.8 moves pi's SQLite schema from 2 to 3 the first time it opens a
store (each desktop chat file under `~/.stella/agent/`, each cloud
conversation's Durable Object): task kinds, request IDs and document kinds and
keys become plain text instead of JSON literals. pi-durable 1.5–1.7 refuse a
schema 3 store, so **a build released before the Pi 1.8 bump cannot open a
store 1.8 has opened**: rolling back to one fails every chat on that computer
or conversation.

The way back is the inverse of that migration, not a copy
(`packages/agent/src/storage/pi-way-back.ts`, run by `openBunSqliteStorage`
and the cloud's `stepBackPiTables` before pi opens a store). It runs only in a
build whose pi-durable stops at schema 2 and keeps everything written since
the upgrade. So a rollback must be a build that has this code with the Pi pin
put back (revert the Pi 1.8 commit, not the way-back commit); cloud logs
`pi_tables_stepped_back`, desktop logs `[pi] … stepped back`. Ship the
way-back commit in a release before the Pi 1.8 bump and plain rollbacks to
that release work too.

### Pi 1.9's `pi.live` version (desktop and cloud)

pi-durable 1.9 stores each conversation's `pi.live` document at version 4 the
first time a turn writes it (a retry backoff also records `from`). pi-durable
1.8 throws on a newer document version, so **a build released before the Pi
1.9 bump fails every turn of a conversation that had a turn on 1.9**. The
SQLite schema stays at 3.

The way back is `piLiveWayBack` in `packages/agent/src/storage/pi-way-back.ts`
(run by `openBunSqliteStorage` and the cloud's `stepBackPiTables` before pi
opens a store): in a build whose `pi.live` stops at version 3 it labels the
version 4 revisions 3 again (the added field is never read by 3) and keeps
everything written since. As for 1.8: a rollback is a build with this code and
the Pi pin put back (revert the Pi 1.9 commit, not the way-back commit); cloud
logs `pi_tables_stepped_back`, desktop `[pi] … stepped back`. Ship the way-back
commit in a release before the Pi 1.9 bump and plain rollbacks to that release
work too.
### Sandbox image and code bundle (cloud-builder)

The sandbox image (`workers/cloud-builder/Dockerfile`) holds the OS, tools,
Bun, Claude Code, the office CLI and the third-party packages the executor
imports, and **no Stella source**. It changes only when the Dockerfile,
`sandbox-image.bun.lock` (refresh with `bun run image:lock:refresh` when the
executor's dependencies change), the office CLI or `sandbox-bin/` changes. A
container snapshot restores only onto the image it was taken from, so a deploy
that changes only Stella source keeps every owner's snapshot.

Stella's code (`packages/{contracts,runtime,executor-cloud,model-catalog}`)
ships as a content-addressed bundle instead. The Worker build packs it into
`.wrangler/sandbox-code/sandbox-code/<sha256>.tar.gz`, deploys it as a static
asset of the same Worker version (`ASSETS`, never served publicly), and
compiles the hash in. When an agent container starts, fresh or from a
snapshot, the Sandbox object runs the image's `stella-code-install <sha256>`,
which fetches the bundle over an intercepted host, refuses bytes with any
other hash, and installs it root-owned under `/run/stella-code/<sha256>`.
Every executor process starts through `/opt/stella/bin/stella-executor`. A
container runs the bundle it started with until it stops; a deploy reaches it
at its next start, so a turn in progress finishes on its old code.

What a deploy prints:

- `image:prepare`: `{"event":"sandbox_image_inputs","sha256":…}`. Same value
  as the last deploy means the same image.
- `[custom build] {…"sandboxCode":{"sha256":…}}`: the code bundle this version
  serves.
- Wrangler: `Image already exists remotely, skipping push` when the image is
  unchanged; `containers:check` then shows the same
  `Sandbox=…@sha256:<digest>` as the version before.

The digest is stable only while the build machine's Docker cache holds the
layers. A pruned cache or a different machine rebuilds them with new
timestamps and a new digest, and every snapshot resets once (containers start
from the image and the owner's dependency archive).

Claude Code runs from the image. Turns use the image's pinned copy
(`CLAUDE_CODE_VERSION` in `scripts/prepare-image.mjs`), so moving that pin is
what gives cloud tasks a newer Claude Code, and with it the models its
`opus` and `sonnet` names stand for: move it, run `bun run image:lock:refresh`
and deploy cloud-builder. That changes the image, so every snapshot resets
once. Only a container whose image copy is older than `IMAGE_CLI_FLOOR`
(`packages/executor-cloud/src/claude-cli.ts`) uses a native install under
`/opt/stella/claude-cli` instead: `stella-executor --warm` installs it at
container start, and a turn that finds none waits up to a minute for it. The
executor logs `claude_cli_refreshed`, `claude_cli_refresh_failed` or
`claude_cli_image_fallback` for that install.
Which code a container runs: the stored logs (`scripts/worker-logs.mjs`, below) show
`sandbox_container_started` with `source` (`snapshot` or `image`, plus
`snapshotSkipped: "image_changed"` when the image moved), `codeBundle` (the
bundle's sha256) and `codeSource` (`fetched`, or `cached` when a snapshot
carried a tarball that still hashes). A failed install logs
`sandbox_code_install_failed` and the container is stopped. Inside a
container, `readlink /run/stella-code/current` names the bundle.

### Container image metadata (cloud-builder)

A Worker **version** carries the `containers` image digest, and only a full
`wrangler deploy` of `wrangler.jsonc` publishes it. Any other upload — a
dashboard settings/variables save, a raw API script `PUT`, an account-wide
rewrite such as renaming the workers.dev subdomain — creates a version with
`source: api` and **no containers array**, and every sandbox start on it then
fails with `Image or container snapshot must be set for the new runtime`. That
is what happened to production on 2026-10-07: the 06:04 UTC API upload that
rewrote the four `*.workers.dev` vars replaced a good Wrangler deploy and left
prod unable to start sandboxes.

So **never change cloud-builder's vars, bindings or code outside
`wrangler deploy`.** Change `wrangler.jsonc` and deploy. `deploy:dev`,
`deploy:acceptance` and `deploy:production` now refuse to upload a config that
declares no containers or no `ASSETS` code bundle binding, and fail after the
deploy if the version receiving traffic lost either. To check a live
deployment at any time:

```bash
cd workers/cloud-builder
env -u CLOUDFLARE_API_TOKEN bun run containers:check             # dev
env -u CLOUDFLARE_API_TOKEN bun run containers:check:production  # prod
```

Restoring a deployment that lost them is a normal deploy of this config
(`bun run deploy:production`), which rebuilds and re-uploads the image.
`wrangler versions deploy <old-version>@100%` would also bring containers back,
but it restores that version's vars with them, so it is only for an emergency
where those vars are still correct.

#### When `--strict` refuses to deploy

Every prod deploy script passes `--strict`, which aborts when the live
deployment carries changes Wrangler did not make. An API upload is exactly
that, so after one — the 06:04 UTC rewrite above — `--strict` refuses forever,
non-interactively, with no way to accept: the very state it blocks is the one
a deploy has to replace. Overwriting is the point, and that is what the
warning it prints means (`last updated via the script API`).

So when it refuses, read the live deployment first and confirm the repo is
what should win, then deploy that once without `--strict`:

```bash
cd workers/<worker>
env -u CLOUDFLARE_API_TOKEN bunx wrangler deployments list --env production
env -u CLOUDFLARE_API_TOKEN bunx wrangler versions view <id> --env production
env -u CLOUDFLARE_API_TOKEN bunx wrangler deploy --env production
```

`versions view` prints every var, binding and secret name the live version
holds; compare it to the `env.production` block before overwriting, because a
deploy without `--keep-vars` deletes vars absent from the config (secrets are
never deleted). Keep the flag in the scripts: the next deploy is Wrangler's
own, so it stops objecting on its own. Do **not** drop the container checks
around it — they are separate commands and the real guard.

The check also found what `--strict` was right to worry about: the model
gateway's `env.production` bound `CONFIG_SNAPSHOT` with no `id`, so a deploy
could have provisioned a fresh namespace and orphaned the live one. A binding
with no id is a bug; read the deployed id and pin it rather than deploying
past it. Prod was repaired and pinned on 2026-10-08.


### Account delivery binding (cloud-builder prod)

Prod cloud-builder binds `ACCOUNT_DELIVERY` to the Worker
`delivery-2c6c90a1f7f85574` (entrypoint `AccountDelivery`). **Never delete or
rename that Worker**: Cloudflare refuses a deploy whose service binding names a
missing Worker, so every cloud-builder deploy and rollback would fail without it.
`POST /api/account/delivery` answers an empty 204 to everyone unless the
`ACCOUNT_DELIVERY_DIGESTS` secret (SHA-256 hex of trimmed lowercase emails)
lists the signed-in, verified account. Only a listed account's call reaches the
binding, and the route rebuilds the answer itself: exact fields, https origin,
1 MiB cap, 10 s limit, no upstream headers. Setting or deleting that secret
restarts cloud-builder, so it goes through the release line like a deploy.
Deleting the secret makes the route inert at once.
Apply D1 migration 0058 first. After the grace period, deletion waits for erasure (204) for listed or previously delivered accounts, even if routing has stopped.
Migration `0058_account_deliveries` adds the handover record and a trigger that refuses a new session while that account's deletion is in status 'deleting'. Way back: rolling cloud-builder back needs no schema change (the old code never reads the table, and the trigger only refuses sessions for accounts being deleted, which the old code removes in one step anyway). To remove it entirely: `DROP TRIGGER IF EXISTS account_deleting_no_session; DROP TABLE IF EXISTS account_deliveries; DELETE FROM d1_migrations WHERE name = '0058_account_deliveries.sql';`. An account handed over before the table existed has no record: add it once after the migration with `INSERT OR IGNORE INTO account_deliveries (user_id) SELECT id FROM user WHERE email = '<address>';` (from a file, not the command line).

Migration `0059_slack_revocations` adds the revocations still owed to Slack and GitHub after a workspace owner's account is deleted: the bot token (encrypted) or the GitHub installation id, never an account id. The hourly cron retries each one and drops it after 7 days at the latest. Apply it before the deploy; without the table an account deletion still completes, but the outside revocation is skipped (`slack_revocations_skipped`). Way back: older code never reads the table, so nothing empties it either: run `DELETE FROM slack_revocations;` after rolling back. To remove it entirely: `DROP TABLE IF EXISTS slack_revocations; DELETE FROM d1_migrations WHERE name = '0059_slack_revocations.sql';`.

Migration `0060_device_key_accounts` notes which accounts use a device, so a deleted account's device encryption keys go unless another account still uses them; keys made before noting began always stay. Apply it before the deploy; without it accounts are still deleted and their keys stay (`device_key_erase_skipped`). Way back: older code never reads the tables. After a rollback to a version without this and a later update, run `UPDATE device_key_notes SET started_at = unixepoch() * 1000;` once the update is live, so keys from the gap always stay.

### Test accounts' cloud Claude login (dev only)

`STELLA_TEST_CLAUDE_OAUTH_TOKEN` on `stella-v2-cloud-builder-dev` is a
`claude setup-token` token (one year, `user:inference`). On a deployment with
`STELLA_TEST_ACCOUNTS=1`, every `@test.stella.local` owner's cloud lists the
Claude account `claude@test.stella.local`, and its Claude turns run on this
token, written into the root-only account directory in the container
(`workers/cloud-builder/src/test-claude.ts`). Never set it on prod (prod has
no `STELLA_TEST_ACCOUNTS`, so it would do nothing there anyway) or in any
committed config. Previews have no containers, so they need no copy.

To rotate it: the user runs `claude setup-token` on their own computer and
the agent collects the token with `request_secure_input` (sensitive), then
`use_secure_value` into
`cd workers/cloud-builder && printf %s '{{secret}}' | env -u CLOUDFLARE_API_TOKEN bunx wrangler secret put STELLA_TEST_CLAUDE_OAUTH_TOKEN --env=""`,
and `env -u CLOUDFLARE_API_TOKEN bun run containers:check` after, since a
secret change makes a new Worker version. The next Claude turn of each test
owner writes the new token.

### Reading Worker logs

Never `wrangler tail` prod: attaching a tail to cloud-builder resets every one of its Durable
Objects ("code was updated"), so running tasks lose their sessions. On dev it does the same to dev's.

`wrangler tail` also samples, needs a live shell, and doesn't show Durable Object
logs (the owner store, BuildSession), and Wrangler's OAuth login has no scope
for stored logs. Query the stored ones instead:
`node scripts/worker-logs.mjs --worker stella-v2-cloud-builder-dev --minutes 30 --search <event or text>`
(`--json` for raw events; works for any Worker, Previews' logs included). It
reads an API token with only Account › Workers Observability › Read from
`CLOUDFLARE_OBSERVABILITY_TOKEN` or `~/.config/stella-dev/cloudflare-observability-token`
(omarchy has one, `stella-agents-worker-logs-read`, made 2026-10-12). On another
computer, create one in the dashboard (Profile › API Tokens › Create Token,
custom, that single permission on Stella's account) and save it to that file
with mode 600; never paste it into chat.

cloud-builder runs with `invocation_logs: false`: invocation logs store request
headers verbatim, and `Sec-WebSocket-Protocol` carries socket tickets (and, from
clients that predate tickets, the JWT). Console logs, errors and traces still
arrive. Every Stella Worker sets `redact_query_string: true`; it is a
script-level setting, so `PATCH .../workers/scripts/<name>/script-settings`
changes it without a new version.

cloud-builder and canvas-share set `observability.redact_query_string`, so
stored logs and traces keep paths but never query strings (magic-link
`?token=`, OAuth `?code=`/`?state=`, `?ott=`). Search by path or by the
`event` names the code logs.

`conversation_spill_failed` means R2 refused a message over 1 MB, such as a picture.
A computer's turn is sent again after that. From the seventh try it is saved with a
note in place of the picture, so if R2 refuses for about a minute, the cloud chat
never gets the picture. The computer keeps the whole turn.

### Production admin API (Cloudflare Access)

In production, every `/api/admin/*` route needs a Cloudflare Access JWT
(`Cf-Access-Jwt-Assertion`) as well as the `STELLA_ADMIN_API_SECRET` bearer.
`auth.stella.sh/api/admin` sits behind the Access application (MFA for people,
a service token for automation). The prod workers.dev host isn't behind
Access, so it refuses admin calls with 403. The Worker checks the JWT against
`ADMIN_ACCESS_TEAM_DOMAIN` and `ADMIN_ACCESS_AUD` in `env.production` of
`workers/cloud-builder/wrangler.jsonc`. If either is unset, prod admin
answers 503. Dev and Previews are bearer-only.

Scripts send the service token from `STELLA_CF_ACCESS_CLIENT_ID` and
`STELLA_CF_ACCESS_CLIENT_SECRET` when they are set. On the owner's Mac they are in the
keychain (services `stella-prod-cf-access-client-id` and
`stella-prod-cf-access-client-secret`, and the prod admin bearer under
`stella-prod-admin-api-secret`):

```bash
export STELLA_CF_ACCESS_CLIENT_ID="$(security find-generic-password -s stella-prod-cf-access-client-id -w)"
export STELLA_CF_ACCESS_CLIENT_SECRET="$(security find-generic-password -s stella-prod-cf-access-client-secret -w)"
export STELLA_ADMIN_API_SECRET="$(security find-generic-password -s stella-prod-admin-api-secret -w)"
curl -s -H "CF-Access-Client-Id: $STELLA_CF_ACCESS_CLIENT_ID" -H "CF-Access-Client-Secret: $STELLA_CF_ACCESS_CLIENT_SECRET" \
  -H "Authorization: Bearer $STELLA_ADMIN_API_SECRET" "https://auth.stella.sh/api/admin/owners/top?limit=5"
```

Call prod admin only through `auth.stella.sh`, never the workers.dev host.

`POST /api/admin/owners/account-failover` with `{ownerId, on, note}` lets one account's cloud work on Claude or ChatGPT move
to another login it has connected when one hits its plan limit. It is off for every account and no user setting shows or changes it.
Keep it to the owner's own account. `owners/lookup` shows it as `accountFailover`, with the number of cloud Claude logins.

### Reading costs

Every paid attempt (model call, media job, container time, search, …) writes a
row to its owner's cost ledger: what Stella paid (`provider_cost`), what the
owner's budget was charged (`charged`), and how much of that charge their
prepaid usage credit paid (`from_credit`, the part past the plan's included
allowance). `provider_cost` and `charged` differ for subsidies, absorbed
failures and fixed infrastructure. Money is micro-cents (1 USD = 100,000,000);
the reports add `…Usd` fields. Days are UTC `YYYY-MM-DD`, inclusive; both
default to the last 30 days. Prod needs the Access headers above.

One owner, live from their Durable Object (raw rows newest first, paged with
`cursor` = the previous `nextCursor`; rollups by category/provider/sku/basis/plan;
plan, price, budget and credit purchased):

```bash
curl -s -H "Authorization: Bearer $STELLA_ADMIN_API_SECRET" \
  "$BACKEND/api/admin/owners/costs?ownerId=<id>&from=2026-10-01&to=2026-10-31&limit=100"
```

Across owners, from D1 `owner_cost_daily` (migration 0023; `from_credit` from
0029) and `owner_billing_state` (0029: plan, usage mode and lifetime credit per
owner). Each owner DO copies its changed daily rollups and its billing state
there about an hour after its first new cost or credit purchase, so it lags by
up to an hour; `POST /api/admin/owners/costs/export` with
`{"ownerId":"<id>"}` copies one owner now. `groupBy` is `plan` (default),
`category` or `owner`; `plan=` filters, `limit=` caps the owner list:

```bash
curl -s -H "Authorization: Bearer $STELLA_ADMIN_API_SECRET" \
  "$BACKEND/api/admin/costs?from=2026-10-01&to=2026-10-31&groupBy=plan"
```

- `basis` is `actual` when the provider reported the cost itself (a model
  response carrying its price) and `estimated` when Stella computed it from
  token prices or a tariff (container, browser and hosting time, TTS
  characters, the fixed infra line). `estimatedShare` is the estimated
  fraction of variable cost.
- `tariff_version` is `TARIFF_VERSION` in `packages/contracts/billing-tariffs.ts`
  at the time of the attempt; rows priced under different rates stay apart, so
  a rate change never rewrites history.
- `infra_fixed` is one line per owner per active day (always-on Durable
  Object, D1, logs), never charged. Reports keep it out of variable cost and
  show it as `fixedInfraCostUsd`.
- Revenue in `/api/admin/costs` is an estimate: each owner with cost rows in
  the range pays their plan's monthly price prorated to the range, split by
  active days per plan, plus the credit-funded spend in the range
  (`creditRevenueUsd`), scaled by the share of that owner's credit that was
  bought rather than granted by an admin. Owners without any cost row aren't
  counted, and Stripe fees, taxes and refunds aren't in it.
  `creditFundedUsd` is all spend paid from credit, granted or bought; a Free
  plan group with a large `creditFundedUsd` is credit buyers, not leaks past
  the Free allowance. `lifetimeCredit` (totals and `groupBy=owner`) splits
  bought, admin-granted, consumed and remaining credit; owners also carry
  `usageMode`.
  `marginAllInUsd` = revenue − variable cost − fixed infra;
  `perOwnerAllInCost` gives p50/p95/max per owner.
- The owner ledger keeps raw rows 120 days; daily rollups and D1 rows stay.
  Deleting an account deletes its D1 rows.

### Rotating server secrets

Policy: rotate yearly, and immediately on suspected compromise. Generate with
a CSPRNG and pipe it straight in, never echoing it:
`openssl rand -base64 48 | tr -d '\n' | env -u CLOUDFLARE_API_TOKEN bunx wrangler secret put NAME --env production`,
then `bun run containers:check:production`. `STELLA_ADMIN_API_SECRET`,
`OAUTH_STATE_SECRET` and `MEDIA_SIGNING_SECRET` can be rotated at any time
(store a new admin secret in the keychain first).
Last rotation: 2026-10-13 (admin, OAuth state, media signing).

`BETTER_AUTH_SECRET`, `BUILDER_SERVICE_SECRET` and `OWNER_SECRETS_KEK` protect
stored data, and Cloudflare secrets are write-only, so they rotate forward
into a second name (`src/secret-rotation.ts`). When `NAME_V2` is set it signs
and encrypts everything new; `NAME` stays as the previous key and is only
used to verify and decrypt. With `NAME_V2` unset nothing changes.

| Secret | With `_V2` set | Still needs the old name |
|---|---|---|
| `BETTER_AUTH_SECRET` | Sessions, JWKS (`$ba$2$` envelope), sign-in handoffs and Slack tokens (`v2.`) use `_V2`. `/api/auth/*` re-signs a session bearer or cookie signed with the old key before Better Auth sees it, and answers with the re-signed token in `set-auth-token`, which desktop, mobile and the website store. A session also re-signs on its daily refresh. | Bare-hex `jwks` rows and `v1.` Slack rows until the admin re-encrypt runs; session tokens not yet re-signed (any session idle 7 days has expired). |
| `BUILDER_SERVICE_SECRET` | Service bearer, socket tickets, world capabilities, Slack signed tokens and repo capabilities are signed with `_V2` and verified against either. Native-state integrity: the Worker and the container accept a checkpoint sealed under either key and seal the next one under `_V2`. | Capabilities issued before (12 h at most, the Slack repo capability), operator scripts that send the old bearer, native state that has not run a turn since. |
| `OWNER_SECRETS_KEK` | Provider and engine credentials are written as `v2.` under `_V2`, and a `v1.` row is re-encrypted the next time it is used. A conversation's or thread's journal DEK is re-wrapped (`kek2.`) when that object next starts. | Every credential and journal not touched since. There is no sweep across owners, so keep the old KEK until one exists. |

To rehearse on a Preview, `env -u CLOUDFLARE_API_TOKEN bun run preview -- rotation-secrets --name <name>`
sets random `_V2` values on that Preview only; run `up` again afterwards.

Steps (production, from `workers/cloud-builder`):

1. Deploy the code: `env -u CLOUDFLARE_API_TOKEN bun run deploy:production`,
   then `bun run containers:check:production`. Wait at least 25 minutes
   (turn timeout plus sandbox idle timeout) so no container from the previous
   image is still running: only the new image accepts native state sealed
   under the previous key.
2. Set the new values. The KEK must be exactly 32 bytes; the other two take
   48:
   ```bash
   openssl rand -base64 48 | tr -d '\n' | env -u CLOUDFLARE_API_TOKEN bunx wrangler secret put BETTER_AUTH_SECRET_V2 --env production
   openssl rand -base64 48 | tr -d '\n' | env -u CLOUDFLARE_API_TOKEN bunx wrangler secret put BUILDER_SERVICE_SECRET_V2 --env production
   openssl rand -base64 32 | tr -d '\n' | env -u CLOUDFLARE_API_TOKEN bunx wrangler secret put OWNER_SECRETS_KEK_V2 --env production
   ```
   Set them one at a time if you want to check each on its own.
3. Check: `bun run containers:check:production`; `curl -s https://auth.stella.sh/readyz`
   answers `ok: true` with nothing in `invalid` (a KEK that is not 32 bytes
   shows up there); an existing desktop or mobile session stays signed in
   and its next `/api/auth/*` response carries `set-auth-token`;
   `/api/auth/token` mints a JWT; a chat turn and an agent turn on an
   existing thread both finish; a saved provider key still works. Then
   re-encrypt what is in D1 (Access service token and admin bearer as in
   "Production admin API"):
   ```bash
   curl -s -X POST -H "CF-Access-Client-Id: $STELLA_CF_ACCESS_CLIENT_ID" -H "CF-Access-Client-Secret: $STELLA_CF_ACCESS_CLIENT_SECRET" \
     -H "Authorization: Bearer $STELLA_ADMIN_API_SECRET" https://auth.stella.sh/api/admin/secret-rotation/reencrypt
   curl -s -H "CF-Access-Client-Id: $STELLA_CF_ACCESS_CLIENT_ID" -H "CF-Access-Client-Secret: $STELLA_CF_ACCESS_CLIENT_SECRET" \
     -H "Authorization: Bearer $STELLA_ADMIN_API_SECRET" https://auth.stella.sh/api/admin/secret-rotation/status
   ```
   `status` lists how many `jwks` and Slack rows are still under the old
   key; every `legacy` should be 0.
4. Delete the old name only when nothing needs it:
   - `BUILDER_SERVICE_SECRET`: after 24 hours (the longest capability is 12
     hours) and once every operator script uses the new bearer. Retired on
     production 2026-10-14: wherever `_V2` is set it is the only key accepted
     (`builderServiceSecrets`), and production requires `_V2`. Dev and bn118
     never rotated and still use the old name.
   - `BETTER_AUTH_SECRET`: 8 days after step 2, with `status` showing no
     legacy rows. A session nobody used in that time has expired anyway.
   - `OWNER_SECRETS_KEK`: not yet. Rows and journals nobody has opened stay
     under it, and deleting it makes them unreadable.

   Both `BUILDER_SERVICE_SECRET` and `BETTER_AUTH_SECRET` are in
   `secrets.required` of `wrangler.jsonc`: first change those entries to the
   `_V2` names, run `bun run types:generate` and fix what the types flag,
   deploy, and only then run
   `env -u CLOUDFLARE_API_TOKEN bunx wrangler secret delete NAME --env production`.
   The next rotation after that writes a fresh value into the old name with
   the roles swapped, which is a code change in `src/secret-rotation.ts`.

### Hybrid (post-quantum) signed tokens

The two kinds of token Stella signs with a private key are hybrid: P-256 and
ML-DSA-44 (`packages/contracts/hybrid-jws.ts`, built on `pq-hybrid.ts`). A token
is accepted only when both halves verify, and neither half verifies as an ES256
or RS256 signature. Header `alg` is `ES256+ML-DSA-44`; a token is about 3.7–4 KB
(it travels in `Authorization`, cap 8 KB at cloud-builder and 16 KB at the
gateway, and in `Sec-WebSocket-Protocol` for older clients' sockets).

| Token | Signer secret / var (cloud-builder) | Where verifiers get the public key |
|---|---|---|
| Gateway capability | `CAPABILITY_HYBRID_SIGNING_KEY` / `CAPABILITY_HYBRID_SIGNING_KID` | model-gateway `CAPABILITY_JWKS` (an `AKP` entry) |
| Session JWT | `SESSION_JWT_HYBRID_KEY` / `SESSION_JWT_HYBRID_KID`, `SESSION_JWT_HYBRID_ROLLOUT` | `/api/auth/jwks` and the `AuthKeys` binding (an `AKP` entry beside Better Auth's RS256 keys) |

Keys come from `bun scripts/generate-capability-keys.mjs capability <kid>` and
`bun scripts/generate-capability-keys.mjs session <kid>`. Kids: `builder-pq-1` /
`session-pq-1` (dev), `builder-prod-pq-1` / `session-prod-pq-1` (prod),
`builder-bn118-pq-1` (bn118), `builder-preview-pq-1` (Previews' base config;
session keys only per Preview). Keep each secret's value in the keychain like the
other signing keys.

The ratchet is configuration, per issuer. A capability `AKP` entry without
`"staged": true` makes the gateway refuse every ES256 capability from that issuer
(`capability_invalid`). The session key is served `staged` while
`SESSION_JWT_HYBRID_ROLLOUT` is `publish` or `sign`; with the var removed it is
served unstaged, and from then on cloud-builder, the gateway and telemetry refuse
that issuer's RS256 JWTs (`classical_refused`). A gateway or telemetry isolate
that has seen an unstaged hybrid session key keeps refusing RS256 from that issuer
even if a later JWKS lacks it.

Rollout, per environment (dev first, prod after a day of dev turns):

1. Deploy model-gateway and telemetry with this code (they accept both formats;
   nothing changes yet).
2. Put the two secrets on cloud-builder. They stay unused until their kids are set.
3. Add the capability key's public entry with `"staged": true` to the gateway's
   `CAPABILITY_JWKS`; deploy the gateway. Cloudflare refuses a text var over
   5 KiB and one ML-DSA-44 entry is about 2 kB, so further entries go in
   `CAPABILITY_JWKS_<NAME>` vars: the gateway merges `CAPABILITY_JWKS` with
   every `CAPABILITY_JWKS_*` var, refuses every capability if any part is
   malformed or a kid appears twice, and `check-deploy-config` refuses a part
   over 5120 bytes. Dev's gateway trusts three signers under the one issuer
   (dev in `CAPABILITY_JWKS`, bn118 in `CAPABILITY_JWKS_BN118`, the Preview
   base config in `CAPABILITY_JWKS_PREVIEW`): each gets its own hybrid key and
   staged entry, and dev's step 6 waits until all three sign
   hybrid (`check-deploy-config` refuses an unstaged entry while one of them
   still signs ES256).
4. Deploy cloud-builder with `SESSION_JWT_HYBRID_KID` and
   `SESSION_JWT_HYBRID_ROLLOUT: "publish"` (the key is served; JWTs stay RS256).
   Wait 10 minutes (verifiers' JWKS cache).
5. Deploy cloud-builder with `CAPABILITY_HYBRID_SIGNING_KID` and
   `SESSION_JWT_HYBRID_ROLLOUT: "sign"`. New capabilities and JWTs are hybrid; old
   ones still verify. Check: `/api/auth/token` returns a JWT whose header says
   `ES256+ML-DSA-44`, and a desktop chat turn and a cloud turn finish.
6. After at least 2 hours (the longest classical token, the session capability, lives 1 hour),
   remove `"staged"` from the gateway entry and deploy the gateway; remove
   `SESSION_JWT_HYBRID_ROLLOUT` and deploy cloud-builder. That is the ratchet.
   Backing out of it keeps the signers on hybrid: re-stage the gateway entry and
   set `SESSION_JWT_HYBRID_ROLLOUT: "sign"`, then redeploy model-gateway and
   telemetry so no warm isolate still remembers the enforced issuer, and only
   then unset the hybrid kids.
7. The classical `CAPABILITY_SIGNING_KEY` stays set: it also salts the watch
   workers' names. Its ES256 public entry can leave `CAPABILITY_JWKS` after step 6.
### App release signing (post-quantum)

Every published app version carries the publisher's `ed25519+mldsa65`
signature (`packages/contracts/app-release.ts`, which documents the bytes):

- An app-source commit gets a note on `refs/notes/stella-release`, pushed
  before its branch or staged ref moves. The note holds one envelope per
  upstream branch.
- Every bundle entry gets a receipt when its archive is uploaded.
- Every app-bundle manifest carries a `release` field that binds the commit,
  its tree, the note's issuedAt, each archive's sha256 and engine, and the
  history pack's sha256.

Desktops check the note of the exact upstream version a change brings before
they prepare, take or apply it. Launchers check manifests and notes.

Keys are pinned per namespace: desktops through `packages/contracts/app-release-keys.ts`
(`{ keyId, publicKey, namespace: "stella-app-prod" }`), launchers through the
build-time `STELLA_APP_RELEASE_PUBLIC_KEY`. The environment variable of the
same name adds a key only in checkouts, test copies and unpublished
launchers. A statement is accepted only for the namespace in the install's
`stella-upstream` remote (`…/<namespace>/upstream.git`).

Without a pinned key nothing is checked. With one, an install accepts
unsigned versions until it applies its first signed one. After that,
`<launcher root>/app-release-state` (shared by the launcher and the app)
records the key and a floor per namespace and branch, and
`app-release-floors` keeps the same floors where launchers and desktops
from before it can't overwrite them. From then on the install refuses any
version without a valid signature, any statement older than the floor, and
every version once no key is pinned. Reinstall and repair keep both files.
The write protocol (an OS lock, durable writes, the re-read around the
rename) is documented in `packages/contracts/app-release.ts`.

The secret is `STELLA_APP_RELEASE_SIGNING_KEY` (`<keyId>:<base64 64-byte secret>`),
or a file passed with `--release-key <file>`.

- **Production:** `publish-app-source.mjs`, `publish-app-bundle.mjs upload`
  and `assemble` refuse to publish to `stella-app-prod` without it.
  Production `assemble` signs only when the commit already carries a
  publish-app-source note naming an approved source, and every entry carries
  a receipt matching the bytes it downloads.
- **Other namespaces:** they sign when given a key and print a one-line
  notice when not.
- **Key scope:** a key pinned for a namespace never signs another one.
- **The bundle workflow:** its publish job runs in the `Production`
  environment for `stella-app-prod` and in `Preview` otherwise. Each
  environment has its own `STELLA_APP_RELEASE_SIGNING_KEY`, and build runners
  never get one.

Make each key once with
`bun scripts/app-release.ts keygen --key-id app-prod-<yyyy-mm> --out <file>` (and
`app-dev-<yyyy-mm>` for dev). It writes the secret mode 0600 and prints the
public key line. Keep the secrets in the keychain beside the other signing
keys. Rollout:

1. Set the `Production` environment secret `STELLA_APP_RELEASE_SIGNING_KEY`
   (and dev's in `Preview`). Add the public key to `app-release-keys.ts` with
   `namespace: "stella-app-prod"`. Set the GitHub variable
   `STELLA_APP_RELEASE_PUBLIC_KEY` that launcher builds pin.
2. Ship the next release from a checkout that has that key in
   `app-release-keys.ts`, signed. Desktops on older code take it as before.
   Once they run it, they verify the next signed version and engage the
   ratchet when they apply it.
3. Publish launchers built with the key.
4. From then on, every prod publish and assemble is signed (they refuse
   otherwise). Hotfixes too: publish them with scripts from this change on,
   never from an older release branch, because desktops that have engaged
   the ratchet refuse an unsigned version.

Check a note: `git notes --ref refs/notes/stella-release show <commit> | bun scripts/app-release.ts note-verify --branch rune --key <keyId:base64>`.
Check a manifest: `jq -c .release app-bundle-rune.json | bun scripts/app-release.ts verify stella-app-bundle --key …`.
### Prompts

Edit `packages/runtime/extensions/stella-runtime/{agent-metadata,prompts}/*.md`,
run `bun run prompts:sync-defaults`, commit. Deploying cloud-builder publishes
them to cloud turns and to desktops, which fetch `/api/stella/prompts/v4`; no
app-source publish is needed. Check: `curl -s <backend>/api/stella/prompts/v4`
revision equals `bun run prompts:check-defaults`.

## Desktop

The desktop app is a git checkout of the app-source `upstream` repo, run from
source by the native launchers (no electron-builder, no electron-updater, no
CI-built app). A publish shows as the Update pill and in the Updates sidebar.
Installs apply it by themselves once it is prepared and builds, unless the
user turned off Automatic updates (the Update pill's arrow menu or the
Updates tab; `autoUpdate` in `.git/stella-update-intent.json`, on by
default). A version that only changes the interface in place goes in after
1.5 s without input, focused or not; one that relaunches, restarts the
runtime or reloads the window goes in only while no Stella window is focused
(another app in front, minimized or hidden) or after 5 minutes with no input
anywhere, and the relaunched window comes back where it was (behind,
minimized or hidden) without taking focus. Neither
goes in during a reply or a recording. A version that clashes with the user's
changes starts the same merge as Update (rerere, the model, then a merge
task with the build check) and applies on the same rule when it succeeds.
A finished personal draft that fast-forwards goes in by itself on the same
rule once its task stops (never an undo draft). Each version is tried
automatically once (`autoTried`); after a failed install or merge only Update
applies it. After an update the bell shows
"Stella updated" with the newest release note and More, which opens What's
new.

**Release notes, every user-facing release:** add the entry before you
publish anything. `packages/contracts/stella-releases.ts` is the one changelog:
stella.sh's What's New page (`/learn-more/whats-new`, its `.md` copy and the
Learn More teaser) and the desktop's post-update bell line and What's new
window all read it. Put a new entry at the top (or add a line to today's
entry): `date` (ISO, `from` for a range), `title`, `summary` (one plain line,
the bell shows it truncated), `highlights` and `more` (`{ text, product:
"Mobile" }` for phone-only notes), and `release` (the `--release <n>` number
it ships as). Its `at` (publish time) is only known once it's live: the
backend records the moment each release number's commit becomes a tip and
What's New in the app and on stella.sh fill a missing `at` from that, so the
next release only needs to write the recorded time in (`GET
/api/app-source/releases`). Plain words a user would say: no internal
names, commit hashes, branch names or people's names. The desktop shows it
after the app-source publish; stella.sh after the website deploy.

**Write for someone using Stella.** Keep only changes they can see or care
about. Give each change one plain sentence saying what they can do now or
what got better. Combine related changes, skip days with nothing to say,
and keep every translation in step. Don't make a claim stronger than the
shipped change. Leave out implementation details, infrastructure, storage
and release work, rare errors, file names, tools, model providers and
internal numbers. Check the bell, the app history and the website's HTML
and Markdown against the same list.

### Desktop release train (production, including hotfixes)

**Six rules for every release:**

1. **Engine updates and Rune catch-ups land on their own day, never inside a
   release.** A release ships the engine master already carries, built and
   checked before the freeze, and only on an explicit engine go. An engine
   fault found during a release goes to the next engine day.
2. **Freeze first.** Pick the input commit before checking anything. Late work
   rides the next, smaller release; nothing waits for it.
3. **Servers ship when they're ready,** each on its own go, not saved up for a
   desktop release. The desktop waits only for a server it can't run without.
4. **Only a fault the live release doesn't have blocks.** Reproduce a finding on
   the live release first; if it's there too, list it for later and go on.
5. **Every push to master runs the whole check,** lint and the website build
   included: `swarm-push` runs it before the push, CI after it. Freeze only a
   commit that is green in both.
6. **Never wait for GitHub's Apple silicon machines.** Launcher, native helper
   and engine builds use its Intel Macs. If a Mac job gets no machine in 10
   minutes, cancel the run and build that part on our own Mac with the
   workflow's own steps, so there is one publisher.

**App by default.** A Rune catch-up, a green engine build or a pin on master is
not permission to ship a new engine. Only an explicit engine go changes the
engine; that track requires a real idle chat on all three operating systems.
The release task owns the only production line. A normal release does not wait
for other master pushes, unrelated CI, feature rechecks or a blanket rehearsal.

**Before go** make the cut and warm its dependencies while the release is
being prepared. Queue `bun run deps full` on the shared build lane **before**
waiting for the final go; another Rune build can occupy it for many minutes.
Reuse that checkout through promotion. Keep notes, holds, machine availability and the signed
previous source/engine ready. Finish notes together on the cut; reconcile the
master notes and actual `at` time in one push off the critical path. Use one
immutable reviewed input, never track a moving master during a release. Late
additions go on the next line unless they block this one. Keep the source SHA
(`BASE` in the live upstream commit's `Stella-Source` trailer, *not* a later
notes stamp), upstream SHA `TIP`, signed catalog, launcher and worker versions
for recovery. Resolve a branch/catalog mismatch or a rollback first.

```sh
# Full repository; CUT and PROOF are new absolute paths outside the checkout.
# INPUT is the frozen master SHA. For point releases use --from-line on a
# previously held release line, then cherry-pick only the approved fixes.
node scripts/desktop-release.mjs cut --base "$BASE" --ref "$INPUT" --dir "$CUT"
cd "$CUT"
# Apply remaining holds / notes; commit. Push this exact commit once to
# release-only/stella-<label>. No worktree of an installed Stella.
bun run deps full
node scripts/desktop-release.mjs plan --base "$BASE" --incoming "$INPUT"
export STELLA_PUBLISH_BUN=/absolute/path/to/the/pinned/bun
node scripts/desktop-release.mjs prepare --base "$BASE" --incoming "$INPUT" --dir "$PROOF"
```

`cut` replays the net Meetings and Catalog wave 2 holds and restores the
shipped engine **source, p2p and asset pin** without undoing other launcher
changes. It keeps the input's `session.ts` (test harness) and regenerates the cloud
prompt defaults from the held prompts; never keep the input's copy of those, the
gate rejects it. Resolve any conflicts on that private line; recheck all current holds,
including release-specific exclusions and notes for unshipped features. A
missing hold, stale source or wrong engine stops the release. For a release
**explicitly authorized to change engines**, pass `--engine-go` to cut, plan
and prepare; sign/publish and pin the exact engine on the release line before
preparing. Do not substitute a newer master engine. Never land a release-only
engine freeze on master; automatic catch-up continues there.

`plan` compares the two actual trees (not their common ancestor). Review the
changed files as well as the rules: flag dynamic ABI calls, semantic changes,
irreversible writes and old-client contracts a filename cannot prove. The
unstripped INPUT matters: a new native capability in it can strand an app on
the old engine. Hold such changes or prove the fallback on that shipped binary;
`prepare` records findings in `review.json` and needs `engine-review.json`
with exact `base`, `source`, `incoming` and a `proof` map from each flagged
file to evidence. Never resolve a compatibility finding by upgrading the engine
without authorization. Use the same repeated `--risk KIND:OS` additions for
plan and prepare (OS = `win`, `darwin`, `linux`, `all`); detected risks cannot
be subtracted. Prepare runs the local cut checks, the pinned clean-environment
personal web build and, for update/installer work, the slot check concurrently.

| Change capable of stopping launch/update | Required, only on affected OSes |
| --- | --- |
| In-app UI, copy, skill or chat behavior only | No OS rehearsal; fix forward |
| `startup`: pre-window code, native dependencies | Signed first boot and previous-install update (`startup`) |
| `updater`, `installer`, `launcher` | Full `fresh` instead, including personal edits; supply the actual candidate launcher when it changed |
| `storage`: irreversible saved data | Boot/update and `old-reader` once on the relevant store; prove recovery before irreversible writes |
| `compat`: backend contract relied on by older apps | Boot/update and exercise the previous client against a candidate Preview before deploying; record `compat.json` (`base`, `source`, `verdict: "pass"`, `evidence`) |
| Explicit engine change | Add `--idle-chat` on Windows, Mac and Linux. The same engine must stay alive and responsive in a real chat for 65 seconds; a recovered panic also fails. |

**At go** approve and stage only the prepared source. Use the normal release
signing key on the coordinator; never send it to a helper. One `PROOF` folder
per cut. See [release dispatch](scripts/release-verify/README.md#parallel-release-task)
for the two parallel waves. Immediately start native builds, the history pack,
missing-target builds and backend/website **preparation** together. No CI for
a machine that can build locally. Sign/upload each native result on arrival.
There is one catalog writer. Only if the plan has OS gates, assemble the staged
catalog without promotion as soon as the gate platforms are signed; dispatch
all those gates together, not after the slowest other architecture or after one
OS passes. Save summaries as `PROOF/{win,linux,darwin}.json` as applicable.

```sh
node scripts/approve-release.mjs --branch rune --release "$N" --label "$LABEL" --ref "$SOURCE"
node scripts/publish-app-source.mjs --namespace stella-app-prod --branch rune --release "$N" --ref "$SOURCE" --approval "$LABEL" --stage --proof-dir "$PROOF"
# U = exact staged upstream SHA printed above. Start the build wave now.
# Gate wave only: assemble --commit "$U" (no --promote), then dispatch.
node scripts/desktop-release.mjs check --base "$BASE" --ref "$SOURCE" --commit "$U" --tip "$TIP" --dir "$PROOF"
# After successful check: changed backends from this line and their smokes.
# Promote only after all six signed archives, gates, and required backends.
node scripts/publish-app-bundle.mjs assemble --namespace stella-app-prod --branch rune --commit "$U" --promote --proof-dir "$PROOF"
```

Promotion repeats the risk decision against the actual previous tip and
approved source. A failure, missing/unsigned/wrong-platform, old or skipped
proof blocks promotion. It saves the prior signed manifest to `rollback-<TIP>.json`
before moving the leased branch. Check live branch, six-target manifest and
release notice; restore service via the approved previous line and matching
worker versions if needed. Do not just downgrade a signed manifest: updated
clients enforce a generation floor. Stage a new signed forward recovery of the
known-good content, with storage step-back/old-reader protections as applicable.

No-write timing run: `node scripts/desktop-release.mjs dry-run --base "$BASE"
--ref "$SOURCE" --incoming "$INPUT" --mirror "$BARE_SNAPSHOT" --tip "$TIP"
--release "$N" --dir "$NEW_DIR"`. This runs the real source publisher, pack,
host-platform bundle and signed local promotion for an in-app change, using a
throwaway key and a private file remote. It does **not** measure production
uploads, other architectures, CI or backend deployment.

### Desktop publication details
1. **App source** (any desktop/runtime change):
   `env -u CLOUDFLARE_API_TOKEN bun run app-source:publish -- --namespace stella-app-dev`
   (and `stella-app-prod` for prod, with `--release <n>`: the release number
   goes into the published commit as `Stella-Release: <n>`, which is how
   install counts name a release). It publishes `HEAD` by default
   (`--ref` to choose). An unchanged tree publishes nothing.
   It re-saves the install tree's `bun.lock` with the Bun installs run (the version
   in `packages/desktop/launcher.json`), from `STELLA_PUBLISH_BUN` or PATH; production
   refuses another Bun, because older ones write the lock differently and every install
   would take that as a dependency change.
   **Production releases are staged** (`--stage`), so the version, its
   bundles and the release notice go live together and a first install
   never opens the previous version (or clones) while bundles build:
   use the exact staged command and proof folder above.
   `--stage` pushes the commit to `refs/stella/staged/<branch>` on top of the
   branch's tip (no backend, launcher or desktop reads that ref) and sends no
   notice. `assemble --promote` refuses until the staged commit has every
   platform the live manifest offers, then fast-forwards the branch to it
   (a lease on the tip it was staged on: a branch that moved meanwhile
   refuses, stage again), moves the manifest a second later and sends the
   release notice. Rerunning it after a failure finishes the same steps
   (`--commit <sha>` once the staged ref is gone). Unstaged publication is for dev only.
   **Production needs an approval** (`scripts/lib/release-approval.mjs`):
   `stella-app-prod` publishes only a source commit approved with
   `node scripts/approve-release.mjs --release <n> --ref <commit> [--label <label>] [--branch rune|main]`,
   run by the release task once the release is reviewed and has its go. It
   pushes an annotated tag `release-approval/<label>` (label defaults to the
   release number; a hotfix takes its own, e.g. `61f2`) for that exact
   commit, recording its tree, its stella-engine pin and its upstream branch;
   the commit must already be on an origin branch, and an existing approval
   is never moved. The publisher finds the approval naming the commit
   (`--approval <label>` picks one) and refuses on any mismatch: another
   commit or tree, another engine pin, another branch, another `--release`
   (which defaults to the approved one). Pushing to `master` is not
   approval: master holds work that isn't released.
   **Engine pin:** both publication paths refuse a source whose
   `launcher.json` `stellaEngine.version` isn't its own engine key
   (`node scripts/engine-version.mjs <commit>`: one git tree of
   `packages/desktop-rune/engine` and the `../p2p` crate it links, the name
   `publish-rune-engine.yml` gives the build, so a p2p change is a new
   engine), or whose pin lacks a
   platform, a matching URL or a sha256; `approve-release.mjs` also checks
   the pin against the published build's `manifest.json`. In production this
   is fatal; dev and `--out` only warn. A normal cut fixes a mismatch by
   restoring the shipped engine source and pin. Only with an explicit engine
   go, publish the new key and pin it (`scripts/pin-rune-engine.mjs`), never
   approve around it. **Engine builds are reused by key:**
   "Build Rune Engine" (every push; pushes to `master` build the darwin
   engines too) and "Publish Rune Engine" keep each build as the Actions
   artifact `stella-engine-<platform>-dist-hermes-<engine key>`
   (`scripts/stored-engine-builds.mjs`). A publish whose engine key was
   already built fetches those binaries instead of compiling, then signs
   (Developer ID + allow-jit, Azure), packages and uploads them exactly as
   before, in minutes. A platform that a Build Rune Engine run is still
   building for the key is waited for (input `wait-minutes`, default
   30); one with no stored build (a key only the release branch has)
   compiles there with Build Rune Engine's Rust and Hermes caches;
   `reuse=false` compiles all six. `master`'s darwin builds are also
   signed and packaged as they're built
   (`packages/desktop-rune/scripts/ci/mac-engine-app.sh`, artifact
   `…-<engine key>-app`), so such a publish needs no macOS runner. A new engine key reaches master only green on every target:
   `node scripts/engine-pin-gate.mjs --ref <branch> --dispatch` (all six
   engines and the htmlpage scroll/sticky check when the engine key moves on
   master, the phone's iOS/Android links when the phone app's key moves,
   read from GitHub; 0 green, 1 red, 2 pending), then `--land`. Its
   dispatches build only those targets, a newer one for the same branch
   cancels the older, and it holds off while a publish runs or another
   branch's gate run holds macOS runners (at most 2 of the 5), and for
   30 min after a publish fails. A publish (or a release line's Build Rune
   Engine run) goes first anyway: `release-macos-priority.yml` cancels
   feature Build Rune Engine runs holding or waiting for macOS while one of
   its jobs waits, notes each (check "yielded to a release"), and re-runs
   them when it succeeds. It then tells
   that namespace's backend, which pushes the version to connected desktops
   (pill within seconds); desktops don't poll, so if the notice fails, rerun
   the publish (it re-sends) or they see it at their next launch/reconnect.
   For a Preview bound to a test namespace, pass `--backend <preview URL>`.
   **Upstream branches** (`packages/contracts/app-source-channel.ts`): the
   upstream repo's `main` carries only trees with the Electron app
   (`packages/desktop/electron/start.mjs`) and stops at the last one; every
   tree without it goes to `rune`, which starts from main's tip. The
   publish picks the branch from the tree (`--branch` overrides, but never
   puts a tree without Electron on `main`). Every launcher and Stella from
   before the split fetches `main`, so each of them only ever gets a
   version it can run. Launchers from the split on clone and fetch `rune`
   (`main` in a namespace without one) and tell Stella so in
   `STELLA_LAUNCHER_UPSTREAM_BRANCH=rune`; Stella under an older launcher
   stays on `main`, refuses a version without Electron ("needs a newer
   Stella launcher") and moves to a newer launcher through `launcher.json`'s
   `minimumLauncher` and the launcher handover. The release channel reports
   each branch in `versions`.
   **Order:** deploy the environment's backend (cloud-builder) before, or
   together with, publishing desktop code. Desktops learn of updates only
   through the backend's release channel (`/api/app-source/releases`, added
   2026-10-13); desktop code published ahead of a backend without it can't
   connect and sees new versions only at launch.
   **Dependency seeds** (opt-in, `--deps-seed`): builds a per-platform seed
   of bun's cache for the tree's lockfile (`scripts/build-deps-seeds.mjs`,
   about 4 minutes for the six platforms, 67–93 MB each), uploads it to R2 at
   `deps-seed/<lock sha256>/` (skipped when that lock's manifest is already
   there), and writes `packages/desktop/deps-seed.json` into the tree. A new
   launcher's first install (`packages/desktop/scripts/install-deps.mjs`) then
   unpacks it instead of fetching ~630 packages from npm. Run it with the bun
   version in `packages/desktop/launcher.json`, since a seed from another bun
   is ignored. Without the flag, or if seeding fails, first installs run a
   plain `bun install`. With `--out`, the seeds stay beside the tree in
   `<out>.deps-seed/`; add `--deps-seed-base-url <url>` to point the tree
   at a local server.
   **App bundles** (after every app-source publish): a first install on Rune
   downloads an app bundle (the published commit plus its prebuilt Rune
   boot bundles, runtime bytecode and React; `scripts/build-app-bundle.mjs`),
   opens Stella from it in a few seconds, and checks the commit out, signs it
   and installs the packages behind the open window. Without one it clones
   and installs before the window, as before. The backend offers
   `APP_BUNDLE_MANIFEST_URL` (wrangler vars:
   `https://dl.stella.sh/app-bundles/<namespace>/app-bundle.json`, main's) and
   `APP_BUNDLE_MANIFEST_URL_RUNE` (`app-bundle-rune.json`, as
   `channels.rune.bundle`, which launchers from the channel split read
   first); a missing manifest or platform just means the clone path. Pass
   `--branch rune` to `build` and `assemble` for rune's bundles (the
   workflow's `branch` input defaults to rune); `main`'s manifest stays on
   the last Electron release for the older launchers that read it. Each bundle is built from
   the namespace's upstream commit on its own platform, with the Bun
   `launcher.json` pins there (`scripts/publish-app-bundle.mjs` downloads and
   checks it; the runtime bytecode is only taken by that exact Bun binary):
   use the build wave above and pin `--commit <upstream sha>` everywhere.
   The upload-only workflow writes no catalog. The release coordinator alone
   runs `assemble` or `assemble --promote` (see App source above).
   In production (`stella-app-prod` without `--out`) `build` and
   `assemble` need an explicit `--branch`, and `assemble` writes a
   manifest only for a commit in that branch's history (a tree with Electron
   for `main`) whose `Stella-Source` has a release approval for that branch
   and whose every platform entry carries the approved engine.
   `--force` waives only the tip check (a rollback to an earlier published
   commit of the same branch); it never moves a branch's manifest to another
   branch's commit. `build` refuses a tree whose engine pin isn't its own
   engine tree (`--unpinned` only for local experiments) and takes the
   install filter and bytecode folder from the checked-out tree's own
   `install-set.mjs` and `runtime-bytecode.ts`, not from the dispatching
   checkout. Archives go
   to `app-bundles/<namespace>/<commit>/app-<platform>-<sha256>.tar.gz`
   (immutable, named by content), each platform's entry beside them
   (`app-<platform>.json`), and `assemble` writes `<commit>/app-bundle.json`
   and moves `app-bundles/<namespace>/app-bundle.json` (`no-cache`) to it, but only
   once the commit has every platform the live manifest offers: a platform's
   live bundle is only ever replaced by a finished, verified one, never by the
   clone path while its build runs. Until then `assemble` publishes the
   commit's catalog, leaves the manifest on the last complete commit and says
   which platforms it waits on; run it again after their uploads
   (`--withdraw <platform>` drops one on purpose). A
   manifest left on an older commit still installs: the app then offers the
   newer version as an update. `assemble` also publishes the commit's git
   history as one pack (`<commit>/history-<sha256>.pack`, `history.json`
   beside it; built once per commit, `--force-history` rebuilds it) and
   lists it as the manifest's `history`: launchers from 140 index it instead
   of fetching the history from Artifacts, which serves a fresh fetch at
   ~1.5 MB/s (~50 s of a ~52 s hydration). Without it they fetch as before.
   Windows bundles also carry the commit's git index
   (`packages/desktop-rune/.cache/hydrate-git-index`, from `build`'s checkout),
   so hydration's first reset reads no file instead of hashing all of them.
   Local check: `build --source file://<bare
   repo of a published tree> --out <dir> --base-url <server>`, `assemble`
   with the same flags, then a launcher with
   `STELLA_LAUNCHER_BUNDLE_MANIFEST=<server>/app-bundle.json` (a first
   install logs `install: starting stella-engine … from the app bundle`, then
   `hydrate: done`).

   **Changed-only updates (Rune).** Use this cut's publisher throughout
   (`build --upload` or `upload`, then `assemble`, all `--branch rune`;
   Node 22.15+ or 24 for Zstandard). No separate job or server. The uploader
   verifies the live manifest and platform archive, then makes one binary
   patch from that release to the new one. When the pinned engine changes it
   also uses the two verified engine ZIPs. Unchanged engines need nothing.
   Keep `delta-<sha256>.zst` objects beside the full archives. Each is a
   sequence of length-prefixed Zstandard frames, not a compressed tar.
   The platform receipt and `release` statement bind the patch and the
   resulting uncompressed tar (sizes and SHA-256); `assemble` re-downloads
   and verifies the patches before signing. For apps the tar is the exact
   gzip payload. For engines it's a lossless repack of the signed files,
   links and modes; an unknown ZIP layout keeps the full ZIP path.

   First installs, recovery and older clients still have the original signed
   archives. The first release containing the new updater enables savings
   on the *next* update. Check `app-source.delta-applied` (kind, steps,
   bytes). A plain slot can follow up to six signed edges while cheaper than
   a full archive; intermediate builds remain private scratch. Missing or
   bad patch/base/output → `app-source.delta-fallback` and the full verified
   download, never partial activation. Preserve prior commit catalogs and
   patches for skips. No supervisor, engine or signing-key rotation needed.
   Behind the running app, existing source checkouts fetch only missing Git
   objects from upstream; the signed history pack remains for initial sync
   and repair. Rehearse both full and delta paths on the actual cut.

2. **Launchers** (only when `launcher/` changed): a push only builds and
   self-tests them. Publish with `gh workflow run build-launchers.yml --ref master -f publish=true`.
   It signs and notarizes macOS (DMG + zip), signs `Stella.exe`, builds the Linux
   binaries, signs `VERSION` + `SHA256SUMS` into `SHA256SUMS.sig` with the
   `LINUX_LAUNCHER_SIGNING_KEY` secret (Ed25519; Linux launchers refuse an
   update without it), and uploads them with `VERSION` to `launcher/stable/`.
   Installed launchers update themselves from `VERSION`.
   **Runtime mirror:** GitHub release downloads (Bun, PortableGit)
   answer 502/504 or time out for minutes at a time, which failed every
   self-test on 2026-11-08. Launchers fetch
   each GitHub asset from `<releases>/runtimes/github/<github path>` first,
   then from GitHub, retrying for about a minute; the pinned sha256 checks
   either copy. After changing a pinned Bun or PortableGit URL in `launcher/`,
   run
   `env -u CLOUDFLARE_API_TOKEN node scripts/mirror-runtimes.mjs` (skips what
   is already mirrored). A missing mirror only costs the GitHub fallback.
   The Windows launcher installs PortableGit from Stella's repack of the
   pinned one (`kGitArchives`: a `.tar.zst` unpacked by Windows' tar.exe,
   whose files Defender scans on first read rather than as they are written:
   ~1-10 s against 35-185 s for the self-extractor), falling back to the
   official self-extractor. After changing the PortableGit pin, run
   `env -u CLOUDFLARE_API_TOKEN node scripts/publish-portable-git.mjs --upload`
   (needs 7-Zip, `7zz`, off Windows) and paste the `kGitArchives` it prints.
   The Linux launcher uses the machine's git when it is at least
   `GIT_MINIMUM` (2.40: the updater's `merge-tree --write-tree --merge-base`),
   else Stella's own git 2.53 (Ubuntu 22.04 ships 2.34, Debian 12 2.39), which
   `launcher/linux/git-runtime/build.sh all --upload` builds in Ubuntu 22.04
   (static zlib/OpenSSL/curl, RUNTIME_PREFIX, glibc floor checked) and puts on
   R2 as immutable `git-runtime/objects/<sha256>.tar.gz`; paste the
   `GIT_ASSETS` it prints. Upload before the launcher that names them builds.
   Two steps now do this on their own: the launcher workflow's `publish` job
   runs `mirror-runtimes.mjs --launcher-only` (the launchers' pins and
   `launcher.json`'s Bun, through the R2 S3 secrets) before it uploads, and
   `publish-app-source.mjs` (without `--out`) checks every `launcher.json` Bun
   asset on the mirror and mirrors the missing ones; both only warn on failure.
   `launcher.log` names the host each download came from and how long it took
   (`install: bun-….zip from dl.stella.sh (40 MB, sha256 checked) in 1.9s`).
   `STELLA_LAUNCHER_MIRROR_URL=<base>` points a launcher at another mirror (a
   test server serving `runtimes/github/…`), `off` turns it off.
   **Releases domain:** `https://dl.stella.sh` is a Cloudflare custom domain on
   the `stella-files` bucket (zone `stella.sh`, min TLS 1.2; check it with
   `env -u CLOUDFLARE_API_TOKEN wrangler r2 bucket domain list stella-files`).
   It is every default releases URL (launchers, workflows, scripts, website).
   Keep the bucket's `pub-a319aaada8144dc9be5a83625033769c.r2.dev` access on:
   launchers built before 2026-11-27 and their installs still read it, and it is
   where launchers and the app turn when a network cuts off `dl.stella.sh`
   (`OTHER_RELEASES_URL` in `launcher/supervisor/src/config.rs`,
   `release-fetch.ts` in the app).
   Two zone Cache Rules on `dl.stella.sh` make Cloudflare and browsers follow
   each upload's `Cache-Control` (the zone's 4-hour browser TTL otherwise
   overrides `no-cache`) and edge-cache the versioned prefixes (`runtimes/`,
   `git-runtime/objects/`, `launcher/releases/`, `electron-identity/`,
   `deps-seed/`) whatever their extension. So versioned uploads must be
   `public, max-age=31536000, immutable` and moving ones `no-cache`
   (`launcher/stable/*`, `*/current.json`) or a short max-age
   (`deps-seed/<lock>/deps-seed.json`,
   `electron-identity/<version>/Stella-darwin-<arch>.current.sha256`, 300 s),
   which the edge then keeps.
3. **Electron identity** (`electron-identity/` on R2): frozen. The desktop app
   has no Electron any more, so nothing builds it; the published Developer
   ID-signed `Stella.app` builds stay for installs still on an older source,
   whose macOS launchers download them. Never delete the prefix.
4. **Native helpers** (`packages/native/`): the push runs
   `build-native-helpers.yml`, which uploads to R2 and moves `current.json`
   only when the commit is still master's head. **stella-browser**
   (`packages/stella-browser/{cli,scripts,package.json}`): the push runs
   `build-stella-browser.yml`, which uploads immutable builds and moves only
   `stella-browser/dev/current.json`. Installs read `stella-browser/current.json`;
   promote at release with `gh workflow run promote-stella-browser.yml --ref master`
   (the dev channel's build) or `-f source_sha=<full sha>`. A dev machine can
   take the dev channel with `STELLA_BROWSER_MANIFEST_URL=…/stella-browser/dev/current.json`
   for `packages/desktop/scripts/download-stella-browser.mjs`. What is live now:
   `curl -s https://dl.stella.sh/native-helpers/current.json`
   (`stella-browser/current.json` and `stella-browser/dev/current.json` likewise). Installs fetch them in the
   launcher's prepare step (`packages/desktop/scripts/prepare-install.mjs`),
   which runs on install, relaunch and rollback.

**Before a prod desktop publish, apply it from the previous prod release
through the real Update.** The version a user is on runs the update, not the
one being published: its gate builds the new main bundle on a scratch copy
linked to the installed `node_modules`, so a release can build and run
perfectly from a fresh checkout and still be refused on every install ("This
version of Stella would not start", `app-source.apply-build-failed`). That is
what 629c44402 did on 2026-11-21. Recipe (about 15 minutes, Mac or omarchy):

1. In a scratch worktree, point the `previews` block's `ARTIFACTS` namespace in
   `workers/cloud-builder/wrangler.jsonc` at a throwaway namespace (never
   commit it) and `bun run preview -- up --name <name>`.
2. Publish the previous prod release's source commit (the `Stella-Source`
   trailer on the prod `upstream` head) to that namespace:
   `bun run app-source:publish -- --namespace <ns> --backend <preview> --ref <sha>`.
3. Clone the namespace's `upstream` (read token from
   `wrangler artifacts repos issue-token upstream --namespace <ns> --scope read`,
   passed as `http.extraHeader`, never printed) into a sandbox outside
   `~/.stella` and install it as a Rune launcher does:
   `STELLA_LAUNCHER_ENGINE=rune bun packages/desktop/scripts/install-deps.mjs`
   (only the Rune install set; a full `bun install` hides packages the update
   check can't find). If the old source's `session.ts` needs
   `.agents/skills/verify-stella`, copy it from that commit and list it in
   `.git/info/exclude`.
4. Launch it as an install, from the sandbox's `packages/desktop-rune`:
   `STELLA_BACKEND_URL=<preview> STELLA_RUNE_UI_MODE=production bun
   scripts/session.ts start --installed --account pro --name <name>` (PATH with
   `/usr/bin` first, without Stella's `shell-shims` and `runtimes/git-*`).
5. Publish the release to the namespace. An unfocused test copy takes it by
   itself (`app-source.auto-update`); otherwise press **Update**. Read the run's
   `process-*.txt` for `app-source.applied` (not `apply-build-failed`). A
   version that relaunches quits the app: with no launcher behind the test
   copy nothing starts it again, so do what the launcher would (run
   `install-deps.mjs` as in step 3, then `session.ts stop` and
   `session.ts start --installed --keep-data` with the same flags), and check
   `startup.deferred-startup.trigger trigger=update-relaunch`, a turn, the new
   feature and `session.ts restart`. Tidying the packages
   (`packages/desktop/scripts/tidy-packages.mjs <sandbox>`) also runs only
   under a launcher.

Then `preview -- down`, `wrangler artifacts repos delete` each repo in the
namespace (`upstream` and the `u-*` one the test account made), stop the
sandbox with `session.ts stop`, and delete it.

What users are actually on: each publish is one commit on that namespace's
`upstream` repo carrying a `Stella-Source: <monorepo sha>` trailer, so reading
that repo's head says which commit the channel serves — and therefore what a
publish will really ship. Check it before calling a publish "one fix": the
namespace can be many commits behind master.

### What an applied update does

Applying an update fast-forwards the checkout, then
(`app-source-service.ts`): runs `bun install` and relaunches through the
launcher if `bun.lock` or a `package.json` changed, relaunches if
`packages/desktop-rune/main/` or `packages/desktop-rune/host/` changed, restarts
the runtime if `packages/runtime/` or `packages/contracts/` changed, and
otherwise hot-swaps the interface.

Nothing rebuilds native addons, and nothing needs to: the ones the host loads
(`uiohook-napi`, `mac-screen-capture-permissions`) are N-API only, so one build
loads in any Bun. Before adding a native dependency, check it is N-API (no
`nan`, no `v8.h`); one that isn't would fail to load after a Bun bump.

## Website and web chat

`packages/website` runs on Cloudflare Workers through OpenNext. Nothing deploys
on push; run it from `packages/website` after rebasing. Put `/usr/bin` first on
`PATH` where `node` is an Electron shim, and keep the `VITE_*` and `NEXT_PUBLIC_*`
values out of the way: `scripts/deploy-stella.sh` pins every public value itself
(backend, site URL, Turnstile key; the Google Ads tag only in `production`). The
Maps browser key is the one value it takes from the environment.

The web chat at `/chat-app` is built into `public/chat-app` by `build:chat`
(run by `prebuild`): the Rune UI's web build, `packages/desktop-rune/web/build.ts`
(see `packages/desktop-rune/WEB.md`). It is about 15 MB, most of it the Stella
Views WebAssembly (9.2 MiB, fetched only when a view shows); the build refuses
any file over Workers' 25 MiB static-asset limit.

```bash
cd packages/website
# dev → https://stella-website-dev.fromyou.workers.dev (dev backend, no Ads tag)
NEXT_PUBLIC_GOOGLE_MAPS_BROWSER_KEY="$(cat <browser key file>)" env -u CLOUDFLARE_API_TOKEN bun run deploy:dev
# prod → stella-website-prod (prod backend, Ads tag on); refuses without the browser key
NEXT_PUBLIC_GOOGLE_MAPS_BROWSER_KEY="$(cat <browser key file>)" env -u CLOUDFLARE_API_TOKEN bun run deploy:production
```

The website has no Maps server secret: its legacy `POST /api/maps/resolve`
(for released desktops) only forwards signed-in callers to the backend's
charged resolver. The browser key is referrer-restricted to
`stella.sh` and `localhost:3000`, so maps on a workers.dev URL show
`RefererNotAllowedMapError`. The dev backend does not trust the workers.dev origin
either, so sign-in and `/chat` there fail CORS. Test those against the built
Worker locally on a trusted origin:
`env -u CLOUDFLARE_API_TOKEN bunx wrangler dev --port 57314 --env=""` (use
`--port 3000` for maps).

`wrangler.jsonc` holds both Workers. `worker.mjs` wraps the OpenNext worker so
responses match Vercel: prerendered HTML gets `public, max-age=0, must-revalidate`
instead of Next's raw `s-maxage`, and `/_next/image` is cached for a day.
It also sets every page's Content-Security-Policy and X-Frame-Options (per
route: `/maps/embed` may be framed by the desktop renderer, `/chat` and
`/chat-app` only by stella.sh, `/challenge` by nobody) and drops
`X-Powered-By`; `CSP_BACKEND_ORIGINS` (a var per env) names the backend origins
pages may call. `public/_headers` sets the static-asset headers (`/_next/static`, `/chat-app`,
logos, mock images) that `next.config.ts` headers cannot reach on Workers. Pages
are served from the build's static-assets cache, so there is no ISR: adding
`revalidate` or `unstable_cache` needs the R2 incremental cache.

### Cutover from Vercel (done 2026-10-07)

`stella.sh` is a Workers custom domain on `stella-website-prod` (`routes` in
`env.production`). Before the cutover it was a DNS-only `CNAME stella.sh →
dfd97f9c23152005.vercel-dns-016.com`. `www.stella.sh` is still the Vercel CNAME,
and Vercel redirects it to the apex. The Vercel project stays connected as the
fallback until the switch is confirmed.

- Rollback: remove the `stella.sh` custom domain from `stella-website-prod`
  (dashboard → Workers → Settings → Domains & Routes), recreate the DNS-only
  CNAME above, and comment `routes` again. Vercel still builds master, so it
  serves the same site.
- When confirmed: move `www.stella.sh` to a proxied `AAAA 100::` record with a
  Redirect Rule `www.stella.sh/*` → `https://stella.sh/${1}` (301, keep the
  query string), then in Vercel disconnect the Git integration, remove both
  domains and delete the project.

## Mobile

The phone app is the Rune app (`packages/mobile-rune`, on `rune/mobile-p2p`); its
builds, store packages and OTAs are described in that package's README. The
React Native app it replaced is no longer in this repo: its last store build is
1.0.49 (iOS build 180, Android 30, from `0b9d71b19`), and its last OTA was built
from `release-only/ota-61`.

ASC app id `6761148311`, Apple team `7UVYHQ763X`, Android package `com.fromyou.stella`.

Whether a submission happened is the **App Store version's** review state, not the
build's: a build row can read "Ready to Submit" in TestFlight while the version itself
is "Waiting for Review", and the public-build resolver only ever reports what is already
live. Read the version.

**The `stella-ai` ASC key (`V5TBYBR59A`) is not allowed to create a version**: it can
read, but `POST /v1/appStoreVersions` answers 403 `the API key in use does not allow
this request`. The ADMIN key lives on the owner's personal Expo account (`3K28358BZB`)
on the same issuer, so pick the key whose `roles` contain `ADMIN`. Review submission
is the three-call flow (`reviewSubmissions`, then `reviewSubmissionItems`, then PATCH
`submitted: true`), not the retired `appStoreVersionSubmissions`.


## Smoke check after a prod deploy

No human and no secret needed. Run all of these:

```bash
curl -s -o /dev/null -w '%{http_code}\n' https://auth.stella.sh/api/auth/jwks   # 200
curl -s https://auth.stella.sh/readyz                                          # "ok":true
curl -s https://auth.stella.sh/.well-known/stella | jq .version                # the server-* tag you just pushed
```

Then one real cloud turn on Stella's own model, as the owner (the owner's prod
account), from any Stella agent or chat:

```js
spawn_agent({ description: "Prod smoke turn", destination: "cloud", model: "stella/default",
  prompt: "Report exactly: ok. No other work is needed." })
```

Its report must read `ok` (it arrives as `[Agent completed]`, typically within
a minute). That covers the owner's session, cloud agent placement, an agent
container and the model gateway.

**After every cloud-builder deploy** (prod, and dev when you ship master),
also run the same turn with `model: "claude-code"`; both must read `ok`.
The two engines take different paths through the deployed bundle, so one
passing doesn't prove the other. If either fails, redeploy the previous
release's tag (or fix forward) before shipping desktop or mobile.

Desktop against a given backend: `STELLA_BACKEND_URL=<backend> bun packages/desktop-rune/scripts/session.ts start`.
