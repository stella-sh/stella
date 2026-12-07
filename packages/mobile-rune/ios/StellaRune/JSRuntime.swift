import CryptoKit
import Foundation
import JavaScriptCore
import Security
import UIKit

/// Stella's TS/JSX app runs in the system's JavaScriptCore (no extra runtime) on its own
/// thread, as React Native runs JS off the main thread: React renders and commits there, and
/// the main thread only draws. `__native` is the whole surface the JS side reaches
/// (js/natives.d.ts): the engine bridge (`push`), timers, fetch, WebSocket, storage, crypto,
/// logging and app commands. Polyfills for the web APIs are JS (js/polyfills.ts).
final class JSRuntime: NSObject, URLSessionDataDelegate, URLSessionWebSocketDelegate {
  private static let fileWrites = DispatchQueue(label: "stella.js.file-writes", qos: .utility)
  /// Bytes `writeFileAsync` handed `fileWrites` that aren't on disk yet, by path: `readText` of the
  /// path answers with them, so JS reads what it wrote. Written on the JS thread, cleared on the queue.
  private final class PendingWrites {
    private let lock = NSLock()
    private var seq = 0
    private var byPath: [String: (seq: Int, data: Data)] = [:]
    func add(_ path: String, _ data: Data) -> Int {
      lock.lock(); defer { lock.unlock() }
      seq += 1
      byPath[path] = (seq, data)
      return seq
    }
    /// The write numbered `seq` is on disk: forget it, unless a newer one for the path waits.
    func done(_ path: String, _ seq: Int) {
      lock.lock(); defer { lock.unlock() }
      if byPath[path]?.seq == seq { byPath.removeValue(forKey: path) }
    }
    subscript(path: String) -> Data? { lock.lock(); defer { lock.unlock() }; return byPath[path]?.data }
  }
  private static let pendingWrites = PendingWrites()

  /// Replaces the file in one step, so a write cut short never leaves half a file.
  private static func write(_ data: Data, to path: String) -> Bool {
    let url = URL(fileURLWithPath: path)
    try? FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
    return (try? data.write(to: url, options: .atomic)) != nil
  }

  private static func append(_ data: Data, to path: String) -> Bool {
    let url = URL(fileURLWithPath: path)
    if !FileManager.default.fileExists(atPath: path) {
      try? FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
      return FileManager.default.createFile(atPath: path, contents: data)
    }
    guard let h = try? FileHandle(forWritingTo: url) else { return false }
    defer { try? h.close() }
    return (try? h.seekToEnd()) != nil && (try? h.write(contentsOf: data)) != nil
  }

  private var thread: Thread!
  private var runLoop: CFRunLoop?
  private let ready = DispatchSemaphore(value: 0)
  private(set) var context: JSContext!
  private var timers: [Int: Timer] = [:]
  private var repeating = Set<Int>()
  /// Count of currently scheduled one-shot timers so `fireDueTimers()` is an O(1) no-op on every
  /// `perform()` call when none exist (and avoids heap-allocating a filtered dictionary when they do).
  private var oneShotCount = 0
  private lazy var session: URLSession = {
    let q = OperationQueue()
    q.maxConcurrentOperationCount = 1
    let cfg = URLSessionConfiguration.default
    cfg.httpCookieStorage = .shared
    cfg.requestCachePolicy = .reloadIgnoringLocalCacheData
    return URLSession(configuration: cfg, delegate: self, delegateQueue: q)
  }()
  /// Task ids → JS ids, read on the session's queue and written on the JS thread.
  /// Each read and change happens whole under the lock (a copy changed and written back would
  /// drop a change the other thread made in between).
  private final class Ids {
    private let lock = NSLock()
    private var ids: [Int: Int] = [:]
    subscript(task task: Int) -> Int? {
      get { lock.lock(); defer { lock.unlock() }; return ids[task] }
      set { lock.lock(); ids[task] = newValue; lock.unlock() }
    }
    func removeValue(forKey task: Int) -> Int? { lock.lock(); defer { lock.unlock() }; return ids.removeValue(forKey: task) }
  }
  private let fetchIds = Ids()
  private let socketIds = Ids()
  private var sockets: [Int: URLSessionWebSocketTask] = [:]
  private let storage = UserDefaults(suiteName: "stella-rune-storage")!
  var onAppCommand: (([String: Any]) -> Void)?
  let log = AppLog.shared
  /// When JS started and when the bundle finished evaluating (ms since process start).
  private(set) var evalMs: Double = 0
  /// While the bundle's top level runs (JS thread).
  private var evaluating = false

  func start(bundle: URL, env: [String: Any], preloaded: Data? = nil) {
    thread = Thread { [weak self] in self?.main(bundle: bundle, env: env, preloaded: preloaded) }
    thread.name = "stella-js"
    thread.qualityOfService = .userInteractive
    thread.stackSize = 8 << 20
    thread.start()
    ready.wait()
  }

