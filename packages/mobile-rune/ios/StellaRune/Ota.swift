import CryptoKit
import Foundation
import UIKit

/// Over-the-air JS updates: a newer `app.js` (and its assets) without a new binary, so a UI fix
/// ships in minutes. What runs is always either the baked bundle in the app or one OTA bundle that
/// was signed by us, built for this exact native side, and checked byte for byte:
///   - `ota-base.json` (beside the baked app.js, from scripts/ota.ts `base`) names this binary's
///     native ABI (a fingerprint of the engine, this shell and the fonts), the baked bundle's
///     jsVersion and the channel (`production` / `development`) it reads.
///   - `check()` reads `https://dl.stella.sh/mobile-ota/<channel>/ios/<abi>.json`, a manifest signed
///     with a key this binary trusts (ECDSA P-256, and `p256+mldsa65` where the channel has a hybrid
///     key), and takes it only when it is for this platform, channel and ABI, newer than anything
///     taken before, and not a bundle that already failed here. Once a valid hybrid signature has
///     been seen for the channel (`OtaRatchet`), a pointer without one is refused, and an OTA bundle
///     runs only while the pointer it came with still verifies as hybrid.
///     Its files are downloaded, each checked against its SHA-256 and size, into a staging folder
///     renamed into place in one step; the next launch runs it.
///   - Every launch of an OTA bundle is on trial until its UI is on screen and has stayed up for
///     `settle` seconds: a throw while the bundle evaluates, a failed start or render error
///     (`bundle.failed` from js/entry.ts), or no UI within `window` seconds in the foreground sets
///     the bundle aside for good and starts the baked bundle in its place at once. A launch that
///     dies in the foreground before that (a crash, a hang the system kills) counts the same at the
///     next launch.
/// A rollback is a signed manifest with no bundle: the next launch runs the baked one.
final class Ota {
  static let shared = Ota()

  struct File: Codable, Equatable { let path: String; let sha256: String; let size: Int }
  /// A bundle to run (nil `bundleId`: the baked one).
  struct Entry: Codable { let bundleId: String?; let jsVersion: Int; let files: [File]; let commit: String?; var pointer: String? }
  struct Manifest: Decodable {
    let format: Int
    let platform: String
    let channel: String
    let abi: String
    let jsVersion: Int
    let bundleId: String?
    let files: [File]
    let commit: String?
  }
  struct Base: Decodable { let abi: String; let jsVersion: Int; let channel: String; let commit: String? }
  struct State: Codable {
    var abi: String
    var bakedVersion: Int
    /// What launches run (nil: the baked bundle).
    var current: Entry?
    /// Taken by `check()`, run from the next launch.
    var next: Entry?
    /// The newest manifest taken: one that isn't newer is ignored.
    var floor: Int
    /// Bundles that failed on this phone, never run again.
    var bad: [String]
    /// The OTA bundle on screen and not yet proven: still set at the next launch means that run died.
    var inFlight: String?
    /// The newest OTA bundle that passed its trial here, and the one that passed before it: a bundle
    /// that fails later (even after its own trial, `ui-error`) falls back to the newest of them that
    /// isn't itself, from the next launch (none: the baked one).
    var good: Entry?
    var goodBefore: Entry?
    /// The newest rollback taken (its manifest's jsVersion): no bundle at or below it runs again, so a
    /// later failure never brings back a kept bundle the rollback pulled.
    var rollback: Int?
    /// The bundle that took the whole UI down once after its trial (`ui-error`): a second time sets it
    /// aside for good, the first only runs the baked bundle for the rest of that launch.
    var strike: String?
    var lastCheck: Double
  }

  /// The keys manifests may be signed with, by channel (scripts/ota.ts `TRUSTED`). A development
  /// key only counts in development builds, so nothing signed for testing reaches a store build.
  private static let keys: [(id: String, channel: String, spki: String)] = {
    var k: [(String, String, String)] = [
      ("prod-2026-12", "production", "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE2+EfOoC/rqmFpyuBMhobkgDACr1tGIpdjD5/blWuJE/dLqrm8i1bsZOTW2q000wrMFYIpwcovL/fXGhUh+Yzog=="),
    ]
    #if STELLA_DEV
    k.append(("dev-2026-12", "development", "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEMEP76tb7DIUvly/H4sTwT28TN4Rfc423jbt3ZOYt64R7QJCkNO8UvtAtrTx2eeJMYeWIFPuJUKDENTXArzETKA=="))
    #endif
    return k
  }()

