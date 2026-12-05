import CryptoKit
import Foundation
import Security
import UIKit

/// Takes over what the React Native app (packages/mobile) left on this phone when this app replaces
/// it in place under the same bundle id (`scripts/package-ios.sh --bundle-id com.stella.mobile`),
/// before the JS starts:
///
/// - its secure store (expo-secure-store 57: generic passwords in the app's default Keychain group,
///   service `app:no-auth`, then `app:auth`, then the legacy `app`, account and generic attributes
///   holding the key's UTF-8 bytes; self-hosted servers' keys carry `srv.<id>.`): the server list
///   and active server first, then per server its session and cached session (into this app's own
///   device-only Keychain items, never the JS's plain storage), the phone's device id, its
///   saved-logins keys, its App Attest key and the computer chats run on (`execution-target`);
/// - its direct device link (crate stella-p2p, `Application Support/stella-p2p`): this phone's
///   device key and the computers it paired with, which the same crate reads here from
///   `Application Support/p2p`. A key this app already made stays;
/// - from AsyncStorage (`Application Support/<bundle id>/RCTAsyncLocalStorage_V1`: `manifest.json`,
///   values over 1 KB in files named by the key's MD5) the computer chats it knew, the computer a
///   signed-out launch reopened, whether onboarding was seen, Views' saved values (into
///   `Documents/stella-views`, js/replace/web/views/storage.ts) and its unsent messages: those to
///   Stella (the chat's and CarPlay's outboxes) staged for js/legacy-import.ts, which writes them in
///   the outbox's own format; those to a paired computer (by computer, with their picked files
///   copied out of its cache) into js/legacy-unsent.ts's list, as android/…/LegacyMigration.kt does.
///
/// Only an install that still has the React Native app's files is one it replaced: Keychain items
/// outlive a deleted app, its files don't, so a clean install never brings back an old account's
/// session; it deletes those orphaned items instead. Each step is marked done (in the standard
/// UserDefaults) once every value it wrote reads back the same, and is skipped from then on; a
/// value this app already has stays. Before the first unlock nothing is readable: the import
/// waits for the unlock (and the JS starts again), or the next launch. A failure that might pass
/// is tried again at the next launch, at most three times. The React Native app's copies are
/// deleted only once every step is done. A session that can't be read, or a device link that
/// couldn't come over, can't be recovered by anyone: `stella-mobile.migration.v1` says so for the
/// sign-in and pairing screens. Under any other bundle id there is nothing to find, and this does
/// nothing.
enum LegacyMigration {
  enum Outcome { case nothing, imported, waiting }

  /// In the app's storage, beside the server registry (the UI never sees `stella-mobile.` keys).
  static let resultKey = "stella-mobile.migration.v1"
  /// The React Native app's unsent messages, for js/legacy-import.ts.
  static let stagedOutboxKey = "stella-mobile.legacy-outbox.v1"

  private static let stateKey = "stella-rune.legacy-import.v1"
  private static let maxTries = 3

  private static let expoServices = ["app:no-auth", "app"]
  private static let expoAuthService = "app:auth"

  // The React Native app's names.
  private static let rnSessionToken = "stella-mobile_session_token"
  private static let rnSessionData = "stella-mobile_session_data"
  private static let rnExecutionTarget = "stella-mobile.execution-target.v1"
  private static let rnDeviceId = "stella-mobile_phone-access.mobile-device-id"
  private static let rnServers = "stella-mobile.servers.v1"
  private static let rnActiveServer = "stella-mobile.active-server.v1"
  /// Messages to Stella: the chat's and CarPlay's outboxes (desktop-chat-outbox-state.ts records),
  /// and the computer chats' one of builds after 1.0.49 (records under the `p2p` account).
  private static let rnStellaOutboxes = ["stella-mobile-cloud-chat-outbox-v1", "stella-mobile-carplay-chat-outbox-v1", "stella-mobile-p2p-chat-outbox-v1"]
  /// Messages to a paired computer, by computer (lib/p2p/computer-chat.ts `OutboxItem[]`).
  private static let rnComputerOutbox = "stella-p2p-outbox-v1:"
  /// js/legacy-unsent.ts.
  private static let unsentKey = "stella-mobile.legacy-unsent.v1"
  private static let unsentHandledKey = "stella-mobile.legacy-unsent.handled.v1"
  private static let maxAttachmentBytes = 200 * 1024 * 1024
  private static let rnOnboardingSeen = "stella-mobile:onboarding-seen"