  /// Runs `block` on the JS thread.
  /// Runs `block` (an event from outside: input, a fetch, a socket message) as the JS thread's next
  /// task, after any timer already due. The run loop serves every performed block in one pass before
  /// its timers, so a burst of socket messages would otherwise all run ahead of a `setTimeout(0)`
  /// queued by the first (React's scheduler, which flushes effects there); a browser runs that task
  /// in between, and without it each message's effects pile onto the next until React gives up
  /// ("Maximum update depth exceeded").
  func perform(_ block: @escaping () -> Void) {
    guard let rl = runLoop, !stopped else { return }
    #if STELLA_DEV
    let queued = CACurrentMediaTime()
    #endif
    CFRunLoopPerformBlock(rl, CFRunLoopMode.defaultMode.rawValue) { [weak self] in
      guard let self, !self.stopped else { return }
      #if STELLA_DEV
      self.waited(since: queued)
      #endif
      self.fireDueTimers()
      block()
    }
    CFRunLoopWakeUp(rl)
  }

  /// Set once `stop()` has ended this runtime: nothing more reaches its JS.
  private var stopped = false
  /// Cached hot JS entrypoints (`__runeEvent`, `__timerFire`, `__rafFire`, etc.) on the JS thread.
  private var cachedCallbacks: [String: JSValue] = [:]
  /// FIFO queue coalescing bursts of engine→JS event lines into one runloop wakeup.
  private let pendingLinesLock = NSLock()
  private var pendingLines: [String] = []
  private var deliverScheduled = false

  /// Fires display-link-synced `requestAnimationFrame` callbacks on the JS thread with the target
  /// presentation timestamp (`CACurrentMediaTime() * 1000`).
  func fireAnimationFrame(atMs: Double) {
    perform { [weak self] in self?.call("__rafFire", [atMs]) }
  }

  /// Ends this runtime for a reload (`app.reload`, a switch to another server): its timers,
  /// requests and sockets stop, its thread leaves its run loop, and nothing more is delivered to
  /// its JS. The app has already unmounted its UI, so the engine holds none of its elements.
  func stop() {
    perform { [weak self] in
      guard let self else { return }
      self.stopped = true
      self.cachedCallbacks.removeAll()
      self.pendingLinesLock.lock()
      self.pendingLines.removeAll()
      self.deliverScheduled = false
      self.pendingLinesLock.unlock()
      for t in self.timers.values { t.invalidate() }
      self.timers.removeAll()
      self.repeating.removeAll()
      self.oneShotCount = 0
      for task in self.sockets.values { task.cancel(with: .goingAway, reason: nil) }
      self.sockets.removeAll()
      self.session.invalidateAndCancel()
      if let rl = self.runLoop { CFRunLoopStop(rl) }
    }
  }

  /// Fires the one-shot timers whose time has come, oldest first, each as its own call (so its
  /// microtasks settle before the next). Ones they queue that are already due run too, up to a bound.
  private func fireDueTimers() {
    if oneShotCount == 0 { return }
    var budget = 64
    while budget > 0 && oneShotCount > 0 {
      let now = CFAbsoluteTimeGetCurrent()
      var bestId: Int? = nil
      var bestTimer: Timer? = nil
      var bestDate = now
      for (id, t) in timers {
        if repeating.contains(id) || !t.isValid { continue }
        let fd = t.fireDate.timeIntervalSinceReferenceDate
        if fd <= bestDate {
          bestDate = fd
          bestId = id
          bestTimer = t
        }
      }
      guard let id = bestId, let t = bestTimer else { return }
      #if STELLA_DEV
      stallMs = max(stallMs, (now - bestDate) * 1000)
      #endif
      t.invalidate()
      if timers.removeValue(forKey: id) != nil { oneShotCount = max(0, oneShotCount - 1) }
      call("__timerFire", [id])
      budget -= 1
    }
  }

  private func main(bundle: URL, env: [String: Any], preloaded: Data?) {
    runLoop = CFRunLoopGetCurrent()
    // A source keeps the run loop alive while nothing else is scheduled.
    var ctxSrc = CFRunLoopSourceContext()
    ctxSrc.perform = { _ in }
    let keep = CFRunLoopSourceCreate(nil, 0, &ctxSrc)
    CFRunLoopAddSource(runLoop, keep, .defaultMode)
    let ctx = JSContext()!
    context = ctx
    ctx.name = "Stella"
    // Safari's Web Inspector can run any JS in this context (the Keychain's secrets, the
    // session): development builds only.
    #if STELLA_DEV
    ctx.isInspectable = true
    #endif
    ctx.exceptionHandler = { [weak self] _, ex in
      let stack = ex?.objectForKeyedSubscript("stack")?.toString() ?? ""
      self?.log.write("error", "uncaught: \(ex?.toString() ?? "?")\n\(stack)")
      // A throw out of the bundle's own evaluation (a module failing as it loads) means it can't run.
      if self?.evaluating == true { Ota.shared.evaluationThrew(ex?.toString() ?? "?") }
    }
    install(ctx, env: env)
    ready.signal()
    let t0 = CACurrentMediaTime()
    #if STELLA_DEV
    Trace.mark("js.eval.start", at: t0)
    #endif
    do {
      let src: String
      if let preloaded {
        guard let decoded = String(data: preloaded, encoding: .utf8) else {
          throw CocoaError(.fileReadInapplicableStringEncoding)
        }
        src = decoded
      } else {
        src = try String(contentsOf: bundle, encoding: .utf8)
      }
      evaluating = true
      ctx.evaluateScript(src, withSourceURL: bundle)
      evaluating = false
      evalMs = (CACurrentMediaTime() - t0) * 1000
      #if STELLA_DEV
      Trace.mark("js.eval.end")
      #endif
      log.write("info", String(format: "bundle evaluated in %.1f ms (%d KB)", evalMs, src.utf8.count / 1024))
    } catch {
      log.write("error", "no bundle at \(bundle.path): \(error)")
      Ota.shared.evaluationThrew("unreadable bundle: \(error.localizedDescription)")
    }
    while !stopped {
      autoreleasepool { _ = CFRunLoopRunInMode(.defaultMode, 1e9, false) }
    }
    log.write("info", "JS runtime stopped")
  }

