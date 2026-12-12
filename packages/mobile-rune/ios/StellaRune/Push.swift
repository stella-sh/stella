import Network
import UIKit
import UserNotifications

/// Push notifications: permission, the APNs device token (TS turns it into the Expo push token
/// the backend sends through, as expo-notifications does), the notification categories, and
/// responses to a notification. A notification that arrives while the app is in front shows
/// nothing, as in the RN app: the chat is already on screen.
///
/// Every response (a tap, Done, Snooze, Answer) goes into a journal in UserDefaults, with the
/// account it belongs to, before anything else, and leaves it only when TS acknowledges it
/// (`push.ack`) after the action succeeded; TS reads what is left (`push.pending`) on start, on
/// sign-in and on reconnecting. iOS keeps the app awake for an action until its completion
/// handler runs, so that waits for the acknowledgement (or for `holdSeconds`).
final class Push: NSObject, UNUserNotificationCenterDelegate {
  static let shared = Push()
  private var tokenWaiters: [(Result<String, Error>) -> Void] = []
  private var token: String?
  /// Completion handlers of responses waiting on TS's acknowledgement, by journal key ("*": a Try again, until the journal's actions are done).
  private var holds: [String: [() -> Void]] = [:]
  private let defaults = UserDefaults.standard
  private let monitor = NWPathMonitor()
  private var online = true

  private static let journalKey = "stella-push-journal"
  private static let ownerKey = "stella-push-owner"
  static let wordsKey = "stella-push-words"
  private static let journalMax = 32
  private static let actionTTL: TimeInterval = 7 * 24 * 3600
  private static let tapTTL: TimeInterval = 15 * 60
  /// Under the ~30 s iOS gives a background action.
  private static let holdSeconds: TimeInterval = 25
  static let retryCategory = "push_retry"

  func setUp() {
    _ = journal() // retire any legacy taps without a matching owner
    UNUserNotificationCenter.current().delegate = self
    // The network coming back: TS applies what the journal holds.
    monitor.pathUpdateHandler = { [weak self] path in
      DispatchQueue.main.async {
        guard let self else { return }
        let now = path.status == .satisfied
        if now && !self.online { PhoneRequests.event("push", ["kind": "online"]) }
        self.online = now
      }
    }
    monitor.start(queue: DispatchQueue(label: "stella.push.network"))
  }

  func handle(_ m: [String: Any]) -> Bool {
    switch m["cmd"] as? String {
    case "push.status":
      UNUserNotificationCenter.current().getNotificationSettings { s in
        PhoneRequests.reply(m, ["status": Push.statusName(s.authorizationStatus)])
      }
    case "push.register":
      register(m)
    case "push.categories":
      setCategories(m["categories"] as? [[String: Any]] ?? [])
      if let words = m["words"] as? [String: Any] { defaults.set(words, forKey: Push.wordsKey) }
      PhoneRequests.reply(m, nil)
    case "push.pending":
      DispatchQueue.main.async { PhoneRequests.reply(m, self.journal()) }
    case "push.ack":
      let key = m["key"] as? String ?? ""
      DispatchQueue.main.async {
        self.ack(key)
        PhoneRequests.reply(m, nil)
      }
    case "push.notify":
      notify(m["notification"] as? [String: Any] ?? [:])
      PhoneRequests.reply(m, nil)
    case "push.unnotify":
      if let id = m["id"] as? String { unnotify(id) }
      PhoneRequests.reply(m, nil)
    case "push.forgetThread":
      if let thread = m["thread"] as? String { forgetThread(thread) { PhoneRequests.reply(m, nil) } } else { PhoneRequests.reply(m, nil) }
    case "push.clear":
      UNUserNotificationCenter.current().removeAllDeliveredNotifications()
      UNUserNotificationCenter.current().removeAllPendingNotificationRequests()
      if #available(iOS 16.0, *) { UNUserNotificationCenter.current().setBadgeCount(0) }
      defaults.removeObject(forKey: Push.ownerKey)
      _ = journal()
      PhoneRequests.reply(m, nil)
    default:
      return AskReplies.shared.handle(m)
    }
    return true
  }

  static func statusName(_ s: UNAuthorizationStatus) -> String {
    switch s {
    case .authorized, .provisional, .ephemeral: return "granted"
    case .denied: return "denied"
    default: return "undetermined"
    }
  }