  /// Hybrid keys by channel (scripts/ota.ts `HYBRID_TRUSTED`): `p256+mldsa65` whose P-256 half is the
  /// `keys` entry `classical` and whose ML-DSA-65 public key is `mldsa65`.
  private static let hybridKeys: [(id: String, channel: String, classical: String, mldsa65: String)] = {
    var k: [(String, String, String, String)] = []
    #if STELLA_DEV
    k.append(("dev-2026-12-pq", "development", "dev-2026-12", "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"))
    #endif
    return k
  }()
  private static let hybridAlg = "p256+mldsa65"
  private static let hybridLabel = "stella-mobile-ota-pointer"

  private let fm = FileManager.default
  private let root: URL = {
    let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
    return support.appendingPathComponent("stella-ota", isDirectory: true)
  }()
  private var stateURL: URL { root.appendingPathComponent("state.json") }
  private var bundlesURL: URL { root.appendingPathComponent("bundles", isDirectory: true) }
  private let queue = DispatchQueue(label: "stella.ota", qos: .utility)
  private let lock = NSLock()
  private var base: Base?
  private var state: State?

  /// The bundle this run started (nil: the baked one) and how its trial goes.
  private(set) var running: Entry?
  private var trialOver = false
  private var watchdog: DispatchWorkItem?
  private var settleItem: DispatchWorkItem?
  /// Starts the baked bundle in place of a failed OTA one (App.reload).
  var fallBack: ((String) -> Void)?

  private let settings = App.launchSettings
  /// Seconds an OTA bundle has, in the foreground, to put its UI on screen.
  private lazy var window: TimeInterval = Double(settings["STELLA_OTA_WATCHDOG_S"] ?? "") ?? 10
  /// Seconds its UI must then stay up before the bundle counts as good for this launch.
  private lazy var settle: TimeInterval = Double(settings["STELLA_OTA_SETTLE_S"] ?? "") ?? 2
  /// Where pointers and files come from (development builds may point at a local server).
  private lazy var server: String = (settings["STELLA_OTA_BASE"] ?? "https://dl.stella.sh").trimmingCharacters(in: CharacterSet(charactersIn: "/"))
  private var enabled: Bool { settings["STELLA_OTA"] != "0" }

  // MARK: launch

