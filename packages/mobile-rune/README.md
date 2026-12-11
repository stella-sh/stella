# Stella Mobile on Rune

The phone app on Stella's own UI engine. The desktop's Rune engine draws everything (Metal on iOS, Vulkan on Android) and runs the same TypeScript/JSX UI as desktop in-process, in JavaScriptCore on iOS and V8 on Android. Text inputs are the platform's own views, `UITextView`/`UITextField` and `EditText`, placed over the boxes Rune lays out. Rune never draws a text field, so selection, the loupe, dictation, autocorrect, IME, autofill and the spacebar trackpad all stay native.

## Layout

| Path | What it is |
|---|---|
| `engine/` | Crate `stella-mobile-engine`. It includes the desktop engine's modules (`../../desktop-rune/engine/src`) via `#[path]`, adds `src/mobile/*`, and exposes the C API `sme_*` (`include/stella_mobile_engine.h`; JNI on Android). |
| `ios/StellaRune/` | The Swift shell. **`RuneView`**: `CAMetalLayer` and a 120 Hz `CADisplayLink`, with touches sent to `sme_touch`. **`JSRuntime`**: JavaScriptCore on its own thread, with `__native` providing timers, fetch, WebSocket, storage and files. **`NativeFields`**: the UIKit fields. **`Pickers`**: the photo and file pickers. **`DebugDriver`**: dev-only automation. |
| `android/` | The Kotlin shell, on branch `rune/mobile-android`. |
| `js/` | Builds the bundle. `build.ts` produces an iife for JSC/V8 from the desktop host bridge, reconciler and DOM shim plus the shared desktop UI. `replace/<path>` stands in for `packages/desktop-rune/<path>`. |
| `ui/` | Phone-only UI. **`PhoneRoot`** handles the safe area and keyboard. **`phone/PhoneChrome`** holds the glass top bar, the tab bar (Chat, Schedule, Apps, Files), the tab pages and the drawers. **`Probe`** is a first-light screen. |

## Build and run (iOS Simulator)

```sh
packages/mobile-rune/scripts/build-ios.sh [--skip-engine] [--skip-js] [--dist]
```

