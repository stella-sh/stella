import Metal
import CoreText
import QuartzCore
import SafariServices
import UIKit
import UserNotifications

let processStart = CACurrentMediaTime()

/// The whole app: one Rune view (Metal), the JS runtime driving it, and UIKit's text fields.
final class App {
  /// The launch environment's `STELLA_*` settings (a dev sign-in token, replay, relay addresses,
  /// push off), which the JS reads as `__native.env.env`: development builds only, so nothing
  /// that starts a store build can hand it any.
  static let launchSettings: [String: String] = {
    #if STELLA_DEV
    return ProcessInfo.processInfo.environment.filter { $0.key.hasPrefix("STELLA_") }
    #else
    return [:]
    #endif
  }()
  static let shared = App()
  var rune: RuneView?
  private(set) var js = JSRuntime()
  /// What the bundle was started with, for a reload; and how many reloads this process has had.
  private var bootEnv: [String: Any] = [:]
  private var reloads = 0
  /// The folder of the app.js this process runs: the app's resources, or an over-the-air bundle's (Ota.swift).
  private var bundleDir = Bundle.main.resourceURL!
  /// The phone's window, once its scene has connected (Scenes.swift); nil while the app runs for
  /// the car screen alone.
  var window: UIWindow?
  /// The Rune view's controller, made at launch and put in the phone's window when it comes.
  private let root = RootController()
  /// The light or dark mode TS asked for (`colorScheme`), for a window that comes later.
  private var style: UIUserInterfaceStyle = .unspecified
  var firstFrameMs: Double = 0
  var firstContentMs: Double = 0