  /// Which app.js this launch runs: the folder it is in, what the JS hears about it (`env.ota`),
  /// and (for an OTA bundle already read for SHA-256 verification) its verified `app.js` bytes so
  /// `JSRuntime` doesn't read it from disk a second time.
  // Not optimized: Xcode 16.4's Swift 6.1 optimizer broke this function's SIL (verification crash on a
  // load_borrow of Optional<Entry>). It runs once per launch, so the speed doesn't matter.
  @_optimize(none)
  func launchBundle() -> (dir: URL, info: [String: Any], appJsData: Data?) {
    let baked = Bundle.main.resourceURL!
    guard let base = readBase() else {
      AppLog.shared.write("info", "ota: no ota-base.json in this build; running the baked bundle")
      return (baked, [:], nil)
    }
    self.base = base
    var info: [String: Any] = ["source": "baked", "jsVersion": base.jsVersion, "abi": base.abi, "channel": base.channel]
    guard enabled, base.channel != "none" else { return (baked, info, nil) }
    // Coming back to the app looks again (at most every 30 min), once this run's UI is up.
    PhoneScreen.observe(.active) { [weak self] in
      guard let self, App.shared.firstContentMs > 0, self.running == nil || self.trialOver else { return }
      self.check()
    }
    lock.lock()
    defer { lock.unlock() }
    var (s, dirty) = loadState(base)
    let inFlight0 = s.inFlight
    if let f = inFlight0 {
      // The last run of it died on screen before its UI was up for long.
      AppLog.shared.write("error", "ota: bundle \(f.prefix(12)) didn't survive its last launch; setting it aside")
      s.bad.append(f)
      s.inFlight = nil
      if s.current?.bundleId == f { s.current = nil }
      dirty = true
    }
    let next0 = s.next
    if let n = next0 {
      s.next = nil
      s.current = n.bundleId == nil ? nil : n
      if n.bundleId == nil { s.rollback = max(s.rollback ?? 0, n.jsVersion) }
      dirty = true
    }
    let rolledBack = s.rollback ?? 0
    // The checks read copies of `s`'s entries, not `s`'s own fields, while they change `s` (see above).
    let bad = s.bad
    let current0 = s.current
    if let c = current0, let id = c.bundleId, bad.contains(id) || c.jsVersion <= base.jsVersion || c.jsVersion <= rolledBack {
      s.current = nil
      dirty = true
    }
    let outdated: (Entry?) -> Bool = { entry in
      guard let entry else { return false }
      guard let id = entry.bundleId else { return true }
      return bad.contains(id) || entry.jsVersion <= base.jsVersion || entry.jsVersion <= rolledBack
    }
    let goodBefore0 = s.goodBefore
    if outdated(goodBefore0) {
      s.goodBefore = nil
      dirty = true
    }
    let good0 = s.good
    if outdated(good0) {
      s.good = s.goodBefore
      s.goodBefore = nil
      dirty = true
    }
    let current1 = s.current
    if let c = current1, let id = c.bundleId, OtaRatchet.state(base.channel) != false, !Self.hybridProven(c, base: base) {
      AppLog.shared.write("error", "ota: bundle \(id.prefix(12)) has no hybrid signature that verifies and the \(base.channel) channel is (or may be) hybrid-signed; running the baked bundle")
      s.current = nil
      dirty = true
    }
    let current2 = s.current
    if let c = current2, let id = c.bundleId {
      let dir = bundlesURL.appendingPathComponent(id, isDirectory: true)
      let check = verifyAndReadAppJs(c.files, in: dir)
      if let problem = check.problem {
        AppLog.shared.write("error", "ota: bundle \(id.prefix(12)) on disk is damaged (\(problem)); running the baked bundle")
        try? fm.removeItem(at: dir)
        s.current = nil
        dirty = true
      } else if let appJsData = check.appJsData {
        // On trial from when the phone's screen shows it (`started`): a launch for the car screen
        // alone has no UI to judge it by.
        running = c
        if dirty { save(s) }
        let keep = keepSet(s)
        queue.async { [weak self] in self?.collectGarbage(keeping: keep) }
        info["source"] = "ota"
        info["jsVersion"] = c.jsVersion
        info["bundleId"] = id
        AppLog.shared.write("info", "ota: running bundle \(id.prefix(12)) (jsVersion \(c.jsVersion), baked \(base.jsVersion), abi \(base.abi))")
        return (dir, info, appJsData)
      } else {
        AppLog.shared.write("error", "ota: bundle \(id.prefix(12)) has no app.js; running the baked bundle")
        try? fm.removeItem(at: dir)
        s.current = nil
        dirty = true
      }
    }
    if dirty { save(s) }
    let keep = keepSet(s)
    queue.async { [weak self] in self?.collectGarbage(keeping: keep) }
    AppLog.shared.write("info", "ota: running the baked bundle (jsVersion \(base.jsVersion), abi \(base.abi), channel \(base.channel))")
    return (baked, info, nil)
  }

  /// Re-verifies the currently running OTA bundle before an in-process reload (`App.reload(baked: false)`),
  /// returning its verified `app.js` bytes or nil if damaged (so the caller falls back to baked).
  func verifiedRunningAppJs() -> Data? {
    lock.lock()
    let c = running
    lock.unlock()
    guard let c, let id = c.bundleId else { return nil }
    let dir = bundlesURL.appendingPathComponent(id, isDirectory: true)
    let check = verifyAndReadAppJs(c.files, in: dir)
    if let problem = check.problem {
      AppLog.shared.write("error", "ota: reload of bundle \(id.prefix(12)) failed verification (\(problem)); falling back to baked")
      return nil
    }
    return check.appJsData
  }

  /// The JS has started (main thread, at launch, before any screen): an OTA bundle's trial runs
  /// while the phone's screen shows the app, from its scene coming to the front.
  func started() {
    guard running != nil else { return }
    PhoneScreen.observe(.background) { [weak self] in self?.paused() }
    PhoneScreen.observe(.foreground) { [weak self] in self?.resumed() }
    if PhoneScreen.inFront { resumed() }
  }

  /// The bundle threw while it evaluated (JSRuntime, on the JS thread).
  func evaluationThrew(_ message: String) {
    DispatchQueue.main.async { self.failed("it threw while starting: \(message)") }
  }

  /// js/entry.ts saw the app fail to start or render (`bundle.failed`). A render error that takes
  /// the whole UI down ("Stella couldn't open", `ui-error` from StartupGuard) counts even after the
  /// trial passed: the screen is gone either way, and a crash in a long chat comes after the first frame.
  func bundleFailed(_ m: [String: Any]) {
    let reason = m["reason"] as? String ?? "failed"
    failed("\(reason): \(m["message"] as? String ?? "")", afterTrial: reason == "ui-error")
  }

