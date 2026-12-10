import Foundation
import MetricKit
import UIKit

/// What goes wrong on a real phone, kept so it can reach us without anyone plugging the phone in or
/// tapping TestFlight's Share (on in every build). Reports land in `Documents/diagnostics/<owner>/`,
/// one folder per account and server that was signed in when they were made (`signed-out` and
/// `mixed` for none or several), and js/diagnostics.ts moves each to that same account's own Drive
/// (`Diagnostics/Stella Rune/reports/`), only once its owner has turned on sharing, and deletes it here.
/// Reports never cross accounts: a run whose log spans a sign-out or account switch is `mixed` and
/// stays on the phone. Whatever isn't sent within 7 days is deleted. The reports:
///   - `<stamp>-crash.txt`: a signal or an uncaught exception, with the stack of the thread it hit;
///   - `<stamp>-ended-<state>.log`: the log of a run that ended while still launching or on screen
///     (a crash, a hang the user gave up on, iOS killing it), from the previous launch's log;
///   - `<stamp>-no-content.log` / `-ui-error.log` / `-boot-failed.log`: the log of this run when its
///     UI never appeared or failed;
///   - `<stamp>-metrickit-diagnostics.json` / `-metrickit-metrics.json`: Apple's own crash, hang and
///     CPU reports and daily metrics (hitch rates, CPU and GPU time) for the app, from MetricKit.
/// The process's stderr (the engine's reports and the app log) goes to `Documents/engine.log` in every
/// build; the previous launch's stays as `engine.prev.log`.
final class Diagnostics: NSObject, MXMetricManagerSubscriber {
  static let shared = Diagnostics()

  private let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
  lazy var dir: URL = docs.appendingPathComponent("diagnostics", isDirectory: true)
  private lazy var runURL = docs.appendingPathComponent("run.json")
  private lazy var crashURL = docs.appendingPathComponent("crash-latest.txt")
  lazy var logURL = docs.appendingPathComponent("engine.log")
  lazy var lagDir: URL = docs.appendingPathComponent("lag", isDirectory: true)
  private var run: [String: Any] = [:]
  private let queue = DispatchQueue(label: "stella-diagnostics")
  private var started = false
  private let ownerLock = NSLock()
  private var owner: String? = UserDefaults.standard.string(forKey: Diagnostics.ownerKey)
  private var ownerSince = Date(timeIntervalSince1970: UserDefaults.standard.double(forKey: Diagnostics.ownerSinceKey))

  private static let ownerKey = "stella.diag.owner"
  private static let ownerSinceKey = "stella.diag.ownerSince"
  private static let keepFor: TimeInterval = 7 * 24 * 60 * 60
  static let signedOut = "signed-out"
  static let mixed = "mixed"

  /// The account and server signed in now, as js/diagnostics.ts's tag, or `signed-out`.
  var ownerFolder: String {
    ownerLock.lock()
    defer { ownerLock.unlock() }
    return owner ?? Self.signedOut
  }

  /// The lag recorder's file for whoever is signed in now.
  var lagURL: URL { lagDir.appendingPathComponent("\(ownerFolder).jsonl") }

  /// The account the JS side is signed in to (`diag.owner`): a hex tag of its server and user, or nil.
  func setOwner(_ tag: String?) {
    let valid = tag.flatMap { $0.count == 32 && $0.allSatisfy(\.isHexDigit) ? $0 : nil }
    ownerLock.lock()
    let changed = valid != owner
    if changed {
      owner = valid
      ownerSince = Date()
      UserDefaults.standard.set(valid, forKey: Self.ownerKey)
      UserDefaults.standard.set(ownerSince.timeIntervalSince1970, forKey: Self.ownerSinceKey)
    }
    ownerLock.unlock()
    guard changed, started else { return }
    DispatchQueue.main.async { [weak self] in self?.noteOwner() }
  }

  /// Whose this run's log is: the one owner it had throughout, else `mixed`.
  private static func folder(ofRun run: [String: Any]) -> String {
    let owners = run["owners"] as? [String] ?? []
    return owners.count == 1 ? owners[0] : mixed
  }

  private func noteOwner() {
    var owners = run["owners"] as? [String] ?? []
    let now = ownerFolder
    guard !owners.contains(now) else { return }
    owners.append(now)
    run["owners"] = owners
    save()
  }

  static let build: String = {
    let info = Bundle.main.infoDictionary ?? [:]
    return "\(info["CFBundleShortVersionString"] as? String ?? "?") (\(info["CFBundleVersion"] as? String ?? "?"))"
  }()

  private static func stamp() -> String {
    let f = DateFormatter()
    f.locale = Locale(identifier: "en_US_POSIX")
    f.timeZone = TimeZone(identifier: "UTC")
    f.dateFormat = "yyyyMMdd-HHmmss"
    return f.string(from: Date())
  }

  private static func iso() -> String { ISO8601DateFormatter().string(from: Date()) }

