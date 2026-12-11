# Self-hosting Stella

**The quick way is one command.** From a clone of this repo:

```bash
bun scripts/selfhost.mjs setup --name "My Stella"
```

It signs in to Cloudflare, checks the Workers Paid plan and R2, creates every
resource under a name prefix (`--prefix`, default `stella`), generates every
secret, deploys the workers on your `workers.dev` subdomain in owner mode,
creates the owner and prints a one-time pairing QR code that the phone and
desktop apps scan. It is idempotent and resumable, and `--json` prints one
line per step for an agent. The guide for agents (and people) is
**https://stella.sh/self-host.md**; `bun scripts/selfhost.mjs help` lists
`setup`, `update`, `pair`, `recover`, `status` and `destroy`. Nothing in the
tracked configs is edited: the script writes its own wrangler configs into
`.selfhost/<prefix>/` (gitignored) and keeps its state, including the admin
key, in `~/.config/stella-server/<account id>-<prefix>.json` (mode 600).

The rest of this file is the **manual reference**: what the script does, every
setting it uses, and the optional providers. Read it to customise a deployment
(your own domain, website, mobile app, billing) or to see what a setting means.

Stella's own deployment is described in `DEPLOY.md`. Everything below uses the
same commands; you only change the values that belong to an account.

Part 1 gets a working Stella: chat, cloud agents, the browser, apps, drive and
self-modification. Part 2 lists the optional providers and what each one turns
on. Anything in Part 2 can be left out; the feature then answers "not set up"
and nothing else breaks.

## Part 1: a working Stella

### 1.1 What you need