  // This app's: desktop-ui's auth storage (js/servers.ts keeps these two in the Keychain) and
  // the phone's own (ui/native/push.ts, ui/saved-values/device.ts, ui/computer/computer-mode.ts).
  private static let sessionToken = "better-auth_session_token"
  private static let cachedSession = "stella_auth_cached_session"
  private static let executionTarget = "stella.execution-target.v1"
  private static let pushDeviceId = "stella-mobile-device-id"
  private static let savedValuesDeviceId = "stella.phone.deviceId.v1"
  /// Same names in both apps, per server, in the Keychain.
  private static let savedValuesItems = ["stella.savedValues.deviceKey.v1", "stella.savedValues.signKey.v1", "stella.savedValues.trust.v1"]
  /// The phone's post-quantum saved-values secrets, per server, in the Keychain: a later step, so a
  /// phone that came over before they existed still brings them.
  private static let savedValuesPqItems = ["stella.savedValues.hybridSealKey.v1", "stella.savedValues.hybridSignSeed.v1"]
  /// Post-quantum pins (contracts/user-ask-seal.ts `hybridPinKey`): same names in both apps; this app keeps them in its storage.
  private static let hybridPinPrefix = "stella.pq.seen.v1."
  private static let legacyUserAskPins = "stella.userAsk.hybridPeers.v1"
  /// The App Attest key's id and the key it last attested (ui/native/app-integrity.ts), same names
  /// in both apps, per server. They come over together: Apple attests a key once, and the backend
  /// refuses a second attestation of a key it knows, so the key keeps signing as it did.
  private static let appAttestKeyId = "stella-app-attest.key-id"
  private static let appAttestAttested = "stella-app-attest.attested"
  private static let onboarding = "stella-phone-onboarding"
  private static let phoneComputer = "stella-phone-computer"
  private static let colorMode = "stella-color-mode"
  /// Same names in both apps' storage.
  private static let p2pChats = "stella-p2p-chats-v1"
  private static let p2pPaired = "stella-p2p-paired-v1"
  private static let p2pLast = "stella-p2p-last-computer-v1"

  private struct Locked: Error {}
  private struct Retry: Error { let why: String }

  /// What the import has done so far, kept across launches.
  private struct State {
    var done: [String] = []
    var tries = 0
    var finished = false
    var sessions = 0
    var hostedSession = false
    var lost: [String] = []
    var link = ""
    var hadComputers = false

    init() {}
    init(_ d: [String: Any]) {
      done = d["done"] as? [String] ?? []
      tries = d["tries"] as? Int ?? 0
      finished = d["finished"] as? Bool ?? false
      sessions = d["sessions"] as? Int ?? 0
      hostedSession = d["hostedSession"] as? Bool ?? false
      lost = d["lost"] as? [String] ?? []
      link = d["link"] as? String ?? ""
      hadComputers = d["hadComputers"] as? Bool ?? false
    }
    var dict: [String: Any] {
      ["done": done, "tries": tries, "finished": finished, "sessions": sessions, "hostedSession": hostedSession, "lost": lost, "link": link, "hadComputers": hadComputers]
    }
  }

  private static var state = State()
  private static let defaults = UserDefaults.standard
  /// The JS's storage (JSRuntime's `storageGet`/`storageSet`).
  private static let plain = UserDefaults(suiteName: "stella-rune-storage")!

  private static func save() {
    defaults.set(state.dict, forKey: stateKey)
    defaults.synchronize()
  }