  /// Starts the engine and the JS at launch, before any screen: the phone's window joins with
  /// `attach`, and a launch from the car screen alone runs without one.
  func start() {
    // The engine reports to stderr (`stella-engine: …`): Diagnostics keeps it in Documents/engine.log.
    let rune = root.rune
    self.rune = rune
    NativeFields.shared.container = rune
    NativeWebViews.shared.container = rune
    VoicePeer.shared.container = rune
    let me = Unmanaged.passUnretained(self).toOpaque()
    sme_init({ ctx, ptr, len in
      guard let ptr else { return }
      let line = String(decoding: UnsafeBufferPointer(start: ptr, count: len), as: UTF8.self)
      App.shared.js.deliver(line: line)
    }, { ctx, ptr, len in
      guard let ptr else { return }
      let data = Data(bytes: ptr, count: len)
      guard let m = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return }
      App.shared.native(m)
    }, me)
    let dark = UIScreen.main.traitCollection.userInterfaceStyle == .dark
    rune.onContentVisible = { Ota.shared.contentVisible() }
    rune.onFirstFrame = { [weak self] in
      self?.firstFrameMs = (CACurrentMediaTime() - processStart) * 1000
      #if STELLA_DEV
      Trace.mark("frame.first")
      #endif
      AppLog.shared.write("info", String(format: "first frame %.1f ms after process start", self?.firstFrameMs ?? 0))
      // Once launch has settled, prewarm the keyboard probe and dictation microphone off the
      // launch critical path.
      DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) {
        Mic.shared.prewarm()
        guard let w = self?.window, !NativeFields.shared.editing else { return }
        KeyboardWatch.shared.prewarm(in: w)
      }
    }
    // The bundle evaluates on its own thread while the engine starts here; what it sends the
    // engine before then waits in the bridge `sme_init` made.
    js.onAppCommand = { [weak self] m in self?.command(m) }
    let res = Bundle.main.resourceURL!
    // The baked app.js, or a newer over-the-air one built for this binary (checked, on trial).
    let launch = Ota.shared.launchBundle()
    bundleDir = launch.dir
    Ota.shared.fallBack = { [weak self] _ in self?.reload(baked: true) }
    let env: [String: Any] = [
      "resources": res.path,
      "bundle": launch.dir.path,
      "ota": launch.info,
      "documents": FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0].path,
      "caches": FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0].path,
      "tmp": NSTemporaryDirectory(),
      "platform": "ios",
      // `<video>` plays in Playback.swift (with Picture in Picture), not the engine's player.
      "appVideo": true,
      "musicOverlap": true,
      "subtargetAtlasUpdates": true,
      "runePageV1": true,
      "osVersion": UIDevice.current.systemVersion,
      "model": UIDevice.current.model,
      "deviceName": UIDevice.current.name,
      "scale": UIScreen.main.scale,
      "width": UIScreen.main.bounds.width,
      "height": UIScreen.main.bounds.height,
      "dark": dark,
      "processStartMs": processStart * 1000,
      "locale": Locale.preferredLanguages.first ?? "en",
      "args": ProcessInfo.processInfo.arguments,
      "env": Self.launchSettings,
    ]
    bootEnv = env
    Keychain.forgetIfReinstalled()
    // The React Native app this one replaced (same bundle id): its sessions, servers, device link
    // and unsent messages, before the JS reads any of them.
    if LegacyMigration.run() == .waiting {
      LegacyMigration.retryWhenUnlocked { [weak self] in self?.reload() }
    }
    DeviceLink.keepOutOfBackups()
    js.start(bundle: bundleDir.appendingPathComponent("app.js"), env: env, preloaded: launch.appJsData)
    Ota.shared.started()
    // Register bundled fonts for UIKit text fields off the launch critical path while JS and the
    // engine initialize in parallel; AppFonts.font() synchronizes if called before this completes.
    DispatchQueue.global(qos: .userInitiated).async {
      AppFonts.registerBundled()
      #if STELLA_DEV
      Trace.mark("fonts.registered")
      #endif
    }
    #if STELLA_DEV
    Trace.mark("engine.create.start")
    #endif
    rune.start(dark: dark)
    #if STELLA_DEV
    Trace.mark("engine.created")
    if ProcessInfo.processInfo.environment["STELLA_TRACE"] == "1" {
      rune.recording = true
      sme_trace_start()
      Trace.recordingLaunch = true
    }
    #endif
    KeyboardWatch.shared.start()
    #if STELLA_DEV
    DebugDriver.start()
    #endif
  }

  /// The phone's scene connected: the Rune view goes in its window.
  func attach(_ window: UIWindow) {
    self.window = window
    window.backgroundColor = .systemBackground
    window.overrideUserInterfaceStyle = style
    window.rootViewController = root
    window.makeKeyAndVisible()
  }

  /// The phone's scene went away (the app keeps running for the car screen); a later one attaches again.
  func detach(_ window: UIWindow?) {
    guard let window, window === self.window else { return }
    window.rootViewController = nil
    self.window = nil
  }

  /// A link the system opened the app with (its scene's URL contexts): the JS's `open-url`.
  func open(url: URL) {
    #if STELLA_DEV
    if DebugDriver.handle(url) { return }
    #endif
    // The share extension bringing the app forward: the composer takes what was shared (ShareInbox.swift).
    if ShareHandoff.isOpenURL(url) { ShareInbox.shared.nudge(); return }
    let json = (try? JSONSerialization.data(withJSONObject: ["t": "open-url", "url": url.absoluteString])).flatMap { String(data: $0, encoding: .utf8) } ?? ""
    js.deliver(line: json)
  }

  /// Messages from the engine for the native side.
  func native(_ m: [String: Any]) {
    switch m["t"] as? String {
    case "field", "place", "hideField", "fieldGone", "setText", "select", "focusField", "blurField":
      NativeFields.shared.handle(m)
    case "web", "webPlace", "webHide", "webCuts", "webGone", "webEval", "webLoad", "webDriveMedia":
      NativeWebViews.shared.handle(m)
    case "a11yDirty":
      rune?.accessibility.dirty()
    case "haptic":
      Haptics.play(m["kind"] as? String ?? "")
    case "cmd":
      command(m)
    case "colorScheme":
      if let d = m["dark"] as? Bool {
        style = d ? .dark : .light
      } else {
        style = .unspecified
      }
      window?.overrideUserInterfaceStyle = style
    case "selection":
      break
    default:
      break
    }
  }

  /// Commands from TS (through the engine's `native` commands or `__native.post`).
  func command(_ m: [String: Any]) {
    if Calls.shared.handle(m) || Pickers.shared.handle(m) || Menus.shared.handle(m) || Push.shared.handle(m) || Mic.shared.handle(m) || CarPlay.shared.handle(m) || Speech.shared.handle(m) || VoicePeer.shared.handle(m) || SignIn.shared.handle(m) || Store.shared.handle(m) || QRScanner.shared.handle(m) || DeviceFilesGate.shared.handle(m) || VideoPoster.shared.handle(m) || PdfPages.shared.handle(m) || FileThumbs.shared.handle(m) || ShareInbox.shared.handle(m) || HomeWidget.shared.handle(m) || Playback.shared.handle(m) { return }
    let cmd = (m["cmd"] as? String) ?? (m["t"] as? String) ?? ""
    switch cmd {
    case "clipboard.writeText", "clipboard.writeHTML":
      UIPasteboard.general.string = m["text"] as? String
    case "shell.openExternal", "openURL":
      if let s = m["url"] as? String, let u = URL(string: s) {
        if u.scheme == "http" || u.scheme == "https", (m["inApp"] as? Bool) == true {
          window?.rootViewController?.present(SFSafariViewController(url: u), animated: true)
        } else {
          UIApplication.shared.open(u)
        }
      }
    case "share":
      var items: [Any] = []
      if let t = m["text"] as? String { items.append(t) }
      if let s = m["url"] as? String, let u = URL(string: s) { items.append(u) }
      if let p = m["path"] as? String { items.append(URL(fileURLWithPath: p)) }
      guard !items.isEmpty, let root = window?.rootViewController else { return }
      let sheet = UIActivityViewController(activityItems: items, applicationActivities: nil)
      sheet.popoverPresentationController?.sourceView = root.view
      // A file made only to be shared (a view's `saveFile`) goes once the sheet is done with it.
      if m["removeAfter"] as? Bool == true, let p = m["path"] as? String {
        let folder = URL(fileURLWithPath: p).deletingLastPathComponent()
        let saved = FileManager.default.temporaryDirectory.appendingPathComponent("saved", isDirectory: true)
        if folder.deletingLastPathComponent().resolvingSymlinksInPath().path == saved.resolvingSymlinksInPath().path {
          sheet.completionWithItemsHandler = { _, _, _, _ in try? FileManager.default.removeItem(at: folder) }
        }
      }
      root.present(sheet, animated: true)
    case "haptic":
      Haptics.play(m["kind"] as? String ?? m["style"] as? String ?? "")
    case "app.reload":
      reload()
    case "bundle.failed":
      Ota.shared.bundleFailed(m)
    case "keyboard.dismiss":
      // Also forgets the last touch, so a focus the next screen requests at mount doesn't raise the keyboard.
      NativeFields.shared.lastTouchEnd = 0
      window?.endEditing(true)
    case "app.setBadge":
      if #available(iOS 16.0, *) {
        UNUserNotificationCenter.current().setBadgeCount(Int(m["label"] as? String ?? "") ?? 0)
      }
    case "diag.owner":
      Diagnostics.shared.setOwner(m["owner"] as? String)
    case "diag.snapshot":
      Diagnostics.shared.snapshot(reason: (m["reason"] as? String ?? "snapshot").filter { $0.isLetter || $0.isNumber || $0 == "-" })
    case "firstContent":
      Diagnostics.shared.contentShown()
      rune?.contentRendered()
      if firstContentMs == 0 {
        // A newer bundle for the next launch, once this one is up (an OTA bundle checks after its trial).
        if Ota.shared.running == nil { DispatchQueue.main.asyncAfter(deadline: .now() + 3) { Ota.shared.check(force: true) } }
        firstContentMs = (CACurrentMediaTime() - processStart) * 1000
        AppLog.shared.write("info", String(format: "first content %.1f ms after process start", firstContentMs))
      }
    #if STELLA_DEV
    case "perf.start":
      perfFrom = (CACurrentMediaTime(), Memory.cpuMs())
      perfGpuFrom = sme_gpu_busy_us()
      rune?.resetRecording()
      rune?.recording = true
      perfWorkFrom = Work.now()
      sme_trace_start()
      js.traceControl(label: m["label"] as? String ?? "run", on: true)
      rune?.wake()
    case "perf.stop":
      rune?.recording = false
      writePerf(label: m["label"] as? String ?? "run")
    case "trace.mark":
      if let name = m["name"] as? String { Trace.mark(name) }
      if m["name"] as? String == "chat.ready", Trace.recordingLaunch {
        Trace.recordingLaunch = false
        rune?.recording = false
        writePerf(label: "launch")
      }
    #endif
    default:
      AppLog.shared.write("warn", "unknown app command \(cmd)")
    }
  }

  /// Starts the app's JS again in a fresh runtime, as RN reloads its bundle: after a switch to
  /// another server, whose address the bundle reads as it starts; or with `baked`, in place of an
  /// over-the-air bundle that failed (Ota.swift), whose UI may be half up or the thread stuck. The
  /// engine and the window stay. The new JS numbers its elements, requests and blobs
  /// from `reloads` × 10⁸ (`env.reloads`), so nothing the engine still holds from the old one
  /// (an element fading out, a reply in flight) is mistaken for the new one's.
  private func reload(baked: Bool = false) {
    js.onAppCommand = nil
    js.stop()
    // The new run starts on an empty tree, whatever the old one left up (an error screen whose
    // Reload this is never unmounts).
    sme_reset_tree()
    reloads += 1
    NativeFields.shared.removeAll()
    NativeWebViews.shared.removeAll()
    _ = VoicePeer.shared.handle(["cmd": "voice.close"])
    _ = Speech.shared.handle(["cmd": "tts.stop"])
    Calls.shared.jsGone()
    CarPlay.shared.jsGone()
    let next = JSRuntime()
    next.onAppCommand = { [weak self] m in self?.command(m) }
    js = next
    var env = bootEnv
    env["reloads"] = reloads
    var useBaked = baked
    var preloadedOta: Data? = nil
    if !useBaked, Ota.shared.running != nil {
      if let verified = Ota.shared.verifiedRunningAppJs() {
        preloadedOta = verified
      } else {
        useBaked = true
      }
    }
    if useBaked {
      bundleDir = Bundle.main.resourceURL!
      bootEnv["bundle"] = bundleDir.path
      var info = bootEnv["ota"] as? [String: Any] ?? [:]
      info["source"] = "baked"
      if let v = (try? Data(contentsOf: bundleDir.appendingPathComponent("ota-base.json"))).flatMap({ try? JSONSerialization.jsonObject(with: $0) as? [String: Any] })?["jsVersion"] { info["jsVersion"] = v }
      info.removeValue(forKey: "bundleId")
      bootEnv["ota"] = info
      env["bundle"] = bootEnv["bundle"]
      env["ota"] = info
    }
    env["dark"] = (window?.traitCollection ?? UIScreen.main.traitCollection).userInterfaceStyle == .dark
    // A dev sign-in's one-time token was spent by the first run.
    if var vars = env["env"] as? [String: String] {
      vars.removeValue(forKey: "STELLA_OTT")
      env["env"] = vars
    }
    AppLog.shared.write("info", "reloading the JS (\(reloads))")
    next.start(bundle: bundleDir.appendingPathComponent("app.js"), env: env, preloaded: preloadedOta)
    rune?.wake()
  }

  #if STELLA_DEV
  /// Dev builds' frame recordings (the debug driver's `perf?start=`), as `Documents/perf-<label>.json`.
  /// When the recording started and the process's CPU time then (ms); a launch recording runs from process start.
  private lazy var perfFrom: (at: CFTimeInterval, cpuMs: Double) = (processStart, 0)
  private var perfGpuFrom: UInt64 = 0
  private var perfWorkFrom = Work()

  private func writePerf(label: String) {
    guard let r = rune else { return }
    let wallMs = (CACurrentMediaTime() - perfFrom.at) * 1000
    let times = r.frameTimes
    var gaps: [Double] = []
    for i in 1..<max(1, times.count) { gaps.append((times[i] - times[i - 1]) * 1000) }
    let cpu = r.frameCpuUs.map { Double($0) / 1000 }
    var obj: [String: Any] = ["label": label, "frames": times.count, "gapsMs": gaps, "cpuMs": cpu, "periodMs": r.framePeriods.map { $0 * 1000 }, "kb": r.frameKb, "rssMB": Memory.residentMB(), "gpuMB": Memory.gpuMB(), "wallMs": wallMs, "processCpuMs": Memory.cpuMs() - perfFrom.cpuMs, "gpuMs": Double(sme_gpu_busy_us() &- perfGpuFrom) / 1000, "thermal": ProcessInfo.processInfo.thermalState.rawValue, "hot": RuneView.hot]
    obj["work"] = Work.now().since(perfWorkFrom)
    obj["engine"] = Trace.stopEngine()
    obj["frameAt"] = times.map { ($0 - processStart) * 1000 }
    js.traceControl(label: label, on: false)
    if let d = try? JSONSerialization.data(withJSONObject: obj) {
      let url = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0].appendingPathComponent("perf-\(label).json")
      try? d.write(to: url)
      AppLog.shared.write("info", "perf \(label): \(times.count) frames → \(url.lastPathComponent)")
    }
  }
  #endif
}