  /// The UI is drawn on screen: once it stays up for `settle`, this launch of the bundle is good.
  func contentVisible() {
    guard running != nil, !trialOver, settleItem == nil else { return }
    let item = DispatchWorkItem { [weak self] in self?.passed() }
    settleItem = item
    DispatchQueue.main.asyncAfter(deadline: .now() + settle, execute: item)
  }

  private func armWatchdog() {
    watchdog?.cancel()
    guard running != nil, !trialOver else { return }
    let item = DispatchWorkItem { [weak self] in
      guard let self, !self.trialOver, self.settleItem == nil else { return }
      self.failed("its UI wasn't on screen \(Int(self.window)) s after it started")
    }
    watchdog = item
    DispatchQueue.main.asyncAfter(deadline: .now() + window, execute: item)
  }

  /// Off screen before the trial ended: neither a pass nor a failure. A kill in the background
  /// isn't the bundle's doing, so it no longer counts against it; back on screen, the clock restarts.
  private func paused() {
    guard let id = running?.bundleId, !trialOver else { return }
    watchdog?.cancel()
    settleItem?.cancel()
    settleItem = nil
    update { if $0.inFlight == id { $0.inFlight = nil } }
  }

  private func resumed() {
    guard let id = running?.bundleId, !trialOver else { return }
    update { $0.inFlight = id }
    armWatchdog()
    if App.shared.firstContentMs > 0 { contentVisible() }
  }

  private func passed() {
    guard let r = running, let id = r.bundleId, !trialOver else { return }
    trialOver = true
    watchdog?.cancel()
    update {
      if $0.inFlight == id { $0.inFlight = nil }
      // A bundle a rollback pulled (still running this launch) never becomes one to fall back to.
      if $0.good?.bundleId != id, r.jsVersion > ($0.rollback ?? 0) {
        $0.goodBefore = $0.good
        $0.good = r
      }
    }
    AppLog.shared.write("info", "ota: bundle \(id.prefix(12)) is up and running")
    queue.asyncAfter(deadline: .now() + 2) { [weak self] in self?.check(force: true) }
  }

  private func failed(_ why: String, afterTrial: Bool = false) {
    guard let id = running?.bundleId else {
      AppLog.shared.write("warn", "ota: the baked bundle reported a failure (\(why.prefix(200))); there is no other bundle to fall back to, so it stays")
      return
    }
    guard !trialOver || afterTrial else {
      AppLog.shared.write("warn", "ota: bundle \(id.prefix(12)) reported a failure after its trial passed (\(why.prefix(200))); it keeps running")
      return
    }
    if trialOver {
      // After its trial only a UI-wide render error gets here. Once may be this phone's data or a
      // passing fault rather than the bundle: the rest of this launch runs the baked bundle and the
      // next one runs it again; a second time sets it aside.
      var again = false
      update { if $0.strike == id { again = true } else { $0.strike = id } }
      if !again {
        AppLog.shared.write("error", "ota: bundle \(id.prefix(12)) took the UI down after its trial passed (\(why.prefix(300))); starting the baked bundle for this launch, and setting it aside if it happens again")
        running = nil
        fallBack?(why)
        return
      }
    }
    trialOver = true
    watchdog?.cancel()
    settleItem?.cancel()
    var lastGood: Entry?
    update {
      if !$0.bad.contains(id) { $0.bad.append(id) }
      if $0.strike == id { $0.strike = nil }
      $0.inFlight = nil
      if $0.good?.bundleId == id { $0.good = $0.goodBefore; $0.goodBefore = nil }
      if $0.goodBefore?.bundleId == id { $0.goodBefore = nil }
      if $0.next?.bundleId == id { $0.next = nil }
      if $0.current?.bundleId == id {
        // From the next launch the newest bundle that passed here runs again (a newer one staged meanwhile still wins).
        $0.current = $0.good
        lastGood = $0.good
      }
    }
    AppLog.shared.write("error", "ota: bundle \(id.prefix(12)) failed (\(why.prefix(300))); setting it aside for good and starting the baked bundle" + (lastGood.map { ", then bundle \($0.bundleId?.prefix(12) ?? "") (jsVersion \($0.jsVersion), the last one that passed here) from the next launch" } ?? ""))
    running = nil
    fallBack?(why)
  }

  // MARK: checking for a newer bundle

  /// Reads the channel's pointer for this ABI and stages what it names. At most every 30 min
  /// unless `force` (after a launch's trial, a development build); runs on its own queue.
  func check(force: Bool = false) {
    queue.async { [weak self] in self?.checkNow(force: force) }
  }