  /// Runs before the JS starts. `.imported` when it brought something over this time.
  @discardableResult
  static func run() -> Outcome {
    state = State(defaults.dictionary(forKey: stateKey) ?? [:])
    if state.finished { return .nothing }
    guard UIApplication.shared.isProtectedDataAvailable else {
      AppLog.shared.write("info", "the earlier app's data waits for the first unlock")
      return .waiting
    }
    let paths = Paths()
    if state.done.isEmpty && !paths.legacyPresent {
      // A clean install (or never the React Native app): whatever secure store items an earlier
      // install left went with its files as far as the person knows, and never come back.
      let purged = purgeExpo()
      state.finished = true
      save()
      if purged > 0 { AppLog.shared.write("info", "forgot \(purged) secure items an earlier install left") }
      return .nothing
    }
    state.tries += 1
    save()
    do {
      try migrate(paths)
      writeResult()
      cleanUp(paths)
      state.finished = true
      save()
      AppLog.shared.write("info", "took over the earlier app's data: \(state.sessions) session(s), device link \(state.link)")
      return .imported
    } catch is Locked {
      state.tries -= 1
      save()
      AppLog.shared.write("info", "the earlier app's data waits for the unlock")
      return .waiting
    } catch {
      let why = (error as? Retry)?.why ?? String(describing: type(of: error))
      AppLog.shared.write("warn", "the earlier app's data wasn't all taken over (try \(state.tries) of \(maxTries)): \(why)")
      if state.tries >= maxTries {
        // What couldn't come over signs in or pairs again; the earlier app's copies stay.
        let hosted = state.done.contains("scope:")
        if !hosted && !state.lost.contains("") { state.lost.append("") }
        if state.link.isEmpty { state.link = "failed" }
        writeResult()
        state.finished = true
        save()
      }
      return state.done.isEmpty ? .nothing : .imported
    }
  }

  /// Tries again once the phone is unlocked (a launch before the first unlock reads nothing), then
  /// `then` when it brought something over.
  static func retryWhenUnlocked(_ then: @escaping () -> Void) {
    final class Box { var token: NSObjectProtocol? }
    let box = Box()
    box.token = NotificationCenter.default.addObserver(forName: UIApplication.protectedDataDidBecomeAvailableNotification, object: nil, queue: .main) { _ in
      if let token = box.token { NotificationCenter.default.removeObserver(token) }
      box.token = nil
      if run() == .imported { then() }
    }
  }

  // MARK: - Steps

  private static func step(_ name: String, _ body: () throws -> Void) throws {
    if state.done.contains(name) { return }
    try body()
    state.done.append(name)
    save()
  }

  private static func migrate(_ paths: Paths) throws {
    let expo = try readExpo()
    let async = AsyncStorage(dir: paths.asyncStorage)

    // The servers first: each one's session goes under its scope.
    try step("registry") {
      if let v = expo.values[rnServers] { try putPlain(rnServers, v) }
      if let v = expo.values[rnActiveServer]?.trimmingCharacters(in: .whitespacesAndNewlines), !v.isEmpty { try putPlain(rnActiveServer, v) }
    }

    var scopes: Set<String> = [""]
    for name in Array(expo.values.keys) + Array(expo.unreadable) {
      if let scope = scopeOf(name) { scopes.insert(scope) }
    }
    for scope in scopes.sorted() {
      try step("scope:\(scope)") { try importScope(scope, expo) }
    }
    for scope in scopes.sorted() {
      try step("pq:\(scope)") {
        for item in savedValuesPqItems {
          if let v = expo.values[scope + item], !v.isEmpty { try putSecureIfAbsent(scope + item, v) }
        }
      }
    }
    try step("pqPins") {
      for (name, value) in expo.values where name.hasPrefix(hybridPinPrefix) && value == "1" { try putPlainIfAbsent(name, value) }
      if let v = expo.values[legacyUserAskPins] { try putPlainIfAbsent(legacyUserAskPins, v) }
    }

    try step("deviceLink") {
      state.hadComputers = async.value(p2pPaired) == "1" || peersHaveComputers(paths.p2pFrom)
      state.link = try copyDeviceLink(from: paths.p2pFrom, to: paths.p2pTo)
    }

    try step("local") { try importLocal(paths, async) }
    // Each once: the JS takes the staged messages and the person settles the unsent ones, so a
    // later run must never put them back.
    try step("outbox") { try stageOutbox(async, activeServer: expo.values[rnActiveServer]) }
    try step("unsent") { try importUnsent(paths, async) }
  }