final class RootController: UIViewController {
  let rune = RuneView(frame: UIScreen.main.bounds)
  override func loadView() { view = rune }
  override var supportedInterfaceOrientations: UIInterfaceOrientationMask {
    Calls.shared.active ? .allButUpsideDown : .portrait
  }
  override var prefersHomeIndicatorAutoHidden: Bool { false }
  override var preferredStatusBarStyle: UIStatusBarStyle { .default }
}

@main
final class AppDelegate: UIResponder, UIApplicationDelegate {
  func application(_ app: UIApplication, didFinishLaunchingWithOptions opts: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
    // First: it keeps the last run's log and catches crashes from here on.
    Diagnostics.shared.start()
    // Before the engine starts: the Views VM reads the local zone from `TZ` (HostZone.swift).
    HostZone.apply()
    // Rune's scroll shift (a scroll moves the kept frame's pixels and redraws only the strip it
    // brings in) saved no GPU time on an iPhone 13 Pro Max: on a tile-based GPU its full-screen
    // copies cost what the redraw did, and most scrolled frames still drew whole. Off here; a launch environment's RUNE_SCROLL_SHIFT=1 still turns it on.
    setenv("RUNE_SCROLL_SHIFT", "0", 0)
    #if STELLA_DEV
    Trace.mark("app.didFinishLaunching")
    #endif
    Push.shared.setUp()
    Calls.shared.setUp()
    // The phone's window comes with its scene (PhoneSceneDelegate); the car's list with its own (CarPlay.swift).
    App.shared.start()
    Store.shared.start()
    // Dictation's microphone prepares itself whenever the app comes to the front.
    Mic.shared.setUp()
    return true
  }