  /// Asks for permission (once; iOS remembers the answer), then for the APNs token.
  private func register(_ m: [String: Any]) {
    let center = UNUserNotificationCenter.current()
    if let owner = m["owner"] as? String, !owner.isEmpty {
      if let old = defaults.string(forKey: Push.ownerKey), old != owner {
        center.removeAllDeliveredNotifications()
        center.removeAllPendingNotificationRequests()
        center.setBadgeCount(0)
      }
      defaults.set(owner, forKey: Push.ownerKey)
      _ = journal()
    }
    center.getNotificationSettings { s in
      let ask = s.authorizationStatus == .notDetermined && (m["prompt"] as? Bool) != false
      let proceed: (Bool) -> Void = { granted in
        guard granted else { return PhoneRequests.reply(m, ["status": ask ? "denied" : Push.statusName(s.authorizationStatus)]) }
        self.deviceToken { result in
          switch result {
          case .success(let token):
            PhoneRequests.reply(m, [
              "status": "granted",
              "type": "apns",
              "deviceToken": token,
              "development": Push.apsEnvironment() == "development",
              "appId": Bundle.main.bundleIdentifier ?? "",
              "installationId": Push.installationId(),
            ])
          case .failure(let error):
            PhoneRequests.fail(m, error.localizedDescription, code: "no-token")
          }
        }
      }
      if ask {
        center.requestAuthorization(options: [.alert, .sound, .badge]) { granted, _ in proceed(granted) }
      } else {
        proceed(Push.statusName(s.authorizationStatus) == "granted")
      }
    }
  }

  private func deviceToken(_ done: @escaping (Result<String, Error>) -> Void) {
    DispatchQueue.main.async {
      if let t = self.token { return done(.success(t)) }
      self.tokenWaiters.append(done)
      if self.tokenWaiters.count == 1 { UIApplication.shared.registerForRemoteNotifications() }
      DispatchQueue.main.asyncAfter(deadline: .now() + 15) {
        guard !self.tokenWaiters.isEmpty else { return }
        self.finishToken(.failure(NSError(domain: "StellaPush", code: 1, userInfo: [NSLocalizedDescriptionKey: "APNs gave no device token."])))
      }
    }
  }

  func didRegister(_ data: Data) {
    let hex = data.map { String(format: "%02x", $0) }.joined()
    token = hex
    finishToken(.success(hex))
  }

  func didFail(_ error: Error) {
    AppLog.shared.write("warn", "push: no APNs token: \(error.localizedDescription)")
    finishToken(.failure(error))
  }

  private func finishToken(_ r: Result<String, Error>) {
    let waiters = tokenWaiters
    tokenWaiters = []
    for w in waiters { w(r) }
  }

  /// Actions that open the app (a tap's kin: navigation, which the journal keeps only briefly), kept for a launch by one.
  private var foregroundActions: Set<String> {
    get { Set(defaults.stringArray(forKey: "stella-push-foreground") ?? []) }
    set { defaults.set(Array(newValue), forKey: "stella-push-foreground") }
  }

  private func setCategories(_ list: [[String: Any]]) {
    var foreground = Set<String>()
    for c in list {
      for a in c["actions"] as? [[String: Any]] ?? [] where (a["foreground"] as? Bool) == true {
        if let cid = c["id"] as? String, let aid = a["id"] as? String { foreground.insert("\(cid):\(aid)") }
      }
    }
    foregroundActions = foreground
    var out = Set<UNNotificationCategory>()
    for c in list {
      guard let id = c["id"] as? String else { continue }
      let actions = (c["actions"] as? [[String: Any]] ?? []).compactMap { a -> UNNotificationAction? in
        guard let aid = a["id"] as? String, let title = a["title"] as? String else { return nil }
        var opts: UNNotificationActionOptions = []
        if (a["foreground"] as? Bool) == true { opts.insert(.foreground) }
        if (a["destructive"] as? Bool) == true { opts.insert(.destructive) }
        return UNNotificationAction(identifier: aid, title: title, options: opts)
      }
      out.insert(UNNotificationCategory(identifier: id, actions: actions, intentIdentifiers: [], options: []))
    }
    // The notification service extension's categories (`user_ask.<askId>`, an ask's own answers)
    // stay: notifications already delivered still show their buttons.
    let center = UNUserNotificationCenter.current()
    center.getNotificationCategories { existing in
      let ids = Set(out.map(\.identifier))
      let asks = existing.filter { $0.identifier.hasPrefix("\(AskReplies.pushKind).") && !ids.contains($0.identifier) }
      center.setNotificationCategories(out.union(asks))
    }
  }