  // MARK: natives

  private func bytes(of v: JSValue) -> Data? {
    guard let ctxRef = v.context?.jsGlobalContextRef, let obj = v.jsValueRef, v.isObject else {
      if v.isString { return v.toString().data(using: .utf8) }
      return nil
    }
    let o = JSValueToObject(ctxRef, obj, nil)
    let type = JSValueGetTypedArrayType(ctxRef, obj, nil)
    if type == kJSTypedArrayTypeArrayBuffer {
      guard let p = JSObjectGetArrayBufferBytesPtr(ctxRef, o, nil) else { return Data() }
      return Data(bytes: p, count: JSObjectGetArrayBufferByteLength(ctxRef, o, nil))
    }
    if type == kJSTypedArrayTypeNone { return nil }
    guard let p = JSObjectGetTypedArrayBytesPtr(ctxRef, o, nil) else { return Data() }
    let off = JSObjectGetTypedArrayByteOffset(ctxRef, o, nil)
    let len = JSObjectGetTypedArrayByteLength(ctxRef, o, nil)
    return Data(bytes: p.advanced(by: off), count: len)
  }

  /// A Uint8Array copy of `data` in the JS context.
  func u8(_ data: Data) -> JSValue {
    let ctxRef = context.jsGlobalContextRef!
    let arr = JSObjectMakeTypedArray(ctxRef, kJSTypedArrayTypeUint8Array, data.count, nil)!
    if data.count > 0, let p = JSObjectGetTypedArrayBytesPtr(ctxRef, arr, nil) {
      data.copyBytes(to: p.assumingMemoryBound(to: UInt8.self), count: data.count)
    }
    return JSValue(jsValueRef: arr, in: context)
  }

  #if STELLA_DEV
  /// Starts or stops the JS side's trace (js/trace.ts, installed by STELLA_TRACE=1).
  func traceControl(label: String, on: Bool) {
    perform { [weak self] in
      guard let f = self?.context.globalObject.objectForKeyedSubscript("__stellaTraceCtl"), f.isObject else { return }
      f.call(withArguments: [label, on])
    }
  }
  #endif

  #if STELLA_DEV
  /// This thread's work since `lagBusy` last asked, for the dev builds' lag recorder: every call
  /// into JS is timed here, and a call returns only once the microtasks it queued have run.
  private var busyMs = 0.0, longestMs = 0.0, longestWhat = "", socketMessages = 0
  /// The longest a task (an event from outside, a timer) waited for this thread past its time:
  /// a stall, whatever kept the thread, measured without waking it.
  private var stallMs = 0.0

  private func waited(since t: CFTimeInterval) {
    stallMs = max(stallMs, (CACurrentMediaTime() - t) * 1000)
  }
  #endif

  private func call(_ name: String, _ args: [Any]) {
    // A bundle that threw before it defined its handlers (an OTA being rolled back) gets nothing.
    guard !stopped else { return }
    let f: JSValue
    if let cached = cachedCallbacks[name] {
      f = cached
    } else {
      guard let looked = context.globalObject.objectForKeyedSubscript(name), looked.isObject else { return }
      // Only cache once bundle evaluation is done so dev wrappers (jsperf/trace/lag) are captured.
      if !evaluating { cachedCallbacks[name] = looked }
      f = looked
    }
    #if STELLA_DEV
    let t0 = CACurrentMediaTime()
    f.call(withArguments: args)
    let ms = (CACurrentMediaTime() - t0) * 1000
    busyMs += ms
    if name == "__wsEvent", args.count > 1, args[1] as? String == "message" { socketMessages += 1 }
    if ms > longestMs {
      longestMs = ms
      longestWhat = ms < 30 ? String(name.dropFirst(2)) : describe(name, args)
    }
    #else
    f.call(withArguments: args)
    #endif
  }