  private func checkNow(force: Bool) {
    guard enabled, let base, base.channel != "none" else { return }
    lock.lock()
    let last = state?.lastCheck ?? 0
    lock.unlock()
    #if STELLA_DEV
    let every: Double = 0
    #else
    let every: Double = 30 * 60
    #endif
    if !force, Date().timeIntervalSince1970 - last < every { return }
    update { $0.lastCheck = Date().timeIntervalSince1970 }
    // A key per minute: the CDN keeps a pointer (and a 404 from before the first publish for an
    // ABI) for a while, and the pointer is the one file that changes.
    let minute = Int(Date().timeIntervalSince1970 / 60)
    let url = URL(string: "\(server)/mobile-ota/\(base.channel)/ios/\(base.abi).json?m=\(minute)")!
    guard let data = fetch(url) else { return }
    guard let (manifest, pointer) = accept(pointer: data, base: base) else { return }
    lock.lock()
    let s = state!
    lock.unlock()
    if let id = manifest.bundleId, s.bad.contains(id) {
      AppLog.shared.write("info", "ota: the newest bundle \(id.prefix(12)) was set aside before; staying on what runs")
      return
    }
    if manifest.jsVersion <= s.floor || (manifest.bundleId != nil && manifest.jsVersion <= base.jsVersion) {
      AppLog.shared.write("info", "ota: up to date (newest jsVersion \(manifest.jsVersion))")
      return
    }
    if manifest.bundleId == nil {
      AppLog.shared.write("info", "ota: rollback to the baked bundle from the next launch (manifest \(manifest.jsVersion))")
      update {
        $0.next = Entry(bundleId: nil, jsVersion: manifest.jsVersion, files: [], commit: manifest.commit, pointer: pointer)
        $0.floor = manifest.jsVersion
        // The bundles kept to fall back to are what a rollback pulls: none of them runs again.
        $0.rollback = max($0.rollback ?? 0, manifest.jsVersion)
        $0.good = nil
        $0.goodBefore = nil
      }
      return
    }
    guard let id = manifest.bundleId else { return }
    if manifest.jsVersion <= base.jsVersion { return }
    if stage(manifest, id: id) {
      update {
        $0.next = Entry(bundleId: id, jsVersion: manifest.jsVersion, files: manifest.files, commit: manifest.commit, pointer: pointer)
        $0.floor = manifest.jsVersion
      }
      AppLog.shared.write("info", "ota: bundle \(id.prefix(12)) (jsVersion \(manifest.jsVersion)) is staged for the next launch")
      lock.lock()
      let keep = state.map { keepSet($0) } ?? Set<String>()
      lock.unlock()
      collectGarbage(keeping: keep)
    }
  }

  /// The manifest of a pointer `{manifest, signature, keyId, hybrid?}`, if a trusted key signed exactly
  /// its text and it is for this binary, with the pointer's text when it carried a hybrid signature.
  /// Where this build has a hybrid key for the channel, a `hybrid` signature must verify when
  /// present, and one that does ratchets the channel: from then on a pointer without one is refused.
  private func accept(pointer data: Data, base: Base) -> (Manifest, String?)? {
    guard let p = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
          let text = p["manifest"] as? String, let sig64 = p["signature"] as? String, let keyId = p["keyId"] as? String else {
      AppLog.shared.write("warn", "ota: the pointer isn't one")
      return nil
    }
    let hybrid = p["hybrid"] as? [String: Any]
    let hybridKnown = Self.hybridKeys.contains { $0.channel == base.channel }
    let hybridId = hybrid?["keyId"] as? String ?? ""
    if hybrid != nil, hybridKnown {
      guard Self.hybridSigned(p, channel: base.channel) != nil else {
        AppLog.shared.write("error", "ota: the manifest's hybrid signature doesn't verify with a key this build trusts (\(hybridId)); ignoring it")
        return nil
      }
    } else {
      if OtaRatchet.state(base.channel) != false {
        AppLog.shared.write("error", "ota: the pointer has no hybrid signature and the \(base.channel) channel is hybrid-signed; ignoring it")
        return nil
      }
      guard let key = Self.keys.first(where: { $0.id == keyId && $0.channel == base.channel }),
            let spki = Data(base64Encoded: key.spki), let pub = try? P256.Signing.PublicKey(derRepresentation: spki),
            let sigData = Data(base64Encoded: sig64), let sig = try? P256.Signing.ECDSASignature(derRepresentation: sigData),
            pub.isValidSignature(sig, for: Data(text.utf8)) else {
        AppLog.shared.write("error", "ota: the manifest's signature doesn't verify with a key this build trusts (\(keyId)); ignoring it")
        return nil
      }
    }
    guard let m = try? JSONDecoder().decode(Manifest.self, from: Data(text.utf8)) else {
      AppLog.shared.write("error", "ota: the signed manifest can't be read")
      return nil
    }
    guard m.format == 1, m.platform == "ios", m.channel == base.channel, m.abi == base.abi else {
      AppLog.shared.write("error", "ota: the signed manifest is for \(m.platform)/\(m.channel)/\(m.abi), not this binary")
      return nil
    }
    if m.bundleId != nil {
      let id = Self.hex(SHA256.hash(data: Data(m.files.map { "\($0.path)\u{0}\($0.sha256)\n" }.joined().utf8)))
      guard id == m.bundleId, m.files.contains(where: { $0.path == "app.js" }), m.files.allSatisfy({ Self.safe($0.path) && $0.sha256.count == 64 && $0.size >= 0 }) else {
        AppLog.shared.write("error", "ota: the signed manifest's file list is malformed")
        return nil
      }
    }
    guard hybrid != nil, hybridKnown else { return (m, nil) }
    if OtaRatchet.state(base.channel) != true {
      guard OtaRatchet.engage(base.channel) else {
        AppLog.shared.write("error", "ota: couldn't record that the \(base.channel) channel is hybrid-signed; ignoring the pointer")
        return nil
      }
      AppLog.shared.write("info", "ota: the \(base.channel) channel is hybrid-signed (\(hybridId)); pointers without a hybrid signature are refused from now on")
    }
    return (m, String(decoding: data, as: UTF8.self))
  }

