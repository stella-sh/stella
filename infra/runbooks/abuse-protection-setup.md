# Abuse protection: external setup runbook

This is a self-contained checklist for configuring everything the abuse-protection code in this repo needs outside the codebase: Cloudflare resources and secrets, cloud-builder Worker settings, Turnstile, Apple App Attest, Google Play Integrity, and client build variables. It assumes no prior context.

The original setup was done on Convex; the settings moved to the cloud-builder Worker in phase 10.

Design background lives in the maintainer's `~/Documents/stella-abuse-protection-proposal.md` (not in the repo). This runbook is enough on its own to do the setup.

## 0. Inventory of environments

| Thing | Dev | Production |
| --- | --- | --- |
| Backend (cloud-builder Worker, `workers/cloud-builder/wrangler.jsonc`; auth and integrity routes under `/api/auth/*`) | `https://stella-v2-cloud-builder-dev.fromyou.workers.dev` (default env); a second dev env `bn118` = `stella-v2-cloud-builder-basic-nightingale-118` | `https://stella-v2-cloud-builder-prod.fromyou.workers.dev` (`--env production`) |
| Model gateway Worker (`workers/model-gateway/wrangler.jsonc`) | `stella-v2-model-gateway-dev` (default env) | `stella-v2-model-gateway` (`--env production`) |
| iOS app | bundle id `com.stella.mobile` (the Rune phone app, `packages/mobile-rune` on `rune/mobile-p2p`) | same |
| Android app | package `com.fromyou.stella` | same |
| Website (Next) | `packages/website`, deployed at the Stella site (default `https://stella.sh`) | same |

Tools: `bunx wrangler` (Cloudflare), Xcode for the phone app.

To see what is currently set: `bunx wrangler secret list` and `bunx wrangler secret list --env production` inside each worker directory. Plain (non-secret) settings are `vars` in each worker's `wrangler.jsonc`.

## 1. Cloudflare: KV namespaces

The KV ids are already filled in both configs; this section only matters for a new environment.

- `workers/model-gateway/wrangler.jsonc`: `ASN_POLICY`.
- `workers/cloud-builder/wrangler.jsonc`: `ASN_POLICY` (default, `bn118`, `production`).

Create a namespace with `bunx wrangler kv namespace create <BINDING> [--env <env>]` in the worker directory and paste the returned id.

What they hold: `ASN_POLICY` is an optional override map, key = decimal ASN number, value = one of `hosting | vpn | residential | mobile | edu | unknown`; leave it empty unless the built-in classifier misclassifies a network.

## 2. Model gateway settings

Run in `workers/model-gateway`, once without `--env` and once with `--env production`:

| Setting | Kind | Value |
| --- | --- | --- |
| `STELLA_RELAY_PROBE_SECRET`, provider API keys (`OPENROUTER_API_KEY`, `FIREWORKS_API_KEY`, `DEEPSEEK_API_KEY`, `XAI_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GOOGLE_AI_API_KEY`, `META_MODEL_API_KEY`) | secret | already set |
| `STELLA_ALERT_WEBHOOK_URL` | secret, optional | A Slack-compatible incoming-webhook URL (the body is `{ "text": ... }`). Owner enforcement status changes post here. Skip to disable. |
| `CAPABILITY_JWKS` | var | Public keys of cloud-builder's `CAPABILITY_SIGNING_KID` (ES256) and `CAPABILITY_HYBRID_SIGNING_KID` (ES256+ML-DSA-44) for that environment, split across `CAPABILITY_JWKS` and `CAPABILITY_JWKS_<NAME>` vars (each at most 5 KiB; merged, and a kid listed twice refuses all). Already set in `wrangler.jsonc`. |

```sh
bunx wrangler secret put STELLA_ALERT_WEBHOOK_URL
bunx wrangler secret put STELLA_ALERT_WEBHOOK_URL --env production
```