  func application(_ app: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken token: Data) {
    Push.shared.didRegister(token)
    Calls.shared.apnsToken(token)
  }

  /// A silent push (content-available): Push.background acts on it while the app is in the background or not yet on screen.
  func application(_ app: UIApplication, didReceiveRemoteNotification userInfo: [AnyHashable: Any], fetchCompletionHandler done: @escaping (UIBackgroundFetchResult) -> Void) {
    Push.shared.background(userInfo, done)
  }

  func application(_ app: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
    Push.shared.didFail(error)
  }

  // Links the app is opened with come to its scene (PhoneSceneDelegate), and which delegate a
  // scene gets is in Info.plist's `UIApplicationSceneManifest`: the phone's window or the car screen.
}

enum Haptics {
  static func play(_ kind: String) {
    let k = kind.lowercased()
    if k.contains("success") { UINotificationFeedbackGenerator().notificationOccurred(.success); return }
    if k.contains("warning") { UINotificationFeedbackGenerator().notificationOccurred(.warning); return }
    if k.contains("error") { UINotificationFeedbackGenerator().notificationOccurred(.error); return }
    if k.contains("selection") { UISelectionFeedbackGenerator().selectionChanged(); return }
    let style: UIImpactFeedbackGenerator.FeedbackStyle = k.contains("heavy") ? .heavy : k.contains("medium") ? .medium : k.contains("rigid") ? .rigid : k.contains("soft") ? .soft : .light
    UIImpactFeedbackGenerator(style: style).impactOccurred()
  }
}