  /// The manifest text of pointer `p` when its `hybrid` signature verifies with this build's hybrid key for `channel`.
  private static func hybridSigned(_ p: [String: Any], channel: String) -> String? {
    guard let text = p["manifest"] as? String, let hybrid = p["hybrid"] as? [String: Any], hybrid["alg"] as? String == hybridAlg,
          let key = hybridKeys.first(where: { $0.id == hybrid["keyId"] as? String && $0.channel == channel }),
          let classical = keys.first(where: { $0.id == key.classical && $0.channel == channel }),
          let sig = (hybrid["signature"] as? String).flatMap({ Data(base64Encoded: $0) }),
          hybridValid(sig, text: text, classicalSpki: classical.spki, mldsa65: key.mldsa65) else { return nil }
    return text
  }

  /// Whether `entry` came from a hybrid-signed pointer for this binary, checked again from the pointer
  /// it keeps: the OTA state is a file a bundle could rewrite, so nothing in it is taken on its word.
  private static func hybridProven(_ entry: Entry, base: Base) -> Bool {
    guard let text = entry.pointer.flatMap({ try? JSONSerialization.jsonObject(with: Data($0.utf8)) as? [String: Any] })
            .flatMap({ hybridSigned($0, channel: base.channel) }),
          let m = try? JSONDecoder().decode(Manifest.self, from: Data(text.utf8)) else { return false }
    return m.platform == "ios" && m.channel == base.channel && m.abi == base.abi && m.bundleId == entry.bundleId
      && m.jsVersion == entry.jsVersion && m.files == entry.files
  }

  /// A `p256+mldsa65` signature (packages/contracts/pq-hybrid.ts) over `text`: both halves sign
  /// "stella-hybrid-sig-v1" 0 alg 0 label 0 text; P-256 r||s (low S) over SHA-256, then pure
  /// ML-DSA-65 with an empty context.
  private static func hybridValid(_ sig: Data, text: String, classicalSpki: String, mldsa65: String) -> Bool {
    let classicalBytes = 64
    guard sig.count == classicalBytes + Int(STELLA_MLDSA65_SIGNATURE_BYTES),
          let spki = Data(base64Encoded: classicalSpki), let pub = try? P256.Signing.PublicKey(derRepresentation: spki),
          let pqPub = Data(base64Encoded: mldsa65), pqPub.count == Int(STELLA_MLDSA65_PUBLIC_KEY_BYTES) else { return false }
    var signed = Data("stella-hybrid-sig-v1".utf8)
    for part in [hybridAlg, hybridLabel, text] {
      signed.append(0)
      signed.append(contentsOf: part.utf8)
    }
    let rs = Data(sig.prefix(classicalBytes))
    let pqSig = Data(sig.dropFirst(classicalBytes))
    guard Array(rs.suffix(32)).lexicographicallyPrecedes(p256HalfOrderPlusOne),
          let ecdsa = try? P256.Signing.ECDSASignature(rawRepresentation: rs), pub.isValidSignature(ecdsa, for: signed) else { return false }
    return pqSig.withUnsafeBytes { s in
      signed.withUnsafeBytes { m in
        pqPub.withUnsafeBytes { k in
          StellaMlDsa65Verify(s.bindMemory(to: UInt8.self).baseAddress, s.count, m.bindMemory(to: UInt8.self).baseAddress, m.count, k.bindMemory(to: UInt8.self).baseAddress, k.count) == 1
        }
      }
    }
  }