  private static func importScope(_ scope: String, _ expo: ExpoValues) throws {
    if let token = expo.values[scope + rnSessionToken]?.trimmingCharacters(in: .whitespacesAndNewlines), !token.isEmpty {
      // This app's own session (and the cached one beside it) is newer.
      if Keychain.get(scope + sessionToken) == nil && plain.string(forKey: scope + sessionToken) == nil {
        try putSecure(scope + sessionToken, token)
        if let data = expo.values[scope + rnSessionData], !data.isEmpty, data != "null" {
          try putSecure(scope + cachedSession, data)
        }
      }
      state.sessions += 1
      if scope.isEmpty { state.hostedSession = true }
    } else if expo.unreadable.contains(scope + rnSessionToken) {
      if scope.isEmpty { state.hostedSession = true }
      if !state.lost.contains(scope) { state.lost.append(scope) }
    }
    if let id = expo.values[scope + rnDeviceId]?.trimmingCharacters(in: .whitespacesAndNewlines), !id.isEmpty {
      try putSecureIfAbsent(scope + savedValuesDeviceId, id)
      if scope.isEmpty { try putPlainIfAbsent(pushDeviceId, id) }
    }
    for item in savedValuesItems {
      if let v = expo.values[scope + item], !v.isEmpty { try putSecureIfAbsent(scope + item, v) }
    }
    if let keyId = expo.values[scope + appAttestKeyId]?.trimmingCharacters(in: .whitespacesAndNewlines), !keyId.isEmpty,
       [nil, keyId].contains(Keychain.get(scope + appAttestKeyId)) {
      try putSecure(scope + appAttestKeyId, keyId)
      if let attested = expo.values[scope + appAttestAttested]?.trimmingCharacters(in: .whitespacesAndNewlines), attested == keyId {
        try putSecure(scope + appAttestAttested, attested)
      }
    }
    if let raw = expo.values[scope + rnExecutionTarget], let target = executionTargetJSON(raw) {
      try putPlainIfAbsent(scope + executionTarget, target)
    }
  }

  private static func importLocal(_ paths: Paths, _ async: AsyncStorage) throws {
    if let chats = async.value(p2pChats) { try putPlainIfAbsent(p2pChats, chats) }
    // The earlier app reopened that computer's chat only when it launched signed out.
    let last = async.value(p2pLast)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    if async.value(p2pPaired) == "1", !last.isEmpty, !state.hostedSession, state.link == "copied" || state.link == "kept" {
      try putPlainIfAbsent(phoneComputer, last)
    }
    if async.value(rnOnboardingSeen) == "1", plain.string(forKey: onboarding) != "done" {
      try putPlain(onboarding, "done")
    }
    if let mode = async.value(colorMode), ["light", "dark", "system"].contains(mode) {
      try putPlainIfAbsent(colorMode, mode)
    }

    // Views' saved values: `stella-views:synced:v2:<account>:<view id>` (v1 had no account) and
    // the values a view kept before it synced, `stella-views:v1:<view key>`.
    for key in async.keys {
      let file: String
      if key.hasPrefix("stella-views:synced:v2:") {
        file = "synced:v2:" + key.dropFirst("stella-views:synced:v2:".count)
      } else if key.hasPrefix("stella-views:synced:v1:") {
        file = "synced:v2::" + key.dropFirst("stella-views:synced:v1:".count)
      } else if key.hasPrefix("stella-views:v1:") {
        file = "local:" + key.dropFirst("stella-views:v1:".count)
      } else {
        continue
      }
      guard let value = async.value(key) else { continue }
      try putFileIfAbsent(paths.views.appendingPathComponent(encodeURIComponent(file) + ".json"), Data(value.utf8))
    }
  }

  /// Unsent messages to Stella, as they were, merged into one list for js/legacy-import.ts, which
  /// writes each into the outbox (the JS's format) in the storage of the server the earlier app was
  /// using: `{version: 1, scope, cloud}`, as android/…/LegacyMigration.kt stages them.
  private static func stageOutbox(_ async: AsyncStorage, activeServer: String?) throws {
    var records: [Any] = []
    for key in rnStellaOutboxes {
      guard let raw = async.value(key) else { continue }
      guard let list = (try? JSONSerialization.jsonObject(with: Data(raw.utf8))) as? [Any] else { throw Retry(why: "an outbox didn't read") }
      records += list.filter { $0 is [String: Any] }
    }
    if records.isEmpty { return }
    let active = activeServer?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    let cloud = String(decoding: try JSONSerialization.data(withJSONObject: records), as: UTF8.self)
    let staged: [String: Any] = ["version": 1, "scope": active.isEmpty || active == "hosted" ? "" : "srv.\(active).", "cloud": cloud]
    try putPlainIfAbsent(stagedOutboxKey, String(decoding: try JSONSerialization.data(withJSONObject: staged), as: UTF8.self))
  }

