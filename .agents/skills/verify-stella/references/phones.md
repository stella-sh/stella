# Phone proofs

Use an independent `rune/mobile-p2p` checkout for current Rune work, or the exact released OTA line and its binary for a regression. Master alone is not the phone tree. Read `packages/mobile-rune/README.md`, `areas/stella-mobile.md` and `areas/stella-mobile-recipes.md`; check the actual platform sources over old branch notes. Record OS, app version, JS revision, backend and whether it was a simulator, emulator, host or device. A dev build talks to dev and includes DebugDriver. Don't publish to test.

## iOS Simulator (Mac)

```sh
H=.agents/skills/verify-stella/scripts/control-stella-ios.sh
"$H" devices
# U = UDID of your own disposable simulator, not a shared booted one
"$H" boot "$U"
"$H" info
packages/mobile-rune/scripts/build-ios.sh --install "$U"
"$H" sign-in --plan pro
docs="$(xcrun simctl get_app_container "$U" com.stella.rune.dev data)/Documents"
printf '%s\n' 'shot?name=before' >> "$docs/driver.txt"
```

- Each checkout has one selected simulator in the skill's `.run/ios-simulator`; confirm the UDID before sign-in or shutdown. Four booted maximum across tasks. Use slim boot; `--stock` only for actual push/StoreKit checks. Use `--skip-engine` or `--skip-js` only when that output already matches this source, target and backend. Rune uses a built bundle, not Metro. For a baked-build proof eliminate staged dev updates (fresh install on a fresh device, or `STELLA_OTA=0` in the app's launch environment).
- Sign-in mints a dev OTT and relaunches; verify account and chat **after** launch. Share `--email` with the desktop for sync. `"$H" logs` includes `Documents/engine.log`. Append one URL-encoded command per line: `tap?x=…&y=…` in device points, `type?text=…`, `key?name=return`, `drag?…`, `perf?start=L` / `perf?stop=L`, `shot?name=after`. Inspect `Documents/shot-after.png`. For the OS composite, `xcrun simctl io "$U" screenshot <file.png>`. `screen`/`click` target Mac window coordinates and may trigger capture permissions; prefer the driver. `scripts/xcodebuildmcp-stella-ios.sh` starts an MCP server, not a one-shot button driver.
- When done shut down only your own UDID (`"$H" shutdown` if still selected, otherwise `xcrun simctl shutdown "$U"`); delete disposable sims you created, including after a failed boot. Stop any Metro you started.

### Boot or scene stalls

Distinguish `simctl` reporting Booted, SpringBoard finishing, app process launch and a connected scene. Bound bootstatus waits. Inspect simulator logs and app logs before retrying; never kill shared services or reset the host.

1. On iOS 26.2 slim boot, if SpringBoard exits and its replacement stalls specifically at **Bootstrapping osservice<com.apple.AccessibilityUIServer>**, only on a disposable sim you created, while booted: `xcrun simctl spawn "$U" launchctl disable user/501/com.apple.AccessibilityUIServer`, then `xcrun simctl shutdown "$U"` and `"$H" boot "$U"`. Delete afterward. Not an accessibility proof.
2. If the process starts but `sceneWillConnect` never arrives, a slim reboot can restore a launch. For UI/data only, in a **scratch STELLA_DEV build** attach a `UIWindow(frame: UIScreen.main.bounds)` after `didFinishLaunching` if missing, keep it alive, count the attached window as on-screen and supply device safe insets without a scene. For the driver's shot keep the last `CAMetalLayer.nextDrawable` texture readable (`framebufferOnly=false`), read BGRA8 after rendering and composite native subviews. Inspect the result. Discard the workaround; it proves neither SpringBoard, foreground lifecycle, keyboard nor system alerts.
3. For a shared UI change, a lighter fallback is to mount the actual phone component (e.g. `PhoneComposer`) from the phone checkout in a temporary Rune desktop entry at phone dimensions. Reuse the real stores, handlers and event stream (for dictation feed `--mic <fixture>`). Stub only native boundaries; capture before, change and final/cancel with `session.ts`. Build the actual phone bundle too: `bun packages/mobile-rune/js/build.ts --backend dev --out "$fresh_dir"`. Report **desktop-hosted phone UI**, not iOS or Android proof. Native input, gestures, OS services and platform rendering require that platform. Never ship the host adaptation.

## Android Emulator

Use your own AVD and port; choose an installed system image matching the host. Start `emulator -avd <avd> -port <free-even-port> -no-window -no-audio -no-snapshot` and record its PID. Set `ANDROID_SERIAL=emulator-<port>` **and export it** before adb or the build script. `adb wait-for-device` is not boot completion: verify `adb shell getprop sys.boot_completed` is 1 and the device is unlocked.

```sh
abi=$(adb shell getprop ro.product.cpu.abi | tr -d '\r') # arm64-v8a or x86_64
packages/mobile-rune/scripts/build-android.sh --abi "$abi" --install --launch
adb exec-out screencap -p > "$out/before.png"
printf '%s\n' 'key?name=return' | adb shell -T run-as com.stella.rune.dev tee -a files/driver.txt >/dev/null
```

- For signed-in proof, mint a fresh dev session with `node "$V/scripts/mobile-test-session.mjs" --plan pro` **inside a helper**. Parse `.ott` privately and pass it on a cold start of `com.stella.rune.dev/com.stella.rune.MainActivity` as `--es STELLA_OTT` (optionally `--es STELLA_OTA 0`). Suppress command logging, never print or retain tokens. Confirm on screen. Dev driver reads `files/driver.txt` after startup, not iOS Documents; `tap`, `drag`, `type`, `key` use dp, `adb shell input` uses pixels. See `DebugDriver.kt`. Capture after with `adb exec-out screencap -p`, plus filtered app logs if needed. For permission, keyboard or activity transitions use real Android controls.
- Finish with `adb -s "$ANDROID_SERIAL" emu kill` only for your emulator. Hardware-specific behavior (notably first-use video picture-in-picture) needs a real phone if inconclusive.

## OTA scope

Compare the change against each target's **current** OTA source and native ref. Run `bun packages/mobile-rune/scripts/ota.ts abi ios` or `android` on the candidate and compare to the installed binary. Build JS per line and run the applicable hook checks. An ABI change needs a native build. Don't extrapolate one iPhone build to another, or iOS to Play. For an authorized release handoff distinguish bundle proof from proof that the live pointer, signature, versions and every asset hash match, then that the app actually loads the new bundle on relaunch.