/// The keyboard's overlap with the window, for the composer to sit on it, moving in lockstep with
/// the keyboard. A hidden probe view runs UIKit's own keyboard animation (its duration and curve);
/// Rune's display link reads the probe on every tick, right before it draws, and hands the engine
/// where the keyboard will be when that frame reaches the screen (`sme_keyboard_frame`). Elements
/// riding the keyboard (`keyboard` props) move within that same frame, with no TS round trip,
/// so nothing trails the keyboard by a frame or two. TS hears where the keyboard is headed once
/// per move (`sme_keyboard`), as it starts.
final class KeyboardWatch {
  static let shared = KeyboardWatch()
  private let probe = UIView(frame: .zero)
  /// The probe's animation, copied once UIKit's commit gives it a begin time, on a layer whose
  /// clock is stopped: setting its `timeOffset` evaluates the keyboard's curve at any moment.
  private let scrub: CALayer = {
    let l = CALayer()
    l.isHidden = true
    l.speed = 0
    return l
  }()
  private var scrubbed = false
  /// Whether the last moving frame's value came off the scrub layer (dev measurements).
  private(set) var fromScrub = false
  private var target: CGFloat = 0
  private var live: CGFloat = 0
  private var until: CFTimeInterval = 0
  /// Seconds between Rune's frames, for how far ahead of now the probe runs.
  var frameDuration: CFTimeInterval = 1.0 / 120

  /// Whether a keyboard move is in flight (Rune's display link keeps ticking until it lands).
  var moving: Bool { CACurrentMediaTime() < until }

  func start() {
    probe.isHidden = true
    probe.isUserInteractionEnabled = false
    NotificationCenter.default.addObserver(forName: UIResponder.keyboardWillChangeFrameNotification, object: nil, queue: .main) { [weak self] n in
      guard let self, let end = (n.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? NSValue)?.cgRectValue, let w = App.shared.window else { return }
      if self.warming { self.heldWhileWarming = max(0, w.bounds.maxY - end.minY); return }
      self.move(to: max(0, w.bounds.maxY - end.minY), n.userInfo, in: w)
    }
    NotificationCenter.default.addObserver(forName: UIResponder.keyboardWillHideNotification, object: nil, queue: .main) { [weak self] n in
      guard let self, let w = App.shared.window else { return }
      if self.warming { self.heldWhileWarming = 0; return }
      self.move(to: 0, n.userInfo, in: w)
    }
  }

  private var warming = false
  /// Where the last notification while warming put the keyboard: the warm field's own come and
  /// go then, but so does a real tap's, whose keyboard stays up.
  private var heldWhileWarming: CGFloat?