  /// Unsent messages to a paired computer name no account or conversation, so they can't become
  /// outbox entries: they go to js/legacy-unsent.ts's list (the phone offers each to put back in the
  /// composer or discard), their picked files copied out of the earlier app's cache, which its
  /// cleanup or iOS may empty, into `Application Support/legacy-unsent/picked/<id>/<name>`.
  private static func importUnsent(_ paths: Paths, _ async: AsyncStorage) throws {
    var found: [[String: Any]] = []
    for key in async.keys where key.hasPrefix(rnComputerOutbox) {
      let computerId = String(key.dropFirst(rnComputerOutbox.count))
      guard let raw = async.value(key), let list = (try? JSONSerialization.jsonObject(with: Data(raw.utf8))) as? [Any] else { throw Retry(why: "a computer's outbox didn't read") }
      for case let o as [String: Any] in list {
        guard let requestId = o["requestId"] as? String, !requestId.isEmpty else { continue }
        let id = "computer:\(computerId):\(requestId)"
        var files: [[String: Any]] = []
        for (index, a) in ((o["attachments"] as? [Any]) ?? []).compactMap({ $0 as? [String: Any] }).enumerated() {
          files.append(try copyAttachment(id: id, index: index, a, into: paths.unsent))
        }
        var item: [String: Any] = ["id": id, "to": "computer", "computerId": computerId, "text": o["text"] as? String ?? "", "createdAt": (o["createdAt"] as? NSNumber)?.int64Value ?? 0, "attachments": files]
        if let failed = o["failed"] as? String, !failed.isEmpty { item["failed"] = failed }
        found.append(item)
      }
    }
    if found.isEmpty { return }
    // What the list has, then what's new that the person hasn't already settled.
    var merged = (plain.string(forKey: unsentKey).flatMap { try? JSONSerialization.jsonObject(with: Data($0.utf8)) } as? [[String: Any]]) ?? []
    let handled = (plain.string(forKey: unsentHandledKey).flatMap { try? JSONSerialization.jsonObject(with: Data($0.utf8)) } as? [String]) ?? []
    var ids = Set(merged.compactMap { $0["id"] as? String })
    for item in found.sorted(by: { ($0["createdAt"] as? Int64 ?? 0) < ($1["createdAt"] as? Int64 ?? 0) }) {
      let id = item["id"] as! String
      if ids.contains(id) || handled.contains(id) { continue }
      merged.append(item)
      ids.insert(id)
    }
    try putPlain(unsentKey, String(decoding: try JSONSerialization.data(withJSONObject: merged), as: UTF8.self))
  }

