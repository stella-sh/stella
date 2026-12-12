#if STELLA_DEV
import JavaScriptCore
import UIKit
import UniformTypeIdentifiers
import WebKit

/// Drives the app from the outside in dev builds, so the Simulator can be exercised without the
/// host's mouse. Each line appended to `Documents/driver.txt` (the app's data container) is one
/// `<action>?…` command, also accepted as a `stella-rune://debug/<action>?…` deep link:
///   tap?x=&y=                    a finger tap (points), through Rune's touch handling or a native field
///                                (a web page's own taps are logged, not made)
///   webscroll?y=                 the shown web page scrolled to y (points), as a finger would
///   webjs?js=                    JavaScript run in the shown web page (e.g. a link's click())
///   drag?x=&y=&dx=&dy=&ms=       a finger drag over ms milliseconds, released moving (flings)
///   drag?…&hold=1 / lift         the same drag left held where it ends (a mid-swipe still), and its lift
///   move?dx=&dy=&ms=[&hold=1]    the held finger carried on from where it rests
///   drag/move …&after=ms         the same, started ms later
///   type?text=                   text typed into the focused native field, as the keyboard does
///   key?name=return|backspace    a key in the focused native field
///   select?x=&y=&start=&end=     a UTF-16 range selected in the native text view at x,y
///   storefront?c=USA|FRA|none|   the App Store storefront the app sees (empty: StoreKit's own again)
///   dark?on=0|1                  the app's appearance
///   menu?pick=n                  the open menu's, sheet's or alert's nth item (an alert past its last: Cancel)
///   perf?start=label | stop=label  frame recording (Documents/perf-<label>.json)
///   jsprof?start | stop=name       JavaScriptCore's sampling profiler (Documents/jsprof-<name>.json)
///   carplay?row=<id> | voice=send|cancel   a tap on the car screen's list or its voice screen's buttons
///   mic?warm=0|1                 the prepared microphone let go, or prepared again
///   push-counts                   local OS notification and Messages journal counts only
///   rtc?stats | pin=1            call quality in rtc.json; pin=1 adds development APNs pair hash
///   net?offline=1|0              requests and sockets fail as with no connection (also STELLA_OFFLINE=1)
///   mic?reconfigure=1 | stall=1  a recording's engine stopped as by a hardware change, or silently
///   mic?stale=<n>                the next n microphone taps in a sample rate the hardware no longer has
///   pick?file=name               the open Files picker answered with Documents/<name>, as if picked there
///   press?label=                 the activation VoiceOver's double tap sends, on the element so labelled
/// JavaScriptCore's account of its heap (heapSize, heapCapacity, extraMemorySize, objectCount,
/// objectTypeCounts…). Not in its public headers; dev builds only.
@_silgen_name("JSGetMemoryUsageStatistics") private func JSGetMemoryUsageStatistics(_ ctx: JSContextRef) -> JSObjectRef
@_silgen_name("JSContextGroupEnableSamplingProfiler") private func JSContextGroupEnableSamplingProfiler(_ group: JSContextGroupRef) -> Bool
@_silgen_name("JSContextGroupDisableSamplingProfiler") private func JSContextGroupDisableSamplingProfiler(_ group: JSContextGroupRef)
@_silgen_name("JSContextGroupTakeSamplesFromSamplingProfiler") private func JSContextGroupTakeSamplesFromSamplingProfiler(_ group: JSContextGroupRef) -> JSStringRef?

enum DebugDriver {
  private static var watch: DispatchSourceFileSystemObject?
  /// Where a held drag's finger rests (`drag?…&hold=1`), for `lift`.
  private static var held: CGPoint?

  /// Watches Documents for driver.txt: runs each line, then removes the file. The app wakes only
  /// when the folder changes, so an idle app measured with the driver on stays idle.
  static func start() {
    let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
    let file = docs.appendingPathComponent("driver.txt")
    let fd = open(docs.path, O_EVTONLY)
    guard fd >= 0 else { return }
    let source = DispatchSource.makeFileSystemObjectSource(fileDescriptor: fd, eventMask: .write, queue: .main)
    source.setEventHandler { run(file, tries: 5) }
    source.setCancelHandler { close(fd) }
    source.resume()
    watch = source
    run(file, tries: 1)
  }