  /// floor(n / 2) + 1 for P-256's group order n: a low-S `s` is below it.
  private static let p256HalfOrderPlusOne: [UInt8] = [
    0x7F, 0xFF, 0xFF, 0xFF, 0x80, 0x00, 0x00, 0x00, 0x7F, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF,
    0xDE, 0x73, 0x7D, 0x56, 0xD3, 0x8B, 0xCF, 0x42, 0x79, 0xDC, 0xE5, 0x61, 0x7E, 0x31, 0x92, 0xA9,
  ]

  /// Downloads a manifest's files into a staging folder, checks each, then moves the folder into place.
  private func stage(_ m: Manifest, id: String) -> Bool {
    let staging = root.appendingPathComponent("staging-\(id)", isDirectory: true)
    let dest = bundlesURL.appendingPathComponent(id, isDirectory: true)
    if verify(m.files, in: dest) == nil { return true }
    try? fm.removeItem(at: staging)
    defer { try? fm.removeItem(at: staging) }
    do {
      try fm.createDirectory(at: staging, withIntermediateDirectories: true)
      for f in m.files {
        guard let data = fetch(URL(string: "\(server)/mobile-ota/files/\(f.sha256)")!) else { return false }
        guard data.count == f.size, Self.hex(SHA256.hash(data: data)) == f.sha256 else {
          AppLog.shared.write("error", "ota: \(f.path) doesn't match its manifest (size or SHA-256); not staging \(id.prefix(12))")
          return false
        }
        let to = staging.appendingPathComponent(f.path)
        try fm.createDirectory(at: to.deletingLastPathComponent(), withIntermediateDirectories: true)
        try data.write(to: to, options: .atomic)
      }
      // What is now on disk, read back.
      if let problem = verify(m.files, in: staging) {
        AppLog.shared.write("error", "ota: the staged files don't read back (\(problem))")
        return false
      }
      try fm.createDirectory(at: bundlesURL, withIntermediateDirectories: true)
      try? fm.removeItem(at: dest)
      try fm.moveItem(at: staging, to: dest)
      var values = URLResourceValues()
      values.isExcludedFromBackup = true
      var rootURL = root
      try? rootURL.setResourceValues(values)
      return true
    } catch {
      AppLog.shared.write("error", "ota: staging \(id.prefix(12)) failed: \(error.localizedDescription)")
      return false
    }
  }