- Dev builds use the dev backend and include the debug driver. `--dist` uses prod.
- A cold engine build takes about 11–25 minutes. It uses `CARGO_TARGET_DIR=~/projects/.rune-target-mobile`.
- The engine links Hermes (native HTML pages' scripts) from static libraries the script builds once per target with `packages/desktop-rune/engine/jsvm/hermes/build-hermes.ts` into `~/.cache/stella-hermes` (a few minutes; needs access to the pinned Hermes fork).
- Inline HTML views draw natively (`<htmlpage>`). `STELLA_INLINE_HTML_SLEEP=0` keeps every page awake instead of sleeping off-screen ones; `STELLA_NATIVE_HTML=0` shows them in WebViews instead (the fallback for pages the engine refuses).
- Launch environment variables (via `SIMCTL_CHILD_*`):
  - `STELLA_PHONE_UI=probe|desktop` picks the probe screen or the plain desktop layout.
  - `STELLA_OTT=<token>` signs in. Mint the token with `.agents/skills/verify-stella/scripts/mobile-test-session.mjs`.
- Typecheck with `bun scripts/typecheck.ts`.
- Dev builds poll `Documents/driver.txt`, one command per line: `tap?x=&y=`, `drag?…`, `type?text=`, `key?name=return`, `dark?on=0|1`, `perf?start=L` / `perf?stop=L`, `open`, `shot?name=` (the screen to `Documents/shot-<name>.png`).
- Launch and catch-up timing: `STELLA_TRACE=1` writes `Documents/marks.json` (ms after process start; each mark also gets a `.frame` mark when it reached the screen): `chat.ready`, the cloud readiness phases (`cloud.shell-live`, `cloud.cache-read`, `cloud.identity-confirmed`, `cloud.socket-ready`…) and every request and socket frame as `net.*`. `STELLA_NET_DELAY_MS=<ms>` holds each request and socket frame that long (a phone's round trip on the sim's fast network); `STELLA_NET_SUSPEND_DROP=1` kills every open socket without a close when the app is hidden, as iOS does to a suspended app. `chat.tail <count> <text>` marks each time the newest message shown changes, so a catch-up's end is the `.frame` of the mark carrying the last message's text. `STELLA_TRACE_UNTIL_MS=<ms>` records JS task times for that long as `Documents/jstrace-catchup.json` instead of stopping the launch recording at `chat.ready` (a cached chat is ready long before it has caught up). Real iPhones run JavaScriptCore without its JIT: add `SIMCTL_CHILD_JSC_useJIT=0` when timing JS on the sim.
- `STELLA_NET_LEDGER=1` counts every byte the JS sends and receives, per host and path and per socket frame kind (live views by name), and writes `Documents/net-ledger.json` every 10 s (`minutes`: per-minute totals). It is what found the agent lists sent whole on each change (2026-12).
- Don't use `simctl openurl` on a running app. iOS shows an "Open in …?" prompt that blocks input until the sim reboots.

## TestFlight

```sh
packages/mobile-rune/scripts/package-ios.sh --profile <App Store .mobileprovision> [--identity <sha1>] [--keychain <path>] \
  [--upload --api-key <id> --api-issuer <id> --p8 <AuthKey.p8>]
```

A prod device build as `com.stella.rune` ("Stella Rune", App Store Connect app 6840196600, internal group "Internal"), so it installs beside the RN app (`com.stella.mobile`). The App ID (55G4MUD75V) has the Push Notifications capability, so the App Store profile ("Stella Rune App Store", XDN29UCK8T since 2026-11-29) grants `aps-environment` = production and the build signs it in. It has no Sign in with Apple capability: Apple sign-in uses Apple's web sign-in (the backend verifies native Apple tokens against `com.stella.mobile` only). The build number defaults to the UTC time (`yymmddHHMM`).

### Before each TestFlight

- **Long session:** `scripts/session-ios.sh <sim udid> 10` on a development build with a real chat in `Documents/replay.json` (`js/replay.ts`). Ten minutes of messages arriving, eight tasks animating the top mascot, and every minute a scroll up, a jump back to the latest, a send and a dictation. It fails when a later minute costs clearly more than the first ones (GPU or CPU per frame, offscreen layer passes, memory still climbing).
- **Scroll up, jump, still smooth:** the same run covers it: the minutes after each jump must cost what the first did. Offscreen layer passes stay near 0 with the working indicator and the mascot animating; a spinning mark that draws a pass per sparkle again is the regression this caught (2026-11-30).

## Over-the-air JS updates

A store or TestFlight binary can take a newer `app.js` (and its `assets/`) without a new binary: `ios/StellaRune/Ota.swift`, `android/.../Ota.kt`, published by `scripts/ota.ts`.

- **Only for its own native side.** Each build writes `ota-base.json` beside the baked `app.js`: the native ABI (`bun scripts/ota.ts abi ios|android`, a fingerprint of the engine, the Rune fork pin, the platform shell and its build script, the fonts), the baked `jsVersion` (the JS build's Unix time) and the channel (prod backend → `production`, dev → `development`, any other URL → none). A phone reads only `https://dl.stella.sh/mobile-ota/<channel>/<platform>/<abi>.json`; any Swift, Kotlin, engine or Rune change gives a new ABI, so an OTA never reaches a binary it wasn't built for.
- **Signed.** The pointer is `{manifest, signature, keyId}`; `manifest` is the exact JSON text signed with ECDSA P-256 (`prod-2026-12` for production; `dev-2026-12` is trusted by development builds only). It names each file's path, size and SHA-256 and a `bundleId` over them; files live content-addressed at `mobile-ota/files/<sha256>`. The host is untrusted: a phone checks the signature, platform, channel and ABI, then every byte.
- **Hybrid post-quantum, with a one-way ratchet.** A channel with a hybrid key (`HYBRID_TRUSTED` in `scripts/ota.ts`, `hybridKeys` in Ota.swift / Ota.kt) also gets `hybrid: {alg: "p256+mldsa65", keyId, signature}`: a `packages/contracts/pq-hybrid.ts` signature (label `stella-mobile-ota-pointer`) over the same text whose P-256 half is the channel's existing key and whose other half is ML-DSA-65 (`dev-2026-12-pq` for development; production has none until `prod-2026-12-pq` is made and compiled into a binary). Binaries from before it read only `signature`. A binary that knows the channel's hybrid key verifies `hybrid` whenever it is there (both halves), and after the first valid one it refuses every pointer without one; an OTA bundle then runs only while the pointer it was taken from (kept in `state.json`) still verifies as hybrid for this binary, since a bundle can rewrite that file. The ratchet is recorded before a hybrid pointer is taken (no record, no update), and a ratchet that can't be read counts as engaged. The ratchet is a Keychain item (`sh.stella.rune.ota-ratchet`, kept across reinstalls) on iOS and an AndroidKeyStore alias (`stella-ota-ratchet-<channel>`) on Android: no JS bundle reaches either, and neither an app update nor a reset of `stella-ota/` clears it. iOS verifies ML-DSA with mldsa-native (`ios/Vendor/mldsa-native`, v2.1.0, portable C, `MlDsa65.c`) since CryptoKit has ML-DSA only from iOS 26; Android with BouncyCastle's low-level `MLDSASigner`.
- **Staged atomically, run next launch.** Checks run 3 s after the first content of a baked launch, after an OTA launch passes its trial, and when the app becomes active (at most every 30 min). Files download to `stella-ota/staging-<id>`, are checked, and the folder is renamed into `stella-ota/bundles/<id>` (iOS Application Support, Android `noBackupFilesDir`). The next launch re-checks every file and runs it; only a `jsVersion` above the baked one and the newest seen is taken.
- **Every start runs checked bytes (Android).** `state.json` keeps the whole pointer of every staged bundle, classical or hybrid, and each start of an OTA bundle's JS (a launch, and a reload for a server switch or the error screen's Reload) first verifies that pointer again for this binary (the channel's classical key, or hybrid as its keys and ratchet require) and that it names exactly the recorded files, then reads every file once, checks it against that signed manifest, and hands V8 the very `app.js` bytes it checked (`Ota.Script`), never the path. A reload checks the pointer against the channel's rules as they are then (a channel that turned hybrid-signed since launch refuses a classically signed bundle; ratchet changes and these checks share one lock), and where the channel has a hybrid key a `hybrid` field that is there at all must verify. A record whose pointer doesn't verify (one a build before this kept without a pointer, or an edited one), a staged record that doesn't (it never replaces what runs), an unreadable record, or files that no longer match run the baked bundle (or keep what runs), and nothing is derived from the failed record: the floor stays, and only a pointer signing exactly that bundle at the floor's version may stage it again (it isn't marked bad). The floor and bad list are ordinary state in the app's files, not a rollback-proof anchor: what they stop is an older signed pointer served again. A native update changes the ABI, which starts the OTA state afresh anyway. The baked bundle and `ota-base.json` (ABI, baked jsVersion, channel) are read from the installed APK, not the extracted copies in `files/res`. V8's code cache (bytecode run in place of the source) is used only under a seal: an HMAC under an AndroidKeyStore key over the script's SHA-256, the version code and the cache's SHA-256 (`CodeCache.kt`); a cache without one is deleted and the script compiled from source.
- **Crash-safe.** Every OTA launch is on trial until its UI has been on screen for 2 s. A throw while it evaluates, `bundle.failed` from `js/entry.ts` (start or render failed), no UI 10 s into the foreground, or a death on screen before it passed (found at the next launch) puts the bundle on the bad list for good and starts the baked `app.js` at once, in the same launch. A render error that takes the whole UI down (`StartupGuard`'s "Stella couldn't open", `bundle.failed` with reason `ui-error`) does the same even after the trial passed, since in a long chat it comes after the first frames. The two newest bundles that passed their trial on this phone are kept (`good` and `goodBefore` in `state.json`, with their files): when the running one fails, the next launch runs the newest of them that isn't the failed one (unless a newer bundle was staged meanwhile), not the older baked JS. Production publishes (`scripts/ota.ts`) first run `bun run lint:hooks` (Rules of Hooks over `desktop-rune/ui`, `mobile-rune/ui` and `mobile-rune/js`) and refuse a bundle that fails it.

Publish (from a clean tree at or after the binary's commit, with only JS changes since):

```sh
bun packages/mobile-rune/scripts/ota.ts publish ios --channel production \
  --key <prod-2026-12 private.pem> --native-ref <commit of the TestFlight/store binary>
bun packages/mobile-rune/scripts/ota.ts publish ios --channel production --key … --rollback   # back to the baked bundle
```

It builds a fresh bundle with the prod backend (or takes `--js <dir>`), refuses when native inputs differ from `--native-ref`, signs and checks the manifest, uploads the files and then the pointer with wrangler (`stella-files`), and reads the CDN copy back. Phones see it within about a minute (pointer `max-age=60`, fetched with a per-minute `?m=` key). Development builds take `--channel development --key <dev-2026-12 private.pem> --pq-key <dev-2026-12-pq mldsa65.seed>` (a channel with a hybrid key refuses to publish without `--pq-key`; `keygen-pq --key <the channel's private.pem>` makes one); dev builds also read `STELLA_OTA_BASE`, `STELLA_OTA_WATCHDOG_S`, `STELLA_OTA_SETTLE_S` and `STELLA_OTA=0` from the launch environment. `package-ios.sh` and `build-android.sh --release` print the binary's native ABI and the `--native-ref` to use.

## How native fields work

1. The engine lays out an `<input>` and sends `field` (its style) and `place` (its drawn rect, every time it moves) to the app.
2. Swift keeps a `UITextView` exactly there and reports each edit, selection change, focus change and content height back through `sme_field_event`. TS sees an ordinary Rune input.
3. A UIKit view sits above Metal, so after each change `native::check_covers` picks the element at the field's centre. When another top-level layer covers the field (a tab page, a drawer, a dialog), the engine sends `hideField`, and the field drops the keyboard.
4. Focus requests from TS (the desktop composer focuses itself whenever a chat opens) raise the keyboard only within 1.5 s of a touch, so the app opens with the keyboard down.

## Native bridges

| Bridge | iOS | Android |
|---|---|---|
| Text fields, keyboard, safe area | Done (`NativeFields`, `KeyboardWatch`) | EditText overlay (`rune/mobile-android`) |
| Clipboard, open URL / in-app Safari, share sheet, haptics, badge | Done (`App.command`, `Haptics`) | Done (`MainActivity`: ClipboardManager, Custom Tabs, `ACTION_SEND` through a FileProvider, vibrator haptics) |
| Photo and file pickers (`dialog.openFile`) | Done (`Pickers`: PHPicker and UIDocumentPicker, copied to tmp, answered by rid) | Done (`Pickers.kt`: Photo Picker and `OpenDocument`, each pick copied into `files/picked/<uuid>/` in selection order, answered by rid; one picker at a time; launchers made again with each activity) |
| Push notifications | Done (`Push.swift`, `ui/native/push.ts`). Permission, APNs token exchanged for an Expo push token (the backend sends through Expo, project from `packages/mobile/app.json`), registered at `/api/mobile/push-token`; categories with reminder Done/Snooze and user-ask actions; a tap opens that conversation (a user ask opens its own conversation, urgent email opens that item in Email). Action taps are journaled natively (`push.pending`/`push.ack`) and acknowledged only after `schedules.reminderDone/Snooze` succeeds; a failure leaves a "Couldn't mark it done" notice with Try again and is retried on reconnect, foregrounding and sign-in. Foreground pushes stay silent. A user ask's own answers (buttons the notification service extension adds under `user_ask.<askId>`) are sent by Swift itself (`AskReplies.swift`) to the push's `replyUrl`, in the background with no JS, as 1.0.49 did; the token registers with `USER_ASK_PUSH_CAPABILITY`, a failed or too-late answer leaves "Couldn't send your answer" / "Already answered", and opening the app takes away notifications of asks no longer open. Dev driver `askreply?action=ask.o.0.1&after=8` sends the newest ask notification's answer. Expo sends with the team's APNs key (7DAL55X5H3), which the Expo project holds for `com.stella.rune` and `com.stella.rune.dev` as well as `com.stella.mobile`, so pushes reach this app itself (proven on the simulator with a backend reminder). A simulator that receives pushes must keep simslim's `store` category (`control-stella-ios.sh boot <udid> --except store`). | Done (`Push.kt`, same `push.ts`). FCM token exchanged for an Expo push token, channels per kind, `POST_NOTIFICATIONS` asked when iOS asks, action buttons through a non-exported receiver that boots the app headless. Expo sends FCM *notification* messages, so `StellaMessagingService.handleIntent` draws them itself to keep the actions. The Firebase client config is read from `$STELLA_ANDROID_GOOGLE_SERVICES` or `~/.config/stella-mobile/google-services.json`, outside this public repo; without it the build skips FCM and `push.register` answers `unsupported`. Firebase project `stella-play-integrity-2026` has clients for `com.fromyou.stella` and `com.stella.rune.dev`, and the Expo project holds the FCM V1 key for both. |
| StoreKit 2 (`stella-storefront`) | Done (`Store.swift`, `replace/ui/global/billing/store-checkout.ts`). Like the RN app: no in-app purchase; `Storefront.current` and `Storefront.updates` give the App Store country, and billing checkout sends `source: "ios"` and `appStoreCountry` (the backend offers Stripe checkout only for the US storefront). | Play Billing |
| Dictation and voice | Done (`Mic.swift`, `replace/ui/replace/features/dictation/services/native-microphone.ts`). `AVAudioEngine` capture, 16 kHz mono PCM16 frames to TS as `phone.mic` events, transcribed by the desktop dictation pipeline. Dev launches can set `STELLA_MIC_FILE=<wav>` to feed a file instead of the mic. | `AudioRecord` |
| Sign in with Google/Apple | Done (`SignIn.swift`, `replace/ui/global/auth/native-sign-in.ts`, seam `desktop-rune/ui/global/auth/native-sign-in.ts`). Google: better-auth social sign-in as a native client through the backend's expo-authorization-proxy in `ASWebAuthenticationSession`, OTT redeemed in TS. Apple: `ASAuthorizationController` with a hashed nonce, identity token to `signIn.social`; falls back to Apple's web sign-in where the device has no Apple Account. | Google: the desktop's browser handoff (`/api/auth/desktop-social/start`, Google in a Custom Tab, the request polled and its session claimed). Apple isn't offered. |
| Stella Views (psychoscript) | Done. Views run in the engine like on the desktop: `engine/src/views.rs` (included by path) runs each program on a thread, `engine/src/mobile/view_frames.rs` makes the display link their frame clock. TS is the web views host (`desktop-rune/web/views/views-host.ts`, conversation-driven, no files) with the phone's VM, storage (JSON files in Documents) and capabilities in `js/replace/web/views/`; `js/views.ts` installs it as `stella.views`. Chat cards, Undo, History and Share links are the shared UI; an opened view (Apps tab, a card's open button) is the full-screen `ui/phone/ViewScreen.tsx`. `STELLA_VIEWS_LOG=1` logs first-tree and swap times. Location is IP-based and notifications aren't wired. | Same; picks use `Pickers.kt`, `saveFile` opens the system's Create Document screen (`file.saveAs`) and answers once the file is written, null when cancelled. |
| Secure storage (`__native.secure*`: sessions) | Keychain | `SecureValues.kt`: AES-GCM under an AndroidKeyStore key, ciphertext in the `stella-rune-secure` preferences |
| App Attest (email sign-in link) | Done (`AppAttest.swift`, `ui/native/app-integrity.ts`, the phone's `sendWithAuthProof` in `js/ui-replace/platform/auth/challenge-token.ts`). The store app (`com.stella.mobile`) on a device that supports it sends `x-stella-app-integrity` instead of the Turnstile check, key id in the Keychain (taken over from 1.0.49 by `LegacyMigration.swift`), a new key once on `integrity_key_unknown`; anywhere else, or when no proof can be made or it is refused, the Turnstile web check. | Turnstile web check |
| Home Screen widget | Done (`ios/Extensions/StellaWidget`, App ID suffix `LiveActivities`; `HomeWidget.swift`, `ui/phone/home-widget.ts`). 1.0.49's small and medium "Ask Stella" widget, kind `StellaWidget` as expo-widgets named it, so widgets already placed keep working. The status line is the computer the phone uses (the paired computer's link state, or the account computer chosen as where chats run) or "Tap to chat"; the app writes `{paired, online, platform}` into the App Group's defaults when it changes and reloads the widget. A tap opens `stella-rune://chat`, which shows the Chat tab. No App Group (the internal `com.stella.rune` build): nothing is written. | n/a |
| CarPlay | Done (`CarPlay.swift`, `Scenes.swift`, `Speech.swift`, `ui/carplay/*`). 1.0.49's car list ("Talk to Stella", "Hear the last reply", or a signed-out row) as a `CPListTemplate` in its own scene (`CPTemplateApplicationSceneSessionRoleApplication`), the phone's window in a `UIWindowScene` beside it. Talk records with the phone's dictation, sends to the open cloud chat and reads the reply aloud (`tts.prepare` playlist through AVPlayer, ducking other audio); a voice screen while listening where iOS has it (26.4+). Needs `com.apple.developer.carplay-audio`, which only the `com.stella.mobile` profile grants. On the simulator the car's list shows only in a build with a real team prefix (`STELLA_IOS_APP_ID_PREFIX=7UVYHQ763X scripts/build-ios.sh`: CarPlay refuses a `SIMULATOR.` application identifier and shows a blank screen) on a sim booted with simslim's `connectivity` category (`control-stella-ios.sh boot <udid> --except connectivity`); then I/O › External Displays › CarPlay, and clicks on that window are the car's taps. Dev driver `carplay?row=<id>|voice=send|cancel` taps without the car screen. | n/a |

### Share extension

`ios/Extensions/StellaShareExtension` (suffix `share-extension`, App ID `com.stella.mobile.share-extension`) puts Stella in other apps' share sheets for what the React Native app 1.0.49 took: text, one web page and up to 5 images. It copies them as they are into the App Group as `Share/<id>/` (the files and a `manifest.json`, `ios/Shared/ShareHandoff.swift`; built as `.part-<id>` and renamed in whole), then opens `stella-rune://share` (`stella-mobile://share` in the com.stella.mobile build) through the UIApplication at the end of its responder chain. `ios/StellaRune/ShareInbox.swift` answers `share.take`: it moves each share into the picked files' staging, images fitted as picked photos are (`PickedImages`), deletes it from the App Group and returns `{text, paths, failed}`. `ui/phone/ShareInbox.tsx`, mounted above the chat's composer, asks for it when the composer mounts, when the app comes to the front and on `phone.share`, then adds the text after what's typed, attaches the files and selects the Chat tab. A share made while signed out waits in the App Group for the chat. A build without an App Group (com.stella.rune, whose TestFlight has no `share-extension` profile) ships without the extension, and `share.take` always answers null. On the simulator iOS asks "Open in …?" the first time a host app (Safari) opens Stella this way.

## On a real iPhone

A paired iPhone is reachable over Wi-Fi with `xcrun devicectl` (no cable): install a dev build signed with an Apple Development identity and a development profile for `com.stella.rune.dev` that lists the phone (`rcodesign sign --p12-file … --entitlements-xml-file …`; `codesign` won't find an identity in a keychain outside the search list), `devicectl device process launch --environment-variables '{"STELLA_PUSH":"0","STELLA_OTT":"…"}'` (a one-time token lasts 3 minutes), and drive it by copying `driver.txt` into its Documents (`devicectl device copy to --domain-type appDataContainer --domain-identifier com.stella.rune.dev`), `shot?name=` for screenshots, the logs back with `copy from`. `STELLA_SWIFT_DEV=1 scripts/build-ios.sh --device --dist` is the TestFlight build with the driver kept, for checking a release build on the phone. Crash logs: `devicectl device info files --domain-type systemCrashLogs`.

## Diagnostics

Recorded in every build (`ios/StellaRune/Diagnostics.swift`, `js/diagnostics.ts`); sent only when the signed-in account turns on **Account → Share diagnostics** (off by default, per account and server; turn it on in a test account before relying on reports or lag logs). The process's stderr (engine reports and the app log) goes to `Documents/engine.log` (the previous launch's stays as `engine.prev.log`). Reports wait in `Documents/diagnostics/<owner>/`, where `<owner>` is a hash of the server id and user id signed in when they were made (`signed-out`, or `mixed` for a run that spanned a sign-out or account switch, and a MetricKit payload whose window started before the current account signed in). Only the signed-in account's own folder goes to its Drive as `Diagnostics/Stella Rune/reports/<install>-<stamp>-<kind>`, then leaves the phone; anything not sent within 7 days is deleted at launch. The JS tells the natives the owner (`diag.owner`) on every sign-in, sign-out and server switch, and re-checks it before each upload step:

- `crash.txt`: a signal or uncaught exception, with the crashing thread's stack (dist binaries are stripped: frames are offsets into `StellaRune`).
- `ended-launching.log` / `ended-foreground.log`: the previous run ended before its UI appeared, or while on screen (a crash, a hang the user gave up on, iOS ending it); its log.
- `no-content.log` (no UI 12 s after launch), `ui-error.log` (a render error, caught by `StartupGuard`, which shows "Stella couldn't open" with Reload instead of an empty screen), `boot-failed.log` (the JS failed before its first render).
- `metrickit-diagnostics.json` / `metrickit-metrics.json`: Apple's crash, hang and CPU-exception reports and daily metrics for the app.

Android (`android/.../Diagnostics.kt`) keeps the same folders, opt-in, 20-report cap and 7-day expiry, but its reports never carry the app log, only what the system and the process state about themselves (`.txt`, build, Android version, device model). So a run is `mixed` only when it had two accounts; time signed out doesn't count against the one account it had:

- `exit-<reason>.txt`: how an earlier run ended, from Android's `ApplicationExitInfo`: `crash` (with the exception's class names and code frames, never its message), `native-crash` (the signal), `not-responding` (the main thread's frames from the system's ANR trace), `start-failed`, `excessive-resource-use`, and `low-memory` / `signaled` / `ended` only while it was on screen. Each says whether that run's UI had appeared, its bundle and its memory at the end. The run's owner travels in its own exit record (`setProcessStateSummary`), so it can't be filed under whoever is signed in now; runs from before this build carry none and aren't reported.
- `no-content.txt`, `ui-error.txt`, `boot-failed.txt`: this run's timings and bundle, with the JS error's frames (no message).
- No lag log or daily metrics on Android (no `LagRecorder`, no MetricKit equivalent); native crashes give the signal, not the tombstone's stack.

## The lag recorder

On in every build, TestFlight included (`ios/StellaRune/LagRecorder.swift`, `js/lag-report.ts`). It watches every display-link tick and the JS thread, and when the app stops keeping up it writes one JSON line to the signed-in account's file, `Documents/lag/<owner>.jsonl` (the newest 300 lines; `<owner>` as in Diagnostics). When that account shares diagnostics and its file has new lines, the app saves it to that account's own Drive as `Diagnostics/Stella Rune/lag-log-<install>.jsonl`, at most every two minutes and whenever the app leaves the screen. It holds numbers and the app's own code only, nothing from a chat.

It costs about 11 µs of main-thread time per display-link tick (measured on the simulator with `-O`, 2026-12-10: under 1% of a tick's own work, about 0.1% of a 120 Hz frame) and nothing while the app rests; the JS side sends nothing for idle two-second windows.

Line kinds (every line has `at`, `build`, `device` and `state`):

- `episode`: frames arrived late (8% or more of a second's frames, twice within 5 s), or a 120 Hz display was held below 80 Hz. Ends after 5 good seconds; at most one every two minutes.
- `jsStall`: the JS thread went 50 ms or more without running (frames can stay on time while typing and taps wait). Covers 30 s from the first stall.
- `baseline`: what normal looks like, every 15 minutes of use.
- `state`: Low Power Mode or the thermal state changed.

Read `verdict` first: it is the cause in words, from these rules in order.

1. `state.lowPower` with the display's period at 13 ms or more: Low Power Mode (iOS holds the display at 60 Hz).
2. `state.thermal` `serious` or `critical`: the phone is hot and iOS is throttling.
3. Period at 13 ms or more with frames on time: the system capped the display for another reason.
4. Late frames with `during.lateInsidePct` under 50: the ticks before the late frames finished in time, so the main thread was held outside the engine (UIKit, the keyboard, native code, or the system).
5. Late frames after ticks that overran: the largest of `submitMs` + `acquireMs` (the GPU: drawing, present, waiting for a drawable), `updateMs` + `drainMs` + `viewMs` (layout and React commits), `encodeMs` (building the draw list).

Then the blocks:

- `during` and `before` (the episode, and the 30 s before it): `ticks`, `drew`, `latePct`, `missed`, `periodMs` (8.3 is 120 Hz, 16.7 is 60 Hz), `gapMaxMs` (longest wait between frames), `startLateMaxMs`, `tickMs`/`tickMaxMs` (the whole tick), and per drawn frame `acquireMs`, `updateMs`, `drainMs`, `viewMs`, `encodeMs`, `submitMs`, `syncMs`; `opsPerS` (bridge ops from React), `effects` (glass and other effect sites on screen), `instances` (draw-list size), `nodes` (elements alive), and how many of the seconds had a finger down, the keyboard up or an effect moving.
- `js`: `stallMaxMs` (longest the thread went without answering its 250 ms heartbeat), `longestMs` and `longest` (the longest single call into JS and what it was: a timer's delay and the start of its callback, an engine event's type, a socket message's size), `busyPct`, `rendersPerS`, `bridgeKbPerS`, `socketFramesPerS`, `nodes`, `timers`, `repeatingTimers`.
- `state`: `lowPower`, `thermal`, `battery`, `charging`, `memoryMB`, `memoryWarnings`, `maxHz`, `reduceMotion`, `sinceLaunchS`, `sinceForegroundS`, `cpuPct` (the process over the episode, 100 is one core), `keyboard`, `touching`.
- `worst`: the ten slowest ticks of an episode, phase by phase.

Dev builds can check it: the driver's `stall?ms=30&n=160` holds the main thread on purpose, and `js?code=…` runs JavaScript in the app (a busy loop in a `setTimeout` makes a JS stall).

### Replaying a real conversation

`STELLA_REPLAY=1` (dev builds, `js/replay.ts`) feeds the app the journal records in `Documents/replay.json` through its normal socket path instead of the backend's: `STELLA_REPLAY_START=<n>` records at launch, the rest as they originally arrived (`STELLA_REPLAY_SPEED` times faster) or on demand with `__stellaReplay.burst(n)`, `pause()`, `resume()`, `state()`. Delete `Documents/conversation-cache` before starting lower than a previous run. `STELLA_JSPERF=1` adds each long timer's creation stack to the log, and `__timerDump()` lists the repeating timers alive.

## Android path

Branch `rune/mobile-android` (Rune fork branch `stella-mobile-android`):

- `LayerHost` built from an `ANativeWindow` (wgpu Vulkan)
- the same `sme_*` API over JNI
- V8 running the same bundle
- a `SurfaceView` driven by Choreographer
- `EditText` views overlaid with the same message protocol as `NativeFields.swift`

The probe already runs in the emulator: rendering, taps, momentum scrolling and IME typing.

### Android release build

`scripts/build-android.sh --release` builds the Play bundle for the existing listing, `com.fromyou.stella` (dev builds stay `com.stella.rune.dev`, debug-signed):

- The upload key comes from outside the repo: `STELLA_UPLOAD_STORE_FILE`, `STELLA_UPLOAD_STORE_PASSWORD`, `STELLA_UPLOAD_KEY_ALIAS` (and `STELLA_UPLOAD_KEY_PASSWORD` when it differs), or the same as `-Pstella.upload.*` Gradle properties. Without them the script and Gradle's `checkReleaseConfig` stop; a release is never signed with the debug key.
- The version code is `yyDDDHHmm` in UTC (`--version-code N` to set one). It must be above 30, the last code the React Native app shipped; Play refuses any code it has seen, so a React Native build after a Rune upload needs a higher one too. `--version-name` defaults to 1.1.0.
- The engine is built (`dist` profile, arm64-v8a and x86_64, 16 KB ELF segments from `engine/.cargo/config.toml`) and the JS is built fresh against the production backend with no `VITE_*`/`STELLA_JS_*` overrides; `--skip-engine`, `--skip-js` and `STELLA_MOBILE_BACKEND` are refused.
- `scripts/check-android-bundle.sh` then checks the `.aab`: package, version, signer (`STELLA_UPLOAD_CERT_SHA256` to match a fingerprint, never "Android Debug"), 16 KB alignment of every native library's segments, no 32-bit ABIs, and 16 KB zip alignment of the APKs Play would cut from it. The bundle lands in `build/android/out/`.

On its first launch over the React Native app, `LegacyMigration.kt` takes over that app's sessions, server list, phone id, chosen computer and direct device link, then deletes its copies. A session it can't decrypt (a KeyStore key the system dropped) leaves `stella-mobile.migration.v1` saying so, and the sign-in screen asks to sign in again.