  /// What a long call was, from the app's own code and sizes only, never an event's contents
  /// (which can hold what the user typed): a timer's delay and callback source, an engine
  /// event's type, a socket or fetch event's kind and size.
  private func describe(_ name: String, _ args: [Any]) -> String {
    let label = String(name.dropFirst(2))
    switch name {
    case "__timerFire":
      return "\(label) \(context.globalObject.objectForKeyedSubscript("__timerLabel")?.call(withArguments: [])?.toString() ?? "")"
    case "__runeEvent":
      let head = String((args.first as? String ?? "").prefix(300))
      let type = head.range(of: #""t":"[\w.-]+""#, options: .regularExpression).map { String(head[$0].dropFirst(5).dropLast()) } ?? ""
      return "\(label) \(type)"
    default:
      let kind = args.count > 1 ? (args[1] as? String ?? "") : ""
      let size = args.count > 2 ? ((args[2] as? String).map { " \($0.utf8.count) bytes" } ?? (args[2] as? JSValue).map { " \($0.forProperty("byteLength")?.toInt32() ?? 0) bytes" } ?? "") : ""
      return "\(label) \(kind)\(size)"
    }
  }

  private func install(_ ctx: JSContext, env: [String: Any]) {
    let n = JSValue(newObjectIn: ctx)!
    let set: (String, Any) -> Void = { name, fn in n.setObject(fn, forKeyedSubscript: name as NSString) }

    set("env", env)
    set("push", { [weak self] (v: JSValue) in
      // Zero-copy bridge push directly from JSC's TypedArray/ArrayBuffer pointer into `sme_push`,
      // avoiding an intermediate heap `Data` allocation + copy on every React commit.
      if let ctxRef = v.context?.jsGlobalContextRef, let obj = v.jsValueRef, v.isObject {
        let type = JSValueGetTypedArrayType(ctxRef, obj, nil)
        if type == kJSTypedArrayTypeArrayBuffer, let o = JSValueToObject(ctxRef, obj, nil), let p = JSObjectGetArrayBufferBytesPtr(ctxRef, o, nil) {
          let len = JSObjectGetArrayBufferByteLength(ctxRef, o, nil)
          sme_push(p.assumingMemoryBound(to: UInt8.self), len)
          return
        }
        if type != kJSTypedArrayTypeNone, let o = JSValueToObject(ctxRef, obj, nil), let p = JSObjectGetTypedArrayBytesPtr(ctxRef, o, nil) {
          let off = JSObjectGetTypedArrayByteOffset(ctxRef, o, nil)
          let len = JSObjectGetTypedArrayByteLength(ctxRef, o, nil)
          sme_push(p.advanced(by: off).assumingMemoryBound(to: UInt8.self), len)
          return
        }
      }
      guard let data = self?.bytes(of: v) else { return }
      data.withUnsafeBytes { buf in sme_push(buf.bindMemory(to: UInt8.self).baseAddress, buf.count) }
    } as @convention(block) (JSValue) -> Void)
    set("viewsDeliver", { (json: String) in
      var json = json
      json.withUTF8 { buf in sme_views_deliver(buf.baseAddress, buf.count) }
    } as @convention(block) (String) -> Void)
    set("log", { [weak self] (level: String, msg: String) in self?.log.write(level, msg) } as @convention(block) (String, String) -> Void)
    set("now", { CACurrentMediaTime() * 1000 } as @convention(block) () -> Double)
    set("epochNow", { Date().timeIntervalSince1970 * 1000 } as @convention(block) () -> Double)
    set("setTimer", { [weak self] (id: Int, ms: Double, repeats: Bool) in
      guard let self else { return }
      let interval = max(0, ms) / 1000
      var due = CACurrentMediaTime() + interval
      let t = Timer(timeInterval: interval, repeats: repeats) { [weak self] _ in
        guard let self else { return }
        let now = CACurrentMediaTime()
        #if STELLA_DEV
        self.waited(since: due)
        #endif
        if repeats {
          let step = max(interval, 0.0001)
          due += step * max(1, ((now - due) / step).rounded(.up))
        }
        if !repeats {
          if self.timers.removeValue(forKey: id) != nil { self.oneShotCount = max(0, self.oneShotCount - 1) }
        }
        self.call("__timerFire", [id])
      }
      let hadOld = self.timers.updateValue(t, forKey: id) != nil
      let wasRepeating = self.repeating.contains(id)
      if hadOld && !wasRepeating { self.oneShotCount = max(0, self.oneShotCount - 1) }
      if repeats {
        self.repeating.insert(id)
      } else {
        self.repeating.remove(id)
        self.oneShotCount += 1
      }
      RunLoop.current.add(t, forMode: .default)
    } as @convention(block) (Int, Double, Bool) -> Void)
    set("clearTimer", { [weak self] (id: Int) in
      guard let self else { return }
      let wasRepeating = self.repeating.remove(id) != nil
      if let t = self.timers.removeValue(forKey: id) {
        t.invalidate()
        if !wasRepeating { self.oneShotCount = max(0, self.oneShotCount - 1) }
      }
    } as @convention(block) (Int) -> Void)
    set("requestFrame", {
      DispatchQueue.main.async { App.shared.rune?.wantAnimationFrame() }
    } as @convention(block) () -> Void)
    set("post", { [weak self] (json: String) in
      guard let data = json.data(using: .utf8), let m = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return }
      DispatchQueue.main.async { self?.onAppCommand?(m) }
    } as @convention(block) (String) -> Void)
    // Storage (localStorage and the UI state): synchronous, like the web's.
    set("storageGet", { [weak self] (k: String) -> Any in self?.storage.string(forKey: k) ?? NSNull() } as @convention(block) (String) -> Any)
    set("storageSet", { [weak self] (k: String, v: String) in self?.storage.set(v, forKey: k) } as @convention(block) (String, String) -> Void)
    set("storageRemove", { [weak self] (k: String) in self?.storage.removeObject(forKey: k) } as @convention(block) (String) -> Void)
    #if STELLA_DEV
    set("lagBusy", { [weak self] () -> [Any] in
      guard let self else { return [0, 0, "", 0, 0] }
      defer { (self.busyMs, self.longestMs, self.longestWhat, self.socketMessages, self.stallMs) = (0, 0, "", 0, 0) }
      return [self.busyMs, self.longestMs, self.longestWhat, self.socketMessages, self.stallMs]
    } as @convention(block) () -> [Any])
    set("lagStallReset", { [weak self] in self?.stallMs = 0 } as @convention(block) () -> Void)
    set("lagJs", { (json: String) in
      DispatchQueue.main.async { LagRecorder.shared.jsReport(json) }
    } as @convention(block) (String) -> Void)
    set("lagRev", { () -> Int in LagRecorder.shared.revision } as @convention(block) () -> Int)
    set("lagMark", { (kind: String, seconds: Double) in
      guard let m = LagRecorder.Moment(rawValue: kind) else { return }
      DispatchQueue.main.async { LagRecorder.shared.mark(m, seconds: seconds) }
    } as @convention(block) (String, Double) -> Void)
    #endif
    set("storageKeys", { [weak self] () -> [String] in
      guard let self else { return [] }
      return Array(self.storage.dictionaryRepresentation().keys).filter { self.storage.string(forKey: $0) != nil }
    } as @convention(block) () -> [String])
    // Secrets (the Keychain, this device only): synchronous like storage, for the few values
    // that must not sit in UserDefaults (saved-logins keys, the phone's device id).
    set("secureGet", { (k: String) -> Any in Keychain.get(k) ?? NSNull() } as @convention(block) (String) -> Any)
    set("secureSet", { (k: String, v: String) -> Bool in Keychain.set(k, v) } as @convention(block) (String, String) -> Bool)
    set("secureRemove", { (k: String) in Keychain.remove(k) } as @convention(block) (String) -> Void)
    set("random", { [weak self] (count: Int) -> JSValue in
      var d = Data(count: max(count, 0))
      let status = count > 0 ? d.withUnsafeMutableBytes { SecRandomCopyBytes(kSecRandomDefault, count, $0.baseAddress!) } : errSecSuccess
      guard status == errSecSuccess, let self else {
        let context = JSContext.current()!
        context.exception = JSValue(newErrorFromMessage: "Secure random bytes are unavailable (\(status)).", in: context)
        return JSValue(undefinedIn: context)
      }
      return self.u8(d)
    } as @convention(block) (Int) -> JSValue)
    set("digest", { [weak self] (alg: String, v: JSValue) -> JSValue in
      let d = self?.bytes(of: v) ?? Data()
      let out: Data
      switch alg.uppercased() {
      case "SHA-1": out = Data(Insecure.SHA1.hash(data: d))
      case "SHA-384": out = Data(SHA384.hash(data: d))
      case "SHA-512": out = Data(SHA512.hash(data: d))
      default: out = Data(SHA256.hash(data: d))
      }
      return self!.u8(out)
    } as @convention(block) (String, JSValue) -> JSValue)
    set("hmac", { [weak self] (alg: String, key: JSValue, v: JSValue) -> JSValue in
      let k = SymmetricKey(data: self?.bytes(of: key) ?? Data())
      let d = self?.bytes(of: v) ?? Data()
      let out: Data = alg.uppercased() == "SHA-512" ? Data(HMAC<SHA512>.authenticationCode(for: d, using: k)) : Data(HMAC<SHA256>.authenticationCode(for: d, using: k))
      return self!.u8(out)
    } as @convention(block) (String, JSValue, JSValue) -> JSValue)
    set("readFile", { [weak self] (path: String) -> Any in
      guard let d = FileManager.default.contents(atPath: path) else { return NSNull() }
      return self!.u8(d)
    } as @convention(block) (String) -> Any)
    set("readFileRange", { [weak self] (path: String, offset: Double, length: Double) -> Any in
      guard let h = FileHandle(forReadingAtPath: path) else { return NSNull() }
      defer { try? h.close() }
      guard (try? h.seek(toOffset: UInt64(max(0, offset)))) != nil, let d = try? h.read(upToCount: Int(max(0, length))) else { return NSNull() }
      return self!.u8(d ?? Data())
    } as @convention(block) (String, Double, Double) -> Any)
    set("listFiles", { (path: String) -> [String] in
      ((try? FileManager.default.contentsOfDirectory(atPath: path)) ?? []).sorted()
    } as @convention(block) (String) -> [String])
    set("fileSize", { (path: String) -> Double in
      guard let a = try? FileManager.default.attributesOfItem(atPath: path), a[.type] as? FileAttributeType == .typeRegular else { return -1 }
      return (a[.size] as? NSNumber)?.doubleValue ?? -1
    } as @convention(block) (String) -> Double)
    set("readText", { (path: String) -> Any in
      if let d = JSRuntime.pendingWrites[path] { return String(data: d, encoding: .utf8) ?? NSNull() }
      return (try? String(contentsOfFile: path, encoding: .utf8)) ?? NSNull()
    } as @convention(block) (String) -> Any)
    // File writes go through one serial queue so they land in call order: `writeFile` waits for
    // its own, `writeFileLater` returns at once and leaves the disk to the queue (the chat cache
    // rewrites megabytes whenever the conversation changes; the JS thread must not wait on it).
    set("writeFile", { [weak self] (path: String, v: JSValue) -> Bool in
      guard let d = self?.bytes(of: v) else { return false }
      return JSRuntime.fileWrites.sync { JSRuntime.write(d, to: path) }
    } as @convention(block) (String, JSValue) -> Bool)
    set("writeFileLater", { [weak self] (path: String, v: JSValue) in
      guard let d = self?.bytes(of: v) else { return }
      JSRuntime.fileWrites.async { _ = JSRuntime.write(d, to: path) }
    } as @convention(block) (String, JSValue) -> Void)
    // `writeFileLater` that `readText` sees at once (a view's storage, written as it's typed in
    // and read back by key): the bytes are taken now, the disk is left to the queue.
    set("writeFileAsync", { [weak self] (path: String, v: JSValue) in
      guard let d = self?.bytes(of: v) else { return }
      let seq = JSRuntime.pendingWrites.add(path, d)
      JSRuntime.fileWrites.async {
        _ = JSRuntime.write(d, to: path)
        JSRuntime.pendingWrites.done(path, seq)
      }
    } as @convention(block) (String, JSValue) -> Void)
    set("appendFile", { [weak self] (path: String, v: JSValue) -> Bool in
      guard let d = self?.bytes(of: v) else { return false }
      return JSRuntime.fileWrites.sync { JSRuntime.append(d, to: path) }
    } as @convention(block) (String, JSValue) -> Bool)
    set("moveFile", { (from: String, to: String) -> Bool in
      JSRuntime.fileWrites.sync {
        try? FileManager.default.removeItem(atPath: to)
        return (try? FileManager.default.moveItem(atPath: from, toPath: to)) != nil
      }
    } as @convention(block) (String, String) -> Bool)
    set("removeFile", { (path: String) -> Bool in
      JSRuntime.fileWrites.sync { (try? FileManager.default.removeItem(atPath: path)) != nil }
    } as @convention(block) (String) -> Bool)
    set("fetch", { [weak self] (id: Int, req: [String: Any], body: JSValue) in
      self?.startFetch(id, req, body)
    } as @convention(block) (Int, [String: Any], JSValue) -> Void)
    set("fetchAbort", { [weak self] (id: Int) in
      guard let self else { return }
      self.session.getAllTasks { tasks in tasks.first { self.fetchIds[task: $0.taskIdentifier] == id }?.cancel() }
    } as @convention(block) (Int) -> Void)
    set("wsOpen", { [weak self] (id: Int, url: String, protocols: [String]) in self?.openSocket(id, url, protocols) } as @convention(block) (Int, String, [String]) -> Void)
    set("wsSend", { [weak self] (id: Int, v: JSValue) in
      guard let self, let task = self.sockets[id] else { return }
      let msg: URLSessionWebSocketTask.Message = v.isString ? .string(v.toString()) : .data(self.bytes(of: v) ?? Data())
      task.send(msg) { err in if let err { self.log.write("warn", "ws send: \(err)") } }
    } as @convention(block) (Int, JSValue) -> Void)
    set("wsClose", { [weak self] (id: Int, code: Int, reason: String) in
      guard let self, let task = self.sockets.removeValue(forKey: id) else { return }
      task.cancel(with: URLSessionWebSocketTask.CloseCode(rawValue: code) ?? .normalClosure, reason: reason.data(using: .utf8))
    } as @convention(block) (Int, Int, String) -> Void)
    let ctxRef = ctx.jsGlobalContextRef!
    let encode = JSObjectMakeFunctionWithCallback(ctxRef, nil, encodeUtf8Into)
    n.setObject(JSValue(jsValueRef: encode, in: ctx), forKeyedSubscript: "encodeUtf8Into" as NSString)
    ctx.setObject(n, forKeyedSubscript: "__native" as NSString)
  }