  /// One picked file, copied (and read back) to a place fixed by its message and position, so a
  /// rerun lands on the same copy. One that's gone, or too large, keeps its name only.
  private static func copyAttachment(id: String, index: Int, _ a: [String: Any], into folder: URL) throws -> [String: Any] {
    let fm = FileManager.default
    let source = (a["uri"] as? String).flatMap(legacyFile)
    let name = ((a["name"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? source?.lastPathComponent ?? "file").replacingOccurrences(of: "/", with: "_").prefix(120)
    var out: [String: Any] = ["name": String(name), "kind": a["kind"] as? String == "image" ? "image" : "file"]
    guard let source, let size = (try? fm.attributesOfItem(atPath: source.path))?[.size] as? Int, size > 0, size <= maxAttachmentBytes else { return out }
    let digest = Insecure.MD5.hash(data: Data("\(id)/\(index)".utf8)).map { String(format: "%02x", $0) }.joined()
    let dest = folder.appendingPathComponent("picked/\(digest)", isDirectory: true).appendingPathComponent(String(name))
    if (try? Data(contentsOf: dest)) != (try? Data(contentsOf: source)) {
      try? fm.removeItem(at: dest)
      try fm.createDirectory(at: dest.deletingLastPathComponent(), withIntermediateDirectories: true)
      try fm.copyItem(at: source, to: dest)
      guard (try? Data(contentsOf: dest)) == (try? Data(contentsOf: source)) else { throw Retry(why: "an unsent message's file didn't copy") }
    }
    var excluded = URLResourceValues()
    excluded.isExcludedFromBackup = true
    var root = folder
    try? root.setResourceValues(excluded)
    out["path"] = dest.path
    return out
  }

  /// A file the earlier app named by its `file://` URI. The data container's path can change when
  /// the app is updated, so a path in an earlier one is found again under this one's home.
  private static func legacyFile(_ uri: String) -> URL? {
    let path = uri.hasPrefix("file://") ? (URL(string: uri)?.path ?? String(uri.dropFirst(7))) : uri
    guard path.hasPrefix("/") else { return nil }
    if FileManager.default.fileExists(atPath: path) { return URL(fileURLWithPath: path) }
    // `…/Containers/Data/Application/<UUID>/Library/Caches/…`: the part after the container's UUID.
    guard let container = path.range(of: #"/Application/[0-9A-Fa-f-]{36}/"#, options: .regularExpression) else { return nil }
    let moved = (NSHomeDirectory() as NSString).appendingPathComponent(String(path[container.upperBound...]))
    return FileManager.default.fileExists(atPath: moved) ? URL(fileURLWithPath: moved) : nil
  }

  /// The earlier app's `{mode, deviceId, setAt}` as desktop-ui's execution-target store keeps it.
  private static func executionTargetJSON(_ raw: String) -> String? {
    guard let o = (try? JSONSerialization.jsonObject(with: Data(raw.utf8))) as? [String: Any] else { return nil }
    switch o["mode"] as? String {
    case "cloud": return #"{"mode":"cloud"}"#
    case "device":
      guard let id = (o["deviceId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines), !id.isEmpty,
            let data = try? JSONSerialization.data(withJSONObject: ["mode": "device", "deviceId": id], options: [.sortedKeys]) else { return nil }
      return String(decoding: data, as: UTF8.self)
    default: return nil
    }
  }

  private static func writeResult() {
    let result: [String: Any] = [
      "version": 1,
      "from": "react-native",
      "at": Int(Date().timeIntervalSince1970 * 1000),
      "sessions": state.sessions,
      "signInAgain": !state.lost.isEmpty,
      "deviceLink": state.link == "copied" || state.link == "kept",
      "pairAgain": state.hadComputers && state.link != "copied",
    ]
    if let data = try? JSONSerialization.data(withJSONObject: result) {
      plain.set(String(decoding: data, as: UTF8.self), forKey: resultKey)
    }
  }

  // MARK: - Writes, each read back

  private static func putPlain(_ key: String, _ value: String) throws {
    plain.set(value, forKey: key)
    guard plain.string(forKey: key) == value else { throw Retry(why: "the app's storage didn't keep a value") }
  }

  private static func putPlainIfAbsent(_ key: String, _ value: String) throws {
    if plain.string(forKey: key) != nil { return }
    try putPlain(key, value)
  }

  private static func putSecure(_ key: String, _ value: String) throws {
    guard Keychain.set(key, value), Keychain.get(key) == value else { throw Retry(why: "the Keychain didn't keep a value") }
  }

  private static func putSecureIfAbsent(_ key: String, _ value: String) throws {
    if Keychain.get(key) != nil { return }
    try putSecure(key, value)
  }

  private static func putFileIfAbsent(_ url: URL, _ data: Data) throws {
    let fm = FileManager.default
    if fm.fileExists(atPath: url.path) { return }
    try fm.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
    try data.write(to: url, options: .atomic)
    guard (try? Data(contentsOf: url)) == data else { throw Retry(why: "a view's values didn't save") }
  }

  // MARK: - The secure store

  private struct ExpoValues {
    var values: [String: String] = [:]
    var unreadable: Set<String> = []
  }

  /// Every item the earlier app kept, by name, as expo-secure-store's `getItem` reads it.
  private static func readExpo() throws -> ExpoValues {
    var out = ExpoValues()
    for service in expoServices {
      for account in try expoAccounts(service) {
        guard let name = nameOf(account), out.values[name] == nil else { continue }
        var q = expoQuery(service, account)
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        var item: CFTypeRef?
        let status = SecItemCopyMatching(q as CFDictionary, &item)
        if status == errSecInteractionNotAllowed { throw Locked() }
        if status == errSecSuccess, let data = item as? Data, let value = String(data: data, encoding: .utf8) {
          out.values[name] = value
        } else {
          out.unreadable.insert(name)
        }
      }
    }
    // Items behind Face ID (the earlier app never made any) would ask for it: named, not read.
    for account in try expoAccounts(expoAuthService) {
      if let name = nameOf(account), out.values[name] == nil { out.unreadable.insert(name) }
    }
    out.unreadable.subtract(out.values.keys)
    return out
  }

  private static func expoQuery(_ service: String, _ account: Any? = nil) -> [String: Any] {
    var q: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service]
    if let account { q[kSecAttrAccount as String] = account }
    return q
  }

  private static func expoAccounts(_ service: String) throws -> [Any] {
    var q = expoQuery(service)
    q[kSecReturnAttributes as String] = true
    q[kSecMatchLimit as String] = kSecMatchLimitAll
    var out: CFTypeRef?
    let status = SecItemCopyMatching(q as CFDictionary, &out)
    if status == errSecItemNotFound { return [] }
    if status == errSecInteractionNotAllowed { throw Locked() }
    guard status == errSecSuccess, let items = out as? [[String: Any]] else { throw Retry(why: "the Keychain didn't list the earlier app's items (\(status))") }
    return items.compactMap { $0[kSecAttrAccount as String] }
  }

  private static func nameOf(_ account: Any) -> String? {
    if let data = account as? Data { return String(data: data, encoding: .utf8) }
    return account as? String
  }

  /// `srv.<id>.` of a self-hosted server's item, as both apps name them.
  private static func scopeOf(_ name: String) -> String? {
    guard name.hasPrefix("srv.s_") else { return nil }
    let rest = name.dropFirst(4)
    guard let dot = rest.firstIndex(of: "."), rest[rest.startIndex..<dot].allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "_") }) else { return nil }
    return String(name[name.startIndex...dot])
  }

  @discardableResult
  private static func purgeExpo() -> Int {
    var count = 0
    for service in expoServices + [expoAuthService] {
      count += (try? expoAccounts(service).count) ?? 0
      SecItemDelete(expoQuery(service) as CFDictionary)
    }
    return count
  }

  // MARK: - Files

  private struct Paths {
    let support: URL
    let documents: URL
    let asyncStorage: URL
    let p2pFrom: URL
    let p2pTo: URL
    let transcripts: URL
    let expoUpdates: URL
    let views: URL
    let unsent: URL

    init() {
      let fm = FileManager.default
      support = fm.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
      documents = fm.urls(for: .documentDirectory, in: .userDomainMask)[0]
      asyncStorage = support.appendingPathComponent(Bundle.main.bundleIdentifier ?? "", isDirectory: true).appendingPathComponent("RCTAsyncLocalStorage_V1", isDirectory: true)
      p2pFrom = support.appendingPathComponent("stella-p2p", isDirectory: true)
      p2pTo = support.appendingPathComponent("p2p", isDirectory: true)
      transcripts = documents.appendingPathComponent("SQLite", isDirectory: true).appendingPathComponent("stella-mobile-transcripts.db")
      expoUpdates = support.appendingPathComponent(".expo-internal", isDirectory: true)
      views = documents.appendingPathComponent("stella-views", isDirectory: true)
      unsent = support.appendingPathComponent("legacy-unsent", isDirectory: true)
    }

    /// The earlier app's own files: only an install it was replaced by still has them.
    var legacyPresent: Bool {
      let fm = FileManager.default
      return [asyncStorage.appendingPathComponent("manifest.json"), p2pFrom, transcripts, expoUpdates].contains { fm.fileExists(atPath: $0.path) }
    }
  }

  /// The earlier app's AsyncStorage, read only.
  private struct AsyncStorage {
    let dir: URL
    let manifest: [String: Any]

    init(dir: URL) {
      self.dir = dir
      let data = try? Data(contentsOf: dir.appendingPathComponent("manifest.json"))
      manifest = data.flatMap { (try? JSONSerialization.jsonObject(with: $0)) as? [String: Any] } ?? [:]
    }

    var keys: [String] { Array(manifest.keys) }

    func value(_ key: String) -> String? {
      if let inline = manifest[key] as? String { return inline }
      guard manifest[key] is NSNull else { return nil }
      let hash = Insecure.MD5.hash(data: Data(key.utf8)).map { String(format: "%02x", $0) }.joined()
      return (try? Data(contentsOf: dir.appendingPathComponent(hash))).flatMap { String(data: $0, encoding: .utf8) }
    }
  }

  private static func hasNode(_ dir: URL) -> Bool {
    FileManager.default.fileExists(atPath: dir.appendingPathComponent("identity.key").path)
  }

  private static func peersHaveComputers(_ dir: URL) -> Bool {
    guard let data = try? Data(contentsOf: dir.appendingPathComponent("peers.json")),
          let peers = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { return false }
    if let computers = peers["computers"] as? [Any] { return !computers.isEmpty }
    if let computers = peers["computers"] as? [String: Any] { return !computers.isEmpty }
    return false
  }

  /// The device link's folder, verified file by file before it takes this app's place. "copied",
  /// "kept" (this app already has its own key, which is newer) or "none".
  private static func copyDeviceLink(from: URL, to: URL) throws -> String {
    let fm = FileManager.default
    guard hasNode(from) else { return hasNode(to) ? "kept" : "none" }
    if hasNode(to) { return "kept" }
    let part = to.deletingLastPathComponent().appendingPathComponent("p2p.migrating", isDirectory: true)
    try? fm.removeItem(at: part)
    do {
      try fm.copyItem(at: from, to: part)
    } catch {
      try? fm.removeItem(at: part)
      throw Retry(why: "the device link didn't copy")
    }
    guard sameFiles(from, part) else {
      try? fm.removeItem(at: part)
      throw Retry(why: "the device link's copy didn't match")
    }
    if fm.fileExists(atPath: to.path) {
      // A folder without a key is no node yet: what it has stays, the link's files join it.
      for name in (try? fm.contentsOfDirectory(atPath: part.path)) ?? [] where !fm.fileExists(atPath: to.appendingPathComponent(name).path) {
        try fm.moveItem(at: part.appendingPathComponent(name), to: to.appendingPathComponent(name))
      }
      try? fm.removeItem(at: part)
    } else {
      try fm.moveItem(at: part, to: to)
    }
    guard sameFiles(from, to) else { throw Retry(why: "the device link didn't move into place") }
    // The device key stays on this phone: a restored phone pairs again instead of posing as this one.
    var target = to
    var values = URLResourceValues()
    values.isExcludedFromBackup = true
    try? target.setResourceValues(values)
    return "copied"
  }

  /// Whether every file under `a` is in `b` with the same bytes.
  private static func sameFiles(_ a: URL, _ b: URL) -> Bool {
    let fm = FileManager.default
    guard let walk = fm.enumerator(atPath: a.path) else { return false }
    for case let rel as String in walk {
      var isDir: ObjCBool = false
      fm.fileExists(atPath: a.appendingPathComponent(rel).path, isDirectory: &isDir)
      if isDir.boolValue { continue }
      guard let x = try? Data(contentsOf: a.appendingPathComponent(rel)), let y = try? Data(contentsOf: b.appendingPathComponent(rel)), x == y else { return false }
    }
    return true
  }

  /// The earlier app's copies, once this app holds everything it took from them.
  private static func cleanUp(_ paths: Paths) {
    let fm = FileManager.default
    purgeExpo()
    try? fm.removeItem(at: paths.asyncStorage)
    let parent = paths.asyncStorage.deletingLastPathComponent()
    if (try? fm.contentsOfDirectory(atPath: parent.path))?.isEmpty == true { try? fm.removeItem(at: parent) }
    // A link this app already had its own of stays as the earlier app left it.
    if state.link == "copied" { try? fm.removeItem(at: paths.p2pFrom) }
    // Its chat cache and its update store: nothing here reads them.
    for suffix in ["", "-wal", "-shm"] { try? fm.removeItem(at: URL(fileURLWithPath: paths.transcripts.path + suffix)) }
    if (try? fm.contentsOfDirectory(atPath: paths.transcripts.deletingLastPathComponent().path))?.isEmpty == true {
      try? fm.removeItem(at: paths.transcripts.deletingLastPathComponent())
    }
    try? fm.removeItem(at: paths.expoUpdates)
  }

  /// JavaScript's `encodeURIComponent`, as js/replace/web/views/storage.ts names its files.
  private static func encodeURIComponent(_ s: String) -> String {
    var allowed = CharacterSet()
    allowed.insert(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.!~*'()")
    return s.addingPercentEncoding(withAllowedCharacters: allowed) ?? s
  }
}
