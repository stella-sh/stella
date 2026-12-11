# user-occupied.ts

Tells the updater whether the person at the computer is busy in something an automatic restart must not interrupt:
a full-screen app, game or presentation, or a call / screen share. Generic OS signals only (no app-name lists).
Stella's own windows and its own microphone use never count; anything unknown reads as not occupied.

```ts
const occupied = createUserOccupied(log, { ownRootPid?, isOwnPid?, ownMediaOpen? });
await occupied.read();   // { occupied: false, source } | { occupied: true, why, detail, source }
occupied.debug();        // what the OS reported (window list / QUNS / capture holders)
occupied.dispose();      // on AppSourceService dispose/handOver
```

- `why`: `fullscreen` | `presentation` | `game` | `call` | `screen-share`.
- Own = the engine's process tree (`ownRootPid`, default `enginePid()`) plus `isOwnPid`. Pass `ownMediaOpen` (Stella's mic /
  dictation / voice is open): it settles captures the OS can't pin on one process.
- A capture held without a break for 4 h is a background listener (wake word, noise filter), not a call.
- Never throws; concurrent `read()`s share one. On the engine VM host (`STELLA_JS_HOST`), no `bun:ffi`: always not occupied (logged once).

| OS | Full screen / game / presentation | Calls / screen share |
|---|---|---|
| Windows | `SHQueryUserNotificationState`: busy / app → fullscreen, D3D full screen → game, presentation mode → presentation. The full-screen window is found by z-order (front-most visible, uncloaked window filling its monitor), since the foreground can be a toast; its pid is checked against Stella's tree. | Live mic: WASAPI capture-endpoint audio sessions in the Active state, with the process id (IAudioSessionManager2). Backup + webcam: HKCU CapabilityAccessManager ConsentStore `LastUsedTimeStop == 0`, unpackaged entries matched to running processes by path. |
| macOS | Front-most app = owner of the front-most layer-0 window (CGWindowList: bounds, layer and owner need no Screen Recording permission, no prompt). Full screen = one of its windows covers the display exactly, or is display-wide, bottom-aligned, within 64 pt of the top, while the menu bar's status items (layer 25) are gone. A captured display = game. | Mic per process: CoreAudio process objects (`kAudioProcessPropertyIsRunningInput`, macOS 14+); older: any input device running, unless Stella's own mic is open. Camera: CoreMediaIO `kCMIODevicePropertyDeviceIsRunningSomewhere`. |
| Linux | Hyprland IPC `j/activewindow` (fullscreen bit 2; content-type `game` → game); pure X11: `_NET_ACTIVE_WINDOW` with `_NET_WM_STATE_FULLSCREEN`. Other Wayland compositors: unknown. | `pw-dump`: running `Stream/Input/Audio` (not a sink monitor) → call; running `Stream/Input/Video` fed by a camera → call, else screen share. Pid from the client's `pipewire.sec.pid`. Fallback `pactl -f json`. A capturing process with no window within 4 parents (Hyprland clients / X11 `_NET_CLIENT_LIST`) is a background listener. |

## What each OS answered (2026-12-11)

- **Windows 11 Home 26300 (laptop "test")**: idle → QUNS 5, free. Borderless full-screen form → QUNS 2 busy, "powershell.exe is full screen"; that pid as own → free. winmm recorder → "powershell.exe is using the microphone"; as own → free. The ConsentStore registry was not updated live on this build, so live mic use comes from WASAPI sessions. No PresentationSettings on Home, so presentation and D3D weren't observed. Webcam not proven: the Camera app had no camera permission and asked for it, so it was closed. Reads: first 15–35 ms, then 1–4 ms.
- **macOS 15.6.1 (M4 Air, notched 1710×1107 pt display)**: zoomed TextEdit (0,39 1710×1068, menu bar shown) → free. Native full screen (content 0,38 1710×1069 plus a toolbar window; the layer-24 band stays over the notch; layer-25 items gone) → "TextEdit is full screen"; as own → free. ffmpeg recording the mic → "ffmpeg is using the microphone"; as own → free. Camera answered not running (the camera was not opened). Reads: first 60–110 ms, then 4–7 ms.
- **Linux (omarchy, Hyprland 0.56.2, PipeWire 1.6.9)**: Stella's own engine holding the mic → call when not own, free when own. An always-on wake-word `pw-record` with no window → ignored as a listener. pactl fallback and the X11 path gave the same answers. Full screen was only checked through the `hyprctl` answer (fullscreen 0), to keep off the user's screen. ~15–70 ms per read (pw-dump).

Limits: Windows and macOS have no generic screen-share signal without new permissions, so screen sharing is caught only through the mic/camera. KDE/GNOME Wayland full screen is unknown.

Proof logs: `~/.stella/outputs/verify-stella/quiet-relaunch-occupied/{linux,windows,macos}/` on omarchy (harness `probe.ts` there).