  /// Engine → TS: a JSON line from the engine, delivered on the JS thread in strict FIFO order.
  /// Coalesces bursts from one engine flush into a single runloop wakeup without reordering.
  func deliver(line: String) {
    pendingLinesLock.lock()
    pendingLines.append(line)
    let shouldSchedule = !deliverScheduled
    if shouldSchedule { deliverScheduled = true }
    pendingLinesLock.unlock()
    if shouldSchedule {
      perform { [weak self] in self?.drainPendingLines() }
    }
  }

  private func drainPendingLines() {
    var budget = 16
    while !stopped && budget > 0 {
      pendingLinesLock.lock()
      if pendingLines.isEmpty {
        deliverScheduled = false
        pendingLinesLock.unlock()
        return
      }
      let take = min(budget, pendingLines.count)
      let batch = Array(pendingLines.prefix(take))
      pendingLines.removeFirst(take)
      let more = !pendingLines.isEmpty
      if !more { deliverScheduled = false }
      pendingLinesLock.unlock()
      for line in batch {
        if stopped { return }
        // Preserve the timer boundary between engine events so React's scheduler/effects flush.
        fireDueTimers()
        call("__runeEvent", [line])
        budget -= 1
      }
      if more && budget <= 0 {
        perform { [weak self] in self?.drainPendingLines() }
        return
      }
    }
  }