  /// Runs driver.txt's lines. A writer creates the file before its line lands in it, so an empty
  /// one is read again shortly.
  private static func run(_ file: URL, tries: Int) {
    guard FileManager.default.fileExists(atPath: file.path) else { return }
    guard let text = try? String(contentsOf: file, encoding: .utf8), !text.isEmpty else {
      if tries > 1 { DispatchQueue.main.asyncAfter(deadline: .now() + 0.02) { run(file, tries: tries - 1) } }
      return
    }
    try? FileManager.default.removeItem(at: file)
    for line in text.split(separator: "\n") where !line.isEmpty {
      if let url = URL(string: "stella-rune://debug/" + line) { _ = handle(url) }
    }
  }

  static func handle(_ url: URL) -> Bool {
    guard url.host == "debug", let app = App.shared.rune else { return false }
    let q = Dictionary(uniqueKeysWithValues: (URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []).map { ($0.name, $0.value ?? "") })
    let num = { (k: String, d: Double) in Double(q[k] ?? "") ?? d }
    switch url.path {
    case "/push-counts": Push.shared.debugCounts()
    case "/rtc": Calls.shared.debug(q)
    case "/open":
      // Opens the URL in Documents/open-url.txt (then deletes it) the way an app does: no
      // "Open in …?" prompt, unlike `simctl openurl`. For handing another app a sign-in link.
      let file = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0].appendingPathComponent("open-url.txt")
      if let s = try? String(contentsOf: file, encoding: .utf8), let u = URL(string: s.trimmingCharacters(in: .whitespacesAndNewlines)) {
        try? FileManager.default.removeItem(at: file)
        UIApplication.shared.open(u)
      }
    case "/tap":
      let p = CGPoint(x: num("x", 0), y: num("y", 0))
      // A native field takes the tap itself (its hit view may be one of its own subviews).
      var hit = app.hitTest(p, with: nil)
      while let v = hit, v !== app, !(v is UITextView), !(v is UITextField), !(v is WKWebView) { hit = v.superview }
      if hit is WKWebView {
        // A page takes the tap itself; the driver can't tap inside a web view.
        AppLog.shared.write("info", "driver: tap at \(Int(p.x)),\(Int(p.y)) is the page's")
        return true
      }
      if let field = hit, field !== app {
        NativeFields.shared.lastTouchEnd = CACurrentMediaTime()
        field.becomeFirstResponder()
        return true
      }
      app.inject(id: 9001, phase: 0, at: p)
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.06) {
        app.inject(id: 9001, phase: 2, at: p)
        app.tapEnded(at: p)
      }
    case "/drag", "/move":
      // `move` carries on the held finger from where it rests; `after=` (ms) starts either later.
      let from = url.path == "/move" ? held : nil
      if url.path == "/move" && from == nil { return true }
      let x = from.map { Double($0.x) } ?? num("x", 200), y = from.map { Double($0.y) } ?? num("y", 500)
      let dx = num("dx", 0), dy = num("dy", -300), ms = max(16, num("ms", 250)), after = num("after", 0) / 1000
      let steps = max(2, Int(ms / 8))
      let hold = q["hold"] == "1"
      held = hold ? CGPoint(x: x + dx, y: y + dy) : nil
      DispatchQueue.main.asyncAfter(deadline: .now() + after) {
        let t0 = CACurrentMediaTime()
        if from == nil { app.inject(id: 9002, phase: 0, at: CGPoint(x: x, y: y), time: t0) }
        for i in 1...steps {
          let f = Double(i) / Double(steps)
          // Each event carries its moment on the gesture's timeline, as a real touch's timestamp
          // does, even when the main thread hands several over at once.
          DispatchQueue.main.asyncAfter(deadline: .now() + ms / 1000 * f) {
            app.inject(id: 9002, phase: i == steps && !hold ? 2 : 1, at: CGPoint(x: x + dx * f, y: y + dy * f), time: t0 + ms / 1000 * f)
          }
        }
      }
    case "/top":
      // The status-bar tap's scroll to top.
      if let h = app.host {
        FileHandle.standardError.write(String(format: "RPL %.5f top\n", CACurrentMediaTime()).data(using: .utf8)!)
        sme_status_bar_tap(h); app.wake()
      }
    case "/replay":
      // A gesture file ({"samples": [[t, x, y, phase], …]} in Documents) played once a display
      // frame, each touch carrying its scripted time: the same file ScrollRef plays into a
      // UIScrollView.
      let file = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0].appendingPathComponent(q["file"] ?? "gesture.json")
      guard let data = try? Data(contentsOf: file), let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
        let samples = obj["samples"] as? [[Double]] else { break }
      Replay.shared.play(samples, on: app)
    case "/lift":
      if let p = held {
        held = nil
        DispatchQueue.main.asyncAfter(deadline: .now() + num("after", 0) / 1000) { app.inject(id: 9002, phase: 2, at: p, time: CACurrentMediaTime()) }
      }
    case "/pinch":
      // Two fingers about (x, y) moving from `from` to `to` points apart, horizontally, while
      // their midpoint travels (`dx`, `dy`): a pinch that pans at the same time.
      let x0 = num("x", 214), y0 = num("y", 400), a = num("from", 60), b = num("to", 200), ms = max(16, num("ms", 400))
      let mx = num("dx", 0), my = num("dy", 0)
      let x = x0, y = y0
      let steps = max(2, Int(ms / 8))
      app.inject(id: 9003, phase: 0, at: CGPoint(x: x - a / 2, y: y))
      app.inject(id: 9004, phase: 0, at: CGPoint(x: x + a / 2, y: y))
      for i in 1...steps {
        let f = Double(i) / Double(steps), d = a + (b - a) * f
        let x = x0 + mx * f, y = y0 + my * f
        DispatchQueue.main.asyncAfter(deadline: .now() + ms / 1000 * f) {
          app.inject(id: 9003, phase: i == steps ? 2 : 1, at: CGPoint(x: x - d / 2, y: y))
          app.inject(id: 9004, phase: i == steps ? 2 : 1, at: CGPoint(x: x + d / 2, y: y))
        }
      }
    case "/type":
      (firstResponder(in: app) as? UIKeyInput)?.insertText(q["text"] ?? "")
    case "/paste":
      // `text` lands in the focused field as one edit over the selection, as a paste does. The
      // pasteboard is left alone: on a real phone it is the owner's clipboard, and reading it to
      // put it back would ask them to allow pasting.
      let text = q["text"] ?? ""
      if let field = firstResponder(in: app) as? UITextInput, let range = field.selectedTextRange {
        field.replace(range, withText: text)
      } else {
        (firstResponder(in: app) as? UIKeyInput)?.insertText(text)
      }
    case "/key":
      guard let input = firstResponder(in: app) as? UIKeyInput else { break }
      switch q["name"] {
      case "backspace": input.deleteBackward()
      default: input.insertText("\n")
      }
    case "/select":
      // What a finger's word selection leaves: the text view under the point with that range selected.
      var hit = app.hitTest(CGPoint(x: num("x", 0), y: num("y", 0)), with: nil)
      while let v = hit, !(v is UITextView) { hit = v.superview }
      guard let tv = hit as? UITextView else { break }
      tv.becomeFirstResponder()
      tv.selectedRange = NSRange(location: Int(num("start", 0)), length: Int(num("end", 0) - num("start", 0)))
      tv.scrollRangeToVisible(tv.selectedRange)
      tv.delegate?.textViewDidChangeSelection?(tv)
    case "/clip":
      // Puts what someone copies on the pasteboard: `images=N` photos (each its own item, as
      // Photos copies several), `pdf=1` a document as Files copies one, `text=` text.
      var items: [[String: Any]] = []
      let colors: [UIColor] = [.systemTeal, .systemOrange, .systemPurple, .systemGreen]
      for i in 0..<Int(num("images", 0)) {
        let size = CGSize(width: 1200, height: 900)
        let image = UIGraphicsImageRenderer(size: size).image { ctx in
          colors[i % colors.count].setFill(); ctx.fill(CGRect(origin: .zero, size: size))
          let label = "Pasted \(i + 1)" as NSString
          label.draw(at: CGPoint(x: 80, y: 360), withAttributes: [.font: UIFont.boldSystemFont(ofSize: 150), .foregroundColor: UIColor.white])
        }
        if let png = image.pngData() { items.append([UTType.png.identifier: png]) }
      }
      if q["pdf"] == "1" {
        let pdf = UIGraphicsPDFRenderer(bounds: CGRect(x: 0, y: 0, width: 612, height: 792)).pdfData { ctx in
          ctx.beginPage(); ("A pasted document" as NSString).draw(at: CGPoint(x: 72, y: 72), withAttributes: [.font: UIFont.systemFont(ofSize: 24)])
        }
        items.append([UTType.pdf.identifier: pdf])
      }
      if let text = q["text"] { items.append([UTType.utf8PlainText.identifier: text]) }
      UIPasteboard.general.items = items
      AppLog.shared.write("info", "debug driver: clip \(items.count) items")
    case "/editpaste":
      // What choosing Paste in the field's menu does, after asking whether the menu offers it.
      guard let r = firstResponder(in: app) else { break }
      let offered = r.canPerformAction(#selector(UIResponderStandardEditActions.paste(_:)), withSender: nil)
      AppLog.shared.write("info", "debug driver: paste offered \(offered)")
      if offered {
        r.perform(#selector(UIResponderStandardEditActions.paste(_:)), with: nil)
      }
    case "/menu":
      Menus.shared.debugPick(Int(num("pick", 0)))
    case "/webscroll":
      NativeWebViews.shared.debugScroll(to: num("y", 0))
    case "/webjs":
      NativeWebViews.shared.debugEval(q["js"] ?? "")
    case "/askreply":
      AskReplies.shared.debugReply(action: q["action"] ?? "", text: q["text"].flatMap { $0.isEmpty ? nil : $0 }, after: num("after", 0))
    case "/storefront":
      Store.shared.debugStandIn(q["c"] ?? "")
    case "/dark":
      App.shared.window?.overrideUserInterfaceStyle = q["on"] == "1" ? .dark : .light
    case "/a11y":
      // Reduce Transparency (glass solid) as the system setting would, for measurements.
      if let h = app.host { sme_accessibility(h, q["rt"] == "1", false, false); app.wake() }
    case "/press":
      let label = q["label"] ?? ""
      AppLog.shared.write("info", "a11y press '\(label)': \(app.accessibility.press(label))")
    case "/net":
      // offline=1|0: the app's requests and sockets fail as with no connection, or work again.
      let offline = q["offline"] == "1"
      App.shared.js.perform { App.shared.js.setSimulatedOffline(offline) }
    case "/carplay":
      // row=<id> | voice=send|cancel: the car screen's taps (CarPlay.swift).
      CarPlay.shared.debug(q)
    case "/mic":
      // The prepared microphone let go (warm=0) or prepared again (warm=1), to weigh what holding it costs.
      // reconfigure=1 / stall=1: a recording's engine stopped as another app's sound makes iOS stop
      // it (with its configuration-change notice), or its buffers stopping without one.
      if let n = q["stale"].flatMap({ Int($0) }) { Mic.shared.staleNextTaps(n) }
      else if q["reconfigure"] == "1" { Mic.shared.simulateTrouble(notify: true) }
      else if q["stall"] == "1" { Mic.shared.simulateTrouble(notify: false) }
      else if q["warm"] == "0" { Mic.shared.letGo() } else { Mic.shared.prewarm() }
    case "/gc":
      // A full JavaScriptCore collection, then the footprint, for leak checks.
      App.shared.js.perform {
        guard let ctx = App.shared.js.context else { return }
        // `collect=0` only reads the account, leaving the collector to its own schedule.
        if q["collect"] != "0" { JSGarbageCollect(ctx.jsGlobalContextRef) }
        AppLog.shared.write("info", String(format: "gc: footprint %.1f MB, on the GPU %.1f MB", Memory.residentMB(), Memory.gpuMB()))
        // Where the memory is, to Documents/mem-<name>.json (`gc?name=`): the footprint, the
        // GPU's part of it, and JavaScriptCore's own account of its heap by kind of object.
        var out: [String: Any] = ["footprintMB": Memory.residentMB(), "gpuMB": Memory.gpuMB()]
        if let stats = JSValue(jsValueRef: JSGetMemoryUsageStatistics(ctx.jsGlobalContextRef), in: ctx)?.toDictionary() { out["js"] = stats }
        // The shared texts are kept by this thread (the JS run's); the rest of the engine's own
        // account (images kept, tree, textures) is read on the main thread.
        var texts: UInt64 = 0, textBytes: UInt64 = 0
        sme_kept_texts(&texts, &textBytes)
        let name = q["name"] ?? "0"
        DispatchQueue.main.async {
          final class Text { var json = "" }
          let box = Text()
          if let host = App.shared.rune?.host {
            sme_account(host, { ctx, ptr, len in
              guard let ctx, let ptr else { return }
              Unmanaged<Text>.fromOpaque(ctx).takeUnretainedValue().json = String(decoding: UnsafeBufferPointer(start: ptr, count: len), as: UTF8.self)
            }, Unmanaged.passUnretained(box).toOpaque())
          }
          var engine = (box.json.data(using: .utf8).flatMap { try? JSONSerialization.jsonObject(with: $0) } as? [String: Any]) ?? [:]
          engine["texts"] = texts
          engine["textBytes"] = textBytes
          out["engine"] = engine
          if let data = try? JSONSerialization.data(withJSONObject: out, options: [.sortedKeys]) {
            try? data.write(to: FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0].appendingPathComponent("mem-\(name).json"))
          }
        }
      }
    case "/jsprof":
      // JavaScriptCore's own sampling profiler over the JS thread (`jsprof?start`, then
      // `jsprof?stop=<name>`): every sample's stack with function names, to
      // Documents/jsprof-<name>.json. It names the JS a sample of the process can't.
      App.shared.js.perform {
        guard let ctx = App.shared.js.context, let group = JSContextGetGroup(ctx.jsGlobalContextRef) else { return }
        if q["start"] != nil {
          _ = JSContextGroupTakeSamplesFromSamplingProfiler(group)
          AppLog.shared.write("info", "jsprof: \(JSContextGroupEnableSamplingProfiler(group) ? "started" : "was running")")
        } else if let name = q["stop"] {
          JSContextGroupDisableSamplingProfiler(group)
          guard let json = JSContextGroupTakeSamplesFromSamplingProfiler(group) else { return AppLog.shared.write("info", "jsprof: no samples") }
          let text = JSStringCopyCFString(kCFAllocatorDefault, json) as String
          JSStringRelease(json)
          try? text.write(to: FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0].appendingPathComponent("jsprof-\(name).json"), atomically: true, encoding: .utf8)
          AppLog.shared.write("info", "jsprof: \(text.utf8.count) bytes")
        }
      }
    case "/stall":
      // Holds the main thread for `ms` every 50 ms, `n` times (`stall?ms=30&n=100`): frames go
      // late on purpose, to check what the lag recorder writes about it.
      let ms = Double(q["ms"] ?? "") ?? 30
      var left = Int(q["n"] ?? "") ?? 100
      Timer.scheduledTimer(withTimeInterval: 0.05, repeats: true) { t in
        Thread.sleep(forTimeInterval: ms / 1000)
        left -= 1
        if left <= 0 { t.invalidate() }
      }
    case "/crash":
      // A real crash (a bad memory access on the main thread), to check that its report reaches
      // Drive on the next launch (Diagnostics.swift, js/diagnostics.ts).
      UnsafeMutablePointer<Int>(bitPattern: 0x8)!.pointee = 1
    case "/js":
      // JavaScript run in the app's own context (`js?code=…[&out=name]`); what it evaluates to
      // lands in Documents/js-<name>.txt.
      let code = q["code"] ?? ""
      let out = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0].appendingPathComponent("js-\(q["out"] ?? "out").txt")
      App.shared.js.perform {
        let v = App.shared.js.context.evaluateScript("(function(){ try { var v = (0, eval)(\(Self.literal(code))); return typeof v === 'string' ? v : JSON.stringify(v); } catch (e) { return 'error: ' + e; } })()")
        try? (v?.toString() ?? "").write(to: out, atomically: true, encoding: .utf8)
      }
    case "/pick":
      // The system pickers run outside the app, where the driver can't tap: this answers the
      // open one the way Files does (a copy of the file, handed to the delegate).
      let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
      let copy = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
      try? FileManager.default.createDirectory(at: copy, withIntermediateDirectories: true)
      let name = q["file"] ?? ""
      let dest = copy.appendingPathComponent(name)
      guard (try? FileManager.default.copyItem(at: docs.appendingPathComponent(name), to: dest)) != nil else {
        AppLog.shared.write("warn", "driver: no Documents/\(name) to pick")
        break
      }
      var top = App.shared.window?.rootViewController
      while let p = top?.presentedViewController { top = p }
      let picker = (top as? UIDocumentPickerViewController) ?? UIDocumentPickerViewController(forOpeningContentTypes: [.item])
      picker.dismiss(animated: true)
      Pickers.shared.documentPicker(picker, didPickDocumentsAt: [dest])
    case "/frames":
      // Frames drawn so far (idle checks: two reads a few seconds apart, without perf recording).
      AppLog.shared.write("info", "frames: \(app.frames) ticks: \(app.ticks)")
    case "/blur":
      app.endEditing(true)
    case "/shot":
      // The screen as shown (Rune's Metal layer included) to Documents/shot-<name>.png, for a
      // real phone, where no screenshot tool reaches over Wi-Fi.
      guard let window = App.shared.window else { break }
      let image = UIGraphicsImageRenderer(bounds: window.bounds).image { _ in
        _ = window.drawHierarchy(in: window.bounds, afterScreenUpdates: false)
      }
      let name = q["name"] ?? "now"
      let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
      try? image.pngData()?.write(to: docs.appendingPathComponent("shot-\(name).png"))
      AppLog.shared.write("info", "debug driver: shot-\(name).png")
    case "/passlog":
      // Every GPU pass and copy of the frames drawn in the next `ms` milliseconds, one per line,
      // to Documents/passlog-<name>.txt: what a frame is made of.
      final class Lines { var text = "" }
      let noop: sme_event_cb = { _, _, _ in }
      sme_pass_log(true, noop, nil)
      let name = q["name"] ?? "now"
      DispatchQueue.main.asyncAfter(deadline: .now() + num("ms", 300) / 1000) {
        let box = Lines()
        sme_pass_log(false, { ctx, ptr, len in
          guard let ctx, let ptr else { return }
          Unmanaged<Lines>.fromOpaque(ctx).takeUnretainedValue().text = String(decoding: UnsafeBufferPointer(start: ptr, count: len), as: UTF8.self)
        }, Unmanaged.passUnretained(box).toOpaque())
        let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
        try? box.text.write(to: docs.appendingPathComponent("passlog-\(name).txt"), atomically: true, encoding: .utf8)
        AppLog.shared.write("info", "debug driver: passlog-\(name).txt")
      }
    case "/perf":
      if let label = q["start"] { App.shared.command(["cmd": "perf.start", "label": label]) }
      if let label = q["stop"] { App.shared.command(["cmd": "perf.stop", "label": label]) }
    default:
      AppLog.shared.write("warn", "debug driver: unknown \(url.path)")
    }
    return true
  }

  /// `s` as a JavaScript string literal.
  private static func literal(_ s: String) -> String {
    let d = (try? JSONSerialization.data(withJSONObject: [s])) ?? Data("[\"\"]".utf8)
    let t = String(decoding: d, as: UTF8.self)
    return String(t.dropFirst().dropLast())
  }

  final class Replay: NSObject {
    static let shared = Replay()
    private var samples: [[Double]] = []
    private var next = 0
    private var t0 = 0.0
    private var link: CADisplayLink?
    private weak var app: RuneView?

    func play(_ samples: [[Double]], on app: RuneView) {
      link?.invalidate()
      self.samples = samples
      self.app = app
      next = 0
      t0 = 0
      let l = CADisplayLink(target: self, selector: #selector(tick))
      l.add(to: .main, forMode: .common)
      link = l
      FileHandle.standardError.write(String(format: "RPL %.5f start\n", CACurrentMediaTime()).data(using: .utf8)!)
    }

    @objc private func tick() {
      let now = CACurrentMediaTime()
      if t0 == 0 { t0 = now }
      while next < samples.count {
        let s = samples[next]
        let at = t0 + s[0]
        if at > now { break }
        app?.inject(id: 9005, phase: UInt32(s[3]), at: CGPoint(x: s[1], y: s[2]), time: at)
        next += 1
      }
      if next >= samples.count {
        link?.invalidate()
        link = nil
      }
    }
  }

  private static func firstResponder(in view: UIView) -> UIResponder? {
    if view.isFirstResponder { return view }
    for sub in view.subviews { if let r = firstResponder(in: sub) { return r } }
    return nil
  }
}
#endif