  /// UIKit builds the keyboard (its window, layouts and key views, ~100 ms on the main thread)
  /// the first time anything takes focus, which held the first tap on the composer back that
  /// long. Built once while the app sits idle after launch, by focusing a field that is never
  /// seen and letting go in the same turn, before anything is drawn.
  func prewarm(in window: UIWindow) {
    let field = UITextField(frame: CGRect(x: -100, y: -100, width: 10, height: 10))
    field.autocorrectionType = .no
    window.addSubview(field)
    warming = true
    UIView.performWithoutAnimation {
      field.becomeFirstResponder()
      field.resignFirstResponder()
    }
    field.removeFromSuperview()
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) {
      self.warming = false
      // The latest says where the keyboard is now: down after the warm field alone, up when the
      // person tapped a field meanwhile (it has slid in by now, so it's placed at once).
      if let overlap = self.heldWhileWarming, let w = App.shared.window { self.move(to: overlap, nil, in: w) }
      self.heldWhileWarming = nil
    }
  }

  private func move(to overlap: CGFloat, _ info: [AnyHashable: Any]?, in window: UIWindow) {
    if probe.superview !== window { window.addSubview(probe) }
    if scrub.superlayer !== window.layer { window.layer.addSublayer(scrub) }
    scrubbed = false
    let end = max(0, overlap.rounded())
    if end != target, let h = App.shared.rune?.host {
      target = end
      sme_keyboard(h, Float(end))
    }
    let dur = (info?[UIResponder.keyboardAnimationDurationUserInfoKey] as? Double) ?? 0
    let curve = (info?[UIResponder.keyboardAnimationCurveUserInfoKey] as? UInt) ?? 7
    // A move that starts before the last one has landed (the keyboard called back up while it is
    // still going down, or put away again as it settles) starts from where the riders are drawn
    // now, on a probe with nothing else on it. Animated from its current state instead, UIKit
    // stacked the new animation (additive) on the old one, which runs ahead by `timeOffset` and
    // so shows its start values again in its last moments: until the new one was committed the
    // pair read as nonsense for a frame or two (the composer leaping hundreds of points ahead of
    // the keyboard, or dropping to the bottom under it, then snapping back).
    let from = live
    probe.layer.removeAllAnimations()
    UIView.performWithoutAnimation {
      probe.frame = CGRect(x: 0, y: from, width: 1, height: 1)
    }
    guard dur > 0 else {
      UIView.performWithoutAnimation {
        probe.frame = CGRect(x: 0, y: end, width: 1, height: 1)
      }
      until = CACurrentMediaTime() + 0.05
      App.shared.rune?.wake()
      return
    }
    UIView.animate(withDuration: dur, delay: 0, options: [UIView.AnimationOptions(rawValue: curve << 16)]) {
      self.probe.frame = CGRect(x: 0, y: end, width: 1, height: 1)
    }
    // A frame drawn on a tick is committed then, composited by the render server on the next
    // refresh and shown on the one after: two frames on, which is when the keyboard's own
    // animation (evaluated by the render server for the frame it shows) will be where we draw. So
    // the probe runs the keyboard's animation two frames ahead. It starts in the keyboard's own
    // transaction (begin time left to the commit, which can land tens of milliseconds after this
    // notification while UIKit sets the keyboard up) and only its local clock is ahead.
    let lead = 2 * max(frameDuration, 1.0 / 120)
    for key in probe.layer.animationKeys() ?? [] {
      guard let a = probe.layer.animation(forKey: key)?.mutableCopy() as? CAAnimation else { continue }
      a.timeOffset = lead
      probe.layer.add(a, forKey: key)
    }
    until = CACurrentMediaTime() + dur + 0.05
    App.shared.rune?.wake()
  }

  /// Rune's display link, right before `sme_frame`: where the keyboard will be when this frame
  /// shows. `target`: the link's `targetTimestamp`; the frame reaches the screen a refresh after it
  /// (see `move`), and the keyboard's curve is evaluated at exactly that time, so evenly spaced
  /// refreshes show it at evenly spaced points of its curve whenever this callback happens to run.
  func frame(_ host: OpaquePointer, target: CFTimeInterval, scale: CGFloat) {
    let y: CGFloat
    if moving {
      if let s = scrubbed ? scrubY(at: target + max(frameDuration, 1.0 / 120)) : nil {
        y = s
        fromScrub = true
      } else {
        fromScrub = false
        // Until the animation is committed (the commit gives it its begin time, which can land a
        // tick or two after the notification while UIKit sets the keyboard up) the presentation
        // doesn't say where the keyboard is: keep the last value for that tick. The keyboard
        // hasn't moved yet either.
        if uncommitted() { return }
        guard let p = probe.layer.presentation()?.frame.minY else { return }
        // An animation run ahead by `timeOffset` wraps back to its start for its last
        // `timeOffset` (Core Animation plays offset → end, then start → offset): past its end,
        // it has landed.
        if landed() { y = probe.frame.minY } else { y = p }
        copyToScrub()
      }
    } else {
      y = probe.frame.minY
    }
    // Device pixels, not points: whole points moved the riders in 3 px steps on a 3x screen,
    // a frame's movement alternating short and long around the keyboard's smooth slide.
    let px = max(1, scale)
    let v = max(0, (y * px).rounded() / px)
    guard v != live else { return }
    live = v
    sme_keyboard_frame(host, Float(v))
  }

  /// Copies the probe's committed animation onto the stopped scrub layer, at its own begin time
  /// and without the probe's lead (the scrub evaluates it at the time asked for instead).
  private func copyToScrub() {
    guard !scrubbed else { return }
    let keys = probe.layer.animationKeys() ?? []
    var anims: [(String, CAAnimation)] = []
    for key in keys {
      guard let a = probe.layer.animation(forKey: key), a.beginTime > 0, let c = a.mutableCopy() as? CAAnimation else { return }
      c.timeOffset = 0
      anims.append((key, c))
    }
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    scrub.removeAllAnimations()
    scrub.frame = probe.layer.frame
    for (key, a) in anims { scrub.add(a, forKey: key) }
    CATransaction.commit()
    scrubbed = true
  }

  /// The keyboard's top on the probe's curve at media time `t`, or nil before the scrub has it.
  private func scrubY(at t: CFTimeInterval) -> CGFloat? {
    let local = probe.layer.convertTime(t, from: nil)
    var end = true
    for key in scrub.animationKeys() ?? [] {
      guard let a = scrub.animation(forKey: key) else { continue }
      if local - a.beginTime < a.duration { end = false }
    }
    if end { return probe.frame.minY }
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    scrub.timeOffset = local
    CATransaction.commit()
    return scrub.presentation()?.frame.minY
  }

  /// Whether the probe has an animation the commit hasn't given its begin time yet.
  private func uncommitted() -> Bool {
    for key in probe.layer.animationKeys() ?? [] {
      if let a = probe.layer.animation(forKey: key), a.beginTime <= 0 { return true }
    }
    return false
  }

  private func landed() -> Bool {
    let now = probe.layer.convertTime(CACurrentMediaTime(), from: nil)
    for key in probe.layer.animationKeys() ?? [] {
      // Not yet given its start by the commit: still to run.
      guard let a = probe.layer.animation(forKey: key), a.beginTime > 0 else { return false }
      if now - a.beginTime + a.timeOffset < a.duration { return false }
    }
    return true
  }
  var liveValue: CGFloat { live }

  #if STELLA_DEV
  private weak var keyboardHost: UIView?
  /// The system keyboard's top edge on screen right now (its in-process host view's presentation), for sync measurements.
  func realKeyboardTop() -> CGFloat {
    if keyboardHost?.window == nil {
      keyboardHost = nil
      var all: [UIWindow] = []
      for scene in UIApplication.shared.connectedScenes {
        guard let ws = scene as? UIWindowScene else { continue }
        all += ws.windows
      }
      all += UIApplication.shared.windows
      for w in all where w !== App.shared.window {
        if let v = Self.find(in: w) { keyboardHost = v; break }
      }
    }
    guard let v = keyboardHost, let w = v.window else { return -1 }
    let f = v.layer.presentation()?.frame ?? v.frame
    let r = (v.superview ?? w).convert(f, to: nil)
    return r.minY
  }

  private static func find(in v: UIView) -> UIView? {
    let name = NSStringFromClass(type(of: v))
    if name.contains("UIKeyboardItemContainerView") { return v }
    for s in v.subviews { if let f = find(in: s) { return f } }
    return nil
  }
  #endif
}