  // MARK: fetch

  #if STELLA_DEV
  /// A dev build without a network, for checking the app offline in the Simulator (which can't cut
  /// one app's network): `STELLA_OFFLINE=1` at launch, or the driver's `net?offline=1|0`. Every
  /// request and socket goes to a host that doesn't exist, so it fails inside URLSession as it
  /// would with no connection, and open sockets drop.
  static var simulatedOffline = ProcessInfo.processInfo.environment["STELLA_OFFLINE"] == "1"

  func setSimulatedOffline(_ offline: Bool) {
    JSRuntime.simulatedOffline = offline
    AppLog.shared.write("info", "net: simulated \(offline ? "offline" : "online")")
    guard offline else { return }
    for task in sockets.values { task.cancel() }
  }

  private static func offlined(_ url: URL) -> URL {
    guard simulatedOffline, var c = URLComponents(url: url, resolvingAgainstBaseURL: false), c.host != nil else { return url }
    c.host = "offline.invalid"
    return c.url ?? url
  }
  #endif

  private func startFetch(_ id: Int, _ req: [String: Any], _ body: JSValue) {
    guard let s = req["url"] as? String, var url = URL(string: s) else {
      call("__fetchEvent", [id, "error", "bad url"])
      return
    }
    #if STELLA_DEV
    url = JSRuntime.offlined(url)
    #endif
    var r = URLRequest(url: url)
    r.httpMethod = (req["method"] as? String) ?? "GET"
    for (k, v) in (req["headers"] as? [String: String]) ?? [:] { r.setValue(v, forHTTPHeaderField: k) }
    // `bodyFile`: the request's body streams from a file, so the JS thread never holds it.
    if let file = req["bodyFile"] as? String {
      if (req["redirect"] as? String) == "manual" { r.setValue("manual", forHTTPHeaderField: "X-Stella-Redirect") }
      r.httpShouldHandleCookies = (req["credentials"] as? String) == "include"
      let task = session.uploadTask(with: r, fromFile: URL(fileURLWithPath: file))
      fetchIds[task: task.taskIdentifier] = id
      task.resume()
      return
    }
    if !body.isUndefined && !body.isNull { r.httpBody = bytes(of: body) }
    if (req["redirect"] as? String) == "manual" { r.setValue("manual", forHTTPHeaderField: "X-Stella-Redirect") }
    // Cookies as a browser page at stella-app:// has them: every backend is another origin, so only
    // `credentials: "include"` sends or keeps them (a stray cookie otherwise trips the backend's
    // origin check on requests the web build makes cookie-free).
    r.httpShouldHandleCookies = (req["credentials"] as? String) == "include"
    let task = session.dataTask(with: r)
    fetchIds[task: task.taskIdentifier] = id
    task.resume()
  }