  /// `aps-environment` from the provisioning profile (expo-notifications reads it the same way); development builds without one count as development.
  static func apsEnvironment() -> String {
    if let url = Bundle.main.url(forResource: "embedded", withExtension: "mobileprovision"),
       let data = try? Data(contentsOf: url), let text = String(data: data, encoding: .isoLatin1),
       let key = text.range(of: "<key>aps-environment</key>") {
      let rest = text[key.upperBound...]
      if let a = rest.range(of: "<string>"), let b = rest.range(of: "</string>"), a.upperBound < b.lowerBound {
        return String(rest[a.upperBound..<b.lowerBound])
      }
    }
    #if STELLA_DEV
    return "development"
    #else
    return "production"
    #endif
  }

  /// One id per install, as expo-notifications' `deviceId` (Expo keys its token by it).
  static func installationId() -> String {
    let key = "stella-push-installation-id"
    if let id = UserDefaults.standard.string(forKey: key) { return id }
    let id = UUID().uuidString.lowercased()
    UserDefaults.standard.set(id, forKey: key)
    return id
  }

  // MARK: delegate

  func userNotificationCenter(_ c: UNUserNotificationCenter, willPresent n: UNNotification, withCompletionHandler done: @escaping (UNNotificationPresentationOptions) -> Void) {
    if n.request.identifier == Calls.soundID {
      DispatchQueue.main.async { done(Calls.shared.playSound ? [.sound] : []) }
      return
    }
    let notification = Push.describe(n)
    if staleTap(notification) { return done([]) }
    PhoneRequests.event("push", ["kind": "received", "notification": notification])
    done(PhoneScreen.isActive ? [] : [.banner, .list, .sound])
  }

  func userNotificationCenter(_ c: UNUserNotificationCenter, didReceive r: UNNotificationResponse, withCompletionHandler done: @escaping () -> Void) {
    let n = Push.describe(r.notification)
    if staleTap(n) { return done() }
    let category = n["category"] as? String ?? ""
    if r.actionIdentifier == UNNotificationDismissActionIdentifier { return done() }
    // An answer from a user ask's notification goes straight to the backend, without the JS.
    if AskReplies.shared.reply(r, done: done) { return }
    if category == Push.retryCategory {
      PhoneRequests.event("push", ["kind": "retry"])
      return hold("*", done, entry: nil)
    }
    let action = r.actionIdentifier == UNNotificationDefaultActionIdentifier ? "default" : r.actionIdentifier
    let tap = action == "default" || action == AskReplies.openAction || foregroundActions.contains("\(category):\(action)")
    let entry = record(n, action: action, tap: tap, text: (r as? UNTextInputNotificationResponse)?.userText)
    var ev = entry
    ev["kind"] = "response"
    PhoneRequests.event("push", ev)
    hold(entry["key"] as? String ?? "", done, entry: tap ? nil : entry)
  }

  /// The phone's scene connected for a notification (`UIScene.ConnectionOptions.notificationResponse`,
  /// a cold launch from a tap): the tap goes in the journal now, so the chat it names opens even
  /// if the delegate's callback above comes late or not at all. Keyed as the delegate keys it, so a
  /// tap is journaled once; answers and other actions stay the delegate's alone (sent once).
  func sceneConnected(for r: UNNotificationResponse) {
    let action = r.actionIdentifier == UNNotificationDefaultActionIdentifier ? "default" : r.actionIdentifier
    guard action == "default" || action == AskReplies.openAction else { return }
    let n = Push.describe(r.notification)
    guard !staleTap(n), (n["category"] as? String ?? "") != Push.retryCategory else { return }
    let key = "\(n["id"] as? String ?? ""):\(action)"
    let known = journal().contains { ($0["key"] as? String) == key }
    let entry = record(n, action: action, tap: true, text: nil)
    guard !known else { return }
    var ev = entry
    ev["kind"] = "response"
    PhoneRequests.event("push", ev)
  }