enum AppFonts {
  static var sans: String? = "Manrope"
  private static let lock = NSLock()
  private static var registered = false
  private static var names: [String: [String]] = [:]

  /// Registers the app's bundled faces with UIKit too, so native text fields use Stella's font.
  static func registerBundled() {
    lock.lock()
    defer { lock.unlock() }
    guard !registered else { return }
    registered = true
    guard let dir = Bundle.main.resourceURL?.appendingPathComponent("fonts"), let files = try? FileManager.default.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil) else { return }
    for f in files where f.pathExtension == "ttf" || f.pathExtension == "otf" {
      CTFontManagerRegisterFontsForURL(f as CFURL, .process, nil)
      if let descs = CTFontManagerCreateFontDescriptorsFromURL(f as CFURL) as? [CTFontDescriptor] {
        for d in descs {
          if let fam = CTFontDescriptorCopyAttribute(d, kCTFontFamilyNameAttribute) as? String, let ps = CTFontDescriptorCopyAttribute(d, kCTFontNameAttribute) as? String {
            names[fam.lowercased(), default: []].append(ps)
          }
        }
      }
    }
  }

  static func font(family: String, size: CGFloat, weight: Double) -> UIFont? {
    registerBundled()
    let fam = family.split(separator: ",").first.map { $0.trimmingCharacters(in: .whitespaces).trimmingCharacters(in: CharacterSet(charactersIn: "\"'")) } ?? family
    lock.lock()
    let ps = names[fam.lowercased()]?.first
    lock.unlock()
    guard let ps, let base = UIFont(name: ps, size: size) else { return nil }
    // Variable faces: ask for the weight through the variation axis.
    let wght = 0x77676874 // 'wght'
    let desc = base.fontDescriptor.addingAttributes([UIFontDescriptor.AttributeName(rawValue: kCTFontVariationAttribute as String): [wght: weight]])
    return UIFont(descriptor: desc, size: size)
  }
}

enum Memory {
  /// CPU time all of the process's threads have used so far (user and system), in ms.
  static func cpuMs() -> Double {
    var u = rusage()
    getrusage(RUSAGE_SELF, &u)
    let ms = { (t: timeval) in Double(t.tv_sec) * 1000 + Double(t.tv_usec) / 1000 }
    return ms(u.ru_utime) + ms(u.ru_stime)
  }

  static func residentMB() -> Double {
    var info = task_vm_info_data_t()
    var count = mach_msg_type_number_t(MemoryLayout<task_vm_info_data_t>.size / MemoryLayout<natural_t>.size)
    let kr = withUnsafeMutablePointer(to: &info) {
      $0.withMemoryRebound(to: integer_t.self, capacity: Int(count)) { task_info(mach_task_self_, task_flavor_t(TASK_VM_INFO), $0, &count) }
    }
    return kr == KERN_SUCCESS ? Double(info.phys_footprint) / 1_048_576 : 0
  }

  /// What the process holds on the GPU (textures, buffers, drawables), in MB. On a phone it is
  /// part of the footprint.
  static func gpuMB() -> Double { Double(gpu?.currentAllocatedSize ?? 0) / 1_048_576 }
  private static let gpu = MTLCreateSystemDefaultDevice()
}

#if STELLA_DEV
@_silgen_name("proc_pid_rusage") private func proc_pid_rusage(_ pid: Int32, _ flavor: Int32, _ buffer: UnsafeMutableRawPointer) -> Int32