  func urlSession(_ s: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse, completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
    guard let id = fetchIds[task: dataTask.taskIdentifier] else { return completionHandler(.cancel) }
    let h = response as? HTTPURLResponse
    var headers: [String: String] = [:]
    for (k, v) in h?.allHeaderFields ?? [:] { headers[String(describing: k).lowercased()] = String(describing: v) }
    let status = h?.statusCode ?? 200
    let finalURL = response.url?.absoluteString ?? ""
    perform { [weak self] in self?.call("__fetchEvent", [id, "head", status, headers, finalURL]) }
    completionHandler(.allow)
  }

  func urlSession(_ s: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
    guard let id = fetchIds[task: dataTask.taskIdentifier] else { return }
    perform { [weak self] in
      guard let self else { return }
      self.call("__fetchEvent", [id, "data", self.u8(data)])
    }
  }

  /// Upload progress, at most once per percent sent.
  func urlSession(_ s: URLSession, task: URLSessionTask, didSendBodyData bytesSent: Int64, totalBytesSent: Int64, totalBytesExpectedToSend: Int64) {
    guard totalBytesExpectedToSend > 0, let id = fetchIds[task: task.taskIdentifier] else { return }
    let percent = { (n: Int64) in n * 100 / totalBytesExpectedToSend }
    guard percent(totalBytesSent - bytesSent) != percent(totalBytesSent) else { return }
    perform { [weak self] in self?.call("__fetchEvent", [id, "sent", Double(totalBytesSent), Double(totalBytesExpectedToSend)]) }
  }

  func urlSession(_ s: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
    completionHandler(task.originalRequest?.value(forHTTPHeaderField: "X-Stella-Redirect") == "manual" ? nil : request)
  }

  func urlSession(_ s: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    if let id = socketIds.removeValue(forKey: task.taskIdentifier) {
      if let error { perform { [weak self] in self?.call("__wsEvent", [id, "error", "\(error.localizedDescription)"]) } }
      return
    }
    guard let id = fetchIds.removeValue(forKey: task.taskIdentifier) else { return }
    perform { [weak self] in
      if let error { self?.call("__fetchEvent", [id, "error", error.localizedDescription]) } else { self?.call("__fetchEvent", [id, "end"]) }
    }
  }

  // MARK: WebSocket

  private func openSocket(_ id: Int, _ url: String, _ protocols: [String]) {
    guard var u = URL(string: url) else {
      call("__wsEvent", [id, "error", "bad url"])
      return
    }
    #if STELLA_DEV
    u = JSRuntime.offlined(u)
    #endif
    let task = protocols.isEmpty ? session.webSocketTask(with: u) : session.webSocketTask(with: u, protocols: protocols)
    task.maximumMessageSize = 64 << 20
    sockets[id] = task
    socketIds[task: task.taskIdentifier] = id
    task.resume()
    receive(id, task)
  }