  /// First thing at launch, before anything logs.
  func start() {
    guard !started else { return }
    started = true
    let fm = FileManager.default
    try? fm.createDirectory(at: dir, withIntermediateDirectories: true)
    try? fm.createDirectory(at: lagDir, withIntermediateDirectories: true)
    expire()
    let prevLog = docs.appendingPathComponent("engine.prev.log")
    try? fm.removeItem(at: prevLog)
    try? fm.moveItem(at: logURL, to: prevLog)

    // The previous run: how it ended.
    if let data = try? Data(contentsOf: runURL), let prev = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
      let state = prev["state"] as? String ?? "unknown"
      if state == "launching" || state == "foreground" {
        let header = "Stella Rune \(prev["build"] as? String ?? "?"), launched \(prev["launchedAt"] as? String ?? "?"), ended while \(state == "launching" ? "launching (its UI never appeared)" : "on screen (a crash, a hang or iOS ending it)")\(prev["contentAt"].map { ", first content at \($0)" } ?? "").\n\n"
        stage(log: prevLog, header: header, name: "ended-\(state)", folder: Self.folder(ofRun: prev))
      }
    }
    if let size = (try? fm.attributesOfItem(atPath: crashURL.path))?[.size] as? Int, size > 0 {
      let prev = (try? Data(contentsOf: runURL)).flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] } ?? [:]
      let target = folderURL(Self.folder(ofRun: prev))
      try? fm.createDirectory(at: target, withIntermediateDirectories: true)
      try? fm.moveItem(at: crashURL, to: target.appendingPathComponent("\(Self.stamp())-crash.txt"))
    }

    // This run.
    run = ["build": Self.build, "launchedAt": Self.iso(), "state": "launching", "device": UIDevice.current.model, "os": UIDevice.current.systemVersion, "owners": [ownerFolder]]
    save()
    freopen(logURL.path, "w", stderr)
    setvbuf(stderr, nil, _IOLBF, 0)
    installCrashHandlers()
    MXMetricManager.shared.add(self)
    let nc = NotificationCenter.default
    // On screen means the phone's: the app also runs for the car screen alone (Scenes.swift).
    PhoneScreen.observe(.background) { [weak self] in self?.set(state: "background") }
    PhoneScreen.observe(.inactive) { [weak self] in self?.set(state: "inactive") }
    PhoneScreen.observe(.active) { [weak self] in
      guard let self else { return }
      self.set(state: self.run["contentAt"] == nil ? "launching" : "foreground")
    }
    nc.addObserver(forName: UIApplication.willTerminateNotification, object: nil, queue: .main) { [weak self] _ in self?.set(state: "background") }
    // A UI that hasn't appeared 12 s after the phone's screen first showed the app: keep this run's
    // log now (the JS may never send it).
    var armed = false
    PhoneScreen.observe(.foreground) { [weak self] in
      guard !armed else { return }
      armed = true
      DispatchQueue.main.asyncAfter(deadline: .now() + 12) { [weak self] in
        guard let self, self.run["contentAt"] == nil else { return }
        AppLog.shared.write("error", "the app's UI hasn't appeared 12 s after launch")
        self.snapshot(reason: "no-content")
      }
    }
  }

  /// The car screen showed the app while the phone's doesn't: a run that ends before the phone
  /// shows it ended out of sight, not while launching.
  func carScreenShown() {
    guard run["contentAt"] == nil, !PhoneScreen.inFront else { return }
    set(state: "background")
  }

  /// The UI drew its first content (App `firstContent`).
  func contentShown() {
    guard run["contentAt"] == nil else { return }
    run["contentAt"] = Self.iso()
    set(state: PhoneScreen.isActive ? "foreground" : PhoneScreen.inFront ? "inactive" : "background")
  }

  /// This run's log as a report now (the JS saw its UI fail: `diag.snapshot`).
  func snapshot(reason: String) {
    fflush(stderr)
    let header = "Stella Rune \(Self.build), launched \(run["launchedAt"] as? String ?? "?"): \(reason) at \(Self.iso()).\n\n"
    stage(log: logURL, header: header, name: reason, folder: Self.folder(ofRun: run))
  }

  private func set(state: String) {
    guard run["state"] as? String != state else { return }
    run["state"] = state
    save()
  }

  private func save() {
    guard let data = try? JSONSerialization.data(withJSONObject: run) else { return }
    try? data.write(to: runURL, options: .atomic)
  }

  private func folderURL(_ folder: String) -> URL { dir.appendingPathComponent(folder, isDirectory: true) }

  /// A copy of a log (its last 512 KB) as a report of `folder`'s owner.
  private func stage(log: URL, header: String, name: String, folder: String) {
    let target = folderURL(folder)
    queue.async {
      guard let data = try? Data(contentsOf: log) else { return }
      var out = Data(header.utf8)
      out.append(data.suffix(512 * 1024))
      try? FileManager.default.createDirectory(at: target, withIntermediateDirectories: true)
      try? out.write(to: target.appendingPathComponent("\(Self.stamp())-\(name).log"))
      Self.trim(target)
    }
  }

  /// At most 20 reports wait per owner (an owner who never shares keeps only the newest).
  private static func trim(_ dir: URL) {
    let fm = FileManager.default
    guard let names = try? fm.contentsOfDirectory(atPath: dir.path), names.count > 20 else { return }
    for name in names.sorted().dropLast(20) { try? fm.removeItem(at: dir.appendingPathComponent(name)) }
  }

  /// Reports and lag logs not sent within a week are deleted, and so is anything from builds that
  /// kept them without an owner (loose files in `diagnostics/`, `Documents/lag-log.jsonl`).
  private func expire() {
    let fm = FileManager.default
    let cutoff = Date().addingTimeInterval(-Self.keepFor)
    let old = { (url: URL) -> Bool in
      ((try? fm.attributesOfItem(atPath: url.path))?[.modificationDate] as? Date).map { $0 < cutoff } ?? true
    }
    try? fm.removeItem(at: docs.appendingPathComponent("lag-log.jsonl"))
    for name in (try? fm.contentsOfDirectory(atPath: dir.path)) ?? [] {
      let url = dir.appendingPathComponent(name)
      var isDir: ObjCBool = false
      guard fm.fileExists(atPath: url.path, isDirectory: &isDir), isDir.boolValue else {
        try? fm.removeItem(at: url)
        continue
      }
      let files = (try? fm.contentsOfDirectory(atPath: url.path)) ?? []
      for file in files where old(url.appendingPathComponent(file)) { try? fm.removeItem(at: url.appendingPathComponent(file)) }
      if ((try? fm.contentsOfDirectory(atPath: url.path)) ?? []).isEmpty { try? fm.removeItem(at: url) }
    }
    for name in (try? fm.contentsOfDirectory(atPath: lagDir.path)) ?? [] where old(lagDir.appendingPathComponent(name)) {
      try? fm.removeItem(at: lagDir.appendingPathComponent(name))
    }
  }

  // MARK: MetricKit

  func didReceive(_ payloads: [MXDiagnosticPayload]) {
    for p in payloads { write(p.jsonRepresentation(), kind: "metrickit-diagnostics", since: p.timeStampBegin) }
  }

  func didReceive(_ payloads: [MXMetricPayload]) {
    for p in payloads { write(p.jsonRepresentation(), kind: "metrickit-metrics", since: p.timeStampBegin) }
  }

  /// A MetricKit payload covers up to a day: it is the current owner's only if they were signed in for all of it.
  private func write(_ data: Data, kind: String, since: Date) {
    ownerLock.lock()
    let folder = ownerSince <= since ? (owner ?? Self.signedOut) : Self.mixed
    ownerLock.unlock()
    let target = folderURL(folder)
    queue.async {
      try? FileManager.default.createDirectory(at: target, withIntermediateDirectories: true)
      try? data.write(to: target.appendingPathComponent("\(Self.stamp())-\(UUID().uuidString.prefix(4))-\(kind).json"))
      Self.trim(target)
    }
    AppLog.shared.write("info", "[diagnostics] MetricKit \(kind) (\(data.count) bytes)")
  }

  // MARK: crashes

  private func installCrashHandlers() {
    crashFd = open(crashURL.path, O_WRONLY | O_CREAT | O_TRUNC, 0o644)
    NSSetUncaughtExceptionHandler { e in
      let text = "Stella Rune \(Diagnostics.build): uncaught exception \(e.name.rawValue): \(e.reason ?? "")\n\n" + e.callStackSymbols.joined(separator: "\n") + "\n"
      text.withCString { p in _ = Darwin.write(crashFd, p, strlen(p)) }
    }
    crashHeader = strdup("Stella Rune \(Diagnostics.build): signal ")
    for sig in [SIGABRT, SIGSEGV, SIGBUS, SIGILL, SIGTRAP, SIGFPE] {
      signal(sig, crashSignal)
    }
  }
}

// What the signal handler uses: set up before any signal, then only async-signal-safe calls.
private var crashFd: Int32 = -1
private var crashHeader: UnsafeMutablePointer<CChar>?

private func crashSignal(_ sig: Int32) {
  if crashFd >= 0 {
    if let h = crashHeader { _ = write(crashFd, h, strlen(h)) }
    var digits: [CChar] = Array(repeating: 0, count: 8)
    var n = sig
    var i = 6
    repeat {
      digits[i] = CChar(48 + n % 10)
      n /= 10
      i -= 1
    } while n > 0 && i >= 0
    digits[7] = 10
    digits.withUnsafeBufferPointer { b in _ = write(crashFd, b.baseAddress! + i + 1, 7 - i) }
    var frames = [UnsafeMutableRawPointer?](repeating: nil, count: 128)
    let count = backtrace(&frames, 128)
    backtrace_symbols_fd(&frames, count, crashFd)
  }
  // The system's own handling next (its crash report, MetricKit's).
  signal(sig, SIG_DFL)
  raise(sig)
}