- **A Cloudflare account on the Workers Paid plan.** Stella uses Workers,
  Durable Objects (SQLite), D1, R2, KV, Queues, Cron Triggers, rate-limit
  bindings, **Containers** (cloud agent sandboxes), **Dynamic Workers** (the
  `worker_loaders` binding, for code mode), **Artifacts** (open beta; holds the
  app's source), **Browser Run** (the cloud browser) and, optionally,
  **Pipelines** (telemetry) and **AI Gateway** credits (the web search tool,
  see 1.3). Workers Paid ($5/month plus usage) is the floor: the free plan has
  no Containers.
- **Models:** the owner's own Claude (Claude Code) or ChatGPT subscription,
  connected in the app. No API key is required. An **OpenRouter API key is
  optional**: it turns on Stella's managed models, read-aloud and
  record-then-transcribe dictation (Part 2).
- **Tools:** git, [Bun](https://bun.sh) 1.4.4, Node.js 22+, Docker
  (cloud-builder builds its sandbox image on deploy), and `openssl`. Wrangler
  comes from the repo (`bunx wrangler`).

```bash
git clone <your fork> stella && cd stella
bun install --frozen-lockfile
cd workers/cloud-builder && bunx wrangler login && cd ../..
```

If `CLOUDFLARE_API_TOKEN` is set in your shell, prefix wrangler commands with
`env -u CLOUDFLARE_API_TOKEN`, as `DEPLOY.md` does: a narrow token cannot push
containers.

### 1.2 Names, identities and the values to change

`scripts/selfhost.mjs` does all of 1.2–1.7 for you without touching these
files: it reads each tracked `wrangler.jsonc`, merges `env.production` over the
top level, renames every worker, bucket, database, KV namespace, queue and the
Artifacts namespace with its prefix, points every URL at your subdomain, drops
Stella's routes and custom domains, the telemetry binding and
`STELLA_TEST_ACCOUNTS`, sets admin access to `"off"` (bearer only) and owner
mode on, and writes the result to `.selfhost/<prefix>/<worker>.json`. The
manual steps follow.

Each worker's `wrangler.jsonc` is its configuration. The top-level block is the
**dev** environment (`--env=""`); `env.production` is prod and repeats every
binding and var (they don't inherit). Start with dev. Ignore the `bn118` blocks
(Stella's acceptance environment).

Worker, bucket, database, queue and namespace names are scoped to your
account, so the `stella-v2-*` names can stay. What has to change is what points
at Stella's account:

| Where | Key | Set it to |
|---|---|---|
| all `workers/*/wrangler.jsonc` | every `*.fromyou.workers.dev` URL | your workers.dev subdomain (Dashboard → Workers → Subdomain). `sed -i '' 's/fromyou\.workers\.dev/YOURSUB.workers.dev/g' workers/*/wrangler.jsonc` (drop `''` on Linux) |
| `workers/cloud-builder/wrangler.jsonc` | `vars.R2_S3_ENDPOINT` | `https://<ACCOUNT_ID>.r2.cloudflarestorage.com` |
| 〃 | `vars.STELLA_TEST_ACCOUNTS` | delete it unless you want test accounts on dev |
| 〃 | `d1_databases[0].database_id` | from `wrangler d1 create` (1.3) |
| 〃 | `kv_namespaces` ids (`APP_ROUTES`, `ASN_POLICY`) | from `wrangler kv namespace create` (1.3) |
| 〃 | `artifacts[0].namespace` | any name; `stella-app-dev` is fine |
| `workers/model-gateway/wrangler.jsonc` | `vars.CAPABILITY_JWKS` | your public key (1.4) |
| 〃 | `kv_namespaces` ids (`CONFIG_SNAPSHOT`, `ASN_POLICY`) | your ids; `ASN_POLICY` is the same namespace cloud-builder uses |
| `workers/telemetry/wrangler.jsonc` | `pipelines[0].stream` | your stream id (1.3) |

The URLs in the vars follow the worker names: `https://<worker name>.<sub>.workers.dev`.
In prod the model gateway is `stella-v2-model-gateway` and telemetry is
`stella-v2-telemetry` (no `-prod`).

After editing a worker's `wrangler.jsonc`, `bun run types:generate` in that
worker refreshes its generated types (only typechecks need them).

#### Deployment identities

These are the names a user sees or a store/OS trusts: domains, buckets, signing
teams, app ids. Each one is set in exactly one place per surface, and every
place defaults to Stella's value, so leaving a row alone keeps Stella's. A row
you don't use (no website, no mobile app) can be skipped.

| Identity | Surface | Where it's set | Stella's default | Set it to |
|---|---|---|---|---|
| **Backend** | desktop | `VITE_STELLA_BACKEND_URL` in `packages/desktop-rune/.env` (a launcher passes its own, 1.8) | `stella-v2-cloud-builder-dev.fromyou.workers.dev` | your cloud-builder URL |
| | launchers | `STELLA_BACKEND_URL` at build (1.8) | `stella-v2-cloud-builder-prod.fromyou.workers.dev` | your prod cloud-builder URL |
| | website | `NEXT_PUBLIC_STELLA_BACKEND_URL` | (none) | your prod cloud-builder URL |
| | mobile | `EXPO_PUBLIC_STELLA_BACKEND_URL` per profile in `packages/mobile/eas.json` | Stella's dev / prod | yours |
| **Website** (`stella.sh`) | cloud-builder | `vars.STELLA_WEBSITE_URL` (add it, both envs) | `https://stella.sh` | your website origin |
| | desktop | `VITE_STELLA_WEB_URL` in `packages/desktop-rune/.env`; main and the runtime read it as `STELLA_WEB_URL` (a `STELLA_WEB_URL` in the process environment wins) | `https://stella.sh` | your website origin |
| | web chat build | `VITE_STELLA_WEB_URL`, else `NEXT_PUBLIC_STELLA_SITE_URL` | `https://stella.sh` | your website origin |
| | website | `NEXT_PUBLIC_STELLA_SITE_URL` | `https://stella.sh` | the site's own origin |
| | mobile | `EXPO_PUBLIC_STELLA_SITE_URL` per profile in `eas.json` | `https://stella.sh` | your website origin |
| **Auth domain** (`auth.stella.sh`) | cloud-builder | `routes` and `vars.STELLA_AUTH_URL` (dev `auth-dev.stella.sh`) | `auth.stella.sh` / `auth-dev.stella.sh` | a domain on a zone you own, or delete both (auth then runs on `CLOUD_BUILDER_PUBLIC_URL`) |
| | mobile | `EXPO_PUBLIC_STELLA_AUTH_URL` per profile in `eas.json` | (unset: only Stella's two auth domains) | the same value as `STELLA_AUTH_URL`, if you set one |
| **Canvas share** (`stellashare.app`) | canvas-share | `routes` in `workers/canvas-share/wrangler.jsonc` | `stellashare.app` | your domain, or delete it and set `"workers_dev": true` |
| | cloud-builder | `vars.CANVAS_SHARE_BASE_URL` | `https://stellashare.app` | your canvas-share URL |
| | desktop | `VITE_CANVAS_SHARE_BASE_URL` in `packages/desktop-rune/.env` | `https://stellashare.app` | your canvas-share URL |
| | mobile | `EXPO_PUBLIC_CANVAS_SHARE_BASE_URL` | `https://stellashare.app` | your canvas-share URL |
| | canvas-share, cloud-builder | canvas-share `vars.OWNER_SITE_URL`; cloud-builder `vars.CANVAS_OWNER_SITE_URL` (dev points at the dev website) | `https://stella.sh` | your website origin: a private canvas's "private" page sends its owner to `<site>/canvas/open` to sign in |
| **Releases bucket** (public R2) | launchers | `STELLA_RELEASES_URL` at build (1.8). The launcher also hands it to the app, so native helpers and the Stella browser download from it | `https://dl.stella.sh` | your releases bucket's public base |
| | release workflows | repository variable `STELLA_RELEASES_URL` | 〃 | 〃 |
| | website | `NEXT_PUBLIC_STELLA_RELEASES_URL` | 〃 | 〃 |
| | source runs | `STELLA_RELEASES_URL` for `bun run native:download` / `stella-browser:download` (or one manifest with `STELLA_NATIVE_HELPERS_MANIFEST_URL` / `STELLA_BROWSER_MANIFEST_URL`) | 〃 | 〃 |
| **Apple team** (desktop) | macOS launcher, `build-launchers.yml`, `publish-rune-engine.yml` | `STELLA_APPLE_TEAM_ID` (build env / repository variable); notarization uses the `APPLE_TEAM_ID` secret | `7UVYHQ763X` | your Developer ID team |
| **Windows signer** | Windows launcher, `build-launchers.yml` | `STELLA_UPDATE_SIGNER` (build env / repository variable) | `FromYou, LLC` | your Authenticode certificate's subject name |
| **Linux update key** | Linux launcher, `build-launchers.yml` | `STELLA_LINUX_UPDATE_PUBLIC_KEY` (build env / repository variable); the publish signs with the `LINUX_LAUNCHER_SIGNING_KEY` secret | Stella's key, `UPDATE_PUBLIC_KEY` in `launcher/linux/stella-launcher.c` | the public half of your own Ed25519 key (see "With a launcher") |
| **Native OAuth clients** (desktop connectors) | desktop | `STELLA_NATIVE_OAUTH_<ID>_CLIENT_ID` lines in `packages/desktop-rune/.env`, `<ID>` the upper-cased provider id; Google Workspace (and YouTube) use `WORKSPACE_CLIENT_ID`. Main adopts these into the runtime's environment | Stella's apps, in `packages/runtime/kernel/connectors/native-oauth-provider-config.ts` | your OAuth app's client id (see below) |
| | cloud-builder | secret `NATIVE_OAUTH_CLIENTS_JSON` (Part 2) | (unset) | the same client ids with their secrets |
| **Mobile app** | mobile | env read by `packages/mobile/app.config.ts` (see 1.10): `STELLA_MOBILE_OWNER`, `STELLA_MOBILE_SLUG`, `STELLA_MOBILE_EAS_PROJECT_ID` (also sets `updates.url`), `STELLA_MOBILE_APPLE_TEAM_ID`, `STELLA_MOBILE_IOS_BUNDLE_ID` (also the app group and the Live Activities target), `STELLA_MOBILE_ANDROID_PACKAGE`, `EXPO_PUBLIC_STELLA_MOBILE_SCHEME` | `stella-ai`, `stella-mobile`, `892d4162-…`, `7UVYHQ763X`, `com.stella.mobile`, `com.fromyou.stella`, `stella-mobile` | yours |
| | mobile | `eas.json`: `EXPO_PUBLIC_PLAY_INTEGRITY_PROJECT_NUMBER` per profile, `submit.*.ios.ascAppId` | `450329171803`, `6761148311` | your Google Cloud project number and App Store Connect app id, or delete them |
| | cloud-builder | `STELLA_MOBILE_SCHEME`, `APPLE_APP_BUNDLE_IDENTIFIER`, `APPLE_APP_ATTEST_TEAM_ID` | `stella-mobile`, (unset), (unset) | your scheme, bundle id and team |

Native OAuth: the desktop connectors in
`native-oauth-provider-config.ts` that carry a Stella client id are `github`,
`linear`, `youtube`, `todoist`, `ticktick`, `asana`, `airtable`, `figma`,
`notion`, `miro`, `wakatime`, `pushbullet`, `sentry`, `calendly`, `cal`,
`capsule_crm`, `attio`, `eventbrite`, `harvest`, `gumroad`, `freshbooks`,
`freeagent`, `splitwise`, `stack_exchange`, `zoom`, `pipedrive`, `crowdin`,
`dart`, `supabase`, `stripe`, `typeform`, `monday`, `zeplin`, plus `atlassian`
(Jira and Confluence) and Google Workspace. Register your own app with each
provider you want, with the redirect URI `http://127.0.0.1:48743/callback`,
then set its client id as above, for example
`STELLA_NATIVE_OAUTH_NOTION_CLIENT_ID=...`. Providers that exchange the code on
the server also need the client in `NATIVE_OAUTH_CLIENTS_JSON`. The https-only
providers (Zeplin and the ones whose entry has `callbackMode: "external"`)
redirect to `<website>/oauth/<id>/callback`; `packages/website` doesn't serve
that route, so on a self-hosted deployment those connectors stay unavailable
until you host it. A provider you don't register keeps Stella's client, which
will refuse your redirect, so either register it or leave that connector
unused.

What stays Stella's on purpose: the `HTTP-Referer: https://stella.sh` attribution
sent to OpenRouter, docs links (`/docs/media` in cloud-builder's media errors),
marketing and legal pages and their copy ("stella.sh" in translations), store
listing text in `packages/mobile/store.config.json`, podspec homepages, the
Stella browser extension's popup link, the `/du` URL in the Windows signature,
the `release@stella.sh` author of app-source publish commits, and the macOS
bundle ids `com.stella.app` / `com.stella.launcher` (Developer ID signing
doesn't register them, so they don't collide with Stella's). Stella's own
origins also stay in the cloud-builder CORS and trusted-origin lists next to
yours. Change any of these by editing the file if you want your own.

### 1.3 Create the resources

From `workers/cloud-builder` (dev names; repeat with the prod names for prod):

```bash
# D1 → database_id in cloud-builder
bunx wrangler d1 create stella-v2-dev

# KV → ids in cloud-builder and model-gateway
bunx wrangler kv namespace create stella-app-routes-dev        # APP_ROUTES
bunx wrangler kv namespace create stella-asn-policy-dev        # ASN_POLICY (both workers)
bunx wrangler kv namespace create stella-gateway-config-dev    # CONFIG_SNAPSHOT

# R2
for b in stella-v2-app-builds-dev stella-v2-agent-home-dev stella-v2-conversation-archive-dev \
         stella-v2-worlds-dev stella-v2-drive-dev stella-v2-media-dev stella-canvas-shares \
         stella-v2-browser-profiles-dev; do bunx wrangler r2 bucket create "$b"; done
# Read-aloud segments expire after a day
bunx wrangler r2 bucket lifecycle add stella-v2-media-dev tts-expiry tts/ --expire-days 1 --force

# Queues (model-gateway usage)
bunx wrangler queues create stella-v2-gateway-usage-dev
bunx wrangler queues create stella-v2-gateway-usage-dlq-dev

# Pipelines stream for telemetry → its id into telemetry's pipelines[0].stream
bunx wrangler pipelines streams create stella_telemetry_dev \
  --schema-file ../../infra/telemetry/schema/v1.json --http-enabled false
```

The stream alone is enough to deploy. Storing events (sink, R2 Data Catalog,
SQL pipeline) is optional and described in `infra/telemetry/README.md`.

**Web search (optional).** Var `STELLA_WEB_SEARCH` picks the backend:
`cloudflare` (hosted Stella's default), `openrouter` (OpenRouter's web plugin
with the server's `OPENROUTER_API_KEY`; model `STELLA_WEB_SEARCH_MODEL`, default
`openai/gpt-4o-mini`) or `off`. In owner mode the default is `openrouter` when
the key is set, otherwise `off`: the web search tool then says it isn't set
up, and Claude Code and Codex agents search with their engine's own tool.
Cloudflare's search runs on the same account with no provider key and no API
token: cloud-builder's `AI` binding calls the Web Search API through the AI
Gateway named `default`, which every account has. It costs money per search;
on an owner-mode server set `STELLA_WEB_SEARCH=cloudflare` and do these two
dashboard steps:

1. AI → AI Gateway: open the `default` gateway once so it exists (or create
   one and set the var `AI_GATEWAY_ID` on cloud-builder to its id). The
   binding needs no token, so authenticated gateway can stay off.
2. AI → AI Gateway → Credits: load credits (Unified Billing, min $10 plus a
   5% card fee). Searches are billed at the provider's list price with no
   markup. With a zero balance every search answers 402 "credit balance is
   zero".

To pay a provider directly instead, store its key on that gateway (Provider
Keys, alias `default`); the gateway then uses it instead of credits.

Drive and media files are uploaded and read with presigned URLs, so the drive
and media buckets need CORS. Save this as `r2-cors.json` and apply it:

```json
{ "rules": [ { "allowed": { "origins": ["*"], "methods": ["GET", "PUT", "HEAD"], "headers": ["*"] },
               "exposeHeaders": ["ETag", "Content-Length", "Content-Type", "Content-Range"],
               "maxAgeSeconds": 3600 } ] }
```

```bash
bunx wrangler r2 bucket cors set stella-v2-drive-dev --file r2-cors.json --force
bunx wrangler r2 bucket cors set stella-v2-media-dev --file r2-cors.json --force
```

**R2 API token (optional):** with `R2_ACCESS_KEY_ID` and
`R2_SECRET_ACCESS_KEY` set, drive and media files move with presigned URLs
straight to R2, which is faster for large files. Without them the Worker
serves the same files through its R2 bindings. To add one: Dashboard → R2 →
Manage API tokens → create one with Object Read & Write on the drive and media
buckets, and set both secrets on cloud-builder (1.4). Through the Worker a
single file is limited to 100 MB.

Artifacts needs nothing up front: the namespace is created when you first
publish the app source (1.7). Containers need nothing either: the first
cloud-builder deploy builds and pushes the image.

### 1.4 Secrets

**The quick way:** `bun scripts/selfhost.mjs setup` generates every internal
secret below and the capability key pair, and passes them to each worker with
its first deploy (`wrangler deploy --secrets-file`). It lists each worker's
secrets first and never replaces one it already has; the only exceptions are
repairs it names in its output (an admin key or capability key whose saved copy
was lost is rotated). The rest of this section is what it does, by hand.

Every secret is set with `printf %s "$VALUE" | bunx wrangler secret put NAME --env=""`
from the worker's directory (`--env production` for prod). Never commit them.

**cloud-builder** (deploy refuses to run without these):

| Secret | Value |
|---|---|
| `BUILDER_SERVICE_SECRET` | `openssl rand -hex 32` |
| `BETTER_AUTH_SECRET` | `openssl rand -hex 32` (signs sessions; changing it signs everyone out) |
| `CAPABILITY_SIGNING_KEY` | the private key below |
| `MEDIA_SIGNING_SECRET`, `OAUTH_STATE_SECRET`, `STELLA_ADMIN_API_SECRET` | `openssl rand -hex 32` each. The admin secret is the bearer the CLI uses to create the owner and pairing codes; keep a copy |
| `OWNER_SECRETS_KEK` | `openssl rand -base64 32` (encrypts the owner's engine and provider credentials) |
| `CANVAS_SHARE_VIEW_SECRET` | `openssl rand -hex 32`, the same value on **canvas-share** |

The capability key signs cloud turns; the model gateway checks them with its
public half:

```bash
cd workers/cloud-builder
bun ../../scripts/generate-capability-keys.mjs builder-1 > /tmp/cap.txt
sed -n '/BEGIN PRIVATE KEY/,/END PRIVATE KEY/p' /tmp/cap.txt | bunx wrangler secret put CAPABILITY_SIGNING_KEY --env=""
tail -1 /tmp/cap.txt   # the public entry
rm /tmp/cap.txt
```

Put the public entry in model-gateway's `vars.CAPABILITY_JWKS` as
`{"keys":[<entry>]}` (JSON-escaped inside the string, like the existing value),
and keep cloud-builder's `vars.CAPABILITY_SIGNING_KID` equal to the kid
(`builder-1`). Use a different kid for prod (`builder-prod-1`).

**model-gateway:** nothing required. `OPENROUTER_API_KEY` is optional (Part 2);
set it on cloud-builder too for dictation.

**browser-gateway:** `BROWSER_PROFILE_KEK_V1` = 32 random bytes, base64url:
`openssl rand -base64 32 | tr '+/' '-_' | tr -d '='`.

**telemetry** (optional, not deployed by the script): `TELEMETRY_PSEUDONYM_KEY`
and `TELEMETRY_SERVER_SECRET`, each `openssl rand -hex 32`.

That is the whole required set. Billing is off when none of its secrets are set
(see Part 2): every account is Max with unlimited usage, which is why a
personal server runs in owner mode (1.6), where nobody but the owner's paired
devices can sign in.

### 1.5 Migrations and deploy order

```bash
cd workers/cloud-builder
bunx wrangler d1 migrations apply stella-v2-dev --remote
```

Workers bind to each other, and a deploy fails when a bound worker does not
exist yet. cloud-builder and model-gateway bind to each other, so the very
first deploy needs one extra step:

```bash
cd workers/app-compiler    && bun run deploy:dev     # builds cloud apps; no public URL
cd ../browser-gateway      && bun run deploy:dev
# First time only: comment out the BILLING entry in model-gateway's "services",
# deploy, then restore it.
cd ../model-gateway        && bun run deploy:dev
cd ../cloud-builder        && bun run deploy:dev     # Docker must be running
cd ../model-gateway        && bun run deploy:dev     # BILLING restored
cd ../apps-host            && bun run deploy:dev
cd ../canvas-share         && bun run deploy         # shares, 1.6
cd ../sites-host           && bun run deploy:dev     # Stella sites, 1.6
# telemetry is optional: cd ../telemetry && bun run deploy:dev
```

The script does this with its generated configs, so the first model-gateway
pass simply has no `BILLING` binding. The release the server reports in
`/.well-known/stella` (version, release date, commit) is baked into the
cloud-builder build from git: a `server-YYYY.MM.DD[.n]` tag on a clean `HEAD`,
otherwise `dev-<date>-<sha>`.

After that, use the order in `DEPLOY.md`: D1 migrations → cloud-builder →
model-gateway → the rest. A deploy kills cloud turns in flight.

Check it: `curl -s https://stella-v2-cloud-builder-dev.<sub>.workers.dev/healthz`
answers `{"ok":true,...}`. Model prices sync from models.dev on the first
request and then daily.

For prod, repeat 1.3–1.5 with the prod names, `--env production`, and the
`deploy:production` scripts.

### 1.6 Owner mode, devices and sharing

A personal server runs in **owner mode**: var `STELLA_OWNER_MODE = "1"` on
cloud-builder (the script sets it). The server has exactly one real owner and
no sign-in page: magic links and Google/Apple sign-in are off. Devices join
only through a one-time pairing code (QR or `stella://pair?server=…&code=…`
link), which mints a normal session for the owner. Codes are 256-bit, work once, expire after 10 minutes and allow 5
attempts; the claim endpoint is also rate-limited per IP. Nothing that spends
money is reachable without a session.

1. Create the owner once (idempotent; the name is what the apps show):
   `curl -X POST -H "Authorization: Bearer $STELLA_ADMIN_API_SECRET" -H "Content-Type: application/json" -d '{"name":"My Stella"}' <backend>/api/admin/selfhost/owner`
2. Make a pairing code: `POST <backend>/api/auth/device-pairing/start` with the
   same bearer and `{}`. The answer's `link` is the code. `setup` does both
   steps; `bun scripts/selfhost.mjs pair` makes a new code and prints it as a
   QR code.
3. Phone: Stella app → **Connect your own server** → scan. Desktop: open the
   link, or Stella → **Connect to your own server** and paste it.

Models: without an OpenRouter key the owner connects their Claude or ChatGPT
account in the app (Settings → AI plans); cloud turns use it by default
(Claude first, then ChatGPT, then Stella's models if a key is set). The owner
account can't be deleted from a device; `bun scripts/selfhost.mjs destroy`
removes the whole server.

**Review codes** (app store review, demos): with var `STELLA_REVIEW_PAIRING = "1"`
the admin bearer can start a reusable code, `{"review": true, "days": N}`
(1–90, default 30). Every device that claims it gets its own owner session
until it expires; `POST /api/auth/device-pairing/cancel {"pairingId"}` revokes
it and signs all of them out, and an expired one signs its devices out at the
next daily cron. `bun scripts/selfhost.mjs pair --review [--days N]
--enable-review` sets the var (one redeploy) and prints the code;
`pair --review --revoke` and `pair --disable-review` undo it. Normal setup
never sets the var.

`<backend>/.well-known/stella` describes the server to the apps (name, owner
mode, version, features, URLs). Lost every device? With the Cloudflare login,
`bun scripts/selfhost.mjs recover` rotates `STELLA_ADMIN_API_SECRET` with
`wrangler secret put` and prints a new code.

**Without owner mode** (a multi-user deployment like stella.sh) users sign in;
there is no anonymous or guest sign-in. Set up at least one of:

- **Email (magic links):** Cloudflare Email Service. Enable sending for a domain
  on a zone in your account (`bunx wrangler email sending enable example.com`;
  it publishes SPF, DKIM and a `p=reject` DMARC record) and set cloud-builder's
  `vars.STELLA_EMAIL_FROM` to a sender on it, e.g. `"Stella <noreply@example.com>"`.
  The `EMAIL` binding is already in `wrangler.jsonc`. Resend works instead or as
  a fallback with `RESEND_API_KEY` and `RESEND_FROM`.
- **Google:** an OAuth client with redirect URI
  `<STELLA_AUTH_URL or CLOUD_BUILDER_PUBLIC_URL>/api/auth/callback/google`, then
  `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`.
- **Apple:** a Services ID with return URL `<auth origin>/api/auth/callback/apple`,
  then `APPLE_CLIENT_ID`, `APPLE_TEAM_ID`, `APPLE_KEY_ID`, `APPLE_PRIVATE_KEY`
  (and `APPLE_APP_BUNDLE_IDENTIFIER` for the iOS app).

After a browser sign-in the backend sends the browser to
`<STELLA_WEBSITE_URL>/auth/callback?done=true`; set `STELLA_WEBSITE_URL` if you
host the website.

**Canvas shares and Stella sites** run on your `workers.dev` subdomain, each
on its own worker, separate from the backend: canvas-share at
`https://<prefix>-share.<sub>.workers.dev/c/<id>` (cloud-builder
`CANVAS_SHARE_BASE_URL`; canvas-share `OWNER_SITE_URL = ""` in owner mode) and
sites-host path-based at `https://<prefix>-sites.<sub>.workers.dev/<id>/`
(cloud-builder `SITES_HOST = ""` and `SITES_SHARED_ORIGIN` = that origin;
sites-host `SITES_APEX = ""`, `workers_dev: true`). All sites then share one
origin, which is fine on a single-owner server. A domain of your own (a zone on
your account) restores per-site subdomains: set `SITES_HOST` to
`*.sites.example.com` with a matching route on sites-host.

**Cloud agents' spending cap:** `STELLA_CLOUD_AGENT_MONTHLY_HOURS` (container
hours per month, default 40 in owner mode, `"0"` for no cap) and
`STELLA_CLOUD_AGENT_MAX_CONCURRENT` (containers at once, the cloud
orchestrator's included; default 3, `"0"` for no cap). Both are counted across
the whole server in D1; past either, a new cloud agent is refused with a
message saying what to do. Hosted Stella has no cap unless they are set. The
script sets them only when you pass `--cloud-agent-hours` or
`--cloud-agent-concurrency`.

### 1.7 Publish the app source

The desktop app runs from source that lives in your Artifacts namespace; each
user gets a fork of its `upstream` repo, and Stella's self-modification works
on that fork. Publish whenever desktop or runtime code changes:

```bash
env -u CLOUDFLARE_API_TOKEN bun run app-source:publish -- --namespace stella-app-dev --backend <your backend>
```

(The script publishes to `<prefix>-app`.)

The first publish creates the namespace and the `upstream` repo. An unchanged
tree publishes nothing.

### 1.8 Run the desktop app against your backend

The desktop's identities live in `packages/desktop-rune/.env`. It is tracked and
published with the app source (1.7), so editing it is what every install of
your fork gets. `.env.local` overrides it on one machine and is never published.

```bash
# packages/desktop-rune/.env
VITE_STELLA_BACKEND_URL=https://stella-v2-cloud-builder-dev.<sub>.workers.dev
VITE_TURNSTILE_SITE_KEY=
VITE_CANVAS_SHARE_BASE_URL=<your canvas-share URL, or leave Stella's>
VITE_STELLA_WEB_URL=<your website origin, if you host one>
STELLA_NATIVE_OAUTH_NOTION_CLIENT_ID=<one line per connector you registered>
```

The interface reads the `VITE_*` keys. At startup the main services adopt
`VITE_STELLA_WEB_URL` as `STELLA_WEB_URL` and the `STELLA_NATIVE_OAUTH_*_CLIENT_ID`
/ `WORKSPACE_CLIENT_ID` lines into their environment, which the runtime worker
inherits; nothing else in the file leaves the interface. A value already in the
process environment wins.

**From source** (any platform): see `TESTING.md`. A
backend named `<prefix>cloud-builder<suffix>` finds its Apps host by name
(`<prefix>apps-host<suffix>`); any other backend URL also needs
`VITE_STELLA_APPS_HOST` and `VITE_STELLA_APPS_AUTH_HOST`. Desktop telemetry is
off unless `STELLA_TELEMETRY_ENDPOINT` points at your telemetry worker
(`https://<telemetry worker>/v1/events`); a self-hosted backend's tokens are
never sent to Stella's. `bun install` (the Stella browser) and
`bun run native:download` (native helpers) download from `STELLA_RELEASES_URL`
(Stella's bucket when unset).

**With a launcher:** the launchers in `launcher/` install Stella from your
Artifacts source and keep it updated. An existing launcher can be pointed at
your backend with `STELLA_LAUNCHER_BACKEND_URL`; to ship your own, build them
with your values:

```bash
STELLA_BACKEND_URL=https://stella-v2-cloud-builder-prod.<sub>.workers.dev \
STELLA_RELEASES_URL=https://<your public releases bucket> \
STELLA_APPLE_TEAM_ID=<team>  launcher/macos/build.sh      # macOS
# launcher/windows/build.sh takes the first two and STELLA_UPDATE_SIGNER (Authenticode name)
# launcher/linux/build.sh takes the first two and STELLA_LINUX_UPDATE_PUBLIC_KEY
```

A Linux launcher installs an update only when `launcher/stable/SHA256SUMS.sig`
verifies against the Ed25519 key built into it, so shipping your own Linux
launchers needs your own key. Generate it once, keep the private key out of
the repository, and give the workflow both halves:

```bash
openssl genpkey -algorithm ed25519 -out linux-launcher-signing.pem
gh secret set LINUX_LAUNCHER_SIGNING_KEY < linux-launcher-signing.pem
gh variable set STELLA_LINUX_UPDATE_PUBLIC_KEY --body \
  "$(openssl pkey -in linux-launcher-signing.pem -pubout -outform DER | tail -c 32 | base64 -w0)"
```

The publish refuses to upload when the secret is missing or the Linux binaries
pin a different key.

Check a build took them: `strings launcher/linux/build/stella-launcher | grep -E 'workers.dev|https://'`.
The launcher passes its backend to the app (`VITE_STELLA_BACKEND_URL`) and its
bucket (`STELLA_RELEASES_URL`) to the install step, so native helpers and the
Stella browser come from your bucket too.

`STELLA_RELEASES_URL` is the public base of an R2 bucket holding
`launcher/stable/`, `electron-identity/`, `git-runtime/objects/`,
`native-helpers/` and `stella-browser/`. The release workflows
(`.github/workflows/build-*.yml`) read the same values from repository
variables (`STELLA_BACKEND_URL`, `STELLA_DEV_BACKEND_URL`, `STELLA_RELEASES_URL`,
`STELLA_APPLE_TEAM_ID`, `STELLA_UPDATE_SIGNER`, `STELLA_LINUX_UPDATE_PUBLIC_KEY`) and upload with the `R2_*`
repository secrets; unset, they keep Stella's values. Signing needs your own
Apple Developer ID, Windows code-signing certificate and Linux update key. The git runtime
objects are content-addressed and pinned by sha256 in
`launcher/macos/Sources/StellaLauncher/Support.swift`; copy the two objects from
`https://dl.stella.sh/git-runtime/objects/` into
your bucket. Run `build-native-helpers.yml` and `build-stella-browser.yml` once
to fill `native-helpers/` and `stella-browser/`.

### 1.9 The website (optional)

`packages/website` is a Next.js app that runs on Cloudflare Workers through
OpenNext (`@opennextjs/cloudflare`). It is not needed for chat. It serves
downloads and install scripts, the web chat, the interactive map behind the
`map` tool's cards, the sign-in landing page and the billing return page.

`NEXT_PUBLIC_*` values are inlined at build time, so export them in the shell
that builds:

| Var | Value |
|---|---|
| `NEXT_PUBLIC_STELLA_BACKEND_URL` | your backend |
| `NEXT_PUBLIC_STELLA_SITE_URL` | the site's own origin |
| `NEXT_PUBLIC_STELLA_RELEASES_URL` | your releases bucket's public base |
| `NEXT_PUBLIC_TURNSTILE_SITE_KEY` | optional (Part 2) |
| `NEXT_PUBLIC_GOOGLE_MAPS_BROWSER_KEY` | optional (Part 2) |
| `NEXT_PUBLIC_GOOGLE_ADS_ID`, `NEXT_PUBLIC_GOOGLE_ADS_DOWNLOAD_LABEL`, `NEXT_PUBLIC_GOOGLE_ADS_SIGNUP_LABEL` | optional: your Google Ads tag and conversion labels. Unset, no Google tag loads |

The web chat is built from `packages/desktop-rune` in the same step and prefers
`VITE_STELLA_BACKEND_URL` / `VITE_TURNSTILE_SITE_KEY` over the `NEXT_PUBLIC_*`
values; unset them, or set them to the same values.

```bash
cd packages/website
bun run cf:build
bun run cf:deploy
```

That deploys the top-level Worker in `wrangler.jsonc` (`stella-website-dev`) to
`https://stella-website-dev.<sub>.workers.dev`. For prod, use `--env production`
on the secret and `bun run cf:deploy -- --env production` (`stella-website-prod`),
and put your own domain in its `routes`. Don't run `deploy:dev` or
`deploy:production`: those scripts build with Stella's values.

Then set the other **Website** rows of the identities table (1.2) to the same
origin: cloud-builder's `STELLA_WEBSITE_URL`, the desktop's `VITE_STELLA_WEB_URL`
and mobile's `EXPO_PUBLIC_STELLA_SITE_URL`. cloud-builder trusts that origin
for browser sign-in and the web chat.

### 1.10 Your own mobile app (optional)

Needs an Expo account, an Apple Developer account (iOS) and a Google Play
developer account (Android). `packages/mobile/app.json` stays Stella's: it is an
OTA native input (`DEPLOY.md`, Mobile), so don't edit it. `app.config.ts` layers
the **Mobile app** rows of the identities table (1.2) over it from the
environment; with none of them set the resolved config is exactly `app.json`.

1. `bunx eas init` (from `packages/mobile`) creates your EAS project; note its id.
   Answer no if it offers to write the id into `app.json`.
2. In `eas.json`, put the identity env in every build profile's `env`, next to
   your backend:

   ```json
   "env": {
     "EXPO_PUBLIC_STELLA_BACKEND_URL": "https://stella-v2-cloud-builder-prod.<sub>.workers.dev",
     "EXPO_PUBLIC_STELLA_SITE_URL": "https://<your website>",
     "EXPO_PUBLIC_STELLA_AUTH_URL": "https://<your STELLA_AUTH_URL, if any>",
     "STELLA_MOBILE_OWNER": "<expo account>",
     "STELLA_MOBILE_SLUG": "<slug>",
     "STELLA_MOBILE_EAS_PROJECT_ID": "<project id>",
     "STELLA_MOBILE_APPLE_TEAM_ID": "<team>",
     "STELLA_MOBILE_IOS_BUNDLE_ID": "com.example.assistant",
     "STELLA_MOBILE_ANDROID_PACKAGE": "com.example.assistant",
     "EXPO_PUBLIC_STELLA_MOBILE_SCHEME": "example-assistant",
     "EXPO_PUBLIC_PLAY_INTEGRITY_PROJECT_NUMBER": "<your project number, or delete>"
   }
   ```

   Replace or delete `submit.*.ios.ascAppId`. Export the same `STELLA_MOBILE_*`
   and `EXPO_PUBLIC_*` values in your shell (or `.env.local`) for `eas update`,
   `expo` and `scripts/publish-ota.sh`, which read the config outside a build
   profile. `STELLA_MOBILE_ANDROID_PACKAGE` also tells `publish-ota.sh` which
   Play app to look up.
3. Check it: `bunx expo config --type public --json` shows your owner, slug,
   `updates.url`, bundle id, app group and package.
4. On cloud-builder set `STELLA_MOBILE_SCHEME` to your scheme, and for Apple
   sign-in and App Attest `APPLE_APP_BUNDLE_IDENTIFIER` and
   `APPLE_APP_ATTEST_TEAM_ID`.
5. Build with `bunx eas build --profile production`. Push notifications go
   through Expo's push service with the APNs and FCM credentials in your EAS
   project; the backend needs no key for them.

## Part 2: optional providers

Each row is off until its keys are set; the feature then says it is not set up.
Secrets go on **cloud-builder** unless noted.

| Feature | Keys | Provider | Without it |
|---|---|---|---|
| Owner mode (one owner, devices join by pairing code; 1.6) | var `STELLA_OWNER_MODE = "1"` on **cloud-builder** and **model-gateway**; optional `STELLA_OWNER_MODE_SIGN_IN` (`email`, `social`, comma-separated) re-opens those sign-in methods; `STELLA_CLOUD_AGENT_MONTHLY_HOURS`, `STELLA_CLOUD_AGENT_MAX_CONCURRENT` | none | Off: a multi-user server with the sign-in methods you set up (1.6). Push notifications are off in owner mode |
| Billing (plans, limits, Stripe checkout) | `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` (webhook URL `<backend>/api/stripe/webhook`), `STRIPE_PRICE_PLUS`, `STRIPE_PRICE_PRO`, `STRIPE_PRICE_MAX` (monthly USD prices whose amounts match the catalog; give each plan its own product named after it, like "Stella Plus", since Checkout, invoices and receipts show the product's name). Prices, budgets and per-plan limits come from `packages/contracts/billing-plans.ts`, not secrets | Stripe | Billing is off: every account is Max, unlimited, and may use cloud containers; checkout says billing isn't set up. Setting any one of `STRIPE_SECRET_KEY`, `STRIPE_PRICE_PLUS`, `STRIPE_PRICE_PRO`, `STRIPE_PRICE_MAX` turns billing on, and then all four must be set or turns are refused. With billing on, Free can't start cloud containers (cloud agents, Claude Code in the cloud); paid plans can. Refused callers get `subscription_required` (403) |
| Email sign-in (magic links) | var `STELLA_EMAIL_FROM` on a domain enabled for Email Sending (see 1.6); or, instead or as a fallback, `RESEND_API_KEY`, `RESEND_FROM`; optional `STELLA_EMAIL_LOGO_URL` | Cloudflare Email Service (Resend fallback) | Magic links answer 503 "Email sign-in isn't set up" |
| Google / Apple sign-in | see 1.6 | Google, Apple | The provider isn't offered |
| Opening private canvas links in a browser | `CANVAS_SHARE_VIEW_SECRET` (`openssl rand -hex 32`): the same value on **cloud-builder** (every env that writes to the share bucket) and on **canvas-share** | none | Canvases still get private links and show in the app, but a private link opens nowhere else (the share domain shows its "private" page) until it is made public |
| Web search tool | `STELLA_WEB_SEARCH` (1.3): `openrouter` uses `OPENROUTER_API_KEY` (owner mode's default when it is set); `cloudflare` uses cloud-builder's `AI` binding and [Cloudflare's Web Search API](https://developers.cloudflare.com/web-search/) through your account's `default` AI Gateway, paid from AI Gateway credits (optional vars `AI_GATEWAY_ID`, `WEB_SEARCH_PROVIDER`: `exa` default, `ceramic`, `linkup`) | OpenRouter web plugin; Cloudflare Web Search API: Exa ($7 per 1,000 searches; Ceramic $0.25, Linkup $5) | Owner mode with no key: the tool says web search isn't set up; Claude Code and Codex agents use their own search. `cloudflare` with no credits: "WebSearch failed (402)" |
| Image, video, speech, transcription and 3D generation (`stella-media`, `image_gen`) | `FAL_KEY` | fal.ai: the models in `packages/contracts/media-models.ts` (GPT Image 2.5 Flare, MiniMax H3 Max, Gemini 3.8 Flash TTS for generated speech, ElevenLabs Scribe v2, Tripo P2) | 503 "Media generation is not configured yet" |
| Music (`stella-media`, the Music app) | `BLUEMETAL_API_KEY` (a [BlueMetal](https://bluemetal.ai) API key); optional `BLUEMETAL_WEBHOOK_SECRET` (the account's webhook secret) so songs arrive by webhook instead of polling | BlueMetal | 503 "Media generation is not configured yet" |
| Read-aloud (TTS) | `OPENROUTER_API_KEY`; the OpenAI read-aloud voice uses `OPENAI_API_KEY` | Speechify Simba 3.5 (voice Beth) on OpenRouter; OpenAI | 503 "read-aloud is not configured yet" |
| Realtime voice | `OPENAI_API_KEY` | OpenAI Realtime | Unavailable (users can still bring their own xAI / Inworld keys on desktop) |
| Dictation | Live streaming: `META_MODEL_API_KEY` (Meta Muse realtime). Record-then-transcribe: `OPENROUTER_API_KEY` (cloud-builder's own copy); optional var `STELLA_DICTATION_MODEL` (default `elevenlabs/scribe-v2`) | Meta Model API, OpenRouter | With only the OpenRouter key, signed-in users dictate record-then-transcribe (no live text). With neither, desktop users are asked for their own OpenRouter key on their first mic press; it stays on their computer |
| Image description in chat | `GOOGLE_AI_API_KEY` on **model-gateway** | Google AI Studio | That model call fails |
| Other managed models | `FIREWORKS_API_KEY`, `DEEPSEEK_API_KEY`, `XAI_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `META_MODEL_API_KEY` on **model-gateway** | as named | Only models routed to that provider fail ("The model provider is not configured"); the defaults use OpenRouter |
| ChatGPT sign-in for agents | `OWNER_SECRETS_KEK` (`openssl rand -base64 32`), `OAUTH_STATE_SECRET` (`openssl rand -hex 32`) | OpenAI (the user's own ChatGPT plan) | "Engine connections aren't configured yet" |
| Integrations store | `COMPOSIO_API_KEY` (optional `COMPOSIO_TOOL_ROUTER_URL`); the catalog is loaded through the admin API (`STELLA_ADMIN_API_SECRET`) | Composio | No store integrations |
| X connector | `X_CLIENT_ID`, `X_CLIENT_SECRET`, `OAUTH_STATE_SECRET` | X | Unavailable |
| GitHub projects | `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY`, `GITHUB_APP_SLUG`, `GITHUB_APP_CLIENT_ID`, `GITHUB_APP_CLIENT_SECRET`, `GITHUB_WEBHOOK_SECRET`, `OAUTH_STATE_SECRET` | GitHub App | Unavailable |
| Stella Crew (tag Stella in Slack) | `SLACK_CLIENT_ID`, `SLACK_CLIENT_SECRET`, `SLACK_SIGNING_SECRET`, `OAUTH_STATE_SECRET`; create the Slack app from `workers/cloud-builder/slack/app-manifest.*.json` with your auth domain (see `workers/cloud-builder/slack/README.md`); workspaces install through `<auth>/api/slack/install` | Slack app (OAuth v2, Events API) | The `/api/slack/*` routes answer that Slack isn't set up |
| Desktop OAuth connectors that exchange tokens on the server (Google Workspace, Box, Microsoft, Atlassian, ...) | `NATIVE_OAUTH_CLIENTS_JSON` (`{"<provider>": {"clientId": "...", "clientSecret": "..."}}`); desktop client ids can be overridden with `STELLA_NATIVE_OAUTH_<ID>_CLIENT_ID`. Providers that only allow https redirects use `<STELLA_WEB_URL>/oauth/<provider>/callback`, which `packages/website` doesn't serve (1.2) | each provider | Those connectors aren't offered |
| Maps tool | `GOOGLE_MAPS_SERVER_API_KEY` (Places API (New) + Directions); the card's interactive view also needs `NEXT_PUBLIC_GOOGLE_MAPS_BROWSER_KEY` on the **website** | Google Maps Platform | The `map` tool says maps aren't set up |
| Captcha on web magic-link sign-in | `TURNSTILE_SECRET_KEY`; site key in `VITE_TURNSTILE_SITE_KEY` (desktop web build), `NEXT_PUBLIC_TURNSTILE_SITE_KEY` (website) and the cloud-builder var `TURNSTILE_SITE_KEY` (the check on held-back email links, `/api/auth/link/check`, whose widget hostnames must include your auth host) | Cloudflare Turnstile | No captcha |
| Mobile app integrity | `APPLE_APP_ATTEST_TEAM_ID`, `GOOGLE_PLAY_INTEGRITY_SERVICE_ACCOUNT_JSON` (+ `EXPO_PUBLIC_PLAY_INTEGRITY_PROJECT_NUMBER`); `STELLA_APP_INTEGRITY_MODE` = `enforce` / `off` | Apple App Attest, Google Play Integrity | Off |
| Admin API (test accounts, integrations catalog, billing tools) | `STELLA_ADMIN_API_SECRET`; test accounts also need var `STELLA_TEST_ACCOUNTS=1` (dev only). In `env.production`, `ADMIN_ACCESS_TEAM_DOMAIN` and `ADMIN_ACCESS_AUD` name the Cloudflare Access application whose JWT admin also requires: set them to your own Access app, or set both to `"off"` for bearer-only | none | Admin routes answer 503 |
| Ops relay probe | `STELLA_RELAY_PROBE_SECRET` on **model-gateway** | none | No probe |
| Gateway alerts | `STELLA_ALERT_WEBHOOK_URL` on **model-gateway** | any webhook | No alerts |
| Telemetry lake | sink and pipeline per `infra/telemetry/README.md`; desktop `STELLA_TELEMETRY_ENDPOINT` | Cloudflare Pipelines, R2 Data Catalog | Events are accepted and not stored |