A new signing key comes from `bun scripts/generate-capability-keys.mjs capability <kid>` (prints the hybrid secret for cloud-builder's `CAPABILITY_HYBRID_SIGNING_KEY` and the entry for `CAPABILITY_JWKS`); DEPLOY.md's hybrid token rollout says in which order they go live.

## 3. Cloudflare Turnstile (web and desktop)

Turnstile protects magic-link sign-in for the website and the embedded `/chat` app. The desktop app signs in through the website in the person's own browser (`/sign-in?app=…`), so the website's widget covers it. Older desktop apps still load `/challenge` themselves. Mobile may use the hosted check or native attestation. For older apps that support neither on this deployment, the emailed app link opens a browser check.

1. Cloudflare dashboard → Turnstile → Add widget. Mode: **Managed**. Hostnames: the website host (e.g. `stella.sh`) and any preview hosts. The desktop app opens the hosted pages `https://<website>/sign-in` and `/challenge` in the system browser, so the website host covers desktop too.
2. Copy the **site key** (public) and **secret key**.
3. Cloud builder (each env): `bunx wrangler secret put TURNSTILE_SECRET_KEY [--env production]`. When unset, Turnstile verification is off.
4. Client builds (public site key):
   - Website: `NEXT_PUBLIC_TURNSTILE_SITE_KEY` in the website build's env (`packages/website/scripts/deploy-stella.sh` for Stella). The website build also forwards it to the embedded chat app as `VITE_TURNSTILE_SITE_KEY`.
   - Desktop: `VITE_TURNSTILE_SITE_KEY` in `packages/desktop-rune/.env` (or the environment), read at startup (`packages/desktop-rune/host/services/ui-env.ts`); it turns on answering the model gateway's step-up checks, which open `/challenge` in the system browser. Optionally `STELLA_WEB_URL` / `VITE_STELLA_WEB_URL` if that page is not at the default `https://stella.sh`. Desktop sign-in needs no key: it happens on the website. The backend's `STELLA_WEBSITE_URL` (default `https://stella.sh`) is where it sends the desktop to sign in.
   Direct magic-link sends need a verified proof when a verifier is enabled. The app handoff and signed Slack linking flow can defer that check as described below.
5. Cloud builder (each env): the **site key** as the plain var `TURNSTILE_SITE_KEY` (`wrangler.jsonc` sets Stella's for dev and production). Sign-in emails for older apps that cannot solve the challenge before sending point to `<auth host>/api/auth/link/check`. That page shows this widget and opens the real sign-in link only after a solved check. The widget's hostnames must cover the auth host (`stella.sh` covers `auth.stella.sh` and `auth-dev.stella.sh`; a `workers.dev` auth host needs its own entry, or Cloudflare's test keys). With Turnstile enabled but its public key missing, deferred sends fail closed. Configure both keys together.

## 4. Cloud builder settings

Run in `workers/cloud-builder`: `bunx wrangler secret put NAME` (dev) and `bunx wrangler secret put NAME --env production`. Non-sensitive values may instead go in the env's `vars` in `wrangler.jsonc`. USD values are plain numbers.

### 4.1 Required (`workers/cloud-builder/src/billing/plans.ts` throws on first use without them)

| Variable | Purpose |
| --- | --- |
| `STRIPE_SECRET_KEY`, `STRIPE_PRICE_PLUS`, `STRIPE_PRICE_PRO`, `STRIPE_PRICE_MAX` | Billing on; all four or none |
| `STELLA_ADMIN_API_SECRET` | Bearer for the `/api/admin/*` routes |

Plan prices, budgets (Free's one-time allowance and its email-only share included) and per-plan limits, cloud containers among them, are the catalog in `packages/contracts/billing-plans.ts`. `BUILDER_SERVICE_SECRET`, `CAPABILITY_SIGNING_KEY` and `CAPABILITY_SIGNING_KID` are wiring the Worker already requires.

### 4.2 Optional with defaults

| Variable | Default | Meaning |
| --- | --- | --- |
| `STELLA_TIER_CEILING_FREE_HOURLY_USD` / `STELLA_TIER_CEILING_FREE_DAILY_USD` | `100` / `1000` | Global Free spend breakers |
| `STELLA_TEST_ACCOUNTS` | unset = disabled | `1` (a dev `var`) enables admin-minted `@test.stella.local` sessions; never set it on production |
| `TURNSTILE_SECRET_KEY` | unset = OFF | See section 3. Verify a supplied token server-side; app/version/origin labels are not proof. |
| `TURNSTILE_SITE_KEY` | unset = held-back legacy emails can't be sent | Public site key for the check on `/api/auth/link/check` (section 3, step 5) |
| `STELLA_TURNSTILE_STEP_UP` | unset = OFF | `1` also turns on the model gateway's step-up challenges (`owner-store/domains/abuse.ts`); needs `TURNSTILE_SECRET_KEY` |
| `STELLA_APP_INTEGRITY_MODE` | `enforce` if any platform setting is present, else `off` | See section 6; set `off` on dev |
| `STELLA_APP_ATTEST_ALLOW_DEVELOPMENT` | unset | `1` accepts App Attest's development environment (debug builds on real iPhones); dev only |
| `STELLA_PLAY_INTEGRITY_ALLOW_UNRECOGNIZED` | unset | `1` accepts Play verdict `UNRECOGNIZED_VERSION` (builds not installed from Play); dev only |
| `APPLE_APP_ATTEST_TEAM_ID` | unset | Section 6 |
| `APPLE_APP_BUNDLE_IDENTIFIER` | `com.stella.mobile` | Section 6 |
| `GOOGLE_PLAY_INTEGRITY_SERVICE_ACCOUNT_JSON` | unset | Section 6 |

### 4.3 Recommended per deployment

Dev: `STELLA_APP_INTEGRITY_MODE=off`; leave `TURNSTILE_SECRET_KEY` unset unless testing Turnstile (with it unset, step-up challenges are skipped too, since nothing could answer them; suspension and sign-in requirements still apply); set the required values in 4.1.

Production: `TURNSTILE_SECRET_KEY` is set (widget "Stella web and desktop", site key `0x4AAAAAAElT6LwLa_VHN9Qq`, hostname `stella.sh`). App integrity is off until `APPLE_APP_ATTEST_TEAM_ID` and `GOOGLE_PLAY_INTEGRITY_SERVICE_ACCOUNT_JSON` are both set; until then app handoffs without a verified pre-send proof use the emailed browser check. Setting only one of them turns enforce mode on for both platforms and refuses the other platform's mobile clients.

## 5. Deploy order

1. Cloud builder: settings (section 4), then `bun run deploy:dev` / `bun run deploy:production` in `workers/cloud-builder`. The integrity tables (`integrity_nonces`, `app_attest_keys`) live in D1 (`migrations/0005_auth.sql`). Apply `0040_auth_mail_admissions.sql` before this worker: both magic-link send routes and Slack linking use the same atomic recipient and network budget. Only deferred mail also consumes a separate deployment-wide rolling budget.
2. Model gateway: settings (section 2), then `bunx wrangler deploy` (and `--env production`).
3. Website with `NEXT_PUBLIC_TURNSTILE_SITE_KEY`.
4. Desktop build with `VITE_TURNSTILE_SITE_KEY`.
5. Mobile build (section 6).

## 6. Mobile app integrity (Apple App Attest, Google Play Integrity)

The mobile app never uses Turnstile. It proves it is Stella's unmodified app on a real device when it asks for a magic link. Server code: `workers/cloud-builder/src/auth/integrity.ts`. Client: `packages/mobile-rune/ui/native/app-integrity.ts` (on `rune/mobile-p2p`).

### 6.1 Apple

1. Apple Developer portal → Certificates, Identifiers & Profiles → Identifiers → App ID `com.stella.mobile` → enable the **App Attest** capability. Regenerate the provisioning profiles.
2. The entitlement `com.apple.developer.devicecheck.appattest-environment = production` is already in `packages/mobile-rune/ios/StellaRune/StellaRune.entitlements`.
3. Cloud builder (prod, and dev if you test on real devices): `APPLE_APP_ATTEST_TEAM_ID=<10-character Team ID>`. Find it in the developer portal membership page.
4. Dev only: `STELLA_APP_ATTEST_ALLOW_DEVELOPMENT=1` so debug builds on real iPhones (which attest in Apple's development environment) are accepted.
5. Nothing else is needed on Apple's side; App Attest has no server API. The backend verifies the attestation certificate chain against Apple's root and tracks the assertion counter itself.

### 6.2 Google

1. Google Play Console → the app `com.fromyou.stella` → **App integrity** → Play Integrity API → **Link a Google Cloud project** (create one if needed). Note the numeric **project number**.
2. Google Cloud console, that project → APIs & Services → enable **Google Play Integrity API**.
3. IAM → **Create a service account** (any name, no roles are required for decoding tokens; the linked project is what authorizes it). Create a **JSON key** and download it.
4. Cloud builder (prod, and dev if testing on real Android devices): `GOOGLE_PLAY_INTEGRITY_SERVICE_ACCOUNT_JSON=<the entire JSON key file contents>` (single line is fine; `\n` inside `private_key` is handled).
5. The Rune phone app does not send a Play Integrity proof on Android yet, so Android sign-in carries no proof until it does.
6. Only builds installed through Google Play (internal testing track is enough) get the `PLAY_RECOGNIZED` verdict. For sideloaded dev builds set `STELLA_PLAY_INTEGRITY_ALLOW_UNRECOGNIZED=1` on the dev deployment.

### 6.3 Behaviour to expect

- iOS Simulator and Android emulators cannot produce proofs. A dev deployment with neither verifier configured accepts sign-in without a challenge. Test configured proof paths on an isolated dev Preview with matching Turnstile test keys, never on production.
- First sign-in on a device attests a new App Attest key (stored server-side in `app_attest_keys`); later sign-ins send assertions with an increasing counter. If the server loses the key the client re-attests automatically (`integrity_key_unknown`).
- Nonces come from `POST {backend}/api/auth/integrity/challenge` (`{ "purpose": "magic-link" }`), last 5 minutes, and are single-use.

## 7. Cloudflare zone hardening (recommended, not code)

Both Workers are on `workers.dev`, so zone-level WAF, Bot Fight Mode, and rate-limiting rules currently protect nothing. Recommended: custom domains on the Stella zone for the two Workers (wrangler `routes` with `custom_domain: true`), then enable Bot Fight Mode and add a rate-limiting rule on `/api/auth/link/send`. This requires DNS changes and is the maintainer's call.

## 8. Verification after setup

With the cloud-builder URL as `$BACKEND` and the admin bearer as `$ADMIN`. Admin routes take an owner id (email lookup returns with auth). In production, use `https://auth.stella.sh` and also send the Cloudflare Access service token (`-H "CF-Access-Client-Id: $STELLA_CF_ACCESS_CLIENT_ID" -H "CF-Access-Client-Secret: $STELLA_CF_ACCESS_CLIENT_SECRET"`); see DEPLOY.md, "Production admin API".

```sh
# Admin lookup
curl -s -H "authorization: Bearer $ADMIN" "$BACKEND/api/admin/owners/lookup?ownerId=$OWNER"

# Suspend and clear an owner; the gateway KV entry appears within seconds
curl -s -X POST -H "authorization: Bearer $ADMIN" -H "content-type: application/json" \
  -d '{"ownerId":"'"$OWNER"'","status":"suspended","reason":"manual test"}' "$BACKEND/api/admin/owners/enforcement"
curl -s -X POST -H "authorization: Bearer $ADMIN" -H "content-type: application/json" \
  -d '{"ownerId":"'"$OWNER"'","status":"ok","reason":"cleared"}' "$BACKEND/api/admin/owners/enforcement"

# Highest risk scores (optional &status=challenged|throttled|suspended)
curl -s -H "authorization: Bearer $ADMIN" "$BACKEND/api/admin/owners/top?limit=20"

# App-integrity challenge issues a nonce
curl -s -X POST -H "content-type: application/json" -d '{"purpose":"magic-link"}' "$BACKEND/api/auth/integrity/challenge"
```

Expected client behaviour once everything is set: website magic-link sign-in (including desktop sign-in, which happens there) shows a Turnstile widget (usually invisible); a mobile magic link on a real device sends with no visible step; a curl to `/api/auth/link/send` without a token or proof is refused with `integrity_required`. There is no anonymous sign-in: `/api/auth/sign-in/anonymous` is a 404, and a leftover anonymous token is refused (401) by cloud-builder and the gateway.

## 9. Things intentionally not done in code

- Turnstile widget, Apple capability, Play Console linkage, and the service account are created outside the repo (sections 3 and 6).
- Zone-level hardening (section 7) is pending and needs DNS decisions.