  private func fetch(_ url: URL) -> Data? {
    var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 30)
    req.httpShouldHandleCookies = false
    let done = DispatchSemaphore(value: 0)
    var out: Data?
    let task = URLSession(configuration: .ephemeral).dataTask(with: req) { data, response, error in
      let status = (response as? HTTPURLResponse)?.statusCode ?? 0
      if status == 200 { out = data } else if status != 404 {
        AppLog.shared.write("warn", "ota: \(url.lastPathComponent) → \(status) \(error?.localizedDescription ?? "")")
      }
      done.signal()
    }
    task.resume()
    done.wait()
    return out
  }

  // MARK: state

  private func readBase() -> Base? {
    guard let data = try? Data(contentsOf: Bundle.main.resourceURL!.appendingPathComponent("ota-base.json")) else { return nil }
    return try? JSONDecoder().decode(Base.self, from: data)
  }

  /// The saved state, or a fresh one when this binary's native side differs (an app update: no
  /// bundle built for the old one may run on it). Second tuple element is true when state needs saving.
  private func loadState(_ base: Base) -> (State, Bool) {
    if let data = try? Data(contentsOf: stateURL), var s = try? JSONDecoder().decode(State.self, from: data), s.abi == base.abi {
      var dirty = false
      if s.bakedVersion != base.jsVersion {
        s.bakedVersion = base.jsVersion
        s.floor = max(s.floor, base.jsVersion)
        dirty = true
      }
      state = s
      return (s, dirty)
    }
    try? fm.removeItem(at: root)
    let s = State(abi: base.abi, bakedVersion: base.jsVersion, current: nil, next: nil, floor: base.jsVersion, bad: [], inFlight: nil, lastCheck: 0)
    state = s
    return (s, true)
  }

  private func save(_ s: State) {
    state = s
    try? fm.createDirectory(at: root, withIntermediateDirectories: true)
    if let data = try? JSONEncoder().encode(s) { try? data.write(to: stateURL, options: .atomic) }
  }

  private func update(_ change: (inout State) -> Void) {
    lock.lock()
    defer { lock.unlock() }
    guard var s = state else { return }
    change(&s)
    save(s)
  }

  /// Must be called while holding `lock` so `running` and `s` are captured atomically.
  private func keepSet(_ s: State) -> Set<String> {
    Set([s.current?.bundleId, s.next?.bundleId, s.good?.bundleId, s.goodBefore?.bundleId, running?.bundleId].compactMap { $0 })
  }

  /// Bundle folders nothing names any more, and staging left by a run that stopped midway (called
  /// only on `queue`, serialized with `stage()`, using an immutable keep-set captured under `lock`).
  private func collectGarbage(keeping keep: Set<String>) {
    for name in (try? fm.contentsOfDirectory(atPath: bundlesURL.path)) ?? [] where !keep.contains(name) {
      try? fm.removeItem(at: bundlesURL.appendingPathComponent(name))
    }
    for name in (try? fm.contentsOfDirectory(atPath: root.path)) ?? [] where name.hasPrefix("staging-") {
      try? fm.removeItem(at: root.appendingPathComponent(name))
    }
  }

  /// nil when every file is there with its size and SHA-256, else what isn't.
  private func verify(_ files: [File], in dir: URL) -> String? {
    verifyAndReadAppJs(files, in: dir).problem
  }

  /// Verifies every file's size and SHA-256 and returns the verified `app.js` bytes so launch
  /// doesn't read the OTA bundle from disk a second time.
  private func verifyAndReadAppJs(_ files: [File], in dir: URL) -> (problem: String?, appJsData: Data?) {
    var appJs: Data?
    for f in files {
      guard Self.safe(f.path), let data = try? Data(contentsOf: dir.appendingPathComponent(f.path)) else { return ("\(f.path) is missing", nil) }
      if data.count != f.size || Self.hex(SHA256.hash(data: data)) != f.sha256 { return ("\(f.path) differs", nil) }
      if f.path == "app.js" { appJs = data }
    }
    if files.isEmpty { return ("no files", nil) }
    if appJs == nil { return ("app.js is missing", nil) }
    return (nil, appJs)
  }

  /// `app.js` or a file under `assets/`, never outside the bundle's folder.
  private static func safe(_ path: String) -> Bool {
    if path == "app.js" { return true }
    guard path.hasPrefix("assets/"), !path.contains(".."), !path.hasPrefix("/"), !path.contains("//") else { return false }
    return path.allSatisfy { $0.isLetter || $0.isNumber || "._-/".contains($0) } && path.unicodeScalars.allSatisfy(\.isASCII)
  }

  private static func hex<D: Sequence>(_ digest: D) -> String where D.Element == UInt8 {
    digest.map { String(format: "%02x", $0) }.joined()
  }
}

/// Which OTA channels are hybrid-signed on this phone: one-way, set by `Ota.accept` after a valid
/// hybrid signature and never cleared. A Keychain item of its own service, so no JS bundle (whose
/// file and secure-value bridges reach the app's files and `sh.stella.rune.secure` only), app
/// update or OTA state reset can undo it; it stays across reinstalls and moves with an encrypted
/// backup.
enum OtaRatchet {
  private static let service = "sh.stella.rune.ota-ratchet"
  private static let lock = NSLock()
  private static var known: Set<String> = []

  private static func query(_ channel: String) -> [String: Any] {
    [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: channel]
  }

  /// true: engaged; false: not; nil: the Keychain can't say now (before the first unlock), which
  /// `accept` treats as engaged.
  static func state(_ channel: String) -> Bool? {
    lock.lock()
    defer { lock.unlock() }
    if known.contains(channel) { return true }
    var q = query(channel)
    q[kSecMatchLimit as String] = kSecMatchLimitOne
    switch SecItemCopyMatching(q as CFDictionary, nil) {
    case errSecSuccess:
      known.insert(channel)
      return true
    case errSecItemNotFound:
      return false
    case let status:
      AppLog.shared.write("warn", "ota: the hybrid ratchet for \(channel) can't be read (\(status))")
      return nil
    }
  }

  @discardableResult
  static func engage(_ channel: String) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    var q = query(channel)
    q[kSecValueData as String] = Data("p256+mldsa65".utf8)
    q[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlock
    let status = SecItemAdd(q as CFDictionary, nil)
    guard status == errSecSuccess || status == errSecDuplicateItem else { return false }
    known.insert(channel)
    return true
  }
}