  private func receive(_ id: Int, _ task: URLSessionWebSocketTask) {
    task.receive { [weak self] result in
      guard let self else { return }
      switch result {
      case .success(let m):
        self.perform {
          switch m {
          case .string(let s): self.call("__wsEvent", [id, "message", s])
          case .data(let d): self.call("__wsEvent", [id, "message", self.u8(d)])
          @unknown default: break
          }
        }
        self.receive(id, task)
      case .failure:
        break
      }
    }
  }

  func urlSession(_ s: URLSession, webSocketTask: URLSessionWebSocketTask, didOpenWithProtocol proto: String?) {
    guard let id = socketIds[task: webSocketTask.taskIdentifier] else { return }
    perform { [weak self] in self?.call("__wsEvent", [id, "open", proto ?? ""]) }
  }

  func urlSession(_ s: URLSession, webSocketTask: URLSessionWebSocketTask, didCloseWith code: URLSessionWebSocketTask.CloseCode, reason: Data?) {
    guard let id = socketIds.removeValue(forKey: webSocketTask.taskIdentifier) else { return }
    let r = reason.flatMap { String(data: $0, encoding: .utf8) } ?? ""
    perform { [weak self] in
      self?.sockets.removeValue(forKey: id)
      self?.call("__wsEvent", [id, "close", code.rawValue, r])
    }
  }
}

/// The app's log: stderr plus a file in the app's Documents (read with `simctl get_app_container`).
final class AppLog {
  static let shared = AppLog()
  private let queue = DispatchQueue(label: "stella-log")
  private let handle: FileHandle?
  let url: URL

  init() {
    let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
    url = docs.appendingPathComponent("stella-rune.log")
    FileManager.default.createFile(atPath: url.path, contents: nil)
    handle = try? FileHandle(forWritingTo: url)
  }

  func write(_ level: String, _ msg: String) {
    let t = String(format: "%.3f", CACurrentMediaTime())
    let line = "[\(t)] \(level): \(msg)\n"
    queue.async { [handle] in
      FileHandle.standardError.write(line.data(using: .utf8)!)
      handle?.write(line.data(using: .utf8)!)
    }
  }
}

/// `__native.encodeUtf8Into(s, dest, at)`: `s` as UTF-8 into the Uint8Array `dest` from byte `at`,
/// a lone surrogate as U+FFFD as `TextEncoder` writes it; the bytes written, or -1 when `dest`
/// has less than three bytes a UTF-16 unit from `at`. Through JavaScriptCore's C API, so the
/// string isn't boxed as an NSString and the bytes go straight into the array: the bridge's
/// props JSON is written this way, and a JS loop is slow on a phone, where JS runs without a JIT.
private let encodeUtf8Into: JSObjectCallAsFunctionCallback = { ctx, _, _, argc, argv, _ in
  guard let ctx, argc >= 3, let argv, let destValue = argv[1], let dest = JSValueToObject(ctx, destValue, nil),
        let str = JSValueToStringCopy(ctx, argv[0], nil)
  else { return JSValueMakeNumber(ctx, -1) }
  defer { JSStringRelease(str) }
  let n = JSStringGetLength(str)
  let at = Int(JSValueToNumber(ctx, argv[2], nil))
  let room = JSObjectGetTypedArrayByteLength(ctx, dest, nil)
  guard JSValueGetTypedArrayType(ctx, destValue, nil) == kJSTypedArrayTypeUint8Array, at >= 0, at + n * 3 <= room,
        let base = JSObjectGetTypedArrayBytesPtr(ctx, dest, nil)
  else { return JSValueMakeNumber(ctx, -1) }
  guard n > 0, let chars = JSStringGetCharactersPtr(str) else { return JSValueMakeNumber(ctx, 0) }
  let out = base.advanced(by: JSObjectGetTypedArrayByteOffset(ctx, dest, nil) + at).assumingMemoryBound(to: UInt8.self)
  var i = 0, o = 0
  while i < n {
    var c = UInt32(chars[i])
    i += 1
    if c < 0x80 {
      out[o] = UInt8(c)
      o += 1
      continue
    }
    if c < 0x800 {
      out[o] = UInt8(0xC0 | (c >> 6))
      out[o + 1] = UInt8(0x80 | (c & 0x3F))
      o += 2
      continue
    }
    if c >= 0xD800 && c <= 0xDFFF {
      if c <= 0xDBFF, i < n, chars[i] >= 0xDC00, chars[i] <= 0xDFFF {
        c = 0x10000 + ((c - 0xD800) << 10) + (UInt32(chars[i]) - 0xDC00)
        i += 1
        out[o] = UInt8(0xF0 | (c >> 18))
        out[o + 1] = UInt8(0x80 | ((c >> 12) & 0x3F))
        out[o + 2] = UInt8(0x80 | ((c >> 6) & 0x3F))
        out[o + 3] = UInt8(0x80 | (c & 0x3F))
        o += 4
        continue
      }
      c = 0xFFFD
    }
    out[o] = UInt8(0xE0 | (c >> 12))
    out[o + 1] = UInt8(0x80 | ((c >> 6) & 0x3F))
    out[o + 2] = UInt8(0x80 | (c & 0x3F))
    o += 3
  }
  return JSValueMakeNumber(ctx, Double(o))
}