  // MARK: the journal (main thread)

  // Unprocessed reminder actions can wait for their owner to return. A tap on
  // a message or friend request, including its text, must not survive logout.
  private func isMessage(_ n: [String: Any]) -> Bool {
    guard let data = n["data"] as? [String: Any], let kind = data["kind"] as? String else { return false }
    return kind == "social-message" || kind == "social-friend"
  }
  private func staleTap(_ n: [String: Any]) -> Bool {
    defaults.string(forKey: Push.ownerKey) == nil && isMessage(n)
  }

  #if STELLA_DEV
  /// Counts only; no notification content, owner, or system identifiers.
  func debugCounts() {
    let messages = journal().filter { isMessage($0["notification"] as? [String: Any] ?? [:]) }.count
    Task {
      let center = UNUserNotificationCenter.current()
      let delivered = await center.deliveredNotifications().count
      let pending = await center.pendingNotificationRequests().count
      let counts = ["delivered": delivered, "pending": pending, "messagesInJournal": messages]
      let file = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0].appendingPathComponent("push-counts.json")
      try? JSONSerialization.data(withJSONObject: counts).write(to: file, options: .atomic)
    }
  }
  #endif

  private func journal() -> [[String: Any]] {
    let raw = defaults.array(forKey: Push.journalKey) as? [[String: Any]] ?? []
    let now = Date().timeIntervalSince1970 * 1000
    let owner = defaults.string(forKey: Push.ownerKey)
    let kept = raw.filter { e in
      if let n = e["notification"] as? [String: Any], isMessage(n),
         owner == nil || (e["owner"] as? String) != owner { return false }
      let ttl = (e["tap"] as? Bool) == true ? Push.tapTTL : Push.actionTTL
      return now - ((e["at"] as? Double) ?? 0) < ttl * 1000
    }
    if kept.count != raw.count { save(kept) }
    return kept
  }

  private func save(_ list: [[String: Any]]) {
    defaults.set(Array(list.suffix(Push.journalMax)), forKey: Push.journalKey)
  }

  /// Writes a response down before anything acts on it; the same response twice is one entry.
  private func record(_ n: [String: Any], action: String, tap: Bool, text: String?) -> [String: Any] {
    let key = "\(n["id"] as? String ?? ""):\(action)"
    var list = journal()
    if let existing = list.first(where: { ($0["key"] as? String) == key }) { return existing }
    var entry: [String: Any] = [
      "key": key,
      "action": action,
      "tap": tap,
      "notification": Push.plist(n),
      "at": Date().timeIntervalSince1970 * 1000,
    ]
    if let owner = defaults.string(forKey: Push.ownerKey) { entry["owner"] = owner }
    if let text { entry["text"] = text }
    list.append(entry)
    save(list)
    defaults.synchronize()
    return entry
  }

  /// UserDefaults holds only property-list values: the notification's data without JSON nulls.
  private static func plist(_ v: Any) -> Any {
    if let d = v as? [String: Any] { return d.compactMapValues { $0 is NSNull ? nil : plist($0) } }
    if let a = v as? [Any] { return a.filter { !($0 is NSNull) }.map { plist($0) } }
    return v
  }

  private func pendingActions() -> Int { journal().filter { ($0["tap"] as? Bool) != true }.count }

  private func ack(_ key: String) {
    save(journal().filter { ($0["key"] as? String) != key })
    unnotify(Push.retryId(key))
    for done in holds.removeValue(forKey: key) ?? [] { done() }
    if pendingActions() == 0 { for done in holds.removeValue(forKey: "*") ?? [] { done() } }
  }

  static func retryId(_ key: String) -> String { "push-retry:\(key)" }

  /// Keeps iOS's completion handler until TS acknowledges `key`, or `holdSeconds` pass; an action
  /// still unfinished then gets a notice with Try again in its place.
  private func hold(_ key: String, _ done: @escaping () -> Void, entry: [String: Any]?) {
    DispatchQueue.main.async {
      let settled = key == "*" ? self.pendingActions() == 0 : !self.journal().contains { ($0["key"] as? String) == key }
      if settled { return done() }
      var called = false
      let once = { if !called { called = true; done() } }
      self.holds[key, default: []].append(once)
      DispatchQueue.main.asyncAfter(deadline: .now() + Push.holdSeconds) {
        guard !called else { return }
        if let entry, self.journal().contains(where: { ($0["key"] as? String) == key }) { self.noticeUnfinished(entry) }
        once()
      }
    }
  }

  /// In the app's language (TS sends the words with the categories); TS replaces or removes it once it knows more.
  private func noticeUnfinished(_ entry: [String: Any]) {
    let words = defaults.dictionary(forKey: Push.wordsKey) ?? [:]
    let n = entry["notification"] as? [String: Any] ?? [:]
    let key = entry["key"] as? String ?? ""
    let title: String
    switch entry["action"] as? String {
    case "reminder.done": title = words["failedDone"] as? String ?? "Couldn't mark it done"
    case "reminder.snooze": title = words["failedSnooze"] as? String ?? "Couldn't snooze it"
    default: title = words["failed"] as? String ?? "Couldn't finish that"
    }
    let body = (n["body"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? (n["title"] as? String ?? "")
    notify(["id": Push.retryId(key), "title": title, "body": body, "category": Push.retryCategory, "data": ["kind": Push.retryCategory, "key": key]])
  }

  private func notify(_ n: [String: Any]) {
    guard let id = n["id"] as? String, !id.isEmpty else { return }
    let content = UNMutableNotificationContent()
    content.title = n["title"] as? String ?? ""
    content.body = n["body"] as? String ?? ""
    content.categoryIdentifier = n["category"] as? String ?? ""
    if let data = n["data"] as? [String: Any] { content.userInfo = ["data": Push.plist(data)] }
    content.sound = .default
    UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: id, content: content, trigger: nil))
  }

  /// Takes away every delivered notification of one thread (a Messages conversation read here or on another device).
  private func forgetThread(_ thread: String, _ done: @escaping () -> Void = {}) {
    let center = UNUserNotificationCenter.current()
    center.getDeliveredNotifications { list in
      let ids = list.filter { $0.request.content.threadIdentifier == thread }.map { $0.request.identifier }
      if !ids.isEmpty { center.removeDeliveredNotifications(withIdentifiers: ids) }
      DispatchQueue.main.async { done() }
    }
  }

  /// A silent push (`aps.content-available`; Expo puts its data under `body`). The badge in `aps` is applied by iOS itself.
  func background(_ userInfo: [AnyHashable: Any], _ done: @escaping (UIBackgroundFetchResult) -> Void) {
    let data = (userInfo["body"] as? [String: Any]) ?? (userInfo["data"] as? [String: Any]) ?? [:]
    switch (data["kind"] ?? userInfo["kind"]) as? String {
    case "social-read":
      // Read on some device: that conversation's notifications go.
      guard let thread = data["thread"] as? String, !thread.isEmpty else { return done(.noData) }
      forgetThread(thread) { done(.newData) }
    case "social-ring-end":
      // A ring ended elsewhere (calls: CallKit listens for this).
      var info: [AnyHashable: Any] = userInfo
      for (k, v) in data { info[k] = v }
      DispatchQueue.main.async {
        NotificationCenter.default.post(name: Notification.Name("StellaCallEnded"), object: nil, userInfo: info)
        done(.newData)
      }
    default:
      PhoneRequests.event("push", ["kind": "background", "data": Push.plist(data)])
      done(.noData)
    }
  }

  private func unnotify(_ id: String) {
    UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: [id])
    UNUserNotificationCenter.current().removePendingNotificationRequests(withIdentifiers: [id])
  }

  /// The notification as TS reads it: Expo puts a message's `data` under the payload's `body` key.
  static func describe(_ n: UNNotification) -> [String: Any] {
    let content = n.request.content
    var data: Any = NSNull()
    if let body = content.userInfo["body"] as? [String: Any] { data = body }
    else if let d = content.userInfo["data"] as? [String: Any] { data = d }
    return [
      "id": n.request.identifier,
      "title": content.title,
      "body": content.body,
      "category": content.categoryIdentifier,
      "thread": content.threadIdentifier,
      "data": data,
    ]
  }
}