/// The kernel's account of what the process has cost so far: CPU instructions and cycles, the
/// energy billed to it, and how often it woke a sleeping core. Time on a CPU says little on a
/// phone (the same work takes longer on a slow core, or at a low clock); these say how much
/// work there was.
struct Work {
  var instructions: UInt64 = 0, cycles: UInt64 = 0, energyNj: UInt64 = 0, fastInstructions: UInt64 = 0, fastEnergyNj: UInt64 = 0, wakeups: UInt64 = 0
  static func now() -> Work {
    var u = rusage_info_v6()
    guard proc_pid_rusage(getpid(), 6, &u) == 0 else { return Work() }
    return Work(instructions: u.ri_instructions, cycles: u.ri_cycles, energyNj: u.ri_energy_nj, fastInstructions: u.ri_pinstructions, fastEnergyNj: u.ri_penergy_nj, wakeups: u.ri_pkg_idle_wkups &+ u.ri_interrupt_wkups)
  }
  func since(_ from: Work) -> [String: Any] {
    ["instructions": instructions &- from.instructions, "cycles": cycles &- from.cycles, "energyNj": energyNj &- from.energyNj, "fastInstructions": fastInstructions &- from.fastInstructions, "fastEnergyNj": fastEnergyNj &- from.fastEnergyNj, "wakeups": wakeups &- from.wakeups]
  }
}

/// Dev-build trace milestones (ms after process start) in Documents/marks.json: launch, JS boot,
/// the first frame, "chat.ready" from TS, background/foreground. Each mark also gets a
/// "<name>.frame" mark at the next frame drawn after it, when it reached the screen.
enum Trace {
  /// STELLA_TRACE=1: frames are recorded from boot until "chat.ready" (Documents/perf-launch.json).
  static var recordingLaunch = false
  private static var marks: [[Any]] = [["process.start", 0.0], ["process.exec", execOffsetMs()]]

  /// When the kernel started this process, relative to `processStart` (which Swift sets lazily,
  /// at the app delegate): the part of launch before any of the app's code runs.
  private static func execOffsetMs() -> Double {
    var info = kinfo_proc()
    var size = MemoryLayout<kinfo_proc>.size
    var mib: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_PID, getpid()]
    guard sysctl(&mib, 4, &info, &size, nil, 0) == 0 else { return 0 }
    let tv = info.kp_proc.p_starttime
    let started = Double(tv.tv_sec) + Double(tv.tv_usec) / 1e6
    let nowWall = Date().timeIntervalSince1970
    return ((CACurrentMediaTime() - processStart) - (nowWall - started)) * 1000
  }
  private static var awaiting: [String] = []
  private static let file = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0].appendingPathComponent("marks.json")

  static func mark(_ name: String, at t: CFTimeInterval = CACurrentMediaTime()) {
    guard Thread.isMainThread else {
      DispatchQueue.main.async { mark(name, at: t) }
      return
    }
    marks.append([name, (t - processStart) * 1000])
    awaiting.append(name)
    write()
    App.shared.rune?.wake()
  }

  /// A frame was drawn (RuneView, after presenting).
  static func drew(at t: CFTimeInterval) {
    guard !awaiting.isEmpty else { return }
    for n in awaiting where !n.hasSuffix(".frame") { marks.append([n + ".frame", (t - processStart) * 1000]) }
    awaiting.removeAll()
    write()
  }

  private static func write() {
    if let d = try? JSONSerialization.data(withJSONObject: marks) { try? d.write(to: file) }
  }

  private final class Box { var json: Any = NSNull() }

  /// The engine's frame trace (mobile/trace.rs) since `sme_trace_start`.
  static func stopEngine() -> Any {
    let box = Box()
    sme_trace_stop({ ctx, ptr, len in
      guard let ctx, let ptr else { return }
      let b = Unmanaged<Box>.fromOpaque(ctx).takeUnretainedValue()
      b.json = (try? JSONSerialization.jsonObject(with: Data(bytes: ptr, count: len))) ?? NSNull()
    }, Unmanaged.passUnretained(box).toOpaque())
    return box.json
  }
}
#endif

enum DeviceLink {
  /// The direct device link's key and paired computers (`Application Support/p2p`, js/p2p.ts) stay
  /// on this phone: out of iCloud and computer backups, so a phone restored from this one's backup
  /// pairs again instead of posing as this one to its computers. Made here before the JS can start
  /// the link, so a fresh install's key is never in a backup either.
  static func keepOutOfBackups() {
    let fm = FileManager.default
    var dir = fm.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0].appendingPathComponent("p2p", isDirectory: true)
    try? fm.createDirectory(at: dir, withIntermediateDirectories: true)
    if (try? dir.resourceValues(forKeys: [.isExcludedFromBackupKey]))?.isExcludedFromBackup == true { return }
    var values = URLResourceValues()
    values.isExcludedFromBackup = true
    do { try dir.setResourceValues(values) } catch { AppLog.shared.write("warn", "p2p folder not kept out of backups: \(error)") }
  }
}
